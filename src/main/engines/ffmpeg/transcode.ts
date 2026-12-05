import * as fs from 'node:fs';
import * as path from 'node:path';
import type { MediaOptions } from '@shared/types';
import { quoteArgs, splitArgs } from '@shared/util';
import type { TranscodeFn } from '../../core/manager';
import { runProcess } from '../../core/proc';
import type { CoreServices } from '../../core/services';

type Reencode = MediaOptions['reencode'];

export interface StreamInfo {
  type: 'video' | 'audio' | 'subtitle' | 'other';
  /** ffprobe codec name: h264, hevc, vp9, av1, aac, opus, mp3, subrip, mov_text... */
  codec: string;
  /** Cover art stored as a video stream. */
  attachedPic: boolean;
}

export interface MediaFileInfo {
  /** Seconds, 0 = unknown. */
  duration: number;
  streams: StreamInfo[];
}

// ---------------------------------------------------------------- probing

function streamType(t: unknown): StreamInfo['type'] {
  return t === 'video' || t === 'audio' || t === 'subtitle' ? t : 'other';
}

/** Parses the output of `ffprobe -v error -of json -show_format -show_streams`. */
export function parseFfprobe(json: string): MediaFileInfo {
  let doc: { format?: { duration?: unknown }; streams?: unknown } = {};
  try {
    doc = JSON.parse(json);
  } catch {
    return { duration: 0, streams: [] };
  }
  const list = Array.isArray(doc.streams) ? (doc.streams as Record<string, unknown>[]) : [];
  const streams: StreamInfo[] = list.map((s) => ({
    type: streamType(s.codec_type),
    codec: typeof s.codec_name === 'string' ? s.codec_name.toLowerCase() : '',
    attachedPic: (s.disposition as Record<string, unknown> | undefined)?.attached_pic === 1,
  }));
  let duration = parseFloat(String(doc.format?.duration ?? ''));
  if (!Number.isFinite(duration) || duration <= 0) {
    duration = 0;
    for (const s of list) {
      const d = parseFloat(String(s.duration ?? ''));
      if (Number.isFinite(d) && d > duration) duration = d;
    }
  }
  return { duration, streams };
}

/** Fallback when ffprobe is missing: reads the banner `ffmpeg -i <file>` prints on stderr. */
export function parseFfmpegBanner(stderr: string): MediaFileInfo {
  let duration = 0;
  const d = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(stderr);
  if (d) duration = Number(d[1]) * 3600 + Number(d[2]) * 60 + parseFloat(d[3]);
  const streams: StreamInfo[] = [];
  const re = /Stream #\d+:\d+[^\n]*?: (Video|Audio|Subtitle|Data|Attachment): ([A-Za-z0-9_]+)([^\n]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stderr))) {
    const kind = m[1].toLowerCase();
    streams.push({ type: streamType(kind), codec: m[2].toLowerCase(), attachedPic: /\(attached pic\)/.test(m[3]) });
  }
  return { duration, streams };
}

// ---------------------------------------------------------------- codecs and containers

const ENCODER_CODEC: Record<string, string> = {
  libx264: 'h264',
  h264_nvenc: 'h264',
  h264_qsv: 'h264',
  h264_amf: 'h264',
  libx265: 'hevc',
  hevc_nvenc: 'hevc',
  hevc_qsv: 'hevc',
  hevc_amf: 'hevc',
  libsvtav1: 'av1',
  av1_nvenc: 'av1',
  'libvpx-vp9': 'vp9',
  aac: 'aac',
  libopus: 'opus',
  libmp3lame: 'mp3',
  flac: 'flac',
  ac3: 'ac3',
};

/** Codec an encoder produces, e.g. hevc_nvenc → hevc. */
export function encoderCodec(encoder: string): string {
  return ENCODER_CODEC[encoder] || encoder;
}

