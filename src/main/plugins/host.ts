import * as fs from 'node:fs';
import * as path from 'node:path';
import type { OutputFile, ScriptDef, Task } from '@shared/types';
import { dateVars, renderTemplate, sanitizeFileName, sanitizeRelDir } from '@shared/util';
import type { CoreServices, PipelinePlugins, RunContext } from '../core/services';
import { joinRemotePath, RcloneService } from './rclone';
import {
  buildScriptRequest,
  groupContext,
  parseBeforeDownloadResult,
  parseTransformResult,
  pathKey,
  resolveScript,
  resolveTransformOutputs,
  ScriptRunner,
  type ScriptDestination,
  type ScriptHook,
} from './script';
import { SheetLogger } from './sheet';

export interface PluginHostOptions {
  /** Absolute path of resources/script-runner.cjs (must be a real file, not inside an asar archive). */
  runnerPath: string;
  /** Node-compatible executable for JS scripts; defaults to process.execPath. */
  nodePath?: string;
  appVersion?: string;
  /** Looks up a task by id. Optional: gives scripts and the spreadsheet the name and size of a task's group. */
  getTask?: (id: string) => Task | undefined;
}

/** Per-task scratch folder for scripts, inside the task's temp folder so the pipeline cleans it up. */
const SCRATCH_DIR = '.aio-script';
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** The three post-processing plugins behind the pipeline hooks: user scripts, rclone upload, spreadsheet log. */
export class PluginHost implements PipelinePlugins {
  readonly scripts: ScriptRunner;
  readonly rclone: RcloneService;
  readonly sheet: SheetLogger;

  constructor(
    private readonly services: CoreServices,
    private readonly opts: PluginHostOptions,
  ) {
    this.scripts = new ScriptRunner({ runnerPath: opts.runnerPath, nodePath: opts.nodePath, appVersion: opts.appVersion });
    this.rclone = new RcloneService(services);
    this.sheet = new SheetLogger(services, { getTask: opts.getTask });
  }

  private get settings() {
    return this.services.settings.get();
  }

  /** The script that applies to a task, or null (plugin disabled, no script selected, or the script is gone). */
  scriptFor(task: Task): ScriptDef | null {
    return resolveScript(this.settings, task);
  }

  /** Id of a selected script that is no longer defined, '' otherwise. */
  private missingScript(task: Task): string {
    const cfg = this.settings.plugins.script;
    if (!cfg.enabled) return '';
    const id = task.post.scriptId === 'default' ? cfg.defaultScriptId : task.post.scriptId;
    return id && !cfg.scripts.some((s) => s.id === id) ? id : '';
  }

  /**
   * Like scriptFor, but a dangling script id is an error: silently storing or uploading files
   * that were meant to be processed (encrypted) first is worse than a failed task.
   */
  private requireScript(task: Task): ScriptDef | null {
    const missing = this.missingScript(task);
    if (missing) {
      throw new Error(`The script selected for this task ("${missing}") no longer exists. Choose another script or "none" (Settings → Plugins → Scripts).`);
    }
    return this.scriptFor(task);
  }

  private remoteDir(task: Task): string {
    let host = '';
    try {
      host = new URL(task.url).hostname;
    } catch {
      /* not a URL with a host (magnet link etc.) */
    }
    return renderTemplate(task.post.remotePath, { name: sanitizeFileName(task.name), kind: task.kind, id: task.id, host, ...dateVars() });
  }

  private destination(task: Task): ScriptDestination {
    const s = this.settings;
    return {
      mode: s.plugins.rclone.enabled ? task.post.destination : 'local',
      localDir: task.saveDir || s.general.downloadDir,
      subDir: task.subDir,
      remote: task.post.remote,
      remotePath: this.remoteDir(task),
    };
  }

  private async scratchDir(run: RunContext): Promise<string> {
    // A download may itself be called ".aio-script"; never treat such a file as the scratch folder.
    for (let i = 0; ; i++) {
      const dir = path.join(run.workDir, i ? `${SCRATCH_DIR}-${i}` : SCRATCH_DIR);
      const st = await fs.promises.stat(dir).catch(() => null);
      if (!st || st.isDirectory()) return dir;
    }
  }

  private async runHook(hook: ScriptHook, def: ScriptDef, task: Task, run: RunContext, files: OutputFile[], workDir: string): Promise<Record<string, unknown>> {
    const s = this.settings;
    const profileUa = task.request.profileId ? this.services.cookies.userAgent(task.request.profileId) : '';
    const request = buildScriptRequest({
      hook,
      def,
      task,
      files,
      workDir,
      destination: this.destination(task),
      group: groupContext(task, this.opts.getTask),
      userAgent: task.request.userAgent || profileUa || s.network.userAgent,
      appVersion: this.scripts.appVersion,
    });
    run.log.info(`script "${def.name}": running ${hook}`);
    run.command(this.scripts.commandFor(def).display);
    const out = await this.scripts.run(def, request, {
      signal: run.signal,
      onLog: (level, message) => run.log.log(level, `script: ${message}`),
      // Before the download the progress bar belongs to the engine.
      onProgress: hook === 'transform' ? (fraction, message) => run.progress(message ? { fraction, message } : { fraction }) : undefined,
    });
    return out.result;
  }

