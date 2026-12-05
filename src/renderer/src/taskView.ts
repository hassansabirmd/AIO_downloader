import { STAGE_LABELS } from '@shared/defaults';
import type { StageId, Task } from '@shared/types';
import { formatBytes, formatPercent } from '@shared/util';

const RUNNING_TEXT: Record<StageId, string> = {
  probe: 'Probing',
  download: 'Downloading',
  join: 'Joining parts',
  verify: 'Verifying',
  extract: 'Extracting',
  transcode: 'Transcoding',
  script: 'Running script',
  store: 'Saving',
  log: 'Logging',
};

export function statusText(t: Task): string {
  switch (t.status) {
    case 'held':
      return t.probing ? 'Checking size…' : 'Not started';
    case 'queued':
      return 'Queued';
    case 'paused':
      return 'Paused';
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'canceled':
      return 'Canceled';
    case 'running':
      if (t.stage === 'store' && t.post.destination !== 'local') return 'Uploading';
      return t.stage ? RUNNING_TEXT[t.stage] : 'Starting';
    default:
      return t.status;
  }
}

export interface BarView {
  /** 0..1, or -1 for an indeterminate bar. */
  fraction: number;
  cls: '' | 'done' | 'fail' | 'idle' | 'busy';
  label: string;
}

export function barView(t: Task): BarView {
  const p = t.progress;
  const byBytes = p.total > 0 ? Math.min(1, p.downloaded / p.total) : -1;
  if (t.status === 'completed') return { fraction: 1, cls: 'done', label: '100%' };
  if (t.status === 'failed' || t.status === 'canceled') return { fraction: Math.max(0, byBytes), cls: 'fail', label: byBytes > 0 ? formatPercent(byBytes) : '' };
  if (t.status !== 'running') {
    const f = byBytes >= 0 ? byBytes : 0;
    return { fraction: f, cls: 'idle', label: f > 0 ? formatPercent(f) : '' };
  }
  if (t.stage === 'download' || t.kind === 'group') {
    const f = byBytes >= 0 ? byBytes : p.fraction > 0 ? p.fraction : -1;
    if (f < 0) return { fraction: -1, cls: 'busy', label: p.downloaded > 0 ? formatBytes(p.downloaded) : '' };
    return { fraction: f, cls: '', label: formatPercent(f) };
  }
  if (p.fraction < 0 || (p.fraction === 0 && t.stage !== 'store' && t.stage !== 'transcode')) return { fraction: -1, cls: 'busy', label: t.stage ? STAGE_LABELS[t.stage] : '' };
  return { fraction: p.fraction, cls: '', label: `${t.stage ? STAGE_LABELS[t.stage] : ''} ${formatPercent(p.fraction)}`.trim() };
}

export function sizeText(t: Task): string {
  const p = t.progress;
  if (t.status === 'completed') return formatBytes(p.total >= 0 ? p.total : p.downloaded);
  if (p.total > 0) return p.downloaded > 0 ? `${formatBytes(p.downloaded)} / ${formatBytes(p.total)}` : formatBytes(p.total);
  if (p.downloaded > 0) return formatBytes(p.downloaded);
  if (t.probe && !t.probe.ok && t.probe.error) return 'unknown';
  return '—';
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

export const ENGINE_LABEL: Record<string, string> = { http: 'HTTP', ytdlp: 'yt-dlp', aria2: 'aria2', none: 'group' };
