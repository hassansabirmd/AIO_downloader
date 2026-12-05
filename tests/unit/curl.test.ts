import { describe, expect, it } from 'vitest';
import { parseCurl } from '@shared/curl';
import type { HeaderPair } from '@shared/types';

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

function header(headers: HeaderPair[] | undefined, name: string): HeaderPair | undefined {
  return (headers || []).find((h) => h.name.toLowerCase() === name.toLowerCase());
}

function ok(text: string) {
  const r = parseCurl(text);
  expect(r.error).toBe('');
  expect(r.ok).toBe(true);
  return r;
}

describe('parseCurl: DevTools "Copy as cURL (bash)"', () => {
  it('parses a Chrome GET with cookies, client hints and line continuations', () => {
    const r = parseCurl(String.raw`curl 'https://api.example.com/v2/files/8842/download?token=abc&part=1' \
  -H 'accept: */*' \
  -H 'accept-language: en-US,en;q=0.9' \
  -b 'session=s%3A8f2k.x9; cf_clearance=Qm9i-171; theme=dark' \
  -H 'priority: u=1, i' \
  -H 'referer: https://app.example.com/library' \
  -H 'sec-ch-ua: "Chromium";v="141", "Not?A_Brand";v="8"' \
  -H 'sec-ch-ua-mobile: ?0' \
  -H 'sec-ch-ua-platform: "Windows"' \
  -H 'sec-fetch-dest: empty' \
  -H 'sec-fetch-mode: cors' \
  -H 'sec-fetch-site: same-site' \
  -H 'user-agent: ${CHROME_UA}'`);
    expect(r).toEqual({
      ok: true,
      error: '',
      url: 'https://api.example.com/v2/files/8842/download?token=abc&part=1',
      fileName: '',
      warnings: [],
      request: {
        method: 'GET',
        headers: [
          { name: 'accept', value: '*/*' },
          { name: 'accept-language', value: 'en-US,en;q=0.9' },
          { name: 'priority', value: 'u=1, i' },
          { name: 'sec-ch-ua', value: '"Chromium";v="141", "Not?A_Brand";v="8"' },
          { name: 'sec-ch-ua-mobile', value: '?0' },
          { name: 'sec-ch-ua-platform', value: '"Windows"' },
          { name: 'sec-fetch-dest', value: 'empty' },
          { name: 'sec-fetch-mode', value: 'cors' },
          { name: 'sec-fetch-site', value: 'same-site' },
        ],
        cookies: 'session=s%3A8f2k.x9; cf_clearance=Qm9i-171; theme=dark',
        userAgent: CHROME_UA,
        referer: 'https://app.example.com/library',
        body: { mode: 'none', text: '', contentType: '' },
      },
    });
  });

  it("decodes the $'...' string Chrome uses for bodies with quotes, backslashes and \"!\"", () => {
    const r = ok(String.raw`curl 'https://example.com/api/export' \
  -H 'content-type: application/json' \
  -H 'origin: https://example.com' \
  -b 'sid=abc123' \
  --data-raw $'{"title":"it\'s 100% done\u0021","note":"line1\\nline2","path":"C:\\\\temp"}'`);
    expect(r.request.method).toBe('POST');
    expect(r.request.cookies).toBe('sid=abc123');
    expect(r.request.body?.mode).toBe('json');
    expect(r.request.body?.contentType).toBe('application/json');
    expect(r.request.body?.text).toBe('{"title":"it\'s 100% done!","note":"line1\\nline2","path":"C:\\\\temp"}');
    expect(JSON.parse(r.request.body?.text || '')).toEqual({ title: "it's 100% done!", note: 'line1\nline2', path: 'C:\\temp' });
    // The content type lives in the body, not in the header list.
    expect(r.request.headers).toEqual([{ name: 'origin', value: 'https://example.com' }]);
  });

  it('keeps real line breaks of a multi-line body and does not treat it as a form', () => {
    const r = ok(String.raw`curl 'https://example.com/upload' -H 'content-type: text/plain;charset=UTF-8' --data-raw $'first line\r\nsecond line\n'`);
    expect(r.request.body).toEqual({ mode: 'raw', text: 'first line\r\nsecond line\n', contentType: 'text/plain;charset=UTF-8' });
  });

  it("parses a Firefox command with '\\'' quoting, a Cookie header and --compressed", () => {
    const r = ok(
      String.raw`curl 'https://example.com/api/list?limit=20' --compressed -X POST -H 'User-Agent: Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0' -H 'Accept: application/json' -H 'Accept-Encoding: gzip, deflate, br, zstd' -H 'Content-Type: application/json' -H 'Connection: keep-alive' -H 'Referer: https://example.com/list' -H 'Cookie: sid=abc; pref=it'\''s' -H 'Sec-Fetch-Dest: empty' --data-raw '{"q":"don'\''t"}'`,
    );
    expect(r.url).toBe('https://example.com/api/list?limit=20');
    expect(r.request.method).toBe('POST');
    expect(r.request.userAgent).toBe('Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0');
    expect(r.request.referer).toBe('https://example.com/list');
    expect(r.request.cookies).toBe("sid=abc; pref=it's");
    expect(r.request.body).toEqual({ mode: 'json', text: '{"q":"don\'t"}', contentType: 'application/json' });
    expect(r.request.headers).toEqual([
      { name: 'Accept', value: 'application/json' },
      { name: 'Accept-Encoding', value: 'gzip, deflate, br, zstd', enabled: false },
      { name: 'Connection', value: 'keep-alive' },
      { name: 'Sec-Fetch-Dest', value: 'empty' },
    ]);
  });
});

