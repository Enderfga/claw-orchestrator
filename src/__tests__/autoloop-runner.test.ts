/**
 * Unit tests for autoloop runner skeleton (S1 — no real LLM).
 *
 * Strategy: inject a scripted AgentDispatcher that produces canned replies, then
 * drive the runner through a representative iter and assert routing invariants.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { type AnyAutoloopMessage, AutoloopRoutingError, Msg, validateMessage } from '../autoloop/messages.js';
import { AutoloopRunner } from '../autoloop/runner.js';
import type { AgentDispatcher, AutoloopConfig } from '../autoloop/types.js';

function makeRunner(
  dispatcher: AgentDispatcher,
  recordedPushes: AnyAutoloopMessage[] = [],
  overrides: Partial<AutoloopConfig> = {},
): {
  runner: AutoloopRunner;
  pushes: Array<{ level: string; summary: string }>;
} {
  const pushes: Array<{ level: string; summary: string }> = [];
  const config: AutoloopConfig = {
    run_id: 'test-run',
    workspace: '/tmp/test',
    ledger_dir: '/tmp/test/ledger',
    notifyUser: async (level, summary) => {
      pushes.push({ level, summary });
      void recordedPushes;
    },
    dispatcher,
    // Disable the real interval timer in tests by default.
    stallCheckIntervalMs: 24 * 60 * 60 * 1000,
    ...overrides,
  };
  const runner = new AutoloopRunner(config);
  return { runner, pushes };
}

const directive = (iter: number) =>
  Msg.directive(iter, { goal: 'g', constraints: [], success_criteria: [], max_attempts: 1 });

describe('autoloop messages', () => {
  it('Msg constructors build well-formed envelopes', () => {
    const e = Msg.chat(0, { text: 'hello' });
    expect(e.from).toBe('user');
    expect(e.to).toBe('planner');
    expect(e.type).toBe('chat');
    expect(e.payload.text).toBe('hello');
    expect(typeof e.msg_id).toBe('string');
    expect(typeof e.ts).toBe('string');
  });

  it('validateMessage accepts the canonical 11 routes', () => {
    expect(() => validateMessage(Msg.chat(0, { text: 'x' }))).not.toThrow();
    expect(() =>
      validateMessage(Msg.directive(0, { goal: 'g', constraints: [], success_criteria: [], max_attempts: 1 })),
    ).not.toThrow();
    expect(() => validateMessage(Msg.terminate(0, { reason: 'done' }))).not.toThrow();
  });

  it('validateMessage rejects bogus routes', () => {
    const bad: AnyAutoloopMessage = {
      msg_id: 'x',
      iter: 0,
      from: 'coder',
      to: 'user', // coder cannot talk to user directly
      type: 'iter_artifacts',
      ts: new Date().toISOString(),
      payload: { diff: '', eval_output: {}, files_changed: [] },
    } as AnyAutoloopMessage;
    expect(() => validateMessage(bad)).toThrow(AutoloopRoutingError);
  });
});

describe('AutoloopRunner', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps draining across iterations that together exceed the dispatch depth', async () => {
    // Each iter is real progress (a committed verdict). Five chained iters need
    // about 35 messages in one drain; a depth of 8 must not strand them.
    const LAST = 4;
    const dispatcher: AgentDispatcher = {
      async deliver(env) {
        if (env.type === 'chat') {
          return [Msg.directive(env.iter, { goal: 'g', constraints: [], success_criteria: [], max_attempts: 1 })];
        }
        if (env.type === 'directive') {
          return [
            Msg.directiveAck(env.iter, { understood: true }),
            Msg.iterArtifacts(env.iter, { diff: 'p', eval_output: {}, files_changed: [] }),
          ];
        }
        if (env.type === 'review_request') {
          return [Msg.reviewVerdict(env.iter, { decision: 'advance', metric: null, audit_notes: 'ok' })];
        }
        if (env.type === 'iter_done' && env.iter < LAST) {
          return [Msg.directive(env.iter + 1, { goal: 'g', constraints: [], success_criteria: [], max_attempts: 1 })];
        }
        return [];
      },
    };
    const { runner } = makeRunner(dispatcher, [], { maxDispatchDepth: 8 });
    await runner.start();
    const done: number[] = [];
    runner.on('iter_done', (p: { iter: number }) => done.push(p.iter));
    await runner.chat('go');
    expect(done).toEqual([0, 1, 2, 3, 4]);
    expect(runner.state.iter).toBe(LAST + 1);
  });

  it('still stops a ping-pong that makes no progress', async () => {
    // Coder and Planner bounce acks and directives forever without a verdict.
    const dispatcher: AgentDispatcher = {
      async deliver(env) {
        if (env.type === 'chat' || env.type === 'directive_ack') {
          return [Msg.directive(env.iter, { goal: 'g', constraints: [], success_criteria: [], max_attempts: 1 })];
        }
        if (env.type === 'directive') return [Msg.directiveAck(env.iter, { understood: true })];
        return [];
      },
    };
    const { runner } = makeRunner(dispatcher, [], { maxDispatchDepth: 8 });
    await runner.start();
    await expect(runner.chat('go')).rejects.toThrow(/dispatch depth exceeded 8/);
  });

  it('drains a full iter: chat → directive → ack → artifacts → verdict → iter_done', async () => {
    const observed: string[] = [];

    const dispatcher: AgentDispatcher = {
      async deliver(env) {
        observed.push(`${env.from}->${env.to}:${env.type}`);
        // Planner receives chat → emits directive to coder.
        if (env.type === 'chat') {
          return [Msg.directive(env.iter, { goal: 'fix', constraints: [], success_criteria: [], max_attempts: 1 })];
        }
        // Coder receives directive → ack + artifacts.
        if (env.type === 'directive') {
          return [
            Msg.directiveAck(env.iter, { understood: true }),
            Msg.iterArtifacts(env.iter, { diff: 'patch', eval_output: { metric: 0.9 }, files_changed: ['a.py'] }),
          ];
        }
        // Reviewer receives review_request → verdict.
        if (env.type === 'review_request') {
          return [Msg.reviewVerdict(env.iter, { decision: 'advance', metric: 0.9, audit_notes: 'ok' })];
        }
        // Planner receives directive_ack and iter_done → no reply (terminal).
        return [];
      },
    };

    const { runner } = makeRunner(dispatcher);
    await runner.start();

    let iterDoneEvent: { iter: number; verdict: string; metric: number | null } | null = null;
    runner.on('iter_done', (p) => (iterDoneEvent = p));

    await runner.chat('do the thing');

    // Sequence we expect to have observed at the dispatcher boundary:
    expect(observed).toEqual([
      'user->planner:chat',
      'planner->coder:directive',
      'coder->planner:directive_ack',
      'runner->reviewer:review_request',
      'runner->planner:iter_done',
    ]);
    expect(iterDoneEvent).toEqual({ iter: 0, verdict: 'advance', metric: 0.9 });
  });

  it('terminate halts further dispatch', async () => {
    const dispatcher: AgentDispatcher = {
      async deliver() {
        return [];
      },
    };
    const { runner } = makeRunner(dispatcher);
    await runner.start();

    let terminatedReason: string | null = null;
    runner.on('terminated', (r) => (terminatedReason = r));

    await runner.send(Msg.terminate(0, { reason: 'user-request' }));
    expect(terminatedReason).toBe('user-request');
    expect(runner.state.status).toBe('terminated');
  });

  it('drops all further messages once terminated (final-state contract)', async () => {
    const delivered: string[] = [];
    const dispatcher: AgentDispatcher = {
      async deliver(env) {
        delivered.push(env.type);
        return [];
      },
    };
    const { runner } = makeRunner(dispatcher);
    await runner.start();

    await runner.send(Msg.terminate(0, { reason: 'done' }));
    // A chat after terminate must never reach the dispatcher.
    await runner.chat('should be ignored');
    expect(delivered).toEqual([]);
    expect(runner.state.status).toBe('terminated');
  });

  it('pause/resume flips status', async () => {
    const dispatcher: AgentDispatcher = {
      async deliver() {
        return [];
      },
    };
    const { runner } = makeRunner(dispatcher);
    await runner.start();
    runner.markSubagentsSpawned();
    expect(runner.state.status).toBe('running');

    await runner.send(Msg.pause(0, { reason: 'user-pause' }));
    expect(runner.state.status).toBe('paused');

    await runner.send(Msg.resume(0));
    expect(runner.state.status).toBe('running');
  });

  it('push_user dedups identical events within 5 min', async () => {
    const dispatcher: AgentDispatcher = {
      async deliver(env) {
        if (env.type === 'chat') {
          return [
            Msg.pushUser(0, { level: 'info', summary: 'hello', channel: 'auto' }),
            Msg.pushUser(0, { level: 'info', summary: 'hello', channel: 'auto' }), // dup
            Msg.pushUser(0, { level: 'info', summary: 'different', channel: 'auto' }),
          ];
        }
        return [];
      },
    };
    const { runner, pushes } = makeRunner(dispatcher);
    await runner.start();
    await runner.chat('go');
    expect(pushes).toEqual([
      { level: 'info', summary: 'hello' },
      { level: 'info', summary: 'different' },
    ]);
    expect(runner.state.push_log_count).toBe(2);
  });

  it('two consecutive holds trigger reviewer-reject policy push', async () => {
    let iterCount = 0;
    const dispatcher: AgentDispatcher = {
      async deliver(env) {
        if (env.type === 'chat' || env.type === 'iter_done') {
          iterCount++;
          if (iterCount > 2) return []; // bail after 2 iters
          return [Msg.directive(iterCount, { goal: 'g', constraints: [], success_criteria: [], max_attempts: 1 })];
        }
        if (env.type === 'directive') {
          return [Msg.iterArtifacts(env.iter, { diff: 'p', eval_output: {}, files_changed: [] })];
        }
        if (env.type === 'review_request') {
          return [Msg.reviewVerdict(env.iter, { decision: 'hold', metric: null, audit_notes: 'gate fail' })];
        }
        return [];
      },
    };
    const { runner, pushes } = makeRunner(dispatcher);
    await runner.start();
    await runner.chat('start');
    // After 2 holds, on_reviewer_reject_2 should fire.
    const rejectPush = pushes.find((p) => p.summary.includes('on_reviewer_reject_2'));
    expect(rejectPush).toBeDefined();
  });

  it('state.iter advances after each iter_done', async () => {
    let directiveCount = 0;
    const dispatcher: AgentDispatcher = {
      async deliver(env) {
        if (env.type === 'chat' || env.type === 'iter_done') {
          if (directiveCount >= 2) return [];
          // Mock Planner picks the next iter by advancing past the iter_done's
          // iter (matches the production dispatcher's iter-bump logic).
          const nextIter = env.type === 'iter_done' ? env.iter + 1 : 0;
          directiveCount += 1;
          return [Msg.directive(nextIter, { goal: 'g', constraints: [], success_criteria: [], max_attempts: 1 })];
        }
        if (env.type === 'directive') {
          return [Msg.iterArtifacts(env.iter, { diff: '', eval_output: {}, files_changed: [] })];
        }
        if (env.type === 'review_request') {
          return [Msg.reviewVerdict(env.iter, { decision: 'advance', metric: 0.5, audit_notes: 'ok' })];
        }
        return [];
      },
    };
    const { runner } = makeRunner(dispatcher);
    await runner.start();
    expect(runner.state.iter).toBe(0);
    await runner.chat('go');
    // After two iters of advance verdicts, state.iter should have advanced
    // from 0 → 1 → 2.
    expect(runner.state.iter).toBe(2);
    runner.stop();
  });

  it('pause parks agent-bound messages and resume replays them in order', async () => {
    const delivered: string[] = [];
    const dispatcher: AgentDispatcher = {
      async deliver(env) {
        delivered.push(env.type);
        return [];
      },
    };
    const { runner } = makeRunner(dispatcher);
    await runner.start();
    runner.markSubagentsSpawned();

    await runner.send(Msg.pause(0, { reason: 'manual' }));
    expect(runner.state.status).toBe('paused');

    // While paused, agent-bound messages park.
    await runner.send(Msg.directive(0, { goal: 'g', constraints: [], success_criteria: [], max_attempts: 1 }));
    expect(delivered).toEqual([]);

    // Resume: parked messages drain in arrival order.
    await runner.send(Msg.resume(0));
    expect(runner.state.status).toBe('running');
    expect(delivered).toEqual(['directive']);
    runner.stop();
  });

  it('phase_error trips circuit after threshold (default 3) → auto-terminate', async () => {
    const dispatcher: AgentDispatcher = {
      async deliver() {
        return [];
      },
    };
    const { runner, pushes } = makeRunner(dispatcher, [], { phaseErrorCircuit: 3 });
    await runner.start();

    let terminatedReason: string | null = null;
    runner.on('terminated', (r) => (terminatedReason = r));

    for (let i = 0; i < 3; i++) {
      await runner.send(Msg.phaseError(0, { agent: 'coder', phase: 'send', error: `boom ${i}` }));
    }
    expect(runner.state.status).toBe('terminated');
    expect(terminatedReason).toBe('phase_error_circuit');
    expect(runner.state.consecutive_phase_errors).toBe(3);
    // A decision-level push should be emitted before terminate.
    const decisionPush = pushes.find((p) => p.level === 'decision' && p.summary.includes('phase-error circuit'));
    expect(decisionPush).toBeDefined();
    // An on_phase_error policy push fires for each error too.
    const errorPushes = pushes.filter((p) => p.summary.includes('on_phase_error'));
    expect(errorPushes.length).toBeGreaterThanOrEqual(1); // dedup may collapse to 1
    runner.stop();
  });

  it('successful iter_done resets consecutive_phase_errors', async () => {
    const dispatcher: AgentDispatcher = {
      async deliver() {
        return [];
      },
    };
    const { runner } = makeRunner(dispatcher, [], { phaseErrorCircuit: 5 });
    await runner.start();

    await runner.send(Msg.phaseError(0, { agent: 'coder', phase: 'send', error: 'x' }));
    expect(runner.state.consecutive_phase_errors).toBe(1);

    // Drive an advance verdict through the runner inbox.
    await runner.send(Msg.iterArtifacts(0, { diff: '', eval_output: {}, files_changed: [] }));
    await runner.send(Msg.reviewVerdict(0, { decision: 'advance', metric: 0.7, audit_notes: 'ok' }));
    expect(runner.state.consecutive_phase_errors).toBe(0);
    expect(runner.state.recent_phase_errors).toEqual([]);
    runner.stop();
  });

  it('prior_metrics accumulates from verdict metrics across iters', async () => {
    const requests: Array<number[]> = [];
    const dispatcher: AgentDispatcher = {
      async deliver(env) {
        if (env.type === 'review_request') {
          requests.push([...(env.payload.prior_metrics ?? [])]);
          return [];
        }
        return [];
      },
    };
    const { runner } = makeRunner(dispatcher);
    await runner.start();

    // Iter 0 verdict (metric 0.1)
    await runner.send(Msg.iterArtifacts(0, { diff: '', eval_output: {}, files_changed: [] }));
    await runner.send(Msg.reviewVerdict(0, { decision: 'advance', metric: 0.1, audit_notes: '' }));
    // Iter 1 verdict (metric 0.3)
    await runner.send(Msg.iterArtifacts(1, { diff: '', eval_output: {}, files_changed: [] }));
    await runner.send(Msg.reviewVerdict(1, { decision: 'advance', metric: 0.3, audit_notes: '' }));
    // Iter 2 review_request should observe both prior metrics.
    await runner.send(Msg.iterArtifacts(2, { diff: '', eval_output: {}, files_changed: [] }));

    expect(requests).toHaveLength(3);
    expect(requests[0]).toEqual([]); // before any verdict
    expect(requests[1]).toEqual([0.1]); // after iter 0
    expect(requests[2]).toEqual([0.1, 0.3]); // after iter 1
    runner.stop();
  });

  it('stall detector fires on_stall_30min when idle past stallMs', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const dispatcher: AgentDispatcher = {
      async deliver() {
        return [];
      },
    };
    const { runner, pushes } = makeRunner(dispatcher, [], {
      stallMs: 1000,
      stallCheckIntervalMs: 100,
    });
    await runner.start();
    runner.markSubagentsSpawned();
    // Advance fake clock past stallMs so the interval observes a stalled run.
    await vi.advanceTimersByTimeAsync(1500);
    // Flush queued microtasks (firePolicyPush is async).
    await vi.advanceTimersByTimeAsync(0);
    const stallPush = pushes.find((p) => p.summary.includes('on_stall_30min'));
    expect(stallPush).toBeDefined();
    runner.stop();
    vi.useRealTimers();
  });

  it('pushes a stall once while a long Coder turn runs, and the turn after it still goes on', async () => {
    vi.useFakeTimers();
    const delivered: string[] = [];
    const { runner, pushes } = makeRunner(
      {
        async deliver(env) {
          delivered.push(env.type);
          if (env.type !== 'directive') return [];
          await new Promise((r) => setTimeout(r, 10_000));
          return [Msg.iterArtifacts(env.iter, { diff: '', eval_output: {}, files_changed: [] })];
        },
      },
      [],
      { stallMs: 1000, stallCheckIntervalMs: 100, maxDispatchDepth: 8 },
    );
    await runner.start();
    runner.markSubagentsSpawned();
    const turn = runner.send(directive(0));
    await vi.advanceTimersByTimeAsync(5_000);
    // Heard during the turn, not after it.
    expect(pushes.filter((p) => p.summary.includes('on_stall_30min'))).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    await turn;
    expect(delivered).toEqual(['directive', 'review_request']);
    runner.stop();
  });

  it('pushes the user when it pauses the run: an expired lease, and a send timeout', async () => {
    vi.useFakeTimers();
    const idle = makeRunner({ deliver: async () => [] }, [], { activityLeaseMs: 60_000, stallMs: 60_000 });
    await idle.runner.start();
    idle.runner.markSubagentsSpawned();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(idle.runner.state.status_reason).toBe('activity_lease_expired');
    expect(idle.pushes).toEqual([{ level: 'warn', summary: 'paused at iter 0: no activity for 1 min' }]);
    idle.runner.stop();

    const details: Array<string | undefined> = [];
    const { runner } = makeRunner(
      {
        deliver: async (env) => [
          Msg.sendTimeout(env.iter, {
            status: 'awaiting_resume',
            dispatch_id: 'dispatch_1',
            agent: 'coder',
            message_id: env.msg_id,
            message_type: env.type,
            iter: env.iter,
            timeout_ms: 600_000,
            error: 'Timeout waiting for response',
          }),
        ],
      },
      [],
      {
        notifyUser: async (level, summary, detail) => {
          details.push(level, summary, detail);
        },
      },
    );
    await runner.start();
    await runner.send(directive(0));
    expect(runner.state.status).toBe('paused');
    expect(details.slice(0, 2)).toEqual(['decision', 'paused at iter 0: the coder turn hit the 10 min send timeout']);
    expect(details[2]).toContain('dispatch_1');
    expect(details[2]).toContain('above 600000');
    runner.stop();
  });

  it('hands a failed Coder turn to the Planner, so the circuit trips with nobody there', async () => {
    const delivered: AnyAutoloopMessage[] = [];
    const { runner, pushes } = makeRunner({
      async deliver(env) {
        delivered.push(env);
        if (env.type === 'directive') {
          return [Msg.phaseError(env.iter, { agent: 'coder', phase: 'git_commit', error: 'hook rejected' })];
        }
        return env.type === 'directive_ack' ? [directive(env.iter)] : [];
      },
    });
    await runner.start();
    await runner.send(directive(0));
    expect(delivered.map((e) => e.type)).toEqual([
      'directive',
      'directive_ack',
      'directive',
      'directive_ack',
      'directive',
    ]);
    const ack = delivered[1];
    expect(ack.type === 'directive_ack' && ack.payload).toMatchObject({
      understood: false,
      clarification: expect.stringMatching(/^coder\/git_commit failed: hook rejected[\s\S]*still uncommitted/),
    });
    expect(runner.state.status_reason).toBe('phase_error_circuit');
    expect(pushes.some((p) => p.summary.includes('phase-error circuit'))).toBe(true);
  });

  it('asks for the review again after a delay when the Reviewer failed, not for new work', async () => {
    vi.useFakeTimers();
    const delivered: string[] = [];
    let reviews = 0;
    const { runner } = makeRunner({
      async deliver(env) {
        delivered.push(env.type);
        if (env.type !== 'review_request') return [];
        return ++reviews === 1
          ? [Msg.phaseError(env.iter, { agent: 'reviewer', phase: 'send', error: 'died' })]
          : [Msg.reviewVerdict(env.iter, { decision: 'advance', metric: 1, audit_notes: 'ok' })];
      },
    });
    await runner.start();
    await runner.send(Msg.iterArtifacts(0, { diff: '', eval_output: {}, files_changed: [] }));
    expect(delivered).toEqual(['review_request']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(delivered).toEqual(['review_request', 'review_request', 'iter_done']);
    expect(runner.state.consecutive_phase_errors).toBe(0);
    runner.stop();
  });

  it('does not ask for the review again once the Planner has sent a directive for the iteration', async () => {
    vi.useFakeTimers();
    const delivered: string[] = [];
    const { runner } = makeRunner({
      async deliver(env) {
        delivered.push(env.type);
        if (env.type === 'chat') return [directive(0)];
        return env.type === 'review_request'
          ? [Msg.phaseError(env.iter, { agent: 'reviewer', phase: 'send', error: 'died' })]
          : [];
      },
    });
    await runner.start();
    await runner.send(Msg.iterArtifacts(0, { diff: '', eval_output: {}, files_changed: [] }));
    await runner.chat('do it another way');
    await vi.advanceTimersByTimeAsync(600_000);
    expect(delivered).toEqual(['review_request', 'chat', 'directive']);
    runner.stop();
  });

  describe('a failed Planner turn', () => {
    const plannerError = (iter: number) =>
      Msg.phaseError(iter, { agent: 'planner', phase: 'send', error: 'API Error: 529' });
    const iterDone = () => Msg.iterDone(0, { iter: 0, verdict: 'advance', metric: 1 });

    it('is given its message again after a delay, as a new dispatch', async () => {
      vi.useFakeTimers();
      const got: AnyAutoloopMessage[] = [];
      const { runner } = makeRunner({
        async deliver(env) {
          got.push(env);
          return got.length === 1 ? [plannerError(env.iter)] : [];
        },
      });
      await runner.start();
      await runner.send(iterDone());
      expect(got).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(got.map((e) => e.type)).toEqual(['iter_done', 'iter_done']);
      expect(got[1].payload).toEqual(got[0].payload);
      // The dispatcher answers a message id it has seen with the first result.
      expect(got[1].msg_id).not.toBe(got[0].msg_id);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(got).toHaveLength(2);
      runner.stop();
    });

    it('trips the circuit when it keeps failing', async () => {
      vi.useFakeTimers();
      const { runner } = makeRunner({ deliver: async (env) => [plannerError(env.iter)] });
      await runner.start();
      await runner.send(iterDone());
      await vi.advanceTimersByTimeAsync(600_000);
      expect(runner.state.status_reason).toBe('phase_error_circuit');
    });

    it('is not repeated once the Planner has sent a directive', async () => {
      vi.useFakeTimers();
      const got: string[] = [];
      const { runner } = makeRunner({
        async deliver(env) {
          got.push(env.type);
          if (env.type === 'iter_done') return [plannerError(env.iter)];
          return env.type === 'chat' ? [directive(1)] : [];
        },
      });
      await runner.start();
      await runner.send(iterDone());
      await runner.chat('go on');
      await vi.advanceTimersByTimeAsync(600_000);
      expect(got).toEqual(['iter_done', 'chat', 'directive']);
      runner.stop();
    });

    it('is the error of the chat it was for, and leaves no unconfirmed notice', async () => {
      const { runner, pushes } = makeRunner({ deliver: async (env) => [plannerError(env.iter)] }, [], {
        persistCheckpoint: () => true,
      });
      await runner.start();
      await expect(runner.sendChat(runner.acceptChat('hello'))).rejects.toThrow('API Error: 529');
      expect(runner.state.unconfirmed_chat).toBeUndefined();
      expect(runner.checkpointInput().inFlightChat).toBeNull();
      expect(runner.state.consecutive_phase_errors).toBe(0);
      expect(pushes).toEqual([]);
      runner.stop();
    });
  });

  describe('activity lease and absolute hard deadline', () => {
    it('pauses an idle run at the activity deadline and emits the expiration exactly once', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const dispatcher: AgentDispatcher = {
        async deliver() {
          return [];
        },
      };
      const { runner } = makeRunner(dispatcher, [], {
        activityLeaseMs: 60_000,
        autoloopHardTimeoutMs: 600_000,
      });
      const timeoutKinds: string[] = [];
      runner.on('timeout', (event: { kind: string }) => timeoutKinds.push(event.kind));

      await runner.start();
      runner.markSubagentsSpawned();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(runner.state.status).toBe('paused');
      expect(runner.state.status_reason).toBe('activity_lease_expired');
      expect(timeoutKinds).toEqual(['activity_lease_expired']);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(timeoutKinds).toEqual(['activity_lease_expired']);
      runner.stop();
    });

    it('renews only for accepted messages and validated forward-progress signals', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const dispatcher: AgentDispatcher = {
        async deliver() {
          return [];
        },
      };
      const { runner } = makeRunner(dispatcher, [], {
        activityLeaseMs: 60_000,
        autoloopHardTimeoutMs: 600_000,
      });
      const timeoutKinds: string[] = [];
      runner.on('timeout', (event: { kind: string }) => timeoutKinds.push(event.kind));

      await runner.start();
      runner.markSubagentsSpawned();
      await vi.advanceTimersByTimeAsync(59_000);
      await runner.chat('validated queue activity');
      await vi.advanceTimersByTimeAsync(59_000);
      expect(runner.recordActivity('agent_progress')).toBe(true);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(runner.recordActivity('lifecycle_transition')).toBe(true);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(runner.recordActivity('checkpoint_persisted')).toBe(true);

      await vi.advanceTimersByTimeAsync(59_999);
      expect(timeoutKinds).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(timeoutKinds).toEqual(['activity_lease_expired']);
      runner.stop();
    });

    it('does not renew for timer checks or runner bookkeeping', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const dispatcher: AgentDispatcher = {
        async deliver() {
          return [];
        },
      };
      const { runner } = makeRunner(dispatcher, [], {
        activityLeaseMs: 60_000,
        autoloopHardTimeoutMs: 600_000,
      });
      const timeoutKinds: string[] = [];
      runner.on('timeout', (event: { kind: string }) => timeoutKinds.push(event.kind));

      await runner.start();
      runner.markSubagentsSpawned();
      await vi.advanceTimersByTimeAsync(59_000);
      expect(runner.recordActivity('timer_check')).toBe(false);
      expect(runner.recordActivity('runner_bookkeeping')).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(timeoutKinds).toEqual(['activity_lease_expired']);
      runner.stop();
    });

    it('enforces the absolute hard deadline despite repeated qualified activity', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const shutdown = vi.fn(async () => undefined);
      const dispatcher: AgentDispatcher = {
        async deliver() {
          return [];
        },
        shutdown,
      };
      const { runner } = makeRunner(dispatcher, [], {
        activityLeaseMs: 60_000,
        autoloopHardTimeoutMs: 600_000,
      });
      const timeoutKinds: string[] = [];
      const terminatedReasons: string[] = [];
      runner.on('timeout', (event: { kind: string }) => timeoutKinds.push(event.kind));
      runner.on('terminated', (reason: string) => terminatedReasons.push(reason));

      await runner.start();
      runner.markSubagentsSpawned();
      for (let elapsed = 50_000; elapsed < 600_000; elapsed += 50_000) {
        await vi.advanceTimersByTimeAsync(50_000);
        expect(runner.recordActivity('agent_progress')).toBe(true);
      }
      expect(timeoutKinds).toEqual([]);

      await vi.advanceTimersByTimeAsync(50_000);
      expect(runner.state.status).toBe('terminated');
      expect(runner.state.status_reason).toBe('hard_timeout_exceeded');
      expect(timeoutKinds).toEqual(['hard_timeout_exceeded']);
      expect(terminatedReasons).toEqual(['hard_timeout_exceeded']);
      expect(shutdown).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('lets the hard deadline win when it coincides with activity-lease expiry', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const shutdown = vi.fn(async () => undefined);
      const dispatcher: AgentDispatcher = {
        async deliver() {
          return [];
        },
        shutdown,
      };
      const { runner } = makeRunner(dispatcher, [], {
        activityLeaseMs: 600_000,
        autoloopHardTimeoutMs: 600_000,
      });
      const timeoutKinds: string[] = [];
      runner.on('timeout', (event: { kind: string }) => timeoutKinds.push(event.kind));

      await runner.start();
      runner.markSubagentsSpawned();
      await vi.advanceTimersByTimeAsync(600_000);

      expect(runner.state.status).toBe('terminated');
      expect(timeoutKinds).toEqual(['hard_timeout_exceeded']);
      expect(shutdown).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('keeps the hard deadline anchored while dispatcher initialization is pending', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      let finishInit: (() => void) | undefined;
      const shutdown = vi.fn(async () => undefined);
      const dispatcher: AgentDispatcher = {
        init: () =>
          new Promise<void>((resolve) => {
            finishInit = resolve;
          }),
        async deliver() {
          return [];
        },
        shutdown,
      };
      const { runner } = makeRunner(dispatcher, [], {
        activityLeaseMs: 600_000,
        autoloopHardTimeoutMs: 600_000,
      });
      const timeoutKinds: string[] = [];
      runner.on('timeout', (event: { kind: string }) => timeoutKinds.push(event.kind));

      const start = runner.start();
      await vi.advanceTimersByTimeAsync(600_000);
      finishInit?.();
      await start;

      expect(runner.state.status).toBe('terminated');
      expect(timeoutKinds).toEqual(['hard_timeout_exceeded']);
      expect(shutdown).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('operator stop clears lifecycle timers before they can emit late timeouts', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const shutdown = vi.fn(async () => undefined);
      const dispatcher: AgentDispatcher = {
        async deliver() {
          return [];
        },
        shutdown,
      };
      const { runner } = makeRunner(dispatcher, [], {
        activityLeaseMs: 60_000,
        autoloopHardTimeoutMs: 600_000,
      });
      const timeoutKinds: string[] = [];
      runner.on('timeout', (event: { kind: string }) => timeoutKinds.push(event.kind));

      await runner.start();
      runner.markSubagentsSpawned();
      expect(vi.getTimerCount()).toBeGreaterThan(1);
      runner.stop();
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(700_000);
      expect(timeoutKinds).toEqual([]);
      expect(runner.state.status).toBe('running');
      expect(shutdown).not.toHaveBeenCalled();
    });

    it('termination clears lifecycle timers and shuts down only once', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const shutdown = vi.fn(async () => undefined);
      const dispatcher: AgentDispatcher = {
        async deliver() {
          return [];
        },
        shutdown,
      };
      const { runner } = makeRunner(dispatcher, [], {
        activityLeaseMs: 60_000,
        autoloopHardTimeoutMs: 600_000,
      });
      const timeoutKinds: string[] = [];
      runner.on('timeout', (event: { kind: string }) => timeoutKinds.push(event.kind));

      await runner.start();
      runner.markSubagentsSpawned();
      expect(vi.getTimerCount()).toBeGreaterThan(1);
      await runner.send(Msg.terminate(0, { reason: 'operator-stop' }));
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(700_000);
      expect(timeoutKinds).toEqual([]);
      expect(runner.state.status).toBe('terminated');
      expect(shutdown).toHaveBeenCalledTimes(1);
    });
  });

  it('rejects invalid envelopes via validateMessage', async () => {
    const dispatcher: AgentDispatcher = {
      async deliver() {
        return [];
      },
    };
    const { runner } = makeRunner(dispatcher);
    await runner.start();
    const bogus = {
      msg_id: 'x',
      iter: 0,
      from: 'reviewer',
      to: 'coder',
      type: 'directive',
      ts: new Date().toISOString(),
      payload: { goal: 'x', constraints: [], success_criteria: [], max_attempts: 1 },
    } as AnyAutoloopMessage;
    await expect(runner.send(bogus)).rejects.toThrow(AutoloopRoutingError);
  });
});
