import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input, MessageBar, MessageBarBody, Spinner, Tab, TabList } from '@fluentui/react-components';
import { DismissRegular, FolderOpenRegular, FolderSearchRegular, SaveRegular } from '@fluentui/react-icons';
import { defaultFileOptions, defaultRequest } from '@shared/defaults';
import type { ListingPage, ListingProgress, ListingSelection, ListingSummary } from '@shared/listing';
import type { FileOptions, PostOptions, RequestOptions } from '@shared/types';
import { formatBytes, sanitizeRelDir } from '@shared/util';
import { api, onEvent } from '../api';
import { useApp } from '../store';
import { notify } from '../ui';
import { AddButtons, initialPost, PresetSelect } from './AddLinksDialog';
import { errorText } from './common';
import { FileOptionsEditor, type EngineChoice } from './FileOptionsEditor';
import { PostEditor, RequestEditor } from './RequestEditor';

type TabId = 'files' | 'request' | 'options' | 'post';
/** Rows drawn in the file list; the rest is reachable through the filters. */
const SHOWN = 400;
const count = (n: number) => n.toLocaleString('en-US');

/**
 * Scans a folder page of a web server ("Index of /…") and adds the files in it, keeping the
 * folder structure. The files of a scan stay in the main process: a server can hold millions,
 * so the dialog only ever asks for counts and the first rows.
 */
