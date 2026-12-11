import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { defaultRequest } from '../../src/shared/defaults';
import { decodeListLine, type ListingSelection } from '../../src/shared/listing';
import { FOLDER_KEEP_ALL, FOLDER_MAX_STUCK, FOLDER_WINDOW, readListEntries } from '../../src/main/core/manager';
import { ListingStore } from '../../src/main/features/listingStore';
import { makeHarness, waitFor, waitUntil, type Harness } from './harness';
import { bigCount, bigFile, content, LISTING, sha256, startTestServer, type TestServer } from './server';

let server: TestServer;
let h: Harness;

beforeAll(async () => {
  server = await startTestServer();
});
afterAll(async () => {
  await server.close();
});
afterEach(async () => {
  await h?.cleanup();
  server.reset();
});

const never = new AbortController().signal;
const all = { recursive: true, maxDepth: 10 };
const everything: ListingSelection = { include: '', exclude: '', off: [] };
const fileHash = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const pad = (n: number, w: number) => String(n).padStart(w, '0');
const fast = { settings: { network: { maxConcurrent: 16 }, verify: { alwaysHash: '' as const } } };

/** Number of files below a folder. */
function countFiles(dir: string): number {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.aio-')) continue;
    n += e.isDirectory() ? countFiles(path.join(dir, e.name)) : 1;
  }
  return n;
}

async function scanBig(files: number, dirs: number, kind = 'big') {
  const store = new ListingStore(h.dataDir);
  const scan = await store.scan(h.services, `${server.url}/${kind}-${files}-${dirs}/`, defaultRequest(), all, never);
  return { store, scan };
}

