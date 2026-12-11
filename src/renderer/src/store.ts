import { create } from 'zustand';
import type { BinaryStatus, BrowserProfile, CurlParseResult, GlobalStats, Settings, SitePreset, Task, UpdateStatus } from '@shared/types';

export type PageId =
  | 'downloads'
  | 'settings'
  | 'profiles'
  | 'presets'
  | 'plugins'
  | 'scripts'
  | 'scheduler'
  | 'binaries'
  | 'debug'
  | 'help';

export type FilterId = 'all' | 'active' | 'waiting' | 'completed' | 'failed';

export type DialogState =
  | null
  | { type: 'add-links'; prefill?: CurlParseResult; text?: string }
  | { type: 'add-media'; text?: string }
  | { type: 'add-multipart' }
  | { type: 'add-folder'; url?: string }
  | { type: 'curl' }
  | { type: 'about' }
  | { type: 'update' }
  | { type: 'remove'; ids: string[] }
  | { type: 'edit'; ids: string[] };

export interface AppState {
  ready: boolean;
  tasks: Record<string, Task>;
  stats: GlobalStats | null;
  settings: Settings | null;
  profiles: BrowserProfile[];
  presets: SitePreset[];
  binaries: BinaryStatus[];
  selection: string[];
  anchor: string | null;
  expanded: Record<string, boolean>;
  page: PageId;
  pageArg: string;
  filter: FilterId;
  search: string;
  dialog: DialogState;
  update: UpdateStatus | null;
  countdown: { action: string; secondsLeft: number } | null;

  upsertTasks(tasks: Task[]): void;
  removeTasks(ids: string[]): void;
  setTasks(tasks: Task[]): void;
  setSelection(ids: string[], anchor?: string | null): void;
  toggleExpanded(id: string): void;
  setPage(page: PageId, arg?: string): void;
  openDialog(dialog: DialogState): void;
  set(patch: Partial<AppState>): void;
}

export const useApp = create<AppState>((set) => ({
  ready: false,
  tasks: {},
  stats: null,
  settings: null,
  profiles: [],
  presets: [],
  binaries: [],
  selection: [],
  anchor: null,
  expanded: {},
  page: 'downloads',
  pageArg: '',
  filter: 'all',
  search: '',
  dialog: null,
  update: null,
  countdown: null,

  upsertTasks: (list) =>
    set((s) => {
      const tasks = { ...s.tasks };
      for (const t of list) tasks[t.id] = t;
      return { tasks };
    }),
  removeTasks: (ids) =>
    set((s) => {
      const tasks = { ...s.tasks };
      for (const id of ids) delete tasks[id];
      const gone = new Set(ids);
      return { tasks, selection: s.selection.filter((id) => !gone.has(id)) };
    }),
  setTasks: (list) => set({ tasks: Object.fromEntries(list.map((t) => [t.id, t])) }),
  setSelection: (ids, anchor) => set((s) => ({ selection: ids, anchor: anchor === undefined ? s.anchor : anchor })),
  toggleExpanded: (id) => set((s) => ({ expanded: { ...s.expanded, [id]: !s.expanded[id] } })),
  setPage: (page, arg = '') => set({ page, pageArg: arg }),
  openDialog: (dialog) => set({ dialog }),
  set: (patch) => set(patch),
}));

export interface Row {
  task: Task;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
}

const ACTIVE = new Set(['running', 'queued']);
const WAITING = new Set(['held', 'paused']);

function matchesFilter(t: Task, filter: FilterId): boolean {
  switch (filter) {
    case 'active':
      return ACTIVE.has(t.status);
    case 'waiting':
      return WAITING.has(t.status);
    case 'completed':
      return t.status === 'completed';
    case 'failed':
      return t.status === 'failed' || t.status === 'canceled';
    default:
      return true;
  }
}

/** Flattens the task map into the visible rows: top-level tasks in queue order, children under expanded groups. */
export function buildRows(tasks: Record<string, Task>, filter: FilterId, search: string, expanded: Record<string, boolean>): Row[] {
  const all = Object.values(tasks).sort((a, b) => a.order - b.order);
  const q = search.trim().toLowerCase();
  const rows: Row[] = [];
  for (const t of all) {
    if (t.parentId && tasks[t.parentId]) continue;
    const kids = t.group ? t.group.childIds.map((id) => tasks[id]).filter(Boolean) : [];
    const selfMatch = matchesFilter(t, filter) && (!q || t.name.toLowerCase().includes(q) || t.url.toLowerCase().includes(q));
    const kidMatches = kids.filter((k) => matchesFilter(k, filter) && (!q || k.name.toLowerCase().includes(q) || k.url.toLowerCase().includes(q)));
    if (!selfMatch && !kidMatches.length) continue;
    const isOpen = !!expanded[t.id];
    rows.push({ task: t, depth: 0, hasChildren: kids.length > 0, expanded: isOpen });
    if (isOpen) {
      const shown = filter === 'all' && !q ? kids : kidMatches;
      for (const k of [...shown].sort((a, b) => a.partIndex - b.partIndex)) rows.push({ task: k, depth: 1, hasChildren: false, expanded: false });
    }
  }
  return rows;
}

export function countByFilter(tasks: Record<string, Task>): Record<FilterId, number> {
  const out: Record<FilterId, number> = { all: 0, active: 0, waiting: 0, completed: 0, failed: 0 };
  for (const t of Object.values(tasks)) {
    if (t.parentId && tasks[t.parentId]) continue;
    out.all++;
    if (ACTIVE.has(t.status)) out.active++;
    else if (WAITING.has(t.status)) out.waiting++;
    else if (t.status === 'completed') out.completed++;
    else if (t.status === 'failed' || t.status === 'canceled') out.failed++;
  }
  return out;
}
