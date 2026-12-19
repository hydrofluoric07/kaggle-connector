import { checkConnection } from './checkConnection';
import { watchEditors } from './editorSync';
import { projectClient } from './core/clientFactory';
import * as vscode from 'vscode';
import { McpHost } from './mcpHost';
import { JupyterClient, type SessionProbeResult } from './client';
import {
  currentProjectOrUndefined,
  currentProject,
  updateProject,
  getAutoCdRemoteDir,
  getConcurrency,
  getConflictPolicy,
  getExclude,
  getKeepAliveEnabled,
  getKeepAliveIntervalMinutes,
  getLanguageSetting,
  getMaxFileSizeMB,
  getPathMode,
  getProbeTimeoutMs,
  getProjectState,
  getRemoteDir,
  getRetryCount,
  getSkipUnchanged,
  getStatusMonitorConfig,
  getTimeoutMs,
  getWorkspaceLocation,
  isProjectPersisted,
  onProjectChange,
  onProjectStateChange,
  resolveActiveLocale,
  setRemoteDir,
  type ProjectLoadError,
  type ProjectState
} from './config';
import { ConnectionState } from './core/connectionState';
import { defaultSettings } from './core/projects';
import {
  describeError,
  formatSessionProblem,
  isSessionError,
  KaggleError,
  shortError
} from './core/errors';
import { getLocale, setLocale, t } from './core/i18n';
import { tKeepAlive } from './i18n/keepAliveMessages';
import {
  formatStatusBarText,
  formatStatusBarTooltipLines,
  type MetricsMonitorState
} from './core/notebookMetrics';
import {
  redactSensitiveUrls,
  displayServerUrl,
  normalizeRemotePath,
  normalizeServerUrl
} from './core/url';
import { WORKSPACE_VIEW_IDS } from './core/workspaceLocation';
import { KaggleJupyterServers } from './jupyter';
import { KeepAliveManager, type KeepAliveStatusSnapshot } from './keepAlive';
import { NotebookMetricsManager } from './metricsMonitor';
import { ProbeCoordinator } from './probe';
import { resolveProxy } from './proxy';
import { KaggleRemoteFileSystemProvider, REMOTE_SCHEME } from './remoteFs';
import { RemoteWorkspaceService } from './remoteWorkspaceService';
import { ServerUrlStore } from './serverUrlStore';
import {
  collectSelections,
  executeUpload,
  planUploads,
  preflightUploads,
  type PlannedFile,
  type UploadConfig,
  type UploadSummary
} from './upload';
import { ConnectionViewProvider } from './webview';
import { resolveConsent, WorkingDirSyncManager } from './workingDirSync';
import { WorkspaceViewHost } from './workspaceWebview';

