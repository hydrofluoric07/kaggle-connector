import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  DEFAULT_FS_RETRY_DELAYS_MS,
  readTextRetry,
  withFsRetry,
  writeJsonAtomic
} from '../src/core/fsOps';
import { locked } from '../src/core/projects';

function makeErrno(code: string, message = code): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function makeTempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-fsops-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('withFsRetry retries transient EPERM/EBUSY/EACCES with exact backoff schedule', async () => {
  const slept: number[] = [];
  let attempts = 0;
  const result = await withFsRetry(
    async () => {
      attempts += 1;
      if (attempts === 1) throw makeErrno('EPERM');
      if (attempts === 2) throw makeErrno('EBUSY');
      if (attempts === 3) throw makeErrno('EACCES');
      return 'ok';
    },
    {
      sleep: async (ms) => {
        slept.push(ms);
      }
    }
  );
  assert.equal(result, 'ok');
  assert.equal(attempts, 4);
  assert.deepEqual(slept, [20, 50, 100]);

  assert.deepEqual([...DEFAULT_FS_RETRY_DELAYS_MS], [20, 50, 100, 200, 400]);

  const exhaustedSlept: number[] = [];
  let exhaustedAttempts = 0;
  await assert.rejects(
    withFsRetry(
      async () => {
        exhaustedAttempts += 1;
        throw makeErrno('EBUSY', 'still locked');
      },
      {
        sleep: async (ms) => {
          exhaustedSlept.push(ms);
        }
      }
    ),
    /still locked/
  );
  assert.equal(exhaustedAttempts, 6);
  assert.deepEqual(exhaustedSlept, [20, 50, 100, 200, 400]);

  // Non-retryable errors fail immediately without sleeping.
  const nonRetrySlept: number[] = [];
  await assert.rejects(
    withFsRetry(
      async () => {
        throw makeErrno('EINVAL', 'bad arg');
      },
      {
        sleep: async (ms) => {
          nonRetrySlept.push(ms);
        }
      }
    ),
    /bad arg/
  );
  assert.deepEqual(nonRetrySlept, []);
});

test('writeJsonAtomic preserves original file and leaves no temp file when rename fails persistently', async (t) => {
  const dir = makeTempDir(t);
  const target = path.join(dir, 'config.json');
  await writeJsonAtomic(target, { version: 1, value: 'original' });

  const originalRename = fs.promises.rename;
  let renameCalls = 0;
  let failAll = false;
  const renameMock = t.mock.method(fs.promises, 'rename', async (from: fs.PathLike, to: fs.PathLike) => {
    if (failAll) {
      throw makeErrno('EACCES', 'permanent lock');
    }
    if (String(to) === target) {
      renameCalls += 1;
      if (renameCalls <= 2) {
        throw makeErrno('EPERM', 'transient rename lock');
      }
    }
    return originalRename.call(fs.promises, from, to);
  });

  await writeJsonAtomic(target, { version: 1, value: 'updated' }, { delaysMs: [1, 1, 1] });
  assert.equal(renameCalls, 3);
  assert.equal(JSON.parse(await readTextRetry(target)).value, 'updated');

  // Exhausted rename failure keeps 'updated' intact and cleans up `.tmp`.
  failAll = true;
  await assert.rejects(
    writeJsonAtomic(target, { version: 1, value: 'broken' }, { delaysMs: [1, 1] }),
    /permanent lock/
  );
  renameMock.mock.restore();
  assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).value, 'updated');
  assert.deepEqual(fs.readdirSync(dir), ['config.json']);
});

test('locked ignores ENOENT tickets but refuses to skip a persistently unreadable live ticket', async (t) => {
  const dir = makeTempDir(t);
  const lockDir = path.join(dir, 'lock');
  fs.mkdirSync(lockDir);
  const peerTicket = path.join(lockDir, `${process.pid}-11111111-1111-1111-1111-111111111111.ticket`);
  fs.writeFileSync(peerTicket, '1\n');

  const originalReadFile = fs.promises.readFile;
  let mode: 'eperm' | 'enoent' = 'eperm';
  t.mock.method(
    fs.promises,
    'readFile',
    async (file: fs.PathLike | fs.promises.FileHandle, ...args: unknown[]) => {
      if (String(file) === peerTicket) {
        if (mode === 'eperm') {
          throw makeErrno('EPERM', 'cannot read live lock');
        }
        fs.rmSync(peerTicket, { force: true });
        throw makeErrno('ENOENT', 'gone');
      }
      return (originalReadFile as (...a: unknown[]) => Promise<unknown>).call(
        fs.promises,
        file,
        ...args
      );
    }
  );

  let entered = false;
  await assert.rejects(
    locked(
      lockDir,
      () => {
        entered = true;
      },
      { delaysMs: [1, 1] }
    ),
    /cannot read live lock/
  );
  assert.equal(entered, false);

  // When a live ticket vanishes mid-read (ENOENT), locking succeeds cleanly.
  mode = 'enoent';

  await locked(
    lockDir,
    () => {
      entered = true;
    },
    { delaysMs: [1, 1] }
  );
  assert.equal(entered, true);
});
