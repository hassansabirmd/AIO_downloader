import * as fs from 'node:fs';
import * as path from 'node:path';
import { app, BrowserWindow, nativeTheme, shell } from 'electron';
import { APP_NAME } from '@shared/defaults';
import { createAppContext, type AppContext } from './app/context';
import { registerIpc } from './app/ipc';
import { buildMenu } from './app/menu';
import { readJson, writeJsonSync } from './core/jsonstore';

// ---- where user data lives: explicit override (tests), portable marker next to the exe, or the OS default
const exeDir = path.dirname(process.execPath);
const portable = app.isPackaged && fs.existsSync(path.join(exeDir, 'portable'));
if (process.env.AIO_USER_DATA) app.setPath('userData', path.resolve(process.env.AIO_USER_DATA));
else if (portable) app.setPath('userData', path.join(exeDir, 'data'));

app.setName(APP_NAME);
// Windows toast notifications are attributed through this id (it matches build.appId).
app.setAppUserModelId('com.aiodownloader.app');

const singleInstance = process.env.AIO_USER_DATA ? true : app.requestSingleInstanceLock();
let ctx: AppContext | null = null;
let quitting = false;

interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  maximized: boolean;
}

function createWindow(context: AppContext): BrowserWindow {
  const stateFile = path.join(context.dataDir, 'window.json');
  const state = readJson<WindowState>(stateFile, { width: 1360, height: 860, maximized: false });
  const theme = context.settings.get().general.theme;
  nativeTheme.themeSource = theme;
  const dark = nativeTheme.shouldUseDarkColors;
  const iconFile = path.join(context.resourcesDir, 'resources', 'icon.png');

  const win = new BrowserWindow({
    width: Math.max(980, state.width),
    height: Math.max(640, state.height),
    x: state.x,
    y: state.y,
    minWidth: 980,
    minHeight: 640,
    show: false,
    title: APP_NAME,
    // On Windows the window takes the icon of the executable.
    ...(process.platform !== 'win32' && fs.existsSync(iconFile) ? { icon: iconFile } : {}),
    backgroundColor: dark ? '#1f1f1f' : '#fafafa',
    webPreferences: {
      preload: context.preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });
  if (state.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());

  const save = () => {
    if (win.isDestroyed()) return;
    const b = win.getNormalBounds();
    try {
      writeJsonSync(stateFile, { width: b.width, height: b.height, x: b.x, y: b.y, maximized: win.isMaximized() });
    } catch {
      /* not important */
    }
  };
  win.on('close', save);

  // Links inside the app (docs, About) open in the system browser, never in the app window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    const current = win.webContents.getURL();
    if (url !== current && !url.startsWith('file:') && !url.startsWith(process.env.ELECTRON_RENDERER_URL || '\0')) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    }
  });

  const target = context.rendererTarget('');
  if (target.url) void win.loadURL(target.url);
  else if (target.file) void win.loadFile(target.file);
  return win;
}

if (!singleInstance) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const w = ctx?.window;
    if (w && !w.isDestroyed()) {
      if (w.isMinimized()) w.restore();
      w.show();
      w.focus();
    }
  });

  void app.whenReady().then(() => {
    ctx = createAppContext(portable);
    registerIpc(ctx);
    buildMenu(ctx);
    ctx.window = createWindow(ctx);
    ctx.settings.on('changed', (s) => {
      nativeTheme.themeSource = s.general.theme;
      if (ctx) buildMenu(ctx);
    });
    app.on('activate', () => {
      if (ctx && BrowserWindow.getAllWindows().length === 0) ctx.window = createWindow(ctx);
    });
  });

  app.on('window-all-closed', () => app.quit());

  app.on('before-quit', (event) => {
    if (quitting || !ctx) return;
    // Give running downloads a moment to persist their resume state.
    event.preventDefault();
    quitting = true;
    const c = ctx;
    void c
      .dispose()
      .catch(() => {})
      .finally(() => app.exit(0));
  });
}
