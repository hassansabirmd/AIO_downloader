import { describe, expect, it } from 'vitest';
import {
  cleanError,
  entryUrl,
  estimateSize,
  parseInfoJson,
  parseLine,
  parseLooseJson,
  pickError,
  retryReason,
  postprocessorLabel,
  ProgressTracker,
  toFormats,
  toMediaProbe,
  toProbeInfo,
  type YtdlpEvent,
} from '../../src/main/engines/ytdlp/progress';

type DownloadEvent = Extract<YtdlpEvent, { kind: 'download' }>;

/** Builds an AIODL line the way yt-dlp prints it (Python style JSON spacing). */
function dl(p: Record<string, unknown>, f: string | null = '0', extra: Record<string, unknown> = {}): string {
  return `AIODL ${JSON.stringify({ p, f, t: 'Title', v: 'avc1.42c01e', a: 'none', ...extra })}`;
}

function download(line: string): DownloadEvent {
  const ev = parseLine(line);
  if (ev.kind !== 'download') throw new Error(`not a download line: ${line}`);
  return ev;
}

describe('parseLine', () => {
  it('parses a download progress line captured from yt-dlp 2026.11.23', () => {
    const line =
      'AIODL {"p":{"status": "downloading", "downloaded_bytes": 1243396, "fragment_index": 1, "fragment_count": 5, "filename": "/w/master [master].f900.mp4", ' +
      '"tmpfilename": "/w/master [master].f900.mp4.part", "max_progress": null, "progress_idx": null, "elapsed": 0.6470756210001127, "total_bytes_estimate": 7522580.0, ' +
      '"speed": 862663.2690162965, "eta": 5.699123316860866, "_eta_str": "00:05", "_percent": 16.5, "_default_template": " 16.5% of ~   7.17MiB"},"f":"900","t":"master","v":"avc1.42c01e","a":"none"}';
    expect(parseLine(line)).toEqual({
      kind: 'download',
      formatId: '900',
      title: 'master',
      vcodec: 'avc1.42c01e',
      acodec: 'none',
      progress: {
        status: 'downloading',
        downloaded: 1243396,
        total: null,
        totalEstimate: 7522580,
        speed: 862663.2690162965,
        eta: 5.699123316860866,
        elapsed: 0.6470756210001127,
        fragmentIndex: 1,
        fragmentCount: 5,
        filename: '/w/master [master].f900.mp4',
      },
    });
  });

  it('parses a finished line and missing fields', () => {
    const ev = download('AIODL {"p":{"downloaded_bytes": 2409784, "total_bytes": 2409784, "filename": "a.mp4", "status": "finished", "speed": null},"f":null,"t":null,"v":null,"a":null}');
    expect(ev.progress.status).toBe('finished');
    expect(ev.progress.total).toBe(2409784);
    expect(ev.progress.speed).toBeNull();
    expect(ev.progress.fragmentCount).toBeNull();
    expect(ev.formatId).toBe('');
    expect(ev.title).toBe('');
  });

  it('tolerates NA placeholders and non-finite numbers', () => {
    const ev = download('AIODL {"p":{"status": "downloading", "downloaded_bytes": 10, "speed": NaN, "eta": Infinity, "total_bytes": -Infinity},"f":NA,"t":NA,"v":NA,"a":NA}');
    expect(ev.progress.downloaded).toBe(10);
    expect(ev.progress.speed).toBeNull();
    expect(ev.progress.eta).toBeNull();
    expect(ev.progress.total).toBeNull();
    expect(ev.formatId).toBe('');
    expect(parseLooseJson('{"a": [NaN, 1], "b": "NaN, stays"}')).toEqual({ a: [null, 1], b: 'NaN, stays' });
    expect(parseLooseJson('not json')).toBeUndefined();
  });

  it('decodes ASCII-escaped titles and paths', () => {
    const ev = download('AIODL {"p":{"status":"downloading","filename":"C:\\\\dl\\\\\\u00fcber.mp4"},"f":"22","t":"\\u00dcber \\ud83c\\udfac","v":"avc1","a":"mp4a"}');
    expect(ev.title).toBe('Über 🎬');
    expect(ev.progress.filename).toBe('C:\\dl\\über.mp4');
    expect(parseLine('AIOFILE "C:\\\\Users\\\\me\\\\\\u00fcber [id].mp4"')).toEqual({ kind: 'file', path: 'C:\\Users\\me\\über [id].mp4' });
  });

  it('parses post-processor, file and info lines', () => {
    expect(parseLine('AIOPP {"status": "started", "postprocessor": "Merger", "_default_template": "Merger started"}')).toEqual({ kind: 'postprocess', status: 'started', postprocessor: 'Merger' });
    expect(parseLine('AIOFILE "/w/master [master].mp4"\r')).toEqual({ kind: 'file', path: '/w/master [master].mp4' });
    const ev = parseLine(
      'AIOINFO {"id":"master","title":"master","duration":10,"live":null,"format":"900+aud-English","ext":"mp4","size":null,"tbr":900.0,"vcodec":"avc1.42c01e","acodec":null,' +
        '"streams":[{"format_id": "900", "tbr": 900.0, "vcodec": "avc1.42c01e", "acodec": "none"}, {"format_id": "aud-English", "vcodec": "none"}],"n":null,"count":null}',
    );
    expect(ev).toEqual({
      kind: 'info',
      info: {
        id: 'master',
        title: 'master',
        duration: 10,
        isLive: false,
        formatId: '900+aud-English',
        ext: 'mp4',
        streams: [
          { formatId: '900', size: 1_125_000, hasVideo: true, hasAudio: false },
          { formatId: 'aud-English', size: 0, hasVideo: false, hasAudio: true },
        ],
        playlistIndex: 0,
        playlistCount: 0,
      },
    });
  });

  it('describes a single-format download as one planned stream', () => {
    const ev = parseLine('AIOINFO {"id":"x","title":"Live","duration":null,"live":true,"format":"22","ext":"mp4","size":5000000,"tbr":null,"vcodec":"avc1","acodec":"mp4a","streams":null,"n":3,"count":12}');
    expect(ev.kind).toBe('info');
    if (ev.kind !== 'info') return;
    expect(ev.info.isLive).toBe(true);
    expect(ev.info.streams).toEqual([{ formatId: '22', size: 5_000_000, hasVideo: true, hasAudio: true }]);
    expect(ev.info.playlistIndex).toBe(3);
    expect(ev.info.playlistCount).toBe(12);
  });

  it('classifies everything else as log output', () => {
    expect(parseLine('ERROR: [generic] index: Unable to download webpage: HTTP Error 404: Not Found')).toMatchObject({ kind: 'log', level: 'error' });
    expect(parseLine('WARNING: [generic] Falling back on generic information extractor')).toMatchObject({ kind: 'log', level: 'warn' });
    expect(parseLine('[download] Destination: x.mp4')).toEqual({ kind: 'log', level: 'info', text: '[download] Destination: x.mp4' });
    // A damaged marker line must not throw.
    expect(parseLine('AIODL {"p":{"status": "downl')).toMatchObject({ kind: 'log', level: 'info' });
    expect(parseLine('AIOFILE NA')).toMatchObject({ kind: 'log' });
    expect(parseLine('')).toEqual({ kind: 'log', level: 'info', text: '' });
  });
});

