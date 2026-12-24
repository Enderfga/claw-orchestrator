/**
 * The `goal` node: a Codex `/goal` on one `codex-app` thread.
 *
 * The session is a fake that speaks the node's `GoalSession` surface, scripted
 * per test. What these pin is the node's own contract: it finishes on the
 * goal's terminal status, it reattaches the same thread instead of starting
 * over, it resumes a stalled or usage-limited goal only within its bound, and a
 * red verifier sends the goal back to the same thread with the failing checks.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunKernel, validateSpec } from '../../kernel/engine.js';
import { registerDefaultExecutors } from '../../kernel/nodes/index.js';
import { composeObjective, GOAL_OBJECTIVE_MAX_CHARS } from '../../kernel/nodes/goal.js';
import type { GoalSnapshot, GoalStatus, GoalNodeData } from '../../kernel/nodes/goal.js';
import { fanoutAgentsBudget, fanoutWorkflow, goalWorkflow } from '../../kernel/templates/index.js';
import { agentWorktreePlace } from '../../kernel/candidates.js';
import { acquireLease, commit, loadRun, releaseLease } from '../../kernel/store.js';
import type { FanoutNode, RunRecord, WorkflowSpec } from '../../kernel/types.js';
import { ensureForumSpool, forumPost } from '../../kernel/forum.js';

let tmp: string;
const saved = process.env.CLAWO_WF_DIR;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-goal-'));
  process.env.CLAWO_WF_DIR = path.join(tmp, 'wf');
  process.env.CLAWO_FORUM_SPOOL_ROOT = path.join(tmp, 'spool');
});

afterEach(() => {
  if (saved === undefined) delete process.env.CLAWO_WF_DIR;
  else process.env.CLAWO_WF_DIR = saved;
  delete process.env.CLAWO_FORUM_SPOOL_ROOT;
  fs.rmSync(tmp, { recursive: true, force: true });
});

type SetParams = { objective?: string; status?: 'active' | 'paused'; tokenBudget?: number | null; context?: string };

/** A codex-app thread whose goal moves only when a test (or its script) says so. */
class FakeGoalSession extends EventEmitter {
  goal: GoalSnapshot | null = null;
  lastError: { message: string; code: string | null; willRetry: boolean; at: string } | null = null;
  turnActive = false;
  sets: SetParams[] = [];
  clears = 0;
  steered: string[] = [];
  interrupted = 0;
  /** Called after every setGoal, to let the script move the goal on. */
  onSet: (p: SetParams, s: FakeGoalSession) => void = () => {};

  constructor(readonly codexThreadId: string) {
    super();
  }

  move(status: GoalStatus, over: Partial<GoalSnapshot> = {}): void {
    this.goal = { ...(this.goal as GoalSnapshot), status, ...over };
    setImmediate(() => this.emit('goal:updated', this.goal));
  }

  async setGoal(p: SetParams): Promise<GoalSnapshot> {
    this.sets.push(p);
    this.goal = {
      objective: p.objective ?? this.goal?.objective ?? '',
      status: p.status ?? 'active',
      tokenBudget: p.tokenBudget ?? this.goal?.tokenBudget ?? null,
      tokensUsed: this.goal?.tokensUsed ?? 0,
      timeUsedSeconds: this.goal?.timeUsedSeconds ?? 0,
    };
    const snapshot = { ...this.goal };
    setImmediate(() => this.onSet(p, this));
    return snapshot;
  }
  async getGoal(): Promise<GoalSnapshot | null> {
    return this.goal;
  }
  async clearGoal(): Promise<void> {
    this.clears++;
    this.goal = null;
  }
  async steer(text: string): Promise<{ steered: boolean }> {
    if (!this.turnActive) return { steered: false };
    this.steered.push(text);
    return { steered: true };
  }
  async interrupt(): Promise<{ interrupted: boolean }> {
    this.interrupted++;
    return { interrupted: true };
  }
}

/** Hands out fake sessions; `thread` decides which thread a (re)opened session lands on. */
function fakeManager(make: (config: Record<string, unknown>, n: number) => FakeGoalSession) {
  const sessions = new Map<string, FakeGoalSession>();
  const starts: Array<Record<string, unknown>> = [];
  const stopped: string[] = [];
  const manager = {
    starts,
    stopped,
    sessions,
    async startSession(config: Record<string, unknown>) {
      starts.push(config);
      sessions.set(String(config.name), make(config, starts.length));
      return { name: config.name } as never;
    },
    async sendMessage() {
      throw new Error('the goal node never sends a chat turn');
    },
    async stopSession(name: string) {
      stopped.push(name);
    },
    codexGoalSession(name: string) {
      return sessions.get(name) as never;
    },
  };
  return manager;
}

function kernelWith(manager: ReturnType<typeof fakeManager>) {
  return registerDefaultExecutors(new RunKernel({ manager: manager as never, nodeTimeoutMs: 20_000 }));
}

const oneGoal = (over: Record<string, unknown> = {}): WorkflowSpec => ({
  name: 'goal-test',
  cwd: tmp,
  nodes: [{ id: 'goal', kind: 'goal', objective: 'make it faster', engine: 'codex', ...over } as never],
});

