import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { parse, type ParseError } from 'jsonc-parser';
import { normalizeProxyValue } from './clientFactory';
import { DEFAULT_EXCLUDES, upgradeLegacyExcludes } from './exclude';
import {
  getFsErrorCode,
  pathExists,
  readDirRetry,
  readTextRetry,
  removeRetry,
  sameStatStamp,
  statBigIntRetry,
  toStatStamp,
  type StatStamp,
  withFsRetry,
  writeJsonAtomic,
  type FsRetryOptions
} from './fsOps';
import { DEFAULT_SIDEBAR_SELECTION, DEFAULT_STATUS_BAR_SELECTION } from './notebookMetrics';
import { resolveWorkspaceScope } from './workspaceScope';
import { normalizeRemotePath, normalizeServerUrl } from './url';
import { systemVault, provisionKey, type CredentialVault } from './credentials';
import { t } from './i18n';
import { isInsideOrEqual } from './paths';

export { normalizeProxyValue } from './clientFactory';

const PROJECT_ID_RE = /^(global|[0-9a-f]{16})$/;
const HEX_ID_RE = /^[0-9a-f]{16}$/;
const noUniqueMatchMessage = () => t('project.noUniqueMatch');

const selection = z.object({
  cpu: z.boolean(),
  ram: z.boolean(),
  gpu: z.boolean(),
  disk: z.boolean(),
  sessionDuration: z.boolean()
});
const baseSettingsShape = {
  remoteDir: z.string().transform(normalizeRemotePath).default(''),
  enabled: z.boolean().default(false),
  permissionMode: z.enum(['readOnly', 'readWrite', 'full']).default('readWrite'),
  allowOutsideRemoteDir: z.boolean().default(false),
  allowCodeExecution: z.boolean().default(false),
  maxReadBytes: z.number().int().min(16384).max(4194304).default(262144),
  pathMode: z.enum(['workspaceRelative', 'basename']).default('workspaceRelative'),
  exclude: z.array(z.string()).default([...DEFAULT_EXCLUDES]).transform(upgradeLegacyExcludes),
  maxFileSizeMB: z.number().min(0).default(100),
  concurrency: z.number().int().min(1).max(16).default(4),
  skipUnchanged: z.boolean().default(true),
  retryCount: z.number().int().min(0).max(5).default(2),
  conflictPolicy: z.enum(['ask', 'skipNewer', 'overwrite']).default('ask'),
  requestTimeoutMs: z.number().int().min(5000).default(120000),
  sessionProbeTimeoutMs: z.number().int().min(1000).default(5000),
  autoCdRemoteDir: z.boolean().default(true),
  workingDirSyncConsent: z.enum(['pending', 'allowed', 'denied']).optional(),
  statusMonitor: z
    .object({
      enabled: z.boolean().default(false),
      refreshIntervalSeconds: z.number().int().min(0),
      sidebar: selection,
      statusBar: selection
    })
    .default({
      enabled: false,
      refreshIntervalSeconds: 10,
      sidebar: DEFAULT_SIDEBAR_SELECTION,
      statusBar: DEFAULT_STATUS_BAR_SELECTION
    })
};
function createFullSettingsSchema() {
  return z.object({
    ...baseSettingsShape,
    keepAlive: z.boolean().default(true),
    keepAliveIntervalMinutes: z.number().int().min(1).max(30).default(10)
  });
}
export type ProjectSettings = z.output<ReturnType<typeof createFullSettingsSchema>>;
const rawSettingsSchema: z.ZodType<ProjectSettings, unknown> =
  process.env.KC_KEEP_ALIVE !== '0'
    ? createFullSettingsSchema()
    : (z.looseObject(baseSettingsShape) as unknown as z.ZodType<ProjectSettings, unknown>);
const settingsSchema = rawSettingsSchema.transform(settings => ({
  ...settings,
  workingDirSyncConsent: settings.workingDirSyncConsent ?? (settings.autoCdRemoteDir ? 'pending' as const : 'denied' as const)
}));
export const defaultSettings = () => settingsSchema.parse({});

