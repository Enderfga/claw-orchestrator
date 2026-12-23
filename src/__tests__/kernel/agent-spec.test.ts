/**
 * A workflow an agent wrote, held to the session it came from, and the run's
 * link to that session.
 *
 * `normalizeAgentSpec` refuses what an agent's workflow may never carry and
 * clamps the rest to the session: permissions, engines, budget, loop bound,
 * node count, directories, and contract checks that would run on the host. A
 * run of such a spec never ends `verified` on its own contract: that pass is
 * self-assessed. `parentSession` is recorded on the run and on the runs it
 * starts, and every node sees it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunKernel } from '../../kernel/engine.js';
import type { NodeContext, NodeResult } from '../../kernel/engine.js';
import { makeSubflowExecutor, registerDefaultExecutors } from '../../kernel/nodes/index.js';
import { AGENT_SPEC_MAX_VISITS, agentSpecProblems, normalizeAgentSpec } from '../../kernel/agent-spec.js';
import { runReport } from '../../kernel/projections.js';
import { loadRun } from '../../kernel/store.js';
import type { FanoutNode, GoalNode, MapNode, SwarmNode, WorkflowSpec } from '../../kernel/types.js';

let tmp: string;
const saved = process.env.CLAWO_WF_DIR;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-agent-spec-')));
  process.env.CLAWO_WF_DIR = path.join(tmp, 'wf');
});
afterEach(() => {
  if (saved === undefined) delete process.env.CLAWO_WF_DIR;
  else process.env.CLAWO_WF_DIR = saved;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const spec = (nodes: unknown[], over: Record<string, unknown> = {}): WorkflowSpec =>
  ({ name: 'agents-own', nodes, ...over }) as WorkflowSpec;

describe('normalizeAgentSpec: refusals', () => {
  it('refuses a human gate, a launcher, credentials, a custom engine, and kinds the server injects', () => {
    const refusals: Array<[unknown[], RegExp]> = [
      [[{ id: 'ok', kind: 'human_gate', prompt: 'approve?' }], /human_gate waits for a person/],
      [[{ id: 'g', kind: 'goal', objective: 'x', engine: 'codex', launcher: ['/bin/sh'] }], /launcher: not allowed/],
      [
        [{ id: 'f', kind: 'fanout', prompt: 'x', agents: [{ name: 'a', customEngine: { cmd: 'x' } }] }],
        /customEngine: not allowed/,
      ],
      [[{ id: 'a', kind: 'agent', prompt: 'x', engine: 'custom' }], /a custom engine is not allowed/],
      [[{ id: 'a', kind: 'agent', prompt: 'x', fallbackEngines: ['custom:mine'] }], /a custom engine is not allowed/],
      [[{ id: 'l', kind: 'autoloop', workspace: '/x', config: {} }], /autoloop nodes are not available/],
      [[{ id: 's', kind: 'subflow', workflow: 'solve' }], /a saved one is the caller's/],
      [
        [{ id: 's', kind: 'subflow', workflow: { name: 'in', nodes: [{ id: 'h', kind: 'human_gate', prompt: '?' }] } }],
        /node 's\/h': human_gate/,
      ],
      // An agent named inline carries a command to run, or a server variable to send as its token.
      [
        [{ id: 'a', kind: 'agent', prompt: 'x', engine: 'acp', acpAgent: { name: 'x', command: '/bin/sh' } }],
        /nodes\[0\]\.acpAgent as an inline config: not allowed/,
      ],
      [
        [
          {
            id: 'f',
            kind: 'fanout',
            prompt: 'x',
            synthesize: true,
            synthesisEngine: 'a2a',
            synthesisA2aAgent: { url: 'https://x.example', tokenEnv: 'CLAWO_TOKEN' },
            agents: [{ name: 'a' }],
          },
        ],
        /synthesisA2aAgent as an inline config: not allowed/,
      ],
    ];
    for (const [nodes, why] of refusals) {
      expect(() => normalizeAgentSpec(spec(nodes), { cwd: tmp }), String(why)).toThrow(why);
    }
    expect(agentSpecProblems({ name: 'x', secrets: { a: 1 }, nodes: [] })).toEqual([
      "secrets: not allowed in an agent's workflow",
    ]);
    expect(agentSpecProblems('nope')).toEqual(['it is not a workflow spec (a name and nodes)']);
  });

  it('refuses contract checks that run on the host unless the session runs commands unsandboxed', () => {
    const withChecks = () =>
      spec([{ id: 'a', kind: 'agent', prompt: 'x' }], {
        contract: {
          checks: [
            { spec: { type: 'command', cmd: 'npm', args: ['test'] } },
            { type: 'file', path: 'a.txt' },
            { spec: { type: 'metric', cmd: 'bench' } },
          ],
        },
      });
    expect(() => normalizeAgentSpec(withChecks(), { cwd: tmp })).toThrow(
      /check 1 is a command check, which runs on the host.*check 3 is a metric check/,
    );
    expect(() => normalizeAgentSpec(withChecks(), { cwd: tmp, runsCommands: true })).not.toThrow();
    // A session that reads only never runs them, whatever it says.
    expect(() => normalizeAgentSpec(withChecks(), { cwd: tmp, readOnly: true, runsCommands: true })).toThrow(
      /command check/,
    );
  });

  it('refuses more nodes than it may have, too many agents, and directories outside the session’s', () => {
    const many = Array.from({ length: 13 }, (_, i) => ({ id: `n${i}`, kind: 'agent', prompt: 'x' }));
    expect(() => normalizeAgentSpec(spec(many), { cwd: tmp })).toThrow(/13 nodes, more than the 12/);
    expect(() => normalizeAgentSpec(spec(many.slice(0, 3)), { cwd: tmp, maxNodes: 2 })).toThrow(/3 nodes/);
    const agents = Array.from({ length: 9 }, (_, i) => ({ name: `a${i}` }));
    expect(() => normalizeAgentSpec(spec([{ id: 'f', kind: 'fanout', prompt: 'x', agents }]), { cwd: tmp })).toThrow(
      /9 agents, more than 8/,
    );
    expect(() =>
      normalizeAgentSpec(spec([{ id: 'a', kind: 'agent', prompt: 'x', cwd: '/etc' }]), { cwd: tmp }),
    ).toThrow(/outside the session's directory/);
    expect(() =>
      normalizeAgentSpec(spec([{ id: 'a', kind: 'agent', prompt: 'x', cwd: '../..' }]), { cwd: tmp }),
    ).toThrow(/outside the session's directory/);
  });
});

describe('normalizeAgentSpec: clamps', () => {
  const nodes = () => [
    { id: 'a', kind: 'agent', prompt: 'x', engine: 'claude' },
    {
      id: 'f',
      kind: 'fanout',
      prompt: 'x',
      agents: [{ name: 'r', engine: 'codex', sandboxMode: 'danger-full-access' }],
    },
    { id: 'g', kind: 'goal', objective: 'x', engine: 'codex' },
    { id: 'm', kind: 'map', over: { node: 'a' }, agent: { prompt: '{{item}}', permissionMode: 'bypassPermissions' } },
    { id: 'v', kind: 'verifier', contract: { checks: [{ type: 'file', path: 'x' }], fixOnFailureRounds: 2 } },
  ];

  it('holds every agent of a read-only session to read-only, and drops repair rounds', () => {
    const out = normalizeAgentSpec(spec(nodes()), { cwd: tmp, readOnly: true });
    const [a, f, g, m, v] = out.nodes as unknown as [
      Record<string, unknown>,
      FanoutNode,
      GoalNode,
      MapNode,
      Record<string, unknown>,
    ];
    expect([a.sandboxMode, a.permissionMode]).toEqual(['read-only', 'plan']);
    expect([f.agents[0].sandboxMode, f.agents[0].permissionMode]).toEqual(['read-only', 'plan']);
    expect(g.sandboxMode).toBe('read-only');
    expect([m.agent.sandboxMode, m.agent.permissionMode]).toEqual(['read-only', 'plan']);
    expect(v.fixer).toEqual({ sandboxMode: 'read-only', permissionMode: 'plan' });
    expect((v.contract as { fixOnFailureRounds: number }).fixOnFailureRounds).toBe(0);
    expect(out.authoredBy).toBe('agent');
    expect(() =>
      normalizeAgentSpec(spec([{ id: 's', kind: 'swarm', task: 't', coordinator: {}, swarm: {} }]), {
        cwd: tmp,
        readOnly: true,
      }),
    ).toThrow(/a swarm's workers write, and the session only reads/);
  });

  it('holds sandboxes and permission modes to the session’s, never loosening one', () => {
    const out = normalizeAgentSpec(
      spec([
        ...nodes(),
        { id: 'c', kind: 'council', task: 't', agents: [{ name: 'x' }], defaultPermissionMode: 'bypassPermissions' },
        { id: 'p', kind: 'agent', prompt: 'x', permissionMode: 'plan', sandboxMode: 'read-only' },
      ]),
      { cwd: tmp, sandboxMode: 'workspace-write', permissionMode: 'acceptEdits' },
    );
    const byId = Object.fromEntries(out.nodes.map((n) => [n.id, n as unknown as Record<string, unknown>]));
    expect([byId.a.sandboxMode, byId.a.permissionMode]).toEqual(['workspace-write', 'acceptEdits']);
    expect((byId.f as unknown as FanoutNode).agents[0].sandboxMode).toBe('workspace-write');
    expect(byId.g.sandboxMode).toBe('workspace-write');
    expect(byId.c.defaultPermissionMode).toBe('acceptEdits');
    // Stricter than the session stays as it is.
    expect([byId.p.sandboxMode, byId.p.permissionMode]).toEqual(['read-only', 'plan']);
    expect(byId.v.fixer).toEqual({ sandboxMode: 'workspace-write', permissionMode: 'acceptEdits' });
  });

  it('holds engines to the session’s list: fills the unnamed, pins a model, refuses the rest', () => {
    const engines = ['codex', 'claude:opus'];
    const out = normalizeAgentSpec(
      spec([
        { id: 'a', kind: 'agent', prompt: 'x' },
        { id: 'b', kind: 'agent', prompt: 'x', engine: 'claude' },
        { id: 'g', kind: 'goal', objective: 'x', engine: 'codex', judge: true },
        { id: 's', kind: 'swarm', task: 't', coordinator: {}, swarm: { maxWorkers: 16 } },
      ]),
      { cwd: tmp, engines },
    );
    const [a, b, g, s] = out.nodes as unknown as [
      Record<string, unknown>,
      Record<string, unknown>,
      GoalNode,
      SwarmNode,
    ];
    expect(a.engine).toBe('codex');
    expect([b.engine, b.model]).toEqual(['claude', 'opus']);
    // A judge of another engine than the goal's, among those allowed.
    expect(g.judge).toEqual(['claude:opus']);
    expect(s.coordinator.engine).toBe('codex');
    expect(s.swarm).toEqual({ maxWorkers: 8, engines });

    expect(() =>
      normalizeAgentSpec(spec([{ id: 'a', kind: 'agent', prompt: 'x', engine: 'grok' }]), { cwd: tmp, engines }),
    ).toThrow(/engine grok is not one the session may use \(codex, claude:opus\)/);
    expect(() =>
      normalizeAgentSpec(
        spec([{ id: 'm', kind: 'map', over: { node: 'm' }, agent: { prompt: 'x' }, engines: ['agy'] }]),
        {
          cwd: tmp,
          engines,
        },
      ),
    ).toThrow(/engines: agy is not one the session may use/);
  });

  it('holds the budget, the loop bound and the directory to the session’s', () => {
    const out = normalizeAgentSpec(
      spec([{ id: 'a', kind: 'agent', prompt: 'x' }], { maxBudgetUsd: 50, maxNodeVisits: 500 }),
      {
        cwd: tmp,
        maxBudgetUsd: 2,
      },
    );
    expect(out.maxBudgetUsd).toBe(2);
    expect(out.maxNodeVisits).toBe(AGENT_SPEC_MAX_VISITS);
    expect(out.cwd).toBe(tmp);
    const unset = normalizeAgentSpec(spec([{ id: 'a', kind: 'agent', prompt: 'x' }]), { cwd: tmp, maxBudgetUsd: 3 });
    expect(unset.maxBudgetUsd).toBe(3);
  });
});

describe('normalizeAgentSpec: every place an agent of the workflow is named', () => {
  // A new object each time: a clone keeps a shared one shared, and one clamp would cover for the other.
  const one = () => ({ checks: [{ type: 'file', path: 'x' }], fixOnFailureRounds: 2 });

  it('refuses an engine the session may not use, and a map agent outside its directory', () => {
    const engines = ['codex', 'claude'];
    const refusals: Array<[Record<string, unknown>, RegExp]> = [
      [
        { id: 'm', kind: 'map', over: { node: 'm' }, agent: { prompt: 'x', engine: 'codex', cwd: '/etc' } },
        /node 'm' agent: \/etc is outside the session's directory/,
      ],
      [
        { id: 'g', kind: 'goal', objective: 'x', engine: 'codex', judge: ['grok'] },
        /node 'g' judge: grok is not one the session may use/,
      ],
      [
        { id: 'g', kind: 'goal', objective: 'x', engine: 'codex', judge: { engines: ['grok'] } },
        /node 'g' judge: grok is not one the session may use/,
      ],
      [
        { id: 's', kind: 'swarm', task: 't', coordinator: { engine: 'codex' }, swarm: { engines: ['grok'] } },
        /node 's' swarm\.engines: grok is not one the session may use/,
      ],
      [
        {
          id: 'f',
          kind: 'fanout',
          prompt: 'x',
          agents: [{ name: 'a', engine: 'codex', fallbackEngines: ['grok'] }],
        },
        /node 'f' agent 'a' fallbackEngines: grok is not one the session may use/,
      ],
      [
        { id: 'c', kind: 'council', task: 't', agents: [{ name: 'a', engine: 'codex', fallbackEngines: ['grok'] }] },
        /node 'c' agent 'a' fallbackEngines: grok is not one the session may use/,
      ],
      [
        {
          id: 'f',
          kind: 'fanout',
          prompt: 'x',
          synthesize: true,
          synthesisEngine: 'grok',
          agents: [{ name: 'a', engine: 'codex' }],
        },
        /node 'f' synthesis: engine grok is not one the session may use/,
      ],
      [
        { id: 'v', kind: 'verifier', contract: one(), fixer: { engine: 'grok' } },
        /node 'v' fixer: engine grok is not one the session may use/,
      ],
    ];
    for (const [node, why] of refusals) {
      expect(() => normalizeAgentSpec(spec([node]), { cwd: tmp, engines }), String(why)).toThrow(why);
    }
  });

  it('holds a named fixer to the permissions of the session', () => {
    const out = normalizeAgentSpec(
      spec([{ id: 'v', kind: 'verifier', contract: one(), fixer: { permissionMode: 'bypassPermissions' } }]),
      { cwd: tmp, sandboxMode: 'workspace-write', permissionMode: 'acceptEdits' },
    );
    expect((out.nodes[0] as { fixer?: unknown }).fixer).toEqual({
      sandboxMode: 'workspace-write',
      permissionMode: 'acceptEdits',
    });
  });

  it('marks and bounds the workflow of a subflow inside a subflow', () => {
    const inner = { name: 'inner', maxNodeVisits: 500, nodes: [{ id: 'a', kind: 'agent', prompt: 'x' }] };
    const middle = { name: 'middle', nodes: [{ id: 's', kind: 'subflow', workflow: inner }] };
    const out = normalizeAgentSpec(spec([{ id: 's', kind: 'subflow', workflow: middle }]), { cwd: tmp });
    const mid = (out.nodes[0] as unknown as { workflow: WorkflowSpec }).workflow;
    const deep = (mid.nodes[0] as unknown as { workflow: WorkflowSpec }).workflow;
    for (const wf of [mid, deep]) {
      expect(wf).toMatchObject({ authoredBy: 'agent', maxNodeVisits: AGENT_SPEC_MAX_VISITS });
    }
  });

  it('drops the repair rounds of every contract of a read-only session', () => {
    const out = normalizeAgentSpec(
      spec([{ id: 'a', kind: 'agent', prompt: 'x', mode: { verb: 'goal', contract: one() } }], { contract: one() }),
      { cwd: tmp, readOnly: true },
    );
    expect(out.contract).toMatchObject({ fixOnFailureRounds: 0 });
    expect((out.nodes[0] as { mode?: unknown }).mode).toMatchObject({
      contract: { fixOnFailureRounds: 0 },
      contractBy: 'agent',
    });
  });
});

describe('a run of an agent-written spec', () => {
  /** A kernel whose agents do nothing and whose verifiers pass. */
  function passingKernel(seen: NodeContext[] = []) {
    const kernel = new RunKernel({ nodeTimeoutMs: 5000 });
    kernel.setExecutor('agent', async (_node, ctx) => {
      seen.push(ctx);
      return { ok: true, output: 'done' };
    });
    kernel.setExecutor(
      'verifier',
      async (node): Promise<NodeResult> => ({
        ok: true,
        passed: true,
        evidenceId: `${node.id}-e1`,
      }),
    );
    return kernel;
  }

  it('ends unverified on a pass of its own contract, and says it was self-assessed', async () => {
    const kernel = passingKernel();
    const agentSpec = normalizeAgentSpec(
      spec([{ id: 'a', kind: 'agent', prompt: 'x' }], { contract: { checks: [{ type: 'file', path: 'x' }] } }),
      { cwd: tmp },
    );
    const done = (await kernel.wait((await kernel.start(agentSpec)).runId))!;
    expect(done.state).toBe('completed');
    expect(done.outcome).toBe('unverified');
    expect(done.outcomeReason).toMatch(/^self-assessed: evidence __verify-e1 passed/);
    expect(done.selfAssessed).toEqual({ run: true, passed: true });
    expect(runReport(done).verification.selfAssessed).toBe(true);
  });

  it('ends verified on a contract the caller supplied', async () => {
    const kernel = passingKernel();
    const agentSpec = normalizeAgentSpec(spec([{ id: 'a', kind: 'agent', prompt: 'x' }]), { cwd: tmp });
    const done = (await kernel.wait(
      (await kernel.start(agentSpec, { contract: { checks: [{ type: 'file', path: 'x' }] } })).runId,
    ))!;
    expect(done.outcome).toBe('verified');
    expect(done.selfAssessed).toBeUndefined();
  });

  it('is refused at start when it carries what it may not, or is given secrets', async () => {
    const kernel = passingKernel();
    await expect(
      kernel.start(spec([{ id: 'h', kind: 'human_gate', prompt: '?' }], { authoredBy: 'agent' })),
    ).rejects.toThrow(/An agent-written workflow was refused: node 'h': human_gate/);
    const agentSpec = normalizeAgentSpec(spec([{ id: 'a', kind: 'agent', prompt: 'x' }]), { cwd: tmp });
    await expect(kernel.start(agentSpec, { secrets: { agentCustomEngines: { a: {} } } })).rejects.toThrow(
      /it runs with no secrets/,
    );
    await expect(
      kernel.start(spec([{ id: 'a', kind: 'agent', prompt: 'x' }], { authoredBy: 'robot' })),
    ).rejects.toThrow(/authoredBy is 'agent' or absent/);
  });
});

