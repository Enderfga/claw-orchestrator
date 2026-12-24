/**
 * Members of orchestrations that run as a mode or through an engine command
 * (`AgentBinding.mode` / `command`): read once (member-run.ts), sent by a
 * fan-out agent, a council seat, the agent step, an agent node and a fan-out
 * node; refused at start where they cannot run; given at least their run's time.
 * Also what an orchestrated session's planner and a swarm's coordinator write
 * to give a task or a worker one.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Fanout, DEFAULT_AGENT_TIMEOUT_MS, type FanoutConfig } from '../fanout.js';
import { Council } from '../council.js';
import { memberRunMs, memberRunProblem, memberSendOptions, memberTurnTimeoutMs } from '../member-run.js';
import { runAgentStep } from '../kernel/agent-step.js';
import { runJudge } from '../kernel/judges.js';
import { appendRunRow, type RunLedgerRow } from '../run-ledger.js';
import { RunKernel, fanoutAgentsBudget, mapItemTimeoutMs, validateSpec } from '../kernel/engine.js';
import { registerDefaultExecutors } from '../kernel/nodes/index.js';
import { normalizeAgentSpec } from '../kernel/agent-spec.js';
import { councilNodeBudget } from '../kernel/templates/index.js';
import type { WorkflowSpec } from '../kernel/types.js';
import {
  executorPlacement,
  executorTaskBlocks,
  executorTasks,
  normalizeExecutorSpec,
  plannerMessage,
  reportMessage,
  withoutTasks,
} from '../orchestrator.js';
import { workerRun } from '../swarm-runtime.js';
import { TurnGoalSession } from '../turn-goal-session.js';
import { coordinatorCharter } from '../swarm.js';
import type { AgentPersona, SendOptions } from '../types.js';

const MIN = 60_000;

/** A manager that answers every send and records what each carried. */
function recordingManager(reply = 'A full report of what was found, long enough to stand. [CONSENSUS: YES]') {
  const sends: Array<{ name: string; message: string; options: Partial<SendOptions> }> = [];
  const manager = {
    async startSession(config: { name?: string }) {
      return { name: config.name } as never;
    },
    async sendMessage(name: string, message: string, options: Partial<SendOptions> = {}) {
      sends.push({ name, message, options });
      return { output: reply, events: [] } as never;
    },
    async stopSession() {},
    getStatus() {
      return { stats: { turns: 1, turnsSucceeded: 1, costUsd: 0 } } as never;
    },
  };
  return { manager, sends };
}

describe('a member run', () => {
  it('is a mode or a command, never both, each one that can be read', () => {
    expect(memberRunProblem({ mode: 'boost', command: '/boost' })).toMatch(/cannot be combined/);
    expect(memberRunProblem({ mode: 'nope' })).toMatch(/unknown mode 'nope'/);
    expect(memberRunProblem({ mode: 'review', command: undefined })).toBeUndefined();
    expect(memberRunProblem({ mode: { verb: 'review', level: 'ultra' } })).toMatch(/paid cloud/);
    expect(memberRunProblem({ command: '/' })).toMatch(/must name an engine command/);
    expect(memberRunProblem({ command: '/teamwork' })).toBeUndefined();
    expect(memberRunProblem({})).toBeUndefined();
  });

  it('is sent as the send options a session_send takes', () => {
    expect(memberSendOptions({ mode: 'boost@agy' })).toEqual({ mode: 'boost@agy' });
    expect(memberSendOptions({ command: '/best-of-n' })).toEqual({ command: '/best-of-n' });
    expect(memberSendOptions({})).toEqual({});
  });

  it("takes the mode's own time, its verb's, or the command's, and never less than the orchestration's", () => {
    expect(memberRunMs({ mode: 'boost' })).toBe(60 * MIN);
    expect(memberRunMs({ mode: { verb: 'teamwork', timeoutMinutes: 5 } })).toBe(5 * MIN);
    expect(memberRunMs({ command: '/teamwork', engine: 'agy' })).toBe(240 * MIN);
    expect(memberRunMs({ command: '/teamwork', engine: 'acp', acpAgent: 'agy-acp' })).toBe(240 * MIN);
    expect(memberRunMs({ command: '/nothing-known', engine: 'agy' })).toBeUndefined();
    expect(memberRunMs({})).toBeUndefined();
    expect(memberTurnTimeoutMs({ mode: 'boost' }, 30 * MIN)).toBe(60 * MIN);
    // A mode's own shorter time is runMode's to keep; the send is not cut before the orchestration's.
    expect(memberTurnTimeoutMs({ mode: { verb: 'boost', timeoutMinutes: 5 } }, 30 * MIN)).toBe(30 * MIN);
    expect(memberTurnTimeoutMs({}, 30 * MIN)).toBe(30 * MIN);
  });
});