const ANY = ['*'];
const CONTAINER_VIDEO: Record<string, string[]> = {
  mp4: ['h264', 'hevc', 'av1', 'vp9', 'mpeg4'],
  m4v: ['h264', 'hevc', 'mpeg4'],
  mov: ['h264', 'hevc', 'mpeg4', 'prores'],
  webm: ['vp8', 'vp9', 'av1'],
  mkv: ANY,
};
const CONTAINER_AUDIO: Record<string, string[]> = {
  mp4: ['aac', 'mp3', 'ac3', 'eac3', 'opus', 'alac'],
  m4v: ['aac', 'mp3', 'ac3', 'eac3', 'alac'],
  mov: ['aac', 'mp3', 'ac3', 'eac3', 'alac'],
  webm: ['opus', 'vorbis'],
  mkv: ANY,
  mka: ANY,
  m4a: ['aac', 'alac'],
  aac: ['aac'],
  mp3: ['mp3'],
  opus: ['opus'],
  ogg: ['opus', 'vorbis', 'flac'],
  flac: ['flac'],
  ac3: ['ac3'],
  wav: ['pcm'],
};
const AUDIO_DEFAULT_EXT: Record<string, string> = { aac: 'm4a', alac: 'm4a', mp3: 'mp3', opus: 'opus', vorbis: 'ogg', flac: 'flac', ac3: 'ac3', pcm: 'wav' };

function codecFamily(codec: string): string {
  return codec.startsWith('pcm_') ? 'pcm' : codec;
}

function allows(table: Record<string, string[]>, ext: string, codec: string): boolean {
  const list = table[ext];
  return !!list && (list === ANY || list.includes(codecFamily(codec)));
}

/**
 * Extension for the transcoded file: the requested container when it can hold the codecs, else the
 * input's, else a container that fits. `video`/`audio` are codec names ('' = no such stream).
 */
export function pickOutputExt(o: { inputExt: string; container: MediaOptions['container']; video: string; audio: string }): string {
  const fits = (ext: string) => {
    if (o.video) return allows(CONTAINER_VIDEO, ext, o.video) && (!o.audio || allows(CONTAINER_AUDIO, ext, o.audio));
    return !!o.audio && allows(CONTAINER_AUDIO, ext, o.audio);
  };
  const candidates: string[] = [];
  if (o.container !== 'auto') candidates.push(o.container);
  candidates.push(o.inputExt.toLowerCase().replace(/^\./, ''));
  if (o.video) candidates.push('mp4', 'webm', 'mkv');
  else candidates.push(AUDIO_DEFAULT_EXT[codecFamily(o.audio)] || 'mka', 'mka');
  return candidates.find((c) => c && fits(c)) || (o.video ? 'mkv' : 'mka');
}

type Family = 'x26x' | 'svtav1' | 'vpx' | 'nvenc' | 'qsv' | 'amf' | 'other';

function encoderFamily(encoder: string): Family {
  if (encoder === 'libx264' || encoder === 'libx265') return 'x26x';
  if (encoder === 'libsvtav1') return 'svtav1';
  if (encoder.startsWith('libvpx')) return 'vpx';
  if (encoder.endsWith('_nvenc')) return 'nvenc';
  if (encoder.endsWith('_qsv')) return 'qsv';
  if (encoder.endsWith('_amf')) return 'amf';
  return 'other';
}

/** Rate control flags: a target bitrate wins, otherwise the constant quality flag of the encoder family. */
export function videoQualityArgs(encoder: string, crf: number, bitrate: string): string[] {
  if (bitrate.trim()) return ['-b:v', bitrate.trim()];
  if (!Number.isFinite(crf) || crf < 0) return [];
  const q = String(Math.min(63, Math.round(crf)));
  switch (encoderFamily(encoder)) {
    case 'x26x':
    case 'svtav1':
      return ['-crf', q];
    case 'vpx':
      // libvpx only honours -crf as constant quality when the bitrate cap is lifted.
      return ['-crf', q, '-b:v', '0'];
    case 'nvenc':
      return ['-rc', 'vbr', '-cq', q, '-b:v', '0'];
    case 'qsv':
      return ['-global_quality', q];
    case 'amf':
      return ['-rc', 'cqp', '-qp_i', q, '-qp_p', q];
    default:
      return [];
  }
}

