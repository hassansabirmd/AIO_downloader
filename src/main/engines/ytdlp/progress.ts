// Parsers for the machine readable lines and JSON documents this app asks yt-dlp to print.
// The matching templates live in args.ts. Everything here is pure.
import type { MediaFormat, MediaProbe, ProbeInfo } from '@shared/types';
import { sanitizeFileName } from '@shared/util';

export const DL_PREFIX = 'AIODL ';
export const PP_PREFIX = 'AIOPP ';
export const FILE_PREFIX = 'AIOFILE ';
export const INFO_PREFIX = 'AIOINFO ';

type Json = Record<string, unknown>;

function isObj(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** JSON.parse that tolerates what Python and yt-dlp templates may emit: NaN, Infinity and the "NA" placeholder. */
export function parseLooseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    try {
      return JSON.parse(text.replace(/([:[,]\s*)(?:-?Infinity|NaN|NA)(?=\s*[,}\]])/g, '$1null'));
    } catch {
      return undefined;
    }
  }
}

// ---------------------------------------------------------------- line events

export interface RawProgress {
  status: string;
  downloaded: number | null;
  total: number | null;
  totalEstimate: number | null;
  speed: number | null;
  eta: number | null;
  elapsed: number | null;
  fragmentIndex: number | null;
  fragmentCount: number | null;
  filename: string;
}

export interface PlannedStream {
  formatId: string;
  /** Expected bytes, 0 = unknown. */
  size: number;
  hasVideo: boolean;
  hasAudio: boolean;
}

/** What yt-dlp is about to download for one video (printed before the first byte). */
export interface ItemInfo {
  id: string;
  title: string;
  duration: number;
  isLive: boolean;
  formatId: string;
  ext: string;
  streams: PlannedStream[];
  playlistIndex: number;
  playlistCount: number;
}

export type YtdlpEvent =
  | { kind: 'download'; progress: RawProgress; formatId: string; title: string; vcodec: string; acodec: string }
  | { kind: 'postprocess'; status: string; postprocessor: string }
  | { kind: 'file'; path: string }
  | { kind: 'info'; info: ItemInfo }
  | { kind: 'log'; level: 'error' | 'warn' | 'info'; text: string };

function toRawProgress(p: Json): RawProgress {
  return {
    status: str(p.status),
    downloaded: num(p.downloaded_bytes),
    total: num(p.total_bytes),
    totalEstimate: num(p.total_bytes_estimate),
    speed: num(p.speed),
    eta: num(p.eta),
    elapsed: num(p.elapsed),
    fragmentIndex: num(p.fragment_index),
    fragmentCount: num(p.fragment_count),
    filename: str(p.filename),
  };
}

function streamSize(f: Json, duration: number): number {
  const exact = num(f.filesize) ?? num(f.filesize_approx);
  if (exact !== null && exact > 0) return Math.round(exact);
  const tbr = num(f.tbr);
  // tbr is in kbit/s.
  return tbr !== null && tbr > 0 && duration > 0 ? Math.round(tbr * duration * 125) : 0;
}

function toItemInfo(j: Json): ItemInfo {
  const duration = num(j.duration) ?? 0;
  const list = Array.isArray(j.streams) ? j.streams.filter(isObj) : [];
  const streams: PlannedStream[] = list.map((f) => ({
    formatId: str(f.format_id),
    size: streamSize(f, duration),
    hasVideo: str(f.vcodec) !== 'none',
    hasAudio: str(f.acodec) !== 'none',
  }));
  if (!streams.length) {
    streams.push({
      formatId: str(j.format),
      size: streamSize({ filesize: j.size, tbr: j.tbr }, duration),
      hasVideo: str(j.vcodec) !== 'none',
      hasAudio: str(j.acodec) !== 'none',
    });
  }
  return {
    id: str(j.id),
    title: str(j.title),
    duration,
    isLive: j.live === true,
    formatId: str(j.format),
    ext: str(j.ext),
    streams,
    playlistIndex: num(j.n) ?? 0,
    playlistCount: num(j.count) ?? 0,
  };
}

