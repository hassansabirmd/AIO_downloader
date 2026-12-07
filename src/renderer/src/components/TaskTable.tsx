import { useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { Menu, MenuDivider, MenuItem, MenuList, MenuPopover, Spinner, Tooltip } from '@fluentui/react-components';
import {
  ArrowDownRegular,
  ArrowSyncRegular,
  ArrowUpRegular,
  ChevronDownRegular,
  ChevronRightRegular,
  ClipboardCodeRegular,
  CopyRegular,
  DeleteRegular,
  DismissCircleRegular,
  EditRegular,
  DocumentRegular,
  FolderOpenRegular,
  FolderRegular,
  FolderZipRegular,
  OpenRegular,
  PauseRegular,
  PlayRegular,
  VideoClipMultipleRegular,
  VideoClipRegular,
} from '@fluentui/react-icons';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { Task } from '@shared/types';
import { formatDuration, formatSpeed } from '@shared/util';
import { api } from '../api';
import { useApp, type Row } from '../store';
import { barView, ENGINE_LABEL, sizeText, statusText } from '../taskView';
import { attempt, copyText, notify } from '../ui';
import { openEditDialog } from './EditDialog';

const ROW_HEIGHT = 38;

function KindIcon({ task }: { task: Task }) {
  if (task.kind === 'group') return task.group?.type === 'playlist' ? <VideoClipMultipleRegular className="kind" /> : task.group?.type === 'folder' ? <FolderRegular className="kind" /> : <FolderZipRegular className="kind" />;
  if (task.kind === 'media') return <VideoClipRegular className="kind" />;
  return <DocumentRegular className="kind" />;
}

function TaskRow(props: { row: Row; top: number; selected: boolean; onMouseDown: (e: ReactMouseEvent, id: string) => void; onContext: (e: ReactMouseEvent, id: string) => void; onOpen: (t: Task) => void }) {
  const { row } = props;
  const t = row.task;
  const bar = barView(t);
  const running = t.status === 'running';
  const title = t.status === 'failed' && t.error ? t.error : t.url;
  return (
    <div
      className={`trow${props.selected ? ' selected' : ''}${row.depth ? ' child' : ''}`}
      style={{ top: props.top }}
      role="row"
      aria-selected={props.selected}
      data-task-id={t.id}
      onMouseDown={(e) => props.onMouseDown(e, t.id)}
      onContextMenu={(e) => props.onContext(e, t.id)}
      onDoubleClick={() => props.onOpen(t)}
    >
      <div className="cell name" style={{ paddingLeft: 8 + row.depth * 22 }}>
        {row.hasChildren ? (
          <button
            className="twisty"
            aria-label={row.expanded ? 'Collapse' : 'Expand'}
            onMouseDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onClick={() => useApp.getState().toggleExpanded(t.id)}
          >
            {row.expanded ? <ChevronDownRegular /> : <ChevronRightRegular />}
          </button>
        ) : (
          <span style={{ width: 18, flexShrink: 0 }} />
        )}
        <KindIcon task={t} />
        <span className="label" title={title}>
          {t.name || t.url}
        </span>
        {t.group ? (
          <span className="muted small" title={t.group.source && t.group.source.total > t.group.childIds.length ? 'A large folder is worked through a few hundred files at a time. Finished files leave the list.' : undefined}>
            {t.group.source && t.group.source.total > t.group.childIds.length && /^\d+\/\d+ done/.test(t.progress.message)
              ? t.progress.message.replace(/\d+/g, (n) => Number(n).toLocaleString('en-US'))
              : `${(t.group.source?.total ?? t.group.childIds.length).toLocaleString('en-US')} items`}
          </span>
        ) : null}
      </div>
      <div className="cell col-status" title={t.error || t.progress.message || undefined}>
        <span className={`status-dot ${t.status}`} />
        {statusText(t)}
      </div>
      <div className="cell col-progress">
        {t.status === 'failed' && t.error ? (
          // Why it failed is more useful here than a bar that stopped.
          <span className="row-error" title={t.error}>
            {t.error}
          </span>
        ) : (
          <div className={`bar ${bar.cls}`}>
            <div className="track">
              <i style={{ width: bar.fraction < 0 ? undefined : `${bar.fraction * 100}%` }} />
            </div>
            <span>{bar.label}</span>
          </div>
        )}
      </div>
      <div className="cell num col-size">
        {t.probing && t.progress.total < 0 ? <Spinner size="extra-tiny" /> : sizeText(t)}
      </div>
      <div className="cell num col-speed">
        {running ? formatSpeed(t.progress.speed) : ''}
      </div>
      <div className="cell num col-eta">
        {running && t.progress.eta >= 0 ? formatDuration(t.progress.eta) : ''}
      </div>
      <div className="cell num col-conn">
        {running && t.progress.connections > 0 ? t.progress.connections : ''}
      </div>
      <div className="cell muted col-engine">
        {ENGINE_LABEL[t.engine] ?? t.engine}
      </div>
    </div>
  );
}

export function TaskTable(props: { rows: Row[] }) {
  const { rows } = props;
  const selection = useApp((s) => s.selection);
  const selected = useMemo(() => new Set(selection), [selection]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const virtualizer = useVirtualizer({ count: rows.length, getScrollElement: () => scrollRef.current, estimateSize: () => ROW_HEIGHT, overscan: 12 });

  const select = (e: ReactMouseEvent, id: string) => {
    if (e.button !== 0) return;
    const s = useApp.getState();
    if (e.shiftKey && s.anchor) {
      const a = rows.findIndex((r) => r.task.id === s.anchor);
      const b = rows.findIndex((r) => r.task.id === id);
      if (a >= 0 && b >= 0) {
        s.setSelection(rows.slice(Math.min(a, b), Math.max(a, b) + 1).map((r) => r.task.id));
        return;
      }
    }
    if (e.ctrlKey || e.metaKey) {
      s.setSelection(s.selection.includes(id) ? s.selection.filter((x) => x !== id) : [...s.selection, id], id);
      return;
    }
    s.setSelection([id], id);
  };

  const context = (e: ReactMouseEvent, id: string) => {
    e.preventDefault();
    const s = useApp.getState();
    if (!s.selection.includes(id)) s.setSelection([id], id);
    setMenu({ x: e.clientX, y: e.clientY });
  };

  const open = (t: Task) => {
    if (t.status === 'completed' && t.kind !== 'group') {
      void attempt(api.openTaskFile(t.id)).then((msg) => msg && notify('warning', 'Could not open the file', msg));
    } else if (t.group) useApp.getState().toggleExpanded(t.id);
    else if (!useApp.getState().settings?.ui.detailsOpen) void attempt(api.setSettings({ ui: { detailsOpen: true } }));
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter' && e.key !== ' ') return;
    const s = useApp.getState();
    const idx = rows.findIndex((r) => r.task.id === (s.selection[s.selection.length - 1] ?? ''));
    if (e.key === 'Enter' || e.key === ' ') {
      const cur = rows[idx]?.task;
      if (!cur) return;
      e.preventDefault();
      if (e.key === 'Enter') open(cur);
      else if (cur.status === 'running' || cur.status === 'queued') void attempt(api.pauseTasks(s.selection));
      else void attempt(api.startTasks(s.selection));
      return;
    }
    e.preventDefault();
    const next = Math.max(0, Math.min(rows.length - 1, idx < 0 ? 0 : idx + (e.key === 'ArrowDown' ? 1 : -1)));
    const id = rows[next]?.task.id;
    if (!id) return;
    if (e.shiftKey && s.anchor) {
      const a = rows.findIndex((r) => r.task.id === s.anchor);
      s.setSelection(rows.slice(Math.min(a, next), Math.max(a, next) + 1).map((r) => r.task.id));
    } else s.setSelection([id], id);
    virtualizer.scrollToIndex(next);
  };

  return (
    <div className="table-wrap">
      <div className="thead" role="row">
        <div className="cell name" style={{ paddingLeft: 34 }}>
          Name
        </div>
        <div className="cell col-status">
          Status
        </div>
        <div className="cell col-progress">
          Progress
        </div>
        <div className="cell num col-size">
          Size
        </div>
        <div className="cell num col-speed">
          Speed
        </div>
        <div className="cell num col-eta">
          ETA
        </div>
        <div className="cell num col-conn">
          <Tooltip content="Open connections" relationship="label">
            <span>Conn</span>
          </Tooltip>
        </div>
        <div className="cell col-engine">
          Engine
        </div>
      </div>
      <div
        className="tbody"
        ref={scrollRef}
        tabIndex={0}
        role="grid"
        aria-label="Downloads"
        aria-multiselectable
        onKeyDown={onKeyDown}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget || (e.target as HTMLElement).dataset.filler) useApp.getState().setSelection([], null);
        }}
      >
        <div data-filler="1" style={{ height: virtualizer.getTotalSize(), position: 'relative', minHeight: '100%' }}>
          {virtualizer.getVirtualItems().map((v) => {
            const row = rows[v.index];
            if (!row) return null;
            return <TaskRow key={row.task.id} row={row} top={v.start} selected={selected.has(row.task.id)} onMouseDown={select} onContext={context} onOpen={open} />;
          })}
        </div>
      </div>
      <RowMenu at={menu} onClose={() => setMenu(null)} />
    </div>
  );
}

