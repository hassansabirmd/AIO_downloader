import { describe, expect, it } from 'vitest';
import { defaultMediaOptions } from '../../src/shared/defaults';
import type { MediaOptions } from '../../src/shared/types';
import {
  buildTranscodeArgs,
  encoderCodec,
  parseFfmpegBanner,
  parseFfmpegProgress,
  parseFfprobe,
  pickOutputExt,
  planTranscode,
  presetArgs,
  progressFraction,
  videoQualityArgs,
  type MediaFileInfo,
  type StreamInfo,
} from '../../src/main/engines/ffmpeg/transcode';

type Reencode = MediaOptions['reencode'];

function reencode(patch: Partial<Reencode> = {}): Reencode {
  return { ...defaultMediaOptions().reencode, enabled: true, ...patch };
}

function stream(type: StreamInfo['type'], codec: string, attachedPic = false): StreamInfo {
  return { type, codec, attachedPic };
}

const h264Aac: MediaFileInfo = { duration: 10, streams: [stream('video', 'h264'), stream('audio', 'aac')] };

/** Value following a flag, or undefined when the flag is absent. */
function valueOf(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
}

describe('parseFfmpegProgress', () => {
  it('reads the output position in microseconds', () => {
    expect(parseFfmpegProgress('out_time_us=5000000')).toEqual({ outTimeUs: 5_000_000 });
    // out_time_ms is a historic misnomer: the value is in microseconds too.
    expect(parseFfmpegProgress('out_time_ms=5000000')).toEqual({ outTimeUs: 5_000_000 });
    expect(parseFfmpegProgress('out_time=00:01:02.500000')).toEqual({ outTimeUs: 62_500_000 });
    expect(parseFfmpegProgress('out_time=-00:00:00.021000')).toEqual({ outTimeUs: 0 });
    expect(parseFfmpegProgress('out_time_us=-21000')).toEqual({ outTimeUs: 0 });
  });

  it('tolerates N/A and unknown keys', () => {
    expect(parseFfmpegProgress('out_time_us=N/A')).toEqual({});
    expect(parseFfmpegProgress('out_time_ms=N/A')).toEqual({});
    expect(parseFfmpegProgress('out_time=N/A')).toEqual({});
    expect(parseFfmpegProgress('speed=N/A')).toEqual({});
    expect(parseFfmpegProgress('bitrate= 500.1kbits/s')).toEqual({});
    expect(parseFfmpegProgress('stream_0_0_q=28.0')).toEqual({});
    expect(parseFfmpegProgress('dup_frames=0')).toEqual({});
  });

  it('reads speed, frame counters and the end marker', () => {
    expect(parseFfmpegProgress('speed=1.52x')).toEqual({ speed: 1.52 });
    expect(parseFfmpegProgress('speed=  23x')).toEqual({ speed: 23 });
    expect(parseFfmpegProgress('fps=48.50')).toEqual({ fps: 48.5 });
    expect(parseFfmpegProgress('frame=250')).toEqual({ frame: 250 });
    expect(parseFfmpegProgress('total_size=1048576')).toEqual({ totalSize: 1_048_576 });
    expect(parseFfmpegProgress('progress=continue')).toEqual({ done: false });
    expect(parseFfmpegProgress('progress=end')).toEqual({ done: true });
  });

  it('rejects lines that are not key=value pairs', () => {
    expect(parseFfmpegProgress('')).toBeNull();
    expect(parseFfmpegProgress('Press [q] to stop')).toBeNull();
    expect(parseFfmpegProgress('=5')).toBeNull();
    expect(parseFfmpegProgress('[libx264 @ 0x55] frame I:1 Avg QP=20.00')).toBeNull();
  });

  it('turns a position into a fraction of the duration', () => {
    expect(progressFraction(5_000_000, 10)).toBe(0.5);
    expect(progressFraction(15_000_000, 10)).toBe(1);
    expect(progressFraction(-1, 10)).toBe(0);
    expect(progressFraction(5_000_000, 0)).toBe(0);
    expect(progressFraction(NaN, 10)).toBe(0);
  });
});

