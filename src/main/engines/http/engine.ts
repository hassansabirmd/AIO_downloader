import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ProbeInfo, RequestOptions, Task } from '@shared/types';
import { sanitizeFileName } from '@shared/util';
import { LimiterChain, RateLimiter } from '../../core/limiter';
import type { CoreServices, Engine, EngineResult, RunContext } from '../../core/services';
import { HttpClient } from './client';
import { HttpDownload } from './download';
import { probeHttp } from './probe';
import { createNodeTransport, type Transport } from './transport';

/** Resolves task-level request options against global settings. */
export function effectiveProxy(request: RequestOptions, globalProxy: string): string {
  const p = (request.proxy || '').trim();
  if (p.toLowerCase() === 'direct') return '';
  return p || (globalProxy || '').trim();
}

export function createClient(
  services: CoreServices,
  url: string,
  request: RequestOptions,
  opts: { trace?: RunContext['trace']; signal?: AbortSignal } = {},
): { client: HttpClient; transport: Transport } {
  const net = services.settings.get().network;
  let transport: Transport | null = null;
  if (request.transport === 'chromium' && request.profileId && services.chromiumTransport) {
    transport = services.chromiumTransport(request.profileId);
  }
  const usesSession = !!transport;
  if (!transport) {
    transport = createNodeTransport({
      proxy: effectiveProxy(request, net.proxy),
      insecureTls: request.insecureTls || net.insecureTls,
      connectTimeoutMs: net.connectTimeoutSec * 1000,
      readTimeoutMs: net.readTimeoutSec * 1000,
    });
  }
  const profileUa = request.profileId ? services.cookies.userAgent(request.profileId) : '';
  const client = new HttpClient(
    {
      transport,
      request,
      defaultUserAgent: profileUa || net.userAgent,
      maxRedirects: net.maxRedirects,
      // The Chromium transport attaches the session's cookies itself.
      cookieFor: request.profileId && !usesSession ? (u) => services.cookies.header(request.profileId, u) : undefined,
      trace: opts.trace,
      signal: opts.signal,
    },
    url,
  );
  return { client, transport };
}

/** Built-in segmented HTTP(S) engine. */
export class HttpEngine implements Engine {
  readonly id = 'http' as const;

  constructor(private readonly services: CoreServices) {}

  async probe(task: Task, run: RunContext): Promise<ProbeInfo> {
    const { client, transport } = createClient(this.services, task.url, task.request, { trace: run.trace, signal: run.signal });
    try {
      return await probeHttp(client, task.url, task.request.method, run.signal);
    } finally {
      await transport.close();
    }
  }

  async download(task: Task, run: RunContext): Promise<EngineResult> {
    const s = this.services.settings.get();
    const { client, transport } = createClient(this.services, task.url, task.request, { trace: run.trace, signal: run.signal });
    const partPath = path.join(run.workDir, 'data.part');
    const statePath = path.join(run.workDir, 'data.aiodl');
    const perTask = task.file.speedLimit > 0 ? new RateLimiter(task.file.speedLimit) : null;
    warnAboutHost(task, run);
    let name = task.file.fileName ? sanitizeFileName(task.file.fileName) : '';

    try {
      const dl = new HttpDownload({
        client,
        url: task.url,
        method: task.request.method || 'GET',
        partPath,
        statePath,
        splits: task.file.splits > 0 ? task.file.splits : s.network.splits,
        minSplitSize: s.network.minSplitSize,
        retries: s.network.retries,
        retryDelayMs: s.network.retryDelayMs,
        allocation: s.network.fileAllocation,
        limiter: new LimiterChain([this.services.globalLimiter, perTask]),
        signal: run.signal,
        log: run.log,
        onProbe: (probe) => {
          run.setProbe(probe);
          if (!name) {
            name = probe.fileName;
            run.setName(name);
          }
        },
        onProgress: (p) => {
          run.progress({
            downloaded: p.downloaded,
            total: p.total,
            speed: p.speed,
            connections: p.connections,
            fraction: p.total > 0 ? p.downloaded / p.total : -1,
            eta: p.total > 0 && p.speed > 0 ? (p.total - p.downloaded) / p.speed : -1,
          });
          run.segments(p.segments);
        },
      });
      const result = await dl.run();
      if (!name) name = result.probe.fileName || 'download';
      const finalPath = path.join(run.workDir, name);
      await fs.promises.rm(finalPath, { force: true });
      await fs.promises.rename(partPath, finalPath);
      run.log.info(`download complete: ${result.size} bytes${result.resumed ? ' (resumed)' : ''}`);
      return { files: [{ path: finalPath, name }] };
    } finally {
      await transport.close();
    }
  }
}

/** A Host header copied from another request is a common reason for 403/404 answers; say so in the log. */
function warnAboutHost(task: Task, run: RunContext): void {
  const custom = task.request.headers.find((h) => h.enabled !== false && h.name.trim().toLowerCase() === 'host')?.value.trim();
  if (!custom) return;
  let host = '';
  try {
    host = new URL(task.url).host;
  } catch {
    return;
  }
  if (custom.toLowerCase() !== host.toLowerCase()) {
    run.log.warn(`the custom Host header "${custom}" differs from the host of the link (${host}); remove it under Edit options if the server refuses the request`);
  }
}
