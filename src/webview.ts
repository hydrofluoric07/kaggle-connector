import * as vscode from 'vscode';
import type { AiBridgeUiState } from './aiBridgeHost';
import { JupyterClient } from './client';
import {
  clampKeepAliveIntervalMinutes,
  getKeepAliveEnabled,
  getKeepAliveIntervalMinutes,
  getPathMode,
  getProbeTimeoutMs,
  getRemoteDir,
  getStatusMonitorConfig,
  getWorkspaceLocation,
  SECRET_KEY,
  setAiAllowCodeExecution,
  setAiAllowOutsideRemoteDir,
  setAiEnabled,
  setAiPermissionMode,
  setKeepAliveEnabled,
  setKeepAliveIntervalMinutes,
  setPathMode,
  setRemoteDir,
  setStatusMonitorMetricVisible,
  setStatusMonitorRefreshIntervalSeconds,
  setWorkspaceLocation
} from './config';
import {
  normalizeAiPermissionMode,
  type McpConfigFormat
} from './core/aiPolicy';
import type { ConnectionState } from './core/connectionState';
import {
  describeError,
  isConnectionError,
  KaggleError,
  shortError
} from './core/errors';
import type {
  MetricKey,
  MetricsMonitorState,
  StatusMonitorConfig
} from './core/notebookMetrics';
import type { PathMode } from './core/paths';
import { normalizeRemotePath, normalizeServerUrl } from './core/url';
import { createCspNonce, renderWebviewStyleTag } from './core/webviewStyles';
import {
  normalizeWorkspaceLocation,
  type WorkspaceLocation
} from './core/workspaceLocation';
import type { ProbeCoordinator } from './probe';
import type { WorkspaceViewController } from './workspaceWebview';

interface ViewState {
  url: string;
  remoteDir: string;
  pathMode: PathMode;
  workspaceLocation: WorkspaceLocation;
  keepAlive: boolean;
  keepAliveIntervalMinutes: number;
  connected: boolean;
}

interface SaveMessage {
  type: 'save' | 'test';
  url?: string;
  remoteDir?: string;
  pathMode?: string;
  workspaceLocation?: string;
  keepAlive?: boolean;
  keepAliveIntervalMinutes?: number;
}

interface ReadyMessage {
  type: 'ready';
}

interface AutosaveMessage {
  type: 'autosave';
  url?: string;
  remoteDir?: string;
  pathMode?: string;
}

interface SetWorkspaceLocationMessage {
  type: 'setWorkspaceLocation';
  workspaceLocation?: string;
}

interface SetKeepAliveMessage {
  type: 'setKeepAlive';
  keepAlive?: boolean;
  keepAliveIntervalMinutes?: number;
}

interface RefreshMetricsMessage {
  type: 'refreshMetrics';
}

interface SetMetricsRefreshIntervalMessage {
  type: 'setMetricsRefreshInterval';
  refreshIntervalSeconds?: number;
}

interface SetMetricsVisibilityMessage {
  type: 'setMetricsVisibility';
  region?: string;
  metric?: string;
  visible?: boolean;
}

interface OpenMetricsSettingsMessage {
  type: 'openMetricsSettings';
}

interface SetAiSettingsMessage {
  type: 'setAiSettings';
  enabled?: boolean;
  permissionMode?: string;
  allowOutsideRemoteDir?: boolean;
  allowCodeExecution?: boolean;
}

interface CopyMcpConfigMessage {
  type: 'copyMcpConfig';
  format?: string;
}

interface DisconnectMessage {
  type: 'disconnect';
}

type IncomingMessage =
  | SaveMessage
  | DisconnectMessage
  | ReadyMessage
  | AutosaveMessage
  | SetWorkspaceLocationMessage
  | SetKeepAliveMessage
  | RefreshMetricsMessage
  | SetMetricsRefreshIntervalMessage
  | SetMetricsVisibilityMessage
  | OpenMetricsSettingsMessage
  | SetAiSettingsMessage
  | CopyMcpConfigMessage;

export interface ConnectionViewMetricsHooks {
  getState: () => MetricsMonitorState;
  onVisibilityChange: (visible: boolean) => void;
  onRefresh: () => void;
  onOpenSettings: () => void;
}

export interface ConnectionViewAiHooks {
  getState: () => AiBridgeUiState;
  onCopyMcpConfig: (format?: McpConfigFormat) => Promise<void>;
}

