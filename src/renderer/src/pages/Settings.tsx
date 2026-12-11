import { useEffect, useRef, useState } from 'react';
import { Button, Field, MessageBar, MessageBarBody, Select, Switch, Tab, TabList } from '@fluentui/react-components';
import { ArrowResetRegular, BugRegular, FolderOpenRegular, WindowDevToolsRegular } from '@fluentui/react-icons';
import { DEFAULT_USER_AGENT } from '@shared/defaults';
import type { DeepPartial, HashAlgo, LogLevel, MediaOptions, Settings } from '@shared/types';
import { api, isWindows } from '../api';
import { useApp } from '../store';
import { attempt, notify } from '../ui';
import { MediaAdvancedEditor, MediaFormatEditor, SubtitleEditor } from '../components/AddMediaDialog';
import { CommitInput, NumberField, PathField, Section, SizeField } from '../components/common';

type TabId = 'general' | 'network' | 'media' | 'engines' | 'notifications' | 'debug';

export function patchSettings(patch: DeepPartial<Settings>): void {
  void attempt(api.setSettings(patch), 'Could not save the setting');
}

/** Local copy of a settings object that is written back shortly after the last edit. */
function useDebouncedCommit<T>(value: T, commit: (v: T) => void, delay = 500): [T, (v: T) => void] {
  const [draft, setDraft] = useState(value);
  const timer = useRef(0);
  const dirty = useRef(false);
  useEffect(() => {
    if (!dirty.current) setDraft(value);
  }, [value]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const change = (v: T) => {
    setDraft(v);
    dirty.current = true;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      dirty.current = false;
      commit(v);
    }, delay);
  };
  return [draft, change];
}

function General({ s }: { s: Settings }) {
  const g = s.general;
  return (
    <>
      <Section title="Folders">
        <PathField label="Download folder" value={g.downloadDir} onChange={(v) => patchSettings({ general: { downloadDir: v } })} />
        <PathField
          label="Folder for unfinished downloads"
          hint='Empty = a hidden ".aio-incomplete" folder inside the download folder. Files move to the download folder when complete.'
          value={g.tempDir}
          placeholder="(inside the download folder)"
          onChange={(v) => patchSettings({ general: { tempDir: v } })}
        />
      </Section>
      <Section title="Behaviour">
        <div className="grid2">
          <Field label="When adding downloads, the default button is" hint="Both buttons are always available in the add dialogs.">
            <Select value={g.startMode} onChange={(_, d) => patchSettings({ general: { startMode: d.value as Settings['general']['startMode'] } })}>
              <option value="now">Start now</option>
              <option value="later">Download later (add to the list, check sizes only)</option>
            </Select>
          </Field>
          <Field label="If a file with the same name exists">
            <Select value={g.conflict} onChange={(_, d) => patchSettings({ general: { conflict: d.value as Settings['general']['conflict'] } })}>
              <option value="rename">Keep both (add a number)</option>
              <option value="overwrite">Overwrite</option>
              <option value="skip">Keep the existing file</option>
            </Select>
          </Field>
          <Field label="Theme">
            <Select value={g.theme} onChange={(_, d) => patchSettings({ general: { theme: d.value as Settings['general']['theme'] } })}>
              <option value="system">{isWindows ? 'Follow Windows' : 'Follow the system'}</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </Select>
          </Field>
        </div>
        <Switch label="Continue unfinished downloads when the app starts" checked={g.resumeOnStartup} onChange={(_, d) => patchSettings({ general: { resumeOnStartup: !!d.checked } })} />
        <Switch label="Ask before removing downloads from the list" checked={g.confirmRemove} onChange={(_, d) => patchSettings({ general: { confirmRemove: !!d.checked } })} />
      </Section>
    </>
  );
}

