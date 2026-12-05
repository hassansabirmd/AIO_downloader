import { spawn, type ChildProcess } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { isHeaderName, TRANSPORT_HEADERS } from '@shared/headers';
import type { ProbeInfo, Task } from '@shared/types';
import { clamp, quoteArgs, sanitizeFileName, splitArgs } from '@shared/util';
import { abortError, sleep } from '../../core/limiter';
import type { ScopedLogger } from '../../core/logger';
import { killTree } from '../../core/proc';
import type { CoreServices, Engine, EngineFile, EngineResult, RunContext } from '../../core/services';
import { describeError, mergeCookies } from '../http/client';
import { createClient, effectiveProxy } from '../http/engine';
import { emptyProbe, probeHttp } from '../http/probe';
import { Aria2Rpc, Aria2RpcError, type Aria2Options, type Aria2State, type Aria2Status } from './rpc';

const POLL_MS = 500;
const MiB = 1024 * 1024;

interface Daemon {
  child: ChildProcess;
  rpc: Aria2Rpc;
  commandLine: string;
  confPath: string;
  exited: boolean;
  /** Set when the engine stopped the daemon on purpose. */
  stopped: boolean;
  exitInfo: string;
  /** Resolves when the process is gone. */
  closed: Promise<void>;
  /** Last lines the process printed, for error messages. */
  tail: string[];
  /** GIDs of downloads this engine is currently waiting for. */
  active: Set<string>;
  appliedLimit: number;
}

/** The daemon went away under a running download; the download can be added again. */
class DaemonGone extends Error {}

/** A file entry that also carries its folder below the download directory (multi-file torrents). */
interface Aria2Output extends EngineFile {
  dir: string;
}

function num(v: string | undefined): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function isLive(status: Aria2State): boolean {
  return status === 'active' || status === 'waiting' || status === 'paused';
}

/** URLs whose download only describes the real one (aria2 follows them). */
function isIndirect(url: string): boolean {
  return /^magnet:/i.test(url) || /\.(torrent|metalink|meta4)(\?.*)?$/i.test(url);
}

/** The pseudo download that fetches torrent metadata for a magnet link. */
function isMetadata(st: Aria2Status): boolean {
  return st.files.length > 0 && st.files.every((f) => f.path.startsWith('[METADATA]'));
}

function magnetName(url: string): string {
  const m = /[?&]dn=([^&]+)/i.exec(url);
  if (!m) return '';
  try {
    return sanitizeFileName(decodeURIComponent(m[1].replace(/\+/g, ' ')), '');
  } catch {
    return '';
  }
}

function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').trim();
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

/** Drops user supplied daemon arguments that would break the engine's control over the daemon. */
function filterExtraArgs(args: string[], warn: (message: string) => void): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const m = /^(--enable-rpc|--rpc-[a-z-]+|--conf-path|--no-conf|--stop-with-process|--daemon|-D)(=.*)?$/.exec(a);
    if (!m) {
      out.push(a);
      continue;
    }
    warn(`ignoring aria2 argument "${m[1]}" from the settings: it is managed by the app`);
    const takesValue = /^--(rpc-|conf-path|stop-with-process)/.test(m[1]);
    if (takesValue && !m[2] && i + 1 < args.length && !args[i + 1].startsWith('-')) i++;
  }
  return out;
}

/**
 * aria2 only resumes with its control file. With --continue a partial file that lost its
 * control file would be taken for a sequential download up to its (possibly preallocated)
 * size, so such leftovers are removed and downloaded again.
 */
async function dropUnresumable(dir: string, log: ScopedLogger): Promise<void> {
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return;
  }
  const all = new Set(names);
  for (const name of names) {
    if (name.endsWith('.aria2') || all.has(`${name}.aria2`)) continue;
    await fs.promises.rm(path.join(dir, name), { recursive: true, force: true }).catch(() => {});
    log.debug(`removed leftover "${name}" (no aria2 control file to resume from)`);
  }
}

