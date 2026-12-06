import type {
  AddOptions,
  AppInfo,
  BinaryName,
  BinaryStatus,
  BrowserProfile,
  CurlParseResult,
  DeepPartial,
  EditOptions,
  FolderSpec,
  GlobalStats,
  LogLine,
  MediaProbe,
  MultipartSpec,
  NewTaskSpec,
  PlaylistSpec,
  ProbeInfo,
  RcloneRemote,
  RcloneRemoteSpec,
  RequestOptions,
  ScriptDef,
  ScriptTestResult,
  Settings,
  SheetStatus,
  SitePreset,
  Task,
  TaskDetails,
  TaskEdit,
  UpdateStatus,
} from './types';

import type { ListingScan, ListingScanOptions } from './listing';

export const IPC_CALL = 'aio:call';
export const IPC_EVENT = 'aio:event';

/** Every method is invoked from the renderer and handled in the main process. */
export interface Api {
  // tasks
  listTasks(): Task[];
  addTasks(specs: NewTaskSpec[], opts: AddOptions): Task[];
  addMultipart(spec: MultipartSpec, opts: AddOptions): Task;
  addPlaylist(spec: PlaylistSpec, opts: AddOptions): Task;
  addFolder(spec: FolderSpec, opts: AddOptions): Task;
  startTasks(ids: string[]): void;
  pauseTasks(ids: string[]): void;
  cancelTasks(ids: string[]): void;
  retryTasks(ids: string[]): void;
  /** Changes the options of downloads in the list; returns the downloads that were changed. */
  editTasks(ids: string[], edit: TaskEdit, opts: EditOptions): Task[];
  removeTasks(ids: string[], deleteFiles: boolean): void;
  moveTasks(ids: string[], direction: 'up' | 'down' | 'top' | 'bottom'): void;
  startAll(): void;
  pauseAll(): void;
  clearCompleted(): void;
  getTaskDetails(id: string): TaskDetails | null;
  getStats(): GlobalStats;
  copyAsCurl(id: string): string;
  exportTaskList(): string;
  openTaskFile(id: string): string;
  showTaskInFolder(id: string): void;

  // probing & import
  probeFile(url: string, request: Partial<RequestOptions>): ProbeInfo;
  probeMedia(url: string, request: Partial<RequestOptions>, flat: boolean): MediaProbe;
  previewMediaCommand(spec: NewTaskSpec): string;
  discoverParts(urls: string[], request: Partial<RequestOptions>): { url: string; ok: boolean; size: number; status: number }[];
  /** Reads a folder page of a web server (and its sub-folders) and lists the files in it. */
  scanListing(url: string, request: Partial<RequestOptions>, options: ListingScanOptions): ListingScan;
  stopListingScan(): void;
  parseCurl(text: string): CurlParseResult;
  pickLinksFile(): { path: string; text: string } | null;
  pickCookiesFile(): { path: string; cookies: string; count: number } | null;

  // settings
  getSettings(): Settings;
  setSettings(patch: DeepPartial<Settings>): Settings;
  resetSettings(): Settings;
  pickDirectory(current?: string): string;
  pickFile(filters?: { name: string; extensions: string[] }[]): string;

  // browser profiles
  listProfiles(): BrowserProfile[];
  saveProfile(profile: Partial<BrowserProfile> & { name: string }): BrowserProfile;
  deleteProfile(id: string): void;
  clearProfile(id: string): void;
  openProfileBrowser(id: string, url: string): void;
  profileCookieCount(id: string): number;
  browserCommand(windowId: number, command: 'back' | 'forward' | 'reload' | 'stop' | 'navigate' | 'done', url?: string): void;

  // presets
  listPresets(): SitePreset[];
  savePreset(preset: SitePreset): SitePreset[];
  deletePreset(id: string): SitePreset[];
  importPresets(): SitePreset[];
  exportPresets(): string;

  // binaries
  binaryStatus(): BinaryStatus[];
  installBinary(name: BinaryName): void;
  installMissingBinaries(): void;

  // plugins
  rcloneListRemotes(): RcloneRemote[];
  rcloneCreateRemote(spec: RcloneRemoteSpec): { ok: boolean; error: string };
  rcloneDeleteRemote(name: string): void;
  rcloneTestRemote(name: string): { ok: boolean; output: string };
  rcloneOpenConfig(): void;
  testScript(def: ScriptDef, hook: 'beforeDownload' | 'transform', samplePath: string): ScriptTestResult;
  createExampleScript(kind: 'js' | 'python' | 'powershell'): string;
  sheetStatus(): SheetStatus;
  sheetRebuild(): SheetStatus;

  // app
  appInfo(): AppInfo;
  getDoc(name: string): string;
  listDocs(): { name: string; title: string }[];
  recentLog(limit: number): LogLine[];
  openPath(path: string): void;
  openExternal(url: string): void;
  openLogsFolder(): void;
  exportDebugBundle(): string;
  checkForUpdates(): UpdateStatus;
  downloadUpdate(): void;
  installUpdate(): void;
  cancelPostAction(): void;
  toggleDevTools(): void;
  readClipboard(): string;
  writeClipboard(text: string): void;
}

export type ApiMethod = keyof Api;

/** Promise-returning view of the API as seen from the renderer. */
export type RendererApi = {
  [K in keyof Api]: (...args: Parameters<Api[K]>) => Promise<Awaited<ReturnType<Api[K]>>>;
};

/** Main-process handler view: handlers may be sync or async. */
export type ApiHandlers = {
  [K in keyof Api]: (...args: Parameters<Api[K]>) => ReturnType<Api[K]> | Promise<ReturnType<Api[K]>>;
};

export interface BrowserState {
  windowId: number;
  profileId: string;
  profileName: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

export type MenuAction =
  | 'add-links'
  | 'add-media'
  | 'add-multipart'
  | 'add-folder'
  | 'import-links'
  | 'import-curl'
  | 'export-list'
  | 'start-all'
  | 'pause-all'
  | 'start-selected'
  | 'pause-selected'
  | 'remove-selected'
  | 'edit-selected'
  | 'retry-failed'
  | 'clear-completed'
  | 'select-all'
  | 'toggle-details'
  | 'page:downloads'
  | 'page:settings'
  | 'page:profiles'
  | 'page:presets'
  | 'page:plugins'
  | 'page:binaries'
  | 'page:scheduler'
  | 'page:scripts'
  | 'page:debug'
  | 'page:help'
  | 'page:help-scripting'
  | 'page:shortcuts'
  | 'about'
  | 'check-updates';

export interface AppEvents {
  'tasks:updated': Task[];
  'tasks:removed': string[];
  stats: GlobalStats;
  'settings:changed': Settings;
  'binaries:changed': BinaryStatus[];
  'profiles:changed': BrowserProfile[];
  'presets:changed': SitePreset[];
  'menu:action': MenuAction;
  'update:status': UpdateStatus;
  'post-action:countdown': { action: string; secondsLeft: number } | null;
  'browser:state': BrowserState;
  toast: { intent: 'info' | 'success' | 'warning' | 'error'; title: string; body: string };
  log: LogLine;
}

export type AppEventName = keyof AppEvents;
