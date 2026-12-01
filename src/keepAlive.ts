import type { JupyterClient, KeepAliveEndpoint } from './client';
import type { ConnectionState } from './core/connectionState';
import { shortError } from './core/errors';
export {
  evaluateKeepAliveActivity,
  extractStatusLastActivity,
  KAGGLE_MAIN_NOTEBOOK_NAME,
  KEEP_ALIVE_RECENT_WINDOW_MS,
  parseJupyterSessions,
  selectPrimaryKeepAliveSession,
  type EvaluateKeepAliveActivityOptions,
  type JupyterSessionSummary,
  type KeepAliveEndpoint
} from './core/keepAliveActivity';

export type KeepAliveOutcome =
  | 'idle'
  | 'running'
  | 'refreshed'
  | 'alive-unconfirmed'
  | 'activity-stale'
  | 'network-error'
  | 'expired';

export interface KeepAliveStatusSnapshot {
  enabled: boolean;
  connected: boolean;
  intervalMs: number;
  outcome: KeepAliveOutcome;
  lastAttemptAt?: number;
  lastPingAt?: number;
  nextPingAt?: number;
  lastActivity?: string;
  kernelLastActivity?: string;
  kernelSessionPath?: string;
  endpoint?: KeepAliveEndpoint;
  lastError?: string;
}

export interface KeepAliveManagerOptions {
  clientFactory: (serverUrl: string) => JupyterClient;
  loadUrl: () => Promise<string>;
  isEnabled: () => boolean;
  getIntervalMs: () => number;
  getDeadlineMs: () => number;
  state: ConnectionState;
  log: (message: string) => void;
  onDidChange?: (status: KeepAliveStatusSnapshot) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => NodeJS.Timeout;
  clearTimer?: (timer: NodeJS.Timeout) => void;
}

/**
 * Background keep-alive service for Kaggle Jupyter sessions.
 * Sends periodic GET /api/kernels pings verified via GET /api/status
 * (with GET /api/contents?content=0 fallback when `last_activity` does not
 * advance) at a configured interval (default 10 minutes) while connected.
 *
 * Pure TypeScript without vscode imports so it can be fully unit tested.
 */
export class KeepAliveManager {
  private timer?: NodeJS.Timeout | ReturnType<typeof setTimeout>;
  private scheduledIntervalMs?: number;
  private nextPingAt?: number;
  private inFlight = false;
  private disposed = false;
  private lastAttemptAt?: number;
  private lastPingAt?: number;
  private lastServerActivity?: string;
  private lastKernelActivity?: string;
  private lastKernelSessionPath?: string;
  private lastEndpoint?: KeepAliveEndpoint;
  private lastError?: string;
  private outcome: KeepAliveOutcome = 'idle';

  constructor(private readonly options: KeepAliveManagerOptions) {}

  /**
   * Synchronize the keep-alive timer with current connection state & settings.
   * Starts, stops, or immediately reschedules when the configured interval changes.
   */
  sync(): void {
    if (this.disposed) {
      return;
    }
    const enabled = this.options.isEnabled();
    const connected = this.options.state.connected;
    if (!enabled || !connected) {
      const hadTimer = this.timer !== undefined;
      this.clearScheduledTimer();
      if (!connected) {
        this.lastServerActivity = undefined;
        this.lastKernelActivity = undefined;
        this.lastKernelSessionPath = undefined;
        if (this.outcome !== 'expired') {
          this.outcome = 'idle';
          this.lastError = undefined;
        }
      }
      if (hadTimer || !enabled || !connected) {
        this.notifyChange();
      }
      return;
    }

    if (this.outcome === 'expired') {
      this.outcome = 'idle';
      this.lastError = undefined;
    }

    const intervalMs = this.resolvedIntervalMs();
    if (!this.timer || this.scheduledIntervalMs !== intervalMs) {
      this.scheduleNext();
      this.notifyChange();
    }
  }

