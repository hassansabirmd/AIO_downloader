import { describe, expect, it } from 'vitest';
import { describeLinks, isMediaUrl, parseLinks } from '@shared/links';

describe('parseLinks', () => {
  it('reads one link per line and skips comments and blank lines', () => {
    const text = ['# my list', '', 'https://example.com/a.zip', '   https://example.com/b.zip   ', '// another comment', 'ftp://ftp.example.com/pub/c.iso', 'sftp://host/d.bin'].join('\r\n');
    expect(parseLinks(text)).toEqual([{ url: 'https://example.com/a.zip' }, { url: 'https://example.com/b.zip' }, { url: 'ftp://ftp.example.com/pub/c.iso' }, { url: 'sftp://host/d.bin' }]);
  });

  it('takes a file name after a pipe or a tab', () => {
    const text = ['https://example.com/get?id=1 | first file.zip', 'https://example.com/get?id=2\tsecond.zip', 'https://example.com/get?id=3 |"quoted name.bin"', "https://example.com/get?id=4 | 'single.bin'", 'https://example.com/get?id=5 | '].join('\n');
    expect(parseLinks(text)).toEqual([
      { url: 'https://example.com/get?id=1', name: 'first file.zip' },
      { url: 'https://example.com/get?id=2', name: 'second.zip' },
      { url: 'https://example.com/get?id=3', name: 'quoted name.bin' },
      { url: 'https://example.com/get?id=4', name: 'single.bin' },
      { url: 'https://example.com/get?id=5' },
    ]);
  });

  it('keeps a pipe inside a query string', () => {
    expect(parseLinks('https://example.com/list?tags=a|b|c')).toEqual([{ url: 'https://example.com/list?tags=a|b|c' }]);
  });

  it('pulls links out of free text and drops sentence punctuation', () => {
    const text = 'See https://example.com/a.zip, then (https://example.com/b_(1).zip) and "https://example.com/c.zip". Mirror: <https://mirror.example.org/c.zip>!';
    expect(parseLinks(text).map((e) => e.url)).toEqual(['https://example.com/a.zip', 'https://example.com/b_(1).zip', 'https://example.com/c.zip', 'https://mirror.example.org/c.zip']);
    expect(parseLinks('two on one line: https://a.example/x https://b.example/y')).toEqual([{ url: 'https://a.example/x' }, { url: 'https://b.example/y' }]);
  });

  it('accepts magnet links and ignores what is not a link', () => {
    const magnet = 'magnet:?xt=urn:btih:c12fe1c06bba254a9dc9f519b335aa7c1367a88a&dn=file';
    expect(parseLinks(`${magnet}\nnot a link\nhttps://\nwww.example.com/file.zip`)).toEqual([{ url: magnet }]);
  });

  it('drops repeated links, the first one wins', () => {
    const text = ['https://example.com/a.zip | one.zip', 'https://example.com/a.zip', 'https://example.com/a.zip | other.zip', 'https://example.com/b.zip'].join('\n');
    expect(parseLinks(text)).toEqual([{ url: 'https://example.com/a.zip', name: 'one.zip' }, { url: 'https://example.com/b.zip' }]);
  });

  it('handles a byte order mark, old Mac line ends and empty input', () => {
    expect(parseLinks('﻿https://example.com/a\rhttps://example.com/b')).toEqual([{ url: 'https://example.com/a' }, { url: 'https://example.com/b' }]);
    expect(parseLinks('')).toEqual([]);
    expect(parseLinks(undefined as unknown as string)).toEqual([]);
  });
});

describe('isMediaUrl', () => {
  it('recognises playlists by extension', () => {
    expect(isMediaUrl('https://cdn.example.com/live/index.m3u8')).toBe(true);
    expect(isMediaUrl('https://cdn.example.com/live/index.M3U8?token=abc')).toBe(true);
    expect(isMediaUrl('https://cdn.example.com/dash/manifest.mpd')).toBe(true);
    expect(isMediaUrl('https://cdn.example.com/file.zip?next=index.m3u8')).toBe(false);
  });

  it('recognises video sites, including sub domains and path rules', () => {
    expect(isMediaUrl('https://www.youtube.com/watch?v=abc')).toBe(true);
    expect(isMediaUrl('https://youtu.be/abc')).toBe(true);
    expect(isMediaUrl('https://m.twitch.tv/somebody')).toBe(true);
    expect(isMediaUrl('https://x.com/user/status/1234567890')).toBe(true);
    expect(isMediaUrl('https://x.com/user')).toBe(false);
    expect(isMediaUrl('https://www.instagram.com/reel/abc/')).toBe(true);
    expect(isMediaUrl('https://www.instagram.com/someone/')).toBe(false);
    expect(isMediaUrl('https://notyoutube.com/watch?v=abc')).toBe(false);
  });

  it('rejects other schemes and broken input', () => {
    expect(isMediaUrl('ftp://example.com/index.m3u8')).toBe(false);
    expect(isMediaUrl('not a url')).toBe(false);
    expect(isMediaUrl('')).toBe(false);
  });
});

describe('describeLinks', () => {
  it('counts links per host, most frequent first', () => {
    const entries = parseLinks(['https://b.example/1', 'https://a.example/1', 'https://B.example/2', 'magnet:?xt=urn:btih:abc', 'https://c.example/1', 'https://a.example/2', 'https://b.example/3'].join('\n'));
    expect(describeLinks(entries)).toEqual({
      total: 7,
      hosts: [
        { host: 'b.example', count: 3 },
        { host: 'a.example', count: 2 },
        { host: 'c.example', count: 1 },
        { host: 'magnet', count: 1 },
      ],
    });
    expect(describeLinks([{ url: 'nonsense' }])).toEqual({ total: 1, hosts: [{ host: '(invalid)', count: 1 }] });
    expect(describeLinks([])).toEqual({ total: 0, hosts: [] });
  });
});
