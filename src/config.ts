import {
  Projects,
  type Identity,
  type Project,
  type ProjectConfigErrorKind,
  type ProjectSettings,
  type ProjectUpdateChanges
} from './core/projects';
import * as vscode from 'vscode';
import { KaggleError } from './core/errors';
import { DEFAULT_EXCLUDES } from './core/exclude';
import {
  normalizeLanguageSetting,
  resolveLocale,
  t,
  type LanguageSetting,
  type SupportedLocale
} from './core/i18n';
import {
  DEFAULT_REFRESH_INTERVAL_SECONDS,
  DEFAULT_SIDEBAR_SELECTION,
  DEFAULT_STATUS_BAR_SELECTION,
  normalizeRefreshIntervalSeconds,
  type MetricKey,
  type StatusMonitorConfig
} from './core/notebookMetrics';
import type { PathMode } from './core/paths';
import type { ConflictPolicy } from './core/uploadPolicy';
import { normalizeRemotePath } from './core/url';
import { normalizeWorkspaceLocation, type WorkspaceLocation } from './core/workspaceLocation';
import {
  resolveScopedRemoteDir,
  resolveWorkspaceScope,
  type WorkspaceScope,
  type WorkspaceUriLike
} from './core/workspaceScope';

function toWorkspaceUriLike(uri: vscode.Uri): WorkspaceUriLike {
  return {
    scheme: uri.scheme,
    fsPath: uri.scheme === 'file' ? uri.fsPath : undefined,
    raw: uri.toString()
  };
}

export function getCurrentWorkspaceScope(): WorkspaceScope {
  const workspaceFile = vscode.workspace.workspaceFile
    ? toWorkspaceUriLike(vscode.workspace.workspaceFile)
    : undefined;
  const workspaceFolders = vscode.workspace.workspaceFolders?.map((folder) =>
    toWorkspaceUriLike(folder.uri)
  );
  return resolveWorkspaceScope({ workspaceFile, workspaceFolders });
}

export function hasOpenWorkspace(): boolean {
  return getCurrentWorkspaceScope().kind === 'workspace';
}

function configuration(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('kaggleConnector');
}

export function getRemoteDir(): string {
  if (active) return active.settings.remoteDir;
  const cfg = configuration();
  const inspected = cfg.inspect<string>('remoteDir');
  const hasWorkspace = hasOpenWorkspace();
  const folders = vscode.workspace.workspaceFolders;
  let workspaceFolderValue: string | undefined;
  if (hasWorkspace && inspected?.workspaceValue === undefined && folders?.length === 1) {
    workspaceFolderValue = vscode.workspace
      .getConfiguration('kaggleConnector', folders[0].uri)
      .inspect<string>('remoteDir')?.workspaceFolderValue;
  }
  return normalizeRemotePath(
    resolveScopedRemoteDir({
      hasWorkspace,
      workspaceValue: inspected?.workspaceValue,
      workspaceFolderValue,
      globalValue: inspected?.globalValue
    })
  );
}

export function getPathMode(): PathMode {
  if (active) return active.settings.pathMode;
  return configuration().get<string>('pathMode', 'workspaceRelative') === 'basename'
    ? 'basename'
    : 'workspaceRelative';
}

export function getExclude(): string[] {
  if (active) return active.settings.exclude;
  const value = configuration().get<unknown>('exclude', DEFAULT_EXCLUDES);
  if (!Array.isArray(value)) {
    return [...DEFAULT_EXCLUDES];
  }
  return value.filter((entry): entry is string => typeof entry === 'string');
}

export function getMaxFileSizeMB(): number {
  if (active) return active.settings.maxFileSizeMB;
  const value = configuration().get<number>('maxFileSizeMB', 100);
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 100;
}

export function getConcurrency(): number {
  if (active) return active.settings.concurrency;
  const value = configuration().get<number>('concurrency', 4);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 4;
  }
  return Math.min(16, Math.max(1, Math.floor(value)));
}

export function getTimeoutMs(): number {
  if (active) return active.settings.requestTimeoutMs;
  const value = configuration().get<number>('requestTimeoutMs', 120000);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 120000;
  }
  return Math.max(5000, Math.floor(value));
}

export function getProbeTimeoutMs(): number {
  if (active) return active.settings.sessionProbeTimeoutMs;
  const value = configuration().get<number>('sessionProbeTimeoutMs', 5000);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 5000;
  }
  return Math.max(1000, Math.floor(value));
}

