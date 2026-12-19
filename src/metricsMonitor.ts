import type { KernelSummary, ServerStatusInfo } from './client';
import type { ConnectionState } from './core/connectionState';
import { isSessionError, KaggleError, shortError } from './core/errors';
import { t } from './core/i18n';
import {
  buildKernelMetricsCode,
  combineMetricNeeds,
  hasAnyMetricSelected,
  needsKernelSampling,
  normalizeRefreshIntervalSeconds,
  parseKernelMetricsResult,
  type CpuRawSample,
  type MetricsCollectionSource,
  type MetricsMonitorState,
  type NotebookMetricsSnapshot,
  type ParsedKernelMetricsPayload,
  type StatusMonitorConfig
} from './core/notebookMetrics';
import type { KernelExecuteResult } from './ws';

export interface MetricsKernelChannel {
  readonly isOpen: boolean;
  execute(
    code: string,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<KernelExecuteResult>;
  close(): void;
}

export interface MetricsClient {
  getServerStatus(deadlineMs: number, signal?: AbortSignal): Promise<ServerStatusInfo>;
  getClockOffsetMs(): number;
  listKernels(signal?: AbortSignal): Promise<KernelSummary[]>;
  createPythonKernel(signal?: AbortSignal): Promise<string>;
  deleteKernel(kernelId: string): Promise<void>;
  openKernelChannel(
    kernelId: string,
    options?: { timeoutMs?: number; signal?: AbortSignal; waitForReady?: boolean }
  ): Promise<MetricsKernelChannel>;
  executeInKernel(
    kernelId: string,
    code: string,
    options?: { timeoutMs?: number; signal?: AbortSignal; waitForReady?: boolean }
  ): Promise<KernelExecuteResult>;
}

export interface NotebookMetricsManagerOptions {
  clientFactory: (serverUrl: string) => MetricsClient;
  loadUrl: () => Promise<string>;
  getConfig: () => StatusMonitorConfig;
  getProbeTimeoutMs: () => number;
  state: ConnectionState;
  log: (message: string) => void;
  onDidChange?: (state: MetricsMonitorState) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearTimer?: (timer: NodeJS.Timeout) => void;
  idleKernelProbeTimeoutMs?: number;
  helperExecTimeoutMs?: number;
  helperPauseGraceMs?: number;
  manualHelperGraceMs?: number;
  /**
   * `'monitor'` (default) supports periodic background polling for VS Code UI.
   * `'onDemand'` disables background polling, prefers reusing an idle kernel,
   * and tears down any owned helper kernel immediately after each collection.
   */
  mode?: 'monitor' | 'onDemand';
}

const DEFAULT_IDLE_KERNEL_PROBE_TIMEOUT_MS = 4000;
const DEFAULT_HELPER_EXEC_TIMEOUT_MS = 12000;
const DEFAULT_HELPER_PAUSE_GRACE_MS = 45000;
const DEFAULT_MANUAL_HELPER_GRACE_MS = 30000;
const CPU_SAMPLE_STALE_MS = 90000;

/**
 * Coordinates periodic & on-demand Kaggle Notebook resource monitoring
 * (CPU, RAM, GPU, Disk, Session duration) shared between the sidebar card
 * and dedicated status bar item.
 *
 * Pure TypeScript without vscode imports so it can be fully unit tested.
 */
export class NotebookMetricsManager {
  private sidebarVisible = false;
  private windowFocused = true;
  private disposed = false;
  private generation = 0;

  private currentUrl = '';
  private client?: MetricsClient;
  private helperKernelId?: string;
  private helperChannel?: MetricsKernelChannel;
  private helperIdleTimer?: NodeJS.Timeout | ReturnType<typeof setTimeout>;
  private pollTimer?: NodeJS.Timeout | ReturnType<typeof setTimeout>;
  private scheduledIntervalMs?: number;

  private inFlight?: Promise<boolean>;
  private inFlightIsFullCollection = false;
  private teardownInFlight?: Promise<void>;
  private activeAbort?: AbortController;

