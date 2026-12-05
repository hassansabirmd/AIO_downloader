import { isHeaderName, TRANSPORT_HEADERS } from '@shared/headers';
import type { HttpTraceEntry, RequestOptions } from '@shared/types';
import { abortError } from '../../core/limiter';
import type { HttpResponse, Transport } from './transport';

export interface HttpClientOptions {
  transport: Transport;
  request: RequestOptions;
  defaultUserAgent: string;
  maxRedirects: number;
  /** Cookies of the selected browser profile for a URL ("a=1; b=2"), if any. */
  cookieFor?: (url: string) => Promise<string>;
  trace?: (entry: HttpTraceEntry) => void;
  signal?: AbortSignal;
}

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Retrying the same request may succeed. */
    readonly retryable: boolean,
    readonly retryAfterMs = 0,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

export function httpErrorFor(res: { status: number; headers: Record<string, string> }, what = 'Request'): HttpError {
  const ra = res.headers['retry-after'];
  let retryAfterMs = 0;
  if (ra) {
    const secs = Number(ra);
    if (Number.isFinite(secs)) retryAfterMs = secs * 1000;
    else {
      const when = Date.parse(ra);
      if (Number.isFinite(when)) retryAfterMs = Math.max(0, when - Date.now());
    }
  }
  const hints: Record<number, string> = {
    401: 'authentication required (check cookies / Authorization header)',
    403: 'forbidden (link expired, missing cookies, Referer or User-Agent?)',
    404: 'not found',
    410: 'gone (link expired)',
    416: 'requested range not satisfiable',
    429: 'too many requests (server is rate limiting)',
  };
  const hint = hints[res.status] ? ` — ${hints[res.status]}` : '';
  return new HttpError(`${what} failed: HTTP ${res.status}${hint}`, res.status, isRetryableStatus(res.status), Math.min(retryAfterMs, 120_000));
}

/** Merges cookie header strings; later sources win for the same cookie name. */
export function mergeCookies(...sources: string[]): string {
  const jar = new Map<string, string>();
  for (const src of sources) {
    for (const part of (src || '').split(';')) {
      const s = part.trim();
      if (!s) continue;
      const eq = s.indexOf('=');
      const name = eq === -1 ? s : s.slice(0, eq).trim();
      jar.set(name, eq === -1 ? '' : s.slice(eq + 1).trim());
    }
  }
  return [...jar].map(([k, v]) => (v === '' && !k.includes('=') ? `${k}=` : `${k}=${v}`)).join('; ');
}

export function encodeBody(request: RequestOptions): { body: string | null; contentType: string } {
  const b = request.body;
  if (!b || b.mode === 'none' || !b.text) return { body: null, contentType: '' };
  if (b.mode === 'json') return { body: b.text, contentType: b.contentType || 'application/json' };
  if (b.mode === 'form') {
    // Accept either "a=1&b=2" or one "key=value" pair per line.
    let text = b.text.trim();
    if (text.includes('\n')) {
      text = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          const eq = l.indexOf('=');
          const k = eq === -1 ? l : l.slice(0, eq);
          const v = eq === -1 ? '' : l.slice(eq + 1);
          return `${encodeURIComponent(k.trim())}=${encodeURIComponent(v.trim())}`;
        })
        .join('&');
    }
    return { body: text, contentType: b.contentType || 'application/x-www-form-urlencoded' };
  }
  return { body: b.text, contentType: b.contentType || '' };
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).host === new URL(b).host;
  } catch {
    return false;
  }
}

/**
 * Sends requests for one task: applies the task's headers, cookies and body, follows
 * redirects (when the transport does not) and records an HTTP trace.
 */
export class HttpClient {
  readonly transport: Transport;
  private readonly o: HttpClientOptions;
  private readonly originUrl: string;

  constructor(options: HttpClientOptions, url: string) {
    this.o = options;
    this.transport = options.transport;
    this.originUrl = url;
  }

