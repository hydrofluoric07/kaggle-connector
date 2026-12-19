import * as vscode from 'vscode';
import { JupyterClient, type JupyterContentsEntry } from './client';
import { getRemoteDir } from './config';
import type { ConnectionState } from './core/connectionState';
import {
  describeError,
  isConnectionError,
  KaggleError,
  shortError
} from './core/errors';
import { getLocale, t, type SupportedLocale } from './core/i18n';
import { getWorkspaceWebviewStrings } from './i18n/webviewMessages';
import { type RemoteSelectionItem } from './core/remoteActions';
import { normalizeRemotePath } from './core/url';
import { createCspNonce, renderWebviewStyleTag } from './core/webviewStyles';
import {
  WORKSPACE_VIEW_IDS,
  type WorkspaceLocation
} from './core/workspaceLocation';
import {
  FileIconThemeResolver,
  isLightColorTheme,
  type ResolvedIcon
} from './fileIcons';
import type { ProbeCoordinator } from './probe';
import type {
  RemoteMutationHint,
  RemoteWorkspaceService
} from './remoteWorkspaceService';

interface ReadyMessage {
  type: 'ready' | 'workspaceReady';
}

interface ListContentsMessage {
  type: 'listContents';
  path: string;
}

interface RefreshContentsMessage {
  type: 'refreshContents';
}

interface ResolveFileIconMessage {
  type: 'resolveFileIcon';
  requestId: number;
  name?: string;
}

interface UiCommandMessage {
  type: 'openUrlSettings' | 'focusConnection' | 'reconnect';
}

interface InlineCreateCommandMessage {
  type: 'workspaceNewFile' | 'workspaceNewFolder';
}

type RemoteAction =
  | 'open'
  | 'download'
  | 'delete'
  | 'rename'
  | 'paste'
  | 'move'
  | 'newFolder'
  | 'newFile';

interface RemoteActionMessage {
  type: 'remoteAction';
  action: RemoteAction;
  path?: string;
  parent?: string;
  newName?: string;
  targetDir?: string;
  clipboardMode?: 'copy' | 'cut';
  entryType?: 'file' | 'directory' | 'notebook';
  entrySize?: number;
  isRoot?: boolean;
  items?: RemoteSelectionItem[];
}

type WorkspaceIncomingMessage =
  | ReadyMessage
  | ListContentsMessage
  | RefreshContentsMessage
  | ResolveFileIconMessage
  | UiCommandMessage
  | InlineCreateCommandMessage
  | RemoteActionMessage;

export interface WorkspaceControllerOptions {
  context: vscode.ExtensionContext;
  extensionUri: vscode.Uri;
  location: WorkspaceLocation;
  /** True when this controller's location is currently active. */
  isActiveLocation: () => boolean;
  loadUrl: () => Promise<string>;
  clientFactory: (serverUrl: string) => JupyterClient;
  connectionState: ConnectionState;
  probes: ProbeCoordinator;
  service: RemoteWorkspaceService;
  log: (message: string) => void;
  onWorkingDirCreated?: () => void;
}

/**
 * Reusable controller for Kaggle Workspace tree interactions. Can be attached
 * either to the standalone Explorer WebviewView (`kaggleConnector.workspace`)
 * or embedded inside the single-view `kaggleConnector.connection` Webview so
 * both modes share 100% of the tree protocol and frontend assets.
 */
export class WorkspaceViewController implements vscode.Disposable {
  private webview?: vscode.Webview;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private contentsGeneration = 0;
  private readonly iconResolver = new FileIconThemeResolver();
  private iconThemeSent = false;
  private readonly sentIconKeys = new Set<string>();
  private dirtyWhileHidden = false;

  constructor(private readonly options: WorkspaceControllerOptions) {}

  attach(webview: vscode.Webview): void {
    this.webview = webview;
    this.dirtyWhileHidden = false;
    this.invalidateIconTheme();
  }

  syncLocale(locale: SupportedLocale = getLocale()): void {
    void this.post({
      type: 'workspaceLocale',
      locale,
      strings: getWorkspaceWebviewStrings(locale)
    });
  }

  detach(webview?: vscode.Webview): void {
    if (webview && this.webview !== webview) {
      return;
    }
    this.webview = undefined;
    this.dirtyWhileHidden = false;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
  }

