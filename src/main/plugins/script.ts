import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { APP_NAME } from '@shared/defaults';
import type { EngineId, HashAlgo, LogLevel, LogLine, OutputFile, ScriptDef, ScriptTestResult, Settings, Task, TaskKind } from '@shared/types';
import { isPlainObject, quoteArgs, sanitizeFileName, sanitizeRelDir, splitArgs } from '@shared/util';
import { runProcess, type RunResult } from '../core/proc';

export const SCRIPT_PROTOCOL = 1;

export type ScriptHook = 'beforeDownload' | 'transform';

export interface ScriptFileInfo {
  path: string;
  name: string;
  dir: string;
  size: number;
  hashes: Partial<Record<HashAlgo, string>>;
}

export interface ScriptGroupInfo {
  type: 'multipart' | 'playlist' | 'folder';
  /** 0-based position inside the group (0 for the group itself). */
  index: number;
  /** Number of members, 0 when unknown. */
  count: number;
  name: string;
}

export interface ScriptDestination {
  mode: 'local' | 'remote' | 'both';
  localDir: string;
  subDir: string;
  remote: string;
  remotePath: string;
}

/** The JSON document a script receives on stdin. */
export interface ScriptRequest {
  protocol: 1;
  hook: ScriptHook;
  task: {
    id: string;
    url: string;
    kind: TaskKind;
    engine: EngineId;
    name: string;
    addedAt: number;
    meta: Record<string, unknown>;
    group: ScriptGroupInfo | null;
    media: { title: string } | null;
    request: { method: string; referer: string; userAgent: string };
  };
  files: ScriptFileInfo[];
  destination: ScriptDestination;
  workDir: string;
  params: Record<string, string>;
  app: { name: string; version: string };
}

export interface BeforeDownloadResult {
  name?: string;
  dir?: string;
  headers?: Record<string, string>;
  meta?: Record<string, unknown>;
  skip?: boolean;
  reason?: string;
}

export interface TransformResultFile {
  path: string;
  name?: string;
  dir?: string;
  /** Path of the input file this output was derived from (keeps its original name in the log). */
  source?: string;
  meta?: Record<string, unknown>;
}

export interface TransformResult {
  files?: TransformResultFile[];
  deleteInputs?: boolean;
  meta?: Record<string, unknown>;
}

export type ProtocolMessage =
  | { type: 'log'; level: LogLevel; message: string }
  | { type: 'progress'; value: number; message: string }
  | { type: 'error'; message: string; stack: string }
  | { type: 'result'; result: Record<string, unknown> };

export interface ScriptRunOptions {
  signal?: AbortSignal;
  onLog?: (level: LogLevel, message: string) => void;
  onProgress?: (fraction: number, message: string) => void;
}

export interface ScriptRunOutput {
  result: Record<string, unknown>;
  exitCode: number;
  commandLine: string;
}

export interface ScriptRunnerOptions {
  /** Absolute path of resources/script-runner.cjs. */
  runnerPath: string;
  /** Node-compatible executable for JS mode; defaults to process.execPath (Electron with ELECTRON_RUN_AS_NODE). */
  nodePath?: string;
  appVersion?: string;
}

export class ScriptError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly commandLine: string,
    readonly timedOut = false,
  ) {
    super(message);
    this.name = 'ScriptError';
  }
}

const LEVELS: ReadonlySet<string> = new Set(['trace', 'debug', 'info', 'warn', 'error']);

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function scriptLabel(def: ScriptDef): string {
  return def.name || def.id || 'script';
}

/** The script a task uses, or null. `'default'` follows the plugin's default script. */
export function resolveScript(settings: Settings, task: Task): ScriptDef | null {
  const cfg = settings.plugins.script;
  if (!cfg.enabled) return null;
  const id = task.post.scriptId === 'default' ? cfg.defaultScriptId : task.post.scriptId;
  if (!id) return null;
  return cfg.scripts.find((s) => s.id === id) ?? null;
}

