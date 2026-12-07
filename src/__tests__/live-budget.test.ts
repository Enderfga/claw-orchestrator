/**
 * The spend cap on a turn in flight: the watch that polls it, interrupts it
 * past the cap and kills its process tree when it does not stop, and the kill
 * by pid it ends with.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ChildProcess } from 'node:child_process';

import {
  BudgetExceededError,
  LIVE_BUDGET_KILL_GRACE_MS,
  LIVE_BUDGET_POLL_MS,
  LiveBudgetWatch,
  hasBudgetCap,
  type LiveBudgetHooks,
} from '../budget.js';
import { killEngineTreeOf, spawnEngine } from '../engine-spawn.js';

const over = () => new BudgetExceededError({ session: 's', engine: 'agy' }, 1.2, 1, { stoppedTurnOf: 's' });

function hooks(overrides: Partial<LiveBudgetHooks> = {}) {
  return {
    check: vi.fn<() => BudgetExceededError | undefined>(() => undefined),
    interrupt: vi.fn(() => undefined as unknown),
    kill: vi.fn(),
    stopped: vi.fn(),
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('LiveBudgetWatch', () => {
  it('polls every 15 s, interrupts once past the cap, and kills 10 s later when the turn has not ended', () => {
    vi.useFakeTimers();
    const check = vi.fn<() => BudgetExceededError | undefined>(() => undefined);
    const h = hooks({ check });
    const watch = new LiveBudgetWatch(h);
    vi.advanceTimersByTime(LIVE_BUDGET_POLL_MS - 1);
    expect(h.check).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.check).toHaveBeenCalledTimes(1);
    expect(watch.tripped).toBeUndefined();

    const err = over();
    check.mockReturnValue(err);
    vi.advanceTimersByTime(LIVE_BUDGET_POLL_MS);
    expect(watch.tripped).toBe(err);
    expect(h.interrupt).toHaveBeenCalledTimes(1);
    expect(h.kill).not.toHaveBeenCalled();

    // No more polls once tripped.
    vi.advanceTimersByTime(LIVE_BUDGET_KILL_GRACE_MS - 1);
    expect(h.check).toHaveBeenCalledTimes(2);
    expect(h.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.kill).toHaveBeenCalledTimes(1);
    // Still running a grace period later (a SIGTERM it handles): killed once more, and no more after that.
    expect(watch.active).toBe(true);
    vi.advanceTimersByTime(LIVE_BUDGET_KILL_GRACE_MS);
    expect(h.kill).toHaveBeenCalledTimes(2);
    expect(watch.active).toBe(false);
    vi.advanceTimersByTime(LIVE_BUDGET_KILL_GRACE_MS * 4);
    expect(h.kill).toHaveBeenCalledTimes(2);

    watch.stop();
    expect(h.stopped).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not kill again a turn that ended after the first kill', () => {
    vi.useFakeTimers();
    const h = hooks({ check: vi.fn(() => over()) });
    const watch = new LiveBudgetWatch(h);
    vi.advanceTimersByTime(LIVE_BUDGET_POLL_MS + LIVE_BUDGET_KILL_GRACE_MS);
    expect(h.kill).toHaveBeenCalledTimes(1);
    watch.stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(LIVE_BUDGET_KILL_GRACE_MS * 2);
    expect(h.kill).toHaveBeenCalledTimes(1);
  });

  it('does not kill a turn that ended within the grace period, and leaves no timer behind', () => {
    vi.useFakeTimers();
    const h = hooks({ check: vi.fn(() => over()) });
    const watch = new LiveBudgetWatch(h);
    vi.advanceTimersByTime(LIVE_BUDGET_POLL_MS);
    expect(h.interrupt).toHaveBeenCalledTimes(1);
    watch.stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(LIVE_BUDGET_KILL_GRACE_MS * 2);
    expect(h.kill).not.toHaveBeenCalled();
    // A second stop is a no-op.
    watch.stop();
    expect(h.stopped).toHaveBeenCalledTimes(1);
  });

  it('stops polling when the turn ends under the cap', () => {
    vi.useFakeTimers();
    const h = hooks();
    const watch = new LiveBudgetWatch(h);
    vi.advanceTimersByTime(LIVE_BUDGET_POLL_MS * 2);
    expect(h.check).toHaveBeenCalledTimes(2);
    watch.stop();
    expect(watch.active).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(LIVE_BUDGET_POLL_MS * 4);
    expect(h.check).toHaveBeenCalledTimes(2);
    expect(h.interrupt).not.toHaveBeenCalled();
  });

  it('reads again on the next poll when a reading throws, and kills an engine whose interrupt fails', async () => {
    vi.useFakeTimers();
    const h = hooks({
      check: vi
        .fn<() => BudgetExceededError | undefined>()
        .mockImplementationOnce(() => {
          throw new Error('transcript torn');
        })
        .mockImplementation(() => over()),
      interrupt: vi.fn(() => Promise.reject(new Error("A custom session can't be interrupted"))),
    });
    const watch = new LiveBudgetWatch(h);
    vi.advanceTimersByTime(LIVE_BUDGET_POLL_MS);
    expect(watch.tripped).toBeUndefined();
    vi.advanceTimersByTime(LIVE_BUDGET_POLL_MS);
    expect(watch.tripped).toBeDefined();
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_KILL_GRACE_MS);
    expect(h.kill).toHaveBeenCalledTimes(1);
    watch.stop();
  });

  it('never keeps the process alive', () => {
    const h = hooks();
    const watch = new LiveBudgetWatch(h, 60_000);
    const poll = (watch as unknown as { poll: NodeJS.Timeout }).poll;
    expect(poll.hasRef()).toBe(false);
    watch.stop();
  });
});

describe('spend cap wording', () => {
  it('names the session whose turn was stopped, and keeps the wording the between-turn cap uses', () => {
    const own = new BudgetExceededError({ session: 'a', engine: 'agy' }, 1.5, 1, { stoppedTurnOf: 'a' });
    expect(own.message).toMatch(/^Budget exceeded for session "a" \(agy\): spent \$1\.5000 of \$1\.0000 cap\. /);
    expect(own.message).toContain('The turn in flight was stopped.');
    expect(own.stoppedTurnOf).toBe('a');
    const child = new BudgetExceededError({ session: 'parent', engine: 'claude' }, 2, 1, { stoppedTurnOf: 'kid' });
    expect(child.message).toContain('The turn in flight on session "kid" was stopped.');
    const between = new BudgetExceededError({ session: 'a', engine: 'agy' }, 1.5, 1);
    expect(between.message).not.toContain('stopped');
    expect(between.stoppedTurnOf).toBeUndefined();
  });

  it('says it was background work that was stopped, when it was', () => {
    const own = new BudgetExceededError({ session: 'a', engine: 'claude' }, 1.5, 1, {
      stoppedTurnOf: 'a',
      background: true,
    });
    expect(own.message).toContain('The background work in flight was stopped.');
    const child = new BudgetExceededError({ session: 'p', engine: 'claude' }, 2, 1, {
      stoppedTurnOf: 'kid',
      background: true,
    });
    expect(child.message).toContain('The background work in flight on session "kid" was stopped.');
  });

  it('caps nothing with an absent, zero, negative or non-finite cap', () => {
    expect(hasBudgetCap(undefined)).toBe(false);
    expect(hasBudgetCap(0)).toBe(false);
    expect(hasBudgetCap(-1)).toBe(false);
    expect(hasBudgetCap(Number.POSITIVE_INFINITY)).toBe(false);
    expect(hasBudgetCap(0.5)).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('killEngineTreeOf', () => {
  const closed = (child: ChildProcess) =>
    new Promise<string | null>((resolve) => child.once('close', (_code, signal) => resolve(signal)));

  it('ends the process tree of an engine process found by its pid, and finds none once it has closed', async () => {
    const child = spawnEngine(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const done = closed(child);
    expect(killEngineTreeOf(child.pid!)).toBe(true);
    expect(await done).toBe('SIGTERM');
    expect(killEngineTreeOf(child.pid!)).toBe(false);
  });

  it('gives SIGKILL to a process already told to stop', async () => {
    const script = "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000)";
    const child = spawnEngine(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise<void>((resolve) => child.stdout!.once('data', () => resolve()));
    const done = closed(child);
    expect(killEngineTreeOf(child.pid!)).toBe(true);
    // SIGTERM is ignored; the second call is the forced one.
    await new Promise((r) => setTimeout(r, 200));
    expect(child.exitCode).toBeNull();
    expect(killEngineTreeOf(child.pid!)).toBe(true);
    expect(await done).toBe('SIGKILL');
  });

  it('is false for a pid no engine process has', () => {
    expect(killEngineTreeOf(2_147_483_646)).toBe(false);
  });
});
