/**
 * A run started for a session holds its agents to what that session may do
 * (`kernel/limits.ts`): a mode's templates place every agent within the
 * session's permission mode, sandbox and tool lists (`ModeTemplateInput`), and
 * the kernel holds the agents a node starts with no permissions of their own —
 * fan-out and council agents, agent, map and fix sessions — to the run's
 * `permissionLimits`, carried into the runs it starts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunKernel } from '../../kernel/engine.js';
import { registerDefaultExecutors } from '../../kernel/nodes/index.js';
import { agentSpecProblems } from '../../kernel/agent-spec.js';
import {
  deniedToolsProblem,
  heldPermissions,
  limitsBypass,
  normalizePermissionLimits,
  toolLimitsProblem,
  type PermissionLimits,
} from '../../kernel/limits.js';
import {
  bestOfNWorkflow,
  boostWorkflow,
  deepResearchWorkflow,
  reviewWorkflow,
  teamworkWorkflow,
  type ModeTemplateInput,
} from '../../kernel/templates/index.js';
import { Fanout } from '../../fanout.js';
import { Council } from '../../council.js';
import { PersistentAcpSession } from '../../persistent-acp-session.js';
import type { WorkflowSpec } from '../../kernel/types.js';

let tmp: string;
const saved = process.env.CLAWO_WF_DIR;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-limits-')));
  process.env.CLAWO_WF_DIR = path.join(tmp, '.wf');
});
afterEach(() => {
  if (saved === undefined) delete process.env.CLAWO_WF_DIR;
  else process.env.CLAWO_WF_DIR = saved;
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ─── heldPermissions ────────────────────────────────────────────────────────

describe('heldPermissions', () => {
  it('leaves an agent as it asked when no limits are set, bypassing permissions when it names none', () => {
    expect(heldPermissions({}, 'claude', undefined)).toEqual({ permissionMode: 'bypassPermissions' });
    expect(heldPermissions({ permissionMode: 'acceptEdits' }, 'codex', undefined)).toEqual({
      permissionMode: 'acceptEdits',
    });
  });

  it('holds a writer under a Claude session that accepts edits: no bypass, and the OS sandbox of each engine', () => {
    const limits: PermissionLimits = { permissionMode: 'acceptEdits' };
    for (const engine of ['claude', 'codex', 'grok', 'cursor', 'agy']) {
      expect(heldPermissions({}, engine, limits), engine).toMatchObject({
        permissionMode: 'acceptEdits',
        sandboxMode: 'workspace-write',
      });
    }
  });

  it('holds a writer under a Codex session sandboxed to its workspace to accepting edits', () => {
    // A codex-app session's own permission mode defaults to bypassPermissions, but it runs in its sandbox.
    for (const limits of [
      { sandboxMode: 'workspace-write' },
      { sandboxMode: 'workspace-write', permissionMode: 'bypassPermissions' },
      { sandboxMode: 'workspace-write', permissionMode: 'auto' },
    ] as PermissionLimits[]) {
      expect(heldPermissions({ permissionMode: 'bypassPermissions' }, 'claude', limits)).toMatchObject({
        permissionMode: 'acceptEdits',
        sandboxMode: 'workspace-write',
      });
    }
  });

  it('never runs an agent looser than the session: a stricter mode stays, and an agent may be stricter still', () => {
    expect(heldPermissions({}, 'claude', { permissionMode: 'default' }).permissionMode).toBe('default');
    expect(heldPermissions({}, 'claude', { permissionMode: 'dontAsk' }).permissionMode).toBe('dontAsk');
    expect(heldPermissions({}, 'cursor', { permissionMode: 'auto' }).permissionMode).toBe('auto');
    expect(heldPermissions({ permissionMode: 'default' }, 'claude', { permissionMode: 'acceptEdits' })).toMatchObject({
      permissionMode: 'default',
    });
    // An agent that only reads keeps reading.
    expect(
      heldPermissions({ permissionMode: 'plan', sandboxMode: 'read-only' }, 'codex', { permissionMode: 'acceptEdits' }),
    ).toEqual({ permissionMode: 'plan', sandboxMode: 'read-only' });
  });

  it('makes every agent read under a session that only reads', () => {
    for (const limits of [{ sandboxMode: 'read-only' }, { permissionMode: 'plan' }] as PermissionLimits[]) {
      expect(heldPermissions({ permissionMode: 'bypassPermissions' }, 'codex', limits)).toEqual({
        permissionMode: 'plan',
        sandboxMode: 'read-only',
      });
    }
  });

  it('holds a reader on an ACP agent by plan alone: it takes no sandbox', () => {
    const pair = { permissionMode: 'plan', sandboxMode: 'read-only' } as const;
    for (const limits of [undefined, { permissionMode: 'bypassPermissions' }, { permissionMode: 'acceptEdits' }]) {
      expect(heldPermissions(pair, 'acp', limits as PermissionLimits | undefined)).toEqual({ permissionMode: 'plan' });
    }
    for (const limits of [{ sandboxMode: 'read-only' }, { permissionMode: 'plan' }] as PermissionLimits[]) {
      for (const own of [{}, pair, { sandboxMode: 'read-only' as const }]) {
        expect(heldPermissions(own, 'acp', limits)).toEqual({ permissionMode: 'plan' });
      }
    }
    // Asked for the sandbox alone, it keeps it, and the session refuses to start.
    expect(heldPermissions({ sandboxMode: 'read-only' }, 'acp', undefined).sandboxMode).toBe('read-only');
    expect(heldPermissions({ sandboxMode: 'read-only' }, 'acp', { permissionMode: 'acceptEdits' }).sandboxMode).toBe(
      'read-only',
    );
  });

  it('lets an agent bypass permissions only where the session bypasses them unsandboxed', () => {
    expect(limitsBypass({ permissionMode: 'bypassPermissions' })).toBe(true);
    expect(limitsBypass({ permissionMode: 'bypassPermissions', sandboxMode: 'danger-full-access' })).toBe(true);
    expect(limitsBypass({ permissionMode: 'bypassPermissions', sandboxMode: 'workspace-write' })).toBe(false);
    expect(heldPermissions({}, 'claude', { permissionMode: 'bypassPermissions' })).toEqual({
      permissionMode: 'bypassPermissions',
    });
  });

  it("gives the session's tool lists to engines that take them: denied always, allowed only to writers", () => {
    const limits: PermissionLimits = {
      permissionMode: 'acceptEdits',
      allowedTools: ['Bash(npm test)'],
      disallowedTools: ['WebFetch'],
    };
    expect(heldPermissions({ disallowedTools: ['Task'] }, 'claude', limits)).toMatchObject({
      allowedTools: ['Bash(npm test)'],
      disallowedTools: ['Task', 'WebFetch'],
    });
    const reader = heldPermissions({ permissionMode: 'plan', sandboxMode: 'read-only' }, 'grok', limits);
    expect(reader.disallowedTools).toEqual(['WebFetch']);
    expect(reader.allowedTools).toBeUndefined();
    // An agent's own allowed tools are held to the session's.
    expect(heldPermissions({ allowedTools: ['Bash(npm test)', 'Bash(rm:*)'] }, 'claude', limits).allowedTools).toEqual([
      'Bash(npm test)',
    ]);
    // Codex takes no tool list: none is handed to it, and denied tools cannot hold there.
    const codex = heldPermissions({}, 'codex', limits);
    expect(codex.allowedTools).toBeUndefined();
    expect(codex.disallowedTools).toBeUndefined();
    expect(toolLimitsProblem('codex', limits)).toMatch(/denies tools \(WebFetch\).*engine 'codex'/);
    expect(toolLimitsProblem('claude', limits)).toBeUndefined();
    expect(toolLimitsProblem('codex', { allowedTools: ['Bash'] })).toBeUndefined();
  });

  it("holds an agent's own allowed tools to the session's, and an agent-written workflow carries none", () => {
    const own = { allowedTools: ['Bash', 'Edit'] };
    // No limits: the caller's spec stands.
    expect(heldPermissions(own, 'claude', undefined).allowedTools).toEqual(['Bash', 'Edit']);
    // A session that does not bypass and allows nothing extra: nothing runs without asking that would ask it.
    expect(heldPermissions(own, 'claude', { permissionMode: 'acceptEdits' }).allowedTools).toBeUndefined();
    expect(
      heldPermissions(own, 'claude', { permissionMode: 'acceptEdits', allowedTools: ['Edit'] }).allowedTools,
    ).toEqual(['Edit']);
    expect(
      agentSpecProblems({ name: 'w', nodes: [{ id: 'a', kind: 'agent', prompt: 'go', allowedTools: ['Bash'] }] }),
    ).toEqual(["nodes[0].allowedTools: not allowed in an agent's workflow"]);
  });

  it("refuses an agent's own denied tools on an engine without tool lists, as an agent node's are", () => {
    expect(deniedToolsProblem('codex', ['Bash'], undefined)).toMatch(
      /disallowedTools is not supported on engine 'codex'/,
    );
    expect(deniedToolsProblem('grok', ['Bash'], undefined)).toBeUndefined();
    expect(deniedToolsProblem('codex', undefined, { disallowedTools: ['Bash'] })).toMatch(/the session denies tools/);
  });

  it('checks limits as a caller hands them', () => {
    expect(normalizePermissionLimits(undefined, 'x')).toBeUndefined();
    expect(normalizePermissionLimits({}, 'x')).toBeUndefined();
    expect(normalizePermissionLimits({ permissionMode: 'acceptEdits', disallowedTools: [] }, 'x')).toEqual({
      permissionMode: 'acceptEdits',
    });
    expect(() => normalizePermissionLimits({ permissionMode: 'yolo' }, 'x')).toThrow(/x.permissionMode/);
    expect(() => normalizePermissionLimits({ sandboxMode: 'none' }, 'x')).toThrow(/x.sandboxMode/);
    expect(() => normalizePermissionLimits({ allowedTools: [1] }, 'x')).toThrow(/x.allowedTools/);
    expect(() => normalizePermissionLimits('plan', 'x')).toThrow(/must be an object/);
  });
});

// ─── The templates ──────────────────────────────────────────────────────────

const input = (over: Partial<ModeTemplateInput> = {}): ModeTemplateInput => ({
  task: 'make the parser handle empty input',
  cwd: tmp,
  engines: ['claude', 'codex', 'agy'],
  n: 3,
  rounds: 2,
  judges: 2,
  worktree: false,
  readOnly: false,
  timeoutMinutes: 45,
  ...over,
});

const BUILDERS = [boostWorkflow, teamworkWorkflow, bestOfNWorkflow, deepResearchWorkflow, reviewWorkflow];

/** Every agent a spec starts, with its permission fields. */
function agentsOf(spec: WorkflowSpec): Array<{ where: string; obj: Record<string, unknown> }> {
  const out: Array<{ where: string; obj: Record<string, unknown> }> = [];
  for (const n of spec.nodes) {
    if (n.kind === 'agent') out.push({ where: n.id, obj: n as never });
    if (n.kind === 'map') out.push({ where: `${n.id}.agent`, obj: n.agent as never });
    if (n.kind === 'fanout') for (const a of n.agents) out.push({ where: `${n.id}.${a.name}`, obj: a as never });
    if (n.kind === 'verifier' && n.fixer) out.push({ where: `${n.id}.fixer`, obj: n.fixer as never });
  }
  return out;
}
const reads = (o: Record<string, unknown>) => o.sandboxMode === 'read-only' && o.permissionMode === 'plan';

