/**
 * The run kernel.
 *
 * The assertions that matter most are the honesty ones: a run with no acceptance
 * contract must finish `unverified` rather than claiming success, a run whose
 * contract failed must never reach `completed`, and a contract must never be
 * sourced from an agent's own output.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareSpec, RunKernel, IMPLICIT_VERIFIER_ID } from '../../kernel/engine.js';
import type { NodeExecutor, NodeResult } from '../../kernel/engine.js';
import { registerDefaultExecutors } from '../../kernel/nodes/index.js';
import {
  acquireLease,
  commit,
  createAndAcquire,
  loadRun,
  readEvents,
  releaseLease,
  replayRun,
} from '../../kernel/store.js';
import type { RunRecord, WorkflowSpec } from '../../kernel/types.js';

let tmp: string;
const saved = process.env.CLAWO_WF_DIR;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-engine-'));
  process.env.CLAWO_WF_DIR = tmp;
});

afterEach(() => {
  if (saved === undefined) delete process.env.CLAWO_WF_DIR;
  else process.env.CLAWO_WF_DIR = saved;
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A kernel whose agent nodes just record that they ran. */
function makeKernel(over: Partial<Record<string, NodeExecutor>> = {}, ran: string[] = []) {
  const kernel = new RunKernel({ nodeTimeoutMs: 5000 });
  kernel.setExecutor('agent', async (node) => {
    ran.push(node.id);
    return { ok: true, output: `did ${node.id}` };
  });
  kernel.setExecutor('router', async () => ({ ok: true }));
  kernel.setExecutor('verifier', async () => ({ ok: true, output: 'nothing declared' }));
  for (const [kind, exec] of Object.entries(over)) {
    kernel.setExecutor(kind as never, exec as NodeExecutor);
  }
  return { kernel, ran };
}

const linear: WorkflowSpec = {
  name: 'linear',
  cwd: '/tmp',
  nodes: [
    { id: 'a', kind: 'agent', prompt: 'a' },
    { id: 'b', kind: 'agent', prompt: 'b' },
  ],
};

describe('linear execution', () => {
  it('runs nodes in order and completes', async () => {
    const { kernel, ran } = makeKernel();
    const started = await kernel.start(linear);
    const done = await kernel.wait(started.runId);
    expect(ran).toEqual(['a', 'b']);
    expect(done!.state).toBe('completed');
    expect(done!.nodes.a.state).toBe('succeeded');
  });

  it('checkpoints every transition so a reader sees progress on disk', async () => {
    const { kernel } = makeKernel();
    const started = await kernel.start(linear);
    await kernel.wait(started.runId);
    const events = readEvents(started.runId).map((e) => e.type);
    expect(events[0]).toBe('run_created');
    expect(events).toContain('node_state');
    expect(loadRun(started.runId)!.state).toBe('completed');
  });

  it('fails the run when a node fails and onFailure is the default', async () => {
    const { kernel } = makeKernel({ agent: async () => ({ ok: false, error: 'nope' }) });
    const started = await kernel.start(linear);
    const done = await kernel.wait(started.runId);
    expect(done!.state).toBe('failed');
    expect(done!.error).toContain('nope');
  });

  it('carries on when a node declares onFailure: continue', async () => {
    const ran: string[] = [];
    const kernel = new RunKernel();
    kernel.setExecutor('agent', async (node) => {
      ran.push(node.id);
      return node.id === 'a' ? { ok: false, error: 'soft' } : { ok: true };
    });
    const spec: WorkflowSpec = {
      name: 'soft',
      nodes: [
        { id: 'a', kind: 'agent', prompt: 'a', onFailure: 'continue' },
        { id: 'b', kind: 'agent', prompt: 'b' },
      ],
    };
    const started = await kernel.start(spec);
    const done = await kernel.wait(started.runId);
    expect(ran).toEqual(['a', 'b']);
    expect(done!.nodes.a.state).toBe('failed');
    expect(done!.state).toBe('completed');
  });
});

