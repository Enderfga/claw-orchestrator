/**
 * Engine commands on a send: the default timeout a command gives a send its
 * caller gave none (from the session's listing, else clawo's tables, capped),
 * a command for one send (`SendOptions.command`) checked before it runs, the
 * messages waiting for a session kept out of a command turn and handed over
 * after it, the delegate path, and `agents` refused on an engine that would
 * run without them. Sessions are scripted fakes: nothing spawns.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  CommandOutcome,
  CostBreakdown,
  EffortLevel,
  EngineCommand,
  ISession,
  SessionConfig,
  SessionSendOptions,
  SessionStats,
  StreamCallbacks,
  TurnResult,
} from '../types.js';
import { TURN_TIMEOUT_MS } from '../constants.js';
import {
  COMMAND_TIMEOUT_CAP_MS,
  commandDefaultTimeoutMs,
  commandWord,
  leadingCommandWord,
  tableCommandTiming,
} from '../command-timeouts.js';
import { DELEGATE_SERVER } from '../delegation.js';

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'clawo-session-commands-'));
// SessionManager resolves its registry and PID file from os.homedir() at load.
process.env.HOME = path.join(ROOT, 'home');
process.env.USERPROFILE = process.env.HOME;
fs.mkdirSync(process.env.HOME);
process.env.CLAWO_WF_DIR = path.join(ROOT, 'wf');
process.env.CLAWO_FORUM_SPOOL_ROOT = path.join(ROOT, 'spool');
const savedConfig = process.env.CLAWO_CONFIG;
const savedRuns = process.env.CLAWO_RUNS_DIR;
const { SessionManager } = await import('../session-manager.js');
type SessionManager = InstanceType<typeof SessionManager>;

const MIN = 60_000;

/** What a fake session can do; each capability is absent unless given. */
interface Spec {
  commandStyle?: 'text' | 'rpc';
  /** The session's listing; no `listCommands` without it. */
  commands?: EngineCommand[];
  runCommand?: boolean;
  applyTurnCommand?: boolean;
}

/** A session that records what it was sent and with which timeout. */
class FakeSession extends EventEmitter implements ISession {
  sessionId?: string = 'fake-1';
  busy = false;
  turns = 0;
  sends: Array<{ message: string; timeout?: number }> = [];
  ran: Array<{ name: string; args?: string; timeout?: number }> = [];
  applied: Array<{ command: string; message: string }> = [];
  readonly commandStyle?: 'text' | 'rpc';
  listCommands?: () => Promise<EngineCommand[]>;
  runCommand?: (
    name: string,
    args?: string,
    opts?: { timeout?: number; callbacks?: StreamCallbacks },
  ) => Promise<CommandOutcome>;
  applyTurnCommand?: (command: string, message: string) => string;

  constructor(
    readonly engine: string,
    readonly config: SessionConfig,
    spec: Spec,
  ) {
    super();
    this.commandStyle = spec.commandStyle;
    const commands = spec.commands;
    if (commands) this.listCommands = async () => commands;
    if (spec.runCommand) {
      this.runCommand = async (name, args, opts) => {
        this.ran.push({ name, ...(args !== undefined ? { args } : {}), timeout: opts?.timeout });
        this.turns++;
        return { name, ok: true, text: `${name} done`, startedTurn: true };
      };
    }
    if (spec.applyTurnCommand) {
      this.applyTurnCommand = (command, message) => {
        this.applied.push({ command, message });
        return `<${command}> ${message}`;
      };
    }
  }

