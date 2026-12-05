import type {
  BinaryName,
  EngineId,
  HttpTraceEntry,
  MediaProbe,
  OutputFile,
  ProbeInfo,
  RequestOptions,
  SegmentInfo,
  Task,
  TaskProgress,
} from '@shared/types';
import type { Transport } from '../engines/http/transport';
import type { RateLimiter } from './limiter';
import type { Logger, ScopedLogger } from './logger';
import type { SettingsStore } from './settings';

/** Access to cookies of browser profiles. Implemented with Electron sessions in the app, a stub in tests. */
export interface CookieProvider {
  /** Cookie header value for a URL ("a=1; b=2") or ''. */
  header(profileId: string, url: string): Promise<string>;
  /** Writes all cookies of the profile as a Netscape cookies.txt file. Returns the number written. */
  exportNetscape(profileId: string, file: string): Promise<number>;
  userAgent(profileId: string): string;
}

export interface BinaryResolver {
  /** Absolute path of a usable binary or '' when it is not available. */
  resolve(name: BinaryName): string;
}

/** Shared services handed to engines, stages and plugins. */
export interface CoreServices {
  dataDir: string;
  settings: SettingsStore;
  logger: Logger;
  binaries: BinaryResolver;
  cookies: CookieProvider;
  globalLimiter: RateLimiter;
  /** Creates a transport backed by the browser session of a profile (Electron only). */
  chromiumTransport?: (profileId: string) => Transport | null;
}

/** Per-run handle given to an engine or stage. */
export interface RunContext {
  task: Task;
  workDir: string;
  signal: AbortSignal;
  log: ScopedLogger;
  trace(entry: HttpTraceEntry): void;
  progress(p: Partial<TaskProgress>): void;
  segments(list: SegmentInfo[]): void;
  /** Records the command line of a spawned process for the details panel. */
  command(line: string): void;
  setName(name: string): void;
  setProbe(probe: ProbeInfo): void;
}

export interface EngineFile {
  path: string;
  name: string;
}

export interface EngineResult {
  files: EngineFile[];
}

export interface Engine {
  readonly id: EngineId;
  probe(task: Task, run: RunContext): Promise<ProbeInfo>;
  download(task: Task, run: RunContext): Promise<EngineResult>;
}

export interface MediaEngine extends Engine {
  probeMedia(url: string, request: RequestOptions, flat: boolean, signal?: AbortSignal): Promise<MediaProbe>;
  previewCommand(task: Task): string;
}

/** Hooks the pipeline calls into; implemented by the plugin host. */
export interface PipelinePlugins {
  /** Script hook that may rename the task or set folders before the download starts. */
  beforeDownload(task: Task, run: RunContext): Promise<void>;
  /** True when a transform script applies to this task. */
  hasTransform(task: Task): boolean;
  /** Runs the transform script; returns the new output list. */
  transform(task: Task, run: RunContext): Promise<OutputFile[]>;
  /** Uploads one file and returns "remote:path". */
  upload(task: Task, file: OutputFile, run: RunContext, onFraction: (f: number, message: string) => void): Promise<string>;
  /** True when the spreadsheet log applies to this task. */
  shouldRecord(task: Task): boolean;
  record(task: Task, outcome: 'completed' | 'failed'): Promise<void>;
}

export const noPlugins: PipelinePlugins = {
  async beforeDownload() {},
  hasTransform: () => false,
  async transform(task) {
    return task.outputs;
  },
  async upload() {
    throw new Error('Cloud upload is not available');
  },
  shouldRecord: () => false,
  async record() {},
};

export const noCookies: CookieProvider = {
  async header() {
    return '';
  },
  async exportNetscape() {
    return 0;
  },
  userAgent() {
    return '';
  },
};
