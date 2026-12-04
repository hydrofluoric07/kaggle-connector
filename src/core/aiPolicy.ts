import * as path from 'node:path';
import { isInsideOrEqual } from './paths';
import { isRemoteInsideOrEqual } from './remoteActions';
import { joinRemotePath, normalizeRemotePath } from './url';

export type AiPermissionMode = 'readOnly' | 'readWrite' | 'full';

export type AiToolName =
  | 'kaggle_status'
  | 'kaggle_list_dir'
  | 'kaggle_stat'
  | 'kaggle_read_file'
  | 'kaggle_write_file'
  | 'kaggle_edit_file'
  | 'kaggle_mkdir'
  | 'kaggle_move'
  | 'kaggle_copy'
  | 'kaggle_delete'
  | 'kaggle_upload'
  | 'kaggle_download';

export type AiErrorCode =
  | 'SESSION_EXPIRED'
  | 'NOT_CONNECTED'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'CONFLICT'
  | 'PERMISSION_DENIED'
  | 'OUT_OF_SCOPE'
  | 'BINARY_FILE'
  | 'TOO_LARGE'
  | 'INVALID_ARGS'
  | 'NETWORK_ERROR'
  | 'CANCELLED'
  | 'INTERNAL_ERROR';

export type McpConfigFormat = 'mcpServers' | 'vscode' | 'claudeCli' | 'codexToml';

export const DEFAULT_AI_MAX_READ_BYTES = 256 * 1024;
export const MIN_AI_MAX_READ_BYTES = 16 * 1024;
export const MAX_AI_MAX_READ_BYTES = 4 * 1024 * 1024;

export class AiToolError extends Error {
  readonly code: AiErrorCode;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: AiErrorCode,
    message: string,
    options: { hint?: string; details?: Record<string, unknown>; cause?: unknown } = {}
  ) {
    super(message);
    this.name = 'AiToolError';
    this.code = code;
    this.hint = options.hint;
    this.details = options.details;
    if (options.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }
}

const READ_ONLY_TOOLS = new Set<AiToolName>([
  'kaggle_status',
  'kaggle_list_dir',
  'kaggle_stat',
  'kaggle_read_file',
  'kaggle_download'
]);

const WRITE_TOOLS = new Set<AiToolName>([
  'kaggle_write_file',
  'kaggle_edit_file',
  'kaggle_mkdir',
  'kaggle_move',
  'kaggle_copy',
  'kaggle_upload'
]);

const DELETE_TOOLS = new Set<AiToolName>(['kaggle_delete']);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.bmp',
  '.webp',
  '.ico',
  '.tif',
  '.tiff',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.parquet',
  '.feather',
  '.arrow',
  '.avro',
  '.orc',
  '.pt',
  '.pth',
  '.ckpt',
  '.safetensors',
  '.onnx',
  '.bin',
  '.pb',
  '.h5',
  '.hdf5',
  '.npy',
  '.npz',
  '.pkl',
  '.pickle',
  '.joblib',
  '.db',
  '.sqlite',
  '.sqlite3',
  '.so',
  '.dll',
  '.dylib',
  '.exe',
  '.wasm',
  '.pyc',
  '.pyo',
  '.whl',
  '.mp3',
  '.wav',
  '.flac',
  '.ogg',
  '.mp4',
  '.mkv',
  '.avi',
  '.mov',
  '.webm',
  '.ttf',
  '.otf',
  '.woff',
  '.woff2'
]);

export function normalizeAiPermissionMode(value: unknown): AiPermissionMode {
  if (value === 'readOnly' || value === 'full') {
    return value;
  }
  return 'readWrite';
}

export function clampAiMaxReadBytes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_AI_MAX_READ_BYTES;
  }
  return Math.min(MAX_AI_MAX_READ_BYTES, Math.max(MIN_AI_MAX_READ_BYTES, Math.floor(value)));
}

