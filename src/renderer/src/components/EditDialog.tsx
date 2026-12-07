import { useState } from 'react';
import { Button, Checkbox, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input, MessageBar, MessageBarBody, Spinner, Tab, TabList, Textarea } from '@fluentui/react-components';
import { defaultFileOptions, defaultPost, defaultRequest } from '@shared/defaults';
import { needsAria2 } from '@shared/links';
import type { FileOptions, MediaOptions, PostOptions, RequestOptions, Task, TaskEdit } from '@shared/types';
import { formatBytes } from '@shared/util';
import { api } from '../api';
import { useApp } from '../store';
import { notify } from '../ui';
import { MediaAdvancedEditor, MediaFormatEditor, SubtitleEditor } from './AddMediaDialog';
import { errorText, SizeField, StatusPill } from './common';
import { FileOptionsEditor, type EngineChoice } from './FileOptionsEditor';
import { PostEditor, RequestEditor } from './RequestEditor';

/**
 * The downloads of a selection whose options can still be changed: everything that is not
 * finished. A member picked together with its group is covered by the group.
 */
export function editableTasks(ids: string[], tasks: Record<string, Task>): Task[] {
  const picked = new Set(ids);
  return ids.map((id) => tasks[id]).filter((t): t is Task => !!t && t.status !== 'completed' && !(t.parentId && picked.has(t.parentId)));
}

/** Opens the edit dialog for a selection, or says why there is nothing to edit. */
export function openEditDialog(ids: string[]): void {
  const s = useApp.getState();
  const list = editableTasks(ids, s.tasks);
  if (list.length) s.openDialog({ type: 'edit', ids: list.map((t) => t.id) });
  else if (ids.length) notify('info', 'A finished download cannot be changed', 'Add the link again to download it with other options.');
  else notify('info', 'Select a download first');
}

/** The fields of `after` that differ from `before`. */
function changed<T extends object>(before: T, after: T): Partial<T> | undefined {
  const out: Partial<T> = {};
  for (const key of Object.keys(after) as (keyof T)[]) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) out[key] = after[key];
  }
  return Object.keys(out).length ? out : undefined;
}

type TabId = 'main' | 'request' | 'options' | 'format' | 'subs' | 'advanced' | 'post';