  get isReady() {
    return true;
  }
  get isPaused() {
    return false;
  }
  get isBusy() {
    return this.busy;
  }
  async start(): Promise<this> {
    return this;
  }
  stop(): void {}
  pause(): void {}
  resume(): void {}
  async send(message: string | unknown[], options?: SessionSendOptions): Promise<TurnResult> {
    this.sends.push({ message: String(message), timeout: options?.timeout });
    this.turns++;
    return { text: 'ok', event: { type: 'result', result: 'ok' } };
  }
  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    return {
      turns: this.turns,
      turnsSucceeded: this.turns,
      toolCalls: 0,
      toolErrors: 0,
      tokensIn: 0,
      tokensOut: 0,
      cachedTokens: 0,
      costUsd: 0,
      isReady: true,
      startTime: null,
      lastActivity: null,
      contextPercent: 1,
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
      model: 'mock',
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

let mgr: SessionManager;
let made: Map<string, FakeSession>;
/** The capabilities each session gets when the manager makes it, by name; `text` with no listing otherwise. */
let specs: Map<string, Spec>;
let forumN = 0;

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
    const s = new FakeSession(engine, config, specs.get(config.name) ?? { commandStyle: 'text' });
    made.set(config.name, s);
    return s;
  };
  return m;
}

const fake = (name: string): FakeSession => made.get(name)!;
const start = (name: string, spec: Spec, extra: Partial<SessionConfig> = {}) => {
  specs.set(name, spec);
  return mgr.startSession({ name, cwd: ROOT, engine: 'agy', noSessionPersistence: true, ...extra });
};
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await settle(10);
  return cond();
};

beforeEach(() => {
  process.env.CLAWO_STANDING_FORUM = `fm-agents-cmd-t${++forumN}`;
  process.env.CLAWO_RUNS_DIR = path.join(ROOT, `runs-${forumN}`);
  process.env.CLAWO_CONFIG = path.join(ROOT, 'no-config.json');
  made = new Map();
  specs = new Map();
  mgr = newManager();
});

afterEach(async () => {
  await mgr.shutdown();
});

afterAll(() => {
  if (savedConfig === undefined) delete process.env.CLAWO_CONFIG;
  else process.env.CLAWO_CONFIG = savedConfig;
  if (savedRuns === undefined) delete process.env.CLAWO_RUNS_DIR;
  else process.env.CLAWO_RUNS_DIR = savedRuns;
  fs.rmSync(ROOT, { recursive: true, force: true });
});

// ─── The tables ─────────────────────────────────────────────────────────────

