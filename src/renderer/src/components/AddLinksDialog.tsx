import { useMemo, useState } from 'react';
import { Button, Checkbox, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input, MessageBar, MessageBarActions, MessageBarBody, Select, Spinner, Tab, TabList, Textarea } from '@fluentui/react-components';
import { ClipboardPasteRegular, DocumentTextRegular, SearchInfoRegular } from '@fluentui/react-icons';
import { defaultFileOptions, defaultPost, defaultRequest } from '@shared/defaults';
import { describeLinks, isMediaUrl, parseLinks } from '@shared/links';
import { groupParts, type PartGroup } from '@shared/patterns';
import type { CurlParseResult, FileOptions, HashAlgo, NewTaskSpec, PostOptions, ProbeInfo, RequestOptions, Settings } from '@shared/types';
import { deepMerge, formatBytes } from '@shared/util';
import { api } from '../api';
import { useApp } from '../store';
import { attempt, notify } from '../ui';
import { errorText, SizeField } from './common';
import { PostEditor, RequestEditor } from './RequestEditor';

export function initialPost(settings: Settings): PostOptions {
  const rc = settings.plugins.rclone;
  return { ...defaultPost(), destination: rc.enabled ? rc.defaultDestination : 'local', remote: rc.defaultRemote, remotePath: rc.defaultPath };
}

/** The two submit buttons shared by every add dialog; the configured default mode is the primary one. */
export function AddButtons(props: { disabled: boolean; busy: boolean; onSubmit: (start: boolean) => void; onCancel: () => void }) {
  const later = useApp((s) => s.settings?.general.startMode === 'later');
  return (
    <>
      <Button onClick={props.onCancel}>Cancel</Button>
      <Button appearance={later ? 'primary' : 'secondary'} disabled={props.disabled} disabledFocusable={props.busy} onClick={() => props.onSubmit(false)} title="Adds to the list, checks sizes from the server headers and waits until you press Start">
        Download later
      </Button>
      <Button appearance={later ? 'secondary' : 'primary'} disabled={props.disabled} disabledFocusable={props.busy} onClick={() => props.onSubmit(true)} icon={props.busy ? <Spinner size="tiny" /> : undefined}>
        Start now
      </Button>
    </>
  );
}

