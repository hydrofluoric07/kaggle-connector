export const KAGGLE_MAIN_NOTEBOOK_NAME = '__notebook_source__.ipynb';

export interface JupyterSessionSummary {
  id: string;
  path: string;
  name: string;
  kernelId: string;
  kernelName: string;
  executionState?: string;
  lastActivity?: string;
}

export function extractStatusLastActivity(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') {
    return undefined;
  }
  const candidate = (payload as { last_activity?: unknown }).last_activity;
  if (typeof candidate !== 'string') {
    return undefined;
  }
  const trimmed = candidate.trim();
  return trimmed && Number.isFinite(Date.parse(trimmed)) ? trimmed : undefined;
}

export function parseJupyterSessions(payload: unknown): JupyterSessionSummary[] {
  if (!Array.isArray(payload)) {
    return [];
  }
  const result: JupyterSessionSummary[] = [];
  for (const item of payload) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const record = item as {
      id?: unknown;
      path?: unknown;
      name?: unknown;
      kernel?: {
        id?: unknown;
        name?: unknown;
        execution_state?: unknown;
        last_activity?: unknown;
      };
    };
    const kernel = record.kernel;
    if (!kernel || typeof kernel !== 'object' || typeof kernel.id !== 'string' || !kernel.id) {
      continue;
    }
    result.push({
      id: typeof record.id === 'string' ? record.id : '',
      path: typeof record.path === 'string' ? record.path : '',
      name: typeof record.name === 'string' ? record.name : '',
      kernelId: kernel.id,
      kernelName: typeof kernel.name === 'string' ? kernel.name : '',
      executionState:
        typeof kernel.execution_state === 'string' ? kernel.execution_state : undefined,
      lastActivity: extractStatusLastActivity(kernel)
    });
  }
  return result;
}

function sessionBasename(value: string): string {
  const normalized = value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return (idx >= 0 ? normalized.slice(idx + 1) : normalized).toLowerCase();
}

/**
 * Locate Kaggle's primary notebook session (`__notebook_source__.ipynb`) running
 * a Python kernel.
 */
export function selectPrimaryNotebookSession(
  sessions: readonly JupyterSessionSummary[]
): JupyterSessionSummary | undefined {
  const targetName = KAGGLE_MAIN_NOTEBOOK_NAME.toLowerCase();
  return sessions.find((session) => {
    const matchesPath = sessionBasename(session.path) === targetName;
    const matchesName = sessionBasename(session.name) === targetName;
    if (!matchesPath && !matchesName) {
      return false;
    }
    return !session.kernelName || /python/i.test(session.kernelName);
  });
}
