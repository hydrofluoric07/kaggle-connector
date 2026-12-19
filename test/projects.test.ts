import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import {
  binding,
  draftProject,
  getMcpEnableBlocker,
  identity,
  ProjectConfigError,
  Projects,
  sessionKey
} from '../src/core/projects';
import { Coordination } from '../src/core/coordination';
import { ProjectRuntime } from '../src/core/runtime';
import { displayServerUrl, redactSensitiveUrls } from '../src/core/url';
import { parseOptions } from '../src/bin/args';
import { resolveScopedLocalPath } from '../src/core/aiPolicy';

function setup(t: TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const a = path.join(tmp, 'esms'),
    b = path.join(tmp, 'kaggle-connector');
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  const scopes: string[] = [];
  let openCalls = 0;
  const store = new Projects(path.join(tmp, 'home'), {
    seal: async (scope, value) => {
      scopes.push(scope);
      return Buffer.from(`${scope}|${value}`).toString('hex');
    },
    open: async (scope, sealed) => {
      openCalls += 1;
      const decoded = Buffer.from(sealed, 'hex').toString();
      const idx = decoded.indexOf('|');
      assert.equal(decoded.slice(0, idx), scope, 'vault scope mismatch');
      return decoded.slice(idx + 1);
    }
  });
  return { tmp, a, b, store, scopes, getOpenCalls: () => openCalls };
}

const url = 'https://kkb-production.jupyter-proxy.kaggle.net/k/123/SECRET/proxy';
const url2 = 'https://kkb-production.jupyter-proxy.kaggle.net/k/456/SECRET2/proxy';
const url3 = 'https://kkb-production.jupyter-proxy.kaggle.net/k/789/SECRET3/proxy';

test('project binding never falls back to another project, resolves closest root and fails on ties', async (t) => {
  const { tmp, a, b, store } = setup(t);
  await store.init(identity([b]));
  await assert.rejects(store.resolve(undefined, a), /No unique matching project/i);
  await assert.rejects(store.resolve(a, b), /No unique matching project/i);
  const first = await store.init(identity([a]));
  assert.equal((await store.resolve(a, b)).id, first.id);
  assert.equal((await store.resolve(undefined, path.join(a, 'ml'))).id, first.id);
  const nested = path.join(a, 'nested');
  fs.mkdirSync(nested);
  const inner = await store.init(identity([nested]));
  assert.equal((await store.resolve(undefined, nested)).id, inner.id);
  const file = path.join(tmp, 'multiple.code-workspace');
  fs.writeFileSync(file, '{ "folders": [ { "path": "esms" }, { "path": "kaggle-connector" }, ], }');
  const multi = await store.init(identity([a, b], file));
  await assert.rejects(store.resolve(undefined, a), /No unique matching project/i);
  assert.equal((await store.resolve(binding(multi))).id, multi.id);
  assert.equal((await store.resolve(a)).id, first.id);
  assert.throws(() => parseOptions(['--workspace']));
  assert.throws(() => parseOptions(['--workspace=']));
  assert.throws(() => parseOptions(['--workspace', a, '--workspace', b]));
  await assert.rejects(
    resolveScopedLocalPath('train.py', multi.roots, fs.promises.realpath),
    /absolute local path/i
  );
});