export function getRemoteUploadDebounceMs(): number {
  const value = configuration().get<number>('remoteUploadDebounceMs', 5000);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 5000;
  }
  return Math.max(0, Math.floor(value));
}

export function getRemoteUploadMaxDelayMs(): number {
  const value = configuration().get<number>('remoteUploadMaxDelayMs', 120000);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 120000;
  }
  return Math.max(1000, Math.floor(value));
}

export function getProxySetting(): string {
  return configuration().get<string>('proxy', '') ?? '';
}

export function getSkipUnchanged(): boolean {
  if (active) return active.settings.skipUnchanged;
  const value = configuration().get<boolean>('skipUnchanged', true);
  return typeof value === 'boolean' ? value : true;
}

export function getConflictPolicy(): ConflictPolicy {
  if (active) return active.settings.conflictPolicy;
  const value = configuration().get<string>('conflictPolicy', 'ask');
  return value === 'overwrite' || value === 'skipNewer' ? value : 'ask';
}

export function getRetryCount(): number {
  if (active) return active.settings.retryCount;
  const value = configuration().get<number>('retryCount', 2);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 2;
  }
  return Math.min(5, Math.max(0, Math.floor(value)));
}

export function getKeepAliveEnabled(): boolean {
  if (active) return active.settings.keepAlive;
  const value = configuration().get<boolean>('keepAlive', true);
  return typeof value === 'boolean' ? value : true;
}

export function getKeepAliveIntervalMinutes(): number {
  if (active) return active.settings.keepAliveIntervalMinutes;
  const value = configuration().get<number>('keepAliveIntervalMinutes', 10);
  return clampKeepAliveIntervalMinutes(value);
}

export function clampKeepAliveIntervalMinutes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 10;
  }
  return Math.min(30, Math.max(1, Math.floor(value)));
}

export function getAutoCdRemoteDir(): boolean {
  return active?.settings.workingDirSyncConsent === 'allowed';
}

export function getWorkspaceLocation(): WorkspaceLocation {
  return normalizeWorkspaceLocation(configuration().get<string>('workspaceLocation', 'sidebar'));
}

export function getLanguageSetting(): LanguageSetting {
  return normalizeLanguageSetting(configuration().get<string>('language', 'auto'));
}

export function resolveActiveLocale(): SupportedLocale {
  return resolveLocale(getLanguageSetting(), vscode.env.language);
}

export async function setLanguageSetting(value: LanguageSetting): Promise<void> {
  const normalized = normalizeLanguageSetting(value);
  const config = configuration();
  const inspected = config.inspect<string>('language');
  await config.update('language', normalized, vscode.ConfigurationTarget.Global);
  if (inspected?.workspaceValue !== undefined) {
    await config.update('language', normalized, vscode.ConfigurationTarget.Workspace);
  }
}

export function getStatusMonitorConfig(): StatusMonitorConfig {
  if (active) return active.settings.statusMonitor;
  const cfg = configuration();
  const readBool = (key: string, fallback: boolean): boolean => {
    const value = cfg.get<boolean>(key, fallback);
    return typeof value === 'boolean' ? value : fallback;
  };
  return {
    enabled: false,
    refreshIntervalSeconds: normalizeRefreshIntervalSeconds(
      cfg.get<number>('statusMonitor.refreshIntervalSeconds', DEFAULT_REFRESH_INTERVAL_SECONDS)
    ),
    sidebar: {
      cpu: readBool('statusMonitor.sidebar.showCpu', DEFAULT_SIDEBAR_SELECTION.cpu),
      ram: readBool('statusMonitor.sidebar.showRam', DEFAULT_SIDEBAR_SELECTION.ram),
      gpu: readBool('statusMonitor.sidebar.showGpu', DEFAULT_SIDEBAR_SELECTION.gpu),
      disk: readBool('statusMonitor.sidebar.showDisk', DEFAULT_SIDEBAR_SELECTION.disk),
      sessionDuration: readBool(
        'statusMonitor.sidebar.showSessionDuration',
        DEFAULT_SIDEBAR_SELECTION.sessionDuration
      )
    },
    statusBar: {
      cpu: readBool('statusMonitor.statusBar.showCpu', DEFAULT_STATUS_BAR_SELECTION.cpu),
      ram: readBool('statusMonitor.statusBar.showRam', DEFAULT_STATUS_BAR_SELECTION.ram),
      gpu: readBool('statusMonitor.statusBar.showGpu', DEFAULT_STATUS_BAR_SELECTION.gpu),
      disk: readBool('statusMonitor.statusBar.showDisk', DEFAULT_STATUS_BAR_SELECTION.disk),
      sessionDuration: readBool(
        'statusMonitor.statusBar.showSessionDuration',
        DEFAULT_STATUS_BAR_SELECTION.sessionDuration
      )
    }
  };
}