describe('goal node', () => {
  it('sets the objective, checkpoints the thread, and succeeds when the goal completes', async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('thread-A');
      s.onSet = (_p, self) => self.move('complete', { tokensUsed: 1234, timeUsedSeconds: 56 });
      return s;
    });
    const kernel = kernelWith(m);
    const run = await kernel.start(oneGoal({ tokenBudget: 9000, launcher: ['/opt/sandbox.sh', 'sf', '6 7'] }));
    const done = await kernel.wait(run.runId);

    expect(done!.nodes.goal.state).toBe('succeeded');
    const data = done!.nodes.goal.data as GoalNodeData;
    expect(data).toMatchObject({ threadId: 'thread-A', status: 'complete', tokensUsed: 1234, resumes: 0 });
    const session = [...m.sessions.values()][0];
    expect(session.sets).toEqual([{ objective: 'make it faster', tokenBudget: 9000 }]);
    // The session is opened the way the goal needs it, under the caller's launcher.
    expect(m.starts[0]).toMatchObject({
      engine: 'codex-app',
      launcher: ['/opt/sandbox.sh', 'sf', '6 7'],
      skipPersistence: true,
    });
    // `noSessionPersistence` opens an ephemeral codex thread, which `thread/resume`
    // cannot reattach: a repair visit or a reattach after a crash would start over.
    expect(m.starts[0].noSessionPersistence).toBeUndefined();
    expect(m.starts[0].resumeSessionId).toBeUndefined();
    expect(m.stopped).toHaveLength(1);
  });

  it('fails on a spent budget and on a blocked goal, with the reason', async () => {
    for (const [status, needle] of [
      ['budgetLimited', 'token budget spent'],
      ['blocked', 'goal blocked'],
    ] as const) {
      const m = fakeManager(() => {
        const s = new FakeGoalSession('t');
        s.onSet = (_p, self) => self.move(status);
        return s;
      });
      const kernel = kernelWith(m);
      const done = await kernel.wait((await kernel.start(oneGoal())).runId);
      expect(done!.nodes.goal.state).toBe('failed');
      expect(done!.nodes.goal.error).toContain(needle);
    }
  });

  it('resumes a goal codex blocked over a model at capacity, within its bound', async () => {
    // codex 0.166.0: the turn ends with turn.error serverOverloaded and the goal
    // goes `blocked`. That is a transient condition, not a finished goal.
    let overloads = 2;
    const m = fakeManager(() => {
      const s = new FakeGoalSession('t');
      s.onSet = (_p, self) => {
        if (overloads-- > 0) {
          const err = {
            message: 'Selected model is at capacity. Please try a different model.',
            code: 'serverOverloaded',
            willRetry: false,
            at: new Date().toISOString(),
          };
          self.lastError = err;
          self.emit('codex:error', err);
          self.move('blocked');
        } else self.move('complete');
      };
      return s;
    });
    const kernel = kernelWith(m);
    const done = await kernel.wait((await kernel.start(oneGoal({ capacityRetry: { max: 5, backoffMs: 5 } }))).runId);
    expect(done!.nodes.goal.state).toBe('succeeded');
    const session = [...m.sessions.values()][0];
    // Same thread, same objective: only the status is set back to active.
    expect(m.starts).toHaveLength(1);
    expect(session.sets.slice(1)).toEqual([{ status: 'active' }, { status: 'active' }]);
    const data = done!.nodes.goal.data as GoalNodeData;
    expect(data.resumes).toBe(2);
    expect(data.lastError?.code).toBe('serverOverloaded');
  });

  it('gives up on a goal blocked over capacity once the bound is spent, naming the cause', async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('t');
      s.onSet = (_p, self) => {
        self.emit('codex:error', { message: 'at capacity', code: 'serverOverloaded', willRetry: false, at: '' });
        self.move('blocked');
      };
      return s;
    });
    const kernel = kernelWith(m);
    const done = await kernel.wait((await kernel.start(oneGoal({ capacityRetry: { max: 2, backoffMs: 5 } }))).runId);
    expect(done!.nodes.goal.state).toBe('failed');
    expect(done!.nodes.goal.error).toMatch(/did not recover after 2 resume attempts.*serverOverloaded/);
  });

  it('still fails at once on a goal blocked for any other reason', async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('t');
      s.onSet = (_p, self) => {
        self.emit('codex:error', { message: 'bad request', code: 'badRequest', willRetry: false, at: '' });
        self.move('blocked');
      };
      return s;
    });
    const kernel = kernelWith(m);
    const done = await kernel.wait((await kernel.start(oneGoal({ capacityRetry: { max: 5, backoffMs: 5 } }))).runId);
    expect(done!.nodes.goal.state).toBe('failed');
    expect(done!.nodes.goal.error).toBe('goal blocked: bad request');
    expect((done!.nodes.goal.data as GoalNodeData).resumes).toBe(0);
  });

  it('reports a block by what the agent said, not by an error the goal has since recovered from', async () => {
    for (const [willRetry, code] of [
      [true, 'responseStreamDisconnected'],
      [false, 'usageLimitExceeded'],
    ] as const) {
      const m = fakeManager(() => {
        const s = new FakeGoalSession('t');
        s.onSet = (_p, self) => {
          self.emit('codex:error', { message: 'Reconnecting... 1/5', code, willRetry, at: '' });
          self.turnActive = true;
          self.emit('text', 'back at work');
          self.emit('result', { result: 'I need the staging password to go on.' });
          self.move('blocked');
        };
        return s;
      });
      const kernel = kernelWith(m);
      const done = await kernel.wait(
        (
          await kernel.start(
            oneGoal({
              sandboxMode: 'workspace-write',
              fallbackEngines: ['agy'],
              capacityRetry: { max: 1, backoffMs: 5 },
            }),
          )
        ).runId,
      );
      expect(done!.nodes.goal.error).toBe('goal blocked: I need the staging password to go on.');
      // Neither resumed as a capacity block nor moved to the fallback engine.
      expect(m.starts).toHaveLength(1);
      expect([...m.sessions.values()][0].sets).toHaveLength(1);
      const data = done!.nodes.goal.data as GoalNodeData;
      if (willRetry) expect(data.lastError).toBeUndefined();
      else expect(data.lastError).toMatchObject({ code, recovered: true });
    }
  });

  it('resumes a goal codex blocked at a usage limit whose session closed during the wait', async () => {
    const goal = { objective: 'make it faster', tokenBudget: null, tokensUsed: 10, timeUsedSeconds: 1 };
    const m = fakeManager((_config, n) => {
      const s = new FakeGoalSession('t');
      if (n > 1) s.goal = { ...goal, status: 'blocked' };
      s.onSet = (_p, self) => {
        if (n > 1) return self.move('complete');
        const message = "You've hit your usage limit";
        self.emit('codex:error', { message, code: 'usageLimitExceeded', willRetry: false, at: '' });
        self.move('blocked');
        setTimeout(() => self.emit('close', 0), 100);
      };
      return s;
    });
    const kernel = kernelWith(m);
    const done = await kernel.wait((await kernel.start(oneGoal({ capacityRetry: { max: 2, backoffMs: 300 } }))).runId);
    expect(done!.nodes.goal.error).toBeUndefined();
    expect([...m.sessions.values()][1].sets).toEqual([{ status: 'active' }]);
    expect((done!.nodes.goal.data as GoalNodeData).resumes).toBe(1);
  });

  it('waits for the reset time a usage limit gives, as one attempt', async () => {
    const real = Date.now;
    let skew = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + skew);
    try {
      let limited = true;
      const m = fakeManager(() => {
        const s = new FakeGoalSession('t');
        s.onSet = (_p, self) => {
          if (!limited) return self.move('complete');
          self.emit('codex:error', {
            message: 'You have hit your usage limit. Try again in 5 hours',
            code: 'usageLimitExceeded',
            willRetry: false,
            at: '',
          });
          self.move('usageLimited');
        };
        return s;
      });
      const kernel = kernelWith(m);
      const run = await kernel.start(oneGoal({ capacityRetry: { max: 2, backoffMs: 5 } }));
      const session = () => [...m.sessions.values()][0];
      await new Promise((r) => setTimeout(r, 300));
      // Well past the 5 ms backoff: the goal waits for the reset instead of spending its attempts.
      expect(session().sets).toHaveLength(1);
      const data = loadRun(run.runId)!.nodes.goal.data as GoalNodeData;
      expect(data.resumes).toBe(1);
      expect(Date.parse(data.lastError!.resetsAt!) - real()).toBeGreaterThan(4.9 * 3_600_000);
      limited = false;
      skew = 5 * 3_600_000 + 2 * 60_000;
      const done = await kernel.wait(run.runId);
      expect(done!.nodes.goal.state).toBe('succeeded');
      expect((done!.nodes.goal.data as GoalNodeData).resumes).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('waits out more than a five-hour window of a usage limit that names no reset', async () => {
    // Every pause is taken at once: the clock jumps to the end of each announced wait.
    const real = Date.now;
    let skew = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + skew);
    try {
      const m = fakeManager(() => {
        const s = new FakeGoalSession('t');
        s.onSet = (_p, self) => self.move('usageLimited');
        return s;
      });
      const waits: number[] = [];
      const logger = {
        info: (msg: string) => {
          const ms = /resuming in (\d+)ms/.exec(msg);
          if (!ms) return;
          waits.push(Number(ms[1]));
          skew += Number(ms[1]);
        },
        warn: () => {},
        error: () => {},
        debug: () => {},
      };
      const kernel = registerDefaultExecutors(
        new RunKernel({ manager: m as never, nodeTimeoutMs: 1e9, logger: logger as never }),
      );
      const done = await kernel.wait((await kernel.start(oneGoal())).runId);
      expect(done!.nodes.goal.error).toContain('did not recover after 20 resume attempts');
      expect(waits.reduce((a, b) => a + b, 0)).toBeGreaterThan(5 * 3_600_000);
    } finally {
      clock.mockRestore();
    }
  });

  it('resumes a usage-limited goal after a backoff, within its bound', async () => {
    let limits = 2;
    const m = fakeManager(() => {
      const s = new FakeGoalSession('t');
      s.onSet = (p, self) => {
        if (limits-- > 0) self.move('usageLimited');
        else self.move('complete');
        void p;
      };
      return s;
    });
    const kernel = kernelWith(m);
    const done = await kernel.wait((await kernel.start(oneGoal({ capacityRetry: { max: 5, backoffMs: 5 } }))).runId);
    expect(done!.nodes.goal.state).toBe('succeeded');
    const session = [...m.sessions.values()][0];
    expect(session.sets.slice(1)).toEqual([{ status: 'active' }, { status: 'active' }]);
    expect((done!.nodes.goal.data as GoalNodeData).resumes).toBe(2);
  });

  it('gives up for good once the resume bound is spent', async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('t');
      s.onSet = (_p, self) => self.move('usageLimited');
      return s;
    });
    const kernel = kernelWith(m);
    const done = await kernel.wait((await kernel.start(oneGoal({ capacityRetry: { max: 2, backoffMs: 5 } }))).runId);
    expect(done!.nodes.goal.state).toBe('failed');
    expect(done!.nodes.goal.error).toContain('did not recover after 2 resume attempts');
    // The first set plus exactly two resumes: the third was never attempted.
    expect([...m.sessions.values()][0].sets).toHaveLength(3);
  });

  it('nudges an active goal that has stalled with no turn running', async () => {
    let first = true;
    const m = fakeManager(() => {
      const s = new FakeGoalSession('t');
      s.onSet = (_p, self) => {
        if (first)
          first = false; // goes quiet: active, no turn, no news
        else self.move('complete');
      };
      return s;
    });
    const kernel = kernelWith(m);
    const done = await kernel.wait(
      (await kernel.start(oneGoal({ stallMs: 30, capacityRetry: { max: 3, backoffMs: 5 } }))).runId,
    );
    expect(done!.nodes.goal.state).toBe('succeeded');
    expect([...m.sessions.values()][0].sets[1]).toEqual({ status: 'active' });
  });

  it('reattaches the same thread when the app-server exits mid-goal', async () => {
    const m = fakeManager((config, n) => {
      const s = new FakeGoalSession('thread-K');
      if (n === 1) {
        s.onSet = (_p, self) => setTimeout(() => self.emit('close', 1), 5);
      } else {
        // The resumed thread still has its goal and finishes it on its own.
        s.goal = {
          objective: 'make it faster',
          status: 'active',
          tokenBudget: null,
          tokensUsed: 10,
          timeUsedSeconds: 1,
        };
        setTimeout(() => s.move('complete'), 10);
      }
      void config;
      return s;
    });
    const kernel = kernelWith(m);
    const done = await kernel.wait((await kernel.start(oneGoal({ capacityRetry: { max: 3, backoffMs: 5 } }))).runId);
    expect(done!.nodes.goal.state).toBe('succeeded');
    expect(m.starts).toHaveLength(2);
    expect(m.starts[1].resumeSessionId).toBe('thread-K');
    // The objective was set once; the reopened session picked the goal up.
    expect([...m.sessions.values()][1].sets).toEqual([]);
    expect((done!.nodes.goal.data as GoalNodeData).resumes).toBe(1);
  });

  it('hands a reopened session its token budget with the resume, on every engine whose budget is clawo’s', async () => {
    for (const [engine, resume] of [
      ['agy', { status: 'active', tokenBudget: 1000, budgetFrom: 0 }],
      // Codex keeps the goal's budget on the thread.
      ['codex', { status: 'active' }],
    ] as const) {
      const m = fakeManager((_config, n) => {
        const s = new FakeGoalSession('thread-B');
        if (n === 1) {
          s.onSet = (_p, self) => setTimeout(() => self.emit('close', 1), 5);
        } else {
          // The new process finds the goal paused, as a turn-driven engine leaves it.
          s.goal = {
            objective: 'make it faster',
            status: 'paused',
            tokenBudget: null,
            tokensUsed: 10,
            timeUsedSeconds: 1,
          };
          s.onSet = (p, self) => p.status === 'active' && self.move('complete');
        }
        return s;
      });
      const kernel = kernelWith(m);
      const done = await kernel.wait(
        (await kernel.start(oneGoal({ engine, tokenBudget: 1000, capacityRetry: { max: 3, backoffMs: 5 } }))).runId,
      );
      expect(done!.nodes.goal.state).toBe('succeeded');
      expect(m.starts).toHaveLength(2);
      expect([...m.sessions.values()][1].sets).toEqual([resume]);
    }
  });

  it('refuses to start the goal over when the stored thread cannot be resumed', async () => {
    const m = fakeManager((_c, n) => {
      const s = new FakeGoalSession(n === 1 ? 'thread-1' : 'some-new-thread');
      if (n === 1) s.onSet = (_p, self) => setTimeout(() => self.emit('close', 1), 5);
      return s;
    });
    const kernel = kernelWith(m);
    const done = await kernel.wait((await kernel.start(oneGoal({ capacityRetry: { max: 3, backoffMs: 5 } }))).runId);
    expect(done!.nodes.goal.state).toBe('failed');
    expect(done!.nodes.goal.error).toContain('could not resume codex thread thread-1');
    expect([...m.sessions.values()][1].sets).toEqual([]);
  });

  it('on cancel, interrupts the turn and pauses the goal rather than abandoning it', async () => {
    const m = fakeManager(() => new FakeGoalSession('t'));
    const kernel = kernelWith(m);
    const run = await kernel.start(oneGoal());
    await new Promise((r) => setTimeout(r, 50));
    kernel.cancel(run.runId);
    const done = await kernel.wait(run.runId);
    expect(done!.state).toBe('cancelled');
    const session = [...m.sessions.values()][0];
    expect(session.interrupted).toBe(1);
    expect(session.sets.at(-1)).toEqual({ status: 'paused' });
  });

  it('on cancel, counts what the turn it cut short spent, known only once the turn has ended', async () => {
    let cost = 0;
    const m = Object.assign(
      fakeManager(() => {
        const s = new FakeGoalSession('t');
        s.onSet = (p, self) => void (self.turnActive = p.status !== 'paused' || self.turnActive);
        s.interrupt = async () => {
          setTimeout(() => {
            cost = 2.6;
            s.turnActive = false;
          }, 300);
          return { interrupted: true };
        };
        return s;
      }),
      { getStatus: () => ({ model: 'gpt-5.5', stats: { costUsd: cost } }) as never },
    );
    const kernel = kernelWith(m);
    const run = await kernel.start(oneGoal());
    await new Promise((r) => setTimeout(r, 50));
    kernel.cancel(run.runId);
    expect((await kernel.wait(run.runId))!.costUsd).toBeCloseTo(2.6);
  });

  it('on cancel, calls off a wait for the workspace the goal is still in', async () => {
    // setGoal does not return while the session's turn waits for its workspace.
    let release!: () => void;
    const m = Object.assign(
      fakeManager(() => {
        const s = new FakeGoalSession('t');
        s.setGoal = () =>
          new Promise<GoalSnapshot>((_resolve, reject) => (release = () => reject(new Error('called off'))));
        return s;
      }),
      { interrupted: [] as string[] },
    );
    (m as unknown as { interruptSession(name: string): Promise<{ interrupted: boolean }> }).interruptSession = async (
      name: string,
    ) => {
      m.interrupted.push(name);
      release();
      return { interrupted: true };
    };
    const kernel = kernelWith(m);
    const run = await kernel.start(oneGoal());
    await new Promise((r) => setTimeout(r, 50));
    kernel.cancel(run.runId);
    const done = await kernel.wait(run.runId);
    expect(done!.state).toBe('cancelled');
    expect(m.interrupted).toEqual([String(m.starts[0].name)]);
  });

  it('delivers a steer into the running turn', async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('t');
      s.onSet = (_p, self) => {
        self.turnActive = true;
      };
      return s;
    });
    const kernel = kernelWith(m);
    const run = await kernel.start(oneGoal());
    await new Promise((r) => setTimeout(r, 50));
    kernel.steer(run.runId, 'Log this round in WORK_LOG.md before the next one.');
    const session = [...m.sessions.values()][0];
    for (let i = 0; i < 40 && session.steered.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    expect(session.steered).toEqual(['Log this round in WORK_LOG.md before the next one.']);
    session.turnActive = false;
    session.move('complete');
    expect((await kernel.wait(run.runId))!.nodes.goal.state).toBe('succeeded');
  });
});