test('multiple projects can share the same session concurrently and independently across pause/clear', async (t) => {
  const { a, b, store } = setup(t);
  const first = await store.init(identity([a]));
  const other = await store.init(identity([b]));
  const rotated = url.replace('SECRET', 'NEW_TOKEN') + '?token=abc';
  assert.equal(sessionKey(url), sessionKey(rotated));
  assert.doesNotMatch(displayServerUrl(rotated), /NEW_TOKEN|abc/);
  const results = await Promise.allSettled([
    store.update(first.id, { url }),
    store.update(other.id, { url: rotated })
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2);
  const firstAfter = await store.read(first.id);
  const otherAfter = await store.read(other.id);
  assert.equal(firstAfter.session, otherAfter.session);
  assert.equal(await store.url(firstAfter), url);
  assert.equal(await store.url(otherAfter), rotated);

  // Pausing or clearing one project does not block or clear the other project.
  await store.update(first.id, { paused: true });
  await store.update(other.id, { url });
  await store.update(first.id, { url: '' });
  assert.equal((await store.read(first.id)).session, undefined);
  assert.equal(await store.url(await store.read(other.id)), url);

  // Re-binding the first project to the same session succeeds without warning/error.
  await store.update(first.id, { url: rotated });
  assert.equal(await store.url(await store.read(first.id)), rotated);
});

test('migration imports only once and activation requires a valid target; stale writes fail', async (t) => {
  const { a, store } = setup(t);
  const info = identity([a]);
  const p = await store.init(info, { remoteDir: 'esms-model', keepAlive: false }, url);
  assert.equal(p.settings.enabled, false);
  assert.equal(p.settings.allowCodeExecution, false);
  assert.equal(p.settings.keepAlive, false);
  const second = await store.init(info, { remoteDir: 'other' }, url2);
  assert.equal(second.settings.remoteDir, 'esms-model');
  assert.equal(second.session, p.session);
  const active = await store.update(p.id, { settings: { enabled: true } });
  await assert.rejects(
    store.update(p.id, { expected: p.revision, settings: { allowCodeExecution: true } }),
    /Refresh and retry/i
  );
  const changed = await store.update(p.id, { settings: { remoteDir: 'changed' } });
  assert.equal(changed.settings.enabled, false);
  assert.notEqual(active.target, changed.target);
  const file = path.join(store.home, 'workspaces', p.id, 'config.json');
  const content = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(content, /SECRET/);
  fs.writeFileSync(file, JSON.stringify({ ...changed, version: 2 }));
  await assert.rejects(store.read(p.id), (err: unknown) => {
    assert.ok(err instanceof ProjectConfigError);
    assert.equal(err.file, file);
    assert.match(err.message, /version/i);
    return true;
  });
});

test('corrupt project isolation: healthy projects keep working, nested corrupt never falls back, index handles occupancy and deletion', async (t) => {
  const { a, b, store } = setup(t);
  const nested = path.join(a, 'sub');
  fs.mkdirSync(nested);

  const projA = await store.init(identity([a]), { remoteDir: 'dir-a' }, url);
  const projB = await store.init(identity([b]), { remoteDir: 'dir-b' });
  const projSub = await store.init(identity([nested]), { remoteDir: 'dir-sub' }, url2);
  const subFile = store.configPath(projSub.id);

  // Corrupt projSub; index.json already has its verifiable record.
  fs.writeFileSync(subFile, '{ not valid json');

  const scan = await store.scan();
  assert.equal(scan.projects.length, 2);
  assert.equal(scan.corrupt.length, 1);
  assert.equal(scan.corrupt[0].file, subFile);
  assert.ok(scan.corrupt[0].known);

  // Explicit lookup and auto-lookup of healthy projA both work; corrupt file stays untouched.
  assert.equal((await store.resolve(a)).id, projA.id);
  assert.equal((await store.resolve(undefined, a)).id, projA.id);
  assert.equal(fs.readFileSync(subFile, 'utf8'), '{ not valid json');

  // Auto-resolution inside corrupt nested child refuses to fall back to parent projA.
  await assert.rejects(store.resolve(undefined, nested), (err: unknown) => {
    assert.ok(err instanceof ProjectConfigError);
    assert.equal(err.file, subFile);
    assert.match(err.message, /corrupted/i);
    return true;
  });

  // Corrupt project never blocks healthy projects from binding any session (including shared url2).
  await store.update(projB.id, { url: url2 });
  await store.update(projA.id, { url: url.replace('SECRET', 'ROTATED') });
  await store.update(projB.id, { url: url3 });
  await store.update(projB.id, { url: '' });

  // Even without index.json, binding sessions stays allowed while auto-resolution with unknown corrupt requires --workspace.
  fs.rmSync(store.indexPath(), { force: true });
  await store.update(projB.id, { url: url3 });
  await store.update(projA.id, { url: url.replace('SECRET', 'ROTATED2') });
  await assert.rejects(store.resolve(undefined, a), /--workspace/);
  assert.equal((await store.resolve(a)).id, projA.id);

  // Deleting the corrupt config file clears stale index entry on next reconcile.
  fs.rmSync(subFile, { force: true });
  await store.update(projB.id, { url: url2 });
  const afterDelete = await store.scan();
  assert.equal(afterDelete.corrupt.length, 0);
  const indexData = JSON.parse(fs.readFileSync(store.indexPath(), 'utf8'));
  assert.equal(indexData.entries[projSub.id], undefined);
});

test('encrypted proxy sync uses separate scope, caches decryption, avoids revoking MCP authorization, and redacts credentials', async (t) => {
  const { a, store, getOpenCalls } = setup(t);
  const proxyUrl = 'http://alice:s3cr3tPass@127.0.0.1:7890';
  let p = await store.init(identity([a]), { remoteDir: 'esms' }, url, proxyUrl);
  p = await store.update(p.id, { settings: { enabled: true } });

  const raw = fs.readFileSync(store.configPath(p.id), 'utf8');
  assert.doesNotMatch(raw, /alice|s3cr3tPass|7890/);
  assert.ok(p.sealedProxy);
  assert.equal(await store.proxy(p), proxyUrl);
  const callsAfterFirst = getOpenCalls();
  assert.equal(await store.proxy(p), proxyUrl);
  assert.equal(getOpenCalls(), callsAfterFirst);

  // Updating to identical proxy does not bump revision or target.
  const same = await store.update(p.id, { proxy: '  ' + proxyUrl + '  ' });
  assert.equal(same.revision, p.revision);
  assert.equal(same.target, p.target);

  // Changing proxy keeps target & enabled intact.
  const nextProxy = 'http://127.0.0.1:8888';
  const changed = await store.update(p.id, { proxy: nextProxy });
  assert.equal(changed.target, p.target);
  assert.equal(changed.settings.enabled, true);
  assert.equal(await store.proxy(changed), nextProxy);

  // Clearing proxy removes sealedProxy without revoking enabled.
  const cleared = await store.update(p.id, { proxy: '' });
  assert.equal(cleared.sealedProxy, undefined);
  assert.equal(cleared.settings.enabled, true);
  assert.equal(await store.proxy(cleared), '');

  // Credentials in proxy error strings are redacted.
  assert.doesNotMatch(
    redactSensitiveUrls(`connect ECONNREFUSED ${proxyUrl}/tunnel`),
    /alice|s3cr3tPass/
  );
});

test('ensureAndUpdate materializes uninitialized workspace atomically and rejects external init races', async (t) => {
  const { a, store } = setup(t);
  const info = identity([a]);
  assert.equal(await store.readIfExists(info.id), undefined);
  assert.equal(fs.existsSync(path.join(store.home, 'workspaces')), false);

  const created = await store.ensureAndUpdate(info, draftProject(info).settings, {
    url,
    settings: { remoteDir: 'lazy-dir' },
    proxy: 'http://127.0.0.1:7890'
  });
  assert.equal(created.settings.remoteDir, 'lazy-dir');
  assert.equal(await store.proxy(created), 'http://127.0.0.1:7890');

  await assert.rejects(
    store.ensureAndUpdate(info, {}, { settings: { remoteDir: 'overwrite' } }),
    /initialized by another process/i
  );
});

test('getMcpEnableBlocker reports exact missing preconditions before modal confirmation', () => {
  const globalDraft = draftProject(identity([]));
  assert.equal(getMcpEnableBlocker(globalDraft), 'Open a local project first');

  const localEmpty = draftProject(identity(['/tmp/proj-a']));
  assert.equal(getMcpEnableBlocker(localEmpty), 'Set both Kaggle session URL and REMOTE_DIR first');

  const onlyUrl = { ...localEmpty, session: 'abc', sealed: 'xyz' };
  assert.equal(getMcpEnableBlocker(onlyUrl), 'Set REMOTE_DIR first');

  const onlyDir = { ...localEmpty, settings: { ...localEmpty.settings, remoteDir: 'work' } };
  assert.equal(getMcpEnableBlocker(onlyDir), 'Set Kaggle session URL first');

  const ready = { ...onlyUrl, settings: { ...onlyUrl.settings, remoteDir: 'work' } };
  assert.equal(getMcpEnableBlocker(ready), undefined);
});

test('editor changes, conflicts, quarantine, heartbeat and paused state are project scoped', async (t) => {
  const { a, b, store } = setup(t);
  let p = await store.init(identity([a]), { remoteDir: 'esms' }, url);
  const q = await store.init(identity([b]));
  p = await store.update(p.id, { settings: { enabled: true }, paused: true });
  const editor = new Coordination(store, p),
    mcp = new Coordination(store, p),
    other = new Coordination(store, q);
  await Promise.all([editor.publish(['esms/first.py']), editor.publish(['esms/dirty.py'])]);
  assert.ok(await mcp.conflict('esms'));
  assert.equal(await mcp.conflict('esms/first.py'), undefined);
  assert.equal(await other.conflict('esms'), undefined);

  // Coexist corrupt JSON, schema-invalid JSON, and valid notification.
  const editorFile = fs.readdirSync(editor.dir).find((n) => n.endsWith('.editor'))!;
  fs.writeFileSync(path.join(editor.dir, `${editorFile}-000-bad.change`), '{broken');
  fs.writeFileSync(
    path.join(editor.dir, `${editorFile}-001-schema.change`),
    JSON.stringify({ changedPaths: [123] })
  );
  await mcp.notify({ changedPaths: ['esms/file'] });

  const corruptSeen: string[] = [];
  let count = 0;
  let shouldFailHandler = true;
  await editor.receive(
    (e) => {
      if (shouldFailHandler) {
        shouldFailHandler = false;
        throw new Error('temporary ui failure');
      }
      assert.deepEqual(e.changedPaths, ['esms/file']);
      count++;
    },
    { onCorrupt: (name) => corruptSeen.push(name) }
  );
  // Corrupt files quarantined; valid file retained for retry after handler error.
  assert.equal(corruptSeen.length, 2);
  assert.equal(fs.readdirSync(editor.quarantineDir).length, 2);
  assert.equal(count, 0);

  await editor.receive((e) => {
    assert.deepEqual(e.changedPaths, ['esms/file']);
    count++;
  });
  assert.equal(count, 1);

  await editor.dispose();
  assert.equal(await mcp.conflict('esms'), undefined);
  assert.equal(await mcp.claimPing(), false);
  const runtime = new ProjectRuntime(store, p);
  t.after(() => runtime.dispose());
  await assert.rejects(runtime.execute('kaggle_run_shell', { command: 'pwd' }), /disconnected/i);
  await store.update(p.id, { paused: false });
  await store.update(p.id, { settings: { allowCodeExecution: true } });
  await store.update(p.id, { settings: { allowCodeExecution: false } });
  await assert.rejects(runtime.execute('kaggle_run_shell', { command: 'pwd' }), /disabled/i);
  const claims = await Promise.all([editor.claimPing(), mcp.claimPing()]);
  assert.equal(claims.filter(Boolean).length, 1);

  // A second project bound to the same Kaggle session shares dirty-editor protection and heartbeat dedup.
  const shared = await store.update(q.id, { url, paused: false, settings: { remoteDir: 'esms' } });
  const sharedCoord = new Coordination(store, shared);
  t.after(() => sharedCoord.dispose());
  await sharedCoord.publish(['esms/shared.py']);
  assert.ok(await mcp.conflict('esms/shared.py'));
  assert.equal(await sharedCoord.claimPing(), false);

  await store.update(p.id, { settings: { enabled: false } });
  await assert.rejects(runtime.execute('kaggle_status', {}), /not authorized/i);
  await store.update(p.id, { settings: { remoteDir: 'changed' } });
  await store.update(p.id, { settings: { enabled: true } });
  await assert.rejects(runtime.execute('kaggle_status', {}), /Confirm the new target/i);
});

test('Projects.read(useCache) avoids redundant reads, invalidates on project or core changes, and isolates callers', async (t) => {
  const { a, store } = setup(t);
  const p = await store.init(identity([a]), { remoteDir: 'work' }, url);
  const reader = new Projects(store.home);

  const readFileMock = t.mock.method(fs.promises, 'readFile');
  const first = await reader.read(p.id, { useCache: true });
  assert.equal(readFileMock.mock.callCount(), 2); // cold core config + project config

  // Mutating the returned object must not corrupt the cached copy.
  first.settings.remoteDir = 'mutated-locally';

  // Second cached read hits stat cache with 0 readFile calls.
  const second = await reader.read(p.id, { useCache: true });
  assert.equal(readFileMock.mock.callCount(), 2);
  assert.equal(second.settings.remoteDir, 'work');

  // Default read() always bypasses cache.
  await reader.read(p.id);
  assert.equal(readFileMock.mock.callCount(), 4);

  // Updating project config invalidates project cache while keeping core cache valid.
  const updated = await store.update(p.id, { settings: { allowOutsideRemoteDir: true } });
  const beforeCachedUpdate = readFileMock.mock.callCount();
  const afterUpdate = await reader.read(p.id, { useCache: true });
  assert.equal(afterUpdate.revision, updated.revision);
  assert.equal(afterUpdate.settings.allowOutsideRemoteDir, true);
  assert.equal(readFileMock.mock.callCount(), beforeCachedUpdate + 1);

  // Corrupting core config.json invalidates even when project config.json is untouched.
  fs.writeFileSync(store.coreConfigPath(), '{broken-core');
  await assert.rejects(
    reader.read(p.id, { useCache: true }),
    (err: unknown) => err instanceof ProjectConfigError && err.kind === 'core'
  );
});

test('Coordination.pruneStale cleans dead-PID editors and aged orphan notifications while keeping live or fresh items', async (t) => {
  const { a, store } = setup(t);
  const p = await store.init(identity([a]), { remoteDir: 'esms' }, url);
  const editor = new Coordination(store, p);
  t.after(() => editor.dispose());
  await editor.publish(['esms/live.py']);

  const liveEditorName = fs.readdirSync(editor.dir).find((n) => n.endsWith('.editor'))!;
  const liveChange = `${liveEditorName}-live.change`;
  fs.writeFileSync(path.join(editor.dir, liveChange), JSON.stringify({ fullRefresh: true }));

  const deadEditorName = '999999-dead-uuid.editor';
  const oldOrphan = `${deadEditorName}-old.change`;
  const freshOrphan = `${deadEditorName}-fresh.change`;
  fs.writeFileSync(path.join(editor.dir, deadEditorName), '[]');
  fs.writeFileSync(path.join(editor.dir, oldOrphan), JSON.stringify({ fullRefresh: true }));
  fs.writeFileSync(path.join(editor.dir, freshOrphan), JSON.stringify({ fullRefresh: true }));

  // Backdate oldOrphan by 20 minutes.
  const oldDate = new Date(Date.now() - 20 * 60 * 1000);
  fs.utimesSync(path.join(editor.dir, oldOrphan), oldDate, oldDate);

  const removed = await editor.pruneStale(10 * 60 * 1000);
  assert.equal(removed, 2); // deadEditorName + oldOrphan

  const remaining = fs.readdirSync(editor.dir);
  assert.ok(remaining.includes(liveEditorName));
  assert.ok(remaining.includes(liveChange));
  assert.ok(remaining.includes(freshOrphan));
  assert.equal(remaining.includes(deadEditorName), false);
  assert.equal(remaining.includes(oldOrphan), false);
});

test('ProjectRuntime uses fs.watch instead of 750ms idle polling to detect external config updates', async (t) => {
  const { a, store } = setup(t);
  let p = await store.init(identity([a]), { remoteDir: 'esms' }, url);
  p = await store.update(p.id, { settings: { enabled: true } });

  const readMock = t.mock.method(store, 'read');
  const runtime = new ProjectRuntime(store, p);
  t.after(() => runtime.dispose());

  // Idle runtime does not poll at 750ms.
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(readMock.mock.callCount(), 0);

  // External config write triggers watcher sync quickly (well under 30s idle fallback).
  await store.update(p.id, { settings: { allowOutsideRemoteDir: true } });
  const countAfterUpdate = readMock.mock.callCount();
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && readMock.mock.callCount() <= countAfterUpdate) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(
    readMock.mock.callCount() > countAfterUpdate,
    'expected fs.watch to trigger runtime.sync on external config change'
  );
});

