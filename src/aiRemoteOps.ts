import { createHash, getHashes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { JupyterClient, JupyterContentsEntry, SessionProbeResult } from './client';
import { AiKernelOps } from './aiKernelOps';
import {
  applyNotebookCellEdits,
  parseNotebookJson,
  serializeNotebookJson,
  summarizeNotebookCells,
  type NotebookCellEditOp,
  type NotebookCellType
} from './core/aiNotebook';
import {
  AiToolError,
  applySearchReplaceEdits,
  assertCodeExecutionAllowed,
  assertDeletableRemotePath,
  assertToolAllowed,
  clampAiMaxReadBytes,
  detectBinaryBuffer,
  resolveScopedLocalPath,
  resolveScopedRemotePath,
  sliceTextContent,
  stripNotebookOutputs,
  type AiPermissionMode,
  type AiToolName,
  type TextEditOperation
} from './core/aiPolicy';
import { isConnectionError, isSessionError, KaggleError, shortError } from './core/errors';
import {
  isExcluded,
  isSensitivePath,
  isSelectionExcluded,
  loadWorkspaceKaggleIgnore,
  mergeExcludePatterns
} from './core/exclude';
import { createRichToolResult } from './core/mcpProtocol';
import type {
  MetricsMonitorState,
  NotebookMetricsSnapshot
} from './core/notebookMetrics';
import {
  childRemoteBase,
  isInsideOrEqual,
  localRelative,
  selectionRemoteBase,
  type PathMode
} from './core/paths';
import {
  isRemoteInsideOrEqual,
  remoteBasename,
  safeLocalName
} from './core/remoteActions';
import { withRetries } from './core/retry';
import { decideUpload, UPLOAD_MTIME_TOLERANCE_MS } from './core/uploadPolicy';
import {
  dirnameRemotePath,
  displayServerUrl,
  joinRemotePath,
  normalizeRemotePath
} from './core/url';
import { downloadRemoteSelections, SYSTEM_ENTRIES } from './download';

export interface AiRuntimeSettings {
  remoteDir: string;
  permissionMode: AiPermissionMode;
  allowOutsideRemoteDir: boolean;
  allowCodeExecution?: boolean;
  maxReadBytes: number;
  pathMode: PathMode;
  exclude: string[];
  maxFileSizeMB: number;
  concurrency: number;
  skipUnchanged: boolean;
  retryCount: number;
}

export interface AiRemoteMutationEvent {
  invalidate?: readonly string[];
  parents?: readonly string[];
  fullRefresh?: boolean;
  changedPaths?: readonly string[];
  deletedPaths?: readonly string[];
  createdPaths?: readonly string[];
  workingDirTouched?: boolean;
}

export interface AiRemoteOpsDeps {
  loadServerUrl: () => Promise<string>;
  createClient: (serverUrl: string) => JupyterClient;
  probeSession: (serverUrl: string, options?: { fresh?: boolean }) => Promise<SessionProbeResult>;
  isConnected: () => boolean;
  isManuallyDisconnected?: () => boolean;
  getSettings: () => AiRuntimeSettings;
  getWorkspaceRoots: () => readonly string[];
  /**
   * Optional hooks exposing hardware & session metrics collected by
   * `NotebookMetricsManager` to `kaggle_get_metrics` / `kaggle_status`.
   */
  getMetricsState?: () => MetricsMonitorState;
  getMetricsSnapshot?: (options?: {
    refresh?: boolean;
    signal?: AbortSignal;
  }) => Promise<NotebookMetricsSnapshot | undefined>;
  /**
   * Optional hook returning a human-readable reason when the remote path has
   * unsaved edits or pending debounced uploads in an open VS Code editor.
   */
  checkRemoteEditorConflict?: (
    remotePath: string
  ) => string | undefined | Promise<string | undefined>;
  onMutated?: (event: AiRemoteMutationEvent) => void;
  onConnectionError?: (error: unknown) => void;
  log: (message: string) => void;
}

const MAX_READ_RAW_BYTES = 20 * 1024 * 1024;
const MAX_LIST_ENTRIES = 1000;
const DEFAULT_LIST_ENTRIES = 200;
const MAX_LIST_DEPTH = 5;
const MAX_COPY_FILES = 100;
const MAX_COPY_BYTES = 100 * 1024 * 1024;
const MAX_UPLOAD_WALK_DEPTH = 100;

interface RemoteContentsMeta {
  exists: boolean;
  path: string;
  name?: string;
  type?: 'file' | 'directory' | 'notebook';
  size?: number;
  lastModified?: number;
  writable?: boolean;
}

interface LocalCollectedFile {
  localPath: string;
  selectionRootPath: string;
  selectionIsDirectory: boolean;
  workspaceRoot: string;
  size: number;
  mtime: number;
}

interface LocalPlannedUpload {
  localPath: string;
  remotePath: string;
  size: number;
  mtime: number;
}

/**
 * Pure Node.js headless remote file operations service for AI / MCP tools.
 * Contains no `vscode` dependency so every tool can be fully unit tested.
 */
export class AiRemoteFileOps {
  private readonly kernelOps: AiKernelOps;

  constructor(private readonly deps: AiRemoteOpsDeps) {
    this.kernelOps = new AiKernelOps({
      loadServerUrl: deps.loadServerUrl,
      createClient: deps.createClient,
      isManuallyDisconnected: deps.isManuallyDisconnected,
      checkRemoteEditorConflict: deps.checkRemoteEditorConflict,
      onMutated: (event) => {
        deps.onMutated?.(event);
      },
      onConnectionError: deps.onConnectionError,
      log: deps.log
    });
  }

  async resetKernelSessions(): Promise<void> {
    await this.kernelOps.resetForSessionChange();
  }

  async dispose(): Promise<void> {
    await this.kernelOps.dispose();
  }

  async execute(
    toolName: AiToolName,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    const settings = this.deps.getSettings();
    const allowCodeExecution = Boolean(settings.allowCodeExecution);
    assertToolAllowed(toolName, settings.permissionMode, args);
    assertCodeExecutionAllowed(toolName, allowCodeExecution, args);

    const kernelSettings = {
      remoteDir: settings.remoteDir,
      permissionMode: settings.permissionMode,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowCodeExecution,
      maxReadBytes: settings.maxReadBytes
    };

    switch (toolName) {
      case 'kaggle_status':
        return this.status(args, signal);
      case 'kaggle_list_dir':
        if (args.pathRoot === 'kaggleInput') {
          return this.kernelOps.listInput(args, signal);
        }
        return this.listDir(args, settings, signal);
      case 'kaggle_stat':
        return this.stat(args, settings, signal);
      case 'kaggle_read_file':
        if (args.tailLines !== undefined) {
          return this.kernelOps.tailFile(
            { ...args, lines: args.tailLines },
            kernelSettings,
            signal
          );
        }
        return this.readFile(args, settings, signal);
      case 'kaggle_write_file':
        return this.writeFile(args, settings, signal);
      case 'kaggle_edit_file':
        return this.editFile(args, settings, signal);
      case 'kaggle_fs_op':
        return this.fsOp(args, settings, signal);
      case 'kaggle_search_files':
        return this.kernelOps.searchFiles(args, kernelSettings, signal);
      case 'kaggle_inspect_data':
        return this.kernelOps.inspectData(args, kernelSettings, signal);
      case 'kaggle_upload':
        if (args.dryRun === true) {
          return this.diffSync(args, settings, signal);
        }
        return this.upload(args, settings, signal);
      case 'kaggle_download':
        return this.download(args, settings, signal);
      case 'kaggle_notebook':
        return this.notebookOp(args, settings, kernelSettings, signal);
      case 'kaggle_run_code':
        return this.kernelOps.runCode(args, kernelSettings, signal);
      case 'kaggle_run_shell':
        return this.kernelOps.runShell(args, kernelSettings, signal);
      case 'kaggle_job':
        return this.jobOp(args, kernelSettings, signal);
      case 'kaggle_kernel':
        return this.kernelOp(args, kernelSettings, signal);
    }
  }

  private async fsOp(
    args: Record<string, unknown>,
    settings: AiRuntimeSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const action = requireString(args.action, 'action');
    switch (action) {
      case 'mkdir':
        return this.mkdir(args, settings, signal);
      case 'move':
        return this.move(args, settings, signal);
      case 'copy':
        return this.copy(args, settings, signal);
      case 'delete':
        return this.deletePath(args, settings, signal);
      default:
        throw new AiToolError('INVALID_ARGS', `Unsupported fs_op action "${action}".`);
    }
  }

  private async notebookOp(
    args: Record<string, unknown>,
    settings: AiRuntimeSettings,
    kernelSettings: {
      remoteDir: string;
      permissionMode: AiPermissionMode;
      allowOutsideRemoteDir: boolean;
      allowCodeExecution: boolean;
      maxReadBytes: number;
    },
    signal?: AbortSignal
  ): Promise<unknown> {
    const action = requireString(args.action, 'action');
    switch (action) {
      case 'get':
        return this.notebookGetCells(args, settings, signal);
      case 'edit':
        return this.notebookEditCell(args, settings, signal);
      case 'run':
        return this.kernelOps.runNotebookCells(args, kernelSettings, signal);
      default:
        throw new AiToolError('INVALID_ARGS', `Unsupported notebook action "${action}".`);
    }
  }

  private async jobOp(
    args: Record<string, unknown>,
    kernelSettings: {
      remoteDir: string;
      permissionMode: AiPermissionMode;
      allowOutsideRemoteDir: boolean;
      allowCodeExecution: boolean;
      maxReadBytes: number;
    },
    signal?: AbortSignal
  ): Promise<unknown> {
    const action = requireString(args.action, 'action');
    switch (action) {
      case 'start':
        return this.kernelOps.startJob(args, kernelSettings, signal);
      case 'list':
        return this.kernelOps.jobLogs({ ...args, jobId: undefined }, kernelSettings, signal);
      case 'logs':
        requireString(args.jobId, 'jobId');
        return this.kernelOps.jobLogs(args, kernelSettings, signal);
      case 'wait':
        requireString(args.jobId, 'jobId');
        return this.kernelOps.waitJob(args, kernelSettings, signal);
      case 'stop':
        return this.kernelOps.stopJob(args, signal);
      default:
        throw new AiToolError('INVALID_ARGS', `Unsupported job action "${action}".`);
    }
  }

  private async kernelOp(
    args: Record<string, unknown>,
    kernelSettings: {
      remoteDir: string;
      permissionMode: AiPermissionMode;
      allowOutsideRemoteDir: boolean;
      allowCodeExecution: boolean;
      maxReadBytes: number;
    },
    signal?: AbortSignal
  ): Promise<unknown> {
    const action = requireString(args.action, 'action');
    if (action === 'list') {
      return this.kernelOps.listKernels(signal);
    }
    if (action === 'interrupt' || action === 'restart' || action === 'shutdown') {
      return this.kernelOps.controlKernel(args, kernelSettings, signal);
    }
    throw new AiToolError('INVALID_ARGS', `Unsupported kernel action "${action}".`);
  }

  private async status(args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const settings = this.deps.getSettings();
    const allowCodeExecution = Boolean(settings.allowCodeExecution);
    const activeAiKernelId = this.kernelOps.getActiveAiKernelId();
    const metricsAvailable = Boolean(this.deps.getMetricsState?.().snapshot);
    const url = (await this.deps.loadServerUrl()) ?? '';
    const freshProbe = optionalBoolean(args.freshProbe, 'freshProbe') ?? false;
    const refreshMetrics = optionalBoolean(args.refreshMetrics, 'refreshMetrics') ?? false;
    const includeMetrics =
      (optionalBoolean(args.includeMetrics, 'includeMetrics') ?? false) || refreshMetrics;
    const workspaceRoots = [...this.deps.getWorkspaceRoots()];

    if (!url) {
      return {
        connected: false,
        urlConfigured: false,
        remoteDir: settings.remoteDir,
        permissionMode: settings.permissionMode,
        allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
        allowCodeExecution,
        maxReadBytes: clampAiMaxReadBytes(settings.maxReadBytes),
        workspaceRoots,
        activeAiKernelId,
        metricsAvailable,
        hint: 'Kaggle Jupyter URL has not been configured via kaggle-connector connect or the sidebar.'
      };
    }

    if (this.deps.isManuallyDisconnected?.()) {
      return {
        connected: false,
        urlConfigured: true,
        serverUrl: displayServerUrl(url),
        remoteDir: settings.remoteDir,
        permissionMode: settings.permissionMode,
        allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
        allowCodeExecution,
        maxReadBytes: clampAiMaxReadBytes(settings.maxReadBytes),
        workspaceRoots,
        activeAiKernelId,
        metricsAvailable: false,
        likelyExpired: false,
        error: 'Kaggle connection is manually disconnected. Reconnect via kaggle-connector connect or the sidebar.'
      };
    }

    const probe = await this.deps.probeSession(url, { fresh: freshProbe });
    this.deps.log(`[MCP] status freshProbe=${freshProbe} alive=${probe.alive}`);
    const base: Record<string, unknown> = {
      connected: probe.alive,
      urlConfigured: true,
      serverUrl: displayServerUrl(url),
      remoteDir: settings.remoteDir,
      permissionMode: settings.permissionMode,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowCodeExecution,
      maxReadBytes: clampAiMaxReadBytes(settings.maxReadBytes),
      workspaceRoots,
      activeAiKernelId,
      metricsAvailable,
      likelyExpired: probe.alive ? false : probe.likelyExpired,
      error: probe.alive ? undefined : probe.error ? shortError(probe.error) : 'Connection unavailable'
    };

    if (includeMetrics && probe.alive) {
      base.metrics = await this.getMetrics({ refresh: refreshMetrics }, signal);
    }
    return base;
  }

  private async getMetrics(
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (this.deps.isManuallyDisconnected?.()) {
      throw new AiToolError('NOT_CONNECTED', 'Kaggle connection is manually disconnected.', {
        hint: 'Run kaggle-connector connect or reconnect from the sidebar.'
      });
    }
    const url = (await this.deps.loadServerUrl()) ?? '';
    if (!url) {
      throw new AiToolError('NOT_CONNECTED', 'Kaggle Jupyter URL is not configured.', {
        hint: 'Run kaggle-connector connect or enter the Jupyter URL in the sidebar.'
      });
    }
    const refresh = optionalBoolean(args.refresh, 'refresh') ?? false;
    const snap = this.deps.getMetricsSnapshot
      ? await this.deps.getMetricsSnapshot({ refresh, signal })
      : this.deps.getMetricsState?.().snapshot;
    const monitorState = this.deps.getMetricsState?.();

    if (!snap) {
      return {
        connected: this.deps.isConnected(),
        available: false,
        status: monitorState?.status ?? 'idle',
        lastError: monitorState?.lastError,
        hint: 'No runtime metrics snapshot available yet. Confirm the Kaggle session is connected and retry with refresh: true.'
      };
    }

    const KAGGLE_MAX_SESSION_MS = 12 * 60 * 60 * 1000;
    const sessionDurationMs = snap.sessionDurationMs;
    const estimatedRemainingMs =
      typeof sessionDurationMs === 'number'
        ? Math.max(0, KAGGLE_MAX_SESSION_MS - sessionDurationMs)
        : undefined;

    this.deps.log(`[MCP] get_metrics refresh=${refresh} source=${snap.source} gpus=${snap.gpus.length}`);

    return {
      connected: this.deps.isConnected(),
      available: true,
      collectedAt: snap.collectedAt,
      source: snap.source,
      startedAt: snap.startedAt,
      sessionDurationMs,
      estimatedRemainingMs,
      kernelsCount: snap.kernelsCount,
      cpu: snap.cpu
        ? {
            percent: snap.cpu.percent,
            coresUsed: snap.cpu.coresUsed,
            limitCores: snap.cpu.limitCores,
            source: snap.cpu.source
          }
        : undefined,
      ram: snap.ram
        ? {
            workingSetBytes: snap.ram.workingSetBytes,
            limitBytes: snap.ram.limitBytes,
            freeBytes: Math.max(0, snap.ram.limitBytes - snap.ram.workingSetBytes),
            usedPercent:
              snap.ram.limitBytes > 0
                ? Number(((snap.ram.workingSetBytes / snap.ram.limitBytes) * 100).toFixed(1))
                : undefined,
            source: snap.ram.source
          }
        : undefined,
      disk: snap.disk
        ? {
            path: snap.disk.path,
            usedBytes: snap.disk.usedBytes,
            totalBytes: snap.disk.totalBytes,
            freeBytes: Math.max(0, snap.disk.totalBytes - snap.disk.usedBytes),
            usedPercent:
              snap.disk.totalBytes > 0
                ? Number(((snap.disk.usedBytes / snap.disk.totalBytes) * 100).toFixed(1))
                : undefined
          }
        : undefined,
      gpus: snap.gpus.map((gpu) => ({
        index: gpu.index,
        name: gpu.name,
        utilPercent: gpu.utilPercent,
        memUsedMiB: gpu.memUsedMiB,
        memTotalMiB: gpu.memTotalMiB,
        memFreeMiB:
          typeof gpu.memTotalMiB === 'number' && typeof gpu.memUsedMiB === 'number'
            ? Math.max(0, gpu.memTotalMiB - gpu.memUsedMiB)
            : undefined,
        tempC: gpu.tempC
      })),
      tpuDetected: Boolean(snap.tpuDetected)
    };
  }

  private async listDir(
    args: Record<string, unknown>,
    settings: AiRuntimeSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const pathRoot = optionalPathRoot(args.pathRoot);
    const inputPath = optionalString(args.path, 'path');
    const recursive = optionalBoolean(args.recursive, 'recursive') ?? false;
    const maxDepth = clampInt(
      optionalNumber(args.maxDepth, 'maxDepth'),
      recursive ? 2 : 1,
      1,
      MAX_LIST_DEPTH
    );
    const maxEntries = clampInt(
      optionalNumber(args.maxEntries, 'maxEntries'),
      DEFAULT_LIST_ENTRIES,
      1,
      MAX_LIST_ENTRIES
    );
    const includeSystem = optionalBoolean(args.includeSystem, 'includeSystem') ?? false;

    const targetPath = resolveScopedRemotePath(inputPath, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: true,
      pathRoot
    });

    return this.withClient(async (client) => {
      const results: Array<{
        name: string;
        path: string;
        type: 'directory' | 'file' | 'notebook';
        size?: number;
        lastModified?: number;
        writable?: boolean;
      }> = [];
      let truncated = false;
      let directoriesScanned = 0;

      const walk = async (dirPath: string, depth: number): Promise<void> => {
        if (truncated) {
          return;
        }
        const entries = await withRetries(
          () => client.listDirectory(dirPath, signal),
          settings.retryCount,
          signal
        );
        directoriesScanned += 1;

        for (const entry of entries) {
          if (!includeSystem && SYSTEM_ENTRIES.has(entry.name)) {
            continue;
          }
          if (results.length >= maxEntries) {
            truncated = true;
            return;
          }
          results.push({
            name: entry.name,
            path: entry.path,
            type: entry.type,
            size: entry.size,
            lastModified: entry.lastModified,
            writable: entry.writable
          });
          if (recursive && entry.type === 'directory' && depth < maxDepth) {
            await walk(entry.path, depth + 1);
            if (truncated) {
              return;
            }
          }
        }
      };

      await walk(targetPath, 1);
      this.deps.log(
        `[MCP] list_dir ${targetPath || '/'} (${results.length} entries${truncated ? ', truncated' : ''})`
      );

      return {
        path: targetPath,
        recursive,
        maxDepth: recursive ? maxDepth : 1,
        directoriesScanned,
        totalReturned: results.length,
        truncated,
        entries: results
      };
    });
  }

  private async stat(
    args: Record<string, unknown>,
    settings: AiRuntimeSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const pathRoot = optionalPathRoot(args.pathRoot);
    const inputPath = requireString(args.path, 'path');
    const targetPath = resolveScopedRemotePath(inputPath, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: false,
      pathRoot
    });

    return this.withClient(async (client) => {
      const meta = await fetchRemoteMeta(client, targetPath, settings.retryCount, signal);
      this.deps.log(`[MCP] stat ${targetPath} exists=${meta.exists}`);
      return meta;
    });
  }

  private async readFile(
    args: Record<string, unknown>,
    settings: AiRuntimeSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const pathRoot = optionalPathRoot(args.pathRoot);
    const inputPath = requireString(args.path, 'path');
    const startLine = optionalPositiveInt(args.startLine, 'startLine');
    const endLine = optionalPositiveInt(args.endLine, 'endLine');
    const requestedMaxBytes = optionalPositiveInt(args.maxBytes, 'maxBytes');
    const stripOutputs = optionalBoolean(args.stripOutputs, 'stripOutputs') ?? true;

    const maxReadBytes = clampAiMaxReadBytes(settings.maxReadBytes);
    const effectiveMaxBytes =
      requestedMaxBytes !== undefined
        ? Math.min(Math.max(1024, requestedMaxBytes), maxReadBytes)
        : maxReadBytes;

    const targetPath = resolveScopedRemotePath(inputPath, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: false,
      pathRoot
    });

    return this.withClient(async (client) => {
      const meta = await fetchRemoteMeta(client, targetPath, settings.retryCount, signal);
      if (!meta.exists) {
        throw new KaggleError('notFound', `Remote file not found: ${targetPath}`);
      }
      if (meta.type === 'directory') {
        throw new AiToolError('INVALID_ARGS', `"${targetPath}" is a directory; use kaggle_list_dir instead.`);
      }
      if (detectBinaryBuffer(new Uint8Array(0), targetPath)) {
        throw new AiToolError('BINARY_FILE', `"${targetPath}" is a binary file and cannot be read as text.`, {
          hint: 'Use kaggle_download to download this file into the local workspace.',
          details: { path: targetPath, size: meta.size }
        });
      }
      if (typeof meta.size === 'number' && meta.size > MAX_READ_RAW_BYTES) {
        throw new AiToolError(
          'TOO_LARGE',
          `Remote file "${targetPath}" is too large (${meta.size} bytes, limit ${MAX_READ_RAW_BYTES} bytes).`,
          {
            hint: 'Use kaggle_download to download large files to the local workspace before inspecting.',
            details: { path: targetPath, size: meta.size, limitBytes: MAX_READ_RAW_BYTES }
          }
        );
      }

      const bytes = await withRetries(
        () => client.readFile(targetPath, signal),
        settings.retryCount,
        signal
      );
      if (detectBinaryBuffer(bytes, targetPath)) {
        throw new AiToolError('BINARY_FILE', `"${targetPath}" contains binary data and cannot be read as text.`, {
          hint: 'Use kaggle_download to download this file into the local workspace.',
          details: { path: targetPath, size: bytes.length }
        });
      }

      let text = bytes.toString('utf8');
      let strippedOutputs: boolean | undefined;
      let strippedOutputsCount: number | undefined;
      let warning: string | undefined;

      const isNotebook = meta.type === 'notebook' || /\.ipynb$/i.test(targetPath);
      if (isNotebook && stripOutputs) {
        const stripped = stripNotebookOutputs(text);
        text = stripped.text;
        strippedOutputs = stripped.stripped;
        strippedOutputsCount = stripped.strippedOutputsCount;
        warning = stripped.warning;
      }

      const sliced = sliceTextContent(text, {
        startLine,
        endLine,
        maxBytes: effectiveMaxBytes
      });

      this.deps.log(
        `[MCP] read_file ${targetPath} lines=${sliced.startLine}-${sliced.endLine}/${sliced.totalLines} (${sliced.returnedBytes} B)`
      );

      return {
        path: targetPath,
        type: meta.type ?? (isNotebook ? 'notebook' : 'file'),
        size: meta.size ?? bytes.length,
        lastModified: meta.lastModified,
        ...sliced,
        strippedOutputs,
        strippedOutputsCount,
        warning
      };
    });
  }

  private async writeFile(
    args: Record<string, unknown>,
    settings: AiRuntimeSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const pathRoot = optionalPathRoot(args.pathRoot);
    const inputPath = requireString(args.path, 'path');
    if (typeof args.content !== 'string') {
      throw new AiToolError('INVALID_ARGS', 'content must be a string.');
    }
    const content = args.content;
    const overwrite = optionalBoolean(args.overwrite, 'overwrite') ?? false;
    const createParents = optionalBoolean(args.createParents, 'createParents') ?? true;
    const expectedMtime = optionalNumber(args.expectedMtime, 'expectedMtime');

    const targetPath = resolveScopedRemotePath(inputPath, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: false,
      pathRoot
    });

    await this.assertNoEditorConflict(targetPath);

    const payloadText =
      /\.ipynb$/i.test(targetPath) && content.trim() === ''
        ? `${JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }, null, 2)}\n`
        : content;
    const bytes = Buffer.from(payloadText, 'utf8');

    const maxBytes = settings.maxFileSizeMB > 0 ? settings.maxFileSizeMB * 1024 * 1024 : 0;
    if (maxBytes > 0 && bytes.length > maxBytes) {
      throw new AiToolError(
        'TOO_LARGE',
        `Write payload size (${bytes.length} bytes) exceeds limit (${settings.maxFileSizeMB} MB).`,
        { details: { bytes: bytes.length, maxFileSizeMB: settings.maxFileSizeMB } }
      );
    }

    return this.withClient(async (client) => {
      const existing = await fetchRemoteMeta(client, targetPath, settings.retryCount, signal);
      if (existing.exists) {
        if (existing.type === 'directory') {
          throw new AiToolError('CONFLICT', `Remote path "${targetPath}" already exists and is a directory.`);
        }
        if (!overwrite) {
          throw new AiToolError(
            'CONFLICT',
            `Remote file "${targetPath}" already exists and overwrite is false.`,
            {
              hint: 'Pass overwrite: true to replace it, or use kaggle_edit_file for targeted changes.',
              details: { path: targetPath, lastModified: existing.lastModified }
            }
          );
        }
        if (
          expectedMtime !== undefined &&
          existing.lastModified !== undefined &&
          Math.abs(existing.lastModified - expectedMtime) > 1
        ) {
          throw new AiToolError(
            'CONFLICT',
            `Remote file "${targetPath}" was modified (expectedMtime=${expectedMtime}, actual=${existing.lastModified}).`,
            { hint: 'Call kaggle_read_file to read the latest version before writing.' }
          );
        }
      }

      const parent = dirnameRemotePath(targetPath);
      if (parent && createParents) {
        await withRetries(
          () => client.ensureDirectories([parent], signal),
          settings.retryCount,
          signal
        );
      }

      await withRetries(
        () => client.putFile(targetPath, bytes, signal),
        settings.retryCount,
        signal
      );

      const updated = await fetchRemoteMeta(client, targetPath, 0, signal).catch(() => undefined);
      this.deps.log(`[MCP] write_file ${targetPath} (${bytes.length} B, overwrite=${existing.exists})`);
      this.deps.onMutated?.({
        parents: [parent],
        changedPaths: existing.exists ? [targetPath] : undefined,
        createdPaths: existing.exists ? undefined : [targetPath],
        workingDirTouched: true
      });

      return {
        ok: true,
        path: targetPath,
        bytesWritten: bytes.length,
        overwritten: existing.exists,
        lastModified: updated?.lastModified
      };
    });
  }

  private async editFile(
    args: Record<string, unknown>,
    settings: AiRuntimeSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const pathRoot = optionalPathRoot(args.pathRoot);
    const inputPath = requireString(args.path, 'path');
    const expectedMtime = optionalNumber(args.expectedMtime, 'expectedMtime');

    const edits = parseEditOperations(args);
    const targetPath = resolveScopedRemotePath(inputPath, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: false,
      pathRoot
    });

    await this.assertNoEditorConflict(targetPath);

    return this.withClient(async (client) => {
      const meta = await fetchRemoteMeta(client, targetPath, settings.retryCount, signal);
      if (!meta.exists) {
        throw new KaggleError('notFound', `Remote file not found: ${targetPath}`);
      }
      if (meta.type === 'directory') {
        throw new AiToolError('INVALID_ARGS', `"${targetPath}" is a directory and cannot be edited.`);
      }
      if (
        expectedMtime !== undefined &&
        meta.lastModified !== undefined &&
        Math.abs(meta.lastModified - expectedMtime) > 1
      ) {
        throw new AiToolError(
          'CONFLICT',
          `Remote file "${targetPath}" was modified (expectedMtime=${expectedMtime}, actual=${meta.lastModified}).`,
          { hint: 'Call kaggle_read_file to read the latest version before editing.' }
        );
      }

      const rawBytes = await withRetries(
        () => client.readFile(targetPath, signal),
        settings.retryCount,
        signal
      );
      if (detectBinaryBuffer(rawBytes, targetPath)) {
        throw new AiToolError('BINARY_FILE', `"${targetPath}" is a binary file and cannot be edited as text.`);
      }

      const original = rawBytes.toString('utf8');
      const applied = applySearchReplaceEdits(original, edits);
      const nextBytes = Buffer.from(applied.content, 'utf8');

      await withRetries(
        () => client.putFile(targetPath, nextBytes, signal),
        settings.retryCount,
        signal
      );

      const updated = await fetchRemoteMeta(client, targetPath, 0, signal).catch(() => undefined);
      this.deps.log(
        `[MCP] edit_file ${targetPath} (${applied.totalReplacements} replacements, ${rawBytes.length} -> ${nextBytes.length} B)`
      );
      this.deps.onMutated?.({
        parents: [dirnameRemotePath(targetPath)],
        changedPaths: [targetPath]
      });

      return {
        ok: true,
        path: targetPath,
        totalReplacements: applied.totalReplacements,
        editSummaries: applied.editSummaries,
        bytesBefore: rawBytes.length,
        bytesAfter: nextBytes.length,
        lastModified: updated?.lastModified
      };
    });
  }

  private async mkdir(
    args: Record<string, unknown>,
    settings: AiRuntimeSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const pathRoot = optionalPathRoot(args.pathRoot);
    const inputPath = requireString(args.path, 'path');
    const targetPath = resolveScopedRemotePath(inputPath, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: false,
      pathRoot
    });

    return this.withClient(async (client) => {
      const existing = await fetchRemoteMeta(client, targetPath, settings.retryCount, signal);
      if (existing.exists && existing.type !== 'directory') {
        throw new AiToolError('CONFLICT', `Remote path "${targetPath}" already exists and is not a directory.`);
      }
      if (!existing.exists) {
        await withRetries(
          () => client.ensureDirectories([targetPath], signal),
          settings.retryCount,
          signal
        );
      }

      this.deps.log(`[MCP] mkdir ${targetPath} (created=${!existing.exists})`);
      this.deps.onMutated?.({
        parents: [dirnameRemotePath(targetPath)],
        createdPaths: existing.exists ? undefined : [targetPath],
        workingDirTouched: true
      });

      return {
        ok: true,
        path: targetPath,
        created: !existing.exists
      };
    });
  }

  private async move(
    args: Record<string, unknown>,
    settings: AiRuntimeSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const pathRoot = optionalPathRoot(args.pathRoot);
    const fromInput = requireString(args.from, 'from');
    const toInput = requireString(args.to, 'to');
    const overwrite = optionalBoolean(args.overwrite, 'overwrite') ?? false;
    const createParents = optionalBoolean(args.createParents, 'createParents') ?? true;

    const from = resolveScopedRemotePath(fromInput, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: false,
      pathRoot
    });
    const to = resolveScopedRemotePath(toInput, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: false,
      pathRoot
    });

    if (from === to) {
      return { ok: true, from, to, unchanged: true };
    }
    if (settings.remoteDir && from === normalizeRemotePath(settings.remoteDir)) {
      throw new AiToolError('OUT_OF_SCOPE', `Moving the working directory root "${from}" is forbidden.`);
    }

    await this.assertNoEditorConflict(from);
    await this.assertNoEditorConflict(to);

    return this.withClient(async (client) => {
      const sourceMeta = await fetchRemoteMeta(client, from, settings.retryCount, signal);
      if (!sourceMeta.exists) {
        throw new KaggleError('notFound', `Source path not found: ${from}`);
      }
      if (sourceMeta.type === 'directory' && isRemoteInsideOrEqual(from, to)) {
        throw new AiToolError('INVALID_ARGS', `Cannot move directory "${from}" into itself ("${to}").`);
      }

      const targetMeta = await fetchRemoteMeta(client, to, settings.retryCount, signal);
      if (targetMeta.exists) {
        if (!overwrite) {
          throw new AiToolError('CONFLICT', `Destination path "${to}" already exists and overwrite is false.`);
        }
        assertToolAllowed('kaggle_fs_op', settings.permissionMode, { action: 'delete' });
        assertDeletableRemotePath(to, settings.remoteDir);
        await deleteRemotePath(
          client,
          to,
          targetMeta.type === 'directory',
          settings.retryCount,
          this.deps.log,
          signal
        );
      }

      const targetParent = dirnameRemotePath(to);
      if (targetParent && createParents) {
        await withRetries(
          () => client.ensureDirectories([targetParent], signal),
          settings.retryCount,
          signal
        );
      }

      await withRetries(
        () => client.renameContents(from, to, signal),
        settings.retryCount,
        signal
      );

      this.deps.log(`[MCP] move ${from} -> ${to}`);
      this.deps.onMutated?.({
        invalidate: [from],
        parents: [dirnameRemotePath(from), targetParent],
        deletedPaths: [from],
        createdPaths: [to]
      });

      return {
        ok: true,
        from,
        to,
        type: sourceMeta.type,
        overwritten: targetMeta.exists
      };
    });
  }

  private async copy(
    args: Record<string, unknown>,
    settings: AiRuntimeSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const pathRoot = optionalPathRoot(args.pathRoot);
    const fromInput = requireString(args.from, 'from');
    const toInput = requireString(args.to, 'to');
    const overwrite = optionalBoolean(args.overwrite, 'overwrite') ?? false;
    const createParents = optionalBoolean(args.createParents, 'createParents') ?? true;

    const from = resolveScopedRemotePath(fromInput, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: false,
      pathRoot
    });
    const to = resolveScopedRemotePath(toInput, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: false,
      pathRoot
    });

    if (from === to) {
      throw new AiToolError('INVALID_ARGS', 'Source and destination paths are identical.');
    }

    await this.assertNoEditorConflict(to);

    return this.withClient(async (client) => {
      const sourceMeta = await fetchRemoteMeta(client, from, settings.retryCount, signal);
      if (!sourceMeta.exists) {
        throw new KaggleError('notFound', `Source path not found: ${from}`);
      }
      if (sourceMeta.type === 'directory' && isRemoteInsideOrEqual(from, to)) {
        throw new AiToolError('INVALID_ARGS', `Cannot copy directory "${from}" into itself ("${to}").`);
      }

      const targetMeta = await fetchRemoteMeta(client, to, settings.retryCount, signal);
      if (targetMeta.exists) {
        if (!overwrite) {
          throw new AiToolError('CONFLICT', `Destination path "${to}" already exists and overwrite is false.`);
        }
        assertToolAllowed('kaggle_fs_op', settings.permissionMode, { action: 'delete' });
        assertDeletableRemotePath(to, settings.remoteDir);
        await deleteRemotePath(
          client,
          to,
          targetMeta.type === 'directory',
          settings.retryCount,
          this.deps.log,
          signal
        );
      }

      const targetParent = dirnameRemotePath(to);
      if (targetParent && createParents) {
        await withRetries(
          () => client.ensureDirectories([targetParent], signal),
          settings.retryCount,
          signal
        );
      }

      const stats = { filesCopied: 0, bytesCopied: 0 };
      try {
        await copyRemoteTreeBounded(
          client,
          from,
          to,
          sourceMeta.type === 'directory',
          settings.retryCount,
          stats,
          signal
        );
      } catch (error) {
        // Best-effort cleanup of partial copy.
        try {
          await deleteRemotePath(
            client,
            to,
            sourceMeta.type === 'directory',
            0,
            this.deps.log
          );
        } catch {
          // Ignore cleanup errors.
        }
        throw error;
      }

      this.deps.log(
        `[MCP] copy ${from} -> ${to} (${stats.filesCopied} files, ${stats.bytesCopied} B)`
      );
      this.deps.onMutated?.({
        parents: [targetParent],
        createdPaths: [to]
      });

      return {
        ok: true,
        from,
        to,
        type: sourceMeta.type,
        filesCopied: stats.filesCopied,
        bytesCopied: stats.bytesCopied
      };
    });
  }

  private async deletePath(
    args: Record<string, unknown>,
    settings: AiRuntimeSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const pathRoot = optionalPathRoot(args.pathRoot);
    const inputPath = requireString(args.path, 'path');
    const recursive = optionalBoolean(args.recursive, 'recursive') ?? false;

    const targetPath = resolveScopedRemotePath(inputPath, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: false,
      pathRoot
    });

    assertDeletableRemotePath(targetPath, settings.remoteDir);
    await this.assertNoEditorConflict(targetPath);

    return this.withClient(async (client) => {
      const meta = await fetchRemoteMeta(client, targetPath, settings.retryCount, signal);
      if (!meta.exists) {
        throw new KaggleError('notFound', `Remote path not found: ${targetPath}`);
      }

      const isDirectory = meta.type === 'directory';
      if (isDirectory && !recursive) {
        const entries = await withRetries(
          () => client.listDirectory(targetPath, signal),
          settings.retryCount,
          signal
        );
        if (entries.length > 0) {
          throw new AiToolError(
            'CONFLICT',
            `Directory "${targetPath}" is not empty (${entries.length} entries); deletion blocked.`,
            {
              hint: 'Pass recursive: true to confirm recursive deletion of the directory and its contents.',
              details: { path: targetPath, childCount: entries.length }
            }
          );
        }
      }

      await deleteRemotePath(
        client,
        targetPath,
        isDirectory,
        settings.retryCount,
        this.deps.log,
        signal
      );

      this.deps.log(`[MCP] delete ${targetPath}${isDirectory ? ' (dir)' : ''}`);
      this.deps.onMutated?.({
        invalidate: [targetPath],
        parents: [dirnameRemotePath(targetPath)],
        deletedPaths: [targetPath]
      });

      return {
        ok: true,
        path: targetPath,
        type: meta.type,
        recursive
      };
    });
  }

  private async upload(
    args: Record<string, unknown>,
    settings: AiRuntimeSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    if (!Array.isArray(args.localPaths) || args.localPaths.length === 0) {
      throw new AiToolError('INVALID_ARGS', 'localPaths must be a non-empty array of strings.');
    }
    const rawLocalPaths: string[] = [];
    for (const item of args.localPaths) {
      if (typeof item !== 'string' || !item.trim()) {
        throw new AiToolError('INVALID_ARGS', 'Every item in localPaths must be a non-empty string.');
      }
      rawLocalPaths.push(item);
    }

    const pathRoot = optionalPathRoot(args.pathRoot);
    const remoteTargetInput = optionalString(args.remoteTargetDir, 'remoteTargetDir');
    const targetRemoteDir = resolveScopedRemotePath(remoteTargetInput, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: true,
      pathRoot
    });

    const pathModeRaw = optionalString(args.pathMode, 'pathMode');
    if (
      pathModeRaw !== undefined &&
      pathModeRaw !== 'workspaceRelative' &&
      pathModeRaw !== 'basename'
    ) {
      throw new AiToolError('INVALID_ARGS', 'pathMode must be "workspaceRelative" or "basename".');
    }
    const pathMode: PathMode = pathModeRaw ?? settings.pathMode;
    const skipUnchanged =
      optionalBoolean(args.skipUnchanged, 'skipUnchanged') ?? settings.skipUnchanged;
    const conflictPolicyRaw = optionalString(args.conflictPolicy, 'conflictPolicy') ?? 'skipNewer';
    if (
      conflictPolicyRaw !== 'skipNewer' &&
      conflictPolicyRaw !== 'overwrite' &&
      conflictPolicyRaw !== 'fail'
    ) {
      throw new AiToolError('INVALID_ARGS', 'conflictPolicy must be "skipNewer", "overwrite", or "fail".');
    }
    const extraExcludeGlobs = optionalStringArray(args.excludeGlobs, 'excludeGlobs', 50);

    const workspaceRoots = this.deps.getWorkspaceRoots();
    const resolvedSelections: Array<{
      localPath: string;
      workspaceRoot: string;
      isDirectory: boolean;
    }> = [];
    const seenSelectionPaths = new Set<string>();
    const failures: Array<{ localPath: string; remotePath?: string; error: string }> = [];
    let skipped = 0;

    for (const rawLocal of rawLocalPaths) {
      const scoped = await resolveScopedLocalPath(rawLocal, workspaceRoots, (p) => fs.realpath(p));
      if (seenSelectionPaths.has(scoped.resolvedPath)) {
        continue;
      }
      seenSelectionPaths.add(scoped.resolvedPath);

      let stat;
      try {
        stat = await fs.lstat(scoped.resolvedPath);
      } catch (error) {
        failures.push({
          localPath: scoped.resolvedPath,
          error: `Failed to read local path: ${error instanceof Error ? error.message : String(error)}`
        });
        continue;
      }

      if (stat.isSymbolicLink()) {
        skipped += 1;
        continue;
      }
      if (!stat.isDirectory() && !stat.isFile()) {
        skipped += 1;
        continue;
      }

      resolvedSelections.push({
        localPath: scoped.resolvedPath,
        workspaceRoot: scoped.workspaceRoot,
        isDirectory: stat.isDirectory()
      });
    }

    // Directly selected files take precedence over files discovered inside selected folders.
    resolvedSelections.sort((a, b) => {
      const order = Number(a.isDirectory) - Number(b.isDirectory);
      return order !== 0 ? order : a.localPath.localeCompare(b.localPath);
    });

    const collectedFiles = await collectLocalUploads(
      resolvedSelections, settings.exclude, extraExcludeGlobs, failures,
      (count) => { skipped += count; }, (message) => this.deps.log(message), signal
    );

    // Plan remote paths and check size/collisions.
    const uniqueFiles = new Map<string, LocalCollectedFile>();
    for (const file of collectedFiles) {
      if (!uniqueFiles.has(file.localPath)) {
        uniqueFiles.set(file.localPath, file);
      }
    }

    const plans: LocalPlannedUpload[] = [];
    const remoteOwners = new Map<string, string>();
    const maxBytes = settings.maxFileSizeMB > 0 ? settings.maxFileSizeMB * 1024 * 1024 : 0;

    for (const file of uniqueFiles.values()) {
      const base = selectionRemoteBase({
        localPath: file.selectionRootPath,
        isDirectory: file.selectionIsDirectory,
        workspaceRoot: file.workspaceRoot,
        mode: pathMode
      });
      const relative = file.selectionIsDirectory
        ? childRemoteBase(base, file.selectionRootPath, file.localPath)
        : base;
      const remotePath = joinRemotePath(targetRemoteDir, relative);
      if (!remotePath) {
        failures.push({ localPath: file.localPath, error: 'Computed remote path is empty' });
        continue;
      }
      if (
        !settings.allowOutsideRemoteDir &&
        settings.remoteDir &&
        !isRemoteInsideOrEqual(settings.remoteDir, remotePath)
      ) {
        failures.push({
          localPath: file.localPath,
          remotePath,
          error: `Target path is outside the allowed working directory "${settings.remoteDir}"`
        });
        continue;
      }
      if (maxBytes > 0 && file.size > maxBytes) {
        failures.push({
          localPath: file.localPath,
          remotePath,
          error: `File size exceeds limit (${settings.maxFileSizeMB} MB)`
        });
        continue;
      }
      const owner = remoteOwners.get(remotePath);
      if (owner) {
        failures.push({
          localPath: file.localPath,
          remotePath,
          error: `Remote path conflict: already mapped by ${owner}`
        });
        continue;
      }
      const editorConflict = await this.deps.checkRemoteEditorConflict?.(remotePath);
      if (editorConflict) {
        failures.push({
          localPath: file.localPath,
          remotePath,
          error: editorConflict
        });
        continue;
      }
      remoteOwners.set(remotePath, file.localPath);
      plans.push({
        localPath: file.localPath,
        remotePath,
        size: file.size,
        mtime: file.mtime
      });
    }

    if (plans.length === 0) {
      return {
        ok: failures.length === 0,
        remoteTargetDir: targetRemoteDir,
        total: failures.length + skipped,
        uploaded: 0,
        unchanged: 0,
        skippedNewer: 0,
        skipped,
        failed: failures.length,
        failures
      };
    }

    return this.withClient(async (client) => {
      const toUpload: LocalPlannedUpload[] = [];
      const unchanged: LocalPlannedUpload[] = [];
      const remoteNewer: LocalPlannedUpload[] = [];
      const detectRemoteNewer = conflictPolicyRaw !== 'overwrite';

      if (!skipUnchanged && !detectRemoteNewer) {
        toUpload.push(...plans);
      } else {
        const dirCache = new Map<string, Map<string, JupyterContentsEntry> | null>();
        for (const plan of plans) {
          if (signal?.aborted) {
            throw new KaggleError('cancelled', 'Upload cancelled');
          }
          const dir = dirnameRemotePath(plan.remotePath);
          if (!dirCache.has(dir)) {
            try {
              const entries = await client.listDirectory(dir, signal, { hash: true });
              dirCache.set(dir, new Map(entries.map((entry) => [entry.name, entry])));
            } catch (error) {
              if (isSessionError(error) || (error instanceof KaggleError && error.kind === 'cancelled')) {
                throw error;
              }
              if (error instanceof KaggleError && error.kind === 'notFound') {
                dirCache.set(dir, new Map());
              } else {
                dirCache.set(dir, null);
              }
            }
          }

          const entries = dirCache.get(dir) ?? null;
          if (!entries) {
            toUpload.push(plan);
            continue;
          }
          const remote = entries.get(remoteBasename(plan.remotePath));
          if (!remote) {
            toUpload.push(plan);
            continue;
          }

          const clockOffsetMs = client.getClockOffsetMs();
          const remoteMtime =
            typeof remote.lastModified === 'number'
              ? remote.lastModified - clockOffsetMs
              : undefined;
          const mtimeSuggestsUnchanged =
            remoteMtime === undefined || remoteMtime >= plan.mtime - UPLOAD_MTIME_TOLERANCE_MS;

          let localHash: string | undefined;
          if (
            remote.hash &&
            remote.hashAlgorithm &&
            (remote.size === undefined || remote.size === plan.size) &&
            mtimeSuggestsUnchanged
          ) {
            localHash = await hashLocalDiskFile(plan.localPath, remote.hashAlgorithm).catch(
              () => undefined
            );
          }

          const decision = decideUpload({
            localSize: plan.size,
            localMtime: plan.mtime,
            remote,
            localHash,
            clockOffsetMs
          });

          if (decision === 'unchanged') {
            if (skipUnchanged) {
              unchanged.push(plan);
            } else {
              toUpload.push(plan);
            }
          } else if (decision === 'remoteNewer') {
            if (detectRemoteNewer) {
              remoteNewer.push(plan);
            } else {
              toUpload.push(plan);
            }
          } else if (decision === 'remoteIsDirectory') {
            failures.push({
              localPath: plan.localPath,
              remotePath: plan.remotePath,
              error: `A directory already exists at remote path: ${plan.remotePath}`
            });
          } else {
            toUpload.push(plan);
          }
        }
      }

      if (remoteNewer.length > 0 && conflictPolicyRaw === 'fail') {
        throw new AiToolError(
          'CONFLICT',
          `${remoteNewer.length} remote file(s) are newer than local; upload aborted by conflictPolicy="fail".`,
          {
            hint: 'Pass conflictPolicy="overwrite" to overwrite or conflictPolicy="skipNewer" to skip.',
            details: { remoteNewerPaths: remoteNewer.map((item) => item.remotePath) }
          }
        );
      }

      let uploaded = 0;
      const uploadedPaths: string[] = [];

      if (toUpload.length > 0) {
        const dirs = [
          ...new Set(toUpload.map((plan) => dirnameRemotePath(plan.remotePath)).filter(Boolean))
        ];
        if (dirs.length > 0) {
          await withRetries(
            () => client.ensureDirectories(dirs, signal),
            settings.retryCount,
            signal
          );
        }

        const controller = new AbortController();
        const onExternalAbort = () => controller.abort();
        if (signal) {
          if (signal.aborted) {
            controller.abort();
          } else {
            signal.addEventListener('abort', onExternalAbort, { once: true });
          }
        }

        let fatalSessionError: unknown;
        try {
          const largest = toUpload.reduce((max, p) => Math.max(max, p.size), 0);
          const sizeLimit = largest > 50 * 1024 * 1024 ? 1 : largest > 20 * 1024 * 1024 ? 2 : settings.concurrency;
          const workerCount = Math.max(1, Math.min(settings.concurrency, sizeLimit, toUpload.length));
          let cursor = 0;

          const workers = Array.from({ length: workerCount }, async () => {
            while (!controller.signal.aborted) {
              const index = cursor;
              cursor += 1;
              if (index >= toUpload.length) {
                return;
              }
              const plan = toUpload[index];
              try {
                const bytes = await fs.readFile(plan.localPath);
                await withRetries(
                  () => client.putFile(plan.remotePath, bytes, controller.signal),
                  settings.retryCount,
                  controller.signal
                );
                uploaded += 1;
                uploadedPaths.push(plan.remotePath);
              } catch (error) {
                if (error instanceof KaggleError && error.kind === 'cancelled') {
                  return;
                }
                if (isSessionError(error)) {
                  fatalSessionError ??= error;
                  controller.abort();
                  return;
                }
                failures.push({
                  localPath: plan.localPath,
                  remotePath: plan.remotePath,
                  error: shortError(error)
                });
              }
            }
          });

          await Promise.all(workers);
        } finally {
          signal?.removeEventListener('abort', onExternalAbort);
        }

        if (fatalSessionError) {
          throw fatalSessionError;
        }
      }

      if (uploaded > 0) {
        this.deps.onMutated?.({
          fullRefresh: true,
          changedPaths: uploadedPaths,
          workingDirTouched: true
        });
      }

      this.deps.log(
        `[MCP] upload -> ${targetRemoteDir} (uploaded=${uploaded}, unchanged=${unchanged.length}, skippedNewer=${remoteNewer.length}, failed=${failures.length})`
      );

      return {
        ok: failures.length === 0,
        remoteTargetDir: targetRemoteDir,
        total: plans.length + skipped,
        uploaded,
        unchanged: unchanged.length,
        skippedNewer: remoteNewer.length,
        skipped: skipped + unchanged.length + remoteNewer.length,
        failed: failures.length,
        uploadedPaths,
        failures
      };
    });
  }

  private async download(
    args: Record<string, unknown>,
    settings: AiRuntimeSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const pathRoot = optionalPathRoot(args.pathRoot);
    const remoteInput = requireString(args.remotePath, 'remotePath');
    const localInput = requireString(args.localPath, 'localPath');
    const overwrite = optionalBoolean(args.overwrite, 'overwrite') ?? false;

    const remotePath = resolveScopedRemotePath(remoteInput, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: false,
      pathRoot
    });

    const workspaceRoots = this.deps.getWorkspaceRoots();
    const scopedLocal = await resolveScopedLocalPath(localInput, workspaceRoots, (p) =>
      fs.realpath(p)
    );

    return this.withClient(async (client) => {
      const meta = await fetchRemoteMeta(client, remotePath, settings.retryCount, signal);
      if (!meta.exists) {
        throw new KaggleError('notFound', `Remote path not found: ${remotePath}`);
      }

      if (meta.type !== 'directory') {
        let finalLocalPath = scopedLocal.resolvedPath;
        const existingStat = await statLocalSafe(finalLocalPath);
        if (existingStat?.isDirectory()) {
          finalLocalPath = path.join(
            finalLocalPath,
            safeLocalName(remoteBasename(remotePath) || 'download')
          );
          await resolveScopedLocalPath(finalLocalPath, workspaceRoots, (p) => fs.realpath(p));
        }
        const finalStat = await statLocalSafe(finalLocalPath);
        if (finalStat) {
          if (finalStat.isDirectory()) {
            throw new AiToolError('CONFLICT', `Local destination already exists and is a directory: ${finalLocalPath}`);
          }
          if (!overwrite) {
            throw new AiToolError(
              'CONFLICT',
              `Local file already exists and overwrite is false: ${finalLocalPath}`,
              { hint: 'Pass overwrite: true to overwrite.' }
            );
          }
        }

        const bytes = await withRetries(
          () =>
            client.downloadFile(remotePath, {
              signal,
              type: meta.type,
              sizeHint: meta.size
            }),
          settings.retryCount,
          signal
        );
        await fs.mkdir(path.dirname(finalLocalPath), { recursive: true });
        await fs.writeFile(finalLocalPath, bytes);

        this.deps.log(`[MCP] download file ${remotePath} -> ${finalLocalPath} (${bytes.length} B)`);
        return {
          ok: true,
          remotePath,
          localPath: finalLocalPath,
          type: meta.type,
          bytesDownloaded: bytes.length
        };
      }

      // Directory download
      const existingDirStat = await statLocalSafe(scopedLocal.resolvedPath);
      if (existingDirStat && !existingDirStat.isDirectory()) {
        throw new AiToolError(
          'CONFLICT',
          `Local destination already exists and is not a directory: ${scopedLocal.resolvedPath}`
        );
      }
      if (existingDirStat && !overwrite) {
        const existingChildren = await fs.readdir(scopedLocal.resolvedPath);
        if (existingChildren.length > 0) {
          throw new AiToolError(
            'CONFLICT',
            `Local destination directory is not empty and overwrite is false: ${scopedLocal.resolvedPath}`,
            { hint: 'Pass overwrite: true to overwrite existing files.' }
          );
        }
      }

      const controller = new AbortController();
      const onExternalAbort = () => controller.abort();
      if (signal) {
        if (signal.aborted) {
          controller.abort();
        } else {
          signal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }

      const summary = await (async () => {
        try {
          return await downloadRemoteSelections({
            client,
            entries: [{ remotePath, relativeParts: [], type: 'directory' }],
            concurrency: settings.concurrency,
            retryCount: settings.retryCount,
            signal: controller.signal,
            ensureDirectory: async (parts) => {
              const dir = path.join(scopedLocal.resolvedPath, ...parts);
              if (!isInsideOrEqual(scopedLocal.workspaceRoot, dir)) {
                throw new AiToolError('OUT_OF_SCOPE', `Local download directory is outside workspace: ${dir}`);
              }
              await fs.mkdir(dir, { recursive: true });
            },
            writeFile: async (parts, bytes) => {
              const targetFile = path.join(scopedLocal.resolvedPath, ...parts);
              if (!isInsideOrEqual(scopedLocal.workspaceRoot, targetFile)) {
                throw new AiToolError('OUT_OF_SCOPE', `Local download file is outside workspace: ${targetFile}`);
              }
              await fs.writeFile(targetFile, bytes);
            },
            formatLocalPath: (parts) => path.join(scopedLocal.resolvedPath, ...parts),
            log: (msg) => this.deps.log(`[MCP] ${msg}`)
          });
        } finally {
          signal?.removeEventListener('abort', onExternalAbort);
        }
      })();

      if (summary.sessionExpired) {
        throw (
          summary.fatalError ??
          new KaggleError('auth', 'Download interrupted: Kaggle session may have expired.')
        );
      }
      if (summary.abortedByConnection) {
        throw (
          summary.fatalError ??
          new KaggleError('network', 'Download interrupted: connection error to Kaggle server.')
        );
      }

      this.deps.log(
        `[MCP] download dir ${remotePath} -> ${scopedLocal.resolvedPath} (downloaded=${summary.downloaded}, failed=${summary.failed})`
      );

      return {
        ok: summary.failed === 0 && !summary.cancelled,
        remotePath,
        localPath: scopedLocal.resolvedPath,
        type: 'directory',
        total: summary.total,
        downloaded: summary.downloaded,
        failed: summary.failed,
        skipped: summary.skipped,
        failures: summary.failures.map((item) => ({
          remotePath: item.remotePath,
          localPath: item.localPath,
          error: shortError(item.error)
        }))
      };
    });
  }

  private async diffSync(
    args: Record<string, unknown>,
    settings: AiRuntimeSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const localPathsRaw = args.localPaths;
    if (!Array.isArray(localPathsRaw) || localPathsRaw.length === 0) {
      throw new AiToolError('INVALID_ARGS', 'localPaths must be a non-empty array of strings.');
    }
    const localInputs = localPathsRaw.map((item, idx) =>
      requireString(item, `localPaths[${idx}]`)
    );
    const pathRoot = optionalPathRoot(args.pathRoot);
    const remoteTargetRaw = optionalString(args.remoteTargetDir, 'remoteTargetDir');
    const pathModeRaw = optionalString(args.pathMode, 'pathMode');
    const pathMode: PathMode =
      pathModeRaw === 'basename' || pathModeRaw === 'workspaceRelative'
        ? pathModeRaw
        : settings.pathMode;
    const includeRemoteOnly = optionalBoolean(args.includeRemoteOnly, 'includeRemoteOnly') ?? false;
    const extraExcludeGlobs = optionalStringArray(args.excludeGlobs, 'excludeGlobs', 50);

    const targetRemoteDir = resolveScopedRemotePath(remoteTargetRaw, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: true,
      pathRoot
    });

    const workspaceRoots = this.deps.getWorkspaceRoots();
    const resolvedSelections: Array<{
      localPath: string;
      workspaceRoot: string;
      isDirectory: boolean;
    }> = [];
    const failures: Array<{ localPath: string; remotePath?: string; error: string }> = [];
    let skipped = 0;

    for (const input of localInputs) {
      const scoped = await resolveScopedLocalPath(input, workspaceRoots, (p) => fs.realpath(p));
      let stat: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        stat = await fs.lstat(scoped.resolvedPath);
      } catch (error) {
        failures.push({
          localPath: scoped.resolvedPath,
          error: `Failed to read local path: ${error instanceof Error ? error.message : String(error)}`
        });
        continue;
      }
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
        skipped += 1;
        continue;
      }
      resolvedSelections.push({
        localPath: scoped.resolvedPath,
        workspaceRoot: scoped.workspaceRoot,
        isDirectory: stat.isDirectory()
      });
    }

    resolvedSelections.sort((a, b) => {
      const order = Number(a.isDirectory) - Number(b.isDirectory);
      return order !== 0 ? order : a.localPath.localeCompare(b.localPath);
    });

    const collectedFiles = await collectLocalUploads(
      resolvedSelections, settings.exclude, extraExcludeGlobs, failures,
      (count) => { skipped += count; }, (message) => this.deps.log(message), signal
    );

    const uniqueFiles = new Map<string, LocalCollectedFile>();
    for (const file of collectedFiles) {
      if (!uniqueFiles.has(file.localPath)) {
        uniqueFiles.set(file.localPath, file);
      }
    }

    const plans: LocalPlannedUpload[] = [];
    const remoteOwners = new Map<string, string>();
    const maxBytes = settings.maxFileSizeMB > 0 ? settings.maxFileSizeMB * 1024 * 1024 : 0;

    for (const file of uniqueFiles.values()) {
      const base = selectionRemoteBase({
        localPath: file.selectionRootPath,
        isDirectory: file.selectionIsDirectory,
        workspaceRoot: file.workspaceRoot,
        mode: pathMode
      });
      const relative = file.selectionIsDirectory
        ? childRemoteBase(base, file.selectionRootPath, file.localPath)
        : base;
      const remotePath = joinRemotePath(targetRemoteDir, relative);
      if (!remotePath) {
        failures.push({ localPath: file.localPath, error: 'Computed remote path is empty' });
        continue;
      }
      if (
        !settings.allowOutsideRemoteDir &&
        settings.remoteDir &&
        !isRemoteInsideOrEqual(settings.remoteDir, remotePath)
      ) {
        failures.push({
          localPath: file.localPath,
          remotePath,
          error: `Target path is outside the allowed working directory "${settings.remoteDir}"`
        });
        continue;
      }
      if (maxBytes > 0 && file.size > maxBytes) {
        failures.push({
          localPath: file.localPath,
          remotePath,
          error: `File size exceeds limit (${settings.maxFileSizeMB} MB)`
        });
        continue;
      }
      const owner = remoteOwners.get(remotePath);
      if (owner) {
        failures.push({
          localPath: file.localPath,
          remotePath,
          error: `Remote path conflict: already mapped by ${owner}`
        });
        continue;
      }
      const editorConflict = await this.deps.checkRemoteEditorConflict?.(remotePath);
      if (editorConflict) {
        failures.push({
          localPath: file.localPath,
          remotePath,
          error: editorConflict
        });
        continue;
      }
      remoteOwners.set(remotePath, file.localPath);
      plans.push({
        localPath: file.localPath,
        remotePath,
        size: file.size,
        mtime: file.mtime
      });
    }

    return this.withClient(async (client) => {
      const toUpload: Array<{
        localPath: string;
        remotePath: string;
        reason: 'new' | 'modified' | 'unknown';
        localSize: number;
        remoteSize?: number;
      }> = [];
      const unchanged: Array<{ localPath: string; remotePath: string; size: number }> = [];
      const remoteNewer: Array<{
        localPath: string;
        remotePath: string;
        localSize: number;
        remoteSize?: number;
        localMtime: number;
        remoteMtime?: number;
      }> = [];
      const dirCache = new Map<string, Map<string, JupyterContentsEntry> | null>();

      for (const plan of plans) {
        if (signal?.aborted) {
          throw new KaggleError('cancelled', 'Diff preview cancelled');
        }
        const dir = dirnameRemotePath(plan.remotePath);
        if (!dirCache.has(dir)) {
          try {
            const entries = await client.listDirectory(dir, signal, { hash: true });
            dirCache.set(dir, new Map(entries.map((entry) => [entry.name, entry])));
          } catch (error) {
            if (isSessionError(error) || (error instanceof KaggleError && error.kind === 'cancelled')) {
              throw error;
            }
            if (error instanceof KaggleError && error.kind === 'notFound') {
              dirCache.set(dir, new Map());
            } else {
              dirCache.set(dir, null);
            }
          }
        }

        const entries = dirCache.get(dir) ?? null;
        if (!entries) {
          toUpload.push({
            localPath: plan.localPath,
            remotePath: plan.remotePath,
            reason: 'unknown',
            localSize: plan.size
          });
          continue;
        }
        const remote = entries.get(remoteBasename(plan.remotePath));
        if (!remote) {
          toUpload.push({
            localPath: plan.localPath,
            remotePath: plan.remotePath,
            reason: 'new',
            localSize: plan.size
          });
          continue;
        }

        const clockOffsetMs = client.getClockOffsetMs();
        const remoteMtime =
          typeof remote.lastModified === 'number'
            ? remote.lastModified - clockOffsetMs
            : undefined;
        const mtimeSuggestsUnchanged =
          remoteMtime === undefined || remoteMtime >= plan.mtime - UPLOAD_MTIME_TOLERANCE_MS;

        let localHash: string | undefined;
        if (
          remote.hash &&
          remote.hashAlgorithm &&
          (remote.size === undefined || remote.size === plan.size) &&
          mtimeSuggestsUnchanged
        ) {
          localHash = await hashLocalDiskFile(plan.localPath, remote.hashAlgorithm).catch(
            () => undefined
          );
        }

        const decision = decideUpload({
          localSize: plan.size,
          localMtime: plan.mtime,
          remote,
          localHash,
          clockOffsetMs
        });

        if (decision === 'unchanged') {
          unchanged.push({
            localPath: plan.localPath,
            remotePath: plan.remotePath,
            size: plan.size
          });
        } else if (decision === 'remoteNewer') {
          remoteNewer.push({
            localPath: plan.localPath,
            remotePath: plan.remotePath,
            localSize: plan.size,
            remoteSize: remote.size,
            localMtime: Math.round(plan.mtime),
            remoteMtime: remoteMtime !== undefined ? Math.round(remoteMtime) : undefined
          });
        } else if (decision === 'remoteIsDirectory') {
          failures.push({
            localPath: plan.localPath,
            remotePath: plan.remotePath,
            error: `A directory already exists at remote path: ${plan.remotePath}`
          });
        } else {
          toUpload.push({
            localPath: plan.localPath,
            remotePath: plan.remotePath,
            reason: 'modified',
            localSize: plan.size,
            remoteSize: remote.size
          });
        }
      }

      let remoteOnly: Array<{ path: string; size?: number; lastModified?: number }> | undefined;
      let remoteOnlyTruncated = false;
      if (includeRemoteOnly) {
        remoteOnly = [];
        const plannedSet = new Set(plans.map((p) => p.remotePath));
        const walkRemote = async (dirPath: string, depth: number): Promise<void> => {
          if (remoteOnly!.length >= 500 || depth > 5) {
            remoteOnlyTruncated = true;
            return;
          }
          let entries: JupyterContentsEntry[];
          try {
            entries = await client.listDirectory(dirPath, signal);
          } catch (error) {
            if (error instanceof KaggleError && error.kind === 'notFound') {
              return;
            }
            throw error;
          }
          for (const entry of entries) {
            if (SYSTEM_ENTRIES.has(entry.name)) {
              continue;
            }
            if (entry.type === 'directory') {
              await walkRemote(entry.path, depth + 1);
            } else if (!plannedSet.has(entry.path)) {
              remoteOnly!.push({
                path: entry.path,
                size: entry.size,
                lastModified: entry.lastModified
              });
              if (remoteOnly!.length >= 500) {
                remoteOnlyTruncated = true;
                return;
              }
            }
          }
        };
        await walkRemote(targetRemoteDir, 0);
      }

      this.deps.log(
        `[MCP] diff_sync target="${targetRemoteDir}" toUpload=${toUpload.length} unchanged=${unchanged.length} remoteNewer=${remoteNewer.length}`
      );

      return {
        remoteTargetDir: targetRemoteDir,
        summary: {
          totalPlanned: plans.length,
          toUpload: toUpload.length,
          newFiles: toUpload.filter((i) => i.reason === 'new').length,
          modifiedFiles: toUpload.filter((i) => i.reason === 'modified').length,
          unknownFiles: toUpload.filter((i) => i.reason === 'unknown').length,
          unchanged: unchanged.length,
          remoteNewer: remoteNewer.length,
          remoteOnly: remoteOnly?.length ?? 0,
          skipped,
          failures: failures.length
        },
        toUpload,
        unchanged,
        remoteNewer,
        remoteOnly,
        remoteOnlyTruncated: includeRemoteOnly ? remoteOnlyTruncated : undefined,
        failures
      };
    });
  }

  private async notebookGetCells(
    args: Record<string, unknown>,
    settings: AiRuntimeSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const pathRoot = optionalPathRoot(args.pathRoot);
    const inputPath = requireString(args.path, 'path');
    const resolvedPath = resolveScopedRemotePath(inputPath, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: false,
      pathRoot
    });

    const startIndex = optionalNumber(args.startIndex, 'startIndex');
    const endIndex = optionalNumber(args.endIndex, 'endIndex');
    const includeOutputs = optionalBoolean(args.includeOutputs, 'includeOutputs') ?? true;
    const includeImages = optionalBoolean(args.includeImages, 'includeImages') ?? false;
    const maxImages = optionalNumber(args.maxImages, 'maxImages');
    let cellTypes: NotebookCellType[] | undefined;
    if (args.cellTypes !== undefined) {
      if (!Array.isArray(args.cellTypes)) {
        throw new AiToolError('INVALID_ARGS', 'cellTypes must be an array.');
      }
      cellTypes = args.cellTypes.map((item) => {
        if (item !== 'code' && item !== 'markdown' && item !== 'raw') {
          throw new AiToolError('INVALID_ARGS', `Invalid cellType "${String(item)}".`);
        }
        return item;
      });
    }

    return this.withClient(async (client) => {
      const meta = await fetchRemoteMeta(client, resolvedPath, settings.retryCount, signal);
      if (!meta.exists) {
        throw new AiToolError('NOT_FOUND', `Notebook not found: ${resolvedPath}`);
      }
      if (meta.type === 'directory') {
        throw new AiToolError('INVALID_ARGS', `"${resolvedPath}" is a directory, not a notebook file.`);
      }

      const bytes = await withRetries(
        () => client.readFile(resolvedPath, signal),
        settings.retryCount,
        signal
      );
      const doc = parseNotebookJson(bytes.toString('utf8'));
      const summary = summarizeNotebookCells(doc, {
        startIndex,
        endIndex,
        cellTypes,
        includeOutputs,
        includeImages,
        maxImages
      });

      this.deps.log(
        `[MCP] notebook_get_cells path="${resolvedPath}" cells=${summary.returnedCells}/${summary.totalCells} images=${summary.images.length}`
      );

      const payload: Record<string, unknown> = {
        path: resolvedPath,
        lastModified: meta.lastModified,
        nbformat: summary.nbformat,
        nbformatMinor: summary.nbformatMinor,
        kernelName: summary.kernelName,
        language: summary.language,
        totalCells: summary.totalCells,
        returnedCells: summary.returnedCells,
        returnedImageCount: summary.images.length,
        omittedImages: summary.omittedImages.length > 0 ? summary.omittedImages : undefined,
        cells: summary.cells
      };

      return summary.images.length > 0
        ? createRichToolResult(
            payload,
            summary.images.map((img) => ({ data: img.data, mimeType: img.mimeType }))
          )
        : payload;
    });
  }

  private async notebookEditCell(
    args: Record<string, unknown>,
    settings: AiRuntimeSettings,
    signal?: AbortSignal
  ): Promise<unknown> {
    const pathRoot = optionalPathRoot(args.pathRoot);
    const inputPath = requireString(args.path, 'path');
    const resolvedPath = resolveScopedRemotePath(inputPath, {
      remoteDir: settings.remoteDir,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      allowEmptyAsRemoteDir: false,
      pathRoot
    });
    const expectedMtime = optionalNumber(args.expectedMtime, 'expectedMtime');

    if (!Array.isArray(args.operations) || args.operations.length === 0) {
      throw new AiToolError('INVALID_ARGS', 'operations must be a non-empty array.');
    }
    const operations = parseNotebookCellEditOps(args.operations);

    await this.assertNoEditorConflict(resolvedPath);

    return this.withClient(async (client) => {
      const meta = await fetchRemoteMeta(client, resolvedPath, settings.retryCount, signal);
      if (!meta.exists) {
        throw new AiToolError('NOT_FOUND', `Notebook not found: ${resolvedPath}`);
      }
      if (meta.type === 'directory') {
        throw new AiToolError('INVALID_ARGS', `"${resolvedPath}" is a directory, not a notebook file.`);
      }
      if (
        expectedMtime !== undefined &&
        meta.lastModified !== undefined &&
        Math.abs(meta.lastModified - expectedMtime) > 1000
      ) {
        throw new AiToolError(
          'CONFLICT',
          `Remote notebook mtime (${meta.lastModified}) does not match expectedMtime (${expectedMtime}); write aborted.`,
          { hint: 'Call kaggle_notebook(action="get") to read the latest content before editing.' }
        );
      }

      const bytes = await withRetries(
        () => client.readFile(resolvedPath, signal),
        settings.retryCount,
        signal
      );
      const doc = parseNotebookJson(bytes.toString('utf8'));
      const edited = applyNotebookCellEdits(doc, operations);
      const serialized = serializeNotebookJson(edited.document);
      const outBytes = Buffer.from(serialized, 'utf8');

      await withRetries(
        () => client.putFile(resolvedPath, outBytes, signal),
        settings.retryCount,
        signal
      );

      this.deps.onMutated?.({
        invalidate: [resolvedPath],
        changedPaths: [resolvedPath]
      });

      const updatedMeta = await fetchRemoteMeta(client, resolvedPath, 0, signal).catch(
        () => undefined
      );

      this.deps.log(
        `[MCP] notebook_edit_cell path="${resolvedPath}" ops=${edited.appliedOperations} totalCells=${edited.totalCells}`
      );

      return {
        ok: true,
        path: resolvedPath,
        appliedOperations: edited.appliedOperations,
        totalCells: edited.totalCells,
        affectedIndices: edited.affectedIndices,
        size: outBytes.length,
        lastModified: updatedMeta?.lastModified
      };
    });
  }

  private async assertNoEditorConflict(remotePath: string): Promise<void> {
    const conflict = await this.deps.checkRemoteEditorConflict?.(remotePath);
    if (conflict) {
      throw new AiToolError('CONFLICT', conflict, {
        hint: 'Save the open remote editor in VS Code (Ctrl+S) and retry.',
        details: { path: remotePath }
      });
    }
  }

  private async withClient<T>(action: (client: JupyterClient) => Promise<T>): Promise<T> {
    if (this.deps.isManuallyDisconnected?.()) {
      throw new AiToolError('NOT_CONNECTED', 'Kaggle connection is manually disconnected.', {
        hint: 'Run kaggle-connector connect or reconnect from the sidebar.'
      });
    }
    const url = (await this.deps.loadServerUrl()) ?? '';
    if (!url) {
      throw new AiToolError('NOT_CONNECTED', 'Kaggle Jupyter URL is not configured.', {
        hint: 'Run kaggle-connector connect or enter the Jupyter URL in the sidebar.'
      });
    }

    const client = this.deps.createClient(url);
    try {
      return await action(client);
    } catch (error) {
      if (isConnectionError(error)) {
        this.deps.onConnectionError?.(error);
      }
      throw error;
    } finally {
      await client.dispose().catch(() => undefined);
    }
  }
}

