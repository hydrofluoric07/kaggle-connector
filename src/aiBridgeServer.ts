import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  getBridgeRegistryDir,
  listActiveBridges,
  removeBridgeDescriptor,
  writeBridgeDescriptor,
  type BridgeDescriptor
} from './aiBridgeRegistry';
import type { AiPermissionMode } from './core/aiPolicy';
import {
  createKaggleMcpServer,
  type McpServerInfo,
  type ToolCallExecutor
} from './core/mcpProtocol';

const MAX_BRIDGE_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 180_000;

export interface AiBridgeMetadata {
  workspaceFolders: readonly string[];
  remoteDir: string;
  permissionMode: AiPermissionMode;
  connected: boolean;
  appName?: string;
}

export interface AiBridgeServerOptions {
  serverInfo: McpServerInfo;
  executeTool: ToolCallExecutor;
  getMetadata: () => AiBridgeMetadata;
  log: (message: string) => void;
  registryDir?: string;
  requestTimeoutMs?: number;
}

export interface AiBridgeStatus {
  running: boolean;
  instanceId: string;
  port?: number;
  registryDir: string;
}

/**
 * Localhost-only (127.0.0.1) HTTP server exposing the Kaggle Connector MCP
 * Streamable HTTP endpoint via the official `@modelcontextprotocol/sdk`
 * `StreamableHTTPServerTransport` (stateless JSON mode), guarded by an
 * external security layer: per-session random Bearer token, strict Host
 * validation (anti-DNS-rebinding) and Origin rejection (anti-CSRF).
 */
export class AiBridgeServer {
  readonly instanceId = `kc-${process.pid}-${randomBytes(6).toString('hex')}`;
  private readonly token = randomBytes(32).toString('hex');
  private readonly registryDir: string;
  private readonly requestTimeoutMs: number;
  private readonly activeCleanups = new Set<() => Promise<void>>();
  private server?: http.Server;
  private port?: number;
  private disposed = false;

  constructor(private readonly options: AiBridgeServerOptions) {
    this.registryDir = getBridgeRegistryDir(options.registryDir);
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  getStatus(): AiBridgeStatus {
    return {
      running: Boolean(this.server && this.port),
      instanceId: this.instanceId,
      port: this.port,
      registryDir: this.registryDir
    };
  }

  /** Exposed for unit tests only; never logged or shown in UI. */
  getAuthToken(): string {
    return this.token;
  }

  async start(): Promise<{ port: number }> {
    if (this.disposed) {
      throw new Error('AiBridgeServer 已释放');
    }
    if (this.server && this.port) {
      return { port: this.port };
    }

    // Prune stale descriptors left over from crashed processes.
    await listActiveBridges(this.registryDir, { pruneStale: true }).catch(() => undefined);

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    server.requestTimeout = this.requestTimeoutMs;

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(0, '127.0.0.1');
    });

    const address = server.address() as AddressInfo | null;
    if (!address || typeof address.port !== 'number') {
      server.close();
      throw new Error('未能获取本地 AI Bridge 监听端口');
    }

