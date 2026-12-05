import { useEffect, useState, type ReactElement, type ReactNode } from 'react';
import { Button, Checkbox, Field, Input, Tooltip } from '@fluentui/react-components';
import { AddRegular, DeleteRegular, FolderOpenRegular } from '@fluentui/react-icons';
import type { HeaderPair } from '@shared/types';
import { formatBytes, parseSize } from '@shared/util';
import { api } from '../api';

export function Section(props: { title: string; desc?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="section">
      <div className="section-head">
        <div className="grow">
          <h2>{props.title}</h2>
          {props.desc ? <div className="desc">{props.desc}</div> : null}
        </div>
        {props.actions}
      </div>
      <div className="section-body">{props.children}</div>
    </div>
  );
}

/** Text input that commits on blur / Enter so every keystroke does not hit the settings store. */
export function CommitInput(props: {
  value: string;
  onCommit: (v: string) => void;
  placeholder?: string;
  type?: 'text' | 'number' | 'password';
  disabled?: boolean;
  mono?: boolean;
  contentAfter?: ReactElement;
  ariaLabel?: string;
}) {
  const [draft, setDraft] = useState(props.value);
  useEffect(() => setDraft(props.value), [props.value]);
  const commit = () => {
    if (draft !== props.value) props.onCommit(draft);
  };
  return (
    <Input
      value={draft}
      type={props.type ?? 'text'}
      placeholder={props.placeholder}
      disabled={props.disabled}
      aria-label={props.ariaLabel}
      className={props.mono ? 'mono' : undefined}
      contentAfter={props.contentAfter}
      onChange={(_, d) => setDraft(d.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
      }}
    />
  );
}

export function NumberField(props: {
  label: string;
  hint?: string;
  value: number;
  min?: number;
  max?: number;
  suffix?: string;
  onCommit: (v: number) => void;
  disabled?: boolean;
}) {
  return (
    <Field label={props.label} hint={props.hint}>
      <CommitInput
        value={String(props.value)}
        type="number"
        disabled={props.disabled}
        contentAfter={props.suffix ? <span className="muted small">{props.suffix}</span> : undefined}
        onCommit={(v) => {
          let n = parseInt(v, 10);
          if (!Number.isFinite(n)) n = props.value;
          if (props.min !== undefined) n = Math.max(props.min, n);
          if (props.max !== undefined) n = Math.min(props.max, n);
          props.onCommit(n);
        }}
      />
    </Field>
  );
}

/** Byte quantity typed as "500k", "2M", "1.5g"; 0 / empty means unlimited. */
export function SizeField(props: { label: string; hint?: string; value: number; onCommit: (bytes: number) => void; perSecond?: boolean; zeroLabel?: string; disabled?: boolean }) {
  const show = props.value > 0 ? formatBytes(props.value, 1).replace(' ', '').replace('B', '').replace(/^(\d+(\.\d+)?)$/, '$1') : '';
  return (
    <Field label={props.label} hint={props.hint ?? `e.g. 500K, 2M${props.perSecond ? ' (per second)' : ''}. Empty = ${props.zeroLabel ?? 'unlimited'}.`}>
      <CommitInput
        value={show}
        placeholder={props.zeroLabel ?? 'unlimited'}
        disabled={props.disabled}
        contentAfter={props.perSecond ? <span className="muted small">/s</span> : undefined}
        onCommit={(v) => props.onCommit(parseSize(v))}
      />
    </Field>
  );
}

export function PathField(props: { label: string; hint?: string; value: string; placeholder?: string; onChange: (v: string) => void; file?: boolean; filters?: { name: string; extensions: string[] }[] }) {
  return (
    <Field label={props.label} hint={props.hint}>
      <div className="row">
        <div className="grow">
          <CommitInput value={props.value} placeholder={props.placeholder} onCommit={props.onChange} />
        </div>
        <Tooltip content="Browse…" relationship="label">
          <Button
            icon={<FolderOpenRegular />}
            onClick={async () => {
              const p = props.file ? await api.pickFile(props.filters) : await api.pickDirectory(props.value);
              if (p) props.onChange(p);
            }}
          />
        </Tooltip>
      </div>
    </Field>
  );
}