export function isToolAllowed(tool: AiToolName, mode: AiPermissionMode): boolean {
  if (READ_ONLY_TOOLS.has(tool)) {
    return true;
  }
  if (WRITE_TOOLS.has(tool)) {
    return mode === 'readWrite' || mode === 'full';
  }
  if (DELETE_TOOLS.has(tool)) {
    return mode === 'full';
  }
  return false;
}

export function assertToolAllowed(tool: AiToolName, mode: AiPermissionMode): void {
  if (isToolAllowed(tool, mode)) {
    return;
  }
  const required = DELETE_TOOLS.has(tool) ? 'full' : 'readWrite 或 full';
  throw new AiToolError(
    'PERMISSION_DENIED',
    `当前 AI 权限模式为 "${mode}"，不允许执行 ${tool}。`,
    {
      hint: `如需允许该操作，请在插件设置中将 kaggleConnector.ai.permissionMode 调整为 ${required}。`,
      details: { tool, permissionMode: mode }
    }
  );
}

/**
 * Resolve a user/AI-supplied remote path against REMOTE_DIR and enforce scope.
 *
 * Conventions:
 * - Empty / "." / "/" resolves to `remoteDir` when `remoteDir` is configured,
 *   or Jupyter root ("") when `allowOutsideRemoteDir` is enabled and explicit root is requested.
 * - Paths already starting with `<remoteDir>/` or equal to `<remoteDir>` are treated as
 *   already anchored to Jupyter root (so AI never accidentally double-prefixes).
 * - Other relative paths resolve under `remoteDir` unless `allowOutsideRemoteDir` is true
 *   and `scope === 'jupyterRoot'`.
 */
export function resolveScopedRemotePath(
  inputPath: string | undefined,
  options: {
    remoteDir: string;
    allowOutsideRemoteDir: boolean;
    allowEmptyAsRemoteDir?: boolean;
    pathRoot?: 'remoteDir' | 'jupyterRoot';
  }
): string {
  const remoteDir = normalizeRemotePath(options.remoteDir);
  const raw = (inputPath ?? '').trim();

  if (options.pathRoot === 'jupyterRoot' && !options.allowOutsideRemoteDir) {
    throw new AiToolError(
      'OUT_OF_SCOPE',
      '当前未允许访问工作目录（REMOTE_DIR）以外的路径。',
      {
        hint: '请在插件设置中启用 kaggleConnector.ai.allowOutsideRemoteDir，或仅使用相对于当前工作目录的路径。'
      }
    );
  }

  let normalizedInput: string;
  try {
    normalizedInput = normalizeRemotePath(raw);
  } catch (error) {
    throw new AiToolError(
      'INVALID_ARGS',
      error instanceof Error ? error.message : '远端路径无效',
      { cause: error }
    );
  }

  let resolved: string;
  if (!normalizedInput) {
    if (options.pathRoot === 'jupyterRoot') {
      resolved = '';
    } else if (options.allowEmptyAsRemoteDir !== false) {
      if (!remoteDir) {
        throw new AiToolError('INVALID_ARGS', '尚未配置远端工作目录（REMOTE_DIR），且未提供路径。', {
          hint: '请先在侧栏配置工作目录（REMOTE_DIR）。'
        });
      }
      resolved = remoteDir;
    } else {
      throw new AiToolError('INVALID_ARGS', '远端路径不能为空。');
    }
  } else if (options.pathRoot === 'jupyterRoot') {
    resolved = normalizedInput;
  } else if (!remoteDir) {
    if (!options.allowOutsideRemoteDir) {
      throw new AiToolError('INVALID_ARGS', '尚未配置远端工作目录（REMOTE_DIR）。', {
        hint: '请先在侧栏配置工作目录（REMOTE_DIR）。'
      });
    }
    resolved = normalizedInput;
  } else if (isRemoteInsideOrEqual(remoteDir, normalizedInput)) {
    resolved = normalizedInput;
  } else {
    resolved = joinRemotePath(remoteDir, normalizedInput);
  }

  if (!options.allowOutsideRemoteDir) {
    if (!remoteDir) {
      throw new AiToolError('INVALID_ARGS', '尚未配置远端工作目录（REMOTE_DIR）。', {
        hint: '请先在侧栏配置工作目录（REMOTE_DIR）。'
      });
    }
    if (!isRemoteInsideOrEqual(remoteDir, resolved)) {
      throw new AiToolError(
        'OUT_OF_SCOPE',
        `远端路径 "${resolved || '/'}" 超出了允许的工作目录范围 "${remoteDir}"。`,
        {
          hint: '请使用工作目录内的路径，或在插件设置中开启 kaggleConnector.ai.allowOutsideRemoteDir。',
          details: { resolvedPath: resolved, remoteDir }
        }
      );
    }
  }

  return resolved;
}