const projectSchema = z.object({
  version: z.literal(1),
  id: z.string().regex(PROJECT_ID_RE),
  roots: z.array(z.string()),
  file: z.string().optional(),
  settings: settingsSchema,
  revision: z.string().uuid(),
  target: z.string().uuid(),
  paused: z.boolean(),
  session: z.string().optional(),
  sealed: z.string().optional(),
  sealedProxy: z.string().optional()
});
export type Project = z.output<typeof projectSchema>;
export type Identity = Pick<Project, 'id' | 'roots' | 'file'>;

const indexEntrySchema = z.object({
  id: z.string().regex(PROJECT_ID_RE),
  roots: z.array(z.string()),
  file: z.string().optional(),
  session: z.string().optional(),
  updatedAt: z.number()
});
const projectIndexSchema = z.object({
  version: z.literal(1),
  entries: z.record(z.string(), indexEntrySchema)
});
export type ProjectIndexEntry = z.output<typeof indexEntrySchema>;

export type ProjectConfigErrorKind = 'core' | 'corrupt' | 'incompatible' | 'missing' | 'ambiguous';

export class ProjectConfigError extends Error {
  constructor(
    readonly kind: ProjectConfigErrorKind,
    readonly file: string,
    readonly reason: string
  ) {
    super(reason);
    this.name = 'ProjectConfigError';
  }
}

export interface CorruptProject {
  id: string;
  file: string;
  reason: string;
  /** Verifiable workspace/session metadata from `index.json`, when available. */
  known?: {
    roots: string[];
    file?: string;
    session?: string;
  };
}

export interface ProjectScan {
  projects: Project[];
  corrupt: CorruptProject[];
  indexHealthy: boolean;
}

export interface ProjectUpdateChanges {
  settings?: Partial<ProjectSettings>;
  url?: string;
  proxy?: string;
  paused?: boolean;
  expected?: string;
}

interface ReadIndexResult {
  exists: boolean;
  healthy: boolean;
  entries: Record<string, ProjectIndexEntry>;
}

export function canonical(p: string): string {
  const absolute = path.resolve(p);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

export function identity(roots: string[], file?: string): Identity {
  const uri = (p: string) => ({ scheme: 'file', fsPath: p, raw: p });
  const folders = [...new Set(roots.map(canonical))].sort();
  const workspace = file ? canonical(file) : undefined;
  const scope = resolveWorkspaceScope({
    workspaceFile: workspace ? uri(workspace) : undefined,
    workspaceFolders: folders.map(uri)
  });
  return { id: scope.hash, roots: folders, file: workspace };
}

export function draftProject(info: Identity, initial: Partial<ProjectSettings> = {}): Project {
  return {
    ...info,
    version: 1,
    settings: settingsSchema.parse({
      ...initial,
      enabled: false,
      allowCodeExecution: false,
      allowOutsideRemoteDir: false,
      permissionMode: 'readWrite'
    }),
    revision: '',
    target: '',
    paused: false
  };
}

/**
 * Validate preconditions before authorizing MCP access for a project.
 * Does not require the remote Kaggle session to be online.
 */
export function getMcpEnableBlocker(project: Project): string | undefined {
  if (project.id === 'global' || project.roots.length === 0) {
    return t('project.openLocalFirst');
  }
  const hasSession = Boolean(project.session);
  const hasRemoteDir = Boolean(normalizeRemotePath(project.settings.remoteDir));
  if (!hasSession && !hasRemoteDir) {
    return t('project.setUrlAndDirFirst');
  }
  if (!hasSession) {
    return t('project.setUrlFirst');
  }
  if (!hasRemoteDir) {
    return t('project.setRemoteDirFirst');
  }
  return undefined;
}

export function fromWorkspacePath(file: string): Identity {
  if (!fs.existsSync(file)) throw new Error(t('project.pathNotExist'));
  if (fs.statSync(file).isDirectory()) return identity([file]);
  if (!file.toLowerCase().endsWith('.code-workspace'))
    throw new Error(t('project.selectDirOrWorkspace'));
  const errors: ParseError[] = [];
  const data = parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''), errors, {
    allowTrailingComma: true
  });
  if (errors.length || !Array.isArray(data?.folders) || !data.folders.length)
    throw new Error(t('project.cannotParseWorkspaceFolders'));
  const roots = data.folders.map((folder: { path?: string }) => {
    if (!folder?.path || typeof folder.path !== 'string')
      throw new Error(t('project.onlyLocalWorkspace'));
    const root = path.resolve(path.dirname(file), folder.path);
    if (!fs.statSync(root).isDirectory()) throw new Error(t('project.invalidWorkspaceDir'));
    return root;
  });
  return identity(roots, file);
}

