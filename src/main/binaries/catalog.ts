import type { BinaryName } from '@shared/types';

export interface BinaryInfo {
  name: BinaryName;
  title: string;
  description: string;
  required: boolean;
  /** Arguments that make the tool print its version. */
  versionArgs: string[];
}

export const BINARY_NAMES: BinaryName[] = ['yt-dlp', 'ffmpeg', 'ffprobe', 'aria2c', 'rclone', 'deno', '7z'];

export const CATALOG: Record<BinaryName, BinaryInfo> = {
  'yt-dlp': {
    name: 'yt-dlp',
    title: 'yt-dlp',
    description: 'Downloads video and audio from YouTube and thousands of other sites.',
    required: true,
    versionArgs: ['--version'],
  },
  ffmpeg: {
    name: 'ffmpeg',
    title: 'FFmpeg',
    description: 'Merges, converts and re-encodes media.',
    required: true,
    versionArgs: ['-version'],
  },
  ffprobe: {
    name: 'ffprobe',
    title: 'FFprobe',
    description: 'Reads media information. Installed together with FFmpeg.',
    required: false,
    versionArgs: ['-version'],
  },
  aria2c: {
    name: 'aria2c',
    title: 'aria2',
    description: 'Alternative download engine with BitTorrent, Metalink and FTP support.',
    required: false,
    versionArgs: ['--version'],
  },
  rclone: {
    name: 'rclone',
    title: 'rclone',
    description: 'Uploads finished downloads to cloud storage.',
    required: false,
    versionArgs: ['version'],
  },
  deno: {
    name: 'deno',
    title: 'Deno',
    description: 'JavaScript runtime that yt-dlp needs for YouTube.',
    required: false,
    versionArgs: ['--version'],
  },
  '7z': {
    name: '7z',
    title: '7-Zip',
    description: 'Extracts archives. Bundled with the app; a full 7-Zip install adds RAR support.',
    required: false,
    versionArgs: [],
  },
};

export type ArchiveKind = 'raw' | 'zip' | 'tar.xz';

export interface DownloadPlan {
  /** Binary the download is tracked under; ffmpeg and ffprobe share one package. */
  packageId: BinaryName;
  url: string;
  /** File name of the downloaded asset. */
  asset: string;
  archive: ArchiveKind;
  /** Checksum list published next to the asset, '' when there is none. */
  checksumUrl: string;
  /** Pinned SHA-256 for assets of a fixed version, '' otherwise. */
  sha256: string;
  /** Binaries taken out of the download. */
  provides: BinaryName[];
}

type Platform = NodeJS.Platform;

/** File name of a binary in the managed directory. */
export function exeName(name: BinaryName, platform: Platform = process.platform): string {
  return platform === 'win32' ? `${name}.exe` : name;
}

/** Names to look for on PATH, in order of preference. */
export function pathNames(name: BinaryName, platform: Platform = process.platform): string[] {
  const names = name === '7z' ? ['7z', '7zz', '7za'] : [name];
  return platform === 'win32' ? names.map((n) => `${n}.exe`) : names;
}

const YTDLP_RELEASE = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download';
const FFMPEG_RELEASE = 'https://github.com/yt-dlp/FFmpeg-Builds/releases/latest/download';
const DENO_RELEASE = 'https://github.com/denoland/deno/releases/latest/download';
const ARIA2_WIN64 = 'aria2-1.37.0-win-64bit-build1.zip';
const ARIA2_WIN64_SHA256 = '67d015301eef0b612191212d564c5bb0a14b5b9c4796b76454276a4d28d9b288';

