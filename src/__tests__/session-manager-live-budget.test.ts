/**
 * SessionManager: a turn in flight held to the spend cap of its session tree.
 * Every 15 s the tree's spend is measured with the turns in flight counted as
 * far as their engines can say (`ISession.liveSpend`); past the cap the turn is
 * interrupted, and its engine's process tree killed when it has not ended 10 s
 * later (and again 10 s after that). A cap passed while a send moves to another
 * engine sends no further turn. The background work a send waits for
 * (`awaitBackground`) is held to the cap too, and stopped with the engine
 * process past it, as is the work of a turn the cap stopped. The engine is a
 * fake whose turn runs until it is told to end.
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
import { SESSION_EVENT } from '../constants.js';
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
  /** Its process; undefined while a one-shot engine has none. */
  pid: number | undefined = 4242;
  /** `start()` waits for it, when set: an engine a send moves to that is still starting. */
  startGate?: Promise<void>;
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
    if (this.startGate) await this.startGate;
    this.sessionId = 'live-1';
    return this;
  }
  stop(): void {}
  pause(): void {}
  resume(): void {}

  /** The turn is refused on a usage limit, having spent `cost`: the send rejects with the engine's words. */
  refuse(text: string, cost = 0): void {
    this.finish(cost);
    this.settle?.reject(new Error(text));
  }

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

/**
 * A LiveEngine whose turns may leave background work running (`pendingBackground`), which spends
 * between turns too: `live` is read while it is pending, and stopping the engine ends it.
 */
class BackgroundEngine extends LiveEngine {
  pending = 0;
  ready = true;
  stops = 0;
  get isReady() {
    return this.ready;
  }
  stop(): void {
    this.stops++;
    this.ready = false;
    if (this.pending) {
      this.pending = 0;
      this.emit(SESSION_EVENT.BACKGROUND_DONE);
    }
    this.emit(SESSION_EVENT.CLOSE, 143);
  }
  pendingBackground(): number {
    return this.pending;
  }
  liveSpend(): number | undefined {
    this.liveReads++;
    return this.running || this.pending > 0 ? this.live : undefined;
  }
  /** A turn the engine starts to report one piece of the work: its spend lands, and the live reading starts again. */
  report(text: string, cost: number): void {
    this.turns++;
    this.costUsd += cost;
    this.live = undefined;
    this.emit(SESSION_EVENT.UNSOLICITED_RESULT, { text, event: { type: 'result', result: text } });
    this.pending = Math.max(0, this.pending - 1);
    if (this.pending === 0) this.emit(SESSION_EVENT.BACKGROUND_DONE);
  }
}

let tmpDir: string;
let savedRunsDir: string | undefined;
const engines = new Map<string, LiveEngine>();
/** Every engine session made, in order: a send that moves to another engine makes a second under the same name. */
const created: LiveEngine[] = [];
let makeEngine: (engine: string) => LiveEngine = () => new LiveEngine();

function makeManager(): SessionManager {
  const mgr = new SessionManager({
    claudeBin: 'mock-claude',
    maxConcurrentSessions: 5,
    sessionTtlMinutes: 120,
    defaultPermissionMode: 'acceptEdits',
    defaultEffort: 'auto',
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any)._createSession = (engine: string, config: SessionConfig): ISession => {
    const s = makeEngine(engine);
    engines.set(config.name ?? '', s);
    created.push(s);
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
  created.length = 0;
  makeEngine = () => new LiveEngine();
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

  it("counts what the send's earlier turn cost while the turn sent again runs", async () => {
    const mgr = makeManager();
    await start(mgr, 'again', { maxBudgetUsd: 1.5, jsonSchema: '{"type":"object"}' });
    const s = engines.get('again')!;
    const outcome = sending(mgr, 'again');
    await until(() => s.running);
    s.end('not a value', 1);
    await until(() => s.turns === 2);
    s.live = 0.4; // 1.4 in all
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS);
    expect(s.interrupts).toBe(0);
    s.live = 0.6; // 1.6
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS);
    expect(s.interrupts).toBe(1);
    expect((await outcome).result!.error).toMatch(/^Budget exceeded for session "again"/);
    await mgr.shutdown();
  });

  it('keeps under the cap what the turn of a stopped agent spent, live at the stop and once its engine has counted it', async () => {
    const mgr = makeManager();
    await start(mgr, 'top', { maxBudgetUsd: 5 });
    await start(mgr, 'mid', { delegatedBy: 'top' });
    await start(mgr, 'kid', { delegatedBy: 'mid' });
    const kid = engines.get('kid')!;
    const outcome = sending(mgr, 'kid');
    await until(() => kid.running);
    kid.live = 4;
    await mgr.stopSession('kid');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const spent = () => (mgr as any)._treeSpentUsd('top', (mgr as any).sessions.get('top')) as number;
    expect(spent()).toBeCloseTo(4);
    // The session it worked for is gone too by the time the engine's process has closed.
    await mgr.stopSession('mid');
    expect(spent()).toBeCloseTo(4);
    kid.live = 5.3;
    kid.die();
    await outcome;
    expect(spent()).toBeCloseTo(5.3);
    expect(mgr.getStatus('top').budgetExhausted).toBe(true);
    await mgr.shutdown();
  });
});

