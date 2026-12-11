import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { app, net, shell } from 'electron';
import type { AppUpdater } from 'electron-updater';
import { REPO_NAME, REPO_OWNER, REPO_URL } from '@shared/defaults';
import type { SelfUpdateKind, UpdateStatus } from '@shared/types';
import { compareVersions } from '@shared/util';
import type { ScopedLogger } from '../core/logger';
import { selfUpdateKind } from './update-kind';

function readPackageType(): string {
  try {
    return fs.readFileSync(path.join(process.resourcesPath, 'package-type'), 'utf8');
  } catch {
    return '';
  }
}

/**
 * Update check. Installed builds (Windows setup, AppImage, .deb) download and install updates
 * through electron-updater; the others only compare versions against the latest GitHub
 * release and link to it.
 */
export class Updater extends EventEmitter {
  private state: UpdateStatus;
  private readonly kind: SelfUpdateKind;
  private instance: AppUpdater | null = null;

  constructor(
    private readonly log: ScopedLogger,
    private readonly portable: boolean,
  ) {
    super();
    this.kind = selfUpdateKind({
      platform: process.platform,
      packaged: app.isPackaged,
      portable: this.portable,
      appImage: process.env.APPIMAGE,
      packageType: process.platform === 'linux' && app.isPackaged ? readPackageType() : '',
    });
    this.state = {
      state: 'idle',
      currentVersion: app.getVersion(),
      latestVersion: '',
      notes: '',
      url: `${REPO_URL}/releases`,
      progress: 0,
      error: '',
      canInstall: this.kind !== '',
      installKind: this.kind,
    };
    if (this.kind) this.log.info(`updates install as: ${this.kind}`);
  }

  private canSelfInstall(): boolean {
    return this.kind !== '';
  }

  status(): UpdateStatus {
    return this.state;
  }

  private set(patch: Partial<UpdateStatus>): UpdateStatus {
    this.state = { ...this.state, ...patch };
    this.emit('status', this.state);
    return this.state;
  }

  private async updater(): Promise<AppUpdater> {
    if (this.instance) return this.instance;
    // The updater class follows how this copy was installed, not electron-updater's own guess.
    const lib = await import('electron-updater');
    // A named import of autoUpdater is undefined here: it is only a property of the default
    // export, and the classes are the named exports.
    const autoUpdater: AppUpdater = this.kind === 'appimage' ? new lib.AppImageUpdater() : this.kind === 'deb' ? new lib.DebUpdater() : new lib.NsisUpdater();
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.on('download-progress', (p) => this.set({ state: 'downloading', progress: (p.percent || 0) / 100 }));
    autoUpdater.on('update-downloaded', () => this.set({ state: 'downloaded', progress: 1 }));
    autoUpdater.on('error', (err) => this.set({ state: 'error', error: err?.message || String(err) }));
    this.instance = autoUpdater;
    return autoUpdater;
  }

  async check(): Promise<UpdateStatus> {
    this.set({ state: 'checking', error: '' });
    try {
      if (this.canSelfInstall()) {
        const autoUpdater = await this.updater();
        const result = await autoUpdater.checkForUpdates();
        const info = result?.updateInfo;
        if (info && compareVersions(info.version, app.getVersion()) > 0) {
          const notes = typeof info.releaseNotes === 'string' ? info.releaseNotes : (info.releaseNotes || []).map((n) => n.note).join('\n');
          return this.set({ state: 'available', latestVersion: info.version, notes: notes || '', url: `${REPO_URL}/releases/tag/v${info.version}` });
        }
        return this.set({ state: 'not-available', latestVersion: info?.version || app.getVersion() });
      }
      return await this.checkGitHub();
    } catch (err) {
      const message = (err as Error)?.message || String(err);
      this.log.warn(`update check failed: ${message}`);
      // electron-updater fails when a release has no update metadata; fall back to the API.
      if (this.canSelfInstall()) {
        try {
          return await this.checkGitHub();
        } catch {
          /* report the original error */
        }
      }
      return this.set({ state: 'error', error: message });
    }
  }

  private async checkGitHub(): Promise<UpdateStatus> {
    const res = await net.fetch(`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'AIO-Downloader' },
    });
    if (res.status === 404) return this.set({ state: 'not-available', latestVersion: '', notes: 'No release has been published yet.' });
    if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status}`);
    const data = (await res.json()) as { tag_name?: string; body?: string; html_url?: string };
    const latest = (data.tag_name || '').replace(/^v/i, '');
    if (latest && compareVersions(latest, app.getVersion()) > 0) {
      return this.set({ state: 'available', latestVersion: latest, notes: data.body || '', url: data.html_url || this.state.url });
    }
    return this.set({ state: 'not-available', latestVersion: latest || app.getVersion() });
  }

  async download(): Promise<void> {
    if (!this.canSelfInstall()) {
      await shell.openExternal(this.state.url);
      return;
    }
    const autoUpdater = await this.updater();
    this.set({ state: 'downloading', progress: 0 });
    await autoUpdater.downloadUpdate();
  }

  async install(): Promise<void> {
    if (!this.canSelfInstall()) return;
    const autoUpdater = await this.updater();
    autoUpdater.quitAndInstall(false, true);
  }
}