  /** Builds the header set for a request to `url`. Header names keep the user's casing. */
  async buildHeaders(url: string, extra: Record<string, string> = {}, withBody = true): Promise<Record<string, string>> {
    const r = this.o.request;
    const headers = new Map<string, [string, string]>();
    const set = (name: string, value: string) => headers.set(name.toLowerCase(), [name, value]);

    set('User-Agent', r.userAgent || this.o.defaultUserAgent);
    set('Accept', '*/*');
    // Ranged bodies must arrive unencoded, otherwise offsets do not match the file.
    set('Accept-Encoding', 'identity');
    if (r.referer) set('Referer', r.referer);

    const crossHost = !sameOrigin(url, this.originUrl);
    for (const h of r.headers) {
      const name = h.name.trim();
      if (h.enabled === false || !isHeaderName(name)) continue;
      const lower = name.toLowerCase();
      // Headers about one connection or one body are the transport's business (see TRANSPORT_HEADERS).
      if (TRANSPORT_HEADERS.has(lower)) continue;
      if (crossHost && !r.forwardAuthOnRedirect && (lower === 'authorization' || lower === 'cookie')) continue;
      // A Host header belongs to the link it was written for, not to where a redirect leads.
      if (crossHost && lower === 'host') continue;
      set(name, h.value.replace(/[\r\n]+/g, ' ').trim());
    }

    const manual = crossHost && !r.forwardAuthOnRedirect ? '' : r.cookies;
    const fromHeader = headers.get('cookie')?.[1] || '';
    const fromProfile = this.o.cookieFor ? await this.o.cookieFor(url).catch(() => '') : '';
    const cookie = mergeCookies(fromProfile, fromHeader, manual);
    if (cookie) set('Cookie', cookie);
    else headers.delete('cookie');

    if (withBody) {
      const { body, contentType } = encodeBody(r);
      if (body && contentType && !headers.has('content-type')) set('Content-Type', contentType);
    }
    for (const [k, v] of Object.entries(extra)) {
      if (v === '') headers.delete(k.toLowerCase());
      else set(k, v);
    }
    const out: Record<string, string> = {};
    for (const [, [name, value]] of headers) out[name] = value;
    return out;
  }

  /**
   * Performs the task's request with extra headers (Range etc.). The returned body must be
   * consumed or destroyed by the caller.
   */
  async send(extra: Record<string, string>, opts: { segment?: number; signal?: AbortSignal; method?: string; url?: string } = {}): Promise<HttpResponse> {
    const r = this.o.request;
    const signal = opts.signal ?? this.o.signal;
    const segment = opts.segment ?? -1;
    let method = (opts.method || r.method || 'GET').toUpperCase();
    let url = opts.url || this.originUrl;
    let withBody = method !== 'GET' && method !== 'HEAD';
    const max = this.transport.followsRedirects ? 0 : this.o.maxRedirects;

    for (let hop = 0; ; hop++) {
      if (signal?.aborted) throw abortError(signal);
      const headers = await this.buildHeaders(url, extra, withBody);
      const body = withBody ? encodeBody(r).body : null;
      const t0 = Date.now();
      this.o.trace?.({ at: t0, kind: 'request', segment, method, url, status: 0, headers, note: body ? `body: ${body.length} chars` : '', ms: 0 });
      let res: HttpResponse;
      try {
        res = await this.transport.request({ url, method, headers, body, signal });
      } catch (err) {
        if (!signal?.aborted) {
          this.o.trace?.({ at: Date.now(), kind: 'error', segment, method, url, status: 0, headers: {}, note: describeError(err), ms: Date.now() - t0 });
        }
        throw err;
      }
      const location = res.headers['location'];
      const isRedirect = [301, 302, 303, 307, 308].includes(res.status) && !!location;
      this.o.trace?.({
        at: Date.now(),
        kind: isRedirect ? 'redirect' : 'response',
        segment,
        method,
        url: res.url || url,
        status: res.status,
        headers: res.headers,
        note: isRedirect ? `→ ${location}` : '',
        ms: Date.now() - t0,
      });
      if (!isRedirect || this.transport.followsRedirects) return res;
      res.body.destroy();
      if (hop >= max) throw new HttpError(`Too many redirects (${max})`, res.status, false);
      url = new URL(location, url).toString();
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = 'GET';
        withBody = false;
      }
    }
  }
}

export function describeError(err: unknown): string {
  if (!err) return 'unknown error';
  if (typeof err === 'string') return err;
  const e = err as { message?: string; code?: string; cause?: unknown };
  let msg = e.message || String(err);
  if (e.code && !msg.includes(e.code)) msg = `${msg} (${e.code})`;
  if (e.cause && e.cause !== err) {
    const c = describeError(e.cause);
    if (c && !msg.includes(c)) msg = `${msg}: ${c}`;
  }
  return msg;
}

const RETRYABLE_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_RES_CONTENT_LENGTH_MISMATCH',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

/** Network level failures are worth retrying; HTTP errors decide for themselves. */
export function isRetryable(err: unknown): boolean {
  if (err instanceof HttpError) return err.retryable;
  let e = err as { code?: string; name?: string; cause?: unknown; retryable?: boolean } | undefined;
  for (let depth = 0; e && depth < 4; depth++) {
    if (e.retryable === true) return true;
    if (e.retryable === false) return false;
    if (e.code && RETRYABLE_CODES.has(e.code)) return true;
    if (e.name === 'TypeError' && depth === 0 && e.cause) {
      e = e.cause as typeof e;
      continue;
    }
    e = e.cause as typeof e;
  }
  // Unknown network-ish errors: retry, bounded by the retry budget.
  const msg = describeError(err).toLowerCase();
  return /socket|network|timeout|terminated|closed|reset|econn|net::/.test(msg);
}
