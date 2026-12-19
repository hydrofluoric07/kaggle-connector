import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  currentProject,
  getCurrentWorkspaceScope,
  getProjectState,
  getProxySetting,
  hasLegacyWorkspaceConfig,
  migrationDefaults,
  onProjectStateChange,
  projects,
  registerExternalInitHook,
  setProjectState,
  updateProject,
  type ProjectLoadError,
  type ProjectState
} from './config';
import { normalizeProxyValue } from './core/clientFactory';
import { Coordination } from './core/coordination';
import { shortError } from './core/errors';
import { t } from './core/i18n';
import { pathExists } from './core/fsOps';
import { draftProject, identity, ProjectConfigError } from './core/projects';
import { redactSensitiveUrls } from './core/url';
import { clearProjectCredentials } from './core/credentials';
import { watchProjectConfig, type DirectoryWatcher } from './core/watcher';
import type { WorkspaceScope } from './core/workspaceScope';

const READY_WATCH_DEBOUNCE_MS = 100;
const WATCH_DEBOUNCE_MS = 200;
const FOCUSED_FALLBACK_MS = 10_000;
const BLURRED_FALLBACK_MS = 30_000;
const DEGRADED_FOCUSED_POLL_MS = 2_000;

export interface WorkspaceScopeChange {
  changed: boolean;
  previousScope: WorkspaceScope;
  scope: WorkspaceScope;
  state: ProjectState;
  url: string;
}

function toLoadError(error: unknown, fallbackFile?: string): ProjectLoadError {
  if (error instanceof ProjectConfigError) {
    return {
      kind: error.kind,
      file: error.file,
      reason: error.reason,
      message: `${error.reason}（${error.file}）`
    };
  }
  const message = redactSensitiveUrls(shortError(error));
  return {
    kind: 'unknown',
    file: fallbackFile,
    reason: message,
    message: fallbackFile ? `${message}（${fallbackFile}）` : message
  };
}

/** VS Code's secret storage is only a source for one-time migration. */
export class ServerUrlStore implements vscode.Disposable {
  private scope = getCurrentWorkspaceScope();
  private pollTimer?: NodeJS.Timeout;
  private pollInFlight = false;
  private pendingFreshPoll = false;
  private windowFocused = vscode.window.state.focused;
  private readyWatcher?: DirectoryWatcher;
  private readyWatcherProjectId?: string;
  private watcher?: fs.FSWatcher;
  private watchDebounce?: NodeJS.Timeout;
  private checkInitInFlight = false;
  private switching = false;
  private reportedPollError = false;
  private disposed = false;
  private queue: Promise<void> = Promise.resolve();
  private readonly stateSub: vscode.Disposable;

  constructor(
    private readonly secrets: vscode.SecretStorage,
    private readonly log: (message: string) => void = () => undefined
  ) {
    registerExternalInitHook(() => {
      void this.reload();
    });
    this.stateSub = onProjectStateChange(({ current }) => {
      if (this.disposed) return;
      if (current.kind === 'ready') {
        this.stopUninitializedWatcher();
        this.ensureReadyWatcher(current.project.id);
        this.schedulePoll();
      } else if (current.kind === 'uninitialized') {
        this.stopPoll();
        this.stopReadyWatcher();
        this.startUninitializedWatcher(current.project.id);
      } else {
        this.stopPoll();
        this.stopReadyWatcher();
        this.stopUninitializedWatcher();
      }
    });
  }

  async start(): Promise<ProjectState> {
    await this.runQueuedLoad();
    return getProjectState();
  }

  async reload(): Promise<ProjectState> {
    await this.runQueuedLoad();
    return getProjectState();
  }

  /** Adjust fallback polling cadence and trigger a fresh check on window focus. */
  setWindowFocused(focused: boolean): void {
    const becameFocused = focused && !this.windowFocused;
    this.windowFocused = focused;
    if (this.disposed) {
      return;
    }
    const state = getProjectState();
    if (focused) {
      if (state.kind === 'uninitialized') {
        void this.checkExternalInit();
      } else if (state.kind === 'ready') {
        if (becameFocused) {
          void this.pollOnce(false);
        }
        if (!this.pollInFlight) {
          this.reschedulePoll();
        }
      }
    } else if (state.kind === 'ready' && !this.pollInFlight) {
      this.reschedulePoll();
    }
  }

