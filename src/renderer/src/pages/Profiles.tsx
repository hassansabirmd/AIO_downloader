import { useEffect, useState } from 'react';
import { Button, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, Field, Input, MessageBar, MessageBarBody } from '@fluentui/react-components';
import { AddRegular, DeleteRegular, EditRegular, EraserRegular, GlobePersonRegular, GlobeRegular } from '@fluentui/react-icons';
import type { BrowserProfile } from '@shared/types';
import { api } from '../api';
import { useApp } from '../store';
import { attempt, notify } from '../ui';

function ProfileDialog(props: { profile: Partial<BrowserProfile> | null; onClose: () => void }) {
  const [name, setName] = useState(props.profile?.name ?? '');
  const [startUrl, setStartUrl] = useState(props.profile?.startUrl ?? '');
  const [userAgent, setUserAgent] = useState(props.profile?.userAgent ?? '');
  const save = async () => {
    const saved = await attempt(api.saveProfile({ ...props.profile, name: name.trim(), startUrl: startUrl.trim(), userAgent: userAgent.trim() }), 'Could not save the profile');
    if (saved) props.onClose();
  };
  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => !d.open && d.type !== 'backdropClick' && props.onClose()}>
      <DialogSurface className="dlg-mid">
        <DialogBody>
          <DialogTitle>{props.profile?.id ? 'Edit browser profile' : 'New browser profile'}</DialogTitle>
          <DialogContent>
            <div className="dlg-scroll">
              <Field label="Name" required>
                <Input autoFocus value={name} placeholder="e.g. File host account" onChange={(_, d) => setName(d.value)} />
              </Field>
              <Field label="Start page" hint="Opened when you press Log in, usually the sign-in page of the site.">
                <Input className="mono" value={startUrl} placeholder="https://example.com/login" onChange={(_, d) => setStartUrl(d.value)} />
              </Field>
              <Field label="User-Agent override" hint="Empty = a regular Chrome user agent. Downloads that use this profile send the same value.">
                <Input className="mono" value={userAgent} onChange={(_, d) => setUserAgent(d.value)} />
              </Field>
            </div>
          </DialogContent>
          <DialogActions>
            <Button onClick={props.onClose}>Cancel</Button>
            <Button appearance="primary" disabled={!name.trim()} onClick={save}>
              Save
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

export function ProfilesPage() {
  const profiles = useApp((s) => s.profiles);
  const [editing, setEditing] = useState<Partial<BrowserProfile> | null | undefined>(undefined);
  const [counts, setCounts] = useState<Record<string, number>>({});

  const refreshCounts = () => {
    for (const p of profiles) {
      void api.profileCookieCount(p.id).then(
        (n) => setCounts((c) => ({ ...c, [p.id]: n })),
        () => {},
      );
    }
  };
  useEffect(() => {
    refreshCounts();
    // Cookies change while a login window is open, so poll lightly while this page is visible.
    const timer = window.setInterval(refreshCounts, 4000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profiles]);

  return (
    <div className="page">
      <div className="page-inner">
        <div className="row">
          <div className="grow">
            <h1>Browser profiles</h1>
          </div>
          <Button appearance="primary" icon={<AddRegular />} onClick={() => setEditing({})}>
            New profile
          </Button>
        </div>
        <p className="lead">
          A profile is a private browser session stored by this app. Log in to a site once in the profile window; downloads that use the profile then send its cookies, and can even go through the same browser network stack. Sessions stay saved until you clear
          them.
        </p>
        {profiles.length === 0 ? (
          <div className="section">
            <div className="empty">
              <GlobePersonRegular />
              <div className="title">No profiles yet</div>
              <div>Create one for each account or site that needs a login before downloading.</div>
            </div>
          </div>
        ) : (
          <div className="section">
            <table className="list-table">
              <thead>
                <tr>
                  <th>Profile</th>
                  <th>Start page</th>
                  <th>Cookies</th>
                  <th>Last used</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {profiles.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <b>{p.name}</b>
                    </td>
                    <td className="mono small ellipsis" style={{ maxWidth: 260 }}>
                      {p.startUrl || '—'}
                    </td>
                    <td>{counts[p.id] ?? '…'}</td>
                    <td className="muted">{p.lastUsedAt ? new Date(p.lastUsedAt).toLocaleString() : 'never'}</td>
                    <td>
                      <div className="row end">
                        <Button size="small" appearance="primary" icon={<GlobeRegular />} onClick={() => void attempt(api.openProfileBrowser(p.id, p.startUrl), 'Could not open the browser window')}>
                          Log in / browse
                        </Button>
                        <Button size="small" icon={<EditRegular />} onClick={() => setEditing(p)} aria-label="Edit" />
                        <Button
                          size="small"
                          icon={<EraserRegular />}
                          title="Sign out everywhere: delete cookies and site data of this profile"
                          onClick={() => {
                            if (window.confirm(`Delete all cookies and site data of "${p.name}"? You will have to log in again.`)) void attempt(api.clearProfile(p.id)).then(() => notify('success', 'Profile data cleared'));
                          }}
                        >
                          Clear data
                        </Button>
                        <Button
                          size="small"
                          icon={<DeleteRegular />}
                          aria-label="Delete profile"
                          onClick={() => {
                            if (window.confirm(`Delete the profile "${p.name}" and its saved session?`)) void attempt(api.deleteProfile(p.id));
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
        <MessageBar intent="info" layout="multiline">
          <MessageBarBody>
            Some sign-in pages (Google in particular) refuse embedded browsers. If a login is rejected, import a cookies.txt export in the add dialog instead, or for media downloads choose “Cookies from an installed browser” on the Advanced tab.
          </MessageBarBody>
        </MessageBar>
      </div>
      {editing !== undefined && <ProfileDialog profile={editing} onClose={() => setEditing(undefined)} />}
    </div>
  );
}
