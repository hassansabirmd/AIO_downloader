// Parser for "Copy as cURL" commands (bash, cmd and PowerShell curl.exe flavours).
// Shared by main and renderer: no Node/Electron imports.

import type { CurlParseResult, HeaderPair, RequestBody, RequestOptions } from './types';
import { fileNameFromUrl, sanitizeFileName } from './util';

export interface CurlParseDetails extends CurlParseResult {
  /** Parts of the command that were understood but could not be carried over (files, multipart forms ...). */
  warnings: string[];
}

interface Token {
  value: string;
  quoted: boolean;
}

interface Tokenized {
  tokens: Token[];
  error: string;
}

type Flavor = 'bash' | 'cmd' | 'powershell';

// ---------------------------------------------------------------- tokenizers

function isSpace(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v';
}

/** Index after the line break at `at`, or -1 when there is none. */
function lineBreakAt(text: string, at: number): number {
  if (text[at] === '\r' && text[at + 1] === '\n') return at + 2;
  if (text[at] === '\n') return at + 1;
  return -1;
}

/** Like lineBreakAt, but blanks may precede the line break: trailing blanks are a common copy/paste artefact. */
function lineBreakAfter(text: string, from: number): number {
  let j = from;
  while (text[j] === ' ' || text[j] === '\t') j++;
  return lineBreakAt(text, j);
}

class TokenSink {
  readonly tokens: Token[] = [];
  private cur = '';
  private has = false;
  private quoted = false;

  add(text: string): void {
    this.cur += text;
    this.has = true;
  }

  addQuoted(text: string): void {
    this.cur += text;
    this.has = true;
    this.quoted = true;
  }

  flush(): void {
    if (this.has) this.tokens.push({ value: this.cur, quoted: this.quoted });
    this.cur = '';
    this.has = false;
    this.quoted = false;
  }
}

function readHex(text: string, from: number, max: number): { code: number; length: number } {
  let j = from;
  while (j < text.length && j - from < max && /[0-9a-fA-F]/.test(text[j])) j++;
  return { code: j > from ? parseInt(text.slice(from, j), 16) : -1, length: j - from };
}

function fromCode(code: number): string {
  return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
}

/** Reads the body of a bash $'...' string starting after the opening quote. */
function readAnsiC(text: string, from: number): { value: string; end: number } | null {
  const simple: Record<string, string> = {
    n: '\n',
    r: '\r',
    t: '\t',
    a: '\x07',
    b: '\b',
    e: '\x1b',
    E: '\x1b',
    f: '\f',
    v: '\v',
    '\\': '\\',
    "'": "'",
    '"': '"',
    '?': '?',
  };
  let out = '';
  let i = from;
  while (i < text.length) {
    const c = text[i];
    if (c === "'") return { value: out, end: i + 1 };
    if (c !== '\\') {
      out += c;
      i++;
      continue;
    }
    const e = text[i + 1];
    if (e === undefined) return null;
    i += 2;
    if (e in simple) out += simple[e];
    else if (e === 'x' || e === 'u' || e === 'U') {
      const hex = readHex(text, i, e === 'x' ? 2 : e === 'u' ? 4 : 8);
      if (hex.length === 0) out += `\\${e}`;
      else out += fromCode(hex.code);
      i += hex.length;
    } else if (e >= '0' && e <= '7') {
      let j = i;
      while (j < text.length && j - i < 2 && text[j] >= '0' && text[j] <= '7') j++;
      out += String.fromCharCode(parseInt(e + text.slice(i, j), 8) & 0xff);
      i = j;
    } else if (e === 'c' && i < text.length) {
      out += String.fromCharCode(text.charCodeAt(i) & 0x1f);
      i++;
    } else out += `\\${e}`;
  }
  return null;
}