describe('a fan-out agent', () => {
  const config = (agents: FanoutConfig['agents']): FanoutConfig => ({
    task: 'review it',
    projectDir: '/tmp/p',
    agents,
  });

  it('sends its turn as its mode or through its command, for at least their time', async () => {
    const { manager, sends } = recordingManager();
    await new Fanout(
      config([
        { name: 'm', engine: 'codex', mode: 'review@clawo' },
        { name: 'c', engine: 'agy', command: '/teamwork' },
        { name: 'p', engine: 'claude' },
      ]),
      manager,
    ).run();
    const of = (agent: string) => sends.find((s) => s.name.endsWith(`-${agent}`))!.options;
    expect(of('m')).toMatchObject({ mode: 'review@clawo', timeout: DEFAULT_AGENT_TIMEOUT_MS });
    expect(of('m').command).toBeUndefined();
    expect(of('c')).toMatchObject({ command: '/teamwork', timeout: 240 * MIN });
    expect(of('c').mode).toBeUndefined();
    expect(of('p').mode).toBeUndefined();
    expect(of('p').command).toBeUndefined();
    expect(of('p').timeout).toBe(DEFAULT_AGENT_TIMEOUT_MS);
  });
});

describe('a council seat', () => {
  it('sends its round turn as its mode or through its command', async () => {
    const { manager, sends } = recordingManager();
    const seat = (extra: Partial<AgentPersona>): AgentPersona => ({
      name: 's',
      emoji: '',
      persona: 'reviewer',
      engine: 'agy',
      ...extra,
    });
    const council = new Council({ agents: [], maxRounds: 1, projectDir: '/tmp/p' }, manager);
    const run = (agent: AgentPersona) =>
      (
        council as unknown as {
          runSingleAgent(a: AgentPersona, p: string, sys: string, wd: string, r: number, id: string): Promise<unknown>;
        }
      ).runSingleAgent(agent, 'round prompt', 'charter', '/tmp/p', 1, 'council-x');
    await run(seat({ mode: 'boost' }));
    await run(seat({ command: '/teamwork' }));
    await run(seat({}));
    expect(sends[0].options).toMatchObject({ mode: 'boost', timeout: 60 * MIN });
    expect(sends[1].options).toMatchObject({ command: '/teamwork', timeout: 240 * MIN });
    expect(sends[2].options.mode).toBeUndefined();
    expect(sends[2].options.command).toBeUndefined();
  });
});

describe('the agent step', () => {
  it('sends with the mode or the command it is given', async () => {
    const { manager, sends } = recordingManager();
    await runAgentStep({ manager, sessionName: 'a', prompt: 'x', mode: 'review' });
    await runAgentStep({ manager, sessionName: 'b', prompt: 'x', command: '/boost' });
    await runAgentStep({ manager, sessionName: 'c', prompt: 'x' });
    expect(sends.map((s) => [s.options.mode, s.options.command])).toEqual([
      ['review', undefined],
      [undefined, '/boost'],
      [undefined, undefined],
    ]);
  });
});

