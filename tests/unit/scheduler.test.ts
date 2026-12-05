import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScheduleRule } from '@shared/types';
import { RateLimiter } from '../../src/main/core/limiter';
import { evaluateSchedule, postActionCommand, Scheduler, type PostActionCountdown } from '../../src/main/core/scheduler';
import { SettingsStore } from '../../src/main/core/settings';

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

function rule(partial: Partial<ScheduleRule>): ScheduleRule {
  return { id: 'r', enabled: true, days: ALL_DAYS, start: '00:00', end: '24:00', action: 'run', limit: 0, ...partial };
}

/** Local time on a known weekday: 2 Dec 2026 is a Wednesday (day 3). */
function at(day: number, hhmm: string): Date {
  const [h, m] = hhmm.split(':').map(Number);
  const d = new Date(2026, 10, 29 + day, h, m, 0);
  expect(d.getDay()).toBe(day);
  return d;
}

describe('evaluateSchedule', () => {
  it('leaves the queue alone when the scheduler is off or has no usable rule', () => {
    const night = rule({ start: '01:00', end: '06:00' });
    expect(evaluateSchedule([night], false, at(3, '12:00'))).toEqual({ gateOpen: true, limit: null });
    expect(evaluateSchedule([], true, at(3, '12:00'))).toEqual({ gateOpen: true, limit: null });
    // Broken or disabled rules never hold the queue back.
    const broken = [rule({ enabled: false, start: '01:00', end: '02:00' }), rule({ days: [], start: '01:00', end: '02:00' }), rule({ start: '25:00', end: '02:00' }), rule({ start: '1am', end: '02:00' }), rule({ start: '01:60', end: '02:00' })];
    expect(evaluateSchedule(broken, true, at(3, '12:00'))).toEqual({ gateOpen: true, limit: null });
  });

  it('opens the gate only inside a run window', () => {
    const rules = [rule({ start: '01:00', end: '06:00' })];
    expect(evaluateSchedule(rules, true, at(3, '00:59')).gateOpen).toBe(false);
    expect(evaluateSchedule(rules, true, at(3, '01:00')).gateOpen).toBe(true);
    expect(evaluateSchedule(rules, true, at(3, '05:59')).gateOpen).toBe(true);
    // The end time is exclusive.
    expect(evaluateSchedule(rules, true, at(3, '06:00')).gateOpen).toBe(false);
    expect(evaluateSchedule([rule({ start: '08:00', end: '24:00' })], true, at(3, '23:59')).gateOpen).toBe(true);
  });

  it('honours weekdays', () => {
    const weekend = [rule({ days: [0, 6], start: '09:00', end: '17:00' })];
    expect(evaluateSchedule(weekend, true, at(6, '10:00')).gateOpen).toBe(true);
    expect(evaluateSchedule(weekend, true, at(0, '10:00')).gateOpen).toBe(true);
    expect(evaluateSchedule(weekend, true, at(3, '10:00')).gateOpen).toBe(false);
  });

  it('lets a window run past midnight, counted for the day it starts on', () => {
    const friNight = [rule({ days: [5], start: '22:00', end: '06:00' })];
    expect(evaluateSchedule(friNight, true, at(5, '21:59')).gateOpen).toBe(false);
    expect(evaluateSchedule(friNight, true, at(5, '23:30')).gateOpen).toBe(true);
    expect(evaluateSchedule(friNight, true, at(6, '05:59')).gateOpen).toBe(true);
    expect(evaluateSchedule(friNight, true, at(6, '06:00')).gateOpen).toBe(false);
    // Early Friday belongs to Thursday's window, which does not exist.
    expect(evaluateSchedule(friNight, true, at(5, '03:00')).gateOpen).toBe(false);
    // Saturday night into Sunday wraps around the week.
    const satNight = [rule({ days: [6], start: '23:00', end: '02:00' })];
    expect(evaluateSchedule(satNight, true, at(0, '01:00')).gateOpen).toBe(true);
    // Equal times mean the whole day.
    expect(evaluateSchedule([rule({ days: [3], start: '08:00', end: '08:00' })], true, at(3, '20:00')).gateOpen).toBe(true);
  });

  it('combines several run windows', () => {
    const rules = [rule({ id: 'a', start: '01:00', end: '02:00' }), rule({ id: 'b', start: '13:00', end: '14:00' })];
    expect(evaluateSchedule(rules, true, at(3, '01:30')).gateOpen).toBe(true);
    expect(evaluateSchedule(rules, true, at(3, '13:30')).gateOpen).toBe(true);
    expect(evaluateSchedule(rules, true, at(3, '12:00')).gateOpen).toBe(false);
  });

  it('applies the lowest speed limit of the active limit windows without closing the gate', () => {
    const rules = [
      rule({ id: 'a', action: 'limit', limit: 500_000, start: '08:00', end: '18:00' }),
      rule({ id: 'b', action: 'limit', limit: 200_000, start: '12:00', end: '13:00' }),
      rule({ id: 'c', action: 'limit', limit: 0, start: '00:00', end: '24:00' }),
    ];
    expect(evaluateSchedule(rules, true, at(3, '09:00'))).toEqual({ gateOpen: true, limit: 500_000 });
    expect(evaluateSchedule(rules, true, at(3, '12:30'))).toEqual({ gateOpen: true, limit: 200_000 });
    expect(evaluateSchedule(rules, true, at(3, '20:00'))).toEqual({ gateOpen: true, limit: null });
    // Limit and run windows are independent.
    const mixed = [...rules, rule({ id: 'd', start: '10:00', end: '11:00' })];
    expect(evaluateSchedule(mixed, true, at(3, '09:00'))).toEqual({ gateOpen: false, limit: 500_000 });
  });
});