/** Group membership of a task as scripts and the spreadsheet see it. */
export function groupContext(task: Task, getTask?: (id: string) => Task | undefined): ScriptGroupInfo | null {
  if (task.group) return { type: task.group.type, index: 0, count: task.group.childIds.length, name: task.name };
  if (!task.parentId) return null;
  const parent = getTask?.(task.parentId);
  return {
    // Without access to the parent the type follows from how groups are built: parts are files, playlist entries are media.
    type: parent?.group?.type ?? (task.kind === 'media' ? 'playlist' : 'multipart'),
    index: task.partIndex,
    count: parent?.group?.childIds.length ?? 0,
    name: parent?.name ?? '',
  };
}

export interface ScriptRequestInput {
  hook: ScriptHook;
  def: ScriptDef;
  task: Task;
  files: OutputFile[];
  workDir: string;
  destination: ScriptDestination;
  group: ScriptGroupInfo | null;
  /** Effective user agent (task value or the global default). */
  userAgent: string;
  appVersion: string;
}

export function buildScriptRequest(input: ScriptRequestInput): ScriptRequest {
  const { task } = input;
  // beforeDownloadDone is the pipeline's own bookkeeping, not script data.
  const { beforeDownloadDone: _done, ...meta } = task.meta ?? {};
  return {
    protocol: SCRIPT_PROTOCOL,
    hook: input.hook,
    task: {
      id: task.id,
      url: task.url,
      kind: task.kind,
      engine: task.engine,
      name: task.name,
      addedAt: task.addedAt,
      meta,
      group: input.group,
      media: task.media || task.kind === 'media' ? { title: task.probe?.title || task.name } : null,
      request: { method: task.request.method || 'GET', referer: task.request.referer, userAgent: input.userAgent },
    },
    files: input.files.map((f) => ({ path: f.path, name: f.name, dir: f.dir, size: f.size, hashes: { ...f.hashes } })),
    destination: input.destination,
    workDir: input.workDir,
    params: { ...(input.def.params ?? {}) },
    app: { name: APP_NAME, version: input.appVersion },
  };
}

/** Interprets one stdout line of a script. Anything that is not a protocol message is a log line. */
export function parseProtocolLine(line: string): ProtocolMessage {
  const text = line.trim();
  if (text.startsWith('{')) {
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      msg = null;
    }
    if (isPlainObject(msg)) {
      const message = msg.message === undefined || msg.message === null ? '' : String(msg.message);
      switch (msg.type) {
        case 'log': {
          const level = typeof msg.level === 'string' && LEVELS.has(msg.level) ? (msg.level as LogLevel) : 'info';
          return { type: 'log', level, message };
        }
        case 'progress': {
          const value = typeof msg.value === 'number' && Number.isFinite(msg.value) ? Math.max(0, Math.min(1, msg.value)) : -1;
          return { type: 'progress', value, message };
        }
        case 'error':
          return { type: 'error', message: message || 'Script reported an error', stack: typeof msg.stack === 'string' ? msg.stack : '' };
        case 'result': {
          const { type: _type, ...result } = msg;
          return { type: 'result', result };
        }
        default:
          break;
      }
    }
  }
  return { type: 'log', level: 'info', message: line };
}

function optionalString(raw: Record<string, unknown>, key: string, hook: ScriptHook): string | undefined {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v !== 'string') throw new Error(`Script result (${hook}): "${key}" must be a string`);
  return v;
}

function optionalObject(raw: Record<string, unknown>, key: string, hook: ScriptHook): Record<string, unknown> | undefined {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  if (!isPlainObject(v)) throw new Error(`Script result (${hook}): "${key}" must be an object`);
  return v;
}

/** Validates the result of a beforeDownload hook. Unknown keys are ignored. */
export function parseBeforeDownloadResult(raw: Record<string, unknown>): BeforeDownloadResult {
  const hook: ScriptHook = 'beforeDownload';
  const out: BeforeDownloadResult = {};
  const name = optionalString(raw, 'name', hook);
  if (name !== undefined) out.name = name;
  const dir = optionalString(raw, 'dir', hook);
  if (dir !== undefined) out.dir = dir;
  const headers = optionalObject(raw, 'headers', hook);
  if (headers) {
    out.headers = {};
    for (const [k, v] of Object.entries(headers)) {
      if (typeof v !== 'string' && typeof v !== 'number') throw new Error(`Script result (${hook}): header "${k}" must be a string`);
      out.headers[k] = String(v);
    }
  }
  const meta = optionalObject(raw, 'meta', hook);
  if (meta) out.meta = meta;
  if (raw.skip) out.skip = true;
  const reason = optionalString(raw, 'reason', hook);
  if (reason !== undefined) out.reason = reason;
  return out;
}

