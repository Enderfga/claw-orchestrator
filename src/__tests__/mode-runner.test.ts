/**
 * The mode runner against a scripted host: what each route sends where, the
 * child a source route starts and stops, the run clawo's route starts and
 * waits for, and the `ModeResult` each comes back with — members and spend,
 * status, verdict, branch, a long text written to a file. Nothing spawns.
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { ModeTemplateInput } from '../kernel/templates/modes.js';
import type { RunRecord, WorkflowSpec } from '../kernel/types.js';

// clawo's templates are another unit's: two stand-ins, each a single agent node whose output is the answer.
vi.mock('../kernel/templates/modes.js', async (importOriginal) => {
  // The real module's other exports (its template names, its defaults) stay; only the builders are stubs.
  const actual = await importOriginal<typeof import('../kernel/templates/modes.js')>();
  const template =
    (verb: string) =>
    (input: ModeTemplateInput): WorkflowSpec => ({
      name: `mode-${verb}`,
      cwd: input.cwd,
      nodes: [
        { id: 'work', kind: 'agent', prompt: input.task, engine: input.engines[0] as never },
        { id: 'answer', kind: 'agent', prompt: 'answer', engine: input.engines[0] as never },
        { id: 'gate', kind: 'router', routes: [] },
      ],
    });
  return {
    ...actual,
    MODE_TEMPLATES: { boost: template('boost'), review: template('review'), 'best-of-n': template('bon') },
  };
});

const { runMode, MODE_TEXT_CHARS, childLimits, sessionLimits, modeTimeoutMs, instructionFor } =
  await import('../mode-runner.js');
const { parseModeSpec } = await import('../modes.js');
type Host = import('../mode-runner.js').ModeHost;
type View = import('../mode-runner.js').ModeSessionView;
import { AGY_NATIVE_MODES } from '../persistent-agy-session.js';
import { CLAUDE_NATIVE_MODES } from '../persistent-session.js';
import { CODEX_NATIVE_MODES } from '../persistent-codex-session.js';
import { CODEX_APP_NATIVE_MODES } from '../persistent-codex-app-session.js';
import { GROK_NATIVE_MODES } from '../persistent-grok-session.js';
import { CODEBUDDY_ACP_NATIVE_MODES, CODEBUDDY_REVIEW_INSTRUCTION } from '../codebuddy-acp-extension.js';
import { TRAECLI_ACP_NATIVE_MODES, TRAECLI_REVIEW_INSTRUCTION } from '../traecli-acp-extension.js';
import { QODER_ACP_NATIVE_MODES, QODER_BATCH_INSTRUCTION } from '../qoder-acp-extension.js';
import type { EngineQuota, SendOptions, SendResult, SessionConfig } from '../types.js';

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'clawo-mode-runner-'));
const savedRuns = process.env.CLAWO_RUNS_DIR;
process.env.CLAWO_RUNS_DIR = path.join(ROOT, 'runs');
afterAll(() => {
  if (savedRuns === undefined) delete process.env.CLAWO_RUNS_DIR;
  else process.env.CLAWO_RUNS_DIR = savedRuns;
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const MIN = 60_000;

/** A host whose sessions and runs are scripted, and which records every call. */
class FakeHost implements Host {
  calls: Array<{ op: string; args: unknown[] }> = [];
  views = new Map<string, View>();
  reply: SendResult = { output: 'the answer', events: [], usage: { tokensIn: 100, tokensOut: 20, costUsd: 0.5 } };
  agents?: { conversations: number; tokensIn: number; tokensOut: number; costUsd: number };
  sendThrows?: Error;
  childSpend = { model: 'gemini-3.8-flash', tokensIn: 300, tokensOut: 40, costUsd: 1.25 };
  quota?: EngineQuota;
  run: Partial<RunRecord> = { state: 'completed', outcome: 'unverified', costUsd: 0.75 };
  runEnds = true;
  outputs: Record<string, string> = { answer: 'what the run found' };
  interrupt?: () => Promise<void>;
  released = 0;
  started: WorkflowSpec[] = [];
  /** The pieces of background work `stopBackground` finds running. */
  background = 0;
  /** Runs before a start returns: what happens while a child or a run starts. */
  whileStarting?: () => Promise<void>;

  private note(op: string, ...args: unknown[]): void {
    this.calls.push({ op, args });
  }
  ops(): string[] {
    return this.calls.map((c) => c.op);
  }
  call(op: string): unknown[] {
    return this.calls.find((c) => c.op === op)!.args;
  }

  session(name: string): View {
    return this.views.get(name)!;
  }
  defaults() {
    return {};
  }
  async readQuota(engine: string): Promise<EngineQuota | undefined> {
    this.note('readQuota', engine);
    return this.quota;
  }
  async sendOwn(name: string, message: string, options: SendOptions, onDispatch?: () => void) {
    this.note('sendOwn', name, message, options);
    onDispatch?.();
    if (this.sendThrows) {
      this.ownSpent += this.spentOnThrow;
      throw this.sendThrows;
    }
    return { result: this.reply, ...(this.agents ? { memberUsage: this.agents } : {}) };
  }
  async startChild(parent: string, spec: unknown) {
    this.note('startChild', parent, spec);
    await this.whileStarting?.();
  }
  async sendChild(name: string, message: string, options: SendOptions) {
    this.note('sendChild', name, message, options);
    if (this.sendThrows) throw this.sendThrows;
    return { result: this.reply, ...(this.agents ? { memberUsage: this.agents } : {}) };
  }
  /** What the session itself has spent so far; a send that throws may have spent before it did. */
  ownSpent = 0;
  spentOnThrow = 0;
  spend(name: string) {
    return this.views.has(name)
      ? { model: 'own-model', tokensIn: 0, tokensOut: 0, costUsd: this.ownSpent }
      : this.childSpend;
  }
  async stopChild(name: string) {
    this.note('stopChild', name);
  }
  async interruptChild(name: string) {
    this.note('interruptChild', name);
  }
  childName(parent: string, verb: string) {
    return `${parent}-${verb}-1`;
  }
  async startRun(spec: WorkflowSpec, opts: { cwd: string; parentSession: string }): Promise<RunRecord> {
    this.note('startRun', spec, opts);
    this.started.push(spec);
    await this.whileStarting?.();
    return { runId: 'run-1', state: 'running', nodes: {} } as unknown as RunRecord;
  }
  /** A run that does not end by itself: what waits for it, until a cancel ends it. */
  private waiting: Array<(r: RunRecord) => void> = [];
  waitRun(runId: string): Promise<RunRecord | undefined> {
    this.note('waitRun', runId);
    if (!this.runEnds) return new Promise((resolve) => this.waiting.push(resolve));
    return Promise.resolve({ runId, nodes: {}, ...this.run } as RunRecord);
  }
  runRecord(runId: string): RunRecord | undefined {
    return { runId, nodes: {}, ...this.run, state: 'cancelled' } as RunRecord;
  }
  cancelRun(runId: string) {
    this.note('cancelRun', runId);
    this.run = { ...this.run, state: 'cancelled' };
    this.runEnds = true;
    for (const resolve of this.waiting.splice(0)) resolve(this.runRecord(runId)!);
  }
  nodeOutput(_runId: string, nodeId: string) {
    return this.outputs[nodeId];
  }
  /** The run ledger's rows for the run, by agent. */
  members: import('../modes.js').ModeMember[] = [
    { name: 'run-1-work', engine: 'codex', tokensIn: 10, tokensOut: 2, costUsd: 0.5 },
    { name: 'run-1-answer', engine: 'claude', tokensIn: 5, tokensOut: 1, costUsd: 0.25 },
  ];
  runMembers() {
    return this.members;
  }
  /** How each live child's agent runs, by name, as `checkAgent` reads it. */
  agentsOf = new Map<string, import('../mode-runner.js').ModeCheckAgent>();
  checkAgent(name: string) {
    return this.agentsOf.get(name);
  }
  async verify(cwd: string, contract: unknown, baseSha: string | undefined, agent?: unknown) {
    this.note('verify', cwd, contract, baseSha, agent);
    return { passed: true };
  }
  async hold(name: string) {
    this.note('hold', name);
    return () => {
      this.released++;
    };
  }
  onInterrupt(name: string, cancel: () => Promise<void>) {
    this.note('onInterrupt', name);
    this.interrupt = cancel;
    return () => {
      this.interrupt = undefined;
    };
  }
  async stopBackground(name: string) {
    this.note('stopBackground', name);
    const n = this.background;
    this.background = 0;
    return n;
  }
}

let host: FakeHost;

function view(name: string, engine: string, extra: Partial<View> = {}, config: Partial<SessionConfig> = {}): void {
  host.views.set(name, {
    engine: engine.split(':')[0] as View['engine'],
    target: engine,
    config: {
      name,
      cwd: ROOT,
      permissionMode: 'acceptEdits',
      engine: engine.split(':')[0],
      ...config,
    } as SessionConfig,
    cwd: ROOT,
    readOnly: false,
    nativeModes:
      engine === 'agy'
        ? AGY_NATIVE_MODES
        : engine === 'claude'
          ? CLAUDE_NATIVE_MODES
          : engine === 'codex'
            ? CODEX_NATIVE_MODES
            : engine === 'grok'
              ? GROK_NATIVE_MODES
              : undefined,
    ...extra,
  });
}

beforeEach(() => {
  host = new FakeHost();
});

