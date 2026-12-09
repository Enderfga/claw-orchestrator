/**
 * An autoloop run's cost: its roles' turns are in the ledger under the run's id,
 * and the node reports what this attempt's turns spent, so the run record and
 * its outcome row carry the spend instead of 0.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'clawo-autoloop-run-cost-'));
process.env.CLAWO_WF_DIR = path.join(ROOT, 'wf');
process.env.CLAWO_RUNS_DIR = path.join(ROOT, 'runs');
process.env.CLAWO_FORUM_SPOOL_ROOT = path.join(ROOT, 'spool');
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const { RunKernel } = await import('../../kernel/engine.js');
const { makeAutoloopExecutor } = await import('../../kernel/nodes/autoloop.js');
const { appendRunRow, readRunOutcomes } = await import('../../run-ledger.js');

function turn(parent: string, costUsd: number, ts = new Date().toISOString()) {
  appendRunRow({
    ts,
    session: 'autoloop-r1-coder',
    engine: 'claude',
    cwd: ROOT,
    turn: 1,
    tokensIn: 10,
    tokensOut: 5,
    cachedTokens: 0,
    costUsd,
    tokensEstimated: false,
    durationMs: 1_000,
    toolCalls: 0,
    toolErrors: 0,
    ok: true,
    parent,
  });
}

describe('autoloop node cost', () => {
  it("reports the spend of the run's turns during the attempt", async () => {
    let exit!: () => void;
    const exited = new Promise<void>((r) => (exit = r));
    const runner = Object.assign(new EventEmitter(), {
      state: { status: 'running', iter: 0 } as Record<string, unknown>,
      stop() {},
    });
    let booted!: () => void;
    const bootedP = new Promise<void>((r) => (booted = r));
    const deps = {
      async boot() {
        booted();
        return {
          runner,
          dispatcher: { sessionNames: { planner: 'autoloop-r1-planner' }, shutdown: async () => undefined },
          ledgerDir: ROOT,
        };
      },
      ready() {},
      async waitForExit() {
        await exited;
      },
      registerPublisher() {},
      unregisterPublisher() {},
      extra: () => ({}),
    };
    const kernel = new RunKernel({ manager: {} as never, nodeTimeoutMs: 20_000 });
    kernel.setExecutor('autoloop', makeAutoloopExecutor(deps as never));
    const run = await kernel.start({
      name: 'al',
      nodes: [{ id: 'main', kind: 'autoloop', config: {} } as never],
    } as never);
    await bootedP;

    // Before the attempt: not this attempt's spend.
    turn(run.runId, 5, new Date(Date.now() - 60 * 60_000).toISOString());
    // The roles' turns while it runs, and another run's turn.
    turn(run.runId, 0.25);
    turn(run.runId, 0.5);
    turn('another-run', 9);

    runner.state.status = 'terminated';
    exit();
    const record = await kernel.wait(run.runId);
    expect(record.costUsd).toBeCloseTo(0.75, 6);
    const outcome = readRunOutcomes().find((r) => r.runId === run.runId);
    expect(outcome?.costUsd).toBeCloseTo(0.75, 6);
  });
});
