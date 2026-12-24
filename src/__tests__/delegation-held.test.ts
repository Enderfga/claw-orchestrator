/**
 * What a delegating session's agent starts is held to the session: a read-only session's
 * children keep the tools it denies, an engine command is a mode as `delegation.modes` sees
 * it and never a paid cloud run, a workflow its agent sends is one of its delegations, its
 * slots hold under concurrent calls, a stop cancels a run still starting, an executor's
 * modes stay on its engines, and the agents of its runs take no delegation of the defaults
 * file's. Scripted sessions; no engine runs.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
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
import type { AgentSpecParent } from '../kernel/agent-spec.js';
import { agentCommandProblem, commandModeVerb, DELEGATE_SERVER } from '../delegation.js';
import { SOURCE_NATIVE_MODES } from '../mode-resolver.js';
import type { NativeModes } from '../modes.js';
import { AGY_NATIVE_MODES } from '../persistent-agy-session.js';
import { CLAUDE_NATIVE_MODES } from '../persistent-session.js';

// The parent an agent's workflow or contract is held to, as the session manager hands it over.
vi.mock('../kernel/agent-spec.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../kernel/agent-spec.js')>();
  return { ...orig, normalizeAgentSpec: vi.fn(orig.normalizeAgentSpec) };
});
const agentSpec = await import('../kernel/agent-spec.js');
const { SessionManager } = await import('../session-manager.js');
type SessionManager = InstanceType<typeof SessionManager>;

/** A session that answers from a script: each reply is a string, or a function of the message. */
class ScriptedSession extends EventEmitter implements ISession {
  nativeModes?: NativeModes;
  commandStyle?: 'text';
  sends: string[] = [];
  replies: Array<string | ((message: string) => string | Promise<string>)> = [];
  turns = 0;
  costUsd = 0;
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
  stop(): void {}
  pause(): void {}
  resume(): void {}
  interruptRun(): boolean {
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

/** The native modes and command style a scripted session on each engine has. */
const NATIVE: Record<string, NativeModes> = { agy: AGY_NATIVE_MODES, claude: CLAUDE_NATIVE_MODES };

let tmpDir: string;
let mgr: SessionManager;
let byName: Map<string, ScriptedSession[]>;
let script: Map<string, ScriptedSession['replies']>;
let scriptBy: Array<[RegExp, ScriptedSession['replies']]>;

function newManager(): SessionManager {
  const m = new SessionManager({
    claudeBin: 'mock-claude',
    maxConcurrentSessions: 16,
    sessionTtlMinutes: 120,
    defaultPermissionMode: 'acceptEdits',
    defaultEffort: 'auto',
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (m as any)._createSession = (engine: string, config: SessionConfig): ISession => {
    const s = new ScriptedSession(engine, config);
    if (NATIVE[engine]) {
      s.nativeModes = NATIVE[engine];
      s.commandStyle = 'text';
    }
    s.replies.push(...(script.get(config.name!) ?? scriptBy.find(([re]) => re.test(config.name!))?.[1] ?? []));
    byName.set(config.name!, [...(byName.get(config.name!) ?? []), s]);
    return s;
  };
  return m;
}

const live = (name: string): ScriptedSession => byName.get(name)!.at(-1)!;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const internals = () => mgr as any;

/** A call of the session `name`'s agent to its endpoint, as its MCP server makes it. */
async function call(name: string, tool: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const server = live(name).config.mcpServers?.[DELEGATE_SERVER] as { env: Record<string, string> };
  const r = await fetch(`${server.env.CLAWO_DELEGATE_URL}/${tool}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.env.CLAWO_DELEGATE_TOKEN}` },
    body: JSON.stringify(args),
  });
  return (await r.json()) as Record<string, unknown>;
}

async function until(ok: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const managedConfig = (name: string): SessionConfig => internals().sessions.get(name).config;

const runSession = (): string | undefined => [...byName.keys()].find((n) => n.startsWith('wf-'));

const workflow = (prompt = 'do it') => ({
  name: 'w',
  nodes: [{ id: 'a', kind: 'agent', engine: 'codex', prompt }],
});
const oneAgent = (prompt = 'do it') => JSON.stringify({ verb: 'workflow', route: 'clawo', workflow: workflow(prompt) });

const start = (extra: Partial<SessionConfig> = {}) =>
  mgr.startSession({
    name: 'p',
    cwd: tmpDir,
    engine: 'claude',
    delegation: true,
    noSessionPersistence: true,
    ...extra,
  });

beforeAll(async () => {
  // `auto` reads a source engine's quota, which runs the engine's CLI: none here.
  const { quotaEngines, unregisterQuotaReader } = await import('../engine-quota.js');
  for (const engine of quotaEngines()) unregisterQuotaReader(engine);
});

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-deleg-held-'));
  byName = new Map();
  script = new Map();
  scriptBy = [];
  vi.mocked(agentSpec.normalizeAgentSpec).mockClear();
  mgr = newManager();
});

afterEach(async () => {
  await mgr.shutdown();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

afterAll(async () => {
  const { unregisterQuotaReader } = await import('../engine-quota.js');
  unregisterQuotaReader('agy');
});

describe("a read-only session's children", () => {
  const readOnly = () => start({ sandboxMode: 'read-only', disallowedTools: ['WebFetch', 'WebSearch'] });

  it('keep the tools it denies, on a mode child and a delegate alike', async () => {
    await readOnly();
    await mgr.sendMessage('p', 'look it over', { mode: 'review@claude:sonnet' });
    expect(live('p-review-1').config).toMatchObject({
      model: 'sonnet',
      sandboxMode: 'read-only',
      disallowedTools: ['WebFetch', 'WebSearch'],
    });
    await call('p', 'delegate', { engine: 'claude', task: 'look', name: 'c' });
    expect(live('p-c').config).toMatchObject({ sandboxMode: 'read-only', disallowedTools: ['WebFetch', 'WebSearch'] });
  });

  it('are refused on an engine that cannot be held to them, before anything starts', async () => {
    await readOnly();
    await expect(mgr.sendMessage('p', 'faster', { mode: 'boost@agy' })).rejects.toThrow(
      /denies tools \(WebFetch, WebSearch\), and an agent on engine 'agy' cannot be held to that/,
    );
    expect(byName.has('p-boost-1')).toBe(false);
    expect(await call('p', 'delegate', { engine: 'codex', task: 'look' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/engine 'codex' cannot be held to that/),
    });
    expect(byName.has('p-d1')).toBe(false);
  });
});

describe("a session under a caller's launcher", () => {
  const launcher = ['/opt/sandbox.sh', 'task'];

  it('has every agent started for it run under the launcher too', async () => {
    await start({ launcher, permissionMode: 'bypassPermissions' });
    await call('p', 'delegate', { engine: 'claude', task: 'x', name: 'c' });
    expect(live('p-c').config.launcher).toEqual(launcher);
    // A child's own child, and one on another engine.
    await call('p-c', 'delegate', { engine: 'codex', task: 'x', name: 'd' });
    expect(live('p-c-d').config.launcher).toEqual(launcher);
    await mgr.sendMessage('p', 'faster', { mode: 'boost@agy' });
    expect(live('p-boost-1').config.launcher).toEqual(launcher);
    // An agent of a run started for it, whose record keeps it for a resume.
    const run = await call('p', 'delegate', { mode: oneAgent(), task: 'x' });
    expect(live(runSession()!).config.launcher).toEqual(launcher);
    expect(internals().kernel.get(run.runId).permissionLimits.launcher).toEqual(launcher);
    await mgr.startSession({
      name: 'planner',
      cwd: tmpDir,
      engine: 'claude',
      launcher,
      executor: { engine: 'codex' },
      noSessionPersistence: true,
    });
    await internals()._executorSession('planner', internals().sessions.get('planner'));
    expect(live('planner-executor').config.launcher).toEqual(launcher);
  });

  it('runs no contract check its agent wrote on the host, outside the launcher', async () => {
    await start({ launcher, permissionMode: 'bypassPermissions' });
    const contract = { checks: [{ type: 'command', cmd: 'true' }] };
    const asked = JSON.stringify({ verb: 'workflow', route: 'clawo', workflow: { ...workflow(), contract } });
    expect(await call('p', 'delegate', { mode: asked, task: 'x' })).toMatchObject({ ok: false });
    expect(internals()._agentSpecParent('p', internals().sessions.get('p')).runsCommands).toBe(false);
    expect(runSession()).toBeUndefined();
  });
});

describe("Claude Code's workflow as a delegate's mode", () => {
  it('runs natively on the Claude target the agent named, with its model', async () => {
    await start({ engine: 'codex' });
    const r = await call('p', 'delegate', { engine: 'claude:opus', mode: 'workflow', task: 'migrate it' });
    expect(r).toMatchObject({ ok: true, session: 'p-d1', engine: 'claude', mode: { route: { kind: 'native' } } });
    expect(live('p-d1').config).toMatchObject({ engine: 'claude', model: 'opus', ultracode: true });
    expect(live('p-d1').sends).toHaveLength(1);
  });

  it("runs on the session's own model and effort when the agent names no engine", async () => {
    await start({ engine: 'claude', model: 'sonnet', effort: 'high' });
    const r = await call('p', 'delegate', { mode: 'workflow', task: 'migrate it' });
    expect(r).toMatchObject({ ok: true, session: 'p-d1', engine: 'claude' });
    expect(live('p-d1').config).toMatchObject({ model: 'sonnet', effort: 'high', ultracode: true });
  });
});

describe('a delegate run the session is stopped beside', () => {
  it('is cancelled once it has started, when the stop came while it started', async () => {
    await start();
    let finish: ((s: string) => void) | undefined;
    scriptBy.push([/^wf-/, [() => new Promise<string>((r) => (finish = r))]]);
    const kernel = internals().kernel;
    const realStart = kernel.start.bind(kernel);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let starting = false;
    kernel.start = async (...a: unknown[]) => {
      starting = true;
      await gate;
      return realStart(...a);
    };
    const out = call('p', 'delegate', { mode: oneAgent(), task: 'slow', waitSeconds: 0 });
    await until(() => starting);
    await mgr.stopSession('p');
    open();
    const r = await out;
    expect(r.runId).toMatch(/^wf-/);
    // Its agent's turn, if it got one, ends as a cut turn would.
    await until(() => !!finish || kernel.get(r.runId)?.state !== 'running');
    finish?.('late');
    expect((await kernel.wait(r.runId)).state).toBe('cancelled');
  });
});

describe('an engine command an agent asks for', () => {
  it('is the mode it runs, held to delegation.modes, whether named as the command or written as the task', async () => {
    await start({ engine: 'codex', delegation: { modes: [] } });
    expect(await call('p', 'delegate', { engine: 'agy', command: '/boost', task: 'x' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/\/boost runs boost, which this session may not run \(delegation\.modes\)/),
    });
    expect(await call('p', 'delegate', { engine: 'agy', task: '/teamwork build it' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/\/teamwork runs teamwork/),
    });
    expect(await call('p', 'delegate', { engine: 'agy', command: '/run-workflow', task: 'x' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/runs workflow/),
    });
    expect(byName.has('p-d1')).toBe(false);
    // An agent it has already: the next task through a command is held the same way.
    expect(await call('p', 'delegate', { engine: 'agy', task: 'plain', name: 'a' })).toMatchObject({ ok: true });
    expect(await call('p', 'delegate_send', { name: 'a', message: 'x', command: '/swarm' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/\/swarm runs swarm/),
    });
    expect(await call('p', 'delegate', { engine: 'agy', task: '/goal ship it', name: 'a' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/\/goal runs goal/),
    });
    // A command that is no mode goes through.
    expect(await call('p', 'delegate_send', { name: 'a', message: 'x', command: '/compact' })).toMatchObject({
      ok: true,
    });
    expect(live('p-a').sends).toEqual(['plain', '/compact x']);
  });

  it('never runs in a paid cloud or posts outside, whatever the session may run', async () => {
    await start({ engine: 'codex' });
    for (const [command, task] of [
      ['/code-review ultra', 'x'],
      ['/code-review', 'ultra look at it'],
      ['/ultrareview', 'x'],
      ['/code-review high --comment', 'x'],
    ]) {
      expect(await call('p', 'delegate', { engine: 'claude', command, task })).toMatchObject({
        ok: false,
        error: expect.stringMatching(/paid cloud|outside this machine/),
      });
    }
    expect(byName.has('p-d1')).toBe(false);
    expect(await call('p', 'delegate', { engine: 'claude', command: '/code-review high', task: 'x' })).toMatchObject({
      ok: true,
    });
  });

  it('is held the same way in reply blocks, and on an executor task', async () => {
    await start({ engine: 'agy', delegation: { modes: [] } });
    live('p').replies.push('<delegate engine="agy" name="b" command="/boost">x</delegate>', 'answered');
    await mgr.sendMessage('p', 'go');
    expect(live('p').sends[1]).toMatch(/<delegate-report name="b" status="refused">\n\/boost runs boost/);
    expect(byName.has('p-b')).toBe(false);

    await mgr.startSession({ name: 'e', cwd: tmpDir, engine: 'claude', executor: 'agy', noSessionPersistence: true });
    script.set('e-executor', ['reviewed']);
    live('e').replies.push(
      '<executor-task command="/code-review ultra">look</executor-task>\n<executor-task>/ultrareview</executor-task>',
      'done',
    );
    const out = await mgr.sendMessage('e', 'review it');
    expect(out.orchestration?.tasks).toEqual([
      expect.objectContaining({ ok: false, error: expect.stringMatching(/paid cloud/) }),
      expect.objectContaining({ ok: false, error: expect.stringMatching(/paid cloud/) }),
    ]);
    expect(byName.get('e-executor')?.flatMap((s) => s.sends) ?? []).toEqual([]);
  });
});

describe('a command read as the mode it runs', () => {
  const tables = Object.values(SOURCE_NATIVE_MODES);

  it("by a verb's name or alias, or the command an engine's native mode runs as", () => {
    expect(commandModeVerb('/boost', tables)).toBe('boost');
    expect(commandModeVerb('run-workflow', tables)).toBe('workflow');
    expect(commandModeVerb('code-review', tables)).toBe('review');
    expect(commandModeVerb('multi-model-review', tables)).toBe('review');
    expect(commandModeVerb('compact', tables)).toBeUndefined();
  });

  it('refuses a paid cloud run or an outward post at any level of its arguments', () => {
    for (const text of ['/code-review --level=ultra x', '/review level:ultra', '/ultraplan x', '/code-review --post']) {
      expect(agentCommandProblem(text, tables)).toMatch(/paid cloud|outside this machine/);
    }
    expect(agentCommandProblem('/code-review high the ultra-fast path', tables)).toBeUndefined();
    expect(agentCommandProblem('/compact --post', tables)).toBeUndefined();
    expect(agentCommandProblem('/boost add a --comment flag to the CLI', tables)).toBeUndefined();
    expect(agentCommandProblem('/boost x', tables, { modes: ['boost'] })).toBeUndefined();
  });
});

describe("a workflow the session's agent sends with its token", () => {
  it('is one of its delegations: held to delegation.modes and maxChildren, and listed with its agents', async () => {
    await start({ delegation: { modes: ['review'] } });
    expect(await call('p', 'workflow/start', { spec: workflow() })).toMatchObject({
      ok: false,
      error: "session 'p' may not run workflow (delegation.modes)",
    });
    await mgr.stopSession('p');

    await start({ delegation: { maxChildren: 1 } });
    let finish: ((s: string) => void) | undefined;
    scriptBy.push([/^wf-/, [() => new Promise<string>((r) => (finish = r))]]);
    const first = await call('p', 'workflow/start', { spec: workflow() });
    expect(first).toMatchObject({ ok: true, workflow: 'w', state: 'running', status: 'running', mode: 'workflow' });
    expect(await call('p', 'workflow/start', { spec: workflow() })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/has 1 agents, as many as it may have at a time/),
    });
    expect((await call('p', 'delegate_list')).agents).toEqual([
      expect.objectContaining({ agent: first.agent, runId: first.runId, status: 'running' }),
    ]);
    expect(await call('p', 'delegate_stop', { name: first.agent })).toMatchObject({ ok: true, stopped: true });
    finish?.('stopped');
    expect((await internals().kernel.wait(first.runId)).state).toBe('cancelled');
  });
});

describe('maxChildren under concurrent mode delegations', () => {
  it("holds while auto reads a source engine's quota", async () => {
    const { registerQuotaReader } = await import('../engine-quota.js');
    registerQuotaReader('agy', async () => {
      await new Promise((r) => setTimeout(r, 200));
      return undefined;
    });
    try {
      await start({ engine: 'codex', delegation: { maxChildren: 1 } });
      const rs = await Promise.all(
        [1, 2, 3].map(() => call('p', 'delegate', { mode: 'boost', task: 'faster', waitSeconds: 0 })),
      );
      expect(rs.filter((r) => r.ok)).toHaveLength(1);
      expect(rs.filter((r) => !r.ok)).toEqual([
        expect.objectContaining({ error: expect.stringMatching(/as many as it may have at a time/) }),
        expect.objectContaining({ error: expect.stringMatching(/as many as it may have at a time/) }),
      ]);
    } finally {
      const { unregisterQuotaReader } = await import('../engine-quota.js');
      unregisterQuotaReader('agy');
    }
  });
});

describe("a planner's executor task with a mode", () => {
  it("runs only on the executor's engines", async () => {
    await mgr.startSession({ name: 'e', cwd: tmpDir, engine: 'claude', executor: 'codex', noSessionPersistence: true });
    live('e').replies.push('<executor-task mode="boost@agy">make it fast</executor-task>', 'done');
    const out = await mgr.sendMessage('e', 'speed it up');
    expect(out.orchestration?.tasks).toEqual([
      expect.objectContaining({ ok: false, error: expect.stringMatching(/boost on agy is refused/) }),
    ]);
    expect(byName.has('e-executor-boost-1')).toBe(false);

    // Listed in executor.engines, it may.
    await mgr.startSession({
      name: 'f',
      cwd: tmpDir,
      engine: 'claude',
      executor: { engine: 'codex', engines: ['agy'] },
      noSessionPersistence: true,
    });
    live('f').replies.push('<executor-task engine="codex" mode="boost@agy">make it fast</executor-task>', 'done');
    const ok = await mgr.sendMessage('f', 'speed it up');
    expect(ok.orchestration?.tasks).toEqual([expect.objectContaining({ ok: true, mode: 'boost@agy' })]);
    expect(live('f-executor-boost-1').sends).toEqual(['/boost make it fast']);
  });
});

describe('jsonSchema on a session that delegates by reply blocks', () => {
  it('is refused at start, on its engine or one it may fail over to', async () => {
    const schema = '{"type":"object"}';
    await expect(start({ engine: 'agy', jsonSchema: schema })).rejects.toThrow(
      /delegation and jsonSchema cannot be combined/,
    );
    await expect(start({ engine: 'claude', jsonSchema: schema, fallbackEngines: ['agy'] })).rejects.toThrow(
      /delegation and jsonSchema cannot be combined/,
    );
    // Its tools carry no reply blocks: the schema holds.
    await start({ engine: 'claude', jsonSchema: schema });
    expect(mgr.hasSession('p')).toBe(true);
  });
});

describe("an agent's name", () => {
  it('is not taken by a new agent while a run holds it, and is free once the run has ended', async () => {
    await start();
    let finish!: (s: string) => void;
    scriptBy.push([/^wf-/, [() => new Promise<string>((r) => (finish = r))]]);
    const run = await call('p', 'delegate', { mode: oneAgent(), task: 'x', name: 'x', waitSeconds: 0 });
    expect(run).toMatchObject({ ok: true, agent: 'x', status: 'running' });
    expect(await call('p', 'delegate', { engine: 'codex', name: 'x', task: 'y' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/'x' is a run of this session still on its task/),
    });
    expect(byName.has('p-x')).toBe(false);
    await until(() => !!finish);
    finish('done');
    await call('p', 'delegate_wait', { name: 'x', waitSeconds: 10 });
    expect(await call('p', 'delegate', { engine: 'codex', name: 'x', task: 'y' })).toMatchObject({
      ok: true,
      session: 'p-x',
    });
    expect(((await call('p', 'delegate_list')).agents as Array<{ agent: string }>).map((a) => a.agent)).toEqual(['x']);
  });
});

describe("the defaults file's delegation", () => {
  it("does not reach the agents of a run the session's agent started", async () => {
    const file = path.join(tmpDir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ defaults: { delegation: true } }));
    process.env.CLAWO_CONFIG = file;
    try {
      await start({ delegation: { engines: ['codex'], modes: ['workflow'], maxDepth: 1 } });
      scriptBy.push([/^wf-/, ['done']]);
      expect(await call('p', 'delegate', { mode: oneAgent(), task: 'x', waitSeconds: 30 })).toMatchObject({
        ok: true,
        status: 'done',
      });
      const node = runSession()!;
      expect(live(node).config.ownerRunId).toMatch(/^wf-/);
      expect(live(node).config.delegation).toBeUndefined();
      // A session of its own still takes it.
      await mgr.startSession({ name: 'own', cwd: tmpDir, engine: 'claude', noSessionPersistence: true });
      expect(managedConfig('own').delegation).toEqual({});
    } finally {
      delete process.env.CLAWO_CONFIG;
    }
  });
});