export async function setStatusMonitorRefreshIntervalSeconds(seconds: number | null): Promise<void> {
  await changeSettings({
    statusMonitor: {
      ...getStatusMonitorConfig(),
      enabled: seconds !== null,
      ...(seconds === null ? {} : { refreshIntervalSeconds: normalizeRefreshIntervalSeconds(seconds) })
    }
  });
}

export async function setStatusMonitorMetricVisible(
  region: 'sidebar' | 'statusBar',
  metric: MetricKey,
  visible: boolean
): Promise<void> {
  const statusMonitor = getStatusMonitorConfig();
  await changeSettings({
    statusMonitor: { ...statusMonitor, [region]: { ...statusMonitor[region], [metric]: visible } }
  });
}

export async function setRemoteDir(value: string): Promise<void> {
  const normalized = normalizeRemotePath(value);
  if (!normalized) {
    throw new KaggleError('badRequest', t('cwd.empty'), {
      hint: t('config.remoteDirEmptyHint')
    });
  }
  await changeSettings({ remoteDir: normalized });
}

export async function setPathMode(value: PathMode): Promise<void> {
  await changeSettings({ pathMode: value });
}

export async function setWorkspaceLocation(value: WorkspaceLocation): Promise<void> {
  const normalized = normalizeWorkspaceLocation(value);
  const config = configuration();
  const inspected = config.inspect<string>('workspaceLocation');
  await config.update('workspaceLocation', normalized, vscode.ConfigurationTarget.Global);
  if (inspected?.workspaceValue !== undefined) {
    await config.update('workspaceLocation', normalized, vscode.ConfigurationTarget.Workspace);
  }
}

export function hasLegacyWorkspaceConfig(): boolean {
  const cfg = configuration();
  const inspected = cfg.inspect<string>('remoteDir');
  const hasWorkspace = hasOpenWorkspace();
  const folders = vscode.workspace.workspaceFolders;
  let workspaceFolderValue: string | undefined;
  if (hasWorkspace && inspected?.workspaceValue === undefined && folders?.length === 1) {
    workspaceFolderValue = vscode.workspace
      .getConfiguration('kaggleConnector', folders[0].uri)
      .inspect<string>('remoteDir')?.workspaceFolderValue;
  }
  try {
    return Boolean(
      normalizeRemotePath(
        resolveScopedRemoteDir({
          hasWorkspace,
          workspaceValue: inspected?.workspaceValue,
          workspaceFolderValue,
          globalValue: inspected?.globalValue
        })
      )
    );
  } catch {
    return false;
  }
}

export interface ProjectLoadError {
  file?: string;
  reason: string;
  message: string;
  kind: ProjectConfigErrorKind | 'unknown';
}

export type ProjectState =
  | { kind: 'loading' }
  | { kind: 'uninitialized'; project: Project }
  | { kind: 'ready'; project: Project }
  | { kind: 'error'; error: ProjectLoadError };

export const projects = new Projects();
let projectState: ProjectState = { kind: 'loading' };
let active: Project | undefined;
const changed = new vscode.EventEmitter<{
  previous: Project;
  current: Project;
  external: boolean;
}>();
const stateChanged = new vscode.EventEmitter<{
  previous: ProjectState;
  current: ProjectState;
  external: boolean;
}>();
export const onProjectChange = changed.event;
export const onProjectStateChange = stateChanged.event;

export function getProjectState(): ProjectState {
  return projectState;
}

export function isProjectPersisted(): boolean {
  return projectState.kind === 'ready';
}

export function getProjectError(): ProjectLoadError | undefined {
  return projectState.kind === 'error' ? projectState.error : undefined;
}

