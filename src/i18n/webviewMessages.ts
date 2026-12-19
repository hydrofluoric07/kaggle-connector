import { getLocale, tFor, type SupportedLocale } from '../core/i18n';
import { tKeepAlive } from './keepAliveMessages';

export function getConnectionWebviewStrings(
  locale: SupportedLocale = getLocale()
): Record<string, string> {
  const s = (key: Parameters<typeof tFor>[1], params?: Record<string, string | number>) =>
    tFor(locale, key, params);

  const strings: Record<string, string> = {
    // Static DOM keys (data-i18n / data-i18n-title / data-i18n-placeholder / data-i18n-aria-label)
    'aria.connectionSettings': s('wv.aria.connectionSettings'),
    'projectError.title': s('wv.projectError.title'),
    'projectError.openConfig': s('wv.projectError.openConfig'),
    'projectError.retry': s('wv.projectError.retry'),
    'metrics.cardAria': s('wv.metrics.cardAria'),
    'drawer.sync': s('cwd.label'),
    'drawer.syncHelp': s('cwd.help'),
    'metrics.title': s('wv.metrics.title'),
    'metrics.disabled': s('wv.metrics.disabled'),
    'metrics.disconnected': s('wv.metrics.disconnected'),
    'metrics.connected': s('wv.metrics.connected'),
    'metrics.error': s('wv.metrics.error'),
    'metrics.errorDot': s('wv.metrics.errorDot'),
    'metrics.loading': s('wv.metrics.loading'),
    'metrics.loadingDot': s('wv.metrics.loadingDot'),
    'metrics.refreshTitle': s('wv.metrics.refreshTitle'),
    'metrics.notConnectedSession': s('wv.metrics.notConnectedSession'),
    'metrics.collectFailed': s('wv.metrics.collectFailed'),
    'metrics.unknownError': s('wv.metrics.unknownError'),
    'metrics.manualHint': s('wv.metrics.manualHint'),
    'metrics.collecting': s('wv.metrics.collecting'),
    'metrics.quota': s('wv.metrics.quota'),
    'metrics.cpuPending': s('wv.metrics.cpuPending'),
    'metrics.ramAnon': s('wv.metrics.ramAnon'),
    'metrics.ramCache': s('wv.metrics.ramCache'),
    'metrics.ramPending': s('wv.metrics.ramPending'),
    'metrics.gpuUtil': s('wv.metrics.gpuUtil'),
    'metrics.gpuVram': s('wv.metrics.gpuVram'),
    'metrics.tpuEnabled': s('wv.metrics.tpuEnabled'),
    'metrics.tpuTip': s('wv.metrics.tpuTip'),
    'metrics.noGpu': s('wv.metrics.noGpu'),
    'metrics.mountPath': s('wv.metrics.mountPath'),
    'metrics.diskLabel': s('wv.metrics.diskLabel'),
    'metrics.diskPending': s('wv.metrics.diskPending'),
    'metrics.startedAt': s('wv.metrics.startedAt'),
    'metrics.activeKernels': s('wv.metrics.activeKernels'),
    'metrics.durationLabel': s('wv.metrics.durationLabel'),
    'metrics.durationUnavailable': s('wv.metrics.durationUnavailable'),
    'metrics.refreshError': s('wv.metrics.refreshError'),
    'metrics.updatedAt': s('wv.metrics.updatedAt'),

    'form.urlHelpAria': s('wv.form.urlHelpAria'),
    'form.helpTitle': s('wv.form.helpTitle'),
    'form.remoteDirLabel': s('wv.form.remoteDirLabel'),
    'form.remoteDirHelpAria': s('wv.form.remoteDirHelpAria'),
    'form.remoteDirPlaceholder': s('wv.form.remoteDirPlaceholder'),
    'form.connect': s('common.connect'),
    'form.test': s('wv.form.test'),
    'form.disconnect': s('common.disconnect'),
    'form.connecting': s('wv.form.connecting'),
    'form.disconnecting': s('wv.form.disconnecting'),
    'form.projectBlockedTitle': s('wv.form.projectBlockedTitle'),
    'form.disconnectTitle': s('wv.form.disconnectTitle'),
    'form.connectTitle': s('wv.form.connectTitle'),

    'sashAria': s('wv.sashAria'),
    'workspace.newFileTitle': s('wv.workspace.newFileTitle'),
    'workspace.newFileAria': s('wv.workspace.newFileAria'),
    'workspace.newFolderTitle': s('wv.workspace.newFolderTitle'),
    'workspace.newFolderAria': s('wv.workspace.newFolderAria'),
    'workspace.refreshTitle': s('wv.workspace.refreshTitle'),
    'workspace.treeAria': s('wv.workspace.treeAria'),

    'drawer.aria': s('wv.drawer.aria'),
    'drawer.title': s('wv.drawer.title'),
    'drawer.closeTitle': s('wv.drawer.closeTitle'),
    'drawer.sectionWorkspaceAria': s('wv.drawer.sectionWorkspaceAria'),
    'drawer.languageLabel': s('wv.drawer.languageLabel'),
    'drawer.languageAria': s('wv.drawer.languageAria'),
    'drawer.languageAuto': s('wv.drawer.languageAuto'),
    'drawer.pathModeLabel': s('wv.drawer.pathModeLabel'),
    'drawer.pathModeHelpAria': s('wv.drawer.pathModeHelpAria'),
    'drawer.pathModeRelative': s('wv.drawer.pathModeRelative'),
    'drawer.pathModeBasename': s('wv.drawer.pathModeBasename'),
    'drawer.workspaceLocationLabel': s('wv.drawer.workspaceLocationLabel'),
    'drawer.workspaceLocationHelpAria': s('wv.drawer.workspaceLocationHelpAria'),
    'drawer.locationSidebar': s('wv.drawer.locationSidebar'),
    'drawer.locationExplorer': s('wv.drawer.locationExplorer'),
    'drawer.sectionMetricsAria': s('wv.drawer.sectionMetricsAria'),
    'drawer.statusMonitorLabel': s('wv.drawer.statusMonitorLabel'),
    'drawer.statusMonitorHelpAria': s('wv.drawer.statusMonitorHelpAria'),
    'drawer.refreshIntervalAria': s('wv.drawer.refreshIntervalAria'),
    'drawer.refreshOff': s('wv.drawer.refreshOff'),
    'drawer.refreshManual': s('wv.drawer.refreshManual'),
    'drawer.refreshEvery': s('wv.drawer.refreshEvery'),
    'drawer.refreshEvery5': s('wv.drawer.refreshEvery', { seconds: 5 }),
    'drawer.refreshEvery10': s('wv.drawer.refreshEvery', { seconds: 10 }),
    'drawer.refreshEvery15': s('wv.drawer.refreshEvery', { seconds: 15 }),
    'drawer.refreshEvery30': s('wv.drawer.refreshEvery', { seconds: 30 }),
    'drawer.refreshEvery60': s('wv.drawer.refreshEvery', { seconds: 60 }),
    'drawer.sidebarShow': s('wv.drawer.sidebarShow'),
    'drawer.sidebarShowAria': s('wv.drawer.sidebarShowAria'),
    'drawer.statusBarShow': s('wv.drawer.statusBarShow'),
    'drawer.statusBarShowAria': s('wv.drawer.statusBarShowAria'),
    'drawer.metricDisk': s('wv.drawer.metricDisk'),
    'drawer.metricDuration': s('wv.drawer.metricDuration'),

    'drawer.sectionMcpAria': s('wv.drawer.sectionMcpAria'),
    'drawer.mcpHelpAria': s('wv.drawer.mcpHelpAria'),
    'drawer.mcpSwitchTitle': s('wv.drawer.mcpSwitchTitle'),
    'drawer.mcpSwitchAria': s('wv.drawer.mcpSwitchAria'),
    'drawer.mcpPermLabel': s('wv.drawer.mcpPermLabel'),
    'drawer.mcpPermAria': s('wv.drawer.mcpPermAria'),
    'drawer.mcpPermReadOnly': s('wv.drawer.mcpPermReadOnly'),
    'drawer.mcpPermReadOnlyHint': s('wv.drawer.mcpPermReadOnlyHint'),
    'drawer.mcpPermReadWrite': s('wv.drawer.mcpPermReadWrite'),
    'drawer.mcpPermReadWriteHint': s('wv.drawer.mcpPermReadWriteHint'),
    'drawer.mcpPermFull': s('wv.drawer.mcpPermFull'),
    'drawer.mcpPermFullHint': s('wv.drawer.mcpPermFullHint'),
    'drawer.mcpOutsideTitle': s('wv.drawer.mcpOutsideTitle'),
    'drawer.mcpOutsideTooltip': s('wv.drawer.mcpOutsideTooltip'),
    'drawer.mcpOutsideSub': s('wv.drawer.mcpOutsideSub'),
    'drawer.mcpOutsideAria': s('wv.drawer.mcpOutsideAria'),
    'drawer.mcpCodeTitle': s('wv.drawer.mcpCodeTitle'),
    'drawer.mcpCodeTooltip': s('wv.drawer.mcpCodeTooltip'),
    'drawer.mcpCodeSub': s('wv.drawer.mcpCodeSub'),
    'drawer.mcpCodeAria': s('wv.drawer.mcpCodeAria'),
    'drawer.mcpFormatLabel': s('wv.drawer.mcpFormatLabel'),
    'drawer.mcpFormatAria': s('wv.drawer.mcpFormatAria'),
    'drawer.mcpFormatGeneric': s('wv.drawer.mcpFormatGeneric'),
    'drawer.mcpFormatClaudeCli': s('wv.drawer.mcpFormatClaudeCli'),
    'drawer.mcpCopyBtn': s('wv.drawer.mcpCopyBtn'),
    'drawer.mcpCopiedBtn': s('wv.drawer.mcpCopiedBtn'),
    'drawer.contextMenuAria': s('wv.drawer.contextMenuAria'),

    'help.url': s('wv.help.url'),
    'help.remoteDir': s('wv.help.remoteDir'),
    'help.pathMode': s('wv.help.pathMode'),
    'help.workspaceLocation': s('wv.help.workspaceLocation'),
    'help.statusMonitor': s('wv.help.statusMonitor'),
    'help.mcp': s('wv.help.mcp')
  };

  if (process.env.KC_KEEP_ALIVE !== '0') {
    strings['keepAlive.label'] = tKeepAlive('ui.label', undefined, locale);
    strings['keepAlive.helpAria'] = tKeepAlive('ui.helpAria', undefined, locale);
    strings['keepAlive.helpText'] = tKeepAlive('ui.helpText', undefined, locale);
    strings['keepAlive.intervalAria'] = tKeepAlive('ui.intervalAria', undefined, locale);
    strings['keepAlive.unit'] = tKeepAlive('ui.unit', undefined, locale);
    strings['keepAlive.switchTitle'] = tKeepAlive('ui.switchTitle', undefined, locale);
    strings['keepAlive.switchAria'] = tKeepAlive('ui.switchAria', undefined, locale);
  }

  return strings;
}

