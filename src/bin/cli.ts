import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { parseOptions } from './args';
import { startMcp } from './stdio';
import { binding, fromWorkspacePath, Projects, type Project } from '../core/projects';
import {
  describeProxySource,
  projectClient,
  resolveStandaloneProxy
} from '../core/clientFactory';
import { formatMcpClientConfig, type McpConfigFormat } from '../core/aiPolicy';
import { setLocale } from '../core/i18n';
import { normalizeRemotePath, normalizeServerUrl, redactSensitiveUrls } from '../core/url';

setLocale('en');

const help = [
  'kaggle-connector <command> [--workspace <project dir or workspace file>]',
  '  init          Initialize project with URL, remote directory, and MCP permissions',
  '  connect       Connect or update URL (press Enter to reuse saved URL)',
  '  disconnect    Pause connection and keep URL; pass "clear" to remove binding',
  '  status        Show session and permission status',
  process.env.KC_KEEP_ALIVE !== '0'
    ? '  config        Edit remote directory, permissions, and keep-alive'
    : '  config        Edit remote directory and permissions',
  '  mcp-config    Generate client config [--format mcpServers|vscode|claudeCli|codexToml]',
  '  mcp           Start stdio MCP server'
].join('\n');

function prompts() {
  let hidden = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!hidden) process.stderr.write(chunk);
      done();
    }
  });
  const rl = createInterface({
    input: process.stdin,
    output,
    terminal: !!process.stdin.isTTY,
    historySize: 0
  });
  const lines = rl[Symbol.asyncIterator]();
  rl.on('SIGINT', () => rl.close());
  async function ask(message: string, secret = false) {
    hidden = secret;
    process.stderr.write(message + ' ');
    try {
      const next = await lines.next();
      if (next.done) throw new Error('Input aborted.');
      return next.value.trim();
    } finally {
      hidden = false;
      if (secret) process.stderr.write('\n');
    }
  }
  const confirm = async (message: string, initial: boolean) => {
    const reply = (await ask(message + (initial ? ' [Y/n]' : ' [y/N]'))).toLowerCase();
    if (!reply) return initial;
    if (['y', 'yes'].includes(reply)) return true;
    if (['n', 'no'].includes(reply)) return false;
    throw new Error('Please enter y or n.');
  };
  return { ask, confirm, close: () => rl.close() };
}

async function check(store: Projects, p: Project, url: string) {
  const proxy = resolveStandaloneProxy(new URL(url), await store.proxy(p));
  const client = projectClient(url, p.settings, proxy);
  try {
    return (await client.probeSession(p.settings.sessionProbeTimeoutMs)).alive;
  } finally {
    await client.dispose();
  }
}

async function configure(store: Projects, p: Project, cmd: string) {
  const { ask, confirm, close } = prompts();
  try {
    const s = p.settings;
    if (cmd !== 'config') {
      const raw = await ask('Paste Jupyter URL (hidden input, press Enter to reuse saved URL)', true);
      const url = raw ? normalizeServerUrl(raw) : await store.url(p);
      if (!url) throw new Error('Please provide a Jupyter URL.');
      if (!(await check(store, p, url)))
        throw new Error(
          'Connection check failed; previous configuration kept. Check the URL, proxy (project kaggleConnector.proxy or HTTPS_PROXY/HTTP_PROXY), and session lifetime.'
        );
      p = await store.update(p.id, { url, paused: false, expected: p.revision });
      if (cmd === 'connect') {
        console.log(
          'Connected.' +
            (p.settings.enabled
              ? ''
              : ' MCP is disabled; run kaggle-connector config to confirm the target and permissions.')
        );
        return;
      }
    }
    const remoteDir = normalizeRemotePath(
      (await ask('Remote directory [' + s.remoteDir + ']')) || s.remoteDir
    );
    if (!remoteDir) throw new Error('Remote directory cannot be empty.');
    // Commit the target first. An interrupted confirmation must leave a changed target disabled.
    if (remoteDir !== p.settings.remoteDir)
      p = await store.update(p.id, { settings: { remoteDir }, expected: p.revision });
    process.stderr.write('Project ' + binding(p) + ' -> /kaggle/working/' + remoteDir + '\n');
    process.stderr.write('Metrics, search and data previews may use built-in Python scripts even when custom code execution is disabled.\n');
    const enabled = await confirm('Confirm this target and enable MCP access?', p.settings.enabled);
    const permissionMode =
      (await ask('File permissions readOnly / readWrite / full (allows delete) [' + s.permissionMode + ']')) ||
      s.permissionMode;
    if (!['readOnly', 'readWrite', 'full'].includes(permissionMode))
      throw new Error('Invalid file permission mode.');
    const allowOutsideRemoteDir = await confirm(
      'Allow file tools to access paths outside the working directory?',
      p.settings.enabled && s.allowOutsideRemoteDir
    );
    const allowCodeExecution = await confirm(
      'Allow Python/Shell execution and kernel control? Executed code can access files outside the working directory.',
      p.settings.enabled && s.allowCodeExecution
    );
    const extraSettings =
      process.env.KC_KEEP_ALIVE !== '0'
        ? { keepAlive: await confirm('Enable keep-alive?', s.keepAlive) }
        : {};
    await store.update(p.id, {
      expected: p.revision,
      settings: {
        enabled,
        permissionMode: permissionMode as typeof s.permissionMode,
        allowOutsideRemoteDir,
        allowCodeExecution,
        ...extraSettings
      }
    });
    console.log('Configuration saved. Run kaggle-connector mcp-config to generate client config.');
  } finally {
    close();
  }
}

