import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  listActiveBridges,
  resolveTargetBridge,
  writeBridgeDescriptor
} from '../src/aiBridgeRegistry';
import { AiBridgeServer } from '../src/aiBridgeServer';

function rawHttpRequest(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8')
          })
        );
      }
    );
    req.on('error', reject);
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

test('AiBridgeServer enforces Bearer auth, Host validation, Origin rejection and official Streamable HTTP MCP', async () => {
  const registryDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kc-bridge-sec-'));
  const server = new AiBridgeServer({
    serverInfo: { name: 'kaggle-connector', version: '0.6.35' },
    registryDir,
    getMetadata: () => ({
      workspaceFolders: ['/tmp/project-a'],
      remoteDir: 'proj_a',
      permissionMode: 'readWrite',
      connected: true
    }),
    executeTool: async (toolName, args) => ({ echoTool: toolName, echoArgs: args }),
    log: () => undefined
  });

  try {
    const { port } = await server.start();
    const token = server.getAuthToken();

    // Missing auth -> 401
    const noAuth = await rawHttpRequest({ port, method: 'GET', path: '/health' });
    assert.equal(noAuth.status, 401);

    // Wrong token -> 401
    const badAuth = await rawHttpRequest({
      port,
      method: 'GET',
      path: '/health',
      headers: { Authorization: 'Bearer wrong-token' }
    });
    assert.equal(badAuth.status, 401);

    // Origin header present (CSRF) -> 403
    const withOrigin = await rawHttpRequest({
      port,
      method: 'GET',
      path: '/health',
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: 'https://evil.example'
      }
    });
    assert.equal(withOrigin.status, 403);

    // Invalid Host header (DNS rebinding) -> 403
    const badHost = await rawHttpRequest({
      port,
      method: 'GET',
      path: '/health',
      headers: {
        Host: 'evil.example:80',
        Authorization: `Bearer ${token}`
      }
    });
    assert.equal(badHost.status, 403);

    // Valid /health -> 200
    const health = await rawHttpRequest({
      port,
      method: 'GET',
      path: '/health',
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).remoteDir, 'proj_a');

    // GET /mcp returns 405 Method Not Allowed for stateless mode
    const getMcp = await rawHttpRequest({
      port,
      method: 'GET',
      path: '/mcp',
      headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' }
    });
    assert.equal(getMcp.status, 405);

    // Official StreamableHTTPClientTransport + Client works end-to-end across multiple calls
    const client = new Client({ name: 'test-http-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/mcp`),
      {
        requestInit: {
          headers: { Authorization: `Bearer ${token}` }
        }
      }
    );
    try {
      await client.connect(transport);
      const tools = await client.listTools();
      assert.equal(tools.tools.length, 12);

      const res1 = await client.callTool({
        name: 'kaggle_status',
        arguments: { freshProbe: false }
      });
      assert.equal(res1.isError, false);
      assert.equal((res1.structuredContent as { echoTool: string }).echoTool, 'kaggle_status');

      const res2 = await client.callTool({
        name: 'kaggle_list_dir',
        arguments: { path: 'sub', recursive: true }
      });
      assert.equal(res2.isError, false);
      assert.equal((res2.structuredContent as { echoTool: string }).echoTool, 'kaggle_list_dir');
    } finally {
      await client.close();
      await transport.close();
    }

    // Descriptor file exists and has no sensitive Kaggle URL
    const files = await fs.readdir(registryDir);
    assert.equal(files.length, 1);
    const rawDesc = await fs.readFile(path.join(registryDir, files[0]), 'utf8');
    assert.doesNotMatch(rawDesc, /jupyter-proxy\.kaggle\.net/);
  } finally {
    await server.dispose();
    const remaining = await fs.readdir(registryDir);
    assert.equal(remaining.length, 0);
    await fs.rm(registryDir, { recursive: true, force: true });
  }
});