  onBecameVisible(): void {
    if (this.dirtyWhileHidden && this.options.isActiveLocation()) {
      this.dirtyWhileHidden = false;
      void this.refreshContents();
    }
  }

  invalidateIconTheme(): void {
    this.iconResolver.invalidate();
    this.iconThemeSent = false;
    this.sentIconKeys.clear();
  }

  markDirtyIfAttached(): void {
    if (this.webview) {
      this.dirtyWhileHidden = true;
    }
  }

  async refreshIfAttached(): Promise<void> {
    if (!this.webview) {
      return;
    }
    this.dirtyWhileHidden = false;
    await this.refreshContents();
  }

  scheduleRefresh(delayMs = 600): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refreshContents();
    }, delayMs);
  }

  startInlineCreate(isDirectory: boolean): void {
    void this.post({ type: 'startCreate', isDirectory });
  }

  async handleMutationHint(hint?: RemoteMutationHint): Promise<void> {
    if (!this.webview) {
      return;
    }
    if (!hint || hint.fullRefresh) {
      await this.refreshContents();
      return;
    }
    await this.refreshAfterMutation(hint.invalidate ?? [], hint.parents ?? []);
  }

  async refreshContents(): Promise<void> {
    if (!this.webview) {
      return;
    }
    this.dirtyWhileHidden = false;
    const generation = ++this.contentsGeneration;
    const url = await this.options.loadUrl();
    if (!url) {
      this.options.connectionState.syncUrl('');
      if (generation === this.contentsGeneration) {
        await this.post({ type: 'contentsEmpty', reason: 'no-url' });
      }
      return;
    }

    if (this.options.connectionState.manuallyDisconnected) {
      if (generation === this.contentsGeneration) {
        await this.post({ type: 'contentsEmpty', reason: 'disconnected' });
      }
      return;
    }

    const remoteDir = getRemoteDir();
    const client = this.options.clientFactory(url);

    const probe = await this.options.probes.probe(url);
    if (!probe.alive) {
      if (generation === this.contentsGeneration) {
        await this.post({
          type: 'contentsError',
          path: remoteDir,
          message: shortError(probe.error)
        });
      }
      return;
    }

    try {
      await this.iconResolver.ensureLoaded();
      await this.sendIconTheme();

      const root = remoteDir;
      let entries: JupyterContentsEntry[];

      try {
        entries = await client.listDirectory(root);
      } catch (error) {
        if (root && error instanceof KaggleError && error.kind === 'notFound') {
          await client.ensureDirectories([root]);
          this.options.log(t('ext.autoCreatedRemoteDirLog', { dir: root }));
          entries = await client.listDirectory(root);
          this.options.onWorkingDirCreated?.();
        } else {
          throw error;
        }
      }

      if (generation !== this.contentsGeneration) {
        return;
      }

      const decorated = await this.decorateEntries(entries);
      await this.post({
        type: 'contentsRoot',
        root,
        entries: decorated.entries,
        icons: decorated.icons
      });
    } catch (error) {
      if (isConnectionError(error)) {
        this.options.connectionState.markDisconnected();
        this.options.probes.invalidate();
      }
      if (generation !== this.contentsGeneration) {
        return;
      }
      await this.post({
        type: 'contentsError',
        path: remoteDir,
        message: shortError(error)
      });
    }
  }

  /**
   * Handle a webview message if it belongs to the workspace protocol.
   * Returns true when handled, false when the caller should handle it.
   */
  async handleMessage(raw: unknown): Promise<boolean> {
    const message = raw as WorkspaceIncomingMessage | undefined;
    if (!message || typeof message.type !== 'string') {
      return false;
    }

    const expectedReady = this.options.location === 'sidebar' ? 'workspaceReady' : 'ready';
    if (message.type === expectedReady) {
      this.syncLocale(getLocale());
      this.invalidateIconTheme();
      if (this.options.isActiveLocation()) {
        await this.refreshContents();
      } else {
        this.markDirtyIfAttached();
      }
      return true;
    }

    if (
      message.type !== 'listContents' &&
      message.type !== 'refreshContents' &&
      message.type !== 'resolveFileIcon' &&
      message.type !== 'openUrlSettings' &&
      message.type !== 'focusConnection' &&
      message.type !== 'reconnect' &&
      message.type !== 'workspaceNewFile' &&
      message.type !== 'workspaceNewFolder' &&
      message.type !== 'remoteAction'
    ) {
      return false;
    }

    try {
      if (message.type === 'listContents') {
        await this.listContents(message.path);
        return true;
      }

      if (message.type === 'refreshContents') {
        this.options.probes.invalidate();
        await this.refreshContents();
        return true;
      }

      if (message.type === 'resolveFileIcon') {
        await this.handleResolveFileIcon(message);
        return true;
      }

      if (message.type === 'openUrlSettings') {
        await vscode.commands.executeCommand('kaggleConnector.setServerUrl');
        return true;
      }

      if (message.type === 'focusConnection') {
        await vscode.commands.executeCommand('kaggleConnector.connection.focus');
        return true;
      }

      if (message.type === 'reconnect') {
        await vscode.commands.executeCommand('kaggleConnector.saveAndConnect');
        return true;
      }

      if (message.type === 'workspaceNewFile') {
        this.startInlineCreate(false);
        return true;
      }

      if (message.type === 'workspaceNewFolder') {
        this.startInlineCreate(true);
        return true;
      }

      if (message.type === 'remoteAction') {
        await this.handleRemoteAction(message);
        return true;
      }
    } catch (error) {
      this.options.log(t('wsWv.msgFailedLog', { error: describeError(error) }));
      void vscode.window.showErrorMessage(t('rws.opFailedPrompt', { error: shortError(error) }));
    }

    return true;
  }

  dispose(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
  }

  private async handleRemoteAction(message: RemoteActionMessage): Promise<void> {
    const items = resolveActionItems(message);
    const parent = normalizeRemotePath(message.parent ?? '');

    if (message.action === 'newFolder' || message.action === 'newFile') {
      await this.options.service.createEntry(
        parent,
        message.action === 'newFolder',
        message.newName
      );
      return;
    }

    if (message.action === 'paste') {
      const targetDir = normalizeRemotePath(message.targetDir ?? '');
      const isCut = message.clipboardMode === 'cut';
      const ok = await this.options.service.transferItems(
        items,
        targetDir,
        isCut ? 'move' : 'copy'
      );
      if (ok && isCut) {
        await this.post({ type: 'clearClipboard' });
      }
      return;
    }

    if (message.action === 'move') {
      const targetDir = normalizeRemotePath(message.targetDir ?? '');
      await this.options.service.transferItems(items, targetDir, 'move');
      return;
    }

    if (items.length === 0) {
      void vscode.window.showErrorMessage(t('wsWv.jupyterRootUnsupported'));
      return;
    }

    if (message.action === 'open') {
      await this.options.service.openItems(items);
      return;
    }

    if (message.action === 'download') {
      await this.options.service.downloadItems(items);
      return;
    }

    if (message.action === 'delete') {
      await this.options.service.deleteItems(items);
      return;
    }

    if (message.action === 'rename') {
      await this.options.service.renameItem(items[0], message.newName);
    }
  }

  private async refreshAfterMutation(
    invalidate: readonly string[],
    parents: readonly string[]
  ): Promise<void> {
    const paths = [...new Set(invalidate.map((item) => normalizeRemotePath(item)))].filter(
      (item) => item !== ''
    );
    if (paths.length > 0) {
      await this.post({ type: 'treeMutation', invalidate: paths });
    }

    const uniqueParents = [...new Set(parents.map((item) => normalizeRemotePath(item)))];
    for (const parent of uniqueParents) {
      await this.listContents(parent);
    }
  }

  private async listContents(path: string): Promise<void> {
    const generation = this.contentsGeneration;
    const url = await this.options.loadUrl();
    if (!url) {
      this.options.connectionState.syncUrl('');
      await this.post({ type: 'contentsEmpty', reason: 'no-url' });
      return;
    }

    if (this.options.connectionState.manuallyDisconnected) {
      await this.post({ type: 'contentsEmpty', reason: 'disconnected' });
      return;
    }

    try {
      await this.iconResolver.ensureLoaded();
      await this.sendIconTheme();
      const entries = await this.options.clientFactory(url).listDirectory(path);
      if (generation !== this.contentsGeneration) {
        return;
      }
      const decorated = await this.decorateEntries(entries);
      await this.post({
        type: 'listing',
        path,
        entries: decorated.entries,
        icons: decorated.icons
      });
    } catch (error) {
      if (isConnectionError(error)) {
        this.options.connectionState.markDisconnected();
        this.options.probes.invalidate();
      }
      if (generation !== this.contentsGeneration) {
        return;
      }
      await this.post({ type: 'listingError', path, message: shortError(error) });
    }
  }

  private async decorateEntries(entries: JupyterContentsEntry[]): Promise<{
    entries: Array<JupyterContentsEntry & { iconKey?: string }>;
    icons: Record<string, ResolvedIcon>;
  }> {
    const light = isLightColorTheme();
    const icons: Record<string, ResolvedIcon> = {};

    const decorated = await Promise.all(
      entries.map(async (entry) => {
        // Folders are rendered with a chevron only, so skip folder icons.
        if (entry.type === 'directory') {
          return { ...entry };
        }

        const reference = await this.iconResolver.resolveFile(entry.name, light);
        if (reference && !this.sentIconKeys.has(reference.key)) {
          this.sentIconKeys.add(reference.key);
          icons[reference.key] = reference.icon;
        }

        return { ...entry, iconKey: reference?.key };
      })
    );

    return { entries: decorated, icons };
  }

  private async sendIconTheme(): Promise<void> {
    if (this.iconThemeSent) {
      return;
    }
    this.iconThemeSent = true;
    const defaultFile = await this.iconResolver.resolveDefaultFile(isLightColorTheme());
    if (defaultFile) {
      this.sentIconKeys.add(defaultFile.key);
    }
    await this.post({
      type: 'iconTheme',
      fonts: this.iconResolver.getFonts(),
      defaultFileIconKey: defaultFile?.key,
      defaultFileIcon: defaultFile?.icon
    });
  }

  private async handleResolveFileIcon(message: ResolveFileIconMessage): Promise<void> {
    const trimmed = typeof message.name === 'string' ? message.name.trim() : '';
    const light = isLightColorTheme();
    const reference = trimmed
      ? await this.iconResolver.resolveFile(trimmed, light)
      : await this.iconResolver.resolveDefaultFile(light);
    let icon: ResolvedIcon | undefined;
    if (reference && !this.sentIconKeys.has(reference.key)) {
      this.sentIconKeys.add(reference.key);
      icon = reference.icon;
    }
    await this.post({
      type: 'resolvedFileIcon',
      requestId: message.requestId,
      name: trimmed,
      iconKey: reference?.key,
      icon
    });
  }

  private async post(message: unknown): Promise<void> {
    await this.webview?.postMessage(message);
  }
}

