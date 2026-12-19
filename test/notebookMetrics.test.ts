import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import {
  buildKernelMetricsCode,
  combineMetricNeeds,
  formatBytesGiB,
  formatDuration,
  formatStatusBarText,
  formatStatusBarTooltipLines,
  hasAnyMetricSelected,
  KERNEL_METRICS_MARKER,
  needsKernelSampling,
  normalizeRefreshIntervalSeconds,
  parseKernelMetricsResult,
  type CpuRawSample,
  type MetricsDisplaySelection,
  type MetricsMonitorState,
  type StatusMonitorConfig
} from '../src/core/notebookMetrics';

const ALL_SELECTED: MetricsDisplaySelection = {
  cpu: true,
  ram: true,
  gpu: true,
  disk: true,
  sessionDuration: true
};

const NONE_SELECTED: MetricsDisplaySelection = {
  cpu: false,
  ram: false,
  gpu: false,
  disk: false,
  sessionDuration: false
};

test('normalizeRefreshIntervalSeconds handles manual, clamped, and invalid values', () => {
  assert.equal(normalizeRefreshIntervalSeconds(0), 0);
  assert.equal(normalizeRefreshIntervalSeconds(-5), 0);
  assert.equal(normalizeRefreshIntervalSeconds(1), 3);
  assert.equal(normalizeRefreshIntervalSeconds(10), 10);
  assert.equal(normalizeRefreshIntervalSeconds(999), 300);
  assert.equal(normalizeRefreshIntervalSeconds(Number.NaN), 10);
  assert.equal(normalizeRefreshIntervalSeconds('15'), 10);
});

test('needsKernelSampling returns false when only sessionDuration is selected', () => {
  const durationOnly: MetricsDisplaySelection = {
    ...NONE_SELECTED,
    sessionDuration: true
  };
  assert.equal(hasAnyMetricSelected(NONE_SELECTED), false);
  assert.equal(hasAnyMetricSelected(durationOnly), true);
  assert.equal(needsKernelSampling(durationOnly, durationOnly), false);
  assert.equal(needsKernelSampling(durationOnly, { ...NONE_SELECTED, ram: true }), true);
  assert.deepEqual(
    combineMetricNeeds({ ...NONE_SELECTED, cpu: true }, { ...NONE_SELECTED, gpu: true }),
    { includeCpu: true, includeRam: false, includeDisk: false, includeGpu: true }
  );
});

test('buildKernelMetricsCode wraps cleanly without polluting globals and toggles sections', () => {
  const code = buildKernelMetricsCode({
    includeCpu: true,
    includeRam: true,
    includeDisk: false,
    includeGpu: false,
    includeCpuSampleWindow: true
  });
  assert.match(code, /def _kc_metrics\(\):/);
  assert.match(code, /globals\(\)\.pop\("_kc_metrics", None\)/);
  assert.match(code, /want_cpu = True/);
  assert.match(code, /want_ram = True/);
  assert.match(code, /want_disk = False/);
  assert.match(code, /want_gpu = False/);
  assert.match(code, /sample_window = True/);
});