/** Where to get a binary for a platform, or null when it has to be installed by the user. */
export function downloadPlan(name: BinaryName, platform: Platform = process.platform, arch: string = process.arch): DownloadPlan | null {
  if (platform !== 'win32' && platform !== 'linux' && platform !== 'darwin') return null;
  if (arch !== 'x64' && arch !== 'arm64') return null;
  const arm = arch === 'arm64';
  const base = { checksumUrl: '', sha256: '' };

  switch (name) {
    case 'yt-dlp': {
      const asset =
        platform === 'win32' ? (arm ? 'yt-dlp_arm64.exe' : 'yt-dlp.exe') : platform === 'darwin' ? 'yt-dlp_macos' : arm ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux';
      return { ...base, packageId: 'yt-dlp', url: `${YTDLP_RELEASE}/${asset}`, asset, archive: 'raw', checksumUrl: `${YTDLP_RELEASE}/SHA2-256SUMS`, provides: ['yt-dlp'] };
    }
    case 'ffmpeg':
    case 'ffprobe': {
      if (platform === 'darwin') return null;
      const asset =
        platform === 'win32' ? `ffmpeg-master-latest-${arm ? 'winarm64' : 'win64'}-gpl.zip` : `ffmpeg-master-latest-${arm ? 'linuxarm64' : 'linux64'}-gpl.tar.xz`;
      return {
        ...base,
        packageId: 'ffmpeg',
        url: `${FFMPEG_RELEASE}/${asset}`,
        asset,
        archive: platform === 'win32' ? 'zip' : 'tar.xz',
        checksumUrl: `${FFMPEG_RELEASE}/checksums.sha256`,
        provides: ['ffmpeg', 'ffprobe'],
      };
    }
    case 'aria2c': {
      // Upstream only publishes Windows builds; the x64 build also runs on Windows on ARM.
      if (platform !== 'win32') return null;
      return {
        ...base,
        packageId: 'aria2c',
        url: `https://github.com/aria2/aria2/releases/download/release-1.37.0/${ARIA2_WIN64}`,
        asset: ARIA2_WIN64,
        archive: 'zip',
        sha256: ARIA2_WIN64_SHA256,
        provides: ['aria2c'],
      };
    }
    case 'rclone': {
      const os = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'osx' : 'linux';
      const asset = `rclone-current-${os}-${arm ? 'arm64' : 'amd64'}.zip`;
      return { ...base, packageId: 'rclone', url: `https://downloads.rclone.org/${asset}`, asset, archive: 'zip', provides: ['rclone'] };
    }
    case 'deno': {
      const cpu = arm ? 'aarch64' : 'x86_64';
      const target = platform === 'win32' ? 'pc-windows-msvc' : platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-gnu';
      const asset = `deno-${cpu}-${target}.zip`;
      return { ...base, packageId: 'deno', url: `${DENO_RELEASE}/${asset}`, asset, archive: 'zip', checksumUrl: `${DENO_RELEASE}/${asset}.sha256sum`, provides: ['deno'] };
    }
    default:
      return null;
  }
}

/** Extracts a short version string from the output of a tool's version command. */
export function parseVersion(name: BinaryName, output: string): string {
  const line =
    (output || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || '';
  if (!line) return '';
  let m: RegExpExecArray | null = null;
  switch (name) {
    case 'yt-dlp':
      m = /^(\d{4}\.\d{1,2}\.\d{1,2}\S*)/.exec(line);
      break;
    case 'ffmpeg':
    case 'ffprobe':
      m = /^ff\w+ version (\S+)/i.exec(line);
      break;
    case 'aria2c':
      m = /^aria2 version (\S+)/i.exec(line);
      break;
    case 'rclone':
      m = /^rclone v?(\S+)/i.exec(line);
      break;
    case 'deno':
      m = /^deno (\S+)/i.exec(line);
      break;
    case '7z':
      // "7-Zip (a) [64] 16.02 : ..." (p7zip), "7-Zip (a) 24.09 (x64) : ..." or "7-Zip 24.09 (x64) : ...".
      m = /^7-Zip(?: \([a-z]+\))?(?: \[\d+\])? (\d+\.\d+\S*)/i.exec(line);
      break;
  }
  return m ? m[1] : line.slice(0, 80);
}

/**
 * Finds the SHA-256 of `asset` in a checksum file. Understands "<hash>  <name>" lists
 * (sha256sum) and the PowerShell Get-FileHash layout deno uses for its Windows builds.
 */
export function parseChecksums(text: string, asset: string): string {
  const baseName = (p: string) => p.trim().split(/[\\/]/).pop() || '';
  let psHash = '';
  let psPath = '';
  for (const raw of (text || '').split(/\r?\n/)) {
    const line = raw.trim();
    const listed = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line);
    if (listed) {
      if (baseName(listed[2]) === asset) return listed[1].toLowerCase();
      continue;
    }
    const hash = /^Hash\s*:\s*([0-9a-f]{64})$/i.exec(line);
    if (hash) psHash = hash[1].toLowerCase();
    const file = /^Path\s*:\s*(.+)$/i.exec(line);
    if (file) psPath = baseName(file[1]);
  }
  return psHash && (!psPath || psPath === asset) ? psHash : '';
}