/**
 * Standalone Explorer WebviewView provider for `kaggleConnector.workspace`.
 */
export class WorkspaceViewProvider
  implements vscode.WebviewViewProvider, vscode.Disposable
{
  static readonly viewType = WORKSPACE_VIEW_IDS.explorer;

  readonly controller: WorkspaceViewController;

  constructor(private readonly options: WorkspaceControllerOptions) {
    this.controller = new WorkspaceViewController(options);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.controller.attach(view.webview);
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.options.extensionUri, 'media')]
    };
    view.webview.onDidReceiveMessage((message: unknown) => {
      void this.controller.handleMessage(message);
    });
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        this.controller.onBecameVisible();
      }
    });
    view.onDidDispose(() => {
      this.controller.detach(view.webview);
    });
    view.webview.html = this.html(view.webview);
    if (this.options.isActiveLocation()) {
      void this.controller.refreshContents();
    }
  }

  dispose(): void {
    this.controller.dispose();
  }

  private html(webview: vscode.Webview): string {
    const stylePath = vscode.Uri.joinPath(this.options.extensionUri, 'media', 'workspace.css');
    const styleUri = webview.asWebviewUri(stylePath);
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.options.extensionUri, 'media', 'workspace.js')
    );
    const nonce = createCspNonce();
    const csp = [
      "default-src 'none'",
      `style-src 'nonce-${nonce}' ${webview.cspSource}`,
      `script-src ${webview.cspSource}`,
      'img-src data:',
      'font-src data:'
    ].join('; ');
    const styleTag = renderWebviewStyleTag(stylePath.fsPath, styleUri.toString(), nonce);

    const locale = getLocale();
    return `<!DOCTYPE html>
<html lang="${locale}">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  ${styleTag}
  <title>Kaggle Workspace</title>
</head>
<body data-location="explorer">
  <div id="app" class="app">
    <div class="contents-scroll">
      <div id="contentsBody" class="contents-body" role="tree" aria-multiselectable="true" aria-label="${t('wv.workspace.treeAria')}"></div>
      <div id="contentsScrollbar" class="custom-scrollbar" aria-hidden="true">
        <div id="contentsScrollbarThumb" class="custom-scrollbar-thumb"></div>
      </div>
    </div>
  </div>

  <div id="contextMenu" class="context-menu hidden" role="menu" aria-label="${t('wv.drawer.contextMenuAria')}" tabindex="-1"></div>
  <div id="renameError" class="rename-error hidden" role="alert"></div>

  <script src="${scriptUri}"></script>
</body>
</html>`;
  }
}