async function fetchRemoteMeta(
  client: JupyterClient,
  remotePath: string,
  retryCount: number,
  signal?: AbortSignal
): Promise<RemoteContentsMeta> {
  try {
    const rawModel = await withRetries(
      () => client.getContents(remotePath, signal),
      retryCount,
      signal
    );
    if (!rawModel || typeof rawModel !== 'object' || Array.isArray(rawModel)) {
      throw new KaggleError('badRequest', 'Invalid remote metadata response');
    }
    const model = rawModel as Record<string, unknown>;
    if (typeof model.type !== 'string') {
      throw new KaggleError('badRequest', 'Remote metadata response is missing a valid type');
    }
    const type =
      model.type === 'directory' || model.type === 'notebook' ? model.type : 'file';
    const lastModified = parseIsoTimestamp(model.last_modified);
    return {
      exists: true,
      path: typeof model.path === 'string' ? normalizeRemotePath(model.path) : remotePath,
      name: typeof model.name === 'string' ? model.name : remoteBasename(remotePath),
      type,
      size: typeof model.size === 'number' ? model.size : undefined,
      lastModified,
      writable: typeof model.writable === 'boolean' ? model.writable : undefined
    };
  } catch (error) {
    if (error instanceof KaggleError && error.kind === 'notFound') {
      return { exists: false, path: remotePath };
    }
    throw error;
  }
}

