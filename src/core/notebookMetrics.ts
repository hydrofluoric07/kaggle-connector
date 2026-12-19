import { KaggleError } from './errors';
import { getLocale, t } from './i18n';

export const KERNEL_METRICS_MARKER = '__KC_METRICS__:';

export type MetricKey = 'cpu' | 'ram' | 'gpu' | 'disk' | 'sessionDuration';

export interface MetricsDisplaySelection {
  cpu: boolean;
  ram: boolean;
  gpu: boolean;
  disk: boolean;
  sessionDuration: boolean;
}

export interface StatusMonitorConfig {
  enabled: boolean;
  refreshIntervalSeconds: number;
  sidebar: MetricsDisplaySelection;
  statusBar: MetricsDisplaySelection;
}

export const REFRESH_INTERVAL_OPTIONS = [0, 5, 10, 15, 30, 60] as const;
export const DEFAULT_REFRESH_INTERVAL_SECONDS = 10;

export const DEFAULT_SIDEBAR_SELECTION: MetricsDisplaySelection = {
  cpu: true,
  ram: true,
  gpu: true,
  disk: true,
  sessionDuration: true
};

export const DEFAULT_STATUS_BAR_SELECTION: MetricsDisplaySelection = {
  cpu: true,
  ram: true,
  gpu: true,
  disk: false,
  sessionDuration: false
};

export type MetricsSourceKind = 'cgroup2' | 'cgroup1' | 'proc';

export interface CpuRawSample {
  usageUsec: number;
  monotonicNs: number;
  limitCores: number;
  source: MetricsSourceKind;
}

export interface CpuMetric {
  percent?: number;
  coresUsed?: number;
  limitCores: number;
  source: MetricsSourceKind;
}

export interface RamMetric {
  workingSetBytes: number;
  limitBytes: number;
  currentBytes?: number;
  anonBytes?: number;
  fileBytes?: number;
  inactiveFileBytes?: number;
  source: MetricsSourceKind;
}

export interface DiskMetric {
  path: string;
  usedBytes: number;
  totalBytes: number;
}

export interface GpuMetric {
  index: number;
  name: string;
  utilPercent?: number;
  memUsedMiB?: number;
  memTotalMiB?: number;
  tempC?: number;
}

export type MetricsCollectionSource = 'status-only' | 'idle-kernel' | 'helper-kernel';

export interface NotebookMetricsSnapshot {
  collectedAt: number;
  startedAt?: string;
  sessionDurationMs?: number;
  kernelsCount?: number;
  cpu?: CpuMetric;
  ram?: RamMetric;
  disk?: DiskMetric;
  gpus: GpuMetric[];
  tpuDetected?: boolean;
  source: MetricsCollectionSource;
  rawCpu?: CpuRawSample;
}

export type MetricsMonitorStatus = 'disconnected' | 'idle' | 'loading' | 'ready' | 'error';

export interface MetricsMonitorState {
  connected: boolean;
  status: MetricsMonitorStatus;
  refreshing: boolean;
  snapshot?: NotebookMetricsSnapshot;
  lastError?: string;
}

export interface KernelMetricsCodeOptions {
  includeCpu: boolean;
  includeRam: boolean;
  includeDisk: boolean;
  includeGpu: boolean;
  includeCpuSampleWindow: boolean;
}

export interface KernelMetricsExecutionOutput {
  stdout: string;
  stderr: string;
  errorName?: string;
  errorValue?: string;
}

export interface ParsedKernelMetricsPayload {
  cpu?: CpuMetric;
  rawCpu?: CpuRawSample;
  ram?: RamMetric;
  disk?: DiskMetric;
  gpus: GpuMetric[];
  tpuDetected: boolean;
}

const MIN_CPU_DELTA_NS = 50_000_000; // 50ms
const MAX_CPU_DELTA_NS = 120_000_000_000; // 120s
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

export function normalizeRefreshIntervalSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_REFRESH_INTERVAL_SECONDS;
  }
  const rounded = Math.floor(value);
  if (rounded <= 0) {
    return 0;
  }
  return Math.min(300, Math.max(3, rounded));
}

export function hasAnyMetricSelected(selection: MetricsDisplaySelection): boolean {
  return (
    selection.cpu ||
    selection.ram ||
    selection.gpu ||
    selection.disk ||
    selection.sessionDuration
  );
}

export function needsKernelSampling(
  sidebar: MetricsDisplaySelection,
  statusBar: MetricsDisplaySelection
): boolean {
  return (
    sidebar.cpu ||
    sidebar.ram ||
    sidebar.gpu ||
    sidebar.disk ||
    statusBar.cpu ||
    statusBar.ram ||
    statusBar.gpu ||
    statusBar.disk
  );
}

export function combineMetricNeeds(
  sidebar: MetricsDisplaySelection,
  statusBar: MetricsDisplaySelection
): Omit<KernelMetricsCodeOptions, 'includeCpuSampleWindow'> {
  return {
    includeCpu: sidebar.cpu || statusBar.cpu,
    includeRam: sidebar.ram || statusBar.ram,
    includeDisk: sidebar.disk || statusBar.disk,
    includeGpu: sidebar.gpu || statusBar.gpu
  };
}

/**
 * Generate a self-contained, side-effect-free Python probe executed silently
 * inside a remote Jupyter kernel to collect container cgroup v2/v1 metrics,
 * /kaggle/working disk usage, and nvidia-smi GPU telemetry.
 */
