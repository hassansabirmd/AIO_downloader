import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  defaultFileOptions,
  defaultPost,
  defaultRequest,
  emptyProgress,
  newStage,
  STAGE_ORDER,
} from '@shared/defaults';
import type {
  AddOptions,
  FolderSpec,
  EditOptions,
  EngineId,
  GlobalStats,
  HashAlgo,
  HttpTraceEntry,
  MultipartSpec,
  NewTaskSpec,
  OutputFile,
  PlaylistSpec,
  SegmentInfo,
  SitePreset,
  StageId,
  StageState,
  Task,
  TaskDetails,
  TaskEdit,
  TaskStatus,
} from '@shared/types';
import { needsAria2 } from '@shared/links';
import { decodeListLine, encodeListLine, type ListingFile } from '@shared/listing';
import { deepMerge, fileNameFromUrl, quoteArgs, redactHeaders, sanitizeFileName, sanitizeRelDir, splitExt, uid } from '@shared/util';
import { describeError, encodeBody } from '../engines/http/client';
import {
  algoForHashLength,
  concatFiles,
  exists,
  fileSize,
  hashFile,
  listFiles,
  moveFile,
  removeDirIfEmpty,
  uniquePath,
} from './files';
import { DebouncedJsonFile } from './jsonstore';
import type { ScopedLogger } from './logger';
import { applyPreset, findPreset } from './presets';
import type { CoreServices, Engine, EngineFile, MediaEngine, PipelinePlugins, RunContext } from './services';

export type ExtractFn = (
  archive: string,
  outDir: string,
  password: string,
  run: RunContext,
  onFraction: (f: number, message?: string) => void,
) => Promise<void>;

export type TranscodeFn = (task: Task, file: OutputFile, run: RunContext, onFraction: (f: number, message?: string) => void) => Promise<string>;

export interface ManagerDeps {
  services: CoreServices;
  engines: Partial<Record<EngineId, Engine>>;
  plugins: PipelinePlugins;
  presets: () => SitePreset[];
  extract?: ExtractFn;
  transcode?: TranscodeFn;
}

interface Runtime {
  controller: AbortController;
  intent: 'pause' | 'cancel' | 'requeue' | null;
  promise: Promise<void>;
  since: number;
}

interface DetailState {
  segments: SegmentInfo[];
  trace: HttpTraceEntry[];
  speedHistory: number[];
  commandLines: string[];
}

/** Files of a large folder that are in the download list at the same time. */
export const FOLDER_WINDOW = 200;
/** Folders up to this size are shown whole and keep their finished files in the list. */
export const FOLDER_KEEP_ALL = 500;
/** So many failed files stop a large folder: something is wrong with all of them. */
export const FOLDER_MAX_STUCK = 1000;

/** Reads up to `max` files from a list file, starting at a byte position. `end` = the list has no more. */
export function readListEntries(file: string, offset: number, max: number): { files: ListingFile[]; next: number; end: boolean } {
  const files: ListingFile[] = [];
  let next = offset;
  if (max <= 0) return { files, next, end: false };
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    let carry = Buffer.alloc(0);
    let pos = offset;
    const chunk = Buffer.allocUnsafe(256 * 1024);
    while (files.length < max && pos < size) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
      if (n <= 0) break;
      pos += n;
      const buf = carry.length ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
      let start = 0;
      while (files.length < max) {
        const nl = buf.indexOf(10, start);
        // The last line may lack its line end.
        const stop = nl === -1 ? (pos >= size ? buf.length : -1) : nl;
        if (stop === -1 || start >= buf.length) break;
        const f = decodeListLine(buf.toString('utf8', start, stop).trim());
        if (f) files.push(f);
        next += stop - start + (nl === -1 ? 0 : 1);
        start = stop + 1;
      }
      carry = Buffer.from(buf.subarray(Math.min(start, buf.length)));
      if (files.length >= max) break;
    }
    return { files, next, end: next >= size };
  } finally {
    fs.closeSync(fd);
  }
}

const ARCHIVE_RE =/\.(zip|7z|rar|tar|tgz|tbz2|txz|gz|bz2|xz|001|z01)$/i;
const TRACE_LIMIT = 400;

export function pickEngine(kind: 'file' | 'media', url: string, requested: EngineId | 'auto' | undefined, fallback: 'http' | 'aria2'): EngineId {
  if (kind === 'media') return 'ytdlp';
  if (needsAria2(url)) return 'aria2';
  if (requested && requested !== 'auto' && requested !== 'none' && requested !== 'ytdlp') return requested;
  return fallback;
}

/**
 * Owns the task list: persistence, queueing, concurrency, the per-task pipeline and
 * aggregate progress. Has no Electron dependency so it can run under plain Node in tests.
 */
export class DownloadManager extends EventEmitter {
  private readonly tasks = new Map<string, Task>();
  private readonly runtimes = new Map<string, Runtime>();
  private readonly details = new Map<string, DetailState>();
  private readonly writers = new Map<string, DebouncedJsonFile<Task>>();
  private readonly dirty = new Set<string>();
  private readonly batch = new Set<string>();
  private readonly probeQueue: string[] = [];
  /** Tasks whose options are being changed right now; they must not be started meanwhile. */
  private readonly editing = new Set<string>();
  /** Folder groups that are being supplied with files right now / must not be (they are being removed). */
  private readonly feeding = new Set<string>();
  private readonly frozen = new Set<string>();
  /** Finished files of large folders that left the list while their batch was still running. */
  private droppedDone = 0;
  private readonly hiddenAt = new Map<string, number>();
  /** Final paths that a download is being saved to right now (lower case), and the queue for choosing one. */
  private readonly claimed = new Set<string>();
  private destTurn: Promise<void> = Promise.resolve();
  private readonly foldersDir: string;
  private probing = 0;
  private gateOpen = true;
  private orderSeq = 1;
  private flushTimer: NodeJS.Timeout | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private readonly tasksDir: string;
  private readonly log: ScopedLogger;
  private disposed = false;

  constructor(private readonly deps: ManagerDeps) {
    super();
    this.tasksDir = path.join(deps.services.dataDir, 'tasks');
    this.foldersDir = path.join(deps.services.dataDir, 'folders');
    this.log = deps.services.logger.scope('manager');
    fs.mkdirSync(this.tasksDir, { recursive: true });
    this.load();
    this.flushTimer = setInterval(() => this.flush(), 250);
    this.tickTimer = setInterval(() => this.tick(), 1000);
    this.flushTimer.unref?.();
    this.tickTimer.unref?.();
    deps.services.settings.on('changed', () => this.pump());
  }

  private get settings() {
    return this.deps.services.settings.get();
  }

  // ------------------------------------------------------------------ persistence

