/**
 * A send that waits for the background work its turn left running
 * (`awaitBackground`), and what background work does to a session whether or
 * not a send waits: it keeps the session busy (idle reaping skips it), keeps its
 * workspace held, and the turns that report it have their full text written
 * under `runs/engine-turns/<session>/`.
 *
 * The session manager runs over scripted sessions that launch background work
 * and report it the way the wrappers do (an engine turn, then
 * `BACKGROUND_DONE`), and over grok's ACP route against the scripted agent in
 * fixtures/grok-acp-agent.mjs. A council seat is checked against a stub manager.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { TURN_NOTE_RE } from '../turn-limits.js';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  CostBreakdown,
  EffortLevel,
  ISession,
  SessionConfig,
  SessionSendOptions,
  SessionStats,
  TurnResult,
} from '../types.js';
import { SESSION_EVENT } from '../constants.js';
import { WorkspaceBusyError } from '../workspace-lock.js';
import { PersistentAcpSession, registerAcpExtension } from '../persistent-acp-session.js';
import { grokAcpExtension } from '../grok-acp-extension.js';
import { Council } from '../council.js';

const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-bg-home-'));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
delete process.env.CLAWO_WORKSPACE_LINEAGE;
const { SessionManager } = await import('../session-manager.js');
type SessionManager = InstanceType<typeof SessionManager>;

afterAll(() => fs.rmSync(FAKE_HOME, { recursive: true, force: true }));

const GROK_FIXTURE = fileURLToPath(new URL('./fixtures/grok-acp-agent.mjs', import.meta.url));

/**
 * A session whose sends may leave work running: a message with LAUNCH starts
 * `launches` pieces of it. `report()` is one of them reporting back, as the
 * wrappers do it: the engine turn goes out first, then the count falls.
 */
class BackgroundSession extends EventEmitter implements ISession {
  sends: Array<{ message: string; options?: SessionSendOptions }> = [];
  launches = 1;
  pending = 0;
  ready = true;
  turns = 0;
  costUsd = 0;
  readonly turnRunning = false;
  constructor(readonly config: SessionConfig) {
    super();
  }
  get isReady() {
    return this.ready;
  }
  get isPaused() {
    return false;
  }
  get isBusy() {
    return false;
  }
  async start(): Promise<this> {
    return this;
  }
  stop(): void {
    this.ready = false;
    if (this.pending) {
      this.pending = 0;
      this.emit(SESSION_EVENT.BACKGROUND_DONE);
    }
    this.emit(SESSION_EVENT.CLOSE, 143);
  }
  pause(): void {}
  resume(): void {}
  interruptTurn(): boolean {
    return false;
  }
  async send(message: string | unknown[], options?: SessionSendOptions): Promise<TurnResult> {
    // The turn's limits note (turn-limits.test.ts) is left out of what the session records.
    const text = String(message).replace(TURN_NOTE_RE, '');
    this.sends.push({ message: text, options });
    this.turns++;
    this.costUsd += 0.5;
    if (text.includes('LAUNCH')) this.pending += this.launches;
    return { text: `launched: ${text}`, event: { type: 'result', result: 'launched' } };
  }
  pendingBackground(): number {
    return this.pending;
  }
  expired = 0;
  expiredBackground(): number {
    return this.expired;
  }
  /** One piece of work stops counting unreported, as an ACP run out of time does. */
  expire(): void {
    this.expired++;
    this.pending = Math.max(0, this.pending - 1);
    if (this.pending === 0) this.emit(SESSION_EVENT.BACKGROUND_DONE);
  }
  report(text: string, opts: { costUsd?: number; failed?: boolean } = {}): void {
    this.turns++;
    this.costUsd += opts.costUsd ?? 1;
    this.emit(SESSION_EVENT.UNSOLICITED_RESULT, {
      text,
      event: { type: 'result', result: text, ...(opts.failed ? { is_error: true } : {}) },
    });
    this.pending = Math.max(0, this.pending - 1);
    if (this.pending === 0) this.emit(SESSION_EVENT.BACKGROUND_DONE);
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
      isReady: this.ready,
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

let tmpDir: string;
let mgr: SessionManager;
let byName: Map<string, BackgroundSession>;
const saved = { runs: process.env.CLAWO_RUNS_DIR, ws: process.env.CLAWO_WORKSPACES_DIR, cfg: process.env.CLAWO_CONFIG };

function newManager(): SessionManager {
  const m = new SessionManager(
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
  (m as any)._createSession = (engine: string, config: SessionConfig): ISession => {
    if (engine === 'acp') return new PersistentAcpSession(config);
    const s = new BackgroundSession(config);
    byName.set(config.name!, s);
    return s;
  };
  return m;
}

const live = (name: string): BackgroundSession => byName.get(name)!;

const start = (name: string, extra: Partial<SessionConfig> = {}) =>
  mgr.startSession({ name, cwd: tmpDir, engine: 'codex', noSessionPersistence: true, ...extra });

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await tick(5);
  }
}

/** The session's managed record, for what only the manager sees. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const managed = (name: string): any => (mgr as any).sessions.get(name);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const busy = (name: string): boolean => (mgr as any)._busy(name, managed(name));
/** Run the idle reaper as if the session had been idle for two hours. */
function reapIdle(name: string): void {
  managed(name).lastActivity = Date.now() - 2 * 3_600_000;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any)._cleanupIdleSessions();
}