function tokenizeBash(text: string): Tokenized {
  const sink = new TokenSink();
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (isSpace(c)) {
      sink.flush();
      i++;
    } else if (c === '\\') {
      const cont = lineBreakAfter(text, i + 1);
      if (cont !== -1) i = cont;
      else if (i + 1 < n) {
        sink.add(text[i + 1]);
        i += 2;
      } else i++;
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end === -1) return { tokens: sink.tokens, error: 'Unterminated single quote' };
      sink.addQuoted(text.slice(i + 1, end));
      i = end + 1;
    } else if (c === '$' && text[i + 1] === "'") {
      const res = readAnsiC(text, i + 2);
      if (!res) return { tokens: sink.tokens, error: "Unterminated $'...' string" };
      sink.addQuoted(res.value);
      i = res.end;
    } else if (c === '"' || (c === '$' && text[i + 1] === '"')) {
      i += c === '$' ? 2 : 1;
      let buf = '';
      let closed = false;
      while (i < n) {
        const d = text[i];
        if (d === '"') {
          closed = true;
          i++;
          break;
        }
        if (d === '\\' && i + 1 < n) {
          const e = text[i + 1];
          if (e === '"' || e === '\\' || e === '$' || e === '`') {
            buf += e;
            i += 2;
            continue;
          }
          if (e === '\n') {
            i += 2;
            continue;
          }
          if (e === '\r' && text[i + 2] === '\n') {
            i += 3;
            continue;
          }
        }
        buf += d;
        i++;
      }
      if (!closed) return { tokens: sink.tokens, error: 'Unterminated double quote' };
      sink.addQuoted(buf);
    } else {
      sink.add(c);
      i++;
    }
  }
  sink.flush();
  return { tokens: sink.tokens, error: '' };
}

/**
 * cmd.exe flavour. Two passes like the real thing: first the shell's caret escapes, then the
 * MS C runtime argument rules (\" and "" for quotes). Carets are honoured inside quotes too:
 * that is not what cmd does, but it is what DevTools emits ("...^&...").
 */
function tokenizeCmd(text: string): Tokenized {
  let flat = '';
  const literalBreaks = new Set<number>();
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c !== '^') {
      flat += c;
      continue;
    }
    const first = lineBreakAt(text, i + 1);
    const second = first === -1 ? -1 : lineBreakAt(text, first);
    if (second !== -1) {
      // "^" + two line breaks is DevTools' encoding of a newline inside a value.
      literalBreaks.add(flat.length);
      flat += '\n';
      i = second - 1;
      continue;
    }
    const cont = lineBreakAfter(text, i + 1);
    if (cont !== -1) {
      i = cont - 1;
      continue;
    }
    if (i + 1 < text.length) flat += text[++i];
  }

  const sink = new TokenSink();
  const n = flat.length;
  let inQuote = false;
  let i = 0;
  while (i < n) {
    const c = flat[i];
    if (c === '\\') {
      let run = 0;
      while (flat[i + run] === '\\') run++;
      if (flat[i + run] === '"') {
        sink.add('\\'.repeat(Math.floor(run / 2)));
        i += run;
        if (run % 2 === 1) {
          sink.add('"');
          i++;
        }
      } else {
        // DevTools doubles every backslash; outside quotes they are kept as typed (paths).
        sink.add('\\'.repeat(inQuote ? Math.ceil(run / 2) : run));
        i += run;
      }
    } else if (c === '"') {
      if (inQuote && flat[i + 1] === '"') {
        sink.addQuoted('"');
        i += 2;
      } else {
        inQuote = !inQuote;
        sink.addQuoted('');
        i++;
      }
    } else if (!inQuote && isSpace(c) && !literalBreaks.has(i)) {
      sink.flush();
      i++;
    } else {
      sink.add(c);
      i++;
    }
  }
  if (inQuote) return { tokens: sink.tokens, error: 'Unterminated double quote' };
  sink.flush();
  return { tokens: sink.tokens, error: '' };
}

