/**
 * A goal that stops on a usage limit goes on on the next of its
 * `fallbackEngines`, in the same node: a goal there with the objective and what
 * the engine before handed over, the spend of every engine counted. The goal
 * loop is the real `TurnGoalSession`; the engines are fake one-shot hosts that
 * answer from a script, grok's with its refusal as grok 1.0.92 words it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunKernel, validateSpec } from '../../kernel/engine.js';
import { registerDefaultExecutors } from '../../kernel/nodes/index.js';
import type { GoalNodeData } from '../../kernel/nodes/goal.js';
import { goalWorkflow } from '../../kernel/templates/index.js';
import { loadRun, readEvents } from '../../kernel/store.js';
import { forumPost, forumRuntimePost, forumSnapshot, forumSpoolDir } from '../../kernel/forum.js';
import { TurnGoalSession } from '../../turn-goal-session.js';
import { WorkspaceHeldGoal } from '../../workspace-lock.js';
import { readRunOutcomes } from '../../run-ledger.js';
import type { WorkflowSpec } from '../../kernel/types.js';

const GROK_LIMIT =
  'You’ve reached your free Grok Build usage limit for now. Get SuperGrok for much higher limits, or try again later: https://grok.com/supergrok?referrer=grok-build';

let tmp: string;
const saved = { wf: process.env.CLAWO_WF_DIR, runs: process.env.CLAWO_RUNS_DIR };

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-goal-failover-'));
  process.env.CLAWO_WF_DIR = path.join(tmp, 'wf');
  process.env.CLAWO_RUNS_DIR = path.join(tmp, 'runs');
  process.env.CLAWO_FORUM_SPOOL_ROOT = path.join(tmp, 'spool');
});

afterEach(() => {
  for (const [k, v] of [
    ['CLAWO_WF_DIR', saved.wf],
    ['CLAWO_RUNS_DIR', saved.runs],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  delete process.env.CLAWO_FORUM_SPOOL_ROOT;
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Reply = string | Error | (() => Promise<string | Error>);

/** A one-shot engine session: each send is one turn, answered from its script; each turn costs $0.10. */
class FakeHost extends EventEmitter {
  prompts: string[] = [];
  tokensIn = 0;
  tokensOut = 0;
  costUsd = 0;
  conversation: string | undefined;
  /** Set by a test for an engine that takes input during a turn. */
  deliverMidTurn?: (text: string) => Promise<boolean>;
  constructor(
    readonly engine: string,
    private readonly script: Reply[],
  ) {
    super();
  }
  async send(message: string): Promise<{ text: string }> {
    this.prompts.push(message);
    await new Promise((r) => setTimeout(r, 1));
    const scripted = this.script.shift() ?? 'still working';
    const next = typeof scripted === 'function' ? await scripted() : scripted;
    // A command that could not be spawned spends nothing.
    if (next instanceof Error && next.message.startsWith('spawn ')) throw next;
    this.tokensIn += 100;
    this.tokensOut += 10;
    this.costUsd += 0.1;
    // A refused turn hands out no conversation id; the engine has one once a turn ran.
    if (next instanceof Error) throw next;
    this.conversation ??= `${this.engine}-conv`;
    this.emit('text', next);
    this.emit('result', { result: next });
    return { text: next };
  }
  getStats() {
    return { tokensIn: this.tokensIn, tokensOut: this.tokensOut };
  }
}

/** Hands out a fake host per session, scripted by engine. */
function fakeManager(scripts: Record<string, Reply[][]>, failStart: string[] = []) {
  const starts: Array<Record<string, unknown>> = [];
  const hosts = new Map<string, FakeHost>();
  const adapters = new Map<string, WorkspaceHeldGoal>();
  const stopped: string[] = [];
  return {
    starts,
    hosts,
    stopped,
    async startSession(config: Record<string, unknown>) {
      starts.push(config);
      const engine = String(config.engine);
      if (failStart.includes(engine)) throw new Error(`${engine}: command not found`);
      const host = new FakeHost(engine, scripts[engine]?.shift() ?? ['GOAL COMPLETE']);
      // A resumed conversation keeps its id, and so does one started under an id of the caller's (Claude's).
      const id = config.resumeSessionId ?? config.customSessionId;
      if (typeof id === 'string') host.conversation = id;
      hosts.set(String(config.name), host);
      return { name: config.name } as never;
    },
    async sendMessage() {
      throw new Error('the goal node never sends a chat turn');
    },
    async stopSession(name: string) {
      stopped.push(name);
    },
    getStatus(name: string) {
      const host = hosts.get(name)!;
      return { model: `${host.engine}-model`, stats: { costUsd: host.costUsd } } as never;
    },
    goalSession(name: string, open?: Record<string, unknown>) {
      let a = adapters.get(name);
      if (!a) {
        const host = hosts.get(name)!;
        // Wrapped as the session manager hands it out.
        const loop = new TurnGoalSession(host as never, () => host.conversation, open as never);
        a = new WorkspaceHeldGoal(loop, async () => undefined);
        adapters.set(name, a);
      }
      return a as never;
    },
    /** The hosts in the order they were started. */
    order(): FakeHost[] {
      return starts.map((c) => hosts.get(String(c.name))!);
    },
  };
}

