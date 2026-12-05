import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { MediaOptions, MediaProbe, ProbeInfo, RequestOptions, Task } from '@shared/types';
import { quoteArgs } from '@shared/util';
import { isAbort } from '../../core/limiter';
import type { ScopedLogger } from '../../core/logger';
import { runProcess } from '../../core/proc';
import type { CoreServices, EngineFile, EngineResult, MediaEngine, RunContext } from '../../core/services';
import { effectiveProxy } from '../http/engine';
import {
  buildDownloadArgs,
  buildProbeArgs,
  COOKIE_FILE_NAME,
  effectiveRateLimit,
  NETSCAPE_HEADER,
  netscapeCookieLines,
  requestCookies,
  type DownloadArgOptions,
  type NetworkArgOptions,
  type ToolPaths,
} from './args';
import { emptyMediaProbe, failedProbeInfo, parseInfoJson, parseLine, pickError, ProgressTracker, retryReason, toMediaProbe, toProbeInfo } from './progress';

export const YTDLP_MISSING = 'yt-dlp is not installed. Open Tools → Binary Manager to install it.';

/** Files yt-dlp and its helpers leave behind while a download is in flight. */
export function isTempFile(name: string): boolean {
  return (
    name === COOKIE_FILE_NAME ||
    /\.(part|ytdl|aria2|temp|tmp)$/i.test(name) ||
    /\.part-Frag\d+/i.test(name) ||
    /\.temp\.[A-Za-z0-9]+$/.test(name) ||
    /\.frag\.urls$/i.test(name)
  );
}

async function walk(dir: string, out: string[] = []): Promise<string[]> {
  let entries: fs.Dirent[] = [];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walk(full, out);
    else if (e.isFile()) out.push(full);
  }
  return out;
}

/** Result files of a run: the reported media files first, then finished side files (subtitles, thumbnails...). */
export async function collectOutputs(workDir: string, reported: string[]): Promise<EngineFile[]> {
  const seen = new Set<string>();
  const out: EngineFile[] = [];
  const add = (p: string) => {
    const full = path.resolve(workDir, p);
    if (seen.has(full)) return;
    seen.add(full);
    out.push({ path: full, name: path.basename(full) });
  };
  for (const p of reported) {
    const full = path.resolve(workDir, p);
    try {
      if ((await fs.promises.stat(full)).isFile()) add(full);
    } catch {
      /* reported but moved or deleted by a later post-processor */
    }
  }
  for (const p of await walk(workDir)) if (!isTempFile(path.basename(p))) add(p);
  return out;
}

interface JsonRun {
  ok: boolean;
  error: string;
  info: Record<string, unknown> | null;
  commandLine: string;
}

/** Media downloads through yt-dlp (which drives ffmpeg for merging and post-processing). */
export class YtdlpEngine implements MediaEngine {
  readonly id = 'ytdlp' as const;

  constructor(private readonly services: CoreServices) {}

  private tools(): ToolPaths {
    const b = this.services.binaries;
    return { ffmpeg: b.resolve('ffmpeg'), deno: b.resolve('deno'), aria2c: b.resolve('aria2c') };
  }

  private mediaOf(task: Task): MediaOptions {
    return task.media ?? this.services.settings.get().media.defaults;
  }

  private networkOptions(request: RequestOptions, cookieFile: string, cookiesFromBrowser: string): NetworkArgOptions {
    const net = this.services.settings.get().network;
    const direct = (request.proxy || '').trim().toLowerCase() === 'direct';
    return {
      request,
      profileUserAgent: request.profileId ? this.services.cookies.userAgent(request.profileId) : '',
      // An explicit "direct" must also beat proxy environment variables, hence the empty value.
      proxy: direct ? '' : effectiveProxy(request, net.proxy) || undefined,
      insecureTls: request.insecureTls || net.insecureTls,
      cookieFile,
      cookiesFromBrowser,
      tools: this.tools(),
    };
  }

  private hasCookies(request: RequestOptions): boolean {
    return !!request.profileId || !!requestCookies(request);
  }

