// Locates (and when needed downloads) the external tools used by integration tests.
// Tools are cached in tests/.tmp/bin so they are fetched once per checkout.
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export const TOOLS_DIR = path.resolve(__dirname, '..', '.tmp', 'bin');

function which(name: string): string {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], { encoding: 'utf8' });
  if (r.status !== 0) return '';
  return r.stdout.split(/\r?\n/)[0].trim();
}

function curl(url: string, dest: string): boolean {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.download`;
  const r = spawnSync('curl', ['-fsSL', '--retry', '3', '-o', tmp, url], { stdio: 'ignore' });
  if (r.status !== 0) {
    fs.rmSync(tmp, { force: true });
    return false;
  }
  fs.renameSync(tmp, dest);
  return true;
}

/** Path of 7za shipped with the 7zip-bin package. */
export function sevenZip(): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const p = (require('7zip-bin') as { path7za: string }).path7za;
  try {
    fs.chmodSync(p, 0o755);
  } catch {
    /* ignore */
  }
  return p;
}

export function ffmpeg(): string {
  return which('ffmpeg');
}

export function ffprobe(): string {
  return which('ffprobe');
}

export function ytdlp(): string {
  const exe = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  const local = path.join(TOOLS_DIR, exe);
  if (fs.existsSync(local)) return local;
  const onPath = which('yt-dlp');
  if (onPath) return onPath;
  const asset = process.platform === 'win32' ? 'yt-dlp.exe' : process.platform === 'darwin' ? 'yt-dlp_macos' : 'yt-dlp_linux';
  if (!curl(`https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`, local)) return '';
  fs.chmodSync(local, 0o755);
  return local;
}

export function rclone(): string {
  const exe = process.platform === 'win32' ? 'rclone.exe' : 'rclone';
  const local = path.join(TOOLS_DIR, exe);
  if (fs.existsSync(local)) return local;
  const onPath = which('rclone');
  if (onPath) return onPath;
  const os = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux';
  const zip = path.join(TOOLS_DIR, 'rclone.zip');
  if (!curl(`https://downloads.rclone.org/rclone-current-${os}-amd64.zip`, zip)) return '';
  const out = path.join(TOOLS_DIR, 'rclone-extract');
  fs.rmSync(out, { recursive: true, force: true });
  execFileSync(sevenZip(), ['x', zip, `-o${out}`, '-y'], { stdio: 'ignore' });
  const dir = fs.readdirSync(out).find((d) => d.startsWith('rclone-'));
  if (!dir) return '';
  fs.copyFileSync(path.join(out, dir, exe), local);
  fs.chmodSync(local, 0o755);
  fs.rmSync(out, { recursive: true, force: true });
  fs.rmSync(zip, { force: true });
  return local;
}

export function aria2c(): string {
  const exe = process.platform === 'win32' ? 'aria2c.exe' : 'aria2c';
  const local = path.join(TOOLS_DIR, exe);
  if (fs.existsSync(local)) return local;
  const onPath = which('aria2c');
  if (onPath) return onPath;
  if (process.platform === 'win32') {
    const zip = path.join(TOOLS_DIR, 'aria2.zip');
    if (!curl('https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0-win-64bit-build1.zip', zip)) return '';
    const out = path.join(TOOLS_DIR, 'aria2-extract');
    execFileSync(sevenZip(), ['e', zip, `-o${out}`, '-y', 'aria2c.exe', '-r'], { stdio: 'ignore' });
    fs.copyFileSync(path.join(out, exe), local);
    fs.rmSync(out, { recursive: true, force: true });
    fs.rmSync(zip, { force: true });
    return local;
  }
  return '';
}

export function python(): string {
  return which('python3') || which('python');
}