const contract = { checks: [{ id: 'done', spec: { type: 'file' as const, path: 'done.txt' }, required: true }] };

describe('mode templates under the session’s limits', () => {
  it('a session that accepts edits: every writing agent, map item, candidate and fixer accepts edits, sandboxed', () => {
    for (const build of BUILDERS) {
      const spec = build(input({ permissionMode: 'acceptEdits', contract }));
      for (const a of agentsOf(spec)) {
        if (reads(a.obj)) continue;
        expect(a.obj.permissionMode, `${spec.name} ${a.where}`).toBe('acceptEdits');
        expect(a.obj.sandboxMode, `${spec.name} ${a.where}`).toBe('workspace-write');
      }
    }
    // The writers are there to check: the implementer, the items, the candidates, the fixer.
    const writers = [boostWorkflow, teamworkWorkflow, bestOfNWorkflow].flatMap((b) =>
      agentsOf(b(input({ permissionMode: 'acceptEdits', contract }))).filter((a) => !reads(a.obj)),
    );
    expect(writers.map((a) => a.where)).toEqual(
      expect.arrayContaining([
        'implement',
        'implement.agent',
        'fix.agent',
        'integrate',
        'candidates.candidate-1',
        'select.fixer',
        'verify.fixer',
      ]),
    );
  });

  it('a session sandboxed to its workspace: writers accept edits at most', () => {
    const spec = teamworkWorkflow(input({ sandboxMode: 'workspace-write', permissionMode: 'bypassPermissions' }));
    for (const a of agentsOf(spec).filter((x) => !reads(x.obj))) {
      expect(a.obj).toMatchObject({ permissionMode: 'acceptEdits', sandboxMode: 'workspace-write' });
    }
  });

  it('a session that bypasses permissions, or names no limits: the writers are as before', () => {
    for (const over of [{}, { permissionMode: 'bypassPermissions' as const }]) {
      for (const build of BUILDERS) {
        for (const a of agentsOf(build(input(over))).filter((x) => !reads(x.obj))) {
          expect(a.obj.permissionMode, a.where).toBeUndefined();
          expect(a.obj.sandboxMode, a.where).toBeUndefined();
        }
      }
    }
  });

  it('a session that only reads: every agent only reads, and nothing runs in a worktree', () => {
    for (const build of BUILDERS) {
      const spec = build(input({ sandboxMode: 'read-only', worktree: true }));
      expect(spec.isolation).toBeUndefined();
      for (const a of agentsOf(spec)) expect(reads(a.obj), `${spec.name} ${a.where}`).toBe(true);
    }
  });

  it('every agent of a mode on an ACP engine can start, and its readers still count as sandboxed', () => {
    for (const over of [{}, { permissionMode: 'acceptEdits' as const }, { permissionMode: 'plan' as const }]) {
      for (const build of BUILDERS) {
        const spec = build(input({ ...over, engines: ['acp:kimi-code'] }));
        const agents = agentsOf(spec);
        // The checks' environment is chosen from what the spec says (`sandboxedAgents`).
        if (over.permissionMode === 'plan') for (const a of agents) expect(reads(a.obj), a.where).toBe(true);
        for (const a of agents) {
          const held = heldPermissions(a.obj, 'acp', over);
          expect(
            () => new PersistentAcpSession({ name: a.where, cwd: tmp, acpAgent: 'kimi-code', ...held } as never),
            `${spec.name} ${a.where}`,
          ).not.toThrow();
        }
      }
    }
  });

  it("hands the session's tool lists to the agents, and refuses an engine that cannot hold its denied tools", () => {
    const limits = {
      permissionMode: 'acceptEdits' as const,
      allowedTools: ['Bash(npm test)'],
      disallowedTools: ['WebFetch'],
    };
    for (const build of BUILDERS) {
      const spec = build(input({ ...limits, engines: ['claude', 'grok'] }));
      for (const a of agentsOf(spec)) {
        expect(a.obj.disallowedTools, `${spec.name} ${a.where}`).toEqual(['WebFetch']);
        if (reads(a.obj)) expect(a.obj.allowedTools, `${spec.name} ${a.where}`).toBeUndefined();
        else expect(a.obj.allowedTools, `${spec.name} ${a.where}`).toEqual(['Bash(npm test)']);
      }
      expect(() => build(input({ ...limits, engines: ['claude', 'codex'] }))).toThrow(
        /mode .*: the session denies tools \(WebFetch\), and an agent on engine 'codex' cannot be held to that/,
      );
    }
    // Allowed tools alone hold no agent back on another engine: no refusal.
    expect(() => teamworkWorkflow(input({ allowedTools: ['Bash'], engines: ['codex'] }))).not.toThrow();
  });
});