// ─── native ─────────────────────────────────────────────────────────────────

describe('the native route', () => {
  it("runs the session's own turn through the entry's command, waiting for background work, at the verb's time", async () => {
    view('a', 'agy');
    host.agents = { conversations: 3, tokensIn: 60, tokensOut: 10, costUsd: 0.3 };
    let dispatched = 0;
    const out = await runMode(host, 'a', 'build it', {}, 'boost', () => dispatched++);
    const [, message, options] = host.call('sendOwn') as [string, string, SendOptions];
    expect(message).toBe('build it');
    expect(options).toMatchObject({ command: 'boost', timeout: 60 * MIN, awaitBackground: true });
    expect(options.mode).toBeUndefined();
    expect(dispatched).toBe(1);
    expect(host.ops()).not.toContain('startChild');
    expect(out.output).toBe('the answer');
    expect(out.error).toBeUndefined();
    expect(out.mode).toMatchObject({
      verb: 'boost',
      route: { kind: 'native', engine: 'agy', command: 'boost' },
      text: 'the answer',
      costUsd: 0.5,
      status: 'done',
    });
    // The session's own share, and the agents its turn started, apart.
    expect(out.mode!.members).toEqual([
      { name: 'a', engine: 'agy', model: 'own-model', role: 'boost', tokensIn: 40, tokensOut: 10, costUsd: 0.2 },
      {
        name: 'a-agents',
        engine: 'agy',
        role: '3 agents its turn started',
        tokensIn: 60,
        tokensOut: 10,
        costUsd: 0.3,
      },
    ]);
  });

  it("runs Claude Code's review at the level asked for, high by default", async () => {
    view('c', 'claude');
    await runMode(host, 'c', 'the auth change', {}, 'review');
    expect((host.call('sendOwn')[2] as SendOptions).command).toBe('code-review high');
    host.calls = [];
    await runMode(host, 'c', 'the auth change', {}, { verb: 'review', level: 'max' });
    expect((host.call('sendOwn')[2] as SendOptions).command).toBe('code-review max');
    await expect(runMode(host, 'c', 'x', {}, { verb: 'review', level: 'ultra' })).rejects.toThrow(/paid cloud/);
  });

  it("gives an entry's instruction after the task, and a review level only to an entry that takes one", async () => {
    view('b', 'acp:codebuddy', { nativeModes: CODEBUDDY_ACP_NATIVE_MODES });
    await runMode(host, 'b', 'the auth change', {}, 'review');
    const [, message, options] = host.call('sendOwn') as [string, string, SendOptions];
    expect(options.command).toBe('code-review');
    expect(message).toBe(`the auth change\n\n${CODEBUDDY_REVIEW_INSTRUCTION}`);
    host.calls = [];
    view('q', 'acp:qoder', { nativeModes: QODER_ACP_NATIVE_MODES });
    await runMode(host, 'q', 'add JSDoc to src/', {}, 'swarm');
    const [, batchMessage, batchOptions] = host.call('sendOwn') as [string, string, SendOptions];
    expect(batchOptions).toMatchObject({ command: 'batch', awaitBackground: true });
    expect(batchMessage).toBe(`add JSDoc to src/\n\n${QODER_BATCH_INSTRUCTION}`);
    host.calls = [];
    view('t', 'acp:traecli', { nativeModes: TRAECLI_ACP_NATIVE_MODES });
    await runMode(host, 't', 'the auth change', {}, 'review');
    const [, traeMessage, traeOptions] = host.call('sendOwn') as [string, string, SendOptions];
    expect(traeOptions.command).toBe('review');
    expect(traeMessage).toBe(`the auth change\n\n${TRAECLI_REVIEW_INSTRUCTION}`);
  });

  it("runs Claude Code's workflow as a plain turn on a session started with ultracode", async () => {
    view('c', 'claude', {}, { ultracode: true });
    const out = await runMode(host, 'c', 'migrate the API', {}, 'ultracode');
    const options = host.call('sendOwn')[2] as SendOptions;
    expect(options.command).toBeUndefined();
    expect(options).toMatchObject({ awaitBackground: true, timeout: 60 * MIN });
    expect(out.mode!.route).toMatchObject({ kind: 'native', setting: 'ultracode' });
    // A saved workflow by name goes in the message.
    await runMode(host, 'c', 'migrate the API', {}, { verb: 'workflow', workflow: 'migrate' });
    expect(host.calls.filter((c) => c.op === 'sendOwn')[1].args[1]).toMatch(/^Run the saved workflow 'migrate'/);
  });

  it('takes the mode’s time over the send’s, and the send’s over the verb’s default', async () => {
    view('a', 'agy');
    await runMode(host, 'a', 'x', { timeout: 9 * MIN }, 'teamwork');
    await runMode(host, 'a', 'x', { timeout: 9 * MIN }, { verb: 'teamwork', timeoutMinutes: 3 });
    await runMode(host, 'a', 'x', {}, 'teamwork');
    expect(host.calls.filter((c) => c.op === 'sendOwn').map((c) => (c.args[2] as SendOptions).timeout)).toEqual([
      9 * MIN,
      3 * MIN,
      240 * MIN,
    ]);
  });

  it('checks a contract the caller gave once the turn is done', async () => {
    view('a', 'agy');
    const contract = { checks: [{ id: 't', type: 'command', cmd: 'true' }] } as never;
    const out = await runMode(host, 'a', 'x', {}, { verb: 'boost', contract });
    expect(host.call('verify')[1]).toBe(contract);
    expect(out.mode!.verdict).toBe('verified');
  });

  it('refuses before anything runs: plan, a command of the send’s own', async () => {
    view('a', 'agy');
    await expect(runMode(host, 'a', 'x', { plan: true }, 'boost')).rejects.toThrow(/plan and mode/);
    await expect(runMode(host, 'a', 'x', { command: 'teamwork' }, 'boost')).rejects.toThrow(/command and mode/);
    await expect(runMode(host, 'a', 'x', {}, 'nonsense')).rejects.toThrow(/unknown mode/);
    expect(host.calls).toEqual([]);
  });

  it('passes a refusal of the turn on, and returns a turn cut at its deadline or its cap', async () => {
    view('a', 'agy');
    host.sendThrows = new Error("there is no command /boost on agy (session 'a')");
    await expect(runMode(host, 'a', 'x', {}, 'boost')).rejects.toThrow(/there is no command/);
    host.sendThrows = new Error('Timeout waiting for Antigravity response');
    expect((await runMode(host, 'a', 'x', {}, 'boost')).mode).toMatchObject({ status: 'timedOut' });
    host.sendThrows = new Error('Budget exceeded for session "a" (agy): spent $2.0000 of $1.0000 cap.');
    host.ownSpent = 0.5;
    host.spentOnThrow = 1.5;
    const capped = await runMode(host, 'a', 'x', {}, 'boost');
    expect(capped.mode).toMatchObject({ status: 'budgetLimited' });
    expect(capped.error).toMatch(/Budget exceeded/);
    // The turn stopped at the cap has no result to read its spend from: the session's spend since the mode began.
    expect(capped.mode!.costUsd).toBeCloseTo(1.5, 9);
    expect(capped.usage?.costUsd).toBeCloseTo(1.5, 9);
    // A turn that returned, its background work then stopped at the engine's own cap: the session's spend,
    // which is more than the launch turn reported.
    host.sendThrows = undefined;
    host.reply = { ...host.reply, usage: { tokensIn: 1, tokensOut: 1, costUsd: 0.15 }, budgetLimited: true };
    host.ownSpent = 0;
    const launched = host.sendOwn.bind(host);
    host.sendOwn = async (...a: Parameters<typeof launched>) => {
      const r = await launched(...a);
      host.ownSpent = 3.04;
      return r;
    };
    const stopped = await runMode(host, 'a', 'x', {}, 'boost');
    expect(stopped.mode!.costUsd).toBeCloseTo(3.04, 9);
  });
});

// ─── source ─────────────────────────────────────────────────────────────────