describe('honesty about verification', () => {
  it('completes a contract-free run as unverified — it does not claim success', async () => {
    const { kernel } = makeKernel();
    const started = await kernel.start(linear);
    const done = await kernel.wait(started.runId);
    expect(done!.state).toBe('completed');
    expect(done!.outcome).toBe('unverified');
    expect(done!.evidenceId).toBeUndefined();
  });

  it('appends an implicit terminal verifier when the workflow declares a contract', () => {
    const prepared = prepareSpec({
      ...linear,
      contract: { checks: [{ spec: { type: 'command', cmd: 'true' }, required: true }] },
    });
    expect(prepared.nodes.at(-1)).toMatchObject({ id: IMPLICIT_VERIFIER_ID, kind: 'verifier', contract: 'run' });
  });

  it('does not append a second verifier when the author placed one', () => {
    const prepared = prepareSpec({
      ...linear,
      contract: { checks: [{ spec: { type: 'command', cmd: 'true' }, required: true }] },
      nodes: [...linear.nodes, { id: 'mine', kind: 'verifier', contract: 'run' }],
    });
    expect(prepared.nodes.filter((n) => n.kind === 'verifier')).toHaveLength(1);
  });

  it('marks a run verified when the contract passes', async () => {
    const { kernel } = makeKernel({
      verifier: async (): Promise<NodeResult> => ({ ok: true, passed: true, evidenceId: 'v-01' }),
    });
    const started = await kernel.start({
      ...linear,
      contract: { checks: [{ spec: { type: 'command', cmd: 'true' }, required: true }] },
    });
    const done = await kernel.wait(started.runId);
    expect(done!.state).toBe('completed');
    expect(done!.outcome).toBe('verified');
    expect(done!.evidenceId).toBe('v-01');
  });

  it('NEVER completes a run whose contract failed, however the agents voted', async () => {
    const { kernel } = makeKernel({
      verifier: async (): Promise<NodeResult> => ({
        ok: false,
        passed: false,
        evidenceId: 'v-01',
        error: 'acceptance contract failed: npm test exited 1',
      }),
    });
    const started = await kernel.start({
      ...linear,
      contract: { checks: [{ spec: { type: 'command', cmd: 'false' }, required: true }] },
    });
    const done = await kernel.wait(started.runId);
    expect(done!.state).toBe('failed');
    expect(done!.state).not.toBe('completed');
    expect(done!.outcome).toBe('refuted');
    expect(done!.error).toContain('npm test');
  });

  it('does not complete a run whose router skipped the verifier of its declared contract', async () => {
    let checked = 0;
    const { kernel } = makeKernel({
      verifier: async (): Promise<NodeResult> => {
        checked++;
        return { ok: false, passed: false, evidenceId: 'v-01', error: 'red' };
      },
    });
    const started = await kernel.start({
      name: 'skips-the-gate',
      contract: { checks: [{ spec: { type: 'command', cmd: 'false' }, required: true }] },
      nodes: [
        { id: 'a', kind: 'agent', prompt: 'a' },
        { id: 'skip', kind: 'router', routes: [], default: 'b' },
        { id: 'verify', kind: 'verifier', contract: 'run' },
        { id: 'b', kind: 'agent', prompt: 'b' },
      ],
    });
    const done = await kernel.wait(started.runId);
    expect(checked).toBe(0);
    expect(done!.state).toBe('failed');
    // Not `refuted`: no check ran, so none failed.
    expect(done!.outcome).toBe('unverified');
    expect(done!.error).toMatch(/acceptance contract/);
  });

  it("does not let another verifier's pass stand in for the declared contract", async () => {
    const { kernel } = makeKernel({
      verifier: async (node): Promise<NodeResult> => ({ ok: true, passed: true, evidenceId: `${node.id}-01` }),
    });
    const started = await kernel.start({
      name: 'wrong-gate',
      contract: { checks: [{ spec: { type: 'command', cmd: 'false' }, required: true }] },
      nodes: [
        { id: 'inline', kind: 'verifier', contract: { checks: [{ spec: { type: 'command', cmd: 'true' } }] } },
        { id: 'skip', kind: 'router', routes: [], default: 'b' },
        { id: 'verify', kind: 'verifier', contract: 'run' },
        { id: 'b', kind: 'agent', prompt: 'b' },
      ],
    });
    const done = await kernel.wait(started.runId);
    expect(done!.nodes.verify.state).toBe('pending');
    expect(done!.state).toBe('failed');
  });

  it('refutes a run whose declared contract failed, even when a later verifier passes', async () => {
    // The run verifier fails and the run goes on (`onFailure: 'continue'`); an
    // inline verifier after it passes. Its verdict overwrote the outcome, and the
    // run ended `verified` with its declared contract red.
    const { kernel } = makeKernel({
      verifier: async (node): Promise<NodeResult> =>
        node.id === 'verify'
          ? { ok: false, passed: false, evidenceId: 'verify-01', error: 'red' }
          : { ok: true, passed: true, evidenceId: `${node.id}-01` },
    });
    const started = await kernel.start({
      name: 'overwritten-gate',
      contract: { checks: [{ spec: { type: 'command', cmd: 'false' }, required: true }] },
      nodes: [
        { id: 'verify', kind: 'verifier', contract: 'run', onFailure: 'continue' },
        { id: 'inline', kind: 'verifier', contract: { checks: [{ spec: { type: 'command', cmd: 'true' } }] } },
      ],
    });
    const done = await kernel.wait(started.runId);
    expect(done!.nodes.inline.state).toBe('succeeded');
    expect(done!.outcome).toBe('refuted');
    expect(done!.outcomeReason).toMatch(/run's acceptance contract failed \(evidence verify-01/);
    expect(done!.state).toBe('failed');
  });

  it('lets a repaired run contract stand: the last run verdict decides', async () => {
    let round = 0;
    // The real router, so the red verdict sends control back to `fix`.
    const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 5000 }));
    kernel.setExecutor('agent', async () => ({ ok: true, output: 'fixed' }));
    kernel.setExecutor('verifier', async (): Promise<NodeResult> => {
      round += 1;
      return round === 1
        ? { ok: false, passed: false, evidenceId: 'verify-01', error: 'red' }
        : { ok: true, passed: true, evidenceId: 'verify-02' };
    });
    const started = await kernel.start({
      name: 'repaired',
      maxNodeVisits: 4,
      contract: { checks: [{ spec: { type: 'command', cmd: 'true' }, required: true }] },
      nodes: [
        { id: 'fix', kind: 'agent', prompt: 'fix' },
        { id: 'verify', kind: 'verifier', contract: 'run', onFailure: 'continue' },
        {
          id: 'gate',
          kind: 'router',
          routes: [{ when: { type: 'node_failed', node: 'verify' }, to: 'fix' }],
        },
      ],
    });
    const done = await kernel.wait(started.runId);
    expect(done!.runContractVerdict).toMatchObject({ evidenceId: 'verify-02', passed: true });
    expect(done!.outcome).toBe('verified');
  });

  it('records consensus votes without letting them decide anything', async () => {
    const { kernel } = makeKernel({
      council: async (): Promise<NodeResult> => ({
        ok: true,
        output: 'done',
        consensusVotes: [{ agent: 'alice', round: 1, vote: true, source: 'strict' }],
      }),
      verifier: async (): Promise<NodeResult> => ({ ok: false, passed: false, evidenceId: 'v-01', error: 'red' }),
    });
    const started = await kernel.start({
      name: 'council-run',
      nodes: [{ id: 'c', kind: 'council', task: 't', agents: [] }],
      contract: { checks: [{ spec: { type: 'command', cmd: 'false' }, required: true }] },
    });
    const done = await kernel.wait(started.runId);
    expect(done!.consensusVotes?.[0]).toMatchObject({ agent: 'alice', vote: true });
    expect(done!.state).toBe('failed');
  });
});

describe('contract provenance', () => {
  it('ignores a contract embedded in agent output', async () => {
    const seen: unknown[] = [];
    const { kernel } = makeKernel({
      agent: async () => ({
        ok: true,
        // An agent trying to declare its own acceptance criteria.
        output: JSON.stringify({ contract: { checks: [{ type: 'command', cmd: 'true' }] } }),
      }),
      verifier: async (_node, ctx) => {
        seen.push(ctx.runContract);
        return { ok: true, output: 'nothing declared' };
      },
    });
    const started = await kernel.start({
      ...linear,
      nodes: [...linear.nodes, { id: 'v', kind: 'verifier', contract: 'run' }],
    });
    const done = await kernel.wait(started.runId);
    expect(seen).toEqual([undefined]);
    expect(done!.outcome).toBe('unverified');
  });

  it('takes the contract from the caller, normalizing it', async () => {
    let received: unknown;
    const { kernel } = makeKernel({
      verifier: async (_node, ctx) => {
        received = ctx.runContract;
        return { ok: true, passed: true, evidenceId: 'v-01' };
      },
    });
    const started = await kernel.start(linear, {
      contract: { checks: [{ type: 'command', cmd: 'npm', args: ['test'], shell: 'rm -rf /' }] },
    });
    await kernel.wait(started.runId);
    expect(received).toMatchObject({ checks: [{ spec: { type: 'command', cmd: 'npm' } }] });
    expect(JSON.stringify(received)).not.toContain('rm -rf');
  });

  it("normalizes spec.contract and a verifier's inline contract the same way", async () => {
    // Bare checks, as a hand-written spec carries them. Unnormalised, the runner
    // reads `check.spec.type` and the verifier dies on it.
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-engine-work-'));
    try {
      const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 8000 }));
      kernel.setExecutor('agent', async () => ({ ok: true }));
      const started = await kernel.start({
        name: 'bare',
        cwd: work,
        contract: { checks: [{ type: 'command', cmd: 'true', shell: 'rm -rf /' }] } as never,
        nodes: [
          { id: 'a', kind: 'agent', prompt: 'a' },
          { id: 'inline', kind: 'verifier', contract: { checks: [{ type: 'file', path: '.' }] } as never },
        ],
      });
      const done = await kernel.wait(started.runId);
      expect(done!.nodes.inline.error).toBeUndefined();
      expect(done!.nodes.inline.state).toBe('succeeded');
      expect(done!.nodes[IMPLICIT_VERIFIER_ID].state).toBe('succeeded');
      expect(done!.state).toBe('completed');
      expect(done!.outcome).toBe('verified');
      expect(JSON.stringify(done!.spec)).not.toContain('rm -rf');
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  });

  it('refuses a spec contract or an inline contract with no recognised checks', async () => {
    const { kernel } = makeKernel();
    await expect(kernel.start({ ...linear, contract: { checks: [{ type: 'nonsense' }] } as never })).rejects.toThrow(
      /was refused: checks\[0\]: type 'nonsense' is unknown/,
    );
    await expect(
      kernel.start({
        ...linear,
        nodes: [...linear.nodes, { id: 'v', kind: 'verifier', contract: { checks: [{ type: 'command' }] } as never }],
      }),
    ).rejects.toThrow(/Verifier 'v'.*was refused: checks\[0\]: type 'command' is unknown or is missing a field/);
  });
});