  private lastCpuSample?: CpuRawSample;
  private lastCpuSampleAt = 0;
  private snapshot?: NotebookMetricsSnapshot;
  private status: MetricsMonitorState['status'] = 'disconnected';
  private refreshing = false;
  private lastError?: string;

  constructor(private readonly options: NotebookMetricsManagerOptions) {
    if (this.options.mode === 'onDemand') {
      this.windowFocused = false;
    }
  }

  private get isOnDemand(): boolean {
    return this.options.mode === 'onDemand';
  }

  getState(): MetricsMonitorState {
    return {
      connected: this.options.state.connected,
      status: this.options.state.connected ? this.status : 'disconnected',
      refreshing: this.refreshing,
      snapshot: this.snapshot,
      lastError: this.lastError
    };
  }

  setSidebarVisible(visible: boolean): void {
    if (this.isOnDemand) {
      return;
    }
    const next = Boolean(visible);
    if (this.sidebarVisible === next) {
      return;
    }
    this.sidebarVisible = next;
    this.sync();
  }

  setWindowFocused(focused: boolean): void {
    if (this.isOnDemand) {
      return;
    }
    const next = Boolean(focused);
    if (this.windowFocused === next) {
      return;
    }
    this.windowFocused = next;
    this.sync();
  }

  /**
   * Reset cached state & immediately tear down any owned helper kernel
   * (called when the saved Jupyter URL changes or is cleared).
   */
  resetForUrlChange(): void {
    this.generation += 1;
    this.clearPollTimer();
    this.clearHelperIdleTimer();
    this.abortInFlight();
    this.inFlight = undefined;
    const teardown = this.teardownHelper();
    void teardown;
    this.currentUrl = '';
    this.client = undefined;
    this.snapshot = undefined;
    this.lastCpuSample = undefined;
    this.lastCpuSampleAt = 0;
    this.lastError = undefined;
    this.refreshing = false;
    this.status = this.options.state.connected ? 'idle' : 'disconnected';
    this.notifyChange();
  }

  /**
   * Reconcile polling timers, helper kernel cleanup, and initial/missing-field
   * refreshes with current connection, visibility, focus, and display settings.
   */
  sync(): void {
    if (this.disposed) {
      return;
    }

    if (!this.isOnDemand && !this.options.getConfig().enabled) {
      this.resetForUrlChange();
      return;
    }

    const connected = this.options.state.connected;
    if (!connected) {
      this.generation += 1;
      this.clearPollTimer();
      this.clearHelperIdleTimer();
      this.abortInFlight();
      void this.teardownHelper();
      this.snapshot = undefined;
      this.lastCpuSample = undefined;
      this.lastCpuSampleAt = 0;
      this.lastError = undefined;
      this.refreshing = false;
      this.status = 'disconnected';
      this.notifyChange();
      return;
    }

    if (this.isOnDemand) {
      this.clearPollTimer();
      this.clearHelperIdleTimer();
      if (this.status === 'disconnected') {
        this.status = this.snapshot ? 'ready' : 'idle';
      }
      this.notifyChange();
      return;
    }

    const config = this.options.getConfig();
    const hasSidebar = hasAnyMetricSelected(config.sidebar);
    const hasStatusBar = hasAnyMetricSelected(config.statusBar);
    const hasAnyVisibleSurface = (this.sidebarVisible && hasSidebar) || hasStatusBar;

    if (!hasSidebar && !hasStatusBar) {
      this.clearPollTimer();
      this.clearHelperIdleTimer();
      void this.teardownHelper();
      this.status = this.snapshot ? 'ready' : 'idle';
      this.notifyChange();
      return;
    }

    if (!needsKernelSampling(config.sidebar, config.statusBar) && this.helperKernelId) {
      this.clearHelperIdleTimer();
      void this.teardownHelper();
    }

    if (this.status === 'disconnected') {
      this.status = this.snapshot ? 'ready' : 'idle';
    }

    const intervalSeconds = normalizeRefreshIntervalSeconds(config.refreshIntervalSeconds);
    const autoPoll = intervalSeconds > 0 && this.windowFocused && hasAnyVisibleSurface;
    const needsImmediateFetch =
      hasAnyVisibleSurface &&
      this.windowFocused &&
      (!this.snapshot || isSnapshotMissingSelectedMetrics(this.snapshot, config));

    if (autoPoll) {
      this.clearHelperIdleTimer();
      if (needsImmediateFetch && !this.inFlight) {
        void this.refreshNow();
      } else {
        const intervalMs = intervalSeconds * 1000;
        if (!this.pollTimer || this.scheduledIntervalMs !== intervalMs) {
          this.scheduleNextPoll(intervalMs);
        }
        this.notifyChange();
      }
      return;
    }

    // Auto-polling is paused (manual mode, blurred, or sidebar hidden while status bar off).
    this.clearPollTimer();
    if (this.helperKernelId && !this.helperIdleTimer) {
      const graceMs =
        intervalSeconds === 0
          ? this.options.manualHelperGraceMs ?? DEFAULT_MANUAL_HELPER_GRACE_MS
          : this.options.helperPauseGraceMs ?? DEFAULT_HELPER_PAUSE_GRACE_MS;
      this.scheduleHelperIdleCleanup(graceMs);
    }
    this.notifyChange();
  }

