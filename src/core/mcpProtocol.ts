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
  'Kaggle Connector MCP 工具直接操作当前 VS Code 中已连接的 Kaggle Jupyter 会话（/kaggle/working）。建议先调用 kaggle_status 检查连接与工作目录；修改已有代码优先用 kaggle_edit_file；收到 SESSION_EXPIRED 时请提示用户在侧栏更新 Jupyter URL。';

interface KaggleToolSpec {
  name: AiToolName;
  description: string;
  inputSchema: z.ZodObject<z.ZodRawShape>;
  annotations: ToolAnnotations;
}

const pathRootSchema = z
  .enum(['remoteDir', 'jupyterRoot'])
  .optional()
  .describe(
    '路径解析基准（默认 remoteDir；仅在设置开启 allowOutsideRemoteDir 时允许 jupyterRoot）。'
  );

const editItemSchema = z.strictObject({
  oldText: z.string().min(1).describe('要匹配的精确原文本。'),
  newText: z.string().describe('替换后的新文本。'),
  expectedMatches: z.number().int().min(1).optional().describe('期望的匹配次数。'),
  replaceAll: z.boolean().optional().describe('是否替换全部匹配项。')
});

export const KAGGLE_MCP_TOOL_SPECS: readonly KaggleToolSpec[] = [
  {
    name: 'kaggle_status',
    description:
      '查询 Kaggle Connector 当前连接状态、工作目录（REMOTE_DIR）、AI 权限模式及脱敏后的服务器信息。建议在执行其他云端操作前先调用确认会话存活。',
    inputSchema: z.strictObject({
      freshProbe: z
        .boolean()
        .optional()
        .describe('是否跳过缓存并立即向 Kaggle 发送实时探活请求（默认 false）。')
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
      '列出 Kaggle 云端目录内容（默认列出当前配置的 REMOTE_DIR）。支持可选递归及最大条目/深度限制，默认过滤 .ipynb_checkpoints 等系统目录。',
    inputSchema: z.strictObject({
      path: z
        .string()
        .optional()
        .describe(
          '远端目录路径（默认相对 REMOTE_DIR；留空则列出 REMOTE_DIR 根目录；若已包含 REMOTE_DIR 前缀会自动识别）。'
        ),
      recursive: z.boolean().optional().describe('是否递归列出子目录（默认 false）。'),
      maxDepth: z
        .number()
        .int()
        .min(1)
        .max(5)
        .optional()
        .describe('递归时的最大深度（默认 2，最大 5；仅 recursive=true 时生效）。'),
      maxEntries: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .describe('最多返回的条目数，超出会标记 truncated=true（默认 200，最大 1000）。'),
      includeSystem: z
        .boolean()
        .optional()
        .describe('是否包含 .ipynb_checkpoints 和 .virtual_documents（默认 false）。'),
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
    name: 'kaggle_stat',
    description:
      '获取 Kaggle 云端单个文件或目录的元信息（是否存在、类型、字节大小、修改时间、是否可写）。',
    inputSchema: z.strictObject({
      path: z
        .string()
        .min(1)
        .describe('远端文件或目录路径（相对 REMOTE_DIR 或已带 REMOTE_DIR 前缀）。'),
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
      '读取 Kaggle 云端文本文件或 Notebook（.ipynb）。支持按行分页（startLine/endLine）与字节上限截断；自动拒绝二进制文件并提示改用 kaggle_download；读取 .ipynb 时默认开启 stripOutputs=true 以剔除大体积 Base64 图片输出。',
    inputSchema: z.strictObject({
      path: z
        .string()
        .min(1)
        .describe('远端文件路径（相对 REMOTE_DIR 或已带 REMOTE_DIR 前缀）。'),
      startLine: z.number().int().min(1).optional().describe('起始行号（1-based，默认 1）。'),
      endLine: z.number().int().min(1).optional().describe('结束行号（1-based，包含该行）。'),
      maxBytes: z
        .number()
        .int()
        .min(1024)
        .optional()
        .describe('本次最多返回的 UTF-8 字节数（受插件 kaggleConnector.ai.maxReadBytes 上限约束）。'),
      stripOutputs: z
        .boolean()
        .optional()
        .describe('读取 .ipynb 时是否剥离大体积图片/长流式输出以节省上下文（默认 true）。'),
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
      '在 Kaggle 云端新建或覆写文本文件。默认 overwrite=false 防止误覆盖；修改已有大文件建议优先使用 kaggle_edit_file。',
    inputSchema: z.strictObject({
      path: z.string().min(1).describe('远端目标文件路径。'),
      content: z
        .string()
        .describe('要写入的完整 UTF-8 文本内容。新建空 .ipynb 时可传空字符串自动生成合法 nbformat v4 骨架。'),
      overwrite: z.boolean().optional().describe('目标文件已存在时是否允许覆盖（默认 false）。'),
      createParents: z
        .boolean()
        .optional()
        .describe('父目录不存在时是否自动逐级创建（默认 true）。'),
      expectedMtime: z
        .number()
        .optional()
        .describe('可选乐观锁：仅当远端当前修改时间戳（epoch ms）与该值一致时才覆盖。'),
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
      '对 Kaggle 云端已有文本文件执行精准搜索替换（search-and-replace），避免重写整文件。可传单个 oldText/newText 或批量 edits 数组；匹配数不符期望时直接报错而不写入。',
    inputSchema: z.strictObject({
      path: z.string().min(1).describe('远端文件路径。'),
      oldText: z
        .string()
        .optional()
        .describe('单处替换时要匹配的精确原文本（与 edits 二选一）。'),
      newText: z
        .string()
        .optional()
        .describe('单处替换时的新文本（与 oldText 搭配使用）。'),
      expectedMatches: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('单处替换时期望的匹配次数（默认 1，当 replaceAll=true 且未指定时替换全部）。'),
      replaceAll: z
        .boolean()
        .optional()
        .describe('单处替换时是否替换全部匹配项（默认 false）。'),
      edits: z
        .array(editItemSchema)
        .min(1)
        .optional()
        .describe('按顺序执行的批量替换列表。'),
      expectedMtime: z
        .number()
        .optional()
        .describe('可选乐观锁：远端文件当前 lastModified（epoch ms）与该值不符时中止写入。'),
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
    name: 'kaggle_mkdir',
    description: '在 Kaggle 云端递归创建目录（已存在时幂等成功）。',
    inputSchema: z.strictObject({
      path: z.string().min(1).describe('要创建的远端目录路径。'),
      pathRoot: pathRootSchema
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    }
  },
  {
    name: 'kaggle_move',
    description: '移动或重命名 Kaggle 云端文件/目录。默认禁止覆盖已有目标。',
    inputSchema: z.strictObject({
      from: z.string().min(1).describe('源远端路径。'),
      to: z.string().min(1).describe('目标远端路径。'),
      overwrite: z
        .boolean()
        .optional()
        .describe('目标路径已存在时是否先删除目标再移动（默认 false；覆盖删除需要 full 权限）。'),
      createParents: z
        .boolean()
        .optional()
        .describe('目标父目录不存在时是否自动创建（默认 true）。'),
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
    name: 'kaggle_copy',
    description:
      '复制 Kaggle 云端文件或目录到新路径。受单次最大文件数（默认 100）和总大小（默认 100 MB）保护以防长耗时阻塞。',
    inputSchema: z.strictObject({
      from: z.string().min(1).describe('源远端路径。'),
      to: z.string().min(1).describe('目标远端路径。'),
      overwrite: z
        .boolean()
        .optional()
        .describe('目标已存在时是否覆盖（默认 false；覆盖已有目标需要 full 权限）。'),
      createParents: z
        .boolean()
        .optional()
        .describe('目标父目录不存在时是否自动创建（默认 true）。'),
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
    name: 'kaggle_delete',
    description:
      '删除 Kaggle 云端文件或目录（不可恢复）。仅在插件权限模式为 full 时可用；禁止删除 Jupyter 根目录与 REMOTE_DIR 根目录；删除非空目录必须显式设置 recursive=true。',
    inputSchema: z.strictObject({
      path: z.string().min(1).describe('要删除的远端文件或目录路径。'),
      recursive: z.boolean().optional().describe('删除目录时是否递归删除其内容（默认 false）。'),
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
    name: 'kaggle_upload',
    description:
      '将本地 VS Code 工作区内的文件或文件夹增量上传到 Kaggle 云端。自动应用插件排除规则、跳过符号链接与大小上限，支持增量跳过未修改文件与冲突策略。',
    inputSchema: z.strictObject({
      localPaths: z
        .array(z.string().min(1))
        .min(1)
        .describe('要上传的本地文件或文件夹路径列表（相对当前工作区根或绝对路径，必须位于当前打开的 VS Code 工作区内）。'),
      remoteTargetDir: z
        .string()
        .optional()
        .describe('可选远端目标目录（默认使用当前 REMOTE_DIR）。'),
      pathMode: z
        .enum(['workspaceRelative', 'basename'])
        .optional()
        .describe('远端路径计算方式（默认遵循插件设置 kaggleConnector.pathMode）。'),
      skipUnchanged: z
        .boolean()
        .optional()
        .describe('是否跳过远端未修改文件（默认遵循插件设置）。'),
      conflictPolicy: z
        .enum(['skipNewer', 'overwrite', 'fail'])
        .optional()
        .describe('远端文件比本地新时的处理策略（默认 skipNewer；不会弹阻塞弹窗）。'),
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
    description:
      '将 Kaggle 云端的文件或目录下载到本地 VS Code 工作区指定目录（自动启用大文件 /files 原始流优化与并发重试）。本地目标必须位于当前工作区内。',
    inputSchema: z.strictObject({
      remotePath: z.string().min(1).describe('要下载的远端文件或目录路径。'),
      localPath: z
        .string()
        .min(1)
        .describe(
          '本地保存路径（相对当前工作区根或绝对路径，必须位于当前打开的 VS Code 工作区内）。下载单个文件时可传目标文件路径或已有目录路径；下载目录时为本地目标目录。'
        ),
      overwrite: z.boolean().optional().describe('本地目标已存在时是否允许覆盖（默认 false）。'),
      pathRoot: pathRootSchema
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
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

export function formatToolSuccessResult(data: unknown): CallToolResult {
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
 * Create an official SDK `McpServer` instance with all 12 Kaggle Connector
 * tools registered using Zod schemas and structured error redaction.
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