export function binding(p: Identity): string {
  if (!p.roots.length || p.id === 'global') throw new Error(t('project.openLocalFirstPeriod'));
  return p.file ?? (p.roots.length === 1 ? p.roots[0] : 'id:' + p.id);
}

export function sessionKey(url: string): string {
  const u = new URL(normalizeServerUrl(url));
  const match = u.pathname.match(/^\/k\/([^/]+)(?:\/|$)/);
  // Kaggle rotates credentials inside the path. Ignore those credentials and query tokens.
  const server = u.hostname.endsWith('.jupyter-proxy.kaggle.net') ? 'kaggle' : u.origin;
  const key = match ? server + '/k/' + decodeURIComponent(match[1]) : u.origin + u.pathname;
  return createHash('sha256').update(key).digest('hex');
}

export function live(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return getFsErrorCode(e) !== 'ESRCH';
  }
}

export async function saveJson(
  file: string,
  data: unknown,
  options?: FsRetryOptions
): Promise<void> {
  await writeJsonAtomic(file, data, options);
}

export const projectHome = () =>
  path.resolve(process.env.KAGGLE_CONNECTOR_HOME || path.join(os.homedir(), '.kaggle-connector'));

// Each contender owns a unique file, so crash recovery never deletes a successor's lock.
// A zero ticket means the contender is still choosing its number (Lamport bakery).
export async function locked<T>(
  dir: string,
  action: () => Promise<T> | T,
  retryOptions: FsRetryOptions = {}
): Promise<T> {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const name = process.pid + '-' + randomUUID() + '.ticket';
  const file = path.join(dir, name);
  const tickets = async (): Promise<Array<[string, number]>> => {
    const list: Array<[string, number]> = [];
    const names = await readDirRetry(dir, retryOptions);
    for (const n of names) {
      if (!/^\d+-[\da-f-]+\.ticket$/.test(n) || n === name) continue;
      const f = path.join(dir, n);
      if (!live(Number(n.split('-')[0]))) {
        await removeRetry(f, retryOptions).catch(() => undefined);
        continue;
      }
      try {
        const parsed = Number(await readTextRetry(f, retryOptions));
        list.push([n, Number.isFinite(parsed) ? parsed : 0]);
      } catch (e) {
        if (getFsErrorCode(e) !== 'ENOENT') throw e;
      }
    }
    return list;
  };
  await writeJsonAtomic(file, 0, retryOptions);
  try {
    const mine = Math.max(0, ...(await tickets()).map(([, i]) => i)) + 1;
    await writeJsonAtomic(file, mine, retryOptions);
    const end = Date.now() + 65000;
    while ((await tickets()).some(([n, i]) => i < mine || (i === mine && n < name))) {
      if (Date.now() > end) throw new Error(t('project.lockBusy'));
      await delay(30);
    }
    return await action();
  } finally {
    await removeRetry(file, retryOptions).catch(() => undefined);
  }
}

export interface ReadProjectOptions {
  /** Reuse parsed data when `stat(bigint)` (`mtimeNs`/`ctimeNs`/`size`/`ino`) is unchanged. */
  useCache?: boolean;
}

export class Projects {
  private cache?: { id: string; sealed: string; url: Promise<string> };
  private proxyCache?: { id: string; sealedProxy: string; value: Promise<string> };
  private coreStatCache?: { stamp: StatStamp; id: string };
  private readonly projectStatCache = new Map<string, { stamp: StatStamp; project: Project }>();

  constructor(
    readonly home = projectHome(),
    private readonly vault: CredentialVault = systemVault,
    readonly fsOptions: FsRetryOptions = {}
  ) {}

