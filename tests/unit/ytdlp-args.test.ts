import { describe, expect, it } from 'vitest';
import { defaultMediaOptions, defaultRequest } from '../../src/shared/defaults';
import type { MediaOptions, RequestOptions } from '../../src/shared/types';
import { quoteArgs, splitArgs } from '../../src/shared/util';
import {
  buildDownloadArgs,
  buildProbeArgs,
  containerArgs,
  DEFAULT_OUTPUT_TEMPLATE,
  DOWNLOAD_TEMPLATE,
  downloaderArgs,
  effectiveRateLimit,
  FILE_TEMPLATE,
  formatArgs,
  formatSelector,
  formatSort,
  INFO_TEMPLATE,
  netscapeCookieLines,
  networkArgs,
  outputTemplate,
  POSTPROCESS_TEMPLATE,
  requestCookies,
  requestHeaders,
  subtitleArgs,
  type DownloadArgOptions,
  type ToolPaths,
} from '../../src/main/engines/ytdlp/args';

const noTools: ToolPaths = { ffmpeg: '', deno: '', aria2c: '' };

function media(patch: Partial<MediaOptions> = {}): MediaOptions {
  return { ...defaultMediaOptions(), ...patch };
}

function request(patch: Partial<RequestOptions> = {}): RequestOptions {
  return { ...defaultRequest(), ...patch };
}

function options(patch: Partial<DownloadArgOptions> = {}): DownloadArgOptions {
  return {
    url: 'https://example.com/watch?v=1',
    request: request(),
    media: media(),
    profileUserAgent: '',
    proxy: undefined,
    insecureTls: false,
    cookieFile: '',
    cookiesFromBrowser: '',
    tools: noTools,
    workDir: '/tmp/work/t1',
    fileName: '',
    limitRate: 0,
    retries: 8,
    globalExtraArgs: '',
    ...patch,
  };
}

/** Value following a flag, or undefined when the flag is absent. */
function valueOf(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
}

function valuesOf(args: string[], flag: string): string[] {
  const out: string[] = [];
  args.forEach((a, i) => {
    if (a === flag) out.push(args[i + 1]);
  });
  return out;
}

describe('format selection', () => {
  it('maps the quality presets to -f expressions', () => {
    expect(formatSelector(media({ quality: 'best' }))).toBe('bv*+ba/b');
    expect(formatSelector(media({ quality: '1080' }))).toBe('bv*[height<=1080]+ba/b[height<=1080]');
    expect(formatSelector(media({ quality: '360' }))).toBe('bv*[height<=360]+ba/b[height<=360]');
    expect(formatSelector(media({ quality: 'audio' }))).toBe('ba/b');
    expect(formatSelector(media({ quality: 'custom', formatString: ' 137+140 ' }))).toBe('137+140');
  });

  it('falls back to best for an empty custom expression', () => {
    expect(formatSelector(media({ quality: 'custom', formatString: '  ' }))).toBe('bv*+ba/b');
  });

  it('skips the video stream when the container is audio only', () => {
    expect(formatSelector(media({ quality: '1080', container: 'mp3' }))).toBe('ba/b');
    expect(formatSelector(media({ quality: 'custom', formatString: '22', container: 'mp3' }))).toBe('22');
  });

  it('builds the format sort from codec preferences', () => {
    expect(formatSort(media())).toBe('');
    expect(formatSort(media({ preferVideoCodec: 'h264' }))).toBe('vcodec:h264');
    expect(formatSort(media({ preferVideoCodec: 'av1', preferAudioCodec: 'opus' }))).toBe('vcodec:av01,acodec:opus');
    expect(formatSort(media({ preferVideoCodec: 'h265', preferAudioCodec: 'aac' }))).toBe('vcodec:h265,acodec:aac');
    expect(formatSort(media({ preferAudioCodec: 'flac', preferVideoCodec: 'vp9' }))).toBe('vcodec:vp9,acodec:flac');
    expect(formatArgs(media({ quality: '720', preferAudioCodec: 'mp3' }))).toEqual(['-f', 'bv*[height<=720]+ba/b[height<=720]', '-S', 'acodec:mp3']);
    expect(formatArgs(media())).toEqual(['-f', 'bv*+ba/b']);
  });
});

