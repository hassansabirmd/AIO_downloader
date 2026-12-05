import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import * as zlib from 'node:zlib';
import type { ProbeInfo, SegmentInfo } from '@shared/types';
import { writeJson } from '../../core/jsonstore';
import { abortError, isAbort, sleep, SpeedMeter, type LimiterChain } from '../../core/limiter';
import type { ScopedLogger } from '../../core/logger';
import { describeError, HttpError, httpErrorFor, isRetryable, type HttpClient } from './client';
import { parseContentRange, probeHttp } from './probe';

export interface HttpDownloadParams {
  client: HttpClient;
  url: string;
  method: string;
  /** Target file while downloading (".part"). */
  partPath: string;
  /** Resume sidecar. */
  statePath: string;
  splits: number;
  minSplitSize: number;
  retries: number;
  retryDelayMs: number;
  allocation: 'sparse' | 'none';
  limiter: LimiterChain;
  signal: AbortSignal;
  log: ScopedLogger;
  /** Called a few times per second while running. */
  onProgress: (p: HttpProgress) => void;
  onProbe?: (probe: ProbeInfo) => void;
}

export interface HttpProgress {
  downloaded: number;
  total: number;
  speed: number;
  connections: number;
  segments: SegmentInfo[];
}

export interface HttpDownloadResult {
  size: number;
  probe: ProbeInfo;
  resumed: boolean;
}

interface Seg {
  index: number;
  start: number;
  end: number;
  pos: number;
  state: SegmentInfo['state'];
  retries: number;
  meter: SpeedMeter;
}

interface ResumeState {
  version: 1;
  url: string;
  size: number;
  etag: string;
  lastModified: string;
  segments: { start: number; end: number; pos: number }[];
}

class RangeIgnoredError extends Error {
  constructor(message = 'The server ignored the Range header (the file changed or ranges are not supported)') {
    super(message);
    this.name = 'RangeIgnoredError';
  }
}

class BackOffError extends Error {
  constructor(readonly status: number, readonly waitMs: number) {
    super(`HTTP ${status}: server refused an additional connection`);
    this.name = 'BackOffError';
  }
}

function isStrongEtag(etag: string): boolean {
  return !!etag && !/^W\//i.test(etag);
}

export function planSegments(size: number, splits: number, minSplitSize: number): { start: number; end: number; pos: number }[] {
  const n = Math.max(1, Math.min(splits, Math.floor(size / Math.max(1, minSplitSize)) || 1));
  const out: { start: number; end: number; pos: number }[] = [];
  const base = Math.floor(size / n);
  let start = 0;
  for (let i = 0; i < n; i++) {
    const end = i === n - 1 ? size - 1 : start + base - 1;
    out.push({ start, end, pos: start });
    start = end + 1;
  }
  return out;
}

/** Marks a file sparse on NTFS so writing at a high offset does not zero-fill everything before it. */
function setSparse(file: string): Promise<void> {
  if (process.platform !== 'win32') return Promise.resolve();
  return new Promise((resolve) => {
    execFile('fsutil', ['sparse', 'setflag', file], { windowsHide: true }, () => resolve());
  });
}

function decoderFor(encoding: string): NodeJS.ReadWriteStream | null {
  switch ((encoding || '').trim().toLowerCase()) {
    case 'gzip':
    case 'x-gzip':
      return zlib.createGunzip();
    case 'deflate':
      return zlib.createInflate();
    case 'br':
      return zlib.createBrotliDecompress();
    case 'zstd':
      return typeof (zlib as { createZstdDecompress?: unknown }).createZstdDecompress === 'function'
        ? (zlib as unknown as { createZstdDecompress: () => NodeJS.ReadWriteStream }).createZstdDecompress()
        : null;
    default:
      return null;
  }
}

/**
 * Downloads one URL into `partPath`.
 * Uses parallel ranged connections when the server supports ranges and the size is known,
 * otherwise a single sequential stream. Progress is persisted so the download can resume.
 */
