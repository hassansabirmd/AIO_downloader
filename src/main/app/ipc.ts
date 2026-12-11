import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron';
import { parseCookieInput } from '@shared/cookies';
import { parseCurl } from '@shared/curl';
import { APP_NAME, defaultRequest, REPO_URL } from '@shared/defaults';
import { IPC_CALL, type ApiHandlers } from '@shared/ipc';
import type { RequestOptions, SitePreset, Task } from '@shared/types';
import { deepMerge, redactValue, sanitizeFileName, uid } from '@shared/util';
import { runProcess } from '../core/proc';
import { describeError } from '../engines/http/client';
import { createClient } from '../engines/http/engine';
import { probeHttp } from '../engines/http/probe';
import { ListingStore } from '../features/listingStore';
import type { AppContext } from './context';

const DOCS: { name: string; title: string }[] = [
  { name: 'user-guide', title: 'User guide' },
  { name: 'plugins', title: 'Plugins' },
  { name: 'scripting', title: 'Scripting guide' },
  { name: 'shortcuts', title: 'Keyboard shortcuts' },
  { name: 'troubleshooting', title: 'Troubleshooting' },
];

function fullRequest(partial: Partial<RequestOptions> | undefined): RequestOptions {
  return deepMerge(defaultRequest(), partial ?? {});
}

function redactTask(t: Task): unknown {
  return {
    ...t,
    request: {
      ...t.request,
      cookies: redactValue(t.request.cookies),
      headers: t.request.headers.map((h) => (/authorization|cookie|token|key|secret/i.test(h.name) ? { ...h, value: redactValue(h.value) } : h)),
      proxy: t.request.proxy.replace(/\/\/[^@/]+@/, '//***@'),
    },
    outputs: t.outputs.map((o) => ({ ...o, meta: Object.keys(o.meta).length ? '(redacted)' : {} })),
  };
}

