import * as fs from 'node:fs';
import * as path from 'node:path';
import { getFsErrorCode, sameStatStamp, toStatStamp } from './fsOps';

export interface DirectoryWatcherOptions {
  dir: string;
  recursive?: boolean;
  debounceMs: number;
  /**
   * Relative filename reported by `fs.watch` with `\` normalized to `/`,
   * or `undefined` when the platform omits the filename.
   */
  filter?: (relativeName: string | undefined) => boolean;
  onChange: () => void;
  onError?: (error: unknown) => void;
  watchFn?: typeof fs.watch;
}

export interface DirectoryWatcher {
  readonly dir: string;
  readonly active: boolean;
  /** Re-attach when inactive; returns whether the watcher is active afterwards. */
  ensure(): boolean;
  /** Idempotently close the watcher and cancel any pending debounce timer. Returns true if an active handle was closed. */
  close(): boolean;
}

export interface ProjectConfigWatcherOptions {
  home: string;
  projectId: string;
  debounceMs: number;
  onChange: () => void;
  onError?: (error: unknown) => void;
  platform?: NodeJS.Platform;
  watchFn?: typeof fs.watch;
}

function normalizeWatchFilename(filename: string | Buffer | null | undefined): string | undefined {
  if (filename === null || filename === undefined) {
    return undefined;
  }
  const text = Buffer.isBuffer(filename) ? filename.toString('utf8') : String(filename);
  if (!text) {
    return undefined;
  }
  return text.replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * Create a non-persistent directory watcher with debouncing and safe error
 * downgrade. Always watches a directory rather than a single file so atomic
 * `tmp -> rename` updates are observed reliably across platforms.
 */
export function createDirectoryWatcher(options: DirectoryWatcherOptions): DirectoryWatcher {
  const watchFn = options.watchFn ?? fs.watch;
  const debounceMs = Math.max(0, options.debounceMs);
  let handle: fs.FSWatcher | undefined;
  let timer: NodeJS.Timeout | undefined;
  let disposed = false;

  const clearTimer = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const closeHandle = (): boolean => {
    const current = handle;
    handle = undefined;
    if (!current) {
      return false;
    }
    try {
      current.close();
    } catch {
      // Ignore close errors.
    }
    return true;
  };

  const scheduleChange = (): void => {
    if (disposed) return;
    clearTimer();
    timer = setTimeout(() => {
      timer = undefined;
      if (!disposed) {
        options.onChange();
      }
    }, debounceMs);
    timer.unref?.();
  };

  const attach = (): boolean => {
    if (disposed) return false;
    if (handle) return true;
    try {
      const watcher = watchFn(
        options.dir,
        { persistent: false, recursive: Boolean(options.recursive) },
        (_eventType, filename) => {
          if (disposed) return;
          const rel = normalizeWatchFilename(filename);
          if (options.filter && !options.filter(rel)) {
            return;
          }
          scheduleChange();
        }
      );
      watcher.on('error', (error) => {
        if (handle !== watcher) return;
        closeHandle();
        if (!disposed) {
          options.onError?.(error);
        }
      });
      handle = watcher;
      return true;
    } catch (error) {
      closeHandle();
      if (!disposed) {
        options.onError?.(error);
      }
      return false;
    }
  };

  attach();

  return {
    get dir(): string {
      return options.dir;
    },
    get active(): boolean {
      return handle !== undefined;
    },
    ensure(): boolean {
      return attach();
    },
    close(): boolean {
      disposed = true;
      clearTimer();
      return closeHandle();
    }
  };
}

/**
 * Watch a project's `config.json` without locking `workspaces/<id>/` on Windows:
 * - On `win32` / `darwin`, prefers recursive watching of `<home>/workspaces` so
 *   individual project folders remain removable; falls back to non-recursive
 *   `<home>/workspaces/<id>` if recursive watching is unsupported.
 * - On Linux and other platforms, watches `<home>/workspaces/<id>` directly
 *   (single inotify watch; POSIX unlink is unaffected).
 */
export function watchProjectConfig(options: ProjectConfigWatcherOptions): DirectoryWatcher {
  const watchFn = options.watchFn ?? fs.watch;
  const platform = options.platform ?? process.platform;
  const debounceMs = Math.max(0, options.debounceMs);
  const workspacesDir = path.join(options.home, 'workspaces');
  const projectDir = path.join(workspacesDir, options.projectId);
  const targetConfigRel = `${options.projectId}/config.json`;
  // macOS can deliver pre-subscription events in a later FSEvents batch.
  // Compare the actual file after debouncing, including its inode for atomic replacements.
  const configPath = path.join(projectDir, 'config.json');
  const snapshot = () => {
    try {
      const stat = fs.statSync(configPath, { bigint: true, throwIfNoEntry: false });
      return stat ? toStatStamp(stat) : null;
    } catch {
      return undefined; // Let the caller handle unreadable files.
    }
  };
  let previous = platform === 'darwin' ? snapshot() : undefined;

  let recursiveUnsupported = platform !== 'win32' && platform !== 'darwin';
  let handle: fs.FSWatcher | undefined;
  let activeDir = recursiveUnsupported ? projectDir : workspacesDir;
  let timer: NodeJS.Timeout | undefined;
  let disposed = false;

  const clearTimer = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const closeHandle = (): boolean => {
    const current = handle;
    handle = undefined;
    if (!current) {
      return false;
    }
    try {
      current.close();
    } catch {
      // Ignore close errors.
    }
    return true;
  };

  const scheduleChange = (): void => {
    if (disposed) return;
    clearTimer();
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed) return;
      if (platform === 'darwin') {
        const current = snapshot();
        const unchanged = current === null ? previous === null :
          current && sameStatStamp(previous ?? undefined, current);
        previous = current;
        if (unchanged) return;
      }
      options.onChange();
    }, debounceMs);
    timer.unref?.();
  };

  const tryOpen = (
    dir: string,
    recursive: boolean,
    filter: (rel: string | undefined) => boolean
  ): fs.FSWatcher => {
    const watcher = watchFn(dir, { persistent: false, recursive }, (_eventType, filename) => {
      if (disposed) return;
      const rel = normalizeWatchFilename(filename);
      if (!filter(rel)) {
        return;
      }
      scheduleChange();
    });
    watcher.on('error', (error) => {
      if (handle !== watcher) return;
      closeHandle();
      if (!disposed) {
        options.onError?.(error);
      }
    });
    return watcher;
  };

  const attach = (): boolean => {
    if (disposed) return false;
    if (handle) return true;

    if (!recursiveUnsupported) {
      try {
        handle = tryOpen(
          workspacesDir,
          true,
          (rel) => rel === undefined || rel === options.projectId || rel === targetConfigRel
        );
        activeDir = workspacesDir;
        return true;
      } catch (error) {
        closeHandle();
        if (getFsErrorCode(error) === 'ENOENT') {
          activeDir = workspacesDir;
          if (!disposed) {
            options.onError?.(error);
          }
          return false;
        }
        recursiveUnsupported = true;
      }
    }

    try {
      handle = tryOpen(
        projectDir,
        false,
        (rel) => rel === undefined || rel === 'config.json'
      );
      activeDir = projectDir;
      return true;
    } catch (error) {
      closeHandle();
      activeDir = projectDir;
      if (!disposed) {
        options.onError?.(error);
      }
      return false;
    }
  };

  attach();

  return {
    get dir(): string {
      return activeDir;
    },
    get active(): boolean {
      return handle !== undefined;
    },
    ensure(): boolean {
      return attach();
    },
    close(): boolean {
      disposed = true;
      clearTimer();
      return closeHandle();
    }
  };
}

/** Yield one event-loop turn so Windows libuv finishes closing an FSWatcher handle. */
export function waitForWatcherClose(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
