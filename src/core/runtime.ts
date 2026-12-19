import { AiRemoteFileOps } from '../aiRemoteOps';
import { KeepAliveManager } from '../keepAlive';
import { NotebookMetricsManager } from '../metricsMonitor';
import { ProbeCoordinator } from '../probe';
import {
  assertCodeExecutionAllowed,
  assertToolAllowed,
  AiToolError,
  type AiToolName
} from './aiPolicy';
import { projectClient, resolveStandaloneProxy } from './clientFactory';
import { redactSensitiveUrls } from './url';
import { ConnectionState } from './connectionState';
import { Coordination } from './coordination';
import { binding, type Project, type Projects } from './projects';
import { waitForWatcherClose, watchProjectConfig, type DirectoryWatcher } from './watcher';

const log = (s: string) => process.stderr.write(redactSensitiveUrls(s) + '\n');
const WATCH_DEBOUNCE_MS = 50;
const ACTIVE_FALLBACK_MS = 2_000;
const DEGRADED_ACTIVE_POLL_MS = 750;
const IDLE_FALLBACK_MS = 30_000;
const DEGRADED_IDLE_POLL_MS = 5_000;

// One instance per stdio process. Target is fixed even if a project is reconfigured.
export class ProjectRuntime {
  private readonly state = new ConnectionState();
  private readonly probes: ProbeCoordinator;
  private readonly metrics: NotebookMetricsManager;
  private readonly backgroundTasks: Array<{ sync(): void; dispose(): void }> = [];
  private readonly ops: AiRemoteFileOps;
  private readonly watcher: DirectoryWatcher;
  private timer?: NodeJS.Timeout;
  private syncInFlight?: { promise: Promise<Project>; fresh: boolean };
  private readonly target: string;
  private readonly remoteDir: string;
  private readonly session?: string;
  private readonly active = new Set<AbortController>();
  private resolvedProxy = '';
  private resolvedSealedProxy: string | undefined;
  private cleanup: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly store: Projects,
    private project: Project
  ) {
    this.target = project.target;
    this.remoteDir = project.settings.remoteDir;
    this.session = project.session;
    const coord = new Coordination(store, project);
    const clientFactory = (url: string) =>
      projectClient(
        url,
        this.project.settings,
        resolveStandaloneProxy(new URL(url), this.resolvedProxy)
      );
    const loadUrl = async () => {
      const current = await this.current();
      if (current.paused) {
        throw new AiToolError(
          'NOT_CONNECTED',
          'Manually disconnected. Run kaggle-connector connect or reconnect from the sidebar.'
        );
      }
      await this.ensureProxy(current);
      const url = await store.url(current);
      if ((await this.current()).revision !== current.revision) {
        throw new AiToolError('CONFLICT', 'Configuration changed. Please retry.');
      }
      return url;
    };
    const state = this.state;
    const getTimeoutMs = () => this.project.settings.sessionProbeTimeoutMs;
    const common = { clientFactory, loadUrl, state, log };
    this.probes = new ProbeCoordinator({ clientFactory, state, getTimeoutMs });
    this.metrics = new NotebookMetricsManager({
      ...common,
      mode: 'onDemand',
      getProbeTimeoutMs: getTimeoutMs,
      getConfig: () => this.project.settings.statusMonitor
    });
    if (process.env.KC_KEEP_ALIVE !== '0') {
      const manager = new KeepAliveManager({
        ...common,
        isEnabled: () =>
          this.project.settings.keepAlive && this.project.settings.enabled && !this.project.paused,
        getIntervalMs: () => this.project.settings.keepAliveIntervalMinutes * 60000,
        getDeadlineMs: getTimeoutMs,
        claimPing: async () => {
          await this.sync(false).catch(() => undefined);
          if (
            this.closed ||
            this.project.target !== this.target ||
            this.project.paused ||
            !this.project.settings.enabled ||
            !this.project.settings.keepAlive
          ) {
            return false;
          }
          return coord.claimPing();
        }
      });
      this.backgroundTasks.push(manager);
      state.onDidChange(() => manager.sync());
    }
    this.ops = new AiRemoteFileOps({
      loadServerUrl: loadUrl,
      createClient: clientFactory,
      probeSession: (url, o) => (o?.fresh ? this.probes.probeFresh(url) : this.probes.probe(url)),
      isConnected: () => state.connected,
      isManuallyDisconnected: () => this.project.paused,
      getSettings: () => this.project.settings,
      getWorkspaceRoots: () => project.roots,
      getMetricsState: () => this.metrics.getState(),
      getMetricsSnapshot: (o) => this.metrics.collectSnapshotForAi(o),
      checkRemoteEditorConflict: (remotePath) => coord.conflict(remotePath),
      onMutated: (e) => {
        void coord.notify(e).catch((error) => {
          log(
            `[MCP] Failed to write remote change notification: ${error instanceof Error ? error.message : String(error)}`
          );
        });
      },
      onConnectionError: () => {
        state.markDisconnected();
        this.probes.invalidate();
      },
      log
    });
    this.watcher = watchProjectConfig({
      home: store.home,
      projectId: project.id,
      debounceMs: WATCH_DEBOUNCE_MS,
      onChange: () => {
        if (!this.closed) {
          void this.sync(false).catch(() => {
            this.invalidate();
          });
        }
      },
      onError: () => {
        if (!this.closed) {
          this.rescheduleSync();
        }
      }
    });
    this.scheduleSync();
  }

  private getSyncDelayMs(): number {
    const active = this.active.size > 0;
    if (this.watcher.active) {
      return active ? ACTIVE_FALLBACK_MS : IDLE_FALLBACK_MS;
    }
    return active ? DEGRADED_ACTIVE_POLL_MS : DEGRADED_IDLE_POLL_MS;
  }

  private rescheduleSync(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.scheduleSync();
  }

  private scheduleSync(): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.watcher.ensure();
      void this.sync(true)
        .catch(() => {
          this.invalidate();
        })
        .finally(() => {
          this.scheduleSync();
        });
    }, this.getSyncDelayMs());
    this.timer.unref();
  }

  private invalidate(): void {
    for (const c of this.active) c.abort();
    this.state.markDisconnected();
    this.probes.invalidate();
    this.metrics.resetForUrlChange();
    this.cleanup = this.cleanup.then(() => this.ops.resetKernelSessions()).catch(() => undefined);
  }

  /** Rebuild cached network connections after a proxy change without revoking MCP authorization. */
  private resetConnectionsForProxy(): void {
    this.resolvedProxy = '';
    this.resolvedSealedProxy = undefined;
    this.probes.invalidate();
    this.metrics.resetForUrlChange();
    this.cleanup = this.cleanup.then(() => this.ops.resetKernelSessions()).catch(() => undefined);
  }

  private async ensureProxy(p: Project): Promise<void> {
    if (!p.sealedProxy) {
      this.resolvedProxy = '';
      this.resolvedSealedProxy = undefined;
      return;
    }
    if (this.resolvedSealedProxy === p.sealedProxy) {
      return;
    }
    this.resolvedProxy = await this.store.proxy(p);
    this.resolvedSealedProxy = p.sealedProxy;
  }

  private sync(useCache = false): Promise<Project> {
    const needFresh = !useCache;
    if (this.syncInFlight) {
      if (!needFresh || this.syncInFlight.fresh) {
        return this.syncInFlight.promise;
      }
      return this.syncInFlight.promise
        .catch(() => undefined)
        .then(() => this.sync(false));
    }
    const work = this.runSync(useCache).finally(() => {
      if (this.syncInFlight?.promise === work) {
        this.syncInFlight = undefined;
      }
    });
    this.syncInFlight = { promise: work, fresh: needFresh };
    return work;
  }

  private async runSync(useCache: boolean): Promise<Project> {
    const next = await this.store.read(this.project.id, { useCache });
    if (
      next.revision !== this.project.revision ||
      next.sealedProxy !== this.project.sealedProxy ||
      JSON.stringify(next.settings) !== JSON.stringify(this.project.settings)
    ) {
      const prior = this.project;
      this.project = next;
      if (
        next.target !== prior.target ||
        next.sealed !== prior.sealed ||
        next.paused ||
        next.settings.remoteDir !== prior.settings.remoteDir ||
        prior.settings.permissionMode !== next.settings.permissionMode ||
        (prior.settings.allowOutsideRemoteDir && !next.settings.allowOutsideRemoteDir) ||
        !next.settings.enabled ||
        (prior.settings.allowCodeExecution && !next.settings.allowCodeExecution)
      ) {
        this.invalidate();
      } else if (next.sealedProxy !== prior.sealedProxy) {
        this.resetConnectionsForProxy();
      }
      if (process.env.KC_KEEP_ALIVE !== '0') {
        for (const task of this.backgroundTasks) task.sync();
      }
    }
    return next;
  }

  private async current(): Promise<Project> {
    const p = await this.sync();
    if (
      this.closed ||
      p.target !== this.target ||
      p.settings.remoteDir !== this.remoteDir ||
      p.session !== this.session
    ) {
      throw new AiToolError(
        'CONFLICT',
        'Project URL, remote directory, or workspace changed. Confirm the new target, re-enable MCP, and restart the server.'
      );
    }
    if (!p.settings.enabled) {
      throw new AiToolError(
        'PERMISSION_DENIED',
        'MCP access is not authorized for this project. Confirm it in the sidebar or via kaggle-connector config.'
      );
    }
    if (!p.session || !p.settings.remoteDir) {
      throw new AiToolError(
        'NOT_CONNECTED',
        'Complete project setup in the extension or via kaggle-connector init.'
      );
    }
    return p;
  }

  async execute(name: AiToolName, args: Record<string, unknown>, signal?: AbortSignal) {
    await this.current();
    await this.cleanup;
    const p = await this.current();
    await this.ensureProxy(p);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (signal?.aborted) cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    const wasIdle = this.active.size === 0;
    this.active.add(controller);
    if (wasIdle) {
      this.rescheduleSync();
    }
    try {
      const info = {
        projectId: p.id,
        workspace: binding(p),
        workspaceRoots: p.roots,
        remoteDir: p.settings.remoteDir,
        enabled: p.settings.enabled,
        permissionMode: p.settings.permissionMode,
        allowCodeExecution: p.settings.allowCodeExecution,
        allowOutsideRemoteDir: p.settings.allowOutsideRemoteDir
      };
      if (p.paused) {
        if (name === 'kaggle_status') {
          return {
            ...info,
            connected: false,
            manuallyDisconnected: true,
            hint: 'Run kaggle-connector connect or reconnect from the sidebar.'
          };
        }
        throw new AiToolError(
          'NOT_CONNECTED',
          'Project is disconnected. Run kaggle-connector connect or reconnect from the sidebar.'
        );
      }
      assertToolAllowed(name, p.settings.permissionMode, args);
      assertCodeExecutionAllowed(name, p.settings.allowCodeExecution, args);
      if (name !== 'kaggle_status' && !this.state.connected) {
        const probe = await this.probes.probe(await this.store.url(p));
        if (!probe.alive) {
          throw new AiToolError(
            probe.likelyExpired ? 'SESSION_EXPIRED' : 'NOT_CONNECTED',
            'Connection check failed. Verify network/proxy (kaggleConnector.proxy or HTTPS_PROXY/HTTP_PROXY) or update the URL via kaggle-connector connect / the sidebar.'
          );
        }
      }
      if (controller.signal.aborted || (await this.current()).revision !== p.revision) {
        throw new AiToolError('CANCELLED', 'Request cancelled or configuration updated.');
      }
      const result = await this.ops.execute(name, args, controller.signal);
      return name === 'kaggle_status' ? { ...(result as object), ...info } : result;
    } finally {
      this.active.delete(controller);
      if (this.active.size === 0) {
        this.rescheduleSync();
      }
      signal?.removeEventListener('abort', cancel);
    }
  }

  async dispose(): Promise<void> {
    this.closed = true;
    const hadWatcher = this.watcher.close();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (process.env.KC_KEEP_ALIVE !== '0') {
      for (const task of this.backgroundTasks) task.dispose();
    }
    for (const c of this.active) c.abort();
    await this.cleanup;
    await Promise.all([this.metrics.dispose(), this.ops.dispose()]);
    if (hadWatcher) {
      await waitForWatcherClose();
    }
  }
}
