// Run via --extensionTestsPath in an isolated VS Code profile with a disposable workspace.
const vscode = require('vscode');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');

exports.run = async () => {
  const home = process.env.KAGGLE_CONNECTOR_HOME;
  const mode = process.env.SMOKE_MODE || 'legacy';
  assert.ok(home, 'Set an isolated KAGGLE_CONNECTOR_HOME before running this test');
  const extension = vscode.extensions.getExtension('hydrofluoric07.kaggle-connector');
  assert.ok(extension);
  await extension.activate();

  const commands = await vscode.commands.getCommands(true);
  assert.ok(commands.includes('kaggleConnector.copyMcpConfig'));
  assert.ok(commands.includes('kaggleConnector.showMcpStatus'));
  assert.ok(commands.includes('kaggleConnector.retryLoadProject'));
  assert.ok(!commands.includes('kaggleConnector.showAiBridgeStatus'));
  assert.ok(commands.includes('kaggleConnector.upload'));

  const binDir = path.join(home, 'bin');
  const binFiles = ['mcp-stdio.js', 'cli.js', 'meta.json'];
  for (let i = 0; i < 60 && binFiles.some((name) => !fs.existsSync(path.join(binDir, name))); i++) {
    await delay(100);
  }
  for (const name of binFiles) {
    assert.ok(fs.existsSync(path.join(binDir, name)), `expected core bin ${name}`);
  }

  const dir = path.join(home, 'workspaces');

  if (mode === 'uninitialized') {
    await delay(300);
    assert.equal(fs.existsSync(dir), false, 'unrelated folder must not create workspaces/');
    const runtimeDir = path.join(home, 'runtime');
    if (fs.existsSync(runtimeDir)) {
      const entries = fs.readdirSync(runtimeDir).filter((n) => n !== 'bin-lock' && n !== 'settings-lock');
      assert.deepEqual(entries, [], 'unrelated folder must not create project runtime dirs');
    }
    console.log('VS Code smoke passed (uninitialized): no project config created, launchers installed.');
    return;
  }

  if (mode === 'corrupt') {
    const project = fs.readdirSync(dir).find((name) => name !== 'global');
    assert.ok(project, 'expected pre-seeded corrupt project dir');
    const configFile = path.join(dir, project, 'config.json');
    assert.equal(fs.readFileSync(configFile, 'utf8'), '{corrupt', 'must not overwrite corrupt config');
    const repairJson = process.env.SMOKE_REPAIR_CONFIG;
    if (repairJson) {
      fs.writeFileSync(configFile, repairJson, 'utf8');
      await vscode.commands.executeCommand('kaggleConnector.retryLoadProject');
      const repaired = JSON.parse(repairJson);
      const runtime = path.join(home, 'runtime', project, repaired.target);
      for (let i = 0; i < 40 && !fs.existsSync(runtime); i++) await delay(100);
      assert.ok(
        fs.existsSync(runtime) && fs.readdirSync(runtime).some((name) => name.endsWith('.editor')),
        'expected editor registration after repairing corrupt config and retrying'
      );
      console.log('VS Code smoke passed (corrupt+recover): commands registered, corrupt preserved, recovered on retry.');
      return;
    }
    console.log('VS Code smoke passed (corrupt): commands registered and corrupt config preserved.');
    return;
  }

  const project = fs.readdirSync(dir).find((name) => name !== 'global');
  assert.ok(project, 'expected migrated project dir');
  const config = JSON.parse(fs.readFileSync(path.join(dir, project, 'config.json'), 'utf8'));
  assert.equal(config.settings.remoteDir, 'smoke-project');
  assert.equal(config.settings.workingDirSyncConsent, mode === 'disabled' ? 'denied' : 'pending');
  assert.equal(config.settings.enabled, false);
  assert.equal(config.settings.allowCodeExecution, false);
  const runtime = path.join(home, 'runtime', project, config.target);
  for (let i = 0; i < 20 && !fs.existsSync(runtime); i++) await delay(100);
  assert.ok(fs.readdirSync(runtime).some((name) => name.endsWith('.editor')));
  console.log('VS Code smoke passed (legacy): activation, legacy settings, safe defaults and editor registration.');
};