export interface WorkspaceViewHostOptions
  extends Omit<WorkspaceControllerOptions, 'location' | 'isActiveLocation'> {
  getLocation: () => WorkspaceLocation;
}

/**
 * Coordinates the Explorer WebviewView (`kaggleConnector.workspace`) and the
 * embedded workspace controller inside `kaggleConnector.connection` so only
 * the active location performs network refreshes while the inactive one is
 * marked dirty and refreshes on demand when switched back.
 */
export class WorkspaceViewHost implements vscode.Disposable {
  readonly explorer: WorkspaceViewProvider;
  readonly embedded: WorkspaceViewController;

  constructor(private readonly options: WorkspaceViewHostOptions) {
    this.explorer = new WorkspaceViewProvider({
      ...options,
      location: 'explorer',
      isActiveLocation: () => this.options.getLocation() === 'explorer'
    });
    this.embedded = new WorkspaceViewController({
      ...options,
      location: 'sidebar',
      isActiveLocation: () => this.options.getLocation() === 'sidebar'
    });
  }

  private active(): WorkspaceViewController {
    return this.options.getLocation() === 'sidebar'
      ? this.embedded
      : this.explorer.controller;
  }

  private inactive(): WorkspaceViewController {
    return this.options.getLocation() === 'sidebar'
      ? this.explorer.controller
      : this.embedded;
  }

