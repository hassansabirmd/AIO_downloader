import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ProbeInfo } from '../../src/shared/types';
import { noPlugins, type Engine, type PipelinePlugins } from '../../src/main/core/services';
import { makeHarness, waitFor, waitUntil, type Harness } from './harness';
import { content, sha256, startTestServer, type TestServer } from './server';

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

function fileHash(p: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

/** Bytes asked for with Range requests, the 1-byte probes excluded. */
function requestedBytes(match = ''): number {
  let n = 0;
  for (const r of server.requests) {
    if (match && !r.url.includes(match)) continue;
    const m = /bytes=(\d+)-(\d+)/.exec(String(r.headers.range || ''));
    if (m && !(m[1] === '0' && m[2] === '0')) n += Number(m[2]) - Number(m[1]) + 1;
  }
  return n;
}

const MB = 1024 * 1024;
const token = (value: string) => [{ name: 'X-Token', value, enabled: true }];

describe('editing a download that is already in the list', () => {
  it('fixes a wrong header and retries the failed download', async () => {
    h = makeHarness();
    const size = 300_000;
    const url = `${server.url}/file/secret.bin?size=${size}&seed=51&needheader=X-Token:good`;
    const [task] = h.manager.addTasks([{ kind: 'file', url, request: { headers: token('bad'), referer: 'https://example.com/page' } }], { start: true });
    const failed = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('403');

    // Saving alone changes the options but leaves the download as it was.
    await h.manager.edit([task.id], { request: { headers: token('good') } });
    const edited = h.manager.get(task.id)!;
    expect(edited.status).toBe('failed');
    expect(edited.request.headers).toEqual(token('good'));
    // Only the given field was replaced.
    expect(edited.request.referer).toBe('https://example.com/page');

    h.manager.retry([task.id]);
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(done.status).toBe('completed');
    expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(size, 51)));
  });

  it('saves and starts in one step, for several downloads at once', async () => {
    h = makeHarness();
    const size = 120_000;
    const specs = [1, 2, 3].map((i) => ({
      kind: 'file' as const,
      url: `${server.url}/file/multi-${i}.bin?size=${size}&seed=${60 + i}&needheader=X-Token:good`,
      request: { headers: token('bad'), referer: `https://example.com/page-${i}` },
    }));
    const tasks = h.manager.addTasks(specs, { start: true });
    for (const t of tasks) expect((await waitFor(h.manager, t.id, ['completed', 'failed'])).status).toBe('failed');

    server.reset();
    const changed = await h.manager.edit(
      tasks.map((t) => t.id),
      { request: { headers: token('good') } },
      { start: true },
    );
    expect(changed).toHaveLength(3);
    for (const [i, t] of tasks.entries()) {
      const done = await waitFor(h.manager, t.id, ['completed', 'failed']);
      expect(done.error).toBe('');
      expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(size, 61 + i)));
      // Every download kept the referer it was added with.
      const mine = server.requests.filter((r) => r.url.includes(`multi-${i + 1}.bin`));
      expect(mine.length).toBeGreaterThan(0);
      for (const r of mine) expect(r.headers.referer).toBe(`https://example.com/page-${i + 1}`);
    }
  });

  it('changes a running download: it stops, keeps its data and continues with the new options', async () => {
    h = makeHarness({ settings: { network: { splits: 4 } } });
    const size = 4 * MB;
    const url = `${server.url}/file/live.bin?size=${size}&seed=52&throttle=2000000`;
    const [task] = h.manager.addTasks([{ kind: 'file', url }], { start: true });
    await waitUntil(h.manager, task.id, (t) => t.progress.downloaded > 600_000);

    const pending = h.manager.edit([task.id], { request: { headers: token('later') }, file: { splits: 2 } });
    server.reset();
    await pending;
    const after = h.manager.get(task.id)!;
    const before = after.progress.downloaded;
    expect(before).toBeGreaterThan(0);
    expect(['queued', 'running']).toContain(after.status);
    expect(after.file.splits).toBe(2);

    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(size, 52)));
    expect(requestedBytes()).toBeLessThanOrEqual(size - before + 400_000);
    const body = server.requests.filter((r) => r.headers.range && r.headers.range !== 'bytes=0-0');
    expect(body.length).toBeGreaterThan(0);
    for (const r of body) expect(r.headers['x-token']).toBe('later');
  });

  it('replaces an expired link and resumes from the data of the old one', async () => {
    h = makeHarness({ settings: { network: { splits: 4 } } });
    const size = 4 * MB;
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/old-link.bin?size=${size}&seed=53&throttle=2000000` }], { start: true });
    await waitUntil(h.manager, task.id, (t) => t.progress.downloaded > 600_000);
    h.manager.pause([task.id]);
    const paused = await waitFor(h.manager, task.id, ['paused']);
    const before = paused.progress.downloaded;

    server.reset();
    await h.manager.edit([task.id], { url: `${server.url}/file/new-link.bin?size=${size}&seed=53&throttle=2000000` }, { start: true });
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(done.url).toContain('new-link.bin');
    expect(path.basename(done.outputs[0].savedTo)).toBe('new-link.bin');
    expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(size, 53)));
    expect(server.requests.every((r) => r.url.includes('new-link.bin'))).toBe(true);
    expect(requestedBytes()).toBeLessThanOrEqual(size - before + 400_000);
  });

  it('starts over when asked to', async () => {
    h = makeHarness({ settings: { network: { splits: 4 } } });
    const size = 3 * MB;
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/again.bin?size=${size}&seed=54&throttle=2000000` }], { start: true });
    await waitUntil(h.manager, task.id, (t) => t.progress.downloaded > 400_000);
    h.manager.pause([task.id]);
    await waitFor(h.manager, task.id, ['paused']);
    const work = path.join(h.downloadDir, '.aio-incomplete', task.id);
    expect(fs.existsSync(work)).toBe(true);

    await h.manager.edit([task.id], { url: `${server.url}/file/again.bin?size=${size}&seed=54` }, { restart: true });
    const reset = h.manager.get(task.id)!;
    expect(reset.status).toBe('held');
    expect(reset.progress.downloaded).toBe(0);
    expect(fs.existsSync(work)).toBe(false);
    // Like a download added for later, it is probed again.
    await waitUntil(h.manager, task.id, (t) => !!t.probe && !t.probing);
    expect(h.manager.get(task.id)!.probe!.size).toBe(size);

    server.reset();
    h.manager.start([task.id]);
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(size, 54)));
    expect(requestedBytes()).toBeGreaterThanOrEqual(size);
  });

  it('renames a download and moves its partial data to another folder', async () => {
    h = makeHarness({ settings: { network: { splits: 4 } } });
    const size = 4 * MB;
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/move.bin?size=${size}&seed=55&throttle=2000000` }], { start: true });
    await waitUntil(h.manager, task.id, (t) => t.progress.downloaded > 600_000);
    h.manager.pause([task.id]);
    const paused = await waitFor(h.manager, task.id, ['paused']);
    const before = paused.progress.downloaded;
    const other = path.join(h.root, 'other place');

    server.reset();
    await h.manager.edit([task.id], { file: { fileName: 'renamed.bin' }, saveDir: other, subDir: 'a/b' });
    const edited = h.manager.get(task.id)!;
    expect(edited.status).toBe('paused');
    expect(edited.name).toBe('renamed.bin');
    expect(fs.existsSync(path.join(h.downloadDir, '.aio-incomplete'))).toBe(false);
    expect(fs.existsSync(path.join(other, '.aio-incomplete', task.id))).toBe(true);

    h.manager.start([task.id]);
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(done.outputs[0].savedTo).toBe(path.join(other, 'a', 'b', 'renamed.bin'));
    expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(size, 55)));
    expect(requestedBytes()).toBeLessThanOrEqual(size - before + 400_000);
  });

  it('corrects a checksum without downloading again', async () => {
    h = makeHarness();
    const size = 200_000;
    const [task] = h.manager.addTasks(
      [{ kind: 'file', url: `${server.url}/file/sum.bin?size=${size}&seed=56`, file: { checksum: { algo: 'sha256', value: 'a'.repeat(64) } } }],
      { start: true },
    );
    const bad = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(bad.error).toContain('Checksum mismatch');

    server.reset();
    await h.manager.edit([task.id], { file: { checksum: { algo: 'auto', value: sha256(content(size, 56)) }, fileName: 'checked.bin' } }, { start: true });
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(done.status).toBe('completed');
    expect(server.requests).toHaveLength(0);
    // The file was already there; it is saved under the name given now.
    expect(done.outputs[0].savedTo).toBe(path.join(h.downloadDir, 'checked.bin'));
  });

  it('probes a download added for later again when its link changes', async () => {
    h = makeHarness();
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/first.bin?size=1000` }], { start: false });
    await waitUntil(h.manager, task.id, (t) => t.probe?.size === 1000);
    expect(h.manager.get(task.id)!.name).toBe('first.bin');
    await h.manager.edit([task.id], { url: `${server.url}/file/second.bin?size=5000` });
    const probed = await waitUntil(h.manager, task.id, (t) => t.probe?.size === 5000);
    expect(probed.status).toBe('held');
    expect(probed.name).toBe('second.bin');
  });

  it('applies a group edit to the parts and keeps what concerns the joined file on the group', async () => {
    h = makeHarness();
    const total = 900_000;
    const urls = [1, 2, 3].map((i) => `${server.url}/parts/set.bin.${String(i).padStart(3, '0')}?total=${total}&parts=3&seed=57&needheader=X-Token:good`);
    const group = h.manager.addMultipart(
      { name: 'set.bin', urls, join: { mode: 'concat', outputName: 'set.bin', keepParts: false }, base: { kind: 'file', request: { headers: token('bad') } } },
      { start: true },
    );
    const failed = await waitFor(h.manager, group.id, ['completed', 'failed']);
    expect(failed.status).toBe('failed');

    await h.manager.edit(
      [group.id],
      { name: 'joined.bin', request: { headers: token('good') }, file: { checksum: { algo: 'auto', value: sha256(content(total, 57)) }, splits: 2 } },
      { start: true },
    );
    const kids = h.manager.list().filter((t) => t.parentId === group.id);
    expect(kids).toHaveLength(3);
    for (const k of kids) {
      expect(k.request.headers).toEqual(token('good'));
      expect(k.file.splits).toBe(2);
      // Parts are not verified one by one.
      expect(k.file.checksum.value).toBe('');
    }
    const done = await waitFor(h.manager, group.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(done.status).toBe('completed');
    expect(done.outputs[0].savedTo).toBe(path.join(h.downloadDir, 'joined.bin'));
    expect(done.outputs[0].hashes.sha256).toBe(sha256(content(total, 57)));
  });

  it('refuses to change a finished download', async () => {
    h = makeHarness();
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/done.bin?size=5000` }], { start: true });
    await waitFor(h.manager, task.id, ['completed']);
    await expect(h.manager.edit([task.id], { request: { referer: 'https://example.com/' } })).rejects.toThrow(/finished download/i);
    await expect(h.manager.edit(['no-such-id'], {})).rejects.toThrow();
  });

  it('starts over when the engine changes, because partial data is engine specific', async () => {
    const other: Engine = {
      id: 'aria2',
      async probe(): Promise<ProbeInfo> {
        return { at: Date.now(), ok: true, error: '', finalUrl: '', status: 200, size: 9, resumable: false, fileName: 'other.bin', contentType: '', etag: '', lastModified: '' };
      },
      async download(_task, run) {
        const file = path.join(run.workDir, 'other.bin');
        await fs.promises.writeFile(file, 'by aria2');
        return { files: [{ path: file, name: 'other.bin' }] };
      },
    };
    h = makeHarness({ settings: { network: { splits: 4 } }, engines: () => ({ aria2: other }) });
    const size = 3 * MB;
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/engine.bin?size=${size}&seed=58&throttle=2000000` }], { start: true });
    expect(task.engine).toBe('http');
    await waitUntil(h.manager, task.id, (t) => t.progress.downloaded > 300_000);

    await h.manager.edit([task.id], { engine: 'aria2' });
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(done.engine).toBe('aria2');
    expect(fs.readFileSync(done.outputs[0].savedTo, 'utf8')).toBe('by aria2');
    // Nothing of the first attempt is left behind.
    expect(fs.existsSync(path.join(h.downloadDir, '.aio-incomplete'))).toBe(false);
  });

  it('applies a playlist edit to every entry that is not finished', async () => {
    const calls: string[] = [];
    const probe: ProbeInfo = { at: 0, ok: true, error: '', finalUrl: '', status: 200, size: -1, resumable: false, fileName: '', contentType: '', etag: '', lastModified: '' };
    const media: Engine = {
      id: 'ytdlp',
      async probe() {
        return probe;
      },
      async download(task, run) {
        calls.push(`${task.name}:${task.request.referer}:${task.media!.container}:${task.media!.playlistMode}`);
        // The first entry works as it is; the others need the Referer.
        if (task.name !== 'one' && task.request.referer !== 'https://player.example/') throw new Error('HTTP Error 403: Forbidden');
        const file = path.join(run.workDir, `${task.name}.${task.media!.container}`);
        await fs.promises.writeFile(file, task.name);
        return { files: [{ path: file, name: path.basename(file) }] };
      },
    };
    h = makeHarness({ engines: () => ({ ytdlp: media }) });
    const group = h.manager.addPlaylist(
      {
        name: 'Season 1',
        entries: ['one', 'two', 'three'].map((title) => ({ url: `https://video.example/${title}`, title })),
        base: { kind: 'media', media: { container: 'mp4' } },
      },
      { start: true },
    );
    const failed = await waitFor(h.manager, group.id, ['completed', 'failed']);
    expect(failed.status).toBe('failed');
    const kids = () => h.manager.list().filter((t) => t.parentId === group.id);
    expect(kids().map((k) => k.status)).toEqual(['completed', 'failed', 'failed']);

    const other = path.join(h.root, 'season');
    await h.manager.edit([group.id], { request: { referer: 'https://player.example/' }, media: { container: 'mkv', playlistMode: 'all' }, saveDir: other }, { start: true });
    const done = await waitFor(h.manager, group.id, ['completed', 'failed']);
    expect(done.status).toBe('completed');
    // The finished entry was left alone; the others ran again with the new options, still as single videos.
    expect(calls.slice(3).sort()).toEqual(['three:https://player.example/:mkv:single', 'two:https://player.example/:mkv:single']);
    expect(kids().map((k) => path.relative(h.root, k.outputs[0].savedTo))).toEqual([path.join('downloads', 'one.mp4'), path.join('season', 'two.mkv'), path.join('season', 'three.mkv')]);
    expect(kids()[0].request.referer).toBe('');
  });

  it('uploads to the corrected remote after the local copy was already saved', async () => {
    const uploads: string[] = [];
    const plugins: PipelinePlugins = {
      ...noPlugins,
      async upload(task, file) {
        uploads.push(`${task.post.remote}:${file.name}`);
        if (task.post.remote === 'broken') throw new Error('remote not found');
        return `${task.post.remote}:${task.post.remotePath}/${file.name}`;
      },
    };
    h = makeHarness({ plugins, settings: { plugins: { rclone: { enabled: true } } } });
    const size = 50_000;
    const [task] = h.manager.addTasks(
      [{ kind: 'file', url: `${server.url}/file/cloud.bin?size=${size}&seed=59`, post: { destination: 'both', remote: 'broken', remotePath: 'backup' } }],
      { start: true },
    );
    const failed = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('remote not found');
    // The local half of "local and remote" is done already.
    expect(fs.existsSync(path.join(h.downloadDir, 'cloud.bin'))).toBe(true);

    await h.manager.edit([task.id], { post: { remote: 'drive' } }, { start: true });
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(done.status).toBe('completed');
    expect(uploads).toEqual(['broken:cloud.bin', 'drive:cloud.bin']);
    expect(done.outputs[0].remote).toBe('drive:backup/cloud.bin');
    expect(done.outputs[0].savedTo).toBe(path.join(h.downloadDir, 'cloud.bin'));
    expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(size, 59)));
  });
});