async function deleteRemotePath(
  client: JupyterClient,
  remotePath: string,
  isDirectory: boolean,
  retryCount: number,
  log: (msg: string) => void,
  signal?: AbortSignal
): Promise<void> {
  try {
    await withRetries(() => client.deleteContents(remotePath, signal), retryCount, signal);
  } catch (error) {
    const isNonEmpty =
      error instanceof KaggleError &&
      error.status === 400 &&
      /not empty/i.test(error.detail ?? error.message);
    if (!isDirectory || !isNonEmpty) {
      throw error;
    }
    log(`[MCP] Server rejected direct delete of non-empty directory; falling back to recursive delete: ${remotePath}`);
    await deleteRemoteTreeRecursive(client, remotePath, retryCount, signal);
  }
}

async function deleteRemoteTreeRecursive(
  client: JupyterClient,
  remotePath: string,
  retryCount: number,
  signal?: AbortSignal
): Promise<void> {
  const entries = await withRetries(
    () => client.listDirectory(remotePath, signal),
    retryCount,
    signal
  );
  for (const entry of entries) {
    if (signal?.aborted) {
      throw new KaggleError('cancelled', 'Delete cancelled');
    }
    if (entry.type === 'directory') {
      await deleteRemoteTreeRecursive(client, entry.path, retryCount, signal);
    } else {
      await withRetries(() => client.deleteContents(entry.path, signal), retryCount, signal);
    }
  }
  await withRetries(() => client.deleteContents(remotePath, signal), retryCount, signal);
}

