// Shared data model. Imported by main, preload and renderer; must stay free of Node/Electron imports.

export type TaskKind = 'file' | 'media' | 'group';
export type EngineId = 'http' | 'ytdlp' | 'aria2' | 'none';
export type TaskStatus = 'held' | 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'canceled';
export type StageId = 'probe' | 'download' | 'join' | 'verify' | 'extract' | 'transcode' | 'script' | 'store' | 'log';
export type StageStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed';
export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error';

export interface HeaderPair {
  name: string;
  value: string;
  enabled?: boolean;
}

export interface RequestBody {
  mode: 'none' | 'raw' | 'json' | 'form';
  text: string;
  contentType: string;
}

export interface RequestOptions {
  method: string;
  headers: HeaderPair[];
  /** Cookie header value, e.g. "a=1; b=2". */
  cookies: string;
  body: RequestBody;
  /** Empty = default user agent from settings. */
  userAgent: string;
  referer: string;
  /** Empty = global proxy from settings, "direct" = no proxy, otherwise a proxy URL. */
  proxy: string;
  /** Browser profile whose cookies are attached at request time. Empty = none. */
  profileId: string;
  /** node = undici; chromium = Electron session network stack of the selected profile. */
  transport: 'node' | 'chromium';
  insecureTls: boolean;
  /** Keep Authorization/Cookie headers when a redirect changes host. */
  forwardAuthOnRedirect: boolean;
}

export type HashAlgo = 'md5' | 'sha1' | 'sha256' | 'sha512';

export interface FileOptions {
  /** Empty = from Content-Disposition / URL. */
  fileName: string;
  /** 0 = use settings.network.splits. */
  splits: number;
  /** Bytes per second, 0 = unlimited. */
  speedLimit: number;
  checksum: { algo: HashAlgo | 'auto'; value: string };
  extract: { enabled: boolean; password: string; deleteArchive: boolean; toSubfolder: boolean };
}

export type VideoCodecChoice =
  | 'copy'
  | 'libx264'
  | 'libx265'
  | 'libsvtav1'
  | 'libvpx-vp9'
  | 'h264_nvenc'
  | 'hevc_nvenc'
  | 'av1_nvenc'
  | 'h264_qsv'
  | 'hevc_qsv'
  | 'h264_amf'
  | 'hevc_amf';
export type AudioCodecChoice = 'copy' | 'aac' | 'libopus' | 'libmp3lame' | 'flac' | 'ac3';

export interface MediaOptions {
  quality: 'best' | '2160' | '1440' | '1080' | '720' | '480' | '360' | 'audio' | 'custom';
  /** yt-dlp -f expression; used when quality = custom. */
  formatString: string;
  /** Preferred source codecs (format sort), empty = no preference. */
  preferVideoCodec: '' | 'h264' | 'h265' | 'av1' | 'vp9';
  preferAudioCodec: '' | 'aac' | 'opus' | 'mp3' | 'flac';
  /** Output container. auto = whatever yt-dlp picks. */
  container: 'auto' | 'mp4' | 'mkv' | 'webm' | 'mov' | 'mp3' | 'm4a' | 'opus' | 'flac' | 'wav';
  reencode: {
    enabled: boolean;
    videoCodec: VideoCodecChoice;
    crf: number;
    videoBitrate: string;
    preset: string;
    audioCodec: AudioCodecChoice;
    audioBitrate: string;
    extraArgs: string;
  };
  subtitles: {
    enabled: boolean;
    langs: string;
    auto: boolean;
    embed: boolean;
    convert: '' | 'srt' | 'vtt' | 'ass';
  };
  /** single = only the given video; all = expand the playlist; items = yt-dlp -I spec. */
  playlistMode: 'single' | 'all' | 'items';
  playlistItems: string;
  downloader: 'native' | 'ffmpeg' | 'aria2c';
  concurrentFragments: number;
  liveFromStart: boolean;
  embedMetadata: boolean;
  embedThumbnail: boolean;
  cookiesFromBrowser: string;
  outputTemplate: string;
  extraArgs: string;
}

export interface PostOptions {
  /** '' = none, 'default' = plugin default, otherwise a script id. */
  scriptId: string;
  destination: 'local' | 'remote' | 'both';
  remote: string;
  remotePath: string;
  log: boolean;
}

export interface JoinOptions {
  mode: 'concat' | 'extract' | 'none';
  outputName: string;
  keepParts: boolean;
}