  /** Re-arm the `workspaces` watcher (e.g. after launcher installation creates `<home>`). */
  refreshWatcher(): void {
    const state = getProjectState();
    if (!this.disposed && state.kind === 'uninitialized') {
      this.startUninitializedWatcher(state.project.id);
    }
  }

  /** Single-stat check for an uninitialized workspace initialized externally by CLI. */
  async checkExternalInit(): Promise<boolean> {
    if (this.disposed || this.switching || this.checkInitInFlight) {
      return false;
    }
    const state = getProjectState();
    if (state.kind !== 'uninitialized') {
      return false;
    }
    this.checkInitInFlight = true;
    try {
      const exists = await pathExists(projects.configPath(state.project.id));
      if (!exists) {
        return false;
      }
      await this.runQueuedLoad();
      return getProjectState().kind === 'ready';
    } finally {
      this.checkInitInFlight = false;
    }
  }

  async syncProxyFromVsCode(): Promise<void> {
    if (this.disposed || this.switching) {
      return;
    }
    await this.performProxySync();
  }

  private async performProxySync(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const state = getProjectState();
    if (state.kind !== 'ready') {
      return;
    }
    const configured = normalizeProxyValue(getProxySetting());
    try {
      const existing = state.project.sealedProxy
        ? await projects.proxy(state.project).catch(() => '')
        : '';
      if (configured === existing) {
        return;
      }
      await updateProject({ proxy: configured });
    } catch (error) {
      this.log(t('store.proxySyncFailed', { error: redactSensitiveUrls(shortError(error)) }));
    }
  }

  private async runQueuedLoad(): Promise<void> {
    this.switching = true;
    this.stopPoll();
    this.stopReadyWatcher();
    const work = this.queue
      .catch(() => undefined)
      .then(() => this.load())
      .catch((error) => {
        const scope = getCurrentWorkspaceScope();
        const fallbackFile =
          scope.hash === 'global' ? projects.coreConfigPath() : projects.configPath(scope.hash);
        setProjectState({ kind: 'error', error: toLoadError(error, fallbackFile) }, false);
      });
    this.queue = work;
    try {
      await work;
    } finally {
      if (work === this.queue) {
        this.switching = false;
        const state = getProjectState();
        if (!this.disposed && state.kind === 'ready') {
          this.ensureReadyWatcher(state.project.id);
          this.schedulePoll();
        }
      }
    }
  }

  private async load(): Promise<void> {
    const scope = getCurrentWorkspaceScope();
    const file = vscode.workspace.workspaceFile;
    const roots = (vscode.workspace.workspaceFolders ?? [])
      .filter((f) => f.uri.scheme === 'file')
      .map((f) => f.uri.fsPath);
    const info = identity(roots, file?.scheme === 'file' ? file.fsPath : undefined);
    if (info.id !== scope.hash) {
      throw new Error(t('store.nonLocalWorkspace'));
    }
    this.scope = scope;
    this.reportedPollError = false;
    setProjectState({ kind: 'loading' }, false);

    const existing = await projects.readIfExists(info.id);
    if (scope.hash !== getCurrentWorkspaceScope().hash) {
      throw new Error(t('store.workspaceChangedDuringInit'));
    }

    if (existing) {
      setProjectState({ kind: 'ready', project: existing }, false);
      await projects.ensureIndexEntry(existing.id).catch(() => undefined);
      await this.performProxySync();
      return;
    }

    const legacyUrl = await this.secrets.get(scope.secretKey);
    const hasLegacyDir = hasLegacyWorkspaceConfig();
    if (!legacyUrl && !hasLegacyDir) {
      setProjectState(
        { kind: 'uninitialized', project: draftProject(info, migrationDefaults()) },
        false
      );
      return;
    }

    const defaults = migrationDefaults();
    const initialProxy = normalizeProxyValue(getProxySetting());
    const p = await projects.init(info, defaults, legacyUrl || undefined, initialProxy || undefined);
    if (scope.hash !== getCurrentWorkspaceScope().hash) {
      throw new Error(t('store.workspaceChangedDuringInit'));
    }
    setProjectState({ kind: 'ready', project: p }, false);
    if (legacyUrl && p.sealed) {
      void vscode.window.showInformationMessage(
        t('store.migratedNotice')
      );
    }
  }

