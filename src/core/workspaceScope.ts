import { createHash } from 'node:crypto';
import * as path from 'node:path';

export const LEGACY_SERVER_URL_SECRET_KEY = 'kaggleConnector.serverUrl';
export const GLOBAL_SERVER_URL_SECRET_KEY = 'kaggleConnector.serverUrl.global';
export const WORKSPACE_SERVER_URL_SECRET_PREFIX = 'kaggleConnector.serverUrl.ws.';

export interface WorkspaceUriLike {
  scheme: string;
  fsPath?: string;
  raw: string;
}

export interface WorkspaceIdentityInput {
  workspaceFile?: WorkspaceUriLike;
  workspaceFolders?: ReadonlyArray<WorkspaceUriLike>;
  platform?: NodeJS.Platform;
}

export interface WorkspaceScope {
  kind: 'workspace' | 'global';
  /** Stable canonical identifier for the current workspace (never contains secrets). */
  id: string;
  /** Deterministic 16-char hex hash for workspace scopes, or "global" when no workspace is open. */
  hash: string;
  /** SecretStorage key used to store this scope's Jupyter URL. */
  secretKey: string;
  /** Short human-readable label for logs/diagnostics. */
  label: string;
}

export interface ScopedRemoteDirInput {
  hasWorkspace: boolean;
  workspaceValue?: string;
  workspaceFolderValue?: string;
  globalValue?: string;
}

export function normalizeWorkspaceUri(
  uri: WorkspaceUriLike,
  platform: NodeJS.Platform = process.platform
): string {
  const scheme = (uri.scheme ?? '').trim().toLowerCase();
  if (scheme === 'file') {
    const candidate = (uri.fsPath ?? '').trim() || (uri.raw ?? '').trim();
    if (platform === 'win32') {
      const normalized = path.win32.normalize(candidate);
      const parsedRoot = path.win32.parse(normalized).root;
      const trimmed =
        normalized.length > parsedRoot.length ? normalized.replace(/[\\/]+$/, '') : normalized;
      return `file:${trimmed.toLowerCase()}`;
    }
    const normalized = path.posix.normalize(candidate);
    const trimmed = normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
    return `file:${trimmed}`;
  }

  const raw = (uri.raw ?? '').trim();
  try {
    const parsed = new URL(raw);
    if (parsed.pathname.length > 1) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    }
    return parsed.toString();
  } catch {
    return raw.replace(/\/+$/, '') || raw;
  }
}

export function resolveWorkspaceScope(input: WorkspaceIdentityInput): WorkspaceScope {
  const platform = input.platform ?? process.platform;
  const workspaceFile = input.workspaceFile;

  if (workspaceFile && workspaceFile.scheme.trim().toLowerCase() !== 'untitled') {
    const normalizedFile = normalizeWorkspaceUri(workspaceFile, platform);
    const id = `workspaceFile:${normalizedFile}`;
    const hash = hashScopeId(id);
    return {
      kind: 'workspace',
      id,
      hash,
      secretKey: `${WORKSPACE_SERVER_URL_SECRET_PREFIX}${hash}`,
      label: basenameForUri(workspaceFile, platform) || 'workspace'
    };
  }

  const folders = input.workspaceFolders ?? [];
  if (folders.length > 0) {
    const normalizedFolders = [
      ...new Set(folders.map((folder) => normalizeWorkspaceUri(folder, platform)).filter(Boolean))
    ].sort();
    if (normalizedFolders.length > 0) {
      const id = `folders:${normalizedFolders.join('\0')}`;
      const hash = hashScopeId(id);
      const firstLabel = basenameForUri(folders[0], platform) || 'workspace';
      const label =
        normalizedFolders.length > 1
          ? `${firstLabel} (+${normalizedFolders.length - 1})`
          : firstLabel;
      return {
        kind: 'workspace',
        id,
        hash,
        secretKey: `${WORKSPACE_SERVER_URL_SECRET_PREFIX}${hash}`,
        label
      };
    }
  }

  return {
    kind: 'global',
    id: 'global',
    hash: 'global',
    secretKey: GLOBAL_SERVER_URL_SECRET_KEY,
    label: 'global'
  };
}

/**
 * Resolve REMOTE_DIR strictly by scope:
 * - When a workspace/folder is open, read only workspace/folder settings and
 *   never inherit User/Global settings.
 * - When no workspace is open, read the User/Global setting.
 */
export function resolveScopedRemoteDir(input: ScopedRemoteDirInput): string {
  if (input.hasWorkspace) {
    if (input.workspaceValue !== undefined) {
      return input.workspaceValue;
    }
    if (input.workspaceFolderValue !== undefined) {
      return input.workspaceFolderValue;
    }
    return '';
  }
  return input.globalValue ?? '';
}

function hashScopeId(id: string): string {
  return createHash('sha256').update(id).digest('hex').slice(0, 16);
}

function basenameForUri(uri: WorkspaceUriLike, platform: NodeJS.Platform): string {
  const scheme = (uri.scheme ?? '').trim().toLowerCase();
  if (scheme === 'file' && uri.fsPath) {
    const trimmed =
      platform === 'win32'
        ? uri.fsPath.replace(/[\\/]+$/, '')
        : uri.fsPath.replace(/\/+$/, '');
    const base = platform === 'win32' ? path.win32.basename(trimmed) : path.posix.basename(trimmed);
    return base || trimmed;
  }
  const raw = (uri.raw ?? '').trim().replace(/\/+$/, '');
  const idx = raw.lastIndexOf('/');
  return idx >= 0 ? raw.slice(idx + 1) || raw : raw;
}