export interface GroupInfo {
  /** multipart = parts of one file; playlist = media entries; folder = the files of a folder listing. */
  type: 'multipart' | 'playlist' | 'folder';
  childIds: string[];
  join: JoinOptions;
  /**
   * Folder listings only. The files of the folder are kept in a list file and enter the
   * download list a few hundred at a time, so that a folder with a million files costs no
   * more memory than a small one. childIds are the files that are in the list right now.
   */
  source?: FolderSource;
}

export interface FolderSource {
  /** Files in the folder. */
  total: number;
  /** Sum of the sizes the server showed; exact only when `sized`. */
  totalBytes: number;
  sized: boolean;
  /** Next file to take from the list: its number and its position in the list file. */
  index: number;
  offset: number;
  /** Files that are finished and were taken out of the download list again. */
  done: number;
  doneBytes: number;
  /** The folder is being worked through: files that enter the list are queued, not held. */
  active: boolean;
  engine: EngineId | 'auto';
}

export interface ProbeInfo {
  at: number;
  ok: boolean;
  error: string;
  finalUrl: string;
  status: number;
  size: number; // -1 unknown
  resumable: boolean;
  fileName: string;
  contentType: string;
  etag: string;
  lastModified: string;
  /** Media only. */
  title?: string;
  duration?: number;
  isLive?: boolean;
  isPlaylist?: boolean;
  entryCount?: number;
}

export interface StageState {
  id: StageId;
  status: StageStatus;
  fraction: number;
  message: string;
  startedAt: number;
  finishedAt: number;
}

export interface TaskProgress {
  downloaded: number;
  total: number; // -1 unknown
  speed: number;
  eta: number; // seconds, -1 unknown
  connections: number;
  /** 0..1 for the current stage, -1 = indeterminate. */
  fraction: number;
  message: string;
}

export interface OutputFile {
  /** Absolute path where the file currently is. */
  path: string;
  /** Final file name. */
  name: string;
  /** Sub folder below the destination (may be nested, forward slashes). */
  dir: string;
  size: number;
  hashes: Partial<Record<HashAlgo, string>>;
  /** Free-form data from the script plugin (encryption keys etc.). */
  meta: Record<string, unknown>;
  /** Final local path once stored, '' if not kept locally. */
  savedTo: string;
  /** remote:path once uploaded. */
  remote: string;
  originalName: string;
}

export interface Task {
  id: string;
  kind: TaskKind;
  engine: EngineId;
  url: string;
  name: string;
  status: TaskStatus;
  stage: StageId | '';
  stages: StageState[];
  error: string;
  addedAt: number;
  startedAt: number;
  finishedAt: number;
  /** Milliseconds spent actively running. */
  activeMs: number;
  order: number;
  request: RequestOptions;
  file: FileOptions;
  media: MediaOptions | null;
  post: PostOptions;
  /** Destination folder; empty = settings.general.downloadDir. */
  saveDir: string;
  /** Sub folder below saveDir. */
  subDir: string;
  parentId: string;
  partIndex: number;
  group: GroupInfo | null;
  probe: ProbeInfo | null;
  probing: boolean;
  progress: TaskProgress;
  outputs: OutputFile[];
  presetId: string;
  attempts: number;
  /** Free-form metadata set by scripts in beforeDownload. */
  meta: Record<string, unknown>;
}

export interface NewTaskSpec {
  kind: 'file' | 'media';
  url: string;
  name?: string;
  engine?: EngineId | 'auto';
  request?: Partial<RequestOptions>;
  file?: Partial<FileOptions>;
  media?: Partial<MediaOptions>;
  post?: Partial<PostOptions>;
  saveDir?: string;
  subDir?: string;
  /** 'auto' = first matching site preset, '' = none, otherwise preset id. */
  preset?: string;
}

export interface MultipartSpec {
  name: string;
  urls: string[];
  join: JoinOptions;
  base: Omit<NewTaskSpec, 'url' | 'name'>;
}

export interface PlaylistSpec {
  name: string;
  entries: { url: string; title: string }[];
  base: Omit<NewTaskSpec, 'url' | 'name'>;
}

/** The files of a folder listing, added as one group that keeps the folder structure. */
export interface FolderSpec {
  name: string;
  /** Address of the folder that was scanned. */
  url: string;
  /** dir = folder below the scanned one ('' for the top), forward slashes. Either this … */
  files?: { url: string; dir: string; name: string; size?: number }[];
  /** … or a list file with one file per line (see encodeListLine), which the manager takes over. */
  list?: { path: string; count: number; bytes: number; sized: boolean };
  /** base.subDir is the folder the listing is saved into; the files keep their folders below it. */
  base: Omit<NewTaskSpec, 'url' | 'name'>;
}

