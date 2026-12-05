import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { PostAction, ScheduleRule } from '@shared/types';
import type { RateLimiter } from './limiter';
import type { ScopedLogger } from './logger';
import type { SettingsStore } from './settings';

export interface ScheduleState {
  /** false = the queue has to wait for the next "run" window. */
  gateOpen: boolean;
  /** Bytes per second while inside a "limit" window, null = no scheduled limit. */
  limit: number | null;
}

export interface PostActionCommand {
  file: string;
  args: string[];
  shell?: boolean;
}

/** Payload of the 'countdown' event; null = the countdown ended (cancelled or the action ran). */
export type PostActionCountdown = { action: PostAction; secondsLeft: number } | null;

export interface SchedulerDeps {
  settings: SettingsStore;
  manager: {
    setGate(open: boolean): void;
    on(event: 'queue-done', cb: (r: { completed: number; failed: number }) => void): unknown;
  };
  limiter: RateLimiter;
  quit: () => void;
  logger: ScopedLogger;
  now?: () => Date;
}

const TICK_MS = 20_000;

/** "HH:MM" as minutes since midnight; "24:00" is accepted as the end of a day. */
function parseClock(text: string): number | null {
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(text || '');
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (min > 59 || h > 24 || (h === 24 && min !== 0)) return null;
  return h * 60 + min;
}

/** A rule can only take effect with two valid times and at least one day. */
function isUsable(rule: ScheduleRule): boolean {
  return !!rule && rule.enabled && Array.isArray(rule.days) && rule.days.length > 0 && parseClock(rule.start) !== null && parseClock(rule.end) !== null;
}

function inWindow(rule: ScheduleRule, now: Date): boolean {
  const start = parseClock(rule.start) as number;
  const end = parseClock(rule.end) as number;
  const minute = now.getHours() * 60 + now.getMinutes();
  const today = now.getDay();
  if (start < end) return rule.days.includes(today) && minute >= start && minute < end;
  // The window runs past midnight (equal times = 24 hours) and belongs to the day it starts on.
  return (rule.days.includes(today) && minute >= start) || (rule.days.includes((today + 6) % 7) && minute < end);
}

/**
 * Evaluates the schedule for a moment in local time. With at least one usable "run" rule the queue
 * may only run inside one of their windows; "limit" rules set a speed limit inside theirs (the
 * lowest wins). Rules that are disabled, have no day or a malformed time are ignored, so a broken
 * rule can never hold the queue back.
 */
export function evaluateSchedule(rules: ScheduleRule[], enabled: boolean, now: Date): ScheduleState {
  if (!enabled) return { gateOpen: true, limit: null };
  let hasRunRule = false;
  let insideRun = false;
  let limit: number | null = null;
  for (const rule of rules || []) {
    if (!isUsable(rule)) continue;
    if (rule.action === 'run') {
      hasRunRule = true;
      if (inWindow(rule, now)) insideRun = true;
    } else if (rule.action === 'limit' && rule.limit > 0 && inWindow(rule, now)) {
      limit = limit === null ? rule.limit : Math.min(limit, rule.limit);
    }
  }
  return { gateOpen: !hasRunRule || insideRun, limit };
}

/**
 * Command line for an action that runs after the queue is done. null = nothing to spawn: 'none',
 * 'quit' (handled by the app itself), an empty user command, or a platform without a known command.
 */
export function postActionCommand(action: PostAction, platform: NodeJS.Platform, command: string): PostActionCommand | null {
  if (action === 'none' || action === 'quit') return null;
  if (action === 'command') {
    const line = (command || '').trim();
    return line ? { file: line, args: [], shell: true } : null;
  }
  if (platform === 'win32') {
    if (action === 'shutdown') return { file: 'shutdown', args: ['/s', '/t', '0'] };
    if (action === 'hibernate') return { file: 'shutdown', args: ['/h'] };
    return { file: 'rundll32.exe', args: ['powrprof.dll,SetSuspendState', '0,1,0'] };
  }
  if (platform === 'linux') {
    return { file: 'systemctl', args: [action === 'shutdown' ? 'poweroff' : action === 'sleep' ? 'suspend' : 'hibernate'] };
  }
  if (platform === 'darwin') {
    if (action === 'shutdown') return { file: 'osascript', args: ['-e', 'tell application "System Events" to shut down'] };
    // macOS decides between sleep and hibernation itself (pmset hibernatemode).
    return { file: 'pmset', args: ['sleepnow'] };
  }
  return null;
}

