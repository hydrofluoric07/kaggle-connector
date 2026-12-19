import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  JupyterClient,
  KeepAliveEndpoint,
  KeepAliveOptions,
  KeepAliveResult
} from '../src/client';
import { ConnectionState } from '../src/core/connectionState';
import { KaggleError } from '../src/core/errors';
import {
  evaluateKeepAliveActivity,
  KeepAliveManager,
  parseJupyterSessions,
  selectPrimaryKeepAliveSession,
  type KeepAliveStatusSnapshot
} from '../src/keepAlive';

interface MockClientOptions {
  alive?: boolean;
  likelyExpired?: boolean;
  error?: KaggleError;
  lastActivity?: string;
  kernelLastActivity?: string;
  previousKernelLastActivity?: string;
  kernelSessionPath?: string;
  activityRefreshed?: boolean;
  endpoint?: KeepAliveEndpoint;
}

function createMockClient(options: MockClientOptions = {}): {
  client: JupyterClient;
  calls: Array<{ deadlineMs: number; options?: KeepAliveOptions }>;
} {
  const calls: Array<{ deadlineMs: number; options?: KeepAliveOptions }> = [];
  const client = {
    keepAlive: async (
      deadlineMs: number,
      keepAliveOptions?: KeepAliveOptions
    ): Promise<KeepAliveResult> => {
      calls.push({ deadlineMs, options: keepAliveOptions });
      return {
        alive: options.alive ?? true,
        likelyExpired: options.likelyExpired ?? false,
        error: options.error,
        lastActivity: options.lastActivity,
        kernelLastActivity: options.kernelLastActivity,
        previousKernelLastActivity: options.previousKernelLastActivity,
        kernelSessionPath: options.kernelSessionPath,
        activityRefreshed: options.activityRefreshed,
        endpoint: options.endpoint
      };
    }
  } as unknown as JupyterClient;
  return { client, calls };
}

test('KeepAliveManager starts timer when connected and enabled', () => {
  const state = new ConnectionState();
  state.syncUrl('https://host/proxy');
  const ticket = state.beginProbe('https://host/proxy');
  if (ticket) state.completeProbe(ticket, true);

  const logs: string[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];

  const manager = new KeepAliveManager({
    clientFactory: () => createMockClient().client,
    loadUrl: async () => 'https://host/proxy',
    isEnabled: () => true,
    getIntervalMs: () => 600000,
    getDeadlineMs: () => 5000,
    state,
    log: (msg) => logs.push(msg),
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length as unknown as NodeJS.Timeout;
    },
    clearTimer: () => {}
  });

  manager.sync();
  assert.equal(manager.isScheduled(), true);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 600000);

  manager.dispose();
  assert.equal(manager.isScheduled(), false);
});

test('KeepAliveManager does not schedule timer when disabled or disconnected', () => {
  const state = new ConnectionState();
  const logs: string[] = [];

  let enabled = true;
  const manager = new KeepAliveManager({
    clientFactory: () => createMockClient().client,
    loadUrl: async () => 'https://host/proxy',
    isEnabled: () => enabled,
    getIntervalMs: () => 600000,
    getDeadlineMs: () => 5000,
    state,
    log: (msg) => logs.push(msg)
  });

  // Disconnected
  manager.sync();
  assert.equal(manager.isScheduled(), false);

  // Connected but disabled
  state.syncUrl('https://host/proxy');
  const ticket = state.beginProbe('https://host/proxy');
  if (ticket) state.completeProbe(ticket, true);
  enabled = false;

  manager.sync();
  assert.equal(manager.isScheduled(), false);

  // Enable
  enabled = true;
  manager.sync();
  assert.equal(manager.isScheduled(), true);

  // Disable clears timer
  enabled = false;
  manager.sync();
  assert.equal(manager.isScheduled(), false);

  manager.dispose();
});