describe('parseCurl: DevTools "Copy as cURL (cmd)"', () => {
  const current = String.raw`curl ^"https://example.com/api/items?page=2^&size=50^" ^
  -H ^"accept: application/json, text/plain, */*^" ^
  -H ^"content-type: application/json^" ^
  -b ^"sid=abc123; theme=dark^" ^
  -H ^"origin: https://example.com^" ^
  -H ^"sec-ch-ua: ^\^"Chromium^\^";v=^\^"141^\^", ^\^"Not?A_Brand^\^";v=^\^"8^\^"^" ^
  -H ^"user-agent: ${CHROME_UA}^" ^
  --data-raw ^"^{^\^"name^\^":^\^"file 100^%^25.zip^\^",^\^"path^\^":^\^"C:^\^\^\^\temp^\^",^\^"who^\^":^\^"it's me^\^"^}^"`;

  const expected = {
    ok: true,
    error: '',
    url: 'https://example.com/api/items?page=2&size=50',
    fileName: '',
    warnings: [],
    request: {
      method: 'POST',
      headers: [
        { name: 'accept', value: 'application/json, text/plain, */*' },
        { name: 'origin', value: 'https://example.com' },
        { name: 'sec-ch-ua', value: '"Chromium";v="141", "Not?A_Brand";v="8"' },
      ],
      cookies: 'sid=abc123; theme=dark',
      userAgent: CHROME_UA,
      referer: '',
      body: { mode: 'json', text: '{"name":"file 100%25.zip","path":"C:\\\\temp","who":"it\'s me"}', contentType: 'application/json' },
    },
  };

  it('parses the current Chrome format (^"...^" arguments, ^ escapes, ^\\^" quotes)', () => {
    expect(parseCurl(current)).toEqual(expected);
  });

  it('gives the same result with CRLF line endings', () => {
    expect(parseCurl(current.replace(/\n/g, '\r\n'))).toEqual(expected);
  });

  it('reads "^" followed by two line breaks as a line break inside a value', () => {
    for (const eol of ['\n', '\r\n']) {
      const r = ok(['curl ^"https://example.com/note^" ^', '  -H ^"content-type: text/plain^" ^', '  --data-raw ^"line1^', '', 'line2^"'].join(eol));
      expect(r.request.body).toEqual({ mode: 'raw', text: 'line1\nline2', contentType: 'text/plain' });
    }
  });

  it('parses the older Chrome format with plain quotes and carets inside them', () => {
    const r = ok(String.raw`curl "https://example.com/dl?id=5^&sig=a^%^2Bb" ^
  -H "accept: */*" ^
  -H "sec-ch-ua: ^\^"Chromium^\^";v=^\^"120^\^"" ^
  -H "x-name: it's" ^
  --data-raw "^{^\^"a^\^":1^}" ^
  --compressed`);
    expect(r.url).toBe('https://example.com/dl?id=5&sig=a%2Bb');
    expect(r.request.headers).toEqual([
      { name: 'accept', value: '*/*' },
      { name: 'sec-ch-ua', value: '"Chromium";v="120"' },
      { name: 'x-name', value: "it's" },
    ]);
    expect(r.request.body).toEqual({ mode: 'json', text: '{"a":1}', contentType: 'application/json' });
    expect(r.request.method).toBe('POST');
  });

  it('parses the legacy format that doubles quotes and wraps % in quotes', () => {
    const r = ok('curl "https://example.com/a"%"20b" -H "sec-ch-ua: ""Chromium"";v=""120""" --data-raw "{""a"":""C:\\\\\\\\x""}"');
    expect(r.url).toBe('https://example.com/a%20b');
    expect(header(r.request.headers, 'sec-ch-ua')?.value).toBe('"Chromium";v="120"');
    expect(r.request.body?.text).toBe('{"a":"C:\\\\x"}');
  });

  it('handles hand-written one-liners: caret escapes and unquoted Windows paths', () => {
    const r = ok(String.raw`curl "https://example.com/get?a=1^&b=2" -o C:\Users\me\Downloads\file.zip`);
    expect(r.url).toBe('https://example.com/get?a=1&b=2');
    expect(r.fileName).toBe('file.zip');
  });
});