function collectFiles(statuses: Aria2Status[]): Aria2Output[] {
  const out: Aria2Output[] = [];
  for (const st of statuses) {
    const root = path.resolve(st.dir);
    for (const f of st.files) {
      if (f.selected !== 'true' || !f.path || !path.isAbsolute(f.path)) continue;
      const file = path.resolve(f.path);
      if (!fs.existsSync(file)) continue;
      const rel = path.relative(root, path.dirname(file));
      out.push({ path: file, name: path.basename(file), dir: rel.startsWith('..') ? '' : rel.split(path.sep).filter(Boolean).join('/') });
    }
  }
  return out;
}

/** Downloads through a shared aria2c daemon controlled over JSON-RPC (HTTP/FTP, BitTorrent, Metalink). */
export class Aria2Engine implements Engine {
  readonly id = 'aria2' as const;
  private daemon: Daemon | null = null;
  private starting: Promise<Daemon> | null = null;
  private readonly log: ScopedLogger;

  constructor(private readonly services: CoreServices) {
    this.log = services.logger.scope('aria2');
  }

  /** Process id of the running daemon, 0 when it is not running. */
  get pid(): number {
    return this.daemon && !this.daemon.exited ? (this.daemon.child.pid ?? 0) : 0;
  }

  async probe(task: Task, run: RunContext): Promise<ProbeInfo> {
    if (/^https?:\/\//i.test(task.url)) {
      const { client, transport } = createClient(this.services, task.url, task.request, { trace: run.trace, signal: run.signal });
      try {
        const info = await probeHttp(client, task.url, task.request.method, run.signal);
        // The size of a .torrent or metalink file says nothing about the download it describes.
        if (isIndirect(task.url)) info.size = -1;
        return info;
      } finally {
        await transport.close();
      }
    }
    const info = emptyProbe(task.url);
    info.ok = true;
    if (/^magnet:/i.test(task.url)) info.fileName = magnetName(task.url);
    return info;
  }

  async download(task: Task, run: RunContext): Promise<EngineResult> {
    const options = await this.buildOptions(task, run);
    let commandShown = false;
    for (let restarts = 0; ; restarts++) {
      const daemon = await this.ensureDaemon();
      if (run.signal.aborted) throw abortError(run.signal);
      if (!commandShown) {
        run.command(daemon.commandLine);
        commandShown = true;
      }
      try {
        return await this.transfer(daemon, task, run, options);
      } catch (err) {
        if (!(err instanceof DaemonGone) || run.signal.aborted) throw err;
        if (daemon.stopped) throw new Error('aria2 was shut down while the download was running');
        if (restarts >= 2) throw new Error(`aria2c keeps stopping unexpectedly (${err.message})`);
        run.log.warn(`aria2c stopped unexpectedly (${err.message}); starting it again`);
      }
    }
  }

  /** Stops the daemon. Running downloads are stopped first so they stay resumable. */
  async shutdown(): Promise<void> {
    const daemon = this.daemon ?? (this.starting ? await this.starting.catch(() => null) : null);
    if (!daemon) return;
    if (this.daemon === daemon) this.daemon = null;
    daemon.stopped = true;
    if (!daemon.exited) {
      await this.stopDownloads(daemon, [...daemon.active]).catch(() => {});
      // Asked over RPC first. The process started here is not always aria2c itself: on Windows
      // the aria2c on PATH can be a launcher (Chocolatey, Scoop) with the real program as its
      // child, and ending only the launcher would leave that one running.
      await Promise.race([daemon.rpc.forceShutdown().catch(() => {}), sleep(1500)]);
      await Promise.race([daemon.closed, sleep(3000)]);
      if (!daemon.exited) {
        killTree(daemon.child);
        await Promise.race([daemon.closed, sleep(3000)]);
      }
      if (!daemon.exited) {
        daemon.child.kill('SIGKILL');
        await Promise.race([daemon.closed, sleep(2000)]);
      }
    }
    await daemon.rpc.close();
    await fs.promises.rm(daemon.confPath, { force: true }).catch(() => {});
  }

