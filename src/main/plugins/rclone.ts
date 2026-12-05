import * as fs from 'node:fs';
import * as path from 'node:path';
import type { LogLevel, RcloneRemote, RcloneRemoteSpec } from '@shared/types';
import { formatBytes, formatDuration, formatSpeed, quoteArgs, splitArgs } from '@shared/util';
import type { ScopedLogger } from '../core/logger';
import { runProcess, type RunResult } from '../core/proc';
import type { CoreServices } from '../core/services';

export type RcloneLog = Pick<ScopedLogger, 'log'> | ((level: LogLevel, message: string) => void);

export interface RcloneUploadOptions {
  signal?: AbortSignal;
  onFraction: (fraction: number, message: string) => void;
  log?: RcloneLog;
  /** Additional rclone flags as one command-line string. */
  extraFlags?: string;
  /** Value for --bwlimit, e.g. "2M". Empty = unlimited. */
  bwlimit?: string;
  /** Receives the full command line for the task's details panel. */
  onCommand?: (line: string) => void;
}

export interface RcloneCreateOptions {
  signal?: AbortSignal;
  /** Receives rclone's output while it runs (for OAuth it contains the authorization link). */
  onOutput?: (line: string) => void;
}

export interface RcloneStats {
  bytes: number;
  totalBytes: number;
  speed: number;
  /** Seconds, -1 when unknown. */
  eta: number;
  lastError: string;
}

export interface RcloneLogEntry {
  level: string;
  msg: string;
  stats: RcloneStats | null;
}

const OAUTH_TIMEOUT_MS = 10 * 60_000;
const CONFIG_TIMEOUT_MS = 60_000;
const REMOTE_NAME = /^[\p{L}\p{N}_.+@][\p{L}\p{N}_.+@ -]*$/u;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** Parses one line of `--use-json-log` output; null when the line is not a JSON log entry. */
export function parseRcloneLogLine(line: string): RcloneLogEntry | null {
  const text = line.trim();
  if (!text.startsWith('{')) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof obj !== 'object' || obj === null) return null;
  const o = obj as Record<string, unknown>;
  let stats: RcloneStats | null = null;
  if (typeof o.stats === 'object' && o.stats !== null) {
    const s = o.stats as Record<string, unknown>;
    let speed = num(s.speed);
    // The global average is 0 for the first ticks; the per-file speed is available earlier.
    if (speed <= 0 && Array.isArray(s.transferring)) {
      for (const t of s.transferring) speed += num((t as Record<string, unknown> | null)?.speed);
    }
    stats = {
      bytes: num(s.bytes),
      totalBytes: num(s.totalBytes),
      speed,
      eta: typeof s.eta === 'number' && Number.isFinite(s.eta) ? s.eta : -1,
      lastError: typeof s.lastError === 'string' ? s.lastError : '',
    };
  }
  return { level: typeof o.level === 'string' ? o.level.toLowerCase() : '', msg: typeof o.msg === 'string' ? o.msg.trim() : '', stats };
}

/** Picks the most useful error line from plain (non-JSON) rclone output. */
export function rcloneErrorText(output: string): string {
  const lines = (output || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d\s+/, '').trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^(?:NOTICE\s*:\s*Fatal error|CRITICAL|ERROR)\s*:\s*(.+)$/.exec(lines[i]);
    if (m) return m[1];
  }
  const first = lines.find((l) => /^Error:\s*/.test(l));
  if (first) return first.replace(/^Error:\s*/, '');
  return lines[lines.length - 1] || '';
}

/** Joins the folder template result with a file's sub folder and name using forward slashes. */
export function joinRemotePath(base: string, dir: string, name: string): string {
  const parts = [base, dir, name].flatMap((p) => (p || '').split(/[\\/]+/)).filter((p) => p && p !== '.');
  const joined = parts.join('/');
  // A leading slash is meaningful for some backends (sftp: absolute path instead of the home folder).
  return /^[\\/]/.test(base || '') ? `/${joined}` : joined;
}

/** Wrapper around the rclone binary with an app-private configuration file. */
export class RcloneService {
  readonly configPath: string;

  constructor(private readonly services: CoreServices) {
    this.configPath = path.join(services.dataDir, 'rclone', 'rclone.conf');
  }

  /** Path of the rclone binary; throws a user-facing error when it is not installed. */
  binary(): string {
    const bin = this.services.binaries.resolve('rclone');
    if (!bin) throw new Error('rclone was not found. Install it under Tools → Binary Manager (or set its path there) to use cloud upload.');
    return bin;
  }