describe('error messages', () => {
  it('cleans yt-dlp error lines', () => {
    expect(cleanError('ERROR: [generic] index: Unable to download webpage: HTTP Error 404: Not Found (caused by <HTTPError 404: Not Found>)')).toBe(
      '[generic] index: Unable to download webpage: HTTP Error 404: Not Found',
    );
    expect(cleanError('ERROR: [youtube] abc: Sign in to confirm your age; please report this issue on  https://github.com/yt-dlp/yt-dlp/issues?q= , filling out the appropriate issue template.')).toBe(
      '[youtube] abc: Sign in to confirm your age',
    );
    expect(cleanError('ERROR: Requested format is not available. Use --list-formats for a list of available formats')).toBe(
      'Requested format is not available. Use --list-formats for a list of available formats',
    );
  });

  it('picks the last meaningful error', () => {
    expect(pickError([])).toBe('');
    expect(pickError(['ERROR: first', 'ERROR: second'])).toBe('second');
    expect(pickError(['ERROR: real cause', 'ERROR: '])).toBe('real cause');
    expect(pickError(['ERROR: [download] Got error: HTTP Error 404: Not Found. Giving up after 2 retries', 'ERROR: fragment 3 not found, unable to continue'])).toBe(
      'fragment 3 not found, unable to continue: Got error: HTTP Error 404: Not Found. Giving up after 2 retries',
    );
    // With concurrent fragments yt-dlp 2026.11.23 ends on a Python I/O error that explains nothing.
    const retry = 'ERROR: [download] Got error: HTTP Error 404: Not Found. Giving up after 1 retries';
    expect(pickError([retry, retry, 'ERROR: write to closed file'])).toBe('[download] Got error: HTTP Error 404: Not Found. Giving up after 1 retries');
    expect(pickError(['ERROR: write to closed file'])).toBe('write to closed file');
  });

  it('adds the reason of the last failed attempt when the error only says where it stopped', () => {
    expect(retryReason('[download] Got error: HTTP Error 404: Not Found. Retrying fragment 4 (1/1)...')).toBe('HTTP Error 404: Not Found');
    expect(retryReason('[download] Got error: The read operation timed out. Retrying (2/10)...')).toBe('The read operation timed out');
    expect(retryReason('[download] Got error: <urlopen error [Errno 111] Connection refused>. Giving up after 3 retries')).toBe('<urlopen error [Errno 111] Connection refused>');
    expect(retryReason('[download]  45.1% of ~ 289.47KiB at 0.00B/s')).toBe('');
    expect(pickError(['ERROR: fragment 3 not found, unable to continue'], 'HTTP Error 404: Not Found')).toBe('fragment 3 not found, unable to continue: HTTP Error 404: Not Found');
    expect(pickError(['ERROR: fragment 3 not found, unable to continue'])).toBe('fragment 3 not found, unable to continue');
    expect(pickError(['ERROR: write to closed file'], 'HTTP Error 404: Not Found')).toBe('HTTP Error 404: Not Found');
    // The reason is not added to errors that already explain themselves.
    expect(pickError(['ERROR: Requested format is not available'], 'HTTP Error 404: Not Found')).toBe('Requested format is not available');
  });
});

