import type { HeaderPair } from './types';

const TOKEN = "[!#$%&'*+\\-.^_`|~0-9A-Za-z]+";
const NAME_RE = new RegExp(`^${TOKEN}$`);
/** "Name:" alone on a line (HTTP/2 pseudo headers look like ":authority:"). */
const NAME_ONLY_RE = new RegExp(`^(:?${TOKEN})\\s*:$`);
const INLINE_RE = new RegExp(`^(:?${TOKEN})\\s*:\\s*(.*)$`);
const TABBED_RE = new RegExp(`^(:?${TOKEN})\\t+(.*)$`);
const REQUEST_LINE_RE = /^(?:[A-Z]+ \S+ HTTP\/\d|HTTP\/\d)/;

/**
 * Headers that describe one connection or one message body. Every client sets them itself;
 * a value copied from another request (a stale Content-Length, "Connection: Keep-Alive") is
 * at best ignored and at worst makes the request fail, so the engines never send them as typed.
 */
export const TRANSPORT_HEADERS: ReadonlySet<string> = new Set([
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-connection',
  'upgrade',
  'expect',
  'te',
  'trailer',
]);

/** True for a name that can be sent as an HTTP header (pseudo headers such as ":path" cannot). */
export function isHeaderName(name: string): boolean {
  return NAME_RE.test(name);
}

function pair(name: string, value: string): HeaderPair {
  return { name, value: value.trim(), enabled: true };
}

/** Name on one line, its value on the next. Returns null when the text is not laid out like that. */
function parseAlternating(lines: string[]): HeaderPair[] | null {
  const out: HeaderPair[] = [];
  let pairs = 0;
  for (let i = 0; i < lines.length; ) {
    const m = NAME_ONLY_RE.exec(lines[i]);
    if (!m) return null;
    const next = lines[i + 1];
    if (next !== undefined && !NAME_ONLY_RE.test(next)) {
      out.push(pair(m[1], next));
      pairs++;
      i += 2;
    } else {
      // No value line before the next name: the header is empty.
      out.push(pair(m[1], ''));
      i += 1;
    }
  }
  return pairs ? out : null;
}

function parseInline(lines: string[]): HeaderPair[] {
  const out: HeaderPair[] = [];
  for (const line of lines) {
    const m = INLINE_RE.exec(line) ?? TABBED_RE.exec(line);
    if (!m) continue;
    // A bare link is not a header called "https".
    if (/^(?:https?|ftp|wss?)$/i.test(m[1]) && m[2].startsWith('//')) continue;
    out.push(pair(m[1], m[2]));
  }
  return out;
}

/**
 * Turns pasted text into request headers. Understands the layouts that browsers and tools copy:
 *
 *   Name: value          one header per line (raw requests, curl -v, Firefox)
 *   Name:                the name on one line and the value on the next
 *   value                (Chrome's Headers pane, okhttp logs)
 *   Name<TAB>value       table cells
 *
 * Request and status lines, blank lines and HTTP/2 pseudo headers (":method") are dropped.
 * Returns an empty list when the text does not contain headers.
 */
export function parseHeaderText(text: string): HeaderPair[] {
  const lines = (text || '')
    .split(/\r\n|\r|\n/)
    // Keep tabs inside a line: they separate name and value in table copies.
    .map((l) => l.replace(/^[ \t]+|[ \t]+$/g, '').replace(/^[<>] +/, ''))
    .filter((l) => l && !REQUEST_LINE_RE.test(l));
  if (!lines.length) return [];
  const found = parseAlternating(lines) ?? parseInline(lines);
  return found.filter((h) => isHeaderName(h.name));
}

/**
 * Adds headers to a list. A header that is already there under the same name (in any case) is
 * replaced, so pasting a fresh copy of a request updates the old values instead of doubling them.
 * Rows that are completely empty are dropped.
 */
export function mergeHeaders(existing: HeaderPair[], added: HeaderPair[]): HeaderPair[] {
  const names = new Set(added.map((h) => h.name.trim().toLowerCase()));
  const kept = existing.filter((h) => (h.name.trim() || h.value.trim()) && !names.has(h.name.trim().toLowerCase()));
  return [...kept, ...added];
}
