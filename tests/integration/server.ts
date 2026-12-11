// Local HTTP server used by integration and end-to-end tests.
// Only erasable TypeScript syntax is used so Node can run this file directly.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

export interface RequestRecord {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface TestServer {
  url: string;
  port: number;
  requests: RequestRecord[];
  /** Number of requests seen per path (without query). */
  hits: Map<string, number>;
  staticRoot: string;
  reset(): void;
  close(): Promise<void>;
}

const cache = new Map<string, Buffer>();

/** Deterministic pseudo-random content: the same (size, seed) always yields the same bytes. */
export function content(size: number, seed = 1): Buffer {
  const key = `${size}:${seed}`;
  let buf = cache.get(key);
  if (buf) return buf;
  buf = Buffer.allocUnsafe(size);
  let x = (seed * 2654435761) >>> 0 || 1;
  let i = 0;
  for (; i + 4 <= size; i += 4) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    buf.writeUInt32LE(x, i);
  }
  for (; i < size; i++) buf[i] = (x >>> ((i % 4) * 8)) & 0xff;
  cache.set(key, buf);
  return buf;
}

export function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function sendBody(res: http.ServerResponse, data: Buffer, throttle: number, dropAfter: number): Promise<void> {
  const chunk = throttle > 0 ? Math.max(1024, Math.floor(throttle / 10)) : 64 * 1024;
  let sent = 0;
  while (sent < data.length) {
    if (res.destroyed) return;
    if (dropAfter >= 0 && sent >= dropAfter) {
      res.destroy();
      return;
    }
    let end = Math.min(data.length, sent + chunk);
    if (dropAfter >= 0) end = Math.min(end, Math.max(dropAfter, sent + 1));
    const ok = res.write(data.subarray(sent, end));
    sent = end;
    if (!ok) await new Promise<void>((r) => res.once('drain', () => r()));
    if (throttle > 0) await sleep(100);
  }
  res.end();
}

const MIME: Record<string, string> = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
  '.mp4': 'video/mp4',
  '.vtt': 'text/vtt',
  '.key': 'application/octet-stream',
  '.txt': 'text/plain',
  '.json': 'application/json',
};

/**
 * Routes:
 *  /file/<name>?size=&seed=      deterministic content with Range support
 *      &norange=1                ignore Range (always 200)
 *      &throttle=<bytes/s>       slow responses
 *      &drop=<bytes>&dropcount=N drop the connection after <bytes> for the first N body requests
 *      &failfirst=N&status=503   answer the first N requests with an error status
 *      &maxconn=N                429 when more than N requests are in flight
 *      &needheader=Name:Value    403 unless the header matches
 *      &needcookie=name:value    403 unless the cookie is present
 *      &cd=<filename>            send Content-Disposition
 *      &nolength=1               chunked response without Content-Length
 *      &gzip=1                   gzip encoded body (ignores Range)
 *      &noetag=1                 no validators
 *  /parts/<base>.<NNN>?total=&parts=&seed=   one slice of a split file
 *  /echo                         returns a JSON description of the request
 *  /redirect?to=<url>&code=302   redirect
 *  /static/<path>                files below staticRoot (optional ?needheader=)
 *  /pub/…                        a folder tree with Apache-style index pages (see LISTING)
 *  /private/…                    the same tree, 403 without the header "X-Token: letmein"
 *  /big-<files>-<dirs>/…         a generated tree: <dirs> folders d00, d01 … with <files> files in all (see bigFile)
 *  /gone-<files>-<dirs>/…        the same pages, but every file answers 404
 */

/** The folder tree behind /pub/ and /private/: path below the root → [size, seed]. */
export const LISTING: Record<string, [number, number]> = {
  'readme.txt': [2_000, 71],
  'disk image.iso': [300_000, 72],
  'notes & more.txt': [1_500, 73],
  'docs/manual.pdf': [40_000, 74],
  'docs/img/cover.png': [9_000, 75],
  'docs/img/back.png': [8_000, 76],
  'src/main.c': [3_000, 77],
};

