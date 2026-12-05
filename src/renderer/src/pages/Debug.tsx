import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Checkbox, Input, Select } from '@fluentui/react-components';
import { BugRegular, CopyRegular, DeleteRegular, FolderOpenRegular, WindowDevToolsRegular } from '@fluentui/react-icons';
import type { LogLevel, LogLine } from '@shared/types';
import { api, onEvent } from '../api';
import { useApp } from '../store';
import { attempt, copyText, notify } from '../ui';
import { LogView } from '../components/DetailsPanel';
import { patchSettings } from './Settings';

const LEVELS: LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error'];
const MAX_LINES = 5000;

/** Live view of the application log across all downloads and subsystems. */
export function DebugPage() {
  const logLevel = useApp((s) => s.settings?.debug.logLevel ?? 'info');
  const [lines, setLines] = useState<LogLine[]>([]);
  const [level, setLevel] = useState<LogLevel>('debug');
  const [filter, setFilter] = useState('');
  const [follow, setFollow] = useState(true);
  const pending = useRef<LogLine[]>([]);

  useEffect(() => {
    let alive = true;
    void api.recentLog(2000).then(
      (recent) => alive && setLines(recent),
      () => {},
    );
    const off = onEvent('log', (line) => {
      pending.current.push(line);
    });
    // Lines can arrive in bursts; batching keeps the page responsive.
    const timer = window.setInterval(() => {
      if (!pending.current.length) return;
      const batch = pending.current;
      pending.current = [];
      setLines((prev) => {
        const next = prev.concat(batch);
        return next.length > MAX_LINES ? next.slice(next.length - MAX_LINES) : next;
      });
    }, 300);
    return () => {
      alive = false;
      off();
      window.clearInterval(timer);
    };
  }, []);

  const shown = useMemo(() => {
    const min = LEVELS.indexOf(level);
    const q = filter.trim().toLowerCase();
    return lines.filter((l) => LEVELS.indexOf(l.level) >= min && (!q || l.message.toLowerCase().includes(q) || l.scope.toLowerCase().includes(q)));
  }, [lines, level, filter]);

  return (
    <>
      <div className="toolbar">
        <b style={{ marginRight: 8 }}>Debug console</b>
        <Select size="small" value={level} onChange={(_, d) => setLevel(d.value as LogLevel)} aria-label="Show level and above">
          {LEVELS.map((l) => (
            <option key={l} value={l}>
              show {l}+
            </option>
          ))}
        </Select>
        <Input size="small" placeholder="Filter text or scope (http, ytdlp, t_…)" value={filter} onChange={(_, d) => setFilter(d.value)} style={{ width: 260 }} />
        <Checkbox label="Follow" checked={follow} onChange={(_, d) => setFollow(!!d.checked)} />
        <div className="sep" />
        <span className="muted small">recording level</span>
        <Select size="small" value={logLevel} onChange={(_, d) => patchSettings({ debug: { logLevel: d.value as LogLevel } })} aria-label="Recording level">
          {LEVELS.map((l) => (
            <option key={l}>{l}</option>
          ))}
        </Select>
        <div className="grow" />
        <Button size="small" appearance="subtle" icon={<CopyRegular />} onClick={() => void copyText(shown.map((l) => `${new Date(l.at).toISOString()} ${l.level.toUpperCase()} [${l.scope}] ${l.message}`).join('\n'), `${shown.length} lines copied`)}>
          Copy
        </Button>
        <Button size="small" appearance="subtle" icon={<DeleteRegular />} onClick={() => setLines([])}>
          Clear view
        </Button>
        <Button size="small" appearance="subtle" icon={<FolderOpenRegular />} onClick={() => void attempt(api.openLogsFolder())}>
          Log files
        </Button>
        <Button size="small" appearance="subtle" icon={<BugRegular />} onClick={() => void attempt(api.exportDebugBundle(), 'Export failed').then((p) => p && notify('success', 'Debug bundle saved', p))}>
          Debug bundle
        </Button>
        <Button size="small" appearance="subtle" icon={<WindowDevToolsRegular />} onClick={() => void attempt(api.toggleDevTools())}>
          DevTools
        </Button>
      </div>
      <div className="page" style={{ padding: '10px 16px' }}>
        {shown.length ? <LogView lines={shown} follow={follow} showScope /> : <div className="muted">No log lines{lines.length ? ' match the filter' : ' yet'}. Lines below the recording level are not captured at all.</div>}
      </div>
    </>
  );
}