  configPath(id: string): string {
    if (!PROJECT_ID_RE.test(id)) throw new Error(t('project.invalidId'));
    return path.join(this.home, 'workspaces', id, 'config.json');
  }

  coreConfigPath(): string {
    return path.join(this.home, 'config.json');
  }

  indexPath(): string {
    return path.join(this.home, 'index.json');
  }

  private async installation(useCache = false): Promise<string> {
    const file = this.coreConfigPath();
    let stamp: StatStamp;
    try {
      stamp = toStatStamp(await statBigIntRetry(file, this.fsOptions));
    } catch (error) {
      this.coreStatCache = undefined;
      if (getFsErrorCode(error) === 'ENOENT') {
        throw new ProjectConfigError('core', file, t('project.coreMissing'));
      }
      throw new ProjectConfigError('core', file, t('project.coreUnreadable'));
    }
    if (useCache && this.coreStatCache && sameStatStamp(this.coreStatCache.stamp, stamp)) {
      return this.coreStatCache.id;
    }
    let data: { version?: unknown; id?: unknown };
    try {
      data = JSON.parse(await readTextRetry(file, this.fsOptions));
    } catch (error) {
      this.coreStatCache = undefined;
      if (getFsErrorCode(error) === 'ENOENT') {
        throw new ProjectConfigError('core', file, t('project.coreMissing'));
      }
      throw new ProjectConfigError('core', file, t('project.coreUnreadable'));
    }
    if (data?.version !== 1 || typeof data.id !== 'string' || !/^[0-9a-f]{32}$/.test(data.id)) {
      this.coreStatCache = undefined;
      throw new ProjectConfigError('core', file, t('project.coreIncompatible'));
    }
    this.coreStatCache = { stamp, id: data.id };
    return data.id;
  }

  private async checkCoreIfPresent(): Promise<void> {
    if (await pathExists(this.coreConfigPath())) {
      await this.installation();
    } else if (await pathExists(path.join(this.home, 'workspaces'))) {
      throw new ProjectConfigError('core', this.coreConfigPath(), t('project.coreMissing'));
    }
  }

  async read(id: string, options: ReadProjectOptions = {}): Promise<Project> {
    const useCache = Boolean(options.useCache);
    const file = this.configPath(id);
    let stamp: StatStamp;
    try {
      stamp = toStatStamp(await statBigIntRetry(file, this.fsOptions));
    } catch (error) {
      this.projectStatCache.delete(id);
      if (getFsErrorCode(error) === 'ENOENT') {
        throw new ProjectConfigError('missing', file, t('project.notInitialized'));
      }
      throw new ProjectConfigError('corrupt', file, t('project.configUnreadable'));
    }
    await this.installation(useCache);
    const cached = this.projectStatCache.get(id);
    if (useCache && cached && sameStatStamp(cached.stamp, stamp)) {
      return structuredClone(cached.project);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(await readTextRetry(file, this.fsOptions));
    } catch {
      this.projectStatCache.delete(id);
      throw new ProjectConfigError('corrupt', file, t('project.configUnreadable'));
    }
    const parsed = projectSchema.safeParse(raw);
    if (!parsed.success) {
      this.projectStatCache.delete(id);
      throw new ProjectConfigError('incompatible', file, t('project.configIncompatible'));
    }
    const p = parsed.data;
    if (
      p.id !== id ||
      identity(p.roots, p.file).id !== id ||
      Boolean(p.session) !== Boolean(p.sealed)
    ) {
      this.projectStatCache.delete(id);
      throw new ProjectConfigError('corrupt', file, t('project.identityMismatch'));
    }
    this.projectStatCache.set(id, { stamp, project: structuredClone(p) });
    return p;
  }

  async readIfExists(id: string): Promise<Project | undefined> {
    const file = this.configPath(id);
    if (!(await pathExists(file))) {
      await this.checkCoreIfPresent();
      return undefined;
    }
    return this.read(id);
  }

