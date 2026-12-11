import { useMemo, useState } from 'react';
import { Button, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input, Select, Switch, Tab, TabList, Textarea } from '@fluentui/react-components';
import { AddRegular, ArrowExportRegular, ArrowImportRegular, DeleteRegular, EditRegular, TagMultipleRegular } from '@fluentui/react-icons';
import { defaultRequest } from '@shared/defaults';
import type { EngineId, MediaOptions, PostOptions, RequestOptions, SitePreset } from '@shared/types';
import { deepMerge, globToRegExp, isPlainObject } from '@shared/util';
import { api } from '../api';
import { useApp } from '../store';
import { attempt, notify } from '../ui';
import { PathField, SizeField } from '../components/common';
import { RequestEditor } from '../components/RequestEditor';

/** Keeps only the keys that differ from the defaults, so a preset overrides nothing it does not mention. */
function diff<T extends object>(value: T, base: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const b = (base as Record<string, unknown>)[k];
    if (isPlainObject(v) && isPlainObject(b)) {
      const d = diff(v, b);
      if (Object.keys(d).length) out[k] = { ...b, ...v };
    } else if (JSON.stringify(v) !== JSON.stringify(b)) out[k] = v;
  }
  return out as Partial<T>;
}

function matches(matchType: 'glob' | 'regex', pattern: string, url: string): boolean | null {
  if (!pattern || !url) return null;
  try {
    if (matchType === 'regex') return new RegExp(pattern, 'i').test(url);
    const re = globToRegExp(pattern);
    if (re.test(url)) return true;
    try {
      return re.test(new URL(url).host);
    } catch {
      return false;
    }
  } catch {
    return null;
  }
}

function summary(p: SitePreset): string {
  const a = p.apply;
  const parts: string[] = [];
  const r = a.request ?? {};
  if (r.headers?.length) parts.push(`${r.headers.length} header${r.headers.length === 1 ? '' : 's'}`);
  if (r.cookies) parts.push('cookies');
  if (r.profileId) parts.push('browser profile');
  if (r.userAgent) parts.push('user agent');
  if (r.referer) parts.push('referer');
  if (r.proxy) parts.push('proxy');
  if (r.method && r.method !== 'GET') parts.push(r.method);
  if (a.engine && a.engine !== 'auto') parts.push(`engine ${a.engine}`);
  if (a.file?.splits) parts.push(`${a.file.splits} connections`);
  if (a.file?.speedLimit) parts.push('speed limit');
  if (a.saveDir || a.subDir) parts.push('folder');
  if (a.post?.destination) parts.push(`destination ${a.post.destination}`);
  if (a.post?.scriptId !== undefined) parts.push('script');
  if (a.media && Object.keys(a.media).length) parts.push('media options');
  return parts.join(', ') || 'nothing set';
}

type TabId = 'request' | 'download' | 'media';