/** Classifies one output line of a yt-dlp download run (stdout or stderr). */
export function parseLine(line: string): YtdlpEvent {
  const text = line.trim();
  if (text.startsWith(DL_PREFIX)) {
    const j = parseLooseJson(text.slice(DL_PREFIX.length));
    if (isObj(j) && isObj(j.p)) {
      return { kind: 'download', progress: toRawProgress(j.p), formatId: str(j.f), title: str(j.t), vcodec: str(j.v), acodec: str(j.a) };
    }
  } else if (text.startsWith(PP_PREFIX)) {
    const j = parseLooseJson(text.slice(PP_PREFIX.length));
    if (isObj(j)) return { kind: 'postprocess', status: str(j.status), postprocessor: str(j.postprocessor) };
  } else if (text.startsWith(FILE_PREFIX)) {
    const j = parseLooseJson(text.slice(FILE_PREFIX.length));
    if (typeof j === 'string' && j) return { kind: 'file', path: j };
  } else if (text.startsWith(INFO_PREFIX)) {
    const j = parseLooseJson(text.slice(INFO_PREFIX.length));
    if (isObj(j)) return { kind: 'info', info: toItemInfo(j) };
  }
  const level = /^ERROR:/.test(text) ? 'error' : /^WARNING:/.test(text) ? 'warn' : 'info';
  return { kind: 'log', level, text };
}

/** Turns an "ERROR: ..." line into a message fit for the task list. */
export function cleanError(line: string): string {
  return line
    .trim()
    .replace(/^ERROR:\s*/, '')
    .replace(/\s*\(caused by .*\)\s*$/s, '')
    .replace(/[;,.]?\s*please report this issue on\b.*$/is, '')
    .trim();
}

/** Follow-up errors that only say yt-dlp stopped, not why (seen after a fragment failed with concurrent fragments). */
const SECONDARY_ERRORS = [/^write to closed file$/i, /^I\/O operation on closed file\.?$/i];

/** The reason inside a "[download] Got error: <reason>. Retrying fragment 4 (1/10)..." line, or '' for any other line. */
export function retryReason(line: string): string {
  const m = /Got error:\s*(.+?)\.?\s*(?:Retrying\b.*|Giving up after\b.*)?$/i.exec(line.trim());
  return m ? m[1].trim() : '';
}

/**
 * Picks the most useful message from the ERROR lines of a run (in order of appearance).
 * `lastReason` is the reason of the last failed attempt yt-dlp reported before giving up (see retryReason).
 */
export function pickError(errors: string[], lastReason = ''): string {
  const all = errors.map(cleanError).filter(Boolean);
  const primary = all.filter((e) => !SECONDARY_ERRORS.some((re) => re.test(e)));
  // Only follow-up errors: the last failed attempt is the real cause.
  if (!primary.length && lastReason) return lastReason;
  const list = primary.length ? primary : all;
  if (!list.length) return '';
  const last = list[list.length - 1];
  if (!/unable to continue$/i.test(last)) return last;
  // "fragment N not found" only says where it stopped; the line before, or the last failed attempt, says why.
  const prev = (list[list.length - 2] ?? '').replace(/^\[download\]\s*/, '');
  const why = prev || lastReason;
  return why && !last.includes(why) ? `${last}: ${why}` : last;
}

// ---------------------------------------------------------------- progress tracking

export interface ProgressUpdate {
  downloaded?: number;
  total?: number;
  speed?: number;
  eta?: number;
  fraction?: number;
  message: string;
}

interface StreamState {
  formatId: string;
  downloaded: number;
  total: number;
  fraction: number;
  finished: boolean;
}

const PP_LABELS: Record<string, string> = {
  Merger: 'Merging…',
  MoveFiles: 'Finishing…',
  ExtractAudio: 'Extracting audio…',
  VideoRemuxer: 'Remuxing…',
  VideoConvertor: 'Converting video…',
  Metadata: 'Writing metadata…',
  EmbedSubtitle: 'Embedding subtitles…',
  EmbedThumbnail: 'Embedding thumbnail…',
  SubtitlesConvertor: 'Converting subtitles…',
  ThumbnailsConvertor: 'Converting thumbnail…',
  SponsorBlock: 'Fetching SponsorBlock segments…',
  ModifyChapters: 'Editing chapters…',
  SplitChapters: 'Splitting chapters…',
  FixupM3u8: 'Fixing container…',
  FixupM4a: 'Fixing container…',
  FixupStretched: 'Fixing aspect ratio…',
  FixupTimestamp: 'Fixing timestamps…',
  FixupDuration: 'Fixing duration…',
  FixupDuplicateMoov: 'Fixing container…',
};

