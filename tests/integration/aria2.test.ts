import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { CookieProvider } from '../../src/main/core/services';
import { Aria2Engine } from '../../src/main/engines/aria2/engine';
import { makeHarness, waitFor, waitUntil, type Harness, type HarnessOptions } from './harness';
import { content, sha256, startTestServer, type TestServer } from './server';
import * as tools from './tools';

const aria2c = tools.aria2c();
const MB = 1024 * 1024;

let server: TestServer;
let staticRoot: string;
let h: Harness | undefined;
const engines: Aria2Engine[] = [];

function fileHash(p: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(pred: () => boolean, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (!pred()) {
    if (Date.now() - started > timeoutMs) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 25));
  }
}

function harness(opts: HarnessOptions = {}, binary = aria2c): Harness {
  return makeHarness({
    ...opts,
    services: { binaries: { resolve: (n) => (n === 'aria2c' ? binary : '') }, ...opts.services },
    engines: (s) => {
      const engine = new Aria2Engine(s);
      engines.push(engine);
      return { aria2: engine };
    },
  });
}

type Bencodable = number | string | Buffer | Bencodable[] | { [key: string]: Bencodable };

function bencode(v: Bencodable): Buffer {
  if (typeof v === 'number') return Buffer.from(`i${v}e`);
  if (typeof v === 'string') v = Buffer.from(v);
  if (Buffer.isBuffer(v)) return Buffer.concat([Buffer.from(`${v.length}:`), v]);
  if (Array.isArray(v)) return Buffer.concat([Buffer.from('l'), ...v.map(bencode), Buffer.from('e')]);
  const dict = v;
  return Buffer.concat([Buffer.from('d'), ...Object.keys(dict).sort().flatMap((k) => [bencode(k), bencode(dict[k])]), Buffer.from('e')]);
}

const PAYLOAD = content(700_000, 21);

beforeAll(async () => {
  staticRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-aria2-static-'));
  server = await startTestServer(staticRoot);
  fs.writeFileSync(path.join(staticRoot, 'payload.bin'), PAYLOAD);
  fs.writeFileSync(
    path.join(staticRoot, 'pack.meta4'),
    `<?xml version="1.0" encoding="UTF-8"?>
<metalink xmlns="urn:ietf:params:xml:ns:metalink">
  <file name="viameta.bin">
    <size>${PAYLOAD.length}</size>
    <hash type="sha-256">${sha256(PAYLOAD)}</hash>
    <url>${server.url}/static/payload.bin</url>
  </file>
</metalink>
`,
  );
  // A single-file torrent whose only source is a web seed, so no peers are needed.
  const pieceLength = 256 * 1024;
  const pieces: Buffer[] = [];
  for (let o = 0; o < PAYLOAD.length; o += pieceLength) pieces.push(crypto.createHash('sha1').update(PAYLOAD.subarray(o, o + pieceLength)).digest());
  fs.writeFileSync(
    path.join(staticRoot, 'pack.torrent'),
    bencode({ info: { length: PAYLOAD.length, name: 'seeded.bin', 'piece length': pieceLength, pieces: Buffer.concat(pieces) }, 'url-list': [`${server.url}/static/payload.bin`] }),
  );
});

afterAll(async () => {
  await server?.close();
  fs.rmSync(staticRoot, { recursive: true, force: true });
});

afterEach(async () => {
  if (h) {
    h.manager.dispose();
    await h.manager.idle();
  }
  const pids = engines.map((e) => e.pid).filter((pid) => pid > 0);
  for (const e of engines.splice(0)) await e.shutdown();
  await h?.cleanup();
  h = undefined;
  server.reset();
  // No aria2c process may be left behind.
  for (const pid of pids) expect(alive(pid)).toBe(false);
});