export function buildKernelMetricsCode(options: KernelMetricsCodeOptions): string {
  const pyBool = (flag: boolean) => (flag ? 'True' : 'False');
  const marker = JSON.stringify(KERNEL_METRICS_MARKER);

  return [
    'def _kc_metrics():',
    '    import json, os, shutil, subprocess, time',
    `    want_cpu = ${pyBool(options.includeCpu)}`,
    `    want_ram = ${pyBool(options.includeRam)}`,
    `    want_disk = ${pyBool(options.includeDisk)}`,
    `    want_gpu = ${pyBool(options.includeGpu)}`,
    `    sample_window = ${pyBool(options.includeCpu && options.includeCpuSampleWindow)}`,
    '    def _read_text(path):',
    '        try:',
    '            with open(path, "r", encoding="utf-8") as f:',
    '                return f.read().strip()',
    '        except Exception:',
    '            return None',
    '    def _parse_kv(text):',
    '        out = {}',
    '        if not text:',
    '            return out',
    '        for line in text.splitlines():',
    '            parts = line.split()',
    '            if len(parts) >= 2:',
    '                try:',
    '                    out[parts[0]] = int(parts[1])',
    '                except Exception:',
    '                    pass',
    '        return out',
    '    def _read_meminfo():',
    '        text = _read_text("/proc/meminfo")',
    '        info = {}',
    '        if not text:',
    '            return info',
    '        for line in text.splitlines():',
    '            parts = line.split()',
    '            if len(parts) >= 2:',
    '                key = parts[0].rstrip(":")',
    '                try:',
    '                    info[key] = int(parts[1]) * 1024',
    '                except Exception:',
    '                    pass',
    '        return info',
    '    def _read_cpu_raw():',
    '        ncpu = float(os.cpu_count() or 1)',
    '        stat2 = _read_text("/sys/fs/cgroup/cpu.stat")',
    '        if stat2 is not None:',
    '            kv = _parse_kv(stat2)',
    '            if "usage_usec" in kv:',
    '                limit = ncpu',
    '                cmax = _read_text("/sys/fs/cgroup/cpu.max")',
    '                if cmax:',
    '                    parts = cmax.split()',
    '                    if len(parts) >= 2 and parts[0] != "max":',
    '                        try:',
    '                            q = float(parts[0])',
    '                            p = float(parts[1])',
    '                            if q > 0 and p > 0:',
    '                                limit = q / p',
    '                        except Exception:',
    '                            pass',
    '                return {"usageUsec": kv["usage_usec"], "monotonicNs": time.monotonic_ns(), "limitCores": limit, "source": "cgroup2"}',
    '        acct1 = _read_text("/sys/fs/cgroup/cpuacct/cpuacct.usage")',
    '        if acct1 is not None:',
    '            try:',
    '                usage_usec = int(acct1) // 1000',
    '                limit = ncpu',
    '                q_txt = _read_text("/sys/fs/cgroup/cpu/cpu.cfs_quota_us")',
    '                p_txt = _read_text("/sys/fs/cgroup/cpu/cpu.cfs_period_us")',
    '                if q_txt and p_txt:',
    '                    q = float(q_txt)',
    '                    p = float(p_txt)',
    '                    if q > 0 and p > 0:',
    '                        limit = q / p',
    '                return {"usageUsec": usage_usec, "monotonicNs": time.monotonic_ns(), "limitCores": limit, "source": "cgroup1"}',
    '            except Exception:',
    '                pass',
    '        pstat = _read_text("/proc/stat")',
    '        if pstat:',
    '            first = pstat.splitlines()[0].split()',
    '            if len(first) >= 5 and first[0] == "cpu":',
    '                try:',
    '                    vals = [int(x) for x in first[1:]]',
    '                    idle = vals[3] + (vals[4] if len(vals) > 4 else 0)',
    '                    busy = sum(vals) - idle',
    '                    hz = float(os.sysconf("SC_CLK_TCK") or 100)',
    '                    return {"usageUsec": int(busy * 1_000_000 / hz), "monotonicNs": time.monotonic_ns(), "limitCores": ncpu, "source": "proc"}',
    '                except Exception:',
    '                    pass',
    '        return None',
    '    def _read_ram():',
    '        mi = _read_meminfo()',
    '        host_total = mi.get("MemTotal", 0)',
    '        cur2 = _read_text("/sys/fs/cgroup/memory.current")',
    '        if cur2 is not None:',
    '            try:',
    '                current = int(cur2)',
    '                max2 = _read_text("/sys/fs/cgroup/memory.max")',
    '                limit = host_total',
    '                if max2 and max2 != "max":',
    '                    parsed_max = int(max2)',
    '                    if 0 < parsed_max < (1 << 50):',
    '                        limit = parsed_max',
    '                stat2 = _parse_kv(_read_text("/sys/fs/cgroup/memory.stat"))',
    '                inactive_file = stat2.get("inactive_file", 0)',
    '                working = max(0, current - inactive_file)',
    '                res = {"workingSetBytes": working, "limitBytes": limit, "currentBytes": current, "source": "cgroup2"}',
    '                if "anon" in stat2:',
    '                    res["anonBytes"] = stat2["anon"]',
    '                if "file" in stat2:',
    '                    res["fileBytes"] = stat2["file"]',
    '                if "inactive_file" in stat2:',
    '                    res["inactiveFileBytes"] = inactive_file',
    '                return res',
    '            except Exception:',
    '                pass',
    '        cur1 = _read_text("/sys/fs/cgroup/memory/memory.usage_in_bytes")',
    '        if cur1 is not None:',
    '            try:',
    '                current = int(cur1)',
    '                max1 = _read_text("/sys/fs/cgroup/memory/memory.limit_in_bytes")',
    '                limit = host_total',
    '                if max1:',
    '                    parsed_max = int(max1)',
    '                    if 0 < parsed_max < (1 << 50):',
    '                        limit = parsed_max',
    '                stat1 = _parse_kv(_read_text("/sys/fs/cgroup/memory/memory.stat"))',
    '                inactive_file = stat1.get("total_inactive_file", stat1.get("inactive_file", 0))',
    '                working = max(0, current - inactive_file)',
    '                res = {"workingSetBytes": working, "limitBytes": limit, "currentBytes": current, "source": "cgroup1"}',
    '                if "total_rss" in stat1 or "rss" in stat1:',
    '                    res["anonBytes"] = stat1.get("total_rss", stat1.get("rss", 0))',
    '                if "total_cache" in stat1 or "cache" in stat1:',
    '                    res["fileBytes"] = stat1.get("total_cache", stat1.get("cache", 0))',
    '                res["inactiveFileBytes"] = inactive_file',
    '                return res',
    '            except Exception:',
    '                pass',
    '        if host_total > 0:',
    '            avail = mi.get("MemAvailable", mi.get("MemFree", 0) + mi.get("Buffers", 0) + mi.get("Cached", 0))',
    '            used = max(0, host_total - avail)',
    '            return {"workingSetBytes": used, "limitBytes": host_total, "currentBytes": used, "source": "proc"}',
    '        return None',
    '    def _read_disk():',
    '        target = "/kaggle/working" if os.path.isdir("/kaggle/working") else os.getcwd()',
    '        try:',
    '            du = shutil.disk_usage(target)',
    '            return {"path": target, "usedBytes": int(du.used), "totalBytes": int(du.total)}',
    '        except Exception:',
    '            return None',
    '    def _to_float(val):',
    '        try:',
    '            return float(val)',
    '        except Exception:',
    '            return None',
    '    def _read_gpus():',
    '        gpus = []',
    '        try:',
    '            proc = subprocess.run(',
    '                ["nvidia-smi", "--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu", "--format=csv,noheader,nounits"],',
    '                capture_output=True, text=True, timeout=2',
    '            )',
    '            if proc.returncode == 0 and proc.stdout:',
    '                for line in proc.stdout.splitlines():',
    '                    line = line.strip()',
    '                    if not line:',
    '                        continue',
    '                    cols = [c.strip() for c in line.split(",")]',
    '                    if len(cols) < 6:',
    '                        continue',
    '                    idx = int(cols[0]) if cols[0].isdigit() else len(gpus)',
    '                    gpus.append({',
    '                        "index": idx,',
    '                        "name": cols[1],',
    '                        "utilPercent": _to_float(cols[2]),',
    '                        "memUsedMiB": _to_float(cols[3]),',
    '                        "memTotalMiB": _to_float(cols[4]),',
    '                        "tempC": _to_float(cols[5])',
    '                    })',
    '        except Exception:',
    '            pass',
    '        tpu = bool(os.environ.get("TPU_NAME") or os.environ.get("COLAB_TPU_ADDR") or os.environ.get("PJRT_DEVICE") == "TPU")',
    '        return gpus, tpu',
    '    payload = {"ok": True}',
    '    if want_cpu:',
    '        first_cpu = _read_cpu_raw()',
    '        if sample_window and first_cpu is not None:',
    '            time.sleep(0.15)',
    '            second_cpu = _read_cpu_raw()',
    '            if second_cpu is not None:',
    '                payload["rawCpu"] = second_cpu',
    '                du = second_cpu["usageUsec"] - first_cpu["usageUsec"]',
    '                dn = second_cpu["monotonicNs"] - first_cpu["monotonicNs"]',
    '                if du >= 0 and dn > 0:',
    '                    payload["cpuWindowDelta"] = {"deltaUsec": du, "deltaNs": dn}',
    '            else:',
    '                payload["rawCpu"] = first_cpu',
    '        elif first_cpu is not None:',
    '            payload["rawCpu"] = first_cpu',
    '    if want_ram:',
    '        ram = _read_ram()',
    '        if ram is not None:',
    '            payload["ram"] = ram',
    '    if want_disk:',
    '        disk = _read_disk()',
    '        if disk is not None:',
    '            payload["disk"] = disk',
    '    if want_gpu:',
    '        gpus, tpu = _read_gpus()',
    '        payload["gpus"] = gpus',
    '        payload["tpuDetected"] = tpu',
    `    print(${marker} + json.dumps(payload, separators=(",", ":")))`,
    'try:',
    '    _kc_metrics()',
    'finally:',
    '    globals().pop("_kc_metrics", None)'
  ].join('\n');
}