async function copyRemoteTreeBounded(
  client: JupyterClient,
  source: string,
  target: string,
  isDirectory: boolean,
  retryCount: number,
  stats: { filesCopied: number; bytesCopied: number },
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) {
    throw new KaggleError('cancelled', 'Copy cancelled');
  }
  if (isDirectory) {
    await withRetries(() => client.putDirectory(target, signal), retryCount, signal);
    const entries = await withRetries(
      () => client.listDirectory(source, signal),
      retryCount,
      signal
    );
    for (const entry of entries) {
      if (SYSTEM_ENTRIES.has(entry.name)) {
        continue;
      }
      await copyRemoteTreeBounded(
        client,
        entry.path,
        joinRemotePath(target, entry.name),
        entry.type === 'directory',
        retryCount,
        stats,
        signal
      );
    }
    return;
  }

  if (stats.filesCopied + 1 > MAX_COPY_FILES) {
    throw new AiToolError('TOO_LARGE', `Copy file count exceeds limit (${MAX_COPY_FILES}).`, {
      hint: 'Split the directory into smaller batches or avoid copying large datasets.'
    });
  }

  const bytes = await withRetries(() => client.readFile(source, signal), retryCount, signal);
  if (stats.bytesCopied + bytes.length > MAX_COPY_BYTES) {
    throw new AiToolError('TOO_LARGE', `Total copy size exceeds limit (${MAX_COPY_BYTES} bytes).`);
  }
  await withRetries(() => client.putFile(target, bytes, signal), retryCount, signal);
  stats.filesCopied += 1;
  stats.bytesCopied += bytes.length;
}

