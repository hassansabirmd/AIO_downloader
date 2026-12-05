import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DeepPartial, EngineId, Settings, Task } from '../../src/shared/types';
import { RateLimiter } from '../../src/main/core/limiter';
import { Logger } from '../../src/main/core/logger';
import { DownloadManager, type ManagerDeps } from '../../src/main/core/manager';
import { noCookies, noPlugins, type CoreServices, type Engine, type PipelinePlugins } from '../../src/main/core/services';
import { SettingsStore } from '../../src/main/core/settings';
import { HttpEngine } from '../../src/main/engines/http/engine';

export interface Harness {
  root: string;
  dataDir: string;
  downloadDir: string;
  services: CoreServices;
  manager: DownloadManager;
  settings: SettingsStore;
  /** Recreates the manager on the same data directory (simulates an app restart). */
  restart(): DownloadManager;
  cleanup(): Promise<void>;
}

export interface HarnessOptions {
  settings?: DeepPartial<Settings>;
  plugins?: PipelinePlugins;
  engines?: (services: CoreServices) => Partial<Record<EngineId, Engine>>;
  deps?: (services: CoreServices) => Partial<ManagerDeps>;
  services?: Partial<CoreServices>;
}

export function makeHarness(opts: HarnessOptions = {}): Harness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-test-'));
  const dataDir = path.join(root, 'data');
  const downloadDir = path.join(root, 'downloads');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });
  const settings = new SettingsStore(dataDir, downloadDir);
  settings.set({ network: { retryDelayMs: 100, minSplitSize: 64 * 1024 } });
  if (opts.settings) settings.set(opts.settings);
  const logger = new Logger(path.join(dataDir, 'logs'), 'debug');
  const services: CoreServices = {
    dataDir,
    settings,
    logger,
    binaries: { resolve: () => '' },
    cookies: noCookies,
    globalLimiter: new RateLimiter(0),
    ...(opts.services ?? {}),
  };
  const build = () =>
    new DownloadManager({
      services,
      engines: { http: new HttpEngine(services), ...(opts.engines?.(services) ?? {}) },
      plugins: opts.plugins ?? noPlugins,
      presets: () => [],
      ...(opts.deps?.(services) ?? {}),
    });
  const h: Harness = {
    root,
    dataDir,
    downloadDir,
    services,
    settings,
    manager: build(),
    restart() {
      h.manager.dispose();
      h.manager = build();
      return h.manager;
    },
    async cleanup() {
      h.manager.dispose();
      await h.manager.idle();
      logger.flush();
      await fs.promises.rm(root, { recursive: true, force: true }).catch(() => {});
    },
  };
  return h;
}

/** Waits until the task reaches one of the given statuses. */
export function waitFor(manager: DownloadManager, id: string, statuses: Task['status'][], timeoutMs = 45_000): Promise<Task> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      const t = manager.get(id);
      if (!t) return reject(new Error(`task ${id} disappeared`));
      if (statuses.includes(t.status)) return resolve(t);
      if (Date.now() - started > timeoutMs) return reject(new Error(`timeout waiting for ${statuses.join('/')}; task is ${t.status} stage=${t.stage} error=${t.error}`));
      setTimeout(check, 25);
    };
    check();
  });
}

/** Waits until a predicate over the task holds. */
export function waitUntil(manager: DownloadManager, id: string, pred: (t: Task) => boolean, timeoutMs = 45_000): Promise<Task> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      const t = manager.get(id);
      if (!t) return reject(new Error(`task ${id} disappeared`));
      if (pred(t)) return resolve(t);
      if (Date.now() - started > timeoutMs) return reject(new Error(`timeout; task is ${t.status} stage=${t.stage} downloaded=${t.progress.downloaded}`));
      setTimeout(check, 20);
    };
    check();
  });
}