function Network({ s }: { s: Settings }) {
  const n = s.network;
  const set = (patch: DeepPartial<Settings['network']>) => patchSettings({ network: patch });
  return (
    <>
      <Section title="Queue and connections">
        <div className="grid3">
          <NumberField label="Concurrent downloads" hint="Downloads running at the same time." min={1} max={32} value={n.maxConcurrent} onCommit={(v) => set({ maxConcurrent: v })} />
          <NumberField label="Connections per download" hint="Splits a file into this many ranged requests." min={1} max={64} value={n.splits} onCommit={(v) => set({ splits: v })} />
          <SizeField label="Minimum split size" hint="A file is not split into pieces smaller than this." zeroLabel="1M" value={n.minSplitSize} onCommit={(v) => set({ minSplitSize: v || 1024 * 1024 })} />
        </div>
        <div className="grid3">
          <SizeField label="Global speed limit" perSecond value={n.speedLimit} onCommit={(v) => set({ speedLimit: v, speedLimitEnabled: v > 0 })} />
          <div style={{ display: 'flex', alignItems: 'flex-end' }}>
            <Switch label="Limit enabled" disabled={n.speedLimit <= 0} checked={n.speedLimitEnabled && n.speedLimit > 0} onChange={(_, d) => set({ speedLimitEnabled: !!d.checked })} />
          </div>
          <Field label="Default engine for http(s) links" hint="The built-in engine supports every request option and the browser session.">
            <Select value={n.defaultEngine} onChange={(_, d) => set({ defaultEngine: d.value as Settings['network']['defaultEngine'] })}>
              <option value="http">Built-in HTTP engine</option>
              <option value="aria2">aria2c</option>
            </Select>
          </Field>
        </div>
      </Section>
      <Section title="Retries and timeouts">
        <div className="grid3">
          <NumberField label="Retries per connection" min={0} max={100} value={n.retries} onCommit={(v) => set({ retries: v })} />
          <NumberField label="First retry delay" hint="Doubles on every further attempt." suffix="ms" min={100} max={60000} value={n.retryDelayMs} onCommit={(v) => set({ retryDelayMs: v })} />
          <NumberField label="Maximum redirects" min={0} max={50} value={n.maxRedirects} onCommit={(v) => set({ maxRedirects: v })} />
          <NumberField label="Connect timeout" suffix="s" min={1} max={600} value={n.connectTimeoutSec} onCommit={(v) => set({ connectTimeoutSec: v })} />
          <NumberField label="Stalled connection timeout" hint="Abort and retry when no data arrives for this long." suffix="s" min={1} max={3600} value={n.readTimeoutSec} onCommit={(v) => set({ readTimeoutSec: v })} />
        </div>
      </Section>
      <Section title="Folder listings">
        <div className="grid3">
          <NumberField label="Most folders one scan reads" hint="0 = no limit. The scan stops opening further sub-folders after this many." min={0} max={100000000} value={s.listing.maxFolders} onCommit={(v) => patchSettings({ listing: { maxFolders: v } })} />
          <NumberField label="Most files one scan lists" hint="0 = no limit. Files beyond this number are left out." min={0} max={100000000} value={s.listing.maxFiles} onCommit={(v) => patchSettings({ listing: { maxFiles: v } })} />
        </div>
      </Section>
      <Section title="Identity and proxy">
        <Field label="Proxy" hint="http://host:port, https://… or socks5://user:pass@host:port. Empty = direct connection. Can be overridden per download.">
          <CommitInput mono value={n.proxy} placeholder="none" onCommit={(v) => set({ proxy: v.trim() })} />
        </Field>
        <Field label="Default User-Agent">
          <div className="row">
            <div className="grow">
              <CommitInput mono value={n.userAgent} onCommit={(v) => set({ userAgent: v.trim() || DEFAULT_USER_AGENT })} />
            </div>
            <Button icon={<ArrowResetRegular />} onClick={() => set({ userAgent: DEFAULT_USER_AGENT })}>
              Reset
            </Button>
          </div>
        </Field>
        <Switch label="Ignore TLS certificate errors for all downloads (insecure)" checked={n.insecureTls} onChange={(_, d) => set({ insecureTls: !!d.checked })} />
        {n.insecureTls && (
          <MessageBar intent="warning">
            <MessageBarBody>Certificates are not verified. Anyone on the network path can read or change your downloads. Prefer the per-download switch.</MessageBarBody>
          </MessageBar>
        )}
      </Section>
      <Section title="Disk">
        <div className="grid2">
          <Field label="File allocation" hint="Sparse files reserve the final size without writing zeros, so segments can be written anywhere immediately.">
            <Select value={n.fileAllocation} onChange={(_, d) => set({ fileAllocation: d.value as Settings['network']['fileAllocation'] })}>
              <option value="sparse">Sparse file (recommended)</option>
              <option value="none">Grow while downloading</option>
            </Select>
          </Field>
        </div>
      </Section>
    </>
  );
}

