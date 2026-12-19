import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import * as esbuild from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Projects } from '../src/core/projects';
import { auditText, auditMarketStage, transformKeepAliveMarkdown } from '../scripts/variant-utils.mjs';

async function buildMarketBundleTo(outDir: string) {
  const sharedNode: esbuild.BuildOptions = {
    bundle: true,
    alias: { 'jsonc-parser': 'jsonc-parser/lib/esm/main.js' },
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    define: {
      'process.env.KC_KEEP_ALIVE': '"0"'
    },
    treeShaking: true,
    minifySyntax: true,
    sourcemap: false,
    minify: false,
    logLevel: 'silent'
  };

  await Promise.all([
    esbuild.build({
      ...sharedNode,
      entryPoints: ['src/extension.ts'],
      outfile: path.join(outDir, 'extension.js'),
      external: ['vscode']
    }),
    esbuild.build({
      ...sharedNode,
      entryPoints: ['src/bin/mcpStdio.ts'],
      outfile: path.join(outDir, 'mcp-stdio.js')
    }),
    esbuild.build({
      ...sharedNode,
      entryPoints: ['src/bin/cli.ts'],
      outfile: path.join(outDir, 'cli.js'),
      banner: { js: '#!/usr/bin/env node' }
    }),
    esbuild.build({
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: 'es2020',
      entryPoints: ['media/webview.js'],
      outfile: path.join(outDir, 'webview.js'),
      define: {
        __KC_KEEP_ALIVE__: 'false'
      },
      treeShaking: true,
      minifySyntax: true,
      sourcemap: false,
      minify: false,
      logLevel: 'silent'
    })
  ]);

  const rawCss = fs.readFileSync(path.resolve('media/webview.css'), 'utf8');
  const strippedCss = rawCss.replace(
    /\/\*\s*kc:keepalive:start\s*\*\/[\s\S]*?\/\*\s*kc:keepalive:end\s*\*\//g,
    ''
  );
  fs.writeFileSync(path.join(outDir, 'webview.css'), strippedCss, 'utf8');
}

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('market build strips all keep-alive code, CLI prompts, and preserves existing config fields', async (t) => {
  const tmp = makeTempDir(t, 'kc-market-build-');
  const outDir = path.join(tmp, 'dist');
  fs.mkdirSync(outDir, { recursive: true });
  await buildMarketBundleTo(outDir);

  // 1. Audit all compiled market bundles for zero keep-alive residue
  auditMarketStage(outDir);
  if (process.platform !== 'win32' && !process.env.KC_TEST_SYSTEM_VAULT) {
    t.skip('Bundle audit completed. Market CLI integration requires an unlocked system vault.');
    return;
  }

  // 2. Market CLI help/init/status/config and MCP smoke test
  const cliPath = path.join(outDir, 'cli.js');
  const mcpPath = path.join(outDir, 'mcp-stdio.js');
  const workspaceDir = path.join(tmp, 'proj');
  const homeDir = path.join(tmp, 'home');
  fs.mkdirSync(workspaceDir, { recursive: true });

  const env = { ...process.env, KAGGLE_CONNECTOR_HOME: homeDir };
  delete (env as NodeJS.ProcessEnv).KAGGLE_CONNECTOR_WORKSPACE;

  async function runCli(args: string[], input = '') {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env,
      cwd: workspaceDir,
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdin.end(input);
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 0, stderr);
    return { stdout, stderr };
  }

  const helpOut = await runCli(['--help']);
  assert.doesNotMatch(helpOut.stdout, /保活|keepAlive/i);

  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url?.includes('/api/status')) {
      res.end(JSON.stringify({ started: new Date().toISOString(), connections: 1, kernels: 0 }));
      return;
    }
    res.end(JSON.stringify({ type: 'directory', name: '', path: '', content: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url =
    'http://127.0.0.1:' +
    (server.address() as { port: number }).port +
    '/k/99/TEST_TOKEN/proxy';

  // Init without any keep-alive prompt line (only URL, remoteDir, enabled, permissionMode, allowOutside, allowCode)
  const initRes = await runCli(['init'], url + '\nmarket-dir\ny\nreadWrite\nn\nn\n');
  assert.doesNotMatch(initRes.stderr, /保活|keepAlive/i);

  const statusRes = await runCli(['status']);
  const statusJson = JSON.parse(statusRes.stdout) as Record<string, unknown>;
  assert.equal(statusJson.connected, true);
  assert.equal('keepAlive' in statusJson, false);

  // Pre-seed keepAlive settings in config.json (as if written by personal build)
  const store = new Projects(homeDir);
  const project = await store.resolve(workspaceDir);
  const configFile = path.join(homeDir, 'workspaces', project.id, 'config.json');
  const rawConfig = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  rawConfig.settings.keepAlive = false;
  rawConfig.settings.keepAliveIntervalMinutes = 17;
  fs.writeFileSync(configFile, JSON.stringify(rawConfig, null, 2), 'utf8');

  // Update another setting via market CLI and verify keepAlive fields survive untouched
  await runCli(['config'], '\ny\nreadOnly\nn\nn\n');
  const afterConfig = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(afterConfig.settings.permissionMode, 'readOnly');
  assert.equal(afterConfig.settings.keepAlive, false);
  assert.equal(afterConfig.settings.keepAliveIntervalMinutes, 17);

  // Market MCP stdio connects and responds cleanly
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpPath, '--workspace', workspaceDir],
    cwd: workspaceDir,
    env: { KAGGLE_CONNECTOR_HOME: homeDir },
    stderr: 'pipe'
  });
  const mcpClient = new Client({ name: 'market-test', version: '1' });
  await mcpClient.connect(transport);
  try {
    const result = await mcpClient.callTool({ name: 'kaggle_status', arguments: {} });
    assert.equal(result.isError, false, JSON.stringify(result.structuredContent));
    assert.equal((result.structuredContent as Record<string, unknown>).connected, true);
  } finally {
    await mcpClient.close();
  }
});