export function postprocessorLabel(name: string): string {
  return PP_LABELS[name] || (name ? `${name}…` : 'Post-processing…');
}

function baseName(p: string): string {
  return p.split(/[\\/]/).pop() || p;
}

/**
 * Folds the per-stream progress of yt-dlp into one task progress. Video and audio are separate
 * downloads, so the fraction is weighted over the streams announced by the AIOINFO line.
 */
export class ProgressTracker {
  private plan: PlannedStream[] = [];
  private streams = new Map<string, StreamState>();
  /** Bytes of items that were finished before the current one (several videos in one run). */
  private base = 0;
  private best = 0;

  setInfo(info: ItemInfo): void {
    for (const s of this.streams.values()) this.base += s.downloaded;
    this.streams.clear();
    this.plan = info.streams;
    this.best = 0;
  }

  /** True once every announced stream has been downloaded. */
  get downloadsDone(): boolean {
    const states = [...this.streams.values()];
    if (!states.length || !states.every((s) => s.finished)) return false;
    return !this.multi() || this.plan.every((p) => states.some((s) => s.formatId === p.formatId));
  }

  private multi(): boolean {
    if (this.plan.length < 2) return false;
    const ids = new Set(this.plan.map((p) => p.formatId));
    for (const s of this.streams.values()) if (!ids.has(s.formatId)) return false;
    return true;
  }

  download(ev: Extract<YtdlpEvent, { kind: 'download' }>): ProgressUpdate | null {
    const p = ev.progress;
    if (p.status !== 'downloading' && p.status !== 'finished') return null;
    if (!ev.formatId) {
      // Subtitles and other side files do not carry a format id; they must not move the bar.
      return { message: `Subtitles · ${baseName(p.filename)}` };
    }

    const key = p.filename || ev.formatId;
    let s = this.streams.get(key);
    if (!s) this.streams.set(key, (s = { formatId: ev.formatId, downloaded: 0, total: -1, fraction: 0, finished: false }));
    if (p.downloaded !== null) s.downloaded = p.downloaded;
    const total = p.total ?? p.totalEstimate;
    if (total !== null && total > 0) s.total = total;

    const frags = p.fragmentCount && p.fragmentCount > 0 ? p.fragmentCount : 0;
    const fragIndex = Math.max(0, p.fragmentIndex ?? 0);
    if (p.status === 'finished') {
      s.finished = true;
      if (p.total !== null) s.downloaded = p.total;
      if (s.total < s.downloaded) s.total = s.downloaded;
      s.fraction = 1;
    } else {
      s.finished = false;
      let f = -1;
      if (p.total !== null && p.total > 0) f = s.downloaded / p.total;
      else if (frags) {
        // The byte estimate of fragmented downloads swings a lot early on; finished fragments are the floor.
        const byBytes = p.totalEstimate && p.totalEstimate > 0 ? s.downloaded / p.totalEstimate : 0;
        f = Math.max(fragIndex / frags, byBytes);
      } else if (p.totalEstimate && p.totalEstimate > 0) f = s.downloaded / p.totalEstimate;
      if (f >= 0) s.fraction = Math.max(s.fraction, Math.min(0.999, f));
    }

    let downloaded = this.base;
    for (const st of this.streams.values()) downloaded += st.downloaded;

    let fraction: number;
    let totalBytes: number;
    if (this.multi()) {
      const rows = this.plan.map((pl) => {
        const st = [...this.streams.values()].find((x) => x.formatId === pl.formatId);
        return { pl, st, size: st && st.total > 0 ? st.total : pl.size };
      });
      const known = rows.every((r) => r.size > 0);
      let weightSum = 0;
      let acc = 0;
      for (const r of rows) {
        // Without sizes assume the usual picture: the video stream dwarfs the audio stream.
        const w = known ? r.size : r.pl.hasVideo ? 8 : 1;
        weightSum += w;
        acc += w * (r.st ? r.st.fraction : 0);
      }
      fraction = weightSum > 0 ? acc / weightSum : -1;
      totalBytes = known ? this.base + rows.reduce((n, r) => n + r.size, 0) : -1;
    } else {
      fraction = s.total > 0 || frags || s.finished ? s.fraction : -1;
      totalBytes = s.total > 0 ? this.base + s.total : -1;
    }
    if (fraction >= 0) {
      this.best = Math.max(this.best, Math.min(1, fraction));
      fraction = this.best;
    }

    const speed = p.speed !== null && p.speed > 0 ? p.speed : 0;
    let eta = p.eta !== null && p.eta >= 0 ? p.eta : -1;
    if (this.multi() && totalBytes > 0 && speed > 0) eta = Math.max(0, (totalBytes - downloaded) / speed);
    if (p.status === 'finished' && !this.multi()) eta = 0;

    const label = ev.vcodec === 'none' ? 'audio' : 'video';
    let message = `${label} ${ev.formatId}`;
    if (frags > 1 && p.status !== 'finished') message += ` · fragment ${Math.min(fragIndex + 1, frags)}/${frags}`;
    return { downloaded, total: totalBytes, speed, eta, fraction, message };
  }