describe('the source route', () => {
  it('runs the mode in a child on the engine that has it, holds the session, and stops the child', async () => {
    view('cx', 'grok');
    const out = await runMode(host, 'cx', 'speed up the parser', {}, 'boost');
    // The interrupt is wired before the child starts, so one that comes while it starts reaches it.
    expect(host.ops()).toEqual(['readQuota', 'hold', 'onInterrupt', 'startChild', 'sendChild', 'stopChild']);
    expect(host.call('readQuota')).toEqual(['agy']);
    expect(host.call('startChild')).toEqual(['cx', { name: 'cx-boost-1', target: { engine: 'agy' } }]);
    const [child, message, options] = host.call('sendChild') as [string, string, SendOptions];
    expect(child).toBe('cx-boost-1');
    expect(message).toBe('speed up the parser');
    expect(options).toMatchObject({ command: 'boost', awaitBackground: true, timeout: 60 * MIN });
    expect(host.call('stopChild')).toEqual(['cx-boost-1']);
    expect(host.released).toBe(1);
    expect(host.interrupt).toBeUndefined();
    expect(out.mode).toMatchObject({
      route: { kind: 'source', engine: 'agy', session: 'cx-boost-1' },
      costUsd: 1.25,
      status: 'done',
    });
    expect(out.usage).toEqual({ tokensIn: 300, tokensOut: 40, costUsd: 1.25 });
    expect(out.mode!.members[0]).toMatchObject({ name: 'cx-boost-1', engine: 'agy', model: 'gemini-3.8-flash' });
  });

  it('interrupts the child when the session is interrupted', async () => {
    view('cx', 'grok');
    let release!: () => void;
    host.sendChild = async (name, message, options) => {
      host.calls.push({ op: 'sendChild', args: [name, message, options] });
      await new Promise<void>((r) => (release = r));
      return { result: host.reply };
    };
    const running = runMode(host, 'cx', 'x', {}, 'boost');
    await vi.waitFor(() => expect(host.interrupt).toBeDefined());
    await host.interrupt!();
    expect(host.call('interruptChild')).toEqual(['cx-boost-1']);
    release();
    await running;
  });

  it("runs Claude Code's workflow in a child with ultracode when the session runs without it", async () => {
    view('c', 'claude');
    const out = await runMode(host, 'c', 'x', {}, 'workflow');
    expect(host.call('startChild')[1]).toEqual({ name: 'c-workflow-1', target: { engine: 'claude' }, ultracode: true });
    expect((host.call('sendChild')[2] as SendOptions).command).toBeUndefined();
    expect(out.mode!.route.reason).toMatch(/without ultracode/);
  });

  it('names a model in the route, not on the send', async () => {
    view('cx', 'grok');
    await runMode(host, 'cx', 'x', {}, 'boost@agy:gemini-3.8-flash');
    expect(host.call('startChild')[1]).toMatchObject({ target: { engine: 'agy', model: 'gemini-3.8-flash' } });
    await expect(runMode(host, 'cx', 'x', { model: 'gpt-5.5' }, 'boost')).rejects.toThrow(/name it in the route/);
  });

  it('returns what a child that spent and failed came to, and passes on one that failed before spending', async () => {
    view('cx', 'grok');
    host.reply = {
      output: 'partial',
      events: [],
      error: 'the agy process exited with code 3 before the turn finished',
    };
    const out = await runMode(host, 'cx', 'x', {}, 'boost');
    expect(out.error).toMatch(/exited with code 3/);
    expect(out.mode).toMatchObject({ status: 'failed', text: 'partial' });
    expect(host.ops()).toContain('stopChild');
    host.sendThrows = new Error('agy is not installed');
    host.childSpend = { ...host.childSpend, costUsd: 0 };
    await expect(runMode(host, 'cx', 'x', {}, 'boost')).rejects.toThrow(/not installed/);
  });

  it('does not call an engine whose quota is used up, under auto', async () => {
    view('cx', 'grok');
    host.quota = {
      engine: 'agy',
      windows: [{ name: 'weekly', remainingPercent: 0 }],
      source: 'agy /usage',
      readAt: new Date().toISOString(),
    };
    const out = await runMode(host, 'cx', 'x', {}, 'boost');
    expect(out.mode!.route).toMatchObject({ kind: 'clawo' });
    expect(out.mode!.route.reason).toMatch(/agy's quota is used up/);
    // Named, it is called whatever the quota says.
    host.calls = [];
    await runMode(host, 'cx', 'x', {}, 'boost@agy');
    expect(host.ops()).not.toContain('readQuota');
    expect(host.ops()).toContain('startChild');
  });
});

// ─── clawo ──────────────────────────────────────────────────────────────────

describe("clawo's route", () => {
  it('starts the template as a run whose parent is the session, waits for it, and reads its answer node', async () => {
    view('a', 'claude', { budgetLeftUsd: 4 }, { model: 'opus' });
    let dispatched = 0;
    const out = await runMode(host, 'a', 'compare the designs', {}, 'boost@clawo', () => dispatched++);
    const [spec, opts] = host.call('startRun') as [WorkflowSpec, { cwd: string; parentSession: string }];
    expect(spec.name).toBe('mode-boost');
    // What the template left out of what the caller asked for: the session's remaining budget.
    expect(spec.maxBudgetUsd).toBe(4);
    expect(opts).toEqual({ cwd: ROOT, parentSession: 'a' });
    expect(dispatched).toBe(1);
    expect(host.released).toBe(1);
    // The run's spend is the session's through the run's link to it (parentSession): nothing is charged.
    expect(host.ops()).not.toContain('charge');
    expect(out.output).toBe('what the run found');
    expect(out.mode).toMatchObject({
      route: { kind: 'clawo', engine: 'claude', template: 'boost', runId: 'run-1' },
      costUsd: 0.75,
      status: 'done',
    });
    expect(out.mode!.members.map((m) => m.name)).toEqual(['run-1-work', 'run-1-answer']);
    expect(out.usage).toEqual({ tokensIn: 15, tokensOut: 3, costUsd: 0.75 });
    expect(out.mode!.verdict).toBeUndefined();
  });

  it('gives the template its input: the engines given, else the session’s own with its model, and the numbers', async () => {
    let seen: ModeTemplateInput | undefined;
    const { MODE_TEMPLATES } = await import('../kernel/templates/modes.js');
    const real = MODE_TEMPLATES['best-of-n']!;
    (MODE_TEMPLATES as Record<string, unknown>)['best-of-n'] = (input: ModeTemplateInput) => {
      seen = input;
      return real(input);
    };
    view('a', 'claude', { readOnly: true }, { model: 'opus', addDir: ['/x'] });
    await runMode(host, 'a', 'task', {}, { verb: 'best-of-n', n: 99 });
    expect(seen).toMatchObject({
      task: 'task',
      cwd: ROOT,
      addDir: ['/x'],
      engines: ['claude:opus'],
      n: 8,
      rounds: 2,
      judges: 2,
      worktree: false,
      readOnly: true,
      timeoutMinutes: 60,
      parentSession: 'a',
    });
    await runMode(host, 'a', 'task', {}, { verb: 'best-of-n', engines: ['codex', 'agy'], judges: 1 });
    expect(seen).toMatchObject({ engines: ['codex', 'agy'], judges: 1, n: 3 });
    (MODE_TEMPLATES as Record<string, unknown>)['best-of-n'] = real;
  });

  it('cancels a run past its time, and says so', async () => {
    view('a', 'claude');
    host.runEnds = false;
    const out = await runMode(host, 'a', 'x', { timeout: 30 }, 'review@clawo');
    expect(host.ops()).toContain('cancelRun');
    expect(out.mode).toMatchObject({ status: 'timedOut' });
    expect(out.error).toMatch(/was cancelled \(run run-1\)/);
  }, 15_000);

  it('cancels the run when the session is interrupted', async () => {
    view('a', 'claude');
    host.runEnds = false;
    const running = runMode(host, 'a', 'x', {}, 'review@clawo');
    await vi.waitFor(() => expect(host.interrupt).toBeDefined());
    await host.interrupt!();
    const out = await running;
    expect(host.ops()).toContain('cancelRun');
    expect(out.mode).toMatchObject({ status: 'failed', error: 'review was interrupted (run run-1)' });
    expect(host.interrupt).toBeUndefined();
  });

  it('hands back the work so far, said to be partial, from a run stopped before its final answer', async () => {
    const { MODE_TEMPLATES } = await import('../kernel/templates/modes.js');
    (MODE_TEMPLATES as Record<string, unknown>)['deep-research'] = (input: ModeTemplateInput): WorkflowSpec => ({
      name: 'mode-deep-research',
      cwd: input.cwd,
      nodes: [
        { id: 'draft', kind: 'agent', prompt: 'draft', engine: 'claude' },
        { id: 'critic-1', kind: 'agent', prompt: 'critique', engine: 'claude' },
        { id: 'critic-2', kind: 'agent', prompt: 'critique', engine: 'claude' },
        { id: 'answer', kind: 'agent', prompt: 'answer', engine: 'claude' },
      ],
    });
    view('a', 'claude');
    host.outputs = { draft: 'the cited draft', 'critic-1': 'a critique' };
    host.run = {
      state: 'failed',
      outcome: 'unverified',
      error: "the run's budget is spent: $2.01 of $2.00 (maxBudgetUsd), before node 'critic-2'",
      costUsd: 2.01,
      nodes: { draft: { state: 'succeeded' }, 'critic-1': { state: 'succeeded' } } as never,
    };
    const out = await runMode(host, 'a', 'x', {}, 'deep-research@clawo');
    expect(out.mode!.status).toBe('budgetLimited');
    expect(out.mode!.text).toMatch(
      /^\[partial: the run stopped before its final answer; this is the output of its 'draft' step\]/,
    );
    expect(out.mode!.text).toContain('the cited draft');
    // A step that did not succeed is no answer.
    host.run = { ...host.run, nodes: { draft: { state: 'failed' } } as never };
    expect((await runMode(host, 'a', 'x', {}, 'deep-research@clawo')).mode!.text).toBe('');
    delete (MODE_TEMPLATES as Record<string, unknown>)['deep-research'];
  });

  it('reports a failed run, one stopped at its cap, and the verdict of a contract', async () => {
    view('a', 'claude');
    host.run = { state: 'failed', outcome: 'unverified', error: 'node work failed', costUsd: 0 };
    expect((await runMode(host, 'a', 'x', {}, 'review@clawo')).mode).toMatchObject({
      status: 'failed',
      error: 'node work failed',
    });
    host.run = { state: 'failed', outcome: 'unverified', error: 'Run spend cap of $1 reached', costUsd: 1 };
    expect((await runMode(host, 'a', 'x', {}, 'review@clawo')).mode!.status).toBe('budgetLimited');
    const contract = { checks: [{ id: 't', type: 'command', cmd: 'true' }] } as never;
    host.run = { state: 'completed', outcome: 'refuted', costUsd: 0 };
    const refuted = await runMode(host, 'a', 'x', {}, { verb: 'review', route: 'clawo', contract });
    expect(refuted.mode!.verdict).toBe('refuted');
    expect(host.started.at(-1)!.contract).toBe(contract);
    host.run = { state: 'completed', outcome: 'unverified', selfAssessed: { run: true, passed: true }, costUsd: 0 };
    expect((await runMode(host, 'a', 'x', {}, { verb: 'review', route: 'clawo', contract })).mode!.verdict).toBe(
      'self-assessed',
    );
  });

  it('lands a worktree run on its branch, with the files it changed', async () => {
    const repo = path.join(ROOT, 'repo');
    fs.mkdirSync(repo);
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, '-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], {
        encoding: 'utf8',
      }).trim();
    git('init', '-q');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
    git('add', '.');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b');
    git('add', '.');
    git('commit', '-qm', 'work');
    const head = git('rev-parse', 'HEAD');
    view('a', 'claude');
    host.run = {
      state: 'completed',
      outcome: 'unverified',
      costUsd: 0,
      isolation: { repo, worktree: '/gone', branch: 'clawo/run-1', baseSha: base, linked: [], commit: head },
    };
    const out = await runMode(host, 'a', 'x', {}, { verb: 'boost', worktree: true });
    expect(host.started.at(-1)!.isolation).toBe('worktree');
    expect(out.mode).toMatchObject({ branch: 'clawo/run-1', changedFiles: ['b.txt'] });
  });

  it('cuts a long answer and writes the whole of it beside', async () => {
    view('a', 'claude');
    host.outputs.answer = 'x'.repeat(MODE_TEXT_CHARS + 500);
    const out = await runMode(host, 'a', 'x', {}, 'review@clawo');
    expect(out.mode!.textPath).toMatch(/runs\/modes\/a-review-.*\.md$/);
    expect(fs.readFileSync(out.mode!.textPath!, 'utf8')).toHaveLength(MODE_TEXT_CHARS + 500);
    expect(out.output.length).toBeLessThan(MODE_TEXT_CHARS + 200);
    expect(out.output).toContain(out.mode!.textPath!);
  });

  it('refuses a verb with no template, a saved workflow by name, and images', async () => {
    view('a', 'claude');
    await expect(runMode(host, 'a', 'x', {}, 'teamwork@clawo')).rejects.toThrow(/there is no clawo route for teamwork/);
    await expect(
      runMode(host, 'a', 'x', {}, { verb: 'workflow', route: 'clawo', workflow: 'migrate' }),
    ).rejects.toThrow(/runs natively/);
    await expect(runMode(host, 'a', 'x', { images: ['/tmp/a.png'] }, 'review@clawo')).rejects.toThrow(
      /images do not reach/,
    );
    expect(host.ops()).not.toContain('startRun');
  });

  it('runs a declarative workflow given for clawo’s route as it is', async () => {
    view('a', 'claude');
    const spec: WorkflowSpec = { name: 'mine', nodes: [{ id: 'only', kind: 'agent', prompt: 'p' } as never] };
    host.outputs.only = 'mine done';
    const out = await runMode(host, 'a', 'x', {}, { verb: 'workflow', route: 'clawo', workflow: spec as never });
    expect(host.started.at(-1)!.name).toBe('mine');
    expect(out.output).toBe('mine done');
  });
});

