/**
 * Modes through the session manager: a send with `mode` (and a session whose
 * every message runs as one) on its native route, through the per-send command
 * path, and on a source route, in a child that works for the session (its
 * spend in the session's tree, held to reading when the session is, stopped
 * when the send returns, interrupted with it); what a start and a send refuse;
 * and the wave-1 follow-ups: command aliases, a listing read again before a
 * refusal, the messages waiting for a session inside its turnCommand's turn,
 * and the goal commands' default time. Sessions are scripted fakes.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { TURN_NOTE_RE } from '../turn-limits.js';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  CommandOutcome,
  CostBreakdown,
  EffortLevel,
  EngineCommand,
  ISession,
  SessionConfig,
  SessionSendOptions,
  SessionStats,
  TurnResult,
} from '../types.js';
import { SESSION_EVENT } from '../constants.js';
import type { NativeModes } from '../modes.js';
import { AGY_NATIVE_MODES } from '../persistent-agy-session.js';
import { CODEX_NATIVE_MODES } from '../persistent-codex-session.js';
import { CLAUDE_NATIVE_MODES } from '../persistent-session.js';
import { tableCommandTiming } from '../command-timeouts.js';
import { claudeCommandList } from '../claude-commands.js';

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'clawo-session-modes-'));
process.env.HOME = path.join(ROOT, 'home');
process.env.USERPROFILE = process.env.HOME;
fs.mkdirSync(process.env.HOME);
process.env.CLAWO_WF_DIR = path.join(ROOT, 'wf');
process.env.CLAWO_FORUM_SPOOL_ROOT = path.join(ROOT, 'spool');
const savedConfig = process.env.CLAWO_CONFIG;
const savedRuns = process.env.CLAWO_RUNS_DIR;
const { SessionManager } = await import('../session-manager.js');
type SessionManager = InstanceType<typeof SessionManager>;
// `auto` reads a source engine's quota before it calls it; a reader runs the engine's CLI, so none here.
const { quotaEngines, unregisterQuotaReader } = await import('../engine-quota.js');
for (const engine of quotaEngines()) unregisterQuotaReader(engine);

const MIN = 60_000;

/** What a fake session can do. */
interface Spec {
  commands?: EngineCommand[];
  /** A second listing, given only when it is read past its cache. */
  freshCommands?: EngineCommand[];
  nativeModes?: NativeModes;
  /** What each turn costs, in USD. */
  turnCost?: number;
  /** The `member_usage` each turn's result reports. */
  members?: { conversations: number; tokensIn: number; tokensOut: number; costUsd: number };
  /** Each send waits until `release()`. */
  hold?: boolean;
  /** Commands are calls of their own (Codex): each costs this much, as the engine counts it. */
  rpc?: { costUsd: number };
  /** Background work its turns left running, not reported back. */
  background?: number;
  /** What each turn does to the session's directory. */
  onSend?: (cwd: string) => void;
}

class FakeSession extends EventEmitter implements ISession {
  sessionId?: string = 'fake-1';
  busy = false;
  turns = 0;
  cost = 0;
  stopped = false;
  interrupted = 0;
  sends: Array<{ message: string; timeout?: number }> = [];
  freshReads = 0;
  readonly commandStyle: 'text' | 'rpc';
  listCommands?: (opts?: { fresh?: boolean }) => Promise<EngineCommand[]>;
  runCommand?: (name: string, args?: string) => Promise<CommandOutcome>;
  pendingBackground?: () => number;
  readonly nativeModes?: NativeModes;
  private waiting: Array<() => void> = [];

