import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import * as vm from 'node:vm';
import {
  formatMessage,
  getLocale,
  normalizeLanguageSetting,
  onLocaleChange,
  resolveLocale,
  setLocale,
  t,
  tFor,
  type SupportedLocale
} from '../src/core/i18n';
import { en } from '../src/i18n/en';
import { zhCN } from '../src/i18n/zh-CN';
import { tKeepAlive, type KeepAliveMessageKey } from '../src/i18n/keepAliveMessages';
import {
  getConnectionWebviewStrings,
  getWorkspaceWebviewStrings
} from '../src/i18n/webviewMessages';

function extractPlaceholders(template: string): string[] {
  const matches = template.match(/\{[a-zA-Z0-9_]+\}/g) ?? [];
  return [...new Set(matches)].sort();
}

test('normalizeLanguageSetting and resolveLocale follow VS Code with English fallback', () => {
  assert.equal(normalizeLanguageSetting('auto'), 'auto');
  assert.equal(normalizeLanguageSetting('en'), 'en');
  assert.equal(normalizeLanguageSetting('zh-CN'), 'zh-CN');
  assert.equal(normalizeLanguageSetting('zh-cn'), 'zh-CN');
  assert.equal(normalizeLanguageSetting('zh-Hans'), 'zh-CN');
  assert.equal(normalizeLanguageSetting('en-US'), 'en');
  assert.equal(normalizeLanguageSetting('ja'), 'auto');
  assert.equal(normalizeLanguageSetting(undefined), 'auto');
  assert.equal(normalizeLanguageSetting(123), 'auto');

  // auto follows host VS Code language; simplified Chinese -> zh-CN, everything else -> en
  for (const zhHost of ['zh-cn', 'zh-CN', 'zh-Hans', 'zh-hans-cn', 'zh-SG', 'zh']) {
    assert.equal(resolveLocale('auto', zhHost), 'zh-CN', `expected zh-CN for host ${zhHost}`);
  }
  for (const enHost of ['en', 'en-US', 'en-gb', 'ja', 'fr', 'de', 'zh-TW', 'zh-HK', 'zh-Hant', '', undefined]) {
    assert.equal(resolveLocale('auto', enHost), 'en', `expected en for host ${String(enHost)}`);
  }

  // Explicit override takes precedence over host language
  assert.equal(resolveLocale('en', 'zh-cn'), 'en');
  assert.equal(resolveLocale('zh-CN', 'en-US'), 'zh-CN');
  assert.equal(resolveLocale('zh-CN', 'ja'), 'zh-CN');
});

test('setLocale, onLocaleChange, t, tFor, and tKeepAlive switch cleanly without leaking state', (ctx) => {
  const original = getLocale();
  ctx.after(() => setLocale(original));

  const seen: SupportedLocale[] = [];
  const dispose = onLocaleChange((next) => seen.push(next));
  ctx.after(() => dispose());

  setLocale('en');
  assert.equal(getLocale(), 'en');
  assert.equal(t('common.connect'), 'Connect');
  assert.equal(tFor('zh-CN', 'common.connect'), '连接');
  assert.equal(tKeepAlive('ui.label'), 'Auto Keep-Alive');

  setLocale('zh-CN');
  assert.equal(getLocale(), 'zh-CN');
  assert.equal(t('common.connect'), '连接');
  assert.equal(tKeepAlive('ui.label'), '自动保活');
  assert.equal(formatMessage('Hello {name}, count={n}', { name: 'Kaggle', n: 3 }), 'Hello Kaggle, count=3');

  // Setting the same locale does not re-emit
  setLocale('zh-CN');
  assert.deepEqual(seen.slice(-1), ['zh-CN']);

  setLocale('en');
  assert.equal(t('common.connect'), 'Connect');
});