let output: vscode.OutputChannel;
let statusBar: vscode.StatusBarItem;
let metricsStatusBar: vscode.StatusBarItem;
let remoteFileSystem: KaggleRemoteFileSystemProvider | undefined;
let metricsMonitor: NotebookMetricsManager | undefined;
let mcpHost: McpHost | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  setLocale(resolveActiveLocale());
  output = vscode.window.createOutputChannel('Kaggle Connector');
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  metricsStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
  context.subscriptions.push(output, statusBar, metricsStatusBar);

  const serverUrlStore = new ServerUrlStore(context.secrets, log);
  context.subscriptions.push(serverUrlStore);
  const loadServerUrl = async (): Promise<string> => {
    const state = getProjectState();
    if (state.kind === 'error' || state.kind === 'loading' || state.kind === 'uninitialized') {
      return '';
    }
    const url = await serverUrlStore.get();
    return currentProjectOrUndefined()?.paused ? '' : url;
  };

  const connectionState = new ConnectionState();
  const probes = new ProbeCoordinator({
    clientFactory: createClient,
    getTimeoutMs: getProbeTimeoutMs,
    state: connectionState
  });
  const jupyterServers = new KaggleJupyterServers({
    loadUrl: loadServerUrl,
    log
  });
  context.subscriptions.push(jupyterServers);

  let sessionBackground:
    | { sync(): void; syncUi(): void; tooltip(): string }
    | undefined;
  if (process.env.KC_KEEP_ALIVE !== '0') {
    const manager = new KeepAliveManager({
      clientFactory: createClient,
      loadUrl: loadServerUrl,
      isEnabled: () => isProjectPersisted() && getKeepAliveEnabled(),
      claimPing: () => serverUrlStore.claimPing(),
      getIntervalMs: () => getKeepAliveIntervalMinutes() * 60 * 1000,
      getDeadlineMs: getProbeTimeoutMs,
      state: connectionState,
      log,
      onDidChange: () => {
        updateStatusBar();
      }
    });
    context.subscriptions.push(manager);
    sessionBackground = {
      sync: () => manager.sync(),
      syncUi: () => {
        void provider?.syncKeepAliveSettings(getKeepAliveEnabled(), getKeepAliveIntervalMinutes());
      },
      tooltip: () => formatKeepAliveTooltip(manager.getStatus())
    };
  }

  const workingDirSync = new WorkingDirSyncManager({
    clientFactory: createClient,
    loadUrl: loadServerUrl,
    getRemoteDir,
    isEnabled: getAutoCdRemoteDir,
    projectId: () => currentProject().id,
    state: connectionState,
    log
  });
  context.subscriptions.push(workingDirSync);

  let workspaceView: WorkspaceViewHost;
  let provider: ConnectionViewProvider | undefined;

  const metrics = new NotebookMetricsManager({
    clientFactory: createClient,
    loadUrl: loadServerUrl,
    getConfig: getStatusMonitorConfig,
    getProbeTimeoutMs,
    state: connectionState,
    log,
    onDidChange: (metricsState) => {
      updateMetricsStatusBar(metricsState);
      void provider?.syncMetricsState(metricsState);
    }
  });
  metrics.setWindowFocused(vscode.window.state.focused);
  metricsMonitor = metrics;
  context.subscriptions.push({
    dispose: () => {
      void metrics.dispose();
    }
  });

  let lastAppliedUrl = '';
  const applyUrlToJupyter = (url: string, explicit: boolean): void => {
    jupyterServers.setUrl(url);
    if (url !== lastAppliedUrl) {
      lastAppliedUrl = url;
      metrics.resetForUrlChange();
    }
    if (!url) {
      workingDirSync.reset();
      return;
    }
    void jupyterServers.ensureRegistered({ promptIfMissing: explicit }).catch((error) => {
      log(t('jupyter.registerFailed', { error: shortError(error) }));
    });
  };

  const remoteService = new RemoteWorkspaceService({
    context,
    loadUrl: loadServerUrl,
    clientFactory: createClient,
    connectionState,
    probes,
    log,
    showOutput: () => output.show(),
    onMutated: (hint) => {
      void workspaceView.handleMutationHint(hint);
    },
    onRemoteDirUpdated: () => {
      updateStatusBar();
      void provider?.refresh();
      void workingDirSync.sync({ force: true });
    },
    onWorkingDirCreated: () => {
      void workingDirSync.onRemoteDirCreated();
    }
  });

  workspaceView = new WorkspaceViewHost({
    context,
    extensionUri: context.extensionUri,
    getLocation: getWorkspaceLocation,
    loadUrl: loadServerUrl,
    clientFactory: createClient,
    connectionState,
    probes,
    service: remoteService,
    log,
    onWorkingDirCreated: () => {
      void workingDirSync.onRemoteDirCreated();
    }
  });
  context.subscriptions.push(
    workspaceView,
    vscode.window.registerWebviewViewProvider(WORKSPACE_VIEW_IDS.explorer, workspaceView.explorer, {
      webviewOptions: { retainContextWhenHidden: true }
    })
  );

  context.subscriptions.push(
    connectionState.onDidChange((connected) => {
      void vscode.commands
        .executeCommand('setContext', 'kaggleConnector.connected', connected)
        .then(undefined, () => undefined);
      updateStatusBar();
      sessionBackground?.sync();
      metrics.sync();
      updateMetricsStatusBar(metrics.getState());
      void provider?.syncConnectionState(connected);
      void workspaceView.refreshContents();
      if (connected) void workingDirSync.sync();
      else workingDirSync.reset();
    })
  );
  // Until a URL is persisted and the session answers, the explorer item stays
  // visible (when-condition) but greyed out (enablement).
  void vscode.commands
    .executeCommand('setContext', 'kaggleConnector.connected', false)
    .then(undefined, () => undefined);

  const openStatusSettings = (): void => {
    void vscode.commands.executeCommand(
      'workbench.action.openSettings',
      'kaggleConnector.statusMonitor'
    );
  };

  let askingSync = false;
  async function chooseSync(action: 'toggle' | 'connected', url?: string, dir?: string): Promise<void> {
    const project = currentProject();
    if (askingSync || (action === 'connected' &&
      (url !== connectionState.url || !connectionState.connected || dir !== project.settings.remoteDir ||
       project.settings.workingDirSyncConsent !== 'pending'))) return;
    askingSync = true;
    const generation = connectionState.urlGeneration;
    try {
      const stopping = getAutoCdRemoteDir();
      const yes = t('cwd.yes');
      const remove = t('cwd.remove');
      const choice = stopping
        ? await vscode.window.showWarningMessage(t('cwd.stop'), { modal: true }, t('cwd.off'), remove)
        : await vscode.window.showInformationMessage(t('cwd.ask'), {
            modal: true, detail: t('cwd.help') + ' ' + t('cwd.optional') + '\n/kaggle/working/' + project.settings.remoteDir
          }, yes, t('cwd.no'));
      const active = currentProjectOrUndefined();
      const consent = resolveConsent(project, active, generation === connectionState.urlGeneration,
        choice === undefined ? undefined : choice === yes);
      if (!consent || (action === 'connected' && !connectionState.connected)) return;
      const allowed = consent === 'allowed';
      const saved = await updateProject({ expected: project.revision, settings: {
        autoCdRemoteDir: allowed, workingDirSyncConsent: consent
      } });
      if (currentProjectOrUndefined()?.revision !== saved.revision) return;
      if (allowed) await workingDirSync.sync();
      else if (choice === remove && !(await workingDirSync.removeStartup().catch(() => false))) {
        void vscode.window.showWarningMessage(t('cwd.cleanupFailed'));
      }
      await provider?.refresh();
    } finally {
      askingSync = false;
    }
  }

  const disconnectSession = (): void => {
    if (connectionState.manuallyDisconnected) return;
    connectionState.disconnectManually();
    probes.invalidate();
    applyUrlToJupyter('', false);
    updateStatusBar();
    void workspaceView.refreshContents();
    log(t('ext.manualDisconnectLog'));
    vscode.window.setStatusBarMessage(t('ext.manualDisconnectStatus'), 3000);
  };

  provider = new ConnectionViewProvider(
    serverUrlStore,
    context.extensionUri,
    createClient,
    () => {
      updateStatusBar();
      void workspaceView.refreshContents();
    },
    applyUrlToJupyter,
    log,
    connectionState,
    probes,
    chooseSync,
    workspaceView.embedded,
    () => output.show(),
    {
      getState: () => metrics.getState(),
      onVisibilityChange: (visible) => {
        metrics.setSidebarVisible(visible);
      },
      onRefresh: () => {
        void metrics.refreshNow();
      },
      onOpenSettings: openStatusSettings
    },
    {
      getState: () => mcpHost!.getUiState(),
      onCopyMcpConfig: async (format) => {
        await mcpHost?.copyMcpConfig(format);
      }
    },
    disconnectSession,
    {
      onRetryLoad: retryLoadProject,
      onOpenConfigFile: openConfigFile
    }
  );

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ConnectionViewProvider.viewType, provider, {
      // Keep unsaved input while switching between sidebar views. Persisted
      // URL/REMOTE_DIR are rehydrated through the webview's "ready" handshake.
      webviewOptions: { retainContextWhenHidden: true }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('kaggleConnector.upload', upload),
    vscode.commands.registerCommand('kaggleConnector.uploadCurrent', uploadCurrent),
    vscode.commands.registerCommand('kaggleConnector.setServerUrl', setServerUrl),
    vscode.commands.registerCommand('kaggleConnector.setRemoteDir', setRemoteDirCommand),
    vscode.commands.registerCommand('kaggleConnector.saveAndConnect', async () => {
      const handled = await provider?.triggerSaveAndConnect();
      if (!handled) {
        await vscode.commands.executeCommand('kaggleConnector.connection.focus');
        await provider?.triggerSaveAndConnect();
      }
    }),
    vscode.commands.registerCommand('kaggleConnector.testConnection', testConnection),
    vscode.commands.registerCommand('kaggleConnector.clearServerUrl', clearServerUrl),
    vscode.commands.registerCommand('kaggleConnector.syncKernelWorkingDir', syncKernelWorkingDir),
    vscode.commands.registerCommand('kaggleConnector.refreshNotebookStatus', async () => {
      if (!getStatusMonitorConfig().enabled) {
        void vscode.window.showInformationMessage(t('wv.metrics.disabled'));
        return;
      }
      if (!connectionState.connected) {
        void vscode.window.showInformationMessage(
          t('ext.metricsNotConnected')
        );
        return;
      }
      await metrics.refreshNow();
    }),
    vscode.commands.registerCommand('kaggleConnector.openStatusSettings', openStatusSettings),
    vscode.commands.registerCommand('kaggleConnector.toggleSettingsPanel', async () => {
      const toggled = await provider?.toggleSettingsDrawer();
      if (!toggled) {
        await vscode.commands.executeCommand('kaggleConnector.connection.focus');
        await provider?.toggleSettingsDrawer(true);
      }
    }),
    vscode.commands.registerCommand('kaggleConnector.remote.refresh', () => {
      probes.invalidate();
      void workspaceView.refreshContents();
    }),
    vscode.commands.registerCommand('kaggleConnector.remote.newFile', () => {
      workspaceView.startInlineCreate(false);
    }),
    vscode.commands.registerCommand('kaggleConnector.remote.newFolder', () => {
      workspaceView.startInlineCreate(true);
    }),
    vscode.commands.registerCommand('kaggleConnector.copyMcpConfig', async () => {
      await mcpHost?.copyMcpConfig();
    }),
    vscode.commands.registerCommand('kaggleConnector.showMcpStatus', async () => {
      await mcpHost?.showStatus();
    }),
    vscode.commands.registerCommand('kaggleConnector.retryLoadProject', async () => {
      await retryLoadProject();
    })
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('kaggleConnector')) {
        // Do not refresh the webview here: auto-save writes settings while
        // the user is editing, and a state push would reset the form.
        updateStatusBar();
      }
      if (event.affectsConfiguration('kaggleConnector.language')) {
        const nextLocale = resolveActiveLocale();
        setLocale(nextLocale);
        updateStatusBar();
        updateMetricsStatusBar(metrics.getState());
        void provider?.syncLocale(nextLocale, getLanguageSetting());
        workspaceView.syncLocale(nextLocale);
      }
      if (event.affectsConfiguration('kaggleConnector.workspaceLocation')) {
        void provider?.syncWorkspaceLocation(getWorkspaceLocation());
        workspaceView.onLocationChanged();
      }
      if (
        event.affectsConfiguration('kaggleConnector.proxy') ||
        event.affectsConfiguration('http.proxy')
      ) {
        if (event.affectsConfiguration('kaggleConnector.proxy')) {
          void serverUrlStore.syncProxyFromVsCode();
        }
        // Connectivity inputs changed: cached liveness may no longer hold.
        metrics.resetForUrlChange();
        probes.invalidate();
        void initializeConnectionState();
      }
      if (event.affectsConfiguration('workbench.iconTheme')) {
        workspaceView.invalidateIconTheme();
        void workspaceView.refreshContents();
      }
    }),
    vscode.window.onDidChangeActiveColorTheme(() => {
      workspaceView.invalidateIconTheme();
      void workspaceView.refreshContents();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void handleWorkspaceFoldersChanged().catch((error) =>
        vscode.window.showErrorMessage(t('ext.workspaceSwitchFailed', { error: shortError(error) }))
      );
    }),
    onProjectChange(({ previous, current, external }) => {
      const changedUrl = previous.sealed !== current.sealed;
      const changedProxy = previous.sealedProxy !== current.sealedProxy;
      const changedDir = previous.settings.remoteDir !== current.settings.remoteDir;
      const changedTarget = previous.target !== current.target;
      if (changedTarget || changedUrl || previous.settings.workingDirSyncConsent !== current.settings.workingDirSyncConsent) {
        workingDirSync.reset();
        void provider?.refresh();
      }
      if (changedTarget) {
        provider?.cancelPendingMcpUpdates();
      }
      if (current.paused && !previous.paused) disconnectSession();
      else if (!current.paused && (previous.paused || (external && changedUrl))) {
        connectionState.clearManualDisconnect();
        void loadServerUrl()
          .then((url) => handleExternalUrlChange(url, previous.paused))
          .catch(logError);
      }
      if (changedProxy && !changedUrl) {
        metrics.resetForUrlChange();
        probes.invalidate();
        if (!current.paused) {
          void initializeConnectionState();
        }
      }
      if (changedDir) {
        workingDirSync.reset();
        void workspaceView.refreshContents();
        if (!changedUrl && !current.paused) void workingDirSync.sync({ force: true });
      }
      if (external && (!changedUrl || current.paused)) void provider?.refresh();
      if (changedTarget && previous.settings.enabled)
        void vscode.window.showWarningMessage(
          t('ext.mcpRevokedTargetChanged')
        );
      updateStatusBar();
      sessionBackground?.sync();
      metrics.sync();
      sessionBackground?.syncUi();
      void provider?.syncMetricsConfig(getStatusMonitorConfig());
      void mcpHost?.updateMetadata();
    }),
    onProjectStateChange(({ previous, current, external }) => {
      provider?.cancelPendingMcpUpdates();
      applyProjectState(current, external || previous.kind === 'loading' || previous.kind === 'error');
    })
  );

  updateStatusBar();
  updateMetricsStatusBar(metrics.getState());

  // Register the Kaggle session as a kernel source only when notebooks are in
  // play; a plain startup with a saved URL must not activate the Jupyter
  // extension. ensureRegistered() also no-ops without a saved URL.
  const ensureKernelSource = (): void => {
    void jupyterServers.ensureRegistered().catch((error) => {
      log(t('jupyter.registerFailed', { error: shortError(error) }));
    });
  };
  context.subscriptions.push(
    vscode.workspace.onDidOpenNotebookDocument(() => ensureKernelSource())
  );
  if (vscode.workspace.notebookDocuments.length > 0) {
    ensureKernelSource();
  }

  function createClient(serverUrl: string): JupyterClient {
    const normalized = normalizeServerUrl(serverUrl);
    const settings = currentProjectOrUndefined()?.settings ?? defaultSettings();
    return projectClient(normalized, settings, resolveProxy(new URL(normalized)));
  }

  // Remote files opened from the workspace tree are backed by this provider;
  // saving writes back through the same client/proxy configuration.
  const remoteFs = new KaggleRemoteFileSystemProvider(
    async () => {
      if (connectionState.manuallyDisconnected) {
        throw new KaggleError('network', t('ext.manualDisconnectError'), {
          hint: t('ext.manualDisconnectHint')
        });
      }
      const url = await loadServerUrl();
      if (!url) {
        throw new KaggleError('badRequest', t('ext.noUrlShort'), {
          hint: t('ext.noUrlHint')
        });
      }
      return createClient(url);
    },
    log,
    () => workspaceView.scheduleRefresh(),
    (error) => {
      connectionState.markDisconnected();
      probes.invalidate();
      log(t('ext.remoteOpConnectionIssueLog', { error: shortError(error) }));
    }
  );
  remoteFileSystem = remoteFs;
  context.subscriptions.push(
    watchEditors(
      remoteFs,
      (event) => {
        void workspaceView.handleMutationHint({
          invalidate: event.invalidate,
          parents: event.parents,
          fullRefresh: event.fullRefresh
        });
        if (event.workingDirTouched) {
          void workingDirSync.onRemoteDirCreated();
        }
      },
      log
    )
  );
  const host = new McpHost({
    context,
    onDidChangeState: (mcpState) => {
      void provider?.syncMcpState(mcpState);
    },
    onShowProjectError: async () => {
      const state = getProjectState();
      if (state.kind === 'error') {
        await showProjectErrorNotification(state.error);
      }
    },
    log
  });
  mcpHost = host;
  context.subscriptions.push(host);
  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider(REMOTE_SCHEME, remoteFs, {
      isCaseSensitive: true
    }),
    remoteFs,
    vscode.commands.registerCommand('kaggleConnector.saveRemoteNow', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== REMOTE_SCHEME) {
        await vscode.commands.executeCommand('workbench.action.files.save');
        return;
      }
      const key = editor.document.uri.toString();
      try {
        // Flush any pending debounced content immediately.
        await remoteFs.flushPending(key);
      } catch (error) {
        const updateUrlBtn = t('rws.updateUrlBtn');
        const viewLogsBtn = t('common.viewLogs');
        const actions = isSessionError(error) ? [updateUrlBtn, viewLogsBtn] : [viewLogsBtn];
        void vscode.window
          .showErrorMessage(t('ext.saveRemoteFailed', { error: shortError(error) }), ...actions)
          .then(async (choice) => {
            if (choice === updateUrlBtn) {
              await setServerUrl();
              await vscode.commands.executeCommand('kaggleConnector.connection.focus');
            } else if (choice === viewLogsBtn) {
              output.show();
            }
          });
        return;
      }
      if (editor.document.isDirty) {
        // The next writeFile is a manual save: skip the debounce and reset
        // the 5s/2min timers after uploading.
        remoteFs.beginManualSave(key);
        try {
          await vscode.commands.executeCommand('workbench.action.files.save');
        } finally {
          remoteFs.clearManualSave(key);
        }
      }
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      if (document.uri.scheme === REMOTE_SCHEME) {
        void remoteFs.flushPending(document.uri.toString()).catch((error) => {
          log(t('ext.uploadOnCloseFailedLog', { error: shortError(error) }));
        });
      }
    }),
    vscode.window.onDidChangeWindowState((state) => {
      metrics.setWindowFocused(state.focused);
      serverUrlStore.setWindowFocused(state.focused);
      if (!state.focused) {
        // No reliable "window will close" hook; losing focus is the best
        // available signal for a quick exit.
        void remoteFs.flushAll().catch((error) => {
          log(t('ext.uploadOnBlurFailedLog', { error: shortError(error) }));
        });
      }
    })
  );

  // Maintain standalone launchers independently of project initialization/errors.
  void host.sync().then(() => serverUrlStore.refreshWatcher());

  // All views, commands, and listeners are registered before loading project config
  // so a corrupt config never leaves the extension without commands or a sidebar.
  const initialState = await serverUrlStore.start();
  applyProjectState(initialState, false);
  if (initialState.kind === 'error') {
    void showProjectErrorNotification(initialState.error);
  }

  async function openConfigFile(file?: string): Promise<void> {
    if (!file) return;
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      await vscode.window.showTextDocument(doc, { preview: false });
    } catch (error) {
      void vscode.window.showErrorMessage(t('ext.openConfigFailed', { error: shortError(error) }));
    }
  }

  async function showProjectErrorNotification(error: ProjectLoadError): Promise<void> {
    const openConfigBtn = t('common.openConfig');
    const retryBtn = t('common.retry');
    const actions = error.file ? [openConfigBtn, retryBtn] : [retryBtn];
    const choice = await vscode.window.showErrorMessage(
      t('ext.projectLoadFailed', { message: error.message }),
      ...actions
    );
    if (choice === openConfigBtn) {
      await openConfigFile(error.file);
    } else if (choice === retryBtn) {
      await retryLoadProject();
    }
  }

  async function retryLoadProject(): Promise<void> {
    const next = await serverUrlStore.reload();
    applyProjectState(next, false);
    if (next.kind === 'error') {
      void showProjectErrorNotification(next.error);
    } else {
      vscode.window.setStatusBarMessage(t('ext.projectReloadedStatus'), 3000);
    }
  }

  async function ensureProjectReadyForCommand(): Promise<boolean> {
    const state = getProjectState();
    if (state.kind === 'error') {
      await showProjectErrorNotification(state.error);
      return false;
    }
    if (state.kind === 'loading') {
      void vscode.window.showInformationMessage(t('ext.projectLoadingWait'));
      return false;
    }
    return true;
  }

  function applyProjectState(state: ProjectState, external: boolean): void {
    if (state.kind === 'error') {
      connectionState.clearManualDisconnect();
      connectionState.syncUrl('');
      probes.invalidate();
      applyUrlToJupyter('', false);
      sessionBackground?.sync();
      metrics.sync();
      updateStatusBar();
      void provider?.refresh();
      void workspaceView.refreshContents();
      void mcpHost?.updateMetadata();
      return;
    }
    if (state.kind === 'loading') {
      updateStatusBar();
      return;
    }
    if (state.kind === 'uninitialized') {
      connectionState.clearManualDisconnect();
      connectionState.syncUrl('');
      probes.invalidate();
      applyUrlToJupyter('', false);
      sessionBackground?.sync();
      metrics.sync();
      updateStatusBar();
      void provider?.refresh();
      void workspaceView.refreshContents();
      void mcpHost?.updateMetadata();
      return;
    }
    if (state.project.paused) {
      connectionState.disconnectManually();
      probes.invalidate();
      applyUrlToJupyter('', false);
    } else {
      connectionState.clearManualDisconnect();
    }
    updateStatusBar();
    sessionBackground?.syncUi();
    void provider?.syncMetricsConfig(getStatusMonitorConfig());
    void mcpHost?.updateMetadata();
    if (external) {
      void provider?.refresh();
    }
    void workspaceView.refreshContents();
    void initializeConnectionState()
      .then(() => {
        sessionBackground?.sync();
        metrics.sync();
        if (external) {
          void provider?.refresh();
        }
      })
      .catch(logError);
  }

  function updateMetricsStatusBar(state: MetricsMonitorState): void {
    const config = getStatusMonitorConfig();
    const text = config.enabled && formatStatusBarText(state, config.statusBar);
    if (!text) {
      metricsStatusBar.hide();
      return;
    }
    metricsStatusBar.text = text;
    metricsStatusBar.tooltip = new vscode.MarkdownString(
      formatStatusBarTooltipLines(state, config).join('\n')
    );
    metricsStatusBar.command = 'kaggleConnector.refreshNotebookStatus';
    metricsStatusBar.show();
  }

  function updateStatusBar(): void {
    const state = getProjectState();
    if (state.kind === 'error') {
      statusBar.text = '$(error) Kaggle';
      statusBar.tooltip = t('ext.statusBar.errorTooltip', { message: state.error.message });
      statusBar.command = 'kaggleConnector.retryLoadProject';
      statusBar.show();
      return;
    }
    const remoteDir = getRemoteDir();
    const connected = connectionState.connected;
    const connectionText = connected
      ? t('ext.statusBar.connected')
      : t('ext.statusBar.disconnected');
    const remoteDirText = remoteDir
      ? t('ext.statusBar.remoteDir', { dir: remoteDir })
      : t('ext.statusBar.remoteDirUnset');
    const tooltipLines = [connectionText, remoteDirText];
    if (process.env.KC_KEEP_ALIVE !== '0' && sessionBackground) {
      tooltipLines.push(sessionBackground.tooltip());
    }
    tooltipLines.push(t('ext.statusBar.clickToUpload'));
    statusBar.text = connected ? '$(cloud-upload) Kaggle' : '$(debug-disconnect) Kaggle';
    statusBar.tooltip = tooltipLines.join('\n');
    statusBar.command = 'kaggleConnector.uploadCurrent';
    statusBar.show();
  }

  /**
   * Re-read the persisted URL and reflect it in the connection state. Kept
   * silent: a failed background probe must not nag the user. A future command
   * or sidebar refresh will surface the real error.
   */
  async function initializeConnectionState(): Promise<void> {
    const state = getProjectState();
    if (state.kind !== 'ready') {
      return;
    }
    const url = await loadServerUrl();
    if (connectionState.manuallyDisconnected || currentProjectOrUndefined()?.paused) {
      return;
    }
    lastAppliedUrl = url;
    connectionState.syncUrl(url);
    if (!url) {
      return;
    }
    await probes.probe(url);
  }

  async function handleExternalUrlChange(nextUrl: string, force = false): Promise<void> {
    const normalized = nextUrl.trim();
    if (!force && normalized === connectionState.url) {
      return;
    }
    log(
      normalized
        ? t('ext.externalUrlUpdatedLog', { url: displayServerUrl(normalized) })
        : t('ext.externalUrlClearedLog')
    );
    connectionState.syncUrl(normalized);
    probes.invalidate();
    applyUrlToJupyter(normalized, false);
    updateStatusBar();
    await provider?.refresh();
    void workspaceView.refreshContents();
    void mcpHost?.updateMetadata();
    sessionBackground?.sync();
    metrics.sync();
    if (normalized && !connectionState.manuallyDisconnected) {
      void probes.probe(normalized);
    }
  }

  async function handleWorkspaceFoldersChanged(): Promise<void> {
    provider?.cancelPendingMcpUpdates();
    const scopeChange = await serverUrlStore.refreshScope();
    if (scopeChange.changed) {
      log(
        t('ext.scopeSwitchedLog', {
          from: scopeChange.previousScope.label,
          to: scopeChange.scope.label
        })
      );
      probes.invalidate();
      workingDirSync.reset();
      metrics.resetForUrlChange();
      if (scopeChange.state.kind === 'error') {
        void showProjectErrorNotification(scopeChange.state.error);
      } else {
        const paused = scopeChange.state.kind === 'ready' && scopeChange.state.project.paused;
        connectionState.clearManualDisconnect();
        connectionState.syncUrl(scopeChange.url);
        if (paused) connectionState.disconnectManually();
        applyUrlToJupyter(paused ? '' : scopeChange.url, false);
        updateStatusBar();
        await provider?.refresh();
        void workspaceView.refreshContents();
        sessionBackground?.sync();
        metrics.sync();
        if (scopeChange.url && !paused) {
          void probes.probe(scopeChange.url);
        }
      }
    } else {
      updateStatusBar();
    }
    void mcpHost?.updateMetadata();
  }

  async function setServerUrl(): Promise<void> {
    if (!(await ensureProjectReadyForCommand())) return;
    const current = await serverUrlStore.get();
    const value = await vscode.window.showInputBox({
      title: t('ext.setUrlTitle'),
      prompt: t('ext.setUrlPrompt'),
      value: current,
      password: true,
      ignoreFocusOut: true,
      validateInput: (text) => {
        try {
          normalizeServerUrl(text);
          return undefined;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      }
    });
    if (value === undefined) {
      return;
    }

    const normalized = normalizeServerUrl(value);
    await serverUrlStore.set(normalized);
    connectionState.clearManualDisconnect();
    connectionState.syncUrl(normalized);
    probes.invalidate();
    applyUrlToJupyter(normalized, true);
    log(t('ext.urlUpdatedLog', { url: displayServerUrl(normalized) }));
    updateStatusBar();
    await provider?.refresh();
    void workspaceView.refreshContents();
    void probes.probe(normalized);
    vscode.window.setStatusBarMessage(t('ext.urlSavedStatus'), 3000);
  }

  async function setRemoteDirCommand(): Promise<void> {
    if (!(await ensureProjectReadyForCommand())) return;
    const value = await vscode.window.showInputBox({
      title: t('ext.setRemoteDirTitle'),
      prompt: t('ext.setRemoteDirPrompt'),
      value: getRemoteDir(),
      ignoreFocusOut: true,
      validateInput: (text) => {
        try {
          return normalizeRemotePath(text) ? undefined : t('cwd.empty');
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      }
    });
    if (value === undefined) {
      return;
    }

    try {
      await setRemoteDir(value);
    } catch (error) {
      void vscode.window.showErrorMessage(shortError(error));
      return;
    }

    updateStatusBar();
    await provider?.refresh();
    void workspaceView.refreshContents();
    vscode.window.setStatusBarMessage(t('ext.remoteDirSavedStatus', { dir: getRemoteDir() }), 3000);
  }

  async function clearServerUrl(): Promise<void> {
    if (!(await ensureProjectReadyForCommand())) return;
    const original = currentProject();
    const hasUrl = original.sealed || await serverUrlStore.hasLegacyUrl().catch(() => undefined);
    if (hasUrl === undefined) {
      void vscode.window.showErrorMessage(t('cwd.clearFailed'));
      return;
    }
    if (!hasUrl) {
      vscode.window.setStatusBarMessage(t('ext.noUrlSavedStatus'), 3000);
      return;
    }

    const scope = serverUrlStore.getScope();
    const confirmText =
      scope.kind === 'workspace'
        ? t('ext.confirmClearWorkspaceUrl')
        : t('ext.confirmClearGlobalUrl');
    const clearBtn = t('ext.clearBtn');
    const choice = await vscode.window.showWarningMessage(confirmText, { modal: true }, clearBtn);
    if (choice !== clearBtn) {
      return;
    }

    if (scope.hash !== original.id || currentProjectOrUndefined()?.revision !== original.revision) return;
    try {
      await serverUrlStore.delete();
    } catch {
      void vscode.window.showErrorMessage(t('cwd.clearFailed'));
      return;
    }
    connectionState.syncUrl('');
    probes.invalidate();
    applyUrlToJupyter('', true);
    updateStatusBar();
    await provider?.refresh();
    void workspaceView.refreshContents();
    vscode.window.setStatusBarMessage(t('ext.urlClearedStatus'), 3000);
  }

  async function testConnection(): Promise<void> {
    if (!(await ensureProjectReadyForCommand())) return;
    const url = await serverUrlStore.get();
    if (!url) {
      void vscode.window.showWarningMessage(t('rws.noUrlError'));
      return;
    }
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('ext.testConnTitle') },
      () => checkConnection(createClient(url), getRemoteDir(), getProbeTimeoutMs())
    );
    if (result.kind === 'error') void vscode.window.showErrorMessage(result.message);
    else if (result.kind === 'warning') void vscode.window.showWarningMessage(result.message);
    else void vscode.window.showInformationMessage(result.message);
  }

  async function upload(uri?: vscode.Uri, uris?: vscode.Uri[]): Promise<void> {
    if (!(await ensureProjectReadyForCommand())) return;
    const candidates = (uris && uris.length > 0 ? uris : uri ? [uri] : []).filter(
      (item) => item.scheme === 'file'
    );

    if (candidates.length === 0) {
      const active = vscode.window.activeTextEditor?.document.uri;
      if (active && active.scheme === 'file') {
        candidates.push(active);
      }
    }

    if (candidates.length === 0) {
      void vscode.window.showWarningMessage(t('ext.selectFilesFirst'));
      return;
    }

    const url = await loadServerUrl();
    if (!url) {
      await promptForUrl();
      return;
    }

    const remoteDir = getRemoteDir();
    if (!remoteDir) {
      await promptForRemoteDir();
      return;
    }

    const config: UploadConfig = {
      remoteDir,
      pathMode: getPathMode(),
      exclude: getExclude(),
      maxFileSizeMB: getMaxFileSizeMB(),
      concurrency: getConcurrency(),
      timeoutMs: getTimeoutMs(),
      skipUnchanged: getSkipUnchanged(),
      conflictPolicy: getConflictPolicy(),
      retryCount: getRetryCount()
    };

    log(
      t('ext.uploadStartLog', {
        count: candidates.length,
        dir: remoteDir,
        pathMode: config.pathMode,
        excludeCount: config.exclude.length,
        skipUnchanged: String(config.skipUnchanged),
        conflictPolicy: config.conflictPolicy,
        retries: config.retryCount
      })
    );
    const client = createClient(url);

    if (currentProjectOrUndefined()?.paused) throw new Error(t('ext.reconnectFirstError'));
    connectionState.clearManualDisconnect();
    connectionState.syncUrl(url);
    // Always probe fresh before an upload so a cached "alive" never masks a
    // session that just expired.
    const probe = await probes.probeFresh(url);
    if (!probe.alive) {
      connectionState.markDisconnected();
      probes.invalidate();
      await offerProbeRecovery(probe);
      return;
    }
    applyUrlToJupyter(url, false);

    const summary = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: t('ext.uploadProgressTitle'),
        cancellable: true
      },
      async (progress, token): Promise<UploadSummary> => {
        progress.report({ message: t('ext.uploadScanning') });
        const collected = await collectSelections(candidates, config, token, log);
        const outside = collected.files.filter(file => !file.selectionRoot.workspaceRoot);
        const proceed = !outside.length || (!token.isCancellationRequested &&
          await vscode.window.showWarningMessage(
            t('cwd.outside', { count: outside.length, dir: remoteDir }),
            { modal: true, detail: outside.slice(0, 5).map(file => file.uri.fsPath).join('\n') },
            t('cwd.upload')
          ) === t('cwd.upload'));
        if (!proceed || token.isCancellationRequested) {
          return {
            total: collected.failures.length + collected.skipped,
            uploaded: 0,
            failed: collected.failures.length,
            skipped: collected.skipped,
            unchanged: 0,
            skippedNewer: 0,
            cancelled: true,
            sessionExpired: false,
            failures: collected.failures
          };
        }

        const planned = planUploads(collected.files, config, log);
        const allFailures = [...collected.failures, ...planned.failures];

        if (planned.plans.length === 0) {
          return {
            total: allFailures.length + collected.skipped,
            uploaded: 0,
            failed: allFailures.length,
            skipped: collected.skipped,
            unchanged: 0,
            skippedNewer: 0,
            cancelled: false,
            sessionExpired: false,
            failures: allFailures
          };
        }

        progress.report({ message: t('ext.uploadCheckingRemote') });
        const pre = await preflightUploads(client, planned.plans, config, token, log);
        const baseTotal = planned.plans.length + allFailures.length + collected.skipped;

        if (pre.fatalError) {
          // The session is unusable: every planned file fails, including the
          // ones that preflight had already classified.
          const fatalFailures = planned.plans.map((plan) => ({
            localPath: plan.localPath,
            remotePath: plan.remotePath,
            error: pre.fatalError
          }));
          const failures = [...allFailures, ...fatalFailures];
          return {
            total: allFailures.length + collected.skipped + fatalFailures.length,
            uploaded: 0,
            failed: failures.length,
            skipped: collected.skipped,
            unchanged: 0,
            skippedNewer: 0,
            cancelled: false,
            sessionExpired: pre.sessionExpired,
            failures
          };
        }

        if (pre.cancelled) {
          const failed = allFailures.length + pre.failures.length;
          return {
            total: baseTotal,
            uploaded: 0,
            failed,
            skipped: baseTotal - failed,
            unchanged: pre.unchanged.length,
            skippedNewer: pre.remoteNewer.length,
            cancelled: true,
            sessionExpired: false,
            failures: [...allFailures, ...pre.failures]
          };
        }

        let uploads: PlannedFile[] = pre.uploads;
        let skippedNewer = 0;

        if (pre.remoteNewer.length > 0) {
          if (config.conflictPolicy === 'skipNewer') {
            skippedNewer = pre.remoteNewer.length;
            log(t('ext.uploadSkippedNewerPolicyLog', { count: skippedNewer }));
          } else if (config.conflictPolicy === 'ask') {
            const decision = await confirmRemoteNewer(pre.remoteNewer);
            if (decision === 'cancel') {
              const failed = allFailures.length + pre.failures.length;
              return {
                total: baseTotal,
                uploaded: 0,
                failed,
                skipped: baseTotal - failed,
                unchanged: pre.unchanged.length,
                skippedNewer: 0,
                cancelled: true,
                sessionExpired: false,
                failures: [...allFailures, ...pre.failures]
              };
            }
            if (decision === 'skip') {
              skippedNewer = pre.remoteNewer.length;
              log(t('ext.uploadSkippedNewerUserLog', { count: skippedNewer }));
            } else {
              log(t('ext.uploadOverwriteNewerUserLog', { count: pre.remoteNewer.length }));
              uploads = uploads.concat(pre.remoteNewer);
            }
          } else {
            uploads = uploads.concat(pre.remoteNewer);
          }
        }

        if (uploads.length === 0) {
          const failed = allFailures.length + pre.failures.length;
          return {
            total: baseTotal,
            uploaded: 0,
            failed,
            skipped: baseTotal - failed,
            unchanged: pre.unchanged.length,
            skippedNewer,
            cancelled: false,
            sessionExpired: false,
            failures: [...allFailures, ...pre.failures]
          };
        }

        const result = await executeUpload(
          client,
          uploads,
          [...allFailures, ...pre.failures],
          config,
          progress,
          token,
          log
        );

        return {
          ...result,
          total: result.total + collected.skipped + pre.unchanged.length + skippedNewer,
          skipped: result.skipped + collected.skipped + pre.unchanged.length + skippedNewer,
          unchanged: pre.unchanged.length,
          skippedNewer
        };
      }
    );

    await notifySummary(summary, remoteDir);

    if (summary.sessionExpired) {
      connectionState.markDisconnected();
      probes.invalidate();
    }

    if (summary.uploaded > 0) {
      void workingDirSync.onRemoteDirCreated();
      void workspaceView.refreshContents();
    }
  }

  async function syncKernelWorkingDir(): Promise<void> {
    if (!(await ensureProjectReadyForCommand())) return;
    const url = await loadServerUrl();
    if (!url) {
      await promptForUrl();
      return;
    }

    const remoteDir = getRemoteDir();
    if (!remoteDir) {
      await promptForRemoteDir();
      return;
    }

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: t('ext.syncCwdTitle'),
        cancellable: false
      },
      async () => {
        if (currentProjectOrUndefined()?.paused) throw new Error(t('ext.reconnectFirstError'));
        connectionState.clearManualDisconnect();
        connectionState.syncUrl(url);
        const probe = await probes.probeFresh(url);
        if (!probe.alive) {
          connectionState.markDisconnected();
          probes.invalidate();
          await offerProbeRecovery(probe);
          return;
        }
        applyUrlToJupyter(url, false);
        if (!getAutoCdRemoteDir()) {
          await chooseSync('toggle');
          return;
        }
        const result = await workingDirSync.sync({ force: true });
        if (!result) {
          const viewLogsBtn = t('common.viewLogs');
          const choice = await vscode.window.showErrorMessage(
            t('ext.syncCwdFailed'),
            viewLogsBtn
          );
          if (choice === viewLogsBtn) {
            output.show();
          }
          return;
        }
        const target = result.projPath || remoteDir;
        if (!result.dirExists) {
          vscode.window.setStatusBarMessage(
            t('ext.syncCwdDeferredStatus', { target }),
            5000
          );
          return;
        }
        vscode.window.setStatusBarMessage(t('ext.syncCwdSuccessStatus', { target }), 4000);
      }
    );
  }

  async function uploadCurrent(): Promise<void> {
    const active = vscode.window.activeTextEditor?.document.uri;
    if (!active || active.scheme !== 'file') {
      void vscode.window.showWarningMessage(t('ext.noLocalFileToUpload'));
      return;
    }
    await upload(active, [active]);
  }

  async function promptForUrl(): Promise<void> {
    const setUrlBtn = t('rws.setUrlBtn');
    const choice = await vscode.window.showErrorMessage(t('rws.noUrlError'), setUrlBtn);
    if (choice === setUrlBtn) {
      await setServerUrl();
      await vscode.commands.executeCommand('kaggleConnector.connection.focus');
    }
  }

  async function promptForRemoteDir(): Promise<void> {
    const setDirBtn = t('ext.setRemoteDirBtn');
    const choice = await vscode.window.showErrorMessage(t('ext.noRemoteDirError'), setDirBtn);
    if (choice === setDirBtn) {
      await setRemoteDirCommand();
      await vscode.commands.executeCommand('kaggleConnector.connection.focus');
    }
  }

  /**
   * Recovery prompt for a failed session probe. "Likely expired" (auth /
   * redirect / nonJson / proxy-404 / probe timeout) offers a URL update;
   * pure network problems do not, since a new URL would not help.
   */
  async function offerProbeRecovery(probe: SessionProbeResult): Promise<void> {
    const error = probe.error;
    if (!error) {
      return;
    }
    logError(error);
    const viewLogsBtn = t('common.viewLogs');
    if (probe.likelyExpired) {
      const updateUrlBtn = t('rws.updateUrlBtn');
      const choice = await vscode.window.showErrorMessage(
        formatSessionProblem(error),
        updateUrlBtn,
        viewLogsBtn
      );
      if (choice === updateUrlBtn) {
        await setServerUrl();
        await vscode.commands.executeCommand('kaggleConnector.connection.focus');
      } else if (choice === viewLogsBtn) {
        output.show();
      }
      return;
    }
    const choice = await vscode.window.showErrorMessage(
      t('rws.connectFailed', { error: shortError(error) }),
      viewLogsBtn
    );
    if (choice === viewLogsBtn) {
      output.show();
    }
  }

  async function notifySummary(summary: UploadSummary, remoteDir: string): Promise<void> {
    log(
      t('ext.uploadSummaryLog', {
        total: summary.total,
        uploaded: summary.uploaded,
        failed: summary.failed,
        skipped: summary.skipped,
        unchanged: summary.unchanged,
        remoteNewer: summary.skippedNewer,
        cancelled: String(summary.cancelled),
        sessionExpired: String(summary.sessionExpired)
      })
    );

    const viewLogsBtn = t('common.viewLogs');
    if (summary.sessionExpired) {
      const updateUrlBtn = t('rws.updateUrlBtn');
      const choice = await vscode.window.showErrorMessage(
        t('ext.uploadSessionExpired', {
          uploaded: summary.uploaded,
          failed: summary.failed,
          skipped: summary.skipped
        }),
        updateUrlBtn,
        viewLogsBtn
      );
      if (choice === updateUrlBtn) {
        await setServerUrl();
        await vscode.commands.executeCommand('kaggleConnector.connection.focus');
      } else if (choice === viewLogsBtn) {
        output.show();
      }
      return;
    }

    if (summary.cancelled) {
      if (summary.uploaded === 0 && summary.failed === 0) {
        vscode.window.setStatusBarMessage(t('ext.uploadCancelledStatus'), 2000);
        return;
      }
      const choice = await vscode.window.showWarningMessage(
        t('ext.uploadCancelledSummary', {
          uploaded: summary.uploaded,
          failed: summary.failed,
          skipped: summary.skipped
        }),
        viewLogsBtn
      );
      if (choice === viewLogsBtn) {
        output.show();
      }
      return;
    }

    if (summary.failed === 0) {
      const skipDetails: string[] = [];
      if (summary.unchanged > 0) {
        skipDetails.push(t('ext.uploadSkipUnchangedCount', { count: summary.unchanged }));
      }
      if (summary.skippedNewer > 0) {
        skipDetails.push(t('ext.uploadSkipNewerCount', { count: summary.skippedNewer }));
      }
      const otherSkipped = Math.max(0, summary.skipped - summary.unchanged - summary.skippedNewer);
      if (otherSkipped > 0) {
        skipDetails.push(t('ext.uploadSkipOtherCount', { count: otherSkipped }));
      }
      const sep = getLocale() === 'zh-CN' ? '、' : ', ';
      const listSep = getLocale() === 'zh-CN' ? '，' : ', ';
      const skippedText = skipDetails.length
        ? t('ext.uploadSkippedSuffix', { details: skipDetails.join(sep) })
        : '';

      if (summary.uploaded === 0) {
        vscode.window.setStatusBarMessage(
          t('ext.uploadNothingToUpload', {
            details: skipDetails.length ? skipDetails.join(listSep) : t('ext.uploadZeroFiles')
          }),
          5000
        );
        return;
      }

      vscode.window.setStatusBarMessage(
        t('ext.uploadSuccessStatus', {
          count: summary.uploaded,
          dir: remoteDir,
          skipped: skippedText
        }),
        6000
      );
      return;
    }

    const details = summary.failures.slice(0, 3).map((failure) => {
      const target = failure.remotePath ?? failure.localPath;
      const message = shortError(failure.error);
      return `${target}: ${message.length > 160 ? `${message.slice(0, 160)}…` : message}`;
    });
    const choice = await vscode.window.showWarningMessage(
      t('ext.uploadPartialSummary', {
        uploaded: summary.uploaded,
        failed: summary.failed,
        skipped: summary.skipped,
        details: details.join('\n')
      }),
      viewLogsBtn
    );
    if (choice === viewLogsBtn) {
      output.show();
    }
  }
}

