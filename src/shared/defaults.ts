import type {
  FileOptions,
  MediaOptions,
  PostOptions,
  RequestOptions,
  Settings,
  TaskProgress,
  StageId,
  StageState,
} from './types';

export const APP_NAME = 'AIO Downloader';
export const REPO_OWNER = 'hassansabirmd';
export const REPO_NAME = 'AIO_downloader';
export const REPO_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}`;

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

export const STAGE_ORDER: StageId[] = [
  'probe',
  'download',
  'join',
  'verify',
  'extract',
  'transcode',
  'script',
  'store',
  'log',
];

export const STAGE_LABELS: Record<StageId, string> = {
  probe: 'Probe',
  download: 'Download',
  join: 'Join parts',
  verify: 'Verify',
  extract: 'Extract',
  transcode: 'Transcode',
  script: 'Script',
  store: 'Save / upload',
  log: 'Log',
};

export function defaultRequest(): RequestOptions {
  return {
    method: 'GET',
    headers: [],
    cookies: '',
    body: { mode: 'none', text: '', contentType: '' },
    userAgent: '',
    referer: '',
    proxy: '',
    profileId: '',
    transport: 'node',
    insecureTls: false,
    forwardAuthOnRedirect: false,
  };
}

export function defaultFileOptions(): FileOptions {
  return {
    fileName: '',
    splits: 0,
    speedLimit: 0,
    checksum: { algo: 'auto', value: '' },
    extract: { enabled: false, password: '', deleteArchive: false, toSubfolder: true },
  };
}

export function defaultMediaOptions(): MediaOptions {
  return {
    quality: 'best',
    formatString: '',
    preferVideoCodec: '',
    preferAudioCodec: '',
    container: 'auto',
    reencode: {
      enabled: false,
      videoCodec: 'libx264',
      crf: 23,
      videoBitrate: '',
      preset: 'medium',
      audioCodec: 'aac',
      audioBitrate: '192k',
      extraArgs: '',
    },
    subtitles: { enabled: false, langs: 'en.*', auto: false, embed: false, convert: '' },
    playlistMode: 'single',
    playlistItems: '',
    downloader: 'native',
    concurrentFragments: 4,
    liveFromStart: false,
    embedMetadata: false,
    embedThumbnail: false,
    cookiesFromBrowser: '',
    outputTemplate: '%(title).180B [%(id)s].%(ext)s',
    extraArgs: '',
  };
}

export function defaultPost(): PostOptions {
  return { scriptId: 'default', destination: 'local', remote: '', remotePath: '', log: true };
}

export function emptyProgress(): TaskProgress {
  return { downloaded: 0, total: -1, speed: 0, eta: -1, connections: 0, fraction: 0, message: '' };
}

export function newStage(id: StageId): StageState {
  return { id, status: 'pending', fraction: 0, message: '', startedAt: 0, finishedAt: 0 };
}

export function defaultSettings(downloadDir = ''): Settings {
  return {
    general: {
      downloadDir,
      tempDir: '',
      startMode: 'now',
      conflict: 'rename',
      theme: 'system',
      resumeOnStartup: false,
      confirmRemove: true,
    },
    network: {
      maxConcurrent: 3,
      splits: 8,
      minSplitSize: 1024 * 1024,
      speedLimit: 0,
      speedLimitEnabled: false,
      retries: 8,
      retryDelayMs: 1500,
      connectTimeoutSec: 30,
      readTimeoutSec: 60,
      proxy: '',
      userAgent: DEFAULT_USER_AGENT,
      insecureTls: false,
      fileAllocation: 'sparse',
      defaultEngine: 'http',
      maxRedirects: 10,
    },
    media: { defaults: defaultMediaOptions(), extraArgs: '' },
    aria2: { extraArgs: '', seedTime: 0 },
    verify: { alwaysHash: '' },
    listing: { maxFolders: 0, maxFiles: 0 },
    binaries: { paths: {} },
    plugins: {
      script: { enabled: false, scripts: [], defaultScriptId: '' },
      rclone: {
        enabled: false,
        defaultDestination: 'local',
        defaultRemote: '',
        defaultPath: '',
        extraFlags: '',
        bwlimit: '',
      },
      sheet: { enabled: false, xlsx: true, csv: true, dir: '', includeFailed: true, includeKeys: true },
    },
    scheduler: { enabled: false, rules: [], onComplete: 'none', command: '', countdownSec: 60 },
    notifications: { onComplete: true, onFailed: true, onQueueDone: true },
    debug: { logLevel: 'info', httpTrace: true, redactSecrets: true, keepLogsDays: 14 },
    ui: { detailsOpen: true, detailsHeight: 280 },
  };
}
