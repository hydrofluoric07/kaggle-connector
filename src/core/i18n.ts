import { en, type MessageKey } from '../i18n/en';
import { zhCN } from '../i18n/zh-CN';

export type SupportedLocale = 'en' | 'zh-CN';
export type LanguageSetting = 'auto' | SupportedLocale;
export type { MessageKey };

export const SUPPORTED_LOCALES: readonly SupportedLocale[] = ['en', 'zh-CN'];

const SIMPLIFIED_CHINESE_RE = /^zh(?:-(?:cn|hans|sg)(?:-|$)|$)/;

export function normalizeLanguageSetting(raw: unknown): LanguageSetting {
  if (raw === 'auto' || raw === 'en' || raw === 'zh-CN') {
    return raw;
  }
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase().replace(/_/g, '-');
    if (normalized === 'en' || normalized.startsWith('en-')) {
      return 'en';
    }
    if (SIMPLIFIED_CHINESE_RE.test(normalized)) {
      return 'zh-CN';
    }
  }
  return 'auto';
}

export function resolveLocale(setting: LanguageSetting, hostLanguage?: string): SupportedLocale {
  if (setting === 'en') {
    return 'en';
  }
  if (setting === 'zh-CN') {
    return 'zh-CN';
  }
  if (typeof hostLanguage === 'string' && hostLanguage.trim()) {
    const normalized = hostLanguage.trim().toLowerCase().replace(/_/g, '-');
    if (SIMPLIFIED_CHINESE_RE.test(normalized)) {
      return 'zh-CN';
    }
  }
  return 'en';
}

export function detectEnvironmentLocale(): SupportedLocale {
  const override = process.env.KAGGLE_CONNECTOR_LANG;
  if (override && override.trim()) {
    return resolveLocale(normalizeLanguageSetting(override), override);
  }
  return 'en';
}

let currentLocale: SupportedLocale = detectEnvironmentLocale();
const listeners = new Set<(locale: SupportedLocale) => void>();

export function getLocale(): SupportedLocale {
  return currentLocale;
}

export function setLocale(locale: SupportedLocale): boolean {
  if (currentLocale === locale) {
    return false;
  }
  currentLocale = locale;
  for (const listener of listeners) {
    listener(locale);
  }
  return true;
}

export function onLocaleChange(listener: (locale: SupportedLocale) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function formatMessage(
  template: string,
  params?: Record<string, string | number | undefined>
): string {
  if (!params) {
    return template;
  }
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (full, key: string) => {
    const val = params[key];
    return val === undefined ? full : String(val);
  });
}

const catalogs: Record<SupportedLocale, Record<MessageKey, string>> = {
  en,
  'zh-CN': zhCN
};

export function t(
  key: MessageKey,
  params?: Record<string, string | number | undefined>
): string {
  const template = catalogs[currentLocale]?.[key] ?? en[key];
  return formatMessage(template, params);
}

export function tFor(
  locale: SupportedLocale,
  key: MessageKey,
  params?: Record<string, string | number | undefined>
): string {
  const template = catalogs[locale]?.[key] ?? en[key];
  return formatMessage(template, params);
}