  private async readIndex(): Promise<ReadIndexResult> {
    const file = this.indexPath();
    if (!(await pathExists(file))) {
      return { exists: false, healthy: true, entries: {} };
    }
    try {
      const parsed = projectIndexSchema.safeParse(
        JSON.parse(await readTextRetry(file, this.fsOptions))
      );
      if (!parsed.success) {
        return { exists: true, healthy: false, entries: {} };
      }
      return { exists: true, healthy: true, entries: parsed.data.entries };
    } catch {
      return { exists: true, healthy: false, entries: {} };
    }
  }

  private verifiableKnown(id: string, index: ReadIndexResult): CorruptProject['known'] {
    if (!index.healthy) {
      return undefined;
    }
    const entry = index.entries[id];
    if (!entry || entry.id !== id) {
      return undefined;
    }
    if (identity(entry.roots, entry.file).id !== id) {
      return undefined;
    }
    return {
      roots: entry.roots,
      file: entry.file,
      session: entry.session
    };
  }

  async scan(): Promise<ProjectScan> {
    await this.checkCoreIfPresent();
    const dir = path.join(this.home, 'workspaces');
    const index = await this.readIndex();
    if (!(await pathExists(dir))) {
      return { projects: [], corrupt: [], indexHealthy: index.healthy };
    }
    const projects: Project[] = [];
    const corrupt: CorruptProject[] = [];
    const names = await readDirRetry(dir, this.fsOptions);
    for (const id of names) {
      if (!PROJECT_ID_RE.test(id)) continue;
      const file = this.configPath(id);
      if (!(await pathExists(file))) continue;
      try {
        projects.push(await this.read(id));
      } catch (error) {
        if (error instanceof ProjectConfigError && error.kind === 'core') {
          throw error;
        }
        corrupt.push({
          id,
          file,
          reason:
            error instanceof ProjectConfigError
              ? error.reason
              : error instanceof Error
                ? error.message
                : String(error),
          known: this.verifiableKnown(id, index)
        });
      }
    }
    return { projects, corrupt, indexHealthy: index.healthy };
  }

  async all(): Promise<Project[]> {
    return (await this.scan()).projects;
  }

  /**
   * Ensure `index.json` contains a record for an already-existing healthy
   * project (backfills legacy 0.7.2 workspaces on first use).
   */
  async ensureIndexEntry(id: string): Promise<void> {
    if (!PROJECT_ID_RE.test(id) || !(await pathExists(this.configPath(id)))) {
      return;
    }
    const index = await this.readIndex();
    if (index.healthy && index.entries[id]?.id === id) {
      return;
    }
    await this.transaction(async () => {
      await this.reconcileIndex();
    });
  }

  async reconcileIndex(): Promise<ProjectScan> {
    const scan = await this.scan();
    const index = await this.readIndex();
    const nextEntries: Record<string, ProjectIndexEntry> = {};
    const now = Date.now();

    for (const p of scan.projects) {
      const prev = index.entries[p.id];
      const unchanged =
        prev &&
        prev.id === p.id &&
        prev.file === p.file &&
        prev.session === p.session &&
        JSON.stringify(prev.roots) === JSON.stringify(p.roots);
      nextEntries[p.id] = {
        id: p.id,
        roots: p.roots,
        file: p.file,
        session: p.session,
        updatedAt: unchanged ? prev.updatedAt : now
      };
    }

    // Preserve verifiable records only for corrupt projects whose config.json
    // still exists; deleted config files automatically drop their occupancy.
    for (const c of scan.corrupt) {
      if (c.known && index.entries[c.id]) {
        nextEntries[c.id] = index.entries[c.id];
      }
    }

    const canRebuild = index.healthy || scan.corrupt.length === 0;
    const changed = JSON.stringify(index.entries) !== JSON.stringify(nextEntries);
    const shouldWrite =
      canRebuild &&
      (!index.healthy ||
        changed ||
        (!index.exists && Object.keys(nextEntries).length > 0));
    if (shouldWrite) {
      await writeJsonAtomic(this.indexPath(), { version: 1, entries: nextEntries }, this.fsOptions);
    }

    return {
      ...scan,
      indexHealthy: index.healthy || scan.corrupt.length === 0
    };
  }

