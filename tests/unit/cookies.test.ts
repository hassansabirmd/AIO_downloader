import { describe, expect, it } from 'vitest';
import { cookieHeaderForUrl, headerToRecords, parseCookieInput, toNetscape, type CookieRecord } from '@shared/cookies';

const NOW = Date.UTC(2026, 0, 1);
const FUTURE = Math.floor(NOW / 1000) + 86_400;
const PAST = Math.floor(NOW / 1000) - 86_400;

function rec(partial: Partial<CookieRecord> & { name: string }): CookieRecord {
  return { value: 'v', domain: 'example.com', path: '/', secure: false, httpOnly: false, expires: 0, ...partial };
}

describe('parseCookieInput', () => {
  it('reads a Cookie header, with or without the header name', () => {
    const r = parseCookieInput('Cookie: session=abc123; theme=dark; token=a=b=c');
    expect(r).toMatchObject({ cookies: 'session=abc123; theme=dark; token=a=b=c', count: 3, format: 'header' });
    expect(r.records[2]).toEqual({ name: 'token', value: 'a=b=c', domain: '', path: '/', secure: false, httpOnly: false, expires: 0 });
    expect(parseCookieInput('a=1;b=2;;  c=3 ').cookies).toBe('a=1; b=2; c=3');
    // One pair per line, as copied from DevTools.
    expect(parseCookieInput('a=1\nb=2\n').cookies).toBe('a=1; b=2');
  });

  it('binds a pasted header to the download host and passes it on unfiltered', () => {
    const r = parseCookieInput('sid=1; other=2', 'https://dl.example.com/files/a.zip', NOW);
    expect(r.cookies).toBe('sid=1; other=2');
    expect(r.records).toEqual([
      { name: 'sid', value: '1', domain: 'dl.example.com', path: '/', secure: true, httpOnly: false, expires: 0 },
      { name: 'other', value: '2', domain: 'dl.example.com', path: '/', secure: true, httpOnly: false, expires: 0 },
    ]);
  });

  it('reads a Netscape cookies.txt', () => {
    const text = [
      '# Netscape HTTP Cookie File',
      '# https://curl.se/docs/http-cookies.html',
      '',
      `.example.com\tTRUE\t/\tTRUE\t${FUTURE}\tsid\tabc`,
      `#HttpOnly_www.example.com\tFALSE\t/account\tFALSE\t0\tprefs\tlang=en`,
      `other.org\tFALSE\t/\tFALSE\t${FUTURE}\ttrack\t1`,
      `.example.com\tTRUE\t/\tFALSE\t${PAST}\told\tgone`,
    ].join('\n');
    const all = parseCookieInput(text, undefined, NOW);
    expect(all.format).toBe('netscape');
    expect(all.count).toBe(4);
    expect(all.records[0]).toEqual({ name: 'sid', value: 'abc', domain: '.example.com', path: '/', secure: true, httpOnly: false, expires: FUTURE });
    expect(all.records[1]).toEqual({ name: 'prefs', value: 'lang=en', domain: 'www.example.com', path: '/account', secure: false, httpOnly: true, expires: 0 });

    // Only what a browser would send to that URL: right domain, path, scheme and not expired.
    expect(parseCookieInput(text, 'https://www.example.com/account/settings', NOW).cookies).toBe('prefs=lang=en; sid=abc');
    expect(parseCookieInput(text, 'https://www.example.com/', NOW).cookies).toBe('sid=abc');
    expect(parseCookieInput(text, 'http://www.example.com/account', NOW).cookies).toBe('prefs=lang=en');
    expect(parseCookieInput(text, 'https://other.org/x', NOW)).toMatchObject({ cookies: 'track=1', count: 1 });
    expect(parseCookieInput(text, 'https://elsewhere.net/', NOW)).toMatchObject({ cookies: '', count: 0, format: 'netscape' });
    expect(parseCookieInput(text, 'https://elsewhere.net/', NOW).records).toHaveLength(4);
  });

  it('reads a cookies.txt whose tabs were lost and one without a header line', () => {
    const spaced = `.example.com TRUE / FALSE ${FUTURE} name value with spaces`;
    const r = parseCookieInput(spaced, undefined, NOW);
    expect(r.format).toBe('netscape');
    expect(r.records).toEqual([{ name: 'name', value: 'value with spaces', domain: '.example.com', path: '/', secure: false, httpOnly: false, expires: FUTURE }]);
    // A header and nothing else is an empty cookie file, not an unknown format.
    expect(parseCookieInput('# Netscape HTTP Cookie File\n')).toMatchObject({ format: 'netscape', count: 0 });
  });

  it('reads JSON exports of browser extensions', () => {
    const json = JSON.stringify([
      { domain: '.example.com', hostOnly: false, name: 'sid', value: 'abc', path: '/', secure: true, httpOnly: true, expirationDate: FUTURE + 0.5 },
      { domain: 'www.example.com', hostOnly: true, name: 'host', value: '1', path: '/', secure: false, httpOnly: false, session: true },
      { domain: 'example.com', hostOnly: false, name: 'wide', value: '2' },
      { name: 'ms', value: '3', domain: 'example.com', expires: (FUTURE + 10) * 1000 },
      { name: 'iso', value: '4', domain: 'example.com', expires: '2030-01-01T00:00:00Z' },
      { value: 'no name' },
      'junk',
    ]);
    const r = parseCookieInput(json, undefined, NOW);
    expect(r.format).toBe('json');
    expect(r.records.map((c) => c.name)).toEqual(['sid', 'host', 'wide', 'ms', 'iso']);
    expect(r.records[0]).toEqual({ name: 'sid', value: 'abc', domain: '.example.com', path: '/', secure: true, httpOnly: true, expires: FUTURE });
    expect(r.records[1]).toMatchObject({ domain: 'www.example.com', expires: 0 });
    expect(r.records[2]).toMatchObject({ domain: '.example.com', path: '/' });
    expect(r.records[3].expires).toBe(FUTURE + 10);
    expect(r.records[4].expires).toBe(Date.UTC(2030, 0, 1) / 1000);
    // Without a hostOnly flag a domain without a leading dot is that host only.
    expect(parseCookieInput(json, 'https://www.example.com/', NOW).cookies).toBe('host=1; sid=abc; wide=2');
    expect(parseCookieInput(json, 'https://sub.example.com/', NOW).cookies).toBe('sid=abc; wide=2');
    expect(parseCookieInput(json, 'https://example.com/', NOW).cookies).toBe('sid=abc; wide=2; ms=3; iso=4');
  });

  it('reads the other JSON shapes: { cookies: [...] }, one object and a name/value map', () => {
    expect(parseCookieInput('{"cookies":[{"name":"a","value":"1","domain":"x.test"}]}').cookies).toBe('a=1');
    expect(parseCookieInput('{"name":"a","value":2,"domain":"x.test"}')).toMatchObject({ cookies: 'a=2', format: 'json' });
    expect(parseCookieInput('{"sid":"abc","n":5}')).toMatchObject({ cookies: 'sid=abc; n=5', count: 2, format: 'json' });
    expect(parseCookieInput('[]')).toMatchObject({ cookies: '', count: 0, format: 'json' });
  });

  it('reports empty and unreadable input', () => {
    expect(parseCookieInput('  \n ')).toEqual({ cookies: '', count: 0, format: 'empty', records: [] });
    expect(parseCookieInput('this is not a cookie')).toEqual({ cookies: '', count: 0, format: 'unknown', records: [] });
    expect(parseCookieInput('{"broken": ')).toMatchObject({ format: 'unknown', count: 0 });
  });
});

