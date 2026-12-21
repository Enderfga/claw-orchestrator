/**
 * SessionManager-level tests for the run ledger and the spend cap.
 *
 * These use a real temp directory for the ledger (no fs mock) so the assertion
 * is on what actually lands on disk — the whole point of the feature is that the
 * record survives the process that wrote it.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  ISession,
  SessionConfig,
  SessionStats,
  SessionSendOptions,
  TurnResult,
  CostBreakdown,
  EffortLevel,
} from '../types.js';
import { readRunLedger } from '../run-ledger.js';
import { BudgetExceededError } from '../budget.js';

// SessionManager resolves its persisted-session registry and PID file from
// os.homedir() at module load, so HOME has to be redirected BEFORE the import
// or these tests write into the developer's real ~/.openclaw state.
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-home-'));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
const { SessionManager } = await import('../session-manager.js');
type SessionManager = InstanceType<typeof SessionManager>;

/** Mock engine whose per-turn cost is scripted by the test. */
class CostingSession extends EventEmitter implements ISession {
  sessionId?: string;
  turns = 0;
  toolCalls = 0;
  costUsd = 0;
  tokensEstimated = false;
  failNext?: string;
  /** USD added by each completed turn. */
  costPerTurn = 0.5;
  /** Engine-side turns per send — claude counts one per tool-result batch. */
  turnsPerSend = 1;
  model = 'mock-model';
  refusalFallbacks = 0;
  lastRefusalFallback: { from: string; to: string; category?: string } | undefined;

  get isReady() {
    return true;
  }
  get isPaused() {
    return false;
  }
  get isBusy() {
    return false;
  }

  async start(): Promise<this> {
    this.sessionId = 'mock-1';
    return this;
  }
  stop(): void {}
  pause(): void {}
  resume(): void {}

  async send(
    message: string | unknown[],
    options?: SessionSendOptions,
  ): Promise<TurnResult | { requestId: number; sent: boolean }> {
    this.turns += this.turnsPerSend;
    this.toolCalls += 2;
    this.costUsd += this.costPerTurn;
    if (this.failNext) {
      const msg = this.failNext;
      this.failNext = undefined;
      throw new Error(msg);
    }
    void options;
    return { text: `ok: ${String(message)}`, event: { type: 'result', result: 'done' } };
  }

  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    return {
      turns: this.turns,
      turnsSucceeded: this.turns / this.turnsPerSend,
      toolCalls: this.toolCalls,
      toolErrors: 0,
      tokensIn: this.turns * 100,
      tokensOut: this.turns * 40,
      cachedTokens: 0,
      costUsd: this.costUsd,
      isReady: true,
      startTime: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
      contextPercent: 1,
      retries: 0,
      tokensEstimated: this.tokensEstimated,
      ...(this.refusalFallbacks
        ? { refusalFallbacks: this.refusalFallbacks, lastRefusalFallback: this.lastRefusalFallback }
        : {}),
      sessionId: this.sessionId,
      uptime: 1,
    };
  }
  getHistory(): Array<{ time: string; type: string; event: unknown }> {
    return [];
  }
  getCost(): CostBreakdown {
    return {
      model: this.model,
      tokensIn: this.turns * 100,
      tokensOut: this.turns * 40,
      cachedTokens: 0,
      pricing: { inputPer1M: 1, outputPer1M: 1, cachedPer1M: 0 },
      breakdown: { inputCost: 0, cachedCost: 0, outputCost: 0 },
      totalUsd: this.costUsd,
    };
  }
  async compact(): Promise<void> {}
  getEffort(): EffortLevel {
    return 'auto';
  }
  setEffort(): void {}
  resolveModel(alias: string): string {
    return alias;
  }
}

let tmpDir: string;
let engines: CostingSession[] = [];
const envKeys = ['CLAWO_RUNS_DIR'] as const;
const savedEnv: Record<string, string | undefined> = {};

