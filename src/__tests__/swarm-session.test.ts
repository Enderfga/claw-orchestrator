/**
 * A swarm run by the session manager on scripted sessions: a coordinator adds workers by writing
 * blocks, clawo hands each member the posts that name it and starts its turns, and the swarm ends,
 * stalls, waits, pauses, runs out of budget, or sleeps and goes on after a restart.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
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
import { failoverConfig } from '../failover.js';

const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-swarm-home-'));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
process.env.CLAWO_FORUM_SPOOL_ROOT = path.join(FAKE_HOME, 'spool');

const { SessionManager } = await import('../session-manager.js');
type SessionManager = InstanceType<typeof SessionManager>;

afterAll(() => fs.rmSync(FAKE_HOME, { recursive: true, force: true }));

type Reply = string | ((message: string, s: ScriptedSession) => string | Promise<string>);

/** A session that answers from a script; a reply may be a function of the message, and may throw. */
class ScriptedSession extends EventEmitter implements ISession {
  sends: string[] = [];
  replies: Reply[] = [];
  turns = 0;
  costUsd = 0;
  stopped = false;
  interrupts = 0;
  sessionId: string;
  constructor(
    readonly engine: string,
    readonly config: SessionConfig,
  ) {
    super();
    this.sessionId = `conv-${config.name}`;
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
    const delay = slowStarts.get(this.config.name!);
    if (delay) await new Promise((r) => setTimeout(r, delay));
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
  async send(message: string | unknown[], _options?: SessionSendOptions): Promise<TurnResult> {
    const text = String(message);
    this.sends.push(text);
    const next = this.replies.shift() ?? 'ok';
    this.turns++;
    this.costUsd += 0.25;
    const reply = typeof next === 'function' ? await next(text, this) : next;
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

/** Sessions whose start takes this long, ms, by name. */
const slowStarts = new Map<string, number>();

let tmpDir: string;
let mgr: SessionManager;
let byName: Map<string, ScriptedSession[]>;
let script: Map<string, Reply[]>;

function newManager(): SessionManager {
  const m = new SessionManager({
    claudeBin: 'mock-claude',
    maxConcurrentSessions: 12,
    sessionTtlMinutes: 120,
    defaultPermissionMode: 'acceptEdits',
    defaultEffort: 'auto',
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (m as any)._createSession = (engine: string, config: SessionConfig): ISession => {
    const s = new ScriptedSession(engine, config);
    s.replies.push(...(script.get(config.name!) ?? []));
    script.delete(config.name!);
    byName.set(config.name!, [...(byName.get(config.name!) ?? []), s]);
    return s;
  };
  return m;
}

const live = (name: string): ScriptedSession => byName.get(name)!.at(-1)!;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const runtime = (m: SessionManager, name = 'c') => (m as any)._swarms.get(name);
const swarmState = (m: SessionManager = mgr) => m.swarmStatus('c')?.state;

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const startCoordinator = (extra: Partial<SessionConfig> = {}, m = mgr) =>
  m.startSession({ name: 'c', cwd: tmpDir, engine: 'claude', swarm: true, ...extra });

const ADD = (name: string, extra = '') =>
  `<swarm-add name="${name}" workspace="inherit" read-only="false"${extra}>\nYou own ${name}. Post [done] when finished.\n</swarm-add>`;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-swarm-'));
  byName = new Map();
  script = new Map();
  slowStarts.clear();
  mgr = newManager();
});

afterEach(async () => {
  await mgr.shutdown();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(path.join(FAKE_HOME, '.claw-orchestrator', 'swarms'), { recursive: true, force: true });
});

describe('a swarm', () => {
  it('adds a worker from a block, hands it its brief, brings its answer to the coordinator, and ends done', async () => {
    script.set('c', [
      `I split it.\n${ADD('parser', ' engine="codex"')}`,
      '<swarm-done>the parser is fixed</swarm-done>',
    ]);
    script.set('c-parser', ['[done] fixed, the tests pass']);
    await startCoordinator();
    expect(live('c').config.appendSystemPrompt).toContain('You coordinate a swarm');
    const first = await mgr.sendMessage('c', 'fix the parser');
    expect(first.output).toBe('I split it.');
    await until(() => swarmState() === 'done');
    const w = live('c-parser');
    expect(w.engine).toBe('codex');
    expect(w.config.swarmOf).toBe('c');
    expect(w.config.appendSystemPrompt).toContain('You are "parser"');
    expect(w.sends[0]).toContain('<swarm-board');
    expect(w.sends[0]).toContain('You own parser.');
    expect(live('c').sends[1]).toContain('[done] fixed, the tests pass');
    expect(w.stopped).toBe(true);
    expect(mgr.swarmStatus('c')).toMatchObject({ state: 'done', summary: 'the parser is fixed' });
    // A worker is not on the session forum and not in the registry; its spend is the coordinator's.
    expect(mgr.getStatus('c')!.costUsd).toBeGreaterThanOrEqual(0.25);
  });

  it('wakes only the member a post names; a worker that names nobody reaches the coordinator', async () => {
    script.set('c', [`${ADD('a')}\n${ADD('b')}`]);
    script.set('c-a', ['<swarm-post to="b">please check my change</swarm-post>']);
    script.set('c-b', ['ready', 'looks good']);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => live('c').sends.some((s) => s.includes('looks good')));
    expect(live('c-b').sends.some((s) => s.includes('please check my change'))).toBe(true);
    expect(live('c').sends.some((s) => s.includes('please check my change'))).toBe(false);
    expect(live('c').sends.some((s) => s.includes('ready'))).toBe(true);
  });

  it("posts a block that follows an add to the worker it adds, and refuses a worker's coordinator actions", async () => {
    script.set('c', [`${ADD('w')}\n<swarm-post to="w">also: keep the API</swarm-post>`]);
    script.set('c-w', ['<swarm-done>I am done</swarm-done>', 'understood']);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => live('c-w').sends.length >= 2);
    const handed = live('c-w').sends.join('\n');
    expect(handed).toContain('also: keep the API');
    expect(handed).not.toContain('reached nobody');
    // Handed fenced, so the worker cannot copy it back as a block.
    expect(live('c-w').sends[1]).toContain("&lt;swarm-done> is the coordinator's; ask it in a post instead");
    expect(swarmState()).not.toBe('done');
  });

  it('unattended: when every member is idle the coordinator is told once, and a stall left as it is ends the swarm', async () => {
    script.set('c', [ADD('w'), 'great, thanks', 'nothing more']);
    script.set('c-w', ['[done] all of it']);
    await startCoordinator({ swarm: { unattended: true } });
    await mgr.sendMessage('c', 'go');
    await until(() => swarmState() === 'stalled');
    expect(live('c').sends.at(-1)).toContain('[stall]');
    expect(live('c-w').stopped).toBe(true);
  });

  it('is not idle while a worker it adds is still starting', async () => {
    slowStarts.set('c-w', 150);
    script.set('c', [ADD('w'), '<swarm-done>finished</swarm-done>']);
    script.set('c-w', ['[done] all of it']);
    await startCoordinator({ swarm: { unattended: true } });
    await mgr.sendMessage('c', 'go');
    await until(() => swarmState() === 'done');
    expect(live('c').sends.some((s) => s.includes('[stall]'))).toBe(false);
    expect(live('c').sends[1]).toContain('[done] all of it');
  });

  it('attended: an idle swarm waits for the user instead', async () => {
    script.set('c', [ADD('w'), 'all done here']);
    script.set('c-w', ['[done]']);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => swarmState() === 'waiting');
    expect(live('c').sends.some((s) => s.includes('[stall]'))).toBe(false);
  });

  it("ends 'budget' when the coordinator's cap, which covers every worker, is spent", async () => {
    script.set('c', [ADD('w'), '<swarm-post to="w">one more thing</swarm-post>']);
    script.set('c-w', ['[done] first part']);
    await startCoordinator({ maxBudgetUsd: 0.6 });
    await mgr.sendMessage('c', 'go');
    await until(() => swarmState() === 'budget');
    expect(String(mgr.swarmStatus('c')!.reason)).toMatch(/Budget exceeded/);
  });

  it('sends a ping-pong between two workers to the coordinator after the pair limit', async () => {
    script.set('c', [`${ADD('a')}\n${ADD('b')}\n<swarm-post to="a">start with b</swarm-post>`]);
    const ping: Reply = () => '<swarm-post to="b">ping</swarm-post>';
    const pong: Reply = () => '<swarm-post to="a">pong</swarm-post>';
    script.set('c-a', Array(30).fill(ping));
    script.set('c-b', Array(30).fill(pong));
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => live('c').sends.some((s) => s.includes('have traded 6 posts without you')));
    await until(() => swarmState() === 'waiting');
    expect(live('c-a').turns + live('c-b').turns).toBeLessThan(14);
  });