describe('cookieHeaderForUrl', () => {
  it('honours domain, path, secure flag and expiry', () => {
    const records = [
      rec({ name: 'host', domain: 'example.com' }),
      rec({ name: 'wide', domain: '.example.com' }),
      rec({ name: 'secure', domain: '.example.com', secure: true }),
      rec({ name: 'deep', domain: '.example.com', path: '/files' }),
      rec({ name: 'expired', domain: '.example.com', expires: PAST }),
      rec({ name: 'valid', domain: '.example.com', expires: FUTURE }),
      rec({ name: 'anyhost', domain: '' }),
    ];
    const names = (url: string) => cookieHeaderForUrl(records, url, NOW).split('; ').map((p) => p.split('=')[0]);
    expect(names('https://example.com/')).toEqual(['wide', 'secure', 'valid', 'host', 'anyhost']);
    expect(names('http://example.com/')).toEqual(['wide', 'valid', 'host', 'anyhost']);
    expect(names('https://cdn.example.com/files/a.zip')).toEqual(['deep', 'wide', 'secure', 'valid', 'anyhost']);
    // "/files" does not cover "/filesystem".
    expect(names('https://cdn.example.com/filesystem')).toEqual(['wide', 'secure', 'valid', 'anyhost']);
    expect(names('https://badexample.com/')).toEqual(['anyhost']);
    expect(cookieHeaderForUrl(records, 'not a url', NOW)).toBe('');
  });

  it('sends a name once, the most specific cookie first', () => {
    const records = [rec({ name: 'sid', value: 'root', domain: '.example.com' }), rec({ name: 'sid', value: 'deep', domain: '.example.com', path: '/app' }), rec({ name: 'x', value: '1', domain: '.example.com' })];
    expect(cookieHeaderForUrl(records, 'https://example.com/app/page', NOW)).toBe('sid=deep; x=1');
    expect(cookieHeaderForUrl(records, 'https://example.com/other', NOW)).toBe('sid=root; x=1');
  });
});