function RowMenu(props: { at: { x: number; y: number } | null; onClose: () => void }) {
  const selection = useApp((s) => s.selection);
  const tasks = useApp((s) => s.tasks);
  if (!props.at) return null;
  const { x, y } = props.at;
  const picked = selection.map((id) => tasks[id]).filter(Boolean);
  const single = picked.length === 1 ? picked[0] : null;
  const any = (fn: (t: Task) => boolean) => picked.some(fn);
  const canStart = any((t) => t.status === 'held' || t.status === 'paused' || t.status === 'failed' || t.status === 'canceled');
  const canPause = any((t) => t.status === 'running' || t.status === 'queued');
  const canStop = any((t) => t.status !== 'completed' && t.status !== 'canceled');
  const canRetry = any((t) => t.status === 'failed' || t.status === 'canceled');
  const canEdit = any((t) => t.status !== 'completed');
  const hasFile = !!single && single.status === 'completed' && single.outputs.some((o) => o.savedTo);
  const ids = selection;
  const run = (p: Promise<unknown>) => void attempt(p);

  return (
    <Menu
      open
      onOpenChange={(_, d) => {
        if (!d.open) props.onClose();
      }}
      positioning={{ target: { getBoundingClientRect: () => new DOMRect(x, y, 0, 0) }, position: 'below', align: 'start' }}
    >
      <MenuPopover>
        <MenuList>
          <MenuItem icon={<PlayRegular />} disabled={!canStart} onClick={() => run(api.startTasks(ids))}>
            Start / resume
          </MenuItem>
          <MenuItem icon={<PauseRegular />} disabled={!canPause} onClick={() => run(api.pauseTasks(ids))}>
            Pause
          </MenuItem>
          <MenuItem icon={<DismissCircleRegular />} disabled={!canStop} onClick={() => run(api.cancelTasks(ids))}>
            Stop and discard partial data
          </MenuItem>
          <MenuItem icon={<ArrowSyncRegular />} disabled={!canRetry} onClick={() => run(api.retryTasks(ids))}>
            Retry
          </MenuItem>
          <MenuItem icon={<EditRegular />} disabled={!canEdit} secondaryContent="Ctrl+E" onClick={() => openEditDialog(ids)}>
            Edit options…
          </MenuItem>
          <MenuDivider />
          <MenuItem icon={<OpenRegular />} disabled={!hasFile} onClick={() => single && void attempt(api.openTaskFile(single.id)).then((m) => m && notify('warning', 'Could not open the file', m))}>
            Open file
          </MenuItem>
          <MenuItem icon={<FolderOpenRegular />} disabled={!single} onClick={() => single && run(api.showTaskInFolder(single.id))}>
            Show in folder
          </MenuItem>
          <MenuDivider />
          <MenuItem icon={<CopyRegular />} onClick={() => void copyText(picked.map((t) => t.url).join('\n'), picked.length > 1 ? `${picked.length} links copied` : 'Link copied')}>
            Copy link{picked.length > 1 ? 's' : ''}
          </MenuItem>
          <MenuItem
            icon={<ClipboardCodeRegular />}
            disabled={!single || single.kind !== 'file'}
            onClick={() => single && void attempt(api.copyAsCurl(single.id)).then((text) => text && notify('success', 'cURL command copied'))}
          >
            Copy as cURL
          </MenuItem>
          {single?.error ? <MenuItem onClick={() => void copyText(single.error, 'Error text copied')}>Copy error message</MenuItem> : null}
          <MenuDivider />
          <MenuItem icon={<ArrowUpRegular />} onClick={() => run(api.moveTasks(ids, 'top'))}>
            Move to top of queue
          </MenuItem>
          <MenuItem icon={<ArrowDownRegular />} onClick={() => run(api.moveTasks(ids, 'bottom'))}>
            Move to bottom of queue
          </MenuItem>
          <MenuDivider />
          <MenuItem icon={<DeleteRegular />} onClick={() => useApp.getState().openDialog({ type: 'remove', ids })}>
            Remove…
          </MenuItem>
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}