  it('marks a worker whose turns keep failing, and tells the coordinator', async () => {
    script.set('c', [ADD('w'), 'noted']);
    const boom: Reply = () => {
      throw new Error('engine fell over');
    };
    script.set('c-w', [boom, boom]);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => live('c-w').sends.length === 1 && runtime(mgr).state.members.w.errors === 1);
    runtime(mgr).post('coordinator', ['w'], 'try again');
    await until(() => live('c').sends.some((s) => s.includes("w's last 2 turns failed")));
    expect(runtime(mgr).state.members.w.state).toBe('failing');
  });

  it('pauses on an interrupt of the coordinator, interrupting its workers, and goes on when the user sends', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    script.set('c', [ADD('w'), 'resumed with the report']);
    script.set('c-w', [
      async () => {
        await gate;
        return '[done] after the pause';
      },
    ]);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => live('c-w').sends.length === 1);
    await mgr.interruptSession('c');
    expect(live('c-w').interrupts).toBe(1);
    release();
    await until(
      () =>
        ((runtime(mgr).status().members as Array<{ name: string; pending: number }>).find(
          (m) => m.name === 'coordinator',
        )?.pending ?? 0) === 1,
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(live('c').sends).toHaveLength(1);
    const r = await mgr.sendMessage('c', 'carry on');
    expect(live('c').sends[1]).toContain('[done] after the pause');
    expect(live('c').sends[1]).toContain('carry on');
    expect(r.output).toBe('resumed with the report');
  });

  // An engine's turn ends with an error when it is interrupted. A pause is not a failure: the turn's posts are
  // handed again when the swarm goes on, and no member is counted as failing, however often it is paused.
  const blocked =
    (gates: Array<() => void>, then: string): Reply =>
    async (_m, s) => {
      const before = s.interrupts;
      await new Promise<void>((r) => gates.push(r));
      if (s.interrupts > before) throw new Error('the engine was stopped');
      return then;
    };

  it('hands a paused worker its brief again when the swarm goes on, and counts the pause as no failure', async () => {
    const gates: Array<() => void> = [];
    script.set('c', [ADD('w'), 'noted', 'noted']);
    script.set('c-w', [blocked(gates, 'never'), '[done] after the pause']);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => live('c-w').sends.length === 1 && gates.length === 1);
    await mgr.interruptSession('c');
    for (const open of gates.splice(0)) open();
    await until(() => runtime(mgr).state.members.w.state !== 'working');
    expect(runtime(mgr).state.members.w).toMatchObject({ state: 'idle', errors: 0 });
    await mgr.sendMessage('c', 'carry on');
    await until(() => live('c-w').sends.length === 2);
    expect(live('c-w').sends[1]).toContain('You own w.');
  });

  it("does not end the swarm because its coordinator's turns were interrupted", async () => {
    const gates: Array<() => void> = [];
    script.set('c', [blocked(gates, 'never'), blocked(gates, 'never'), 'fine']);
    await startCoordinator();
    for (const round of [1, 2]) {
      const sent = mgr.sendMessage('c', `go ${round}`).catch((e: Error) => e);
      await until(() => gates.length === 1);
      await mgr.interruptSession('c');
      for (const open of gates.splice(0)) open();
      await sent;
    }
    expect(swarmState()).toBe('running');
    expect(runtime(mgr).state.members.coordinator.errors).toBe(0);
    expect((await mgr.sendMessage('c', 'go on')).output).toBe('fine');
  });

  // `maxTurns` is how many turns the swarm runs: the last one runs to its end, and one past it is not run. A
  // coordinator's turn in flight when the swarm ends for its limit is stopped with the reason.
  it('runs exactly its maxTurns turns and stops a turn past them with the reason', async () => {
    script.set('c', [ADD('w'), 'noted', 'more']);
    script.set('c-w', ['[done] w']);
    await startCoordinator({ swarm: { maxTurns: 3 } });
    await mgr.sendMessage('c', 'go');
    // Turns: the coordinator's, the worker's, the coordinator's answer to it — the third runs to its end.
    await until(() => live('c').sends.length === 2);
    await until(() => !mgr.getStatus('c')?.busy);
    expect(swarmState()).not.toBe('failed');
    expect(live('c-w').sends).toHaveLength(1);
    // A fourth is past the limit: it is not sent to the engine, and fails with the swarm's reason.
    await expect(mgr.sendMessage('c', 'one more')).rejects.toThrow(/reached its 3 turns/);
    expect(live('c').sends).toHaveLength(2);
    expect(swarmState()).toBe('failed');
  });

  it("does not put a worker in the coordinator's lineage, so a writing worker in its directory takes turns with it", async () => {
    script.set('c', [ADD('w')]);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => byName.has('c-w'));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((mgr as any)._lineage('c-w')).not.toContain('c');
    expect(mgr.getStatus('c-w')).toMatchObject({ swarmOf: 'c' });
    expect((mgr.getStatus('c')!.swarm as { members: unknown[] }).members).toHaveLength(2);
  });

  it('sleeps when its coordinator stops to be resumed, and goes on after a restart with its workers on their conversations', async () => {
    script.set('c', [ADD('w'), 'got it']);
    script.set('c-w', ['[done] part one']);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => live('c').sends.length === 2);
    const id = runtime(mgr).id;
    await mgr.stopSession('c', { keepPersisted: true });
    expect(live('c-w').stopped).toBe(true);
    await mgr.shutdown();

    mgr = newManager();
    script.set('c-w', ['[done] part two']);
    await mgr.startSession({ name: 'c', cwd: tmpDir, engine: 'claude' });
    expect(runtime(mgr).id).toBe(id);
    runtime(mgr).post('coordinator', ['w'], 'now part two');
    await until(() => live('c').sends.some((s) => s.includes('[done] part two')));
    expect(live('c-w').config.resumeSessionId).toBe('conv-c-w');
  });

  it('refuses what it cannot be combined with, and keeps coordinating through a failover', async () => {
    await expect(startCoordinator({ delegation: true })).rejects.toThrow(/swarm and delegation/);
    const kept = failoverConfig(
      { name: 'c', cwd: '/x', swarm: { maxWorkers: 2 }, swarmOf: undefined } as SessionConfig,
      {
        engine: 'codex',
      },
    );
    expect(kept.swarm).toEqual({ maxWorkers: 2 });
  });

  it("lands an author from its worktree into the coordinator's directory", async () => {
    const g = (...args: string[]) =>
      execFileSync('git', ['-C', tmpDir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
    g('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(tmpDir, 'lib.txt'), 'v1\n');
    g('add', '-A');
    g('commit', '-qm', 'base');
    script.set('c', [
      '<swarm-add name="author" workspace="worktree">\nChange lib.txt to v2.\n</swarm-add>',
      '<swarm-land name="author"/>',
      '<swarm-done>landed</swarm-done>',
    ]);
    script.set('c-author', [
      (_m, s) => {
        fs.writeFileSync(path.join(s.config.cwd!, 'lib.txt'), 'v2\n');
        return '[done] lib.txt is v2';
      },
    ]);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => swarmState() === 'done', 15_000);
    expect(fs.readFileSync(path.join(tmpDir, 'lib.txt'), 'utf8')).toBe('v2\n');
    expect(live('c').sends[2]).toContain('[landed] author');
    expect(live('c-author').config.cwd).not.toBe(tmpDir);
  }, 20_000);

  it("holds every worker to the coordinator's tool lists, and refuses a worker on an engine that cannot hold them", async () => {
    script.set('c', [
      `${ADD('a')}\n${ADD('b', ' engine="codex"')}\n<swarm-add name="r" workspace="inherit" read-only="true">\nRead.\n</swarm-add>`,
      'noted',
      'noted',
    ]);
    script.set('c-a', ['[done] a']);
    script.set('c-r', ['[done] r']);
    await startCoordinator({ permissionMode: 'acceptEdits', disallowedTools: ['Bash'], allowedTools: ['Read'] });
    await mgr.sendMessage('c', 'go');
    await until(() => byName.has('c-a') && byName.has('c-r') && live('c').sends.length >= 2);
    expect(live('c-a').config).toMatchObject({ disallowedTools: ['Bash'], allowedTools: ['Read'] });
    // A reader is denied them too, and gets none of the tools a writer may use without asking.
    expect(live('c-r').config.disallowedTools).toEqual(['Bash']);
    expect(live('c-r').config.allowedTools).toBeUndefined();
    // Codex takes no tool list: it would run with Bash, so it never starts, and the coordinator hears why.
    expect(byName.has('c-b')).toBe(false);
    expect(live('c').sends.join('\n')).toMatch(/b could not start: .*denies tools \(Bash\).*engine 'codex'/);
  });

  it('holds a writing worker to the rule every started agent is held to', async () => {
    script.set('c', [`${ADD('o', ' engine="opencode"')}\n${ADD('w')}`, 'noted', 'noted']);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => byName.has('c-o') && byName.has('c-w'));
    // The coordinator accepts edits and bypasses nothing: a Claude Code writer is capped there, in a sandbox.
    expect(live('c-w').config).toMatchObject({ permissionMode: 'acceptEdits', sandboxMode: 'workspace-write' });
    // OpenCode cannot be held to a sandbox, so it writes nothing: reduced to reading, as a delegate is.
    expect(live('c-o').config).toMatchObject({ permissionMode: 'plan', sandboxMode: 'read-only' });
  });

  it("keeps a bypassing coordinator's workers bypassing, and a sandboxed coordinator's workers sandboxed", async () => {
    script.set('c', [ADD('w'), 'noted']);
    await startCoordinator({ permissionMode: 'bypassPermissions' });
    await mgr.sendMessage('c', 'go');
    await until(() => byName.has('c-w'));
    expect(live('c-w').config.permissionMode).toBe('bypassPermissions');
    expect(live('c-w').config.sandboxMode).toBeUndefined();
    await mgr.shutdown();
    byName = new Map();
    mgr = newManager();
    // Codex runs in a workspace-write sandbox by default: a worker it adds goes no further, on any engine.
    script.set('c', [ADD('w', ' engine="claude"'), 'noted']);
    await startCoordinator({ engine: 'codex', permissionMode: 'bypassPermissions' });
    await mgr.sendMessage('c', 'go');
    await until(() => byName.has('c-w'));
    expect(live('c-w').config).toMatchObject({ permissionMode: 'acceptEdits', sandboxMode: 'workspace-write' });
  });

  it('lets a worker under a read-only coordinator write in its own worktree and nowhere else', async () => {
    const g = (...args: string[]) =>
      execFileSync('git', ['-C', tmpDir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
    g('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(tmpDir, 'lib.txt'), 'v1\n');
    g('add', '-A');
    g('commit', '-qm', 'base');
    const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-swarm-extra-'));
    script.set('c', [
      '<swarm-add name="w" workspace="worktree">\nChange lib.txt.\n</swarm-add>\n' +
        '<swarm-add name="o" workspace="worktree" engine="opencode">\nChange lib.txt.\n</swarm-add>\n' +
        '<swarm-add name="r" workspace="inherit" read-only="false">\nRead.\n</swarm-add>',
      'noted',
      'noted',
      'noted',
    ]);
    await startCoordinator({ sandboxMode: 'read-only', addDir: [extra] });
    await mgr.sendMessage('c', 'go');
    await until(() => byName.has('c-w') && byName.has('c-o') && byName.has('c-r'));
    const w = live('c-w').config;
    expect(w.cwd).not.toBe(tmpDir);
    // Writes in a sandbox rooted at its worktree, accepting edits at most, with no other directory to write in.
    expect(w).toMatchObject({ permissionMode: 'acceptEdits', sandboxMode: 'workspace-write' });
    expect(w.addDir).toBeUndefined();
    // An engine that cannot be confined to the worktree reads only.
    expect(live('c-o').config).toMatchObject({ permissionMode: 'plan', sandboxMode: 'read-only' });
    // In the coordinator's directory it reads, whatever the add says.
    expect(live('c-r').config.sandboxMode).toBe('read-only');
    fs.rmSync(extra, { recursive: true, force: true });
  }, 20_000);

  // A remote agent works on a machine of its own, neither in a worktree here nor in the coordinator's directory:
  // under a coordinator that reads only, it reads too, as an agent such a session delegates to does.
  it('holds a remote worker under a read-only coordinator to reading', async () => {
    script.set('c', [
      '<swarm-add name="remote" engine="a2a:https://agent.example/a2a">\nCheck.\n</swarm-add>',
      'noted',
    ]);
    await startCoordinator({ sandboxMode: 'read-only' });
    await mgr.sendMessage('c', 'go');
    await until(() => byName.has('c-remote'));
    expect(runtime(mgr).state.members.remote.readOnly).toBe(true);
    expect(live('c-remote').config.sandboxMode).toBe('read-only');
  });

  // A worker moves at a usage limit only to engines the swarm allows.
  it("gives a worker only the coordinator's fallback engines the swarm allows", async () => {
    script.set('c', [ADD('w'), 'noted']);
    await startCoordinator({ swarm: { engines: ['claude', 'codex'] }, fallbackEngines: ['opencode', 'codex'] });
    await mgr.sendMessage('c', 'go');
    await until(() => byName.has('c-w'));
    expect(live('c-w').config.fallbackEngines).toEqual(['codex']);
  });

  // The defaults file is the user's for the sessions they start: a worker's reach is its coordinator's to give,
  // and a default allow rule, directory or permission mode would take it past a coordinator that only reads.
  it("gives a worker none of the defaults file's permissions or directories", async () => {
    const file = path.join(FAKE_HOME, '.claw-orchestrator', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        defaults: {
          allowedTools: ['Bash'],
          addDir: ['/shared'],
          instructionDirs: ['/shared-notes'],
          permissionMode: 'bypassPermissions',
        },
      }),
    );
    try {
      const g = (...args: string[]) =>
        execFileSync('git', ['-C', tmpDir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
      g('init', '-q', '-b', 'main');
      fs.writeFileSync(path.join(tmpDir, 'lib.txt'), 'v1\n');
      g('add', '-A');
      g('commit', '-qm', 'base');
      script.set('c', [
        '<swarm-add name="w" workspace="worktree">\nChange lib.txt.\n</swarm-add>\n' +
          '<swarm-add name="r" workspace="inherit" read-only="true">\nRead.\n</swarm-add>',
        'noted',
        'noted',
      ]);
      await startCoordinator({ sandboxMode: 'read-only' });
      // The coordinator, started by the user, takes them.
      expect(live('c').config).toMatchObject({ allowedTools: ['Bash'], addDir: ['/shared'] });
      await mgr.sendMessage('c', 'go');
      await until(() => byName.has('c-w') && byName.has('c-r'));
      const w = live('c-w').config;
      expect(w).toMatchObject({ permissionMode: 'acceptEdits', sandboxMode: 'workspace-write' });
      expect(w.allowedTools).toBeUndefined();
      expect(w.addDir).toBeUndefined();
      expect(w.instructionDirs ?? []).toEqual([]);
      const r = live('c-r').config;
      expect(r.sandboxMode).toBe('read-only');
      expect(r.permissionMode).not.toBe('bypassPermissions');
      expect(r.allowedTools).toBeUndefined();
      // A reader takes the coordinator's directories, which it only reads.
      expect(r.addDir).toEqual(['/shared']);
      expect(r.instructionDirs).toEqual(['/shared-notes']);
    } finally {
      fs.rmSync(file, { force: true });
    }
  }, 20_000);

  it("refuses a worker whose session name the user's session has, and leaves that session alone", async () => {
    await mgr.startSession({ name: 'c-tests', cwd: tmpDir, engine: 'codex' });
    script.set('c', [ADD('tests'), 'I will name it otherwise']);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => live('c').sends.length >= 2);
    expect(live('c').sends[1]).toContain("a session named 'c-tests' exists");
    await mgr.stopSession('c');
    expect(live('c-tests').stopped).toBe(false);
    expect(live('c-tests').sends).toEqual([]);
    expect(mgr.hasSession('c-tests')).toBe(true);
  });

  it("does not take a sleeping worker's name back from a session that has it since, nor stop that session", async () => {
    script.set('c', [ADD('w')]);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => live('c-w')?.sends.length === 1 && live('c').sends.length >= 2);
    await mgr.stopSession('c', { keepPersisted: true });
    await mgr.startSession({ name: 'c-w', cwd: tmpDir, engine: 'codex' });
    script.set('c', ['<swarm-post to="w">more to do</swarm-post>']);
    await startCoordinator();
    await mgr.sendMessage('c', 'go on');
    await new Promise((r) => setTimeout(r, 200));
    expect(live('c-w').sends).toEqual([]);
    await mgr.stopSession('c');
    expect(mgr.hasSession('c-w')).toBe(true);
    expect(live('c-w').stopped).toBe(false);
  });
});
