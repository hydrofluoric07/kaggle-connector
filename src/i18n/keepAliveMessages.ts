import { formatMessage, getLocale, type SupportedLocale } from '../core/i18n';

const enKeepAlive = {
  'log.kernelBusy':
    '[Keep-Alive] Kaggle session activity refreshed ({time}, {session} is busy, skipped heartbeat)',
  'log.kernelStale':
    '[Keep-Alive] Sent silent heartbeat on {session}, but kernel last_activity did not advance ({time}, kernel last_activity: {transition})',
  'log.kernelRefreshed':
    '[Keep-Alive] Kaggle session activity refreshed ({time}, reused {session}, kernel last_activity: {transition})',
  'log.kernelUnconfirmed':
    '[Keep-Alive] Kaggle session activity refreshed ({time}, reused {session}, server did not return last_activity)',
  'log.restStale':
    '[Keep-Alive] Connection alive, but server last_activity did not advance ({time}, tried /api/kernels and /api/contents, last_activity={lastActivity})',
  'log.restRefreshed':
    '[Keep-Alive] Kaggle session activity refreshed ({time}, endpoint={endpoint}, last_activity={lastActivity})',
  'log.restUnconfirmed':
    '[Keep-Alive] Kaggle session activity refreshed ({time}, server did not return last_activity)',
  'log.expired': '[Keep-Alive] Kaggle session expired; keep-alive paused: {error}',
  'log.networkError': '[Keep-Alive] Keep-alive request failed: {error}',
  'log.execError': '[Keep-Alive] Keep-alive error: {error}',
  'error.expired': 'Session expired',
  'error.network': 'Network error',
  'tooltip.disabled': 'Auto Keep-Alive: Off',
  'tooltip.expired': 'Auto Keep-Alive: Session expired at last check ({time})',
  'tooltip.waiting': 'Auto Keep-Alive: On (every {minutes} min, starts after connecting)',
  'tooltip.running': 'Auto Keep-Alive: On (every {minutes} min) · Checking session activity...',
  'tooltip.kernelBusy':
    'Auto Keep-Alive: On (every {minutes} min) · Last check {time} (primary kernel busy, skipped heartbeat)',
  'tooltip.kernelRefreshed':
    'Auto Keep-Alive: On (every {minutes} min) · Last success {time} (primary kernel activity refreshed)',
  'tooltip.refreshed':
    'Auto Keep-Alive: On (every {minutes} min) · Last success {time} (activity refresh confirmed)',
  'tooltip.unconfirmed':
    'Auto Keep-Alive: On (every {minutes} min) · Last success {time} (connection alive)',
  'tooltip.stale':
    'Auto Keep-Alive: On (every {minutes} min) · Last check {time} (alive, but server activity timestamp unchanged)',
  'tooltip.networkError':
    'Auto Keep-Alive: On (every {minutes} min) · Last check {time} hit a network error, will retry automatically',
  'tooltip.scheduled': 'Auto Keep-Alive: On (every {minutes} min) · Next ping around {time}',
  'tooltip.enabled': 'Auto Keep-Alive: On (every {minutes} min)',
  'ui.label': 'Auto Keep-Alive',
  'ui.helpAria': 'Auto Keep-Alive help',
  'ui.helpText': 'Keep the Kaggle session alive in the background on the configured interval.',
  'ui.intervalAria': 'Keep-alive interval (minutes)',
  'ui.unit': 'min',
  'ui.switchTitle': 'Enable or disable session auto keep-alive',
  'ui.switchAria': 'Auto keep-alive toggle'
} as const;

export type KeepAliveMessageKey = keyof typeof enKeepAlive;

const zhCNKeepAlive: Record<KeepAliveMessageKey, string> = {
  'log.kernelBusy':
    '[保活] Kaggle 会话活跃时间已刷新 ({time}，{session} 正在运行，跳过心跳)',
  'log.kernelStale':
    '[保活] 已在 {session} 执行静默心跳，但内核 last_activity 未刷新 ({time}，kernel last_activity: {transition})',
  'log.kernelRefreshed':
    '[保活] Kaggle 会话活跃时间已刷新 ({time}，复用 {session}，kernel last_activity: {transition})',
  'log.kernelUnconfirmed':
    '[保活] Kaggle 会话活跃时间已刷新 ({time}，复用 {session}，服务端未返回 last_activity)',
  'log.restStale':
    '[保活] 连接存活，但服务端 last_activity 未刷新 ({time}，已尝试 /api/kernels 与 /api/contents，last_activity={lastActivity})',
  'log.restRefreshed':
    '[保活] Kaggle 会话活跃时间已刷新 ({time}，接口={endpoint}，last_activity={lastActivity})',
  'log.restUnconfirmed':
    '[保活] Kaggle 会话活跃时间已刷新 ({time}，服务端未返回 last_activity)',
  'log.expired': '[保活] Kaggle 会话已失效，已暂停保活: {error}',
  'log.networkError': '[保活] 保活请求异常: {error}',
  'log.execError': '[保活] 保活执行异常: {error}',
  'error.expired': '会话已过期',
  'error.network': '网络错误',
  'tooltip.disabled': '自动保活：已关闭',
  'tooltip.expired': '自动保活：上次检查 {time} 检测到会话已失效',
  'tooltip.waiting': '自动保活：已开启（每 {minutes} 分钟，连接后自动启动）',
  'tooltip.running': '自动保活：已开启（每 {minutes} 分钟）· 正在检查会话活跃状态…',
  'tooltip.kernelBusy':
    '自动保活：已开启（每 {minutes} 分钟）· 上次检查 {time}（主内核运行中，跳过心跳）',
  'tooltip.kernelRefreshed':
    '自动保活：已开启（每 {minutes} 分钟）· 上次成功 {time}（已刷新主内核活跃时间）',
  'tooltip.refreshed':
    '自动保活：已开启（每 {minutes} 分钟）· 上次成功 {time}（已确认活跃时间刷新）',
  'tooltip.unconfirmed':
    '自动保活：已开启（每 {minutes} 分钟）· 上次成功 {time}（连接存活）',
  'tooltip.stale':
    '自动保活：已开启（每 {minutes} 分钟）· 上次检查 {time}（连接存活，但服务端活跃时间未刷新）',
  'tooltip.networkError':
    '自动保活：已开启（每 {minutes} 分钟）· 上次检查 {time} 遇网络异常，将自动重试',
  'tooltip.scheduled': '自动保活：已开启（每 {minutes} 分钟）· 下次保活约 {time}',
  'tooltip.enabled': '自动保活：已开启（每 {minutes} 分钟）',
  'ui.label': '自动保活',
  'ui.helpAria': '自动保活说明',
  'ui.helpText': '按设定间隔后台保活',
  'ui.intervalAria': '保活间隔（分钟）',
  'ui.unit': '分钟',
  'ui.switchTitle': '开启或关闭会话自动保活',
  'ui.switchAria': '自动保活开关'
};

const keepAliveCatalogs: Record<SupportedLocale, Record<KeepAliveMessageKey, string>> = {
  en: enKeepAlive,
  'zh-CN': zhCNKeepAlive
};

export function tKeepAlive(
  key: KeepAliveMessageKey,
  params?: Record<string, string | number | undefined>,
  locale: SupportedLocale = getLocale()
): string {
  const template = keepAliveCatalogs[locale]?.[key] ?? enKeepAlive[key];
  return formatMessage(template, params);
}
