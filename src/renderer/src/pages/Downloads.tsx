import { useMemo } from 'react';
import { Button, Menu, MenuButton, MenuItem, MenuList, MenuPopover, MenuTrigger, MessageBar, MessageBarActions, MessageBarBody, MessageBarTitle, SearchBox, Tooltip } from '@fluentui/react-components';
import {
  AddRegular,
  ArrowDownloadRegular,
  ArrowDownRegular,
  ArrowSyncRegular,
  ArrowUpRegular,
  BroomRegular,
  ClipboardCodeRegular,
  DeleteRegular,
  DismissCircleRegular,
  DocumentTextRegular,
  EditRegular,
  FolderArrowRightRegular,
  FolderZipRegular,
  PanelBottomRegular,
  PauseRegular,
  PlayRegular,
  VideoClipRegular,
} from '@fluentui/react-icons';
import { api } from '../api';
import { buildRows, useApp } from '../store';
import { attempt } from '../ui';
import { DetailsPanel } from '../components/DetailsPanel';
import { openEditDialog } from '../components/EditDialog';
import { TaskTable } from '../components/TaskTable';

/** Ids of the rows currently shown, in display order (used by Select All). */
export function visibleRowIds(): string[] {
  const s = useApp.getState();
  return buildRows(s.tasks, s.filter, s.search, s.expanded).map((r) => r.task.id);
}

function Toolbar() {
  const selection = useApp((s) => s.selection);
  const tasks = useApp((s) => s.tasks);
  const search = useApp((s) => s.search);
  const detailsOpen = useApp((s) => s.settings?.ui.detailsOpen ?? true);
  const open = useApp((s) => s.openDialog);
  const picked = selection.map((id) => tasks[id]).filter(Boolean);
  const canStart = picked.some((t) => t.status === 'held' || t.status === 'paused' || t.status === 'failed' || t.status === 'canceled');
  const canPause = picked.some((t) => t.status === 'running' || t.status === 'queued');
  const canStop = picked.some((t) => t.status !== 'completed' && t.status !== 'canceled');
  const canRetry = picked.some((t) => t.status === 'failed' || t.status === 'canceled');
  const canEdit = picked.some((t) => t.status !== 'completed');
  const has = picked.length > 0;
  const run = (p: Promise<unknown>) => void attempt(p);

  return (
    <div className="toolbar wrap" role="toolbar" aria-label="Download actions">
      <Menu>
        <MenuTrigger disableButtonEnhancement>
          <MenuButton appearance="primary" icon={<AddRegular />}>
            Add
          </MenuButton>
        </MenuTrigger>
        <MenuPopover>
          <MenuList>
            <MenuItem icon={<ArrowDownloadRegular />} secondaryContent="Ctrl+N" onClick={() => open({ type: 'add-links' })}>
              Links (any file)…
            </MenuItem>
            <MenuItem icon={<VideoClipRegular />} secondaryContent="Ctrl+M" onClick={() => open({ type: 'add-media' })}>
              Media: m3u8 / video / playlist…
            </MenuItem>
            <MenuItem icon={<FolderZipRegular />} secondaryContent="Ctrl+Shift+N" onClick={() => open({ type: 'add-multipart' })}>
              Multi-part set (.001, .part1 …)…
            </MenuItem>
            <MenuItem icon={<FolderArrowRightRegular />} secondaryContent="Ctrl+Shift+D" onClick={() => open({ type: 'add-folder' })}>
              Folder listing (all files of a web folder)…
            </MenuItem>
            <MenuItem
              icon={<DocumentTextRegular />}
              secondaryContent="Ctrl+O"
              onClick={() =>
                void attempt(api.pickLinksFile(), 'Could not read the file').then((r) => {
                  if (r) open({ type: 'add-links', text: r.text });
                })
              }
            >
              Import links from a text file…
            </MenuItem>
            <MenuItem icon={<ClipboardCodeRegular />} secondaryContent="Ctrl+Shift+V" onClick={() => open({ type: 'curl' })}>
              Import a cURL command…
            </MenuItem>
          </MenuList>
        </MenuPopover>
      </Menu>
      <div className="sep" />
      <Tooltip content="Start or resume the selected downloads (Ctrl+Enter)" relationship="description">
        <Button appearance="subtle" icon={<PlayRegular />} disabled={!canStart} onClick={() => run(api.startTasks(selection))}>
          Start
        </Button>
      </Tooltip>
      <Tooltip content="Pause the selected downloads; partial data is kept (Ctrl+.)" relationship="description">
        <Button appearance="subtle" icon={<PauseRegular />} disabled={!canPause} onClick={() => run(api.pauseTasks(selection))}>
          Pause
        </Button>
      </Tooltip>
      <Tooltip content="Stop and discard partial data" relationship="description">
        <Button appearance="subtle" icon={<DismissCircleRegular />} disabled={!canStop} onClick={() => run(api.cancelTasks(selection))} aria-label="Stop" />
      </Tooltip>
      <Tooltip content="Retry failed downloads in the selection" relationship="description">
        <Button appearance="subtle" icon={<ArrowSyncRegular />} disabled={!canRetry} onClick={() => run(api.retryTasks(selection))} aria-label="Retry" />
      </Tooltip>
      <Tooltip content="Change the link, headers, cookies and other options of the selected downloads (Ctrl+E)" relationship="description">
        <Button appearance="subtle" icon={<EditRegular />} disabled={!canEdit} onClick={() => openEditDialog(selection)}>
          Edit
        </Button>
      </Tooltip>
      <Tooltip content="Remove from the list (Delete)" relationship="description">
        <Button appearance="subtle" icon={<DeleteRegular />} disabled={!has} onClick={() => open({ type: 'remove', ids: selection })} aria-label="Remove" />
      </Tooltip>
      <div className="sep" />
      <Tooltip content="Move up in the queue" relationship="label">
        <Button appearance="subtle" icon={<ArrowUpRegular />} disabled={!has} onClick={() => run(api.moveTasks(selection, 'up'))} />
      </Tooltip>
      <Tooltip content="Move down in the queue" relationship="label">
        <Button appearance="subtle" icon={<ArrowDownRegular />} disabled={!has} onClick={() => run(api.moveTasks(selection, 'down'))} />
      </Tooltip>
      <div className="sep" />
      {/* One unit, so a narrow window moves the three to the second row together. */}
      <div className="tb-group">
        <Button appearance="subtle" icon={<PlayRegular />} onClick={() => run(api.startAll())}>
          Start all
        </Button>
        <Button appearance="subtle" icon={<PauseRegular />} onClick={() => run(api.pauseAll())}>
          Pause all
        </Button>
        <Tooltip content="Remove completed downloads from the list (files stay on disk)" relationship="description">
          <Button appearance="subtle" icon={<BroomRegular />} onClick={() => run(api.clearCompleted())} aria-label="Clear completed" />
        </Tooltip>
      </div>
      <div className="grow" />
      <SearchBox size="small" placeholder="Filter by name or link" value={search} onChange={(_, d) => useApp.getState().set({ search: d.value })} style={{ width: 220 }} />
      <Tooltip content="Toggle details panel (Ctrl+D)" relationship="label">
        <Button appearance={detailsOpen ? 'subtle' : 'transparent'} icon={<PanelBottomRegular />} onClick={() => run(api.setSettings({ ui: { detailsOpen: !detailsOpen } }))} />
      </Tooltip>
    </div>
  );
}