describe('parseCurl: PowerShell curl.exe', () => {
  it('parses backtick continuations, backtick escapes, doubled single quotes and \\" for native arguments', () => {
    const r = ok(
      [
        'curl.exe "https://example.com/api/items?page=2&size=50" `',
        '  -X POST `',
        '  -H "Accept: application/json" `',
        '  -H "X-Note: say `"hi`" for `$5" `',
        '  -b "sid=abc123; theme=dark" `',
        '  --data-raw \'{\\"name\\":\\"it\'\'s\\"}\'',
      ].join('\r\n'),
    );
    expect(r.url).toBe('https://example.com/api/items?page=2&size=50');
    expect(r.request.method).toBe('POST');
    expect(r.request.cookies).toBe('sid=abc123; theme=dark');
    expect(r.request.headers).toEqual([
      { name: 'Accept', value: 'application/json' },
      { name: 'X-Note', value: 'say "hi" for $5' },
    ]);
    expect(r.request.body).toEqual({ mode: 'json', text: '{"name":"it\'s"}', contentType: 'application/json' });
  });

  it('parses a one-liner with single-quoted JSON (PowerShell 7) and a backslash path', () => {
    const r = ok(`curl.exe -d '{"a":1}' -o "C:\\dl\\out.json" https://example.com/x`);
    expect(r.request.body?.text).toBe('{"a":1}');
    expect(r.fileName).toBe('out.json');
    expect(r.url).toBe('https://example.com/x');
  });

  it('explains that Invoke-WebRequest is not curl', () => {
    const r = parseCurl('Invoke-WebRequest -UseBasicParsing -Uri "https://example.com/" -Headers @{ "accept"="*/*" }');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Invoke-WebRequest/);
  });
});

