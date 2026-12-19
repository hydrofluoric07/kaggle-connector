import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { JupyterClient } from './client';
import {
  getConcurrency,
  getRetryCount,
  setRemoteDir
} from './config';
import type { ConnectionState } from './core/connectionState';
import {
  describeError,
  formatSessionProblem,
  isConnectionError,
  isSessionError,
  KaggleError,
  shortError
} from './core/errors';
import { t } from './core/i18n';
import {
  filterOutNestedRemotePaths,
  isRemoteInsideOrEqual,
  planBatchTransfer,
  planMultiDownloadTargets,
  remoteBasename,
  safeLocalName,
  uniqueCopyPath,
  validateEntryName,
  type RemoteSelectionItem
} from './core/remoteActions';
import { withRetries } from './core/retry';
import { dirnameRemotePath, joinRemotePath, normalizeRemotePath } from './core/url';
import {
  downloadRemoteDirectory,
  downloadRemoteSelections,
  SYSTEM_ENTRIES,
  type DownloadSummary
} from './download';
import type { ProbeCoordinator } from './probe';
import { REMOTE_SCHEME } from './remoteFs';
import { formatSize } from './upload';

export interface RemoteMutationHint {
  invalidate?: readonly string[];
  parents?: readonly string[];
  fullRefresh?: boolean;
}

export interface RemoteWorkspaceServiceOptions {
  context: vscode.ExtensionContext;
  loadUrl: () => Promise<string>;
  clientFactory: (serverUrl: string) => JupyterClient;
  connectionState: ConnectionState;
  probes: ProbeCoordinator;
  log: (message: string) => void;
  showOutput: () => void;
  onMutated: (hint?: RemoteMutationHint) => void;
  onRemoteDirUpdated: () => void;
  onWorkingDirCreated: () => void;
}

/**
 * Implements remote file/folder actions (open, download, create, rename,
 * delete, copy, move) used by the Explorer Kaggle Workspace tree view.
 */
export class RemoteWorkspaceService {
  private operationInProgress = false;

  constructor(private readonly options: RemoteWorkspaceServiceOptions) {}

  async openItems(rawItems: readonly RemoteSelectionItem[]): Promise<void> {
    const files = rawItems.filter((item) => item.entryType !== 'directory' && !item.isRoot);
    if (files.length === 0) {
      return;
    }
    if (files.length > 10) {
      const openBtn = t('rws.continueOpen');
      const choice = await vscode.window.showWarningMessage(
        t('rws.confirmOpenMany', { count: files.length }),
        { modal: true },
        openBtn,
        t('common.cancel')
      );
      if (choice !== openBtn) {
        return;
      }
    }

    const showOptions: vscode.TextDocumentShowOptions | undefined =
      files.length > 1 ? { preview: false } : undefined;
    for (const item of files) {
      const normalized = normalizeRemotePath(item.path);
      if (!normalized) {
        continue;
      }
      const uri = vscode.Uri.from({
        scheme: REMOTE_SCHEME,
        path: `/${normalized}`
      });
      // "default" forces the text editor so .ipynb opens as raw JSON.
      await vscode.commands.executeCommand('vscode.openWith', uri, 'default', showOptions);
      const editor =
        vscode.window.visibleTextEditors.find(
          (candidate) => candidate.document.uri.toString() === uri.toString()
        ) ?? vscode.window.activeTextEditor;
      if (editor && editor.document.uri.toString() === uri.toString()) {
        const languageId = languageIdForRemotePath(normalized);
        if (languageId && editor.document.languageId !== languageId) {
          await vscode.languages.setTextDocumentLanguage(editor.document, languageId);
        }
      }
      this.options.log(t('rws.openedFileLog', { path: normalized }));
    }
  }

  async downloadItems(rawItems: readonly RemoteSelectionItem[]): Promise<void> {
    const items = normalizeSelectionItems(rawItems);
    if (items.length === 0) {
      return;
    }
    await this.withRemoteClient(async (client) => {
      if (items.length === 1) {
        const only = items[0];
        if (only.entryType === 'directory' || only.isRoot) {
          await this.downloadDirectory(client, only.path);
        } else {
          await this.downloadFile(client, only.path, only.entryType, only.entrySize);
        }
        return;
      }
      await this.downloadMultiple(client, items);
    });
  }

  async createEntry(
    parent: string,
    isDirectory: boolean,
    inlineName?: string
  ): Promise<void> {
    const targetParent = normalizeRemotePath(parent);
    let name: string;
    if (inlineName !== undefined) {
      const validation = validateEntryName(inlineName);
      if (validation) {
        void vscode.window.showErrorMessage(validation);
        return;
      }
      name = inlineName.trim();
    } else {
      const input = await vscode.window.showInputBox({
        title: isDirectory ? t('rws.newFolderTitle') : t('rws.newFileTitle'),
        prompt: t('rws.createPrompt', {
          parent: targetParent || '/',
          kind: isDirectory ? t('rws.kindFolder') : t('rws.kindFile')
        }),
        placeHolder: isDirectory ? t('rws.folderPlaceholder') : t('rws.filePlaceholder'),
        ignoreFocusOut: true,
        validateInput: validateEntryName
      });
      if (input === undefined) {
        return;
      }
      name = input.trim();
    }

    await this.withRemoteClient(async (client) => {
      const target = joinRemotePath(targetParent, name);
      if (await remoteExists(client, target)) {
        throw new KaggleError('badRequest', t('rws.targetExists', { target }));
      }

      const retryCount = getRetryCount();
      if (isDirectory) {
        await withRetries(() => client.putDirectory(target), retryCount);
        this.options.log(t('rws.createdFolderLog', { target }));
      } else {
        const bytes = name.toLowerCase().endsWith('.ipynb')
          ? Buffer.from(
              `${JSON.stringify(
                { cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 },
                null,
                2
              )}\n`,
              'utf8'
            )
          : Buffer.alloc(0);
        await withRetries(() => client.putFile(target, bytes), retryCount);
        this.options.log(t('rws.createdFileLog', { target }));
      }

      this.options.onMutated({ parents: [targetParent] });
      if (isDirectory) {
        this.options.onWorkingDirCreated();
      }
      vscode.window.setStatusBarMessage(t('rws.createdStatus', { target }), 3000);
      if (!isDirectory && inlineName === undefined) {
        await this.openItems([
          {
            path: target,
            entryType: name.toLowerCase().endsWith('.ipynb') ? 'notebook' : 'file'
          }
        ]);
      }
    });
  }

