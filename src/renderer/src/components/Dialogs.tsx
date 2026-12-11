import { useEffect, useState } from 'react';
import { Button, Checkbox, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Link, MessageBar, MessageBarBody, ProgressBar, Spinner, Textarea } from '@fluentui/react-components';
import { APP_NAME, REPO_URL } from '@shared/defaults';
import type { AppInfo, CurlParseResult } from '@shared/types';
import { isMediaUrl } from '@shared/links';
import { api } from '../api';
import { useApp } from '../store';
import { attempt, copyText, notify } from '../ui';
import { AddLinksDialog } from './AddLinksDialog';
import { AddMediaDialog } from './AddMediaDialog';
import { EditDialog } from './EditDialog';
import { FolderDialog } from './FolderDialog';
import { MultipartDialog } from './MultipartDialog';

const close = () => useApp.getState().openDialog(null);

function CurlDialog() {
  const [text, setText] = useState('');
  const [result, setResult] = useState<CurlParseResult | null>(null);

  useEffect(() => {
    // A command already on the clipboard is the common case right after "Copy as cURL" in DevTools.
    void api.readClipboard().then(
      (clip) => {
        if (/^\s*curl(\.exe)?\s/i.test(clip)) setText(clip);
      },
      () => {},
    );
  }, []);

  useEffect(() => {
    if (!text.trim()) {
      setResult(null);
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      api.parseCurl(text).then(
        (r) => alive && setResult(r),
        () => {},
      );
    }, 200);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [text]);

  const req = result?.ok ? result.request : null;
  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => !d.open && d.type !== 'backdropClick' && close()}>
      <DialogSurface className="dlg-mid">
        <DialogBody>
          <DialogTitle>Import a cURL command</DialogTitle>
          <DialogContent>
            <div className="dlg-scroll">
              <Field label="Command" hint='In the browser: DevTools → Network → right-click the request → Copy → "Copy as cURL" (bash or cmd).'>
                <Textarea className="mono" rows={9} resize="vertical" autoFocus value={text} placeholder={"curl 'https://example.com/file.bin' -H 'Authorization: Bearer …' -b 'session=…'"} onChange={(_, d) => setText(d.value)} />
              </Field>
              {result && !result.ok && (
                <MessageBar intent="error">
                  <MessageBarBody>{result.error || 'This does not look like a cURL command.'}</MessageBarBody>
                </MessageBar>
              )}
              {result?.ok && req && (
                <div className="subtle-box small">
                  <dl className="kv">
                    <dt>Link</dt>
                    <dd className="mono">{result.url}</dd>
                    <dt>Method</dt>
                    <dd>{req.method || 'GET'}</dd>
                    <dt>Headers</dt>
                    <dd>{req.headers?.length ?? 0}</dd>
                    <dt>Cookies</dt>
                    <dd>{req.cookies ? `${req.cookies.split(';').filter((c) => c.trim()).length} cookie(s)` : 'none'}</dd>
                    <dt>Payload</dt>
                    <dd>{req.body && req.body.mode !== 'none' ? `${req.body.mode}, ${req.body.text.length} characters` : 'none'}</dd>
                    {result.fileName ? (
                      <>
                        <dt>File name</dt>
                        <dd>{result.fileName}</dd>
                      </>
                    ) : null}
                  </dl>
                </div>
              )}
            </div>
          </DialogContent>
          <DialogActions>
            <Button onClick={close}>Cancel</Button>
            <Button
              appearance="primary"
              disabled={!result?.ok}
              onClick={() => {
                if (!result?.ok) return;
                if (isMediaUrl(result.url)) notify('info', 'This link looks like a stream', 'Use Add → Media and paste the headers there if the file downloader gets a playlist instead of a video.');
                useApp.getState().openDialog({ type: 'add-links', prefill: result });
              }}
            >
              Continue
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