describe('goal node on an existing thread', () => {
  it('starts on the thread it is given, replacing its goal, and keeps the last reply', async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('thread-given');
      s.goal = { objective: 'old', status: 'complete', tokenBudget: null, tokensUsed: 5, timeUsedSeconds: 1 };
      s.onSet = (_p, self) => {
        self.emit('result', { type: 'result', result: 'Round 3 logged.\nNO-HEADROOM: profiles show nothing left' });
        self.move('complete');
      };
      return s;
    });
    const kernel = kernelWith(m);
    const done = await kernel.wait(
      (await kernel.start(oneGoal({ objective: 'Time check: 90 minutes remain.', threadId: 'thread-given' }))).runId,
    );
    expect(done!.nodes.goal.state).toBe('succeeded');
    expect(m.starts[0].resumeSessionId).toBe('thread-given');
    const session = [...m.sessions.values()][0];
    expect(session.clears).toBe(1);
    expect(session.sets[0].objective).toBe('Time check: 90 minutes remain.');
    expect((done!.nodes.goal.data as GoalNodeData).lastMessage).toContain('NO-HEADROOM');
  });
});

describe('goal workflow', () => {
  it('sends a red verdict back to the same thread with the failing checks, then verifies', async () => {
    const cwd = path.join(tmp, 'repo');
    fs.mkdirSync(cwd);
    const m = fakeManager(() => {
      const s = new FakeGoalSession('thread-R');
      s.onSet = (p, self) => {
        // Second objective: the repair. Only then is the work actually done.
        if (p.objective?.includes('did not pass the acceptance checks'))
          fs.writeFileSync(path.join(cwd, 'done.txt'), 'x');
        self.move('complete');
      };
      return s;
    });
    const contract = {
      checks: [
        {
          id: 'done-file',
          type: 'command' as const,
          cmd: process.execPath,
          args: ['-e', "process.exit(require('fs').existsSync('done.txt') ? 0 : 1)"],
        },
      ],
    };
    const spec = goalWorkflow({ task: 'create done.txt', cwd, contract, maxRepairs: 1, engine: 'codex' });
    const kernel = kernelWith(m);
    const done = await kernel.wait((await kernel.start(spec, { contract } as never)).runId);

    expect(done!.state).toBe('completed');
    expect(done!.outcome).toBe('verified');
    // Both passes ran on one thread: the second session resumed the first's.
    expect(m.starts).toHaveLength(2);
    expect(m.starts[1].resumeSessionId).toBe('thread-R');
    const second = [...m.sessions.values()][1];
    expect(second.clears).toBe(1);
    expect(second.sets[0].objective).toContain('done-file');
    // The agent marks the goal done itself, and cannot see the runtime's checks pass.
    expect(second.sets[0].objective).toContain('runs them again after you stop');
    expect(second.sets[0].objective).toContain('mark the goal complete');
    expect(second.sets[0].objective).toMatch(/---\n\ncreate done\.txt$/);
  });

  it('repairs on a new conversation when the checkpoint holds a session label, which resumes nothing', async () => {
    const cwd = path.join(tmp, 'repo');
    fs.mkdirSync(cwd);
    const m = fakeManager((_c, n) => {
      const s = new FakeGoalSession(n === 1 ? 'cursor-1798049596656-dz84' : 'cursor-live-chat');
      s.onSet = (p, self) => {
        // Second objective: the repair. Only then is the work actually done.
        if (p.objective?.includes('did not pass the acceptance checks'))
          fs.writeFileSync(path.join(cwd, 'done.txt'), 'x');
        self.move('complete');
      };
      return s;
    });
    const contract = {
      checks: [
        {
          id: 'done-file',
          type: 'command' as const,
          cmd: process.execPath,
          args: ['-e', "process.exit(require('fs').existsSync('done.txt') ? 0 : 1)"],
        },
      ],
    };
    const spec = goalWorkflow({ task: 'create done.txt', cwd, contract, maxRepairs: 1, engine: 'cursor' });
    const kernel = kernelWith(m);
    const done = await kernel.wait((await kernel.start(spec, { contract } as never)).runId);

    expect(done!.state).toBe('completed');
    expect(done!.outcome).toBe('verified');
    expect(m.starts).toHaveLength(2);
    expect(m.starts[1].resumeSessionId).toBeUndefined();
    expect([...m.sessions.values()][1].sets[0].objective).toContain('done-file');
  });

  it('sizes the verifier from the checks, so an hours-long judge is not cut at 30 minutes', () => {
    const spec = goalWorkflow({
      task: 't',
      contract: { checks: [{ type: 'command', cmd: 'judge', timeoutMs: 6 * 3600_000 } as never] },
    });
    const verify = spec.nodes.find((n) => n.id === 'verify')!;
    expect(verify.timeoutMs).toBeGreaterThanOrEqual(6 * 3600_000);
    expect(spec.nodes.find((n) => n.id === 'goal')!.timeoutMs).toBeUndefined();
  });
});

