/**
 * Unit tests for the Fanout runner. Uses a fake SessionManagerLike that records
 * startSession/sendMessage/stopSession calls and returns canned outputs, so the
 * tests assert parallel execution, per-agent failure isolation, synthesis, and
 * session cleanup without spawning any real engine.
 */

import { describe, it, expect, vi } from 'vitest';
import { Fanout, type FanoutConfig } from '../fanout.js';

function makeManager(
  opts: {
    outputs?: Record<string, string>;
    fail?: Set<string>;
  } = {},
) {
  const started: string[] = [];
  const startedConfigs: Array<Record<string, unknown>> = [];
  const stopped: string[] = [];
  const sent: Array<{ name: string; message: string }> = [];
  const manager = {
    startSession: vi.fn(async (config: { name?: string } & Record<string, unknown>) => {
      started.push(config.name!);
      startedConfigs.push(config);
      return { name: config.name } as never;
    }),
    sendMessage: vi.fn(async (name: string, message: string) => {
      sent.push({ name, message });
      const agent = name.split('-').pop()!;
      if (opts.fail?.has(agent)) throw new Error(`boom:${agent}`);
      // A turn-level failure is REPORTED, not thrown — see SessionManager.
      if (opts.returnsError?.has(agent)) {
        return { output: `upstream said no (${agent})`, error: `turn failed: ${agent}`, events: [] } as never;
      }
      return { output: opts.outputs?.[agent] ?? `out:${agent}`, events: [] } as never;
    }),
    stopSession: vi.fn(async (name: string) => {
      stopped.push(name);
    }),
  };
  return { manager, started, startedConfigs, stopped, sent };
}

const baseConfig = (agents: FanoutConfig['agents'], extra: Partial<FanoutConfig> = {}): FanoutConfig => ({
  task: 'do the thing',
  projectDir: '/tmp/proj',
  agents,
  ...extra,
});

