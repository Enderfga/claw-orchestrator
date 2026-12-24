/**
 * A turn the runtime itself interrupted (a person, the coordinator, the swarm it works in ending) fails with
 * the runtime's reason, on the send's error and on the ledger row, not with whatever its engine printed as its
 * process was ended: grok, for one, prints a sandbox warning on stderr, which became the recorded error.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CostBreakdown, EffortLevel, ISession, SessionConfig, SessionStats, TurnResult } from '../types.js';

const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-halt-home-'));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
delete process.env.CLAWO_WORKSPACE_LINEAGE;
const { SessionManager } = await import('../session-manager.js');
type SessionManager = InstanceType<typeof SessionManager>;

afterAll(() => fs.rmSync(FAKE_HOME, { recursive: true, force: true }));

const STDERR_WARNING =
  "warning: on macOS the 'read-only' sandbox profile does not block a command's network at the system level";

/** A one-shot engine whose turn runs until its process is ended, and then fails with what stderr said. */
class StoppableSession extends EventEmitter implements ISession {
  /** Commands go in as message text, as agy's do. */
  readonly commandStyle = 'text' as const;
  private end?: (err: Error) => void;
  /** The result event the next turn ends with at once, in place of running until it is stopped. */
  endsWith?: Record<string, unknown>;
  /** What a turn fails with as its process is ended. */
  dying = STDERR_WARNING;
  /** Ends a stopped turn with a result event, as grok does, in place of a failure. */
  bowsOut = false;
  turns = 0;
  constructor(readonly config: SessionConfig) {
    super();
  }
  get isReady() {
    return true;
  }
  get isPaused() {
    return false;
  }
  get isBusy() {
    return !!this.end;
  }
  async start(): Promise<this> {
    return this;
  }
  stop(): void {
    this.interruptRun();
  }
  pause(): void {}
  resume(): void {}
  interruptRun(): boolean {
    if (!this.end) return false;
    const end = this.end;
    this.end = undefined;
    end(new Error(this.dying));
    return true;
  }
  send(): Promise<TurnResult> {
    this.turns++;
    if (this.endsWith) {
      return Promise.resolve({ text: 'half', event: { type: 'result', ...this.endsWith } } as TurnResult);
    }
    return new Promise((resolve, reject) => {
      this.end = this.bowsOut
        ? () =>
            resolve({
              text: '',
              event: { type: 'result', stop_reason: 'error', stop_detail: 'grok stopped the turn (cancelled)' },
            } as TurnResult)
        : reject;
    });
  }
  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    return {
      turns: this.turns,
      turnsSucceeded: 0,
      toolCalls: 0,
      toolErrors: 0,
      tokensIn: 0,
      tokensOut: 0,
      cachedTokens: 0,
      costUsd: 0,
      isReady: true,
      startTime: null,
      lastActivity: null,
      contextPercent: 0,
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
      totalUsd: 0,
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

let tmpDir: string;
let mgr: SessionManager;
let byName: Map<string, StoppableSession>;
const saved = { runs: process.env.CLAWO_RUNS_DIR, ws: process.env.CLAWO_WORKSPACES_DIR, cfg: process.env.CLAWO_CONFIG };

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await tick(5);
  }
}

/** The error a send failed with. */
async function failure(p: Promise<unknown>): Promise<Error> {
  return p.then(
    () => {
      throw new Error('the send did not fail');
    },
    (e: Error) => e,
  );
}

function ledgerRows(): Array<{ session: string; ok: boolean; error?: string }> {
  const dir = process.env.CLAWO_RUNS_DIR!;
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) =>
      fs
        .readFileSync(path.join(dir, f), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
    );
}

beforeEach(() => {
  tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-halt-')));
  process.env.CLAWO_RUNS_DIR = path.join(tmpDir, 'runs');
  process.env.CLAWO_WORKSPACES_DIR = path.join(tmpDir, 'workspaces');
  process.env.CLAWO_CONFIG = path.join(tmpDir, 'config.json');
  byName = new Map();
  mgr = new SessionManager(
    {
      claudeBin: 'mock-claude',
      maxConcurrentSessions: 8,
      sessionTtlMinutes: 60,
      defaultPermissionMode: 'acceptEdits',
      defaultEffort: 'auto',
    },
    { info() {}, warn() {}, error() {}, debug() {} } as never,
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any)._createSession = (_engine: string, config: SessionConfig): ISession => {
    const s = new StoppableSession(config);
    byName.set(config.name!, s);
    return s;
  };
});