export class HttpDownload {
  private segs: Seg[] = [];
  private size = -1;
  private fh: fs.promises.FileHandle | null = null;
  private readonly meter = new SpeedMeter();
  private active = 0;
  private maxWorkers = 1;
  private singleDownloaded = 0;
  private lastSave = 0;
  private saving: Promise<void> = Promise.resolve();
  private dirty = false;
  private probe!: ProbeInfo;
  private readonly inner = new AbortController();
  private progressTimer: NodeJS.Timeout | null = null;

  constructor(private readonly p: HttpDownloadParams) {}

  private get signal(): AbortSignal {
    return this.inner.signal;
  }

  async run(): Promise<HttpDownloadResult> {
    const p = this.p;
    const onOuterAbort = () => this.inner.abort(p.signal.reason);
    if (p.signal.aborted) throw abortError(p.signal);
    p.signal.addEventListener('abort', onOuterAbort, { once: true });
    this.progressTimer = setInterval(() => this.report(), 250);
    let resumed = false;
    try {
      // The probe gets the same retry budget as a segment: a busy server must not fail the task outright.
      for (let attempt = 0; ; attempt++) {
        this.probe = await probeHttp(p.client, p.url, p.method, this.signal);
        if (this.probe.ok) break;
        const status = this.probe.status;
        const retryable = status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;
        if (!retryable || attempt >= p.retries) throw new HttpError(this.probe.error || 'Probe failed', status, false);
        const wait = Math.min(30_000, p.retryDelayMs * 2 ** Math.min(attempt, 5));
        p.log.warn(`${this.probe.error} — retry ${attempt + 1}/${p.retries} in ${wait} ms`);
        await sleep(wait, this.signal);
      }
      p.onProbe?.(this.probe);
      p.log.info(
        `probe: status=${this.probe.status} size=${this.probe.size} resumable=${this.probe.resumable} name="${this.probe.fileName}" type=${this.probe.contentType || '?'}`,
      );
      await fs.promises.mkdir(path.dirname(p.partPath), { recursive: true });

      if (this.probe.size === 0) {
        await fs.promises.writeFile(p.partPath, '');
        this.size = 0;
      } else if (p.method.toUpperCase() === 'GET' && this.probe.resumable && this.probe.size > 0) {
        try {
          resumed = await this.runSegmented();
        } catch (err) {
          if (!(err instanceof RangeIgnoredError)) throw err;
          p.log.warn(`${err.message}; restarting as a single stream`);
          await this.closeFile();
          await fs.promises.rm(p.statePath, { force: true });
          this.segs = [];
          await this.runSingle();
        }
      } else {
        if (p.method.toUpperCase() === 'GET') p.log.info('server does not support ranges or size is unknown: single connection, no resume');
        await this.runSingle();
      }
      await this.closeFile();
      await fs.promises.rm(p.statePath, { force: true });
      this.report();
      const st = await fs.promises.stat(p.partPath);
      if (this.size >= 0 && st.size !== this.size) {
        throw new Error(`Size mismatch: expected ${this.size} bytes, file has ${st.size}`);
      }
      return { size: st.size, probe: this.probe, resumed };
    } catch (err) {
      await this.persist(true).catch(() => {});
      await this.closeFile();
      if (p.signal.aborted) throw abortError(p.signal);
      throw err;
    } finally {
      if (this.progressTimer) clearInterval(this.progressTimer);
      p.signal.removeEventListener('abort', onOuterAbort);
      this.inner.abort();
    }
  }

  // ------------------------------------------------------------ segmented