describe('Fanout', () => {
  it('runs all agents in parallel and collects their outputs', async () => {
    const { manager, started, stopped } = makeManager({ outputs: { a: 'A', b: 'B' } });
    const fan = new Fanout(
      baseConfig([
        { name: 'a', engine: 'claude' },
        { name: 'b', engine: 'codex' },
      ]),
      manager,
    );
    const session = await fan.run();

    expect(session.status).toBe('done');
    expect(session.results).toHaveLength(2);
    expect(session.results.map((r) => r.output).sort()).toEqual(['A', 'B']);
    expect(session.results.every((r) => r.ok)).toBe(true);
    // Each agent's session was started and stopped.
    expect(started).toHaveLength(2);
    expect(stopped).toHaveLength(2);
  });

  it('sets no step limit of its own, and passes on the one it is given', async () => {
    for (const maxTurnsPerAgent of [undefined, 12]) {
      const { manager, startedConfigs } = makeManager();
      const agents = [{ name: 'a', engine: 'claude' as const }];
      await new Fanout({ ...baseConfig(agents), ...(maxTurnsPerAgent ? { maxTurnsPerAgent } : {}) }, manager).run();
      expect(startedConfigs[0].maxTurns).toBe(maxTurnsPerAgent);
    }
  });

  it('starts each agent in its own cwd when one is given, and reports it', async () => {
    const { manager, startedConfigs } = makeManager();
    const fan = new Fanout(
      baseConfig([
        { name: 'a', engine: 'claude', cwd: '/tmp/proj-copies/a' },
        { name: 'b', engine: 'codex', cwd: 'copies/b' },
        { name: 'c', engine: 'claude' },
      ]),
      manager,
    );
    const session = await fan.run();
    const cwdOf = (n: string) => startedConfigs.find((c) => String(c.name).endsWith(`-${n}`))!.cwd;
    expect(cwdOf('a')).toBe('/tmp/proj-copies/a');
    // Relative to the fan-out's own directory.
    expect(cwdOf('b')).toBe('/tmp/proj/copies/b');
    expect(cwdOf('c')).toBe('/tmp/proj');
    const byAgent = Object.fromEntries(session.results.map((r) => [r.agent, r.cwd]));
    expect(byAgent).toEqual({ a: '/tmp/proj-copies/a', b: '/tmp/proj/copies/b', c: '/tmp/proj' });
  });

  it('fails only the agent whose cwd is unsafe', async () => {
    const { manager, started } = makeManager();
    const fan = new Fanout(
      baseConfig([
        { name: 'a', engine: 'claude', cwd: '/' },
        { name: 'b', engine: 'claude' },
      ]),
      manager,
    );
    const session = await fan.run();
    const a = session.results.find((r) => r.agent === 'a')!;
    expect(a.ok).toBe(false);
    expect(a.error).toMatch(/Unsafe working directory/);
    expect(session.results.find((r) => r.agent === 'b')!.ok).toBe(true);
    expect(started.some((n) => n.endsWith('-a'))).toBe(false);
  });

  it('composes persona instructions before the shared task', async () => {
    const { manager, sent } = makeManager();
    const fan = new Fanout(baseConfig([{ name: 'a', persona: 'ROLE INSTRUCTIONS' }]), manager);

    await fan.run();

    expect(sent[0]?.message).toBe('ROLE INSTRUCTIONS\n\n## Shared task\n\ndo the thing');
  });

  it('uses a per-agent prompt override instead of the shared task', async () => {
    const { manager, sent } = makeManager();
    const fan = new Fanout(baseConfig([{ name: 'a', prompt: 'custom prompt' }]), manager);

    await fan.run();

    expect(sent[0]?.message).toBe('custom prompt');
  });

  it('gives prompt precedence when an agent also has a persona', async () => {
    const { manager, sent } = makeManager();
    const fan = new Fanout(baseConfig([{ name: 'a', prompt: 'custom prompt', persona: 'ROLE INSTRUCTIONS' }]), manager);

    await fan.run();

    expect(sent[0]?.message).toBe('custom prompt');
  });

  it('uses the shared task when neither prompt nor persona is provided', async () => {
    const { manager, sent } = makeManager();
    const fan = new Fanout(baseConfig([{ name: 'a' }]), manager);

    await fan.run();

    expect(sent[0]?.message).toBe('do the thing');
  });

  it('passes each agent reasoning effort into its session', async () => {
    const { manager, startedConfigs } = makeManager();
    const fan = new Fanout(
      baseConfig([
        { name: 'a', engine: 'codex', effort: 'ultra' },
        { name: 'b', engine: 'claude', effort: 'low' },
      ]),
      manager,
    );

    await fan.run();

    expect(startedConfigs.find((config) => config.name?.toString().endsWith('-a'))).toMatchObject({ effort: 'ultra' });
    expect(startedConfigs.find((config) => config.name?.toString().endsWith('-b'))).toMatchObject({ effort: 'low' });
  });

  it('omits effort when the agent does not override the session default', async () => {
    const { manager, startedConfigs } = makeManager();
    const fan = new Fanout(baseConfig([{ name: 'a', engine: 'codex' }]), manager);

    await fan.run();

    expect(startedConfigs[0]).not.toHaveProperty('effort');
  });

  it('isolates a single agent failure without failing the batch', async () => {
    const { manager, stopped } = makeManager({ fail: new Set(['b']) });
    const fan = new Fanout(baseConfig([{ name: 'a' }, { name: 'b' }, { name: 'c' }]), manager);
    const session = await fan.run();

    expect(session.status).toBe('done');
    const b = session.results.find((r) => r.agent === 'b')!;
    expect(b.ok).toBe(false);
    expect(b.error).toContain('boom:b');
    expect(session.results.filter((r) => r.ok)).toHaveLength(2);
    // Failed agent's session is still cleaned up.
    expect(stopped).toHaveLength(3);
  });

  it('runs a synthesis pass over successful results when enabled', async () => {
    const { manager, started } = makeManager({ outputs: { a: 'A', b: 'B', synthesis: 'MERGED' } });
    const fan = new Fanout(baseConfig([{ name: 'a' }, { name: 'b' }], { synthesize: true }), manager);
    const session = await fan.run();
    expect(session.synthesis).toBe('MERGED');
    // 2 agents + 1 synthesis session.
    expect(started).toHaveLength(3);
    expect(started.some((n) => n.endsWith('-synthesis'))).toBe(true);
  });

  it('skips synthesis when fewer than two agents succeed', async () => {
    const { manager } = makeManager({ fail: new Set(['b']) });
    const fan = new Fanout(baseConfig([{ name: 'a' }, { name: 'b' }], { synthesize: true }), manager);
    const session = await fan.run();
    expect(session.synthesis).toBeUndefined();
  });

  it('abort() skips synthesis and leaves status aborted', async () => {
    const { manager } = makeManager({ outputs: { a: 'A', b: 'B', synthesis: 'MERGED' } });
    const fan = new Fanout(baseConfig([{ name: 'a' }, { name: 'b' }], { synthesize: true }), manager);
    fan.abort();
    const session = await fan.run();
    expect(session.status).toBe('aborted');
    expect(session.synthesis).toBeUndefined();
  });

  it('records synthesisError (not silent undefined) when the synthesis pass fails', async () => {
    const { manager } = makeManager({ outputs: { a: 'A', b: 'B' }, fail: new Set(['synthesis']) });
    const fan = new Fanout(baseConfig([{ name: 'a' }, { name: 'b' }], { synthesize: true }), manager);
    const session = await fan.run();
    expect(session.synthesis).toBeUndefined();
    expect(session.synthesisError).toContain('boom:synthesis');
  });

  it('waits for the background work an agent’s turn launches: its output is what that work reported', async () => {
    // A session manager whose turn leaves an ultracode workflow running: the send returns the launch
    // reply alone unless the session waits for background work, and stopping the session ends the work.
    const awaits = new Map<string, boolean>();
    const manager = {
      startSession: vi.fn(async (config: { name?: string; awaitBackground?: boolean }) => {
        awaits.set(config.name!, config.awaitBackground === true);
        return { name: config.name } as never;
      }),
      sendMessage: vi.fn(async (name: string) => {
        const launch = 'Workflow launched in the background.';
        return { output: awaits.get(name) ? `${launch}\n\nthe workflow's answer for ${name}` : launch } as never;
      }),
      stopSession: vi.fn(async () => {}),
    };
    const fan = new Fanout(
      baseConfig([{ name: 'a', engine: 'claude', ultracode: true }, { name: 'b' }], { synthesize: true }),
      manager,
    );
    const session = await fan.run();
    const a = session.results.find((r) => r.agent === 'a')!;
    expect(a.ok).toBe(true);
    expect(a.output).toContain("the workflow's answer");
    // The synthesis session is stopped after its send just the same.
    expect(session.synthesis).toContain("the workflow's answer");
    expect([...awaits.values()]).toEqual([true, true, true]);
  });
});

