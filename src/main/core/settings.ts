import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import { defaultSettings } from '@shared/defaults';
import type { DeepPartial, Settings } from '@shared/types';
import { deepMerge } from '@shared/util';
import { readJson, writeJsonSync } from './jsonstore';

/** Persistent application settings. Unknown keys from older versions are kept, missing ones get defaults. */
export class SettingsStore extends EventEmitter {
  private value: Settings;
  private readonly file: string;

  constructor(
    dataDir: string,
    private readonly defaultDownloadDir: string,
  ) {
    super();
    this.file = path.join(dataDir, 'settings.json');
    const stored = readJson<DeepPartial<Settings>>(this.file, {});
    this.value = this.normalize(deepMerge(defaultSettings(defaultDownloadDir), stored));
  }

  get(): Settings {
    return this.value;
  }

  set(patch: DeepPartial<Settings>): Settings {
    this.value = this.normalize(deepMerge(this.value, patch));
    this.save();
    this.emit('changed', this.value);
    return this.value;
  }

  reset(): Settings {
    this.value = defaultSettings(this.defaultDownloadDir);
    this.save();
    this.emit('changed', this.value);
    return this.value;
  }

  private normalize(s: Settings): Settings {
    const n = s.network;
    n.maxConcurrent = clampInt(n.maxConcurrent, 1, 64, 3);
    n.splits = clampInt(n.splits, 1, 64, 8);
    n.minSplitSize = clampInt(n.minSplitSize, 64 * 1024, 1024 ** 3, 1024 * 1024);
    n.retries = clampInt(n.retries, 0, 1000, 8);
    n.retryDelayMs = clampInt(n.retryDelayMs, 100, 600_000, 1500);
    n.speedLimit = clampInt(n.speedLimit, 0, Number.MAX_SAFE_INTEGER, 0);
    n.connectTimeoutSec = clampInt(n.connectTimeoutSec, 1, 600, 30);
    n.readTimeoutSec = clampInt(n.readTimeoutSec, 1, 3600, 60);
    n.maxRedirects = clampInt(n.maxRedirects, 0, 50, 10);
    s.listing.maxFolders = clampInt(s.listing.maxFolders, 0, 100_000_000, 0);
    s.listing.maxFiles = clampInt(s.listing.maxFiles, 0, 100_000_000, 0);
    if (!s.general.downloadDir) s.general.downloadDir = this.defaultDownloadDir;
    return s;
  }

  private save(): void {
    try {
      writeJsonSync(this.file, this.value, true);
    } catch {
      /* keep running with in-memory settings */
    }
  }
}

function clampInt(v: unknown, lo: number, hi: number, fallback: number): number {
  const n = typeof v === 'number' ? v : parseInt(String(v), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}