  async resolve(explicit?: string, cwd = process.cwd()): Promise<Project> {
    const requested = explicit ?? process.env.KAGGLE_CONNECTOR_WORKSPACE;
    if (requested !== undefined && !requested.trim()) {
      throw new Error(t('project.workspaceArgEmpty'));
    }

    if (requested) {
      const current = canonical(requested);
      let targetId: string | undefined;
      if (requested.startsWith('id:')) {
        const rawId = requested.slice(3);
        if (HEX_ID_RE.test(rawId)) {
          targetId = rawId;
        }
      } else if (requested.toLowerCase().endsWith('.code-workspace')) {
        targetId = identity([], requested).id;
      } else {
        targetId = identity([requested]).id;
      }

      if (!targetId) {
        throw new Error(noUniqueMatchMessage());
      }
      const p = await this.readIfExists(targetId);
      if (
        !p ||
        p.id === 'global' ||
        !p.roots.length ||
        (binding(p) !== current && binding(p) !== requested)
      ) {
        throw new Error(noUniqueMatchMessage());
      }
      await this.verifyResolvedProject(p);
      return p;
    }

    const current = canonical(cwd);
    const scan = await this.scan();
    const unknownCorrupt = scan.corrupt.filter((c) => !c.known);
    const exactId = identity([current]).id;
    const exactUnknown = unknownCorrupt.find((c) => c.id === exactId);
    if (exactUnknown) {
      throw new ProjectConfigError(
        'corrupt',
        exactUnknown.file,
        t('project.corruptExact', { reason: exactUnknown.reason, file: exactUnknown.file })
      );
    }

    type Candidate = { score: number; project?: Project; corrupt?: CorruptProject };
    const candidates: Candidate[] = [];
    for (const p of scan.projects) {
      if (p.id === 'global' || !p.roots.length) continue;
      const score = Math.max(
        -1,
        ...p.roots.filter((r) => isInsideOrEqual(r, current)).map((r) => r.length)
      );
      if (score >= 0) {
        candidates.push({ score, project: p });
      }
    }
    for (const c of scan.corrupt) {
      if (c.id === 'global' || !c.known?.roots.length) continue;
      const score = Math.max(
        -1,
        ...c.known.roots.filter((r) => isInsideOrEqual(r, current)).map((r) => r.length)
      );
      if (score >= 0) {
        candidates.push({ score, corrupt: c });
      }
    }
    candidates.sort((a, b) => b.score - a.score);

    const top = candidates[0];
    if (top?.corrupt) {
      throw new ProjectConfigError(
        'corrupt',
        top.corrupt.file,
        t('project.corruptTop', { reason: top.corrupt.reason, file: top.corrupt.file })
      );
    }
    if (unknownCorrupt.length > 0) {
      throw new ProjectConfigError(
        'ambiguous',
        unknownCorrupt[0].file,
        t('project.corruptUnknown', { files: unknownCorrupt.map((c) => c.file).join(', ') })
      );
    }
    if (!top || !top.project) {
      throw new Error(noUniqueMatchMessage());
    }
    if (candidates[1] && candidates[1].score === top.score) {
      if (candidates[1].corrupt) {
        throw new ProjectConfigError(
          'ambiguous',
          candidates[1].corrupt.file,
          t('project.corruptAmbiguous', { file: candidates[1].corrupt.file })
        );
      }
      throw new Error(noUniqueMatchMessage());
    }
    await this.verifyResolvedProject(top.project);
    return top.project;
  }

  private async verifyResolvedProject(p: Project): Promise<void> {
    const rootsExist = await Promise.all(p.roots.map((r) => pathExists(r)));
    if (rootsExist.some((ok) => !ok) || (p.file && !(await pathExists(p.file)))) {
      throw new Error(t('project.boundWorkspaceMissing'));
    }
    if (p.file && JSON.stringify(fromWorkspacePath(p.file).roots) !== JSON.stringify(p.roots)) {
      throw new Error(t('project.workspaceRootsChanged'));
    }
    const home = await withFsRetry(() => fsp.realpath(this.home), this.fsOptions);
    for (const r of p.roots) {
      const realRoot = await withFsRetry(() => fsp.realpath(r), this.fsOptions);
      if (isInsideOrEqual(realRoot, home) || isInsideOrEqual(home, realRoot)) {
        throw new Error(t('project.overlapCoreHome'));
      }
    }
  }

