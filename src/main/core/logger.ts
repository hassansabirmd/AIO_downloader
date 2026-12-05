import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { LogLevel, LogLine } from '@shared/types';

const LEVELS: Record<LogLevel, number> = { trace: 0, debug: 1, info: 2, warn: 3, error: 4 };
const TASK_RING = 800;
const GLOBAL_RING = 3000;

export interface ScopedLogger {
  trace(message: string): void;
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  log(level: LogLevel, message: string): void;
}

function stamp(at: number): string {
  return new Date(at).toISOString();
}

function dayName(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

/**
 * Application logger: a global daily file, one file per task, in-memory rings for the
 * debug console and the task details panel. File writes are batched.
 */
export class Logger extends EventEmitter {
  private level: LogLevel;
  private readonly ring: LogLine[] = [];
  private readonly taskRings = new Map<string, LogLine[]>();
  private readonly pending = new Map<string, string[]>();
  private timer: NodeJS.Timeout | null = null;
  readonly dir: string;
  readonly taskDir: string;

  constructor(dir: string, level: LogLevel = 'info') {
    super();
    this.dir = dir;
    this.taskDir = path.join(dir, 'tasks');
    this.level = level;
    fs.mkdirSync(this.taskDir, { recursive: true });
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  enabled(level: LogLevel): boolean {
    return LEVELS[level] >= LEVELS[this.level];
  }

  scope(scope: string, taskId = ''): ScopedLogger {
    const log = (level: LogLevel, message: string) => this.write(level, scope, message, taskId);
    return {
      log,
      trace: (m) => log('trace', m),
      debug: (m) => log('debug', m),
      info: (m) => log('info', m),
      warn: (m) => log('warn', m),
      error: (m) => log('error', m),
    };
  }

  /** Logger bound to a task: lines go to the task file and ring, warnings and errors also to the global log. */
  forTask(taskId: string, scope = 'task'): ScopedLogger {
    return this.scope(scope, taskId);
  }

  write(level: LogLevel, scope: string, message: string, taskId = ''): void {
    const line: LogLine = { at: Date.now(), level, scope, message };
    if (taskId) {
      // Task logs keep everything from debug upwards regardless of the global level.
      if (LEVELS[level] >= LEVELS.debug || this.enabled(level)) {
        let ring = this.taskRings.get(taskId);
        if (!ring) this.taskRings.set(taskId, (ring = []));
        ring.push(line);
        if (ring.length > TASK_RING) ring.splice(0, ring.length - TASK_RING);
        this.queue(path.join(this.taskDir, `${taskId}.log`), line);
      }
      if (LEVELS[level] < LEVELS.warn && !this.enabled(level)) return;
      if (LEVELS[level] < LEVELS.info) return;
      line.scope = `${scope}:${taskId}`;
    } else if (!this.enabled(level)) return;

    this.ring.push(line);
    if (this.ring.length > GLOBAL_RING) this.ring.splice(0, this.ring.length - GLOBAL_RING);
    this.queue(path.join(this.dir, `app-${dayName(line.at)}.log`), line);
    this.emit('line', line);
  }

  recent(limit = 500): LogLine[] {
    return this.ring.slice(-limit);
  }

  taskLines(taskId: string, limit = TASK_RING): LogLine[] {
    return (this.taskRings.get(taskId) || []).slice(-limit);
  }

  forgetTask(taskId: string, deleteFile = false): void {
    this.taskRings.delete(taskId);
    if (deleteFile) fs.promises.rm(path.join(this.taskDir, `${taskId}.log`), { force: true }).catch(() => {});
  }

  private queue(file: string, line: LogLine): void {
    let q = this.pending.get(file);
    if (!q) this.pending.set(file, (q = []));
    q.push(`${stamp(line.at)} ${line.level.toUpperCase().padEnd(5)} [${line.scope}] ${line.message}\n`);
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), 400);
      this.timer.unref?.();
    }
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const [file, lines] of this.pending) {
      try {
        fs.appendFileSync(file, lines.join(''));
      } catch {
        /* logging must never throw */
      }
    }
    this.pending.clear();
  }

  /** Deletes log files older than `days`. */
  async prune(days: number): Promise<void> {
    if (days <= 0) return;
    const cutoff = Date.now() - days * 86_400_000;
    for (const dir of [this.dir, this.taskDir]) {
      let names: string[] = [];
      try {
        names = await fs.promises.readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith('.log')) continue;
        const file = path.join(dir, name);
        try {
          const st = await fs.promises.stat(file);
          if (st.mtimeMs < cutoff) await fs.promises.rm(file, { force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }
}