export class ConnectionViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = 'kaggleConnector.connection';

  private view?: vscode.WebviewView;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly extensionUri: vscode.Uri,
    private readonly clientFactory: (serverUrl: string) => JupyterClient,
    private readonly onChanged: () => void,
    /** Notified whenever the persisted URL changes; `explicit` marks Save/Test/Clear. */
    private readonly onUrlChange: (url: string, explicit: boolean) => void,
    private readonly log: (message: string) => void,
    private readonly connectionState: ConnectionState,
    private readonly probes: ProbeCoordinator,
    private readonly onWorkingDirSync?: (options?: { force?: boolean }) => void,
    private readonly embeddedWorkspace?: WorkspaceViewController,
    private readonly showOutput?: () => void,
    private readonly metricsHooks?: ConnectionViewMetricsHooks,
    private readonly aiHooks?: ConnectionViewAiHooks,
    private readonly onDisconnect?: () => void
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.embeddedWorkspace?.attach(view.webview);
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')]
    };
    // Register the listener before loading HTML so the webview's initial
    // "ready" message cannot race with provider setup.
    view.webview.onDidReceiveMessage((message: unknown) => {
      void this.dispatchMessage(message);
    });
    view.onDidChangeVisibility(() => {
      this.metricsHooks?.onVisibilityChange(view.visible);
      if (view.visible) {
        this.embeddedWorkspace?.onBecameVisible();
      }
    });
    view.onDidDispose(() => {
      if (this.view === view) {
        this.view = undefined;
      }
      this.metricsHooks?.onVisibilityChange(false);
      this.embeddedWorkspace?.detach(view.webview);
    });
    view.webview.html = this.html(view.webview);
    this.metricsHooks?.onVisibilityChange(view.visible);
    void this.refresh();
  }

  async refresh(): Promise<void> {
    if (!this.view) {
      return;
    }
    await this.post({
      type: 'state',
      state: await this.state()
    });
  }

  async triggerSaveAndConnect(): Promise<boolean> {
    if (!this.view) {
      return false;
    }
    await this.post({ type: 'triggerSave' });
    return true;
  }

  async toggleSettingsDrawer(forceOpen?: boolean): Promise<boolean> {
    if (!this.view) {
      return false;
    }
    await this.post({ type: 'toggleSettingsDrawer', open: forceOpen });
    return true;
  }

  async syncWorkspaceLocation(workspaceLocation: WorkspaceLocation): Promise<void> {
    if (!this.view) {
      return;
    }
    await this.post({
      type: 'workspaceLocation',
      workspaceLocation
    });
  }

  async syncConnectionState(connected: boolean): Promise<void> {
    if (!this.view) {
      return;
    }
    await this.post({
      type: 'connectionState',
      connected
    });
  }

  async syncKeepAliveSettings(
    keepAlive: boolean,
    keepAliveIntervalMinutes: number
  ): Promise<void> {
    if (!this.view) {
      return;
    }
    await this.post({
      type: 'keepAliveSettings',
      keepAlive,
      keepAliveIntervalMinutes
    });
  }

  async syncMetricsState(metrics: MetricsMonitorState): Promise<void> {
    if (!this.view) {
      return;
    }
    await this.post({
      type: 'metricsState',
      metrics
    });
  }

  async syncMetricsConfig(config: StatusMonitorConfig): Promise<void> {
    if (!this.view) {
      return;
    }
    await this.post({
      type: 'metricsConfig',
      config
    });
  }

  async syncAiState(ai: AiBridgeUiState): Promise<void> {
    if (!this.view) {
      return;
    }
    await this.post({
      type: 'aiState',
      ai
    });
  }

  private async state(): Promise<ViewState> {
    const url = (await this.context.secrets.get(SECRET_KEY)) ?? '';
    return {
      url,
      remoteDir: getRemoteDir(),
      pathMode: getPathMode(),
      workspaceLocation: getWorkspaceLocation(),
      keepAlive: getKeepAliveEnabled(),
      keepAliveIntervalMinutes: getKeepAliveIntervalMinutes(),
      connected: this.connectionState.connected
    };
  }

  private async dispatchMessage(message: unknown): Promise<void> {
    if (this.embeddedWorkspace && (await this.embeddedWorkspace.handleMessage(message))) {
      return;
    }
    await this.handleMessage(message as IncomingMessage);
  }

  private async handleMessage(message: IncomingMessage): Promise<void> {
    const isAction =
      message.type === 'save' || message.type === 'test' || message.type === 'disconnect';
    try {
      if (message.type === 'ready') {
        await this.refresh();
        await this.syncMetricsConfig(getStatusMonitorConfig());
        if (this.metricsHooks) {
          await this.syncMetricsState(this.metricsHooks.getState());
        }
        if (this.aiHooks) {
          await this.syncAiState(this.aiHooks.getState());
        }
        return;
      }

      if (message.type === 'setAiSettings') {
        if (typeof message.enabled === 'boolean') {
          await setAiEnabled(message.enabled);
        }
        if (message.permissionMode !== undefined) {
          await setAiPermissionMode(normalizeAiPermissionMode(message.permissionMode));
        }
        if (typeof message.allowOutsideRemoteDir === 'boolean') {
          await setAiAllowOutsideRemoteDir(message.allowOutsideRemoteDir);
        }
        if (typeof message.allowCodeExecution === 'boolean') {
          await setAiAllowCodeExecution(message.allowCodeExecution);
        }
        return;
      }

      if (message.type === 'copyMcpConfig') {
        const format = isMcpConfigFormat(message.format) ? message.format : undefined;
        await this.aiHooks?.onCopyMcpConfig(format);
        return;
      }

      if (message.type === 'refreshMetrics') {
        this.metricsHooks?.onRefresh();
        return;
      }

      if (message.type === 'setMetricsRefreshInterval') {
        if (typeof message.refreshIntervalSeconds === 'number') {
          await setStatusMonitorRefreshIntervalSeconds(message.refreshIntervalSeconds);
        }
        return;
      }

      if (message.type === 'setMetricsVisibility') {
        const region =
          message.region === 'sidebar' || message.region === 'statusBar'
            ? message.region
            : undefined;
        const metric = isMetricKey(message.metric) ? message.metric : undefined;
        if (region && metric && typeof message.visible === 'boolean') {
          await setStatusMonitorMetricVisible(region, metric, message.visible);
        }
        return;
      }

      if (message.type === 'openMetricsSettings') {
        this.metricsHooks?.onOpenSettings();
        return;
      }

      if (message.type === 'setWorkspaceLocation') {
        const location = normalizeWorkspaceLocation(message.workspaceLocation);
        if (getWorkspaceLocation() !== location) {
          await setWorkspaceLocation(location);
        }
        return;
      }

      if (message.type === 'setKeepAlive') {
        if (
          typeof message.keepAlive === 'boolean' &&
          getKeepAliveEnabled() !== message.keepAlive
        ) {
          await setKeepAliveEnabled(message.keepAlive);
        }
        if (typeof message.keepAliveIntervalMinutes === 'number') {
          const clamped = clampKeepAliveIntervalMinutes(message.keepAliveIntervalMinutes);
          if (getKeepAliveIntervalMinutes() !== clamped) {
            await setKeepAliveIntervalMinutes(clamped);
          }
        }
        return;
      }

      if (message.type === 'autosave') {
        await this.autosave(message);
        return;
      }

      if (message.type === 'disconnect') {
        if (this.onDisconnect) {
          this.onDisconnect();
        } else {
          this.connectionState.disconnectManually();
          this.probes.invalidate();
        }
        return;
      }

      const url = normalizeServerUrl(message.url ?? '');
      const remoteDir = normalizeRemotePath(message.remoteDir ?? '');

      if (message.type === 'save') {
        if (!remoteDir) {
          throw new KaggleError('badRequest', '工作目录不能为空', {
            hint: '请填写一个可写目录，例如 news_recommender（Kaggle 上实际位于 /kaggle/working）。'
          });
        }
        const pathMode: PathMode =
          message.pathMode === 'basename' ? 'basename' : 'workspaceRelative';

        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: '连接并保存 Kaggle',
            cancellable: false
          },
          async () => {
            await this.context.secrets.store(SECRET_KEY, url);
            this.connectionState.clearManualDisconnect();
            this.connectionState.syncUrl(url);
            this.probes.invalidate();
            this.onUrlChange(url, true);
            await setRemoteDir(remoteDir);
            await setPathMode(pathMode);
            if (message.workspaceLocation !== undefined) {
              const workspaceLocation = normalizeWorkspaceLocation(message.workspaceLocation);
              if (getWorkspaceLocation() !== workspaceLocation) {
                await setWorkspaceLocation(workspaceLocation);
              }
            }
            if (
              typeof message.keepAlive === 'boolean' &&
              getKeepAliveEnabled() !== message.keepAlive
            ) {
              await setKeepAliveEnabled(message.keepAlive);
            }
            if (typeof message.keepAliveIntervalMinutes === 'number') {
              const clamped = clampKeepAliveIntervalMinutes(message.keepAliveIntervalMinutes);
              if (getKeepAliveIntervalMinutes() !== clamped) {
                await setKeepAliveIntervalMinutes(clamped);
              }
            }
            this.onChanged();
            await this.refresh();

            const probe = await this.probes.probeFresh(url);
            if (!probe.alive) {
              this.notify('error', `配置已保存，但连接失败：${shortError(probe.error)}`);
              return;
            }

            const client = this.clientFactory(url);
            let result = await client.test(remoteDir);
            if (!result.exists && remoteDir) {
              await client.ensureDirectories([remoteDir]);
              this.log(`远端工作目录不存在，已自动创建并进入: ${remoteDir}`);
              result = await client.test(remoteDir);
              this.onChanged();
            }
            this.onWorkingDirSync?.({ force: true });

            if (result.writable === false) {
              this.notify(
                'warning',
                `已保存并连接，但目录“${result.path}”不可写（Kaggle 只能写 /kaggle/working）。`
              );
            } else {
              this.notify(
                'success',
                `已保存并连接到 Kaggle：${result.path || 'Jupyter 根目录'}${result.writable === true ? '（可写）' : ''}`
              );
            }
          }
        );
        return;
      }

      if (message.type === 'test') {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: '测试 Kaggle 连接',
            cancellable: false
          },
          async () => {
            const client = this.clientFactory(url);
            // A test may target an unsaved draft; only a probe of the persisted
            // URL is allowed to flip the global connection state.
            const persistedUrl = (await this.context.secrets.get(SECRET_KEY)) ?? '';
            if (persistedUrl === url) {
              this.connectionState.clearManualDisconnect();
            }
            const probe =
              persistedUrl === url
                ? await this.probes.probeFresh(url)
                : await client.probeSession(getProbeTimeoutMs());
            if (!probe.alive) {
              this.notify('error', `连接失败：${shortError(probe.error)}`);
              return;
            }
            if (persistedUrl === url) {
              // A successful test of the saved URL is an explicit intent to use
              // this session, just like Save.
              this.onUrlChange(url, true);
              if (remoteDir) {
                this.onWorkingDirSync?.({ force: true });
              }
            }
            if (!remoteDir) {
              this.notify('warning', '连接成功，但尚未填写工作目录，请填写后再保存。');
              return;
            }
            let result = await client.test(remoteDir);
            if (!result.exists && persistedUrl === url && remoteDir) {
              await client.ensureDirectories([remoteDir]);
              this.log(`远端工作目录不存在，已自动创建并进入: ${remoteDir}`);
              result = await client.test(remoteDir);
              this.onChanged();
            }
            if (!result.exists) {
              this.notify(
                'warning',
                `连接成功，但工作目录“${result.path}”尚不存在，保存或上传时会自动创建。`
              );
            } else if (result.writable === false) {
              this.notify(
                'warning',
                `连接成功，但目录“${result.path}”不可写（Kaggle 只能写 /kaggle/working）。`
              );
            } else {
              this.notify(
                'success',
                `连接成功：${result.path || 'Jupyter 根目录'}${result.writable === true ? '（可写）' : ''}`
              );
            }
          }
        );
      }
    } catch (error) {
      if (isConnectionError(error)) {
        this.connectionState.markDisconnected();
        this.probes.invalidate();
      }
      if (error instanceof KaggleError && error.kind === 'cancelled') {
        this.notify('info', '已取消');
        return;
      }
      this.log(`操作失败: ${describeError(error)}`);
      this.notify('error', shortError(error));
    } finally {
      if (isAction) {
        await this.post({ type: 'busy', busy: false });
      }
    }
  }

  /**
   * Persist committed field values without resetting the form. This makes
   * valid values survive a VS Code restart even if the user never pressed
   * "保存". Invalid/partial input is ignored.
   */
  private async autosave(message: AutosaveMessage): Promise<void> {
    try {
      const url = normalizeServerUrl(message.url ?? '');
      const remoteDir = normalizeRemotePath(message.remoteDir ?? '');
      if (!remoteDir) {
        return;
      }
      const pathMode: PathMode =
        message.pathMode === 'basename' ? 'basename' : 'workspaceRelative';

      const currentUrl = (await this.context.secrets.get(SECRET_KEY)) ?? '';
      const currentDir = getRemoteDir();
      const currentMode = getPathMode();
      let changed = false;

      if (currentUrl !== url) {
        await this.context.secrets.store(SECRET_KEY, url);
        this.connectionState.syncUrl(url);
        this.probes.invalidate();
        this.onUrlChange(url, false);
        changed = true;
      }
      if (currentDir !== remoteDir) {
        await setRemoteDir(remoteDir);
        changed = true;
      }
      if (currentMode !== pathMode) {
        await setPathMode(pathMode);
        changed = true;
      }

      if (changed) {
        this.onChanged();
      }
    } catch {
      // Ignore drafts that are not valid yet; the explicit Save button
      // still reports validation errors.
    }
  }

  private notify(kind: 'success' | 'warning' | 'error' | 'info', message: string): void {
    if (kind === 'error') {
      void vscode.window.showErrorMessage(message, '查看日志').then((choice) => {
        if (choice === '查看日志') {
          this.showOutput?.();
        }
      });
      return;
    }
    if (kind === 'warning') {
      void vscode.window.showWarningMessage(message);
      return;
    }
    void vscode.window.showInformationMessage(message);
  }

  private async post(message: unknown): Promise<void> {
    await this.view?.webview.postMessage(message);
  }

  private html(webview: vscode.Webview): string {
    const workspaceStylePath = vscode.Uri.joinPath(this.extensionUri, 'media', 'workspace.css');
    const stylePath = vscode.Uri.joinPath(this.extensionUri, 'media', 'webview.css');
    const workspaceStyleUri = webview.asWebviewUri(workspaceStylePath);
    const styleUri = webview.asWebviewUri(stylePath);
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'media', 'webview.js')
    );
    const workspaceScriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'media', 'workspace.js')
    );
    const nonce = createCspNonce();
    const csp = [
      "default-src 'none'",
      `style-src 'nonce-${nonce}' ${webview.cspSource}`,
      `script-src ${webview.cspSource}`,
      'img-src data:',
      'font-src data:'
    ].join('; ');
    const workspaceStyleTag = renderWebviewStyleTag(
      workspaceStylePath.fsPath,
      workspaceStyleUri.toString(),
      nonce
    );
    const styleTag = renderWebviewStyleTag(stylePath.fsPath, styleUri.toString(), nonce);

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  ${workspaceStyleTag}
  ${styleTag}
  <title>Kaggle Connector</title>