  postprocess(ev: Extract<YtdlpEvent, { kind: 'postprocess' }>): ProgressUpdate | null {
    if (ev.status !== 'started') return null;
    const message = postprocessorLabel(ev.postprocessor);
    // Post-processors do not report how far they are: show an indeterminate bar once the bytes are in.
    return this.downloadsDone ? { speed: 0, eta: -1, fraction: -1, message } : { message };
  }
}

// ---------------------------------------------------------------- info JSON (-J)

/** Extracts the JSON document from the stdout of `yt-dlp -J` (other --print output may precede it). */
export function parseInfoJson(stdout: string): Json | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (!l.startsWith('{')) continue;
    const j = parseLooseJson(l);
    if (isObj(j)) return j;
  }
  return null;
}

function toFormat(f: Json, duration: number): MediaFormat {
  const height = num(f.height) ?? 0;
  const width = num(f.width) ?? 0;
  const vcodec = str(f.vcodec);
  let size = streamSize(f, duration);
  if (!size) size = -1;
  return {
    id: str(f.format_id),
    ext: str(f.ext),
    resolution: str(f.resolution) || (width && height ? `${width}x${height}` : vcodec === 'none' ? 'audio only' : ''),
    height,
    fps: num(f.fps) ?? 0,
    vcodec,
    acodec: str(f.acodec),
    tbr: num(f.tbr) ?? 0,
    size,
    note: str(f.format_note),
    protocol: str(f.protocol),
  };
}

function isStoryboard(f: Json): boolean {
  return str(f.ext) === 'mhtml' || str(f.format_note) === 'storyboard' || (str(f.vcodec) === 'none' && str(f.acodec) === 'none' && str(f.protocol) === 'mhtml');
}

/** Formats as the UI lists them: best first (yt-dlp orders worst to best). */
export function toFormats(info: Json): MediaFormat[] {
  const duration = num(info.duration) ?? 0;
  const list = Array.isArray(info.formats) ? info.formats.filter(isObj) : [];
  return list
    .filter((f) => str(f.format_id) && !isStoryboard(f))
    .map((f) => toFormat(f, duration))
    .reverse();
}

const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/** A URL that can be handed back to yt-dlp for one playlist entry. */
export function entryUrl(e: Json): string {
  const page = str(e.webpage_url);
  const url = str(e.url);
  const original = str(e.original_url);
  // Fully extracted entries carry the media URL in `url`; only flat entries point at the page.
  const flat = str(e._type).startsWith('url') || !Array.isArray(e.formats);
  if (HAS_SCHEME.test(page)) return page;
  if (flat && HAS_SCHEME.test(url)) return url;
  if (HAS_SCHEME.test(original)) return original;
  const id = str(e.id) || url;
  if (id && /^youtube/i.test(str(e.ie_key))) return `https://www.youtube.com/watch?v=${id}`;
  return flat ? url : '';
}

function isLive(info: Json): boolean {
  return info.is_live === true || str(info.live_status) === 'is_live';
}

function subtitleLangs(v: unknown): string[] {
  return isObj(v) ? Object.keys(v).filter((k) => k !== 'live_chat') : [];
}