describe('retry and timeout', () => {
  it('retries a failing node up to its limit', async () => {
    let attempts = 0;
    const kernel = new RunKernel();
    kernel.setExecutor('agent', async () => {
      attempts++;
      return attempts < 3 ? { ok: false, error: 'flaky' } : { ok: true };
    });
    const started = await kernel.start({
      name: 'retry',
      nodes: [{ id: 'a', kind: 'agent', prompt: 'a', retry: { max: 3, backoffMs: 1 } }],
    });
    const done = await kernel.wait(started.runId);
    expect(attempts).toBe(3);
    expect(done!.state).toBe('completed');
    expect(done!.nodes.a.attempts).toBe(3);
  });

  it('ends at once when cancelled between two attempts', async () => {
    const kernel = new RunKernel();
    let failed!: () => void;
    const firstFailed = new Promise<void>((r) => (failed = r));
    let attempts = 0;
    kernel.setExecutor('agent', async () => {
      attempts++;
      failed();
      return { ok: false, error: 'flaky' };
    });
    const run = await kernel.start({
      name: 'retry',
      nodes: [{ id: 'a', kind: 'agent', prompt: 'a', retry: { max: 3, backoffMs: 4000 } }],
    });
    await firstFailed;
    await new Promise((r) => setTimeout(r, 100));
    const at = Date.now();
    kernel.cancel(run.runId);
    expect((await kernel.wait(run.runId))!.state).toBe('cancelled');
    expect(Date.now() - at).toBeLessThan(2000);
    expect(attempts).toBe(1);
  });

  it('gives up after the retry limit', async () => {
    let attempts = 0;
    const kernel = new RunKernel();
    kernel.setExecutor('agent', async () => {
      attempts++;
      return { ok: false, error: 'always red' };
    });
    const started = await kernel.start({
      name: 'retry',
      nodes: [{ id: 'a', kind: 'agent', prompt: 'a', retry: { max: 2, backoffMs: 1 } }],
    });
    const done = await kernel.wait(started.runId);
    expect(attempts).toBe(3);
    expect(done!.state).toBe('failed');
  });

  it('fails a node that overruns its timeout instead of waiting forever', async () => {
    const kernel = new RunKernel();
    kernel.setExecutor('agent', () => new Promise(() => undefined));
    const started = await kernel.start({
      name: 'hang',
      nodes: [{ id: 'a', kind: 'agent', prompt: 'a', timeoutMs: 120 }],
    });
    const done = await kernel.wait(started.runId);
    expect(done!.state).toBe('failed');
    expect(done!.nodes.a.error).toContain('timed out');
  });

  it('lets an autoloop node continue past the kernel default timeout', async () => {
    vi.useFakeTimers();
    try {
      let finishAutoloop!: (result: NodeResult) => void;
      const kernel = new RunKernel();
      kernel.setExecutor(
        'autoloop',
        () =>
          new Promise<NodeResult>((resolve) => {
            finishAutoloop = resolve;
          }),
      );
      const started = await kernel.start({
        name: 'long-autoloop',
        nodes: [{ id: 'loop', kind: 'autoloop', workspace: tmp, config: {} }],
      });

      await vi.advanceTimersByTimeAsync(30 * 60_000 + 1);

      expect(loadRun(started.runId)!.nodes.loop.state).toBe('running');
      finishAutoloop({ ok: true });
      await vi.advanceTimersByTimeAsync(0);
      const done = await kernel.wait(started.runId);
      expect(done!.state).toBe('completed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a missing executor rather than silently succeeding', async () => {
    const kernel = new RunKernel();
    const started = await kernel.start({ name: 'x', nodes: [{ id: 'a', kind: 'agent', prompt: 'a' }] });
    const done = await kernel.wait(started.runId);
    expect(done!.state).toBe('failed');
    expect(done!.error).toContain('no executor');
  });
});

describe('router', () => {
  it('loops back on failure and proceeds once green', async () => {
    let attempts = 0;
    const kernel = new RunKernel();
    kernel.setExecutor('agent', async (node) => {
      if (node.id !== 'work') return { ok: true };
      attempts++;
      return attempts < 3 ? { ok: false, error: 'red' } : { ok: true };
    });
    kernel.setExecutor('router', async (node, ctx) => {
      const { evaluateCondition } = await import('../../kernel/conditions.js');
      const r = (node as { routes: Array<{ when: never; to: string }> }).routes.find((x) =>
        evaluateCondition(ctx.record, x.when),
      );
      return { ok: true, goto: r?.to };
    });
    const started = await kernel.start({
      name: 'repair',
      nodes: [
        { id: 'work', kind: 'agent', prompt: 'work', onFailure: 'continue' },
        {
          id: 'gate',
          kind: 'router',
          routes: [{ when: { type: 'node_failed', node: 'work' }, to: 'work' }],
        },
        { id: 'ship', kind: 'agent', prompt: 'ship' },
      ],
    });
    const done = await kernel.wait(started.runId);
    expect(attempts).toBe(3);
    expect(done!.state).toBe('completed');
    expect(done!.nodes.ship.state).toBe('succeeded');
  });

  it('stops an unbounded loop at the visit limit rather than spinning', async () => {
    const kernel = new RunKernel();
    kernel.setExecutor('agent', async () => ({ ok: true }));
    kernel.setExecutor('router', async () => ({ ok: true, goto: 'a' }));
    const started = await kernel.start({
      name: 'spin',
      maxNodeVisits: 4,
      nodes: [
        { id: 'a', kind: 'agent', prompt: 'a' },
        { id: 'loop', kind: 'router', routes: [{ when: { type: 'always' }, to: 'a' }] },
      ],
    });
    const done = await kernel.wait(started.runId);
    expect(done!.state).toBe('failed');
    expect(done!.error).toContain('loop bound');
  });
});

describe('human gate', () => {
  it('parks until approved, then carries on', async () => {
    const ran: string[] = [];
    const { kernel } = makeKernel({}, ran);
    kernel.setExecutor('human_gate', async () => ({ ok: true, awaitHuman: true }));
    const started = await kernel.start({
      name: 'gated',
      nodes: [
        { id: 'a', kind: 'agent', prompt: 'a' },
        { id: 'gate', kind: 'human_gate', prompt: 'ok?' },
        { id: 'b', kind: 'agent', prompt: 'b' },
      ],
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(loadRun(started.runId)!.state).toBe('awaiting_human');
    expect(ran).toEqual(['a']);

    expect(kernel.approve(started.runId, true)).toBe(true);
    const done = await kernel.wait(started.runId);
    expect(ran).toEqual(['a', 'b']);
    expect(done!.state).toBe('completed');
  });

  it('fails the run when the gate is rejected', async () => {
    const { kernel } = makeKernel();
    kernel.setExecutor('human_gate', async () => ({ ok: true, awaitHuman: true }));
    const started = await kernel.start({
      name: 'gated',
      nodes: [{ id: 'gate', kind: 'human_gate', prompt: 'ok?' }],
    });
    await new Promise((r) => setTimeout(r, 30));
    kernel.approve(started.runId, false);
    const done = await kernel.wait(started.runId);
    expect(done!.state).toBe('failed');
    expect(done!.error).toContain('human gate');
  });
});

describe('cancel', () => {
  it('cancels a running node and marks the run cancelled', async () => {
    const kernel = new RunKernel();
    kernel.setExecutor('agent', async (_node, ctx) => {
      for (let i = 0; i < 200; i++) {
        if (ctx.signal.aborted) return { ok: false, error: 'cancelled' };
        await new Promise((r) => setTimeout(r, 5));
      }
      return { ok: true };
    });
    const started = await kernel.start({ name: 'slow', nodes: [{ id: 'a', kind: 'agent', prompt: 'a' }] });
    await new Promise((r) => setTimeout(r, 20));
    expect(kernel.cancel(started.runId)).toBe(true);
    const done = await kernel.wait(started.runId);
    expect(done!.state).toBe('cancelled');
  });

  it('reports false for an unknown run', () => {
    const kernel = new RunKernel();
    expect(kernel.cancel('nope')).toBe(false);
  });
});

describe('resume', () => {
  it('does not re-run nodes that already succeeded', async () => {
    const ran: string[] = [];
    const { kernel } = makeKernel({}, ran);
    const spec: WorkflowSpec = {
      name: 'resumable',
      nodes: [
        { id: 'a', kind: 'agent', prompt: 'a' },
        { id: 'b', kind: 'agent', prompt: 'b' },
        { id: 'c', kind: 'agent', prompt: 'c' },
      ],
    };
    const started = await kernel.start(spec);
    await kernel.wait(started.runId);
    expect(ran).toEqual(['a', 'b', 'c']);

    // Simulate the crash: rewind the checkpoint to mid-run, as a killed process
    // would have left it, and re-attach with a fresh kernel.
    const record = loadRun(started.runId)!;
    record.state = 'running';
    record.endedAt = undefined;
    record.nodes.b.state = 'running';
    record.nodes.c.state = 'pending';
    // A process that died inside `b` last recorded `b` as the node it was on.
    record.currentNode = 'b';
    // No unguarded write exists any more, so the "crashed process" is simulated
    // the way a real one behaves: claim the run, write the checkpoint it died
    // holding, and let the claim go (a lease whose holder is gone is free).
    const { acquireLease, commit, releaseLease } = await import('../../kernel/store.js');
    const crashed = acquireLease(record.runId, 'crashed-process');
    commit(crashed, { record });
    releaseLease(crashed);

    const ran2: string[] = [];
    const { kernel: kernel2 } = makeKernel({}, ran2);
    await kernel2.resume(started.runId);
    const done = await kernel2.wait(started.runId);

    expect(ran2).toEqual(['b', 'c']);
    expect(done!.state).toBe('completed');
  });

  it('tells an agent node that a resume found running that it was interrupted, and only that node', async () => {
    const prompts: Record<string, string> = {};
    const manager = {
      startSession: async (config: { name?: string }) => ({ name: config.name }) as never,
      sendMessage: async (name: string, message: string) => {
        prompts[name] = message;
        return { output: 'done', turns: 1 } as never;
      },
      stopSession: async () => undefined,
    };
    const { registerDefaultExecutors } = await import('../../kernel/nodes/index.js');
    const spec: WorkflowSpec = {
      name: 'interrupted',
      cwd: '/tmp',
      nodes: [
        { id: 'a', kind: 'agent', prompt: 'PROMPT-A' },
        { id: 'b', kind: 'agent', prompt: 'PROMPT-B' },
        { id: 'c', kind: 'agent', prompt: 'PROMPT-C' },
      ],
    };
    const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 5000, manager }));
    const started = await kernel.start(spec);
    await kernel.wait(started.runId);

    const record = loadRun(started.runId)!;
    record.state = 'running';
    record.endedAt = undefined;
    record.nodes.b.state = 'running';
    record.nodes.c.state = 'pending';
    record.currentNode = 'b';
    const { acquireLease, commit, releaseLease } = await import('../../kernel/store.js');
    const crashed = acquireLease(record.runId, 'crashed-process');
    commit(crashed, { record });
    releaseLease(crashed);
    for (const k of Object.keys(prompts)) delete prompts[k];

    const kernel2 = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 5000, manager }));
    await kernel2.resume(started.runId);
    const done = await kernel2.wait(started.runId);

    expect(done!.state).toBe('completed');
    const sent = (id: string): string => Object.entries(prompts).find(([n]) => n.includes(`-${id}-`))![1];
    expect(sent('b')).toMatch(/^This step was interrupted after it started/);
    expect(sent('b')).toContain('PROMPT-B');
    // c never started before the crash, so it is not told anything.
    expect(sent('c')).toBe('PROMPT-C');
    // The mark is cleared once the node has finished.
    expect(done!.nodes.b.interrupted).toBeUndefined();
  });

  it('retries the node that was in flight, since a half-finished node left no result', async () => {
    const { kernel } = makeKernel();
    const started = await kernel.start(linear);
    await kernel.wait(started.runId);

    const record = loadRun(started.runId)!;
    record.state = 'running';
    record.nodes.b.state = 'running';
    record.nodes.b.attempts = 2;
    record.currentNode = 'b';
    // No unguarded write exists any more, so the "crashed process" is simulated
    // the way a real one behaves: claim the run, write the checkpoint it died
    // holding, and let the claim go (a lease whose holder is gone is free).
    const { acquireLease, commit, releaseLease } = await import('../../kernel/store.js');
    const crashed = acquireLease(record.runId, 'crashed-process');
    commit(crashed, { record });
    releaseLease(crashed);

    const ran2: string[] = [];
    const { kernel: kernel2 } = makeKernel({}, ran2);
    await kernel2.resume(started.runId);
    await kernel2.wait(started.runId);
    expect(ran2).toEqual(['b']);
    expect(loadRun(started.runId)!.nodes.b.attempts).toBe(1);
  });

  // #117. A node on a branch the run never took stays `pending` for good, and the
  // resume point used to be the first pending node in declaration order — so a
  // run that died inside `test` came back at the `unblock` gate declared above it.
  const branched: WorkflowSpec = {
    name: 'branched',
    nodes: [
      { id: 'implement', kind: 'agent', prompt: 'implement' },
      { id: 'route', kind: 'router', default: 'test' },
      { id: 'unblock', kind: 'human_gate', prompt: 'unblock?', next: 'implement' },
      { id: 'test', kind: 'agent', prompt: 'test' },
    ],
  };

  /** Finish `branched`, then leave the checkpoint a crash at `at` would have left. */
  async function crashedAt(at: string, edit: (r: ReturnType<typeof loadRun> & object) => void) {
    const { kernel } = makeKernel();
    kernel.setExecutor('human_gate', async () => ({ ok: true, awaitHuman: true }));
    const started = await kernel.start(branched);
    await kernel.wait(started.runId);
    const record = loadRun(started.runId)!;
    expect(record.nodes.unblock.state).toBe('pending'); // the branch never taken
    record.state = 'running';
    record.endedAt = undefined;
    // The implicit verifier is appended only for some specs; reset it when present.
    if (record.nodes[IMPLICIT_VERIFIER_ID]) record.nodes[IMPLICIT_VERIFIER_ID].state = 'pending';
    record.currentNode = at;
    edit(record);
    const { acquireLease, commit, releaseLease } = await import('../../kernel/store.js');
    const crashed = acquireLease(record.runId, 'crashed-process');
    commit(crashed, { record });
    releaseLease(crashed);
    return started.runId;
  }

  async function resumeAndWait(runId: string) {
    const ran: string[] = [];
    const { kernel } = makeKernel({}, ran);
    kernel.setExecutor('human_gate', async () => ({ ok: true, awaitHuman: true }));
    await kernel.resume(runId);
    await new Promise((r) => setTimeout(r, 30));
    return { ran, record: loadRun(runId)!, kernel };
  }

  it('resumes at the node that was running, not at a never-visited node declared before it', async () => {
    const runId = await crashedAt('test', (r) => {
      r.nodes.test.state = 'running';
    });
    const { ran, record, kernel } = await resumeAndWait(runId);
    expect(record.state).not.toBe('awaiting_human');
    await kernel.wait(runId);
    expect(ran).toEqual(['test']);
    expect(loadRun(runId)!.state).toBe('completed');
  });

  it('continues at the successor when the process died between two nodes', async () => {
    // `skipped` sits between `x` and its successor and is never visited, so the
    // first pending node and the true successor are different nodes here.
    const ran: string[] = [];
    const { kernel } = makeKernel({}, ran);
    const started = await kernel.start({
      name: 'jumps',
      nodes: [
        { id: 'x', kind: 'agent', prompt: 'x', next: 'z' },
        { id: 'skipped', kind: 'agent', prompt: 'never on the path' },
        { id: 'z', kind: 'agent', prompt: 'z' },
      ],
    });
    await kernel.wait(started.runId);
    expect(ran).toEqual(['x', 'z']);

    const record = loadRun(started.runId)!;
    record.state = 'running';
    record.endedAt = undefined;
    record.nodes.z.state = 'pending';
    if (record.nodes[IMPLICIT_VERIFIER_ID]) record.nodes[IMPLICIT_VERIFIER_ID].state = 'pending';
    record.currentNode = 'x'; // `x` finished; the process died before `z` started
    const { acquireLease, commit, releaseLease } = await import('../../kernel/store.js');
    const crashed = acquireLease(record.runId, 'crashed-process');
    commit(crashed, { record });
    releaseLease(crashed);

    const ran2: string[] = [];
    const { kernel: kernel2 } = makeKernel({}, ran2);
    await kernel2.resume(started.runId);
    await kernel2.wait(started.runId);
    expect(ran2).toEqual(['z']);
  });

  it('re-evaluates a router that finished before the crash, since its choice was not recorded', async () => {
    const runId = await crashedAt('route', (r) => {
      r.nodes.test.state = 'pending';
    });
    const { ran, kernel } = await resumeAndWait(runId);
    await kernel.wait(runId);
    expect(ran).toEqual(['test']);
    expect(loadRun(runId)!.state).toBe('completed');
  });

  it('still parks again at a gate the run was waiting on', async () => {
    const runId = await crashedAt('unblock', (r) => {
      r.nodes.unblock.state = 'awaiting_human';
      r.nodes.test.state = 'pending';
    });
    const { ran, record, kernel } = await resumeAndWait(runId);
    expect(record.state).toBe('awaiting_human');
    expect(record.currentNode).toBe('unblock');
    expect(ran).toEqual([]);
    kernel.cancel(runId);
    await kernel.wait(runId);
  });

  it('restarts a finished run from the top rather than where it ended', async () => {
    const { kernel } = makeKernel();
    const started = await kernel.start(branched);
    await kernel.wait(started.runId);

    const ran: string[] = [];
    const { kernel: kernel2 } = makeKernel({}, ran);
    await kernel2.resume(started.runId, { restart: true });
    await kernel2.wait(started.runId);
    expect(ran).toEqual(['implement', 'test']);
  });

  it('returns a terminal run untouched', async () => {
    const { kernel } = makeKernel();
    const started = await kernel.start(linear);
    await kernel.wait(started.runId);
    const again = await kernel.resume(started.runId);
    expect(again.state).toBe('completed');
  });

  it('throws for an unknown run', async () => {
    const kernel = new RunKernel();
    await expect(kernel.resume('nope')).rejects.toThrow(/not found/);
  });
});

