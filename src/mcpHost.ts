import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  currentProjectOrUndefined,
  getMcpEnabled,
  getProjectState,
  projects,
  setMcpEnabled
} from './config';
import {
  formatMcpClientConfig,
  type AiPermissionMode,
  type McpConfigFormat
} from './core/aiPolicy';
import { shortError } from './core/errors';
import { t } from './core/i18n';
import { getCoreLauncherPath, installCoreLaunchers } from './core/launchers';
import { binding, getMcpEnableBlocker, type Project } from './core/projects';

export { getMcpEnableBlocker } from './core/projects';

export interface McpUiState {
  enabled: boolean;
  permissionMode: AiPermissionMode;
  allowOutsideRemoteDir: boolean;
  allowCodeExecution: boolean;
  scriptPath: string;
  blocked?: boolean;
  ackSeq?: number;
  force?: boolean;
}

export interface McpHostOptions {
  context: vscode.ExtensionContext;
  onDidChangeState?: (state: McpUiState) => void;
  onShowProjectError?: () => Promise<void>;
  log: (message: string) => void;
}

function getMcpConfigFormatLabels(): Record<McpConfigFormat, { label: string; description: string }> {
  return {
    mcpServers: {
      label: t('mcpHost.format.mcpServers.label'),
      description: t('mcpHost.format.mcpServers.desc')
    },
    vscode: {
      label: 'VS Code (.vscode/mcp.json)',
      description: t('mcpHost.format.vscode.desc')
    },
    claudeCli: {
      label: t('mcpHost.format.claudeCli.label'),
      description: t('mcpHost.format.claudeCli.desc')
    },
    codexToml: {
      label: 'Codex CLI (config.toml)',
      description: t('mcpHost.format.codexToml.desc')
    }
  };
}

/**
 * Show the unified modal confirmation before authorizing MCP access for a
 * project. Callers must check `getMcpEnableBlocker(project)` beforehand.
 */
export async function promptMcpEnableConfirmation(project: Project): Promise<boolean> {
  const allowBtn = t('mcpHost.confirmEnableBtn');
  const confirmed = await vscode.window.showWarningMessage(
    t('mcpHost.confirmEnable', {
      roots: project.roots.join(', '),
      remoteDir: project.settings.remoteDir
    }),
    { modal: true },
    allowBtn
  );
  return confirmed === allowBtn;
}

