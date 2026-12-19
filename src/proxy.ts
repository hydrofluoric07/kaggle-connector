import { environmentProxy, isNoProxy } from './core/clientFactory';
import * as vscode from 'vscode';
import { getProxySetting } from './config';

/**
 * Resolve the proxy for a target URL:
 * 1. kaggleConnector.proxy
 * 2. VS Code http.proxy (honoring http.noProxy)
 * 3. HTTPS_PROXY / HTTP_PROXY environment variables
 */
export function resolveProxy(target: URL): string | undefined {
  const explicit = getProxySetting().trim();
  if (explicit && explicit.toLowerCase() !== 'off') {
    return explicit;
  }

  const httpConfig = vscode.workspace.getConfiguration('http');
  const configured = (httpConfig.get<string>('proxy', '') ?? '').trim();
  const noProxy = httpConfig.get<string>('noProxy', '') ?? '';
  if (
    configured &&
    configured.toLowerCase() !== 'off' &&
    !isNoProxy(target.hostname, noProxy)
  ) {
    return configured;
  }

  return environmentProxy(target);
}