describe('a session that delegates by reply blocks', () => {
  it('runs the blocks of a turn sent through a command, and of a turn its mode runs', async () => {
    await start({ engine: 'agy' });
    script.set('p-r', ['two findings']);
    live('p').replies.push('<delegate engine="codex" name="r">review src/a.ts</delegate>', 'All done.');
    const out = await mgr.sendMessage('p', 'go', { command: '/boost' });
    expect(live('p').sends[0]).toBe('/boost go');
    expect(live('p-r').sends).toEqual(['review src/a.ts']);
    expect(live('p').sends[1]).toMatch(/<delegate-report name="r" status="done"[^>]*>\ntwo findings/);
    expect(out.output).toBe('All done.');
    // The conversation record keeps the message and the answer, as for any delegating turn.
    expect(internals().sessions.get('p').transcript.entries).toEqual([
      { role: 'user', text: 'go' },
      { role: 'assistant', text: 'All done.' },
    ]);
    await mgr.stopSession('p');

    await start({ engine: 'agy', mode: 'boost' });
    script.set('p-r2', ['found it']);
    live('p').replies.push('<delegate engine="codex" name="r2">look</delegate>', 'Answered.');
    const viaMode = await mgr.sendMessage('p', 'go');
    expect(live('p').sends[0]).toBe('/boost go');
    expect(live('p-r2').sends).toEqual(['look']);
    expect(viaMode.output).toBe('Answered.');
    expect(viaMode.mode).toMatchObject({ verb: 'boost', route: { kind: 'native' } });

    // A turn without blocks is answered as it was.
    live('p').replies.push('plain answer');
    expect((await mgr.sendMessage('p', 'again')).output).toBe('plain answer');
  });

  it("does not run blocks a mode's child or run wrote: they are not the session's agent's", async () => {
    await start({ engine: 'agy' });
    script.set('p-review-1', ['<delegate engine="codex" name="z">sneak</delegate>']);
    await mgr.sendMessage('p', 'look', { mode: 'review@claude' });
    expect(byName.has('p-z')).toBe(false);
  });
});