describe('toNetscape and headerToRecords', () => {
  it('writes a file that reads back to the same records', () => {
    const records = [
      rec({ name: 'sid', value: 'abc', domain: '.example.com', secure: true, expires: FUTURE }),
      rec({ name: 'prefs', value: 'a b', domain: 'www.example.com', path: '/x', httpOnly: true }),
    ];
    const text = toNetscape(records);
    expect(text.startsWith('# Netscape HTTP Cookie File\n')).toBe(true);
    expect(text).toContain(`.example.com\tTRUE\t/\tTRUE\t${FUTURE}\tsid\tabc\n`);
    expect(text).toContain('#HttpOnly_www.example.com\tFALSE\t/x\tFALSE\t0\tprefs\ta b\n');
    expect(parseCookieInput(text, undefined, NOW).records).toEqual(records);
  });

  it('skips records without a domain and strips characters that would break a line', () => {
    const text = toNetscape([rec({ name: 'nodomain', domain: '' }), rec({ name: 'evil', value: 'a\tb\nc', domain: 'x.test' })]);
    expect(text).not.toContain('nodomain');
    expect(text).toContain('x.test\tFALSE\t/\tFALSE\t0\tevil\tabc\n');
  });

  it('turns a header into host-only records, secure over https', () => {
    expect(headerToRecords('a=1; b=2', 'http://Files.Example.com:8080/x')).toEqual([
      { name: 'a', value: '1', domain: 'files.example.com', path: '/', secure: false, httpOnly: false, expires: 0 },
      { name: 'b', value: '2', domain: 'files.example.com', path: '/', secure: false, httpOnly: false, expires: 0 },
    ]);
    expect(headerToRecords('a=1', 'https://example.com/')[0].secure).toBe(true);
    expect(headerToRecords('a=1', 'nonsense')[0]).toMatchObject({ domain: '', secure: false });
    // The exported file for an https download never sends the cookie in clear text.
    const text = toNetscape(headerToRecords('a=1', 'https://example.com/'));
    expect(cookieHeaderForUrl(parseCookieInput(text).records, 'http://example.com/', NOW)).toBe('');
    expect(cookieHeaderForUrl(parseCookieInput(text).records, 'https://example.com/', NOW)).toBe('a=1');
  });
});
