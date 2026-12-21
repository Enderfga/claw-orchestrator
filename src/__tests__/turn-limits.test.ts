/**
 * The note an agent turn ends with (src/turn-limits.ts): what it says, where in
 * the message it goes, which turns carry it and which do not, what the ledger
 * records of it, and the send timeouts it reports.
 *
 * Scripted sessions stand in for engines and record each send, so the tests see
 * exactly what clawo sent. Times are read in one fixed zone, so the clock in a
 * note can be written out.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  CommandOutcome,
  CostBreakdown,
  EffortLevel,
  ISession,
  SessionConfig,
  SessionSendOptions,
  SessionStats,
  TurnResult,
} from '../types.js';
import type { NativeModes } from '../modes.js';
import type { GoalSession, GoalSnapshot } from '../kernel/nodes/goal.js';
import { NO_TURN_NOTE_ENGINES, TURN_NOTE_RE, turnLimitsNote, turnNoteOn, withTurnLimitsNote } from '../turn-limits.js';
import { TURN_GOAL_TURN_TIMEOUT_MS, TurnGoalSession, turnGoalPrompt } from '../turn-goal-session.js';
import { PLAN_INSTRUCTION } from '../capability-fallbacks.js';
import { readRunLedger } from '../run-ledger.js';
import { AUX_TIMEOUT_MS, TURN_TIMEOUT_MS } from '../constants.js';

const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-turn-limits-home-'));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
const savedConfig = process.env.CLAWO_CONFIG;
const CONFIG_FILE = path.join(FAKE_HOME, 'clawo-config.json');
process.env.CLAWO_CONFIG = CONFIG_FILE;
const { SessionManager } = await import('../session-manager.js');
const { PersistentClaudeSession } = await import('../persistent-session.js');
type SessionManager = InstanceType<typeof SessionManager>;

const MIN = 60_000;
const savedTz = process.env.TZ;
const ZONE = 'Asia/Singapore';
/** 2026-12-09 14:02:30 in Singapore (UTC+08:00). */
const T0 = Date.UTC(2026, 11, 9, 6, 2, 30);
const NOTE_START = /\n\nTime: it is /g;
const GROK_LIMIT =
  'You’ve reached your free Grok Build usage limit for now. Get SuperGrok for much higher limits, or try again later: https://grok.com/supergrok?referrer=grok-build';

/** How many notes a message carries. */
const notes = (message: string): number => message.match(NOTE_START)?.length ?? 0;

