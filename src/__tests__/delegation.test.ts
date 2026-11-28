/**
 * Delegation (`delegation`): a session's agent hands work to other engines
 * itself, through clawo's delegation tools — an MCP server that calls the
 * session manager's delegation endpoint with the session's own token. The spec
 * and the endpoint of src/delegation.ts, and the children the session manager
 * runs on scripted sessions.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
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
import { readRunLedger } from '../run-ledger.js';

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
    const text = String(message);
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
const savedRuns = process.env.CLAWO_RUNS_DIR;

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
    expect(server.args.at(-1)).toMatch(/bin[\\/]delegate-mcp\.(js|ts)$/);
    expect(server.env.CLAWO_DELEGATE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(server.env.CLAWO_DELEGATE_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    expect(server.env.CLAWO_DELEGATE_READ_ONLY).toBeUndefined();
    expect(live('p').config.mcpServers?.docs).toEqual({ command: 'docs-mcp' });
    // The token and its server are the engine's only: not in the session's config.
    expect(managedConfig('p').mcpServers).toEqual({ docs: { command: 'docs-mcp' } });
    expect(managedConfig('p').delegation).toEqual({});
  });

  it('is refused on an engine that takes no MCP servers, and when a server of its own takes the name', async () => {
    await expect(start({ engine: 'agy' })).rejects.toThrow(
      /delegation needs MCP servers: mcpServers is not supported on agy/,
    );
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
    // In the session's directory, with its sandbox; a permission mode only on its own engine.
    expect(live('p-d1').config).toMatchObject({
      cwd: tmpDir,
      addDir: ['/extra'],
      sandboxMode: 'workspace-write',
      delegatedBy: 'p',
      noSessionPersistence: true,
    });
    expect(live('p-d1').config.permissionMode).not.toBe('bypassPermissions');
    expect(mgr.getStatus('p-d1').delegatedBy).toBe('p');
    expect(mgr.getStatus('p').delegates).toEqual([
      { agent: 'd1', session: 'p-d1', engine: 'codex', model: 'gpt-5.5', running: false, costUsd: 0.25 },
    ]);

    // A name: the agent addresses it later, and a second task to that name goes to the same child.
    const named = await call('p', 'delegate', { engine: 'claude', task: 'first', name: 'reviewer' });
    expect(named).toMatchObject({ agent: 'reviewer', session: 'p-reviewer', engine: 'claude', status: 'done' });
    expect(live('p-reviewer').config.permissionMode).toBe('bypassPermissions');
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
    // On an engine that takes no MCP servers, a child works on its own, with no tools to delegate further.
    expect(managedConfig('p-scout').delegation).toBeUndefined();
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
      status: 'failed',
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

  it('refuses delegation where its tools cannot run, and gives a child none there', async () => {
    await expect(start({ engine: 'cursor', sandboxMode: 'read-only' })).rejects.toThrow(
      /not supported on a read-only cursor session/,
    );
    await expect(start({ engine: 'opencode', sandboxMode: 'read-only' })).rejects.toThrow(
      /not supported on a read-only opencode session/,
    );
    await expect(start({ worktree: true })).rejects.toThrow(/delegation and worktree cannot be combined/);
    await start({ sandboxMode: 'read-only' });
    await call('p', 'delegate', { engine: 'acp:kimi-code', task: 'look', name: 'acp' });
    expect(managedConfig('p-acp')).toMatchObject({ engine: 'acp', permissionMode: 'plan' });
    expect(managedConfig('p-acp').sandboxMode).toBeUndefined();
    await call('p', 'delegate', { engine: 'a2a:https://agent.example.com', task: 'look', name: 'remote' });
    expect(managedConfig('p-remote')).toMatchObject({ engine: 'a2a', a2aAgent: 'https://agent.example.com' });
    await call('p', 'delegate', { engine: 'cursor', task: 'look', name: 'cursor' });
    expect(managedConfig('p-cursor').sandboxMode).toBe('read-only');
    expect(managedConfig('p-cursor').delegation).toBeUndefined();
  });

  it('is not idle while a child works, and when it goes idle its children go, their spend kept until then', async () => {
    await start({ engine: 'codex', delegation: { maxDepth: 1 } });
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