test('parseKernelMetricsResult computes differential CPU from previous monotonic sample', () => {
  const prev: CpuRawSample = {
    usageUsec: 10_000_000,
    monotonicNs: 100_000_000_000,
    limitCores: 4,
    source: 'cgroup2'
  };
  // +10s wall time, +5s CPU usage across 4 vCPUs => 0.5 cores => 12.5%
  const payload = {
    ok: true,
    rawCpu: {
      usageUsec: 15_000_000,
      monotonicNs: 110_000_000_000,
      limitCores: 4,
      source: 'cgroup2'
    },
    ram: {
      workingSetBytes: 1.5 * 1024 ** 3,
      limitBytes: 30 * 1024 ** 3,
      currentBytes: 3.3 * 1024 ** 3,
      anonBytes: 1.0 * 1024 ** 3,
      fileBytes: 2.0 * 1024 ** 3,
      inactiveFileBytes: 1.8 * 1024 ** 3,
      source: 'cgroup2'
    },
    disk: {
      path: '/kaggle/working',
      usedBytes: 2 * 1024 ** 3,
      totalBytes: 19.5 * 1024 ** 3
    },
    gpus: [
      {
        index: 0,
        name: 'Tesla T4',
        utilPercent: 45,
        memUsedMiB: 2048,
        memTotalMiB: 15360,
        tempC: 52
      },
      {
        index: 1,
        name: 'Tesla T4',
        utilPercent: null,
        memUsedMiB: 1024,
        memTotalMiB: 15360,
        tempC: null
      }
    ],
    tpuDetected: false
  };

  const parsed = parseKernelMetricsResult(
    { stdout: `noise\n${KERNEL_METRICS_MARKER}${JSON.stringify(payload)}\n`, stderr: '' },
    prev
  );

  assert.ok(parsed.cpu);
  assert.equal(Number(parsed.cpu.percent?.toFixed(2)), 12.5);
  assert.equal(Number(parsed.cpu.coresUsed?.toFixed(2)), 0.5);
  assert.equal(parsed.cpu.limitCores, 4);
  assert.ok(parsed.ram);
  assert.equal(parsed.ram.workingSetBytes, 1.5 * 1024 ** 3);
  assert.equal(parsed.ram.limitBytes, 30 * 1024 ** 3);
  assert.ok(parsed.disk);
  assert.equal(parsed.disk.path, '/kaggle/working');
  assert.equal(parsed.gpus.length, 2);
  assert.equal(parsed.gpus[0]?.utilPercent, 45);
  assert.equal(parsed.gpus[1]?.utilPercent, undefined);
  assert.equal(parsed.gpus[1]?.tempC, undefined);
});

test('parseKernelMetricsResult uses first-frame cpuWindowDelta when no previous sample exists', () => {
  const payload = {
    ok: true,
    rawCpu: {
      usageUsec: 5_000_000,
      monotonicNs: 50_000_000_000,
      limitCores: 4,
      source: 'cgroup2'
    },
    // 150ms window with 300ms CPU time => 2.0 cores / 4 => 50%
    cpuWindowDelta: {
      deltaUsec: 300_000,
      deltaNs: 150_000_000
    },
    gpus: []
  };

  const parsed = parseKernelMetricsResult({
    stdout: `${KERNEL_METRICS_MARKER}${JSON.stringify(payload)}\n`,
    stderr: ''
  });

  assert.ok(parsed.cpu);
  assert.equal(Number(parsed.cpu.percent?.toFixed(1)), 50.0);
  assert.equal(Number(parsed.cpu.coresUsed?.toFixed(1)), 2.0);
});