describe('spend cap on a turn and the engine it runs on', () => {
  it('kills the process the turn runs in when the grace period is over, and kills it again if it is still running', async () => {
    const mgr = makeManager();
    await start(mgr, 'late', { maxBudgetUsd: 0.5 });
    const engine = engines.get('late')!;
    // A one-shot engine whose process is not up yet when the cap is passed.
    engine.pid = undefined;
    engine.ignoresInterrupt = true;
    const outcome = sending(mgr, 'late');
    await until(() => engine.running);
    engine.live = 0.6;
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS);
    expect(engine.interrupts).toBe(1);
    engine.pid = 5151;
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_KILL_GRACE_MS);
    expect(kills).toEqual([5151]);
    // It outlived the first kill (a SIGTERM it handles): a grace period later the kill goes again, as SIGKILL.
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_KILL_GRACE_MS);
    expect(kills).toEqual([5151, 5151]);
    engine.die();
    const { error } = await outcome;
    expect(error).toBeInstanceOf(BudgetExceededError);
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_KILL_GRACE_MS * 4);
    expect(kills).toEqual([5151, 5151]);
    await mgr.shutdown();
  });

  it('sends no turn once the cap is passed while the send moves to another engine on a usage limit', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    makeEngine = (engine) => {
      const e = new LiveEngine();
      if (engine === 'grok') e.startGate = gate;
      return e;
    };
    const mgr = makeManager();
    await start(mgr, 'mover', { maxBudgetUsd: 1, fallbackEngines: ['grok'] });
    const first = created[0];
    const outcome = sending(mgr, 'mover');
    let settled = false;
    void outcome.then(() => (settled = true));
    await until(() => first.running);
    // Refused on the account's limit, its spend landed: past the cap, with no turn running.
    first.refuse(
      "You've hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at Dec 1st, 2026 3:00 PM.",
      1.2,
    );
    await until(() => created.length === 2);
    const second = created[1];
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS);
    // Nothing runs, so nothing is interrupted.
    expect(first.interrupts + second.interrupts).toBe(0);
    open();
    await until(() => settled);
    expect(second.turns).toBe(0);
    const { error } = await outcome;
    expect(error).toBeInstanceOf(BudgetExceededError);
    // No turn was running to stop, and the error says none was.
    expect(error?.message).toMatch(
      /^Budget exceeded for session "mover" \(\w+\): spent \$1\.2000 of \$1\.0000 cap\. Raise maxBudgetUsd/,
    );
    expect((error as BudgetExceededError).stoppedTurnOf).toBeUndefined();
    // The grace period passes with no process to kill.
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_KILL_GRACE_MS * 3);
    expect(kills).toEqual([]);
    await mgr.shutdown();
  });
});

