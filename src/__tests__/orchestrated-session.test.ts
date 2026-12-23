/**
 * Orchestrated sessions (`executor`): the session's own model plans and talks,
 * an executor session on another engine does the work. The protocol functions
 * of src/orchestrator.ts, and the rounds the session manager runs on scripted
 * sessions.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { TURN_NOTE_RE } from '../turn-limits.js';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  CostBreakdown,
  EffortLevel,
  ISession,
  SessionConfig,
  SessionSendOptions,
  SessionStats,
  TurnResult,
} from '../types.js';
import {
  executorTasks,
  normalizeExecutorSpec,
  plannerMessage,
  reportMessage,
  withoutTasks,
  REPORT_CHARS,
} from '../orchestrator.js';
import { readRunLedger } from '../run-ledger.js';
import { streamSend } from '../turn-stream.js';

const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-orch-home-'));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
const { SessionManager } = await import('../session-manager.js');
type SessionManager = InstanceType<typeof SessionManager>;

afterAll(() => fs.rmSync(FAKE_HOME, { recursive: true, force: true }));

// ─── The protocol ────────────────────────────────────────────────────────────

describe('the executor spec', () => {
  it('reads "engine", "engine:model", "acp:<preset>" and an object', () => {
    expect(normalizeExecutorSpec('codex')).toEqual({ engine: 'codex' });
    expect(normalizeExecutorSpec(' codex:gpt-5.5 ')).toEqual({ engine: 'codex', model: 'gpt-5.5' });
    expect(normalizeExecutorSpec('acp:kimi-code')).toEqual({ engine: 'acp', acpAgent: 'kimi-code' });
    expect(normalizeExecutorSpec('custom:zcode')).toEqual({ engine: 'custom', customEngine: 'zcode' });
    expect(normalizeExecutorSpec({ engine: 'claude', model: 'opus', effort: 'high', maxRounds: 5 })).toEqual({
      engine: 'claude',
      model: 'opus',
      effort: 'high',
      maxRounds: 5,
    });
  });

  it('refuses an unknown engine, an unknown field, a round count out of range, an ACP executor with no preset', () => {
    expect(() => normalizeExecutorSpec('gpt')).toThrow(/executor engine must be one of/);
    expect(() => normalizeExecutorSpec({ engine: 'codex', cwd: '/x' })).toThrow(/takes no cwd/);
    expect(() => normalizeExecutorSpec({ engine: 'codex', maxRounds: 0 })).toThrow(/maxRounds/);
    expect(() => normalizeExecutorSpec({ engine: 'codex', maxRounds: 2.5 })).toThrow(/maxRounds/);
    expect(() => normalizeExecutorSpec({ engine: 'codex', effort: 'huge' })).toThrow(/effort/);
    expect(() => normalizeExecutorSpec('acp')).toThrow(/names its preset/);
    expect(() => normalizeExecutorSpec(42)).toThrow(/executor must be/);
  });
});

describe('the planner protocol', () => {
  it("puts the brief, naming the executor and the directory, ahead of the user's message", () => {
    const text = plannerMessage('Add a subtract function', { engine: 'codex', model: 'gpt-5.5' }, '/repo');
    expect(text).toMatch(/^<orchestrator-brief>/);
    expect(text).toContain('codex (gpt-5.5)');
    expect(text).toContain('/repo');
    expect(text.endsWith('\nAdd a subtract function')).toBe(true);
  });

  it('reads every task block in order, and shows the user the reply without them', () => {
    const reply =
      'I will split it.\n<executor-task>\nWrite a.ts\n</executor-task>\n\n\n<EXECUTOR-TASK>Write b.ts</EXECUTOR-TASK>\nThen check.';
    expect(executorTasks(reply)).toEqual(['Write a.ts', 'Write b.ts']);
    expect(withoutTasks(reply)).toBe('I will split it.\n\nThen check.');
    expect(executorTasks('<executor-task>   </executor-task> no work')).toEqual([]);
  });

  it('reports each task with its outcome, cut at its limit, and says when the last round is over', () => {
    const long = 'x'.repeat(REPORT_CHARS + 50);
    const text = reportMessage(
      [
        { task: 'a', ok: true, output: 'done a' },
        { task: 'b', ok: false, output: long, error: 'tests failed' },
      ],
      { lastRound: false, executor: 's-executor' },
    );
    expect(text).toContain('<executor-report task="1" ok="true">\ndone a\n</executor-report>');
    expect(text).toContain('task="2" ok="false"');
    expect(text).toContain('[… cut]');
    expect(text).toContain('Error: tests failed');
    expect(text).toMatch(/Send another <executor-task> if more is needed/);
    expect(reportMessage([{ task: 'a', ok: true, output: '' }], { lastRound: true, executor: 'e' })).toMatch(
      /last round .* answer the user now/,
    );
  });
});

// ─── The rounds ──────────────────────────────────────────────────────────────

/** A session that answers from a script: each reply is a string, or a function of the message. */
class ScriptedSession extends EventEmitter implements ISession {
  /** Its sends take `plan`. */
  readonly planPerSend = true;
  sends: Array<{ message: string; options?: SessionSendOptions }> = [];
  replies: Array<string | ((message: string) => string | Promise<string>)> = [];
  turns = 0;
  costUsd = 0;
  stopped = false;
  interrupts = 0;
  /** Tool calls each turn reports to its stream before the reply. */
  toolEvents: unknown[] = [];
  constructor(
    readonly engine: string,
    readonly config: SessionConfig,
  ) {
    super();
  }
  get isReady() {
    return true;
  }
  get isPaused() {
    return false;
  }
  get isBusy() {
    return false;
  }
  async start(): Promise<this> {
    const hold = startHolds.get(this.config.name!);
    if (hold) await hold;
    return this;
  }
  stop(): void {
    this.stopped = true;
  }
  pause(): void {}
  resume(): void {}
  interruptRun(): boolean {
    this.interrupts++;
    return true;
  }
  async send(message: string | unknown[], options?: SessionSendOptions): Promise<TurnResult> {
    // The turn's limits note (turn-limits.test.ts) is left out of what the session records.
    const text = String(message).replace(TURN_NOTE_RE, '');
    this.sends.push({ message: text, options });
    const next = this.replies.shift() ?? 'ok';
    const reply = typeof next === 'function' ? await next(text) : next;
    this.toolEvents.forEach((e) => options?.callbacks?.onToolUse?.(e));
    if (reply) options?.callbacks?.onText?.(reply);
    this.turns++;
    this.costUsd += 0.25;
    return { text: reply, event: { type: 'result', result: reply } };
  }
  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    return {
      turns: this.turns,
      turnsSucceeded: this.turns,
      toolCalls: 0,
      toolErrors: 0,
      tokensIn: this.turns * 100,
      tokensOut: this.turns * 10,
      cachedTokens: 0,
      costUsd: this.costUsd,
      isReady: true,
      startTime: null,
      lastActivity: null,
      contextPercent: 5,
      retries: 0,
      uptime: 1,
    };
  }
  getHistory(): Array<{ time: string; type: string; event: unknown }> {
    return [];
  }
  getCost(): CostBreakdown {
    return {
      model: 'mock-model',
      tokensIn: 0,
      tokensOut: 0,
      cachedTokens: 0,
      pricing: { inputPer1M: 0, outputPer1M: 0, cachedPer1M: 0 },
      breakdown: { inputCost: 0, cachedCost: 0, outputCost: 0 },
      totalUsd: this.costUsd,
    };
  }
  async compact(): Promise<TurnResult> {
    return { text: '', event: { type: 'result' } };
  }
  getEffort(): EffortLevel {
    return 'auto';
  }
  setEffort(): void {}
  resolveModel(alias: string): string {
    return alias;
  }
}