// ─── Success predicate (6.0.0) ──────────────────────────────────────────────

describe('per-agent ok', () => {
  /** A manager that reports the engine's own terminal verdict, like the real one. */
  function makeCountingManager(succeeds: Record<string, boolean>) {
    const stats: Record<string, { turns: number; turnsSucceeded: number }> = {};
    return {
      startSession: vi.fn(async (config: { name?: string }) => {
        stats[config.name!] = { turns: 0, turnsSucceeded: 0 };
        return { name: config.name } as never;
      }),
      sendMessage: vi.fn(async (name: string) => {
        const agent = name.split('-').pop()!;
        stats[name].turns++;
        if (succeeds[agent]) stats[name].turnsSucceeded++;
        return { output: `out:${agent}`, events: [] } as never;
      }),
      stopSession: vi.fn(async () => undefined),
      getStatus: (name: string) => ({ stats: stats[name] }) as never,
    };
  }

  it('records a turn the engine declined to count as succeeded as NOT ok', async () => {
    const manager = makeCountingManager({ alpha: true, beta: false });
    const fanout = new Fanout(baseConfig([{ name: 'alpha' }, { name: 'beta' }]), manager as never);
    const session = await fanout.run();
    expect(session.results.find((r) => r.agent === 'alpha')?.ok).toBe(true);
    // Before 6.0.0 this was an unconditional `true` — the send returned, so it
    // was called a success even though the engine reported the turn as failed.
    expect(session.results.find((r) => r.agent === 'beta')?.ok).toBe(false);
    expect(session.results.find((r) => r.agent === 'beta')?.error).toBeTruthy();
  });

  it('still succeeds when the manager cannot report stats', async () => {
    const { manager } = makeManager();
    const fanout = new Fanout(baseConfig([{ name: 'alpha' }]), manager as never);
    const session = await fanout.run();
    expect(session.results[0].ok).toBe(true);
  });

  it('stamps the ledger with the node kind', async () => {
    const { manager } = makeManager();
    const fanout = new Fanout(baseConfig([{ name: 'alpha' }]), manager as never);
    await fanout.run();
    expect(manager.sendMessage).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ nodeKind: 'fanout' }),
    );
  });
});