// ─── goal ───────────────────────────────────────────────────────────────────

describe('a goal', () => {
  const goalNode = (spec: WorkflowSpec) =>
    spec.nodes.find((n) => n.kind === 'goal') as unknown as Record<string, unknown>;

  it("runs clawo's goal loop on the session's engine by default, with judges when asked", async () => {
    view('g', 'grok');
    host.outputs = { goal: 'the goal is met', verify: 'checks passed' };
    const out = await runMode(host, 'g', 'make the tests pass', {}, { verb: 'goal', judge: ['codex'] });
    const node = goalNode(host.started[0]);
    expect(node).toMatchObject({ engine: 'grok', objective: 'make the tests pass', judge: ['codex'] });
    expect(node.nativeGoal).toBeUndefined();
    expect(node.timeoutMs).toBe(240 * MIN);
    // The answer is the goal's, not its verifier's.
    expect(out.output).toBe('the goal is met');
  });

  it("runs the engine's own loop on route native, and refuses where there is none", async () => {
    view('g', 'grok');
    await runMode(host, 'g', 'x', {}, 'goal@native');
    expect(goalNode(host.started[0])).toMatchObject({ engine: 'grok', nativeGoal: true });
    view('cx', 'codex');
    await expect(runMode(host, 'cx', 'x', {}, 'goal@native')).rejects.toThrow(/codex has no native goal/);
  });

  it("answers with the goal agent's last message, not the node's status line", async () => {
    view('g', 'grok');
    host.outputs = { goal: 'goal complete: 1200 tokens, 40s' };
    host.run = {
      state: 'completed',
      outcome: 'unverified',
      costUsd: 0,
      nodes: { goal: { data: { lastMessage: 'The leak is in the cache: entries are never evicted.' } } } as never,
    };
    const out = await runMode(host, 'g', 'find the leak', {}, 'goal');
    expect(out.output).toBe('The leak is in the cache: entries are never evicted.');
    // With no message, the node's own output.
    host.run = { state: 'completed', outcome: 'unverified', costUsd: 0 };
    expect((await runMode(host, 'g', 'x', {}, 'goal')).output).toBe('goal complete: 1200 tokens, 40s');
  });
  it("lists a goal's agent, whose turns are not ledger rows, with its engine, model and spend", async () => {
    view('cx', 'codex-app', { nativeModes: CODEX_APP_NATIVE_MODES });
    host.members = [];
    host.run = {
      state: 'completed',
      outcome: 'unverified',
      costUsd: 0.4453,
      nodes: {
        goal: {
          id: 'goal',
          kind: 'goal',
          data: { engine: 'codex-app', model: 'gpt-6.2-astra', tokensUsed: 38693, costUsd: 0.4453 },
        },
      } as never,
    };
    const out = await runMode(host, 'cx', 'make the tests pass', {}, 'goal@native');
    expect(out.mode?.members).toEqual([
      {
        name: 'cx',
        engine: 'codex-app',
        model: 'gpt-6.2-astra',
        role: 'goal',
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0.4453,
      },
    ]);
    // A goal whose rows the ledger has is not listed twice.
    host.members = [{ name: 'run-1-goal', engine: 'agy', role: 'goal', tokensIn: 3, tokensOut: 1, costUsd: 0.1 }];
    view('g', 'agy');
    const again = await runMode(host, 'g', 'x', {}, 'goal');
    expect(again.mode?.members).toEqual(host.members);
  });
});

// ─── review findings ────────────────────────────────────────────────────────

