/**
 * A swarm run by the session manager on scripted sessions: a coordinator adds workers by writing
 * blocks, clawo hands each member the posts that name it and starts its turns, and the swarm ends,
 * stalls, waits, pauses, runs out of budget, or sleeps and goes on after a restart.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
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
    this.emit('stopped');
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
    // An agent of a workflow run is named for its run: all of them share one script.
    const key = config.name!.startsWith('wf-') ? 'wf-*' : config.name!;
    s.replies.push(...(script.get(key) ?? []));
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

/** Go past the wait before a failed turn's posts are handed again: the clock moves on, and the swarm looks again. */
const past = (m: SessionManager = mgr, ms = 60_000) => {
  const now = Date.now;
  vi.spyOn(Date, 'now').mockImplementation(() => now.call(Date) + ms);
  runtime(m).schedule();
};
const member = (name: string, m: SessionManager = mgr) => runtime(m).state.members[name];
const boom: Reply = () => {
  throw new Error('stream disconnected');
};

/** A turn that runs until its gate opens, and fails if its session was interrupted meanwhile. */
const blocked =
  (gates: Array<() => void>, then: string): Reply =>
  async (_m, s) => {
    const before = s.interrupts;
    await new Promise<void>((r) => gates.push(r));
    if (s.interrupts > before) throw new Error('the engine was stopped');
    return then;
  };

/** A turn that runs until its session is interrupted or stopped, and fails with what the engine says of it. */
const cut: Reply = async (_m, s) => {
  while (!s.interrupts && !s.stopped) {
    await Promise.race([new Promise((r) => s.once('stopped', r)), new Promise((r) => setTimeout(r, 5))]);
  }
  throw new Error('the engine was stopped');
};
const agents = () => [...byName.keys()].filter((n) => n.startsWith('wf-'));

