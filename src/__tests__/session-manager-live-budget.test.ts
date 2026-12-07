/**
 * SessionManager: a turn in flight held to the spend cap of its session tree.
 * Every 15 s the tree's spend is measured with the turns in flight counted as
 * far as their engines can say (`ISession.liveSpend`); past the cap the turn is
 * interrupted, and its engine's process tree killed when it has not ended 10 s
 * later. The engine is a fake whose turn runs until it is told to end.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  CostBreakdown,
  EffortLevel,
  ISession,
  SessionConfig,
  SessionSendOptions,
  SessionStats,
  TurnResult,
} from '../types.js';
import { readRunLedger } from '../run-ledger.js';
import { BudgetExceededError, LIVE_BUDGET_KILL_GRACE_MS, LIVE_BUDGET_POLL_MS } from '../budget.js';

// The process tree a stopped turn is killed by; what the kill does is the fake engine's.
const kills: number[] = [];
let onKill: ((pid: number) => void) | undefined;
vi.mock('../engine-spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../engine-spawn.js')>()),
  killEngineTreeOf: (pid: number) => {
    kills.push(pid);
    onKill?.(pid);
    return true;
  },
}));

const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-home-'));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
const { SessionManager } = await import('../session-manager.js');
type SessionManager = InstanceType<typeof SessionManager>;

/** An engine whose turn runs until `end()`, an interrupt, or a kill; `live` is what it has spent so far. */
class LiveEngine extends EventEmitter implements ISession {
  sessionId?: string;
  readonly pid = 4242;
  costUsd = 0;
  turns = 0;
  /** What the turn in flight has spent so far, as `liveSpend` reports it. */
  live: number | undefined;
  liveReads = 0;
  interrupts = 0;
  /** An engine that goes on after an interrupt: only a kill stops it. */
  ignoresInterrupt = false;
  running = false;
  private settle?: { resolve: (r: TurnResult) => void; reject: (e: Error) => void };

  get isReady() {
    return true;
  }
  get isPaused() {
    return false;
  }
  get isBusy() {
    return this.running;
  }
  async start(): Promise<this> {
    this.sessionId = 'live-1';
    return this;
  }
  stop(): void {}
  pause(): void {}
  resume(): void {}

  send(_message: string | unknown[], _options?: SessionSendOptions): Promise<TurnResult> {
    this.running = true;
    this.turns++;
    return new Promise<TurnResult>((resolve, reject) => {
      this.settle = { resolve, reject };
    });
  }

  /** The turn ends on its own, having spent `cost`. */
  end(text = 'done', cost = 0): void {
    this.finish(cost);
    this.settle?.resolve({ text, event: { type: 'result', result: text } });
  }

  /** The process is gone mid-turn: the send rejects, as a one-shot engine's does. */
  die(): void {
    this.finish(this.live ?? 0);
    this.settle?.reject(new Error('engine exited with code null'));
  }

  interruptRun(): boolean {
    this.interrupts++;
    if (!this.running) return false;
    if (!this.ignoresInterrupt) {
      this.finish(this.live ?? 0);
      this.settle?.resolve({
        text: 'partial work',
        event: { type: 'result', result: 'partial work', is_error: true, stop_reason: 'interrupted' },
      });
    }
    return true;
  }

  liveSpend(): number | undefined {
    this.liveReads++;
    return this.running ? this.live : undefined;
  }