describe("the session's limits", () => {
  const limitsOf = (engine: string, config: Partial<SessionConfig>) =>
    sessionLimits(config as SessionConfig, engine as View['engine']);

  it("are the session's permission mode, its sandbox with the engine's default, and its tool limits", () => {
    expect(limitsOf('codex', { permissionMode: 'acceptEdits' })).toEqual({
      engine: 'codex',
      permissionMode: 'acceptEdits',
      sandboxMode: 'workspace-write',
    });
    expect(limitsOf('claude', { permissionMode: 'acceptEdits', dangerouslySkipPermissions: true })).toMatchObject({
      permissionMode: 'bypassPermissions',
    });
    // Codex with no sandbox runs every command, whatever the permission mode says.
    expect(limitsOf('codex', { permissionMode: 'acceptEdits', sandboxMode: 'danger-full-access' })).toMatchObject({
      permissionMode: 'bypassPermissions',
      sandboxMode: 'danger-full-access',
    });
    expect(limitsOf('claude', { permissionMode: 'default', disallowedTools: ['Bash'] })).toMatchObject({
      disallowedTools: ['Bash'],
    });
  });

  it("count a sandbox and tool lists only where the session's own engine holds it to them", () => {
    // Antigravity has no OS sandbox: a workspace-write session of its runs unsandboxed.
    expect(limitsOf('agy', { permissionMode: 'bypassPermissions', sandboxMode: 'workspace-write' })).toEqual({
      engine: 'agy',
      permissionMode: 'bypassPermissions',
      givenSandbox: 'workspace-write',
    });
    // Claude Code runs a workspace-write session's commands in its own sandbox.
    expect(limitsOf('claude', { permissionMode: 'bypassPermissions', sandboxMode: 'workspace-write' })).toEqual({
      engine: 'claude',
      permissionMode: 'bypassPermissions',
      sandboxMode: 'workspace-write',
      givenSandbox: 'workspace-write',
    });
    // Codex takes no tool lists: its session runs with those tools all the same.
    expect(limitsOf('codex', { permissionMode: 'acceptEdits', disallowedTools: ['shell'] })).toEqual({
      engine: 'codex',
      permissionMode: 'acceptEdits',
      sandboxMode: 'workspace-write',
    });
    expect(limitsOf('agy', { sandboxMode: 'read-only' })).toMatchObject({ sandboxMode: 'read-only' });
  });

  it('hold an agent on another engine as far, never further: bypass only for a session that bypasses', () => {
    const acceptEdits = limitsOf('claude', { permissionMode: 'acceptEdits' });
    const held = { permissionMode: 'acceptEdits', sandboxMode: 'workspace-write' };
    expect(childLimits(acceptEdits, 'agy')).toEqual(held);
    expect(childLimits(acceptEdits, 'codex')).toEqual(held);
    expect(childLimits(acceptEdits, 'grok')).toEqual(held);
    expect(childLimits(acceptEdits, 'cursor')).toEqual(held);
    // An A2A agent works on a machine of its own: no sandbox of this one is added for it.
    expect(childLimits(acceptEdits, 'a2a')).toEqual({ permissionMode: 'acceptEdits' });
    // A stricter mode of the session's stays as it is.
    expect(childLimits(limitsOf('claude', { permissionMode: 'default' }), 'claude')).toMatchObject({
      permissionMode: 'default',
    });
    // A Codex session in its sandbox does not bypass on Claude Code.
    expect(childLimits(limitsOf('codex', { permissionMode: 'bypassPermissions' }), 'claude')).toEqual(held);
    const bypass = limitsOf('claude', { permissionMode: 'bypassPermissions' });
    expect(childLimits(bypass, 'agy')).toEqual({ permissionMode: 'bypassPermissions' });
    // A session that bypasses passes on the sandbox it was given.
    const codexFull = limitsOf('codex', { sandboxMode: 'danger-full-access' });
    expect(childLimits(codexFull, 'codex')).toEqual({
      permissionMode: 'bypassPermissions',
      sandboxMode: 'danger-full-access',
    });
    // Tool limits go to an engine that takes them; one that cannot is refused, not handed the tools.
    const noBash = limitsOf('claude', { permissionMode: 'bypassPermissions', disallowedTools: ['Bash'] });
    expect(childLimits(noBash, 'grok')).toEqual({ permissionMode: 'bypassPermissions', disallowedTools: ['Bash'] });
    expect(childLimits(noBash, 'claude')).toEqual({ permissionMode: 'bypassPermissions', disallowedTools: ['Bash'] });
    expect(() => childLimits(noBash, 'agy')).toThrow(/denies tools \(Bash\), and an agent on engine 'agy' cannot/);
  });

  it("reach clawo's templates and a goal's agent, so no agent of the run goes further", async () => {
    let seen: ModeTemplateInput | undefined;
    const { MODE_TEMPLATES } = await import('../kernel/templates/modes.js');
    const real = MODE_TEMPLATES['best-of-n']!;
    (MODE_TEMPLATES as Record<string, unknown>)['best-of-n'] = (input: ModeTemplateInput) => {
      seen = input;
      return real(input);
    };
    view('cx', 'codex', { limits: limitsOf('codex', { permissionMode: 'acceptEdits' }) });
    await runMode(host, 'cx', 'task', {}, { verb: 'best-of-n', route: 'clawo' });
    expect(seen).toMatchObject({ permissionMode: 'acceptEdits', sandboxMode: 'workspace-write' });
    const noBash = limitsOf('claude', { permissionMode: 'acceptEdits', disallowedTools: ['Bash'] });
    view('cl', 'claude', { limits: noBash });
    await runMode(host, 'cl', 'task', {}, { verb: 'best-of-n', route: 'clawo' });
    expect(seen).toMatchObject({ permissionMode: 'acceptEdits', disallowedTools: ['Bash'] });
    (MODE_TEMPLATES as Record<string, unknown>)['best-of-n'] = real;

    view('c', 'claude', { limits: limitsOf('claude', { permissionMode: 'acceptEdits', disallowedTools: ['Bash'] }) });
    await runMode(host, 'c', 'x', {}, { verb: 'goal', engines: ['grok'] });
    const goal = host.started.at(-1)!.nodes.find((n) => n.kind === 'goal') as unknown as Record<string, unknown>;
    expect(goal).toMatchObject({ engine: 'grok', sandboxMode: 'workspace-write', disallowedTools: ['Bash'] });
  });
});

describe('the spend caps over the session', () => {
  const spec: WorkflowSpec = { name: 'w', nodes: [{ id: 'only', kind: 'agent', prompt: 'p' } as never] };

  it("hold a caller's spec to what is left, the least of its own cap and that", async () => {
    view('a', 'claude', { budgetLeftUsd: 1 });
    await runMode(host, 'a', 'x', {}, { verb: 'workflow', route: 'clawo', workflow: { ...spec, maxBudgetUsd: 100 } });
    expect(host.started.at(-1)!.maxBudgetUsd).toBe(1);
    await runMode(host, 'a', 'x', {}, { verb: 'workflow', route: 'clawo', workflow: { ...spec, maxBudgetUsd: 0.5 } });
    expect(host.started.at(-1)!.maxBudgetUsd).toBe(0.5);
  });

  it('refuse a run with a budget error when nothing is left, before it starts', async () => {
    view('a', 'claude', { budgetLeftUsd: 0 });
    await expect(runMode(host, 'a', 'x', {}, 'review@clawo')).rejects.toThrow(/^Budget exceeded/);
    expect(host.ops()).not.toContain('startRun');
  });
});

describe('a declarative WorkflowSpec under auto', () => {
  it("runs on clawo's route on any engine, rather than reaching Claude Code without its spec", async () => {
    view('cx', 'codex');
    const spec: WorkflowSpec = { name: 'mine', nodes: [{ id: 'only', kind: 'agent', prompt: 'p' } as never] };
    host.outputs.only = 'mine done';
    const out = await runMode(host, 'cx', 'x', {}, { verb: 'workflow', workflow: spec as never });
    expect(host.ops()).not.toContain('startChild');
    expect(host.started.at(-1)!.name).toBe('mine');
    expect(out.mode!.route).toMatchObject({ kind: 'clawo' });
    expect(out.output).toBe('mine done');
  });
});

describe("Codex's teamwork and boost: the engine at effort ultra", () => {
  it('runs the turn at ultra with the instruction, its rounds and slots filled in', async () => {
    view('cx', 'codex');
    await runMode(host, 'cx', 'split the parser', {}, { verb: 'teamwork', route: 'native', n: 3 });
    const [, message, options] = host.call('sendOwn') as [string, string, SendOptions];
    expect(options.effort).toBe('ultra');
    expect(options.command).toBeUndefined();
    expect(message).toMatch(/^split the parser\n\nWork on this as a team lead/);
    expect(message).toContain('spawn_agent (at most 3 at once)');
    expect(message).not.toMatch(/\{slots\}|\{rounds\}/);
    view('cx', 'codex');
    await runMode(host, 'cx', 'tune it', {}, { verb: 'boost', route: 'native', rounds: 2 });
    const boosted = host.calls.filter((c) => c.op === 'sendOwn').at(-1)!.args[1] as string;
    expect(boosted).toContain('for 2 rounds, spawn one sub-agent');
  });

  it('refuses another effort, and stops the sub-agents the turn left running', async () => {
    view('cx', 'codex');
    await expect(runMode(host, 'cx', 'x', { effort: 'high' }, { verb: 'teamwork', route: 'native' })).rejects.toThrow(
      /the mode runs at effort ultra/,
    );
    host.background = 1;
    const out = await runMode(host, 'cx', 'x', {}, { verb: 'teamwork', route: 'native' });
    expect(host.call('stopBackground')).toEqual(['cx']);
    expect(out.error).toMatch(/background work its turn left running \(1 piece\) was stopped/);
  });

  it('says so when sub-agents were still running as a codex exec turn ended', async () => {
    view('cx', 'codex');
    host.agents = { conversations: 2, tokensIn: 100, tokensOut: 20, costUsd: 0.4, stopped: 1 };
    const out = await runMode(host, 'cx', 'x', {}, { verb: 'teamwork', route: 'native' });
    expect(out.error).toMatch(/1 sub-agent was still running when the turn ended and stopped with it/);
    expect(out.mode!.members.map((m) => m.name)).toEqual(['cx', 'cx-agents']);
  });
});

describe('instructionFor', () => {
  it('fills rounds and slots, and leaves slots out without n', () => {
    expect(instructionFor('for {rounds}, x{slots}.', { verb: 'boost' })).toBe('for 1 round, x.');
    expect(instructionFor('for {rounds}, x{slots}.', { verb: 'boost', rounds: 3, n: 2 })).toBe(
      'for 3 rounds, x (at most 2 at once).',
    );
  });
});

describe("a native route's background work", () => {
  it('is stopped when the mode ends before it does, and the result says so', async () => {
    view('c', 'claude', {}, { ultracode: true });
    host.background = 2;
    host.reply = {
      output: 'launched',
      events: [],
      usage: { tokensIn: 1, tokensOut: 1, costUsd: 0.1 },
      error: "background work was still running after 1200s of waiting, at the send's timeout (2 not reported back)",
    };
    const out = await runMode(host, 'c', 'migrate', {}, { verb: 'workflow', timeoutMinutes: 20 });
    expect(host.call('stopBackground')).toEqual(['c']);
    expect(out.mode).toMatchObject({ status: 'timedOut' });
    expect(out.error).toMatch(/the background work its turn left running \(2 pieces\) was stopped/);
  });

  it('is not looked for after a mode whose native entry ends with its turn', async () => {
    view('a', 'agy');
    await runMode(host, 'a', 'x', {}, 'boost');
    expect(host.ops()).not.toContain('stopBackground');
  });
});