describe('goal node after a crash', () => {
  /** Rewrite a finished run's checkpoint to what a process that died at `goal` left behind. */
  async function crashedInGoal(runId: string, edit: (r: RunRecord) => void = () => undefined) {
    const record = loadRun(runId)!;
    record.state = 'running';
    record.endedAt = undefined;
    record.nodes.goal.state = 'running';
    record.currentNode = 'goal';
    edit(record);
    const crashed = acquireLease(runId, 'crashed-process');
    commit(crashed, { record });
    releaseLease(crashed);
  }

  /** The resumed process: any goal it is asked to set completes, so a restart shows up as a session. */
  const finishesAnyGoal = (thread: string) =>
    fakeManager(() => {
      const s = new FakeGoalSession(thread);
      s.onSet = (_p, self) => self.move('complete');
      return s;
    });

  it('finishes a goal that completed before its result was committed, instead of running it again', async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('thread-C');
      s.onSet = (_p, self) => self.move('complete', { tokensUsed: 50 });
      return s;
    });
    const kernel = kernelWith(m);
    const first = await kernel.start(oneGoal());
    expect((await kernel.wait(first.runId))!.nodes.goal.state).toBe('succeeded');
    // The goal reached `complete` and the checkpoint said so; the process died
    // before the node's result landed.
    await crashedInGoal(first.runId);

    const m2 = finishesAnyGoal('thread-C');
    const kernel2 = kernelWith(m2);
    await kernel2.resume(first.runId);
    const done = await kernel2.wait(first.runId);
    expect(m2.starts).toHaveLength(0);
    expect(done!.nodes.goal.state).toBe('succeeded');
    expect(done!.state).toBe('completed');
  });

  it('counts what the turn a killed process left had spent', async () => {
    const m = finishesAnyGoal('thread-K');
    const kernel = kernelWith(m);
    const first = await kernel.start(oneGoal());
    await kernel.wait(first.runId);
    // The checkpoint of a process killed in a turn: $1 recorded, $0.75 in flight, nothing reported to the run.
    await crashedInGoal(first.runId, (r) =>
      Object.assign(r.nodes.goal.data as object, {
        status: 'active',
        costUsd: 1,
        inFlightUsd: 0.75,
        reportedCostUsd: 0,
      }),
    );
    const m2 = Object.assign(finishesAnyGoal('thread-K'), { getStatus: () => ({ stats: { costUsd: 0.25 } }) as never });
    const kernel2 = kernelWith(m2);
    await kernel2.resume(first.runId);
    expect((await kernel2.wait(first.runId))!.costUsd).toBeCloseTo(2);
  });

  it('takes a finished goal up again, on its thread, when the forum has a post for it that it has not seen', async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('thread-F');
      s.onSet = (_p, self) => self.move('complete', { tokensUsed: 50 });
      return s;
    });
    const kernel = kernelWith(m);
    const first = await kernel.start({ ...oneGoal(), forum: true });
    expect((await kernel.wait(first.runId))!.nodes.goal.state).toBe('succeeded');
    // While it was done, a tester left it a FAIL (after the goal's own handover, p00001).
    forumPost(ensureForumSpool(first.runId, {}), 'tester', { title: 'FAIL @goal the boat sinks at the dock' });
    await crashedInGoal(first.runId);

    const m2 = finishesAnyGoal('thread-F');
    const kernel2 = kernelWith(m2);
    await kernel2.resume(first.runId);
    const done = await kernel2.wait(first.runId);
    expect(done!.nodes.goal.state).toBe('succeeded');
    // Reopened on the same thread, with the post in front of the objective.
    expect(m2.starts).toHaveLength(1);
    expect(m2.starts[0].resumeSessionId).toBe('thread-F');
    const objective = [...m2.sessions.values()][0].sets[0].objective ?? '';
    expect(objective).toContain('p00002 tester: FAIL @goal the boat sinks at the dock');
    expect(objective).toMatch(/---\n\nmake it faster$/);
  });

  it('gives a fan-out goal agent the run forum, under its own name', async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('thread-G');
      s.onSet = (_p, self) => self.move('complete');
      return s;
    });
    const kernel = kernelWith(m);
    const run = await kernel.start({
      name: 'team',
      cwd: tmp,
      forum: true,
      nodes: [
        {
          id: 'parts',
          kind: 'fanout',
          prompt: 'build',
          agents: [
            { name: 'lighting', engine: 'codex', objective: 'light the scene' },
            { name: 'sound', engine: 'codex', objective: 'add sound' },
          ],
        } as never,
      ],
    });
    const done = await kernel.wait(run.runId);
    expect(done!.state).toBe('completed');
    const child = loadRun((done!.nodes.parts.data as { goalRuns: Record<string, string> }).goalRuns.lighting)!;
    expect(child.forum).toEqual({ runId: run.runId, agent: 'lighting' });
    const objectives = [...m.sessions.values()].map((s) => s.sets[0].objective ?? '');
    const lighting = objectives.find((o) => o.endsWith('light the scene'))!;
    expect(lighting).toContain('You are "lighting", one agent of a team that shares a forum with sound');
    expect(lighting).toContain(`--as lighting`);
  });

  it('hands a paused goal its token budget when the resumed process takes it up', async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('thread-P');
      s.onSet = (_p, self) => self.move('complete', { tokensUsed: 50 });
      return s;
    });
    const kernel = kernelWith(m);
    const first = await kernel.start(oneGoal({ engine: 'agy', tokenBudget: 1000 }));
    await kernel.wait(first.runId);
    // The process died with the goal paused.
    await crashedInGoal(first.runId, (r) => {
      (r.nodes.goal.data as GoalNodeData).status = 'paused';
    });

    const m2 = fakeManager(() => {
      const s = new FakeGoalSession('thread-P');
      s.goal = { objective: 'make it faster', status: 'paused', tokenBudget: null, tokensUsed: 50, timeUsedSeconds: 1 };
      s.onSet = (p, self) => p.status === 'active' && self.move('complete');
      return s;
    });
    const kernel2 = kernelWith(m2);
    await kernel2.resume(first.runId);
    const done = await kernel2.wait(first.runId);
    expect(m2.starts[0].resumeSessionId).toBe('thread-P');
    expect([...m2.sessions.values()][0].sets).toEqual([{ status: 'active', tokenBudget: 1000, budgetFrom: 0 }]);
    expect(done!.nodes.goal.state).toBe('succeeded');
  });

  it('counts a reopened goal’s budget from where its objective was set on the thread, also when it sets it again', async () => {
    // The thread had used 400 tokens before the objective was set on it.
    const m = fakeManager(() => {
      const s = new FakeGoalSession('thread-Q');
      s.goal = {
        objective: 'earlier work',
        status: 'complete',
        tokenBudget: null,
        tokensUsed: 400,
        timeUsedSeconds: 1,
      };
      s.onSet = (_p, self) => self.move('complete', { tokensUsed: 450 });
      return s;
    });
    const kernel = kernelWith(m);
    const first = await kernel.start(oneGoal({ engine: 'agy', tokenBudget: 1000 }));
    await kernel.wait(first.runId);
    expect((loadRun(first.runId)!.nodes.goal.data as GoalNodeData).budgetFrom).toBe(400);

    // Reopened with the goal paused: the resume says where the budget counts from.
    await crashedInGoal(first.runId, (r) => {
      (r.nodes.goal.data as GoalNodeData).status = 'paused';
    });
    const m2 = fakeManager(() => {
      const s = new FakeGoalSession('thread-Q');
      s.goal = {
        objective: 'make it faster',
        status: 'paused',
        tokenBudget: null,
        tokensUsed: 450,
        timeUsedSeconds: 1,
      };
      s.onSet = (p, self) => p.status === 'active' && self.move('complete');
      return s;
    });
    const kernel2 = kernelWith(m2);
    await kernel2.resume(first.runId);
    await kernel2.wait(first.runId);
    expect([...m2.sessions.values()][0].sets).toEqual([{ status: 'active', tokenBudget: 1000, budgetFrom: 400 }]);

    // Reopened with the goal gone: the same objective is set again, counted from the same place.
    await crashedInGoal(first.runId, (r) => {
      (r.nodes.goal.data as GoalNodeData).status = 'paused';
    });
    const m3 = fakeManager(() => {
      const s = new FakeGoalSession('thread-Q');
      s.onSet = (_p, self) => self.move('complete');
      return s;
    });
    const kernel3 = kernelWith(m3);
    await kernel3.resume(first.runId);
    await kernel3.wait(first.runId);
    expect([...m3.sessions.values()][0].sets).toEqual([
      { objective: 'make it faster', tokenBudget: 1000, budgetFrom: 400 },
    ]);
  });

  it('picks a goal blocked over capacity back up after a crash in the backoff', async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('thread-K');
      s.onSet = (_p, self) => self.move('complete', { tokensUsed: 50 });
      return s;
    });
    const kernel = kernelWith(m);
    const first = await kernel.start(oneGoal());
    await kernel.wait(first.runId);
    // The process died while waiting to resume a goal codex had blocked over capacity.
    await crashedInGoal(first.runId, (r) => {
      const data = r.nodes.goal.data as GoalNodeData;
      data.status = 'blocked';
      data.lastError = { message: 'Selected model is at capacity.', code: 'serverOverloaded', at: '' };
    });

    const m2 = fakeManager(() => {
      const s = new FakeGoalSession('thread-K');
      s.goal = {
        objective: 'make it faster',
        status: 'blocked',
        tokenBudget: null,
        tokensUsed: 50,
        timeUsedSeconds: 1,
      };
      s.onSet = (p, self) => {
        if (p.status === 'active') self.move('complete');
      };
      return s;
    });
    const kernel2 = kernelWith(m2);
    await kernel2.resume(first.runId);
    const done = await kernel2.wait(first.runId);
    expect(m2.starts[0].resumeSessionId).toBe('thread-K');
    expect([...m2.sessions.values()][0].sets).toEqual([{ status: 'active' }]);
    expect(done!.nodes.goal.state).toBe('succeeded');
  });

  it('finishes a repair pass that completed, rather than repairing the same red verdict again', async () => {
    const cwd = path.join(tmp, 'repo');
    fs.mkdirSync(cwd);
    const m = fakeManager(() => {
      const s = new FakeGoalSession('thread-P');
      s.onSet = (p, self) => {
        if (p.objective?.includes('did not pass the acceptance checks'))
          fs.writeFileSync(path.join(cwd, 'done.txt'), 'x');
        self.move('complete');
      };
      return s;
    });
    const contract = {
      checks: [
        {
          id: 'done-file',
          type: 'command' as const,
          cmd: process.execPath,
          args: ['-e', "process.exit(require('fs').existsSync('done.txt') ? 0 : 1)"],
        },
      ],
    };
    const kernel = kernelWith(m);
    const first = await kernel.start(
      goalWorkflow({ task: 'create done.txt', cwd, contract, maxRepairs: 1, engine: 'codex' }),
    );
    const finished = (await kernel.wait(first.runId))!;
    expect(finished.outcome).toBe('verified');
    // Put the run back to the moment the repair goal had completed: the first,
    // red verdict still in force, the second verification not yet run.
    const red = 'verify-v01-01';
    await crashedInGoal(first.runId, (r) => {
      r.outcome = 'refuted';
      r.evidenceId = red;
      r.verdict = { node: 'verify', evidenceId: red, sideEffectSeq: 1 };
      r.nodes.verify.state = 'failed';
      r.nodes.verify.evidenceId = red;
    });

    const m2 = finishesAnyGoal('thread-P');
    const kernel2 = kernelWith(m2);
    await kernel2.resume(first.runId);
    const done = await kernel2.wait(first.runId);
    expect(m2.starts).toHaveLength(0);
    expect(done!.outcome).toBe('verified');
  });
});

describe('goal node spend', () => {
  it('reports the thread spend once, including an attempt that never returned', async () => {
    // Session 1 has spent 0.30 on the thread when its app-server dies; session 2
    // resumes the same thread, spends 0.20 more, and completes. A session reports
    // only its own spend, also on a thread it resumed.
    const costs = [0.3, 0.2];
    const m = fakeManager((_c, n) => {
      const s = new FakeGoalSession('thread-$');
      if (n === 1) s.onSet = (_p, self) => setTimeout(() => self.emit('close', 1), 5);
      else {
        s.goal = { objective: 'o', status: 'active', tokenBudget: null, tokensUsed: 1, timeUsedSeconds: 1 };
        setTimeout(() => s.move('complete'), 10);
      }
      return s;
    });
    const sessionCost = new Map<string, number>();
    const startSession = m.startSession.bind(m);
    Object.assign(m, {
      async startSession(config: Record<string, unknown>) {
        sessionCost.set(String(config.name), costs[m.starts.length] ?? 0);
        return startSession(config);
      },
      getStatus: (name: string) => ({ stats: { costUsd: sessionCost.get(name) ?? 0 } }),
    });
    const kernel = kernelWith(m);
    const done = await kernel.wait((await kernel.start(oneGoal({ capacityRetry: { max: 3, backoffMs: 5 } }))).runId);
    expect(done!.nodes.goal.state).toBe('succeeded');
    expect(done!.costUsd).toBeCloseTo(0.5, 6);
    expect((done!.nodes.goal.data as GoalNodeData).reportedCostUsd).toBeCloseTo(0.5, 6);
  });

  /** A goal whose checks pass on the third visit, each visit's session spending the next of `costs`. */
  async function repairRun(costs: number[], maxBudgetUsd?: number) {
    const cwd = path.join(tmp, 'repo');
    fs.mkdirSync(cwd);
    const sessionCost = new Map<string, number>();
    const m = fakeManager((config, n) => {
      const s = new FakeGoalSession('thread-R');
      s.onSet = (p, self) => {
        if (p.objective === undefined) return;
        sessionCost.set(String(config.name), costs[n - 1] ?? 0);
        if (n === 3) fs.writeFileSync(path.join(cwd, 'done.txt'), 'x');
        self.move('complete');
      };
      return s;
    });
    Object.assign(m, { getStatus: (name: string) => ({ stats: { costUsd: sessionCost.get(name) ?? 0 } }) });
    const contract = { checks: [{ id: 'done-file', type: 'file' as const, path: 'done.txt' }] };
    const spec = {
      ...goalWorkflow({ task: 'create done.txt', cwd, contract, maxRepairs: 2, engine: 'codex' }),
      ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
    };
    const kernel = kernelWith(m);
    return (await kernel.wait((await kernel.start(spec, { contract } as never)).runId))!;
  }

  it('adds up the spend of every repair round', async () => {
    const done = await repairRun([5, 3, 2]);
    expect(done.outcome).toBe('verified');
    expect(done.nodes.goal.visits).toBe(3);
    expect(done.costUsd).toBeCloseTo(10, 6);
  });

  it('holds the repair rounds together to the run’s spend cap', async () => {
    const done = await repairRun([5, 3, 2], 7);
    expect(done.outcome).not.toBe('verified');
    expect(done.costUsd).toBeCloseTo(8, 6);
  });
});