  async beforeDownload(task: Task, run: RunContext): Promise<void> {
    const def = this.requireScript(task);
    if (!def) return;
    const result = parseBeforeDownloadResult(await this.runHook('beforeDownload', def, task, run, [], await this.scratchDir(run)));
    if (result.skip) throw new Error(`Skipped by script: ${result.reason?.trim() || 'no reason given'}`);

    // Parts are joined or extracted under their original names and stored through the group.
    const isPart = !!task.parentId && groupContext(task, this.opts.getTask)?.type === 'multipart';
    if (result.name?.trim()) {
      if (isPart) run.log.info('script: "name" is ignored for a part of a multi-part download');
      else {
        const name = sanitizeFileName(result.name);
        task.file.fileName = name;
        run.setName(name);
        run.log.info(`script: name set to "${name}"`);
      }
    }
    if (result.dir?.trim()) {
      if (isPart) run.log.info('script: "dir" is ignored for a part of a multi-part download');
      else {
        task.subDir = sanitizeRelDir(`${task.subDir}/${result.dir}`);
        run.log.info(`script: sub folder set to "${task.subDir}"`);
      }
    }
    for (const [name, value] of Object.entries(result.headers ?? {})) {
      if (!HEADER_NAME.test(name) || /[\r\n]/.test(value)) {
        run.log.warn(`script: ignoring invalid header "${name}"`);
        continue;
      }
      const existing = task.request.headers.find((h) => h.name.trim().toLowerCase() === name.toLowerCase());
      if (existing) Object.assign(existing, { value, enabled: true });
      else task.request.headers.push({ name, value, enabled: true });
    }
    if (result.meta) Object.assign(task.meta, result.meta);
  }

  hasTransform(task: Task): boolean {
    return !!this.scriptFor(task) || !!this.missingScript(task);
  }

  async transform(task: Task, run: RunContext): Promise<OutputFile[]> {
    const def = this.requireScript(task);
    if (!def) return task.outputs;
    const inputs = task.outputs;
    const scratch = await this.scratchDir(run);
    const scratchKey = pathKey(scratch);
    // Remove what a failed earlier attempt left behind, unless current inputs live there.
    if (!inputs.some((f) => pathKey(f.path).startsWith(scratchKey))) await fs.promises.rm(scratch, { recursive: true, force: true });
    run.progress({ fraction: -1, message: `Running ${def.name}` });

    const result = parseTransformResult(await this.runHook('transform', def, task, run, inputs, scratch));
    const outputs = await resolveTransformOutputs(inputs, result, { baseDir: scratch, allowedRoots: [run.workDir] });
    if (result.meta) Object.assign(task.meta, result.meta);
    if (!result.files) {
      run.log.info('script: files unchanged');
      return outputs;
    }
    if (result.deleteInputs) {
      const kept = new Set(outputs.map((o) => pathKey(o.path)));
      for (const f of inputs) {
        if (!kept.has(pathKey(f.path))) await fs.promises.rm(f.path, { force: true }).catch(() => {});
      }
    }
    if (!outputs.length) run.log.warn('script: returned an empty file list, nothing will be stored');
    else run.log.info(`script: ${inputs.length} input file(s) → ${outputs.map((o) => [o.dir, o.name].filter(Boolean).join('/')).join(', ')}`);
    return outputs;
  }

  async upload(task: Task, file: OutputFile, run: RunContext, onFraction: (f: number, message: string) => void): Promise<string> {
    const rc = this.settings.plugins.rclone;
    const remotePath = joinRemotePath(this.remoteDir(task), sanitizeRelDir(file.dir), sanitizeFileName(file.name));
    return this.rclone.upload(file.path, task.post.remote, remotePath, {
      signal: run.signal,
      onFraction,
      log: run.log,
      extraFlags: rc.extraFlags,
      bwlimit: rc.bwlimit,
      onCommand: (line) => run.command(line),
    });
  }

  shouldRecord(task: Task): boolean {
    return this.settings.plugins.sheet.enabled && !!task.post.log;
  }

  record(task: Task, outcome: 'completed' | 'failed'): Promise<void> {
    return this.sheet.record(task, outcome);
  }

  /** Writes pending spreadsheet rows and stops background timers; call before the app exits. */
  async dispose(): Promise<void> {
    await this.sheet.flush().catch(() => {});
    this.sheet.dispose();
  }
}