async function collectLocalUploads(
  resolvedSelections: Array<{ localPath: string; workspaceRoot: string; isDirectory: boolean }>,
  projectExcludes: string[],
  extraExcludeGlobs: string[] | undefined,
  failures: Array<{ localPath: string; remotePath?: string; error: string }>,
  addSkipped: (count: number) => void,
  log: (message: string) => void,
  signal?: AbortSignal
): Promise<LocalCollectedFile[]> {
  const collectedFiles: LocalCollectedFile[] = [];
  const workspaceExcludesCache = new Map<string, string[]>();
  const getExcludesForRoot = async (workspaceRoot: string): Promise<string[]> => {
    let cached = workspaceExcludesCache.get(workspaceRoot);
    if (!cached) {
      const ignorePatterns = await loadWorkspaceKaggleIgnore(workspaceRoot);
      cached = mergeExcludePatterns(projectExcludes, ignorePatterns, extraExcludeGlobs);
      workspaceExcludesCache.set(workspaceRoot, cached);
    }
    return cached;
  };

  for (const sel of resolvedSelections) {
    const excludes = await getExcludesForRoot(sel.workspaceRoot);
    const relative = localRelative(sel.workspaceRoot, sel.localPath) || path.basename(sel.localPath);
    if (isSensitivePath(sel.localPath) || isSelectionExcluded(relative, excludes, sel.isDirectory)) {
      addSkipped(1);
      log('[MCP] Skipped by upload exclusion rules: ' + relative);
      continue;
    }
    if (!sel.isDirectory) {
      const stat = await fs.stat(sel.localPath);
      collectedFiles.push({
        localPath: sel.localPath,
        selectionRootPath: sel.localPath,
        selectionIsDirectory: false,
        workspaceRoot: sel.workspaceRoot,
        size: stat.size,
        mtime: stat.mtimeMs
      });
      continue;
    }
    await walkLocalDir(
      sel.localPath,
      sel.localPath,
      sel.workspaceRoot,
      excludes,
      0,
      collectedFiles,
      failures,
      addSkipped,
      log,
      signal
    );
  }

  return collectedFiles;
}

