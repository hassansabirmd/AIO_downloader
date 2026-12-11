import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EnvHttpProxyAgent, ProxyAgent, Socks5ProxyAgent, request, type Dispatcher } from 'undici';
import type { BinaryName, BinaryStatus } from '@shared/types';
import { formatBytes } from '@shared/util';
import { fileSize, hashFile, listFiles } from '../core/files';
import { sleep } from '../core/limiter';
import type { Logger, ScopedLogger } from '../core/logger';
import { runProcess } from '../core/proc';
import type { BinaryResolver } from '../core/services';
import type { SettingsStore } from '../core/settings';
import { describeError, httpErrorFor, isRetryable } from '../engines/http/client';
import { parseContentRange } from '../engines/http/probe';
import { flattenHeaders } from '../engines/http/transport';
import { BINARY_NAMES, CATALOG, downloadPlan, exeName, parseChecksums, parseVersion, pathNames, type DownloadPlan } from './catalog';

export interface BinaryManagerOptions {
  dataDir: string;
  settings: SettingsStore;
  logger: Logger;
  /** Absolute path of the bundled 7za or ''. */
  bundled7z: string;
  /** Replaces the built-in download catalog (mirrors, tests). */
  plans?: (name: BinaryName) => DownloadPlan | null;
}

interface Located {
  path: string;
  source: BinaryStatus['source'];
  note: string;
}

interface Activity {
  installing: boolean;
  progress: number;
  message: string;
}

const USER_AGENT = 'AIO-Downloader';
const MAX_REDIRECTS = 10;
const DOWNLOAD_ATTEMPTS = 4;

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isRunnable(p: string): boolean {
  if (!isFile(p)) return false;
  if (process.platform === 'win32') return true;
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(names: string[]): string {
  const dirs = (process.env.PATH || process.env.Path || '')
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      if (isRunnable(candidate)) return candidate;
    }
  }
  return '';
}

/**
 * Full 7-Zip installs, preferred over the bundled 7za, which cannot extract RAR. On Linux these
 * are 7zz (7-Zip from 7-zip.org or the "7zip" package) and 7z (the "7zip" package of Ubuntu
 * 24.04 and later, or p7zip); RAR needs the "7zip-rar" or "p7zip-rar" package there.
 */
function installed7z(): string[] {
  if (process.platform !== 'win32') {
    const found = findOnPath(['7zz', '7z']);
    return found ? [found] : [];
  }
  const roots = [process.env.ProgramFiles, process.env.ProgramW6432, process.env['ProgramFiles(x86)']];
  return [...new Set(roots.filter((r): r is string => !!r))].map((r) => path.join(r, '7-Zip', '7z.exe'));
}

/** Debian/Ubuntu packages that provide a tool (yt-dlp and Deno are better taken from the Binary manager). */
const APT_PACKAGES: Partial<Record<BinaryName, string>> = { aria2c: 'aria2', ffmpeg: 'ffmpeg', ffprobe: 'ffmpeg', rclone: 'rclone' };

export function installHint(name: BinaryName, platform: NodeJS.Platform = process.platform): string {
  const title = CATALOG[name].title;
  if (name === '7z') return 'The bundled 7-Zip is missing; reinstall the app or set a path.';
  if (platform === 'darwin') return `Not found. Install ${title} yourself (for example with Homebrew) or set its path.`;
  if (platform === 'linux') {
    const pkg = APT_PACKAGES[name];
    return pkg
      ? `Not found. On Ubuntu or Debian install it with "sudo apt install ${pkg}" (other systems: the package manager), then press Refresh. Or set its path.`
      : `Not found. Install ${title} with your package manager or set its path.`;
  }
  return `Not found. Install ${title} yourself and set its path.`;
}

function lastLines(text: string, count = 3): string {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-count)
    .join(' | ');
}

