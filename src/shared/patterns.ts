// Multi-part file sets (file.zip.001, file.part1.rar, file.z01 ...): detection, URL generation and
// grouping without the user writing a regex. Shared by main and renderer: no Node/Electron imports.

import { sanitizeFileName } from './util';

export interface PartPattern {
  /** Stable id: 'num3', 'ext-num', 'part-n', 'rar-part', 'r-ext', 'zip-z', 'alpha', 'dash-num'. */
  id: string;
  /** Shown in a dropdown. */
  label: string;
  example: string;
  /** One line, shown under the dropdown. Says why the pattern is joined the way it is. */
  description: string;
  /** concat = raw slices of one file; extract = real multi-volume archive that has to be unpacked. */
  joinMode: 'concat' | 'extract';
}

export interface PartMatch {
  patternId: string;
  /** Everything of the input in front of the part token. prefix + token + suffix is the input. */
  prefix: string;
  /**
   * Part number. For patterns that spell a number it is that number; for alpha, r-ext and zip-z it
   * is the 1-based volume (aa / .rar / .z01 = 1). The closing .zip of a zip-z set matched on its
   * own has index 0 because its position depends on the other volumes.
   */
  index: number;
  /** Digits (or letters) the token is padded to. */
  width: number;
  /** Everything behind the token, including a query string. */
  suffix: string;
  alphabetic: boolean;
}

export interface PartGroup {
  key: string;
  patternId: string;
  /** Sorted by index. */
  urls: string[];
  indexes: number[];
  /** Part numbers missing from the set. */
  missing: number[];
  joinMode: 'concat' | 'extract';
  outputName: string;
}

export const CUSTOM_PATTERN_ID = 'custom';

const MAX_PARTS = 10_000;
const MAX_DIGITS = 9;

interface Hit {
  /** Token position inside the file name. */
  start: number;
  end: number;
  index: number;
  width: number;
}

interface TokenOptions {
  width: number;
  /** The token is written for the last part of a generated range. */
  last: boolean;
  upper: boolean;
}

interface PatternDef extends PartPattern {
  alphabetic: boolean;
  /** `strict` is used for auto-detection, where look-alikes have to be rejected. */
  find(name: string, strict: boolean): Hit | null;
  /** Token of a part, null when the pattern cannot express it. */
  token(index: number, o: TokenOptions): string | null;
  /** Name of the joined file (concat) or of the archive (extract) from the text around the token. */
  output(before: string, after: string): string;
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, '0');
}

function alphaToIndex(token: string): number {
  let n = 0;
  for (const c of token.toLowerCase()) n = n * 26 + (c.charCodeAt(0) - 97);
  return n;
}

function indexToAlpha(n: number, width: number): string | null {
  if (n < 0 || n >= 26 ** width) return null;
  let s = '';
  let v = n;
  for (let i = 0; i < width; i++) {
    s = String.fromCharCode(97 + (v % 26)) + s;
    v = Math.floor(v / 26);
  }
  return s;
}

/** Hit for a regex whose group 1 is the text before the token and group 2 the token. */
function hitOf(m: RegExpExecArray, index: number, width: number): Hit | null {
  if (!Number.isFinite(index)) return null;
  return { start: m[1].length, end: m[1].length + m[2].length, index, width };
}

function numericHit(m: RegExpExecArray, width?: number): Hit | null {
  const t = m[2];
  if (t.length > MAX_DIGITS) return null;
  return hitOf(m, parseInt(t, 10), width ?? t.length);
}

const dropDot = (before: string): string => before.replace(/\.$/, '');
const numberToken = (index: number, o: TokenOptions): string => pad(index, o.width);
const applyCase = (token: string, o: TokenOptions): string => (o.upper ? token.toUpperCase() : token);