async function walkLocalDir(
  dirPath: string,
  selectionRootPath: string,
  workspaceRoot: string,
  excludes: readonly string[],
  depth: number,
  files: LocalCollectedFile[],
  failures: Array<{ localPath: string; remotePath?: string; error: string }>,
  addSkipped: (count: number) => void,
  log: (message: string) => void,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) {
    throw new KaggleError('cancelled', 'Upload cancelled');
  }
  if (depth > MAX_UPLOAD_WALK_DEPTH) {
    failures.push({ localPath: dirPath, error: `Directory depth exceeds ${MAX_UPLOAD_WALK_DEPTH}; skipped` });
    return;
  }
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    failures.push({
      localPath: dirPath,
      error: `Failed to read local directory: ${error instanceof Error ? error.message : String(error)}`
    });
    return;
  }

  for (const entry of entries) {
    if (signal?.aborted) {
      throw new KaggleError('cancelled', 'Upload cancelled');
    }
    const childPath = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) {
      addSkipped(1);
      continue;
    }
    const relative = isInsideOrEqual(workspaceRoot, childPath)
      ? localRelative(workspaceRoot, childPath) || path.basename(childPath)
      : localRelative(selectionRootPath, childPath) || path.basename(childPath);

    if (entry.isDirectory()) {
      if (isSensitivePath(childPath) || isExcluded(relative, excludes, true)) {
        log('[MCP] Skipped by upload exclusion rules: ' + relative);
        addSkipped(1);
        continue;
      }
      await walkLocalDir(
        childPath,
        selectionRootPath,
        workspaceRoot,
        excludes,
        depth + 1,
        files,
        failures,
        addSkipped,
        log,
        signal
      );
      continue;
    }

    if (!entry.isFile()) {
      addSkipped(1);
      continue;
    }
    if (isSensitivePath(childPath) || isExcluded(relative, excludes, false)) {
      log('[MCP] Skipped by upload exclusion rules: ' + relative);
      addSkipped(1);
      continue;
    }

    try {
      const stat = await fs.stat(childPath);
      files.push({
        localPath: childPath,
        selectionRootPath,
        selectionIsDirectory: true,
        workspaceRoot,
        size: stat.size,
        mtime: stat.mtimeMs
      });
    } catch (error) {
      failures.push({
        localPath: childPath,
        error: `Failed to stat local file: ${error instanceof Error ? error.message : String(error)}`
      });
    }
  }
}