function ToolsBanner() {
  const binaries = useApp((s) => s.binaries);
  const missing = binaries.filter((b) => b.required && !b.found);
  const installing = binaries.some((b) => b.installing);
  if (!missing.length) return null;
  return (
    <MessageBar intent="warning" layout="multiline" style={{ flexShrink: 0, borderRadius: 0 }}>
      <MessageBarBody>
        <MessageBarTitle>Helper tools are not installed yet</MessageBarTitle>
        {missing.map((b) => b.title).join(', ')} {missing.length === 1 ? 'is' : 'are'} needed for media downloads. Plain file downloads work without them.
      </MessageBarBody>
      <MessageBarActions>
        <Button size="small" appearance="primary" disabled={installing} onClick={() => void attempt(api.installMissingBinaries())}>
          {installing ? 'Installing…' : 'Download and install'}
        </Button>
        <Button size="small" onClick={() => useApp.getState().setPage('binaries')}>
          Binary manager
        </Button>
      </MessageBarActions>
    </MessageBar>
  );
}

export function DownloadsPage() {
  const tasks = useApp((s) => s.tasks);
  const filter = useApp((s) => s.filter);
  const search = useApp((s) => s.search);
  const expanded = useApp((s) => s.expanded);
  const detailsOpen = useApp((s) => s.settings?.ui.detailsOpen ?? true);
  const rows = useMemo(() => buildRows(tasks, filter, search, expanded), [tasks, filter, search, expanded]);
  const total = Object.keys(tasks).length;

  return (
    <>
      <Toolbar />
      <ToolsBanner />
      {rows.length ? (
        <TaskTable rows={rows} />
      ) : (
        <div className="empty">
          <ArrowDownloadRegular />
          <div className="title">{total ? 'Nothing matches this filter' : 'No downloads yet'}</div>
          <div style={{ maxWidth: 460, lineHeight: 1.5 }}>
            {total
              ? 'Choose another filter on the left or clear the search box.'
              : 'Add links for any kind of file, an m3u8 / video page for the media downloader, or a set of split files that should be joined after download.'}
          </div>
          {!total ? (
            <div className="row" style={{ marginTop: 8 }}>
              <Button appearance="primary" icon={<ArrowDownloadRegular />} onClick={() => useApp.getState().openDialog({ type: 'add-links' })}>
                Add links
              </Button>
              <Button icon={<VideoClipRegular />} onClick={() => useApp.getState().openDialog({ type: 'add-media' })}>
                Add media
              </Button>
              <Button icon={<FolderZipRegular />} onClick={() => useApp.getState().openDialog({ type: 'add-multipart' })}>
                Multi-part set
              </Button>
            </div>
          ) : null}
        </div>
      )}
      {detailsOpen ? <DetailsPanel /> : null}
    </>
  );
}