function kernelWith(manager: ReturnType<typeof fakeManager>) {
  return registerDefaultExecutors(new RunKernel({ manager: manager as never, nodeTimeoutMs: 20_000 }));
}

const oneGoal = (over: Record<string, unknown> = {}): WorkflowSpec => ({
  name: 'goal-failover',
  cwd: tmp,
  nodes: [{ id: 'goal', kind: 'goal', objective: 'make the tests pass', engine: 'grok', ...over } as never],
});

describe('a goal with fallbackEngines', () => {
  it('goes on on the next engine when grok stops on its usage limit, carrying where it got to', async () => {
    const m = fakeManager({
      grok: [['Wrote src/a.ts; the tests are next.', new Error(GROK_LIMIT)]],
      agy: [['Ran the tests; they pass.\nGOAL COMPLETE']],
    });
    const kernel = kernelWith(m);
    const done = await kernel.wait(
      (
        await kernel.start(
          oneGoal({ fallbackEngines: ['agy'], tokenBudget: 10_000, capacityRetry: { max: 3, backoffMs: 5 } }),
        )
      ).runId,
    );

    expect(done!.nodes.goal.state).toBe('succeeded');
    expect(m.starts.map((s) => s.engine)).toEqual(['grok', 'agy']);
    const [grok, agy] = m.order();
    // agy's goal: what grok handed over, then the objective.
    const first = agy.prompts[0];
    expect(first).toContain('another coding agent, grok (grok-model)');
    expect(first).toContain('usage limit');
    expect(first).toContain('<previous-agent-reply>\nWrote src/a.ts; the tests are next.\n</previous-agent-reply>');
    expect(first).toContain('make the tests pass');
    expect(grok.prompts).toHaveLength(2);

    const data = done!.nodes.goal.data as GoalNodeData;
    expect(data.failovers).toEqual([{ from: 'grok', to: 'agy', at: expect.any(String), reason: GROK_LIMIT }]);
    expect(data).toMatchObject({ fallback: 1, engine: 'agy', threadId: 'agy-conv', status: 'complete', resumes: 0 });
    // One node, both engines' spend: two grok turns and one agy turn.
    expect(data.costUsd).toBeCloseTo(0.3);
    expect(data.spentBefore).toEqual([{ engine: 'grok', model: 'grok-model', costUsd: expect.closeTo(0.2, 5) }]);
    expect(data.tokensUsed).toBe(330);
    // The run's spend is the node's, every engine's included.
    expect(done!.costUsd).toBeCloseTo(0.3);
    // The run's ledger row splits the spend by the engine that spent it.
    const outcome = readRunOutcomes().find((r) => r.runId === done!.runId)!;
    expect(
      outcome.agents
        .map((a) => [a.engine, Math.round(a.costUsd * 100) / 100])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ['agy', 0.1],
      ['grok', 0.2],
    ]);
  });

  it('waits out the limit as before when every engine is spent, then resumes', async () => {
    const m = fakeManager({
      grok: [[new Error(GROK_LIMIT)]],
      agy: [[new Error('You have exhausted your quota on this model.'), 'GOAL COMPLETE']],
    });
    const kernel = kernelWith(m);
    const done = await kernel.wait(
      (await kernel.start(oneGoal({ fallbackEngines: ['agy'], capacityRetry: { max: 3, backoffMs: 5 } }))).runId,
    );
    expect(done!.nodes.goal.state).toBe('succeeded');
    // grok is set aside after its limit, so agy's limit is waited out on agy's own conversation.
    expect(m.starts.map((s) => s.engine)).toEqual(['grok', 'agy']);
    const data = done!.nodes.goal.data as GoalNodeData;
    expect(data.failovers?.map((f) => `${f.from}>${f.to}`)).toEqual(['grok>agy']);
    expect(data.resumes).toBe(1);
  });

  it('goes back to its own engine, on a new thread, when no engine it could move to starts', async () => {
    // grok refuses the very first turn, so there is no thread to go back to.
    const m = fakeManager({ grok: [[new Error(GROK_LIMIT)], ['GOAL COMPLETE']] }, ['agy']);
    const kernel = kernelWith(m);
    const done = await kernel.wait(
      (await kernel.start(oneGoal({ fallbackEngines: ['agy'], capacityRetry: { max: 3, backoffMs: 5 } }))).runId,
    );
    expect(done!.nodes.goal.state).toBe('succeeded');
    expect(m.starts.map((s) => s.engine)).toEqual(['grok', 'agy', 'grok']);
    const data = done!.nodes.goal.data as GoalNodeData;
    expect(data.failovers).toBeUndefined();
    expect(data).toMatchObject({ engine: 'grok', status: 'complete' });
    expect(data.fallback ?? 0).toBe(0);
    expect(m.order()[2].prompts[0]).toContain('make the tests pass');
  });

  it('without fallbackEngines, resumes the same engine as before', async () => {
    const m = fakeManager({ grok: [[new Error(GROK_LIMIT), 'GOAL COMPLETE']] });
    const kernel = kernelWith(m);
    const done = await kernel.wait((await kernel.start(oneGoal({ capacityRetry: { max: 3, backoffMs: 5 } }))).runId);
    expect(done!.nodes.goal.state).toBe('succeeded');
    expect(m.starts.map((s) => s.engine)).toEqual(['grok']);
    expect((done!.nodes.goal.data as GoalNodeData).failovers).toBeUndefined();
  });

  it('keeps a Codex goal in the sandbox it ran in by default on the engine it moves to', async () => {
    const limit = new Error("You've hit your usage limit.");
    for (const [over, sandboxMode] of [
      [{}, 'workspace-write'],
      [{ sandboxMode: 'danger-full-access' }, undefined],
    ] as const) {
      const m = fakeManager({ 'codex-app': [[limit]], claude: [['GOAL COMPLETE']] });
      const kernel = kernelWith(m);
      const goalSession = m.goalSession;
      m.goalSession = (name: string, open?: Record<string, unknown>) => {
        // A codex-app thread has its id from the start.
        const host = m.hosts.get(name)!;
        host.conversation ??= `${host.engine}-conv`;
        return goalSession(name, open);
      };
      const done = await kernel.wait(
        (await kernel.start(oneGoal({ engine: 'codex', fallbackEngines: ['claude'], ...over }))).runId,
      );
      expect(done!.nodes.goal.state).toBe('succeeded');
      expect(m.starts.map((s) => [s.engine, s.sandboxMode])).toEqual([
        ['codex-app', 'sandboxMode' in over ? over.sandboxMode : undefined],
        ['claude', sandboxMode],
      ]);
    }
  });

  it('fails at once on an engine that is not installed, after trying the fallback engines', async () => {
    // As `spawnEngine` reports it.
    const missing = (bin: string) =>
      new Error(
        `spawn ${bin} ENOENT: ${bin} was not found on the PATH of the clawo process. Install it, or add its directory to that PATH`,
      );
    const slow = { capacityRetry: { max: 20, backoffMs: 60_000 } };
    const alone = fakeManager({ grok: [[missing('grok')]] });
    let kernel = kernelWith(alone);
    let done = await kernel.wait((await kernel.start(oneGoal(slow))).runId);
    expect(done!.nodes.goal.error).toMatch(
      /grok could not be started: spawn grok ENOENT: grok was not found.*Install it/,
    );
    expect((done!.nodes.goal.data as GoalNodeData).resumes).toBe(0);

    const moves = fakeManager({ grok: [[missing('grok')]], agy: [['GOAL COMPLETE']] });
    kernel = kernelWith(moves);
    done = await kernel.wait((await kernel.start(oneGoal({ ...slow, fallbackEngines: ['agy'] }))).runId);
    expect(done!.nodes.goal.state).toBe('succeeded');
    // grok did nothing, so nothing is said of a usage limit or of its work.
    expect(moves.order()[1].prompts[0]).not.toContain('another coding agent');

    const none = fakeManager({ grok: [[missing('grok')]], agy: [[missing('agy')]] });
    kernel = kernelWith(none);
    done = await kernel.wait((await kernel.start(oneGoal({ ...slow, fallbackEngines: ['agy'] }))).runId);
    expect(done!.nodes.goal.error).toMatch(/could not be started: spawn agy ENOENT/);
  });

  it('says so when it is the working directory that is missing, and retries an engine that has run a turn', async () => {
    const gone = path.join(tmp, 'gone');
    const m = fakeManager({ grok: [[new Error('spawn grok ENOENT')]] });
    let kernel = kernelWith(m);
    let done = await kernel.wait((await kernel.start(oneGoal({ cwd: gone }))).runId);
    expect(done!.nodes.goal.error).toContain(`the working directory ${gone} does not exist`);

    // An engine CLI its own updater is replacing is missing for a moment.
    const updating = fakeManager({ grok: [['started', new Error('spawn grok ENOENT'), 'GOAL COMPLETE']] });
    kernel = kernelWith(updating);
    done = await kernel.wait((await kernel.start(oneGoal({ capacityRetry: { max: 3, backoffMs: 5 } }))).runId);
    expect(done!.nodes.goal.state).toBe('succeeded');
    expect((done!.nodes.goal.data as GoalNodeData).resumes).toBe(1);
  });

  it('retries a turn whose error output only quotes a program that could not be started', async () => {
    const stderr = 'Grok exited with code 1: MCP server docs failed: spawn npx ENOENT\nerror: connection reset';
    const m = fakeManager({ grok: [[new Error(stderr), new Error('spawn npx ENOENT\nreset'), 'GOAL COMPLETE']] });
    const kernel = kernelWith(m);
    const done = await kernel.wait((await kernel.start(oneGoal({ capacityRetry: { max: 3, backoffMs: 5 } }))).runId);
    expect(done!.nodes.goal.state).toBe('succeeded');
    expect((done!.nodes.goal.data as GoalNodeData).resumes).toBe(2);
  });

  it('waits for the reset the first engine gave when the one it moved to cannot run, or gives none', async () => {
    const always = (message: string) => Array.from({ length: 30 }, () => new Error(message));
    for (const [agy, max, resumes] of [
      ['spawn agy ENOENT', 20, 1],
      // It may be back any time, so it is asked again until the last attempt, which waits for grok.
      ['You have exhausted your quota on this model.', 3, 3],
    ] as const) {
      const real = Date.now;
      let skew = 0;
      // Every pause is taken at once: the clock jumps to the end of each announced wait.
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + skew);
      try {
        const resets = real() + 360 * 60_000;
        const grok = async () =>
          Date.now() < resets
            ? new Error('You have hit your usage limit. Try again in 360 minutes')
            : 'Done.\nGOAL COMPLETE';
        const m = fakeManager({ grok: [[grok], [grok]], agy: [always(agy), always(agy)] });
        const logger = {
          info: (msg: string) => void (skew += Number(/resuming in (\d+)ms/.exec(msg)?.[1] ?? 0)),
          warn: () => {},
          error: () => {},
          debug: () => {},
        };
        const kernel = registerDefaultExecutors(
          new RunKernel({ manager: m as never, nodeTimeoutMs: 1e9, logger: logger as never }),
        );
        const run = await kernel.start(
          oneGoal({ fallbackEngines: ['agy'], capacityRetry: { max, backoffMs: 60_000 } }),
        );
        const done = await kernel.wait(run.runId);
        expect(done!.nodes.goal.error).toBeUndefined();
        expect(m.starts.map((s) => s.engine)).toEqual(['grok', 'agy', 'grok']);
        expect((done!.nodes.goal.data as GoalNodeData).resumes).toBe(resumes);
        expect(skew).toBeLessThan(6.2 * 3_600_000);
      } finally {
        clock.mockRestore();
      }
    }
  });

  it('is set from the goal template, and only to goal engines that hold what the goal asks', () => {
    const spec = goalWorkflow({ task: 'x', cwd: tmp, engine: 'grok', fallbackEngines: ['codex', 'acp:kimi-code'] });
    expect(spec.nodes[0]).toMatchObject({ kind: 'goal', fallbackEngines: ['codex', 'acp:kimi-code'] });
    expect(() => validateSpec(spec)).not.toThrow();
    expect(() => validateSpec(oneGoal({ fallbackEngines: ['custom:zcode'] }))).toThrow(/a goal runs on engine/);
    expect(() => validateSpec(oneGoal({ fallbackEngines: ['acp'] }))).toThrow(/names its preset/);
    expect(() => validateSpec(oneGoal({ fallbackEngines: ['codex'], disallowedTools: ['web_fetch'] }))).toThrow(
      /disallowedTools is not supported on engine 'codex'/,
    );
    expect(() =>
      validateSpec({
        name: 'f',
        nodes: [
          {
            id: 'fan',
            kind: 'fanout',
            prompt: 'p',
            agents: [{ name: 'a', engine: 'grok', objective: 'o', fallbackEngines: ['gpt'] }],
          } as never,
        ],
      }),
    ).toThrow(/agent 'a' runs a goal, and fallbackEngines/);
  });
});

