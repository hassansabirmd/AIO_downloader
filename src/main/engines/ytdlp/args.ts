// Builds yt-dlp command lines from task options. Pure: no file system, no process access.
import type { MediaOptions, RequestOptions } from '@shared/types';
import { sanitizeFileName, splitArgs } from '@shared/util';
import { DL_PREFIX, FILE_PREFIX, INFO_PREFIX, PP_PREFIX } from './progress';

export const DEFAULT_OUTPUT_TEMPLATE = '%(title).180B [%(id)s].%(ext)s';
export const COOKIE_FILE_NAME = 'aio-cookies.txt';

// `|null` keeps the wrappers valid JSON when a field is missing (yt-dlp would print the bare word NA).
export const DOWNLOAD_TEMPLATE = `download:${DL_PREFIX}{"p":%(progress)j,"f":%(info.format_id|null)j,"t":%(info.title|null)j,"v":%(info.vcodec|null)j,"a":%(info.acodec|null)j}`;
export const POSTPROCESS_TEMPLATE = `postprocess:${PP_PREFIX}%(progress)j`;
export const FILE_TEMPLATE = `after_move:${FILE_PREFIX}%(filepath)j`;
/** Printed once per video before anything is downloaded: tells how many streams will follow. */
export const INFO_TEMPLATE =
  `${INFO_PREFIX}{"id":%(id|null)j,"title":%(title|null)j,"duration":%(duration|null)j,"live":%(is_live|null)j,` +
  '"format":%(format_id|null)j,"ext":%(ext|null)j,"size":%(filesize,filesize_approx|null)j,"tbr":%(tbr|null)j,' +
  '"vcodec":%(vcodec|null)j,"acodec":%(acodec|null)j,' +
  '"streams":%(requested_formats.:.{format_id,filesize,filesize_approx,tbr,vcodec,acodec}|null)j,' +
  '"n":%(playlist_index|null)j,"count":%(n_entries|null)j}';

const VIDEO_CONTAINERS = new Set(['mp4', 'mkv', 'webm', 'mov']);
const AUDIO_CONTAINERS = new Set(['mp3', 'm4a', 'opus', 'flac', 'wav']);
const MEDIA_EXT = /\.(mp4|mkv|webm|mov|m4v|avi|flv|ts|mp3|m4a|opus|ogg|flac|wav|aac)$/i;

/** Headers yt-dlp has to manage itself; forcing them on every request breaks downloads. */
const SKIPPED_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'connection',
  'transfer-encoding',
  'accept-encoding',
  'range',
  'if-range',
  'if-none-match',
  'if-modified-since',
  'cookie',
]);

export interface ToolPaths {
  /** Absolute paths, '' when the tool is not available. */
  ffmpeg: string;
  deno: string;
  aria2c: string;
}

export interface NetworkArgOptions {
  request: RequestOptions;
  /** User agent of the browser profile whose cookies are used ('' = none). */
  profileUserAgent: string;
  /** undefined = leave it to yt-dlp (environment / system proxy), '' = force a direct connection. */
  proxy: string | undefined;
  insecureTls: boolean;
  /** Netscape cookie file to load ('' = none). */
  cookieFile: string;
  cookiesFromBrowser: string;
  tools: ToolPaths;
}

export interface DownloadArgOptions extends NetworkArgOptions {
  url: string;
  media: MediaOptions;
  workDir: string;
  /** Name chosen by the user ('' = use the output template). */
  fileName: string;
  /** Bytes per second, 0 = unlimited. */
  limitRate: number;
  retries: number;
  /** settings.media.extraArgs; the task's own extra arguments come from media.extraArgs. */
  globalExtraArgs: string;
}

export interface ProbeArgOptions extends NetworkArgOptions {
  url: string;
  flat: boolean;
  /** When given, format selection and output template are applied so the probe reflects the task. */
  media?: MediaOptions;
  fileName?: string;
  globalExtraArgs: string;
}

export function isAudioContainer(container: string): boolean {
  return AUDIO_CONTAINERS.has(container);
}

/** The -f expression for the chosen quality. */
export function formatSelector(media: MediaOptions): string {
  if (media.quality === 'custom') return media.formatString.trim() || 'bv*+ba/b';
  // An audio container never needs the video stream.
  if (media.quality === 'audio' || AUDIO_CONTAINERS.has(media.container)) return 'ba/b';
  if (media.quality === 'best') return 'bv*+ba/b';
  const h = parseInt(media.quality, 10);
  return Number.isFinite(h) && h > 0 ? `bv*[height<=${h}]+ba/b[height<=${h}]` : 'bv*+ba/b';
}

