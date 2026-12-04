import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';

type Listener = (event: unknown) => void;

class FakeClassList {
  private readonly tokens = new Set<string>();

  syncFromString(value: string): void {
    this.tokens.clear();
    for (const part of value.split(/\s+/)) {
      if (part) {
        this.tokens.add(part);
      }
    }
  }

  toString(): string {
    return Array.from(this.tokens).join(' ');
  }

  add(...names: string[]): void {
    for (const name of names) {
      if (name) {
        this.tokens.add(name);
      }
    }
  }

  remove(...names: string[]): void {
    for (const name of names) {
      this.tokens.delete(name);
    }
  }

  toggle(name: string, force?: boolean): boolean {
    const next = force === undefined ? !this.tokens.has(name) : Boolean(force);
    if (next) {
      this.tokens.add(name);
    } else {
      this.tokens.delete(name);
    }
    return next;
  }

  contains(name: string): boolean {
    return this.tokens.has(name);
  }
}

class FakeElement {
  readonly tagName: string;
  id = '';
  title = '';
  value = '';
  checked = false;
  disabled = false;
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  options: FakeElement[] = [];
  childNodes: FakeElement[] = [];
  clientHeight = 300;
  scrollHeight = 300;
  scrollTop = 0;
  offsetHeight = 24;
  readonly classList = new FakeClassList();
  private readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, Listener[]>();
  private text = '';

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get className(): string {
    return this.classList.toString();
  }

  set className(value: string) {
    this.classList.syncFromString(String(value));
  }

  get textContent(): string {
    if (this.childNodes.length === 0) {
      return this.text;
    }
    return this.childNodes.map((child) => child.textContent).join('');
  }

  set textContent(value: string) {
    this.childNodes = [];
    this.text = String(value);
  }

  appendChild(child: FakeElement): FakeElement {
    this.childNodes.push(child);
    if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
      this.options.push(child);
    }
    return child;
  }

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatchEvent(type: string, event: unknown = {}): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(event);
    }
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  getBoundingClientRect(): {
    top: number;
    bottom: number;
    left: number;
    right: number;
    width: number;
    height: number;
  } {
    return { top: 0, bottom: 20, left: 0, right: 20, width: 20, height: 20 };
  }

  focus(): void {
    // no-op
  }

  contains(target: unknown): boolean {
    if (target === this) {
      return true;
    }
    return this.childNodes.some((child) => child.contains(target));
  }
}

interface MetricRowSnapshot {
  label: string;
  value: string;
  muted: boolean;
  hasBar: boolean;
  barWidth?: string;
  title: string;
}