test('package.json %key% placeholders match package.nls.json and package.nls.zh-cn.json', () => {
  const pkgRaw = fs.readFileSync(path.resolve('package.json'), 'utf8');
  const nlsEn = JSON.parse(fs.readFileSync(path.resolve('package.nls.json'), 'utf8')) as Record<string, string>;
  const nlsZh = JSON.parse(fs.readFileSync(path.resolve('package.nls.zh-cn.json'), 'utf8')) as Record<string, string>;

  const enKeys = Object.keys(nlsEn).sort();
  const zhKeys = Object.keys(nlsZh).sort();
  assert.deepEqual(zhKeys, enKeys, 'package.nls.json and package.nls.zh-cn.json keys must match');

  for (const key of enKeys) {
    assert.ok(typeof nlsEn[key] === 'string' && nlsEn[key].trim().length > 0, `empty en NLS key: ${key}`);
    assert.ok(typeof nlsZh[key] === 'string' && nlsZh[key].trim().length > 0, `empty zh-CN NLS key: ${key}`);
  }

  const pkg = JSON.parse(pkgRaw) as Record<string, unknown>;
  const referencedKeys = new Set<string>();
  const collectPlaceholders = (node: unknown) => {
    if (typeof node === 'string') {
      const m = /^%([^%]+)%$/.exec(node);
      if (m) {
        referencedKeys.add(m[1]);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) collectPlaceholders(item);
      return;
    }
    if (node && typeof node === 'object') {
      for (const value of Object.values(node)) collectPlaceholders(value);
    }
  };
  collectPlaceholders({
    description: pkg.description,
    contributes: pkg.contributes
  });

  assert.ok(referencedKeys.size > 20, 'expected manifest NLS references');
  for (const key of referencedKeys) {
    assert.ok(key in nlsEn, `missing key in package.nls.json: ${key}`);
    assert.ok(key in nlsZh, `missing key in package.nls.zh-cn.json: ${key}`);
  }
});

test('en and zh-CN catalogs have identical keys and matching placeholders', () => {
  const enKeys = Object.keys(en).sort();
  const zhKeys = Object.keys(zhCN).sort();
  assert.deepEqual(zhKeys, enKeys, 'en and zhCN catalog keys must match');

  for (const key of enKeys) {
    const k = key as keyof typeof en;
    assert.ok(en[k].trim().length > 0, `empty en message: ${key}`);
    assert.ok(zhCN[k].trim().length > 0, `empty zhCN message: ${key}`);
    assert.deepEqual(
      extractPlaceholders(zhCN[k]),
      extractPlaceholders(en[k]),
      `placeholder mismatch for key: ${key}`
    );
  }

  // Keep-alive catalog placeholder parity
  const keepAliveKeys: KeepAliveMessageKey[] = [
    'log.kernelBusy',
    'log.kernelStale',
    'log.kernelRefreshed',
    'log.kernelUnconfirmed',
    'log.restStale',
    'log.restRefreshed',
    'log.restUnconfirmed',
    'log.expired',
    'log.networkError',
    'log.execError',
    'tooltip.expired',
    'tooltip.waiting',
    'tooltip.running',
    'tooltip.kernelBusy',
    'tooltip.kernelRefreshed',
    'tooltip.refreshed',
    'tooltip.unconfirmed',
    'tooltip.stale',
    'tooltip.networkError',
    'tooltip.scheduled',
    'tooltip.enabled'
  ];
  for (const key of keepAliveKeys) {
    assert.deepEqual(
      extractPlaceholders(tKeepAlive(key, undefined, 'zh-CN')),
      extractPlaceholders(tKeepAlive(key, undefined, 'en')),
      `keepAlive placeholder mismatch for key: ${key}`
    );
  }

  // Webview string bundles match keys across locales
  assert.deepEqual(
    Object.keys(getConnectionWebviewStrings('zh-CN')).sort(),
    Object.keys(getConnectionWebviewStrings('en')).sort()
  );
  assert.deepEqual(
    Object.keys(getWorkspaceWebviewStrings('zh-CN')).sort(),
    Object.keys(getWorkspaceWebviewStrings('en')).sort()
  );
});

