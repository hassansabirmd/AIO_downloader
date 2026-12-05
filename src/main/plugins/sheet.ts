import * as fs from 'node:fs';
import * as path from 'node:path';
import { APP_NAME } from '@shared/defaults';
import type { HashAlgo, OutputFile, Settings, SheetStatus, Task } from '@shared/types';
import { formatBytes, formatSpeed, isPlainObject } from '@shared/util';
import type { ScopedLogger } from '../core/logger';
import type { CoreServices } from '../core/services';
import { groupContext, resolveScript } from './script';

export const JOURNAL_FILE = 'history.jsonl';
export const CSV_FILE = 'downloads.csv';
export const XLSX_FILE = 'downloads.xlsx';
export const HIDDEN = '(hidden)';
const STATE_FILE = '.sheet-state.json';
/** Excel limits: 32,767 characters per cell, 1,048,576 rows per sheet. */
const MAX_CELL = 32_000;
const MAX_XLSX_ROWS = 1_000_000;
const LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

export interface SheetEncryption {
  algorithm: string;
  key: string;
  iv: string;
  tag: string;
  salt: string;
  password: string;
}

/** One journal line = one spreadsheet row. */
export interface SheetRow {
  v: 1;
  /** When the row was recorded. */
  at: number;
  taskId: string;
  status: 'completed' | 'failed';
  kind: string;
  engine: string;
  url: string;
  originalName: string;
  finalName: string;
  /** Bytes, -1 when the row has no file. */
  size: number;
  savedTo: string;
  remote: string;
  addedAt: number;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  /** Average bytes per second over the task's duration. */
  speed: number;
  hashes: Partial<Record<HashAlgo, string>>;
  script: string;
  enc: SheetEncryption;
  /** Script metadata that is not shown in one of the encryption columns. */
  meta: Record<string, unknown>;
  group: string;
  error: string;
}

export type SheetCell = string | number | Date | null;

export interface SheetColumn {
  title: string;
  width: number;
  kind: 'text' | 'number' | 'date';
  /** Text that may come from a server (names, titles, error messages): neutralized in the CSV when it looks like a formula. */
  untrusted: boolean;
  value: (row: SheetRow) => string | number;
}

const text = (title: string, width: number, value: (row: SheetRow) => string, untrusted = false): SheetColumn => ({ title, width, kind: 'text', untrusted, value });
const number = (title: string, width: number, value: (row: SheetRow) => number): SheetColumn => ({ title, width, kind: 'number', untrusted: false, value });
const date = (title: string, width: number, value: (row: SheetRow) => number): SheetColumn => ({ title, width, kind: 'date', untrusted: false, value });

export const SHEET_COLUMNS: SheetColumn[] = [
  text('Task ID', 20, (r) => r.taskId),
  text('Status', 11, (r) => r.status),
  text('Kind', 8, (r) => r.kind),
  text('Engine', 8, (r) => r.engine),
  text('URL', 50, (r) => r.url, true),
  text('Original name', 36, (r) => r.originalName, true),
  text('Final name', 36, (r) => r.finalName, true),
  number('Size (bytes)', 14, (r) => r.size),
  text('Size', 11, (r) => (r.size >= 0 ? formatBytes(r.size) : '')),
  text('Saved to', 50, (r) => r.savedTo, true),
  text('Remote', 40, (r) => r.remote, true),
  date('Added', 20, (r) => r.addedAt),
  date('Started', 20, (r) => r.startedAt),
  date('Finished', 20, (r) => r.finishedAt),
  number('Duration (s)', 12, (r) => (r.startedAt > 0 ? Math.round(r.durationMs / 100) / 10 : -1)),
  text('Average speed', 14, (r) => (r.speed > 0 ? formatSpeed(r.speed) : '')),
  text('MD5', 34, (r) => r.hashes.md5 ?? ''),
  text('SHA-1', 42, (r) => r.hashes.sha1 ?? ''),
  text('SHA-256', 66, (r) => r.hashes.sha256 ?? ''),
  text('SHA-512', 66, (r) => r.hashes.sha512 ?? ''),
  text('Script', 22, (r) => r.script, true),
  text('Encryption', 14, (r) => r.enc.algorithm),
  text('Key', 66, (r) => r.enc.key),
  text('IV / nonce', 26, (r) => r.enc.iv),
  text('Auth tag', 34, (r) => r.enc.tag),
  text('Salt', 34, (r) => r.enc.salt),
  text('Password', 24, (r) => r.enc.password),
  text('Other meta (JSON)', 40, (r) => (Object.keys(r.meta).length ? JSON.stringify(r.meta) : ''), true),
  text('Group', 28, (r) => r.group, true),
  text('Error', 60, (r) => r.error, true),
];