// ── A synthesis turn that fails cleanly must not be published as the answer.
//
//    `sendMessage` returns `{error}` for auth loss, an invalid model, or
//    rate-limit exhaustion — it does not throw — so the catch never ran, the
//    error text landed in `session.synthesis`, `synthesisError` stayed
//    undefined and status went to 'done'. A caller checking `synthesisError`
//    (the field's documented purpose) read the error text as the merged answer.
describe('Fanout — synthesis turn reports a returned error', () => {
  it('sets synthesisError and publishes no synthesis when the turn fails', async () => {
    const { manager } = makeManager({ outputs: { a: 'A', b: 'B' }, returnsError: new Set(['synthesis']) });
    const fan = new Fanout(
      baseConfig(
        [
          { name: 'a', engine: 'claude' },
          { name: 'b', engine: 'codex' },
        ],
        { synthesize: true },
      ),
      manager,
    );

    const session = await fan.run();

    expect(session.synthesisError).toBe('turn failed: synthesis');
    expect(session.synthesis).toBeUndefined();
    // The agents themselves succeeded; only the merge failed.
    expect(session.results.every((r) => r.ok)).toBe(true);
  });

  it('still publishes a synthesis when the turn succeeds', async () => {
    const { manager } = makeManager({ outputs: { a: 'A', b: 'B', synthesis: 'MERGED' } });
    const fan = new Fanout(baseConfig([{ name: 'a' }, { name: 'b' }], { synthesize: true }), manager);

    const session = await fan.run();

    expect(session.synthesis).toBe('MERGED');
    expect(session.synthesisError).toBeUndefined();
  });
});

// ── A turn that runs out of time is named as such, and keeps what it wrote.
describe('Fanout agent timeout', () => {
  it('defaults to 30 minutes per agent', async () => {
    const { manager } = makeManager();
    await new Fanout(baseConfig([{ name: 'a' }]), manager as never).run();
    expect(manager.sendMessage).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ timeout: 1_800_000 }),
    );
  });

  it('marks a timed-out turn and keeps the text it had streamed', async () => {
    const manager = {
      startSession: vi.fn(async (config: { name?: string }) => ({ name: config.name }) as never),
      sendMessage: vi.fn(async (_name: string, _message: string, options: { onChunk?: (t: string) => void }) => {
        options.onChunk?.('Finding 1: the deck is ');
        options.onChunk?.('shuffled with Math.random.');
        throw new Error('Timeout waiting for Codex response');
      }),
      stopSession: vi.fn(async () => {}),
    };
    const session = await new Fanout(
      baseConfig([{ name: 'rev' }], { agentTimeoutMs: 120_000 }),
      manager as never,
    ).run();
    const r = session.results[0];
    expect(r).toMatchObject({ ok: false, timedOut: true, output: 'Finding 1: the deck is shuffled with Math.random.' });
    expect(r.error).toMatch(
      /^timed out after 2 min \(agentTimeoutMs 120000\); the output is what the agent had written/,
    );
    // Any other failure keeps its own message and is not called a timeout.
    const { manager: m2 } = makeManager({ fail: new Set(['x']) });
    const other = (await new Fanout(baseConfig([{ name: 'x' }]), m2 as never).run()).results[0];
    expect(other.timedOut).toBeUndefined();
    expect(other.error).toBe('boom:x');
  });
});
