import { useEffect, useState } from 'react';
import { Button, Field, ProgressBar, Spinner } from '@fluentui/react-components';
import { ArrowDownloadRegular, ArrowSyncRegular, CheckmarkCircleFilled, DismissCircleRegular, FolderOpenRegular } from '@fluentui/react-icons';
import type { BinaryName, BinaryStatus } from '@shared/types';
import { api } from '../api';
import { useApp } from '../store';
import { attempt } from '../ui';
import { CommitInput } from '../components/common';
import { patchSettings } from './Settings';

const SOURCE_LABEL: Record<BinaryStatus['source'], string> = {
  custom: 'custom path',
  managed: 'installed by this app',
  bundled: 'bundled with the app',
  path: 'found on PATH',
  none: 'not installed',
};

function ToolCard({ b, customPath }: { b: BinaryStatus; customPath: string }) {
  const setPath = (value: string) => patchSettings({ binaries: { paths: { [b.name]: value } as Partial<Record<BinaryName, string>> } });
  return (
    <div className="section">
      <div className="section-head">
        {b.found ? <CheckmarkCircleFilled style={{ color: 'var(--colorPaletteGreenForeground1)', fontSize: 20 }} /> : <DismissCircleRegular style={{ color: b.required ? 'var(--colorPaletteRedForeground1)' : 'var(--colorNeutralForeground3)', fontSize: 20 }} />}
        <div className="grow">
          <h2>
            {b.title} {b.required ? <span className="pill">needed for media</span> : <span className="pill">optional</span>}
          </h2>
          <div className="desc">{b.description}</div>
        </div>
        {b.installable ? (
          <Button appearance={b.found ? 'secondary' : 'primary'} disabled={b.installing} icon={b.installing ? <Spinner size="tiny" /> : b.found ? <ArrowSyncRegular /> : <ArrowDownloadRegular />} onClick={() => void attempt(api.installBinary(b.name))}>
            {b.installing ? 'Installing…' : b.found ? 'Update / reinstall' : 'Download and install'}
          </Button>
        ) : null}
      </div>
      <div className="section-body">
        {b.installing ? (
          <Field label={b.message || 'Downloading…'}>
            <ProgressBar value={b.progress >= 0 ? b.progress : undefined} />
          </Field>
        ) : null}
        <dl className="kv small">
          <dt>Status</dt>
          <dd>
            {b.found ? (
              <>
                <b>{b.version || 'installed'}</b> · {SOURCE_LABEL[b.source]}
              </>
            ) : (
              <span className="muted">not found</span>
            )}
            {!b.installing && b.message ? <span className="muted"> · {b.message}</span> : null}
          </dd>
          {b.path ? (
            <>
              <dt>Path</dt>
              <dd className="mono">{b.path}</dd>
            </>
          ) : null}
        </dl>
        <Field label="Use this executable instead" hint="Full path to your own copy. Empty = the copy installed by this app, then PATH.">
          <div className="row">
            <div className="grow">
              <CommitInput mono value={customPath} placeholder="(automatic)" onCommit={(v) => setPath(v.trim())} />
            </div>
            <Button
              icon={<FolderOpenRegular />}
              aria-label="Browse"
              onClick={async () => {
                const p = await attempt(api.pickFile([{ name: 'Programs', extensions: ['exe', '*'] }]));
                if (p) setPath(p);
              }}
            />
          </div>
        </Field>
      </div>
    </div>
  );
}

export function BinariesPage() {
  const binaries = useApp((s) => s.binaries);
  const paths = useApp((s) => s.settings?.binaries.paths ?? {});
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    setRefreshing(true);
    const list = await attempt(api.binaryStatus(), 'Could not check the tools');
    if (list) useApp.getState().set({ binaries: list });
    setRefreshing(false);
  };
  useEffect(() => {
    void refresh();
  }, []);
  const missing = binaries.filter((b) => !b.found && b.installable);
  const installing = binaries.some((b) => b.installing);

  return (
    <div className="page">
      <div className="page-inner">
        <div className="row">
          <div className="grow">
            <h1>Binary manager</h1>
          </div>
          <Button icon={refreshing ? <Spinner size="tiny" /> : <ArrowSyncRegular />} disabled={refreshing} onClick={() => void refresh()}>
            Check again
          </Button>
          <Button appearance="primary" icon={<ArrowDownloadRegular />} disabled={!missing.length || installing} onClick={() => void attempt(api.installMissingBinaries())}>
            {installing ? 'Installing…' : missing.length ? `Install ${missing.length} missing tool${missing.length === 1 ? '' : 's'}` : 'Everything is installed'}
          </Button>
        </div>
        <p className="lead">
          The app relies on well-known open-source command line tools. They are downloaded from their official release pages into the app data folder, never installed system-wide, and can be replaced by your own copies. Plain HTTP downloads need none of them.
        </p>
        {binaries.length === 0 ? <Spinner label="Checking installed tools…" /> : binaries.map((b) => <ToolCard key={b.name} b={b} customPath={paths[b.name] ?? ''} />)}
      </div>
    </div>
  );
}