test('triggerNow pings successfully and logs activity refresh', async (t) => {
  const state = new ConnectionState();
  state.syncUrl('https://host/proxy');
  const ticket = state.beginProbe('https://host/proxy');
  if (ticket) state.completeProbe(ticket, true);

  const { client, calls } = createMockClient({ alive: true });
  const logs: string[] = [];
  let currentTime = 1700000000000;

  const manager = new KeepAliveManager({
    clientFactory: () => client,
    loadUrl: async () => 'https://host/proxy',
    isEnabled: () => true,
    getIntervalMs: () => 600000,
    getDeadlineMs: () => 5000,
    state,
    log: (msg) => logs.push(msg),
    now: () => currentTime
  });
  t.after(() => manager.dispose());

  const ok = await manager.triggerNow();
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].deadlineMs, 5000);
  assert.equal(manager.getLastPingAt(), 1700000000000);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /\[Keep-Alive\] Kaggle session activity refreshed/);

  manager.dispose();
});

test('triggerNow handles session expiration by marking disconnected', async (t) => {
  const state = new ConnectionState();
  state.syncUrl('https://host/proxy');
  const ticket = state.beginProbe('https://host/proxy');
  if (ticket) state.completeProbe(ticket, true);
  assert.equal(state.connected, true);

  const { client } = createMockClient({
    alive: false,
    likelyExpired: true,
    error: new KaggleError('auth', 'Session expired')
  });
  const logs: string[] = [];

  const manager = new KeepAliveManager({
    clientFactory: () => client,
    loadUrl: async () => 'https://host/proxy',
    isEnabled: () => true,
    getIntervalMs: () => 600000,
    getDeadlineMs: () => 5000,
    state,
    log: (msg) => logs.push(msg)
  });
  t.after(() => manager.dispose());

  const ok = await manager.triggerNow();
  assert.equal(ok, false);
  assert.equal(state.connected, false);
  assert.equal(manager.isScheduled(), false);
  assert.match(logs[0], /\[Keep-Alive\] Kaggle session expired/);

  manager.dispose();
});

test('triggerNow handles transient network error without disconnecting', async (t) => {
  const state = new ConnectionState();
  state.syncUrl('https://host/proxy');
  const ticket = state.beginProbe('https://host/proxy');
  if (ticket) state.completeProbe(ticket, true);
  assert.equal(state.connected, true);

  const { client } = createMockClient({
    alive: false,
    likelyExpired: false,
    error: new KaggleError('network', 'ECONNRESET')
  });
  const logs: string[] = [];

  const manager = new KeepAliveManager({
    clientFactory: () => client,
    loadUrl: async () => 'https://host/proxy',
    isEnabled: () => true,
    getIntervalMs: () => 600000,
    getDeadlineMs: () => 5000,
    state,
    log: (msg) => logs.push(msg)
  });
  t.after(() => manager.dispose());

  const ok = await manager.triggerNow();
  assert.equal(ok, false);
  assert.equal(state.connected, true);
  assert.match(logs[0], /\[Keep-Alive\] Keep-alive request failed/);

  manager.dispose();
});

test('scheduled timer tick triggers keep-alive ping', async () => {
  const state = new ConnectionState();
  state.syncUrl('https://host/proxy');
  const ticket = state.beginProbe('https://host/proxy');
  if (ticket) state.completeProbe(ticket, true);

  const { client, calls } = createMockClient({ alive: true });
  const logs: string[] = [];
  let scheduledFn: (() => void) | undefined;

  const manager = new KeepAliveManager({
    clientFactory: () => client,
    loadUrl: async () => 'https://host/proxy',
    isEnabled: () => true,
    getIntervalMs: () => 600000,
    getDeadlineMs: () => 5000,
    state,
    log: (msg) => logs.push(msg),
    setTimer: (fn) => {
      scheduledFn = fn;
      return 1 as unknown as NodeJS.Timeout;
    },
    clearTimer: () => {
      scheduledFn = undefined;
    }
  });

  manager.sync();
  assert.ok(scheduledFn);

  // Trigger timer callback
  scheduledFn();
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(calls.length, 1);
  assert.match(logs[0], /\[Keep-Alive\] Kaggle session activity refreshed/);

  manager.dispose();
});

