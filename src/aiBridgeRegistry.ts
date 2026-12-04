import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { isInsideOrEqual } from './core/paths';

export const BRIDGE_DIR_ENV = 'KAGGLE_CONNECTOR_BRIDGE_DIR';
export const WORKSPACE_ENV = 'KAGGLE_CONNECTOR_WORKSPACE';

/**
 * Runtime discovery metadata for one VS Code window's local AI bridge.
 * Intentionally stores ONLY the localhost port and ephemeral bridge token —
 * never the Kaggle Jupyter Session URL / JWT.
 */
export interface BridgeDescriptor {
  version: 1;
  instanceId: string;
  pid: number;
  port: number;
  token: string;
  workspaceFolders: string[];
  remoteDir: string;
  appName?: string;
  extensionVersion?: string;
  updatedAt: number;
}

export type BridgeResolveResult =
  | { ok: true; bridge: BridgeDescriptor }
  | {
      ok: false;
      reason: 'none' | 'workspaceNotFound' | 'ambiguous';
      message: string;
      active: BridgeDescriptor[];
    };

export function getBridgeRegistryDir(overrideDir?: string): string {
  const explicit = overrideDir?.trim() || process.env[BRIDGE_DIR_ENV]?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  return path.join(os.homedir(), '.kaggle-connector', 'bridges');
}

export function descriptorFilePath(dir: string, instanceId: string): string {
  const safeId = instanceId.replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(dir, `${safeId}.json`);
}

export async function writeBridgeDescriptor(
  dir: string,
  descriptor: BridgeDescriptor
): Promise<string> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await fs.chmod(dir, 0o700).catch(() => undefined);
  }

  const targetPath = descriptorFilePath(dir, descriptor.instanceId);
  const tempPath = path.join(
    dir,
    `.tmp-${descriptor.instanceId}-${randomBytes(4).toString('hex')}.json`
  );
  const content = `${JSON.stringify(descriptor, null, 2)}\n`;
  await fs.writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    await fs.chmod(tempPath, 0o600).catch(() => undefined);
  }
  await fs.rename(tempPath, targetPath);
  return targetPath;
}

export async function removeBridgeDescriptor(dir: string, instanceId: string): Promise<void> {
  try {
    await fs.unlink(descriptorFilePath(dir, instanceId));
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code;
    if (code !== 'ENOENT') {
      throw error;
    }
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code;
    return code === 'EPERM';
  }
}

export async function listActiveBridges(
  dir: string,
  options: { pruneStale?: boolean; isPidAlive?: (pid: number) => boolean } = {}
): Promise<BridgeDescriptor[]> {
  const checkAlive = options.isPidAlive ?? isProcessAlive;
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code;
    if (code === 'ENOENT') {
      return [];
    }
    throw error;
  }

  const active: BridgeDescriptor[] = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.tmp-')) {
      continue;
    }
    const fullPath = path.join(dir, name);
    let parsed: unknown;
    try {
      const raw = await fs.readFile(fullPath, 'utf8');
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const descriptor = validateDescriptor(parsed);
    if (!descriptor) {
      continue;
    }
    if (!checkAlive(descriptor.pid)) {
      if (options.pruneStale) {
        await fs.unlink(fullPath).catch(() => undefined);
      }
      continue;
    }
    active.push(descriptor);
  }

  active.sort((a, b) => b.updatedAt - a.updatedAt);
  return active;
}

