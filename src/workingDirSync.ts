import type { JupyterClient } from './client';
import type { ConnectionState } from './core/connectionState';
import { isSessionError, shortError } from './core/errors';
import { getLocale, t } from './core/i18n';
import type { ConfigureWorkingDirResult } from './core/remoteCwd';
import { normalizeRemotePath } from './core/url';

type ConsentTarget = { id: string; revision: string; target: string };

export function resolveConsent(
  original: ConsentTarget, current: ConsentTarget | undefined,
  sameConnection: boolean, choice: boolean | undefined
): 'allowed' | 'denied' | undefined {
  if (choice === undefined || !sameConnection || !current || original.id !== current.id ||
      original.target !== current.target || original.revision !== current.revision) return;
  return choice ? 'allowed' : 'denied';
}

export interface WorkingDirSyncOptions {
  clientFactory: (serverUrl: string) => JupyterClient;
  loadUrl: () => Promise<string>;
  getRemoteDir: () => string;
  isEnabled: () => boolean;
  projectId?: () => string;
  state: ConnectionState;
  log: (message: string) => void;
}

export interface SyncWorkingDirOptions {
  force?: boolean;
  onlyExistingIdle?: boolean;
}

/**
 * Coordinates synchronizing the remote Kaggle kernel working directory
 * (startup script + running idle kernels) with REMOTE_DIR when connected.
 *
 * Pure TypeScript without vscode imports so it can be unit tested.
 */
export class WorkingDirSyncManager {
  private lastSyncedKey: string | undefined;
  private lastDirExisted: boolean | undefined;
  private lifetime = new AbortController();
  private inFlight: Promise<ConfigureWorkingDirResult | undefined> | undefined;
  private pendingOptions: SyncWorkingDirOptions | undefined;
  private disposed = false;

  constructor(private readonly options: WorkingDirSyncOptions) {}

  /**
   * Synchronize remote kernel working directory configuration.
   * Concurrent calls coalesce; if options arrive mid-flight, one follow-up
   * run executes after the current one finishes.
   */
  async sync(syncOptions: SyncWorkingDirOptions = {}): Promise<ConfigureWorkingDirResult | undefined> {
    if (this.disposed || !this.options.isEnabled()) {
      return undefined;
    }

    if (this.inFlight) {
      this.pendingOptions = mergeSyncOptions(this.pendingOptions, syncOptions);
      await this.inFlight;
      if (this.pendingOptions && !this.disposed) {
        const next = this.pendingOptions;
        this.pendingOptions = undefined;
        return this.sync(next);
      }
      return undefined;
    }

    const task = this.runOnce(syncOptions).finally(() => {
      if (this.inFlight === task) {
        this.inFlight = undefined;
      }
    });
    this.inFlight = task;
    const result = await task;

    if (this.pendingOptions && !this.disposed) {
      const next = this.pendingOptions;
      this.pendingOptions = undefined;
      return this.sync(next);
    }
    return result;
  }

  /**
   * Called after an upload or remote directory creation succeeds. If the
   * working directory did not exist when we first configured the startup
   * script, switch any currently idle kernels into it without spinning up a
   * temporary helper kernel.
   */
  async onRemoteDirCreated(): Promise<ConfigureWorkingDirResult | undefined> {
    if (this.disposed || !this.options.state.connected || !this.options.isEnabled()) {
      return undefined;
    }
    if (this.lastDirExisted !== false) {
      return undefined;
    }
    const result = await this.sync({ force: true, onlyExistingIdle: true });
    this.lastDirExisted = true;
    return result;
  }

  /** Clear cached sync state (e.g. when the URL is cleared or disconnected). */
  reset(): void {
    this.lastSyncedKey = undefined;
    this.lastDirExisted = undefined;
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.pendingOptions = undefined;
  }

  // Only called after a separate, explicit cleanup confirmation.
  async removeStartup(): Promise<boolean> {
    const { signal } = this.lifetime;
    await this.inFlight;
    if (signal.aborted || this.disposed || !this.options.state.connected) return false;
    const url = await this.options.loadUrl();
    if (signal.aborted || !url || this.options.isEnabled()) return false;
    const client = this.options.clientFactory(url);
    try {
      await client.configureKernelWorkingDir('', {
        enabled: false, projectId: this.options.projectId?.(), signal
      });
      return !signal.aborted;
    } finally {
      await client.dispose();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
  }

  private async runOnce(
    syncOptions: SyncWorkingDirOptions
  ): Promise<ConfigureWorkingDirResult | undefined> {
    if (!this.options.state.connected) {
      return undefined;
    }

    const { signal } = this.lifetime;
    const url = (await this.options.loadUrl())?.trim();
    if (!url || !this.options.state.connected || this.disposed) {
      return undefined;
    }

    const enabled = this.options.isEnabled();
    let remoteDir = '';
    try {
      remoteDir = normalizeRemotePath(this.options.getRemoteDir());
    } catch {
      return undefined;
    }

    if (signal.aborted || !enabled || !remoteDir) {
      return undefined;
    }

    const key = url + '\0' + remoteDir;
    if (!syncOptions.force && this.lastSyncedKey === key) {
      return undefined;
    }

    const client = this.options.clientFactory(url);
    try {
      const result = await client.configureKernelWorkingDir(remoteDir, {
        enabled, signal, projectId: this.options.projectId?.(),
        onlyExistingIdle: syncOptions.onlyExistingIdle
      });

      if (signal.aborted) return undefined;
      if (result.startupConfigured) {
        this.lastSyncedKey = key;
        this.lastDirExisted = result.dirExists;
      }

      this.logSuccess(remoteDir, result);
      return result;
    } catch (error) {
      if (signal.aborted) return undefined;
      if (isSessionError(error)) {
        this.options.state.markDisconnected();
        this.reset();
      }
      this.options.log(t('workingDir.syncFailedLog', { error: shortError(error) }));
      return undefined;
    } finally {
      await client.dispose();
    }
  }

  private logSuccess(remoteDir: string, result: ConfigureWorkingDirResult): void {
    const targetLabel = result.projPath || remoteDir;
    if (!result.startupConfigured && result.updatedKernels === 0) {
      if (result.skippedBusyKernels > 0) {
        this.options.log(
          t('workingDir.busyOnlyLog', { busy: result.skippedBusyKernels, target: targetLabel })
        );
      }
      return;
    }

    const details: string[] = [];
    if (result.updatedKernels > 0) {
      details.push(t('workingDir.detailUpdated', { count: result.updatedKernels }));
    }
    if (result.skippedBusyKernels > 0) {
      details.push(t('workingDir.detailSkippedBusy', { count: result.skippedBusyKernels }));
    }
    if (!result.dirExists) {
      details.push(t('workingDir.detailNotCreated', { dir: remoteDir }));
    }
    const suffix =
      details.length > 0
        ? getLocale() === 'zh-CN'
          ? `（${details.join('，')}）`
          : ` (${details.join(', ')})`
        : '';
    this.options.log(t('workingDir.configuredLog', { target: targetLabel, suffix }));
  }
}

function mergeSyncOptions(
  current: SyncWorkingDirOptions | undefined,
  incoming: SyncWorkingDirOptions
): SyncWorkingDirOptions {
  if (!current) {
    return { ...incoming };
  }
  return {
    force: Boolean(current.force || incoming.force),
    onlyExistingIdle: Boolean(current.onlyExistingIdle && incoming.onlyExistingIdle)
  };
}
