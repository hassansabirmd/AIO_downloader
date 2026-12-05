import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Task } from '../../src/shared/types';
import type { RunContext } from '../../src/main/core/services';
import { createExtractor } from '../../src/main/features/extract';
import { makeHarness, waitFor, type Harness } from './harness';
import { content, startTestServer, type TestServer } from './server';
import * as tools from './tools';

const PASSWORD = 'S3cret pass';
const FILES = ['alpha.bin', 'docs/50% notes.txt', 'docs/readme.txt'];

let tmp: string;
let srcDir: string;
let staticRoot: string;
let server: TestServer;
let h: Harness | undefined;
let outSeq = 0;

function fileHash(p: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function sevenZip(args: string[], cwd: string): void {
  execFileSync(tools.sevenZip(), args, { cwd, stdio: 'ignore' });
}

/** All files below `dir` as sorted forward-slash relative paths. */
function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else out.push(r);
    }
  };
  walk(dir, '');
  return out.sort();
}

function expectSourceFiles(dir: string): void {
  expect(tree(dir)).toEqual(FILES);
  for (const f of FILES) expect(fileHash(path.join(dir, f))).toBe(fileHash(path.join(srcDir, f)));
}

function newOutDir(): string {
  const dir = path.join(tmp, `out-${++outSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function fakeRun(signal: AbortSignal = new AbortController().signal) {
  const commands: string[] = [];
  const logs: string[] = [];
  const note = (m: string) => void logs.push(m);
  const run: RunContext = {
    task: {} as Task,
    workDir: tmp,
    signal,
    log: { trace: note, debug: note, info: note, warn: note, error: note, log: (_level, m) => note(m) },
    trace() {},
    progress() {},
    segments() {},
    command: (line) => void commands.push(line),
    setName() {},
    setProbe() {},
  };
  return { run, commands, logs };
}

const extract = createExtractor(() => tools.sevenZip());

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-extract-'));
  srcDir = path.join(tmp, 'src');
  staticRoot = path.join(tmp, 'static');
  fs.mkdirSync(path.join(srcDir, 'docs'), { recursive: true });
  fs.mkdirSync(staticRoot, { recursive: true });
  // Pseudo-random data does not compress, so the -v100k set really has several volumes.
  fs.writeFileSync(path.join(srcDir, 'alpha.bin'), content(450_000, 31));
  fs.writeFileSync(path.join(srcDir, 'docs', 'readme.txt'), 'hello from the archive\n'.repeat(50));
  fs.writeFileSync(path.join(srcDir, 'docs', '50% notes.txt'), 'a percent sign in a file name must not confuse the progress parser\n');

  const members = ['alpha.bin', 'docs'];
  sevenZip(['a', '-tzip', '-bso0', '-bsp0', path.join(staticRoot, 'bundle.zip'), ...members], srcDir);
  sevenZip(['a', '-bso0', '-bsp0', path.join(staticRoot, 'bundle.7z'), ...members], srcDir);
  sevenZip(['a', '-bso0', '-bsp0', `-p${PASSWORD}`, '-mhe=on', path.join(staticRoot, 'secret.7z'), ...members], srcDir);
  sevenZip(['a', '-bso0', '-bsp0', `-p${PASSWORD}`, path.join(staticRoot, 'secret.zip'), ...members], srcDir);
  sevenZip(['a', '-bso0', '-bsp0', '-v100k', path.join(staticRoot, 'vol.7z'), ...members], srcDir);
  server = await startTestServer(staticRoot);
});

afterAll(async () => {
  await server?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  server.reset();
});

function volumes(): string[] {
  return fs
    .readdirSync(staticRoot)
    .filter((n) => /^vol\.7z\.\d{3}$/.test(n))
    .sort();
}

describe('7-Zip extractor', () => {
  it('extracts zip and 7z archives and reports progress', async () => {
    for (const name of ['bundle.zip', 'bundle.7z']) {
      const out = newOutDir();
      const fractions: number[] = [];
      const { run, commands } = fakeRun();
      await extract(path.join(staticRoot, name), out, '', run, (f) => fractions.push(f));
      expectSourceFiles(out);
      expect(fractions.length).toBeGreaterThan(0);
      expect(fractions[fractions.length - 1]).toBe(1);
      for (const [i, f] of fractions.entries()) {
        expect(f).toBeGreaterThanOrEqual(i ? fractions[i - 1] : 0);
        expect(f).toBeLessThanOrEqual(1);
      }
      expect(commands).toHaveLength(1);
      expect(commands[0]).toContain(' x ');
      expect(commands[0]).toContain(name);
      expect(commands[0]).toContain('-bsp1');
    }
  });

  it('extracts password-protected archives and masks the password in the command line', async () => {
    for (const name of ['secret.7z', 'secret.zip']) {
      const out = newOutDir();
      const { run, commands } = fakeRun();
      await extract(path.join(staticRoot, name), out, PASSWORD, run, () => {});
      expectSourceFiles(out);
      expect(commands[0]).toContain('-p***');
      expect(commands[0]).not.toContain(PASSWORD);
      expect(commands[0]).not.toContain('S3cret');
    }
  });

  it('explains a wrong and a missing password', async () => {
    for (const name of ['secret.7z', 'secret.zip']) {
      const archive = path.join(staticRoot, name);
      await expect(extract(archive, newOutDir(), 'not-the-password', fakeRun().run, () => {})).rejects.toThrow(/Wrong password for secret/);
      await expect(extract(archive, newOutDir(), '', fakeRun().run, () => {})).rejects.toThrow(/password protected/);
    }
  });

  it('extracts a multi-volume set and explains a missing volume', async () => {
    const vols = volumes();
    expect(vols.length).toBeGreaterThanOrEqual(3);
    const out = newOutDir();
    await extract(path.join(staticRoot, vols[0]), out, '', fakeRun().run, () => {});
    expectSourceFiles(out);

    for (const missing of [1, vols.length - 1]) {
      const partial = newOutDir();
      for (const [i, v] of vols.entries()) if (i !== missing) fs.copyFileSync(path.join(staticRoot, v), path.join(partial, v));
      await expect(extract(path.join(partial, vols[0]), newOutDir(), '', fakeRun().run, () => {})).rejects.toThrow(/volume .* is missing or incomplete/);
    }
  });

  it('explains unsupported and damaged archives', async () => {
    const dir = newOutDir();
    // A RAR 5 signature followed by noise: the bundled 7za has no RAR support at all.
    const rar = path.join(dir, 'movie.bin');
    fs.writeFileSync(rar, Buffer.concat([Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]), content(4000, 5)]));
    await expect(extract(rar, newOutDir(), '', fakeRun().run, () => {})).rejects.toThrow(/RAR archive.*full 7-Zip/);

    const junk = path.join(dir, 'junk.zip');
    fs.writeFileSync(junk, content(5000, 6));
    await expect(extract(junk, newOutDir(), '', fakeRun().run, () => {})).rejects.toThrow(/not an archive 7-Zip can open/);

    const damaged = path.join(dir, 'damaged.zip');
    const bytes = Buffer.from(fs.readFileSync(path.join(staticRoot, 'bundle.zip')));
    bytes.fill(0x55, 200_000, 200_064);
    fs.writeFileSync(damaged, bytes);
    await expect(extract(damaged, newOutDir(), '', fakeRun().run, () => {})).rejects.toThrow(/damaged\.zip is damaged/);

    await expect(extract(path.join(dir, 'nothing.7z'), newOutDir(), '', fakeRun().run, () => {})).rejects.toThrow(/Archive not found/);
    await expect(createExtractor(() => '')(junk, newOutDir(), '', fakeRun().run, () => {})).rejects.toThrow(/7-Zip was not found/);
  });

  it('kills 7-Zip when the task is aborted', async () => {
    const dir = newOutDir();
    const big = path.join(dir, 'big.bin');
    const size = 96 * 1024 * 1024;
    const fd = fs.openSync(big, 'w');
    for (let i = 0; i < 12; i++) fs.writeSync(fd, content(8 * 1024 * 1024, 40 + i));
    fs.closeSync(fd);
    const archive = path.join(dir, 'big.7z');
    sevenZip(['a', '-mx0', '-bso0', '-bsp0', archive, 'big.bin'], dir);

    const out = newOutDir();
    const ac = new AbortController();
    const { run } = fakeRun(ac.signal);
    // The command line is recorded right before the process starts.
    run.command = () => void setImmediate(() => ac.abort());
    await expect(extract(archive, out, '', run, () => {})).rejects.toMatchObject({ name: 'AbortError' });
    await new Promise((r) => setTimeout(r, 300));
    // What is there is not the whole file. The content is compared, not the size: on Windows
    // 7-Zip reserves the full size before it writes the first byte.
    const partial = path.join(out, 'big.bin');
    const state = () => (fs.existsSync(partial) ? `${fs.statSync(partial).size}:${fileHash(partial)}` : 'none');
    const before = state();
    expect(before).not.toBe(`${size}:${fileHash(big)}`);
    // Nothing keeps writing: the process is really gone.
    await new Promise((r) => setTimeout(r, 400));
    expect(state()).toBe(before);
  });
});

describe('extraction in the pipeline', () => {
  const withExtractor = () => makeHarness({ deps: () => ({ extract: createExtractor(() => tools.sevenZip()) }) });

  it('extracts a downloaded zip into a sub folder and deletes the archive', async () => {
    h = withExtractor();
    const [task] = h.manager.addTasks(
      [{ kind: 'file', url: `${server.url}/static/bundle.zip`, file: { extract: { enabled: true, deleteArchive: true, toSubfolder: true, password: '' } } }],
      { start: true },
    );
    const done = await waitFor(h.manager, task.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(done.status).toBe('completed');
    expect(done.stages.find((s) => s.id === 'extract')?.status).toBe('done');
    expect(fs.readdirSync(h.downloadDir)).toEqual(['bundle']);
    expectSourceFiles(path.join(h.downloadDir, 'bundle'));
    expect(done.outputs.map((o) => `${o.dir}/${o.name}`).sort()).toEqual(FILES.map((f) => `bundle/${f}`).sort());
    for (const o of done.outputs) expect(o.savedTo).toBe(path.join(h.downloadDir, o.dir, o.name));
    const details = h.manager.getDetails(task.id)!;
    expect(details.commandLines.some((c) => c.includes(' x ') && c.includes('bundle.zip'))).toBe(true);
  });

  it('uses the task password and keeps the archive when asked to', async () => {
    h = withExtractor();
    const [ok, bad] = h.manager.addTasks(
      [
        { kind: 'file', url: `${server.url}/static/secret.7z`, subDir: 'ok', file: { extract: { enabled: true, deleteArchive: false, toSubfolder: false, password: PASSWORD } } },
        { kind: 'file', url: `${server.url}/static/secret.7z`, subDir: 'bad', file: { extract: { enabled: true, deleteArchive: true, toSubfolder: true, password: 'nope' } } },
      ],
      { start: true },
    );
    const done = await waitFor(h.manager, ok.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(tree(path.join(h.downloadDir, 'ok'))).toEqual([...FILES, 'secret.7z'].sort());
    for (const f of FILES) expect(fileHash(path.join(h.downloadDir, 'ok', f))).toBe(fileHash(path.join(srcDir, f)));
    expect(h.manager.getDetails(ok.id)!.commandLines.join('\n')).not.toContain(PASSWORD);

    const failed = await waitFor(h.manager, bad.id, ['completed', 'failed']);
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatch(/Wrong password for secret\.7z/);
    expect(failed.stages.find((s) => s.id === 'extract')?.status).toBe('failed');
    expect(fs.existsSync(path.join(h.downloadDir, 'bad'))).toBe(false);
  });

  it('joins a multi-volume archive by extracting it', async () => {
    h = withExtractor();
    const urls = volumes().map((v) => `${server.url}/static/${v}`);
    const group = h.manager.addMultipart({ name: 'vol', urls, join: { mode: 'extract', outputName: '', keepParts: false }, base: { kind: 'file' } }, { start: true });
    const done = await waitFor(h.manager, group.id, ['completed', 'failed']);
    expect(done.error).toBe('');
    expect(done.status).toBe('completed');
    expect(done.stages.find((s) => s.id === 'join')?.status).toBe('done');
    // Only the extracted files are stored; the volumes and the temporary folder are gone.
    expectSourceFiles(h.downloadDir);
    expect(done.outputs).toHaveLength(FILES.length);
  });
});