  async url(p: Project): Promise<string> {
    const sealed = p.sealed;
    if (!sealed) return '';
    if (this.cache?.id === p.id && this.cache.sealed === sealed) return this.cache.url;
    const keyId = await this.installation();
    const url = this.vault.open(keyId + '/' + p.id, sealed).then((value) => {
      if (sessionKey(value) !== p.session) throw new Error(t('project.sessionMismatch'));
      return value;
    });
    this.cache = { id: p.id, sealed, url };
    try {
      return await url;
    } catch (e) {
      this.cache = undefined;
      throw e;
    }
  }

  async proxy(p: Project): Promise<string> {
    const sealedProxy = p.sealedProxy;
    if (!sealedProxy) return '';
    if (this.proxyCache?.id === p.id && this.proxyCache.sealedProxy === sealedProxy) {
      return this.proxyCache.value;
    }
    const keyId = await this.installation();
    const value = this.vault
      .open(keyId + '/' + p.id + ':proxy', sealedProxy)
      .then((raw) => normalizeProxyValue(raw));
    this.proxyCache = { id: p.id, sealedProxy, value };
    try {
      return await value;
    } catch (e) {
      this.proxyCache = undefined;
      throw e;
    }
  }

  async init(
    info: Identity,
    initial: Partial<ProjectSettings> = {},
    url?: string,
    proxy?: string
  ): Promise<Project> {
    return this.transaction(async () => {
      if (await pathExists(this.configPath(info.id))) {
        const p = await this.read(info.id);
        if (JSON.stringify(p.roots) !== JSON.stringify(info.roots)) {
          p.roots = info.roots;
          p.settings.enabled = false;
          p.target = randomUUID();
          const saved = await this.commit(p);
          await this.reconcileIndex();
          return saved;
        }
        return p;
      }
      const p: Project = {
        ...draftProject(info, initial),
        target: randomUUID()
      };
      if (url) await this.bind(p, url);
      if (proxy !== undefined) await this.bindProxy(p, proxy);
      const saved = await this.commit(p);
      await this.reconcileIndex();
      return saved;
    });
  }

  async update(id: string, changes: ProjectUpdateChanges): Promise<Project> {
    return this.transaction(async () => {
      const p = await this.read(id);
      if (changes.expected !== undefined && p.revision !== changes.expected) {
        throw new Error(t('project.updatedElsewhere'));
      }
      const prev = p.session;
      const dir = p.settings.remoteDir;
      let mutated = false;
      if (changes.url !== undefined) {
        if (await this.bind(p, changes.url)) {
          mutated = true;
        }
      }
      if (changes.proxy !== undefined) {
        if (await this.bindProxy(p, changes.proxy)) {
          mutated = true;
        }
      }
      if (changes.settings !== undefined) {
        const nextSettings = settingsSchema.parse({ ...p.settings, ...changes.settings });
        if (JSON.stringify(nextSettings) !== JSON.stringify(p.settings)) {
          p.settings = nextSettings;
          mutated = true;
        }
      }
      if (changes.paused !== undefined && p.paused !== changes.paused) {
        p.paused = changes.paused;
        mutated = true;
      }
      if (prev !== p.session || dir !== p.settings.remoteDir) {
        p.target = randomUUID();
        // New destinations require a deliberate grant after the change.
        p.settings.enabled = false;
        mutated = true;
      }
      if (p.settings.enabled && (!p.settings.remoteDir || !p.session || p.id === 'global')) {
        throw new Error(t('project.enableMcpRequiresTarget'));
      }
      if (!mutated) {
        await this.reconcileIndex();
        return p;
      }
      const saved = await this.commit(p);
      await this.reconcileIndex();
      return saved;
    });
  }

