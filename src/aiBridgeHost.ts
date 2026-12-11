import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { AiBridgeServer } from './aiBridgeServer';
import { AiRemoteFileOps, type AiRemoteMutationEvent } from './aiRemoteOps';
import type { JupyterClient } from './client';
import {
  getAiAllowCodeExecution,
  getAiAllowOutsideRemoteDir,
  getAiEnabled,
  getAiMaxReadBytes,
  getAiPermissionMode,
  getConcurrency,
  getExclude,
  getMaxFileSizeMB,
  getPathMode,
  getRemoteDir,
  getRetryCount,
  getSkipUnchanged,
  SECRET_KEY,
  setAiEnabled
} from './config';
import {
  formatMcpClientConfig,
  type AiPermissionMode,
  type McpConfigFormat
} from './core/aiPolicy';
import type { ConnectionState } from './core/connectionState';
import { shortError } from './core/errors';
import type { MetricsMonitorState, NotebookMetricsSnapshot } from './core/notebookMetrics';
import type { ProbeCoordinator } from './probe';
import type { KaggleRemoteFileSystemProvider } from './remoteFs';

export interface AiBridgeUiState {
  enabled: boolean;
  permissionMode: AiPermissionMode;
  allowOutsideRemoteDir: boolean;
  allowCodeExecution: boolean;
  running: boolean;
  port?: number;
  scriptPath: string;
}

export interface AiBridgeHostOptions {
  context: vscode.ExtensionContext;
  clientFactory: (serverUrl: string) => JupyterClient;
  connectionState: ConnectionState;
  probes: ProbeCoordinator;
  remoteFs: KaggleRemoteFileSystemProvider;
  metricsMonitor?: {
    getState: () => MetricsMonitorState;
    collectSnapshotForAi: (options?: {
      refresh?: boolean;
      signal?: AbortSignal;
    }) => Promise<NotebookMetricsSnapshot | undefined>;
  };
  onMutated: (event: AiRemoteMutationEvent) => void;
  onConnectionError: (error: unknown) => void;
  onDidChangeState?: (state: AiBridgeUiState) => void;
  log: (message: string) => void;
}

interface VsCodeLmMcpApi {
  registerMcpServerDefinitionProvider?: (
    id: string,
    provider: {
      onDidChangeMcpServerDefinitions?: vscode.Event<void>;
      provideMcpServerDefinitions: () => unknown[];
    }
  ) => vscode.Disposable;
}

const MCP_CONFIG_FORMAT_LABELS: Record<McpConfigFormat, { label: string; description: string }> = {
  mcpServers: {
    label: '通用 JSON (mcpServers)',
    description: '适用于 Antigravity / Cursor / Claude Desktop / Windsurf / Cline'
  },
  vscode: {
    label: 'VS Code (.vscode/mcp.json)',
    description: '适用于 VS Code Copilot Agent Mode (servers 格式)'
  },
  claudeCli: {
    label: 'Claude Code CLI 命令',
    description: '直接在终端运行 claude mcp add 注册'
  },
  codexToml: {
    label: 'Codex CLI (config.toml)',
    description: '适用于 Codex CLI 的 ~/.codex/config.toml'
  }
};

/**
 * VS Code host coordinator for the Kaggle Connector AI MCP bridge.
 *
 * - Copies `dist/mcp-stdio.js` to a version-stable path under `globalStorageUri`
 *   so extension upgrades never break external MCP client configurations.
 * - Starts/stops the localhost-only `AiBridgeServer` based on `kaggleConnector.ai.enabled`.
 * - Optionally registers a VS Code MCP Server Definition Provider when running on
 *   VS Code >= 1.99 while remaining 100% compatible with `engines.vscode: ^1.85.0`.
 */
