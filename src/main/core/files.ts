import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HashAlgo } from '@shared/types';
import { splitExt } from '@shared/util';
import { abortError } from './limiter';

export type FractionFn = (fraction: number, message?: string) => void;

export async function exists(p: string): Promise<boolean> {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

/** "file.zip" → "file (1).zip" until the name is free. */
export async function uniquePath(dest: string): Promise<string> {
  if (!(await exists(dest))) return dest;
  const dir = path.dirname(dest);
  const [stem, ext] = splitExt(path.basename(dest));
  for (let i = 1; i < 10_000; i++) {
    const candidate = path.join(dir, `${stem} (${i})${ext}`);
    if (!(await exists(candidate))) return candidate;
  }
  return path.join(dir, `${stem} (${Date.now()})${ext}`);
}

/** Computes one or more digests in a single pass. */
export async function hashFile(
  file: string,
  algos: HashAlgo[],
  onFraction?: FractionFn,
  signal?: AbortSignal,
): Promise<Partial<Record<HashAlgo, string>>> {
  const st = await fs.promises.stat(file);
  const hashes = algos.map((a) => crypto.createHash(a));
  let done = 0;
  const stream = fs.createReadStream(file, { highWaterMark: 1024 * 1024 });
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    if (signal?.aborted) {
      stream.destroy();
      throw abortError(signal);
    }
    for (const h of hashes) h.update(chunk);
    done += chunk.length;
    onFraction?.(st.size ? done / st.size : 1);
  }
  const out: Partial<Record<HashAlgo, string>> = {};
  algos.forEach((a, i) => (out[a] = hashes[i].digest('hex')));
  return out;
}

export function algoForHashLength(hex: string): HashAlgo | null {
  switch (hex.trim().length) {
    case 32:
      return 'md5';
    case 40:
      return 'sha1';
    case 64:
      return 'sha256';
    case 128:
      return 'sha512';
    default:
      return null;
  }
}

async function copyWithProgress(src: string, dest: string, onFraction?: FractionFn, signal?: AbortSignal): Promise<void> {
  const st = await fs.promises.stat(src);
  const input = fs.createReadStream(src, { highWaterMark: 1024 * 1024 });
  const output = fs.createWriteStream(dest);
  let done = 0;
  try {
    for await (const chunk of input as AsyncIterable<Buffer>) {
      if (signal?.aborted) throw abortError(signal);
      if (!output.write(chunk)) await new Promise<void>((r) => output.once('drain', () => r()));
      done += chunk.length;
      onFraction?.(st.size ? done / st.size : 1);
    }
    await new Promise<void>((resolve, reject) => {
      output.once('error', reject);
      output.end(() => resolve());
    });
  } catch (err) {
    input.destroy();
    output.destroy();
    await fs.promises.rm(dest, { force: true }).catch(() => {});
    throw err;
  }
}

/** Renames when possible, falls back to copy + delete across volumes. */
export async function moveFile(src: string, dest: string, onFraction?: FractionFn, signal?: AbortSignal): Promise<void> {
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  try {
    await fs.promises.rename(src, dest);
    onFraction?.(1);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') throw err;
  }
  await copyWithProgress(src, dest, onFraction, signal);
  await fs.promises.rm(src, { force: true });
}

/** Binary concatenation of parts, in the given order. */
export async function concatFiles(parts: string[], dest: string, onFraction?: FractionFn, signal?: AbortSignal): Promise<number> {
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  let total = 0;
  for (const p of parts) total += (await fs.promises.stat(p)).size;
  const output = fs.createWriteStream(dest);
  let done = 0;
  try {
    for (const p of parts) {
      const input = fs.createReadStream(p, { highWaterMark: 1024 * 1024 });
      for await (const chunk of input as AsyncIterable<Buffer>) {
        if (signal?.aborted) {
          input.destroy();
          throw abortError(signal);
        }
        if (!output.write(chunk)) await new Promise<void>((r) => output.once('drain', () => r()));
        done += chunk.length;
        onFraction?.(total ? done / total : 1, path.basename(p));
      }
    }
    await new Promise<void>((resolve, reject) => {
      output.once('error', reject);
      output.end(() => resolve());
    });
  } catch (err) {
    output.destroy();
    await fs.promises.rm(dest, { force: true }).catch(() => {});
    throw err;
  }
  return total;
}

export async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(d: string): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) out.push(full);
    }
  }
  await walk(dir);
  return out.sort();
}

export async function removeDirIfEmpty(dir: string): Promise<void> {
  try {
    const entries = await fs.promises.readdir(dir);
    if (!entries.length) await fs.promises.rmdir(dir);
  } catch {
    /* ignore */
  }
}

export async function fileSize(p: string): Promise<number> {
  try {
    return (await fs.promises.stat(p)).size;
  } catch {
    return -1;
  }
}