export interface AddOptions {
  /** true = start immediately, false = hold (probe only). */
  start: boolean;
}

/**
 * Changes to downloads that are already in the list. Only the fields that are present are replaced,
 * so one edit can be applied to several downloads without overwriting what was not touched.
 */
export interface TaskEdit {
  /** New link. Only used when a single download (not a group) is edited. */
  url?: string;
  /** Display name of a group; for a joined multi-part set also the name of the joined file. */
  name?: string;
  engine?: EngineId | 'auto';
  request?: Partial<RequestOptions>;
  file?: Partial<FileOptions>;
  media?: Partial<MediaOptions>;
  post?: Partial<PostOptions>;
  saveDir?: string;
  subDir?: string;
}

export interface EditOptions {
  /** Discard what was downloaded so far and run every step again. */
  restart?: boolean;
  /** Start (or retry) the downloads once the changes are saved. */
  start?: boolean;
}

export interface SegmentInfo {
  index: number;
  start: number;
  end: number;
  pos: number;
  state: 'pending' | 'active' | 'done' | 'retrying' | 'failed';
  speed: number;
  retries: number;
}

export interface HttpTraceEntry {
  at: number;
  kind: 'request' | 'response' | 'redirect' | 'error' | 'info';
  segment: number; // -1 = probe / not segment specific
  method: string;
  url: string;
  status: number;
  headers: Record<string, string>;
  note: string;
  ms: number;
}

export interface LogLine {
  at: number;
  level: LogLevel;
  scope: string;
  message: string;
}

export interface TaskDetails {
  id: string;
  segments: SegmentInfo[];
  trace: HttpTraceEntry[];
  log: LogLine[];
  speedHistory: number[];
  commandLines: string[];
}

export interface GlobalStats {
  downloaded: number;
  total: number;
  speed: number;
  eta: number;
  running: number;
  queued: number;
  held: number;
  paused: number;
  completed: number;
  failed: number;
  count: number;
  fraction: number;
  gateOpen: boolean;
  speedLimit: number;
}

// ---------------------------------------------------------------- settings

export interface ScriptDef {
  id: string;
  name: string;
  mode: 'js' | 'command';
  /** js: path of the module; command: command line. */
  target: string;
  timeoutSec: number;
  /** Arbitrary key/value parameters passed to the script as ctx.params. */
  params: Record<string, string>;
  useShell: boolean;
}

export interface ScheduleRule {
  id: string;
  enabled: boolean;
  days: number[]; // 0 = Sunday
  start: string; // HH:MM
  end: string; // HH:MM
  action: 'run' | 'limit';
  limit: number; // bytes/s for action = limit
}

export type PostAction = 'none' | 'command' | 'quit' | 'sleep' | 'hibernate' | 'shutdown';
export type BinaryName = 'yt-dlp' | 'ffmpeg' | 'ffprobe' | 'aria2c' | 'rclone' | 'deno' | '7z';

export interface Settings {
  general: {
    downloadDir: string;
    /** Empty = "<downloadDir>/.aio-incomplete". */
    tempDir: string;
    startMode: 'now' | 'later';
    conflict: 'rename' | 'overwrite' | 'skip';
    theme: 'system' | 'light' | 'dark';
    resumeOnStartup: boolean;
    confirmRemove: boolean;
  };
  network: {
    maxConcurrent: number;
    splits: number;
    minSplitSize: number;
    speedLimit: number;
    speedLimitEnabled: boolean;
    retries: number;
    retryDelayMs: number;
    connectTimeoutSec: number;
    readTimeoutSec: number;
    proxy: string;
    userAgent: string;
    insecureTls: boolean;
    fileAllocation: 'sparse' | 'none';
    defaultEngine: 'http' | 'aria2';
    maxRedirects: number;
  };
  media: {
    defaults: MediaOptions;
    extraArgs: string;
  };
  aria2: {
    extraArgs: string;
    seedTime: number;
  };
  verify: {
    alwaysHash: '' | HashAlgo;
  };
  /** How much one scan of a folder listing reads; 0 = no limit. */
  listing: {
    maxFolders: number;
    maxFiles: number;
  };
  binaries: {
    paths: Partial<Record<BinaryName, string>>;
  };
  plugins: {
    script: {
      enabled: boolean;
      scripts: ScriptDef[];
      defaultScriptId: string;
    };
    rclone: {
      enabled: boolean;
      defaultDestination: 'local' | 'remote' | 'both';
      defaultRemote: string;
      defaultPath: string;
      extraFlags: string;
      bwlimit: string;
    };
    sheet: {
      enabled: boolean;
      xlsx: boolean;
      csv: boolean;
      /** Empty = "<userData>/history". */
      dir: string;
      includeFailed: boolean;
      includeKeys: boolean;
    };
  };
  scheduler: {
    enabled: boolean;
    rules: ScheduleRule[];
    onComplete: PostAction;
    command: string;
    countdownSec: number;
  };
  notifications: {
    onComplete: boolean;
    onFailed: boolean;
    onQueueDone: boolean;
  };
  debug: {
    logLevel: LogLevel;
    httpTrace: boolean;
    redactSecrets: boolean;
    keepLogsDays: number;
  };
  ui: {
    detailsOpen: boolean;
    detailsHeight: number;
  };
}

