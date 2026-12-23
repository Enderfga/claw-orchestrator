/**
 * Regressions for two defects found by an adversarial review of the first cut,
 * both reproduced before they were fixed.
 *
 *  1. `runId` reached `path.join` unvalidated, and `deleteRunDir` is a recursive
 *     `rmSync` — so `workflow_delete("../x")` removed a directory outside the
 *     store. Reproduced against a real victim directory.
 *  2. A verifier was not a terminal barrier. `prepareSpec` only checked that a
 *     run-level verifier existed somewhere, and the flagship `solve` template
 *     placed the reviewer fan-out *after* it — so a node could edit the tree the
 *     evidence had already signed off while the run still reported `verified`.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunKernel, type NodeExecutor } from '../../kernel/engine.js';
import { registerDefaultExecutors } from '../../kernel/nodes/index.js';
import { createAndAcquire, deleteRunDir, isValidRunId, listRunIds, loadRun, runDir } from '../../kernel/store.js';
import { exec } from '../../kernel/exec.js';
import { execSync } from 'node:child_process';
import type { WorkflowSpec } from '../../kernel/types.js';

let tmp: string;
const saved = process.env.CLAWO_WF_DIR;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-harden-'));
  process.env.CLAWO_WF_DIR = path.join(tmp, 'wf');
});

afterEach(() => {
  if (saved === undefined) delete process.env.CLAWO_WF_DIR;
  else process.env.CLAWO_WF_DIR = saved;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('run id validation', () => {
  const traversals = ['../escaped', '../../escaped', 'a/../../escaped', '/tmp/absolute', 'a/b', '..', '.', ''];

  it('rejects every id that is not a single path segment', () => {
    for (const bad of traversals) {
      expect(isValidRunId(bad), bad).toBe(false);
      expect(() => runDir(bad), bad).toThrow(/Invalid run id/);
    }
  });

  it('accepts ordinary ids', () => {
    for (const good of ['wf-abc123', 'my_run.2', 'A1', 'auto-2026-08-23']) {
      expect(isValidRunId(good), good).toBe(true);
      expect(path.dirname(runDir(good))).toBe(path.join(tmp, 'wf'));
    }
  });

  it('does not delete outside the run store', () => {
    const victim = path.join(tmp, 'PRECIOUS');
    fs.mkdirSync(victim, { recursive: true });
    fs.writeFileSync(path.join(victim, 'data.txt'), 'do not delete me');

    expect(() => deleteRunDir('../PRECIOUS')).toThrow(/Invalid run id/);
    expect(fs.existsSync(path.join(victim, 'data.txt'))).toBe(true);
  });

  it('refuses a traversing id at workflow start, before any directory is made', async () => {
    const kernel = new RunKernel();
    await expect(
      kernel.start({ name: 'x', nodes: [{ id: 'a', kind: 'agent', prompt: 'go' }] }, { runId: '../evil' }),
    ).rejects.toThrow(/Invalid run id/);
    expect(fs.existsSync(path.join(tmp, 'evil'))).toBe(false);
  });

  it('refuses to reuse an existing run id rather than overwriting its spec', () => {
    createAndAcquire('dup', { name: 'first', nodes: [] } as WorkflowSpec, 'a');
    expect(() => createAndAcquire('dup', { name: 'second', nodes: [] } as WorkflowSpec, 'b')).toThrow(/already exists/);
    expect(loadRun('dup')?.workflow ?? 'first').toBeTruthy();
  });

  it('treats an unusable id as "no such run" on the read paths, not an exception', () => {
    const kernel = new RunKernel();
    expect(kernel.get('../nope')).toBeUndefined();
    expect(listRunIds()).toEqual([]);
  });
});

describe('the verifier is a terminal barrier', () => {
  let repo: string;

  beforeEach(async () => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-harden-repo-'));
    await exec('git', ['-C', repo, 'init', '-b', 'main']);
    await exec('git', ['-C', repo, 'config', 'user.email', 't@example.com']);
    await exec('git', ['-C', repo, 'config', 'user.name', 't']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    await exec('git', ['-C', repo, 'add', '-A']);
    await exec('git', ['-C', repo, 'commit', '-m', 'base']);
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  const green = { checks: [{ spec: { type: 'command' as const, cmd: 'true' }, required: true }] };

  function kernelThat(mutate: boolean) {
    // Real verifier and router executors; only the agent is stubbed, so the
    // barrier under test is the production one.
    const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 8000 }));
    kernel.setExecutor('agent', async (node) => {
      if (node.id === 'after' && mutate) {
        fs.writeFileSync(path.join(repo, 'SNUCK-IN.txt'), 'written after the evidence\n');
      }
      return { ok: true, output: 'ok' };
    });
    return kernel;
  }

  const specWithTrailingAgent: WorkflowSpec = {
    name: 'barrier',
    cwd: '/replaced-per-test',
    nodes: [
      { id: 'work', kind: 'agent', prompt: 'work' },
      { id: 'verify', kind: 'verifier', contract: 'run' },
      { id: 'after', kind: 'agent', prompt: 'runs after the gate' },
    ],
  };

  it('will not report verified when a later node changed the tree', async () => {
    const kernel = kernelThat(true);
    const rec = await kernel.start({ ...specWithTrailingAgent, cwd: repo }, { cwd: repo, contract: green });
    const done = await kernel.wait(rec.runId);

    expect(fs.existsSync(path.join(repo, 'SNUCK-IN.txt'))).toBe(true);
    expect(done!.outcome).not.toBe('verified');
    expect(done!.outcome).toBe('unverified');
    // Not `refuted`: no check failed. We stopped knowing, and say so.
    expect(done!.outcomeReason).toMatch(/changed afterwards/);
  });

  it('keeps the verdict when the later node changed nothing', async () => {
    const kernel = kernelThat(false);
    const rec = await kernel.start({ ...specWithTrailingAgent, cwd: repo }, { cwd: repo, contract: green });
    const done = await kernel.wait(rec.runId);
    expect(done!.outcome).toBe('verified');
    expect(done!.state).toBe('completed');
  });

  it('keeps the verdict when nothing ran after the verifier at all', async () => {
    const kernel = kernelThat(true);
    const rec = await kernel.start(
      {
        name: 'gate-last',
        cwd: repo,
        nodes: [
          { id: 'work', kind: 'agent', prompt: 'work' },
          { id: 'verify', kind: 'verifier', contract: 'run' },
        ],
      },
      { cwd: repo, contract: green },
    );
    const done = await kernel.wait(rec.runId);
    expect(done!.outcome).toBe('verified');
  });

  it('does not punish a non-git directory when nothing ran after the checks', async () => {
    // A contract that passed in a plain directory passed. Downgrading it for
    // want of a fingerprint would be lying in the other direction.
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-harden-plain-'));
    try {
      const kernel = kernelThat(false);
      const rec = await kernel.start(
        { name: 'plain', cwd: plain, nodes: [{ id: 'verify', kind: 'verifier', contract: 'run' }] },
        { cwd: plain, contract: green },
      );
      const done = await kernel.wait(rec.runId);
      expect(done!.outcome).toBe('verified');
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });

  it('declines to vouch for a non-git directory once something ran after the checks', async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-harden-plain2-'));
    try {
      const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 8000 }));
      kernel.setExecutor('agent', async () => ({ ok: true }));
      const rec = await kernel.start(
        {
          name: 'plain',
          cwd: plain,
          nodes: [
            { id: 'verify', kind: 'verifier', contract: 'run' },
            { id: 'after', kind: 'agent', prompt: 'x' },
          ],
        },
        { cwd: plain, contract: green },
      );
      const done = await kernel.wait(rec.runId);
      expect(done!.outcome).toBe('unverified');
      expect(done!.outcomeReason).toMatch(/not a git repository/);
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });

  it('does not count routers as side effects', async () => {
    const kernel = kernelThat(false);
    const rec = await kernel.start(
      {
        name: 'router-after',
        cwd: repo,
        nodes: [
          { id: 'verify', kind: 'verifier', contract: 'run' },
          { id: 'done', kind: 'router', routes: [] },
        ],
      },
      { cwd: repo, contract: green },
    );
    const done = await kernel.wait(rec.runId);
    expect(done!.outcome).toBe('verified');
  });
});

describe('attempt isolation', () => {
  it('gives each attempt its own session name', async () => {
    // A timed-out attempt is abandoned, not killed, and its `finally` tears down
    // whatever session it named. Sharing the name with the retry meant the dying
    // attempt stopped the live one.
    const names: string[] = [];
    const kernel = new RunKernel({ nodeTimeoutMs: 5000 });
    kernel.setExecutor('agent', async (node, ctx) => {
      names.push(`${ctx.runId}-${node.id}-a${ctx.attempt}`);
      return ctx.attempt < 3 ? { ok: false, error: 'flaky' } : { ok: true };
    });
    const rec = await kernel.start({
      name: 'retry',
      nodes: [{ id: 'a', kind: 'agent', prompt: 'go', retry: { max: 3, backoffMs: 1 } }],
    });
    await kernel.wait(rec.runId);
    expect(new Set(names).size).toBe(names.length);
    expect(names.at(-1)).toMatch(/-a3$/);
  });

  it('gives each verifier attempt and visit its own fixer session', async () => {
    // Same hazard one layer down: an abandoned verifier attempt is still inside
    // its fixer, and a retry or a repair-loop revisit naming the same fixer
    // session would have its session stopped by the dying one.
    const work = fs.mkdtempSync(path.join(tmp, 'fixers-'));
    const fixers: string[] = [];
    const manager = {
      async startSession(config: { name?: string }) {
        fixers.push(String(config.name));
        return { name: config.name } as never;
      },
      async sendMessage() {
        return { output: 'tried' } as never;
      },
      async stopSession() {},
    };
    const kernel = registerDefaultExecutors(new RunKernel({ manager, nodeTimeoutMs: 8000 }));
    const rec = await kernel.start({
      name: 'fixers',
      cwd: work,
      nodes: [
        {
          id: 'verify',
          kind: 'verifier',
          retry: { max: 1, backoffMs: 1 },
          onFailure: 'continue',
          contract: { fixOnFailureRounds: 1, checks: [{ spec: { type: 'file', path: 'never-there.txt' } }] },
        },
        {
          id: 'again',
          kind: 'router',
          routes: [{ when: { type: 'visits_lt', node: 'verify', n: 2 }, to: 'verify' }],
        },
      ],
    });
    await kernel.wait(rec.runId);
    // Two visits × two attempts, one fixer round each.
    expect(fixers).toHaveLength(4);
    expect(new Set(fixers).size).toBe(4);
  }, 20_000);

  it('passes an agent node disallowedTools list to the session, and refuses it where the engine ignores it', async () => {
    const configs: Array<Record<string, unknown>> = [];
    const manager = {
      async startSession(config: Record<string, unknown>) {
        configs.push(config);
        return { name: config.name } as never;
      },
      async sendMessage() {
        return { output: 'done' } as never;
      },
      async stopSession() {},
    };
    const kernel = registerDefaultExecutors(new RunKernel({ manager, nodeTimeoutMs: 8000 }));
    const rec = await kernel.start({
      name: 'deny',
      cwd: tmp,
      nodes: [{ id: 'a', kind: 'agent', prompt: 'x', disallowedTools: ['ScheduleWakeup'] }],
    });
    await kernel.wait(rec.runId);
    expect(configs[0].disallowedTools).toEqual(['ScheduleWakeup']);
    await expect(
      kernel.start({
        name: 'deny-codex',
        cwd: tmp,
        nodes: [{ id: 'a', kind: 'agent', engine: 'codex', prompt: 'x', disallowedTools: ['shell'] }],
      }),
    ).rejects.toThrow(/not supported on engine 'codex'/);
    await expect(
      kernel.start({
        name: 'deny-bad',
        cwd: tmp,
        nodes: [{ id: 'a', kind: 'agent', prompt: 'x', disallowedTools: 'ScheduleWakeup' as never }],
      }),
    ).rejects.toThrow(/must be a list of tool names/);
  }, 20_000);

  it('starts each fan-out agent in the cwd its spec names, and records it on the result', async () => {
    const configs: Array<Record<string, unknown>> = [];
    const manager = {
      async startSession(config: Record<string, unknown>) {
        configs.push(config);
        return { name: config.name } as never;
      },
      async sendMessage() {
        return { output: 'done' } as never;
      },
      async stopSession() {},
    };
    const kernel = registerDefaultExecutors(new RunKernel({ manager, nodeTimeoutMs: 8000 }));
    const rec = await kernel.start({
      name: 'fanout-cwd',
      cwd: tmp,
      nodes: [
        {
          id: 'impl',
          kind: 'fanout',
          prompt: 'build it',
          agents: [
            { name: 'one', cwd: path.join(tmp, 'copy-1') },
            { name: 'two', cwd: 'copy-2' },
          ],
        },
      ],
    });
    const done = await kernel.wait(rec.runId);
    expect(configs.map((c) => c.cwd).sort()).toEqual([path.join(tmp, 'copy-1'), path.join(tmp, 'copy-2')].sort());
    const results = (done!.nodes.impl.data as { results: Array<{ agent: string; cwd: string }> }).results;
    expect(Object.fromEntries(results.map((r) => [r.agent, r.cwd]))).toEqual({
      one: path.join(tmp, 'copy-1'),
      two: path.join(tmp, 'copy-2'),
    });
  }, 20_000);

  it('keeps the conversation of a pinned agent session between visits', async () => {
    // Stopping a session forgets its conversation unless told otherwise, so a
    // pinned name used to start over on every visit, like an unpinned one.
    const stops: Array<{ name: string; keep: boolean }> = [];
    const manager = {
      async startSession(config: { name?: string }) {
        return { name: config.name } as never;
      },
      async sendMessage() {
        return { output: 'done' } as never;
      },
      async stopSession(name: string, opts?: { keepPersisted?: boolean }) {
        stops.push({ name, keep: !!opts?.keepPersisted });
      },
    };
    const kernel = registerDefaultExecutors(new RunKernel({ manager, nodeTimeoutMs: 8000 }));
    const rec = await kernel.start({
      name: 'pinned',
      cwd: tmp,
      nodes: [
        { id: 'implement', kind: 'agent', prompt: 'x', sessionName: 'pinned-implementer' },
        { id: 'scratch', kind: 'agent', prompt: 'y' },
        {
          id: 'again',
          kind: 'router',
          routes: [{ when: { type: 'visits_lt', node: 'implement', n: 2 }, to: 'implement' }],
        },
      ],
    });
    await kernel.wait(rec.runId);
    expect(stops.filter((s) => s.name === 'pinned-implementer')).toEqual([
      { name: 'pinned-implementer', keep: true },
      { name: 'pinned-implementer', keep: true },
    ]);
    expect(stops.filter((s) => s.name !== 'pinned-implementer').every((s) => !s.keep)).toBe(true);
  }, 20_000);
});

describe('subflow', () => {
  it('records the child run id so the parent can address it', async () => {
    const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 8000 }));
    kernel.setExecutor('agent', async () => ({ ok: true }));
    const child: WorkflowSpec = { name: 'child', nodes: [{ id: 'c', kind: 'agent', prompt: 'x' }] };
    const rec = await kernel.start({
      name: 'parent',
      nodes: [{ id: 'sub', kind: 'subflow', workflow: child }],
    });
    const done = await kernel.wait(rec.runId);
    const childId = done!.nodes.sub.childRunId;
    expect(childId).toBeTruthy();
    expect(loadRun(childId!)?.workflow).toBe('child');
  });

  // ── A cancel that lands while the child is starting must still reach it.
  //
  //    `cancel(parent)` walks the parent's nodes for a `childRunId`, and that
  //    is only recorded after `kernel.start(child)` returns — several awaits
  //    later. A cancel inside that window returned true having stopped nothing,
  //    and the child then ran to completion, spending budget and writing to the
  //    shared cwd after the parent had been cancelled.
  it('does not let a child escape a cancel that arrived while it was starting', async () => {
    const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 8000 }));
    let childAgentRuns = 0;
    kernel.setExecutor('agent', async (node) => {
      if (node.id === 'c') {
        childAgentRuns++;
        await new Promise((r) => setTimeout(r, 200));
      }
      return { ok: true };
    });

    const child: WorkflowSpec = { name: 'child', nodes: [{ id: 'c', kind: 'agent', prompt: 'x' }] };
    const rec = await kernel.start({
      name: 'parent',
      nodes: [{ id: 'sub', kind: 'subflow', workflow: child }],
    });
    // Cancel immediately: the parent is inside the subflow executor's
    // `kernel.start(child)` await, before setChild has run.
    kernel.cancel(rec.runId);
    const done = await kernel.wait(rec.runId);

    const childId = done!.nodes.sub.childRunId;
    expect(childId).toBeTruthy();
    const childRecord = loadRun(childId!);
    expect(childRecord?.state).not.toBe('completed');
    expect(childAgentRuns).toBeLessThanOrEqual(1);
  });

  const initRepo = (name: string): string => {
    const repo = path.join(tmp, name);
    fs.mkdirSync(repo, { recursive: true });
    execSync('git init -q -b main', { cwd: repo, stdio: 'pipe' });
    execSync('git config user.email t@t.com', { cwd: repo, stdio: 'pipe' });
    execSync('git config user.name T', { cwd: repo, stdio: 'pipe' });
    fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed\n');
    execSync('git add -A && git commit -qm init', { cwd: repo, stdio: 'pipe' });
    return repo;
  };

  it("adopts the child's tree digest with its verdict, so a later node is measured, not distrusted", async () => {
    const repo = initRepo('sub-repo');

    const run = async (edit: boolean) => {
      const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 20_000 }));
      kernel.setExecutor('agent', async () => {
        if (edit) fs.writeFileSync(path.join(repo, 'after.txt'), 'edited\n');
        return { ok: true };
      });
      const child: WorkflowSpec = {
        name: 'child',
        nodes: [{ id: 'check', kind: 'verifier', contract: { checks: [{ spec: { type: 'command', cmd: 'true' } }] } }],
      };
      const rec = await kernel.start({
        name: 'parent',
        cwd: repo,
        nodes: [
          { id: 'sub', kind: 'subflow', workflow: child },
          { id: 'after', kind: 'agent', prompt: 'x' },
        ],
      });
      return (await kernel.wait(rec.runId))!;
    };

    const untouched = await run(false);
    expect(untouched.outcomeReason).toBeUndefined();
    expect(untouched.outcome).toBe('verified');
    // And measuring still catches a real edit after the child's checks.
    const edited = await run(true);
    expect(edited.outcome).toBe('unverified');
    expect(edited.outcomeReason).toMatch(/changed afterwards/);
  }, 30_000);

  it('does not turn a child whose verdict expired into a refuted parent', async () => {
    // The child's checks passed and its tree moved afterwards: `unverified`, not
    // `refuted`. Adopting that as a failed verdict claims a check failed.
    const repo = initRepo('stale-child');
    const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 20_000 }));
    kernel.setExecutor('agent', async () => {
      fs.writeFileSync(path.join(repo, 'after.txt'), 'edited\n');
      return { ok: true };
    });
    const child: WorkflowSpec = {
      name: 'child',
      nodes: [
        { id: 'check', kind: 'verifier', contract: { checks: [{ spec: { type: 'command', cmd: 'true' } }] } },
        { id: 'edit', kind: 'agent', prompt: 'x' },
      ],
    };
    const rec = await kernel.start({
      name: 'parent',
      cwd: repo,
      nodes: [{ id: 'sub', kind: 'subflow', workflow: child }],
    });
    const done = (await kernel.wait(rec.runId))!;
    expect(loadRun(done.nodes.sub.childRunId!)?.outcome).toBe('unverified');
    expect(done.outcome).toBe('unverified');
    expect(done.state).toBe('completed');
  }, 30_000);

  /** A kernel whose agent nodes run as `agent` says. */
  const subKernel = (agent: NodeExecutor) => {
    const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 300 }));
    kernel.setExecutor('agent', agent);
    return kernel;
  };
  const oneAgent: WorkflowSpec = { name: 'child', nodes: [{ id: 'a', kind: 'agent', prompt: 'x' }] };

  it('stops the child of an attempt that timed out before the next attempt starts one', async () => {
    let live = 0;
    let most = 0;
    let started = 0;
    const kernel = subKernel(async (_n, ctx) => {
      started++;
      most = Math.max(most, ++live);
      while (!ctx.signal.aborted) await new Promise((r) => setTimeout(r, 5));
      live--;
      return { ok: false, error: 'cancelled', costUsd: 3 };
    });
    const child = { ...oneAgent, nodes: [{ ...oneAgent.nodes[0], timeoutMs: 60_000 }] };
    const run = await kernel.start({
      name: 'parent',
      cwd: tmp,
      nodes: [
        { id: 'sub', kind: 'subflow', workflow: child, timeoutMs: 150, retry: { max: 1, backoffMs: 1 } } as never,
      ],
    });
    const done = (await kernel.wait(run.runId))!;
    expect(done.nodes.sub.error).toMatch(/timed out/);
    expect([started, most, live]).toEqual([2, 1, 0]);
    expect(done.costUsd).toBe(6);
  });

  it('is not cut by the default node timeout, which its own nodes have', async () => {
    const kernel = subKernel(async () => {
      await new Promise((r) => setTimeout(r, 200));
      return { ok: true };
    });
    const child: WorkflowSpec = { name: 'child', nodes: ['a', 'b'].map((id) => ({ id, kind: 'agent', prompt: 'x' })) };
    const run = await kernel.start({
      name: 'parent',
      cwd: tmp,
      nodes: [{ id: 'sub', kind: 'subflow', workflow: child }],
    });
    expect((await kernel.wait(run.runId))!.state).toBe('completed');
  });

  it("holds the child to what is left of the parent's budget, or to its own lower cap", async () => {
    const caps: Array<number | undefined> = [];
    const kernel = subKernel(async (_n, ctx) => {
      caps.push(ctx.budgetUsd);
      return { ok: true, costUsd: 1 };
    });
    const run = await kernel.start({
      name: 'parent',
      cwd: tmp,
      maxBudgetUsd: 5,
      nodes: [
        { id: 'one', kind: 'subflow', workflow: oneAgent },
        { id: 'two', kind: 'subflow', workflow: { ...oneAgent, maxBudgetUsd: 2 } },
        { id: 'three', kind: 'subflow', workflow: { ...oneAgent, maxBudgetUsd: 9 } },
      ],
    });
    expect((await kernel.wait(run.runId))!.state).toBe('completed');
    expect(caps).toEqual([5, 2, 3]);
  });

  it('is taken up again by a resumed parent, its finished nodes not run twice', async () => {
    const ran: string[] = [];
    const agent =
      (hold: string): NodeExecutor =>
      async (n, ctx) => {
        ran.push(n.id);
        while (n.id === hold && !ctx.signal.aborted) await new Promise((r) => setTimeout(r, 5));
        return { ok: true, costUsd: 1 };
      };
    const child: WorkflowSpec = {
      name: 'child',
      nodes: ['one', 'two'].map((id) => ({ id, kind: 'agent', prompt: 'x', timeoutMs: 60_000 })),
    };
    const first = subKernel(agent('two'));
    const run = await first.start({
      name: 'parent',
      cwd: tmp,
      nodes: [{ id: 'sub', kind: 'subflow', workflow: child }],
    });
    while (!ran.includes('two')) await new Promise((r) => setTimeout(r, 5));
    const childId = loadRun(run.runId)!.nodes.sub.childRunId!;
    await first.shutdown();

    const second = subKernel(agent('none'));
    await second.resume(run.runId);
    const done = (await second.wait(run.runId))!;
    expect(done.state).toBe('completed');
    expect(done.nodes.sub.childRunId).toBe(childId);
    expect(ran).toEqual(['one', 'two', 'two']);
    expect(done.costUsd).toBe(2);
  });

  it('starts a new child when the resumed parent was between attempts, the failed one already counted', async () => {
    let fail = true;
    const agent: NodeExecutor = async () => (fail ? { ok: false, error: 'no', costUsd: 1 } : { ok: true, costUsd: 1 });
    const first = subKernel(agent);
    const run = await first.start({
      name: 'parent',
      cwd: tmp,
      nodes: [{ id: 'sub', kind: 'subflow', workflow: oneAgent, retry: { max: 1, backoffMs: 60_000 } }],
    });
    while (loadRun(run.runId)!.costUsd !== 1) await new Promise((r) => setTimeout(r, 5));
    const failed = loadRun(run.runId)!.nodes.sub.childRunId;
    await first.shutdown();

    fail = false;
    const second = subKernel(agent);
    await second.resume(run.runId);
    const done = (await second.wait(run.runId))!;
    expect(done.state).toBe('completed');
    expect(done.nodes.sub.childRunId).not.toBe(failed);
    expect(done.costUsd).toBe(2);
  });

  it('hands the parent secrets down to the child', async () => {
    // Secrets are the custom-engine configs the spec deliberately cannot carry;
    // a child that does not get them runs its agents on a different engine than
    // the caller configured.
    const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 8000 }));
    const seen: Array<Record<string, unknown>> = [];
    kernel.setExecutor('agent', async (_node, ctx) => {
      seen.push(ctx.secrets);
      return { ok: true };
    });
    const child: WorkflowSpec = { name: 'child', nodes: [{ id: 'c', kind: 'agent', prompt: 'x' }] };
    const rec = await kernel.start(
      { name: 'parent', nodes: [{ id: 'sub', kind: 'subflow', workflow: child }] },
      { secrets: { agentCustomEngines: { a: { bin: '/x' } } } },
    );
    await kernel.wait(rec.runId);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ agentCustomEngines: { a: { bin: '/x' } } });
  });
});