  /**
   * Atomically materialize an uninitialized workspace and apply initial changes.
   * Rejects if the workspace was already created externally in the meantime.
   */
  async ensureAndUpdate(
    info: Identity,
    initial: Partial<ProjectSettings>,
    changes: Omit<ProjectUpdateChanges, 'expected'>
  ): Promise<Project> {
    return this.transaction(async () => {
      if (await pathExists(this.configPath(info.id))) {
        throw new Error(t('project.initializedElsewhere'));
      }
      const p: Project = {
        ...draftProject(info, initial),
        target: randomUUID()
      };
      if (changes.url !== undefined) {
        await this.bind(p, changes.url);
      }
      if (changes.proxy !== undefined) {
        await this.bindProxy(p, changes.proxy);
      }
      if (changes.settings !== undefined) {
        p.settings = settingsSchema.parse({ ...p.settings, ...changes.settings });
      }
      if (changes.paused !== undefined) {
        p.paused = changes.paused;
      }
      if (p.settings.enabled && (!p.settings.remoteDir || !p.session || p.id === 'global')) {
        throw new Error(t('project.enableMcpRequiresTarget'));
      }
      const saved = await this.commit(p);
      await this.reconcileIndex();
      return saved;
    });
  }

  private async transaction<T>(fn: () => Promise<T>): Promise<T> {
    return locked(
      path.join(this.home, 'runtime', 'settings-lock'),
      async () => {
        const config = this.coreConfigPath();
        if (!(await pathExists(config))) {
          if (await pathExists(path.join(this.home, 'workspaces'))) {
            throw new ProjectConfigError('core', config, t('project.coreMissing'));
          }
          const id = randomBytes(16).toString('hex');
          await writeJsonAtomic(config, { version: 1, id }, this.fsOptions);
        }
        await this.installation();
        return fn();
      },
      this.fsOptions
    );
  }

  private async ensureVaultKeyReady(key: string): Promise<void> {
    const marker = path.join(this.home, 'key-ready');
    if (this.vault === systemVault && process.platform !== 'win32' && !(await pathExists(marker))) {
      await provisionKey(key);
      await writeJsonAtomic(marker, true, this.fsOptions);
    }
  }

  private async bind(p: Project, raw: string): Promise<boolean> {
    if (!raw) {
      if (!p.session && !p.sealed && !p.paused) {
        return false;
      }
      delete p.session;
      delete p.sealed;
      p.paused = false;
      this.cache = undefined;
      return true;
    }
    const url = normalizeServerUrl(raw);
    const session = sessionKey(url);
    if (p.sealed && (await this.url(p).catch(() => '')) === url) {
      if (p.paused) {
        p.paused = false;
        return true;
      }
      return false;
    }
    const key = await this.installation();
    await this.ensureVaultKeyReady(key);
    const id = key + '/' + p.id;
    const sealed = await this.vault.seal(id, url);
    if ((await this.vault.open(id, sealed)) !== url) throw new Error(t('project.vaultVerifyFailed'));
    this.cache = { id: p.id, sealed, url: Promise.resolve(url) };
    p.session = session;
    p.sealed = sealed;
    p.paused = false;
    return true;
  }

  private async bindProxy(p: Project, raw: string): Promise<boolean> {
    const normalized = normalizeProxyValue(raw);
    if (!normalized) {
      if (!p.sealedProxy) {
        return false;
      }
      delete p.sealedProxy;
      this.proxyCache = undefined;
      return true;
    }
    if (p.sealedProxy && (await this.proxy(p).catch(() => '')) === normalized) {
      return false;
    }
    const key = await this.installation();
    await this.ensureVaultKeyReady(key);
    const scopeId = key + '/' + p.id + ':proxy';
    const sealed = await this.vault.seal(scopeId, normalized);
    if ((await this.vault.open(scopeId, sealed)) !== normalized) {
      throw new Error(t('project.vaultVerifyFailed'));
    }
    this.proxyCache = { id: p.id, sealedProxy: sealed, value: Promise.resolve(normalized) };
    p.sealedProxy = sealed;
    return true;
  }

  private async commit(p: Project): Promise<Project> {
    p.revision = randomUUID();
    await writeJsonAtomic(this.configPath(p.id), p, this.fsOptions);
    this.projectStatCache.delete(p.id);
    return p;
  }
}
