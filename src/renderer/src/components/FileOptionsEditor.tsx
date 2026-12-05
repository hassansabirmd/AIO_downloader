import type { ReactNode } from 'react';
import { Checkbox, Field, Input, Select } from '@fluentui/react-components';
import type { FileOptions, HashAlgo } from '@shared/types';
import { useApp } from '../store';
import { SizeField } from './common';

export type EngineChoice = 'auto' | 'http' | 'aria2';

/**
 * Download options of a file: name, connections, speed limit, engine, checksum and unpacking.
 * Shared by the add dialog and the dialog that edits a download already in the list.
 */
export function FileOptionsEditor(props: {
  value: FileOptions;
  onChange: (v: FileOptions) => void;
  engine: EngineChoice;
  onEngine: (v: EngineChoice) => void;
  /** Offer "Automatic". A download that already exists always has one engine. */
  autoEngine?: boolean;
  /** Why the engine cannot be chosen (e.g. a magnet link), or '' when it can. */
  engineLocked?: string;
  /** The file name and the checksum only make sense for one file. */
  single: boolean;
  /**
   * file = an ordinary download; part = one part of a multi-part set (only how it is fetched);
   * group = a multi-part set as a whole (checksum and unpacking concern the joined file).
   */
  scope?: 'file' | 'part' | 'group';
  /** Shown next to the file name (the preset picker of the add dialog). */
  side?: ReactNode;
}) {
  const settings = useApp((s) => s.settings)!;
  const { value: file, single } = props;
  const scope = props.scope ?? 'file';
  const set = (patch: Partial<FileOptions>) => props.onChange({ ...file, ...patch });
  const nameField = scope === 'file' && (
    <Field label="File name" hint={single ? 'Empty = from the server (Content-Disposition) or the link.' : 'Only for a single link. Use "link | name" lines for several.'}>
      <Input disabled={!single} value={single ? file.fileName : ''} onChange={(_, d) => set({ fileName: d.value })} />
    </Field>
  );

  return (
    <>
      {nameField && props.side ? (
        <div className="grid2">
          {nameField}
          {props.side}
        </div>
      ) : (
        nameField
      )}
      <div className="grid3">
        <Field label="Connections per file" hint={`0 = default (${settings.network.splits}). Needs range support and GET.`}>
          <Input type="number" min={0} max={64} value={String(file.splits)} onChange={(_, d) => set({ splits: Math.max(0, Math.min(64, parseInt(d.value, 10) || 0)) })} />
        </Field>
        <SizeField label="Speed limit per file" perSecond value={file.speedLimit} onCommit={(v) => set({ speedLimit: v })} />
        <Field label="Engine" hint={props.engineLocked || 'aria2c also handles FTP, SFTP, magnet and torrent links.'}>
          <Select disabled={!!props.engineLocked} value={props.engine} onChange={(_, d) => props.onEngine(d.value as EngineChoice)}>
            {props.autoEngine !== false && <option value="auto">Automatic</option>}
            <option value="http">Built-in HTTP engine</option>
            <option value="aria2">aria2c</option>
          </Select>
        </Field>
      </div>
      {scope !== 'part' && (
        <>
          <div className="grid2">
            <Field label="Expected checksum" hint={!single ? 'Only for a single link.' : scope === 'group' ? 'Of the joined file. The download fails if the hash does not match.' : 'The download fails if the hash does not match.'}>
              <Input className="mono" disabled={!single} value={single ? file.checksum.value : ''} placeholder="hex digest" onChange={(_, d) => set({ checksum: { ...file.checksum, value: d.value.trim() } })} />
            </Field>
            <Field label="Algorithm">
              <Select disabled={!single} value={file.checksum.algo} onChange={(_, d) => set({ checksum: { ...file.checksum, algo: d.value as HashAlgo | 'auto' } })}>
                <option value="auto">Detect from length</option>
                <option value="md5">MD5</option>
                <option value="sha1">SHA-1</option>
                <option value="sha256">SHA-256</option>
                <option value="sha512">SHA-512</option>
              </Select>
            </Field>
          </div>
          <div className="subtle-box">
            <Checkbox label="Extract archives after download (zip, 7z, rar, tar, gz …)" checked={file.extract.enabled} onChange={(_, d) => set({ extract: { ...file.extract, enabled: !!d.checked } })} />
            {file.extract.enabled && (
              <div className="grid3" style={{ marginTop: 8 }}>
                <Field label="Archive password">
                  <Input type="password" value={file.extract.password} onChange={(_, d) => set({ extract: { ...file.extract, password: d.value } })} />
                </Field>
                <Checkbox label="Extract into a sub-folder" checked={file.extract.toSubfolder} onChange={(_, d) => set({ extract: { ...file.extract, toSubfolder: !!d.checked } })} />
                <Checkbox label="Delete the archive afterwards" checked={file.extract.deleteArchive} onChange={(_, d) => set({ extract: { ...file.extract, deleteArchive: !!d.checked } })} />
              </div>
            )}
          </div>
        </>
      )}
    </>
  );
}