describe('what a failed turn spent', () => {
  /** A session whose turn streams $1.40 and fails; `stopped`: its stats are gone by then, as after a stop. */
  function failing(stopped = false) {
    const cost = new Map<string, number>();
    return {
      async startSession(config: { name?: string }) {
        cost.set(config.name!, 0.1);
        return { name: config.name } as never;
      },
      async sendMessage(name: string, _m: string, options: Partial<SendOptions> = {}): Promise<never> {
        cost.set(name, 1.5);
        if (stopped) {
          cost.delete(name);
          appendRunRow({
            ts: new Date().toISOString(),
            session: name,
            engine: 'claude',
            costUsd: 1.4,
            ...(options.parentRunId ? { parent: options.parentRunId } : {}),
          } as RunLedgerRow);
        }
        throw new Error('Timeout waiting for response');
      },
      async stopSession() {},
      getStatus(name: string) {
        if (!cost.has(name)) throw new Error('no such session');
        return { stats: { turns: 0, turnsSucceeded: 0, costUsd: cost.get(name) } } as never;
      },
    };
  }

  it.each([false, true])('is on the result of the agent step (session already stopped: %s)', async (stopped) => {
    const r = await runAgentStep({
      manager: failing(stopped),
      sessionName: `spent-${stopped}`,
      prompt: 'x',
      parentRunId: 'run-1',
    });
    expect(r).toMatchObject({ ok: false, error: 'Timeout waiting for response' });
    expect(r.costUsd).toBeCloseTo(1.4, 6);
  });

  it("is on a fan-out agent's result and in the fan-out's total, its synthesis included", async () => {
    const manager = failing();
    const fail = manager.sendMessage;
    const agents = ['a', 'b', 'c'].map((name) => ({ name, engine: 'claude' as const }));
    const session = await new Fanout({ runId: 'fo', task: 't', projectDir: '/tmp/p', agents, synthesize: true }, {
      ...manager,
      async sendMessage(name: string, m: string, o?: Partial<SendOptions>) {
        if (name.endsWith('-a') || name.endsWith('synthesis')) return fail(name, m, o);
        return { output: 'ok', events: [], usage: { tokensIn: 1, tokensOut: 1, costUsd: 0.2 } } as never;
      },
    } as never).run();
    expect(session.results.map((r) => r.costUsd)).toEqual([expect.closeTo(1.4, 6), 0.2, 0.2]);
    expect(session.synthesisError).toMatch(/Timeout/);
    expect(session.costUsd).toBeCloseTo(3.2, 6);
  });

  it("is in the council's total", async () => {
    const council = new Council({ agents: [], maxRounds: 1, projectDir: '/tmp/p' }, failing() as never);
    const session = council.init('a task long enough for a council');
    const seat: AgentPersona = { name: 's', emoji: '', persona: 'p', engine: 'claude' };
    await expect(
      (council as unknown as { runSingleAgent(...a: unknown[]): Promise<unknown> }).runSingleAgent(
        seat,
        'prompt',
        'charter',
        '/tmp/p',
        1,
        'council-x',
      ),
    ).rejects.toThrow(/Timeout/);
    expect(session.costUsd).toBeCloseTo(1.4, 6);
  });

  it("is a judge's cost", async () => {
    const answer = await runJudge({
      manager: failing(),
      sessionName: 'judge',
      cwd: '/tmp',
      target: { engine: 'claude' },
      prompt: 'x',
      schema: { type: 'object' },
      runId: 'r',
    });
    expect(answer.error).toMatch(/Timeout/);
    expect(answer.costUsd).toBeCloseTo(1.4, 6);
  });
});

