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
  'Kaggle Connector MCP 操作已连接的 Kaggle 会话（/kaggle/working 与只读 /kaggle/input）。先用 kaggle_status(includeMetrics:true) 查连接与硬件；列数据集用 kaggle_list_dir(pathRoot:"kaggleInput") 与 kaggle_inspect_data；读尾行日志用 kaggle_read_file(tailLines)；上传前用 kaggle_upload(dryRun:true) 预览差异；改代码用 kaggle_edit_file；操作 .ipynb 用 kaggle_notebook；代码/后台任务/内核控制需开启执行开关。收到 SESSION_EXPIRED 请提示用户在侧栏更新 Jupyter URL。';

interface KaggleToolSpec {
  name: AiToolName;
  description: string;
  inputSchema: z.ZodObject<z.ZodRawShape>;
  annotations: ToolAnnotations;
}

const pathRootSchema = z
  .enum(['remoteDir', 'jupyterRoot'])
  .optional()
  .describe('路径基准（默认 remoteDir）');

const kernelTargetSchema = z
  .enum(['ai', 'primary', 'kernel'])
  .optional()
  .describe('目标内核：ai（默认托管持久内核）/ primary（主 Notebook）/ kernel（配合 kernelId）');

const editItemSchema = z.strictObject({
  oldText: z.string().min(1).describe('原文本'),
  newText: z.string().describe('替换文本'),
  expectedMatches: z.number().int().min(1).optional(),
  replaceAll: z.boolean().optional()
});

const notebookCellTypeSchema = z.enum(['code', 'markdown', 'raw']);

const notebookCellOpSchema = z.strictObject({
  action: z.enum(['replace', 'insert', 'delete', 'move', 'clearOutputs']),
  index: z.number().int().min(0).optional().describe('0-based 索引'),
  fromIndex: z.number().int().min(0).optional().describe('move 源索引'),
  toIndex: z.number().int().min(0).optional().describe('move 目标索引'),
  cellId: z.string().min(1).optional().describe('按 Cell ID 定位'),
  cellType: notebookCellTypeSchema.optional(),
  source: z.string().optional().describe('replace/insert 源码'),
  clearOutputs: z.boolean().optional(),
  all: z.boolean().optional().describe('clearOutputs 清空全部')
});