/** Size and seed of file number `i` in folder number `d` of a /big-…/ tree. */
export function bigFile(d: number, i: number): [number, number] {
  return [200 + ((d * 7 + i) % 50), 1000 + d * 1000 + i];
}

/** How many files folder `d` of a /big-<files>-<dirs>/ tree holds. */
export function bigCount(files: number, dirs: number, d: number): number {
  return Math.floor(files / dirs) + (d < files % dirs ? 1 : 0);
}

const pad = (n: number, width: number) => String(n).padStart(width, '0');

function bigPage(files: number, dirs: number, rest: string): string | null {
  const row = (href: string, size: string) => `<a href="${href}">${href}</a>   01-Jan-2025 10:00   ${size}`;
  if (rest === '') return `<html><body><h1>Index of /</h1><pre><a href="../">../</a>\n${Array.from({ length: dirs }, (_, d) => row(`d${pad(d, 2)}/`, '-')).join('\n')}\n</pre></body></html>`;
  const m = /^d(\d+)\/$/.exec(rest);
  if (!m || Number(m[1]) >= dirs) return null;
  const d = Number(m[1]);
  return `<html><body><h1>Index of /${rest}</h1><pre><a href="../">../</a>\n${Array.from({ length: bigCount(files, dirs, d) }, (_, i) => row(`f${pad(i, 5)}.bin`, String(bigFile(d, i)[0]))).join('\n')}\n</pre></body></html>`;
}