/** Moves a staged file over `dest`, also when `dest` is a running executable on Windows. */
async function replaceFile(src: string, dest: string): Promise<void> {
  try {
    await fs.promises.rename(src, dest);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY' && code !== 'EEXIST') throw err;
  }
  // Windows refuses to overwrite a running executable but lets it be renamed out of the way.
  const aside = `${dest}.old-${Date.now().toString(36)}`;
  await fs.promises.rename(dest, aside);
  try {
    await fs.promises.rename(src, dest);
  } catch (err) {
    await fs.promises.rename(aside, dest).catch(() => {});
    throw err;
  }
  await fs.promises.rm(aside, { force: true }).catch(() => {});
}

/** GET that follows redirects itself (undici does not) and refuses to leave HTTPS. */
async function openUrl(dispatcher: Dispatcher, url: string, headers: Record<string, string>): Promise<Dispatcher.ResponseData> {
  const secure = new URL(url).protocol === 'https:';
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await request(current, { method: 'GET', headers: { 'user-agent': USER_AGENT, accept: '*/*', ...headers }, dispatcher });
    const location = res.headers.location;
    if (![301, 302, 303, 307, 308].includes(res.statusCode) || !location) return res;
    await res.body.dump().catch(() => {});
    current = new URL(Array.isArray(location) ? location[0] : location, current).toString();
    if (secure && new URL(current).protocol !== 'https:') throw new Error(`Refusing insecure redirect to ${current}`);
  }
  throw new Error(`Too many redirects for ${url}`);
}

async function fetchText(dispatcher: Dispatcher, url: string): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await openUrl(dispatcher, url, {});
      if (res.statusCode !== 200) {
        await res.body.dump().catch(() => {});
        throw httpErrorFor({ status: res.statusCode, headers: flattenHeaders(res.headers) }, `Request for ${url}`);
      }
      return await res.body.text();
    } catch (err) {
      if (attempt >= DOWNLOAD_ATTEMPTS || !isRetryable(err)) throw err;
      await sleep(500 * attempt);
    }
  }
}

/** One download attempt; continues a partial file left by an earlier attempt when the server allows it. */
async function downloadOnce(dispatcher: Dispatcher, url: string, dest: string, onProgress: (received: number, total: number) => void): Promise<void> {
  const have = Math.max(0, await fileSize(dest));
  const res = await openUrl(dispatcher, url, { 'accept-encoding': 'identity', ...(have > 0 ? { range: `bytes=${have}-` } : {}) });
  const headers = flattenHeaders(res.headers);
  let offset = 0;
  let total = -1;
  if (res.statusCode === 206) {
    const range = parseContentRange(headers['content-range']);
    if (!range || range.start !== have) {
      res.body.destroy();
      await fs.promises.rm(dest, { force: true });
      throw Object.assign(new Error('Unexpected range in response'), { retryable: true });
    }
    offset = have;
    total = range.total;
  } else if (res.statusCode === 200) {
    const length = Number(headers['content-length']);
    if (headers['content-length'] !== undefined && Number.isFinite(length)) total = length;
  } else {
    await res.body.dump().catch(() => {});
    if (res.statusCode === 416 && have > 0) {
      await fs.promises.rm(dest, { force: true });
      throw Object.assign(new Error('Partial download is no longer valid'), { retryable: true });
    }
    throw httpErrorFor({ status: res.statusCode, headers }, `Download of ${path.basename(dest)}`);
  }

  // Every chunk is on disk before the next one is read, so a dropped connection resumes exactly where the file ends.
  let received = offset;
  const fh = await fs.promises.open(dest, offset > 0 ? 'a' : 'w');
  try {
    for await (const chunk of res.body) {
      const buf = chunk as Buffer;
      for (let done = 0; done < buf.length; ) done += (await fh.write(buf, done, buf.length - done)).bytesWritten;
      received += buf.length;
      onProgress(received, total);
    }
  } finally {
    await fh.close();
  }
  if (total >= 0 && received !== total) {
    throw Object.assign(new Error(`Download ended early (${received} of ${total} bytes)`), { retryable: true });
  }
}