test('formatStatusBarText strictly respects checked fields and omits GPU on pure CPU session', () => {
  const state: MetricsMonitorState = {
    connected: true,
    status: 'ready',
    refreshing: false,
    snapshot: {
      collectedAt: Date.parse('2026-12-01T10:00:00Z'),
      startedAt: '2026-12-01T06:56:00Z',
      sessionDurationMs: (3 * 60 + 4) * 60 * 1000,
      kernelsCount: 2,
      cpu: { percent: 12.4, coresUsed: 0.5, limitCores: 4, source: 'cgroup2' },
      ram: {
        workingSetBytes: 1.4 * 1024 ** 3,
        limitBytes: 30 * 1024 ** 3,
        anonBytes: 0.9 * 1024 ** 3,
        fileBytes: 1.8 * 1024 ** 3,
        source: 'cgroup2'
      },
      disk: {
        path: '/kaggle/working',
        usedBytes: 2.1 * 1024 ** 3,
        totalBytes: 19.5 * 1024 ** 3
      },
      gpus: [],
      source: 'helper-kernel'
    }
  };

  // Disconnected or all unchecked -> hidden (undefined)
  assert.equal(formatStatusBarText({ ...state, connected: false }, ALL_SELECTED), undefined);
  assert.equal(formatStatusBarText(state, NONE_SELECTED), undefined);

  // Only CPU + RAM + GPU checked on pure CPU session -> GPU omitted
  const textDefault = formatStatusBarText(state, {
    cpu: true,
    ram: true,
    gpu: true,
    disk: false,
    sessionDuration: false
  });
  assert.equal(textDefault, '$(pulse) CPU 12% · RAM 1.4/30G');

  // Only disk + sessionDuration checked
  const textDiskDuration = formatStatusBarText(state, {
    cpu: false,
    ram: false,
    gpu: false,
    disk: true,
    sessionDuration: true
  });
  assert.equal(textDiskDuration, '$(pulse) Disk 2.1/19.5G · 3h 04m');

  // Only GPU checked on pure CPU session -> status bar hidden (undefined)
  assert.equal(formatStatusBarText(state, { ...NONE_SELECTED, gpu: true }), undefined);

  // With multi-GPU attached -> each GPU displayed independently
  const multiGpuState: MetricsMonitorState = {
    ...state,
    snapshot: {
      ...state.snapshot!,
      gpus: [
        { index: 0, name: 'Tesla T4', utilPercent: 40, memUsedMiB: 2048, memTotalMiB: 15360, tempC: 50 },
        { index: 1, name: 'Tesla T4', utilPercent: 60, memUsedMiB: 4096, memTotalMiB: 15360, tempC: 55 }
      ]
    }
  };
  const gpuText = formatStatusBarText(multiGpuState, {
    ...NONE_SELECTED,
    gpu: true
  });
  assert.equal(gpuText, '$(pulse) GPU0 40% 2.0/15G · GPU1 60% 4.0/15G');

  // Pure CPU tooltip includes RAM breakdown and omits GPU details completely
  const cfg: StatusMonitorConfig = {
    enabled: true,
    refreshIntervalSeconds: 10,
    sidebar: ALL_SELECTED,
    statusBar: { cpu: true, ram: true, gpu: true, disk: false, sessionDuration: false }
  };
  const tooltip = formatStatusBarTooltipLines(state, cfg).join('\n');
  assert.match(tooltip, /Working Set|Anon/);
  assert.doesNotMatch(tooltip, /GPU/);
  assert.match(tooltip, /Every 10s/);

  // Multi-GPU tooltip lists each GPU independently
  const multiGpuTooltip = formatStatusBarTooltipLines(multiGpuState, cfg).join('\n');
  assert.match(multiGpuTooltip, /\*\*GPU 0\*\* \(Tesla T4\): Util 40%/);
  assert.match(multiGpuTooltip, /\*\*GPU 1\*\* \(Tesla T4\): Util 60%/);
});

test('formatBytesGiB and formatDuration format boundary values cleanly', () => {
  assert.equal(formatBytesGiB(21.4 * 1024 ** 2), '21.4 MiB');
  assert.equal(formatBytesGiB(1.4 * 1024 ** 3), '1.4 GiB');
  assert.equal(formatBytesGiB(30 * 1024 ** 3), '30 GiB');
  assert.equal(formatDuration(30_000), '<1m');
  assert.equal(formatDuration(15 * 60_000), '15m');
  assert.equal(formatDuration((3 * 60 + 4) * 60_000), '3h 04m');
});

test('generated Python probe executes cleanly under python3 and parses valid metrics', () => {
  const code = buildKernelMetricsCode({
    includeCpu: true,
    includeRam: true,
    includeDisk: true,
    includeGpu: true,
    includeCpuSampleWindow: true
  });
  let stdout: string;
  try {
    // The remote runtime is Linux. Supply cgroup fixtures on non-Linux development hosts.
    const host = process.platform === 'linux' ? '' : [
      'import io, time',
      'def open(path, *args, **kwargs):',
      '    return io.StringIO({',
      '        "/sys/fs/cgroup/cpu.stat": "usage_usec " + str(time.monotonic_ns() // 1000),',
      '        "/sys/fs/cgroup/cpu.max": "200000 100000",',
      '        "/sys/fs/cgroup/memory.current": "1024",',
      '        "/sys/fs/cgroup/memory.max": "4096",',
      '    }[path])',
      ''
    ].join('\n');
    stdout = execFileSync('python3', ['-c', host + code], { encoding: 'utf8', timeout: 10000 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return;
    }
    throw error;
  }
  const parsed = parseKernelMetricsResult({ stdout, stderr: '' });
  assert.ok(parsed.cpu);
  assert.ok(parsed.cpu.limitCores > 0);
  assert.equal(typeof parsed.cpu.percent, 'number');
  assert.ok(parsed.ram);
  assert.ok(parsed.ram.limitBytes > 0);
  assert.ok(parsed.disk);
  assert.ok(parsed.disk.totalBytes > 0);
  assert.ok(Array.isArray(parsed.gpus));
});