function Media({ s }: { s: Settings }) {
  const [m, setM] = useDebouncedCommit<MediaOptions>(s.media.defaults, (v) => patchSettings({ media: { defaults: v } }));
  return (
    <>
      <Section title="Default format and codecs" desc="Starting values of the Add media dialog. Every download can override them.">
        <MediaFormatEditor value={m} onChange={setM} />
      </Section>
      <Section title="Default subtitles">
        <SubtitleEditor value={m} onChange={setM} />
      </Section>
      <Section title="Advanced defaults">
        <MediaAdvancedEditor value={m} onChange={setM} />
        <Field label="Extra yt-dlp arguments for every media download" hint="Applied before the per-download arguments.">
          <CommitInput mono value={s.media.extraArgs} onCommit={(v) => patchSettings({ media: { extraArgs: v } })} />
        </Field>
      </Section>
    </>
  );
}

function Engines({ s }: { s: Settings }) {
  return (
    <>
      <Section title="aria2c" desc="Used for FTP, SFTP, magnet, torrent and metalink links, and for http(s) links when chosen as the engine.">
        <Field label="Extra aria2c arguments" hint="e.g. --max-connection-per-server=8 --bt-max-peers=80">
          <CommitInput mono value={s.aria2.extraArgs} onCommit={(v) => patchSettings({ aria2: { extraArgs: v } })} />
        </Field>
        <div className="grid3">
          <NumberField label="Seed time after a torrent finishes" suffix="min" min={0} max={100000} value={s.aria2.seedTime} onCommit={(v) => patchSettings({ aria2: { seedTime: v } })} />
        </div>
      </Section>
      <Section title="Verification">
        <div className="grid2">
          <Field label="Always compute a hash of finished files" hint="Shown in the Files tab and written to the spreadsheet log. Costs one extra read of every file.">
            <Select value={s.verify.alwaysHash} onChange={(_, d) => patchSettings({ verify: { alwaysHash: d.value as '' | HashAlgo } })}>
              <option value="">No</option>
              <option value="md5">MD5</option>
              <option value="sha1">SHA-1</option>
              <option value="sha256">SHA-256</option>
              <option value="sha512">SHA-512</option>
            </Select>
          </Field>
        </div>
      </Section>
    </>
  );
}

function Notifications({ s }: { s: Settings }) {
  const n = s.notifications;
  return (
    <Section title="Notifications" desc={isWindows ? 'Toast notifications appear in the Windows notification centre.' : "Notifications appear through the desktop's notification service."}>
      <Switch label="When a download completes" checked={n.onComplete} onChange={(_, d) => patchSettings({ notifications: { onComplete: !!d.checked } })} />
      <Switch label="When a download fails" checked={n.onFailed} onChange={(_, d) => patchSettings({ notifications: { onFailed: !!d.checked } })} />
      <Switch label="When the whole queue has finished" checked={n.onQueueDone} onChange={(_, d) => patchSettings({ notifications: { onQueueDone: !!d.checked } })} />
    </Section>
  );
}

