import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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

const MB = 1024 * 1024;

describe('built-in HTTP engine', () => {
  it('downloads with parallel segments and produces identical bytes', async () => {
    h = makeHarness({ settings: { network: { splits: 6 } } });
    const size = 5 * MB + 123;
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/big.bin?size=${size}&seed=7` }], { start: true });
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(done.status).toBe('completed');
    const out = done.outputs[0];
    expect(out.savedTo).toBe(path.join(h.downloadDir, 'big.bin'));
    expect(fs.statSync(out.savedTo).size).toBe(size);
    expect(fileHash(out.savedTo)).toBe(sha256(content(size, 7)));
    // One probe plus several ranged requests.
    const ranged = server.requests.filter((r) => r.headers.range && r.headers.range !== 'bytes=0-0');
    expect(ranged.length).toBeGreaterThanOrEqual(6);
    // The temporary folder is cleaned up.
    expect(fs.existsSync(path.join(h.downloadDir, '.aio-incomplete'))).toBe(false);
  });

  it('uses the Content-Disposition file name', async () => {
    h = makeHarness();
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/x?size=2000&cd=report%20final.pdf` }], { start: true });
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.status).toBe('completed');
    expect(path.basename(done.outputs[0].savedTo)).toBe('report final.pdf');
  });

  it('falls back to a single stream when the server has no range support', async () => {
    h = makeHarness();
    const size = 700_000;
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/plain.bin?size=${size}&norange=1&seed=3` }], { start: true });
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.status).toBe('completed');
    expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(size, 3)));
  });

  it('handles unknown length and gzip encoded responses', async () => {
    h = makeHarness();
    const size = 300_000;
    const tasks = h.manager.addTasks(
      [
        { kind: 'file', url: `${server.url}/file/chunked.bin?size=${size}&norange=1&nolength=1&seed=4` },
        { kind: 'file', url: `${server.url}/file/zipped.bin?size=${size}&gzip=1&seed=5` },
      ],
      { start: true },
    );
    for (const [i, t] of tasks.entries()) {
      const done = await waitFor(h.manager, t.id, ['completed', 'failed']);
      expect(done.error).toBe('');
      expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(size, 4 + i)));
    }
  });

  it('retries dropped connections and transient errors', async () => {
    h = makeHarness({ settings: { network: { splits: 3 } } });
    const size = 2 * MB;
    const [a, b] = h.manager.addTasks(
      [
        { kind: 'file', url: `${server.url}/file/drop.bin?size=${size}&seed=9&drop=100000&dropcount=4` },
        { kind: 'file', url: `${server.url}/file/flaky.bin?size=${size}&seed=10&failfirst=3&status=503` },
      ],
      { start: true },
    );
    for (const [t, seed] of [
      [a, 9],
      [b, 10],
    ] as const) {
      const done = await waitFor(h.manager, t.id, ['completed', 'failed']);
      expect(done.error).toBe('');
      expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(size, seed)));
    }
  });

  it('reduces connections when the server limits them', async () => {
    h = makeHarness({ settings: { network: { splits: 8 } } });
    const size = 3 * MB;
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/limited.bin?size=${size}&seed=11&maxconn=2&throttle=4000000` }], { start: true });
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(size, 11)));
  });

  it('pauses and resumes without re-downloading finished ranges', async () => {
    h = makeHarness({ settings: { network: { splits: 4 } } });
    const size = 4 * MB;
    const url = `${server.url}/file/resume.bin?size=${size}&seed=12&throttle=2000000`;
    const [task] = h.manager.addTasks([{ kind: 'file', url }], { start: true });
    await waitUntil(h.manager, task.id, (t) => t.progress.downloaded > 600_000);
    h.manager.pause([task.id]);
    const paused = await waitFor(h.manager, task.id, ['paused']);
    const before = paused.progress.downloaded;
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThan(size);

    server.reset();
    h.manager.start([task.id]);
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(size, 12)));
    // Bytes requested after the resume must not cover the whole file again.
    let requested = 0;
    for (const r of server.requests) {
      const m = /bytes=(\d+)-(\d+)/.exec(String(r.headers.range || ''));
      if (m && !(m[1] === '0' && m[2] === '0')) requested += Number(m[2]) - Number(m[1]) + 1;
    }
    expect(requested).toBeLessThanOrEqual(size - before + 400_000);
  });

  it('survives an app restart and resumes from the sidecar', async () => {
    h = makeHarness({ settings: { network: { splits: 4 } } });
    const size = 4 * MB;
    const url = `${server.url}/file/restart.bin?size=${size}&seed=13&throttle=2000000`;
    const [task] = h.manager.addTasks([{ kind: 'file', url }], { start: true });
    await waitUntil(h.manager, task.id, (t) => t.progress.downloaded > 600_000);
    const m2 = h.restart();
    const loaded = m2.get(task.id)!;
    expect(loaded.status).toBe('paused');
    server.reset();
    m2.start([task.id]);
    const done = await waitFor(m2, task.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(size, 13)));
    const first = server.requests.find((r) => r.headers.range && r.headers.range !== 'bytes=0-0');
    expect(first).toBeTruthy();
  });

  it('sends custom method, headers, cookies and payload', async () => {
    h = makeHarness();
    const [task] = h.manager.addTasks(
      [
        {
          kind: 'file',
          url: `${server.url}/echo?needheader=X-Token:abc&needcookie=sid:42`,
          request: {
            method: 'POST',
            headers: [
              { name: 'X-Token', value: 'abc' },
              { name: 'X-Disabled', value: 'no', enabled: false },
            ],
            cookies: 'sid=42; theme=dark',
            body: { mode: 'json', text: '{"q":"hello"}', contentType: '' },
            referer: 'https://example.com/page',
            userAgent: 'TestAgent/1.0',
          },
        },
      ],
      { start: true },
    );
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    const echoed = JSON.parse(fs.readFileSync(done.outputs[0].savedTo, 'utf8'));
    expect(echoed.method).toBe('POST');
    expect(echoed.body).toBe('{"q":"hello"}');
    expect(echoed.headers['content-type']).toBe('application/json');
    expect(echoed.headers['x-token']).toBe('abc');
    expect(echoed.headers['x-disabled']).toBeUndefined();
    expect(echoed.headers.cookie).toContain('sid=42');
    expect(echoed.headers.referer).toBe('https://example.com/page');
    expect(echoed.headers['user-agent']).toBe('TestAgent/1.0');
  });

  it('accepts a header set copied from a browser or an app', async () => {
    h = makeHarness({ settings: { network: { splits: 4 } } });
    const size = 2 * MB;
    const host = new URL(server.url).host;
    const pasted = [
      ['Accept-Encoding', 'gzip'],
      ['Connection', 'Keep-Alive'],
      ['Host', host],
      ['User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'],
      // Left over from another request or protocol: sending these as typed would break the request.
      ['Content-Length', '4096'],
      ['Transfer-Encoding', 'chunked'],
      ['Expect', '100-continue'],
      [':authority', host],
      ['X-Token', 'good'],
    ].map(([name, value]) => ({ name, value, enabled: true }));
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/copied.bin?size=${size}&seed=21&needheader=X-Token:good`, request: { headers: pasted } }], { start: true });
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(size, 21)));
    const ranged = server.requests.filter((r) => r.headers.range && r.headers.range !== 'bytes=0-0');
    expect(ranged.length).toBeGreaterThanOrEqual(4);
    for (const r of server.requests) {
      expect(r.headers['accept-encoding']).toBe('gzip');
      expect(r.headers['user-agent']).toBe('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
      expect(r.headers.host).toBe(host);
      expect(r.headers['content-length']).toBeUndefined();
      expect(r.headers['transfer-encoding']).toBeUndefined();
      expect(r.headers.expect).toBeUndefined();
    }
  });

  it('follows redirects and reports HTTP errors clearly', async () => {
    h = makeHarness();
    const target = `${server.url}/file/redirected.bin?size=5000&seed=14`;
    const [ok, missing, denied] = h.manager.addTasks(
      [
        { kind: 'file', url: `${server.url}/redirect?to=${encodeURIComponent(target)}` },
        { kind: 'file', url: `${server.url}/nothing-here` },
        { kind: 'file', url: `${server.url}/file/secret.bin?size=100&needheader=X-Key:1` },
      ],
      { start: true },
    );
    const a = await waitFor(h.manager, ok.id, ['completed', 'failed']);
    expect(a.status).toBe('completed');
    expect(path.basename(a.outputs[0].savedTo)).toBe('redirected.bin');
    const b = await waitFor(h.manager, missing.id, ['completed', 'failed']);
    expect(b.status).toBe('failed');
    expect(b.error).toContain('404');
    const c = await waitFor(h.manager, denied.id, ['completed', 'failed']);
    expect(c.status).toBe('failed');
    expect(c.error).toContain('403');
  });

  it('holds tasks added for later and probes their size', async () => {
    h = makeHarness();
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/later.bin?size=123456&cd=later-name.bin` }], { start: false });
    const probed = await waitUntil(h.manager, task.id, (t) => !!t.probe && !t.probing);
    expect(probed.status).toBe('held');
    expect(probed.probe!.size).toBe(123456);
    expect(probed.probe!.resumable).toBe(true);
    expect(probed.name).toBe('later-name.bin');
    expect(probed.progress.total).toBe(123456);
    // Only the probe request was made.
    expect(server.requests.every((r) => r.headers.range === 'bytes=0-0')).toBe(true);
    h.manager.start([task.id]);
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.status).toBe('completed');
  });

  it('respects the concurrency limit and the global speed limit', async () => {
    h = makeHarness({ settings: { network: { maxConcurrent: 2, splits: 2 } } });
    h.services.globalLimiter.setRate(1 * MB);
    const size = 1 * MB;
    const tasks = h.manager.addTasks(
      [1, 2, 3, 4].map((i) => ({ kind: 'file' as const, url: `${server.url}/file/c${i}.bin?size=${size}&seed=${20 + i}` })),
      { start: true },
    );
    let maxRunning = 0;
    const timer = setInterval(() => {
      maxRunning = Math.max(maxRunning, h.manager.stats().running);
    }, 20);
    const t0 = Date.now();
    for (const t of tasks) {
      const done = await waitFor(h.manager, t.id, ['completed', 'failed']);
      expect(done.status).toBe('completed');
    }
    clearInterval(timer);
    const elapsed = (Date.now() - t0) / 1000;
    expect(maxRunning).toBeLessThanOrEqual(2);
    // 4 MB at 1 MB/s cannot finish much faster than ~3.5 s (a small burst is allowed).
    expect(elapsed).toBeGreaterThan(2.8);
  });

  it('verifies checksums and fails on mismatch', async () => {
    h = makeHarness();
    const size = 200_000;
    const good = sha256(content(size, 30));
    const [a, b] = h.manager.addTasks(
      [
        { kind: 'file', url: `${server.url}/file/sum-ok.bin?size=${size}&seed=30`, file: { checksum: { algo: 'auto', value: good } } },
        { kind: 'file', url: `${server.url}/file/sum-bad.bin?size=${size}&seed=30`, file: { checksum: { algo: 'sha256', value: 'a'.repeat(64) } } },
      ],
      { start: true },
    );
    const okTask = await waitFor(h.manager, a.id, ['completed', 'failed']);
    expect(okTask.status).toBe('completed');
    expect(okTask.outputs[0].hashes.sha256).toBe(good);
    const bad = await waitFor(h.manager, b.id, ['completed', 'failed']);
    expect(bad.status).toBe('failed');
    expect(bad.error).toContain('Checksum mismatch');
  });

  it('joins a multi-part set in order', async () => {
    h = makeHarness();
    const total = 900_000;
    const urls = [1, 2, 3, 4].map((i) => `${server.url}/parts/archive.bin.${String(i).padStart(3, '0')}?total=${total}&parts=4&seed=40`);
    const group = h.manager.addMultipart(
      { name: 'archive.bin', urls, join: { mode: 'concat', outputName: 'archive.bin', keepParts: false }, base: { kind: 'file' } },
      { start: true },
    );
    const done = await waitFor(h.manager, group.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(done.status).toBe('completed');
    expect(done.outputs).toHaveLength(1);
    expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(total, 40)));
    expect(fs.readdirSync(h.downloadDir)).toEqual(['archive.bin']);
  });

  it('cancel removes partial data, remove deletes the task', async () => {
    h = makeHarness();
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/cancel.bin?size=${4 * MB}&throttle=500000` }], { start: true });
    await waitUntil(h.manager, task.id, (t) => t.progress.downloaded > 50_000);
    h.manager.cancel([task.id]);
    const c = await waitFor(h.manager, task.id, ['canceled']);
    expect(c.progress.downloaded).toBe(0);
    await new Promise((r) => setTimeout(r, 100));
    expect(fs.existsSync(path.join(h.downloadDir, '.aio-incomplete', task.id))).toBe(false);
    await h.manager.remove([task.id], false);
    expect(h.manager.get(task.id)).toBeUndefined();
  });
});
