import { after, before, test, type TestContext } from 'node:test';
import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { identity, Projects } from '../src/core/projects';
import { Coordination } from '../src/core/coordination';

// Test the current sources even when dist/ is absent or contains an older build.
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-stdio-build-'));
const cli = path.join(bundleDir, 'cli.js');
const mcp = path.join(bundleDir, 'mcp-stdio.js');
after(() => fs.rmSync(bundleDir, { recursive: true, force: true }));
before(async () => {
  await build({
    entryPoints: { cli: 'src/bin/cli.ts', 'mcp-stdio': 'src/bin/mcpStdio.ts' },
    outdir: bundleDir,
    bundle: true,
    platform: 'node',
    target: 'node18',
    alias: { 'jsonc-parser': 'jsonc-parser/lib/esm/main.js' },
    define: { 'process.env.KC_KEEP_ALIVE': '"1"' }
  });
});

function setup(t: TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-stdio-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const a = path.join(tmp, 'esms project'),
    b = path.join(tmp, 'news');
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  const home = path.join(tmp, 'config');
  const env = { ...process.env, KAGGLE_CONNECTOR_HOME: home };
  delete (env as NodeJS.ProcessEnv).KAGGLE_CONNECTOR_WORKSPACE;
  async function run(command: string[], input = '') {
    const child = spawn(process.execPath, [cli, ...command], { env, cwd: a, windowsHide: true });
    let out = '',
      err = '';
    child.stdout.on('data', (data) => {
      out += data;
    });
    child.stderr.on('data', (data) => {
      err += data;
    });
    child.stdin.end(input);
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 0, err);
    assert.doesNotMatch(out + err, /PRIVATE_TOKEN/);
    return out;
  }
  async function connect(args: string[]) {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args,
      cwd: b,
      env: { KAGGLE_CONNECTOR_HOME: home },
      stderr: 'pipe'
    });
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(transport);
    return client;
  }
  return { a, b, home, run, connect };
}

test('standalone CLI and MCP handshake need no editor and refuse unbound tools', async (t) => {
  const { run, connect } = setup(t);
  assert.match(await run(['--help']), /mcp-config/);
  const client = await connect([mcp]);
  try {
    assert.equal((await client.listTools()).tools.length, 16);
    const result = await client.callTool({ name: 'kaggle_status', arguments: {} });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.structuredContent), /NOT_CONNECTED/);
  } finally {
    await client.close();
  }
});