  private async runSegmented(): Promise<boolean> {
    const p = this.p;
    this.size = this.probe.size;
    const resumed = await this.loadState();
    if (!resumed) {
      this.segs = planSegments(this.size, p.splits, p.minSplitSize).map((s, index) => this.makeSeg(index, s));
      await fs.promises.rm(p.partPath, { force: true });
      const fh = await fs.promises.open(p.partPath, 'w+');
      await fh.close();
      if (p.allocation === 'sparse') await setSparse(p.partPath);
    }
    this.fh = await fs.promises.open(p.partPath, 'r+');
    if (!resumed) await this.fh.truncate(this.size);

    const cap = p.client.transport.maxConnectionsPerHost;
    this.maxWorkers = Math.max(1, cap > 0 ? Math.min(p.splits, cap) : p.splits);
    p.log.info(
      `${resumed ? 'resuming' : 'starting'} segmented download: ${this.segs.length} segment(s), up to ${this.maxWorkers} connection(s), ${this.downloaded()}/${this.size} bytes present`,
    );
    this.dirty = true;
    await this.persist(true);

    const workers: Promise<void>[] = [];
    let firstError: unknown = null;
    const spawn = () => {
      const w = this.worker().catch((err) => {
        if (!firstError) firstError = err;
        this.inner.abort(err);
      });
      workers.push(w);
    };
    for (let i = 0; i < this.maxWorkers; i++) spawn();
    await Promise.all(workers);
    if (firstError) throw firstError;
    if (this.signal.aborted) throw abortError(this.signal);
    const missing = this.segs.find((s) => s.pos <= s.end);
    if (missing) throw new Error(`Segment ${missing.index} incomplete (${missing.pos}/${missing.end})`);
    await this.fh.datasync().catch(() => {});
    return resumed;
  }

  private makeSeg(index: number, s: { start: number; end: number; pos: number }): Seg {
    return { index, start: s.start, end: s.end, pos: s.pos, state: s.pos > s.end ? 'done' : 'pending', retries: 0, meter: new SpeedMeter() };
  }

  private async loadState(): Promise<boolean> {
    const p = this.p;
    let state: ResumeState;
    try {
      state = JSON.parse(await fs.promises.readFile(p.statePath, 'utf8')) as ResumeState;
    } catch {
      return false;
    }
    try {
      const st = await fs.promises.stat(p.partPath);
      if (state.version !== 1 || state.size !== this.size || st.size !== this.size) return false;
      // Any validator that both sides know must match; otherwise the remote file changed.
      if (state.etag && this.probe.etag && state.etag !== this.probe.etag) {
        p.log.warn('ETag changed since the last run: starting over');
        return false;
      }
      if (state.lastModified && this.probe.lastModified && state.lastModified !== this.probe.lastModified) {
        p.log.warn('Last-Modified changed since the last run: starting over');
        return false;
      }
      if (!Array.isArray(state.segments) || !state.segments.length) return false;
      this.segs = state.segments.map((s, index) => this.makeSeg(index, s));
      return true;
    } catch {
      return false;
    }
  }

  private downloaded(): number {
    if (!this.segs.length) return this.singleDownloaded;
    let n = 0;
    for (const s of this.segs) n += Math.min(s.pos, s.end + 1) - s.start;
    return n;
  }

  private nextSegment(): Seg | null {
    const pending = this.segs.find((s) => s.state === 'pending' && s.pos <= s.end);
    if (pending) return pending;
    // Nothing unstarted: split the active segment with the most bytes left.
    let best: Seg | null = null;
    for (const s of this.segs) {
      if (s.state !== 'active') continue;
      if (!best || s.end - s.pos > best.end - best.pos) best = s;
    }
    if (!best) return null;
    const remaining = best.end - best.pos + 1;
    if (remaining < this.p.minSplitSize * 2) return null;
    const mid = best.pos + Math.ceil(remaining / 2);
    const seg = this.makeSeg(this.segs.length, { start: mid, end: best.end, pos: mid });
    best.end = mid - 1;
    this.segs.push(seg);
    this.dirty = true;
    this.p.log.debug(`split segment ${best.index}: new segment ${seg.index} covers ${seg.start}-${seg.end}`);
    return seg;
  }

