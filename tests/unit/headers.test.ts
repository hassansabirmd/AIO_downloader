import { describe, expect, it } from 'vitest';
import { isHeaderName, mergeHeaders, parseHeaderText, TRANSPORT_HEADERS } from '@shared/headers';

const h = (name: string, value: string) => ({ name, value, enabled: true });

describe('parseHeaderText', () => {
  it('reads a name on one line and its value on the next', () => {
    const text = [
      'Accept-Encoding:',
      'gzip',
      'Connection:',
      'Keep-Alive',
      'Host:',
      'example.com',
      'User-Agent:',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36',
    ].join('\n');
    expect(parseHeaderText(text)).toEqual([
      h('Accept-Encoding', 'gzip'),
      h('Connection', 'Keep-Alive'),
      h('Host', 'example.com'),
      h('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36'),
    ]);
  });

  it('copes with Windows line ends, indentation and blank lines between the pairs', () => {
    const text = '  Accept:\r\n  */*\r\n\r\n  Referer:\r\n  https://example.com/page?a=1\r\n\r\n';
    expect(parseHeaderText(text)).toEqual([h('Accept', '*/*'), h('Referer', 'https://example.com/page?a=1')]);
  });

  it('keeps values that contain colons or look like headers themselves', () => {
    const text = ['Host:', 'example.com:8443', 'Referer:', 'https://example.com/', 'Date:', 'Mon, 01 Jan 2026 10:00:00 GMT', 'X-Note:', 'key: value'].join('\n');
    expect(parseHeaderText(text)).toEqual([h('Host', 'example.com:8443'), h('Referer', 'https://example.com/'), h('Date', 'Mon, 01 Jan 2026 10:00:00 GMT'), h('X-Note', 'key: value')]);
  });

  it('gives a header without a value line an empty value', () => {
    expect(parseHeaderText('A:\n1\nEmpty:\nB:\n2\nLast:')).toEqual([h('A', '1'), h('Empty', ''), h('B', '2'), h('Last', '')]);
  });

  it('reads the usual "Name: value" lines', () => {
    const text = ['GET /file.zip HTTP/1.1', 'Host: example.com', 'Accept: */*', 'Authorization:Bearer abc.def', 'X-Empty:', 'Cookie: a=1; b=2', '', 'ignored line without a colon'].join('\n');
    expect(parseHeaderText(text)).toEqual([h('Host', 'example.com'), h('Accept', '*/*'), h('Authorization', 'Bearer abc.def'), h('X-Empty', ''), h('Cookie', 'a=1; b=2')]);
  });

  it('reads a single header', () => {
    expect(parseHeaderText('Authorization: Bearer abc')).toEqual([h('Authorization', 'Bearer abc')]);
    expect(parseHeaderText('X-Token:')).toEqual([h('X-Token', '')]);
  });

  it('drops HTTP/2 pseudo headers, request lines and the arrows of curl -v', () => {
    const text = [':authority:', 'example.com', ':method:', 'GET', ':path:', '/a?b=c', 'accept:', 'text/html', 'accept-language:', 'en-GB,en;q=0.9'].join('\n');
    expect(parseHeaderText(text)).toEqual([h('accept', 'text/html'), h('accept-language', 'en-GB,en;q=0.9')]);
    expect(parseHeaderText(':authority: example.com\n:scheme: https\nrange: bytes=0-')).toEqual([h('range', 'bytes=0-')]);
    expect(parseHeaderText('> GET / HTTP/2\n> Host: example.com\n> User-Agent: curl/8.5.0\n>\n< HTTP/2 200')).toEqual([h('Host', 'example.com'), h('User-Agent', 'curl/8.5.0')]);
  });

  it('reads tab separated name and value cells', () => {
    expect(parseHeaderText('Accept\t*/*\nX-Requested-With\tXMLHttpRequest')).toEqual([h('Accept', '*/*'), h('X-Requested-With', 'XMLHttpRequest')]);
  });

  it('returns nothing for text that holds no headers', () => {
    expect(parseHeaderText('')).toEqual([]);
    expect(parseHeaderText('just some words')).toEqual([]);
    expect(parseHeaderText('https://example.com/file.zip')).toEqual([]);
    expect(parseHeaderText('https://example.com/a\nhttps://example.com/b')).toEqual([]);
    expect(parseHeaderText('bad name: value')).toEqual([]);
  });
});

describe('mergeHeaders', () => {
  it('replaces headers of the same name and appends the rest', () => {
    const before = [h('User-Agent', 'old'), h('X-Keep', '1'), { name: '', value: '', enabled: true }, { name: 'ACCEPT', value: 'text/html', enabled: false }];
    const pasted = [h('accept', '*/*'), h('user-agent', 'new'), h('Cookie', 'a=1'), h('Cookie', 'b=2')];
    expect(mergeHeaders(before, pasted)).toEqual([h('X-Keep', '1'), h('accept', '*/*'), h('user-agent', 'new'), h('Cookie', 'a=1'), h('Cookie', 'b=2')]);
  });

  it('leaves the list alone when nothing is added', () => {
    expect(mergeHeaders([h('A', '1')], [])).toEqual([h('A', '1')]);
  });
});

describe('header names', () => {
  it('tells sendable names from pseudo headers and junk', () => {
    expect(isHeaderName('X-Token')).toBe(true);
    expect(isHeaderName('sec-ch-ua')).toBe(true);
    expect(isHeaderName(':path')).toBe(false);
    expect(isHeaderName('two words')).toBe(false);
    expect(isHeaderName('')).toBe(false);
  });

  it('lists the per-connection headers in lower case', () => {
    for (const name of TRANSPORT_HEADERS) expect(name).toBe(name.toLowerCase());
    expect(TRANSPORT_HEADERS.has('connection')).toBe(true);
    expect(TRANSPORT_HEADERS.has('host')).toBe(false);
  });
});