// ---------------------------------------------------------------- pure helpers

function metaText(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function normKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

const ENC_ALIASES: [keyof SheetEncryption, string[]][] = [
  ['algorithm', ['algorithm', 'algo']],
  ['key', ['key']],
  ['iv', ['iv', 'nonce']],
  ['tag', ['tag', 'authtag']],
  ['salt', ['salt']],
  ['password', ['password', 'passphrase']],
];

/** Moves the encryption values (matched case-insensitively) out of a metadata object. */
export function splitMeta(meta: Record<string, unknown>): { enc: SheetEncryption; other: Record<string, unknown> } {
  const enc: SheetEncryption = { algorithm: '', key: '', iv: '', tag: '', salt: '', password: '' };
  const other: Record<string, unknown> = { ...meta };
  for (const [field, aliases] of ENC_ALIASES) {
    for (const alias of aliases) {
      const hit = Object.keys(other).find((k) => normKey(k) === alias);
      if (hit === undefined) continue;
      const value = metaText(other[hit]);
      if (!value) continue;
      enc[field] = value;
      delete other[hit];
      break;
    }
  }
  return { enc, other };
}

function looksSecret(key: string): boolean {
  const k = normKey(key);
  return /key|secret|pass|token|nonce|salt|credential/.test(k) || k === 'iv' || k.endsWith('tag');
}

function redactMeta(value: unknown, depth = 0): unknown {
  if (!isPlainObject(value) || depth > 4) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (looksSecret(k) && v !== '' && v !== null && v !== undefined) out[k] = HIDDEN;
    else out[k] = redactMeta(v, depth + 1);
  }
  return out;
}

/** Copy of a row with key material replaced by "(hidden)". The algorithm name stays visible. */
export function hideKeys(row: SheetRow): SheetRow {
  const hide = (v: string) => (v ? HIDDEN : '');
  return {
    ...row,
    enc: {
      algorithm: row.enc.algorithm,
      key: hide(row.enc.key),
      iv: hide(row.enc.iv),
      tag: hide(row.enc.tag),
      salt: hide(row.enc.salt),
      password: hide(row.enc.password),
    },
    meta: redactMeta(row.meta) as Record<string, unknown>,
  };
}

export interface RowContext {
  /** Name of the script assigned to the task, '' for none. */
  script: string;
  group: string;
  includeKeys: boolean;
  now?: number;
}