  private async worker(): Promise<void> {
    for (;;) {
      if (this.signal.aborted) return;
      if (this.active >= this.maxWorkers) return;
      const seg = this.nextSegment();
      if (!seg) return;
      seg.state = 'active';
      this.active++;
      try {
        await this.runSegment(seg);
        seg.state = 'done';
      } catch (err) {
        if (err instanceof BackOffError) {
          // The server limits parallel connections: hand the segment back and retire this worker.
          seg.state = 'pending';
          if (this.maxWorkers > 1 && this.active > 1) {
            this.maxWorkers = Math.max(1, this.active - 1);
            this.p.log.warn(`${err.message}; reducing to ${this.maxWorkers} connection(s)`);
            return;
          }
          await sleep(err.waitMs || this.p.retryDelayMs, this.signal);
          continue;
        }
        seg.state = isAbort(err) || this.signal.aborted ? 'pending' : 'failed';
        throw err;
      } finally {
        this.active--;
      }
    }
  }

  private async runSegment(seg: Seg): Promise<void> {
    const p = this.p;
    let attempt = 0;
    for (;;) {
      if (seg.pos > seg.end) return;
      if (this.signal.aborted) throw abortError(this.signal);
      let body: Readable | null = null;
      try {
        const extra: Record<string, string> = { Range: `bytes=${seg.pos}-${seg.end}` };
        if (isStrongEtag(this.probe.etag)) extra['If-Range'] = this.probe.etag;
        const res = await p.client.send(extra, { segment: seg.index, signal: this.signal });
        body = res.body;
        if (res.status === 200) throw new RangeIgnoredError();
        if (res.status !== 206) {
          const err = httpErrorFor(res, `Segment ${seg.index}`);
          if ((res.status === 429 || res.status === 503) && this.active > 1) throw new BackOffError(res.status, err.retryAfterMs);
          throw err;
        }
        // A compressed part cannot be placed at its offset in the file (a custom Accept-Encoding header asks for this).
        const encoding = (res.headers['content-encoding'] || '').toLowerCase();
        if (encoding && encoding !== 'identity') throw new RangeIgnoredError(`The server sent a compressed part (Content-Encoding: ${encoding})`);
        const cr = parseContentRange(res.headers['content-range']);
        if (!cr || cr.start !== seg.pos) throw new HttpError(`Segment ${seg.index}: unexpected Content-Range "${res.headers['content-range'] || ''}"`, 206, true);
        if (cr.total >= 0 && cr.total !== this.size) throw new HttpError(`Remote file size changed (${this.size} → ${cr.total})`, 206, false);

        for await (const chunk of body as AsyncIterable<Buffer>) {
          const allowed = seg.end - seg.pos + 1;
          if (allowed <= 0) break;
          const buf = chunk.length > allowed ? chunk.subarray(0, allowed) : chunk;
          await p.limiter.take(buf.length, this.signal);
          await this.fh!.write(buf, 0, buf.length, seg.pos);
          seg.pos += buf.length;
          seg.meter.add(buf.length);
          this.meter.add(buf.length);
          this.dirty = true;
          attempt = 0;
          if (seg.pos > seg.end) break;
        }
        body.destroy();
        if (seg.pos <= seg.end) throw new HttpError(`Segment ${seg.index}: connection closed before the range was complete`, 206, true);
        return;
      } catch (err) {
        body?.destroy();
        if (this.signal.aborted || isAbort(err)) throw abortError(this.signal);
        if (err instanceof RangeIgnoredError || err instanceof BackOffError) throw err;
        if (!isRetryable(err)) throw err;
        attempt++;
        seg.retries++;
        if (attempt > p.retries) throw new Error(`Segment ${seg.index} failed after ${p.retries} retries: ${describeError(err)}`);
        seg.state = 'retrying';
        const wait = Math.max(err instanceof HttpError ? err.retryAfterMs : 0, Math.min(30_000, p.retryDelayMs * 2 ** Math.min(attempt - 1, 5)));
        p.log.warn(`segment ${seg.index}: ${describeError(err)} — retry ${attempt}/${p.retries} in ${wait} ms`);
        await sleep(wait, this.signal);
        seg.state = 'active';
      }
    }
  }

  // ------------------------------------------------------------ single stream