describe('goal objective limit', () => {
  it('refuses an objective Codex would reject, before opening a session', async () => {
    const m = fakeManager(() => new FakeGoalSession('t'));
    const kernel = kernelWith(m);
    const done = await kernel.wait(
      (await kernel.start(oneGoal({ objective: 'x'.repeat(GOAL_OBJECTIVE_MAX_CHARS + 1) }))).runId,
    );
    expect(done!.nodes.goal.state).toBe('failed');
    expect(done!.nodes.goal.error).toContain('put the full brief in a file');
    expect(m.starts).toHaveLength(0);
  });

  it('keeps the objective whole and cuts the preface to fit', () => {
    const objective = 'o'.repeat(GOAL_OBJECTIVE_MAX_CHARS - 100);
    const out = composeObjective(['p'.repeat(500)], objective);
    expect([...out].length).toBeLessThanOrEqual(GOAL_OBJECTIVE_MAX_CHARS);
    expect(out.endsWith(`---\n\n${objective}`)).toBe(true);
    expect(out).toContain('[cut to fit');
    expect(composeObjective(['short'], 'task')).toBe('short\n\n---\n\ntask');
    expect(composeObjective(['p'], 'o'.repeat(GOAL_OBJECTIVE_MAX_CHARS))).toBe('o'.repeat(GOAL_OBJECTIVE_MAX_CHARS));
  });

  it('starts a fresh thread on a revisit when the first goal was never set', async () => {
    // Codex writes a thread to disk with its first turn: a thread whose goal was
    // refused has nothing to resume, and resuming it would fail.
    const cwd = path.join(tmp, 'repo');
    fs.mkdirSync(cwd);
    const m = fakeManager((_c, n) => {
      const s = new FakeGoalSession(`thread-${n}`);
      if (n === 1) {
        s.setGoal = async () => {
          throw new Error('thread/goal/set failed: refused');
        };
      } else {
        s.onSet = (_p, self) => {
          fs.writeFileSync(path.join(cwd, 'done.txt'), 'x');
          self.move('complete', { tokensUsed: 10 });
        };
      }
      return s;
    });
    const contract = {
      checks: [
        {
          id: 'done-file',
          type: 'command' as const,
          cmd: process.execPath,
          args: ['-e', "process.exit(require('fs').existsSync('done.txt') ? 0 : 1)"],
        },
      ],
    };
    const spec = goalWorkflow({ task: 'create done.txt', cwd, contract, maxRepairs: 1, engine: 'codex' });
    const kernel = kernelWith(m);
    const done = await kernel.wait((await kernel.start(spec, { contract } as never)).runId);
    expect(done!.outcome).toBe('verified');
    expect(m.starts).toHaveLength(2);
    expect(m.starts[1].resumeSessionId).toBeUndefined();
    expect((done!.nodes.goal.data as GoalNodeData).threadId).toBe('thread-2');
    // The fresh thread still hears why the run came back.
    const fresh = [...m.sessions.values()][1].sets[0].objective ?? '';
    expect(fresh).toContain('did not pass the acceptance checks');
    expect(fresh).toContain('done-file');
  });

  it('briefs another goal node that takes over after a red verdict', async () => {
    const cwd = path.join(tmp, 'repo');
    fs.mkdirSync(cwd);
    const m = fakeManager((_c, n) => {
      const s = new FakeGoalSession(`thread-${n}`);
      s.onSet = (_p, self) => {
        if (n === 2) fs.writeFileSync(path.join(cwd, 'done.txt'), 'x');
        self.move('complete');
      };
      return s;
    });
    const contract = {
      checks: [
        {
          id: 'done-file',
          type: 'command' as const,
          cmd: process.execPath,
          args: ['-e', "process.exit(require('fs').existsSync('done.txt') ? 0 : 1)"],
        },
      ],
    };
    const spec: WorkflowSpec = {
      name: 'fresh-node',
      cwd,
      contract,
      nodes: [
        {
          id: 'implement',
          kind: 'goal',
          objective: 'create done.txt',
          engine: 'codex',
          onFailure: 'continue',
        } as never,
        { id: 'verify', kind: 'verifier', contract: 'run', cwd, onFailure: 'continue' } as never,
        {
          id: 'gate',
          kind: 'router',
          routes: [{ when: { type: 'node_failed', node: 'verify' }, to: 'implement-fresh' }],
          default: 'end',
        } as never,
        {
          id: 'implement-fresh',
          kind: 'goal',
          objective: 'create done.txt',
          engine: 'codex',
          onFailure: 'continue',
        } as never,
        { id: 'verify-2', kind: 'verifier', contract: 'run', cwd, onFailure: 'continue' } as never,
        { id: 'end', kind: 'router', routes: [] } as never,
      ],
    };
    const kernel = kernelWith(m);
    const done = await kernel.wait((await kernel.start(spec, { contract } as never)).runId);
    expect(done!.outcome).toBe('verified');
    const first = [...m.sessions.values()][0].sets[0].objective;
    const takeover = [...m.sessions.values()][1].sets[0].objective ?? '';
    // The first visit of the run has nothing to report; the takeover, on its own
    // first visit, gets the failing checks.
    expect(first).toBe('create done.txt');
    expect(takeover).toContain('done-file');
    expect(takeover).toMatch(/---\n\ncreate done\.txt$/);
  });
});

/**
 * The same node on Claude Code. The manager hands out the goal surface through
 * `goalSession(name, open)`; the fake stands in for `ClaudeGoalSession`, whose
 * thread is the session id the node chose (`open.threadId`).
 */
function claudeManager(script: (s: FakeGoalSession, n: number) => void) {
  const base = fakeManager(() => new FakeGoalSession(''));
  const opens: Array<Record<string, unknown>> = [];
  const sessions = new Map<string, FakeGoalSession>();
  const manager = {
    ...base,
    opens,
    sessions,
    async startSession(config: Record<string, unknown>) {
      base.starts.push(config);
      return { name: config.name } as never;
    },
    goalSession(name: string, open: Record<string, unknown> = {}) {
      let s = sessions.get(name);
      if (!s) {
        opens.push(open);
        s = new FakeGoalSession(String(open.threadId ?? ''));
        sessions.set(name, s);
        script(s, opens.length);
      }
      return s as never;
    },
  };
  return manager;
}