export function assertDeletableRemotePath(resolvedPath: string, remoteDir: string): void {
  const normalizedTarget = normalizeRemotePath(resolvedPath);
  const normalizedRoot = normalizeRemotePath(remoteDir);
  if (!normalizedTarget) {
    throw new AiToolError('OUT_OF_SCOPE', '禁止删除 Jupyter 根目录（/kaggle/working）。');
  }
  if (normalizedRoot && normalizedTarget === normalizedRoot) {
    throw new AiToolError(
      'OUT_OF_SCOPE',
      `禁止直接删除整个工作目录根目录 "${normalizedRoot}"。`,
      { hint: '如需清理文件，请指定工作目录内的具体子文件或子目录。' }
    );
  }
}

export interface LocalPathResolution {
  /** Resolved absolute path on disk. */
  resolvedPath: string;
  /** Matched workspace root that authorizes this path. */
  workspaceRoot: string;
}

/**
 * Resolve a local file/folder path and verify it stays strictly within one of
 * the open VS Code workspace folders (including after symlink resolution).
 */
export async function resolveScopedLocalPath(
  inputPath: string,
  workspaceRoots: readonly string[],
  resolveRealPath: (target: string) => Promise<string>
): Promise<LocalPathResolution> {
  const trimmed = (inputPath ?? '').trim();
  if (!trimmed) {
    throw new AiToolError('INVALID_ARGS', '本地路径不能为空。');
  }
  if (workspaceRoots.length === 0) {
    throw new AiToolError('OUT_OF_SCOPE', '当前 VS Code 未打开任何本地工作区文件夹，无法访问本地磁盘。', {
      hint: '请先在 VS Code 中打开一个本地项目文件夹后再使用上传/下载工具。'
    });
  }

  const normalizedRoots = workspaceRoots.map((root) => path.resolve(root));
  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(normalizedRoots[0], trimmed);

  const matchedRoot = normalizedRoots.find((root) => isInsideOrEqual(root, candidate));
  if (!matchedRoot) {
    throw new AiToolError(
      'OUT_OF_SCOPE',
      `本地路径 "${trimmed}" 不在当前打开的 VS Code 工作区内，已被安全拦截。`,
      {
        hint: '出于安全限制，上传与下载工具仅允许访问当前工作区目录内的文件。',
        details: { workspaceRoots: normalizedRoots }
      }
    );
  }

  const realRoot = await resolveNearestExistingRealPath(matchedRoot, resolveRealPath);
  const realCandidate = await resolveNearestExistingRealPath(candidate, resolveRealPath);
  if (!isInsideOrEqual(realRoot, realCandidate)) {
    throw new AiToolError(
      'OUT_OF_SCOPE',
      `本地路径 "${trimmed}" 解析符号链接后逃逸出工作区，已被安全拦截。`,
      { details: { workspaceRoot: matchedRoot } }
    );
  }

  return { resolvedPath: candidate, workspaceRoot: matchedRoot };
}

