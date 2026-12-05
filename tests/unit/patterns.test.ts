import { describe, expect, it } from 'vitest';
import { generateParts, groupParts, matchPart, outputNameFor, PART_PATTERNS } from '@shared/patterns';

const BASE = 'https://example.com/files';

describe('PART_PATTERNS', () => {
  it('offers every common scheme with an example that matches its own pattern', () => {
    expect(PART_PATTERNS.map((p) => p.id)).toEqual(['num3', 'ext-num', 'part-n', 'rar-part', 'r-ext', 'zip-z', 'alpha', 'dash-num']);
    for (const p of PART_PATTERNS) {
      expect(p.label).toBeTruthy();
      expect(p.description).toBeTruthy();
      expect(matchPart(p.example, p.id), p.id).not.toBeNull();
      // Auto-detection finds the same pattern from the example alone.
      expect(matchPart(p.example)?.patternId, p.id).toBe(p.id);
    }
    expect(PART_PATTERNS.filter((p) => p.joinMode === 'extract').map((p) => p.id)).toEqual(['rar-part', 'r-ext', 'zip-z']);
  });
});

describe('matchPart', () => {
  it('finds the part number, its padding and what surrounds it', () => {
    expect(matchPart(`${BASE}/archive.7z.001?token=abc#frag`)).toEqual({
      patternId: 'num3',
      prefix: `${BASE}/archive.7z.`,
      index: 1,
      width: 3,
      suffix: '?token=abc#frag',
      alphabetic: false,
    });
    expect(matchPart('backup.zip.12')).toMatchObject({ patternId: 'ext-num', index: 12, width: 1, prefix: 'backup.zip.', suffix: '' });
    expect(matchPart('video.part07.mp4')).toMatchObject({ patternId: 'part-n', index: 7, width: 2, prefix: 'video.part', suffix: '.mp4' });
    expect(matchPart('data.part3')).toMatchObject({ patternId: 'part-n', index: 3, width: 1 });
    expect(matchPart('movie.part01.rar')).toMatchObject({ patternId: 'rar-part', index: 1, width: 2, suffix: '.rar' });
    expect(matchPart('movie.r00')).toMatchObject({ patternId: 'r-ext', index: 2 });
    expect(matchPart('movie.r15')).toMatchObject({ patternId: 'r-ext', index: 17 });
    expect(matchPart('photos.z03')).toMatchObject({ patternId: 'zip-z', index: 3, width: 2 });
    expect(matchPart('disk.img.ac')).toBeNull();
    expect(matchPart('disk.img.ab')).toMatchObject({ patternId: 'alpha', index: 2, width: 2, alphabetic: true });
    expect(matchPart('video-3.mp4')).toMatchObject({ patternId: 'dash-num', index: 3, width: 1, prefix: 'video-', suffix: '.mp4' });
    expect(matchPart('video (12).mp4')).toMatchObject({ patternId: 'dash-num', index: 12, suffix: ').mp4' });
  });

  it('only looks at the file name of a URL', () => {
    // Numbers in the host, a folder or the query are not part numbers.
    expect(matchPart('https://cdn001.example.com/v2.001/file.bin?part=3')).toBeNull();
    expect(matchPart('https://example.com/dir.001/')).toBeNull();
    expect(matchPart('C:\\downloads\\set\\file.zip.002')).toMatchObject({ patternId: 'num3', index: 2, prefix: 'C:\\downloads\\set\\file.zip.' });
  });

  it('rejects look-alikes during auto-detection but accepts them when the pattern is chosen', () => {
    // A version number, long numbers and ordinary extensions are not parts.
    for (const name of ['setup-1.2.3', 'log.20240131', 'id.12345', 'notes.txt', 'song.au', 'archive.rar', 'archive.zip', 'file.s05']) expect(matchPart(name), name).toBeNull();
    expect(matchPart('log.20240131', 'num3')).toMatchObject({ index: 20240131, width: 8 });
    expect(matchPart('big.bin.1000')).toMatchObject({ patternId: 'num3', index: 1000, width: 4 });
    expect(matchPart('archive.rar', 'r-ext')).toMatchObject({ index: 1 });
    expect(matchPart('archive.s05', 'r-ext')).toMatchObject({ index: 107 });
    expect(matchPart('archive.zip', 'zip-z')).toMatchObject({ index: 0 });
    expect(matchPart('song.au', 'alpha')).toMatchObject({ index: 21 });
    expect(matchPart('anything', 'nosuchpattern')).toBeNull();
    expect(matchPart('')).toBeNull();
  });
});