function AboutDialog() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const binaries = useApp((s) => s.binaries);
  useEffect(() => {
    void api.appInfo().then(setInfo, () => {});
  }, []);
  const rows: [string, string][] = info
    ? [
        ['Version', `${info.version}${info.portable ? ' (portable)' : ''}${info.packaged ? '' : ' (development build)'}`],
        ['Electron', info.electron],
        ['Chromium', info.chrome],
        ['Node.js', info.node],
        ['System', `${info.platform} ${info.arch}`],
        ['Data folder', info.userData],
        ['Logs', info.logsDir],
        ...binaries.filter((b) => b.found).map((b): [string, string] => [b.title, b.version || 'installed']),
      ]
    : [];
  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => !d.open && d.type !== 'backdropClick' && close()}>
      <DialogSurface className="dlg-mid">
        <DialogBody>
          <DialogTitle>About {APP_NAME}</DialogTitle>
          <DialogContent>
            <p style={{ marginTop: 0, lineHeight: 1.5 }}>
              A download manager for technical users: segmented HTTP downloads with full request control, an m3u8 / media downloader, multi-part sets, cloud upload, user scripts and a spreadsheet log.
            </p>
            {info ? (
              <dl className="kv small">
                {rows.map(([k, v]) => (
                  <div key={k} style={{ display: 'contents' }}>
                    <dt>{k}</dt>
                    <dd className="mono">{v}</dd>
                  </div>
                ))}
              </dl>
            ) : (
              <Spinner size="tiny" />
            )}
            <p className="muted small" style={{ lineHeight: 1.5 }}>
              Released under the MIT License. Built on open-source tools that are downloaded separately and keep their own licenses: yt-dlp, FFmpeg, aria2, rclone, 7-Zip and Deno. Source code and issue tracker:{' '}
              <Link onClick={() => void api.openExternal(REPO_URL)}>{REPO_URL.replace('https://', '')}</Link>
            </p>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => info && void copyText(rows.map(([k, v]) => `${k}: ${v}`).join('\n'), 'Version details copied')}>Copy details</Button>
            <Button
              onClick={() => {
                useApp.getState().openDialog({ type: 'update' });
                void attempt(api.checkForUpdates(), 'Update check failed');
              }}
            >
              Check for updates
            </Button>
            <Button appearance="primary" onClick={close}>
              Close
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

function UpdateDialog() {
  const u = useApp((s) => s.update);
  const state = u?.state ?? 'checking';
  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => !d.open && d.type !== 'backdropClick' && close()}>
      <DialogSurface className="dlg-mid">
        <DialogBody>
          <DialogTitle>Software update</DialogTitle>
          <DialogContent>
            {state === 'checking' || state === 'idle' ? <Spinner label="Checking for updates…" /> : null}
            {state === 'not-available' && <p>You have the latest version ({u?.currentVersion}).</p>}
            {state === 'error' && (
              <MessageBar intent="error" layout="multiline">
                <MessageBarBody style={{ overflowWrap: 'anywhere' }}>The update check failed: {u?.error}</MessageBarBody>
              </MessageBar>
            )}
            {(state === 'available' || state === 'downloading' || state === 'downloaded') && u && (
              <>
                <p style={{ marginTop: 0 }}>
                  Version <b>{u.latestVersion}</b> is available (installed: {u.currentVersion}).
                </p>
                {u.notes ? (
                  <pre className="codebox" style={{ fontFamily: 'inherit' }}>
                    {u.notes}
                  </pre>
                ) : null}
                {state === 'downloading' && (
                  <Field label={`Downloading the update… ${Math.round(u.progress * 100)}%`} style={{ marginTop: 12 }}>
                    <ProgressBar value={u.progress} />
                  </Field>
                )}
                {state === 'downloaded' && (
                  <p>
                    {u.installKind === 'deb'
                      ? 'The update is downloaded. "Restart and install" asks for an administrator password to install the new package, then starts the app again.'
                      : u.installKind === 'appimage'
                        ? 'The update is downloaded. "Restart and install" replaces this AppImage file with the new version and starts it.'
                        : 'The update is downloaded and will be installed when the app restarts.'}
                  </p>
                )}
                {!u.canInstall && state === 'available' && <p className="muted small">This copy cannot update itself (portable zip, unpacked folder or development build). Download the new version from the release page.</p>}
              </>
            )}
          </DialogContent>
          <DialogActions>
            {u?.url && (state === 'available' || state === 'error') ? <Button onClick={() => void api.openExternal(u.url)}>Open release page</Button> : null}
            {state === 'available' && u?.canInstall ? (
              <Button appearance="primary" onClick={() => void attempt(api.downloadUpdate(), 'Update download failed')}>
                Download update
              </Button>
            ) : null}
            {state === 'downloaded' ? (
              <Button appearance="primary" onClick={() => void attempt(api.installUpdate(), 'Update failed')}>
                Restart and install
              </Button>
            ) : null}
            <Button onClick={close}>Close</Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

