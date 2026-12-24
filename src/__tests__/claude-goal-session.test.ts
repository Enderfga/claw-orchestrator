/**
 * `ClaudeGoalSession`: a Claude Code `/goal` behind the goal node's surface.
 *
 * The host is a fake `claude` session that answers a bare `/goal` the way CLI
 * 2.1.312 does (measured in stream-json mode) and lets each test end the goal
 * turn with whatever `result` it needs. What these pin is the adapter's reading
 * of the CLI: which ending means complete, paused, usage-limited or stopped,
 * and that a reopened thread carries on from what it had already spent.
 */

import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  CLAUDE_GOAL_CONTEXT_ACK,
  CLAUDE_GOAL_CONTINUE,
  ClaudeGoalSession,
  classifyClaudeError,
  parseGoalProbe,
} from '../claude-goal-session.js';
import type { GoalSnapshot } from '../kernel/nodes/goal.js';

class FakeClaudeHost extends EventEmitter {
  sessionId?: string;
  sent: Array<{ text: string; wait: boolean }> = [];
  interrupts = 0;
  accountUsage?: { limited?: boolean; resetsAt?: number };
  wakesItself = false;
  /** What a bare `/goal` answers right now. */
  probe = 'No goal set. Usage: `/goal <condition>`';
  /** When set, a bare `/goal` answers only once this resolves. */
  hold?: Promise<void>;
  stats: { tokensIn: number; tokensOut: number; cachedTokens: number; cacheCreationTokens?: number } = {
    tokensIn: 0,
    tokensOut: 0,
    cachedTokens: 0,
  };

  async send(text: string, options: { waitForComplete?: boolean } = {}): Promise<unknown> {
    this.sent.push({ text, wait: !!options.waitForComplete });
    if (text === '/goal') {
      if (this.hold) await this.hold;
      const result = { type: 'result', subtype: 'success', result: this.probe };
      this.emit('result', result);
      return { text: this.probe, event: result };
    }
    if (text === '/goal clear') {
      this.probe = 'No goal set. Usage: `/goal <condition>`';
      return { text: 'Goal cleared', event: {} };
    }
    return { requestId: this.sent.length, sent: true };
  }
  interruptTurn(): boolean {
    this.interrupts++;
    return true;
  }
  getStats() {
    return this.stats;
  }
  /** End the running turn the way the CLI does. */
  end(result: Record<string, unknown>): void {
    this.emit('result', { type: 'result', ...result });
  }
}

const tick = () => new Promise((r) => setImmediate(r));

function updates(s: ClaudeGoalSession): GoalSnapshot[] {
  const seen: GoalSnapshot[] = [];
  s.on('goal:updated', (g) => seen.push(g as GoalSnapshot));
  return seen;
}

