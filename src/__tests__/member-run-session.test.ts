/**
 * Members that run as a mode or through an engine command, on the session
 * manager with scripted sessions: a swarm worker added with `mode`, `command`,
 * `model` and `effort`; the swarm's posts never pushed in front of a command;
 * an orchestrated session's tasks on the engines `executor.engines` and
 * `<executor-task engine mode command>` name; a goal's turns through a command.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { TURN_NOTE_RE } from '../turn-limits.js';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  CostBreakdown,
  EffortLevel,
  EngineCommand,
  ISession,
  SessionConfig,
  SessionSendOptions,
  SessionStats,
  TurnResult,
} from '../types.js';
import type { NativeModes } from '../modes.js';

const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-members-home-'));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
process.env.CLAWO_FORUM_SPOOL_ROOT = path.join(FAKE_HOME, 'spool');

const { SessionManager } = await import('../session-manager.js');
type SessionManager = InstanceType<typeof SessionManager>;

afterAll(() => fs.rmSync(FAKE_HOME, { recursive: true, force: true }));

type Reply = string | ((message: string) => string | Promise<string>);

/** The commands every scripted engine lists. */
const LISTED: EngineCommand[] = [
  { name: 'review', source: 'builtin', startsTurn: true },
  { name: 'boost', source: 'builtin', startsTurn: true },
];

/** A session that answers from a script, takes commands in its messages, and runs boost natively. */
class ScriptedSession extends EventEmitter implements ISession {
  readonly commandStyle = 'text' as const;
  readonly nativeModes: NativeModes = {
    boost: { command: 'boost', completes: 'turn', readOnlyOk: true, verified: true },
  };
  sends: string[] = [];
  replies: Reply[] = [];
  turns = 0;
  costUsd = 0;
  interrupts = 0;
  stopped = false;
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
  get isBusy() {
    return false;
  }
  async start(): Promise<this> {
    return this;
  }
  stop(): void {
    this.stopped = true;
  }
  pause(): void {}
  resume(): void {}
  interruptRun(): boolean {
    this.interrupts++;
    return true;
  }
  async listCommands(): Promise<EngineCommand[]> {
    return LISTED;
  }
  async send(message: string | unknown[], _options?: SessionSendOptions): Promise<TurnResult> {
    // The turn's limits note (turn-limits.test.ts) is left out of what the session records.
    const text = String(message).replace(TURN_NOTE_RE, '');
    this.sends.push(text);
    const next = this.replies.shift() ?? 'ok';
    const reply = typeof next === 'function' ? await next(text) : next;
    this.turns++;
    this.costUsd += 0.25;
    this.emit('text', reply);
    return { text: reply, event: { type: 'result', result: reply } };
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
let mgr: SessionManager;
let byName: Map<string, ScriptedSession[]>;
let script: Map<string, Reply[]>;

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
    s.replies.push(...(script.get(config.name!) ?? []));
    script.delete(config.name!);
    byName.set(config.name!, [...(byName.get(config.name!) ?? []), s]);
    return s;
  };
  return m;
}

const live = (name: string): ScriptedSession => byName.get(name)!.at(-1)!;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const runtime = (m: SessionManager, name = 'c') => (m as any)._swarms.get(name);

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const ADD = (name: string, extra = '') =>
  `<swarm-add name="${name}" workspace="inherit" read-only="false"${extra}>\nYou own ${name}.\n</swarm-add>`;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-members-'));
  byName = new Map();
  script = new Map();
  mgr = newManager();
});

afterEach(async () => {
  await mgr.shutdown();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(path.join(FAKE_HOME, '.claw-orchestrator', 'swarms'), { recursive: true, force: true });
});

