/**
 * PersistentClaudeSession.liveSpend: what the turn in flight has spent so far,
 * from the usage its requests report on the stream (the CLI's own figure comes
 * only with the result), subagents' requests included. The CLI is a mock
 * process fed stream-json lines.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import type { SessionConfig, StreamEvent } from '../types.js';

class MockProcess extends EventEmitter {
  // A pid no process can have: stopping the session signals the pid's process group on this machine.
  pid = 2_147_483_647;
  killed = false;
  exitCode: number | null = null;
  stdin = {
    write: vi.fn((line: string) => {
      const msg = JSON.parse(String(line).trim()) as { type?: string; request_id?: string };
      if (msg.type === 'control_request') {
        const reply = { type: 'control_response', response: { subtype: 'success', request_id: msg.request_id } };
        queueMicrotask(() => this.stdout.emit('data', Buffer.from(JSON.stringify(reply) + '\n')));
      }
      return true;
    }),
    end: vi.fn(),
    on: vi.fn(),
  };
  stdout = Object.assign(new EventEmitter(), {
    resume: vi.fn(),
    pause: vi.fn(),
    setEncoding: vi.fn(),
    destroy: vi.fn(),
  });
  stderr = Object.assign(new EventEmitter(), {
    resume: vi.fn(),
    pause: vi.fn(),
    setEncoding: vi.fn(),
    destroy: vi.fn(),
  });
  unref = vi.fn();
  kill(signal?: string) {
    this.killed = true;
    this.emit('close', signal === 'SIGKILL' ? 137 : 143);
  }
}

let mockProc: MockProcess;
vi.mock('../engine-spawn.js', () => ({
  spawnEngine: vi.fn(() => {
    mockProc = new MockProcess();
    return mockProc;
  }),
}));

const { PersistentClaudeSession } = await import('../persistent-session.js');
const { getModelPricing } = await import('../models.js');

const config = (overrides: Partial<SessionConfig> = {}): SessionConfig => ({
  name: 'live-claude',
  cwd: '/tmp/test',
  permissionMode: 'acceptEdits',
  model: 'claude-sonnet-4-6',
  ...overrides,
});

const emit = (event: Record<string, unknown>) =>
  mockProc.stdout.emit('data', Buffer.from(JSON.stringify(event) + '\n'));

/** USD for tokens at a model's registry rates, cache writes at the 5-minute premium. */
function usd(model: string, t: { in?: number; out?: number; cacheRead?: number; cacheCreate?: number }): number {
  const p = getModelPricing(model);
  return (
    ((t.in ?? 0) * p.input +
      (t.cacheCreate ?? 0) * p.input * 1.25 +
      (t.cacheRead ?? 0) * (p.cached ?? 0) +
      (t.out ?? 0) * p.output) /
    1_000_000
  );
}