describe('ProgressTracker', () => {
  it('reports a single fragmented download', () => {
    const t = new ProgressTracker();
    t.setInfo({ id: 'i', title: 'T', duration: 12, isLive: false, formatId: '0', ext: 'mp4', streams: [{ formatId: '0', size: 0, hasVideo: true, hasAudio: true }], playlistIndex: 0, playlistCount: 0 });
    const a = t.download(download(dl({ status: 'downloading', downloaded_bytes: 1024, total_bytes_estimate: 1_095_288, fragment_index: 0, fragment_count: 6, speed: 0, eta: null, filename: '/w/a.mp4' }, '0', { a: 'mp4a' })))!;
    expect(a.message).toBe('video 0 · fragment 1/6');
    expect(a.downloaded).toBe(1024);
    expect(a.total).toBe(1_095_288);
    expect(a.speed).toBe(0);
    expect(a.eta).toBe(-1);
    expect(a.fraction).toBeCloseTo(1024 / 1_095_288, 5);

    const b = t.download(download(dl({ status: 'downloading', downloaded_bytes: 600_000, total_bytes_estimate: 1_200_000, fragment_index: 3, fragment_count: 6, speed: 250_000, eta: 2.4, filename: '/w/a.mp4' })))!;
    expect(b.message).toBe('video 0 · fragment 4/6');
    expect(b.fraction).toBeCloseTo(0.5, 5);
    expect(b.speed).toBe(250_000);
    expect(b.eta).toBe(2.4);

    // A wild estimate must not move the bar backwards, finished fragments are the floor.
    const c = t.download(download(dl({ status: 'downloading', downloaded_bytes: 700_000, total_bytes_estimate: 9_000_000, fragment_index: 4, fragment_count: 6, speed: 250_000, eta: 30, filename: '/w/a.mp4' })))!;
    expect(c.fraction).toBeCloseTo(4 / 6, 5);
    expect(t.downloadsDone).toBe(false);

    const d = t.download(download(dl({ status: 'finished', downloaded_bytes: 1_164_848, total_bytes: 1_164_848, speed: 49_031_819, filename: '/w/a.mp4' })))!;
    expect(d).toMatchObject({ fraction: 1, downloaded: 1_164_848, total: 1_164_848, eta: 0, message: 'video 0' });
    expect(t.downloadsDone).toBe(true);
  });

  it('weights video and audio streams into one running fraction', () => {
    const t = new ProgressTracker();
    t.setInfo({
      id: 'i',
      title: 'T',
      duration: 10,
      isLive: false,
      formatId: '137+140',
      ext: 'mp4',
      streams: [
        { formatId: '137', size: 9_000_000, hasVideo: true, hasAudio: false },
        { formatId: '140', size: 1_000_000, hasVideo: false, hasAudio: true },
      ],
      playlistIndex: 0,
      playlistCount: 0,
    });
    const v1 = t.download(download(dl({ status: 'downloading', downloaded_bytes: 4_500_000, total_bytes: 9_000_000, speed: 1_000_000, eta: 4.5, filename: '/w/x.f137.mp4' }, '137')))!;
    expect(v1.message).toBe('video 137');
    expect(v1.fraction).toBeCloseTo(0.45, 5);
    expect(v1.total).toBe(10_000_000);
    expect(v1.downloaded).toBe(4_500_000);
    // The remaining audio stream counts towards the ETA.
    expect(v1.eta).toBeCloseTo(5.5, 5);

    const v2 = t.download(download(dl({ status: 'finished', downloaded_bytes: 9_000_000, total_bytes: 9_000_000, filename: '/w/x.f137.mp4' }, '137')))!;
    expect(v2.fraction).toBeCloseTo(0.9, 5);
    expect(t.downloadsDone).toBe(false);
    expect(t.postprocess({ kind: 'postprocess', status: 'started', postprocessor: 'SubtitlesConvertor' })).toEqual({ message: 'Converting subtitles…' });

    const a1 = t.download(download(dl({ status: 'downloading', downloaded_bytes: 500_000, total_bytes: 1_000_000, speed: 500_000, eta: 1, filename: '/w/x.f140.m4a' }, '140', { v: 'none', a: 'mp4a.40.2' })))!;
    expect(a1.message).toBe('audio 140');
    expect(a1.fraction).toBeCloseTo(0.95, 5);
    expect(a1.downloaded).toBe(9_500_000);

    const a2 = t.download(download(dl({ status: 'finished', downloaded_bytes: 1_000_000, total_bytes: 1_000_000, filename: '/w/x.f140.m4a' }, '140', { v: 'none' })))!;
    expect(a2.fraction).toBe(1);
    expect(a2.downloaded).toBe(10_000_000);
    expect(t.downloadsDone).toBe(true);
    expect(t.postprocess({ kind: 'postprocess', status: 'started', postprocessor: 'Merger' })).toEqual({ speed: 0, eta: -1, fraction: -1, message: 'Merging…' });
    expect(t.postprocess({ kind: 'postprocess', status: 'finished', postprocessor: 'Merger' })).toBeNull();
  });

  it('assumes a small audio stream when sizes are unknown', () => {
    const t = new ProgressTracker();
    t.setInfo({
      id: 'i',
      title: 'T',
      duration: 0,
      isLive: false,
      formatId: '900+aud',
      ext: 'mp4',
      streams: [
        { formatId: '900', size: 0, hasVideo: true, hasAudio: false },
        { formatId: 'aud', size: 0, hasVideo: false, hasAudio: true },
      ],
      playlistIndex: 0,
      playlistCount: 0,
    });
    const v = t.download(download(dl({ status: 'downloading', downloaded_bytes: 1_000_000, total_bytes_estimate: 2_000_000, fragment_index: 2, fragment_count: 4, filename: 'x.f900.mp4' }, '900')))!;
    expect(v.fraction).toBeCloseTo((8 * 0.5) / 9, 5);
    expect(v.total).toBe(-1);
    expect(v.message).toBe('video 900 · fragment 3/4');
    const done = t.download(download(dl({ status: 'finished', downloaded_bytes: 2_000_000, total_bytes: 2_000_000, filename: 'x.f900.mp4' }, '900')))!;
    expect(done.fraction).toBeCloseTo(8 / 9, 5);
    // Once the audio stream reports a size the weights become real byte counts; the bar never goes back.
    const a = t.download(download(dl({ status: 'downloading', downloaded_bytes: 1024, total_bytes_estimate: 100_000, fragment_index: 0, fragment_count: 6, filename: 'x.faud.mp4' }, 'aud', { v: 'none' })))!;
    expect(a.fraction).toBeGreaterThanOrEqual(done.fraction!);
    expect(a.total).toBe(2_100_000);
    expect(a.message).toBe('audio aud · fragment 1/6');
  });

  it('keeps subtitle downloads out of the fraction', () => {
    const t = new ProgressTracker();
    const s = t.download(download(dl({ status: 'downloading', downloaded_bytes: 108, total_bytes_estimate: 108, fragment_index: 0, fragment_count: 1, filename: '/w/master [master].en.vtt' }, null)))!;
    expect(s).toEqual({ message: 'Subtitles · master [master].en.vtt' });
    expect(t.downloadsDone).toBe(false);
  });

  it('handles downloads without any size information', () => {
    const t = new ProgressTracker();
    const p = t.download(download(dl({ status: 'downloading', downloaded_bytes: 5000, speed: 100, filename: 'live.mp4' }, '94')))!;
    expect(p.fraction).toBe(-1);
    expect(p.total).toBe(-1);
    expect(p.downloaded).toBe(5000);
    expect(p.eta).toBe(-1);
    // Without the AIOINFO line the post-processor still switches to "indeterminate" after the last byte.
    t.download(download(dl({ status: 'finished', downloaded_bytes: 9000, total_bytes: 9000, filename: 'live.mp4' }, '94')));
    expect(t.postprocess({ kind: 'postprocess', status: 'started', postprocessor: 'FixupM3u8' })).toMatchObject({ fraction: -1, message: 'Fixing container…' });
  });

  it('treats a merged ffmpeg download as one stream', () => {
    const t = new ProgressTracker();
    t.setInfo({
      id: 'i',
      title: 'T',
      duration: 10,
      isLive: false,
      formatId: '900+aud',
      ext: 'mp4',
      streams: [
        { formatId: '900', size: 0, hasVideo: true, hasAudio: false },
        { formatId: 'aud', size: 0, hasVideo: false, hasAudio: true },
      ],
      playlistIndex: 0,
      playlistCount: 0,
    });
    const p = t.download(download(dl({ status: 'finished', downloaded_bytes: 2_413_899, total_bytes: 2_413_899, filename: 'x.mp4' }, '900+aud')))!;
    expect(p.fraction).toBe(1);
    expect(p.total).toBe(2_413_899);
    expect(t.downloadsDone).toBe(true);
  });

  it('accumulates bytes over several videos of one run', () => {
    const t = new ProgressTracker();
    const info = { id: '1', title: 'one', duration: 0, isLive: false, formatId: '0', ext: 'mp4', streams: [{ formatId: '0', size: 0, hasVideo: true, hasAudio: true }], playlistIndex: 1, playlistCount: 2 };
    t.setInfo(info);
    t.download(download(dl({ status: 'finished', downloaded_bytes: 1000, total_bytes: 1000, filename: 'one.mp4' })));
    t.setInfo({ ...info, id: '2', title: 'two', playlistIndex: 2 });
    const p = t.download(download(dl({ status: 'downloading', downloaded_bytes: 250, total_bytes: 500, filename: 'two.mp4' })))!;
    expect(p.downloaded).toBe(1250);
    expect(p.total).toBe(1500);
    expect(p.fraction).toBeCloseTo(0.5, 5);
  });

  it('ignores other statuses and labels unknown post-processors', () => {
    const t = new ProgressTracker();
    expect(t.download(download(dl({ status: 'error', filename: 'x.mp4' })))).toBeNull();
    expect(postprocessorLabel('Merger')).toBe('Merging…');
    expect(postprocessorLabel('ExtractAudio')).toBe('Extracting audio…');
    expect(postprocessorLabel('MyCustomPP')).toBe('MyCustomPP…');
    expect(postprocessorLabel('')).toBe('Post-processing…');
  });
});

