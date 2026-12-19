import { getLocale, t } from './i18n';
import { redactSensitiveUrls } from './url';
export type ErrorKind =
  | 'auth'
  | 'forbidden'
  | 'notFound'
  | 'badRequest'
  | 'tooLarge'
  | 'server'
  | 'gateway'
  | 'redirect'
  | 'network'
  | 'dns'
  | 'timeout'
  | 'tls'
  | 'cancelled'
  | 'nonJson'
  | 'unknown';

export interface KaggleErrorOptions {
  status?: number;
  detail?: string;
  hint?: string;
  retryable?: boolean;
  cause?: unknown;
}

export class KaggleError extends Error {
  readonly kind: ErrorKind;
  readonly status?: number;
  readonly detail?: string;
  readonly hint?: string;
  readonly retryable: boolean;

  constructor(kind: ErrorKind, message: string, options: KaggleErrorOptions = {}) {
    super(message);
    this.name = 'KaggleError';
    this.kind = kind;
    this.status = options.status;
    this.detail = options.detail;
    this.hint = options.hint;
    this.retryable = options.retryable ?? false;
    if (options.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }
}

export interface HttpResponseInfo {
  status: number;
  statusText: string;
  body: string;
  url: string;
  location?: string;
  contentType?: string;
}

function urlHint(): string {
  return t('error.urlHint');
}

export function classifyHttpError(info: HttpResponseInfo): KaggleError {
  const { status } = info;
  const parsed = parseJupyterBody(info.body);
  const detail = truncate([parsed.message, parsed.reason].filter(Boolean).join(' — ') || info.body, 300);

  if (status >= 300 && status < 400) {
    return new KaggleError('redirect', t('error.http.redirect', { status }), {
      status,
      detail: truncate(info.location || detail, 300),
      hint: t('error.http.redirect.hint', { urlHint: urlHint() })
    });
  }

  switch (status) {
    case 401:
      return new KaggleError('auth', t('error.http.auth401'), {
        status,
        detail,
        hint: urlHint()
      });

    case 403: {
      if (/permission denied|read[- ]only|\/kaggle\/input/i.test(info.body)) {
        return new KaggleError('forbidden', t('error.http.forbiddenWrite'), {
          status,
          detail,
          hint: t('error.http.forbiddenWrite.hint')
        });
      }
      return new KaggleError('auth', t('error.http.forbidden'), {
        status,
        detail,
        hint: t('error.http.forbidden.hint', { urlHint: urlHint() })
      });
    }

    case 404: {
      // Jupyter's own 404 is JSON ("file or directory does not exist"), while
      // Kaggle's pod proxy rewrites container 404s to plain text "not found".
      // In contrast, "404 page not found" / HTML comes from the outer proxy
      // (expired/stopped session or missing /proxy), and fixed endpoints such
      // as /api/status or the root /api/contents directory only return 404 when
      // the session/URL itself is invalid.
      const looksJson = isJsonHttpResponse(info.contentType, info.body);
      const isPlainNotFound = !looksJson && isPlainTextNotFoundBody(info.contentType, info.body);
      if (isFixedSessionEndpoint(info.url) || (!looksJson && !isPlainNotFound)) {
        return new KaggleError('auth', t('error.http.session404'), {
          status,
          detail,
          hint: t('error.http.session404.hint', { urlHint: urlHint() })
        });
      }
      return new KaggleError('notFound', t('error.http.notFound'), {
        status,
        detail,
        hint: t('error.http.notFound.hint')
      });
    }

    case 400:
      if (/not empty/i.test(info.body)) {
        return new KaggleError('badRequest', t('error.http.dirNotEmpty'), {
          status,
          detail,
          hint: t('error.http.dirNotEmpty.hint')
        });
      }
      return new KaggleError('badRequest', t('error.http.badRequest'), {
        status,
        detail,
        hint: t('error.http.badRequest.hint')
      });

    case 409:
      return new KaggleError('badRequest', t('error.http.conflict'), {
        status,
        detail,
        hint: t('error.http.conflict.hint')
      });

    case 413:
      return new KaggleError('tooLarge', t('error.http.tooLarge'), {
        status,
        detail,
        hint: t('error.http.tooLarge.hint')
      });

    case 500:
      return new KaggleError('server', t('error.http.server500'), {
        status,
        detail,
        hint: /No such file or directory|Not a directory|Permission denied/i.test(info.body)
          ? t('error.http.server500.missingParentHint')
          : t('error.http.server500.hint'),
        retryable: true
      });

    case 502:
    case 503:
    case 504:
      return new KaggleError('gateway', t('error.http.gateway', { status }), {
        status,
        detail,
        hint: t('error.http.gateway.hint'),
        retryable: true
      });

    default:
      return new KaggleError('unknown', t('error.http.generic', { status }), {
        status,
        detail,
        retryable: status >= 500
      });
  }
}

export function nonJsonError(_url: string, body: string, status = 200): KaggleError {
  return new KaggleError('nonJson', t('error.http.nonJson', { status }), {
    status,
    detail: truncate(body, 200),
    hint: t('error.http.nonJson.hint', { urlHint: urlHint() })
  });
}

export function classifyNetworkError(error: unknown): KaggleError {
  if (error instanceof KaggleError) {
    return error;
  }

  const candidate = error as { code?: unknown; message?: unknown; name?: unknown } | undefined;
  const code = typeof candidate?.code === 'string' ? candidate.code : '';
  const message = typeof candidate?.message === 'string' ? candidate.message : String(error);

  if (candidate?.name === 'AbortError' || /cancelled|canceled|aborted/i.test(message)) {
    return new KaggleError('cancelled', t('common.cancelled'), { cause: error });
  }

  switch (code) {
    case 'ETIMEDOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
    case 'UND_ERR_HEADERS_TIMEOUT':
    case 'UND_ERR_BODY_TIMEOUT':
      return new KaggleError('timeout', t('error.net.timeout'), {
        detail: message,
        hint: t('error.net.timeout.hint'),
        retryable: true,
        cause: error
      });

    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return new KaggleError('dns', t('error.net.dns'), {
        detail: message,
        hint: t('error.net.dns.hint'),
        retryable: true,
        cause: error
      });

    case 'ECONNREFUSED':
    case 'ECONNRESET':
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
    case 'ERR_PROXY_CONNECTION_FAILED':
      return new KaggleError('network', t('error.net.connect'), {
        detail: `${code}${message ? `: ${message}` : ''}`,
        hint: t('error.net.connect.hint'),
        retryable: true,
        cause: error
      });

    case 'EPROTO':
    case 'CERT_HAS_EXPIRED':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return new KaggleError('tls', t('error.net.tls'), {
        detail: `${code}${message ? `: ${message}` : ''}`,
        hint: t('error.net.tls.hint'),
        cause: error
      });

    default:
      if (/timeout/i.test(message)) {
        return new KaggleError('timeout', t('error.net.timeout'), {
          detail: message,
          hint: t('error.net.timeout.hint'),
          retryable: true,
          cause: error
        });
      }
      if (!code) {
        // A plain Error (validation, local I/O) is not a network failure;
        // keep its own message instead of blaming the proxy.
        return new KaggleError('unknown', message || t('error.opFailed'), { cause: error });
      }
      return new KaggleError('network', t('error.net.failed'), {
        detail: `${code}: ${message}`,
        hint: t('error.net.failed.hint'),
        cause: error
      });
  }
}

export function isSessionError(error: unknown): boolean {
  return (
    error instanceof KaggleError &&
    (error.kind === 'auth' || error.kind === 'redirect' || error.kind === 'nonJson')
  );
}

/**
 * True when the error suggests the Kaggle session cannot be reached at all.
 * Business-level failures (missing path, read-only directory, oversized file,
 * cancellation) stay false so a live session is not reported as disconnected.
 */
export function isConnectionError(error: unknown): boolean {
  return (
    error instanceof KaggleError &&
    (isSessionError(error) ||
      error.kind === 'timeout' ||
      error.kind === 'network' ||
      error.kind === 'dns' ||
      error.kind === 'tls' ||
      error.kind === 'gateway')
  );
}

export function describeError(error: unknown): string {
  const typed = error instanceof KaggleError ? error : classifyNetworkError(error);
  const parts = [typed.message];
  if (typed.detail && !typed.message.includes(typed.detail)) {
    parts.push(typed.detail);
  }
  if (typed.hint) {
    parts.push(typed.hint);
  }
  return redactSensitiveUrls(parts.join(' | '));
}

export function shortError(error: unknown): string {
  const typed = error instanceof KaggleError ? error : classifyNetworkError(error);
  if (!typed.hint) {
    return redactSensitiveUrls(typed.message);
  }
  const message = typed.message.trim();
  const separator = /[。！？.!?]$/.test(message) ? ' ' : getLocale() === 'zh-CN' ? '。' : '. ';
  return redactSensitiveUrls(`${message}${separator}${typed.hint}`);
}

export function formatSessionProblem(error: unknown): string {
  const summary = shortError(error);
  const prefix = t('error.sessionProblemPrefix');
  return summary.startsWith(prefix) ? summary : t('error.sessionProblem', { summary });
}

export function isJsonHttpResponse(contentType: string | undefined, body: string): boolean {
  return /json/i.test(contentType ?? '') || /^\s*[{[]/.test(body);
}

function isPlainTextNotFoundBody(contentType: string | undefined, body: string): boolean {
  return !/html/i.test(contentType ?? '') && body.trim().toLowerCase() === 'not found';
}

function isFixedSessionEndpoint(rawUrl: string): boolean {
  let pathname: string;
  try {
    pathname = new URL(rawUrl).pathname;
  } catch {
    pathname = rawUrl.split(/[?#]/, 1)[0] ?? '';
  }
  const normalized = pathname.replace(/\/+$/, '');
  // Match the first /api/(status|contents) boundary so a remote file actually
  // located at "/api/contents/api/status" is still treated as a subpath.
  const match = /\/api\/(contents|status)(?:\/(.*))?$/i.exec(normalized);
  return Boolean(match && !match[2]);
}

function parseJupyterBody(body: string): { message?: string; reason?: string } {
  try {
    const parsed = JSON.parse(body) as { message?: unknown; reason?: unknown };
    return {
      message: typeof parsed.message === 'string' ? parsed.message : undefined,
      reason: typeof parsed.reason === 'string' ? parsed.reason : undefined
    };
  } catch {
    return {};
  }
}

function truncate(value: string, max: number): string {
  const trimmed = (value ?? '').replace(/\s+/g, ' ').trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}