/** Validates the result of a transform hook. Unknown keys are ignored. */
export function parseTransformResult(raw: Record<string, unknown>): TransformResult {
  const hook: ScriptHook = 'transform';
  const out: TransformResult = {};
  if (raw.files !== undefined && raw.files !== null) {
    if (!Array.isArray(raw.files)) throw new Error(`Script result (${hook}): "files" must be an array`);
    out.files = raw.files.map((entry: unknown, i: number) => {
      if (!isPlainObject(entry)) throw new Error(`Script result (${hook}): files[${i}] must be an object`);
      if (typeof entry.path !== 'string' || !entry.path) throw new Error(`Script result (${hook}): files[${i}].path must be a non-empty string`);
      const file: TransformResultFile = { path: entry.path };
      const name = optionalString(entry, 'name', hook);
      if (name !== undefined) file.name = name;
      const dir = optionalString(entry, 'dir', hook);
      if (dir !== undefined) file.dir = dir;
      const source = optionalString(entry, 'source', hook);
      if (source !== undefined) file.source = source;
      const meta = optionalObject(entry, 'meta', hook);
      if (meta) file.meta = meta;
      return file;
    });
  }
  if (raw.deleteInputs) out.deleteInputs = true;
  const meta = optionalObject(raw, 'meta', hook);
  if (meta) out.meta = meta;
  return out;
}

