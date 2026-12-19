import type { JupyterClient, KeepAliveEndpoint } from './client';
import type { ConnectionState } from './core/connectionState';
import { shortError } from './core/errors';
import { t } from './core/i18n';
import { tKeepAlive } from './i18n/keepAliveMessages';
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
  claimPing?: () => Promise<boolean>;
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

      if (this.options.claimPing && !(await this.options.claimPing())) {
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
            tKeepAlive('log.kernelBusy', { time: timeStr, session: sessionLabel })
          );
        } else if (result.endpoint === 'kernel') {
          const unknownLabel = t('common.unknown');
          const transition = result.previousKernelLastActivity
            ? `${result.previousKernelLastActivity} -> ${result.kernelLastActivity ?? unknownLabel}`
            : result.kernelLastActivity ?? result.lastActivity ?? unknownLabel;
          if (result.activityRefreshed === false) {
            this.outcome = 'activity-stale';
            this.options.log(
              tKeepAlive('log.kernelStale', {
                time: timeStr,
                session: sessionLabel,
                transition
              })
            );
          } else if (result.activityRefreshed === true) {
            this.outcome = 'refreshed';
            this.options.log(
              tKeepAlive('log.kernelRefreshed', {
                time: timeStr,
                session: sessionLabel,
                transition
              })
            );
          } else {
            this.outcome = 'alive-unconfirmed';
            this.options.log(
              tKeepAlive('log.kernelUnconfirmed', { time: timeStr, session: sessionLabel })
            );
          }
        } else if (result.activityRefreshed === false) {
          this.outcome = 'activity-stale';
          this.options.log(
            tKeepAlive('log.restStale', {
              time: timeStr,
              lastActivity: result.lastActivity ?? t('common.unknown')
            })
          );
        } else if (result.activityRefreshed === true) {
          this.outcome = 'refreshed';
          const endpointLabel = formatEndpoint(result.endpoint);
          this.options.log(
            tKeepAlive('log.restRefreshed', {
              time: timeStr,
              endpoint: endpointLabel,
              lastActivity: result.lastActivity ?? t('common.unknown')
            })
          );
        } else {
          this.outcome = 'alive-unconfirmed';
          this.options.log(tKeepAlive('log.restUnconfirmed', { time: timeStr }));
        }
        return true;
      }

      if (result.likelyExpired) {
        this.outcome = 'expired';
        this.lastError = result.error ? shortError(result.error) : tKeepAlive('error.expired');
        this.lastServerActivity = undefined;
        this.lastKernelActivity = undefined;
        this.lastKernelSessionPath = undefined;
        this.options.log(tKeepAlive('log.expired', { error: this.lastError }));
        this.options.state.markDisconnected();
        this.clearScheduledTimer();
      } else {
        this.outcome = 'network-error';
        this.lastError = result.error ? shortError(result.error) : tKeepAlive('error.network');
        this.options.log(tKeepAlive('log.networkError', { error: this.lastError }));
      }
      return false;
    } catch (error) {
      this.outcome = 'network-error';
      this.lastError = shortError(error);
      this.options.log(tKeepAlive('log.execError', { error: this.lastError }));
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