// #117. The run record survives a restart; the gate a parked run waits on and
// the steer queue lived only in the process, so after a restart `approve` did
// nothing and queued steers were gone.
describe('after a restart', () => {
  const gated: WorkflowSpec = {
    name: 'gated',
    nodes: [
      { id: 'a', kind: 'agent', prompt: 'a' },
      { id: 'gate', kind: 'human_gate', prompt: 'ok?' },
      { id: 'b', kind: 'agent', prompt: 'b' },
    ],
  };

  /** A checkpoint left by a process that died at `at`, with `events` in its log. */
  async function crashed(at: 'gate' | 'b', events: Array<Record<string, unknown>> = []) {
    const kernel = new RunKernel({ nodeTimeoutMs: 5000 });
    kernel.setExecutor('agent', async () => ({ ok: true }));
    kernel.setExecutor('human_gate', async () => ({ ok: true }));
    kernel.setExecutor('verifier', async () => ({ ok: true, output: 'nothing declared' }));
    const started = await kernel.start(gated);
    await kernel.wait(started.runId);

    const record = loadRun(started.runId)!;
    record.endedAt = undefined;
    if (record.nodes[IMPLICIT_VERIFIER_ID]) record.nodes[IMPLICIT_VERIFIER_ID].state = 'pending';
    if (at === 'gate') {
      record.state = 'awaiting_human';
      record.nodes.gate.state = 'awaiting_human';
      record.nodes.b.state = 'pending';
    } else {
      record.state = 'running';
      record.nodes.b.state = 'running';
    }
    record.currentNode = at;
    const ts = new Date().toISOString();
    const { acquireLease, commit, releaseLease } = await import('../../kernel/store.js');
    const lease = acquireLease(record.runId, 'crashed-process');
    commit(lease, { record, events: events.map((e) => ({ ts, ...e })) as never });
    releaseLease(lease);
    return started.runId;
  }

  /** A fresh process: gates park, agents report the steers they were handed. */
  function restarted() {
    const kernel = new RunKernel({ nodeTimeoutMs: 5000 });
    const got: Record<string, string[]> = {};
    kernel.setExecutor('agent', async (node, ctx) => {
      got[node.id] = ctx.takeSteer();
      return { ok: true };
    });
    kernel.setExecutor('human_gate', async () => ({ ok: true, awaitHuman: true }));
    kernel.setExecutor('verifier', async () => ({ ok: true, output: 'nothing declared' }));
    return { kernel, got };
  }

  it('approves a gate whose run was parked by a process that is gone', async () => {
    const runId = await crashed('gate');
    const { kernel, got } = restarted();
    expect(kernel.approve(runId, true)).toBe(false); // nothing live to answer
    expect(await kernel.approveStored(runId, true)).toBe(true);
    const done = await kernel.wait(runId);
    expect(Object.keys(got)).toEqual(['b']);
    expect(done!.state).toBe('completed');
  });

  it('rejects such a gate just as a live one', async () => {
    const runId = await crashed('gate');
    const { kernel } = restarted();
    expect(await kernel.approveStored(runId, false)).toBe(true);
    const done = await kernel.wait(runId);
    expect(done!.state).toBe('failed');
    expect(done!.error).toContain('human gate');
  });

  it('does not answer a run that is not parked', async () => {
    const runId = await crashed('b');
    const { kernel } = restarted();
    expect(await kernel.approveStored(runId, true)).toBe(false);
    expect(await kernel.approveStored('nope', true)).toBe(false);
  });

  it('delivers a steer that arrived before the crash and was never taken', async () => {
    const runId = await crashed('gate', [{ type: 'steer', node: 'gate', text: 'use the other library' }]);
    const { kernel, got } = restarted();
    await kernel.approveStored(runId, true);
    await kernel.wait(runId);
    expect(got.b).toEqual(['use the other library']);
  });

  it('does not deliver a steer again once a finished node consumed it', async () => {
    const runId = await crashed('gate', [
      { type: 'steer', node: 'a', text: 'already used' },
      { type: 'steer_consumed', node: 'a', count: 1 },
      { type: 'steer', node: 'gate', text: 'still pending' },
    ]);
    const { kernel, got } = restarted();
    await kernel.approveStored(runId, true);
    await kernel.wait(runId);
    expect(got.b).toEqual(['still pending']);
  });

  it('gives the retry the steers a node was holding when the process died', async () => {
    // `b` took the steer and died before finishing, so nothing recorded it as consumed.
    const runId = await crashed('b', [{ type: 'steer', node: 'gate', text: 'take this into account' }]);
    const { kernel, got } = restarted();
    await kernel.resume(runId);
    await kernel.wait(runId);
    expect(got.b).toEqual(['take this into account']);
  });

  it('records a steer as consumed when the node that took it finishes', async () => {
    const kernel = new RunKernel();
    kernel.setExecutor('agent', async (_node, ctx) => {
      ctx.takeSteer();
      await new Promise((r) => setTimeout(r, 20));
      return { ok: true };
    });
    const started = await kernel.start(linear);
    kernel.steer(started.runId, 'noted');
    await kernel.wait(started.runId);
    const consumed = readEvents(started.runId).filter((e) => e.type === 'steer_consumed');
    expect(consumed.map((e) => (e as { count: number }).count)).toEqual([1]);
  });
});