function createWebviewHarness() {
  const byId = new Map<string, FakeElement>();
  const register = (id: string, tag = 'div'): FakeElement => {
    const el = new FakeElement(tag);
    el.id = id;
    byId.set(id, el);
    return el;
  };

  [
    ['app', 'div'],
    ['settingsPane', 'section'],
    ['paneSash', 'div'],
    ['workspacePane', 'section'],
    ['workspaceToggle', 'button'],
    ['workspaceBodyWrap', 'div'],
    ['workspaceNewFile', 'button'],
    ['workspaceNewFolder', 'button'],
    ['workspaceRefresh', 'button'],
    ['url', 'input'],
    ['remoteDir', 'input'],
    ['pathMode', 'select'],
    ['workspaceLocation', 'select'],
    ['keepAlive', 'select'],
    ['keepAliveInterval', 'input'],
    ['save', 'button'],
    ['metricsCard', 'section'],
    ['metricsDot', 'span'],
    ['metricsInterval', 'select'],
    ['metricsRefresh', 'button'],
    ['metricsBody', 'div'],
    ['settingsDrawer', 'aside'],
    ['settingsDrawerBackdrop', 'div'],
    ['drawerClose', 'button'],
    ['drawerBody', 'div'],
    ['settingsBody', 'div'],
    ['settingsScrollbar', 'div'],
    ['settingsScrollbarThumb', 'div'],
    ['helpPopover', 'div']
  ].forEach(([id, tag]) => register(id, tag));

  const settingsScrollArea = new FakeElement('div');
  const checkboxes: FakeElement[] = [];
  for (const region of ['sidebar', 'statusBar']) {
    for (const key of ['cpu', 'ram', 'gpu', 'disk', 'sessionDuration']) {
      const box = new FakeElement('input');
      box.dataset.metricsRegion = region;
      box.dataset.metricsKey = key;
      checkboxes.push(box);
    }
  }

  const windowListeners = new Map<string, Listener[]>();
  const postedMessages: unknown[] = [];
  let savedState: unknown = {};

  const documentStub = {
    body: new FakeElement('body'),
    getElementById(id: string) {
      return byId.get(id) ?? null;
    },
    querySelector(selector: string) {
      if (selector === '.settings-scroll') {
        return settingsScrollArea;
      }
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector === 'input[data-metrics-region][data-metrics-key]') {
        return checkboxes;
      }
      if (selector.includes('.settings-pane button')) {
        return [byId.get('save')!];
      }
      return [];
    },
    createElement(tag: string) {
      return new FakeElement(tag);
    },
    addEventListener() {
      // no-op
    }
  };

  const windowStub: Record<string, unknown> = {
    innerHeight: 600,
    innerWidth: 320,
    addEventListener(type: string, fn: Listener) {
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    requestAnimationFrame(fn: () => void) {
      fn();
    }
  };

  const context = vm.createContext({
    window: windowStub,
    document: documentStub,
    acquireVsCodeApi: () => ({
      postMessage: (msg: unknown) => postedMessages.push(msg),
      getState: () => savedState,
      setState: (next: unknown) => {
        savedState = next;
      }
    }),
    setTimeout,
    clearTimeout
  });

  const scriptPath = path.resolve(__dirname, '../media/webview.js');
  const scriptSource = fs.readFileSync(scriptPath, 'utf8');
  vm.runInContext(scriptSource, context, { filename: scriptPath });

  const dispatchMessage = (data: unknown) => {
    for (const fn of windowListeners.get('message') ?? []) {
      fn({ data });
    }
  };

  const getRows = (): MetricRowSnapshot[] => {
    const body = byId.get('metricsBody')!;
    const grid = body.childNodes.find((node) => node.classList.contains('metrics-grid'));
    if (!grid) {
      return [];
    }
    return grid.childNodes.map((row) => {
      const head = row.childNodes[0];
      const label = head?.childNodes[0]?.textContent ?? '';
      const value = head?.childNodes[1]?.textContent ?? '';
      const track = row.childNodes.find((node) => node.classList.contains('metric-bar-track'));
      const fill = track?.childNodes[0];
      return {
        label,
        value,
        muted: row.classList.contains('is-muted'),
        hasBar: Boolean(track),
        barWidth: fill?.style.width,
        title: row.title
      };
    });
  };

  const getFooter = (): { text: string; hasError: boolean } | undefined => {
    const body = byId.get('metricsBody')!;
    const footer = body.childNodes.find((node) => node.classList.contains('metrics-footer'));
    if (!footer) {
      return undefined;
    }
    return {
      text: footer.textContent,
      hasError: footer.classList.contains('has-error')
    };
  };

  return {
    metricsCard: byId.get('metricsCard')!,
    metricsDot: byId.get('metricsDot')!,
    metricsRefresh: byId.get('metricsRefresh')!,
    checkboxes,
    postedMessages,
    dispatchMessage,
    getRows,
    getFooter
  };
}

