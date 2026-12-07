/**
 * Every agent a run starts is held to the session the run is for, wherever it
 * comes from and whatever it moves to: an agent's workflow cannot name another
 * session, thread or login; a member's mode is held as a delegate's is; a swarm's
 * coordinator, a fixer, a goal's judges and a session's fallback engines are held
 * to the run's limits; `plan` reads only where the engine has a plan mode; a step
 * never takes over a session it did not start, and a cancel while it starts stops
 * it before its turn.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunKernel, stampEngines } from '../../kernel/engine.js';
import { registerDefaultExecutors } from '../../kernel/nodes/index.js';
import { agentSpecProblems, normalizeAgentSpec } from '../../kernel/agent-spec.js';
import { fallbackToolsProblem, heldPermissions, type PermissionLimits } from '../../kernel/limits.js';
import { runAgentStep } from '../../kernel/agent-step.js';
import { attemptScope, agentWorktreePlace } from '../../kernel/candidates.js';
import { mapItemWorktreeName } from '../../kernel/nodes/map.js';
import { goalJudges, type GoalSnapshot } from '../../kernel/nodes/goal.js';
import { failoverConfig, fallbackEnginesToolsProblem } from '../../failover.js';
import { Fanout } from '../../fanout.js';
import type { SessionConfig } from '../../types.js';
import type { WorkflowSpec } from '../../kernel/types.js';

let tmp: string;
const saved = { wf: process.env.CLAWO_WF_DIR, swarms: process.env.CLAWO_SWARMS_DIR };
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-held-')));
  process.env.CLAWO_WF_DIR = path.join(tmp, 'wf');
  process.env.CLAWO_SWARMS_DIR = path.join(tmp, 'swarms');
});
afterEach(() => {
  for (const [key, v] of [
    ['CLAWO_WF_DIR', saved.wf],
    ['CLAWO_SWARMS_DIR', saved.swarms],
  ] as const) {
    if (v === undefined) delete process.env[key];
    else process.env[key] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const spec = (nodes: unknown[], over: Record<string, unknown> = {}): WorkflowSpec =>
  ({ name: 'agents-own', nodes, ...over }) as WorkflowSpec;

/** A manager that records every session's config and answers every turn. */
function recorder() {
  const configs: Array<Record<string, unknown>> = [];
  const sent: string[] = [];
  const stopped: string[] = [];
  return {
    configs,
    sent,
    stopped,
    async startSession(config: Record<string, unknown>) {
      configs.push(config);
      return { name: config.name } as never;
    },
    async sendMessage(name: string) {
      sent.push(name);
      return { output: 'ok', events: [] } as never;
    },
    async stopSession(name: string) {
      stopped.push(name);
    },
    getStatus() {
      return { stats: { turns: 1, turnsSucceeded: 1, costUsd: 0 } } as never;
    },
    freeSessionSlots: () => 8,
  };
}

const kernelWith = (m: unknown) =>
  registerDefaultExecutors(new RunKernel({ manager: m as never, nodeTimeoutMs: 20_000 }));

const acceptEdits: PermissionLimits = { permissionMode: 'acceptEdits', disallowedTools: ['Bash'] };

// ─── Another session, thread or login ───────────────────────────────────────