describe('container and subtitles', () => {
  it('remuxes into video containers and extracts audio containers', () => {
    expect(containerArgs(media({ container: 'auto' }))).toEqual([]);
    for (const c of ['mp4', 'mkv', 'webm', 'mov'] as const) {
      expect(containerArgs(media({ container: c }))).toEqual(['--merge-output-format', c, '--remux-video', c]);
    }
    for (const c of ['mp3', 'm4a', 'opus', 'flac', 'wav'] as const) {
      expect(containerArgs(media({ container: c }))).toEqual(['-x', '--audio-format', c]);
    }
  });

  it('leaves the container to the transcoder when re-encoding', () => {
    const m = media({ container: 'webm' });
    m.reencode.enabled = true;
    expect(containerArgs(m)).toEqual([]);
    m.container = 'mp3';
    expect(containerArgs(m)).toEqual([]);
  });

  it('builds subtitle flags', () => {
    expect(subtitleArgs(media())).toEqual([]);
    const m = media();
    m.subtitles = { enabled: true, langs: ' en.*,de ', auto: false, embed: false, convert: '' };
    expect(subtitleArgs(m)).toEqual(['--write-subs', '--sub-langs', 'en.*,de']);
    m.subtitles = { enabled: true, langs: '', auto: true, embed: true, convert: 'srt' };
    expect(subtitleArgs(m)).toEqual(['--write-subs', '--write-auto-subs', '--convert-subs', 'srt', '--embed-subs', '--compat-options', 'no-keep-subs']);
    // Options of a disabled subtitle section are ignored.
    m.subtitles.enabled = false;
    expect(subtitleArgs(m)).toEqual([]);
  });
});

