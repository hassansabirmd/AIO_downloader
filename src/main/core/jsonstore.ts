import * as fs from 'node:fs';
import * as path from 'node:path';

/** Reads JSON, returning `fallback` when the file is missing or unreadable. */
export function readJson<T>(file: string, fallback: T): T {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return JSON.parse(text) as T;
  } catch {
    // A crash during a write can leave only the backup behind.
    try {
      return JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8')) as T;
    } catch {
      return fallback;
    }
  }
}

/** Atomic write: temp file + rename, keeping the previous version as .bak. */
export function writeJsonSync(file: string, value: unknown, backup = false): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  if (backup && fs.existsSync(file)) {
    try {
      fs.copyFileSync(file, `${file}.bak`);
    } catch {
      /* best effort */
    }
  }
  fs.renameSync(tmp, file);
}

export async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(value));
  try {
    await fs.promises.rename(tmp, file);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/** Debounced writer for values that change often. */
export class DebouncedJsonFile<T> {
  private timer: NodeJS.Timeout | null = null;
  private latest: T | undefined;
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly file: string,
    private readonly delayMs = 500,
  ) {}

  set(value: T): void {
    this.latest = value;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.delayMs);
    this.timer.unref?.();
  }

  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.latest === undefined) return this.writing;
    const value = this.latest;
    this.latest = undefined;
    this.writing = this.writing.then(() => writeJson(this.file, value)).catch(() => {});
    return this.writing;
  }

  flushSync(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.latest === undefined) return;
    try {
      writeJsonSync(this.file, this.latest);
    } catch {
      /* ignore */
    }
    this.latest = undefined;
  }
}