  /**
   * Immediately collect a fresh metrics snapshot. Coalesces concurrent calls.
   */
  async refreshNow(): Promise<boolean> {
    if (this.disposed || !this.options.state.connected) {
      return false;
    }
    if (this.isOnDemand) {
      return Boolean(await this.collectSnapshotForAi({ refresh: true }));
    }
    if (!this.options.getConfig().enabled) return false;
    if (this.inFlight) {
      return this.inFlight;
    }

    const config = this.options.getConfig();
    if (!hasAnyMetricSelected(config.sidebar) && !hasAnyMetricSelected(config.statusBar)) {
      return false;
    }

    const ticket = this.generation;
    const controller = new AbortController();
    this.activeAbort = controller;
    this.clearPollTimer();
    this.clearHelperIdleTimer();

    const task = this.runOnce(ticket, controller.signal, config).finally(() => {
      if (this.inFlight === task) {
        this.inFlight = undefined;
      }
      if (this.activeAbort === controller) {
        this.activeAbort = undefined;
      }
      if (!this.disposed && ticket === this.generation) {
        this.refreshing = false;
        this.rescheduleAfterRefresh();
        this.notifyChange();
      }
    });

    this.inFlight = task;
    return task;
  }

  /**
   * Return a recent full hardware snapshot for AI MCP consumers, or trigger an
   * on-demand full collection (CPU/RAM/GPU/Disk/sessionDuration) regardless of
   * which checkboxes are currently toggled in the sidebar UI.
   */
  async collectSnapshotForAi(
    options: { refresh?: boolean; signal?: AbortSignal } = {}
  ): Promise<NotebookMetricsSnapshot | undefined> {
    if (this.disposed || !this.options.state.connected) {
      return undefined;
    }
    const maxCacheAgeMs = 15_000;
    const snap = this.snapshot;
    if (
      !options.refresh &&
      snap &&
      snap.source !== 'status-only' &&
      snap.cpu !== undefined &&
      snap.ram !== undefined &&
      snap.disk !== undefined &&
      this.now() - snap.collectedAt < maxCacheAgeMs
    ) {
      return snap;
    }

    if (this.inFlight) {
      const wasFullCollection = this.inFlightIsFullCollection;
      await this.inFlight;
      if (options.signal?.aborted || this.disposed) {
        return undefined;
      }
      const updated = this.snapshot;
      if (
        (!options.refresh || wasFullCollection) &&
        updated &&
        updated.source !== 'status-only' &&
        updated.cpu !== undefined &&
        updated.ram !== undefined &&
        updated.disk !== undefined
      ) {
        return updated;
      }
    }

    const fullSelection = {
      cpu: true,
      ram: true,
      gpu: true,
      disk: true,
      sessionDuration: true
    };
    const fullConfig: StatusMonitorConfig = {
      enabled: true,
      refreshIntervalSeconds: this.isOnDemand ? 0 : this.options.getConfig().refreshIntervalSeconds,
      sidebar: fullSelection,
      statusBar: fullSelection
    };

    const ticket = this.generation;
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        return undefined;
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    this.activeAbort = controller;
    this.clearPollTimer();
    this.clearHelperIdleTimer();
    this.inFlightIsFullCollection = true;

    const task = this.runOnce(ticket, controller.signal, fullConfig).finally(async () => {
      options.signal?.removeEventListener('abort', onExternalAbort);
      if (this.isOnDemand) {
        await this.teardownHelper();
      }
      if (this.inFlight === task) {
        this.inFlight = undefined;
        this.inFlightIsFullCollection = false;
      }
      if (this.activeAbort === controller) {
        this.activeAbort = undefined;
      }
      if (!this.disposed && ticket === this.generation) {
        this.refreshing = false;
        this.rescheduleAfterRefresh();
        this.notifyChange();
      }
    });

    this.inFlight = task;
    await task;
    if (options.signal?.aborted || this.disposed) {
      return undefined;
    }
    return this.snapshot;
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.generation += 1;
    this.clearPollTimer();
    this.clearHelperIdleTimer();
    this.abortInFlight();
    await this.teardownHelper();
  }

