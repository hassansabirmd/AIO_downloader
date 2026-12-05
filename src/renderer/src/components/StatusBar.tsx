import { Button, Menu, MenuItemRadio, MenuList, MenuPopover, MenuTrigger, MenuDivider, MenuItem, Tooltip } from '@fluentui/react-components';
import { TopSpeedRegular } from '@fluentui/react-icons';
import { formatBytes, formatDuration, formatPercent, formatSpeed } from '@shared/util';
import { api } from '../api';
import { useApp } from '../store';
import { attempt } from '../ui';

const LIMITS = [0, 256 * 1024, 512 * 1024, 1024 * 1024, 2 * 1024 * 1024, 5 * 1024 * 1024, 10 * 1024 * 1024, 25 * 1024 * 1024];

function SpeedLimitMenu() {
  const net = useApp((s) => s.settings?.network);
  const effective = useApp((s) => s.stats?.speedLimit ?? 0);
  if (!net) return null;
  const current = net.speedLimitEnabled ? net.speedLimit : 0;
  const scheduleActive = effective > 0 && effective !== current;
  const label = effective > 0 ? `Limit ${formatSpeed(effective)}${scheduleActive ? ' (schedule)' : ''}` : 'No speed limit';
  return (
    <Menu
      checkedValues={{ limit: [String(current)] }}
      onCheckedValueChange={(_, d) => {
        const v = Number(d.checkedItems[0] ?? 0);
        void attempt(api.setSettings({ network: v > 0 ? { speedLimit: v, speedLimitEnabled: true } : { speedLimitEnabled: false } }));
      }}
    >
      <MenuTrigger disableButtonEnhancement>
        <Tooltip content="Global speed limit for all downloads" relationship="description">
          <Button size="small" appearance="subtle" icon={<TopSpeedRegular />}>
            {label}
          </Button>
        </Tooltip>
      </MenuTrigger>
      <MenuPopover>
        <MenuList>
          {LIMITS.map((v) => (
            <MenuItemRadio key={v} name="limit" value={String(v)}>
              {v === 0 ? 'Unlimited' : formatSpeed(v)}
            </MenuItemRadio>
          ))}
          {current > 0 && !LIMITS.includes(current) ? (
            <MenuItemRadio name="limit" value={String(current)}>
              {formatSpeed(current)} (custom)
            </MenuItemRadio>
          ) : null}
          <MenuDivider />
          <MenuItem onClick={() => useApp.getState().setPage('settings', 'network')}>Custom value…</MenuItem>
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}

/** Bottom strip with the overall progress of the current batch. */
export function StatusBar() {
  const stats = useApp((s) => s.stats);
  if (!stats) return <div className="statusbar" />;
  const busy = stats.running + stats.queued > 0;
  const pct = stats.fraction > 0 ? formatPercent(stats.fraction) : '';
  return (
    <div className="statusbar" role="status">
      <div className="overall">
        <span className="stat">
          <b>Overall</b>
        </span>
        <div className={`bar${busy ? '' : ' idle'}`} title="Progress of the downloads started together (the current batch)">
          <div className="track">
            <i style={{ width: `${Math.min(100, stats.fraction * 100)}%` }} />
          </div>
          <span>{pct}</span>
        </div>
        {busy || stats.downloaded > 0 ? (
          <span className="stat">
            {formatBytes(stats.downloaded)}
            {stats.total > 0 ? ` / ${formatBytes(stats.total)}` : ''}
          </span>
        ) : (
          <span className="stat muted">Idle</span>
        )}
        {busy ? (
          <>
            <span className="stat">
              <b>{formatSpeed(stats.speed)}</b>
            </span>
            <span className="stat">ETA {formatDuration(stats.eta)}</span>
          </>
        ) : null}
        {!stats.gateOpen ? <span className="pill warn">Waiting for schedule window</span> : null}
      </div>
      <span className="stat">
        <b>{stats.running}</b> running
      </span>
      <span className="stat">
        <b>{stats.queued}</b> queued
      </span>
      <span className="stat">
        <b>{stats.held + stats.paused}</b> waiting
      </span>
      <span className="stat">
        <b>{stats.completed}</b> done
      </span>
      {stats.failed > 0 ? (
        <span className="stat" style={{ color: 'var(--colorPaletteRedForeground1)' }}>
          <b style={{ color: 'inherit' }}>{stats.failed}</b> failed
        </span>
      ) : null}
      <SpeedLimitMenu />
    </div>
  );
}