describe('workflow nodes', () => {
  let tmp: string;
  const saved = process.env.CLAWO_WF_DIR;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-members-'));
    process.env.CLAWO_WF_DIR = path.join(tmp, 'wf');
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAWO_WF_DIR;
    else process.env.CLAWO_WF_DIR = saved;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const kernelWith = (manager: unknown) =>
    registerDefaultExecutors(new RunKernel({ manager: manager as never, nodeTimeoutMs: 1_234_000 }));

  it("an agent node sends its mode or command, given its run's time unless it sets one", async () => {
    const { manager, sends } = recordingManager('done');
    const kernel = kernelWith(manager);
    const spec: WorkflowSpec = {
      name: 't',
      cwd: tmp,
      nodes: [
        { id: 'a', kind: 'agent', prompt: 'x', engine: 'claude', mode: 'boost' },
        { id: 'b', kind: 'agent', prompt: 'y', engine: 'agy', command: '/teamwork', timeoutMs: 90_000 },
        { id: 'c', kind: 'agent', prompt: 'z', engine: 'claude' },
      ],
    };
    const record = await kernel.wait((await kernel.start(spec)).runId);
    expect(record?.state).toBe('completed');
    expect(sends.map((s) => [s.options.mode, s.options.command, s.options.timeout])).toEqual([
      ['boost', undefined, 60 * MIN],
      [undefined, '/teamwork', 90_000],
      [undefined, undefined, 1_234_000],
    ]);
  });

  it("a fan-out node's agents send theirs, and a map agent's items theirs", async () => {
    const { manager, sends } = recordingManager('done');
    const kernel = kernelWith(manager);
    const spec: WorkflowSpec = {
      name: 'f',
      cwd: tmp,
      nodes: [
        {
          id: 'fan',
          kind: 'fanout',
          prompt: 'look',
          agents: [
            { name: 'x', engine: 'claude', mode: 'review' },
            { name: 'y', engine: 'agy', command: '/boost' },
          ],
        },
      ],
    };
    await kernel.wait((await kernel.start(spec)).runId);
    const of = (agent: string) => sends.find((s) => s.name.endsWith(`-${agent}`))!.options;
    expect(of('x')).toMatchObject({ mode: 'review' });
    expect(of('y')).toMatchObject({ command: '/boost', timeout: 60 * MIN });
    expect(mapItemTimeoutMs({ prompt: 'p', engine: 'agy', command: '/teamwork' })).toBe(240 * MIN);
    expect(mapItemTimeoutMs({ prompt: 'p', engine: 'agy', command: '/teamwork', timeoutMs: 1000 })).toBe(1000);
  });

  it("a goal node starts its session with its command, for clawo's goal turns", async () => {
    const starts: Array<Record<string, unknown>> = [];
    const hosts = new Map<string, EventEmitter>();
    const manager = {
      async startSession(config: Record<string, unknown>) {
        starts.push(config);
        const host = Object.assign(new EventEmitter(), {
          async send() {
            await new Promise((r) => setTimeout(r, 1));
            host.emit('text', 'GOAL COMPLETE');
            host.emit('result', { result: 'GOAL COMPLETE' });
            return { text: 'GOAL COMPLETE' };
          },
          getStats: () => ({ tokensIn: 0, tokensOut: 0 }),
        });
        hosts.set(String(config.name), host);
        return { name: config.name } as never;
      },
      async sendMessage() {
        throw new Error('no chat turn');
      },
      async stopSession() {},
      getStatus() {
        return { stats: { costUsd: 0 } } as never;
      },
      goalSession(name: string) {
        return new TurnGoalSession(hosts.get(name) as never, () => 'conv') as never;
      },
    };
    const kernel = kernelWith(manager);
    const goal = (command?: string): WorkflowSpec => ({
      name: 'g',
      cwd: tmp,
      nodes: [{ id: 'goal', kind: 'goal', objective: 'make it fast', engine: 'agy', ...(command ? { command } : {}) }],
    });
    for (const command of ['/boost', undefined]) {
      const done = await kernel.wait((await kernel.start(goal(command))).runId);
      expect(done?.nodes.goal.error ?? done?.nodes.goal.state).toBe('succeeded');
    }
    expect(starts.map((s) => [s.engine, s.turnCommand])).toEqual([
      ['agy', '/boost'],
      ['agy', undefined],
    ]);
  });

  it('refuses at start a member mode or command that cannot run', () => {
    const one = (node: WorkflowSpec['nodes'][number]) => () => validateSpec({ name: 'v', nodes: [node] });
    expect(one({ id: 'a', kind: 'agent', prompt: 'x', mode: 'boost', command: '/boost' })).toThrow(
      /mode and command cannot be combined/,
    );
    expect(one({ id: 'a', kind: 'agent', prompt: 'x', mode: 'review', jsonSchema: '{"type":"object"}' })).toThrow(
      /mode and jsonSchema cannot be combined/,
    );
    expect(one({ id: 'a', kind: 'agent', prompt: 'x', mode: 'nope' })).toThrow(/unknown mode/);
    expect(
      one({
        id: 'f',
        kind: 'fanout',
        prompt: 'x',
        agents: [{ name: 'g', engine: 'agy', objective: 'o', mode: 'boost' }],
      }),
    ).toThrow(/agent 'g' runs a goal, and a goal takes no mode/);
    expect(
      one({
        id: 'f',
        kind: 'fanout',
        prompt: 'x',
        agents: [{ name: 'g', engine: 'codex', objective: 'o', command: '/x' }],
      }),
    ).toThrow(/Codex runs its goal loop itself/);
    expect(
      one({
        id: 'f',
        kind: 'fanout',
        prompt: 'x',
        agents: [{ name: 'g', engine: 'agy', objective: 'o', command: '/boost' }],
      }),
    ).not.toThrow();
    expect(one({ id: 'c', kind: 'council', task: 't', agents: [{ name: 's', mode: 'x', command: '/y' }] })).toThrow(
      /agent 's': mode and command cannot be combined/,
    );
    expect(one({ id: 'g', kind: 'goal', objective: 'o', engine: 'agy', mode: 'boost' } as never)).toThrow(
      /a goal takes no mode/,
    );
    expect(one({ id: 'g', kind: 'goal', objective: 'o', engine: 'claude', command: '/boost' })).toThrow(
      /Claude Code runs its goal loop itself/,
    );
    expect(one({ id: 'g', kind: 'goal', objective: 'o', engine: 'agy', nativeGoal: true, command: '/boost' })).toThrow(
      /nativeGoal/,
    );
    expect(one({ id: 'g', kind: 'goal', objective: 'o', engine: 'agy', command: '/boost' })).not.toThrow();
    expect(
      one({ id: 'm', kind: 'map', over: { node: 'x' }, agent: { prompt: 'p', mode: 'boost', command: '/b' } }),
    ).toThrow(/agent\.mode and command cannot be combined/);
    expect(
      one({ id: 's', kind: 'swarm', task: 't', coordinator: { engine: 'claude', mode: 'boost' }, swarm: {} }),
    ).toThrow(/a swarm coordinator runs its own turns/);
    expect(one({ id: 'v', kind: 'verifier', contract: 'run', fixer: { engine: 'codex', command: '/fix' } })).toThrow(
      /a fixer and a judge take no mode or command/,
    );
  });

  it("counts a member's longer run in its node's budget", () => {
    const plain = fanoutAgentsBudget([{ name: 'a' }, { name: 'b' }], false, 30 * MIN);
    const long = fanoutAgentsBudget([{ name: 'a', mode: 'teamwork' }, { name: 'b' }], false, 30 * MIN);
    expect(long - plain).toBe(210 * MIN);
    const seats = councilNodeBudget(2, 1, 30 * MIN);
    expect(councilNodeBudget(2, 1, 30 * MIN, [{ mode: 'boost' }, {}])).toBeGreaterThan(seats + 30 * MIN);
    expect(councilNodeBudget(2, 1, 30 * MIN, [{}, {}])).toBe(seats);
  });
});