describe('postActionCommand', () => {
  it('knows the power commands of each platform', () => {
    expect(postActionCommand('shutdown', 'win32', '')).toEqual({ file: 'shutdown', args: ['/s', '/t', '0'] });
    expect(postActionCommand('hibernate', 'win32', '')).toEqual({ file: 'shutdown', args: ['/h'] });
    expect(postActionCommand('sleep', 'win32', '')).toEqual({ file: 'rundll32.exe', args: ['powrprof.dll,SetSuspendState', '0,1,0'] });
    expect(postActionCommand('shutdown', 'linux', '')).toEqual({ file: 'systemctl', args: ['poweroff'] });
    expect(postActionCommand('sleep', 'linux', '')).toEqual({ file: 'systemctl', args: ['suspend'] });
    expect(postActionCommand('hibernate', 'linux', '')).toEqual({ file: 'systemctl', args: ['hibernate'] });
    expect(postActionCommand('sleep', 'darwin', '')).toEqual({ file: 'pmset', args: ['sleepnow'] });
    expect(postActionCommand('shutdown', 'freebsd', '')).toBeNull();
  });

  it('runs a user command through the shell and has nothing to spawn for none and quit', () => {
    expect(postActionCommand('command', 'win32', '  notify.cmd "all done"  ')).toEqual({ file: 'notify.cmd "all done"', args: [], shell: true });
    expect(postActionCommand('command', 'win32', '   ')).toBeNull();
    expect(postActionCommand('none', 'win32', 'x')).toBeNull();
    expect(postActionCommand('quit', 'win32', 'x')).toBeNull();
  });
});