export function setProjectState(next: ProjectState, external = false): void {
  const previousState = projectState;
  const previousActive = active;
  projectState = next;
  active = next.kind === 'ready' || next.kind === 'uninitialized' ? next.project : undefined;

  if (
    previousState.kind === 'ready' &&
    next.kind === 'ready' &&
    previousActive &&
    previousActive.id === next.project.id &&
    previousActive.revision !== next.project.revision
  ) {
    changed.fire({ previous: previousActive, current: next.project, external });
    return;
  }

  const sameError =
    previousState.kind === 'error' &&
    next.kind === 'error' &&
    previousState.error.message === next.error.message &&
    previousState.error.file === next.error.file;
  const sameUninitialized =
    previousState.kind === 'uninitialized' &&
    next.kind === 'uninitialized' &&
    previousState.project.id === next.project.id;
  if (
    previousState.kind !== next.kind ||
    (!sameError && !sameUninitialized && previousActive?.id !== active?.id) ||
    (next.kind === 'ready' && previousActive?.revision !== next.project.revision)
  ) {
    stateChanged.fire({ previous: previousState, current: next, external });
  }
}

export function setActiveProject(p: Project | undefined, external = false): void {
  if (!p) {
    setProjectState({ kind: 'loading' }, external);
    return;
  }
  setProjectState({ kind: 'ready', project: p }, external);
}

export function currentProject(): Project {
  if (projectState.kind === 'error') {
    throw new Error(projectState.error.message);
  }
  if (!active || active.id !== getCurrentWorkspaceScope().hash) {
    throw new Error(t('config.workspaceSwitching'));
  }
  return active;
}

export function currentProjectOrUndefined(): Project | undefined {
  if (!active || active.id !== getCurrentWorkspaceScope().hash) {
    return undefined;
  }
  return active;
}

let onExternalInitDetected: (() => void) | undefined;
export function registerExternalInitHook(hook: () => void): void {
  onExternalInitDetected = hook;
}

export async function updateProject(changes: ProjectUpdateChanges): Promise<Project> {
  const state = projectState;
  if (state.kind === 'error') {
    throw new Error(state.error.message);
  }
  if (state.kind === 'loading' || !active || active.id !== getCurrentWorkspaceScope().hash) {
    throw new Error(t('config.workspaceSwitching'));
  }
  if (state.kind === 'uninitialized') {
    const info: Identity = {
      id: state.project.id,
      roots: state.project.roots,
      file: state.project.file
    };
    const { expected: _ignored, ...rest } = changes;
    try {
      const saved = await projects.ensureAndUpdate(info, state.project.settings, {
        proxy: getProxySetting(),
        ...rest
      });
      if (getCurrentWorkspaceScope().hash === saved.id) {
        setProjectState({ kind: 'ready', project: saved }, false);
      }
      return saved;
    } catch (error) {
      if (
        String(error).includes(t('project.initializedElsewhere')) ||
        String(error).includes('已被其他程序初始化')
      ) {
        onExternalInitDetected?.();
      }
      throw error;
    }
  }
  const before = state.project;
  const saved = await projects.update(before.id, { expected: before.revision, ...changes });
  if (active?.id === saved.id && saved.revision !== before.revision) {
    setProjectState({ kind: 'ready', project: saved }, false);
  }
  return saved;
}

export async function changeSettings(settings: Partial<ProjectSettings>): Promise<Project> {
  return updateProject({ settings });
}
export async function setKeepAliveEnabled(keepAlive: boolean) {
  await changeSettings({ keepAlive });
}
export async function setKeepAliveIntervalMinutes(minutes: number) {
  await changeSettings({ keepAliveIntervalMinutes: clampKeepAliveIntervalMinutes(minutes) });
}
export const getMcpEnabled = () => currentProjectOrUndefined()?.settings.enabled ?? false;
export const setMcpEnabled = (enabled: boolean) => changeSettings({ enabled });

// Only used at first import, before the project's Core settings become active.
export function migrationDefaults(): Partial<ProjectSettings> {
  return {
    remoteDir: getRemoteDir(),
    pathMode: getPathMode(),
    exclude: getExclude(),
    maxFileSizeMB: getMaxFileSizeMB(),
    concurrency: getConcurrency(),
    skipUnchanged: getSkipUnchanged(),
    conflictPolicy: getConflictPolicy(),
    retryCount: getRetryCount(),
    requestTimeoutMs: getTimeoutMs(),
    sessionProbeTimeoutMs: getProbeTimeoutMs(),
    ...(process.env.KC_KEEP_ALIVE !== '0'
      ? {
          keepAlive: getKeepAliveEnabled(),
          keepAliveIntervalMinutes: getKeepAliveIntervalMinutes()
        }
      : {}),
    autoCdRemoteDir: configuration().get<boolean>('autoCdRemoteDir', true) !== false,
    statusMonitor: getStatusMonitorConfig()
  };
}
