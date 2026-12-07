/**
 * A workflow an agent wrote, started through `workflowStart`: marked
 * `authoredBy: 'agent'`, or sent with a session's token to the sessions'
 * endpoint (`workflow/start`). Either way it is held to the session it came
 * from (`normalizeAgentSpec`) before it starts — refused for a human gate or
 * secrets, its agents' sandbox and permissions and its budget clamped to the
 * session's — and the run is the session's. A caller's own spec starts as given.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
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
import type { AgentNode, RunRecord, WorkflowSpec } from '../kernel/types.js';
import { DELEGATE_SERVER } from '../delegation.js';
import { SessionManager } from '../session-manager.js';

/** A session that answers every send with `ok` and costs 0.25 USD a turn. */
class FakeSession extends EventEmitter implements ISession {
  turns = 0;
  constructor(readonly config: SessionConfig) {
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
  async send(_message: string | unknown[], _options?: SessionSendOptions): Promise<TurnResult> {
    this.turns++;
    return { text: 'ok', event: { type: 'result', result: 'ok' } };
  }
  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    return {
      turns: this.turns,
      turnsSucceeded: this.turns,
      toolCalls: 0,
      toolErrors: 0,
      tokensIn: 0,
      tokensOut: 0,
      cachedTokens: 0,
      costUsd: this.turns * 0.25,
      isReady: true,
      startTime: null,
      lastActivity: null,
      contextPercent: 0,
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
      totalUsd: this.turns * 0.25,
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

let tmp: string;
let mgr: SessionManager;
let made: Map<string, FakeSession>;

interface Kernel {
  setExecutor(kind: string, f: (node: unknown) => Promise<{ ok: boolean; output?: string }>): void;
  wait(runId: string): Promise<RunRecord | undefined>;
}
const kernel = (): Kernel => (mgr as unknown as { kernel: Kernel }).kernel;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-wf-agent-')));
  made = new Map();
  mgr = new SessionManager({
    claudeBin: 'mock-claude',
    maxConcurrentSessions: 8,
    sessionTtlMinutes: 120,
    defaultPermissionMode: 'acceptEdits',
    defaultEffort: 'auto',
  });
  (mgr as unknown as { _createSession: (engine: string, config: SessionConfig) => ISession })._createSession = (
    _engine,
    config,
  ) => {
    const s = new FakeSession(config);
    made.set(config.name!, s);
    return s;
  };
  // No agent of a run spawns an engine.
  kernel().setExecutor('agent', async () => ({ ok: true, output: 'done' }));
});

afterEach(async () => {
  await mgr.shutdown();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const startSession = (extra: Partial<SessionConfig> = {}) =>
  mgr.startSession({
    name: 'p',
    cwd: tmp,
    engine: 'claude',
    sandboxMode: 'workspace-write',
    permissionMode: 'acceptEdits',
    maxBudgetUsd: 3,
    noSessionPersistence: true,
    ...extra,
  });

/** A spec whose agent asks for more than the session has. */
const greedy = (over: Record<string, unknown> = {}): WorkflowSpec =>
  ({
    name: 'agents-own',
    maxBudgetUsd: 100,
    nodes: [
      {
        id: 'a',
        kind: 'agent',
        prompt: 'go',
        engine: 'claude',
        sandboxMode: 'danger-full-access',
        permissionMode: 'bypassPermissions',
      },
    ],
    ...over,
  }) as WorkflowSpec;

const agentNode = (record: RunRecord): AgentNode => record.spec.nodes[0] as AgentNode;

/** A call to the sessions' endpoint with the session's token, as its agent makes one. */
async function viaToken(name: string, route: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const server = made.get(name)!.config.mcpServers?.[DELEGATE_SERVER] as { env: Record<string, string> } | undefined;
  const url = server?.env.CLAWO_DELEGATE_URL;
  const token = server?.env.CLAWO_DELEGATE_TOKEN;
  if (!url || !token) throw new Error(`session '${name}' has no endpoint token`);
  const r = await fetch(`${url}/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return (await r.json()) as Record<string, unknown>;
}

describe("an agent's workflow through workflowStart (authoredBy: 'agent')", () => {
  it("clamps its agents' sandbox and permissions and its budget to the session's, and is the session's run", async () => {
    await startSession();
    // The session has spent 0.25 of its 3 USD: the run may spend what is left.
    await mgr.sendMessage('p', 'hello');
    const record = await mgr.workflowStart(greedy({ authoredBy: 'agent' }), { parentSession: 'p' });
    expect(record.spec.authoredBy).toBe('agent');
    expect(record.spec.maxBudgetUsd).toBeCloseTo(2.75);
    expect(agentNode(record)).toMatchObject({ sandboxMode: 'workspace-write', permissionMode: 'acceptEdits' });
    expect(record.parentSession).toBe('p');
    expect(record.spec.cwd).toBe(tmp);
    await kernel().wait(record.runId);
  });

  it("holds a read-only session's agents to reading", async () => {
    await startSession({ sandboxMode: 'read-only' });
    const record = await mgr.workflowStart(greedy({ authoredBy: 'agent' }), { parentSession: 'p' });
    expect(agentNode(record)).toMatchObject({ sandboxMode: 'read-only', permissionMode: 'plan' });
    await kernel().wait(record.runId);
  });

  it('refuses a human gate or secrets, and a directory outside the session', async () => {
    await startSession();
    const gate = greedy({ authoredBy: 'agent', nodes: [{ id: 'ok', kind: 'human_gate', prompt: 'approve?' }] });
    await expect(mgr.workflowStart(gate, { parentSession: 'p' })).rejects.toThrow(/human_gate waits for a person/);
    await expect(
      mgr.workflowStart(greedy({ authoredBy: 'agent', secrets: { token: 'x' } }), { parentSession: 'p' }),
    ).rejects.toThrow(/secrets: not allowed/);
    await expect(
      mgr.workflowStart(greedy({ authoredBy: 'agent', cwd: os.tmpdir() }), { parentSession: 'p' }),
    ).rejects.toThrow(/outside the session's directory/);
  });

  it('is refused once the session has spent its cap, and names a session that exists', async () => {
    await startSession({ maxBudgetUsd: 0.25 });
    await mgr.sendMessage('p', 'hello');
    await expect(mgr.workflowStart(greedy({ authoredBy: 'agent' }), { parentSession: 'p' })).rejects.toThrow(/budget/i);
    await expect(mgr.workflowStart(greedy({ authoredBy: 'agent' }), { parentSession: 'nobody' })).rejects.toThrow(
      /Session 'nobody' not found/,
    );
  });

  it('with no session named, is held to the directory it runs in', async () => {
    const gate = greedy({ authoredBy: 'agent', nodes: [{ id: 'ok', kind: 'human_gate', prompt: 'approve?' }] });
    await expect(mgr.workflowStart(gate, { cwd: tmp })).rejects.toThrow(/human_gate waits for a person/);
    const record = await mgr.workflowStart(greedy({ authoredBy: 'agent' }), { cwd: tmp });
    expect(record.spec.authoredBy).toBe('agent');
    expect(record.spec.cwd).toBe(tmp);
    expect(record.parentSession).toBeUndefined();
    await kernel().wait(record.runId);
  });
});

describe("a caller's own workflow", () => {
  it('starts as given: nothing clamped, nothing marked', async () => {
    await startSession();
    const record = await mgr.workflowStart(greedy({ cwd: tmp }));
    expect(record.spec.authoredBy).toBeUndefined();
    expect(record.spec.maxBudgetUsd).toBe(100);
    expect(agentNode(record)).toMatchObject({
      sandboxMode: 'danger-full-access',
      permissionMode: 'bypassPermissions',
    });
    // A human gate is a caller's to place.
    const gated = await mgr.workflowStart(
      greedy({ cwd: tmp, nodes: [{ id: 'ok', kind: 'human_gate', prompt: 'approve?' }] }),
    );
    expect(gated.spec.nodes[0].kind).toBe('human_gate');
    mgr.workflowCancel(gated.runId);
    await kernel().wait(record.runId);
  });
});

describe("a workflow sent with a session's token (workflow/start)", () => {
  it("is the agent's whatever it says of itself, held to the session, and its contract is self-assessed", async () => {
    await startSession({ delegation: true });
    const r = await viaToken('p', 'workflow/start', {
      spec: greedy(),
      contract: { checks: [{ type: 'file', path: 'done.txt' }] },
    });
    expect(r).toMatchObject({ ok: true, workflow: 'agents-own' });
    const record = mgr.workflowStatus(String(r.runId));
    expect(record.spec.authoredBy).toBe('agent');
    expect(record.parentSession).toBe('p');
    expect(record.spec.maxBudgetUsd).toBe(3);
    expect(agentNode(record)).toMatchObject({ sandboxMode: 'workspace-write', permissionMode: 'acceptEdits' });
    expect(record.selfAssessed?.run).toBe(true);
    await kernel().wait(record.runId);
  });

  it('refuses a human gate, secrets, a host check the session could not run, and a session that does not delegate', async () => {
    await startSession({ delegation: true });
    expect(
      await viaToken('p', 'workflow/start', {
        spec: greedy({ nodes: [{ id: 'ok', kind: 'human_gate', prompt: 'approve?' }] }),
      }),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/human_gate waits for a person/) });
    expect(await viaToken('p', 'workflow/start', { spec: greedy({ secrets: { token: 'x' } }) })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/secrets: not allowed/),
    });
    expect(
      await viaToken('p', 'workflow/start', {
        spec: greedy(),
        contract: { checks: [{ type: 'command', cmd: 'true' }] },
      }),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/command check, which runs on the host/) });
    expect(await viaToken('p', 'workflow/start', { spec: 'nope' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/spec must be a workflow spec/),
    });

    // A session that may not start agents gets no workflow through its token either.
    await mgr.startSession({ name: 'q', cwd: tmp, engine: 'claude', noSessionPersistence: true });
    const endpoint = (
      mgr as unknown as { _endpoint(): { url(): Promise<string>; token(s: string): string } }
    )._endpoint();
    const resp = await fetch(`${await endpoint.url()}/workflow/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${endpoint.token('q')}` },
      body: JSON.stringify({ spec: greedy() }),
    });
    expect(await resp.json()).toMatchObject({ ok: false, error: expect.stringMatching(/does not delegate/) });
    // Nothing started in this session's directory (the run store is shared by the file's tests).
    expect(mgr.workflowList({ limit: 1000 }).filter((run) => run.cwd === tmp)).toEqual([]);
  });
});