export function parseKernelMetricsResult(
  result: KernelMetricsExecutionOutput,
  previousCpuSample?: CpuRawSample
): ParsedKernelMetricsPayload {
  const lines = result.stdout.split(/\r?\n/).reverse();
  const markerLine = lines.find((line) => line.startsWith(KERNEL_METRICS_MARKER));
  if (!markerLine) {
    if (result.errorName) {
      throw new KaggleError('badRequest', t('metrics.execFailed', { errorName: result.errorName }), {
        detail: result.errorValue
      });
    }
    throw new KaggleError('unknown', t('metrics.noData'), {
      detail: (result.stderr || result.stdout).slice(0, 200)
    });
  }

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(markerLine.slice(KERNEL_METRICS_MARKER.length)) as Record<string, unknown>;
  } catch {
    throw new KaggleError('unknown', t('metrics.invalidPayload'), {
      detail: markerLine.slice(0, 200)
    });
  }

  if (raw.ok !== true) {
    const detail = typeof raw.error === 'string' ? raw.error : t('metrics.collectFailedDefault');
    throw new KaggleError('unknown', t('metrics.collectFailed', { detail }), { detail });
  }

  const rawCpu = parseCpuRawSample(raw.rawCpu);
  const windowDelta = parseCpuWindowDelta(raw.cpuWindowDelta);
  const cpu = computeCpuMetric(rawCpu, previousCpuSample, windowDelta);
  const ram = parseRamMetric(raw.ram);
  const disk = parseDiskMetric(raw.disk);
  const gpus = parseGpuMetrics(raw.gpus);
  const tpuDetected = raw.tpuDetected === true;

  return {
    cpu,
    rawCpu,
    ram,
    disk,
    gpus,
    tpuDetected
  };
}

function toFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function toMetricsSourceKind(value: unknown): MetricsSourceKind {
  if (value === 'cgroup2' || value === 'cgroup1' || value === 'proc') {
    return value;
  }
  return 'proc';
}

function parseCpuRawSample(value: unknown): CpuRawSample | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  const usageUsec = toFiniteNumber(rec.usageUsec);
  const monotonicNs = toFiniteNumber(rec.monotonicNs);
  const limitCores = toFiniteNumber(rec.limitCores);
  if (
    usageUsec === undefined ||
    monotonicNs === undefined ||
    limitCores === undefined ||
    limitCores <= 0
  ) {
    return undefined;
  }
  return {
    usageUsec,
    monotonicNs,
    limitCores,
    source: toMetricsSourceKind(rec.source)
  };
}

function parseCpuWindowDelta(
  value: unknown
): { deltaUsec: number; deltaNs: number } | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  const deltaUsec = toFiniteNumber(rec.deltaUsec);
  const deltaNs = toFiniteNumber(rec.deltaNs);
  if (deltaUsec === undefined || deltaNs === undefined || deltaUsec < 0 || deltaNs <= 0) {
    return undefined;
  }
  return { deltaUsec, deltaNs };
}

function computeCpuMetric(
  current: CpuRawSample | undefined,
  previous: CpuRawSample | undefined,
  windowDelta: { deltaUsec: number; deltaNs: number } | undefined
): CpuMetric | undefined {
  if (!current) {
    return undefined;
  }

  let deltaUsec: number | undefined;
  let deltaNs: number | undefined;

  if (previous && previous.source === current.source) {
    const dNs = current.monotonicNs - previous.monotonicNs;
    const dUsec = current.usageUsec - previous.usageUsec;
    if (dNs >= MIN_CPU_DELTA_NS && dNs <= MAX_CPU_DELTA_NS && dUsec >= 0) {
      deltaUsec = dUsec;
      deltaNs = dNs;
    }
  }

  if ((deltaUsec === undefined || deltaNs === undefined) && windowDelta) {
    deltaUsec = windowDelta.deltaUsec;
    deltaNs = windowDelta.deltaNs;
  }

  if (deltaUsec === undefined || deltaNs === undefined || deltaNs <= 0) {
    return {
      limitCores: current.limitCores,
      source: current.source
    };
  }

  const coresUsed = (deltaUsec / 1e6) / (deltaNs / 1e9);
  const rawPercent = (coresUsed / current.limitCores) * 100;
  const percent = Math.min(100, Math.max(0, rawPercent));
  return {
    percent,
    coresUsed: Math.max(0, coresUsed),
    limitCores: current.limitCores,
    source: current.source
  };
}