describe('the saved list of a scan', () => {
  it('keeps a scan on disk and answers questions about it', async () => {
    h = makeHarness();
    const seen: number[] = [];
    const store = new ListingStore(h.dataDir);
    const scan = await store.scan(h.services, `${server.url}/pub/`, defaultRequest(), all, never, (p) => seen.push(p.files));
    expect(scan).toMatchObject({ url: `${server.url}/pub/`, name: 'pub', count: 7, folders: 3, truncated: false, stopped: false, source: '' });
    expect(scan.bytes).toBeGreaterThan(300_000);
    expect(seen.length).toBeGreaterThan(0);

    const page = await store.query(scan.id, everything, 3);
    expect(page).toMatchObject({ matching: 7, chosen: 7, sized: true });
    expect(page.rows.length).toBe(3);
    const png = await store.query(scan.id, { include: '*.png', exclude: '', off: [] }, 100);
    expect(png.rows.map((r) => `${r.dir}/${r.name}`).sort()).toEqual(['docs/img/back.png', 'docs/img/cover.png']);
    expect(png).toMatchObject({ matching: 2, chosen: 2 });
    const minus = await store.query(scan.id, { include: '*.png', exclude: '', off: [png.rows[0].url] }, 100);
    expect(minus).toMatchObject({ matching: 2, chosen: 1 });
    expect(minus.rows.length).toBe(2);
    await expect(store.query('nope', everything, 1)).rejects.toThrow(/no longer available/);
  });

  it('saves the selection as a list, a table or plain links, and opens a saved list again', async () => {
    h = makeHarness();
    const store = new ListingStore(h.dataDir);
    const scan = await store.scan(h.services, `${server.url}/pub/`, defaultRequest(), all, never);
    const noText: ListingSelection = { include: '', exclude: '*.txt', off: [] };

    const txt = path.join(h.root, 'links.txt');
    expect(await store.save(scan.id, noText, txt)).toBe(5);
    const links = fs.readFileSync(txt, 'utf8').trim().split('\n');
    expect(links.length).toBe(5);
    expect(links.every((l) => l.startsWith(`${server.url}/pub/`))).toBe(true);
    expect(links).toContain(`${server.url}/pub/disk%20image.iso`);

    const csv = path.join(h.root, 'table.csv');
    expect(await store.save(scan.id, everything, csv)).toBe(7);
    const rows = fs.readFileSync(csv, 'utf8').replace(/^﻿/, '').trim().split('\n');
    expect(rows[0]).toBe('Folder,Name,Size (bytes),Link');
    expect(rows.length).toBe(8);
    expect(rows).toContain(`docs/img,cover.png,${Math.round(8.8 * 1024)},${server.url}/pub/docs/img/cover.png`);

    const list = path.join(h.root, 'saved.jsonl');
    expect(await store.save(scan.id, noText, list)).toBe(5);
    const again = await store.open(list);
    expect(again).toMatchObject({ url: `${server.url}/pub/`, name: 'pub', count: 5, source: list });
    const page = await store.query(again.id, everything, 100);
    expect(page.rows.map((r) => (r.dir ? `${r.dir}/${r.name}` : r.name)).sort()).toEqual(Object.keys(LISTING).filter((p) => !p.endsWith('.txt')).sort());

    // A plain text file of links opens too; anything else is refused with a reason.
    const fromTxt = await store.open(txt);
    expect(fromTxt.count).toBe(5);
    expect((await store.query(fromTxt.id, everything, 100)).rows.map((r) => r.name)).toContain('disk image.iso');
    const junk = path.join(h.root, 'junk.txt');
    fs.writeFileSync(junk, 'hello\nworld\n');
    await expect(store.open(junk)).rejects.toThrow(/holds no list/);
  });

  it('downloads from a saved list into the folders of the listing', async () => {
    h = makeHarness();
    const first = new ListingStore(h.dataDir);
    const scan = await first.scan(h.services, `${server.url}/pub/`, defaultRequest(), all, never);
    const list = path.join(h.root, 'pub.jsonl');
    await first.save(scan.id, everything, list);

    // Another day: the list is opened instead of scanning again.
    const store = new ListingStore(h.dataDir);
    const opened = await store.open(list);
    const pick = await store.pick(opened.id, { include: '', exclude: 'src/*', off: [] }, true);
    expect(pick).toMatchObject({ count: 6, sized: true });
    const group = h.manager.addFolder({ name: opened.name, url: opened.url, list: pick, base: { kind: 'file', subDir: 'pub' } }, { start: true });
    expect(fs.existsSync(pick.path)).toBe(false); // taken over by the manager
    expect((await waitFor(h.manager, group.id, ['completed', 'failed'])).status).toBe('completed');
    for (const [rel, [size, seed]] of Object.entries(LISTING)) {
      const saved = path.join(h.downloadDir, 'pub', ...rel.split('/'));
      if (rel.startsWith('src/')) expect(fs.existsSync(saved), rel).toBe(false);
      else expect(fileHash(saved), rel).toBe(sha256(content(size, seed)));
    }
    // A small folder stays in the list whole.
    expect(h.manager.list().length).toBe(7);

    const flat = await store.pick(opened.id, { include: '*.png', exclude: '', off: [] }, false);
    const g2 = h.manager.addFolder({ name: 'flat', url: opened.url, list: flat, base: { kind: 'file', subDir: 'flat' } }, { start: true });
    expect((await waitFor(h.manager, g2.id, ['completed', 'failed'])).status).toBe('completed');
    expect(fs.readdirSync(path.join(h.downloadDir, 'flat')).sort()).toEqual(['back.png', 'cover.png']);
  });
});

