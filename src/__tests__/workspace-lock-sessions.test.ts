/**
 * Workspace turns in the session manager (src/workspace-lock.ts), on scripted
 * sessions: writing sessions in one workspace take turns, read-only ones and
 * ones in other worktrees run alongside, an orchestrated session's executor
 * works under its send's turn, and nothing — a stop, an interrupt, a failed
 * turn, a timeout — leaves a turn waiting forever or the workspace held.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  CostBreakdown,
  EffortLevel,
  ISession,
  RewindTarget,
  SessionConfig,
  SessionSendOptions,
  SessionStats,
  TurnResult,
} from '../types.js';
import { lineageEnvValue, WorkspaceBusyError } from '../workspace-lock.js';
import { Fanout } from '../fanout.js';

const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-wslock-home-'));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
delete process.env.CLAWO_WORKSPACE_LINEAGE;
const { SessionManager } = await import('../session-manager.js');
type SessionManager = InstanceType<typeof SessionManager>;

afterAll(() => fs.rmSync(FAKE_HOME, { recursive: true, force: true }));

/** A reply held until the test lets it go. */
class Gate {
  private release!: (text: string) => void;
  private fail!: (err: Error) => void;
  readonly promise = new Promise<string>((resolve, reject) => {
    this.release = resolve;
    this.fail = reject;
  });
  open(text = 'done'): void {
    this.release(text);
  }
  reject(err: Error): void {
    this.fail(err);
  }
}

const timeline: string[] = [];