describe('parseCurl: shell syntax', () => {
  it.each([
    ['bare url', 'curl https://example.com/file.zip', 'https://example.com/file.zip'],
    ['prompt and path', '$ /usr/bin/curl https://example.com/file.zip', 'https://example.com/file.zip'],
    ['windows binary path', '"C:\\Windows\\System32\\curl.exe" https://example.com/file.zip', 'https://example.com/file.zip'],
    ['--url', 'curl -s --url https://example.com/a', 'https://example.com/a'],
    ['no scheme defaults to http like curl', 'curl example.com/file.zip', 'http://example.com/file.zip'],
    ['double quotes with escapes', 'curl "https://example.com/?a=1&b=\\"x\\"&c=\\$5"', 'https://example.com/?a=1&b="x"&c=$5'],
    ['unquoted backslash escapes', 'curl https://example.com/a\\?x=1\\&y=2', 'https://example.com/a?x=1&y=2'],
    ['adjacent quoted pieces', "curl 'https://example.com/it'\\''s'\"/x y\"", "https://example.com/it's/x y"],
    ['trailing blanks after a continuation', "curl \\  \n  -s \\\t\r\n 'https://example.com/z'", 'https://example.com/z'],
    ['unquoted line breaks between arguments', "curl\n  -s\n  'https://example.com/n'", 'https://example.com/n'],
    ['options after the url', "curl 'https://example.com/late' -L --max-time 5", 'https://example.com/late'],
    ['everything after -- is a url', 'curl -s -- https://example.com/dash', 'https://example.com/dash'],
    ['magnet links keep their scheme', "curl 'magnet:?xt=urn:btih:abcdef'", 'magnet:?xt=urn:btih:abcdef'],
  ])('%s', (_name, text, url) => {
    expect(ok(text).url).toBe(url);
  });

  it("supports the ANSI-C escapes of $'...'", () => {
    const r = ok(String.raw`curl https://example.com/x -H $'X-Raw: tab\there A\x41\u00e9\U0001F600 \101\cA\q \'q\' \"d\" back\\slash'`);
    expect(header(r.request.headers, 'x-raw')?.value).toBe('tab\there AA\u00e9\u{1F600} A\x01\\q \'q\' "d" back\\slash');
  });

  it('uses only the first command of "Copy all as cURL"', () => {
    const bash = ok("curl 'https://a.example/1' -H 'X-A: 1' ;\ncurl 'https://b.example/2' -H 'X-B: 2'");
    expect(bash.url).toBe('https://a.example/1');
    expect(bash.request.headers).toEqual([{ name: 'X-A', value: '1' }]);
    expect(bash.warnings).toEqual([]);
    const cmd = ok('curl ^"https://a.example/1^" ^\r\n  -H ^"X-A: 1^" &\r\ncurl ^"https://b.example/2^"');
    expect(cmd.url).toBe('https://a.example/1');
    expect(cmd.request.headers).toEqual([{ name: 'X-A', value: '1' }]);
  });

  it('stops at --next and reports additional urls', () => {
    expect(ok('curl https://a.example/1 --next -d x=1 https://b.example/2').request.method).toBe('GET');
    expect(ok('curl https://a.example/1 https://b.example/2').warnings).toEqual(['The command has 2 URLs: only the first one is used']);
  });
});