/** The local `HH:MM` of `t`, as a note writes it. */
const clockOf = (t: number): string => {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

interface Spec {
  commandStyle?: 'text' | 'rpc';
  nativeModes?: NativeModes;
  /** What each turn costs. */
  costPerTurn?: number;
  /** The engine on which every turn is refused at a usage limit. */
  refuseOn?: string;
  /** It can leave its conversation (compaction by a summary turn). */
  newConversation?: boolean;
  /** It takes text mid-turn. */
  deliverMidTurn?: boolean;
  /** Its commands are calls of its own. */
  runCommand?: boolean;
  /** It has a goal loop of its own. */
  nativeGoal?: boolean;
  /** Runs as each send starts. */
  onSend?: (count: number) => void;
  /** The replies, in order; then `reply N`. */
  replies?: string[];
}

/** An engine that records what it is sent and answers from its script. */
class ScriptedSession extends EventEmitter implements ISession {
  sessionId?: string = 'scripted-1';
  sends: Array<{ message: string; options?: SessionSendOptions }> = [];
  ran: Array<{ name: string; args?: string; opts?: { timeout?: number } }> = [];
  steered: string[] = [];
  objectives: string[] = [];
  turns = 0;
  costUsd = 0;
  readonly commandStyle?: 'text' | 'rpc';
  readonly nativeModes?: NativeModes;
  newConversation?: () => Promise<void>;
  deliverMidTurn?: (text: string) => Promise<boolean>;
  runCommand?: (name: string, args?: string, opts?: { timeout?: number }) => Promise<CommandOutcome>;
  nativeGoalSession?: () => GoalSession | undefined;

  constructor(
    readonly engine: string,
    readonly config: SessionConfig,
    private readonly spec: Spec,
  ) {
    super();
    this.commandStyle = spec.commandStyle;
    this.nativeModes = spec.nativeModes;
    if (spec.newConversation) this.newConversation = async () => undefined;
    if (spec.deliverMidTurn) {
      this.deliverMidTurn = async (text) => {
        this.steered.push(text);
        return true;
      };
    }
    if (spec.runCommand) {
      this.runCommand = async (name, args, opts) => {
        this.ran.push({ name, ...(args !== undefined ? { args } : {}), ...(opts ? { opts } : {}) });
        return { name, ok: true, text: `${name} done`, startedTurn: false };
      };
    }
    if (spec.nativeGoal) this.nativeGoalSession = () => nativeGoal(this);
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
    return this;
  }
  stop(): void {}
  pause(): void {}
  resume(): void {}
  async send(message: string | unknown[], options?: SessionSendOptions): Promise<TurnResult> {
    this.sends.push({ message: String(message), options });
    this.spec.onSend?.(this.sends.length);
    this.turns++;
    this.costUsd += this.spec.costPerTurn ?? 0;
    if (this.spec.refuseOn === this.engine) throw new Error(GROK_LIMIT);
    const text = this.spec.replies?.[this.sends.length - 1] ?? `reply ${this.sends.length}`;
    return { text, event: { type: 'result', result: text } };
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
      sessionId: this.sessionId,
      uptime: 1,
    };
  }
  getHistory(): Array<{ time: string; type: string; event: unknown }> {
    return [];
  }
  getCost(): CostBreakdown {
    return {
      model: 'scripted-model',
      tokensIn: 0,
      tokensOut: 0,
      cachedTokens: 0,
      pricing: { inputPer1M: 0, outputPer1M: 0, cachedPer1M: 0 },
      breakdown: { inputCost: 0, cachedCost: 0, outputCost: 0 },
      totalUsd: this.costUsd,
    };
  }
  async compact(): Promise<TurnResult> {
    return { text: 'cannot compact', event: { type: 'result', compacted: false } };
  }
  getEffort(): EffortLevel {
    return 'auto';
  }
  setEffort(): void {}
  resolveModel(alias: string): string {
    return alias;
  }
}

/** An engine's own goal loop: it records the objective it is given. */
function nativeGoal(session: ScriptedSession): GoalSession {
  const emitter = new EventEmitter();
  let goal: GoalSnapshot | null = null;
  return Object.assign(emitter, {
    codexThreadId: undefined,
    get goal() {
      return goal;
    },
    lastError: null,
    turnActive: false,
    async setGoal(p: { objective?: string }) {
      if (p.objective !== undefined) session.objectives.push(p.objective);
      goal = {
        objective: p.objective ?? '',
        status: 'active',
        tokenBudget: null,
        tokensUsed: 0,
        timeUsedSeconds: 0,
      };
      return goal;
    },
    async getGoal() {
      return goal;
    },
    async clearGoal() {
      goal = null;
    },
    async steer() {
      return { steered: false };
    },
    async interrupt() {
      return { interrupted: false };
    },
  }) as unknown as GoalSession;
}

let tmpDir: string;
let mgr: SessionManager;
let made: Array<{ name: string; engine: string; session: ScriptedSession }>;
const specs = new Map<string, Spec>();
const savedRuns = process.env.CLAWO_RUNS_DIR;
const savedWf = process.env.CLAWO_WF_DIR;