describe('outputNameFor', () => {
  it('names the joined file or the archive of a set', () => {
    expect(outputNameFor(`${BASE}/archive.7z.001?x=1`)).toBe('archive.7z');
    expect(outputNameFor('backup.zip.1')).toBe('backup.zip');
    expect(outputNameFor('video.part1.mp4')).toBe('video.mp4');
    expect(outputNameFor('video_part2')).toBe('video');
    expect(outputNameFor('movie.part01.rar')).toBe('movie');
    expect(outputNameFor('movie.r00')).toBe('movie');
    expect(outputNameFor('photos.z01')).toBe('photos');
    expect(outputNameFor('disk.img.aa')).toBe('disk.img');
    expect(outputNameFor('clip-1.mp4', 'dash-num')).toBe('clip.mp4');
    expect(outputNameFor('clip (3).mp4', 'dash-num')).toBe('clip.mp4');
  });

  it('decodes URL names and falls back to the plain file name', () => {
    expect(outputNameFor(`${BASE}/My%20Movie.part1.rar`)).toBe('My Movie');
    expect(outputNameFor(`${BASE}/plain%20file.bin`)).toBe('plain file.bin');
    expect(outputNameFor('https://example.com/')).toBe('joined');
  });
});

describe('generateParts', () => {
  it('builds a range from one sample, keeping padding, folder and query', () => {
    expect(generateParts(`${BASE}/a.7z.001?k=v`, { from: 1, to: 3 })).toEqual({ urls: [`${BASE}/a.7z.001?k=v`, `${BASE}/a.7z.002?k=v`, `${BASE}/a.7z.003?k=v`], error: '' });
    expect(generateParts(`${BASE}/a.zip.1`, { from: 9, to: 11 }).urls).toEqual([`${BASE}/a.zip.9`, `${BASE}/a.zip.10`, `${BASE}/a.zip.11`]);
    expect(generateParts(`${BASE}/v.part01.mp4`, { from: 1, to: 2 }).urls).toEqual([`${BASE}/v.part01.mp4`, `${BASE}/v.part02.mp4`]);
    expect(generateParts(`${BASE}/m.part1.rar`, { from: 1, to: 2 }).urls).toEqual([`${BASE}/m.part1.rar`, `${BASE}/m.part2.rar`]);
    // The sample can be any part of the set, and numbering may start at 0.
    expect(generateParts(`${BASE}/a.7z.005`, { from: 0, to: 1 }).urls).toEqual([`${BASE}/a.7z.000`, `${BASE}/a.7z.001`]);
  });

  it('knows the schemes that do not simply count', () => {
    expect(generateParts(`${BASE}/m.r00`, { from: 1, to: 4 }).urls).toEqual([`${BASE}/m.rar`, `${BASE}/m.r00`, `${BASE}/m.r01`, `${BASE}/m.r02`]);
    expect(generateParts(`${BASE}/m.r00`, { from: 101, to: 103 }).urls).toEqual([`${BASE}/m.r99`, `${BASE}/m.s00`, `${BASE}/m.s01`]);
    // A split ZIP ends with the .zip.
    expect(generateParts(`${BASE}/p.z01`, { from: 1, to: 3 }).urls).toEqual([`${BASE}/p.z01`, `${BASE}/p.z02`, `${BASE}/p.zip`]);
    expect(generateParts(`${BASE}/d.img.aa`, { from: 1, to: 3 }).urls).toEqual([`${BASE}/d.img.aa`, `${BASE}/d.img.ab`, `${BASE}/d.img.ac`]);
    expect(generateParts(`${BASE}/d.img.aa`, { from: 26, to: 27 }).urls).toEqual([`${BASE}/d.img.az`, `${BASE}/d.img.ba`]);
    // Upper-case sets stay upper case.
    expect(generateParts(`${BASE}/M.R00`, { from: 1, to: 2 }).urls).toEqual([`${BASE}/M.RAR`, `${BASE}/M.R00`]);
    expect(generateParts(`${BASE}/D.AA`, { from: 2, to: 2, patternId: 'alpha' }).urls).toEqual([`${BASE}/D.AB`]);
  });

  it('uses the chosen pattern when the name is ambiguous', () => {
    expect(generateParts(`${BASE}/clip-1.mp4`, { patternId: 'dash-num', from: 1, to: 3 }).urls).toEqual([`${BASE}/clip-1.mp4`, `${BASE}/clip-2.mp4`, `${BASE}/clip-3.mp4`]);
    expect(generateParts(`${BASE}/clip_01.mp4`, { patternId: 'dash-num', from: 9, to: 10 }).urls).toEqual([`${BASE}/clip_09.mp4`, `${BASE}/clip_10.mp4`]);
  });

  it('accepts a custom regular expression with one group around the number', () => {
    const url = 'https://example.com/get?file=data&chunk=03&sig=x';
    expect(generateParts(url, { from: 1, to: 2, custom: { regex: 'chunk=(\\d+)' } }).urls).toEqual(['https://example.com/get?file=data&chunk=01&sig=x', 'https://example.com/get?file=data&chunk=02&sig=x']);
    expect(generateParts('https://example.com/Vol_B/file.bin', { from: 1, to: 3, custom: { regex: '/Vol_([A-Z])/i' } }).urls).toEqual([
      'https://example.com/Vol_A/file.bin',
      'https://example.com/Vol_B/file.bin',
      'https://example.com/Vol_C/file.bin',
    ]);
    expect(generateParts(url, { from: 1, to: 2, custom: { regex: 'chunk=\\d+' } }).error).toContain('exactly one capture group');
    expect(generateParts(url, { from: 1, to: 2, custom: { regex: '(' } }).error).toContain('Invalid regular expression');
    expect(generateParts(url, { from: 1, to: 2, custom: { regex: 'nomatch=(\\d+)' } }).error).toContain('does not match');
    expect(generateParts(url, { from: 1, to: 2, custom: { regex: '' } }).error).toContain('Enter a regular expression');
  });

  it('accepts a template with {n}, {n:03} and {a}', () => {
    expect(generateParts(`${BASE}/whatever.bin?t=1`, { from: 1, to: 2, custom: { template: 'data_{n:03}.bin' } }).urls).toEqual([`${BASE}/data_001.bin?t=1`, `${BASE}/data_002.bin?t=1`]);
    expect(generateParts('', { from: 9, to: 10, custom: { template: 'https://cdn.example.com/{n}/seg-{n:2}.ts' } }).urls).toEqual(['https://cdn.example.com/9/seg-09.ts', 'https://cdn.example.com/10/seg-10.ts']);
    expect(generateParts(`${BASE}/x`, { from: 1, to: 2, custom: { template: 'x{a}' } }).urls).toEqual([`${BASE}/xaa`, `${BASE}/xab`]);
    expect(generateParts(`${BASE}/x`, { from: 1, to: 2, custom: { template: 'no-placeholder.bin' } }).error).toContain('placeholder');
    expect(generateParts('', { from: 1, to: 2, custom: { template: 'data_{n}.bin' } }).error).toContain('Enter the URL');
    expect(generateParts(`${BASE}/x`, { from: 26, to: 27, custom: { template: 'x{a:1}' } }).error).toContain('beyond the last letter suffix');
  });

  it('explains what is wrong with the request', () => {
    expect(generateParts(`${BASE}/a.7z.001`, { from: 3, to: 1 }).error).toBe('The last part is lower than the first part');
    expect(generateParts(`${BASE}/a.7z.001`, { from: 1.5, to: 2 }).error).toContain('whole numbers');
    expect(generateParts(`${BASE}/a.7z.001`, { from: -1, to: 2 }).error).toContain('whole numbers');
    expect(generateParts(`${BASE}/a.7z.001`, { from: 1, to: 20_000 }).error).toContain('Too many parts');
    expect(generateParts('', { from: 1, to: 2 }).error).toBe('Enter the URL of one part first');
    expect(generateParts(`${BASE}/plain.bin`, { from: 1, to: 2 }).error).toContain('No part number found');
    expect(generateParts(`${BASE}/plain.bin`, { from: 1, to: 2, patternId: 'num3' }).error).toContain('does not look like');
    expect(generateParts(`${BASE}/a.7z.001`, { from: 1, to: 2, patternId: 'bogus' }).error).toBe('Unknown pattern "bogus"');
    expect(generateParts(`${BASE}/m.r00`, { from: 0, to: 2 }).error).toContain('there is no part 0');
    expect(generateParts(`${BASE}/d.aa`, { from: 1, to: 700, patternId: 'alpha' }).error).toContain('beyond the last letter suffix');
    for (const bad of [generateParts('', { from: 1, to: 2 }), generateParts(`${BASE}/a.7z.001`, { from: 3, to: 1 })]) expect(bad.urls).toEqual([]);
  });
});