test('webview CSS styles disconnected metrics dot in red', () => {
  const cssPath = path.resolve(__dirname, '../media/webview.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.match(
    css,
    /\.metrics-dot\.is-disconnected\s*\{[^}]*background:\s*var\(--vscode-testing-iconFailed,\s*var\(--vscode-errorForeground,\s*#f14c4c\)\)/
  );
});

test('webview CSS aligns metrics setting sublabels and stretches checkbox group full width', () => {
  const cssPath = path.resolve(__dirname, '../media/webview.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  const sublabelRule = css.match(/\.metrics-setting-sublabel\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(sublabelRule, /font-size:\s*var\(--vscode-font-size\)/);
  assert.match(sublabelRule, /font-weight:\s*600/);
  assert.match(sublabelRule, /color:\s*var\(--vscode-foreground\)/);

  const checkGroupRule = css.match(/\.metrics-check-group\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(checkGroupRule, /width:\s*100%/);
  assert.match(checkGroupRule, /justify-content:\s*space-between/);
});

test('disconnected state renders all checked metrics with "-" and red status dot', () => {
  const harness = createWebviewHarness();

  assert.equal(harness.metricsCard.classList.contains('hidden'), false);
  assert.equal(harness.metricsDot.classList.contains('is-disconnected'), true);
  assert.equal(harness.metricsDot.classList.contains('is-connected'), false);
  assert.equal(harness.metricsRefresh.disabled, true);

  const rows = harness.getRows();
  assert.deepEqual(
    rows.map((r) => ({ label: r.label, value: r.value, hasBar: r.hasBar, barWidth: r.barWidth })),
    [
      { label: 'CPU', value: '-', hasBar: true, barWidth: '0.0%' },
      { label: 'RAM', value: '-', hasBar: true, barWidth: '0.0%' },
      { label: 'GPU', value: '-', hasBar: true, barWidth: '0.0%' },
      { label: '磁盘', value: '-', hasBar: true, barWidth: '0.0%' },
      { label: '时长', value: '-', hasBar: false, barWidth: undefined }
    ]
  );
  assert.equal(rows.every((r) => r.muted), true);
  assert.deepEqual(harness.getFooter(), {
    text: '未连接到 Kaggle 会话',
    hasError: false
  });
});

test('connected pure CPU session still displays checked GPU row with "-"', () => {
  const harness = createWebviewHarness();

  harness.dispatchMessage({
    type: 'metricsState',
    metrics: {
      connected: true,
      status: 'ready',
      refreshing: false,
      snapshot: {
        collectedAt: Date.parse('2026-12-01T13:32:06Z'),
        startedAt: '2026-12-01T08:28:06Z',
        sessionDurationMs: (5 * 60 + 4) * 60 * 1000,
        cpu: { percent: 0.1, coresUsed: 0.004, limitCores: 4, source: 'cgroup2' },
        ram: {
          workingSetBytes: 1.4 * 1024 ** 3,
          limitBytes: 30 * 1024 ** 3,
          source: 'cgroup2'
        },
        disk: {
          path: '/kaggle/working',
          usedBytes: 21 * 1024 ** 2,
          totalBytes: 19.5 * 1024 ** 3
        },
        gpus: [],
        tpuDetected: false,
        source: 'helper-kernel'
      }
    }
  });

  assert.equal(harness.metricsDot.classList.contains('is-connected'), true);
  assert.equal(harness.metricsRefresh.disabled, false);

  const rows = harness.getRows();
  assert.deepEqual(
    rows.map((r) => ({ label: r.label, value: r.value, muted: r.muted, hasBar: r.hasBar })),
    [
      { label: 'CPU', value: '0.1%', muted: false, hasBar: true },
      { label: 'RAM', value: '1.4/30G', muted: false, hasBar: true },
      { label: 'GPU', value: '-', muted: true, hasBar: true },
      { label: '磁盘', value: '21M/19.5G', muted: false, hasBar: true },
      { label: '时长', value: '5h 04m', muted: false, hasBar: false }
    ]
  );
  assert.equal(rows[2]?.barWidth, '0.0%');
  assert.match(harness.getFooter()?.text ?? '', /^更新于 \d{2}:\d{2}:\d{2}$/);
});

test('connected multi-GPU session renders each GPU row with real values', () => {
  const harness = createWebviewHarness();

  harness.dispatchMessage({
    type: 'metricsConfig',
    config: {
      refreshIntervalSeconds: 10,
      sidebar: { cpu: false, ram: false, gpu: true, disk: false, sessionDuration: false },
      statusBar: { cpu: true, ram: true, gpu: true, disk: false, sessionDuration: false }
    }
  });

  harness.dispatchMessage({
    type: 'metricsState',
    metrics: {
      connected: true,
      status: 'ready',
      refreshing: false,
      snapshot: {
        collectedAt: Date.parse('2026-12-01T13:32:06Z'),
        gpus: [
          {
            index: 0,
            name: 'Tesla T4',
            utilPercent: 42,
            memUsedMiB: 2048,
            memTotalMiB: 15360,
            tempC: 55
          },
          {
            index: 1,
            name: 'Tesla T4',
            utilPercent: undefined,
            memUsedMiB: 1024,
            memTotalMiB: 15360
          }
        ],
        source: 'helper-kernel'
      }
    }
  });

  const rows = harness.getRows();
  assert.deepEqual(
    rows.map((r) => ({ label: r.label, value: r.value, muted: r.muted, hasBar: r.hasBar })),
    [
      { label: 'GPU 0', value: '42% 2.0/15G', muted: false, hasBar: true },
      { label: 'GPU 1', value: '- 1.0/15G', muted: false, hasBar: true }
    ]
  );
});

test('card reflects checked sidebar metrics and hides when all are unchecked', () => {
  const harness = createWebviewHarness();

  harness.dispatchMessage({
    type: 'metricsConfig',
    config: {
      refreshIntervalSeconds: 10,
      sidebar: { cpu: true, ram: false, gpu: true, disk: false, sessionDuration: false },
      statusBar: { cpu: true, ram: true, gpu: true, disk: false, sessionDuration: false }
    }
  });

  assert.equal(harness.metricsCard.classList.contains('hidden'), false);
  assert.deepEqual(
    harness.getRows().map((r) => ({ label: r.label, value: r.value })),
    [
      { label: 'CPU', value: '-' },
      { label: 'GPU', value: '-' }
    ]
  );

  harness.dispatchMessage({
    type: 'metricsConfig',
    config: {
      refreshIntervalSeconds: 10,
      sidebar: { cpu: false, ram: false, gpu: false, disk: false, sessionDuration: false },
      statusBar: { cpu: true, ram: true, gpu: true, disk: false, sessionDuration: false }
    }
  });

  assert.equal(harness.metricsCard.classList.contains('hidden'), true);
});

test('connected loading and error states without snapshot keep metric grid with "-" values', () => {
  const harness = createWebviewHarness();

  harness.dispatchMessage({
    type: 'metricsState',
    metrics: {
      connected: true,
      status: 'loading',
      refreshing: true
    }
  });

  assert.equal(harness.metricsDot.classList.contains('is-loading'), true);
  assert.equal(harness.getRows().length, 5);
  assert.equal(harness.getRows().every((r) => r.value === '-'), true);
  assert.deepEqual(harness.getFooter(), {
    text: '正在采集运行状态…',
    hasError: false
  });

  harness.dispatchMessage({
    type: 'metricsState',
    metrics: {
      connected: true,
      status: 'error',
      refreshing: false,
      lastError: '请求超时'
    }
  });

  assert.equal(harness.metricsDot.classList.contains('is-error'), true);
  assert.equal(harness.getRows().length, 5);
  assert.equal(harness.getRows().every((r) => r.value === '-'), true);
  assert.deepEqual(harness.getFooter(), {
    text: '采集失败：请求超时',
    hasError: true
  });
});
