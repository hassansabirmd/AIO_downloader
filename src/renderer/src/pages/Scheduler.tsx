import { Button, Field, Input, MessageBar, MessageBarBody, Select, Switch, ToggleButton } from '@fluentui/react-components';
import { AddRegular, DeleteRegular } from '@fluentui/react-icons';
import type { PostAction, ScheduleRule, Settings } from '@shared/types';
import { uid } from '@shared/util';
import { useApp } from '../store';
import { CommitInput, NumberField, Section, SizeField } from '../components/common';
import { patchSettings } from './Settings';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function RuleRow(props: { rule: ScheduleRule; onChange: (r: ScheduleRule) => void; onRemove: () => void }) {
  const r = props.rule;
  const set = (patch: Partial<ScheduleRule>) => props.onChange({ ...r, ...patch });
  const overnight = r.start > r.end;
  return (
    <div className="subtle-box">
      <div className="row wrap">
        <Switch checked={r.enabled} onChange={(_, d) => set({ enabled: !!d.checked })} aria-label="Rule enabled" />
        <Select value={r.action} onChange={(_, d) => set({ action: d.value as ScheduleRule['action'] })} style={{ minWidth: 250 }}>
          <option value="run">Downloads may run only during</option>
          <option value="limit">Limit the total speed during</option>
        </Select>
        <Input type="time" value={r.start} onChange={(_, d) => set({ start: d.value || '00:00' })} aria-label="From" />
        <span>to</span>
        <Input type="time" value={r.end} onChange={(_, d) => set({ end: d.value || '00:00' })} aria-label="Until" />
        {overnight ? <span className="pill">ends the next day</span> : null}
        <div className="grow" />
        <Button appearance="subtle" icon={<DeleteRegular />} aria-label="Remove rule" onClick={props.onRemove} />
      </div>
      <div className="row wrap" style={{ marginTop: 8 }}>
        {DAYS.map((d, i) => (
          <ToggleButton key={d} size="small" checked={r.days.includes(i)} onClick={() => set({ days: r.days.includes(i) ? r.days.filter((x) => x !== i) : [...r.days, i].sort() })}>
            {d}
          </ToggleButton>
        ))}
        <Button size="small" appearance="subtle" onClick={() => set({ days: [0, 1, 2, 3, 4, 5, 6] })}>
          Every day
        </Button>
        {r.action === 'limit' ? (
          <div style={{ width: 220, marginLeft: 'auto' }}>
            <SizeField label="Speed limit" perSecond zeroLabel="set a value" value={r.limit} onCommit={(v) => set({ limit: v })} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function SchedulerPage() {
  const s = useApp((st) => st.settings)!;
  const gateOpen = useApp((st) => st.stats?.gateOpen ?? true);
  const sch = s.scheduler;
  const set = (patch: Partial<Settings['scheduler']>) => patchSettings({ scheduler: patch });
  const setRules = (rules: ScheduleRule[]) => set({ rules });
  const hasRun = sch.rules.some((r) => r.enabled && r.action === 'run');

  return (
    <div className="page">
      <div className="page-inner">
        <h1>Scheduler</h1>
        <p className="lead">Limit downloading to certain hours, slow it down during the day, and choose what happens when the whole queue has finished.</p>
        <Section
          title="Time windows"
          desc="With at least one “may run only during” rule, queued downloads wait outside those windows and running ones are paused when a window closes."
          actions={<Switch checked={sch.enabled} onChange={(_, d) => set({ enabled: !!d.checked })} aria-label="Enable schedule" />}
        >
          {sch.enabled && hasRun && !gateOpen ? (
            <MessageBar intent="warning">
              <MessageBarBody>Outside the allowed window right now: the queue is waiting.</MessageBarBody>
            </MessageBar>
          ) : null}
          {sch.rules.map((r) => (
            <RuleRow key={r.id} rule={r} onChange={(next) => setRules(sch.rules.map((x) => (x.id === r.id ? next : x)))} onRemove={() => setRules(sch.rules.filter((x) => x.id !== r.id))} />
          ))}
          {sch.rules.length === 0 ? <div className="muted">No rules. Downloads run whenever they are started.</div> : null}
          <div className="row">
            <Button icon={<AddRegular />} onClick={() => setRules([...sch.rules, { id: uid('r_'), enabled: true, days: [0, 1, 2, 3, 4, 5, 6], start: '01:00', end: '07:00', action: 'run', limit: 0 }])}>
              Add time window
            </Button>
            <Button icon={<AddRegular />} onClick={() => setRules([...sch.rules, { id: uid('r_'), enabled: true, days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00', action: 'limit', limit: 1024 * 1024 }])}>
              Add speed limit window
            </Button>
          </div>
        </Section>
        <Section title="When all downloads have finished" desc="Runs once the queue is empty and nothing is running. A countdown lets you cancel.">
          <div className="grid3">
            <Field label="Action">
              <Select value={sch.onComplete} onChange={(_, d) => set({ onComplete: d.value as PostAction })}>
                <option value="none">Do nothing</option>
                <option value="quit">Close the app</option>
                <option value="sleep">Put the computer to sleep</option>
                <option value="hibernate">Hibernate</option>
                <option value="shutdown">Shut down the computer</option>
                <option value="command">Run a command</option>
              </Select>
            </Field>
            <NumberField label="Countdown before the action" suffix="s" min={5} max={3600} value={sch.countdownSec} onCommit={(v) => set({ countdownSec: v })} />
          </div>
          {sch.onComplete === 'command' ? (
            <Field label="Command" hint="Run through the system shell, e.g. a backup script or a notification webhook call.">
              <CommitInput mono value={sch.command} onCommit={(v) => set({ command: v })} />
            </Field>
          ) : null}
          {sch.onComplete !== 'none' ? <div className="muted small">The action stays armed until you change it back to “Do nothing”.</div> : null}
        </Section>
      </div>
    </div>
  );
}