describe('request headers and cookies', () => {
  it('passes every enabled header once, including user agent and referer', () => {
    const r = request({
      userAgent: 'UA/1',
      referer: 'https://ref.example/page',
      headers: [
        { name: 'X-Token', value: 'abc' },
        { name: 'X-Off', value: 'no', enabled: false },
        { name: ' Authorization ', value: 'Bearer a:b' },
        { name: '', value: 'ignored' },
      ],
    });
    expect(requestHeaders(r)).toEqual([
      ['User-Agent', 'UA/1'],
      ['Referer', 'https://ref.example/page'],
      ['X-Token', 'abc'],
      ['Authorization', 'Bearer a:b'],
    ]);
    const args = networkArgs({ request: r, profileUserAgent: '', proxy: undefined, insecureTls: false, cookieFile: '', cookiesFromBrowser: '', tools: noTools });
    expect(valuesOf(args, '--add-headers')).toEqual(['User-Agent:UA/1', 'Referer:https://ref.example/page', 'X-Token:abc', 'Authorization:Bearer a:b']);
  });

  it('lets the header list override the dedicated fields and falls back to the profile user agent', () => {
    const r = request({ userAgent: 'Field/1', headers: [{ name: 'user-agent', value: 'List/2' }] });
    expect(requestHeaders(r, 'Profile/3')).toEqual([['user-agent', 'List/2']]);
    expect(requestHeaders(request(), 'Profile/3')).toEqual([['User-Agent', 'Profile/3']]);
    expect(requestHeaders(request({ userAgent: 'Field/1' }), 'Profile/3')).toEqual([['User-Agent', 'Field/1']]);
    // No user agent is forced when none was chosen: yt-dlp picks what suits the site.
    expect(requestHeaders(request())).toEqual([]);
  });

  it('never sends cookies or transport level headers through --add-headers', () => {
    const r = request({
      headers: [
        { name: 'Cookie', value: 'a=1' },
        { name: 'Range', value: 'bytes=0-' },
        { name: 'Host', value: 'example.com' },
        { name: 'Accept-Encoding', value: 'br' },
        { name: 'Content-Length', value: '0' },
        { name: ':authority', value: 'example.com' },
        { name: 'X-Multi', value: 'line1\r\nInjected: yes' },
      ],
    });
    expect(requestHeaders(r)).toEqual([['X-Multi', 'line1 Injected: yes']]);
  });

  it('merges the cookie field with a Cookie header', () => {
    expect(requestCookies(request())).toBe('');
    expect(requestCookies(request({ cookies: 'a=1; b=2' }))).toBe('a=1; b=2');
    const r = request({ cookies: 'b=field; c=3', headers: [{ name: 'cookie', value: 'a=1; b=header' }, { name: 'Cookie', value: 'z=9', enabled: false }] });
    expect(requestCookies(r)).toBe('a=1; b=field; c=3');
  });

  it('writes Netscape cookie lines scoped to the host of the URL', () => {
    expect(netscapeCookieLines('sid=42; theme=dark=1; ; broken', 'https://www.example.com:8443/watch?v=1')).toEqual([
      '.www.example.com\tTRUE\t/\tFALSE\t0\tsid\t42',
      '.www.example.com\tTRUE\t/\tFALSE\t0\ttheme\tdark=1',
    ]);
    // IP addresses cannot have sub domains.
    expect(netscapeCookieLines('a=1', 'http://127.0.0.1:8080/x.m3u8')).toEqual(['127.0.0.1\tFALSE\t/\tFALSE\t0\ta\t1']);
    // Python's cookie jar matches dotless hosts as "<host>.local".
    expect(netscapeCookieLines('a=1', 'http://localhost:3000/')).toEqual(['localhost.local\tFALSE\t/\tFALSE\t0\ta\t1']);
    expect(netscapeCookieLines('a=1', 'not a url')).toEqual([]);
    expect(netscapeCookieLines('', 'https://example.com/')).toEqual([]);
    expect(netscapeCookieLines('a=x\ty', 'https://example.com/')[0].split('\t')).toHaveLength(7);
  });

  it('adds proxy, TLS, cookie and tool flags', () => {
    const base = { request: request(), profileUserAgent: '', insecureTls: false, cookieFile: '', cookiesFromBrowser: '', tools: noTools };
    expect(networkArgs({ ...base, proxy: undefined })).toEqual([]);
    expect(networkArgs({ ...base, proxy: 'socks5://127.0.0.1:1080' })).toEqual(['--proxy', 'socks5://127.0.0.1:1080']);
    // "direct" has to override proxy environment variables.
    expect(networkArgs({ ...base, proxy: '' })).toEqual(['--proxy', '']);
    expect(networkArgs({ ...base, proxy: undefined, insecureTls: true })).toEqual(['--no-check-certificates']);
    expect(networkArgs({ ...base, proxy: undefined, cookieFile: '/w/aio-cookies.txt', cookiesFromBrowser: ' firefox ' })).toEqual([
      '--cookies',
      '/w/aio-cookies.txt',
      '--cookies-from-browser',
      'firefox',
    ]);
    expect(networkArgs({ ...base, proxy: undefined, tools: { ffmpeg: '/bin/ffmpeg', deno: '/bin/deno', aria2c: '/bin/aria2c' } })).toEqual([
      '--js-runtimes',
      'deno:/bin/deno',
      '--ffmpeg-location',
      '/bin/ffmpeg',
    ]);
  });
});

describe('output template and downloader', () => {
  it('uses the configured template or the user chosen name', () => {
    expect(outputTemplate(media())).toBe(DEFAULT_OUTPUT_TEMPLATE);
    expect(outputTemplate(media({ outputTemplate: '  ' }))).toBe(DEFAULT_OUTPUT_TEMPLATE);
    expect(outputTemplate(media({ outputTemplate: '%(uploader)s/%(title)s.%(ext)s' }))).toBe('%(uploader)s/%(title)s.%(ext)s');
    expect(outputTemplate(media(), 'My clip.mp4')).toBe('My clip.%(ext)s');
    expect(outputTemplate(media(), 'Episode 1.5')).toBe('Episode 1.5.%(ext)s');
    // Percent signs would be read as template fields, path separators as folders.
    expect(outputTemplate(media(), '100% a/b')).toBe('100%% a_b.%(ext)s');
  });

  it('selects the external downloader', () => {
    const tools = { ffmpeg: '', deno: '', aria2c: '/opt/aria2c' };
    expect(downloaderArgs(media(), tools)).toEqual([]);
    expect(downloaderArgs(media({ downloader: 'ffmpeg' }), tools)).toEqual(['--downloader', 'ffmpeg']);
    expect(downloaderArgs(media({ downloader: 'aria2c' }), tools)).toEqual(['--downloader', '/opt/aria2c']);
    expect(downloaderArgs(media({ downloader: 'aria2c' }), noTools)).toEqual([]);
  });

  it('picks the tightest speed limit', () => {
    expect(effectiveRateLimit(0, 0, 0)).toBe(0);
    expect(effectiveRateLimit(0, 500_000)).toBe(500_000);
    expect(effectiveRateLimit(200_000, 500_000, 0)).toBe(200_000);
    expect(effectiveRateLimit(NaN, -5, 300)).toBe(300);
  });
});