test('connection webview hot-switches locale via dropdown and locale message', () => {
  type Listener = (ev: unknown) => void;
  class MiniEl {
    id = '';
    value = '';
    checked = false;
    disabled = false;
    title = '';
    placeholder = '';
    textContent = '';
    dataset: Record<string, string> = {};
    style: Record<string, string> = {};
    options: MiniEl[] = [];
    childNodes: MiniEl[] = [];
    parentElement: MiniEl | null = null;
    clientHeight = 300;
    scrollHeight = 300;
    scrollTop = 0;
    offsetHeight = 24;
    private readonly attrs = new Map<string, string>();
    private readonly classes = new Set<string>();
    private readonly listeners = new Map<string, Listener[]>();

    constructor(public readonly tagName: string) {}
    classList = {
      add: (...xs: string[]) => xs.forEach((x) => this.classes.add(x)),
      remove: (...xs: string[]) => xs.forEach((x) => this.classes.delete(x)),
      toggle: (x: string, force?: boolean) => {
        const next = force === undefined ? !this.classes.has(x) : Boolean(force);
        if (next) this.classes.add(x);
        else this.classes.delete(x);
        return next;
      },
      contains: (x: string) => this.classes.has(x)
    };
    appendChild(child: MiniEl) {
      child.parentElement = this;
      this.childNodes.push(child);
      if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
        this.options.push(child);
      }
      return child;
    }
    setAttribute(k: string, v: string) {
      this.attrs.set(k, String(v));
    }
    getAttribute(k: string) {
      return this.attrs.get(k) ?? null;
    }
    hasAttribute(k: string) {
      return this.attrs.has(k);
    }
    removeAttribute(k: string) {
      this.attrs.delete(k);
    }
    addEventListener(type: string, fn: Listener) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    dispatchEvent(type: string, event: unknown = {}) {
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }
    querySelectorAll() {
      return [];
    }
    contains(target: unknown) {
      return target === this;
    }
    getBoundingClientRect() {
      return { top: 0, left: 0, right: 20, bottom: 20, width: 20, height: 20 };
    }
    focus() {}
  }

  const byId = new Map<string, MiniEl>();
  const reg = (id: string, tag = 'div') => {
    const el = new MiniEl(tag.toUpperCase());
    el.id = id;
    byId.set(id, el);
    return el;
  };
  for (const [id, tag] of [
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
    ['language', 'select'],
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
  ]) {
    reg(id, tag);
  }

  const langSelect = byId.get('language')!;
  for (const v of ['auto', 'en', 'zh-CN']) {
    const opt = new MiniEl('OPTION');
    opt.value = v;
    if (v === 'auto') opt.setAttribute('data-i18n', 'drawer.languageAuto');
    langSelect.appendChild(opt);
  }
  langSelect.value = 'auto';

  const i18nTitleNode = new MiniEl('SPAN');
  i18nTitleNode.setAttribute('data-i18n', 'drawer.title');
  const i18nPlaceholderNode = byId.get('remoteDir')!;
  i18nPlaceholderNode.setAttribute('data-i18n-placeholder', 'form.remoteDirPlaceholder');
  const i18nTitleAttrNode = byId.get('drawerClose')!;
  i18nTitleAttrNode.setAttribute('data-i18n-title', 'drawer.closeTitle');
  const i18nAriaAttrNode = byId.get('settingsDrawer')!;
  i18nAriaAttrNode.setAttribute('data-i18n-aria-label', 'drawer.aria');

  const docEl = new MiniEl('HTML');
  const posted: unknown[] = [];
  const winListeners = new Map<string, Listener[]>();

  const documentMock = {
    documentElement: docEl,
    body: new MiniEl('BODY'),
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelector: () => null,
    querySelectorAll: (sel: string) => {
      if (sel === '[data-i18n]') return [i18nTitleNode, langSelect.options[0]];
      if (sel === '[data-i18n-title]') return [i18nTitleAttrNode];
      if (sel === '[data-i18n-placeholder]') return [i18nPlaceholderNode];
      if (sel === '[data-i18n-aria-label]') return [i18nAriaAttrNode];
      return [];
    },
    createElement: (tag: string) => new MiniEl(tag.toUpperCase()),
    addEventListener: () => {}
  };

  const windowMock: Record<string, unknown> = {
    innerHeight: 600,
    innerWidth: 320,
    addEventListener: (type: string, fn: Listener) => {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    requestAnimationFrame: (fn: () => void) => fn()
  };

  const ctx = vm.createContext({
    window: windowMock,
    document: documentMock,
    acquireVsCodeApi: () => ({
      postMessage: (m: unknown) => posted.push(JSON.parse(JSON.stringify(m))),
      getState: () => ({}),
      setState: () => {}
    }),
    setTimeout,
    clearTimeout
  });

  const scriptPath = path.resolve('media/webview.js');
  vm.runInContext(fs.readFileSync(scriptPath, 'utf8'), ctx, { filename: scriptPath });

  const dispatchMsg = (data: unknown) => {
    for (const fn of winListeners.get('message') ?? []) fn({ data });
  };

  // Switch to zh-CN live
  dispatchMsg({
    type: 'locale',
    locale: 'zh-CN',
    language: 'zh-CN',
    strings: getConnectionWebviewStrings('zh-CN')
  });

  assert.equal(docEl.getAttribute('lang'), 'zh-CN');
  assert.equal(langSelect.value, 'zh-CN');
  assert.equal(i18nTitleNode.textContent, '设置');
  assert.equal(langSelect.options[0].textContent, '跟随 VS Code');
  assert.equal(i18nPlaceholderNode.placeholder, '例如 taac2025');
  assert.equal(i18nTitleAttrNode.title, '关闭设置');
  assert.equal(i18nAriaAttrNode.getAttribute('aria-label'), '插件设置');
  assert.equal(byId.get('save')!.textContent, '连接');
  assert.equal(byId.get('metricsStatusText')!.textContent, '未启用状态监控');

  // Switch back to English live
  dispatchMsg({
    type: 'locale',
    locale: 'en',
    language: 'auto',
    strings: getConnectionWebviewStrings('en')
  });

  assert.equal(docEl.getAttribute('lang'), 'en');
  assert.equal(langSelect.value, 'auto');
  assert.equal(i18nTitleNode.textContent, 'Settings');
  assert.equal(langSelect.options[0].textContent, 'Follow VS Code');
  assert.equal(byId.get('save')!.textContent, 'Connect');
  assert.equal(byId.get('metricsStatusText')!.textContent, 'Monitoring disabled');

  // User changes language dropdown -> posts setLanguage message
  posted.length = 0;
  langSelect.value = 'zh-CN';
  langSelect.dispatchEvent('change');
  assert.deepEqual(posted.at(-1), { type: 'setLanguage', language: 'zh-CN' });
});