describe('what a goal was told, when its engine or its process goes', () => {
  const retry = { capacityRetry: { max: 3, backoffMs: 5 } };
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 1000 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
    expect(cond()).toBe(true);
  };
  /** A turn that ends when the test says how. */
  const heldTurn = () => {
    let end!: (r: string | Error) => void;
    const ended = new Promise<string | Error>((r) => (end = r));
    return { turn: () => ended, end };
  };
  const consumed = (runId: string) =>
    readEvents(runId).flatMap((e) => (e.type === 'steer_consumed' ? [[e.node, e.count]] : []));
  const RULE = 'do not touch the public API';

  it('gives the next engine the steers the one before took, read or still waiting for its next turn', async () => {
    const first = heldTurn();
    const third = heldTurn();
    const m = fakeManager({ grok: [[first.turn, 'Kept the API.', third.turn]] });
    const kernel = kernelWith(m);
    const run = await kernel.start(oneGoal({ fallbackEngines: ['agy'], ...retry }));
    const taken = async (text: string) => {
      kernel.steer(run.runId, text);
      const adapter = m.goalSession(String(m.starts[0].name)) as unknown as TurnGoalSession;
      await until(() => adapter.undelivered().includes(text));
    };
    await until(() => m.order()[0]?.prompts.length === 1);
    await taken(RULE);
    first.end('Wrote src/a.ts.');
    await until(() => m.order()[0].prompts.length === 3);
    await taken('log every round');
    third.end(new Error(GROK_LIMIT));
    const done = await kernel.wait(run.runId);
    expect(done!.nodes.goal.state).toBe('succeeded');
    const [grok, agy] = m.order();
    expect(grok.prompts[1]).toContain(RULE);
    expect(agy.prompts[0]).toContain(RULE);
    expect(agy.prompts[0]).toContain('log every round');
    expect(agy.prompts[0]).toContain('another coding agent, grok');
    expect(consumed(run.runId)).toEqual([['goal', 2]]);
  });

  it('gives a reopened session the steer that waited when the engine exited', async () => {
    const first = heldTurn();
    const m = fakeManager({ grok: [['Wrote src/a.ts.', first.turn], ['GOAL COMPLETE']] });
    const kernel = kernelWith(m);
    const run = await kernel.start(oneGoal(retry));
    await until(() => m.order()[0]?.prompts.length === 2);
    kernel.steer(run.runId, RULE);
    const adapter = m.goalSession(String(m.starts[0].name)) as unknown as TurnGoalSession;
    await until(() => adapter.undelivered().length === 1);
    m.order()[0].emit('close', 1);
    first.end(new Error('grok exited with code 1'));
    const done = await kernel.wait(run.runId);
    expect(done!.nodes.goal.state).toBe('succeeded');
    expect(m.starts[1].resumeSessionId).toBe('grok-conv');
    expect(m.order()[1].prompts[0]).toContain(RULE);
    expect(consumed(run.runId)).toEqual([['goal', 1]]);
  });

  it('sets the goal again on a new conversation when its session closes in the wait after a refused first turn', async () => {
    const m = fakeManager({ grok: [[new Error(GROK_LIMIT)], ['GOAL COMPLETE']] });
    const kernel = kernelWith(m);
    const run = await kernel.start(oneGoal({ capacityRetry: { max: 3, backoffMs: 400 } }));
    await until(() => (loadRun(run.runId)?.nodes.goal.data as GoalNodeData | undefined)?.resumes === 1);
    m.order()[0].emit('close', 0);
    const done = await kernel.wait(run.runId);
    expect(done!.nodes.goal.state).toBe('succeeded');
    expect(m.starts).toHaveLength(2);
    expect(m.starts[1].resumeSessionId).toBeUndefined();
    expect(m.order()[1].prompts[0]).toContain('make the tests pass');
  });

  it('puts the goal on its forum again on the next engine, with what the user posted', async () => {
    const first = heldTurn();
    const m = fakeManager({ grok: [[first.turn]] });
    const kernel = kernelWith(m);
    const run = await kernel.start({ ...oneGoal({ fallbackEngines: ['agy'], ...retry }), forum: true });
    await until(() => m.order()[0]?.prompts.length === 1);
    await forumRuntimePost(run.runId, { from: 'user', title: 'INFO: the schema', body: 'never touch the schema' });
    first.end(new Error(GROK_LIMIT));
    const done = await kernel.wait(run.runId);
    expect(done!.nodes.goal.state).toBe('succeeded');
    const agy = m.order()[1].prompts[0];
    expect(agy).toContain('You are "goal", one agent of a team that shares a forum');
    expect(agy).toContain('--title "TAG: one-line summary"');
    expect(agy.split('never touch the schema')).toHaveLength(2);
    expect(agy.indexOf('never touch the schema')).toBeLessThan(agy.indexOf('You are "goal"'));
    expect(agy).toContain('make the tests pass');
  });

  it('steers into a resumed goal the posts it had not had, and records them only then', async () => {
    const m = fakeManager({ grok: [['Wrote src/a.ts.', new Error(GROK_LIMIT)]] });
    const kernel = kernelWith(m);
    const slow = { capacityRetry: { max: 3, backoffMs: 60_000 } };
    const run = await kernel.start({ ...oneGoal(slow), forum: true });
    await until(() => (loadRun(run.runId)?.nodes.goal.data as GoalNodeData | undefined)?.status === 'usageLimited');
    await forumRuntimePost(run.runId, { from: 'user', title: 'INFO: the database', body: 'use postgres' });
    forumPost(forumSpoolDir(run.runId), 'tester', { title: 'ASK @goal which port?' });
    await kernel.shutdown();
    // More than one hand-over holds, posted while nothing ran.
    for (let i = 1; i <= 22; i++) await forumRuntimePost(run.runId, { from: 'user', title: `INFO: rule ${i}.` });

    // A turn for each hand-over: a steer that waits is answered before the goal ends.
    const m2 = fakeManager({ grok: [['GOAL COMPLETE', 'GOAL COMPLETE', 'GOAL COMPLETE']] });
    const kernel2 = kernelWith(m2);
    const vias = () =>
      forumSnapshot(run.runId).events.flatMap((e) => (e.type === 'delivered' && e.who === 'goal' ? [e.via] : []));
    expect(vias()).toEqual([]);
    await kernel2.resume(run.runId);
    const done = await kernel2.wait(run.runId);
    expect(done!.nodes.goal.state).toBe('succeeded');
    const said = m2.order()[0].prompts.join('\n');
    for (const text of ['use postgres', 'ASK @goal which port?', 'INFO: rule 1.', 'INFO: rule 22.']) {
      expect(said).toContain(text);
    }
    expect(vias()).toHaveLength(24);
    expect(vias()).not.toContain('brief');
  }, 20_000);

  it('keeps the posts a refused turn carried for the goal a later process resumes', async () => {
    const first = heldTurn();
    const m = fakeManager({ grok: [[first.turn, new Error(GROK_LIMIT)]] });
    const kernel = kernelWith(m);
    const run = await kernel.start({ ...oneGoal({ capacityRetry: { max: 3, backoffMs: 60_000 } }), forum: true });
    await until(() => m.order()[0]?.prompts.length === 1);
    await forumRuntimePost(run.runId, { from: 'user', title: 'INFO: the database', body: 'use postgres' });
    forumPost(forumSpoolDir(run.runId), 'tester', { title: 'ASK @goal which port?' });
    const adapter = m.goalSession(String(m.starts[0].name)) as unknown as TurnGoalSession;
    await until(() => adapter.undelivered().length === 2);
    first.end('Wrote src/a.ts.');
    await until(() => (loadRun(run.runId)?.nodes.goal.data as GoalNodeData | undefined)?.status === 'usageLimited');
    expect(m.order()[0].prompts[1]).toContain('use postgres');
    const vias = () =>
      forumSnapshot(run.runId).events.flatMap((e) => (e.type === 'delivered' && e.who === 'goal' ? [e.via] : []));
    expect(vias()).toEqual([]);
    await kernel.shutdown();

    const m2 = fakeManager({ grok: [['GOAL COMPLETE', 'GOAL COMPLETE']] });
    const kernel2 = kernelWith(m2);
    await kernel2.resume(run.runId);
    expect((await kernel2.wait(run.runId))!.nodes.goal.state).toBe('succeeded');
    const said = m2.order()[0].prompts.join('\n');
    expect(said).toContain('use postgres');
    expect(said).toContain('which port?');
    expect(vias()).toHaveLength(2);
  });

  it('puts a long message of the user in front of the next engine, and says when one is cut', async () => {
    const first = heldTurn();
    const last = heldTurn();
    const m = fakeManager({
      grok: [[first.turn, 'Read them.', new Error(GROK_LIMIT)]],
      agy: [[new Error('You have exhausted your quota on this model.')]],
      cursor: [[last.turn, 'GOAL COMPLETE']],
    });
    const kernel = kernelWith(m);
    const run = await kernel.start(oneGoal({ fallbackEngines: ['agy', 'cursor'], ...retry }));
    await until(() => m.order()[0]?.prompts.length === 1);
    const long = `NEVER touch the schema. ${'x'.repeat(1_600)} END-LONG`;
    const longer = `Write the notes. ${'y'.repeat(3_000)} END-LONGER`;
    kernel.steer(run.runId, longer);
    kernel.steer(run.runId, long);
    const adapter = m.goalSession(String(m.starts[0].name)) as unknown as TurnGoalSession;
    await until(() => adapter.undelivered().length === 2);
    first.end('Wrote src/a.ts.');
    await until(() => m.starts.length === 3);
    const moved = m.goalSession(String(m.starts[2].name)) as unknown as TurnGoalSession;
    await until(() => moved.undelivered().length > 0);
    last.end('GOAL COMPLETE');
    const done = await kernel.wait(run.runId);
    expect(done!.nodes.goal.state).toBe('succeeded');
    const [, agy, cursor] = m.order();
    for (const host of [agy, cursor]) {
      expect(host.prompts[0]).toContain('END-LONG');
      expect(host.prompts[0]).toContain('Write the notes.');
      expect(host.prompts[0]).toMatch(/y\n\[cut to fit; the whole message follows/);
      expect(host.prompts[0]).toContain('make the tests pass');
    }
    // The cut one follows whole, once, on the engine that finishes the goal.
    expect(cursor.prompts.join('\n').split('END-LONGER')).toHaveLength(2);
    expect(cursor.prompts.join('\n').split('END-LONG\n')).toHaveLength(2);
  });

  it('gives back every steer from the first one a failed turn left unread', async () => {
    const first = heldTurn();
    const second = heldTurn();
    const m = fakeManager({ opencode: [[first.turn, second.turn]] });
    const kernel = kernelWith(m);
    const run = await kernel.start(oneGoal({ engine: 'opencode', capacityRetry: { max: 0, backoffMs: 5 } }));
    await until(() => m.order()[0]?.prompts.length === 1);
    kernel.steer(run.runId, 'STEER-X');
    const adapter = m.goalSession(String(m.starts[0].name)) as unknown as TurnGoalSession;
    await until(() => adapter.undelivered().length === 1);
    first.end('Wrote src/a.ts.');
    const host = m.order()[0];
    await until(() => host.prompts.length === 2);
    const midTurn: string[] = [];
    host.deliverMidTurn = async (text) => (midTurn.push(text), true);
    kernel.steer(run.runId, 'STEER-Y');
    await until(() => midTurn.length === 1);
    second.end(new Error(GROK_LIMIT));
    await kernel.wait(run.runId);
    // Counted by the run as the first of the log's steers, so none counts while X is unread.
    expect(consumed(run.runId)).toEqual([]);
  });
});

