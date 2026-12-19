import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, Implementation, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  AiToolError,
  type AiErrorCode,
  type AiToolName
} from './aiPolicy';
import { isConnectionError, isSessionError, KaggleError } from './errors';

export type McpServerInfo = Implementation;

export interface FormattedToolError {
  code: AiErrorCode;
  message: string;
  hint?: string;
  details?: Record<string, unknown>;
}

export type ToolCallExecutor = (
  toolName: AiToolName,
  args: Record<string, unknown>,
  signal?: AbortSignal
) => Promise<unknown>;

export type RawToolCallHandler = (
  toolName: AiToolName,
  args: Record<string, unknown>,
  signal?: AbortSignal
) => Promise<CallToolResult>;

export const KAGGLE_MCP_INSTRUCTIONS =
  'Kaggle Connector MCP operates on a connected Kaggle session (/kaggle/working and read-only /kaggle/input). Start with kaggle_status(includeMetrics:true) to check connection and hardware; list datasets with kaggle_list_dir(pathRoot:"kaggleInput") and kaggle_inspect_data; read tail logs with kaggle_read_file(tailLines); preview uploads with kaggle_upload(dryRun:true); edit code with kaggle_edit_file; operate on .ipynb with kaggle_notebook. Code execution, background jobs, and kernel control require allowCodeExecution. On SESSION_EXPIRED, prompt the user to run kaggle-connector connect or update the Jupyter URL in the extension sidebar.';

interface KaggleToolSpec {
  name: AiToolName;
  description: string;
  inputSchema: z.ZodObject<z.ZodRawShape>;
  annotations: ToolAnnotations;
}

const pathRootSchema = z
  .enum(['remoteDir', 'jupyterRoot'])
  .optional()
  .describe('Path root (default: remoteDir)');

const kernelTargetSchema = z
  .enum(['ai', 'primary', 'kernel'])
  .optional()
  .describe('Target kernel: ai (default managed persistent kernel) / primary (main notebook) / kernel (with kernelId)');

const editItemSchema = z.strictObject({
  oldText: z.string().min(1).describe('Text to replace'),
  newText: z.string().describe('Replacement text'),
  expectedMatches: z.number().int().min(1).optional(),
  replaceAll: z.boolean().optional()
});

const notebookCellTypeSchema = z.enum(['code', 'markdown', 'raw']);

const notebookCellOpSchema = z.strictObject({
  action: z.enum(['replace', 'insert', 'delete', 'move', 'clearOutputs']),
  index: z.number().int().min(0).optional().describe('0-based cell index'),
  fromIndex: z.number().int().min(0).optional().describe('Source index for move'),
  toIndex: z.number().int().min(0).optional().describe('Destination index for move'),
  cellId: z.string().min(1).optional().describe('Locate cell by cell ID'),
  cellType: notebookCellTypeSchema.optional(),
  source: z.string().optional().describe('Cell source for replace/insert'),
  clearOutputs: z.boolean().optional(),
  all: z.boolean().optional().describe('Clear outputs of all cells when action is clearOutputs')
});

