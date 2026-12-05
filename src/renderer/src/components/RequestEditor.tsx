import { useEffect, useState } from 'react';
import { Button, Checkbox, Field, Input, Select, Textarea } from '@fluentui/react-components';
import { ArrowImportRegular, GlobeRegular } from '@fluentui/react-icons';
import type { PostOptions, RcloneRemote, RequestOptions } from '@shared/types';
import { api } from '../api';
import { useApp } from '../store';
import { HeadersEditor, PathField } from './common';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

/** Request settings shared by the file and media dialogs and by site presets. */
export function RequestEditor(props: { value: RequestOptions; onChange: (v: RequestOptions) => void; media?: boolean; sampleUrl?: string }) {
  const r = props.value;
  const profiles = useApp((s) => s.profiles);
  const settings = useApp((s) => s.settings);
  const set = (patch: Partial<RequestOptions>) => props.onChange({ ...r, ...patch });
  const customMethod = !METHODS.includes(r.method);
  const hasBody = !props.media && r.method !== 'GET' && r.method !== 'HEAD';

  return (
    <>
      {!props.media && (
        <div className="grid2">
          <Field label="Method" hint="Anything other than GET downloads over a single connection and is not probed.">
            <div className="row">
              <Select style={{ minWidth: 130 }} value={customMethod ? 'CUSTOM' : r.method} onChange={(_, d) => set({ method: d.value === 'CUSTOM' ? 'PROPFIND' : d.value })}>
                {METHODS.map((m) => (
                  <option key={m}>{m}</option>
                ))}
                <option value="CUSTOM">Custom…</option>
              </Select>
              {customMethod && <Input className="mono grow" value={r.method} onChange={(_, d) => set({ method: d.value.toUpperCase().replace(/[^A-Z-]/g, '') })} />}
            </div>
          </Field>
          <Field label="Payload type">
            <Select disabled={!hasBody} value={r.body.mode} onChange={(_, d) => set({ body: { ...r.body, mode: d.value as RequestOptions['body']['mode'] } })}>
              <option value="none">No payload</option>
              <option value="json">JSON</option>
              <option value="form">Form (urlencoded)</option>
              <option value="raw">Raw text</option>
            </Select>
          </Field>
        </div>
      )}
      {hasBody && r.body.mode !== 'none' && (
        <>
          <Field label="Payload" hint={r.body.mode === 'form' ? 'Either a=1&b=2 or one key=value pair per line.' : undefined}>
            <Textarea className="mono" rows={4} resize="vertical" value={r.body.text} onChange={(_, d) => set({ body: { ...r.body, text: d.value } })} />
          </Field>
          <Field label="Content-Type override" hint="Leave empty to use the default for the payload type.">
            <Input className="mono" value={r.body.contentType} placeholder={r.body.mode === 'json' ? 'application/json' : r.body.mode === 'form' ? 'application/x-www-form-urlencoded' : ''} onChange={(_, d) => set({ body: { ...r.body, contentType: d.value } })} />
          </Field>
        </>
      )}

      <Field label="Headers">
        <HeadersEditor value={r.headers} onChange={(headers) => set({ headers })} />
      </Field>

      <div className="grid2">
        <Field label="User-Agent" hint="Empty = profile or default user agent.">
          <Input className="mono" value={r.userAgent} placeholder={settings?.network.userAgent} onChange={(_, d) => set({ userAgent: d.value })} />
        </Field>
        <Field label="Referer">
          <Input className="mono" value={r.referer} placeholder="https://example.com/page" onChange={(_, d) => set({ referer: d.value })} />
        </Field>
      </div>

      <Field label="Cookies" hint='Cookie header value, e.g. "session=abc; token=xyz". Sent to the link&apos;s host only.'>
        <div className="row top">
          <Textarea className="mono grow" rows={2} resize="vertical" value={r.cookies} onChange={(_, d) => set({ cookies: d.value })} />
          <Button
            icon={<ArrowImportRegular />}
            onClick={async () => {
              const res = await api.pickCookiesFile();
              if (res) set({ cookies: res.cookies });
            }}
          >
            Import file
          </Button>
        </div>
      </Field>

      <div className="grid2">
        <Field label="Browser profile" hint="Cookies of the profile are attached at download time. Log in first under Browser Profiles.">
          <div className="row">
            <Select className="grow" value={r.profileId} onChange={(_, d) => set({ profileId: d.value, transport: d.value ? r.transport : 'node' })}>
              <option value="">None</option>
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
            <Button icon={<GlobeRegular />} disabled={!r.profileId} onClick={() => api.openProfileBrowser(r.profileId, props.sampleUrl || '')}>
              Log in…
            </Button>
          </div>
        </Field>
        {!props.media ? (
          <Field label="Network stack" hint="Browser session sends requests exactly like the profile's browser (same TLS fingerprint), max 6 connections.">
            <Select disabled={!r.profileId} value={r.transport} onChange={(_, d) => set({ transport: d.value as RequestOptions['transport'] })}>
              <option value="node">Built-in (profile cookies only)</option>
              <option value="chromium">Browser session (Chromium)</option>
            </Select>
          </Field>
        ) : (
          <div />
        )}
      </div>

      <div className="grid2">
        <Field label="Proxy" hint='Empty = global proxy. "direct" = no proxy. http://, https:// or socks5://user:pass@host:port'>
          <Input className="mono" value={r.proxy} placeholder={settings?.network.proxy || 'none'} onChange={(_, d) => set({ proxy: d.value })} />
        </Field>
        <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
          <Checkbox label="Ignore TLS certificate errors" checked={r.insecureTls} onChange={(_, d) => set({ insecureTls: !!d.checked })} />
          {!props.media && <Checkbox label="Keep Authorization/Cookie on cross-host redirects" checked={r.forwardAuthOnRedirect} onChange={(_, d) => set({ forwardAuthOnRedirect: !!d.checked })} />}
        </div>
      </div>
    </>
  );
}