/** Installs standalone launchers under `<coreHome>/bin` and manages project MCP configuration actions. */
export class McpHost implements vscode.Disposable {
  private readonly extensionVersion: string;
  private stableScriptPath: string;
  private syncInFlight: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly options: McpHostOptions) {
    const pkg = options.context.extension.packageJSON as { version?: unknown } | undefined;
    if (typeof pkg?.version !== 'string') throw new Error('Missing extension manifest version');
    this.extensionVersion = pkg.version;
    this.stableScriptPath = getCoreLauncherPath(projects.home, 'mcp-stdio.js');
  }

  getUiState(): McpUiState {
    const state = getProjectState();
    if (state.kind === 'error' || state.kind === 'loading') {
      return {
        enabled: false,
        permissionMode: 'readWrite',
        allowOutsideRemoteDir: false,
        allowCodeExecution: false,
        scriptPath: this.stableScriptPath,
        blocked: true
      };
    }
    const { enabled, permissionMode, allowOutsideRemoteDir, allowCodeExecution } =
      state.project.settings;
    return {
      enabled,
      permissionMode,
      allowOutsideRemoteDir,
      allowCodeExecution,
      scriptPath: this.stableScriptPath,
      blocked: false
    };
  }

  sync(): Promise<void> {
    this.syncInFlight = this.syncInFlight.catch(() => undefined).then(() => this.applySync());
    return this.syncInFlight;
  }

  async updateMetadata(): Promise<void> {
    this.notifyState();
  }

  async copyMcpConfig(explicitFormat?: McpConfigFormat): Promise<void> {
    const projectState = getProjectState();
    if (projectState.kind === 'error') {
      await this.options.onShowProjectError?.();
      return;
    }
    if (projectState.kind === 'loading') {
      void vscode.window.showInformationMessage(t('mcpHost.projectLoading'));
      return;
    }

    const p = projectState.project;
    if (!p.roots.length || p.id === 'global') {
      void vscode.window.showWarningMessage(t('mcpHost.openLocalFirst'));
      return;
    }

    await this.ensureStableStdioScript();

    const formatLabels = getMcpConfigFormatLabels();
    let format = explicitFormat;
    if (!format) {
      const items: Array<vscode.QuickPickItem & { format: McpConfigFormat }> = (
        Object.keys(formatLabels) as McpConfigFormat[]
      ).map((key) => ({
        format: key,
        label: formatLabels[key].label,
        description: formatLabels[key].description
      }));
      const picked = await vscode.window.showQuickPick(items, {
        title: t('mcpHost.pickFormatTitle'),
        placeHolder: t('mcpHost.pickFormatPlaceholder')
      });
      if (!picked) {
        return;
      }
      format = picked.format;
    }

    const latestBeforeCopy = currentProjectOrUndefined() ?? p;
    const snippet = formatMcpClientConfig(format, {
      workspacePath: binding(latestBeforeCopy),
      scriptPath: this.stableScriptPath
    });
    await vscode.env.clipboard.writeText(snippet);
    this.options.log(
      t('mcpHost.copiedLog', { format, scriptPath: this.stableScriptPath })
    );

    const label = formatLabels[format].label;
    if (!getMcpEnabled()) {
      const blocker = getMcpEnableBlocker(latestBeforeCopy);
      if (blocker) {
        void vscode.window.showInformationMessage(
          t('mcpHost.copiedWithBlocker', { label, blocker })
        );
        return;
      }
      const enableNowBtn = t('mcpHost.enableNowBtn');
      const choice = await vscode.window.showInformationMessage(
        t('mcpHost.copiedPromptEnable', {
          label,
          binding: binding(latestBeforeCopy),
          remoteDir: latestBeforeCopy.settings.remoteDir
        }),
        enableNowBtn
      );
      if (choice === enableNowBtn) {
        const beforeConfirm = currentProjectOrUndefined();
        if (
          !beforeConfirm ||
          beforeConfirm.id !== latestBeforeCopy.id ||
          beforeConfirm.revision !== latestBeforeCopy.revision ||
          beforeConfirm.target !== latestBeforeCopy.target
        ) {
          return;
        }
        const confirmed = await promptMcpEnableConfirmation(beforeConfirm);
        const afterConfirm = currentProjectOrUndefined();
        if (
          confirmed &&
          afterConfirm &&
          afterConfirm.id === beforeConfirm.id &&
          afterConfirm.revision === beforeConfirm.revision &&
          afterConfirm.target === beforeConfirm.target
        ) {
          await setMcpEnabled(true);
        }
      }
      return;
    }

    vscode.window.setStatusBarMessage(t('mcpHost.copiedStatusBar', { label }), 4000);
  }

  async showStatus(): Promise<void> {
    const projectState = getProjectState();
    if (projectState.kind === 'error') {
      await this.options.onShowProjectError?.();
      return;
    }
    const state = this.getUiState();
    const cliPath = getCoreLauncherPath(projects.home, 'cli.js');
    const lines = [
      t('mcpHost.status.access', {
        status: state.enabled ? t('mcpHost.status.authorized') : t('mcpHost.status.unauthorized')
      }),
      t('mcpHost.status.permissionMode', { mode: state.permissionMode }),
      t('mcpHost.status.allowOutside', {
        value: state.allowOutsideRemoteDir ? t('mcpHost.status.yes') : t('mcpHost.status.no')
      }),
      t('mcpHost.status.allowCode', {
        value: state.allowCodeExecution ? t('mcpHost.status.yes') : t('mcpHost.status.no')
      }),
      t('mcpHost.status.script', { path: state.scriptPath }),
      `CLI: node "${cliPath}" --help`
    ];
    const copyBtn = t('mcpHost.status.copyBtn');
    const openSettingsBtn = t('mcpHost.status.openSettingsBtn');
    const choice = await vscode.window.showInformationMessage(
      lines.join(' | '),
      copyBtn,
      openSettingsBtn
    );
    if (choice === copyBtn) {
      await this.copyMcpConfig();
    } else if (choice === openSettingsBtn) {
      await vscode.commands.executeCommand('kaggleConnector.connection.focus');
    }
  }

  async disposeAsync(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
  }

  dispose(): void {
    void this.disposeAsync();
  }

  private async applySync(): Promise<void> {
    if (this.disposed) {
      return;
    }

    // Launcher maintenance runs independently of project initialization/errors
    // and never creates `workspaces/` or Core `config.json`.
    try {
      await this.ensureStableStdioScript();
    } catch (error) {
      this.options.log(t('mcpHost.installLauncherFailedLog', { error: shortError(error) }));
      void vscode.window.showErrorMessage(t('mcpHost.installLauncherFailedWarn'));
      return;
    }

    await this.updateMetadata();
  }

  private async ensureStableStdioScript(): Promise<void> {
    const result = await installCoreLaunchers({
      home: projects.home,
      sourceDir: path.join(this.options.context.extensionPath, 'dist'),
      version: this.extensionVersion,
      legacyDir: path.join(this.options.context.globalStorageUri.fsPath, 'bin'),
      fsOptions: projects.fsOptions
    });
    this.stableScriptPath = result.mcpScriptPath;
    if (result.skippedDowngrade) {
      this.options.log(
        t('mcpHost.skipDowngradeLog', { binDir: result.binDir })
      );
    }
  }

  private notifyState(): void {
    this.options.onDidChangeState?.(this.getUiState());
  }
}