function parseRamMetric(value: unknown): RamMetric | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  const workingSetBytes = toFiniteNumber(rec.workingSetBytes);
  const limitBytes = toFiniteNumber(rec.limitBytes);
  if (workingSetBytes === undefined || limitBytes === undefined || limitBytes <= 0) {
    return undefined;
  }
  return {
    workingSetBytes: Math.max(0, workingSetBytes),
    limitBytes,
    currentBytes: toFiniteNumber(rec.currentBytes),
    anonBytes: toFiniteNumber(rec.anonBytes),
    fileBytes: toFiniteNumber(rec.fileBytes),
    inactiveFileBytes: toFiniteNumber(rec.inactiveFileBytes),
    source: toMetricsSourceKind(rec.source)
  };
}

function parseDiskMetric(value: unknown): DiskMetric | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  const usedBytes = toFiniteNumber(rec.usedBytes);
  const totalBytes = toFiniteNumber(rec.totalBytes);
  if (usedBytes === undefined || totalBytes === undefined || totalBytes <= 0) {
    return undefined;
  }
  return {
    path: typeof rec.path === 'string' && rec.path ? rec.path : '/kaggle/working',
    usedBytes: Math.max(0, usedBytes),
    totalBytes
  };
}

function parseGpuMetrics(value: unknown): GpuMetric[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const result: GpuMetric[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!name) {
      continue;
    }
    const index = toFiniteNumber(rec.index) ?? result.length;
    result.push({
      index: Math.max(0, Math.floor(index)),
      name,
      utilPercent: toFiniteNumber(rec.utilPercent),
      memUsedMiB: toFiniteNumber(rec.memUsedMiB),
      memTotalMiB: toFiniteNumber(rec.memTotalMiB),
      tempC: toFiniteNumber(rec.tempC)
    });
  }
  return result;
}

