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

const { runMode, MODE_TEXT_CHARS } = await import('../mode-runner.js');
type Host = import('../mode-runner.js').ModeHost;
type View = import('../mode-runner.js').ModeSessionView;
import { AGY_NATIVE_MODES } from '../persistent-agy-session.js';
import { CLAUDE_NATIVE_MODES } from '../persistent-session.js';
import { CODEX_NATIVE_MODES } from '../persistent-codex-session.js';
import { GROK_NATIVE_MODES } from '../persistent-grok-session.js';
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
    if (this.sendThrows) throw this.sendThrows;
    return { result: this.reply, ...(this.agents ? { memberUsage: this.agents } : {}) };
  }
  async startChild(parent: string, spec: unknown) {
    this.note('startChild', parent, spec);
  }
  async sendChild(name: string, message: string, options: SendOptions) {
    this.note('sendChild', name, message, options);
    if (this.sendThrows) throw this.sendThrows;
    return { result: this.reply, ...(this.agents ? { memberUsage: this.agents } : {}) };
  }
  spend(name: string) {
    return this.views.has(name) ? { model: 'own-model', tokensIn: 0, tokensOut: 0, costUsd: 0 } : this.childSpend;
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
  runMembers() {
    return [
      { name: 'run-1-work', engine: 'codex', tokensIn: 10, tokensOut: 2, costUsd: 0.5 },
      { name: 'run-1-answer', engine: 'claude', tokensIn: 5, tokensOut: 1, costUsd: 0.25 },
    ];
  }
  async verify(cwd: string, contract: unknown, baseSha: string | undefined) {
    this.note('verify', cwd, contract, baseSha);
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
    const capped = await runMode(host, 'a', 'x', {}, 'boost');
    expect(capped.mode).toMatchObject({ status: 'budgetLimited' });
    expect(capped.error).toMatch(/Budget exceeded/);
  });
});

// ─── source ─────────────────────────────────────────────────────────────────

describe('the source route', () => {
  it('runs the mode in a child on the engine that has it, holds the session, and stops the child', async () => {
    view('cx', 'codex');
    const out = await runMode(host, 'cx', 'speed up the parser', {}, 'boost');
    expect(host.ops()).toEqual(['readQuota', 'hold', 'startChild', 'onInterrupt', 'sendChild', 'stopChild']);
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
    view('cx', 'codex');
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
    view('cx', 'codex');
    await runMode(host, 'cx', 'x', {}, 'boost@agy:gemini-3.8-flash');
    expect(host.call('startChild')[1]).toMatchObject({ target: { engine: 'agy', model: 'gemini-3.8-flash' } });
    await expect(runMode(host, 'cx', 'x', { model: 'gpt-5.5' }, 'boost')).rejects.toThrow(/name it in the route/);
  });

  it('returns what a child that spent and failed came to, and passes on one that failed before spending', async () => {
    view('cx', 'codex');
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
    view('cx', 'codex');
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
});