/** Drops the bulky parts of an info dict that no UI needs. */
function slim(info: Json): Json {
  const out: Json = {};
  for (const [k, v] of Object.entries(info)) {
    if (k === 'automatic_captions' || k === 'heatmap' || k === 'requested_downloads' || k === 'thumbnails' || k === 'formats' || k === 'entries') continue;
    out[k] = v;
  }
  return out;
}

export function emptyMediaProbe(error: string, commandLine = ''): MediaProbe {
  return {
    ok: false,
    error,
    title: '',
    duration: 0,
    isLive: false,
    isPlaylist: false,
    entries: [],
    formats: [],
    subtitles: [],
    autoSubtitles: [],
    extractor: '',
    commandLine,
  };
}

export function toMediaProbe(info: Json, commandLine: string): MediaProbe {
  const isPlaylist = str(info._type) === 'playlist' || Array.isArray(info.entries);
  const rawEntries = Array.isArray(info.entries) ? info.entries : [];
  const entries: MediaProbe['entries'] = [];
  rawEntries.forEach((e, i) => {
    if (!isObj(e)) return;
    const url = entryUrl(e);
    if (!url) return;
    entries.push({ url, title: str(e.title) || str(e.id) || url, duration: num(e.duration) ?? 0, index: i + 1 });
  });
  // A fully extracted playlist has no formats of its own: show those of the first entry.
  const first = rawEntries.find((e): e is Json => isObj(e) && Array.isArray(e.formats));
  const source = isPlaylist ? first : info;
  return {
    ok: true,
    error: '',
    title: str(info.title) || str(info.id),
    duration: isPlaylist ? entries.reduce((n, e) => n + e.duration, 0) : (num(info.duration) ?? 0),
    isLive: isLive(info),
    isPlaylist,
    entries,
    formats: source ? toFormats(source) : [],
    subtitles: source ? subtitleLangs(source.subtitles) : [],
    autoSubtitles: source ? subtitleLangs(source.automatic_captions) : [],
    extractor: str(info.extractor_key) || str(info.extractor),
    commandLine,
    raw: slim(info),
  };
}

/** Bytes the selected formats are expected to take, -1 when yt-dlp gives no hint. */
export function estimateSize(info: Json): number {
  const duration = num(info.duration) ?? 0;
  const requested = Array.isArray(info.requested_formats) ? info.requested_formats.filter(isObj) : [];
  const parts = requested.length ? requested : [info];
  let total = 0;
  for (const f of parts) {
    let size = streamSize(f, duration);
    // Audio-only streams of HLS/DASH manifests often lack a bitrate; assume a typical one rather than give up.
    if (!size && parts.length > 1 && str(f.vcodec) === 'none' && duration > 0) size = Math.round(128 * duration * 125);
    if (!size) return -1;
    total += size;
  }
  return total;
}

export function failedProbeInfo(error: string, url = ''): ProbeInfo {
  return {
    at: Date.now(),
    ok: false,
    error,
    finalUrl: url,
    status: 0,
    size: -1,
    resumable: false,
    fileName: '',
    contentType: '',
    etag: '',
    lastModified: '',
  };
}

export function toProbeInfo(info: Json, url: string): ProbeInfo {
  const isPlaylist = str(info._type) === 'playlist' || Array.isArray(info.entries);
  const title = str(info.title) || str(info.id);
  const live = isLive(info);
  const base: ProbeInfo = {
    ...failedProbeInfo('', str(info.webpage_url) || str(info.original_url) || url),
    ok: true,
    resumable: !live,
    title,
    isLive: live,
    isPlaylist,
  };
  if (isPlaylist) {
    const entries = Array.isArray(info.entries) ? info.entries.filter(isObj) : [];
    return { ...base, duration: 0, entryCount: num(info.playlist_count) ?? entries.length };
  }
  const downloads = Array.isArray(info.requested_downloads) ? info.requested_downloads.filter(isObj) : [];
  const planned = str(downloads[0]?.filename) || str(downloads[0]?._filename) || str(info.filename) || str(info._filename);
  const ext = str(info.ext);
  return {
    ...base,
    size: live ? -1 : estimateSize(info),
    fileName: planned ? baseName(planned) : sanitizeFileName(ext ? `${title}.${ext}` : title, ''),
    duration: num(info.duration) ?? 0,
    entryCount: 0,
  };
}
