/**
 * A process that stops is not a caller that cancels.
 *
 * `clawo serve` stops on SIGTERM and SIGINT: a host reboot, a service restart,
 * an upgrade, Ctrl-C. None of those is a decision about the run, and a run the
 * shutdown marked `cancelled` was terminal, so the resume that was supposed to
 * bring it back returned it unchanged. These pin that a shutdown leaves each
 * live run where a crash would — non-terminal, its running node marked as
 * interrupted on the next resume — says so on the record, and hands the claim
 * back so the next process can take it at once.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunKernel, type NodeExecutor } from '../../kernel/engine.js';
import { registerDefaultExecutors } from '../../kernel/nodes/index.js';
import { spawnSync } from 'node:child_process';
import { atomicWriteJson, listRuns, loadRun, readLease, runDir, runIsDetached } from '../../kernel/store.js';
import { runReport, toCouncilSession, toFanoutSession } from '../../kernel/projections.js';
import type { WorkflowSpec } from '../../kernel/types.js';

let tmp: string;
const saved = process.env.CLAWO_WF_DIR;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-shutdown-'));
  process.env.CLAWO_WF_DIR = path.join(tmp, 'wf');
});

afterEach(() => {
  if (saved === undefined) delete process.env.CLAWO_WF_DIR;
  else process.env.CLAWO_WF_DIR = saved;
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** An agent node that works until it is told to stop, as a long turn does. */
const untilAborted: NodeExecutor = async (_node, ctx) => {
  while (!ctx.signal.aborted) await new Promise((r) => setTimeout(r, 5));
  return { ok: false, error: 'cancelled' } as never;
};

const kernelWith = (agent: NodeExecutor) => {
  const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 20_000 }));
  kernel.setExecutor('agent', agent);
  return kernel;
};

const spec = (): WorkflowSpec => ({
  name: 'long',
  cwd: tmp,
  contract: { checks: [{ type: 'command', cmd: 'true' }] } as never,
  nodes: [{ id: 'work', kind: 'agent', prompt: 'do it' }],
});