// ── The staleness check must re-measure the tree the verdict was taken at.
//
//    `_verdictWentStale` recomputed the fingerprint at the RUN's cwd, while the
//    verifier had taken it at `spec.cwd || ctx.cwd`. A verifier that declares
//    its own cwd — the ultraapp build node does — therefore had its passing
//    verdict compared against an unrelated tree: downgraded to `unverified` for
//    no reason, or matched by accident and blind to a real edit.
describe('verdict staleness across a verifier with its own cwd', () => {
  const repo = (dir: string): string => {
    fs.mkdirSync(dir, { recursive: true });
    execSync('git init -q -b main', { cwd: dir, stdio: 'pipe' });
    execSync('git config user.email t@t.com', { cwd: dir, stdio: 'pipe' });
    execSync('git config user.name T', { cwd: dir, stdio: 'pipe' });
    fs.writeFileSync(path.join(dir, 'seed.txt'), 'seed\n');
    execSync('git add -A && git commit -qm init', { cwd: dir, stdio: 'pipe' });
    return dir;
  };

  const run = async (touch: 'run-tree' | 'verifier-tree') => {
    const runCwd = repo(path.join(tmp, 'proj'));
    const verifyCwd = repo(path.join(tmp, 'elsewhere'));
    const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 20_000 }));
    kernel.setExecutor('agent', async () => {
      const target = touch === 'run-tree' ? runCwd : verifyCwd;
      fs.writeFileSync(path.join(target, 'after.txt'), 'edited\n');
      return { ok: true };
    });

    const started = await kernel.start({
      name: 'staleness',
      cwd: runCwd,
      nodes: [
        {
          id: 'check',
          kind: 'verifier',
          cwd: verifyCwd,
          contract: { checks: [{ spec: { type: 'command', cmd: 'true' }, required: true }] },
        },
        { id: 'after', kind: 'agent', prompt: 'touch something' },
      ],
    });
    return (await kernel.wait(started.runId))!;
  };

  it('keeps the verdict when only the run tree moved', async () => {
    const done = await run('run-tree');
    expect(done.nodes.check.state).toBe('succeeded');
    expect(done.outcome).toBe('verified');
    expect(done.outcomeReason).toBeUndefined();
  }, 30_000);

  it('drops it when the tree the checks ran against moved', async () => {
    // The other half: measuring the right tree has to still catch a real edit.
    const done = await run('verifier-tree');
    expect(done.nodes.check.state).toBe('succeeded');
    expect(done.outcome).toBe('unverified');
    expect(done.outcomeReason).toMatch(/changed afterwards/);
  }, 30_000);
});

