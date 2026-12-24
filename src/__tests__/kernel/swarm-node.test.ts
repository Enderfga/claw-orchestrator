/**
 * The `swarm` node: a clawo swarm as one step of a workflow.
 *
 * The session manager is a fake that speaks the node's side of a swarm: a
 * coordinator session started with `swarm`, its first turn, and the swarm's
 * status as `swarmStatus` reports it. What these pin: the coordinator starts
 * unattended, off the standing forum and carrying its run; the node
 * succeeds only on a swarm that ended `done`, with the coordinator's summary;
 * the spend is the coordinator's and its workers'; and the coordinator is
 * stopped however the node ends.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunKernel, validateSpec } from '../../kernel/engine.js';
import { registerDefaultExecutors } from '../../kernel/nodes/index.js';
import type { SwarmNodeData } from '../../kernel/nodes/swarm.js';
import { primitiveView } from '../../kernel/projections.js';
import { saveSwarm, type SwarmState } from '../../swarm.js';
import type { WorkflowSpec } from '../../kernel/types.js';
import { appendRunRow, type RunLedgerRow } from '../../run-ledger.js';

let tmp: string;
const saved = {
  wf: process.env.CLAWO_WF_DIR,
  swarms: process.env.CLAWO_SWARMS_DIR,
  runs: process.env.CLAWO_RUNS_DIR,
};
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-swarm-node-'));
  process.env.CLAWO_WF_DIR = path.join(tmp, 'wf');
  process.env.CLAWO_SWARMS_DIR = path.join(tmp, 'swarms');
  process.env.CLAWO_RUNS_DIR = path.join(tmp, 'runs');
});
afterEach(() => {
  for (const [key, v] of [
    ['CLAWO_WF_DIR', saved.wf],
    ['CLAWO_SWARMS_DIR', saved.swarms],
    ['CLAWO_RUNS_DIR', saved.runs],
  ] as const) {
    if (v === undefined) delete process.env[key];
    else process.env[key] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A manager whose coordinator's first turn ends the swarm as `end` says. */
function manager(end: { state: string; summary?: string; reason?: string; retiredUsd?: number } | 'never') {
  const starts: Array<Record<string, unknown>> = [];
  const stopped: string[] = [];
  let status: Record<string, unknown> | undefined;
  const m = {
    starts,
    stopped,
    async startSession(config: Record<string, unknown>) {
      starts.push(config);
      if (config.swarm) {
        status = { id: 'sw-test', board: 'fm-swarm-sw-test', state: 'running', turns: 0, members: [] };
      }
      return { name: config.name } as never;
    },
    async sendMessage(name: string) {
      if (end === 'never') return { output: 'started', events: [] } as never;
      status = {
        ...status,
        state: end.state,
        ...(end.summary ? { summary: end.summary } : {}),
        ...(end.reason ? { reason: end.reason } : {}),
        turns: 5,
        members: [
          { name: 'coordinator', session: name },
          { name: 'parser', session: `${name}-parser` },
        ],
      };
      saveSwarm({ ...(status as unknown as SwarmState), coordinator: name, retiredUsd: end.retiredUsd ?? 0 });
      return { output: 'ok', events: [] } as never;
    },
    async stopSession(name: string) {
      stopped.push(name);
      if (status && status.state === 'running')
        status = { ...status, state: 'stopped', reason: 'the coordinator was stopped' };
    },
    getStatus(name: string) {
      // The workers have stopped by the time the swarm ended; the coordinator is still up.
      if (name.endsWith('-parser')) throw new Error(`Session '${name}' not found`);
      return { costUsd: 0.25, stats: { turns: 1, turnsSucceeded: 1, costUsd: 0.25 } } as never;
    },
    swarmStatus() {
      return status;
    },
  };
  return m;
}

const swarmSpec = (over: Record<string, unknown> = {}): WorkflowSpec => ({
  name: 'sw',
  cwd: tmp,
  nodes: [
    {
      id: 'team',
      kind: 'swarm',
      task: 'build the parser',
      coordinator: { engine: 'claude', model: 'opus' },
      swarm: { engines: ['codex', 'claude'], maxWorkers: 3 },
      ...over,
    } as never,
  ],
});

const kernelWith = (m: unknown) =>
  registerDefaultExecutors(new RunKernel({ manager: m as never, nodeTimeoutMs: 20_000 }));

