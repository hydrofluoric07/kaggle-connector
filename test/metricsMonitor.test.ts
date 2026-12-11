import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { KernelSummary, ServerStatusInfo } from '../src/client';
import { ConnectionState } from '../src/core/connectionState';
import { KaggleError } from '../src/core/errors';
import {
  KERNEL_METRICS_MARKER,
  type StatusMonitorConfig
} from '../src/core/notebookMetrics';
import {
  NotebookMetricsManager,
  type MetricsClient,
  type MetricsKernelChannel
} from '../src/metricsMonitor';
import type { KernelExecuteResult } from '../src/ws';

interface FakeTimerEntry {
  id: number;
  fn: () => void;
  ms: number;
  cleared: boolean;
}

function createFakeTimers() {
  let nextId = 1;
  const timers: FakeTimerEntry[] = [];
  const setTimer = (fn: () => void, ms: number) => {
    const entry: FakeTimerEntry = { id: nextId++, fn, ms, cleared: false };
    timers.push(entry);
    return entry as unknown as NodeJS.Timeout;
  };
  const clearTimer = (handle: NodeJS.Timeout) => {
    const entry = handle as unknown as FakeTimerEntry;
    entry.cleared = true;
  };
  const active = () => timers.filter((t) => !t.cleared);
  const fireNext = (predicate?: (t: FakeTimerEntry) => boolean) => {
    const target = active().find((t) => (predicate ? predicate(t) : true));
    if (!target) {
      return false;
    }
    target.cleared = true;
    target.fn();
    return true;
  };
  return { setTimer, clearTimer, active, fireNext };
}

function makeMetricsStdout(usageUsec: number, monotonicNs: number, includeWindow = false): string {
  const payload: Record<string, unknown> = {
    ok: true,
    rawCpu: { usageUsec, monotonicNs, limitCores: 4, source: 'cgroup2' },
    ram: { workingSetBytes: 2 * 1024 ** 3, limitBytes: 30 * 1024 ** 3, source: 'cgroup2' },
    disk: { path: '/kaggle/working', usedBytes: 1 * 1024 ** 3, totalBytes: 19.5 * 1024 ** 3 },
    gpus: [],
    tpuDetected: false
  };
  if (includeWindow) {
    payload.cpuWindowDelta = { deltaUsec: 60_000, deltaNs: 150_000_000 };
  }
  return `${KERNEL_METRICS_MARKER}${JSON.stringify(payload)}\n`;
}

