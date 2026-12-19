import { checkConnection } from './checkConnection';
import * as vscode from 'vscode';
import { promptMcpEnableConfirmation, type McpUiState } from './mcpHost';
import { JupyterClient } from './client';
import {
  clampKeepAliveIntervalMinutes,
  currentProjectOrUndefined,
  getAutoCdRemoteDir,
  getKeepAliveEnabled,
  getKeepAliveIntervalMinutes,
  getLanguageSetting,
  getPathMode,
  getProbeTimeoutMs,
  getProjectState,
  getRemoteDir,
  getStatusMonitorConfig,
  getWorkspaceLocation,
  setKeepAliveEnabled,
  setKeepAliveIntervalMinutes,
  setLanguageSetting,
  setPathMode,
  setRemoteDir,
  setStatusMonitorMetricVisible,
  setStatusMonitorRefreshIntervalSeconds,
  setWorkspaceLocation,
  updateProject,
  type ProjectLoadError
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
import {
  getLocale,
  normalizeLanguageSetting,
  t,
  type LanguageSetting,
  type SupportedLocale
} from './core/i18n';
import { getConnectionWebviewStrings } from './i18n/webviewMessages';
import type {
  MetricKey,
  MetricsMonitorState,
  StatusMonitorConfig
} from './core/notebookMetrics';
import type { PathMode } from './core/paths';
import { getMcpEnableBlocker, type ProjectSettings } from './core/projects';
import { normalizeRemotePath, normalizeServerUrl } from './core/url';
import { createCspNonce, renderWebviewStyleTag } from './core/webviewStyles';
import {
  normalizeWorkspaceLocation,
  type WorkspaceLocation
} from './core/workspaceLocation';
import type { ProbeCoordinator } from './probe';
import type { ServerUrlStore } from './serverUrlStore';
import type { WorkspaceViewController } from './workspaceWebview';

interface ViewState {
  url: string;
  remoteDir: string;
  pathMode: PathMode;
  workspaceLocation: WorkspaceLocation;
  language: LanguageSetting;
  keepAlive?: boolean;
  keepAliveIntervalMinutes?: number;
  syncEnabled?: boolean;
  connected: boolean;
  projectError: ProjectLoadError | null;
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

interface SetLanguageMessage {
  type: 'setLanguage';
  language?: string;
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
  refreshIntervalSeconds?: number | null;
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

interface SetMcpSettingsMessage {
  type: 'setMcpSettings';
  seq?: number;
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

interface RetryLoadProjectMessage {
  type: 'retryLoadProject';
}

interface OpenProjectConfigMessage {
  type: 'openProjectConfig';
  file?: string;
}

type IncomingMessage =
  | SaveMessage
  | DisconnectMessage
  | ReadyMessage
  | AutosaveMessage
  | SetWorkspaceLocationMessage
  | SetLanguageMessage
  | { type: 'toggleWorkingDir' }
  | SetKeepAliveMessage
  | RefreshMetricsMessage
  | SetMetricsRefreshIntervalMessage
  | SetMetricsVisibilityMessage
  | OpenMetricsSettingsMessage
  | SetMcpSettingsMessage
  | CopyMcpConfigMessage
  | RetryLoadProjectMessage
  | OpenProjectConfigMessage;

export interface ConnectionViewMetricsHooks {
  getState: () => MetricsMonitorState;
  onVisibilityChange: (visible: boolean) => void;
  onRefresh: () => void;
  onOpenSettings: () => void;
}

export interface ConnectionViewMcpHooks {
  getState: () => McpUiState;
  onCopyMcpConfig: (format?: McpConfigFormat) => Promise<void>;
}

export interface ConnectionViewProjectHooks {
  onRetryLoad: () => Promise<void>;
  onOpenConfigFile: (file?: string) => Promise<void>;
}

type McpPolicyPatch = Partial<
  Pick<
    ProjectSettings,
    'enabled' | 'permissionMode' | 'allowOutsideRemoteDir' | 'allowCodeExecution'
  >
>;

interface QueuedMcpUpdate {
  generation: number;
  seq: number;
  projectId: string;
  target: string;
  baseRevision: string;
  patch: McpPolicyPatch;
}

export class ConnectionViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = 'kaggleConnector.connection';

  private view?: vscode.WebviewView;
  private mcpQueue: QueuedMcpUpdate[] = [];
  private mcpQueueRunning = false;
  private mcpQueueGeneration = 0;
  private mcpQueueLatestSeq = 0;
  private mcpQueueAckedSeq = 0;
  private mcpChain?: {
    projectId: string;
    target: string;
    fromRevision: string;
    latestRevision: string;
  };

  constructor(
    private readonly serverUrlStore: ServerUrlStore,
    private readonly extensionUri: vscode.Uri,
    private readonly clientFactory: (serverUrl: string) => JupyterClient,
    private readonly onChanged: () => void,
    /** Notified whenever the persisted URL changes; `explicit` marks Save/Clear. */
    private readonly onUrlChange: (url: string, explicit: boolean) => void,
    private readonly log: (message: string) => void,
    private readonly connectionState: ConnectionState,
    private readonly probes: ProbeCoordinator,
    private readonly onWorkingDirSync?: (action: 'connected' | 'toggle', url?: string, dir?: string) => Promise<void>,
    private readonly embeddedWorkspace?: WorkspaceViewController,
    private readonly showOutput?: () => void,
    private readonly metricsHooks?: ConnectionViewMetricsHooks,
    private readonly mcpHooks?: ConnectionViewMcpHooks,
    private readonly onDisconnect?: () => void,
    private readonly projectHooks?: ConnectionViewProjectHooks
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.embeddedWorkspace?.attach(view.webview);
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, 'media'),
        vscode.Uri.joinPath(this.extensionUri, 'dist')
      ]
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

  async syncLocale(
    locale: SupportedLocale = getLocale(),
    language: LanguageSetting = getLanguageSetting()
  ): Promise<void> {
    if (!this.view) {
      return;
    }
    await this.post({
      type: 'locale',
      locale,
      language,
      strings: getConnectionWebviewStrings(locale)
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

  declare syncKeepAliveSettings: (
    keepAlive: boolean,
    keepAliveIntervalMinutes: number
  ) => Promise<void>;

  static {
    if (process.env.KC_KEEP_ALIVE !== '0') {
      ConnectionViewProvider.prototype.syncKeepAliveSettings = async function (
        this: ConnectionViewProvider,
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
      };
    }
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

  cancelPendingMcpUpdates(): void {
    this.mcpQueueGeneration += 1;
    this.mcpQueue = [];
    this.mcpChain = undefined;
    if (this.mcpHooks) {
      void this.syncMcpState({
        ...this.mcpHooks.getState(),
        ackSeq: this.mcpQueueLatestSeq,
        force: true
      });
    }
  }

  async syncMcpState(mcp: McpUiState): Promise<void> {
    if (!this.view) {
      return;
    }
    const ackSeq = typeof mcp.ackSeq === 'number' ? mcp.ackSeq : this.mcpQueueAckedSeq;
    await this.post({
      type: 'mcpState',
      mcp: { ...mcp, ackSeq }
    });
  }

  private async state(): Promise<ViewState> {
    const projectState = getProjectState();
    if (projectState.kind === 'error') {
      return {
        url: '',
        remoteDir: '',
        pathMode: 'workspaceRelative',
        workspaceLocation: getWorkspaceLocation(),
        language: getLanguageSetting(),
        ...(process.env.KC_KEEP_ALIVE !== '0'
          ? { keepAlive: false, keepAliveIntervalMinutes: 10 }
          : {}),
        connected: false,
        projectError: projectState.error
      };
    }
    if (projectState.kind === 'loading') {
      return {
        url: '',
        remoteDir: '',
        pathMode: 'workspaceRelative',
        workspaceLocation: getWorkspaceLocation(),
        language: getLanguageSetting(),
        ...(process.env.KC_KEEP_ALIVE !== '0'
          ? { keepAlive: true, keepAliveIntervalMinutes: 10 }
          : {}),
        connected: false,
        projectError: null
      };
    }
    const url = await this.serverUrlStore.get();
    return {
      url,
      remoteDir: getRemoteDir(),
      pathMode: getPathMode(),
      workspaceLocation: getWorkspaceLocation(),
      language: getLanguageSetting(),
      ...(process.env.KC_KEEP_ALIVE !== '0'
        ? {
            keepAlive: getKeepAliveEnabled(),
            keepAliveIntervalMinutes: getKeepAliveIntervalMinutes()
          }
        : {}),
      syncEnabled: getAutoCdRemoteDir(),
      connected: this.connectionState.connected,
      projectError: null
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
        if (getProjectState().kind === 'uninitialized') {
          await this.serverUrlStore.checkExternalInit();
        }
        await this.syncLocale(getLocale(), getLanguageSetting());
        await this.refresh();
        await this.syncMetricsConfig(getStatusMonitorConfig());
        if (this.metricsHooks) {
          await this.syncMetricsState(this.metricsHooks.getState());
        }
        if (this.mcpHooks) {
          await this.syncMcpState({
            ...this.mcpHooks.getState(),
            ackSeq: this.mcpQueueLatestSeq,
            force: true
          });
        }
        return;
      }

      if (message.type === 'toggleWorkingDir') {
        try {
          await this.onWorkingDirSync?.('toggle');
        } finally {
          await this.refresh();
        }
        return;
      }
      if (message.type === 'retryLoadProject') {
        await this.projectHooks?.onRetryLoad();
        return;
      }

      if (message.type === 'openProjectConfig') {
        const currentState = getProjectState();
        const file =
          typeof message.file === 'string' && message.file
            ? message.file
            : currentState.kind === 'error'
              ? currentState.error.file
              : undefined;
        await this.projectHooks?.onOpenConfigFile(file);
        return;
      }

      if (message.type === 'setMcpSettings') {
        this.enqueueMcpSettings(message);
        return;
      }

      if (message.type === 'copyMcpConfig') {
        const format = isMcpConfigFormat(message.format) ? message.format : undefined;
        await this.mcpHooks?.onCopyMcpConfig(format);
        return;
      }

      if (message.type === 'refreshMetrics') {
        this.metricsHooks?.onRefresh();
        return;
      }

      if (message.type === 'setMetricsRefreshInterval') {
        if (getProjectState().kind === 'error') return;
        if (message.refreshIntervalSeconds === null || typeof message.refreshIntervalSeconds === 'number') {
          try {
            await setStatusMonitorRefreshIntervalSeconds(message.refreshIntervalSeconds);
          } finally {
            await this.syncMetricsConfig(getStatusMonitorConfig());
          }
        }
        return;
      }

      if (message.type === 'setMetricsVisibility') {
        if (getProjectState().kind === 'error') return;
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

      if (message.type === 'setLanguage') {
        const language = normalizeLanguageSetting(message.language);
        if (getLanguageSetting() !== language) {
          await setLanguageSetting(language);
        }
        return;
      }

      if (process.env.KC_KEEP_ALIVE !== '0' && message.type === 'setKeepAlive') {
        if (getProjectState().kind === 'error') return;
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
        if (getProjectState().kind === 'error' || getProjectState().kind === 'loading') return;
        await this.autosave(message);
        return;
      }

      if (message.type === 'disconnect') {
        const disconnectState = getProjectState();
        if (disconnectState.kind === 'error') {
          this.notify('error', disconnectState.error.message);
          return;
        }
        await this.serverUrlStore.pause(true);
        if (this.onDisconnect) {
          this.onDisconnect();
        } else {
          this.connectionState.disconnectManually();
          this.probes.invalidate();
        }
        return;
      }

      if (message.type !== 'save' && message.type !== 'test') {
        return;
      }

      const activeState = getProjectState();
      if (activeState.kind === 'error') {
        throw new Error(activeState.error.message);
      }

      const url = normalizeServerUrl(message.url ?? '');
      const remoteDir = normalizeRemotePath(message.remoteDir ?? '');

      if (message.type === 'save') {
        if (!remoteDir) {
          throw new KaggleError('badRequest', t('cwd.empty'), {
            hint: t('config.remoteDirEmptyHint')
          });
        }
        const pathMode: PathMode =
          message.pathMode === 'basename' ? 'basename' : 'workspaceRelative';

        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: t('wv.saveAndConnectTitle'),
            cancellable: false
          },
          async () => {
            await this.serverUrlStore.set(url);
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
            if (process.env.KC_KEEP_ALIVE !== '0') {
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
            }
            this.onChanged();
            await this.refresh();

            const probe = await this.probes.probeFresh(url);
            if (!probe.alive) {
              this.notify('error', t('wv.savedButConnectFailed', { error: shortError(probe.error) }));
              return;
            }

            const client = this.clientFactory(url);
            let result = await client.test(remoteDir);
            if (!result.exists && remoteDir) {
              await client.ensureDirectories([remoteDir]);
              this.log(t('ext.autoCreatedRemoteDirLog', { dir: remoteDir }));
              result = await client.test(remoteDir);
              this.onChanged();
            }
            await this.onWorkingDirSync?.('connected', url, remoteDir);

            if (result.writable === false) {
              this.notify('warning', t('wv.savedConnectedReadOnly', { path: result.path }));
            } else {
              this.notify(
                'success',
                t('wv.savedConnectedSuccess', {
                  path: result.path || t('rws.jupyterRoot'),
                  writable: result.writable === true ? t('ext.writableSuffix') : ''
                })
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
            title: t('ext.testConnTitle'),
            cancellable: false
          },
          async () => {
            const result = await checkConnection(this.clientFactory(url), remoteDir, getProbeTimeoutMs());
            this.notify(result.kind, result.message);
          }
        );
      }
    } catch (error) {
      if (message.type !== 'test' && isConnectionError(error)) {
        this.connectionState.markDisconnected();
        this.probes.invalidate();
      }
      if (error instanceof KaggleError && error.kind === 'cancelled') {
        this.notify('info', t('rws.cancelledStatus'));
        return;
      }
      this.log(t('wv.opFailedLog', { error: describeError(error) }));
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
  private enqueueMcpSettings(message: SetMcpSettingsMessage): void {
    const seq =
      typeof message.seq === 'number' && Number.isFinite(message.seq)
        ? Math.floor(message.seq)
        : this.mcpQueueLatestSeq + 1;
    this.mcpQueueLatestSeq = Math.max(this.mcpQueueLatestSeq, seq);

    const patch: McpPolicyPatch = {};
    if (typeof message.enabled === 'boolean') {
      patch.enabled = message.enabled;
    }
    if (message.permissionMode !== undefined) {
      patch.permissionMode = normalizeAiPermissionMode(message.permissionMode);
    }
    if (typeof message.allowOutsideRemoteDir === 'boolean') {
      patch.allowOutsideRemoteDir = message.allowOutsideRemoteDir;
    }
    if (typeof message.allowCodeExecution === 'boolean') {
      patch.allowCodeExecution = message.allowCodeExecution;
    }
    if (Object.keys(patch).length === 0) {
      return;
    }

    const state = getProjectState();
    if (state.kind === 'error' || state.kind === 'loading') {
      this.mcpQueueAckedSeq = Math.max(this.mcpQueueAckedSeq, seq);
      if (this.mcpHooks) {
        void this.syncMcpState({ ...this.mcpHooks.getState(), ackSeq: seq, force: true });
      }
      return;
    }

    const current = state.project;
    this.mcpQueue.push({
      generation: this.mcpQueueGeneration,
      seq,
      projectId: current.id,
      target: current.target,
      baseRevision: current.revision,
      patch
    });
    if (!this.mcpQueueRunning) {
      void this.drainMcpQueue();
    }
  }

  private async drainMcpQueue(): Promise<void> {
    if (this.mcpQueueRunning) return;
    this.mcpQueueRunning = true;
    try {
      while (this.mcpQueue.length > 0) {
        const item = this.mcpQueue.shift()!;
        if (item.generation !== this.mcpQueueGeneration) {
          continue;
        }
        const state = getProjectState();
        if (state.kind === 'error' || state.kind === 'loading') {
          this.mcpQueue = [];
          this.mcpChain = undefined;
          this.mcpQueueAckedSeq = this.mcpQueueLatestSeq;
          if (this.mcpHooks) {
            await this.syncMcpState({
              ...this.mcpHooks.getState(),
              ackSeq: this.mcpQueueLatestSeq,
              force: true
            });
          }
          break;
        }

        const current = state.project;
        if (current.id !== item.projectId || current.target !== item.target) {
          continue;
        }

        const expectedRevision =
          this.mcpChain &&
          this.mcpChain.projectId === item.projectId &&
          this.mcpChain.target === item.target &&
          item.baseRevision === this.mcpChain.fromRevision
            ? this.mcpChain.latestRevision
            : item.baseRevision;

        if (item.patch.enabled === true && !current.settings.enabled) {
          const blocker = getMcpEnableBlocker(current);
          if (blocker) {
            this.notify('warning', blocker);
            this.mcpQueue = [];
            this.mcpChain = undefined;
            this.mcpQueueAckedSeq = this.mcpQueueLatestSeq;
            if (this.mcpHooks) {
              await this.syncMcpState({
                ...this.mcpHooks.getState(),
                ackSeq: this.mcpQueueLatestSeq,
                force: true
              });
            }
            break;
          }
          const confirmed = await promptMcpEnableConfirmation(current);
          const after = currentProjectOrUndefined();
          if (
            !confirmed ||
            item.generation !== this.mcpQueueGeneration ||
            !after ||
            after.id !== item.projectId ||
            after.target !== item.target ||
            after.revision !== current.revision
          ) {
            this.mcpQueueAckedSeq = Math.max(this.mcpQueueAckedSeq, item.seq);
            if (this.mcpHooks) {
              await this.syncMcpState({
                ...this.mcpHooks.getState(),
                ackSeq: this.mcpQueueAckedSeq,
                force: true
              });
            }
            continue;
          }
        }

        try {
          const saved = await updateProject({
            expected: state.kind === 'ready' ? expectedRevision : undefined,
            settings: item.patch
          });
          if (item.generation !== this.mcpQueueGeneration) {
            continue;
          }
          if (
            !this.mcpChain ||
            this.mcpChain.projectId !== saved.id ||
            this.mcpChain.target !== saved.target
          ) {
            this.mcpChain = {
              projectId: saved.id,
              target: saved.target,
              fromRevision: item.baseRevision,
              latestRevision: saved.revision
            };
          } else {
            this.mcpChain.latestRevision = saved.revision;
          }
          this.mcpQueueAckedSeq = Math.max(this.mcpQueueAckedSeq, item.seq);
          if (this.mcpQueue.length === 0 && this.mcpHooks) {
            await this.syncMcpState({
              ...this.mcpHooks.getState(),
              ackSeq: this.mcpQueueAckedSeq
            });
          }
        } catch (error) {
          this.mcpQueue = [];
          this.mcpChain = undefined;
          this.mcpQueueAckedSeq = this.mcpQueueLatestSeq;
          this.log(t('wv.mcpUpdateFailedLog', { error: describeError(error) }));
          this.notify('error', shortError(error));
          if (this.mcpHooks) {
            await this.syncMcpState({
              ...this.mcpHooks.getState(),
              ackSeq: this.mcpQueueLatestSeq,
              force: true
            });
          }
          break;
        }
      }
    } finally {
      this.mcpQueueRunning = false;
      this.mcpChain = undefined;
      if (this.mcpQueue.length > 0) {
        void this.drainMcpQueue();
      }
    }
  }

  private async autosave(message: AutosaveMessage): Promise<void> {
    let changed = false;

    if (typeof message.url === 'string' && message.url.trim()) {
      try {
        const url = normalizeServerUrl(message.url);
        const currentUrl = await this.serverUrlStore.get();
        if (currentUrl !== url) {
          await this.serverUrlStore.set(url);
          this.connectionState.syncUrl(url);
          this.probes.invalidate();
          this.onUrlChange(url, false);
          changed = true;
        }
      } catch {
        // Ignore drafts that are not valid yet; the explicit Save button
        // still reports validation errors.
      }
    }

    if (typeof message.remoteDir === 'string' && message.remoteDir.trim()) {
      try {
        const remoteDir = normalizeRemotePath(message.remoteDir);
        if (remoteDir && getRemoteDir() !== remoteDir) {
          await setRemoteDir(remoteDir);
          changed = true;
        }
      } catch {
        // Ignore invalid drafts while editing.
      }
    }

    if (message.pathMode !== undefined) {
      const pathMode: PathMode =
        message.pathMode === 'basename' ? 'basename' : 'workspaceRelative';
      if (getPathMode() !== pathMode) {
        await setPathMode(pathMode);
        changed = true;
      }
    }

    if (changed) {
      this.onChanged();
    }
  }

  private notify(kind: 'success' | 'warning' | 'error' | 'info', message: string): void {
    if (kind === 'error') {
      const viewLogsBtn = t('common.viewLogs');
      void vscode.window.showErrorMessage(message, viewLogsBtn).then((choice) => {
        if (choice === viewLogsBtn) {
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
    const stylePath = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.css');
    const workspaceStyleUri = webview.asWebviewUri(workspaceStylePath);
    const styleUri = webview.asWebviewUri(stylePath);
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.js')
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
    const locale = getLocale();
    const s = getConnectionWebviewStrings(locale);

    return `<!DOCTYPE html>
<html lang="${locale}">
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
    <section id="settingsPane" class="settings-pane" data-i18n-aria-label="aria.connectionSettings" aria-label="${s['aria.connectionSettings']}">
      <div class="settings-scroll">
        <div id="settingsBody" class="settings-body">
          <section id="projectErrorBanner" class="project-error-banner hidden" role="alert" aria-live="assertive">
            <div class="project-error-title" data-i18n="projectError.title">${s['projectError.title']}</div>
            <div id="projectErrorReason" class="project-error-reason"></div>
            <div id="projectErrorPath" class="project-error-path"></div>
            <div class="project-error-actions">
              <button id="projectErrorOpen" class="project-error-btn" type="button" data-i18n="projectError.openConfig">${s['projectError.openConfig']}</button>
              <button id="projectErrorRetry" class="project-error-btn is-primary" type="button" data-i18n="projectError.retry">${s['projectError.retry']}</button>
            </div>
          </section>

          <section id="metricsCard" class="metrics-card is-off" data-i18n-aria-label="metrics.cardAria" aria-label="${s['metrics.cardAria']}">
            <div class="metrics-header">
              <div class="metrics-header-left">
                <span id="metricsDot" class="metrics-dot" aria-hidden="true"></span>
                <span class="metrics-title" data-i18n="metrics.title">${s['metrics.title']}</span>
                <span class="metrics-sep" aria-hidden="true">·</span>
                <span id="metricsStatusText" class="metrics-status-text" data-i18n="metrics.disabled">${s['metrics.disabled']}</span>
              </div>
              <div class="metrics-actions">
                <button id="metricsRefresh" class="metrics-icon-btn" type="button" data-i18n-title="metrics.refreshTitle" data-i18n-aria-label="metrics.refreshTitle" title="${s['metrics.refreshTitle']}" aria-label="${s['metrics.refreshTitle']}">
                  <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" d="M4.681 3H2V2h3.5l.5.5V6H5V4a5 5 0 1 0 4.53-.761l.302-.954A6 6 0 1 1 4.681 3z"/></svg>
                </button>
              </div>
            </div>
            <div id="metricsBody" class="metrics-body"></div>
          </section>

          <div class="connection-form">
            <div class="field-block">
              <div class="label-row label-row-split">
                <div class="label-group">
                  <label for="url">Jupyter URL</label>
                  <button class="info-button" type="button" data-help="url" data-i18n-aria-label="form.urlHelpAria" data-i18n-title="form.helpTitle" aria-label="${s['form.urlHelpAria']}" aria-expanded="false" title="${s['form.helpTitle']}">
                    <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M6.15 6.3c0-1.15.85-1.95 1.9-1.95s1.9.8 1.9 1.9c0 1.5-1.9 1.6-1.9 3.05" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="8.05" cy="11.3" r="0.95" fill="currentColor"/></svg>
                  </button>
                </div>
                <button id="testConnection" class="test-connection" type="button" data-i18n="form.test">${s['form.test']}</button>
              </div>
              <div class="row url-row">
                <input id="url" class="mono-input" type="text" autocomplete="off" spellcheck="false"
                  placeholder="https://kkb-production.jupyter-proxy.kaggle.net/k/.../proxy">
                <button id="save" class="connect-btn is-primary" type="button">${s['form.connect']}</button>
              </div>
            </div>

            <div class="field-block">
              <div class="label-row label-row-split">
                <div class="label-group">
                  <label for="remoteDir" data-i18n="form.remoteDirLabel">${s['form.remoteDirLabel']}</label>
                  <button class="info-button" type="button" data-help="remoteDir" data-i18n-aria-label="form.remoteDirHelpAria" data-i18n-title="form.helpTitle" aria-label="${s['form.remoteDirHelpAria']}" aria-expanded="false" title="${s['form.helpTitle']}">
                    <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M6.15 6.3c0-1.15.85-1.95 1.9-1.95s1.9.8 1.9 1.9c0 1.5-1.9 1.6-1.9 3.05" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="8.05" cy="11.3" r="0.95" fill="currentColor"/></svg>
                  </button>
                </div>
                <span class="field-meta-tag">REMOTE_DIR</span>
              </div>
              <div class="prefix-input">
                <span class="input-prefix" aria-hidden="true">/kaggle/working/</span>
                <input id="remoteDir" class="mono-input" type="text" autocomplete="off" spellcheck="false"
                  data-i18n-placeholder="form.remoteDirPlaceholder" placeholder="${s['form.remoteDirPlaceholder']}">
              </div>
            </div>
          </div>
        </div>
        <div id="settingsScrollbar" class="custom-scrollbar" aria-hidden="true">
          <div id="settingsScrollbarThumb" class="custom-scrollbar-thumb"></div>
        </div>
      </div>
    </section>

    <div id="paneSash" class="pane-sash hidden" role="separator" aria-orientation="horizontal" data-i18n-aria-label="sashAria" aria-label="${s['sashAria']}" tabindex="0"></div>

    <section id="workspacePane" class="workspace-pane hidden" aria-label="Kaggle Workspace">
      <div class="workspace-header">
        <button id="workspaceToggle" class="workspace-title-btn" type="button" aria-expanded="true" aria-label="Kaggle Workspace">
          <span class="workspace-chevron" aria-hidden="true">
            <svg viewBox="0 0 16 16"><path d="M5.7 13.7L5 13l4.6-4.6L5 3.7l.7-.7 5 5v.7l-5 5z"/></svg>
          </span>
          <span class="workspace-title">KAGGLE WORKSPACE</span>
        </button>
        <div class="workspace-actions">
          <button id="workspaceNewFile" class="workspace-icon-btn hidden" type="button" data-i18n-title="workspace.newFileTitle" data-i18n-aria-label="workspace.newFileAria" title="${s['workspace.newFileTitle']}" aria-label="${s['workspace.newFileAria']}">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M9.5 1.1l3.4 3.5.1.4v2h-1V6H8V2H3v11h4v1H2.5l-.5-.5v-12l.5-.5h6.7l.3.1zM9 2v3h2.9L9 2zm4 14h-1v-3H9v-1h3V9h1v3h3v1h-3v3z"/></svg>
          </button>
          <button id="workspaceNewFolder" class="workspace-icon-btn hidden" type="button" data-i18n-title="workspace.newFolderTitle" data-i18n-aria-label="workspace.newFolderAria" title="${s['workspace.newFolderTitle']}" aria-label="${s['workspace.newFolderAria']}">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M14.5 2H7.71l-.85-.85L6.51 1h-5l-.5.5v11l.5.5H7v-1H2V6h4.5l.35-.15.86-.86H14v2h1V2.5l-.5-.5zM6.29 5H2V2h4.29l.86.85.35.15H14v1H7.5l-.35.15-.86.85zM13 16h-1v-3H9v-1h3V9h1v3h3v1h-3v3z"/></svg>
          </button>
          <button id="workspaceRefresh" class="workspace-icon-btn" type="button" data-i18n-title="workspace.refreshTitle" data-i18n-aria-label="workspace.refreshTitle" title="${s['workspace.refreshTitle']}" aria-label="${s['workspace.refreshTitle']}">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" d="M4.681 3H2V2h3.5l.5.5V6H5V4a5 5 0 1 0 4.53-.761l.302-.954A6 6 0 1 1 4.681 3z"/></svg>
          </button>
        </div>
      </div>
      <div id="workspaceBodyWrap" class="contents-scroll">
        <div id="contentsBody" class="contents-body" role="tree" aria-multiselectable="true" data-i18n-aria-label="workspace.treeAria" aria-label="${s['workspace.treeAria']}"></div>
        <div id="contentsScrollbar" class="custom-scrollbar" aria-hidden="true">
          <div id="contentsScrollbarThumb" class="custom-scrollbar-thumb"></div>
        </div>
      </div>
    </section>
  </div>

  <div id="settingsDrawerBackdrop" class="drawer-backdrop" aria-hidden="true" hidden></div>
  <aside id="settingsDrawer" class="settings-drawer" role="dialog" aria-modal="true" data-i18n-aria-label="drawer.aria" aria-label="${s['drawer.aria']}" aria-hidden="true" hidden>
    <div class="drawer-header">
      <span class="drawer-title" data-i18n="drawer.title">${s['drawer.title']}</span>
      <button id="drawerClose" class="drawer-close-btn" type="button" data-i18n-title="drawer.closeTitle" data-i18n-aria-label="drawer.closeTitle" title="${s['drawer.closeTitle']}" aria-label="${s['drawer.closeTitle']}">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 8.707l3.646 3.647.708-.707L8.707 8l3.647-3.646-.707-.708L8 7.293 4.354 3.646l-.707.708L7.293 8l-3.646 3.646.707.708L8 8.707z"/></svg>
      </button>
    </div>
    <div class="drawer-scroll">
      <div id="drawerBody" class="drawer-body">
        <section class="drawer-section" data-i18n-aria-label="drawer.sectionWorkspaceAria" aria-label="${s['drawer.sectionWorkspaceAria']}">
          <div class="field-block">
            <div class="label-row">
              <div class="label-group">
                <label for="language" data-i18n="drawer.languageLabel">${s['drawer.languageLabel']}</label>
              </div>
            </div>
            <div class="select-wrap">
              <select id="language" data-i18n-aria-label="drawer.languageAria" aria-label="${s['drawer.languageAria']}">
                <option value="auto" data-i18n="drawer.languageAuto">${s['drawer.languageAuto']}</option>
                <option value="en">English</option>
                <option value="zh-CN">简体中文</option>
              </select>
              <svg class="select-chevron" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M4.5 6.25L8 9.75l3.5-3.5"/></svg>
            </div>
          </div>

          <div class="drawer-two-col">
            <div class="field-block">
              <div class="label-row">
                <div class="label-group">
                  <label for="pathMode" data-i18n="drawer.pathModeLabel">${s['drawer.pathModeLabel']}</label>
                  <button class="info-button" type="button" data-help="pathMode" data-i18n-aria-label="drawer.pathModeHelpAria" data-i18n-title="form.helpTitle" aria-label="${s['drawer.pathModeHelpAria']}" aria-expanded="false" title="${s['form.helpTitle']}">
                    <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M6.15 6.3c0-1.15.85-1.95 1.9-1.95s1.9.8 1.9 1.9c0 1.5-1.9 1.6-1.9 3.05" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="8.05" cy="11.3" r="0.95" fill="currentColor"/></svg>
                  </button>
                </div>
              </div>
              <div class="select-wrap">
                <select id="pathMode" data-i18n-aria-label="drawer.pathModeLabel" aria-label="${s['drawer.pathModeLabel']}">
                  <option value="workspaceRelative" data-i18n="drawer.pathModeRelative">${s['drawer.pathModeRelative']}</option>
                  <option value="basename" data-i18n="drawer.pathModeBasename">${s['drawer.pathModeBasename']}</option>
                </select>
                <svg class="select-chevron" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M4.5 6.25L8 9.75l3.5-3.5"/></svg>
              </div>
            </div>

            <div class="field-block">
              <div class="label-row">
                <div class="label-group">
                  <label for="workspaceLocation" data-i18n="drawer.workspaceLocationLabel">${s['drawer.workspaceLocationLabel']}</label>
                  <button class="info-button" type="button" data-help="workspaceLocation" data-i18n-aria-label="drawer.workspaceLocationHelpAria" data-i18n-title="form.helpTitle" aria-label="${s['drawer.workspaceLocationHelpAria']}" aria-expanded="false" title="${s['form.helpTitle']}">
                    <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M6.15 6.3c0-1.15.85-1.95 1.9-1.95s1.9.8 1.9 1.9c0 1.5-1.9 1.6-1.9 3.05" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="8.05" cy="11.3" r="0.95" fill="currentColor"/></svg>
                  </button>
                </div>
              </div>
              <div class="select-wrap">
                <select id="workspaceLocation" data-i18n-aria-label="drawer.workspaceLocationLabel" aria-label="${s['drawer.workspaceLocationLabel']}">
                  <option value="sidebar" selected data-i18n="drawer.locationSidebar">${s['drawer.locationSidebar']}</option>
                  <option value="explorer" data-i18n="drawer.locationExplorer">${s['drawer.locationExplorer']}</option>
                </select>
                <svg class="select-chevron" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M4.5 6.25L8 9.75l3.5-3.5"/></svg>
              </div>
            </div>
          </div>
          <div class="sync-setting">
            <label class="field-label" for="workingDirSync" data-i18n="drawer.sync">${s['drawer.sync']}</label>
            <label class="vscode-switch">
              <input id="workingDirSync" type="checkbox" role="switch" aria-describedby="syncHelp">
              <span class="vscode-switch-track" aria-hidden="true"><span class="vscode-switch-thumb"></span></span>
            </label>
            <small id="syncHelp" data-i18n="drawer.syncHelp">${s['drawer.syncHelp']}</small>
          </div>${
            process.env.KC_KEEP_ALIVE !== '0'
              ? `

          <div class="keepalive-row">
            <div class="label-group">
              <label class="field-label" for="keepAlive" data-i18n="keepAlive.label">${s['keepAlive.label']}</label>
              <button class="info-button" type="button" data-help="keepAlive" data-i18n-aria-label="keepAlive.helpAria" data-i18n-title="form.helpTitle" aria-label="${s['keepAlive.helpAria']}" aria-expanded="false" title="${s['form.helpTitle']}">
                <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M6.15 6.3c0-1.15.85-1.95 1.9-1.95s1.9.8 1.9 1.9c0 1.5-1.9 1.6-1.9 3.05" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="8.05" cy="11.3" r="0.95" fill="currentColor"/></svg>
              </button>
            </div>
            <div class="keepalive-controls">
              <div id="keepAliveIntervalGroup" class="keepalive-interval-group">
                <input id="keepAliveInterval" class="keepalive-number" type="number" min="1" max="30" step="1" inputmode="numeric" data-i18n-aria-label="keepAlive.intervalAria" aria-label="${s['keepAlive.intervalAria']}">
                <span class="keepalive-unit" aria-hidden="true" data-i18n="keepAlive.unit">${s['keepAlive.unit']}</span>
              </div>
              <label class="vscode-switch" data-i18n-title="keepAlive.switchTitle" title="${s['keepAlive.switchTitle']}">
                <input id="keepAlive" type="checkbox" role="switch" data-i18n-aria-label="keepAlive.switchAria" aria-label="${s['keepAlive.switchAria']}">
                <span class="vscode-switch-track" aria-hidden="true"><span class="vscode-switch-thumb"></span></span>
              </label>
            </div>
          </div>`
              : ''
          }
        </section>

        <div class="drawer-divider" role="separator"></div>

        <section class="drawer-section" data-i18n-aria-label="drawer.sectionMetricsAria" aria-label="${s['drawer.sectionMetricsAria']}">
          <div class="section-inline-header">
            <div class="label-group">
              <label class="field-label" for="metricsInterval" data-i18n="drawer.statusMonitorLabel">${s['drawer.statusMonitorLabel']}</label>
              <button class="info-button" type="button" data-help="statusMonitor" data-i18n-aria-label="drawer.statusMonitorHelpAria" data-i18n-title="form.helpTitle" aria-label="${s['drawer.statusMonitorHelpAria']}" aria-expanded="false" title="${s['form.helpTitle']}">
                <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M6.15 6.3c0-1.15.85-1.95 1.9-1.95s1.9.8 1.9 1.9c0 1.5-1.9 1.6-1.9 3.05" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="8.05" cy="11.3" r="0.95" fill="currentColor"/></svg>
              </button>
            </div>
            <div class="select-wrap select-compact">
              <select id="metricsInterval" data-i18n-aria-label="drawer.refreshIntervalAria" aria-label="${s['drawer.refreshIntervalAria']}">
                <option value="off" data-i18n="drawer.refreshOff">${s['drawer.refreshOff']}</option>
                <option value="0" data-i18n="drawer.refreshManual">${s['drawer.refreshManual']}</option>
                <option value="5" data-i18n="drawer.refreshEvery5">${s['drawer.refreshEvery5']}</option>
                <option value="10" data-i18n="drawer.refreshEvery10">${s['drawer.refreshEvery10']}</option>
                <option value="15" data-i18n="drawer.refreshEvery15">${s['drawer.refreshEvery15']}</option>
                <option value="30" data-i18n="drawer.refreshEvery30">${s['drawer.refreshEvery30']}</option>
                <option value="60" data-i18n="drawer.refreshEvery60">${s['drawer.refreshEvery60']}</option>
              </select>
              <svg class="select-chevron" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M4.5 6.25L8 9.75l3.5-3.5"/></svg>
            </div>
          </div>

          <div class="metric-strip-block">
            <div class="metric-strip-header">
              <span class="field-sublabel" data-i18n="drawer.sidebarShow">${s['drawer.sidebarShow']}</span>
              <span id="sidebarMetricsCount" class="metric-strip-count">5/5</span>
            </div>
            <div class="metric-strip" role="group" data-i18n-aria-label="drawer.sidebarShowAria" aria-label="${s['drawer.sidebarShowAria']}">
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="sidebar" data-metrics-key="cpu"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label">CPU</span><span class="strip-indicator" aria-hidden="true"></span></label>
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="sidebar" data-metrics-key="ram"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label">RAM</span><span class="strip-indicator" aria-hidden="true"></span></label>
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="sidebar" data-metrics-key="gpu"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label">GPU</span><span class="strip-indicator" aria-hidden="true"></span></label>
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="sidebar" data-metrics-key="disk"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label" data-i18n="drawer.metricDisk">${s['drawer.metricDisk']}</span><span class="strip-indicator" aria-hidden="true"></span></label>
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="sidebar" data-metrics-key="sessionDuration"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label" data-i18n="drawer.metricDuration">${s['drawer.metricDuration']}</span><span class="strip-indicator" aria-hidden="true"></span></label>
            </div>
          </div>

          <div class="metric-strip-block">
            <div class="metric-strip-header">
              <span class="field-sublabel" data-i18n="drawer.statusBarShow">${s['drawer.statusBarShow']}</span>
              <span id="statusBarMetricsCount" class="metric-strip-count">3/5</span>
            </div>
            <div class="metric-strip" role="group" data-i18n-aria-label="drawer.statusBarShowAria" aria-label="${s['drawer.statusBarShowAria']}">
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="statusBar" data-metrics-key="cpu"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label">CPU</span><span class="strip-indicator" aria-hidden="true"></span></label>
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="statusBar" data-metrics-key="ram"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label">RAM</span><span class="strip-indicator" aria-hidden="true"></span></label>
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="statusBar" data-metrics-key="gpu"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label">GPU</span><span class="strip-indicator" aria-hidden="true"></span></label>
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="statusBar" data-metrics-key="disk"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label" data-i18n="drawer.metricDisk">${s['drawer.metricDisk']}</span><span class="strip-indicator" aria-hidden="true"></span></label>
              <label class="metric-strip-item"><input type="checkbox" data-metrics-region="statusBar" data-metrics-key="sessionDuration"><svg class="strip-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg><span class="strip-label" data-i18n="drawer.metricDuration">${s['drawer.metricDuration']}</span><span class="strip-indicator" aria-hidden="true"></span></label>
            </div>
          </div>
        </section>

        <div class="drawer-divider" role="separator"></div>

        <section class="drawer-section" data-i18n-aria-label="drawer.sectionMcpAria" aria-label="${s['drawer.sectionMcpAria']}">
          <div class="setting-header-row">
            <div class="label-group">
              <label class="section-heading" for="mcpEnabled">Kaggle Connector MCP</label>
              <button class="info-button" type="button" data-help="mcp" data-i18n-aria-label="drawer.mcpHelpAria" data-i18n-title="form.helpTitle" aria-label="${s['drawer.mcpHelpAria']}" aria-expanded="false" title="${s['form.helpTitle']}">
                <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.25"/><path d="M6.15 6.3c0-1.15.85-1.95 1.9-1.95s1.9.8 1.9 1.9c0 1.5-1.9 1.6-1.9 3.05" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><circle cx="8.05" cy="11.3" r="0.95" fill="currentColor"/></svg>
              </button>
            </div>
            <label class="vscode-switch" data-i18n-title="drawer.mcpSwitchTitle" title="${s['drawer.mcpSwitchTitle']}">
              <input id="mcpEnabled" type="checkbox" role="switch" data-i18n-aria-label="drawer.mcpSwitchAria" aria-label="${s['drawer.mcpSwitchAria']}">
              <span class="vscode-switch-track" aria-hidden="true"><span class="vscode-switch-thumb"></span></span>
            </label>
          </div>

          <div id="mcpSubControls" class="mcp-sub-controls">
            <div class="field-block">
              <div class="field-sublabel" data-i18n="drawer.mcpPermLabel">${s['drawer.mcpPermLabel']}</div>
              <div id="mcpPermissionMode" class="segmented segmented-3" role="radiogroup" data-i18n-aria-label="drawer.mcpPermAria" aria-label="${s['drawer.mcpPermAria']}">
                <button class="segmented-btn" type="button" role="radio" aria-checked="false" data-value="readOnly" data-i18n="drawer.mcpPermReadOnly" data-i18n-title="drawer.mcpPermReadOnlyHint" title="${s['drawer.mcpPermReadOnlyHint']}">${s['drawer.mcpPermReadOnly']}</button>
                <button class="segmented-btn is-active" type="button" role="radio" aria-checked="true" data-value="readWrite" data-i18n="drawer.mcpPermReadWrite" data-i18n-title="drawer.mcpPermReadWriteHint" title="${s['drawer.mcpPermReadWriteHint']}">${s['drawer.mcpPermReadWrite']}</button>
                <button class="segmented-btn is-high-risk" type="button" role="radio" aria-checked="false" data-value="full" data-i18n="drawer.mcpPermFull" data-i18n-title="drawer.mcpPermFullHint" title="${s['drawer.mcpPermFullHint']}">${s['drawer.mcpPermFull']}</button>
              </div>
              <div id="mcpPermissionHint" class="permission-hint">
                <svg class="hint-icon hint-icon-safe" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" d="M8 1.8l5 2v4.1c0 3.1-2.1 5.3-5 6.3-2.9-1-5-3.2-5-6.3V3.8l5-2z"/><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" d="M5.7 8.1l1.6 1.6 3.1-3.3"/></svg>
                <svg class="hint-icon hint-icon-warn" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" d="M8 2.2L1.8 13.2h12.4L8 2.2z"/><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" d="M8 6.1v3.2"/><circle cx="8" cy="11.2" r="0.75" fill="currentColor"/></svg>
                <span id="mcpPermissionHintText">${s['drawer.mcpPermReadWriteHint']}</span>
              </div>
            </div>

            <div class="switch-row">
              <div class="switch-row-text">
                <label class="switch-row-title" for="mcpAllowOutsideRemoteDir" data-i18n="drawer.mcpOutsideTitle" data-i18n-title="drawer.mcpOutsideTooltip" title="${s['drawer.mcpOutsideTooltip']}">${s['drawer.mcpOutsideTitle']}</label>
                <span class="switch-row-sub" data-i18n="drawer.mcpOutsideSub">${s['drawer.mcpOutsideSub']}</span>
              </div>
              <label class="vscode-switch">
                <input id="mcpAllowOutsideRemoteDir" type="checkbox" role="switch" data-i18n-aria-label="drawer.mcpOutsideAria" aria-label="${s['drawer.mcpOutsideAria']}">
                <span class="vscode-switch-track" aria-hidden="true"><span class="vscode-switch-thumb"></span></span>
              </label>
            </div>

            <div class="switch-row">
              <div class="switch-row-text">
                <label class="switch-row-title" for="mcpAllowCodeExecution" data-i18n="drawer.mcpCodeTitle" data-i18n-title="drawer.mcpCodeTooltip" title="${s['drawer.mcpCodeTooltip']}">${s['drawer.mcpCodeTitle']}</label>
                <span class="switch-row-sub" data-i18n="drawer.mcpCodeSub">${s['drawer.mcpCodeSub']}</span>
              </div>
              <label class="vscode-switch">
                <input id="mcpAllowCodeExecution" type="checkbox" role="switch" data-i18n-aria-label="drawer.mcpCodeAria" aria-label="${s['drawer.mcpCodeAria']}">
                <span class="vscode-switch-track" aria-hidden="true"><span class="vscode-switch-thumb"></span></span>
              </label>
            </div>

            <div class="field-block mcp-copy-group">
              <label class="field-sublabel" for="mcpFormat" data-i18n="drawer.mcpFormatLabel">${s['drawer.mcpFormatLabel']}</label>
              <div class="select-wrap">
                <select id="mcpFormat" data-i18n-aria-label="drawer.mcpFormatAria" aria-label="${s['drawer.mcpFormatAria']}">
                  <option value="mcpServers" data-i18n="drawer.mcpFormatGeneric">${s['drawer.mcpFormatGeneric']}</option>
                  <option value="vscode">VS Code (.vscode/mcp.json)</option>
                  <option value="claudeCli" data-i18n="drawer.mcpFormatClaudeCli">${s['drawer.mcpFormatClaudeCli']}</option>
                  <option value="codexToml">Codex CLI (config.toml)</option>
                </select>
                <svg class="select-chevron" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M4.5 6.25L8 9.75l3.5-3.5"/></svg>
              </div>
            </div>

            <button id="mcpCopyConfig" class="mcp-copy-btn" type="button">
              <svg class="btn-icon icon-copy" viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8.5" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.35"/><path fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" d="M3.5 10.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v.5"/></svg>
              <svg class="btn-icon icon-check" viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M3.2 8.4l3.1 3.1 6.5-6.6"/></svg>
              <span id="mcpCopyConfigLabel" data-i18n="drawer.mcpCopyBtn">${s['drawer.mcpCopyBtn']}</span>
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
  <div id="contextMenu" class="context-menu hidden" role="menu" data-i18n-aria-label="drawer.contextMenuAria" aria-label="${s['drawer.contextMenuAria']}" tabindex="-1"></div>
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
