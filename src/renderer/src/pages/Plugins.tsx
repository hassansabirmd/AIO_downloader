import { useEffect, useState } from 'react';
import { Button, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input, Link, Menu, MenuButton, MenuItem, MenuList, MenuPopover, MenuTrigger, MessageBar, MessageBarActions, MessageBarBody, Radio, Select, Spinner, Switch } from '@fluentui/react-components';
import { AddRegular, ArrowSyncRegular, BeakerRegular, CloudArrowUpRegular, CodeRegular, DeleteRegular, EditRegular, FolderOpenRegular, PlugConnectedRegular, TableRegular, WindowConsoleRegular } from '@fluentui/react-icons';
import type { RcloneRemote, RcloneRemoteSpec, ScriptDef, Settings, SheetStatus } from '@shared/types';
import { uid } from '@shared/util';
import { api } from '../api';
import { useApp } from '../store';
import { attempt, notify } from '../ui';
import { CommitInput, errorText, KeyValueEditor, PathField, Section } from '../components/common';
import { patchSettings } from './Settings';

interface RemoteField {
  key: string;
  label: string;
  hint?: string;
  secret?: boolean;
  required?: boolean;
  options?: string[];
  value?: string;
}

interface RemoteKind {
  id: string;
  label: string;
  type: string;
  oauth?: boolean;
  note?: string;
  fixed?: Record<string, string>;
  fields: RemoteField[];
  /** Turns the form values into rclone options (used where the form asks for something friendlier than the raw key). */
  build?: (values: Record<string, string>) => Record<string, string>;
}

const REMOTE_KINDS: RemoteKind[] = [
  {
    id: 'drive',
    label: 'Google Drive',
    type: 'drive',
    oauth: true,
    note: 'Your browser opens for the Google sign-in. Uploads go to the folder given as remote path, e.g. Backups/2026.',
    fields: [
      { key: 'scope', label: 'Access', options: ['drive', 'drive.file'], value: 'drive', hint: 'drive = all files, drive.file = only files created by this app.' },
      { key: 'root_folder_id', label: 'Root folder ID (optional)', hint: 'Limits the remote to one folder; the ID is the last part of the folder link.' },
      { key: 'client_id', label: 'Own OAuth client ID (optional)', hint: 'Recommended for heavy use; avoids the shared rclone quota.' },
      { key: 'client_secret', label: 'Own OAuth client secret (optional)', secret: true },
    ],
  },
  { id: 'onedrive', label: 'Microsoft OneDrive', type: 'onedrive', oauth: true, note: 'Your browser opens for the Microsoft sign-in. The default drive of the account is used.', fields: [] },
  { id: 'dropbox', label: 'Dropbox', type: 'dropbox', oauth: true, note: 'Your browser opens for the Dropbox sign-in.', fields: [] },
  {
    id: 'r2',
    label: 'Cloudflare R2',
    type: 's3',
    note: 'Create an R2 API token (Object Read & Write) in the Cloudflare dashboard. The remote path starts with the bucket name: my-bucket/folder.',
    fixed: { provider: 'Cloudflare', region: 'auto', acl: 'private', no_check_bucket: 'true' },
    fields: [
      { key: 'account', label: 'Account ID', required: true, hint: 'Shown on the R2 overview page.' },
      { key: 'access_key_id', label: 'Access key ID', required: true },
      { key: 'secret_access_key', label: 'Secret access key', required: true, secret: true },
    ],
    build: (v) => ({ access_key_id: v.access_key_id, secret_access_key: v.secret_access_key, endpoint: `https://${v.account}.r2.cloudflarestorage.com` }),
  },
  {
    id: 's3',
    label: 'Amazon S3 or S3-compatible',
    type: 's3',
    note: 'The remote path starts with the bucket name.',
    fields: [
      { key: 'provider', label: 'Provider', options: ['AWS', 'Minio', 'Wasabi', 'DigitalOcean', 'Backblaze', 'Other'], value: 'AWS' },
      { key: 'access_key_id', label: 'Access key ID', required: true },
      { key: 'secret_access_key', label: 'Secret access key', required: true, secret: true },
      { key: 'region', label: 'Region', hint: 'e.g. eu-central-1' },
      { key: 'endpoint', label: 'Endpoint (S3-compatible services)', hint: 'e.g. https://s3.eu-central-2.wasabisys.com' },
    ],
  },
  {
    id: 'b2',
    label: 'Backblaze B2',
    type: 'b2',
    note: 'The remote path starts with the bucket name.',
    fields: [
      { key: 'account', label: 'Application key ID', required: true },
      { key: 'key', label: 'Application key', required: true, secret: true },
    ],
  },
  {
    id: 'sftp',
    label: 'SFTP server',
    type: 'sftp',
    fields: [
      { key: 'host', label: 'Host', required: true },
      { key: 'port', label: 'Port', value: '22' },
      { key: 'user', label: 'User name', required: true },
      { key: 'pass', label: 'Password', secret: true, hint: 'Leave empty to use a key file.' },
      { key: 'key_file', label: 'Private key file (optional)' },
    ],
  },
  {
    id: 'webdav',
    label: 'WebDAV / Nextcloud',
    type: 'webdav',
    fields: [
      { key: 'url', label: 'WebDAV URL', required: true, hint: 'Nextcloud: https://host/remote.php/dav/files/USER' },
      { key: 'vendor', label: 'Server type', options: ['nextcloud', 'owncloud', 'sharepoint', 'other'], value: 'nextcloud' },
      { key: 'user', label: 'User name' },
      { key: 'pass', label: 'Password', secret: true },
    ],
  },
  {
    id: 'ftp',
    label: 'FTP server',
    type: 'ftp',
    fields: [
      { key: 'host', label: 'Host', required: true },
      { key: 'port', label: 'Port', value: '21' },
      { key: 'user', label: 'User name' },
      { key: 'pass', label: 'Password', secret: true },
    ],
  },
  { id: 'alias', label: 'Local or network folder', type: 'alias', note: 'Copies finished files to another folder or a mapped network share.', fields: [{ key: 'remote', label: 'Folder path', required: true, hint: 'e.g. D:\\Archive or \\\\nas\\share\\downloads' }] },
];

