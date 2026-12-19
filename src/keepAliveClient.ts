import type { KeepAliveOptions, KeepAliveResult, ServerStatusInfo } from './client';
import { KaggleError, classifyNetworkError, isSessionError } from './core/errors';
import {
  extractStatusLastActivity,
  selectPrimaryNotebookSession,
  type JupyterSessionSummary
} from './core/jupyterSessions';
import { evaluateKeepAliveActivity } from './core/keepAliveActivity';
import { kernelChannelsUrl, kernelUrl, kernelsUrl } from './core/url';
import { executePythonInKernel } from './ws';

export interface KeepAliveClientAdapter {
  readonly baseUrl: string;
  readonly token?: string;
  readonly proxy?: string;
  getClockOffsetMs(): number;
  clearSessionConfirmation(): void;
  listSessions(deadlineMs?: number, signal?: AbortSignal): Promise<JupyterSessionSummary[]>;
  fetchServerStatus(deadlineMs: number, signal?: AbortSignal): Promise<ServerStatusInfo>;
  requestUrl(
    method: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    body?: string,
    signal?: AbortSignal,
    options?: {
      deadlineMs?: number;
      skipSessionConfirmation?: boolean;
    }
  ): Promise<unknown>;
  contentsUrl(remotePath: string): string;
}

/**
 * Session keep-alive:
 * 1. Prefer reusing Kaggle's primary notebook kernel (`__notebook_source__.ipynb`)
 *    discovered via GET /api/sessions:
 *    - If the kernel is already `busy`, skip execution and confirm via GET /api/status.
 *    - Otherwise run a silent no-op (`pass`, `silent=true, store_history=false`)
 *      over WebSocket and verify `kernel.last_activity` via GET /api/kernels/{id}
 *      + GET /api/status.
 * 2. If `__notebook_source__.ipynb` is absent (or /api/sessions is unavailable),
 *    gracefully fall back to the lightweight REST chain
 *    (GET /api/kernels -> GET /api/status -> GET /api/contents?content=0 if stale).
 * Never throws.
 */
export async function runClientKeepAlive(
  client: KeepAliveClientAdapter,
  deadlineMs: number,
  options: KeepAliveOptions = {}
): Promise<KeepAliveResult> {
  let sessions: JupyterSessionSummary[] = [];
  let sessionsAvailable = true;
  try {
    sessions = await client.listSessions(deadlineMs);
  } catch (error) {
    const typed = error instanceof KaggleError ? error : classifyNetworkError(error);
    if (typed.kind === 'notFound') {
      sessionsAvailable = false;
    } else {
      return {
        alive: false,
        error: typed,
        likelyExpired: isSessionError(typed) || typed.kind === 'timeout'
      };
    }
  }

  if (sessionsAvailable) {
    const primary = selectPrimaryNotebookSession(sessions);
    if (primary) {
      const kernelResult = await keepAliveViaPrimaryKernel(client, primary, deadlineMs, options);
      if (kernelResult) {
        return kernelResult;
      }
    }
  }

  return keepAliveViaRest(client, deadlineMs, options);
}

async function keepAliveViaPrimaryKernel(
  client: KeepAliveClientAdapter,
  session: JupyterSessionSummary,
  deadlineMs: number,
  options: KeepAliveOptions
): Promise<KeepAliveResult | undefined> {
  const sessionPath = session.path || session.name;

  if (session.executionState === 'busy') {
    try {
      const status = await client.fetchServerStatus(deadlineMs);
      return {
        alive: true,
        likelyExpired: false,
        endpoint: 'kernel-busy',
        kernelSessionPath: sessionPath,
        previousKernelLastActivity: session.lastActivity,
        kernelLastActivity: session.lastActivity,
        lastActivity: status.lastActivity,
        activityRefreshed: true
      };
    } catch (error) {
      client.clearSessionConfirmation();
      const typed = error instanceof KaggleError ? error : classifyNetworkError(error);
      return {
        alive: false,
        error: typed,
        likelyExpired: isSessionError(typed) || typed.kind === 'timeout'
      };
    }
  }

  try {
    await executePythonInKernel({
      channelsUrl: kernelChannelsUrl(client.baseUrl, session.kernelId),
      token: client.token,
      proxy: client.proxy,
      timeoutMs: Math.max(deadlineMs, 10_000),
      code: 'pass',
      waitForReady: session.executionState === 'starting'
    });
  } catch (error) {
    const typed = error instanceof KaggleError ? error : classifyNetworkError(error);
    if (isSessionError(typed)) {
      return {
        alive: false,
        error: typed,
        likelyExpired: true
      };
    }
    // Kernel disappeared mid-flight or transient WS error: fall back to REST.
    return undefined;
  }

  let kernelInfo: { executionState?: string; lastActivity?: string } | undefined;
  try {
    kernelInfo = await getKernelInfo(client, session.kernelId, deadlineMs);
  } catch (error) {
    const typed = error instanceof KaggleError ? error : classifyNetworkError(error);
    if (isSessionError(typed) || typed.kind === 'timeout') {
      return {
        alive: false,
        error: typed,
        likelyExpired: true
      };
    }
    kernelInfo = undefined;
  }

  let statusLastActivity: string | undefined;
  try {
    const status = await client.fetchServerStatus(deadlineMs);
    statusLastActivity = status.lastActivity;
  } catch (error) {
    client.clearSessionConfirmation();
    const typed = error instanceof KaggleError ? error : classifyNetworkError(error);
    return {
      alive: false,
      error: typed,
      likelyExpired: isSessionError(typed) || typed.kind === 'timeout'
    };
  }

  const afterKernelActivity = kernelInfo?.lastActivity;
  const serverNowMs = Date.now() + client.getClockOffsetMs();
  const activityRefreshed = afterKernelActivity
    ? evaluateKeepAliveActivity({
        lastActivity: afterKernelActivity,
        previousLastActivity: session.lastActivity,
        serverNowMs
      })
    : evaluateKeepAliveActivity({
        lastActivity: statusLastActivity,
        previousLastActivity: options.previousLastActivity,
        serverNowMs
      });

  return {
    alive: true,
    likelyExpired: false,
    endpoint: 'kernel',
    kernelSessionPath: sessionPath,
    previousKernelLastActivity: session.lastActivity,
    kernelLastActivity: afterKernelActivity,
    lastActivity: statusLastActivity,
    activityRefreshed
  };
}

