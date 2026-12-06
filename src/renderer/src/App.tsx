import { useEffect, type ReactElement } from 'react';
import { FluentProvider, Spinner, webDarkTheme, webLightTheme } from '@fluentui/react-components';
import {
  ArrowDownloadRegular,
  BookQuestionMarkRegular,
  BugRegular,
  CalendarClockRegular,
  CheckmarkCircleRegular,
  CodeRegular,
  ErrorCircleRegular,
  GlobePersonRegular,
  HourglassHalfRegular,
  PlayCircleRegular,
  PlugConnectedRegular,
  SettingsRegular,
  TagMultipleRegular,
  WrenchRegular,
} from '@fluentui/react-icons';
import type { MenuAction } from '@shared/ipc';
import { api, onEvent } from './api';
import { countByFilter, useApp, type FilterId, type PageId } from './store';
import { attempt, notify, ToastHost, useDarkMode } from './ui';
import { StatusBar } from './components/StatusBar';
import { Dialogs } from './components/Dialogs';
import { openEditDialog } from './components/EditDialog';
import { DownloadsPage, visibleRowIds } from './pages/Downloads';
import { SettingsPage } from './pages/Settings';
import { ProfilesPage } from './pages/Profiles';
import { PresetsPage } from './pages/Presets';
import { PluginsPage } from './pages/Plugins';
import { ScriptsPage } from './pages/Scripts';
import { SchedulerPage } from './pages/Scheduler';
import { BinariesPage } from './pages/Binaries';
import { DebugPage } from './pages/Debug';
import { HelpPage } from './pages/Help';

const FILTERS: { id: FilterId; label: string; icon: ReactElement }[] = [
  { id: 'all', label: 'All downloads', icon: <ArrowDownloadRegular /> },
  { id: 'active', label: 'Active', icon: <PlayCircleRegular /> },
  { id: 'waiting', label: 'Waiting', icon: <HourglassHalfRegular /> },
  { id: 'completed', label: 'Completed', icon: <CheckmarkCircleRegular /> },
  { id: 'failed', label: 'Failed', icon: <ErrorCircleRegular /> },
];

const PAGES: { id: PageId; label: string; icon: ReactElement; group: 'tools' | 'app' }[] = [
  { id: 'profiles', label: 'Browser profiles', icon: <GlobePersonRegular />, group: 'tools' },
  { id: 'presets', label: 'Site presets', icon: <TagMultipleRegular />, group: 'tools' },
  { id: 'plugins', label: 'Plugins', icon: <PlugConnectedRegular />, group: 'tools' },
  { id: 'scripts', label: 'Script tester', icon: <CodeRegular />, group: 'tools' },
  { id: 'scheduler', label: 'Scheduler', icon: <CalendarClockRegular />, group: 'tools' },
  { id: 'binaries', label: 'Binary manager', icon: <WrenchRegular />, group: 'tools' },
  { id: 'settings', label: 'Settings', icon: <SettingsRegular />, group: 'app' },
  { id: 'debug', label: 'Debug console', icon: <BugRegular />, group: 'app' },
  { id: 'help', label: 'Help', icon: <BookQuestionMarkRegular />, group: 'app' },
];

function handleMenuAction(action: MenuAction): void {
  const s = useApp.getState();
  if (action.startsWith('page:')) {
    const target = action.slice(5);
    if (target === 'help-scripting') s.setPage('help', 'scripting');
    else if (target === 'shortcuts') s.setPage('help', 'shortcuts');
    else s.setPage(target as PageId);
    return;
  }
  switch (action) {
    case 'add-links':
      s.setPage('downloads');
      s.openDialog({ type: 'add-links' });
      break;
    case 'add-media':
      s.setPage('downloads');
      s.openDialog({ type: 'add-media' });
      break;
    case 'add-multipart':
      s.setPage('downloads');
      s.openDialog({ type: 'add-multipart' });
      break;
    case 'add-folder':
      s.setPage('downloads');
      s.openDialog({ type: 'add-folder' });
      break;
    case 'import-links':
      void attempt(api.pickLinksFile(), 'Could not read the file').then((r) => {
        if (!r) return;
        s.setPage('downloads');
        s.openDialog({ type: 'add-links', text: r.text });
      });
      break;
    case 'import-curl':
      s.setPage('downloads');
      s.openDialog({ type: 'curl' });
      break;
    case 'export-list':
      void attempt(api.exportTaskList(), 'Export failed').then((p) => p && notify('success', 'Download list exported', p));
      break;
    case 'start-all':
      void attempt(api.startAll());
      break;
    case 'pause-all':
      void attempt(api.pauseAll());
      break;
    case 'start-selected':
      if (s.selection.length) void attempt(api.startTasks(s.selection));
      break;
    case 'pause-selected':
      if (s.selection.length) void attempt(api.pauseTasks(s.selection));
      break;
    case 'remove-selected':
      if (s.selection.length) s.openDialog({ type: 'remove', ids: s.selection });
      break;
    case 'edit-selected':
      s.setPage('downloads');
      openEditDialog(s.selection);
      break;
    case 'retry-failed': {
      const ids = Object.values(s.tasks)
        .filter((t) => t.status === 'failed' || t.status === 'canceled')
        .map((t) => t.id);
      if (ids.length) void attempt(api.retryTasks(ids));
      else notify('info', 'Nothing to retry');
      break;
    }
    case 'clear-completed':
      void attempt(api.clearCompleted());
      break;
    case 'select-all':
      s.setPage('downloads');
      s.setSelection(visibleRowIds());
      break;
    case 'toggle-details':
      if (s.settings) void attempt(api.setSettings({ ui: { detailsOpen: !s.settings.ui.detailsOpen } }));
      break;
    case 'about':
      s.openDialog({ type: 'about' });
      break;
    case 'check-updates':
      s.openDialog({ type: 'update' });
      void attempt(api.checkForUpdates(), 'Update check failed');
      break;
    default:
      break;
  }
}

