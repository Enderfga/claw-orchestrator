/**
 * Engine failover (`fallbackEngines`): a send refused on a usage limit goes on
 * on the session's next engine, under the same name, with the conversation
 * carried over, and is sent again there — at most once per engine. Scripted
 * engine sessions stand in for the CLIs; each refuses with its engine's own
 * words (grok's error line, Claude Code's refused result).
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
  ISession,
  SessionConfig,
  SessionSendOptions,
  SessionStats,
  TurnResult,
} from '../types.js';
import { readRunLedger } from '../run-ledger.js';
import {
  emptyRetired,
  failoverConfig,
  fallbackLabel,
  goalCarryOver,
  newFailoverState,
  nextTarget,
  normalizeFallbackEngines,
  retire,
  setAside,
  withRetired,
} from '../failover.js';

const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-failover-home-'));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
process.env.CLAWO_SESSIONS_DIR = path.join(FAKE_HOME, 'sessions');
const { SessionManager } = await import('../session-manager.js');
type SessionManager = InstanceType<typeof SessionManager>;

afterAll(() => fs.rmSync(FAKE_HOME, { recursive: true, force: true }));

const GROK_LIMIT =
  'You’ve reached your free Grok Build usage limit for now. Get SuperGrok for much higher limits, or try again later: https://grok.com/supergrok?referrer=grok-build';
const CODEX_LIMIT =
  "You've hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at Dec 1st, 2026 3:00 PM.";

/**
 * What an engine does with a message: a reply, `throw` (a refusal thrown, as grok and codex do), a Claude-style
 * refused result, or a Claude-style turn stopped at its max-turns limit, after streaming `maxTurns` as its text.
 */
type Behaviour = (message: string) => string | { throw: string } | { refuse: string } | { maxTurns: string };

let behaviour: Record<string, Behaviour>;
let failStart: Set<string>;
/** A start on the engine waits for this first. */
const holdStart = new Map<string, Promise<void>>();

