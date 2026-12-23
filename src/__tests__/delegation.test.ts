/**
 * Delegation (`delegation`): a session's agent hands work to other engines
 * itself, through clawo's delegation tools — an MCP server that calls the
 * session manager's delegation endpoint with the session's own token. The spec
 * and the endpoint of src/delegation.ts, and the children the session manager
 * runs on scripted sessions.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import { TURN_NOTE_RE } from '../turn-limits.js';
import { spawn } from 'node:child_process';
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
import {
  childSessionName,
  DELEGATE_SERVER,
  DELEGATE_TOOLS,
  delegateTarget,
  DelegationEndpoint,
  engineAllowed,
  normalizeDelegation,
  waitSecondsOf,
} from '../delegation.js';
import { readRunLedger, readRunOutcomes } from '../run-ledger.js';
import type { NativeModes } from '../modes.js';
import { postCutInside } from './helpers/split-body.js';
import { AGY_NATIVE_MODES } from '../persistent-agy-session.js';
import { CLAUDE_NATIVE_MODES } from '../persistent-session.js';

const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-deleg-home-'));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
const { SessionManager } = await import('../session-manager.js');
type SessionManager = InstanceType<typeof SessionManager>;

afterAll(() => fs.rmSync(FAKE_HOME, { recursive: true, force: true }));

// ─── The spec ────────────────────────────────────────────────────────────────

describe('the delegation spec', () => {
  it('reads true or an object, and refuses what it cannot use', () => {
    expect(normalizeDelegation(undefined)).toBeUndefined();
    expect(normalizeDelegation(false)).toBeUndefined();
    expect(normalizeDelegation(true)).toEqual({});
    expect(normalizeDelegation({ engines: [' codex ', 'agy:gemini-4-neon'], maxDepth: 3, maxChildren: 2 })).toEqual({
      engines: ['codex', 'agy:gemini-4-neon'],
      maxDepth: 3,
      maxChildren: 2,
    });
    expect(() => normalizeDelegation('yes')).toThrow(/true or an object/);
    expect(() => normalizeDelegation({ depth: 2 })).toThrow(/takes no depth/);
    expect(() => normalizeDelegation({ maxDepth: 6 })).toThrow(/maxDepth must be a whole number from 1 to 5/);
    expect(() => normalizeDelegation({ maxChildren: 0 })).toThrow(/maxChildren/);
    expect(() => normalizeDelegation({ engines: ['codex', ''] })).toThrow(/list of engines/);
  });

  it('names a child after its parent, or after the name the agent gave it', () => {
    expect(childSessionName('p', 3)).toBe('p-d3');
    expect(childSessionName('p', 3, ' code review! ')).toBe('p-code-review');
    expect(childSessionName('p', 3, '!!!')).toBe('p-d3');
  });

  it('holds a wait to what a tool call can wait', () => {
    expect(waitSecondsOf(undefined)).toBe(45);
    expect(waitSecondsOf(10)).toBe(10);
    expect(waitSecondsOf(600)).toBe(55);
    expect(waitSecondsOf(-3)).toBe(0);
    expect(waitSecondsOf('30')).toBe(45);
  });

  it('allows an engine by name, or one model, preset or agent of it', () => {
    expect(delegateTarget('codex:gpt-5.5')).toEqual({ engine: 'codex', model: 'gpt-5.5' });
    expect(() => delegateTarget('gpt')).toThrow(/an engine must be one of/);
    expect(() => delegateTarget('')).toThrow(/engine must name an engine/);
    expect(engineAllowed(delegateTarget('codex:gpt-5.5'), undefined)).toBe(true);
    expect(engineAllowed(delegateTarget('codex:gpt-5.5'), ['codex'])).toBe(true);
    expect(engineAllowed(delegateTarget('codex:gpt-5.5'), ['codex:gpt-5.5'])).toBe(true);
    expect(engineAllowed(delegateTarget('codex:gpt-6'), ['codex:gpt-5.5'])).toBe(false);
    expect(engineAllowed(delegateTarget('claude'), ['codex', 'agy'])).toBe(false);
    expect(engineAllowed(delegateTarget('acp:kimi-code'), ['acp:kimi-code'])).toBe(true);
    expect(engineAllowed(delegateTarget('acp:zcode'), ['acp:kimi-code'])).toBe(false);
    expect(delegateTarget('a2a:https://agent.example.com')).toEqual({
      engine: 'a2a',
      a2aAgent: 'https://agent.example.com',
    });
    expect(engineAllowed(delegateTarget('a2a:https://a.example.com'), ['a2a:https://b.example.com'])).toBe(false);
    expect(engineAllowed(delegateTarget('a2a:https://a.example.com'), ['a2a'])).toBe(true);
  });
});

// ─── The endpoint ────────────────────────────────────────────────────────────

describe('the delegation endpoint', () => {
  it("serves a session's token only, and hands the tool and its arguments to the session manager", async () => {
    const calls: unknown[] = [];
    const endpoint = new DelegationEndpoint(async (parent, tool, args) => {
      calls.push([parent, tool, args]);
      return { ok: true, parent };
    });
    try {
      const url = await endpoint.url();
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const token = endpoint.token('p');
      expect(endpoint.token('p')).toBe(token);
      expect(endpoint.token('q')).not.toBe(token);
      const post = (tool: string, auth: string | undefined, body = '{"engine":"codex","task":"t"}') =>
        fetch(`${url}/${tool}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
          body,
        });

      const ok = await post('delegate', token);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true, parent: 'p' });
      expect(calls).toEqual([['p', 'delegate', { engine: 'codex', task: 't' }]]);

      expect((await post('delegate', undefined)).status).toBe(401);
      expect((await post('delegate', 'not-a-token')).status).toBe(401);
      expect((await post('rm_rf', token)).status).toBe(404);
      expect(await (await post('delegate', token, '[1]')).json()).toMatchObject({ ok: false });
      expect(await (await post('delegate', token, '{oops')).json()).toMatchObject({ ok: false });

      endpoint.revoke('p');
      expect((await post('delegate', token)).status).toBe(401);
      expect(calls).toHaveLength(1);
    } finally {
      endpoint.close();
    }
  });

  it('answers a call the session manager refuses with its reason', async () => {
    const endpoint = new DelegationEndpoint(async () => {
      throw new Error('no such agent');
    });
    try {
      const url = await endpoint.url();
      const r = await fetch(`${url}/delegate_wait`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${endpoint.token('p')}` },
        body: '{"name":"x"}',
      });
      expect(await r.json()).toEqual({ ok: false, error: 'no such agent' });
    } finally {
      endpoint.close();
    }
  });

  it('keeps a character that arrives in two reads', async () => {
    const tasks: unknown[] = [];
    const endpoint = new DelegationEndpoint(async (_parent, _tool, args) => {
      tasks.push(args.task);
      return { ok: true };
    });
    try {
      await postCutInside(`${await endpoint.url()}/delegate`, JSON.stringify({ task: '请检查这个函数' }), '检', {
        Authorization: `Bearer ${endpoint.token('p')}`,
      });
      expect(tasks).toEqual(['请检查这个函数']);
    } finally {
      endpoint.close();
    }
  });

  it('lists the five tools, each with a schema', () => {
    expect(DELEGATE_TOOLS.map((t) => t.name)).toEqual([
      'delegate',
      'delegate_wait',
      'delegate_send',
      'delegate_list',
      'delegate_stop',
    ]);
    for (const t of DELEGATE_TOOLS) expect(t.inputSchema.type).toBe('object');
  });
});

// ─── The children ────────────────────────────────────────────────────────────

/** A session that answers from a script: each reply is a string, or a function of the message. */
class ScriptedSession extends EventEmitter implements ISession {
  /** Set on agy's: its native modes, run as commands in its messages. */
  nativeModes?: NativeModes;
  commandStyle?: 'text';
  sends: string[] = [];
  replies: Array<string | ((message: string) => string | Promise<string>)> = [];
  turns = 0;
  costUsd = 0;
  stopped = false;
  interrupts = 0;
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
    const hold = startHolds.get(this.config.name!);
    if (hold) await hold;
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
  async send(message: string | unknown[], _options?: SessionSendOptions): Promise<TurnResult> {
    // The turn's limits note (turn-limits.test.ts) is left out of what the session records.
    const text = String(message).replace(TURN_NOTE_RE, '');
    this.sends.push(text);
    const next = this.replies.shift() ?? 'ok';
    const reply = typeof next === 'function' ? await next(text) : next;
    this.turns++;
    this.costUsd += 0.25;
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

/** A start that waits for this promise, by session name. */
const startHolds = new Map<string, Promise<void>>();

let tmpDir: string;
let mgr: SessionManager;
let byName: Map<string, ScriptedSession[]>;
/** Replies a session gets when the manager makes it, by session name: a child's, before it exists. */
let script: Map<string, ScriptedSession['replies']>;
/** Replies by a pattern of the session's name, for sessions whose names are made as they start (a run's). */
let scriptBy: Array<[RegExp, ScriptedSession['replies']]>;
const savedRuns = process.env.CLAWO_RUNS_DIR;

function newManager(defaultPermissionMode: SessionConfig['permissionMode'] = 'acceptEdits'): SessionManager {
  const m = new SessionManager({
    claudeBin: 'mock-claude',
    maxConcurrentSessions: 12,
    sessionTtlMinutes: 120,
    defaultPermissionMode,
    defaultEffort: 'auto',
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (m as any)._createSession = (engine: string, config: SessionConfig): ISession => {
    const s = new ScriptedSession(engine, config);
    if (engine === 'agy') {
      s.nativeModes = AGY_NATIVE_MODES;
      s.commandStyle = 'text';
    }
    s.replies.push(...(script.get(config.name!) ?? scriptBy.find(([re]) => re.test(config.name!))?.[1] ?? []));
    byName.set(config.name!, [...(byName.get(config.name!) ?? []), s]);
    return s;
  };
  return m;
}

/** The live session the manager made for `name` last. */
const live = (name: string): ScriptedSession => byName.get(name)!.at(-1)!;

type DelegateServer = { command: string; args: string[]; env: Record<string, string> };
/** The delegation tools' server the session's engine was given. */
const delegateServer = (name: string): DelegateServer | undefined =>
  live(name).config.mcpServers?.[DELEGATE_SERVER] as DelegateServer | undefined;

/** A delegate tool call, as the session `name`'s agent makes it through its MCP server. */
async function call(name: string, tool: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const server = delegateServer(name)!;
  const r = await fetch(`${server.env.CLAWO_DELEGATE_URL}/${tool}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.env.CLAWO_DELEGATE_TOKEN}` },
    body: JSON.stringify(args),
  });
  return (await r.json()) as Record<string, unknown>;
}

const managedConfig = (name: string): SessionConfig =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).sessions.get(name).config;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-deleg-'));
  process.env.CLAWO_RUNS_DIR = path.join(tmpDir, 'runs');
  byName = new Map();
  script = new Map();
  scriptBy = [];
  startHolds.clear();
  mgr = newManager();
});