describe('a goal that moves to another engine, after a crash', () => {
  /** `m` with the goal on `engine` set only through `hook`: it may hold the set, or refuse it. */
  function hookSetGoal(
    m: ReturnType<typeof fakeManager>,
    hooks: Record<string, () => Promise<void>>,
  ): ReturnType<typeof fakeManager> {
    const goalSession = m.goalSession;
    m.goalSession = (name: string, open?: Record<string, unknown>) => {
      const a = goalSession(name, open) as unknown as TurnGoalSession & { hooked?: boolean };
      const hook = hooks[m.hosts.get(name)!.engine];
      if (hook && !a.hooked) {
        a.hooked = true;
        const set = a.setGoal.bind(a);
        a.setGoal = async (p) => (await hook(), set(p));
      }
      return a as never;
    };
    return m;
  }
  const gate = () => {
    let reached!: () => void;
    let open!: () => void;
    const at = new Promise<void>((r) => (reached = r));
    const held = new Promise<void>((r) => (open = r));
    return { at, open, hold: () => (reached(), held) };
  };
  /** Stop the process at this point, as a crash would: the checkpoint is frozen, then the executors stop. */
  async function crash(kernel: RunKernel, release: () => void): Promise<void> {
    const stopped = kernel.shutdown();
    release();
    await stopped;
  }
  const grokThenLimit = (): Reply[] => ['Wrote src/a.ts; the tests are next.', new Error(GROK_LIMIT)];

  it("resumes on the engine it was moving from, on that engine's thread, when it dies while the next one takes the goal", async () => {
    const g = gate();
    const m = hookSetGoal(fakeManager({ grok: [grokThenLimit()] }), { claude: g.hold });
    const kernel = kernelWith(m);
    const run = await kernel.start(oneGoal({ fallbackEngines: ['claude'], capacityRetry: { max: 3, backoffMs: 5 } }));
    await g.at;
    // Claude's session is open and its goal is being set: the checkpoint is still grok's.
    expect(m.starts.map((c) => c.engine)).toEqual(['grok', 'claude']);
    const during = loadRun(run.runId)!.nodes.goal.data as GoalNodeData;
    expect(during).toMatchObject({ engine: 'grok', threadId: 'grok-conv', status: 'usageLimited' });
    expect(during.fallback).toBeUndefined();
    expect(during.carried).toBeUndefined();
    expect(during.handedOver).toBeUndefined();
    await crash(kernel, g.open);

    // The resumed process: grok's thread is reopened, refuses again, and the move is made again.
    const m2 = fakeManager({ grok: [[new Error(GROK_LIMIT)]], claude: [['Ran the tests; they pass.\nGOAL COMPLETE']] });
    const kernel2 = kernelWith(m2);
    await kernel2.resume(run.runId);
    const done = await kernel2.wait(run.runId);
    expect(m2.starts.map((c) => [c.engine, c.resumeSessionId])).toEqual([
      ['grok', 'grok-conv'],
      ['claude', undefined],
    ]);
    expect(done!.nodes.goal.state).toBe('succeeded');
    const data = done!.nodes.goal.data as GoalNodeData;
    expect(data.failovers?.map((f) => `${f.from}>${f.to}`)).toEqual(['grok>claude']);
    expect(data).toMatchObject({ fallback: 1, engine: 'claude', status: 'complete' });
  });

  it('resumes on the engine it was moving from when it dies while a later engine takes the goal', async () => {
    const g = gate();
    const m = hookSetGoal(fakeManager({ grok: [grokThenLimit()] }), {
      // Claude does not take the goal; agy is taking it when the process dies.
      claude: async () => {
        throw new Error('claude: not logged in');
      },
      agy: g.hold,
    });
    const kernel = kernelWith(m);
    const run = await kernel.start(
      oneGoal({ fallbackEngines: ['claude', 'agy'], capacityRetry: { max: 3, backoffMs: 5 } }),
    );
    await g.at;
    expect(m.starts.map((c) => c.engine)).toEqual(['grok', 'claude', 'agy']);
    const during = loadRun(run.runId)!.nodes.goal.data as GoalNodeData;
    expect(during).toMatchObject({ engine: 'grok', threadId: 'grok-conv' });
    expect(during.fallback).toBeUndefined();
    await crash(kernel, g.open);

    const m2 = fakeManager({ grok: [['GOAL COMPLETE']] });
    const kernel2 = kernelWith(m2);
    await kernel2.resume(run.runId);
    const done = await kernel2.wait(run.runId);
    expect(m2.starts.map((c) => [c.engine, c.resumeSessionId])).toEqual([['grok', 'grok-conv']]);
    expect(done!.nodes.goal.state).toBe('succeeded');
    expect((done!.nodes.goal.data as GoalNodeData).failovers).toBeUndefined();
  });

  it('resumes on the engine it moved to, on its thread, once that engine has the goal', async () => {
    const m = fakeManager({ grok: [grokThenLimit()] });
    // Claude's first turn never ends: the goal is set there, and the process dies during the turn.
    const kernel = kernelWith({
      ...m,
      async startSession(config: Record<string, unknown>) {
        const r = await m.startSession(config);
        if (config.engine === 'claude') m.hosts.get(String(config.name))!.send = () => new Promise(() => undefined);
        return r;
      },
    });
    const run = await kernel.start(oneGoal({ fallbackEngines: ['claude'], capacityRetry: { max: 3, backoffMs: 5 } }));
    let moved: GoalNodeData | undefined;
    for (let i = 0; i < 400 && !moved; i++) {
      const data = loadRun(run.runId)?.nodes.goal.data as GoalNodeData | undefined;
      if (data?.fallback === 1) moved = data;
      else await new Promise((r) => setTimeout(r, 5));
    }
    expect(moved).toMatchObject({ engine: 'claude', fallback: 1, status: 'active' });
    const thread = moved!.threadId;
    expect(thread).toMatch(/^[0-9a-f-]{36}$/);
    await kernel.shutdown();

    const m2 = fakeManager({ claude: [['GOAL COMPLETE']] });
    const kernel2 = kernelWith(m2);
    await kernel2.resume(run.runId);
    const done = await kernel2.wait(run.runId);
    expect(m2.starts.map((c) => [c.engine, c.resumeSessionId])).toEqual([['claude', thread]]);
    expect(done!.nodes.goal.state).toBe('succeeded');
    expect((done!.nodes.goal.data as GoalNodeData).failovers?.map((f) => `${f.from}>${f.to}`)).toEqual(['grok>claude']);
  });
});

