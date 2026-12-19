export {
  KAGGLE_MAIN_NOTEBOOK_NAME,
  extractStatusLastActivity,
  parseJupyterSessions,
  selectPrimaryNotebookSession,
  selectPrimaryNotebookSession as selectPrimaryKeepAliveSession,
  type JupyterSessionSummary
} from './jupyterSessions';

export const KEEP_ALIVE_RECENT_WINDOW_MS = 60_000;

export type KeepAliveEndpoint =
  | 'kernel'
  | 'kernel-busy'
  | 'kernels'
  | 'contents'
  | 'status';

export interface EvaluateKeepAliveActivityOptions {
  lastActivity?: string;
  previousLastActivity?: string;
  serverNowMs: number;
  recentWindowMs?: number;
}

/**
 * Evaluate whether Jupyter Server's `last_activity` timestamp confirms
 * that activity was refreshed.
 *
 * Returns:
 * - `undefined` when no valid timestamp was provided
 * - `true` when `last_activity` advanced past `previousLastActivity` or falls
 *   within the recent server-clock window (default 60s)
 * - `false` when a valid `last_activity` is older than the window and did not
 *   advance past `previousLastActivity`
 */
export function evaluateKeepAliveActivity(
  options: EvaluateKeepAliveActivityOptions
): boolean | undefined {
  const raw = typeof options.lastActivity === 'string' ? options.lastActivity.trim() : '';
  if (!raw) {
    return undefined;
  }
  const lastActivityMs = Date.parse(raw);
  if (!Number.isFinite(lastActivityMs)) {
    return undefined;
  }

  const prevRaw =
    typeof options.previousLastActivity === 'string'
      ? options.previousLastActivity.trim()
      : '';
  const prevMs = prevRaw ? Date.parse(prevRaw) : Number.NaN;
  if (Number.isFinite(prevMs) && lastActivityMs > prevMs) {
    return true;
  }

  const windowMs = options.recentWindowMs ?? KEEP_ALIVE_RECENT_WINDOW_MS;
  const ageMs = options.serverNowMs - lastActivityMs;
  if (ageMs >= -windowMs && ageMs <= windowMs) {
    return true;
  }

  return false;
}