afterEach(async () => {
  await mgr.shutdown();
  if (savedRuns === undefined) delete process.env.CLAWO_RUNS_DIR;
  else process.env.CLAWO_RUNS_DIR = savedRuns;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const start = (extra: Partial<SessionConfig> = {}) =>
  mgr.startSession({
    name: 'p',
    cwd: tmpDir,
    engine: 'claude',
    delegation: true,
    noSessionPersistence: true,
    ...extra,
  });

describe('a delegating session', () => {
  it('gets the delegation tools as an MCP server of its own, which stays off its config', async () => {
    await start({ mcpServers: { docs: { command: 'docs-mcp' } } });
    const server = delegateServer('p')!;
    expect(server.args.at(-1)).toMatch(/bin[\\/]member-mcp\.(js|ts)$/);
    expect(server.env.CLAWO_DELEGATE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(server.env.CLAWO_DELEGATE_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    expect(server.env.CLAWO_DELEGATE_READ_ONLY).toBeUndefined();
    expect(live('p').config.mcpServers?.docs).toEqual({ command: 'docs-mcp' });
    // The token and its server are the engine's only: not in the session's config.
    expect(managedConfig('p').mcpServers).toEqual({ docs: { command: 'docs-mcp' } });
    expect(managedConfig('p').delegation).toEqual({});
  });

  it('delegates by its shell and reply blocks on an engine that takes no MCP servers, and is told how', async () => {
    await start({ engine: 'agy', appendSystemPrompt: 'Be brief.' });
    // No delegation tools: the engine takes no MCP servers.
    expect(delegateServer('p')).toBeUndefined();
    // The agent is told how it delegates, after what the caller asked it.
    const brief = live('p').config.appendSystemPrompt!;
    expect(brief.startsWith('Be brief.\n\n')).toBe(true);
    expect(brief).toMatch(/clawo delegate <engine> "task"/);
    expect(brief).toMatch(/<delegate name="reviewer"/);
    // Not kept in the session's own config: a failover to an engine with the tools drops it.
    expect(managedConfig('p').appendSystemPrompt).toBe('Be brief.');
    // `clawo delegate` in its shell acts for it: the endpoint and its token are in the engine's environment.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const env = (mgr as any).sessions.get('p').memberEnv as Record<string, string>;
    expect(env.CLAWO_MEMBER_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(env.CLAWO_MEMBER_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    expect(await mgr.engineCapabilities({ name: 'p' })).toMatchObject([{ delegationChannels: ['shell', 'blocks'] }]);
    await mgr.stopSession('p');

    await expect(start({ mcpServers: { [DELEGATE_SERVER]: { command: 'x' } } })).rejects.toThrow(
      /is the name of the delegation tools' server/,
    );
    await expect(start({ delegation: { maxDepth: 9 } })).rejects.toThrow(/maxDepth/);
  });

  it("runs a task on a child of its own and hands back the child's reply", async () => {
    await start({ addDir: ['/extra'], sandboxMode: 'workspace-write', permissionMode: 'bypassPermissions' });
    script.set('p-d1', ['two findings']);
    const result = await call('p', 'delegate', { engine: 'codex:gpt-5.5', task: 'Review src/a.ts' });
    expect(result).toMatchObject({
      ok: true,
      agent: 'd1',
      session: 'p-d1',
      engine: 'codex',
      model: 'gpt-5.5',
      status: 'done',
      costUsd: 0.25,
    });
    expect(result.reply).toBe('two findings');
    expect(live('p-d1').sends).toEqual(['Review src/a.ts']);
    // In the session's directory, with the sandbox it was given. Claude Code's commands run in its own
    // sandbox there, so a child is held as a sandboxed session holds one: accepting edits, sandboxed.
    expect(live('p-d1').config).toMatchObject({
      cwd: tmpDir,
      addDir: ['/extra'],
      sandboxMode: 'workspace-write',
      permissionMode: 'acceptEdits',
      delegatedBy: 'p',
      skipPersistence: true,
    });
    expect(mgr.getStatus('p-d1').delegatedBy).toBe('p');
    expect(mgr.getStatus('p').delegates).toEqual([
      { agent: 'd1', session: 'p-d1', engine: 'codex', model: 'gpt-5.5', running: false, costUsd: 0.25 },
    ]);

    // A name: the agent addresses it later, and a second task to that name goes to the same child.
    const named = await call('p', 'delegate', { engine: 'claude', task: 'first', name: 'reviewer' });
    expect(named).toMatchObject({ agent: 'reviewer', session: 'p-reviewer', engine: 'claude', status: 'done' });
    expect(live('p-reviewer').config.permissionMode).toBe('acceptEdits');
    await call('p', 'delegate', { engine: 'claude', task: 'second', name: 'reviewer' });
    await call('p', 'delegate_send', { name: 'reviewer', message: 'third' });
    expect(byName.get('p-reviewer')).toHaveLength(1);
    expect(live('p-reviewer').sends).toEqual(['first', 'second', 'third']);

    const list = await call('p', 'delegate_list');
    expect((list.agents as Array<{ agent: string }>).map((a) => a.agent)).toEqual(['d1', 'reviewer']);
  });

  it("answers 'running' when a task outlasts the wait, refuses a second task meanwhile, and waits for it", async () => {
    await start();
    let finish!: (s: string) => void;
    script.set('p-d1', [() => new Promise<string>((r) => (finish = r))]);
    const r1 = await call('p', 'delegate', { engine: 'codex', task: 'long job', waitSeconds: 0 });
    expect(r1).toMatchObject({ ok: true, status: 'running', agent: 'd1' });
    expect(typeof r1.runningSeconds).toBe('number');
    expect(mgr.getStatus('p').delegates![0].running).toBe(true);
    expect(await call('p', 'delegate_send', { name: 'd1', message: 'more' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/still on its task; delegate_wait/),
    });
    expect(await call('p', 'delegate_wait', { name: 'd1', waitSeconds: 0 })).toMatchObject({ status: 'running' });
    finish('finished it');
    expect(await call('p', 'delegate_wait', { name: 'p-d1', waitSeconds: 5 })).toMatchObject({
      ok: true,
      status: 'done',
      reply: 'finished it',
    });
    expect(await call('p', 'delegate_wait', { name: 'nobody' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/'nobody' is not an agent of this session; its agents: d1/),
    });
  });

  it('reports a failed task as failed', async () => {
    await start();
    script.set('p-d1', [
      () => {
        throw new Error('engine crashed');
      },
    ]);
    expect(await call('p', 'delegate', { engine: 'codex', task: 'x' })).toMatchObject({
      ok: false,
      status: 'failed',
      error: expect.stringMatching(/engine crashed/),
    });
  });

  it('holds to its engines, its children at a time and its depth', async () => {
    await start({ delegation: { engines: ['codex'], maxChildren: 1, maxDepth: 2 } });
    expect(await call('p', 'delegate', { engine: 'claude', task: 't' })).toMatchObject({
      ok: false,
      error: "session 'p' delegates only to codex",
    });
    expect(await call('p', 'delegate', { engine: 'codex:gpt-5.5', task: 't' })).toMatchObject({ ok: true });
    expect(await call('p', 'delegate', { engine: 'codex', task: 't' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/has 1 agents, as many as it may have at a time/),
    });
    // The child, at depth 1 of 2, delegates too, under the root's limits; its child, at the last level, does not.
    expect(delegateServer('p-d1')).toBeDefined();
    expect(managedConfig('p-d1').delegation).toEqual({ engines: ['codex'], maxChildren: 1, maxDepth: 2 });
    expect(await call('p-d1', 'delegate', { engine: 'codex', task: 'deeper' })).toMatchObject({
      ok: true,
      session: 'p-d1-d1',
    });
    expect(delegateServer('p-d1-d1')).toBeUndefined();
    expect(managedConfig('p-d1-d1').delegation).toBeUndefined();
    expect(managedConfig('p-d1-d1').delegatedBy).toBe('p-d1');
  });

  it('keeps a read-only session read-only: its children are, and its tools say they change nothing', async () => {
    await start({ sandboxMode: 'read-only' });
    expect(delegateServer('p')!.env.CLAWO_DELEGATE_READ_ONLY).toBe('1');
    await call('p', 'delegate', { engine: 'codex', task: 'look' });
    expect(live('p-d1').config.sandboxMode).toBe('read-only');

    await mgr.startSession({
      name: 'plan',
      cwd: tmpDir,
      engine: 'claude',
      permissionMode: 'plan',
      delegation: true,
      noSessionPersistence: true,
    });
    expect(delegateServer('plan')!.env.CLAWO_DELEGATE_READ_ONLY).toBe('1');
    await call('plan', 'delegate', { engine: 'codex', task: 'look' });
    expect(live('plan-d1').config.sandboxMode).toBe('read-only');
  });

  it("holds an orchestrated Claude Code planner's agents to reading, as the planner is", async () => {
    await start({ executor: 'codex' });
    expect(live('p').config.permissionMode).toBe('dontAsk');
    expect(delegateServer('p')!.env.CLAWO_DELEGATE_READ_ONLY).toBe('1');
    await call('p', 'delegate', { engine: 'agy', task: 'look' });
    expect(live('p-d1').config.sandboxMode).toBe('read-only');
  });

  it('stops its children with it, keeps what a stopped child spent, and ends its token', async () => {
    await start();
    await call('p', 'delegate', { engine: 'codex', task: 'a' });
    await call('p', 'delegate', { engine: 'agy', task: 'b', name: 'scout' });
    // On an engine that takes no MCP servers, a child delegates further by its shell and reply blocks.
    expect(managedConfig('p-scout').delegation).toEqual({});
    expect(delegateServer('p-scout')).toBeUndefined();
    expect(await call('p', 'delegate_stop', { name: 'scout' })).toMatchObject({
      ok: true,
      agent: 'scout',
      stopped: true,
    });
    expect(live('p-scout').stopped).toBe(true);
    expect(mgr.hasSession('p-scout')).toBe(false);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((mgr as any)._treeSpentUsd('p', (mgr as any).sessions.get('p'))).toBeCloseTo(0.5);

    const token = delegateServer('p')!;
    await mgr.stopSession('p');
    expect(live('p-d1').stopped).toBe(true);
    expect(mgr.hasSession('p-d1')).toBe(false);
    const r = await fetch(`${token.env.CLAWO_DELEGATE_URL}/delegate_list`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token.env.CLAWO_DELEGATE_TOKEN}` },
      body: '{}',
    });
    expect(r.status).toBe(401);
  });

  it("holds its children's spend to its own cap", async () => {
    await start({ maxBudgetUsd: 0.6 });
    await mgr.sendMessage('p', 'plan it'); // 0.25
    await call('p', 'delegate', { engine: 'codex', task: 'a' }); // 0.50 in all
    // The next turn anywhere in the tree takes it to 0.75: the child's is refused before it runs.
    await call('p', 'delegate_send', { name: 'd1', message: 'b' }); // runs: 0.50 < 0.6 before it
    expect(await call('p', 'delegate_send', { name: 'd1', message: 'c' })).toMatchObject({
      ok: false,
      status: 'budgetLimited',
      error: expect.stringMatching(/budget/i),
    });
    await expect(mgr.sendMessage('p', 'more')).rejects.toThrow(/budget/i);
    expect(await call('p', 'delegate', { engine: 'claude', task: 'new' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/budget/i),
    });
    expect(mgr.getStatus('p').budgetExhausted).toBe(true);
  });

  it("records a child's turns with the session that delegated them, and lets it into the session's workspace", async () => {
    await start();
    await call('p', 'delegate', { engine: 'codex', task: 'a' });
    const rows = readRunLedger({ session: 'p-d1' });
    expect(rows).toHaveLength(1);
    expect(rows[0].delegatedBy).toBe('p');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const lineage = (mgr as any)._lineage('p-d1') as string[];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const id = (n: string) => (mgr as any)._workspaceLocks.sessionId(n);
    expect(lineage.slice(0, 2)).toEqual([id('p-d1'), id('p')]);
  });

  it("interrupts a child's running task when the session is interrupted", async () => {
    await start();
    let finish!: (s: string) => void;
    script.set('p-d1', [() => new Promise<string>((r) => (finish = r))]);
    expect(await call('p', 'delegate', { engine: 'codex', task: 'long', waitSeconds: 0 })).toMatchObject({
      status: 'running',
    });
    await mgr.interruptSession('p');
    expect(live('p-d1').interrupts).toBe(1);
    finish('stopped');
  });

  it('counts the children still starting against maxChildren, as concurrent calls are', async () => {
    await start({ delegation: { maxChildren: 1 } });
    let open!: () => void;
    startHolds.set('p-d1', new Promise<void>((r) => (open = r)));
    const first = call('p', 'delegate', { engine: 'codex', task: 'a' });
    for (let i = 0; i < 100 && !byName.has('p-d1'); i++) await new Promise((r) => setTimeout(r, 5));
    expect(await call('p', 'delegate', { engine: 'codex', task: 'b' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/has 1 agents/),
    });
    open();
    expect(await first).toMatchObject({ ok: true, session: 'p-d1' });
    expect(mgr.getStatus('p').delegates).toHaveLength(1);
  });

  it('gives no task to a child whose session was stopped or interrupted while it started', async () => {
    await start();
    let open!: () => void;
    startHolds.set('p-d1', new Promise<void>((r) => (open = r)));
    const out = call('p', 'delegate', { engine: 'codex', task: 'a' });
    for (let i = 0; i < 100 && !byName.has('p-d1'); i++) await new Promise((r) => setTimeout(r, 5));
    await mgr.interruptSession('p');
    open();
    expect(await out).toMatchObject({ ok: false, error: "'p' was interrupted while the agent started" });
    expect(live('p-d1').sends).toEqual([]);
    expect(mgr.hasSession('p-d1')).toBe(false);

    startHolds.set('p-d2', new Promise<void>((r) => (open = r)));
    const token = delegateServer('p')!;
    const out2 = call('p', 'delegate', { engine: 'codex', task: 'b' });
    for (let i = 0; i < 100 && !byName.has('p-d2'); i++) await new Promise((r) => setTimeout(r, 5));
    await mgr.stopSession('p');
    open();
    // The token ended with the session: the call that was in flight answers with the stop.
    const r = await out2;
    expect(r).toMatchObject({ ok: false, error: "'p' was stopped while the agent started" });
    expect(live('p-d2').sends).toEqual([]);
    expect(mgr.hasSession('p-d2')).toBe(false);
    expect(token.env.CLAWO_DELEGATE_TOKEN).toBeTruthy();
  });

  it("takes a child's start off the time a call waits for its reply", async () => {
    await start();
    let open!: () => void;
    startHolds.set('p-d1', new Promise<void>((r) => (open = r)));
    script.set('p-d1', [() => new Promise<string>(() => undefined)]);
    const t0 = Date.now();
    const out = call('p', 'delegate', { engine: 'codex', task: 'a', waitSeconds: 1 });
    setTimeout(() => open(), 800);
    expect(await out).toMatchObject({ status: 'running' });
    expect(Date.now() - t0).toBeLessThan(1_500);
  });

  it('delegates by reply blocks where its tools cannot run, and a child there does too', async () => {
    for (const engine of ['cursor', 'opencode'] as const) {
      await start({ engine, sandboxMode: 'read-only' });
      expect(delegateServer('p')).toBeUndefined();
      expect(live('p').config.appendSystemPrompt).toMatch(/In your reply/);
      expect(live('p').config.appendSystemPrompt).not.toMatch(/clawo delegate </);
      await mgr.stopSession('p');
    }
    await expect(start({ worktree: true })).rejects.toThrow(/delegation and worktree cannot be combined/);
    await start({ sandboxMode: 'read-only' });
    await call('p', 'delegate', { engine: 'acp:kimi-code', task: 'look', name: 'acp' });
    expect(managedConfig('p-acp')).toMatchObject({ engine: 'acp', permissionMode: 'plan' });
    expect(managedConfig('p-acp').sandboxMode).toBeUndefined();
    await call('p', 'delegate', { engine: 'a2a:https://agent.example.com', task: 'look', name: 'remote' });
    expect(managedConfig('p-remote')).toMatchObject({ engine: 'a2a', a2aAgent: 'https://agent.example.com' });
    await call('p', 'delegate', { engine: 'cursor', task: 'look', name: 'cursor' });
    expect(managedConfig('p-cursor').sandboxMode).toBe('read-only');
    expect(managedConfig('p-cursor').delegation).toEqual({});
    expect(delegateServer('p-cursor')).toBeUndefined();
  });

  it('is not idle while a child works, and when it goes idle its children go, their spend kept until then', async () => {
    // Not woken by its child's end (notify: false): its own spend stays nothing.
    await start({ engine: 'codex', delegation: { maxDepth: 1, notify: false } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const m = mgr as any;
    let finish!: (s: string) => void;
    script.set('p-d1', [() => new Promise<string>((r) => (finish = r))]);
    await call('p', 'delegate', { engine: 'claude', task: 'slow', waitSeconds: 0 });
    m.pluginConfig.sessionTtlMinutes = 0;
    m.sessions.get('p').lastActivity = 0;
    m._cleanupIdleSessions();
    expect(mgr.hasSession('p')).toBe(true);
    finish('done');
    await call('p', 'delegate_wait', { name: 'd1', waitSeconds: 5 });
    // An idle child goes on its own; what it spent stays on the parent.
    m.sessions.get('p-d1').lastActivity = 0;
    m.sessions.get('p').lastActivity = Date.now();
    m._cleanupIdleSessions();
    expect(mgr.hasSession('p-d1')).toBe(false);
    expect(m._treeSpentUsd('p', m.sessions.get('p'))).toBeCloseTo(0.25);
    // And an idle parent takes its children with it.
    await call('p', 'delegate', { engine: 'claude', task: 'again', name: 'second' });
    m.sessions.get('p').lastActivity = 0;
    m._cleanupIdleSessions();
    expect(mgr.hasSession('p')).toBe(false);
    await new Promise((r) => setTimeout(r, 10));
    expect(mgr.hasSession('p-second')).toBe(false);
  });
});

// ─── Modes, commands and runs ────────────────────────────────────────────────

/** Wait until `ok()` holds, or fail after `ms`. */
async function until(ok: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The session a run started for its node, by the run's id prefix. */
const runSession = (): string | undefined => [...byName.keys()].find((n) => n.startsWith('wf-'));

/** A one-node workflow an agent writes, as the delegate tool's `mode` takes it. */
const oneAgent = (prompt = 'do it') =>
  JSON.stringify({
    verb: 'workflow',
    route: 'clawo',
    workflow: { name: 'w', nodes: [{ id: 'a', kind: 'agent', engine: 'codex', prompt }] },
  });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const internals = () => mgr as any;

describe('a delegating session: commands, modes and runs', () => {
  it('sends a task through an engine command, and a mode to a child on the engine that has it natively', async () => {
    await start({ fallbackEngines: ['codex'] });
    script.set('p-d1', ['boosted']);
    const boosted = await call('p', 'delegate', { engine: 'agy', mode: 'boost', task: 'speed up the parser' });
    expect(boosted).toMatchObject({
      ok: true,
      agent: 'd1',
      session: 'p-d1',
      engine: 'agy',
      status: 'done',
      reply: 'boosted',
      mode: {
        verb: 'boost',
        route: { kind: 'native', engine: 'agy', command: 'boost', session: 'p-d1' },
        status: 'done',
      },
    });
    // The mode's command took the task; the child waits for background work and goes on the session's fallbacks.
    expect(live('p-d1').sends).toEqual(['/boost speed up the parser']);
    expect(managedConfig('p-d1')).toMatchObject({
      awaitBackground: true,
      fallbackEngines: ['codex'],
      delegatedBy: 'p',
    });
    // The whole reply is on disk.
    expect(fs.readFileSync(boosted.replyPath as string, 'utf8')).toBe('boosted');

    // A command for a task, on the same child.
    live('p-d1').replies.push('reviewed');
    expect(await call('p', 'delegate_send', { name: 'd1', message: 'look again', command: '/review' })).toMatchObject({
      status: 'done',
      reply: 'reviewed',
    });
    expect(live('p-d1').sends.at(-1)).toBe('/review look again');
    expect(await call('p', 'delegate', { engine: 'agy', task: 'x', mode: 'boost', command: '/boost' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/command and mode cannot be combined/),
    });
  });

  it('calls another engine that has the mode when the one named has not, and holds the modes to delegation.modes', async () => {
    await start({ delegation: { modes: ['boost'] } });
    // codex has no boost: agy, which has it, runs it (named explicitly, so no quota is read).
    const r = await call('p', 'delegate', { engine: 'codex', mode: 'boost@agy', task: 'faster' });
    expect(r).toMatchObject({ engine: 'agy', mode: { route: { kind: 'source', engine: 'agy' } } });
    expect(await call('p', 'delegate', { engine: 'codex', mode: 'review', task: 'x' })).toMatchObject({
      ok: false,
      error: "session 'p' may not run review (delegation.modes)",
    });
    expect(await call('p', 'delegate', { task: 'x' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/engine must name an engine/),
    });
  });

  it("runs a mode on clawo's route as a run whose parent is the session, counted once in its tree", async () => {
    await start({ engine: 'claude', delegation: { engines: ['codex', 'claude'] } });
    scriptBy.push([/^wf-/, ['the run found it']]);
    const r = await call('p', 'delegate', { mode: oneAgent(), task: 'find it', name: 'finder', waitSeconds: 30 });
    expect(r).toMatchObject({
      ok: true,
      agent: 'finder',
      mode: { verb: 'workflow', route: { kind: 'clawo' }, status: 'done' },
      status: 'done',
      reply: 'the run found it',
    });
    const runId = r.runId as string;
    expect(runId).toMatch(/^wf-/);
    expect(internals().kernel.get(runId)).toMatchObject({ parentSession: 'p', state: 'completed', costUsd: 0.25 });
    // The agent's workflow was held to the session as an agent's is.
    expect(internals().kernel.get(runId).spec.authoredBy).toBe('agent');
    // Counted through the run's link to the session, and nowhere else: nothing charged on top.
    const p = internals().sessions.get('p');
    expect(p.retiredWorkersUsd).toBeUndefined();
    expect(internals()._treeSpentUsd('p', p)).toBeCloseTo(0.25);
    // The run's row in the ledger names the session it was started for.
    expect(readRunOutcomes().find((o) => o.runId === runId)).toMatchObject({ parentSession: 'p' });
    // Listed with the session's agents; a run takes no further task.
    expect((await call('p', 'delegate_list')).agents).toEqual([
      { agent: 'finder', runId, mode: 'workflow', status: 'done', costUsd: 0.25 },
    ]);
    // And with the session's status: its delegates are its runs too.
    expect(mgr.getStatus('p').delegates).toEqual([
      { agent: 'finder', runId, mode: 'workflow', status: 'done', running: false, costUsd: 0.25 },
    ]);
    expect(await call('p', 'delegate_send', { name: 'finder', message: 'more' })).toMatchObject({
      ok: false,
      error: "'finder' is a run: it takes no further task; delegate a new one",
    });
    // Engines a mode names are held to delegation.engines.
    expect(
      await call('p', 'delegate', { mode: JSON.stringify({ verb: 'best-of-n', engines: ['agy'] }), task: 'x' }),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/best-of-n on agy is refused/) });
  });

  it('counts a run in its tree live, holds the tree to its cap, keeps it busy, and cancels it on a stop', async () => {
    await start({ maxBudgetUsd: 0.5 });
    let finish!: (s: string) => void;
    scriptBy.push([/^wf-/, [() => new Promise<string>((r) => (finish = r))]]);
    const r = await call('p', 'delegate', { mode: oneAgent(), task: 'slow', waitSeconds: 0 });
    expect(r).toMatchObject({ ok: true, status: 'running', mode: 'workflow' });
    await until(() => !!runSession() && !!finish);
    const node = runSession()!;
    const p = internals().sessions.get('p');
    // The run's session, mid-turn, has spent 0.4: the session's tree has, as it goes.
    live(node).costUsd = 0.4;
    expect(internals()._treeSpentUsd('p', p)).toBeCloseTo(0.4);
    expect(await call('p', 'delegate_wait', { name: r.agent, waitSeconds: 0 })).toMatchObject({
      status: 'running',
      liveCostUsd: 0.4,
    });
    // The run's session works for the session: its turns are held to the session's cap, in its lineage.
    const chain = internals()._cappedChain(node, internals().sessions.get(node)) as Array<{ name: string }>;
    expect(chain.map((c) => c.name).at(-1)).toBe('p');
    expect((internals()._lineage(node) as string[]).slice(0, 2)).toEqual([
      internals()._workspaceLocks.sessionId(node),
      internals()._workspaceLocks.sessionId('p'),
    ]);
    // Busy: not reaped while the run runs.
    expect(internals()._busy('p', p)).toBe(true);
    live(node).costUsd = 0.6;
    await expect(mgr.sendMessage('p', 'more')).rejects.toThrow(/budget/i);
    // A stop cancels the run, and its end tells nobody.
    const runId = r.runId as string;
    await mgr.stopSession('p');
    finish('late');
    expect((await internals().kernel.wait(runId)).state).toBe('cancelled');
  });

  it('cancels a delegated run when the session is interrupted', async () => {
    await start();
    let finish!: (s: string) => void;
    scriptBy.push([/^wf-/, [() => new Promise<string>((r) => (finish = r))]]);
    const r = await call('p', 'delegate', { mode: oneAgent(), task: 'slow', name: 'slow', waitSeconds: 0 });
    await until(() => !!runSession() && !!finish);
    await mgr.interruptSession('p');
    // The scripted turn ends as an engine's interrupted turn would.
    finish('cut short');
    const done = await call('p', 'delegate_wait', { name: 'slow', waitSeconds: 10 });
    expect(done).toMatchObject({ ok: false, status: 'failed', error: expect.stringMatching(/interrupted/) });
    expect((await internals().kernel.wait(r.runId)).state).toBe('cancelled');
  });

  it('tells the session a job it did not wait for has ended, and wakes it when idle unless notify is off', async () => {
    await start();
    let finish!: (s: string) => void;
    script.set('p-d1', [() => new Promise<string>((r) => (finish = r))]);
    expect(await call('p', 'delegate', { engine: 'codex', task: 'long', waitSeconds: 0 })).toMatchObject({
      status: 'running',
    });
    expect(live('p').sends).toEqual([]);
    finish('the long answer');
    // Idle, it is woken with the notice.
    await until(() => live('p').sends.length === 1);
    expect(live('p').sends[0]).toMatch(
      /\[notice from clawo\] delegate d1 \(codex[^)]*\) done ok \$0\.2500 — delegate_wait d1/,
    );
    expect(await call('p', 'delegate_wait', { name: 'd1' })).toMatchObject({
      status: 'done',
      reply: 'the long answer',
    });

    // A call that waited for the end gets the result, and no notice comes.
    live('p-d1').replies.push('quick');
    expect(await call('p', 'delegate_send', { name: 'd1', message: 'again', waitSeconds: 5 })).toMatchObject({
      reply: 'quick',
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(live('p').sends).toHaveLength(1);
  });

  it('does not wake the session for a notice when notify is off: the notice rides its next turn', async () => {
    await start({ delegation: { notify: false } });
    let finish!: (s: string) => void;
    script.set('p-d1', [() => new Promise<string>((r) => (finish = r))]);
    await call('p', 'delegate', { engine: 'codex', task: 'long', waitSeconds: 0 });
    finish('done');
    await new Promise((r) => setTimeout(r, 200));
    expect(live('p').sends).toEqual([]);
    await mgr.sendMessage('p', 'next');
    expect(live('p').sends[0]).toMatch(/delegate d1 \(codex[^)]*\) done ok/);
    expect(live('p').sends[0]).toMatch(/next/);
  });

  it("writes a mode's answer from a child or a run into the session's conversation record", async () => {
    await mgr.startSession({ name: 'm', cwd: tmpDir, engine: 'claude', noSessionPersistence: true });
    script.set('m-boost-1', ['boosted for m']);
    const r = await mgr.sendMessage('m', 'make it fast', { mode: 'boost@agy' });
    expect(r.mode?.route).toMatchObject({ kind: 'source', engine: 'agy', session: 'm-boost-1' });
    const entries = () => internals().sessions.get('m').transcript.entries as Array<{ role: string; text: string }>;
    expect(entries()).toEqual([
      { role: 'user', text: 'make it fast' },
      { role: 'assistant', text: 'boosted for m' },
    ]);
  });
});

describe('modes held to the session that asks for them', () => {
  // `auto` reads a source engine's quota, which runs the engine's CLI: none here.
  beforeAll(async () => {
    const { quotaEngines, unregisterQuotaReader } = await import('../engine-quota.js');
    for (const engine of quotaEngines()) unregisterQuotaReader(engine);
  });

  const spec = (prompt = 'do it') => ({ name: 'w', nodes: [{ id: 'a', kind: 'agent', engine: 'codex', prompt }] });

  it("runs clawo's version on the engine a delegate call names when that engine lacks the mode", async () => {
    await start();
    let finish!: (s: string) => void;
    scriptBy.push([/^wf-/, [() => new Promise<string>((r) => (finish = r))]]);
    const r = await call('p', 'delegate', { engine: 'grok', mode: 'boost', task: 'faster', waitSeconds: 0 });
    expect(r).toMatchObject({ ok: true, status: 'running', mode: 'boost' });
    // No child on agy: a run whose agents are all on grok.
    expect([...byName.keys()].some((n) => n.startsWith('p-'))).toBe(false);
    const run = internals().kernel.get(r.runId as string);
    const agents = (run.spec.nodes as Array<{ kind: string; engine?: string }>).filter((n) => n.kind === 'agent');
    expect(agents.length).toBeGreaterThan(1);
    expect(agents.every((n) => n.engine === 'grok')).toBe(true);
    await call('p', 'delegate_stop', { name: r.agent });
    finish?.('stopped');
    // A route the agent gives still wins.
    script.set('p-d2', ['boosted on agy']);
    expect(await call('p', 'delegate', { engine: 'grok', mode: 'boost@agy', task: 'x' })).toMatchObject({
      engine: 'agy',
      mode: { route: { kind: 'source', engine: 'agy' } },
    });
  });

  it("holds a contract the agent wrote as its workflow's, and counts its pass as self-assessed", async () => {
    await start();
    scriptBy.push([/^wf-/, ['written']]);
    fs.writeFileSync(path.join(tmpDir, 'NOTES.md'), 'notes');
    const contract = { checks: [{ id: 'notes', type: 'file', path: 'NOTES.md' }] };
    const r = await call('p', 'delegate', {
      mode: JSON.stringify({ verb: 'workflow', route: 'clawo', workflow: spec(), contract }),
      task: 'write the notes',
      waitSeconds: 30,
    });
    expect(r).toMatchObject({ ok: true, status: 'done', mode: { verdict: 'self-assessed' } });
    const run = internals().kernel.get(r.runId as string);
    expect(run.spec.contract.checks[0]).toMatchObject({ id: 'notes' });
    expect(run.selfAssessed).toMatchObject({ run: true });
    // A check that runs on the host is the agent's only when the session runs commands unsandboxed.
    const hostCheck = { checks: [{ id: 't', type: 'command', cmd: 'true' }] };
    expect(
      await call('p', 'delegate', {
        mode: JSON.stringify({ verb: 'workflow', route: 'clawo', workflow: spec(), contract: hostCheck }),
        task: 'x',
      }),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/check 1 is a command check, which runs on the host/) });
  });

  it("holds a mode's child to the session's permissions and tools, not the server's default", async () => {
    await mgr.shutdown();
    mgr = newManager('bypassPermissions');
    await mgr.startSession({
      name: 'm',
      cwd: tmpDir,
      engine: 'claude',
      permissionMode: 'acceptEdits',
      noSessionPersistence: true,
      delegation: true,
    });
    await mgr.sendMessage('m', 'make it fast', { mode: 'boost@agy' });
    expect(live('m-boost-1').config).toMatchObject({ permissionMode: 'acceptEdits', sandboxMode: 'workspace-write' });
    // A delegate on another engine likewise.
    await call('m', 'delegate', { engine: 'agy', task: 'x' });
    expect(live('m-d1').config.permissionMode).toBe('acceptEdits');
    await call('m', 'delegate', { engine: 'codex', task: 'y' });
    expect(live('m-d2').config).toMatchObject({ permissionMode: 'acceptEdits', sandboxMode: 'workspace-write' });

    // Tools the session denies: on its own engine they go with the child (Claude Code's workflow, in a
    // child with ultracode); an engine that cannot be held to them is refused, not handed the tools.
    await mgr.startSession({
      name: 't',
      cwd: tmpDir,
      engine: 'claude',
      permissionMode: 'acceptEdits',
      disallowedTools: ['Bash'],
      noSessionPersistence: true,
      delegation: true,
    });
    live('t').nativeModes = CLAUDE_NATIVE_MODES;
    await mgr.sendMessage('t', 'migrate', { mode: 'workflow' });
    expect(live('t-workflow-1').config).toMatchObject({
      permissionMode: 'acceptEdits',
      disallowedTools: ['Bash'],
      ultracode: true,
    });
    await expect(mgr.sendMessage('t', 'make it fast', { mode: 'boost@agy' })).rejects.toThrow(
      /denies tools \(Bash\), and an agent on engine 'agy' cannot be held to that/,
    );
    expect(await call('t', 'delegate', { engine: 'codex', task: 'y' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/engine 'codex' cannot be held to that/),
    });
  });

  it("gives a mode's child no task when the session is interrupted while the child starts, and stops it", async () => {
    await mgr.startSession({ name: 'm', cwd: tmpDir, engine: 'claude', noSessionPersistence: true });
    let open!: () => void;
    startHolds.set('m-boost-1', new Promise<void>((r) => (open = r)));
    const sending = mgr.sendMessage('m', 'x', { mode: 'boost@agy' });
    await until(() => byName.has('m-boost-1'));
    await mgr.interruptSession('m');
    open();
    await expect(sending).rejects.toThrow(/boost was interrupted while its child m-boost-1 started/);
    expect(live('m-boost-1').sends).toEqual([]);
    expect(mgr.hasSession('m-boost-1')).toBe(false);
  });

  it("holds clawo's route to the spend caps over the session", async () => {
    scriptBy.push([/^wf-/, ['done']]);
    // maxBudgetUsd 0 caps nothing: the run starts with no cap of 0.
    await mgr.startSession({ name: 'z', cwd: tmpDir, engine: 'claude', maxBudgetUsd: 0, noSessionPersistence: true });
    const free = await mgr.sendMessage('z', 'x', { mode: { verb: 'workflow', route: 'clawo', workflow: spec() } });
    expect(free.mode).toMatchObject({ status: 'done' });
    // A spec's own cap is held to what is left.
    await mgr.startSession({ name: 'c', cwd: tmpDir, engine: 'claude', maxBudgetUsd: 5, noSessionPersistence: true });
    const big = await mgr.sendMessage('c', 'x', {
      mode: { verb: 'workflow', route: 'clawo', workflow: { ...spec(), maxBudgetUsd: 100 } },
    });
    expect(internals().kernel.get(big.mode!.route.runId).spec.maxBudgetUsd).toBe(5);
    // Nothing left: refused with the cap, before a run starts.
    await mgr.startSession({ name: 's', cwd: tmpDir, engine: 'claude', maxBudgetUsd: 0.2, noSessionPersistence: true });
    await mgr.sendMessage('s', 'spend it');
    const runs = internals().kernel.liveRecords().length;
    await expect(
      mgr.sendMessage('s', 'x', { mode: { verb: 'workflow', route: 'clawo', workflow: spec() } }),
    ).rejects.toThrow(/Budget exceeded/);
    expect(internals().kernel.liveRecords().length).toBe(runs);
  });

  it('lists where each mode runs as a send would take it, a spend cap included', async () => {
    await mgr.startSession({ name: 'free', cwd: tmpDir, engine: 'claude', noSessionPersistence: true });
    await mgr.startSession({
      name: 'capped',
      cwd: tmpDir,
      engine: 'claude',
      maxBudgetUsd: 3,
      noSessionPersistence: true,
    });
    const [free] = await mgr.engineCapabilities({ name: 'free' });
    const [capped] = await mgr.engineCapabilities({ name: 'capped' });
    expect(free.modes['deep-research']).toMatchObject({ route: 'source', engine: 'acp:grok' });
    // grok's research run is seen only at its end, so a capped session runs clawo's.
    expect(capped.modes['deep-research']).toMatchObject({ route: 'clawo' });
  });

  it("starts a mode's child and a delegate with what is left of the caps as their own", async () => {
    await mgr.startSession({
      name: 'k',
      cwd: tmpDir,
      engine: 'claude',
      maxBudgetUsd: 5,
      delegation: true,
      noSessionPersistence: true,
    });
    await mgr.sendMessage('k', 'x', { mode: 'boost@agy' });
    // An engine with a cap of its own (Claude Code's --max-budget-usd) stops there too.
    expect(live('k-boost-1').config.maxBudgetUsd).toBeGreaterThan(0);
    expect(live('k-boost-1').config.maxBudgetUsd).toBeLessThanOrEqual(5);
    await call('k', 'delegate', { engine: 'codex', task: 'y' });
    expect(live('k-d1').config.maxBudgetUsd).toBeLessThanOrEqual(5);
    // With no cap over the session, none.
    await mgr.startSession({ name: 'u', cwd: tmpDir, engine: 'claude', delegation: true, noSessionPersistence: true });
    await mgr.sendMessage('u', 'x', { mode: 'boost@agy' });
    expect(live('u-boost-1').config.maxBudgetUsd).toBeUndefined();
  });
});

describe('delegating by reply blocks', () => {
  it('runs the blocks between turns and starts the next turn with a report of each', async () => {
    await start({ engine: 'agy' });
    script.set('p-r', ['two findings']);
    live('p').replies.push(
      ['Asking for a review.', '<delegate engine="codex" name="r">review src/a.ts</delegate>', '<delegate-wait/>'].join(
        '\n',
      ),
      'All done: two findings.',
    );
    const out = await mgr.sendMessage('p', 'go');
    expect(live('p-r').sends).toEqual(['review src/a.ts']);
    expect(live('p').sends).toHaveLength(2);
    const report = live('p').sends[1];
    expect(report).toMatch(
      /<delegate-report name="r" status="done" cost-usd="0\.2500" reply-path="[^"]+">\ntwo findings\n<\/delegate-report>/,
    );
    expect(report).toMatch(/<delegate-report name="\?" status="refused">\nthe delegate-wait block names no agent/);
    expect(out.output).toBe('All done: two findings.');
    expect(out.orchestration).toBeUndefined();
    const entries = internals().sessions.get('p').transcript.entries as Array<{ role: string; text: string }>;
    expect(entries).toEqual([
      { role: 'user', text: 'go' },
      { role: 'assistant', text: 'All done: two findings.' },
    ]);
    // A later turn's blocks reach the agent it named: its next task, then its stop.
    live('p').replies.push('<delegate-send name="r">and src/b.ts</delegate-send>', 'ok');
    live('p-r').replies.push('one more');
    await mgr.sendMessage('p', 'more');
    expect(live('p-r').sends).toEqual(['review src/a.ts', 'and src/b.ts']);
    expect(live('p').sends.at(-1)).toMatch(/<delegate-report name="r" status="done"[^>]*>\none more/);
    live('p').replies.push('<delegate-stop name="r"/>', 'stopped it');
    await mgr.sendMessage('p', 'stop it');
    expect(live('p').sends.at(-1)).toMatch(/<delegate-report name="r" status="stopped" cost-usd="0\.5000">/);
    expect(mgr.hasSession('p-r')).toBe(false);
  });
});

describe('a workflow swarm node', () => {
  it('leads its swarm while it carries the run it belongs to', async () => {
    await mgr.startSession({
      name: 'coord',
      cwd: tmpDir,
      engine: 'claude',
      ownerRunId: 'wf-test-1',
      swarm: { unattended: true },
      messaging: false,
      noSessionPersistence: true,
    });
    expect(mgr.swarmStatus('coord')).toBeDefined();
    expect(managedConfig('coord').ownerRunId).toBe('wf-test-1');
  });
});

describe("clawo delegate from a session's shell", () => {
  it('acts for the session whose endpoint and token its engine process has', async () => {
    await start({ engine: 'agy' });
    script.set('p-d1', ['from the shell']);
    const env = internals().sessions.get('p').memberEnv as Record<string, string>;
    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
    const r = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
      const child = spawn(
        path.join(root, 'node_modules', '.bin', 'tsx'),
        [path.join(root, 'bin', 'cli.ts'), 'delegate', 'codex', 'review it', '--json'],
        { env: { ...process.env, ...env, NODE_NO_WARNINGS: '1' } },
      );
      let stdout = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.on('close', (code) => resolve({ code, stdout }));
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({
      ok: true,
      agent: 'd1',
      session: 'p-d1',
      status: 'done',
      reply: 'from the shell',
    });
    expect(managedConfig('p-d1').delegatedBy).toBe('p');
  });
});
