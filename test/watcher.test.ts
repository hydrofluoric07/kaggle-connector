import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { writeJsonAtomic } from '../src/core/fsOps';
import {
  createDirectoryWatcher,
  waitForWatcherClose,
  watchProjectConfig
} from '../src/core/watcher';

class FakeFsWatcher extends EventEmitter {
  closed = false;
  close(): void {
    this.closed = true;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail(`Condition not met within ${timeoutMs}ms`);
}

test('createDirectoryWatcher observes atomic renames and filters filenames', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-watch-'));
  t.after(async () => {
    await waitForWatcherClose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let hits = 0;
  const watcher = createDirectoryWatcher({
    dir,
    recursive: false,
    debounceMs: 60,
    filter: (rel) => rel === undefined || rel === 'target.json',
    onChange: () => {
      hits += 1;
    }
  });
  t.after(() => watcher.close());

  assert.equal(watcher.active, true);

  // Unrelated file should be ignored by filter.
  await writeJsonAtomic(path.join(dir, 'other.json'), { n: 1 });
  await delay(140);
  assert.equal(hits, 0);

  // Disk writes can take longer than a debounce window on a busy runner.
  const target = path.join(dir, 'target.json');
  await writeJsonAtomic(target, { n: 1 });
  await waitUntil(() => hits >= 1);
  const before = hits;
  await writeJsonAtomic(target, { n: 2 });
  await waitUntil(() => hits > before);
});

test('createDirectoryWatcher coalesces a burst within one debounce window', async (t) => {
  const events = new EventEmitter();
  let hits = 0;
  const watcher = createDirectoryWatcher({
    dir: '/fake',
    debounceMs: 20,
    watchFn: ((_dir: string, _opts: unknown, listener: fs.WatchListener<string>) => {
      events.on('event', listener);
      return new FakeFsWatcher();
    }) as unknown as typeof fs.watch,
    onChange: () => { hits++; }
  });
  t.after(() => { watcher.close(); });
  events.emit('event', 'rename', 'target.json');
  events.emit('event', 'change', 'target.json');
  events.emit('event', 'rename', 'target.json');
  assert.equal(hits, 0);
  await delay(50);
  assert.equal(hits, 1);
});

test('createDirectoryWatcher degrades on error, allows undefined filename, re-attaches via ensure, and cancels on close', async () => {
  const created: Array<{
    watcher: FakeFsWatcher;
    listener: (event: string, filename: string | Buffer | null) => void;
  }> = [];

  const watchFn = ((
    _dir: fs.PathLike,
    _opts: unknown,
    listener: (event: string, filename: string | Buffer | null) => void
  ) => {
    const watcher = new FakeFsWatcher();
    created.push({ watcher, listener });
    return watcher as unknown as fs.FSWatcher;
  }) as unknown as typeof fs.watch;

  let changes = 0;
  let errors = 0;
  const ctrl = createDirectoryWatcher({
    dir: '/fake/dir',
    debounceMs: 25,
    filter: (rel) => rel === undefined || rel === 'config.json',
    onChange: () => {
      changes += 1;
    },
    onError: () => {
      errors += 1;
    },
    watchFn
  });

  assert.equal(ctrl.active, true);
  assert.equal(created.length, 1);

  // Platform omitting filename (null) still passes filter as undefined.
  created[0].listener('change', null);
  await delay(50);
  assert.equal(changes, 1);

  // Error closes handle and degrades active -> false.
  created[0].watcher.emit('error', new Error('watch failed'));
  assert.equal(ctrl.active, false);
  assert.equal(created[0].watcher.closed, true);
  assert.equal(errors, 1);

  // ensure() re-attaches cleanly.
  assert.equal(ctrl.ensure(), true);
  assert.equal(ctrl.active, true);
  assert.equal(created.length, 2);

  // Pending debounce timer is cancelled on close(), and close() is idempotent.
  created[1].listener('rename', 'config.json');
  assert.equal(ctrl.close(), true);
  assert.equal(ctrl.close(), false);
  assert.equal(ctrl.active, false);
  assert.equal(created[1].watcher.closed, true);
  await delay(50);
  assert.equal(changes, 1);
});

test('darwin ignores late and duplicate events but detects config replacement and removal', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-events-'));
  const dir = path.join(home, 'workspaces', 'project');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'config.json');
  await writeJsonAtomic(file, { n: 1 });
  const events = new EventEmitter();
  let hits = 0;
  const watcher = watchProjectConfig({
    home, projectId: 'project', platform: 'darwin', debounceMs: 10,
    watchFn: ((_dir: string, _opts: unknown, listener: fs.WatchListener<string>) => {
      events.on('event', listener);
      return new FakeFsWatcher();
    }) as unknown as typeof fs.watch,
    onChange: () => { hits++; }
  });
  t.after(() => {
    watcher.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const notify = async (name: string | null, expected: number) => {
    events.emit('event', 'rename', name);
    await delay(40);
    assert.equal(hits, expected);
  };
  await notify('project/config.json', 0);
  await writeJsonAtomic(file, { n: 2 });
  await notify('project/config.json', 1);
  await notify(null, 1);
  fs.unlinkSync(file);
  await notify('project', 2);
  await writeJsonAtomic(file, { n: 3 });
  await notify(null, 3);
});

test('watchProjectConfig watches recursively on win32/darwin without locking project dir and falls back on unsupported recursive', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-watch-proj-'));
  t.after(async () => {
    await waitForWatcherClose();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const projectId = '0123456789abcdef';
  const otherId = 'fedcba9876543210';
  const projectDir = path.join(home, 'workspaces', projectId);
  const otherDir = path.join(home, 'workspaces', otherId);
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });
  await writeJsonAtomic(path.join(projectDir, 'config.json'), { v: 1 });

  let hits = 0;
  const realWatcher = watchProjectConfig({
    home,
    projectId,
    debounceMs: 40,
    onChange: () => {
      hits += 1;
    }
  });
  t.after(() => realWatcher.close());
  assert.equal(realWatcher.active, true);

  // Sibling project writes do not trigger callbacks.
  await writeJsonAtomic(path.join(otherDir, 'config.json'), { v: 1 });
  await delay(120);
  assert.equal(hits, 0);

  // Target project atomic config update triggers callback.
  await writeJsonAtomic(path.join(projectDir, 'config.json'), { v: 2 });
  await waitUntil(() => hits >= 1);

  // On Windows/macOS, recursive watch on workspaces/ does not lock workspaces/<id>/.
  if (process.platform === 'win32' || process.platform === 'darwin') {
    assert.equal(realWatcher.dir, path.join(home, 'workspaces'));
    fs.rmSync(projectDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(projectDir), false);
  }
  realWatcher.close();
  await waitForWatcherClose();

  // Verify fallback when recursive watching throws ERR_FEATURE_UNAVAILABLE_ON_PLATFORM.
  const calls: Array<{ dir: string; recursive: boolean }> = [];
  let fallbackHits = 0;
  let fallbackErrors = 0;
  let fallbackListener: ((event: string, filename: string | Buffer | null) => void) | undefined;
  const mockWatchFn = ((
    dir: fs.PathLike,
    opts: { recursive?: boolean },
    listener: (event: string, filename: string | Buffer | null) => void
  ) => {
    calls.push({ dir: String(dir), recursive: Boolean(opts.recursive) });
    if (opts.recursive) {
      const err = new Error('not supported') as NodeJS.ErrnoException;
      err.code = 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM';
      throw err;
    }
    fallbackListener = listener;
    return new FakeFsWatcher() as unknown as fs.FSWatcher;
  }) as unknown as typeof fs.watch;

  const fallbackWatcher = watchProjectConfig({
    home,
    projectId,
    platform: 'win32',
    debounceMs: 20,
    onChange: () => {
      fallbackHits += 1;
    },
    onError: () => {
      fallbackErrors += 1;
    },
    watchFn: mockWatchFn
  });
  assert.equal(fallbackWatcher.active, true);
  assert.equal(fallbackErrors, 0);
  assert.deepEqual(calls, [
    { dir: path.join(home, 'workspaces'), recursive: true },
    { dir: projectDir, recursive: false }
  ]);
  assert.equal(fallbackWatcher.dir, projectDir);
  fallbackListener?.('rename', 'config.json');
  await delay(45);
  assert.equal(fallbackHits, 1);
  fallbackWatcher.close();

  // Verify Linux directly watches projectDir non-recursively.
  calls.length = 0;
  const linuxWatcher = watchProjectConfig({
    home,
    projectId,
    platform: 'linux',
    debounceMs: 20,
    onChange: () => undefined,
    watchFn: mockWatchFn
  });
  assert.deepEqual(calls, [{ dir: projectDir, recursive: false }]);
  linuxWatcher.close();
});