  async renameItem(item: RemoteSelectionItem, inlineNewName?: string): Promise<void> {
    const remotePath = normalizeRemotePath(item.path);
    if (!remotePath) {
      return;
    }

    const isRoot = Boolean(item.isRoot);
    const isDirectory = item.entryType === 'directory' || isRoot;
    const base = remoteBasename(remotePath);

    let normalizedTarget: string;
    if (inlineNewName !== undefined) {
      const validation = validateEntryName(inlineNewName);
      if (validation) {
        void vscode.window.showErrorMessage(validation);
        return;
      }
      normalizedTarget = joinRemotePath(dirnameRemotePath(remotePath), inlineNewName.trim());
    } else if (isRoot) {
      const target = await vscode.window.showInputBox({
        title: t('rws.renameRootTitle'),
        prompt: t('rws.renameRootPrompt'),
        value: remotePath,
        ignoreFocusOut: true,
        validateInput: (value) => {
          try {
            const normalized = normalizeRemotePath(value);
            if (!normalized) {
              return t('rws.targetPathEmpty');
            }
            if (normalized !== remotePath && isRemoteInsideOrEqual(remotePath, normalized)) {
              return t('rws.cannotMoveIntoSelf');
            }
            return undefined;
          } catch (error) {
            return error instanceof Error ? error.message : String(error);
          }
        }
      });
      if (target === undefined) {
        return;
      }
      normalizedTarget = normalizeRemotePath(target);
    } else {
      const dot = !isDirectory ? base.lastIndexOf('.') : -1;
      const input = await vscode.window.showInputBox({
        title: t('rws.renameTitle', {
          kind: isDirectory ? t('rws.kindFolder') : t('rws.kindFile')
        }),
        prompt: t('rws.renamePrompt', { name: base }),
        value: base,
        valueSelection: dot > 0 ? [0, dot] : undefined,
        ignoreFocusOut: true,
        validateInput: validateEntryName
      });
      if (input === undefined) {
        return;
      }
      normalizedTarget = joinRemotePath(dirnameRemotePath(remotePath), input.trim());
    }

    if (!normalizedTarget || normalizedTarget === remotePath) {
      return;
    }

    await this.withRemoteClient(async (client) => {
      await prepareRemoteTarget(client, normalizedTarget);
      if (await remoteExists(client, normalizedTarget)) {
        throw new KaggleError('badRequest', t('rws.targetExists', { target: normalizedTarget }));
      }

      this.options.log(t('rws.renamedLog', { from: remotePath, to: normalizedTarget }));
      await withRetries(
        () => client.renameContents(remotePath, normalizedTarget),
        getRetryCount()
      );

      if (isRoot) {
        await setRemoteDir(normalizedTarget);
        this.options.onRemoteDirUpdated();
        this.options.onMutated({ fullRefresh: true });
        vscode.window.setStatusBarMessage(
          t('rws.movedRootStatus', { target: normalizedTarget }),
          4000
        );
        return;
      }

      this.options.onMutated({
        invalidate: [remotePath],
        parents: [dirnameRemotePath(remotePath), dirnameRemotePath(normalizedTarget)]
      });
      vscode.window.setStatusBarMessage(
        t('rws.renamedStatus', { name: remoteBasename(normalizedTarget) }),
        3000
      );
    });
  }

  async deleteItems(rawItems: readonly RemoteSelectionItem[]): Promise<void> {
    const items = normalizeSelectionItems(rawItems);
    if (items.length === 0) {
      return;
    }

    await this.withRemoteClient(async (client) => {
      if (items.length === 1) {
        await this.deleteSingle(client, items[0]);
        return;
      }
      await this.deleteMultiple(client, items);
    });
  }