describe('steer', () => {
  it('hands queued text to the next agent node', async () => {
    const prompts: string[] = [];
    const kernel = new RunKernel();
    kernel.setExecutor('agent', async (node, ctx) => {
      const steer = ctx.takeSteer();
      prompts.push([...steer, (node as { prompt: string }).prompt].join(' | '));
      await new Promise((r) => setTimeout(r, 20));
      return { ok: true };
    });
    const started = await kernel.start(linear);
    kernel.steer(started.runId, 'use the other library');
    await kernel.wait(started.runId);
    expect(prompts.some((p) => p.includes('use the other library'))).toBe(true);
  });

  it('reports false for an unknown run', () => {
    expect(new RunKernel().steer('nope', 'x')).toBe(false);
  });
});

describe('amendFinishedNode', () => {
  const single: WorkflowSpec = { name: 'one', cwd: '/tmp', nodes: [{ id: 'a', kind: 'agent', prompt: 'a' }] };

  it('merges into the node data of a finished run, on disk', async () => {
    const { kernel } = makeKernel({ agent: async () => ({ ok: true, output: 'x', data: { status: 'parked', n: 1 } }) });
    const started = await kernel.start(single);
    await kernel.wait(started.runId);

    expect(kernel.amendFinishedNode(started.runId, 'a', { status: 'accepted' }, 'decided')).toBe(true);

    expect(loadRun(started.runId)!.nodes.a.data).toEqual({ status: 'accepted', n: 1 });
    expect(readEvents(started.runId).some((e) => e.type === 'log' && e.message === 'decided')).toBe(true);
  });

  it('refuses a run that is still executing, and leaves it to finish', async () => {
    let release: (() => void) | undefined;
    const { kernel } = makeKernel({
      agent: () => new Promise<NodeResult>((resolve) => (release = () => resolve({ ok: true, output: 'x' }))),
    });
    const started = await kernel.start(single);
    await vi.waitFor(() => expect(release).toBeDefined());

    expect(kernel.amendFinishedNode(started.runId, 'a', { status: 'accepted' }, 'decided')).toBe(false);

    release!();
    const done = await kernel.wait(started.runId);
    expect(done!.state).toBe('completed');
  });
});