  private finish(cost: number): void {
    this.running = false;
    this.costUsd += cost;
    this.live = undefined;
  }

  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    return {
      turns: this.turns,
      turnsSucceeded: this.turns,
      toolCalls: 0,
      toolErrors: 0,
      tokensIn: this.turns * 100,
      tokensOut: this.turns * 10,
      cachedTokens: 0,
      costUsd: this.costUsd,
      isReady: true,
      startTime: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
      contextPercent: 1,
      retries: 0,
      sessionId: this.sessionId,
      uptime: 1,
    };
  }
  getHistory(): Array<{ time: string; type: string; event: unknown }> {
    return [];
  }
  getCost(): CostBreakdown {
    return {
      model: 'mock-model',
      tokensIn: 0,
      tokensOut: 0,
      cachedTokens: 0,
      pricing: { inputPer1M: 1, outputPer1M: 1, cachedPer1M: 0 },
      breakdown: { inputCost: 0, cachedCost: 0, outputCost: 0 },
      totalUsd: this.costUsd,
    };
  }
  async compact(): Promise<TurnResult> {
    return { text: '', event: { type: 'result' } };
  }
  getEffort(): EffortLevel {
    return 'auto';
  }
  setEffort(): void {}
  resolveModel(alias: string): string {
    return alias;
  }
}

let tmpDir: string;
let savedRunsDir: string | undefined;
const engines = new Map<string, LiveEngine>();

function makeManager(): SessionManager {
  const mgr = new SessionManager({
    claudeBin: 'mock-claude',
    maxConcurrentSessions: 5,
    sessionTtlMinutes: 120,
    defaultPermissionMode: 'acceptEdits',
    defaultEffort: 'auto',
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any)._createSession = (_engine: string, config: SessionConfig): ISession => {
    const s = new LiveEngine();
    engines.set(config.name ?? '', s);
    return s;
  };
  return mgr;
}

const start = (mgr: SessionManager, name: string, extra: Partial<SessionConfig> = {}) =>
  mgr.startSession({ name, engine: 'codex', cwd: tmpDir, workspaceLock: 'off', ...extra } as SessionConfig);

/** Let the send reach the engine: promise turns and I/O, no timer moves. */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setImmediate(r));
  if (!cond()) throw new Error('condition not reached');
}

/** A send whose outcome is read later, whether it resolves or rejects. */
function sending(mgr: SessionManager, name: string, message = 'go') {
  const p = mgr.sendMessage(name, message);
  const outcome = p.then(
    (r) => ({ result: r, error: undefined as Error | undefined }),
    (e: Error) => ({ result: undefined, error: e }),
  );
  return outcome;
}

const baseOf = (mgr: SessionManager, name: string) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).sessions.get(name)?.liveSpendBase as number | undefined;