/** The coordinator's directory as a repository with `lib.txt` in it. */
function initRepo(): (...args: string[]) => string {
  const g = (...args: string[]) =>
    execFileSync('git', ['-C', tmpDir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(tmpDir, 'lib.txt'), 'v1\n');
  g('add', '-A');
  g('commit', '-qm', 'base');
  return g;
}
const AUTHOR = '<swarm-add name="w" workspace="worktree">\nChange lib.txt.\n</swarm-add>';
const writes =
  (file: string, text: string, say: string): Reply =>
  (_m, s) => {
    fs.writeFileSync(path.join(s.config.cwd!, file), text);
    return say;
  };
const boardText = (m: SessionManager = mgr) =>
  m
    .swarmBoard('c')
    .map((p) => `${p.from}: ${p.body}`)
    .join('\n');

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
  vi.restoreAllMocks();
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
    script.set('c-w', [boom, boom, 'recovered']);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => member('w')?.errors === 1);
    past();
    await until(() => live('c').sends.some((s) => s.includes("w's last 2 turns failed")));
    expect(member('w').state).toBe('failing');
    // Its brief is not tried a third time on its own; a post from the coordinator tries again, brief included.
    past();
    await new Promise((r) => setTimeout(r, 100));
    expect(live('c-w').sends).toHaveLength(2);
    runtime(mgr).post('coordinator', ['w'], 'try again');
    past();
    await until(() => live('c-w').sends.length === 3);
    expect(live('c-w').sends[2]).toContain('You own w.');
    expect(live('c-w').sends[2]).toContain('try again');
  });

  it('hands the posts of a turn that failed again, after a wait: a brief to its worker, a report to the coordinator', async () => {
    script.set('c', [ADD('w'), boom, 'got the report']);
    script.set('c-w', [boom, '[done] all of it']);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => member('w')?.errors === 1);
    await new Promise((r) => setTimeout(r, 100));
    expect(live('c-w').sends).toHaveLength(1);
    expect(swarmState()).toBe('running');
    past();
    await until(() => live('c-w').sends.length === 2);
    expect(live('c-w').sends[1]).toContain('You own w.');
    await until(() => member('coordinator').errors === 1);
    past();
    await until(() => live('c').sends.length === 3);
    expect(live('c').sends[2]).toContain('[done] all of it');
    await until(() => swarmState() === 'waiting');
  });

  it('leaves a worker its user interrupted alone, rather than start the turn again', async () => {
    const gates: Array<() => void> = [];
    script.set('c', [ADD('w'), 'noted']);
    script.set('c-w', [blocked(gates, 'never')]);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => gates.length === 1);
    await mgr.interruptSession('c-w');
    gates[0]();
    await until(() => swarmState() === 'waiting');
    past();
    await new Promise((r) => setTimeout(r, 100));
    expect(live('c-w').sends).toHaveLength(1);
  });

  it('does not start a worker again that its user stopped in its turn', async () => {
    script.set('c', [ADD('w'), 'noted']);
    script.set('c-w', [cut]);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => live('c-w')?.sends.length === 1);
    await mgr.stopSession('c-w');
    await until(() => swarmState() === 'waiting');
    past();
    await new Promise((r) => setTimeout(r, 100));
    expect(mgr.hasSession('c-w')).toBe(false);
    expect(byName.get('c-w')).toHaveLength(1);
  });

  it.each(['interruptSession', 'stopSession'] as const)(
    'leaves a worker that runs its turns as a mode alone too after %s',
    async (how) => {
      script.set('c', [ADD('w', ' mode="boost@clawo"'), 'noted']);
      script.set('wf-*', [cut]);
      await startCoordinator();
      await mgr.sendMessage('c', 'go');
      await until(() => agents().some((n) => live(n).sends.length === 1));
      const before = agents().length;
      await mgr[how]('c-w');
      await until(() => swarmState() === 'waiting');
      past();
      await new Promise((r) => setTimeout(r, 200));
      expect(agents()).toHaveLength(before);
      expect(mgr.hasSession('c-w')).toBe(how === 'interruptSession');
    },
  );

  it('hands a brief again after a restart when the stop of the coordinator cut its turn', async () => {
    script.set('c', [ADD('w') + '\n' + ADD('x')]);
    script.set('c-w', [cut]);
    script.set('c-x', [cut]);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => live('c-w')?.sends.length === 1);
    await mgr.stopSession('c', { keepPersisted: true });
    script.set('c-w', ['[done] after the restart']);
    await mgr.startSession({ name: 'c', cwd: tmpDir, engine: 'claude' });
    await until(() => byName.get('c-w')!.length === 2 && live('c-w').sends.length === 1);
    expect(live('c-w').sends[0]).toContain('You own w.');
  });

  it('stops a worker killed while its session was starting again, and runs no turn on it', async () => {
    script.set('c', [ADD('w')]);
    script.set('c-w', ['[done] one']);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => live('c').sends.length === 2 && swarmState() === 'waiting');
    await mgr.stopSession('c', { keepPersisted: true });
    slowStarts.set('c-w', 300);
    await mgr.startSession({ name: 'c', cwd: tmpDir, engine: 'claude' });
    runtime(mgr).post('coordinator', ['w'], 'more');
    await until(() => byName.get('c-w')!.length === 2);
    await runtime(mgr).kill('w');
    await new Promise((r) => setTimeout(r, 400));
    expect(member('w').state).toBe('killed');
    expect(mgr.hasSession('c-w')).toBe(false);
    expect(live('c-w').sends).toEqual([]);
  });

  it('unattended: a [stall] whose turn failed is told again, and the swarm ends', async () => {
    script.set('c', [ADD('w'), 'thanks', boom, 'nothing more']);
    script.set('c-w', ['[done] all of it']);
    await startCoordinator({ swarm: { unattended: true } });
    await mgr.sendMessage('c', 'go');
    await until(() => member('coordinator').errors === 1);
    past();
    await until(() => swarmState() === 'stalled');
    expect(live('c').sends).toHaveLength(4);
    expect(live('c').sends[3]).toContain('[stall]');
  });

  it('unattended: a post held for a failing worker does not keep the swarm running, and its author is told', async () => {
    // A reader: a second writer in the directory would hold w's turns back while it works.
    script.set('c', [`${ADD('w')}\n<swarm-add name="v" workspace="inherit">\nCheck w.\n</swarm-add>`]);
    script.set('c-w', [boom, boom]);
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    script.set('c-v', [
      async () => {
        await gate;
        return '<swarm-post to="w">please fix x</swarm-post>';
      },
    ]);
    await startCoordinator({ swarm: { unattended: true } });
    await mgr.sendMessage('c', 'go');
    await until(() => member('w')?.errors === 1);
    past();
    await until(() => member('w').state === 'failing' && live('c').sends.length >= 2);
    go();
    await until(() => live('c-v').sends.length === 2);
    expect(live('c-v').sends[1]).toMatch(/w is failing/);
    await until(() => live('c').sends.some((s) => s.includes('[stall]')));
    await until(() => swarmState() === 'stalled');
    expect(live('c-w').sends).toHaveLength(2);
  });

  it("holds a worker added with no engine to the swarm's engines", async () => {
    script.set('c', [ADD('w'), 'noted']);
    await startCoordinator({ swarm: { engines: ['codex'] } });
    expect(live('c').config.appendSystemPrompt).toMatch(/engine= is required/);
    await mgr.sendMessage('c', 'go');
    await until(() => live('c').sends.length === 2);
    expect(live('c').sends[1]).toContain("this swarm's workers run only on codex");
    expect(byName.has('c-w')).toBe(false);
    await mgr.stopSession('c');
    // A model named by its alias is the coordinator's by its id.
    script.set('c', [ADD('w'), 'noted']);
    await startCoordinator({ model: 'opus', swarm: { engines: ['claude:claude-opus-5-6'] } });
    expect(live('c').config.appendSystemPrompt).not.toMatch(/engine= is required/);
    await mgr.sendMessage('c', 'go');
    await until(() => byName.has('c-w'));
  });

  it("does not hand a worker added again on another engine the old engine's conversation", async () => {
    script.set('c', [ADD('w')]);
    script.set('c-w', ['[done] one']);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => live('c').sends.length === 2 && swarmState() === 'waiting');
    const again = async (extra: string) => {
      runtime(mgr).turnEnded('c', { text: `<swarm-kill name="w"/>\n${ADD('w', extra)}` });
      await runtime(mgr).settled();
    };
    await again(' engine="codex"');
    expect(live('c-w').engine).toBe('codex');
    expect(live('c-w').config.resumeSessionId).toBeUndefined();
    // Back on the engine it was on, it goes on with its conversation there.
    await again('');
    expect(live('c-w').engine).toBe('claude');
    expect(live('c-w').config.resumeSessionId).toBe('conv-c-w');
  });

  it('stops a worker still starting when its swarm ended', async () => {
    slowStarts.set('c-w', 300);
    script.set('c', [ADD('w')]);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => byName.has('c-w'));
    await mgr.stopSession('c');
    await until(() => live('c-w').stopped);
    expect(mgr.listSessions().map((s) => s.name)).toEqual([]);
    expect(live('c-w').sends).toEqual([]);
  });

  it('keeps a worker still starting when its coordinator stops to be resumed, brief and all', async () => {
    slowStarts.set('c-w', 300);
    script.set('c', [ADD('w')]);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => byName.has('c-w'));
    await mgr.stopSession('c', { keepPersisted: true });
    expect(live('c-w').stopped).toBe(true);
    slowStarts.clear();
    script.set('c-w', ['[done] after the restart']);
    await mgr.startSession({ name: 'c', cwd: tmpDir, engine: 'claude' });
    await until(() => live('c-w').sends.length === 1);
    expect(live('c-w').sends[0]).toContain('You own w.');
  });

  it('does not wait for a worker whose start hangs, when it is killed or its coordinator stops', async () => {
    slowStarts.set('c-w', 60_000);
    script.set('c', [ADD('w')]);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => byName.has('c-w'));
    await mgr.stopSession('c', { keepPersisted: true });
    expect(live('c-w').stopped).toBe(true);
    await mgr.startSession({ name: 'c', cwd: tmpDir, engine: 'claude' });
    await until(() => byName.get('c-w')!.length === 2);
    await runtime(mgr).kill('w');
    expect(member('w').state).toBe('killed');
    expect(live('c-w').stopped).toBe(true);
    expect(live('c-w').sends).toEqual([]);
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
    expect(mgr.swarmStatus('c')).toMatchObject({ asleep: true });
    await mgr.shutdown();

    mgr = newManager();
    script.set('c-w', ['[done] part two']);
    await mgr.startSession({ name: 'c', cwd: tmpDir, engine: 'claude' });
    expect(runtime(mgr).id).toBe(id);
    expect(mgr.swarmStatus('c')).not.toHaveProperty('asleep');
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

  it('carries one charter, for the engine and model it runs on now', async () => {
    const charters = () => live('c').config.appendSystemPrompt!.split('You coordinate a swarm').length - 1;
    const OWN = 'it runs on your engine and model';
    const NAMED = 'engine= is required';
    await startCoordinator({ model: 'opus', swarm: { engines: ['codex'] }, fallbackEngines: ['codex'] });
    expect(live('c').config.appendSystemPrompt).toContain(NAMED);
    live('c').replies.push(() => {
      throw new Error("You've hit your usage limit. Resets 5pm");
    });
    await mgr.sendMessage('c', 'go');
    expect(live('c').engine).toBe('codex');
    expect(charters()).toBe(1);
    expect(live('c').config.appendSystemPrompt).toContain(OWN);
    expect(live('c').config.appendSystemPrompt).not.toContain(NAMED);
    await mgr.stopSession('c');

    await startCoordinator({ model: 'opus', swarm: { engines: ['claude:opus'] }, appendSystemPrompt: 'Be brief.' });
    expect(live('c').config.appendSystemPrompt).toContain(OWN);
    await mgr.switchModel('c', 'sonnet');
    expect(charters()).toBe(1);
    expect(live('c').config.appendSystemPrompt).toMatch(/^Be brief\./);
    expect(live('c').config.appendSystemPrompt).toContain(NAMED);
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

  it('lands no unresolved conflict, and keeps the worktree of a worker killed with one', async () => {
    const g = initRepo();
    script.set('c', [
      AUTHOR,
      () => {
        fs.writeFileSync(path.join(tmpDir, 'lib.txt'), 'coordinator\n');
        g('commit', '-qam', 'coordinator work');
        return '<swarm-land name="w"/>';
      },
      'noted',
      '<swarm-land name="w"/>',
      '<swarm-kill name="w"/>',
      'noted',
      'noted',
    ]);
    script.set('c-w', [writes('lib.txt', 'worker\n', '[done] w'), 'Which side is right?', 'Still unsure.']);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => boardText().includes('[killed] w'), 20_000);
    expect(boardText()).toContain('[conflict]');
    expect(boardText()).toMatch(/\[not landed\] w: unresolved conflict in lib\.txt/);
    expect(boardText()).not.toContain('[landed]');
    expect(g('show', 'HEAD:lib.txt')).toBe('coordinator\n');
    const { worktree, branch } = member('w').workspace;
    expect(boardText()).toContain(`its worktree ${worktree} is kept`);
    expect(fs.readFileSync(path.join(worktree, 'lib.txt'), 'utf8')).toContain('<<<<<<<');
    expect(g('show', `${branch}:lib.txt`)).toBe('worker\n');
  }, 30_000);

  it('keeps the worktree of a worker whose work git could not commit, and names it at the end', async () => {
    const g = initRepo();
    script.set('c', [AUTHOR, '<swarm-done>all done</swarm-done>']);
    script.set('c-w', [
      (_m, s) => {
        fs.writeFileSync(path.join(s.config.cwd!, 'new.txt'), 'work\n');
        fs.writeFileSync(
          path.join(
            g('rev-parse', '--absolute-git-dir').trim(),
            'worktrees',
            path.basename(s.config.cwd!),
            'index.lock',
          ),
          '',
        );
        return '[done] w';
      },
    ]);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => boardText().includes('[done] all done'), 20_000);
    const { worktree } = member('w').workspace;
    expect(fs.readFileSync(path.join(worktree, 'new.txt'), 'utf8')).toBe('work\n');
    expect(boardText()).toContain(worktree);
  }, 30_000);

  it('names at the end a branch that got more work after it was landed, and none that is landed whole or empty', async () => {
    initRepo();
    const empty = AUTHOR.replace('"w"', '"idle"');
    script.set('c', [
      `${AUTHOR}\n${AUTHOR.replace('"w"', '"x"')}\n${empty}`,
      'noted',
      'noted',
      'noted',
      'noted',
      'noted',
      'noted',
      'noted',
    ]);
    script.set('c-w', [writes('a.txt', 'a\n', '[done] a'), writes('b.txt', 'b\n', '[done] b')]);
    script.set('c-x', [writes('x.txt', 'x\n', '[done] x')]);
    await startCoordinator();
    await mgr.sendMessage('c', 'go');
    await until(() => ['w', 'x', 'idle'].every((n) => member(n)?.turns === 1) && swarmState() === 'waiting', 20_000);
    await runtime(mgr).land('w');
    await runtime(mgr).land('x');
    runtime(mgr).post('coordinator', ['w'], 'also b.txt');
    await until(() => boardText().includes('[done] b') && swarmState() === 'waiting', 20_000);
    await runtime(mgr).end('done', 'all landed');
    expect(boardText()).toMatch(/Branches not landed: clawo\/swarm-[\w-]+\/w\.$/m);
  }, 30_000);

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

  it("runs every worker under the coordinator's launcher", async () => {
    script.set('c', [`${ADD('w')}\n${ADD('x', ' engine="codex"')}`, 'noted', 'noted']);
    await startCoordinator({ launcher: ['/opt/sandbox.sh', 'task'], permissionMode: 'bypassPermissions' });
    await mgr.sendMessage('c', 'go');
    await until(() => byName.has('c-w') && byName.has('c-x'));
    expect(live('c-w').config.launcher).toEqual(['/opt/sandbox.sh', 'task']);
    expect(live('c-x').config.launcher).toEqual(['/opt/sandbox.sh', 'task']);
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