  private async runOnce(
    ticket: number,
    signal: AbortSignal,
    config: StatusMonitorConfig
  ): Promise<boolean> {
    this.refreshing = true;
    if (!this.snapshot) {
      this.status = 'loading';
    }
    this.notifyChange();

    try {
      const url = (await this.options.loadUrl())?.trim();
      if (!url || !this.options.state.connected || this.disposed || ticket !== this.generation) {
        return false;
      }

      if (url !== this.currentUrl) {
        await this.teardownHelper();
        if (this.disposed || ticket !== this.generation) {
          return false;
        }
        this.currentUrl = url;
        this.client = this.options.clientFactory(url);
        this.lastCpuSample = undefined;
        this.lastCpuSampleAt = 0;
        this.snapshot = undefined;
      }

      const client = this.client ?? (this.client = this.options.clientFactory(url));
      const probeDeadlineMs = Math.max(2000, this.options.getProbeTimeoutMs());
      const kernelRequired = needsKernelSampling(config.sidebar, config.statusBar);

      if (!kernelRequired) {
        if (this.helperKernelId) {
          await this.teardownHelper();
        }
        const statusInfo = await client.getServerStatus(probeDeadlineMs, signal);
        if (this.disposed || ticket !== this.generation) {
          return false;
        }
        const collectedAt = this.now();
        this.snapshot = buildSnapshot({
          collectedAt,
          clockOffsetMs: client.getClockOffsetMs(),
          statusInfo,
          source: 'status-only'
        });
        this.status = 'ready';
        this.lastError = undefined;
        return true;
      }

      const [statusOutcome, kernelOutcome] = await Promise.allSettled([
        client.getServerStatus(probeDeadlineMs, signal),
        this.collectKernelMetrics(client, config, signal, ticket)
      ]);

      if (this.disposed || ticket !== this.generation) {
        return false;
      }

      // Session expiry from either branch wins immediately.
      if (statusOutcome.status === 'rejected' && isSessionError(statusOutcome.reason)) {
        throw statusOutcome.reason;
      }
      if (kernelOutcome.status === 'rejected' && isSessionError(kernelOutcome.reason)) {
        throw kernelOutcome.reason;
      }

      if (kernelOutcome.status === 'rejected') {
        throw kernelOutcome.reason;
      }

      const statusInfo: ServerStatusInfo =
        statusOutcome.status === 'fulfilled'
          ? statusOutcome.value
          : {
              started: this.snapshot?.startedAt,
              kernels: this.snapshot?.kernelsCount
            };

      const { parsed, source } = kernelOutcome.value;
      const collectedAt = this.now();

      if (parsed.rawCpu) {
        this.lastCpuSample = parsed.rawCpu;
        this.lastCpuSampleAt = collectedAt;
      }

      this.snapshot = buildSnapshot({
        collectedAt,
        clockOffsetMs: client.getClockOffsetMs(),
        statusInfo,
        parsed,
        source
      });
      this.status = 'ready';
      this.lastError = undefined;
      return true;
    } catch (error) {
      if (this.disposed || ticket !== this.generation) {
        return false;
      }
      if (error instanceof KaggleError && error.kind === 'cancelled') {
        return false;
      }

      const message = shortError(error);
      this.lastError = message;
      this.status = this.snapshot ? 'ready' : 'error';
      this.options.log(t('metricsMonitor.collectFailedLog', { error: message }));

      if (isSessionError(error)) {
        await this.teardownHelper();
        this.snapshot = undefined;
        this.lastCpuSample = undefined;
        this.lastCpuSampleAt = 0;
        this.status = 'disconnected';
        this.options.state.markDisconnected();
      }
      return false;
    }
  }