/** Changes the options of downloads that are already in the list. */
export function EditDialog(props: { ids: string[] }) {
  const close = () => useApp.getState().openDialog(null);
  const live = useApp((s) => s.tasks);
  // The form starts from the values at the moment the dialog opens; the list keeps changing underneath.
  const [snapshot] = useState(() => useApp.getState().tasks);
  const [targets] = useState(() => editableTasks(props.ids, snapshot));
  const first: Task | undefined = targets[0];

  const single = targets.length === 1;
  const group = single && first?.kind === 'group' ? first : null;
  const leaf = single && first && first.kind !== 'group' ? first : null;
  const isPart = (t: Task) => !!t.parentId && snapshot[t.parentId]?.group?.type === 'multipart';
  const allFile = targets.every((t) => t.kind === 'file' || t.group?.type === 'multipart' || t.group?.type === 'folder');
  const allMedia = targets.every((t) => t.kind === 'media' || t.group?.type === 'playlist');
  const allParts = targets.every(isPart);
  // The files of a folder listing only share how they are fetched, like the parts of a set.
  const scope = allParts || targets.every((t) => t.group?.type === 'folder') ? 'part' : targets.every((t) => t.kind === 'group') ? 'group' : 'file';
  const members = group ? (group.group?.source?.total ?? group.group?.childIds.length ?? 0) : 0;

  // A group has no engine of its own; its members share one.
  const engineOf = (t: Task | undefined): EngineChoice => {
    const e = t?.kind === 'group' ? (snapshot[t.group?.childIds[0] ?? '']?.engine ?? t.group?.source?.engine) : t?.engine;
    return e === 'aria2' ? 'aria2' : 'http';
  };
  const [startEngine] = useState(() => engineOf(first));

  const [tab, setTab] = useState<TabId>(single ? 'main' : 'request');
  const [url, setUrl] = useState(first?.url ?? '');
  const [name, setName] = useState(first?.name ?? '');
  const [request, setRequest] = useState<RequestOptions>(() => structuredClone(first?.request ?? defaultRequest()));
  const [file, setFile] = useState<FileOptions>(() => structuredClone(first?.file ?? defaultFileOptions()));
  const [media, setMedia] = useState<MediaOptions | null>(() => (first?.media ? structuredClone(first.media) : null));
  const [post, setPost] = useState<PostOptions>(() => structuredClone(first?.post ?? defaultPost()));
  const [saveDir, setSaveDir] = useState(first?.saveDir ?? '');
  const [subDir, setSubDir] = useState(first?.subDir ?? '');
  const [engine, setEngine] = useState<EngineChoice>(startEngine);
  const [restart, setRestart] = useState(false);
  const [busy, setBusy] = useState<'' | 'save' | 'start'>('');

  if (!first) return null;

  const now = targets.map((t) => live[t.id] ?? t);
  const active = now.filter((t) => t.status === 'running' || t.status === 'queued').length;
  const failed = now.filter((t) => t.status === 'failed' || t.status === 'canceled').length;
  const waiting = now.filter((t) => t.status === 'held' || t.status === 'paused').length;
  const current = now[0];
  const hasData = now.some((t) => t.progress.downloaded > 0);
  const engineChanged = allFile && engine !== startEngine;
  const linkForcesAria2 = !!leaf && needsAria2(url.trim());

  const build = (): TaskEdit => {
    const edit: TaskEdit = {};
    if (leaf && url.trim() !== first.url) edit.url = url.trim();
    if (group && name.trim() && name.trim() !== first.name) edit.name = name.trim();
    if (engineChanged && !linkForcesAria2) edit.engine = engine;
    const req = changed(first.request, request);
    if (req) edit.request = req;
    if (allFile || allMedia) {
      const f = changed(first.file, file);
      if (f) edit.file = f;
    }
    if (allMedia && media && first.media) {
      const m = changed(first.media, media);
      if (m) edit.media = m;
    }
    if (!allParts) {
      const p = changed(first.post, post);
      if (p) edit.post = p;
      if (saveDir !== first.saveDir) edit.saveDir = saveDir;
      if (subDir !== first.subDir) edit.subDir = subDir;
    }
    return edit;
  };

  const submit = async (start: boolean) => {
    if (leaf && !url.trim()) {
      setTab('main');
      notify('warning', 'The link must not be empty');
      return;
    }
    const edit = build();
    if (!Object.keys(edit).length && !restart && !start) {
      close();
      return;
    }
    setBusy(start ? 'start' : 'save');
    try {
      const done = await api.editTasks(
        targets.map((t) => t.id),
        edit,
        { restart, start },
      );
      const n = done.filter((t) => !t.parentId || !done.some((d) => d.id === t.parentId)).length;
      const what = n === 1 ? 'Options saved' : `Options of ${n} downloads saved`;
      notify('success', what, start ? (failed && !waiting ? 'Retrying with the new options.' : 'Started with the new options.') : active ? 'Running downloads continue with the new options.' : '');
      close();
    } catch (err) {
      notify('error', 'Could not save the changes', errorText(err));
    } finally {
      setBusy('');
    }
  };

  const tabs: { id: TabId; label: string }[] = [];
  if (single) tabs.push({ id: 'main', label: group ? 'Group' : 'Link' });
  tabs.push({ id: 'request', label: `Request${request.headers.length || request.cookies || request.profileId ? ' •' : ''}` });
  if (allFile) tabs.push({ id: 'options', label: 'Download options' });
  if (allMedia && media) {
    tabs.push({ id: 'format', label: `Format and codecs${media.reencode.enabled ? ' •' : ''}` });
    tabs.push({ id: 'subs', label: `Subtitles${media.subtitles.enabled ? ' •' : ''}` });
    tabs.push({ id: 'advanced', label: 'Advanced' });
  }
  if (!allParts) tabs.push({ id: 'post', label: 'Save / after download' });

  const startLabel = failed && !waiting ? 'Save and retry' : 'Save and start';
  const canStart = failed + waiting > 0;
  const progress = current.progress.total > 0 ? `${formatBytes(current.progress.downloaded)} of ${formatBytes(current.progress.total)}` : current.progress.downloaded > 0 ? formatBytes(current.progress.downloaded) : '';

  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => !d.open && d.type !== 'backdropClick' && close()}>
      <DialogSurface className="dlg-wide">
        <DialogBody>
          <DialogTitle>{single ? 'Edit options' : `Edit options of ${targets.length} downloads`}</DialogTitle>
          <DialogContent className="edit-content">
            {single ? (
              <div className="row" style={{ marginBottom: 8 }}>
                <StatusPill status={current.status} />
                <span className="ellipsis grow" title={current.name}>
                  <b>{current.name}</b>
                  {progress ? <span className="muted"> · {progress}</span> : null}
                </span>
              </div>
            ) : (
              <MessageBar intent="info" style={{ marginBottom: 8 }}>
                <MessageBarBody>
                  The fields show the values of “{first.name}”. Only what you change here is applied to all {targets.length} downloads; everything else stays as it is for each of them.
                </MessageBarBody>
              </MessageBar>
            )}
            {single && current.status === 'failed' && current.error ? (
              <MessageBar intent="error" layout="multiline" style={{ marginBottom: 8 }}>
                <MessageBarBody>{current.error}</MessageBarBody>
              </MessageBar>
            ) : null}
            {single && current.status === 'held' && current.probe && !current.probe.ok ? (
              <MessageBar intent="warning" layout="multiline" style={{ marginBottom: 8 }}>
                <MessageBarBody>The check of this link failed: {current.probe.error || `HTTP ${current.probe.status}`}</MessageBarBody>
              </MessageBar>
            ) : null}
            <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as TabId)} style={{ marginBottom: 10 }}>
              {tabs.map((t) => (
                <Tab key={t.id} value={t.id}>
                  {t.label}
                </Tab>
              ))}
            </TabList>
            <div className="dlg-scroll">
              {tab === 'main' && leaf && (
                <>
                  <Field label="Link" hint="Replace an expired or mistyped link here. When the server still offers the same file, the download continues with the data it already has.">
                    <Textarea className="mono" rows={3} resize="vertical" aria-label="Link" value={url} onChange={(_, d) => setUrl(d.value.replace(/[\r\n]+/g, ''))} />
                  </Field>
                  <div className="subtle-box small">
                    {isPart(leaf)
                      ? `This is one part of “${snapshot[leaf.parentId]?.name ?? 'a multi-part set'}”. Its link, request and connections can be changed here; edit the set itself to change the checksum, unpacking or where the joined file goes.`
                      : 'Headers, cookies and the other request settings are on the Request tab. Steps that already finished are not repeated: a file that is already downloaded is only checked, processed and saved again as needed.'}
                  </div>
                </>
              )}
              {tab === 'main' && group && (
                <>
                  <Field label="Name" hint={group.group?.type === 'multipart' && group.group.join.mode === 'concat' ? 'Also the name of the joined file.' : undefined}>
                    <Input value={name} onChange={(_, d) => setName(d.value)} />
                  </Field>
                  <div className="subtle-box small">
                    {group.group?.type === 'multipart'
                      ? `Changes to the request, the connections and the speed limit apply to all ${members} parts. Checksum, unpacking and the destination apply to the joined file. To replace the link of one part, expand the set and edit that part.`
                      : group.group?.type === 'folder'
                        ? `Changes apply to all ${members} files of this folder that are not finished yet. A new destination keeps the sub-folders.`
                        : `Changes apply to all ${members} entries of this playlist that are not finished yet.`}
                  </div>
                </>
              )}
              {tab === 'request' && <RequestEditor media={allMedia} value={request} onChange={setRequest} sampleUrl={url} />}
              {tab === 'options' && (
                <FileOptionsEditor
                  value={file}
                  onChange={setFile}
                  engine={linkForcesAria2 ? 'aria2' : engine}
                  onEngine={setEngine}
                  autoEngine={false}
                  engineLocked={linkForcesAria2 ? 'This kind of link is always fetched with aria2c.' : ''}
                  single={single}
                  scope={scope}
                />
              )}
              {tab === 'format' && media && <MediaFormatEditor value={media} onChange={setMedia} />}
              {tab === 'subs' && media && <SubtitleEditor value={media} onChange={setMedia} />}
              {tab === 'advanced' && media && (
                <>
                  <MediaAdvancedEditor value={media} onChange={setMedia} />
                  <div className="grid2">
                    <SizeField label="Speed limit per download" perSecond value={file.speedLimit} onCommit={(v) => setFile({ ...file, speedLimit: v })} />
                    <div />
                  </div>
                </>
              )}
              {tab === 'post' && (
                <PostEditor
                  value={post}
                  onChange={setPost}
                  saveDir={saveDir}
                  subDir={subDir}
                  onSave={(a, b) => {
                    setSaveDir(a);
                    setSubDir(b);
                  }}
                />
              )}
            </div>
            <div className="edit-foot">
              <Checkbox
                label="Download again from the beginning"
                checked={restart || (engineChanged && hasData)}
                disabled={engineChanged && hasData}
                onChange={(_, d) => setRestart(!!d.checked)}
              />
              <span className="muted small">
                {engineChanged && hasData
                  ? 'The other engine cannot continue this data, so the download starts over.'
                  : restart
                    ? 'Discards what was downloaded so far and repeats every step.'
                    : active
                      ? 'A running download pauses for a moment and continues with the new options; its data is kept.'
                      : hasData
                        ? 'The data downloaded so far is kept.'
                        : ''}
              </span>
            </div>
          </DialogContent>
          <DialogActions>
            <Button onClick={close}>Cancel</Button>
            <Button appearance={canStart ? 'secondary' : 'primary'} disabledFocusable={!!busy} icon={busy === 'save' ? <Spinner size="tiny" /> : undefined} onClick={() => void submit(false)}>
              Save
            </Button>
            {canStart && (
              <Button appearance="primary" disabledFocusable={!!busy} icon={busy === 'start' ? <Spinner size="tiny" /> : undefined} onClick={() => void submit(true)}>
                {startLabel}
              </Button>
            )}
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