describe('groupParts', () => {
  it('sorts a mixed list into sets and leaves the rest alone', () => {
    const urls = [
      `${BASE}/a.7z.002`,
      `${BASE}/readme.txt`,
      `${BASE}/a.7z.001`,
      `${BASE}/movie.part2.rar`,
      `${BASE}/a.7z.003`,
      `${BASE}/movie.part1.rar`,
      `${BASE}/single.zip`,
    ];
    const { groups, rest } = groupParts(urls);
    expect(rest).toEqual([`${BASE}/readme.txt`, `${BASE}/single.zip`]);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      patternId: 'num3',
      urls: [`${BASE}/a.7z.001`, `${BASE}/a.7z.002`, `${BASE}/a.7z.003`],
      indexes: [1, 2, 3],
      missing: [],
      joinMode: 'concat',
      outputName: 'a.7z',
    });
    expect(groups[1]).toMatchObject({ patternId: 'rar-part', urls: [`${BASE}/movie.part1.rar`, `${BASE}/movie.part2.rar`], joinMode: 'extract', outputName: 'movie' });
    expect(new Set(groups.map((g) => g.key)).size).toBe(2);
  });

  it('reports missing parts and sorts by number, not by text', () => {
    const { groups } = groupParts([`${BASE}/b.zip.10`, `${BASE}/b.zip.2`, `${BASE}/b.zip.1`, `${BASE}/b.zip.4`]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ patternId: 'ext-num', indexes: [1, 2, 4, 10], missing: [3, 5, 6, 7, 8, 9], outputName: 'b.zip' });
    expect(groups[0].urls[3]).toBe(`${BASE}/b.zip.10`);
    // A set that starts at 0 is complete.
    expect(groupParts([`${BASE}/c.bin.000`, `${BASE}/c.bin.001`]).groups[0]).toMatchObject({ indexes: [0, 1], missing: [] });
  });

  it('adds the plain .rar and .zip to their numbered volumes', () => {
    const rar = groupParts([`${BASE}/m.r01`, `${BASE}/m.rar`, `${BASE}/m.r00`, `${BASE}/other.rar`]);
    expect(rar.groups).toHaveLength(1);
    expect(rar.groups[0]).toMatchObject({ patternId: 'r-ext', urls: [`${BASE}/m.rar`, `${BASE}/m.r00`, `${BASE}/m.r01`], indexes: [1, 2, 3], missing: [], joinMode: 'extract' });
    expect(rar.rest).toEqual([`${BASE}/other.rar`]);

    const zip = groupParts([`${BASE}/p.zip`, `${BASE}/p.z02`, `${BASE}/p.z01`]);
    expect(zip.groups[0]).toMatchObject({ patternId: 'zip-z', urls: [`${BASE}/p.z01`, `${BASE}/p.z02`, `${BASE}/p.zip`], indexes: [1, 2, 3], missing: [], outputName: 'p' });
    // Without the closing .zip the set is incomplete.
    expect(groupParts([`${BASE}/p.z01`, `${BASE}/p.z02`]).groups[0].missing).toEqual([3]);
    // A .rar or .zip on its own is a normal file.
    expect(groupParts([`${BASE}/one.rar`, `${BASE}/two.zip`])).toEqual({ groups: [], rest: [`${BASE}/one.rar`, `${BASE}/two.zip`] });
  });

  it('groups split(1) output but not ordinary two-letter extensions', () => {
    const { groups, rest } = groupParts([`${BASE}/disk.img.aa`, `${BASE}/disk.img.ab`, `${BASE}/disk.img.ac`, `${BASE}/disk.img.gz`, `${BASE}/notes.md`, `${BASE}/script.js`]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ patternId: 'alpha', indexes: [1, 2, 3], outputName: 'disk.img' });
    expect(rest).toEqual([`${BASE}/disk.img.gz`, `${BASE}/notes.md`, `${BASE}/script.js`]);
    // Unrelated files that happen to share a name are no set: it has to start at "aa".
    expect(groupParts([`${BASE}/lib.js`, `${BASE}/lib.md`, `${BASE}/lib.py`]).groups).toEqual([]);
  });

  it('does not group numbered files unless asked to', () => {
    const urls = [`${BASE}/episode-1.mp4`, `${BASE}/episode-2.mp4`, `${BASE}/episode-3.mp4`];
    expect(groupParts(urls)).toEqual({ groups: [], rest: urls });
    const forced = groupParts(urls, { patternId: 'dash-num' });
    expect(forced.rest).toEqual([]);
    expect(forced.groups[0]).toMatchObject({ patternId: 'dash-num', indexes: [1, 2, 3], joinMode: 'concat', outputName: 'episode.mp4' });
    // Version numbers and years are not sets either.
    const versions = [`${BASE}/tool-1.2.3`, `${BASE}/tool-1.2.4`, `${BASE}/report.2023`, `${BASE}/report.2024`];
    expect(groupParts(versions)).toEqual({ groups: [], rest: versions });
  });

  it('keeps sets apart by name and, for identical names, by folder', () => {
    const urls = ['https://a.example/x/f.zip.001', 'https://a.example/x/f.zip.002', 'https://a.example/y/f.zip.001', 'https://a.example/y/f.zip.002', 'https://a.example/x/g.zip.001', 'https://a.example/x/g.zip.002'];
    const { groups, rest } = groupParts(urls);
    expect(rest).toEqual([]);
    expect(groups.map((g) => g.urls)).toEqual([urls.slice(0, 2), urls.slice(2, 4), urls.slice(4, 6)]);
    expect(new Set(groups.map((g) => g.key)).size).toBe(3);
    // Mirrors: the same set spread over two hosts is one set.
    const mirrored = groupParts(['https://m1.example/f.zip.001?sig=a', 'https://m2.example/f.zip.002?sig=b']);
    expect(mirrored.groups).toHaveLength(1);
    expect(mirrored.groups[0].indexes).toEqual([1, 2]);
  });

  it('drops repeated links and needs at least two parts', () => {
    expect(groupParts([`${BASE}/a.7z.001`, ` ${BASE}/a.7z.001 `, '', `${BASE}/a.7z.002`]).groups[0].urls).toEqual([`${BASE}/a.7z.001`, `${BASE}/a.7z.002`]);
    expect(groupParts([`${BASE}/a.7z.001`, `${BASE}/b.7z.001`])).toEqual({ groups: [], rest: [`${BASE}/a.7z.001`, `${BASE}/b.7z.001`] });
    expect(groupParts([])).toEqual({ groups: [], rest: [] });
  });

  it('groups by a custom regular expression', () => {
    const urls = ['https://example.com/get?chunk=2&f=x', 'https://example.com/get?chunk=1&f=x', 'https://example.com/get?chunk=3&f=x', 'https://example.com/other'];
    const { groups, rest } = groupParts(urls, { customRegex: 'chunk=(\\d+)' });
    expect(rest).toEqual(['https://example.com/other']);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ patternId: 'custom', urls: [urls[1], urls[0], urls[2]], indexes: [1, 2, 3], missing: [], joinMode: 'concat', outputName: 'get' });
    // A broken expression or an unknown pattern groups nothing.
    expect(groupParts(urls, { customRegex: '(' })).toEqual({ groups: [], rest: urls });
    expect(groupParts(urls, { patternId: 'bogus' })).toEqual({ groups: [], rest: urls });
  });

  it('round-trips with generateParts for every built-in pattern', () => {
    for (const p of PART_PATTERNS) {
      const made = generateParts(`${BASE}/${p.example}`, { patternId: p.id, from: 1, to: 4 });
      expect(made.error, p.id).toBe('');
      const { groups, rest } = groupParts([...made.urls].reverse(), { patternId: p.id });
      expect(rest, p.id).toEqual([]);
      expect(groups, p.id).toHaveLength(1);
      expect(groups[0].urls, p.id).toEqual(made.urls);
      expect(groups[0].missing, p.id).toEqual([]);
      expect(groups[0].joinMode, p.id).toBe(p.joinMode);
    }
  });
});