  private async collectKernelMetrics(
    client: MetricsClient,
    config: StatusMonitorConfig,
    signal: AbortSignal,
    ticket: number
  ): Promise<{ parsed: ParsedKernelMetricsPayload; source: MetricsCollectionSource }> {
    const needs = combineMetricNeeds(config.sidebar, config.statusBar);
    const now = this.now();
    const hasFreshCpuSample =
      this.lastCpuSample !== undefined && now - this.lastCpuSampleAt <= CPU_SAMPLE_STALE_MS;
    const code = buildKernelMetricsCode({
      ...needs,
      includeCpuSampleWindow: needs.includeCpu && !hasFreshCpuSample
    });
    const previousCpu = hasFreshCpuSample ? this.lastCpuSample : undefined;
    const helperTimeoutMs = this.options.helperExecTimeoutMs ?? DEFAULT_HELPER_EXEC_TIMEOUT_MS;

    // Path 1: Reuse already-open persistent helper channel (~500ms warm sampling).
    if (this.helperKernelId && this.helperChannel?.isOpen) {
      try {
        const result = await this.helperChannel.execute(code, {
          timeoutMs: helperTimeoutMs,
          signal
        });
        return {
          parsed: parseKernelMetricsResult(result, previousCpu),
          source: 'helper-kernel'
        };
      } catch (error) {
        if (signal.aborted || isSessionError(error) || (error instanceof KaggleError && error.kind === 'cancelled')) {
          throw error;
        }
        await this.teardownHelper();
        if (this.disposed || ticket !== this.generation) {
          throw new KaggleError('cancelled', t('common.cancelled'));
        }
      }
    }

    const intervalSeconds = normalizeRefreshIntervalSeconds(config.refreshIntervalSeconds);

    // Path 2: Manual one-shot refresh tries an idle existing Python kernel first (0 MB extra RAM).
    if (intervalSeconds === 0) {
      const idleResult = await this.tryIdleKernelProbe(client, code, previousCpu, signal);
      if (idleResult) {
        return { parsed: idleResult, source: 'idle-kernel' };
      }
    }

    if (signal.aborted || ticket !== this.generation) throw new KaggleError('cancelled', t('common.cancelled'));

    // Path 3: Dedicated lightweight helper kernel + persistent WebSocket channel.
    try {
      const channel = await this.ensureHelperChannel(client, signal, ticket);
      const result = await channel.execute(code, {
        timeoutMs: helperTimeoutMs,
        signal
      });
      return {
        parsed: parseKernelMetricsResult(result, previousCpu),
        source: 'helper-kernel'
      };
    } catch (error) {
      if (signal.aborted || isSessionError(error) || (error instanceof KaggleError && error.kind === 'cancelled')) {
        throw error;
      }
      await this.teardownHelper();
      // Fallback: if spawning a helper kernel failed (e.g. server limit), try an idle kernel.
      if (intervalSeconds > 0 && !this.disposed && ticket === this.generation) {
        const idleResult = await this.tryIdleKernelProbe(client, code, previousCpu, signal);
        if (idleResult) {
          return { parsed: idleResult, source: 'idle-kernel' };
        }
      }
      throw error;
    }
  }

