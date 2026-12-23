// agy's own /goal loop behind the goal node's surface: one long process per goal, its markers read, steers cut
// and continue the conversation, a spent budget cuts the process.
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';

import {
  AGY_GOAL_CANCEL,
  AGY_GOAL_COMPLETE_MARKER,
  AGY_GOAL_CONTINUE,
  AGY_GOAL_RESUME_NOTE,
  AGY_TURN_USAGE_EVENT,
  AgyGoalSession,
  MAX_GOAL_SEGMENTS,
  MAX_UNMARKED_ENDINGS,
  readAgyGoalReply,
  type AgyGoalHost,
} from '../agy-goal-session.js';
import { PersistentAgySession } from '../persistent-agy-session.js';
import type { GoalSnapshot } from '../kernel/nodes/goal.js';

const CONV = '9554728a-353a-4d06-8b64-6e05f0e9cc68';

/** A host whose sends are settled by the test, one at a time. */
class FakeHost extends EventEmitter implements AgyGoalHost {
  conversationId: string | undefined = CONV;
  sent: string[] = [];
  interrupts = 0;
  tokensIn = 0;
  tokensOut = 0;
  private pending: Array<{ resolve: (v: unknown) => void; reject: (e: Error) => void }> = [];

  send(message: string): Promise<unknown> {
    this.sent.push(message);
    return new Promise((resolve, reject) => this.pending.push({ resolve, reject }));
  }
  interruptRun(): boolean {
    this.interrupts++;
    this.fail(new Error('Antigravity exited with code null'));
    return true;
  }
  getStats() {
    return { tokensIn: this.tokensIn, tokensOut: this.tokensOut };
  }
  reply(text: string): void {
    this.pending.shift()?.resolve({ text, event: { type: 'result', result: text, stop_reason: 'end_turn' } });
  }
  failWithReply(text: string, error: string): void {
    this.pending.shift()?.resolve({ text, event: { type: 'result', result: error, is_error: true } });
  }
  fail(err: Error): void {
    this.pending.shift()?.reject(err);
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function statuses(goal: AgyGoalSession): string[] {
  const seen: string[] = [];
  goal.on('goal:updated', (g: unknown) => seen.push((g as GoalSnapshot).status));
  return seen;
}

describe('readAgyGoalReply', () => {
  it('reads the markers and strips them', () => {
    expect(readAgyGoalReply(`Done.\n\n${AGY_GOAL_COMPLETE_MARKER}\n`)).toEqual({ ending: 'complete', text: 'Done.' });
    expect(readAgyGoalReply('Stopping.\n<!-- GOAL_CANCELLED -->')).toEqual({ ending: 'cancelled', text: 'Stopping.' });
    expect(readAgyGoalReply('still going')).toEqual({ text: 'still going' });
  });
});

describe('AgyGoalSession', () => {
  it('sets the goal with /goal and completes on the marker, the reply handed on without it', async () => {
    const host = new FakeHost();
    const goal = new AgyGoalSession(host);
    const results: unknown[] = [];
    goal.on('result', (e: unknown) => results.push((e as { result: string }).result));
    const snap = await goal.setGoal({ objective: 'Create g.txt', tokenBudget: null });
    expect(snap.status).toBe('active');
    expect(host.sent).toEqual(['/goal Create g.txt']);
    expect(goal.turnActive).toBe(true);
    host.reply(`Created g.txt.\n\n${AGY_GOAL_COMPLETE_MARKER}`);
    await tick();
    expect(goal.goal?.status).toBe('complete');
    expect(results).toEqual(['Created g.txt.']);
    expect(goal.codexThreadId).toBe(CONV);
  });

  it('is blocked by the cancel marker', async () => {
    const host = new FakeHost();
    const goal = new AgyGoalSession(host);
    await goal.setGoal({ objective: 'x' });
    host.reply('Cancelling.\n<!-- GOAL_CANCELLED -->');
    await tick();
    expect(goal.goal?.status).toBe('blocked');
    expect(goal.lastError?.message).toMatch(/cancelled/);
  });

  it('pauses a run that ended without a marker, and blocks after too many', async () => {
    const host = new FakeHost();
    const goal = new AgyGoalSession(host);
    await goal.setGoal({ objective: 'x' });
    for (let i = 1; i < MAX_UNMARKED_ENDINGS; i++) {
      host.reply('stopped');
      await tick();
      expect(goal.goal?.status).toBe('paused');
      await goal.setGoal({ status: 'active' });
      expect(host.sent.at(-1)).toBe(`/goal x\n\n${AGY_GOAL_RESUME_NOTE}`);
    }
    host.reply('stopped');
    await tick();
    expect(goal.goal?.status).toBe('blocked');
  });

  it('maps a failed run: usage limit, login, a conversation that is gone, anything else', async () => {
    for (const [message, status] of [
      ['RESOURCE_EXHAUSTED: quota exceeded', 'usageLimited'],
      ['not logged in: run agy and sign in', 'blocked'],
      // agy 1.5.20 refuses an unknown --conversation id with this result error (measured).
      ['conversation "3f2a9c1e-0000-4000-8000-000000000000" not found', 'blocked'],
      ['socket hang up', 'paused'],
    ] as const) {
      const host = new FakeHost();
      const goal = new AgyGoalSession(host);
      await goal.setGoal({ objective: 'x' });
      host.fail(new Error(message));
      await tick();
      expect(goal.goal?.status).toBe(status);
    }
  });

  it('carries a run that reached its own time cap on in a new process, up to a bound', async () => {
    const host = new FakeHost();
    const goal = new AgyGoalSession(host);
    await goal.setGoal({ objective: 'x' });
    host.fail(new Error('Timeout waiting for Antigravity response'));
    await tick();
    expect(goal.goal?.status).toBe('active');
    expect(host.sent).toEqual(['/goal x', `/goal x\n\n${AGY_GOAL_RESUME_NOTE}`]);
    for (let i = 2; i <= MAX_GOAL_SEGMENTS; i++) {
      host.fail(new Error('Timeout waiting for Antigravity response'));
      await tick();
    }
    expect(goal.goal?.status).toBe('blocked');
  });

  it('reads a run that came back failed as it reads one that threw', async () => {
    const host = new FakeHost();
    const goal = new AgyGoalSession(host);
    await goal.setGoal({ objective: 'x' });
    host.failWithReply('half', 'Timeout waiting for Antigravity response');
    await tick();
    expect(goal.goal?.status).toBe('active');
    expect(host.sent).toHaveLength(2);
    host.failWithReply('half', 'RESOURCE_EXHAUSTED: quota exceeded');
    await tick();
    expect(goal.goal?.status).toBe('usageLimited');
    expect(goal.lastError?.message).toBe('RESOURCE_EXHAUSTED: quota exceeded');
    // What the failed run was given waits for the next one.
    await goal.setGoal({ status: 'active' });
    await goal.steer('use port 8081');
    await tick();
    expect(goal.undelivered()).toEqual([]);
    host.failWithReply('half', 'connection reset');
    await tick();
    expect(goal.undelivered()).toEqual(['use port 8081']);
  });

  it('steers by cutting the run and continuing the conversation; two steers go together', async () => {
    const host = new FakeHost();
    // A host whose interrupt only cuts: the test ends the process.
    host.interruptRun = function (this: FakeHost) {
      this.interrupts++;
      return true;
    };
    const goal = new AgyGoalSession(host);
    await goal.setGoal({ objective: 'x' });
    expect(await goal.steer('Also do A.')).toEqual({ steered: true });
    expect(await goal.steer('And B.')).toEqual({ steered: true });
    expect(host.interrupts).toBe(1);
    host.fail(new Error('Antigravity exited with code null'));
    await tick();
    expect(host.sent.at(-1)).toBe(`Also do A.\n\nAnd B.\n\n${AGY_GOAL_CONTINUE}`);
    expect(goal.goal?.status).toBe('active');
    host.reply(`ok ${AGY_GOAL_COMPLETE_MARKER}`);
    await tick();
    expect(goal.goal?.status).toBe('complete');
  });

  it('sets the goal again with a steer whose cut came too late: the run had already completed the goal', async () => {
    const host = new FakeHost();
    host.interruptRun = () => true;
    const goal = new AgyGoalSession(host);
    const seen = statuses(goal);
    await goal.setGoal({ objective: 'x' });
    expect(await goal.steer('Also do A.')).toEqual({ steered: true });
    host.reply(`done ${AGY_GOAL_COMPLETE_MARKER}`);
    await tick();
    expect(seen).not.toContain('complete');
    expect(host.sent.at(-1)).toBe('/goal x\n\nAlso do A.');
    host.reply(`A too ${AGY_GOAL_COMPLETE_MARKER}`);
    await tick();
    expect(goal.goal?.status).toBe('complete');
    expect(host.sent).toHaveLength(2);
  });

  it('keeps a steer for the resumed run when the run that carried it failed', async () => {
    const host = new FakeHost();
    const goal = new AgyGoalSession(host);
    await goal.setGoal({ objective: 'x' });
    await goal.steer('Also do A.');
    await tick();
    expect(host.sent[1]).toBe(`Also do A.\n\n${AGY_GOAL_CONTINUE}`);
    expect(goal.undelivered()).toEqual([]);
    expect(goal.carrying()).toEqual(['Also do A.']);
    host.fail(new Error('socket hang up'));
    await tick();
    expect(goal.undelivered()).toEqual(['Also do A.']);
    expect(goal.carrying()).toEqual([]);
    await goal.setGoal({ status: 'active' });
    expect(host.sent[2]).toBe(`/goal x\n\nAlso do A.\n\n${AGY_GOAL_RESUME_NOTE}`);
  });

  it('keeps every steer of a run cut before its process started, and gives them all back when the next one fails', async () => {
    const host = new FakeHost();
    host.interruptRun = () => true;
    const goal = new AgyGoalSession(host);
    const notStarted = () => host.fail(new Error('the Antigravity turn was interrupted before it started'));
    await goal.setGoal({ objective: 'x' });
    await goal.steer('Also do A.');
    notStarted();
    await tick();
    await goal.steer('And B.');
    notStarted();
    await tick();
    expect(host.sent.slice(1)).toEqual(['/goal x\n\nAlso do A.', '/goal x\n\nAlso do A.\n\nAnd B.']);
    expect(goal.carrying()).toEqual(['Also do A.', 'And B.']);
    await goal.setGoal({ status: 'paused' });
    notStarted();
    await tick();
    expect(goal.undelivered()).toEqual(['Also do A.', 'And B.']);
  });

  it('still holds a steer when the host closes on the run it cut', async () => {
    const host = new FakeHost();
    host.interruptRun = () => true;
    const goal = new AgyGoalSession(host);
    await goal.setGoal({ objective: 'x' });
    await goal.steer('Also do A.');
    host.emit('close', 1);
    host.fail(new Error('Antigravity exited with code null'));
    await tick();
    expect(goal.undelivered()).toEqual(['Also do A.']);
  });

  it('sets the goal in the process that follows, when the steer came before one had started', async () => {
    const session = new PersistentAgySession({ name: 'g', cwd: process.cwd(), resumeSessionId: CONV });
    const sent: string[] = [];
    let picked!: () => void;
    Object.assign(session, {
      _pickAliasModel: () => (sent.length ? undefined : new Promise<void>((r) => (picked = r))),
      _runOnce: async (message: string) => {
        sent.push(message);
        return { text: AGY_GOAL_COMPLETE_MARKER, event: { type: 'result' } };
      },
    });
    await session.start();
    const goal = session.nativeGoalSession();
    await goal.setGoal({ objective: 'BUILD IT' });
    // Two in a row: the process that was to carry the first steer had not started either.
    for (const text of ['Also do A.', 'And B.']) {
      const waiting = picked;
      expect(await goal.steer(text)).toEqual({ steered: true });
      waiting();
      await vi.waitFor(() => expect(picked).not.toBe(waiting));
    }
    picked();
    await vi.waitFor(() => expect(goal.goal?.status).toBe('complete'));
    expect(sent).toEqual(['/goal BUILD IT\n\nAlso do A.\n\nAnd B.']);
    session.stop();
  });

  it('does not steer with no run in flight, or with no conversation yet', async () => {
    const host = new FakeHost();
    const goal = new AgyGoalSession(host);
    expect(await goal.steer('x')).toEqual({ steered: false });
    await goal.setGoal({ objective: 'x' });
    host.conversationId = undefined;
    expect(await goal.steer('x')).toEqual({ steered: false });
  });

  it('cuts the run once the budget is spent mid-run', async () => {
    const host = new FakeHost();
    const goal = new AgyGoalSession(host);
    const seen = statuses(goal);
    await goal.setGoal({ objective: 'x', tokenBudget: 1_000 });
    host.emit(AGY_TURN_USAGE_EVENT, { tokensIn: 500, tokensOut: 10 });
    expect(host.interrupts).toBe(0);
    host.emit(AGY_TURN_USAGE_EVENT, { tokensIn: 990, tokensOut: 20 });
    expect(host.interrupts).toBe(1);
    await tick();
    expect(goal.goal?.status).toBe('budgetLimited');
    expect(seen).toContain('budgetLimited');
  });

  it('pauses by cutting the run', async () => {
    const host = new FakeHost();
    const goal = new AgyGoalSession(host);
    await goal.setGoal({ objective: 'x' });
    await goal.setGoal({ status: 'paused' });
    await tick();
    expect(host.interrupts).toBe(1);
    expect(goal.goal?.status).toBe('paused');
    expect(goal.turnActive).toBe(false);
  });

  it('a new objective replaces the running one: the old run is cut and its ending ignored', async () => {
    const host = new FakeHost();
    host.interruptRun = function (this: FakeHost) {
      this.interrupts++;
      return true;
    };
    const goal = new AgyGoalSession(host);
    await goal.setGoal({ objective: 'first' });
    await goal.setGoal({ objective: 'second' });
    expect(host.interrupts).toBe(1);
    host.reply(`first done ${AGY_GOAL_COMPLETE_MARKER}`);
    await tick();
    expect(host.sent).toEqual(['/goal first', '/goal second']);
    expect(goal.goal).toMatchObject({ objective: 'second', status: 'active' });
  });

  it('clears a goal agy still holds by asking the agent to cancel it', async () => {
    const host = new FakeHost();
    const goal = new AgyGoalSession(host);
    await goal.setGoal({ objective: 'x' });
    const cleared = goal.clearGoal();
    await tick();
    await tick();
    expect(host.sent.at(-1)).toBe(AGY_GOAL_CANCEL);
    host.reply('<!-- GOAL_CANCELLED -->');
    await cleared;
    expect(goal.goal).toBeNull();
  });

  it('clearing a goal that already ended sends nothing', async () => {
    const host = new FakeHost();
    const goal = new AgyGoalSession(host);
    await goal.setGoal({ objective: 'x' });
    host.reply(AGY_GOAL_COMPLETE_MARKER);
    await tick();
    await goal.clearGoal();
    expect(host.sent).toEqual(['/goal x']);
  });

  it('a reopened conversation waits paused for the node to resume it', async () => {
    const host = new FakeHost();
    const goal = new AgyGoalSession(host, { threadId: CONV, resumed: true, objective: 'x', tokensUsed: 500 });
    expect((await goal.getGoal())?.status).toBe('paused');
    expect((await goal.getGoal())?.tokensUsed).toBe(500);
    await goal.setGoal({ status: 'active' });
    expect(host.sent).toEqual([`/goal x\n\n${AGY_GOAL_RESUME_NOTE}`]);
  });

  it('takes the token budget the node hands back with the resume of a reopened conversation', async () => {
    const host = new FakeHost();
    const goal = new AgyGoalSession(host, { threadId: CONV, resumed: true, objective: 'x', tokensUsed: 500 });
    await goal.getGoal();
    await goal.setGoal({ status: 'active', tokenBudget: 1_000 });
    expect(goal.goal?.tokenBudget).toBe(1_000);
    // Counted from where the conversation was: 500 before this process, 510 in it.
    host.emit(AGY_TURN_USAGE_EVENT, { tokensIn: 500, tokensOut: 10 });
    expect(host.interrupts).toBe(1);
    await tick();
    expect(goal.goal?.status).toBe('budgetLimited');
  });

  it('counts tokens from the session and the running process', async () => {
    const host = new FakeHost();
    const goal = new AgyGoalSession(host);
    await goal.setGoal({ objective: 'x' });
    host.emit(AGY_TURN_USAGE_EVENT, { tokensIn: 100, tokensOut: 5 });
    expect(goal.goal?.tokensUsed).toBe(105);
    host.tokensIn = 100;
    host.tokensOut = 5;
    host.reply('stopped');
    await tick();
    expect(goal.goal?.tokensUsed).toBe(105);
  });
});
