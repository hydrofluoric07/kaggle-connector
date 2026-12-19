import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RemoteUploadQueue } from '../src/remoteSave';

function text(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function recordingQueue(
  uploads: string[],
  options: { debounceMs: number; maxDelayMs: number; debounce?: boolean }
): RemoteUploadQueue {
  return new RemoteUploadQueue({
    upload: async (key, content) => {
      uploads.push(`${key}:${Buffer.from(content).toString('utf8')}`);
    },
    shouldDebounce: () => options.debounce !== false,
    getDebounceMs: () => options.debounceMs,
    getMaxDelayMs: () => options.maxDelayMs
  });
}

test('immediate mode uploads every write', async () => {
  const uploads: string[] = [];
  const queue = recordingQueue(uploads, {
    debounceMs: 1000,
    maxDelayMs: 60000,
    debounce: false
  });
  await queue.write('a', text('one'));
  await queue.write('a', text('two'));
  assert.deepEqual(uploads, ['a:one', 'a:two']);
  queue.dispose();
});

test('debounce coalesces rapid writes and uploads the latest content', async () => {
  const uploads: string[] = [];
  const queue = recordingQueue(uploads, { debounceMs: 30, maxDelayMs: 1000 });
  const first = queue.write('a', text('one'));
  await new Promise((resolve) => setTimeout(resolve, 10));
  const second = queue.write('a', text('two'));
  await Promise.all([first, second]);
  assert.deepEqual(uploads, ['a:two']);
  queue.dispose();
});

test('max delay forces an upload while writes keep resetting the debounce', async () => {
  const uploads: string[] = [];
  let resolveFirstUpload: (() => void) | undefined;
  const firstUpload = new Promise<void>((resolve) => {
    resolveFirstUpload = resolve;
  });
  const queue = new RemoteUploadQueue({
    upload: async (key, content) => {
      uploads.push(`${key}:${Buffer.from(content).toString('utf8')}`);
      resolveFirstUpload?.();
      resolveFirstUpload = undefined;
    },
    shouldDebounce: () => true,
    getDebounceMs: () => 1000,
    getMaxDelayMs: () => 40
  });

  const writes: Array<Promise<void>> = [];
  const started = Date.now();
  const interval = setInterval(() => {
    writes.push(queue.write('a', text('tick')));
  }, 5);

  await Promise.race([
    firstUpload,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('max delay did not fire')), 500)
    )
  ]);
  clearInterval(interval);
  assert.ok(Date.now() - started < 300, 'max delay upload fired too late');
  assert.ok(uploads.length >= 1);

  queue.dispose();
  await Promise.allSettled(writes);
});

test('upload failures reject all coalesced writes', async () => {
  let calls = 0;
  const queue = new RemoteUploadQueue({
    upload: async () => {
      calls += 1;
      throw new Error('boom');
    },
    shouldDebounce: () => true,
    getDebounceMs: () => 10,
    getMaxDelayMs: () => 1000
  });
  const first = queue.write('a', text('one'));
  const second = queue.write('a', text('two'));
  const results = await Promise.allSettled([first, second]);
  assert.deepEqual(
    results.map((result) => result.status),
    ['rejected', 'rejected']
  );
  assert.equal(calls, 1);
  queue.dispose();
});

test('different files upload independently', async () => {
  const uploads: string[] = [];
  const queue = recordingQueue(uploads, { debounceMs: 10, maxDelayMs: 1000 });
  await Promise.all([queue.write('a', text('one')), queue.write('b', text('two'))]);
  assert.deepEqual(uploads.sort(), ['a:one', 'b:two']);
  queue.dispose();
});

test('writeNow flushes pending content immediately and resolves all waiters', async () => {
  const uploads: string[] = [];
  const queue = recordingQueue(uploads, { debounceMs: 1000, maxDelayMs: 60000 });
  const first = queue.write('a', text('one'));
  const second = queue.writeNow('a', text('two'));
  await Promise.all([first, second]);
  assert.deepEqual(uploads, ['a:two']);
  queue.dispose();
});

test('flushAll uploads every pending file', async () => {
  const uploads: string[] = [];
  const queue = recordingQueue(uploads, { debounceMs: 1000, maxDelayMs: 60000 });
  const first = queue.write('a', text('one'));
  const second = queue.write('b', text('two'));
  await queue.flushAll();
  await Promise.all([first, second]);
  assert.deepEqual(uploads.sort(), ['a:one', 'b:two']);
  queue.dispose();
});

test('onDidChangePending fires only on real pending-set transitions', async () => {
  const events: string[][] = [];
  let releaseUpload: (() => void) | undefined;
  let notifyStarted: (() => void) | undefined;
  let shouldFail = false;

  const nextUploadStarted = () =>
    new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });

  const queue = new RemoteUploadQueue({
    upload: async () => {
      const gate = new Promise<void>((resolve) => {
        releaseUpload = resolve;
      });
      notifyStarted?.();
      notifyStarted = undefined;
      await gate;
      if (shouldFail) {
        throw new Error('upload failed');
      }
    },
    shouldDebounce: () => true,
    getDebounceMs: () => 1000,
    getMaxDelayMs: () => 60000,
    onDidChangePending: () => {
      events.push(queue.pendingKeys().sort());
    }
  });

  // Coalesced writes for the same key fire once (false -> true).
  const p1 = queue.write('a', text('one'));
  const p2 = queue.write('a', text('two'));
  assert.deepEqual(events, [['a']]);

  // flush() moves key from pending -> chains without changing pendingKeys().
  const started1 = nextUploadStarted();
  const flushed = queue.flush('a');
  assert.deepEqual(events, [['a']]);
  await started1;

  const releaseNext = () => {
    const fn = releaseUpload;
    releaseUpload = undefined;
    fn?.();
  };

  // Completing upload flips true -> false once.
  releaseNext();
  await Promise.all([p1, p2, flushed]);
  assert.deepEqual(events, [['a'], []]);

  // Failed upload also flips true -> false.
  shouldFail = true;
  const started2 = nextUploadStarted();
  const p3 = queue.writeNow('b', text('three'));
  assert.deepEqual(events, [['a'], [], ['b']]);
  await started2;
  releaseNext();
  await assert.rejects(p3, /upload failed/);
  assert.deepEqual(events, [['a'], [], ['b'], []]);

  // dispose() notifies when standalone queued entries are dropped.
  const p4 = queue.write('c', text('four'));
  assert.deepEqual(events, [['a'], [], ['b'], [], ['c']]);
  queue.dispose();
  await assert.rejects(p4, /disposed/i);
  assert.deepEqual(events, [['a'], [], ['b'], [], ['c'], []]);
});