describe('reading a list file in pieces', () => {
  it('continues exactly where the last read stopped', async () => {
    h = makeHarness();
    const file = path.join(h.root, 'list.jsonl');
    const names = Array.from({ length: 2500 }, (_, i) => `file ${i} ${'x'.repeat(i % 300)}é.bin`);
    // A header, an empty line and a last line without a line end.
    fs.writeFileSync(file, `{"aioFolderList":1}\n\n${names.map((n, i) => JSON.stringify([`d${i % 7}`, n, i, `http://h/${i}`])).join('\n')}`);
    for (const step of [1, 7, 400, 5000]) {
      const got: string[] = [];
      let offset = 0;
      for (;;) {
        const r = readListEntries(file, offset, step);
        got.push(...r.files.map((f) => f.name));
        expect(r.files.length).toBeLessThanOrEqual(step);
        offset = r.next;
        if (r.end || !r.files.length) break;
      }
      expect(got.length, `step ${step}`).toBe(names.length);
      expect(got).toEqual(names);
    }
    expect(readListEntries(file, 0, 0).files).toEqual([]);
    expect(decodeListLine('{"a":1}')).toBeNull();
    expect(decodeListLine('["d","n",5,"http://x/y"]')).toEqual({ dir: 'd', name: 'n', size: 5, url: 'http://x/y' });
  });
});

// Scale check, run by hand: AIO_TEST_MILLION=1 npx vitest run tests/integration/bigfolder.test.ts -t million
describe.skipIf(!process.env.AIO_TEST_MILLION)('a list of a million files', () => {
  it('is opened, filtered, saved and added without holding it in memory', async () => {
    h = makeHarness();
    const N = 1_000_000;
    const src = path.join(h.root, 'million.jsonl');
    const out = fs.createWriteStream(src);
    out.write('{"aioFolderList":1,"url":"http://127.0.0.1:1/pub/","name":"million"}\n');
    for (let i = 0; i < N; i++) {
      const dir = `data/set${pad(i % 997, 3)}/part${pad(Math.floor(i / 997) % 50, 2)}`;
      const line = `${JSON.stringify([dir, `file-${pad(i, 7)}.${i % 10 === 0 ? 'txt' : 'bin'}`, 1000 + (i % 5000), `http://127.0.0.1:1/pub/${dir}/file-${pad(i, 7)}.bin`])}\n`;
      if (!out.write(line)) await new Promise<void>((r) => out.once('drain', () => r()));
    }
    await new Promise<void>((r) => out.end(() => r()));
    const mb = () => Math.round(process.memoryUsage().rss / 1024 / 1024);
    global.gc?.();
    const before = mb();
    const t = (label: string, t0: number) => console.log(`${label}: ${((Date.now() - t0) / 1000).toFixed(1)} s, rss ${mb()} MB (start ${before} MB), list file ${Math.round(fs.statSync(src).size / 1024 / 1024)} MB`);

    const store = new ListingStore(h.dataDir);
    let t0 = Date.now();
    const opened = await store.open(src);
    t('open', t0);
    expect(opened.count).toBe(N);
    t0 = Date.now();
    const page = await store.query(opened.id, { include: '*.bin', exclude: 'set000/*', off: [] }, 400);
    t('query', t0);
    expect(page.rows.length).toBe(400);
    expect(page.matching).toBeGreaterThan(890_000);
    t0 = Date.now();
    expect(await store.save(opened.id, everything, path.join(h.root, 'saved.csv'))).toBe(N);
    t('save csv', t0);
    t0 = Date.now();
    const pick = await store.pick(opened.id, everything, true);
    t('pick', t0);
    t0 = Date.now();
    const group = h.manager.addFolder({ name: 'million', url: opened.url, list: pick, base: { kind: 'file', subDir: 'million' } }, { start: false });
    t('addFolder', t0);
    expect(group.group!.source!.total).toBe(N);
    expect(h.manager.list().length).toBe(FOLDER_WINDOW + 1);
    expect(mb() - before).toBeLessThan(400);
  }, 600_000);
});

describe('a large folder', () => {
  const FILES = 900;
  const DIRS = 13;

  function expectAllOnDisk(root: string) {
    expect(countFiles(root)).toBe(FILES);
    for (const [d, i] of [
      [0, 0],
      [5, 42],
      [12, bigCount(FILES, DIRS, 12) - 1],
    ]) {
      expect(fileHash(path.join(root, `d${pad(d, 2)}`, `f${pad(i, 5)}.bin`))).toBe(sha256(content(...bigFile(d, i))));
    }
  }

  it('is worked through a window at a time and leaves only its group row behind', async () => {
    h = makeHarness(fast);
    const { store, scan } = await scanBig(FILES, DIRS);
    expect(scan.count).toBe(FILES);
    expect(FILES).toBeGreaterThan(FOLDER_KEEP_ALL);
    const pick = await store.pick(scan.id, everything, true);
    const removed: string[] = [];
    const queueDone: { completed: number; failed: number }[] = [];
    const finished: string[] = [];
    h.manager.on('removed', (ids: string[]) => removed.push(...ids));
    h.manager.on('queue-done', (r) => queueDone.push(r));
    h.manager.on('task-finished', (t: { id: string }) => finished.push(t.id));

    const group = h.manager.addFolder({ name: 'big', url: scan.url, list: pick, base: { kind: 'file', subDir: 'big' } }, { start: true });
    expect(group.group!.source).toMatchObject({ total: FILES, sized: true, active: true });
    let most = 0;
    const watch = setInterval(() => (most = Math.max(most, h.manager.list().length)), 5);
    const done = await waitFor(h.manager, group.id, ['completed', 'failed'], 120_000);
    clearInterval(watch);

    expect(done.error).toBe('');
    expect(done.status).toBe('completed');
    // Never more than the window (plus the group row) in the list, however large the folder.
    expect(most).toBeLessThanOrEqual(FOLDER_WINDOW + 1);
    expect(most).toBeGreaterThan(FOLDER_WINDOW / 2);
    expect(h.manager.list().map((t) => t.id)).toEqual([group.id]);
    expect(done.group!.source).toMatchObject({ index: FILES, done: FILES });
    expect(done.progress).toMatchObject({ fraction: 1, message: `${FILES}/${FILES} done` });
    expect(new Set(removed).size).toBe(FILES);
    expectAllOnDisk(path.join(h.downloadDir, 'big'));
    // Nothing of the finished files is left behind in the app's own folders.
    await h.manager.idle();
    await new Promise((r) => setTimeout(r, 1500));
    expect(fs.readdirSync(path.join(h.dataDir, 'tasks')).filter((n) => n.endsWith('.json'))).toEqual([`${group.id}.json`]);
    // The folder is announced once, and the queue with all its files.
    expect(finished.filter((id) => id === group.id).length).toBe(1);
    expect(queueDone).toEqual([{ completed: FILES, failed: 0 }]);

    await h.manager.remove([group.id], false);
    expect(fs.readdirSync(path.join(h.dataDir, 'folders'))).toEqual([]);
  }, 150_000);

  it('waits when it is added for later, stops taking files when paused, and survives a restart', async () => {
    h = makeHarness(fast);
    const { store, scan } = await scanBig(FILES, DIRS);
    const group = h.manager.addFolder({ name: 'big', url: scan.url, list: await store.pick(scan.id, everything, true), base: { kind: 'file', subDir: 'big' } }, { start: false });
    const src = () => h.manager.get(group.id)!.group!.source!;
    // Only the first window is in the list, held.
    expect(h.manager.list().length).toBe(FOLDER_WINDOW + 1);
    expect(h.manager.get(group.id)!.status).toBe('held');
    expect(src()).toMatchObject({ index: FOLDER_WINDOW, active: false });
    await new Promise((r) => setTimeout(r, 300));
    expect(src().index).toBe(FOLDER_WINDOW);
    expect(fs.existsSync(path.join(h.downloadDir, 'big'))).toBe(false);

    h.manager.start([group.id]);
    await waitUntil(h.manager, group.id, (t) => t.group!.source!.done >= 300, 60_000);
    h.manager.pause([group.id]);
    await h.manager.idle();
    const paused = h.manager.get(group.id)!;
    expect(paused.status).toBe('paused');
    const at = src().index;
    await new Promise((r) => setTimeout(r, 400));
    expect(src().index).toBe(at);
    expect(src().active).toBe(false);

    // Close the app with the folder half done and open it again.
    h.restart();
    const back = h.manager.get(group.id)!;
    expect(back.group!.source!.index).toBe(at);
    expect(back.group!.source!.total).toBe(FILES);
    expect(back.status).toBe('paused');
    h.manager.start([group.id]);
    const done = await waitFor(h.manager, group.id, ['completed', 'failed'], 120_000);
    expect(done.status).toBe('completed');
    expectAllOnDisk(path.join(h.downloadDir, 'big'));
    expect(h.manager.list().length).toBe(1);
  }, 200_000);

  it('continues by itself after a restart while it was running', async () => {
    h = makeHarness({ settings: { ...fast.settings, general: { resumeOnStartup: true } } });
    const { store, scan } = await scanBig(FILES, DIRS);
    const group = h.manager.addFolder({ name: 'big', url: scan.url, list: await store.pick(scan.id, everything, true), base: { kind: 'file', subDir: 'big' } }, { start: true });
    await waitUntil(h.manager, group.id, (t) => t.group!.source!.done >= 250, 60_000);
    // Quit in the middle of it: running downloads are stopped and their state is written.
    h.manager.dispose();
    await h.manager.idle();
    h.restart();
    const done = await waitFor(h.manager, group.id, ['completed', 'failed'], 120_000);
    const errors = h.manager.list().filter((t) => t.status === 'failed' && t.id !== group.id).map((t) => `${t.name}: ${t.error}`);
    expect(errors).toEqual([]);
    expect(done.status).toBe('completed');
    expectAllOnDisk(path.join(h.downloadDir, 'big'));
  }, 200_000);

  it('stops when a great many files fail', async () => {
    h = makeHarness({ settings: { network: { maxConcurrent: 32, retries: 0 } } });
    const total = FOLDER_MAX_STUCK + 400;
    const { store, scan } = await scanBig(total, 14, 'gone');
    const group = h.manager.addFolder({ name: 'gone', url: scan.url, list: await store.pick(scan.id, everything, true), base: { kind: 'file', subDir: 'gone' } }, { start: true });
    const failed = await waitUntil(h.manager, group.id, (t) => t.status === 'failed' && !t.group!.source!.active, 150_000);
    expect(failed.error).toMatch(/files of this folder failed/);
    await h.manager.idle();
    const src = h.manager.get(group.id)!.group!.source!;
    expect(src.index).toBeLessThan(total);
    expect(src.index).toBeGreaterThanOrEqual(FOLDER_MAX_STUCK);
    expect(h.manager.list().length).toBeLessThanOrEqual(FOLDER_MAX_STUCK + FOLDER_WINDOW + 1);

    // Removing the folder takes its files and its list with it.
    await h.manager.remove([group.id], false);
    expect(h.manager.list()).toEqual([]);
    expect(fs.readdirSync(path.join(h.dataDir, 'folders'))).toEqual([]);
  }, 200_000);

  it('downloads everything again when it is edited with "from the beginning"', async () => {
    h = makeHarness(fast);
    const files = FOLDER_KEEP_ALL + 100;
    const { store, scan } = await scanBig(files, 6);
    const group = h.manager.addFolder({ name: 'again', url: scan.url, list: await store.pick(scan.id, everything, true), base: { kind: 'file', subDir: 'one' } }, { start: true });
    await waitUntil(h.manager, group.id, (t) => t.group!.source!.done >= 150, 60_000);
    await h.manager.edit([group.id], { subDir: 'two' }, { restart: true, start: true });
    expect(h.manager.get(group.id)!.group!.source!.done).toBeLessThan(150);
    const done = await waitFor(h.manager, group.id, ['completed', 'failed'], 120_000);
    expect(done.status).toBe('completed');
    expect(done.group!.source).toMatchObject({ done: files, index: files });
    expect(countFiles(path.join(h.downloadDir, 'two'))).toBe(files);
  }, 200_000);
});