async function keepAliveViaRest(
  client: KeepAliveClientAdapter,
  deadlineMs: number,
  options: KeepAliveOptions
): Promise<KeepAliveResult> {
  let endpoint: 'kernels' | 'status' = 'kernels';
  try {
    await client.requestUrl('GET', kernelsUrl(client.baseUrl), undefined, undefined, {
      deadlineMs
    });
  } catch (error) {
    const typed = error instanceof KaggleError ? error : classifyNetworkError(error);
    if (typed.kind === 'notFound') {
      endpoint = 'status';
    } else {
      return {
        alive: false,
        error: typed,
        likelyExpired: isSessionError(typed) || typed.kind === 'timeout'
      };
    }
  }

  const firstCheck = await checkKeepAliveStatus(
    client,
    deadlineMs,
    options.previousLastActivity,
    endpoint
  );
  if (!firstCheck.alive || firstCheck.activityRefreshed !== false) {
    return firstCheck;
  }

  // `last_activity` stayed stale after `/api/kernels` (or `/api/status` fallback):
  // attempt a lightweight `GET /api/contents?content=0` touch and re-verify.
  const touch = await touchContentsRoot(client, deadlineMs);
  if (!touch.ok) {
    return touch.fatalResult ?? firstCheck;
  }

  const baseline = firstCheck.lastActivity ?? options.previousLastActivity;
  return checkKeepAliveStatus(client, deadlineMs, baseline, 'contents');
}

async function getKernelInfo(
  client: KeepAliveClientAdapter,
  kernelId: string,
  deadlineMs: number
): Promise<{ executionState?: string; lastActivity?: string } | undefined> {
  const payload = await client.requestUrl(
    'GET',
    kernelUrl(client.baseUrl, kernelId),
    undefined,
    undefined,
    { deadlineMs }
  );
  if (!payload || typeof payload !== 'object') {
    return undefined;
  }
  const record = payload as { execution_state?: unknown; last_activity?: unknown };
  return {
    executionState:
      typeof record.execution_state === 'string' ? record.execution_state : undefined,
    lastActivity: extractStatusLastActivity(record)
  };
}

async function checkKeepAliveStatus(
  client: KeepAliveClientAdapter,
  deadlineMs: number,
  previousLastActivity: string | undefined,
  endpoint: 'kernels' | 'contents' | 'status'
): Promise<KeepAliveResult> {
  try {
    const status = await client.fetchServerStatus(deadlineMs);
    const activityRefreshed = evaluateKeepAliveActivity({
      lastActivity: status.lastActivity,
      previousLastActivity,
      serverNowMs: Date.now() + client.getClockOffsetMs()
    });
    return {
      alive: true,
      likelyExpired: false,
      lastActivity: status.lastActivity,
      activityRefreshed,
      endpoint
    };
  } catch (error) {
    client.clearSessionConfirmation();
    const typed = error instanceof KaggleError ? error : classifyNetworkError(error);
    return {
      alive: false,
      error: typed,
      likelyExpired: isSessionError(typed) || typed.kind === 'timeout'
    };
  }
}

async function touchContentsRoot(
  client: KeepAliveClientAdapter,
  deadlineMs: number
): Promise<{ ok: true } | { ok: false; fatalResult?: KeepAliveResult }> {
  try {
    const url = new URL(client.contentsUrl(''));
    url.searchParams.set('content', '0');
    await client.requestUrl('GET', url.toString(), undefined, undefined, { deadlineMs });
    return { ok: true };
  } catch (error) {
    const typed = error instanceof KaggleError ? error : classifyNetworkError(error);
    if (isSessionError(typed) || typed.kind === 'timeout') {
      return {
        ok: false,
        fatalResult: {
          alive: false,
          error: typed,
          likelyExpired: true
        }
      };
    }
    return { ok: false };
  }
}