describe.skipIf(!aria2c)('aria2 engine', () => {
  it('downloads byte-exact with several connections', async () => {
    h = harness({ settings: { network: { splits: 4 } } });
    const size = 5 * MB + 123;
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/big.bin?size=${size}&seed=7`, engine: 'aria2' }], { start: true });
    expect(task.engine).toBe('aria2');
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(done.status).toBe('completed');
    expect(done.outputs).toHaveLength(1);
    expect(done.outputs[0].savedTo).toBe(path.join(h.downloadDir, 'big.bin'));
    expect(fs.statSync(done.outputs[0].savedTo).size).toBe(size);
    expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(size, 7)));
    expect(done.progress.total).toBe(size);
    expect(server.requests.filter((r) => r.headers.range).length).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(path.join(h.downloadDir, '.aio-incomplete'))).toBe(false);

    // The daemon command line is recorded once and does not contain the RPC secret.
    const { commandLines } = h.manager.getDetails(task.id)!;
    expect(commandLines).toHaveLength(1);
    expect(commandLines[0]).toContain('--enable-rpc');
    expect(commandLines[0]).toContain(`--stop-with-process=${process.pid}`);
    expect(commandLines[0]).not.toContain('rpc-secret');
    const conf = path.join(h.dataDir, 'aria2', 'aria2.conf');
    const secret = /^rpc-secret=([0-9a-f]{32,})\n$/.exec(fs.readFileSync(conf, 'utf8'))?.[1];
    expect(secret).toBeTruthy();
    expect(commandLines[0]).not.toContain(secret!);
    if (process.platform !== 'win32') expect(fs.statSync(conf).mode & 0o777).toBe(0o600);
  });

  it('uses the given file name and the Content-Disposition name', async () => {
    h = harness();
    const [named, served] = h.manager.addTasks(
      [
        { kind: 'file', url: `${server.url}/file/a.bin?size=200000&seed=2`, engine: 'aria2', file: { fileName: 'my name.dat' } },
        { kind: 'file', url: `${server.url}/file/b?size=200000&seed=3&cd=report%20final.pdf`, engine: 'aria2' },
      ],
      { start: true },
    );
    const a = await waitFor(h.manager, named.id, ['completed', 'failed']);
    const b = await waitFor(h.manager, served.id, ['completed', 'failed']);
    expect(a.error).toBe('');
    expect(b.error).toBe('');
    expect(path.basename(a.outputs[0].savedTo)).toBe('my name.dat');
    expect(path.basename(b.outputs[0].savedTo)).toBe('report final.pdf');
    expect(b.name).toBe('report final.pdf');
    expect(fileHash(a.outputs[0].savedTo)).toBe(sha256(content(200000, 2)));
    expect(fileHash(b.outputs[0].savedTo)).toBe(sha256(content(200000, 3)));
  });

  it('sends custom headers, referer, user agent and merged cookies', async () => {
    const cookies: CookieProvider = {
      header: async (profileId, url) => (profileId === 'p1' && url.startsWith(server.url) ? 'prof=1; sid=stale' : ''),
      exportNetscape: async () => 0,
      userAgent: () => '',
    };
    h = harness({ services: { cookies } });
    const url = `${server.url}/file/h.bin?size=300000&seed=8&needheader=X-Token:abc123&needcookie=sid:42`;
    const [task] = h.manager.addTasks(
      [
        {
          kind: 'file',
          url,
          engine: 'aria2',
          request: {
            headers: [
              { name: 'X-Token', value: 'abc123' },
              { name: 'X-Disabled', value: 'no', enabled: false },
            ],
            cookies: 'sid=42',
            referer: 'https://example.test/page',
            userAgent: 'AIO-Test/1.0',
            profileId: 'p1',
          },
        },
      ],
      { start: true },
    );
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(300000, 8)));
    const seen = server.requests.filter((r) => r.url.startsWith('/file/h.bin'));
    expect(seen.length).toBeGreaterThan(0);
    for (const r of seen) {
      expect(r.headers['x-token']).toBe('abc123');
      expect(r.headers['x-disabled']).toBeUndefined();
      expect(r.headers.referer).toBe('https://example.test/page');
      expect(r.headers['user-agent']).toBe('AIO-Test/1.0');
      const jar = String(r.headers.cookie)
        .split(';')
        .map((c) => c.trim())
        .sort();
      expect(jar).toEqual(['prof=1', 'sid=42']);
    }
  });

  it('pauses, keeps the control file and resumes without starting over', async () => {
    h = harness({ settings: { network: { splits: 4 } } });
    const size = 4 * MB;
    const url = `${server.url}/file/resume.bin?size=${size}&seed=12&throttle=150000`;
    const [task] = h.manager.addTasks([{ kind: 'file', url, engine: 'aria2' }], { start: true });
    const running = await waitUntil(h.manager, task.id, (t) => t.progress.downloaded > 600_000);
    expect(running.progress.total).toBe(size);
    expect(running.progress.connections).toBeGreaterThan(1);
    expect(running.progress.speed).toBeGreaterThan(0);
    h.manager.pause([task.id]);
    const paused = await waitFor(h.manager, task.id, ['paused']);
    const before = paused.progress.downloaded;
    expect(before).toBeGreaterThan(0);
    expect(before).toBeLessThan(size);
    const workDir = path.join(h.downloadDir, '.aio-incomplete', task.id);
    expect(fs.readdirSync(workDir).sort()).toEqual(['resume.bin', 'resume.bin.aria2']);

    server.reset();
    h.manager.start([task.id]);
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(size, 12)));
    // Ranges requested after the resume must only cover what was still missing.
    let requested = 0;
    let ranged = 0;
    for (const r of server.requests) {
      const m = /bytes=(\d+)-(\d*)/.exec(String(r.headers.range || ''));
      if (!m) continue;
      ranged++;
      requested += (m[2] ? Number(m[2]) : size - 1) - Number(m[1]) + 1;
    }
    expect(ranged).toBeGreaterThan(0);
    expect(requested).toBeLessThanOrEqual(size - before + 200_000);
  });

  it('cancel stops the transfer and removes the partial data', async () => {
    h = harness();
    const url = `${server.url}/file/cancel.bin?size=${4 * MB}&seed=15&throttle=150000`;
    const [task] = h.manager.addTasks([{ kind: 'file', url, engine: 'aria2' }], { start: true });
    await waitUntil(h.manager, task.id, (t) => t.progress.downloaded > 100_000);
    h.manager.cancel([task.id]);
    const canceled = await waitFor(h.manager, task.id, ['canceled']);
    expect(canceled.progress.downloaded).toBe(0);
    await new Promise((r) => setTimeout(r, 300));
    expect(fs.existsSync(path.join(h.downloadDir, '.aio-incomplete', task.id))).toBe(false);
    // aria2 really stopped: no request is still being served a second later.
    const hits = server.requests.length;
    await new Promise((r) => setTimeout(r, 700));
    expect(server.requests.length).toBe(hits);
  });

  it('honours the per-task and the global speed limit', async () => {
    h = harness();
    const size = 1_200_000;
    const run = async (name: string, speedLimit = 0) => {
      const [t] = h!.manager.addTasks([{ kind: 'file', url: `${server.url}/file/${name}?size=${size}&seed=14`, engine: 'aria2', file: { speedLimit } }], { start: true });
      const started = Date.now();
      const done = await waitFor(h!.manager, t.id, ['completed', 'failed']);
      expect(done.error).toBe('');
      expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(size, 14)));
      return Date.now() - started;
    };
    // The first download also starts the daemon; take the reference from the second one.
    await run('warmup.bin');
    const unlimited = await run('fast.bin');
    expect(unlimited).toBeLessThan(2000);
    // 1.2 MB at 300 kB/s takes about four seconds.
    expect(await run('task-limit.bin', 300_000)).toBeGreaterThan(2500);

    h.settings.set({ network: { speedLimitEnabled: true, speedLimit: 300_000 } });
    expect(await run('global-limit.bin')).toBeGreaterThan(2500);
    h.settings.set({ network: { speedLimitEnabled: false } });
    expect(await run('unlimited-again.bin')).toBeLessThan(2000);
  });

  it('reports readable errors from aria2', async () => {
    h = harness({ settings: { network: { retries: 1 } } });
    const [missing, forbidden] = h.manager.addTasks(
      [
        { kind: 'file', url: `${server.url}/missing/nothing.bin`, engine: 'aria2' },
        { kind: 'file', url: `${server.url}/file/locked.bin?size=1000&needheader=X-Key:1`, engine: 'aria2' },
      ],
      { start: true },
    );
    const a = await waitFor(h.manager, missing.id, ['completed', 'failed']);
    expect(a.status).toBe('failed');
    expect(a.error).toMatch(/not found/i);
    expect(a.error).toMatch(/\(aria2 code 3\)$/);
    const b = await waitFor(h.manager, forbidden.id, ['completed', 'failed']);
    expect(b.status).toBe('failed');
    expect(b.error).toMatch(/403.*\(aria2 code 22\)$/);
    expect(fs.readdirSync(h.downloadDir).filter((n) => !n.startsWith('.'))).toEqual([]);
  });

  it('rejects what aria2 cannot do before starting a transfer', async () => {
    h = harness();
    const [socks, post] = h.manager.addTasks(
      [
        { kind: 'file', url: `${server.url}/file/s.bin?size=1000`, engine: 'aria2', request: { proxy: 'socks5://127.0.0.1:1080' } },
        { kind: 'file', url: `${server.url}/file/p.bin?size=1000`, engine: 'aria2', request: { method: 'POST', body: { mode: 'raw', text: 'x', contentType: '' } } },
      ],
      { start: true },
    );
    const a = await waitFor(h.manager, socks.id, ['completed', 'failed']);
    expect(a.status).toBe('failed');
    expect(a.error).toMatch(/aria2 supports HTTP proxies only, not socks5/);
    const b = await waitFor(h.manager, post.id, ['completed', 'failed']);
    expect(b.status).toBe('failed');
    expect(b.error).toMatch(/aria2 can only send GET requests/);
    expect(server.requests).toHaveLength(0);
    // A task that asks for a direct connection downloads fine.
    const [direct] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/d.bin?size=50000&seed=4`, engine: 'aria2', request: { proxy: 'direct' } }], { start: true });
    const c = await waitFor(h.manager, direct.id, ['completed', 'failed']);
    expect(c.error).toBe('');
    expect(fileHash(c.outputs[0].savedTo)).toBe(sha256(content(50000, 4)));
  });

  it('points to the Binary Manager when aria2c is missing', async () => {
    h = harness({}, '');
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/x.bin?size=1000`, engine: 'aria2' }], { start: true });
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.status).toBe('failed');
    expect(done.error).toMatch(/aria2c was not found.*Binary Manager/);
    expect(engines[0].pid).toBe(0);
  });

  it('follows metalink and torrent files to the real download', async () => {
    h = harness();
    const [meta, torrent] = h.manager.addTasks(
      [
        { kind: 'file', url: `${server.url}/static/pack.meta4` },
        { kind: 'file', url: `${server.url}/static/pack.torrent` },
      ],
      { start: true },
    );
    // These URL types are routed to aria2 automatically.
    expect(meta.engine).toBe('aria2');
    expect(torrent.engine).toBe('aria2');
    for (const [task, name] of [
      [meta, 'viameta.bin'],
      [torrent, 'seeded.bin'],
    ] as const) {
      const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
      expect(done.error).toBe('');
      expect(done.outputs.map((o) => o.name)).toEqual([name]);
      expect(done.name).toBe(name);
      expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(PAYLOAD));
    }
    expect(fs.readdirSync(h.downloadDir).sort()).toEqual(['seeded.bin', 'viameta.bin']);
  });

  it('probes held tasks without starting the daemon', async () => {
    h = harness();
    const [file, magnet] = h.manager.addTasks(
      [
        { kind: 'file', url: `${server.url}/file/probe.bin?size=123456&cd=probed.bin`, engine: 'aria2' },
        { kind: 'file', url: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Some+Name' },
      ],
      { start: false },
    );
    const a = await waitUntil(h.manager, file.id, (t) => !!t.probe && !t.probing);
    expect(a.probe).toMatchObject({ ok: true, size: 123456, resumable: true, fileName: 'probed.bin' });
    expect(a.name).toBe('probed.bin');
    const b = await waitUntil(h.manager, magnet.id, (t) => !!t.probe && !t.probing);
    expect(b.engine).toBe('aria2');
    expect(b.probe).toMatchObject({ ok: true, size: -1, fileName: 'Some Name' });
    expect(engines[0].pid).toBe(0);
  });

  it('starts the daemon again when it died, also under a running download', async () => {
    h = harness({ settings: { network: { splits: 2 } } });
    const engine = engines[0];
    const [first] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/one.bin?size=300000&seed=16`, engine: 'aria2' }], { start: true });
    expect((await waitFor(h.manager, first.id, ['completed', 'failed'])).error).toBe('');
    const pid1 = engine.pid;
    expect(pid1).toBeGreaterThan(0);
    expect(alive(pid1)).toBe(true);

    process.kill(pid1, 'SIGKILL');
    await until(() => engine.pid === 0);
    const [second] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/two.bin?size=300000&seed=17`, engine: 'aria2' }], { start: true });
    const done2 = await waitFor(h.manager, second.id, ['completed', 'failed']);
    expect(done2.error).toBe('');
    expect(fileHash(done2.outputs[0].savedTo)).toBe(sha256(content(300000, 17)));
    const pid2 = engine.pid;
    expect(pid2).toBeGreaterThan(0);
    expect(pid2).not.toBe(pid1);

    const size = 2 * MB;
    const [third] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/three.bin?size=${size}&seed=18&throttle=300000`, engine: 'aria2' }], { start: true });
    await waitUntil(h.manager, third.id, (t) => t.progress.downloaded > 300_000);
    process.kill(pid2, 'SIGKILL');
    const done3 = await waitFor(h.manager, third.id, ['completed', 'failed']);
    expect(done3.error).toBe('');
    expect(fileHash(done3.outputs[0].savedTo)).toBe(sha256(content(size, 18)));
    expect(engine.pid).not.toBe(pid2);
    expect(h.manager.getDetails(third.id)!.log.some((l) => /aria2c stopped unexpectedly/.test(l.message))).toBe(true);
  });
});