beforeEach(() => {
  process.env.CLAWO_STANDING_FORUM = `fm-agents-live-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-live-budget-'));
  savedRunsDir = process.env.CLAWO_RUNS_DIR;
  process.env.CLAWO_RUNS_DIR = tmpDir;
  engines.clear();
  kills.length = 0;
  onKill = undefined;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});

afterEach(() => {
  vi.useRealTimers();
  if (savedRunsDir === undefined) delete process.env.CLAWO_RUNS_DIR;
  else process.env.CLAWO_RUNS_DIR = savedRunsDir;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

afterAll(() => {
  fs.rmSync(FAKE_HOME, { recursive: true, force: true });
});

describe('spend cap on a turn in flight', () => {
  it('interrupts the turn once spent-before plus its live spend passes maxBudgetUsd', async () => {
    const mgr = makeManager();
    await start(mgr, 'capped', { maxBudgetUsd: 1 });
    const engine = engines.get('capped')!;
    engine.costUsd = 0.3;
    const outcome = sending(mgr, 'capped');
    await until(() => engine.running);
    expect(baseOf(mgr, 'capped')).toBeCloseTo(0.3, 10);

    engine.live = 0.6; // 0.9 in all: under the cap
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS);
    expect(engine.liveReads).toBeGreaterThan(0);
    expect(engine.interrupts).toBe(0);

    engine.live = 0.75; // 1.05: past it
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS);
    expect(engine.interrupts).toBe(1);
    const { result, error } = await outcome;
    expect(error).toBeUndefined();
    expect(result!.output).toBe('partial work');
    expect(result!.error).toMatch(
      /^Budget exceeded for session "capped" \(codex\): spent \$1\.0500 of \$1\.0000 cap\./,
    );
    expect(result!.error).toContain('The turn in flight was stopped.');
    // Marked as such, for a caller that has to tell a stopped turn from a failed one.
    expect(result!.budgetLimited).toBe(true);

    // The ledger row carries the same error, and the session says why it takes no more turns.
    const rows = readRunLedger({ session: 'capped' });
    expect(rows).toHaveLength(1);
    expect(rows[0].ok).toBe(false);
    expect(rows[0].error).toMatch(/^Budget exceeded for session "capped"/);
    expect(rows[0].limited).toBe('budget');
    expect(mgr.getStatus('capped').budgetExhausted).toBe(true);
    await expect(mgr.sendMessage('capped', 'again')).rejects.toThrow(/^Budget exceeded for session "capped"/);

    // Nothing polls after the turn, and nothing was killed.
    const reads = engine.liveReads;
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS * 4);
    expect(engine.liveReads).toBe(reads);
    expect(kills).toEqual([]);
    expect(baseOf(mgr, 'capped')).toBeUndefined();
    await mgr.shutdown();
  });

  it("kills the engine's process tree when the turn is still running 10 s after the interrupt", async () => {
    const mgr = makeManager();
    await start(mgr, 'stubborn', { maxBudgetUsd: 0.5 });
    const engine = engines.get('stubborn')!;
    engine.ignoresInterrupt = true;
    onKill = () => engine.die();
    const outcome = sending(mgr, 'stubborn');
    await until(() => engine.running);

    engine.live = 0.6;
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS);
    expect(engine.interrupts).toBe(1);
    expect(kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_KILL_GRACE_MS - 1);
    expect(kills).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(kills).toEqual([4242]);

    // The engine's own error is replaced by the cap's, which names the stopped turn.
    const { error } = await outcome;
    expect(error?.message).toMatch(/^Budget exceeded for session "stubborn" \(codex\)/);
    expect(error?.message).not.toContain('exited');
    expect(error).toBeInstanceOf(BudgetExceededError);
    expect((error as BudgetExceededError).stoppedTurnOf).toBe('stubborn');
    const rows = readRunLedger({ session: 'stubborn' });
    expect(rows[0].error).toMatch(/^Budget exceeded for session "stubborn"/);
    expect(rows[0].limited).toBe('budget');
    await mgr.shutdown();
  });

  it('holds a delegated turn to the cap of the session that delegated it, counting both turns in flight', async () => {
    const mgr = makeManager();
    await start(mgr, 'p', { maxBudgetUsd: 1 });
    await start(mgr, 'p-d1', { delegatedBy: 'p' });
    const parent = engines.get('p')!;
    const child = engines.get('p-d1')!;
    const parentOutcome = sending(mgr, 'p');
    const childOutcome = sending(mgr, 'p-d1');
    await until(() => parent.running && child.running);

    parent.live = 0.4;
    child.live = 0.5;
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS);
    expect(parent.interrupts + child.interrupts).toBe(0);

    child.live = 0.7; // 1.1 over the tree
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS);
    expect(parent.interrupts).toBe(1);
    expect(child.interrupts).toBe(1);
    const c = await childOutcome;
    expect(c.result!.error).toMatch(/^Budget exceeded for session "p" \(codex\)/);
    expect(c.result!.error).toContain('The turn in flight on session "p-d1" was stopped.');
    const p = await parentOutcome;
    expect(p.result!.error).toContain('The turn in flight was stopped.');
    expect(mgr.getStatus('p').budgetExhausted).toBe(true);
    await mgr.shutdown();
  });

  it('polls nothing when no session of the tree has a cap', async () => {
    const mgr = makeManager();
    await start(mgr, 'free');
    await start(mgr, 'zero', { maxBudgetUsd: 0 });
    const free = engines.get('free')!;
    const zero = engines.get('zero')!;
    const a = sending(mgr, 'free');
    const b = sending(mgr, 'zero');
    await until(() => free.running && zero.running);
    free.live = 100;
    zero.live = 100;
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS * 4);
    expect(free.liveReads + zero.liveReads).toBe(0);
    expect(free.interrupts + zero.interrupts).toBe(0);
    expect(baseOf(mgr, 'free')).toBeUndefined();
    free.end('ok', 100);
    zero.end('ok', 100);
    expect((await a).result!.error).toBeUndefined();
    expect((await b).result!.error).toBeUndefined();
    expect((await a).result!.budgetLimited).toBeUndefined();
    expect(readRunLedger({ session: 'free' })[0].limited).toBeUndefined();
    await mgr.shutdown();
  });

  it('stops polling when the turn ends under the cap', async () => {
    const mgr = makeManager();
    await start(mgr, 'quick', { maxBudgetUsd: 5 });
    const engine = engines.get('quick')!;
    const outcome = sending(mgr, 'quick');
    await until(() => engine.running);
    engine.live = 0.2;
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS);
    const reads = engine.liveReads;
    expect(reads).toBeGreaterThan(0);
    engine.end('fine', 0.2);
    expect((await outcome).result!.error).toBeUndefined();
    expect(baseOf(mgr, 'quick')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS * 4);
    expect(engine.liveReads).toBe(reads);
    expect(engine.interrupts).toBe(0);
    await mgr.shutdown();
  });

  it('stops a command turn run through session_command the same way', async () => {
    const mgr = makeManager();
    await start(mgr, 'boost', { maxBudgetUsd: 1 });
    const engine = engines.get('boost')!;
    // A runCommand engine: `/boost` is a turn.
    Object.assign(engine, {
      commandStyle: 'text',
      runCommand: async (name: string) => {
        const r = await engine.send(`/${name}`);
        return { name, ok: true, text: r.text, startedTurn: true };
      },
    });
    const run = mgr.runSessionCommand('boost', 'boost', 'the task').then(
      (r) => ({ result: r, error: undefined as Error | undefined }),
      (e: Error) => ({ result: undefined, error: e }),
    );
    await until(() => engine.running);
    engine.live = 1.5;
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS);
    expect(engine.interrupts).toBe(1);
    const { result } = await run;
    expect(result!.ok).toBe(false);
    expect(result!.text).toBe('partial work');
    expect(result!.error).toMatch(/^Budget exceeded for session "boost"/);
    expect(result!.budgetLimited).toBe(true);
    const [row] = readRunLedger({ session: 'boost' });
    expect(row.error).toMatch(/^Budget exceeded for session "boost"/);
    expect(row.limited).toBe('budget');
    await mgr.shutdown();
  });

  it('records the row of a command turn the cap stopped whose engine then failed it', async () => {
    const mgr = makeManager();
    await start(mgr, 'teamwork', { maxBudgetUsd: 1 });
    const engine = engines.get('teamwork')!;
    // An engine that fails a stopped command instead of answering with what it had.
    Object.assign(engine, {
      commandStyle: 'text',
      runCommand: async (name: string) => {
        const r = await engine.send(`/${name}`);
        if (r.event.is_error) throw new Error(`/${name} ended: interrupted`);
        return { name, ok: true, text: r.text, startedTurn: true };
      },
    });
    const run = mgr.runSessionCommand('teamwork', 'teamwork', 'the task').then(
      (r) => ({ result: r, error: undefined as Error | undefined }),
      (e: Error) => ({ result: undefined, error: e }),
    );
    await until(() => engine.running);
    engine.live = 1.5;
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS);
    const { error } = await run;
    expect(error?.message).toMatch(/^Budget exceeded for session "teamwork"/);
    const rows = readRunLedger({ session: 'teamwork' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ok: false, limited: 'budget' });
    expect(rows[0].error).toMatch(/^Budget exceeded for session "teamwork"/);
    await mgr.shutdown();
  });
});