describe('info JSON', () => {
  const video = {
    id: 'master',
    title: 'master',
    duration: 10,
    webpage_url: 'http://h/static/master/master.m3u8',
    extractor: 'generic',
    extractor_key: 'Generic',
    ext: 'mp4',
    is_live: null,
    formats: [
      { format_id: 'sb0', ext: 'mhtml', vcodec: 'none', acodec: 'none', format_note: 'storyboard', protocol: 'mhtml' },
      { format_id: 'aud-English', ext: 'mp4', resolution: 'audio only', vcodec: 'none', acodec: null, format_note: 'English', protocol: 'm3u8_native' },
      { format_id: '300', ext: 'mp4', resolution: '320x180', width: 320, height: 180, vcodec: 'avc1.42c00d', acodec: 'none', tbr: 300, protocol: 'm3u8_native' },
      { format_id: '900', ext: 'mp4', width: 640, height: 360, fps: 25, vcodec: 'avc1.42c01e', acodec: 'none', tbr: 900, filesize: 2_400_000, protocol: 'm3u8_native' },
    ],
    subtitles: { en: [{ ext: 'vtt' }], live_chat: [{ ext: 'json' }] },
    automatic_captions: { de: [], fr: [] },
    requested_formats: [
      { format_id: '900', tbr: 900, vcodec: 'avc1.42c01e', acodec: 'none', filesize: 2_400_000 },
      { format_id: 'aud-English', vcodec: 'none' },
    ],
    requested_downloads: [{ filename: '/somewhere/master [master].mp4' }],
  };

  it('finds the JSON document in the output', () => {
    expect(parseInfoJson('null\n')).toBeNull();
    expect(parseInfoJson('')).toBeNull();
    expect(parseInfoJson('some printed line\n{"id": "x", "duration": NaN}\n')).toEqual({ id: 'x', duration: null });
  });

  it('lists formats best first without storyboards', () => {
    const formats = toFormats(video);
    expect(formats.map((f) => f.id)).toEqual(['900', '300', 'aud-English']);
    expect(formats[0]).toEqual({ id: '900', ext: 'mp4', resolution: '640x360', height: 360, fps: 25, vcodec: 'avc1.42c01e', acodec: 'none', tbr: 900, size: 2_400_000, note: '', protocol: 'm3u8_native' });
    // No file size: estimated from bitrate and duration.
    expect(formats[1].size).toBe(300 * 10 * 125);
    expect(formats[2]).toMatchObject({ resolution: 'audio only', height: 0, size: -1, note: 'English', acodec: '' });
  });

  it('maps a video to a MediaProbe', () => {
    const probe = toMediaProbe(video, 'yt-dlp -J url');
    expect(probe).toMatchObject({
      ok: true,
      error: '',
      title: 'master',
      duration: 10,
      isLive: false,
      isPlaylist: false,
      entries: [],
      subtitles: ['en'],
      autoSubtitles: ['de', 'fr'],
      extractor: 'Generic',
      commandLine: 'yt-dlp -J url',
    });
    expect(probe.formats).toHaveLength(3);
    expect((probe.raw as Record<string, unknown>).formats).toBeUndefined();
    expect((probe.raw as Record<string, unknown>).id).toBe('master');
  });

  it('maps a flat playlist to entries with 1-based indexes', () => {
    const probe = toMediaProbe(
      {
        _type: 'playlist',
        id: 'list',
        title: 'Fixture feed',
        extractor_key: 'Generic',
        entries: [
          { _type: 'url_transparent', url: 'http://h/a.m3u8', title: 'First clip', duration: 12 },
          null,
          { _type: 'url', url: 'dQw4w9WgXcQ', ie_key: 'Youtube', id: 'dQw4w9WgXcQ', title: 'By id', duration: 30.5 },
          { _type: 'url', url: '', title: 'unusable' },
          { _type: 'url', url: 'http://h/c.m3u8' },
        ],
      },
      'cmd',
    );
    expect(probe.isPlaylist).toBe(true);
    expect(probe.title).toBe('Fixture feed');
    expect(probe.duration).toBe(42.5);
    expect(probe.formats).toEqual([]);
    expect(probe.entries).toEqual([
      { url: 'http://h/a.m3u8', title: 'First clip', duration: 12, index: 1 },
      { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'By id', duration: 30.5, index: 3 },
      { url: 'http://h/c.m3u8', title: 'http://h/c.m3u8', duration: 0, index: 5 },
    ]);
  });

  it('prefers the page URL of fully extracted entries', () => {
    expect(entryUrl({ webpage_url: 'https://site/watch/1', url: 'https://cdn/video.mp4', formats: [] })).toBe('https://site/watch/1');
    expect(entryUrl({ url: 'https://cdn/video.mp4', original_url: 'https://site/watch/2', formats: [] })).toBe('https://site/watch/2');
    expect(entryUrl({ url: 'https://cdn/video.mp4', formats: [] })).toBe('');
    const probe = toMediaProbe({ _type: 'playlist', title: 'Full', entries: [{ ...video, webpage_url: 'https://site/watch/1' }] }, 'cmd');
    expect(probe.entries[0].url).toBe('https://site/watch/1');
    // Formats of the first entry stand in for the playlist.
    expect(probe.formats.map((f) => f.id)).toEqual(['900', '300', 'aud-English']);
    expect(probe.subtitles).toEqual(['en']);
  });

  it('estimates the size of the selected formats', () => {
    // 2.4 MB of video plus an audio stream of unknown bitrate assumed at 128 kbit/s.
    expect(estimateSize(video)).toBe(2_400_000 + 128 * 10 * 125);
    expect(estimateSize({ duration: 100, filesize_approx: 5_000_000 })).toBe(5_000_000);
    expect(estimateSize({ duration: 100, tbr: 800 })).toBe(800 * 100 * 125);
    expect(estimateSize({ duration: 100 })).toBe(-1);
    expect(estimateSize({ duration: 0, requested_formats: [{ format_id: 'v', vcodec: 'avc1' }, { format_id: 'a', vcodec: 'none' }] })).toBe(-1);
  });

  it('maps a video to a ProbeInfo', () => {
    const info = toProbeInfo(video, 'http://h/original');
    expect(info).toMatchObject({
      ok: true,
      error: '',
      finalUrl: 'http://h/static/master/master.m3u8',
      size: 2_400_000 + 160_000,
      resumable: true,
      fileName: 'master [master].mp4',
      title: 'master',
      duration: 10,
      isLive: false,
      isPlaylist: false,
      entryCount: 0,
    });
    expect(info.at).toBeGreaterThan(0);
  });

  it('maps live streams and playlists to a ProbeInfo', () => {
    const live = toProbeInfo({ id: 'l', title: 'Live: now', ext: 'mp4', live_status: 'is_live', tbr: 500, duration: 60 }, 'http://h/live');
    expect(live).toMatchObject({ ok: true, isLive: true, resumable: false, size: -1, fileName: 'Live_ now.mp4', finalUrl: 'http://h/live' });
    const list = toProbeInfo({ _type: 'playlist', title: 'List', playlist_count: 7, entries: [{ url: 'a' }, { url: 'b' }] }, 'http://h/list');
    expect(list).toMatchObject({ ok: true, isPlaylist: true, entryCount: 7, size: -1, title: 'List', fileName: '' });
    expect(toProbeInfo({ _type: 'playlist', title: 'List', entries: [{ url: 'a' }, { url: 'b' }] }, 'u').entryCount).toBe(2);
  });
});
