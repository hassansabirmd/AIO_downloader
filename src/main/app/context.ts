import * as fs from 'node:fs';
import * as path from 'node:path';
import { app, Notification, type BrowserWindow } from 'electron';
import { APP_NAME } from '@shared/defaults';
import { IPC_EVENT, type AppEventName, type AppEvents } from '@shared/ipc';
import type { Task } from '@shared/types';
import { formatBytes } from '@shared/util';
import { BinaryManager } from '../binaries/manager';
import { RateLimiter } from '../core/limiter';
import { Logger } from '../core/logger';
import { DownloadManager } from '../core/manager';
import { PresetStore } from '../core/presets';
import { Scheduler } from '../core/scheduler';
import type { CoreServices } from '../core/services';
import { SettingsStore } from '../core/settings';
import { Aria2Engine } from '../engines/aria2/engine';
import { createTranscoder } from '../engines/ffmpeg/transcode';
import { HttpEngine } from '../engines/http/engine';
import { YtdlpEngine } from '../engines/ytdlp/engine';
import { createExtractor } from '../features/extract';
import { PluginHost } from '../plugins/host';
import { ProfileManager } from './profiles';
import { Updater } from './updater';

export interface AppContext {
  dataDir: string;
  portable: boolean;
  resourcesDir: string;
  preload: string;
  services: CoreServices;
  settings: SettingsStore;
  logger: Logger;
  binaries: BinaryManager;
  profiles: ProfileManager;
  presets: PresetStore;
  plugins: PluginHost;
  manager: DownloadManager;
  scheduler: Scheduler;
  updater: Updater;
  ytdlp: YtdlpEngine;
  aria2: Aria2Engine;
  window: BrowserWindow | null;
  send<K extends AppEventName>(name: K, payload: AppEvents[K]): void;
  rendererTarget(search: string): { url?: string; file?: string; search: string };
  dispose(): Promise<void>;
}

/** Folder holding files shipped next to the app (docs, examples, script runner). */
function resolveResourcesDir(): string {
  return app.isPackaged ? process.resourcesPath : app.getAppPath();
}

function bundled7z(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    let p = (require('7zip-bin') as { path7za: string }).path7za;
    // Executables cannot be started from inside the asar archive.
    p = p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
    if (!fs.existsSync(p)) return '';
    if (process.platform !== 'win32') {
      try {
        fs.accessSync(p, fs.constants.X_OK);
      } catch {
        // Only possible where the file belongs to the user (development, unpacked folder):
        // the .deb installs it as root and an AppImage is mounted read-only, both executable.
        try {
          fs.chmodSync(p, 0o755);
        } catch {
          /* reported as "not runnable" by the Binary manager */
        }
      }
    }
    return p;
  } catch {
    return '';
  }
}