test(
  'CLI + system vault + two actual stdio clients against mock Jupyter',
  {
    skip:
      process.platform !== 'win32' && !process.env.KC_TEST_SYSTEM_VAULT
        ? 'opt in on macOS/Linux with an unlocked vault'
        : false,
    timeout: 90000
  },
  async (t) => {
    const { run, a, b, home, connect } = setup(t);
    let writes = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      res.setHeader('Content-Type', 'application/json');
      if (req.url?.includes('/api/status')) {
        res.end(JSON.stringify({ started: new Date().toISOString(), connections: 1, kernels: 0 }));
        return;
      }
      if (req.method === 'PUT' && req.url?.includes('/api/contents/esms-model/train.py')) writes++;
      res.end(
        JSON.stringify({
          type: 'file',
          path: 'esms-model/train.py',
          name: 'train.py',
          writable: true
        })
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      server.close();
    });
    const url =
      'http://127.0.0.1:' +
      (server.address() as { port: number }).port +
      '/k/42/PRIVATE_TOKEN/proxy';
    await run(['init'], url + '\nesms-model\ny\nreadWrite\nn\nn\nn\n');
    const status = JSON.parse(await run(['status']));
    assert.equal(status.connected, true);
    assert.equal(status.enabled, true);
    const config = JSON.parse(await run(['mcp-config']));
    assert.deepEqual(Object.keys(config.mcpServers), ['kaggle-connector']);
    const args = (config.mcpServers['kaggle-connector'] as { args: string[] }).args;
    assert.equal(args[1], '--workspace');
    const store = new Projects(home);
    const p = await store.resolve(a);
    assert.doesNotMatch(
      fs.readFileSync(path.join(home, 'workspaces', p.id, 'config.json'), 'utf8'),
      /PRIVATE_TOKEN/
    );
    assert.equal(args[2], p.roots[0]);
    await assert.rejects(store.resolve(undefined, b));
    const client = await connect(args);
    const second = await connect([cli, 'mcp', '--workspace', a]);
    const editor = new Coordination(store, p);
    try {
      const result = await client.callTool({ name: 'kaggle_status', arguments: {} });
      assert.equal(result.isError, false, JSON.stringify(result.structuredContent));
      assert.equal((result.structuredContent as Record<string, unknown>).connected, true);
      assert.equal((result.structuredContent as Record<string, unknown>).remoteDir, 'esms-model');
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE_TOKEN/);
      await second.close();
      const write = () =>
        client.callTool({
          name: 'kaggle_write_file',
          arguments: {
            path: 'train.py',
            content: 'print(1)',
            overwrite: true,
            createParents: false
          }
        });
      await editor.publish(['esms-model/train.py']);
      assert.match(JSON.stringify((await write()).structuredContent), /CONFLICT/);
      assert.equal(writes, 0);
      await editor.publish([]);
      assert.equal((await write()).isError, false);
      assert.equal(writes, 1);
      let refresh = false;
      for (let i = 0; i < 20 && !refresh; i += 1) {
        await editor.receive((e) => {
          refresh = !!e.changedPaths?.includes('esms-model/train.py');
        });
        if (!refresh) await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(refresh, true);
      await editor.dispose();
      await run(['config'], '\ny\nreadOnly\nn\nn\nn\n');
      assert.match(JSON.stringify((await write()).structuredContent), /PERMISSION_DENIED/);
      assert.equal(writes, 1);
      // Verify synced encrypted project proxy routes HTTPS traffic via CONNECT for both CLI and MCP,
      // updates without revoking MCP authorization, clears cleanly, and never leaks credentials.
      const createConnectProxy = async () => {
        const hits: Array<{ target: string; auth?: string }> = [];
        const srv = http.createServer((_req, res) => {
          res.writeHead(405);
          res.end();
        });
        srv.on('connect', (req, socket) => {
          hits.push({
            target: req.url ?? '',
            auth: typeof req.headers['proxy-authorization'] === 'string'
              ? req.headers['proxy-authorization']
              : undefined
          });
          socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
          socket.end();
        });
        await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
        t.after(() => srv.close());
        return { port: (srv.address() as { port: number }).port, hits };
      };

      const proxy1 = await createConnectProxy();
      const proxy2 = await createConnectProxy();
      const c = path.join(path.dirname(a), 'proxied-proj');
      fs.mkdirSync(c);
      let pc = await store.init(
        identity([c]),
        { remoteDir: 'px-dir' },
        'https://mock-kaggle.invalid/k/999/PRIVATE_TOKEN/proxy',
        `http://proxyUser:PROXY_SECRET@127.0.0.1:${proxy1.port}`
      );
      pc = await store.update(pc.id, { settings: { enabled: true } });

      const proxiedStatusRaw = await run(['status', '--workspace', c]);
      assert.doesNotMatch(proxiedStatusRaw, /proxyUser|PROXY_SECRET/);
      const proxiedStatus = JSON.parse(proxiedStatusRaw);
      assert.equal(proxiedStatus.proxyConfigured, true);
      assert.equal(proxiedStatus.proxySource, 'project');
      assert.ok(proxy1.hits.some((h) => h.target === 'mock-kaggle.invalid:443' && h.auth));
      const expectedAuth = 'Basic ' + Buffer.from('proxyUser:PROXY_SECRET').toString('base64');
      assert.equal(proxy1.hits[0].auth, expectedAuth);

      const proxyMcp = await connect([mcp, '--workspace', c]);
      try {
        const hits1Before = proxy1.hits.length;
        const r1 = await proxyMcp.callTool({ name: 'kaggle_status', arguments: { freshProbe: true } });
        assert.doesNotMatch(JSON.stringify(r1), /proxyUser|PROXY_SECRET/);
        assert.ok(proxy1.hits.length > hits1Before);

        // Rotate proxy while MCP is running -> keeps MCP enabled, routes next probe to proxy2.
        const updatedPc = await store.update(pc.id, { proxy: `http://127.0.0.1:${proxy2.port}` });
        assert.equal(updatedPc.settings.enabled, true);
        assert.equal(updatedPc.target, pc.target);
        const r2 = await proxyMcp.callTool({ name: 'kaggle_status', arguments: { freshProbe: true } });
        assert.equal(r2.isError, false);
        assert.doesNotMatch(JSON.stringify(r2), /CONFLICT/);
        assert.ok(proxy2.hits.some((h) => h.target === 'mock-kaggle.invalid:443'));

        // Clearing proxy removes sealedProxy and switches source back to direct without revoking enabled.
        const clearedPc = await store.update(pc.id, { proxy: '' });
        assert.equal(clearedPc.settings.enabled, true);
        assert.equal(clearedPc.sealedProxy, undefined);
      } finally {
        await proxyMcp.close();
      }

      await run(['disconnect']);
      assert.equal(
        (
          (await client.callTool({ name: 'kaggle_status', arguments: {} })).structuredContent as {
            connected: boolean;
          }
        ).connected,
        false
      );
      await run(['connect'], '\n');
      assert.equal(
        (
          (await client.callTool({ name: 'kaggle_status', arguments: {} })).structuredContent as {
            connected: boolean;
          }
        ).connected,
        true
      );
      await run(['disconnect', 'clear']);
      assert.match(JSON.stringify((await write()).structuredContent), /CONFLICT/);
    } finally {
      await editor.dispose();
      await client.close();
      await second.close();
    }
  }
);
