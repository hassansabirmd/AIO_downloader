import { app, Menu, shell, type MenuItemConstructorOptions } from 'electron';
import { REPO_URL } from '@shared/defaults';
import type { MenuAction } from '@shared/ipc';
import type { AppContext } from './context';

export function buildMenu(ctx: AppContext): void {
  const act = (action: MenuAction) => () => {
    const w = ctx.window;
    if (!w || w.isDestroyed()) return;
    if (w.isMinimized()) w.restore();
    w.focus();
    ctx.send('menu:action', action);
  };

  const template: MenuItemConstructorOptions[] = [
    {
      label: '&File',
      submenu: [
        { label: 'Add &Links…', accelerator: 'CmdOrCtrl+N', click: act('add-links') },
        { label: 'Add &Media (m3u8 / video)…', accelerator: 'CmdOrCtrl+M', click: act('add-media') },
        { label: 'Add Multi-&part Set…', accelerator: 'CmdOrCtrl+Shift+N', click: act('add-multipart') },
        { label: 'Add Folder Listin&g…', accelerator: 'CmdOrCtrl+Shift+D', click: act('add-folder') },
        { type: 'separator' },
        { label: '&Import Links from Text File…', accelerator: 'CmdOrCtrl+O', click: act('import-links') },
        { label: 'Import from c&URL Command…', accelerator: 'CmdOrCtrl+Shift+V', click: act('import-curl') },
        { label: '&Export Download List…', click: act('export-list') },
        { type: 'separator' },
        { label: 'Open Download &Folder', click: () => void shell.openPath(ctx.settings.get().general.downloadDir) },
        { type: 'separator' },
        { role: 'quit', label: 'E&xit' },
      ],
    },
    {
      label: '&Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { type: 'separator' },
        { label: 'Select &All Downloads', accelerator: 'CmdOrCtrl+Shift+A', click: act('select-all') },
      ],
    },
    {
      label: '&Downloads',
      submenu: [
        { label: '&Start All', accelerator: 'CmdOrCtrl+Shift+S', click: act('start-all') },
        { label: '&Pause All', accelerator: 'CmdOrCtrl+Shift+P', click: act('pause-all') },
        { type: 'separator' },
        { label: 'Start Selected', accelerator: 'CmdOrCtrl+Enter', click: act('start-selected') },
        { label: 'Pause Selected', accelerator: 'CmdOrCtrl+.', click: act('pause-selected') },
        { label: '&Edit Options of Selected…', accelerator: 'CmdOrCtrl+E', click: act('edit-selected') },
        { label: 'Remove Selected', accelerator: 'Delete', registerAccelerator: false, click: act('remove-selected') },
        { type: 'separator' },
        { label: '&Retry Failed', accelerator: 'CmdOrCtrl+R', click: act('retry-failed') },
        { label: '&Clear Completed', click: act('clear-completed') },
      ],
    },
    {
      label: '&View',
      submenu: [
        { label: '&Downloads', accelerator: 'CmdOrCtrl+1', click: act('page:downloads') },
        { label: 'Toggle Details &Panel', accelerator: 'CmdOrCtrl+D', click: act('toggle-details') },
        { label: 'Debug &Console', accelerator: 'CmdOrCtrl+L', click: act('page:debug') },
        { type: 'separator' },
        {
          label: '&Theme',
          submenu: (['system', 'light', 'dark'] as const).map((theme) => ({
            label: theme[0].toUpperCase() + theme.slice(1),
            type: 'radio' as const,
            checked: ctx.settings.get().general.theme === theme,
            click: () => ctx.settings.set({ general: { theme } }),
          })),
        },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: '&Tools',
      submenu: [
        { label: '&Settings…', accelerator: 'CmdOrCtrl+,', click: act('page:settings') },
        { type: 'separator' },
        { label: '&Browser Profiles…', click: act('page:profiles') },
        { label: 'Site &Presets…', click: act('page:presets') },
        { label: 'Pl&ugins…', click: act('page:plugins') },
        { label: 'Script &Tester…', click: act('page:scripts') },
        { label: 'S&cheduler…', click: act('page:scheduler') },
        { label: 'Binary &Manager…', click: act('page:binaries') },
        { type: 'separator' },
        { label: '&Debug Console', click: act('page:debug') },
        { label: 'Open &Logs Folder', click: () => void shell.openPath(ctx.logger.dir) },
        { label: 'Open D&ata Folder', click: () => void shell.openPath(ctx.dataDir) },
        { label: 'Toggle Developer Tools', accelerator: 'F12', click: () => ctx.window?.webContents.toggleDevTools() },
      ],
    },
    {
      label: '&Help',
      submenu: [
        { label: '&Help', accelerator: 'F1', click: act('page:help') },
        { label: '&Scripting Guide', click: act('page:help-scripting') },
        { label: '&Keyboard Shortcuts', click: act('page:shortcuts') },
        { type: 'separator' },
        { label: 'Check for &Updates…', click: act('check-updates') },
        { label: 'Project on &GitHub', click: () => void shell.openExternal(REPO_URL) },
        { label: '&Report an Issue', click: () => void shell.openExternal(`${REPO_URL}/issues/new`) },
        { type: 'separator' },
        { label: `&About ${app.getName()}`, click: act('about') },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
