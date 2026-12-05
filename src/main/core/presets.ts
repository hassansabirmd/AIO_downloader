import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import type { NewTaskSpec, SitePreset } from '@shared/types';
import { deepMerge, globToRegExp, uid } from '@shared/util';
import { readJson, writeJsonSync } from './jsonstore';

export function presetMatches(preset: SitePreset, url: string, kind: 'file' | 'media'): boolean {
  if (!preset.enabled || !preset.pattern) return false;
  if (preset.kind !== 'any' && preset.kind !== kind) return false;
  try {
    if (preset.matchType === 'regex') return new RegExp(preset.pattern, 'i').test(url);
    // Globs are matched against the full URL and, for convenience, against the host alone.
    const re = globToRegExp(preset.pattern);
    if (re.test(url)) return true;
    try {
      return re.test(new URL(url).host);
    } catch {
      return false;
    }
  } catch {
    return false;
  }
}

export function findPreset(presets: SitePreset[], url: string, kind: 'file' | 'media'): SitePreset | null {
  return presets.find((p) => presetMatches(p, url, kind)) ?? null;
}

/** Site-specific preset values override what came from the add dialog. */
export function applyPreset(spec: NewTaskSpec, preset: SitePreset): NewTaskSpec {
  const a = preset.apply || {};
  return {
    ...spec,
    engine: a.engine ?? spec.engine,
    request: deepMerge(spec.request ?? {}, a.request ?? {}),
    file: deepMerge(spec.file ?? {}, a.file ?? {}),
    media: deepMerge(spec.media ?? {}, a.media ?? {}),
    post: deepMerge(spec.post ?? {}, a.post ?? {}),
    saveDir: a.saveDir || spec.saveDir,
    subDir: a.subDir || spec.subDir,
  };
}

export class PresetStore extends EventEmitter {
  private list: SitePreset[];
  private readonly file: string;

  constructor(dataDir: string) {
    super();
    this.file = path.join(dataDir, 'presets.json');
    this.list = readJson<SitePreset[]>(this.file, []);
    if (!Array.isArray(this.list)) this.list = [];
  }

  all(): SitePreset[] {
    return this.list;
  }

  save(preset: SitePreset): SitePreset[] {
    const p = { ...preset, id: preset.id || uid('ps_') };
    const i = this.list.findIndex((x) => x.id === p.id);
    if (i === -1) this.list.push(p);
    else this.list[i] = p;
    this.persist();
    return this.list;
  }

  remove(id: string): SitePreset[] {
    this.list = this.list.filter((p) => p.id !== id);
    this.persist();
    return this.list;
  }

  /** Adds presets from an export file; ids are regenerated to avoid clashes. */
  importMany(items: unknown): SitePreset[] {
    if (!Array.isArray(items)) throw new Error('Preset file must contain a JSON array');
    for (const raw of items) {
      const p = raw as Partial<SitePreset>;
      if (!p || typeof p.name !== 'string' || typeof p.pattern !== 'string') continue;
      this.list.push({
        id: uid('ps_'),
        name: p.name,
        enabled: p.enabled !== false,
        matchType: p.matchType === 'regex' ? 'regex' : 'glob',
        pattern: p.pattern,
        kind: p.kind === 'file' || p.kind === 'media' ? p.kind : 'any',
        apply: p.apply && typeof p.apply === 'object' ? p.apply : {},
      });
    }
    this.persist();
    return this.list;
  }

  private persist(): void {
    writeJsonSync(this.file, this.list, true);
    this.emit('changed', this.list);
  }
}