test('evaluateKeepAliveActivity checks timestamp advancement and recent clock window', () => {
  const serverNowMs = Date.parse('2026-11-25T03:10:00.000Z');
  assert.equal(evaluateKeepAliveActivity({ serverNowMs }), undefined);
  assert.equal(evaluateKeepAliveActivity({ lastActivity: 'not-a-date', serverNowMs }), undefined);
  assert.equal(
    evaluateKeepAliveActivity({
      lastActivity: '2026-11-25T03:09:45.000Z',
      serverNowMs
    }),
    true
  );
  assert.equal(
    evaluateKeepAliveActivity({
      lastActivity: '2026-11-25T03:00:00.000Z',
      serverNowMs
    }),
    false
  );
  assert.equal(
    evaluateKeepAliveActivity({
      lastActivity: '2026-11-25T03:05:00.000Z',
      previousLastActivity: '2026-11-25T03:00:00.000Z',
      serverNowMs
    }),
    true
  );
  assert.equal(
    evaluateKeepAliveActivity({
      lastActivity: '2026-11-25T03:00:00.000Z',
      previousLastActivity: '2026-11-25T03:00:00.000Z',
      serverNowMs
    }),
    false
  );
});

test('KeepAliveManager reschedules immediately when interval changes', () => {
  const state = new ConnectionState();
  state.syncUrl('https://host/proxy');
  const ticket = state.beginProbe('https://host/proxy');
  if (ticket) state.completeProbe(ticket, true);

  let intervalMs = 600_000;
  let clearedCount = 0;
  const scheduled: number[] = [];
  const snapshots: KeepAliveStatusSnapshot[] = [];
  const nowMs = 1_700_000_000_000;

  const manager = new KeepAliveManager({
    clientFactory: () => createMockClient().client,
    loadUrl: async () => 'https://host/proxy',
    isEnabled: () => true,
    getIntervalMs: () => intervalMs,
    getDeadlineMs: () => 5000,
    state,
    log: () => {},
    onDidChange: (status) => snapshots.push(status),
    now: () => nowMs,
    setTimer: (_fn, ms) => {
      scheduled.push(ms);
      return scheduled.length as unknown as NodeJS.Timeout;
    },
    clearTimer: () => {
      clearedCount += 1;
    }
  });

  manager.sync();
  assert.deepEqual(scheduled, [600_000]);
  assert.equal(manager.getStatus().nextPingAt, nowMs + 600_000);

  // Calling sync with same interval does not reset timer.
  manager.sync();
  assert.deepEqual(scheduled, [600_000]);
  assert.equal(clearedCount, 0);

  // Changing interval immediately reschedules.
  intervalMs = 120_000;
  manager.sync();
  assert.deepEqual(scheduled, [600_000, 120_000]);
  assert.equal(clearedCount, 1);
  assert.equal(manager.getStatus().nextPingAt, nowMs + 120_000);
  assert.ok(snapshots.length >= 2);

  manager.dispose();
});

test('KeepAliveManager reports refreshed and activity-stale status snapshots', async () => {
  const state = new ConnectionState();
  state.syncUrl('https://host/proxy');
  const ticket = state.beginProbe('https://host/proxy');
  if (ticket) state.completeProbe(ticket, true);

  const logs: string[] = [];
  const snapshots: KeepAliveStatusSnapshot[] = [];
  let nextResult: MockClientOptions = {
    alive: true,
    lastActivity: '2026-11-25T03:10:00.000Z',
    activityRefreshed: true,
    endpoint: 'kernels'
  };
  const seenPrev: Array<string | undefined> = [];

  const manager = new KeepAliveManager({
    clientFactory: () =>
      ({
        keepAlive: async (_deadlineMs: number, options?: KeepAliveOptions): Promise<KeepAliveResult> => {
          seenPrev.push(options?.previousLastActivity);
          return {
            alive: nextResult.alive ?? true,
            likelyExpired: nextResult.likelyExpired ?? false,
            lastActivity: nextResult.lastActivity,
            activityRefreshed: nextResult.activityRefreshed,
            endpoint: nextResult.endpoint
          };
        }
      }) as unknown as JupyterClient,
    loadUrl: async () => 'https://host/proxy',
    isEnabled: () => true,
    getIntervalMs: () => 600_000,
    getDeadlineMs: () => 5000,
    state,
    log: (msg) => logs.push(msg),
    onDidChange: (status) => snapshots.push(status),
    setTimer: () => 1 as unknown as NodeJS.Timeout,
    clearTimer: () => {}
  });

  await manager.triggerNow();
  assert.equal(manager.getStatus().outcome, 'refreshed');
  assert.equal(manager.getStatus().lastActivity, '2026-11-25T03:10:00.000Z');
  assert.equal(seenPrev[0], undefined);

  nextResult = {
    alive: true,
    lastActivity: '2026-11-25T03:10:00.000Z',
    activityRefreshed: false,
    endpoint: 'contents'
  };
  await manager.triggerNow();
  assert.equal(manager.getStatus().outcome, 'activity-stale');
  assert.equal(seenPrev[1], '2026-11-25T03:10:00.000Z');
  assert.match(logs[1], /last_activity did not advance/);
  assert.ok(snapshots.some((s) => s.outcome === 'running'));
  assert.ok(snapshots.some((s) => s.outcome === 'refreshed'));
  assert.ok(snapshots.some((s) => s.outcome === 'activity-stale'));

  manager.dispose();
});