  private load(): void {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.tasksDir).filter((n) => n.endsWith('.json'));
    } catch {
      /* fresh profile */
    }
    const resume = this.settings.general.resumeOnStartup;
    for (const name of names) {
      try {
        const t = JSON.parse(fs.readFileSync(path.join(this.tasksDir, name), 'utf8')) as Task;
        if (!t || !t.id) continue;
        t.probing = false;
        t.progress = { ...emptyProgress(), ...t.progress, speed: 0, connections: 0, eta: -1 };
        if (t.status === 'running' || t.status === 'queued') {
          t.status = resume ? 'queued' : 'paused';
          for (const st of t.stages) if (st.status === 'running') st.status = 'pending';
        }
        this.tasks.set(t.id, t);
        this.orderSeq = Math.max(this.orderSeq, t.order + 1);
      } catch (err) {
        this.log.warn(`skipping unreadable task file ${name}: ${describeError(err)}`);
      }
    }
    for (const t of this.tasks.values()) if (t.status === 'queued') this.batch.add(t.id);
    for (const g of this.tasks.values()) {
      const src = g.group?.source;
      if (!g.group || !src) continue;
      g.group.childIds = g.group.childIds.filter((id) => this.tasks.has(id));
      // Files that were written after the group's position was: they are in the list already.
      let ahead = 0;
      for (const t of this.tasks.values()) if (t.parentId === g.id && t.partIndex >= src.index) ahead = Math.max(ahead, t.partIndex - src.index + 1);
      if (ahead > 0) {
        try {
          const skipped = readListEntries(this.listFile(g), src.offset, ahead);
          src.offset = skipped.next;
          src.index += skipped.files.length;
          for (const t of this.tasks.values()) if (t.parentId === g.id && !g.group.childIds.includes(t.id)) g.group.childIds.push(t.id);
        } catch (err) {
          this.log.warn(`folder "${g.name}": ${describeError(err)}`);
        }
      }
      if (!resume) src.active = false;
    }
    this.log.info(`loaded ${this.tasks.size} task(s)`);
    if (resume) setImmediate(() => this.pump());
  }

  private persist(task: Task): void {
    let w = this.writers.get(task.id);
    if (!w) this.writers.set(task.id, (w = new DebouncedJsonFile<Task>(path.join(this.tasksDir, `${task.id}.json`), 800)));
    w.set(task);
  }

  private touch(task: Task, save = true): void {
    this.dirty.add(task.id);
    if (save) this.persist(task);
  }

  /** Flushes pending writes; call before the process exits. */
  dispose(): void {
    this.disposed = true;
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.tickTimer) clearInterval(this.tickTimer);
    for (const [id, rt] of this.runtimes) {
      rt.intent = 'requeue';
      rt.controller.abort();
      const t = this.tasks.get(id);
      if (t) {
        t.status = this.settings.general.resumeOnStartup ? 'queued' : 'paused';
        this.persist(t);
      }
    }
    for (const w of this.writers.values()) w.flushSync();
    this.deps.services.logger.flush();
  }

  /** Resolves once all running tasks have stopped (used by tests and on quit). */
  async idle(): Promise<void> {
    await Promise.allSettled([...this.runtimes.values()].map((r) => r.promise));
  }

  // ------------------------------------------------------------------ queries

  list(): Task[] {
    return [...this.tasks.values()].sort((a, b) => a.order - b.order);
  }

  get(id: string): Task | undefined {
    return this.tasks.get(id);
  }

  private detail(id: string): DetailState {
    let d = this.details.get(id);
    if (!d) this.details.set(id, (d = { segments: [], trace: [], speedHistory: [], commandLines: [] }));
    return d;
  }

  getDetails(id: string): TaskDetails | null {
    if (!this.tasks.has(id)) return null;
    const d = this.detail(id);
    const redact = this.settings.debug.redactSecrets;
    return {
      id,
      segments: d.segments,
      trace: redact ? d.trace.map((e) => ({ ...e, headers: redactHeaders(e.headers) })) : d.trace,
      log: this.deps.services.logger.taskLines(id),
      speedHistory: d.speedHistory,
      commandLines: d.commandLines,
    };
  }

  stats(): GlobalStats {
    const s: GlobalStats = {
      downloaded: 0,
      total: 0,
      speed: 0,
      eta: -1,
      running: 0,
      queued: 0,
      held: 0,
      paused: 0,
      completed: 0,
      failed: 0,
      count: 0,
      fraction: 0,
      gateOpen: this.gateOpen,
      speedLimit: this.deps.services.globalLimiter.bytesPerSecond,
    };
    let known = 0;
    let done = 0;
    let unknownActive = false;
    for (const t of this.tasks.values()) {
      if (t.kind === 'group') continue;
      s.count++;
      if (t.status === 'running') s.running++;
      else if (t.status === 'queued') s.queued++;
      else if (t.status === 'held') s.held++;
      else if (t.status === 'paused') s.paused++;
      else if (t.status === 'completed') s.completed++;
      else if (t.status === 'failed') s.failed++;
      if (!this.batch.has(t.id)) continue;
      s.speed += t.status === 'running' ? t.progress.speed : 0;
      if (t.progress.total > 0) {
        known += t.progress.total;
        done += t.status === 'completed' ? t.progress.total : Math.min(t.progress.downloaded, t.progress.total);
      } else if (t.status !== 'completed') unknownActive = true;
      s.downloaded += t.progress.downloaded;
    }
    s.total = known;
    s.fraction = known > 0 ? done / known : 0;
    s.eta = !unknownActive && s.speed > 0 && known > done ? (known - done) / s.speed : -1;
    return s;
  }

  // ------------------------------------------------------------------ creation

  private buildTask(spec: NewTaskSpec, extra: Partial<Task> = {}): Task {
    const s = this.settings;
    let merged = spec;
    let presetId = '';
    // 'auto' picks the first preset matching the link; an explicit id applies that preset whatever the link is.
    const preset = spec.preset === 'auto' ? findPreset(this.deps.presets(), spec.url, spec.kind) : spec.preset ? (this.deps.presets().find((p) => p.id === spec.preset) ?? null) : null;
    if (preset) {
      merged = applyPreset(spec, preset);
      presetId = preset.id;
    }

    const request = deepMerge(defaultRequest(), merged.request ?? {});
    request.method = (request.method || 'GET').toUpperCase();
    const file = deepMerge(defaultFileOptions(), merged.file ?? {});
    const media = spec.kind === 'media' ? deepMerge(s.media.defaults, merged.media ?? {}) : null;
    const rc = s.plugins.rclone;
    const post = deepMerge(
      {
        ...defaultPost(),
        destination: rc.enabled ? rc.defaultDestination : ('local' as const),
        remote: rc.defaultRemote,
        remotePath: rc.defaultPath,
      },
      merged.post ?? {},
    );
    const url = spec.url.trim();
    const task: Task = {
      id: uid('t_'),
      kind: spec.kind,
      engine: pickEngine(spec.kind, url, merged.engine, s.network.defaultEngine),
      url,
      name: merged.name?.trim() || file.fileName || (spec.kind === 'media' ? url : fileNameFromUrl(url)),
      status: 'held',
      stage: '',
      stages: [],
      error: '',
      addedAt: Date.now(),
      startedAt: 0,
      finishedAt: 0,
      activeMs: 0,
      order: this.orderSeq++,
      request,
      file,
      media,
      post,
      saveDir: merged.saveDir || '',
      subDir: sanitizeRelDir(merged.subDir || ''),
      parentId: '',
      partIndex: 0,
      group: null,
      probe: null,
      probing: false,
      progress: emptyProgress(),
      outputs: [],
      presetId,
      attempts: 0,
      meta: {},
      ...extra,
    };
    task.stages = this.planStages(task);
    return task;
  }

  private register(task: Task, start: boolean): void {
    this.tasks.set(task.id, task);
    if (task.kind !== 'group') {
      if (start) {
        task.status = 'queued';
        this.batch.add(task.id);
      } else {
        task.status = 'held';
        this.enqueueProbe(task.id);
      }
    }
    this.touch(task);
  }

  addTasks(specs: NewTaskSpec[], opts: AddOptions): Task[] {
    const out: Task[] = [];
    for (const spec of specs) {
      if (!spec.url || !spec.url.trim()) continue;
      const task = this.buildTask(spec);
      this.register(task, opts.start);
      out.push(task);
    }
    this.log.info(`added ${out.length} task(s), start=${opts.start}`);
    this.pump();
    return out;
  }

  addMultipart(spec: MultipartSpec, opts: AddOptions): Task {
    const urls = spec.urls.map((u) => u.trim()).filter(Boolean);
    if (!urls.length) throw new Error('No part URLs given');
    const group = this.buildTask(
      { ...spec.base, kind: 'file', url: urls[0], name: spec.name || spec.join.outputName || fileNameFromUrl(urls[0]) },
      { kind: 'group', engine: 'none' },
    );
    group.group = {
      type: 'multipart',
      childIds: [],
      join: { mode: spec.join.mode, outputName: sanitizeFileName(spec.join.outputName || spec.name || 'joined.bin'), keepParts: !!spec.join.keepParts },
    };
    urls.forEach((url, i) => {
      // Parts are only downloaded; verification, scripts and storage apply to the joined result.
      const child = this.buildTask({ ...spec.base, kind: 'file', url, name: undefined, file: { ...spec.base.file, fileName: '' }, preset: spec.base.preset }, { parentId: group.id, partIndex: i });
      child.stages = this.planStages(child);
      group.group!.childIds.push(child.id);
      this.register(child, opts.start);
    });
    group.stages = this.planStages(group);
    this.tasks.set(group.id, group);
    this.syncGroup(group);
    this.touch(group);
    this.pump();
    return group;
  }

  addPlaylist(spec: PlaylistSpec, opts: AddOptions): Task {
    if (!spec.entries.length) throw new Error('No playlist entries selected');
    const group = this.buildTask({ ...spec.base, kind: 'media', url: spec.entries[0].url, name: spec.name || 'Playlist' }, { kind: 'group', engine: 'none' });
    group.group = { type: 'playlist', childIds: [], join: { mode: 'none', outputName: '', keepParts: true } };
    group.stages = [];
    spec.entries.forEach((entry, i) => {
      const child = this.buildTask(
        { ...spec.base, kind: 'media', url: entry.url, name: entry.title || entry.url, media: { ...spec.base.media, playlistMode: 'single' } },
        { parentId: group.id, partIndex: i },
      );
      group.group!.childIds.push(child.id);
      this.register(child, opts.start);
    });
    this.tasks.set(group.id, group);
    this.syncGroup(group);
    this.touch(group);
    this.pump();
    return group;
  }

  /**
   * Adds the files of a folder listing as one group. Every file is a download of its own and
   * keeps its folder. The files stay in a list file and enter the download list a window at a
   * time (see feedFolder), so the size of the folder does not matter.
   */
  addFolder(spec: FolderSpec, opts: AddOptions): Task {
    let list = spec.list;
    const given = (spec.files ?? []).filter((f) => f.url && f.url.trim());
    if (!list && !given.length) throw new Error('No files selected');
    if (list && list.count < 1) throw new Error('No files selected');
    const name = spec.name.trim() || 'Folder';
    const group = this.buildTask({ ...spec.base, kind: 'file', url: spec.url.trim() || given[0]?.url || '', name }, { kind: 'group', engine: 'none' });
    fs.mkdirSync(this.foldersDir, { recursive: true });
    const dest = this.listFile(group);
    if (list) {
      try {
        fs.renameSync(list.path, dest);
      } catch {
        fs.copyFileSync(list.path, dest);
        fs.rmSync(list.path, { force: true });
      }
    } else {
      const sizes = given.map((f) => (typeof f.size === 'number' ? f.size : -1));
      fs.writeFileSync(dest, given.map((f, i) => `${encodeListLine({ url: f.url.trim(), dir: f.dir, name: f.name, size: sizes[i] })}\n`).join(''));
      list = { path: dest, count: given.length, bytes: sizes.reduce((n, s) => n + Math.max(0, s), 0), sized: sizes.every((s) => s >= 0) };
    }
    group.group = {
      type: 'folder',
      childIds: [],
      join: { mode: 'none', outputName: '', keepParts: true },
      source: { total: list.count, totalBytes: list.bytes, sized: list.sized, index: 0, offset: 0, done: 0, doneBytes: 0, active: opts.start, engine: spec.base.engine ?? 'auto' },
    };
    group.stages = [];
    this.tasks.set(group.id, group);
    this.syncGroup(group);
    this.touch(group);
    this.log.info(`added folder "${name}" with ${list.count} file(s), start=${opts.start}`);
    this.pump();
    return group;
  }

  private listFile(group: Task): string {
    return path.join(this.foldersDir, `${group.id}.jsonl`);
  }

  /** Takes a finished file of a large folder out of the list again; its result stays on disk. */
  private forget(task: Task): void {
    const id = task.id;
    this.tasks.delete(id);
    if (this.batch.delete(id)) this.droppedDone++;
    this.dirty.delete(id);
    this.details.delete(id);
    const w = this.writers.get(id);
    this.writers.delete(id);
    const json = path.join(this.tasksDir, `${id}.json`);
    void (w ? w.flush() : Promise.resolve()).catch(() => {}).then(() => fs.promises.rm(json, { force: true }).catch(() => {}));
    const dir = this.workDir(task);
    void fs.promises
      .rm(dir, { recursive: true, force: true })
      .catch(() => {})
      .then(() => removeDirIfEmpty(path.dirname(dir)))
      .catch(() => {});
    this.deps.services.logger.forgetTask(id, true);
  }

  /**
   * Keeps a folder group supplied with files: finished files of a large folder leave the
   * download list, and as many new ones enter it from the list file as the window allows.
   */
  private feedFolder(group: Task): void {
    const info = group.group;
    const src = info?.source;
    if (!info || !src || this.disposed || this.feeding.has(group.id) || this.editing.has(group.id) || this.frozen.has(group.id)) return;
    this.feeding.add(group.id);
    try {
      const big = src.total > FOLDER_KEEP_ALL;
      let open = 0;
      let stuck = 0;
      const keep: string[] = [];
      const dropped: string[] = [];
      for (const id of info.childIds) {
        const k = this.tasks.get(id);
        if (!k) continue;
        if (big && k.status === 'completed' && !this.runtimes.has(id)) {
          src.done++;
          src.doneBytes += Math.max(0, k.progress.total > 0 ? k.progress.total : k.progress.downloaded);
          this.forget(k);
          dropped.push(id);
          continue;
        }
        keep.push(id);
        if (k.status === 'failed' || k.status === 'canceled') stuck++;
        else if (k.status !== 'completed') open++;
      }
      info.childIds = keep;
      if (dropped.length) this.emit('removed', dropped);
      if (src.index >= src.total) return;

      if (stuck >= FOLDER_MAX_STUCK) {
        if (src.active) {
          src.active = false;
          group.error = `${stuck} files of this folder failed, so the rest was not started. Correct the cause (Edit options), then retry.`;
          this.log.warn(`folder "${group.name}": ${stuck} failed files, feeding stopped`);
        }
        return;
      }
      const window = big ? FOLDER_WINDOW : src.total;
      const first = src.index === 0 && keep.length === 0;
      // Top up in batches instead of after every single file.
      if (!(first || (src.active && open <= window / 2))) return;
      const { files, next, end } = readListEntries(this.listFile(group), src.offset, window - open);
      for (const f of files) {
        const fileName = sanitizeFileName(f.name, '');
        const child = this.buildTask(
          {
            kind: 'file',
            url: f.url,
            name: fileName || undefined,
            engine: src.engine,
            request: structuredClone(group.request),
            // One file of many: a name or checksum typed for "the download" cannot be meant for each of them.
            file: { ...structuredClone(group.file), fileName, checksum: { algo: 'auto', value: '' } },
            post: structuredClone(group.post),
            saveDir: group.saveDir,
            subDir: [group.subDir, f.dir].filter(Boolean).join('/'),
            // The group already carries what its preset filled in.
            preset: '',
          },
          { parentId: group.id, partIndex: src.index },
        );
        if (f.size >= 0) child.progress.total = f.size;
        src.index++;
        info.childIds.push(child.id);
        this.register(child, src.active);
        // On disk before the group's position is: after a crash a file may be listed twice, but none is lost.
        this.writers.get(child.id)?.flushSync();
      }
      src.offset = next;
      if (end && src.index < src.total) src.total = src.index;
      if (files.length && src.active) setImmediate(() => this.pump());
    } catch (err) {
      src.active = false;
      group.error = `The file list of this folder could not be read: ${describeError(err)}`;
      this.log.error(`folder "${group.name}": ${group.error}`);
    } finally {
      this.feeding.delete(group.id);
    }
  }

  // ------------------------------------------------------------------ stage planning

  private isMultipartChild(task: Task): boolean {
    if (!task.parentId) return false;
    return this.tasks.get(task.parentId)?.group?.type === 'multipart';
  }

  private planStages(task: Task): StageState[] {
    const ids: StageId[] = [];
    const s = this.settings;
    const wantsVerify = !!task.file.checksum.value.trim() || !!s.verify.alwaysHash;
    const post = () => {
      if (wantsVerify) ids.push('verify');
      if (task.file.extract.enabled) ids.push('extract');
      if (task.media?.reencode.enabled) ids.push('transcode');
      if (this.deps.plugins.hasTransform(task)) ids.push('script');
      ids.push('store');
      if (this.deps.plugins.shouldRecord(task)) ids.push('log');
    };
    if (task.kind === 'group') {
      if (task.group?.type === 'multipart') {
        if (task.group.join.mode !== 'none') ids.push('join');
        post();
      }
    } else {
      ids.push('download');
      if (!task.parentId || this.tasks.get(task.parentId)?.group?.type !== 'multipart') post();
    }
    const previous = new Map(task.stages.map((st) => [st.id, st]));
    return STAGE_ORDER.filter((id) => ids.includes(id)).map((id) => previous.get(id) ?? newStage(id));
  }

  private stageOf(task: Task, id: StageId): StageState | undefined {
    return task.stages.find((s) => s.id === id);
  }

  /** Runs one pipeline stage unless it already completed in an earlier attempt. */
  private async stage(task: Task, id: StageId, fn: () => Promise<void>, optional = false): Promise<void> {
    const st = this.stageOf(task, id);
    if (!st || st.status === 'done' || st.status === 'skipped') return;
    st.status = 'running';
    st.startedAt = Date.now();
    st.fraction = 0;
    st.message = '';
    task.stage = id;
    if (id !== 'download') Object.assign(task.progress, { speed: 0, connections: 0, eta: -1, fraction: 0, message: '' });
    this.touch(task);
    try {
      await fn();
      st.status = 'done';
      st.fraction = 1;
      st.finishedAt = Date.now();
      this.touch(task);
    } catch (err) {
      const aborted = this.runtimes.get(task.id)?.controller.signal.aborted;
      st.status = aborted ? 'pending' : 'failed';
      st.message = aborted ? '' : describeError(err);
      this.touch(task);
      if (optional && !aborted) {
        this.deps.services.logger.forTask(task.id).warn(`${id} stage failed (ignored): ${describeError(err)}`);
        return;
      }
      throw err;
    }
  }

  private stageProgress(task: Task, id: StageId, fraction: number, message = ''): void {
    const st = this.stageOf(task, id);
    if (st) {
      st.fraction = fraction;
      if (message) st.message = message;
    }
    task.progress.fraction = fraction;
    if (message) task.progress.message = message;
    this.dirty.add(task.id);
  }

  // ------------------------------------------------------------------ run context

  private workDir(task: Task): string {
    const g = this.settings.general;
    const root = g.tempDir || path.join(task.saveDir || g.downloadDir, '.aio-incomplete');
    return path.join(root, task.id);
  }

  private makeRun(task: Task, signal: AbortSignal): RunContext {
    const d = this.detail(task.id);
    const traceOn = () => this.settings.debug.httpTrace;
    const log = this.deps.services.logger.forTask(task.id, task.engine === 'none' ? 'group' : task.engine);
    return {
      task,
      workDir: this.workDir(task),
      signal,
      log,
      trace: (entry) => {
        if (!traceOn()) return;
        d.trace.push(entry);
        if (d.trace.length > TRACE_LIMIT) d.trace.splice(0, d.trace.length - TRACE_LIMIT);
        if (entry.kind !== 'request') log.debug(`http ${entry.kind} seg=${entry.segment} ${entry.method} ${entry.status || ''} ${entry.url} ${entry.note} (${entry.ms} ms)`);
      },
      progress: (p) => {
        Object.assign(task.progress, p);
        const st = task.stage ? this.stageOf(task, task.stage) : undefined;
        if (st && p.fraction !== undefined) st.fraction = p.fraction;
        if (st && p.message) st.message = p.message;
        this.dirty.add(task.id);
      },
      segments: (list) => {
        d.segments = list;
      },
      command: (line) => {
        d.commandLines.push(line);
        if (d.commandLines.length > 20) d.commandLines.shift();
        log.info(`exec: ${line}`);
      },
      setName: (name) => {
        if (name && name !== task.name) {
          task.name = name;
          this.touch(task);
        }
      },
      setProbe: (probe) => {
        task.probe = probe;
        if (probe.size >= 0) task.progress.total = probe.size;
        this.touch(task);
      },
    };
  }

  // ------------------------------------------------------------------ probing of held tasks

  private enqueueProbe(id: string): void {
    this.probeQueue.push(id);
    setImmediate(() => this.pumpProbes());
  }

  private pumpProbes(): void {
    while (this.probing < 4 && this.probeQueue.length) {
      const id = this.probeQueue.shift()!;
      const task = this.tasks.get(id);
      if (!task || task.status !== 'held' || task.kind === 'group') continue;
      this.probing++;
      void this.probeHeld(task).finally(() => {
        this.probing--;
        this.pumpProbes();
      });
    }
  }

  private async probeHeld(task: Task): Promise<void> {
    const engine = this.deps.engines[task.engine];
    if (!engine) return;
    task.probing = true;
    this.touch(task, false);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120_000);
    const asked = { url: task.url, request: task.request };
    try {
      const run = this.makeRun(task, controller.signal);
      const probe = await engine.probe(task, run);
      if (task.url !== asked.url || task.request !== asked.request) {
        // The link or the request was edited meanwhile: this answer is about the old one.
        if (task.status === 'held') this.enqueueProbe(task.id);
        return;
      }
      task.probe = probe;
      if (probe.size >= 0) task.progress.total = probe.size;
      if (probe.ok) {
        const userNamed = !!task.file.fileName;
        if (!userNamed && task.kind === 'file' && probe.fileName) task.name = probe.fileName;
        if (!userNamed && task.kind === 'media' && probe.title) task.name = probe.title;
      } else if (task.status === 'held') {
        run.log.warn(`probe failed: ${probe.error}`);
      }
    } catch (err) {
      this.deps.services.logger.forTask(task.id).warn(`probe failed: ${describeError(err)}`);
    } finally {
      clearTimeout(timeout);
      task.probing = false;
      this.touch(task);
    }
  }

  // ------------------------------------------------------------------ scheduling

  setGate(open: boolean): void {
    if (this.gateOpen === open) return;
    this.gateOpen = open;
    this.log.info(`queue gate ${open ? 'opened' : 'closed'} by scheduler`);
    if (!open) {
      for (const [, rt] of this.runtimes) {
        rt.intent = 'requeue';
        rt.controller.abort();
      }
    } else this.pump();
  }

  private pump(): void {
    if (this.disposed || !this.gateOpen) return;
    const max = this.settings.network.maxConcurrent;
    let running = 0;
    for (const id of this.runtimes.keys()) if (this.tasks.get(id)?.kind !== 'group') running++;
    if (running >= max) return;
    for (const task of this.list()) {
      if (running >= max) break;
      if (task.kind === 'group' || task.status !== 'queued' || this.runtimes.has(task.id) || this.editing.has(task.id)) continue;
      this.launch(task);
      running++;
    }
  }

  private launch(task: Task): void {
    const controller = new AbortController();
    const rt: Runtime = { controller, intent: null, promise: Promise.resolve(), since: Date.now() };
    this.runtimes.set(task.id, rt);
    task.status = 'running';
    task.error = '';
    task.attempts++;
    if (!task.startedAt) task.startedAt = Date.now();
    task.finishedAt = 0;
    this.batch.add(task.id);
    this.touch(task);
    rt.promise = (task.kind === 'group' ? this.executeGroup(task, controller.signal) : this.execute(task, controller.signal))
      .then(() => this.settle(task, rt, null))
      .catch((err) => this.settle(task, rt, err));
  }

  private settle(task: Task, rt: Runtime, err: unknown): void {
    this.runtimes.delete(task.id);
    task.activeMs += Date.now() - rt.since;
    Object.assign(task.progress, { speed: 0, connections: 0, eta: -1 });
    const log = this.deps.services.logger.forTask(task.id);
    const d = this.detail(task.id);
    for (const s of d.segments) if (s.state === 'active' || s.state === 'retrying') s.state = 'pending';

    if (err instanceof PlaylistExpanded) {
      task.status = 'queued';
      this.syncGroup(task);
      this.pump();
      return;
    }
    if (!err) {
      task.status = 'completed';
      task.stage = '';
      task.finishedAt = Date.now();
      task.progress.fraction = 1;
      task.progress.message = '';
      if (task.progress.total < 0) task.progress.total = task.progress.downloaded;
      log.info(`completed in ${Math.round(task.activeMs / 1000)} s`);
      this.emit('task-finished', task);
    } else if (rt.controller.signal.aborted && rt.intent) {
      if (rt.intent === 'cancel') {
        task.status = 'canceled';
        task.stage = '';
        task.stages = this.planStages({ ...task, stages: [] });
        task.outputs = [];
        task.progress = emptyProgress();
        d.segments = [];
        void fs.promises.rm(this.workDir(task), { recursive: true, force: true });
        log.info('canceled');
      } else {
        task.status = rt.intent === 'requeue' ? 'queued' : 'paused';
        log.info(rt.intent === 'requeue' ? 'stopped by scheduler, will resume' : 'paused');
      }
    } else {
      task.status = 'failed';
      task.error = describeError(err);
      task.finishedAt = Date.now();
      log.error(`failed: ${task.error}`);
      if (task.kind !== 'group' && !this.isMultipartChild(task) && this.deps.plugins.shouldRecord(task)) {
        void this.deps.plugins.record(task, 'failed').catch(() => {});
      }
      this.emit('task-finished', task);
    }
    this.touch(task);
    if (task.parentId) {
      const parent = this.tasks.get(task.parentId);
      if (parent) this.syncGroup(parent);
    }
    if (!this.disposed) {
      this.pump();
      this.checkQueueDone();
    } else {
      // The app is closing: what this download reached in its last moment must not be lost,
      // or a file that just finished would be fetched again on the next start.
      this.writers.get(task.id)?.flushSync();
      if (task.parentId) this.writers.get(task.parentId)?.flushSync();
    }
  }

  private checkQueueDone(): void {
    if (this.runtimes.size) return;
    for (const t of this.tasks.values()) if (t.status === 'queued' && t.kind !== 'group') return;
    if (!this.batch.size && !this.droppedDone) return;
    // A large folder that is still being worked through is not finished between two windows.
    for (const t of this.tasks.values()) if (t.group?.source?.active && t.group.source.index < t.group.source.total) return;
    let completed = this.droppedDone;
    let failed = 0;
    for (const id of this.batch) {
      const t = this.tasks.get(id);
      if (!t) continue;
      if (t.status === 'completed') completed++;
      else if (t.status === 'failed') failed++;
      else if (t.status === 'paused') return; // user paused: the batch is not finished
    }
    this.batch.clear();
    this.droppedDone = 0;
    if (completed + failed > 0) {
      this.log.info(`queue finished: ${completed} completed, ${failed} failed`);
      this.emit('queue-done', { completed, failed });
    }
  }

  private tick(): void {
    for (const [id] of this.runtimes) {
      const task = this.tasks.get(id);
      if (!task) continue;
      const d = this.detail(id);
      d.speedHistory.push(task.progress.speed);
      if (d.speedHistory.length > 180) d.speedHistory.shift();
    }
    // Persist progress of running tasks every few seconds.
    if (Date.now() % 5000 < 1000) for (const id of this.runtimes.keys()) {
      const t = this.tasks.get(id);
      if (t) this.persist(t);
    }
  }

  private flush(): void {
    if (!this.dirty.size && !this.runtimes.size) return;
    for (const t of this.tasks.values()) if (t.kind === 'group' && t.group && this.groupTouched(t)) this.syncGroup(t, false);
    if (this.dirty.size) {
      const changed: Task[] = [];
      for (const id of this.dirty) {
        const t = this.tasks.get(id);
        if (t) changed.push(t);
      }
      this.dirty.clear();
      if (changed.length) this.emit('updated', changed);
    }
    this.emit('stats', this.stats());
  }

  private groupTouched(group: Task): boolean {
    return group.group!.childIds.some((id) => this.dirty.has(id));
  }

  // ------------------------------------------------------------------ pipeline (leaf tasks)

  private engineFor(task: Task): Engine {
    const engine = this.deps.engines[task.engine];
    if (!engine) throw new Error(`Engine "${task.engine}" is not available`);
    return engine;
  }

  private async outputsExist(task: Task): Promise<boolean> {
    if (!task.outputs.length) return false;
    for (const o of task.outputs) if (!o.path || !(await exists(o.path))) return false;
    return true;
  }

  private async toOutputs(files: EngineFile[]): Promise<OutputFile[]> {
    const out: OutputFile[] = [];
    for (const f of files) {
      out.push({
        path: f.path,
        name: f.name,
        dir: '',
        size: await fileSize(f.path),
        hashes: {},
        meta: {},
        savedTo: '',
        remote: '',
        originalName: f.name,
      });
    }
    return out;
  }

  private async execute(task: Task, signal: AbortSignal): Promise<void> {
    const run = this.makeRun(task, signal);
    await fs.promises.mkdir(run.workDir, { recursive: true });
    this.hideTempRoot(path.dirname(run.workDir));
    task.stages = this.planStages(task);

    const download = this.stageOf(task, 'download')!;
    if (download.status === 'done' && !(await this.outputsExist(task))) {
      // Files from an earlier attempt are gone: start over.
      task.stages = this.planStages({ ...task, stages: [] });
      task.outputs = [];
    }

    // A media URL that turns out to be a playlist is expanded into one task per entry.
    if (task.kind === 'media' && task.media && task.media.playlistMode !== 'single' && this.stageOf(task, 'download')!.status !== 'done') {
      if (await this.expandPlaylist(task, signal, true)) return;
    }

    await this.stage(task, 'download', async () => {
      if (!task.meta.beforeDownloadDone) {
        await this.deps.plugins.beforeDownload(task, run);
        task.meta.beforeDownloadDone = true;
      }
      const result = await this.engineFor(task).download(task, run);
      if (!result.files.length) throw new Error('The engine produced no files');
      task.outputs = await this.toOutputs(result.files);
      const total = task.outputs.reduce((n, o) => n + Math.max(0, o.size), 0);
      task.progress.downloaded = total;
      task.progress.total = total;
      if (task.outputs.length === 1 && !task.file.fileName) task.name = task.outputs[0].name;
    });

    if (!this.isMultipartChild(task)) await this.postStages(task, run);
  }

  /** Converts a playlist URL into a group with one child per entry (throws PlaylistExpanded); returns false for a single video. */
  private async expandPlaylist(task: Task, signal: AbortSignal, start: boolean): Promise<boolean> {
    const engine = this.deps.engines.ytdlp as MediaEngine | undefined;
    if (!engine?.probeMedia || !task.media) return false;
    const log = this.deps.services.logger.forTask(task.id, 'ytdlp');
    task.progress.message = 'Reading playlist…';
    this.touch(task, false);
    const probe = await engine.probeMedia(task.url, task.request, true, signal);
    if (!probe.ok) throw new Error(probe.error || 'Playlist probe failed');
    if (!probe.isPlaylist || !probe.entries.length) {
      task.progress.message = '';
      return false;
    }
    let entries = probe.entries;
    if (task.media.playlistMode === 'items' && task.media.playlistItems.trim()) {
      const wanted = parseItemSpec(task.media.playlistItems, entries.length);
      entries = entries.filter((e) => wanted.has(e.index));
    }
    log.info(`playlist "${probe.title}" with ${entries.length} selected entr${entries.length === 1 ? 'y' : 'ies'}`);
    task.kind = 'group';
    task.engine = 'none';
    task.name = probe.title || task.name;
    task.group = { type: 'playlist', childIds: [], join: { mode: 'none', outputName: '', keepParts: true } };
    task.stages = [];
    task.stage = '';
    task.progress = emptyProgress();
    entries.forEach((entry, i) => {
      const child = this.buildTask(
        {
          kind: 'media',
          url: entry.url,
          name: entry.title || entry.url,
          request: task.request,
          media: { ...task.media!, playlistMode: 'single', playlistItems: '' },
          post: task.post,
          saveDir: task.saveDir,
          subDir: task.subDir,
        },
        { parentId: task.id, partIndex: i },
      );
      task.group!.childIds.push(child.id);
      this.register(child, start);
    });
    // The group itself has no work of its own; settle() must not mark it completed.
    throw new PlaylistExpanded();
  }

  private async postStages(task: Task, run: RunContext): Promise<void> {
    await this.stage(task, 'verify', () => this.verify(task, run));
    await this.stage(task, 'extract', () => this.extract(task, run));
    await this.stage(task, 'transcode', () => this.transcode(task, run));
    await this.stage(task, 'script', async () => {
      task.outputs = await this.deps.plugins.transform(task, run);
      for (const o of task.outputs) o.size = await fileSize(o.path);
    });
    await this.stage(task, 'store', () => this.store(task, run));
    task.finishedAt = Date.now();
    await this.stage(task, 'log', () => this.deps.plugins.record(task, 'completed'), true);
    await fs.promises.rm(run.workDir, { recursive: true, force: true }).catch(() => {});
    await removeDirIfEmpty(path.dirname(run.workDir));
  }

  private async verify(task: Task, run: RunContext): Promise<void> {
    const always = this.settings.verify.alwaysHash;
    const expected = task.file.checksum.value.trim().toLowerCase();
    let expectedAlgo: HashAlgo | null = null;
    if (expected) {
      expectedAlgo = task.file.checksum.algo === 'auto' ? algoForHashLength(expected) : task.file.checksum.algo;
      if (!expectedAlgo) throw new Error(`Cannot tell the hash algorithm from a ${expected.length}-character checksum`);
    }
    const algos = [...new Set([always, expectedAlgo].filter(Boolean) as HashAlgo[])];
    if (!algos.length) return;
    const totalSize = task.outputs.reduce((n, o) => n + Math.max(1, o.size), 0);
    let before = 0;
    for (const out of task.outputs) {
      const hashes = await hashFile(
        out.path,
        algos,
        (f) => this.stageProgress(task, 'verify', (before + f * Math.max(1, out.size)) / totalSize, `Hashing ${out.name}`),
        run.signal,
      );
      Object.assign(out.hashes, hashes);
      before += Math.max(1, out.size);
      run.log.info(`${out.name}: ${Object.entries(hashes).map(([a, h]) => `${a}=${h}`).join(' ')}`);
    }
    if (expected && expectedAlgo) {
      const actual = task.outputs[0]?.hashes[expectedAlgo] || '';
      if (actual !== expected) throw new Error(`Checksum mismatch (${expectedAlgo}): expected ${expected}, got ${actual}`);
      run.log.info(`checksum OK (${expectedAlgo})`);
    }
  }

  private async extract(task: Task, run: RunContext): Promise<void> {
    if (!this.deps.extract) throw new Error('Archive extraction is not available (7-Zip not found)');
    const next: OutputFile[] = [];
    const opts = task.file.extract;
    for (const out of task.outputs) {
      if (!ARCHIVE_RE.test(out.name)) {
        next.push(out);
        continue;
      }
      const stem = splitExt(out.name.replace(/\.(001|z01)$/i, ''))[0] || out.name;
      const target = path.join(run.workDir, 'extracted', sanitizeFileName(stem));
      await fs.promises.rm(target, { recursive: true, force: true });
      await fs.promises.mkdir(target, { recursive: true });
      await this.deps.extract(out.path, target, opts.password, run, (f, m) => this.stageProgress(task, 'extract', f, m || `Extracting ${out.name}`));
      const files = await listFiles(target);
      run.log.info(`extracted ${files.length} file(s) from ${out.name}`);
      for (const f of files) {
        const rel = path.relative(target, f).split(path.sep);
        const name = rel.pop()!;
        const baseDir = opts.toSubfolder ? [sanitizeFileName(stem), ...rel] : rel;
        next.push({
          path: f,
          name,
          dir: [out.dir, ...baseDir].filter(Boolean).join('/'),
          size: await fileSize(f),
          hashes: {},
          meta: {},
          savedTo: '',
          remote: '',
          originalName: name,
        });
      }
      if (opts.deleteArchive) await fs.promises.rm(out.path, { force: true });
      else next.push(out);
    }
    task.outputs = next;
  }

  private async transcode(task: Task, run: RunContext): Promise<void> {
    if (!this.deps.transcode) throw new Error('Transcoding is not available (ffmpeg not found)');
    const media = /\.(mp4|mkv|webm|mov|avi|flv|ts|m4v|mp3|m4a|opus|ogg|flac|wav|aac)$/i;
    const targets = task.outputs.filter((o) => media.test(o.name));
    let i = 0;
    for (const out of targets) {
      const newPath = await this.deps.transcode(task, out, run, (f, m) =>
        this.stageProgress(task, 'transcode', (i + f) / targets.length, m || `Transcoding ${out.name}`),
      );
      out.path = newPath;
      out.name = path.basename(newPath);
      out.size = await fileSize(newPath);
      out.hashes = {};
      i++;
    }
  }

  /** Effective destination: remote targets need the upload plugin and a remote name. */
  private destination(task: Task): 'local' | 'remote' | 'both' {
    const rc = this.settings.plugins.rclone;
    if (!rc.enabled || task.post.destination === 'local') return 'local';
    if (!task.post.remote) throw new Error('Upload requested but no rclone remote is selected');
    return task.post.destination;
  }

  private async store(task: Task, run: RunContext): Promise<void> {
    const g = this.settings.general;
    const mode = this.destination(task);
    const destRoot = path.join(task.saveDir || g.downloadDir, task.subDir);
    const totalSize = task.outputs.reduce((n, o) => n + Math.max(1, o.size), 0) * (mode === 'both' ? 2 : 1);
    let before = 0;
    const step = (out: OutputFile, label: string) => (f: number, m?: string) =>
      this.stageProgress(task, 'store', (before + f * Math.max(1, out.size)) / totalSize, m || `${label} ${out.name}`);

    for (const out of task.outputs) {
      const saved = mode === 'remote' || !!out.savedTo;
      const uploaded = mode === 'local' || !!out.remote;
      if (saved && uploaded) {
        before += Math.max(1, out.size) * (mode === 'both' ? 2 : 1);
        continue;
      }
      if (saved && mode === 'both') before += Math.max(1, out.size);
      if (!saved) {
        const wanted = path.join(destRoot, sanitizeRelDir(out.dir), sanitizeFileName(out.name));
        // One download at a time decides on its final name: two that finish together with the
        // same name would otherwise both find it free and one would replace the other.
        const { dest, keepExisting } = await this.claimDest(wanted, g.conflict);
        try {
          if (keepExisting) {
            run.log.warn(`${dest} already exists: keeping the existing file (conflict policy "skip")`);
            await fs.promises.rm(out.path, { force: true });
          } else {
            await moveFile(out.path, dest, step(out, 'Saving'), run.signal);
            run.log.info(`saved to ${dest}`);
          }
        } finally {
          this.claimed.delete(dest.toLowerCase());
        }
        out.path = dest;
        out.savedTo = dest;
        out.name = path.basename(dest);
        before += Math.max(1, out.size);
        this.touch(task);
      }
      if (mode !== 'local' && !out.remote) {
        out.remote = await this.deps.plugins.upload(task, out, run, step(out, 'Uploading'));
        run.log.info(`uploaded to ${out.remote}`);
        if (mode === 'remote') {
          await fs.promises.rm(out.path, { force: true });
          out.path = '';
        }
        before += Math.max(1, out.size);
        this.touch(task);
      }
    }
  }

  /** Picks the path a result file is saved to under the conflict policy and reserves it until the file is there. */
  private async claimDest(wanted: string, policy: string): Promise<{ dest: string; keepExisting: boolean }> {
    const turn = this.destTurn;
    let release!: () => void;
    this.destTurn = new Promise<void>((r) => (release = r));
    await turn;
    try {
      const taken = async (p: string) => this.claimed.has(p.toLowerCase()) || (await exists(p));
      let dest = wanted;
      let keepExisting = false;
      if (await taken(dest)) {
        if (policy === 'rename') {
          const dir = path.dirname(wanted);
          const [stem, ext] = splitExt(path.basename(wanted));
          dest = await uniquePath(wanted);
          for (let i = 1; this.claimed.has(dest.toLowerCase()) && i < 100_000; i++) {
            const candidate = path.join(dir, `${stem} (${i})${ext}`);
            if (!(await taken(candidate))) dest = candidate;
          }
        } else if (policy === 'overwrite') await fs.promises.rm(dest, { force: true });
        else keepExisting = true;
      }
      this.claimed.add(dest.toLowerCase());
      return { dest, keepExisting };
    } finally {
      release();
    }
  }

  private hideTempRoot(dir: string): void {
    if (process.platform !== 'win32' || !path.basename(dir).startsWith('.')) return;
    // Not once per download: a folder with a million files would start a million processes.
    const last = this.hiddenAt.get(dir) || 0;
    if (Date.now() - last < 10_000) return;
    this.hiddenAt.set(dir, Date.now());
    execFile('attrib', ['+h', dir], { windowsHide: true }, () => {});
  }

  // ------------------------------------------------------------------ groups

  private children(group: Task): Task[] {
    return (group.group?.childIds ?? []).map((id) => this.tasks.get(id)).filter((t): t is Task => !!t);
  }

  /** Derives a group's status and progress from its children and starts the join pipeline when they are done. */
  private syncGroup(group: Task, save = true): void {
    if (!group.group) return;
    const src = group.group.source;
    if (src) this.feedFolder(group);
    const kids = this.children(group);
    const p = emptyProgress();
    p.total = 0;
    let unknown = false;
    const counts: Partial<Record<TaskStatus, number>> = {};
    for (const k of kids) {
      counts[k.status] = (counts[k.status] || 0) + 1;
      p.downloaded += k.progress.downloaded;
      if (k.progress.total >= 0) p.total += k.progress.total;
      else unknown = true;
      if (k.status === 'running') {
        p.speed += k.progress.speed;
        p.connections += k.progress.connections;
      }
    }
    const ownRun = this.runtimes.has(group.id);
    if (!ownRun) {
      if (unknown && !kids.every((k) => k.status === 'completed')) p.total = -1;
      p.fraction = p.total > 0 ? Math.min(1, p.downloaded / p.total) : kids.length ? (counts.completed || 0) / kids.length : 0;
      p.eta = p.total > 0 && p.speed > 0 ? (p.total - p.downloaded) / p.speed : -1;
      p.message = `${counts.completed || 0}/${kids.length} done`;
      const left = src ? src.total - src.index : 0;
      if (src && src.total > FOLDER_KEEP_ALL) {
        // Most files of a large folder are not in the list: count them from the folder's own books.
        const doneFiles = src.done + (counts.completed || 0);
        p.downloaded += src.doneBytes;
        p.total = src.sized ? Math.max(src.totalBytes, p.downloaded) : -1;
        p.fraction = src.total > 0 ? Math.min(1, doneFiles / src.total) : 0;
        p.eta = p.total > 0 && p.speed > 0 ? (p.total - p.downloaded) / p.speed : -1;
        p.message = `${doneFiles}/${src.total} done${counts.failed ? `, ${counts.failed} failed` : ''}`;
      }
      group.progress = p;

      const allDone = left === 0 && (kids.length > 0 || (!!src && src.done > 0)) && (counts.completed || 0) === kids.length;
      const hasOwnWork = group.group.type === 'multipart';
      let status: TaskStatus;
      if (counts.running) status = 'running';
      else if (counts.queued) status = 'queued';
      else if (allDone) status = hasOwnWork ? group.status : 'completed';
      else if (counts.failed) status = 'failed';
      else if (counts.paused) status = 'paused';
      else if (counts.canceled && !counts.held) status = 'canceled';
      // Files are left in the list file, but the folder is not being worked through.
      else if (left > 0 && !counts.held) status = group.status === 'canceled' ? 'canceled' : group.error ? 'failed' : 'paused';
      else status = 'held';

      const startable = group.status !== 'completed' && group.status !== 'failed' && group.status !== 'paused' && group.status !== 'canceled';
      if (allDone && hasOwnWork && startable && !this.editing.has(group.id)) {
        // All parts are present: join / post-process them.
        this.launch(group);
        return;
      }
      if (status !== group.status) {
        group.status = status;
        if (status === 'failed') group.error = (src && group.error) || kids.find((k) => k.status === 'failed')?.error || 'A part failed';
        if (status === 'completed' && !group.finishedAt) group.finishedAt = Date.now();
        if (status === 'completed' && src) {
          group.error = '';
          // The files of a folder are not announced one by one; the folder is.
          this.emit('task-finished', group);
        }
        if (status === 'running' && !group.startedAt) group.startedAt = Date.now();
      }
    }
    this.dirty.add(group.id);
    if (save) this.persist(group);
  }

  private async executeGroup(group: Task, signal: AbortSignal): Promise<void> {
    const run = this.makeRun(group, signal);
    const info = group.group!;
    await fs.promises.mkdir(run.workDir, { recursive: true });
    group.stages = this.planStages(group);
    const kids = this.children(group).sort((a, b) => a.partIndex - b.partIndex);
    const partFiles = kids.flatMap((k) => k.outputs);

    const joinStage = this.stageOf(group, 'join');
    const needInputs = joinStage ? joinStage.status !== 'done' : !(await this.outputsExist(group));
    if (needInputs) {
      for (const f of partFiles) {
        if (!f.path || !(await exists(f.path))) throw new Error(`Part file is missing: ${f.name}. Retry the parts.`);
      }
    }

    if (info.join.mode === 'concat') {
      await this.stage(group, 'join', async () => {
        const dest = path.join(run.workDir, info.join.outputName);
        run.log.info(`joining ${partFiles.length} part(s) into ${info.join.outputName}`);
        const size = await concatFiles(
          partFiles.map((f) => f.path),
          dest,
          (f, m) => this.stageProgress(group, 'join', f, m ? `Joining ${m}` : 'Joining'),
          signal,
        );
        const joined = (await this.toOutputs([{ path: dest, name: info.join.outputName }]))[0];
        joined.size = size;
        group.outputs = info.join.keepParts ? [joined, ...partFiles.map((p) => ({ ...p, dir: 'parts' }))] : [joined];
        if (!info.join.keepParts) await this.cleanParts(kids);
      });
    } else if (info.join.mode === 'extract') {
      await this.stage(group, 'join', async () => {
        if (!this.deps.extract) throw new Error('Archive extraction is not available (7-Zip not found)');
        const first = partFiles[0];
        const target = path.join(run.workDir, 'extracted');
        await fs.promises.rm(target, { recursive: true, force: true });
        await fs.promises.mkdir(target, { recursive: true });
        // Multi-volume archives need all volumes side by side under their original names.
        const volDir = path.join(run.workDir, 'volumes');
        await fs.promises.mkdir(volDir, { recursive: true });
        for (const f of partFiles) {
          const to = path.join(volDir, f.name);
          if (f.path !== to) await moveFile(f.path, to);
          f.path = to;
        }
        run.log.info(`extracting multi-volume archive starting at ${first.name}`);
        await this.deps.extract(first.path, target, group.file.extract.password, run, (f, m) => this.stageProgress(group, 'join', f, m || 'Extracting volumes'));
        const files = await listFiles(target);
        const outs: OutputFile[] = [];
        for (const f of files) {
          const rel = path.relative(target, f).split(path.sep);
          const name = rel.pop()!;
          outs.push({ path: f, name, dir: rel.join('/'), size: await fileSize(f), hashes: {}, meta: {}, savedTo: '', remote: '', originalName: name });
        }
        group.outputs = info.join.keepParts ? [...outs, ...partFiles.map((p) => ({ ...p, dir: 'parts' }))] : outs;
        if (!info.join.keepParts) await this.cleanParts(kids);
      });
    } else if (needInputs) {
      group.outputs = partFiles.map((p) => ({ ...p }));
    }
    group.progress.total = group.outputs.reduce((n, o) => n + Math.max(0, o.size), 0);
    group.progress.downloaded = group.progress.total;
    await this.postStages(group, run);
    await this.cleanParts(kids);
  }

  private async cleanParts(kids: Task[]): Promise<void> {
    for (const k of kids) {
      const dir = this.workDir(k);
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
      await removeDirIfEmpty(path.dirname(dir));
    }
  }

  // ------------------------------------------------------------------ user actions

  private expand(ids: string[]): Task[] {
    const out = new Map<string, Task>();
    for (const id of ids) {
      const t = this.tasks.get(id);
      if (!t) continue;
      out.set(t.id, t);
      if (t.group) for (const c of this.children(t)) out.set(c.id, c);
    }
    return [...out.values()];
  }

  start(ids: string[]): void {
    for (const t of this.expand(ids)) {
      // Starting a folder, or any file of it, sets the whole folder going.
      const fed = t.group?.source ? t : t.parentId ? this.tasks.get(t.parentId) : undefined;
      if (fed?.group?.source && !fed.group.source.active) {
        fed.group.source.active = true;
        fed.error = '';
        this.touch(fed);
      }
      if (t.kind === 'group') {
        if (t.group?.type === 'multipart' && (t.status === 'failed' || t.status === 'paused' || t.status === 'canceled')) {
          const kids = this.children(t);
          if (kids.length && kids.every((k) => k.status === 'completed')) {
            t.status = 'queued';
            t.error = '';
            this.launch(t);
          }
        }
        continue;
      }
      if (this.runtimes.has(t.id) || t.status === 'completed' || t.status === 'queued') continue;
      t.status = 'queued';
      t.error = '';
      this.batch.add(t.id);
      this.touch(t);
    }
    for (const id of ids) {
      const t = this.tasks.get(id);
      if (t?.group) this.syncGroup(t);
      else if (t?.parentId) {
        const parent = this.tasks.get(t.parentId);
        if (parent) this.syncGroup(parent);
      }
    }
    this.pump();
  }

  /** A folder that is paused or stopped as a whole takes no further files from its list. */
  private haltFolders(ids: string[]): void {
    for (const id of ids) {
      const src = this.tasks.get(id)?.group?.source;
      if (src) src.active = false;
    }
  }

  pause(ids: string[]): void {
    this.haltFolders(ids);
    for (const t of this.expand(ids)) {
      const rt = this.runtimes.get(t.id);
      if (rt) {
        rt.intent = 'pause';
        rt.controller.abort();
      } else if (t.status === 'queued' && t.kind !== 'group') {
        t.status = 'paused';
        this.touch(t);
      }
    }
    this.afterBulk(ids);
  }

  cancel(ids: string[]): void {
    this.haltFolders(ids);
    for (const t of this.expand(ids)) {
      const rt = this.runtimes.get(t.id);
      if (rt) {
        rt.intent = 'cancel';
        rt.controller.abort();
      } else if (t.kind !== 'group' && t.status !== 'completed' && t.status !== 'canceled') {
        t.status = 'canceled';
        t.stage = '';
        t.stages = this.planStages({ ...t, stages: [] });
        t.outputs = [];
        t.progress = emptyProgress();
        this.detail(t.id).segments = [];
        void fs.promises.rm(this.workDir(t), { recursive: true, force: true });
        this.touch(t);
      } else if (t.kind === 'group' && t.status !== 'completed') {
        t.status = 'canceled';
        this.touch(t);
      }
    }
    this.afterBulk(ids);
  }

  // ------------------------------------------------------------------ editing

  /**
   * Changes the options of downloads that are already in the list. Only the fields present in `edit`
   * are replaced. A download that is running is stopped first and continues with the new options.
   * Steps that already finished are kept, the data downloaded so far included, unless `restart` is
   * set or the download engine changes.
   */
  async edit(ids: string[], edit: TaskEdit, opts: EditOptions = {}): Promise<Task[]> {
    const picked = [...new Set(ids)].map((id) => this.tasks.get(id)).filter((t): t is Task => !!t);
    const roots = picked.filter((t) => t.status !== 'completed');
    if (!roots.length) throw new Error('A finished download cannot be changed. Add the link again to download it with other options.');
    if (edit.url !== undefined && roots.length === 1 && roots[0].kind !== 'group' && !edit.url.trim()) throw new Error('The link must not be empty');

    const rootIds = roots.map((t) => t.id);
    const targets = this.expand(rootIds);
    const resume = new Set<string>();
    for (const t of targets) this.editing.add(t.id);
    try {
      // Stop what is running. A part may finish in the meantime and start the join, hence the loop.
      for (;;) {
        for (const t of targets) if (this.runtimes.has(t.id) || (t.status === 'queued' && t.kind !== 'group')) resume.add(t.id);
        const live = targets.filter((t) => this.runtimes.has(t.id));
        if (!live.length) break;
        const waits: Promise<void>[] = [];
        for (const t of live) {
          const rt = this.runtimes.get(t.id)!;
          if (!rt.controller.signal.aborted) {
            rt.intent = 'pause';
            rt.controller.abort();
          }
          waits.push(rt.promise);
        }
        await Promise.allSettled(waits);
      }

      // What the user stopped or what ended on its own meanwhile is not started again.
      for (const t of targets) if (t.status !== 'paused' && t.status !== 'queued') resume.delete(t.id);

      const selected = new Set(rootIds);
      for (const root of roots) {
        // A member that was picked together with its group is changed through the group.
        if (root.parentId && selected.has(root.parentId)) continue;
        if (root.status === 'completed') continue;
        if (root.kind === 'group') await this.editGroup(root, edit, !!opts.restart);
        else await this.applyEdit(root, edit, !!opts.restart, roots.length === 1);
      }
    } finally {
      for (const t of targets) this.editing.delete(t.id);
    }

    const changed = this.expand(rootIds);
    for (const t of changed) {
      if (t.kind === 'group' || t.status === 'completed') continue;
      if (resume.has(t.id)) {
        t.status = 'queued';
        t.error = '';
        this.batch.add(t.id);
        this.touch(t);
      } else if (t.status === 'held' && !t.probe && !t.probing && !opts.start) this.enqueueProbe(t.id);
    }
    const again = opts.start ? rootIds : rootIds.filter((id) => resume.has(id) && this.tasks.get(id)?.kind === 'group');
    if (opts.start) for (const t of changed) for (const st of t.stages) if (st.status === 'failed') st.status = 'pending';
    this.log.info(`options changed for ${roots.length} download(s)${opts.restart ? ', starting over' : ''}${opts.start ? ', started' : ''}`);
    // start() also brings the groups up to date and fills free download slots.
    this.start(again);
    this.afterBulk(rootIds);
    return changed;
  }

  /** Applies an edit to a group: its members download with the new request, the group keeps what concerns the result. */
  private async editGroup(group: Task, edit: TaskEdit, restart: boolean): Promise<void> {
    const info = group.group!;
    const multipart = info.type === 'multipart';
    const folder = info.type === 'folder';
    const oldBase = group.subDir;
    const forKids: TaskEdit = { request: edit.request, engine: edit.engine };
    if (edit.file) {
      // Parts are only downloaded: the name, the checksum and unpacking belong to the joined file.
      forKids.file = {};
      if (edit.file.speedLimit !== undefined) forKids.file.speedLimit = edit.file.speedLimit;
      if ((multipart || folder) && edit.file.splits !== undefined) forKids.file.splits = edit.file.splits;
      if (folder && edit.file.extract !== undefined) forKids.file.extract = edit.file.extract;
    }
    if (!multipart) {
      if (edit.media) {
        const { playlistMode: _mode, playlistItems: _items, ...rest } = edit.media;
        forKids.media = rest;
      }
      forKids.post = edit.post;
      forKids.saveDir = edit.saveDir;
      forKids.subDir = edit.subDir;
    }
    const src = info.source;
    if (src) {
      if (edit.engine) src.engine = edit.engine;
      if (restart) {
        // Starting over: every file of the folder is taken from the list again.
        await this.remove([...info.childIds], false);
        Object.assign(src, { index: 0, offset: 0, done: 0, doneBytes: 0 });
        group.error = '';
      }
    }
    for (const kid of this.children(group)) {
      if (!restart && kid.status === 'completed') continue;
      let own = forKids;
      if (folder && edit.subDir !== undefined) {
        // The files of a folder keep their place below the folder when it is saved somewhere else.
        const inside = kid.subDir === oldBase ? '' : kid.subDir.startsWith(`${oldBase}/`) ? kid.subDir.slice(oldBase.length + 1) : oldBase ? '' : kid.subDir;
        own = { ...forKids, subDir: [sanitizeRelDir(edit.subDir), inside].filter(Boolean).join('/') };
      }
      await this.applyEdit(kid, own, restart, false);
    }

    const name = edit.name?.trim();
    if (name && name !== group.name) {
      group.name = name;
      const joined = this.stageOf(group, 'join')?.status === 'done';
      if (multipart && info.join.mode === 'concat' && (restart || !joined)) info.join.outputName = sanitizeFileName(name);
    }
    await this.applyEdit(group, { request: edit.request, file: edit.file, media: edit.media, post: edit.post, saveDir: edit.saveDir, subDir: edit.subDir }, restart, false);
  }

  /** Applies an edit to one task that is not running. `withLink` allows the link itself to change. */
  private async applyEdit(task: Task, edit: TaskEdit, restart: boolean, withLink: boolean): Promise<void> {
    const oldWork = this.workDir(task);
    const done = (id: StageId) => this.stageOf(task, id)?.status === 'done';
    const what: string[] = [];
    let stale = false; // what is known about the remote file no longer holds

    if (withLink && task.kind !== 'group' && edit.url !== undefined && edit.url.trim() !== task.url) {
      const url = edit.url.trim();
      // A name that only mirrors the link follows the link; a name from the server or the user stays.
      const derived = (u: string) => (task.kind === 'media' ? u : fileNameFromUrl(u));
      if (!task.file.fileName && task.name === derived(task.url)) task.name = derived(url);
      task.url = url;
      stale = true;
      what.push('link');
    }
    if (edit.request && Object.keys(edit.request).length) {
      task.request = { ...task.request, ...structuredClone(edit.request) };
      task.request.method = (task.request.method || 'GET').toUpperCase();
      stale = true;
      what.push('request');
    }
    if (edit.file && Object.keys(edit.file).length) {
      const oldName = task.file.fileName;
      const oldSum = JSON.stringify(task.file.checksum);
      task.file = { ...task.file, ...structuredClone(edit.file) };
      task.file.fileName = (task.file.fileName || '').trim();
      if (task.kind === 'file' && task.file.fileName !== oldName) {
        if (task.file.fileName) {
          task.name = sanitizeFileName(task.file.fileName);
          // Already downloaded and not yet processed: what gets saved takes the new name.
          const untouched = !['join', 'extract', 'transcode', 'script'].some((id) => done(id as StageId));
          if (done('download') && untouched && task.outputs.length === 1 && !task.outputs[0].savedTo && !task.outputs[0].remote) task.outputs[0].name = task.name;
        } else if (!done('download')) task.name = task.probe?.fileName || fileNameFromUrl(task.url);
      }
      // A checksum that changed is checked again as long as the file is still the downloaded one.
      const verify = this.stageOf(task, 'verify');
      if (verify?.status === 'done' && JSON.stringify(task.file.checksum) !== oldSum && !['extract', 'transcode', 'script', 'store'].some((id) => done(id as StageId))) {
        Object.assign(verify, newStage('verify'));
      }
      what.push('download options');
    }
    if (edit.media && task.media && Object.keys(edit.media).length) {
      task.media = { ...task.media, ...structuredClone(edit.media) };
      what.push('media options');
    }
    if (edit.post && Object.keys(edit.post).length) {
      task.post = { ...task.post, ...structuredClone(edit.post) };
      what.push('destination and plugins');
    }
    if (edit.saveDir !== undefined && edit.saveDir.trim() !== task.saveDir) {
      task.saveDir = edit.saveDir.trim();
      what.push('folder');
    }
    if (edit.subDir !== undefined && sanitizeRelDir(edit.subDir) !== task.subDir) {
      task.subDir = sanitizeRelDir(edit.subDir);
      what.push('sub-folder');
    }
    if (task.kind === 'file') {
      const wanted = edit.engine ?? (task.engine === 'http' || task.engine === 'aria2' ? task.engine : 'auto');
      const engine = pickEngine('file', task.url, wanted, this.settings.network.defaultEngine);
      if (engine !== task.engine) {
        task.engine = engine;
        what.push(`engine ${engine}`);
        // Partial data of one engine means nothing to the other.
        if (!done('download')) restart = true;
      }
    }

    if (restart) {
      task.stage = '';
      task.stages = [];
      task.outputs = [];
      task.progress = emptyProgress();
      task.probe = null;
      task.error = '';
      task.startedAt = 0;
      task.finishedAt = 0;
      task.activeMs = 0;
      task.status = 'held';
      this.detail(task.id).segments = [];
      await fs.promises.rm(oldWork, { recursive: true, force: true }).catch(() => {});
      await removeDirIfEmpty(path.dirname(oldWork));
      what.push('starts over');
    } else {
      if (stale && !done('download')) task.probe = null;
      const work = this.workDir(task);
      if (work !== oldWork && (await exists(oldWork))) {
        try {
          await this.moveWorkDir(task, oldWork, work);
        } catch (err) {
          // Without its data the download simply starts again in the new place.
          this.deps.services.logger.forTask(task.id).warn(`the partial data could not be moved to ${work}: ${describeError(err)}`);
          await fs.promises.rm(oldWork, { recursive: true, force: true }).catch(() => {});
        }
      }
    }

    task.stages = this.planStages(task);
    // A step added now that belongs before one that already ran cannot be made up for.
    let last = -1;
    task.stages.forEach((st, i) => {
      if (st.status === 'done' && st.id !== 'download' && st.id !== 'join') last = i;
    });
    task.stages.forEach((st, i) => {
      if (i < last && st.status === 'pending' && st.id !== 'download' && st.id !== 'join') st.status = 'skipped';
    });

    if (what.length) this.deps.services.logger.forTask(task.id).info(`options changed: ${what.join(', ')}`);
    this.touch(task);
  }

  /** Takes the partial data along when the folder a task works in changes. */
  private async moveWorkDir(task: Task, from: string, to: string): Promise<void> {
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    await fs.promises.rm(to, { recursive: true, force: true });
    try {
      await fs.promises.rename(from, to);
    } catch {
      // Another drive: copy, then delete.
      await fs.promises.cp(from, to, { recursive: true });
      await fs.promises.rm(from, { recursive: true, force: true });
    }
    this.hideTempRoot(path.dirname(to));
    await removeDirIfEmpty(path.dirname(from));
    for (const o of task.outputs) {
      if (o.path === from || o.path.startsWith(from + path.sep)) o.path = to + o.path.slice(from.length);
    }
  }


  retry(ids: string[]): void {
    const targets = this.expand(ids).filter((t) => t.status === 'failed' || t.status === 'canceled');
    for (const t of targets) {
      for (const st of t.stages) if (st.status === 'failed') st.status = 'pending';
    }
    this.start(targets.map((t) => t.id));
  }

  retryFailed(): void {
    this.retry([...this.tasks.values()].filter((t) => t.status === 'failed').map((t) => t.id));
  }

  startAll(): void {
    this.start([...this.tasks.values()].filter((t) => ['held', 'paused', 'failed'].includes(t.status)).map((t) => t.id));
  }

  pauseAll(): void {
    this.pause([...this.tasks.values()].filter((t) => t.status === 'running' || t.status === 'queued').map((t) => t.id));
  }

  private afterBulk(ids: string[]): void {
    for (const id of ids) {
      const t = this.tasks.get(id);
      const group = t?.group ? t : t?.parentId ? this.tasks.get(t.parentId) : undefined;
      if (group) this.syncGroup(group);
    }
    this.pump();
    this.checkQueueDone();
  }

  async remove(ids: string[], deleteFiles: boolean): Promise<void> {
    const targets = this.expand(ids);
    const removed: string[] = [];
    // A folder that is being removed must not pull in new files while its running ones stop.
    for (const t of targets) if (t.group?.source) this.frozen.add(t.id);
    await Promise.all(
      targets.map(async (t) => {
        const rt = this.runtimes.get(t.id);
        if (rt) {
          rt.intent = 'cancel';
          rt.controller.abort();
          await rt.promise.catch(() => {});
        }
      }),
    );
    for (const t of targets) {
      this.tasks.delete(t.id);
      this.batch.delete(t.id);
      this.dirty.delete(t.id);
      this.details.delete(t.id);
      const w = this.writers.get(t.id);
      if (w) await w.flush().catch(() => {});
      this.writers.delete(t.id);
      await fs.promises.rm(path.join(this.tasksDir, `${t.id}.json`), { force: true }).catch(() => {});
      const dir = this.workDir(t);
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
      await removeDirIfEmpty(path.dirname(dir));
      if (deleteFiles) for (const o of t.outputs) if (o.savedTo) await fs.promises.rm(o.savedTo, { force: true }).catch(() => {});
      this.deps.services.logger.forgetTask(t.id, true);
      if (t.group?.source) {
        await fs.promises.rm(this.listFile(t), { force: true }).catch(() => {});
        this.frozen.delete(t.id);
      }
      removed.push(t.id);
      if (t.parentId) {
        const parent = this.tasks.get(t.parentId);
        if (parent?.group) {
          parent.group.childIds = parent.group.childIds.filter((c) => c !== t.id);
          this.syncGroup(parent);
        }
      }
    }
    if (removed.length) this.emit('removed', removed);
    this.pump();
  }

  async clearCompleted(): Promise<void> {
    const ids = [...this.tasks.values()].filter((t) => t.status === 'completed' && !t.parentId).map((t) => t.id);
    await this.remove(ids, false);
  }

  move(ids: string[], direction: 'up' | 'down' | 'top' | 'bottom'): void {
    const all = this.list().filter((t) => !t.parentId);
    const sel = new Set(ids);
    const picked = all.filter((t) => sel.has(t.id));
    const rest = all.filter((t) => !sel.has(t.id));
    let next: Task[];
    if (direction === 'top') next = [...picked, ...rest];
    else if (direction === 'bottom') next = [...rest, ...picked];
    else {
      next = [...all];
      const order = direction === 'up' ? next.map((_, i) => i) : next.map((_, i) => next.length - 1 - i);
      for (const i of order) {
        const j = direction === 'up' ? i - 1 : i + 1;
        if (j < 0 || j >= next.length) continue;
        if (sel.has(next[i].id) && !sel.has(next[j].id)) [next[i], next[j]] = [next[j], next[i]];
      }
    }
    let seq = 1;
    for (const t of next) {
      t.order = seq++;
      this.touch(t);
      for (const c of this.children(t)) {
        c.order = seq++;
        this.touch(c);
      }
    }
    this.orderSeq = seq;
  }

  /** Builds an equivalent curl command for a task (for debugging and sharing). */
  copyAsCurl(id: string): string {
    const t = this.tasks.get(id);
    if (!t) return '';
    const r = t.request;
    const args = ['curl', '-L'];
    if (r.method && r.method !== 'GET') args.push('-X', r.method);
    args.push(t.url);
    const ua = r.userAgent || this.settings.network.userAgent;
    if (ua) args.push('-H', `User-Agent: ${ua}`);
    if (r.referer) args.push('-H', `Referer: ${r.referer}`);
    for (const h of r.headers) if (h.enabled !== false && h.name) args.push('-H', `${h.name}: ${h.value}`);
    if (r.cookies) args.push('-b', r.cookies);
    const { body, contentType } = encodeBody(r);
    if (body) {
      if (contentType && !r.headers.some((h) => h.name.toLowerCase() === 'content-type')) args.push('-H', `Content-Type: ${contentType}`);
      args.push('--data-raw', body);
    }
    const proxy = r.proxy && r.proxy !== 'direct' ? r.proxy : '';
    if (proxy) args.push('-x', proxy);
    if (r.insecureTls) args.push('-k');
    args.push('-o', t.name || 'download');
    return quoteArgs(args);
  }
}

/** Thrown to unwind a task that was converted into a playlist group. */
class PlaylistExpanded extends Error {
  constructor() {
    super('Playlist expanded');
    this.name = 'PlaylistExpanded';
  }
}

/** Parses "1,3,5-7" or yt-dlp style "2:4" item specs into a set of 1-based indexes. */
export function parseItemSpec(spec: string, count: number): Set<number> {
  const out = new Set<number>();
  for (const part of spec.split(',')) {
    const s = part.trim();
    if (!s) continue;
    const m = /^(-?\d*)\s*[-:]\s*(-?\d*)$/.exec(s);
    if (m && (m[1] !== '' || m[2] !== '')) {
      let a = m[1] === '' ? 1 : parseInt(m[1], 10);
      let b = m[2] === '' ? count : parseInt(m[2], 10);
      if (a < 0) a = count + a + 1;
      if (b < 0) b = count + b + 1;
      for (let i = Math.max(1, Math.min(a, b)); i <= Math.min(count, Math.max(a, b)); i++) out.add(i);
    } else {
      let n = parseInt(s, 10);
      if (!Number.isFinite(n)) continue;
      if (n < 0) n = count + n + 1;
      if (n >= 1 && n <= count) out.add(n);
    }
  }
  return out;
}