test('market webview.js runs cleanly without keep-alive DOM elements', async (t) => {
  const tmp = makeTempDir(t, 'kc-market-webview-');
  const outDir = path.join(tmp, 'dist');
  fs.mkdirSync(outDir, { recursive: true });
  await buildMarketBundleTo(outDir);

  const scriptSource = fs.readFileSync(path.join(outDir, 'webview.js'), 'utf8');
  assert.doesNotMatch(scriptSource, /keepAlive|保活/i);

  const posted: unknown[] = [];
  const listeners = new Map<string, Array<(e: unknown) => void>>();

  function createEl(id: string) {
    const classes = new Set<string>();
    const elListeners = new Map<string, Array<(e: unknown) => void>>();
    return {
      id,
      value: '',
      checked: false,
      disabled: false,
      options: [] as Array<{ value: string }>,
      textContent: '',
      innerHTML: '',
      dataset: {} as Record<string, string>,
      style: {} as Record<string, string>,
      appendChild: () => {},
      classList: {
        add: (...c: string[]) => c.forEach((x) => classes.add(x)),
        remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
        toggle: (c: string, force?: boolean) => {
          if (force === undefined) {
            if (classes.has(c)) classes.delete(c);
            else classes.add(c);
          } else if (force) {
            classes.add(c);
          } else {
            classes.delete(c);
          }
        },
        contains: (c: string) => classes.has(c)
      },
      setAttribute: () => {},
      getAttribute: () => null,
      addEventListener: (ev: string, fn: (e: unknown) => void) => {
        const list = elListeners.get(ev) ?? [];
        list.push(fn);
        elListeners.set(ev, list);
      },
      dispatchEvent: (ev: string, payload: unknown = {}) => {
        for (const fn of elListeners.get(ev) ?? []) fn(payload);
      },
      querySelector: ((_sel: string) => null) as (sel: string) => unknown,
      querySelectorAll: () => [],
      contains: () => false,
      getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 100, height: 20 }),
      scrollHeight: 100,
      clientHeight: 100,
      scrollTop: 0
    };
  }

  const byId = new Map<string, ReturnType<typeof createEl>>();
  for (const id of [
    'app',
    'settingsPane',
    'settingsBody',
    'paneSash',
    'workspacePane',
    'workspaceToggle',
    'workspaceBodyWrap',
    'workspaceNewFile',
    'workspaceNewFolder',
    'workspaceRefresh',
    'url',
    'remoteDir',
    'pathMode',
    'workspaceLocation',
    'save',
    'testConnection',
    'metricsCard',
    'metricsDot',
    'metricsStatusText',
    'metricsInterval',
    'metricsRefresh',
    'metricsBody',
    'sidebarMetricsCount',
    'statusBarMetricsCount',
    'settingsDrawer',
    'settingsDrawerBackdrop',
    'drawerClose',
    'drawerBody',
    'drawerScrollbar',
    'drawerScrollbarThumb',
    'mcpEnabled',
    'mcpPermissionMode',
    'mcpPermissionHint',
    'mcpSubControls',
    'mcpAllowOutside',
    'mcpAllowCodeExecution',
    'mcpCopyConfig',
    'projectErrorBanner',
    'projectErrorReason',
    'projectErrorPath',
    'projectErrorOpen',
    'projectErrorRetry',
    'settingsScrollbar',
    'settingsScrollbarThumb',
    'helpPopover'
  ]) {
    byId.set(id, createEl(id));
  }

  const settingsScroll = createEl('settingsScroll');
  const drawerScroll = createEl('drawerScroll');
  byId.get('settingsPane')!.querySelector = (sel: string) =>
    sel === '.settings-scroll' ? settingsScroll : null;
  byId.get('settingsDrawer')!.querySelector = (sel: string) =>
    sel === '.drawer-scroll' ? drawerScroll : null;
  const documentMock = {
    body: createEl('body'),
    createElement: (tag: string) => createEl(tag),
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelector: (sel: string) => {
      if (sel === '.settings-scroll') return settingsScroll;
      if (sel === '.drawer-scroll') return drawerScroll;
      return null;
    },
    querySelectorAll: () => [],
    addEventListener: () => {}
  };

  const windowMock: Record<string, unknown> = {
    innerWidth: 400,
    innerHeight: 600,
    addEventListener: (ev: string, fn: (e: unknown) => void) => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
    },
    requestAnimationFrame: (cb: () => void) => {
      cb();
      return 1;
    },
    cancelAnimationFrame: () => {},
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    }
  };
  windowMock.window = windowMock;

  const sandbox = {
    window: windowMock,
    document: documentMock,
    acquireVsCodeApi: () => ({
      postMessage: (m: unknown) => posted.push(m),
      getState: () => ({}),
      setState: () => {}
    }),
    ResizeObserver: windowMock.ResizeObserver,
    requestAnimationFrame: windowMock.requestAnimationFrame,
    cancelAnimationFrame: windowMock.cancelAnimationFrame,
    setTimeout,
    clearTimeout,
    console
  };

  vm.runInNewContext(scriptSource, sandbox, { filename: 'dist/webview.js' });

  // Dispatch state hydration without keepAlive fields
  for (const fn of listeners.get('message') ?? []) {
    fn({
      data: {
        type: 'state',
        state: {
          url: 'https://example.com/proxy',
          remoteDir: 'demo',
          pathMode: 'workspaceRelative',
          workspaceLocation: 'sidebar',
          connected: false,
          projectError: null
        }
      }
    });
  }

  posted.length = 0;
  byId.get('url')!.dispatchEvent('change');
  byId.get('testConnection')!.dispatchEvent('click');
  for (const fn of listeners.get('message') ?? []) fn({ data: { type: 'busy', busy: false } });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(posted.map(m => (m as { type: string }).type), ['test']);

  // Click save button and confirm payload omits keepAlive fields
  posted.length = 0;
  byId.get('save')!.dispatchEvent('click');
  const saveMsg = posted.find((m) => (m as { type?: string })?.type === 'save') as
    | Record<string, unknown>
    | undefined;
  assert.ok(saveMsg, 'expected save message to be posted');
  assert.equal('keepAlive' in saveMsg, false);
  assert.equal('keepAliveIntervalMinutes' in saveMsg, false);
});