describe('ClaudeGoalSession', () => {
  it('sets the goal with /goal and ends complete when the CLI has cleared it', async () => {
    const host = new FakeClaudeHost();
    const s = new ClaudeGoalSession(host, { threadId: 'sess-1' });
    const seen = updates(s);
    const results: unknown[] = [];
    s.on('result', (r) => results.push(r));

    const g = await s.setGoal({ objective: 'tests pass', tokenBudget: null });
    expect(g.status).toBe('active');
    expect(s.turnActive).toBe(true);
    expect(host.sent[0]).toEqual({ text: '/goal tests pass', wait: false });
    expect(s.codexThreadId).toBe('sess-1');

    host.end({ subtype: 'success', result: 'all green' });
    await tick();
    expect(s.turnActive).toBe(false);
    expect(seen.at(-1)?.status).toBe('complete');
    // The goal turn's result is passed on; the probe's is not.
    expect(results).toHaveLength(1);
    expect((results[0] as { result: string }).result).toBe('all green');
  });

  it('lets the ended turn decide the status when the node polls while its probe is out', async () => {
    const host = new FakeClaudeHost();
    const s = new ClaudeGoalSession(host);
    const seen = updates(s);
    await s.setGoal({ objective: 'tests pass' });

    let answer!: () => void;
    host.hold = new Promise((r) => (answer = r));
    host.end({ subtype: 'success', result: 'all green' });
    const polled = s.getGoal();
    await tick();
    answer();

    expect((await polled)?.status).toBe('complete');
    expect(seen.at(-1)?.status).toBe('complete');
    // One probe, the ended turn's own: a second would race it on the same stream.
    expect(host.sent.filter((m) => m.text === '/goal')).toHaveLength(1);
  });

  it('reads a goal still set after its turn ended as paused, and continues it on active', async () => {
    const host = new FakeClaudeHost();
    const s = new ClaudeGoalSession(host);
    const seen = updates(s);
    await s.setGoal({ objective: 'ship it' });
    host.probe = 'Goal active: ship it (not yet evaluated)';
    host.end({ subtype: 'success', result: 'stopped early' });
    await tick();
    expect(seen.at(-1)?.status).toBe('paused');

    await s.setGoal({ status: 'active' });
    expect(s.turnActive).toBe(true);
    expect(host.sent.at(-1)).toEqual({ text: CLAUDE_GOAL_CONTINUE, wait: false });
  });

  // Claude Code 2.1.354: a turn that ends with a background command running is not judged by the Stop hook; the CLI
  // starts the next turn when the command ends, and that one may meet the goal.
  it('stays active while a background task runs, and is met in the turn the CLI starts itself', async () => {
    const host = new FakeClaudeHost();
    const s = new ClaudeGoalSession(host);
    await s.setGoal({ objective: 'build it' });
    host.probe = 'Goal active: build it (not yet evaluated)';
    host.wakesItself = true;
    host.end({ subtype: 'success', result: 'waiting for the build' });
    await tick();
    expect((await s.getGoal())!.status).toBe('active');
    expect(s.turnActive).toBe(false);

    host.wakesItself = false;
    host.emit('engine_turn_started');
    expect(s.turnActive).toBe(true);
    host.probe = 'No goal set. Usage: `/goal <condition>`';
    const result = { type: 'result', subtype: 'success', result: 'built' };
    host.emit('result', result);
    host.emit('unsolicited_result', result);
    await tick();
    expect(s.goal!.status).toBe('complete');
    expect(host.sent.filter((m) => m.text.startsWith('/goal build'))).toHaveLength(1);
  });

  it('is paused once the background task it waited for has ended and no turn came', async () => {
    const host = new FakeClaudeHost();
    const s = new ClaudeGoalSession(host);
    await s.setGoal({ objective: 'build it' });
    host.probe = 'Goal active: build it (not yet evaluated)';
    host.wakesItself = true;
    host.end({ subtype: 'success', result: 'waiting' });
    await tick();
    host.wakesItself = false;
    expect((await s.getGoal())!.status).toBe('paused');
  });

  it('turns a usage-limit failure into usageLimited with a transient error code', async () => {
    const host = new FakeClaudeHost();
    const s = new ClaudeGoalSession(host);
    const seen = updates(s);
    const errors: Array<{ code: string | null }> = [];
    s.on('codex:error', (e) => errors.push(e as { code: string | null }));
    await s.setGoal({ objective: 'x' });
    host.end({ subtype: 'error_during_execution', is_error: true, result: 'Claude AI usage limit reached|1793190600' });
    await tick();
    expect(errors[0].code).toBe('usageLimitExceeded');
    expect(seen.at(-1)?.status).toBe('usageLimited');
    expect(s.lastError?.willRetry).toBe(false);
  });

  it('says when a spent account’s limit lifts, and not for a request that was only throttled', async () => {
    const resetsAt = Date.parse('2026-12-25T03:00:00Z');
    for (const [limited, expected] of [
      [true, '2026-12-25T03:00:00.000Z'],
      [false, undefined],
    ] as const) {
      const host = new FakeClaudeHost();
      host.accountUsage = { limited, resetsAt };
      const s = new ClaudeGoalSession(host);
      await s.setGoal({ objective: 'x' });
      host.end({ is_error: true, api_error_status: 429, result: "You've hit your weekly limit" });
      await tick();
      expect(s.goal?.status).toBe('usageLimited');
      expect(s.lastError?.resetsAt).toBe(expected);
    }
  });

  it('treats the result of a stop it asked for as a pause, not an error', async () => {
    const host = new FakeClaudeHost();
    const s = new ClaudeGoalSession(host);
    const errors: unknown[] = [];
    s.on('codex:error', (e) => errors.push(e));
    await s.setGoal({ objective: 'x' });
    const r = await s.interrupt();
    expect(r.interrupted).toBe(true);
    expect(host.interrupts).toBe(1);
    host.end({ subtype: 'error_during_execution', is_error: true, stop_reason: 'tool_use' });
    await tick();
    expect(errors).toHaveLength(0);
    expect(s.goal?.status).toBe('paused');
  });

  it('pauses by interrupting the running turn', async () => {
    const host = new FakeClaudeHost();
    const s = new ClaudeGoalSession(host);
    await s.setGoal({ objective: 'x' });
    const g = await s.setGoal({ status: 'paused' });
    expect(host.interrupts).toBe(1);
    expect(g.status).toBe('paused');
  });

  it('reads a reopened thread as paused, goal set or not, and re-arms a goal the CLI dropped', async () => {
    const host = new FakeClaudeHost();
    host.probe = 'Goal active: make it faster (not yet evaluated)';
    const open = { threadId: 'sess-9', resumed: true, objective: 'make it faster (2x)' };
    const s = new ClaudeGoalSession(host, open);
    const g = await s.getGoal();
    expect(g?.status).toBe('paused');
    // The checkpointed objective wins over the probe's rendering of it.
    expect(g?.objective).toBe('make it faster (2x)');

    // Gone on a reopened thread: met, or dropped by a failed turn. Not seen to be met, so not complete.
    const goneHost = new FakeClaudeHost();
    const gone = new ClaudeGoalSession(goneHost, open);
    expect((await gone.getGoal())?.status).toBe('paused');
    await gone.setGoal({ status: 'active' });
    expect(goneHost.sent.at(-1)).toEqual({ text: '/goal make it faster (2x)', wait: false });
  });

  it('does not take a goal dropped by a failed turn for a met one', async () => {
    const host = new FakeClaudeHost();
    const s = new ClaudeGoalSession(host);
    const seen = updates(s);
    host.probe = 'Goal active: x';
    await s.setGoal({ objective: 'x' });
    // A usage limit ends the turn, and the CLI drops the goal with it.
    host.probe = 'No goal set. Usage: `/goal <condition>`';
    host.end({ subtype: 'success', is_error: true, result: 'Claude AI usage limit reached|1793190600' });
    await tick();
    expect(seen.at(-1)?.status).toBe('usageLimited');
    expect(await s.getGoal()).toMatchObject({ status: 'usageLimited' });

    // Resuming sets the goal again instead of chatting on without one.
    await s.setGoal({ status: 'active' });
    expect(host.sent.at(-1)).toEqual({ text: '/goal x', wait: false });
    host.end({ subtype: 'success', result: 'done' });
    await tick();
    expect(seen.at(-1)?.status).toBe('complete');
  });

  it('blocks a goal whose turn the CLI had to end over the Stop hook, instead of continuing it', async () => {
    const host = new FakeClaudeHost();
    const s = new ClaudeGoalSession(host);
    host.probe = 'Goal active: x';
    await s.setGoal({ objective: 'x' });
    const notice =
      'A hook blocked the turn from ending 9 consecutive times — overriding and ending turn. For Stop/SubagentStop hooks, check stop_hook_active.';
    host.emit('system', { type: 'system', subtype: 'informational', content: notice, level: 'warning' });
    host.end({ subtype: 'success', result: 'I cannot get the harness verdict from here.' });
    await tick();
    expect(s.goal?.status).toBe('blocked');
    expect(s.lastError?.message).toContain('9 consecutive times');

    // Without that notice, a turn that ended with the goal still set is only paused.
    const quiet = new ClaudeGoalSession(new FakeClaudeHost());
    (quiet as unknown as { host: FakeClaudeHost }).host.probe = 'Goal active: y';
    await quiet.setGoal({ objective: 'y' });
    (quiet as unknown as { host: FakeClaudeHost }).host.end({ subtype: 'success', result: 'r' });
    await tick();
    expect(quiet.goal?.status).toBe('paused');
  });

  it('blocks on a failed login instead of retrying it', async () => {
    const host = new FakeClaudeHost();
    const s = new ClaudeGoalSession(host);
    const errors: Array<{ code: string | null }> = [];
    s.on('codex:error', (e) => errors.push(e as { code: string | null }));
    await s.setGoal({ objective: 'x' });
    host.end({ subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' });
    await tick();
    expect(errors[0].code).toBe('unauthorized');
    expect(s.goal?.status).toBe('blocked');
    expect((await s.getGoal())?.status).toBe('blocked');
  });

  it('has no goal on a new thread nobody set one on', async () => {
    const s = new ClaudeGoalSession(new FakeClaudeHost(), { threadId: 'fresh' });
    expect(await s.getGoal()).toBeNull();
  });

  it('carries the thread spend across a reopen and stops past the token budget', async () => {
    const host = new FakeClaudeHost();
    host.stats = { tokensIn: 100, tokensOut: 0, cachedTokens: 0 };
    const s = new ClaudeGoalSession(host, { tokensUsed: 5000, timeUsedSeconds: 60 });
    const seen = updates(s);
    await s.setGoal({ objective: 'x', tokenBudget: 1000 });
    // Counted from this process's open, on top of what the thread already spent.
    expect(s.goal?.tokensUsed).toBe(5000);
    expect(s.goal?.timeUsedSeconds).toBeGreaterThanOrEqual(60);

    host.stats = { tokensIn: 600, tokensOut: 200, cachedTokens: 300, cacheCreationTokens: 400 };
    const g = await s.getGoal();
    expect(g?.tokensUsed).toBe(6100);
    expect(host.interrupts).toBe(1);
    expect(seen.at(-1)?.status).toBe('budgetLimited');
  });

  it('ends complete a goal met on the stretch that crossed its token budget, and only an unmet one budgetLimited', async () => {
    for (const [probe, status] of [
      ['No goal set. Usage: `/goal <condition>`', 'complete'],
      ['Goal active: x (not yet evaluated)', 'budgetLimited'],
    ] as const) {
      const host = new FakeClaudeHost();
      host.probe = probe;
      const s = new ClaudeGoalSession(host);
      const seen = updates(s);
      await s.setGoal({ objective: 'x', tokenBudget: 1000 });
      host.stats = { tokensIn: 1005, tokensOut: 0, cachedTokens: 0 };
      host.end({ subtype: 'success', result: 'done' });
      await tick();
      expect(seen.map((g) => g.status)).toEqual([status]);
    }
  });

  it('takes the token budget the node hands back with a resume, counted from where the thread was', async () => {
    const host = new FakeClaudeHost();
    host.probe = 'Goal active: x (not yet evaluated)';
    // A new process on a thread whose goal had spent 5000 tokens of its 5500.
    const s = new ClaudeGoalSession(host, { threadId: 'sess-r', resumed: true, objective: 'x', tokensUsed: 5000 });
    const seen = updates(s);
    expect(await s.getGoal()).toMatchObject({ status: 'paused', tokensUsed: 5000 });
    await s.setGoal({ status: 'active', tokenBudget: 5500 });
    expect(s.goal?.tokenBudget).toBe(5500);
    expect(host.sent.at(-1)).toEqual({ text: CLAUDE_GOAL_CONTINUE, wait: false });
    host.stats = { tokensIn: 600, tokensOut: 0, cachedTokens: 0 };
    expect((await s.getGoal())?.tokensUsed).toBe(5600);
    expect(host.interrupts).toBe(1);
    expect(seen.at(-1)?.status).toBe('budgetLimited');
  });

  it('does not count the cached conversation every turn re-reads', async () => {
    const host = new FakeClaudeHost();
    const s = new ClaudeGoalSession(host);
    await s.setGoal({ objective: 'x', tokenBudget: 1000 });
    // Two million cache reads, as a few minutes of goal turns on a long
    // conversation produce: input, output and cache writes stay under budget.
    host.stats = { tokensIn: 300, tokensOut: 400, cachedTokens: 2_000_000, cacheCreationTokens: 200 };
    const g = await s.getGoal();
    expect(g?.tokensUsed).toBe(900);
    expect(g?.status).toBe('active');
    expect(host.interrupts).toBe(0);
  });

  it('sends context as its own message before the goal, so the condition is the objective alone', async () => {
    const host = new FakeClaudeHost();
    const s = new ClaudeGoalSession(host);
    const g = await s.setGoal({ objective: 'make the tests pass', context: 'check-2 failed: expected 3, got 2' });
    expect(host.sent[0].text).toBe(`check-2 failed: expected 3, got 2\n\n${CLAUDE_GOAL_CONTEXT_ACK}`);
    expect(host.sent[0].wait).toBe(true);
    expect(host.sent[1]).toEqual({ text: '/goal make the tests pass', wait: false });
    expect(g.objective).toBe('make the tests pass');
    expect(g.status).toBe('active');
  });

  it('does not take the reply to the context for the end of the goal', async () => {
    const host = new FakeClaudeHost();
    const s = new ClaudeGoalSession(host);
    // The context turn ends, with no goal set yet, before the goal turn starts.
    const send = host.send.bind(host);
    host.send = async (text, o) => {
      const r = await send(text, o);
      if (text.startsWith('ctx')) host.end({ subtype: 'success', result: 'Noted' });
      return r;
    };
    await s.setGoal({ objective: 'x', context: 'ctx' });
    await tick();
    expect(s.turnActive).toBe(true);
    expect(s.goal?.status).toBe('active');
  });

  it('interrupts a context turn that does not finish rather than let it run into the goal', async () => {
    const host = new FakeClaudeHost();
    const send = host.send.bind(host);
    host.send = async (text, o) => {
      if (text.startsWith('ctx')) throw new Error('Timeout waiting for response');
      return send(text, o);
    };
    const s = new ClaudeGoalSession(host);
    await s.setGoal({ objective: 'x', context: 'ctx' });
    expect(host.interrupts).toBe(1);
    expect(host.sent.at(-1)).toEqual({ text: '/goal x', wait: false });
  });

  it('steers only into a running turn', async () => {
    const host = new FakeClaudeHost();
    const s = new ClaudeGoalSession(host);
    expect((await s.steer('log the round')).steered).toBe(false);
    await s.setGoal({ objective: 'x' });
    expect((await s.steer('log the round')).steered).toBe(true);
    expect(host.sent.at(-1)).toEqual({ text: 'log the round', wait: false });
  });

  // A steer through send() reset the turn's token accounting part-way; a host
  // that can inject a message takes it that way instead.
  it('steers through the host’s injection when it has one, not through a send', async () => {
    const host = new FakeClaudeHost() as FakeClaudeHost & { injectMessage?: (t: string) => boolean };
    const injected: string[] = [];
    host.injectMessage = (t) => {
      injected.push(t);
      return true;
    };
    const s = new ClaudeGoalSession(host);
    await s.setGoal({ objective: 'x' });
    const sentBefore = host.sent.length;
    expect((await s.steer('log the round')).steered).toBe(true);
    expect(injected).toEqual(['log the round']);
    expect(host.sent.length).toBe(sentBefore);
  });

  it('refuses to resume a goal it never knew', async () => {
    const s = new ClaudeGoalSession(new FakeClaudeHost());
    await expect(s.setGoal({ status: 'active' })).rejects.toThrow(/no goal to resume/);
  });

  it('ends the turn when the process exits', async () => {
    const host = new FakeClaudeHost();
    const s = new ClaudeGoalSession(host);
    const closed: unknown[] = [];
    s.on('close', (c) => closed.push(c));
    const seen = updates(s);
    await s.setGoal({ objective: 'x' });
    host.stats = { tokensIn: 50, tokensOut: 10, cachedTokens: 0 };
    host.emit('close', 1);
    expect(s.turnActive).toBe(false);
    expect(closed).toEqual([1]);
    // The spend up to the exit reaches the node before it reopens the thread.
    expect(seen.at(-1)?.tokensUsed).toBe(60);
  });

  it('stops listening to the host once detached', async () => {
    const host = new FakeClaudeHost();
    const s = new ClaudeGoalSession(host);
    s.detach();
    expect(host.listenerCount('result')).toBe(0);
    expect(host.listenerCount('system')).toBe(0);
    expect(host.listenerCount('text')).toBe(0);
    expect(host.listenerCount('close')).toBe(0);
  });
});

describe('parseGoalProbe', () => {
  it('reads the two answers of a bare /goal', () => {
    expect(parseGoalProbe('No goal set. Usage: `/goal <condition>`')).toEqual({ active: false });
    expect(parseGoalProbe('Goal active: files exist (not yet evaluated)')).toEqual({
      active: true,
      objective: 'files exist',
    });
    expect(parseGoalProbe('something else')).toBeUndefined();
  });
});

describe('classifyClaudeError', () => {
  it('maps capacity failures onto the codes the node retries', () => {
    expect(classifyClaudeError('', 429)).toBe('usageLimitExceeded');
    expect(classifyClaudeError("You've hit your limit · resets 3am")).toBe('usageLimitExceeded');
    expect(classifyClaudeError('API Error: 529 {"type":"overloaded_error"}')).toBe('serverOverloaded');
    expect(classifyClaudeError('API Error: 500 Internal server error')).toBe('internalServerError');
    expect(classifyClaudeError('the model refused')).toBeNull();
    expect(classifyClaudeError('Not logged in · Please run /login')).toBe('unauthorized');
    expect(classifyClaudeError('', 401)).toBe('unauthorized');
  });
});