const turnsDir = (name: string) => path.join(tmpDir, 'runs', 'engine-turns', name);

beforeEach(() => {
  tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-bg-')));
  process.env.CLAWO_RUNS_DIR = path.join(tmpDir, 'runs');
  process.env.CLAWO_WORKSPACES_DIR = path.join(tmpDir, 'workspaces');
  process.env.CLAWO_CONFIG = path.join(tmpDir, 'config.json');
  byName = new Map();
  mgr = newManager();
});

afterEach(async () => {
  await mgr.shutdown();
  for (const [k, v] of [
    ['CLAWO_RUNS_DIR', saved.runs],
    ['CLAWO_WORKSPACES_DIR', saved.ws],
    ['CLAWO_CONFIG', saved.cfg],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('a send by default', () => {
  it('returns the launch reply; the work keeps the session busy and unreaped, and its report is written', async () => {
    await start('s');
    const r = await mgr.sendMessage('s', 'LAUNCH a workflow');
    expect(r.output).toBe('launched: LAUNCH a workflow');
    expect(r.error).toBeUndefined();
    expect(busy('s')).toBe(true);
    reapIdle('s');
    expect(mgr.hasSession('s')).toBe(true);

    const report = `the full report ${'x'.repeat(3_000)}`;
    live('s').report(report);
    const [kept] = mgr.getStatus('s').engineTurns as Array<{ text: string; textPath?: string }>;
    expect(kept.text.length).toBe(2_000);
    expect(path.dirname(kept.textPath!)).toBe(turnsDir('s'));
    expect(fs.readFileSync(kept.textPath!, 'utf8')).toBe(report);
    expect(fs.statSync(kept.textPath!).mode & 0o777).toBe(0o600);
    expect(busy('s')).toBe(false);
    // Reported back just now: the session is not idle yet.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (mgr as any)._cleanupIdleSessions();
    expect(mgr.hasSession('s')).toBe(true);
    reapIdle('s');
    expect(mgr.hasSession('s')).toBe(false);
  });

  it('writes no file for an engine turn that reports no background work', async () => {
    await start('s');
    await mgr.sendMessage('s', 'plain');
    live('s').report('a /loop tick');
    expect(mgr.getStatus('s').engineTurns?.[0]).not.toHaveProperty('textPath');
    expect(fs.existsSync(turnsDir('s'))).toBe(false);
  });

  it('leaves the idle clock alone on an engine turn that reports no background work (a /loop tick)', async () => {
    await start('s');
    await mgr.sendMessage('s', 'plain');
    managed('s').lastActivity = Date.now() - 2 * 3_600_000;
    live('s').report('a /loop tick');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (mgr as any)._cleanupIdleSessions();
    expect(mgr.hasSession('s')).toBe(false);
  });
});

describe('the wait of a send through a command', () => {
  it("lasts the command's own time when the caller gives none, as its turn does", async () => {
    await start('g', { awaitBackground: true });
    Object.assign(live('g'), {
      commandStyle: 'text',
      listCommands: async () => [
        {
          name: 'deep-research',
          source: 'builtin',
          startsTurn: true,
          defaultTimeoutMs: 45 * 60_000,
          completes: 'background',
        },
      ],
    });
    // The deadline each wait is given, measured from when it starts.
    const deadlines: number[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const m = mgr as any;
    const wait = m._awaitBackground.bind(mgr);
    m._awaitBackground = (...args: unknown[]) => {
      deadlines.push((args[4] as number) - Date.now());
      return wait(...args);
    };
    const sent = mgr.sendMessage('g', '/deep-research LAUNCH the market');
    await until(() => live('g').pending === 1);
    live('g').report('the report');
    const r = await sent;
    expect(r.output).toBe('launched: /deep-research LAUNCH the market\n\nthe report');
    expect(r.error).toBeUndefined();
    expect(live('g').sends[0].options?.timeout).toBe(45 * 60_000);
    expect(deadlines).toHaveLength(1);
    expect(deadlines[0]).toBeGreaterThan(44 * 60_000);
    expect(deadlines[0]).toBeLessThanOrEqual(45 * 60_000);
  });
});

describe('a send with awaitBackground', () => {
  it('returns once the work has reported back: the launch reply, then each report in full, their spend added', async () => {
    await start('s', { awaitBackground: true });
    live('s').launches = 2;
    const long = `part one ${'y'.repeat(2_500)}`;
    let settled = false;
    const sent = mgr.sendMessage('s', 'LAUNCH two').then((r) => {
      settled = true;
      return r;
    });
    await until(() => live('s').pending === 2);
    live('s').report(long, { costUsd: 2 });
    await tick();
    expect(settled).toBe(false);
    // Still the send's: busy, and no other send gets in.
    expect(busy('s')).toBe(true);
    live('s').report('part two', { costUsd: 3 });
    const r = await sent;
    expect(r.output).toBe(`launched: LAUNCH two\n\n${long}\n\npart two`);
    expect(r.error).toBeUndefined();
    expect(r.usage?.costUsd).toBeCloseTo(0.5 + 2 + 3, 6);
    expect(r.usage?.tokensIn).toBe(300);
    // Each report has its own ledger row and its full text on disk.
    expect(fs.readdirSync(turnsDir('s'))).toHaveLength(2);
    expect(busy('s')).toBe(false);
  });

  it('is asked for on one send by its option; a send that launched nothing returns at once', async () => {
    await start('s');
    expect((await mgr.sendMessage('s', 'nothing to wait for', { awaitBackground: true })).output).toBe(
      'launched: nothing to wait for',
    );
    const sent = mgr.sendMessage('s', 'LAUNCH', { awaitBackground: true });
    await until(() => live('s').pending === 1);
    live('s').report('done');
    expect((await sent).output).toBe('launched: LAUNCH\n\ndone');
    // A session field set, a send option turns it off.
    await start('t', { awaitBackground: true });
    expect((await mgr.sendMessage('t', 'LAUNCH', { awaitBackground: false })).output).toBe('launched: LAUNCH');
  });

  it('returns what there is at its timeout, saying where the text of the rest is written', async () => {
    await start('s', { awaitBackground: true });
    live('s').launches = 2;
    const sent = mgr.sendMessage('s', 'LAUNCH', { timeout: 400 });
    await until(() => live('s').pending === 2);
    live('s').report('first');
    const r = await sent;
    expect(r.output).toBe('launched: LAUNCH\n\nfirst');
    expect(r.error).toMatch(/background work was still running .* at the send's timeout \(1 not reported back\)/);
    expect(r.error).toContain(turnsDir('s'));
    // The rest is written where the error said.
    live('s').report('second');
    expect(fs.readdirSync(turnsDir('s'))).toHaveLength(2);
  });

  it('does not take work that stopped counting unreported for work that is done', async () => {
    await start('s', { awaitBackground: true });
    live('s').launches = 2;
    const sent = mgr.sendMessage('s', 'LAUNCH', { timeout: 10_000 });
    await until(() => live('s').pending === 2);
    live('s').report('first');
    live('s').expire();
    const r = await sent;
    expect(r.output).toBe('launched: LAUNCH\n\nfirst');
    expect(r.error).toMatch(/background work did not report back in time \(1 piece\) and may still be running/);
  });

  it('ends at the cap when the engine stopped the work at its own spend cap, with no report', async () => {
    await start('s', { awaitBackground: true, maxBudgetUsd: 2 });
    const sent = mgr.sendMessage('s', 'LAUNCH', { timeout: 10_000 });
    await until(() => live('s').pending === 1);
    // The engine's running total, its agents' spend in it, and the work it stopped.
    live('s').costUsd = 2.15;
    live('s').pending = 0;
    live('s').emit(SESSION_EVENT.BACKGROUND_DONE);
    const r = await sent;
    expect(r.budgetLimited).toBe(true);
    expect(r.error).toMatch(/Budget exceeded for session "s"/);
  });

  it('says so when a report turn failed', async () => {
    await start('s', { awaitBackground: true });
    const sent = mgr.sendMessage('s', 'LAUNCH');
    await until(() => live('s').pending === 1);
    live('s').report('429 Too Many Requests', { failed: true });
    const r = await sent;
    expect(r.output).toBe('launched: LAUNCH\n\n429 Too Many Requests');
    expect(r.error).toMatch(/1 of the engine turns that reported background work failed/);
  });

  it('ends at an interrupt; the work goes on, and keeps the session busy', async () => {
    await start('s', { awaitBackground: true });
    const interrupted = mgr.sendMessage('s', 'LAUNCH');
    await until(() => live('s').pending === 1);
    await mgr.interruptSession('s');
    const r = await interrupted;
    expect(r.output).toBe('launched: LAUNCH');
    expect(r.error).toMatch(/still running when the session was interrupted \(1 not reported back\)/);
    expect(busy('s')).toBe(true);
  });

  it('ends when the session stops, which ends the work', async () => {
    await start('t', { awaitBackground: true });
    const stopped = mgr.sendMessage('t', 'LAUNCH');
    await until(() => live('t').pending === 1);
    await mgr.stopSession('t');
    const r = await stopped;
    expect(r.output).toBe('launched: LAUNCH');
    expect(r.error).toMatch(/when the session stopped or its engine process ended, which ends it$/);
  });
});

describe('the workspace', () => {
  it('stays held while the work a plain send left running has not reported back', async () => {
    await start('a');
    await start('b', { workspaceLockTimeoutMs: 300 });
    await mgr.sendMessage('a', 'LAUNCH');
    await expect(mgr.sendMessage('b', 'edit the same files')).rejects.toBeInstanceOf(WorkspaceBusyError);
    // The session's own next send is not kept out by its own work.
    expect((await mgr.sendMessage('a', 'next')).output).toBe('launched: next');
    live('a').report('done');
    await until(() => mgr.getStatus('a').workspace?.holders?.length === 0);
    expect((await mgr.sendMessage('b', 'edit the same files')).output).toBe('launched: edit the same files');
  });
});

describe("grok's ACP route", () => {
  it('waits for the deep-research run and returns its report after the launch reply', async () => {
    await mgr.startSession({
      name: 'g',
      cwd: tmpDir,
      engine: 'acp',
      acpAgent: { name: 'grok-fixture', command: process.execPath, args: [GROK_FIXTURE], extension: 'grok' },
      noSessionPersistence: true,
      awaitBackground: true,
    });
    const r = await mgr.sendMessage('g', '/deep-research BACKGROUND');
    expect(r.output).toBe(
      "echo:/deep-research BACKGROUND\nDeep research 'deep-research' started in the background. It will cross-check " +
        'candidate claims and return a concise cited report here. Use /workflow runs to follow progress.\n\nworkflow report',
    );
    expect(r.error).toBeUndefined();
    // The launch turn (0.01) and the report (0.05), from grok's own turn reports.
    expect(r.usage?.costUsd).toBeCloseTo(0.06, 6);
  });

  it("times out at the send's timeout when the run's command times out sooner, and says the run still runs", async () => {
    // Every launch timing out after 150 ms instead of the command's own; the run never reports back.
    const base = grokAcpExtension.background!;
    registerAcpExtension('grok-short', {
      ...grokAcpExtension,
      background: {
        ...base,
        launched: (prompt: string, reply: string) =>
          base.launched(prompt, reply).map((l) => ({ ...l, timeoutMs: 150 })),
      },
    });
    await mgr.startSession({
      name: 'g',
      cwd: tmpDir,
      engine: 'acp',
      acpAgent: { name: 'grok-fixture', command: process.execPath, args: [GROK_FIXTURE], extension: 'grok-short' },
      noSessionPersistence: true,
      awaitBackground: true,
    });
    const startedAt = Date.now();
    const r = await mgr.sendMessage('g', '/workflow nightly-audit', { timeout: 1_000 });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900);
    expect(r.output).toContain('Started /nightly-audit in the background.');
    expect(r.error).toMatch(/background work was still running after \d+s of waiting, at the send's timeout \(1 not/);
  });
});

describe('a council seat', () => {
  it('starts with awaitBackground, so its reply is what its background work reported', async () => {
    const repo = path.join(tmpDir, 'repo');
    fs.mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@t.com');
    git('config', 'user.name', 'T');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'hi\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    const started: Array<Record<string, unknown>> = [];
    const manager = {
      startSession: async (cfg: Record<string, unknown>) => {
        started.push(cfg);
        return { name: cfg.name as string, created: '', cwd: (cfg.cwd as string) ?? '', paused: false, stats: {} };
      },
      sendMessage: async () => ({ output: `${'The full report. '.repeat(12)}\n[CONSENSUS: YES]`, events: [] }),
      stopSession: async () => {},
    };
    const council = new Council(
      { agents: [{ name: 'alice', emoji: '', persona: '', ultracode: true }], maxRounds: 1, projectDir: repo },
      manager as never,
      { info() {}, warn() {}, error() {}, debug() {} } as never,
    );
    await council.run('Review the thing the council was asked to review');
    expect(started.length).toBeGreaterThan(0);
    expect(started.every((c) => c.awaitBackground === true)).toBe(true);
  });
});