/** Where the result goes and which plugins run afterwards. */
export function PostEditor(props: { value: PostOptions; onChange: (v: PostOptions) => void; saveDir: string; subDir: string; onSave: (saveDir: string, subDir: string) => void }) {
  const p = props.value;
  const settings = useApp((s) => s.settings);
  const [remotes, setRemotes] = useState<RcloneRemote[]>([]);
  const rc = settings?.plugins.rclone;
  const sc = settings?.plugins.script;
  const sheet = settings?.plugins.sheet;
  useEffect(() => {
    if (rc?.enabled) api.rcloneListRemotes().then(setRemotes, () => setRemotes([]));
  }, [rc?.enabled]);
  const set = (patch: Partial<PostOptions>) => props.onChange({ ...p, ...patch });

  return (
    <>
      <div className="grid2">
        <PathField label="Save to folder" value={props.saveDir} placeholder={settings?.general.downloadDir} onChange={(v) => props.onSave(v, props.subDir)} />
        <Field label="Sub-folder" hint="Created below the folder above; may be nested (a/b).">
          <Input value={props.subDir} onChange={(_, d) => props.onSave(props.saveDir, d.value)} />
        </Field>
      </div>
      <div className="grid2">
        <Field label="Destination" hint={rc?.enabled ? 'Remote: uploaded with rclone, local copy removed after a verified upload.' : 'Enable the cloud upload plugin to upload instead of saving locally.'}>
          <Select disabled={!rc?.enabled} value={rc?.enabled ? p.destination : 'local'} onChange={(_, d) => set({ destination: d.value as PostOptions['destination'] })}>
            <option value="local">Local folder</option>
            <option value="remote">Cloud remote only</option>
            <option value="both">Local folder and cloud remote</option>
          </Select>
        </Field>
        <Field label="User script" hint={sc?.enabled ? 'Runs after the download (encrypt, rename, nested folders).' : 'Enable the script plugin to run a script on finished files.'}>
          <Select disabled={!sc?.enabled} value={sc?.enabled ? p.scriptId : ''} onChange={(_, d) => set({ scriptId: d.value })}>
            <option value="">None</option>
            <option value="default">Default script{sc?.defaultScriptId ? ` (${sc.scripts.find((s) => s.id === sc.defaultScriptId)?.name ?? 'missing'})` : ' (none set)'}</option>
            {sc?.scripts.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      {rc?.enabled && p.destination !== 'local' && (
        <div className="grid2">
          <Field label="Remote">
            <Select value={p.remote} onChange={(_, d) => set({ remote: d.value })}>
              <option value="">Choose a remote…</option>
              {remotes.map((r) => (
                <option key={r.name} value={r.name}>
                  {r.name} ({r.type})
                </option>
              ))}
              {p.remote && !remotes.some((r) => r.name === p.remote) && <option value={p.remote}>{p.remote} (not found)</option>}
            </Select>
          </Field>
          <Field label="Remote path" hint="Placeholders: {yyyy} {mm} {dd} {date} {host} {kind} {id}. File name and sub-folders are appended.">
            <Input className="mono" value={p.remotePath} placeholder="backups/{yyyy}-{mm}" onChange={(_, d) => set({ remotePath: d.value })} />
          </Field>
        </div>
      )}
      <Checkbox disabled={!sheet?.enabled} label="Record this download in the spreadsheet log" checked={!!sheet?.enabled && p.log} onChange={(_, d) => set({ log: !!d.checked })} />
    </>
  );
}