test('Bridge registry prunes dead PIDs and resolves multi-window workspaces', async () => {
  const registryDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kc-bridge-reg-'));
  try {
    await writeBridgeDescriptor(registryDir, {
      version: 1,
      instanceId: 'stale-1',
      pid: 999999,
      port: 12345,
      token: 't0',
      workspaceFolders: ['/work/stale'],
      remoteDir: 'stale',
      updatedAt: 100
    });
    await writeBridgeDescriptor(registryDir, {
      version: 1,
      instanceId: 'alive-a',
      pid: process.pid,
      port: 22221,
      token: 'ta',
      workspaceFolders: ['/work/project-a'],
      remoteDir: 'proj_a',
      updatedAt: 200
    });
    await writeBridgeDescriptor(registryDir, {
      version: 1,
      instanceId: 'alive-b',
      pid: process.pid,
      port: 22222,
      token: 'tb',
      workspaceFolders: ['/work/project-b'],
      remoteDir: 'proj_b',
      updatedAt: 300
    });

    const alive = await listActiveBridges(registryDir, {
      pruneStale: true,
      isPidAlive: (pid) => pid === process.pid
    });
    assert.equal(alive.length, 2);

    const byCwd = await resolveTargetBridge({
      dir: registryDir,
      cwd: '/work/project-a/src',
      isPidAlive: (pid) => pid === process.pid
    });
    assert.equal(byCwd.ok, true);
    if (byCwd.ok) {
      assert.equal(byCwd.bridge.instanceId, 'alive-a');
    }

    const byExplicit = await resolveTargetBridge({
      dir: registryDir,
      workspace: '/work/project-b',
      cwd: '/work/project-a',
      isPidAlive: (pid) => pid === process.pid
    });
    assert.equal(byExplicit.ok, true);
    if (byExplicit.ok) {
      assert.equal(byExplicit.bridge.instanceId, 'alive-b');
    }

    const ambiguous = await resolveTargetBridge({
      dir: registryDir,
      cwd: '/unrelated/dir',
      isPidAlive: (pid) => pid === process.pid
    });
    assert.equal(ambiguous.ok, false);
    if (!ambiguous.ok) {
      assert.equal(ambiguous.reason, 'ambiguous');
    }
  } finally {
    await fs.rm(registryDir, { recursive: true, force: true });
  }
});

test('mcp-stdio.js proxies official SDK StdioClientTransport <-> AiBridgeServer end-to-end', async () => {
  const registryDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kc-bridge-stdio-'));
  const scriptPath = path.resolve(process.cwd(), 'dist', 'mcp-stdio.js');

  const server = new AiBridgeServer({
    serverInfo: { name: 'kaggle-connector', version: '0.6.35' },
    registryDir,
    getMetadata: () => ({
      workspaceFolders: [process.cwd()],
      remoteDir: 'demo_proj',
      permissionMode: 'readWrite',
      connected: true
    }),
    executeTool: async (toolName, args) => ({
      ok: true,
      tool: toolName,
      remoteDir: 'demo_proj',
      args
    }),
    log: () => undefined
  });

  try {
    await server.start();

    const client = new Client({ name: 'test-stdio-client', version: '1.0.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [scriptPath, '--bridge-dir', registryDir],
      stderr: 'pipe'
    });

    try {
      await client.connect(transport);
      const list = await client.listTools();
      assert.equal(list.tools.length, 12);

      // Forwarded tool call hits live AiBridgeServer over official Streamable HTTP
      const callResult = await client.callTool({
        name: 'kaggle_status',
        arguments: { freshProbe: false }
      });
      assert.equal(callResult.isError, false);
      const data = callResult.structuredContent as { ok: boolean; remoteDir: string };
      assert.equal(data.ok, true);
      assert.equal(data.remoteDir, 'demo_proj');

      // After Bridge stops, tools/call returns clean structured NOT_CONNECTED
      await server.dispose();
      const offlineResult = await client.callTool({
        name: 'kaggle_status',
        arguments: {}
      });
      assert.equal(offlineResult.isError, true);
      assert.equal(
        (offlineResult.structuredContent as { error: { code: string } }).error.code,
        'NOT_CONNECTED'
      );
    } finally {
      await client.close();
      await transport.close();
    }

    // Verify stdin EOF cleanly terminates mcp-stdio.js with exit code 0 (no zombie process)
    const child = spawn(process.execPath, [scriptPath, '--bridge-dir', registryDir], {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    child.stdin.end();
    const exitCode = await new Promise<number | null>((resolve) => {
      child.once('exit', (code) => resolve(code));
    });
    assert.equal(exitCode, 0);
  } finally {
    await server.dispose();
    await fs.rm(registryDir, { recursive: true, force: true });
  }
});