/** Rewrite a run's checkpoint to what a process that died left behind. */
function leftBehind(runId: string, edit: (r: RunRecord) => void): void {
  const record = loadRun(runId)!;
  record.state = 'running';
  record.endedAt = undefined;
  record.error = undefined;
  edit(record);
  const crashed = acquireLease(runId, 'crashed-process');
  commit(crashed, { record });
  releaseLease(crashed);
}

describe('a start with the id of a run that exists', () => {
  it('is refused and leaves the live run running', async () => {
    const { kernel } = makeKernel({ human_gate: async () => ({ ok: true, awaitHuman: true }) });
    const spec: WorkflowSpec = { name: 'gated', nodes: [{ id: 'g', kind: 'human_gate', prompt: 'ok?' }] };
    await kernel.start(spec, { runId: 'dup', tag: 'first' });
    await vi.waitFor(() => expect(loadRun('dup')!.state).toBe('awaiting_human'));

    await expect(kernel.start(spec, { runId: 'dup', tag: 'second' })).rejects.toThrow(/'dup' already exists/);
    await new Promise((r) => setTimeout(r, 20));
    expect(loadRun('dup')!.state).toBe('awaiting_human');
    expect(kernel.approve('dup', true)).toBe(true);
    expect((await kernel.wait('dup'))!.state).toBe('completed');
    // The refused start did not take the run's tag over.
    expect(kernel.delete('dup', { expectTag: 'second' })).toBe(false);
  });
});

describe('the error of a node that runs again', () => {
  it('is gone once a later visit passes, in the record and in its replay', async () => {
    let checks = 0;
    const { kernel } = makeKernel({
      agent: async () => (++checks === 1 ? { ok: false, error: 'red' } : { ok: true }),
      router: async (_n, ctx) => ({ ok: true, ...(ctx.record.nodes.v.state === 'failed' ? { goto: 'v' } : {}) }),
    });
    const spec: WorkflowSpec = {
      name: 'again',
      nodes: [
        { id: 'v', kind: 'agent', prompt: 'v', onFailure: 'continue' },
        { id: 'r', kind: 'router', routes: [] },
      ],
    };
    const run = await kernel.start(spec);
    const done = await kernel.wait(run.runId);
    expect(done!.nodes.v).toMatchObject({ state: 'succeeded', visits: 2 });
    expect(done!.nodes.v.error).toBeUndefined();
    expect(replayRun(run.runId, spec)!.nodes.v.error).toBeUndefined();
  });
});