  private async runSingle(): Promise<void> {
    const p = this.p;
    let attempt = 0;
    for (;;) {
      if (this.signal.aborted) throw abortError(this.signal);
      let body: Readable | null = null;
      this.singleDownloaded = 0;
      try {
        const res = await p.client.send({}, { segment: 0, signal: this.signal });
        body = res.body;
        if (res.status < 200 || res.status >= 300) throw httpErrorFor(res, 'Download');
        const encoding = res.headers['content-encoding'] || '';
        const decoder = decoderFor(encoding);
        const len = Number(res.headers['content-length']);
        this.size = !decoder && res.headers['content-length'] !== undefined && Number.isFinite(len) ? len : -1;
        this.active = 1;
        const out = await fs.promises.open(p.partPath, 'w');
        this.fh = out;
        const source: AsyncIterable<Buffer> = decoder ? (body.pipe(decoder) as unknown as AsyncIterable<Buffer>) : (body as AsyncIterable<Buffer>);
        if (decoder) {
          p.log.info(`response is ${encoding} encoded: decoding on the fly`);
          body.on('error', (e) => (decoder as unknown as Readable).destroy(e));
        }
        for await (const chunk of source) {
          await p.limiter.take(chunk.length, this.signal);
          await out.write(chunk, 0, chunk.length, this.singleDownloaded);
          this.singleDownloaded += chunk.length;
          this.meter.add(chunk.length);
        }
        if (this.size >= 0 && this.singleDownloaded !== this.size) {
          throw new HttpError(`Connection closed early (${this.singleDownloaded}/${this.size} bytes)`, res.status, true);
        }
        await out.datasync().catch(() => {});
        this.size = this.singleDownloaded;
        this.active = 0;
        return;
      } catch (err) {
        body?.destroy();
        this.active = 0;
        await this.closeFile();
        if (this.signal.aborted || isAbort(err)) throw abortError(this.signal);
        if (!isRetryable(err)) throw err;
        attempt++;
        if (attempt > p.retries) throw new Error(`Download failed after ${p.retries} retries: ${describeError(err)}`);
        const wait = Math.max(err instanceof HttpError ? err.retryAfterMs : 0, Math.min(30_000, p.retryDelayMs * 2 ** Math.min(attempt - 1, 5)));
        p.log.warn(`${describeError(err)} — retry ${attempt}/${p.retries} in ${wait} ms (restarting from 0, server cannot resume)`);
        await sleep(wait, this.signal);
      }
    }
  }

  // ------------------------------------------------------------ bookkeeping

  private report(): void {
    const segments: SegmentInfo[] = this.segs.map((s) => ({
      index: s.index,
      start: s.start,
      end: s.end,
      pos: Math.min(s.pos, s.end + 1),
      state: s.pos > s.end ? 'done' : s.state,
      speed: s.state === 'active' ? s.meter.speed : 0,
      retries: s.retries,
    }));
    this.p.onProgress({
      downloaded: this.downloaded(),
      total: this.size,
      speed: this.meter.speed,
      connections: this.active,
      segments,
    });
    if (this.dirty && Date.now() - this.lastSave > 2000) void this.persist(false);
  }

  /** Flushes file data before recording positions, so the sidecar never claims bytes that are not on disk. */
  private persist(force: boolean): Promise<void> {
    if (!this.segs.length || this.size <= 0) return Promise.resolve();
    if (!force && !this.dirty) return this.saving;
    this.dirty = false;
    this.lastSave = Date.now();
    const snapshot: ResumeState = {
      version: 1,
      url: this.p.url,
      size: this.size,
      etag: this.probe?.etag || '',
      lastModified: this.probe?.lastModified || '',
      segments: this.segs.map((s) => ({ start: s.start, end: s.end, pos: Math.min(s.pos, s.end + 1) })),
    };
    const fh = this.fh;
    this.saving = this.saving
      .then(async () => {
        if (fh) await fh.datasync().catch(() => {});
        await writeJson(this.p.statePath, snapshot);
      })
      .catch(() => {});
    return this.saving;
  }

  private async closeFile(): Promise<void> {
    await this.saving.catch(() => {});
    const fh = this.fh;
    this.fh = null;
    if (fh) await fh.close().catch(() => {});
  }
}