export const KAGGLE_MCP_TOOL_SPECS: readonly KaggleToolSpec[] = [
  {
    name: 'kaggle_status',
    description:
      'Query connection status, working directory, and permissions; set includeMetrics=true to also fetch CPU/RAM/GPU memory/disk metrics and estimated time remaining before the 12h limit.',
    inputSchema: z.strictObject({
      freshProbe: z.boolean().optional().describe('Bypass cache and probe the live session'),
      includeMetrics: z.boolean().optional().describe('Include hardware and runtime metrics'),
      refreshMetrics: z
        .boolean()
        .optional()
        .describe('Force fresh hardware metrics collection (implies includeMetrics=true)')
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  },
  {
    name: 'kaggle_list_dir',
    description:
      'List remote directory entries; set pathRoot="kaggleInput" to list read-only mounted datasets under /kaggle/input.',
    inputSchema: z.strictObject({
      path: z.string().optional().describe('Subpath relative to pathRoot (empty for root)'),
      pathRoot: z
        .enum(['remoteDir', 'jupyterRoot', 'kaggleInput'])
        .optional()
        .describe('Path root (default: remoteDir; kaggleInput is read-only /kaggle/input)'),
      recursive: z.boolean().optional(),
      maxDepth: z.number().int().min(1).max(5).optional(),
      maxEntries: z.number().int().min(1).max(1000).optional(),
      includeSystem: z.boolean().optional()
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  },
  {
    name: 'kaggle_stat',
    description: 'Get metadata for a remote file or directory (existence, type, size, mtime, writable).',
    inputSchema: z.strictObject({
      path: z.string().min(1),
      pathRoot: pathRootSchema
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  },
  {
    name: 'kaggle_read_file',
    description:
      'Read a remote text file or .ipynb (stripOutputs=true by default); pass tailLines to read the trailing lines of large logs in O(tail).',
    inputSchema: z.strictObject({
      path: z.string().min(1),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
      tailLines: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe('Read the last N lines (ignores startLine/endLine)'),
      maxBytes: z.number().int().min(1024).optional(),
      stripOutputs: z.boolean().optional(),
      pathRoot: pathRootSchema
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  },
  {
    name: 'kaggle_write_file',
    description:
      'Create or overwrite a remote text file (overwrite=false by default; empty .ipynb initializes nbformat v4).',
    inputSchema: z.strictObject({
      path: z.string().min(1),
      content: z.string(),
      overwrite: z.boolean().optional(),
      createParents: z.boolean().optional(),
      expectedMtime: z.number().optional().describe('Optimistic lock epoch ms'),
      pathRoot: pathRootSchema
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    }
  },
  {
    name: 'kaggle_edit_file',
    description:
      'Apply exact search-and-replace edits to a remote text file (single oldText/newText or batch edits).',
    inputSchema: z.strictObject({
      path: z.string().min(1),
      oldText: z.string().optional(),
      newText: z.string().optional(),
      expectedMatches: z.number().int().min(1).optional(),
      replaceAll: z.boolean().optional(),
      edits: z.array(editItemSchema).min(1).optional(),
      expectedMtime: z.number().optional().describe('Optimistic lock epoch ms'),
      pathRoot: pathRootSchema
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    }
  },
  {
    name: 'kaggle_fs_op',
    description:
      'Remote filesystem operations: mkdir (path), move/copy (from/to; overwrite requires full), delete (path; requires full, non-empty directory requires recursive=true).',
    inputSchema: z.strictObject({
      action: z.enum(['mkdir', 'move', 'copy', 'delete']),
      path: z.string().min(1).optional().describe('Target path for mkdir/delete'),
      from: z.string().min(1).optional().describe('Source path for move/copy'),
      to: z.string().min(1).optional().describe('Destination path for move/copy'),
      overwrite: z.boolean().optional(),
      createParents: z.boolean().optional(),
      recursive: z.boolean().optional(),
      pathRoot: pathRootSchema
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    }
  },
  {
    name: 'kaggle_search_files',
    description:
      'Search files under the remote working directory by filename glob (namePattern) or literal/regex content (query).',
    inputSchema: z.strictObject({
      path: z.string().optional(),
      namePattern: z.string().optional(),
      query: z.string().optional(),
      isRegex: z.boolean().optional(),
      caseSensitive: z.boolean().optional(),
      includeGlobs: z.array(z.string().min(1)).max(20).optional(),
      excludeGlobs: z.array(z.string().min(1)).max(20).optional(),
      maxResults: z.number().int().min(1).max(200).optional(),
      contextLines: z.number().int().min(0).max(3).optional(),
      pathRoot: pathRootSchema
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  },
  {
    name: 'kaggle_inspect_data',
    description:
      'Read-only inspection for data files or directories (CSV/TSV/Parquet/Feather/JSON/JSONL/NPY/NPZ/images/directory stats). Defaults to root="kaggleInput"; set returnImage=true for image thumbnails.',
    inputSchema: z.strictObject({
      path: z.string().min(1),
      root: z.enum(['kaggleInput', 'remoteDir', 'jupyterRoot']).optional(),
      sampleRows: z.number().int().min(1).max(20).optional(),
      delimiter: z.string().max(4).optional(),
      returnImage: z.boolean().optional()
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  },
  {
    name: 'kaggle_upload',
    description:
      'Incrementally upload local workspace files/directories to Kaggle; set dryRun=true for a read-only diff preview (new/modified/unchanged/conflicts and optional remoteOnly).',
    inputSchema: z.strictObject({
      localPaths: z.array(z.string().min(1)).min(1).describe('Local workspace file or directory paths'),
      remoteTargetDir: z.string().optional(),
      pathMode: z.enum(['workspaceRelative', 'basename']).optional(),
      skipUnchanged: z.boolean().optional(),
      conflictPolicy: z.enum(['skipNewer', 'overwrite', 'fail']).optional(),
      excludeGlobs: z
        .array(z.string().min(1))
        .max(50)
        .optional()
        .describe('Additional exclude globs merged with project exclude and .kaggleignore'),
      dryRun: z.boolean().optional().describe('Preview diff only without writing remotely'),
      includeRemoteOnly: z.boolean().optional().describe('List remote-only files during dryRun'),
      pathRoot: pathRootSchema
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    }
  },
  {
    name: 'kaggle_download',
    description: 'Download a remote file or directory into a local workspace path.',
    inputSchema: z.strictObject({
      remotePath: z.string().min(1),
      localPath: z.string().min(1),
      overwrite: z.boolean().optional(),
      pathRoot: pathRootSchema
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    }
  },
  {
    name: 'kaggle_notebook',
    description:
      'Structured .ipynb operations: get (read cells and existing images), edit (apply cell operations), run (execute cells, requires allowCodeExecution; saves outputs and returns plots by default).',
    inputSchema: z.strictObject({
      action: z.enum(['get', 'edit', 'run']),
      path: z.string().min(1),
      startIndex: z.number().int().min(0).optional(),
      endIndex: z.number().int().min(0).optional(),
      cellTypes: z.array(notebookCellTypeSchema).min(1).optional(),
      includeOutputs: z.boolean().optional(),
      includeImages: z.boolean().optional().describe('Extract existing output images on get'),
      operations: z.array(notebookCellOpSchema).min(1).optional().describe('Cell edit operations'),
      expectedMtime: z.number().optional(),
      cellIndex: z.number().int().min(0).optional().describe('Single cell index to run'),
      cellIndices: z.array(z.number().int().min(0)).min(1).max(20).optional().describe('Multiple cell indices to run'),
      cellId: z.string().min(1).optional().describe('Cell ID to run'),
      target: kernelTargetSchema,
      kernelId: z.string().min(1).optional(),
      timeoutSeconds: z.number().int().min(1).max(150).optional(),
      saveOutputs: z.boolean().optional().describe('Write execution outputs back to .ipynb (default: true)'),
      returnImages: z.boolean().optional().describe('Return image attachments on run (default: true)'),
      maxImages: z.number().int().min(1).max(5).optional(),
      stopOnError: z.boolean().optional(),
      pathRoot: pathRootSchema
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    }
  },
  {
    name: 'kaggle_run_code',
    description:
      'Execute Python code in a remote kernel and return stdout/stderr/result/traceback and plots (default persistent AI kernel, max timeout 150s, requires allowCodeExecution).',
    inputSchema: z.strictObject({
      code: z.string().min(1),
      target: kernelTargetSchema,
      kernelId: z.string().min(1).optional(),
      timeoutSeconds: z.number().int().min(1).max(150).optional(),
      returnImages: z.boolean().optional(),
      maxImages: z.number().int().min(1).max(5).optional(),
      maxOutputChars: z.number().int().min(1000).max(200000).optional()
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    }
  },
  {
    name: 'kaggle_run_shell',
    description:
      'Run a short bash command in the remote working directory and return exitCode/stdout/stderr (max 150s, requires allowCodeExecution; use kaggle_job for long-running tasks).',
    inputSchema: z.strictObject({
      command: z.string().min(1),
      cwd: z.string().optional(),
      pathRoot: pathRootSchema,
      timeoutSeconds: z.number().int().min(1).max(150).optional(),
      maxOutputChars: z.number().int().min(1000).max(200000).optional(),
      env: z.record(z.string(), z.string()).optional()
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true
    }
  },
  {
    name: 'kaggle_job',
    description:
      'Background job management: start (detached process group, requires allowCodeExecution), list (all jobs), logs (status and tail logs), wait (poll until exit or timeout and return status/logs), stop (terminate process group, requires allowCodeExecution).',
    inputSchema: z.strictObject({
      action: z.enum(['start', 'list', 'logs', 'wait', 'stop']),
      jobId: z.string().min(1).optional(),
      command: z.string().min(1).optional().describe('Command for start'),
      name: z.string().max(120).optional(),
      cwd: z.string().optional(),
      pathRoot: pathRootSchema,
      logPath: z.string().optional(),
      env: z.record(z.string(), z.string()).optional(),
      tailLines: z.number().int().min(1).max(500).optional(),
      maxBytes: z.number().int().min(1024).optional(),
      timeoutSeconds: z.number().int().min(1).max(150).optional().describe('Wait timeout in seconds (default: 60)'),
      pollIntervalSeconds: z
        .number()
        .int()
        .min(1)
        .max(30)
        .optional()
        .describe('Poll interval in seconds for wait (default: 3)'),
      force: z.boolean().optional().describe('Send SIGKILL immediately on stop')
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    }
  },
  {
    name: 'kaggle_kernel',
    description:
      'Jupyter kernel management: list (active kernels and roles), interrupt/restart/shutdown (control kernel lifecycle, requires allowCodeExecution; shutting down primary kernel requires explicit kernelId).',
    inputSchema: z.strictObject({
      action: z.enum(['list', 'interrupt', 'restart', 'shutdown']),
      target: kernelTargetSchema,
      kernelId: z.string().min(1).optional()
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    }
  }
];

const TOOL_NAME_SET = new Set<string>(KAGGLE_MCP_TOOL_SPECS.map((tool) => tool.name));

export function isKnownAiToolName(value: unknown): value is AiToolName {
  return typeof value === 'string' && TOOL_NAME_SET.has(value);
}

import { redactSensitiveUrls } from './url';
export { redactSensitiveUrls } from './url';

export function classifyAiToolError(error: unknown): FormattedToolError {
  if (error instanceof AiToolError) {
    return {
      code: error.code,
      message: redactSensitiveUrls(error.message),
      hint: error.hint ? redactSensitiveUrls(error.hint) : undefined,
      details: error.details
    };
  }

  if (error instanceof KaggleError) {
    if (isSessionError(error)) {
      return {
        code: 'SESSION_EXPIRED',
        message: redactSensitiveUrls(error.message),
        hint:
          'Kaggle session expired or authentication failed. Stop retrying and prompt the user to run kaggle-connector connect or update the Jupyter URL in the extension sidebar.'
      };
    }
    if (error.kind === 'notFound') {
      return {
        code: 'NOT_FOUND',
        message: redactSensitiveUrls(error.message),
        hint: error.hint ? redactSensitiveUrls(error.hint) : undefined
      };
    }
    if (error.kind === 'forbidden') {
      return {
        code: 'FORBIDDEN',
        message: redactSensitiveUrls(error.message),
        hint: error.hint ? redactSensitiveUrls(error.hint) : undefined
      };
    }
    if (error.kind === 'tooLarge') {
      return {
        code: 'TOO_LARGE',
        message: redactSensitiveUrls(error.message),
        hint: error.hint ? redactSensitiveUrls(error.hint) : undefined
      };
    }
    if (error.kind === 'cancelled') {
      return {
        code: 'CANCELLED',
        message: redactSensitiveUrls(error.message)
      };
    }
    if (error.kind === 'badRequest') {
      return {
        code: error.status === 409 ? 'CONFLICT' : 'INVALID_ARGS',
        message: redactSensitiveUrls(error.message),
        hint: error.hint ? redactSensitiveUrls(error.hint) : undefined
      };
    }
    if (error.kind === 'timeout') {
      return {
        code: 'TIMEOUT',
        message: redactSensitiveUrls(error.message),
        hint: error.hint ? redactSensitiveUrls(error.hint) : undefined
      };
    }
    if (isConnectionError(error)) {
      return {
        code: 'NETWORK_ERROR',
        message: redactSensitiveUrls(error.message),
        hint: error.hint ? redactSensitiveUrls(error.hint) : undefined
      };
    }
    return {
      code: 'INTERNAL_ERROR',
      message: redactSensitiveUrls(error.message),
      hint: error.hint ? redactSensitiveUrls(error.hint) : undefined
    };
  }

  const message = error instanceof Error ? error.message : String(error);
  return {
    code: 'INTERNAL_ERROR',
    message: redactSensitiveUrls(message || 'Unknown error')
  };
}

export interface AiToolImageAttachment {
  data: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
}

export interface AiRichToolResult {
  readonly __kcRichResult: true;
  readonly data: Record<string, unknown>;
  readonly images?: readonly AiToolImageAttachment[];
}

export function createRichToolResult(
  data: Record<string, unknown>,
  images?: readonly AiToolImageAttachment[]
): AiRichToolResult {
  return {
    __kcRichResult: true,
    data,
    images: images && images.length > 0 ? [...images] : undefined
  };
}

export function isRichToolResult(value: unknown): value is AiRichToolResult {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    (value as { __kcRichResult?: unknown }).__kcRichResult === true &&
    typeof (value as { data?: unknown }).data === 'object' &&
    (value as { data?: unknown }).data !== null
  );
}

export function formatToolSuccessResult(data: unknown): CallToolResult {
  if (isRichToolResult(data)) {
    const content: CallToolResult['content'] = [
      {
        type: 'text',
        text: JSON.stringify(data.data, null, 2)
      }
    ];
    if (data.images && data.images.length > 0) {
      for (const image of data.images) {
        content.push({
          type: 'image',
          data: image.data,
          mimeType: image.mimeType
        });
      }
    }
    return {
      content,
      structuredContent: data.data,
      isError: false
    };
  }

  const structuredContent =
    data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : { result: data };
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(data, null, 2)
      }
    ],
    structuredContent,
    isError: false
  };
}

export function formatToolErrorResult(error: unknown): CallToolResult {
  const formatted = classifyAiToolError(error);
  const payload = { ok: false, error: formatted };
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2)
      }
    ],
    structuredContent: payload,
    isError: true
  };
}

export function wrapToolExecutor(executeTool: ToolCallExecutor): RawToolCallHandler {
  return async (toolName, args, signal) => {
    try {
      const data = await executeTool(toolName, args, signal);
      return formatToolSuccessResult(data);
    } catch (error) {
      return formatToolErrorResult(error);
    }
  };
}

export interface CreateKaggleMcpServerOptions {
  serverInfo: McpServerInfo;
  /** High-level executor returning raw tool data (wrapped into CallToolResult automatically). */
  executeTool?: ToolCallExecutor;
  /** Low-level handler returning a pre-built CallToolResult. */
  callTool?: RawToolCallHandler;
}

/**
 * Create an official SDK `McpServer` instance with all 16 Kaggle Connector
 * tools registered using concise Zod schemas and structured error redaction.
 */
export function createKaggleMcpServer(options: CreateKaggleMcpServerOptions): McpServer {
  const handler =
    options.callTool ??
    (options.executeTool ? wrapToolExecutor(options.executeTool) : undefined);
  if (!handler) {
    throw new Error('createKaggleMcpServer requires executeTool or callTool');
  }

  const server = new McpServer(options.serverInfo, {
    instructions: KAGGLE_MCP_INSTRUCTIONS
  });

  for (const spec of KAGGLE_MCP_TOOL_SPECS) {
    server.registerTool(
      spec.name,
      {
        description: spec.description,
        inputSchema: spec.inputSchema,
        annotations: spec.annotations
      },
      async (args, extra) => {
        const record =
          args && typeof args === 'object' && !Array.isArray(args)
            ? (args as Record<string, unknown>)
            : {};
        return handler(spec.name, record, extra.signal);
      }
    );
  }

  return server;
}