  /** Writes the per-run cookie file (yt-dlp rewrites it on exit). Returns '' when there is nothing to send. */
  private async writeCookies(url: string, request: RequestOptions, file: string, log?: ScopedLogger): Promise<string> {
    if (!this.hasCookies(request)) return '';
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.rm(file, { force: true });
    let exported = 0;
    if (request.profileId) {
      try {
        exported = await this.services.cookies.exportNetscape(request.profileId, file);
        log?.debug(`exported ${exported} cookie(s) of browser profile ${request.profileId}`);
      } catch (err) {
        log?.warn(`could not export cookies of browser profile ${request.profileId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const lines = netscapeCookieLines(requestCookies(request), url);
    let existing = '';
    try {
      existing = await fs.promises.readFile(file, 'utf8');
    } catch {
      /* nothing exported */
    }
    if (!existing.trim() && !lines.length) return '';
    const head = existing.trim() ? (existing.endsWith('\n') ? existing : `${existing}\n`) : `${NETSCAPE_HEADER}\n`;
    // Request cookies come last: for the same name the later line wins in yt-dlp's jar.
    await fs.promises.writeFile(file, `${head}${lines.join('\n')}${lines.length ? '\n' : ''}`, { mode: 0o600 });
    return file;
  }

  private downloadOptions(task: Task, workDir: string, cookieFile: string): DownloadArgOptions {
    const s = this.services.settings.get();
    const media = this.mediaOf(task);
    return {
      ...this.networkOptions(task.request, cookieFile, media.cookiesFromBrowser),
      url: task.url,
      media,
      workDir,
      fileName: task.file.fileName,
      limitRate: effectiveRateLimit(
        task.file.speedLimit,
        s.network.speedLimitEnabled ? s.network.speedLimit : 0,
        this.services.globalLimiter.bytesPerSecond,
      ),
      retries: s.network.retries,
      globalExtraArgs: s.media.extraArgs,
    };
  }

  /** Mirrors DownloadManager.workDir, which is where a run of this task would write. */
  private plannedWorkDir(task: Task): string {
    const g = this.services.settings.get().general;
    return path.join(g.tempDir || path.join(task.saveDir || g.downloadDir, '.aio-incomplete'), task.id);
  }

  previewCommand(task: Task): string {
    const workDir = this.plannedWorkDir(task);
    const cookieFile = this.hasCookies(task.request) ? path.join(workDir, COOKIE_FILE_NAME) : '';
    const bin = this.services.binaries.resolve('yt-dlp') || 'yt-dlp';
    return quoteArgs([bin, ...buildDownloadArgs(this.downloadOptions(task, workDir, cookieFile))]);
  }

  async download(task: Task, run: RunContext): Promise<EngineResult> {
    const bin = this.services.binaries.resolve('yt-dlp');
    if (!bin) throw new Error(YTDLP_MISSING);
    await fs.promises.mkdir(run.workDir, { recursive: true });
    const cookieFile = await this.writeCookies(task.url, task.request, path.join(run.workDir, COOKIE_FILE_NAME), run.log);
    const opts = this.downloadOptions(task, run.workDir, cookieFile);
    if (opts.media.downloader === 'aria2c' && !opts.tools.aria2c) run.log.warn('aria2c is not installed: using the built-in downloader');
    const args = buildDownloadArgs(opts);
    run.command(quoteArgs([bin, ...args]));

    const tracker = new ProgressTracker();
    const reported: string[] = [];
    const errors: string[] = [];
    let lastReason = '';
    let named = !!task.file.fileName;
    const setTitle = (title: string) => {
      if (named || !title) return;
      named = true;
      run.setName(title);
    };
    const onLine = (line: string) => {
      const ev = parseLine(line);
      if (ev.kind === 'download') {
        setTitle(ev.title);
        const p = tracker.download(ev);
        if (p) run.progress(p);
      } else if (ev.kind === 'postprocess') {
        const p = tracker.postprocess(ev);
        if (p) {
          run.log.debug(`post-processor ${ev.postprocessor} started`);
          run.progress(p);
        }
      } else if (ev.kind === 'info') {
        tracker.setInfo(ev.info);
        setTitle(ev.info.title);
        const streams = ev.info.streams.map((s) => s.formatId).join(' + ');
        run.log.info(`"${ev.info.title}": format ${streams || ev.info.formatId}${ev.info.duration ? `, ${Math.round(ev.info.duration)} s` : ''}${ev.info.isLive ? ', live' : ''}`);
      } else if (ev.kind === 'file') {
        reported.push(ev.path);
        run.log.info(`finished ${ev.path}`);
      } else if (ev.text) {
        if (ev.level === 'error') errors.push(ev.text);
        else lastReason = retryReason(ev.text) || lastReason;
        run.log.log(ev.level, ev.text);
      }
    };

    let code: number;
    try {
      // Abort kills the whole process tree; .part and .ytdl files stay so the next run resumes.
      const result = await runProcess(bin, args, { cwd: run.workDir, signal: run.signal, onStdout: onLine, onStderr: onLine, capture: 16 * 1024 });
      code = result.code;
    } finally {
      if (cookieFile) await fs.promises.rm(cookieFile, { force: true }).catch(() => {});
    }
    // 101 = stopped early by --max-downloads or a --break-* option from the extra arguments.
    if (code !== 0 && code !== 101) throw new Error(pickError(errors, lastReason) || `yt-dlp exited with code ${code}`);
    const files = await collectOutputs(run.workDir, reported);
    if (!files.length) throw new Error(pickError(errors, lastReason) || 'yt-dlp finished without producing a file');
    return { files };
  }

  /** Runs `yt-dlp -J` and parses the result; failures are returned, only an abort throws. */
  private async runJson(
    url: string,
    request: RequestOptions,
    extra: { flat: boolean; media?: MediaOptions; fileName?: string; signal?: AbortSignal; log?: ScopedLogger; onCommand?: (line: string) => void },
  ): Promise<JsonRun> {
    const bin = this.services.binaries.resolve('yt-dlp');
    if (!bin) return { ok: false, error: YTDLP_MISSING, info: null, commandLine: '' };
    let tmp = '';
    let commandLine = '';
    try {
      let cookieFile = '';
      if (this.hasCookies(request)) {
        tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'aio-probe-'));
        cookieFile = await this.writeCookies(url, request, path.join(tmp, COOKIE_FILE_NAME), extra.log);
      }
      const args = buildProbeArgs({
        ...this.networkOptions(request, cookieFile, extra.media?.cookiesFromBrowser ?? ''),
        url,
        flat: extra.flat,
        media: extra.media,
        fileName: extra.fileName,
        globalExtraArgs: this.services.settings.get().media.extraArgs,
      });
      commandLine = quoteArgs([bin, ...args]);
      extra.onCommand?.(commandLine);
      const errors: string[] = [];
      const result = await runProcess(bin, args, {
        signal: extra.signal,
        // The whole document arrives as one line on stdout.
        capture: 512 * 1024 * 1024,
        onStderr: (line) => {
          const ev = parseLine(line);
          if (ev.kind !== 'log' || !ev.text) return;
          if (ev.level === 'error') errors.push(ev.text);
          extra.log?.log(ev.level === 'info' ? 'debug' : ev.level, ev.text);
        },
      });
      const info = parseInfoJson(result.stdout);
      if (!info) return { ok: false, error: pickError(errors) || `yt-dlp exited with code ${result.code} without metadata`, info: null, commandLine };
      return { ok: true, error: '', info, commandLine };
    } catch (err) {
      if (isAbort(err) || extra.signal?.aborted) throw err;
      return { ok: false, error: err instanceof Error ? err.message : String(err), info: null, commandLine };
    } finally {
      if (tmp) await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  async probe(task: Task, run: RunContext): Promise<ProbeInfo> {
    const media = this.mediaOf(task);
    const r = await this.runJson(task.url, task.request, {
      // Only a task that may expand into a playlist needs the entry list.
      flat: media.playlistMode !== 'single',
      media,
      fileName: task.file.fileName,
      signal: run.signal,
      log: run.log,
      onCommand: run.command,
    });
    if (!r.ok || !r.info) return failedProbeInfo(r.error, task.url);
    return toProbeInfo(r.info, task.url);
  }

  async probeMedia(url: string, request: RequestOptions, flat: boolean, signal?: AbortSignal): Promise<MediaProbe> {
    const r = await this.runJson(url, request, { flat, signal });
    if (!r.ok || !r.info) return emptyMediaProbe(r.error, r.commandLine);
    return toMediaProbe(r.info, r.commandLine);
  }
}