  private baseArgs(): string[] {
    // rclone warns on every call when the file is missing, and creates it world-readable otherwise.
    if (!fs.existsSync(this.configPath)) {
      fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
      fs.writeFileSync(this.configPath, '', { mode: 0o600 });
    }
    return ['--config', this.configPath, '--ask-password=false'];
  }

  private exec(args: string[], opts: { timeoutMs?: number; signal?: AbortSignal; onLine?: (line: string) => void } = {}): Promise<RunResult> {
    const bin = this.binary();
    return runProcess(bin, [...this.baseArgs(), ...args], {
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      onStdout: opts.onLine,
      onStderr: opts.onLine,
    });
  }

  async listRemotes(): Promise<RcloneRemote[]> {
    const r = await this.exec(['config', 'dump'], { timeoutMs: 20_000 });
    if (r.timedOut) throw new Error('rclone did not answer within 20 s');
    if (r.code !== 0) throw new Error(`rclone could not read its configuration: ${rcloneErrorText(r.stderr || r.stdout)}`);
    let data: unknown;
    try {
      data = JSON.parse(r.stdout.trim() || '{}');
    } catch {
      throw new Error('rclone returned an unreadable remote list');
    }
    if (typeof data !== 'object' || data === null) return [];
    return Object.entries(data as Record<string, { type?: unknown } | null>)
      .map(([name, section]) => ({ name, type: typeof section?.type === 'string' ? section.type : '' }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Creates a remote with `rclone config create`. With `spec.oauth` rclone opens the system
   * browser and this call waits until the authorization finished or timed out.
   * An existing remote of the same name is not replaced.
   */
  async createRemote(spec: RcloneRemoteSpec, opts: RcloneCreateOptions = {}): Promise<{ ok: boolean; error: string }> {
    const name = (spec.name || '').trim();
    const type = (spec.type || '').trim();
    if (!REMOTE_NAME.test(name) || name !== spec.name) {
      return { ok: false, error: 'Invalid remote name: use letters, digits, "_", "-", ".", "+", "@" and spaces; it must not start with "-" or a space or end with a space.' };
    }
    if (!/^[a-z0-9]+$/i.test(type)) return { ok: false, error: 'Select a storage type for the remote.' };

    const options: Record<string, string> = { ...(spec.options ?? {}) };
    if (spec.oauth && options.config_is_local === undefined) options.config_is_local = 'true';
    const pairs: string[] = [];
    for (const [key, value] of Object.entries(options)) {
      if (!/^[A-Za-z0-9_]+$/.test(key)) return { ok: false, error: `Invalid option name "${key}".` };
      const text = String(value ?? '');
      // The config file is line based; a line break would let a value add options or sections.
      if (/[\r\n]/.test(text)) return { ok: false, error: `Option "${key}" must not contain line breaks.` };
      pairs.push(`${key}=${text}`);
    }

    let started = false;
    // An interrupted or failed run leaves a section without credentials behind.
    const discard = () => this.exec(['config', 'delete', name], { timeoutMs: 20_000 }).catch(() => undefined);
    try {
      // `config create` drops an existing section before it starts, so a failed attempt would destroy a working remote.
      if ((await this.listRemotes()).some((r) => r.name === name)) {
        return { ok: false, error: `A remote named "${name}" already exists. Delete it first or choose another name.` };
      }
      started = true;
      // --obscure: password-type options are stored the way rclone expects, whatever the plain text looks like.
      // --no-output: the created section (which contains tokens) is not echoed.
      const r = await this.exec(['config', 'create', name, type, ...pairs, '--obscure', '--no-output'], {
        timeoutMs: spec.oauth ? OAUTH_TIMEOUT_MS : CONFIG_TIMEOUT_MS,
        signal: opts.signal,
        onLine: opts.onOutput,
      });
      if (r.code === 0 && !r.timedOut) return { ok: true, error: '' };
      await discard();
      if (r.timedOut) {
        return { ok: false, error: spec.oauth ? 'The authorization was not completed in the browser within 10 minutes.' : 'rclone did not finish within 60 s.' };
      }
      return { ok: false, error: rcloneErrorText(r.stderr || r.stdout) || `rclone exited with code ${r.code}` };
    } catch (err) {
      if (started) await discard();
      return { ok: false, error: opts.signal?.aborted ? 'Canceled' : errorMessage(err) };
    }
  }

  /** Removes a remote from the app's configuration; throws when rclone reports an error. */
  async deleteRemote(name: string): Promise<void> {
    const remote = (name || '').replace(/:+$/, '');
    if (!remote) throw new Error('No remote selected');
    const r = await this.exec(['config', 'delete', remote], { timeoutMs: 20_000 });
    if (r.timedOut) throw new Error('rclone did not answer within 20 s');
    if (r.code !== 0) throw new Error(rcloneErrorText(r.stderr || r.stdout) || `rclone exited with code ${r.code}`);
  }

  /** Lists the top level of a remote (or of `remotePath` below it) to check that it is reachable. */
  async testRemote(name: string, remotePath = ''): Promise<{ ok: boolean; output: string }> {
    const remote = (name || '').replace(/:+$/, '');
    if (!remote) return { ok: false, output: 'No remote selected' };
    try {
      const r = await this.exec(
        ['lsd', `${remote}:${remotePath}`, '--max-depth', '1', '--contimeout', '10s', '--timeout', '15s', '--retries', '1', '--low-level-retries', '1'],
        { timeoutMs: 30_000 },
      );
      if (r.timedOut) return { ok: false, output: 'The remote did not answer within 30 s.' };
      // Exit code 3 = "directory not found": the remote was reached, the folder just does not exist yet.
      if (r.code === 3) return { ok: true, output: 'The remote answered. This folder does not exist yet; the first upload creates it.' };
      if (r.code !== 0) return { ok: false, output: rcloneErrorText(r.stderr || r.stdout) || `rclone exited with code ${r.code}` };
      const listing = r.stdout.trim();
      return { ok: true, output: listing || 'The remote answered (no folders at this level).' };
    } catch (err) {
      return { ok: false, output: errorMessage(err) };
    }
  }

  /**
   * Copies one local file to `remote:remotePath` and returns that target.
   * Progress comes from rclone's JSON stats on stderr.
   */
  async upload(localPath: string, remote: string, remotePath: string, opts: RcloneUploadOptions): Promise<string> {
    const name = (remote || '').trim().replace(/:+$/, '');
    if (!name) throw new Error('No rclone remote selected for the upload');
    const rel = (remotePath || '').replace(/\\/g, '/') || path.basename(localPath);
    const target = `${name}:${rel}`;
    const base = path.basename(localPath);
    const log = (level: LogLevel, message: string) => {
      if (typeof opts.log === 'function') opts.log(level, message);
      else opts.log?.log(level, message);
    };

    const bin = this.binary();
    const args = [...this.baseArgs(), 'copyto', localPath, target, '--use-json-log', '--stats', '500ms', '--stats-log-level', 'NOTICE'];
    if (opts.bwlimit?.trim()) args.push('--bwlimit', opts.bwlimit.trim());
    if (opts.extraFlags?.trim()) args.push(...splitArgs(opts.extraFlags));
    opts.onCommand?.(quoteArgs([bin, ...args]));

    const seen = { error: '', failure: '', plain: '' };
    const r = await runProcess(bin, args, {
      signal: opts.signal,
      onStdout: (line) => log('debug', `rclone: ${line}`),
      onStderr: (line) => {
        const entry = parseRcloneLogLine(line);
        if (!entry) {
          seen.plain += `${line}\n`;
          log('debug', `rclone: ${line}`);
          return;
        }
        if (entry.stats) {
          const s = entry.stats;
          if (s.lastError) seen.error = s.lastError;
          const fraction = s.totalBytes > 0 ? Math.min(1, s.bytes / s.totalBytes) : 0;
          const detail = [
            s.totalBytes > 0 ? `${formatBytes(s.bytes)} / ${formatBytes(s.totalBytes)}` : formatBytes(s.bytes),
            s.speed > 0 ? formatSpeed(s.speed) : '',
            s.eta > 0 ? `ETA ${formatDuration(s.eta)}` : '',
          ].filter(Boolean);
          opts.onFraction(fraction, `Uploading ${base}: ${detail.join(' · ')}`);
          return;
        }
        if (entry.level === 'critical' || entry.level === 'emergency' || /^Failed to /.test(entry.msg)) {
          seen.failure = entry.msg;
          log('warn', `rclone: ${entry.msg}`);
        } else if (entry.level === 'error') {
          seen.error = entry.msg;
          log('warn', `rclone: ${entry.msg}`);
        } else log('debug', `rclone: ${entry.msg}`);
      },
    });
    if (r.code !== 0) {
      const reason = seen.failure || seen.error || rcloneErrorText(seen.plain) || 'no error message';
      throw new Error(`Upload to ${target} failed (rclone exit code ${r.code}): ${reason}`);
    }
    opts.onFraction(1, `Uploaded ${base}`);
    return target;
  }
}
