import * as crypto from 'node:crypto';
import * as fs from 'node:fs';

/** Generate a per-render cryptographic nonce for Webview CSP style tags. */
export function createCspNonce(): string {
  return crypto.randomBytes(16).toString('base64');
}

/** Prevent embedded CSS content from prematurely closing a `<style>` element. */
export function escapeInlineStyle(css: string): string {
  return css.replace(/<\/style/gi, '<\\/style');
}

/**
 * Synchronously inline a local stylesheet into a nonce-protected `<style>` tag
 * so VS Code Webviews paint with complete styles on the very first frame (zero
 * FOUC). Falls back to `<link rel="stylesheet">` if the file cannot be read.
 */
export function renderWebviewStyleTag(
  filePath: string,
  fallbackHref: string,
  nonce: string
): string {
  try {
    const css = fs.readFileSync(filePath, 'utf8');
    return `<style nonce="${nonce}">\n${escapeInlineStyle(css)}\n</style>`;
  } catch {
    return `<link rel="stylesheet" href="${fallbackHref}">`;
  }
}