  private async tryIdleKernelProbe(
    client: MetricsClient,
    code: string,
    previousCpu: CpuRawSample | undefined,
    signal: AbortSignal
  ): Promise<ParsedKernelMetricsPayload | undefined> {
    let kernels: KernelSummary[];
    try {
      kernels = await client.listKernels(signal);
    } catch (error) {
      if (signal.aborted || isSessionError(error) || (error instanceof KaggleError && error.kind === 'cancelled')) {
        throw error;
      }
      return undefined;
    }

    if (signal.aborted) throw new KaggleError('cancelled', t('common.cancelled'));
    const idleKernel =
      kernels.find(
        (item) =>
          item.executionState === 'idle' &&
          item.id !== this.helperKernelId &&
          (!item.name || /python/i.test(item.name))
      ) ??
      kernels.find(
        (item) => item.executionState === 'idle' && item.id !== this.helperKernelId
      );

    if (!idleKernel) {
      return undefined;
    }

    const timeoutMs =
      this.options.idleKernelProbeTimeoutMs ?? DEFAULT_IDLE_KERNEL_PROBE_TIMEOUT_MS;
    try {
      const execResult = await client.executeInKernel(idleKernel.id, code, {
        timeoutMs,
        signal,
        waitForReady: false
      });
      return parseKernelMetricsResult(execResult, previousCpu);
    } catch (error) {
      if (signal.aborted || isSessionError(error) || (error instanceof KaggleError && error.kind === 'cancelled')) {
        throw error;
      }
      // Kernel likely turned busy mid-flight or stdout was redirected: fall back to helper.
      return undefined;
    }
  }

  private async ensureHelperChannel(
    client: MetricsClient,
    signal: AbortSignal,
    ticket: number
  ): Promise<MetricsKernelChannel> {
    if (this.helperKernelId && this.helperChannel?.isOpen) {
      return this.helperChannel;
    }

    const helperTimeoutMs = this.options.helperExecTimeoutMs ?? DEFAULT_HELPER_EXEC_TIMEOUT_MS;
    let kernelId = this.helperKernelId;
    let createdNew = false;

    if (!kernelId) {
      kernelId = await client.createPythonKernel(signal);
      if (this.disposed || ticket !== this.generation || signal.aborted) {
        await client.deleteKernel(kernelId).catch(() => undefined);
        throw new KaggleError('cancelled', t('common.cancelled'));
      }
      this.helperKernelId = kernelId;
      createdNew = true;
    }

    try {
      const channel = await client.openKernelChannel(kernelId, {
        timeoutMs: helperTimeoutMs,
        signal,
        waitForReady: createdNew
      });
      if (this.disposed || ticket !== this.generation) {
        channel.close();
        throw new KaggleError('cancelled', t('common.cancelled'));
      }
      this.helperChannel = channel;
      return channel;
    } catch (error) {
      if (ticket !== this.generation || this.disposed) throw error;
      if (createdNew) {
        await this.teardownHelper();
      } else {
        this.helperChannel?.close();
        this.helperChannel = undefined;
      }
      throw error;
    }
  }

  private rescheduleAfterRefresh(): void {
    if (this.isOnDemand) {
      this.clearPollTimer();
      this.clearHelperIdleTimer();
      return;
    }
    if (this.disposed || !this.options.state.connected) {
      this.clearPollTimer();
      return;
    }

    const config = this.options.getConfig();
    const hasSidebar = hasAnyMetricSelected(config.sidebar);
    const hasStatusBar = hasAnyMetricSelected(config.statusBar);
    const hasAnyVisibleSurface = (this.sidebarVisible && hasSidebar) || hasStatusBar;
    const intervalSeconds = normalizeRefreshIntervalSeconds(config.refreshIntervalSeconds);

    if (config.enabled && intervalSeconds > 0 && this.windowFocused && hasAnyVisibleSurface) {
      this.clearHelperIdleTimer();
      this.scheduleNextPoll(intervalSeconds * 1000);
      return;
    }

    this.clearPollTimer();
    if (this.helperKernelId) {
      const graceMs =
        intervalSeconds === 0
          ? this.options.manualHelperGraceMs ?? DEFAULT_MANUAL_HELPER_GRACE_MS
          : this.options.helperPauseGraceMs ?? DEFAULT_HELPER_PAUSE_GRACE_MS;
      this.scheduleHelperIdleCleanup(graceMs);
    }
  }