  async transferItems(
    rawItems: readonly RemoteSelectionItem[],
    targetDir: string,
    mode: 'copy' | 'move'
  ): Promise<boolean> {
    const items = normalizeSelectionItems(rawItems);
    if (items.length === 0) {
      return false;
    }
    if (items.some((item) => item.isRoot)) {
      void vscode.window.showErrorMessage(t('rws.cannotTransferRoot'));
      return false;
    }

    const normalizedTargetDir = normalizeRemotePath(targetDir);
    let completedCleanly = false;

    await this.withRemoteClient(async (client) => {
      const retryCount = getRetryCount();
      const targetEntries = await withRetries(
        () => client.listDirectory(normalizedTargetDir),
        retryCount
      );
      const existingNames = new Set(targetEntries.map((entry) => entry.name));
      const plan = planBatchTransfer(items, normalizedTargetDir, mode, existingNames);

      if (plan.selfContainmentErrors.length > 0) {
        throw new KaggleError('badRequest', plan.selfContainmentErrors[0]);
      }
      if (plan.duplicateTargetErrors.length > 0) {
        throw new KaggleError('badRequest', plan.duplicateTargetErrors[0]);
      }
      if (plan.entries.length === 0) {
        completedCleanly = plan.skippedSameParent > 0;
        return;
      }

      type PlannedExecution = {
        source: string;
        target: string;
        isDirectory: boolean;
        overwrite: boolean;
      };

      const conflicts = plan.entries.filter((entry) => entry.conflict);
      let conflictAction: 'keepBoth' | 'overwrite' | 'skip' = 'skip';
      if (conflicts.length > 0) {
        const detail = conflicts
          .slice(0, 5)
          .map((entry) => entry.baseName)
          .join('\n');
        const keepBothBtn = t('rws.keepBoth');
        const overwriteBtn = t('common.overwrite');
        const skipConflictsBtn = t('rws.skipConflicts');
        const cancelBtn = t('common.cancel');
        const options =
          mode === 'copy'
            ? [keepBothBtn, overwriteBtn, skipConflictsBtn, cancelBtn]
            : [overwriteBtn, skipConflictsBtn, cancelBtn];
        const choice = await vscode.window.showWarningMessage(
          t('rws.transferConflicts', {
            dir: normalizedTargetDir || '/',
            count: conflicts.length
          }),
          {
            modal: true,
            detail:
              conflicts.length > 5
                ? `${detail}\n${t('rws.moreItems', { count: conflicts.length - 5 })}`
                : detail
          },
          ...options
        );
        if (!choice || choice === cancelBtn) {
          return;
        }
        if (choice === overwriteBtn) {
          conflictAction = 'overwrite';
        } else if (choice === keepBothBtn) {
          conflictAction = 'keepBoth';
        } else {
          conflictAction = 'skip';
        }
      }

      const reservedNames = new Set(existingNames);
      const executions: PlannedExecution[] = [];
      for (const entry of plan.entries) {
        if (!entry.conflict) {
          reservedNames.add(entry.baseName);
          executions.push({
            source: entry.source,
            target: entry.target,
            isDirectory: entry.isDirectory,
            overwrite: false
          });
          continue;
        }
        if (conflictAction === 'skip') {
          continue;
        }
        if (conflictAction === 'overwrite') {
          executions.push({
            source: entry.source,
            target: entry.target,
            isDirectory: entry.isDirectory,
            overwrite: true
          });
          continue;
        }
        const uniqueTarget = uniqueCopyPath(
          normalizedTargetDir,
          entry.baseName,
          entry.isDirectory,
          reservedNames
        );
        reservedNames.add(remoteBasename(uniqueTarget));
        executions.push({
          source: entry.source,
          target: uniqueTarget,
          isDirectory: entry.isDirectory,
          overwrite: false
        });
      }

      if (executions.length === 0) {
        return;
      }

      let succeededCount = 0;
      let copiedFilesCount = 0;
      const movedSources: string[] = [];
      const sourceParents = new Set<string>();
      const failures: Array<{ source: string; error: unknown }> = [];
      let sessionExpiredError: unknown;
      let cancelled = false;

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title:
            mode === 'move'
              ? t('rws.progressMove', { count: executions.length })
              : t('rws.progressCopy', { count: executions.length }),
          cancellable: true
        },
        async (progress, token) => {
          const controller = new AbortController();
          const cancellation = token.onCancellationRequested(() => controller.abort());
          try {
            for (let index = 0; index < executions.length; index += 1) {
              if (controller.signal.aborted) {
                cancelled = true;
                break;
              }
              const item = executions[index];
              progress.report({
                increment: 100 / executions.length,
                message: `${index + 1}/${executions.length} ${remoteBasename(item.source)}`
              });

              try {
                if (item.overwrite) {
                  try {
                    await this.deleteSingleRemotePath(
                      client,
                      item.target,
                      true,
                      retryCount,
                      controller.signal
                    );
                  } catch (error) {
                    if (!(error instanceof KaggleError && error.kind === 'notFound')) {
                      throw error;
                    }
                  }
                }

                if (mode === 'move') {
                  this.options.log(
                    t('rws.moveLog', { source: item.source, target: item.target })
                  );
                  await withRetries(
                    () => client.renameContents(item.source, item.target, controller.signal),
                    retryCount,
                    controller.signal,
                    {
                      cancelMessage: t('rws.moveCancelled'),
                      onRetry: (attempt, error, delayMs) => {
                        this.options.log(
                          t('rws.moveRetry', {
                            delayMs,
                            attempt,
                            max: retryCount,
                            source: item.source,
                            error: shortError(error)
                          })
                        );
                      }
                    }
                  );
                  succeededCount += 1;
                  movedSources.push(item.source);
                  sourceParents.add(dirnameRemotePath(item.source));
                } else {
                  this.options.log(
                    t('rws.copyLog', { source: item.source, target: item.target })
                  );
                  try {
                    copiedFilesCount += await copyRemoteTree(
                      client,
                      item.source,
                      item.target,
                      item.isDirectory,
                      retryCount,
                      controller.signal,
                      progress,
                      this.options.log
                    );
                  } catch (error) {
                    try {
                      await this.deleteSingleRemotePath(
                        client,
                        item.target,
                        item.isDirectory,
                        0
                      );
                    } catch {
                      // Best-effort partial copy cleanup.
                    }
                    throw error;
                  }
                  succeededCount += 1;
                  movedSources.push(item.source);
                  sourceParents.add(dirnameRemotePath(item.source));
                }
              } catch (error) {
                if (error instanceof KaggleError && error.kind === 'cancelled') {
                  cancelled = true;
                  break;
                }
                failures.push({ source: item.source, error });
                const actionLabel = mode === 'move' ? t('rws.actionMove') : t('rws.actionCopy');
                this.options.log(
                  t('rws.transferFailedLog', {
                    action: actionLabel,
                    source: item.source,
                    error: describeError(error)
                  })
                );
                if (isSessionError(error)) {
                  sessionExpiredError = error;
                  controller.abort();
                  break;
                }
              }
            }
          } finally {
            cancellation.dispose();
          }
        }
      );

      if (succeededCount > 0) {
        this.options.onMutated({
          invalidate: mode === 'move' ? movedSources : [],
          parents: [...sourceParents, normalizedTargetDir]
        });
      }

      const actionLabel = mode === 'move' ? t('rws.actionMove') : t('rws.actionCopy');
      if (sessionExpiredError) {
        this.options.connectionState.markDisconnected();
        this.options.probes.invalidate();
        await this.promptFailure(
          t('rws.transferSessionExpired', {
            action: actionLabel,
            succeeded: succeededCount,
            failed: failures.length
          }),
          { offerUpdateUrl: true, level: 'error' }
        );
        return;
      }

      if (cancelled) {
        vscode.window.setStatusBarMessage(
          t('rws.transferCancelledStatus', {
            action: actionLabel,
            succeeded: succeededCount
          }),
          3000
        );
        return;
      }

      if (failures.length > 0) {
        const detailText = failures
          .slice(0, 3)
          .map((item) => `${item.source}: ${shortError(item.error)}`)
          .join('\n');
        await this.promptFailure(
          t('rws.transferPartial', {
            action: actionLabel,
            succeeded: succeededCount,
            failed: failures.length,
            details: detailText
          }),
          { level: 'warning' }
        );
        return;
      }

      completedCleanly = true;
      const targetLabel = normalizedTargetDir || t('rws.jupyterRoot');
      if (mode === 'move') {
        vscode.window.setStatusBarMessage(
          executions.length === 1
            ? t('rws.movedSingleStatus', { target: executions[0].target })
            : t('rws.movedMultiStatus', { count: succeededCount, dir: targetLabel }),
          3000
        );
      } else {
        vscode.window.setStatusBarMessage(
          t('rws.copiedStatus', {
            count: succeededCount,
            files: copiedFilesCount,
            dir: targetLabel
          }),
          3000
        );
      }
    });

    return completedCleanly;
  }

  private async withRemoteClient(
    action: (client: JupyterClient) => Promise<void>
  ): Promise<void> {
    if (this.operationInProgress) {
      vscode.window.setStatusBarMessage(t('rws.opBusyStatus'), 3000);
      return;
    }
    this.operationInProgress = true;
    let client: JupyterClient | undefined;
    try {
      const url = await this.options.loadUrl();
      if (!url) {
        const setUrlBtn = t('rws.setUrlBtn');
        void vscode.window
          .showErrorMessage(t('rws.noUrlError'), setUrlBtn)
          .then(async (choice) => {
            if (choice === setUrlBtn) {
              await vscode.commands.executeCommand('kaggleConnector.setServerUrl');
              await vscode.commands.executeCommand('kaggleConnector.connection.focus');
            }
          });
        return;
      }

      client = this.options.clientFactory(url);
      const probe = await this.options.probes.probe(url);
      if (!probe.alive) {
        await this.promptFailure(
          probe.likelyExpired
            ? formatSessionProblem(probe.error)
            : t('rws.connectFailed', { error: shortError(probe.error) }),
          { offerUpdateUrl: probe.likelyExpired, level: 'error' }
        );
        return;
      }

      await action(client);
    } catch (error) {
      if (isConnectionError(error)) {
        this.options.connectionState.markDisconnected();
        this.options.probes.invalidate();
      }
      if (error instanceof KaggleError && error.kind === 'cancelled') {
        vscode.window.setStatusBarMessage(t('rws.cancelledStatus'), 2000);
        return;
      }
      this.options.log(t('rws.opFailedLog', { error: describeError(error) }));
      await this.promptFailure(t('rws.opFailedPrompt', { error: shortError(error) }), {
        offerUpdateUrl: isSessionError(error),
        level: 'error'
      });
    } finally {
      this.operationInProgress = false;
      void client?.dispose();
    }
  }

  private defaultLocalFolder(): vscode.Uri {
    return vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(os.homedir());
  }

  private async downloadDirectory(client: JupyterClient, remotePath: string): Promise<void> {
    const name = remoteBasename(remotePath) || 'kaggle-working';
    const destination = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: t('rws.downloadFolderOpenLabel'),
      defaultUri: this.defaultLocalFolder()
    });
    if (!destination || destination.length === 0) {
      return;
    }

    const targetDirectory = vscode.Uri.joinPath(destination[0], safeLocalName(name));
    const existing = await statSafe(targetDirectory);
    if (existing && (existing.type & vscode.FileType.Directory) === 0) {
      throw new KaggleError(
        'badRequest',
        t('rws.localTargetNotDir', { path: targetDirectory.fsPath })
      );
    }
    if (existing) {
      const continueBtn = t('rws.continueDownload');
      const choice = await vscode.window.showWarningMessage(
        t('rws.localFolderExistsConfirm', { path: targetDirectory.fsPath }),
        { modal: true },
        continueBtn,
        t('common.cancel')
      );
      if (choice !== continueBtn) {
        return;
      }
    }

    const concurrency = getConcurrency();
    const retryCount = getRetryCount();
    this.options.log(
      t('rws.downloadDirLog', {
        remotePath,
        localPath: targetDirectory.fsPath,
        concurrency,
        retries: retryCount
      })
    );

    const summary = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: t('rws.downloadProgressTitle', { name }),
        cancellable: true
      },
      async (progress, token): Promise<DownloadSummary> => {
        const controller = new AbortController();
        const cancellation = token.onCancellationRequested(() => controller.abort());
        let lastCompleted = 0;
        const uriFor = (parts: readonly string[]) =>
          parts.length > 0 ? vscode.Uri.joinPath(targetDirectory, ...parts) : targetDirectory;
        try {
          return await downloadRemoteDirectory({
            client,
            remotePath,
            concurrency,
            retryCount,
            signal: controller.signal,
            ensureDirectory: (parts) => ensureLocalDirectory(uriFor(parts)),
            writeFile: async (parts, bytes) => {
              const target = uriFor(parts);
              try {
                await vscode.workspace.fs.writeFile(target, bytes);
              } catch (error) {
                throw localFileSystemError(t('rws.writeLocalFileFailed'), target, error);
              }
            },
            formatLocalPath: (parts) => uriFor(parts).fsPath,
            onProgress: (event) => {
              if (event.phase === 'scanning') {
                progress.report({
                  message: t('rws.scanningRemoteProgress', { count: event.filesFound })
                });
                return;
              }
              const delta = Math.max(0, event.completed - lastCompleted);
              lastCompleted = event.completed;
              progress.report({
                increment: (delta * 100) / Math.max(event.total, 1),
                message: `${event.completed}/${event.total} ${remoteBasename(event.currentPath)}`
              });
            },
            log: this.options.log
          });
        } finally {
          cancellation.dispose();
        }
      }
    );

    await this.notifyDownloadSummary(summary, targetDirectory);
  }

  private async downloadFile(
    client: JupyterClient,
    remotePath: string,
    entryType?: 'file' | 'directory' | 'notebook',
    entrySize?: number
  ): Promise<void> {
    const name = remoteBasename(remotePath) || 'kaggle-working';
    const retryCount = getRetryCount();
    const defaultUri = vscode.Uri.file(
      path.join(this.defaultLocalFolder().fsPath, safeLocalName(name))
    );
    const saveUri = await vscode.window.showSaveDialog({
      defaultUri,
      saveLabel: t('rws.downloadSaveLabel')
    });
    if (!saveUri) {
      return;
    }

    this.options.log(t('rws.downloadFileLog', { remotePath, localPath: saveUri.fsPath }));
    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: t('rws.downloadProgressTitle', { name }),
          cancellable: true
        },
        async (_progress, token) => {
          const controller = new AbortController();
          const cancellation = token.onCancellationRequested(() => controller.abort());
          try {
            const bytes = await withRetries(
              () =>
                client.downloadFile(remotePath, {
                  signal: controller.signal,
                  type: entryType,
                  sizeHint: entrySize
                }),
              retryCount,
              controller.signal,
              {
                cancelMessage: t('download.cancelled'),
                onRetry: (attempt, error, delayMs) => {
                  this.options.log(
                    t('download.fileRetry', {
                      delayMs,
                      attempt,
                      max: retryCount,
                      path: remotePath,
                      error: shortError(error)
                    })
                  );
                }
              }
            );
            try {
              await vscode.workspace.fs.writeFile(saveUri, bytes);
            } catch (error) {
              throw localFileSystemError(t('rws.writeLocalFileFailed'), saveUri, error);
            }
            const openBtn = t('rws.openBtn');
            const revealBtn = t('rws.revealInFolderBtn');
            void vscode.window
              .showInformationMessage(
                t('rws.downloadedFileMsg', {
                  name,
                  size: formatSize(bytes.length),
                  path: saveUri.fsPath
                }),
                openBtn,
                revealBtn
              )
              .then((choice) => {
                if (choice === openBtn) {
                  void vscode.commands.executeCommand('vscode.open', saveUri);
                } else if (choice === revealBtn) {
                  void vscode.commands.executeCommand('revealFileInOS', saveUri);
                }
              });
          } finally {
            cancellation.dispose();
          }
        }
      );
    } catch (error) {
      if (error instanceof KaggleError && error.kind === 'cancelled') {
        vscode.window.setStatusBarMessage(t('rws.downloadCancelledStatus'), 2000);
        return;
      }
      this.options.log(t('rws.downloadFileFailedLog', { path: remotePath, error: describeError(error) }));
      if (isConnectionError(error)) {
        this.options.connectionState.markDisconnected();
        this.options.probes.invalidate();
      }
      await this.promptFailure(
        t('rws.downloadFileFailedPrompt', { name, error: shortError(error) }),
        {
          offerUpdateUrl: isSessionError(error),
          level: 'error'
        }
      );
    }
  }

  private async downloadMultiple(
    client: JupyterClient,
    rawItems: readonly RemoteSelectionItem[]
  ): Promise<void> {
    const planned = planMultiDownloadTargets(rawItems);
    if (planned.length === 0) {
      return;
    }

    const destination = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: t('rws.downloadFolderOpenLabel'),
      defaultUri: this.defaultLocalFolder()
    });
    if (!destination || destination.length === 0) {
      return;
    }

    const rootTarget = destination[0];
    const existingNames: string[] = [];
    for (const entry of planned) {
      const targetUri = vscode.Uri.joinPath(rootTarget, ...entry.localParts);
      if (await statSafe(targetUri)) {
        existingNames.push(entry.localParts.join(path.sep));
      }
    }
    if (existingNames.length > 0) {
      const preview = existingNames.slice(0, 5).join('\n');
      const detail =
        existingNames.length > 5
          ? `${preview}\n${t('rws.moreItems', { count: existingNames.length - 5 })}`
          : preview;
      const continueBtn = t('rws.continueDownload');
      const choice = await vscode.window.showWarningMessage(
        t('rws.multiDownloadConflictConfirm', { count: existingNames.length }),
        { modal: true, detail },
        continueBtn,
        t('common.cancel')
      );
      if (choice !== continueBtn) {
        return;
      }
    }

    const concurrency = getConcurrency();
    const retryCount = getRetryCount();
    this.options.log(
      t('rws.batchDownloadLog', {
        count: planned.length,
        localPath: rootTarget.fsPath,
        concurrency,
        retries: retryCount
      })
    );

    const summary = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: t('rws.batchDownloadTitle', { count: planned.length }),
        cancellable: true
      },
      async (progress, token): Promise<DownloadSummary> => {
        const controller = new AbortController();
        const cancellation = token.onCancellationRequested(() => controller.abort());
        let lastCompleted = 0;
        const uriFor = (parts: readonly string[]) =>
          parts.length > 0 ? vscode.Uri.joinPath(rootTarget, ...parts) : rootTarget;
        try {
          return await downloadRemoteSelections({
            client,
            entries: planned.map(({ item, localParts }) => ({
              remotePath: item.path,
              relativeParts: localParts,
              type:
                item.entryType === 'directory'
                  ? 'directory'
                  : item.entryType === 'notebook'
                    ? 'notebook'
                    : 'file',
              size: item.entrySize
            })),
            concurrency,
            retryCount,
            signal: controller.signal,
            ensureDirectory: (parts) => ensureLocalDirectory(uriFor(parts)),
            writeFile: async (parts, bytes) => {
              const target = uriFor(parts);
              try {
                await vscode.workspace.fs.writeFile(target, bytes);
              } catch (error) {
                throw localFileSystemError(t('rws.writeLocalFileFailed'), target, error);
              }
            },
            formatLocalPath: (parts) => uriFor(parts).fsPath,
            onProgress: (event) => {
              if (event.phase === 'scanning') {
                progress.report({
                  message: t('rws.scanningRemoteProgress', { count: event.filesFound })
                });
                return;
              }
              const delta = Math.max(0, event.completed - lastCompleted);
              lastCompleted = event.completed;
              progress.report({
                increment: (delta * 100) / Math.max(event.total, 1),
                message: `${event.completed}/${event.total} ${remoteBasename(event.currentPath)}`
              });
            },
            log: this.options.log
          });
        } finally {
          cancellation.dispose();
        }
      }
    );

    await this.notifyDownloadSummary(summary, rootTarget);
  }

  private async notifyDownloadSummary(
    summary: DownloadSummary,
    targetDirectory: vscode.Uri
  ): Promise<void> {
    this.options.log(
      t('rws.downloadSummaryLog', {
        total: summary.total,
        downloaded: summary.downloaded,
        failed: summary.failed,
        skipped: summary.skipped,
        cancelled: String(summary.cancelled),
        sessionExpired: String(summary.sessionExpired)
      })
    );

    if (summary.sessionExpired) {
      this.options.connectionState.markDisconnected();
      this.options.probes.invalidate();
      await this.promptFailure(
        t('rws.downloadSessionExpired', {
          downloaded: summary.downloaded,
          failed: summary.failed,
          skipped: summary.skipped
        }),
        {
          offerUpdateUrl: true,
          revealUri: summary.downloaded > 0 ? targetDirectory : undefined,
          level: 'error'
        }
      );
      return;
    }

    if (summary.cancelled) {
      if (summary.downloaded > 0 || summary.failed > 0) {
        await this.promptFailure(
          t('rws.downloadCancelledSummary', {
            downloaded: summary.downloaded,
            failed: summary.failed,
            skipped: summary.skipped
          }),
          {
            revealUri: summary.downloaded > 0 ? targetDirectory : undefined,
            level: 'warning'
          }
        );
      }
      return;
    }

    const allConnectionFailed =
      summary.downloaded === 0 &&
      summary.failed > 0 &&
      summary.failures.every((failure) => isConnectionError(failure.error));

    if (summary.abortedByConnection || allConnectionFailed) {
      this.options.connectionState.markDisconnected();
      this.options.probes.invalidate();
      const headline = shortError(summary.fatalError ?? summary.failures[0]?.error);
      const prefix =
        summary.downloaded > 0
          ? t('rws.downloadInterruptedPrefix', {
              downloaded: summary.downloaded,
              failed: summary.failed,
              skipped: summary.skipped
            })
          : t('rws.downloadFailedPrefix');
      await this.promptFailure(`${prefix}: ${headline}`, {
        revealUri: summary.downloaded > 0 ? targetDirectory : undefined,
        level: 'error'
      });
      return;
    }

    if (summary.failed > 0) {
      const details = summary.failures.slice(0, 3).map((failure) => {
        const message = shortError(failure.error);
        return `${failure.remotePath}: ${message.length > 160 ? `${message.slice(0, 160)}…` : message}`;
      });
      await this.promptFailure(
        t('rws.downloadPartial', {
          downloaded: summary.downloaded,
          failed: summary.failed,
          details: details.join('\n')
        }),
        {
          revealUri: summary.downloaded > 0 ? targetDirectory : undefined,
          level: 'warning'
        }
      );
      return;
    }

    const revealBtn = t('rws.revealInFolderBtn');
    void vscode.window
      .showInformationMessage(
        t('rws.downloadedDirMsg', { count: summary.downloaded, path: targetDirectory.fsPath }),
        revealBtn
      )
      .then((choice) => {
        if (choice === revealBtn) {
          void vscode.commands.executeCommand('revealFileInOS', targetDirectory);
        }
      });
  }

  private async deleteSingle(
    client: JupyterClient,
    item: RemoteSelectionItem
  ): Promise<void> {
    const remotePath = item.path;
    const isRoot = Boolean(item.isRoot);
    const isDirectory = item.entryType === 'directory' || isRoot;

    let detail = isDirectory
      ? t('rws.deleteDirDetail', { path: remotePath })
      : t('rws.deleteFileDetail', { path: remotePath });
    if (isRoot) {
      detail += t('rws.deleteRootExtra');
    }

    const deleteBtn = t('rws.deleteBtn');
    const choice = await vscode.window.showWarningMessage(
      t('rws.deleteSinglePrompt', {
        kind: isDirectory ? t('rws.kindFolder') : t('rws.kindFile')
      }),
      { modal: true, detail },
      deleteBtn,
      t('common.cancel')
    );
    if (choice !== deleteBtn) {
      return;
    }

    this.options.log(
      t('rws.deleteLog', {
        path: remotePath,
        dirSuffix: isDirectory ? t('rws.dirSuffix') : ''
      })
    );
    await this.deleteSingleRemotePath(client, remotePath, isDirectory, getRetryCount());

    if (isRoot) {
      this.options.onMutated({ fullRefresh: true });
      vscode.window.setStatusBarMessage(
        t('rws.deletedRootStatus', { path: remotePath }),
        4000
      );
      return;
    }

    this.options.onMutated({
      invalidate: [remotePath],
      parents: [dirnameRemotePath(remotePath)]
    });
    vscode.window.setStatusBarMessage(t('rws.deletedSingleStatus', { path: remotePath }), 3000);
  }

  private async deleteMultiple(
    client: JupyterClient,
    rawItems: readonly RemoteSelectionItem[]
  ): Promise<void> {
    const items = filterOutNestedRemotePaths(rawItems);
    if (items.length === 0) {
      return;
    }

    const preview = items.slice(0, 5).map((item) => item.path).join('\n');
    const detail =
      (items.length > 5
        ? `${preview}\n${t('rws.moreItems', { count: items.length - 5 })}`
        : preview) + t('rws.deleteMultiDetailSuffix');

    const deleteBtn = t('rws.deleteBtn');
    const choice = await vscode.window.showWarningMessage(
      t('rws.deleteMultiPrompt', { count: items.length }),
      { modal: true, detail },
      deleteBtn,
      t('common.cancel')
    );
    if (choice !== deleteBtn) {
      return;
    }

    const retryCount = getRetryCount();
    const deletedPaths: string[] = [];
    const parentDirs: string[] = [];
    const failures: Array<{ path: string; error: unknown }> = [];
    let sessionExpiredError: unknown;

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: t('rws.deleteMultiTitle', { count: items.length }),
        cancellable: true
      },
      async (progress, token) => {
        const controller = new AbortController();
        const cancellation = token.onCancellationRequested(() => controller.abort());
        try {
          for (let index = 0; index < items.length; index += 1) {
            if (controller.signal.aborted) {
              break;
            }
            const item = items[index];
            progress.report({
              increment: 100 / items.length,
              message: `${index + 1}/${items.length} ${remoteBasename(item.path)}`
            });
            try {
              const isDirectory = item.entryType === 'directory' || Boolean(item.isRoot);
              this.options.log(
                t('rws.batchDeleteLog', {
                  path: item.path,
                  dirSuffix: isDirectory ? t('rws.dirSuffix') : ''
                })
              );
              await this.deleteSingleRemotePath(
                client,
                item.path,
                isDirectory,
                retryCount,
                controller.signal
              );
              deletedPaths.push(item.path);
              parentDirs.push(dirnameRemotePath(item.path));
            } catch (error) {
              if (error instanceof KaggleError && error.kind === 'cancelled') {
                break;
              }
              failures.push({ path: item.path, error });
              this.options.log(
                t('rws.deleteFailedLog', { path: item.path, error: describeError(error) })
              );
              if (isSessionError(error)) {
                sessionExpiredError = error;
                controller.abort();
                break;
              }
            }
          }
        } finally {
          cancellation.dispose();
        }
      }
    );

    if (deletedPaths.length > 0) {
      this.options.onMutated({
        invalidate: deletedPaths,
        parents: parentDirs
      });
    }

    if (sessionExpiredError) {
      this.options.connectionState.markDisconnected();
      this.options.probes.invalidate();
      await this.promptFailure(
        t('rws.deleteSessionExpired', {
          deleted: deletedPaths.length,
          failed: failures.length
        }),
        { offerUpdateUrl: true, level: 'error' }
      );
      return;
    }

    if (failures.length > 0) {
      const detailText = failures
        .slice(0, 3)
        .map((item) => `${item.path}: ${shortError(item.error)}`)
        .join('\n');
      await this.promptFailure(
        t('rws.deletePartial', {
          deleted: deletedPaths.length,
          failed: failures.length,
          details: detailText
        }),
        { level: 'warning' }
      );
      return;
    }

    vscode.window.setStatusBarMessage(
      t('rws.deletedMultiStatus', { count: deletedPaths.length }),
      3000
    );
  }

  private async deleteSingleRemotePath(
    client: JupyterClient,
    remotePath: string,
    isDirectory: boolean,
    retryCount: number,
    signal?: AbortSignal
  ): Promise<void> {
    try {
      await withRetries(
        () => client.deleteContents(remotePath, signal),
        retryCount,
        signal,
        {
          cancelMessage: t('rws.deleteCancelled'),
          onRetry: (attempt, error, delayMs) => {
            this.options.log(
              t('rws.deleteRetry', {
                delayMs,
                attempt,
                max: retryCount,
                path: remotePath,
                error: shortError(error)
              })
            );
          }
        }
      );
    } catch (error) {
      if (!isDirectory || !isNonEmptyDirectoryError(error)) {
        throw error;
      }
      this.options.log(t('rws.deleteFallbackLog', { path: remotePath }));
      await deleteRemoteTree(client, remotePath, this.options.log, retryCount, signal);
    }
  }

  private async promptFailure(
    message: string,
    options: {
      offerUpdateUrl?: boolean;
      revealUri?: vscode.Uri;
      level: 'error' | 'warning';
    }
  ): Promise<void> {
    const updateUrlBtn = t('rws.updateUrlBtn');
    const revealBtn = t('rws.revealInFolderBtn');
    const viewLogsBtn = t('common.viewLogs');
    const actions: string[] = [];
    if (options.offerUpdateUrl) {
      actions.push(updateUrlBtn);
    }
    if (options.revealUri) {
      actions.push(revealBtn);
    }
    actions.push(viewLogsBtn);

    const show =
      options.level === 'error'
        ? vscode.window.showErrorMessage
        : vscode.window.showWarningMessage;
    const choice = await show(message, ...actions);
    if (choice === updateUrlBtn) {
      await vscode.commands.executeCommand('kaggleConnector.setServerUrl');
    } else if (choice === revealBtn && options.revealUri) {
      void vscode.commands.executeCommand('revealFileInOS', options.revealUri);
    } else if (choice === viewLogsBtn) {
      this.options.showOutput();
    }
  }
}

