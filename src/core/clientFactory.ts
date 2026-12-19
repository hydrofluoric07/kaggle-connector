import { JupyterClient } from '../client';
import type { ProjectSettings } from './projects';

export function normalizeProxyValue(raw?: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'off') {
    return '';
  }
  return trimmed;
}

export function resolveStandaloneProxy(target: URL, projectProxy?: string): string | undefined {
  const explicit = normalizeProxyValue(projectProxy);
  if (explicit) {
    return explicit;
  }
  return environmentProxy(target);
}

export function describeProxySource(
  target: URL | undefined,
  hasProjectProxy: boolean
): 'project' | 'env' | 'direct' {
  if (hasProjectProxy) {
    return 'project';
  }
  if (target && environmentProxy(target)) {
    return 'env';
  }
  return 'direct';
}

export function projectClient(
  url: string,
  settings: ProjectSettings,
  proxy = environmentProxy(new URL(url))
) {
  return new JupyterClient(url, { timeoutMs: settings.requestTimeoutMs, proxy });
}

export function environmentProxy(target: URL): string | undefined {
  if (['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)) return undefined;
  const environment =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    '';
  const environmentNoProxy = process.env.NO_PROXY || process.env.no_proxy || '';
  if (environment.trim() && !isNoProxy(target.hostname, environmentNoProxy)) {
    return environment.trim();
  }

  return undefined;
}

export function isNoProxy(hostname: string, noProxy: string): boolean {
  if (!noProxy.trim()) {
    return false;
  }

  const host = hostname.toLowerCase().replace(/:\d+$/, '');
  for (const rawEntry of noProxy.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) {
      continue;
    }
    if (entry === '*') {
      return true;
    }
    const suffix = entry.replace(/:\d+$/, '').replace(/^\./, '');
    if (host === suffix || host.endsWith(`.${suffix}`)) {
      return true;
    }
  }
  return false;
}
