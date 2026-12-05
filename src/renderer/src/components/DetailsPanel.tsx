import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Checkbox, Select, Tab, TabList, Tooltip } from '@fluentui/react-components';
import { CopyRegular, DismissRegular, EditRegular, FolderOpenRegular } from '@fluentui/react-icons';
import { STAGE_LABELS } from '@shared/defaults';
import type { HttpTraceEntry, LogLevel, LogLine, SegmentInfo, Task, TaskDetails } from '@shared/types';
import { formatBytes, formatDuration, formatSpeed } from '@shared/util';
import { api } from '../api';
import { useApp } from '../store';
import { ENGINE_LABEL, statusText } from '../taskView';
import { attempt, copyText } from '../ui';
import { StatusPill } from './common';
import { openEditDialog } from './EditDialog';

type TabId = 'overview' | 'segments' | 'speed' | 'http' | 'log' | 'files' | 'options';
const LEVELS: LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error'];

/** Where the upload goes: the real place once files are there, the configured template before. */
function uploadTarget(task: Task): string {
  const uploaded = task.outputs.map((o) => o.remote).filter(Boolean);
  if (uploaded.length === 1) return uploaded[0];
  if (uploaded.length > 1) return `${uploaded[0]} and ${uploaded.length - 1} more`;
  return `${task.post.remote || '(default remote)'}:${task.post.remotePath}`;
}

function time(ms: number): string {
  return ms ? new Date(ms).toLocaleString() : '—';
}