function normalizeSelectionItems(
  rawItems: readonly RemoteSelectionItem[]
): RemoteSelectionItem[] {
  const result: RemoteSelectionItem[] = [];
  for (const item of rawItems) {
    const normalized = normalizeRemotePath(item.path);
    if (!normalized) {
      continue;
    }
    result.push({
      path: normalized,
      entryType: item.entryType,
      entrySize: item.entrySize,
      isRoot: Boolean(item.isRoot)
    });
  }
  return result;
}

function isNonEmptyDirectoryError(error: unknown): boolean {
  return (
    error instanceof KaggleError &&
    error.status === 400 &&
    /not empty/i.test(error.detail ?? error.message)
  );
}

async function prepareRemoteTarget(
  client: JupyterClient,
  target: string
): Promise<void> {
  const parent = dirnameRemotePath(target);
  if (!parent) {
    return;
  }

  try {
    const model = await client.getContents(parent);
    if (!model || typeof model !== 'object' || (model as { type?: unknown }).type !== 'directory') {
      throw new KaggleError('badRequest', t('rws.parentNotDir', { parent }));
    }
  } catch (error) {
    if (error instanceof KaggleError && error.kind === 'notFound') {
      const createBtn = t('rws.createAndContinueBtn');
      const choice = await vscode.window.showWarningMessage(
        t('rws.createParentPrompt', { parent }),
        { modal: true },
        createBtn,
        t('common.cancel')
      );
      if (choice !== createBtn) {
        throw new KaggleError('cancelled', t('rws.cancelledStatus'));
      }
      await client.ensureDirectories([parent]);
      return;
    }
    throw error;
  }
}