async function main() {
  const {
    positional: [cmd, extra, ...rest],
    workspace,
    format
  } = parseOptions(process.argv.slice(2));
  if (!cmd || cmd === '--help') {
    console.log(help);
    return;
  }
  if (
    rest.length ||
    (extra && !(cmd === 'disconnect' && extra === 'clear')) ||
    (format && cmd !== 'mcp-config')
  )
    throw new Error(help);
  if (cmd === 'mcp') return startMcp(workspace);
  const store = new Projects();
  let p: Project;
  if (cmd === 'init') {
    const root = path.resolve(
      workspace ?? (process.env.KAGGLE_CONNECTOR_WORKSPACE || process.cwd())
    );
    p = await store.init(fromWorkspacePath(root));
  } else p = await store.resolve(workspace);
  switch (cmd) {
    case 'init':
    case 'connect':
    case 'config':
      return configure(store, p, cmd);
    case 'disconnect':
      await store.update(p.id, {
        paused: true,
        url: extra === 'clear' ? '' : undefined,
        expected: p.revision
      });
      console.log(extra ? 'Cleared project URL and released binding.' : 'Paused project connection.');
      return;
    case 'status': {
      const url = await store.url(p);
      const targetUrl = url ? new URL(url) : undefined;
      const connected = !!url && !p.paused && (await check(store, p, url));
      const {
        remoteDir,
        enabled,
        permissionMode,
        allowCodeExecution,
        allowOutsideRemoteDir
      } = p.settings;
      console.log(
        JSON.stringify(
          {
            workspace: binding(p),
            workspaceRoots: p.roots,
            remoteDir,
            connected,
            paused: p.paused,
            urlConfigured: !!url,
            proxyConfigured: !!p.sealedProxy,
            proxySource: describeProxySource(targetUrl, !!p.sealedProxy),
            enabled,
            permissionMode,
            allowCodeExecution,
            allowOutsideRemoteDir,
            ...(process.env.KC_KEEP_ALIVE !== '0' ? { keepAlive: p.settings.keepAlive } : {})
          },
          null,
          2
        )
      );
      return;
    }
    case 'mcp-config': {
      const kind = format ?? 'mcpServers';
      if (!['mcpServers', 'vscode', 'claudeCli', 'codexToml'].includes(kind)) throw new Error(help);
      console.log(
        formatMcpClientConfig(kind as McpConfigFormat, {
          scriptPath: path.join(__dirname, 'mcp-stdio.js'),
          workspacePath: binding(p)
        })
      );
      return;
    }
    default:
      throw new Error(help);
  }
}

void main().catch((e) => {
  process.stderr.write(
    redactSensitiveUrls(
      e instanceof SyntaxError ? 'Failed to parse configuration file.' : String(e?.message ?? e)
    ) + '\n'
  );
  process.exitCode = 1;
});
