import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { once } from 'node:events';
import {
  decodeListLine,
  encodeListLine,
  folderNameFromUrl,
  LIST_FILE_MARK,
  listingFilter,
  type ListingFile,
  type ListingPage,
  type ListingProgress,
  type ListingScanOptions,
  type ListingSelection,
  type ListingSummary,
} from '@shared/listing';
import type { RequestOptions } from '@shared/types';
import { uid } from '@shared/util';
import type { CoreServices } from '../core/services';
import { scanListing } from './listing';

/** A list of files that was picked for download: where it is and what it holds. */
export interface ListingPick {
  path: string;
  count: number;
  bytes: number;
  /** Every file has a known size. */
  sized: boolean;
}

/** Calls `fn` for every file of a list file, line by line, without loading the list. */
export async function eachListedFile(file: string, fn: (f: ListingFile) => void | Promise<void>): Promise<void> {
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) {
    const f = decodeListLine(line);
    if (f) await fn(f);
  }
}

/** Writes lines to a file and waits when the disk is slower than the producer. */
class LineWriter {
  private readonly out: fs.WriteStream;
  private failed: Error | null = null;

  constructor(file: string) {
    this.out = fs.createWriteStream(file, { encoding: 'utf8' });
    this.out.on('error', (err) => (this.failed = err));
  }

  /** Returns false when the caller should wait for drain(). */
  write(line: string): boolean {
    return this.out.write(`${line}\n`);
  }

  async drain(): Promise<void> {
    if (this.failed) throw this.failed;
    await once(this.out, 'drain');
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.out.end(() => resolve()));
    if (this.failed) throw this.failed;
  }
}

function header(url: string, name: string): string {
  return JSON.stringify({ [LIST_FILE_MARK]: 1, url, name });
}

