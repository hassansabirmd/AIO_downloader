import { execFileSync, spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { Agent } from 'undici';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { BinaryName, BinaryStatus } from '../../src/shared/types';
import { CATALOG, downloadPlan, exeName, parseChecksums, parseVersion, type DownloadPlan } from '../../src/main/binaries/catalog';
import { BinaryManager, downloadToFile, installHint } from '../../src/main/binaries/manager';
import { Logger } from '../../src/main/core/logger';
import { SettingsStore } from '../../src/main/core/settings';
import { content, sha256, startTestServer, type TestServer } from './server';
import * as tools from './tools';

const posix = process.platform !== 'win32';
const savedPath = process.env.PATH;

let root: string;
let dataDir: string;
let settings: SettingsStore;
let logger: Logger;
let server: TestServer;
let staticRoot: string;

function which(name: string): string {
  const r = spawnSync(posix ? 'which' : 'where', [name], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split(/\r?\n/)[0].trim() : '';
}

function fileHash(p: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function byName(list: BinaryStatus[], name: BinaryName): BinaryStatus {
  return list.find((s) => s.name === name)!;
}

function logText(): string {
  logger.flush();
  return fs
    .readdirSync(logger.dir)
    .filter((n) => n.endsWith('.log'))
    .map((n) => fs.readFileSync(path.join(logger.dir, n), 'utf8'))
    .join('');
}

function make(opts: { bundled7z?: string; plans?: (name: BinaryName) => DownloadPlan | null } = {}): BinaryManager {
  return new BinaryManager({ dataDir, settings, logger, bundled7z: opts.bundled7z ?? tools.sevenZip(), plans: opts.plans });
}

/** Records the status of one binary every time the manager reports a change. */
function record(m: BinaryManager, name: BinaryName): BinaryStatus[] {
  const events: BinaryStatus[] = [];
  m.on('changed', (list: BinaryStatus[]) => events.push(byName(list, name)));
  return events;
}

beforeAll(async () => {
  staticRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-bin-static-'));
  server = await startTestServer(staticRoot);
});

afterAll(async () => {
  await server?.close();
  fs.rmSync(staticRoot, { recursive: true, force: true });
});

function freshProfile(): void {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-bin-'));
  dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  settings = new SettingsStore(dataDir, path.join(root, 'downloads'));
  logger = new Logger(path.join(dataDir, 'logs'), 'debug');
}

afterEach(() => {
  process.env.PATH = savedPath;
  if (root) {
    logger.flush();
    fs.rmSync(root, { recursive: true, force: true });
    root = '';
  }
  server.reset();
});

describe('binary catalog', () => {
  it('parses version output of the supported tools', () => {
    expect(parseVersion('yt-dlp', '2026.11.23\n')).toBe('2026.11.23');
    expect(parseVersion('yt-dlp', '2025.01.15.232816\n')).toBe('2025.01.15.232816');
    expect(parseVersion('ffmpeg', 'ffmpeg version 6.1.1-3ubuntu5 Copyright (c) 2000-2023 the FFmpeg developers\nbuilt with gcc 13')).toBe('6.1.1-3ubuntu5');
    expect(parseVersion('ffprobe', 'ffprobe version N-121257-g7d8b4cdd1e-20251001 Copyright (c) 2007-2025 the FFmpeg developers')).toBe('N-121257-g7d8b4cdd1e-20251001');
    expect(parseVersion('aria2c', 'aria2 version 1.37.0\nCopyright (C) 2006, 2019 Tatsuhiro Tsujikawa')).toBe('1.37.0');
    expect(parseVersion('rclone', 'rclone v1.76.0\n- os/version: ubuntu 24.04 (64 bit)')).toBe('1.76.0');
    expect(parseVersion('deno', 'deno 2.5.4 (stable, release, x86_64-unknown-linux-gnu)\nv8 14.0\ntypescript 5.9.2')).toBe('2.5.4');
    expect(parseVersion('7z', '\n7-Zip (a) [64] 16.02 : Copyright (c) 1999-2016 Igor Pavlov : 2016-05-21\np7zip Version 16.02')).toBe('16.02');
    expect(parseVersion('7z', '\r\n7-Zip 24.09 (x64) : Copyright (c) 1999-2024 Igor Pavlov : 2024-11-29\r\n')).toBe('24.09');
    expect(parseVersion('7z', '7-Zip (a) 23.01 (x64) : Copyright (c) 1999-2023 Igor Pavlov : 2023-06-20')).toBe('23.01');
    expect(parseVersion('rclone', 'something unexpected')).toBe('something unexpected');
    expect(parseVersion('ffmpeg', '')).toBe('');
  });

  it('reads sha256sum lists and PowerShell hash files', () => {
    const a = 'a'.repeat(64);
    const b = 'B'.repeat(64);
    const list = `${a}  yt-dlp\n${b}  yt-dlp_linux\n${'c'.repeat(64)} *yt-dlp.exe\n`;
    expect(parseChecksums(list, 'yt-dlp_linux')).toBe(b.toLowerCase());
    expect(parseChecksums(list, 'yt-dlp.exe')).toBe('c'.repeat(64));
    expect(parseChecksums(list, 'yt-dlp_macos')).toBe('');
    const ps = `\r\nAlgorithm : SHA256\r\nHash      : ${b}\r\nPath      : C:\\a\\deno\\target\\release\\deno-x86_64-pc-windows-msvc.zip\r\n\r\n`;
    expect(parseChecksums(ps, 'deno-x86_64-pc-windows-msvc.zip')).toBe(b.toLowerCase());
    expect(parseChecksums(ps, 'deno-aarch64-pc-windows-msvc.zip')).toBe('');
  });

  it('knows where to download each tool per platform', () => {
    const asset = (name: BinaryName, platform: NodeJS.Platform, arch: string) => downloadPlan(name, platform, arch)?.asset ?? null;
    expect(asset('yt-dlp', 'win32', 'x64')).toBe('yt-dlp.exe');
    expect(asset('yt-dlp', 'linux', 'x64')).toBe('yt-dlp_linux');
    expect(asset('yt-dlp', 'linux', 'arm64')).toBe('yt-dlp_linux_aarch64');
    expect(asset('yt-dlp', 'darwin', 'arm64')).toBe('yt-dlp_macos');
    expect(downloadPlan('yt-dlp', 'linux', 'x64')).toMatchObject({
      url: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux',
      checksumUrl: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/SHA2-256SUMS',
      archive: 'raw',
    });
    expect(asset('ffmpeg', 'win32', 'x64')).toBe('ffmpeg-master-latest-win64-gpl.zip');
    expect(asset('ffmpeg', 'linux', 'x64')).toBe('ffmpeg-master-latest-linux64-gpl.tar.xz');
    expect(asset('ffmpeg', 'darwin', 'x64')).toBeNull();
    expect(downloadPlan('ffprobe', 'linux', 'x64')).toMatchObject({ packageId: 'ffmpeg', archive: 'tar.xz', provides: ['ffmpeg', 'ffprobe'] });
    expect(downloadPlan('aria2c', 'win32', 'x64')).toMatchObject({
      url: 'https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0-win-64bit-build1.zip',
      archive: 'zip',
    });
    expect(asset('aria2c', 'linux', 'x64')).toBeNull();
    expect(asset('aria2c', 'darwin', 'arm64')).toBeNull();
    expect(downloadPlan('rclone', 'win32', 'x64')?.url).toBe('https://downloads.rclone.org/rclone-current-windows-amd64.zip');
    expect(downloadPlan('rclone', 'linux', 'x64')?.url).toBe('https://downloads.rclone.org/rclone-current-linux-amd64.zip');
    expect(downloadPlan('rclone', 'darwin', 'arm64')?.url).toBe('https://downloads.rclone.org/rclone-current-osx-arm64.zip');
    expect(asset('deno', 'win32', 'x64')).toBe('deno-x86_64-pc-windows-msvc.zip');
    expect(asset('deno', 'linux', 'x64')).toBe('deno-x86_64-unknown-linux-gnu.zip');
    expect(asset('deno', 'darwin', 'x64')).toBe('deno-x86_64-apple-darwin.zip');
    expect(asset('deno', 'darwin', 'arm64')).toBe('deno-aarch64-apple-darwin.zip');
    for (const platform of ['win32', 'linux', 'darwin'] as const) expect(asset('7z', platform, 'x64')).toBeNull();
    expect(asset('yt-dlp', 'linux', 'ia32')).toBeNull();
  });
});

describe('binary detection', () => {
  it('finds the tools on this machine and reads their versions', async () => {
    freshProfile();
    const m = make();
    // Paths are known right away; versions come with the first refresh.
    const bundled = tools.sevenZip();
    // On Linux a full 7-Zip of the system (7zz, 7z) is preferred over the bundled 7za.
    const system7z = posix ? which('7zz') || which('7z') : '';
    if (posix) expect(m.resolve('7z')).toBe(system7z || bundled);
    expect(byName(m.status(), '7z').version).toBe('');

    settings.set({ binaries: { paths: { 'yt-dlp': tools.ytdlp(), rclone: tools.rclone() } } });
    const seen: BinaryStatus[][] = [];
    m.on('changed', (list: BinaryStatus[]) => seen.push(list));
    const list = await m.refresh();
    expect(list.map((s) => s.name)).toEqual(['yt-dlp', 'ffmpeg', 'ffprobe', 'aria2c', 'rclone', 'deno', '7z']);
    expect(seen[seen.length - 1]).toEqual(list);
    expect(m.status()).toEqual(list);
    expect(list.filter((s) => s.required).map((s) => s.name)).toEqual(['yt-dlp', 'ffmpeg']);
    for (const s of list) {
      expect(s.title).toBeTruthy();
      expect(s.description.length).toBeGreaterThan(10);
      expect(s.installing).toBe(false);
      expect(s.found).toBe(!!s.path);
      expect(m.resolve(s.name)).toBe(s.path);
    }

    expect(byName(list, 'yt-dlp')).toMatchObject({ found: true, source: 'custom', path: tools.ytdlp() });
    expect(byName(list, 'yt-dlp').version).toMatch(/^\d{4}\.\d{2}\.\d{2}/);
    expect(byName(list, 'rclone')).toMatchObject({ found: true, source: 'custom', path: tools.rclone() });
    expect(byName(list, 'rclone').version).toMatch(/^\d+\.\d+(\.\d+)?/);

    if (posix) expect(byName(list, '7z')).toMatchObject({ found: true, source: system7z ? 'path' : 'bundled', path: system7z || bundled, installable: false });
    expect(byName(list, '7z').version).toMatch(/^\d+\.\d+/);

    for (const name of ['ffmpeg', 'ffprobe', 'aria2c', 'deno'] as const) {
      const onPath = which(name);
      const s = byName(list, name);
      if (onPath) {
        expect(s).toMatchObject({ found: true, source: 'path', path: onPath });
        expect(s.version).toBeTruthy();
        expect(s.version).not.toMatch(/\s/);
      } else {
        expect(s).toMatchObject({ found: false, source: 'none', path: '', version: '' });
        if (!s.installable) expect(s.message).toMatch(/Not found/);
      }
    }
    if (which('ffmpeg')) expect(byName(list, 'ffmpeg').version).toBe(/^ffmpeg version (\S+)/.exec(execFileSync('ffmpeg', ['-version'], { encoding: 'utf8' }))![1]);
    if (which('aria2c')) expect(byName(list, 'aria2c').version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('tells how to get a tool the app cannot download', () => {
    expect(installHint('aria2c', 'linux')).toMatch(/sudo apt install aria2\b/);
    expect(installHint('ffprobe', 'linux')).toMatch(/sudo apt install ffmpeg\b/);
    expect(installHint('deno', 'linux')).toBe('Not found. Install Deno with your package manager or set its path.');
    expect(installHint('aria2c', 'win32')).toBe('Not found. Install aria2 yourself and set its path.');
    expect(installHint('7z', 'linux')).toMatch(/bundled 7-Zip is missing/);
  });

  it('resolves custom path, managed folder, bundled 7-Zip and PATH in that order', async () => {
    freshProfile();
    const real = tools.sevenZip();
    const copyTo = (dir: string, name: string) => {
      fs.mkdirSync(dir, { recursive: true });
      const dest = path.join(dir, name);
      fs.copyFileSync(real, dest);
      if (posix) fs.chmodSync(dest, 0o755);
      return dest;
    };
    const onPath = copyTo(path.join(root, 'pathdir'), posix ? '7za' : '7za.exe');
    const custom = copyTo(path.join(root, 'custom dir'), posix ? 'my7z' : 'my7z.exe');
    // A PATH that holds nothing but the copy.
    process.env.PATH = path.join(root, 'pathdir');
    const installedFull = !posix && ['ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)'].some((v) => process.env[v] && fs.existsSync(path.join(process.env[v]!, '7-Zip', '7z.exe')));

    // 1. Nothing bundled: PATH is the last resort.
    const m = make({ bundled7z: '' });
    if (!installedFull) expect(byName(await m.refresh(), '7z')).toMatchObject({ source: 'path', path: onPath, found: true });
    for (const other of ['yt-dlp', 'ffmpeg', 'aria2c', 'rclone', 'deno'] as const) expect(m.resolve(other)).toBe('');

    // 2. The bundled 7za wins over PATH.
    const m2 = make({ bundled7z: real });
    if (!installedFull) expect(byName(await m2.refresh(), '7z')).toMatchObject({ source: 'bundled', path: real });

    // 2b. On Linux a full 7-Zip on PATH (7z or 7zz, which can have RAR support) wins over the bundled 7za.
    if (posix) {
      const full = copyTo(path.join(root, 'pathdir'), '7z');
      expect(byName(await m2.refresh(), '7z')).toMatchObject({ source: 'path', path: full });
      fs.rmSync(full);
      expect(byName(await m2.refresh(), '7z')).toMatchObject({ source: 'bundled', path: real });
    }

    // 3. A binary in the managed folder wins over both.
    const managed = copyTo(m2.binDir, exeName('7z'));
    expect(m2.binDir).toBe(path.join(dataDir, 'bin'));
    expect(byName(await m2.refresh(), '7z')).toMatchObject({ source: 'managed', path: managed });
    expect(byName(m2.status(), '7z').version).toMatch(/^\d+\.\d+/);

    // 4. A custom path wins over everything; changing the setting is picked up without an explicit refresh.
    settings.set({ binaries: { paths: { '7z': custom } } });
    expect(m2.resolve('7z')).toBe(custom);
    expect(byName(await m2.refresh(), '7z')).toMatchObject({ source: 'custom', path: custom, message: '' });
    expect(byName(m2.status(), '7z').version).toMatch(/^\d+\.\d+/);

    // 5. A custom path that does not exist falls through and says so.
    settings.set({ binaries: { paths: { '7z': path.join(root, 'nowhere', '7z') } } });
    const fallback = byName(await m2.refresh(), '7z');
    expect(fallback).toMatchObject({ source: 'managed', path: managed });
    expect(fallback.message).toMatch(/Custom path not found/);

    // 6. Managed copies of other tools shadow PATH as well.
    process.env.PATH = savedPath;
    const systemAria2 = which('aria2c');
    // The copy is made from the program itself: on Windows the one on PATH can be a launcher
    // (Chocolatey, Scoop) that does not work from another folder.
    const realAria2 = tools.aria2c();
    if (systemAria2 && realAria2) {
      settings.set({ binaries: { paths: { '7z': '' } } });
      expect(byName(await m2.refresh(), 'aria2c')).toMatchObject({ source: 'path', path: systemAria2 });
      const managedAria2 = path.join(m2.binDir, exeName('aria2c'));
      fs.copyFileSync(realAria2, managedAria2);
      fs.chmodSync(managedAria2, 0o755);
      expect(byName(await m2.refresh(), 'aria2c')).toMatchObject({ source: 'managed', path: managedAria2 });
      expect(byName(m2.status(), 'aria2c').version).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });
});

describe.skipIf(!posix)('install pipeline against a local server', () => {
  const ASSET = 'ffmpeg-test-linux64-gpl.tar.xz';

  /** Builds a tar.xz with the FFmpeg-Builds layout whose "binaries" are shell scripts printing a version. */
  function buildPackage(version: string, opts: { broken?: boolean } = {}): void {
    const top = path.join(staticRoot, 'pkg', ASSET.replace('.tar.xz', ''));
    fs.rmSync(path.join(staticRoot, 'pkg'), { recursive: true, force: true });
    fs.mkdirSync(path.join(top, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(top, 'doc'), { recursive: true });
    for (const name of ['ffmpeg', 'ffprobe', 'ffplay']) {
      const script = opts.broken ? '#!/bin/sh\nexit 3\n' : `#!/bin/sh\necho "${name} version ${version} Copyright (c) the test suite"\n`;
      fs.writeFileSync(path.join(top, 'bin', name), script, { mode: 0o755 });
    }
    fs.writeFileSync(path.join(top, 'doc', 'ffmpeg'), 'a decoy with the same name outside bin/\n');
    execFileSync('tar', ['-cJf', path.join(staticRoot, ASSET), '-C', path.join(staticRoot, 'pkg'), path.basename(top)]);
    fs.writeFileSync(path.join(staticRoot, 'checksums.sha256'), `${'0'.repeat(64)}  other-file.zip\n${fileHash(path.join(staticRoot, ASSET))}  ${ASSET}\n`);
  }

  function plan(overrides: Partial<DownloadPlan> = {}): (name: BinaryName) => DownloadPlan | null {
    const p: DownloadPlan = {
      packageId: 'ffmpeg',
      url: `${server.url}/static/${ASSET}`,
      asset: ASSET,
      archive: 'tar.xz',
      checksumUrl: `${server.url}/static/checksums.sha256`,
      sha256: '',
      provides: ['ffmpeg', 'ffprobe'],
      ...overrides,
    };
    return (name) => (name === 'ffmpeg' || name === 'ffprobe' ? p : null);
  }

  it('installs both binaries of a package once, even when asked twice', async () => {
    freshProfile();
    buildPackage('7.7.7-test');
    const m = make({ plans: plan() });
    expect(byName(m.status(), 'ffmpeg').installable).toBe(true);
    expect(byName(m.status(), 'ffmpeg').source).not.toBe('managed');
    const events = record(m, 'ffprobe');

    const first = m.install('ffmpeg');
    const second = m.install('ffprobe');
    expect(second).toBe(first);
    expect(byName(m.status(), 'ffmpeg').installing).toBe(true);
    expect(byName(m.status(), 'ffprobe').installing).toBe(true);
    await first;
    expect(server.hits.get(`/static/${ASSET}`)).toBe(1);

    for (const name of ['ffmpeg', 'ffprobe'] as const) {
      const file = path.join(dataDir, 'bin', name);
      expect(m.resolve(name)).toBe(file);
      expect(byName(m.status(), name)).toMatchObject({ found: true, source: 'managed', path: file, version: '7.7.7-test', installing: false, message: '' });
      expect(fs.statSync(file).mode & 0o111).toBe(0o111);
      expect(execFileSync(file, ['-version'], { encoding: 'utf8' })).toContain(`${name} version 7.7.7-test`);
    }
    // Only the requested binaries are kept; the work folder is gone.
    expect(fs.readdirSync(path.join(dataDir, 'bin')).sort()).toEqual(['ffmpeg', 'ffprobe']);
    expect(events.some((e) => e.installing && /Downloading/.test(e.message))).toBe(true);
    expect(events.some((e) => e.installing && /Verifying checksum/.test(e.message))).toBe(true);
    expect(events[events.length - 1]).toMatchObject({ installing: false, found: true, version: '7.7.7-test' });
    expect(logText()).toContain(`${ASSET}: sha256 ${fileHash(path.join(staticRoot, ASSET))} verified`);

    // A later install is an update and replaces the binaries.
    buildPackage('8.0.0-test');
    await m.install('ffmpeg');
    expect(byName(m.status(), 'ffmpeg').version).toBe('8.0.0-test');
    expect(byName(m.status(), 'ffprobe').version).toBe('8.0.0-test');
  });

  it('keeps the installed binary when an update fails', async () => {
    freshProfile();
    buildPackage('1.0.0-test');
    const m = make({ plans: plan() });
    await m.install('ffmpeg');
    const file = m.resolve('ffmpeg');
    const stillOld = () => {
      expect(m.resolve('ffmpeg')).toBe(file);
      expect(execFileSync(file, ['-version'], { encoding: 'utf8' })).toContain('version 1.0.0-test');
      expect(fs.readdirSync(path.join(dataDir, 'bin')).sort()).toEqual(['ffmpeg', 'ffprobe']);
    };

    // Wrong checksum.
    buildPackage('2.0.0-test');
    fs.writeFileSync(path.join(staticRoot, 'checksums.sha256'), `${'f'.repeat(64)}  ${ASSET}\n`);
    await expect(m.install('ffmpeg')).rejects.toThrow(/Installing FFmpeg failed: Checksum mismatch for ffmpeg-test-linux64-gpl\.tar\.xz: expected f{64}, got [0-9a-f]{64}/);
    expect(byName(m.status(), 'ffmpeg')).toMatchObject({ installing: false, found: true, version: '1.0.0-test' });
    expect(byName(m.status(), 'ffmpeg').message).toMatch(/^Install failed: Checksum mismatch/);
    stillOld();
    // The failure note goes away with the next refresh.
    expect(byName(await m.refresh(), 'ffmpeg').message).toBe('');

    // Asset missing from the checksum list.
    fs.writeFileSync(path.join(staticRoot, 'checksums.sha256'), `${'f'.repeat(64)}  something-else.zip\n`);
    await expect(m.install('ffmpeg')).rejects.toThrow(/No checksum for ffmpeg-test-linux64-gpl\.tar\.xz/);
    stillOld();

    // A pinned hash is checked too.
    const pinned = make({ plans: plan({ checksumUrl: '', sha256: 'ab'.repeat(32) }) });
    await expect(pinned.install('ffmpeg')).rejects.toThrow(/Checksum mismatch/);
    stillOld();

    // A download that does not run is not installed.
    buildPackage('3.0.0-test', { broken: true });
    await expect(m.install('ffmpeg')).rejects.toThrow(/does not run on this system/);
    stillOld();

    // The server has no such file.
    const gone = make({ plans: plan({ url: `${server.url}/static/missing.tar.xz`, checksumUrl: '' }) });
    await expect(gone.install('ffprobe')).rejects.toThrow(/HTTP 404/);
    stillOld();

    // Not a usable archive.
    fs.writeFileSync(path.join(staticRoot, ASSET), content(20_000, 3));
    const junk = make({ plans: plan({ checksumUrl: '' }) });
    await expect(junk.install('ffmpeg')).rejects.toThrow(/Could not unpack/);
    stillOld();

    await expect(m.install('7z')).rejects.toThrow(/bundled/);
    await expect(m.install('aria2c')).rejects.toThrow(/cannot be downloaded automatically/);
  });

  it('follows redirects and unpacks zip downloads with 7-Zip', async () => {
    freshProfile();
    process.env.PATH = path.join(root, 'empty');
    const zipDir = path.join(staticRoot, 'zip');
    fs.rmSync(zipDir, { recursive: true, force: true });
    fs.mkdirSync(path.join(zipDir, 'rclone-v9.9.9-test-amd64'), { recursive: true });
    fs.writeFileSync(path.join(zipDir, 'rclone-v9.9.9-test-amd64', 'rclone'), '#!/bin/sh\necho "rclone v9.9.9-test"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(zipDir, 'rclone-v9.9.9-test-amd64', 'README.txt'), 'not wanted\n');
    const zip = path.join(staticRoot, 'rclone-test.zip');
    fs.rmSync(zip, { force: true });
    execFileSync(tools.sevenZip(), ['a', '-tzip', '-bso0', '-bsp0', zip, 'rclone-v9.9.9-test-amd64'], { cwd: zipDir });
    const target = `${server.url}/static/rclone-test.zip`;
    const p: DownloadPlan = {
      packageId: 'rclone',
      url: `${server.url}/redirect?to=${encodeURIComponent(`${server.url}/redirect?code=307&to=${encodeURIComponent(target)}`)}`,
      asset: 'rclone-test.zip',
      archive: 'zip',
      checksumUrl: '',
      sha256: fileHash(zip).toUpperCase(),
      provides: ['rclone'],
    };
    const m = make({ plans: (name) => (name === 'rclone' ? p : null) });
    // installMissing only fetches what is missing and installable.
    await m.installMissing();
    expect(server.hits.get('/redirect')).toBe(2);
    expect(server.hits.get('/static/rclone-test.zip')).toBe(1);
    expect(m.resolve('rclone')).toBe(path.join(dataDir, 'bin', 'rclone'));
    expect(byName(m.status(), 'rclone')).toMatchObject({ source: 'managed', version: '9.9.9-test' });
    expect(fs.readdirSync(path.join(dataDir, 'bin'))).toEqual(['rclone']);
    server.reset();
    await m.installMissing();
    expect(server.requests).toHaveLength(0);
  });

  it('downloads through the proxy from the network settings', async () => {
    freshProfile();
    buildPackage('4.5.6-test');
    const viaProxy: string[] = [];
    const proxy = http.createServer((req, res) => {
      viaProxy.push(`${req.method} ${req.url}`);
      const target = new URL(req.url || '');
      const upstream = http.request({ host: target.hostname, port: target.port, path: target.pathname + target.search, method: req.method, headers: req.headers }, (up) => {
        res.writeHead(up.statusCode || 502, up.headers);
        up.pipe(res);
      });
      upstream.on('error', () => res.destroy());
      req.pipe(upstream);
    });
    proxy.on('connect', (req, socket, head) => {
      viaProxy.push(`CONNECT ${req.url}`);
      const [host, port] = String(req.url).split(':');
      const up = net.connect(Number(port), host, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) up.write(head);
        up.pipe(socket);
        socket.pipe(up);
      });
      up.on('error', () => socket.destroy());
      socket.on('error', () => up.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', () => resolve()));
    try {
      settings.set({ network: { proxy: `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}` } });
      const m = make({ plans: plan() });
      await m.install('ffmpeg');
      expect(byName(m.status(), 'ffmpeg')).toMatchObject({ source: 'managed', version: '4.5.6-test' });
      // Checksum list and archive both went through the proxy.
      expect(viaProxy.length).toBeGreaterThanOrEqual(2);
    } finally {
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
});

describe('binary downloads', () => {
  it('continues an interrupted transfer instead of starting over', async () => {
    freshProfile();
    const size = 1_000_000;
    const dest = path.join(root, 'resumed.bin');
    const agent = new Agent();
    const retries: number[] = [];
    const progress: number[] = [];
    try {
      await downloadToFile(
        agent,
        `${server.url}/file/flaky.bin?size=${size}&seed=33&drop=300000&dropcount=2`,
        dest,
        (received, total) => {
          expect(total).toBe(size);
          progress.push(received);
        },
        (attempt) => retries.push(attempt),
      );
    } finally {
      await agent.destroy();
    }
    expect(fileHash(dest)).toBe(sha256(content(size, 33)));
    expect(retries).toEqual([1, 2]);
    // How many bytes arrive before a dropped connection is noticed varies, so only the shape is fixed:
    // each retry asks for the rest of the file, further along than the one before.
    const ranges = server.requests.map((r) => r.headers.range);
    expect(ranges).toHaveLength(3);
    expect(ranges[0]).toBeUndefined();
    const starts = ranges.slice(1).map((r) => Number(/^bytes=(\d+)-$/.exec(String(r))?.[1]));
    expect(starts[0]).toBeGreaterThan(0);
    expect(starts[0]).toBeLessThanOrEqual(300_000);
    expect(starts[1]).toBeGreaterThan(starts[0]);
    expect(starts[1]).toBeLessThanOrEqual(starts[0] + 300_000);
    for (const [i, p] of progress.entries()) expect(p).toBeGreaterThan(i ? progress[i - 1] : 0);
    expect(progress[progress.length - 1]).toBe(size);
  });

  it('downloads and installs yt-dlp, verified against the published checksums', async () => {
    freshProfile();
    process.env.PATH = path.join(root, 'empty');
    const m = make();
    expect(m.resolve('yt-dlp')).toBe('');
    expect(byName(m.status(), 'yt-dlp')).toMatchObject({ found: false, source: 'none', installable: true, required: true });
    const events = record(m, 'yt-dlp');

    await m.install('yt-dlp');

    const target = path.join(dataDir, 'bin', exeName('yt-dlp'));
    expect(m.resolve('yt-dlp')).toBe(target);
    const st = byName(m.status(), 'yt-dlp');
    expect(st).toMatchObject({ found: true, source: 'managed', path: target, installing: false, message: '' });
    expect(st.version).toMatch(/^\d{4}\.\d{2}\.\d{2}/);
    if (posix) expect(fs.statSync(target).mode & 0o111).toBe(0o111);
    expect(execFileSync(target, ['--version'], { encoding: 'utf8' }).trim()).toBe(st.version);
    expect(fs.readdirSync(path.join(dataDir, 'bin'))).toEqual([exeName('yt-dlp')]);

    // Progress was reported while the download ran.
    const during = events.filter((e) => e.installing);
    const fractions = during.map((e) => e.progress).filter((p) => p > 0 && p < 1);
    expect(fractions.length).toBeGreaterThan(0);
    for (const [i, f] of fractions.entries()) expect(f).toBeGreaterThanOrEqual(i ? fractions[i - 1] : 0);
    expect(during.some((e) => /^Downloading .+ of .+/.test(e.message))).toBe(true);
    expect(during.some((e) => /Verifying checksum/.test(e.message))).toBe(true);
    expect(events[events.length - 1]).toMatchObject({ installing: false, found: true, path: target });

    // The installed file is exactly what the release's checksum list names.
    const plan = downloadPlan('yt-dlp')!;
    const hash = fileHash(target);
    expect(logText()).toContain(`${plan.asset}: sha256 ${hash} verified`);
    process.env.PATH = savedPath;
    const published = spawnSync('curl', ['-fsSL', '--retry', '3', plan.checksumUrl], { encoding: 'utf8' });
    if (published.status === 0) expect(parseChecksums(published.stdout, plan.asset)).toBe(hash);
  }, 240_000);

  it('downloads and installs rclone from its zip archive', async () => {
    freshProfile();
    process.env.PATH = path.join(root, 'empty');
    const m = make();
    const events = record(m, 'rclone');
    await m.install('rclone');
    const target = path.join(dataDir, 'bin', exeName('rclone'));
    expect(m.resolve('rclone')).toBe(target);
    const st = byName(m.status(), 'rclone');
    expect(st).toMatchObject({ found: true, source: 'managed', path: target, installing: false });
    expect(st.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(execFileSync(target, ['version'], { encoding: 'utf8' })).toContain(`rclone v${st.version}`);
    expect(fs.readdirSync(path.join(dataDir, 'bin'))).toEqual([exeName('rclone')]);
    expect(events.some((e) => e.installing && e.progress > 0 && e.progress < 1)).toBe(true);
    expect(events.some((e) => e.installing && /Unpacking/.test(e.message))).toBe(true);
  }, 240_000);
});

// The real thing, as the Binary manager does it on first start: every tool is downloaded from
// its project's release page, checked against the published checksum, unpacked and started.
// Needs the network and fetches some hundred megabytes, so it only runs where it is asked for
// (CI sets AIO_TEST_REAL_INSTALL=1).
describe.runIf(process.env.AIO_TEST_REAL_INSTALL === '1')('install from the real release pages', () => {
  const packages = (['yt-dlp', 'ffmpeg', 'aria2c', 'rclone', 'deno'] as const).filter((n) => downloadPlan(n));

  it.each(packages)('installs %s and can start it', async (name) => {
    freshProfile();
    const m = make();
    const plan = downloadPlan(name)!;
    await m.install(name);
    for (const provided of plan.provides) {
      const st = byName(m.status(), provided);
      const file = path.join(dataDir, 'bin', exeName(provided));
      expect(st).toMatchObject({ found: true, source: 'managed', path: file, installing: false, message: '' });
      expect(st.version).toMatch(/\d/);
      expect(m.resolve(provided)).toBe(file);
      const r = spawnSync(file, CATALOG[provided].versionArgs, { encoding: 'utf8', windowsHide: true });
      expect(r.status).toBe(0);
      expect(parseVersion(provided, r.stdout)).toBe(st.version);
    }
    // Only the tools themselves are kept, and the download was verified where a checksum is published.
    expect(fs.readdirSync(path.join(dataDir, 'bin')).sort()).toEqual(plan.provides.map((n) => exeName(n)).sort());
    if (plan.checksumUrl || plan.sha256) expect(logText()).toMatch(new RegExp(`${plan.asset.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: sha256 [0-9a-f]{64} verified`));
  }, 10 * 60_000);
});
