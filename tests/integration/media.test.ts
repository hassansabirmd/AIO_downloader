import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { defaultRequest } from '../../src/shared/defaults';
import type { BinaryName, Task, TaskProgress } from '../../src/shared/types';
import type { CoreServices, MediaEngine } from '../../src/main/core/services';
import { createTranscoder } from '../../src/main/engines/ffmpeg/transcode';
import { YtdlpEngine } from '../../src/main/engines/ytdlp/engine';
import { makeHarness, waitFor, waitUntil, type Harness, type HarnessOptions } from './harness';
import { startTestServer, type TestServer } from './server';
import * as tools from './tools';

const bins: Partial<Record<BinaryName, string>> = {};
let fixtures = '';
let server: TestServer;
let h: Harness;
/** Every progress update the engine reported during the current test. */
let progress: Partial<TaskProgress>[] = [];

function ff(args: string[]): void {
  execFileSync(bins.ffmpeg!, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: 'pipe' });
}

const VIDEO = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '32', '-g', '25', '-keyint_min', '25', '-sc_threshold', '0', '-pix_fmt', 'yuv420p'];
const AUDIO = ['-c:a', 'aac', '-b:a', '64k'];

function testVideo(size: string, seconds: number): string[] {
  return ['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=25`, '-t', String(seconds)];
}

function testTone(seconds: number): string[] {
  return ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', String(seconds)];
}

function hlsOut(dir: string, segmentSeconds: number, extra: string[] = []): string[] {
  fs.mkdirSync(dir, { recursive: true });
  return ['-f', 'hls', '-hls_time', String(segmentSeconds), '-hls_playlist_type', 'vod', ...extra, '-hls_segment_filename', path.join(dir, 'seg%03d.ts'), path.join(dir, 'index.m3u8')];
}

function buildFixtures(root: string): void {
  // Plain VOD: 12 s, six segments, muxed audio and video.
  ff([...testVideo('320x180', 12), ...testTone(12), ...VIDEO, ...AUDIO, ...hlsOut(path.join(root, 'vod'), 2)]);

  // AES-128: the key is fetched from the server like any other resource.
  const enc = path.join(root, 'enc');
  fs.mkdirSync(enc, { recursive: true });
  fs.writeFileSync(path.join(enc, 'enc.key'), crypto.randomBytes(16));
  fs.writeFileSync(path.join(enc, 'keyinfo.txt'), `enc.key\n${path.join(enc, 'enc.key')}\n0123456789abcdef0123456789abcdef\n`);
  ff([...testVideo('320x180', 8), ...testTone(8), ...VIDEO, ...AUDIO, ...hlsOut(enc, 2, ['-hls_key_info_file', path.join(enc, 'keyinfo.txt')])]);

  // Master playlist: two video-only renditions, a separate audio rendition and a WebVTT subtitle track.
  const master = path.join(root, 'master');
  ff([...testVideo('320x180', 10), '-an', ...VIDEO, ...hlsOut(path.join(master, 'low'), 2)]);
  ff([...testVideo('640x480', 10), '-an', ...VIDEO, ...hlsOut(path.join(master, 'high'), 2)]);
  ff([...testTone(10), '-vn', ...AUDIO, ...hlsOut(path.join(master, 'audio'), 2)]);
  fs.mkdirSync(path.join(master, 'subs'), { recursive: true });
  fs.writeFileSync(path.join(master, 'subs', 'sub0.vtt'), 'WEBVTT\n\n00:00:00.500 --> 00:00:04.000\nHello from the fixture\n\n00:00:05.000 --> 00:00:09.000\nSecond cue\n');
  fs.writeFileSync(
    path.join(master, 'subs', 'index.m3u8'),
    '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:10.000000,\nsub0.vtt\n#EXT-X-ENDLIST\n',
  );
  fs.writeFileSync(
    path.join(master, 'master.m3u8'),
    [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio/index.m3u8"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="subs/index.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x180,CODECS="avc1.42c00d,mp4a.40.2",AUDIO="aud",SUBTITLES="subs"',
      'low/index.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x480,CODECS="avc1.42c01e,mp4a.40.2",AUDIO="aud",SUBTITLES="subs"',
      'high/index.m3u8',
      '',
    ].join('\n'),
  );

  // Many short segments for the pause / resume test.
  ff([...testVideo('160x90', 16), ...testTone(16), ...VIDEO, ...AUDIO, ...hlsOut(path.join(root, 'long'), 1)]);

  // A playlist whose third segment does not exist.
  const broken = path.join(root, 'broken');
  fs.mkdirSync(broken, { recursive: true });
  fs.copyFileSync(path.join(root, 'vod', 'index.m3u8'), path.join(broken, 'index.m3u8'));
  for (const seg of ['seg000.ts', 'seg001.ts']) fs.copyFileSync(path.join(root, 'vod', seg), path.join(broken, seg));
}

interface Probed {
  duration: number;
  streams: { codec_type: string; codec_name: string; height?: number }[];
}

function ffprobe(file: string): Probed {
  const out = execFileSync(bins.ffprobe!, ['-v', 'error', '-of', 'json', '-show_format', '-show_streams', file], { encoding: 'utf8' });
  const doc = JSON.parse(out) as { format: { duration: string }; streams: Probed['streams'] };
  return { duration: parseFloat(doc.format.duration), streams: doc.streams };
}

function codecs(p: Probed): string[] {
  return p.streams.map((s) => `${s.codec_type}:${s.codec_name}`).sort();
}

/** Records every progress update on its way to the manager. */
function spy(real: YtdlpEngine): MediaEngine {
  return {
    id: real.id,
    probe: (task, run) => real.probe(task, run),
    probeMedia: (url, request, flat, signal) => real.probeMedia(url, request, flat, signal),
    previewCommand: (task) => real.previewCommand(task),
    download: (task, run) =>
      real.download(task, {
        ...run,
        progress: (p) => {
          progress.push({ ...p });
          run.progress(p);
        },
      }),
  };
}

let engine: YtdlpEngine;

function mediaHarness(opts: HarnessOptions = {}): Harness {
  progress = [];
  return makeHarness({
    services: { binaries: { resolve: (n) => bins[n] ?? '' } },
    engines: (s: CoreServices) => {
      engine = new YtdlpEngine(s);
      return { ytdlp: spy(engine) };
    },
    deps: (s: CoreServices) => ({ transcode: createTranscoder(s) }),
    ...opts,
  });
}

function requestsFor(prefix: string) {
  return server.requests.filter((r) => r.url.startsWith(prefix));
}

interface SlowProxy {
  url: string;
  close(): Promise<void>;
}

/**
 * Forward proxy that delays matching responses so a download can be paused half way.
 * It also answers 416 where the test server replies with an empty 206 for a range starting at the
 * end of the file; yt-dlp relies on the 416 to recognise a fragment that was already complete.
 */
async function startSlowProxy(delayMs: number, match: RegExp): Promise<SlowProxy> {
  const sockets = new Set<Socket>();
  const proxy = http.createServer((req, res) => {
    res.on('error', () => {});
    const target = new URL(req.url || '/');
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    const upstream = http.request({ host: target.hostname, port: target.port, path: target.pathname + target.search, method: req.method, headers }, (up) => {
      const send = () => {
        if (req.headers.range && up.statusCode === 206 && up.headers['content-length'] === '0') {
          up.resume();
          res.writeHead(416, { 'content-range': `bytes */${String(up.headers['content-range'] || '').split('/')[1] || '*'}` });
          res.end();
          return;
        }
        res.writeHead(up.statusCode || 502, up.headers);
        up.pipe(res);
      };
      if (match.test(target.pathname)) setTimeout(send, delayMs);
      else send();
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  proxy.on('connection', (s) => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', () => resolve()));
  return {
    url: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
    close() {
      for (const s of sockets) s.destroy();
      return new Promise<void>((resolve) => proxy.close(() => resolve()));
    },
  };
}

function expectCompleted(task: Task): void {
  expect(task.error).toBe('');
  expect(task.status).toBe('completed');
}

beforeAll(async () => {
  bins['yt-dlp'] = tools.ytdlp();
  bins.ffmpeg = tools.ffmpeg();
  bins.ffprobe = tools.ffprobe();
  expect(bins['yt-dlp'], 'yt-dlp is required for the media tests').toBeTruthy();
  expect(bins.ffmpeg, 'ffmpeg is required for the media tests').toBeTruthy();
  expect(bins.ffprobe, 'ffprobe is required for the media tests').toBeTruthy();
  fixtures = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-media-fixtures-'));
  buildFixtures(fixtures);
  server = await startTestServer(fixtures);
  // An RSS feed is the simplest playlist the generic extractor understands.
  fs.writeFileSync(
    path.join(fixtures, 'feed.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>Fixture feed</title>` +
      `<item><title>First clip</title><enclosure url="${server.url}/static/vod/index.m3u8" type="application/vnd.apple.mpegurl"/></item>` +
      `<item><title>Second clip</title><enclosure url="${server.url}/static/enc/index.m3u8" type="application/vnd.apple.mpegurl"/></item>` +
      `</channel></rss>\n`,
  );
});

afterAll(async () => {
  await server?.close();
  if (fixtures) fs.rmSync(fixtures, { recursive: true, force: true });
});

afterEach(async () => {
  await h?.cleanup();
  server.reset();
});

describe('yt-dlp engine', () => {
  it('downloads an HLS stream with custom headers and cookies', async () => {
    h = mediaHarness();
    const url = `${server.url}/static/vod/index.m3u8?needheader=X-Token:abc&needcookie=sid:42`;
    const [task] = h.manager.addTasks(
      [
        {
          kind: 'media',
          url,
          request: {
            headers: [
              { name: 'X-Token', value: 'abc' },
              { name: 'X-Disabled', value: 'no', enabled: false },
            ],
            cookies: 'sid=42; theme=dark',
            referer: 'https://example.com/player',
            userAgent: 'TestAgent/1.0',
          },
          media: { concurrentFragments: 2 },
        },
      ],
      { start: true },
    );
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expectCompleted(done);

    expect(done.outputs).toHaveLength(1);
    const out = done.outputs[0];
    expect(out.savedTo).toBe(path.join(h.downloadDir, 'index [index].mp4'));
    expect(done.name).toBe('index [index].mp4');
    expect(out.size).toBe(fs.statSync(out.savedTo).size);
    const probed = ffprobe(out.savedTo);
    expect(probed.duration).toBeGreaterThan(11.5);
    expect(probed.duration).toBeLessThan(12.6);
    expect(codecs(probed)).toEqual(['audio:aac', 'video:h264']);

    // Headers and cookies reach the playlist and every segment.
    const reqs = requestsFor('/static/vod/');
    expect(reqs.filter((r) => r.url.includes('index.m3u8')).length).toBeGreaterThan(0);
    expect(new Set(reqs.filter((r) => r.url.endsWith('.ts')).map((r) => r.url)).size).toBe(6);
    for (const r of reqs) {
      expect(r.headers['x-token']).toBe('abc');
      expect(r.headers['x-disabled']).toBeUndefined();
      expect(r.headers['user-agent']).toBe('TestAgent/1.0');
      expect(r.headers.referer).toBe('https://example.com/player');
      expect(String(r.headers.cookie)).toContain('sid=42');
      expect(String(r.headers.cookie)).toContain('theme=dark');
    }

    // Progress: byte counts, a running fraction, the stream label and the post-processing phase.
    const downloads = progress.filter((p) => p.downloaded !== undefined);
    expect(downloads.length).toBeGreaterThan(1);
    expect(downloads.every((p) => /^video 0/.test(p.message || ''))).toBe(true);
    expect(downloads.some((p) => /fragment \d\/6$/.test(p.message || ''))).toBe(true);
    expect(downloads[downloads.length - 1].fraction).toBe(1);
    expect(downloads[downloads.length - 1].downloaded).toBeGreaterThan(100_000);
    const fractions = downloads.map((p) => p.fraction!);
    expect([...fractions].sort((a, b) => a - b)).toEqual(fractions);
    expect(progress.some((p) => p.fraction === -1 && /…$/.test(p.message || ''))).toBe(true);

    const details = h.manager.getDetails(task.id)!;
    expect(details.commandLines[0]).toContain('yt-dlp');
    expect(details.commandLines[0]).toContain('X-Token:abc');
    expect(details.commandLines[0]).toContain('--cookies');
    expect(details.commandLines[0]).not.toContain('sid=42');
    // Nothing is left in the temporary folder, in particular not the cookie file.
    expect(fs.existsSync(path.join(h.downloadDir, '.aio-incomplete'))).toBe(false);
    expect(fs.readdirSync(h.downloadDir)).toEqual(['index [index].mp4']);
  });

  it('decrypts AES-128 encrypted segments', async () => {
    h = mediaHarness();
    const [task] = h.manager.addTasks([{ kind: 'media', url: `${server.url}/static/enc/index.m3u8`, request: { headers: [{ name: 'X-Key-Auth', value: 'k1' }] } }], { start: true });
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expectCompleted(done);
    const probed = ffprobe(done.outputs[0].savedTo);
    expect(probed.duration).toBeGreaterThan(7.5);
    expect(probed.duration).toBeLessThan(8.6);
    expect(codecs(probed)).toEqual(['audio:aac', 'video:h264']);
    const key = requestsFor('/static/enc/enc.key');
    expect(key.length).toBeGreaterThan(0);
    expect(key[0].headers['x-key-auth']).toBe('k1');
  });

  it('selects a rendition by height, merges separate audio and writes subtitles', async () => {
    h = mediaHarness();
    const [task] = h.manager.addTasks(
      [{ kind: 'media', url: `${server.url}/static/master/master.m3u8`, media: { quality: '360', subtitles: { enabled: true, langs: 'en.*', auto: false, embed: false, convert: '' } } }],
      { start: true },
    );
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expectCompleted(done);

    expect(done.outputs.map((o) => o.name)).toEqual(['master [master].mp4', 'master [master].en.vtt']);
    expect(fs.readFileSync(done.outputs[1].savedTo, 'utf8')).toContain('Hello from the fixture');
    const probed = ffprobe(done.outputs[0].savedTo);
    expect(codecs(probed)).toEqual(['audio:aac', 'video:h264']);
    expect(probed.streams.find((s) => s.codec_type === 'video')!.height).toBe(180);
    expect(probed.duration).toBeGreaterThan(9.5);
    expect(probed.duration).toBeLessThan(10.6);
    // Only the 180p rendition fits "at most 360p".
    expect(requestsFor('/static/master/high/seg').length).toBe(0);
    expect(requestsFor('/static/master/low/seg').length).toBe(5);

    const messages = progress.map((p) => p.message || '');
    expect(messages.some((m) => m.startsWith('Subtitles'))).toBe(true);
    expect(messages.some((m) => m.startsWith('video 300'))).toBe(true);
    expect(messages.some((m) => m.startsWith('audio aud-English'))).toBe(true);
    expect(messages).toContain('Merging…');
    // Video and audio are separate downloads but the fraction keeps growing across both.
    const fractions = progress.filter((p) => p.downloaded !== undefined).map((p) => p.fraction!);
    expect([...fractions].sort((a, b) => a - b)).toEqual(fractions);
    const firstAudio = progress.find((p) => (p.message || '').startsWith('audio'))!;
    expect(firstAudio.fraction).toBeGreaterThan(0.5);
    expect(fractions[fractions.length - 1]).toBe(1);
  });

  it('embeds subtitles and remuxes into the requested container', async () => {
    h = mediaHarness();
    const [task] = h.manager.addTasks(
      [
        {
          kind: 'media',
          url: `${server.url}/static/master/master.m3u8`,
          media: { container: 'mkv', embedMetadata: true, subtitles: { enabled: true, langs: 'en', auto: false, embed: true, convert: '' } },
        },
      ],
      { start: true },
    );
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expectCompleted(done);
    // The subtitle lives inside the file; no side file is kept.
    expect(done.outputs.map((o) => o.name)).toEqual(['master [master].mkv']);
    const probed = ffprobe(done.outputs[0].savedTo);
    expect(probed.streams.map((s) => s.codec_type).sort()).toEqual(['audio', 'subtitle', 'video']);
    expect(probed.streams.find((s) => s.codec_type === 'video')!.height).toBe(480);
    expect(progress.map((p) => p.message)).toContain('Embedding subtitles…');
  });

  it('resumes a paused download from the fragments it already has', async () => {
    const proxy = await startSlowProxy(200, /\/seg\d+\.ts$/);
    try {
      h = mediaHarness();
      const [task] = h.manager.addTasks(
        [{ kind: 'media', url: `${server.url}/static/long/index.m3u8`, request: { proxy: proxy.url, cookies: 'sid=1' }, media: { concurrentFragments: 1 } }],
        { start: true },
      );
      const workDir = path.join(h.downloadDir, '.aio-incomplete', task.id);
      await waitUntil(h.manager, task.id, () => requestsFor('/static/long/seg').length >= 6);
      h.manager.pause([task.id]);
      const paused = await waitFor(h.manager, task.id, ['paused']);
      expect(paused.progress.downloaded).toBeGreaterThan(0);
      expect(paused.progress.fraction).toBeGreaterThan(0);
      expect(paused.progress.fraction).toBeLessThan(1);
      const requestedBefore = requestsFor('/static/long/seg').length;
      expect(requestedBefore).toBeLessThan(16);
      // The partial file and yt-dlp's resume state stay, the cookie file does not.
      const left = fs.readdirSync(workDir);
      expect(left.some((n) => n.endsWith('.part'))).toBe(true);
      expect(left.some((n) => n.endsWith('.ytdl'))).toBe(true);
      expect(left.some((n) => n.includes('cookies'))).toBe(false);

      server.reset();
      h.manager.start([task.id]);
      const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
      expectCompleted(done);
      expect(done.attempts).toBe(2);
      const after = requestsFor('/static/long/seg').map((r) => r.url);
      // Fragments that were complete before the pause are not fetched again.
      for (const early of ['seg000.ts', 'seg001.ts', 'seg002.ts', 'seg003.ts']) expect(after.some((u) => u.endsWith(early))).toBe(false);
      expect(after.some((u) => u.endsWith('seg015.ts'))).toBe(true);
      expect(after.length).toBeLessThan(16);
      const probed = ffprobe(done.outputs[0].savedTo);
      expect(probed.duration).toBeGreaterThan(15.5);
      expect(probed.duration).toBeLessThan(16.6);
      expect(fs.existsSync(workDir)).toBe(false);
    } finally {
      await proxy.close();
    }
  });

  it('re-encodes video and audio into another codec and container', async () => {
    h = mediaHarness();
    const [task] = h.manager.addTasks(
      [
        {
          kind: 'media',
          url: `${server.url}/static/enc/index.m3u8`,
          media: {
            container: 'webm',
            reencode: { enabled: true, videoCodec: 'libvpx-vp9', crf: 45, videoBitrate: '', preset: 'ultrafast', audioCodec: 'libopus', audioBitrate: '48k', extraArgs: '' },
          },
        },
      ],
      { start: true },
    );
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expectCompleted(done);
    expect(done.outputs.map((o) => o.name)).toEqual(['index [index].webm']);
    const probed = ffprobe(done.outputs[0].savedTo);
    expect(codecs(probed)).toEqual(['audio:opus', 'video:vp9']);
    expect(probed.duration).toBeGreaterThan(7.5);
    expect(probed.duration).toBeLessThan(8.6);
    expect(done.outputs[0].size).toBe(fs.statSync(done.outputs[0].savedTo).size);
    const stage = done.stages.find((s) => s.id === 'transcode')!;
    expect(stage.status).toBe('done');
    expect(stage.message).toContain('Transcoding index [index].mp4');
    const commands = h.manager.getDetails(task.id)!.commandLines;
    expect(commands.some((c) => c.includes('-c:v libvpx-vp9') && c.includes('-progress pipe:1'))).toBe(true);
    // The yt-dlp step leaves the container alone when a transcode follows.
    expect(commands[0]).not.toContain('--remux-video');
    expect(fs.readdirSync(h.downloadDir)).toEqual(['index [index].webm']);
  });

  it('extracts audio only and converts it with the transcoder', async () => {
    h = mediaHarness();
    const [task] = h.manager.addTasks(
      [
        {
          kind: 'media',
          url: `${server.url}/static/master/master.m3u8`,
          media: {
            quality: 'audio',
            container: 'mp3',
            reencode: { enabled: true, videoCodec: 'copy', crf: 23, videoBitrate: '', preset: 'medium', audioCodec: 'libmp3lame', audioBitrate: '96k', extraArgs: '' },
          },
        },
      ],
      { start: true },
    );
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expectCompleted(done);
    expect(done.outputs.map((o) => o.name)).toEqual(['master [master].mp3']);
    expect(codecs(ffprobe(done.outputs[0].savedTo))).toEqual(['audio:mp3']);
    expect(requestsFor('/static/master/high/seg').length).toBe(0);
    expect(requestsFor('/static/master/low/seg').length).toBe(0);
    expect(progress.some((p) => (p.message || '').startsWith('audio aud-English'))).toBe(true);
  });

  it('probes formats, subtitles and playlists', async () => {
    h = mediaHarness();
    const req = { ...defaultRequest(), headers: [{ name: 'X-Probe', value: '1' }] };
    const probe = await engine.probeMedia(`${server.url}/static/master/master.m3u8`, req, false);
    expect(probe.error).toBe('');
    expect(probe.ok).toBe(true);
    expect(probe.title).toBe('master');
    expect(probe.duration).toBe(10);
    expect(probe.isPlaylist).toBe(false);
    expect(probe.isLive).toBe(false);
    expect(probe.extractor).toBe('Generic');
    // Best first.
    expect(probe.formats.map((f) => f.id)).toEqual(['900', '300', 'aud-English']);
    expect(probe.formats.map((f) => f.height)).toEqual([480, 180, 0]);
    expect(probe.formats[0]).toMatchObject({ ext: 'mp4', resolution: '640x480', vcodec: 'avc1.42c01e', acodec: 'none', tbr: 900, protocol: 'm3u8_native' });
    expect(probe.formats[2]).toMatchObject({ vcodec: 'none', resolution: 'audio only' });
    expect(probe.subtitles).toEqual(['en']);
    expect(probe.autoSubtitles).toEqual([]);
    expect(probe.commandLine).toContain(' -J --no-playlist ');
    expect(probe.commandLine).toContain('X-Probe:1');
    expect(requestsFor('/static/master/master.m3u8')[0].headers['x-probe']).toBe('1');

    const list = await engine.probeMedia(`${server.url}/static/feed.xml`, req, true);
    expect(list.error).toBe('');
    expect(list.isPlaylist).toBe(true);
    expect(list.title).toBe('Fixture feed');
    expect(list.commandLine).toContain('--flat-playlist');
    expect(list.entries).toEqual([
      { url: `${server.url}/static/vod/index.m3u8`, title: 'First clip', duration: 0, index: 1 },
      { url: `${server.url}/static/enc/index.m3u8`, title: 'Second clip', duration: 0, index: 2 },
    ]);
  });

  it('probes held tasks for title, duration, name and size', async () => {
    h = mediaHarness();
    const [single, list] = h.manager.addTasks(
      [
        { kind: 'media', url: `${server.url}/static/master/master.m3u8`, media: { quality: '360' } },
        { kind: 'media', url: `${server.url}/static/feed.xml`, media: { playlistMode: 'all' } },
      ],
      { start: false },
    );
    const a = await waitUntil(h.manager, single.id, (t) => !!t.probe && !t.probing);
    expect(a.status).toBe('held');
    expect(a.probe).toMatchObject({ ok: true, error: '', title: 'master', duration: 10, isLive: false, isPlaylist: false, entryCount: 0, fileName: 'master [master].mp4', resumable: true });
    // 300 kbit/s of video for 10 s plus the audio guess.
    expect(a.probe!.size).toBeGreaterThan(300_000);
    expect(a.probe!.size).toBeLessThan(1_000_000);
    expect(a.name).toBe('master');
    expect(a.progress.total).toBe(a.probe!.size);
    const b = await waitUntil(h.manager, list.id, (t) => !!t.probe && !t.probing);
    expect(b.probe).toMatchObject({ ok: true, isPlaylist: true, entryCount: 2, title: 'Fixture feed', size: -1 });
    // Probing downloads no media.
    expect(server.requests.filter((r) => r.url.endsWith('.ts')).length).toBe(0);
  });

  it('expands a playlist into one task per entry', async () => {
    h = mediaHarness();
    const [task] = h.manager.addTasks([{ kind: 'media', url: `${server.url}/static/feed.xml`, media: { playlistMode: 'all' } }], { start: true });
    const group = await waitUntil(h.manager, task.id, (t) => t.kind === 'group' && t.status === 'completed', 60_000);
    expect(group.name).toBe('Fixture feed');
    const kids = group.group!.childIds.map((id) => h.manager.get(id)!);
    expect(kids).toHaveLength(2);
    for (const k of kids) expectCompleted(k);
    expect(kids.map((k) => k.url)).toEqual([`${server.url}/static/vod/index.m3u8`, `${server.url}/static/enc/index.m3u8`]);
    const durations = kids.map((k) => Math.round(ffprobe(k.outputs[0].savedTo).duration));
    expect(durations).toEqual([12, 8]);
  });

  it('reports failures with a readable message', async () => {
    h = mediaHarness({ settings: { network: { retries: 1 } } });
    const [missing, broken, brokenParallel] = h.manager.addTasks(
      [
        { kind: 'media', url: `${server.url}/static/nothing/index.m3u8` },
        { kind: 'media', url: `${server.url}/static/broken/index.m3u8`, media: { concurrentFragments: 1 } },
        { kind: 'media', url: `${server.url}/static/broken/index.m3u8`, media: { concurrentFragments: 4 } },
      ],
      { start: true },
    );
    const a = await waitFor(h.manager, missing.id, ['completed', 'failed']);
    expect(a.status).toBe('failed');
    expect(a.error).toContain('HTTP Error 404: Not Found');
    expect(a.error).not.toContain('ERROR:');
    expect(a.error).not.toContain('caused by');

    // A stream with a missing segment fails instead of producing a file with a hole.
    const b = await waitFor(h.manager, broken.id, ['completed', 'failed']);
    expect(b.status).toBe('failed');
    expect(b.error).toContain('fragment 3 not found');
    expect(b.error).toContain('HTTP Error 404: Not Found');
    expect(b.outputs).toEqual([]);
    const c = await waitFor(h.manager, brokenParallel.id, ['completed', 'failed']);
    expect(c.status).toBe('failed');
    expect(c.error).toContain('HTTP Error 404: Not Found');
    expect(fs.readdirSync(h.downloadDir).filter((n) => !n.startsWith('.'))).toEqual([]);

    const probe = await engine.probeMedia(`${server.url}/static/nothing/index.m3u8`, a.request, false);
    expect(probe.ok).toBe(false);
    expect(probe.error).toContain('HTTP Error 404: Not Found');
    expect(probe.formats).toEqual([]);
    expect(probe.commandLine).toContain('-J');
  });

  it('fails clearly when yt-dlp is not installed and still previews the command', async () => {
    h = makeHarness({ engines: (s) => ({ ytdlp: (engine = new YtdlpEngine(s)) }), deps: (s) => ({ transcode: createTranscoder(s) }) });
    const [task] = h.manager.addTasks(
      [{ kind: 'media', url: 'https://example.com/watch?v=1', request: { cookies: 'a=1', proxy: 'direct' }, media: { quality: '720', container: 'mp4' }, file: { speedLimit: 500_000 } }],
      { start: true },
    );
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.status).toBe('failed');
    expect(done.error).toBe('yt-dlp is not installed. Open Tools → Binary Manager to install it.');
    const probe = await engine.probeMedia(task.url, task.request, false);
    expect(probe).toMatchObject({ ok: false, error: done.error });

    const preview = engine.previewCommand(done);
    expect(preview.startsWith('yt-dlp --ignore-config ')).toBe(true);
    expect(preview).toContain('-f "bv*[height<=720]+ba/b[height<=720]"');
    expect(preview).toContain('--merge-output-format mp4 --remux-video mp4');
    expect(preview).toContain('--limit-rate 500000');
    expect(preview).toContain('--proxy ""');
    expect(preview).toContain(`--cookies ${path.join(h.downloadDir, '.aio-incomplete', task.id, 'aio-cookies.txt')}`);
    expect(preview).toContain(`-P ${path.join(h.downloadDir, '.aio-incomplete', task.id)}`);
    expect(preview.endsWith(' -- https://example.com/watch?v=1')).toBe(true);
    expect(preview).not.toContain('--ffmpeg-location');
  });
});