export function registerIpc(ctx: AppContext): void {
  const { manager, settings, profiles, presets, binaries, plugins, logger } = ctx;
  const log = logger.scope('ipc');
  const parent = () => (ctx.window && !ctx.window.isDestroyed() ? ctx.window : undefined);
  const showOpen = (options: Electron.OpenDialogOptions) => {
    const p = parent();
    return p ? dialog.showOpenDialog(p, options) : dialog.showOpenDialog(options);
  };
  const showSave = (options: Electron.SaveDialogOptions) => {
    const p = parent();
    return p ? dialog.showSaveDialog(p, options) : dialog.showSaveDialog(options);
  };

  let listingScan: AbortController | null = null;
  const listings = new ListingStore(ctx.services.dataDir);

  const handlers: ApiHandlers = {
    // ------------------------------------------------------------ tasks
    listTasks: () => manager.list(),
    addTasks: (specs, opts) => manager.addTasks(specs, opts),
    addMultipart: (spec, opts) => manager.addMultipart(spec, opts),
    addPlaylist: (spec, opts) => manager.addPlaylist(spec, opts),
    addFolder: async (spec, opts) => {
      const info = listings.summary(spec.listingId);
      const list = await listings.pick(spec.listingId, spec.selection, spec.keepFolders);
      if (!list.count) {
        await fs.promises.rm(list.path, { force: true }).catch(() => {});
        throw new Error('No files selected');
      }
      return manager.addFolder({ name: spec.name, url: info.url, list, base: spec.base }, opts);
    },
    startTasks: (ids) => manager.start(ids),
    pauseTasks: (ids) => manager.pause(ids),
    cancelTasks: (ids) => manager.cancel(ids),
    retryTasks: (ids) => manager.retry(ids),
    editTasks: (ids, edit, opts) => manager.edit(ids, edit, opts),
    removeTasks: (ids, deleteFiles) => manager.remove(ids, deleteFiles),
    moveTasks: (ids, direction) => manager.move(ids, direction),
    startAll: () => manager.startAll(),
    pauseAll: () => manager.pauseAll(),
    clearCompleted: () => manager.clearCompleted(),
    getTaskDetails: (id) => manager.getDetails(id),
    getStats: () => manager.stats(),
    copyAsCurl: (id) => {
      const text = manager.copyAsCurl(id);
      if (text) clipboard.writeText(text);
      return text;
    },
    exportTaskList: async () => {
      const r = await showSave({ title: 'Export download list', defaultPath: 'aio-downloads.txt', filters: [{ name: 'Text', extensions: ['txt'] }] });
      if (r.canceled || !r.filePath) return '';
      const lines = manager
        .list()
        .filter((t) => t.kind !== 'group')
        .map((t) => t.url);
      await fs.promises.writeFile(r.filePath, lines.join('\n') + '\n');
      return r.filePath;
    },
    openTaskFile: async (id) => {
      const t = manager.get(id);
      const file = t?.outputs.find((o) => o.savedTo)?.savedTo;
      if (!file) return 'No local file for this download';
      return shell.openPath(file);
    },
    showTaskInFolder: (id) => {
      const t = manager.get(id);
      const file = t?.outputs.find((o) => o.savedTo)?.savedTo;
      if (file && fs.existsSync(file)) shell.showItemInFolder(file);
      else void shell.openPath(t?.saveDir || settings.get().general.downloadDir);
    },

    // ------------------------------------------------------------ probing & import
    probeFile: async (url, request) => {
      const req = fullRequest(request);
      const { client, transport } = createClient(ctx.services, url, req);
      try {
        return await probeHttp(client, url, req.method);
      } finally {
        await transport.close();
      }
    },
    probeMedia: (url, request, flat) => ctx.ytdlp.probeMedia(url, fullRequest(request), flat),
    previewMediaCommand: (spec) => {
      const s = settings.get();
      const fake = {
        id: 'preview',
        kind: 'media',
        engine: 'ytdlp',
        url: spec.url || 'URL',
        name: spec.name || '',
        request: fullRequest(spec.request),
        media: deepMerge(s.media.defaults, spec.media ?? {}),
        file: { fileName: '', splits: 0, speedLimit: spec.file?.speedLimit ?? 0, checksum: { algo: 'auto', value: '' }, extract: { enabled: false, password: '', deleteArchive: false, toSubfolder: true } },
        post: { scriptId: '', destination: 'local', remote: '', remotePath: '', log: false },
        saveDir: spec.saveDir || '',
        subDir: '',
        meta: {},
        outputs: [],
        stages: [],
      } as unknown as Task;
      return ctx.ytdlp.previewCommand(fake);
    },
    scanListing: async (url, request, options) => {
      listingScan?.abort();
      const controller = new AbortController();
      listingScan = controller;
      try {
        return await listings.scan(ctx.services, url, fullRequest(request), options, controller.signal, (p) => ctx.send('listing:progress', p));
      } finally {
        if (listingScan === controller) listingScan = null;
      }
    },
    stopListingScan: () => listingScan?.abort(),
    queryListing: (id, selection, limit) => listings.query(id, selection, Math.max(0, Math.min(2000, limit))),
    saveListing: async (id, selection) => {
      const info = listings.summary(id);
      const r = await showSave({
        title: 'Save the file list',
        defaultPath: `${sanitizeFileName(info.name, 'folder')} file list.jsonl`,
        filters: [
          { name: 'File list that can be opened again', extensions: ['jsonl'] },
          { name: 'Table: folder, name, size, link', extensions: ['csv'] },
          { name: 'Links only, one per line', extensions: ['txt'] },
        ],
      });
      if (r.canceled || !r.filePath) return null;
      return { path: r.filePath, count: await listings.save(id, selection, r.filePath) };
    },
    openListing: async () => {
      const r = await showOpen({ title: 'Open a saved file list', properties: ['openFile'], filters: [{ name: 'File lists', extensions: ['jsonl', 'txt'] }, { name: 'All files', extensions: ['*'] }] });
      if (r.canceled || !r.filePaths[0]) return null;
      return listings.open(r.filePaths[0]);
    },
    discoverParts: async (urls, request) => {
      const req = fullRequest(request);
      const out: { url: string; ok: boolean; size: number; status: number }[] = [];
      // Probe in order and stop at the first gap: later indexes will not exist either.
      for (const url of urls.slice(0, 500)) {
        const { client, transport } = createClient(ctx.services, url, req);
        try {
          const p = await probeHttp(client, url, 'GET');
          out.push({ url, ok: p.ok, size: p.size, status: p.status });
          if (!p.ok) break;
        } catch {
          out.push({ url, ok: false, size: -1, status: 0 });
          break;
        } finally {
          await transport.close();
        }
      }
      return out;
    },
    parseCurl: (text) => parseCurl(text),
    pickLinksFile: async () => {
      const r = await showOpen({ title: 'Import links from a text file', properties: ['openFile'], filters: [{ name: 'Text files', extensions: ['txt', 'list', 'csv', 'log'] }, { name: 'All files', extensions: ['*'] }] });
      if (r.canceled || !r.filePaths[0]) return null;
      const text = await fs.promises.readFile(r.filePaths[0], 'utf8');
      return { path: r.filePaths[0], text: text.replace(/^﻿/, '') };
    },
    pickCookiesFile: async () => {
      const r = await showOpen({ title: 'Import cookies (cookies.txt or JSON export)', properties: ['openFile'], filters: [{ name: 'Cookie files', extensions: ['txt', 'json'] }, { name: 'All files', extensions: ['*'] }] });
      if (r.canceled || !r.filePaths[0]) return null;
      const parsed = parseCookieInput(await fs.promises.readFile(r.filePaths[0], 'utf8'));
      return { path: r.filePaths[0], cookies: parsed.cookies, count: parsed.count };
    },

    // ------------------------------------------------------------ settings
    getSettings: () => settings.get(),
    setSettings: (patch) => settings.set(patch),
    resetSettings: () => settings.reset(),
    pickDirectory: async (current) => {
      const r = await showOpen({ title: 'Choose a folder', defaultPath: current || undefined, properties: ['openDirectory', 'createDirectory'] });
      return r.canceled ? '' : r.filePaths[0] || '';
    },
    pickFile: async (filters) => {
      const r = await showOpen({ title: 'Choose a file', properties: ['openFile'], filters: filters ?? [{ name: 'All files', extensions: ['*'] }] });
      return r.canceled ? '' : r.filePaths[0] || '';
    },

    // ------------------------------------------------------------ browser profiles
    listProfiles: () => profiles.list(),
    saveProfile: (profile) => profiles.save(profile),
    deleteProfile: (id) => profiles.delete(id),
    clearProfile: (id) => profiles.clear(id),
    openProfileBrowser: (id, url) => {
      profiles.openBrowser(id, url);
    },
    profileCookieCount: (id) => profiles.cookieCount(id),
    browserCommand: (windowId, command, url) => profiles.command(windowId, command, url),

    // ------------------------------------------------------------ presets
    listPresets: () => presets.all(),
    savePreset: (preset) => presets.save(preset),
    deletePreset: (id) => presets.remove(id),
    importPresets: async () => {
      const r = await showOpen({ title: 'Import site presets', properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] });
      if (r.canceled || !r.filePaths[0]) return presets.all();
      return presets.importMany(JSON.parse(await fs.promises.readFile(r.filePaths[0], 'utf8')));
    },
    exportPresets: async () => {
      const r = await showSave({ title: 'Export site presets', defaultPath: 'aio-presets.json', filters: [{ name: 'JSON', extensions: ['json'] }] });
      if (r.canceled || !r.filePath) return '';
      await fs.promises.writeFile(r.filePath, JSON.stringify(presets.all() as SitePreset[], null, 2));
      return r.filePath;
    },

    // ------------------------------------------------------------ binaries
    binaryStatus: () => binaries.refresh(),
    installBinary: (name) => {
      void binaries.install(name).catch((err) => {
        log.error(`installing ${name} failed: ${describeError(err)}`);
        ctx.send('toast', { intent: 'error', title: `Installing ${name} failed`, body: describeError(err) });
      });
    },
    installMissingBinaries: () => {
      void binaries.installMissing().catch((err) => {
        log.error(`installing tools failed: ${describeError(err)}`);
        ctx.send('toast', { intent: 'error', title: 'Installing tools failed', body: describeError(err) });
      });
    },

    // ------------------------------------------------------------ plugins
    rcloneListRemotes: () => plugins.rclone.listRemotes(),
    rcloneCreateRemote: (spec) => plugins.rclone.createRemote(spec),
    rcloneDeleteRemote: (name) => plugins.rclone.deleteRemote(name),
    rcloneTestRemote: (name) => plugins.rclone.testRemote(name),
    rcloneOpenConfig: () => {
      const exe = binaries.resolve('rclone');
      if (!exe) throw new Error('rclone is not installed. Open Tools → Binary Manager to install it.');
      const conf = plugins.rclone.configPath;
      if (process.platform === 'win32') {
        spawn('cmd.exe', ['/c', 'start', 'rclone config', 'cmd.exe', '/k', exe, '--config', conf, 'config'], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
      } else {
        const term = ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xterm'].find((t) => {
          try {
            return fs.existsSync(`/usr/bin/${t}`);
          } catch {
            return false;
          }
        });
        if (!term) throw new Error(`Run this in a terminal: "${exe}" --config "${conf}" config`);
        spawn(term, ['-e', exe, '--config', conf, 'config'], { detached: true, stdio: 'ignore' }).unref();
      }
    },
    testScript: (def, hook, samplePath) => plugins.scripts.test(def, hook, samplePath, path.join(os.tmpdir(), `aio-script-test-${uid()}`)),
    createExampleScript: async (kind) => {
      const names = { js: 'encrypt-aes-256-gcm.js', python: 'encrypt_aes_256_gcm.py', powershell: 'encrypt-aes-256-gcm.ps1' } as const;
      const src = path.join(ctx.resourcesDir, 'examples', 'scripts', names[kind]);
      const dir = path.join(ctx.dataDir, 'scripts');
      await fs.promises.mkdir(dir, { recursive: true });
      let dest = path.join(dir, names[kind]);
      for (let i = 1; fs.existsSync(dest); i++) dest = path.join(dir, names[kind].replace(/(\.\w+)$/, `-${i}$1`));
      await fs.promises.copyFile(src, dest);
      return dest;
    },
    sheetStatus: () => plugins.sheet.status(),
    sheetRebuild: () => plugins.sheet.rebuild(),

    // ------------------------------------------------------------ app
    appInfo: () => ({
      name: APP_NAME,
      version: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: `${process.platform} ${os.release()}`,
      arch: process.arch,
      portable: ctx.portable,
      packaged: app.isPackaged,
      userData: ctx.dataDir,
      logsDir: logger.dir,
      repoUrl: REPO_URL,
    }),
    getDoc: async (name) => {
      if (!/^[\w-]+$/.test(name)) return '';
      try {
        return await fs.promises.readFile(path.join(ctx.resourcesDir, 'docs', `${name}.md`), 'utf8');
      } catch {
        return `# Not found\n\nThe document "${name}" is missing from this installation.`;
      }
    },
    listDocs: () => DOCS.filter((d) => fs.existsSync(path.join(ctx.resourcesDir, 'docs', `${d.name}.md`))),
    recentLog: (limit) => logger.recent(limit),
    openPath: (p) => {
      void shell.openPath(p);
    },
    openExternal: (url) => {
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    },
    openLogsFolder: () => {
      logger.flush();
      void shell.openPath(logger.dir);
    },
    exportDebugBundle: async () => {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const r = await showSave({ title: 'Export debug bundle', defaultPath: `aio-debug-${stamp}.zip`, filters: [{ name: 'Zip archive', extensions: ['zip'] }] });
      if (r.canceled || !r.filePath) return '';
      const seven = binaries.resolve('7z');
      if (!seven) throw new Error('7-Zip is not available to create the bundle');
      logger.flush();
      const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'aio-debug-'));
      try {
        const s = settings.get();
        const safeSettings = {
          ...s,
          network: { ...s.network, proxy: s.network.proxy.replace(/\/\/[^@/]+@/, '//***@') },
          plugins: { ...s.plugins, script: { ...s.plugins.script, scripts: s.plugins.script.scripts.map((d) => ({ ...d, params: Object.fromEntries(Object.keys(d.params).map((k) => [k, '(redacted)'])) })) } },
        };
        await fs.promises.writeFile(path.join(tmp, 'settings.json'), JSON.stringify(safeSettings, null, 2));
        await fs.promises.writeFile(path.join(tmp, 'tasks.json'), JSON.stringify(manager.list().map(redactTask), null, 2));
        await fs.promises.writeFile(path.join(tmp, 'binaries.json'), JSON.stringify(binaries.status(), null, 2));
        await fs.promises.writeFile(path.join(tmp, 'app.json'), JSON.stringify(await handlers.appInfo(), null, 2));
        await fs.promises.cp(logger.dir, path.join(tmp, 'logs'), { recursive: true });
        await fs.promises.rm(r.filePath, { force: true });
        const res = await runProcess(seven, ['a', '-tzip', r.filePath, '.'], { cwd: tmp });
        if (res.code !== 0) throw new Error(res.stderr.trim() || `7-Zip exited with code ${res.code}`);
      } finally {
        await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
      }
      shell.showItemInFolder(r.filePath);
      return r.filePath;
    },
    checkForUpdates: () => ctx.updater.check(),
    updateStatus: () => ctx.updater.status(),
    downloadUpdate: () => ctx.updater.download(),
    installUpdate: () => ctx.updater.install(),
    cancelPostAction: () => ctx.scheduler.cancelPostAction(),
    toggleDevTools: () => {
      const w = BrowserWindow.getFocusedWindow() ?? ctx.window;
      w?.webContents.toggleDevTools();
    },
    readClipboard: () => clipboard.readText(),
    writeClipboard: (text) => clipboard.writeText(text),
  };

  ipcMain.handle(IPC_CALL, async (_event, method: keyof ApiHandlers, args: unknown[]) => {
    const fn = handlers[method] as ((...a: unknown[]) => unknown) | undefined;
    if (!fn) return { ok: false, error: `Unknown API method: ${String(method)}` };
    try {
      return { ok: true, value: await fn(...(Array.isArray(args) ? args : [])) };
    } catch (err) {
      const message = describeError(err);
      log.warn(`${String(method)} failed: ${message}`);
      return { ok: false, error: message };
    }
  });
}