export function formatBytesGiB(bytes: number, compact = false): string {
  const safe = Math.max(0, bytes);
  const gib = safe / GIB;
  if (gib >= 100) {
    return `${Math.round(gib)}${compact ? 'G' : ' GiB'}`;
  }
  if (gib >= 10) {
    const rounded = Number(gib.toFixed(1));
    return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}${compact ? 'G' : ' GiB'}`;
  }
  if (gib >= 0.1 || compact) {
    return `${gib.toFixed(1)}${compact ? 'G' : ' GiB'}`;
  }
  const mib = safe / MIB;
  if (mib >= 1) {
    return `${mib.toFixed(1)} MiB`;
  }
  return `${Math.round(safe / 1024)} KiB`;
}

export function formatGiBNumber(bytes: number): string {
  const gib = Math.max(0, bytes) / GIB;
  if (gib >= 100) {
    return `${Math.round(gib)}`;
  }
  const fixed = gib.toFixed(1);
  return fixed.endsWith('.0') && gib >= 10 ? fixed.slice(0, -2) : fixed;
}

export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  }
  if (minutes > 0) {
    return `${minutes}m`;
  }
  return '<1m';
}

export function formatPercent(value: number): string {
  if (!Number.isFinite(value)) {
    return '—';
  }
  if (value >= 10) {
    return `${Math.round(value)}%`;
  }
  return `${value.toFixed(1)}%`;
}

export function formatRefreshIntervalLabel(seconds: number): string {
  const normalized = normalizeRefreshIntervalSeconds(seconds);
  if (normalized === 0) {
    return t('metrics.refresh.manual');
  }
  return t('metrics.refresh.everySeconds', { seconds: normalized });
}

export function formatClockTime(epochMs: number): string {
  const date = new Date(epochMs);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/**
 * Format compact text for the dedicated VS Code status bar item.
 * Only checked metrics are included; returns undefined when nothing should be shown.
 */
export function formatStatusBarText(
  state: MetricsMonitorState,
  selection: MetricsDisplaySelection
): string | undefined {
  if (!state.connected || !hasAnyMetricSelected(selection)) {
    return undefined;
  }

  const snapshot = state.snapshot;
  if (!snapshot) {
    if (state.status === 'error') {
      return t('metrics.statusBar.error');
    }
    if (state.status === 'idle' && !state.refreshing) return '$(refresh) ' + t('metrics.refresh.manual');
    return t('metrics.statusBar.loading');
  }

  const parts: string[] = [];

  if (selection.cpu) {
    if (snapshot.cpu?.percent !== undefined) {
      parts.push(`CPU ${formatPercent(snapshot.cpu.percent)}`);
    } else if (snapshot.cpu) {
      parts.push('CPU —');
    }
  }

  if (selection.ram && snapshot.ram) {
    parts.push(
      `RAM ${formatGiBNumber(snapshot.ram.workingSetBytes)}/${formatGiBNumber(snapshot.ram.limitBytes)}G`
    );
  }

  if (selection.gpu) {
    if (snapshot.gpus.length > 0) {
      const multi = snapshot.gpus.length > 1;
      for (const gpu of snapshot.gpus) {
        const label = multi ? `GPU${gpu.index}` : 'GPU';
        const util = gpu.utilPercent !== undefined ? `${Math.round(gpu.utilPercent)}%` : '—';
        const mem =
          gpu.memUsedMiB !== undefined && gpu.memTotalMiB !== undefined && gpu.memTotalMiB > 0
            ? ` ${formatGiBNumber(gpu.memUsedMiB * MIB)}/${formatGiBNumber(gpu.memTotalMiB * MIB)}G`
            : '';
        parts.push(`${label} ${util}${mem}`);
      }
    } else if (snapshot.tpuDetected) {
      parts.push('TPU');
    }
    // Pure CPU session: omit GPU segment completely.
  }

  if (selection.disk && snapshot.disk) {
    parts.push(
      t('metrics.statusBar.disk', {
        used: formatGiBNumber(snapshot.disk.usedBytes),
        total: formatGiBNumber(snapshot.disk.totalBytes)
      })
    );
  }

  if (selection.sessionDuration && snapshot.sessionDurationMs !== undefined) {
    parts.push(formatDuration(snapshot.sessionDurationMs));
  }

  if (parts.length === 0) {
    return undefined;
  }

  return `$(pulse) ${parts.join(' · ')}`;
}

/**
 * Format rich Markdown tooltip lines for the dedicated status bar item.
 */
export function formatStatusBarTooltipLines(
  state: MetricsMonitorState,
  config: StatusMonitorConfig
): string[] {
  const lines: string[] = [t('metrics.tooltip.title')];
  const snapshot = state.snapshot;

  if (!snapshot) {
    if (state.lastError) {
      lines.push(t('metrics.tooltip.lastError', { error: state.lastError }));
    } else {
      lines.push(t(state.status === 'idle' ? 'wv.metrics.manualHint' : 'metrics.tooltip.collecting'));
    }
    lines.push(
      '',
      t('metrics.tooltip.refreshHint', {
        interval: formatRefreshIntervalLabel(config.refreshIntervalSeconds)
      })
    );
    return lines;
  }

  if (snapshot.cpu) {
    const pct = snapshot.cpu.percent !== undefined ? formatPercent(snapshot.cpu.percent) : '—';
    const cores =
      snapshot.cpu.coresUsed !== undefined
        ? t('metrics.tooltip.cpuCores', {
            used: snapshot.cpu.coresUsed.toFixed(2),
            limit: formatCoreCount(snapshot.cpu.limitCores)
          })
        : t('metrics.tooltip.cpuQuota', { limit: formatCoreCount(snapshot.cpu.limitCores) });
    lines.push(t('metrics.tooltip.cpuLine', { pct, cores }));
  }

  if (snapshot.ram) {
    const pct = Math.min(100, (snapshot.ram.workingSetBytes / snapshot.ram.limitBytes) * 100);
    const extras: string[] = [];
    if (snapshot.ram.anonBytes !== undefined) {
      extras.push(t('metrics.tooltip.ramAnon', { value: formatBytesGiB(snapshot.ram.anonBytes) }));
    }
    if (snapshot.ram.fileBytes !== undefined) {
      extras.push(t('metrics.tooltip.ramCache', { value: formatBytesGiB(snapshot.ram.fileBytes) }));
    }
    const extraText =
      extras.length > 0
        ? getLocale() === 'zh-CN'
          ? `（${extras.join('，')}）`
          : ` (${extras.join(', ')})`
        : '';
    lines.push(
      t('metrics.tooltip.ramLine', {
        used: formatBytesGiB(snapshot.ram.workingSetBytes),
        limit: formatBytesGiB(snapshot.ram.limitBytes),
        pct: Math.round(pct),
        extra: extraText
      })
    );
  }

  if (snapshot.gpus.length > 0) {
    for (const gpu of snapshot.gpus) {
      const util = gpu.utilPercent !== undefined ? `${Math.round(gpu.utilPercent)}%` : '—';
      const vram =
        gpu.memUsedMiB !== undefined && gpu.memTotalMiB !== undefined && gpu.memTotalMiB > 0
          ? `${formatBytesGiB(gpu.memUsedMiB * MIB)} / ${formatBytesGiB(gpu.memTotalMiB * MIB)}`
          : '—';
      const temp = gpu.tempC !== undefined ? ` · ${Math.round(gpu.tempC)}°C` : '';
      lines.push(
        t('metrics.tooltip.gpuLine', {
          index: gpu.index,
          name: gpu.name,
          util,
          vram,
          temp
        })
      );
    }
  } else if (snapshot.tpuDetected) {
    lines.push(t('metrics.tooltip.tpuLine'));
  }

  if (snapshot.disk) {
    const pct = Math.min(100, (snapshot.disk.usedBytes / snapshot.disk.totalBytes) * 100);
    lines.push(
      t('metrics.tooltip.diskLine', {
        path: snapshot.disk.path,
        used: formatBytesGiB(snapshot.disk.usedBytes),
        total: formatBytesGiB(snapshot.disk.totalBytes),
        pct: Math.round(pct)
      })
    );
  }

  if (snapshot.sessionDurationMs !== undefined) {
    const kernelText =
      snapshot.kernelsCount !== undefined
        ? t('metrics.tooltip.activeKernels', { count: snapshot.kernelsCount })
        : '';
    lines.push(
      t('metrics.tooltip.durationLine', {
        duration: formatDuration(snapshot.sessionDurationMs),
        kernels: kernelText
      })
    );
  }

  if (state.lastError) {
    lines.push('', t('metrics.tooltip.warnError', { error: state.lastError }));
  }

  lines.push(
    '',
    t('metrics.tooltip.footer', {
      time: formatClockTime(snapshot.collectedAt),
      interval: formatRefreshIntervalLabel(config.refreshIntervalSeconds)
    })
  );
  return lines;
}

function formatCoreCount(cores: number): string {
  return Number.isInteger(cores) ? String(cores) : cores.toFixed(1);
}