function tokenizePowerShell(text: string): Tokenized {
  const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', '0': '\0', a: '\x07', b: '\b', e: '\x1b', f: '\f', v: '\v' };
  const sink = new TokenSink();
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (isSpace(c)) {
      sink.flush();
      i++;
    } else if (c === '`') {
      const cont = lineBreakAfter(text, i + 1);
      if (cont !== -1) i = cont;
      else if (i + 1 < n) {
        sink.add(text[i + 1]);
        i += 2;
      } else i++;
    } else if (c === "'") {
      let buf = '';
      let closed = false;
      i++;
      while (i < n) {
        if (text[i] === "'") {
          if (text[i + 1] === "'") {
            buf += "'";
            i += 2;
            continue;
          }
          closed = true;
          i++;
          break;
        }
        buf += text[i++];
      }
      if (!closed) return { tokens: sink.tokens, error: 'Unterminated single quote' };
      sink.addQuoted(buf);
    } else if (c === '"') {
      let buf = '';
      let closed = false;
      i++;
      while (i < n) {
        const d = text[i];
        if (d === '`' && i + 1 < n) {
          const e = text[i + 1];
          buf += e in escapes ? escapes[e] : e;
          i += 2;
        } else if (d === '"') {
          if (text[i + 1] === '"') {
            buf += '"';
            i += 2;
            continue;
          }
          closed = true;
          i++;
          break;
        } else {
          buf += d;
          i++;
        }
      }
      if (!closed) return { tokens: sink.tokens, error: 'Unterminated double quote' };
      sink.addQuoted(buf);
    } else {
      sink.add(c);
      i++;
    }
  }
  sink.flush();
  // Windows PowerShell passes embedded quotes to native programs only when written as \".
  for (const t of sink.tokens) t.value = t.value.replace(/\\"/g, '"');
  return { tokens: sink.tokens, error: '' };
}

/** True when a single quote opens an argument outside of double quotes (POSIX shell quoting). */
function hasShellSingleQuotes(text: string): boolean {
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === '"') inDouble = !inDouble;
    else if (c === "'" && !inDouble) {
      const prev = text[i - 1];
      if (i === 0 || isSpace(prev) || prev === '$' || prev === '=') return true;
    }
  }
  return false;
}