export type DeepPartial<T> = T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

// ---------------------------------------------------------------- features

export interface BrowserProfile {
  id: string;
  name: string;
  userAgent: string;
  startUrl: string;
  createdAt: number;
  lastUsedAt: number;
}

export interface SitePreset {
  id: string;
  name: string;
  enabled: boolean;
  matchType: 'glob' | 'regex';
  pattern: string;
  kind: 'any' | 'file' | 'media';
  apply: {
    engine?: EngineId | 'auto';
    request?: Partial<RequestOptions>;
    file?: Partial<FileOptions>;
    media?: Partial<MediaOptions>;
    post?: Partial<PostOptions>;
    saveDir?: string;
    subDir?: string;
  };
}

export interface BinaryStatus {
  name: BinaryName;
  title: string;
  description: string;
  required: boolean;
  found: boolean;
  path: string;
  version: string;
  source: 'custom' | 'managed' | 'bundled' | 'path' | 'none';
  installable: boolean;
  installing: boolean;
  progress: number; // 0..1, -1 indeterminate
  message: string;
}

export interface RcloneRemote {
  name: string;
  type: string;
}

export interface RcloneRemoteSpec {
  name: string;
  type: string;
  /** key=value options written to the rclone config. */
  options: Record<string, string>;
  /** Run the OAuth browser flow (drive, onedrive, dropbox...). */
  oauth: boolean;
}

export interface MediaFormat {
  id: string;
  ext: string;
  resolution: string;
  height: number;
  fps: number;
  vcodec: string;
  acodec: string;
  tbr: number;
  size: number;
  note: string;
  protocol: string;
}

export interface MediaProbe {
  ok: boolean;
  error: string;
  title: string;
  duration: number;
  isLive: boolean;
  isPlaylist: boolean;
  entries: { url: string; title: string; duration: number; index: number }[];
  formats: MediaFormat[];
  subtitles: string[];
  autoSubtitles: string[];
  extractor: string;
  commandLine: string;
  raw?: unknown;
}

export interface CurlParseResult {
  ok: boolean;
  error: string;
  url: string;
  request: Partial<RequestOptions>;
  fileName: string;
}

export interface ScriptTestResult {
  ok: boolean;
  error: string;
  exitCode: number;
  durationMs: number;
  log: LogLine[];
  result: unknown;
  commandLine: string;
}

export interface UpdateStatus {
  state: 'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error';
  currentVersion: string;
  latestVersion: string;
  notes: string;
  url: string;
  progress: number;
  error: string;
  canInstall: boolean;
  /**
   * How this copy updates itself: the Windows installer, by replacing the AppImage file, or
   * by installing the .deb package (asks for an administrator password). '' = it cannot.
   */
  installKind: SelfUpdateKind;
}

export type SelfUpdateKind = '' | 'installer' | 'appimage' | 'deb';

export interface AppInfo {
  name: string;
  version: string;
  electron: string;
  chrome: string;
  node: string;
  platform: string;
  arch: string;
  portable: boolean;
  packaged: boolean;
  userData: string;
  logsDir: string;
  repoUrl: string;
}

export interface SheetStatus {
  enabled: boolean;
  dir: string;
  csvPath: string;
  xlsxPath: string;
  rows: number;
  pending: boolean;
  lastError: string;
}