async function runningInWork(kernel: RunKernel): Promise<string> {
  const run = await kernel.start(spec());
  for (let i = 0; i < 200 && loadRun(run.runId)?.nodes.work.state !== 'running'; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(loadRun(run.runId)?.nodes.work.state).toBe('running');
  return run.runId;
}

describe('a kernel that shuts down', () => {
  it('leaves a live run resumable, not cancelled, and says it was suspended', async () => {
    const kernel = kernelWith(untilAborted);
    const runId = await runningInWork(kernel);

    await kernel.shutdown();

    const after = loadRun(runId)!;
    expect(after.state).toBe('running');
    expect(after.execution).toBeUndefined();
    expect(after.endedAt).toBeUndefined();
    expect(after.nodes.work.state).toBe('running');
    expect(after.suspended?.reason).toMatch(/stopped/);
    expect(runReport(after).execution).toBe('suspended');
    // The claim is handed back: the next process does not wait out the lease.
    expect(readLease(runId)).toBeUndefined();
  });

  it('is resumed by the next process like a crash: the node is interrupted and runs again, and the run verifies', async () => {
    const first = kernelWith(untilAborted);
    const runId = await runningInWork(first);
    await first.shutdown();

    const second = kernelWith(async () => ({ ok: true }) as never);
    await second.resume(runId);
    const done = (await second.wait(runId))!;
    expect(done.state).toBe('completed');
    expect(done.outcome).toBe('verified');
    expect(done.execution).toBe('completed');
    expect(done.suspended).toBeUndefined();
    expect(done.resumes!.at(-1)!.interruptedNodes).toEqual(['work']);
  });

  it('says so in the mode statuses, which read `running` for a run nobody is running', async () => {
    const kernel = kernelWith(untilAborted);
    const runId = await runningInWork(kernel);
    await kernel.shutdown();
    const suspended = loadRun(runId)!;
    expect(toFanoutSession(suspended)).toMatchObject({ status: 'running', suspended: suspended.suspended });
    expect(toCouncilSession(suspended).suspended).toEqual(suspended.suspended);
    const ended = { ...suspended, state: 'cancelled' as const };
    expect(toFanoutSession(ended).suspended).toBeUndefined();
  });

  it('still cancels a run a caller cancels', async () => {
    const kernel = kernelWith(untilAborted);
    const runId = await runningInWork(kernel);
    kernel.cancel(runId);
    const done = (await kernel.wait(runId))!;
    expect(done.state).toBe('cancelled');
    expect(done.execution).toBe('cancelled');
    expect(done.suspended).toBeUndefined();
  });
});

describe('a run no process holds', () => {
  it('is cancelled from another kernel after a shutdown suspended it', async () => {
    const first = kernelWith(untilAborted);
    const runId = await runningInWork(first);
    await first.shutdown();
    expect(runIsDetached(loadRun(runId)!)).toBe(true);

    const second = kernelWith(untilAborted);
    expect(second.cancel(runId)).toBe(true);
    const done = loadRun(runId)!;
    expect(done.state).toBe('cancelled');
    expect(done.execution).toBe('cancelled');
    expect(done.suspended).toBeUndefined();
    expect(done.nodes.work.state).toBe('cancelled');
    expect(runIsDetached(done)).toBe(false);
    // Nothing ran on the second kernel, and a second cancel has nothing left to end.
    expect(second.cancel(runId)).toBe(false);
  });

  it('reads suspended when its process ended without stopping it, and is cancelled', async () => {
    const owner = kernelWith(untilAborted);
    const runId = await runningInWork(owner);
    // The owner's process dies: its lease names a pid that no longer runs.
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    const lease = readLease(runId)!;
    atomicWriteJson(path.join(runDir(runId), 'lease.json'), { ...lease, pid: gone, pidStartTime: undefined });
    const left = loadRun(runId)!;
    expect(left.state).toBe('running');
    expect(left.suspended).toBeUndefined();
    expect(runIsDetached(left)).toBe(true);
    expect(runReport(left, { detached: runIsDetached(left) }).execution).toBe('suspended');
    expect(runReport(left).execution).toBe('running');
    expect(listRuns().find((r) => r.runId === runId)?.detached).toBe(true);

    const other = kernelWith(untilAborted);
    expect(other.cancel(runId)).toBe(true);
    expect(loadRun(runId)).toMatchObject({ state: 'cancelled', execution: 'cancelled' });
    expect(listRuns().find((r) => r.runId === runId)?.detached).toBeUndefined();
    // The old owner's in-memory run stops; its claim was taken, so it writes nothing over the cancel.
    owner.cancel(runId);
    await owner.wait(runId);
    expect(loadRun(runId)?.state).toBe('cancelled');
  });

  it("counts a goal's unreported spend in the run's cost when it is cancelled", async () => {
    const owner = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 20_000 }));
    owner.setExecutor('goal', async (_node, ctx) => {
      // What a goal checkpoints as it runs: its and its judges' spend so far, part of it reported to the run.
      ctx.publish?.({ costUsd: 1, judging: { costUsd: 0.5 }, reportedCostUsd: 0.25 });
      while (!ctx.signal.aborted) await new Promise((r) => setTimeout(r, 5));
      return { ok: false, error: 'cancelled' } as never;
    });
    const run = await owner.start({
      name: 'goal',
      cwd: tmp,
      nodes: [{ id: 'goal', kind: 'goal', objective: 'x' }],
    } as never);
    for (let i = 0; i < 200 && (loadRun(run.runId)?.nodes.goal.data as { costUsd?: number })?.costUsd !== 1; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    atomicWriteJson(path.join(runDir(run.runId), 'lease.json'), {
      ...readLease(run.runId)!,
      pid: gone,
      pidStartTime: undefined,
    });
    expect(loadRun(run.runId)?.costUsd ?? 0).toBe(0);

    expect(kernelWith(untilAborted).cancel(run.runId)).toBe(true);
    const done = loadRun(run.runId)!;
    expect(done.costUsd).toBeCloseTo(1.25);
    expect((done.nodes.goal.data as { reportedCostUsd?: number }).reportedCostUsd).toBe(1.5);
    owner.cancel(run.runId);
    await owner.wait(run.runId);
    expect(loadRun(run.runId)?.costUsd).toBeCloseTo(1.25);
  });

  it('is not cancelled from here while another live process holds it', async () => {
    const owner = kernelWith(untilAborted);
    const runId = await runningInWork(owner);
    expect(runIsDetached(loadRun(runId)!)).toBe(false);
    expect(kernelWith(untilAborted).cancel(runId)).toBe(false);
    expect(loadRun(runId)?.state).toBe('running');
    owner.cancel(runId);
    expect((await owner.wait(runId))?.state).toBe('cancelled');
  });
});