function RemoteDialog(props: { onClose: (created: boolean) => void }) {
  const [kindId, setKindId] = useState('drive');
  const [name, setName] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const kind = REMOTE_KINDS.find((k) => k.id === kindId)!;
  const value = (f: RemoteField) => values[f.key] ?? f.value ?? '';
  const nameOk = /^[\w][\w .+@-]*$/.test(name.trim());
  const ready = nameOk && kind.fields.every((f) => !f.required || value(f).trim());

  const create = async () => {
    setBusy(true);
    try {
      const entered: Record<string, string> = {};
      for (const f of kind.fields) {
        const v = value(f).trim();
        if (v) entered[f.key] = v;
      }
      const options = { ...(kind.fixed ?? {}), ...(kind.build ? kind.build(entered) : entered) };
      const spec: RcloneRemoteSpec = { name: name.trim(), type: kind.type, options, oauth: !!kind.oauth };
      const r = await api.rcloneCreateRemote(spec);
      if (r.ok) {
        notify('success', `Remote "${spec.name}" created`);
        props.onClose(true);
      } else notify('error', 'rclone could not create the remote', r.error);
    } catch (err) {
      notify('error', 'Could not create the remote', errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => !d.open && d.type !== 'backdropClick' && !busy && props.onClose(false)}>
      <DialogSurface className="dlg-mid">
        <DialogBody>
          <DialogTitle>Add a cloud remote</DialogTitle>
          <DialogContent>
            <div className="dlg-scroll">
              <div className="grid2">
                <Field label="Storage">
                  <Select
                    value={kindId}
                    onChange={(_, d) => {
                      setKindId(d.value);
                      setValues({});
                    }}
                  >
                    {REMOTE_KINDS.map((k) => (
                      <option key={k.id} value={k.id}>
                        {k.label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Remote name" required validationState={name && !nameOk ? 'error' : 'none'} validationMessage={name && !nameOk ? 'Letters, digits, space and _ . + @ - only.' : undefined} hint="Your own short name, e.g. gdrive or r2-backup.">
                  <Input className="mono" autoFocus value={name} onChange={(_, d) => setName(d.value)} />
                </Field>
              </div>
              {kind.note ? <div className="muted small">{kind.note}</div> : null}
              {kind.fields.map((f) => (
                <Field key={f.key} label={f.label} hint={f.hint} required={f.required}>
                  {f.options ? (
                    <Select value={value(f)} onChange={(_, d) => setValues({ ...values, [f.key]: d.value })}>
                      {f.options.map((o) => (
                        <option key={o}>{o}</option>
                      ))}
                    </Select>
                  ) : (
                    <Input className="mono" type={f.secret ? 'password' : 'text'} value={value(f)} onChange={(_, d) => setValues({ ...values, [f.key]: d.value })} />
                  )}
                </Field>
              ))}
              {busy && kind.oauth ? (
                <MessageBar intent="info">
                  <MessageBarBody>Waiting for the sign-in in your browser. This dialog continues when the browser page says “Success”.</MessageBarBody>
                </MessageBar>
              ) : null}
            </div>
          </DialogContent>
          <DialogActions>
            <Button disabled={busy} onClick={() => props.onClose(false)}>
              Cancel
            </Button>
            <Button appearance="primary" disabled={!ready} disabledFocusable={busy} icon={busy ? <Spinner size="tiny" /> : undefined} onClick={create}>
              {kind.oauth ? 'Sign in and create' : 'Create remote'}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

function CloudSection({ s }: { s: Settings }) {
  const rc = s.plugins.rclone;
  const rclone = useApp((st) => st.binaries.find((b) => b.name === 'rclone'));
  const [remotes, setRemotes] = useState<RcloneRemote[]>([]);
  const [loading, setLoading] = useState(false);
  const [adding, setAdding] = useState(false);
  const [testing, setTesting] = useState('');
  const installed = !!rclone?.found;
  const set = (patch: Partial<Settings['plugins']['rclone']>) => patchSettings({ plugins: { rclone: patch } });

  const reload = async () => {
    if (!installed) return;
    setLoading(true);
    try {
      setRemotes(await api.rcloneListRemotes());
    } catch (err) {
      notify('error', 'Could not list the remotes', errorText(err));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [installed]);

  const test = async (name: string) => {
    setTesting(name);
    const r = await attempt(api.rcloneTestRemote(name), 'Test failed');
    setTesting('');
    if (r) notify(r.ok ? 'success' : 'error', r.ok ? `"${name}" works` : `"${name}" failed`, r.output.slice(0, 400));
  };

  return (
    <Section
      title="Cloud upload (rclone)"
      desc="Uploads finished files to Google Drive, OneDrive, Cloudflare R2, S3 and 70+ other storages instead of, or in addition to, the local folder."
      actions={<Switch checked={rc.enabled} onChange={(_, d) => set({ enabled: !!d.checked })} aria-label="Enable cloud upload" />}
    >
      {!installed && (
        <MessageBar intent="warning">
          <MessageBarBody>rclone is not installed yet. It is downloaded once from rclone.org.</MessageBarBody>
          <MessageBarActions>
            <Button size="small" appearance="primary" disabled={rclone?.installing} onClick={() => void attempt(api.installBinary('rclone'))}>
              {rclone?.installing ? 'Installing…' : 'Install rclone'}
            </Button>
          </MessageBarActions>
        </MessageBar>
      )}
      <div className="row">
        <b className="grow">Remotes</b>
        <Button size="small" icon={<ArrowSyncRegular />} disabled={!installed || loading} onClick={() => void reload()}>
          Refresh
        </Button>
        <Button size="small" icon={<WindowConsoleRegular />} disabled={!installed} title="Opens rclone's own interactive configuration for backends not listed here" onClick={() => void attempt(api.rcloneOpenConfig(), 'Could not open rclone config')}>
          Advanced (rclone config)
        </Button>
        <Button size="small" appearance="primary" icon={<AddRegular />} disabled={!installed} onClick={() => setAdding(true)}>
          Add remote
        </Button>
      </div>
      {remotes.length ? (
        <table className="list-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Type</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {remotes.map((r) => (
              <tr key={r.name}>
                <td className="mono">
                  {r.name}
                  {rc.defaultRemote === r.name ? <span className="pill run" style={{ marginLeft: 8 }}>default</span> : null}
                </td>
                <td>{r.type}</td>
                <td>
                  <div className="row end">
                    <Button size="small" disabledFocusable={testing === r.name} icon={testing === r.name ? <Spinner size="tiny" /> : <BeakerRegular />} onClick={() => void test(r.name)}>
                      Test
                    </Button>
                    <Button size="small" disabled={rc.defaultRemote === r.name} onClick={() => set({ defaultRemote: r.name })}>
                      Make default
                    </Button>
                    <Button
                      size="small"
                      icon={<DeleteRegular />}
                      aria-label={`Delete remote ${r.name}`}
                      onClick={() => {
                        if (!window.confirm(`Delete the remote "${r.name}" from this app? Files in the storage are not touched.`)) return;
                        void attempt(api.rcloneDeleteRemote(r.name)).then(() => {
                          if (rc.defaultRemote === r.name) set({ defaultRemote: '' });
                          void reload();
                        });
                      }}
                    />
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="muted">{loading ? 'Loading…' : installed ? 'No remotes configured yet.' : 'Install rclone to add remotes.'}</div>
      )}
      <div className="grid3">
        <Field label="Default destination for new downloads">
          <Select value={rc.defaultDestination} onChange={(_, d) => set({ defaultDestination: d.value as Settings['plugins']['rclone']['defaultDestination'] })}>
            <option value="local">Local folder</option>
            <option value="remote">Cloud remote only (local copy removed after upload)</option>
            <option value="both">Local folder and cloud remote</option>
          </Select>
        </Field>
        <Field label="Default remote">
          <Select value={rc.defaultRemote} onChange={(_, d) => set({ defaultRemote: d.value })}>
            <option value="">(none)</option>
            {remotes.map((r) => (
              <option key={r.name}>{r.name}</option>
            ))}
            {rc.defaultRemote && !remotes.some((r) => r.name === rc.defaultRemote) ? <option value={rc.defaultRemote}>{rc.defaultRemote} (not found)</option> : null}
          </Select>
        </Field>
        <Field label="Default remote path" hint="Placeholders: {yyyy} {mm} {dd} {date} {host} {kind} {id}. For R2 / S3 / B2 start with the bucket.">
          <CommitInput mono value={rc.defaultPath} placeholder="downloads/{yyyy}-{mm}" onCommit={(v) => set({ defaultPath: v.trim() })} />
        </Field>
      </div>
      <div className="grid2">
        <Field label="Upload bandwidth limit" hint="rclone --bwlimit value, e.g. 2M or 08:00,512k 23:00,off. Empty = unlimited.">
          <CommitInput mono value={rc.bwlimit} onCommit={(v) => set({ bwlimit: v.trim() })} />
        </Field>
        <Field label="Extra rclone flags" hint="e.g. --transfers 4 --drive-chunk-size 64M --s3-upload-concurrency 8">
          <CommitInput mono value={rc.extraFlags} onCommit={(v) => set({ extraFlags: v })} />
        </Field>
      </div>
      {adding && (
        <RemoteDialog
          onClose={(created) => {
            setAdding(false);
            if (created) void reload();
          }}
        />
      )}
    </Section>
  );
}

function ScriptDialog(props: { def: ScriptDef; onClose: () => void; onSave: (def: ScriptDef) => void }) {
  const [def, setDef] = useState<ScriptDef>(props.def);
  const set = (patch: Partial<ScriptDef>) => setDef({ ...def, ...patch });
  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => !d.open && d.type !== 'backdropClick' && props.onClose()}>
      <DialogSurface className="dlg-mid">
        <DialogBody>
          <DialogTitle>{props.def.name ? 'Edit script' : 'Add script'}</DialogTitle>
          <DialogContent>
            <div className="dlg-scroll">
              <div className="grid2">
                <Field label="Name" required>
                  <Input autoFocus value={def.name} onChange={(_, d) => set({ name: d.value })} />
                </Field>
                <Field label="Type">
                  <Select value={def.mode} onChange={(_, d) => set({ mode: d.value as ScriptDef['mode'], target: '' })}>
                    <option value="js">JavaScript module (runs in the bundled Node.js)</option>
                    <option value="command">External command (Python, PowerShell, exe …)</option>
                  </Select>
                </Field>
              </div>
              {def.mode === 'js' ? (
                <PathField label="Script file (.js / .cjs)" hint="A CommonJS module exporting beforeDownload(ctx) and/or transform(ctx)." file filters={[{ name: 'JavaScript', extensions: ['js', 'cjs', 'mjs'] }]} value={def.target} onChange={(v) => set({ target: v })} />
              ) : (
                <>
                  <Field label="Command line" required hint={'The request JSON is written to its standard input, e.g. python "C:\\scripts\\encrypt.py" or pwsh -NoProfile -File "C:\\scripts\\encrypt.ps1"'}>
                    <Input className="mono" value={def.target} onChange={(_, d) => set({ target: d.value })} />
                  </Field>
                  <Switch label="Run through the system shell (needed for pipes, && and .bat files)" checked={def.useShell} onChange={(_, d) => set({ useShell: !!d.checked })} />
                </>
              )}
              <div className="grid2">
                <Field label="Timeout per call" hint="Seconds; 0 = no limit. Large files need a generous value.">
                  <Input type="number" min={0} value={String(def.timeoutSec)} onChange={(_, d) => set({ timeoutSec: Math.max(0, parseInt(d.value, 10) || 0) })} />
                </Field>
              </div>
              <Field label="Parameters" hint="Passed to the script as ctx.params / request.params, e.g. a passphrase or a folder layout.">
                <KeyValueEditor value={def.params} onChange={(params) => set({ params })} addLabel="Add parameter" />
              </Field>
            </div>
          </DialogContent>
          <DialogActions>
            <Button onClick={props.onClose}>Cancel</Button>
            <Button appearance="primary" disabled={!def.name.trim() || !def.target.trim()} onClick={() => props.onSave({ ...def, name: def.name.trim(), target: def.target.trim() })}>
              Save
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

function ScriptSection({ s }: { s: Settings }) {
  const sc = s.plugins.script;
  const [editing, setEditing] = useState<ScriptDef | null>(null);
  const set = (patch: Partial<Settings['plugins']['script']>) => patchSettings({ plugins: { script: patch } });
  const blank = (): ScriptDef => ({ id: uid('sc_'), name: '', mode: 'js', target: '', timeoutSec: 600, params: {}, useShell: false });

  const save = (def: ScriptDef) => {
    const exists = sc.scripts.some((x) => x.id === def.id);
    set({ scripts: exists ? sc.scripts.map((x) => (x.id === def.id ? def : x)) : [...sc.scripts, def], defaultScriptId: sc.defaultScriptId || def.id });
    setEditing(null);
  };

  const addExample = async (kind: 'js' | 'python' | 'powershell') => {
    const file = await attempt(api.createExampleScript(kind), 'Could not create the example');
    if (!file) return;
    const def: ScriptDef =
      kind === 'js'
        ? { ...blank(), name: 'AES-256-GCM encrypt (JavaScript)', target: file }
        : kind === 'python'
          ? { ...blank(), name: 'AES-256-GCM encrypt (Python)', mode: 'command', target: `python "${file}"` }
          : { ...blank(), name: 'AES-256-GCM encrypt (PowerShell)', mode: 'command', target: `pwsh -NoProfile -File "${file}"` };
    set({ scripts: [...sc.scripts, def], defaultScriptId: sc.defaultScriptId || def.id });
    notify('success', 'Example script added', file);
  };

  return (
    <Section
      title="User scripts"
      desc="Run your own code on every finished download before it is saved or uploaded: encrypt, rename, sort into nested folders. Scripts can also rename or skip a download before it starts."
      actions={<Switch checked={sc.enabled} onChange={(_, d) => set({ enabled: !!d.checked })} aria-label="Enable user scripts" />}
    >
      <div className="row">
        <div className="grow muted small">
          The contract (JSON in, JSON lines out) is described in the <Link onClick={() => useApp.getState().setPage('help', 'scripting')}>scripting guide</Link>. Scripts run with your user rights.
        </div>
        <Menu>
          <MenuTrigger disableButtonEnhancement>
            <MenuButton size="small">Add example</MenuButton>
          </MenuTrigger>
          <MenuPopover>
            <MenuList>
              <MenuItem onClick={() => void addExample('js')}>AES-256-GCM encryption — JavaScript</MenuItem>
              <MenuItem onClick={() => void addExample('python')}>AES-256-GCM encryption — Python</MenuItem>
              <MenuItem onClick={() => void addExample('powershell')}>AES-256-GCM encryption — PowerShell 7</MenuItem>
            </MenuList>
          </MenuPopover>
        </Menu>
        <Button size="small" appearance="primary" icon={<AddRegular />} onClick={() => setEditing(blank())}>
          Add script
        </Button>
      </div>
      {sc.scripts.length ? (
        <table className="list-table">
          <thead>
            <tr>
              <th>Default</th>
              <th>Name</th>
              <th>Type</th>
              <th>Target</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {sc.scripts.map((d) => (
              <tr key={d.id}>
                <td>
                  <Radio checked={sc.defaultScriptId === d.id} onChange={() => set({ defaultScriptId: d.id })} aria-label={`Use ${d.name} by default`} />
                </td>
                <td>
                  <b>{d.name}</b>
                </td>
                <td>{d.mode === 'js' ? 'JavaScript' : 'Command'}</td>
                <td className="mono small" style={{ maxWidth: 320, overflowWrap: 'anywhere' }}>
                  {d.target}
                </td>
                <td>
                  <div className="row end">
                    <Button size="small" icon={<BeakerRegular />} onClick={() => useApp.getState().setPage('scripts', d.id)}>
                      Test
                    </Button>
                    {d.mode === 'js' ? <Button size="small" icon={<FolderOpenRegular />} aria-label="Open script file" title="Open the script file" onClick={() => void attempt(api.openPath(d.target))} /> : null}
                    <Button size="small" icon={<EditRegular />} aria-label="Edit" onClick={() => setEditing(d)} />
                    <Button
                      size="small"
                      icon={<DeleteRegular />}
                      aria-label="Delete"
                      onClick={() => {
                        if (!window.confirm(`Remove the script "${d.name}" from the list? The file itself is kept.`)) return;
                        const scripts = sc.scripts.filter((x) => x.id !== d.id);
                        set({ scripts, defaultScriptId: sc.defaultScriptId === d.id ? (scripts[0]?.id ?? '') : sc.defaultScriptId });
                      }}
                    />
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="muted">No scripts yet. Add your own or start from an example.</div>
      )}
      {editing && <ScriptDialog key={editing.id} def={editing} onClose={() => setEditing(null)} onSave={save} />}
    </Section>
  );
}

function SheetSection({ s }: { s: Settings }) {
  const sh = s.plugins.sheet;
  const [status, setStatus] = useState<SheetStatus | null>(null);
  const set = (patch: Partial<Settings['plugins']['sheet']>) => patchSettings({ plugins: { sheet: patch } });
  const refresh = () =>
    void api.sheetStatus().then(setStatus, () => {});
  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => window.clearInterval(timer);
  }, [sh.enabled, sh.dir, sh.xlsx, sh.csv]);

  return (
    <Section
      title="Spreadsheet log"
      desc="Writes one row per finished file: link, names, size, hashes, where it was saved or uploaded, times, speed and the data returned by your script (encryption keys)."
      actions={<Switch checked={sh.enabled} onChange={(_, d) => set({ enabled: !!d.checked })} aria-label="Enable spreadsheet log" />}
    >
      <PathField label="Folder" hint="Empty = the history folder inside the app data folder." value={sh.dir} placeholder={status?.dir} onChange={(v) => set({ dir: v })} />
      <div className="row wrap">
        <Switch label="Excel workbook (downloads.xlsx)" checked={sh.xlsx} onChange={(_, d) => set({ xlsx: !!d.checked })} />
        <Switch label="CSV file (downloads.csv)" checked={sh.csv} onChange={(_, d) => set({ csv: !!d.checked })} />
        <Switch label="Include failed downloads" checked={sh.includeFailed} onChange={(_, d) => set({ includeFailed: !!d.checked })} />
        <Switch label="Include encryption keys" checked={sh.includeKeys} onChange={(_, d) => set({ includeKeys: !!d.checked })} />
      </div>
      {sh.includeKeys && sh.enabled && (
        <MessageBar intent="warning">
          <MessageBarBody>Keys, IVs and passwords returned by scripts are written to the spreadsheet in plain text. Anyone who can read that file can decrypt your files. Keep it somewhere safe.</MessageBarBody>
        </MessageBar>
      )}
      {status && (
        <div className="subtle-box small">
          <b>{status.rows}</b> row{status.rows === 1 ? '' : 's'} logged
          {status.pending ? <span className="pill warn" style={{ marginLeft: 8 }}>workbook update pending</span> : null}
          {status.lastError ? <div style={{ color: 'var(--colorPaletteRedForeground1)', marginTop: 4 }}>{status.lastError}</div> : null}
          <div className="mono muted" style={{ marginTop: 4 }}>
            {sh.xlsx ? status.xlsxPath : ''}
            {sh.xlsx && sh.csv ? ' · ' : ''}
            {sh.csv ? status.csvPath : ''}
          </div>
        </div>
      )}
      <div className="row wrap">
        <Button icon={<FolderOpenRegular />} disabled={!status?.dir} onClick={() => status && void attempt(api.openPath(status.dir))}>
          Open folder
        </Button>
        <Button icon={<TableRegular />} disabled={!status?.rows || !sh.xlsx} onClick={() => status && void attempt(api.openPath(status.xlsxPath))}>
          Open workbook
        </Button>
        <Button icon={<ArrowSyncRegular />} disabled={!status?.rows} title="Rewrites the workbook and CSV from the internal journal" onClick={() => void attempt(api.sheetRebuild(), 'Rebuild failed').then((r) => r && (setStatus(r), notify('success', 'Spreadsheet rebuilt')))}>
          Rebuild files
        </Button>
      </div>
    </Section>
  );
}

export function PluginsPage() {
  const s = useApp((st) => st.settings)!;
  return (
    <div className="page">
      <div className="page-inner">
        <h1>Plugins</h1>
        <p className="lead">
          Plugins hook into the pipeline of every download: <b>download → verify → extract → transcode → script → save / upload → log</b>. Each download can opt in or out in the add dialog (tab “Save / after download”).
        </p>
        <div className="row" style={{ marginBottom: 14, gap: 18 }}>
          <span className="row muted small">
            <CodeRegular /> script {s.plugins.script.enabled ? 'on' : 'off'}
          </span>
          <span className="row muted small">
            <CloudArrowUpRegular /> cloud upload {s.plugins.rclone.enabled ? 'on' : 'off'}
          </span>
          <span className="row muted small">
            <TableRegular /> spreadsheet {s.plugins.sheet.enabled ? 'on' : 'off'}
          </span>
          <span className="row muted small">
            <PlugConnectedRegular /> <Link onClick={() => useApp.getState().setPage('help', 'plugins')}>Plugin guide</Link>
          </span>
        </div>
        <CloudSection s={s} />
        <ScriptSection s={s} />
        <SheetSection s={s} />
      </div>
    </div>
  );
}
