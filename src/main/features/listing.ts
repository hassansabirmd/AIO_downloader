import { folderNameFromUrl, parseListing, type ListingFile, type ListingScan, type ListingScanOptions } from '@shared/listing';
import type { RequestOptions } from '@shared/types';
import type { CoreServices } from '../core/services';
import { describeError, httpErrorFor } from '../engines/http/client';
import { createClient } from '../engines/http/engine';

/** A folder page larger than this is not a listing a person would publish. */
const MAX_PAGE_BYTES = 16 * 1024 * 1024;
const PARALLEL = 4;

interface Page {
  url: string;
  html: string;
}

async function fetchPage(services: CoreServices, url: string, request: RequestOptions, signal: AbortSignal): Promise<Page> {
  // A listing is always read with a plain GET, whatever the downloads themselves use.
  const req: RequestOptions = { ...request, method: 'GET', body: { ...request.body, mode: 'none', text: '' } };
  const { client, transport } = createClient(services, url, req, { signal });
  try {
    const res = await client.send({}, { signal, method: 'GET' });
    if (res.status < 200 || res.status >= 300) {
      res.body.destroy();
      throw httpErrorFor(res, 'Reading the folder');
    }
    const type = (res.headers['content-type'] || '').toLowerCase();
    if (type && !/html|xml|text\/plain/.test(type)) {
      res.body.destroy();
      throw new Error(`This link is a file (${type.split(';')[0]}), not a folder page. Add it with "Links" instead.`);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body) {
      const buf = chunk as Buffer;
      size += buf.length;
      if (size > MAX_PAGE_BYTES) {
        res.body.destroy();
        throw new Error('The page is too large to be a folder listing.');
      }
      chunks.push(buf);
    }
    return { url: res.url || url, html: Buffer.concat(chunks).toString('utf8') };
  } finally {
    await transport.close();
  }
}

/**
 * Reads a folder page of a web server and, if wanted, the sub-folders below it, and returns
 * every file found. Only folders below the given one are entered.
 */
export async function scanListing(
  services: CoreServices,
  url: string,
  request: RequestOptions,
  options: ListingScanOptions,
  signal: AbortSignal,
  /** Overrides the limits of the settings (0 = no limit). */
  override?: { files: number; folders: number },
  /** Receives the files as they are found; scan.files then stays empty (a large scan does not fit in memory). */
  sink?: { file: (f: ListingFile) => void; progress?: (folders: number, files: number) => void },
): Promise<ListingScan> {
  const set = services.settings.get().listing;
  const cap = (n: number) => (Number.isFinite(n) && n > 0 ? Math.floor(n) : Infinity);
  const limits = { files: cap(override?.files ?? set.maxFiles), folders: cap(override?.folders ?? set.maxFolders) };
  const start = url.trim();
  if (!/^https?:\/\//i.test(start)) throw new Error('A folder listing needs an http:// or https:// link.');
  const maxDepth = options.recursive ? Math.max(1, Math.min(50, Math.floor(options.maxDepth) || 1)) : 0;

  const first = await fetchPage(services, start, request, signal);
  const scan: ListingScan = { url: first.url, name: folderNameFromUrl(first.url), files: [], fileCount: 0, bytes: 0, folders: 0, skippedFolders: 0, truncated: false, stopped: false, errors: [] };
  const seen = new Set<string>([first.url]);
  const queue: { url: string; dir: string; depth: number }[] = [];
  let reads = 0;

  const take = (page: Page, dir: string, depth: number) => {
    const entries = parseListing(page.html, page.url);
    for (const e of entries) {
      if (e.dir) {
        if (seen.has(e.url)) continue;
        seen.add(e.url);
        if (depth >= maxDepth) scan.skippedFolders++;
        else queue.push({ url: e.url, dir: dir ? `${dir}/${e.name}` : e.name, depth: depth + 1 });
      } else if (scan.fileCount >= limits.files) {
        scan.truncated = true;
      } else {
        const file: ListingFile = { url: e.url, dir, name: e.name, size: e.size };
        scan.fileCount++;
        if (e.size > 0) scan.bytes += e.size;
        if (sink) sink.file(file);
        else scan.files.push(file);
      }
    }
    sink?.progress?.(scan.folders, scan.fileCount);
    return entries.length;
  };

  const worker = async () => {
    for (;;) {
      if (signal.aborted) return;
      const job = queue.shift();
      if (!job) return;
      if (reads >= limits.folders || scan.fileCount >= limits.files) {
        scan.truncated = true;
        scan.skippedFolders++;
        continue;
      }
      reads++;
      try {
        const page = await fetchPage(services, job.url, request, signal);
        scan.folders++;
        take(page, job.dir, job.depth);
      } catch (err) {
        if (signal.aborted) return;
        if (scan.errors.length < 200) scan.errors.push(`${job.dir}/: ${describeError(err)}`);
      }
    }
  };

  // The first page decides whether this is a listing at all; the sub-folders are read a few at a time.
  if (!take(first, '', 0)) throw new Error('No files or folders were found on this page. It does not look like a folder listing.');
  while (queue.length && !signal.aborted) await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, () => worker()));
  scan.stopped = signal.aborted;
  scan.files.sort((a, b) => a.dir.localeCompare(b.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  return scan;
}