test('workspace webview hot-switches locale via workspaceLocale message', () => {
  type Listener = (ev: unknown) => void;
  class MiniEl {
    id = '';
    className = '';
    private _text = '';
    hidden = false;
    value = '';
    title = '';
    dataset: Record<string, string> = {};
    style: Record<string, string> = {};
    childNodes: MiniEl[] = [];
    parentElement: MiniEl | null = null;
    private readonly attrs = new Map<string, string>();
    private readonly classes = new Set<string>();
    private readonly listeners = new Map<string, Listener[]>();

    constructor(public readonly tagName: string) {}
    get textContent(): string {
      return this._text;
    }
    set textContent(v: string) {
      this._text = String(v);
      this.childNodes = [];
    }
    classList = {
      add: (...xs: string[]) => xs.forEach((x) => this.classes.add(x)),
      remove: (...xs: string[]) => xs.forEach((x) => this.classes.delete(x)),
      toggle: (x: string, force?: boolean) => {
        const next = force === undefined ? !this.classes.has(x) : Boolean(force);
        if (next) this.classes.add(x);
        else this.classes.delete(x);
        return next;
      },
      contains: (x: string) => this.classes.has(x)
    };
    appendChild(child: MiniEl) {
      child.parentElement = this;
      this.childNodes.push(child);
      return child;
    }
    setAttribute(k: string, v: string) {
      this.attrs.set(k, String(v));
    }
    getAttribute(k: string) {
      return this.attrs.get(k) ?? null;
    }
    removeAttribute(k: string) {
      this.attrs.delete(k);
    }
    addEventListener(type: string, fn: Listener) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    contains(target: unknown) {
      return target === this;
    }
    querySelectorAll() {
      return [];
    }
    getBoundingClientRect() {
      return { top: 0, left: 0, right: 20, bottom: 20, width: 20, height: 20 };
    }
    focus() {}
  }

  const byId = new Map<string, MiniEl>();
  for (const id of [
    'contentsBody',
    'contentsScrollbar',
    'contentsScrollbarThumb',
    'contextMenu',
    'renameError'
  ]) {
    const el = new MiniEl('DIV');
    el.id = id;
    byId.set(id, el);
  }
  const contentsBody = byId.get('contentsBody')!;
  const contentsScrollArea = new MiniEl('DIV');
  const bodyEl = new MiniEl('BODY');
  bodyEl.dataset.location = 'explorer';
  const docEl = new MiniEl('HTML');
  const winListeners = new Map<string, Listener[]>();

  const documentMock = {
    documentElement: docEl,
    body: bodyEl,
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelector: (sel: string) => (sel === '.contents-scroll' ? contentsScrollArea : null),
    querySelectorAll: () => [],
    createElement: (tag: string) => new MiniEl(tag.toUpperCase()),
    createDocumentFragment: () => new MiniEl('FRAGMENT'),
    addEventListener: () => {}
  };

  const windowMock: Record<string, unknown> = {
    innerHeight: 600,
    innerWidth: 320,
    addEventListener: (type: string, fn: Listener) => {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    requestAnimationFrame: (fn: () => void) => fn()
  };

  const ctx = vm.createContext({
    window: windowMock,
    document: documentMock,
    acquireVsCodeApi: () => ({
      postMessage: () => {},
      getState: () => ({}),
      setState: () => {}
    }),
    setTimeout,
    clearTimeout
  });

  const scriptPath = path.resolve('media/workspace.js');
  vm.runInContext(fs.readFileSync(scriptPath, 'utf8'), ctx, { filename: scriptPath });

  const dispatchMsg = (data: unknown) => {
    for (const fn of winListeners.get('message') ?? []) fn({ data });
  };

  const collectText = (node: MiniEl): string =>
    node.childNodes.length === 0
      ? node.textContent
      : [node.textContent, ...node.childNodes.map(collectText)].filter(Boolean).join(' ');

  dispatchMsg({
    type: 'workspaceLocale',
    locale: 'zh-CN',
    strings: getWorkspaceWebviewStrings('zh-CN')
  });
  dispatchMsg({
    type: 'contentsEmpty',
    reason: 'disconnected'
  });
  assert.equal(docEl.getAttribute('lang'), 'zh-CN');
  assert.match(collectText(contentsBody), /已断开 Kaggle 连接/);
  assert.equal(contentsBody.getAttribute('aria-label'), 'Kaggle Workspace 目录树');

  dispatchMsg({
    type: 'workspaceLocale',
    locale: 'en',
    strings: getWorkspaceWebviewStrings('en')
  });
  assert.equal(docEl.getAttribute('lang'), 'en');
  assert.match(collectText(contentsBody), /Disconnected from Kaggle/);
  assert.equal(contentsBody.getAttribute('aria-label'), 'Kaggle Workspace tree');
});