export function createAppContext(portable: boolean): AppContext {
  const dataDir = app.getPath('userData');
  fs.mkdirSync(dataDir, { recursive: true });
  const resourcesDir = resolveResourcesDir();
  const preload = path.join(__dirname, '../preload/index.js');

  const settings = new SettingsStore(dataDir, app.getPath('downloads'));
  const logger = new Logger(path.join(dataDir, 'logs'), settings.get().debug.logLevel);
  const log = logger.scope('app');
  log.info(`${APP_NAME} ${app.getVersion()} starting (electron ${process.versions.electron}, ${process.platform} ${process.arch}, portable=${portable})`);
  log.info(`data directory: ${dataDir}`);
  void logger.prune(settings.get().debug.keepLogsDays);

  const binaries = new BinaryManager({ dataDir, settings, logger, bundled7z: bundled7z() });
  const globalLimiter = new RateLimiter(settings.get().network.speedLimitEnabled ? settings.get().network.speedLimit : 0);

  const ctx = {} as AppContext;
  const rendererTarget = (search: string) => {
    const dev = process.env.ELECTRON_RENDERER_URL;
    if (!app.isPackaged && dev) return { url: dev, search };
    return { file: path.join(__dirname, '../renderer/index.html'), search };
  };
  const profiles = new ProfileManager(dataDir, (windowId) => rendererTarget(`?view=browser&win=${windowId}`), preload);

  const services: CoreServices = {
    dataDir,
    settings,
    logger,
    binaries,
    cookies: profiles,
    globalLimiter,
    chromiumTransport: (id) => profiles.transport(id),
  };
  const presets = new PresetStore(dataDir);
  const plugins = new PluginHost(services, {
    runnerPath: path.join(resourcesDir, 'resources', 'script-runner.cjs'),
    appVersion: app.getVersion(),
  });
  const ytdlp = new YtdlpEngine(services);
  const aria2 = new Aria2Engine(services);
  const manager = new DownloadManager({
    services,
    engines: { http: new HttpEngine(services), ytdlp, aria2 },
    plugins,
    presets: () => presets.all(),
    extract: createExtractor(() => binaries.resolve('7z')),
    transcode: createTranscoder(services),
  });
  const scheduler = new Scheduler({
    settings,
    manager,
    limiter: globalLimiter,
    quit: () => app.quit(),
    logger: logger.scope('scheduler'),
  });
  const updater = new Updater(logger.scope('updater'), portable);

  const send = <K extends AppEventName>(name: K, payload: AppEvents[K]) => {
    const w = ctx.window;
    if (w && !w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send(IPC_EVENT, name, payload);
  };

  // ---- wiring: core events → renderer
  manager.on('updated', (tasks: Task[]) => send('tasks:updated', tasks));
  manager.on('removed', (ids: string[]) => send('tasks:removed', ids));
  manager.on('stats', (stats) => {
    send('stats', stats);
    const w = ctx.window;
    if (w && !w.isDestroyed()) w.setProgressBar(stats.running > 0 ? (stats.total > 0 ? Math.max(0.01, stats.fraction) : 2) : -1);
  });
  settings.on('changed', (s) => {
    logger.setLevel(s.debug.logLevel);
    send('settings:changed', s);
  });
  binaries.on('changed', (list) => send('binaries:changed', list));
  profiles.on('changed', (list) => send('profiles:changed', list));
  presets.on('changed', (list) => send('presets:changed', list));
  updater.on('status', (s) => send('update:status', s));
  scheduler.on('countdown', (c) => send('post-action:countdown', c));
  logger.on('line', (line) => send('log', line));

  // ---- desktop notifications
  const notify = (title: string, body: string) => {
    if (!Notification.isSupported()) return;
    const n = new Notification({ title, body, silent: false });
    n.on('click', () => {
      const w = ctx.window;
      if (w && !w.isDestroyed()) {
        if (w.isMinimized()) w.restore();
        w.show();
        w.focus();
      }
    });
    n.show();
  };
  manager.on('task-finished', (task: Task) => {
    const n = settings.get().notifications;
    // Parts of a multi-part set and playlist entries are reported once, by their group.
    if (task.parentId) return;
    if (task.status === 'completed' && n.onComplete) {
      const size = task.outputs.reduce((sum, o) => sum + Math.max(0, o.size), 0);
      notify('Download complete', `${task.name}${size > 0 ? ` — ${formatBytes(size)}` : ''}`);
    } else if (task.status === 'failed' && n.onFailed) {
      notify('Download failed', `${task.name}\n${task.error}`);
    }
  });
  manager.on('queue-done', (r: { completed: number; failed: number }) => {
    if (settings.get().notifications.onQueueDone && r.completed + r.failed > 1) {
      notify('All downloads finished', `${r.completed} completed${r.failed ? `, ${r.failed} failed` : ''}`);
    }
  });

  Object.assign(ctx, {
    dataDir,
    portable,
    resourcesDir,
    preload,
    services,
    settings,
    logger,
    binaries,
    profiles,
    presets,
    plugins,
    manager,
    scheduler,
    updater,
    ytdlp,
    aria2,
    window: null,
    send,
    rendererTarget,
    async dispose() {
      log.info('shutting down');
      scheduler.stop();
      profiles.closeAll();
      manager.dispose();
      await Promise.race([manager.idle(), new Promise((r) => setTimeout(r, 4000))]);
      await Promise.race([aria2.shutdown().catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
      await plugins.sheet.flush().catch(() => {});
      logger.flush();
    },
  } satisfies AppContext);

  scheduler.start();
  void binaries.refresh().catch((err) => log.warn(`binary detection failed: ${err}`));
  return ctx;
}