afterEach(async () => {
  await mgr.shutdown();
  for (const [k, v] of Object.entries({
    CLAWO_RUNS_DIR: saved.runs,
    CLAWO_WORKSPACES_DIR: saved.ws,
    CLAWO_CONFIG: saved.cfg,
  })) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const start = (name: string) =>
  mgr.startSession({ name, cwd: tmpDir, engine: 'grok', noSessionPersistence: true, sandboxMode: 'read-only' });

describe('a turn the runtime stopped records the runtime’s reason', () => {
  it('an interrupt with a reason: the send fails with it, and so does its ledger row', async () => {
    await start('w');
    const sent = mgr.sendMessage('w', 'review the diff');
    await until(() => byName.get('w')!.isBusy);
    await mgr.interruptSession('w', 'the swarm ended (budget): Budget exceeded for session "c"');
    const err = await failure(sent);
    expect(err.message).toMatch(/the swarm ended \(budget\)/);
    expect(err.message).not.toContain('sandbox profile');
    const row = ledgerRows().find((x) => x.session === 'w')!;
    expect(row.ok).toBe(false);
    expect(row.error).toMatch(/the swarm ended \(budget\)/);
  });

  // A mode on another engine's child: the child is stopped with the reason too, and so is the session's send.
  it("a mode run on a child: the child's turn and the session's send fail with the reason", async () => {
    await mgr.startSession({ name: 'm', cwd: tmpDir, engine: 'grok', noSessionPersistence: true });
    const sent = mgr.sendMessage('m', 'make it fast', { mode: 'boost@agy' });
    await until(() => [...byName.keys()].some((n) => n.startsWith('m-boost') && byName.get(n)!.isBusy));
    await mgr.interruptSession('m', 'the swarm ended (failed): the swarm reached its 3 turns');
    const err = await failure(sent);
    expect(err.message).toMatch(/the swarm reached its 3 turns/);
    const child = ledgerRows().find((x) => x.session.startsWith('m-boost'))!;
    expect(child.error).toMatch(/the swarm reached its 3 turns/);
  });

  it('an interrupt with no reason says the session was interrupted', async () => {
    await start('w');
    const sent = mgr.sendMessage('w', 'review the diff');
    await until(() => byName.get('w')!.isBusy);
    await mgr.interruptSession('w');
    expect((await failure(sent)).message).toBe("Session 'w' was interrupted");
  });

  it('a session stopped mid-turn says it was stopped, on the send and on the row', async () => {
    await start('w');
    const sent = failure(mgr.sendMessage('w', 'review the diff'));
    await until(() => byName.get('w')!.isBusy);
    await mgr.stopSession('w');
    expect((await sent).message).toBe("Session 'w' was stopped");
    expect(ledgerRows().find((x) => x.session === 'w')!.error).toBe("Session 'w' was stopped");
  });

  // grok 2.0.25 ends a stopped turn with a result of its own; it read as a reply, and the CLI exited 0.
  it('an engine that answers the stop with a result still fails the send with the reason', async () => {
    await start('w');
    byName.get('w')!.bowsOut = true;
    const sent = mgr.sendMessage('w', 'review the diff');
    await until(() => byName.get('w')!.isBusy);
    await mgr.stopSession('w');
    expect((await sent).error).toBe("Session 'w' was stopped");
    expect(ledgerRows().find((x) => x.session === 'w')!.error).toBe("Session 'w' was stopped");
  });

  it('a send that had timed out as its session was stopped keeps its timeout', async () => {
    await start('w');
    const sent = failure(mgr.sendMessage('w', 'review the diff'));
    await until(() => byName.get('w')!.isBusy);
    byName.get('w')!.dying = 'Timeout waiting for Grok response';
    await mgr.stopSession('w');
    expect((await sent).message).toBe('Timeout waiting for Grok response');
  });

  // Not an `error`: the partial reply stands, and callers that drop a failed send's text would lose it.
  it('a turn the engine cut short keeps its text, and says why on the result and the row', async () => {
    await start('w');
    byName.get('w')!.endsWith = { stop_reason: 'error', stop_detail: 'grok stopped the turn (max_turn_requests)' };
    const r = await mgr.sendMessage('w', 'review the diff');
    expect(r).toMatchObject({ output: 'half', stopDetail: 'grok stopped the turn (max_turn_requests)' });
    expect(r.error).toBeUndefined();
    const row = ledgerRows().find((x) => x.session === 'w')!;
    expect(row).toMatchObject({ ok: false, error: 'grok stopped the turn (max_turn_requests)' });
  });

  it('the next turn starts clean: an engine error of its own is recorded as the engine said it', async () => {
    await start('w');
    const first = mgr.sendMessage('w', 'one');
    await until(() => byName.get('w')!.isBusy);
    await mgr.interruptSession('w', 'stopped for a reason');
    await failure(first);
    const second = mgr.sendMessage('w', 'two');
    await until(() => byName.get('w')!.isBusy);
    // The engine fails on its own this time, with nothing from the runtime behind it.
    byName.get('w')!.interruptRun();
    expect((await failure(second)).message).toBe(STDERR_WARNING);
  });
});