/** Comparable form of a path: absolute, and case-folded where the file system is case-insensitive. */
export function pathKey(p: string): string {
  const full = path.resolve(p);
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

function isInside(child: string, root: string): boolean {
  const rel = path.relative(pathKey(root), pathKey(child));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export interface ResolveOutputsOptions {
  /** Relative paths in the result are resolved against this folder (the script's working directory). */
  baseDir: string;
  /** New files must lie below one of these folders; the inputs themselves are always accepted. */
  allowedRoots: string[];
}

/**
 * Turns the `files` of a transform result into the task's new output list.
 * Every path must be an existing regular file. A file whose path is unchanged keeps its hashes
 * and metadata; a new file starts clean and only inherits the original name of its source.
 */
export async function resolveTransformOutputs(inputs: OutputFile[], result: TransformResult, opts: ResolveOutputsOptions): Promise<OutputFile[]> {
  if (!result.files) return inputs;
  const byPath = new Map(inputs.map((f) => [pathKey(f.path), f]));
  const seen = new Set<string>();
  const outputs: OutputFile[] = [];
  for (const f of result.files) {
    const full = path.resolve(opts.baseDir, f.path);
    const key = pathKey(full);
    if (seen.has(key)) throw new Error(`Script returned the same file twice: ${full}`);
    seen.add(key);
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(full);
    } catch {
      throw new Error(`Script returned a file that does not exist: ${full}`);
    }
    if (!st.isFile()) throw new Error(`Script returned a path that is not a file: ${full}`);
    const same = byPath.get(key);
    // The store stage moves (and for remote-only tasks deletes) every output, so unrelated files must not get in.
    if (!same && !opts.allowedRoots.some((root) => isInside(full, root))) {
      throw new Error(`Script returned a file outside the task's work folder: ${full} (write new files to workDir)`);
    }
    let source = same;
    if (!source && f.source) {
      source = byPath.get(pathKey(path.resolve(opts.baseDir, f.source)));
      if (!source) throw new Error(`Script result: "source" is not one of the input files: ${f.source}`);
    }
    if (!source && inputs.length === 1) source = inputs[0];
    const name = sanitizeFileName(f.name ?? (same ? same.name : path.basename(full)));
    const dir = sanitizeRelDir(f.dir ?? source?.dir ?? '');
    if (same) {
      outputs.push({ ...same, name, dir, size: st.size, meta: { ...same.meta, ...(f.meta ?? {}) } });
    } else {
      outputs.push({
        path: full,
        name,
        dir,
        size: st.size,
        hashes: {},
        meta: { ...(f.meta ?? {}) },
        savedTo: '',
        remote: '',
        originalName: source?.originalName || source?.name || name,
      });
    }
  }
  return outputs;
}

/** Runs user scripts out of process, one process per hook call. */
export class ScriptRunner {
  constructor(private readonly opts: ScriptRunnerOptions) {}

  get appVersion(): string {
    return this.opts.appVersion || '0.0.0';
  }

  /** The process a script definition starts. */
  commandFor(def: ScriptDef): { command: string; args: string[]; shell: boolean; display: string } {
    const target = (def.target || '').trim();
    if (def.mode === 'js') {
      if (!target) throw new Error(`Script "${scriptLabel(def)}" has no file selected`);
      const node = this.opts.nodePath || process.execPath;
      const args = [this.opts.runnerPath, path.resolve(target)];
      return { command: node, args, shell: false, display: quoteArgs([node, ...args]) };
    }
    if (!target) throw new Error(`Script "${scriptLabel(def)}" has an empty command line`);
    if (def.useShell) return { command: target, args: [], shell: true, display: target };
    const argv = splitArgs(target);
    return { command: argv[0], args: argv.slice(1), shell: false, display: quoteArgs(argv) };
  }

  /**
   * Starts the script, sends the request on stdin and collects the result line.
   * Rejects with a ScriptError on timeout, a non-zero exit code or a missing result,
   * and with the abort reason when the signal fires (the process tree is killed in both cases).
   */
  async run(def: ScriptDef, request: ScriptRequest, opts: ScriptRunOptions = {}): Promise<ScriptRunOutput> {
    const label = scriptLabel(def);
    const cmd = this.commandFor(def);
    await fs.promises.mkdir(request.workDir, { recursive: true });

    const env: NodeJS.ProcessEnv = { ...process.env, AIO_HOOK: request.hook, AIO_WORK_DIR: request.workDir };
    if (def.mode === 'js') env.ELECTRON_RUN_AS_NODE = '1';
    // Python defaults to the ANSI code page for piped stdio on Windows; the protocol is UTF-8.
    else if (!env.PYTHONIOENCODING) env.PYTHONIOENCODING = 'utf-8';

    // Collected in an object: assignments made inside the callbacks are invisible to control-flow narrowing.
    const seen: { result: Record<string, unknown> | null; error: string; stderr: string; log: string } = { result: null, error: '', stderr: '', log: '' };
    let r: RunResult;
    try {
      r = await runProcess(cmd.command, cmd.args, {
        cwd: request.workDir,
        env,
        shell: cmd.shell,
        signal: opts.signal,
        stdin: `${JSON.stringify(request)}\n`,
        timeoutMs: def.timeoutSec > 0 ? def.timeoutSec * 1000 : undefined,
        onStdout: (line) => {
          const msg = parseProtocolLine(line);
          if (msg.type === 'result') seen.result = msg.result;
          else if (msg.type === 'progress') opts.onProgress?.(msg.value, msg.message);
          else if (msg.type === 'error') {
            seen.error = msg.message;
            opts.onLog?.('error', msg.message);
            if (msg.stack) opts.onLog?.('debug', msg.stack);
          } else {
            if (msg.level === 'error') seen.error = msg.message;
            seen.log = msg.message;
            opts.onLog?.(msg.level, msg.message);
          }
        },
        onStderr: (line) => {
          seen.stderr = line;
          opts.onLog?.('warn', line);
        },
      });
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      throw new ScriptError(`Cannot start script "${label}": ${errorMessage(err)}`, -1, cmd.display);
    }

    if (r.timedOut) {
      throw new ScriptError(`Script "${label}" timed out after ${def.timeoutSec} s and was stopped`, r.code, cmd.display, true);
    }
    if (r.code !== 0) {
      // Node appends a require stack to load errors; the first line says what went wrong.
      const detail = (seen.error || seen.stderr || seen.log || 'no output').split(/\r?\n/)[0].slice(0, 500);
      throw new ScriptError(`Script "${label}" failed with exit code ${r.code}: ${detail}`, r.code, cmd.display);
    }
    if (!seen.result) {
      throw new ScriptError(`Script "${label}" exited without a result line ({"type":"result"})`, r.code, cmd.display);
    }
    return { result: seen.result, exitCode: r.code, commandLine: cmd.display };
  }

  /**
   * Dry run for the Script Tester: runs one hook against a copy of `samplePath` (or a generated
   * file when it is empty) inside `workDir`. The original file is never read by the script.
   */
  async test(def: ScriptDef, hook: ScriptHook, samplePath: string, workDir: string): Promise<ScriptTestResult> {
    const started = Date.now();
    const log: LogLine[] = [];
    const add = (level: LogLevel, message: string) => log.push({ at: Date.now(), level, scope: 'script', message });
    let commandLine = '';
    const done = (ok: boolean, error: string, exitCode: number, result: unknown): ScriptTestResult => ({
      ok,
      error,
      exitCode,
      durationMs: Date.now() - started,
      log,
      result,
      commandLine,
    });

    try {
      commandLine = this.commandFor(def).display;
      const inputDir = path.join(workDir, 'input');
      const scratch = path.join(workDir, 'work');
      await fs.promises.mkdir(inputDir, { recursive: true });
      await fs.promises.mkdir(scratch, { recursive: true });

      const name = sanitizeFileName(samplePath ? path.basename(samplePath) : 'sample.bin', 'sample.bin');
      const sample = path.join(inputDir, name);
      if (samplePath) await fs.promises.copyFile(samplePath, sample);
      else await fs.promises.writeFile(sample, crypto.randomBytes(256 * 1024));
      const size = (await fs.promises.stat(sample)).size;
      add('info', `sample file: ${sample} (${size} bytes)`);

      const input: OutputFile = { path: sample, name, dir: '', size, hashes: {}, meta: {}, savedTo: '', remote: '', originalName: name };
      const request: ScriptRequest = {
        protocol: SCRIPT_PROTOCOL,
        hook,
        task: {
          id: 't_scripttest',
          url: `https://example.com/downloads/${encodeURIComponent(name)}`,
          kind: 'file',
          engine: 'http',
          name,
          addedAt: started,
          meta: {},
          group: null,
          media: null,
          request: { method: 'GET', referer: '', userAgent: `${APP_NAME} script test` },
        },
        files: hook === 'transform' ? [{ path: sample, name, dir: '', size, hashes: {} }] : [],
        destination: { mode: 'local', localDir: path.join(workDir, 'downloads'), subDir: '', remote: '', remotePath: '' },
        workDir: scratch,
        params: { ...(def.params ?? {}) },
        app: { name: APP_NAME, version: this.appVersion },
      };

      let lastPercent = -100;
      const out = await this.run(def, request, {
        onLog: add,
        onProgress: (fraction, message) => {
          const percent = Math.round(fraction * 100);
          if (fraction >= 0 && Math.abs(percent - lastPercent) < 10 && percent !== 100) return;
          lastPercent = percent;
          add('debug', `progress ${fraction < 0 ? '…' : `${percent}%`}${message ? ` ${message}` : ''}`);
        },
      });

      try {
        if (hook === 'beforeDownload') parseBeforeDownloadResult(out.result);
        else {
          const outputs = await resolveTransformOutputs([input], parseTransformResult(out.result), { baseDir: scratch, allowedRoots: [workDir] });
          for (const o of outputs) add('info', `output: ${[o.dir, o.name].filter(Boolean).join('/')} (${o.size} bytes) ← ${o.path}`);
        }
      } catch (err) {
        return done(false, errorMessage(err), out.exitCode, out.result);
      }
      return done(true, '', out.exitCode, out.result);
    } catch (err) {
      return done(false, errorMessage(err), err instanceof ScriptError ? err.exitCode : -1, null);
    }
  }
}