test('old monitor preferences default to off and legacy exclusions retain custom patterns', async (t) => {
  const { store, a } = setup(t);
  const p = await store.init(identity([a]));
  assert.equal(p.settings.statusMonitor.enabled, false);
  const file = store.configPath(p.id);
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete old.settings.statusMonitor.enabled;
  old.settings.statusMonitor.refreshIntervalSeconds = 30;
  old.settings.exclude = [...p.settings.exclude.slice(0, 7), '*.custom'];
  fs.writeFileSync(file, JSON.stringify(old));
  const { settings } = await store.read(p.id);
  assert.equal(settings.statusMonitor.enabled, false);
  assert.equal(settings.statusMonitor.refreshIntervalSeconds, 30);
  assert.ok(settings.exclude.includes('**/.env'));
  assert.ok(settings.exclude.includes('*.custom'));
  await store.update(p.id, { settings: { statusMonitor: { ...settings.statusMonitor, enabled: true } } });
  assert.equal((await store.read(p.id)).settings.statusMonitor.enabled, true);
});

test('directory consent is opt-in, persistent across reconnects and scoped by project', async t => {
  const { store, a, b } = setup(t);
  const p = await store.init(identity([a]), { autoCdRemoteDir: true });
  const other = await store.init(identity([b]), { autoCdRemoteDir: false });
  assert.equal(p.settings.workingDirSyncConsent, 'pending');
  assert.equal(other.settings.workingDirSyncConsent, 'denied');
  for (const choice of ['allowed', 'denied', 'allowed'] as const) {
    await store.update(p.id, { settings: { workingDirSyncConsent: choice } });
    assert.equal((await store.read(p.id)).settings.workingDirSyncConsent, choice);
  }
  await store.update(p.id, { url });
  assert.equal((await store.read(p.id)).settings.workingDirSyncConsent, 'allowed');
  assert.equal((await store.read(other.id)).settings.workingDirSyncConsent, 'denied');
});

test('credential clearing deletes only the scoped migration source and fails safely on a switch', async () => {
  const { clearProjectCredentials } = await import('../src/core/credentials');
  const scope = { hash: 'one', secretKey: 'legacy-one' };
  const project = { id: 'one', revision: 'r', sealed: 'saved' };
  const secrets = new Set(['legacy-one', 'legacy-two']);
  const clear = async () => { project.sealed = ''; };
  await assert.rejects(clearProjectCredentials(scope, 'r', () => project,
    async () => { throw Error('locked'); }, clear));
  assert.equal(project.sealed, 'saved');
  await assert.rejects(clearProjectCredentials(scope, 'r', () => project,
    async () => { project.id = 'two'; }, clear));
  assert.equal(project.sealed, 'saved');
  project.id = 'one';
  await clearProjectCredentials(scope, 'r', () => project, async key => { secrets.delete(key); }, clear);
  assert.equal(project.sealed, '');
  assert.deepEqual([...secrets], ['legacy-two']);
});