async function remoteExists(client: JupyterClient, remotePath: string): Promise<boolean> {
  try {
    await client.getContents(remotePath);
    return true;
  } catch (error) {
    if (error instanceof KaggleError && error.kind === 'notFound') {
      return false;
    }
    throw error;
  }
}

async function deleteRemoteTree(
  client: JupyterClient,
  remotePath: string,
  log: (message: string) => void,
  retryCount = 0,
  signal?: AbortSignal
): Promise<void> {
  const entries = await withRetries(
    () => client.listDirectory(remotePath, signal),
    retryCount,
    signal,
    { cancelMessage: t('rws.deleteCancelled') }
  );
  for (const entry of entries) {
    if (signal?.aborted) {
      throw new KaggleError('cancelled', t('rws.deleteCancelled'));
    }
    if (entry.type === 'directory') {
      await deleteRemoteTree(client, entry.path, log, retryCount, signal);
    } else {
      await withRetries(
        () => client.deleteContents(entry.path, signal),
        retryCount,
        signal,
        { cancelMessage: t('rws.deleteCancelled') }
      );
    }
  }
  await withRetries(
    () => client.deleteContents(remotePath, signal),
    retryCount,
    signal,
    { cancelMessage: t('rws.deleteCancelled') }
  );
  log(t('remoteFs.deletedDir', { path: remotePath }));
}