async function hashLocalDiskFile(localPath: string, algorithm: string): Promise<string | undefined> {
  const normalized = algorithm.trim().toLowerCase();
  if (!getHashes().includes(normalized)) {
    return undefined;
  }
  const bytes = await fs.readFile(localPath);
  return createHash(normalized).update(bytes).digest('hex');
}

async function statLocalSafe(target: string) {
  try {
    return await fs.stat(target);
  } catch {
    return undefined;
  }
}

function parseIsoTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value) {
    return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseNotebookCellEditOps(rawOps: unknown[]): NotebookCellEditOp[] {
  return rawOps.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new AiToolError('INVALID_ARGS', `operations[${idx}] must be an object.`);
    }
    const r = item as Record<string, unknown>;
    const action = requireString(r.action, `operations[${idx}].action`);
    if (action === 'replace') {
      return {
        action: 'replace',
        index: optionalNumber(r.index, `operations[${idx}].index`),
        cellId: optionalString(r.cellId, `operations[${idx}].cellId`),
        source: requireRawString(r.source, `operations[${idx}].source`),
        cellType:
          r.cellType === 'code' || r.cellType === 'markdown' || r.cellType === 'raw'
            ? r.cellType
            : undefined,
        clearOutputs: optionalBoolean(r.clearOutputs, `operations[${idx}].clearOutputs`)
      };
    }
    if (action === 'insert') {
      return {
        action: 'insert',
        index: optionalNumber(r.index, `operations[${idx}].index`),
        cellId: optionalString(r.cellId, `operations[${idx}].cellId`),
        source: requireRawString(r.source, `operations[${idx}].source`),
        cellType:
          r.cellType === 'code' || r.cellType === 'markdown' || r.cellType === 'raw'
            ? r.cellType
            : undefined
      };
    }
    if (action === 'delete') {
      return {
        action: 'delete',
        index: optionalNumber(r.index, `operations[${idx}].index`),
        cellId: optionalString(r.cellId, `operations[${idx}].cellId`)
      };
    }
    if (action === 'move') {
      const toIndex = optionalNumber(r.toIndex, `operations[${idx}].toIndex`);
      if (toIndex === undefined) {
        throw new AiToolError('INVALID_ARGS', `operations[${idx}] (move) must provide toIndex.`);
      }
      return {
        action: 'move',
        fromIndex: optionalNumber(r.fromIndex, `operations[${idx}].fromIndex`),
        cellId: optionalString(r.cellId, `operations[${idx}].cellId`),
        toIndex
      };
    }
    if (action === 'clearOutputs') {
      return {
        action: 'clearOutputs',
        index: optionalNumber(r.index, `operations[${idx}].index`),
        cellId: optionalString(r.cellId, `operations[${idx}].cellId`),
        all: optionalBoolean(r.all, `operations[${idx}].all`)
      };
    }
    throw new AiToolError('INVALID_ARGS', `operations[${idx}] has unsupported action "${action}".`);
  });
}