describe('a swarm worker', () => {
  const startCoordinator = () => mgr.startSession({ name: 'c', cwd: tmpDir, engine: 'claude', swarm: true });

  it('added with a command, a model and an effort, runs each turn through the command, its posts after it', async () => {
    script.set('c', [ADD('w', ' model="m2" effort="high" command="/review"'), 'thanks']);
    script.set('c-w', ['<swarm-post to="coordinator">[done] reviewed</swarm-post>']);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => live('c').sends.some((s) => s.includes('[done] reviewed')));
    const w = live('c-w');
    expect(w.config).toMatchObject({ model: 'm2', effort: 'high' });
    expect(w.sends[0].startsWith('/review ')).toBe(true);
    expect(w.sends[0]).toContain('<swarm-board');
    expect(w.sends[0]).toContain('You own w.');
    // One turn, its post on the board once: the turn's sends hand over nothing of their own.
    expect(mgr.swarmStatus('c')!.members).toContainEqual(
      expect.objectContaining({ name: 'w', command: '/review', turns: 1, pending: 0 }),
    );
    expect(mgr.swarmBoard('c').filter((p) => p.from === 'w')).toHaveLength(1);
  });

  it("added with a mode, runs each turn as it, the posts the mode's task, and its reply goes to the coordinator", async () => {
    script.set('c', [ADD('w', ' mode="boost"'), 'thanks']);
    script.set('c-w', ['boosted the parser']);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => live('c').sends.some((s) => s.includes('boosted the parser')));
    const w = live('c-w');
    expect(w.config.mode).toBe('boost');
    // The native route: the turn goes through the engine's /boost, with the board as its task.
    expect(w.sends).toHaveLength(1);
    expect(w.sends[0].startsWith('/boost ')).toBe(true);
    expect(w.sends[0]).toContain('<swarm-board');
    expect(w.sends[0]).toContain('You own w.');
    // Its posts were handed once, its reply posted once.
    expect(mgr.swarmStatus('c')!.members).toContainEqual(
      expect.objectContaining({ name: 'w', mode: 'boost', turns: 1, pending: 0 }),
    );
    expect(mgr.swarmBoard('c').filter((p) => p.from === 'w')).toHaveLength(1);
  });

  it("is not added with a command its engine does not list, or with a source its swarm's engines leave out", async () => {
    script.set('c', [`${ADD('w', ' command="/nope"')}\n${ADD('v', ' mode="boost@agy"')}`, 'noted', 'noted']);
    await mgr.startSession({ name: 'c', cwd: tmpDir, engine: 'claude', swarm: { engines: ['claude'] } });
    await mgr.sendMessage('c', 'go');
    const told = () => live('c').sends.join('\n');
    await until(() => told().includes('there is no command /nope') && told().includes('runs on agy'));
    expect(told()).toContain('w could not start');
    expect(told()).toContain("and this swarm's workers run only on claude");
    expect(mgr.hasSession('c-w')).toBe(false);
    expect(byName.has('c-v')).toBe(false);
  });

  it('is not added with a command that runs in a paid cloud or posts outside this machine', async () => {
    script.set('c', [
      `${ADD('w', ' command="/code-review ultra"')}\n${ADD('v', ' command="/code-review high --comment"')}`,
      'noted',
      'noted',
    ]);
    await mgr.startSession({ name: 'c', cwd: tmpDir, engine: 'claude', swarm: { engines: ['claude'] } });
    await mgr.sendMessage('c', 'go');
    const told = () => live('c').sends.join('\n');
    await until(() => told().includes('paid cloud') && told().includes('posts outside this machine'));
    expect(byName.has('c-w')).toBe(false);
    expect(byName.has('c-v')).toBe(false);
  });

  it("hands its mode only to the swarm's engines, as a run's member hands its to its session's", async () => {
    script.set('c', [ADD('w')]);
    await mgr.startSession({ name: 'c', cwd: tmpDir, engine: 'claude', swarm: { engines: ['claude', 'codex'] } });
    await mgr.sendMessage('c', 'go');
    await until(() => mgr.hasSession('c-w'));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const host = (mgr as any)._modeHost;
    expect(host.session('c-w').allowedEngines).toEqual(['claude', 'codex']);

    await mgr.startSession({ name: 'p', cwd: tmpDir, engine: 'claude', delegation: { engines: ['codex'] } });
    await mgr.startSession({ name: 'm', cwd: tmpDir, engine: 'claude', ownerRunId: 'run-x' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    Object.defineProperty(mgr as any, 'kernel', {
      value: { get: (id: string) => (id === 'run-x' ? { parentSession: 'p' } : undefined) },
    });
    expect(host.session('m').allowedEngines).toEqual(['codex']);

    // An executor's tasks: its own engine and executor.engines; its own alone when the spec lists none.
    await mgr.startSession({
      name: 'o',
      cwd: tmpDir,
      engine: 'agy',
      executor: { engine: 'codex', engines: ['grok'] },
      noSessionPersistence: true,
    });
    expect(host.session('o-executor').allowedEngines).toEqual(['codex', 'grok']);
    await mgr.startSession({ name: 'q', cwd: tmpDir, engine: 'agy', executor: 'codex', noSessionPersistence: true });
    expect(host.session('q-executor').allowedEngines).toEqual(['codex']);
  });

  it('is handed no posts in front of a command its send runs, nor of a message that is a command', async () => {
    script.set('c', [ADD('w')]);
    script.set('c-w', ['first']);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => live('c-w').sends.length === 1 && mgr.swarmStatus('c')!.state === 'waiting');
    // Held: no turn is started for the posts while the test sends its own.
    runtime(mgr).state.paused = true;
    runtime(mgr).post('coordinator', ['w'], 'news for w');
    await mgr.sendMessage('c-w', 'check it', { command: '/review' });
    expect(live('c-w').sends.at(-1)).toBe('/review check it');
    await mgr.sendMessage('c-w', '/compact');
    expect(live('c-w').sends.at(-1)).toBe('/compact');
    // A plain message carries them.
    await mgr.sendMessage('c-w', 'and now');
    expect(live('c-w').sends.at(-1)).toContain('news for w');
    expect(live('c-w').sends.at(-1)).toContain('<swarm-board');
  });
});