export const KAGGLE_MCP_TOOL_SPECS: readonly KaggleToolSpec[] = [
  {
    name: 'kaggle_status',
    description:
      '查询连接状态、工作目录与权限；设 includeMetrics=true 可同时获取 CPU/RAM/GPU 显存/磁盘及距 12h 上限预估剩余时间。',
    inputSchema: z.strictObject({
      freshProbe: z.boolean().optional().describe('跳过缓存实时探活'),
      includeMetrics: z.boolean().optional().describe('是否附带硬件与运行状态指标'),
      refreshMetrics: z.boolean().optional().describe('强制重新采集硬件指标（隐含 includeMetrics=true）')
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
      '列出远端目录内容；pathRoot="kaggleInput" 可只读列出 /kaggle/input 挂载数据集。',
    inputSchema: z.strictObject({
      path: z.string().optional().describe('子路径（留空为基准根目录）'),
      pathRoot: z
        .enum(['remoteDir', 'jupyterRoot', 'kaggleInput'])
        .optional()
        .describe('路径基准（默认 remoteDir；kaggleInput 为只读 /kaggle/input）'),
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
    description: '获取远端单个文件或目录元信息（存在性、类型、大小、修改时间、可写性）。',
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
      '读取远端文本或 .ipynb（默认 stripOutputs=true）；传 tailLines 可直接 O(tail) 读大日志末尾行。',
    inputSchema: z.strictObject({
      path: z.string().min(1),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
      tailLines: z.number().int().min(1).max(500).optional().describe('读取末尾 N 行（忽略 startLine/endLine）'),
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
    description: '新建或覆写远端文本文件（默认 overwrite=false；空 .ipynb 自动生成 nbformat v4）。',
    inputSchema: z.strictObject({
      path: z.string().min(1),
      content: z.string(),
      overwrite: z.boolean().optional(),
      createParents: z.boolean().optional(),
      expectedMtime: z.number().optional().describe('乐观锁 epoch ms'),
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
    description: '对远端文本文件执行精准搜索替换（单处 oldText/newText 或批量 edits）。',
    inputSchema: z.strictObject({
      path: z.string().min(1),
      oldText: z.string().optional(),
      newText: z.string().optional(),
      expectedMatches: z.number().int().min(1).optional(),
      replaceAll: z.boolean().optional(),
      edits: z.array(editItemSchema).min(1).optional(),
      expectedMtime: z.number().optional().describe('乐观锁 epoch ms'),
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
      '远端文件系统管理：mkdir（需 path）、move/copy（需 from/to，覆盖需 full）、delete（需 path 且需 full，删非空目录需 recursive=true）。',
    inputSchema: z.strictObject({
      action: z.enum(['mkdir', 'move', 'copy', 'delete']),
      path: z.string().min(1).optional().describe('mkdir/delete 目标路径'),
      from: z.string().min(1).optional().describe('move/copy 源路径'),
      to: z.string().min(1).optional().describe('move/copy 目标路径'),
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
    description: '在远端工作目录内按文件名 glob（namePattern）或内容字面/正则（query）搜索文件。',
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
      '只读预览数据文件或目录（CSV/TSV/Parquet/Feather/JSON/JSONL/NPY/NPZ/图片/目录统计），默认 root="kaggleInput"；图片可设 returnImage=true 看缩略图。',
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
      '增量上传本地工作区文件/目录到 Kaggle；设 dryRun=true 仅执行只读差异预览（返回新增/修改/未变/冲突及可选 remoteOnly）。',
    inputSchema: z.strictObject({
      localPaths: z.array(z.string().min(1)).min(1).describe('本地工作区内文件或目录路径'),
      remoteTargetDir: z.string().optional(),
      pathMode: z.enum(['workspaceRelative', 'basename']).optional(),
      skipUnchanged: z.boolean().optional(),
      conflictPolicy: z.enum(['skipNewer', 'overwrite', 'fail']).optional(),
      dryRun: z.boolean().optional().describe('为 true 时仅预览差异不写入'),
      includeRemoteOnly: z.boolean().optional().describe('dryRun 时列出远端独有文件'),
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
    description: '将远端文件或目录下载到本地 VS Code 工作区路径。',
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
      '结构化操作 .ipynb：get（读 Cell 与已有图片）、edit（传 operations 增删改移/清输出）、run（执行 Cell，需开启执行开关，默认写回输出并返回图表）。',
    inputSchema: z.strictObject({
      action: z.enum(['get', 'edit', 'run']),
      path: z.string().min(1),
      startIndex: z.number().int().min(0).optional(),
      endIndex: z.number().int().min(0).optional(),
      cellTypes: z.array(notebookCellTypeSchema).min(1).optional(),
      includeOutputs: z.boolean().optional(),
      includeImages: z.boolean().optional().describe('get 时提取已有图片'),
      operations: z.array(notebookCellOpSchema).min(1).optional().describe('edit 操作列表'),
      expectedMtime: z.number().optional(),
      cellIndex: z.number().int().min(0).optional().describe('run 单个索引'),
      cellIndices: z.array(z.number().int().min(0)).min(1).max(20).optional().describe('run 多个索引'),
      cellId: z.string().min(1).optional().describe('run 指定 Cell ID'),
      target: kernelTargetSchema,
      kernelId: z.string().min(1).optional(),
      timeoutSeconds: z.number().int().min(1).max(150).optional(),
      saveOutputs: z.boolean().optional().describe('run 是否写回 .ipynb（默认 true）'),
      returnImages: z.boolean().optional().describe('run 是否返回图片块（默认 true）'),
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
      '在远端 Python 内核执行代码并返回 stdout/stderr/result/traceback 及图表（默认持久 AI 内核、超时上限 150s，需开启执行开关）。',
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
      '在远端工作目录执行短耗时 bash 命令并返回 exitCode/stdout/stderr（上限 150s，需开启执行开关；长任务用 kaggle_job）。',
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
      '后台长任务管理：start（启动独立进程组，需执行开关）、list（列全部任务）、logs（读指定 jobId 状态与尾日志）、stop（终止进程组，需执行开关）。',
    inputSchema: z.strictObject({
      action: z.enum(['start', 'list', 'logs', 'stop']),
      jobId: z.string().min(1).optional(),
      command: z.string().min(1).optional().describe('start 命令'),
      name: z.string().max(120).optional(),
      cwd: z.string().optional(),
      pathRoot: pathRootSchema,
      logPath: z.string().optional(),
      env: z.record(z.string(), z.string()).optional(),
      tailLines: z.number().int().min(1).max(500).optional(),
      maxBytes: z.number().int().min(1024).optional(),
      force: z.boolean().optional().describe('stop 直接 SIGKILL')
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
      'Jupyter 内核管理：list（列活跃内核与角色）、interrupt/restart/shutdown（控制内核生命周期，需开启执行开关；关主内核需显式传 kernelId）。',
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

/** Redact any embedded Kaggle token/JWT-like URL segments from error strings. */
export function redactSensitiveUrls(text: string): string {
  return text
    .replace(/([?&]token=)[^&\s"'`]+/gi, '$1***')
    .replace(/(https?:\/\/[^\s"'`]*\/k\/)[^/\s"'`]+(\/[^\s"'`]*)/gi, '$1***$2')
    .replace(/([A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{16,})/g, '<redacted-jwt>');
}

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
          'Kaggle 会话已失效或认证已过期，请停止重试，并提示用户在 VS Code 侧栏更新最新的 Kaggle Jupyter URL。'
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
    message: redactSensitiveUrls(message || '未知错误')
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
  /** Low-level handler returning a pre-built CallToolResult (used by stdio proxy passthrough). */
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