function createMockClient(overrides: Partial<{
  status: ServerStatusInfo;
  statusError: Error;
  kernels: KernelSummary[];
  idleExec: (kernelId: string, code: string) => Promise<KernelExecuteResult>;
  channelExec: (code: string, callIndex: number) => Promise<KernelExecuteResult>;
}> = {}) {
  const counts = {
    statusCalls: 0,
    listKernelsCalls: 0,
    createKernelCalls: 0,
    deleteKernelCalls: [] as string[],
    openChannelCalls: 0,
    channelExecCalls: 0,
    idleExecCalls: 0,
    channelClosed: 0
  };
  let sampleStep = 0;

  const client: MetricsClient = {
    async getServerStatus(): Promise<ServerStatusInfo> {
      counts.statusCalls += 1;
      if (overrides.statusError) {
        throw overrides.statusError;
      }
      return (
        overrides.status ?? {
          started: '2026-12-01T08:00:00.000Z',
          kernels: 2
        }
      );
    },
    getClockOffsetMs: () => 0,
    async listKernels(): Promise<KernelSummary[]> {
      counts.listKernelsCalls += 1;
      return overrides.kernels ?? [];
    },
    async createPythonKernel(): Promise<string> {
      counts.createKernelCalls += 1;
      return `metrics-k-${counts.createKernelCalls}`;
    },
    async deleteKernel(id: string): Promise<void> {
      counts.deleteKernelCalls.push(id);
    },
    async openKernelChannel(): Promise<MetricsKernelChannel> {
      counts.openChannelCalls += 1;
      let open = true;
      return {
        get isOpen() {
          return open;
        },
        async execute(code: string): Promise<KernelExecuteResult> {
          counts.channelExecCalls += 1;
          sampleStep += 1;
          if (overrides.channelExec) {
            return overrides.channelExec(code, sampleStep);
          }
          return {
            stdout: makeMetricsStdout(
              sampleStep * 4_000_000,
              sampleStep * 10_000_000_000,
              code.includes('sample_window = True')
            ),
            stderr: ''
          };
        },
        close() {
          if (open) {
            open = false;
            counts.channelClosed += 1;
          }
        }
      };
    },
    async executeInKernel(kernelId: string, code: string): Promise<KernelExecuteResult> {
      counts.idleExecCalls += 1;
      sampleStep += 1;
      if (overrides.idleExec) {
        return overrides.idleExec(kernelId, code);
      }
      return {
        stdout: makeMetricsStdout(
          sampleStep * 4_000_000,
          sampleStep * 10_000_000_000,
          code.includes('sample_window = True')
        ),
        stderr: ''
      };
    }
  };

  return { client, counts };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test('status-only fast path skips kernel creation when only sessionDuration is selected', async () => {
  const conn = new ConnectionState();
  conn.syncUrl('https://example.test/proxy');
  conn.markConnected(conn.captureTicket());

  const { client, counts } = createMockClient();
  const timers = createFakeTimers();
  const config: StatusMonitorConfig = {
    refreshIntervalSeconds: 10,
    sidebar: { cpu: false, ram: false, gpu: false, disk: false, sessionDuration: true },
    statusBar: { cpu: false, ram: false, gpu: false, disk: false, sessionDuration: false }
  };

  const manager = new NotebookMetricsManager({
    clientFactory: () => client,
    loadUrl: async () => 'https://example.test/proxy',
    getConfig: () => config,
    getProbeTimeoutMs: () => 5000,
    state: conn,
    log: () => undefined,
    now: () => Date.parse('2026-12-01T11:04:00.000Z'),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer
  });

  manager.setSidebarVisible(true);
  await flushMicrotasks();

  const snapshot = manager.getState().snapshot;
  assert.ok(snapshot);
  assert.equal(snapshot.source, 'status-only');
  assert.equal(snapshot.sessionDurationMs, (3 * 60 + 4) * 60 * 1000);
  assert.equal(counts.statusCalls, 1);
  assert.equal(counts.createKernelCalls, 0);
  assert.equal(counts.openChannelCalls, 0);
  assert.equal(counts.idleExecCalls, 0);

  await manager.dispose();
});

test('auto-polling reuses a single helper kernel and persistent WS across polls, then cleans up after blur grace period', async () => {
  const conn = new ConnectionState();
  conn.syncUrl('https://example.test/proxy');
  conn.markConnected(conn.captureTicket());

  const { client, counts } = createMockClient();
  const timers = createFakeTimers();
  let nowMs = Date.parse('2026-12-01T10:00:00.000Z');
  const config: StatusMonitorConfig = {
    refreshIntervalSeconds: 10,
    sidebar: { cpu: true, ram: true, gpu: false, disk: false, sessionDuration: false },
    statusBar: { cpu: true, ram: true, gpu: false, disk: false, sessionDuration: false }
  };

  const manager = new NotebookMetricsManager({
    clientFactory: () => client,
    loadUrl: async () => 'https://example.test/proxy',
    getConfig: () => config,
    getProbeTimeoutMs: () => 5000,
    state: conn,
    log: () => undefined,
    now: () => nowMs,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    helperPauseGraceMs: 45_000
  });

  manager.sync();
  await flushMicrotasks();
  assert.equal(counts.createKernelCalls, 1);
  assert.equal(counts.openChannelCalls, 1);
  assert.equal(counts.channelExecCalls, 1);

  // Fire scheduled 10s poll -> must reuse existing kernel & channel
  nowMs += 10_000;
  assert.equal(timers.fireNext((t) => t.ms === 10_000), true);
  await flushMicrotasks();
  assert.equal(counts.createKernelCalls, 1);
  assert.equal(counts.openChannelCalls, 1);
  assert.equal(counts.channelExecCalls, 2);
  assert.equal(manager.getState().snapshot?.cpu?.percent, 10);

  // Window blurs -> stops polling and schedules helper grace cleanup (45s)
  manager.setWindowFocused(false);
  assert.equal(timers.active().some((t) => t.ms === 10_000), false);
  assert.equal(timers.active().some((t) => t.ms === 45_000), true);
  assert.equal(counts.deleteKernelCalls.length, 0);

  // Grace period expires -> deletes owned helper kernel
  assert.equal(timers.fireNext((t) => t.ms === 45_000), true);
  await flushMicrotasks();
  assert.deepEqual(counts.deleteKernelCalls, ['metrics-k-1']);
  assert.equal(counts.channelClosed, 1);

  await manager.dispose();
});

test('manual mode reuses idle Python kernel first and falls back to helper kernel when main kernel is busy', async () => {
  const conn = new ConnectionState();
  conn.syncUrl('https://example.test/proxy');
  conn.markConnected(conn.captureTicket());

  const kernels: KernelSummary[] = [{ id: 'main-py', name: 'python3', executionState: 'idle' }];
  const { client, counts } = createMockClient({ kernels });
  const timers = createFakeTimers();
  const config: StatusMonitorConfig = {
    refreshIntervalSeconds: 0,
    sidebar: { cpu: true, ram: true, gpu: false, disk: false, sessionDuration: false },
    statusBar: { cpu: false, ram: false, gpu: false, disk: false, sessionDuration: false }
  };

  const manager = new NotebookMetricsManager({
    clientFactory: () => client,
    loadUrl: async () => 'https://example.test/proxy',
    getConfig: () => config,
    getProbeTimeoutMs: () => 5000,
    state: conn,
    log: () => undefined,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    manualHelperGraceMs: 30_000
  });

  // First manual refresh reuses idle kernel (0 helper kernels spawned)
  const ok1 = await manager.refreshNow();
  assert.equal(ok1, true);
  assert.equal(manager.getState().snapshot?.source, 'idle-kernel');
  assert.equal(counts.idleExecCalls, 1);
  assert.equal(counts.createKernelCalls, 0);

  // Now main kernel becomes busy -> falls back to helper kernel
  kernels[0] = { id: 'main-py', name: 'python3', executionState: 'busy' };
  const ok2 = await manager.refreshNow();
  assert.equal(ok2, true);
  assert.equal(manager.getState().snapshot?.source, 'helper-kernel');
  assert.equal(counts.createKernelCalls, 1);
  assert.equal(timers.active().some((t) => t.ms === 30_000), true);

  // Dispose immediately cleans up helper kernel
  await manager.dispose();
  assert.deepEqual(counts.deleteKernelCalls, ['metrics-k-1']);
});

test('session expiration error marks ConnectionState disconnected and tears down helper kernel', async () => {
  const conn = new ConnectionState();
  conn.syncUrl('https://example.test/proxy');
  conn.markConnected(conn.captureTicket());

  const { client, counts } = createMockClient({
    statusError: new KaggleError('auth', '会话已过期', { status: 401 })
  });
  const config: StatusMonitorConfig = {
    refreshIntervalSeconds: 0,
    sidebar: { cpu: false, ram: false, gpu: false, disk: false, sessionDuration: true },
    statusBar: { cpu: false, ram: false, gpu: false, disk: false, sessionDuration: false }
  };

  const manager = new NotebookMetricsManager({
    clientFactory: () => client,
    loadUrl: async () => 'https://example.test/proxy',
    getConfig: () => config,
    getProbeTimeoutMs: () => 5000,
    state: conn,
    log: () => undefined
  });

  const ok = await manager.refreshNow();
  assert.equal(ok, false);
  assert.equal(conn.connected, false);
  assert.equal(manager.getState().status, 'disconnected');
  assert.equal(counts.statusCalls, 1);

  await manager.dispose();
});

test('collectSnapshotForAi fetches full metrics even when sidebar checkboxes are disabled and caches briefly', async () => {
  const conn = new ConnectionState();
  conn.syncUrl('https://example.test/proxy');
  conn.markConnected(conn.captureTicket());

  const { client, counts } = createMockClient();
  const timers = createFakeTimers();
  let fakeNow = 1_700_000_000_000;
  const config: StatusMonitorConfig = {
    refreshIntervalSeconds: 0,
    sidebar: { cpu: false, ram: false, gpu: false, disk: false, sessionDuration: false },
    statusBar: { cpu: false, ram: false, gpu: false, disk: false, sessionDuration: false }
  };

  const manager = new NotebookMetricsManager({
    clientFactory: () => client,
    loadUrl: async () => 'https://example.test/proxy',
    getConfig: () => config,
    getProbeTimeoutMs: () => 5000,
    state: conn,
    log: () => undefined,
    now: () => fakeNow,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer
  });

  const snap1 = await manager.collectSnapshotForAi();
  assert.ok(snap1);
  assert.ok(snap1.cpu);
  assert.ok(snap1.ram);
  assert.ok(snap1.disk);
  assert.equal(counts.channelExecCalls, 1);

  // Within 15s cache window, non-refresh call reuses cached snapshot.
  fakeNow += 5_000;
  const snap2 = await manager.collectSnapshotForAi();
  assert.equal(snap2?.collectedAt, snap1.collectedAt);
  assert.equal(counts.channelExecCalls, 1);

  // refresh: true forces fresh sampling.
  fakeNow += 1_000;
  const snap3 = await manager.collectSnapshotForAi({ refresh: true });
  assert.ok(snap3);
  assert.equal(counts.channelExecCalls, 2);

  await manager.dispose();
});