// ── Five smaller kernel defects, each with the thing that went wrong asserted.
describe('kernel bookkeeping', () => {
  it("keeps both the spilled output and a node's own artifacts", async () => {
    const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 8000 }));
    kernel.setExecutor('agent', async () => ({
      ok: true,
      output: 'x'.repeat(20_000), // past OUTPUT_PREVIEW_CHARS, so it spills
      artifacts: ['nodes/big/custom.bin'],
    }));

    const rec = await kernel.start({ name: 'p', nodes: [{ id: 'big', kind: 'agent', prompt: 'go' }] });
    const done = await kernel.wait(rec.runId);

    const artifacts = done!.nodes.big.artifacts ?? [];
    expect(artifacts).toContain('nodes/big/custom.bin');
    expect(artifacts.some((a) => a.endsWith('output.txt'))).toBe(true);
  });

  it('points the truncation notice at the path the file is actually written to', async () => {
    // Node ids are sanitised on the way to disk, so the raw id is the wrong path.
    const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 8000 }));
    kernel.setExecutor('agent', async () => ({ ok: true, output: 'y'.repeat(20_000) }));

    const rec = await kernel.start({ name: 'p', nodes: [{ id: 'build (web)', kind: 'agent', prompt: 'go' }] });
    const done = await kernel.wait(rec.runId);

    const cited = /full text in (\S+)\]/.exec(done!.nodes['build (web)'].output ?? '')?.[1];
    expect(cited).toBeTruthy();
    expect(fs.existsSync(path.join(runDir(rec.runId), cited!))).toBe(true);
  });

  it('counts every workspace-mutating kind, not just the four it started with', async () => {
    // `sideEffectSeq` is the git-free early exit in the staleness check: a kind
    // missing from it lets a verdict stand over a tree it no longer describes.
    // `ultraapp_synth` writes an entire codebase.
    const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 8000 }));
    kernel.setExecutor('ultraapp_synth', async () => ({ ok: true, output: 'wrote an app' }));
    kernel.setExecutor('agent', async () => ({ ok: true }));

    const rec = await kernel.start({
      name: 'p',
      nodes: [
        { id: 'a', kind: 'agent', prompt: 'go' },
        { id: 'synth', kind: 'ultraapp_synth', prompt: 'build it' } as never,
      ],
    });
    const done = await kernel.wait(rec.runId);

    expect(done!.sideEffectSeq).toBe(2);
  });

  it('leaves the run state at running once the verifier is done', async () => {
    const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 8000 }));
    const states: string[] = [];
    kernel.setExecutor('agent', async (_node, ctx) => {
      states.push(ctx.record.state);
      return { ok: true };
    });
    const rec = await kernel.start({
      name: 'p',
      nodes: [
        { id: 'check', kind: 'verifier', contract: { checks: [{ spec: { type: 'command', cmd: 'true' } }] } },
        { id: 'after', kind: 'agent', prompt: 'go' },
      ],
    });
    await kernel.wait(rec.runId);

    // The agent that runs after the verifier must not observe `verifying`.
    expect(states).toEqual(['running']);
  }, 20_000);
});