async function copyRemoteTree(
  client: JupyterClient,
  source: string,
  target: string,
  isDirectory: boolean,
  retryCount: number,
  signal: AbortSignal,
  progress: vscode.Progress<{ message?: string; increment?: number }>,
  log: (message: string) => void
): Promise<number> {
  if (signal.aborted) {
    throw new KaggleError('cancelled', t('rws.copyCancelled'));
  }

  const retry = <T>(label: string, action: () => Promise<T>): Promise<T> =>
    withRetries(action, retryCount, signal, {
      cancelMessage: t('rws.copyCancelled'),
      onRetry: (attempt, error, delayMs) => {
        log(
          t('rws.copyStepRetry', {
            label,
            delayMs,
            attempt,
            max: retryCount,
            error: shortError(error)
          })
        );
      }
    });

  if (isDirectory) {
    await retry(t('rws.copyStepCreateDir', { path: target }), () =>
      client.putDirectory(target, signal)
    );
    const entries = await retry(t('rws.copyStepListDir', { path: source }), () =>
      client.listDirectory(source, signal)
    );
    let files = 0;
    for (const entry of entries) {
      if (SYSTEM_ENTRIES.has(entry.name)) {
        continue;
      }
      if (signal.aborted) {
        throw new KaggleError('cancelled', t('rws.copyCancelled'));
      }
      files += await copyRemoteTree(
        client,
        entry.path,
        joinRemotePath(target, entry.name),
        entry.type === 'directory',
        retryCount,
        signal,
        progress,
        log
      );
    }
    return files;
  }

  const bytes = await retry(t('rws.copyStepReadFile', { path: source }), () =>
    client.readFile(source, signal)
  );
  await retry(t('rws.copyStepWriteFile', { path: target }), () =>
    client.putFile(target, bytes, signal)
  );
  progress.report({ message: t('rws.copiedFileProgress', { target }) });
  log(t('rws.copiedFileLog', { source, target }));
  return 1;
}