/**
 * Applies the schedule (queue gate, global speed limit) and runs the action configured for
 * "when the queue is done" after a cancellable countdown.
 *
 * Events: 'countdown' (PostActionCountdown) once per second while a countdown runs, null at its end.
 */
export class Scheduler extends EventEmitter {
  private timer: NodeJS.Timeout | null = null;
  private countdown: { action: PostAction; secondsLeft: number; timer: NodeJS.Timeout } | null = null;
  private running = false;
  private subscribed = false;
  private state: ScheduleState | null = null;

  constructor(private readonly deps: SchedulerDeps) {
    super();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.deps.settings.on('changed', this.onSettingsChanged);
    if (!this.subscribed) {
      // The manager interface has no way to unsubscribe: listen once, ignore events while stopped.
      this.subscribed = true;
      this.deps.manager.on('queue-done', () => this.onQueueDone());
    }
    this.timer = setInterval(() => this.apply(), TICK_MS);
    this.timer.unref?.();
    this.apply();
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.deps.settings.off('changed', this.onSettingsChanged);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.cancelPostAction();
  }

  /** Stops a running countdown; the action does not run. */
  cancelPostAction(): void {
    const c = this.countdown;
    if (!c) return;
    clearInterval(c.timer);
    this.countdown = null;
    this.deps.logger.info(`"${c.action}" after the queue was cancelled`);
    this.emit('countdown', null);
  }

  private readonly onSettingsChanged = (): void => {
    const c = this.countdown;
    if (c && this.deps.settings.get().scheduler.onComplete !== c.action) this.cancelPostAction();
    this.apply();
  };

  private apply(): void {
    try {
      const s = this.deps.settings.get();
      const next = evaluateSchedule(s.scheduler.rules, s.scheduler.enabled, this.deps.now ? this.deps.now() : new Date());
      const rate = next.limit ?? (s.network.speedLimitEnabled ? s.network.speedLimit : 0);
      if (this.state && this.state.limit !== next.limit) {
        this.deps.logger.info(next.limit === null ? 'scheduled speed limit ended' : `scheduled speed limit: ${next.limit} B/s`);
      }
      this.state = next;
      this.deps.manager.setGate(next.gateOpen);
      if (this.deps.limiter.bytesPerSecond !== rate) this.deps.limiter.setRate(rate);
    } catch (err) {
      this.deps.logger.error(`schedule could not be applied: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private onQueueDone(): void {
    if (!this.running) return;
    const { onComplete: action, command, countdownSec } = this.deps.settings.get().scheduler;
    if (action === 'none') return;
    if (action !== 'quit' && !postActionCommand(action, process.platform, command)) {
      this.deps.logger.warn(action === 'command' ? 'queue finished, but there is no command to run' : `queue finished, but "${action}" is not available on ${process.platform}`);
      return;
    }
    if (this.countdown) clearInterval(this.countdown.timer);
    this.countdown = null;
    const seconds = Math.max(0, Math.round(Number(countdownSec) || 0));
    this.deps.logger.info(`queue finished: "${action}" in ${seconds} s`);
    if (seconds === 0) {
      this.fire(action);
      return;
    }
    this.countdown = { action, secondsLeft: seconds, timer: setInterval(() => this.tick(), 1000) };
    this.emit('countdown', { action, secondsLeft: seconds });
  }

  private tick(): void {
    const c = this.countdown;
    if (!c) return;
    c.secondsLeft--;
    if (c.secondsLeft > 0) {
      this.emit('countdown', { action: c.action, secondsLeft: c.secondsLeft });
      return;
    }
    clearInterval(c.timer);
    this.countdown = null;
    this.fire(c.action);
  }

  private fire(action: PostAction): void {
    this.emit('countdown', null);
    if (action === 'quit') {
      this.deps.logger.info('queue finished: quitting');
      this.deps.quit();
      return;
    }
    const cmd = postActionCommand(action, process.platform, this.deps.settings.get().scheduler.command);
    if (!cmd) return;
    this.deps.logger.info(`queue finished: running ${[cmd.file, ...cmd.args].join(' ')}`);
    try {
      // Detached: a shutdown or a user script must not die with the app.
      const child = spawn(cmd.file, cmd.args, { shell: !!cmd.shell, detached: true, stdio: 'ignore', windowsHide: true });
      child.on('error', (err) => this.deps.logger.error(`"${action}" after the queue failed: ${err.message}`));
      child.unref();
    } catch (err) {
      this.deps.logger.error(`"${action}" after the queue failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