  /**
   * Immediately trigger a keep-alive ping.
   * Returns true if the session is confirmed alive, false if skipped or failed.
   */
  async triggerNow(): Promise<boolean> {
    if (this.disposed || !this.options.isEnabled() || !this.options.state.connected) {
      return false;
    }
    if (this.inFlight) {
      return false;
    }

    this.inFlight = true;
    this.lastAttemptAt = this.now();
    this.outcome = 'running';
    this.notifyChange();

    try {
      const url = (await this.options.loadUrl())?.trim();
      if (!url || !this.options.state.connected || this.disposed) {
        this.outcome = 'idle';
        return false;
      }

      const client = this.options.clientFactory(url);
      const result = await client.keepAlive(this.options.getDeadlineMs(), {
        previousLastActivity: this.lastServerActivity
      });

      if (result.alive) {
        this.lastPingAt = this.now();
        this.lastError = undefined;
        this.lastEndpoint = result.endpoint;
        this.lastKernelSessionPath = result.kernelSessionPath;
        if (result.lastActivity) {
          this.lastServerActivity = result.lastActivity;
        }
        if (result.kernelLastActivity) {
          this.lastKernelActivity = result.kernelLastActivity;
        }
        const timeStr = formatClockTime(this.lastPingAt);
        const sessionLabel = result.kernelSessionPath || '__notebook_source__.ipynb';

        if (result.endpoint === 'kernel-busy') {
          this.outcome = 'refreshed';
          this.options.log(
            `[保活] Kaggle 会话活跃时间已刷新 (${timeStr}，${sessionLabel} 正在运行，跳过心跳)`
          );
        } else if (result.endpoint === 'kernel') {
          const transition = result.previousKernelLastActivity
            ? `${result.previousKernelLastActivity} -> ${result.kernelLastActivity ?? '未知'}`
            : result.kernelLastActivity ?? result.lastActivity ?? '未知';
          if (result.activityRefreshed === false) {
            this.outcome = 'activity-stale';
            this.options.log(
              `[保活] 已在 ${sessionLabel} 执行静默心跳，但内核 last_activity 未刷新 (${timeStr}，kernel last_activity: ${transition})`
            );
          } else if (result.activityRefreshed === true) {
            this.outcome = 'refreshed';
            this.options.log(
              `[保活] Kaggle 会话活跃时间已刷新 (${timeStr}，复用 ${sessionLabel}，kernel last_activity: ${transition})`
            );
          } else {
            this.outcome = 'alive-unconfirmed';
            this.options.log(
              `[保活] Kaggle 会话活跃时间已刷新 (${timeStr}，复用 ${sessionLabel}，服务端未返回 last_activity)`
            );
          }
        } else if (result.activityRefreshed === false) {
          this.outcome = 'activity-stale';
          this.options.log(
            `[保活] 连接存活，但服务端 last_activity 未刷新 (${timeStr}，已尝试 /api/kernels 与 /api/contents，last_activity=${result.lastActivity ?? '未知'})`
          );
        } else if (result.activityRefreshed === true) {
          this.outcome = 'refreshed';
          const endpointLabel = formatEndpoint(result.endpoint);
          this.options.log(
            `[保活] Kaggle 会话活跃时间已刷新 (${timeStr}，接口=${endpointLabel}，last_activity=${result.lastActivity})`
          );
        } else {
          this.outcome = 'alive-unconfirmed';
          this.options.log(
            `[保活] Kaggle 会话活跃时间已刷新 (${timeStr}，服务端未返回 last_activity)`
          );
        }
        return true;
      }

      if (result.likelyExpired) {
        this.outcome = 'expired';
        this.lastError = result.error ? shortError(result.error) : '会话已过期';
        this.lastServerActivity = undefined;
        this.lastKernelActivity = undefined;
        this.lastKernelSessionPath = undefined;
        this.options.log(`[保活] Kaggle 会话已失效，已暂停保活: ${this.lastError}`);
        this.options.state.markDisconnected();
        this.clearScheduledTimer();
      } else {
        this.outcome = 'network-error';
        this.lastError = result.error ? shortError(result.error) : '网络错误';
        this.options.log(`[保活] 保活请求异常: ${this.lastError}`);
      }
      return false;
    } catch (error) {
      this.outcome = 'network-error';
      this.lastError = shortError(error);
      this.options.log(`[保活] 保活执行异常: ${this.lastError}`);
      return false;
    } finally {
      this.inFlight = false;
      if (this.options.state.connected && this.options.isEnabled() && !this.disposed) {
        this.scheduleNext();
      } else {
        this.clearScheduledTimer();
      }
      if (!this.disposed) {
        this.notifyChange();
      }
    }
  }

  /** Timestamp of the last successful keep-alive ping in epoch ms. */
  getLastPingAt(): number | undefined {
    return this.lastPingAt;
  }

  /** Current keep-alive status snapshot for UI/tooltip rendering. */
  getStatus(): KeepAliveStatusSnapshot {
    return {
      enabled: this.options.isEnabled(),
      connected: this.options.state.connected,
      intervalMs: this.resolvedIntervalMs(),
      outcome: this.outcome,
      lastAttemptAt: this.lastAttemptAt,
      lastPingAt: this.lastPingAt,
      nextPingAt: this.nextPingAt,
      lastActivity: this.lastServerActivity,
      kernelLastActivity: this.lastKernelActivity,
      kernelSessionPath: this.lastKernelSessionPath,
      endpoint: this.lastEndpoint,
      lastError: this.lastError
    };
  }

  /** Whether a keep-alive timer is currently active. */
  isScheduled(): boolean {
    return this.timer !== undefined;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.clearScheduledTimer();
  }

  private resolvedIntervalMs(): number {
    return Math.max(1000, this.options.getIntervalMs());
  }

  private scheduleNext(): void {
    this.clearScheduledTimer();
    if (this.disposed || !this.options.isEnabled() || !this.options.state.connected) {
      return;
    }
    const intervalMs = this.resolvedIntervalMs();
    this.scheduledIntervalMs = intervalMs;
    this.nextPingAt = this.now() + intervalMs;
    const setter = this.options.setTimer ?? setTimeout;
    this.timer = setter(() => {
      this.timer = undefined;
      this.scheduledIntervalMs = undefined;
      this.nextPingAt = undefined;
      void this.triggerNow();
    }, intervalMs);
  }

  private clearScheduledTimer(): void {
    if (this.timer) {
      const clearer = this.options.clearTimer ?? clearTimeout;
      clearer(this.timer as NodeJS.Timeout);
      this.timer = undefined;
    }
    this.scheduledIntervalMs = undefined;
    this.nextPingAt = undefined;
  }

  private notifyChange(): void {
    this.options.onDidChange?.(this.getStatus());
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

function formatClockTime(epochMs: number): string {
  return new Date(epochMs).toTimeString().slice(0, 8);
}

function formatEndpoint(endpoint: KeepAliveEndpoint | undefined): string {
  if (endpoint === 'kernel') {
    return 'kernel';
  }
  if (endpoint === 'kernel-busy') {
    return 'kernel-busy';
  }
  if (endpoint === 'contents') {
    return '/api/contents';
  }
  if (endpoint === 'status') {
    return '/api/status';
  }
  return '/api/kernels';
}