describe("clawo's command tables", () => {
  it('give the long commands of each engine their default, by the name a session runs them as', () => {
    expect(tableCommandTiming('agy', 'boost')?.defaultTimeoutMs).toBe(60 * MIN);
    expect(tableCommandTiming('agy', 'teamwork')?.defaultTimeoutMs).toBe(240 * MIN);
    expect(tableCommandTiming('agy', 'swarm')?.defaultTimeoutMs).toBe(120 * MIN);
    expect(tableCommandTiming('agy', 'run-workflow')?.defaultTimeoutMs).toBe(60 * MIN);
    expect(tableCommandTiming('agy', 'browser')?.defaultTimeoutMs).toBe(30 * MIN);
    expect(tableCommandTiming('cursor', 'best-of-n')?.defaultTimeoutMs).toBe(60 * MIN);
    expect(tableCommandTiming('grok', 'deep-research')).toMatchObject({
      defaultTimeoutMs: 45 * MIN,
      completes: 'background',
    });
    expect(tableCommandTiming('grok', 'workflow')).toMatchObject({
      defaultTimeoutMs: 120 * MIN,
      completes: 'background',
    });
    expect(tableCommandTiming('claude', 'code-review')?.defaultTimeoutMs).toBe(30 * MIN);
    expect(tableCommandTiming('claude', 'review')?.defaultTimeoutMs).toBe(30 * MIN);
    expect(tableCommandTiming('codex', 'review')?.defaultTimeoutMs).toBe(30 * MIN);
    expect(tableCommandTiming('codex-app', 'review')?.defaultTimeoutMs).toBe(30 * MIN);
    // An ACP agent is read as the engine its preset runs.
    expect(tableCommandTiming('acp', 'deep-research', 'grok')?.defaultTimeoutMs).toBe(45 * MIN);
    expect(tableCommandTiming('acp', 'teamwork', 'agy-acp')?.defaultTimeoutMs).toBe(240 * MIN);
    expect(tableCommandTiming('acp', 'deep-research', 'kimi-code')).toBeUndefined();
    // A short command, or a name the table does not know, gives none.
    expect(tableCommandTiming('agy', 'compact')?.defaultTimeoutMs).toBeUndefined();
    expect(tableCommandTiming('agy', 'constructor')).toBeUndefined();
    expect(tableCommandTiming('opencode', 'review')).toBeUndefined();
  });

  it('take the listed entry first, then the table, at most 8 hours', () => {
    const listed: EngineCommand = { name: 'x', source: 'skill', startsTurn: true, defaultTimeoutMs: 10 * MIN };
    expect(commandDefaultTimeoutMs(listed, { defaultTimeoutMs: 20 * MIN })).toBe(10 * MIN);
    expect(commandDefaultTimeoutMs({ ...listed, defaultTimeoutMs: undefined }, { defaultTimeoutMs: 20 * MIN })).toBe(
      20 * MIN,
    );
    expect(commandDefaultTimeoutMs({ ...listed, defaultTimeoutMs: 24 * 60 * MIN }, undefined)).toBe(
      COMMAND_TIMEOUT_CAP_MS,
    );
    expect(COMMAND_TIMEOUT_CAP_MS).toBe(8 * 60 * MIN);
    expect(commandDefaultTimeoutMs(undefined, undefined)).toBeUndefined();
  });

  it('read a command name, and the /word a message starts with (a path is none)', () => {
    expect(commandWord('/teamwork [skip-interview]')).toBe('teamwork');
    expect(commandWord('  boost ')).toBe('boost');
    expect(commandWord(' / ')).toBeUndefined();
    expect(leadingCommandWord('  /best-of-n try three')).toBe('best-of-n');
    expect(leadingCommandWord('/plugin:skill go')).toBe('plugin:skill');
    expect(leadingCommandWord('/compact')).toBe('compact');
    expect(leadingCommandWord('/Users/x is broken')).toBeUndefined();
    expect(leadingCommandWord('fix /boost')).toBeUndefined();
  });
});

// ─── A send's default timeout ───────────────────────────────────────────────