describe("a read-only goal whose fallbackEngines are the defaults file's", () => {
  const savedConfig = process.env.CLAWO_CONFIG;
  beforeEach(() => {
    process.env.CLAWO_CONFIG = path.join(tmp, 'config.json');
  });
  afterEach(() => {
    if (savedConfig === undefined) delete process.env.CLAWO_CONFIG;
    else process.env.CLAWO_CONFIG = savedConfig;
  });
  const writeDefaults = (config: Record<string, unknown>) =>
    fs.writeFileSync(process.env.CLAWO_CONFIG!, JSON.stringify(config));
  const fanoutGoal = (agent: Record<string, unknown>): WorkflowSpec => ({
    name: 'ro-fan',
    cwd: tmp,
    nodes: [{ id: 'fan', kind: 'fanout', prompt: 'p', agents: [{ name: 'a', objective: 'o', ...agent }] } as never],
  });

  it('is refused at start when they name Claude Code, as its own list naming it is', async () => {
    writeDefaults({ engines: { grok: { fallbackEngines: ['claude'] } } });
    const readOnly = oneGoal({ sandboxMode: 'read-only' });
    expect(() => validateSpec(readOnly)).toThrow(/read-only' is not supported on a Claude Code goal.*defaults file/);
    const m = fakeManager({});
    await expect(kernelWith(m).start(readOnly)).rejects.toThrow(/Claude Code goal/);
    expect(m.starts).toEqual([]);
    // The general defaults count too, and so does a fan-out agent that runs a goal.
    writeDefaults({ defaults: { fallbackEngines: ['agy', 'claude'] } });
    expect(() => validateSpec(readOnly)).toThrow(/Claude Code goal/);
    expect(() => validateSpec(fanoutGoal({ engine: 'grok', sandboxMode: 'read-only' }))).toThrow(
      /agent 'a' runs a goal, and sandboxMode 'read-only' is not supported on a Claude Code goal/,
    );
    // The goal's own list replaces the defaults file's; a goal that writes may go on on Claude Code.
    expect(() => validateSpec(oneGoal({ sandboxMode: 'read-only', fallbackEngines: ['agy'] }))).not.toThrow();
    expect(() =>
      validateSpec(fanoutGoal({ engine: 'grok', sandboxMode: 'read-only', fallbackEngines: ['agy'] })),
    ).not.toThrow();
    expect(() => validateSpec(oneGoal())).not.toThrow();
  });

  it('never opens Claude Code when the defaults file names it after the start', async () => {
    // Started with no defaults file; grok's first turn never ends, and the process dies during it.
    const m = fakeManager({});
    const kernel = kernelWith({
      ...m,
      async startSession(config: Record<string, unknown>) {
        const r = await m.startSession(config);
        m.hosts.get(String(config.name))!.send = () => new Promise(() => undefined);
        return r;
      },
    });
    const run = await kernel.start(oneGoal({ sandboxMode: 'read-only', capacityRetry: { max: 3, backoffMs: 5 } }));
    for (let i = 0; i < 400 && m.starts.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(m.starts.map((s) => s.engine)).toEqual(['grok']);
    await kernel.shutdown();

    // The defaults file now sends grok's sessions on to Claude Code, and grok is at its limit.
    writeDefaults({ engines: { grok: { fallbackEngines: ['claude'] } } });
    const m2 = fakeManager({ grok: [[new Error(GROK_LIMIT)]], claude: [['GOAL COMPLETE']] });
    const kernel2 = kernelWith(m2);
    await kernel2.resume(run.runId);
    const done = await kernel2.wait(run.runId);
    expect(m2.starts.map((s) => s.engine)).not.toContain('claude');
    expect(done!.nodes.goal.state).toBe('failed');
    expect(done!.nodes.goal.error).toMatch(/read-only' is not supported on a Claude Code goal/);
  });
});

describe('the nodes that start sessions', () => {
  it('give an agent, a fan-out agent and a fan-out goal agent the fallbackEngines their spec names', async () => {
    const m = fakeManager({ grok: [['GOAL COMPLETE']] });
    const kernel = kernelWith({
      ...m,
      async sendMessage() {
        return { output: 'done', events: [] } as never;
      },
      getStatus(name: string) {
        const host = m.hosts.get(name);
        return { model: 'm', stats: { turns: 1, turnsSucceeded: 1, costUsd: host?.costUsd ?? 0 } } as never;
      },
    } as never);
    const done = await kernel.wait(
      (
        await kernel.start({
          name: 'mode-sessions',
          cwd: tmp,
          nodes: [
            { id: 'impl', kind: 'agent', engine: 'grok', prompt: 'p', fallbackEngines: ['codex'] },
            {
              id: 'fan',
              kind: 'fanout',
              prompt: 'p',
              agents: [
                { name: 'turn', engine: 'grok', fallbackEngines: ['agy'] },
                { name: 'goal', engine: 'grok', objective: 'o', fallbackEngines: ['opencode'] },
              ],
            },
          ],
        } as never)
      ).runId,
    );
    expect(done!.state).toBe('completed');
    const byName = (needle: string) => m.starts.find((s) => String(s.name).includes(needle));
    expect(byName('impl')?.fallbackEngines).toEqual(['codex']);
    expect(byName('-turn')?.fallbackEngines).toEqual(['agy']);
    // The goal agent runs as a child goal run: the field is on its goal node.
    const child = loadRun((done!.nodes.fan.data as { goalRuns: Record<string, string> }).goalRuns.goal);
    expect(child?.spec.nodes[0]).toMatchObject({ kind: 'goal', fallbackEngines: ['opencode'] });
  });
});
