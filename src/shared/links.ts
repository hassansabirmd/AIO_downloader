// Link list parsing for "paste many URLs" inputs. Shared by main and renderer: no Node/Electron imports.

export interface LinkEntry {
  url: string;
  /** File name given on the same line ("url | name" or "url<TAB>name"). */
  name?: string;
}

const URL_RE = /(?:(?:https?|ftp|sftp):\/\/|magnet:\?)[^\s<>"'`\\]+/gi;
const SINGLE_URL = /^(?:(?:https?|ftp|sftp):\/\/|magnet:\?)\S+$/i;
const CLOSERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

function count(text: string, ch: string): number {
  let n = 0;
  for (const c of text) if (c === ch) n++;
  return n;
}

/** Removes punctuation that belongs to the surrounding sentence, keeping balanced brackets. */
function trimUrl(raw: string): string {
  let url = raw;
  for (;;) {
    const last = url[url.length - 1];
    if (last === undefined) break;
    if ('.,;:!?*\'"'.includes(last)) url = url.slice(0, -1);
    else if (CLOSERS[last] && count(url, last) > count(url, CLOSERS[last])) url = url.slice(0, -1);
    else break;
  }
  return url;
}

function extractUrls(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(URL_RE)) {
    const url = trimUrl(m[0]);
    // Scheme only ("https://") is not a link.
    if (/^(?:[a-z]+:\/\/.|magnet:\?.)/i.test(url)) out.push(url);
  }
  return out;
}

function cleanName(raw: string): string {
  return raw.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
}

/**
 * One entry per URL. A line is `url`, `url | file name`, `url<TAB>file name` or free text from
 * which every http/https/ftp/sftp/magnet URL is taken. Blank lines and lines starting with `#` or
 * `//` are skipped. The pipe needs a blank on at least one side because a bare `|` is legal in a
 * query string. Repeated URLs are dropped (the first one wins).
 */
export function parseLinks(text: string): LinkEntry[] {
  const out: LinkEntry[] = [];
  const seen = new Set<string>();
  const add = (url: string, name?: string): void => {
    if (seen.has(url)) return;
    seen.add(url);
    out.push(name ? { url, name } : { url });
  };

  for (const rawLine of (text || '').replace(/^﻿/, '').split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;

    const sep = /\t+|\s+\|\s*|\|\s+/.exec(line);
    if (sep && sep.index > 0) {
      const left = line.slice(0, sep.index).trim();
      const name = cleanName(line.slice(sep.index + sep[0].length));
      if (SINGLE_URL.test(left)) {
        // A named line is taken literally: only a trailing comma or semicolon of a list is dropped.
        add(left.replace(/[,;]+$/, ''), name || undefined);
        continue;
      }
    }
    for (const url of extractUrls(line)) add(url);
  }
  return out;
}

const MEDIA_EXT = /\.(m3u8|mpd)$/i;

/** Hosts handled by yt-dlp. A path pattern limits sites that also serve plain pages or files. */
const MEDIA_HOSTS: { host: string; path?: RegExp }[] = [
  { host: 'youtube.com' },
  { host: 'youtu.be' },
  { host: 'youtube-nocookie.com' },
  { host: 'vimeo.com' },
  { host: 'dailymotion.com' },
  { host: 'dai.ly' },
  { host: 'twitch.tv' },
  { host: 'tiktok.com' },
  { host: 'instagram.com', path: /^\/(?:p|reels?|tv|stories)\// },
  { host: 'facebook.com', path: /\/(?:videos?|watch|reel|share\/[vr])(?:[/?]|$)/ },
  { host: 'fb.watch' },
  { host: 'twitter.com', path: /\/status\/\d+/ },
  { host: 'x.com', path: /\/status\/\d+/ },
  { host: 'v.redd.it' },
  { host: 'soundcloud.com' },
  { host: 'bandcamp.com' },
  { host: 'mixcloud.com' },
  { host: 'bilibili.com' },
  { host: 'b23.tv' },
  { host: 'nicovideo.jp' },
  { host: 'nico.ms' },
  { host: 'rumble.com' },
  { host: 'odysee.com' },
  { host: 'bitchute.com' },
  { host: 'streamable.com' },
  { host: 'kick.com' },
  { host: 'vk.com', path: /^\/(?:video|clip)/ },
  { host: 'ok.ru', path: /^\/video/ },
  { host: 'rutube.ru' },
  { host: 'ted.com', path: /^\/talks\// },
];

/** Heuristic: should this URL go to the media (yt-dlp) downloader instead of the file downloader? */
export function isMediaUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL((url || '').trim());
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (MEDIA_EXT.test(u.pathname)) return true;
  const host = u.hostname.toLowerCase();
  for (const site of MEDIA_HOSTS) {
    if (host !== site.host && !host.endsWith(`.${site.host}`)) continue;
    if (!site.path || site.path.test(u.pathname)) return true;
  }
  return false;
}

/** Summary for the import preview: number of links and how many per host (most frequent first). */
export function describeLinks(entries: { url: string; name?: string }[]): { total: number; hosts: { host: string; count: number }[] } {
  const counts = new Map<string, number>();
  for (const e of entries) {
    let host = '(invalid)';
    if (/^magnet:/i.test(e.url)) host = 'magnet';
    else {
      try {
        host = new URL(e.url).hostname.toLowerCase() || '(invalid)';
      } catch {
        /* keep (invalid) */
      }
    }
    counts.set(host, (counts.get(host) || 0) + 1);
  }
  const hosts = [...counts].map(([host, n]) => ({ host, count: n })).sort((a, b) => b.count - a.count || (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
  return { total: entries.length, hosts };
}

/** Links only aria2c can fetch: FTP, SFTP, magnet links, torrent and metalink files. */
export function needsAria2(url: string): boolean {
  return /^(magnet:|ftp:|ftps:|sftp:)/i.test(url) || /\.(torrent|metalink|meta4)(\?.*)?$/i.test(url);
}
