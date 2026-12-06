import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ExcelJS from 'exceljs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PipelinePlugins } from '../../src/main/core/services';
import { PluginHost } from '../../src/main/plugins/host';
import { CSV_FILE, HIDDEN, JOURNAL_FILE, SHEET_COLUMNS, XLSX_FILE } from '../../src/main/plugins/sheet';
import type { DeepPartial, ScriptDef, Settings, Task } from '../../src/shared/types';
import { makeHarness, waitFor, waitUntil, type Harness, type HarnessOptions } from './harness';
import { content, sha256, startTestServer, type TestServer } from './server';
import { python, rclone } from './tools';

const RUNNER = path.resolve(__dirname, '../../resources/script-runner.cjs');
const EXAMPLES = path.resolve(__dirname, '../../examples/scripts');
const PYTHON = python();
const RCLONE = rclone();

type PluginHarness = Harness & { host: PluginHost };

let server: TestServer;
let h: PluginHarness | undefined;
let fixtures: string;

/** The harness needs the plugins before its services exist, so it gets a forwarder to a host created right after. */
function makePluginHarness(opts: HarnessOptions = {}): PluginHarness {
  let host: PluginHost | null = null;
  const need = (): PluginHost => {
    if (!host) throw new Error('plugin host is not ready');
    return host;
  };
  const forward: PipelinePlugins = {
    beforeDownload: (task, run) => need().beforeDownload(task, run),
    hasTransform: (task) => need().hasTransform(task),
    transform: (task, run) => need().transform(task, run),
    upload: (task, file, run, onFraction) => need().upload(task, file, run, onFraction),
    shouldRecord: (task) => need().shouldRecord(task),
    record: (task, outcome) => need().record(task, outcome),
  };
  const base = makeHarness({ ...opts, plugins: forward });
  host = new PluginHost(base.services, { runnerPath: RUNNER, appVersion: '9.9.9', getTask: (id) => base.manager.get(id) });
  return Object.assign(base, { host });
}

function script(id: string, target: string, extra: Partial<ScriptDef> = {}): ScriptDef {
  return { id, name: id, mode: 'js', target, timeoutSec: 60, params: {}, useShell: false, ...extra };
}

function withScripts(scripts: ScriptDef[], defaultScriptId = scripts[0]?.id ?? '', more: DeepPartial<Settings> = {}): DeepPartial<Settings> {
  return { ...more, plugins: { ...(more.plugins ?? {}), script: { enabled: true, scripts, defaultScriptId } } };
}

function fixture(name: string, source: string): string {
  const file = path.join(fixtures, name);
  fs.writeFileSync(file, source);
  return file;
}

function fileHash(p: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

async function finished(id: string): Promise<Task> {
  return waitFor(h!.manager, id, ['completed', 'failed']);
}

function taskLog(id: string): string {
  return (h!.manager.getDetails(id)?.log ?? []).map((l) => `${l.level} ${l.message}`).join('\n');
}

function decryptGcm(file: string, meta: Record<string, unknown>): Buffer {
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(String(meta.key), 'hex'), Buffer.from(String(meta.iv), 'hex'));
  decipher.setAuthTag(Buffer.from(String(meta.tag), 'hex'));
  return Buffer.concat([decipher.update(fs.readFileSync(file)), decipher.final()]);
}

