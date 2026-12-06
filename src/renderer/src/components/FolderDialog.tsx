import { useMemo, useState } from 'react';
import { Button, Checkbox, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input, MessageBar, MessageBarBody, Spinner, Tab, TabList } from '@fluentui/react-components';
import { DismissRegular, FolderSearchRegular } from '@fluentui/react-icons';
import { defaultFileOptions, defaultRequest } from '@shared/defaults';
import { listingFilter, type ListingScan } from '@shared/listing';
import type { FileOptions, PostOptions, RequestOptions } from '@shared/types';
import { formatBytes, sanitizeRelDir } from '@shared/util';
import { api } from '../api';
import { useApp } from '../store';
import { notify } from '../ui';
import { AddButtons, initialPost, PresetSelect } from './AddLinksDialog';
import { errorText } from './common';
import { FileOptionsEditor, type EngineChoice } from './FileOptionsEditor';
import { PostEditor, RequestEditor } from './RequestEditor';

type TabId = 'files' | 'request' | 'options' | 'post';
/** Rows drawn in the file list; the rest is reachable through the filters. */
const SHOWN = 400;

/** Scans a folder page of a web server ("Index of /…") and adds the files in it, keeping the folder structure. */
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
  const [scan, setScan] = useState<ListingScan | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState('');
  const [off, setOff] = useState<Set<string>>(() => new Set());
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

  const matching = useMemo(() => {
    if (!scan) return [];
    const keep = listingFilter(include, exclude);
    return scan.files.filter(keep);
  }, [scan, include, exclude]);
  const chosen = useMemo(() => matching.filter((f) => !off.has(f.url)), [matching, off]);
  const bytes = chosen.reduce((n, f) => n + Math.max(0, f.size), 0);
  const sized = chosen.some((f) => f.size >= 0);

  const runScan = async () => {
    const link = url.trim();
    if (!link) return;
    setScanning(true);
    setScanError('');
    try {
      const res = await api.scanListing(link, request, { recursive, maxDepth: depth });
      setScan(res);
      setOff(new Set());
      setFolderName(res.name);
    } catch (err) {
      setScan(null);
      setScanError(errorText(err));
    } finally {
      setScanning(false);
    }
  };

  const toggle = (link: string, on: boolean) => {
    const next = new Set(off);
    if (on) next.delete(link);
    else next.add(link);
    setOff(next);
  };
  const setAll = (on: boolean) => {
    const next = new Set(off);
    for (const f of matching) {
      if (on) next.delete(f.url);
      else next.add(f.url);
    }
    setOff(next);
  };

  const submit = async (start: boolean) => {
    if (!scan || !chosen.length) return;
    setBusy(true);
    try {
      const name = folderName.trim() || scan.name;
      await api.addFolder(
        {
          name,
          url: scan.url,
          files: chosen.map((f) => ({ url: f.url, dir: keepFolders ? f.dir : '', name: f.name })),
          base: { kind: 'file', engine, request, file, post, saveDir, subDir: [sanitizeRelDir(subDir), sanitizeRelDir(folderName.trim())].filter(Boolean).join('/'), preset },
        },
        { start },
      );
      notify('success', `Folder “${name}” with ${chosen.length} file${chosen.length === 1 ? '' : 's'} ${start ? 'started' : 'added'}`);
      close();
    } catch (err) {
      notify('error', 'Could not add the folder', errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const notes: string[] = [];
  if (scan?.stopped) notes.push('The scan was stopped: the list is incomplete.');
  if (scan?.truncated) notes.push('The folder is larger than one scan reads: the list is incomplete. Scan its sub-folders separately.');
  if (scan?.skippedFolders) notes.push(`${scan.skippedFolders} sub-folder${scan.skippedFolders === 1 ? ' was' : 's were'} not opened${recursive ? ' (deeper than the limit)' : ' (sub-folders are switched off)'}.`);
  if (scan?.errors.length) notes.push(`${scan.errors.length} sub-folder${scan.errors.length === 1 ? '' : 's'} could not be read: ${scan.errors.slice(0, 3).join(' · ')}${scan.errors.length > 3 ? ' …' : ''}`);

  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => !d.open && close()}>
      <DialogSurface className="dlg-wide">
        <DialogBody>
          <DialogTitle>Add a folder listing</DialogTitle>
          <DialogContent>
            <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as TabId)} style={{ marginBottom: 10 }}>
              <Tab value="files">Files{scan ? ` (${chosen.length})` : ''}</Tab>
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
                      <span className="row small muted">
                        <Spinner size="tiny" /> Reading the folders…
                      </span>
                    )}
                  </div>
                  {scanError && (
                    <MessageBar intent="error">
                      <MessageBarBody>{scanError}</MessageBarBody>
                    </MessageBar>
                  )}
                  {notes.map((n) => (
                    <MessageBar key={n} intent="warning">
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
                        <strong>
                          {chosen.length} of {scan.files.length} file{scan.files.length === 1 ? '' : 's'} selected
                        </strong>
                        {sized && <span className="muted">about {formatBytes(bytes)}</span>}
                        {scan.folders > 0 && (
                          <span className="muted">
                            {scan.folders} sub-folder{scan.folders === 1 ? '' : 's'} read
                          </span>
                        )}
                        <span className="grow" />
                        <Button size="small" onClick={() => setAll(true)}>
                          Select all
                        </Button>
                        <Button size="small" onClick={() => setAll(false)}>
                          Select none
                        </Button>
                      </div>
                      <div className="listing-files" role="list" aria-label="Files in the folder">
                        {matching.slice(0, SHOWN).map((f) => (
                          <label key={f.url} className="listing-row" role="listitem" title={f.url}>
                            <input type="checkbox" checked={!off.has(f.url)} onChange={(e) => toggle(f.url, e.target.checked)} />
                            <span className="listing-name">
                              {f.dir && <span className="muted">{f.dir}/</span>}
                              {f.name}
                            </span>
                            <span className="listing-size muted">{f.size >= 0 ? formatBytes(f.size) : ''}</span>
                          </label>
                        ))}
                        {matching.length > SHOWN && <div className="listing-more muted">… and {matching.length - SHOWN} more. Use the two filters to narrow the list; files that are not shown stay selected.</div>}
                        {!matching.length && <div className="listing-more muted">{scan.files.length ? 'No file matches the filters.' : 'This folder holds no files.'}</div>}
                      </div>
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
            <AddButtons disabled={!chosen.length || scanning} busy={busy} onSubmit={submit} onCancel={close} />
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