// ─── The kernel ─────────────────────────────────────────────────────────────

/** A manager that records every session's config and answers every turn. */
function recorder(answer: (name: string) => { output: string; structuredOutput?: unknown } = () => ({ output: 'ok' })) {
  const configs: Array<Record<string, unknown>> = [];
  return {
    configs,
    of: (part: string) => configs.filter((c) => String(c.name).includes(part)),
    async startSession(config: Record<string, unknown>) {
      configs.push(config);
      return { name: config.name } as never;
    },
    async sendMessage(name: string) {
      return { ...answer(name), events: [] } as never;
    },
    async stopSession() {},
    getStatus() {
      return { stats: { turns: 1, turnsSucceeded: 1, costUsd: 0 } } as never;
    },
    freeSessionSlots: () => 8,
  };
}

const kernelWith = (m: unknown) =>
  registerDefaultExecutors(new RunKernel({ manager: m as never, nodeTimeoutMs: 30_000 }));

describe("the kernel holds a run's agents to its permissionLimits", () => {
  it('a fan-out goal on an ACP agent that asks to read only is refused, not run writable', async () => {
    const m = recorder();
    const kernel = kernelWith({ ...m, goalSession: () => undefined });
    const run = await kernel.start({
      name: 'goal',
      cwd: tmp,
      nodes: [
        {
          id: 'fan',
          kind: 'fanout',
          prompt: 'look',
          agents: [
            {
              name: 'a1',
              engine: 'acp',
              acpAgent: 'kimi-code',
              objective: 'review it',
              permissionMode: 'plan',
              sandboxMode: 'read-only',
            },
          ],
        },
      ],
    });
    await kernel.wait(run.runId);
    expect(m.configs[0]).toMatchObject({ engine: 'acp', sandboxMode: 'read-only' });
  });

  const limits: PermissionLimits = { permissionMode: 'acceptEdits', disallowedTools: ['WebFetch'] };

  it('agent, map and fan-out sessions with no permissions of their own: no bypass, sandboxed, tools denied', async () => {
    const m = recorder((name) =>
      name.includes('-plan-') ? { output: '["a","b"]', structuredOutput: ['a', 'b'] } : { output: 'ok' },
    );
    const kernel = kernelWith(m);
    const run = await kernel.start(
      {
        name: 'held',
        cwd: tmp,
        nodes: [
          {
            id: 'plan',
            kind: 'agent',
            engine: 'claude',
            prompt: 'list',
            jsonSchema: { type: 'array', items: { type: 'string' } },
          },
          { id: 'each', kind: 'map', over: { node: 'plan' }, agent: { prompt: 'do {{item}}', engine: 'grok' } },
          { id: 'fan', kind: 'fanout', prompt: 'look', agents: [{ name: 'a1', engine: 'claude' }] },
        ],
      },
      { parentSession: 'caller', permissionLimits: limits },
    );
    const done = (await kernel.wait(run.runId))!;
    expect(done.error).toBeUndefined();
    expect(done.permissionLimits).toEqual(limits);
    expect(m.configs.length).toBe(4);
    for (const c of m.configs) {
      expect(c, String(c.name)).toMatchObject({
        permissionMode: 'acceptEdits',
        sandboxMode: 'workspace-write',
        disallowedTools: ['WebFetch'],
      });
    }
  });

  it('refuses an agent on an engine that cannot hold the denied tools, rather than run it with them', async () => {
    const m = recorder();
    const kernel = kernelWith(m);
    const run = await kernel.start(
      {
        name: 'refused',
        cwd: tmp,
        nodes: [
          { id: 'x', kind: 'agent', engine: 'codex', prompt: 'go', onFailure: 'continue' },
          { id: 'fan', kind: 'fanout', prompt: 'look', agents: [{ name: 'c1', engine: 'codex' }] },
        ],
      },
      { permissionLimits: limits },
    );
    const done = (await kernel.wait(run.runId))!;
    expect(done.nodes.x.error).toMatch(/denies tools \(WebFetch\).*engine 'codex'/);
    expect(done.nodes.fan.state).toBe('failed');
    expect(m.configs).toHaveLength(0);
  });

  it('tells fan-out agents the limits hold read-only to post by blocks, not in a shell', async () => {
    const m = recorder();
    const told: string[] = [];
    const kernel = kernelWith({
      ...m,
      async sendMessage(_name: string, message: string) {
        told.push(message);
        return { output: 'ok', events: [] } as never;
      },
    });
    const agents = ['fa', 'fb'].map((name) => ({ name, engine: 'claude' as const }));
    const run = await kernel.start(
      { name: 'brief', cwd: tmp, forum: {}, nodes: [{ id: 'fan', kind: 'fanout', prompt: 'look', agents }] },
      { permissionLimits: { permissionMode: 'plan' } },
    );
    await kernel.wait(run.runId);
    expect(told).toHaveLength(2);
    for (const text of told) {
      expect(text).toContain('This session is read-only');
      expect(text).not.toContain('run them in a shell');
    }
  });

  it('carries the limits into a subflow, whose agents are held too', async () => {
    const m = recorder();
    const kernel = kernelWith(m);
    const run = await kernel.start(
      {
        name: 'parent',
        cwd: tmp,
        nodes: [
          {
            id: 'sub',
            kind: 'subflow',
            workflow: { name: 'child', nodes: [{ id: 'w', kind: 'agent', engine: 'claude', prompt: 'go' }] },
          },
        ],
      },
      { parentSession: 'caller', permissionLimits: { sandboxMode: 'read-only' } },
    );
    const done = (await kernel.wait(run.runId))!;
    expect(done.state).toBe('completed');
    expect(m.configs[0]).toMatchObject({ permissionMode: 'plan', sandboxMode: 'read-only' });
  });

  it('runs as before with no limits: bypassPermissions where a node names none', async () => {
    const m = recorder();
    const kernel = kernelWith(m);
    const run = await kernel.start({ name: 'free', cwd: tmp, nodes: [{ id: 'x', kind: 'agent', prompt: 'go' }] });
    await kernel.wait(run.runId);
    expect(m.configs[0].permissionMode).toBe('bypassPermissions');
    expect(m.configs[0].sandboxMode).toBeUndefined();
    await expect(
      kernel.start(
        { name: 'bad', cwd: tmp, nodes: [{ id: 'x', kind: 'agent', prompt: 'go' }] },
        {
          permissionLimits: { permissionMode: 'yolo' } as never,
        },
      ),
    ).rejects.toThrow(/StartOptions.permissionLimits.permissionMode/);
  });
});