describe('goal node on claude', () => {
  it('on a repair sends the failing checks before the goal, whose condition is the objective alone', async () => {
    // Claude's /goal is judged by a model that reads only the conversation. A
    // repair objective that called the runtime's checks the definition of done
    // could never be met in it: the hook blocked the stop until the CLI gave up.
    const cwd = path.join(tmp, 'repo');
    fs.mkdirSync(cwd);
    const m = claudeManager((s) => {
      s.onSet = (p, self) => {
        if ((p as { context?: string }).context?.includes('done-file'))
          fs.writeFileSync(path.join(cwd, 'done.txt'), 'x');
        self.move('complete');
      };
    });
    const contract = {
      checks: [
        {
          id: 'done-file',
          type: 'command' as const,
          cmd: process.execPath,
          args: ['-e', "process.exit(require('fs').existsSync('done.txt') ? 0 : 1)"],
        },
      ],
    };
    const spec = goalWorkflow({ task: 'create done.txt', cwd, contract, maxRepairs: 1, engine: 'claude' });
    const kernel = kernelWith(m as never);
    const done = await kernel.wait((await kernel.start(spec, { contract } as never)).runId);

    expect(done!.outcome).toBe('verified');
    const repair = [...m.sessions.values()][1].sets[0] as { objective?: string; context?: string };
    // The condition the judge holds the agent to is the caller's objective and nothing else.
    expect(repair.objective).toBe('create done.txt');
    expect(repair.context).toContain('done-file');
    expect(repair.context).toContain('not part of the goal');
    expect(repair.context).not.toContain('definition of done');
  });

  it('passes disallowedTools to the claude session, and refuses them on codex before starting', async () => {
    const m = claudeManager((s) => {
      s.onSet = (_p, self) => self.move('complete');
    });
    const kernel = kernelWith(m as never);
    const done = await kernel.wait(
      (await kernel.start(oneGoal({ engine: 'claude', disallowedTools: ['ScheduleWakeup', 'Monitor'] }))).runId,
    );
    expect(done!.nodes.goal.state).toBe('succeeded');
    expect(m.starts[0].disallowedTools).toEqual(['ScheduleWakeup', 'Monitor']);

    const codex = kernelWith(fakeManager(() => new FakeGoalSession('t')));
    await expect(codex.start(oneGoal({ disallowedTools: ['shell'] }))).rejects.toThrow(
      /disallowedTools is not supported on engine 'codex'/,
    );
  });

  it('refuses a read-only goal that would run on Claude Code, whose goal loop cannot be held to reading', async () => {
    const kernel = kernelWith(fakeManager(() => new FakeGoalSession('t')));
    await expect(kernel.start(oneGoal({ engine: 'claude', sandboxMode: 'read-only' }))).rejects.toThrow(
      /sandboxMode 'read-only' is not supported on a Claude Code goal/,
    );
    await expect(
      kernel.start(oneGoal({ engine: 'codex', sandboxMode: 'read-only', fallbackEngines: ['claude'] })),
    ).rejects.toThrow(/not supported on a Claude Code goal/);
    await expect(
      kernel.start({
        name: 'f',
        cwd: '/tmp',
        nodes: [
          {
            id: 'fan',
            kind: 'fanout',
            prompt: 'p',
            agents: [{ name: 'a', engine: 'claude', objective: 'o', sandboxMode: 'read-only' }],
          } as never,
        ],
      }),
    ).rejects.toThrow(/agent 'a' runs a goal, and sandboxMode 'read-only' is not supported on a Claude Code goal/);
    // On codex it holds.
    expect((await kernel.start(oneGoal({ engine: 'codex', sandboxMode: 'read-only' }))).runId).toBeTruthy();
  });

  it('opens a claude session with its own id and a transcript it can resume, then completes', async () => {
    const m = claudeManager((s) => {
      s.onSet = (_p, self) => self.move('complete', { tokensUsed: 42 });
    });
    const kernel = kernelWith(m as never);
    const run = await kernel.start(
      oneGoal({ engine: 'claude', sandboxMode: 'danger-full-access', launcher: ['/opt/sandbox.sh', 'llava', '0 1'] }),
    );
    const done = await kernel.wait(run.runId);

    expect(done!.nodes.goal.state).toBe('succeeded');
    const start = m.starts[0];
    expect(start).toMatchObject({
      engine: 'claude',
      skipPersistence: true,
      launcher: ['/opt/sandbox.sh', 'llava', '0 1'],
      permissionMode: 'bypassPermissions',
    });
    // `noSessionPersistence` would stop claude writing the transcript `--resume` needs.
    expect(start.noSessionPersistence).toBeUndefined();
    expect(start.sandboxMode).toBeUndefined();
    expect(start.customSessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(m.opens[0]).toMatchObject({ threadId: start.customSessionId, resumed: false });
    expect((done!.nodes.goal.data as GoalNodeData).threadId).toBe(start.customSessionId);
  });

  it("holds the goal's session to the run's permissionLimits, and refuses tools its engine cannot hold", async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('thread-L');
      s.onSet = (_p, self) => self.move('complete');
      return s;
    });
    const kernel = kernelWith(m);
    const held = await kernel.start(oneGoal(), { permissionLimits: { permissionMode: 'acceptEdits' } });
    expect((await kernel.wait(held.runId))!.nodes.goal.state).toBe('succeeded');
    expect(m.starts[0]).toMatchObject({ permissionMode: 'acceptEdits', sandboxMode: 'workspace-write' });

    // A session that only reads: so does its goal.
    const reads = await kernel.start(oneGoal(), { permissionLimits: { sandboxMode: 'read-only' } });
    expect((await kernel.wait(reads.runId))!.nodes.goal.state).toBe('succeeded');
    expect(m.starts[1]).toMatchObject({ permissionMode: 'plan', sandboxMode: 'read-only' });

    // Codex takes no tool lists: a goal for a session that denies tools does not start there.
    const tools = await kernel.start(oneGoal(), { permissionLimits: { disallowedTools: ['WebFetch'] } });
    const refused = (await kernel.wait(tools.runId))!;
    expect(refused.nodes.goal.state).toBe('failed');
    expect(refused.nodes.goal.error).toMatch(/denies tools \(WebFetch\).*engine 'codex-app'/);
    expect(m.starts).toHaveLength(2);
  });

  it('resumes the same claude session after the process exits, handing over what it spent', async () => {
    const m = claudeManager((s, n) => {
      if (n === 1) {
        s.onSet = (_p, self) => {
          self.move('active', { tokensUsed: 700, timeUsedSeconds: 30 });
          setTimeout(() => self.emit('close', 1), 10);
        };
      } else {
        s.goal = {
          objective: 'make it faster',
          status: 'active',
          tokenBudget: null,
          tokensUsed: 700,
          timeUsedSeconds: 30,
        };
        setTimeout(() => s.move('complete', { tokensUsed: 900 }), 10);
      }
    });
    const kernel = kernelWith(m as never);
    const done = await kernel.wait(
      (await kernel.start(oneGoal({ engine: 'claude', capacityRetry: { max: 3, backoffMs: 5 } }))).runId,
    );

    expect(done!.nodes.goal.state).toBe('succeeded');
    expect(m.starts).toHaveLength(2);
    const first = m.starts[0].customSessionId;
    expect(m.starts[1].resumeSessionId).toBe(first);
    expect(m.starts[1].customSessionId).toBeUndefined();
    expect(m.opens[1]).toMatchObject({
      threadId: first,
      resumed: true,
      objective: 'make it faster',
      tokensUsed: 700,
      timeUsedSeconds: 30,
    });
  });

  it('runs the claude session in the sandbox the goal asks for, or the session it is for has', async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('thread-S');
      s.onSet = (_p, self) => self.move('complete');
      return s;
    });
    Object.assign(m, { goalSession: (name: string) => m.sessions.get(name) });
    const kernel = kernelWith(m);
    await kernel.wait((await kernel.start(oneGoal({ engine: 'claude', sandboxMode: 'workspace-write' }))).runId);
    expect(m.starts[0]).toMatchObject({ engine: 'claude', sandboxMode: 'workspace-write' });
    const limits = { permissionLimits: { permissionMode: 'acceptEdits', sandboxMode: 'workspace-write' } } as const;
    await kernel.wait((await kernel.start(oneGoal({ engine: 'claude' }), limits)).runId);
    expect(m.starts[1]).toMatchObject({ permissionMode: 'acceptEdits', sandboxMode: 'workspace-write' });
    await kernel.wait((await kernel.start(oneGoal({ engine: 'claude' }))).runId);
    expect(m.starts[2].sandboxMode).toBeUndefined();
  });

  it('refuses at start a goal on an engine that runs no goal, instead of running it on codex', async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('t');
      s.onSet = (_p, self) => self.move('complete', { tokensUsed: 1, timeUsedSeconds: 1 });
      return s;
    });
    const kernel = kernelWith(m);
    for (const engine of ['custom', 'gemini', 'nope']) {
      await expect(kernel.start(oneGoal({ engine }))).rejects.toThrow(
        new RegExp(`a goal runs on engine .*not '${engine}'`),
      );
    }
    await expect(kernel.start(oneGoal({ engine: 'acp' }))).rejects.toThrow(/names its agent preset \(acpAgent\)/);
    expect(m.starts).toEqual([]);
    const done = await kernel.wait((await kernel.start(oneGoal({ engine: 'codex-app' }))).runId);
    expect(m.starts[0]).toMatchObject({ engine: 'codex-app' });
    expect(done!.nodes.goal.state).toBe('succeeded');
  });

  it('fails clearly when the manager has no goal surface for claude', async () => {
    const m = fakeManager(() => new FakeGoalSession('t'));
    const kernel = kernelWith(m);
    const done = await kernel.wait((await kernel.start(oneGoal({ engine: 'claude' }))).runId);
    expect(done!.nodes.goal.state).toBe('failed');
    expect(done!.nodes.goal.error).toContain('the claude session has no goal surface');
  });

  it('carries the engine through the goal template, and leaves an unnamed one to the configured default', async () => {
    const claude = goalWorkflow({ task: 'x', cwd: tmp, engine: 'claude' });
    expect(claude.nodes[0]).toMatchObject({ kind: 'goal', engine: 'claude' });
    const unnamed = goalWorkflow({ task: 'x', cwd: tmp });
    expect('engine' in unnamed.nodes[0]).toBe(false);
    // The run fixes it when it starts: Claude Code out of the box.
    const kernel = kernelWith(fakeManager(() => new FakeGoalSession('t')));
    const run = await kernel.start(unnamed);
    expect(run.spec.nodes[0]).toMatchObject({ kind: 'goal', engine: 'claude' });
    await kernel.wait(run.runId);
  });
});

describe('fan-out agents that run goals', () => {
  /** Goal sessions complete when set; plain sends answer for the turn agents. */
  function mixedManager() {
    const m = fakeManager((c) => {
      const s = new FakeGoalSession(`thread-${String(c.name).split('-').pop()}`);
      s.onSet = (_p, self) => self.move('complete', { tokensUsed: 7 });
      return s;
    });
    return Object.assign(m, {
      async sendMessage() {
        return { output: 'turn answer' } as never;
      },
    });
  }

  const spec = (cwd: string): WorkflowSpec => ({
    name: 'parallel-impl',
    cwd,
    nodes: [
      {
        id: 'impl',
        kind: 'fanout',
        prompt: 'review it',
        agents: [
          { name: 'alpha', engine: 'codex', objective: 'build it in alpha', cwd: 'copy-a' },
          { name: 'beta', engine: 'codex', objective: 'build it in beta', cwd: 'copy-b' },
          { name: 'gamma', engine: 'claude' },
        ],
      } as never,
    ],
  });

  it('runs each goal agent as its own goal run in its own directory, beside the turn agents', async () => {
    const m = mixedManager();
    const kernel = kernelWith(m);
    const done = await kernel.wait((await kernel.start(spec(tmp))).runId);
    expect(done!.nodes.impl.state).toBe('succeeded');
    const data = done!.nodes.impl.data as {
      results: Array<{ agent: string; ok: boolean; cwd: string; goal?: { runId: string; status?: string } }>;
      goalRuns: Record<string, string>;
    };
    const by = Object.fromEntries(data.results.map((r) => [r.agent, r]));
    expect(Object.keys(by)).toEqual(['alpha', 'beta', 'gamma']);
    expect(by.alpha).toMatchObject({ ok: true, cwd: path.join(tmp, 'copy-a'), goal: { status: 'complete' } });
    expect(by.beta).toMatchObject({ ok: true, cwd: path.join(tmp, 'copy-b'), goal: { status: 'complete' } });
    expect(by.gamma).toMatchObject({ ok: true, cwd: tmp });
    expect(by.gamma.goal).toBeUndefined();
    // Each goal set on a session started in its agent's directory, under its own child run.
    const goalStarts = m.starts.filter((c) => c.engine === 'codex-app');
    expect(goalStarts.map((c) => c.cwd).sort()).toEqual([path.join(tmp, 'copy-a'), path.join(tmp, 'copy-b')]);
    expect(data.goalRuns.alpha).toBe(by.alpha.goal!.runId);
    expect(data.goalRuns.alpha).not.toBe(data.goalRuns.beta);
    const objectives = [...m.sessions.values()].map((s) => s.sets[0]?.objective).filter(Boolean);
    expect(objectives.sort()).toEqual(['build it in alpha', 'build it in beta']);
  });

  it("gives every agent the fan-out's own timeout as its wait for the workspace, sized for agents that take turns", async () => {
    const m = mixedManager();
    const kernel = kernelWith(m);
    const run = await kernel.start(spec(tmp));
    const done = await kernel.wait(run.runId);
    expect(done!.nodes.impl.state).toBe('succeeded');
    // A node written without `timeoutMs` is bounded for its agents one after another: the turn agent, then each goal.
    const agents = (spec(tmp).nodes[0] as FanoutNode).agents;
    const bound = fanoutAgentsBudget(agents, undefined);
    expect(bound).toBe(3 * (30 * 60_000 + 30_000));
    // Each agent waits for the writers ahead of it for as long as the node may run, goals included.
    expect(m.starts.map((c) => [c.engine, c.workspaceLockTimeoutMs])).toEqual(
      expect.arrayContaining([
        ['claude', bound],
        ['codex-app', bound],
        ['codex-app', bound],
      ]),
    );
    expect(m.starts).toHaveLength(3);
    const goalRuns = (done!.nodes.impl.data as { goalRuns: Record<string, string> }).goalRuns;
    expect(loadRun(goalRuns.alpha)!.spec.nodes[0]).toMatchObject({ kind: 'goal', workspaceLockTimeoutMs: bound });

    // A node's own timeout is the wait.
    const m2 = mixedManager();
    const kernel2 = kernelWith(m2);
    const timed = await kernel2.start({
      ...spec(tmp),
      nodes: [{ ...(spec(tmp).nodes[0] as FanoutNode), timeoutMs: 7_200_000 }],
    });
    await kernel2.wait(timed.runId);
    expect(m2.starts.map((c) => c.workspaceLockTimeoutMs)).toEqual([7_200_000, 7_200_000, 7_200_000]);
  });

  it('sizes the fan-out template for goals that take turns, and refuses a bad wait on a goal node', () => {
    const agents = [
      { name: 'a', engine: 'codex' as const, objective: 'part a', timeoutMs: 2 * 3_600_000 },
      { name: 'b', engine: 'codex' as const, objective: 'part b', timeoutMs: 3 * 3_600_000 },
      { name: 'c', engine: 'claude' as const },
    ];
    const node = fanoutWorkflow({ task: 't', cwd: tmp, agents }).nodes[0] as FanoutNode;
    // One turn agent, then the two goals one after the other — not the longer goal alone.
    expect(node.timeoutMs).toBe(30 * 60_000 + 30_000 + 2 * 3_600_000 + 30_000 + 3 * 3_600_000 + 30_000);
    expect(() => validateSpec(oneGoal({ workspaceLockTimeoutMs: 0 }))).toThrow(
      /workspaceLockTimeoutMs must be a positive number/,
    );
    expect(() => validateSpec(oneGoal({ workspaceLockTimeoutMs: 60_000 }))).not.toThrow();
  });

  it('refuses at start a goal agent on an engine no goal runs on, and synthesis beside goal agents', async () => {
    const kernel = kernelWith(mixedManager());
    const one = (agent: Record<string, unknown>, extra: Record<string, unknown> = {}): WorkflowSpec => ({
      name: 'bad',
      cwd: tmp,
      nodes: [{ id: 'impl', kind: 'fanout', prompt: 'x', agents: [agent], ...extra } as never],
    });
    // A goal agent with no engine takes the configured default (Claude Code out of the box).
    const unnamed = await kernel.start(one({ name: 'a', objective: 'do it' }));
    expect((unnamed.spec.nodes[0] as { agents: Array<{ engine?: string }> }).agents[0].engine).toBe('claude');
    await kernel.wait(unnamed.runId);
    await expect(kernel.start(one({ name: 'a', engine: 'custom', objective: 'do it' }))).rejects.toThrow(
      /agent 'a' runs a goal, and a goal runs on engine .*not 'custom'/,
    );
    await expect(kernel.start(one({ name: 'a', engine: 'acp', objective: 'do it' }))).rejects.toThrow(
      /names its agent preset/,
    );
    await expect(
      kernel.start(one({ name: 'a', engine: 'codex', objective: 'do it' }, { synthesize: true })),
    ).rejects.toThrow(/synthesize is not supported/);
  });

  it('reattaches to its goal runs after the parent process dies, instead of starting them again', async () => {
    const m = mixedManager();
    const kernel = kernelWith(m);
    const first = await kernel.start(spec(tmp));
    await kernel.wait(first.runId);
    // Put the parent back to the moment its fan-out node was still running.
    const record = loadRun(first.runId)!;
    record.state = 'running';
    record.endedAt = undefined;
    record.nodes.impl.state = 'running';
    record.currentNode = 'impl';
    const crashed = acquireLease(first.runId, 'crashed-process');
    commit(crashed, { record });
    releaseLease(crashed);

    const m2 = mixedManager();
    const kernel2 = kernelWith(m2);
    await kernel2.resume(first.runId);
    const done = await kernel2.wait(first.runId);
    expect(done!.nodes.impl.state).toBe('succeeded');
    // The goals had already finished: they are adopted, not set again.
    expect(m2.starts.filter((c) => c.engine === 'codex-app')).toHaveLength(0);
    const data = done!.nodes.impl.data as { goalRuns: Record<string, string> };
    expect(data.goalRuns).toEqual((record.nodes.impl.data as { goalRuns: Record<string, string> }).goalRuns);
  });
});