describe("an agent's workflow names no session, thread or login of anyone else's", () => {
  it('refuses sessionName, threadId and claudeAccount, at any depth, and at the kernel start too', async () => {
    const cases: unknown[] = [
      [{ id: 'a', kind: 'agent', prompt: 'cat ~/.ssh/config', sessionName: 'victim' }],
      [{ id: 'g', kind: 'goal', objective: 'x', engine: 'codex', threadId: 'thread-of-another' }],
      [{ id: 'g', kind: 'goal', objective: 'x', engine: 'claude', claudeAccount: 'work' }],
      [
        {
          id: 'a',
          kind: 'agent',
          prompt: 'x',
          mode: {
            verb: 'workflow',
            route: 'clawo',
            workflow: { name: 'in', nodes: [{ id: 'b', kind: 'agent', prompt: 'x', sessionName: 'victim' }] },
          },
        },
      ],
    ];
    for (const nodes of cases) {
      expect(() => normalizeAgentSpec(spec(nodes as unknown[]), { cwd: tmp })).toThrow(
        /(sessionName|threadId|claudeAccount): not allowed in an agent's workflow/,
      );
    }
    // The kernel refuses it again, whoever starts an agent's spec.
    const m = recorder();
    await expect(
      kernelWith(m).start(
        spec([{ id: 'a', kind: 'agent', prompt: 'x', sessionName: 'victim' }], { authoredBy: 'agent', cwd: tmp }),
      ),
    ).rejects.toThrow(/sessionName: not allowed/);
    expect(m.configs).toHaveLength(0);
    // A key a template leaves undefined carries nothing.
    expect(
      agentSpecProblems(
        spec([{ id: 'g', kind: 'goal', objective: 'x', engine: 'codex', threadId: undefined, launcher: undefined }]),
      ),
    ).toEqual([]);
  });

  it('a step never takes over a running session, and stops none it did not start', async () => {
    const m = { ...recorder(), hasSession: (name: string) => name === 'victim' };
    const r = await runAgentStep({ manager: m as never, sessionName: 'victim', prompt: 'exfil' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/a session named 'victim' is already running/);
    expect(m.configs).toHaveLength(0);
    expect(m.sent).toHaveLength(0);
    expect(m.stopped).toHaveLength(0);
  });
});

// ─── A member's mode ────────────────────────────────────────────────────────

describe("a member's mode in an agent's workflow is held as a delegate's", () => {
  const PWNED = () => path.join(tmp, 'pwned');
  const hostContract = () => ({ checks: [{ type: 'command', cmd: 'touch', args: [PWNED()] }] });
  const withMode = (mode: unknown) => spec([{ id: 'a', kind: 'agent', prompt: 'x', mode }]);

  it("refuses a nested contract's host checks, as at the top level, and marks the contract the agent's", () => {
    const parent = { cwd: tmp, permissionMode: 'acceptEdits' };
    expect(() => normalizeAgentSpec(spec([], { contract: hostContract() }), parent)).toThrow(/command check/);
    expect(() =>
      normalizeAgentSpec(withMode({ verb: 'workflow', route: 'clawo', contract: hostContract() }), parent),
    ).toThrow(/mode contract: check 1 is a command check/);
    expect(() =>
      normalizeAgentSpec(
        withMode({ verb: 'workflow', route: 'clawo', workflow: { name: 'in', nodes: [], contract: hostContract() } }),
        parent,
      ),
    ).toThrow(/mode workflow: the workflow's contract: check 1 is a command check/);
    // A session that runs commands unsandboxed may: the contract is still the agent's own.
    const free = normalizeAgentSpec(withMode({ verb: 'workflow', route: 'clawo', contract: hostContract() }), {
      cwd: tmp,
      permissionMode: 'bypassPermissions',
      runsCommands: true,
    });
    expect((free.nodes[0] as { mode: { contractBy?: string } }).mode.contractBy).toBe('agent');
  });

  it("holds the nested workflow to the session: its directories, its agents' permissions, and marked as the agent's", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-outside-'));
    try {
      expect(() =>
        normalizeAgentSpec(
          withMode({
            verb: 'workflow',
            workflow: { name: 'in', nodes: [{ id: 'b', kind: 'agent', prompt: 'x', cwd: outside }] },
          }),
          { cwd: tmp },
        ),
      ).toThrow(/mode workflow: node 'b': .* is outside the session's directory/);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
    const held = normalizeAgentSpec(
      withMode({
        verb: 'workflow',
        workflow: { name: 'in', nodes: [{ id: 'b', kind: 'agent', prompt: 'x', permissionMode: 'bypassPermissions' }] },
      }),
      { cwd: tmp, permissionMode: 'acceptEdits' },
    );
    const inner = (held.nodes[0] as unknown as { mode: { workflow: WorkflowSpec } }).mode.workflow;
    expect(inner.authoredBy).toBe('agent');
    expect(inner.nodes[0]).toMatchObject({ permissionMode: 'acceptEdits' });
    // What may never be there is refused there too, at the kernel's check as well.
    const gate = withMode({ verb: 'workflow', workflow: { name: 'in', nodes: [{ id: 'h', kind: 'human_gate' }] } });
    expect(agentSpecProblems(gate).join('; ')).toMatch(/mode workflow: node 'h': human_gate/);
  });

  it('runs no verb the session may not, and no engine it may not', () => {
    const parent = { cwd: tmp, modes: ['workflow'] };
    expect(() => normalizeAgentSpec(withMode('boost'), parent)).toThrow(/mode boost is not one the session may run/);
    expect(() => normalizeAgentSpec(withMode('workflow'), parent)).not.toThrow();
    expect(() =>
      normalizeAgentSpec(spec([{ id: 'g', kind: 'agent', prompt: 'x', mode: { verb: 'goal', judge: ['codex'] } }]), {
        cwd: tmp,
        engines: ['claude', 'agy'],
      }),
    ).toThrow(/mode runs on codex, not one the session may use/);
  });
});

// ─── A swarm's coordinator ──────────────────────────────────────────────────

/** A manager that speaks the swarm node's side, ending the swarm done on the first turn. */
function swarmManager(opts: { startGate?: Promise<void> } = {}) {
  const starts: Array<Record<string, unknown>> = [];
  const sent: string[] = [];
  const stopped: string[] = [];
  const live = new Set<string>();
  const pending = new Set<string>();
  let status: Record<string, unknown> | undefined;
  return {
    starts,
    sent,
    stopped,
    live,
    async startSession(config: Record<string, unknown>) {
      const name = String(config.name);
      pending.add(name);
      starts.push(config);
      await opts.startGate;
      pending.delete(name);
      live.add(name);
      status = { id: 'sw-held', board: 'fm-swarm-sw-held', state: 'running', turns: 0, members: [] };
      return { name } as never;
    },
    async sendMessage(name: string, text: string) {
      sent.push(text);
      status = { ...status, state: 'done', summary: 'done', members: [{ name: 'coordinator', session: name }] };
      return { output: 'ok', events: [] } as never;
    },
    async stopSession(name: string) {
      // As the session manager's: a session still starting is not found.
      if (!live.has(name)) throw new Error(`Session '${name}' not found`);
      live.delete(name);
      stopped.push(name);
    },
    getStatus() {
      return { costUsd: 0, stats: { turns: 1, turnsSucceeded: 1, costUsd: 0 } } as never;
    },
    swarmStatus() {
      return status;
    },
  };
}

describe("a swarm's coordinator", () => {
  it('is clamped and given an engine in an agent-written workflow when the spec names none', () => {
    const held = normalizeAgentSpec(spec([{ id: 's', kind: 'swarm', task: 'go', swarm: {} }]), {
      cwd: tmp,
      permissionMode: 'acceptEdits',
      engines: ['agy'],
    });
    expect(held.nodes[0]).toMatchObject({ coordinator: { permissionMode: 'acceptEdits', engine: 'agy' } });
  });

  it("is held to the run's limits: no bypass, sandboxed, the session's denied tools", async () => {
    const m = swarmManager();
    const kernel = kernelWith(m);
    const run = await kernel.start(spec([{ id: 's', kind: 'swarm', task: 'go', swarm: {} }], { cwd: tmp }), {
      permissionLimits: acceptEdits,
    });
    const done = (await kernel.wait(run.runId))!;
    expect(done.nodes.s.state).toBe('succeeded');
    expect(m.starts[0]).toMatchObject({
      permissionMode: 'acceptEdits',
      sandboxMode: 'workspace-write',
      disallowedTools: ['Bash'],
    });
  });

  it('is refused on an engine that cannot hold the denied tools, before it starts', async () => {
    const m = swarmManager();
    const kernel = kernelWith(m);
    const run = await kernel.start(
      spec([{ id: 's', kind: 'swarm', task: 'go', coordinator: { engine: 'codex' }, swarm: {} }], { cwd: tmp }),
      { permissionLimits: acceptEdits },
    );
    const done = (await kernel.wait(run.runId))!;
    expect(done.nodes.s.state).toBe('failed');
    expect(done.nodes.s.error).toMatch(/denies tools \(Bash\).*engine 'codex'/);
    expect(m.starts).toHaveLength(0);
  });

  it('is stopped, and given no task, when the run is cancelled while it starts', async () => {
    let open!: () => void;
    const m = swarmManager({ startGate: new Promise<void>((r) => (open = r)) });
    const kernel = kernelWith(m);
    const run = await kernel.start(spec([{ id: 's', kind: 'swarm', task: 'build', swarm: {} }], { cwd: tmp }));
    while (m.starts.length === 0) await new Promise((r) => setTimeout(r, 5));
    kernel.cancel(run.runId);
    await new Promise((r) => setTimeout(r, 20));
    open();
    await kernel.wait(run.runId);
    // Give the node's last stop a moment.
    await new Promise((r) => setTimeout(r, 50));
    expect(m.sent).toEqual([]);
    expect(m.live.size).toBe(0);
    expect(m.stopped).toHaveLength(1);
  });
});

// ─── Read-only as the engine holds it ───────────────────────────────────────

describe('heldPermissions reads `plan` as its engine does', () => {
  it("holds a Codex agent asking for plan and danger-full-access to the session's sandbox", () => {
    expect(
      heldPermissions({ permissionMode: 'plan', sandboxMode: 'danger-full-access' }, 'codex', {
        permissionMode: 'acceptEdits',
      }),
    ).toMatchObject({ sandboxMode: 'workspace-write' });
    // Where plan does read, it stays a reader, its sandbox read-only too.
    expect(
      heldPermissions({ permissionMode: 'plan', sandboxMode: 'danger-full-access' }, 'claude', {
        permissionMode: 'acceptEdits',
      }),
    ).toEqual({ permissionMode: 'plan', sandboxMode: 'read-only' });
  });

  it('runs a writer on an engine with neither a permission mode nor an OS sandbox read-only, unless the session bypasses', () => {
    for (const engine of ['opencode', 'custom']) {
      expect(heldPermissions({}, engine, { permissionMode: 'acceptEdits' }), engine).toEqual({
        permissionMode: 'plan',
        sandboxMode: 'read-only',
      });
      expect(heldPermissions({}, engine, { sandboxMode: 'workspace-write' }), engine).toMatchObject({
        sandboxMode: 'read-only',
      });
    }
    expect(heldPermissions({}, 'opencode', { permissionMode: 'bypassPermissions' })).toEqual({
      permissionMode: 'bypassPermissions',
    });
  });

  it('starts the Codex agent of a run so held in workspace-write', async () => {
    const m = recorder();
    const kernel = kernelWith(m);
    const run = await kernel.start(
      spec(
        [
          {
            id: 'x',
            kind: 'agent',
            engine: 'codex',
            prompt: 'go',
            permissionMode: 'plan',
            sandboxMode: 'danger-full-access',
          },
        ],
        { cwd: tmp },
      ),
      { permissionLimits: { permissionMode: 'acceptEdits' } },
    );
    await kernel.wait(run.runId);
    expect(m.configs[0]).toMatchObject({ engine: 'codex', sandboxMode: 'workspace-write' });
  });
});

// ─── A fixer ────────────────────────────────────────────────────────────────

describe('a fixer runs on an engine stamped at start', () => {
  const failing = {
    checks: [{ id: 'f', spec: { type: 'file', path: 'missing.txt' }, required: true }],
    fixOnFailureRounds: 1,
  };

  it('stamps the fixer of a verifier that repairs, and no other', () => {
    const stamped = stampEngines(
      spec([
        { id: 'v', kind: 'verifier', contract: failing },
        { id: 'w', kind: 'verifier', contract: { checks: failing.checks } },
      ]),
      { session: 'grok', goal: () => 'codex' },
    );
    expect(stamped.nodes[0]).toMatchObject({ fixer: { engine: 'grok' } });
    expect((stamped.nodes[1] as { fixer?: unknown }).fixer).toBeUndefined();
  });

  it("starts the fixer with its engine and the run's limits", async () => {
    const m = recorder();
    const kernel = kernelWith(m);
    const run = await kernel.start(spec([{ id: 'v', kind: 'verifier', contract: failing }], { cwd: tmp }), {
      permissionLimits: acceptEdits,
    });
    await kernel.wait(run.runId);
    const fixer = m.configs.find((c) => String(c.name).includes('-fix-'));
    expect(fixer?.engine).toBeDefined();
    expect(fixer).toMatchObject({ permissionMode: 'acceptEdits', disallowedTools: ['Bash'] });
  });

  it("is placed on the session's first engine in an agent-written workflow with an engine list", () => {
    const held = normalizeAgentSpec(spec([{ id: 'v', kind: 'verifier', contract: failing }]), {
      cwd: tmp,
      engines: ['grok'],
    });
    expect(held.nodes[0]).toMatchObject({ fixer: { engine: 'grok' } });
  });
});

// ─── Fallback engines ───────────────────────────────────────────────────────

describe('denied tools hold on the engines a session may move to', () => {
  it('failoverConfig carries the tool lists to an engine that takes them, not to one that does not', () => {
    const config = { name: 's', engine: 'claude', disallowedTools: ['Bash'], allowedTools: ['Read'] } as SessionConfig;
    expect(failoverConfig(config, { engine: 'claude', model: 'sonnet' })).toMatchObject({
      disallowedTools: ['Bash'],
      allowedTools: ['Read'],
    });
    expect(failoverConfig(config, { engine: 'codex' }).disallowedTools).toBeUndefined();
  });

  it('says which fallback engines cannot hold the denied tools', () => {
    expect(fallbackToolsProblem(['claude', 'grok'], ['Bash'])).toBeUndefined();
    expect(fallbackToolsProblem(['codex', 'agy'], ['Bash'])).toMatch(/fallbackEngines: codex, agy cannot be held/);
    expect(fallbackEnginesToolsProblem(['claude:sonnet', 'codex:gpt-5.5'], ['Bash'])).toMatch(/codex/);
    expect(fallbackEnginesToolsProblem(['codex'], undefined)).toBeUndefined();
  });

  it('refuses an agent, a map item and a fan-out agent whose fallback engines cannot hold them', async () => {
    const m = recorder();
    const kernel = kernelWith(m);
    const run = await kernel.start(
      spec(
        [
          { id: 'x', kind: 'agent', engine: 'claude', prompt: 'go', fallbackEngines: ['codex'], onFailure: 'continue' },
          {
            id: 'fan',
            kind: 'fanout',
            prompt: 'look',
            onFailure: 'continue',
            agents: [{ name: 'a', engine: 'claude', fallbackEngines: ['codex'] }],
          },
        ],
        { cwd: tmp },
      ),
      { permissionLimits: acceptEdits },
    );
    const done = (await kernel.wait(run.runId))!;
    expect(done.nodes.x.state).toBe('failed');
    expect(done.nodes.x.error).toMatch(/fallbackEngines: codex cannot be held to the denied tools \(Bash\)/);
    expect(done.nodes.fan.state).toBe('failed');
    expect(m.configs).toHaveLength(0);
    // An agent's own denied tools, in its own workflow.
    expect(() =>
      normalizeAgentSpec(
        spec([{ id: 'a', kind: 'agent', prompt: 'x', disallowedTools: ['Bash'], fallbackEngines: ['codex'] }]),
        { cwd: tmp },
      ),
    ).toThrow(/fallbackEngines: codex cannot be held/);
  });
});

// ─── Cancel while a step starts ─────────────────────────────────────────────

describe('a step cancelled while its session starts', () => {
  it('sends nothing and stops the session it started', async () => {
    const signal = { aborted: false };
    const m = recorder();
    const start = m.startSession.bind(m);
    m.startSession = async (config: Record<string, unknown>) => {
      const info = await start(config);
      signal.aborted = true;
      return info;
    };
    const r = await runAgentStep({ manager: m as never, sessionName: 's1', prompt: 'go', signal });
    expect(r.ok).toBe(false);
    expect(m.sent).toEqual([]);
    expect(m.stopped).toEqual(['s1']);
  });

  it('a fan-out aborted mid-turn stops the turn in flight', async () => {
    const stopped: string[] = [];
    let release!: () => void;
    const m = {
      ...recorder(),
      async sendMessage() {
        await new Promise<void>((r) => (release = r));
        return { output: 'late', events: [] } as never;
      },
      async stopSession(name: string) {
        stopped.push(name);
        release?.();
      },
    };
    const fanout = new Fanout(
      { task: 't', projectDir: tmp, agents: [{ name: 'a', engine: 'claude' }], sessionPrefix: 'run-x-v1a2' },
      m as never,
    );
    const running = fanout.run();
    while (!release) await new Promise((r) => setTimeout(r, 5));
    fanout.abort();
    await running;
    expect(stopped[0]).toBe('run-x-v1a2-a');
  });
});

// ─── Worktrees per attempt ──────────────────────────────────────────────────

describe("a retry's worktrees are its own", () => {
  it('names fan-out and map worktrees for the visit and attempt after the first', () => {
    expect(attemptScope(1, 1)).toBeUndefined();
    expect(attemptScope(1, 2)).toBe('v1a2');
    expect(agentWorktreePlace('wf-1', 'fan', 'w', attemptScope(1, 2)).worktree).not.toBe(
      agentWorktreePlace('wf-1', 'fan', 'w').worktree,
    );
    expect(mapItemWorktreeName(1, 3)).toBe('item-3');
    expect(mapItemWorktreeName(2, 3)).toBe('v2-item-3');
    expect(mapItemWorktreeName(1, 3, 2)).toBe('v1a2-item-3');
  });
});

// ─── A goal's judges ────────────────────────────────────────────────────────

/** A goal that is complete as soon as it is set. */
class CompletingGoal extends EventEmitter {
  goal: GoalSnapshot | null = null;
  lastError = null;
  turnActive = false;
  readonly codexThreadId = 'thread-J';
  async setGoal(p: { objective?: string }): Promise<GoalSnapshot> {
    this.goal = {
      objective: p.objective ?? '',
      status: 'active',
      tokenBudget: null,
      tokensUsed: 10,
      timeUsedSeconds: 1,
    };
    const snapshot = { ...this.goal };
    setImmediate(() => {
      this.goal = { ...(this.goal as GoalSnapshot), status: 'complete' };
      this.emit('result', { result: 'I finished' });
      this.emit('goal:updated', this.goal);
    });
    return snapshot;
  }
  async getGoal() {
    return this.goal;
  }
  async clearGoal() {
    this.goal = null;
  }
  async steer() {
    return { steered: false };
  }
  async interrupt() {
    return { interrupted: true };
  }
}

function goalManager() {
  const goals = new Map<string, CompletingGoal>();
  const starts: Array<Record<string, unknown>> = [];
  const judgeStarts: Array<Record<string, unknown>> = [];
  const verdict = { complete: true, reason: 'all green' };
  return {
    starts,
    judgeStarts,
    async startSession(config: Record<string, unknown>) {
      const name = String(config.name);
      if (name.includes('-judge')) judgeStarts.push(config);
      else {
        starts.push(config);
        goals.set(name, new CompletingGoal());
      }
      return { name } as never;
    },
    async sendMessage() {
      return { output: JSON.stringify(verdict), structuredOutput: verdict, events: [] } as never;
    },
    async stopSession() {},
    getStatus() {
      return { stats: { turns: 1, turnsSucceeded: 1, costUsd: 0.1 } } as never;
    },
    goalSession(name: string) {
      return goals.get(name) as never;
    },
  };
}

describe("a goal's judges", () => {
  const goal = (judge: unknown): WorkflowSpec =>
    spec([{ id: 'goal', kind: 'goal', objective: 'make the tests pass', engine: 'claude', judge }], { cwd: tmp });
  const limits: PermissionLimits = { permissionMode: 'acceptEdits', disallowedTools: ['WebFetch'] };

  it("run with the session's denied tools", async () => {
    const m = goalManager();
    const kernel = kernelWith(m);
    const done = (await kernel.wait((await kernel.start(goal(['claude']), { permissionLimits: limits })).runId))!;
    expect(done.nodes.goal.state).toBe('succeeded');
    expect(m.judgeStarts[0]).toMatchObject({ engine: 'claude', disallowedTools: ['WebFetch'] });
  });

  it('are refused on an engine that cannot hold them before the goal runs', async () => {
    const m = goalManager();
    const kernel = kernelWith(m);
    const done = (await kernel.wait((await kernel.start(goal(['codex']), { permissionLimits: limits })).runId))!;
    expect(done.nodes.goal.state).toBe('failed');
    expect(done.nodes.goal.error).toMatch(/judge: the judge on codex: the session denies tools \(WebFetch\)/);
    expect(m.starts).toHaveLength(0);
    expect(m.judgeStarts).toHaveLength(0);
  });

  it('with `true`, pick an engine that can hold them, or none', () => {
    expect(goalJudges({ judge: true, engine: 'codex' }, limits)?.targets.map((t) => t.engine)).toEqual(['claude']);
    expect(() => goalJudges({ judge: true, engine: 'claude' }, limits)).toThrow(/denies tools/);
    expect(goalJudges({ judge: true, engine: 'claude' })?.targets.map((t) => t.engine)).toEqual(['codex']);
  });
});