/** One row per output file; a failed task (or one without outputs) gets a single row without file data. */
export function buildRows(task: Task, outcome: 'completed' | 'failed', ctx: RowContext): SheetRow[] {
  const now = ctx.now ?? Date.now();
  const finishedAt = task.finishedAt || now;
  const durationMs = task.startedAt > 0 ? Math.max(0, finishedAt - task.startedAt) : 0;
  const bytes = Math.max(0, task.progress?.downloaded ?? 0);
  const { beforeDownloadDone: _done, ...taskMeta } = task.meta ?? {};
  const row = (out: OutputFile | null): SheetRow => {
    const { enc, other } = splitMeta({ ...taskMeta, ...(out?.meta ?? {}) });
    const full: SheetRow = {
      v: 1,
      at: now,
      taskId: task.id,
      status: outcome,
      kind: task.kind,
      engine: task.engine,
      url: task.url,
      originalName: out ? out.originalName || out.name : task.name,
      finalName: out?.name ?? '',
      size: out ? out.size : -1,
      savedTo: out?.savedTo ?? '',
      remote: out?.remote ?? '',
      addedAt: task.addedAt,
      startedAt: task.startedAt,
      finishedAt,
      durationMs,
      speed: durationMs > 0 ? Math.round(bytes / (durationMs / 1000)) : 0,
      hashes: { ...(out?.hashes ?? {}) },
      script: ctx.script,
      enc,
      meta: other,
      group: ctx.group,
      error: outcome === 'failed' ? task.error : '',
    };
    return ctx.includeKeys ? full : hideKeys(full);
  };
  if (outcome === 'failed' || !task.outputs.length) return [row(null)];
  return task.outputs.map((o) => row(o));
}