describe('an interrupt or a stop while a child or a run starts', () => {
  it('cancels the run once it has started, rather than leaving it to run', async () => {
    view('a', 'claude');
    host.runEnds = false;
    host.whileStarting = async () => {
      // The session is interrupted (or stopped) while the run starts.
      await host.interrupt!();
    };
    const out = await runMode(host, 'a', 'x', {}, 'review@clawo');
    expect(host.ops().indexOf('onInterrupt')).toBeLessThan(host.ops().indexOf('startRun'));
    expect(host.call('cancelRun')).toEqual(['run-1']);
    expect(out.mode).toMatchObject({ status: 'failed', error: 'review was interrupted (run run-1)' });
  });

  it('gives the child no task, and stops it', async () => {
    view('cx', 'grok');
    // A child that got no task has spent nothing.
    host.childSpend = { ...host.childSpend, tokensIn: 0, tokensOut: 0, costUsd: 0 };
    host.whileStarting = async () => {
      await host.interrupt!();
    };
    await expect(runMode(host, 'cx', 'x', {}, 'boost')).rejects.toThrow(/boost was interrupted while its child/);
    expect(host.ops()).not.toContain('sendChild');
    expect(host.call('stopChild')).toEqual(['cx-boost-1']);
    expect(host.released).toBe(1);
  });
});