export function FolderDialog(props: { url?: string }) {
  const settings = useApp((s) => s.settings)!;
  const close = () => {
    void api.stopListingScan();
    useApp.getState().openDialog(null);
  };
  const [tab, setTab] = useState<TabId>('files');
  const [url, setUrl] = useState(props.url ?? '');
  const [recursive, setRecursive] = useState(true);
  const [depth, setDepth] = useState(10);
  const [include, setInclude] = useState('');
  const [exclude, setExclude] = useState('');
  const [scan, setScan] = useState<ListingSummary | null>(null);
  const [page, setPage] = useState<ListingPage | null>(null);
  const [counting, setCounting] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [progress, setProgress] = useState<ListingProgress | null>(null);
  const [scanError, setScanError] = useState('');
  const [off, setOff] = useState<string[]>([]);
  const [folderName, setFolderName] = useState('');
  const [keepFolders, setKeepFolders] = useState(true);
  const [request, setRequest] = useState<RequestOptions>(defaultRequest);
  const [file, setFile] = useState<FileOptions>(defaultFileOptions);
  const [engine, setEngine] = useState<EngineChoice>('auto');
  const [post, setPost] = useState<PostOptions>(() => initialPost(settings));
  const [saveDir, setSaveDir] = useState('');
  const [subDir, setSubDir] = useState('');
  const [preset, setPreset] = useState('auto');
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => onEvent('listing:progress', setProgress), []);

  // Counting a large list takes a moment: wait until typing pauses, and drop answers that are overtaken.
  const asked = useRef(0);
  const scanId = scan?.id;
  useEffect(() => {
    if (!scanId) return;
    const mine = ++asked.current;
    setCounting(true);
    const timer = setTimeout(
      () => {
        api
          .queryListing(scanId, { include, exclude, off }, SHOWN)
          .then((p) => {
            if (asked.current === mine) setPage(p);
          })
          .catch((err) => {
            if (asked.current === mine) setScanError(errorText(err));
          })
          .finally(() => {
            if (asked.current === mine) setCounting(false);
          });
      },
      page ? 300 : 0,
    );
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanId, include, exclude, off]);

  const selection = (): ListingSelection => ({ include, exclude, off });
  const chosen = page?.chosen ?? 0;

  const take = (res: ListingSummary) => {
    setPage(null);
    setOff([]);
    setScan(res);
    setFolderName(res.name);
  };

  const runScan = async () => {
    const link = url.trim();
    if (!link) return;
    setScanning(true);
    setProgress(null);
    setScanError('');
    try {
      take(await api.scanListing(link, request, { recursive, maxDepth: depth }));
    } catch (err) {
      setScan(null);
      setPage(null);
      setScanError(errorText(err));
    } finally {
      setScanning(false);
    }
  };

  const openList = async () => {
    setScanError('');
    try {
      const res = await api.openListing();
      if (!res) return;
      take(res);
      if (res.url) setUrl(res.url);
    } catch (err) {
      setScanError(errorText(err));
    }
  };

  const saveList = async () => {
    if (!scan) return;
    setSaving(true);
    try {
      const r = await api.saveListing(scan.id, selection());
      if (r) notify('success', `List of ${count(r.count)} file${r.count === 1 ? '' : 's'} saved`, r.path);
    } catch (err) {
      notify('error', 'Could not save the list', errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const submit = async (start: boolean) => {
    if (!scan || !chosen) return;
    setBusy(true);
    try {
      const name = folderName.trim() || scan.name;
      await api.addFolder(
        {
          name,
          listingId: scan.id,
          selection: selection(),
          keepFolders,
          base: { kind: 'file', engine, request, file, post, saveDir, subDir: [sanitizeRelDir(subDir), sanitizeRelDir(folderName.trim())].filter(Boolean).join('/'), preset },
        },
        { start },
      );
      notify('success', `Folder “${name}” with ${count(chosen)} file${chosen === 1 ? '' : 's'} ${start ? 'started' : 'added'}`);
      close();
    } catch (err) {
      notify('error', 'Could not add the folder', errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const notes: string[] = [];
  if (scan?.source) notes.push(`Opened from ${scan.source}. The links in a saved list can expire; scan again if downloads fail.`);
  if (scan?.stopped) notes.push('The scan was stopped: the list is incomplete.');
  if (scan?.truncated) notes.push('The scan reached the limit set under Settings → Network → Folder listings: the list is incomplete.');
  if (scan?.skippedFolders) notes.push(`${count(scan.skippedFolders)} sub-folder${scan.skippedFolders === 1 ? ' was' : 's were'} not opened${recursive ? ' (deeper than the limit)' : ' (sub-folders are switched off)'}.`);
  if (scan?.errors.length) notes.push(`${scan.errors.length >= 200 ? 'More than 200' : scan.errors.length} sub-folder${scan.errors.length === 1 ? '' : 's'} could not be read: ${scan.errors.slice(0, 3).join(' · ')}${scan.errors.length > 3 ? ' …' : ''}`);
  const offSet = new Set(off);

  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => !d.open && d.type !== 'backdropClick' && !(scanning && d.type === 'escapeKeyDown') && close()}>
      <DialogSurface className="dlg-wide">
        <DialogBody>
          <DialogTitle>Add a folder listing</DialogTitle>
          <DialogContent>
            <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as TabId)} style={{ marginBottom: 10 }}>
              <Tab value="files">Files{page ? ` (${count(chosen)})` : ''}</Tab>
              <Tab value="request">Request{request.headers.length || request.cookies || request.profileId ? ' •' : ''}</Tab>
              <Tab value="options">Download options</Tab>
              <Tab value="post">Save / after download</Tab>
            </TabList>
            <div className="dlg-scroll">
              {tab === 'files' && (
                <>
                  <Field label="Link of the folder" hint="A page of a web server that lists files and folders (“Index of /…”). Headers, cookies or a login profile for it are set on the Request tab.">
                    <div className="row">
                      <Input
                        className="mono grow"
                        autoFocus
                        aria-label="Link of the folder"
                        value={url}
                        placeholder="https://example.com/pub/files/"
                        onChange={(_, d) => setUrl(d.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !scanning) void runScan();
                        }}
                      />
                      {scanning ? (
                        <Button icon={<DismissRegular />} onClick={() => void api.stopListingScan()}>
                          Stop
                        </Button>
                      ) : (
                        <Button appearance="primary" icon={<FolderSearchRegular />} disabled={!url.trim()} onClick={() => void runScan()}>
                          Scan
                        </Button>
                      )}
                    </div>
                  </Field>
                  <div className="row wrap">
                    <Checkbox label="Include sub-folders" checked={recursive} onChange={(_, d) => setRecursive(!!d.checked)} />
                    <span className="small muted">down to level</span>
                    <Input type="number" min={1} max={50} disabled={!recursive} aria-label="Sub-folder levels" style={{ width: 80 }} value={String(depth)} onChange={(_, d) => setDepth(Math.max(1, Math.min(50, parseInt(d.value, 10) || 1)))} />
                    {scanning && (
                      <span className="row small muted" aria-live="polite">
                        <Spinner size="tiny" /> {progress ? `${count(progress.files)} files in ${count(progress.folders + 1)} folders so far…` : 'Reading the folders…'}
                      </span>
                    )}
                    <span className="grow" />
                    <Button icon={<FolderOpenRegular />} disabled={scanning} onClick={() => void openList()} title="Open a list that was saved with “Save list…”, or a text file with one link per line">
                      Open saved list…
                    </Button>
                  </div>
                  {scanError && (
                    <MessageBar intent="error">
                      <MessageBarBody>{scanError}</MessageBarBody>
                    </MessageBar>
                  )}
                  {notes.map((n) => (
                    <MessageBar key={n} intent={n.startsWith('Opened from') ? 'info' : 'warning'}>
                      <MessageBarBody>{n}</MessageBarBody>
                    </MessageBar>
                  ))}
                  {scan && (
                    <>
                      <div className="grid2">
                        <Field label="Only files matching" hint="Patterns separated by commas, for example *.zip, *.iso. Empty = all files.">
                          <Input className="mono" value={include} placeholder="*.zip, *.iso" onChange={(_, d) => setInclude(d.value)} />
                        </Field>
                        <Field label="Skip files matching" hint="For example *.txt, thumbs/*">
                          <Input className="mono" value={exclude} onChange={(_, d) => setExclude(d.value)} />
                        </Field>
                      </div>
                      <div className="row wrap small">
                        {page ? (
                          <strong>
                            {count(chosen)} of {count(scan.count)} file{scan.count === 1 ? '' : 's'} selected
                          </strong>
                        ) : (
                          <strong>{count(scan.count)} files found</strong>
                        )}
                        {page?.sized && <span className="muted">about {formatBytes(page.bytes)}</span>}
                        {scan.folders > 0 && (
                          <span className="muted">
                            {count(scan.folders)} sub-folder{scan.folders === 1 ? '' : 's'} read
                          </span>
                        )}
                        {counting && <Spinner size="tiny" />}
                        <span className="grow" />
                        {off.length > 0 && (
                          <Button size="small" onClick={() => setOff([])}>
                            Tick all again
                          </Button>
                        )}
                        <Button size="small" icon={<SaveRegular />} disabled={!chosen || saving} onClick={() => void saveList()} title="Saves the selected files as a list, without downloading anything. The list can be opened here again later.">
                          {saving ? 'Saving…' : 'Save list…'}
                        </Button>
                      </div>
                      <div className="listing-files" role="list" aria-label="Files in the folder">
                        {(page?.rows ?? []).map((f) => (
                          <label key={f.url} className="listing-row" role="listitem" title={f.url}>
                            <input type="checkbox" checked={!offSet.has(f.url)} onChange={(e) => setOff(e.target.checked ? off.filter((u) => u !== f.url) : [...off, f.url])} />
                            <span className="listing-name">
                              {f.dir && <span className="muted">{f.dir}/</span>}
                              {f.name}
                            </span>
                            <span className="listing-size muted">{f.size >= 0 ? formatBytes(f.size) : ''}</span>
                          </label>
                        ))}
                        {page && page.matching > page.rows.length && (
                          <div className="listing-more muted">… and {count(page.matching - page.rows.length)} more. Use the two filters to narrow the list; files that are not shown stay selected.</div>
                        )}
                        {page && !page.matching && <div className="listing-more muted">{scan.count ? 'No file matches the filters.' : 'This folder holds no files.'}</div>}
                        {!page && <div className="listing-more muted">Counting the files…</div>}
                      </div>
                      {chosen > 500 && (
                        <div className="small muted">
                          A folder this large is worked through a few hundred files at a time: the download list shows the files that are in progress, and finished files leave it again. The group row counts all of them.
                        </div>
                      )}
                      <div className="grid2">
                        <Field label="Save into a folder named" hint="Created below the destination. Empty = straight into the destination.">
                          <Input value={folderName} onChange={(_, d) => setFolderName(d.value)} />
                        </Field>
                        <PresetSelect value={preset} onChange={setPreset} kind="file" />
                      </div>
                      <Checkbox label="Keep the sub-folders of the listing" checked={keepFolders} onChange={(_, d) => setKeepFolders(!!d.checked)} />
                    </>
                  )}
                </>
              )}
              {tab === 'request' && <RequestEditor value={request} onChange={setRequest} sampleUrl={url} />}
              {tab === 'options' && <FileOptionsEditor value={file} onChange={setFile} engine={engine} onEngine={setEngine} single={false} scope="part" />}
              {tab === 'options' && (
                <div className="subtle-box">
                  <Checkbox label="Extract archives after download (zip, 7z, rar, tar, gz …)" checked={file.extract.enabled} onChange={(_, d) => setFile({ ...file, extract: { ...file.extract, enabled: !!d.checked } })} />
                </div>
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
          </DialogContent>
          <DialogActions>
            <AddButtons disabled={!chosen || scanning || counting} busy={busy} onSubmit={submit} onCancel={close} />
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