function RemoveDialog({ ids }: { ids: string[] }) {
  const tasks = useApp((s) => s.tasks);
  const [deleteFiles, setDeleteFiles] = useState(false);
  const picked = ids.map((id) => tasks[id]).filter(Boolean);
  const active = picked.filter((t) => t.status === 'running' || t.status === 'queued').length;
  const done = picked.filter((t) => t.status === 'completed').length;
  const confirm = useApp((s) => s.settings?.general.confirmRemove ?? true);
  const remove = () => {
    void attempt(api.removeTasks(ids, deleteFiles), 'Remove failed');
    useApp.getState().setSelection([], null);
    close();
  };
  // With confirmation turned off the entry is removed straight away; files on disk are never touched silently.
  useEffect(() => {
    if (!confirm) remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (!confirm) return null;
  return (
    <Dialog open modalType="alert" onOpenChange={(_, d) => !d.open && d.type !== 'backdropClick' && close()}>
      <DialogSurface style={{ maxWidth: 480 }}>
        <DialogBody>
          <DialogTitle>
            Remove {picked.length === 1 ? 'this download' : `${picked.length} downloads`}?
          </DialogTitle>
          <DialogContent>
            <p style={{ marginTop: 0 }}>
              {picked.length === 1 ? <b style={{ overflowWrap: 'anywhere' }}>{picked[0].name}</b> : 'The selected downloads are removed from the list.'}
              {active > 0 ? ` ${active === 1 ? 'One is' : `${active} are`} still running and will be stopped.` : ''} Partial data of unfinished downloads is discarded.
            </p>
            <Checkbox disabled={!done} label={`Also delete the downloaded file${done === 1 ? '' : 's'} from disk${done ? '' : ' (nothing finished in the selection)'}`} checked={deleteFiles} onChange={(_, d) => setDeleteFiles(!!d.checked)} />
          </DialogContent>
          <DialogActions>
            <Button onClick={close}>Cancel</Button>
            <Button appearance="primary" autoFocus onClick={remove}>
              {deleteFiles ? 'Remove and delete files' : 'Remove from list'}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

const ACTION_TEXT: Record<string, string> = {
  quit: 'The app will close',
  sleep: 'The computer will go to sleep',
  hibernate: 'The computer will hibernate',
  shutdown: 'The computer will shut down',
  command: 'The configured command will run',
};

function CountdownDialog() {
  const c = useApp((s) => s.countdown);
  if (!c) return null;
  return (
    <Dialog open modalType="alert">
      <DialogSurface style={{ maxWidth: 440 }}>
        <DialogBody>
          <DialogTitle>All downloads finished</DialogTitle>
          <DialogContent>
            {ACTION_TEXT[c.action] ?? `Action "${c.action}" will run`} in <b>{c.secondsLeft}</b> second{c.secondsLeft === 1 ? '' : 's'}.
          </DialogContent>
          <DialogActions>
            <Button appearance="primary" autoFocus onClick={() => void attempt(api.cancelPostAction())}>
              Cancel
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

/** Renders whichever modal the store asks for, plus the post-action countdown. */
export function Dialogs() {
  const dialog = useApp((s) => s.dialog);
  const open = !!dialog;
  // Escape normally reaches the dialog through the focused control. When focus fell back to the
  // page (the focused control was removed or disabled), the key still has to close the dialog.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const el = document.activeElement;
      if (!el || el === document.body) useApp.getState().openDialog(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  return (
    <>
      {dialog?.type === 'add-links' && <AddLinksDialog key={dialog.prefill?.url ?? dialog.text ?? 'links'} prefill={dialog.prefill} text={dialog.text} />}
      {dialog?.type === 'add-media' && <AddMediaDialog text={dialog.text} />}
      {dialog?.type === 'add-multipart' && <MultipartDialog />}
      {dialog?.type === 'add-folder' && <FolderDialog url={dialog.url} />}
      {dialog?.type === 'curl' && <CurlDialog />}
      {dialog?.type === 'about' && <AboutDialog />}
      {dialog?.type === 'update' && <UpdateDialog />}
      {dialog?.type === 'remove' && <RemoveDialog ids={dialog.ids} />}
      {dialog?.type === 'edit' && <EditDialog key={dialog.ids.join(',')} ids={dialog.ids} />}
      <CountdownDialog />
    </>
  );
}