const VCODEC_SORT: Record<string, string> = { h264: 'vcodec:h264', h265: 'vcodec:h265', av1: 'vcodec:av01', vp9: 'vcodec:vp9' };
const ACODEC_SORT: Record<string, string> = { aac: 'acodec:aac', opus: 'acodec:opus', mp3: 'acodec:mp3', flac: 'acodec:flac' };

/** The -S expression for the preferred source codecs, '' when there is no preference. */
export function formatSort(media: MediaOptions): string {
  return [VCODEC_SORT[media.preferVideoCodec], ACODEC_SORT[media.preferAudioCodec]].filter(Boolean).join(',');
}

export function formatArgs(media: MediaOptions): string[] {
  const args = ['-f', formatSelector(media)];
  const sort = formatSort(media);
  if (sort) args.push('-S', sort);
  return args;
}

export function containerArgs(media: MediaOptions): string[] {
  // With re-encoding the transcode stage picks the container: remuxing first could fail on the source codecs.
  if (media.reencode.enabled) return [];
  if (VIDEO_CONTAINERS.has(media.container)) return ['--merge-output-format', media.container, '--remux-video', media.container];
  if (AUDIO_CONTAINERS.has(media.container)) return ['-x', '--audio-format', media.container];
  return [];
}

export function subtitleArgs(media: MediaOptions): string[] {
  const s = media.subtitles;
  if (!s.enabled) return [];
  const args = ['--write-subs'];
  if (s.auto) args.push('--write-auto-subs');
  if (s.langs.trim()) args.push('--sub-langs', s.langs.trim());
  if (s.convert) args.push('--convert-subs', s.convert);
  // Embedded subtitles replace the side files (yt-dlp would keep both because of --write-subs).
  if (s.embed) args.push('--embed-subs', '--compat-options', 'no-keep-subs');
  return args;
}

/** Headers to pass with --add-headers. Later entries win; cookies never travel as a header. */
export function requestHeaders(request: RequestOptions, profileUserAgent = ''): [string, string][] {
  const map = new Map<string, [string, string]>();
  const set = (name: string, value: string) => {
    const n = name.trim();
    const v = (value ?? '').replace(/[\r\n]+/g, ' ').trim();
    if (!n || n.includes(':') || /\s/.test(n) || SKIPPED_HEADERS.has(n.toLowerCase())) return;
    map.set(n.toLowerCase(), [n, v]);
  };
  const ua = request.userAgent.trim() || profileUserAgent.trim();
  if (ua) set('User-Agent', ua);
  if (request.referer.trim()) set('Referer', request.referer);
  for (const h of request.headers) if (h.enabled !== false) set(h.name, h.value);
  return [...map.values()];
}

/** All cookies of a request ("a=1; b=2"): a Cookie header from the header list first, the cookie field wins. */
export function requestCookies(request: RequestOptions): string {
  const jar = new Map<string, string>();
  const add = (text: string) => {
    for (const part of (text || '').split(';')) {
      const s = part.trim();
      const eq = s.indexOf('=');
      if (eq <= 0) continue;
      jar.set(s.slice(0, eq).trim(), s.slice(eq + 1).trim());
    }
  };
  for (const h of request.headers) if (h.enabled !== false && h.name.trim().toLowerCase() === 'cookie') add(h.value);
  add(request.cookies);
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}

/**
 * Netscape cookie file lines that make yt-dlp send the cookies to the host of `url` (and its sub domains).
 * Python's cookie jar only matches dotless hosts such as "localhost" under their ".local" alias.
 */
export function netscapeCookieLines(cookies: string, url: string): string[] {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return [];
  }
  if (!host) return [];
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[');
  let domain = host;
  let subdomains = false;
  if (!isIp && !host.includes('.')) domain = `${host}.local`;
  else if (!isIp) {
    domain = `.${host}`;
    subdomains = true;
  }
  const lines: string[] = [];
  for (const part of cookies.split(';')) {
    const s = part.trim();
    const eq = s.indexOf('=');
    if (eq <= 0) continue;
    const name = s.slice(0, eq).trim().replace(/[\t\r\n]/g, '');
    const value = s.slice(eq + 1).trim().replace(/[\t\r\n]/g, '');
    if (!name || name.startsWith('#')) continue;
    // Expiry 0 = session cookie; not marked secure so plain http test and LAN hosts work too.
    lines.push([domain, subdomains ? 'TRUE' : 'FALSE', '/', 'FALSE', '0', name, value].join('\t'));
  }
  return lines;
}