describe("an orchestrated session's tasks", () => {
  const start = (executor: Record<string, unknown>) =>
    mgr.startSession({
      name: 'o',
      cwd: tmpDir,
      engine: 'agy',
      executor: executor as never,
      noSessionPersistence: true,
    });

  it('take the executor engines in turn, or the one they name, and run as their mode or command', async () => {
    await start({ engine: 'codex', engines: ['codex', 'grok'] });
    script.set('o-executor-grok', ['g1', 'reviewed y', 'boosted z']);
    live('o').replies.push(
      [
        '<executor-task>t1</executor-task>',
        '<executor-task>t2</executor-task>',
        '<executor-task>t3</executor-task>',
        '<executor-task engine="claude">x</executor-task>',
        '<executor-task engine="grok" command="/review">y</executor-task>',
        '<executor-task mode="boost">z</executor-task>',
      ].join('\n'),
      'all done',
    );
    live('o-executor').replies.push('c1', 'c3');
    const out = await mgr.sendMessage('o', 'do it all');
    expect(out.output).toBe('all done');
    expect(live('o-executor').sends).toEqual(['t1', 't3']);
    const grok = live('o-executor-grok');
    expect(grok.engine).toBe('grok');
    expect(grok.config.executorOf).toBe('o');
    expect(grok.sends).toEqual(['t2', '/review y', '/boost z']);
    expect(byName.has('o-executor-claude')).toBe(false);
    expect(out.orchestration!.tasks).toEqual([
      { task: 't1', ok: true, output: 'c1', engine: 'codex' },
      { task: 't2', ok: true, output: 'g1', engine: 'grok' },
      { task: 't3', ok: true, output: 'c3', engine: 'codex' },
      {
        task: 'x',
        ok: false,
        output: '',
        error: expect.stringMatching(/runs tasks only on codex, codex, grok, not claude/),
        engine: 'claude',
      },
      { task: 'y', ok: true, output: 'reviewed y', engine: 'grok', command: '/review' },
      { task: 'z', ok: true, output: expect.stringContaining('boosted z'), engine: 'grok', mode: 'boost' },
    ]);
    expect(live('o').sends[1]).toContain('<executor-report task="2" ok="true" engine="grok">');
    // Every executor stops with the session.
    await mgr.stopSession('o');
    expect(grok.stopped).toBe(true);
    expect(mgr.hasSession('o-executor-grok')).toBe(false);
  });

  it("gives the executor's command only to executors on its engine, and interrupts the one at work", async () => {
    await start({ engine: 'agy', turnCommand: '/boost', engines: ['codex'] });
    expect(live('o-executor').config.turnCommand).toBe('/boost');
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    script.set('o-executor-codex', [
      async () => {
        await held;
        return 'stopped half way';
      },
    ]);
    live('o').replies.push('<executor-task>long job</executor-task>');
    const sent = mgr.sendMessage('o', 'go');
    await until(() => byName.get('o-executor-codex')?.at(-1)?.sends.length === 1);
    const codex = live('o-executor-codex');
    expect(codex.config.turnCommand).toBeUndefined();
    expect(await mgr.interruptSession('o')).toEqual({ interrupted: true });
    expect(codex.interrupts).toBe(1);
    release();
    expect((await sent).error).toBe('interrupted');
  });
});

describe("a goal's turns", () => {
  it("go through the session's command on clawo's goal loop", async () => {
    await mgr.startSession({
      name: 'g',
      cwd: tmpDir,
      engine: 'agy',
      turnCommand: '/boost',
      noSessionPersistence: true,
    });
    live('g').replies.push('GOAL COMPLETE');
    const goal = mgr.goalSession('g')!;
    await goal.setGoal({ objective: 'make it fast' });
    await until(() => live('g').sends.length === 1);
    expect(live('g').sends[0].startsWith('/boost ')).toBe(true);
    expect(live('g').sends[0]).toContain('make it fast');
    // The same adapter while the session is the same.
    expect(mgr.goalSession('g')).toBe(goal);

    await mgr.startSession({ name: 'p', cwd: tmpDir, engine: 'agy', noSessionPersistence: true });
    live('p').replies.push('GOAL COMPLETE');
    await mgr.goalSession('p')!.setGoal({ objective: 'make it fast' });
    await until(() => live('p').sends.length === 1);
    expect(live('p').sends[0].startsWith('/')).toBe(false);
  });
});
