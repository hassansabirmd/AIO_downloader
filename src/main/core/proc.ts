import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { abortError } from './limiter';

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onStdout?: (line: string) => void;
  onStderr?: (line: string) => void;
  /** Written to stdin, which is then closed. */
  stdin?: string;
  timeoutMs?: number;
  shell?: boolean;
  /** Keep at most this many characters of each stream in the result (default 256 KiB). */
  capture?: number;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Kills a process and all of its descendants (yt-dlp spawns ffmpeg, scripts may spawn anything). */
export function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {
      // taskkill missing or refused: at least the process itself is ended.
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
      }
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
  }
  const t = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }, 3000);
  t.unref?.();
}

function lineSplitter(onLine: (line: string) => void): { push: (chunk: string) => void; end: () => void } {
  let buf = '';
  return {
    push(chunk: string) {
      buf += chunk;
      let idx: number;
      // Progress output commonly uses bare carriage returns.
      while ((idx = buf.search(/[\r\n]/)) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(buf[idx] === '\r' && buf[idx + 1] === '\n' ? idx + 2 : idx + 1);
        if (line) onLine(line);
      }
    },
    end() {
      if (buf) onLine(buf);
      buf = '';
    },
  };
}

/**
 * Runs a process to completion, streaming its output line by line.
 * Rejects with an AbortError when the signal fires (after killing the process tree).
 * A non-zero exit code is not an error here; callers decide.
 */
export function runProcess(command: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(abortError(opts.signal));
    const limit = opts.capture ?? 256 * 1024;
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        shell: opts.shell ?? false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      return reject(err);
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const keep = (prev: string, chunk: string) => {
      const next = prev + chunk;
      return next.length > limit ? next.slice(next.length - limit) : next;
    };
    const outLines = lineSplitter((l) => opts.onStdout?.(l));
    const errLines = lineSplitter((l) => opts.onStderr?.(l));

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => {
      stdout = keep(stdout, c);
      outLines.push(c);
    });
    child.stderr?.on('data', (c: string) => {
      stderr = keep(stderr, c);
      errLines.push(c);
    });

    const onAbort = () => killTree(child);
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree(child);
        }, opts.timeoutMs)
      : null;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      outLines.end();
      errLines.end();
      fn();
    };

    child.on('error', (err) => finish(() => reject(err)));
    child.on('close', (code, sig) => {
      finish(() => {
        if (opts.signal?.aborted) reject(abortError(opts.signal));
        else resolve({ code: code ?? (sig ? 1 : 0), stdout, stderr, timedOut });
      });
    });

    child.stdin?.on('error', () => {});
    if (opts.stdin !== undefined) child.stdin?.end(opts.stdin);
    else child.stdin?.end();
  });
}

/** Runs a short command and returns trimmed stdout, or '' on any failure. */
export async function tryOutput(command: string, args: string[], timeoutMs = 15_000): Promise<string> {
  try {
    const r = await runProcess(command, args, { timeoutMs });
    return r.code === 0 ? (r.stdout || r.stderr).trim() : '';
  } catch {
    return '';
  }
}