describe("a command's default send timeout", () => {
  const listing: EngineCommand[] = [
    { name: 'boost', source: 'builtin', startsTurn: true, defaultTimeoutMs: 60 * MIN },
    { name: 'teamwork', source: 'builtin', startsTurn: true, defaultTimeoutMs: 240 * MIN },
    { name: 'best-of-n', source: 'builtin', startsTurn: true, defaultTimeoutMs: 60 * MIN },
    { name: 'marathon', source: 'skill', startsTurn: true, defaultTimeoutMs: 24 * 60 * MIN },
    { name: 'compact', source: 'builtin', startsTurn: true },
  ];

  it("is the session's turnCommand's", async () => {
    await start('s', { commandStyle: 'text', commands: listing }, { turnCommand: '/boost' });
    await mgr.sendMessage('s', 'build it');
    expect(fake('s').sends).toEqual([{ message: '/boost build it', timeout: 60 * MIN }]);
  });

  it("is the send's own command's, over the session's turnCommand", async () => {
    await start('s', { commandStyle: 'text', commands: listing }, { turnCommand: '/boost' });
    await mgr.sendMessage('s', 'build it', { command: '/teamwork' });
    expect(fake('s').sends).toEqual([{ message: '/teamwork build it', timeout: 240 * MIN }]);
  });

  it("is the message's own command's; that message goes without the turnCommand", async () => {
    await start('s', { commandStyle: 'text', commands: listing }, { turnCommand: '/boost' });
    await mgr.sendMessage('s', '/best-of-n try three ways');
    await mgr.sendMessage('s', '/compact');
    expect(fake('s').sends).toEqual([
      { message: '/best-of-n try three ways', timeout: 60 * MIN },
      { message: '/compact', timeout: TURN_TIMEOUT_MS },
    ]);
  });

  it("comes from clawo's tables when the session lists no commands", async () => {
    await start('s', { commandStyle: 'text' });
    await mgr.sendMessage('s', '/swarm split the refactor');
    await mgr.sendMessage('s', '/teamwork build it');
    expect(fake('s').sends.map((x) => x.timeout)).toEqual([120 * MIN, 240 * MIN]);
  });

  it('is held to 8 hours; a timeout the caller gives wins, longer or shorter', async () => {
    await start('s', { commandStyle: 'text', commands: listing });
    await mgr.sendMessage('s', '/marathon');
    await mgr.sendMessage('s', '/teamwork build it', { timeout: 5_000 });
    await mgr.sendMessage('s', '/marathon', { timeout: 20 * 60 * MIN });
    expect(fake('s').sends.map((x) => x.timeout)).toEqual([8 * 60 * MIN, 5_000, 20 * 60 * MIN]);
  });

  it('is not read for a plain message, nor for a /word on an engine that takes no commands in its messages', async () => {
    await start('s', { commandStyle: 'text', commands: listing });
    await start('r', { commandStyle: 'rpc', commands: listing, runCommand: true }, { engine: 'codex' });
    await start('v', { commandStyle: 'text', commands: listing }, { disableSlashCommands: true });
    await mgr.sendMessage('s', 'just a question');
    await mgr.sendMessage('r', '/teamwork is a word here');
    await mgr.sendMessage('v', '/teamwork is text here');
    expect([fake('s'), fake('r'), fake('v')].map((f) => f.sends[0].timeout)).toEqual([
      TURN_TIMEOUT_MS,
      TURN_TIMEOUT_MS,
      TURN_TIMEOUT_MS,
    ]);
  });

  it('is what session_command runs a command under, through runCommand or as a message', async () => {
    const review: EngineCommand = { name: 'review', source: 'rpc', startsTurn: true, defaultTimeoutMs: 30 * MIN };
    await start('r', { commandStyle: 'rpc', commands: [review], runCommand: true }, { engine: 'codex' });
    await start('t', { commandStyle: 'text' });
    await mgr.runSessionCommand('r', 'review');
    await mgr.runSessionCommand('r', 'review', undefined, { timeout: 7_000 });
    await mgr.runSessionCommand('t', 'teamwork', 'build it');
    expect(fake('r').ran.map((x) => x.timeout)).toEqual([30 * MIN, 7_000]);
    expect(fake('t').sends).toEqual([{ message: '/teamwork build it', timeout: 240 * MIN }]);
  });

  it('is what a delegated agent gets for a command task, which the delegate tool sends with no timeout', async () => {
    await start('p', { commandStyle: 'text' }, { engine: 'claude', delegation: true });
    specs.set('p-d1', { commandStyle: 'text' });
    const server = fake('p').config.mcpServers?.[DELEGATE_SERVER] as { env: Record<string, string> };
    const r = await fetch(`${server.env.CLAWO_DELEGATE_URL}/delegate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.env.CLAWO_DELEGATE_TOKEN}` },
      body: JSON.stringify({ engine: 'agy', task: '/boost build the site' }),
    });
    expect(await r.json()).toMatchObject({ ok: true, session: 'p-d1' });
    expect(fake('p-d1').sends).toEqual([{ message: '/boost build the site', timeout: 60 * MIN }]);
  });
});

// ─── A command for one send ─────────────────────────────────────────────────

