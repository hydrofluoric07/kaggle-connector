import * as http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import pkg from '../../package.json';
import {
  resolveTargetBridge,
  type BridgeDescriptor
} from '../aiBridgeRegistry';
import { AiToolError, type AiToolName } from '../core/aiPolicy';
import {
  createKaggleMcpServer,
  formatToolErrorResult
} from '../core/mcpProtocol';

const SERVER_INFO = {
  name: 'kaggle-connector',
  version: typeof pkg.version === 'string' ? pkg.version : '0.6.35'
};

const BRIDGE_CALL_TIMEOUT_MS = 180_000;

interface CliOptions {
  workspace?: string;
  bridgeDir?: string;
}

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--workspace' && i + 1 < argv.length) {
      options.workspace = argv[++i];
    } else if (arg.startsWith('--workspace=')) {
      options.workspace = arg.slice('--workspace='.length);
    } else if (arg === '--bridge-dir' && i + 1 < argv.length) {
      options.bridgeDir = argv[++i];
    } else if (arg.startsWith('--bridge-dir=')) {
      options.bridgeDir = arg.slice('--bridge-dir='.length);
    }
  }
  return options;
}

/**
 * Direct `node:http` loopback fetch for `StreamableHTTPClientTransport` so
 * localhost bridge traffic is never hijacked by `HTTP_PROXY`/`NODE_USE_ENV_PROXY`.
 */
const loopbackFetch: FetchLike = async (input, init) => {
  const url = typeof input === 'string' ? new URL(input) : input;
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
    throw new AiToolError('OUT_OF_SCOPE', `禁止向非本机回环地址发起 Bridge 请求：${url.origin}`);
  }

  const headers: Record<string, string> = {};
  const rawHeaders = new Headers(init?.headers);
  rawHeaders.forEach((value, key) => {
    headers[key] = value;
  });

  let bodyBuf: Buffer | undefined;
  if (init?.body !== undefined && init?.body !== null) {
    if (typeof init.body === 'string') {
      bodyBuf = Buffer.from(init.body, 'utf8');
    } else if (init.body instanceof Uint8Array) {
      bodyBuf = Buffer.from(init.body);
    } else if (init.body instanceof ArrayBuffer) {
      bodyBuf = Buffer.from(init.body);
    } else {
      bodyBuf = Buffer.from(String(init.body), 'utf8');
    }
    headers['content-length'] = String(bodyBuf.length);
  }

  return new Promise<Response>((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: Number(url.port || 80),
        path: `${url.pathname}${url.search}`,
        method: init?.method ?? 'GET',
        headers,
        timeout: BRIDGE_CALL_TIMEOUT_MS
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const responseHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) {
                responseHeaders.append(k, item);
              }
            } else if (v !== undefined) {
              responseHeaders.set(k, v);
            }
          }
          const status = res.statusCode ?? 500;
          const payload = Buffer.concat(chunks);
          // Statuses like 204/304 cannot carry a body in Fetch Response.
          const nullBody = status === 204 || status === 205 || status === 304;
          resolve(
            new Response(nullBody ? null : new Uint8Array(payload), {
              status,
              statusText: res.statusMessage,
              headers: responseHeaders
            })
          );
        });
      }
    );

    const onAbort = () => {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      req.destroy(abortErr);
    };
    if (init?.signal) {
      if (init.signal.aborted) {
        onAbort();
        return;
      }
      init.signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanupSignal = () => {
      init?.signal?.removeEventListener('abort', onAbort);
    };

    req.on('timeout', () => {
      cleanupSignal();
      req.destroy(new AiToolError('NETWORK_ERROR', '等待本地 Kaggle Connector Bridge 响应超时。'));
    });
    req.on('error', (error) => {
      cleanupSignal();
      reject(error);
    });
    req.on('close', cleanupSignal);

    if (bodyBuf) {
      req.write(bodyBuf);
    }
    req.end();
  });
};

async function forwardToolCallToBridge(
  bridge: BridgeDescriptor,
  toolName: AiToolName,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<CallToolResult> {
  const client = new Client({
    name: `${SERVER_INFO.name}-stdio-proxy`,
    version: SERVER_INFO.version
  });
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${bridge.port}/mcp`),
    {
      fetch: loopbackFetch,
      requestInit: {
        headers: {
          Authorization: `Bearer ${bridge.token}`
        }
      }
    }
  );

  try {
    await client.connect(transport, { signal, timeout: 15_000 });
    const result = await client.callTool(
      { name: toolName, arguments: args },
      undefined,
      { signal, timeout: BRIDGE_CALL_TIMEOUT_MS }
    );
    return result as CallToolResult;
  } catch (error) {
    throw normalizeBridgeError(error);
  } finally {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  }
}

function normalizeBridgeError(error: unknown): Error {
  if (error instanceof AiToolError) {
    return error;
  }
  if (error instanceof StreamableHTTPError) {
    return new AiToolError(
      'NOT_CONNECTED',
      `本地 Kaggle Connector Bridge 返回 HTTP ${error.code ?? '未知错误'}。`,
      {
        hint: '请确认 VS Code 窗口仍在运行，且 kaggleConnector.ai.enabled 已启用。',
        cause: error
      }
    );
  }
  const candidate = error as { code?: unknown; cause?: { code?: unknown }; message?: unknown } | undefined;
  const netCode =
    typeof candidate?.code === 'string'
      ? candidate.code
      : typeof candidate?.cause?.code === 'string'
        ? candidate.cause.code
        : '';
  if (netCode === 'ECONNREFUSED' || netCode === 'ECONNRESET') {
    return new AiToolError(
      'NOT_CONNECTED',
      '无法连接到本地 Kaggle Connector Bridge（端口已关闭）。',
      {
        hint: 'VS Code 可能已重启或关闭了 AI 接入，请重新打开 VS Code 并重试。',
        cause: error
      }
    );
  }
  return error instanceof Error ? error : new Error(String(error));
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  let inFlight = 0;
  let stdinClosed = false;

  const mcpServer = createKaggleMcpServer({
    serverInfo: SERVER_INFO,
    callTool: async (toolName, args, signal): Promise<CallToolResult> => {
      inFlight += 1;
      try {
        const resolved = await resolveTargetBridge({
          dir: options.bridgeDir,
          workspace: options.workspace,
          cwd: process.cwd()
        });
        if (!resolved.ok) {
          return formatToolErrorResult(new AiToolError('NOT_CONNECTED', resolved.message));
        }
        return await forwardToolCallToBridge(resolved.bridge, toolName, args, signal);
      } catch (error) {
        return formatToolErrorResult(error);
      } finally {
        inFlight -= 1;
        maybeExit();
      }
    }
  });

  const transport = new StdioServerTransport();

  let exiting = false;
  const maybeExit = (): void => {
    if (exiting || !stdinClosed || inFlight > 0) {
      return;
    }
    exiting = true;
    void mcpServer
      .close()
      .catch(() => undefined)
      .finally(() => {
        process.exit(0);
      });
  };

  process.stdin.once('end', () => {
    stdinClosed = true;
    maybeExit();
  });
  process.stdin.once('close', () => {
    stdinClosed = true;
    maybeExit();
  });

  const onSignal = (): void => {
    if (exiting) {
      return;
    }
    exiting = true;
    void mcpServer
      .close()
      .catch(() => undefined)
      .finally(() => {
        process.exit(0);
      });
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  await mcpServer.connect(transport);
}

void main().catch((error) => {
  process.stderr.write(
    `[kaggle-connector mcp-stdio] fatal error: ${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exit(1);
});