describe("an agent's workflow", () => {
  it("holds a member's mode to the engines the session may use", () => {
    const parent = { cwd: os.tmpdir(), engines: ['codex', 'claude'] };
    const spec = (mode: unknown): WorkflowSpec => ({
      name: 'w',
      nodes: [{ id: 'a', kind: 'agent', prompt: 'x', engine: 'codex', mode: mode as never }],
    });
    expect(() => normalizeAgentSpec(spec('boost@agy'), parent)).toThrow(
      /node 'a': mode runs on agy, not one the session may use \(codex, claude\)/,
    );
    expect(() => normalizeAgentSpec(spec({ verb: 'best-of-n', engines: ['codex', 'grok'] }), parent)).toThrow(
      /mode runs on grok/,
    );
    expect(() => normalizeAgentSpec(spec('nope'), parent)).toThrow(/unknown mode 'nope'/);
    expect(normalizeAgentSpec(spec('review'), parent).nodes[0]).toMatchObject({ mode: 'review' });
    expect(normalizeAgentSpec(spec({ verb: 'best-of-n', engines: ['claude'] }), parent).nodes[0]).toMatchObject({
      mode: { verb: 'best-of-n', engines: ['claude'] },
    });
    // Without a list, any engine.
    expect(normalizeAgentSpec(spec('boost@agy'), { cwd: os.tmpdir() }).nodes[0]).toMatchObject({ mode: 'boost@agy' });
  });
});

