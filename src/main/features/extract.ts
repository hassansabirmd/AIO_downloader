import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { quoteArgs } from '@shared/util';
import { abortError } from '../core/limiter';
import type { ExtractFn } from '../core/manager';
import { killTree } from '../core/proc';

const STDERR_LIMIT = 64 * 1024;

/** True when the file starts with the RAR 4 / RAR 5 signature ("Rar!\x1a\x07"). */
async function looksLikeRar(file: string): Promise<boolean> {
  try {
    const fh = await fs.promises.open(file, 'r');
    try {
      const buf = Buffer.alloc(6);
      const { bytesRead } = await fh.read(buf, 0, 6, 0);
      return bytesRead === 6 && buf.equals(Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]));
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

function errorLines(stderr: string): string[] {
  return stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^(ERRORS?:|WARNINGS?:|System ERROR:)$/i.test(l));
}

/** Turns 7-Zip's exit code and error output into a message a user can act on. */
export async function describe7zFailure(code: number, stderr: string, archive: string, sevenZip: string, hadPassword: boolean): Promise<string> {
  const name = path.basename(archive);
  const lines = errorLines(stderr);
  const detail = lines.slice(0, 4).join(' | ');
  const isVolume = /\.(\d{3}|z\d{2}|part\d+\.rar|r\d{2})$/i.test(name);

  if (/wrong password/i.test(stderr)) {
    return hadPassword ? `Wrong password for ${name}` : `${name} is password protected. Set the archive password in the task's extract options and retry.`;
  }
  if (/missing volume|unexpected end of (archive|data)|unavailable (start of archive|data)/i.test(stderr)) {
    return isVolume
      ? `${name}: a volume of this multi-part archive is missing or incomplete. Make sure every part was downloaded and retry.`
      : `${name} is incomplete (unexpected end of archive). Download it again.`;
  }
  if (/can ?not open (the )?file as (\[\w+\] )?archive|is not (a )?supported archive|unsupported (method|archive)/i.test(stderr)) {
    if (/\.rar$/i.test(name) || /\.r\d{2}$/i.test(name) || (await looksLikeRar(archive))) {
      // 7za and 7zr are the reduced standalone builds without the RAR decoder.
      const full =
        process.platform === 'win32'
          ? 'Install the full 7-Zip from 7-zip.org or set the path of a full 7z in Tools → Binary Manager.'
          : 'Install a full 7-Zip with RAR support (Ubuntu and Debian: "sudo apt install 7zip 7zip-rar") or set the path of a full 7z in Tools → Binary Manager.';
      return /^7z[ar]/i.test(path.basename(sevenZip))
        ? `${name} is a RAR archive, which the bundled 7-Zip (7za) cannot extract. ${full}`
        : `${name} is a RAR archive this 7-Zip could not open: it is damaged, or RAR support is missing. ${full}`;
    }
    if (/unsupported method/i.test(stderr)) return `${name} uses a compression method this 7-Zip does not support. A full, current 7-Zip install may be needed. (${detail})`;
    return `${name} is not an archive 7-Zip can open, or it is damaged.`;
  }
  if (/crc failed|data error|headers error/i.test(stderr)) return `${name} is damaged: ${detail}`;
  if (/not enough space|no space left|disk full/i.test(stderr)) return `Not enough disk space to extract ${name}`;
  if (/no more files|cannot find (the )?(file|archive)|no such file/i.test(stderr)) return `Archive not found: ${archive}`;
  return `7-Zip could not extract ${name} (exit code ${code})${detail ? `: ${detail}` : ''}`;
}

/**
 * Archive extraction through 7-Zip: `7z x <archive> -o<outDir> -y -bsp1 -bso0 -p<password>`.
 * `resolve7z` is asked on every call so a newly installed 7-Zip is picked up.
 */
export function createExtractor(resolve7z: () => string): ExtractFn {
  return async (archive, outDir, password, run, onFraction) => {
    const sevenZip = resolve7z();
    if (!sevenZip) throw new Error('7-Zip was not found. Check Tools → Binary Manager.');
    if (run.signal.aborted) throw abortError(run.signal);

    // -p is always given (empty when there is no password): without it 7-Zip would wait for
    // one to be typed when it meets an encrypted archive.
    const base = ['x', archive, `-o${outDir}`, '-y', '-bsp1', '-bso0'];
    run.command(quoteArgs([sevenZip, ...base, password ? '-p***' : '-p']));

    const { code, stderr } = await new Promise<{ code: number; stderr: string }>((resolve, reject) => {
      const child = spawn(sevenZip, [...base, `-p${password}`], {
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let errText = '';
      let pending = '\r';
      let lastPercent = -1;
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        // Progress is redrawn in place with backspaces or carriage returns, not printed as lines.
        // Only a number right after such a redraw counts, so "50%" in a file name is not taken for progress.
        const text = pending + chunk;
        let percent = -1;
        // eslint-disable-next-line no-control-regex
        for (const m of text.matchAll(/[\u0008\r\n] *(\d{1,3})%/g)) percent = Number(m[1]);
        pending = text.slice(-8);
        if (percent >= 0 && percent <= 100 && percent !== lastPercent) {
          lastPercent = percent;
          onFraction(percent / 100);
        }
      });
      child.stderr?.on('data', (chunk: string) => {
        if (errText.length < STDERR_LIMIT) errText += chunk;
      });
      // 7-Zip starts no processes of its own. On Windows it is ended directly, which takes
      // effect at once; taskkill needs a moment to start, long enough to unpack a small archive.
      const onAbort = () => {
        if (process.platform === 'win32') child.kill();
        else killTree(child);
      };
      run.signal.addEventListener('abort', onAbort, { once: true });
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        run.signal.removeEventListener('abort', onAbort);
        fn();
      };
      child.once('error', (err) => finish(() => reject(new Error(`Could not start 7-Zip (${sevenZip}): ${err.message}`))));
      child.once('close', (exit, signal) =>
        finish(() => {
          if (run.signal.aborted) reject(abortError(run.signal));
          else resolve({ code: exit ?? (signal ? 255 : 0), stderr: errText });
        }),
      );
    });

    // Exit code 1 is a warning (for example an archive with a wrong file extension): the files are there.
    if (code > 1) throw new Error(await describe7zFailure(code, stderr, archive, sevenZip, !!password));
    if (code === 1) run.log.warn(`7-Zip reported warnings for ${path.basename(archive)}: ${errorLines(stderr).slice(0, 4).join(' | ')}`);
    onFraction(1);
  };
}