describe('Scheduler', () => {
  let dir: string;
  let settings: SettingsStore;
  let limiter: RateLimiter;
  let manager: EventEmitter & { setGate(open: boolean): void; gate: boolean | null };
  let now: Date;
  let quit: ReturnType<typeof vi.fn<() => void>>;
  let logs: string[];
  let scheduler: Scheduler;

  beforeEach(() => {
    vi.useFakeTimers();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aio-sched-'));
    settings = new SettingsStore(dir, path.join(dir, 'dl'));
    limiter = new RateLimiter(0);
    manager = Object.assign(new EventEmitter(), {
      gate: null as boolean | null,
      setGate(open: boolean) {
        manager.gate = open;
      },
    });
    now = at(3, '12:00');
    quit = vi.fn<() => void>();
    logs = [];
    const push = (level: string) => (message: string) => void logs.push(`${level}: ${message}`);
    const logger = { trace: push('trace'), debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error'), log: (level: string, message: string) => void logs.push(`${level}: ${message}`) };
    scheduler = new Scheduler({ settings, manager, limiter, quit, logger, now: () => now });
  });

  afterEach(() => {
    scheduler.stop();
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('applies the gate and the scheduled speed limit, and follows the clock and the settings', () => {
    settings.set({
      network: { speedLimitEnabled: true, speedLimit: 900_000 },
      scheduler: {
        enabled: true,
        rules: [rule({ id: 'run', start: '13:00', end: '14:00' }), rule({ id: 'slow', action: 'limit', limit: 100_000, start: '13:30', end: '14:00' })],
      },
    });
    scheduler.start();
    expect(manager.gate).toBe(false);
    expect(limiter.bytesPerSecond).toBe(900_000);

    now = at(3, '13:10');
    vi.advanceTimersByTime(20_000);
    expect(manager.gate).toBe(true);
    expect(limiter.bytesPerSecond).toBe(900_000);

    now = at(3, '13:40');
    vi.advanceTimersByTime(20_000);
    expect(limiter.bytesPerSecond).toBe(100_000);
    expect(logs).toContain('info: scheduled speed limit: 100000 B/s');

    now = at(3, '14:00');
    vi.advanceTimersByTime(20_000);
    expect(manager.gate).toBe(false);
    expect(limiter.bytesPerSecond).toBe(900_000);
    expect(logs).toContain('info: scheduled speed limit ended');

    // Turning the scheduler off takes effect at once, without waiting for the next tick.
    settings.set({ scheduler: { enabled: false } });
    expect(manager.gate).toBe(true);
    settings.set({ network: { speedLimitEnabled: false } });
    expect(limiter.bytesPerSecond).toBe(0);
  });

  it('counts down before the action after the queue and can be cancelled', () => {
    settings.set({ scheduler: { onComplete: 'quit', countdownSec: 3 } });
    const seen: PostActionCountdown[] = [];
    scheduler.on('countdown', (c: PostActionCountdown) => seen.push(c));
    scheduler.start();

    manager.emit('queue-done', { completed: 2, failed: 0 });
    expect(seen).toEqual([{ action: 'quit', secondsLeft: 3 }]);
    vi.advanceTimersByTime(1000);
    expect(seen[seen.length - 1]).toEqual({ action: 'quit', secondsLeft: 2 });
    scheduler.cancelPostAction();
    expect(seen[seen.length - 1]).toBeNull();
    vi.advanceTimersByTime(10_000);
    expect(quit).not.toHaveBeenCalled();

    // The next finished queue starts a fresh countdown, which runs to the end this time.
    seen.length = 0;
    manager.emit('queue-done', { completed: 1, failed: 0 });
    vi.advanceTimersByTime(3000);
    expect(seen).toEqual([{ action: 'quit', secondsLeft: 3 }, { action: 'quit', secondsLeft: 2 }, { action: 'quit', secondsLeft: 1 }, null]);
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it('cancels the countdown when the action is changed, and acts at once without a countdown', () => {
    settings.set({ scheduler: { onComplete: 'quit', countdownSec: 30 } });
    const seen: PostActionCountdown[] = [];
    scheduler.on('countdown', (c: PostActionCountdown) => seen.push(c));
    scheduler.start();
    manager.emit('queue-done', { completed: 1, failed: 0 });
    settings.set({ scheduler: { onComplete: 'none' } });
    expect(seen[seen.length - 1]).toBeNull();
    vi.advanceTimersByTime(60_000);
    expect(quit).not.toHaveBeenCalled();

    // 'none' does nothing at all.
    seen.length = 0;
    manager.emit('queue-done', { completed: 1, failed: 0 });
    expect(seen).toEqual([]);

    settings.set({ scheduler: { onComplete: 'quit', countdownSec: 0 } });
    manager.emit('queue-done', { completed: 1, failed: 0 });
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it('warns instead of counting down when there is no command to run, and ignores the queue while stopped', () => {
    settings.set({ scheduler: { onComplete: 'command', command: '  ', countdownSec: 5 } });
    const seen: PostActionCountdown[] = [];
    scheduler.on('countdown', (c: PostActionCountdown) => seen.push(c));
    scheduler.start();
    manager.emit('queue-done', { completed: 1, failed: 0 });
    expect(seen).toEqual([]);
    expect(logs).toContain('warn: queue finished, but there is no command to run');

    settings.set({ scheduler: { onComplete: 'quit', countdownSec: 0 } });
    scheduler.stop();
    manager.emit('queue-done', { completed: 1, failed: 0 });
    expect(quit).not.toHaveBeenCalled();
  });
});
