import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import { AiRemoteFileOps, type AiRuntimeSettings } from '../src/aiRemoteOps';
import { JupyterClient } from '../src/client';
import { AiToolError } from '../src/core/aiPolicy';
import { KaggleError } from '../src/core/errors';
import { DEFAULT_EXCLUDES } from '../src/core/exclude';

interface MockEntry {
  type: 'file' | 'directory' | 'notebook';
  bytes?: Buffer;
  lastModified: number;
}

class MockJupyterServer {
  readonly entries = new Map<string, MockEntry>();
  readonly filesRequests: string[] = [];
  readonly arrayResponsePaths = new Set<string>();
  expired = false;
  nonEmptyDeleteRejected = true;
  private server?: http.Server;
  private baseUrl = '';

  constructor() {
    this.entries.set('', { type: 'directory', lastModified: Date.now() });
  }

  seedDir(remotePath: string): void {
    const parts = remotePath.split('/').filter(Boolean);
    for (let i = 1; i <= parts.length; i += 1) {
      const p = parts.slice(0, i).join('/');
      if (!this.entries.has(p)) {
        this.entries.set(p, { type: 'directory', lastModified: Date.now() });
      }
    }
  }

  seedFile(remotePath: string, content: string | Buffer, lastModified = Date.now()): void {
    const parent = remotePath.includes('/') ? remotePath.slice(0, remotePath.lastIndexOf('/')) : '';
    if (parent) {
      this.seedDir(parent);
    }
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    const type = remotePath.endsWith('.ipynb') ? 'notebook' : 'file';
    this.entries.set(remotePath, { type, bytes, lastModified });
  }

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    const port = (this.server.address() as AddressInfo).port;
    this.baseUrl = `http://127.0.0.1:${port}/k/secret-jwt-session-value-12345678901234567890/proxy?token=supersecret`;
    return this.baseUrl;
  }

  async close(): Promise<void> {
    if (!this.server) {
      return;
    }
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (this.expired) {
      res.writeHead(302, { Location: 'https://www.kaggle.com/account/login' });
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const prefix = '/k/secret-jwt-session-value-12345678901234567890/proxy';
    const route = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname;

    if (req.method === 'GET' && route === '/api/status') {
      sendJson(res, 200, {
        started: new Date().toISOString(),
        last_activity: new Date().toISOString(),
        kernels: 1,
        connections: 1
      });
      return;
    }

    if (req.method === 'GET' && route.startsWith('/files/')) {
      const target = decodePath(route.slice('/files/'.length));
      this.filesRequests.push(target);
      const entry = this.entries.get(target);
      if (!entry || entry.type === 'directory') {
        sendJson(res, 404, { message: 'not found' });
        return;
      }
      const bytes = entry.bytes ?? Buffer.alloc(0);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': bytes.length
      });
      res.end(bytes);
      return;
    }

    if (route === '/api/contents' || route.startsWith('/api/contents/')) {
      // Mirror Jupyter Server's reserved checkpoint/trust routes on raw (un-decoded) URI paths.
      if (/^\/api\/contents(?:\/.*)?\/checkpoints$/.test(route)) {
        if (req.method === 'GET') {
          sendJson(res, 200, []);
        } else {
          sendJson(res, 405, { message: 'Method Not Allowed' });
        }
        return;
      }
      if (/^\/api\/contents(?:\/.*)?\/checkpoints\/[A-Za-z0-9_-]+$/.test(route)) {
        sendJson(res, 405, { message: 'Method Not Allowed' });
        return;
      }
      if (/^\/api\/contents(?:\/.*)?\/trust$/.test(route)) {
        sendJson(res, 405, { message: 'Method Not Allowed' });
        return;
      }

      const target = route === '/api/contents' ? '' : decodePath(route.slice('/api/contents/'.length));
      const body = await readBody(req);

      if (req.method === 'GET' && this.arrayResponsePaths.has(target)) {
        sendJson(res, 200, []);
        return;
      }

      if (req.method === 'GET') {
        const entry = this.entries.get(target);
        if (!entry) {
          sendJson(res, 404, { message: `No such file or directory: ${target}` });
          return;
        }
        const includeContent = url.searchParams.get('content') !== '0';
        const includeHash = url.searchParams.get('hash') === '1';
        if (entry.type === 'directory') {
          const children = includeContent
            ? this.directChildren(target).map(([childPath, child]) =>
                this.serializeEntry(childPath, child, false, includeHash)
              )
            : null;
          sendJson(res, 200, {
            name: target.split('/').pop() ?? '',
            path: target,
            type: 'directory',
            writable: true,
            last_modified: new Date(entry.lastModified).toISOString(),
            content: children
          });
          return;
        }
        sendJson(res, 200, this.serializeEntry(target, entry, includeContent, includeHash));
        return;
      }

      if (req.method === 'PUT') {
        const parsed = JSON.parse(body) as {
          type?: string;
          format?: string;
          content?: string;
        };
        if (parsed.type === 'directory') {
          const parent = target.includes('/') ? target.slice(0, target.lastIndexOf('/')) : '';
          if (parent && !this.entries.has(parent)) {
            sendJson(res, 404, { message: 'parent missing' });
            return;
          }
          if (!this.entries.has(target)) {
            this.entries.set(target, { type: 'directory', lastModified: Date.now() });
          }
          sendJson(res, 201, { name: target.split('/').pop() ?? '', path: target, type: 'directory' });
          return;
        }
        const parent = target.includes('/') ? target.slice(0, target.lastIndexOf('/')) : '';
        if (parent && !this.entries.has(parent)) {
          sendJson(res, 500, { message: 'No such file or directory' });
          return;
        }
        const bytes =
          parsed.format === 'base64'
            ? Buffer.from(parsed.content ?? '', 'base64')
            : Buffer.from(parsed.content ?? '', 'utf8');
        const type = target.endsWith('.ipynb') ? 'notebook' : 'file';
        this.entries.set(target, { type, bytes, lastModified: Date.now() });
        sendJson(res, 200, { name: target.split('/').pop() ?? '', path: target, type });
        return;
      }

      if (req.method === 'PATCH') {
        const parsed = JSON.parse(body) as { path: string };
        const dest = parsed.path;
        const entry = this.entries.get(target);
        if (!entry) {
          sendJson(res, 404, { message: 'source not found' });
          return;
        }
        const toMove: Array<[string, MockEntry]> = [];
        for (const [k, v] of this.entries.entries()) {
          if (k === target || k.startsWith(`${target}/`)) {
            toMove.push([k, v]);
          }
        }
        for (const [k] of toMove) {
          this.entries.delete(k);
        }
        for (const [k, v] of toMove) {
          const nextKey = k === target ? dest : `${dest}${k.slice(target.length)}`;
          this.entries.set(nextKey, { ...v, lastModified: Date.now() });
        }
        sendJson(res, 200, { path: dest, type: entry.type });
        return;
      }

      if (req.method === 'DELETE') {
        const entry = this.entries.get(target);
        if (!entry) {
          sendJson(res, 404, { message: 'not found' });
          return;
        }
        if (entry.type === 'directory') {
          const children = this.directChildren(target);
          if (children.length > 0 && this.nonEmptyDeleteRejected) {
            sendJson(res, 400, { message: `Directory ${target} not empty` });
            return;
          }
        }
        this.entries.delete(target);
        res.writeHead(204);
        res.end();
        return;
      }
    }

    sendJson(res, 404, { message: 'route not found' });
  }

  private directChildren(dirPath: string): Array<[string, MockEntry]> {
    const prefix = dirPath ? `${dirPath}/` : '';
    const result: Array<[string, MockEntry]> = [];
    for (const [k, v] of this.entries.entries()) {
      if (!k || k === dirPath) {
        continue;
      }
      if (!k.startsWith(prefix)) {
        continue;
      }
      const rest = k.slice(prefix.length);
      if (!rest.includes('/')) {
        result.push([k, v]);
      }
    }
    return result;
  }

  private serializeEntry(
    entryPath: string,
    entry: MockEntry,
    includeContent: boolean,
    includeHash: boolean
  ): Record<string, unknown> {
    const bytes = entry.bytes ?? Buffer.alloc(0);
    const out: Record<string, unknown> = {
      name: entryPath.split('/').pop() ?? '',
      path: entryPath,
      type: entry.type,
      writable: true,
      size: bytes.length,
      last_modified: new Date(entry.lastModified).toISOString()
    };
    if (includeHash && entry.type !== 'directory') {
      out.hash = createHash('sha256').update(bytes).digest('hex');
      out.hash_algorithm = 'sha256';
    }
    if (includeContent && entry.type !== 'directory') {
      out.format = 'base64';
      out.content = bytes.toString('base64');
    }
    return out;
  }
}