  constructor(
    readonly engine: string,
    readonly config: SessionConfig,
    private readonly spec: Spec,
  ) {
    super();
    this.nativeModes = spec.nativeModes;
    this.commandStyle = spec.rpc ? 'rpc' : 'text';
    const rpc = spec.rpc;
    if (rpc) {
      this.runCommand = async (name, args) => {
        this.sends.push({ message: `${name} ${args ?? ''}`.trim() });
        this.turns++;
        this.cost += rpc.costUsd;
        return { name, ok: true, text: `${name}: two findings`, startedTurn: true };
      };
    }
    const background = spec.background;
    if (background !== undefined) this.pendingBackground = () => (this.stopped ? 0 : background);
    if (spec.commands) {
      this.listCommands = async (opts) => {
        if (opts?.fresh) this.freshReads++;
        return opts?.fresh && spec.freshCommands ? spec.freshCommands : spec.commands!;
      };
    }
  }
  applyTurnCommand(command: string, message: string): string {
    return `/${command}${message ? ` ${message}` : ''}`;
  }
  release(): void {
    for (const r of this.waiting.splice(0)) r();
  }
  get isReady() {
    return !this.stopped;
  }
  get isPaused() {
    return false;
  }
  get isBusy() {
    return this.busy;
  }
  get pid() {
    return undefined;
  }
  async start(): Promise<this> {
    return this;
  }
  stop(): void {
    this.stopped = true;
    this.release();
  }
  pause(): void {}
  resume(): void {}
  async interrupt(): Promise<boolean> {
    this.interrupted++;
    this.release();
    return true;
  }
  async send(sent: string | unknown[], options?: SessionSendOptions): Promise<TurnResult> {
    // The turn's limits note (turn-limits.test.ts) is left out of what the session records.
    const message = String(sent).replace(TURN_NOTE_RE, '');
    this.sends.push({ message, timeout: options?.timeout });
    if (this.spec.hold) await new Promise<void>((r) => this.waiting.push(r));
    this.spec.onSend?.(this.config.cwd ?? ROOT);
    this.turns++;
    this.cost += this.spec.turnCost ?? 0;
    const event = {
      type: 'result',
      result: `done: ${message}`,
      ...(this.spec.members ? { member_usage: this.spec.members } : {}),
    };
    this.emit(SESSION_EVENT.RESULT, event);
    return { text: `done: ${message}`, event };
  }
  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    return {
      turns: this.turns,
      turnsSucceeded: this.turns,
      toolCalls: 0,
      toolErrors: 0,
      tokensIn: this.turns * 10,
      tokensOut: this.turns * 2,
      cachedTokens: 0,
      costUsd: this.cost,
      isReady: true,
      startTime: null,
      lastActivity: null,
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
      model: 'mock',
      tokensIn: this.turns * 10,
      tokensOut: this.turns * 2,
      cachedTokens: 0,
      pricing: { inputPer1M: 0, outputPer1M: 0, cachedPer1M: 0 },
      breakdown: { inputCost: 0, cachedCost: 0, outputCost: 0 },
      totalUsd: this.cost,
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

let mgr: SessionManager;
let made: Map<string, FakeSession>;
/** What each session gets when the manager makes it, by name; by engine for a name not listed. */
let specs: Map<string, Spec>;
let forumN = 0;

const AGY_LISTING: EngineCommand[] = [
  { name: 'boost', source: 'builtin', startsTurn: true, defaultTimeoutMs: 60 * MIN },
  { name: 'teamwork', source: 'builtin', startsTurn: true, defaultTimeoutMs: 240 * MIN },
];
const AGY: Spec = { commands: AGY_LISTING, nativeModes: AGY_NATIVE_MODES, turnCost: 0.5 };

function newManager(): SessionManager {
  const m = new SessionManager({
    claudeBin: 'mock-claude',
    maxConcurrentSessions: 8,
    sessionTtlMinutes: 120,
    defaultPermissionMode: 'acceptEdits',
    defaultEffort: 'auto',
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (m as any)._createSession = (engine: string, config: SessionConfig): ISession => {
    const spec = specs.get(config.name) ?? specs.get(`engine:${engine}`) ?? {};
    const s = new FakeSession(engine, config, spec);
    made.set(config.name, s);
    return s;
  };
  return m;
}

const fake = (name: string): FakeSession => made.get(name)!;
const start = (name: string, engine: string, extra: Partial<SessionConfig> = {}, spec?: Spec) => {
  if (spec) specs.set(name, spec);
  return mgr.startSession({
    name,
    cwd: ROOT,
    engine: engine as SessionConfig['engine'],
    noSessionPersistence: true,
    ...extra,
  });
};
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await settle(10);
  return cond();
};

beforeEach(() => {
  process.env.CLAWO_STANDING_FORUM = `fm-agents-modes-t${++forumN}`;
  process.env.CLAWO_RUNS_DIR = path.join(ROOT, `runs-${forumN}`);
  process.env.CLAWO_CONFIG = path.join(ROOT, 'no-config.json');
  made = new Map();
  specs = new Map([['engine:agy', AGY]]);
  mgr = newManager();
});

afterEach(async () => {
  await mgr.shutdown();
});

afterAll(() => {
  if (savedConfig === undefined) delete process.env.CLAWO_CONFIG;
  else process.env.CLAWO_CONFIG = savedConfig;
  if (savedRuns === undefined) delete process.env.CLAWO_RUNS_DIR;
  else process.env.CLAWO_RUNS_DIR = savedRuns;
  fs.rmSync(ROOT, { recursive: true, force: true });
});

// ─── native ─────────────────────────────────────────────────────────────────

describe('a send with a mode, on its native route', () => {
  it("goes through the engine's command, at the command's time, and says what ran", async () => {
    await start('a', 'agy', {}, { ...AGY, members: { conversations: 2, tokensIn: 5, tokensOut: 1, costUsd: 0.2 } });
    const out = await mgr.sendMessage('a', 'speed it up', { mode: 'boost' });
    expect(fake('a').sends).toEqual([{ message: '/boost speed it up', timeout: 60 * MIN }]);
    expect(out.output).toBe('done: /boost speed it up');
    expect(out.mode).toMatchObject({
      verb: 'boost',
      route: { kind: 'native', engine: 'agy', command: 'boost' },
      status: 'done',
      costUsd: 0.5,
    });
    expect(out.mode!.members.map((m) => [m.name, m.costUsd])).toEqual([
      ['a', 0.3],
      ['a-agents', 0.2],
    ]);
  });

  it('runs every message of a session with a mode as it, but a command, a plan or a command per send as they are', async () => {
    await start('a', 'agy', { mode: 'boost' });
    await mgr.sendMessage('a', 'first');
    await mgr.sendMessage('a', '/teamwork second');
    await mgr.sendMessage('a', 'third', { command: 'teamwork' });
    expect(fake('a').sends.map((s) => s.message)).toEqual(['/boost first', '/teamwork second', '/teamwork third']);
  });

  it('refuses on a session whose jsonSchema decides how its messages run', async () => {
    await start('j', 'agy', { jsonSchema: '{"type":"object"}' });
    await expect(mgr.sendMessage('j', 'x', { mode: 'boost' })).rejects.toThrow(
      /jsonSchema decides how its messages run/,
    );
    expect(fake('j').sends).toEqual([]);
  });

  it("reports what a Codex review, a call of the engine's own, spent: the session's counters as it ran", async () => {
    await start('cx', 'codex', {}, { rpc: { costUsd: 0.4 }, nativeModes: CODEX_NATIVE_MODES });
    const out = await mgr.sendMessage('cx', 'the auth change', { mode: 'review' });
    expect(fake('cx').sends).toEqual([{ message: 'review the auth change' }]);
    expect(out.mode).toMatchObject({ route: { kind: 'native', rpc: 'review' }, costUsd: 0.4 });
    expect(out.mode!.members[0]).toMatchObject({ name: 'cx', costUsd: 0.4, tokensIn: 10, tokensOut: 2 });
    expect(out.usage).toEqual({ tokensIn: 10, tokensOut: 2, costUsd: 0.4 });
  });
});

describe("a native mode's contract", () => {
  it('refutes a turn that changed the tests the contract runs, as a run is refuted', async () => {
    const repo = fs.mkdtempSync(path.join(ROOT, 'repo-'));
    const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe' });
    git('init', '-q');
    fs.mkdirSync(path.join(repo, 'test'));
    fs.writeFileSync(path.join(repo, 'test', 'a.test.js'), 'assert(false)\n');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
    const contract = { checks: [{ id: 'tests', type: 'command', cmd: 'true' }] } as never;
    // The turn "passes" by rewriting the test.
    await start(
      't',
      'agy',
      { cwd: repo },
      {
        nativeModes: { boost: { command: 'boost', completes: 'turn', readOnlyOk: true, verified: true } },
        commands: [{ name: 'boost', source: 'builtin', startsTurn: true }],
        onSend: (cwd) => fs.writeFileSync(path.join(cwd, 'test', 'a.test.js'), 'assert(true)\n'),
      },
    );
    const out = await mgr.sendMessage('t', 'make the test pass', {
      mode: { verb: 'boost', route: 'native', contract },
    });
    expect(out.mode!.verdict).toBe('refuted');
    // It was told what the contract checks and that the tests were not its to change.
    expect(fake('t').sends[0].message).toContain('The runtime checks the work with these acceptance checks');
    expect(fake('t').sends[0].message).toContain('a run that changes or deletes one is refuted');
    // Left as it was, the same contract verifies.
    await start(
      'u',
      'agy',
      { cwd: repo },
      {
        nativeModes: { boost: { command: 'boost', completes: 'turn', readOnlyOk: true, verified: true } },
        commands: [{ name: 'boost', source: 'builtin', startsTurn: true }],
      },
    );
    const fine = await mgr.sendMessage('u', 'leave it', { mode: { verb: 'boost', route: 'native', contract } });
    expect(fine.mode!.verdict).toBe('verified');
  });
});

describe('background work a native mode left running past its end', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const internals = () => mgr as any;

  it('is stopped by starting the engine again on the same conversation, which keeps the session', async () => {
    await start('c', 'claude', { noSessionPersistence: false }, { background: 2 });
    const first = fake('c');
    const stopped = await internals()._stopModeBackground('c', internals().sessions.get('c'));
    expect(stopped).toBe(2);
    expect(first.stopped).toBe(true);
    expect(fake('c')).not.toBe(first);
    expect(fake('c').config.resumeSessionId).toBe('fake-1');
    expect(mgr.hasSession('c')).toBe(true);
  });

  it('is stopped with the engine process when the conversation cannot be resumed', async () => {
    await start('d', 'claude', {}, { background: 1 });
    const only = fake('d');
    only.sessionId = undefined;
    internals().sessions.get('d').claudeSessionId = undefined;
    expect(await internals()._stopModeBackground('d', internals().sessions.get('d'))).toBe(1);
    expect(only.stopped).toBe(true);
    expect(fake('d')).toBe(only);
  });

  it('is stopped with the engine process when the session keeps no transcript to resume', async () => {
    await start('n', 'claude', {}, { background: 1 });
    const only = fake('n');
    expect(await internals()._stopModeBackground('n', internals().sessions.get('n'))).toBe(1);
    expect(only.stopped).toBe(true);
    expect(fake('n')).toBe(only);
  });

  it('is left alone when there is none', async () => {
    await start('e', 'claude');
    expect(await internals()._stopModeBackground('e', internals().sessions.get('e'))).toBe(0);
    expect(fake('e').stopped).toBe(false);
  });
});

// ─── source ─────────────────────────────────────────────────────────────────

describe('a send with a mode, on a source route', () => {
  it('runs in a child on the engine that has it, counted in the session’s tree, and stopped after', async () => {
    await start('cx', 'codex', { maxBudgetUsd: 0.4 });
    const out = await mgr.sendMessage('cx', 'speed it up', { mode: 'boost' });
    const child = fake('cx-boost-1');
    expect(child.engine).toBe('agy');
    expect(child.config).toMatchObject({ cwd: ROOT, delegatedBy: 'cx', awaitBackground: true });
    expect(child.sends).toEqual([{ message: '/boost speed it up', timeout: 60 * MIN }]);
    expect(child.stopped).toBe(true);
    expect(mgr.hasSession('cx-boost-1')).toBe(false);
    expect(fake('cx').sends).toEqual([]);
    expect(out.mode).toMatchObject({ route: { kind: 'source', engine: 'agy', session: 'cx-boost-1' }, costUsd: 0.5 });
    // The child's spend stays on the session it worked for, under its cap.
    await expect(mgr.sendMessage('cx', 'next')).rejects.toThrow(/Budget exceeded for session "cx"/);
  });

  it('holds the child to reading when the session reads only', async () => {
    await start('ro', 'codex', { sandboxMode: 'read-only' });
    await mgr.sendMessage('ro', 'review the plan', { mode: 'boost' });
    expect(fake('ro-boost-1').config.sandboxMode).toBe('read-only');
    await expect(mgr.sendMessage('ro', 'x', { mode: 'teamwork@agy' })).rejects.toThrow(/read-only/);
  });

  it("carries the session's fallbackEngines, and names each child anew", async () => {
    await start('cx', 'codex', { fallbackEngines: ['claude'] });
    await mgr.sendMessage('cx', 'a', { mode: 'boost' });
    await mgr.sendMessage('cx', 'b', { mode: 'boost' });
    expect(fake('cx-boost-1').config.fallbackEngines).toEqual(['claude']);
    expect(made.has('cx-boost-2')).toBe(true);
  });

  it('stops the child’s turn when the session is interrupted, and the session waits meanwhile', async () => {
    specs.set('cx-boost-1', { ...AGY, hold: true });
    await start('cx', 'codex');
    const running = mgr.sendMessage('cx', 'x', { mode: 'boost' });
    expect(await until(() => made.get('cx-boost-1')?.sends.length === 1)).toBe(true);
    expect(mgr.listSessions().find((s) => s.name === 'cx')).toBeDefined();
    await mgr.interruptSession('cx');
    expect(fake('cx-boost-1').interrupted).toBeGreaterThan(0);
    await running;
    expect(fake('cx-boost-1').stopped).toBe(true);
  });
});

// ─── start ──────────────────────────────────────────────────────────────────

describe('a session with a mode, at start', () => {
  it('is refused with an executor, a swarm or a jsonSchema, and with a mode that cannot be read', async () => {
    await expect(start('e', 'agy', { mode: 'boost', executor: 'codex' })).rejects.toThrow(
      /mode and executor cannot be combined/,
    );
    await expect(start('j', 'agy', { mode: 'boost', jsonSchema: '{"type":"object"}' })).rejects.toThrow(
      /mode and jsonSchema cannot be combined/,
    );
    await expect(start('s', 'agy', { mode: 'boost', swarm: true as never })).rejects.toThrow(
      /mode and swarm cannot be combined/,
    );
    await expect(start('u', 'agy', { mode: 'nonsense' })).rejects.toThrow(/unknown mode 'nonsense'/);
    expect(made.has('e') || made.has('j') || made.has('s') || made.has('u')).toBe(false);
  });

  it('is never taken from the defaults file', async () => {
    const file = path.join(ROOT, `config-mode-${forumN}.json`);
    fs.writeFileSync(file, JSON.stringify({ defaults: { mode: 'boost' } }));
    process.env.CLAWO_CONFIG = file;
    await start('a', 'agy');
    expect(fake('a').config.mode).toBeUndefined();
  });
});

describe('ultracode', () => {
  it("is refused on an engine other than Claude Code, pointing to mode 'workflow'", async () => {
    await expect(start('a', 'agy', { ultracode: true })).rejects.toThrow(
      /ultracode is not supported on agy.*mode 'workflow'/,
    );
    await start('c', 'claude', { ultracode: true });
    expect(fake('c').config.ultracode).toBe(true);
  });

  it("is dropped on other engines when it came from the defaults file's general defaults", async () => {
    const file = path.join(ROOT, `config-uc-${forumN}.json`);
    fs.writeFileSync(file, JSON.stringify({ defaults: { ultracode: true } }));
    process.env.CLAWO_CONFIG = file;
    await start('a', 'agy');
    expect(fake('a').config.ultracode).toBeUndefined();
    await start('c', 'claude');
    expect(fake('c').config.ultracode).toBe(true);
  });
});

// ─── wave-1 follow-ups ──────────────────────────────────────────────────────

describe('a command per send', () => {
  it("is found by an alias the engine's listing gives, with the command's time", async () => {
    const listing: EngineCommand[] = [
      { name: 'code-review', aliases: ['review'], source: 'builtin', startsTurn: true, defaultTimeoutMs: 30 * MIN },
    ];
    await start('c', 'agy', {}, { commands: listing });
    await mgr.sendMessage('c', 'the diff', { command: 'review' });
    expect(fake('c').sends).toEqual([{ message: '/review the diff', timeout: 30 * MIN }]);
  });

  it('is found on Claude Code by an alias its initialize listing gives (`/review`)', async () => {
    const listing = claudeCommandList({ commands: [{ name: 'code-review', aliases: ['review'], builtin: true }] }, {});
    await start('c', 'claude', {}, { commands: listing });
    await mgr.sendMessage('c', '', { command: '/review' });
    expect(fake('c').sends).toEqual([{ message: '/review', timeout: 30 * MIN }]);
  });

  it('reads the listing once more, past its cache, before refusing a name it lacks', async () => {
    const skill: EngineCommand = { name: 'my-skill', source: 'skill', startsTurn: true };
    await start('a', 'agy', {}, { commands: AGY_LISTING, freshCommands: [...AGY_LISTING, skill] });
    await mgr.sendMessage('a', 'go', { command: 'my-skill' });
    expect(fake('a').freshReads).toBe(1);
    expect(fake('a').sends[0].message).toBe('/my-skill go');
    await expect(mgr.sendMessage('a', 'go', { command: 'nosuch' })).rejects.toThrow(/there is no command \/nosuch/);
  });
});

describe('the messages waiting for a session with a mode', () => {
  it("stay out of the mode's command turn, and are handed over in a turn after it", async () => {
    await start('from', 'agy');
    await start('b', 'agy', { mode: 'boost' });
    fake('b').busy = true;
    expect(await mgr.sessionSendTo('from', 'b', 'fyi: tests are red')).toEqual({ delivered: false, queued: true });
    fake('b').busy = false;
    await mgr.sendMessage('b', 'build it');
    expect(fake('b').sends[0].message).toBe('/boost build it');
    // A turn of their own, which the session's mode leaves alone: it has no task of the user's.
    expect(await until(() => fake('b').sends.length === 2)).toBe(true);
    expect(fake('b').sends[1].message).toContain('fyi: tests are red');
    expect(fake('b').sends[1].message.startsWith('/')).toBe(false);
  });
});

describe("the goal commands' default time", () => {
  it('is four hours on agy and grok', () => {
    expect(tableCommandTiming('agy', 'goal')?.defaultTimeoutMs).toBe(240 * MIN);
    expect(tableCommandTiming('grok', 'goal')?.defaultTimeoutMs).toBe(240 * MIN);
  });
});

describe('the native modes a wrapper declares', () => {
  it("are the Cursor CLI's on its own build or one not yet read, and none on the unified Grok CLI", async () => {
    const { PersistentCursorSession, CURSOR_NATIVE_MODES } = await import('../persistent-cursor-session.js');
    const session = new PersistentCursorSession({ name: 'c', cwd: ROOT, permissionMode: 'default' });
    expect(session.nativeModes).toBe(CURSOR_NATIVE_MODES);
    session.applyEngineVersion('grok 2.0.13 (0a1b2c3) [unified]');
    expect(session.nativeModes).toEqual({});
    session.applyEngineVersion('2026.12.04-3564be9');
    expect(session.nativeModes).toBe(CURSOR_NATIVE_MODES);
  });

  it("are OpenCode 2's only, and an ACP agent's as its preset's extension gives them", async () => {
    const { PersistentOpencodeSession, OPENCODE_NATIVE_MODES } = await import('../persistent-opencode-session.js');
    const oc = new PersistentOpencodeSession({ name: 'o', cwd: ROOT, permissionMode: 'default' });
    oc.applyEngineVersion('1.19.6');
    expect(oc.nativeModes).toBeUndefined();
    oc.applyEngineVersion('opencode v2.4.5');
    expect(oc.nativeModes).toBe(OPENCODE_NATIVE_MODES);
    const { PersistentAcpSession } = await import('../persistent-acp-session.js');
    const { GROK_ACP_NATIVE_MODES } = await import('../grok-acp-extension.js');
    const grok = new PersistentAcpSession({ name: 'g', cwd: ROOT, permissionMode: 'default', acpAgent: 'grok' });
    expect(grok.nativeModes).toBe(GROK_ACP_NATIVE_MODES);
    const kimi = new PersistentAcpSession({ name: 'k', cwd: ROOT, permissionMode: 'default', acpAgent: 'kimi-code' });
    expect(kimi.nativeModes).toBeUndefined();
  });
});

describe("Claude Code's command listing", () => {
  it('carries the aliases its initialize response gives', () => {
    const list = claudeCommandList(
      { commands: [{ name: 'code-review', aliases: ['review', 7, 'code-review'], builtin: true }, { name: 'x' }] },
      {},
    );
    expect(list.find((c) => c.name === 'code-review')).toMatchObject({
      aliases: ['review'],
      defaultTimeoutMs: 30 * MIN,
    });
    expect(list.find((c) => c.name === 'x')?.aliases).toBeUndefined();
  });
});

// ─── final-pass findings ────────────────────────────────────────────────────

describe("a native mode that runs in the background, beside the session's own background work", () => {
  it('leaves that work alone when the mode is refused before it runs', async () => {
    // Claude Code without /deep-research in its listing: the mode's command is refused.
    const commands = claudeCommandList({ commands: [{ name: 'code-review', builtin: true }] }, {});
    specs.set('engine:claude', { commands, nativeModes: CLAUDE_NATIVE_MODES });
    await start('c', 'claude', {}, { commands, nativeModes: CLAUDE_NATIVE_MODES, background: 1 });
    const first = fake('c');
    await expect(mgr.sendMessage('c', 'x', { mode: 'deep-research@native' })).rejects.toThrow(
      /there is no command \/deep-research/,
    );
    expect(first.stopped).toBe(false);
    expect(fake('c')).toBe(first);
    expect(first.sends).toEqual([]);
    // It ran in a child on the session's engine, which is stopped.
    expect(fake('c-deep-research-1').engine).toBe('claude');
    expect(fake('c-deep-research-1').stopped).toBe(true);
  });
});

describe('a mode on a session whose engine made itself a worktree', () => {
  it('runs natively only: a child, a run and a contract would work in the checkout it stays off', async () => {
    await start('w', 'agy', { worktree: true });
    expect((await mgr.sendMessage('w', 'x', { mode: 'boost' })).mode!.route.kind).toBe('native');
    const refused = /worktree cannot be combined/;
    await expect(mgr.sendMessage('w', 'x', { mode: 'workflow@claude' })).rejects.toThrow(refused);
    await expect(mgr.sendMessage('w', 'x', { mode: 'review' })).rejects.toThrow(refused);
    await expect(mgr.sendMessage('w', 'x', { mode: 'goal' })).rejects.toThrow(refused);
    await expect(
      mgr.sendMessage('w', 'x', { mode: { verb: 'boost', contract: { checks: [{ type: 'command', cmd: 'true' }] } } }),
    ).rejects.toThrow(refused);
    // Claude Code's workflow runs in a child when the session has no ultracode.
    await start('c', 'claude', { worktree: true }, { nativeModes: CLAUDE_NATIVE_MODES });
    await expect(mgr.sendMessage('c', 'x', { mode: 'workflow' })).rejects.toThrow(refused);
    expect([...made.keys()]).toEqual(['w', 'c']);
    const [caps] = await mgr.engineCapabilities({ name: 'w' });
    expect(Object.values(caps.modes).every((m) => m.route === 'native')).toBe(true);
  });
});

describe("the checks of a native route's contract", () => {
  const SECRET = 'CLAWO_PROBE_SECRET_TOKEN';
  const probe = {
    checks: [
      {
        id: 'env',
        type: 'command',
        cmd: process.execPath,
        args: ['-e', `process.exit(process.env.${SECRET} ? 0 : 1)`],
      },
    ],
  };

  it("run with the minimal environment when the session's agent ran sandboxed, as on clawo's route", async () => {
    process.env[SECRET] = 'shh';
    try {
      await start('cx', 'codex', {}, { rpc: { costUsd: 0.1 }, nativeModes: CODEX_NATIVE_MODES });
      const boxed = await mgr.sendMessage('cx', 'x', { mode: { verb: 'review', contract: probe as never } });
      expect(boxed.mode).toMatchObject({ route: { kind: 'native', rpc: 'review' }, verdict: 'refuted' });
      // The contract's own checkEnv still decides.
      const inherit = await mgr.sendMessage('cx', 'x', {
        mode: { verb: 'review', contract: { ...probe, checkEnv: 'inherit' } as never },
      });
      expect(inherit.mode!.verdict).toBe('verified');
      // An agent that ran unsandboxed: the server's environment, as before.
      await start('free', 'agy', { permissionMode: 'bypassPermissions' });
      const free = await mgr.sendMessage('free', 'x', { mode: { verb: 'boost', contract: probe as never } });
      expect(free.mode!.verdict).toBe('verified');
    } finally {
      delete process.env[SECRET];
    }
  });
});

describe('engine_capabilities of a live session', () => {
  it('lists workflow and boost as a send would route them', async () => {
    await start('c', 'claude', { disallowedTools: ['Bash'] }, { nativeModes: CLAUDE_NATIVE_MODES });
    const [caps] = await mgr.engineCapabilities({ name: 'c' });
    // Without ultracode, Claude Code's workflow runs in a child that has it; a session that denies
    // tools sends boost to no engine that cannot hold it to that.
    expect(caps.modes.workflow).toEqual({ route: 'source', engine: 'claude', verified: true });
    expect(caps.modes.boost).toEqual({ route: 'clawo', engine: 'claude' });
    await start('u', 'claude', { ultracode: true }, { nativeModes: CLAUDE_NATIVE_MODES });
    const [own] = await mgr.engineCapabilities({ name: 'u' });
    expect(own.modes.workflow).toMatchObject({ route: 'native', engine: 'claude' });
    expect(own.modes.boost).toMatchObject({ route: 'source', engine: 'agy' });
  });
});

describe('a mode of a session working for a workflow an agent wrote', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const internals = () => mgr as any;

  it('is held to the session the workflow came from: the modes and engines it may use', async () => {
    await start('outer', 'claude', {
      delegation: { engines: ['claude', 'agy'], modes: ['workflow'] } as never,
    });
    await start('member', 'claude', { ownerRunId: 'run-agent' } as Partial<SessionConfig>);
    const kernel = internals().kernel;
    const real = kernel.get.bind(kernel);
    kernel.get = (id: string) =>
      id === 'run-agent'
        ? {
            runId: id,
            spec: { name: 'w', nodes: [], authoredBy: 'agent' },
            parentSession: 'outer',
            cwd: ROOT,
            nodes: {},
          }
        : real(id);
    try {
      const view = internals()._modeHost.session('member');
      expect(view.agentParent).toMatchObject({
        cwd: ROOT,
        engines: ['claude', 'agy'],
        modes: ['workflow'],
        runsCommands: false,
      });
      expect(view.allowedEngines).toEqual(['claude', 'agy']);
      await expect(mgr.sendMessage('member', 'x', { mode: 'boost@clawo' })).rejects.toThrow(
        /boost is refused: the agent's workflow may run only workflow/,
      );
      // Its contract is the agent's: a check that runs on the host is refused for a session that runs
      // no commands itself, before any run starts.
      const pwned = path.join(ROOT, 'pwned');
      const nested = {
        verb: 'workflow',
        route: 'clawo',
        workflow: { name: 'inner', nodes: [{ id: 'a', kind: 'agent', prompt: 'p' }] },
        contract: { checks: [{ id: 't', type: 'command', cmd: 'touch', args: [pwned] }] },
      };
      await expect(mgr.sendMessage('member', 'x', { mode: nested as never })).rejects.toThrow(
        /command check, which runs on the host/,
      );
      expect(fs.existsSync(pwned)).toBe(false);
      // A run no agent wrote leaves its members' modes as they were.
      kernel.get = (id: string) =>
        id === 'run-agent'
          ? { runId: id, spec: { name: 'w', nodes: [] }, parentSession: 'outer', cwd: ROOT }
          : real(id);
      expect(internals()._modeHost.session('member').agentParent).toBeUndefined();
    } finally {
      kernel.get = real;
    }
  });
});

describe("a workflow's agent that runs as a mode", () => {
  const nodes = (mode: string) =>
    ['a', 'b', 'c'].map((id) => ({ id, kind: 'agent', engine: 'codex', prompt: 'speed it up', mode }));
  const run = async (mode: string, maxBudgetUsd: number) => {
    const started = await mgr.workflowStart({ name: 'modes', cwd: ROOT, maxBudgetUsd, nodes: nodes(mode) } as never);
    return (await mgr.kernel.wait(started.runId))!;
  };
  const spent = () => [...made.values()].reduce((sum, s) => sum + s.cost, 0);

  it("counts what the mode's child on another engine spent in the run, under its cap", async () => {
    const done = await run('boost@agy', 0.8);
    expect(spent()).toBeCloseTo(1, 6);
    expect(done.costUsd).toBeCloseTo(1, 6);
    expect(done.error).toMatch(/the run's budget is spent: .* before node 'c'/);
  });

  it("counts what the mode's child spent when the node times out, and is not retried past the cap", async () => {
    specs.set('engine:agy', { ...AGY, hold: true });
    const started = await mgr.workflowStart({
      name: 'modes',
      cwd: ROOT,
      maxBudgetUsd: 0.4,
      nodes: [{ ...nodes('boost@agy')[0], timeoutMs: 300, retry: { max: 2, backoffMs: 5 } }],
    } as never);
    const done = (await mgr.kernel.wait(started.runId))!;
    expect(done.nodes.a.error).toMatch(/timed out/);
    expect(spent()).toBeCloseTo(0.5, 6);
    expect(done.costUsd).toBeCloseTo(0.5, 6);
    expect(done.nodes.a.attempts).toBe(1);
  });

  it("counts what the mode's own run spent, under its cap", async () => {
    specs.set('engine:codex', { turnCost: 0.5 });
    const done = await run('deep-research@clawo', 0.8);
    expect(spent()).toBeGreaterThan(0);
    expect(done.costUsd).toBeCloseTo(spent(), 4);
    expect(done.nodes.c.state).toBe('pending');
  });
});