export function getWorkspaceWebviewStrings(
  locale: SupportedLocale = getLocale()
): Record<string, string> {
  const s = (key: Parameters<typeof tFor>[1]) => tFor(locale, key);
  return {
    'menu.open': s('wsWv.menu.open'),
    'menu.download': s('wsWv.menu.download'),
    'menu.cut': s('wsWv.menu.cut'),
    'menu.copy': s('wsWv.menu.copy'),
    'menu.paste': s('wsWv.menu.paste'),
    'menu.rename': s('wsWv.menu.rename'),
    'menu.delete': s('wsWv.menu.delete'),
    'menu.refresh': s('wsWv.menu.refresh'),
    'menu.newFolder': s('wsWv.menu.newFolder'),
    'menu.newFile': s('wsWv.menu.newFile'),
    'err.needFolderName': s('wsWv.err.needFolderName'),
    'err.needFileName': s('wsWv.err.needFileName'),
    'err.nameEmpty': s('wsWv.err.nameEmpty'),
    'err.nameInvalid': s('wsWv.err.nameInvalid'),
    'err.nameSlash': s('wsWv.err.nameSlash'),
    'err.exists': s('wsWv.err.exists'),
    'aria.rename': s('wsWv.aria.rename'),
    'aria.newFolder': s('wsWv.aria.newFolder'),
    'aria.newFile': s('wsWv.aria.newFile'),
    'loading': s('wsWv.loading'),
    'empty': s('wsWv.empty'),
    'noUrl': s('wsWv.noUrl'),
    'disconnected': s('wsWv.disconnected'),
    'btn.setUrl': s('wsWv.btn.setUrl'),
    'btn.reconnect': s('wsWv.btn.reconnect'),
    'btn.openSettings': s('wsWv.btn.openSettings'),
    'btn.retry': s('common.retry'),
    'loadDirFailed': s('wsWv.loadDirFailed'),
    'loadFailed': s('wsWv.loadFailed'),
    'treeAria': s('wv.workspace.treeAria'),
    'contextMenuAria': s('wv.drawer.contextMenuAria')
  };
}