function decodePath(raw: string): string {
  return raw
    .split('/')
    .filter(Boolean)
    .map((segment) => decodeURIComponent(segment))
    .join('/');
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8')
  });
  res.end(body);
}

function createOps(
  serverUrl: () => string,
  settings: AiRuntimeSettings,
  workspaceRoot: string,
  hooks: {
    checkEditorConflict?: (remotePath: string) => string | undefined;
    onConnectionError?: (error: unknown) => void;
    mutations?: unknown[];
  } = {}
): AiRemoteFileOps {
  return new AiRemoteFileOps({
    loadServerUrl: async () => serverUrl(),
    createClient: (url) => new JupyterClient(url, { timeoutMs: 5000 }),
    probeSession: async (url) => new JupyterClient(url, { timeoutMs: 5000 }).probeSession(2000),
    isConnected: () => true,
    getSettings: () => settings,
    getWorkspaceRoots: () => [workspaceRoot],
    checkRemoteEditorConflict: hooks.checkEditorConflict,
    onMutated: (event) => hooks.mutations?.push(event),
    onConnectionError: hooks.onConnectionError,
    log: () => undefined
  });
}

test('AiRemoteFileOps covers status, list, stat, read, write, edit, mkdir, move, copy, delete', async () => {
  const mock = new MockJupyterServer();
  const url = await mock.start();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kc-ops-'));

  const settings: AiRuntimeSettings = {
    remoteDir: 'proj',
    permissionMode: 'readWrite',
    allowOutsideRemoteDir: false,
    maxReadBytes: 256 * 1024,
    pathMode: 'workspaceRelative',
    exclude: [...DEFAULT_EXCLUDES],
    maxFileSizeMB: 100,
    concurrency: 2,
    skipUnchanged: true,
    retryCount: 0
  };

  mock.seedDir('proj');
  mock.seedDir('proj/.ipynb_checkpoints');
  mock.seedFile('proj/.ipynb_checkpoints/a.ipynb', '{}');
  mock.seedFile('proj/train.py', 'lr = 1e-3\nepochs = 5\nprint(lr, epochs)\n');
  mock.seedFile('proj/weights.bin', Buffer.from([0x00, 0x01, 0x02, 0x03]));
  mock.seedFile(
    'proj/exp.ipynb',
    JSON.stringify({
      cells: [
        {
          cell_type: 'code',
          source: ['print("hi")'],
          outputs: [{ output_type: 'display_data', data: { 'image/png': 'B'.repeat(4000) } }]
        }
      ],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5
    })
  );

  const mutations: unknown[] = [];
  let editorBlockedPath: string | undefined;
  const ops = createOps(() => url, settings, tmpDir, {
    checkEditorConflict: (p) =>
      p === editorBlockedPath ? '编辑器存在未保存修改' : undefined,
    mutations
  });

  try {
    // 1. status redacts JWT/token
    const status = (await ops.execute('kaggle_status', { freshProbe: true })) as Record<
      string,
      unknown
    >;
    assert.equal(status.connected, true);
    assert.equal(status.remoteDir, 'proj');
    assert.doesNotMatch(String(status.serverUrl), /supersecret/);
    assert.doesNotMatch(String(status.serverUrl), /secret-jwt-session-value/);

    // 2. list_dir filters system entries by default
    const listed = (await ops.execute('kaggle_list_dir', {})) as {
      entries: Array<{ name: string }>;
    };
    assert.deepEqual(
      listed.entries.map((e) => e.name),
      ['exp.ipynb', 'train.py', 'weights.bin']
    );

    // 3. stat missing returns exists=false
    const missing = (await ops.execute('kaggle_stat', { path: 'missing.py' })) as {
      exists: boolean;
    };
    assert.equal(missing.exists, false);

    // 4. read_file supports pagination, rejects binary, strips notebook outputs by default
    const page = (await ops.execute('kaggle_read_file', {
      path: 'train.py',
      startLine: 1,
      endLine: 2
    })) as { content: string; truncated: boolean };
    assert.equal(page.content, 'lr = 1e-3\nepochs = 5');
    assert.equal(page.truncated, true);

    await assert.rejects(
      () => ops.execute('kaggle_read_file', { path: 'weights.bin' }),
      (e: unknown) => e instanceof AiToolError && e.code === 'BINARY_FILE'
    );

    const nbStripped = (await ops.execute('kaggle_read_file', { path: 'exp.ipynb' })) as {
      content: string;
      strippedOutputs: boolean;
    };
    assert.equal(nbStripped.strippedOutputs, true);
    assert.match(nbStripped.content, /omitted image\/png/);

    const nbRaw = (await ops.execute('kaggle_read_file', {
      path: 'exp.ipynb',
      stripOutputs: false
    })) as { content: string };
    assert.match(nbRaw.content, /B{200}/);

    // 5. write_file creates parent dirs, respects overwrite=false and editor conflict
    await ops.execute('kaggle_write_file', {
      path: 'sub/model.py',
      content: 'class Net:\n    pass\n'
    });
    assert.equal(mock.entries.get('proj/sub/model.py')?.bytes?.toString('utf8'), 'class Net:\n    pass\n');

    await assert.rejects(
      () => ops.execute('kaggle_write_file', { path: 'sub/model.py', content: 'x' }),
      (e: unknown) => e instanceof AiToolError && e.code === 'CONFLICT'
    );

    editorBlockedPath = 'proj/sub/model.py';
    await assert.rejects(
      () =>
        ops.execute('kaggle_write_file', {
          path: 'sub/model.py',
          content: 'x',
          overwrite: true
        }),
      (e: unknown) => e instanceof AiToolError && e.code === 'CONFLICT'
    );
    editorBlockedPath = undefined;

    // 6. edit_file performs exact search-replace
    const edited = (await ops.execute('kaggle_edit_file', {
      path: 'train.py',
      oldText: 'epochs = 5',
      newText: 'epochs = 20'
    })) as { totalReplacements: number };
    assert.equal(edited.totalReplacements, 1);
    assert.match(mock.entries.get('proj/train.py')!.bytes!.toString('utf8'), /epochs = 20/);

    // 7. mkdir, copy, move via kaggle_fs_op
    await ops.execute('kaggle_fs_op', { action: 'mkdir', path: 'a/b' });
    assert.equal(mock.entries.get('proj/a/b')?.type, 'directory');

    await ops.execute('kaggle_fs_op', { action: 'copy', from: 'sub', to: 'sub_copy' });
    assert.equal(mock.entries.get('proj/sub_copy/model.py')?.bytes?.toString('utf8'), 'class Net:\n    pass\n');

    await ops.execute('kaggle_fs_op', {
      action: 'move',
      from: 'sub_copy/model.py',
      to: 'sub_copy/net.py'
    });
    assert.equal(mock.entries.has('proj/sub_copy/model.py'), false);
    assert.equal(mock.entries.has('proj/sub_copy/net.py'), true);

    // 8. delete blocked in readWrite, requires recursive for non-empty dir in full mode
    await assert.rejects(
      () => ops.execute('kaggle_fs_op', { action: 'delete', path: 'sub_copy' }),
      (e: unknown) => e instanceof AiToolError && e.code === 'PERMISSION_DENIED'
    );

    settings.permissionMode = 'full';
    await assert.rejects(
      () => ops.execute('kaggle_fs_op', { action: 'delete', path: 'sub_copy', recursive: false }),
      (e: unknown) => e instanceof AiToolError && e.code === 'CONFLICT'
    );

    await ops.execute('kaggle_fs_op', { action: 'delete', path: 'sub_copy', recursive: true });
    assert.equal(mock.entries.has('proj/sub_copy'), false);
    assert.equal(mock.entries.has('proj/sub_copy/net.py'), false);

    assert.ok(mutations.length >= 5);
  } finally {
    await mock.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('AiRemoteFileOps handles upload, download, workspace sandboxing and session expiry', async () => {
  const mock = new MockJupyterServer();
  const url = await mock.start();
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'kc-sync-'));
  const workspace = path.join(tmpBase, 'workspace');
  const outside = path.join(tmpBase, 'outside');
  await fs.mkdir(path.join(workspace, 'src', '__pycache__'), { recursive: true });
  await fs.mkdir(outside, { recursive: true });

  await fs.writeFile(path.join(workspace, 'src', 'app.py'), 'print("v1")\n');
  await fs.writeFile(path.join(workspace, 'src', '__pycache__', 'app.cpython.pyc'), 'ignored');
  await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');

  const settings: AiRuntimeSettings = {
    remoteDir: 'proj',
    permissionMode: 'readWrite',
    allowOutsideRemoteDir: false,
    maxReadBytes: 256 * 1024,
    pathMode: 'workspaceRelative',
    exclude: [...DEFAULT_EXCLUDES],
    maxFileSizeMB: 100,
    concurrency: 2,
    skipUnchanged: true,
    retryCount: 0
  };

  mock.seedDir('proj');
  let connectionErrors = 0;
  const ops = createOps(() => url, settings, workspace, {
    onConnectionError: () => {
      connectionErrors += 1;
    }
  });

  try {
    // 1. Upload directory: uploads src/app.py, excludes __pycache__
    const up1 = (await ops.execute('kaggle_upload', { localPaths: ['src'] })) as {
      uploaded: number;
      unchanged: number;
      failed: number;
    };
    assert.equal(up1.uploaded, 1);
    assert.equal(up1.failed, 0);
    assert.equal(mock.entries.get('proj/src/app.py')?.bytes?.toString('utf8'), 'print("v1")\n');
    assert.equal(mock.entries.has('proj/src/__pycache__/app.cpython.pyc'), false);

    // 2. Second upload skips unchanged file via hash preflight
    const up2 = (await ops.execute('kaggle_upload', { localPaths: ['src'] })) as {
      uploaded: number;
      unchanged: number;
    };
    assert.equal(up2.uploaded, 0);
    assert.equal(up2.unchanged, 1);

    // 3. Remote newer file triggers conflictPolicy=fail
    mock.seedFile('proj/src/app.py', 'print("remote-v2")\n', Date.now() + 60_000);
    await assert.rejects(
      () => ops.execute('kaggle_upload', { localPaths: ['src/app.py'], conflictPolicy: 'fail' }),
      (e: unknown) => e instanceof AiToolError && e.code === 'CONFLICT'
    );

    // 4. Local path outside workspace is blocked for both upload and download
    await assert.rejects(
      () => ops.execute('kaggle_upload', { localPaths: [path.join(outside, 'secret.txt')] }),
      (e: unknown) => e instanceof AiToolError && e.code === 'OUT_OF_SCOPE'
    );
    await assert.rejects(
      () =>
        ops.execute('kaggle_download', {
          remotePath: 'src/app.py',
          localPath: path.join(outside, 'stolen.py')
        }),
      (e: unknown) => e instanceof AiToolError && e.code === 'OUT_OF_SCOPE'
    );

    // 5. Download single file & directory into workspace
    const dlFile = (await ops.execute('kaggle_download', {
      remotePath: 'src/app.py',
      localPath: 'pulled/app.py'
    })) as { ok: boolean; bytesDownloaded: number };
    assert.equal(dlFile.ok, true);
    assert.equal(
      await fs.readFile(path.join(workspace, 'pulled', 'app.py'), 'utf8'),
      'print("remote-v2")\n'
    );

    const dlDir = (await ops.execute('kaggle_download', {
      remotePath: 'src',
      localPath: 'pulled_dir'
    })) as { ok: boolean; downloaded: number };
    assert.equal(dlDir.ok, true);
    assert.equal(dlDir.downloaded, 1);
    assert.equal(
      await fs.readFile(path.join(workspace, 'pulled_dir', 'app.py'), 'utf8'),
      'print("remote-v2")\n'
    );

    // 6. Session expiry propagates KaggleError redirect and notifies onConnectionError
    mock.expired = true;
    await assert.rejects(
      () => ops.execute('kaggle_list_dir', {}),
      (e: unknown) => e instanceof KaggleError && e.kind === 'redirect'
    );
    assert.equal(connectionErrors, 1);
  } finally {
    await mock.close();
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('AiRemoteFileOps: respects manual disconnect without probing or hitting remote server', async () => {
  let probeCalls = 0;
  let clientCalls = 0;
  const settings: AiRuntimeSettings = {
    remoteDir: 'proj',
    permissionMode: 'readWrite',
    allowOutsideRemoteDir: false,
    maxReadBytes: 256 * 1024,
    pathMode: 'workspaceRelative',
    exclude: [...DEFAULT_EXCLUDES],
    maxFileSizeMB: 10,
    concurrency: 2,
    skipUnchanged: true,
    retryCount: 0
  };
  const ops = new AiRemoteFileOps({
    loadServerUrl: async () => 'https://example.kaggle.net/k/secret-token-1234567890/proxy',
    createClient: () => {
      clientCalls += 1;
      throw new Error('should not create client while manually disconnected');
    },
    probeSession: async () => {
      probeCalls += 1;
      return { alive: true, likelyExpired: false };
    },
    isConnected: () => false,
    isManuallyDisconnected: () => true,
    getSettings: () => settings,
    getWorkspaceRoots: () => [],
    log: () => undefined
  });

  const status = (await ops.execute('kaggle_status', { freshProbe: true })) as {
    connected: boolean;
    urlConfigured: boolean;
    error?: string;
  };
  assert.equal(status.connected, false);
  assert.equal(status.urlConfigured, true);
  assert.match(status.error ?? '', /manually disconnected/i);
  assert.equal(probeCalls, 0);

  await assert.rejects(
    () => ops.execute('kaggle_list_dir', {}),
    (e: unknown) => e instanceof AiToolError && e.code === 'NOT_CONNECTED'
  );
  assert.equal(clientCalls, 0);
});

test('AiRemoteFileOps: consolidated status(includeMetrics), upload(dryRun), notebook(get/edit) and allowCodeExecution gate', async () => {
  const mock = new MockJupyterServer();
  const baseUrl = await mock.start();
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'kc-ai-exp-'));
  const workspace = path.join(tmpBase, 'workspace');
  await fs.mkdir(path.join(workspace, 'src'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'src', 'new.py'), 'print("new")\n', 'utf8');
  await fs.writeFile(path.join(workspace, 'src', 'same.py'), 'print("same")\n', 'utf8');
  await fs.writeFile(path.join(workspace, 'src', 'conflict.py'), 'print("local")\n', 'utf8');

  mock.seedDir('proj');
  mock.seedFile('proj/src/same.py', 'print("same")\n', Date.now());
  mock.seedFile('proj/src/conflict.py', 'print("remote-newer")\n', Date.now() + 60_000);
  mock.seedFile('proj/only_remote.txt', 'hello\n', Date.now());
  mock.seedFile(
    'proj/demo.ipynb',
    JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: { kernelspec: { name: 'python3', language: 'python' } },
      cells: [
        { id: 'cell1', cell_type: 'code', metadata: {}, execution_count: 1, source: ['print(1)'], outputs: [] }
      ]
    })
  );

  const settings: AiRuntimeSettings = {
    remoteDir: 'proj',
    permissionMode: 'readWrite',
    allowOutsideRemoteDir: false,
    allowCodeExecution: false,
    maxReadBytes: 256 * 1024,
    pathMode: 'workspaceRelative',
    exclude: [...DEFAULT_EXCLUDES],
    maxFileSizeMB: 10,
    concurrency: 2,
    skipUnchanged: true,
    retryCount: 0
  };

  const ops = new AiRemoteFileOps({
    loadServerUrl: async () => baseUrl,
    createClient: (u) => new JupyterClient(u, { timeoutMs: 5000 }),
    probeSession: async () => ({ alive: true, likelyExpired: false }),
    isConnected: () => true,
    getSettings: () => settings,
    getWorkspaceRoots: () => [workspace],
    getMetricsState: () => ({
      connected: true,
      status: 'ready',
      refreshing: false
    }),
    getMetricsSnapshot: async () => ({
      collectedAt: Date.now(),
      sessionDurationMs: 3600_000,
      kernelsCount: 1,
      cpu: { percent: 25, coresUsed: 1, limitCores: 4, source: 'cgroup2' },
      ram: { workingSetBytes: 2 * 1024 ** 3, limitBytes: 16 * 1024 ** 3, source: 'cgroup2' },
      disk: { path: '/kaggle/working', usedBytes: 1024 ** 3, totalBytes: 20 * 1024 ** 3 },
      gpus: [{ index: 0, name: 'Tesla T4', utilPercent: 10, memUsedMiB: 512, memTotalMiB: 15360, tempC: 45 }],
      source: 'helper-kernel'
    }),
    log: () => undefined
  });

  try {
    // 1. allowCodeExecution=false blocks kaggle_run_code
    await assert.rejects(
      () => ops.execute('kaggle_run_code', { code: 'print(1)' }),
      (e: unknown) => e instanceof AiToolError && e.code === 'PERMISSION_DENIED'
    );

    // 2. kaggle_status(includeMetrics: true) returns hardware snapshot & derived remaining/free stats
    const statusWithMetrics = (await ops.execute('kaggle_status', {
      includeMetrics: true
    })) as {
      connected: boolean;
      metrics: {
        available: boolean;
        estimatedRemainingMs: number;
        gpus: Array<{ name: string; memFreeMiB: number }>;
        ram: { freeBytes: number };
      };
    };
    assert.equal(statusWithMetrics.connected, true);
    assert.equal(statusWithMetrics.metrics.available, true);
    assert.equal(statusWithMetrics.metrics.gpus[0].name, 'Tesla T4');
    assert.equal(statusWithMetrics.metrics.gpus[0].memFreeMiB, 15360 - 512);
    assert.equal(statusWithMetrics.metrics.ram.freeBytes, 14 * 1024 ** 3);
    assert.equal(statusWithMetrics.metrics.estimatedRemainingMs, 11 * 3600_000);

    // 3. kaggle_upload(dryRun: true) works even in readOnly mode and classifies new/unchanged/remoteNewer/remoteOnly
    settings.permissionMode = 'readOnly';
    await assert.rejects(
      () => ops.execute('kaggle_upload', { localPaths: ['src'] }),
      (e: unknown) => e instanceof AiToolError && e.code === 'PERMISSION_DENIED'
    );
    const diff = (await ops.execute('kaggle_upload', {
      localPaths: ['src'],
      dryRun: true,
      includeRemoteOnly: true
    })) as {
      summary: {
        toUpload: number;
        newFiles: number;
        modifiedFiles: number;
        unknownFiles: number;
        unchanged: number;
        remoteNewer: number;
        remoteOnly: number;
      };
      toUpload: Array<{ remotePath: string; reason: string }>;
      remoteOnly: Array<{ path: string }>;
    };
    assert.equal(diff.summary.toUpload, 1);
    assert.equal(diff.summary.newFiles, 1);
    assert.equal(diff.summary.modifiedFiles, 0);
    assert.equal(diff.summary.unknownFiles, 0);
    assert.equal(diff.toUpload[0].reason, 'new');
    assert.equal(diff.summary.unchanged, 1);
    assert.equal(diff.summary.remoteNewer, 1);
    assert.equal(diff.summary.remoteOnly, 2);
    assert.deepEqual(
      diff.remoteOnly.map((item) => item.path).sort(),
      ['proj/demo.ipynb', 'proj/only_remote.txt']
    );

    // 4. kaggle_notebook(action: 'get' | 'edit')
    const cellsBefore = (await ops.execute('kaggle_notebook', {
      action: 'get',
      path: 'demo.ipynb'
    })) as { totalCells: number; cells: Array<{ source: string }> };
    assert.equal(cellsBefore.totalCells, 1);
    assert.equal(cellsBefore.cells[0].source, 'print(1)');

    settings.permissionMode = 'readWrite';
    const editRes = (await ops.execute('kaggle_notebook', {
      action: 'edit',
      path: 'demo.ipynb',
      operations: [
        { action: 'insert', cellType: 'markdown', source: '# Notes' },
        { action: 'replace', cellId: 'cell1', source: 'print(2)', clearOutputs: true }
      ]
    })) as { ok: boolean; totalCells: number };
    assert.equal(editRes.ok, true);
    assert.equal(editRes.totalCells, 2);

    const cellsAfter = (await ops.execute('kaggle_notebook', {
      action: 'get',
      path: 'demo.ipynb'
    })) as { totalCells: number; cells: Array<{ cellType: string; source: string }> };
    assert.equal(cellsAfter.totalCells, 2);
    assert.equal(cellsAfter.cells[0].source, 'print(2)');
    assert.equal(cellsAfter.cells[1].cellType, 'markdown');
  } finally {
    await ops.dispose();
    await mock.close();
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('kaggle_list_dir, kaggle_stat, and kaggle_download handle checkpoints/trust dirs and 64KB raw download', async () => {
  const mock = new MockJupyterServer();
  const ptPayload = Buffer.alloc(100 * 1024, 0x5a);
  mock.seedFile('proj/run1/metrics.json', '{"acc":0.99}');
  mock.seedFile('proj/run1/checkpoints/fold_0.pt', ptPayload);
  mock.seedFile('proj/run1/checkpoints/best_model', 'raw-checkpoint');
  mock.seedFile('proj/run1/checkpoints/epoch_10/weights.pt', Buffer.from('nested-pt'));
  mock.seedFile('proj/run1/trust/config.json', '{"trusted":true}');
  mock.arrayResponsePaths.add('proj/corrupt_array');

  const serverUrl = await mock.start();
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'kc-ai-ckpt-'));
  const workspace = path.join(tmpBase, 'ws');
  await fs.mkdir(workspace, { recursive: true });

  const ops = createOps(
    () => serverUrl,
    {
      remoteDir: 'proj',
      permissionMode: 'full',
      allowOutsideRemoteDir: false,
      allowCodeExecution: false,
      maxReadBytes: 256 * 1024,
      pathMode: 'workspaceRelative',
      exclude: [...DEFAULT_EXCLUDES],
      maxFileSizeMB: 10,
      concurrency: 2,
      skipUnchanged: true,
      retryCount: 0
    },
    workspace
  );

  try {
    const ckptStat = (await ops.execute('kaggle_stat', {
      path: 'run1/checkpoints'
    })) as { exists: boolean; type: string; path: string };
    assert.equal(ckptStat.exists, true);
    assert.equal(ckptStat.type, 'directory');

    const trustStat = (await ops.execute('kaggle_stat', {
      path: 'run1/trust'
    })) as { exists: boolean; type: string };
    assert.equal(trustStat.exists, true);
    assert.equal(trustStat.type, 'directory');

    // Defensive check: array response must not be misclassified as an existing file.
    await assert.rejects(
      () => ops.execute('kaggle_stat', { path: 'corrupt_array' }),
      (e: unknown) => e instanceof KaggleError && e.kind === 'badRequest'
    );

    const listed = (await ops.execute('kaggle_list_dir', {
      path: 'run1',
      recursive: true,
      maxDepth: 4
    })) as { entries: Array<{ path: string; type: string }> };
    const listedPaths = new Set(listed.entries.map((e) => e.path));
    assert.equal(listedPaths.has('proj/run1/checkpoints'), true);
    assert.equal(listedPaths.has('proj/run1/checkpoints/fold_0.pt'), true);
    assert.equal(listedPaths.has('proj/run1/checkpoints/best_model'), true);
    assert.equal(listedPaths.has('proj/run1/checkpoints/epoch_10'), true);
    assert.equal(listedPaths.has('proj/run1/checkpoints/epoch_10/weights.pt'), true);
    assert.equal(listedPaths.has('proj/run1/trust'), true);
    assert.equal(listedPaths.has('proj/run1/trust/config.json'), true);

    const dl = (await ops.execute('kaggle_download', {
      remotePath: 'run1',
      localPath: 'out_run1',
      overwrite: true
    })) as { ok: boolean; downloaded: number; failed: number };
    assert.equal(dl.ok, true);
    assert.equal(dl.failed, 0);
    assert.equal(dl.downloaded, 5);

    const downloadedPt = await fs.readFile(path.join(workspace, 'out_run1', 'checkpoints', 'fold_0.pt'));
    assert.equal(downloadedPt.equals(ptPayload), true);
    assert.equal(
      await fs.readFile(path.join(workspace, 'out_run1', 'checkpoints', 'best_model'), 'utf8'),
      'raw-checkpoint'
    );
    assert.equal(
      await fs.readFile(path.join(workspace, 'out_run1', 'checkpoints', 'epoch_10', 'weights.pt'), 'utf8'),
      'nested-pt'
    );
    assert.equal(
      await fs.readFile(path.join(workspace, 'out_run1', 'trust', 'config.json'), 'utf8'),
      '{"trusted":true}'
    );
    // 100 KB .pt file must use the /files raw download fast path (threshold is 64 KB).
    assert.equal(mock.filesRequests.includes('proj/run1/checkpoints/fold_0.pt'), true);
  } finally {
    await ops.dispose();
    await mock.close();
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('kaggle_upload applies excludeGlobs and workspace .kaggleignore for both dryRun and actual upload', async () => {
  const mock = new MockJupyterServer();
  mock.seedDir('proj');
  const serverUrl = await mock.start();
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'kc-ai-excl-'));
  const workspace = path.join(tmpBase, 'ws');
  await fs.mkdir(path.join(workspace, 'ml', 'artifacts', 'run1'), { recursive: true });
  await fs.mkdir(path.join(workspace, 'ml', 'cache'), { recursive: true });
  await fs.mkdir(path.join(workspace, 'ml', 'models'), { recursive: true });
  await fs.mkdir(path.join(workspace, 'ml', 'scratch'), { recursive: true });
  await fs.writeFile(path.join(workspace, '.kaggleignore'), '# project ignore\nml/artifacts/\n*.tmp\n', 'utf8');
  await fs.writeFile(path.join(workspace, 'ml', 'train.py'), 'print("train")\n', 'utf8');
  await fs.writeFile(path.join(workspace, 'ml', 'models', 'net.py'), 'print("net")\n', 'utf8');
  await fs.writeFile(path.join(workspace, 'ml', 'models', 'debug.tmp'), 'tmp', 'utf8');
  await fs.writeFile(path.join(workspace, 'ml', 'artifacts', 'run1', 'fold.pt'), 'weights', 'utf8');
  await fs.writeFile(path.join(workspace, 'ml', 'cache', 'feat.parquet'), 'cache', 'utf8');
  await fs.writeFile(path.join(workspace, 'ml', 'scratch', 'notes.txt'), 'scratch', 'utf8');

  const ops = createOps(
    () => serverUrl,
    {
      remoteDir: 'proj',
      permissionMode: 'readWrite',
      allowOutsideRemoteDir: false,
      allowCodeExecution: false,
      maxReadBytes: 256 * 1024,
      pathMode: 'workspaceRelative',
      exclude: [...DEFAULT_EXCLUDES],
      maxFileSizeMB: 10,
      concurrency: 2,
      skipUnchanged: true,
      retryCount: 0
    },
    workspace
  );

  try {
    await fs.mkdir(path.join(workspace, 'ml', '.AWS'));
    await fs.writeFile(path.join(workspace, 'ml', '.AWS', 'credentials'), 'fixture');
    await fs.writeFile(path.join(workspace, 'ml', '.env'), 'private');
    await fs.writeFile(path.join(workspace, 'ml', 'models', '密钥.key'), 'private');
    const localPaths = ['ml', 'ml/.AWS/credentials', 'ml/.env', 'ml/models/密钥.key', 'ml/models/debug.tmp', 'ml/cache/feat.parquet'];
    const blocked = await ops.execute('kaggle_upload', { localPaths: ['ml/.env'] }) as { skipped: number };
    assert.equal(blocked.skipped, 1);
    // dryRun respects both .kaggleignore (ml/artifacts/, *.tmp) and excludeGlobs (ml/cache/, scratch/)
    const dryRun = (await ops.execute('kaggle_upload', {
      localPaths,
      dryRun: true,
      excludeGlobs: ['ml/cache/', 'scratch/']
    })) as {
      summary: { totalPlanned: number; newFiles: number; skipped: number };
      toUpload: Array<{ remotePath: string }>;
    };
    assert.deepEqual(
      dryRun.toUpload.map((item) => item.remotePath).sort(),
      ['proj/ml/models/net.py', 'proj/ml/train.py']
    );
    assert.equal(dryRun.summary.totalPlanned, 2);
    assert.ok(dryRun.summary.skipped >= 4);

    // Actual upload uses the exact same merged exclude set
    const uploaded = (await ops.execute('kaggle_upload', {
      localPaths,
      excludeGlobs: ['ml/cache/', 'scratch/']
    })) as { uploaded: number; uploadedPaths: string[]; failed: number };
    assert.equal(uploaded.failed, 0);
    assert.equal(uploaded.uploaded, 2);
    assert.deepEqual(uploaded.uploadedPaths.sort(), ['proj/ml/models/net.py', 'proj/ml/train.py']);
    assert.equal(mock.entries.has('proj/ml/artifacts/run1/fold.pt'), false);
    assert.equal(mock.entries.has('proj/ml/cache/feat.parquet'), false);
    assert.equal(mock.entries.has('proj/ml/models/debug.tmp'), false);
    assert.equal(mock.entries.has('proj/ml/scratch/notes.txt'), false);
  } finally {
    await ops.dispose();
    await mock.close();
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});