function listingPage(root: string, dir: string): string | null {
  const files: [string, number][] = [];
  const dirs = new Set<string>();
  let known = dir === '';
  for (const [p, [size]] of Object.entries(LISTING)) {
    if (!p.startsWith(dir)) continue;
    known = true;
    const rest = p.slice(dir.length);
    const slash = rest.indexOf('/');
    if (slash === -1) files.push([rest, size]);
    else dirs.add(rest.slice(0, slash));
  }
  if (!known) return null;
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const rows = [
    `<tr><th valign="top"><img src="/icons/blank.gif" alt="[ICO]"></th><th><a href="?C=N;O=D">Name</a></th><th><a href="?C=M;O=A">Last modified</a></th><th><a href="?C=S;O=A">Size</a></th></tr>`,
    `<tr><td valign="top"><img src="/icons/back.gif" alt="[PARENTDIR]"></td><td><a href="/${root}/${dir.replace(/[^/]+\/$/, '')}">Parent Directory</a></td><td>&nbsp;</td><td align="right">  - </td></tr>`,
    ...[...dirs].map((d) => `<tr><td valign="top"><img src="/icons/folder.gif" alt="[DIR]"></td><td><a href="${encodeURIComponent(d)}/">${esc(d)}/</a></td><td align="right">2025-01-01 10:00  </td><td align="right">  - </td></tr>`),
    ...files.map(([f, size]) => `<tr><td valign="top"><img src="/icons/unknown.gif" alt="[   ]"></td><td><a href="${encodeURIComponent(f)}">${esc(f)}</a></td><td align="right">2025-01-01 10:00  </td><td align="right">${size < 1024 ? size : `${(size / 1024).toFixed(1)}K`}</td></tr>`),
  ];
  return `<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 3.2 Final//EN">\n<html><head><title>Index of /${root}/${esc(dir)}</title></head><body>\n<h1>Index of /${root}/${esc(dir)}</h1>\n<table>\n${rows.join('\n')}\n</table>\n<address>Apache/2.4.58 Server at 127.0.0.1</address>\n</body></html>\n`;
}
export async function startTestServer(staticRoot = ''): Promise<TestServer> {
  const requests: RequestRecord[] = [];
  const hits = new Map<string, number>();
  const failCounters = new Map<string, number>();
  const dropCounters = new Map<string, number>();
  const inflight = new Map<string, number>();
  const sockets = new Set<import('node:net').Socket>();

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://localhost');
    const q = u.searchParams;
    const pathname = decodeURIComponent(u.pathname);
    hits.set(pathname, (hits.get(pathname) || 0) + 1);

    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: req.method || '', url: req.url || '', headers: req.headers, body });

    const needHeader = q.get('needheader');
    if (needHeader) {
      const idx = needHeader.indexOf(':');
      const name = needHeader.slice(0, idx).toLowerCase();
      if ((req.headers[name] || '') !== needHeader.slice(idx + 1)) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('missing header');
        return;
      }
    }
    const needCookie = q.get('needcookie');
    if (needCookie) {
      const [n, v] = needCookie.split(':');
      const jar = String(req.headers.cookie || '')
        .split(';')
        .map((s) => s.trim());
      if (!jar.includes(`${n}=${v}`)) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('missing cookie');
        return;
      }
    }

    if (pathname === '/redirect') {
      res.writeHead(Number(q.get('code') || 302), { location: q.get('to') || '/' });
      res.end();
      return;
    }

    if (pathname === '/echo') {
      const payload = Buffer.from(JSON.stringify({ method: req.method, headers: req.headers, body, query: Object.fromEntries(q) }, null, 2));
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': payload.length, 'content-disposition': 'attachment; filename="echo.json"' });
      res.end(payload);
      return;
    }

    if (pathname.startsWith('/static/') && staticRoot) {
      const file = path.join(staticRoot, pathname.slice('/static/'.length));
      if (!file.startsWith(staticRoot) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      const data = fs.readFileSync(file);
      const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
      const range = /bytes=(\d+)-(\d*)/.exec(String(req.headers.range || ''));
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
        res.writeHead(206, { 'content-type': type, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${data.length}`, 'accept-ranges': 'bytes' });
        res.end(data.subarray(start, end + 1));
      } else {
        res.writeHead(200, { 'content-type': type, 'content-length': data.length, 'accept-ranges': 'bytes' });
        res.end(data);
      }
      return;
    }

    let data: Buffer | null = null;
    const listed = /^\/(pub|private)(\/.*)?$/.exec(pathname);
    const big = /^\/(big|gone)-(\d+)-(\d+)\/(.*)$/.exec(pathname);
    if (big) {
      const [files, dirs] = [Number(big[2]), Number(big[3])];
      const f = /^d(\d+)\/f(\d+)\.bin$/.exec(big[4]);
      if (f && big[1] === 'big' && Number(f[1]) < dirs && Number(f[2]) < bigCount(files, dirs, Number(f[1]))) {
        data = content(...bigFile(Number(f[1]), Number(f[2])));
      } else {
        const page = f ? null : bigPage(files, dirs, big[4]);
        if (page === null) {
          res.writeHead(404, { 'content-type': 'text/plain' });
          res.end('not found');
          return;
        }
        const html = Buffer.from(page);
        res.writeHead(200, { 'content-type': 'text/html', 'content-length': html.length });
        res.end(html);
        return;
      }
    } else if (listed) {
      if (listed[1] === 'private' && req.headers['x-token'] !== 'letmein') {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('forbidden');
        return;
      }
      if (listed[2] === undefined) {
        res.writeHead(301, { location: `/${listed[1]}/` });
        res.end();
        return;
      }
      const rel = listed[2].slice(1);
      const entry = LISTING[rel];
      if (entry) data = content(entry[0], entry[1]);
      else {
        const page = rel === '' || rel.endsWith('/') ? listingPage(listed[1], rel) : null;
        if (page === null) {
          res.writeHead(404, { 'content-type': 'text/plain' });
          res.end('not found');
          return;
        }
        const html = Buffer.from(page);
        res.writeHead(200, { 'content-type': 'text/html;charset=UTF-8', 'content-length': html.length });
        res.end(html);
        return;
      }
    } else if (pathname.startsWith('/file/')) {
      data = content(Number(q.get('size') || 1024 * 1024), Number(q.get('seed') || 1));
    } else if (pathname.startsWith('/parts/')) {
      const m = /\.(\d+)$/.exec(pathname) || /part(\d+)/.exec(pathname);
      const total = Number(q.get('total') || 1024 * 1024);
      const parts = Number(q.get('parts') || 3);
      const idx = m ? Number(m[1]) : 0;
      const base = Number(q.get('base') || 1);
      const n = idx - base;
      if (n < 0 || n >= parts) {
        res.writeHead(404);
        res.end('no such part');
        return;
      }
      const per = Math.ceil(total / parts);
      data = content(total, Number(q.get('seed') || 1)).subarray(n * per, Math.min(total, (n + 1) * per));
    }
    if (!data) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }

    const key = u.pathname + u.search;
    const failFirst = Number(q.get('failfirst') || 0);
    if (failFirst > 0) {
      const n = failCounters.get(key) || 0;
      if (n < failFirst) {
        failCounters.set(key, n + 1);
        res.writeHead(Number(q.get('status') || 503), { 'content-type': 'text/plain' });
        res.end('try again');
        return;
      }
    }

    const maxConn = Number(q.get('maxconn') || 0);
    const range = q.get('norange') || q.get('gzip') ? null : /bytes=(\d+)-(\d*)/.exec(String(req.headers.range || ''));
    const isProbe = !!range && range[1] === '0' && range[2] === '0';
    if (maxConn > 0 && !isProbe) {
      const n = inflight.get(u.pathname) || 0;
      if (n >= maxConn) {
        res.writeHead(429, { 'content-type': 'text/plain', 'retry-after': '1' });
        res.end('too many connections');
        return;
      }
      inflight.set(u.pathname, n + 1);
      res.once('close', () => inflight.set(u.pathname, Math.max(0, (inflight.get(u.pathname) || 1) - 1)));
    }

    const headers: http.OutgoingHttpHeaders = { 'content-type': 'application/octet-stream' };
    if (!q.get('noetag')) {
      headers.etag = `"${sha256(data).slice(0, 16)}"`;
      headers['last-modified'] = 'Wed, 01 Jan 2025 00:00:00 GMT';
    }
    if (q.get('cd')) headers['content-disposition'] = `attachment; filename="${q.get('cd')}"`;
    const throttle = Number(q.get('throttle') || 0);

    let dropAfter = -1;
    const drop = q.get('drop');
    if (drop !== null && !isProbe) {
      const n = dropCounters.get(key) || 0;
      if (n < Number(q.get('dropcount') || 1)) {
        dropCounters.set(key, n + 1);
        dropAfter = Number(drop);
      }
    }

    if (q.get('gzip')) {
      const gz = zlib.gzipSync(data);
      res.writeHead(200, { ...headers, 'content-encoding': 'gzip', 'content-length': gz.length });
      await sendBody(res, gz, throttle, dropAfter);
      return;
    }
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1;
      if (start >= data.length) {
        res.writeHead(416, { 'content-range': `bytes */${data.length}` });
        res.end();
        return;
      }
      const ifRange = req.headers['if-range'];
      if (ifRange && headers.etag && ifRange !== headers.etag) {
        res.writeHead(200, { ...headers, 'content-length': data.length });
        await sendBody(res, data, throttle, dropAfter);
        return;
      }
      res.writeHead(206, { ...headers, 'accept-ranges': 'bytes', 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${data.length}` });
      await sendBody(res, data.subarray(start, end + 1), throttle, dropAfter);
      return;
    }
    if (q.get('nolength')) res.writeHead(200, headers);
    else res.writeHead(200, { ...headers, 'content-length': data.length });
    await sendBody(res, data, throttle, dropAfter);
  });

  server.on('connection', (s) => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });
  server.keepAliveTimeout = 2000;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    hits,
    staticRoot,
    reset() {
      requests.length = 0;
      hits.clear();
      failCounters.clear();
      dropCounters.clear();
      inflight.clear();
    },
    close() {
      for (const s of sockets) s.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