async function confirmRemoteNewer(
  files: readonly PlannedFile[]
): Promise<'overwrite' | 'skip' | 'cancel'> {
  const names = files.slice(0, 5).map((file) => file.remotePath);
  const detail =
    files.length > 5
      ? `${names.join('\n')}\n${t('rws.moreItems', { count: files.length - 5 })}`
      : names.join('\n');
  const overwriteBtn = t('ext.conflictOverwriteBtn');
  const skipBtn = t('ext.conflictSkipBtn');
  const cancelBtn = t('ext.conflictCancelBtn');
  const choice = await vscode.window.showWarningMessage(
    t('ext.conflictPrompt', { count: files.length }),
    { modal: true, detail },
    overwriteBtn,
    skipBtn,
    cancelBtn
  );
  if (choice === overwriteBtn) {
    return 'overwrite';
  }
  if (choice === skipBtn) {
    return 'skip';
  }
  return 'cancel';
}

function formatKeepAliveTooltip(status: KeepAliveStatusSnapshot): string {
  if (!status.enabled) {
    return tKeepAlive('tooltip.disabled');
  }
  const minutes = Math.max(1, Math.round(status.intervalMs / 60000));
  if (!status.connected) {
    if (status.outcome === 'expired' && status.lastAttemptAt) {
      return tKeepAlive('tooltip.expired', { time: formatClockTime(status.lastAttemptAt) });
    }
    return tKeepAlive('tooltip.waiting', { minutes });
  }
  if (status.outcome === 'running') {
    return tKeepAlive('tooltip.running', { minutes });
  }
  if (status.outcome === 'refreshed' && status.lastPingAt) {
    if (status.endpoint === 'kernel-busy') {
      return tKeepAlive('tooltip.kernelBusy', {
        minutes,
        time: formatClockTime(status.lastPingAt)
      });
    }
    if (status.endpoint === 'kernel') {
      return tKeepAlive('tooltip.kernelRefreshed', {
        minutes,
        time: formatClockTime(status.lastPingAt)
      });
    }
    return tKeepAlive('tooltip.refreshed', {
      minutes,
      time: formatClockTime(status.lastPingAt)
    });
  }
  if (status.outcome === 'alive-unconfirmed' && status.lastPingAt) {
    return tKeepAlive('tooltip.unconfirmed', {
      minutes,
      time: formatClockTime(status.lastPingAt)
    });
  }
  if (status.outcome === 'activity-stale' && status.lastPingAt) {
    return tKeepAlive('tooltip.stale', {
      minutes,
      time: formatClockTime(status.lastPingAt)
    });
  }
  if (status.outcome === 'network-error' && status.lastAttemptAt) {
    return tKeepAlive('tooltip.networkError', {
      minutes,
      time: formatClockTime(status.lastAttemptAt)
    });
  }
  if (status.nextPingAt) {
    return tKeepAlive('tooltip.scheduled', {
      minutes,
      time: formatClockTime(status.nextPingAt)
    });
  }
  return tKeepAlive('tooltip.enabled', { minutes });
}

function formatClockTime(epochMs: number): string {
  return new Date(epochMs).toTimeString().slice(0, 8);
}

function log(message: string): void {
  output.appendLine(`[${new Date().toISOString()}] ${redactSensitiveUrls(message)}`);
}

function logError(error: unknown): void {
  output.appendLine(
    `[${new Date().toISOString()}] [ERROR] ${redactSensitiveUrls(describeError(error))}`
  );
  if (error instanceof Error && error.stack) {
    output.appendLine(redactSensitiveUrls(error.stack));
  }
}

export function deactivate(): Thenable<void> | undefined {
  // Best effort: push any debounced content and shut down any owned metrics
  // helper kernel before the extension host exits.
  const tasks: Array<Promise<unknown>> = [];
  if (remoteFileSystem) {
    tasks.push(remoteFileSystem.flushAll().catch(() => undefined));
  }
  if (metricsMonitor) {
    tasks.push(metricsMonitor.dispose().catch(() => undefined));
  }
  if (mcpHost) {
    tasks.push(mcpHost.disposeAsync().catch(() => undefined));
  }
  if (tasks.length === 0) {
    return undefined;
  }
  return Promise.all(tasks).then(() => undefined);
}