async function resolveNearestExistingRealPath(
  target: string,
  resolveRealPath: (p: string) => Promise<string>
): Promise<string> {
  const tail: string[] = [];
  let current = path.resolve(target);
  while (true) {
    try {
      const real = await resolveRealPath(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (error) {
      const code = (error as { code?: unknown } | undefined)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return path.resolve(target);
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

export function detectBinaryBuffer(bytes: Uint8Array, remotePath?: string): boolean {
  if (remotePath) {
    const ext = path.posix.extname(remotePath.toLowerCase());
    if (ext && BINARY_EXTENSIONS.has(ext)) {
      return true;
    }
  }
  const limit = Math.min(bytes.length, 8192);
  for (let index = 0; index < limit; index += 1) {
    if (bytes[index] === 0) {
      return true;
    }
  }
  return false;
}

export interface SlicedTextResult {
  content: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  returnedBytes: number;
  totalBytes: number;
  truncated: boolean;
  truncatedBy?: 'lines' | 'maxBytes';
}

export function sliceTextContent(
  text: string,
  options: {
    startLine?: number;
    endLine?: number;
    maxBytes?: number;
  } = {}
): SlicedTextResult {
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (text.length === 0) {
    return {
      content: '',
      startLine: 1,
      endLine: 0,
      totalLines: 0,
      returnedBytes: 0,
      totalBytes: 0,
      truncated: false
    };
  }

  const lines = text.split(/\r?\n/);
  const totalLines = lines.length;
  const startLine =
    options.startLine !== undefined ? Math.max(1, Math.floor(options.startLine)) : 1;
  const requestedEnd =
    options.endLine !== undefined ? Math.floor(options.endLine) : totalLines;

  if (options.endLine !== undefined && requestedEnd < startLine) {
    throw new AiToolError('INVALID_ARGS', `endLine (${requestedEnd}) 不能小于 startLine (${startLine})。`);
  }

  if (startLine > totalLines) {
    return {
      content: '',
      startLine,
      endLine: startLine - 1,
      totalLines,
      returnedBytes: 0,
      totalBytes,
      truncated: false
    };
  }

  const clampedEnd = Math.min(totalLines, requestedEnd);
  const selected = lines.slice(startLine - 1, clampedEnd);
  const maxBytes = options.maxBytes ?? DEFAULT_AI_MAX_READ_BYTES;

  const kept: string[] = [];
  let bytesUsed = 0;
  let truncatedByBytes = false;

  for (let i = 0; i < selected.length; i += 1) {
    const line = selected[i];
    const lineBytes = Buffer.byteLength(i === 0 ? line : `\n${line}`, 'utf8');
    if (bytesUsed + lineBytes > maxBytes) {
      if (kept.length === 0) {
        // Always return at least a prefix of the first line when a single line exceeds maxBytes.
        const prefix = truncateUtf8(line, Math.max(64, maxBytes));
        kept.push(prefix);
        bytesUsed = Buffer.byteLength(prefix, 'utf8');
      }
      truncatedByBytes = true;
      break;
    }
    kept.push(line);
    bytesUsed += lineBytes;
  }

  const endLine = startLine + kept.length - 1;
  const truncatedByLines = clampedEnd < totalLines || startLine > 1;
  const truncated = truncatedByBytes || truncatedByLines;
  const truncatedBy = truncatedByBytes ? 'maxBytes' : truncatedByLines ? 'lines' : undefined;

  return {
    content: kept.join('\n'),
    startLine,
    endLine,
    totalLines,
    returnedBytes: bytesUsed,
    totalBytes,
    truncated,
    truncatedBy
  };
}

function truncateUtf8(input: string, maxBytes: number): string {
  const buf = Buffer.from(input, 'utf8');
  if (buf.length <= maxBytes) {
    return input;
  }
  let end = maxBytes;
  // Back off UTF-8 continuation bytes (10xxxxxx) to avoid splitting a multi-byte character.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

export interface StripNotebookResult {
  text: string;
  stripped: boolean;
  strippedOutputsCount: number;
  warning?: string;
}

const MAX_STREAM_OUTPUT_CHARS = 2000;

/**
 * Strip heavy outputs (especially base64 images / large HTML / long stdout) from
 * an `.ipynb` JSON string so AI context is not blown up while preserving all
 * code/markdown cells and concise output summaries.
 */
export function stripNotebookOutputs(rawJson: string): StripNotebookResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return {
      text: rawJson,
      stripped: false,
      strippedOutputsCount: 0,
      warning: 'Notebook JSON 解析失败，返回原始文本。'
    };
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { cells?: unknown }).cells)) {
    return { text: rawJson, stripped: false, strippedOutputsCount: 0 };
  }

  const notebook = parsed as { cells: unknown[] };
  let strippedOutputsCount = 0;

  for (const cell of notebook.cells) {
    if (!cell || typeof cell !== 'object') {
      continue;
    }
    const cellObj = cell as { outputs?: unknown; attachments?: unknown };
    if (cellObj.attachments && typeof cellObj.attachments === 'object') {
      cellObj.attachments = { _omitted: 'attachments stripped to save tokens' };
      strippedOutputsCount += 1;
    }
    if (!Array.isArray(cellObj.outputs)) {
      continue;
    }
    cellObj.outputs = cellObj.outputs.map((output) => {
      if (!output || typeof output !== 'object') {
        return output;
      }
      const out = { ...(output as Record<string, unknown>) };
      if (out.output_type === 'stream' && out.text !== undefined) {
        const joined = Array.isArray(out.text) ? out.text.join('') : String(out.text);
        if (joined.length > MAX_STREAM_OUTPUT_CHARS) {
          out.text = `${joined.slice(0, MAX_STREAM_OUTPUT_CHARS)}\n...[truncated ${joined.length - MAX_STREAM_OUTPUT_CHARS} chars]`;
          strippedOutputsCount += 1;
        }
        return out;
      }
      if (out.data && typeof out.data === 'object') {
        const data = { ...(out.data as Record<string, unknown>) };
        for (const [mime, value] of Object.entries(data)) {
          if (
            /^image\//i.test(mime) ||
            /^audio\//i.test(mime) ||
            /^video\//i.test(mime) ||
            mime === 'application/pdf' ||
            mime === 'text/html'
          ) {
            const rawLen = Array.isArray(value)
              ? value.reduce((sum, item) => sum + String(item).length, 0)
              : typeof value === 'string'
                ? value.length
                : JSON.stringify(value).length;
            if (/^image\//i.test(mime) || rawLen > MAX_STREAM_OUTPUT_CHARS) {
              data[mime] = `[omitted ${mime}, ${rawLen} chars; pass stripOutputs=false to read raw]`;
              strippedOutputsCount += 1;
            }
          } else if (mime === 'text/plain') {
            const joined = Array.isArray(value) ? value.join('') : String(value);
            if (joined.length > MAX_STREAM_OUTPUT_CHARS) {
              data[mime] = `${joined.slice(0, MAX_STREAM_OUTPUT_CHARS)}\n...[truncated ${joined.length - MAX_STREAM_OUTPUT_CHARS} chars]`;
              strippedOutputsCount += 1;
            }
          }
        }
        out.data = data;
      }
      return out;
    });
  }

  return {
    text: `${JSON.stringify(notebook, null, 2)}\n`,
    stripped: true,
    strippedOutputsCount
  };
}

export interface TextEditOperation {
  oldText: string;
  newText: string;
  expectedMatches?: number;
  replaceAll?: boolean;
}

export interface ApplyTextEditResult {
  content: string;
  totalReplacements: number;
  editSummaries: Array<{
    index: number;
    matches: number;
    firstLineBefore: number;
    lineDelta: number;
  }>;
}

/**
 * Apply one or more exact search-and-replace edits in order with strict match
 * verification so ambiguous or stale edits fail safely before writing remotely.
 */
export function applySearchReplaceEdits(
  original: string,
  edits: readonly TextEditOperation[]
): ApplyTextEditResult {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new AiToolError('INVALID_ARGS', 'edits 不能为空，至少需要提供一处替换。');
  }

  let current = original;
  let totalReplacements = 0;
  const editSummaries: ApplyTextEditResult['editSummaries'] = [];

  for (let index = 0; index < edits.length; index += 1) {
    const edit = edits[index];
    if (typeof edit.oldText !== 'string' || edit.oldText.length === 0) {
      throw new AiToolError('INVALID_ARGS', `第 ${index + 1} 处编辑的 oldText 不能为空。`);
    }
    if (typeof edit.newText !== 'string') {
      throw new AiToolError('INVALID_ARGS', `第 ${index + 1} 处编辑的 newText 必须是字符串。`);
    }

    const positions = findAllOccurrences(current, edit.oldText);
    const matchCount = positions.length;

    if (matchCount === 0) {
      throw new AiToolError(
        'CONFLICT',
        `第 ${index + 1} 处编辑未找到匹配的 oldText。`,
        {
          hint: '请先调用 kaggle_read_file 核对最新文件内容后再重试。',
          details: { editIndex: index, matchCount: 0 }
        }
      );
    }

    const expected =
      edit.expectedMatches !== undefined
        ? Math.floor(edit.expectedMatches)
        : edit.replaceAll
          ? undefined
          : 1;

    if (expected !== undefined && matchCount !== expected) {
      throw new AiToolError(
        'CONFLICT',
        `第 ${index + 1} 处编辑匹配到 ${matchCount} 处，但期望匹配 ${expected} 处。`,
        {
          hint: '请补充更多上下文使 oldText 唯一，或显式设置 replaceAll: true / expectedMatches。',
          details: { editIndex: index, matchCount, expectedMatches: expected }
        }
      );
    }

    const firstLineBefore = countLinesBefore(current, positions[0]);
    const oldLines = edit.oldText.split(/\r?\n/).length;
    const newLines = edit.newText.split(/\r?\n/).length;
    const replacedCount = edit.replaceAll || expected !== 1 ? matchCount : 1;

    if (replacedCount === 1) {
      const pos = positions[0];
      current =
        current.slice(0, pos) + edit.newText + current.slice(pos + edit.oldText.length);
    } else {
      current = current.split(edit.oldText).join(edit.newText);
    }

    totalReplacements += replacedCount;
    editSummaries.push({
      index,
      matches: replacedCount,
      firstLineBefore,
      lineDelta: (newLines - oldLines) * replacedCount
    });
  }

  return { content: current, totalReplacements, editSummaries };
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  const result: number[] = [];
  let cursor = 0;
  while (cursor <= haystack.length) {
    const idx = haystack.indexOf(needle, cursor);
    if (idx < 0) {
      break;
    }
    result.push(idx);
    cursor = idx + needle.length;
  }
  return result;
}

function countLinesBefore(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
    }
  }
  return line;
}