    this.server = server;
    this.port = address.port;
    await this.writeDescriptor();
    this.options.log(`[AI] 本地 MCP Bridge 已启动：127.0.0.1:${this.port}`);
    return { port: this.port };
  }

  async updateMetadata(): Promise<void> {
    if (!this.server || !this.port || this.disposed) {
      return;
    }
    await this.writeDescriptor().catch((error) => {
      this.options.log(
        `[AI] 更新 Bridge 元信息失败: ${error instanceof Error ? error.message : String(error)}`
      );
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const server = this.server;
    const hadServer = Boolean(server);
    this.server = undefined;
    this.port = undefined;

    await removeBridgeDescriptor(this.registryDir, this.instanceId).catch(() => undefined);

    const cleanups = [...this.activeCleanups];
    this.activeCleanups.clear();
    await Promise.all(cleanups.map((cleanup) => cleanup().catch(() => undefined)));

    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      if (hadServer) {
        this.options.log('[AI] 本地 MCP Bridge 已停止');
      }
    }
  }

  private async writeDescriptor(): Promise<void> {
    if (!this.port) {
      return;
    }
    const meta = this.options.getMetadata();
    const descriptor: BridgeDescriptor = {
      version: 1,
      instanceId: this.instanceId,
      pid: process.pid,
      port: this.port,
      token: this.token,
      workspaceFolders: [...meta.workspaceFolders],
      remoteDir: meta.remoteDir,
      appName: meta.appName,
      extensionVersion: this.options.serverInfo.version,
      updatedAt: Date.now()
    };
    await writeBridgeDescriptor(this.registryDir, descriptor);
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    try {
      // 1. Reject browser-originated requests to block CSRF.
      if (req.headers.origin !== undefined) {
        sendJson(res, 403, { error: 'Origin header is not allowed' });
        return;
      }

      // 2. Enforce strict localhost Host header to block DNS rebinding.
      if (!isAllowedHostHeader(req.headers.host, this.port)) {
        sendJson(res, 403, { error: 'Invalid Host header' });
        return;
      }

      // 3. Enforce constant-time Bearer token authentication.
      if (!this.isAuthorized(req.headers.authorization)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }

      const urlPath = (req.url ?? '/').split('?', 1)[0];

      if (req.method === 'GET' && urlPath === '/health') {
        const meta = this.options.getMetadata();
        sendJson(res, 200, {
          ok: true,
          instanceId: this.instanceId,
          remoteDir: meta.remoteDir,
          permissionMode: meta.permissionMode,
          connected: meta.connected,
          workspaceFolders: [...meta.workspaceFolders]
        });
        return;
      }

      if (urlPath === '/mcp') {
        if (req.method === 'POST') {
          await this.handleMcpPost(req, res);
          return;
        }
        // Per MCP Streamable HTTP spec, stateless JSON servers return 405 on
        // GET/DELETE so StreamableHTTPClientTransport skips standalone SSE cleanly.
        sendJson(
          res,
          405,
          {
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Method not allowed.' },
            id: null
          },
          { Allow: 'POST' }
        );
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (error) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: error instanceof Error ? error.message : 'Internal server error'
        });
      }
    }
  }

  private async handleMcpPost(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    // Per official SDK stateless pattern, each POST creates an isolated
    // McpServer + StreamableHTTPServerTransport pair to avoid ID collisions.
    const mcpServer = createKaggleMcpServer({
      serverInfo: this.options.serverInfo,
      executeTool: this.options.executeTool
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: MAX_BRIDGE_BODY_BYTES
    });

    let cleanedUp = false;
    const cleanup = async (): Promise<void> => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      this.activeCleanups.delete(cleanup);
      await transport.close().catch(() => undefined);
      await mcpServer.close().catch(() => undefined);
    };
    this.activeCleanups.add(cleanup);

    res.once('close', () => {
      void cleanup();
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res);
    } finally {
      await cleanup();
    }
  }

  private isAuthorized(header: string | undefined): boolean {
    if (!header || !header.startsWith('Bearer ')) {
      return false;
    }
    const candidate = header.slice('Bearer '.length).trim();
    const expectedBuf = Buffer.from(this.token, 'utf8');
    const actualBuf = Buffer.from(candidate, 'utf8');
    if (expectedBuf.length !== actualBuf.length) {
      return false;
    }
    return timingSafeEqual(expectedBuf, actualBuf);
  }
}

function isAllowedHostHeader(host: string | undefined, expectedPort: number | undefined): boolean {
  if (!host) {
    return false;
  }
  const normalized = host.trim().toLowerCase();
  if (expectedPort) {
    return (
      normalized === `127.0.0.1:${expectedPort}` ||
      normalized === `localhost:${expectedPort}` ||
      normalized === `[::1]:${expectedPort}`
    );
  }
  return normalized === '127.0.0.1' || normalized === 'localhost';
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}
