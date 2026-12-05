import type { Readable } from 'node:stream';
import { Agent, ProxyAgent, Socks5ProxyAgent, request, type Dispatcher } from 'undici';

export interface HttpRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Buffer | string | null;
  signal?: AbortSignal;
}

export interface HttpResponse {
  status: number;
  /** Lower-cased header names; repeated headers joined with ", ". */
  headers: Record<string, string>;
  /** URL that produced this response (after redirects when the transport follows them). */
  url: string;
  body: Readable;
}

export interface Transport {
  readonly name: 'node' | 'chromium';
  /** True when the transport follows redirects itself. */
  readonly followsRedirects: boolean;
  /** Upper bound of useful parallel connections per host (0 = unlimited). */
  readonly maxConnectionsPerHost: number;
  request(req: HttpRequest): Promise<HttpResponse>;
  close(): Promise<void>;
}

export interface TransportOptions {
  /** Empty = direct. http://, https://, socks5:// URLs are supported. */
  proxy: string;
  insecureTls: boolean;
  connectTimeoutMs: number;
  readTimeoutMs: number;
}

export function flattenHeaders(raw: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

/** undici based transport. One instance per task so closing it tears down that task's sockets. */
export function createNodeTransport(opts: TransportOptions): Transport {
  const common = {
    // Segments must use separate TCP connections; HTTP/2 would multiplex them over one.
    allowH2: false,
    pipelining: 1,
    keepAliveTimeout: 10_000,
    headersTimeout: opts.readTimeoutMs,
    bodyTimeout: opts.readTimeoutMs,
    connect: { rejectUnauthorized: !opts.insecureTls, timeout: opts.connectTimeoutMs },
  };

  let dispatcher: Dispatcher;
  const proxy = (opts.proxy || '').trim();
  if (proxy && /^socks/i.test(proxy)) {
    dispatcher = new Socks5ProxyAgent(proxy.replace(/^socks5h:/i, 'socks5:'), {
      headersTimeout: opts.readTimeoutMs,
      bodyTimeout: opts.readTimeoutMs,
    } as ConstructorParameters<typeof Socks5ProxyAgent>[1]);
  } else if (proxy) {
    dispatcher = new ProxyAgent({
      uri: proxy,
      ...common,
      requestTls: { rejectUnauthorized: !opts.insecureTls, timeout: opts.connectTimeoutMs },
      proxyTls: { rejectUnauthorized: !opts.insecureTls, timeout: opts.connectTimeoutMs },
    });
  } else {
    dispatcher = new Agent(common);
  }

  return {
    name: 'node',
    followsRedirects: false,
    maxConnectionsPerHost: 0,
    async request(req: HttpRequest): Promise<HttpResponse> {
      const hasBody = req.body !== undefined && req.body !== null && req.body !== '';
      const res = await request(req.url, {
        method: req.method as Dispatcher.HttpMethod,
        headers: req.headers,
        body: hasBody ? (req.body as string | Buffer) : undefined,
        dispatcher,
        signal: req.signal,
      });
      return {
        status: res.statusCode,
        headers: flattenHeaders(res.headers as Record<string, string | string[] | undefined>),
        url: req.url,
        body: res.body as unknown as Readable,
      };
    },
    async close(): Promise<void> {
      await dispatcher.destroy().catch(() => {});
    },
  };
}