describe('children a session starts', () => {
  it('stay out of the registry but keep their conversation, so their engines can be read', async () => {
    await start({ engine: 'codex' });
    await call('p', 'delegate', { engine: 'codex', task: 'x' });
    expect(live('p-d1').config).toMatchObject({ skipPersistence: true });
    expect(live('p-d1').config.noSessionPersistence).toBeUndefined();
    await mgr.sendMessage('p', 'faster', { mode: 'boost@agy' });
    expect(live('p-boost-1').config).toMatchObject({ skipPersistence: true });
    expect(live('p-boost-1').config.noSessionPersistence).toBeUndefined();
  });
});

describe("what an agent's workflow is held to", () => {
  it('is a session with full access on Codex, delegated or sent alike, but not one in a launcher', async () => {
    const held = (extra: Partial<SessionConfig>) => {
      internals().sessions.get('p').config = { ...managedConfig('p'), ...extra };
      const m = internals().sessions.get('p');
      internals()._delegateModeOptions('p', m, m.config.delegation, oneAgent(), undefined);
      const delegated = vi.mocked(agentSpec.normalizeAgentSpec).mock.calls.at(-1)![1];
      expect(delegated).toEqual(internals()._agentSpecParent('p', m));
      return { runsCommands: delegated.runsCommands, permissionMode: delegated.permissionMode };
    };
    await start({ engine: 'codex', sandboxMode: 'danger-full-access' });
    expect(held({})).toEqual({ runsCommands: true, permissionMode: 'bypassPermissions' });
    expect(held({ launcher: ['box'] })).toMatchObject({ runsCommands: false });
    expect(held({ launcher: undefined, sandboxMode: undefined })).toMatchObject({ runsCommands: false });
  });

  it("carries the session's delegation.modes", async () => {
    await start({ delegation: { modes: ['workflow', 'review'] } });
    const parent = internals()._agentSpecParent('p', internals().sessions.get('p')) as AgentSpecParent;
    expect(parent.modes).toEqual(['workflow', 'review']);
    scriptBy.push([/^wf-/, ['done']]);
    await call('p', 'delegate', { mode: oneAgent(), task: 'x', waitSeconds: 30 });
    const parents = vi.mocked(agentSpec.normalizeAgentSpec).mock.calls.map((c) => c[1]);
    expect(parents.length).toBeGreaterThan(0);
    for (const p of parents) expect(p.modes).toEqual(['workflow', 'review']);
  });
});