class FakeSession extends EventEmitter implements ISession {
  sends: Array<{ message: string; options?: SessionSendOptions }> = [];
  turns = 0;
  ok = 0;
  costUsd = 0;
  stopped = false;
  started = false;
  readonly perSendModel = true;
  readonly sessionId: string;
  /** Claude Code and grok take `plan` on a send; codex is asked in the message. */
  get planPerSend(): boolean {
    return this.engine === 'claude' || this.engine === 'grok';
  }
  readonly threadId: string;
  /** What an ACP agent and an A2A agent resume by. */
  readonly agentSessionId: string;
  readonly a2aContextId: string;
  constructor(
    readonly engine: string,
    readonly config: SessionConfig,
  ) {
    super();
    this.sessionId = `${engine}-conv-${Math.random().toString(36).slice(2, 8)}`;
    this.threadId = this.agentSessionId = this.a2aContextId = this.sessionId;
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
  get pid() {
    return undefined;
  }
  async start(): Promise<this> {
    this.started = true;
    await holdStart.get(this.engine);
    if (failStart.has(this.engine)) throw new Error(`${this.engine}: command not found`);
    return this;
  }
  stop(): void {
    this.stopped = true;
  }
  pause(): void {}
  resume(): void {}
  async send(message: string | unknown[], options?: SessionSendOptions): Promise<TurnResult> {
    // The turn's limits note (turn-limits.test.ts) is left out of what the session records.
    const text = String(message).replace(TURN_NOTE_RE, '');
    this.sends.push({ message: text, options: options && { ...options } });
    this.turns++;
    this.costUsd += 0.5;
    const out = (behaviour[this.engine] ?? (() => `${this.engine} answers`))(text);
    if (typeof out === 'object' && 'throw' in out) throw new Error(out.throw);
    if (typeof out === 'object' && 'refuse' in out) {
      return {
        text: out.refuse,
        event: {
          type: 'result',
          is_error: true,
          api_error: 'usage_limit_reached',
          api_error_status: 429,
          result: out.refuse,
        },
      };
    }
    if (typeof out === 'object' && 'maxTurns' in out) {
      return {
        text: out.maxTurns,
        event: { type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 31 },
      };
    }
    this.ok++;
    return { text: out, event: { type: 'result', result: out } };
  }
  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    return {
      turns: this.turns,
      turnsSucceeded: this.ok,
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
let made: Array<{ name: string; session: FakeSession }>;
const savedRuns = process.env.CLAWO_RUNS_DIR;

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
    const s = new FakeSession(engine, config);
    made.push({ name: config.name!, session: s });
    return s;
  };
  return m;
}

const never = new Promise<void>(() => undefined);
const until = async (done: () => boolean): Promise<void> => {
  while (!done()) await new Promise((r) => setTimeout(r, 5));
};

/** Every engine session made for `name`, in order. */
const sessionsOf = (name: string): FakeSession[] => made.filter((m) => m.name === name).map((m) => m.session);
const on = (name: string, engine: string): FakeSession => sessionsOf(name).find((s) => s.engine === engine)!;

beforeEach(() => {
  // The registry is the file's: a session of an earlier test is not resumed by its name.
  fs.rmSync(process.env.CLAWO_SESSIONS_DIR!, { recursive: true, force: true });
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-failover-'));
  process.env.CLAWO_RUNS_DIR = path.join(tmpDir, 'runs');
  behaviour = {};
  failStart = new Set();
  holdStart.clear();
  made = [];
  mgr = newManager();
});

afterEach(async () => {
  await mgr.shutdown();
  if (savedRuns === undefined) delete process.env.CLAWO_RUNS_DIR;
  else process.env.CLAWO_RUNS_DIR = savedRuns;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('the fallback list', () => {
  it('reads "engine", "engine:model", "acp:<preset>", "custom:<preset>", and refuses what names no engine', () => {
    expect(normalizeFallbackEngines(['codex', ' codex:gpt-5.5 ', 'acp:kimi-code', 'custom:zcode'])).toEqual([
      { engine: 'codex' },
      { engine: 'codex', model: 'gpt-5.5' },
      { engine: 'acp', acpAgent: 'kimi-code' },
      { engine: 'custom', customEngine: 'zcode' },
    ]);
    expect(normalizeFallbackEngines('codex,agy')).toEqual([{ engine: 'codex' }, { engine: 'agy' }]);
    expect(() => normalizeFallbackEngines(['gpt'])).toThrow(/must be one of/);
    expect(() => normalizeFallbackEngines(['acp'])).toThrow(/names its preset/);
    expect(() => normalizeFallbackEngines([{ engine: 'codex', cwd: '/x' }])).toThrow(/takes no cwd/);
    expect(fallbackLabel({ engine: 'codex', model: 'gpt-5.5' })).toBe('codex:gpt-5.5');
    expect(normalizeFallbackEngines(['a2a:https://agent.example.com'])).toEqual([
      { engine: 'a2a', a2aAgent: 'https://agent.example.com' },
    ]);
    expect(fallbackLabel({ engine: 'a2a', a2aAgent: 'https://agent.example.com' })).toBe(
      'a2a:https://agent.example.com',
    );
    expect(() => normalizeFallbackEngines(['a2a'])).toThrow(/an a2a fallback names its agent/);
  });

  it('starts a resumed ring at the engine the session first ran on, placed at the one it runs on now', () => {
    const fallbackEngines = ['codex:gpt-5.5', 'agy'];
    const exact = newFailoverState({ engine: 'codex', model: 'gpt-5.5', fallbackEngines }, { engine: 'grok' });
    expect(exact.ring.map(fallbackLabel)).toEqual(['grok', 'codex:gpt-5.5', 'agy']);
    expect(exact.current).toBe(1);
    // Its model as the engine resolved it: placed by engine.
    expect(
      newFailoverState({ engine: 'codex', model: 'gpt-5.5-0414', fallbackEngines }, { engine: 'grok' }).current,
    ).toBe(1);
    // An engine not in the ring at all leads it.
    const other = newFailoverState({ engine: 'cursor', fallbackEngines }, { engine: 'grok' });
    expect(other.ring.map(fallbackLabel)).toEqual(['cursor', 'grok', 'codex:gpt-5.5', 'agy']);
    expect(other.current).toBe(0);
  });

  it('picks the next engine after the current one, wrapping, past those tried and those set aside', () => {
    const state = newFailoverState({ engine: 'grok', fallbackEngines: ['codex', 'agy'] });
    expect(state.ring.map(fallbackLabel)).toEqual(['grok', 'codex', 'agy']);
    expect(nextTarget(state, new Set([0]))).toBe(1);
    state.current = 1;
    expect(nextTarget(state, new Set([1]))).toBe(2);
    expect(nextTarget(state, new Set([1, 2]))).toBe(0);
    setAside(state, 0, undefined, 1_000);
    expect(nextTarget(state, new Set([1, 2]), 2_000)).toBeUndefined();
    // Set aside until the limit said it lifts, or an hour when it did not say.
    expect(state.setAside.get(0)).toBe(1_000 + 60 * 60_000);
    setAside(state, 2, { kind: 'usage', message: 'x', resetsAt: new Date(5_000).toISOString() }, 1_000);
    expect(nextTarget(state, new Set([1]), 6_000)).toBe(2);
  });

  it('keeps where and how the session works, and nothing of the engine it leaves', () => {
    const config = {
      name: 's',
      cwd: '/repo',
      engine: 'grok',
      model: 'grok-4.7',
      permissionMode: 'bypassPermissions',
      sandboxMode: 'workspace-write',
      effort: 'high',
      maxBudgetUsd: 3,
      launcher: ['/opt/sandbox.sh'],
      appendSystemPrompt: 'be brief',
      disallowedTools: ['web_fetch'],
      resumeSessionId: 'grok-thread',
      fallbackEngines: ['codex'],
      ownerRunId: 'wf-1',
      mcpServers: { docs: { command: 'docs-mcp' } },
      delegation: { maxDepth: 1 },
      delegatedBy: 'parent',
      workspaceLock: 'off',
      workspaceLockTimeoutMs: 5_000,
    } as SessionConfig;
    expect(failoverConfig(config, { engine: 'codex', model: 'gpt-5.5' })).toEqual({
      cwd: '/repo',
      engine: 'codex',
      model: 'gpt-5.5',
      permissionMode: 'bypassPermissions',
      sandboxMode: 'workspace-write',
      effort: 'high',
      maxBudgetUsd: 3,
      launcher: ['/opt/sandbox.sh'],
      appendSystemPrompt: 'be brief',
      fallbackEngines: ['codex'],
      ownerRunId: 'wf-1',
      mcpServers: { docs: { command: 'docs-mcp' } },
      delegation: { maxDepth: 1 },
      delegatedBy: 'parent',
      workspaceLock: 'off',
      workspaceLockTimeoutMs: 5_000,
    });
  });

  it('adds the spend of the engines left to what the session reports', () => {
    const retired = emptyRetired();
    retire(retired, { turns: 2, turnsSucceeded: 1, tokensIn: 300, costUsd: 0.4 }, 0.5);
    expect(withRetired({ turns: 1, turnsSucceeded: 1, tokensIn: 50, costUsd: 0.1 }, retired)).toMatchObject({
      turns: 3,
      turnsSucceeded: 2,
      tokensIn: 350,
      costUsd: 0.5,
    });
    expect(retired.spentUsd).toBe(0.5);
  });

  it("writes a goal's carry-over: where it stopped, its last reply, and to check the workspace", () => {
    const brief = goalCarryOver({
      from: 'grok',
      cwd: '/repo',
      reason: GROK_LIMIT,
      lastMessage: 'Wrote a.ts; tests next.',
    });
    expect(brief).toContain('another coding agent, grok, in /repo');
    expect(brief).toContain('usage limit');
    expect(brief).toContain('<previous-agent-reply>\nWrote a.ts; tests next.\n</previous-agent-reply>');
    expect(brief).toMatch(/check the current state/);
    expect(
      goalCarryOver({ from: 'grok', cwd: '/r', reason: 'x', lastMessage: 'y'.repeat(10_000) }).length,
    ).toBeLessThan(4_000);
  });
});

describe('a session with fallbackEngines', () => {
  const start = (extra: Partial<SessionConfig> = {}) =>
    mgr.startSession({
      name: 's',
      cwd: tmpDir,
      engine: 'grok',
      model: 'grok-4.7',
      permissionMode: 'bypassPermissions',
      fallbackEngines: ['codex', 'agy'],
      ...extra,
    });

  it('answers a send grok refused on its usage limit from codex, under the same name, with the conversation carried', async () => {
    await start();
    expect((await mgr.sendMessage('s', 'first question')).output).toBe('grok answers');
    behaviour.grok = () => ({ throw: GROK_LIMIT });

    const r = await mgr.sendMessage('s', 'second question');
    expect(r.output).toBe('codex answers');
    expect(r.error).toBeUndefined();
    expect(r.failovers).toEqual([{ from: 'grok:grok-4.7', to: 'codex', at: expect.any(String), reason: GROK_LIMIT }]);

    const codex = on('s', 'codex');
    expect(codex.config).toMatchObject({ cwd: tmpDir, engine: 'codex', permissionMode: 'bypassPermissions' });
    expect(codex.config.model).not.toBe('grok-4.7');
    // The conversation so far, then the message again.
    const sent = codex.sends[0].message;
    expect(sent).toMatch(/^<conversation_history>/);
    expect(sent).toContain('<user>\nfirst question\n</user>');
    expect(sent).toContain('<assistant>\ngrok answers\n</assistant>');
    expect(sent).toContain('another coding agent, grok (grok-4.7)');
    expect(sent.endsWith('\n\nsecond question')).toBe(true);
    expect(on('s', 'grok').stopped).toBe(true);

    // The session is codex's now; the next send goes there, with nothing carried twice.
    const status = mgr.getStatus('s');
    expect(status.engine).toBe('codex');
    expect(status.failovers).toHaveLength(1);
    expect((await mgr.sendMessage('s', 'third')).output).toBe('codex answers');
    expect(codex.sends[1].message).toBe('third');
    expect(mgr.listPersistedSessions().find((p) => p.name === 's')).toMatchObject({
      engine: 'codex',
      fallbackEngines: ['codex', 'agy'],
    });
  });

  it('resumed by name after a move, goes on from the engine it runs on, with the engine it started on still in its ring', async () => {
    await start({ fallbackEngines: ['codex:gpt-5.5', 'agy'] });
    behaviour.grok = () => ({ throw: GROK_LIMIT });
    await mgr.sendMessage('s', 'q');
    expect(mgr.listPersistedSessions().find((p) => p.name === 's')).toMatchObject({
      engine: 'codex',
      failoverPrimary: 'grok:grok-4.7',
    });
    await mgr.stopSession('s', { keepPersisted: true });
    behaviour.grok = () => 'grok answers';
    await mgr.startSession({ name: 's', cwd: tmpDir });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const state = (mgr as any).sessions.get('s').failover;
    expect(state.ring.map(fallbackLabel)).toEqual(['grok:grok-4.7', 'codex:gpt-5.5', 'agy']);
    expect(state.current).toBe(1);
    expect(mgr.getStatus('s').engine).toBe('codex');

    // Started again on grok by its caller: a new ring, and not codex's model.
    await mgr.stopSession('s', { keepPersisted: true });
    await mgr.startSession({ name: 's', cwd: tmpDir, engine: 'grok', fallbackEngines: ['codex'] });
    expect(mgr.getStatus('s').model).not.toBe('gpt-5.5');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((mgr as any).sessions.get('s').failover.current).toBe(0);
  });

  it('records the engine it started on as soon as it moves, before the re-sent turn ends', async () => {
    await start({ fallbackEngines: ['codex:gpt-5.5'] });
    behaviour.grok = () => ({ throw: GROK_LIMIT });
    // The re-sent turn fails on codex, and not on a limit: the move is still the registry's.
    behaviour.codex = () => ({ throw: 'connection reset by peer' });
    await expect(mgr.sendMessage('s', 'q')).rejects.toThrow('connection reset by peer');
    expect(mgr.listPersistedSessions().find((p) => p.name === 's')).toMatchObject({
      engine: 'codex',
      failoverPrimary: 'grok:grok-4.7',
    });
  });

  it('stays read-only and keeps its reply schema on the engine it moves to', async () => {
    await start({
      engine: 'claude',
      model: 'opus',
      permissionMode: 'plan',
      dangerouslySkipPermissions: true,
      jsonSchema: '{"type":"object"}',
      noSessionPersistence: true,
    });
    behaviour.claude = () => ({ refuse: "You've hit your weekly limit" });
    await mgr.sendMessage('s', 'q');
    expect(on('s', 'codex').config).toMatchObject({ sandboxMode: 'read-only', jsonSchema: '{"type":"object"}' });
    expect(on('s', 'codex').config.dangerouslySkipPermissions).toBeUndefined();
  });

  // An agent started for another session's work was held to that session's limits on its first engine; on the
  // engine it moves to it is held the same way, and OpenCode, which cannot be held short of bypassing, only reads.
  it('holds an agent started for another session on the engine it moves to as it was held', async () => {
    await start({
      engine: 'codex',
      model: undefined,
      permissionMode: 'acceptEdits',
      sandboxMode: 'workspace-write',
      fallbackEngines: ['opencode'],
      delegatedBy: 'p',
      noSessionPersistence: true,
    });
    behaviour.codex = () => ({ throw: CODEX_LIMIT });
    await mgr.sendMessage('s', 'q');
    expect(on('s', 'opencode').config).toMatchObject({ permissionMode: 'plan', sandboxMode: 'read-only' });
  });

  it('holds the workspace for a re-sent turn the engine moved to writes in', async () => {
    // A plan send on Claude Code writes nothing and holds nothing; codex takes `plan` as an instruction only.
    await start({ engine: 'claude', model: 'opus', fallbackEngines: ['codex'], noSessionPersistence: true });
    behaviour.claude = () => ({ refuse: "You've hit your weekly limit" });
    let holders: unknown[] | undefined;
    behaviour.codex = () => {
      holders = mgr.getStatus('s').workspace?.holders;
      return 'codex answers';
    };
    await mgr.sendMessage('s', 'plan it', { plan: true });
    expect(holders).toEqual([expect.objectContaining({ session: 's', kind: 'turn' })]);
  });

  it('asks the engine moved to for a plan its own way, and records its version', async () => {
    await start({ engine: 'codex', model: 'gpt-5.5', fallbackEngines: ['claude'], noSessionPersistence: true });
    behaviour.codex = () => ({ throw: CODEX_LIMIT });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const m = (mgr as any).sessions.get('s');
    // The read the ledger takes `engineVersion` from: the old engine's goes with it.
    m.versionRead = { command: 'codex', file: '', promise: Promise.resolve('1.0.0'), value: '1.0.0', done: true };
    await mgr.sendMessage('s', 'Plan the refactor', { plan: true });
    const codexSend = on('s', 'codex').sends[0];
    expect(codexSend.options?.plan).toBeUndefined();
    expect(codexSend.message).toMatch(/plan/i);
    expect(codexSend.message).not.toBe('Plan the refactor');
    const claudeSend = on('s', 'claude').sends[0];
    expect(claudeSend.options?.plan).toBe(true);
    expect(claudeSend.message.endsWith('Plan the refactor')).toBe(true);
    expect(m.versionRead).toBeUndefined();
  });

  it('holds a read-only session to reading on an ACP agent by plan, and names an A2A agent it moves to', async () => {
    await start({
      engine: 'claude',
      model: 'opus',
      permissionMode: 'plan',
      fallbackEngines: ['acp:kimi-code'],
      noSessionPersistence: true,
    });
    behaviour.claude = () => ({ refuse: "You've hit your weekly limit" });
    await mgr.sendMessage('s', 'q');
    expect(on('s', 'acp').config).toMatchObject({ engine: 'acp', acpAgent: 'kimi-code', permissionMode: 'plan' });
    expect(on('s', 'acp').config.sandboxMode).toBeUndefined();
    await mgr.stopSession('s');

    await start({ engine: 'grok', fallbackEngines: ['a2a:https://agent.example.com'], noSessionPersistence: true });
    behaviour.grok = () => ({ throw: GROK_LIMIT });
    await mgr.sendMessage('s', 'q');
    expect(on('s', 'a2a').config).toMatchObject({ engine: 'a2a', a2aAgent: 'https://agent.example.com' });
  });

  it('refuses at start a fallback engine that cannot hold the tools the session denies', async () => {
    await expect(start({ engine: 'claude', model: 'opus', disallowedTools: ['Bash'] })).rejects.toThrow(
      /fallbackEngines: codex, agy cannot be held to the denied tools \(Bash\)/,
    );
    await expect(
      start({ engine: 'claude', model: 'opus', disallowedTools: ['Bash'], fallbackEngines: ['claude:sonnet', 'grok'] }),
    ).resolves.toBeTruthy();
    // On the same engine the tool names are the same: a move keeps them.
    let calls = 0;
    behaviour.claude = () => (calls++ === 0 ? { refuse: "You've hit your weekly limit" } : 'sonnet answers');
    expect((await mgr.sendMessage('s', 'q')).output).toBe('sonnet answers');
    expect(sessionsOf('s').at(-1)!.config).toMatchObject({ model: 'sonnet', disallowedTools: ['Bash'] });
  });

  it('refuses at start an engine of its list that could never take the session', async () => {
    await expect(
      start({ engine: 'claude', model: 'opus', mcpServers: { docs: { command: 'docs-mcp' } } }),
    ).rejects.toThrow(/fallbackEngines: agy cannot take the session's mcpServers/);
    await expect(
      start({ fallbackEngines: ['codex'], delegation: true, engine: 'claude', model: 'opus' }),
    ).resolves.toBeTruthy();
    await mgr.stopSession('s');
    // Delegation goes on on an engine with no MCP tools, or a read-only Cursor planner: by its shell or reply blocks.
    await expect(
      start({ fallbackEngines: ['agy'], delegation: true, engine: 'claude', model: 'opus' }),
    ).resolves.toBeTruthy();
    await mgr.stopSession('s');
    await expect(
      start({
        fallbackEngines: ['cursor'],
        delegation: true,
        engine: 'claude',
        model: 'opus',
        permissionMode: undefined,
        executor: 'codex',
      }),
    ).resolves.toBeTruthy();
    await mgr.stopSession('s');
    await expect(start({ engine: 'claude', model: 'opus', worktree: true })).rejects.toThrow(
      /fallbackEngines and worktree cannot be combined/,
    );
  });

  it('keeps one ledger row per turn, under the engine that ran it, and the spend of both engines', async () => {
    await start();
    behaviour.grok = () => ({ throw: GROK_LIMIT });
    const r = await mgr.sendMessage('s', 'q');
    const rows = readRunLedger({ session: 's' });
    expect(rows.map((x) => [x.engine, x.ok, x.limited, x.error])).toEqual([
      ['grok', false, 'usage', GROK_LIMIT],
      ['codex', true, undefined, undefined],
    ]);
    expect(rows.map((x) => x.turn)).toEqual([1, 2]);
    // Both turns' spend: the refused one and the answer.
    expect(r.usage?.costUsd).toBeCloseTo(1.0);
    const status = mgr.getStatus('s');
    expect(status.costUsd).toBeCloseTo(1.0);
    expect(status.stats.turns).toBe(2);
    expect(status.stats.turnsSucceeded).toBe(1);
    // The cost the session reports (`GET /session/cost`, ACP usage) is that same spend.
    const cost = mgr.getCost('s');
    expect(cost.totalUsd).toBeCloseTo(1.0);
    expect(cost.tokensIn).toBe(100);
  });

  it("moves on Claude Code's refused result, once its own accounts are spent", async () => {
    await start({ engine: 'claude', model: 'opus', fallbackEngines: ['codex'] });
    behaviour.claude = () => ({ refuse: "You've hit your weekly limit" });
    const r = await mgr.sendMessage('s', 'q');
    expect(r.output).toBe('codex answers');
    expect(r.failovers?.[0]).toMatchObject({
      from: 'claude:opus',
      to: 'codex',
      reason: "You've hit your weekly limit",
    });
  });

  it('stays on Claude Code when a turn stopped at its max-turns limit, whatever the turn had written', async () => {
    await start({ engine: 'claude', model: 'opus', fallbackEngines: ['codex'], maxTurns: 30 });
    behaviour.claude = () => ({ maxTurns: 'Read the usage limit section of the paper; checking the tables next.' });
    const r = await mgr.sendMessage('s', 'q');
    expect(r.failovers).toBeUndefined();
    expect(r.error).toBe('the turn reached its max-turns limit (30) and stopped before it finished');
    expect(r.output).toBe('Read the usage limit section of the paper; checking the tables next.');
    expect(mgr.getStatus('s').engine).toBe('claude');
  });

  it('sends a message once per engine, and fails with the last limit when every engine is spent', async () => {
    await start();
    behaviour.grok = () => ({ throw: GROK_LIMIT });
    behaviour.codex = () => ({ throw: CODEX_LIMIT });
    behaviour.agy = () => ({ throw: 'You have exhausted your quota on this model.' });
    await expect(mgr.sendMessage('s', 'q')).rejects.toThrow('You have exhausted your quota on this model.');
    expect(sessionsOf('s').map((s) => [s.engine, s.sends.length])).toEqual([
      ['grok', 1],
      ['codex', 1],
      ['agy', 1],
    ]);
    // The moves are kept on the session, codex's with the reset time it gave.
    const moves = mgr.getStatus('s').failovers!;
    expect(moves.map((m) => `${m.from}>${m.to}`)).toEqual(['grok:grok-4.7>codex', 'codex>agy']);
    expect(moves[1].resetsAt).toBe(new Date(2026, 11, 1, 15, 0).toISOString());
    expect(mgr.getStatus('s').engine).toBe('agy');
  });

  it('comes back to an engine set aside once its limit has lifted, and not before', async () => {
    await start({ fallbackEngines: ['codex'] });
    behaviour.grok = () => ({ throw: GROK_LIMIT });
    await mgr.sendMessage('s', 'one');
    behaviour.codex = () => ({ throw: CODEX_LIMIT });
    // grok is set aside for an hour (it gave no reset time): the send fails on codex's limit.
    await expect(mgr.sendMessage('s', 'two')).rejects.toThrow(/hit your usage limit/);
    expect(sessionsOf('s').filter((s) => s.engine === 'grok')).toHaveLength(1);
  });

  it('fails a refusal as before when there is nothing to move to, and moves on nothing but a limit', async () => {
    await mgr.startSession({ name: 'plain', cwd: tmpDir, engine: 'grok' });
    behaviour.grok = () => ({ throw: GROK_LIMIT });
    await expect(mgr.sendMessage('plain', 'q')).rejects.toThrow(GROK_LIMIT);
    expect(sessionsOf('plain')).toHaveLength(1);

    await start();
    behaviour.grok = () => ({ throw: 'socket hang up' });
    await expect(mgr.sendMessage('s', 'q')).rejects.toThrow('socket hang up');
    expect(sessionsOf('s')).toHaveLength(1);
    expect(mgr.getStatus('s').failovers).toBeUndefined();
  });

  it('tries the next engine when one does not start', async () => {
    await start();
    failStart.add('codex');
    behaviour.grok = () => ({ throw: GROK_LIMIT });
    const r = await mgr.sendMessage('s', 'q');
    expect(r.output).toBe('agy answers');
    expect(r.failovers?.map((m) => m.to)).toEqual(['agy']);
  });

  it.each([
    ['ends', {}],
    ['stays resumable', { keepPersisted: true }],
  ])('stopped while its next engine starts, its conversation %s as the stop says', async (_, opts) => {
    await mgr.startSession({ name: 'f', engine: 'claude', cwd: tmpDir, fallbackEngines: ['codex', 'grok'] });
    await mgr.sendMessage('f', 'one');
    const conversation = on('f', 'claude').sessionId;
    behaviour.claude = () => ({ refuse: 'You have hit your usage limit' });
    holdStart.set('codex', never);
    const send = mgr.sendMessage('f', 'two').catch(() => undefined);
    await until(() => !!on('f', 'codex')?.started);
    await mgr.stopSession('f', opts);
    await send;
    expect(mgr.hasSession('f')).toBe(false);
    expect(on('f', 'grok')).toBeUndefined();
    expect(mgr.listPersistedSessions().find((p) => p.name === 'f')?.claudeSessionId).toBe(
      'keepPersisted' in opts ? conversation : undefined,
    );
  });

  it.each(['stop', 'shutdown'])('is not started again by a %s while its engine restarts', async (how) => {
    await mgr.startSession({ name: 's', engine: 'claude', cwd: tmpDir });
    await mgr.sendMessage('s', 'one');
    holdStart.set('claude', never);
    const update = expect(mgr.updateTools('s', { allowedTools: ['Read'] })).rejects.toThrow("Session 's' was stopped");
    await until(() => !!sessionsOf('s')[1]?.started);
    await (how === 'stop' ? mgr.stopSession('s') : mgr.shutdown());
    await update;
    expect(sessionsOf('s').map((s) => s.stopped)).toEqual([true, true]);
    expect(mgr.hasSession('s')).toBe(false);
  });

  it('stays on the messaging forum when no other engine starts', async () => {
    await start({ fallbackEngines: ['codex'] });
    failStart.add('codex');
    behaviour.grok = () => ({ throw: GROK_LIMIT });
    await expect(mgr.sendMessage('s', 'q')).rejects.toThrow(/usage limit/);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((mgr as any)._messaging.isMember('s')).toBe(true);
    // A start that fails for a session of its own leaves nothing behind.
    await expect(mgr.startSession({ name: 'n', cwd: tmpDir, engine: 'codex' })).rejects.toThrow(/not found/);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((mgr as any)._messaging.isMember('n')).toBe(false);
  });

  it('stays stopped when it is stopped while the next engine starts, and tries no other', async () => {
    await start();
    behaviour.grok = () => ({ throw: GROK_LIMIT });
    let up!: () => void;
    holdStart.set('codex', new Promise<void>((r) => (up = r)));
    const failed = expect(mgr.sendMessage('s', 'q')).rejects.toThrow("Session 's' was stopped");
    await until(() => !!on('s', 'codex'));
    await mgr.stopSession('s');
    up();
    await failed;
    expect(mgr.hasSession('s')).toBe(false);
    expect(on('s', 'codex').stopped).toBe(true);
    expect(sessionsOf('s').map((x) => x.engine)).toEqual(['grok', 'codex']);
    expect(mgr.listPersistedSessions().map((p) => p.name)).not.toContain('s');
  });

  it('drops a model named for the send, and skips an engine that cannot take the images', async () => {
    const img = path.join(tmpDir, 'shot.png');
    fs.writeFileSync(img, Buffer.from('89504e470d0a1a0a', 'hex'));
    await start({ fallbackEngines: ['agy', 'codex'] });
    behaviour.grok = () => ({ throw: GROK_LIMIT });
    const r = await mgr.sendMessage('s', 'look', { images: [img], model: 'grok-4.7-fast' });
    expect(on('s', 'grok').sends[0].options?.model).toBe('grok-4.7-fast');
    // agy takes no images, so codex answered, on its own model.
    expect(r.failovers?.map((m) => m.to)).toEqual(['codex']);
    expect(on('s', 'codex').sends[0].options?.images).toEqual([fs.realpathSync(img)]);
    expect(on('s', 'codex').sends[0].options?.model).toBeUndefined();
    expect(sessionsOf('s').map((x) => x.engine)).toEqual(['grok', 'codex']);
  });

  it("counts the engines left against the session's spend cap", async () => {
    await start({ maxBudgetUsd: 0.9 });
    behaviour.grok = () => ({ throw: GROK_LIMIT });
    await mgr.sendMessage('s', 'q');
    // $0.50 refused on grok and $0.50 answered on codex: the cap is spent.
    await expect(mgr.sendMessage('s', 'again')).rejects.toThrow(/budget/i);
  });

  it('keeps a planner read-only the way each engine it moves to does it', async () => {
    // Claude Code plans under dontAsk; on codex the planner is read-only by sandbox instead.
    await mgr.startSession({
      name: 'c',
      cwd: tmpDir,
      engine: 'claude',
      executor: 'opencode',
      fallbackEngines: ['codex'],
      noSessionPersistence: true,
    });
    expect(on('c', 'claude').config.permissionMode).toBe('dontAsk');
    behaviour.claude = () => ({ refuse: "You've hit your weekly limit" });
    await mgr.sendMessage('c', 'q');
    expect(on('c', 'codex').config.sandboxMode).toBe('read-only');
    // And the other way: from grok's read-only sandbox to Claude Code's dontAsk.
    await mgr.startSession({
      name: 'g',
      cwd: tmpDir,
      engine: 'grok',
      executor: 'opencode',
      fallbackEngines: ['claude'],
      noSessionPersistence: true,
    });
    behaviour.grok = () => ({ throw: GROK_LIMIT });
    behaviour.claude = () => 'claude answers';
    await mgr.sendMessage('g', 'q');
    expect(on('g', 'claude').config).toMatchObject({ permissionMode: 'dontAsk' });
    expect(on('g', 'claude').config.sandboxMode).toBeUndefined();
  });

  it("moves an orchestrated session's planner mid-send with the rounds so far, and its executor on its own list", async () => {
    await mgr.startSession({
      name: 'o',
      cwd: tmpDir,
      engine: 'grok',
      executor: { engine: 'codex', fallbackEngines: ['opencode'] },
      fallbackEngines: ['agy'],
      noSessionPersistence: true,
    });
    expect(on('o', 'grok').config.sandboxMode).toBe('read-only');
    let plannerTurn = 0;
    behaviour.grok = () => (++plannerTurn === 1 ? '<executor-task>write a.ts</executor-task>' : { throw: GROK_LIMIT });
    behaviour.codex = () => ({ throw: CODEX_LIMIT });
    behaviour.opencode = () => 'wrote a.ts';
    behaviour.agy = () => 'done: a.ts is written';

    const r = await mgr.sendMessage('o', 'add a.ts');
    expect(r.output).toBe('done: a.ts is written');
    // The executor moved to opencode on its own list; the planner to agy, read-only there too.
    expect(r.orchestration?.tasks[0]).toMatchObject({ ok: true, output: 'wrote a.ts' });
    expect(mgr.getStatus('o-executor').engine).toBe('opencode');
    const agy = on('o', 'agy');
    expect(agy.config.sandboxMode).toBe('read-only');
    expect(agy.config.executor).toMatchObject({ engine: 'codex' });
    // agy got the user's request and the task the planner handed out, then the report again.
    const carried = agy.sends[0].message;
    expect(carried).toContain('<user>\nadd a.ts\n</user>');
    expect(carried).toContain('write a.ts');
    expect(carried).toMatch(/<executor-report task="1" ok="true">\nwrote a\.ts/);
  });

  it('refuses a rewind or a command that waited behind a send which moved the session to another engine', async () => {
    await start();
    const grok = on('s', 'grok');
    const ran: string[] = [];
    Object.assign(grok, {
      commandStyle: 'rpc',
      rewind: async () => (ran.push('rewind'), { ok: true, turnsRemoved: 1 }),
      runCommand: async (name: string) => (ran.push(name), { name, ok: true, text: '', startedTurn: true }),
    });
    behaviour.grok = () => ({ throw: GROK_LIMIT });
    const sent = mgr.sendMessage('s', 'question');
    const rewind = mgr.rewindSession('s', { turns: 1 }).catch((e: Error) => e.message);
    const command = mgr.runSessionCommand('s', 'compact').catch((e: Error) => e.message);
    expect((await sent).output).toBe('codex answers');
    expect(await rewind).toMatch(/now runs on codex.*ask again/);
    expect(await command).toMatch(/now runs on codex.*ask again/);
    expect(ran).toEqual([]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((mgr as any).sessions.get('s').transcript.entries).toHaveLength(2);
  });

  it('comes back to an engine on the model it was switched to there, and names that model in its records', async () => {
    await start({ engine: 'claude', model: 'opus', fallbackEngines: ['codex'] });
    await mgr.switchModel('s', 'haiku');
    behaviour.claude = () => ({ refuse: "You've hit your weekly limit" });
    await mgr.sendMessage('s', 'one');
    expect(mgr.listPersistedSessions().find((p) => p.name === 's')).toMatchObject({ failoverPrimary: 'claude:haiku' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (mgr as any).sessions.get('s').failover.setAside.clear();
    behaviour.claude = () => 'claude answers';
    behaviour.codex = () => ({ throw: CODEX_LIMIT });
    expect((await mgr.sendMessage('s', 'two')).output).toBe('claude answers');
    expect(sessionsOf('s').at(-1)!.config.model).toBe('haiku');
    expect(mgr.getStatus('s').failovers?.map((m) => `${m.from}>${m.to}`)).toEqual([
      'claude:haiku>codex',
      'codex>claude:haiku',
    ]);
  });

  it('comes back to an engine with the settings it had there, and what was changed since', async () => {
    await start({
      engine: 'claude',
      model: 'opus',
      permissionMode: 'plan',
      agents: { reviewer: { description: 'reviews', prompt: 'review' } },
      settings: '{"a":1}',
      instructionDirs: ['docs/rules'],
      mcpConfig: 'mcp.json',
      allowedTools: ['Bash(git *)'],
      resumeSessionId: 'an-earlier-conversation',
      fallbackEngines: ['codex'],
    });
    behaviour.claude = () => ({ refuse: "You've hit your weekly limit" });
    await mgr.sendMessage('s', 'one');
    expect(on('s', 'codex').config.agents).toBeUndefined();
    mgr.setEffort('s', 'high');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (mgr as any).sessions.get('s').failover.setAside.clear();
    behaviour.claude = () => 'claude answers';
    behaviour.codex = () => ({ throw: CODEX_LIMIT });
    expect((await mgr.sendMessage('s', 'two')).output).toBe('claude answers');
    const back = sessionsOf('s').at(-1)!.config;
    expect(back).toMatchObject({
      engine: 'claude',
      model: 'opus',
      permissionMode: 'plan',
      agents: { reviewer: { description: 'reviews', prompt: 'review' } },
      settings: '{"a":1}',
      instructionDirs: ['docs/rules'],
      mcpConfig: 'mcp.json',
      allowedTools: ['Bash(git *)'],
      effort: 'high',
    });
    expect(back.sandboxMode).toBeUndefined();
    expect(back.resumeSessionId).toBeUndefined();
  });

  it('keeps the tool lists set on another engine when it comes back', async () => {
    await start({ engine: 'claude', model: 'opus', allowedTools: ['Read'], fallbackEngines: ['grok'] });
    behaviour.claude = () => ({ refuse: "You've hit your weekly limit" });
    await mgr.sendMessage('s', 'one');
    await mgr.updateTools('s', { disallowedTools: ['Bash'], merge: true });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (mgr as any).sessions.get('s').failover.setAside.clear();
    behaviour.claude = () => 'claude answers';
    behaviour.grok = () => ({ throw: GROK_LIMIT });
    await mgr.sendMessage('s', 'two');
    expect(sessionsOf('s').at(-1)!.config).toMatchObject({
      engine: 'claude',
      allowedTools: ['Read'],
      disallowedTools: ['Bash'],
    });
  });

  it('comes back to an entry that names an effort on the effort set since', async () => {
    await start({ engine: 'claude', model: 'opus', fallbackEngines: [{ engine: 'codex', effort: 'low' }] as never });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const freed = () => (mgr as any).sessions.get('s').failover.setAside.clear();
    behaviour.claude = () => ({ refuse: "You've hit your weekly limit" });
    await mgr.sendMessage('s', 'one');
    expect(sessionsOf('s').at(-1)!.config).toMatchObject({ engine: 'codex', effort: 'low' });
    mgr.setEffort('s', 'high');
    freed();
    behaviour.claude = () => 'claude answers';
    behaviour.codex = () => ({ throw: CODEX_LIMIT });
    await mgr.sendMessage('s', 'two');
    freed();
    behaviour.claude = () => ({ refuse: "You've hit your weekly limit" });
    behaviour.codex = () => 'codex answers';
    await mgr.sendMessage('s', 'three');
    expect(sessionsOf('s').at(-1)!.config).toMatchObject({ engine: 'codex', effort: 'high' });
  });

  describe('with defaults for the engine it moves to', () => {
    const saved = process.env.CLAWO_CONFIG;
    const defaults = (engines: unknown) => {
      process.env.CLAWO_CONFIG = path.join(tmpDir, 'config.json');
      fs.writeFileSync(process.env.CLAWO_CONFIG, JSON.stringify({ engines }));
    };
    afterEach(() => {
      if (saved === undefined) delete process.env.CLAWO_CONFIG;
      else process.env.CLAWO_CONFIG = saved;
    });

    it.each([
      ['tools', { tools: ['Read', 'Edit'] }],
      ['disallowedTools', { disallowedTools: ['WebFetch'] }],
    ])("restarts there under that engine's default %s, whatever else is on its list", async (_field, claude) => {
      defaults({ claude });
      await start({ engine: 'grok', fallbackEngines: ['claude:opus', 'codex'] });
      behaviour.grok = () => ({ throw: GROK_LIMIT });
      expect((await mgr.sendMessage('s', 'one')).output).toBe('claude answers');
      await mgr.updateTools('s', { allowedTools: ['Read'], merge: true });
      expect(sessionsOf('s').at(-1)!.config).toMatchObject({ engine: 'claude', allowedTools: ['Read'], ...claude });
      // A tool denied now is one codex could not be held to.
      await expect(mgr.updateTools('s', { disallowedTools: ['Bash'], merge: true })).rejects.toThrow(/codex/);
      expect(mgr.listSessions()).toHaveLength(1);
    });

    it('takes no default ACP mode there on a session that reads only', async () => {
      defaults({ acp: { acpMode: 'accept-edits' } });
      behaviour.grok = () => ({ throw: GROK_LIMIT });
      await start({ engine: 'grok', sandboxMode: 'read-only', fallbackEngines: ['acp:kimi-code'] });
      await mgr.sendMessage('s', 'q');
      expect(on('s', 'acp').config.permissionMode).toBe('plan');
      expect(on('s', 'acp').config.acpMode).toBeUndefined();
      await mgr.stopSession('s');
      made = [];
      await start({ engine: 'grok', fallbackEngines: ['acp:kimi-code'] });
      await mgr.sendMessage('s', 'q');
      expect(on('s', 'acp').config.acpMode).toBe('accept-edits');
    });
  });

  it('holds a session to its built-in tool set on every engine it may move to', async () => {
    const claude = { engine: 'claude', model: 'opus' } as const;
    await expect(
      start({ ...claude, tools: ['Read', 'Grep'], fallbackEngines: ['grok', 'claude:haiku'] }),
    ).rejects.toThrow(/fallbackEngines: grok cannot be held to the session's tools \(Read, Grep\)/);
    await expect(start({ ...claude, tools: '', fallbackEngines: ['codex'] })).rejects.toThrow(
      /session's tools \(none\)/,
    );
    await expect(start({ ...claude, restricted: true, fallbackEngines: ['codex'] })).rejects.toThrow(/restricted/);
    // `default` is the whole set, and `tools` means nothing on an engine that is not Claude Code.
    await expect(start({ ...claude, tools: 'default', fallbackEngines: ['codex'] })).resolves.toBeTruthy();
    await mgr.stopSession('s');
    await expect(start({ engine: 'grok', tools: 'Read', fallbackEngines: ['codex'] })).resolves.toBeTruthy();
    await mgr.stopSession('s');

    await start({
      ...claude,
      tools: ['Read'],
      restricted: true,
      strictMcpConfig: true,
      fallbackEngines: ['claude:haiku'],
    });
    let calls = 0;
    behaviour.claude = () => (calls++ === 0 ? { refuse: "You've hit your weekly limit" } : 'haiku answers');
    expect((await mgr.sendMessage('s', 'q')).output).toBe('haiku answers');
    expect(sessionsOf('s').at(-1)!.config).toMatchObject({
      model: 'haiku',
      tools: ['Read'],
      restricted: true,
      strictMcpConfig: true,
    });
    await mgr.handoffSession('s', { engine: 'claude', newName: 't' });
    expect(sessionsOf('t').at(-1)!.config).toMatchObject({ tools: ['Read'], restricted: true, strictMcpConfig: true });
  });

  // `agy` has no resume id before its first turn, `codex` here has one from its start.
  it.each([['codex'], ['agy']])(
    'keeps the conversation resumable by name until %s, which it moved to, has answered a turn',
    async (next) => {
      await start({ engine: 'claude', model: 'opus', fallbackEngines: ['claude:haiku', next] });
      await mgr.sendMessage('s', 'first');
      const id = on('s', 'claude').sessionId;
      const entry = () => mgr.listPersistedSessions().find((p) => p.name === 's');
      behaviour.claude = () => ({ refuse: "You've hit your weekly limit" });
      behaviour.codex = () => ({ throw: CODEX_LIMIT });
      behaviour.agy = () => ({ throw: 'You have exhausted your quota on this model.' });
      await expect(mgr.sendMessage('s', 'second')).rejects.toThrow();
      expect(sessionsOf('s')).toHaveLength(3);
      expect(entry()).toMatchObject({ engine: 'claude', claudeSessionId: id });
      await mgr.shutdown();

      behaviour = {};
      mgr = newManager();
      made = [];
      await mgr.startSession({ name: 's' });
      expect(on('s', 'claude').config).toMatchObject({
        model: 'opus',
        resumeSessionId: id,
        fallbackEngines: ['claude:haiku', next],
      });

      // Once an engine it moved to has answered, the entry is that engine's; one that gave no id leaves none.
      behaviour.claude = () => ({ refuse: "You've hit your weekly limit" });
      await mgr.sendMessage('s', 'third');
      if (next === 'codex') {
        expect(entry()).toMatchObject({ engine: 'codex', claudeSessionId: on('s', 'codex').threadId });
      } else expect(entry()).toBeUndefined();
    },
  );

  it.each([
    ['acp', 'acpAgent', 'kimi-code', 'dsh'],
    ['custom', 'customEngine', 'zcode', { name: 'mine', bin: 'mine', persistent: false, args: {} }],
    ['a2a', 'a2aAgent', 'https://agent.example.com', 'https://other.example.com'],
  ])('resumed by name on the %s engine it moved to, it runs the same agent', async (engine, field, agent, other) => {
    await start({ fallbackEngines: [`${engine}:${agent}`] });
    behaviour.grok = () => ({ throw: GROK_LIMIT });
    await mgr.sendMessage('s', 'q');
    const id = on('s', engine).sessionId;
    await mgr.stopSession('s', { keepPersisted: true });
    await mgr.startSession({ name: 's', cwd: tmpDir });
    expect(sessionsOf('s').at(-1)!.config).toMatchObject({ engine, [field]: agent, resumeSessionId: id });
    // Another agent under the name does not get this one's conversation.
    await mgr.stopSession('s', { keepPersisted: true });
    await mgr.startSession({ name: 's', cwd: tmpDir, engine: engine as SessionConfig['engine'], [field]: other });
    expect(sessionsOf('s').at(-1)!.config).toMatchObject({ [field]: other });
    expect(sessionsOf('s').at(-1)!.config.resumeSessionId).toBeUndefined();
  });
});