function makeManager(): SessionManager {
  const mgr = new SessionManager({
    claudeBin: 'mock-claude',
    maxConcurrentSessions: 5,
    sessionTtlMinutes: 120,
    defaultPermissionMode: 'acceptEdits',
    defaultEffort: 'auto',
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any)._createSession = (_engine: string, _config: SessionConfig): ISession => {
    const s = new CostingSession();
    engines.push(s);
    return s;
  };
  return mgr;
}

beforeEach(() => {
  // A standing forum of each test's own: messages to a session name do not wait for the next test's.
  process.env.CLAWO_STANDING_FORUM = `fm-agents-bg-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-mgr-ledger-'));
  for (const k of envKeys) savedEnv[k] = process.env[k];
  process.env.CLAWO_RUNS_DIR = tmpDir;
  engines = [];
});

afterEach(() => {
  for (const k of envKeys) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k] as string;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

afterAll(() => {
  fs.rmSync(FAKE_HOME, { recursive: true, force: true });
});

describe('run ledger integration', () => {
  it('records one durable row per turn, with per-turn deltas', async () => {
    const mgr = makeManager();
    await mgr.startSession({ name: 'ledger-a', engine: 'codex', cwd: tmpDir });
    await mgr.sendMessage('ledger-a', 'first');
    await mgr.sendMessage('ledger-a', 'second');

    const rows = readRunLedger({ session: 'ledger-a' });
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.turn)).toEqual([1, 2]);
    // Deltas, not cumulative totals — summing a window must not double-count.
    expect(rows.every((r) => r.tokensIn === 100)).toBe(true);
    expect(rows.every((r) => r.costUsd === 0.5)).toBe(true);
    expect(rows.every((r) => r.toolCalls === 2)).toBe(true);
    expect(rows[0].engine).toBe('codex');
    expect(rows[0].cwd).toBe(tmpDir);
    expect(rows.every((r) => r.ok)).toBe(true);
    await mgr.shutdown();
  });

  it("returns each send's own tokens, including a send queued behind another", async () => {
    // The engine's stats are running totals. A caller that reads them around its own sendMessage()
    // charges a queued send for the turn it waited behind; the manager measures inside the chain.
    const mgr = makeManager();
    await mgr.startSession({ name: 'usage-a', engine: 'codex', cwd: tmpDir });

    const results = await Promise.all([mgr.sendMessage('usage-a', 'first'), mgr.sendMessage('usage-a', 'second')]);
    const third = await mgr.sendMessage('usage-a', 'third');

    expect([...results, third].map((r) => r.usage)).toEqual([
      { tokensIn: 100, tokensOut: 40, costUsd: 0.5 },
      { tokensIn: 100, tokensOut: 40, costUsd: 0.5 },
      { tokensIn: 100, tokensOut: 40, costUsd: 0.5 },
    ]);
    await mgr.shutdown();
  });

  it('records a failed turn with ok:false and the error text', async () => {
    const mgr = makeManager();
    await mgr.startSession({ name: 'ledger-fail', engine: 'codex', cwd: tmpDir });
    engines[0].failNext = 'engine exploded';
    await expect(mgr.sendMessage('ledger-fail', 'boom')).rejects.toThrow('engine exploded');

    const rows = readRunLedger({ session: 'ledger-fail' });
    expect(rows).toHaveLength(1);
    expect(rows[0].ok).toBe(false);
    expect(rows[0].error).toContain('engine exploded');
    await mgr.shutdown();
  });

  it('stamps parentRunId so a multi-agent run can be reassembled', async () => {
    const mgr = makeManager();
    await mgr.startSession({ name: 'ledger-child', engine: 'codex', cwd: tmpDir });
    await mgr.sendMessage('ledger-child', 'hi', { parentRunId: 'council-42' });
    expect(readRunLedger({ parent: 'council-42' })).toHaveLength(1);
    await mgr.shutdown();
  });

  it('labels estimated token counts so an estimate is never shown as a measurement', async () => {
    const mgr = makeManager();
    await mgr.startSession({ name: 'ledger-est', engine: 'cursor', cwd: tmpDir });
    engines[0].tokensEstimated = true;
    await mgr.sendMessage('ledger-est', 'hi');
    expect(readRunLedger({ session: 'ledger-est' })[0].tokensEstimated).toBe(true);
    await mgr.shutdown();
  });

  it("indexes rows by send, not by the engine's own turn counter", async () => {
    const mgr = makeManager();
    await mgr.startSession({ name: 'ledger-idx', engine: 'claude', cwd: tmpDir });
    engines[0].turnsPerSend = 4;
    await mgr.sendMessage('ledger-idx', 'first');
    await mgr.sendMessage('ledger-idx', 'second');
    const rows = readRunLedger({ session: 'ledger-idx' });
    expect(rows.map((r) => r.turn)).toEqual([1, 2]);
    expect(rows.every((r) => r.ok)).toBe(true);
    await mgr.shutdown();
  });

  it("does not record getCost()'s 'default' placeholder as the model", async () => {
    const mgr = makeManager();
    await mgr.startSession({ name: 'ledger-nomodel', engine: 'claude', cwd: tmpDir });
    engines[0].model = 'default';
    await mgr.sendMessage('ledger-nomodel', 'hi');
    expect(readRunLedger({ session: 'ledger-nomodel' })[0].model).toBeUndefined();
    engines[0].model = 'claude-haiku-4-5-20251001';
    await mgr.sendMessage('ledger-nomodel', 'again');
    expect(readRunLedger({ session: 'ledger-nomodel' })[1].model).toBe('claude-haiku-4-5-20251001');
    await mgr.shutdown();
  });

  // An alias names a model only through the CLI: `opus[1m]` meant Opus 5 until
  // CLI 2.1.280 and Opus 5.5 after. The row records what the engine reports.
  it('records the model the engine reports when the session was started with an alias', async () => {
    const mgr = makeManager();
    await mgr.startSession({ name: 'ledger-alias', engine: 'claude', model: 'opus[1m]', cwd: tmpDir });
    engines[0].model = 'claude-opus-5-5[1m]';
    await mgr.sendMessage('ledger-alias', 'hi');
    expect(readRunLedger({ session: 'ledger-alias' })[0].model).toBe('claude-opus-5-5[1m]');
    await mgr.startSession({ name: 'ledger-explicit', engine: 'claude', model: 'claude-sonnet-4-6', cwd: tmpDir });
    engines[1].model = 'claude-opus-5-5';
    await mgr.sendMessage('ledger-explicit', 'hi');
    expect(readRunLedger({ session: 'ledger-explicit' })[0].model).toBe('claude-sonnet-4-6');
    await mgr.shutdown();
  });

  // A plain alias is the CLI's to resolve as much as `opus[1m]` is: the session passes `opus` to Claude Code.
  it('records the model the engine reports for a plain alias too', async () => {
    const mgr = makeManager();
    await mgr.startSession({ name: 'ledger-plain', engine: 'claude', model: 'opus', cwd: tmpDir });
    engines[0].model = 'claude-opus-5-5-20261001';
    await mgr.sendMessage('ledger-plain', 'hi');
    expect(readRunLedger({ session: 'ledger-plain' })[0].model).toBe('claude-opus-5-5-20261001');
    await mgr.shutdown();
  });

  // agy-flash and agy-pro run on the first model of their chain this sign-in offers, which only the agy
  // session can tell: the alias reaches it unresolved, on every path, and the row records what it ran on.
  it("hands agy's alias chains to the agy session unresolved, and records the model it picked", async () => {
    const mgr = makeManager();
    const sent: Array<string | undefined> = [];
    const live: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const create = (mgr as any)._createSession;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (mgr as any)._createSession = (engine: string, config: SessionConfig): ISession => {
      const s = create(engine, config) as CostingSession & {
        perSendModel?: boolean;
        setModelLive?: (m: string) => Promise<boolean>;
      };
      s.perSendModel = true;
      // A conversation agy can resume, so the session is kept in the registry.
      (s as unknown as { conversationId: string }).conversationId = '7f861d2c-e074-4c04-a581-a648fa4d43c8';
      // The model the agy session picked for an alias chain on this sign-in.
      s.resolveModel = (alias: string) => (alias === 'agy-pro' ? 'gemini-4-carbon' : alias);
      s.setModelLive = async (m: string) => {
        live.push(m);
        return true;
      };
      const send = s.send.bind(s);
      s.send = async (message, options) => {
        sent.push(options?.model);
        return send(message, options);
      };
      return s;
    };
    await mgr.startSession({ name: 'agy-alias', engine: 'agy', model: 'agy-flash', cwd: tmpDir });
    engines[0].model = 'gemini-4-hydrogen';
    await mgr.sendMessage('agy-alias', 'hi');
    expect(readRunLedger({ session: 'agy-alias' })[0].model).toBe('gemini-4-hydrogen');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((mgr as any).persistedSessions.get('agy-alias')?.model).toBe('agy-flash');
    await mgr.sendMessage('agy-alias', 'again', { model: 'agy-pro' });
    expect(sent.at(-1)).toBe('agy-pro');
    expect(readRunLedger({ session: 'agy-alias' })[1].model).toBe('gemini-4-carbon');
    await mgr.switchModel('agy-alias', 'agy-pro');
    expect(live).toEqual(['agy-pro']);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((mgr as any).persistedSessions.get('agy-alias')?.model).toBe('agy-pro');
    await mgr.shutdown();
  });

  it('marks the turn the model refused and the engine re-ran on another model', async () => {
    const mgr = makeManager();
    await mgr.startSession({ name: 'ledger-refusal', engine: 'claude', cwd: tmpDir });
    await mgr.sendMessage('ledger-refusal', 'ordinary');
    // The fallback frame arrives during the turn, as it does from the CLI.
    const engine = engines[0];
    const send = engine.send.bind(engine);
    engine.send = async (...args: Parameters<typeof engine.send>) => {
      engine.refusalFallbacks = 1;
      engine.lastRefusalFallback = { from: 'claude-opus-5-5', to: 'claude-opus-4-8', category: 'cyber' };
      engine.send = send;
      return send(...args);
    };
    await mgr.sendMessage('ledger-refusal', 'refused, then re-run');
    await mgr.sendMessage('ledger-refusal', 'ordinary again');
    const rows = readRunLedger({ session: 'ledger-refusal' });
    expect(rows.map((r) => r.refusalFallback)).toEqual([
      undefined,
      { from: 'claude-opus-5-5', to: 'claude-opus-4-8', category: 'cyber' },
      undefined,
    ]);
    await mgr.shutdown();
  });

  // An inbox delivery is a turn like any other: recorded on its own row, so the
  // turn after it does not start from a snapshot that already holds its cost.
  it('records an inbox turn on its own row', async () => {
    const mgr = makeManager();
    await mgr.startSession({ name: 'inbox-from', engine: 'codex', cwd: tmpDir });
    await mgr.startSession({ name: 'inbox-to', engine: 'codex', cwd: tmpDir });
    expect(await mgr.sessionSendTo('inbox-from', 'inbox-to', 'review this')).toEqual({
      delivered: true,
      queued: false,
    });
    await mgr.sendMessage('inbox-to', 'next');

    const rows = readRunLedger({ session: 'inbox-to' });
    expect(rows.map((r) => r.costUsd)).toEqual([0.5, 0.5]);
    expect(rows.map((r) => r.turn)).toEqual([1, 2]);
    await mgr.shutdown();
  });

  it('keeps an inbox turn in the conversation a handoff carries', async () => {
    const mgr = makeManager();
    await mgr.startSession({ name: 'inbox-ho-from', engine: 'codex', cwd: tmpDir });
    await mgr.startSession({ name: 'inbox-ho-to', engine: 'codex', cwd: tmpDir });
    await mgr.sessionSendTo('inbox-ho-from', 'inbox-ho-to', 'PLANTED: the release codename is heron');
    await mgr.sendMessage('inbox-ho-to', 'next');

    const out = await mgr.handoffSession('inbox-ho-to', { engine: 'opencode', message: 'go on' });
    expect(out.result?.output).toContain('PLANTED: the release codename is heron');
    await mgr.shutdown();
  });

  it('getRunLedger returns rows plus a summary', async () => {
    const mgr = makeManager();
    await mgr.startSession({ name: 'ledger-sum', engine: 'codex', cwd: tmpDir });
    await mgr.sendMessage('ledger-sum', 'one');
    const { rows, summary } = mgr.getRunLedger({ session: 'ledger-sum' });
    expect(rows).toHaveLength(1);
    expect(summary.costUsd).toBeCloseTo(0.5, 4);
    expect(summary.byEngine.codex.rows).toBe(1);
    await mgr.shutdown();
  });
});

describe('budget cap', () => {
  it('refuses the next turn once the cap is reached — on an engine with no native budget flag', async () => {
    const mgr = makeManager();
    await mgr.startSession({ name: 'capped', engine: 'codex', cwd: tmpDir, maxBudgetUsd: 0.75 });

    // First turn is allowed (spend starts at 0) and takes the session to $0.50.
    await mgr.sendMessage('capped', 'one');
    // Second turn is allowed ($0.50 < $0.75) and takes it to $1.00.
    await mgr.sendMessage('capped', 'two');
    // Third must be refused before the engine is invoked at all.
    await expect(mgr.sendMessage('capped', 'three')).rejects.toBeInstanceOf(BudgetExceededError);
    expect(engines[0].turns).toBe(2);
    await mgr.shutdown();
  });

  it('keeps what a session spent across a restart for a new tool list or a model switch', async () => {
    const mgr = makeManager();
    await mgr.startSession({ name: 'r', engine: 'claude', model: 'opus', cwd: tmpDir, maxBudgetUsd: 0.75 });
    await mgr.sendMessage('r', 'one');
    await mgr.sendMessage('r', 'two');
    await expect(mgr.sendMessage('r', 'three')).rejects.toBeInstanceOf(BudgetExceededError);

    // A new tool list restarts the engine process: the session, and what it spent, stay.
    await mgr.updateTools('r', { allowedTools: ['Read'] });
    expect(mgr.getStatus('r').costUsd).toBeCloseTo(1.0);
    expect(mgr.getStatus('r').stats.turns).toBe(2);
    await expect(mgr.sendMessage('r', 'four')).rejects.toBeInstanceOf(BudgetExceededError);

    // So does a model switch the engine can only make by restarting.
    await mgr.switchModel('r', 'sonnet');
    expect(mgr.getCost('r').totalUsd).toBeCloseTo(1.0);
    await expect(mgr.sendMessage('r', 'five')).rejects.toBeInstanceOf(BudgetExceededError);
    expect(engines.map((e) => e.turns)).toEqual([2, 0, 0]);
    await mgr.shutdown();
  });

  it('does not cap a session that configured no budget', async () => {
    const mgr = makeManager();
    await mgr.startSession({ name: 'uncapped', engine: 'codex', cwd: tmpDir });
    for (let i = 0; i < 4; i++) await mgr.sendMessage('uncapped', `turn ${i}`);
    expect(engines[0].turns).toBe(4);
    await mgr.shutdown();
  });

  it('refuses an inbox turn once the cap is reached and keeps the message queued', async () => {
    const mgr = makeManager();
    await mgr.startSession({ name: 'inbox-cap-from', engine: 'codex', cwd: tmpDir });
    await mgr.startSession({ name: 'inbox-cap-to', engine: 'codex', cwd: tmpDir, maxBudgetUsd: 0.4 });
    await mgr.sendMessage('inbox-cap-to', 'one');

    const r = await mgr.sessionSendTo('inbox-cap-from', 'inbox-cap-to', 'more work');
    expect(r).toEqual({ delivered: false, queued: true });
    await expect(mgr.sessionDeliverInbox('inbox-cap-to')).rejects.toBeInstanceOf(BudgetExceededError);
    expect(mgr.sessionInbox('inbox-cap-to')).toHaveLength(1);
    expect(engines[1].turns).toBe(1);
    await mgr.shutdown();
  });

  it('surfaces spend and exhaustion in the session listing', async () => {
    const mgr = makeManager();
    await mgr.startSession({ name: 'shown', engine: 'codex', cwd: tmpDir, maxBudgetUsd: 0.4 });
    await mgr.sendMessage('shown', 'one');
    const info = mgr.listSessions().find((s) => s.name === 'shown');
    expect(info?.costUsd).toBeCloseTo(0.5, 4);
    expect(info?.budgetUsd).toBe(0.4);
    expect(info?.budgetExhausted).toBe(true);
    await mgr.shutdown();
  });
});