function PresetDialog(props: { preset: SitePreset; onClose: () => void }) {
  const p0 = props.preset;
  const settings = useApp((s) => s.settings)!;
  const [tab, setTab] = useState<TabId>('request');
  const [name, setName] = useState(p0.name);
  const [enabled, setEnabled] = useState(p0.enabled);
  const [matchType, setMatchType] = useState(p0.matchType);
  const [pattern, setPattern] = useState(p0.pattern);
  const [kind, setKind] = useState(p0.kind);
  const [testUrl, setTestUrl] = useState('');
  const [request, setRequest] = useState<RequestOptions>(() => deepMerge(defaultRequest(), p0.apply.request ?? {}));
  const [engine, setEngine] = useState<string>(p0.apply.engine ?? '');
  const [splits, setSplits] = useState(p0.apply.file?.splits ?? 0);
  const [speedLimit, setSpeedLimit] = useState(p0.apply.file?.speedLimit ?? 0);
  const [saveDir, setSaveDir] = useState(p0.apply.saveDir ?? '');
  const [subDir, setSubDir] = useState(p0.apply.subDir ?? '');
  const [destination, setDestination] = useState<string>(p0.apply.post?.destination ?? '');
  const [remote, setRemote] = useState(p0.apply.post?.remote ?? '');
  const [remotePath, setRemotePath] = useState(p0.apply.post?.remotePath ?? '');
  const [script, setScript] = useState<string>(p0.apply.post?.scriptId === undefined ? '*' : p0.apply.post.scriptId);
  const [mediaJson, setMediaJson] = useState(() => (p0.apply.media && Object.keys(p0.apply.media).length ? JSON.stringify(p0.apply.media, null, 2) : ''));

  const hit = useMemo(() => matches(matchType, pattern, testUrl.trim()), [matchType, pattern, testUrl]);
  const patternError = useMemo(() => {
    if (matchType !== 'regex' || !pattern) return '';
    try {
      new RegExp(pattern);
      return '';
    } catch (err) {
      return String(err);
    }
  }, [matchType, pattern]);

  const save = async () => {
    let media: Partial<MediaOptions> | undefined;
    if (mediaJson.trim()) {
      try {
        const parsed: unknown = JSON.parse(mediaJson);
        if (!isPlainObject(parsed)) throw new Error('Expected a JSON object');
        media = parsed as Partial<MediaOptions>;
      } catch (err) {
        setTab('media');
        notify('error', 'Media options are not valid JSON', String(err));
        return;
      }
    }
    const post: Partial<PostOptions> = {};
    if (destination) {
      post.destination = destination as PostOptions['destination'];
      if (remote) post.remote = remote;
      if (remotePath) post.remotePath = remotePath;
    }
    if (script !== '*') post.scriptId = script;
    const reqDiff = diff(request, defaultRequest());
    const preset: SitePreset = {
      id: p0.id,
      name: name.trim(),
      enabled,
      matchType,
      pattern: pattern.trim(),
      kind,
      apply: {
        ...(engine ? { engine: engine as EngineId | 'auto' } : {}),
        ...(Object.keys(reqDiff).length ? { request: reqDiff } : {}),
        ...(splits || speedLimit ? { file: { ...(splits ? { splits } : {}), ...(speedLimit ? { speedLimit } : {}) } } : {}),
        ...(media ? { media } : {}),
        ...(Object.keys(post).length ? { post } : {}),
        ...(saveDir ? { saveDir } : {}),
        ...(subDir ? { subDir } : {}),
      },
    };
    const saved = await attempt(api.savePreset(preset), 'Could not save the preset');
    if (saved) props.onClose();
  };

  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => !d.open && d.type !== 'backdropClick' && props.onClose()}>
      <DialogSurface className="dlg-wide">
        <DialogBody>
          <DialogTitle>{p0.id ? 'Edit site preset' : 'New site preset'}</DialogTitle>
          <DialogContent>
            <div className="dlg-scroll">
              <div className="grid2">
                <Field label="Name" required>
                  <Input autoFocus value={name} onChange={(_, d) => setName(d.value)} />
                </Field>
                <div style={{ display: 'flex', alignItems: 'flex-end' }}>
                  <Switch label="Enabled (used by auto-match)" checked={enabled} onChange={(_, d) => setEnabled(!!d.checked)} />
                </div>
              </div>
              <div className="grid3">
                <Field label="Match links by">
                  <Select value={matchType} onChange={(_, d) => setMatchType(d.value as SitePreset['matchType'])}>
                    <option value="glob">Wildcard (* and ?)</option>
                    <option value="regex">Regular expression</option>
                  </Select>
                </Field>
                <Field
                  label="Pattern"
                  required
                  validationState={patternError ? 'error' : 'none'}
                  validationMessage={patternError || undefined}
                  hint={matchType === 'glob' ? 'Matched against the whole link or just the host: *.example.com, https://cdn.example.com/files/*' : 'Case-insensitive, matched anywhere in the link.'}
                >
                  <Input className="mono" value={pattern} placeholder={matchType === 'glob' ? '*.example.com' : '^https://cdn\\d+\\.example\\.com/'} onChange={(_, d) => setPattern(d.value)} />
                </Field>
                <Field label="Applies to">
                  <Select value={kind} onChange={(_, d) => setKind(d.value as SitePreset['kind'])}>
                    <option value="any">File and media downloads</option>
                    <option value="file">File downloads only</option>
                    <option value="media">Media downloads only</option>
                  </Select>
                </Field>
              </div>
              <Field label="Test a link" validationState={hit === null ? 'none' : hit ? 'success' : 'warning'} validationMessage={hit === null ? undefined : hit ? 'This link matches the pattern.' : 'This link does not match.'}>
                <Input className="mono" value={testUrl} placeholder="https://…" onChange={(_, d) => setTestUrl(d.value)} />
              </Field>
              <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as TabId)}>
                <Tab value="request">Request</Tab>
                <Tab value="download">Download and destination</Tab>
                <Tab value="media">Media options</Tab>
              </TabList>
              {tab === 'request' && (
                <>
                  <div className="muted small">Only the fields you fill in here override the add dialog. Empty fields leave the dialog values alone.</div>
                  <RequestEditor value={request} onChange={setRequest} sampleUrl={testUrl} />
                </>
              )}
              {tab === 'download' && (
                <>
                  <div className="grid3">
                    <Field label="Engine">
                      <Select value={engine} onChange={(_, d) => setEngine(d.value)}>
                        <option value="">(do not change)</option>
                        <option value="http">Built-in HTTP engine</option>
                        <option value="aria2">aria2c</option>
                      </Select>
                    </Field>
                    <Field label="Connections per file" hint="0 = do not change">
                      <Input type="number" min={0} max={64} value={String(splits)} onChange={(_, d) => setSplits(Math.max(0, Math.min(64, parseInt(d.value, 10) || 0)))} />
                    </Field>
                    <SizeField label="Speed limit per file" perSecond zeroLabel="do not change" value={speedLimit} onCommit={setSpeedLimit} />
                  </div>
                  <div className="grid2">
                    <PathField label="Save to folder" hint="Empty = do not change" value={saveDir} onChange={setSaveDir} />
                    <Field label="Sub-folder" hint="Empty = do not change">
                      <Input value={subDir} onChange={(_, d) => setSubDir(d.value)} />
                    </Field>
                  </div>
                  <div className="grid2">
                    <Field label="Destination">
                      <Select value={destination} onChange={(_, d) => setDestination(d.value)}>
                        <option value="">(do not change)</option>
                        <option value="local">Local folder</option>
                        <option value="remote">Cloud remote only</option>
                        <option value="both">Local folder and cloud remote</option>
                      </Select>
                    </Field>
                    <Field label="User script">
                      <Select value={script} onChange={(_, d) => setScript(d.value)}>
                        <option value="*">(do not change)</option>
                        <option value="">None</option>
                        <option value="default">Default script</option>
                        {settings.plugins.script.scripts.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                      </Select>
                    </Field>
                  </div>
                  {destination && destination !== 'local' && (
                    <div className="grid2">
                      <Field label="Remote name" hint="Empty = default remote of the cloud plugin">
                        <Input className="mono" value={remote} onChange={(_, d) => setRemote(d.value)} />
                      </Field>
                      <Field label="Remote path">
                        <Input className="mono" value={remotePath} onChange={(_, d) => setRemotePath(d.value)} />
                      </Field>
                    </div>
                  )}
                </>
              )}
              {tab === 'media' && (
                <Field
                  label="Media option overrides (JSON)"
                  hint='Any subset of the media options, e.g. {"downloader":"ffmpeg","concurrentFragments":8,"extraArgs":"--hls-use-mpegts","subtitles":{"enabled":true,"langs":"en.*"}}. The Options tab of a media download shows all keys.'
                >
                  <Textarea className="mono" rows={8} resize="vertical" value={mediaJson} placeholder="{ }" onChange={(_, d) => setMediaJson(d.value)} />
                </Field>
              )}
            </div>
          </DialogContent>
          <DialogActions>
            <Button onClick={props.onClose}>Cancel</Button>
            <Button appearance="primary" disabled={!name.trim() || !pattern.trim() || !!patternError} onClick={save}>
              Save preset
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

export function PresetsPage() {
  const presets = useApp((s) => s.presets);
  const [editing, setEditing] = useState<SitePreset | null>(null);
  const blank: SitePreset = { id: '', name: '', enabled: true, matchType: 'glob', pattern: '', kind: 'any', apply: {} };

  return (
    <div className="page">
      <div className="page-inner">
        <div className="row">
          <div className="grow">
            <h1>Site presets</h1>
          </div>
          <Button icon={<ArrowImportRegular />} onClick={() => void attempt(api.importPresets(), 'Import failed').then((r) => r && notify('success', 'Presets imported'))}>
            Import
          </Button>
          <Button icon={<ArrowExportRegular />} disabled={!presets.length} onClick={() => void attempt(api.exportPresets(), 'Export failed').then((p) => p && notify('success', 'Presets exported', p))}>
            Export
          </Button>
          <Button appearance="primary" icon={<AddRegular />} onClick={() => setEditing(blank)}>
            New preset
          </Button>
        </div>
        <p className="lead">A preset stores the headers, cookies, profile, proxy, engine and destination for links of one site. With “Auto-match by link” in the add dialogs, the first enabled preset whose pattern matches is applied on top of the dialog values.</p>
        {presets.length === 0 ? (
          <div className="section">
            <div className="empty">
              <TagMultipleRegular />
              <div className="title">No presets yet</div>
              <div>Create one for a site that always needs the same Referer, token header or login profile.</div>
            </div>
          </div>
        ) : (
          <div className="section">
            <table className="list-table">
              <thead>
                <tr>
                  <th>On</th>
                  <th>Name</th>
                  <th>Pattern</th>
                  <th>Applies</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {presets.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <Switch checked={p.enabled} aria-label={`Enable ${p.name}`} onChange={(_, d) => void attempt(api.savePreset({ ...p, enabled: !!d.checked }))} />
                    </td>
                    <td>
                      <b>{p.name}</b>
                      <div className="muted small">{p.kind === 'any' ? 'file + media' : p.kind}</div>
                    </td>
                    <td className="mono small">
                      {p.pattern}
                      <div className="muted">{p.matchType}</div>
                    </td>
                    <td className="small">{summary(p)}</td>
                    <td>
                      <div className="row end">
                        <Button size="small" icon={<EditRegular />} onClick={() => setEditing(p)}>
                          Edit
                        </Button>
                        <Button
                          size="small"
                          icon={<DeleteRegular />}
                          aria-label="Delete preset"
                          onClick={() => {
                            if (window.confirm(`Delete the preset "${p.name}"?`)) void attempt(api.deletePreset(p.id));
                          }}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {editing && <PresetDialog key={editing.id || 'new'} preset={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}