describe("an orchestrated session's tasks", () => {
  it('read engine, mode and command off a task block, and the user sees none of them', () => {
    const reply =
      'Two things.\n<executor-task engine="grok" mode="review">Check a.ts</executor-task>\n' +
      '<executor-task command="/boost">Speed up b.ts</executor-task>\n<executor-task>plain</executor-task>';
    expect(executorTaskBlocks(reply)).toEqual([
      { task: 'Check a.ts', engine: 'grok', mode: 'review' },
      { task: 'Speed up b.ts', command: '/boost' },
      { task: 'plain' },
    ]);
    expect(executorTasks(reply)).toEqual(['Check a.ts', 'Speed up b.ts', 'plain']);
    expect(withoutTasks(reply)).toBe('Two things.');
  });

  it('place a task on the executor, or beside it on one of its engines, and refuse any other', () => {
    const spec = normalizeExecutorSpec({
      engine: 'codex',
      model: 'gpt-5.5',
      engines: ['codex', 'grok', 'claude:opus'],
    });
    expect(spec.engines).toEqual(['codex', 'grok', 'claude:opus']);
    expect(executorPlacement(spec, undefined)).toEqual({});
    expect(executorPlacement(spec, 'codex')).toEqual({});
    expect(executorPlacement(spec, 'codex:gpt-5.5')).toEqual({});
    expect(executorPlacement(spec, 'grok')).toEqual({ key: 'grok', target: { engine: 'grok' } });
    expect(executorPlacement(spec, 'claude:opus')).toEqual({
      key: 'claude-opus',
      target: { engine: 'claude', model: 'opus' },
    });
    expect(() => executorPlacement(spec, 'claude:sonnet')).toThrow(
      /runs tasks only on codex \(gpt-5\.5\), codex, grok/,
    );
    expect(() => executorPlacement(normalizeExecutorSpec('codex'), 'agy')).toThrow(/runs tasks only on codex, not agy/);
    expect(() => normalizeExecutorSpec({ engine: 'codex', engines: [] })).toThrow(/non-empty list/);
    expect(() => normalizeExecutorSpec({ engine: 'codex', engines: ['gpt'] })).toThrow(/executor engines/);
  });

  it('tell the planner how a task may run, and report the engine a task ran on', () => {
    const brief = plannerMessage('go', { engine: 'codex', engines: ['codex', 'grok'] }, '/repo');
    expect(brief).toContain('engine="…" (one of codex, grok; a task that names none takes them in turn)');
    expect(brief).toContain('mode="…"');
    expect(plannerMessage('go', { engine: 'codex' }, '/repo')).not.toContain('engine="');
    expect(
      reportMessage([{ task: 't', ok: true, output: 'x', engine: 'grok' }], { lastRound: false, executor: 'e' }),
    ).toContain('<executor-report task="1" ok="true" engine="grok">');
  });
});

describe("a swarm worker's attributes", () => {
  it('read model, effort, and mode or command', () => {
    expect(workerRun({ model: 'gpt-5.5', effort: 'High', mode: 'boost@agy' })).toEqual({
      model: 'gpt-5.5',
      effort: 'high',
      mode: 'boost@agy',
      source: 'agy',
    });
    expect(workerRun({ command: '/review' })).toEqual({ command: '/review' });
    expect(workerRun({ mode: 'review@clawo' })).toEqual({ mode: 'review@clawo' });
    expect(workerRun({})).toEqual({});
    expect(() => workerRun({ mode: 'boost', command: '/boost' })).toThrow(/not both/);
    expect(() => workerRun({ effort: 'huge' })).toThrow(/effort="huge"/);
    expect(() => workerRun({ mode: 'swarm' })).toThrow(/runs no swarm of its own/);
    expect(() => workerRun({ mode: 'nope' })).toThrow(/unknown mode/);
    expect(() => workerRun({ command: '/' })).toThrow(/must name an engine command/);
  });

  it('are in the charter the coordinator is given', () => {
    const charter = coordinatorCharter({});
    expect(charter).toContain('mode="boost"');
    expect(charter).toContain('command="/name"');
    expect(charter).toContain('model="<id>"');
  });
});