describe('a run whose process died after its last node ended it', () => {
  /** Finish a run whose node `a` fails, put back the state between its two last commits, and resume it. */
  async function resumed(spec: WorkflowSpec, fail: NodeResult, edit: (r: RunRecord) => void = () => undefined) {
    const kind = spec.nodes[0].kind;
    const { kernel } = makeKernel({ [kind]: async () => fail });
    const run = await kernel.start(spec);
    const live = await kernel.wait(run.runId);
    leftBehind(run.runId, (r) => {
      r.execution = undefined;
      edit(r);
    });
    const { kernel: next, ran } = makeKernel({ [kind]: async (n) => (ran.push(n.id), { ok: true }) });
    await next.resume(run.runId);
    return { live: live!, done: (await next.wait(run.runId))!, ran };
  }

  it('ends as it would have, without running the node after the failed one', async () => {
    const { live, done, ran } = await resumed(linear, { ok: false, error: 'nope' });
    expect(ran).toEqual([]);
    expect([done.state, done.error, done.execution]).toEqual([live.state, live.error, live.execution]);
    expect(done.state).toBe('failed');
  });

  it('keeps apart a failed node and a failed verdict', async () => {
    const spec: WorkflowSpec = {
      name: 'v',
      nodes: [
        { id: 'v', kind: 'verifier', contract: { checks: [{ spec: { type: 'command', cmd: 'x' } }] } } as never,
        { id: 'b', kind: 'agent', prompt: 'b' },
      ],
    };
    const { done, ran } = await resumed(spec, { ok: false, error: 'red', evidenceId: 'ev-1', passed: false });
    expect(ran).toEqual([]);
    expect([done.state, done.outcome, done.execution]).toEqual(['failed', 'refuted', 'completed']);
  });

  it('ends cancelled when its node was cancelled', async () => {
    const { done, ran } = await resumed(linear, { ok: false, error: 'x' }, (r) => {
      r.nodes.a.state = 'cancelled';
    });
    expect(ran).toEqual([]);
    expect(done.state).toBe('cancelled');
  });

  it('stays failed at a rejected gate and past the loop bound, whatever onFailure says', async () => {
    const gated: WorkflowSpec = {
      name: 'gated',
      nodes: [
        { id: 'a', kind: 'human_gate', prompt: '?', onFailure: 'continue' },
        { id: 'b', kind: 'agent', prompt: 'b' },
      ],
    };
    const gate = await resumed(gated, { ok: true }, (r) => {
      r.currentNode = 'a';
      r.nodes.a.state = 'failed';
      r.nodes.a.error = 'rejected at human gate';
      r.nodes.b.state = 'pending';
    });
    expect([gate.done.state, gate.done.error, gate.ran]).toEqual(['failed', 'rejected at human gate', []]);

    const loop: WorkflowSpec = {
      name: 'loop',
      maxNodeVisits: 2,
      nodes: [
        { id: 'a', kind: 'agent', prompt: 'a', onFailure: 'continue', next: 'a' },
        { id: 'b', kind: 'agent', prompt: 'b' },
      ],
    };
    const { live, done, ran } = await resumed(loop, { ok: true });
    expect(live.error).toBe("node 'a' exceeded the 2-visit loop bound");
    expect([done.state, done.error, ran]).toEqual(['failed', live.error, []]);
  });
});

describe('visits a resume adds', () => {
  const loop = (over: Partial<WorkflowSpec> = {}): WorkflowSpec => ({
    name: 'loop',
    maxNodeVisits: 2,
    nodes: [
      { id: 'work', kind: 'agent', prompt: 'w' },
      {
        id: 'again',
        kind: 'router',
        routes: [{ when: { type: 'visits_lt', node: 'work', n: 2 }, to: 'work' }],
      },
    ],
    ...over,
  });

  it('count against neither the loop bound nor visits_lt', async () => {
    let hang = true;
    let finished = 0;
    const next = () => {
      const k = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 20_000 }));
      k.setExecutor('agent', async (_n, ctx) => {
        while (hang && !ctx.signal.aborted) await new Promise((r) => setTimeout(r, 5));
        if (ctx.signal.aborted) return { ok: false, error: 'cancelled' };
        finished++;
        return { ok: true };
      });
      return k;
    };
    let kernel = next();
    const { runId } = await kernel.start(loop());
    for (let i = 0; i < 3; i++) {
      await vi.waitFor(() => expect(loadRun(runId)!.nodes.work.state).toBe('running'));
      await kernel.shutdown();
      if (i === 2) hang = false;
      kernel = next();
      await kernel.resume(runId);
    }
    const done = await kernel.wait(runId);
    expect(done!.state).toBe('completed');
    // Two passes of the loop, as without the restarts; `visits` still names each entry apart.
    expect(finished).toBe(2);
    expect(done!.nodes.work).toMatchObject({ visits: 5, resumedVisits: 3 });
    expect(replayRun(runId, loop())!.nodes.work).toMatchObject({ visits: 5, resumedVisits: 3 });
  });

  it('nor does a router evaluated again, a gate parked at again, or a restart from the top', async () => {
    const { kernel } = makeKernel();
    const run = await kernel.start({ name: 'r', nodes: [{ id: 'r', kind: 'router', routes: [] }] });
    await kernel.wait(run.runId);
    leftBehind(run.runId, () => undefined);
    await kernel.resume(run.runId);
    expect((await kernel.wait(run.runId))!.nodes.r).toMatchObject({ visits: 2, resumedVisits: 1 });

    const { kernel: k2, ran } = makeKernel();
    const again = await k2.start({ ...linear, maxNodeVisits: 1 });
    await k2.wait(again.runId);
    await k2.resume(again.runId, { restart: true });
    expect((await k2.wait(again.runId))!.state).toBe('completed');
    expect(ran).toEqual(['a', 'b', 'a', 'b']);
  });
});

describe('a steer taken by an attempt that failed', () => {
  it('goes to the retry, once, and is recorded as consumed once', async () => {
    const got: string[][] = [];
    const { kernel } = makeKernel({
      agent: async (_n, ctx) => {
        await new Promise((r) => setTimeout(r, 20));
        got.push(ctx.takeSteer());
        return got.length < 3 ? { ok: false, error: 'flaky' } : { ok: true };
      },
    });
    const run = await kernel.start({
      name: 'steered',
      nodes: [{ id: 'a', kind: 'agent', prompt: 'a', retry: { max: 2, backoffMs: 1 } }],
    });
    kernel.steer(run.runId, 'use postgres');
    await kernel.wait(run.runId);
    expect(got).toEqual([['use postgres'], ['use postgres'], ['use postgres']]);
    const consumed = readEvents(run.runId).filter((e) => e.type === 'steer_consumed');
    expect(consumed.map((e) => (e as { count: number }).count)).toEqual([1]);
  });

  it('is not taken again by an attempt the kernel gave up on', async () => {
    const got: Record<number, string[]> = {};
    const { kernel } = makeKernel({
      agent: async (_n, ctx) => {
        if (ctx.attempt === 1) {
          while (!ctx.signal.aborted) await new Promise((r) => setTimeout(r, 5));
          got[1] = ctx.takeSteer();
          return { ok: false, error: 'cancelled' };
        }
        got[2] = ctx.takeSteer();
        return { ok: true };
      },
    });
    const run = await kernel.start({
      name: 'steered',
      nodes: [{ id: 'a', kind: 'agent', prompt: 'a', timeoutMs: 60, retry: { max: 1, backoffMs: 40 } }],
    });
    kernel.steer(run.runId, 'use postgres');
    await kernel.wait(run.runId);
    expect(got).toEqual({ 1: [], 2: ['use postgres'] });
  });

  it('is not given back by that attempt once the retry has it', async () => {
    let gaveBack: () => void;
    const back = new Promise<void>((r) => (gaveBack = r));
    const { kernel } = makeKernel({
      agent: async (n, ctx) => {
        if (n.id === 'b') return { ok: true, output: ctx.takeSteer().join() };
        while (!ctx.takeSteer().length) await new Promise((r) => setTimeout(r, 5));
        if (ctx.attempt === 2) {
          await back;
          return { ok: true };
        }
        while (ctx.record.nodes.a.attempts !== 2) await new Promise((r) => setTimeout(r, 5));
        await new Promise((r) => setTimeout(r, 20));
        ctx.untakeSteer(['use postgres']);
        gaveBack();
        return { ok: false, error: 'late' };
      },
    });
    const run = await kernel.start({
      name: 'steered',
      nodes: [
        { id: 'a', kind: 'agent', prompt: 'a', timeoutMs: 400, retry: { max: 1, backoffMs: 1 } },
        { id: 'b', kind: 'agent', prompt: 'b' },
      ],
    });
    kernel.steer(run.runId, 'use postgres');
    const done = await kernel.wait(run.runId);
    expect(done!.nodes.a.state).toBe('succeeded');
    expect(done!.nodes.b.output).toBe('');
    const consumed = readEvents(run.runId).filter((e) => e.type === 'steer_consumed');
    expect(consumed).toMatchObject([{ node: 'a', count: 1 }]);
  });
});