describe('PersistentClaudeSession.liveSpend', () => {
  let session: InstanceType<typeof PersistentClaudeSession>;

  beforeEach(async () => {
    vi.useFakeTimers();
    session = new PersistentClaudeSession(config());
    const started = session.start();
    emit({ type: 'system', subtype: 'init', session_id: 'sess_live' } as unknown as StreamEvent);
    await started;
  });

  afterEach(() => {
    session.stop();
    vi.useRealTimers();
  });

  it('is undefined while no turn runs', () => {
    expect(session.liveSpend()).toBeUndefined();
  });

  it("prices each request of the turn once, as it streams, and a subagent's at its own model", async () => {
    const waiting = session.send('go', { waitForComplete: true, timeout: 60_000 });
    expect(session.liveSpend()).toBe(0);

    // The conversation's first request: its start, then the running usage of the message.
    emit({
      type: 'stream_event',
      event: {
        type: 'message_start',
        message: {
          id: 'msg_1',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 1_000, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 2_000 },
        },
      },
    });
    emit({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 200 } } });
    const first = usd('claude-sonnet-4-6', { in: 1_000, cacheRead: 10_000, cacheCreate: 2_000, out: 200 });
    expect(session.liveSpend()).toBeCloseTo(first, 10);

    // The same message again as `assistant` events, one per content block: counted once.
    const assistant = {
      type: 'assistant',
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'Delegating.' }],
        usage: {
          input_tokens: 1_000,
          cache_read_input_tokens: 10_000,
          cache_creation_input_tokens: 2_000,
          output_tokens: 300,
        },
      },
    };
    emit(assistant);
    emit(assistant);
    const firstDone = usd('claude-sonnet-4-6', { in: 1_000, cacheRead: 10_000, cacheCreate: 2_000, out: 300 });
    expect(session.liveSpend()).toBeCloseTo(firstDone, 10);

    // A subagent's request, on a model of its own.
    emit({
      type: 'assistant',
      parent_tool_use_id: 'toolu_task',
      message: {
        id: 'msg_sub',
        model: 'claude-haiku-4-5',
        content: [{ type: 'text', text: 'Found it.' }],
        usage: { input_tokens: 50_000, output_tokens: 1_000 },
      },
    });
    const sub = usd('claude-haiku-4-5', { in: 50_000, out: 1_000 });
    expect(session.liveSpend()).toBeCloseTo(firstDone + sub, 10);

    // A subagent's stream runs beside the conversation's: each delta is its own message's.
    emit({
      type: 'stream_event',
      parent_tool_use_id: 'toolu_task',
      event: {
        type: 'message_start',
        message: { id: 'msg_sub2', model: 'claude-haiku-4-5', usage: { input_tokens: 100 } },
      },
    });
    emit({
      type: 'stream_event',
      event: {
        type: 'message_start',
        message: { id: 'msg_2', model: 'claude-sonnet-4-6', usage: { input_tokens: 10 } },
      },
    });
    emit({
      type: 'stream_event',
      parent_tool_use_id: 'toolu_task',
      event: { type: 'message_delta', usage: { output_tokens: 40 } },
    });
    emit({ type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 7 } } });
    const more = usd('claude-haiku-4-5', { in: 100, out: 40 }) + usd('claude-sonnet-4-6', { in: 10, out: 7 });
    expect(session.liveSpend()).toBeCloseTo(firstDone + sub + more, 10);

    // The result ends the turn: what it spent is the CLI's figure now.
    emit({ type: 'result', subtype: 'success', result: 'done', total_cost_usd: 0.5 });
    await waiting;
    expect(session.liveSpend()).toBeUndefined();
    expect(session.stats.costUsd).toBeCloseTo(0.5, 10);
  });

  it("prices a model the registry does not know at the session's model", async () => {
    const waiting = session.send('go', { waitForComplete: true, timeout: 60_000 });
    emit({
      type: 'assistant',
      message: { id: 'msg_x', model: 'some-gateway-model', content: [], usage: { input_tokens: 1_000_000 } },
    });
    expect(session.liveSpend()).toBeCloseTo(usd('claude-sonnet-4-6', { in: 1_000_000 }), 10);
    emit({ type: 'result', subtype: 'success', result: 'done' });
    await waiting;
  });

  it('counts the requests of background work a turn left running, between turns, until a result lands', async () => {
    const waiting = session.send('go', { waitForComplete: true, timeout: 60_000 });
    // The turn launches a background sub-agent and ends.
    emit({
      type: 'user',
      parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_bg', content: 'launched' }] },
      tool_use_result: { status: 'async_launched', isAsync: true, agentId: 'a1', description: 'd' },
    });
    emit({ type: 'result', subtype: 'success', result: 'launched it', total_cost_usd: 0.2 });
    await waiting;
    expect(session.turnRunning).toBe(false);
    expect(session.pendingBackground()).toBe(1);
    expect(session.liveSpend()).toBe(0);

    // The sub-agent works on with no turn open: its requests are what the work has spent so far.
    emit({
      type: 'stream_event',
      parent_tool_use_id: 'tu_bg',
      event: {
        type: 'message_start',
        message: { id: 'msg_bg1', model: 'claude-haiku-4-5', usage: { input_tokens: 40_000 } },
      },
    });
    emit({
      type: 'stream_event',
      parent_tool_use_id: 'tu_bg',
      event: { type: 'message_delta', usage: { output_tokens: 2_000 } },
    });
    expect(session.turnRunning).toBe(false);
    expect(session.liveSpend()).toBeCloseTo(usd('claude-haiku-4-5', { in: 40_000, out: 2_000 }), 10);

    // The turn that reports it lands the spend, and the work is no longer pending: nothing is live.
    emit({ type: 'system', subtype: 'task_notification', task_id: 'a1', tool_use_id: 'tu_bg', status: 'completed' });
    emit({ type: 'system', subtype: 'init', session_id: 'sess_live' });
    emit({
      type: 'assistant',
      message: { id: 'msg_rep', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'report' }] },
    });
    emit({ type: 'result', subtype: 'success', result: 'report', total_cost_usd: 0.6 });
    expect(session.pendingBackground()).toBe(0);
    expect(session.liveSpend()).toBeUndefined();
  });

  it('starts each turn from nothing, a turn that died before its result included', async () => {
    const first = session.send('one');
    expect(first).toBeDefined();
    emit({
      type: 'assistant',
      message: { id: 'msg_a', model: 'claude-sonnet-4-6', content: [], usage: { input_tokens: 1_000_000 } },
    });
    expect(session.liveSpend()).toBeGreaterThan(0);
    // The next send begins a new turn: the abandoned one's requests are not its.
    const second = session.send('two', { waitForComplete: true, timeout: 60_000 });
    expect(session.liveSpend()).toBe(0);
    emit({ type: 'result', subtype: 'success', result: 'done' });
    emit({ type: 'result', subtype: 'success', result: 'done' });
    await second;
  });

  const streams = (id: string, input: number, output: number) => {
    emit({
      type: 'stream_event',
      event: { type: 'message_start', message: { id, model: 'claude-sonnet-4-6', usage: { input_tokens: input } } },
    });
    emit({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { input_tokens: input, output_tokens: output } },
    });
  };
  const result = (input: number, output: number, total: number) =>
    emit({
      type: 'result',
      subtype: 'success',
      result: 'r',
      usage: { input_tokens: input, output_tokens: output },
      total_cost_usd: total,
    });

  it('counts a turn the CLI started once when a send comes before its result, and keeps its spend', async () => {
    result(0, 0, 0.1);
    emit({ type: 'system', subtype: 'init', session_id: 'sess_live' });
    streams('msg_e', 1_000, 500);
    // The caps measure a send from what the session has spent so far.
    expect(session.stats.costUsd).toBeCloseTo(0.1 + usd('claude-sonnet-4-6', { in: 1_000, out: 500 }), 10);
    await session.send('next');
    expect(session.liveSpend()).toBe(0);
    result(1_000, 500, 0.2);
    expect(session.stats).toMatchObject({ tokensIn: 1_000, tokensOut: 500 });
    expect(session.stats.costUsd).toBeCloseTo(0.2, 10);
  });

  it('prices turns that timed out until a total takes their place, and keeps that when the process ends', async () => {
    result(5, 5, 0.01);
    const each = usd('claude-sonnet-4-6', { in: 100_000, out: 50_000 });
    const sub = usd('claude-haiku-4-5', { in: 50_000 });
    for (const [n, id] of ['msg_1', 'msg_2'].entries()) {
      const waiting = expect(session.send('go', { waitForComplete: true, timeout: 1_000 })).rejects.toThrow(/Timeout/);
      expect(session.liveSpend()).toBe(0);
      streams(id, 100_000, 50_000);
      emit({
        type: 'assistant',
        parent_tool_use_id: 'toolu_task',
        message: { id: `${id}_sub`, model: 'claude-haiku-4-5', content: [], usage: { input_tokens: 50_000 } },
      });
      expect(session.liveSpend()).toBeCloseTo(each + sub, 10);
      await vi.advanceTimersByTimeAsync(1_000);
      await waiting;
      expect(session.stats.costUsd).toBeCloseTo(0.01 + (n + 1) * (each + sub), 10);
    }
    // The first turn's result, late: its total stands for everything spent up to it.
    result(100_000, 50_000, 5);
    expect(session.stats.costUsd).toBeCloseTo(5, 10);
    streams('msg_3', 1_000, 0);
    session.stop();
    expect(session.stats.costUsd).toBeCloseTo(5 + usd('claude-sonnet-4-6', { in: 1_000 }), 10);
  });

  it("bills a proxied turn's request once when its send timed out before the request ended", async () => {
    vi.stubEnv('CLAWO_CLAUDE_GATEWAY', '1');
    try {
      session.stop();
      session = new PersistentClaudeSession(config({ model: 'gpt-5.5' }));
      const started = session.start();
      emit({ type: 'system', subtype: 'init', session_id: 'sess_gw' });
      await started;
      const sub = usd('gpt-5.5', { in: 50_000 });
      const waiting = expect(session.send('go', { waitForComplete: true, timeout: 1_000 })).rejects.toThrow(/Timeout/);
      emit({
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'msg_1', model: 'gpt-5.5', usage: { input_tokens: 200_000 } } },
      });
      emit({
        type: 'assistant',
        parent_tool_use_id: 'toolu_task',
        message: { id: 'msg_sub', model: 'gpt-5.5', content: [], usage: { input_tokens: 50_000 } },
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await waiting;
      expect(session.stats.costUsd).toBeCloseTo(usd('gpt-5.5', { in: 200_000 }) + sub, 10);
      emit({
        type: 'stream_event',
        event: { type: 'message_delta', usage: { input_tokens: 200_000, output_tokens: 1_000 } },
      });
      const whole = usd('gpt-5.5', { in: 200_000, out: 1_000 }) + sub;
      expect(session.stats.costUsd).toBeCloseTo(whole, 10);
      result(200_000, 1_000, 9);
      expect(session.stats.costUsd).toBeCloseTo(whole, 10);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