function clock(ms: number): string {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

function useDetails(id: string | null, active: boolean): TaskDetails | null {
  const [details, setDetails] = useState<TaskDetails | null>(null);
  useEffect(() => {
    if (!id) {
      setDetails(null);
      return;
    }
    let alive = true;
    const load = () =>
      api.getTaskDetails(id).then(
        (d) => alive && setDetails(d),
        () => {},
      );
    void load();
    const timer = active ? window.setInterval(load, 700) : 0;
    return () => {
      alive = false;
      if (timer) window.clearInterval(timer);
    };
  }, [id, active]);
  return details && details.id === id ? details : null;
}

function Overview({ task, details }: { task: Task; details: TaskDetails | null }) {
  const settings = useApp((s) => s.settings);
  const p = task.progress;
  const avg = task.activeMs > 1000 && p.downloaded > 0 ? p.downloaded / (task.activeMs / 1000) : 0;
  const folder = [task.saveDir || settings?.general.downloadDir || '', task.subDir].filter(Boolean).join(' / ');
  return (
    <>
      <div className="stages">
        {task.stages
          .filter((s) => s.status !== 'skipped')
          .map((s) => (
            <span key={s.id} className={`stage ${s.status}`} title={s.message || undefined}>
              {STAGE_LABELS[s.id]}
              {s.status === 'running' && s.fraction > 0 ? ` ${(s.fraction * 100).toFixed(0)}%` : ''}
              {s.status === 'done' && s.finishedAt && s.startedAt ? <span className="muted">{formatDuration((s.finishedAt - s.startedAt) / 1000)}</span> : null}
            </span>
          ))}
      </div>
      <dl className="kv">
        <dt>Link</dt>
        <dd className="mono small">
          {task.url}{' '}
          <Tooltip content="Copy link" relationship="label">
            <Button size="small" appearance="subtle" icon={<CopyRegular />} onClick={() => void copyText(task.url, 'Link copied')} />
          </Tooltip>
        </dd>
        <dt>Status</dt>
        <dd>
          <StatusPill status={task.status} /> {task.status === 'running' ? statusText(task) : ''} {p.message ? <span className="muted">{p.message}</span> : null}
        </dd>
        {task.error ? (
          <>
            <dt>Error</dt>
            <dd style={{ color: 'var(--colorPaletteRedForeground1)' }}>{task.error}</dd>
          </>
        ) : null}
        <dt>Size</dt>
        <dd>
          {formatBytes(p.downloaded)}
          {p.total >= 0 ? ` of ${formatBytes(p.total)}` : ' (total unknown)'}
          {task.status === 'running' ? ` · ${formatSpeed(p.speed)} · ETA ${formatDuration(p.eta)} · ${p.connections} connection${p.connections === 1 ? '' : 's'}` : ''}
        </dd>
        <dt>Save to</dt>
        <dd>
          {task.post.destination === 'remote' ? <span className="muted">(not kept locally) </span> : folder}
          {task.post.destination !== 'local' ? ` → ${uploadTarget(task)}` : ''}{' '}
          <Tooltip content="Open folder" relationship="label">
            <Button size="small" appearance="subtle" icon={<FolderOpenRegular />} onClick={() => void attempt(api.showTaskInFolder(task.id))} />
          </Tooltip>
        </dd>
        <dt>Engine</dt>
        <dd>
          {ENGINE_LABEL[task.engine] ?? task.engine}
          {task.kind === 'file' && task.engine === 'http' ? ` · ${task.request.method} · ${task.request.transport === 'chromium' ? 'browser session' : 'built-in'} network stack` : ''}
          {task.attempts > 1 ? ` · attempt ${task.attempts}` : ''}
        </dd>
        {task.probe ? (
          <>
            <dt>Server</dt>
            <dd>
              {task.probe.ok ? (
                <>
                  HTTP {task.probe.status || '—'} · {task.probe.resumable ? 'supports ranges (resumable, multi-connection)' : 'no range support (single connection, restart on failure)'}
                  {task.probe.contentType ? ` · ${task.probe.contentType}` : ''}
                  {task.probe.duration ? ` · ${formatDuration(task.probe.duration)}` : ''}
                  {task.probe.isLive ? ' · live stream' : ''}
                </>
              ) : (
                <span style={{ color: 'var(--colorPaletteRedForeground1)' }}>Probe failed: {task.probe.error}</span>
              )}
            </dd>
            {task.probe.finalUrl && task.probe.finalUrl !== task.url ? (
              <>
                <dt>Redirected to</dt>
                <dd className="mono small">{task.probe.finalUrl}</dd>
              </>
            ) : null}
          </>
        ) : null}
        <dt>Added</dt>
        <dd>
          {time(task.addedAt)}
          {task.startedAt ? ` · started ${time(task.startedAt)}` : ''}
          {task.finishedAt ? ` · finished ${time(task.finishedAt)}` : ''}
        </dd>
        {task.activeMs > 0 ? (
          <>
            <dt>Active time</dt>
            <dd>
              {formatDuration(task.activeMs / 1000)}
              {avg > 0 ? ` · average ${formatSpeed(avg)}` : ''}
            </dd>
          </>
        ) : null}
        {details?.commandLines.length ? (
          <>
            <dt>Commands</dt>
            <dd>
              {details.commandLines.map((c, i) => (
                <pre key={i} className="codebox mono" style={{ marginBottom: 6 }}>
                  {c}
                </pre>
              ))}
            </dd>
          </>
        ) : null}
      </dl>
    </>
  );
}

function Segments({ task, segments }: { task: Task; segments: SegmentInfo[] }) {
  if (!segments.length) {
    return <div className="muted">{task.engine === 'http' ? 'No segment data yet. Segments appear while the built-in HTTP engine is downloading.' : `The ${ENGINE_LABEL[task.engine]} engine manages its own connections; see the Log tab.`}</div>;
  }
  const total = segments.reduce((n, s) => n + Math.max(1, s.end - s.start + 1), 0);
  return (
    <>
      <div className="segmap" aria-label="Segment map">
        {segments.map((s) => {
          const len = Math.max(1, s.end - s.start + 1);
          return (
            <div key={s.index} className={s.state} style={{ width: `${(len / total) * 100}%` }} title={`#${s.index} ${s.state}`}>
              <i style={{ width: `${Math.min(100, ((s.pos - s.start) / len) * 100)}%` }} />
            </div>
          );
        })}
      </div>
      <table className="list-table mono small">
        <thead>
          <tr>
            <th>#</th>
            <th>Byte range</th>
            <th>Done</th>
            <th>Remaining</th>
            <th>Speed</th>
            <th>State</th>
            <th>Retries</th>
          </tr>
        </thead>
        <tbody>
          {segments.map((s) => {
            const len = s.end - s.start + 1;
            const done = Math.max(0, s.pos - s.start);
            return (
              <tr key={s.index}>
                <td>{s.index}</td>
                <td>
                  {s.start}–{s.end}
                </td>
                <td>
                  {formatBytes(done)} ({len > 0 ? ((done / len) * 100).toFixed(1) : '0'}%)
                </td>
                <td>{formatBytes(Math.max(0, len - done))}</td>
                <td>{s.state === 'active' ? formatSpeed(s.speed) : ''}</td>
                <td>{s.state}</td>
                <td>{s.retries || ''}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}

function SpeedGraph({ history }: { history: number[] }) {
  const w = 900;
  const h = 150;
  const data = history.slice(-300);
  if (data.length < 2) return <div className="muted">The speed graph fills in while the download is running (one sample per second).</div>;
  const max = Math.max(...data, 1);
  const step = w / (data.length - 1);
  const pts = data.map((v, i) => `${(i * step).toFixed(1)},${(h - 6 - (v / max) * (h - 16)).toFixed(1)}`);
  const avg = data.reduce((a, b) => a + b, 0) / data.length;
  return (
    <>
      <div className="row small muted" style={{ marginBottom: 6 }}>
        <span>Peak {formatSpeed(max)}</span>
        <span>· Average {formatSpeed(avg)}</span>
        <span>· Now {formatSpeed(data[data.length - 1])}</span>
        <span>· Last {formatDuration(data.length)}</span>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" style={{ width: '100%', height: h, display: 'block' }} role="img" aria-label="Download speed over time">
        <line x1="0" x2={w} y1={h - 6} y2={h - 6} stroke="var(--colorNeutralStroke2)" />
        <line x1="0" x2={w} y1={10} y2={10} stroke="var(--colorNeutralStroke3)" strokeDasharray="4 4" />
        <polygon points={`0,${h - 6} ${pts.join(' ')} ${w},${h - 6}`} fill="var(--colorBrandBackground2)" />
        <polyline points={pts.join(' ')} fill="none" stroke="var(--colorBrandStroke1)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
      </svg>
    </>
  );
}

function Trace({ trace }: { trace: HttpTraceEntry[] }) {
  const tracing = useApp((s) => s.settings?.debug.httpTrace);
  if (!trace.length) return <div className="muted">{tracing ? 'No HTTP exchanges recorded yet.' : 'HTTP tracing is turned off (Settings → Debugging).'}</div>;
  return (
    <div>
      {trace.map((t, i) => {
        const headers = Object.entries(t.headers);
        // The byte range tells the exchanges of one download apart at a glance.
        const range = headers.find(([k]) => /^(range|content-range)$/i.test(k))?.[1] ?? '';
        return (
          <details className="trace-item" key={i}>
            <summary>
              <span className="mono muted">{clock(t.at)}</span>
              <span className={`pill ${t.kind === 'error' ? 'err' : t.kind === 'response' ? (t.status >= 400 ? 'err' : 'ok') : t.kind === 'redirect' ? 'warn' : ''}`}>
                {t.kind}
                {t.status ? ` ${t.status}` : ''}
              </span>
              <span className="mono">{t.method}</span>
              <span className="mono ellipsis grow">{t.url}</span>
              {range ? <span className="mono muted small">{range.replace(/^bytes[= ]/, '')}</span> : null}
              <span className="muted">
                {t.segment >= 0 ? `seg ${t.segment}` : 'probe'}
                {t.ms ? ` · ${t.ms} ms` : ''}
              </span>
            </summary>
            <pre className="mono">
              {t.note ? `${t.note}\n` : ''}
              {headers.length ? headers.map(([k, v]) => `${k}: ${v}`).join('\n') : '(no headers)'}
            </pre>
          </details>
        );
      })}
    </div>
  );
}

export function LogView(props: { lines: LogLine[]; follow: boolean; showScope?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (props.follow) ref.current?.scrollIntoView({ block: 'end' });
  }, [props.lines.length, props.follow]);
  return (
    <div className="log mono">
      {props.lines.map((l, i) => (
        <div key={i} className={`l-${l.level}`}>
          <span className="ts">{clock(l.at)}</span> {l.level.toUpperCase().padEnd(5)} {props.showScope ? `[${l.scope}] ` : ''}
          {l.message}
        </div>
      ))}
      <div ref={ref} />
    </div>
  );
}

function TaskLog({ lines }: { lines: LogLine[] }) {
  const [level, setLevel] = useState<LogLevel>('debug');
  const [follow, setFollow] = useState(true);
  const min = LEVELS.indexOf(level);
  const shown = useMemo(() => lines.filter((l) => LEVELS.indexOf(l.level) >= min), [lines, min]);
  return (
    <>
      <div className="row" style={{ marginBottom: 8 }}>
        <Select size="small" value={level} onChange={(_, d) => setLevel(d.value as LogLevel)} aria-label="Minimum level">
          {LEVELS.map((l) => (
            <option key={l}>{l}</option>
          ))}
        </Select>
        <Checkbox label="Follow" checked={follow} onChange={(_, d) => setFollow(!!d.checked)} />
        <div className="grow" />
        <Button size="small" icon={<CopyRegular />} onClick={() => void copyText(shown.map((l) => `${new Date(l.at).toISOString()} ${l.level} ${l.message}`).join('\n'), 'Log copied')}>
          Copy
        </Button>
      </div>
      {shown.length ? <LogView lines={shown} follow={follow} /> : <div className="muted">No log lines at this level.</div>}
    </>
  );
}

function Files({ task }: { task: Task }) {
  const tasks = useApp((s) => s.tasks);
  const kids = task.group ? task.group.childIds.map((id) => tasks[id]).filter(Boolean) : [];
  if (!task.outputs.length && !kids.length) return <div className="muted">Result files are listed here once the download has finished.</div>;
  return (
    <>
      {task.outputs.map((o, i) => {
        const meta = Object.entries(o.meta);
        const hashes = Object.entries(o.hashes);
        return (
          <div className="subtle-box" key={i} style={{ marginBottom: 10 }}>
            <dl className="kv">
              <dt>File</dt>
              <dd>
                <b>{[o.dir, o.name].filter(Boolean).join('/')}</b> · {formatBytes(o.size)}
                {o.originalName && o.originalName !== o.name ? <span className="muted"> (was {o.originalName})</span> : null}
              </dd>
              {o.savedTo ? (
                <>
                  <dt>Local path</dt>
                  <dd className="mono small">
                    {o.savedTo} <Button size="small" appearance="subtle" icon={<CopyRegular />} aria-label="Copy path" onClick={() => void copyText(o.savedTo, 'Path copied')} />
                  </dd>
                </>
              ) : null}
              {o.remote ? (
                <>
                  <dt>Uploaded to</dt>
                  <dd className="mono small">{o.remote}</dd>
                </>
              ) : null}
              {hashes.map(([algo, value]) => (
                <div key={algo} style={{ display: 'contents' }}>
                  <dt>{algo.toUpperCase()}</dt>
                  <dd className="mono small">{value}</dd>
                </div>
              ))}
              {meta.length ? (
                <>
                  <dt>Script data</dt>
                  <dd>
                    <pre className="codebox mono">{JSON.stringify(o.meta, null, 2)}</pre>
                  </dd>
                </>
              ) : null}
            </dl>
          </div>
        );
      })}
      {kids.length ? (
        <table className="list-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Item</th>
              <th>Status</th>
              <th>Size</th>
            </tr>
          </thead>
          <tbody>
            {kids.map((k) => (
              <tr key={k.id} className="clickable" onClick={() => useApp.getState().setSelection([k.id], k.id)}>
                <td>{k.partIndex + 1}</td>
                <td>{k.name}</td>
                <td>
                  <StatusPill status={k.status} />
                </td>
                <td>{formatBytes(k.progress.total >= 0 ? k.progress.total : k.progress.downloaded)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </>
  );
}

function Options({ task }: { task: Task }) {
  const view = {
    id: task.id,
    kind: task.kind,
    engine: task.engine,
    preset: task.presetId || undefined,
    request: task.request,
    file: task.kind === 'file' ? task.file : undefined,
    media: task.media ?? undefined,
    group: task.group ?? undefined,
    post: task.post,
    saveDir: task.saveDir,
    subDir: task.subDir,
    meta: Object.keys(task.meta).length ? task.meta : undefined,
  };
  const text = JSON.stringify(view, null, 2);
  return (
    <>
      <div className="row" style={{ marginBottom: 8 }}>
        <span className="muted grow">Effective options of this download after presets and defaults were applied.</span>
        <Button size="small" icon={<EditRegular />} disabled={task.status === 'completed'} onClick={() => openEditDialog([task.id])}>
          Edit…
        </Button>
        <Button size="small" icon={<CopyRegular />} onClick={() => void copyText(text, 'Options copied')}>
          Copy JSON
        </Button>
      </div>
      <pre className="codebox mono" style={{ maxHeight: 'none' }}>
        {text}
      </pre>
    </>
  );
}

export function DetailsPanel() {
  const selection = useApp((s) => s.selection);
  const tasks = useApp((s) => s.tasks);
  const height = useApp((s) => s.settings?.ui.detailsHeight ?? 280);
  const [tab, setTab] = useState<TabId>('overview');
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const task = tasks[selection[selection.length - 1] ?? ''] ?? null;
  const live = !!task && (task.status === 'running' || task.status === 'queued' || task.probing);
  const details = useDetails(task?.id ?? null, live);

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = dragHeight ?? height;
    let latest = startH;
    const move = (ev: MouseEvent) => {
      latest = Math.max(120, Math.min(window.innerHeight - 220, startH + (startY - ev.clientY)));
      setDragHeight(latest);
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      void attempt(api.setSettings({ ui: { detailsHeight: Math.round(latest) } })).then(() => setDragHeight(null));
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };

  return (
    <div className="details" style={{ height: dragHeight ?? height }}>
      <div className="resizer" onMouseDown={startResize} role="separator" aria-orientation="horizontal" aria-label="Resize details panel" />
      <div className="details-head">
        <TabList size="small" selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as TabId)}>
          <Tab value="overview">Overview</Tab>
          <Tab value="segments">Segments</Tab>
          <Tab value="speed">Speed</Tab>
          <Tab value="http">HTTP trace</Tab>
          <Tab value="log">Log</Tab>
          <Tab value="files">Files</Tab>
          <Tab value="options">Options</Tab>
        </TabList>
        <div className="grow ellipsis muted small" style={{ textAlign: 'right' }}>
          {task ? task.name : ''}
          {selection.length > 1 ? ` (+${selection.length - 1} more selected)` : ''}
        </div>
        <Tooltip content="Hide details (Ctrl+D)" relationship="label">
          <Button size="small" appearance="subtle" icon={<DismissRegular />} onClick={() => void attempt(api.setSettings({ ui: { detailsOpen: false } }))} />
        </Tooltip>
      </div>
      <div className="details-body">
        {!task ? (
          <div className="muted">Select a download to see its progress, connections, HTTP exchanges and log.</div>
        ) : tab === 'overview' ? (
          <Overview task={task} details={details} />
        ) : tab === 'segments' ? (
          <Segments task={task} segments={details?.segments ?? []} />
        ) : tab === 'speed' ? (
          <SpeedGraph history={details?.speedHistory ?? []} />
        ) : tab === 'http' ? (
          <Trace trace={details?.trace ?? []} />
        ) : tab === 'log' ? (
          <TaskLog lines={details?.log ?? []} />
        ) : tab === 'files' ? (
          <Files task={task} />
        ) : (
          <Options task={task} />
        )}
      </div>
    </div>
  );
}