describe('a command for one send', () => {
  const listing: EngineCommand[] = [
    { name: 'teamwork', source: 'builtin', startsTurn: true },
    { name: 'review', source: 'rpc', startsTurn: true, defaultTimeoutMs: 30 * MIN },
    { name: 'usage', source: 'builtin', startsTurn: false },
    { name: 'interview', source: 'builtin', startsTurn: true, needsHuman: true },
  ];

  it('is refused before anything runs: a name the session does not list, one that needs a person or answers without a turn', async () => {
    await start('s', { commandStyle: 'text', commands: listing });
    await expect(mgr.sendMessage('s', 'x', { command: 'nosuch' })).rejects.toThrow(
      /there is no command \/nosuch on agy/,
    );
    await expect(mgr.sendMessage('s', 'x', { command: '/interview' })).rejects.toThrow(/needs a person on agy/);
    await expect(mgr.sendMessage('s', 'x', { command: 'usage' })).rejects.toThrow(/answers without a turn/);
    await expect(mgr.sendMessage('s', 'x', { command: '  ' })).rejects.toThrow(/must name an engine command/);
    await expect(mgr.sendMessage('s', 'x', { command: 'teamwork', plan: true })).rejects.toThrow(
      /plan and command cannot be combined/,
    );
    expect(fake('s').sends).toEqual([]);
  });

  it('is refused on an engine whose sessions take no commands, and with slash commands turned off', async () => {
    await start('plain', {});
    await start('v', { commandStyle: 'text', commands: listing }, { disableSlashCommands: true });
    await expect(mgr.sendMessage('plain', 'x', { command: 'teamwork' })).rejects.toThrow(
      /a command per send is not supported on agy/,
    );
    await expect(mgr.sendMessage('v', 'x', { command: 'teamwork' })).rejects.toThrow(/disableSlashCommands/);
    expect(fake('plain').sends).toEqual([]);
    expect(fake('v').sends).toEqual([]);
  });

  it("goes through the wrapper's applyTurnCommand, with arguments of its own, when it has one", async () => {
    await start('s', { commandStyle: 'text', commands: listing, applyTurnCommand: true });
    await mgr.sendMessage('s', 'build it', { command: '/teamwork [interview]' });
    expect(fake('s').applied).toEqual([{ command: 'teamwork [interview]', message: 'build it' }]);
    expect(fake('s').sends[0].message).toBe('<teamwork [interview]> build it');
  });

  it("runs as the engine's own call on an engine whose commands are calls, with the message as its arguments", async () => {
    await start('r', { commandStyle: 'rpc', commands: listing, runCommand: true }, { engine: 'codex' });
    const out = await mgr.sendMessage('r', 'focus on error handling', { command: 'review' });
    expect(out).toMatchObject({ output: 'review done' });
    expect(out.error).toBeUndefined();
    expect(fake('r').ran).toEqual([{ name: 'review', args: 'focus on error handling', timeout: 30 * MIN }]);
    expect(fake('r').sends).toEqual([]);
    // What the call cannot take is refused, not dropped.
    await expect(mgr.sendMessage('r', 'x', { command: 'review', model: 'gpt-5.5' })).rejects.toThrow(
      /model cannot go with a command on codex/,
    );
  });
});

// ─── Messages waiting for a session ─────────────────────────────────────────

