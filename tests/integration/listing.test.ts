import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { defaultRequest } from '../../src/shared/defaults';
import { scanListing } from '../../src/main/features/listing';
import { makeHarness, waitFor, type Harness } from './harness';
import { content, LISTING, sha256, startTestServer, type TestServer } from './server';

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

const fileHash = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const never = new AbortController().signal;
const all = { recursive: true, maxDepth: 10 };
const paths = (files: { dir: string; name: string }[]) => files.map((f) => (f.dir ? `${f.dir}/${f.name}` : f.name)).sort();

describe('folder listings', () => {
  it('finds every file of a folder and its sub-folders', async () => {
    h = makeHarness();
    // The link is given without the closing slash: the server redirects to the folder.
    const scan = await scanListing(h.services, `${server.url}/pub`, defaultRequest(), all, never);
    expect(scan.url).toBe(`${server.url}/pub/`);
    expect(scan.name).toBe('pub');
    expect(paths(scan.files)).toEqual(Object.keys(LISTING).sort());
    expect(scan.folders).toBe(3);
    expect(scan).toMatchObject({ skippedFolders: 0, truncated: false, stopped: false, errors: [] });
    const iso = scan.files.find((f) => f.name === 'disk image.iso')!;
    expect(iso.url).toBe(`${server.url}/pub/disk%20image.iso`);
    // Sizes come from the page, where they are rounded.
    expect(Math.abs(iso.size - 300_000)).toBeLessThan(1024);
    expect(scan.files.find((f) => f.name === 'notes & more.txt')!.size).toBe(1536); // shown as "1.5K"
    // Sort links and the parent folder of the pages were not followed.
    expect([...server.hits.keys()].sort()).toEqual(['/pub', '/pub/', '/pub/docs/', '/pub/docs/img/', '/pub/src/']);
  });

  it('stays in the folder when sub-folders are off, and respects the depth', async () => {
    h = makeHarness();
    const flat = await scanListing(h.services, `${server.url}/pub/`, defaultRequest(), { recursive: false, maxDepth: 5 }, never);
    expect(paths(flat.files)).toEqual(['disk image.iso', 'notes & more.txt', 'readme.txt']);
    expect(flat.folders).toBe(0);
    expect(flat.skippedFolders).toBe(2);

    const one = await scanListing(h.services, `${server.url}/pub/`, defaultRequest(), { recursive: true, maxDepth: 1 }, never);
    expect(paths(one.files)).toEqual(['disk image.iso', 'docs/manual.pdf', 'notes & more.txt', 'readme.txt', 'src/main.c']);
    expect(one.skippedFolders).toBe(1);

    const sub = await scanListing(h.services, `${server.url}/pub/docs/`, defaultRequest(), all, never);
    expect(sub.name).toBe('docs');
    expect(paths(sub.files)).toEqual(['img/back.png', 'img/cover.png', 'manual.pdf']);
  });

  it('stops at the limits and says so', async () => {
    h = makeHarness();
    const scan = await scanListing(h.services, `${server.url}/pub/`, defaultRequest(), all, never, { files: 4, folders: 100 });
    expect(scan.files.length).toBe(4);
    expect(scan.truncated).toBe(true);
  });

  it('has no limit unless one is set in the settings', async () => {
    h = makeHarness();
    expect(h.settings.get().listing).toEqual({ maxFolders: 0, maxFiles: 0 });
    const free = await scanListing(h.services, `${server.url}/pub/`, defaultRequest(), all, never);
    expect(free.files.length).toBe(Object.keys(LISTING).length);
    expect(free.truncated).toBe(false);

    h.settings.set({ listing: { maxFolders: 1 } });
    const oneFolder = await scanListing(h.services, `${server.url}/pub/`, defaultRequest(), all, never);
    expect(oneFolder.folders).toBe(1);
    expect(oneFolder.truncated).toBe(true);
    expect(oneFolder.skippedFolders).toBeGreaterThan(0);

    h.settings.set({ listing: { maxFolders: 0, maxFiles: 2 } });
    const twoFiles = await scanListing(h.services, `${server.url}/pub/`, defaultRequest(), all, never);
    expect(twoFiles.files.length).toBe(2);
    expect(twoFiles.truncated).toBe(true);

    // Nonsense in the settings file falls back to "no limit".
    h.settings.set({ listing: { maxFolders: -5, maxFiles: Number.NaN } });
    expect(h.settings.get().listing).toEqual({ maxFolders: 0, maxFiles: 0 });
  });

  it('sends the request settings with every page, and explains what is not a listing', async () => {
    h = makeHarness();
    await expect(scanListing(h.services, `${server.url}/private/`, defaultRequest(), all, never)).rejects.toThrow(/403/);
    const request = { ...defaultRequest(), headers: [{ name: 'X-Token', value: 'letmein', enabled: true }] };
    const scan = await scanListing(h.services, `${server.url}/private/`, request, all, never);
    expect(scan.files.length).toBe(Object.keys(LISTING).length);

    await expect(scanListing(h.services, `${server.url}/file/a.bin?size=1000`, defaultRequest(), all, never)).rejects.toThrow(/is a file/);
    await expect(scanListing(h.services, `${server.url}/missing/`, defaultRequest(), all, never)).rejects.toThrow(/404/);
    await expect(scanListing(h.services, 'ftp://example.com/pub/', defaultRequest(), all, never)).rejects.toThrow(/http/);
    const stopped = new AbortController();
    stopped.abort();
    await expect(scanListing(h.services, `${server.url}/pub/`, defaultRequest(), all, stopped.signal)).rejects.toThrow();
  });

  it('downloads a scanned folder as one group that keeps the folder structure', async () => {
    h = makeHarness();
    const request = { headers: [{ name: 'X-Token', value: 'letmein', enabled: true }] };
    const scan = await scanListing(h.services, `${server.url}/private/`, { ...defaultRequest(), ...request }, all, never);
    const group = h.manager.addFolder({ name: 'Mirror', url: scan.url, files: scan.files, base: { kind: 'file', request, subDir: 'Mirror' } }, { start: true });
    expect(group.kind).toBe('group');
    expect(group.group).toMatchObject({ type: 'folder' });
    expect(group.group!.childIds.length).toBe(scan.files.length);

    const done = await waitFor(h.manager, group.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(done.status).toBe('completed');
    for (const [rel, [size, seed]] of Object.entries(LISTING)) {
      const saved = path.join(h.downloadDir, 'Mirror', ...rel.split('/'));
      expect(fs.existsSync(saved), rel).toBe(true);
      expect(fileHash(saved), rel).toBe(sha256(content(size, seed)));
    }
    const kids = group.group!.childIds.map((id) => h.manager.get(id)!);
    expect(kids.map((k) => k.subDir).sort()).toEqual(['Mirror', 'Mirror', 'Mirror', 'Mirror/docs', 'Mirror/docs/img', 'Mirror/docs/img', 'Mirror/src']);
    expect(kids.every((k) => k.status === 'completed' && k.parentId === group.id)).toBe(true);
  });

  it('holds a folder until it is started, and moves it with its sub-folders when edited', async () => {
    h = makeHarness();
    const scan = await scanListing(h.services, `${server.url}/pub/docs/`, defaultRequest(), all, never);
    const group = h.manager.addFolder({ name: 'docs', url: scan.url, files: scan.files, base: { kind: 'file', subDir: 'docs' } }, { start: false });
    const kids = () => group.group!.childIds.map((id) => h.manager.get(id)!);
    await Promise.all(kids().map((k) => waitFor(h.manager, k.id, ['held']).then(() => undefined)));
    expect(h.manager.get(group.id)!.status).toBe('held');
    expect(fs.existsSync(path.join(h.downloadDir, 'docs'))).toBe(false);

    await h.manager.edit([group.id], { subDir: 'archive/manuals', file: { speedLimit: 0, splits: 2 } }, { start: true });
    expect(kids().map((k) => k.subDir).sort()).toEqual(['archive/manuals', 'archive/manuals/img', 'archive/manuals/img']);
    const done = await waitFor(h.manager, group.id, ['completed', 'failed']);
    expect(done.status).toBe('completed');
    expect(fileHash(path.join(h.downloadDir, 'archive', 'manuals', 'img', 'cover.png'))).toBe(sha256(content(9_000, 75)));
    expect(fileHash(path.join(h.downloadDir, 'archive', 'manuals', 'manual.pdf'))).toBe(sha256(content(40_000, 74)));
  });

  it('refuses a folder without files and can drop the sub-folders', async () => {
    h = makeHarness();
    expect(() => h.manager.addFolder({ name: 'x', url: `${server.url}/pub/`, files: [], base: { kind: 'file' } }, { start: false })).toThrow(/No files/);
    const scan = await scanListing(h.services, `${server.url}/pub/docs/`, defaultRequest(), all, never);
    const group = h.manager.addFolder({ name: 'flat', url: scan.url, files: scan.files.map((f) => ({ ...f, dir: '' })), base: { kind: 'file', subDir: 'flat' } }, { start: true });
    expect((await waitFor(h.manager, group.id, ['completed', 'failed'])).status).toBe('completed');
    expect(fs.readdirSync(path.join(h.downloadDir, 'flat')).sort()).toEqual(['back.png', 'cover.png', 'manual.pdf']);
  });
});