describe('buildDownloadArgs', () => {
  it('produces the base command line', () => {
    const args = buildDownloadArgs(options());
    expect(args.slice(0, 11)).toEqual(['--ignore-config', '--no-playlist', '--newline', '--progress', '--progress-delta', '0.5', '--no-simulate', '--color', 'never', '--encoding', 'utf-8']);
    expect(valuesOf(args, '--progress-template')).toEqual([DOWNLOAD_TEMPLATE, POSTPROCESS_TEMPLATE]);
    expect(valuesOf(args, '--print')).toEqual([INFO_TEMPLATE, FILE_TEMPLATE]);
    expect(valueOf(args, '-f')).toBe('bv*+ba/b');
    expect(valueOf(args, '-P')).toBe('/tmp/work/t1');
    expect(valueOf(args, '-o')).toBe(DEFAULT_OUTPUT_TEMPLATE);
    expect(valueOf(args, '--retries')).toBe('8');
    expect(valueOf(args, '--fragment-retries')).toBe('8');
    expect(valueOf(args, '--concurrent-fragments')).toBe('4');
    expect(args).toContain('--abort-on-unavailable-fragments');
    // The URL is last and protected against being read as an option.
    expect(args.slice(-2)).toEqual(['--', 'https://example.com/watch?v=1']);
    for (const absent of ['--proxy', '--limit-rate', '--cookies', '--no-check-certificates', '--live-from-start', '--embed-metadata', '--embed-thumbnail', '--downloader', '--ffmpeg-location', '--js-runtimes', '-S', '--write-subs', '-x']) {
      expect(args).not.toContain(absent);
    }
  });

  it('uses the templates the parsers expect', () => {
    expect(DOWNLOAD_TEMPLATE.startsWith('download:AIODL {"p":%(progress)j')).toBe(true);
    expect(POSTPROCESS_TEMPLATE).toBe('postprocess:AIOPP %(progress)j');
    expect(FILE_TEMPLATE).toBe('after_move:AIOFILE %(filepath)j');
    expect(INFO_TEMPLATE.startsWith('AIOINFO {')).toBe(true);
  });

  it('applies every option', () => {
    const m = media({
      quality: '720',
      preferVideoCodec: 'h264',
      container: 'mkv',
      downloader: 'aria2c',
      concurrentFragments: 1,
      liveFromStart: true,
      embedMetadata: true,
      embedThumbnail: true,
      outputTemplate: '%(id)s.%(ext)s',
      extraArgs: '--no-mtime',
    });
    m.subtitles = { enabled: true, langs: 'en', auto: false, embed: false, convert: 'vtt' };
    const args = buildDownloadArgs(
      options({
        media: m,
        request: request({ referer: 'https://r.example/', headers: [{ name: 'X-A', value: '1' }] }),
        profileUserAgent: 'Profile/1',
        proxy: 'http://127.0.0.1:8888',
        insecureTls: true,
        cookieFile: '/tmp/work/t1/aio-cookies.txt',
        cookiesFromBrowser: 'chrome',
        tools: { ffmpeg: '/bin/ffmpeg', deno: '/bin/deno', aria2c: '/bin/aria2c' },
        limitRate: 250_000.4,
        retries: 3,
        globalExtraArgs: '--sleep-requests 1',
      }),
    );
    expect(valueOf(args, '--proxy')).toBe('http://127.0.0.1:8888');
    expect(args).toContain('--no-check-certificates');
    expect(valuesOf(args, '--add-headers')).toEqual(['User-Agent:Profile/1', 'Referer:https://r.example/', 'X-A:1']);
    expect(valueOf(args, '--cookies')).toBe('/tmp/work/t1/aio-cookies.txt');
    expect(valueOf(args, '--cookies-from-browser')).toBe('chrome');
    expect(valueOf(args, '--js-runtimes')).toBe('deno:/bin/deno');
    expect(valueOf(args, '--ffmpeg-location')).toBe('/bin/ffmpeg');
    expect(valueOf(args, '--limit-rate')).toBe('250000');
    expect(valueOf(args, '--retries')).toBe('3');
    expect(valueOf(args, '--fragment-retries')).toBe('3');
    expect(args).not.toContain('--concurrent-fragments');
    expect(args).toContain('--live-from-start');
    expect(args).not.toContain('--abort-on-unavailable-fragments');
    expect(valueOf(args, '--downloader')).toBe('/bin/aria2c');
    expect(valueOf(args, '-f')).toBe('bv*[height<=720]+ba/b[height<=720]');
    expect(valueOf(args, '-S')).toBe('vcodec:h264');
    expect(valueOf(args, '--merge-output-format')).toBe('mkv');
    expect(valueOf(args, '--remux-video')).toBe('mkv');
    expect(valueOf(args, '--sub-langs')).toBe('en');
    expect(valueOf(args, '--convert-subs')).toBe('vtt');
    expect(args).toContain('--embed-metadata');
    expect(args).toContain('--embed-thumbnail');
    expect(valueOf(args, '-o')).toBe('%(id)s.%(ext)s');
    // Global extra arguments, then the task's, then the URL: the user has the last word.
    expect(args.slice(-5)).toEqual(['--sleep-requests', '1', '--no-mtime', '--', 'https://example.com/watch?v=1']);
    expect(args.indexOf('--sleep-requests')).toBeGreaterThan(args.indexOf('-o'));
  });

  it('survives quoting for display', () => {
    const args = buildDownloadArgs(options({ request: request({ headers: [{ name: 'X-Q', value: 'say "hi" \\o/' }] }), workDir: 'C:\\Temp Files\\t1' }));
    expect(splitArgs(quoteArgs(args))).toEqual(args);
  });
});