export const NETSCAPE_HEADER = '# Netscape HTTP Cookie File';

export function networkArgs(o: NetworkArgOptions): string[] {
  const args: string[] = [];
  if (o.proxy !== undefined) args.push('--proxy', o.proxy);
  if (o.insecureTls) args.push('--no-check-certificates');
  for (const [name, value] of requestHeaders(o.request, o.profileUserAgent)) args.push('--add-headers', `${name}:${value}`);
  if (o.cookieFile) args.push('--cookies', o.cookieFile);
  if (o.cookiesFromBrowser.trim()) args.push('--cookies-from-browser', o.cookiesFromBrowser.trim());
  if (o.tools.deno) args.push('--js-runtimes', `deno:${o.tools.deno}`);
  if (o.tools.ffmpeg) args.push('--ffmpeg-location', o.tools.ffmpeg);
  return args;
}

/** -o value: the user's file name (extension decided by yt-dlp) or the configured template. */
export function outputTemplate(media: MediaOptions, fileName = ''): string {
  const name = sanitizeFileName(fileName || '', '').replace(MEDIA_EXT, '');
  if (name) return `${name.replace(/%/g, '%%')}.%(ext)s`;
  return media.outputTemplate.trim() || DEFAULT_OUTPUT_TEMPLATE;
}

export function downloaderArgs(media: MediaOptions, tools: ToolPaths): string[] {
  if (media.downloader === 'ffmpeg') return ['--downloader', 'ffmpeg'];
  if (media.downloader === 'aria2c' && tools.aria2c) return ['--downloader', tools.aria2c];
  return [];
}

function extraArgs(globalExtra: string, taskExtra: string): string[] {
  return [...splitArgs(globalExtra), ...splitArgs(taskExtra)];
}

/** Full argument list of a download run (without the executable). */
export function buildDownloadArgs(o: DownloadArgOptions): string[] {
  const m = o.media;
  const args = [
    '--ignore-config',
    '--no-playlist',
    '--newline',
    '--progress',
    '--progress-delta',
    '0.5',
    '--no-simulate',
    '--color',
    'never',
    '--encoding',
    'utf-8',
    '--progress-template',
    DOWNLOAD_TEMPLATE,
    '--progress-template',
    POSTPROCESS_TEMPLATE,
    '--print',
    INFO_TEMPLATE,
    '--print',
    FILE_TEMPLATE,
    ...networkArgs(o),
  ];
  if (o.limitRate > 0) args.push('--limit-rate', String(Math.max(1, Math.round(o.limitRate))));
  const retries = String(Math.max(0, Math.round(o.retries)));
  args.push('--retries', retries, '--fragment-retries', retries);
  const fragments = Math.round(m.concurrentFragments);
  if (fragments > 1) args.push('--concurrent-fragments', String(Math.min(fragments, 64)));
  if (m.liveFromStart) args.push('--live-from-start');
  // A missing fragment must fail the task instead of silently leaving a hole in the file; live captures tolerate gaps.
  else args.push('--abort-on-unavailable-fragments');
  args.push(...downloaderArgs(m, o.tools));
  args.push(...formatArgs(m), ...containerArgs(m), ...subtitleArgs(m));
  if (m.embedMetadata) args.push('--embed-metadata');
  if (m.embedThumbnail) args.push('--embed-thumbnail');
  args.push('-P', o.workDir, '-o', outputTemplate(m, o.fileName));
  // Last, so the user can override anything above.
  args.push(...extraArgs(o.globalExtraArgs, m.extraArgs));
  args.push('--', o.url);
  return args;
}

/** Argument list of a metadata probe (-J). */
export function buildProbeArgs(o: ProbeArgOptions): string[] {
  const args = ['--ignore-config', '--color', 'never', '--encoding', 'utf-8', '-J', o.flat ? '--flat-playlist' : '--no-playlist', ...networkArgs(o)];
  if (o.media) args.push(...formatArgs(o.media), '-o', outputTemplate(o.media, o.fileName));
  args.push(...extraArgs(o.globalExtraArgs, o.media?.extraArgs ?? ''));
  args.push('--', o.url);
  return args;
}

/** --limit-rate value: the tightest of the task limit and the global limits (0 = none). */
export function effectiveRateLimit(...limits: number[]): number {
  const active = limits.filter((n) => Number.isFinite(n) && n > 0);
  return active.length ? Math.min(...active) : 0;
}