export interface FormatMcpConfigOptions {
  /** Absolute path to the stable mcp-stdio.js launcher script. */
  scriptPath: string;
  /** Optional explicit workspace path to pin this config to one VS Code window. */
  workspacePath?: string;
  /** Server name in client config. Defaults to "kaggle-connector". */
  serverName?: string;
}

export function formatMcpClientConfig(
  format: McpConfigFormat,
  options: FormatMcpConfigOptions
): string {
  const serverName = options.serverName || 'kaggle-connector';
  const args = [options.scriptPath];
  if (options.workspacePath) {
    args.push('--workspace', options.workspacePath);
  }

  switch (format) {
    case 'mcpServers':
      return JSON.stringify(
        {
          mcpServers: {
            [serverName]: {
              command: 'node',
              args
            }
          }
        },
        null,
        2
      );

    case 'vscode':
      return JSON.stringify(
        {
          servers: {
            [serverName]: {
              type: 'stdio',
              command: 'node',
              args
            }
          }
        },
        null,
        2
      );

    case 'claudeCli': {
      const quotedArgs = args.map(quoteShellArg).join(' ');
      return `claude mcp add ${serverName} -- node ${quotedArgs}`;
    }

    case 'codexToml': {
      const tomlArgs = args.map((item) => JSON.stringify(item)).join(', ');
      return [
        `[mcp_servers.${serverName}]`,
        `command = "node"`,
        `args = [${tomlArgs}]`
      ].join('\n');
    }
  }
}

function quoteShellArg(arg: string): string {
  if (/^[a-zA-Z0-9_./:@=-]+$/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/(["\\$`])/g, '\\$1')}"`;
}