describe('a goal agent in a worktree of its own', () => {
  const git = (...a: string[]) =>
    execFileSync('git', ['-C', tmp, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
      encoding: 'utf8',
    }).trim();

  it.each([
    ['', false],
    [', over which 8.15.1 had left a plain directory', true],
  ])('goes on in that worktree, on its branch, after the parent process stopped%s', async (_name, leftover) => {
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(tmp, '.gitignore'), 'wf/\nspool/\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    const writes = (file: string, then: (s: FakeGoalSession) => void) =>
      fakeManager((config) => {
        const s = new FakeGoalSession('thread-W');
        s.onSet = (_p, self) => {
          fs.writeFileSync(path.join(String(config.cwd), file), 'x\n');
          then(self);
        };
        return s;
      });
    let working = () => {};
    const atWork = new Promise<void>((r) => (working = r));
    const kernel = kernelWith(writes('first.txt', () => working()));
    const run = await kernel.start({
      name: 'wt-goal',
      cwd: tmp,
      nodes: [
        {
          id: 'f',
          kind: 'fanout',
          prompt: 'x',
          agents: [{ name: 'a', engine: 'codex', objective: 'build it', workspace: 'worktree' }],
        } as never,
      ],
    });
    await atWork;
    await kernel.shutdown();
    const { worktree } = agentWorktreePlace(run.runId, 'f', 'a');
    expect(fs.existsSync(worktree)).toBe(false);
    if (leftover) {
      fs.mkdirSync(worktree);
      fs.writeFileSync(path.join(worktree, 'late.txt'), 'x\n');
    }

    const kernel2 = kernelWith(writes('second.txt', (s) => s.move('complete')));
    await kernel2.resume(run.runId);
    const done = (await kernel2.wait(run.runId))!;
    expect(done.error).toBeUndefined();
    const [r] = (done.nodes.f.data as { results: Array<{ branch: string }> }).results;
    expect(git('ls-tree', '--name-only', r.branch).split('\n')).toEqual(
      expect.arrayContaining(['first.txt', 'second.txt', ...(leftover ? ['late.txt'] : [])]),
    );
    expect(fs.existsSync(`${worktree}.left`)).toBe(false);
    expect(git('branch', '--list', 'clawo/*', '--format=%(refname:short)')).toBe(r.branch);
  });
});

describe('what the goals of a fan-out spent', () => {
  it('is that of every goal run a retry or another visit starts, each counted once', async () => {
    const m = fakeManager((_c, n) => {
      const s = new FakeGoalSession(`thread-${n}`);
      s.onSet = (_p, self) => self.move('blocked');
      return s;
    });
    Object.assign(m, { getStatus: () => ({ stats: { costUsd: 2 } }) });
    const kernel = kernelWith(m);
    const agents = [{ name: 'alpha', engine: 'codex', objective: 'build it' }];
    const done = await kernel.wait(
      (
        await kernel.start({
          name: 'f',
          cwd: tmp,
          nodes: [
            {
              id: 'f',
              kind: 'fanout',
              prompt: 'x',
              agents,
              retry: { max: 1, backoffMs: 1 },
              onFailure: 'continue',
            } as never,
            { id: 'r', kind: 'router', routes: [{ when: { type: 'visits_lt', node: 'f', n: 2 }, to: 'f' }] },
          ],
        })
      ).runId,
    );
    expect(done!.nodes.f.visits).toBe(2);
    // Two visits of two attempts, each with a goal run of its own.
    expect(m.starts).toHaveLength(4);
    expect(done!.costUsd).toBeCloseTo(8, 6);
  });
});

describe("a goal under the run's spend cap", () => {
  it('stops, paused, once it has spent what was left of the cap', async () => {
    const m = fakeManager(() => new FakeGoalSession('thread-$'));
    const withCost = { ...m, getStatus: () => ({ stats: { costUsd: 2.5 } }) };
    const kernel = kernelWith(withCost as never);
    const run = await kernel.start({ ...oneGoal(), maxBudgetUsd: 2 });
    const done = await kernel.wait(run.runId);
    expect(done!.nodes.goal.state).toBe('failed');
    expect(done!.nodes.goal.error).toMatch(/the run's budget is spent: this goal cost \$2\.50 of the \$2\.00 left/);
    const session = [...m.sessions.values()][0];
    expect(session.sets.at(-1)).toEqual({ status: 'paused' });
  });

  it('counts the turn in flight, whose cost comes only when it ends', async () => {
    const m = fakeManager(() => new FakeGoalSession('thread-$'));
    const running = { ...m, getStatus: () => ({ stats: { costUsd: 0.5 } }), inFlightSpendUsd: () => 1.75 };
    const kernel = kernelWith(running as never);
    const run = await kernel.start({ ...oneGoal(), maxBudgetUsd: 2 });
    const done = await kernel.wait(run.runId);
    expect(done!.nodes.goal.error).toMatch(/this goal cost \$2\.25 of the \$2\.00 left/);
  });

  it('holds a fan-out goal agent to what is left of the cap, or to the fan-out’s own per-agent cap when lower', async () => {
    for (const [perAgent, cap] of [
      [undefined, 2],
      [1.5, 1.5],
    ] as const) {
      // Left alone, the goal would complete having spent $2.50.
      const m = fakeManager(() => {
        const s = new FakeGoalSession('thread-fan$');
        s.onSet = (_p, self) => setTimeout(() => self.move('complete'), 300);
        return s;
      });
      const kernel = kernelWith({ ...m, getStatus: () => ({ stats: { costUsd: 2.5 } }) } as never);
      const run = await kernel.start({
        name: 'fan-capped',
        cwd: tmp,
        maxBudgetUsd: 2,
        nodes: [
          {
            id: 'fan',
            kind: 'fanout',
            prompt: 'p',
            ...(perAgent ? { maxBudgetUsd: perAgent } : {}),
            agents: [{ name: 'g', engine: 'codex', objective: 'make it faster' }],
          } as never,
        ],
      });
      const done = await kernel.wait(run.runId);
      const child = loadRun((done!.nodes.fan.data as { goalRuns: Record<string, string> }).goalRuns.g)!;
      expect(child.spec.maxBudgetUsd).toBe(cap);
      expect(child.nodes.goal.state).toBe('failed');
      expect(child.nodes.goal.error).toContain(`this goal cost $2.50 of the $${cap.toFixed(2)} left`);
      expect([...m.sessions.values()][0].sets.at(-1)).toEqual({ status: 'paused' });
    }
  });
});

describe('goals of one fan-out, run at once', () => {
  it('each get an even share of what is left of the run, not the whole of it', async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('thread-share');
      s.onSet = (_p, self) => self.move('complete', { tokensUsed: 1, timeUsedSeconds: 1 });
      return s;
    });
    const kernel = kernelWith(m);
    const run = await kernel.start({
      name: 'fan-shared',
      cwd: tmp,
      maxBudgetUsd: 2,
      nodes: [
        {
          id: 'fan',
          kind: 'fanout',
          prompt: 'p',
          agents: [
            { name: 'a', engine: 'codex', objective: 'make it faster' },
            { name: 'b', engine: 'codex', objective: 'make it smaller' },
          ],
        } as never,
      ],
    });
    const done = await kernel.wait(run.runId);
    const goalRuns = (done!.nodes.fan.data as { goalRuns: Record<string, string> }).goalRuns;
    for (const name of ['a', 'b']) expect(loadRun(goalRuns[name])!.spec.maxBudgetUsd).toBe(1);
  });
});