  // ------------------------------------------------------------------ daemon

  private ensureDaemon(): Promise<Daemon> {
    if (this.daemon && !this.daemon.exited) return Promise.resolve(this.daemon);
    if (!this.starting) {
      this.starting = this.startDaemon()
        .then((d) => (this.daemon = d))
        .finally(() => {
          this.starting = null;
        });
    }
    return this.starting;
  }

  private async startDaemon(): Promise<Daemon> {
    const bin = this.services.binaries.resolve('aria2c');
    if (!bin) throw new Error('aria2c was not found. Install it or set its path in Tools → Binary Manager.');
    const previous = this.daemon;
    if (previous) await previous.rpc.close();

    const s = this.services.settings.get();
    const dir = path.join(this.services.dataDir, 'aria2');
    await fs.promises.mkdir(dir, { recursive: true });
    // The RPC secret goes into a private file: command lines are visible to other users.
    const secret = crypto.randomBytes(24).toString('hex');
    const confPath = path.join(dir, 'aria2.conf');
    await fs.promises.rm(confPath, { force: true });
    await fs.promises.writeFile(confPath, `rpc-secret=${secret}\n`, { mode: 0o600, flag: 'wx' });

    const extra = filterExtraArgs(splitArgs(s.aria2.extraArgs), (m) => this.log.warn(m));
    let failure = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      const port = await freePort();
      const args = [
        `--conf-path=${confPath}`,
        '--enable-rpc',
        '--rpc-listen-all=false',
        `--rpc-listen-port=${port}`,
        `--stop-with-process=${process.pid}`,
        '--continue=true',
        '--auto-file-renaming=false',
        '--allow-overwrite=true',
        '--summary-interval=0',
        '--max-concurrent-downloads=64',
        `--seed-time=${Math.max(0, Number(s.aria2.seedTime) || 0)}`,
        '--follow-torrent=true',
        '--follow-metalink=true',
        // aria2's default writes zeros over the whole file before the first byte is downloaded.
        `--file-allocation=${s.network.fileAllocation === 'none' ? 'none' : 'trunc'}`,
        ...extra,
      ];
      const daemon = this.spawnDaemon(bin, args, new Aria2Rpc(port, secret), confPath, dir);
      try {
        const version = await this.waitReady(daemon);
        this.log.info(`aria2 ${version} started (pid ${daemon.child.pid}, RPC port ${port})`);
        return daemon;
      } catch (err) {
        failure = describeError(err);
        this.log.warn(`aria2c did not start (attempt ${attempt + 1}): ${failure}`);
        daemon.stopped = true;
        if (!daemon.exited) {
          killTree(daemon.child);
          daemon.child.kill('SIGKILL');
        }
        await daemon.rpc.close();
        if (daemon.child.pid === undefined) break; // could not be spawned at all
      }
    }
    throw new Error(`Could not start aria2c (${bin}): ${failure}`);
  }

  private spawnDaemon(bin: string, args: string[], rpc: Aria2Rpc, confPath: string, cwd: string): Daemon {
    const child = spawn(bin, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let markClosed = () => {};
    const daemon: Daemon = {
      child,
      rpc,
      commandLine: quoteArgs([bin, ...args]),
      confPath,
      exited: false,
      stopped: false,
      exitInfo: '',
      closed: new Promise<void>((resolve) => (markClosed = resolve)),
      tail: [],
      active: new Set(),
      appliedLimit: -1,
    };
    const gone = (info: string) => {
      if (daemon.exited) return;
      daemon.exited = true;
      daemon.exitInfo = info;
      if (!daemon.stopped) this.log.warn(`aria2c stopped: ${info}`);
      markClosed();
    };
    child.once('error', (err) => gone(describeError(err)));
    child.once('exit', (code, signal) => gone(signal ? `signal ${signal}` : `exit code ${code}`));
    const onOutput = (chunk: Buffer) => {
      for (const raw of chunk.toString('utf8').split(/\r?\n/)) {
        // eslint-disable-next-line no-control-regex
        const line = raw.replace(/\u001b\[[0-9;]*m/g, '').trim();
        if (!line) continue;
        daemon.tail.push(line);
        if (daemon.tail.length > 8) daemon.tail.shift();
        this.log.debug(line);
      }
    };
    child.stdout?.on('data', onOutput);
    child.stderr?.on('data', onOutput);
    // The daemon must not keep the app alive; --stop-with-process ends it when the app is gone.
    child.unref();
    (child.stdout as net.Socket | null)?.unref?.();
    (child.stderr as net.Socket | null)?.unref?.();
    return daemon;
  }

  private async waitReady(daemon: Daemon): Promise<string> {
    const deadline = Date.now() + 15_000;
    for (;;) {
      if (daemon.exited) throw new Error(`aria2c ended during start (${daemon.exitInfo})${daemon.tail.length ? `: ${daemon.tail.slice(-3).join(' | ')}` : ''}`);
      try {
        return (await daemon.rpc.getVersion()).version;
      } catch (err) {
        // An RPC level error means something else answers on that port.
        if (err instanceof Aria2RpcError) throw err;
        if (Date.now() > deadline) throw new Error('aria2c did not answer on its RPC port in time');
      }
      await sleep(100);
    }
  }

  /** Effective global download limit in bytes/s (0 = unlimited). */
  private globalLimit(): number {
    const n = this.services.settings.get().network;
    // The shared limiter carries the live value, which may come from a scheduler rule.
    const live = this.services.globalLimiter.bytesPerSecond;
    if (live > 0) return Math.floor(live);
    return n.speedLimitEnabled ? Math.max(0, Math.floor(n.speedLimit)) : 0;
  }

  private async applyGlobalLimit(daemon: Daemon): Promise<void> {
    const limit = this.globalLimit();
    if (limit === daemon.appliedLimit) return;
    await daemon.rpc.changeGlobalOption({ 'max-overall-download-limit': String(limit) });
    daemon.appliedLimit = limit;
  }

  /** Stops downloads (and whatever they spawned) and waits until aria2 has written their control files. */
  private async stopDownloads(daemon: Daemon, gids: string[]): Promise<string[]> {
    const { rpc } = daemon;
    const seen = new Set(gids);
    const queue = [...gids];
    const deadline = Date.now() + 5000;
    while (queue.length && !daemon.exited) {
      const gid = queue.shift()!;
      await rpc.forceRemove(gid).catch(() => {});
      let st: Aria2Status | null = null;
      do {
        st = await rpc.tellStatus(gid).catch(() => null);
        if (!st || !isLive(st.status)) break;
        await sleep(40);
      } while (Date.now() < deadline);
      // A torrent or metalink may have started its real download after the last poll.
      for (const child of st?.followedBy ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        queue.push(child);
      }
    }
    return [...seen];
  }

  // ------------------------------------------------------------------ download

  private async buildOptions(task: Task, run: RunContext): Promise<Aria2Options> {
    const s = this.services.settings.get();
    const n = s.network;
    const r = task.request;
    const isHttp = /^https?:\/\//i.test(task.url);
    const method = (r.method || 'GET').toUpperCase();
    if (isHttp && method !== 'GET') throw new Error(`aria2 can only send GET requests (this task uses ${method}). Use the built-in engine for it.`);

    const o: Aria2Options = { dir: run.workDir };
    // A custom name would hide the .torrent / .metalink suffix aria2 needs to follow the file.
    if (task.file.fileName && !isIndirect(task.url)) o.out = sanitizeFileName(task.file.fileName);

    let userAgent = r.userAgent || (r.profileId ? this.services.cookies.userAgent(r.profileId) : '') || n.userAgent;
    let referer = r.referer;
    let headerCookie = '';
    const headers = new Map<string, string>();
    for (const h of r.headers) {
      const name = oneLine(h.name || '');
      if (h.enabled === false || !name) continue;
      const value = oneLine(h.value || '');
      const lower = name.toLowerCase();
      if (lower === 'user-agent') userAgent = value;
      else if (lower === 'referer') referer = value;
      else if (lower === 'cookie') headerCookie = value;
      // aria2 sets Range and Host itself, cannot unpack a compressed body and manages its connections.
      else if (lower !== 'range' && lower !== 'host' && lower !== 'accept-encoding' && !TRANSPORT_HEADERS.has(lower) && isHeaderName(name)) headers.set(lower, `${name}: ${value}`);
    }
    const profileCookie = r.profileId ? await this.services.cookies.header(r.profileId, task.url).catch(() => '') : '';
    const cookie = mergeCookies(profileCookie, headerCookie, oneLine(r.cookies || ''));
    if (cookie) headers.set('cookie', `Cookie: ${cookie}`);
    if (headers.size) o.header = [...headers.values()];
    if (userAgent) o['user-agent'] = oneLine(userAgent);
    if (referer) o.referer = oneLine(referer);

    const splits = clamp(Math.floor(task.file.splits > 0 ? task.file.splits : n.splits) || 1, 1, 64);
    o.split = String(splits);
    o['max-connection-per-server'] = String(Math.min(16, splits));
    o['min-split-size'] = String(clamp(Math.floor(n.minSplitSize) || MiB, MiB, 1024 * MiB));
    o['max-download-limit'] = String(Math.max(0, Math.floor(task.file.speedLimit) || 0));
    // aria2 counts tries (0 = forever) and only retries a 503 when retry-wait is set.
    o['max-tries'] = String(Math.max(1, n.retries + 1));
    o['retry-wait'] = String(clamp(Math.ceil(n.retryDelayMs / 1000), 1, 600));
    o['connect-timeout'] = String(clamp(n.connectTimeoutSec, 1, 600));
    o.timeout = String(clamp(n.readTimeoutSec, 1, 600));
    if (r.insecureTls || n.insecureTls) o['check-certificate'] = 'false';

    const direct = (r.proxy || '').trim().toLowerCase() === 'direct';
    const proxy = effectiveProxy(r, n.proxy);
    if (proxy) {
      const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(proxy)?.[1].toLowerCase() ?? 'http';
      if (scheme !== 'http') {
        throw new Error(`aria2 supports HTTP proxies only, not ${scheme}://. Use the built-in engine for this download or set an HTTP proxy.`);
      }
    }
    if (proxy || direct) {
      // The protocol specific options (which aria2 also fills from the environment) win over all-proxy.
      for (const key of ['all-proxy', 'http-proxy', 'https-proxy', 'ftp-proxy']) o[key] = proxy;
    }
    return o;
  }

  private report(run: RunContext, statuses: Aria2Status[]): void {
    let downloaded = 0;
    let total = 0;
    let speed = 0;
    let connections = 0;
    let known = true;
    let message = '';
    for (const st of statuses) {
      const length = num(st.totalLength);
      const done = num(st.completedLength);
      downloaded += done;
      total += length;
      speed += num(st.downloadSpeed);
      connections += num(st.connections);
      if (length <= 0) known = false;
      if (isMetadata(st)) {
        known = false;
        message = 'Fetching torrent metadata';
      } else if (st.verifyIntegrityPending === 'true' || st.verifiedLength !== undefined) message = 'Checking existing data';
      else if (st.status === 'active' && st.seeder === 'true') message = 'Seeding';
      else if (st.status === 'waiting' && !message) message = 'Waiting for a free aria2 slot';
    }
    run.progress({
      downloaded,
      total: known ? total : -1,
      speed,
      connections,
      eta: known && speed > 0 ? Math.max(0, (total - downloaded) / speed) : -1,
      fraction: known ? Math.min(1, downloaded / total) : -1,
      message,
    });
  }

  private async transfer(daemon: Daemon, task: Task, run: RunContext, options: Aria2Options): Promise<EngineResult> {
    const { rpc } = daemon;
    const lost = () => new DaemonGone(daemon.exitInfo || 'process ended');
    await dropUnresumable(run.workDir, run.log);

    let root: string;
    try {
      await this.applyGlobalLimit(daemon);
      root = await rpc.addUri([task.url], options);
    } catch (err) {
      if (run.signal.aborted) throw abortError(run.signal);
      if (!(err instanceof Aria2RpcError)) {
        await sleep(300);
        if (daemon.exited || this.daemon !== daemon) throw lost();
      }
      throw err;
    }
    run.log.info(`added to aria2 as ${root} (split ${String(options.split)})`);

    const tracked = [root];
    let current = [root];
    daemon.active.add(root);
    let name = '';
    let failures = 0;
    let finished = false;
    try {
      for (;;) {
        if (run.signal.aborted) throw abortError(run.signal);
        let statuses: Aria2Status[];
        try {
          statuses = await Promise.all(current.map((gid) => rpc.tellStatus(gid)));
          failures = 0;
        } catch (err) {
          if (run.signal.aborted) throw abortError(run.signal);
          if (daemon.exited || this.daemon !== daemon) throw lost();
          // The exit of a crashed daemon is noticed a moment after its socket fails.
          if (err instanceof Aria2RpcError || ++failures >= 6) throw err;
          await sleep(POLL_MS, run.signal);
          continue;
        }

        const next: string[] = [];
        let followed = false;
        for (const st of statuses) {
          const children = st.status === 'complete' ? (st.followedBy ?? []) : [];
          if (!children.length) {
            next.push(st.gid);
            continue;
          }
          followed = true;
          for (const gid of children) {
            next.push(gid);
            tracked.push(gid);
            daemon.active.add(gid);
          }
          run.log.info(`${st.gid} is followed by ${children.join(', ')}`);
        }
        if (followed) {
          current = next;
          continue;
        }

        const failed = statuses.find((st) => st.status === 'error');
        if (failed) throw new Error(`${oneLine(failed.errorMessage || '') || 'Download failed'} (aria2 code ${failed.errorCode || '1'})`);
        if (statuses.some((st) => st.status === 'removed')) throw new Error('The download was removed from aria2');

        this.report(run, statuses);
        if (!task.file.fileName && statuses.length === 1 && !(isIndirect(task.url) && current[0] === root) && !isMetadata(statuses[0])) {
          const st = statuses[0];
          const known = st.bittorrent?.info?.name || (st.files.length === 1 && st.files[0].path ? path.basename(st.files[0].path) : '');
          if (known && known !== name) {
            name = known;
            run.setName(name);
          }
        }

        if (statuses.every((st) => st.status === 'complete')) {
          const files = collectFiles(statuses);
          if (!files.length) throw new Error('aria2 finished without producing a file');
          finished = true;
          run.log.info(`download complete: ${files.length} file(s), ${statuses.reduce((sum, st) => sum + num(st.completedLength), 0)} bytes`);
          return { files };
        }
        await this.applyGlobalLimit(daemon).catch(() => {});
        await sleep(POLL_MS, run.signal);
      }
    } finally {
      // Partial data and the .aria2 control file stay on disk, so a later run resumes.
      const all = finished || daemon.exited ? tracked : await this.stopDownloads(daemon, tracked).catch(() => tracked);
      for (const gid of all) daemon.active.delete(gid);
      if (!daemon.exited) await Promise.all(all.map((gid) => rpc.removeDownloadResult(gid).catch(() => {})));
    }
  }
}