export class AiBridgeHost implements vscode.Disposable {
  private readonly ops: AiRemoteFileOps;
  private readonly mcpProviderEmitter = new vscode.EventEmitter<void>();
  private readonly extensionVersion: string;
  private mcpProviderDisposable?: vscode.Disposable;
  private server?: AiBridgeServer;
  private stableScriptPath: string;
  private syncInFlight: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly options: AiBridgeHostOptions) {
    const pkg = options.context.extension.packageJSON as { version?: unknown } | undefined;
    this.extensionVersion = typeof pkg?.version === 'string' ? pkg.version : '0.6.39';
    this.stableScriptPath = path.join(
      options.context.globalStorageUri.fsPath,
      'bin',
      'mcp-stdio.js'
    );

    this.ops = new AiRemoteFileOps({
      loadServerUrl: async () => (await options.context.secrets.get(SECRET_KEY)) ?? '',
      createClient: options.clientFactory,
      probeSession: async (url, probeOptions) =>
        probeOptions?.fresh
          ? options.probes.probeFresh(url)
          : options.probes.probe(url),
      isConnected: () => options.connectionState.connected,
      isManuallyDisconnected: () => options.connectionState.manuallyDisconnected,
      getSettings: () => ({
        remoteDir: getRemoteDir(),
        permissionMode: getAiPermissionMode(),
        allowOutsideRemoteDir: getAiAllowOutsideRemoteDir(),
        allowCodeExecution: getAiAllowCodeExecution(),
        maxReadBytes: getAiMaxReadBytes(),
        pathMode: getPathMode(),
        exclude: getExclude(),
        maxFileSizeMB: getMaxFileSizeMB(),
        concurrency: getConcurrency(),
        skipUnchanged: getSkipUnchanged(),
        retryCount: getRetryCount()
      }),
      getWorkspaceRoots: () => this.getWorkspaceRoots(),
      getMetricsState: options.metricsMonitor
        ? () => options.metricsMonitor!.getState()
        : undefined,
      getMetricsSnapshot: options.metricsMonitor
        ? (opts) => options.metricsMonitor!.collectSnapshotForAi(opts)
        : undefined,
      checkRemoteEditorConflict: (remotePath) =>
        options.remoteFs.getEditorConflictReason(remotePath),
      onMutated: (event) => {
        for (const p of event.changedPaths ?? []) {
          options.remoteFs.notifyExternalChange(p, vscode.FileChangeType.Changed);
        }
        for (const p of event.createdPaths ?? []) {
          options.remoteFs.notifyExternalChange(p, vscode.FileChangeType.Created);
        }
        for (const p of event.deletedPaths ?? []) {
          options.remoteFs.notifyExternalChange(p, vscode.FileChangeType.Deleted);
        }
        options.onMutated(event);
      },
      onConnectionError: options.onConnectionError,
      log: options.log
    });

    this.tryRegisterVsCodeMcpProvider();
  }

  getUiState(): AiBridgeUiState {
    const status = this.server?.getStatus();
    return {
      enabled: getAiEnabled(),
      permissionMode: getAiPermissionMode(),
      allowOutsideRemoteDir: getAiAllowOutsideRemoteDir(),
      allowCodeExecution: getAiAllowCodeExecution(),
      running: Boolean(status?.running),
      port: status?.port,
      scriptPath: this.stableScriptPath
    };
  }

  async resetKernelSessions(): Promise<void> {
    await this.ops.resetKernelSessions();
  }

  sync(): Promise<void> {
    this.syncInFlight = this.syncInFlight
      .catch(() => undefined)
      .then(() => this.applySync());
    return this.syncInFlight;
  }

  async updateMetadata(): Promise<void> {
    if (this.server) {
      await this.server.updateMetadata();
    }
    this.mcpProviderEmitter.fire();
    this.notifyState();
  }

  async copyMcpConfig(explicitFormat?: McpConfigFormat): Promise<void> {
    await this.ensureStableStdioScript().catch((error) => {
      this.options.log(`[AI] 同步 mcp-stdio.js 到稳定目录失败: ${shortError(error)}`);
    });

    let format = explicitFormat;
    if (!format) {
      const items: Array<vscode.QuickPickItem & { format: McpConfigFormat }> = (
        Object.keys(MCP_CONFIG_FORMAT_LABELS) as McpConfigFormat[]
      ).map((key) => ({
        format: key,
        label: MCP_CONFIG_FORMAT_LABELS[key].label,
        description: MCP_CONFIG_FORMAT_LABELS[key].description
      }));
      const picked = await vscode.window.showQuickPick(items, {
        title: '选择要复制的 MCP 配置格式',
        placeHolder: '支持 Antigravity / Claude Code / VS Code Copilot / Cursor / Codex CLI'
      });
      if (!picked) {
        return;
      }
      format = picked.format;
    }

    const snippet = formatMcpClientConfig(format, {
      scriptPath: this.stableScriptPath
    });
    await vscode.env.clipboard.writeText(snippet);
    this.options.log(`[AI] 已复制 MCP 配置（格式：${format}，脚本：${this.stableScriptPath}）`);

    const label = MCP_CONFIG_FORMAT_LABELS[format].label;
    if (!getAiEnabled()) {
      const choice = await vscode.window.showInformationMessage(
        `已复制 ${label} MCP 配置到剪贴板。当前尚未开启 AI 接入，是否立即开启？`,
        '立即开启'
      );
      if (choice === '立即开启') {
        await setAiEnabled(true);
      }
      return;
    }

    vscode.window.setStatusBarMessage(`$(check) 已复制 ${label} MCP 配置`, 4000);
  }

  async showStatus(): Promise<void> {
    const state = this.getUiState();
    const lines = [
      `状态：${state.running ? `运行中（127.0.0.1:${state.port}）` : state.enabled ? '已启用但未启动' : '未开启'}`,
      `权限模式：${state.permissionMode}`,
      `允许访问工作目录外：${state.allowOutsideRemoteDir ? '是' : '否'}`,
      `允许执行云端代码与控制内核：${state.allowCodeExecution ? '是' : '否'}`,
      `MCP 启动脚本：${state.scriptPath}`
    ];
    const choice = await vscode.window.showInformationMessage(
      lines.join(' ｜ '),
      '复制 MCP 配置',
      '打开设置'
    );
    if (choice === '复制 MCP 配置') {
      await this.copyMcpConfig();
    } else if (choice === '打开设置') {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'kaggleConnector.ai');
    }
  }

  async disposeAsync(): Promise<void> {
    this.disposed = true;
    this.mcpProviderDisposable?.dispose();
    this.mcpProviderDisposable = undefined;
    this.mcpProviderEmitter.dispose();
    await this.ops.dispose().catch(() => undefined);
    if (this.server) {
      const target = this.server;
      this.server = undefined;
      await target.dispose();
    }
  }

  dispose(): void {
    void this.disposeAsync();
  }

  private async applySync(): Promise<void> {
    if (this.disposed) {
      return;
    }

    // Always keep the stable stdio script up to date so "Copy MCP Config" works
    // even before the user toggles `kaggleConnector.ai.enabled` on.
    await this.ensureStableStdioScript().catch((error) => {
      this.options.log(`[AI] 同步 mcp-stdio.js 失败: ${shortError(error)}`);
    });

    const enabled = getAiEnabled();
    if (!enabled) {
      await this.ops.resetKernelSessions().catch(() => undefined);
      if (this.server) {
        const target = this.server;
        this.server = undefined;
        await target.dispose();
      }
      this.mcpProviderEmitter.fire();
      this.notifyState();
      return;
    }

    if (!this.server) {
      const server = new AiBridgeServer({
        serverInfo: {
          name: 'kaggle-connector',
          version: this.extensionVersion
        },
        executeTool: (toolName, args, signal) => this.ops.execute(toolName, args, signal),
        getMetadata: () => ({
          workspaceFolders: this.getWorkspaceRoots(),
          remoteDir: getRemoteDir(),
          permissionMode: getAiPermissionMode(),
          connected: this.options.connectionState.connected,
          appName: vscode.env.appName
        }),
        log: this.options.log
      });
      try {
        await server.start();
        if (this.disposed || !getAiEnabled()) {
          await server.dispose();
        } else {
          this.server = server;
        }
      } catch (error) {
        this.options.log(`[AI] 启动本地 MCP Bridge 失败: ${shortError(error)}`);
        await server.dispose().catch(() => undefined);
      }
    } else {
      await this.server.updateMetadata();
    }

    this.mcpProviderEmitter.fire();
    this.notifyState();
  }

  private async ensureStableStdioScript(): Promise<void> {
    const sourcePath = path.join(this.options.context.extensionPath, 'dist', 'mcp-stdio.js');
    let sourceBytes: Buffer;
    try {
      sourceBytes = await fs.readFile(sourcePath);
    } catch {
      // Fallback to extension path directly if dist/mcp-stdio.js is missing.
      this.stableScriptPath = sourcePath;
      return;
    }

    const targetDir = path.join(this.options.context.globalStorageUri.fsPath, 'bin');
    const targetPath = path.join(targetDir, 'mcp-stdio.js');
    await fs.mkdir(targetDir, { recursive: true });

    const sourceHash = sha256(sourceBytes);
    try {
      const existingBytes = await fs.readFile(targetPath);
      if (sha256(existingBytes) === sourceHash) {
        this.stableScriptPath = targetPath;
        return;
      }
    } catch {
      // Target does not exist yet.
    }

    const tempPath = `${targetPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    await fs.writeFile(tempPath, sourceBytes);
    await fs.rename(tempPath, targetPath);
    this.stableScriptPath = targetPath;
  }

  private tryRegisterVsCodeMcpProvider(): void {
    const lm = (vscode as unknown as { lm?: VsCodeLmMcpApi }).lm;
    if (!lm || typeof lm.registerMcpServerDefinitionProvider !== 'function') {
      return;
    }
    const McpStdioCtor = (
      vscode as unknown as {
        McpStdioServerDefinition?: new (
          label: string,
          command: string,
          args?: string[],
          env?: Record<string, string | number | null>,
          version?: string
        ) => unknown;
      }
    ).McpStdioServerDefinition;

    try {
      this.mcpProviderDisposable = lm.registerMcpServerDefinitionProvider(
        'kaggleConnector.mcp',
        {
          onDidChangeMcpServerDefinitions: this.mcpProviderEmitter.event,
          provideMcpServerDefinitions: () => {
            if (!getAiEnabled()) {
              return [];
            }
            const args = [this.stableScriptPath];
            const primaryRoot = this.getWorkspaceRoots()[0];
            if (primaryRoot) {
              args.push('--workspace', primaryRoot);
            }
            if (typeof McpStdioCtor === 'function') {
              return [
                new McpStdioCtor(
                  'Kaggle Connector',
                  'node',
                  args,
                  undefined,
                  this.extensionVersion
                )
              ];
            }
            return [
              {
                label: 'Kaggle Connector',
                command: 'node',
                args,
                version: this.extensionVersion
              }
            ];
          }
        }
      );
      this.options.log('[AI] 已向 VS Code 注册自动发现的 MCP Server Provider');
    } catch (error) {
      // Gracefully ignore on older/forked VS Code builds without full MCP provider support.
      this.options.log(`[AI] 注册 VS Code MCP Provider 跳过: ${shortError(error)}`);
    }
  }

  private getWorkspaceRoots(): string[] {
    return (vscode.workspace.workspaceFolders ?? [])
      .filter((folder) => folder.uri.scheme === 'file')
      .map((folder) => folder.uri.fsPath);
  }

  private notifyState(): void {
    this.options.onDidChangeState?.(this.getUiState());
  }
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}