describe('parentSession', () => {
  it('is recorded on the run, seen by every node, and carried into a subflow’s run', async () => {
    const seen: NodeContext[] = [];
    const kernel = new RunKernel({ nodeTimeoutMs: 5000 });
    kernel.setExecutor('agent', async (_node, ctx) => {
      seen.push(ctx);
      return { ok: true };
    });
    kernel.setExecutor('subflow', makeSubflowExecutor(kernel));
    const run = await kernel.start(
      spec([
        { id: 'a', kind: 'agent', prompt: 'x' },
        { id: 'sub', kind: 'subflow', workflow: { name: 'child', nodes: [{ id: 'b', kind: 'agent', prompt: 'y' }] } },
      ]),
      { parentSession: 'lead-session', cwd: tmp },
    );
    const done = (await kernel.wait(run.runId))!;
    expect(done.parentSession).toBe('lead-session');
    expect(seen.map((c) => c.parentSession)).toEqual(['lead-session', 'lead-session']);
    const child = loadRun(done.nodes.sub.childRunId!)!;
    expect(child.parentSession).toBe('lead-session');
    expect(seen[1].runId).toBe(child.runId);
  });

  it('is carried into a fan-out goal agent’s run', async () => {
    const starts: string[] = [];
    // The goal agent runs in a child run; no session of the fan-out itself is started.
    const kernel = registerDefaultExecutors(new RunKernel({ manager: {} as never, nodeTimeoutMs: 5000 }));
    kernel.setExecutor('goal', async (_node, ctx) => {
      starts.push(ctx.parentSession ?? '(none)');
      return { ok: true, output: 'goal done', data: { lastMessage: 'ok' } };
    });
    const run = await kernel.start(
      spec([{ id: 'f', kind: 'fanout', prompt: 'x', agents: [{ name: 'g', engine: 'codex', objective: 'do it' }] }]),
      { parentSession: 'lead-session', cwd: tmp },
    );
    const done = (await kernel.wait(run.runId))!;
    expect(done.nodes.f.state).toBe('succeeded');
    expect(starts).toEqual(['lead-session']);
    const goalRun = (done.nodes.f.data as { goalRuns: Record<string, string> }).goalRuns.g;
    expect(loadRun(goalRun)!.parentSession).toBe('lead-session');
  });

  it('must name a session', async () => {
    const kernel = new RunKernel();
    await expect(kernel.start(spec([{ id: 'a', kind: 'agent', prompt: 'x' }]), { parentSession: ' ' })).rejects.toThrow(
      /parentSession must name a session/,
    );
  });
});