  syncLocale(locale: SupportedLocale = getLocale()): void {
    this.explorer.controller.syncLocale(locale);
    this.embedded.syncLocale(locale);
  }

  invalidateIconTheme(): void {
    this.explorer.controller.invalidateIconTheme();
    this.embedded.invalidateIconTheme();
  }

  scheduleRefresh(delayMs = 600): void {
    this.inactive().markDirtyIfAttached();
    this.active().scheduleRefresh(delayMs);
  }

  startInlineCreate(isDirectory: boolean): void {
    this.active().startInlineCreate(isDirectory);
  }

  async handleMutationHint(hint?: RemoteMutationHint): Promise<void> {
    this.inactive().markDirtyIfAttached();
    await this.active().handleMutationHint(hint);
  }

  async refreshContents(): Promise<void> {
    this.inactive().markDirtyIfAttached();
    await this.active().refreshContents();
  }

  onLocationChanged(): void {
    this.inactive().markDirtyIfAttached();
    void this.active().refreshIfAttached();
  }

  dispose(): void {
    this.explorer.dispose();
    this.embedded.dispose();
  }
}

function resolveActionItems(message: RemoteActionMessage): RemoteSelectionItem[] {
  if (Array.isArray(message.items) && message.items.length > 0) {
    const resolved: RemoteSelectionItem[] = [];
    for (const item of message.items) {
      if (!item || typeof item.path !== 'string') {
        continue;
      }
      const normalized = normalizeRemotePath(item.path);
      if (!normalized) {
        continue;
      }
      resolved.push({
        path: normalized,
        entryType: item.entryType,
        entrySize: typeof item.entrySize === 'number' ? item.entrySize : undefined,
        isRoot: Boolean(item.isRoot)
      });
    }
    return resolved;
  }

  const single = normalizeRemotePath(message.path ?? '');
  if (!single) {
    return [];
  }
  return [
    {
      path: single,
      entryType: message.entryType,
      entrySize: message.entrySize,
      isRoot: Boolean(message.isRoot)
    }
  ];
}
