import { createHash, getHashes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { JupyterClient, JupyterContentsEntry, SessionProbeResult } from './client';
import {
  AiToolError,
  applySearchReplaceEdits,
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
import { isExcluded } from './core/exclude';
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
  getSettings: () => AiRuntimeSettings;
  getWorkspaceRoots: () => readonly string[];
  /**
   * Optional hook returning a human-readable reason when the remote path has
   * unsaved edits or pending debounced uploads in an open VS Code editor.
   */
  checkRemoteEditorConflict?: (remotePath: string) => string | undefined;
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
  constructor(private readonly deps: AiRemoteOpsDeps) {}

  async execute(
    toolName: AiToolName,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    const settings = this.deps.getSettings();
    assertToolAllowed(toolName, settings.permissionMode);

    switch (toolName) {
      case 'kaggle_status':
        return this.status(args);
      case 'kaggle_list_dir':
        return this.listDir(args, settings, signal);
      case 'kaggle_stat':
        return this.stat(args, settings, signal);
      case 'kaggle_read_file':
        return this.readFile(args, settings, signal);
      case 'kaggle_write_file':
        return this.writeFile(args, settings, signal);
      case 'kaggle_edit_file':
        return this.editFile(args, settings, signal);
      case 'kaggle_mkdir':
        return this.mkdir(args, settings, signal);
      case 'kaggle_move':
        return this.move(args, settings, signal);
      case 'kaggle_copy':
        return this.copy(args, settings, signal);
      case 'kaggle_delete':
        return this.deletePath(args, settings, signal);
      case 'kaggle_upload':
        return this.upload(args, settings, signal);
      case 'kaggle_download':
        return this.download(args, settings, signal);
    }
  }

  private async status(args: Record<string, unknown>): Promise<unknown> {
    const settings = this.deps.getSettings();
    const url = (await this.deps.loadServerUrl()) ?? '';
    const freshProbe = optionalBoolean(args.freshProbe, 'freshProbe') ?? false;
    const workspaceRoots = [...this.deps.getWorkspaceRoots()];

    if (!url) {
      return {
        connected: false,
        urlConfigured: false,
        remoteDir: settings.remoteDir,
        permissionMode: settings.permissionMode,
        allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
        maxReadBytes: clampAiMaxReadBytes(settings.maxReadBytes),
        workspaceRoots,
        hint: '尚未在 VS Code 侧栏配置 Kaggle Jupyter URL。'
      };
    }

    const probe = await this.deps.probeSession(url, { fresh: freshProbe });
    this.deps.log(`[AI] status freshProbe=${freshProbe} alive=${probe.alive}`);
    return {
      connected: probe.alive,
      urlConfigured: true,
      serverUrl: displayServerUrl(url),
      remoteDir: settings.remoteDir,
      permissionMode: settings.permissionMode,
      allowOutsideRemoteDir: settings.allowOutsideRemoteDir,
      maxReadBytes: clampAiMaxReadBytes(settings.maxReadBytes),
      workspaceRoots,
      likelyExpired: probe.alive ? false : probe.likelyExpired,
      error: probe.alive ? undefined : probe.error ? shortError(probe.error) : '连接不可用'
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
        `[AI] list_dir ${targetPath || '/'} (${results.length} 项${truncated ? '，已截断' : ''})`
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
      this.deps.log(`[AI] stat ${targetPath} exists=${meta.exists}`);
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
        throw new KaggleError('notFound', `远端文件不存在：${targetPath}`);
      }
      if (meta.type === 'directory') {
        throw new AiToolError('INVALID_ARGS', `"${targetPath}" 是目录，请使用 kaggle_list_dir 查看。`);
      }
      if (detectBinaryBuffer(new Uint8Array(0), targetPath)) {
        throw new AiToolError('BINARY_FILE', `"${targetPath}" 是二进制文件，无法按文本读取。`, {
          hint: '如需获取该文件，请使用 kaggle_download 下载到本地工作区。',
          details: { path: targetPath, size: meta.size }
        });
      }
      if (typeof meta.size === 'number' && meta.size > MAX_READ_RAW_BYTES) {
        throw new AiToolError(
          'TOO_LARGE',
          `远端文件 "${targetPath}" 体积过大（${meta.size} 字节，超过在线读取上限 ${MAX_READ_RAW_BYTES} 字节）。`,
          {
            hint: '请使用 kaggle_download 将大文件下载到本地工作区后再分析。',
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
        throw new AiToolError('BINARY_FILE', `"${targetPath}" 包含二进制数据，无法按文本读取。`, {
          hint: '如需获取该文件，请使用 kaggle_download 下载到本地工作区。',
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
        `[AI] read_file ${targetPath} lines=${sliced.startLine}-${sliced.endLine}/${sliced.totalLines} (${sliced.returnedBytes} B)`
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
      throw new AiToolError('INVALID_ARGS', 'content 必须是字符串。');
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

    this.assertNoEditorConflict(targetPath);

    const payloadText =
      /\.ipynb$/i.test(targetPath) && content.trim() === ''
        ? `${JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }, null, 2)}\n`
        : content;
    const bytes = Buffer.from(payloadText, 'utf8');

    const maxBytes = settings.maxFileSizeMB > 0 ? settings.maxFileSizeMB * 1024 * 1024 : 0;
    if (maxBytes > 0 && bytes.length > maxBytes) {
      throw new AiToolError(
        'TOO_LARGE',
        `写入内容大小（${bytes.length} 字节）超过上限 ${settings.maxFileSizeMB} MB。`,
        { details: { bytes: bytes.length, maxFileSizeMB: settings.maxFileSizeMB } }
      );
    }

    return this.withClient(async (client) => {
      const existing = await fetchRemoteMeta(client, targetPath, settings.retryCount, signal);
      if (existing.exists) {
        if (existing.type === 'directory') {
          throw new AiToolError('CONFLICT', `远端路径 "${targetPath}" 已存在且是一个目录。`);
        }
        if (!overwrite) {
          throw new AiToolError(
            'CONFLICT',
            `远端文件 "${targetPath}" 已存在，且 overwrite 为 false。`,
            {
              hint: '如需覆盖请传 overwrite: true；如只需修改部分内容建议使用 kaggle_edit_file。',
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
            `远端文件 "${targetPath}" 已被修改（expectedMtime=${expectedMtime}，actual=${existing.lastModified}）。`,
            { hint: '请先调用 kaggle_read_file 读取最新版本后再写入。' }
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
      this.deps.log(`[AI] write_file ${targetPath} (${bytes.length} B, overwrite=${existing.exists})`);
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

    this.assertNoEditorConflict(targetPath);

    return this.withClient(async (client) => {
      const meta = await fetchRemoteMeta(client, targetPath, settings.retryCount, signal);
      if (!meta.exists) {
        throw new KaggleError('notFound', `远端文件不存在：${targetPath}`);
      }
      if (meta.type === 'directory') {
        throw new AiToolError('INVALID_ARGS', `"${targetPath}" 是目录，不能编辑。`);
      }
      if (
        expectedMtime !== undefined &&
        meta.lastModified !== undefined &&
        Math.abs(meta.lastModified - expectedMtime) > 1
      ) {
        throw new AiToolError(
          'CONFLICT',
          `远端文件 "${targetPath}" 已被修改（expectedMtime=${expectedMtime}，actual=${meta.lastModified}）。`,
          { hint: '请先调用 kaggle_read_file 读取最新版本后再编辑。' }
        );
      }

      const rawBytes = await withRetries(
        () => client.readFile(targetPath, signal),
        settings.retryCount,
        signal
      );
      if (detectBinaryBuffer(rawBytes, targetPath)) {
        throw new AiToolError('BINARY_FILE', `"${targetPath}" 是二进制文件，不能执行文本替换编辑。`);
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
        `[AI] edit_file ${targetPath} (${applied.totalReplacements} 处替换，${rawBytes.length} -> ${nextBytes.length} B)`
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
        throw new AiToolError('CONFLICT', `远端路径 "${targetPath}" 已存在且不是目录。`);
      }
      if (!existing.exists) {
        await withRetries(
          () => client.ensureDirectories([targetPath], signal),
          settings.retryCount,
          signal
        );
      }

      this.deps.log(`[AI] mkdir ${targetPath} (created=${!existing.exists})`);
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
      throw new AiToolError('OUT_OF_SCOPE', `禁止移动整个工作目录根目录 "${from}"。`);
    }

    this.assertNoEditorConflict(from);
    this.assertNoEditorConflict(to);

    return this.withClient(async (client) => {
      const sourceMeta = await fetchRemoteMeta(client, from, settings.retryCount, signal);
      if (!sourceMeta.exists) {
        throw new KaggleError('notFound', `源路径不存在：${from}`);
      }
      if (sourceMeta.type === 'directory' && isRemoteInsideOrEqual(from, to)) {
        throw new AiToolError('INVALID_ARGS', `不能把目录 "${from}" 移动到它自己内部（"${to}"）。`);
      }

      const targetMeta = await fetchRemoteMeta(client, to, settings.retryCount, signal);
      if (targetMeta.exists) {
        if (!overwrite) {
          throw new AiToolError('CONFLICT', `目标路径 "${to}" 已存在，且 overwrite 为 false。`);
        }
        assertToolAllowed('kaggle_delete', settings.permissionMode);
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

      this.deps.log(`[AI] move ${from} -> ${to}`);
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
      throw new AiToolError('INVALID_ARGS', '源路径与目标路径相同，无法复制。');
    }

    this.assertNoEditorConflict(to);

    return this.withClient(async (client) => {
      const sourceMeta = await fetchRemoteMeta(client, from, settings.retryCount, signal);
      if (!sourceMeta.exists) {
        throw new KaggleError('notFound', `源路径不存在：${from}`);
      }
      if (sourceMeta.type === 'directory' && isRemoteInsideOrEqual(from, to)) {
        throw new AiToolError('INVALID_ARGS', `不能把目录 "${from}" 复制到它自己内部（"${to}"）。`);
      }

      const targetMeta = await fetchRemoteMeta(client, to, settings.retryCount, signal);
      if (targetMeta.exists) {
        if (!overwrite) {
          throw new AiToolError('CONFLICT', `目标路径 "${to}" 已存在，且 overwrite 为 false。`);
        }
        assertToolAllowed('kaggle_delete', settings.permissionMode);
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
        `[AI] copy ${from} -> ${to} (${stats.filesCopied} 文件，${stats.bytesCopied} B)`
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
    this.assertNoEditorConflict(targetPath);

    return this.withClient(async (client) => {
      const meta = await fetchRemoteMeta(client, targetPath, settings.retryCount, signal);
      if (!meta.exists) {
        throw new KaggleError('notFound', `远端路径不存在：${targetPath}`);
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
            `目录 "${targetPath}" 非空（含 ${entries.length} 项），已阻止删除。`,
            {
              hint: '确认需要递归删除目录及其所有子内容时，请显式传入 recursive: true。',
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

      this.deps.log(`[AI] delete ${targetPath}${isDirectory ? ' (dir)' : ''}`);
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
      throw new AiToolError('INVALID_ARGS', 'localPaths 必须是非空字符串数组。');
    }
    const rawLocalPaths: string[] = [];
    for (const item of args.localPaths) {
      if (typeof item !== 'string' || !item.trim()) {
        throw new AiToolError('INVALID_ARGS', 'localPaths 中的每一项必须是非空字符串。');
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
      throw new AiToolError('INVALID_ARGS', 'pathMode 只支持 workspaceRelative 或 basename。');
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
      throw new AiToolError('INVALID_ARGS', 'conflictPolicy 只支持 skipNewer、overwrite 或 fail。');
    }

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
          error: `读取本地路径失败：${error instanceof Error ? error.message : String(error)}`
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

    const collectedFiles: LocalCollectedFile[] = [];
    for (const sel of resolvedSelections) {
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
        settings.exclude,
        0,
        collectedFiles,
        failures,
        (count) => {
          skipped += count;
        },
        signal
      );
    }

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
        failures.push({ localPath: file.localPath, error: '计算出的远端路径为空' });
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
          error: `目标路径超出允许的工作目录 "${settings.remoteDir}"`
        });
        continue;
      }
      if (maxBytes > 0 && file.size > maxBytes) {
        failures.push({
          localPath: file.localPath,
          remotePath,
          error: `文件大小超过上限 ${settings.maxFileSizeMB} MB`
        });
        continue;
      }
      const owner = remoteOwners.get(remotePath);
      if (owner) {
        failures.push({
          localPath: file.localPath,
          remotePath,
          error: `远端路径冲突：已被 ${owner} 占用`
        });
        continue;
      }
      const editorConflict = this.deps.checkRemoteEditorConflict?.(remotePath);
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
            throw new KaggleError('cancelled', '上传已取消');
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
              error: `远端同路径已存在目录：${plan.remotePath}`
            });
          } else {
            toUpload.push(plan);
          }
        }
      }

      if (remoteNewer.length > 0 && conflictPolicyRaw === 'fail') {
        throw new AiToolError(
          'CONFLICT',
          `检测到 ${remoteNewer.length} 个远端文件比本地更新，已按 conflictPolicy="fail" 中止上传。`,
          {
            hint: '如需覆盖请传 conflictPolicy="overwrite"，如需跳过请传 conflictPolicy="skipNewer"。',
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
        `[AI] upload -> ${targetRemoteDir} (uploaded=${uploaded}, unchanged=${unchanged.length}, skippedNewer=${remoteNewer.length}, failed=${failures.length})`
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
        throw new KaggleError('notFound', `远端路径不存在：${remotePath}`);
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
            throw new AiToolError('CONFLICT', `本地目标已存在且是一个目录：${finalLocalPath}`);
          }
          if (!overwrite) {
            throw new AiToolError(
              'CONFLICT',
              `本地文件已存在且 overwrite 为 false：${finalLocalPath}`,
              { hint: '如需覆盖请设置 overwrite: true。' }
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

        this.deps.log(`[AI] download file ${remotePath} -> ${finalLocalPath} (${bytes.length} B)`);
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
          `本地目标已存在且不是目录：${scopedLocal.resolvedPath}`
        );
      }
      if (existingDirStat && !overwrite) {
        const existingChildren = await fs.readdir(scopedLocal.resolvedPath);
        if (existingChildren.length > 0) {
          throw new AiToolError(
            'CONFLICT',
            `本地目标目录非空且 overwrite 为 false：${scopedLocal.resolvedPath}`,
            { hint: '如需覆盖其中的同名文件，请设置 overwrite: true。' }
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
                throw new AiToolError('OUT_OF_SCOPE', `本地下载目录超出工作区：${dir}`);
              }
              await fs.mkdir(dir, { recursive: true });
            },
            writeFile: async (parts, bytes) => {
              const targetFile = path.join(scopedLocal.resolvedPath, ...parts);
              if (!isInsideOrEqual(scopedLocal.workspaceRoot, targetFile)) {
                throw new AiToolError('OUT_OF_SCOPE', `本地下载文件超出工作区：${targetFile}`);
              }
              await fs.writeFile(targetFile, bytes);
            },
            formatLocalPath: (parts) => path.join(scopedLocal.resolvedPath, ...parts),
            log: (msg) => this.deps.log(`[AI] ${msg}`)
          });
        } finally {
          signal?.removeEventListener('abort', onExternalAbort);
        }
      })();

      if (summary.sessionExpired) {
        throw (
          summary.fatalError ??
          new KaggleError('auth', '下载中断：Kaggle 会话可能已过期。')
        );
      }
      if (summary.abortedByConnection) {
        throw (
          summary.fatalError ??
          new KaggleError('network', '下载中断：与 Kaggle 服务器的连接异常。')
        );
      }

      this.deps.log(
        `[AI] download dir ${remotePath} -> ${scopedLocal.resolvedPath} (downloaded=${summary.downloaded}, failed=${summary.failed})`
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

  private assertNoEditorConflict(remotePath: string): void {
    const conflict = this.deps.checkRemoteEditorConflict?.(remotePath);
    if (conflict) {
      throw new AiToolError('CONFLICT', conflict, {
        hint: '请先在 VS Code 中按 Ctrl+S 保存远端编辑器改动后再重试。',
        details: { path: remotePath }
      });
    }
  }

  private async withClient<T>(action: (client: JupyterClient) => Promise<T>): Promise<T> {
    const url = (await this.deps.loadServerUrl()) ?? '';
    if (!url) {
      throw new AiToolError('NOT_CONNECTED', '尚未设置 Kaggle Jupyter URL。', {
        hint: '请先在 VS Code 的 Kaggle Connector 侧栏粘贴运行中的 Jupyter URL 并连接。'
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
    const model = (await withRetries(
      () => client.getContents(remotePath, signal),
      retryCount,
      signal
    )) as Record<string, unknown> | undefined;
    const type =
      model?.type === 'directory' || model?.type === 'notebook' ? model.type : 'file';
    const lastModified = parseIsoTimestamp(model?.last_modified);
    return {
      exists: true,
      path: typeof model?.path === 'string' ? normalizeRemotePath(model.path) : remotePath,
      name: typeof model?.name === 'string' ? model.name : remoteBasename(remotePath),
      type,
      size: typeof model?.size === 'number' ? model.size : undefined,
      lastModified,
      writable: typeof model?.writable === 'boolean' ? model.writable : undefined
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
    log(`[AI] 服务器拒绝直接删除非空目录，改为逐项递归删除: ${remotePath}`);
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
      throw new KaggleError('cancelled', '删除已取消');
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
    throw new KaggleError('cancelled', '复制已取消');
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
    throw new AiToolError('TOO_LARGE', `单次复制文件数量超过上限（${MAX_COPY_FILES} 个）。`, {
      hint: '请拆分目录分批复制，或避免复制包含大量小文件的数据集目录。'
    });
  }

  const bytes = await withRetries(() => client.readFile(source, signal), retryCount, signal);
  if (stats.bytesCopied + bytes.length > MAX_COPY_BYTES) {
    throw new AiToolError('TOO_LARGE', `单次复制总大小超过上限（${MAX_COPY_BYTES} 字节）。`);
  }
  await withRetries(() => client.putFile(target, bytes, signal), retryCount, signal);
  stats.filesCopied += 1;
  stats.bytesCopied += bytes.length;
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
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) {
    throw new KaggleError('cancelled', '上传已取消');
  }
  if (depth > MAX_UPLOAD_WALK_DEPTH) {
    failures.push({ localPath: dirPath, error: `目录层级超过 ${MAX_UPLOAD_WALK_DEPTH} 层，已跳过` });
    return;
  }
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    failures.push({
      localPath: dirPath,
      error: `读取本地目录失败：${error instanceof Error ? error.message : String(error)}`
    });
    return;
  }

  for (const entry of entries) {
    if (signal?.aborted) {
      throw new KaggleError('cancelled', '上传已取消');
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
      if (isExcluded(relative, excludes, true)) {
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
        signal
      );
      continue;
    }

    if (!entry.isFile()) {
      addSkipped(1);
      continue;
    }
    if (isExcluded(relative, excludes, false)) {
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
        error: `读取本地文件信息失败：${error instanceof Error ? error.message : String(error)}`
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

function parseEditOperations(args: Record<string, unknown>): TextEditOperation[] {
  if (args.edits !== undefined) {
    if (!Array.isArray(args.edits) || args.edits.length === 0) {
      throw new AiToolError('INVALID_ARGS', 'edits 必须是非空数组。');
    }
    return args.edits.map((item, idx) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new AiToolError('INVALID_ARGS', `edits[${idx}] 必须是对象。`);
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
    throw new AiToolError('INVALID_ARGS', `参数 ${field} 必须是字符串。`);
  }
  if (options.allowWhitespaceOnly ? value.length === 0 : value.trim().length === 0) {
    throw new AiToolError('INVALID_ARGS', `参数 ${field} 不能为空。`);
  }
  return value;
}

function requireRawString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new AiToolError('INVALID_ARGS', `参数 ${field} 必须是字符串。`);
  }
  return value;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new AiToolError('INVALID_ARGS', `参数 ${field} 必须是字符串。`);
  }
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw new AiToolError('INVALID_ARGS', `参数 ${field} 必须是布尔值。`);
  }
  return value;
}

function optionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AiToolError('INVALID_ARGS', `参数 ${field} 必须是有效数字。`);
  }
  return value;
}

function optionalPositiveInt(value: unknown, field: string): number | undefined {
  const num = optionalNumber(value, field);
  if (num === undefined) {
    return undefined;
  }
  if (num < 1 || !Number.isInteger(num)) {
    throw new AiToolError('INVALID_ARGS', `参数 ${field} 必须是正整数。`);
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
  throw new AiToolError('INVALID_ARGS', '参数 pathRoot 只支持 "remoteDir" 或 "jupyterRoot"。');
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