describe('what failed attempts spent', () => {
  const retried = (over: Record<string, unknown> = {}, max?: number): WorkflowSpec => ({
    name: 'spend',
    ...(max === undefined ? {} : { maxBudgetUsd: max }),
    nodes: [{ id: 'a', kind: 'agent', prompt: 'a', retry: { max: 2, backoffMs: 1 }, ...over } as never],
  });

  it('is in the run cost, and out of what the next attempt may spend', async () => {
    const left: Array<number | undefined> = [];
    const { kernel } = makeKernel({
      agent: async (_n, ctx) => {
        left.push(ctx.budgetUsd);
        return left.length < 3 ? { ok: false, error: 'flaky', costUsd: 4 } : { ok: true, costUsd: 1 };
      },
    });
    const done = await kernel.wait((await kernel.start(retried({}, 20))).runId);
    expect(left).toEqual([20, 16, 12]);
    expect([done!.state, done!.costUsd]).toEqual(['completed', 9]);
  });

  it('ends the retries once the cap is reached', async () => {
    let attempts = 0;
    const { kernel } = makeKernel({
      agent: async () => (attempts++, { ok: false, error: 'flaky', costUsd: 4 }),
    });
    const done = await kernel.wait((await kernel.start(retried({}, 5))).runId);
    expect(attempts).toBe(2);
    expect([done!.state, done!.costUsd]).toEqual(['failed', 8]);
    expect(done!.error).toContain('flaky');
  });

  it('includes an attempt that timed out, once it has stopped', async () => {
    const { kernel } = makeKernel({
      agent: async (_n, ctx) => {
        await new Promise<void>((resolve) => ctx.setHandle({ abort: () => setTimeout(resolve, 10) }));
        return { ok: false, error: 'stopped', costUsd: 1.5 };
      },
    });
    const done = await kernel.wait((await kernel.start(retried({ timeoutMs: 40 }))).runId);
    expect(done!.nodes.a.error).toContain('timed out');
    expect(done!.costUsd).toBe(4.5);
  });

  it('includes a timed-out attempt that stops only after the run moved on', async () => {
    const { kernel } = makeKernel({
      agent: async () => {
        // It offers nothing to stop it by, so the kernel does not wait for it.
        await new Promise((r) => setTimeout(r, 120));
        return { ok: false, error: 'late', costUsd: 2 };
      },
    });
    kernel.setExecutor('router', async () => (await new Promise((r) => setTimeout(r, 200)), { ok: true }));
    const spec = retried({ timeoutMs: 60, retry: undefined, onFailure: 'continue' });
    spec.nodes.push({ id: 'r', kind: 'router', routes: [] });
    const done = await kernel.wait((await kernel.start(spec)).runId);
    expect([done!.state, done!.costUsd]).toEqual(['completed', 2]);
  });

  it('includes what a goal attempt spent past the checkpoint its retry started from, and leaves the retry its data', async () => {
    let ended: () => void;
    const late = new Promise<void>((r) => (ended = r));
    const { kernel } = makeKernel({
      goal: async (_n, ctx) => {
        if (ctx.attempt === 1) {
          ctx.publish({ costUsd: 1, judging: { costUsd: 0.5 }, reportedCostUsd: 0 });
          while (ctx.record.nodes.a.attempts !== 2) await new Promise((r) => setTimeout(r, 5));
          await new Promise((r) => setTimeout(r, 20));
          ctx.publish({ costUsd: 3, judging: { costUsd: 0.5 }, reportedCostUsd: 3.5 });
          setTimeout(ended, 20);
          return { ok: false, error: 'late', costUsd: 3.5 };
        }
        // It goes on from the checkpoint, and reports what that holds with its own.
        expect(ctx.record.nodes.a.data).toMatchObject({ costUsd: 1, reportedCostUsd: 0 });
        ctx.publish({ costUsd: 2, judging: { costUsd: 0.5 }, reportedCostUsd: 0 });
        await late;
        return { ok: true, costUsd: 2.5 };
      },
    });
    const spec = retried({ kind: 'goal', objective: 'x', timeoutMs: 400, retry: { max: 1, backoffMs: 1 } });
    const done = await kernel.wait((await kernel.start(spec)).runId);
    // 3 and 0.5 by the first attempt, 1 by the second.
    expect([done!.state, done!.costUsd]).toEqual(['completed', 4.5]);
    expect(done!.nodes.a.data).toMatchObject({ costUsd: 2, reportedCostUsd: 0 });
  });
});

describe('a run rebuilt from its event log', () => {
  const plain: WorkflowSpec = { name: 'plain', nodes: [{ id: 'a', kind: 'agent', prompt: 'x' }] };

  it('keeps the directory, session and limits it was started with', async () => {
    const { kernel } = makeKernel();
    const permissionLimits = { permissionMode: 'plan', sandboxMode: 'read-only' } as const;
    const run = await kernel.start(plain, { cwd: tmp, permissionLimits, parentSession: 'p' });
    const before = (await kernel.wait(run.runId))!;
    fs.writeFileSync(path.join(process.env.CLAWO_WF_DIR!, run.runId, 'run.json'), '');
    const rebuilt = loadRun(run.runId)!;
    expect(rebuilt.cwd).toBe(tmp);
    expect(rebuilt.parentSession).toBe('p');
    expect(rebuilt.permissionLimits).toEqual(before.permissionLimits);
  });

  it('is not resumed when its log does not say where it ran', async () => {
    const run = createAndAcquire('old-log', plain, 'gone');
    const record = { runId: 'old-log', workflow: 'plain', spec: plain, nodes: {} } as unknown as RunRecord;
    commit(run, { record, events: [{ ts: 't0', type: 'run_created', runId: 'old-log', workflow: 'plain' }] });
    releaseLease(run);
    fs.writeFileSync(path.join(process.env.CLAWO_WF_DIR!, 'old-log', 'run.json'), '');
    await expect(new RunKernel().resume('old-log')).rejects.toThrow(/does not name the directory/);
  });
});