describe('buildProbeArgs', () => {
  const base = { request: request(), profileUserAgent: '', proxy: undefined, insecureTls: false, cookieFile: '', cookiesFromBrowser: '', tools: noTools, globalExtraArgs: '' };

  it('dumps one JSON document for a single video', () => {
    const args = buildProbeArgs({ ...base, url: 'https://example.com/v', flat: false });
    expect(args).toEqual(['--ignore-config', '--color', 'never', '--encoding', 'utf-8', '-J', '--no-playlist', '--', 'https://example.com/v']);
  });

  it('lists playlists flat and keeps network options', () => {
    const args = buildProbeArgs({
      ...base,
      url: 'https://example.com/list',
      flat: true,
      request: request({ headers: [{ name: 'X-A', value: '1' }] }),
      cookieFile: '/tmp/c.txt',
      proxy: '',
      globalExtraArgs: '--extractor-args "youtube:player_client=web"',
    });
    expect(args).toContain('--flat-playlist');
    expect(args).not.toContain('--no-playlist');
    expect(valueOf(args, '--add-headers')).toBe('X-A:1');
    expect(valueOf(args, '--cookies')).toBe('/tmp/c.txt');
    expect(valueOf(args, '--proxy')).toBe('');
    expect(valueOf(args, '--extractor-args')).toBe('youtube:player_client=web');
    expect(args).not.toContain('-f');
  });

  it('applies the format selection of a task', () => {
    const args = buildProbeArgs({ ...base, url: 'https://example.com/v', flat: false, media: media({ quality: '480', extraArgs: '--no-warnings' }), fileName: 'Clip.mkv' });
    expect(valueOf(args, '-f')).toBe('bv*[height<=480]+ba/b[height<=480]');
    expect(valueOf(args, '-o')).toBe('Clip.%(ext)s');
    expect(args.slice(-3)).toEqual(['--no-warnings', '--', 'https://example.com/v']);
  });
});