describe('Fanout and Council hold their default to the limits', () => {
  it('refuses a fan-out agent that denies tools on an engine that cannot hold them', async () => {
    const m = recorder();
    const fanout = new Fanout(
      { task: 't', projectDir: tmp, agents: [{ name: 'a', engine: 'codex', disallowedTools: ['Bash'] }] },
      m as never,
    );
    const done = await fanout.run();
    expect(done.results[0]).toMatchObject({
      ok: false,
      error: expect.stringMatching(/not supported on engine 'codex'/),
    });
    expect(m.configs).toHaveLength(0);
  });

  it('holds the synthesis pass to the tools the session denies', async () => {
    const permissionLimits = { disallowedTools: ['WebFetch'] };
    const run = async (synthesisEngine?: 'claude' | 'codex') => {
      const m = recorder();
      const done = await new Fanout(
        {
          task: 't',
          projectDir: tmp,
          agents: [
            { name: 'a', engine: 'grok' },
            { name: 'b', engine: 'claude' },
          ],
          synthesize: true,
          ...(synthesisEngine ? { synthesisEngine } : {}),
          permissionLimits,
        },
        m as never,
      ).run();
      return { m, done };
    };
    const claude = await run('claude');
    expect(claude.done.synthesis).toBe('ok');
    expect(claude.m.of('-synthesis')[0]).toMatchObject({ engine: 'claude', disallowedTools: ['WebFetch'] });

    // An engine that cannot hold them is refused before any agent is paid for.
    const codex = await run('codex');
    expect(codex.done.status).toBe('error');
    expect(codex.done.error).toMatch(/synthesis: the session denies tools \(WebFetch\)/);
    expect(codex.m.configs).toHaveLength(0);

    // Unnamed, the pass goes to an agent's engine when the default one cannot hold them.
    const savedConfig = process.env.CLAWO_CONFIG;
    process.env.CLAWO_CONFIG = path.join(tmp, 'config.json');
    fs.writeFileSync(process.env.CLAWO_CONFIG, JSON.stringify({ defaults: { engine: 'codex' } }));
    try {
      const unnamed = await run();
      expect(unnamed.m.of('-synthesis')[0]).toMatchObject({ engine: 'grok', disallowedTools: ['WebFetch'] });
    } finally {
      if (savedConfig === undefined) delete process.env.CLAWO_CONFIG;
      else process.env.CLAWO_CONFIG = savedConfig;
    }
  });

  it('a fan-out node whose synthesis is refused says why', async () => {
    const m = recorder();
    const kernel = kernelWith(m);
    const run = await kernel.start(
      {
        name: 'f',
        cwd: tmp,
        nodes: [
          {
            id: 'f',
            kind: 'fanout',
            prompt: 'go',
            agents: [
              { name: 'a', engine: 'claude' },
              { name: 'b', engine: 'claude' },
            ],
            synthesize: true,
            synthesisEngine: 'codex',
          },
        ],
      },
      { permissionLimits: { disallowedTools: ['WebFetch'] } },
    );
    const done = (await kernel.wait(run.runId))!;
    expect(done.state).toBe('failed');
    expect(done.nodes.f.error).toMatch(/synthesis: the session denies tools/);
  });

  it('a fan-out agent with no permission mode bypasses only where the session does', async () => {
    for (const [permissionLimits, mode] of [
      [undefined, 'bypassPermissions'],
      [{ permissionMode: 'acceptEdits' }, 'acceptEdits'],
    ] as const) {
      const m = recorder();
      const fanout = new Fanout(
        {
          task: 't',
          projectDir: tmp,
          agents: [{ name: 'a', engine: 'claude' }],
          ...(permissionLimits ? { permissionLimits } : {}),
        },
        m as never,
      );
      await fanout.run();
      expect(m.configs[0].permissionMode).toBe(mode);
    }
  });

  it('a council seat with no permission mode bypasses only where the session does', async () => {
    const git = (...a: string[]) =>
      execFileSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
        stdio: 'ignore',
      });
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'hi\n');
    fs.writeFileSync(path.join(tmp, '.gitignore'), '.wf/\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    const m = recorder(() => ({ output: `${'The full report. '.repeat(12)}\n[CONSENSUS: YES]` }));
    const quiet = { info() {}, warn() {}, error() {}, debug() {} } as never;
    const council = new Council(
      {
        agents: [{ name: 'seat', emoji: '', persona: 'p', engine: 'claude' }],
        maxRounds: 1,
        projectDir: tmp,
        permissionLimits: { permissionMode: 'acceptEdits' },
      },
      m as never,
      quiet,
    );
    await council.run('Review the thing the council was asked to review');
    const seat = m.configs.find((c) => String(c.name).includes('seat'));
    expect(seat).toMatchObject({ permissionMode: 'acceptEdits', sandboxMode: 'workspace-write' });
  });
});