/**
 * Streams a URL into a file, reporting progress. Interrupted transfers are retried and
 * continue where they stopped when the server supports ranges.
 */
export async function downloadToFile(
  dispatcher: Dispatcher,
  url: string,
  dest: string,
  onProgress: (received: number, total: number) => void,
  onRetry: (attempt: number, err: unknown) => void = () => {},
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await downloadOnce(dispatcher, url, dest, onProgress);
      return;
    } catch (err) {
      if (attempt >= DOWNLOAD_ATTEMPTS || !isRetryable(err)) throw err;
      onRetry(attempt, err);
      await sleep(1000 * attempt);
    }
  }
}

/**
 * Finds the external tools the app relies on and installs or updates the ones it can
 * download itself into `<dataDir>/bin`.
 */
export class BinaryManager extends EventEmitter implements BinaryResolver {
  /** Directory managed downloads are installed into. */
  readonly binDir: string;
  private readonly log: ScopedLogger;
  private readonly located = new Map<BinaryName, Located>();
  private readonly versions = new Map<BinaryName, string>();
  /** Version by "path|mtime|size" so unchanged binaries are not started again on every refresh. */
  private readonly versionCache = new Map<string, string>();
  private readonly versionJobs = new Map<string, Promise<string>>();
  private readonly activity = new Map<BinaryName, Activity>();
  private readonly installs = new Map<BinaryName, Promise<void>>();
  private customPaths: string;
  private lastEmit = 0;

  constructor(private readonly opts: BinaryManagerOptions) {
    super();
    this.binDir = path.join(opts.dataDir, 'bin');
    this.log = opts.logger.scope('binaries');
    this.customPaths = JSON.stringify(opts.settings.get().binaries.paths);
    this.removeLeftovers();
    this.locateAll();
    opts.settings.on('changed', () => {
      const next = JSON.stringify(opts.settings.get().binaries.paths);
      if (next === this.customPaths) return;
      this.customPaths = next;
      void this.refresh().catch(() => {});
    });
  }

  resolve(name: BinaryName): string {
    return this.located.get(name)?.path || '';
  }

  status(): BinaryStatus[] {
    return BINARY_NAMES.map((name) => {
      const info = CATALOG[name];
      const loc = this.located.get(name) ?? { path: '', source: 'none' as const, note: '' };
      const act = this.activity.get(name);
      const installable = !!this.planFor(name);
      return {
        name,
        title: info.title,
        description: info.description,
        required: info.required,
        found: !!loc.path,
        path: loc.path,
        version: this.versions.get(name) || '',
        source: loc.source,
        installable,
        installing: act?.installing ?? false,
        progress: act?.progress ?? 0,
        message: act?.message || loc.note || (!loc.path && !installable ? installHint(name) : ''),
      };
    });
  }

  async refresh(): Promise<BinaryStatus[]> {
    this.locateAll();
    // Results of finished installs (failures) are only kept until the next refresh.
    for (const [name, act] of this.activity) if (!act.installing) this.activity.delete(name);
    await Promise.all(
      BINARY_NAMES.map(async (name) => {
        const file = this.resolve(name);
        const version = file ? await this.versionOf(name, file) : '';
        if (this.resolve(name) === file) this.versions.set(name, version);
      }),
    );
    return this.emitChanged();
  }

  install(name: BinaryName): Promise<void> {
    const plan = this.planFor(name);
    if (!plan) {
      const why = name === '7z' ? '7-Zip is bundled with the app and is not downloaded' : `${CATALOG[name].title} cannot be downloaded automatically on this platform`;
      return Promise.reject(new Error(`${why}. Install it yourself or set its path.`));
    }
    let run = this.installs.get(plan.packageId);
    if (!run) {
      run = this.runInstall(plan).finally(() => this.installs.delete(plan.packageId));
      this.installs.set(plan.packageId, run);
    }
    return run;
  }