describe('probing', () => {
  it('parses ffprobe JSON', () => {
    const json = JSON.stringify({
      streams: [
        { index: 0, codec_name: 'h264', codec_type: 'video', duration: '8.000000', disposition: { attached_pic: 0 } },
        { index: 1, codec_name: 'AAC', codec_type: 'audio', duration: '8.034104' },
        { index: 2, codec_name: 'mov_text', codec_type: 'subtitle' },
        { index: 3, codec_name: 'mjpeg', codec_type: 'video', disposition: { attached_pic: 1 } },
        { index: 4, codec_type: 'data' },
      ],
      format: { duration: '8.034104', format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
    });
    expect(parseFfprobe(json)).toEqual({
      duration: 8.034104,
      streams: [stream('video', 'h264'), stream('audio', 'aac'), stream('subtitle', 'mov_text'), stream('video', 'mjpeg', true), stream('other', '')],
    });
  });

  it('falls back to stream durations and survives bad input', () => {
    expect(parseFfprobe(JSON.stringify({ streams: [{ codec_type: 'audio', codec_name: 'opus', duration: '3.5' }], format: { duration: 'N/A' } })).duration).toBe(3.5);
    expect(parseFfprobe(JSON.stringify({ streams: [], format: {} }))).toEqual({ duration: 0, streams: [] });
    expect(parseFfprobe('not json')).toEqual({ duration: 0, streams: [] });
  });

  it('reads the ffmpeg banner when ffprobe is missing', () => {
    const banner = [
      "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'in.mp4':",
      '  Duration: 00:01:02.50, start: 0.000000, bitrate: 932 kb/s',
      '  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 320x180, 800 kb/s, 25 fps (default)',
      '  Stream #0:1[0x2](eng): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, mono, fltp, 64 kb/s (default)',
      '  Stream #0:2[0x3](eng): Subtitle: mov_text (tx3g / 0x67337874), 0 kb/s',
      '  Stream #0:3[0x0]: Video: mjpeg (Baseline), yuvj420p(pc), 640x360, 90k tbr, 90k tbn (attached pic)',
      'At least one output file must be specified',
    ].join('\n');
    expect(parseFfmpegBanner(banner)).toEqual({
      duration: 62.5,
      streams: [stream('video', 'h264'), stream('audio', 'aac'), stream('subtitle', 'mov_text'), stream('video', 'mjpeg', true)],
    });
    expect(parseFfmpegBanner('in.bin: Invalid data found when processing input')).toEqual({ duration: 0, streams: [] });
  });
});

describe('encoder options', () => {
  it('uses the quality flag of each encoder family', () => {
    expect(videoQualityArgs('libx264', 23, '')).toEqual(['-crf', '23']);
    expect(videoQualityArgs('libx265', 28, '')).toEqual(['-crf', '28']);
    expect(videoQualityArgs('libsvtav1', 35, '')).toEqual(['-crf', '35']);
    expect(videoQualityArgs('libvpx-vp9', 31, '')).toEqual(['-crf', '31', '-b:v', '0']);
    expect(videoQualityArgs('h264_nvenc', 23, '')).toEqual(['-rc', 'vbr', '-cq', '23', '-b:v', '0']);
    expect(videoQualityArgs('hevc_nvenc', 27, '')).toEqual(['-rc', 'vbr', '-cq', '27', '-b:v', '0']);
    expect(videoQualityArgs('av1_nvenc', 30, '')).toEqual(['-rc', 'vbr', '-cq', '30', '-b:v', '0']);
    expect(videoQualityArgs('h264_qsv', 24, '')).toEqual(['-global_quality', '24']);
    expect(videoQualityArgs('hevc_qsv', 24, '')).toEqual(['-global_quality', '24']);
    expect(videoQualityArgs('h264_amf', 22, '')).toEqual(['-rc', 'cqp', '-qp_i', '22', '-qp_p', '22']);
    expect(videoQualityArgs('hevc_amf', 22, '')).toEqual(['-rc', 'cqp', '-qp_i', '22', '-qp_p', '22']);
  });

  it('prefers a target bitrate and ignores invalid quality values', () => {
    expect(videoQualityArgs('libx264', 23, ' 2500k ')).toEqual(['-b:v', '2500k']);
    expect(videoQualityArgs('h264_nvenc', 23, '4M')).toEqual(['-b:v', '4M']);
    expect(videoQualityArgs('libx264', NaN, '')).toEqual([]);
    expect(videoQualityArgs('libx264', -1, '')).toEqual([]);
    expect(videoQualityArgs('libx264', 22.6, '')).toEqual(['-crf', '23']);
    expect(videoQualityArgs('libsvtav1', 99, '')).toEqual(['-crf', '63']);
  });

  it('translates presets per encoder family', () => {
    expect(presetArgs('libx264', 'medium')).toEqual(['-preset', 'medium']);
    expect(presetArgs('libx265', ' VerySlow ')).toEqual(['-preset', 'veryslow']);
    expect(presetArgs('libx264', '')).toEqual([]);
    expect(presetArgs('libsvtav1', 'medium')).toEqual(['-preset', '7']);
    expect(presetArgs('libsvtav1', '4')).toEqual(['-preset', '4']);
    expect(presetArgs('libsvtav1', 'bogus')).toEqual([]);
    expect(presetArgs('libvpx-vp9', 'fast')).toEqual(['-deadline', 'good', '-cpu-used', '4', '-row-mt', '1']);
    expect(presetArgs('libvpx-vp9', 'whatever')).toEqual(['-row-mt', '1']);
    expect(presetArgs('h264_nvenc', 'medium')).toEqual(['-preset', 'p4']);
    expect(presetArgs('hevc_nvenc', 'veryslow')).toEqual(['-preset', 'p7']);
    expect(presetArgs('av1_nvenc', 'p6')).toEqual(['-preset', 'p6']);
    expect(presetArgs('h264_qsv', 'ultrafast')).toEqual(['-preset', 'veryfast']);
    expect(presetArgs('hevc_qsv', 'slow')).toEqual(['-preset', 'slow']);
    expect(presetArgs('h264_amf', 'fast')).toEqual(['-quality', 'speed']);
    expect(presetArgs('hevc_amf', 'medium')).toEqual(['-quality', 'balanced']);
    expect(presetArgs('h264_amf', 'slower')).toEqual(['-quality', 'quality']);
  });

  it('knows which codec an encoder produces', () => {
    expect(encoderCodec('libx264')).toBe('h264');
    expect(encoderCodec('hevc_nvenc')).toBe('hevc');
    expect(encoderCodec('libsvtav1')).toBe('av1');
    expect(encoderCodec('libvpx-vp9')).toBe('vp9');
    expect(encoderCodec('libopus')).toBe('opus');
    expect(encoderCodec('libmp3lame')).toBe('mp3');
    expect(encoderCodec('aac')).toBe('aac');
  });
});

describe('output container', () => {
  it('keeps the requested container when it can hold the codecs', () => {
    expect(pickOutputExt({ inputExt: '.webm', container: 'mp4', video: 'h264', audio: 'aac' })).toBe('mp4');
    expect(pickOutputExt({ inputExt: 'mp4', container: 'mkv', video: 'hevc', audio: 'opus' })).toBe('mkv');
    expect(pickOutputExt({ inputExt: 'mp4', container: 'webm', video: 'vp9', audio: 'opus' })).toBe('webm');
    expect(pickOutputExt({ inputExt: 'mp4', container: 'mov', video: 'hevc', audio: 'aac' })).toBe('mov');
  });

  it('keeps the input container on auto when possible', () => {
    expect(pickOutputExt({ inputExt: '.MP4', container: 'auto', video: 'hevc', audio: 'aac' })).toBe('mp4');
    expect(pickOutputExt({ inputExt: 'mkv', container: 'auto', video: 'av1', audio: 'flac' })).toBe('mkv');
    expect(pickOutputExt({ inputExt: 'webm', container: 'auto', video: 'vp9', audio: 'opus' })).toBe('webm');
  });

  it('switches container when the codecs do not fit', () => {
    // H.264 cannot live in WebM.
    expect(pickOutputExt({ inputExt: 'webm', container: 'auto', video: 'h264', audio: 'aac' })).toBe('mp4');
    expect(pickOutputExt({ inputExt: 'mp4', container: 'webm', video: 'h264', audio: 'aac' })).toBe('mp4');
    expect(pickOutputExt({ inputExt: 'mp4', container: 'auto', video: 'vp9', audio: 'vorbis' })).toBe('webm');
    expect(pickOutputExt({ inputExt: 'mp4', container: 'mp4', video: 'h264', audio: 'flac' })).toBe('mkv');
    expect(pickOutputExt({ inputExt: 'ts', container: 'auto', video: 'h264', audio: 'aac' })).toBe('mp4');
    expect(pickOutputExt({ inputExt: 'mov', container: 'mov', video: 'av1', audio: 'aac' })).toBe('mp4');
  });

  it('picks audio containers for audio-only output', () => {
    expect(pickOutputExt({ inputExt: 'webm', container: 'auto', video: '', audio: 'aac' })).toBe('m4a');
    expect(pickOutputExt({ inputExt: 'm4a', container: 'auto', video: '', audio: 'libnone' })).toBe('mka');
    expect(pickOutputExt({ inputExt: 'm4a', container: 'mp3', video: '', audio: 'mp3' })).toBe('mp3');
    expect(pickOutputExt({ inputExt: 'm4a', container: 'opus', video: '', audio: 'opus' })).toBe('opus');
    expect(pickOutputExt({ inputExt: 'm4a', container: 'flac', video: '', audio: 'flac' })).toBe('flac');
    // The codec wins over a container that cannot hold it.
    expect(pickOutputExt({ inputExt: 'webm', container: 'mp3', video: '', audio: 'aac' })).toBe('m4a');
    expect(pickOutputExt({ inputExt: 'webm', container: 'wav', video: '', audio: 'opus' })).toBe('webm');
    expect(pickOutputExt({ inputExt: 'wav', container: 'wav', video: '', audio: 'pcm_s16le' })).toBe('wav');
    expect(pickOutputExt({ inputExt: 'mp4', container: 'mp4', video: '', audio: 'aac' })).toBe('mp4');
  });

  it('plans the transcode', () => {
    expect(planTranscode({ inputExt: '.mp4', container: 'auto', reencode: reencode({ videoCodec: 'libx265' }), info: h264Aac })).toEqual({ ext: 'mp4', video: 'hevc', audio: 'aac', noop: false });
    expect(planTranscode({ inputExt: '.mp4', container: 'webm', reencode: reencode({ videoCodec: 'libvpx-vp9', audioCodec: 'libopus' }), info: h264Aac })).toEqual({
      ext: 'webm',
      video: 'vp9',
      audio: 'opus',
      noop: false,
    });
    // Copying everything into the same container is not worth an ffmpeg run.
    expect(planTranscode({ inputExt: '.mp4', container: 'auto', reencode: reencode({ videoCodec: 'copy', audioCodec: 'copy' }), info: h264Aac }).noop).toBe(true);
    expect(planTranscode({ inputExt: '.mp4', container: 'mkv', reencode: reencode({ videoCodec: 'copy', audioCodec: 'copy' }), info: h264Aac })).toEqual({ ext: 'mkv', video: 'h264', audio: 'aac', noop: false });
    expect(planTranscode({ inputExt: '.mp4', container: 'auto', reencode: reencode({ videoCodec: 'copy', audioCodec: 'copy', extraArgs: '-ss 5' }), info: h264Aac }).noop).toBe(false);
    // An audio container drops the video stream.
    expect(planTranscode({ inputExt: '.mp4', container: 'mp3', reencode: reencode({ audioCodec: 'libmp3lame' }), info: h264Aac })).toEqual({ ext: 'mp3', video: '', audio: 'mp3', noop: false });
    // Cover art is not a video stream worth encoding.
    const audioFile: MediaFileInfo = { duration: 5, streams: [stream('audio', 'opus'), stream('video', 'mjpeg', true)] };
    expect(planTranscode({ inputExt: '.opus', container: 'auto', reencode: reencode({ audioCodec: 'aac' }), info: audioFile })).toEqual({ ext: 'm4a', video: '', audio: 'aac', noop: false });
  });
});

describe('buildTranscodeArgs', () => {
  it('re-encodes with libx264 and aac by default', () => {
    const args = buildTranscodeArgs({ input: '/w/in.mp4', output: '/w/in.transcoding.mp4', reencode: reencode(), container: 'auto', info: h264Aac });
    expect(args).toEqual([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-loglevel',
      'error',
      '-progress',
      'pipe:1',
      '-nostats',
      '-i',
      '/w/in.mp4',
      '-map',
      '0:V?',
      '-map',
      '0:a?',
      '-c:v',
      'libx264',
      '-crf',
      '23',
      '-preset',
      'medium',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-movflags',
      '+faststart',
      '/w/in.transcoding.mp4',
    ]);
  });

  it('supports stream copy for either stream', () => {
    const a = buildTranscodeArgs({ input: 'in.mp4', output: 'out.mkv', reencode: reencode({ videoCodec: 'copy', audioCodec: 'libopus', audioBitrate: '96k' }), container: 'mkv', info: h264Aac });
    expect(valueOf(a, '-c:v')).toBe('copy');
    expect(a).not.toContain('-crf');
    expect(a).not.toContain('-preset');
    expect(valueOf(a, '-c:a')).toBe('libopus');
    expect(valueOf(a, '-b:a')).toBe('96k');
    expect(a).not.toContain('-movflags');
    const b = buildTranscodeArgs({ input: 'in.mp4', output: 'out.mp4', reencode: reencode({ videoCodec: 'libx265', audioCodec: 'copy', crf: 28, preset: 'fast' }), container: 'auto', info: h264Aac });
    expect(valueOf(b, '-c:v')).toBe('libx265');
    expect(valueOf(b, '-crf')).toBe('28');
    expect(valueOf(b, '-preset')).toBe('fast');
    expect(valueOf(b, '-tag:v')).toBe('hvc1');
    expect(valueOf(b, '-c:a')).toBe('copy');
    expect(b).not.toContain('-b:a');
  });

  it('uses hardware encoder flags and a target bitrate', () => {
    const a = buildTranscodeArgs({ input: 'in.mp4', output: 'out.mp4', reencode: reencode({ videoCodec: 'hevc_nvenc', crf: 26, preset: 'slow' }), container: 'auto', info: h264Aac });
    expect(a.join(' ')).toContain('-c:v hevc_nvenc -rc vbr -cq 26 -b:v 0 -preset p5 -tag:v hvc1');
    const b = buildTranscodeArgs({ input: 'in.mp4', output: 'out.mp4', reencode: reencode({ videoCodec: 'h264_qsv', videoBitrate: '3M' }), container: 'auto', info: h264Aac });
    expect(b.join(' ')).toContain('-c:v h264_qsv -b:v 3M -preset medium');
    expect(b).not.toContain('-global_quality');
    const c = buildTranscodeArgs({ input: 'in.mp4', output: 'out.mp4', reencode: reencode({ videoCodec: 'h264_amf', crf: 20 }), container: 'auto', info: h264Aac });
    expect(c.join(' ')).toContain('-c:v h264_amf -rc cqp -qp_i 20 -qp_p 20 -quality balanced');
  });

  it('appends extra arguments just before the output', () => {
    const args = buildTranscodeArgs({ input: 'in.mp4', output: 'out file.mp4', reencode: reencode({ extraArgs: '-vf "scale=-2:720" -pix_fmt yuv420p' }), container: 'auto', info: h264Aac });
    expect(args.slice(-5)).toEqual(['-vf', 'scale=-2:720', '-pix_fmt', 'yuv420p', 'out file.mp4']);
  });

  it('drops video for audio targets and skips the bitrate for lossless audio', () => {
    const a = buildTranscodeArgs({ input: 'in.mp4', output: 'out.mp3', reencode: reencode({ audioCodec: 'libmp3lame', audioBitrate: '320k' }), container: 'mp3', info: h264Aac });
    expect(a).toContain('-vn');
    expect(a).not.toContain('0:V?');
    expect(a).not.toContain('-c:v');
    expect(valueOf(a, '-c:a')).toBe('libmp3lame');
    expect(valueOf(a, '-b:a')).toBe('320k');
    const audioOnly: MediaFileInfo = { duration: 5, streams: [stream('audio', 'opus')] };
    const b = buildTranscodeArgs({ input: 'in.opus', output: 'out.flac', reencode: reencode({ audioCodec: 'flac' }), container: 'flac', info: audioOnly });
    expect(b).toContain('-vn');
    expect(valueOf(b, '-c:a')).toBe('flac');
    expect(b).not.toContain('-b:a');
    const c = buildTranscodeArgs({ input: 'in.opus', output: 'out.m4a', reencode: reencode({ audioCodec: 'aac', audioBitrate: '' }), container: 'm4a', info: audioOnly });
    expect(c).not.toContain('-b:a');
    expect(valueOf(c, '-movflags')).toBe('+faststart');
  });

  it('carries text subtitles in a codec the container supports', () => {
    const withSubs = (codec: string): MediaFileInfo => ({ duration: 10, streams: [stream('video', 'h264'), stream('audio', 'aac'), stream('subtitle', codec)] });
    const mp4 = buildTranscodeArgs({ input: 'in.mkv', output: 'out.mp4', reencode: reencode(), container: 'mp4', info: withSubs('subrip') });
    expect(mp4).toContain('0:s?');
    expect(valueOf(mp4, '-c:s')).toBe('mov_text');
    const mkv = buildTranscodeArgs({ input: 'in.mp4', output: 'out.mkv', reencode: reencode(), container: 'mkv', info: withSubs('mov_text') });
    expect(valueOf(mkv, '-c:s')).toBe('srt');
    const mkvCopy = buildTranscodeArgs({ input: 'in.mkv', output: 'out.mkv', reencode: reencode(), container: 'mkv', info: withSubs('ass') });
    expect(valueOf(mkvCopy, '-c:s')).toBe('copy');
    const webm = buildTranscodeArgs({ input: 'in.mp4', output: 'out.webm', reencode: reencode({ videoCodec: 'libvpx-vp9', audioCodec: 'libopus' }), container: 'webm', info: withSubs('mov_text') });
    expect(valueOf(webm, '-c:s')).toBe('webvtt');
    // Bitmap subtitles cannot be converted to text: they are left out rather than failing the run.
    const bitmap = buildTranscodeArgs({ input: 'in.mkv', output: 'out.mp4', reencode: reencode(), container: 'mp4', info: withSubs('hdmv_pgs_subtitle') });
    expect(bitmap).not.toContain('0:s?');
    expect(bitmap).not.toContain('-c:s');
    const none = buildTranscodeArgs({ input: 'in.mp4', output: 'out.mp4', reencode: reencode(), container: 'auto', info: h264Aac });
    expect(none).not.toContain('0:s?');
  });
});