function newManager(): SessionManager {
  const m = new SessionManager({
    claudeBin: 'mock-claude',
    maxConcurrentSessions: 16,
    sessionTtlMinutes: 120,
    defaultPermissionMode: 'acceptEdits',
    defaultEffort: 'auto',
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (m as any)._createSession = (engine: string, config: SessionConfig): ISession => {
    const s = new ScriptedSession(engine, config, specs.get(config.name!) ?? {});
    made.push({ name: config.name!, engine, session: s });
    return s;
  };
  return m;
}

/** The last session made for `name` (on `engine`, when given). */
const on = (name: string, engine?: string): ScriptedSession =>
  made.filter((m) => m.name === name && (!engine || m.engine === engine)).at(-1)!.session;

async function start(name: string, extra: Partial<SessionConfig> = {}, spec: Spec = {}): Promise<ScriptedSession> {
  specs.set(name, spec);
  await mgr.startSession({ name, cwd: tmpDir, engine: 'cursor', permissionMode: 'bypassPermissions', ...extra });
  return on(name);
}

beforeAll(() => {
  process.env.TZ = ZONE;
});

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-turn-limits-'));
  process.env.CLAWO_RUNS_DIR = path.join(tmpDir, 'runs');
  process.env.CLAWO_WF_DIR = path.join(tmpDir, 'wf');
  fs.rmSync(CONFIG_FILE, { force: true });
  made = [];
  specs.clear();
  mgr = newManager();
});

