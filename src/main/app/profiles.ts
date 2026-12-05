import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { app, BaseWindow, session, WebContentsView, type Session } from 'electron';
import { IPC_EVENT, type BrowserState } from '@shared/ipc';
import type { BrowserProfile } from '@shared/types';
import { uid } from '@shared/util';
import { readJson, writeJsonSync } from '../core/jsonstore';
import type { CookieProvider } from '../core/services';
import type { HttpRequest, HttpResponse, Transport } from '../engines/http/transport';

const TOOLBAR_HEIGHT = 52;

interface BrowserWindowEntry {
  id: number;
  profileId: string;
  window: BaseWindow;
  toolbar: WebContentsView;
  page: WebContentsView;
}

/** A plain Chrome user agent: sites treat "Electron/x" as an embedded browser and may refuse sign-in. */
function cleanUserAgent(ua: string): string {
  return ua
    .replace(/\s?Electron\/[\d.]+/i, '')
    .replace(new RegExp(`\\s?${app.getName().replace(/[^\w]/g, '.')}\\/[\\d.]+`, 'i'), '')
    .replace(/\s?aio-downloader\/[\d.]+/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Browser profiles: each profile is a persistent Electron session (cookies, storage, cache)
 * that the user can sign in with and that downloads can borrow cookies from.
 */
export class ProfileManager extends EventEmitter implements CookieProvider {
  private profiles: BrowserProfile[];
  private readonly file: string;
  private readonly windows = new Map<number, BrowserWindowEntry>();
  private seq = 1;

  constructor(
    dataDir: string,
    private readonly toolbarUrl: (windowId: number) => { url?: string; file?: string; search: string },
    private readonly preload: string,
  ) {
    super();
    this.file = path.join(dataDir, 'profiles.json');
    this.profiles = readJson<BrowserProfile[]>(this.file, []);
    if (!Array.isArray(this.profiles)) this.profiles = [];
  }

  list(): BrowserProfile[] {
    return this.profiles;
  }

  get(id: string): BrowserProfile | undefined {
    return this.profiles.find((p) => p.id === id);
  }

  save(input: Partial<BrowserProfile> & { name: string }): BrowserProfile {
    let profile = input.id ? this.get(input.id) : undefined;
    if (profile) {
      profile.name = input.name.trim() || profile.name;
      if (input.userAgent !== undefined) profile.userAgent = input.userAgent.trim();
      if (input.startUrl !== undefined) profile.startUrl = input.startUrl.trim();
      this.applyUserAgent(profile);
    } else {
      profile = {
        id: uid('p_'),
        name: input.name.trim() || 'Profile',
        userAgent: (input.userAgent || '').trim(),
        startUrl: (input.startUrl || '').trim(),
        createdAt: Date.now(),
        lastUsedAt: 0,
      };
      this.profiles.push(profile);
    }
    this.persist();
    return profile;
  }

  async delete(id: string): Promise<void> {
    for (const w of [...this.windows.values()]) if (w.profileId === id) w.window.close();
    const ses = this.session(id);
    await ses.clearStorageData().catch(() => {});
    await ses.clearCache().catch(() => {});
    this.profiles = this.profiles.filter((p) => p.id !== id);
    this.persist();
    // The partition folder can only be removed once Chromium has released it.
    const dir = path.join(app.getPath('userData'), 'Partitions', `profile-${id}`);
    setTimeout(() => fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}), 1500);
  }

  async clear(id: string): Promise<void> {
    const ses = this.session(id);
    await ses.clearStorageData().catch(() => {});
    await ses.clearCache().catch(() => {});
  }

  session(id: string): Session {
    const ses = session.fromPartition(`persist:profile-${id}`);
    const profile = this.get(id);
    if (profile) this.applyUserAgent(profile, ses);
    return ses;
  }

  private applyUserAgent(profile: BrowserProfile, ses = session.fromPartition(`persist:profile-${profile.id}`)): void {
    ses.setUserAgent(profile.userAgent || cleanUserAgent(session.defaultSession.getUserAgent()));
  }

  private persist(): void {
    writeJsonSync(this.file, this.profiles, true);
    this.emit('changed', this.profiles);
  }

  // ------------------------------------------------------------ CookieProvider

  userAgent(profileId: string): string {
    const profile = this.get(profileId);
    if (!profile) return '';
    return profile.userAgent || cleanUserAgent(session.defaultSession.getUserAgent());
  }

  async header(profileId: string, url: string): Promise<string> {
    if (!this.get(profileId) || !/^https?:/i.test(url)) return '';
    const cookies = await this.session(profileId).cookies.get({ url });
    return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  }

  async exportNetscape(profileId: string, file: string): Promise<number> {
    if (!this.get(profileId)) return 0;
    const cookies = await this.session(profileId).cookies.get({});
    const lines = ['# Netscape HTTP Cookie File', '# Exported by AIO Downloader', ''];
    for (const c of cookies) {
      const domain = c.domain || '';
      const includeSub = domain.startsWith('.') ? 'TRUE' : 'FALSE';
      const expires = c.session || !c.expirationDate ? 0 : Math.round(c.expirationDate);
      lines.push([`${c.httpOnly ? '#HttpOnly_' : ''}${domain}`, includeSub, c.path || '/', c.secure ? 'TRUE' : 'FALSE', expires, c.name, c.value].join('\t'));
    }
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, lines.join('\n') + '\n', { mode: 0o600 });
    return cookies.length;
  }

  async cookieCount(profileId: string): Promise<number> {
    if (!this.get(profileId)) return 0;
    return (await this.session(profileId).cookies.get({})).length;
  }

  /** Transport that sends requests through the profile's Chromium network stack (cookies, TLS fingerprint). */
  transport(profileId: string): Transport | null {
    if (!this.get(profileId)) return null;
    const ses = this.session(profileId);
    return {
      name: 'chromium',
      followsRedirects: true,
      // Chromium allows six HTTP/1.1 connections per host.
      maxConnectionsPerHost: 6,
      async request(req: HttpRequest): Promise<HttpResponse> {
        const hasBody = req.body !== undefined && req.body !== null && req.body !== '';
        const res = await ses.fetch(req.url, {
          method: req.method,
          headers: req.headers,
          body: hasBody ? (req.body as string) : undefined,
          signal: req.signal,
          redirect: 'follow',
          credentials: 'include',
          cache: 'no-store',
        });
        const headers: Record<string, string> = {};
        res.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
        const body = res.body ? Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream) : Readable.from([]);
        return { status: res.status, headers, url: res.url || req.url, body };
      },
      async close(): Promise<void> {},
    };
  }

  // ------------------------------------------------------------ login browser

  openBrowser(profileId: string, url: string): number {
    const profile = this.get(profileId);
    if (!profile) throw new Error('Unknown browser profile');
    const ses = this.session(profileId);
    const id = this.seq++;
    const window = new BaseWindow({
      width: 1180,
      height: 820,
      title: `${profile.name} — browser profile`,
      autoHideMenuBar: true,
    });
    window.setMenuBarVisibility(false);
    const toolbar = new WebContentsView({ webPreferences: { preload: this.preload, sandbox: false, contextIsolation: true } });
    const page = new WebContentsView({ webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false } });
    window.contentView.addChildView(toolbar);
    window.contentView.addChildView(page);
    const entry: BrowserWindowEntry = { id, profileId, window, toolbar, page };
    this.windows.set(id, entry);

    const layout = () => {
      const { width, height } = window.getContentBounds();
      toolbar.setBounds({ x: 0, y: 0, width, height: TOOLBAR_HEIGHT });
      page.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width, height: Math.max(0, height - TOOLBAR_HEIGHT) });
    };
    layout();
    window.on('resize', layout);

    const send = () => {
      if (toolbar.webContents.isDestroyed() || page.webContents.isDestroyed()) return;
      const wc = page.webContents;
      const state: BrowserState = {
        windowId: id,
        profileId,
        profileName: profile.name,
        url: wc.getURL(),
        title: wc.getTitle(),
        loading: wc.isLoading(),
        canGoBack: wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward(),
      };
      toolbar.webContents.send(IPC_EVENT, 'browser:state', state);
    };
    const wc = page.webContents;
    for (const ev of ['did-navigate', 'did-navigate-in-page', 'did-start-loading', 'did-stop-loading', 'page-title-updated', 'did-fail-load'] as const) {
      wc.on(ev as 'did-stop-loading', send);
    }
    wc.on('page-title-updated', (_e, title) => window.setTitle(`${title} — ${profile.name}`));
    // Sign-in popups (OAuth) open as ordinary windows in the same profile.
    wc.setWindowOpenHandler(() => ({
      action: 'allow',
      overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false } },
    }));
    toolbar.webContents.on('did-finish-load', send);

    const target = this.toolbarUrl(id);
    if (target.url) void toolbar.webContents.loadURL(`${target.url}${target.search}`);
    else if (target.file) void toolbar.webContents.loadFile(target.file, { search: target.search });

    const start = normalizeUrl(url || profile.startUrl || 'https://www.google.com/');
    void wc.loadURL(start).catch(() => {});

    window.on('closed', () => {
      this.windows.delete(id);
      void ses.cookies.flushStore().catch(() => {});
      if (!toolbar.webContents.isDestroyed()) toolbar.webContents.close();
      if (!page.webContents.isDestroyed()) page.webContents.close();
      this.emit('browser-closed', profileId);
    });

    profile.lastUsedAt = Date.now();
    if (url) profile.startUrl = profile.startUrl || url;
    this.persist();
    return id;
  }

  command(windowId: number, command: 'back' | 'forward' | 'reload' | 'stop' | 'navigate' | 'done', url?: string): void {
    const entry = this.windows.get(windowId);
    if (!entry) return;
    const wc = entry.page.webContents;
    switch (command) {
      case 'back':
        if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
        break;
      case 'forward':
        if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
        break;
      case 'reload':
        wc.reload();
        break;
      case 'stop':
        wc.stop();
        break;
      case 'navigate':
        if (url) void wc.loadURL(normalizeUrl(url)).catch(() => {});
        break;
      case 'done':
        entry.window.close();
        break;
    }
  }

  closeAll(): void {
    for (const w of [...this.windows.values()]) w.window.close();
  }
}

export function normalizeUrl(input: string): string {
  const s = input.trim();
  if (!s) return 'about:blank';
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return s;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/.*)?$/.test(s) || s.startsWith('localhost')) return `https://${s}`;
  return `https://www.google.com/search?q=${encodeURIComponent(s)}`;
}