describe('the messages waiting for a session, and a command turn', () => {
  /** `b` is busy while `a` writes to it, so the message waits. */
  async function waiting(spec: Spec, extra: Partial<SessionConfig> = {}): Promise<void> {
    await start('a', { commandStyle: 'text' });
    await start('b', spec, extra);
    fake('b').busy = true;
    expect(await mgr.sessionSendTo('a', 'b', 'fyi: tests are red')).toEqual({ delivered: false, queued: true });
    fake('b').busy = false;
  }

  it('are not put in front of a message that is a command, and are handed over in a turn after it', async () => {
    await waiting({ commandStyle: 'text' });
    await mgr.sendMessage('b', '/boost build it');
    expect(fake('b').sends[0].message).toBe('/boost build it');
    expect(await until(() => fake('b').sends.length === 2)).toBe(true);
    expect(fake('b').sends[1].message).toContain('fyi: tests are red');
    expect(fake('b').sends[1].message.startsWith('/')).toBe(false);
  });

  it("are kept out of a send's own command", async () => {
    await waiting({ commandStyle: 'text' });
    await mgr.sendMessage('b', 'build it', { command: 'boost' });
    expect(fake('b').sends[0].message).toBe('/boost build it');
    expect(await until(() => fake('b').sends.length === 2)).toBe(true);
    expect(fake('b').sends[1].message).toContain('fyi: tests are red');
    expect(fake('b').sends[1].message.startsWith('/')).toBe(false);
  });

  it("go after the task the session's turnCommand runs, inside its turn, the command first", async () => {
    await waiting({ commandStyle: 'text' }, { turnCommand: '/teamwork' });
    await mgr.sendMessage('b', 'build it');
    const sent = fake('b').sends[0].message;
    expect(sent.startsWith('/teamwork build it\n\n')).toBe(true);
    expect(sent).toContain('fyi: tests are red');
    await settle(80);
    // Handed over with the task: no turn of their own.
    expect(fake('b').sends).toHaveLength(1);
  });

  it('include a notice, which wakes no idle session, in the next turn of a turnCommand session', async () => {
    await start('b', { commandStyle: 'text' }, { turnCommand: '/teamwork' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const messaging = (mgr as any)._messaging;
    const r = await messaging.sendAndDeliver(
      {
        from: 'orchestrator',
        to: [messaging.memberName('b')],
        kind: 'notice',
        summary: 'not delivered to c',
        text: 'Your message m-1 to c could not be handed over within 30 minutes and expired.',
      },
      { admit: false },
    );
    expect(r.queued).toHaveLength(1);
    await settle(80);
    // A notice starts no turn of its own.
    expect(fake('b').sends).toHaveLength(0);
    await mgr.sendMessage('b', 'build it');
    const sent = fake('b').sends[0].message;
    expect(sent.startsWith('/teamwork build it\n\n')).toBe(true);
    expect(sent).toContain('could not be handed over within 30 minutes');
    expect(mgr.sessionInbox('b')).toEqual([]);
  });

  it("are kept out of a send's own command that has no message, which still runs", async () => {
    await waiting({ commandStyle: 'text' });
    await mgr.sendMessage('b', '', { command: 'compact' });
    expect(fake('b').sends[0].message).toBe('/compact');
    expect(await until(() => fake('b').sends.length === 2)).toBe(true);
    expect(fake('b').sends[1].message).toContain('fyi: tests are red');
  });

  it('still go in front of a plain message, once', async () => {
    await waiting({ commandStyle: 'text' });
    await mgr.sendMessage('b', 'carry on');
    await settle(80);
    expect(fake('b').sends.filter((x) => x.message.includes('fyi: tests are red'))).toHaveLength(1);
    expect(fake('b').sends[0].message).toContain('carry on');
  });
});

// ─── agents ─────────────────────────────────────────────────────────────────

describe('agents', () => {
  const agents = { reviewer: { description: 'Reviews a diff', prompt: 'Review it.' } };

  it('is refused at start on an engine that would run without them, before anything spawns', async () => {
    for (const engine of ['agy', 'codex', 'codex-app', 'opencode'] as const) {
      await expect(start(`s-${engine}`, {}, { engine, agents })).rejects.toThrow(
        new RegExp(`agents is not supported on ${engine}: only Claude Code, grok and Cursor`),
      );
      expect(mgr.hasSession(`s-${engine}`)).toBe(false);
      expect(made.has(`s-${engine}`)).toBe(false);
    }
  });

  it('starts on the engines that take them, and an empty set starts anywhere', async () => {
    for (const engine of ['claude', 'grok', 'cursor'] as const) {
      await start(`ok-${engine}`, {}, { engine, agents });
      expect(fake(`ok-${engine}`).config.agents).toEqual(agents);
    }
    await start('none', {}, { engine: 'codex', agents: {} });
    expect(mgr.hasSession('none')).toBe(true);
  });

  it("says so when they came from the defaults file's defaults for every engine", async () => {
    const file = path.join(ROOT, `config-${forumN}.json`);
    fs.writeFileSync(file, JSON.stringify({ defaults: { agents } }));
    process.env.CLAWO_CONFIG = file;
    await expect(start('d', {}, { engine: 'codex' })).rejects.toThrow(/defaults file .* engines\.<engine>/);
    await start('c', {}, { engine: 'claude' });
    expect(fake('c').config.agents).toEqual(agents);
  });
});