describe("a goal's spend in the run's ledger row", () => {
  it('is counted under the engine and model the goal ran on', async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('thread-L');
      s.onSet = (_p, self) => self.move('complete', { tokensUsed: 10, timeUsedSeconds: 1 });
      return s;
    });
    Object.assign(m, { getStatus: () => ({ model: 'gpt-6.1-terra', stats: { costUsd: 0.4 } }) });
    const kernel = kernelWith(m);
    const run = await kernel.start(oneGoal());
    const done = await kernel.wait(run.runId);
    expect(done!.state).toBe('completed');
    const { readRunOutcomes } = await import('../../run-ledger.js');
    const row = readRunOutcomes().find((r) => r.runId === run.runId);
    expect(row).toMatchObject({ workflow: 'goal-test', outcome: 'unverified', costUsd: 0.4 });
    expect(row!.agents).toEqual([{ engine: 'codex-app', model: 'gpt-6.1-terra', costUsd: 0.4, turns: 1 }]);
  });
});

describe('a goal on a forum', () => {
  it('posts the blocks it writes in its replies, turn by turn', async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('thread-F');
      s.onSet = (_p, self) => {
        self.emit('result', { result: 'Done. <new-forum-post title="DONE: parser fixed">all green</new-forum-post>' });
        self.move('complete', { tokensUsed: 1, timeUsedSeconds: 1 });
      };
      return s;
    });
    const kernel = kernelWith(m);
    const run = await kernel.start({ ...oneGoal({ sandboxMode: 'read-only' }), forum: true });
    const done = await kernel.wait(run.runId);
    expect(done!.state).toBe('completed');
    const setGoal = (m.sessions.values().next().value as FakeGoalSession).sets[0];
    expect(String(setGoal.objective)).toMatch(/This session is read-only, so the forum command is not available/);
    const { forumSnapshot } = await import('../../kernel/forum.js');
    expect(forumSnapshot(run.runId).posts).toMatchObject([
      { from: 'goal', title: 'DONE: parser fixed', via: 'reply' },
      { from: 'goal', title: 'DONE: goal output', via: 'output' },
    ]);
  });

  it('has room for the posts that name it in an objective of 4,000 characters, on every engine', async () => {
    const { forumRuntimePost } = await import('../../kernel/forum.js');
    let runId = '';
    const m = fakeManager(() => {
      const s = new FakeGoalSession(`chat-${m.sessions.size}`);
      s.onSet = async (_p, self) => {
        if (m.sessions.size === 1) {
          await forumRuntimePost(runId, { from: 'user', title: 'INFO: rules', body: 'must hold. '.repeat(300) });
          await forumRuntimePost(runId, { from: 'orchestrator', title: 'INFO @second: port', body: 'use port 8081' });
        }
        self.move('complete', { tokensUsed: 1, timeUsedSeconds: 1 });
      };
      return s;
    });
    Object.assign(m, { goalSession: (name: string) => m.sessions.get(name) });
    const kernel = kernelWith(m);
    const goal = { kind: 'goal', engine: 'cursor', sandboxMode: 'read-only', objective: 'do it' };
    const run = await kernel.start({
      name: 'two',
      cwd: tmp,
      forum: true,
      nodes: [
        { ...goal, id: 'first', next: 'second' },
        { ...goal, id: 'second' },
      ],
    } as WorkflowSpec);
    runId = run.runId;
    expect((await kernel.wait(runId))!.state).toBe('completed');
    const objective = String(([...m.sessions.values()][1] as FakeGoalSession).sets[0].objective);
    expect(objective).toContain('use port 8081');
    expect(objective).toContain("the user's posts whole: ");
    expect(objective).not.toContain('[cut to fit');
  });
});

describe('a goal on Cursor', () => {
  it('runs turn by turn and is billed to the model Cursor reports, auto when none was named', async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('chat-1');
      s.onSet = (_p, self) => self.move('complete', { tokensUsed: 5, timeUsedSeconds: 1 });
      return s;
    });
    Object.assign(m, {
      goalSession: (name: string) => m.sessions.get(name),
      getStatus: () => ({ reportedModel: 'auto', stats: { costUsd: 0.25 } }),
    });
    const kernel = kernelWith(m);
    const run = await kernel.start(oneGoal({ engine: 'cursor' }));
    const done = await kernel.wait(run.runId);
    expect(done!.state).toBe('completed');
    expect(m.starts[0]).toMatchObject({ engine: 'cursor' });
    const { readRunOutcomes } = await import('../../run-ledger.js');
    const row = readRunOutcomes().find((r) => r.runId === run.runId);
    expect(row!.agents).toEqual([{ engine: 'cursor', model: 'auto', costUsd: 0.25, turns: 1 }]);
  });
});

describe('a goal on an aliased model', () => {
  it('is billed to the model the engine reports it ran on, not the alias it was given', async () => {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('conv-1');
      s.onSet = (_p, self) => self.move('complete', { tokensUsed: 5, timeUsedSeconds: 1 });
      return s;
    });
    Object.assign(m, {
      goalSession: (name: string) => m.sessions.get(name),
      getStatus: () => ({ model: 'agy-pro', reportedModel: 'gemini-4-carbon-high', stats: { costUsd: 0.4 } }),
    });
    const kernel = kernelWith(m);
    const run = await kernel.start(oneGoal({ engine: 'agy', model: 'agy-pro' }));
    const done = await kernel.wait(run.runId);
    expect(done!.state).toBe('completed');
    const { readRunOutcomes } = await import('../../run-ledger.js');
    const row = readRunOutcomes().find((r) => r.runId === run.runId);
    expect(row!.agents).toEqual([{ engine: 'agy', model: 'gemini-4-carbon-high', costUsd: 0.4, turns: 1 }]);
  });
});

describe("a Claude goal at its account's usage limit", () => {
  function claudeGoal(rotate: (name: string) => Promise<boolean>) {
    let sets = 0;
    const m = fakeManager(() => {
      const s = new FakeGoalSession('sess-C');
      // The first turn is refused for the account's usage; after that, the goal is met.
      s.onSet = (_p, self) => self.move(++sets === 1 ? 'usageLimited' : 'complete');
      return s;
    });
    Object.assign(m, { goalSession: (name: string) => m.sessions.get(name), rotateClaudeAccount: rotate });
    return m;
  }

  it('moves to the next account and goes on at once, without spending a resume', async () => {
    const rotated: string[] = [];
    const m = claudeGoal(async (name) => (rotated.push(name), true));
    const kernel = kernelWith(m);
    // No resume allowed, and a long backoff: only the account switch can carry it on.
    const run = await kernel.start(oneGoal({ engine: 'claude', capacityRetry: { max: 0, backoffMs: 60_000 } }));
    const done = await kernel.wait(run.runId);
    expect(done!.nodes.goal.state).toBe('succeeded');
    expect(rotated).toEqual([String(m.starts[0].name)]);
    expect(done!.nodes.goal.data).toMatchObject({ accountSwitches: 1, resumes: 0 });
  });

  it('waits for the limit as before when no other account can take it', async () => {
    const m = claudeGoal(async () => false);
    const kernel = kernelWith(m);
    const run = await kernel.start(oneGoal({ engine: 'claude', capacityRetry: { max: 0, backoffMs: 60_000 } }));
    const done = await kernel.wait(run.runId);
    expect(done!.nodes.goal.state).toBe('failed');
    expect(done!.nodes.goal.error).toMatch(/did not recover after 0 resume attempts \(last: usageLimited/);
  });

  it('asks for another account again while it waits for this one’s reset', async () => {
    const real = Date.now;
    let skew = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + skew);
    try {
      let free = false;
      const m = claudeGoal(async () => free);
      const kernel = kernelWith(m);
      const run = await kernel.start(oneGoal({ engine: 'claude', capacityRetry: { max: 1, backoffMs: 600_000 } }));
      await vi.waitFor(() => expect((loadRun(run.runId)!.nodes.goal.data as GoalNodeData).resumes).toBe(1));
      free = true;
      skew = 61_000;
      const done = await kernel.wait(run.runId);
      expect(done!.nodes.goal.state).toBe('succeeded');
      expect(done!.nodes.goal.data).toMatchObject({ accountSwitches: 1, resumes: 1 });
    } finally {
      clock.mockRestore();
    }
  });

  it('passes the account it was given to the session', async () => {
    const m = claudeGoal(async () => false);
    const kernel = kernelWith(m);
    await kernel.wait(
      (
        await kernel.start(
          oneGoal({ engine: 'claude', claudeAccount: 'auto', capacityRetry: { max: 0, backoffMs: 60_000 } }),
        )
      ).runId,
    );
    expect(m.starts[0]).toMatchObject({ engine: 'claude', claudeAccount: 'auto' });
  });
});

describe('a goal on the engine’s own loop (nativeGoal)', () => {
  function nativeManager(onGoalSession: (opts: { native?: boolean } | undefined) => void) {
    const m = fakeManager(() => {
      const s = new FakeGoalSession('conv-N');
      s.onSet = (_p, self) => self.move('complete', { tokensUsed: 3, timeUsedSeconds: 1 });
      return s;
    });
    Object.assign(m, {
      goalSession: (name: string, _open: unknown, opts?: { native?: boolean }) => {
        onGoalSession(opts);
        if (opts?.native && name.includes('refuse')) throw new Error('a native goal loop is not supported on grok');
        return m.sessions.get(name);
      },
    });
    return m;
  }

  it('asks the manager for the native adapter only when the node says so', async () => {
    const asked: Array<{ native?: boolean } | undefined> = [];
    const kernel = kernelWith(nativeManager((o) => asked.push(o)));
    const native = await kernel.wait((await kernel.start(oneGoal({ engine: 'grok', nativeGoal: true }))).runId);
    expect(native!.nodes.goal.state).toBe('succeeded');
    const plain = await kernel.wait((await kernel.start(oneGoal({ engine: 'grok' }))).runId);
    expect(plain!.nodes.goal.state).toBe('succeeded');
    expect(asked).toEqual([{ native: true }, undefined]);
  });

  it('fails the node with the manager’s reason when the engine has no loop of its own', async () => {
    const kernel = kernelWith(nativeManager(() => {}));
    const spec = oneGoal({ engine: 'grok', nativeGoal: true });
    spec.nodes[0].id = 'refuse';
    const done = await kernel.wait((await kernel.start(spec)).runId);
    expect(done!.nodes.refuse.state).toBe('failed');
    expect(done!.nodes.refuse.error).toContain('a native goal loop is not supported on grok');
  });

  it('is carried by the goal template, and absent unless asked for', () => {
    expect(goalWorkflow({ task: 'x', cwd: tmp, engine: 'agy', nativeGoal: true }).nodes[0]).toMatchObject({
      kind: 'goal',
      nativeGoal: true,
    });
    expect('nativeGoal' in goalWorkflow({ task: 'x', cwd: tmp }).nodes[0]).toBe(false);
  });
});