/** A start that waits for this promise, by session name. */
const startHolds = new Map<string, Promise<void>>();

let tmpDir: string;
let mgr: SessionManager;
let byName: Map<string, ScriptedSession[]>;
const savedRuns = process.env.CLAWO_RUNS_DIR;

function newManager(): SessionManager {
  const m = new SessionManager({
    claudeBin: 'mock-claude',
    maxConcurrentSessions: 8,
    sessionTtlMinutes: 120,
    defaultPermissionMode: 'acceptEdits',
    defaultEffort: 'auto',
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (m as any)._createSession = (engine: string, config: SessionConfig): ISession => {
    const s = new ScriptedSession(engine, config);
    byName.set(config.name!, [...(byName.get(config.name!) ?? []), s]);
    return s;
  };
  return m;
}

/** The live session the manager made for `name` last. */
const live = (name: string): ScriptedSession => byName.get(name)!.at(-1)!;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-orch-'));
  process.env.CLAWO_RUNS_DIR = path.join(tmpDir, 'runs');
  byName = new Map();
  mgr = newManager();
});

afterEach(async () => {
  await mgr.shutdown();
  if (savedRuns === undefined) delete process.env.CLAWO_RUNS_DIR;
  else process.env.CLAWO_RUNS_DIR = savedRuns;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const start = (extra: Partial<SessionConfig> = {}) =>
  mgr.startSession({
    name: 'o',
    cwd: tmpDir,
    engine: 'agy',
    model: 'gemini-4-neon-high',
    executor: 'codex:gpt-5.5',
    noSessionPersistence: true,
    ...extra,
  });

describe('an orchestrated session', () => {
  it('starts its executor beside it, and plans read-only unless told how to work', async () => {
    const info = await start();
    expect(info.executor).toMatchObject({ session: 'o-executor', engine: 'codex', model: 'gpt-5.5' });
    expect(live('o').config.sandboxMode).toBe('read-only');
    expect(live('o-executor')).toMatchObject({ engine: 'codex' });
    expect(live('o-executor').config).toMatchObject({ cwd: tmpDir, executorOf: 'o', model: 'gpt-5.5' });
    expect(mgr.getStatus('o-executor').executorOf).toBe('o');

    await mgr.startSession({
      name: 'w',
      cwd: tmpDir,
      engine: 'agy',
      executor: 'codex',
      sandboxMode: 'workspace-write',
      noSessionPersistence: true,
    });
    expect(live('w').config.sandboxMode).toBe('workspace-write');

    // Claude Code's read-only mode presents a plan for approval: its planner runs dontAsk instead.
    await mgr.startSession({ name: 'c', cwd: tmpDir, engine: 'claude', executor: 'codex', noSessionPersistence: true });
    expect(live('c').config).toMatchObject({ permissionMode: 'dontAsk' });
    expect(live('c').config.sandboxMode).toBeUndefined();

    // Skipping permission checks would undo dontAsk: a planner that reads only never skips them.
    await mgr.startSession({
      name: 'd',
      cwd: tmpDir,
      engine: 'claude',
      executor: 'codex',
      dangerouslySkipPermissions: true,
      noSessionPersistence: true,
    });
    expect(live('d').config).toMatchObject({ permissionMode: 'dontAsk' });
    expect(live('d').config.dangerouslySkipPermissions).toBeUndefined();
  });

  it('holds its executor to the tools the session denies', async () => {
    await start({ engine: 'claude', executor: 'grok', disallowedTools: ['WebFetch'] });
    expect(live('o-executor').config.disallowedTools).toEqual(['WebFetch']);
  });

  it('starts its executor again under the tools denied since, with the next task', async () => {
    await start({ engine: 'claude', executor: 'claude' });
    const first = live('o-executor');
    const update = (tools: { allowedTools?: string[]; disallowedTools?: string[] }) => {
      // The conversation its engine goes on with.
      Object.assign(live('o'), { sessionId: 'planner' });
      return mgr.updateTools('o', { ...tools, merge: true });
    };
    await update({ allowedTools: ['Read'] });
    expect(first.stopped).toBe(false);
    await update({ disallowedTools: ['WebFetch'] });
    live('o').replies.push('<executor-task>\nadd it\n</executor-task>', 'Done.');
    expect((await mgr.sendMessage('o', 'add a flag')).output).toBe('Done.');
    expect(live('o-executor')).not.toBe(first);
    expect(live('o-executor').config.disallowedTools).toEqual(['WebFetch']);
    expect(live('o-executor').sends).toHaveLength(1);
  });

  it('refuses an executor engine that cannot be held to the tools the session denies', async () => {
    const denied = { engine: 'claude' as const, disallowedTools: ['WebFetch'] };
    await expect(start({ ...denied, executor: 'codex' })).rejects.toThrow(
      /executor: codex cannot be held to the tools the session denies \(WebFetch/,
    );
    await expect(start({ ...denied, executor: { engine: 'claude', engines: ['agy:x'] } })).rejects.toThrow(/agy:x/);
    await expect(start({ ...denied, executor: { engine: 'grok', fallbackEngines: ['codex'] } })).rejects.toThrow(
      /executor: codex/,
    );
    expect(byName.size).toBe(0);
  });

  it('keeps of an executor in the defaults file what can be held to the tools the session denies', async () => {
    const saved = process.env.CLAWO_CONFIG;
    process.env.CLAWO_CONFIG = path.join(tmpDir, 'config.json');
    const withDefault = async (executor: unknown) => {
      fs.writeFileSync(process.env.CLAWO_CONFIG!, JSON.stringify({ defaults: { executor } }));
      await mgr.startSession({
        name: 'f',
        cwd: tmpDir,
        engine: 'claude',
        disallowedTools: ['Bash'],
        noSessionPersistence: true,
      });
      const spec = live('f').config.executor;
      await mgr.stopSession('f');
      return spec;
    };
    try {
      expect(await withDefault({ engine: 'claude', engines: ['codex', 'grok'] })).toEqual({
        engine: 'claude',
        engines: ['grok'],
      });
      expect(await withDefault('codex')).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.CLAWO_CONFIG;
      else process.env.CLAWO_CONFIG = saved;
    }
  });

  it('answers on the planner alone when it hands out no task', async () => {
    await start();
    live('o').replies.push('It is a TypeScript project.');
    const out = await mgr.sendMessage('o', 'What is this repo?');
    expect(out.output).toBe('It is a TypeScript project.');
    expect(out.orchestration).toEqual({ executor: 'o-executor', rounds: 0, tasks: [] });
    expect(live('o').sends[0].message).toMatch(/^<orchestrator-brief>[\s\S]*\nWhat is this repo\?$/);
    expect(live('o-executor').sends).toEqual([]);
  });

  it("streams the planner's and the executor's text and tool calls, the executor's tagged as such", async () => {
    await start();
    live('o').replies.push('<executor-task>Add subtract</executor-task>', 'Done.');
    live('o-executor').replies.push('added subtract');
    live('o-executor').toolEvents.push({ type: 'item.completed', item: { id: 'i1', type: 'file_change' } });
    const events: Array<[string, unknown]> = [];
    await streamSend(
      (event, data) => events.push([event, data]),
      (callbacks) => mgr.sendMessage('o', 'Add a subtract function', callbacks),
    );
    expect(events.map(([e, d]) => [e, (d as { source?: string }).source])).toEqual([
      ['text', undefined],
      ['tool_use', 'executor'],
      ['text', 'executor'],
      ['text', undefined],
      ['result', undefined],
    ]);
    expect(events[1][1]).toMatchObject({ name: 'file_change', id: 'i1' });
    expect(events[2][1]).toEqual({ text: 'added subtract', source: 'executor' });
    // The planner's next turn goes on in the same stream, on a paragraph of its own.
    expect(events[3][1]).toEqual({ text: '\n\nDone.' });
    expect(events[4][1]).toMatchObject({ ok: true, output: 'Done.', orchestration: { rounds: 1 } });
  });

  it('runs a task on the executor, reports it back, and returns what the planner then says', async () => {
    await start();
    live('o').replies.push('On it.\n<executor-task>Add subtract to math.ts</executor-task>', (m) =>
      m.includes('added subtract') ? 'Done: subtract is in math.ts.' : 'no report',
    );
    live('o-executor').replies.push('added subtract');
    const out = await mgr.sendMessage('o', 'Add a subtract function');

    expect(live('o-executor').sends.map((s) => s.message)).toEqual(['Add subtract to math.ts']);
    expect(live('o').sends[1].message).toContain('<executor-report task="1" ok="true">\nadded subtract');
    expect(out.output).toBe('Done: subtract is in math.ts.');
    expect(out.orchestration).toMatchObject({
      rounds: 1,
      tasks: [{ task: 'Add subtract to math.ts', ok: true, output: 'added subtract' }],
    });
    // Two planner turns and one executor turn, each with its own ledger row.
    expect(out.usage?.costUsd).toBeCloseTo(0.75);
    expect(readRunLedger({ session: 'o' })).toHaveLength(2);
    expect(readRunLedger({ session: 'o-executor' })).toHaveLength(1);
    // The conversation record holds what the user said and the answer, not the protocol.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const transcript = (mgr as any).sessions.get('o').transcript;
    expect(JSON.stringify(transcript)).toContain('Add a subtract function');
    expect(JSON.stringify(transcript)).not.toContain('orchestrator-brief');
    expect(JSON.stringify(transcript)).not.toContain('executor-report');
  });

  it('stops handing out tasks after maxRounds, telling the planner so on the last report', async () => {
    await start({ executor: { engine: 'codex', maxRounds: 2 } });
    const always = () => 'More.\n<executor-task>again</executor-task>';
    live('o').replies.push(always, always, always);
    const out = await mgr.sendMessage('o', 'Keep going');
    expect(live('o-executor').sends).toHaveLength(2);
    expect(live('o').sends[2].message).toMatch(/last round of executor work/);
    expect(out.orchestration).toMatchObject({ rounds: 2, stoppedAtMaxRounds: true });
    expect(out.output).toBe('More.');
  });

  it('is interrupted on the executor while a task runs, and goes no further', async () => {
    await start();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    live('o').replies.push('<executor-task>long job</executor-task>');
    live('o-executor').replies.push(async () => {
      await held;
      return 'stopped half way';
    });
    const sent = mgr.sendMessage('o', 'Do the long job');
    await new Promise((r) => setTimeout(r, 20));
    expect(await mgr.interruptSession('o')).toEqual({ interrupted: true });
    expect(live('o-executor').interrupts).toBe(1);
    release();
    const out = await sent;
    expect(out.error).toBe('interrupted');
    expect(live('o').sends).toHaveLength(1);
  });

  it('holds the planner and the executor together to the spend cap', async () => {
    await start({ maxBudgetUsd: 0.4 });
    live('o').replies.push('<executor-task>spend</executor-task>');
    await expect(mgr.sendMessage('o', 'go')).rejects.toThrow(/budget/i);
    expect(live('o-executor').sends).toHaveLength(1);
    expect(live('o').sends).toHaveLength(1);
  });

  it('runs a plan-only send on the planner alone, with no brief', async () => {
    await start();
    await mgr.sendMessage('o', 'Plan the change', { plan: true });
    expect(live('o').sends[0].message).toBe('Plan the change');
  });

  it('stops its executor with it, and starts it again for a task after it was stopped alone', async () => {
    await start();
    await mgr.stopSession('o-executor');
    live('o').replies.push('<executor-task>after the stop</executor-task>', 'fine');
    await mgr.sendMessage('o', 'go');
    expect(byName.get('o-executor')).toHaveLength(2);
    expect(live('o-executor').sends.map((s) => s.message)).toEqual(['after the stop']);
    await mgr.stopSession('o');
    expect(live('o-executor').stopped).toBe(true);
    expect(mgr.hasSession('o-executor')).toBe(false);
  });

  it('runs orchestrated sends one at a time', async () => {
    await start();
    live('o').replies.push(
      '<executor-task>first</executor-task>',
      'one done',
      '<executor-task>second</executor-task>',
      'two done',
    );
    const [a, b] = await Promise.all([mgr.sendMessage('o', 'one'), mgr.sendMessage('o', 'two')]);
    expect([a.output, b.output]).toEqual(['one done', 'two done']);
    expect(live('o-executor').sends.map((s) => s.message)).toEqual(['first', 'second']);
  });

  it('refuses an executor on an executor, and a name taken by another session', async () => {
    await expect(
      mgr.startSession({ name: 'x', cwd: tmpDir, engine: 'agy', executor: 'codex', executorOf: 'y' }),
    ).rejects.toThrow(/cannot have an executor/);
    await mgr.startSession({ name: 'z-executor', cwd: tmpDir, engine: 'codex', noSessionPersistence: true });
    await expect(
      mgr.startSession({ name: 'z', cwd: tmpDir, engine: 'agy', executor: 'codex', noSessionPersistence: true }),
    ).rejects.toThrow(/is not the executor of 'z'/);
    expect(mgr.hasSession('z')).toBe(false);
  });

  it("keeps what a stopped executor spent under the planner's cap", async () => {
    await start({ maxBudgetUsd: 1.0 });
    live('o').replies.push('<executor-task>a</executor-task>', 'done a');
    await mgr.sendMessage('o', 'go'); // planner 0.5 + executor 0.25
    await mgr.stopSession('o-executor');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((mgr as any)._treeSpentUsd('o', (mgr as any).sessions.get('o'))).toBeCloseTo(0.75);
    live('o').replies.push('<executor-task>b</executor-task>', 'done b');
    await expect(mgr.sendMessage('o', 'again')).rejects.toThrow(/budget/i);
  });

  it('runs no task an interrupt came for while the executor started again', async () => {
    await start();
    await mgr.stopSession('o-executor');
    let open!: () => void;
    startHolds.set('o-executor', new Promise<void>((r) => (open = r)));
    live('o').replies.push('<executor-task>long task</executor-task>');
    const sent = mgr.sendMessage('o', 'go');
    for (let i = 0; i < 100 && !byName.get('o-executor')?.[1]; i++) await new Promise((r) => setTimeout(r, 5));
    await mgr.interruptSession('o');
    open();
    startHolds.delete('o-executor');
    const out = await sent;
    expect(out.error).toBe('interrupted');
    expect(live('o-executor').sends).toEqual([]);
  });

  it('refuses a reply schema and a worktree of its own, and holds an ACP planner to plan', async () => {
    await expect(start({ jsonSchema: '{"type":"object"}' })).rejects.toThrow(
      /executor and jsonSchema cannot be combined/,
    );
    await expect(start({ worktree: true })).rejects.toThrow(/executor and worktree cannot be combined/);
    await mgr.startSession({
      name: 'a',
      cwd: tmpDir,
      engine: 'acp',
      acpAgent: 'kimi-code',
      executor: 'codex',
      noSessionPersistence: true,
    });
    expect(live('a').config.permissionMode).toBe('plan');
  });

  it('takes no executor or delegation from the defaults file for its executor', async () => {
    const file = path.join(tmpDir, 'clawo-config.json');
    fs.writeFileSync(file, JSON.stringify({ defaults: { executor: 'codex', delegation: true } }));
    const saved = process.env.CLAWO_CONFIG;
    process.env.CLAWO_CONFIG = file;
    try {
      await mgr.startSession({ name: 'd', cwd: tmpDir, engine: 'claude', noSessionPersistence: true });
      expect(mgr.getStatus('d').executor).toMatchObject({ session: 'd-executor', engine: 'codex' });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const executor = (mgr as any).sessions.get('d-executor').config as SessionConfig;
      expect(executor.executor).toBeUndefined();
      expect(executor.delegation).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.CLAWO_CONFIG;
      else process.env.CLAWO_CONFIG = saved;
    }
  });

  it('clears its send chain once a send is done, and is not idle while its executor works', async () => {
    await start();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const m = mgr as any;
    let finish!: (s: string) => void;
    live('o').replies.push('<executor-task>slow</executor-task>', 'all done');
    live('o-executor').replies.push(() => new Promise<string>((r) => (finish = r)));
    const sent = mgr.sendMessage('o', 'go');
    for (let i = 0; i < 100 && !live('o-executor').sends.length; i++) await new Promise((r) => setTimeout(r, 5));
    m.sessions.get('o').lastActivity = 0;
    m.pluginConfig.sessionTtlMinutes = 0;
    m._cleanupIdleSessions();
    expect(mgr.hasSession('o')).toBe(true);
    finish('did it');
    expect((await sent).output).toBe('all done');
    expect(m.sessions.get('o').sendChain).toBeUndefined();
    m.sessions.get('o').lastActivity = 0;
    m.sessions.get('o-executor').lastActivity = 0;
    m._cleanupIdleSessions();
    expect(mgr.hasSession('o')).toBe(false);
  });

  it('hands out no further task once it is stopped, and starts no executor again', async () => {
    await start();
    let release!: () => void;
    live('o').replies.push('<executor-task>one</executor-task><executor-task>two</executor-task>');
    live('o-executor').replies.push(() => new Promise<string>((r) => (release = () => r('half'))));
    const sent = mgr.sendMessage('o', 'go').then(
      (r) => r.error,
      (e: Error) => e.message,
    );
    for (let i = 0; i < 100 && !release; i++) await new Promise((r) => setTimeout(r, 5));
    const stop = mgr.stopSession('o');
    release();
    await stop;
    expect(await sent).toMatch(/Session 'o' was stopped/);
    expect(byName.get('o-executor')).toHaveLength(1);
    expect(live('o-executor').sends).toHaveLength(1);
    expect(mgr.listSessions()).toEqual([]);
  });

  it('stops an executor that was still starting when the session was stopped', async () => {
    await start();
    await mgr.stopSession('o-executor');
    let open!: () => void;
    startHolds.set('o-executor', new Promise<void>((r) => (open = r)));
    live('o').replies.push('<executor-task>long task</executor-task>');
    const sent = mgr.sendMessage('o', 'go').then(
      (r) => r.error,
      (e: Error) => e.message,
    );
    for (let i = 0; i < 100 && !byName.get('o-executor')?.[1]; i++) await new Promise((r) => setTimeout(r, 5));
    await mgr.stopSession('o');
    open();
    startHolds.delete('o-executor');
    expect(await sent).toMatch(/Session 'o' was stopped/);
    expect(live('o-executor').stopped).toBe(true);
    expect(live('o-executor').sends).toEqual([]);
    expect(mgr.listSessions()).toEqual([]);
  });
});