describe('spend cap on the background work a turn leaves running', () => {
  /** A send of `name` whose launch turn leaves `pieces` of background work running, having spent `launchCost`. */
  async function launch(mgr: SessionManager, name: string, pieces: number, launchCost: number) {
    const engine = engines.get(name) as BackgroundEngine;
    const outcome = sending(mgr, name, 'LAUNCH');
    const state = { settled: false };
    void outcome.then(() => (state.settled = true));
    await until(() => engine.running);
    engine.pending = pieces;
    engine.end('launched', launchCost);
    // The wait has started, measured from what the launch turn spent (the launch turn's own watch read from 0).
    await until(() => Math.abs((baseOf(mgr, name) ?? -1) - launchCost) < 1e-9);
    return { engine, outcome, state };
  }

  it('measures the work while the send waits, and stops it with the engine process past the cap', async () => {
    makeEngine = () => new BackgroundEngine();
    const mgr = makeManager();
    await start(mgr, 'seat', { maxBudgetUsd: 2, awaitBackground: true });
    const { engine, outcome, state } = await launch(mgr, 'seat', 1, 0.3);

    engine.live = 1.2; // 1.5 in all: under the cap
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS);
    expect(engine.stops).toBe(0);
    expect(state.settled).toBe(false);

    engine.live = 1.8; // 2.1: past it
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS);
    expect(engine.stops).toBe(1);
    await until(() => state.settled);
    const { result, error } = await outcome;
    expect(error).toBeUndefined();
    expect(result!.output).toBe('launched');
    expect(result!.budgetLimited).toBe(true);
    expect(result!.error).toMatch(
      /^Budget exceeded for session "seat" \(codex\): spent \$2\.1000 of \$2\.0000 cap\. The background work in flight was stopped\./,
    );

    // Nothing polls once the wait is over.
    const reads = engine.liveReads;
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS * 4);
    expect(engine.liveReads).toBe(reads);
    expect(baseOf(mgr, 'seat')).toBeUndefined();
    await mgr.shutdown();
  });

  it('counts the work reported so far with what still runs, across the turns that report it', async () => {
    makeEngine = () => new BackgroundEngine();
    const mgr = makeManager();
    await start(mgr, 'seat', { maxBudgetUsd: 2, awaitBackground: true });
    const { engine, outcome, state } = await launch(mgr, 'seat', 2, 0.3);

    engine.live = 1.0; // 1.3
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS);
    expect(engine.stops).toBe(0);
    // One piece reports back: its spend lands (1.3 in all), and the rest reads from nothing again.
    engine.report('first part', 1.0);
    expect(state.settled).toBe(false);
    engine.live = 0.8; // 2.1
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS);
    expect(engine.stops).toBe(1);
    await until(() => state.settled);
    const { result } = await outcome;
    expect(result!.output).toBe('launched\n\nfirst part');
    expect(result!.budgetLimited).toBe(true);
    expect(result!.error).toMatch(/spent \$2\.1000 of \$2\.0000 cap\. The background work in flight was stopped\./);
    await mgr.shutdown();
  });

  it('polls nothing while it waits for work under no cap', async () => {
    makeEngine = () => new BackgroundEngine();
    const mgr = makeManager();
    await start(mgr, 'free', { awaitBackground: true });
    const engine = engines.get('free') as BackgroundEngine;
    const outcome = sending(mgr, 'free', 'LAUNCH');
    await until(() => engine.running);
    engine.pending = 1;
    engine.end('launched', 0.3);
    engine.live = 100;
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS * 2);
    expect(engine.liveReads).toBe(0);
    engine.report('the report', 5);
    const { result } = await outcome;
    expect(result!.output).toBe('launched\n\nthe report');
    expect(result!.error).toBeUndefined();
    expect(engine.stops).toBe(0);
    await mgr.shutdown();
  });

  it('stops the work a command turn run through session_command left running, once the cap stops the turn', async () => {
    makeEngine = () => new BackgroundEngine();
    const mgr = makeManager();
    await start(mgr, 'research', { maxBudgetUsd: 1 });
    const engine = engines.get('research') as BackgroundEngine;
    Object.assign(engine, {
      commandStyle: 'text',
      runCommand: async (name: string) => {
        const r = await engine.send(`/${name}`);
        return { name, ok: true, text: r.text, startedTurn: true };
      },
    });
    const run = mgr.runSessionCommand('research', 'deep-research', 'the market').then(
      (r) => ({ result: r, error: undefined as Error | undefined }),
      (e: Error) => ({ result: undefined, error: e }),
    );
    await until(() => engine.running);
    engine.pending = 1;
    engine.live = 1.5;
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS);
    const { result } = await run;
    expect(result!.budgetLimited).toBe(true);
    expect(engine.stops).toBe(1);
    expect(engine.pending).toBe(0);
    await mgr.shutdown();
  });

  it('waits for no work a turn stopped at the cap left running, and stops that work', async () => {
    makeEngine = () => new BackgroundEngine();
    const mgr = makeManager();
    await start(mgr, 'seat', { maxBudgetUsd: 1, awaitBackground: true });
    const engine = engines.get('seat') as BackgroundEngine;
    const outcome = sending(mgr, 'seat', 'LAUNCH');
    let settled = false;
    void outcome.then(() => (settled = true));
    await until(() => engine.running);
    // The turn launches its work, and passes the cap before it ends.
    engine.pending = 1;
    engine.live = 1.5;
    await vi.advanceTimersByTimeAsync(LIVE_BUDGET_POLL_MS);
    expect(engine.interrupts).toBe(1);
    await until(() => settled);
    expect(engine.stops).toBe(1);
    expect(engine.pending).toBe(0);
    const { result } = await outcome;
    expect(result!.output).toBe('partial work');
    expect(result!.budgetLimited).toBe(true);
    expect(result!.error).toMatch(/^Budget exceeded for session "seat" \(codex\)/);
    expect(result!.error).toContain('The turn in flight was stopped.');
    expect(result!.error).toContain('the background work its turn launched was stopped with the engine process');
    await mgr.shutdown();
  });
});
