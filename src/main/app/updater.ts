import { EventEmitter } from 'node:events';
import { app, net, shell } from 'electron';
import { REPO_NAME, REPO_OWNER, REPO_URL } from '@shared/defaults';
import type { UpdateStatus } from '@shared/types';
import { compareVersions } from '@shared/util';
import type { ScopedLogger } from '../core/logger';

/**
 * Update check. The NSIS-installed Windows build can download and install updates through
 * electron-updater; portable and development builds only compare versions against the
 * latest GitHub release and link to it.
 */
export class Updater extends EventEmitter {
  private state: UpdateStatus;
  private wired = false;

  constructor(
    private readonly log: ScopedLogger,
    private readonly portable: boolean,
  ) {
    super();
    this.state = {
      state: 'idle',
      currentVersion: app.getVersion(),
      latestVersion: '',
      notes: '',
      url: `${REPO_URL}/releases`,
      progress: 0,
      error: '',
      canInstall: this.canSelfInstall(),
    };
  }

  private canSelfInstall(): boolean {
    return app.isPackaged && !this.portable && process.platform === 'win32';
  }

  status(): UpdateStatus {
    return this.state;
  }

  private set(patch: Partial<UpdateStatus>): UpdateStatus {
    this.state = { ...this.state, ...patch };
    this.emit('status', this.state);
    return this.state;
  }

  private async updater() {
    // electron-updater is a CommonJS module that defines "autoUpdater" with a getter. Node
    // does not see such a getter as a named export of import(), only on the default export.
    const mod = (await import('electron-updater')) as typeof import('electron-updater') & { default?: typeof import('electron-updater') };
    const autoUpdater = mod.autoUpdater ?? mod.default?.autoUpdater;
    if (!autoUpdater) throw new Error('The updater could not be loaded. Download the new version from the release page.');
    if (!this.wired) {
      this.wired = true;
      autoUpdater.autoDownload = false;
      autoUpdater.autoInstallOnAppQuit = false;
      autoUpdater.on('download-progress', (p) => this.set({ state: 'downloading', progress: (p.percent || 0) / 100 }));
      autoUpdater.on('update-downloaded', () => this.set({ state: 'downloaded', progress: 1 }));
      autoUpdater.on('error', (err) => this.set({ state: 'error', error: err?.message || String(err) }));
    }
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