function parseEditOperations(args: Record<string, unknown>): TextEditOperation[] {
  if (args.edits !== undefined) {
    if (!Array.isArray(args.edits) || args.edits.length === 0) {
      throw new AiToolError('INVALID_ARGS', 'edits must be a non-empty array.');
    }
    return args.edits.map((item, idx) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new AiToolError('INVALID_ARGS', `edits[${idx}] must be an object.`);
      }
      const record = item as Record<string, unknown>;
      return {
        oldText: requireString(record.oldText, `edits[${idx}].oldText`, { allowWhitespaceOnly: true }),
        newText: requireRawString(record.newText, `edits[${idx}].newText`),
        expectedMatches: optionalPositiveInt(record.expectedMatches, `edits[${idx}].expectedMatches`),
        replaceAll: optionalBoolean(record.replaceAll, `edits[${idx}].replaceAll`)
      };
    });
  }

  return [
    {
      oldText: requireString(args.oldText, 'oldText', { allowWhitespaceOnly: true }),
      newText: requireRawString(args.newText, 'newText'),
      expectedMatches: optionalPositiveInt(args.expectedMatches, 'expectedMatches'),
      replaceAll: optionalBoolean(args.replaceAll, 'replaceAll')
    }
  ];
}

function requireString(
  value: unknown,
  field: string,
  options: { allowWhitespaceOnly?: boolean } = {}
): string {
  if (typeof value !== 'string') {
    throw new AiToolError('INVALID_ARGS', `Parameter ${field} must be a string.`);
  }
  if (options.allowWhitespaceOnly ? value.length === 0 : value.trim().length === 0) {
    throw new AiToolError('INVALID_ARGS', `Parameter ${field} cannot be empty.`);
  }
  return value;
}

function requireRawString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new AiToolError('INVALID_ARGS', `Parameter ${field} must be a string.`);
  }
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new AiToolError('INVALID_ARGS', `Parameter ${field} must be a string.`);
  }
  return value;
}

function optionalStringArray(
  value: unknown,
  field: string,
  maxItems: number
): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new AiToolError('INVALID_ARGS', `Parameter ${field} must be an array of strings.`);
  }
  if (value.length > maxItems) {
    throw new AiToolError('INVALID_ARGS', `Parameter ${field} supports at most ${maxItems} items.`);
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== 'string' || !item.trim()) {
      throw new AiToolError('INVALID_ARGS', `Parameter ${field}[${i}] must be a non-empty string.`);
    }
    out.push(item);
  }
  return out;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw new AiToolError('INVALID_ARGS', `Parameter ${field} must be a boolean.`);
  }
  return value;
}

function optionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AiToolError('INVALID_ARGS', `Parameter ${field} must be a finite number.`);
  }
  return value;
}

function optionalPositiveInt(value: unknown, field: string): number | undefined {
  const num = optionalNumber(value, field);
  if (num === undefined) {
    return undefined;
  }
  if (num < 1 || !Number.isInteger(num)) {
    throw new AiToolError('INVALID_ARGS', `Parameter ${field} must be a positive integer.`);
  }
  return num;
}

function optionalPathRoot(value: unknown): 'remoteDir' | 'jupyterRoot' | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === 'remoteDir' || value === 'jupyterRoot') {
    return value;
  }
  throw new AiToolError('INVALID_ARGS', 'Parameter pathRoot must be "remoteDir" or "jupyterRoot".');
}

function clampInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (value === undefined) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(value)));
}