  private ensureReadyWatcher(projectId: string): void {
    if (this.disposed) {
      return;
    }
    if (this.readyWatcher && this.readyWatcherProjectId === projectId) {
      this.readyWatcher.ensure();
      return;
    }
    this.stopReadyWatcher();
    this.readyWatcherProjectId = projectId;
    this.readyWatcher = watchProjectConfig({
      home: projects.home,
      projectId,
      debounceMs: READY_WATCH_DEBOUNCE_MS,
      onChange: () => {
        if (!this.disposed && !this.switching) {
          void this.pollOnce(false);
        }
      },
      onError: () => {
        if (!this.disposed && !this.switching && !this.pollInFlight) {
          this.reschedulePoll();
        }
      }
    });
  }

  private stopReadyWatcher(): void {
    this.readyWatcher?.close();
    this.readyWatcher = undefined;
    this.readyWatcherProjectId = undefined;
  }

  private getPollDelayMs(): number {
    if (!this.windowFocused) {
      return BLURRED_FALLBACK_MS;
    }
    return this.readyWatcher?.active ? FOCUSED_FALLBACK_MS : DEGRADED_FOCUSED_POLL_MS;
  }

  private reschedulePoll(): void {
    this.stopPoll();
    this.schedulePoll();
  }

  private schedulePoll(): void {
    if (this.disposed || this.switching || this.pollTimer) {
      return;
    }
    if (getProjectState().kind !== 'ready') {
      return;
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      this.readyWatcher?.ensure();
      void this.pollOnce(true).finally(() => {
        this.schedulePoll();
      });
    }, this.getPollDelayMs());
  }

  private stopPoll(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private async pollOnce(useCache = true): Promise<void> {
    if (this.disposed || this.switching) {
      return;
    }
    if (this.pollInFlight) {
      if (!useCache) {
        this.pendingFreshPoll = true;
      }
      return;
    }
    const state = getProjectState();
    if (state.kind !== 'ready') {
      return;
    }
    this.pollInFlight = true;
    try {
      const current = state.project;
      const next = await projects.read(current.id, { useCache });
      if (this.disposed || this.switching || getProjectState().kind !== 'ready') {
        return;
      }
      const latest = currentProject();
      if (
        latest.id === next.id &&
        (next.revision !== latest.revision ||
          next.sealedProxy !== latest.sealedProxy ||
          JSON.stringify(next.settings) !== JSON.stringify(latest.settings))
      ) {
        setProjectState({ kind: 'ready', project: next }, true);
      }
      this.reportedPollError = false;
    } catch (error) {
      if (this.disposed || this.switching) {
        return;
      }
      if (error instanceof ProjectConfigError) {
        setProjectState({ kind: 'error', error: toLoadError(error) }, true);
      }
      if (!this.reportedPollError) {
        this.reportedPollError = true;
        void vscode.window.showErrorMessage(
          t('store.syncFailed', { error: redactSensitiveUrls(shortError(error)) })
        );
      }
    } finally {
      this.pollInFlight = false;
      if (this.pendingFreshPoll) {
        this.pendingFreshPoll = false;
        if (!this.disposed && !this.switching && getProjectState().kind === 'ready') {
          void this.pollOnce(false);
        }
      }
    }
  }

  private startUninitializedWatcher(projectId: string): void {
    this.stopUninitializedWatcher();
    if (this.disposed) {
      return;
    }
    const workspacesDir = path.join(projects.home, 'workspaces');
    const watchTarget = fs.existsSync(workspacesDir)
      ? workspacesDir
      : fs.existsSync(projects.home)
        ? projects.home
        : undefined;
    if (!watchTarget) {
      return;
    }
    try {
      const watchingWorkspaces = watchTarget === workspacesDir;
      this.watcher = fs.watch(watchTarget, { persistent: false }, (_eventType, filename) => {
        if (this.disposed) return;
        const name = typeof filename === 'string' ? filename : undefined;
        if (watchingWorkspaces && name && name !== projectId && !name.startsWith(projectId)) {
          return;
        }
        if (this.watchDebounce) {
          clearTimeout(this.watchDebounce);
        }
        this.watchDebounce = setTimeout(() => {
          this.watchDebounce = undefined;
          if (!watchingWorkspaces && fs.existsSync(workspacesDir)) {
            this.startUninitializedWatcher(projectId);
          }
          void this.checkExternalInit().then((loaded) => {
            // If CLI just created `workspaces/<id>` before renaming `config.json`, re-check once.
            if (!loaded && fs.existsSync(path.join(workspacesDir, projectId))) {
              setTimeout(() => {
                void this.checkExternalInit();
              }, 300);
            }
          });
        }, WATCH_DEBOUNCE_MS);
      });
      this.watcher.on('error', () => {
        this.stopUninitializedWatcher();
      });
    } catch {
      this.stopUninitializedWatcher();
    }
  }

  private stopUninitializedWatcher(): void {
    if (this.watchDebounce) {
      clearTimeout(this.watchDebounce);
      this.watchDebounce = undefined;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // Ignore close errors.
      }
      this.watcher = undefined;
    }
  }

  getScope(): WorkspaceScope {
    return this.scope;
  }

  getState(): ProjectState {
    return getProjectState();
  }

  async get(): Promise<string> {
    const state = getProjectState();
    if (state.kind === 'uninitialized') {
      return '';
    }
    if (state.kind === 'error') {
      throw new Error(state.error.message);
    }
    if (state.kind === 'loading') {
      throw new Error(t('store.workspaceLoading'));
    }
    const p = await projects.read(state.project.id);
    if (p.revision !== state.project.revision) {
      setProjectState({ kind: 'ready', project: p }, true);
    }
    const url = await projects.url(p);
    const latestState = getProjectState();
    if (
      this.switching ||
      latestState.kind !== 'ready' ||
      latestState.project.id !== p.id ||
      (await projects.read(p.id)).revision !== p.revision
    ) {
      throw new Error(t('store.configChangedRetry'));
    }
    return url;
  }

  declare claimPing: () => Promise<boolean>;

  static {
    if (process.env.KC_KEEP_ALIVE !== '0') {
      ServerUrlStore.prototype.claimPing = async function (): Promise<boolean> {
        const state = getProjectState();
        if (state.kind !== 'ready') {
          return false;
        }
        return new Coordination(projects, state.project).claimPing();
      };
    }
  }

  async set(url: string): Promise<void> {
    await updateProject({ url });
  }

  async hasLegacyUrl(): Promise<boolean> {
    return Boolean(await this.secrets.get(this.scope.secretKey));
  }

  async delete(): Promise<void> {
    const scope = this.scope;
    const project = currentProject();
    await clearProjectCredentials(scope, project.revision, currentProject,
      key => this.secrets.delete(key),
      () => updateProject({ url: '', expected: project.revision }));
  }

  async pause(paused: boolean): Promise<void> {
    const state = getProjectState();
    if (state.kind !== 'ready') {
      return;
    }
    if (state.project.paused !== paused) {
      await updateProject({ paused });
    }
  }

  async refreshScope(): Promise<WorkspaceScopeChange> {
    const previousScope = this.scope;
    await this.runQueuedLoad();
    const state = getProjectState();
    let url = '';
    if (state.kind === 'ready') {
      url = await projects.url(state.project).catch(() => '');
    }
    return {
      previousScope,
      scope: this.scope,
      changed: previousScope.hash !== this.scope.hash,
      state,
      url
    };
  }

  dispose(): void {
    this.disposed = true;
    this.stopPoll();
    this.stopReadyWatcher();
    this.stopUninitializedWatcher();
    this.stateSub.dispose();
  }
}
