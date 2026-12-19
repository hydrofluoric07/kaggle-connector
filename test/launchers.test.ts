import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import { getCoreLauncherPath, installCoreLaunchers } from '../src/core/launchers';
import { compareSemver } from '../src/core/version';

function makeTempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-launchers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeSourceBundle(dir: string, tag: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'mcp-stdio.js'),
    `process.stdout.write('mcp:${tag}:' + process.argv.slice(2).join(','));\n`
  );
  fs.writeFileSync(
    path.join(dir, 'cli.js'),
    `#!/usr/bin/env node\nprocess.stdout.write('cli:${tag}:' + __dirname + ':' + process.argv.slice(2).join(','));\n`
  );
}

test('compareSemver orders major.minor.patch versions accurately', () => {
  assert.equal(compareSemver('0.7.3', '0.7.2'), 1);
  assert.equal(compareSemver('0.7.1', '0.7.2'), -1);
  assert.equal(compareSemver('0.7.2', '0.7.2'), 0);
  assert.equal(compareSemver('v1.2.0', '1.1.9'), 1);
  assert.equal(compareSemver('0.7.2-beta.1', '0.7.2'), 0);
  assert.equal(compareSemver('invalid', '0.0.1'), -1);
});

test('installCoreLaunchers installs to core home, skips workspaces creation, prevents downgrade, and updates same-version hash', async (t) => {
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  const legacyDir = path.join(tmp, 'globalStorage', 'bin');
  const src071a = path.join(tmp, 'src-071a');
  const src071b = path.join(tmp, 'src-071b');
  const src070 = path.join(tmp, 'src-070');
  const src072 = path.join(tmp, 'src-072');
  writeSourceBundle(src071a, '071a');
  writeSourceBundle(src071b, '071b');
  writeSourceBundle(src070, '070');
  writeSourceBundle(src072, '072');

  // Initial install under concurrent calls succeeds without touching workspaces/ or config.json.
  const concurrent = await Promise.all([
    installCoreLaunchers({ home, sourceDir: src071a, version: '0.7.1', legacyDir }),
    installCoreLaunchers({ home, sourceDir: src071a, version: '0.7.1', legacyDir })
  ]);
  assert.equal(concurrent[0].mcpScriptPath, getCoreLauncherPath(home, 'mcp-stdio.js'));
  assert.equal(fs.existsSync(path.join(home, 'workspaces')), false);
  assert.equal(fs.existsSync(path.join(home, 'config.json')), false);

  const env = { ...process.env, KAGGLE_CONNECTOR_HOME: home };
  // Legacy forwarding shim routes to `<home>/bin` respecting KAGGLE_CONNECTOR_HOME & argv.
  assert.equal(
    execFileSync(process.execPath, [path.join(legacyDir, 'mcp-stdio.js'), '--workspace', 'demo'], {
      env,
      encoding: 'utf8'
    }),
    'mcp:071a:--workspace,demo'
  );
  const cliOut = execFileSync(process.execPath, [path.join(legacyDir, 'cli.js'), 'status'], {
    env,
    encoding: 'utf8'
  });
  // Node resolves symlinks in __dirname, including macOS /var -> /private/var.
  assert.equal(cliOut, `cli:071a:${fs.realpathSync(path.join(home, 'bin'))}:status`);

  // Older extension version must not overwrite newer installed launchers.
  const downgrade = await installCoreLaunchers({
    home,
    sourceDir: src070,
    version: '0.7.0',
    legacyDir
  });
  assert.equal(downgrade.skippedDowngrade, true);
  assert.equal(downgrade.updated, false);
  assert.match(fs.readFileSync(getCoreLauncherPath(home, 'mcp-stdio.js'), 'utf8'), /071a/);

  // Same version with changed content hash still updates cleanly.
  const sameVer = await installCoreLaunchers({
    home,
    sourceDir: src071b,
    version: '0.7.1',
    legacyDir
  });
  assert.equal(sameVer.skippedDowngrade, false);
  assert.equal(sameVer.updated, true);
  assert.match(fs.readFileSync(getCoreLauncherPath(home, 'mcp-stdio.js'), 'utf8'), /071b/);

  // Newer version updates cleanly.
  const upgrade = await installCoreLaunchers({
    home,
    sourceDir: src072,
    version: '0.7.2',
    legacyDir
  });
  assert.equal(upgrade.updated, true);

  // Removing VS Code's legacy globalStorage leaves the core home launchers functional.
  fs.rmSync(path.join(tmp, 'globalStorage'), { recursive: true, force: true });
  assert.equal(
    execFileSync(process.execPath, [getCoreLauncherPath(home, 'mcp-stdio.js'), '--workspace', 'x'], {
      env,
      encoding: 'utf8'
    }),
    'mcp:072:--workspace,x'
  );
});