function detectFlavor(text: string): Flavor {
  // Line continuations are the strongest hint.
  if (/\\[ \t]*\r?\n/.test(text)) return 'bash';
  if (/\^[ \t]*\r?\n/.test(text)) return 'cmd';
  if (/`[ \t]*\r?\n/.test(text)) return 'powershell';
  // DevTools (cmd) wraps every argument in ^"...^".
  if (/(^|\s)\^"/.test(text)) return 'cmd';
  const strayCaret = /\^[^A-Za-z0-9\s]/.test(text);
  if (/^\s*(?:&\s*)?["']?[^\s"']*curl\.exe/i.test(text)) return strayCaret ? 'cmd' : 'powershell';
  if (hasShellSingleQuotes(text)) return 'bash';
  // Doubled quotes inside a value and unquoted drive paths only make sense for cmd.
  if (strayCaret || /""[^\s"]|[^\s"]""/.test(text) || /(^|\s)[A-Za-z]:\\/.test(text)) return 'cmd';
  return 'bash';
}

function tokenize(text: string): Tokenized {
  const flavor = detectFlavor(text);
  const res = flavor === 'cmd' ? tokenizeCmd(text) : flavor === 'powershell' ? tokenizePowerShell(text) : tokenizeBash(text);
  let tokens = res.tokens;
  // Shell prompt or PowerShell call operator in front of the command.
  while (tokens.length && !tokens[0].quoted && /^[$>%#&]$/.test(tokens[0].value)) tokens = tokens.slice(1);
  // "Copy all as cURL" chains several commands: only the first one is used.
  const stop = tokens.findIndex((t) => !t.quoted && /^(;|&|&&|\||\|\|)$/.test(t.value));
  if (stop !== -1) tokens = tokens.slice(0, stop);
  return { tokens, error: res.error };
}

// ---------------------------------------------------------------- options

const SHORT_WITH_VALUE: Record<string, string> = {
  A: 'user-agent',
  b: 'cookie',
  c: 'cookie-jar',
  C: 'continue-at',
  d: 'data',
  D: 'dump-header',
  e: 'referer',
  E: 'cert',
  F: 'form',
  H: 'header',
  K: 'config',
  m: 'max-time',
  o: 'output',
  P: 'ftp-port',
  Q: 'quote',
  r: 'range',
  t: 'telnet-option',
  T: 'upload-file',
  u: 'user',
  U: 'proxy-user',
  w: 'write-out',
  x: 'proxy',
  X: 'request',
  y: 'speed-time',
  Y: 'speed-limit',
  z: 'time-cond',
};

const SHORT_FLAGS: Record<string, string> = { G: 'get', I: 'head', k: 'insecure', O: 'remote-name' };

/** Long options that consume the next argument. Anything not listed is treated as a switch. */
const LONG_WITH_VALUE = new Set(
  (
    'abstract-unix-socket alt-svc aws-sigv4 cacert capath cert cert-type ciphers config connect-timeout connect-to ' +
    'continue-at cookie cookie-jar create-file-mode crlfile curves data data-ascii data-binary data-raw data-urlencode ' +
    'delegation dns-interface dns-ipv4-addr dns-ipv6-addr dns-servers doh-url dump-header ech egd-file engine ' +
    'etag-compare etag-save expect100-timeout form form-string ftp-account ftp-alternative-to-user ftp-method ftp-port ' +
    'ftp-ssl-ccc-mode happy-eyeballs-timeout-ms haproxy-clientip header hostpubmd5 hostpubsha256 hsts interface ip-tos ' +
    'ipfs-gateway json keepalive-cnt keepalive-time key key-type krb libcurl limit-rate local-port login-options ' +
    'mail-auth mail-from mail-rcpt max-filesize max-redirs max-time netrc-file noproxy oauth2-bearer output output-dir ' +
    'parallel-max pass pinnedpubkey preproxy proto proto-default proto-redir proxy proxy-cacert proxy-capath proxy-cert ' +
    'proxy-cert-type proxy-ciphers proxy-crlfile proxy-header proxy-key proxy-key-type proxy-pass proxy-pinnedpubkey ' +
    'proxy-service-name proxy-tls13-ciphers proxy-tlsauthtype proxy-tlspassword proxy-tlsuser proxy-user proxy1.0 ' +
    'pubkey quote random-file range rate referer request request-target resolve retry retry-delay retry-max-time ' +
    'sasl-authzid service-name socks4 socks4a socks5 socks5-gssapi-service socks5-hostname speed-limit speed-time ' +
    'stderr telnet-option tftp-blksize time-cond tls-max tls13-ciphers tlsauthtype tlspassword tlsuser trace ' +
    'trace-ascii trace-config unix-socket upload-file url url-query user user-agent variable vlan-priority write-out'
  ).split(' '),
);

/** Headers a browser sends that defeat a download manager: kept in the list, switched off. */
const DISABLED_HEADERS = new Set(['accept-encoding', 'if-none-match', 'if-modified-since', 'if-range', 'range']);

const FORM_TYPE = 'application/x-www-form-urlencoded';
const JSON_TYPE = 'application/json';

function base64Utf8(text: string): string {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const bytes = new TextEncoder().encode(text);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += abc[n >> 18] + abc[(n >> 12) & 63];
    out += i + 1 < bytes.length ? abc[(n >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? abc[n & 63] : '=';
  }
  return out;
}

/** Same escaping as curl's --data-urlencode: RFC 3986 unreserved characters stay, a space becomes "+". */
function curlEscape(text: string): string {
  let enc: string;
  try {
    enc = encodeURIComponent(text);
  } catch {
    return text;
  }
  return enc.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).replace(/%20/g, '+');
}

function looksLikeJson(text: string): boolean {
  const t = text.trim();
  if (!((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']')))) return false;
  try {
    JSON.parse(t);
    return true;
  } catch {
    return false;
  }
}

function hasPathName(url: string): boolean {
  try {
    const p = new URL(url).pathname;
    return p.length > 1 && !p.endsWith('/');
  } catch {
    return false;
  }
}

function fail(error: string): CurlParseDetails {
  return { ok: false, error, url: '', request: {}, fileName: '', warnings: [] };
}

/**
 * Parses a curl command line into the request options of a download task.
 *
 * `request` always carries method, headers, cookies, userAgent, referer and body, so applying it
 * replaces what an earlier paste set; proxy, insecureTls and forwardAuthOnRedirect are present only
 * when the command has the matching option.
 */
export function parseCurl(text: string): CurlParseDetails {
  const input = (text || '').replace(/^﻿/, '').trim();
  if (!input) return fail('Nothing to parse: paste a curl command');

  const { tokens, error: tokenError } = tokenize(input);
  if (!tokens.length || !/(^|[\\/])curl(\.exe)?$/i.test(tokens[0].value)) {
    if (/^\s*(Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b/i.test(input)) {
      return fail('This is a PowerShell Invoke-WebRequest command: use "Copy as cURL" instead');
    }
    return fail('Not a curl command: it has to start with "curl"');
  }
  if (tokenError) return fail(`${tokenError}: the command looks incomplete`);

  const argv = tokens.map((t) => t.value);
  const warnings: string[] = [];
  const urls: string[] = [];
  const headers: HeaderPair[] = [];
  const cookies: string[] = [];
  const data: { text: string; json: boolean }[] = [];
  let method = '';
  let userAgent = '';
  let referer = '';
  let user = null as string | null;
  let proxy = null as string | null;
  let output = '';
  let sawData = false;
  let useGet = false;
  let useHead = false;
  let insecure = false;
  let trusted = false;
  let remoteName = false;

  const addHeader = (raw: string): void => {
    if (raw.startsWith('@')) {
      warnings.push(`Headers from the file ${raw.slice(1)} were not read`);
      return;
    }
    const colon = raw.indexOf(':');
    if (colon <= 0) {
      // "Name;" is curl's way to send a header with an empty value.
      const t = raw.trim();
      if (t.length > 1 && t.endsWith(';') && !t.startsWith(':')) headers.push({ name: t.slice(0, -1).trim(), value: '' });
      return;
    }
    const name = raw.slice(0, colon).trim();
    const value = raw.slice(colon + 1).trim();
    // "Name:" without a value only removes one of curl's own headers.
    if (!name || !value) return;
    const lower = name.toLowerCase();
    if (lower === 'cookie') cookies.push(value.replace(/[;\s]+$/, ''));
    else if (lower === 'user-agent') userAgent = value;
    else if (lower === 'referer') referer = value;
    else if (DISABLED_HEADERS.has(lower)) headers.push({ name, value, enabled: false });
    else headers.push({ name, value });
  };

  const addData = (name: string, value: string): void => {
    sawData = true;
    if (name === 'data-raw') {
      data.push({ text: value, json: false });
    } else if (name === 'data-urlencode') {
      const eq = value.indexOf('=');
      if (eq === -1 && value.includes('@')) warnings.push(`Request data from the file ${value.slice(value.indexOf('@') + 1)} was not read`);
      else if (eq === -1) data.push({ text: curlEscape(value), json: false });
      else data.push({ text: (eq > 0 ? `${value.slice(0, eq)}=` : '') + curlEscape(value.slice(eq + 1)), json: false });
    } else if (value.startsWith('@')) {
      warnings.push(`Request data from the file ${value.slice(1) || '(stdin)'} was not read`);
    } else data.push({ text: value, json: name === 'json' });
  };

  const applyValue = (name: string, value: string): void => {
    switch (name) {
      case 'url':
        urls.push(value);
        break;
      case 'request':
        method = value.trim().toUpperCase();
        break;
      case 'header':
        addHeader(value);
        break;
      case 'cookie': {
        const v = value.trim().replace(/^cookie:\s*/i, '').replace(/[;\s]+$/, '');
        if (v.includes('=')) cookies.push(v);
        else if (v) warnings.push(`Cookies from the file ${v} were not read`);
        break;
      }
      case 'user-agent':
        userAgent = value.trim();
        break;
      case 'referer':
        referer = value.trim().replace(/;auto$/, '');
        break;
      case 'data':
      case 'data-ascii':
      case 'data-binary':
      case 'data-raw':
      case 'data-urlencode':
      case 'json':
        addData(name, value);
        break;
      case 'user':
        user = value;
        break;
      case 'proxy':
        proxy = value.trim();
        break;
      case 'output':
        output = value;
        break;
      case 'form':
      case 'form-string':
        if (!warnings.some((w) => w.startsWith('Multipart'))) warnings.push('Multipart form data (-F) is not supported and was dropped');
        break;
      case 'upload-file':
        warnings.push(`Upload of the file ${value} was dropped`);
        break;
      default:
        break;
    }
  };

  const applyFlag = (name: string): void => {
    if (name === 'get') useGet = true;
    else if (name === 'head') useHead = true;
    else if (name === 'insecure') insecure = true;
    else if (name === 'location-trusted') trusted = true;
    else if (name === 'remote-name' || name === 'remote-name-all') remoteName = true;
  };

  let optionsEnded = false;
  let missing = '';
  scan: for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (optionsEnded || !arg.startsWith('-') || arg === '-') {
      if (arg !== '-') urls.push(arg);
      continue;
    }
    if (arg === '--') {
      optionsEnded = true;
      continue;
    }
    if (arg.startsWith('--')) {
      let name = arg.slice(2);
      let inline: string | undefined;
      const eq = name.indexOf('=');
      if (eq > 0 && LONG_WITH_VALUE.has(name.slice(0, eq))) {
        inline = name.slice(eq + 1);
        name = name.slice(0, eq);
      }
      if (name === 'next') break;
      if (!LONG_WITH_VALUE.has(name)) {
        applyFlag(name);
        continue;
      }
      const value = inline ?? argv[++i];
      if (value === undefined) {
        missing = `--${name}`;
        break;
      }
      applyValue(name, value);
      continue;
    }
    for (let j = 1; j < arg.length; j++) {
      const ch = arg[j];
      if (ch === ':') break scan;
      const name = SHORT_WITH_VALUE[ch];
      if (!name) {
        if (SHORT_FLAGS[ch]) applyFlag(SHORT_FLAGS[ch]);
        continue;
      }
      const rest = arg.slice(j + 1);
      const value = rest !== '' ? rest : argv[++i];
      if (value === undefined) {
        missing = `-${ch}`;
        break scan;
      }
      applyValue(name, value);
      break;
    }
  }
  if (missing) return fail(`Option ${missing} has no value: the command looks incomplete`);

  let url = (urls[0] || '').trim();
  if (!url) return fail('No URL found in the curl command');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url) && !/^magnet:/i.test(url)) url = `http://${url}`;
  if (urls.length > 1) warnings.push(`The command has ${urls.length} URLs: only the first one is used`);

  let bodyText = '';
  for (const part of data) bodyText += bodyText && !part.json ? `&${part.text}` : part.text;
  const usedJsonOption = data.some((d) => d.json);

  if (useGet && bodyText) {
    const hash = url.indexOf('#');
    const base = hash === -1 ? url : url.slice(0, hash);
    const sep = !base.includes('?') ? '?' : /[?&]$/.test(base) ? '' : '&';
    url = base + sep + bodyText + (hash === -1 ? '' : url.slice(hash));
    bodyText = '';
  }

  try {
    new URL(url);
  } catch {
    return fail(`Invalid URL in the curl command: ${url.slice(0, 200)}`);
  }

  const body: RequestBody = { mode: 'none', text: '', contentType: '' };
  if (bodyText) {
    // The body owns its content type: a second copy in the header list would silently win over edits.
    let contentType = '';
    for (let i = headers.length - 1; i >= 0; i--) {
      if (headers[i].name.toLowerCase() !== 'content-type') continue;
      if (!contentType) contentType = headers[i].value;
      headers.splice(i, 1);
    }
    const json = usedJsonOption || looksLikeJson(bodyText);
    const formType = !contentType || contentType.toLowerCase().includes(FORM_TYPE);
    // Form mode re-encodes multi-line text as key=value lines, so it is only safe for one-line data.
    body.mode = json ? 'json' : formType && !/[\r\n]/.test(bodyText) ? 'form' : 'raw';
    body.text = bodyText;
    body.contentType = contentType || (json ? JSON_TYPE : FORM_TYPE);
    if (usedJsonOption && !headers.some((h) => h.name.toLowerCase() === 'accept')) headers.push({ name: 'Accept', value: JSON_TYPE });
  }

  if (user !== null && !headers.some((h) => h.name.toLowerCase() === 'authorization')) {
    headers.push({ name: 'Authorization', value: `Basic ${base64Utf8(user.includes(':') ? user : `${user}:`)}` });
  }

  if (!method) method = useHead ? 'HEAD' : useGet ? 'GET' : sawData ? 'POST' : 'GET';

  const request: Partial<RequestOptions> = {
    method,
    headers,
    cookies: cookies.join('; '),
    userAgent,
    referer,
    body,
  };
  if (proxy !== null) {
    // An empty -x switches the proxy off in curl.
    request.proxy = !proxy ? 'direct' : /^[a-z][a-z0-9+.-]*:\/\//i.test(proxy) ? proxy : `http://${proxy}`;
  }
  if (insecure) request.insecureTls = true;
  if (trusted) request.forwardAuthOnRedirect = true;

  let fileName = '';
  if (output && output !== '-' && !/^(\/dev\/null|nul)$/i.test(output)) {
    fileName = sanitizeFileName(output.split(/[\\/]/).pop() || '', '');
  } else if (remoteName && hasPathName(url)) fileName = fileNameFromUrl(url);

  return { ok: true, error: '', url, request, fileName, warnings };
}