const X264_PRESETS = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow', 'placebo'];
const SVT_PRESET = [12, 11, 10, 9, 8, 7, 5, 4, 2, 1];
const VPX_CPU_USED = [5, 5, 5, 4, 4, 2, 1, 1, 0, 0];
const NVENC_PRESET = ['p1', 'p1', 'p2', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p7'];
const QSV_PRESET = ['veryfast', 'veryfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow', 'veryslow'];
const AMF_QUALITY = ['speed', 'speed', 'speed', 'speed', 'speed', 'balanced', 'quality', 'quality', 'quality', 'quality'];

/** Translates the x264 style preset names of the UI into what each encoder family understands. */
export function presetArgs(encoder: string, preset: string): string[] {
  const p = preset.trim().toLowerCase();
  if (!p) return [];
  const i = X264_PRESETS.indexOf(p);
  switch (encoderFamily(encoder)) {
    case 'x26x':
      return ['-preset', p];
    case 'svtav1':
      if (/^\d+$/.test(p)) return ['-preset', p];
      return i >= 0 ? ['-preset', String(SVT_PRESET[i])] : [];
    case 'vpx':
      if (/^\d$/.test(p)) return ['-deadline', 'good', '-cpu-used', p, '-row-mt', '1'];
      return i >= 0 ? ['-deadline', 'good', '-cpu-used', String(VPX_CPU_USED[i]), '-row-mt', '1'] : ['-row-mt', '1'];
    case 'nvenc':
      return ['-preset', i >= 0 ? NVENC_PRESET[i] : p];
    case 'qsv':
      return ['-preset', i >= 0 ? QSV_PRESET[i] : p];
    case 'amf':
      if (p === 'speed' || p === 'balanced' || p === 'quality') return ['-quality', p];
      return i >= 0 ? ['-quality', AMF_QUALITY[i]] : [];
    default:
      return [];
  }
}

const TEXT_SUBS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']);

/** Subtitle codec for the output container, null = subtitles cannot be carried over. */
function subtitleCodec(ext: string, subs: StreamInfo[]): string | null {
  if (!subs.length) return null;
  const allText = subs.every((s) => TEXT_SUBS.has(s.codec));
  if (ext === 'mkv') return subs.some((s) => s.codec === 'mov_text') ? (allText ? 'srt' : null) : 'copy';
  if (ext === 'mp4' || ext === 'm4v' || ext === 'mov') return allText ? 'mov_text' : null;
  if (ext === 'webm') return allText ? 'webvtt' : null;
  return null;
}

export interface TranscodePlan {
  /** Extension of the output file (without dot). */
  ext: string;
  /** Codec names the output will carry ('' = stream absent or dropped). */
  video: string;
  audio: string;
  /** True when ffmpeg would only copy everything into the same container. */
  noop: boolean;
}

/** Decides what the output of a transcode looks like. */
export function planTranscode(o: { inputExt: string; container: MediaOptions['container']; reencode: Reencode; info: MediaFileInfo }): TranscodePlan {
  const sourceVideo = o.info.streams.find((s) => s.type === 'video' && !s.attachedPic);
  const sourceAudio = o.info.streams.find((s) => s.type === 'audio');
  const audioTarget = ['mp3', 'm4a', 'opus', 'flac', 'wav'].includes(o.container);
  const keepVideo = !!sourceVideo && !audioTarget;
  const video = keepVideo ? (o.reencode.videoCodec === 'copy' ? sourceVideo.codec : encoderCodec(o.reencode.videoCodec)) : '';
  const audio = sourceAudio ? (o.reencode.audioCodec === 'copy' ? sourceAudio.codec : encoderCodec(o.reencode.audioCodec)) : '';
  const inputExt = o.inputExt.toLowerCase().replace(/^\./, '');
  const ext = pickOutputExt({ inputExt, container: o.container, video, audio });
  const copiesVideo = !keepVideo || o.reencode.videoCodec === 'copy';
  const copiesAudio = !sourceAudio || o.reencode.audioCodec === 'copy';
  const dropsVideo = !!sourceVideo && !keepVideo;
  return { ext, video, audio, noop: copiesVideo && copiesAudio && !dropsVideo && ext === inputExt && !o.reencode.extraArgs.trim() };
}

export interface TranscodeArgOptions {
  input: string;
  output: string;
  reencode: Reencode;
  container: MediaOptions['container'];
  info: MediaFileInfo;
}

/** ffmpeg arguments (without the executable) that convert `input` into `output`. */
export function buildTranscodeArgs(o: TranscodeArgOptions): string[] {
  const r = o.reencode;
  const outExt = path.extname(o.output).slice(1).toLowerCase();
  const plan = planTranscode({ inputExt: path.extname(o.input), container: o.container, reencode: r, info: o.info });
  const hasAudio = o.info.streams.some((s) => s.type === 'audio');
  const subs = o.info.streams.filter((s) => s.type === 'subtitle');
  const subCodec = plan.video ? subtitleCodec(outExt, subs) : null;

  const args = ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats', '-i', o.input];
  // "V" skips cover art, which would otherwise be encoded as a second video stream.
  if (plan.video) args.push('-map', '0:V?');
  else args.push('-vn');
  args.push('-map', '0:a?');
  if (subCodec) args.push('-map', '0:s?');

  if (plan.video) {
    if (r.videoCodec === 'copy') args.push('-c:v', 'copy');
    else args.push('-c:v', r.videoCodec, ...videoQualityArgs(r.videoCodec, r.crf, r.videoBitrate), ...presetArgs(r.videoCodec, r.preset));
    // QuickTime based players only accept HEVC under the hvc1 tag.
    if (plan.video === 'hevc' && (outExt === 'mp4' || outExt === 'mov' || outExt === 'm4v')) args.push('-tag:v', 'hvc1');
  }
  if (hasAudio) {
    if (r.audioCodec === 'copy') args.push('-c:a', 'copy');
    else {
      args.push('-c:a', r.audioCodec);
      if (r.audioBitrate.trim() && r.audioCodec !== 'flac') args.push('-b:a', r.audioBitrate.trim());
    }
  }
  if (subCodec) args.push('-c:s', subCodec);
  if (outExt === 'mp4' || outExt === 'm4v' || outExt === 'mov' || outExt === 'm4a') args.push('-movflags', '+faststart');
  args.push(...splitArgs(r.extraArgs), o.output);
  return args;
}

// ---------------------------------------------------------------- progress

export interface FfmpegProgress {
  /** Microseconds of output written so far. */
  outTimeUs?: number;
  /** Encoding speed relative to real time. */
  speed?: number;
  fps?: number;
  frame?: number;
  totalSize?: number;
  /** True for the final "progress=end" block. */
  done?: boolean;
}

function clockToUs(text: string): number | undefined {
  const m = /^(-?)(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(text);
  if (!m) return undefined;
  const us = Math.round((Number(m[2]) * 3600 + Number(m[3]) * 60 + parseFloat(m[4])) * 1e6);
  return m[1] ? 0 : us;
}

/** Parses one `key=value` line of `ffmpeg -progress`; null for anything else. Values of "N/A" are skipped. */
export function parseFfmpegProgress(line: string): FfmpegProgress | null {
  const eq = line.indexOf('=');
  if (eq <= 0) return null;
  const key = line.slice(0, eq).trim();
  const value = line.slice(eq + 1).trim();
  if (!/^[a-z0-9_]+$/.test(key)) return null;
  if (key === 'progress') return { done: value === 'end' };
  if (!value || value === 'N/A') return {};
  const n = parseFloat(value);
  switch (key) {
    // Despite its name out_time_ms is in microseconds as well.
    case 'out_time_us':
    case 'out_time_ms':
      return Number.isFinite(n) ? { outTimeUs: Math.max(0, n) } : {};
    case 'out_time': {
      const us = clockToUs(value);
      return us === undefined ? {} : { outTimeUs: us };
    }
    case 'speed':
      return Number.isFinite(n) ? { speed: n } : {};
    case 'fps':
      return Number.isFinite(n) ? { fps: n } : {};
    case 'frame':
      return Number.isFinite(n) ? { frame: n } : {};
    case 'total_size':
      return Number.isFinite(n) ? { totalSize: n } : {};
    default:
      return {};
  }
}

/** 0..1 for a position in the output, 0 when the duration is unknown. */
export function progressFraction(outTimeUs: number, durationSec: number): number {
  if (!(durationSec > 0) || !Number.isFinite(outTimeUs)) return 0;
  return Math.max(0, Math.min(1, outTimeUs / (durationSec * 1e6)));
}

// ---------------------------------------------------------------- transcoder

export const FFMPEG_MISSING = 'ffmpeg is not installed. Open Tools → Binary Manager to install it.';

async function inspect(ffmpeg: string, ffprobe: string, file: string, signal: AbortSignal): Promise<MediaFileInfo> {
  if (ffprobe) {
    const r = await runProcess(ffprobe, ['-v', 'error', '-of', 'json', '-show_format', '-show_streams', file], { signal, capture: 8 * 1024 * 1024 });
    if (r.code !== 0) throw new Error(`ffprobe could not read ${path.basename(file)}: ${r.stderr.trim().split(/\r?\n/).pop() || `exit code ${r.code}`}`);
    return parseFfprobe(r.stdout);
  }
  // Without an output ffmpeg prints the stream list and exits with an error; that is all we need.
  const r = await runProcess(ffmpeg, ['-hide_banner', '-nostdin', '-i', file], { signal });
  return parseFfmpegBanner(r.stderr);
}

/** Creates the function the transcode stage calls for every media output of a task. */
export function createTranscoder(services: CoreServices): TranscodeFn {
  return async (task, file, run, onFraction) => {
    const ffmpeg = services.binaries.resolve('ffmpeg');
    if (!ffmpeg) throw new Error(FFMPEG_MISSING);
    const media = task.media ?? services.settings.get().media.defaults;
    const info = await inspect(ffmpeg, services.binaries.resolve('ffprobe'), file.path, run.signal);
    if (!info.streams.some((s) => (s.type === 'video' && !s.attachedPic) || s.type === 'audio')) {
      throw new Error(`${file.name} has no audio or video stream to transcode`);
    }

    const dir = path.dirname(file.path);
    const inputExt = path.extname(file.path);
    const stem = path.basename(file.path, inputExt);
    const plan = planTranscode({ inputExt, container: media.container, reencode: media.reencode, info });
    if (plan.noop) {
      run.log.info(`${file.name}: nothing to transcode (streams are copied into the same container)`);
      onFraction(1);
      return file.path;
    }

    // Written next to the input so the final rename never crosses a volume.
    const tmp = path.join(dir, `${stem}.transcoding.${plan.ext}`);
    const finalPath = path.join(dir, `${stem}.${plan.ext}`);
    const args = buildTranscodeArgs({ input: file.path, output: tmp, reencode: media.reencode, container: media.container, info });
    run.command(quoteArgs([ffmpeg, ...args]));
    run.log.info(`transcoding ${file.name} → ${plan.video || 'no video'} / ${plan.audio || 'no audio'} (.${plan.ext})`);

    const label = `Transcoding ${file.name}`;
    let speed = 0;
    let last = -1;
    const errors: string[] = [];
    onFraction(0, label);
    try {
      const r = await runProcess(ffmpeg, args, {
        signal: run.signal,
        capture: 16 * 1024,
        onStdout: (line) => {
          const p = parseFfmpegProgress(line);
          if (!p) return;
          if (p.speed !== undefined) speed = p.speed;
          if (p.outTimeUs === undefined) return;
          const f = progressFraction(p.outTimeUs, info.duration);
          if (Math.abs(f - last) < 0.002) return;
          last = f;
          onFraction(f, speed > 0 ? `${label} · ${speed.toFixed(speed < 10 ? 1 : 0)}x` : label);
        },
        // stderr has to be consumed or ffmpeg blocks once the pipe is full.
        onStderr: (line) => {
          errors.push(line);
          if (errors.length > 20) errors.shift();
          run.log.warn(`ffmpeg: ${line}`);
        },
      });
      if (r.code !== 0) throw new Error(`ffmpeg failed (exit code ${r.code})${errors.length ? `: ${errors[errors.length - 1]}` : ''}`);
      if (!(await fs.promises.stat(tmp).catch(() => null))?.size) throw new Error('ffmpeg produced an empty file');
    } catch (err) {
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }

    await fs.promises.rm(file.path, { force: true });
    if (finalPath !== file.path) await fs.promises.rm(finalPath, { force: true });
    await fs.promises.rename(tmp, finalPath);
    onFraction(1, label);
    return finalPath;
  };
}