/** Editable list of request headers with an enable checkbox per row and raw paste support. */
export function HeadersEditor(props: { value: HeaderPair[]; onChange: (v: HeaderPair[]) => void }) {
  const rows = props.value;
  const update = (i: number, patch: Partial<HeaderPair>) => props.onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const pasteRaw = (text: string): boolean => {
    // "Name: value" lines pasted from DevTools are split into rows.
    const lines = text.split(/\r?\n/).filter((l) => /^[\w!#$%&'*+.^`|~-]+\s*:/.test(l.trim()));
    if (lines.length < 2 && !(lines.length === 1 && text.includes('\n'))) return false;
    const parsed = lines.map((l) => {
      const idx = l.indexOf(':');
      return { name: l.slice(0, idx).trim(), value: l.slice(idx + 1).trim(), enabled: true };
    });
    props.onChange([...rows.filter((r) => r.name || r.value), ...parsed]);
    return true;
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {rows.map((h, i) => (
        <div className="hdr-row" key={i}>
          <Checkbox checked={h.enabled !== false} onChange={(_, d) => update(i, { enabled: !!d.checked })} aria-label="Enabled" />
          <Input
            value={h.name}
            placeholder="Header name"
            className="mono"
            onChange={(_, d) => update(i, { name: d.value })}
            onPaste={(e) => {
              if (pasteRaw(e.clipboardData.getData('text'))) e.preventDefault();
            }}
          />
          <Input value={h.value} placeholder="Value" className="mono" onChange={(_, d) => update(i, { value: d.value })} />
          <Button appearance="subtle" icon={<DeleteRegular />} aria-label="Remove header" onClick={() => props.onChange(rows.filter((_, j) => j !== i))} />
        </div>
      ))}
      <div className="row">
        <Button size="small" icon={<AddRegular />} onClick={() => props.onChange([...rows, { name: '', value: '', enabled: true }])}>
          Add header
        </Button>
        <span className="muted small">Tip: paste several "Name: value" lines into a name box to add them all.</span>
      </div>
    </div>
  );
}

export function KeyValueEditor(props: { value: Record<string, string>; onChange: (v: Record<string, string>) => void; keyPlaceholder?: string; valuePlaceholder?: string; addLabel?: string }) {
  const [rows, setRows] = useState<[string, string][]>(() => Object.entries(props.value));
  useEffect(() => {
    const current = Object.fromEntries(rows.filter(([k]) => k));
    if (JSON.stringify(current) !== JSON.stringify(props.value)) setRows(Object.entries(props.value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.value]);
  const push = (next: [string, string][]) => {
    setRows(next);
    props.onChange(Object.fromEntries(next.filter(([k]) => k.trim())));
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {rows.map(([k, v], i) => (
        <div className="row" key={i}>
          <Input className="mono" style={{ width: 200 }} value={k} placeholder={props.keyPlaceholder ?? 'name'} onChange={(_, d) => push(rows.map((r, j) => (j === i ? [d.value, r[1]] : r)))} />
          <Input className="mono grow" value={v} placeholder={props.valuePlaceholder ?? 'value'} onChange={(_, d) => push(rows.map((r, j) => (j === i ? [r[0], d.value] : r)))} />
          <Button appearance="subtle" icon={<DeleteRegular />} aria-label="Remove" onClick={() => push(rows.filter((_, j) => j !== i))} />
        </div>
      ))}
      <div>
        <Button size="small" icon={<AddRegular />} onClick={() => setRows([...rows, ['', '']])}>
          {props.addLabel ?? 'Add'}
        </Button>
      </div>
    </div>
  );
}

export function StatusPill(props: { status: string }) {
  const cls =
    props.status === 'completed' ? 'ok' : props.status === 'failed' ? 'err' : props.status === 'running' ? 'run' : props.status === 'queued' || props.status === 'paused' ? 'warn' : '';
  const label: Record<string, string> = { held: 'Not started', queued: 'Queued', running: 'Running', paused: 'Paused', completed: 'Completed', failed: 'Failed', canceled: 'Canceled' };
  return <span className={`pill ${cls}`}>{label[props.status] ?? props.status}</span>;
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
