import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import {
  createCspNonce,
  escapeInlineStyle,
  renderWebviewStyleTag
} from '../src/core/webviewStyles';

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
  parentElement: FakeElement | null = null;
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
    child.parentElement = this;
    this.childNodes.push(child);
    if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
      this.options.push(child);
    }
    return child;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const matched: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      for (const child of node.childNodes) {
        if (selector === '[data-value]' && typeof child.dataset.value === 'string') {
          matched.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return matched;
  }

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type);
    if (!list) {
      return;
    }
    this.listeners.set(
      type,
      list.filter((item) => item !== fn)
    );
  }

  dispatchEvent(type: string, event: unknown = {}): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(event);
    }
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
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
  barless: boolean;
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
    ['keepAlive', 'input'],
    ['keepAliveInterval', 'input'],
    ['keepAliveIntervalGroup', 'div'],
    ['save', 'button'],
    ['testConnection', 'button'],
    ['metricsCard', 'section'],
    ['metricsDot', 'span'],
    ['metricsStatusText', 'span'],
    ['metricsInterval', 'select'],
    ['metricsRefresh', 'button'],
    ['metricsBody', 'div'],
    ['sidebarMetricsCount', 'span'],
    ['statusBarMetricsCount', 'span'],
    ['settingsDrawer', 'aside'],
    ['settingsDrawerBackdrop', 'div'],
    ['drawerClose', 'button'],
    ['drawerBody', 'div'],
    ['drawerScrollbar', 'div'],
    ['drawerScrollbarThumb', 'div'],
    ['mcpEnabled', 'input'],
    ['mcpPermissionMode', 'div'],
    ['mcpPermissionHint', 'div'],
    ['mcpPermissionHintText', 'span'],
    ['mcpAllowOutsideRemoteDir', 'input'],
    ['mcpAllowCodeExecution', 'input'],
    ['mcpSubControls', 'div'],
    ['mcpFormat', 'select'],
    ['mcpCopyConfig', 'button'],
    ['mcpCopyConfigLabel', 'span'],
    ['projectErrorBanner', 'section'],
    ['projectErrorReason', 'div'],
    ['projectErrorPath', 'div'],
    ['projectErrorOpen', 'button'],
    ['projectErrorRetry', 'button'],
    ['settingsBody', 'div'],
    ['settingsScrollbar', 'div'],
    ['settingsScrollbarThumb', 'div'],
    ['helpPopover', 'div']
  ].forEach(([id, tag]) => register(id, tag));

  const addSegmentOptions = (containerId: string, values: string[]): FakeElement[] => {
    const container = byId.get(containerId)!;
    return values.map((val) => {
      const btn = new FakeElement('button');
      btn.dataset.value = val;
      container.appendChild(btn);
      return btn;
    });
  };

  const mcpPermissionButtons = addSegmentOptions('mcpPermissionMode', [
    'readOnly',
    'readWrite',
    'full'
  ]);

  byId.get('pathMode')!.value = 'workspaceRelative';
  byId.get('workspaceLocation')!.value = 'sidebar';
  byId.get('mcpFormat')!.value = 'mcpServers';
  byId.get('mcpCopyConfigLabel')!.textContent = 'Copy MCP Config';
  byId.get('save')!.textContent = 'Connect';

  byId.get('settingsDrawer')!.setAttribute('hidden', '');
  byId.get('settingsDrawer')!.setAttribute('aria-hidden', 'true');
  byId.get('settingsDrawerBackdrop')!.setAttribute('hidden', '');
  byId.get('settingsDrawerBackdrop')!.setAttribute('aria-hidden', 'true');
  byId.get('projectErrorBanner')!.classList.add('hidden');

  const settingsScrollArea = new FakeElement('div');
  const drawerScrollArea = new FakeElement('div');
  const checkboxes: FakeElement[] = [];
  const metricStripItems: FakeElement[] = [];
  for (const region of ['sidebar', 'statusBar']) {
    for (const key of ['cpu', 'ram', 'gpu', 'disk', 'sessionDuration']) {
      const item = new FakeElement('label');
      item.className = 'metric-strip-item';
      const box = new FakeElement('input');
      box.dataset.metricsRegion = region;
      box.dataset.metricsKey = key;
      item.appendChild(box);
      metricStripItems.push(item);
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
      if (selector === '.drawer-scroll') {
        return drawerScrollArea;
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
      postMessage: (msg: unknown) => postedMessages.push(JSON.parse(JSON.stringify(msg))),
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
        barless: row.classList.contains('is-barless'),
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

  const dispatchWindowEvent = (type: string, event: unknown = {}) => {
    for (const fn of windowListeners.get(type) ?? []) {
      fn(event);
    }
  };

  return {
    app: byId.get('app')!,
    settingsPane: byId.get('settingsPane')!,
    saveButton: byId.get('save')!,
    urlInput: byId.get('url')!,
    remoteDirInput: byId.get('remoteDir')!,
    pathModeSelect: byId.get('pathMode')!,
    workspaceLocationSelect: byId.get('workspaceLocation')!,
    keepAliveInput: byId.get('keepAlive')!,
    keepAliveIntervalInput: byId.get('keepAliveInterval')!,
    keepAliveIntervalGroup: byId.get('keepAliveIntervalGroup')!,
    mcpEnabledInput: byId.get('mcpEnabled')!,
    mcpPermissionButtons,
    mcpPermissionHint: byId.get('mcpPermissionHint')!,
    mcpPermissionHintText: byId.get('mcpPermissionHintText')!,
    mcpAllowOutsideInput: byId.get('mcpAllowOutsideRemoteDir')!,
    mcpAllowCodeExecutionInput: byId.get('mcpAllowCodeExecution')!,
    mcpSubControls: byId.get('mcpSubControls')!,
    mcpFormat: byId.get('mcpFormat')!,
    mcpCopyConfig: byId.get('mcpCopyConfig')!,
    mcpCopyConfigLabel: byId.get('mcpCopyConfigLabel')!,
    projectErrorBanner: byId.get('projectErrorBanner')!,
    projectErrorReason: byId.get('projectErrorReason')!,
    projectErrorPath: byId.get('projectErrorPath')!,
    projectErrorOpen: byId.get('projectErrorOpen')!,
    projectErrorRetry: byId.get('projectErrorRetry')!,
    metricsInterval: byId.get('metricsInterval')!,
    metricsCard: byId.get('metricsCard')!,
    metricsDot: byId.get('metricsDot')!,
    metricsStatusText: byId.get('metricsStatusText')!,
    metricsRefresh: byId.get('metricsRefresh')!,
    sidebarMetricsCount: byId.get('sidebarMetricsCount')!,
    statusBarMetricsCount: byId.get('statusBarMetricsCount')!,
    settingsDrawer: byId.get('settingsDrawer')!,
    settingsDrawerBackdrop: byId.get('settingsDrawerBackdrop')!,
    drawerClose: byId.get('drawerClose')!,
    checkboxes,
    metricStripItems,
    postedMessages,
    dispatchMessage,
    dispatchWindowEvent,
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

test('webview CSS uses IDE native tokens for switches, segmented controls, metric strip and high-contrast themes', () => {
  const cssPath = path.resolve(__dirname, '../media/webview.css');
  const css = fs.readFileSync(cssPath, 'utf8');

  assert.match(css, /\.vscode-switch input:checked \+ \.vscode-switch-track\s*\{[^}]*--kc-switch-on-track/);
  assert.match(css, /--kc-switch-on-track:\s*var\(--vscode-button-background/);
  assert.match(css, /\.segmented-btn\.is-active[\s\S]*?--kc-segmented-active-bg/);
  assert.match(css, /\.segmented-btn\.is-high-risk\.is-active[\s\S]*?--kc-status-warning-bg/);
  assert.match(css, /\.metric-strip\s*\{[^}]*grid-template-columns:\s*repeat\(5,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(css, /\.metric-strip-item\.is-checked[\s\S]*?--kc-strip-active-bg/);
  assert.match(css, /body\.vscode-light\b/);
  assert.match(css, /body\.vscode-high-contrast\b/);
  assert.match(css, /body\.vscode-high-contrast-light\b/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
});

function enableMonitoring(harness: ReturnType<typeof createWebviewHarness>) {
  harness.dispatchMessage({
    type: 'metricsConfig',
    config: {
      enabled: true, refreshIntervalSeconds: 10,
      sidebar: { cpu: true, ram: true, gpu: true, disk: true, sessionDuration: true },
      statusBar: {}
    }
  });
}

test('dropdown distinguishes disabled, manual and automatic monitoring', () => {
  const harness = createWebviewHarness();
  const select = harness.metricsInterval;
  assert.equal(select.value, 'off');
  for (const value of ['0', '30', 'off']) {
    select.value = value;
    select.dispatchEvent('change');
    assert.deepEqual(harness.postedMessages.at(-1), {
      type: 'setMetricsRefreshInterval', refreshIntervalSeconds: value === 'off' ? null : Number(value)
    });
  }
  harness.dispatchMessage({
    type: 'metricsConfig',
    config: { enabled: true, refreshIntervalSeconds: 0, sidebar: { cpu: true }, statusBar: {} }
  });
  harness.dispatchMessage({ type: 'metricsState', metrics: { connected: true, status: 'idle' } });
  assert.equal(harness.getFooter()?.text, 'Click refresh to collect metrics.');
  harness.metricsRefresh.dispatchEvent('click');
  assert.deepEqual(harness.postedMessages.at(-1), { type: 'refreshMetrics' });
});

test('monitoring is off by default and hides stale metrics after disabling', () => {
  const harness = createWebviewHarness();
  assert.equal(harness.metricsStatusText.textContent, 'Monitoring disabled');
  enableMonitoring(harness);
  assert.equal(harness.getRows().length, 5);
  harness.dispatchMessage({ type: 'metricsConfig', config: { enabled: false, sidebar: {}, statusBar: {} } });
  harness.dispatchMessage({ type: 'metricsState', metrics: { connected: true, refreshing: true } });
  assert.equal(harness.metricsStatusText.textContent, 'Monitoring disabled');
  assert.equal(harness.metricsCard.classList.contains('hidden'), false);
  assert.equal(harness.metricsRefresh.classList.contains('hidden'), true);
  assert.equal(harness.getRows().length, 0);
});

test('disconnected state renders all checked metrics with "-" and red status dot', () => {
  const harness = createWebviewHarness();
  enableMonitoring(harness);

  assert.equal(harness.metricsCard.classList.contains('hidden'), false);
  assert.equal(harness.metricsDot.classList.contains('is-disconnected'), true);
  assert.equal(harness.metricsDot.classList.contains('is-connected'), false);
  assert.equal(harness.metricsStatusText.textContent, 'Disconnected');
  assert.equal(harness.metricsRefresh.disabled, true);

  const rows = harness.getRows();
  assert.deepEqual(
    rows.map((r) => ({ label: r.label, value: r.value, hasBar: r.hasBar, barWidth: r.barWidth })),
    [
      { label: 'CPU', value: '-', hasBar: true, barWidth: '0.0%' },
      { label: 'RAM', value: '-', hasBar: true, barWidth: '0.0%' },
      { label: 'GPU', value: '-', hasBar: true, barWidth: '0.0%' },
      { label: 'Disk', value: '-', hasBar: true, barWidth: '0.0%' },
      { label: 'Duration', value: '-', hasBar: false, barWidth: undefined }
    ]
  );
  assert.equal(rows.every((r) => r.muted), true);
  assert.deepEqual(harness.getFooter(), {
    text: 'Not connected to a Kaggle session',
    hasError: false
  });
});

test('connected pure CPU session still displays checked GPU row with "-"', () => {
  const harness = createWebviewHarness();
  enableMonitoring(harness);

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
  assert.equal(harness.metricsStatusText.textContent, 'Connected');
  assert.equal(harness.metricsRefresh.disabled, false);

  const rows = harness.getRows();
  assert.deepEqual(
    rows.map((r) => ({ label: r.label, value: r.value, muted: r.muted, hasBar: r.hasBar })),
    [
      { label: 'CPU', value: '0.1%', muted: false, hasBar: true },
      { label: 'RAM', value: '1.4/30G', muted: false, hasBar: true },
      { label: 'GPU', value: '-', muted: true, hasBar: true },
      { label: 'Disk', value: '21M/19.5G', muted: false, hasBar: true },
      { label: 'Duration', value: '5h 04m', muted: false, hasBar: false }
    ]
  );
  assert.equal(rows[2]?.barWidth, '0.0%');
  assert.match(harness.getFooter()?.text ?? '', /^Updated \d{2}:\d{2}:\d{2}$/);
});

test('connected multi-GPU session renders each GPU row with real values', () => {
  const harness = createWebviewHarness();

  harness.dispatchMessage({
    type: 'metricsConfig',
    config: {
      enabled: true,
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
      enabled: true,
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
      enabled: true,
      refreshIntervalSeconds: 10,
      sidebar: { cpu: false, ram: false, gpu: false, disk: false, sessionDuration: false },
      statusBar: { cpu: true, ram: true, gpu: true, disk: false, sessionDuration: false }
    }
  });

  assert.equal(harness.metricsCard.classList.contains('hidden'), true);
});

test('connected loading and error states without snapshot keep metric grid with "-" values', () => {
  const harness = createWebviewHarness();
  enableMonitoring(harness);

  harness.dispatchMessage({
    type: 'metricsState',
    metrics: {
      connected: true,
      status: 'loading',
      refreshing: true
    }
  });

  assert.equal(harness.metricsDot.classList.contains('is-loading'), true);
  assert.equal(harness.metricsStatusText.textContent, 'Collecting');
  assert.equal(harness.getRows().length, 5);
  assert.equal(harness.getRows().every((r) => r.value === '-'), true);
  assert.deepEqual(harness.getFooter(), {
    text: 'Collecting runtime status…',
    hasError: false
  });

  harness.dispatchMessage({
    type: 'metricsState',
    metrics: {
      connected: true,
      status: 'error',
      refreshing: false,
      lastError: 'Request timed out'
    }
  });

  assert.equal(harness.metricsDot.classList.contains('is-error'), true);
  assert.equal(harness.metricsStatusText.textContent, 'Error');
  assert.equal(harness.getRows().length, 5);
  assert.equal(harness.getRows().every((r) => r.value === '-'), true);
  assert.deepEqual(harness.getFooter(), {
    text: 'Collection failed: Request timed out',
    hasError: true
  });
});

test('settings drawer starts hidden in HTML and CSS avoids initial-load transitions', () => {
  const webviewTsPath = path.resolve(__dirname, '../src/webview.ts');
  const webviewTs = fs.readFileSync(webviewTsPath, 'utf8');
  assert.match(
    webviewTs,
    /<div id="settingsDrawerBackdrop"[^>]*aria-hidden="true"[^>]*\bhidden\b[^>]*>/
  );
  assert.match(
    webviewTs,
    /<aside id="settingsDrawer"[^>]*aria-hidden="true"[^>]*\bhidden\b[^>]*>/
  );

  const cssPath = path.resolve(__dirname, '../media/webview.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  const drawerBaseRule = css.match(/\.settings-drawer\s*\{([^}]*)\}/)?.[1] ?? '';
  const backdropBaseRule = css.match(/\.drawer-backdrop\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.doesNotMatch(drawerBaseRule, /\btransition\s*:/);
  assert.doesNotMatch(backdropBaseRule, /\btransition\s*:/);

  assert.match(css, /\.settings-drawer\.is-animated\s*\{[^}]*transition:\s*transform\b/);
  assert.match(css, /\.drawer-backdrop\.is-animated\s*\{[^}]*transition:\s*opacity\b/);
  assert.match(css, /\.settings-drawer\[hidden\]\s*\{[^}]*display:\s*none\s*!important/);
  assert.match(css, /\.drawer-backdrop\[hidden\]\s*\{[^}]*display:\s*none\s*!important/);
});

test('settings drawer stays hidden on initial hydration and toggles cleanly with animation lifecycle', async () => {
  const harness = createWebviewHarness();
  const { settingsDrawer, settingsDrawerBackdrop, drawerClose } = harness;

  harness.dispatchMessage({
    type: 'state',
    state: {
      url: 'https://example.kaggle.net/proxy',
      remoteDir: 'work',
      pathMode: 'workspaceRelative',
      workspaceLocation: 'sidebar',
      keepAlive: true,
      keepAliveIntervalMinutes: 10,
      connected: true
    }
  });
  harness.dispatchMessage({
    type: 'metricsConfig',
    config: {
      enabled: true,
      refreshIntervalSeconds: 10,
      sidebar: { cpu: true, ram: true, gpu: true, disk: true, sessionDuration: true },
      statusBar: { cpu: true, ram: true, gpu: true, disk: false, sessionDuration: false }
    }
  });

  assert.equal(settingsDrawer.hasAttribute('hidden'), true);
  assert.equal(settingsDrawerBackdrop.hasAttribute('hidden'), true);
  assert.equal(settingsDrawer.classList.contains('is-open'), false);
  assert.equal(settingsDrawer.classList.contains('is-animated'), false);
  assert.equal(settingsDrawer.getAttribute('aria-hidden'), 'true');

  // Open drawer
  harness.dispatchMessage({ type: 'toggleSettingsDrawer' });
  assert.equal(settingsDrawer.hasAttribute('hidden'), false);
  assert.equal(settingsDrawerBackdrop.hasAttribute('hidden'), false);
  assert.equal(settingsDrawer.classList.contains('is-open'), true);
  assert.equal(settingsDrawer.classList.contains('is-animated'), true);
  assert.equal(settingsDrawer.getAttribute('aria-hidden'), 'false');

  // Close drawer via close button: remains mounted while animating out, then hides on transitionend
  drawerClose.dispatchEvent('click');
  assert.equal(settingsDrawer.classList.contains('is-open'), false);
  assert.equal(settingsDrawer.classList.contains('is-animated'), true);
  assert.equal(settingsDrawer.hasAttribute('hidden'), false);
  assert.equal(settingsDrawer.getAttribute('aria-hidden'), 'true');

  settingsDrawer.dispatchEvent('transitionend', {
    target: settingsDrawer,
    propertyName: 'transform'
  });
  assert.equal(settingsDrawer.hasAttribute('hidden'), true);
  assert.equal(settingsDrawerBackdrop.hasAttribute('hidden'), true);
  assert.equal(settingsDrawer.classList.contains('is-animated'), false);

  // Rapid reopen before close transition finishes cancels the pending hide
  harness.dispatchMessage({ type: 'toggleSettingsDrawer', open: true });
  harness.dispatchMessage({ type: 'toggleSettingsDrawer', open: false });
  assert.equal(settingsDrawer.hasAttribute('hidden'), false);
  harness.dispatchMessage({ type: 'toggleSettingsDrawer', open: true });
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.equal(settingsDrawer.hasAttribute('hidden'), false);
  assert.equal(settingsDrawer.classList.contains('is-open'), true);

  // Closing without transitionend still hides via fallback timeout
  harness.dispatchMessage({ type: 'toggleSettingsDrawer', open: false });
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.equal(settingsDrawer.hasAttribute('hidden'), true);
  assert.equal(settingsDrawerBackdrop.hasAttribute('hidden'), true);
  assert.equal(settingsDrawer.classList.contains('is-animated'), false);
});

test('webviewStyles inlines CSS with nonce, escapes </style>, and falls back to <link> on error', () => {
  const nonceA = createCspNonce();
  const nonceB = createCspNonce();
  assert.ok(nonceA.length >= 16);
  assert.notEqual(nonceA, nonceB);

  assert.equal(
    escapeInlineStyle('body { content: "</STYLE></style>"; }'),
    'body { content: "<\\/style><\\/style>"; }'
  );

  const webviewCssPath = path.resolve(__dirname, '../media/webview.css');
  const inlined = renderWebviewStyleTag(webviewCssPath, 'vscode-webview://fallback/webview.css', nonceA);
  assert.match(inlined, new RegExp(`^<style nonce="${nonceA.replace(/[+/$^.*+?()|[\]{}\\]/g, '\\$&')}">\\n`));
  assert.ok(inlined.includes('.settings-pane'));
  assert.ok(inlined.endsWith('\n</style>'));

  const missingPath = path.join(os.tmpdir(), `kaggle-missing-${Date.now()}.css`);
  const fallback = renderWebviewStyleTag(missingPath, 'vscode-webview://fallback/missing.css', nonceA);
  assert.equal(fallback, '<link rel="stylesheet" href="vscode-webview://fallback/missing.css">');
});

test('both webviews inline stylesheets with a CSP nonce to prevent initial FOUC', () => {
  for (const relPath of ['../src/webview.ts', '../src/workspaceWebview.ts']) {
    const source = fs.readFileSync(path.resolve(__dirname, relPath), 'utf8');
    assert.match(source, /style-src 'nonce-\$\{nonce\}' \$\{webview\.cspSource\}/);
    assert.match(source, /renderWebviewStyleTag\(/);
    assert.doesNotMatch(source, /<link rel="stylesheet"/);
  }
});

test('split layout does not squash settingsPane to 80px while app height is 0', () => {
  const harness = createWebviewHarness();
  harness.app.clientHeight = 0;

  harness.dispatchMessage({
    type: 'state',
    state: {
      url: '',
      remoteDir: 'work',
      pathMode: 'workspaceRelative',
      workspaceLocation: 'sidebar',
      keepAlive: true,
      keepAliveIntervalMinutes: 10,
      connected: false
    }
  });

  assert.equal(harness.settingsPane.style.height, '');

  harness.app.clientHeight = 600;
  harness.dispatchWindowEvent('resize');
  assert.match(harness.settingsPane.style.height, /^\d+px$/);
  const parsed = Number.parseInt(harness.settingsPane.style.height, 10);
  assert.ok(parsed >= 220 && parsed <= 504, `expected reasonable split height, got ${parsed}`);
});

test('switches, selects, 5-column metric strips, MCP controls and smart connect button sync state accurately', async () => {
  const harness = createWebviewHarness();

  // Initial counts before any toggles
  assert.equal(harness.sidebarMetricsCount.textContent, '5/5');
  assert.equal(harness.statusBarMetricsCount.textContent, '3/5');
  assert.equal(harness.mcpSubControls.classList.contains('is-inactive'), true);
  assert.equal(harness.mcpCopyConfig.classList.contains('is-muted'), true);

  harness.dispatchMessage({
    type: 'state',
    state: {
      url: 'https://example.kaggle.net/proxy',
      remoteDir: 'work',
      pathMode: 'basename',
      workspaceLocation: 'explorer',
      keepAlive: false,
      keepAliveIntervalMinutes: 15,
      connected: true
    }
  });

  // Hydrated selects, keepAlive inline switch, and warning-red disconnect button
  assert.equal(harness.pathModeSelect.value, 'basename');
  assert.equal(harness.workspaceLocationSelect.value, 'explorer');
  assert.equal(harness.keepAliveInput.checked, false);
  assert.equal(harness.keepAliveIntervalInput.disabled, true);
  assert.equal(harness.keepAliveIntervalGroup.classList.contains('is-disabled'), true);
  assert.equal(harness.saveButton.textContent, 'Disconnect');
  assert.equal(harness.saveButton.classList.contains('is-primary'), false);
  assert.equal(harness.saveButton.classList.contains('is-danger'), true);

  // Editing URL turns button back into primary "Connect"
  harness.urlInput.value = 'https://example.kaggle.net/proxy-v2';
  harness.urlInput.dispatchEvent('input');
  assert.equal(harness.saveButton.textContent, 'Connect');
  assert.equal(harness.saveButton.classList.contains('is-primary'), true);
  assert.equal(harness.saveButton.classList.contains('is-danger'), false);

  // Restoring URL restores warning-red "Disconnect"
  harness.urlInput.value = 'https://example.kaggle.net/proxy';
  harness.urlInput.dispatchEvent('input');
  assert.equal(harness.saveButton.textContent, 'Disconnect');
  assert.equal(harness.saveButton.classList.contains('is-primary'), false);
  assert.equal(harness.saveButton.classList.contains('is-danger'), true);

  // Toggle keepAlive switch on
  harness.postedMessages.length = 0;
  harness.keepAliveInput.checked = true;
  harness.keepAliveInput.dispatchEvent('change');
  assert.equal(harness.keepAliveIntervalInput.disabled, false);
  assert.equal(harness.keepAliveIntervalGroup.classList.contains('is-disabled'), false);
  assert.deepEqual(harness.postedMessages.at(-1), {
    type: 'setKeepAlive',
    keepAlive: true,
    keepAliveIntervalMinutes: 15
  });

  // Switch workspaceLocation via select
  harness.workspaceLocationSelect.value = 'sidebar';
  harness.workspaceLocationSelect.dispatchEvent('change');
  assert.equal(harness.app.classList.contains('split-active'), true);
  assert.deepEqual(harness.postedMessages.at(-1), {
    type: 'setWorkspaceLocation',
    workspaceLocation: 'sidebar'
  });

  // Switch pathMode via select and verify debounced autosave
  harness.pathModeSelect.value = 'workspaceRelative';
  harness.pathModeSelect.dispatchEvent('change');
  await new Promise((resolve) => setTimeout(resolve, 290));
  assert.deepEqual(harness.postedMessages.at(-1), {
    type: 'autosave',
    url: 'https://example.kaggle.net/proxy',
    remoteDir: 'work',
    pathMode: 'workspaceRelative'
  });

  // Hydrate MCP state and interact with switches + permission segmented control
  harness.dispatchMessage({
    type: 'mcpState',
    mcp: {
      enabled: true,
      permissionMode: 'readWrite',
      allowOutsideRemoteDir: false,
      allowCodeExecution: false,
      scriptPath: '/tmp/mcp-stdio.js'
    }
  });
  assert.equal(harness.mcpEnabledInput.checked, true);
  assert.equal(harness.mcpAllowCodeExecutionInput.checked, false);
  assert.equal(harness.mcpSubControls.classList.contains('is-inactive'), false);
  assert.equal(harness.mcpCopyConfig.classList.contains('is-muted'), false);
  assert.equal(harness.mcpPermissionButtons[1].getAttribute('aria-checked'), 'true');
  assert.equal(harness.mcpPermissionHint.classList.contains('is-warn'), false);

  // Click high-risk permission via keyboard ArrowRight (single-field patch + seq)
  harness.mcpPermissionButtons[1].dispatchEvent('keydown', { key: 'ArrowRight' });
  assert.equal(harness.mcpPermissionButtons[2].getAttribute('aria-checked'), 'true');
  assert.equal(harness.mcpPermissionHint.classList.contains('is-warn'), true);
  assert.match(harness.mcpPermissionHintText.textContent, /deleting/i);
  assert.deepEqual(harness.postedMessages.at(-1), {
    type: 'setMcpSettings',
    seq: 1,
    permissionMode: 'full'
  });

  harness.mcpAllowOutsideInput.checked = true;
  harness.mcpAllowOutsideInput.dispatchEvent('change');
  assert.deepEqual(harness.postedMessages.at(-1), {
    type: 'setMcpSettings',
    seq: 2,
    allowOutsideRemoteDir: true
  });

  // Stale mcpState with older ackSeq must not overwrite the newer local toggle.
  harness.dispatchMessage({
    type: 'mcpState',
    mcp: {
      enabled: true,
      permissionMode: 'full',
      allowOutsideRemoteDir: false,
      allowCodeExecution: false,
      scriptPath: '/tmp/mcp-stdio.js',
      ackSeq: 1
    }
  });
  assert.equal(harness.mcpAllowOutsideInput.checked, true);

  harness.mcpAllowCodeExecutionInput.checked = true;
  harness.mcpAllowCodeExecutionInput.dispatchEvent('change');
  assert.deepEqual(harness.postedMessages.at(-1), {
    type: 'setMcpSettings',
    seq: 3,
    allowCodeExecution: true
  });

  // Matching ackSeq (or force: true) applies cleanly.
  harness.dispatchMessage({
    type: 'mcpState',
    mcp: {
      enabled: true,
      permissionMode: 'full',
      allowOutsideRemoteDir: true,
      allowCodeExecution: true,
      scriptPath: '/tmp/mcp-stdio.js',
      ackSeq: 3
    }
  });
  assert.equal(harness.mcpAllowCodeExecutionInput.checked, true);

  // Project error banner blocks controls and exposes open/retry actions.
  harness.dispatchMessage({
    type: 'state',
    state: {
      url: '',
      remoteDir: '',
      pathMode: 'workspaceRelative',
      workspaceLocation: 'sidebar',
      keepAlive: false,
      keepAliveIntervalMinutes: 10,
      connected: false,
      projectError: {
        kind: 'corrupt',
        file: '/tmp/home/workspaces/abc/config.json',
        reason: '项目配置文件无法读取',
        message: '项目配置文件无法读取（/tmp/home/workspaces/abc/config.json）'
      }
    }
  });
  assert.equal(harness.projectErrorBanner.classList.contains('hidden'), false);
  assert.equal(harness.projectErrorReason.textContent, '项目配置文件无法读取');
  assert.equal(harness.projectErrorPath.textContent, '/tmp/home/workspaces/abc/config.json');
  assert.equal(harness.saveButton.disabled, true);
  harness.projectErrorOpen.dispatchEvent('click');
  assert.deepEqual(harness.postedMessages.at(-1), {
    type: 'openProjectConfig',
    file: '/tmp/home/workspaces/abc/config.json'
  });
  harness.projectErrorRetry.dispatchEvent('click');
  assert.deepEqual(harness.postedMessages.at(-1), { type: 'retryLoadProject' });

  // Clearing projectError restores normal controls.
  harness.dispatchMessage({
    type: 'state',
    state: {
      url: 'https://example.kaggle.net/proxy',
      remoteDir: 'work',
      pathMode: 'workspaceRelative',
      workspaceLocation: 'sidebar',
      keepAlive: true,
      keepAliveIntervalMinutes: 10,
      connected: true,
      projectError: null
    }
  });
  assert.equal(harness.projectErrorBanner.classList.contains('hidden'), true);
  assert.equal(harness.saveButton.disabled, false);

  // Toggle a sidebar metric strip item and verify .is-checked class + live counter + message
  enableMonitoring(harness);
  const sidebarCpuBox = harness.checkboxes[0];
  const sidebarCpuItem = harness.metricStripItems[0];
  assert.equal(sidebarCpuItem.classList.contains('is-checked'), true);
  sidebarCpuBox.checked = false;
  sidebarCpuBox.dispatchEvent('change');
  assert.equal(sidebarCpuItem.classList.contains('is-checked'), false);
  assert.equal(harness.sidebarMetricsCount.textContent, '4/5');
  assert.deepEqual(harness.postedMessages.at(-1), {
    type: 'setMetricsVisibility',
    region: 'sidebar',
    metric: 'cpu',
    visible: false
  });

  // Barless duration metric is marked .is-barless so it spans full grid width
  const durationRow = harness.getRows().find((r) => r.label === 'Duration');
  assert.equal(durationRow?.barless, true);

  // Copy MCP config posts message and toggles copied icon/label feedback
  harness.mcpFormat.value = 'vscode';
  harness.mcpCopyConfig.dispatchEvent('click');
  assert.deepEqual(harness.postedMessages.at(-1), {
    type: 'copyMcpConfig',
    format: 'vscode'
  });
  assert.equal(harness.mcpCopyConfig.classList.contains('is-copied'), true);
  assert.equal(harness.mcpCopyConfigLabel.textContent, 'Copied MCP Config');

  // Busy state updates connect button text and restores smart state cleanly
  harness.dispatchMessage({ type: 'busy', busy: true });
  assert.equal(harness.saveButton.disabled, true);
  assert.equal(harness.saveButton.textContent, 'Connecting…');
  assert.equal(harness.saveButton.classList.contains('is-primary'), true);
  assert.equal(harness.saveButton.classList.contains('is-danger'), false);
  harness.dispatchMessage({ type: 'busy', busy: false });
  assert.equal(harness.saveButton.disabled, false);
  assert.equal(harness.saveButton.textContent, 'Disconnect');
  assert.equal(harness.saveButton.classList.contains('is-danger'), true);

  // Clicking disconnect sends disconnect message, keeps danger style while busy, preserves URL, and returns to primary "Connect"
  harness.postedMessages.length = 0;
  harness.saveButton.dispatchEvent('click');
  assert.deepEqual(harness.postedMessages.at(-1), { type: 'disconnect' });
  assert.equal(harness.saveButton.disabled, true);
  assert.equal(harness.saveButton.textContent, 'Disconnecting…');
  assert.equal(harness.saveButton.classList.contains('is-danger'), true);
  assert.equal(harness.saveButton.classList.contains('is-primary'), false);

  harness.dispatchMessage({ type: 'connectionState', connected: false });
  harness.dispatchMessage({ type: 'busy', busy: false });
  assert.equal(harness.saveButton.disabled, false);
  assert.equal(harness.saveButton.textContent, 'Connect');
  assert.equal(harness.saveButton.classList.contains('is-primary'), true);
  assert.equal(harness.saveButton.classList.contains('is-danger'), false);
  assert.equal(harness.urlInput.value, 'https://example.kaggle.net/proxy');

  // Clicking "Connect" while disconnected posts save with preserved URL
  harness.postedMessages.length = 0;
  harness.saveButton.dispatchEvent('click');
  assert.equal((harness.postedMessages.at(-1) as { type?: string }).type, 'save');
  assert.equal(harness.saveButton.textContent, 'Connecting…');
  assert.equal(harness.saveButton.classList.contains('is-primary'), true);
  assert.equal(harness.saveButton.classList.contains('is-danger'), false);
});

test('webview CSS styles disconnect button in solid warning red', () => {
  const cssPath = path.resolve(__dirname, '..', 'media', 'webview.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.match(css, /--kc-danger-bg:\s*var\(--vscode-statusBarItem-errorBackground,\s*#c9372c\)/);
  assert.match(
    css,
    /\.url-row\s+\.connect-btn\.is-danger\s*\{[^}]*background:\s*var\(--kc-danger-bg\)[^}]*color:\s*var\(--kc-danger-fg\)/s
  );
  assert.match(
    css,
    /\.url-row\s+\.connect-btn\.is-danger:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--kc-danger-hover-bg\)/s
  );
});