function csvCell(v: string | number): string {
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function matcher(sel: ListingSelection): { passes: (f: ListingFile) => boolean; off: Set<string> } {
  return { passes: listingFilter(sel.include, sel.exclude), off: new Set(sel.off) };
}

/**
 * Keeps the results of folder scans on disk. A scan of a large server finds more files than
 * fit in memory as objects (or through IPC), so the window only ever gets counts and one page
 * of rows, and everything else works on the list file line by line.
 */
export class ListingStore {
  private readonly dir: string;
  private readonly lists = new Map<string, ListingSummary & { file: string }>();

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'listings');
    // Scans are working data of one session.
    fs.rmSync(this.dir, { recursive: true, force: true });
    fs.mkdirSync(this.dir, { recursive: true });
  }

  private get(id: string): ListingSummary & { file: string } {
    const l = this.lists.get(id);
    if (!l) throw new Error('This scan is no longer available. Scan the folder again.');
    return l;
  }

  private add(file: string, summary: Omit<ListingSummary, 'id'>): ListingSummary {
    const id = uid('l_');
    // Only the newest lists are kept: each can be hundreds of megabytes.
    for (const [old, l] of this.lists) {
      if (this.lists.size < 3) break;
      this.lists.delete(old);
      void fs.promises.rm(l.file, { force: true }).catch(() => {});
    }
    this.lists.set(id, { ...summary, id, file });
    return { ...summary, id };
  }

  async scan(services: CoreServices, url: string, request: RequestOptions, options: ListingScanOptions, signal: AbortSignal, onProgress?: (p: ListingProgress) => void): Promise<ListingSummary> {
    const file = path.join(this.dir, `${uid('scan_')}.jsonl`);
    const out = new LineWriter(file);
    let last = 0;
    try {
      out.write(header(url, ''));
      const scan = await scanListing(services, url, request, options, signal, undefined, {
        file: (f) => void out.write(encodeListLine(f)),
        progress: (folders, files) => {
          if (Date.now() - last < 250) return;
          last = Date.now();
          onProgress?.({ folders, files });
        },
      });
      await out.close();
      return this.add(file, { url: scan.url, name: scan.name, count: scan.fileCount, bytes: scan.bytes, folders: scan.folders, skippedFolders: scan.skippedFolders, truncated: scan.truncated, stopped: scan.stopped, errors: scan.errors, source: '' });
    } catch (err) {
      await out.close().catch(() => {});
      await fs.promises.rm(file, { force: true }).catch(() => {});
      throw err;
    }
  }

  /** Opens a list that was saved earlier (or a plain text file with one link per line). */
  async open(source: string): Promise<ListingSummary> {
    const file = path.join(this.dir, `${uid('open_')}.jsonl`);
    const out = new LineWriter(file);
    let url = '';
    let name = '';
    let count = 0;
    let bytes = 0;
    try {
      const rl = readline.createInterface({ input: fs.createReadStream(source, { encoding: 'utf8' }), crlfDelay: Infinity });
      for await (const raw of rl) {
        const line = raw.replace(/^﻿/, '').trim();
        if (!line) continue;
        let f = decodeListLine(line);
        if (!f && line[0] === '{') {
          try {
            const h = JSON.parse(line) as Record<string, unknown>;
            if (h[LIST_FILE_MARK]) {
              url = typeof h.url === 'string' ? h.url : '';
              name = typeof h.name === 'string' ? h.name : '';
            }
          } catch {
            /* not a header */
          }
          continue;
        }
        if (!f && /^https?:\/\/\S+$/i.test(line)) f = { url: line, dir: '', name: folderNameFromUrl(line), size: -1 };
        if (!f) continue;
        count++;
        if (f.size > 0) bytes += f.size;
        if (!out.write(encodeListLine(f))) await out.drain();
      }
      await out.close();
    } catch (err) {
      await out.close().catch(() => {});
      await fs.promises.rm(file, { force: true }).catch(() => {});
      throw err;
    }
    if (!count) {
      await fs.promises.rm(file, { force: true }).catch(() => {});
      throw new Error('This file holds no list of files. Open a list saved with "Save list…", or a text file with one link per line.');
    }
    return this.add(file, { url, name: name || path.basename(source).replace(/\.[^.]+$/, ''), count, bytes, folders: 0, skippedFolders: 0, truncated: false, stopped: false, errors: [], source });
  }

  /** Counts what a selection holds and returns its first rows. */
  async query(id: string, sel: ListingSelection, limit: number): Promise<ListingPage> {
    const { passes, off } = matcher(sel);
    const page: ListingPage = { matching: 0, chosen: 0, bytes: 0, sized: false, rows: [] };
    await eachListedFile(this.get(id).file, (f) => {
      if (!passes(f)) return;
      page.matching++;
      if (page.rows.length < limit) page.rows.push(f);
      if (off.has(f.url)) return;
      page.chosen++;
      if (f.size >= 0) {
        page.bytes += f.size;
        page.sized = true;
      }
    });
    return page;
  }

  private async writeSelection(id: string, sel: ListingSelection, dest: string, keepFolders: boolean, first: string | null, format: (f: ListingFile) => string): Promise<ListingPick> {
    const { passes, off } = matcher(sel);
    const out = new LineWriter(dest);
    const pick: ListingPick = { path: dest, count: 0, bytes: 0, sized: true };
    try {
      if (first !== null) out.write(first);
      await eachListedFile(this.get(id).file, async (f) => {
        if (!passes(f) || off.has(f.url)) return;
        pick.count++;
        if (f.size >= 0) pick.bytes += f.size;
        else pick.sized = false;
        if (!out.write(format(keepFolders ? f : { ...f, dir: '' }))) await out.drain();
      });
      await out.close();
    } catch (err) {
      await out.close().catch(() => {});
      await fs.promises.rm(dest, { force: true }).catch(() => {});
      throw err;
    }
    return pick;
  }

  /**
   * Saves the chosen files of a listing to a file the user picked. The extension decides the
   * form: .txt = one link per line, .csv = folder, name, size and link, anything else = a list
   * that "Open saved list…" reads again.
   */
  async save(id: string, sel: ListingSelection, dest: string): Promise<number> {
    const l = this.get(id);
    const ext = path.extname(dest).toLowerCase();
    if (ext === '.txt') return (await this.writeSelection(id, sel, dest, true, null, (f) => f.url)).count;
    if (ext === '.csv') {
      return (await this.writeSelection(id, sel, dest, true, '﻿Folder,Name,Size (bytes),Link', (f) => [f.dir, f.name, f.size >= 0 ? f.size : '', f.url].map(csvCell).join(','))).count;
    }
    return (await this.writeSelection(id, sel, dest, true, header(l.url, l.name), encodeListLine)).count;
  }

  /** Writes the chosen files to a list file of their own, for the download manager to work through. */
  async pick(id: string, sel: ListingSelection, keepFolders: boolean): Promise<ListingPick> {
    return this.writeSelection(id, sel, path.join(this.dir, `${uid('pick_')}.jsonl`), keepFolders, null, encodeListLine);
  }

  summary(id: string): ListingSummary {
    const { file: _file, ...rest } = this.get(id);
    return rest;
  }
}