describe('parseCurl: options', () => {
  it.each([
    ['default', 'curl https://e.com/', 'GET'],
    ['-X', 'curl -X delete https://e.com/', 'DELETE'],
    ['-XPOST glued', 'curl -XPOST https://e.com/', 'POST'],
    ['--request', 'curl --request PATCH https://e.com/', 'PATCH'],
    ['data implies POST', 'curl -d a=1 https://e.com/', 'POST'],
    ['empty data still implies POST', "curl -d '' https://e.com/", 'POST'],
    ['-X wins over data', 'curl -d a=1 -X PUT https://e.com/', 'PUT'],
    ['-I', 'curl -I https://e.com/', 'HEAD'],
    ['--head', 'curl --head https://e.com/', 'HEAD'],
    ['-G with data', 'curl -G -d a=1 https://e.com/', 'GET'],
    ['-sSLI cluster', 'curl -sSLI https://e.com/', 'HEAD'],
  ])('method: %s', (_name, text, method) => {
    expect(ok(text).request.method).toBe(method);
  });

  it('routes Cookie, User-Agent and Referer headers to their own fields', () => {
    const r = ok("curl https://e.com/ -H 'COOKIE: a=1; b=2;' -H 'user-agent: UA/1' -H 'Referer: https://ref.example/' -H 'X-Other: yes'");
    expect(r.request.cookies).toBe('a=1; b=2');
    expect(r.request.userAgent).toBe('UA/1');
    expect(r.request.referer).toBe('https://ref.example/');
    expect(r.request.headers).toEqual([{ name: 'X-Other', value: 'yes' }]);
  });

  it('merges -b strings with Cookie headers in command order', () => {
    expect(ok("curl -b 'a=1; b=2' -H 'Cookie: c=3' --cookie 'd=4;' https://e.com/").request.cookies).toBe('a=1; b=2; c=3; d=4');
  });

  it('ignores a cookie file without failing', () => {
    const r = parseCurl('curl -b cookies.txt https://e.com/');
    expect(r.ok).toBe(true);
    expect(r.error).toBe('');
    expect(r.request.cookies).toBe('');
    expect(r.warnings).toEqual(['Cookies from the file cookies.txt were not read']);
  });

  it('reads -A and -e, dropping the ";auto" suffix of the referer', () => {
    const r = ok("curl -A 'Agent/2.0' -e 'https://ref.example/page;auto' https://e.com/");
    expect(r.request.userAgent).toBe('Agent/2.0');
    expect(r.request.referer).toBe('https://ref.example/page');
    expect(ok("curl --user-agent 'Agent/3.0' --referer https://r.example/ https://e.com/").request).toMatchObject({ userAgent: 'Agent/3.0', referer: 'https://r.example/' });
  });

  it('handles the special header forms of curl', () => {
    const r = ok("curl https://e.com/ -H 'X-Empty;' -H 'Accept:' -H 'X-Spaces:   padded value  ' -H 'X-Colon: a:b:c' -H 'no-colon' -H @headers.txt");
    expect(r.request.headers).toEqual([
      { name: 'X-Empty', value: '' },
      { name: 'X-Spaces', value: 'padded value' },
      { name: 'X-Colon', value: 'a:b:c' },
    ]);
    expect(r.warnings).toEqual(['Headers from the file headers.txt were not read']);
  });

  it('switches off headers that would break a download and keeps them in the list', () => {
    const r = ok(`curl https://e.com/v.mp4 -H 'Range: bytes=0-' -H 'If-None-Match: "abc"' -H 'If-Modified-Since: Tue, 01 Jan 2030 00:00:00 GMT' -H 'If-Range: "abc"' -H 'accept-encoding: gzip' -H 'Accept: */*'`);
    expect(r.request.headers).toEqual([
      { name: 'Range', value: 'bytes=0-', enabled: false },
      { name: 'If-None-Match', value: '"abc"', enabled: false },
      { name: 'If-Modified-Since', value: 'Tue, 01 Jan 2030 00:00:00 GMT', enabled: false },
      { name: 'If-Range', value: '"abc"', enabled: false },
      { name: 'accept-encoding', value: 'gzip', enabled: false },
      { name: 'Accept', value: '*/*' },
    ]);
  });

  it.each([
    ['form by default', 'curl -d a=1 -d b=2 --data-raw c=3 https://e.com/', { mode: 'form', text: 'a=1&b=2&c=3', contentType: 'application/x-www-form-urlencoded' }],
    [
      'explicit urlencoded type',
      "curl -H 'Content-Type: application/x-www-form-urlencoded; charset=UTF-8' --data-ascii 'a=1&b=2' https://e.com/",
      { mode: 'form', text: 'a=1&b=2', contentType: 'application/x-www-form-urlencoded; charset=UTF-8' },
    ],
    ['json detected from the text', `curl -d '{"a":[1,2]}' https://e.com/`, { mode: 'json', text: '{"a":[1,2]}', contentType: 'application/json' }],
    ['json array', `curl --data-binary '[1,2,3]' https://e.com/`, { mode: 'json', text: '[1,2,3]', contentType: 'application/json' }],
    [
      'json text keeps a foreign content type',
      `curl -H 'content-type: text/plain;charset=UTF-8' --data-raw '{"a":1}' https://e.com/`,
      { mode: 'json', text: '{"a":1}', contentType: 'text/plain;charset=UTF-8' },
    ],
    ['other content types are raw', "curl -H 'Content-Type: text/xml' --data-binary '<a/>' https://e.com/", { mode: 'raw', text: '<a/>', contentType: 'text/xml' }],
    ['a bare number is not json', 'curl -d 12345 https://e.com/', { mode: 'form', text: '12345', contentType: 'application/x-www-form-urlencoded' }],
    ['broken json is not json', `curl -d '{"a":' https://e.com/`, { mode: 'form', text: '{"a":', contentType: 'application/x-www-form-urlencoded' }],
    ['--data-raw keeps a leading @', "curl --data-raw '@not-a-file' https://e.com/", { mode: 'form', text: '@not-a-file', contentType: 'application/x-www-form-urlencoded' }],
    ['empty data', "curl -d '' https://e.com/", { mode: 'none', text: '', contentType: '' }],
  ])('body: %s', (_name, text, body) => {
    const r = ok(text);
    expect(r.request.body).toEqual(body);
    expect(header(r.request.headers, 'content-type')).toBeUndefined();
  });

  it('url-encodes --data-urlencode like curl does', () => {
    const r = ok("curl --data-urlencode 'q=hello world&more' --data-urlencode 'plain text!' --data-urlencode '=a=b' --data-urlencode 'name@file.txt' https://e.com/");
    expect(r.request.body?.text).toBe('q=hello+world%26more&plain+text%21&a%3Db');
    expect(r.warnings).toEqual(['Request data from the file file.txt was not read']);
  });

  it('--json sets the body, the content type and an Accept header', () => {
    const r = ok(`curl --json '{"a":1}' https://e.com/api`);
    expect(r.request.method).toBe('POST');
    expect(r.request.body).toEqual({ mode: 'json', text: '{"a":1}', contentType: 'application/json' });
    expect(r.request.headers).toEqual([{ name: 'Accept', value: 'application/json' }]);
    const custom = ok(`curl --json '{"a":1}' -H 'Accept: text/plain' -H 'Content-Type: application/vnd.api+json' https://e.com/api`);
    expect(custom.request.body?.contentType).toBe('application/vnd.api+json');
    expect(custom.request.headers).toEqual([{ name: 'Accept', value: 'text/plain' }]);
  });

  it('cannot read data files: the request stays a POST and a warning is given', () => {
    const r = ok('curl -d @body.json https://e.com/');
    expect(r.request.method).toBe('POST');
    expect(r.request.body?.mode).toBe('none');
    expect(r.warnings).toEqual(['Request data from the file body.json was not read']);
    expect(ok("curl -F 'file=@a.bin' -F name=x https://e.com/").warnings).toEqual(['Multipart form data (-F) is not supported and was dropped']);
  });

  it.each([
    ['appends to a url without query', 'curl -G -d a=1 -d b=2 https://e.com/search', 'https://e.com/search?a=1&b=2'],
    ['appends to an existing query', "curl --get --data-urlencode 'q=a b' 'https://e.com/search?lang=en'", 'https://e.com/search?lang=en&q=a+b'],
    ['keeps the fragment last', "curl -G -d a=1 'https://e.com/s?x=1#top'", 'https://e.com/s?x=1&a=1#top'],
    ['no data, nothing to move', 'curl -G https://e.com/search', 'https://e.com/search'],
  ])('-G %s', (_name, text, url) => {
    const r = ok(text);
    expect(r.url).toBe(url);
    expect(r.request.method).toBe('GET');
    expect(r.request.body).toEqual({ mode: 'none', text: '', contentType: '' });
  });

  it('keeps the content type header when -G moves the data away', () => {
    expect(ok("curl -G -d a=1 -H 'Content-Type: text/plain' https://e.com/").request.headers).toEqual([{ name: 'Content-Type', value: 'text/plain' }]);
  });

  it('turns -u into a Basic Authorization header (UTF-8)', () => {
    expect(header(ok('curl -u user:pa55 https://e.com/').request.headers, 'authorization')?.value).toBe(`Basic ${Buffer.from('user:pa55').toString('base64')}`);
    expect(header(ok('curl --user alone https://e.com/').request.headers, 'authorization')?.value).toBe(`Basic ${Buffer.from('alone:').toString('base64')}`);
    expect(header(ok("curl -u 'jürgen:pässwörd€' https://e.com/").request.headers, 'authorization')?.value).toBe(`Basic ${Buffer.from('jürgen:pässwörd€', 'utf8').toString('base64')}`);
    // An explicit header wins.
    expect(ok("curl -u user:pw -H 'Authorization: Bearer t0ken' https://e.com/").request.headers).toEqual([{ name: 'Authorization', value: 'Bearer t0ken' }]);
  });

  it('maps -x, -k and --location-trusted, and leaves those fields out otherwise', () => {
    expect(ok('curl -x proxy.local:3128 -k https://e.com/').request).toMatchObject({ proxy: 'http://proxy.local:3128', insecureTls: true });
    expect(ok('curl --proxy socks5://127.0.0.1:1080 --insecure https://e.com/').request).toMatchObject({ proxy: 'socks5://127.0.0.1:1080', insecureTls: true });
    expect(ok("curl -x '' https://e.com/").request.proxy).toBe('direct');
    expect(ok('curl --location-trusted https://e.com/').request.forwardAuthOnRedirect).toBe(true);
    const plain = ok('curl -L https://e.com/').request;
    expect(Object.keys(plain).sort()).toEqual(['body', 'cookies', 'headers', 'method', 'referer', 'userAgent']);
  });

  it.each([
    ['-o name', 'curl -o out.bin https://e.com/file.zip', 'out.bin'],
    ['-o posix path', 'curl -o /tmp/dl/out.bin https://e.com/file.zip', 'out.bin'],
    ['-o windows path', 'curl -o "C:\\\\dl\\\\my file.bin" https://e.com/file.zip', 'my file.bin'],
    ['-oNAME glued', 'curl -sLoout.bin https://e.com/file.zip', 'out.bin'],
    ['--output', 'curl --output "a b.zip" https://e.com/file.zip', 'a b.zip'],
    ['-o - is stdout', 'curl -o - https://e.com/file.zip', ''],
    ['-o /dev/null', 'curl -o /dev/null https://e.com/file.zip', ''],
    ['-O takes the name from the url', 'curl -O https://e.com/dir/My%20File.zip?x=1', 'My File.zip'],
    ['-LO cluster', 'curl -LO https://e.com/a/b.tar.gz', 'b.tar.gz'],
    ['-O without a path', 'curl -O https://e.com/', ''],
    ['-o wins over -O', 'curl -O -o named.bin https://e.com/file.zip', 'named.bin'],
    ['no output option', 'curl https://e.com/file.zip', ''],
  ])('file name: %s', (_name, text, fileName) => {
    expect(ok(text).fileName).toBe(fileName);
  });

  it('skips unknown options together with their value', () => {
    const r = ok(
      "curl --retry 3 --connect-timeout 10 -m 60 --cacert ca.pem -w '%{http_code}' --resolve e.com:443:1.2.3.4 --http2 --fail --no-buffer -# -C - -H 'A: b' https://e.com/x --limit-rate 1M -r 0-99",
    );
    expect(r.url).toBe('https://e.com/x');
    expect(r.request.headers).toEqual([{ name: 'A', value: 'b' }]);
    expect(r.request.method).toBe('GET');
    expect(r.warnings).toEqual([]);
  });
});

describe('parseCurl: errors', () => {
  it.each([
    ['empty', '', /Nothing to parse/],
    ['blank', '  \n ', /Nothing to parse/],
    ['another tool', 'wget https://example.com/file.zip', /Not a curl command/],
    ['just a url', 'https://example.com/file.zip', /Not a curl command/],
    ['no url', 'curl -s -L', /No URL/],
    ['missing value', "curl https://example.com/ -H", /Option -H has no value/],
    ['missing long value', 'curl https://example.com/ --data-raw', /Option --data-raw has no value/],
    ['unterminated single quote', "curl 'https://example.com/", /Unterminated single quote/],
    ['unterminated double quote', 'curl "https://example.com/ -H "a: b"', /Unterminated double quote/],
    ['unterminated ansi-c string', "curl https://example.com/ -d $'abc", /Unterminated \$'\.\.\.' string/],
    ['invalid url', "curl 'http://exa mple.com/'", /Invalid URL/],
  ])('%s', (_name, text, error) => {
    const r = parseCurl(text);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(error);
    expect(r).toMatchObject({ url: '', request: {}, fileName: '', warnings: [] });
  });
});