afterEach(async () => {
  vi.useRealTimers();
  await mgr.shutdown();
  if (savedRuns === undefined) delete process.env.CLAWO_RUNS_DIR;
  else process.env.CLAWO_RUNS_DIR = savedRuns;
  if (savedWf === undefined) delete process.env.CLAWO_WF_DIR;
  else process.env.CLAWO_WF_DIR = savedWf;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

afterAll(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
  if (savedConfig === undefined) delete process.env.CLAWO_CONFIG;
  else process.env.CLAWO_CONFIG = savedConfig;
  fs.rmSync(FAKE_HOME, { recursive: true, force: true });
});

// ─── What it says ───────────────────────────────────────────────────────────

describe('the note', () => {
  const note = (minutes: number, leftUsd?: number, now = T0) =>
    turnLimitsNote({ now, endsAt: now + minutes * MIN, ...(leftUsd !== undefined ? { leftUsd } : {}) });

  it('reads the clock with its UTC offset, and the end in minutes under two hours, in hours after', () => {
    expect(note(30)).toBe("Time: it is 14:02 (UTC+08:00); this turn's time limit ends at 14:32, in 30 minutes.");
    expect(note(1)).toBe("Time: it is 14:02 (UTC+08:00); this turn's time limit ends at 14:03, in 1 minute.");
    expect(note(0.3)).toMatch(/ends at 14:02, in under a minute\.$/);
    expect(note(119)).toMatch(/ends at 16:01, in 119 minutes\.$/);
    expect(note(150)).toMatch(/ends at 16:32, in 2\.5 hours\.$/);
    expect(note(180)).toMatch(/ends at 17:02, in 3\.0 hours\.$/);
    // An end already past reads as now.
    expect(turnLimitsNote({ now: T0, endsAt: T0 - 5 * MIN })).toMatch(/ends at 14:02, in under a minute\.$/);
  });

  it('adds the date when the end falls on another day, and reads any offset', () => {
    const lateEvening = Date.UTC(2026, 11, 9, 15, 50);
    expect(note(30, undefined, lateEvening)).toBe(
      "Time: it is 23:50 (UTC+08:00); this turn's time limit ends at 2026-12-10 00:20, in 30 minutes.",
    );
    try {
      process.env.TZ = 'America/New_York';
      expect(note(30)).toMatch(/^Time: it is 01:02 \(UTC-05:00\); this turn's time limit ends at 01:32, in/);
      process.env.TZ = 'Asia/Kolkata';
      expect(note(30)).toMatch(/^Time: it is 11:32 \(UTC\+05:30\)/);
      process.env.TZ = 'UTC';
      expect(note(30)).toMatch(/^Time: it is 06:02 \(UTC\+00:00\)/);
    } finally {
      process.env.TZ = ZONE;
    }
  });

  it('says what is left under a spend cap, and nothing of spend without one', () => {
    expect(note(30, 1.837)).toBe(
      "Time: it is 14:02 (UTC+08:00); this turn's time limit ends at 14:32, in 30 minutes.\n" +
        "Spend: about $1.84 is left under this session's spend cap.",
    );
    expect(note(30, -0.2)).toMatch(/\nSpend: about \$0\.00 is left/);
    expect(note(30)).not.toContain('Spend');
  });

  it('reports the limits without claiming what happens at them', () => {
    const text = note(30, 2);
    expect(text).not.toMatch(/stop|kill|lost|cut|IMPORTANT|MUST|CRITICAL/);
    // About 40 tokens.
    expect(text.split(/\s+/).length).toBeLessThan(35);
  });

  it('is found and stripped by TURN_NOTE_RE, the spend line with it', () => {
    const limits = { now: T0, endsAt: T0 + 30 * MIN, leftUsd: 3 };
    expect(withTurnLimitsNote('fix it', limits).replace(TURN_NOTE_RE, '')).toBe('fix it');
    const schemaAfter = `${withTurnLimitsNote('fix it', { now: T0, endsAt: T0 + MIN })}\n\n---\n\nAnswer with JSON`;
    expect(schemaAfter.replace(TURN_NOTE_RE, '')).toBe('fix it\n\n---\n\nAnswer with JSON');
    expect(TURN_NOTE_RE.test('no note here')).toBe(false);
  });

  it('is on by default except on custom and a2a, and turnNote decides when set', () => {
    expect([...NO_TURN_NOTE_ENGINES].sort()).toEqual(['a2a', 'custom']);
    expect(turnNoteOn(undefined, 'claude')).toBe(true);
    expect(turnNoteOn(undefined, 'agy')).toBe(true);
    expect(turnNoteOn(undefined, 'custom')).toBe(false);
    expect(turnNoteOn(undefined, 'a2a')).toBe(false);
    expect(turnNoteOn(true, 'a2a')).toBe(true);
    expect(turnNoteOn(false, 'codex')).toBe(false);
  });
});

// ─── Where a turn carries it ────────────────────────────────────────────────

describe('a turn that carries the note', () => {
  it('ends a plain message, at the send timeout: 30 minutes by default', async () => {
    const s = await start('a');
    await mgr.sendMessage('a', 'fix the parser');
    await mgr.sendMessage('a', 'and the lexer', { timeout: 45 * MIN });
    expect(s.sends[0].options?.timeout).toBe(TURN_TIMEOUT_MS);
    expect(TURN_TIMEOUT_MS).toBe(30 * MIN);
    expect(s.sends[0].message).toMatch(
      /^fix the parser\n\nTime: it is \d{2}:\d{2} \(UTC\+08:00\); this turn's time limit ends at [^\n]*, in 30 minutes\.$/,
    );
    expect(s.sends[1].message).toMatch(/^and the lexer\n\nTime: [^\n]*, in 45 minutes\.$/);
  });

  it('comes after a plan instruction and before the schema instruction, which stays last', async () => {
    const p = await start('p');
    await mgr.sendMessage('p', 'refactor it', { plan: true });
    expect(p.sends[0].message.startsWith(`${PLAN_INSTRUCTION}\n\nrefactor it\n\nTime: it is `)).toBe(true);
    expect(p.sends[0].message).toMatch(/in 30 minutes\.$/);

    const schema = JSON.stringify({ type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] });
    const j = await start('j', { jsonSchema: schema }, { replies: ['{"n": 7}'] });
    const r = await mgr.sendMessage('j', 'how many?');
    expect(r.structuredOutput).toEqual({ n: 7 });
    expect(j.sends[0].message).toMatch(/^how many\?\n\nTime: it is [^\n]*\n\n---\n\nAnswer with one JSON value/);
    expect(j.sends[0].message.endsWith(schema)).toBe(true);
  });

  it('goes inside the argument of a command whose task is free text (limitsNote), and of a native boost mode', async () => {
    const b = await start('b', {}, { commandStyle: 'text' });
    await mgr.sendMessage('b', 'speed it up', { command: '/boost', limitsNote: true });
    await mgr.sendMessage('b', 'speed it up', { command: '/boost' });
    expect(b.sends[0].message).toMatch(/^\/boost speed it up\n\nTime: it is [^\n]*\.$/);
    expect(b.sends[1].message).toBe('/boost speed it up');

    const modes: NativeModes = {
      boost: { command: 'boost', completes: 'turn', readOnlyOk: true, verified: true },
      review: { command: 'review', completes: 'turn', readOnlyOk: true, verified: true },
    };
    const m = await start('m', { engine: 'agy' }, { commandStyle: 'text', nativeModes: modes });
    await mgr.sendMessage('m', 'make it fast', { mode: 'boost' });
    await mgr.sendMessage('m', 'src/a.ts', { mode: 'review' });
    // boost's own time, 60 minutes, inside its argument; review's argument is left as it is.
    expect(m.sends[0].message).toMatch(/^\/boost make it fast\n\nTime: [^\n]*, in 60 minutes\.$/);
    expect(m.sends[1].message).toBe('/review src/a.ts');
  });

  it('is composed again, with the clock of that send, when the turn goes to another account', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    // The first send takes ten minutes; the account then refuses it and it is sent again.
    const s = await start('r', {}, { onSend: (n) => n === 1 && vi.setSystemTime(T0 + 10 * MIN) });
    let rotated = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const m = mgr as any;
    m._rotationSize = () => 1;
    m._rotateAfterTurn = async () => (rotated ? false : (rotated = true));
    await mgr.sendMessage('r', 'go');
    expect(s.sends.map((x) => x.message)).toEqual([
      "go\n\nTime: it is 14:02 (UTC+08:00); this turn's time limit ends at 14:32, in 30 minutes.",
      "go\n\nTime: it is 14:12 (UTC+08:00); this turn's time limit ends at 14:42, in 30 minutes.",
    ]);
  });

  it('has a note of its own on the engine a usage limit moves it to, and both ledger rows say so', async () => {
    await start(
      'f',
      { engine: 'grok', model: 'grok-4.7', fallbackEngines: ['codex'] },
      { refuseOn: 'grok', costPerTurn: 0.1 },
    );
    await mgr.sendMessage('f', 'q');
    const grok = on('f', 'grok');
    const codex = on('f', 'codex');
    expect(notes(grok.sends[0].message)).toBe(1);
    expect(codex.sends[0].message).toMatch(/^q\n\nTime: it is /);
    expect(notes(codex.sends[0].message)).toBe(1);
    const rows = readRunLedger({ session: 'f' });
    expect(rows.map((r) => [r.engine, r.limited, r.turnNote])).toEqual([
      ['grok', 'usage', true],
      ['codex', undefined, true],
    ]);
  });

  it('ends at an earlier deadline of the work the turn belongs to', async () => {
    const s = await start('d');
    await mgr.sendMessage('d', 'x', { timeout: 30 * MIN, deadlineAt: Date.now() + 6 * MIN + 20_000 });
    expect(s.sends[0].message).toMatch(/, in 6 minutes\.$/);
    expect(s.sends[0].options?.timeout).toBe(30 * MIN);
  });

  it("is told the end of a workflow agent node's attempt", async () => {
    const seen: Array<{ deadlineAt?: number; timeout?: number }> = [];
    const send = mgr.sendMessage.bind(mgr);
    mgr.sendMessage = (name, message, options = {}) => {
      seen.push({ deadlineAt: options.deadlineAt, timeout: options.timeout });
      return send(name, message, options);
    };
    const before = Date.now();
    const rec = await mgr.workflowStart({
      name: 'w',
      cwd: tmpDir,
      nodes: [{ id: 'a', kind: 'agent', prompt: 'build it', engine: 'cursor', timeoutMs: 10 * MIN }],
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (mgr as any).kernel.wait(rec.runId);
    const after = Date.now();
    expect(seen).toHaveLength(1);
    const { deadlineAt, timeout } = seen[0];
    expect(timeout).toBe(10 * MIN);
    expect(deadlineAt).toBeGreaterThanOrEqual(before + 10 * MIN);
    expect(deadlineAt).toBeLessThanOrEqual(after + 10 * MIN);
    const agent = made.find((x) => x.session.sends.length > 0)!.session;
    // The end carries its date when it falls on another day (a run started just before midnight).
    expect(agent.sends[0].message).toMatch(
      new RegExp(`this turn's time limit ends at (\\d{4}-\\d{2}-\\d{2} )?${clockOf(deadlineAt!)}, in `),
    );
  });

  it('says the least spend left over the session and the sessions it works for', async () => {
    await start('parent', { maxBudgetUsd: 2 }, { costPerTurn: 0.5 });
    await mgr.sendMessage('parent', 'hello');
    const child = await start('parent-d1', { delegatedBy: 'parent', maxBudgetUsd: 10 });
    await mgr.sendMessage('parent-d1', 'review it');
    // The parent's cap, $2 less its $0.50, is less than the child's own $10.
    expect(child.sends[0].message).toMatch(/\nSpend: about \$1\.50 is left under this session's spend cap\.$/);
    const free = await start('free');
    await mgr.sendMessage('free', 'hello');
    expect(free.sends[0].message).not.toContain('Spend:');
  });

  it('marks the ledger rows of turns that carried it', async () => {
    await start('on');
    await start('off', { turnNote: false });
    await mgr.sendMessage('on', 'one');
    await mgr.sendMessage('off', 'one');
    expect(readRunLedger({ session: 'on' }).map((r) => r.turnNote)).toEqual([true]);
    expect(readRunLedger({ session: 'off' })[0]).not.toHaveProperty('turnNote');
  });
});

// ─── Where it does not go ───────────────────────────────────────────────────

describe('a turn without the note', () => {
  it('is a command turn: a message that is a command, the session turnCommand, a command per send', async () => {
    const c = await start('c', {}, { commandStyle: 'text' });
    await mgr.sendMessage('c', '/compact x');
    await mgr.sendMessage('c', '/goal all tests pass');
    const t = await start('t', { turnCommand: '/boost' }, { commandStyle: 'text' });
    await mgr.sendMessage('t', 'build it');
    expect(c.sends.map((x) => x.message)).toEqual(['/compact x', '/goal all tests pass']);
    expect(t.sends.map((x) => x.message)).toEqual(['/boost build it']);
  });

  it('is on a session with turnNote false, set for it or in the defaults file', async () => {
    const off = await start('off', { turnNote: false });
    await mgr.sendMessage('off', 'hello');
    expect(off.sends[0].message).toBe('hello');
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({ engines: { cursor: { turnNote: false } } }));
    const fromFile = await start('file');
    await mgr.sendMessage('file', 'hello');
    expect(fromFile.sends[0].message).toBe('hello');
    expect(mgr.getStatus('file')).toBeDefined();
  });

  it("is a mode's turn on its source route for a session with turnNote false, whose child keeps that", async () => {
    await start('on');
    await start('off', { turnNote: false });
    // The children the mode starts on agy, which runs /boost.
    specs.set('on-boost-1', { commandStyle: 'text' });
    specs.set('off-boost-1', { commandStyle: 'text' });
    await mgr.sendMessage('on', 'make it fast', { mode: 'boost@agy' });
    await mgr.sendMessage('off', 'make it fast', { mode: 'boost@agy' });
    expect(on('on-boost-1', 'agy').sends[0].message).toMatch(/^\/boost make it fast\n\nTime: it is /);
    expect(on('off-boost-1', 'agy').config.turnNote).toBe(false);
    expect(on('off-boost-1', 'agy').sends.map((x) => x.message)).toEqual(['/boost make it fast']);
  });

  it('is on the session a handoff starts from one with turnNote false', async () => {
    await start('h', { turnNote: false });
    await start('h2');
    await mgr.sendMessage('h', 'first');
    await mgr.sendMessage('h2', 'first');
    await mgr.handoffSession('h', { engine: 'grok', message: 'go on' });
    await mgr.handoffSession('h2', { engine: 'grok', message: 'go on' });
    expect(on('h-grok').config.turnNote).toBe(false);
    expect(on('h-grok').sends[0].message).toMatch(/\n\ngo on$/);
    expect(notes(on('h-grok').sends[0].message)).toBe(0);
    // Unset, the target engine's default applies.
    expect(on('h2-grok').config.turnNote).toBeUndefined();
    expect(on('h2-grok').sends[0].message).toMatch(/\n\ngo on\n\nTime: it is /);
  });

  it('is on the custom and a2a engines unless turnNote is set', async () => {
    const custom = { name: 'echo', bin: 'echo', args: {} };
    const c = await start('cu', { engine: 'custom', customEngine: custom });
    const c2 = await start('cu2', { engine: 'custom', customEngine: custom, turnNote: true });
    const a = await start('aa', { engine: 'a2a', a2aAgent: 'https://agent.example.com' });
    await mgr.sendMessage('cu', 'hello');
    await mgr.sendMessage('cu2', 'hello');
    await mgr.sendMessage('aa', 'hello');
    expect(c.sends[0].message).toBe('hello');
    expect(notes(c2.sends[0].message)).toBe(1);
    expect(a.sends[0].message).toBe('hello');
  });

  it('is a side question, a compaction summary, or a structured-output retry; nor is the note in the record', async () => {
    const k = await start('k', {}, { newConversation: true });
    await mgr.sendMessage('k', 'one');
    const aside = await mgr.askAside('k', 'which file?');
    expect(aside.text).toBeDefined();
    const side = on('k-aside');
    expect(notes(side.sends[0].message)).toBe(0);
    expect(side.sends[0].options?.timeout).toBe(AUX_TIMEOUT_MS);

    await mgr.compactSession('k');
    expect(notes(k.sends[1].message)).toBe(0);
    expect(k.sends[1].options?.timeout).toBe(AUX_TIMEOUT_MS);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const record = (mgr as any).sessions.get('k').transcript?.entries ?? [];
    for (const e of record as Array<{ text: string }>) expect(notes(e.text)).toBe(0);

    const schema = JSON.stringify({ type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] });
    const j = await start('j', { jsonSchema: schema }, { replies: ['no idea', '{"n": 1}'] });
    const r = await mgr.sendMessage('j', 'how many?');
    expect(r.structuredOutput).toEqual({ n: 1 });
    expect(notes(j.sends[0].message)).toBe(1);
    expect(notes(j.sends[1].message)).toBe(0);
  });

  it("is a command that runs as the engine's own call, text handed in mid-turn, or a native goal's objective", async () => {
    const r = await start('rp', { engine: 'codex' }, { commandStyle: 'rpc', runCommand: true });
    await mgr.sendMessage('rp', 'the task', { command: 'review', limitsNote: true });
    expect(r.ran.map((x) => [x.name, x.args])).toEqual([['review', 'the task']]);

    const m = await start('mid', {}, { deliverMidTurn: true });
    expect(await mgr.deliverMidTurn('mid', 'look at b.ts too')).toBe(true);
    expect(m.steered).toEqual(['look at b.ts too']);

    const n = await start('ng', {}, { nativeGoal: true });
    const goal = mgr.goalSession('ng', undefined, { native: true })!;
    await goal.setGoal({ objective: 'all tests pass' });
    expect(n.objectives).toEqual(['all tests pass']);
    expect(n.sends).toEqual([]);
  });
});

// ─── clawo's own goal loop ──────────────────────────────────────────────────

describe("clawo's goal loop", () => {
  /** A one-shot engine as the loop sees it. */
  class Host extends EventEmitter {
    sent: string[] = [];
    replies = ['working on it', 'done\nGOAL COMPLETE'];
    async send(message: string): Promise<{ text: string }> {
      this.sent.push(message);
      return { text: this.replies[this.sent.length - 1] ?? 'GOAL COMPLETE' };
    }
    getStats() {
      return { tokensIn: 0, tokensOut: 0 };
    }
  }

  const settled = async (host: Host, n: number) => {
    await vi.waitFor(() => expect(host.sent.length).toBeGreaterThanOrEqual(n));
  };

  it("ends each turn's message with the time its turn's limit ends", async () => {
    const host = new Host();
    const goal = new TurnGoalSession(host, () => undefined, {}, { limitsNote: true });
    await goal.setGoal({ objective: 'all tests pass' });
    await settled(host, 2);
    const hours = (TURN_GOAL_TURN_TIMEOUT_MS / 3_600_000).toFixed(1);
    expect(host.sent[0].startsWith(`${turnGoalPrompt('all tests pass')}\n\nTime: it is `)).toBe(true);
    for (const text of host.sent) {
      expect(notes(text)).toBe(1);
      expect(text.endsWith(`, in ${hours} hours.`)).toBe(true);
      expect(text).not.toContain('Spend:');
    }
  });

  it('sends none without limitsNote', async () => {
    const host = new Host();
    const goal = new TurnGoalSession(host, () => undefined);
    await goal.setGoal({ objective: 'all tests pass' });
    await settled(host, 2);
    expect(host.sent[0]).toBe(turnGoalPrompt('all tests pass'));
    expect(host.sent.every((t) => notes(t) === 0)).toBe(true);
  });

  it("follows the session's turnNote when the session manager runs it", async () => {
    const on = await start('g');
    const off = await start('g-off', { turnNote: false });
    await mgr.goalSession('g')!.setGoal({ objective: 'ship it' });
    await mgr.goalSession('g-off')!.setGoal({ objective: 'ship it' });
    await vi.waitFor(() => expect(on.sends.length + off.sends.length).toBeGreaterThanOrEqual(2));
    expect(on.sends[0].message).toMatch(/\n\nTime: it is [^\n]*, in 3\.0 hours\.$/);
    expect(notes(off.sends[0].message)).toBe(0);
    await mgr.goalSession('g')!.clearGoal();
    await mgr.goalSession('g-off')!.clearGoal();
  });
});

// ─── Timeouts of what is not an agent turn ─────────────────────────────────

describe('session_command with no timeout', () => {
  it("leaves the timeout to the engine when neither the caller nor the command's listing names one", async () => {
    const r = await start('cmd', { engine: 'codex' }, { commandStyle: 'rpc', runCommand: true });
    await mgr.runSessionCommand('cmd', 'status');
    await mgr.runSessionCommand('cmd', 'status', undefined, { timeout: 7_000 });
    expect(r.ran.map((x) => x.opts)).toEqual([{}, { timeout: 7_000 }]);
  });

  it("keeps Claude Code's control commands on 15 seconds", async () => {
    const claude = new PersistentClaudeSession({ name: 'cc', cwd: tmpDir, permissionMode: 'acceptEdits' });
    const seen: Array<[string, number]> = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (claude as any)._control = async (subtype: string, _fields: unknown, timeoutMs: number) => {
      seen.push([subtype, timeoutMs]);
      return { mcpServers: [] };
    };
    // What runSessionCommand now hands it with no timeout of the caller's: no timeout.
    await claude.runCommand('mcp-status', undefined, {});
    expect(seen).toEqual([['mcp_status', 15_000]]);
  });
});
