import { globToRegExp } from './util';

/** One link of a folder page ("Index of /pub/"). */
export interface ListingEntry {
  url: string;
  name: string;
  dir: boolean;
  /** Bytes as shown by the server (often rounded), -1 when the page does not say. */
  size: number;
}

/** One file found by scanning a folder and its sub-folders. */
export interface ListingFile {
  url: string;
  /** Folder below the scanned one, forward slashes, '' for the top. */
  dir: string;
  name: string;
  size: number;
}

export interface ListingScanOptions {
  recursive: boolean;
  /** How many levels of sub-folders are followed (1 = the sub-folders of the given folder). */
  maxDepth: number;
}

export interface ListingScan {
  /** Address of the folder after redirects. */
  url: string;
  /** Name of the folder, taken from its address. */
  name: string;
  files: ListingFile[];
  /** Number of files found (also when they went to a sink instead of `files`). */
  fileCount: number;
  /** Sum of the sizes the pages show. */
  bytes: number;
  /** Sub-folders that were read. */
  folders: number;
  /** Sub-folders that were seen but not read (recursion off or too deep). */
  skippedFolders: number;
  /** A limit stopped the scan before everything was read. */
  truncated: boolean;
  /** The scan was stopped by the user. */
  stopped: boolean;
  /** Folders that could not be read. */
  errors: string[];
}

/** What a finished scan (or a list opened from a file) holds. The files themselves stay on disk in the main process. */
export interface ListingSummary {
  /** Handle for queryListing, saveListing and addFolder. */
  id: string;
  url: string;
  name: string;
  /** Number of files found. */
  count: number;
  /** Sum of the sizes the pages show. */
  bytes: number;
  folders: number;
  skippedFolders: number;
  truncated: boolean;
  stopped: boolean;
  errors: string[];
  /** Path of the list file when the list was opened from one. */
  source: string;
}

/** Which files of a listing are meant: the two pattern lists, minus single files that were unticked. */
export interface ListingSelection {
  include: string;
  exclude: string;
  /** Links of files that are left out although they match. */
  off: string[];
}

export interface ListingPage {
  /** Files that pass the patterns. */
  matching: number;
  /** Matching files that are not unticked. */
  chosen: number;
  /** Sum of the known sizes of the chosen files. */
  bytes: number;
  /** At least one chosen file has a known size. */
  sized: boolean;
  /** The first matching files, for display. */
  rows: ListingFile[];
}

export interface ListingProgress {
  folders: number;
  files: number;
}

/** One file per line in a saved list: ["folder", "name", size, "link"]. */
export function encodeListLine(f: ListingFile): string {
  return JSON.stringify([f.dir, f.name, f.size, f.url]);
}

export function decodeListLine(line: string): ListingFile | null {
  if (line.charCodeAt(0) !== 91 /* [ */) return null;
  try {
    const v = JSON.parse(line) as unknown;
    if (!Array.isArray(v) || typeof v[3] !== 'string' || !v[3]) return null;
    return { dir: typeof v[0] === 'string' ? v[0] : '', name: typeof v[1] === 'string' ? v[1] : '', size: typeof v[2] === 'number' && Number.isFinite(v[2]) ? v[2] : -1, url: v[3] };
  } catch {
    return null;
  }
}

/** First line of a saved list. */
export const LIST_FILE_MARK = 'aioFolderList';

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, code: string) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : all;
    }
    return ENTITIES[code.toLowerCase()] ?? all;
  });
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, ' '));
}

const UNIT: Record<string, number> = { '': 1, b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 };

/** Finds the size in the text that follows a link ("2024-01-01 10:00  1.2M", "01-Jan-2024 10:00  12345"). */
export function sizeFromListingText(text: string): number {
  const cleaned = text
    .replace(/\d{4}-\d{2}-\d{2}/g, ' ')
    .replace(/\d{1,2}[-/ ][A-Za-z]{3}[-/ ]\d{2,4}/g, ' ')
    .replace(/[A-Za-z]{3,9}\.? \d{1,2},? \d{4}/g, ' ')
    .replace(/\d{1,2}\/\d{1,2}\/\d{2,4}/g, ' ')
    .replace(/\d{1,2}:\d{2}(:\d{2})?( ?[AP]M)?/gi, ' ');
  const m = /(?:^|\s)(\d+(?:[.,]\d+)?)\s?(bytes|[kmgt]?i?b?)(?=\s|$)/i.exec(cleaned);
  if (!m) return -1;
  const value = parseFloat(m[1].replace(',', '.'));
  const unit = m[2].toLowerCase() === 'bytes' ? '' : m[2].toLowerCase().replace(/i?b$/, '');
  if (!Number.isFinite(value)) return -1;
  return Math.round(value * (UNIT[unit] ?? 1));
}

function decodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

/**
 * Reads the files and sub-folders out of a folder page as web servers generate it (Apache,
 * nginx, IIS, lighttpd, Caddy, Python's http.server …). Only links that lead one level below
 * the folder itself count; sort links, the parent folder and links to other places are dropped.
 */
export function parseListing(html: string, pageUrl: string): ListingEntry[] {
  let page: URL;
  try {
    page = new URL(pageUrl);
  } catch {
    return [];
  }
  let base = page;
  const baseTag = /<base\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(html);
  if (baseTag) {
    try {
      base = new URL(decodeEntities(baseTag[1] ?? baseTag[2] ?? baseTag[3] ?? ''), page);
    } catch {
      /* keep the page address */
    }
  }

  const links: { url: URL; tail: string }[] = [];
  const re = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/gi;
  const found: { href: string; end: number; start: number }[] = [];
  for (let m = re.exec(html); m; m = re.exec(html)) found.push({ href: decodeEntities(m[1] ?? m[2] ?? m[3] ?? '').trim(), start: m.index, end: re.lastIndex });
  found.forEach((f, i) => {
    if (!f.href || f.href[0] === '#' || f.href[0] === '?' || /^(javascript|mailto|data):/i.test(f.href)) return;
    let url: URL;
    try {
      url = new URL(f.href, base);
    } catch {
      return;
    }
    if (url.host !== page.host || !/^https?:$/.test(url.protocol)) return;
    url.hash = '';
    const next = found[i + 1]?.start ?? html.length;
    const close = html.indexOf('</a>', f.end);
    const tailStart = close >= 0 && close < next ? close + 4 : f.end;
    links.push({ url, tail: html.slice(tailStart, Math.min(next, tailStart + 600)) });
  });

  // "http://host/pub" may be the folder itself or a page inside a folder.
  const own = page.pathname.endsWith('/') ? page.pathname : `${page.pathname}/`;
  const parent = page.pathname.slice(0, page.pathname.lastIndexOf('/') + 1);
  const childOf = (dirPath: string, url: URL): string | null => {
    if (!url.pathname.startsWith(dirPath)) return null;
    const rest = url.pathname.slice(dirPath.length).replace(/\/$/, '');
    return rest && !rest.includes('/') && rest !== '.' && rest !== '..' ? rest : null;
  };
  let dirPath = own;
  if (own !== parent && !links.some((l) => childOf(own, l.url) !== null)) dirPath = parent;

  const out = new Map<string, ListingEntry>();
  for (const l of links) {
    const seg = childOf(dirPath, l.url);
    if (seg === null) continue;
    // A link back to the page itself (for example "?C=N;O=D" written out in full).
    if (l.url.pathname === page.pathname) continue;
    const dir = l.url.pathname.endsWith('/');
    if (!dir && l.url.search && /^\?[A-Z]=[A-Z](;|&|$)/.test(l.url.search)) continue;
    const key = l.url.toString();
    if (out.has(key)) continue;
    out.set(key, { url: key, name: decodeSegment(seg), dir, size: dir ? -1 : sizeFromListingText(stripTags(l.tail)) });
  }
  return [...out.values()];
}

/** Name of a folder from its address ("https://host/pub/iso/" → "iso"; the host for the top folder). */
export function folderNameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').filter(Boolean).pop();
    return last ? decodeSegment(last) : u.hostname;
  } catch {
    return 'folder';
  }
}

function patterns(text: string): RegExp[] {
  return text
    .split(/[,;\n]+/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => globToRegExp(p.includes('*') || p.includes('?') ? p : p.startsWith('.') ? `*${p}` : `*${p}*`));
}

/**
 * Builds a filter from two pattern lists ("*.zip, *.iso"). A pattern is matched against the file
 * name and against its path below the scanned folder; ".zip" means "*.zip", a plain word means
 * "contains".
 */
export function listingFilter(include: string, exclude: string): (file: { dir: string; name: string }) => boolean {
  const inc = patterns(include);
  const exc = patterns(exclude);
  return (file) => {
    const full = file.dir ? `${file.dir}/${file.name}` : file.name;
    const hit = (re: RegExp) => re.test(file.name) || re.test(full);
    if (inc.length && !inc.some(hit)) return false;
    return !exc.some(hit);
  };
}