test('parseJupyterSessions and selectPrimaryKeepAliveSession locate __notebook_source__.ipynb python kernel', () => {
  const sessions = parseJupyterSessions([
    {
      id: 's1',
      path: 'run_pipeline.ipynb',
      name: 'run_pipeline.ipynb',
      kernel: { id: 'k-run', name: 'python3', execution_state: 'idle' }
    },
    {
      id: 's2',
      path: 'work/__notebook_source__.ipynb',
      name: '__notebook_source__.ipynb',
      kernel: {
        id: 'k-main',
        name: 'python3',
        execution_state: 'idle',
        last_activity: '2026-11-30T06:41:00.000Z'
      }
    },
    {
      id: 's3',
      path: '__notebook_source__.ipynb',
      name: '__notebook_source__.ipynb',
      kernel: { id: 'k-r', name: 'ir', execution_state: 'idle' }
    }
  ]);

  assert.equal(sessions.length, 3);
  const selected = selectPrimaryKeepAliveSession(sessions);
  assert.equal(selected?.kernelId, 'k-main');
  assert.equal(selected?.lastActivity, '2026-11-30T06:41:00.000Z');

  // Non-python __notebook_source__.ipynb is ignored.
  assert.equal(selectPrimaryKeepAliveSession([sessions[2]!]), undefined);
  assert.equal(selectPrimaryKeepAliveSession([sessions[0]!]), undefined);
});

test('KeepAliveManager logs primary kernel transition and kernel-busy skip', async () => {
  const state = new ConnectionState();
  state.syncUrl('https://host/proxy');
  const ticket = state.beginProbe('https://host/proxy');
  if (ticket) state.completeProbe(ticket, true);

  const logs: string[] = [];
  let response: MockClientOptions = {
    alive: true,
    endpoint: 'kernel',
    kernelSessionPath: '__notebook_source__.ipynb',
    previousKernelLastActivity: '2026-11-30T06:41:00.000Z',
    kernelLastActivity: '2026-11-30T07:50:17.000Z',
    lastActivity: '2026-11-30T07:50:17.000Z',
    activityRefreshed: true
  };

  const manager = new KeepAliveManager({
    clientFactory: () => createMockClient(response).client,
    loadUrl: async () => 'https://host/proxy',
    isEnabled: () => true,
    getIntervalMs: () => 600_000,
    getDeadlineMs: () => 5000,
    state,
    log: (msg) => logs.push(msg),
    setTimer: () => 1 as unknown as NodeJS.Timeout,
    clearTimer: () => {}
  });

  await manager.triggerNow();
  assert.equal(manager.getStatus().outcome, 'refreshed');
  assert.equal(manager.getStatus().endpoint, 'kernel');
  assert.equal(manager.getStatus().kernelLastActivity, '2026-11-30T07:50:17.000Z');
  assert.match(logs[0], /reused __notebook_source__\.ipynb/);
  assert.match(logs[0], /06:41:00\.000Z -> 2026-11-30T07:50:17\.000Z/);

  response = {
    alive: true,
    endpoint: 'kernel-busy',
    kernelSessionPath: '__notebook_source__.ipynb',
    activityRefreshed: true
  };
  await manager.triggerNow();
  assert.equal(manager.getStatus().outcome, 'refreshed');
  assert.equal(manager.getStatus().endpoint, 'kernel-busy');
  assert.match(logs[1], /is busy, skipped heartbeat/);

  manager.dispose();
});