function useBootstrap(): void {
  useEffect(() => {
    const set = useApp.getState().set;
    const offs = [
      onEvent('tasks:updated', (tasks) => useApp.getState().upsertTasks(tasks)),
      onEvent('tasks:removed', (ids) => useApp.getState().removeTasks(ids)),
      onEvent('stats', (stats) => set({ stats })),
      onEvent('settings:changed', (settings) => set({ settings })),
      onEvent('binaries:changed', (binaries) => set({ binaries })),
      onEvent('profiles:changed', (profiles) => set({ profiles })),
      onEvent('presets:changed', (presets) => set({ presets })),
      onEvent('update:status', (update) => set({ update })),
      onEvent('post-action:countdown', (countdown) => set({ countdown })),
      onEvent('toast', (t) => notify(t.intent, t.title, t.body)),
      onEvent('menu:action', handleMenuAction),
    ];
    void (async () => {
      try {
        const [settings, tasks, stats, profiles, presets] = await Promise.all([api.getSettings(), api.listTasks(), api.getStats(), api.listProfiles(), api.listPresets()]);
        useApp.getState().setTasks(tasks);
        set({ settings, stats, profiles, presets, ready: true });
        // Resolving tool versions spawns processes, so it must not delay the first paint.
        set({ binaries: await api.binaryStatus() });
      } catch (err) {
        set({ ready: true });
        notify('error', 'Could not load application state', String(err));
      }
    })();
    return () => offs.forEach((off) => off());
  }, []);

  // Delete removes the selection unless the user is typing somewhere.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
      const s = useApp.getState();
      if (typing || s.dialog || s.page !== 'downloads') return;
      if (e.key === 'Delete' && s.selection.length) {
        e.preventDefault();
        s.openDialog({ type: 'remove', ids: s.selection });
      } else if (e.key === 'a' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        s.setSelection(visibleRowIds());
      } else if (e.key === 'Escape') {
        s.setSelection([]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

function Nav() {
  const page = useApp((s) => s.page);
  const filter = useApp((s) => s.filter);
  const tasks = useApp((s) => s.tasks);
  const binaries = useApp((s) => s.binaries);
  const update = useApp((s) => s.update);
  const setPage = useApp((s) => s.setPage);
  const set = useApp((s) => s.set);
  const counts = countByFilter(tasks);
  const missingTools = binaries.filter((b) => b.required && !b.found).length;

  return (
    <nav className="nav" aria-label="Sections">
      <div className="nav-title">Downloads</div>
      {FILTERS.map((f) => (
        <button
          key={f.id}
          className={`nav-item${page === 'downloads' && filter === f.id ? ' active' : ''}`}
          onClick={() => {
            set({ filter: f.id });
            setPage('downloads');
          }}
        >
          {f.icon}
          <span className="ellipsis">{f.label}</span>
          <span className="count">{counts[f.id] || ''}</span>
        </button>
      ))}
      <div className="nav-title">Tools</div>
      {PAGES.filter((p) => p.group === 'tools').map((p) => (
        <button key={p.id} className={`nav-item${page === p.id ? ' active' : ''}`} onClick={() => setPage(p.id)}>
          {p.icon}
          <span className="ellipsis">{p.label}</span>
          {p.id === 'binaries' && missingTools > 0 ? (
            <span className="pill warn count" title={`${missingTools} needed ${missingTools === 1 ? 'tool is' : 'tools are'} not installed`}>
              {missingTools}
            </span>
          ) : null}
        </button>
      ))}
      <div className="nav-spacer" />
      {PAGES.filter((p) => p.group === 'app').map((p) => (
        <button key={p.id} className={`nav-item${page === p.id ? ' active' : ''}`} onClick={() => setPage(p.id)}>
          {p.icon}
          <span className="ellipsis">{p.label}</span>
        </button>
      ))}
      {update?.state === 'available' || update?.state === 'downloaded' ? (
        <button className="nav-item" onClick={() => useApp.getState().openDialog({ type: 'update' })}>
          <ArrowDownloadRegular />
          <span className="ellipsis">Update {update.latestVersion}</span>
          <span className="pill run count">new</span>
        </button>
      ) : null}
    </nav>
  );
}

function Page() {
  const page = useApp((s) => s.page);
  switch (page) {
    case 'settings':
      return <SettingsPage />;
    case 'profiles':
      return <ProfilesPage />;
    case 'presets':
      return <PresetsPage />;
    case 'plugins':
      return <PluginsPage />;
    case 'scripts':
      return <ScriptsPage />;
    case 'scheduler':
      return <SchedulerPage />;
    case 'binaries':
      return <BinariesPage />;
    case 'debug':
      return <DebugPage />;
    case 'help':
      return <HelpPage />;
    default:
      return <DownloadsPage />;
  }
}

export function App() {
  useBootstrap();
  const dark = useDarkMode();
  const ready = useApp((s) => s.ready);
  const hasSettings = useApp((s) => !!s.settings);

  return (
    <FluentProvider theme={dark ? webDarkTheme : webLightTheme} style={{ height: '100%' }}>
      <div className="app">
        {ready && hasSettings ? (
          <>
            <div className="app-body">
              <Nav />
              <main className="main">
                <Page />
              </main>
            </div>
            <StatusBar />
            <Dialogs />
          </>
        ) : (
          <div className="empty">
            <Spinner label={ready ? 'Settings could not be loaded. See the log folder for details.' : 'Starting…'} />
          </div>
        )}
        <ToastHost />
      </div>
    </FluentProvider>
  );
}