/** Local time as "YYYY-MM-DD HH:MM:SS"; '' for 0. */
export function formatTimestamp(ms: number): string {
  if (!ms || ms <= 0) return '';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** RFC 4180: fields with separators, quotes or line breaks are quoted, quotes are doubled. */
export function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export function csvLine(values: string[]): string {
  return `${values.map(csvField).join(',')}\r\n`;
}

/** Spreadsheet programs evaluate CSV cells that start with one of these characters. */
function neutralize(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

export function csvValues(row: SheetRow): string[] {
  return SHEET_COLUMNS.map((c) => {
    const v = c.value(row);
    if (c.kind === 'date') return formatTimestamp(v as number);
    if (c.kind === 'number') return (v as number) >= 0 ? String(v) : '';
    return c.untrusted ? neutralize(v as string) : (v as string);
  });
}

export function csvHeader(): string {
  return csvLine(SHEET_COLUMNS.map((c) => c.title));
}

export function xlsxValues(row: SheetRow): SheetCell[] {
  return SHEET_COLUMNS.map((c) => {
    const v = c.value(row);
    if (c.kind === 'date') {
      const ms = v as number;
      // exceljs stores the UTC wall clock; shift so the cell shows local time.
      return ms > 0 ? new Date(ms - new Date(ms).getTimezoneOffset() * 60_000) : null;
    }
    if (c.kind === 'number') return (v as number) >= 0 ? (v as number) : null;
    const s = v as string;
    return s.length > MAX_CELL ? `${s.slice(0, MAX_CELL)}…` : s;
  });
}

function normalizeRow(raw: unknown): SheetRow | null {
  if (!isPlainObject(raw) || typeof raw.taskId !== 'string') return null;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const n = (v: unknown, fallback = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  const enc = isPlainObject(raw.enc) ? raw.enc : {};
  return {
    v: 1,
    at: n(raw.at),
    taskId: raw.taskId,
    status: raw.status === 'failed' ? 'failed' : 'completed',
    kind: str(raw.kind),
    engine: str(raw.engine),
    url: str(raw.url),
    originalName: str(raw.originalName),
    finalName: str(raw.finalName),
    size: n(raw.size, -1),
    savedTo: str(raw.savedTo),
    remote: str(raw.remote),
    addedAt: n(raw.addedAt),
    startedAt: n(raw.startedAt),
    finishedAt: n(raw.finishedAt),
    durationMs: n(raw.durationMs),
    speed: n(raw.speed),
    hashes: isPlainObject(raw.hashes) ? (raw.hashes as Partial<Record<HashAlgo, string>>) : {},
    script: str(raw.script),
    enc: { algorithm: str(enc.algorithm), key: str(enc.key), iv: str(enc.iv), tag: str(enc.tag), salt: str(enc.salt), password: str(enc.password) },
    meta: isPlainObject(raw.meta) ? raw.meta : {},
    group: str(raw.group),
    error: str(raw.error),
  };
}

/** Parses journal text; damaged lines are skipped. */
export function parseJournal(content: string): SheetRow[] {
  const rows: SheetRow[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = normalizeRow(JSON.parse(line));
      if (row) rows.push(row);
    } catch {
      /* a torn write at the end of the file */
    }
  }
  return rows;
}

function countLines(content: string): number {
  let n = 0;
  for (const line of content.split('\n')) if (line.trim()) n++;
  return n;
}

function writeError(err: unknown, file: string): string {
  const e = err as NodeJS.ErrnoException;
  const name = path.basename(file);
  if (e?.code && LOCK_CODES.has(e.code)) return `${name} is open in another program (${e.code}); it will be updated once it is closed.`;
  return `Cannot write ${name}: ${e?.message || String(err)}`;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

/** Replaces `dest` with `tmp`; the temp file is removed when the target cannot be replaced. */
async function replaceFile(tmp: string, dest: string): Promise<void> {
  try {
    await fs.promises.rename(tmp, dest);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

// ---------------------------------------------------------------- logger

interface SyncState {
  dir: string;
  /** Rows in the journal. */
  rows: number;
  /** Journal rows contained in the CSV / XLSX file, -1 = unknown (rewrite). */
  csvRows: number;
  csvKeys: boolean;
  xlsxRows: number;
  xlsxKeys: boolean;
}

export interface SheetLoggerOptions {
  /** Resolves a parent task for the "Group" column. */
  getTask?: (id: string) => Task | undefined;
  /** Delay before the workbook is regenerated after a new row (default 1500 ms). */
  debounceMs?: number;
  /** Delay before a failed write is tried again (default 20 s). */
  retryMs?: number;
}

type SheetConfig = Settings['plugins']['sheet'];

/**
 * Spreadsheet log of finished tasks. `history.jsonl` is the append-only source of truth;
 * `downloads.csv` is appended to and `downloads.xlsx` regenerated from the journal.
 */
export class SheetLogger {
  private state: SyncState | null = null;
  /** Rows written to the journal but not yet to the CSV file. */
  private backlog: SheetRow[] = [];
  private queue: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private lastError = '';
  private lastConfig: string;
  private readonly log: ScopedLogger;
  private readonly onSettings: () => void;

  constructor(
    private readonly services: CoreServices,
    private readonly opts: SheetLoggerOptions = {},
  ) {
    this.log = services.logger.scope('sheet');
    this.lastConfig = JSON.stringify(this.config());
    this.onSettings = () => {
      const now = JSON.stringify(this.config());
      if (now === this.lastConfig) return;
      this.lastConfig = now;
      // Folder, format or key visibility changed: bring the files in line soon.
      if (this.config().enabled) this.schedule(this.opts.debounceMs ?? 1500);
    };
    services.settings.on('changed', this.onSettings);
  }

  private config(): SheetConfig {
    return this.services.settings.get().plugins.sheet;
  }

  get dir(): string {
    return this.config().dir || path.join(this.services.dataDir, 'history');
  }

  private file(name: string): string {
    return path.join(this.dir, name);
  }

  /** Loads the bookkeeping for the current folder (synchronously, once per folder). */
  private load(): SyncState {
    const dir = this.dir;
    if (this.state && this.state.dir === dir) return this.state;
    this.backlog = [];
    let rows = 0;
    try {
      rows = countLines(fs.readFileSync(path.join(dir, JOURNAL_FILE), 'utf8'));
    } catch {
      /* no journal yet */
    }
    const keys = this.config().includeKeys;
    const unknown = rows === 0 ? 0 : -1;
    const st: SyncState = { dir, rows, csvRows: unknown, csvKeys: keys, xlsxRows: unknown, xlsxKeys: keys };
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), 'utf8')) as Partial<SyncState>;
      if (typeof saved.csvRows === 'number' && saved.csvRows <= rows) st.csvRows = saved.csvRows;
      if (typeof saved.xlsxRows === 'number' && saved.xlsxRows <= rows) st.xlsxRows = saved.xlsxRows;
      if (typeof saved.csvKeys === 'boolean') st.csvKeys = saved.csvKeys;
      if (typeof saved.xlsxKeys === 'boolean') st.xlsxKeys = saved.xlsxKeys;
    } catch {
      /* first use of this folder */
    }
    this.state = st;
    return st;
  }

  private async saveState(st: SyncState): Promise<void> {
    const { csvRows, csvKeys, xlsxRows, xlsxKeys } = st;
    await fs.promises.writeFile(path.join(st.dir, STATE_FILE), JSON.stringify({ csvRows, csvKeys, xlsxRows, xlsxKeys })).catch(() => {});
  }

  private csvCurrent(st: SyncState, cfg: SheetConfig): boolean {
    return st.csvRows === st.rows && (st.rows === 0 || st.csvKeys === cfg.includeKeys);
  }

  private xlsxCurrent(st: SyncState, cfg: SheetConfig): boolean {
    return st.xlsxRows === st.rows && (st.rows === 0 || st.xlsxKeys === cfg.includeKeys);
  }

  status(): SheetStatus {
    const cfg = this.config();
    const st = this.load();
    return {
      enabled: cfg.enabled,
      dir: st.dir,
      csvPath: path.join(st.dir, CSV_FILE),
      xlsxPath: path.join(st.dir, XLSX_FILE),
      rows: st.rows,
      pending: cfg.enabled && ((cfg.csv && !this.csvCurrent(st, cfg)) || (cfg.xlsx && !this.xlsxCurrent(st, cfg))),
      lastError: this.lastError,
    };
  }

  /** Serializes file access; a failed operation does not block the following ones. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private schedule(delayMs: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().catch(() => {});
    }, delayMs);
    this.timer.unref?.();
  }

  /** Appends the rows of a finished task to the journal and updates the CSV; the workbook follows after a short delay. */
  record(task: Task, outcome: 'completed' | 'failed'): Promise<void> {
    return this.enqueue(async () => {
      const cfg = this.config();
      if (!cfg.enabled) return;
      if (outcome === 'failed' && !cfg.includeFailed) return;
      const st = this.load();
      const settings = this.services.settings.get();
      const group = groupContext(task, this.opts.getTask);
      const rows = buildRows(task, outcome, {
        script: resolveScript(settings, task)?.name ?? '',
        group: !group ? '' : task.group ? `${group.name} (${group.type})` : `${group.name || task.parentId} #${group.index + 1}`,
        includeKeys: cfg.includeKeys,
      });
      await fs.promises.mkdir(st.dir, { recursive: true });
      await fs.promises.appendFile(path.join(st.dir, JOURNAL_FILE), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
      st.rows += rows.length;
      if (cfg.csv) {
        this.backlog.push(...rows);
        const error = await this.syncCsv(st, cfg, false);
        if (error) this.fail(error);
        else if (!cfg.xlsx) this.lastError = '';
      } else this.backlog = [];
      await this.saveState(st);
      if (cfg.xlsx) this.schedule(this.opts.debounceMs ?? 1500);
    });
  }

  private fail(error: string): void {
    if (error !== this.lastError) this.log.warn(error);
    this.lastError = error;
    this.schedule(this.opts.retryMs ?? 20_000);
  }

  private async readRows(st: SyncState): Promise<SheetRow[]> {
    try {
      return parseJournal(await fs.promises.readFile(path.join(st.dir, JOURNAL_FILE), 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  /** Brings the CSV up to date; returns an error text instead of throwing so the journal stays authoritative. */
  private async syncCsv(st: SyncState, cfg: SheetConfig, force: boolean): Promise<string> {
    const file = path.join(st.dir, CSV_FILE);
    try {
      const present = await fileExists(file);
      if (!force && this.csvCurrent(st, cfg) && (present || st.rows === 0)) {
        this.backlog = [];
        return '';
      }
      const shown = (row: SheetRow) => csvLine(csvValues(cfg.includeKeys ? row : hideKeys(row)));
      const canAppend =
        !force && st.csvRows >= 0 && st.csvRows + this.backlog.length === st.rows && (st.csvRows === 0 || st.csvKeys === cfg.includeKeys) && (present || st.csvRows === 0);
      if (canAppend) {
        // The BOM makes Excel read the file as UTF-8.
        const head = present ? '' : `﻿${csvHeader()}`;
        await fs.promises.appendFile(file, head + this.backlog.map(shown).join(''));
      } else {
        const rows = await this.readRows(st);
        const tmp = `${file}.${process.pid}.tmp`;
        await fs.promises.mkdir(st.dir, { recursive: true });
        await fs.promises.writeFile(tmp, `﻿${csvHeader()}${rows.map(shown).join('')}`);
        await replaceFile(tmp, file);
      }
      st.csvRows = st.rows;
      st.csvKeys = cfg.includeKeys;
      this.backlog = [];
      return '';
    } catch (err) {
      return writeError(err, file);
    }
  }

  private async syncXlsx(st: SyncState, cfg: SheetConfig, force: boolean): Promise<string> {
    const file = path.join(st.dir, XLSX_FILE);
    try {
      const present = await fileExists(file);
      if (!force && this.xlsxCurrent(st, cfg) && (present || st.rows === 0)) return '';
      // Cheap lock test first: building the workbook is pointless while Excel holds the file.
      if (present) await (await fs.promises.open(file, 'r+')).close();
      const all = await this.readRows(st);
      const rows = all.length > MAX_XLSX_ROWS ? all.slice(all.length - MAX_XLSX_ROWS) : all;
      const mod = await import('exceljs');
      const ExcelJS = (mod as unknown as { default?: typeof mod }).default ?? mod;
      const wb = new ExcelJS.Workbook();
      wb.creator = APP_NAME;
      wb.created = new Date();
      const ws = wb.addWorksheet('Downloads', { views: [{ state: 'frozen', ySplit: 1 }] });
      ws.columns = SHEET_COLUMNS.map((c) => ({
        header: c.title,
        width: c.width,
        style: c.kind === 'date' ? { numFmt: 'yyyy-mm-dd hh:mm:ss' } : c.title === 'Size (bytes)' ? { numFmt: '#,##0' } : {},
      }));
      ws.getRow(1).font = { bold: true };
      for (const row of rows) ws.addRow(xlsxValues(cfg.includeKeys ? row : hideKeys(row)));
      ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: rows.length + 1, column: SHEET_COLUMNS.length } };
      await fs.promises.mkdir(st.dir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await wb.xlsx.writeFile(tmp);
      // Excel keeps an open workbook locked; the rename then fails and the previous file stays intact.
      await replaceFile(tmp, file);
      st.xlsxRows = st.rows;
      st.xlsxKeys = cfg.includeKeys;
      return '';
    } catch (err) {
      return writeError(err, file);
    }
  }

  private async syncAll(force: boolean): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const cfg = this.config();
    if (!cfg.enabled && !force) return;
    const st = this.load();
    const errors: string[] = [];
    if (cfg.csv) errors.push(await this.syncCsv(st, cfg, force));
    if (cfg.xlsx) errors.push(await this.syncXlsx(st, cfg, force));
    const error = errors.filter(Boolean).join(' ');
    // Cleared before the state is saved: status() must not report "nothing pending" together
    // with the error of the attempt before.
    if (!error) this.lastError = '';
    await this.saveState(st);
    if (error) this.fail(error);
  }

  /** Writes everything that is pending now. Lock errors do not reject; they show up in status(). */
  flush(): Promise<void> {
    return this.enqueue(() => this.syncAll(false));
  }

  /** Regenerates the CSV and the workbook from the journal. */
  async rebuild(): Promise<SheetStatus> {
    await this.enqueue(async () => {
      this.backlog = [];
      await fs.promises.mkdir(this.load().dir, { recursive: true });
      await this.syncAll(true);
    });
    return this.status();
  }

  /** Stops timers and the settings listener (pending rows remain in the journal). */
  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.services.settings.off('changed', this.onSettings);
  }
}