async function statSafe(uri: vscode.Uri): Promise<vscode.FileStat | undefined> {
  try {
    return await vscode.workspace.fs.stat(uri);
  } catch {
    return undefined;
  }
}

async function ensureLocalDirectory(uri: vscode.Uri): Promise<void> {
  const stat = await statSafe(uri);
  if (stat) {
    if ((stat.type & vscode.FileType.Directory) === 0) {
      throw new KaggleError('badRequest', t('rws.localPathNotDir', { path: uri.fsPath }));
    }
    return;
  }
  try {
    await vscode.workspace.fs.createDirectory(uri);
  } catch (error) {
    throw localFileSystemError(t('rws.createLocalFolderFailed'), uri, error);
  }
}

function localFileSystemError(
  action: string,
  uri: vscode.Uri,
  error: unknown
): KaggleError {
  return new KaggleError('unknown', `${action}: ${uri.fsPath}`, {
    detail: error instanceof Error ? error.message : String(error),
    hint: t('rws.localFsErrorHint'),
    cause: error
  });
}

function languageIdForRemotePath(remotePath: string): string | undefined {
  const name = remotePath.toLowerCase();
  const dot = name.lastIndexOf('.');
  const extension = dot >= 0 ? name.slice(dot + 1) : '';
  switch (extension) {
    case 'py':
      return 'python';
    case 'ipynb':
    case 'json':
      return 'json';
    case 'md':
    case 'markdown':
      return 'markdown';
    case 'yaml':
    case 'yml':
      return 'yaml';
    case 'toml':
      return 'toml';
    case 'ts':
      return 'typescript';
    case 'js':
      return 'javascript';
    case 'html':
      return 'html';
    case 'css':
      return 'css';
    case 'sh':
    case 'bash':
      return 'shellscript';
    case 'sql':
      return 'sql';
    case 'r':
      return 'r';
    case 'txt':
    case 'log':
      return 'plaintext';
    default:
      return undefined;
  }
}