  async installMissing(): Promise<void> {
    this.locateAll();
    const wanted = new Map<BinaryName, BinaryName>();
    for (const name of BINARY_NAMES) {
      if (this.resolve(name)) continue;
      const plan = this.planFor(name);
      if (plan && !wanted.has(plan.packageId)) wanted.set(plan.packageId, name);
    }
    const results = await Promise.allSettled([...wanted.values()].map((name) => this.install(name)));
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => describeError(r.reason));
    if (failed.length) throw new Error(failed.join('; '));
  }

  // ------------------------------------------------------------------ detection

  private planFor(name: BinaryName): DownloadPlan | null {
    return this.opts.plans ? this.opts.plans(name) : downloadPlan(name);
  }

  private locate(name: BinaryName): Located {
    let note = '';
    const custom = (this.opts.settings.get().binaries.paths[name] || '').trim().replace(/^"(.*)"$/, '$1');
    if (custom) {
      // A folder is accepted too: the binary is expected inside it under its usual name.
      for (const candidate of [custom, path.join(custom, exeName(name))]) if (isFile(candidate)) return { path: candidate, source: 'custom', note };
      note = `Custom path not found: ${custom}`;
    }
    const managed = path.join(this.binDir, exeName(name));
    if (isFile(managed)) return { path: managed, source: 'managed', note };
    if (name === '7z') {
      for (const candidate of installed7z()) if (isFile(candidate)) return { path: candidate, source: 'path', note };
      if (this.opts.bundled7z && isFile(this.opts.bundled7z)) return { path: this.opts.bundled7z, source: 'bundled', note };
    }
    const onPath = findOnPath(pathNames(name));
    if (onPath) return { path: onPath, source: 'path', note };
    return { path: '', source: 'none', note };
  }

  private locateAll(): void {
    for (const name of BINARY_NAMES) {
      const next = this.locate(name);
      if (this.located.get(name)?.path !== next.path) this.versions.delete(name);
      this.located.set(name, next);
    }
  }

  private async versionOf(name: BinaryName, file: string, useCache = true): Promise<string> {
    let key: string;
    try {
      const st = await fs.promises.stat(file);
      key = `${file}|${st.mtimeMs}|${st.size}`;
    } catch {
      return '';
    }
    const cached = useCache ? this.versionCache.get(key) : undefined;
    if (cached) return cached;
    // Overlapping refreshes share one process per binary.
    let job = this.versionJobs.get(key);
    if (!job) {
      job = this.readVersion(name, file).finally(() => this.versionJobs.delete(key));
      this.versionJobs.set(key, job);
    }
    const version = await job;
    if (version) this.versionCache.set(key, version);
    return version;
  }

  private async readVersion(name: BinaryName, file: string): Promise<string> {
    let output = '';
    try {
      // The first start of a freshly downloaded yt-dlp can take a while (self-extraction, virus scan).
      const r = await runProcess(file, CATALOG[name].versionArgs, { timeoutMs: 60_000, capture: 16 * 1024 });
      output = r.stdout.trim() || r.stderr.trim();
      // 7-Zip has no version switch; its banner comes with the usage text.
      if (name !== '7z' && r.code !== 0) output = '';
    } catch (err) {
      this.log.debug(`${file}: version check failed: ${describeError(err)}`);
    }
    return parseVersion(name, output);
  }

  private emitChanged(): BinaryStatus[] {
    const list = this.status();
    this.lastEmit = Date.now();
    this.emit('changed', list);
    return list;
  }

  /** Removes what an interrupted install or a replaced, then still running, executable left behind. */
  private removeLeftovers(): void {
    try {
      fs.rmSync(path.join(this.binDir, '.tmp'), { recursive: true, force: true });
      for (const n of fs.readdirSync(this.binDir)) if (/\.old-[a-z0-9]+$/.test(n)) fs.rmSync(path.join(this.binDir, n), { force: true });
    } catch {
      /* nothing installed yet, or still in use */
    }
  }

  // ------------------------------------------------------------------ install

  private setActivity(plan: DownloadPlan, act: Activity, force = true): void {
    for (const name of plan.provides) this.activity.set(name, { ...act });
    if (force || Date.now() - this.lastEmit >= 150) this.emitChanged();
  }

  private createDispatcher(): Dispatcher {
    const net = this.opts.settings.get().network;
    const timeouts = { headersTimeout: net.readTimeoutSec * 1000, bodyTimeout: net.readTimeoutSec * 1000 };
    const connect = { timeout: net.connectTimeoutSec * 1000 };
    const proxy = (net.proxy || '').trim();
    // TLS verification stays on for executables even when network.insecureTls is set.
    if (/^socks/i.test(proxy)) {
      return new Socks5ProxyAgent(proxy.replace(/^socks5h:/i, 'socks5:'), timeouts as ConstructorParameters<typeof Socks5ProxyAgent>[1]);
    }
    if (proxy) return new ProxyAgent({ uri: proxy, allowH2: false, ...timeouts, connect, requestTls: connect, proxyTls: connect });
    // No proxy configured: honour HTTP(S)_PROXY / NO_PROXY from the environment.
    return new EnvHttpProxyAgent({ allowH2: false, ...timeouts, connect });
  }

  private async expectedHash(dispatcher: Dispatcher, plan: DownloadPlan): Promise<string> {
    if (plan.sha256) return plan.sha256.toLowerCase();
    if (!plan.checksumUrl) return '';
    const expected = parseChecksums(await fetchText(dispatcher, plan.checksumUrl), plan.asset);
    if (!expected) throw new Error(`No checksum for ${plan.asset} in ${plan.checksumUrl}`);
    return expected;
  }

  /** Unpacks the download and returns the staged path of each provided binary. */
  private async unpack(plan: DownloadPlan, archive: string, work: string): Promise<Map<BinaryName, string>> {
    const staged = new Map<BinaryName, string>();
    const stage = path.join(work, 'stage');
    await fs.promises.mkdir(stage, { recursive: true });
    if (plan.archive === 'raw') {
      const dest = path.join(stage, exeName(plan.provides[0]));
      await fs.promises.rename(archive, dest);
      staged.set(plan.provides[0], dest);
      return staged;
    }

    const extracted = path.join(work, 'extracted');
    await fs.promises.mkdir(extracted, { recursive: true });
    const wanted = plan.provides.map((n) => exeName(n));
    if (plan.archive === 'zip') {
      const sevenZip = this.resolve('7z');
      if (!sevenZip) throw new Error(`7-Zip is needed to unpack ${plan.asset} but was not found`);
      const r = await runProcess(sevenZip, ['x', archive, `-o${extracted}`, '-y', '-bso0', '-bsp0', '-r', ...wanted], { timeoutMs: 15 * 60_000 });
      if (r.code > 1) throw new Error(`Could not unpack ${plan.asset}: ${lastLines(r.stderr || r.stdout) || `7-Zip exit code ${r.code}`}`);
    } else {
      const untar = async (members: string[]) => {
        try {
          return await runProcess('tar', ['-xJf', archive, '-C', extracted, ...members], { timeoutMs: 15 * 60_000 });
        } catch (err) {
          throw new Error(`Could not run tar to unpack ${plan.asset}: ${describeError(err)}`);
        }
      };
      // Only the needed members when the usual "<top>/bin/<name>" layout holds, everything otherwise.
      const top = plan.asset.replace(/\.tar\.xz$/i, '');
      let r = await untar(wanted.map((exe) => `${top}/bin/${exe}`));
      if (r.code !== 0) r = await untar([]);
      if (r.code !== 0) throw new Error(`Could not unpack ${plan.asset}: ${lastLines(r.stderr) || `tar exit code ${r.code}`}`);
    }

    const files = await listFiles(extracted);
    // Prefer "<top>/bin/<name>" over a file of the same name elsewhere in the archive.
    const rank = (f: string) => (path.basename(path.dirname(f)) === 'bin' ? 0 : 1000) + f.split(path.sep).length;
    for (const name of plan.provides) {
      const exe = exeName(name);
      const match = files.filter((f) => path.basename(f) === exe).sort((a, b) => rank(a) - rank(b))[0];
      if (!match) throw new Error(`${exe} was not found inside ${plan.asset}`);
      const dest = path.join(stage, exe);
      await fs.promises.rename(match, dest);
      staged.set(name, dest);
    }
    return staged;
  }

  private async runInstall(plan: DownloadPlan): Promise<void> {
    const title = CATALOG[plan.packageId].title;
    const work = path.join(this.binDir, '.tmp', `${plan.packageId}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`);
    const dispatcher = this.createDispatcher();
    this.setActivity(plan, { installing: true, progress: 0, message: 'Connecting…' });
    this.log.info(`installing ${title} from ${plan.url}`);
    try {
      await fs.promises.mkdir(work, { recursive: true });
      const archive = path.join(work, plan.asset);
      let expected = await this.expectedHash(dispatcher, plan);
      // The first progress report always goes out, later ones are throttled.
      let started = false;
      const onProgress = (received: number, total: number) => {
        const message = total > 0 ? `Downloading ${formatBytes(received, 1)} of ${formatBytes(total, 1)}` : `Downloading ${formatBytes(received, 1)}`;
        this.setActivity(plan, { installing: true, progress: total > 0 ? Math.min(1, received / total) : -1, message }, !started);
        started = true;
      };
      await downloadToFile(dispatcher, plan.url, archive, onProgress, (attempt, err) =>
        this.log.warn(`download of ${plan.asset} interrupted (${describeError(err)}); retry ${attempt} of ${DOWNLOAD_ATTEMPTS - 1}`),
      );

      if (expected) {
        this.setActivity(plan, { installing: true, progress: -1, message: 'Verifying checksum…' });
        const actual = (await hashFile(archive, ['sha256'])).sha256 || '';
        // "latest" may have moved to a new release between the two requests.
        if (actual !== expected && !plan.sha256) expected = await this.expectedHash(dispatcher, plan);
        if (actual !== expected) throw new Error(`Checksum mismatch for ${plan.asset}: expected ${expected}, got ${actual}`);
        this.log.info(`${plan.asset}: sha256 ${actual} verified`);
      }

      this.setActivity(plan, { installing: true, progress: -1, message: plan.archive === 'raw' ? 'Installing…' : 'Unpacking…' });
      const staged = await this.unpack(plan, archive, work);
      const installed: string[] = [];
      for (const [name, file] of staged) {
        if (process.platform !== 'win32') await fs.promises.chmod(file, 0o755);
        const version = await this.versionOf(name, file, false);
        if (!version) throw new Error(`The downloaded ${path.basename(file)} does not run on this system`);
        installed.push(`${name} ${version}`);
      }
      this.setActivity(plan, { installing: true, progress: -1, message: 'Installing…' });
      for (const [name, file] of staged) {
        const target = path.join(this.binDir, exeName(name));
        await replaceFile(file, target);
        // Archives keep file times, so a replaced binary can look unchanged: forget what was known about that path.
        for (const key of [...this.versionCache.keys()]) if (key.startsWith(`${target}|`)) this.versionCache.delete(key);
        this.versions.delete(name);
      }
      this.log.info(`installed ${installed.join(', ')} into ${this.binDir}`);
      for (const name of plan.provides) this.activity.delete(name);
    } catch (err) {
      const message = describeError(err);
      this.log.error(`installing ${title} failed: ${message}`);
      this.setActivity(plan, { installing: false, progress: 0, message: `Install failed: ${message}` });
      throw new Error(`Installing ${title} failed: ${message}`);
    } finally {
      await dispatcher.destroy().catch(() => {});
      await fs.promises.rm(work, { recursive: true, force: true }).catch(() => {});
      // The shared staging folder goes too unless another install is still using it.
      await fs.promises.rmdir(path.dirname(work)).catch(() => {});
    }
    await this.refresh();
  }
}