test('markdown keep-alive markers strip cleanly for market and preserve content for personal', () => {
  for (const doc of ['README.md', 'README.zh-CN.md', 'STANDALONE.md']) {
    const raw = fs.readFileSync(path.resolve(doc), 'utf8');
    const market = transformKeepAliveMarkdown(raw, 'market');
    const personal = transformKeepAliveMarkdown(raw, 'personal');

    assert.doesNotMatch(market, /keepAlive|保活|<!--\s*keepalive/i, `${doc} market leak`);
    assert.doesNotMatch(personal, /<!--\s*keepalive|<!--\s*\/keepalive/i, `${doc} personal marker`);
    if (doc === 'STANDALONE.md') assert.match(personal, /保活/);
    else if (doc === 'README.md') assert.match(market, /^# Kaggle Connector\s*\(Unofficial\)$/m);
    else assert.match(market, /^# Kaggle Connector\s*\(非官方\)$/m);
  }
});

test('release checks redact sensitive findings and accept documentation examples', () => {
  for (const value of ['C:/Users/sample/file', '/home/sample/example', 'https://example.org/k/42/SAMPLE_SECRET/proxy']) {
    assert.throws(() => auditText('fixture.md', value), (err: Error) =>
      err.message.includes('fixture.md:1') && !err.message.includes(value));
  }
  auditText('safe.md', 'Use ~/.kaggle-connector/ and /kaggle/working');
});