export async function resolveTargetBridge(options: {
  dir?: string;
  workspace?: string;
  cwd?: string;
  isPidAlive?: (pid: number) => boolean;
} = {}): Promise<BridgeResolveResult> {
  const dir = getBridgeRegistryDir(options.dir);
  const active = await listActiveBridges(dir, {
    pruneStale: true,
    isPidAlive: options.isPidAlive
  });

  if (active.length === 0) {
    return {
      ok: false,
      reason: 'none',
      active: [],
      message:
        '未检测到运行中的 VS Code Kaggle Connector AI 服务。请打开 VS Code、连接 Kaggle 会话，并在设置中启用 kaggleConnector.ai.enabled。'
    };
  }

  const explicitWorkspace = options.workspace?.trim() || process.env[WORKSPACE_ENV]?.trim();
  if (explicitWorkspace) {
    const matched = matchBestBridgeByPath(active, explicitWorkspace, true);
    if (matched) {
      return { ok: true, bridge: matched };
    }
    return {
      ok: false,
      reason: 'workspaceNotFound',
      active,
      message: `未找到匹配工作区 "${explicitWorkspace}" 的运行中 VS Code 实例。当前活跃实例：${summarizeBridges(active)}。`
    };
  }

  if (options.cwd) {
    const matched = matchBestBridgeByPath(active, options.cwd, false);
    if (matched) {
      return { ok: true, bridge: matched };
    }
  }

  if (active.length === 1) {
    return { ok: true, bridge: active[0] };
  }

  return {
    ok: false,
    reason: 'ambiguous',
    active,
    message: `检测到多个运行中的 VS Code Kaggle Connector 实例且当前目录未命中任何工作区，请通过 --workspace 或 ${WORKSPACE_ENV} 指定目标工作区。当前活跃实例：${summarizeBridges(active)}。`
  };
}

function matchBestBridgeByPath(
  bridges: readonly BridgeDescriptor[],
  targetPath: string,
  allowAncestorMatch: boolean
): BridgeDescriptor | undefined {
  const normalizedTarget = normalizeFsPath(targetPath);
  let bestBridge: BridgeDescriptor | undefined;
  let bestScore = -1;

  for (const bridge of bridges) {
    for (const folder of bridge.workspaceFolders) {
      const normalizedFolder = normalizeFsPath(folder);
      const insideFolder = isInsideOrEqual(normalizedFolder, normalizedTarget);
      const containsFolder =
        allowAncestorMatch && isInsideOrEqual(normalizedTarget, normalizedFolder);
      if (!insideFolder && !containsFolder) {
        continue;
      }
      const score =
        normalizedFolder === normalizedTarget
          ? 1_000_000 + normalizedFolder.length
          : insideFolder
            ? 100_000 + normalizedFolder.length
            : normalizedFolder.length;
      if (score > bestScore) {
        bestScore = score;
        bestBridge = bridge;
      }
    }
  }

  return bestBridge;
}

function normalizeFsPath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function summarizeBridges(bridges: readonly BridgeDescriptor[]): string {
  return bridges
    .map((bridge) => {
      const folders =
        bridge.workspaceFolders.length > 0 ? bridge.workspaceFolders.join(', ') : '<无工作区>';
      return `[${folders} | remoteDir=${bridge.remoteDir || '<未设置>'}]`;
    })
    .join('; ');
}

function validateDescriptor(value: unknown): BridgeDescriptor | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  if (
    obj.version !== 1 ||
    typeof obj.instanceId !== 'string' ||
    !obj.instanceId ||
    typeof obj.pid !== 'number' ||
    !Number.isInteger(obj.pid) ||
    typeof obj.port !== 'number' ||
    !Number.isInteger(obj.port) ||
    obj.port <= 0 ||
    obj.port > 65535 ||
    typeof obj.token !== 'string' ||
    !obj.token ||
    !Array.isArray(obj.workspaceFolders) ||
    typeof obj.remoteDir !== 'string' ||
    typeof obj.updatedAt !== 'number'
  ) {
    return undefined;
  }
  const workspaceFolders = obj.workspaceFolders.filter(
    (item): item is string => typeof item === 'string' && item.length > 0
  );
  return {
    version: 1,
    instanceId: obj.instanceId,
    pid: obj.pid,
    port: obj.port,
    token: obj.token,
    workspaceFolders,
    remoteDir: obj.remoteDir,
    appName: typeof obj.appName === 'string' ? obj.appName : undefined,
    extensionVersion:
      typeof obj.extensionVersion === 'string' ? obj.extensionVersion : undefined,
    updatedAt: obj.updatedAt
  };
}