class ScriptedSession extends EventEmitter implements ISession {
  sends: string[] = [];
  /** What the next sends answer: text, or a function that may wait. */
  replies: Array<string | ((message: string) => string | Promise<string>)> = [];
  /** The lineage each send ran under. */
  lineages: Array<string | undefined> = [];
  turns = 0;
  stopped = false;
  private pending = new Set<Gate>();
  constructor(
    readonly engine: string,
    readonly config: SessionConfig,
  ) {
    super();
  }
  get isReady() {
    return true;
  }
  get isPaused() {
    return false;
  }
  /** Whether the engine still has a process running, as a one-shot session with a stopping process does. */
  busy = false;
  /** A stop that leaves the turn in flight unanswered, as a hung engine does. */
  hangOnStop = false;
  get isBusy() {
    return this.busy;
  }
  async start(): Promise<this> {
    return this;
  }
  stop(): void {
    this.stopped = true;
    if (!this.hangOnStop) for (const g of this.pending) g.reject(new Error('session stopped'));
  }
  pause(): void {}
  resume(): void {}
  /** A reply the test opens later. */
  gate(): Gate {
    const g = new Gate();
    this.pending.add(g);
    g.promise.then(
      () => this.pending.delete(g),
      () => this.pending.delete(g),
    );
    this.replies.push(() => g.promise);
    return g;
  }
  async send(message: string | unknown[], _options?: SessionSendOptions): Promise<TurnResult> {
    const text = String(message);
    this.sends.push(text);
    this.lineages.push(lineageEnvValue());
    const name = this.config.name;
    timeline.push(`${name}:start`);
    try {
      const next = this.replies.shift() ?? 'ok';
      const reply = typeof next === 'function' ? await next(text) : next;
      this.turns++;
      return { text: reply, event: { type: 'result', result: reply } };
    } finally {
      timeline.push(`${name}:end`);
    }
  }
  rewindGate?: Gate;
  async rewind(target: RewindTarget): Promise<{ ok: boolean; turnsRemoved?: number; filesRestored?: boolean }> {
    timeline.push(`${this.config.name}:rewind`);
    if (this.rewindGate) await this.rewindGate.promise;
    return { ok: true, turnsRemoved: target.turns, filesRestored: !!target.files };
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
      costUsd: 0,
      isReady: true,
      startTime: null,
      lastActivity: null,
      contextPercent: 5,
      retries: 0,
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
      pricing: { inputPer1M: 0, outputPer1M: 0, cachedPer1M: 0 },
      breakdown: { inputCost: 0, cachedCost: 0, outputCost: 0 },
      totalUsd: 0,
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
let mgr: SessionManager;
let byName: Map<string, ScriptedSession[]>;
const saved = { runs: process.env.CLAWO_RUNS_DIR, ws: process.env.CLAWO_WORKSPACES_DIR, cfg: process.env.CLAWO_CONFIG };

function newManager(): SessionManager {
  const m = new SessionManager({
    claudeBin: 'mock-claude',
    maxConcurrentSessions: 12,
    sessionTtlMinutes: 120,
    defaultPermissionMode: 'acceptEdits',
    defaultEffort: 'auto',
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (m as any)._createSession = (engine: string, config: SessionConfig): ISession => {
    const s = new ScriptedSession(engine, config);
    byName.set(config.name!, [...(byName.get(config.name!) ?? []), s]);
    return s;
  };
  return m;
}

const live = (name: string): ScriptedSession => byName.get(name)!.at(-1)!;

beforeEach(() => {
  tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-wslock-sm-')));
  process.env.CLAWO_RUNS_DIR = path.join(tmpDir, 'runs');
  process.env.CLAWO_WORKSPACES_DIR = path.join(tmpDir, 'workspaces');
  process.env.CLAWO_CONFIG = path.join(tmpDir, 'config.json');
  timeline.length = 0;
  byName = new Map();
  mgr = newManager();
});

afterEach(async () => {
  await mgr.shutdown();
  for (const [k, v] of [
    ['CLAWO_RUNS_DIR', saved.runs],
    ['CLAWO_WORKSPACES_DIR', saved.ws],
    ['CLAWO_CONFIG', saved.cfg],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const start = (name: string, extra: Partial<SessionConfig> = {}) =>
  mgr.startSession({ name, cwd: tmpDir, engine: 'codex', noSessionPersistence: true, ...extra });

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`condition not met in time; timeline: ${timeline.join(' ')}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const tick = (ms = 80) => new Promise((r) => setTimeout(r, ms));

/** Whether `name`'s turn is waiting for its workspace. */
const waiting = (name: string) => !!mgr.getStatus(name).workspace?.waitingSince;

describe('writing sessions in one workspace', () => {
  it('take turns: the second turn starts when the first ends, and both run', async () => {
    await start('a');
    await start('b');
    const gate = live('a').gate();
    const a = mgr.sendMessage('a', 'edit file.txt');
    await until(() => live('a').sends.length === 1);
    const b = mgr.sendMessage('b', 'edit file.txt too');
    await until(() => waiting('b'));
    expect(live('b').sends).toHaveLength(0);
    expect(mgr.getStatus('b').workspace).toMatchObject({
      path: tmpDir,
      holders: [{ session: 'a', kind: 'turn', local: true }],
      waiting: 1,
    });

    gate.open('a done');
    const [ra, rb] = await Promise.all([a, b]);
    expect(timeline).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
    expect(ra.output).toBe('a done');
    expect(ra.workspaceWaitMs).toBeUndefined();
    expect(rb.workspaceWaitMs).toBeGreaterThan(0);
    expect(mgr.getStatus('b').workspace).toMatchObject({ holders: [], waiting: 0 });
  });

  it('a read-only session alongside runs freely, and so does a plan send on an engine whose plan mode is read-only', async () => {
    await start('a');
    await start('ro', { sandboxMode: 'read-only' });
    await start('cc', { engine: 'claude' });
    await start('planless', { engine: 'codex', permissionMode: 'plan' });
    const gate = live('a').gate();
    const a = mgr.sendMessage('a', 'write');
    await until(() => live('a').sends.length === 1);

    const ro = await mgr.sendMessage('ro', 'look');
    expect(ro.workspaceWaitMs).toBeUndefined();
    await mgr.sendMessage('cc', 'plan it', { plan: true });
    // Codex takes no permission mode: plan does not make it read-only.
    const planless = mgr.sendMessage('planless', 'write anyway');
    await until(() => waiting('planless'));

    gate.open();
    await Promise.all([a, planless]);
    expect(timeline.slice(0, 5)).toEqual(['a:start', 'ro:start', 'ro:end', 'cc:start', 'cc:end']);
  });

  it('in separate worktrees, and with workspaceLock off, run at once', async () => {
    const repo = path.join(tmpDir, 'repo');
    fs.mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
    git('init', '-q');
    git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const wt = path.join(tmpDir, 'wt');
    git('worktree', 'add', '-q', wt);

    await start('main', { cwd: path.join(repo) });
    await start('other', { cwd: wt });
    await start('free', { cwd: repo, workspaceLock: 'off' });
    const g1 = live('main').gate();
    const g2 = live('other').gate();
    const g3 = live('free').gate();
    const sends = [mgr.sendMessage('main', 'x'), mgr.sendMessage('other', 'y'), mgr.sendMessage('free', 'z')];
    await until(() => live('main').sends.length + live('other').sends.length + live('free').sends.length === 3);
    expect(mgr.getStatus('free').workspace).toBeUndefined();
    g1.open();
    g2.open();
    g3.open();
    await Promise.all(sends);
  });

  it('wait across two managers of one process', async () => {
    const other = newManager();
    try {
      await start('a');
      await other.startSession({ name: 'b', cwd: tmpDir, engine: 'codex', noSessionPersistence: true });
      const gate = live('a').gate();
      const a = mgr.sendMessage('a', 'x');
      await until(() => live('a').sends.length === 1);
      const b = other.sendMessage('b', 'y');
      await until(() => !!other.getStatus('b').workspace?.waitingSince);
      expect(other.getStatus('b').workspace?.holders).toMatchObject([{ session: 'a', local: false }]);
      gate.open();
      await Promise.all([a, b]);
      expect(timeline).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
    } finally {
      await other.shutdown();
    }
  });
});

describe('an orchestrated session', () => {
  it("holds the workspace for its whole send, and its executor's tasks run under that hold", async () => {
    await mgr.startSession({
      name: 'o',
      cwd: tmpDir,
      engine: 'agy',
      executor: 'codex',
      noSessionPersistence: true,
    });
    await start('w');
    const planner = live('o');
    const plannerGate = planner.gate();
    planner.replies.push('All done.');
    const execGate = live('o-executor').gate();

    const o = mgr.sendMessage('o', 'add a function');
    await until(() => planner.sends.length === 1);
    // The planner is read-only; the hold is the orchestrated send's, because its executor writes.
    expect(mgr.getStatus('o').workspace?.holders).toMatchObject([{ session: 'o', kind: 'orchestration' }]);
    const w = mgr.sendMessage('w', 'edit');
    await until(() => waiting('w'));

    plannerGate.open('<executor-task>write add.ts</executor-task>');
    await until(() => live('o-executor').sends.length === 1);
    expect(
      mgr
        .getStatus('w')
        .workspace?.holders.map((h) => h.session)
        .sort(),
    ).toEqual(['o', 'o-executor']);
    expect(live('w').sends).toHaveLength(0);

    execGate.open('wrote add.ts');
    const [ro, rw] = await Promise.all([o, w]);
    expect(ro.output).toBe('All done.');
    expect(ro.orchestration?.tasks).toEqual([{ task: 'write add.ts', ok: true, output: 'wrote add.ts' }]);
    expect(timeline).toEqual([
      'o:start',
      'o:end',
      'o-executor:start',
      'o-executor:end',
      'o:start',
      'o:end',
      'w:start',
      'w:end',
    ]);
    expect(rw.workspaceWaitMs).toBeGreaterThan(0);
    // The executor's turn runs in its orchestrated session's lineage.
    const [execLineage] = live('o-executor').lineages;
    const chain = JSON.parse(execLineage!) as string[];
    expect(chain).toHaveLength(2);
    expect(chain[0]).toMatch(/\/o-executor$/);
    expect(chain[1]).toMatch(/\/o$/);
  });
});

describe('a turn never leaves the workspace held or another turn waiting forever', () => {
  it('when its session is stopped mid-turn', async () => {
    await start('a');
    await start('b');
    live('a').gate();
    const a = mgr.sendMessage('a', 'x').catch((e: Error) => e);
    await until(() => live('a').sends.length === 1);
    const b = mgr.sendMessage('b', 'y');
    await until(() => waiting('b'));
    await mgr.stopSession('a');
    expect((await b).output).toBe('ok');
    expect(await a).toBeInstanceOf(Error);
  });

  it('when its session is stopped and its engine never answers the turn', async () => {
    await start('a');
    await start('b');
    live('a').hangOnStop = true;
    live('a').gate();
    void mgr.sendMessage('a', 'x').catch(() => undefined);
    await until(() => live('a').sends.length === 1);
    const b = mgr.sendMessage('b', 'y');
    await until(() => waiting('b'));
    await mgr.stopSession('a');
    expect((await b).output).toBe('ok');
  });

  it("not before a timed-out turn's engine process has exited", async () => {
    await start('a');
    await start('b');
    const s = live('a');
    s.replies.push(async () => {
      // The turn gives up while its process is still being stopped.
      s.busy = true;
      setTimeout(() => (s.busy = false), 400);
      throw new Error('codex timed out after 5000ms');
    });
    const a = mgr.sendMessage('a', 'x').catch((e: Error) => e);
    await until(() => live('a').sends.length === 1);
    const b = mgr.sendMessage('b', 'y');
    expect(((await a) as Error).message).toMatch(/timed out/);
    await tick(200);
    expect(live('b').sends).toHaveLength(0);
    await b;
    expect(timeline.indexOf('b:start')).toBeGreaterThan(timeline.indexOf('a:end'));
    expect(s.busy).toBe(false);
  });

  // A timed-out send only stops waiting on these engines: the turn goes on in the engine's own process.
  it.each([
    ['claude', 'turnRunning'],
    ['codex-app', 'turnActive'],
  ] as const)('not while the turn a send timed out on still runs (%s)', async (engine, flag) => {
    await start('a', { engine });
    await start('b');
    const s = live('a') as ScriptedSession & { turnRunning?: boolean; turnActive?: boolean };
    s.replies.push(async () => {
      s[flag] = true;
      throw new Error('Timeout waiting for response');
    });
    await expect(mgr.sendMessage('a', 'x')).rejects.toThrow(/Timeout waiting/);
    const b = mgr.sendMessage('b', 'y');
    await tick(300);
    expect(live('b').sends).toHaveLength(0);
    s[flag] = false;
    expect((await b).output).toBe('ok');
  });

  it('when the waiting session is stopped, or interrupted', async () => {
    await start('a');
    await start('b');
    await start('c');
    const gate = live('a').gate();
    const a = mgr.sendMessage('a', 'x');
    await until(() => live('a').sends.length === 1);

    const b = mgr.sendMessage('b', 'y').catch((e: Error) => e);
    await until(() => waiting('b'));
    await mgr.stopSession('b');
    expect(((await b) as Error).message).toMatch(/Session 'b' was stopped while its turn waited for the workspace/);

    const c = mgr.sendMessage('c', 'z').catch((e: Error) => e);
    await until(() => waiting('c'));
    expect(await mgr.interruptSession('c')).toEqual({ interrupted: true });
    expect(((await c) as Error).message).toMatch(/interrupted while its turn waited/);
    expect(live('c').sends).toHaveLength(0);

    gate.open();
    await a;
    expect(mgr.getStatus('a').workspace).toMatchObject({ holders: [], waiting: 0 });
  });

  it('when its turn fails', async () => {
    await start('a');
    await start('b');
    live('a').replies.push(async () => {
      await tick(50);
      throw new Error('engine crashed');
    });
    const a = mgr.sendMessage('a', 'x').catch((e: Error) => e);
    await until(() => live('a').sends.length === 1);
    const b = mgr.sendMessage('b', 'y');
    expect(((await a) as Error).message).toBe('engine crashed');
    expect((await b).output).toBe('ok');
  });

  it('when the wait passes its timeout: the send fails, saying who holds the workspace', async () => {
    await start('a');
    await start('b', { workspaceLockTimeoutMs: 100 });
    const gate = live('a').gate();
    const a = mgr.sendMessage('a', 'x');
    await until(() => live('a').sends.length === 1);
    const err = await mgr.sendMessage('b', 'y').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceBusyError);
    expect((err as Error).message).toMatch(/Session 'b' waited 0s for workspace .* held by session 'a' \(turn since/);
    expect(live('b').sends).toHaveLength(0);
    gate.open();
    await a;
  });
});

describe('the policy', () => {
  it('is refused at start when it is not one the manager knows', async () => {
    await expect(start('x', { workspaceLock: 'serial' as never })).rejects.toThrow(/workspaceLock must be one of/);
    await expect(start('y', { workspaceLockTimeoutMs: -1 })).rejects.toThrow(/workspaceLockTimeoutMs/);
  });

  it('comes from the defaults file when the caller leaves it out, and an executor follows its session', async () => {
    fs.writeFileSync(process.env.CLAWO_CONFIG!, JSON.stringify({ engines: { codex: { workspaceLock: 'off' } } }));
    await start('a');
    expect(live('a').config.workspaceLock).toBe('off');
    await mgr.startSession({
      name: 'o',
      cwd: tmpDir,
      engine: 'agy',
      executor: 'codex',
      workspaceLock: 'off',
      noSessionPersistence: true,
    });
    expect(live('o-executor').config.workspaceLock).toBe('off');
  });
});

describe('a goal', () => {
  it('holds its workspace while active, so a writer waits until it completes', async () => {
    await start('g', { engine: 'agy' });
    await start('w');
    const gate = live('g').gate();
    const goal = mgr.goalSession('g')!;
    await goal.setGoal({ objective: 'make the tests pass' });
    await until(() => live('g').sends.length === 1);
    expect(mgr.getStatus('g').workspace?.holders).toMatchObject([{ session: 'g', kind: 'goal' }]);
    const w = mgr.sendMessage('w', 'edit');
    await until(() => waiting('w'));
    // The goal's own session may still be sent to: it is the holder.
    gate.open('Tests pass.\nGOAL COMPLETE');
    await w;
    expect(timeline).toEqual(['g:start', 'g:end', 'w:start', 'w:end']);
    expect((await goal.getGoal())?.status).toBe('complete');
  });
});

describe('a rewind that restores files', () => {
  it('waits for the workspace like a writing turn', async () => {
    await start('a');
    await start('r');
    await start('q');
    const gate = live('a').gate();
    const a = mgr.sendMessage('a', 'x');
    await until(() => live('a').sends.length === 1);
    const rewound = mgr.rewindSession('r', { turns: 1, files: true });
    await until(() => waiting('r'));
    expect(timeline).not.toContain('r:rewind');
    // Without files it touches only the conversation, and does not wait.
    expect(await mgr.rewindSession('q', { turns: 1 })).toMatchObject({ ok: true, filesRestored: false });
    gate.open();
    await a;
    expect(await rewound).toMatchObject({ ok: true, filesRestored: true });
  });
});

describe('a fan-out', () => {
  const run = (agents: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) =>
    new Fanout({ task: 'edit file.txt', projectDir: tmpDir, agents: agents as never, ...extra }, mgr).run();

  /** Each agent's turn, as a span of the timeline. */
  function overlapped(a: string, b: string): boolean {
    const sa = timeline.findIndex((e) => e.endsWith(`-${a}:start`));
    const ea = timeline.findIndex((e) => e.endsWith(`-${a}:end`));
    const sb = timeline.findIndex((e) => e.endsWith(`-${b}:start`));
    const eb = timeline.findIndex((e) => e.endsWith(`-${b}:end`));
    return sa < eb && sb < ea;
  }

  /** Every agent's reply waits a little, so two that may run at once do. */
  async function withSlowReplies<T>(fn: () => Promise<T>): Promise<T> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const make = (mgr as any)._createSession as (engine: string, config: SessionConfig) => ISession;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (mgr as any)._createSession = (engine: string, config: SessionConfig): ISession => {
      const s = make(engine, config) as ScriptedSession;
      s.replies.push(async () => {
        await tick(60);
        return 'edited';
      });
      return s;
    };
    return fn();
  }

  it('runs writable agents in one directory one at a time, and read-only agents at once', async () => {
    const result = await withSlowReplies(() =>
      run([
        { name: 'w1', engine: 'codex' },
        { name: 'w2', engine: 'codex' },
        { name: 'r1', engine: 'codex', sandboxMode: 'read-only' },
        { name: 'r2', engine: 'codex', sandboxMode: 'read-only' },
      ]),
    );
    expect(result.results.every((r) => r.ok)).toBe(true);
    expect(overlapped('w1', 'w2')).toBe(false);
    expect(overlapped('r1', 'r2')).toBe(true);
    expect(result.results.filter((r) => r.workspaceWaitMs).map((r) => r.agent)).toHaveLength(1);
  });

  it("with workspaceLock 'off' runs writable agents at once", async () => {
    const result = await withSlowReplies(() =>
      run(
        [
          { name: 'w1', engine: 'codex' },
          { name: 'w2', engine: 'codex' },
        ],
        { workspaceLock: 'off' },
      ),
    );
    expect(result.results.every((r) => r.ok)).toBe(true);
    expect(overlapped('w1', 'w2')).toBe(true);
  });
});