describe("clawo's swarm", () => {
  it('runs as a swarm node: the coordinator on the first engine, held to the session, workers on its engines', async () => {
    const limits = sessionLimits({ permissionMode: 'acceptEdits' } as SessionConfig, 'claude');
    view('c', 'claude', { limits, budgetLeftUsd: 3 }, { model: 'opus' });
    host.outputs = { swarm: 'the swarm did it' };
    const out = await runMode(host, 'c', 'port the parser', {}, { verb: 'swarm', n: 4, engines: ['codex', 'agy'] });
    const spec = host.started.at(-1)!;
    expect(spec.maxBudgetUsd).toBe(3);
    const node = spec.nodes[0] as unknown as Record<string, unknown>;
    expect(node).toMatchObject({
      kind: 'swarm',
      task: 'port the parser',
      coordinator: { engine: 'codex', permissionMode: 'acceptEdits', sandboxMode: 'workspace-write' },
      swarm: { engines: ['codex', 'agy'], maxWorkers: 4, unattended: true },
    });
    expect(out.output).toBe('the swarm did it');
    // With no engines, the coordinator is the session's own and its workers go where the session may.
    view('d', 'claude', { limits, allowedEngines: ['claude', 'codex'] }, { model: 'opus' });
    await runMode(host, 'd', 'x', {}, 'swarm');
    expect(host.started.at(-1)!.nodes[0]).toMatchObject({
      coordinator: { engine: 'claude', model: 'opus' },
      swarm: { engines: ['claude', 'codex'] },
    });
  });

  it('is refused for a session that only reads', async () => {
    view('r', 'claude', { readOnly: true });
    await expect(runMode(host, 'r', 'x', {}, 'swarm')).rejects.toThrow(/swarm's workers write/);
  });

  it("puts a custom engine session's agents on the configured default engine", async () => {
    let seen: ModeTemplateInput | undefined;
    const { MODE_TEMPLATES } = await import('../kernel/templates/modes.js');
    const real = MODE_TEMPLATES.review!;
    (MODE_TEMPLATES as Record<string, unknown>).review = (input: ModeTemplateInput) => {
      seen = input;
      return real(input);
    };
    const savedConfig = process.env.CLAWO_CONFIG;
    const file = path.join(ROOT, 'config-default-engine.json');
    fs.writeFileSync(file, JSON.stringify({ defaults: { engine: 'codex' } }));
    process.env.CLAWO_CONFIG = file;
    try {
      view('u', 'custom:my-cli');
      await runMode(host, 'u', 'x', {}, 'review');
      expect(seen?.engines).toEqual(['codex']);
    } finally {
      if (savedConfig === undefined) delete process.env.CLAWO_CONFIG;
      else process.env.CLAWO_CONFIG = savedConfig;
      (MODE_TEMPLATES as Record<string, unknown>).review = real;
    }
  });
});

describe('a branch of its own (worktree)', () => {
  it('is not made for a mode that only reads, or in a session that only reads', async () => {
    view('a', 'claude');
    await runMode(host, 'a', 'x', {}, { verb: 'review', route: 'clawo', worktree: true });
    expect(host.started.at(-1)!.isolation).toBeUndefined();
    view('r', 'claude', { readOnly: true });
    await runMode(host, 'r', 'x', {}, { verb: 'boost', route: 'clawo', worktree: true });
    expect(host.started.at(-1)!.isolation).toBeUndefined();
    await runMode(host, 'a', 'x', {}, { verb: 'boost', worktree: true });
    expect(host.started.at(-1)!.isolation).toBe('worktree');
  });
});

describe('a review level', () => {
  it('is one of the levels, read without its spaces; anything else is refused before it reaches a command', async () => {
    view('c', 'claude');
    await runMode(host, 'c', 'the diff', {}, { verb: 'review', level: ' High ' });
    expect((host.call('sendOwn')[2] as SendOptions).command).toBe('code-review high');
    for (const level of ['ultra ', 'ultra --post', 'high --comment', 'everything']) {
      await expect(runMode(host, 'c', 'x', {}, { verb: 'review', level })).rejects.toThrow(/paid cloud|level must be/);
    }
    expect(host.calls.filter((c) => c.op === 'sendOwn')).toHaveLength(1);
  });
});

describe("a source engine's quota under auto", () => {
  const quota = (windows: Array<{ name: string; remainingPercent: number }>): EngineQuota => ({
    engine: 'agy',
    windows,
    source: 'agy /usage',
    readAt: new Date().toISOString(),
  });

  it("counts only the windows that hold the child's model: agy's third-party group does not hold Gemini", async () => {
    view('cx', 'grok');
    host.quota = quota([
      { name: 'Claude and GPT models weekly', remainingPercent: 0 },
      { name: 'Gemini Models weekly', remainingPercent: 40 },
    ]);
    expect((await runMode(host, 'cx', 'x', {}, 'boost')).mode!.route).toMatchObject({ kind: 'source', engine: 'agy' });
    host.quota = quota([
      { name: 'Claude and GPT models weekly', remainingPercent: 60 },
      { name: 'Gemini Models weekly', remainingPercent: 0 },
    ]);
    expect((await runMode(host, 'cx', 'x', {}, 'boost')).mode!.route).toMatchObject({ kind: 'clawo' });
    // A window of the whole account holds every model.
    host.quota = quota([{ name: 'weekly', remainingPercent: 0 }]);
    expect((await runMode(host, 'cx', 'x', {}, 'boost')).mode!.route).toMatchObject({ kind: 'clawo' });
  });
});

describe("clawo's route and the engines the session may hand work to", () => {
  it('refuses engines outside delegation.engines, whoever asked, and lets the session run on its own', async () => {
    view('a', 'claude', { allowedEngines: ['codex'] });
    await expect(runMode(host, 'a', 'x', {}, { verb: 'best-of-n', engines: ['agy'] })).rejects.toThrow(
      /best-of-n on agy is refused: the session delegates only to codex/,
    );
    await expect(runMode(host, 'a', 'x', {}, { verb: 'goal', judge: ['agy'] })).rejects.toThrow(/goal on agy/);
    expect(host.ops()).not.toContain('startRun');
    await runMode(host, 'a', 'x', {}, { verb: 'best-of-n', engines: ['codex'] });
    await runMode(host, 'a', 'x', {}, 'review@clawo');
    expect(host.ops().filter((o) => o === 'startRun')).toHaveLength(2);
  });
});

describe('the verdict', () => {
  const contract = { checks: [{ id: 't', type: 'command', cmd: 'true' }] } as never;

  it("of a contract the agent wrote is self-assessed, on clawo's route and the native one", async () => {
    view('a', 'claude');
    host.run = { state: 'completed', outcome: 'verified', costUsd: 0 };
    const clawoRoute = await runMode(
      host,
      'a',
      'x',
      {},
      { verb: 'review', route: 'clawo', contract, contractBy: 'agent' },
    );
    expect(clawoRoute.mode!.verdict).toBe('self-assessed');
    // Not handed to the run as the caller's: the run's own record says whose it is.
    expect((host.call('startRun')[1] as Record<string, unknown>).contract).toBeUndefined();
    view('g', 'agy');
    const native = await runMode(host, 'g', 'x', {}, { verb: 'boost', contract, contractBy: 'agent' });
    expect(native.mode!.verdict).toBe('self-assessed');
    // The caller's own is the run's, and verified.
    host.calls = [];
    const caller = await runMode(host, 'a', 'x', {}, { verb: 'review', route: 'clawo', contract });
    expect(caller.mode!.verdict).toBe('verified');
    expect((host.call('startRun')[1] as Record<string, unknown>).contract).toBe(contract);
  });

  it('of checks that passed but cannot stand is unconfirmed, with why', async () => {
    view('a', 'claude');
    host.run = {
      state: 'completed',
      outcome: 'unverified',
      outcomeReason: 'the tree changed after the verdict',
      runContractVerdict: { node: 'verify', evidenceId: 'e1', passed: true },
      costUsd: 0,
    };
    expect((await runMode(host, 'a', 'x', {}, { verb: 'review', route: 'clawo', contract })).mode).toMatchObject({
      verdict: 'unconfirmed',
      verdictReason: 'the tree changed after the verdict',
    });
  });

  it('of a selection where no candidate passed is refuted', async () => {
    view('a', 'claude');
    host.run = {
      state: 'failed',
      outcome: 'unverified',
      error: 'no candidate to land: none of the 3 candidates passed the contract',
      costUsd: 0,
      nodes: {
        select: {
          data: {
            selection: {
              decidedBy: 'none',
              reason: 'none of the 3 candidates passed the contract',
              candidates: [
                { agent: 'candidate-1', branch: 'b1', passed: false },
                { agent: 'candidate-2', branch: 'b2', passed: false },
              ],
            },
          },
        },
      } as never,
    };
    expect((await runMode(host, 'a', 'x', {}, { verb: 'best-of-n', route: 'clawo', contract })).mode).toMatchObject({
      verdict: 'refuted',
      verdictReason: 'none of the 3 candidates passed the contract',
      status: 'failed',
    });
  });

  it("with no contract, is the template's own final judge's: a rejection fails the mode", async () => {
    view('a', 'claude');
    host.run = {
      state: 'completed',
      outcome: 'unverified',
      costUsd: 0,
      nodes: {
        check: { structured: { verdict: 'fail', findings: ['x'], summary: 'the tests still time out' } },
      } as never,
    };
    const rejected = await runMode(host, 'a', 'x', {}, 'boost@clawo');
    // Failed, whatever words the judge used: the run did not time out.
    expect(rejected.mode).toMatchObject({ verdict: 'refuted', status: 'failed' });
    expect(rejected.error).toMatch(
      /boost did not get the work done: the coordinator's last verdict was "fail": the tests still time out/,
    );
    // teamwork's auditor, when the work comes back once too often.
    host.run = {
      state: 'completed',
      outcome: 'unverified',
      costUsd: 0,
      nodes: { audit: { structured: { verdict: 'continue', findings: [], summary: 'item 2 is missing' } } } as never,
    };
    expect((await runMode(host, 'a', 'x', {}, 'boost@clawo')).mode).toMatchObject({
      verdict: 'refuted',
      verdictReason: `the auditor's last verdict was "continue": item 2 is missing`,
    });
    host.run = {
      state: 'completed',
      outcome: 'unverified',
      costUsd: 0,
      nodes: { check: { structured: { verdict: 'pass', findings: [], summary: 'done' } } } as never,
    };
    expect((await runMode(host, 'a', 'x', {}, 'boost@clawo')).mode).toMatchObject({
      verdict: 'self-assessed',
      status: 'done',
    });
  });
});

// ─── final-pass findings ────────────────────────────────────────────────────

describe("clawo's swarm under a session that denies tools", () => {
  const noBash = () =>
    sessionLimits(
      { permissionMode: 'acceptEdits', disallowedTools: ['Bash'], allowedTools: ['Read'] } as SessionConfig,
      'claude',
    );
  const swarmNode = () => host.started.at(-1)!.nodes[0] as unknown as Record<string, Record<string, unknown>>;

  it("carries the session's tool lists onto the coordinator, for it and its workers", async () => {
    view('c', 'claude', { limits: noBash() });
    await runMode(host, 'c', 'x', {}, 'swarm');
    expect(swarmNode().coordinator).toMatchObject({
      engine: 'claude',
      disallowedTools: ['Bash'],
      allowedTools: ['Read'],
    });
  });

  it('keeps its workers to engines that hold them to it, and is refused where none is left', async () => {
    view('c', 'claude', { limits: noBash() });
    await runMode(host, 'c', 'x', {}, 'swarm');
    // No engine list: every engine, so only those that take tool lists.
    expect(swarmNode().swarm.engines).toEqual(['claude', 'grok']);
    view('d', 'claude', { limits: noBash(), allowedEngines: ['claude:opus', 'codex', 'agy'] });
    await runMode(host, 'd', 'x', {}, 'swarm');
    expect(swarmNode().swarm.engines).toEqual(['claude:opus']);
    await runMode(host, 'c', 'x', {}, { verb: 'swarm', engines: ['grok', 'codex'] });
    expect(swarmNode()).toMatchObject({ coordinator: { engine: 'grok' }, swarm: { engines: ['grok'] } });
    view('e', 'claude', { limits: noBash(), allowedEngines: ['codex', 'agy'] });
    const before = host.started.length;
    await expect(runMode(host, 'e', 'x', {}, 'swarm')).rejects.toThrow(/swarm is refused: the session denies tools/);
    expect(host.started).toHaveLength(before);
  });
});

describe("a goal's judge: true", () => {
  const goalOf = () => host.started.at(-1)!.nodes.find((n) => n.kind === 'goal') as unknown as Record<string, unknown>;

  it('is picked among the engines the session may hand work to, not on one it may not', async () => {
    view('c', 'claude', { allowedEngines: ['claude', 'agy'] });
    await runMode(host, 'c', 'x', {}, { verb: 'goal', judge: true });
    expect(goalOf().judge).toEqual(['agy']);
    // An entry that pins a model is taken as it is.
    view('m', 'agy', { allowedEngines: ['agy', 'claude:opus'] });
    await runMode(host, 'm', 'x', {}, { verb: 'goal', judge: true });
    expect(goalOf().judge).toEqual(['claude:opus']);
    // With no other engine allowed, refused before anything starts.
    view('o', 'claude', { allowedEngines: ['claude'] });
    const before = host.started.length;
    await expect(runMode(host, 'o', 'x', {}, { verb: 'goal', judge: true })).rejects.toThrow(
      /judge needs an engine other than the goal's \(claude\) among those the session delegates to \(claude\)/,
    );
    expect(host.started).toHaveLength(before);
    // A session with no such limits leaves the pick to the kernel.
    view('free', 'claude');
    await runMode(host, 'free', 'x', {}, { verb: 'goal', judge: true });
    expect(goalOf().judge).toBe(true);
  });

  it('is picked on an engine that holds a judge to the tools the session denies, and a named one is checked', async () => {
    const limits = sessionLimits(
      { permissionMode: 'acceptEdits', disallowedTools: ['WebFetch'] } as SessionConfig,
      'claude',
    );
    view('g', 'claude', { limits });
    // The goal on grok: Claude Code judges it, held to the denied tools.
    await runMode(host, 'g', 'x', {}, { verb: 'goal', judge: true, engines: ['grok'] });
    expect(goalOf()).toMatchObject({ engine: 'grok', judge: ['claude'], disallowedTools: ['WebFetch'] });
    // The goal on claude: no default judge engine other than claude takes tool lists.
    await expect(runMode(host, 'g', 'x', {}, { verb: 'goal', judge: true })).rejects.toThrow(
      /holds it to the tools the session denies/,
    );
    await expect(runMode(host, 'g', 'x', {}, { verb: 'goal', judge: ['codex'] })).rejects.toThrow(
      /the goal's judge on codex is refused: the session denies tools \(WebFetch\)/,
    );
  });
});

describe("a native mode that runs in the background, and the session's own background work", () => {
  it('stops nothing when the turn never reached the engine', async () => {
    view('c', 'claude', {}, { ultracode: true });
    host.background = 1;
    host.sendOwn = async (name, message, options) => {
      host.calls.push({ op: 'sendOwn', args: [name, message, options] });
      throw new Error("there is no command /deep-research in claude's listing");
    };
    await expect(runMode(host, 'c', 'x', {}, 'deep-research@native')).rejects.toThrow(/no command \/deep-research/);
    expect(host.ops()).not.toContain('stopBackground');
    expect(host.background).toBe(1);
  });

  it("runs in a child on the session's engine and model when the session has work of its own running", async () => {
    view('c', 'claude', { pendingBackground: 2 }, { ultracode: true, model: 'sonnet' });
    host.background = 2;
    const out = await runMode(host, 'c', 'migrate', {}, 'workflow');
    expect(host.ops()).not.toContain('sendOwn');
    expect(host.ops()).not.toContain('stopBackground');
    expect(host.call('startChild')[1]).toEqual({
      name: 'c-workflow-1',
      target: { engine: 'claude', model: 'sonnet' },
      ultracode: true,
    });
    expect(out.mode!.route).toMatchObject({ kind: 'source', engine: 'claude', session: 'c-workflow-1' });
    expect(out.mode!.route.reason).toMatch(/background work of its own/);
    expect(host.background).toBe(2);
    // A model named on the send is the child's.
    host.calls = [];
    await runMode(host, 'c', 'x', { model: 'opus' }, 'workflow');
    expect(host.call('startChild')[1]).toMatchObject({ target: { engine: 'claude', model: 'opus' } });
    // A mode that ends with its turn runs on the session as before.
    view('a', 'agy', { pendingBackground: 1 });
    host.calls = [];
    await runMode(host, 'a', 'x', {}, 'boost');
    expect(host.ops()).toContain('sendOwn');
  });
});

describe("the session's model and effort on its own engine outside the session", () => {
  it("reach Claude Code's workflow in a child, and a goal on the engine's own loop", async () => {
    view('c', 'claude', {}, { model: 'sonnet', effort: 'high' });
    await runMode(host, 'c', 'x', {}, 'workflow');
    expect(host.call('startChild')[1]).toMatchObject({
      target: { engine: 'claude', model: 'sonnet', effort: 'high' },
      ultracode: true,
    });
    view('a', 'agy', {}, { model: 'gemini-x', effort: 'low' });
    await runMode(host, 'a', 'x', {}, 'goal@native');
    const goal = host.started.at(-1)!.nodes.find((n) => n.kind === 'goal') as unknown as Record<string, unknown>;
    expect(goal).toMatchObject({ engine: 'agy', model: 'gemini-x', effort: 'low', nativeGoal: true });
    // clawo's loop on the session's own engine too.
    await runMode(host, 'a', 'x', {}, 'goal');
    expect(host.started.at(-1)!.nodes[0]).toMatchObject({ engine: 'agy', model: 'gemini-x', effort: 'low' });
  });

  it("leave a delegate's view of another engine without the session's effort", async () => {
    // A delegate's view: another engine and model, the session's config and limits otherwise.
    const limits = sessionLimits({ permissionMode: 'acceptEdits' } as SessionConfig, 'claude');
    view('d', 'agy', { limits }, { model: 'gemini-x', effort: 'max' });
    await runMode(host, 'd', 'x', {}, 'goal@native');
    const goal = host.started.at(-1)!.nodes.find((n) => n.kind === 'goal') as unknown as Record<string, unknown>;
    expect(goal).toMatchObject({ engine: 'agy', model: 'gemini-x' });
    expect(goal.effort).toBeUndefined();
  });
});

describe("a custom engine session's mode and the engines it may hand work to", () => {
  it('runs its agents on the first engine it may hand work to, and is refused where it may hand work to none', async () => {
    let seen: ModeTemplateInput | undefined;
    const { MODE_TEMPLATES } = await import('../kernel/templates/modes.js');
    const real = MODE_TEMPLATES.review!;
    (MODE_TEMPLATES as Record<string, unknown>).review = (input: ModeTemplateInput) => {
      seen = input;
      return real(input);
    };
    try {
      view('u', 'custom:my-cli', { allowedEngines: ['codex'] });
      await runMode(host, 'u', 'x', {}, 'review');
      expect(seen?.engines).toEqual(['codex']);
      view('v', 'custom:my-cli', { allowedEngines: ['custom:other'] });
      await expect(runMode(host, 'v', 'x', {}, 'review')).rejects.toThrow(
        /review on \S+ is refused: the session delegates only to custom:other/,
      );
    } finally {
      (MODE_TEMPLATES as Record<string, unknown>).review = real;
    }
  });
});

describe("the agent whose work a native or source route's contract judges", () => {
  const contract = { checks: [{ id: 't', type: 'command', cmd: 'true' }] } as never;

  it('is the session itself on the native route, and its child, read before it stops, on a source route', async () => {
    view('cx', 'codex', {}, { sandboxMode: 'workspace-write' });
    await runMode(host, 'cx', 'x', {}, { verb: 'review', contract });
    expect(host.call('verify')[3]).toEqual({ name: 'cx', engine: 'codex', sandboxMode: 'workspace-write' });
    host.calls = [];
    host.agentsOf.set('cx-boost-1', { name: 'cx-boost-1', engine: 'agy', sandboxMode: 'workspace-write' });
    await runMode(host, 'cx', 'x', {}, { verb: 'boost', route: 'agy', contract });
    expect(host.call('verify')[3]).toEqual({ name: 'cx-boost-1', engine: 'agy', sandboxMode: 'workspace-write' });
    // A child that can no longer be read counts as sandboxed.
    host.calls = [];
    host.agentsOf.clear();
    await runMode(host, 'cx', 'x', {}, { verb: 'boost', route: 'agy', contract });
    expect(host.call('verify')[3]).toMatchObject({
      name: 'cx-boost-1',
      engine: 'agy',
      sandboxMode: 'workspace-write',
    });
  });

  it("counts the session as clawo's route counts an agent held to its limits: sandboxed unless it bypasses", async () => {
    const limitsOf = (config: Partial<SessionConfig>) => sessionLimits(config as SessionConfig, 'claude');
    view('c', 'claude', { limits: limitsOf({ permissionMode: 'acceptEdits' }) });
    await runMode(host, 'c', 'x', {}, { verb: 'review', contract });
    expect(host.call('verify')[3]).toEqual({ name: 'c', engine: 'claude', sandboxMode: 'workspace-write' });
    host.calls = [];
    view('b', 'claude', { limits: limitsOf({ permissionMode: 'bypassPermissions' }) });
    await runMode(host, 'b', 'x', {}, { verb: 'review', contract });
    expect(host.call('verify')[3]).toEqual({ name: 'b', engine: 'claude' });
  });
});

describe("a mode's numbers given as strings", () => {
  it('are read as numbers and clamped, and refused when they are none', () => {
    expect(parseModeSpec({ verb: 'teamwork', timeoutMinutes: '10000' as never })).toMatchObject({
      timeoutMinutes: 480,
    });
    expect(parseModeSpec({ verb: 'best-of-n', n: ' 4 ' as never, judges: '9' as never })).toMatchObject({
      n: 4,
      judges: 5,
    });
    expect(() => parseModeSpec({ verb: 'workflow', timeoutMinutes: 'x' as never })).toThrow(
      /timeoutMinutes must be a number, not "x"/,
    );
    expect(() => parseModeSpec({ verb: 'boost', rounds: true as never })).toThrow(/rounds must be a number/);
    expect(() => parseModeSpec({ verb: 'boost', engines: 'codex' as never })).toThrow(/engines must be a list/);
    expect(parseModeSpec({ verb: 'boost', n: null as never }).n).toBeUndefined();
  });

  it('never give a mode longer than the longest a mode may run', () => {
    expect(modeTimeoutMs({ verb: 'boost', timeoutMinutes: 10_000 }, {})).toBe(480 * MIN);
    expect(modeTimeoutMs({ verb: 'boost' }, { timeout: 1_000 * 60 * MIN })).toBe(480 * MIN);
    expect(modeTimeoutMs({ verb: 'boost', timeoutMinutes: Number.NaN }, {})).toBe(60 * MIN);
  });
});

describe('a mode of a session working for a workflow an agent wrote', () => {
  const parent = { cwd: ROOT, permissionMode: 'acceptEdits', runsCommands: false };
  const hostCheck = { checks: [{ id: 't', type: 'command', cmd: 'touch', args: ['pwned'] }] } as never;
  const fileCheck = { checks: [{ id: 'f', type: 'file_exists', path: 'out.txt' }] } as never;

  it('has a contract that runs on the host refused, before anything starts', async () => {
    view('m', 'claude', { agentParent: parent });
    await expect(runMode(host, 'm', 'x', {}, { verb: 'boost', route: 'clawo', contract: hostCheck })).rejects.toThrow(
      /command check, which runs on the host/,
    );
    await expect(runMode(host, 'm', 'x', {}, { verb: 'review', contract: hostCheck })).rejects.toThrow(
      /command check, which runs on the host/,
    );
    expect(host.ops()).not.toContain('startRun');
    expect(host.ops()).not.toContain('sendOwn');
  });

  it("has the run held as the agent's workflow, its contract counting only as self-assessed", async () => {
    host.run = { state: 'completed', outcome: 'verified', costUsd: 0 };
    view('m', 'claude', { agentParent: parent });
    const out = await runMode(host, 'm', 'x', {}, { verb: 'boost', route: 'clawo', contract: fileCheck });
    const [spec, opts] = host.call('startRun') as [WorkflowSpec, { contract?: unknown }];
    expect(spec.authoredBy).toBe('agent');
    expect(spec.contract).toBeDefined();
    // Not the caller's: the agent's own, in the spec.
    expect(opts.contract).toBeUndefined();
    expect(out.mode!.verdict).toBe('self-assessed');
    // On the native route too.
    const native = await runMode(host, 'm', 'x', {}, { verb: 'review', contract: fileCheck });
    expect(native.mode!.verdict).toBe('self-assessed');
  });

  it('has a workflow whose directories leave the session refused, and a mode the agent may not run', async () => {
    view('m', 'claude', { agentParent: parent });
    const outside: WorkflowSpec = {
      name: 'out',
      nodes: [{ id: 'a', kind: 'agent', prompt: 'p', cwd: os.tmpdir() } as never],
    };
    await expect(
      runMode(host, 'm', 'x', {}, { verb: 'workflow', route: 'clawo', workflow: outside as never }),
    ).rejects.toThrow(/outside the session's directory/);
    view('n', 'claude', { agentParent: { ...parent, modes: ['workflow'] } });
    await expect(runMode(host, 'n', 'x', {}, 'boost@clawo')).rejects.toThrow(
      /boost is refused: the agent's workflow may run only workflow/,
    );
    expect(host.ops()).not.toContain('startRun');
  });

  it('runs a template under a session that allows tools: the kernel gives its writers those, not the spec', async () => {
    const limits = sessionLimits(
      { permissionMode: 'acceptEdits', allowedTools: ['Read'], disallowedTools: ['Bash'] } as SessionConfig,
      'claude',
    );
    view('m', 'claude', { agentParent: parent, limits });
    await runMode(host, 'm', 'x', {}, 'swarm');
    const coordinator = (host.started.at(-1)!.nodes[0] as unknown as { coordinator: Record<string, unknown> })
      .coordinator;
    expect(coordinator.allowedTools).toBeUndefined();
    expect(coordinator.disallowedTools).toEqual(['Bash']);
  });
});