/** Minimal RFC 4180 reader for the assertions below. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\r' && text[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i++;
    } else field += c;
  }
  if (field || row.length) rows.push([...row, field]);
  return rows;
}

function readCsv(dir: string): { bom: boolean; header: string[]; rows: Record<string, string>[] } {
  const raw = fs.readFileSync(path.join(dir, CSV_FILE), 'utf8');
  const [header, ...data] = parseCsv(raw.replace(/^\ufeff/, ''));
  return { bom: raw.startsWith('\ufeff'), header, rows: data.map((r) => Object.fromEntries(header.map((title, i) => [title, r[i] ?? '']))) };
}

async function readXlsx(dir: string): Promise<{ sheet: ExcelJS.Worksheet; header: string[]; rows: Record<string, ExcelJS.CellValue>[] }> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path.join(dir, XLSX_FILE));
  const sheet = wb.getWorksheet('Downloads')!;
  const header = SHEET_COLUMNS.map((_, i) => String(sheet.getRow(1).getCell(i + 1).value));
  const rows: Record<string, ExcelJS.CellValue>[] = [];
  for (let r = 2; r <= sheet.rowCount; r++) {
    rows.push(Object.fromEntries(header.map((title, i) => [title, sheet.getRow(r).getCell(i + 1).value])));
  }
  return { sheet, header, rows };
}

const ENCRYPT_JS = path.join(EXAMPLES, 'encrypt-aes-256-gcm.js');
const TITLES = SHEET_COLUMNS.map((c) => c.title);

beforeAll(async () => {
  server = await startTestServer();
  fixtures = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-plugin-fixtures-'));
});
afterAll(async () => {
  await server.close();
  fs.rmSync(fixtures, { recursive: true, force: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (h) {
    await h.host.dispose();
    await h.cleanup();
  }
  h = undefined;
  server.reset();
});

describe('script plugin, JS mode', () => {
  it('encrypts with the example script and stores a renamed file in a nested folder', async () => {
    h = makePluginHarness({
      settings: withScripts([script('enc', ENCRYPT_JS, { name: 'Encrypt', params: { obfuscate: 'true', dir: 'vault/{kind}' } })]),
    });
    const size = 1_300_000;
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/secret.bin?size=${size}&seed=5` }], { start: true });
    const done = await finished(task.id);
    expect(done.error).toBe('');
    expect(done.status).toBe('completed');
    expect(done.stages.map((s) => `${s.id}:${s.status}`)).toEqual(['download:done', 'script:done', 'store:done']);

    expect(done.outputs).toHaveLength(1);
    const out = done.outputs[0];
    expect(out.name).toMatch(/^[0-9a-f]{32}\.bin$/);
    expect(out.dir).toBe('vault/file');
    expect(out.originalName).toBe('secret.bin');
    expect(out.savedTo).toBe(path.join(h.downloadDir, 'vault', 'file', out.name));
    expect(out.size).toBe(size);
    expect(out.hashes).toEqual({});

    // Stored bytes are ciphertext; nothing else was left behind.
    const plain = content(size, 5);
    expect(fs.readFileSync(out.savedTo).equals(plain)).toBe(false);
    expect(fs.readdirSync(h.downloadDir)).toEqual(['vault']);
    expect(fs.readdirSync(path.join(h.downloadDir, 'vault', 'file'))).toEqual([out.name]);

    expect(out.meta.algorithm).toBe('aes-256-gcm');
    expect(String(out.meta.key)).toMatch(/^[0-9a-f]{64}$/);
    expect(String(out.meta.iv)).toMatch(/^[0-9a-f]{24}$/);
    expect(String(out.meta.tag)).toMatch(/^[0-9a-f]{32}$/);
    expect(out.meta.originalName).toBe('secret.bin');
    expect(decryptGcm(out.savedTo, out.meta).equals(plain)).toBe(true);

    // The standalone decrypt tool restores the file, and refuses a wrong tag without leaving output behind.
    const tool = path.join(EXAMPLES, 'decrypt-aes-256-gcm.js');
    const restored = path.join(h.root, 'restored.bin');
    const args = ['--in', out.savedTo, '--out', restored, '--key', String(out.meta.key), '--iv', String(out.meta.iv)];
    const ok = spawnSync(process.execPath, [tool, ...args, '--tag', String(out.meta.tag)], { encoding: 'utf8' });
    expect(ok.stderr).toBe('');
    expect(ok.status).toBe(0);
    expect(fileHash(restored)).toBe(sha256(plain));
    const wrong = path.join(h.root, 'wrong.bin');
    const bad = spawnSync(process.execPath, [tool, '--in', out.savedTo, '--out', wrong, '--key', String(out.meta.key), '--iv', String(out.meta.iv), '--tag', '00'.repeat(16)], {
      encoding: 'utf8',
    });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('Authentication failed');
    expect(fs.existsSync(wrong)).toBe(false);
    expect(fs.existsSync(`${wrong}.part`)).toBe(false);
  });

  it('renames in beforeDownload and sorts into folders in transform without touching the content', async () => {
    const def = script('sort', path.join(EXAMPLES, 'rename-nested.js'), { params: { name: '{stem}-final{ext}', tidy: 'true', prefix: 'x-' } });
    h = makePluginHarness({ settings: withScripts([def], 'sort', { verify: { alwaysHash: 'sha256' } }) });
    const size = 40_000;
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/Some%20Movie.MP4?size=${size}&seed=6`, subDir: 'inbox' }], { start: true });
    const done = await finished(task.id);
    expect(done.error).toBe('');
    // beforeDownload: fixed name and a folder per site below the task's own sub folder.
    expect(done.file.fileName).toBe('Some Movie-final.MP4');
    expect(done.subDir).toBe('inbox/127.0.0.1');
    expect(done.meta.sortedBy).toBe('rename-nested');
    // transform: type folder, tidy name, prefix.
    const out = done.outputs[0];
    expect(out.dir).toBe('video');
    expect(out.name).toBe('x-some-movie-final.mp4');
    expect(out.savedTo).toBe(path.join(h.downloadDir, 'inbox', '127.0.0.1', 'video', 'x-some-movie-final.mp4'));
    // Same file: the hash from the verify stage and the original name survive the rename.
    expect(out.originalName).toBe('Some Movie-final.MP4');
    expect(out.hashes.sha256).toBe(sha256(content(size, 6)));
    expect(fileHash(out.savedTo)).toBe(sha256(content(size, 6)));
  });

  it('applies name, dir, headers and meta returned by beforeDownload', async () => {
    const file = fixture(
      'before.js',
      `exports.beforeDownload = (ctx) => {
        ctx.log('group=' + JSON.stringify(ctx.task.group) + ' files=' + ctx.files.length + ' app=' + ctx.app.version);
        return {
          name: 'renamed:by*script.dat',
          dir: '../up/one\\\\two',
          headers: { 'X-Token': ctx.params.token, 'Bad Header': 'x', 'X-Injected': 'a\\r\\nEvil: 1' },
          meta: { note: 'from beforeDownload', ua: ctx.task.request.userAgent },
        };
      };`,
    );
    h = makePluginHarness({ settings: withScripts([script('before', file, { params: { token: 'abc' } })]) });
    const [task] = h.manager.addTasks(
      [{ kind: 'file', url: `${server.url}/file/original.bin?size=3000&seed=8&needheader=X-Token:abc`, request: { userAgent: 'UA/1' } }],
      { start: true },
    );
    const done = await finished(task.id);
    expect(done.error).toBe('');
    expect(done.name).toBe('renamed_by_script.dat');
    expect(done.subDir).toBe('up/one/two');
    expect(done.outputs[0].savedTo).toBe(path.join(h.downloadDir, 'up', 'one', 'two', 'renamed_by_script.dat'));
    expect(done.meta).toMatchObject({ note: 'from beforeDownload', ua: 'UA/1', beforeDownloadDone: true });
    expect(done.request.headers).toEqual([{ name: 'X-Token', value: 'abc', enabled: true }]);
    expect(server.requests.every((r) => r.headers['x-token'] === 'abc' && r.headers.evil === undefined)).toBe(true);
    const log = taskLog(task.id);
    expect(log).toContain('script: group=null files=0 app=9.9.9');
    expect(log).toContain('ignoring invalid header "Bad Header"');
    expect(log).toContain('ignoring invalid header "X-Injected"');
  });

  it('fails the task when beforeDownload asks to skip it', async () => {
    const file = fixture('skip.js', `exports.beforeDownload = (ctx) => ({ skip: /blocked/.test(ctx.task.url), reason: 'host is on the block list' });`);
    h = makePluginHarness({ settings: withScripts([script('skip', file)]) });
    const [blocked, allowed] = h.manager.addTasks(
      [
        { kind: 'file', url: `${server.url}/file/blocked.bin?size=1000` },
        { kind: 'file', url: `${server.url}/file/fine.bin?size=1000` },
      ],
      { start: true },
    );
    const a = await finished(blocked.id);
    expect(a.status).toBe('failed');
    expect(a.error).toBe('Skipped by script: host is on the block list');
    expect(server.hits.get('/file/blocked.bin')).toBeUndefined();
    const b = await finished(allowed.id);
    expect(b.status).toBe('completed');
  });

  it('stops a script that exceeds its timeout', async () => {
    const file = fixture('slow.js', `exports.transform = () => new Promise((resolve) => setTimeout(resolve, 60000));`);
    h = makePluginHarness({ settings: withScripts([script('slow', file, { name: 'Slow one', timeoutSec: 1 })]) });
    const t0 = Date.now();
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/t.bin?size=1000` }], { start: true });
    const done = await finished(task.id);
    expect(done.status).toBe('failed');
    expect(done.error).toBe('Script "Slow one" timed out after 1 s and was stopped');
    expect(done.stages.find((s) => s.id === 'script')?.status).toBe('failed');
    expect(Date.now() - t0).toBeLessThan(15_000);
    // Nothing was stored.
    expect(fs.readdirSync(h.downloadDir).filter((n) => !n.startsWith('.'))).toEqual([]);
  });

  it('reports a script error with its message and keeps the download for a retry', async () => {
    const file = fixture(
      'boom.js',
      `const fs = require('node:fs');
      exports.transform = (ctx) => {
        if (!fs.existsSync(ctx.params.marker)) {
          fs.writeFileSync(ctx.tmpPath('leftover.tmp'), 'x');
          fs.writeFileSync(ctx.params.marker, '1');
          throw new Error('boom: disk on fire');
        }
        if (fs.existsSync(ctx.tmpPath('leftover.tmp'))) throw new Error('work folder was not cleaned');
        return {};
      };`,
    );
    const marker = path.join(fixtures, `marker-${Date.now()}`);
    h = makePluginHarness({ settings: withScripts([script('boom', file, { name: 'Boom', params: { marker } })]) });
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/keep.bin?size=5000&seed=9` }], { start: true });
    const failed = await finished(task.id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toBe('Script "Boom" failed with exit code 1: boom: disk on fire');
    expect(taskLog(task.id)).toContain('error script: boom: disk on fire');

    // The second attempt reuses the downloaded file and starts with an empty work folder.
    server.reset();
    h.manager.retry([task.id]);
    const done = await finished(task.id);
    expect(done.error).toBe('');
    expect(server.requests).toHaveLength(0);
    expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(5000, 9)));
  });

  it('keeps console output of a script out of the protocol', async () => {
    const file = fixture(
      'noisy.js',
      `exports.transform = async (ctx) => {
        console.log('hello %s', 'from console.log');
        console.error('careful');
        process.stdout.write('{"type":"result","files":[]}\\n');
        process.stdout.write('half a line');
        ctx.progress(0.5, 'half way');
        ctx.log('explicit warning', 'warn');
        return { meta: { noisy: true } };
      };`,
    );
    h = makePluginHarness({ settings: withScripts([script('noisy', file)]) });
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/n.bin?size=2000&seed=3` }], { start: true });
    const done = await finished(task.id);
    expect(done.error).toBe('');
    // The fake result line printed by the script was not taken as the result.
    expect(done.outputs).toHaveLength(1);
    expect(done.meta.noisy).toBe(true);
    expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(2000, 3)));
    const log = taskLog(task.id);
    expect(log).toContain('info script: hello from console.log');
    expect(log).toContain('error script: careful');
    expect(log).toContain('info script: {"type":"result","files":[]}');
    expect(log).toContain('info script: half a line');
    expect(log).toContain('warn script: explicit warning');
  });

  it('rejects result files that are missing or outside the work folder', async () => {
    const file = fixture(
      'badpaths.js',
      `exports.transform = (ctx) => ({ files: [{ path: ctx.params.mode === 'missing' ? ctx.tmpPath('nope.bin') : __filename }], deleteInputs: true });`,
    );
    h = makePluginHarness({
      settings: withScripts([script('missing', file, { params: { mode: 'missing' } }), script('outside', file, { params: { mode: 'outside' } })], ''),
    });
    const [a, b] = h.manager.addTasks(
      [
        { kind: 'file', url: `${server.url}/file/a.bin?size=1000`, post: { scriptId: 'missing' } },
        { kind: 'file', url: `${server.url}/file/b.bin?size=1000`, post: { scriptId: 'outside' } },
      ],
      { start: true },
    );
    const missing = await finished(a.id);
    expect(missing.status).toBe('failed');
    expect(missing.error).toContain('Script returned a file that does not exist');
    const outside = await finished(b.id);
    expect(outside.status).toBe('failed');
    expect(outside.error).toContain("outside the task's work folder");
    // Neither the foreign file nor the inputs were touched.
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.existsSync(outside.outputs[0].path)).toBe(true);
  });

  it('fails instead of silently skipping a script that no longer exists', async () => {
    h = makePluginHarness({ settings: withScripts([script('enc', ENCRYPT_JS)], '') });
    const [ghost, none] = h.manager.addTasks(
      [
        { kind: 'file', url: `${server.url}/file/g.bin?size=1000`, post: { scriptId: 'ghost' } },
        { kind: 'file', url: `${server.url}/file/plain.bin?size=1000&seed=2`, post: { scriptId: '' } },
      ],
      { start: true },
    );
    const a = await finished(ghost.id);
    expect(a.status).toBe('failed');
    expect(a.error).toContain('"ghost") no longer exists');
    expect(h.host.scriptFor(a)).toBeNull();
    // No script selected and an empty default: the pipeline has no script stage at all.
    const b = await finished(none.id);
    expect(b.status).toBe('completed');
    expect(b.stages.map((s) => s.id)).toEqual(['download', 'store']);
    expect(h.host.scriptFor(h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/d.bin?size=10` }], { start: false })[0])).toBeNull();
    h.settings.set({ plugins: { script: { defaultScriptId: 'enc' } } });
    expect(h.host.scriptFor(b)).toBeNull();
    expect(h.host.scriptFor({ ...b, post: { ...b.post, scriptId: 'default' } })?.id).toBe('enc');
    h.settings.set({ plugins: { script: { enabled: false } } });
    expect(h.host.scriptFor({ ...b, post: { ...b.post, scriptId: 'enc' } })).toBeNull();
  });

  it('kills the script process tree when the task is paused', async () => {
    const pidFile = path.join(fixtures, `pids-${Date.now()}.txt`);
    const file = fixture(
      'hang.js',
      `const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      exports.transform = (ctx) => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        fs.writeFileSync(ctx.params.pidFile, process.pid + ' ' + child.pid);
        return new Promise(() => {});
      };`,
    );
    h = makePluginHarness({ settings: withScripts([script('hang', file, { params: { pidFile }, timeoutSec: 0 })]) });
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/p.bin?size=1000` }], { start: true });
    await waitUntil(h.manager, task.id, (t) => t.stage === 'script' && fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').includes(' '));
    const pids = fs.readFileSync(pidFile, 'utf8').split(' ').map(Number);
    h.manager.pause([task.id]);
    const paused = await waitFor(h.manager, task.id, ['paused']);
    expect(paused.stages.find((s) => s.id === 'script')?.status).toBe('pending');
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 100 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 50));
    expect(pids.map(alive)).toEqual([false, false]);
  });

  it('passes group information to scripts and leaves the parts of a multi-part set alone', async () => {
    const file = fixture(
      'group.js',
      `exports.beforeDownload = (ctx) => ({ name: 'renamed-' + ctx.task.name, dir: 'elsewhere', meta: { seenGroup: ctx.task.group } });
      exports.transform = (ctx) => ({
        files: ctx.files.map((f) => ({ path: f.path, name: 'joined-' + f.name, meta: { group: ctx.task.group } })),
      });`,
    );
    h = makePluginHarness({ settings: withScripts([script('group', file)]) });
    const total = 300_000;
    const urls = [1, 2, 3].map((i) => `${server.url}/parts/set.bin.00${i}?total=${total}&parts=3&seed=44`);
    const group = h.manager.addMultipart(
      { name: 'set.bin', urls, join: { mode: 'concat', outputName: 'set.bin', keepParts: false }, base: { kind: 'file' } },
      { start: true },
    );
    const done = await finished(group.id);
    expect(done.error).toBe('');
    expect(done.outputs).toHaveLength(1);
    expect(done.outputs[0].name).toBe('joined-set.bin');
    expect(done.outputs[0].meta.group).toEqual({ type: 'multipart', index: 0, count: 3, name: 'set.bin' });
    expect(fileHash(done.outputs[0].savedTo)).toBe(sha256(content(total, 44)));
    const parts = done.group!.childIds.map((id) => h!.manager.get(id)!);
    expect(parts.map((p) => p.meta.seenGroup)).toEqual([0, 1, 2].map((index) => ({ type: 'multipart', index, count: 3, name: 'set.bin' })));
    expect(parts.every((p) => p.file.fileName === '' && p.subDir === '')).toBe(true);
    expect(taskLog(parts[0].id)).toContain('"name" is ignored for a part of a multi-part download');
  });

  it('script tester runs a hook against a copy of the sample file', async () => {
    h = makePluginHarness();
    const sample = path.join(h.root, 'my sample.txt');
    fs.writeFileSync(sample, 'sample content\n'.repeat(1000));
    const before = fileHash(sample);

    const workDir = path.join(h.root, 'tester-1');
    const def = script('enc', ENCRYPT_JS, { params: { dir: 'tested' } });
    const res = await h.host.scripts.test(def, 'transform', sample, workDir);
    expect(res.error).toBe('');
    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.commandLine).toContain('script-runner.cjs');
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
    const result = res.result as { files: { path: string; name: string; dir: string; meta: Record<string, unknown> }[]; deleteInputs: boolean };
    expect(result.files[0].name).toBe('my sample.txt.enc');
    expect(result.files[0].dir).toBe('tested');
    expect(result.deleteInputs).toBe(true);
    expect(decryptGcm(result.files[0].path, result.files[0].meta).toString()).toBe('sample content\n'.repeat(1000));
    expect(res.log.some((l) => l.scope === 'script' && l.message.includes('encrypted my sample.txt'))).toBe(true);
    expect(res.log.some((l) => l.message.startsWith('output: tested/my sample.txt.enc'))).toBe(true);
    // Only the copy inside the work folder was handed to the script.
    expect(fileHash(sample)).toBe(before);
    expect(result.files[0].path.startsWith(workDir)).toBe(true);

    // No sample: a generated file is used. beforeDownload gets no files.
    const generated = await h.host.scripts.test(def, 'transform', '', path.join(h.root, 'tester-2'));
    expect(generated.ok).toBe(true);
    expect((generated.result as typeof result).files[0].name).toBe('sample.bin.enc');
    const hookless = await h.host.scripts.test(def, 'beforeDownload', '', path.join(h.root, 'tester-3'));
    expect(hookless.ok).toBe(true);
    expect(hookless.result).toEqual({});

    const failing = await h.host.scripts.test(script('bad', fixture('throws.js', `exports.transform = () => { throw new Error('nope'); };`)), 'transform', sample, path.join(h.root, 'tester-4'));
    expect(failing.ok).toBe(false);
    expect(failing.exitCode).toBe(1);
    expect(failing.error).toContain('failed with exit code 1: nope');
    const invalid = await h.host.scripts.test(script('inv', fixture('invalid.js', `exports.transform = () => ({ files: 'everything' });`)), 'transform', sample, path.join(h.root, 'tester-5'));
    expect(invalid.ok).toBe(false);
    expect(invalid.error).toContain('"files" must be an array');
    const unset = await h.host.scripts.test(script('unset', ''), 'transform', sample, path.join(h.root, 'tester-6'));
    expect(unset.ok).toBe(false);
    expect(unset.error).toContain('has no file selected');
  });
});

describe.skipIf(!PYTHON)('script plugin, command mode', () => {
  const quoted = (p: string) => `"${p}"`;

  it('runs a Python script that renames a file and adds metadata', async () => {
    const file = fixture(
      'rename.py',
      [
        'import json, sys',
        'req = json.load(sys.stdin)',
        'print("starting " + req["hook"])',
        'sys.stderr.write("diagnostics on stderr\\n")',
        'if req["hook"] == "transform":',
        '    files = [{"path": f["path"], "name": req["params"]["prefix"] + f["name"], "dir": "from/python", "meta": {"tool": "python", "size": f["size"]}} for f in req["files"]]',
        '    print(json.dumps({"type": "progress", "value": 0.5, "message": "half"}))',
        '    print(json.dumps({"type": "result", "files": files, "meta": {"hook": req["hook"], "protocol": req["protocol"]}}))',
        'else:',
        '    print(json.dumps({"type": "result"}))',
      ].join('\n'),
    );
    const direct = script('py', `${quoted(PYTHON)} ${quoted(file)}`, { mode: 'command', params: { prefix: 'py-' } });
    const viaShell = script('pysh', `${quoted(PYTHON)} ${quoted(file)}`, { mode: 'command', useShell: true, params: { prefix: 'sh-' } });
    h = makePluginHarness({ settings: withScripts([direct, viaShell], 'py') });
    const [a, b] = h.manager.addTasks(
      [
        { kind: 'file', url: `${server.url}/file/data.bin?size=7000&seed=11` },
        { kind: 'file', url: `${server.url}/file/data.bin?size=7000&seed=12`, post: { scriptId: 'pysh' } },
      ],
      { start: true },
    );
    const first = await finished(a.id);
    expect(first.error).toBe('');
    expect(first.outputs[0].savedTo).toBe(path.join(h.downloadDir, 'from', 'python', 'py-data.bin'));
    expect(first.outputs[0].meta).toEqual({ tool: 'python', size: 7000 });
    expect(first.outputs[0].originalName).toBe('data.bin');
    expect(first.meta).toMatchObject({ hook: 'transform', protocol: 1 });
    expect(fileHash(first.outputs[0].savedTo)).toBe(sha256(content(7000, 11)));
    const log = taskLog(a.id);
    expect(log).toContain('info script: starting transform');
    expect(log).toContain('warn script: diagnostics on stderr');

    const second = await finished(b.id);
    expect(second.error).toBe('');
    expect(second.outputs[0].savedTo).toBe(path.join(h.downloadDir, 'from', 'python', 'sh-data.bin'));
    expect(fileHash(second.outputs[0].savedTo)).toBe(sha256(content(7000, 12)));
  });

  it('round-trips the Python AES-256-GCM example', async () => {
    const example = path.join(EXAMPLES, 'encrypt_aes_256_gcm.py');
    h = makePluginHarness({
      settings: withScripts([script('pyenc', `${quoted(PYTHON)} ${quoted(example)}`, { mode: 'command', params: { dir: 'vault/{host}' } })]),
    });
    const size = 2_500_000;
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/report.pdf?size=${size}&seed=13` }], { start: true });
    const done = await finished(task.id);
    expect(done.error).toBe('');
    const out = done.outputs[0];
    expect(out.savedTo).toBe(path.join(h.downloadDir, 'vault', '127.0.0.1', 'report.pdf.enc'));
    expect(out.originalName).toBe('report.pdf');
    expect(out.meta).toMatchObject({ algorithm: 'aes-256-gcm', originalName: 'report.pdf', originalSize: size });
    const plain = content(size, 13);
    expect(fs.readFileSync(out.savedTo).equals(plain)).toBe(false);
    // Same format as the JS example: Node decrypts what Python (OpenSSL through ctypes) encrypted.
    expect(decryptGcm(out.savedTo, out.meta).equals(plain)).toBe(true);
    // And the script's own decrypt mode works too.
    const restored = path.join(h.root, 'restored.pdf');
    const r = spawnSync(PYTHON, [example, '--decrypt', out.savedTo, restored, String(out.meta.key), String(out.meta.iv), String(out.meta.tag)], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(fileHash(restored)).toBe(sha256(plain));
  });

  it('fails with the last error line on a non-zero exit code, and when no result is printed', async () => {
    const exit3 = script('exit3', `${quoted(PYTHON)} -c "import sys; print('working'); sys.stderr.write('bad things happened\\n'); sys.exit(3)"`, { mode: 'command', name: 'Exit 3' });
    const silent = script('silent', `${quoted(PYTHON)} -c "print('all good, but no result')"`, { mode: 'command', name: 'Silent' });
    const absent = script('absent', 'aio-no-such-program --flag', { mode: 'command', name: 'Absent' });
    h = makePluginHarness({ settings: withScripts([exit3, silent, absent], '') });
    const tasks = h.manager.addTasks(
      ['exit3', 'silent', 'absent'].map((scriptId, i) => ({ kind: 'file' as const, url: `${server.url}/file/c${i}.bin?size=500`, post: { scriptId } })),
      { start: true },
    );
    const [a, b, c] = await Promise.all(tasks.map((t) => finished(t.id)));
    expect(a.status).toBe('failed');
    expect(a.error).toBe('Script "Exit 3" failed with exit code 3: bad things happened');
    expect(b.status).toBe('failed');
    expect(b.error).toBe('Script "Silent" exited without a result line ({"type":"result"})');
    expect(c.status).toBe('failed');
    expect(c.error).toContain('Cannot start script "Absent"');
    expect(c.error).toContain('ENOENT');
  });
});

describe.skipIf(!RCLONE)('rclone plugin', () => {
  const withRclone = (more: DeepPartial<Settings> = {}): HarnessOptions => ({
    services: { binaries: { resolve: (name) => (name === 'rclone' ? RCLONE : '') } },
    settings: { ...more, plugins: { ...(more.plugins ?? {}), rclone: { enabled: true, ...(more.plugins?.rclone ?? {}) } } },
  });

  async function addAlias(name = 'up'): Promise<string> {
    const target = path.join(h!.root, `remote-${name}`);
    fs.mkdirSync(target, { recursive: true });
    const res = await h!.host.rclone.createRemote({ name, type: 'alias', options: { remote: target }, oauth: false });
    expect(res).toEqual({ ok: true, error: '' });
    return target;
  }

  it('manages remotes in an app-private configuration file', async () => {
    h = makePluginHarness(withRclone());
    const rc = h.host.rclone;
    expect(rc.configPath).toBe(path.join(h.dataDir, 'rclone', 'rclone.conf'));
    expect(await rc.listRemotes()).toEqual([]);

    const target = await addAlias('up');
    fs.mkdirSync(path.join(target, 'existing-folder'));
    expect((await rc.createRemote({ name: 'disk', type: 'local', options: {}, oauth: false })).ok).toBe(true);
    // Password options are stored obscured, also when the plain text starts with "-".
    expect((await rc.createRemote({ name: 'vault', type: 'crypt', options: { remote: 'up:secret', password: '-hunter2 with spaces' }, oauth: false })).ok).toBe(true);
    expect(await rc.listRemotes()).toEqual([
      { name: 'disk', type: 'local' },
      { name: 'up', type: 'alias' },
      { name: 'vault', type: 'crypt' },
    ]);
    const conf = fs.readFileSync(rc.configPath, 'utf8');
    expect(conf).toContain('[up]');
    expect(conf).toContain(`remote = ${target}`);
    expect(conf).toMatch(/password = \S+/);
    expect(conf).not.toContain('hunter2');
    // "--": the obscured text is random and starts with "-" once in a while.
    const revealed = spawnSync(RCLONE, ['reveal', '--', /password = (\S+)/.exec(conf)![1]], { encoding: 'utf8' });
    expect(revealed.stdout.trim()).toBe('-hunter2 with spaces');

    const test = await rc.testRemote('up');
    expect(test.ok).toBe(true);
    expect(test.output).toContain('existing-folder');
    // The folder behind the crypt remote does not exist yet: reachable, with a note.
    expect(await rc.testRemote('vault:')).toEqual({ ok: true, output: 'The remote answered. This folder does not exist yet; the first upload creates it.' });
    const missing = await rc.testRemote('nothere');
    expect(missing.ok).toBe(false);
    expect(missing.output).toContain("didn't find section in config file");

    // Invalid input is rejected with a reason and leaves no half-made remote behind.
    const dup = await rc.createRemote({ name: 'up', type: 'local', options: {}, oauth: false });
    expect(dup.ok).toBe(false);
    expect(dup.error).toContain('already exists');
    expect(conf).toBe(fs.readFileSync(rc.configPath, 'utf8'));
    const badType = await rc.createRemote({ name: 'x', type: 'nosuchbackend', options: {}, oauth: false });
    expect(badType).toEqual({ ok: false, error: 'couldn\'t find backend for type "nosuchbackend"' });
    expect((await rc.createRemote({ name: 'bad:name', type: 'local', options: {}, oauth: false })).error).toContain('Invalid remote name');
    expect((await rc.createRemote({ name: 'inj', type: 'alias', options: { remote: '/tmp\n[evil]\ntype = local' }, oauth: false })).error).toContain('line breaks');
    expect((await rc.listRemotes()).map((r) => r.name)).toEqual(['disk', 'up', 'vault']);

    await rc.deleteRemote('disk');
    expect((await rc.listRemotes()).map((r) => r.name)).toEqual(['up', 'vault']);
  });

  it('explains how to get rclone when the binary is missing', async () => {
    h = makePluginHarness({ settings: { plugins: { rclone: { enabled: true } } } });
    await expect(h.host.rclone.listRemotes()).rejects.toThrow(/rclone was not found.*Binary Manager/);
    expect(await h.host.rclone.createRemote({ name: 'a', type: 'local', options: {}, oauth: false })).toEqual({
      ok: false,
      error: expect.stringContaining('Binary Manager'),
    });
    expect((await h.host.rclone.testRemote('a')).ok).toBe(false);
    const [task] = h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/u.bin?size=100`, post: { destination: 'remote', remote: 'a', remotePath: '' } }], { start: true });
    const done = await finished(task.id);
    expect(done.status).toBe('failed');
    expect(done.error).toContain('Binary Manager');
  });

  it('uploads to the remote and removes the local copy for destination "remote"', async () => {
    h = makePluginHarness(withRclone());
    const target = await addAlias('up');
    const size = 3_000_000;
    const [task] = h.manager.addTasks(
      [{ kind: 'file', url: `${server.url}/file/cloud.bin?size=${size}&seed=21`, post: { destination: 'remote', remote: 'up', remotePath: 'up/{name}' } }],
      { start: true },
    );
    const done = await finished(task.id);
    expect(done.error).toBe('');
    const out = done.outputs[0];
    expect(out.remote).toBe('up:up/cloud.bin/cloud.bin');
    expect(out.savedTo).toBe('');
    expect(out.path).toBe('');
    expect(fileHash(path.join(target, 'up', 'cloud.bin', 'cloud.bin'))).toBe(sha256(content(size, 21)));
    // No local copy, no temp folder.
    expect(fs.readdirSync(h.downloadDir)).toEqual([]);
    const store = done.stages.find((s) => s.id === 'store')!;
    expect(store.status).toBe('done');
    expect(store.message).toBe('Uploaded cloud.bin');
    expect(h.manager.getDetails(task.id)!.commandLines.some((l) => l.includes('copyto') && l.includes('up:up/cloud.bin/cloud.bin'))).toBe(true);
  });

  it('keeps the local file for destination "both" and uploads script output into its sub folder', async () => {
    h = makePluginHarness(
      withRclone(withScripts([script('enc', ENCRYPT_JS, { params: { dir: 'vault' } })], '', { plugins: { rclone: { extraFlags: '--no-traverse --transfers 1' } } })),
    );
    const target = await addAlias('up');
    const [plain, encrypted] = h.manager.addTasks(
      [
        { kind: 'file', url: `${server.url}/file/both.bin?size=50000&seed=22`, post: { destination: 'both', remote: 'up:', remotePath: '\\backups\\{kind}\\' } },
        { kind: 'file', url: `${server.url}/file/sealed.bin?size=50000&seed=23`, post: { destination: 'both', remote: 'up', remotePath: '', scriptId: 'enc' } },
      ],
      { start: true },
    );
    const a = await finished(plain.id);
    expect(a.error).toBe('');
    expect(a.outputs[0].savedTo).toBe(path.join(h.downloadDir, 'both.bin'));
    expect(a.outputs[0].remote).toBe('up:/backups/file/both.bin');
    expect(fileHash(a.outputs[0].savedTo)).toBe(sha256(content(50000, 22)));
    expect(fileHash(path.join(target, 'backups', 'file', 'both.bin'))).toBe(sha256(content(50000, 22)));
    expect(h.manager.getDetails(plain.id)!.commandLines.join('\n')).toContain('--no-traverse --transfers 1');

    const b = await finished(encrypted.id);
    expect(b.error).toBe('');
    expect(b.outputs[0].savedTo).toBe(path.join(h.downloadDir, 'vault', 'sealed.bin.enc'));
    expect(b.outputs[0].remote).toBe('up:vault/sealed.bin.enc');
    const uploaded = path.join(target, 'vault', 'sealed.bin.enc');
    expect(fileHash(uploaded)).toBe(fileHash(b.outputs[0].savedTo));
    expect(decryptGcm(uploaded, b.outputs[0].meta).equals(content(50000, 23))).toBe(true);
  });

  it('reports upload progress and honours the bandwidth limit', async () => {
    h = makePluginHarness(withRclone());
    const target = await addAlias('up');
    const local = path.join(h.root, 'progress.bin');
    fs.writeFileSync(local, content(3_000_000, 24));
    const seen: { f: number; message: string }[] = [];
    const lines: string[] = [];
    const t0 = Date.now();
    const result = await h.host.rclone.upload(local, 'up', 'deep/er/progress.bin', {
      onFraction: (f, message) => seen.push({ f, message }),
      log: (level, message) => lines.push(`${level} ${message}`),
      bwlimit: '1M',
    });
    expect(result).toBe('up:deep/er/progress.bin');
    expect(Date.now() - t0).toBeGreaterThan(1500);
    expect(fileHash(path.join(target, 'deep', 'er', 'progress.bin'))).toBe(sha256(content(3_000_000, 24)));
    expect(seen.at(-1)).toEqual({ f: 1, message: 'Uploaded progress.bin' });
    const partial = seen.filter((s) => s.f > 0 && s.f < 1);
    expect(partial.length).toBeGreaterThanOrEqual(2);
    expect(partial[0].message).toMatch(/^Uploading progress\.bin: [\d.]+ (KB|MB) \/ 2\.86 MB/);
    expect(seen.map((s) => s.f)).toEqual([...seen.map((s) => s.f)].sort((x, y) => x - y));
    // The local file is the caller's business.
    expect(fs.existsSync(local)).toBe(true);
  });

  it('fails the task with the reason rclone gives, and stops the upload when the task is canceled', async () => {
    h = makePluginHarness(withRclone({ plugins: { rclone: { bwlimit: '100k' } } }));
    const target = await addAlias('up');
    const [bad, slow] = h.manager.addTasks(
      [
        { kind: 'file', url: `${server.url}/file/lost.bin?size=1000`, post: { destination: 'remote', remote: 'nothere', remotePath: 'x' } },
        { kind: 'file', url: `${server.url}/file/slow.bin?size=4000000`, post: { destination: 'remote', remote: 'up', remotePath: 'x' } },
      ],
      { start: true },
    );
    const failed = await finished(bad.id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('Upload to nothere:x/lost.bin failed (rclone exit code 1)');
    expect(failed.error).toContain("didn't find section in config file");
    // The downloaded file is still there for a retry.
    expect(fs.existsSync(failed.outputs[0].path)).toBe(true);

    await waitUntil(h.manager, slow.id, (t) => t.stage === 'store' && /Uploading slow\.bin/.test(t.progress.message));
    h.manager.cancel([slow.id]);
    await waitFor(h.manager, slow.id, ['canceled']);
    await new Promise((r) => setTimeout(r, 300));
    const leftovers = fs.existsSync(path.join(target, 'x')) ? fs.readdirSync(path.join(target, 'x')) : [];
    expect(leftovers).not.toContain('slow.bin');
  });
});

describe('spreadsheet log', () => {
  const sheetOn = (more: DeepPartial<Settings['plugins']['sheet']> = {}): DeepPartial<Settings> =>
    withScripts(
      [
        script('enc', ENCRYPT_JS, { name: 'Encrypt' }),
        script(
          'split',
          fixture(
            'split.js',
            `const fs = require('node:fs');
            exports.transform = (ctx) => {
              const data = fs.readFileSync(ctx.files[0].path);
              const half = Math.floor(data.length / 2);
              const a = ctx.tmpPath('first.part');
              const b = ctx.tmpPath('second.part');
              fs.writeFileSync(a, data.subarray(0, half));
              fs.writeFileSync(b, data.subarray(half));
              return {
                files: [
                  { path: a, dir: 'halves', meta: { Algorithm: 'none', KEY: 'k-one', Nonce: 'n-one', authTag: 't-one', part: 1 } },
                  { path: b, dir: 'halves', meta: { password: 'pw two', salt: 's-two', note: 'second "half", done', apiToken: 'tok' } },
                ],
                deleteInputs: true,
                meta: { batch: 'b-1' },
              };
            };`,
          ),
          { name: 'Split in two' },
        ),
      ],
      '',
      { plugins: { sheet: { enabled: true, ...more } } },
    );

  it('writes one row per output to the journal, the CSV and the workbook, with key columns', async () => {
    h = makePluginHarness({ settings: sheetOn() });
    const dir = path.join(h.dataDir, 'history');
    expect(h.host.sheet.status()).toEqual({
      enabled: true,
      dir,
      csvPath: path.join(dir, CSV_FILE),
      xlsxPath: path.join(dir, XLSX_FILE),
      rows: 0,
      pending: false,
      lastError: '',
    });

    const size = 20_000;
    const add = (name: string, seed: number, post: Record<string, unknown>, extra = '') =>
      h!.manager.addTasks([{ kind: 'file', url: `${server.url}/file/${name}?size=${size}&seed=${seed}${extra}`, post }], { start: true })[0];
    const encrypted = await finished(add('a.bin', 31, { scriptId: 'enc' }).id);
    const plain = await finished(add('=b,"quoted".txt', 32, {}, '&cd=%3Dcmd%2C%20b.txt').id);
    const split = await finished(add('c.bin', 33, { scriptId: 'split' }).id);
    const failed = await finished(h.manager.addTasks([{ kind: 'file', url: `${server.url}/missing/d.bin` }], { start: true })[0].id);
    const unlogged = await finished(add('e.bin', 34, { log: false }).id);
    expect([encrypted, plain, split, unlogged].map((t) => t.error)).toEqual(['', '', '', '']);
    expect(failed.status).toBe('failed');
    expect(encrypted.stages.map((s) => s.id)).toEqual(['download', 'script', 'store', 'log']);
    expect(unlogged.stages.map((s) => s.id)).toEqual(['download', 'store']);

    // The CSV is appended as soon as a task is recorded; the workbook follows on flush.
    expect(readCsv(dir).rows.length).toBeGreaterThanOrEqual(4);
    await h.host.sheet.flush();
    const status = h.host.sheet.status();
    expect(status).toMatchObject({ rows: 5, pending: false, lastError: '' });

    const journal = fs.readFileSync(path.join(dir, JOURNAL_FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(journal.map((r) => `${r.taskId}:${r.status}`)).toEqual([
      `${encrypted.id}:completed`,
      `${plain.id}:completed`,
      `${split.id}:completed`,
      `${split.id}:completed`,
      `${failed.id}:failed`,
    ]);

    const csv = readCsv(dir);
    expect(csv.bom).toBe(true);
    expect(csv.header).toEqual(TITLES);
    expect(csv.header).toHaveLength(30);
    expect(csv.rows).toHaveLength(5);
    const [rowEnc, rowPlain, rowOne, rowTwo, rowFailed] = csv.rows;

    const key = encrypted.outputs[0].meta;
    expect(rowEnc).toMatchObject({
      'Task ID': encrypted.id,
      Status: 'completed',
      Kind: 'file',
      Engine: 'http',
      URL: encrypted.url,
      'Original name': 'a.bin',
      'Final name': 'a.bin.enc',
      'Size (bytes)': String(size),
      Size: '19.53 KB',
      'Saved to': path.join(h.downloadDir, 'a.bin.enc'),
      Remote: '',
      Script: 'Encrypt',
      Encryption: 'aes-256-gcm',
      Key: key.key,
      'IV / nonce': key.iv,
      'Auth tag': key.tag,
      Salt: '',
      Password: '',
      Group: '',
      Error: '',
    });
    expect(JSON.parse(rowEnc['Other meta (JSON)'])).toEqual({ originalName: 'a.bin', originalDir: '', originalSize: size });
    expect(rowEnc.Added).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    expect(rowEnc.Finished >= rowEnc.Started && rowEnc.Started >= rowEnc.Added).toBe(true);
    expect(Number(rowEnc['Duration (s)'])).toBeGreaterThanOrEqual(0);

    // Server-supplied names survive CSV quoting, and cannot turn into formulas.
    expect(rowPlain).toMatchObject({ 'Original name': "'=cmd, b.txt", 'Final name': "'=cmd, b.txt", Script: '', Encryption: '', Key: '', 'Other meta (JSON)': '' });
    expect(rowPlain['Saved to']).toBe(path.join(h.downloadDir, '=cmd, b.txt'));

    expect(rowOne).toMatchObject({
      'Task ID': split.id,
      'Original name': 'c.bin',
      'Final name': 'first.part',
      'Size (bytes)': String(size / 2),
      'Saved to': path.join(h.downloadDir, 'halves', 'first.part'),
      Script: 'Split in two',
      Encryption: 'none',
      Key: 'k-one',
      'IV / nonce': 'n-one',
      'Auth tag': 't-one',
    });
    expect(JSON.parse(rowOne['Other meta (JSON)'])).toEqual({ batch: 'b-1', part: 1 });
    expect(rowTwo).toMatchObject({ 'Task ID': split.id, 'Final name': 'second.part', Key: '', Salt: 's-two', Password: 'pw two' });
    expect(JSON.parse(rowTwo['Other meta (JSON)'])).toEqual({ batch: 'b-1', note: 'second "half", done', apiToken: 'tok' });

    expect(rowFailed).toMatchObject({ 'Task ID': failed.id, Status: 'failed', 'Original name': 'd.bin', 'Final name': '', 'Size (bytes)': '', Size: '', 'Saved to': '', Key: '' });
    expect(rowFailed.Error).toContain('404');

    const xlsx = await readXlsx(dir);
    expect(xlsx.header).toEqual(TITLES);
    expect(xlsx.rows).toHaveLength(5);
    expect(xlsx.sheet.views[0]).toMatchObject({ state: 'frozen', ySplit: 1 });
    expect(xlsx.sheet.autoFilter).toBe('A1:AD6');
    expect(xlsx.sheet.getRow(1).font?.bold).toBe(true);
    expect(xlsx.sheet.getColumn(5).width).toBeGreaterThan(30);
    expect(xlsx.rows[0]).toMatchObject({
      'Task ID': encrypted.id,
      Status: 'completed',
      'Original name': 'a.bin',
      'Final name': 'a.bin.enc',
      'Size (bytes)': size,
      Encryption: 'aes-256-gcm',
      Key: key.key,
      'IV / nonce': key.iv,
      'Auth tag': key.tag,
    });
    expect(xlsx.rows[0].Added).toBeInstanceOf(Date);
    expect(typeof xlsx.rows[0]['Duration (s)']).toBe('number');
    // Exact text in the workbook: cells are strings, never formulas.
    expect(xlsx.rows[1]['Original name']).toBe('=cmd, b.txt');
    expect(xlsx.rows[3].Password).toBe('pw two');
    expect(xlsx.rows[4]).toMatchObject({ Status: 'failed', 'Size (bytes)': null });
    expect(String(xlsx.rows[4].Error)).toContain('404');
  });

  it('hides key material when includeKeys is off and rebuilds everything from the journal', async () => {
    h = makePluginHarness({ settings: sheetOn() });
    const dir = path.join(h.dataDir, 'history');
    const run = async (name: string, scriptId: string) =>
      finished(h!.manager.addTasks([{ kind: 'file', url: `${server.url}/file/${name}?size=4000`, post: { scriptId } }], { start: true })[0].id);
    const first = await run('one.bin', 'enc');
    await run('two.bin', 'split');
    await h.host.sheet.flush();
    expect(readCsv(dir).rows[0].Key).toBe(first.outputs[0].meta.key);

    // Switching the option off rewrites both files without the secrets.
    h.settings.set({ plugins: { sheet: { includeKeys: false } } });
    expect(h.host.sheet.status().pending).toBe(true);
    await h.host.sheet.flush();
    expect(h.host.sheet.status().pending).toBe(false);
    const hidden = readCsv(dir).rows;
    expect(hidden[0]).toMatchObject({ 'Final name': 'one.bin.enc', Encryption: 'aes-256-gcm', Key: HIDDEN, 'IV / nonce': HIDDEN, 'Auth tag': HIDDEN, Salt: '' });
    expect(hidden[1]).toMatchObject({ Key: HIDDEN, 'IV / nonce': HIDDEN, 'Auth tag': HIDDEN });
    expect(hidden[2]).toMatchObject({ Salt: HIDDEN, Password: HIDDEN });
    expect(JSON.parse(hidden[2]['Other meta (JSON)'])).toEqual({ batch: 'b-1', note: 'second "half", done', apiToken: HIDDEN });
    const hiddenBook = await readXlsx(dir);
    expect(hiddenBook.rows.map((r) => r.Key)).toEqual([HIDDEN, HIDDEN, '']);
    expect(fs.readFileSync(path.join(dir, CSV_FILE), 'utf8')).not.toContain(String(first.outputs[0].meta.key));

    // Rows recorded while the option is off never contain the key, not even in the journal.
    const third = await run('three.bin', 'enc');
    await h.host.sheet.flush();
    const journalText = fs.readFileSync(path.join(dir, JOURNAL_FILE), 'utf8');
    expect(journalText).toContain(String(first.outputs[0].meta.key));
    expect(journalText).not.toContain(String(third.outputs[0].meta.key));
    expect(readCsv(dir).rows).toHaveLength(4);

    // rebuild() regenerates deleted files; with the option on again, earlier keys are back.
    fs.rmSync(path.join(dir, CSV_FILE));
    fs.rmSync(path.join(dir, XLSX_FILE));
    h.settings.set({ plugins: { sheet: { includeKeys: true } } });
    const status = await h.host.sheet.rebuild();
    expect(status).toMatchObject({ rows: 4, pending: false, lastError: '' });
    const rebuilt = readCsv(dir);
    expect(rebuilt.bom).toBe(true);
    expect(rebuilt.rows.map((r) => r['Final name'])).toEqual(['one.bin.enc', 'first.part', 'second.part', 'three.bin.enc']);
    expect(rebuilt.rows.map((r) => r.Key)).toEqual([first.outputs[0].meta.key, 'k-one', '', HIDDEN]);
    const book = await readXlsx(dir);
    expect(book.rows.map((r) => r.Key)).toEqual([first.outputs[0].meta.key, 'k-one', '', HIDDEN]);
    expect(book.rows[2].Password).toBe('pw two');
  });

  it('honours includeFailed, the csv/xlsx switches and a custom folder', async () => {
    const custom = path.join(os.tmpdir(), `aio-sheet-${Date.now()}`);
    try {
      h = makePluginHarness({ settings: sheetOn({ includeFailed: false, xlsx: false, dir: custom }) });
      const failed = await finished(h.manager.addTasks([{ kind: 'file', url: `${server.url}/missing/x.bin` }], { start: true })[0].id);
      expect(failed.status).toBe('failed');
      await h.host.sheet.flush();
      expect(h.host.sheet.status()).toMatchObject({ dir: custom, rows: 0, pending: false });
      expect(fs.existsSync(path.join(custom, JOURNAL_FILE))).toBe(false);

      const ok = await finished(h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/ok.bin?size=100` }], { start: true })[0].id);
      expect(ok.error).toBe('');
      await h.host.sheet.flush();
      expect(readCsv(custom).rows.map((r) => r['Final name'])).toEqual(['ok.bin']);
      expect(fs.existsSync(path.join(custom, XLSX_FILE))).toBe(false);
      expect(fs.existsSync(path.join(h.dataDir, 'history'))).toBe(false);

      // Turning the workbook on later brings it up to date from the journal.
      h.settings.set({ plugins: { sheet: { xlsx: true, csv: false } } });
      expect(h.host.sheet.status().pending).toBe(true);
      await h.host.sheet.flush();
      expect((await readXlsx(custom)).rows.map((r) => r['Final name'])).toEqual(['ok.bin']);

      // Disabled plugin: tasks get no log stage and nothing is written.
      h.settings.set({ plugins: { sheet: { enabled: false } } });
      const quiet = await finished(h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/quiet.bin?size=100` }], { start: true })[0].id);
      expect(quiet.stages.map((s) => s.id)).toEqual(['download', 'store']);
      expect(h.host.sheet.status()).toMatchObject({ enabled: false, rows: 1, pending: false });
    } finally {
      fs.rmSync(custom, { recursive: true, force: true });
    }
  });

  it('keeps rows pending while the workbook or the CSV is locked and catches up afterwards', async () => {
    h = makePluginHarness({ settings: sheetOn() });
    const dir = path.join(h.dataDir, 'history');
    const run = async (name: string) => finished(h!.manager.addTasks([{ kind: 'file', url: `${server.url}/file/${name}?size=100` }], { start: true })[0].id);
    await run('first.bin');
    await h.host.sheet.flush();
    expect((await readXlsx(dir)).rows).toHaveLength(1);

    // Excel holds the workbook: replacing it fails the way Windows reports a locked file.
    const locked = (code: string) => Object.assign(new Error(`${code}: resource busy or locked`), { code });
    const realRename = fs.promises.rename.bind(fs.promises);
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith(XLSX_FILE)) throw locked('EBUSY');
      return realRename(from, to);
    });
    await run('second.bin');
    await h.host.sheet.flush();
    let status = h.host.sheet.status();
    expect(status.rows).toBe(2);
    expect(status.pending).toBe(true);
    expect(status.lastError).toBe('downloads.xlsx is open in another program (EBUSY); it will be updated once it is closed.');
    expect((await readXlsx(dir)).rows).toHaveLength(1);
    expect(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    // The CSV is independent of the workbook.
    expect(readCsv(dir).rows.map((r) => r['Final name'])).toEqual(['first.bin', 'second.bin']);

    // Now the CSV is locked as well: appends fail, the journal still gets the row.
    const realAppend = fs.promises.appendFile.bind(fs.promises);
    const append = vi.spyOn(fs.promises, 'appendFile').mockImplementation(async (file, data, options) => {
      if (String(file).endsWith(CSV_FILE)) throw locked('EPERM');
      return realAppend(file, data, options);
    });
    const third = await run('third.bin');
    expect(third.status).toBe('completed');
    await run('fourth.bin');
    await h.host.sheet.flush();
    status = h.host.sheet.status();
    expect(status.rows).toBe(4);
    expect(status.pending).toBe(true);
    expect(status.lastError).toContain('downloads.csv is open in another program (EPERM)');
    expect(status.lastError).toContain('downloads.xlsx is open in another program (EBUSY)');
    expect(readCsv(dir).rows).toHaveLength(2);

    // Files closed: the next attempt writes every row exactly once.
    rename.mockRestore();
    append.mockRestore();
    await h.host.sheet.flush();
    expect(h.host.sheet.status()).toMatchObject({ rows: 4, pending: false, lastError: '' });
    const names = ['first.bin', 'second.bin', 'third.bin', 'fourth.bin'];
    expect(readCsv(dir).rows.map((r) => r['Final name'])).toEqual(names);
    expect((await readXlsx(dir)).rows.map((r) => r['Final name'])).toEqual(names);
  });

  it('retries a locked workbook on its own and survives a restart with unwritten rows', async () => {
    h = makePluginHarness({ settings: sheetOn() });
    const dir = path.join(h.dataDir, 'history');
    const { SheetLogger } = await import('../../src/main/plugins/sheet');
    const first = new SheetLogger(h.services, { debounceMs: 20, retryMs: 60 });
    const task = await finished(h.manager.addTasks([{ kind: 'file', url: `${server.url}/file/r.bin?size=100`, post: { log: false } }], { start: true })[0].id);

    let failures = 0;
    const realOpen = fs.promises.open.bind(fs.promises);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, XLSX_FILE), 'placeholder that Excel holds open');
    const open = vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
      if (String(file).endsWith(XLSX_FILE) && flags === 'r+' && failures < 3) {
        failures++;
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return realOpen(file, flags, mode);
    });
    await first.record(task, 'completed');
    // Debounced write fails three times, then succeeds without any further call.
    for (let i = 0; i < 100 && first.status().pending; i++) await new Promise((r) => setTimeout(r, 30));
    expect(failures).toBe(3);
    expect(first.status()).toMatchObject({ rows: 1, pending: false, lastError: '' });
    expect((await readXlsx(dir)).rows).toHaveLength(1);
    open.mockRestore();

    // A row that only reached the journal before the app quit is picked up by the next start.
    const realRename = fs.promises.rename.bind(fs.promises);
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith(XLSX_FILE)) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      return realRename(from, to);
    });
    await first.record(task, 'failed');
    await first.flush();
    expect(first.status().pending).toBe(true);
    first.dispose();
    rename.mockRestore();

    const second = new SheetLogger(h.services, { debounceMs: 20 });
    expect(second.status()).toMatchObject({ rows: 2, pending: true });
    await second.flush();
    expect(second.status()).toMatchObject({ rows: 2, pending: false, lastError: '' });
    expect((await readXlsx(dir)).rows.map((r) => r.Status)).toEqual(['completed', 'failed']);
    expect(readCsv(dir).rows.map((r) => r.Status)).toEqual(['completed', 'failed']);
    second.dispose();
  });
});