export function PresetSelect(props: { value: string; onChange: (v: string) => void; kind: 'file' | 'media' }) {
  const presets = useApp((s) => s.presets);
  return (
    <Field label="Site preset" hint="Presets fill in headers, cookies, profile, proxy and destination for matching links.">
      <Select value={props.value} onChange={(_, d) => props.onChange(d.value)}>
        <option value="auto">Auto-match by link</option>
        <option value="">None</option>
        {presets
          .filter((p) => p.kind === 'any' || p.kind === props.kind)
          .map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
      </Select>
    </Field>
  );
}

type TabId = 'links' | 'request' | 'options' | 'post';

export function AddLinksDialog(props: { prefill?: CurlParseResult; text?: string }) {
  const settings = useApp((s) => s.settings)!;
  const close = () => useApp.getState().openDialog(null);
  const [tab, setTab] = useState<TabId>('links');
  const [text, setText] = useState(props.text ?? props.prefill?.url ?? '');
  const [request, setRequest] = useState<RequestOptions>(() => deepMerge(defaultRequest(), props.prefill?.request ?? {}));
  const [file, setFile] = useState<FileOptions>(() => ({ ...defaultFileOptions(), fileName: props.prefill?.fileName ?? '' }));
  const [post, setPost] = useState<PostOptions>(() => initialPost(settings));
  const [saveDir, setSaveDir] = useState('');
  const [subDir, setSubDir] = useState('');
  const [engine, setEngine] = useState<'auto' | 'http' | 'aria2'>('auto');
  const [preset, setPreset] = useState('auto');
  const [autoGroup, setAutoGroup] = useState(true);
  const [busy, setBusy] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<ProbeInfo | null>(null);

  const entries = useMemo(() => parseLinks(text), [text]);
  const summary = useMemo(() => describeLinks(entries), [entries]);
  const { groups, rest } = useMemo(() => {
    const urls = entries.map((e) => e.url);
    if (!autoGroup || urls.length < 2) return { groups: [] as PartGroup[], rest: urls };
    const g = groupParts(urls);
    const real = g.groups.filter((x) => x.urls.length >= 2);
    const loose = g.groups.filter((x) => x.urls.length < 2).flatMap((x) => x.urls);
    const restSet = new Set([...g.rest, ...loose]);
    // Keep the order in which the links were entered.
    return { groups: real, rest: urls.filter((u) => restSet.has(u)) };
  }, [entries, autoGroup]);
  const mediaLinks = useMemo(() => entries.filter((e) => isMediaUrl(e.url)), [entries]);
  const looksLikeCurl = /^\s*curl(\.exe)?\s/i.test(text);
  const single = entries.length === 1;
  const nonGet = request.method !== 'GET';

  const importCurl = async () => {
    const r = await attempt(api.parseCurl(text), 'Could not parse the command');
    if (!r) return;
    if (!r.ok) {
      notify('error', 'Could not parse the cURL command', r.error);
      return;
    }
    setText(r.url);
    setRequest(deepMerge(defaultRequest(), r.request));
    if (r.fileName) setFile((f) => ({ ...f, fileName: r.fileName }));
    notify('success', 'cURL command imported', 'Method, headers, cookies and payload were filled in.');
  };

  const check = async () => {
    if (!entries.length) return;
    setProbing(true);
    setProbe(null);
    try {
      setProbe(await api.probeFile(entries[0].url, request));
    } catch (err) {
      notify('error', 'Check failed', errorText(err));
    } finally {
      setProbing(false);
    }
  };

  const submit = async (start: boolean) => {
    if (!entries.length) return;
    setBusy(true);
    try {
      const base: Omit<NewTaskSpec, 'url' | 'name'> = { kind: 'file', engine, request, file: { ...file, fileName: '', checksum: { algo: 'auto', value: '' } }, post, saveDir, subDir, preset };
      for (const g of groups) {
        await api.addMultipart({ name: g.outputName, urls: g.urls, join: { mode: g.joinMode, outputName: g.outputName, keepParts: false }, base }, { start });
      }
      const names = new Map(entries.map((e) => [e.url, e.name ?? '']));
      const only = rest.length === 1 && !groups.length;
      const specs: NewTaskSpec[] = rest.map((url) => {
        const name = names.get(url) || (only ? file.fileName : '');
        return { ...base, url, name: name || undefined, file: only ? { ...file, fileName: name } : { ...base.file, fileName: name } };
      });
      if (specs.length) await api.addTasks(specs, { start });
      const total = specs.length + groups.length;
      notify('success', start ? `${total} download${total === 1 ? '' : 's'} started` : `${total} download${total === 1 ? '' : 's'} added`, start ? '' : 'Sizes are being checked. Press Start when you are ready.');
      close();
    } catch (err) {
      notify('error', 'Could not add the downloads', errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => !d.open && close()}>
      <DialogSurface className="dlg-wide">
        <DialogBody>
          <DialogTitle>Add links</DialogTitle>
          <DialogContent>
            <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as TabId)} style={{ marginBottom: 10 }}>
              <Tab value="links">Links{entries.length ? ` (${entries.length})` : ''}</Tab>
              <Tab value="request">Request{nonGet || request.headers.length || request.cookies || request.profileId ? ' •' : ''}</Tab>
              <Tab value="options">Download options</Tab>
              <Tab value="post">Save / after download</Tab>
            </TabList>
            <div className="dlg-scroll">
              {tab === 'links' && (
                <>
                  <Field label="Links" hint={'One per line. "link | file name" sets a name. Lines starting with # are ignored. Free text is scanned for links.'}>
                    <Textarea className="mono" rows={9} resize="vertical" autoFocus value={text} placeholder={'https://example.com/file.zip\nhttps://example.com/data.bin | renamed.bin'} onChange={(_, d) => setText(d.value)} />
                  </Field>
                  <div className="row wrap">
                    <Button
                      size="small"
                      icon={<ClipboardPasteRegular />}
                      onClick={async () => {
                        const clip = (await attempt(api.readClipboard())) ?? '';
                        if (clip.trim()) setText((t) => (t.trim() ? `${t.replace(/\s+$/, '')}\n` : '') + clip);
                      }}
                    >
                      Paste clipboard
                    </Button>
                    <Button
                      size="small"
                      icon={<DocumentTextRegular />}
                      onClick={async () => {
                        const r = await attempt(api.pickLinksFile(), 'Could not read the file');
                        if (r) setText((t) => (t.trim() ? `${t.replace(/\s+$/, '')}\n` : '') + r.text);
                      }}
                    >
                      Import .txt…
                    </Button>
                    <Button size="small" icon={probing ? <Spinner size="tiny" /> : <SearchInfoRegular />} disabled={!entries.length} disabledFocusable={probing} onClick={check}>
                      Check first link
                    </Button>
                    <div className="grow" />
                    <Checkbox label="Detect multi-part sets and join them" checked={autoGroup} onChange={(_, d) => setAutoGroup(!!d.checked)} />
                  </div>
                  {looksLikeCurl && (
                    <MessageBar intent="info">
                      <MessageBarBody>This looks like a cURL command. Import it to take over its method, headers, cookies and payload.</MessageBarBody>
                      <MessageBarActions>
                        <Button size="small" appearance="primary" onClick={importCurl}>
                          Import cURL
                        </Button>
                      </MessageBarActions>
                    </MessageBar>
                  )}
                  {probe && (
                    <MessageBar intent={probe.ok ? 'success' : 'error'} layout="multiline">
                      <MessageBarBody>
                        {probe.ok ? (
                          <>
                            HTTP {probe.status} · {probe.size >= 0 ? formatBytes(probe.size) : 'size unknown'} · {probe.resumable ? 'resumable, multi-connection' : 'no range support (single connection)'}
                            {probe.fileName ? ` · ${probe.fileName}` : ''}
                            {probe.contentType ? ` · ${probe.contentType}` : ''}
                          </>
                        ) : (
                          probe.error || `HTTP ${probe.status}`
                        )}
                      </MessageBarBody>
                    </MessageBar>
                  )}
                  {entries.length > 0 && (
                    <div className="subtle-box small">
                      <b>{summary.total}</b> link{summary.total === 1 ? '' : 's'} from{' '}
                      {summary.hosts
                        .slice(0, 4)
                        .map((h) => `${h.host}${h.count > 1 ? ` (${h.count})` : ''}`)
                        .join(', ')}
                      {summary.hosts.length > 4 ? ` and ${summary.hosts.length - 4} more hosts` : ''}
                      {groups.map((g) => (
                        <div key={g.key} style={{ marginTop: 4 }}>
                          Multi-part set <b>{g.outputName}</b>: {g.urls.length} parts, {g.joinMode === 'concat' ? 'joined by concatenation' : 'extracted with 7-Zip'} after download
                          {g.missing.length ? <span style={{ color: 'var(--colorPaletteRedForeground1)' }}> · missing part{g.missing.length > 1 ? 's' : ''} {g.missing.slice(0, 8).join(', ')}</span> : null}
                        </div>
                      ))}
                    </div>
                  )}
                  {mediaLinks.length > 0 && (
                    <MessageBar intent="warning">
                      <MessageBarBody>
                        {mediaLinks.length === entries.length ? 'These links look' : `${mediaLinks.length} of these links look`} like streams or video pages (m3u8, mpd, video sites). The media downloader handles those.
                      </MessageBarBody>
                      <MessageBarActions>
                        <Button size="small" onClick={() => useApp.getState().openDialog({ type: 'add-media', text: mediaLinks.map((e) => e.url).join('\n') })}>
                          Open in media dialog
                        </Button>
                      </MessageBarActions>
                    </MessageBar>
                  )}
                </>
              )}
              {tab === 'request' && <RequestEditor value={request} onChange={setRequest} sampleUrl={entries[0]?.url} />}
              {tab === 'options' && (
                <>
                  <div className="grid2">
                    <Field label="File name" hint={single ? 'Empty = from the server (Content-Disposition) or the link.' : 'Only for a single link. Use "link | name" lines for several.'}>
                      <Input disabled={!single} value={single ? file.fileName : ''} onChange={(_, d) => setFile({ ...file, fileName: d.value })} />
                    </Field>
                    <PresetSelect value={preset} onChange={setPreset} kind="file" />
                  </div>
                  <div className="grid3">
                    <Field label="Connections per file" hint={`0 = default (${settings.network.splits}). Needs range support and GET.`}>
                      <Input type="number" min={0} max={64} value={String(file.splits)} onChange={(_, d) => setFile({ ...file, splits: Math.max(0, Math.min(64, parseInt(d.value, 10) || 0)) })} />
                    </Field>
                    <SizeField label="Speed limit per file" perSecond value={file.speedLimit} onCommit={(v) => setFile({ ...file, speedLimit: v })} />
                    <Field label="Engine" hint="aria2c also handles FTP, SFTP, magnet and torrent links.">
                      <Select value={engine} onChange={(_, d) => setEngine(d.value as typeof engine)}>
                        <option value="auto">Automatic</option>
                        <option value="http">Built-in HTTP engine</option>
                        <option value="aria2">aria2c</option>
                      </Select>
                    </Field>
                  </div>
                  <div className="grid2">
                    <Field label="Expected checksum" hint={single ? 'The download fails if the hash does not match.' : 'Only for a single link.'}>
                      <Input className="mono" disabled={!single} value={single ? file.checksum.value : ''} placeholder="hex digest" onChange={(_, d) => setFile({ ...file, checksum: { ...file.checksum, value: d.value.trim() } })} />
                    </Field>
                    <Field label="Algorithm">
                      <Select disabled={!single} value={file.checksum.algo} onChange={(_, d) => setFile({ ...file, checksum: { ...file.checksum, algo: d.value as HashAlgo | 'auto' } })}>
                        <option value="auto">Detect from length</option>
                        <option value="md5">MD5</option>
                        <option value="sha1">SHA-1</option>
                        <option value="sha256">SHA-256</option>
                        <option value="sha512">SHA-512</option>
                      </Select>
                    </Field>
                  </div>
                  <div className="subtle-box">
                    <Checkbox label="Extract archives after download (zip, 7z, rar, tar, gz …)" checked={file.extract.enabled} onChange={(_, d) => setFile({ ...file, extract: { ...file.extract, enabled: !!d.checked } })} />
                    {file.extract.enabled && (
                      <div className="grid3" style={{ marginTop: 8 }}>
                        <Field label="Archive password">
                          <Input type="password" value={file.extract.password} onChange={(_, d) => setFile({ ...file, extract: { ...file.extract, password: d.value } })} />
                        </Field>
                        <Checkbox label="Extract into a sub-folder" checked={file.extract.toSubfolder} onChange={(_, d) => setFile({ ...file, extract: { ...file.extract, toSubfolder: !!d.checked } })} />
                        <Checkbox label="Delete the archive afterwards" checked={file.extract.deleteArchive} onChange={(_, d) => setFile({ ...file, extract: { ...file.extract, deleteArchive: !!d.checked } })} />
                      </div>
                    )}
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
          </DialogContent>
          <DialogActions>
            <AddButtons disabled={!entries.length} busy={busy} onSubmit={submit} onCancel={close} />
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
