import * as fs from 'node:fs';
import * as vscode from 'vscode';
import type { AiRemoteMutationEvent } from './aiRemoteOps';
import { getProjectState, onProjectChange, onProjectStateChange, projects } from './config';
import { Coordination } from './core/coordination';
import { shortError } from './core/errors';
import { t } from './core/i18n';
import { normalizeRemotePath, redactSensitiveUrls } from './core/url';
import { createDirectoryWatcher, type DirectoryWatcher } from './core/watcher';
import { REMOTE_SCHEME, type KaggleRemoteFileSystemProvider } from './remoteFs';

const WATCH_DEBOUNCE_MS = 40;
const FOCUSED_FALLBACK_MS = 10_000;
const BLURRED_FALLBACK_MS = 30_000;
const DEGRADED_FOCUSED_POLL_MS = 2_000;

export function watchEditors(
  remote: KaggleRemoteFileSystemProvider,
  onChange: (event: AiRemoteMutationEvent) => void,
  log: (message: string) => void = () => undefined
): vscode.Disposable {
  let coord: Coordination | undefined;
  let watcher: DirectoryWatcher | undefined;
  let published = '';
  let reportedPublishError = false;
  let reportedCorrupt = false;
  let hasRetainedError = false;
  let windowFocused = vscode.window.state.focused;
  let inFlight = false;
  let pendingSync = false;
  let disposed = false;
  let timer: NodeJS.Timeout | undefined;

  const stopWatcher = (): void => {
    watcher?.close();
    watcher = undefined;
  };

  const disposeCoord = async (): Promise<void> => {
    stopWatcher();
    const prev = coord;
    coord = undefined;
    published = '';
    hasRetainedError = false;
    if (prev) {
      await prev.dispose().catch(() => undefined);
    }
  };

  const clearTimer = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const getFallbackDelayMs = (): number => {
    if (!windowFocused) {
      return BLURRED_FALLBACK_MS;
    }
    if (hasRetainedError || !watcher?.active) {
      return DEGRADED_FOCUSED_POLL_MS;
    }
    return FOCUSED_FALLBACK_MS;
  };

  const scheduleNext = (): void => {
    clearTimer();
    if (disposed || getProjectState().kind !== 'ready') {
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      triggerSync();
    }, getFallbackDelayMs());
  };

  const ensureWatcher = (activeCoord: Coordination): void => {
    if (disposed) return;
    if (watcher?.dir === activeCoord.dir) {
      if (!watcher.active && fs.existsSync(activeCoord.dir)) {
        watcher.ensure();
      }
      return;
    }
    stopWatcher();
    if (!fs.existsSync(activeCoord.dir)) {
      return;
    }
    watcher = createDirectoryWatcher({
      dir: activeCoord.dir,
      recursive: false,
      debounceMs: WATCH_DEBOUNCE_MS,
      filter: (name) => !name || activeCoord.matchesNotificationFile(name),
      onChange: () => {
        triggerSync();
      },
      onError: () => {
        if (!disposed && !inFlight) {
          scheduleNext();
        }
      }
    });
  };

  const runSync = async (): Promise<void> => {
    const state = getProjectState();
    if (state.kind !== 'ready' || !state.project.target) {
      await disposeCoord();
      return;
    }
    const p = state.project;
    if (coord?.project.id !== p.id || coord?.project.target !== p.target) {
      await disposeCoord();
      if (disposed) return;
      coord = new Coordination(projects, p);
      published = '';
      reportedPublishError = false;
      reportedCorrupt = false;
    }
    const activeCoord = coord;

    // 1. Publish dirty/pending remote edits independently of incoming notifications.
    try {
      const paths = vscode.workspace.textDocuments
        .filter((doc) => doc.uri.scheme === REMOTE_SCHEME && doc.isDirty)
        .map((doc) => normalizeRemotePath(doc.uri.path))
        .concat(remote.pendingPaths());
      const next = JSON.stringify(paths);
      if (next !== published) {
        await activeCoord.publish(paths);
        published = next;
      }
      reportedPublishError = false;
    } catch (error) {
      log(t('editorSync.publishFailed', { error: redactSensitiveUrls(shortError(error)) }));
      if (!reportedPublishError) {
        reportedPublishError = true;
        void vscode.window.showWarningMessage(
          t('editorSync.publishWarn')
        );
      }
    }

    // Ensure directory watcher is attached once `runtime/<id>/<target>` exists.
    ensureWatcher(activeCoord);

    // 2. Receive incoming `.change` notifications without affecting dirty-editor protection.
    hasRetainedError = false;
    try {
      await activeCoord.receive(
        (event) => {
          for (const changedPath of event.changedPaths ?? []) {
            remote.notifyExternalChange(changedPath, vscode.FileChangeType.Changed);
          }
          for (const createdPath of event.createdPaths ?? []) {
            remote.notifyExternalChange(createdPath, vscode.FileChangeType.Created);
          }
          for (const deletedPath of event.deletedPaths ?? []) {
            remote.notifyExternalChange(deletedPath, vscode.FileChangeType.Deleted);
          }
          onChange(event);
        },
        {
          onCorrupt: (fileName, reason) => {
            log(
              t('editorSync.quarantinedLog', {
  file: redactSensitiveUrls(fileName),
  reason: redactSensitiveUrls(reason)
})
            );
            if (!reportedCorrupt) {
              reportedCorrupt = true;
              void vscode.window.showWarningMessage(
                t('editorSync.quarantinedWarn')
              );
            }
          },
          onHandlerError: (fileName, error) => {
            hasRetainedError = true;
            log(
              t('editorSync.handleRetryLog', {
  file: redactSensitiveUrls(fileName),
  error: redactSensitiveUrls(shortError(error))
})
            );
          }
        }
      );
    } catch (error) {
      log(t('editorSync.receiveFailedLog', { error: redactSensitiveUrls(shortError(error)) }));
    }
  };

  const triggerSync = (): void => {
    if (disposed) return;
    if (inFlight) {
      pendingSync = true;
      return;
    }
    clearTimer();
    inFlight = true;
    void runSync()
      .catch(() => undefined)
      .finally(() => {
        inFlight = false;
        if (disposed) {
          void disposeCoord();
          return;
        }
        if (pendingSync) {
          pendingSync = false;
          triggerSync();
        } else {
          scheduleNext();
        }
      });
  };

  triggerSync();
  return vscode.Disposable.from(
    onProjectStateChange(() => {
      triggerSync();
    }),
    onProjectChange(({ previous, current }) => {
      if (previous.target !== current.target) {
        triggerSync();
      }
    }),
    remote.onDidChangePending(() => {
      triggerSync();
    }),
    vscode.window.onDidChangeWindowState((state) => {
      windowFocused = state.focused;
      if (state.focused) {
        triggerSync();
      } else if (!inFlight) {
        scheduleNext();
      }
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.scheme === REMOTE_SCHEME) triggerSync();
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme === REMOTE_SCHEME) triggerSync();
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (doc.uri.scheme === REMOTE_SCHEME) triggerSync();
    }),
    new vscode.Disposable(() => {
      disposed = true;
      clearTimer();
      stopWatcher();
      void disposeCoord();
    })
  );
}