function Debugging({ s }: { s: Settings }) {
  const d = s.debug;
  return (
    <>
      <Section title="Logging">
        <div className="grid3">
          <Field label="Log level" hint="debug and trace include per-connection events.">
            <Select value={d.logLevel} onChange={(_, v) => patchSettings({ debug: { logLevel: v.value as LogLevel } })}>
              {(['trace', 'debug', 'info', 'warn', 'error'] as const).map((l) => (
                <option key={l}>{l}</option>
              ))}
            </Select>
          </Field>
          <NumberField label="Keep log files for" suffix="days" min={1} max={365} value={d.keepLogsDays} onCommit={(v) => patchSettings({ debug: { keepLogsDays: v } })} />
        </div>
        <Switch label="Record HTTP exchanges (requests, redirects, response headers, timings) per download" checked={d.httpTrace} onChange={(_, v) => patchSettings({ debug: { httpTrace: !!v.checked } })} />
        <Switch label="Hide secrets (Authorization, Cookie, API keys) in traces and logs" checked={d.redactSecrets} onChange={(_, v) => patchSettings({ debug: { redactSecrets: !!v.checked } })} />
      </Section>
      <Section title="Tools">
        <div className="row wrap">
          <Button icon={<FolderOpenRegular />} onClick={() => void attempt(api.openLogsFolder())}>
            Open logs folder
          </Button>
          <Button icon={<BugRegular />} onClick={() => void attempt(api.exportDebugBundle(), 'Export failed').then((p) => p && notify('success', 'Debug bundle saved', p))}>
            Export debug bundle…
          </Button>
          <Button icon={<WindowDevToolsRegular />} onClick={() => void attempt(api.toggleDevTools())}>
            Developer tools
          </Button>
        </div>
        <div className="muted small">The debug bundle is a zip with the logs, the download list and the settings. Cookies, authorization headers, proxy passwords and script parameters are removed.</div>
      </Section>
      <Section title="Reset">
        <div className="row">
          <Button
            icon={<ArrowResetRegular />}
            onClick={() => {
              if (window.confirm('Reset all settings to their defaults? Downloads, profiles and presets are kept.')) void attempt(api.resetSettings()).then((r) => r && notify('success', 'Settings reset'));
            }}
          >
            Reset all settings
          </Button>
        </div>
      </Section>
    </>
  );
}

export function SettingsPage() {
  const s = useApp((st) => st.settings)!;
  const arg = useApp((st) => st.pageArg);
  const [tab, setTab] = useState<TabId>((['general', 'network', 'media', 'engines', 'notifications', 'debug'] as const).includes(arg as TabId) ? (arg as TabId) : 'general');
  useEffect(() => {
    if (arg && (['general', 'network', 'media', 'engines', 'notifications', 'debug'] as string[]).includes(arg)) setTab(arg as TabId);
  }, [arg]);
  return (
    <div className="page">
      <div className="page-inner">
        <h1>Settings</h1>
        <p className="lead">Changes are saved immediately. Per-download options in the add dialogs override these defaults.</p>
        <TabList selectedValue={tab} onTabSelect={(_, d) => setTab(d.value as TabId)} style={{ marginBottom: 14 }}>
          <Tab value="general">General</Tab>
          <Tab value="network">Network</Tab>
          <Tab value="media">Media</Tab>
          <Tab value="engines">Engines and verification</Tab>
          <Tab value="notifications">Notifications</Tab>
          <Tab value="debug">Debugging</Tab>
        </TabList>
        {tab === 'general' && <General s={s} />}
        {tab === 'network' && <Network s={s} />}
        {tab === 'media' && <Media s={s} />}
        {tab === 'engines' && <Engines s={s} />}
        {tab === 'notifications' && <Notifications s={s} />}
        {tab === 'debug' && <Debugging s={s} />}
      </div>
    </div>
  );
}