  private scheduleNextPoll(intervalMs: number): void {
    this.clearPollTimer();
    if (this.disposed || !this.options.state.connected) {
      return;
    }
    this.scheduledIntervalMs = intervalMs;
    const setter = this.options.setTimer ?? setTimeout;
    this.pollTimer = setter(() => {
      this.pollTimer = undefined;
      this.scheduledIntervalMs = undefined;
      void this.refreshNow();
    }, intervalMs);
  }

  private clearPollTimer(): void {
    if (this.pollTimer) {
      const clearer = this.options.clearTimer ?? clearTimeout;
      clearer(this.pollTimer as NodeJS.Timeout);
      this.pollTimer = undefined;
    }
    this.scheduledIntervalMs = undefined;
  }

  private scheduleHelperIdleCleanup(delayMs: number): void {
    this.clearHelperIdleTimer();
    if (!this.helperKernelId) {
      return;
    }
    const setter = this.options.setTimer ?? setTimeout;
    this.helperIdleTimer = setter(() => {
      this.helperIdleTimer = undefined;
      void this.teardownHelper();
    }, delayMs);
  }

  private clearHelperIdleTimer(): void {
    if (this.helperIdleTimer) {
      const clearer = this.options.clearTimer ?? clearTimeout;
      clearer(this.helperIdleTimer as NodeJS.Timeout);
      this.helperIdleTimer = undefined;
    }
  }

  private abortInFlight(): void {
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = undefined;
    }
  }

  private async teardownHelper(): Promise<void> {
    this.clearHelperIdleTimer();
    const channel = this.helperChannel;
    const kernelId = this.helperKernelId;
    const client = this.client;
    this.helperChannel = undefined;
    this.helperKernelId = undefined;

    if (channel) {
      try {
        channel.close();
      } catch {
        // Ignore close errors.
      }
    }
    const previous = this.teardownInFlight;
    if (kernelId && client) {
      const work = Promise.resolve(previous)
        .catch(() => undefined)
        .then(() => client.deleteKernel(kernelId))
        .catch(() => undefined);
      this.teardownInFlight = work;
      await work;
      if (this.teardownInFlight === work) this.teardownInFlight = undefined;
    } else if (previous) {
      await previous.catch(() => undefined);
    }
  }

  private notifyChange(): void {
    this.options.onDidChange?.(this.getState());
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

function buildSnapshot(input: {
  collectedAt: number;
  clockOffsetMs: number;
  statusInfo: ServerStatusInfo;
  parsed?: ParsedKernelMetricsPayload;
  source: MetricsCollectionSource;
}): NotebookMetricsSnapshot {
  const startedAt = input.statusInfo.started;
  let sessionDurationMs: number | undefined;
  if (startedAt) {
    const startedMs = Date.parse(startedAt);
    if (Number.isFinite(startedMs)) {
      const serverNowMs = input.collectedAt + input.clockOffsetMs;
      sessionDurationMs = Math.max(0, serverNowMs - startedMs);
    }
  }

  return {
    collectedAt: input.collectedAt,
    startedAt,
    sessionDurationMs,
    kernelsCount: input.statusInfo.kernels,
    cpu: input.parsed?.cpu,
    ram: input.parsed?.ram,
    disk: input.parsed?.disk,
    gpus: input.parsed?.gpus ?? [],
    tpuDetected: input.parsed?.tpuDetected,
    source: input.source,
    rawCpu: input.parsed?.rawCpu
  };
}

function isSnapshotMissingSelectedMetrics(
  snapshot: NotebookMetricsSnapshot,
  config: StatusMonitorConfig
): boolean {
  const needs = combineMetricNeeds(config.sidebar, config.statusBar);
  if (needs.includeCpu && !snapshot.cpu) {
    return true;
  }
  if (needs.includeRam && !snapshot.ram) {
    return true;
  }
  if (needs.includeDisk && !snapshot.disk) {
    return true;
  }
  if (needs.includeGpu && snapshot.source === 'status-only') {
    return true;
  }
  return false;
}
