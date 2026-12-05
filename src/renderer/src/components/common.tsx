import { useEffect, useMemo, useState, type ReactElement, type ReactNode } from 'react';
import { Button, Checkbox, Field, Input, Textarea, Tooltip } from '@fluentui/react-components';
import { AddRegular, ClipboardPasteRegular, DeleteRegular, FolderOpenRegular } from '@fluentui/react-icons';
import { mergeHeaders, parseHeaderText, TRANSPORT_HEADERS } from '@shared/headers';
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

/**
 * Editable list of request headers with an enable checkbox per row. Copied header text can be
 * pasted into any box or into the "Paste headers" box; see parseHeaderText for the layouts.
 */
export function HeadersEditor(props: { value: HeaderPair[]; onChange: (v: HeaderPair[]) => void }) {
  const rows = props.value;
  /** Text of the "Paste headers" box; null = closed. */
  const [bulk, setBulk] = useState<string | null>(null);
  const update = (i: number, patch: Partial<HeaderPair>) => props.onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const found = useMemo(() => (bulk ? parseHeaderText(bulk) : []), [bulk]);
  const managed = rows.filter((r) => r.enabled !== false && TRANSPORT_HEADERS.has(r.name.trim().toLowerCase())).map((r) => r.name.trim());

  /** Several pasted lines become rows; a single "Name: value" line fills the row when it lands in a name box. */
  const pasteInto = (i: number, where: 'name' | 'value', text: string): boolean => {
    const several = /[\r\n]/.test(text.trim());
    if (!several && where === 'value') return false;
    const parsed = parseHeaderText(text);
    if (!parsed.length) return false;
    if (several) props.onChange(mergeHeaders(rows, parsed));
    else update(i, parsed[0].value ? { name: parsed[0].name, value: parsed[0].value } : { name: parsed[0].name });
    return true;
  };
  const openBulk = async () => {
    if (bulk !== null) return setBulk(null);
    // Show what is on the clipboard right away when it holds headers.
    const clip = await api.readClipboard().catch(() => '');
    setBulk(parseHeaderText(clip).length ? clip : '');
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
              if (pasteInto(i, 'name', e.clipboardData.getData('text'))) e.preventDefault();
            }}
          />
          <Input
            value={h.value}
            placeholder="Value"
            className="mono"
            onChange={(_, d) => update(i, { value: d.value })}
            onPaste={(e) => {
              if (pasteInto(i, 'value', e.clipboardData.getData('text'))) e.preventDefault();
            }}
          />
          <Button appearance="subtle" icon={<DeleteRegular />} aria-label="Remove header" onClick={() => props.onChange(rows.filter((_, j) => j !== i))} />
        </div>
      ))}
      <div className="row wrap">
        <Button size="small" icon={<AddRegular />} onClick={() => props.onChange([...rows, { name: '', value: '', enabled: true }])}>
          Add header
        </Button>
        <Button size="small" icon={<ClipboardPasteRegular />} onClick={() => void openBulk()}>
          Paste headers…
        </Button>
        <span className="muted small">Copied headers can also be pasted straight into a name or value box.</span>
      </div>
      {bulk !== null && (
        <div className="subtle-box" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <Field label="Headers to add" hint={'One "Name: value" per line, or the name on one line and its value on the next, as copied from developer tools. A header that is already in the list gets the new value.'}>
            <Textarea
              className="mono"
              rows={7}
              resize="vertical"
              autoFocus
              aria-label="Headers to add"
              value={bulk}
              placeholder={'Accept-Encoding:\ngzip\nUser-Agent:\nMozilla/5.0 (Windows NT 10.0; Win64; x64)\n\nor\n\nReferer: https://example.com/'}
              onChange={(_, d) => setBulk(d.value)}
            />
          </Field>
          <div className="row">
            <span className="muted small grow ellipsis">{found.length ? `Found: ${found.map((f) => f.name).join(', ')}` : bulk.trim() ? 'No headers found in this text yet.' : ''}</span>
            <Button size="small" onClick={() => setBulk(null)}>
              Close
            </Button>
            <Button
              size="small"
              appearance="primary"
              disabled={!found.length}
              onClick={() => {
                props.onChange(mergeHeaders(rows, found));
                setBulk(null);
              }}
            >
              {found.length ? `Add ${found.length} header${found.length === 1 ? '' : 's'}` : 'Add headers'}
            </Button>
          </div>
        </div>
      )}
      {managed.length > 0 && (
        <span className="muted small">
          {managed.join(', ')}: set by the downloader for every connection, so {managed.length === 1 ? 'this value is' : 'these values are'} not sent as typed.
        </span>
      )}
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
