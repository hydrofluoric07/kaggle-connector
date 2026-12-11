import * as vscode from 'vscode';
import {
  clampAiMaxReadBytes,
  DEFAULT_AI_MAX_READ_BYTES,
  normalizeAiPermissionMode,
  type AiPermissionMode
} from './core/aiPolicy';
import { KaggleError } from './core/errors';
import { DEFAULT_EXCLUDES } from './core/exclude';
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

export const SECRET_KEY = 'kaggleConnector.serverUrl';

function configuration(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('kaggleConnector');
}

export function getRemoteDir(): string {
  return normalizeRemotePath(configuration().get<string>('remoteDir', ''));
}

export function getPathMode(): PathMode {
  return configuration().get<string>('pathMode', 'workspaceRelative') === 'basename'
    ? 'basename'
    : 'workspaceRelative';
}

export function getExclude(): string[] {
  const value = configuration().get<unknown>('exclude', DEFAULT_EXCLUDES);
  if (!Array.isArray(value)) {
    return [...DEFAULT_EXCLUDES];
  }
  return value.filter((entry): entry is string => typeof entry === 'string');
}

export function getMaxFileSizeMB(): number {
  const value = configuration().get<number>('maxFileSizeMB', 100);
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 100;
}

export function getConcurrency(): number {
  const value = configuration().get<number>('concurrency', 4);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 4;
  }
  return Math.min(16, Math.max(1, Math.floor(value)));
}

export function getTimeoutMs(): number {
  const value = configuration().get<number>('requestTimeoutMs', 120000);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 120000;
  }
  return Math.max(5000, Math.floor(value));
}

export function getProbeTimeoutMs(): number {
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
  const value = configuration().get<boolean>('skipUnchanged', true);
  return typeof value === 'boolean' ? value : true;
}

export function getConflictPolicy(): ConflictPolicy {
  const value = configuration().get<string>('conflictPolicy', 'ask');
  return value === 'overwrite' || value === 'skipNewer' ? value : 'ask';
}

export function getRetryCount(): number {
  const value = configuration().get<number>('retryCount', 2);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 2;
  }
  return Math.min(5, Math.max(0, Math.floor(value)));
}

export function getKeepAliveEnabled(): boolean {
  const value = configuration().get<boolean>('keepAlive', true);
  return typeof value === 'boolean' ? value : true;
}

export function getKeepAliveIntervalMinutes(): number {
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
  const value = configuration().get<boolean>('autoCdRemoteDir', true);
  return typeof value === 'boolean' ? value : true;
}

export function getWorkspaceLocation(): WorkspaceLocation {
  return normalizeWorkspaceLocation(configuration().get<string>('workspaceLocation', 'sidebar'));
}

export function getStatusMonitorConfig(): StatusMonitorConfig {
  const cfg = configuration();
  const readBool = (key: string, fallback: boolean): boolean => {
    const value = cfg.get<boolean>(key, fallback);
    return typeof value === 'boolean' ? value : fallback;
  };
  return {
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

export async function setStatusMonitorRefreshIntervalSeconds(seconds: number): Promise<void> {
  const normalized = normalizeRefreshIntervalSeconds(seconds);
  const config = configuration();
  const key = 'statusMonitor.refreshIntervalSeconds';
  const inspected = config.inspect<number>(key);
  await config.update(key, normalized, vscode.ConfigurationTarget.Global);
  if (inspected?.workspaceValue !== undefined) {
    await config.update(key, normalized, vscode.ConfigurationTarget.Workspace);
  }
}

const METRIC_SETTING_SUFFIX: Record<MetricKey, string> = {
  cpu: 'showCpu',
  ram: 'showRam',
  gpu: 'showGpu',
  disk: 'showDisk',
  sessionDuration: 'showSessionDuration'
};

export async function setStatusMonitorMetricVisible(
  region: 'sidebar' | 'statusBar',
  metric: MetricKey,
  visible: boolean
): Promise<void> {
  const suffix = METRIC_SETTING_SUFFIX[metric];
  if (!suffix) {
    return;
  }
  const key = `statusMonitor.${region}.${suffix}`;
  const config = configuration();
  const inspected = config.inspect<boolean>(key);
  const value = Boolean(visible);
  await config.update(key, value, vscode.ConfigurationTarget.Global);
  if (inspected?.workspaceValue !== undefined) {
    await config.update(key, value, vscode.ConfigurationTarget.Workspace);
  }
}

async function updateSetting(key: string, value: unknown): Promise<void> {
  const target = vscode.workspace.workspaceFolders?.length
    ? vscode.ConfigurationTarget.Workspace
    : vscode.ConfigurationTarget.Global;
  await configuration().update(key, value, target);
}

export async function setRemoteDir(value: string): Promise<void> {
  const normalized = normalizeRemotePath(value);
  if (!normalized) {
    throw new KaggleError('badRequest', '工作目录不能为空', {
      hint: '请填写一个可写目录，例如 news_recommender（Kaggle 上实际位于 /kaggle/working）。'
    });
  }
  await updateSetting('remoteDir', normalized);
}

export async function setPathMode(value: PathMode): Promise<void> {
  await updateSetting('pathMode', value === 'basename' ? 'basename' : 'workspaceRelative');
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

export async function setKeepAliveEnabled(enabled: boolean): Promise<void> {
  await updateSetting('keepAlive', Boolean(enabled));
}

export async function setKeepAliveIntervalMinutes(minutes: number): Promise<void> {
  await updateSetting('keepAliveIntervalMinutes', clampKeepAliveIntervalMinutes(minutes));
}

export function getAiEnabled(): boolean {
  const value = configuration().get<boolean>('ai.enabled', false);
  return typeof value === 'boolean' ? value : false;
}

export function getAiPermissionMode(): AiPermissionMode {
  return normalizeAiPermissionMode(configuration().get<string>('ai.permissionMode', 'readWrite'));
}

export function getAiAllowOutsideRemoteDir(): boolean {
  const value = configuration().get<boolean>('ai.allowOutsideRemoteDir', false);
  return typeof value === 'boolean' ? value : false;
}

export function getAiAllowCodeExecution(): boolean {
  const value = configuration().get<boolean>('ai.allowCodeExecution', false);
  return typeof value === 'boolean' ? value : false;
}

export function getAiMaxReadBytes(): number {
  return clampAiMaxReadBytes(
    configuration().get<number>('ai.maxReadBytes', DEFAULT_AI_MAX_READ_BYTES)
  );
}

async function updateWindowSetting(key: string, value: unknown): Promise<void> {
  const config = configuration();
  const inspected = config.inspect(key);
  await config.update(key, value, vscode.ConfigurationTarget.Global);
  if (inspected?.workspaceValue !== undefined) {
    await config.update(key, value, vscode.ConfigurationTarget.Workspace);
  }
}

export async function setAiEnabled(enabled: boolean): Promise<void> {
  await updateWindowSetting('ai.enabled', Boolean(enabled));
}

export async function setAiPermissionMode(mode: AiPermissionMode): Promise<void> {
  await updateWindowSetting('ai.permissionMode', normalizeAiPermissionMode(mode));
}

export async function setAiAllowOutsideRemoteDir(allow: boolean): Promise<void> {
  await updateWindowSetting('ai.allowOutsideRemoteDir', Boolean(allow));
}

export async function setAiAllowCodeExecution(allow: boolean): Promise<void> {
  await updateWindowSetting('ai.allowCodeExecution', Boolean(allow));
}