</head>
<body data-location="sidebar">
  <div id="app" class="app">
    <section id="settingsPane" class="settings-pane" aria-label="连接设置">
      <div class="settings-scroll">
        <div id="settingsBody" class="settings-body">
          <section id="metricsCard" class="metrics-card" aria-label="Notebook 运行状态">
            <div class="metrics-header">
              <div class="metrics-header-left">
                <span id="metricsDot" class="metrics-dot" aria-hidden="true"></span>
                <span class="metrics-title">运行状态</span>
                <span class="metrics-sep" aria-hidden="true">·</span>
                <span id="metricsStatusText" class="metrics-status-text">未连接</span>
              </div>
              <div class="metrics-actions">
                <button id="metricsRefresh" class="metrics-icon-btn" type="button" title="立即刷新运行状态" aria-label="立即刷新运行状态">
                  <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" d="M4.681 3H2V2h3.5l.5.5V6H5V4a5 5 0 1 0 4.53-.761l.302-.954A6 6 0 1 1 4.681 3z"/></svg>
                </button>
              </div>
            </div>
            <div id="metricsBody" class="metrics-body"></div>
          </section>

          <div class="connection-form">
            <div class="field-block">
              <div class="label-row">
                <div class="label-group">
                  <label for="url">Jupyter URL</label>
                  <button class="info-button" type="button" data-help="url" aria-label="Jupyter URL 说明" aria-expanded="false" title="查看说明">
                    <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M6.15 6.3c0-1.15.85-1.95 1.9-1.95s1.9.8 1.9 1.9c0 1.5-1.9 1.6-1.9 3.05" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="8.05" cy="11.3" r="0.95" fill="currentColor"/></svg>
                  </button>
                </div>
              </div>
              <div class="row url-row">
                <input id="url" class="mono-input" type="text" autocomplete="off" spellcheck="false"
                  placeholder="https://kkb-production.jupyter-proxy.kaggle.net/k/.../proxy">
                <button id="save" class="connect-btn is-primary" type="button">连接</button>
              </div>
            </div>

            <div class="field-block">
              <div class="label-row label-row-split">
                <div class="label-group">
                  <label for="remoteDir">工作目录</label>
                  <button class="info-button" type="button" data-help="remoteDir" aria-label="工作目录说明" aria-expanded="false" title="查看说明">
                    <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M6.15 6.3c0-1.15.85-1.95 1.9-1.95s1.9.8 1.9 1.9c0 1.5-1.9 1.6-1.9 3.05" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="8.05" cy="11.3" r="0.95" fill="currentColor"/></svg>
                  </button>
                </div>
                <span class="field-meta-tag">REMOTE_DIR</span>
              </div>
              <div class="prefix-input">
                <span class="input-prefix" aria-hidden="true">/kaggle/working/</span>
                <input id="remoteDir" class="mono-input" type="text" autocomplete="off" spellcheck="false"
                  placeholder="例如 taac2025">
              </div>
            </div>
          </div>
        </div>
        <div id="settingsScrollbar" class="custom-scrollbar" aria-hidden="true">
          <div id="settingsScrollbarThumb" class="custom-scrollbar-thumb"></div>
        </div>
      </div>
    </section>

    <div id="paneSash" class="pane-sash hidden" role="separator" aria-orientation="horizontal" aria-label="调整设置区与工作区高度" tabindex="0"></div>

    <section id="workspacePane" class="workspace-pane hidden" aria-label="Kaggle Workspace">
      <div class="workspace-header">
        <button id="workspaceToggle" class="workspace-title-btn" type="button" aria-expanded="true" aria-label="Kaggle Workspace">
          <span class="workspace-chevron" aria-hidden="true">
            <svg viewBox="0 0 16 16"><path d="M5.7 13.7L5 13l4.6-4.6L5 3.7l.7-.7 5 5v.7l-5 5z"/></svg>
          </span>
          <span class="workspace-title">KAGGLE WORKSPACE</span>
        </button>
        <div class="workspace-actions">
          <button id="workspaceNewFile" class="workspace-icon-btn hidden" type="button" title="新建文件..." aria-label="新建文件">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M9.5 1.1l3.4 3.5.1.4v2h-1V6H8V2H3v11h4v1H2.5l-.5-.5v-12l.5-.5h6.7l.3.1zM9 2v3h2.9L9 2zm4 14h-1v-3H9v-1h3V9h1v3h3v1h-3v3z"/></svg>
          </button>
          <button id="workspaceNewFolder" class="workspace-icon-btn hidden" type="button" title="新建文件夹..." aria-label="新建文件夹">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M14.5 2H7.71l-.85-.85L6.51 1h-5l-.5.5v11l.5.5H7v-1H2V6h4.5l.35-.15.86-.86H14v2h1V2.5l-.5-.5zM6.29 5H2V2h4.29l.86.85.35.15H14v1H7.5l-.35.15-.86.85zM13 16h-1v-3H9v-1h3V9h1v3h3v1h-3v3z"/></svg>
          </button>
          <button id="workspaceRefresh" class="workspace-icon-btn" type="button" title="刷新" aria-label="刷新">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" d="M4.681 3H2V2h3.5l.5.5V6H5V4a5 5 0 1 0 4.53-.761l.302-.954A6 6 0 1 1 4.681 3z"/></svg>
          </button>
        </div>
      </div>
      <div id="workspaceBodyWrap" class="contents-scroll">
        <div id="contentsBody" class="contents-body" role="tree" aria-multiselectable="true" aria-label="Kaggle Workspace 目录树"></div>
        <div id="contentsScrollbar" class="custom-scrollbar" aria-hidden="true">
          <div id="contentsScrollbarThumb" class="custom-scrollbar-thumb"></div>
        </div>
      </div>
    </section>
  </div>

  <div id="settingsDrawerBackdrop" class="drawer-backdrop" aria-hidden="true" hidden></div>
  <aside id="settingsDrawer" class="settings-drawer" role="dialog" aria-modal="true" aria-label="插件设置" aria-hidden="true" hidden>
    <div class="drawer-header">
      <span class="drawer-title">设置</span>
      <button id="drawerClose" class="drawer-close-btn" type="button" title="关闭设置" aria-label="关闭设置">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 8.707l3.646 3.647.708-.707L8.707 8l3.647-3.646-.707-.708L8 7.293 4.354 3.646l-.707.708L7.293 8l-3.646 3.646.707.708L8 8.707z"/></svg>
      </button>
    </div>
    <div class="drawer-scroll">
      <div id="drawerBody" class="drawer-body">
        <section class="drawer-section" aria-label="工作区与连接设置">
          <div class="drawer-two-col">
            <div class="field-block">
              <div class="label-row">
                <div class="label-group">
                  <label for="pathMode">路径策略</label>
                  <button class="info-button" type="button" data-help="pathMode" aria-label="路径策略说明" aria-expanded="false" title="查看说明">
                    <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M6.15 6.3c0-1.15.85-1.95 1.9-1.95s1.9.8 1.9 1.9c0 1.5-1.9 1.6-1.9 3.05" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="8.05" cy="11.3" r="0.95" fill="currentColor"/></svg>
                  </button>
                </div>
              </div>
              <div class="select-wrap">
                <select id="pathMode" aria-label="路径策略">
                  <option value="workspaceRelative">保留相对路径</option>
                  <option value="basename">仅文件名</option>
                </select>
                <svg class="select-chevron" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M4.5 6.25L8 9.75l3.5-3.5"/></svg>
              </div>
            </div>

            <div class="field-block">
              <div class="label-row">
                <div class="label-group">
                  <label for="workspaceLocation">工作区位置</label>
                  <button class="info-button" type="button" data-help="workspaceLocation" aria-label="工作区显示位置说明" aria-expanded="false" title="查看说明">
                    <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M6.15 6.3c0-1.15.85-1.95 1.9-1.95s1.9.8 1.9 1.9c0 1.5-1.9 1.6-1.9 3.05" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="8.05" cy="11.3" r="0.95" fill="currentColor"/></svg>
                  </button>
                </div>
              </div>
              <div class="select-wrap">
                <select id="workspaceLocation" aria-label="工作区位置">
                  <option value="sidebar" selected>插件页</option>
                  <option value="explorer">资源管理器</option>
                </select>
                <svg class="select-chevron" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M4.5 6.25L8 9.75l3.5-3.5"/></svg>
              </div>
            </div>
          </div>

          <div class="keepalive-row">
            <div class="label-group">
              <label class="field-label" for="keepAlive">自动保活</label>
              <button class="info-button" type="button" data-help="keepAlive" aria-label="自动保活说明" aria-expanded="false" title="查看说明">
                <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M6.15 6.3c0-1.15.85-1.95 1.9-1.95s1.9.8 1.9 1.9c0 1.5-1.9 1.6-1.9 3.05" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="8.05" cy="11.3" r="0.95" fill="currentColor"/></svg>
              </button>
            </div>
            <div class="keepalive-controls">
              <div id="keepAliveIntervalGroup" class="keepalive-interval-group">
                <input id="keepAliveInterval" class="keepalive-number" type="number" min="1" max="30" step="1" inputmode="numeric" aria-label="保活间隔（分钟）">
                <span class="keepalive-unit" aria-hidden="true">分钟</span>
              </div>
              <label class="vscode-switch" title="开启或关闭会话自动保活">
                <input id="keepAlive" type="checkbox" role="switch" aria-label="自动保活开关">
                <span class="vscode-switch-track" aria-hidden="true"><span class="vscode-switch-thumb"></span></span>
              </label>
            </div>
          </div>
        </section>

        <div class="drawer-divider" role="separator"></div>

        <section class="drawer-section" aria-label="状态监控设置">
          <div class="section-inline-header">
            <div class="label-group">
              <label class="field-label" for="metricsInterval">状态监控</label>
              <button class="info-button" type="button" data-help="statusMonitor" aria-label="状态监控说明" aria-expanded="false" title="查看说明">
                <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M6.15 6.3c0-1.15.85-1.95 1.9-1.95s1.9.8 1.9 1.9c0 1.5-1.9 1.6-1.9 3.05" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="8.05" cy="11.3" r="0.95" fill="currentColor"/></svg>
              </button>
            </div>
            <div class="select-wrap select-compact">
              <select id="metricsInterval" aria-label="状态刷新频率">
                <option value="0">仅手动刷新</option>
                <option value="5">每 5 秒刷新</option>
                <option value="10">每 10 秒刷新</option>
                <option value="15">每 15 秒刷新</option>
                <option value="30">每 30 秒刷新</option>
                <option value="60">每 60 秒刷新</option>
              </select>
              <svg class="select-chevron" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M4.5 6.25L8 9.75l3.5-3.5"/></svg>
            </div>
          </div>

          <div class="metric-strip-block">
            <div class="metric-strip-header">
              <span class="field-sublabel">侧栏显示</span>
              <span id="sidebarMetricsCount" class="metric-strip-count">5/5</span>
            </div>
            <div class="metric-strip" role="group" aria-label="侧栏运行状态显示项">
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="sidebar" data-metrics-key="cpu"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label">CPU</span><span class="strip-indicator" aria-hidden="true"></span></label>
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="sidebar" data-metrics-key="ram"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label">RAM</span><span class="strip-indicator" aria-hidden="true"></span></label>
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="sidebar" data-metrics-key="gpu"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label">GPU</span><span class="strip-indicator" aria-hidden="true"></span></label>
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="sidebar" data-metrics-key="disk"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label">磁盘</span><span class="strip-indicator" aria-hidden="true"></span></label>
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="sidebar" data-metrics-key="sessionDuration"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label">时长</span><span class="strip-indicator" aria-hidden="true"></span></label>
            </div>
          </div>

          <div class="metric-strip-block">
            <div class="metric-strip-header">
              <span class="field-sublabel">状态栏显示</span>
              <span id="statusBarMetricsCount" class="metric-strip-count">3/5</span>
            </div>
            <div class="metric-strip" role="group" aria-label="右下角状态栏显示项">
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="statusBar" data-metrics-key="cpu"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label">CPU</span><span class="strip-indicator" aria-hidden="true"></span></label>
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="statusBar" data-metrics-key="ram"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label">RAM</span><span class="strip-indicator" aria-hidden="true"></span></label>
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="statusBar" data-metrics-key="gpu"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label">GPU</span><span class="strip-indicator" aria-hidden="true"></span></label>
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="statusBar" data-metrics-key="disk"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label">磁盘</span><span class="strip-indicator" aria-hidden="true"></span></label>
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="statusBar" data-metrics-key="sessionDuration"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label">时长</span><span class="strip-indicator" aria-hidden="true"></span></label>
            </div>
          </div>
        </section>

        <div class="drawer-divider" role="separator"></div>

        <section class="drawer-section" aria-label="MCP 设置">
          <div class="setting-header-row">
            <div class="label-group">
              <label class="section-heading" for="aiEnabled">Kaggle Connector MCP</label>
              <button class="info-button" type="button" data-help="aiMcp" aria-label="MCP 说明" aria-expanded="false" title="查看说明">
                <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M6.15 6.3c0-1.15.85-1.95 1.9-1.95s1.9.8 1.9 1.9c0 1.5-1.9 1.6-1.9 3.05" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="8.05" cy="11.3" r="0.95" fill="currentColor"/></svg>
              </button>
            </div>
            <label class="vscode-switch" title="开启或关闭本地 AI MCP Bridge">
              <input id="aiEnabled" type="checkbox" role="switch" aria-label="MCP 开关">
              <span class="vscode-switch-track" aria-hidden="true"><span class="vscode-switch-thumb"></span></span>
            </label>
          </div>

          <div id="aiBridgeStatus" class="ai-status-bar">
            <span class="ai-status-icon" aria-hidden="true">
              <svg class="ai-icon-running" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.4"/><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M5.4 8.2l1.8 1.8 3.6-3.8"/></svg>
              <svg class="ai-icon-starting" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="22 12"/></svg>
              <svg class="ai-icon-stopped" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.4"/><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" d="M3.8 3.8l8.4 8.4"/></svg>
            </span>
            <span id="aiStatusLabel" class="ai-status-label">已停止</span>
            <span class="ai-status-sep" aria-hidden="true">·</span>
            <span id="aiBridgeStatusText" class="ai-status-endpoint">未监听端口</span>
          </div>

          <div id="aiSubControls" class="ai-sub-controls">
            <div class="field-block">
              <div class="field-sublabel">权限级别</div>
              <div id="aiPermissionMode" class="segmented segmented-3" role="radiogroup" aria-label="AI 文件操作权限级别">
                <button class="segmented-btn" type="button" role="radio" aria-checked="false" data-value="readOnly" title="仅允许读取与检索文件">只读</button>
                <button class="segmented-btn is-active" type="button" role="radio" aria-checked="true" data-value="readWrite" title="允许读取与修改，禁止删除">读写</button>
                <button class="segmented-btn is-high-risk" type="button" role="radio" aria-checked="false" data-value="full" title="包含读写与删除操作（受保护根目录除外）">完全</button>
              </div>
              <div id="aiPermissionHint" class="permission-hint">
                <svg class="hint-icon hint-icon-safe" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" d="M8 1.8l5 2v4.1c0 3.1-2.1 5.3-5 6.3-2.9-1-5-3.2-5-6.3V3.8l5-2z"/><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" d="M5.7 8.1l1.6 1.6 3.1-3.3"/></svg>
                <svg class="hint-icon hint-icon-warn" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" d="M8 2.2L1.8 13.2h12.4L8 2.2z"/><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" d="M8 6.1v3.2"/><circle cx="8" cy="11.2" r="0.75" fill="currentColor"/></svg>
                <span id="aiPermissionHintText">允许读取与修改，禁止删除</span>
              </div>
            </div>

            <div class="switch-row">
              <div class="switch-row-text">
                <label class="switch-row-title" for="aiAllowOutsideRemoteDir" title="允许 AI 通过 pathRoot=jupyterRoot 访问工作目录（REMOTE_DIR）外的路径">允许访问工作目录外路径</label>
                <span class="switch-row-sub">超出 REMOTE_DIR 范围</span>
              </div>
              <label class="vscode-switch">
                <input id="aiAllowOutsideRemoteDir" type="checkbox" role="switch" aria-label="允许访问工作目录外的路径">
                <span class="vscode-switch-track" aria-hidden="true"><span class="vscode-switch-thumb"></span></span>
              </label>
            </div>

            <div class="switch-row">
              <div class="switch-row-text">
                <label class="switch-row-title" for="aiAllowCodeExecution" title="允许 AI 在远端 Kaggle 内核执行 Python/Shell 代码、运行 Notebook Cell、启停后台任务及中断/重启内核（默认关闭）">允许执行云端代码与控制内核</label>
                <span class="switch-row-sub">代码执行 · 后台任务 · 内核控制</span>
              </div>
              <label class="vscode-switch">
                <input id="aiAllowCodeExecution" type="checkbox" role="switch" aria-label="允许执行云端代码与控制内核">
                <span class="vscode-switch-track" aria-hidden="true"><span class="vscode-switch-thumb"></span></span>
              </label>
            </div>

            <div class="field-block ai-copy-group">
              <label class="field-sublabel" for="aiMcpFormat">MCP 客户端配置</label>
              <div class="select-wrap">
                <select id="aiMcpFormat" aria-label="MCP 客户端格式">
                  <option value="mcpServers">通用 JSON (Antigravity / Cursor / Claude)</option>
                  <option value="vscode">VS Code (.vscode/mcp.json)</option>
                  <option value="claudeCli">Claude Code CLI 命令</option>
                  <option value="codexToml">Codex CLI (config.toml)</option>
                </select>
                <svg class="select-chevron" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M4.5 6.25L8 9.75l3.5-3.5"/></svg>
              </div>
            </div>

            <button id="aiCopyMcpConfig" class="mcp-copy-btn" type="button">
              <svg class="btn-icon icon-copy" viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8.5" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.35"/><path fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" d="M3.5 10.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v.5"/></svg>
              <svg class="btn-icon icon-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg>
              <span id="aiCopyMcpConfigLabel">复制 MCP 配置</span>
            </button>
          </div>
        </section>
      </div>
      <div id="drawerScrollbar" class="custom-scrollbar" aria-hidden="true">
        <div id="drawerScrollbarThumb" class="custom-scrollbar-thumb"></div>
      </div>
    </div>
  </aside>

  <div id="helpPopover" class="help-popover hidden" role="tooltip"></div>
  <div id="contextMenu" class="context-menu hidden" role="menu" aria-label="远端文件操作" tabindex="-1"></div>
  <div id="renameError" class="rename-error hidden" role="alert"></div>

  <script src="${scriptUri}"></script>
  <script src="${workspaceScriptUri}"></script>
</body>
</html>`;
  }
}

function isMetricKey(value: unknown): value is MetricKey {
  return (
    value === 'cpu' ||
    value === 'ram' ||
    value === 'gpu' ||
    value === 'disk' ||
    value === 'sessionDuration'
  );
}

function isMcpConfigFormat(value: unknown): value is McpConfigFormat {
  return (
    value === 'mcpServers' ||
    value === 'vscode' ||
    value === 'claudeCli' ||
    value === 'codexToml'
  );
}