describe('swarm node', () => {
  it("succeeds on a swarm that ended done, with the coordinator's summary and the swarm's spend", async () => {
    const m = manager({ state: 'done', summary: 'parser built and landed', retiredUsd: 0.5 });
    const kernel = kernelWith(m);
    const done = (await kernel.wait((await kernel.start(swarmSpec())).runId))!;
    expect(done.nodes.team.state).toBe('succeeded');
    expect(done.nodes.team.output).toBe('parser built and landed');
    // The coordinator's own and its workers', which the swarm kept as they stopped.
    expect(done.costUsd).toBeCloseTo(0.75);
    const data = done.nodes.team.data as SwarmNodeData;
    expect(data).toMatchObject({ swarmId: 'sw-test', state: 'done', turns: 5 });
    expect(primitiveView(done, 'team')).toMatchObject({
      kind: 'swarm',
      state: 'done',
      summary: 'parser built and landed',
    });

    const start = m.starts[0];
    expect(start.swarm).toEqual({ engines: ['codex', 'claude'], maxWorkers: 3, unattended: true });
    expect(start).toMatchObject({
      engine: 'claude',
      model: 'opus',
      messaging: false,
      permissionMode: 'bypassPermissions',
    });
    // The coordinator carries the run: its spend counts in the tree of the session the run was started for.
    expect(start.ownerRunId).toBe(done.runId);
    expect(m.stopped).toEqual([String(start.name)]);
  });

  it('fails on a swarm that ended any other way, with why', async () => {
    const m = manager({ state: 'stalled', reason: 'every member was idle with nothing to read' });
    const kernel = kernelWith(m);
    const done = (await kernel.wait((await kernel.start(swarmSpec())).runId))!;
    expect(done.nodes.team.state).toBe('failed');
    expect(done.nodes.team.error).toBe('the swarm ended stalled: every member was idle with nothing to read');
  });

  it('fails when the session did not take the swarm', async () => {
    const m = manager({ state: 'done' });
    m.swarmStatus = () => undefined;
    const kernel = kernelWith(m);
    const done = (await kernel.wait((await kernel.start(swarmSpec())).runId))!;
    expect(done.nodes.team.state).toBe('failed');
    expect(done.nodes.team.error).toMatch(/did not take the swarm/);
    expect(m.stopped).toHaveLength(1);
  });

  it('stops the coordinator when the run is cancelled', async () => {
    const m = manager('never');
    const kernel = kernelWith(m);
    const run = await kernel.start(swarmSpec());
    await new Promise((r) => setTimeout(r, 50));
    kernel.cancel(run.runId);
    const done = (await kernel.wait(run.runId))!;
    expect(done.state).toBe('cancelled');
    expect(m.stopped).toContain(String(m.starts[0].name));
  });

  it("counts the coordinator's turn a timeout cut short, and is not retried past the run's cap", async () => {
    const m = manager('never');
    let end: (() => void) | undefined;
    let live = false;
    const start = m.startSession.bind(m);
    m.startSession = async (config) => ((live = true), start(config));
    m.sendMessage = async () => {
      await new Promise<void>((r) => (end = r));
      throw new Error('stopped');
    };
    // The turn's cost is on its ledger row, written as the stop ends it; the session is gone by then.
    m.stopSession = async (name: string) => {
      if (!live) throw new Error(`Session '${name}' not found`);
      live = false;
      m.stopped.push(name);
      setTimeout(() => {
        appendRunRow({ ts: new Date().toISOString(), session: name, costUsd: 1.4 } as RunLedgerRow);
        end?.();
      }, 20);
    };
    m.getStatus = (name: string) => {
      if (!live || name.endsWith('-parser')) throw new Error(`Session '${name}' not found`);
      return { costUsd: 0, stats: { costUsd: 0 } } as never;
    };
    const kernel = kernelWith(m);
    const spec = { ...swarmSpec({ timeoutMs: 200, retry: { max: 2, backoffMs: 5 } }), maxBudgetUsd: 1 };
    const done = (await kernel.wait((await kernel.start(spec)).runId))!;
    expect(done.nodes.team.error).toMatch(/timed out/);
    expect(done.costUsd).toBeCloseTo(1.4);
    expect(m.starts).toHaveLength(1);
  });

  it('is checked at start', () => {
    expect(() => validateSpec(swarmSpec({ task: '' }))).toThrow(/a swarm needs a task/);
    expect(() => validateSpec(swarmSpec({ swarm: { maxWorkers: 99 } }))).toThrow(/swarm.maxWorkers/);
    expect(() => validateSpec(swarmSpec({ coordinator: { engine: 'custom' } }))).toThrow(/custom engine/);
  });
});