const NUM_EXT_RE = /^(.+\.)(\d+)$/;
// "part" has to start the name or follow a separator; %20 is a space inside a URL.
const PART_RE = /^((?:.*(?:[._ -]|%20))?part[._-]?)(\d+)(\.[A-Za-z0-9]{1,8})?$/i;
const PART_TAIL_RE = /(?:[._ -]|%20)?part[._-]?$/i;
const DASH_RE = /^(.+(?:[-_ (]|%20|%28))(\d+)((?:\)|%29)?\.[A-Za-z0-9]{1,8})$/;
const LETTER_EXT_RE = /\.[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*\.$/;
/** Real two-letter extensions that start with "a". */
const ALPHA_LOOKALIKES = new Set(['ac', 'ai', 'am', 'ar', 'as', 'au']);

const DEFS: PatternDef[] = [
  {
    id: 'num3',
    label: 'file.zip.001, file.zip.002 …',
    example: 'archive.7z.001',
    description:
      'Zero-padded number as the last extension (7-Zip, HJSplit). The parts are raw slices of one file, also for .7z.001 and .zip.001: they are joined back into it and not extracted.',
    joinMode: 'concat',
    alphabetic: false,
    find(name, strict) {
      const m = NUM_EXT_RE.exec(name);
      if (!m) return null;
      const t = m[2];
      if (strict && !((t.length >= 3 && t.length <= 4) || (t.length === 2 && t[0] === '0'))) return null;
      return numericHit(m);
    },
    token: numberToken,
    output: dropDot,
  },
  {
    id: 'ext-num',
    label: 'file.zip.1, file.zip.2 …',
    example: 'backup.zip.1',
    description: 'Plain number without leading zeros after the real extension. Raw slices of one file: joined back into it.',
    joinMode: 'concat',
    alphabetic: false,
    find(name, strict) {
      const m = NUM_EXT_RE.exec(name);
      if (!m) return null;
      const t = m[2];
      if (strict && (t.length > 2 || (t.length > 1 && t[0] === '0') || !LETTER_EXT_RE.test(m[1]))) return null;
      return numericHit(m, 1);
    },
    token: numberToken,
    output: dropDot,
  },
  {
    id: 'part-n',
    label: 'file.part1, file.part2 … / file.part01.ext',
    example: 'video.part1.mp4',
    description: '"partN" at the end of the name or in front of an extension other than .rar. Treated as raw slices and joined in order.',
    joinMode: 'concat',
    alphabetic: false,
    find(name, strict) {
      const m = PART_RE.exec(name);
      if (!m || (strict && /^\.rar$/i.test(m[3] || ''))) return null;
      return numericHit(m);
    },
    token: numberToken,
    output: (before, after) => (before.replace(PART_TAIL_RE, '') || 'part') + after,
  },
  {
    id: 'rar-part',
    label: 'file.part1.rar, file.part2.rar …',
    example: 'movie.part01.rar',
    description: 'Multi-volume RAR. Every volume is an archive with its own headers, so the set is extracted starting at part 1 instead of being joined.',
    joinMode: 'extract',
    alphabetic: false,
    find(name) {
      const m = PART_RE.exec(name);
      if (!m || !/^\.rar$/i.test(m[3] || '')) return null;
      return numericHit(m);
    },
    token: numberToken,
    output: (before) => before.replace(PART_TAIL_RE, '') || 'archive',
  },
  {
    id: 'r-ext',
    label: 'file.rar, file.r00, file.r01 …',
    example: 'movie.r00',
    description: 'Old-style multi-volume RAR: .rar is part 1, .r00 part 2, .r01 part 3 … The set is extracted instead of being joined.',
    joinMode: 'extract',
    alphabetic: false,
    find(name, strict) {
      // After .r99 the series continues with .s00; other letters are only accepted on request.
      const m = (strict ? /^(.+\.)(r\d{2})$/i : /^(.+\.)(rar|[r-z]\d{2})$/i).exec(name);
      if (!m) return null;
      const t = m[2].toLowerCase();
      return hitOf(m, t === 'rar' ? 1 : 2 + (t.charCodeAt(0) - 114) * 100 + parseInt(t.slice(1), 10), 2);
    },
    token(index, o) {
      if (index < 1) return null;
      if (index === 1) return applyCase('rar', o);
      const k = index - 2;
      const letter = 114 + Math.floor(k / 100);
      return letter > 122 ? null : applyCase(String.fromCharCode(letter) + pad(k % 100, 2), o);
    },
    output: dropDot,
  },
  {
    id: 'zip-z',
    label: 'file.z01, file.z02 … file.zip',
    example: 'photos.z01',
    description:
      'Split ZIP (WinZip, zip -s): .z01, .z02 … and the .zip as the last part. The set is extracted because joined volumes are not a valid ZIP. Generated lists end with the .zip.',
    joinMode: 'extract',
    alphabetic: false,
    find(name, strict) {
      const m = (strict ? /^(.+\.)(z\d{2,})$/i : /^(.+\.)(zip|z\d{2,})$/i).exec(name);
      if (!m) return null;
      const t = m[2].toLowerCase();
      if (t === 'zip') return hitOf(m, 0, 2);
      if (t.length - 1 > MAX_DIGITS) return null;
      const index = parseInt(t.slice(1), 10);
      return index < 1 ? null : hitOf(m, index, t.length - 1);
    },
    token(index, o) {
      if (o.last) return applyCase('zip', o);
      return index < 1 ? null : applyCase(`z${pad(index, Math.max(2, o.width))}`, o);
    },
    output: dropDot,
  },
  {
    id: 'alpha',
    label: 'file.aa, file.ab, file.ac …',
    example: 'disk.img.aa',
    description: 'Letter suffixes written by the Unix split command (aa is part 1). Raw slices of one file: joined back into it.',
    joinMode: 'concat',
    alphabetic: true,
    find(name, strict) {
      const m = /^(.+\.)([a-z]{2,3}|[A-Z]{2,3})$/.exec(name);
      if (!m) return null;
      const t = m[2].toLowerCase();
      if (strict && (t.length !== 2 || t[0] !== 'a' || ALPHA_LOOKALIKES.has(t))) return null;
      return hitOf(m, alphaToIndex(t) + 1, t.length);
    },
    token(index, o) {
      const s = indexToAlpha(index - 1, o.width);
      return s === null ? null : applyCase(s, o);
    },
    output: dropDot,
  },
  {
    id: 'dash-num',
    label: 'file-1.ext, file_2.ext, file (3).ext',
    example: 'video-1.mp4',
    description:
      'Number in front of the extension. Such names are often independent files, so link lists are never grouped by this pattern on their own; when selected the parts are joined in order as raw slices.',
    joinMode: 'concat',
    alphabetic: false,
    find(name) {
      const m = DASH_RE.exec(name);
      if (!m) return null;
      const t = m[2];
      return numericHit(m, t.length > 1 && t[0] === '0' ? t.length : 1);
    },
    token: numberToken,
    output: (before, after) => before.replace(/(?:(?: |%20)?(?:\(|%28)|[-_ ]|%20)$/, '') + after.replace(/^(?:\)|%29)/, ''),
  },
];

export const PART_PATTERNS: PartPattern[] = DEFS.map(({ id, label, example, description, joinMode }) => ({ id, label, example, description, joinMode }));

const BY_ID = new Map(DEFS.map((d) => [d.id, d]));
const def = (id: string): PatternDef => BY_ID.get(id) as PatternDef;
/** Most specific first; dash-num is last because nearly every numbered file name fits it. */
const DETECT_ORDER = ['rar-part', 'part-n', 'zip-z', 'r-ext', 'num3', 'ext-num', 'alpha', 'dash-num'].map(def);

// ---------------------------------------------------------------- input handling

interface NameSpan {
  /** File name position inside the input. */
  start: number;
  end: number;
  isUrl: boolean;
}

/** Locates the file name: the last path segment of a URL (query and fragment excluded) or of a path. */
function nameSpan(input: string): NameSpan {
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(input);
  if (!scheme) return { start: Math.max(input.lastIndexOf('/'), input.lastIndexOf('\\')) + 1, end: input.length, isUrl: false };
  const cut = input.slice(scheme[0].length).search(/[?#]/);
  const end = cut === -1 ? input.length : scheme[0].length + cut;
  const pathStart = input.indexOf('/', scheme[0].length);
  if (pathStart === -1 || pathStart >= end) return { start: end, end, isUrl: true };
  return { start: input.lastIndexOf('/', end - 1) + 1, end, isUrl: true };
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function fileNameOf(input: string): string {
  const span = nameSpan(input);
  const name = input.slice(span.start, span.end);
  return span.isUrl ? safeDecode(name) : name;
}

function finishName(raw: string, isUrl: boolean): string {
  return sanitizeFileName(isUrl ? safeDecode(raw) : raw, 'joined');
}

interface Located {
  def: PatternDef | null;
  match: PartMatch;
  /** File name text around the token. */
  before: string;
  after: string;
  token: string;
  /** Input up to the file name (scheme, host, folders). */
  dir: string;
  isUrl: boolean;
}

function locate(input: string, d: PatternDef, strict: boolean): Located | null {
  const span = nameSpan(input);
  const name = input.slice(span.start, span.end);
  if (!name) return null;
  const hit = d.find(name, strict);
  if (!hit) return null;
  return {
    def: d,
    match: {
      patternId: d.id,
      prefix: input.slice(0, span.start + hit.start),
      index: hit.index,
      width: hit.width,
      suffix: input.slice(span.start + hit.end),
      alphabetic: d.alphabetic,
    },
    before: name.slice(0, hit.start),
    after: name.slice(hit.end),
    token: name.slice(hit.start, hit.end),
    dir: input.slice(0, span.start),
    isUrl: span.isUrl,
  };
}

function detect(input: string, patternId?: string): Located | null {
  if (patternId) {
    const d = BY_ID.get(patternId);
    return d ? locate(input, d, false) : null;
  }
  for (const d of DETECT_ORDER) {
    const found = locate(input, d, true);
    if (found) return found;
  }
  return null;
}

const isUpperToken = (token: string): boolean => /[A-Z]/.test(token) && token === token.toUpperCase();

/**
 * Finds the part number in the file name of a URL (or in a bare file name). Without `patternId`
 * the built-in patterns are tried from the most to the least specific.
 */
export function matchPart(urlOrName: string, patternId?: string): PartMatch | null {
  return detect((urlOrName || '').trim(), patternId)?.match ?? null;
}

/**
 * Name of the result of a set: "file.zip.001" → "file.zip" (joined file), "movie.part1.rar" →
 * "movie" (archive that gets extracted). Inputs that are no part give their plain file name.
 */
export function outputNameFor(urlOrName: string, patternId?: string): string {
  const input = (urlOrName || '').trim();
  const found = detect(input, patternId);
  if (!found || !found.def) return sanitizeFileName(fileNameOf(input), 'joined');
  return finishName(found.def.output(found.before, found.after), found.isUrl);
}

// ---------------------------------------------------------------- custom patterns

interface CustomRegex {
  re: RegExp | null;
  error: string;
}

function compileCustom(source: string): CustomRegex {
  let src = (source || '').trim();
  if (!src) return { re: null, error: 'Enter a regular expression with one capture group around the part number' };
  let flags = 'd';
  const literal = /^\/(.+)\/([a-z]*)$/s.exec(src);
  if (literal) {
    src = literal[1];
    for (const f of literal[2]) if ('imsu'.includes(f) && !flags.includes(f)) flags += f;
  }
  let groups: number;
  let re: RegExp;
  try {
    re = new RegExp(src, flags);
    groups = (new RegExp(`${src}|`, flags.replace('d', '')).exec('') as RegExpExecArray).length - 1;
  } catch (err) {
    return { re: null, error: `Invalid regular expression: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (groups !== 1) return { re: null, error: `The regular expression needs exactly one capture group around the part number (found ${groups})` };
  return { re, error: '' };
}

function locateCustom(input: string, re: RegExp): Located | null {
  const m = re.exec(input);
  const range = m?.indices?.[1];
  if (!m || !range) return null;
  const token = m[1];
  let index: number;
  let width: number;
  let alphabetic = false;
  if (/^\d+$/.test(token) && token.length <= MAX_DIGITS) {
    index = parseInt(token, 10);
    width = token.length > 1 && token[0] === '0' ? token.length : 1;
  } else if (/^([a-z]+|[A-Z]+)$/.test(token) && token.length <= 4) {
    index = alphaToIndex(token) + 1;
    width = token.length;
    alphabetic = true;
  } else return null;
  const span = nameSpan(input);
  const inName = range[0] >= span.start && range[1] <= span.end;
  return {
    def: null,
    match: { patternId: CUSTOM_PATTERN_ID, prefix: input.slice(0, range[0]), index, width, suffix: input.slice(range[1]), alphabetic },
    before: inName ? input.slice(span.start, range[0]) : input.slice(span.start, span.end),
    after: inName ? input.slice(range[1], span.end) : '',
    token,
    dir: input.slice(0, span.start),
    isUrl: span.isUrl,
  };
}

function customToken(index: number, width: number, alphabetic: boolean, upper: boolean): string | null {
  if (!alphabetic) return pad(index, width);
  const s = indexToAlpha(index - 1, width);
  return s === null ? null : upper ? s.toUpperCase() : s;
}

/** Joined name for a custom match: the token goes away together with one separator in front of it. */
function customOutput(found: Located): string {
  return finishName((found.after ? found.before.replace(/[._ -]$/, '') : found.before) + found.after, found.isUrl);
}

const PLACEHOLDER_RE = /\{(n|a)(?::0*([1-9]\d?))?\}/g;
const HAS_PLACEHOLDER_RE = /\{(?:n|a)(?::0*[1-9]\d?)?\}/;

function renderTemplate(template: string, index: number): string | null {
  let failed = false;
  const out = template.replace(PLACEHOLDER_RE, (_all, kind: string, w: string | undefined) => {
    if (kind === 'n') return pad(index, w ? parseInt(w, 10) : 1);
    const s = indexToAlpha(index - 1, w ? parseInt(w, 10) : 2);
    if (s === null) failed = true;
    return s ?? '';
  });
  return failed ? null : out;
}

// ---------------------------------------------------------------- generation

function partError(index: number, alphabetic: boolean): string {
  if (index < 1) return `This pattern numbers its parts from 1: there is no part ${index}`;
  return alphabetic ? `Part ${index} is beyond the last letter suffix of the set` : `Part ${index} is beyond what this pattern can name`;
}

/**
 * Builds the URLs of parts `from`..`to` from the URL of one part. Zero padding and letter case
 * are taken from the sample. `custom.regex` is applied to the whole URL and needs one capture
 * group around the part number; `custom.template` is either a complete URL or, without a scheme,
 * a file name that replaces the one of `url`, with {n}, {n:03} (zero padded) or {a} (aa, ab ...).
 */
export function generateParts(
  url: string,
  opts: { patternId?: string; from: number; to: number; custom?: { regex: string } | { template: string } },
): { urls: string[]; error: string } {
  const fail = (error: string) => ({ urls: [] as string[], error });
  const { from, to } = opts;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0) return fail('The first and the last part have to be whole numbers, 0 or above');
  if (to < from) return fail('The last part is lower than the first part');
  if (to - from + 1 > MAX_PARTS) return fail(`Too many parts: at most ${MAX_PARTS} at once`);
  const input = (url || '').trim();
  const urls: string[] = [];

  if (opts.custom && 'template' in opts.custom) {
    const template = (opts.custom.template || '').trim();
    if (!HAS_PLACEHOLDER_RE.test(template)) return fail('The template needs a {n}, {n:03} or {a} placeholder for the part number');
    const full = /^[a-z][a-z0-9+.-]*:/i.test(template);
    const span = nameSpan(input);
    if (!full && !input) return fail('Enter the URL of one part, or use a complete URL as the template');
    for (let i = from; i <= to; i++) {
      const text = renderTemplate(template, i);
      if (text === null) return fail(partError(i, true));
      urls.push(full ? text : input.slice(0, span.start) + text + input.slice(span.end));
    }
    return { urls, error: '' };
  }

  if (!input) return fail('Enter the URL of one part first');
  let found: Located | null;
  if (opts.custom) {
    const { re, error } = compileCustom(opts.custom.regex);
    if (!re) return fail(error);
    found = locateCustom(input, re);
    if (!found) return fail('The regular expression does not match the URL, or its group is not a number or letter suffix');
  } else {
    if (opts.patternId && !BY_ID.has(opts.patternId)) return fail(`Unknown pattern "${opts.patternId}"`);
    found = detect(input, opts.patternId);
    if (!found) return fail(opts.patternId ? `The URL does not look like "${def(opts.patternId).label}"` : 'No part number found in the URL: pick a pattern or use a custom one');
  }

  const { match } = found;
  const upper = isUpperToken(found.token);
  for (let i = from; i <= to; i++) {
    const token = found.def ? found.def.token(i, { width: match.width, last: i === to, upper }) : customToken(i, match.width, match.alphabetic, upper);
    if (token === null) return fail(partError(i, match.alphabetic));
    urls.push(match.prefix + token + match.suffix);
  }
  return { urls, error: '' };
}

// ---------------------------------------------------------------- grouping

interface Member {
  url: string;
  order: number;
  index: number;
  found: Located;
}

interface Bucket {
  family: string;
  nameKey: string;
  dir: string | null;
  members: Member[];
}

/** Families tried when no pattern is given. Numeric extensions are told apart once the set is known. */
const AUTO_FAMILIES = ['rar-part', 'part-n', 'zip-z', 'r-ext', 'numext', 'alpha'];
/** A letter suffix further away than this from the previous part is some other file (.gz next to .aa/.ab). */
const ALPHA_MAX_GAP = 3;

function locateFamily(input: string, family: string): Located | null {
  if (family === 'numext') {
    const found = locate(input, def('num3'), false);
    return found && found.token.length <= 4 ? found : null;
  }
  if (family === 'alpha') {
    const found = locate(input, def('alpha'), false);
    return found && found.token.length === 2 && found.token === found.token.toLowerCase() ? found : null;
  }
  return locate(input, def(family), true);
}

function stripQuery(text: string): string {
  const cut = text.search(/[?#]/);
  return cut === -1 ? text : text.slice(0, cut);
}

function gaps(present: number[], from: number, to: number): number[] {
  if (to - from > 100_000) return [];
  const have = new Set(present);
  const out: number[] = [];
  for (let i = from; i <= to; i++) if (!have.has(i)) out.push(i);
  return out;
}

/**
 * Sorts a list of URLs into multi-part sets. Parts belong together when their file names differ
 * only in the part number, whatever folder or query string they have; two sets with the same
 * names are told apart by folder. Sets need at least two parts, everything else is returned in
 * `rest` in input order; repeated URLs are dropped. `customRegex` (one capture group, applied to the whole URL) or
 * `patternId` restrict the grouping to that pattern; without them every pattern except dash-num
 * is detected.
 */
export function groupParts(urls: string[], opts: { patternId?: string; customRegex?: string } = {}): { groups: PartGroup[]; rest: string[] } {
  const inputs = [...new Set((urls || []).map((u) => (u || '').trim()).filter(Boolean))];
  const custom = opts.customRegex !== undefined && opts.customRegex.trim() !== '' ? compileCustom(opts.customRegex) : null;
  const explicit = opts.patternId ? BY_ID.get(opts.patternId) : undefined;
  if ((custom && !custom.re) || (opts.patternId && !explicit && !custom)) return { groups: [], rest: inputs };
  const auto = !custom && !explicit;

  const buckets = new Map<string, Bucket>();
  const placed = new Set<number>();
  const keyOf = (family: string, found: Located): string =>
    family === CUSTOM_PATTERN_ID ? `${found.match.prefix}*${stripQuery(found.match.suffix)}` : `${found.before}*${found.after}`;
  const put = (family: string, found: Located, order: number): void => {
    const nameKey = keyOf(family, found);
    const id = `${family}\n${nameKey}`;
    let b = buckets.get(id);
    if (!b) buckets.set(id, (b = { family, nameKey, dir: null, members: [] }));
    b.members.push({ url: inputs[order], order, index: found.match.index, found });
    placed.add(order);
  };

  inputs.forEach((input, order) => {
    if (custom?.re) {
      const found = locateCustom(input, custom.re);
      if (found) put(CUSTOM_PATTERN_ID, found, order);
    } else if (explicit) {
      const found = locate(input, explicit, false);
      if (found) put(explicit.id, found, order);
    } else {
      for (const family of AUTO_FAMILIES) {
        const found = locateFamily(input, family);
        if (!found) continue;
        put(family, found, order);
        break;
      }
    }
  });

  if (auto) {
    // A plain .rar or .zip is only a part next to its numbered volumes (.r00 / .z01).
    inputs.forEach((input, order) => {
      if (placed.has(order)) return;
      for (const id of ['r-ext', 'zip-z']) {
        const found = locate(input, def(id), false);
        if (!found || !/^(rar|zip)$/i.test(found.token) || !buckets.has(`${id}\n${keyOf(id, found)}`)) continue;
        put(id, found, order);
        break;
      }
    });
  }

  const groups: (PartGroup & { order: number })[] = [];
  const grouped = new Set<number>();

  const finish = (b: Bucket, members: Member[]): void => {
    let patternId = b.family;
    let list = members;
    const isZipEnd = (m: Member): boolean => b.family === 'zip-z' && m.found.token.toLowerCase() === 'zip';

    if (b.family === 'numext') {
      const paddedSet = list.some((m) => m.found.token.length > 1 && m.found.token[0] === '0');
      patternId = paddedSet ? 'num3' : 'ext-num';
      if (!paddedSet && !LETTER_EXT_RE.test(list[0].found.before)) return;
    }
    if (b.family === 'zip-z') {
      const numbered = list.filter((m) => !isZipEnd(m));
      if (!numbered.length) return;
      const end = Math.max(...numbered.map((m) => m.index)) + 1;
      list = list.map((m) => (isZipEnd(m) ? { ...m, index: end } : m));
    }
    if (b.family === 'r-ext' && !list.some((m) => m.index > 1)) return;

    // The same part twice: the first one stays, the other one is left to the caller.
    const byIndex = new Map<number, Member>();
    for (const m of [...list].sort((x, y) => x.order - y.order)) if (!byIndex.has(m.index)) byIndex.set(m.index, m);
    list = [...byIndex.values()].sort((x, y) => x.index - y.index);

    if (b.family === 'alpha' && auto) {
      if (list[0].index !== 1) return;
      let keep = 1;
      while (keep < list.length && list[keep].index - list[keep - 1].index <= ALPHA_MAX_GAP) keep++;
      list = list.slice(0, keep);
    }
    if (list.length < 2) return;

    const indexes = list.map((m) => m.index);
    const max = indexes[indexes.length - 1];
    const oneBased = b.family === 'alpha' || b.family === 'r-ext' || b.family === 'zip-z' || list[0].found.match.alphabetic;
    let missing = gaps(indexes, oneBased || indexes[0] > 0 ? 1 : 0, max);
    if (b.family === 'zip-z' && !list.some(isZipEnd)) missing = [...missing, max + 1];

    const first = list[0].found;
    const d = BY_ID.get(patternId);
    for (const m of list) grouped.add(m.order);
    groups.push({
      key: `${patternId}:${b.dir ?? ''}${b.nameKey}`,
      patternId,
      urls: list.map((m) => m.url),
      indexes,
      missing,
      joinMode: d ? d.joinMode : 'concat',
      outputName: d ? finishName(d.output(first.before, first.after), first.isUrl) : customOutput(first),
      order: Math.min(...list.map((m) => m.order)),
    });
  };

  for (const b of buckets.values()) {
    const indexes = b.members.map((m) => (b.family === 'zip-z' && m.found.token.toLowerCase() === 'zip' ? -1 : m.index));
    const clash = new Set(indexes).size !== indexes.length && b.family !== CUSTOM_PATTERN_ID;
    if (!clash) {
      finish(b, b.members);
      continue;
    }
    // Two sets with identical file names: split them by folder.
    const byDir = new Map<string, Member[]>();
    for (const m of b.members) byDir.set(m.found.dir, [...(byDir.get(m.found.dir) || []), m]);
    for (const [dir, members] of byDir) finish({ ...b, dir }, members);
  }

  groups.sort((a, b) => a.order - b.order);
  return {
    groups: groups.map(({ order: _order, ...g }) => g),
    rest: inputs.filter((_u, order) => !grouped.has(order)),
  };
}
