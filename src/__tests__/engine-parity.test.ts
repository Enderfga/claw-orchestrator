/**
 * The same capabilities on every engine: structured output, a plan per send,
 * compaction and side questions where an engine has no way of its own; the
 * capability listing read from the wrappers; and the versions every ledger row
 * records.
 *
 * Scripted sessions stand in for engines: each reply is what the test queued,
 * and each send is recorded, so the test sees exactly what clawo asked for.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { TURN_NOTE_RE } from '../turn-limits.js';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  AsideOutcome,
  CommandOutcome,
  CompactOutcome,
  ContextBreakdown,
  CostBreakdown,
  EffortLevel,
  ISession,
  SessionConfig,
  SessionSendOptions,
  SessionStats,
  TurnResult,
} from '../types.js';
import { readRunLedger } from '../run-ledger.js';
import { PLAN_INSTRUCTION } from '../capability-fallbacks.js';
import { jsonCandidates, loadJsonSchema } from '../structured-output.js';
import { parseCliVersion, resetEngineVersions } from '../provenance.js';

const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-parity-home-'));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
const { SessionManager } = await import('../session-manager.js');
type SessionManager = InstanceType<typeof SessionManager>;

type Reply = Partial<TurnResult> & { cost?: number; tokensOut?: number };

/** An engine that answers each send with the next queued reply. */
class ScriptedSession extends EventEmitter implements ISession {
  sessionId?: string = 'scripted-1';
  sends: Array<{ message: string; options?: SessionSendOptions }> = [];
  replies: Reply[] = [];
  turns = 0;
  costUsd = 0;
  tokensOut = 0;
  stopped = 0;
  config: SessionConfig;
  effort: EffortLevel = 'auto';
  contextPercent = 10;
  engineBinary?: string;

  constructor(config: SessionConfig) {
    super();
    this.config = config;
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
  stop(): void {
    this.stopped++;
  }
  pause(): void {}
  resume(): void {}
  async send(message: string | unknown[], options?: SessionSendOptions): Promise<TurnResult> {
    // The turn's limits note (turn-limits.test.ts) is left out of what the session records.
    this.sends.push({ message: String(message).replace(TURN_NOTE_RE, ''), options });
    const next = this.replies.shift() ?? {};
    const { cost = 0.1, tokensOut = 10, ...result } = next;
    this.turns++;
    this.costUsd += cost;
    this.tokensOut += tokensOut;
    return { text: `reply ${this.sends.length}`, event: { type: 'result', result: 'done' }, ...result };
  }
  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    return {
      turns: this.turns,
      turnsSucceeded: this.turns,
      toolCalls: 0,
      toolErrors: 0,
      tokensIn: this.turns * 100,
      tokensOut: this.tokensOut,
      cachedTokens: 0,
      costUsd: this.costUsd,
      isReady: true,
      startTime: null,
      lastActivity: null,
      contextPercent: this.contextPercent,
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
    return this.effort;
  }
  setEffort(level: EffortLevel): void {
    this.effort = level;
  }
  resolveModel(alias: string): string {
    return alias;
  }
}

/** An engine that takes the schema itself (Claude Code: the value comes as `structured_output`). */
class NativeSchemaSession extends ScriptedSession {
  readonly nativeJsonSchema = true;
  readonly planPerSend = true;
}

/** An engine that cannot compact but can leave its conversation (Cursor, OpenCode 1, ACP). */
class FreshConversationSession extends ScriptedSession {
  conversations = 1;
  async newConversation(): Promise<void> {
    this.conversations++;
    this.contextPercent = 0;
  }
  async contextBreakdown(): Promise<ContextBreakdown | undefined> {
    return { totalTokens: 42_000, windowTokens: 200_000 };
  }
}

class CompactingSession extends ScriptedSession {
  commands: string[] = [];
  /** What a command saw of its workspace while it ran. */
  onCommand?: () => void;
  async compactDetailed(): Promise<CompactOutcome> {
    return { ok: true, trigger: 'manual' };
  }
  async askAside(question: string): Promise<AsideOutcome> {
    return { text: `own aside: ${question}` };
  }
  async runCommand(name: string): Promise<CommandOutcome> {
    this.commands.push(name);
    this.onCommand?.();
    return { name, ok: true, text: 'ran', startedTurn: true };
  }
}

let tmpDir: string;
let made: ScriptedSession[] = [];
let make: (config: SessionConfig) => ScriptedSession = (c) => new ScriptedSession(c);
const savedRuns = process.env.CLAWO_RUNS_DIR;
let mgr: SessionManager;

function newManager(): SessionManager {
  const m = new SessionManager({
    claudeBin: 'mock-claude',
    maxConcurrentSessions: 8,
    sessionTtlMinutes: 120,
    defaultPermissionMode: 'acceptEdits',
    defaultEffort: 'auto',
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (m as any)._createSession = (_engine: string, config: SessionConfig): ISession => {
    const s = make(config);
    made.push(s);
    return s;
  };
  return m;
}

async function start<T extends ScriptedSession>(
  factory: (c: SessionConfig) => T,
  name: string,
  extra: Partial<SessionConfig> = {},
): Promise<T> {
  make = factory;
  await mgr.startSession({ name, cwd: tmpDir, engine: 'cursor', ...extra });
  return made[made.length - 1] as T;
}

const SCHEMA = JSON.stringify({
  type: 'object',
  properties: { answer: { type: 'integer' } },
  required: ['answer'],
  additionalProperties: false,
});

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-parity-'));
  process.env.CLAWO_RUNS_DIR = path.join(tmpDir, 'runs');
  made = [];
  mgr = newManager();
});

afterEach(async () => {
  await mgr.shutdown();
  if (savedRuns === undefined) delete process.env.CLAWO_RUNS_DIR;
  else process.env.CLAWO_RUNS_DIR = savedRuns;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

afterAll(() => {
  fs.rmSync(FAKE_HOME, { recursive: true, force: true });
});

// ─── Structured output ─────────────────────────────────────────────────────

describe('structured output', () => {
  it('asks an engine without a schema flag for the JSON, and returns the value it parsed', async () => {
    const s = await start((c) => new ScriptedSession(c), 'so', { jsonSchema: SCHEMA });
    s.replies.push({ text: 'Here it is:\n```json\n{"answer": 42}\n```' });
    const r = await mgr.sendMessage('so', 'what is six times seven?');
    expect(r.structuredOutput).toEqual({ answer: 42 });
    expect(r.structuredOutputError).toBeUndefined();
    expect(s.sends).toHaveLength(1);
    expect(s.sends[0].message).toMatch(/^what is six times seven\?\n\n---\n\nAnswer with one JSON value/);
    expect(s.sends[0].message).toContain(SCHEMA);
  });

  it('sends a reply that does not conform back once with the error, in the same send', async () => {
    const s = await start((c) => new ScriptedSession(c), 'so', { jsonSchema: SCHEMA });
    s.replies.push({ text: '{"answer": "forty-two"}', cost: 0.1 }, { text: '{"answer": 42}', cost: 0.2 });
    const r = await mgr.sendMessage('so', 'answer');
    expect(r.structuredOutput).toEqual({ answer: 42 });
    expect(r.output).toBe('{"answer": 42}');
    expect(s.sends).toHaveLength(2);
    expect(s.sends[1].message).toMatch(/^Your last reply is not the required output: .*answer must be integer/);
    // One send, one ledger row, both turns' cost in it.
    const rows = readRunLedger({ session: 'so' });
    expect(rows).toHaveLength(1);
    expect(rows[0].costUsd).toBeCloseTo(0.3);
    expect(r.usage?.costUsd).toBeCloseTo(0.3);
  });

  it('says why there is no value when the retry does not conform either', async () => {
    const s = await start((c) => new ScriptedSession(c), 'so', { jsonSchema: SCHEMA });
    s.replies.push({ text: 'no JSON here' }, { text: 'still none' });
    const r = await mgr.sendMessage('so', 'answer');
    expect(r.structuredOutput).toBeUndefined();
    expect(r.structuredOutputError).toBe('the reply holds no JSON value (after one retry)');
    expect(r.error).toBeUndefined();
    expect(s.sends).toHaveLength(2);
  });

  it("reads a native engine's reported value, sends no instruction, and answers with it when the text is empty", async () => {
    const s = await start((c) => new NativeSchemaSession(c), 'nat', { jsonSchema: SCHEMA, engine: 'claude' });
    s.replies.push({ text: '', event: { type: 'result', structured_output: { answer: 7 } } as TurnResult['event'] });
    const r = await mgr.sendMessage('nat', 'answer');
    expect(s.sends[0].message).toBe('answer');
    expect(r.structuredOutput).toEqual({ answer: 7 });
    expect(r.output).toBe('{"answer":7}');
  });

  it('gives the engine the schema itself when the session names it by its file', async () => {
    fs.writeFileSync(path.join(tmpDir, 'out.schema.json'), SCHEMA);
    const s = await start((c) => new NativeSchemaSession(c), 'file', {
      jsonSchema: 'out.schema.json',
      engine: 'codex',
    });
    expect(JSON.parse(s.config.jsonSchema!)).toEqual(JSON.parse(SCHEMA));
    s.replies.push({ text: '{"answer": 3}' });
    expect((await mgr.sendMessage('file', 'answer')).structuredOutput).toEqual({ answer: 3 });
  });

  it('checks a native engine too, and retries it with the error', async () => {
    const s = await start((c) => new NativeSchemaSession(c), 'nat', { jsonSchema: SCHEMA, engine: 'codex' });
    s.replies.push({ text: '{"answer": 1, "extra": true}' }, { text: '{"answer": 1}' });
    const r = await mgr.sendMessage('nat', 'answer');
    expect(r.structuredOutput).toEqual({ answer: 1 });
    expect(s.sends).toHaveLength(2);
    expect(s.sends[1].message).toMatch(/must NOT have additional properties/);
  });

  it('leaves a failed turn, a command and a plan send alone', async () => {
    const s = await start((c) => new ScriptedSession(c), 'so', { jsonSchema: SCHEMA });
    s.replies.push({ text: 'boom', event: { type: 'result', is_error: true, result: 'boom' } });
    const failed = await mgr.sendMessage('so', 'answer');
    expect(failed.error).toBe('boom');
    expect(failed.structuredOutputError).toBeUndefined();
    await mgr.sendMessage('so', '/help');
    await mgr.sendMessage('so', 'plan it', { plan: true });
    expect(s.sends.map((x) => x.message.includes('JSON Schema'))).toEqual([true, false, false]);
    expect(s.sends).toHaveLength(3);
  });

  it('refuses a schema it cannot use at start, before anything is created', async () => {
    await expect(start((c) => new ScriptedSession(c), 'bad', { jsonSchema: '{"type": ' })).rejects.toThrow(
      /jsonSchema is not valid JSON/,
    );
    await expect(start((c) => new ScriptedSession(c), 'bad2', { jsonSchema: '{"type": "nope"}' })).rejects.toThrow(
      /not a usable JSON Schema/,
    );
    expect(made).toHaveLength(0);
  });

  it('reads a schema from a file, relative to the session directory', async () => {
    fs.writeFileSync(path.join(tmpDir, 'schema.json'), SCHEMA);
    const s = await start((c) => new ScriptedSession(c), 'file', { jsonSchema: 'schema.json' });
    s.replies.push({ text: '{"answer": 3}' });
    expect((await mgr.sendMessage('file', 'go')).structuredOutput).toEqual({ answer: 3 });
  });

  it('finds the value in prose, and not a part of one that does not conform', () => {
    expect(jsonCandidates('Sure. {"a": {"b": 1}} done')).toEqual([{ a: { b: 1 } }]);
    expect(jsonCandidates('text [1, 2] and {"x": "}"}')).toEqual([[1, 2], { x: '}' }]);
    expect(jsonCandidates('```\n{"first": 1}\n```\n```json\n{"last": 2}\n```')).toEqual([{ last: 2 }, { first: 1 }]);
    const { check } = loadJsonSchema(SCHEMA, tmpDir);
    expect(check({ answer: 1 })).toEqual({ ok: true });
    expect(check({ answer: 1.5 })).toMatchObject({ ok: false });
  });

  it('checks against the schema given, not an earlier one with the same $id', () => {
    const schema = (field: string) => loadJsonSchema(JSON.stringify({ $id: 'reply', required: [field] }), tmpDir);
    schema('a');
    const { check } = schema('b');
    expect(check({ b: 1 })).toEqual({ ok: true });
    expect(check({ a: 1 })).toMatchObject({ ok: false });
  });
});

// ─── Plan per send ─────────────────────────────────────────────────────────

describe('plan per send', () => {
  it('passes `plan` to an engine that takes it, and asks for a plan in the message where it does not', async () => {
    const native = await start((c) => new NativeSchemaSession(c), 'np');
    await mgr.sendMessage('np', 'refactor it', { plan: true });
    expect(native.sends[0]).toMatchObject({ message: 'refactor it', options: { plan: true } });
    const plain = await start((c) => new ScriptedSession(c), 'pp', {
      engine: 'acp',
      acpAgent: { name: 'stub', command: 'stub-acp-agent' },
    });
    await mgr.sendMessage('pp', 'refactor it', { plan: true });
    expect(plain.sends[0].message).toBe(`${PLAN_INSTRUCTION}\n\nrefactor it`);
    expect(plain.sends[0].options?.plan).toBeUndefined();
  });
});

// ─── Compaction ────────────────────────────────────────────────────────────

describe('compaction fallback', () => {
  it('summarizes in a turn, leaves the conversation, and seeds the next send with the summary', async () => {
    const s = await start((c) => new FreshConversationSession(c), 'c');
    await mgr.sendMessage('c', 'build the parser');
    s.replies.push({ text: 'SUMMARY: parser built in src/parse.ts', tokensOut: 37 });
    const outcome = await mgr.compactSession('c', 'keep the file names');
    expect(outcome).toEqual({
      ok: true,
      trigger: 'fallback',
      preTokens: 42_000,
      summaryTokens: 37,
      note: 'summarized in a turn; the next send starts a new cursor conversation seeded with the summary',
    });
    expect(s.sends[1].message).toMatch(/^The context of this conversation is being compacted/);
    expect(s.sends[1].message).toMatch(/Also follow these instructions for the summary: keep the file names$/);
    expect(s.conversations).toBe(2);
    await mgr.sendMessage('c', 'now add tests');
    expect(s.sends[2].message).toMatch(
      /^<conversation_summary>\nSUMMARY: parser built in src\/parse\.ts\n<\/conversation_summary>\n\n.*\n\nnow add tests$/s,
    );
    // The seed went with the first send of the new conversation only.
    await mgr.sendMessage('c', 'and docs');
    expect(s.sends[3].message).toBe('and docs');
    const rows = readRunLedger({ session: 'c' });
    expect(rows.map((r) => r.nodeKind)).toEqual([undefined, 'compaction', undefined, undefined]);
  });

  it('compacts nothing before a first turn, and keeps the conversation when the summary turn fails', async () => {
    const s = await start((c) => new FreshConversationSession(c), 'c');
    expect(await mgr.compactSession('c')).toEqual({
      ok: true,
      trigger: 'fallback',
      note: 'nothing to compact: no turn yet',
    });
    expect(s.sends).toEqual([]);
    await mgr.sendMessage('c', 'one');
    s.replies.push({ text: 'overloaded', event: { type: 'result', is_error: true } });
    const failed = await mgr.compactSession('c');
    expect(failed).toMatchObject({ ok: false, trigger: 'fallback' });
    expect(failed.note).toMatch(/summary turn failed, the conversation is unchanged: overloaded/);
    expect(s.conversations).toBe(1);
    await mgr.sendMessage('c', 'two');
    expect(s.sends[2].message).toBe('two');
  });

  it('runs before a send at autoCompactPercent, and the send goes on the new conversation', async () => {
    const s = await start((c) => new FreshConversationSession(c), 'ac', { autoCompactPercent: 50 });
    await mgr.sendMessage('ac', 'one');
    s.contextPercent = 80;
    s.replies.push({ text: 'the summary' });
    await mgr.sendMessage('ac', 'two');
    expect(s.sends.map((x) => x.message.split('\n')[0])).toEqual([
      'one',
      'The context of this conversation is being compacted: it will continue in a new conversation that starts from a summary you write now, and nothing else of this one. Write that summary. Cover the task and its goal, the decisions made and why, what has been done (files created or changed, commands run, results), the current state, and what is left to do, with every detail needed to continue the work: names, paths, values, errors. Do not call tools and do not continue the task; reply with the summary only.',
      '<conversation_summary>',
    ]);
    expect(s.sends[2].message).toMatch(/\n\ntwo$/);
  });

  it("uses the engine's own compaction when it has one", async () => {
    const s = await start((c) => new CompactingSession(c), 'own');
    await mgr.sendMessage('own', 'one');
    expect(await mgr.compactSession('own')).toEqual({ ok: true, trigger: 'manual' });
    expect(s.sends).toHaveLength(1);
  });

  it('has nothing to compact on an engine that starts every send fresh, and refuses where it cannot compact', async () => {
    await start((c) => new ScriptedSession(c), 'oneshot', {
      engine: 'custom',
      customEngine: { name: 'x', bin: 'x', args: {} },
    });
    expect(await mgr.compactSession('oneshot')).toEqual({
      ok: true,
      trigger: 'fallback',
      note: 'nothing to compact: custom starts every send without the conversation before it',
    });
    await start((c) => new ScriptedSession(c), 'cur');
    await expect(mgr.compactSession('cur')).rejects.toThrow(/compaction is not supported on cursor/);
  });
});

// ─── Side questions ────────────────────────────────────────────────────────

describe('side-question fallback', () => {
  it('answers on a throwaway read-only session seeded with the conversation, and counts its spend', async () => {
    const s = await start((c) => new ScriptedSession(c), 'a', {
      model: 'composer-2.5',
      resumeSessionId: 'chat-1',
      autoCompactPercent: 70,
      maxBudgetUsd: 5,
      mcpServers: { docs: { command: 'docs-mcp' } },
    });
    await mgr.sendMessage('a', 'rename foo to bar in util.ts');
    make = (c) => {
      const side = new ScriptedSession(c);
      side.replies.push({ text: 'It renamed foo in util.ts.', cost: 0.4 });
      return side;
    };
    expect(await mgr.askAside('a', 'what did you rename?')).toEqual({ text: 'It renamed foo in util.ts.' });
    const side = made[made.length - 1];
    expect(side).not.toBe(s);
    expect(side.config).toMatchObject({
      engine: 'cursor',
      model: 'composer-2.5',
      cwd: tmpDir,
      sandboxMode: 'read-only',
      noSessionPersistence: true,
    });
    // Nor the session's MCP servers: a read-only OpenCode 1 session would refuse to start with them.
    for (const k of [
      'resumeSessionId',
      'autoCompactPercent',
      'maxBudgetUsd',
      'permissionMode',
      'mcpServers',
    ] as const) {
      expect(side.config[k]).toBeUndefined();
    }
    expect(side.sends).toHaveLength(1);
    expect(side.sends[0].message).toMatch(/<user>\nrename foo to bar in util\.ts\n<\/user>/);
    expect(side.sends[0].message).toMatch(/change nothing\.\n\nQuestion: what did you rename\?$/s);
    expect(side.stopped).toBe(1);
    // The session's own conversation is untouched.
    expect(s.sends).toHaveLength(1);
    const rows = readRunLedger({ session: 'a' });
    expect(rows.map((r) => [r.nodeKind, r.costUsd])).toEqual([
      [undefined, 0.1],
      ['aside', 0.4],
    ]);
    expect(mgr.getStatus('a').costUsd).toBeCloseTo(0.5);
  });

  it('holds an ACP agent to plan mode, which cannot be sandboxed', async () => {
    await start((c) => new ScriptedSession(c), 'acp', {
      engine: 'acp',
      acpAgent: { name: 'stub', command: 'stub-acp-agent' },
    });
    await mgr.askAside('acp', 'why?');
    const side = made[made.length - 1];
    expect(side.config.permissionMode).toBe('plan');
    expect(side.config.sandboxMode).toBeUndefined();
  });

  it('stops the throwaway session when it fails, and says so', async () => {
    await start((c) => new ScriptedSession(c), 'f');
    make = (c) => {
      const side = new ScriptedSession(c);
      side.replies.push({ text: 'rate limited', event: { type: 'result', is_error: true } });
      return side;
    };
    await expect(mgr.askAside('f', 'q?')).rejects.toThrow(
      /the side question, on a read-only cursor session of its own, failed: rate limited/,
    );
    expect(made[made.length - 1].stopped).toBe(1);
  });

  it('is refused once the session has spent its budget', async () => {
    const s = await start((c) => new ScriptedSession(c), 'b', { maxBudgetUsd: 0.05 });
    s.costUsd = 0.06;
    await expect(mgr.askAside('b', 'q?')).rejects.toThrow(/budget/i);
    expect(made).toHaveLength(1);
  });

  it("holds the engine's own side question, its commands and its compaction to the spend cap", async () => {
    const own = (await start((c) => new CompactingSession(c), 'capped', { maxBudgetUsd: 0.05 })) as CompactingSession;
    own.costUsd = 0.06;
    await expect(mgr.askAside('capped', 'q?')).rejects.toThrow(/budget/i);
    await expect(mgr.runSessionCommand('capped', 'review')).rejects.toThrow(/budget/i);
    expect(own.commands).toEqual([]);
    await expect(mgr.compactSession('capped')).rejects.toThrow(/budget/i);
    const fresh = await start((c) => new FreshConversationSession(c), 'fresh', { maxBudgetUsd: 0.05 });
    fresh.replies.push({ text: 'hello' });
    await mgr.sendMessage('fresh', 'hi');
    fresh.costUsd = 0.06;
    await expect(mgr.compactSession('fresh')).rejects.toThrow(/budget/i);
  });

  it('holds the workspace for a command that starts a turn, as a send does', async () => {
    const s = (await start((c) => new CompactingSession(c), 'cmd')) as CompactingSession;
    let holders: unknown;
    s.onCommand = () => (holders = mgr.getStatus('cmd').workspace?.holders);
    await mgr.runSessionCommand('cmd', 'review');
    expect(holders).toEqual([expect.objectContaining({ session: 'cmd', kind: 'turn' })]);
  });

  it('does not retry a reply for its schema past the spend cap', async () => {
    const s = await start((c) => new ScriptedSession(c), 'sc', { jsonSchema: SCHEMA, maxBudgetUsd: 0.05 });
    s.replies.push({ text: 'not json' });
    const original = s.send.bind(s);
    s.send = async (m, o) => {
      const r = await original(m, o);
      s.costUsd = 0.06;
      return r;
    };
    const r = await mgr.sendMessage('sc', 'answer');
    expect(s.sends).toHaveLength(1);
    expect(r.structuredOutputError).toMatch(/not retried: .*budget/i);
  });

  it("asks the engine's own when it has one", async () => {
    await start((c) => new CompactingSession(c), 'own');
    expect(await mgr.askAside('own', 'q?')).toEqual({ text: 'own aside: q?' });
    expect(made).toHaveLength(1);
  });
});

// ─── Capabilities ──────────────────────────────────────────────────────────

describe('engine_capabilities of a session', () => {
  it('reads what the live session has, and what clawo fills in', async () => {
    await start((c) => new FreshConversationSession(c), 'fresh');
    const [c] = await mgr.engineCapabilities({ name: 'fresh' });
    expect(c).toMatchObject({
      engine: 'cursor',
      source: 'session',
      session: 'fresh',
      conversation: true,
      commands: 'none',
      aside: 'fallback',
      compact: 'fallback',
      structuredOutput: 'fallback',
      plan: 'fallback',
      rewind: [],
      images: true,
      contextBreakdown: true,
    });
    await start((c) => new CompactingSession(c), 'own');
    const [own] = await mgr.engineCapabilities({ name: 'own' });
    expect(own).toMatchObject({ aside: 'native', compact: 'native', contextBreakdown: false });
    await start((c) => new ScriptedSession(c), 'plain');
    expect((await mgr.engineCapabilities({ name: 'plain' }))[0].compact).toBe('unsupported');
  });
});

// ─── Provenance ────────────────────────────────────────────────────────────

describe('provenance', () => {
  it("records the engine CLI's version and the clawo version on a send's row", async () => {
    resetEngineVersions();
    const bin = path.join(tmpDir, 'fake-cli');
    fs.writeFileSync(bin, '#!/bin/sh\necho "fake-cli 9.8.7 (build 1)"\n', { mode: 0o755 });
    await start((c) => {
      const s = new ScriptedSession(c);
      s.engineBinary = bin;
      return s;
    }, 'v');
    await mgr.sendMessage('v', 'hi');
    const [row] = readRunLedger({ session: 'v' });
    expect(row.engineVersion).toBe('9.8.7');
    expect(row.clawoVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect((await mgr.engineCapabilities({ name: 'v' }))[0].version).toBe('9.8.7');
  });

  it('names the version each turn ran on when the CLI is upgraded under the server', async () => {
    resetEngineVersions();
    const bin = path.join(tmpDir, 'upgraded-cli');
    const install = (body: string) => {
      fs.rmSync(bin, { force: true });
      fs.writeFileSync(bin, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    };
    const open = (name: string, pid?: number) =>
      start((c) => {
        const s = new ScriptedSession(c);
        s.engineBinary = bin;
        if (pid !== undefined) Object.defineProperty(s, 'pid', { value: pid });
        return s;
      }, name);
    const versionOf = async (name: string) => {
      await mgr.sendMessage(name, 'hi');
      return readRunLedger({ session: name }).at(-1)?.engineVersion;
    };
    // A read that failed is not kept: the next session tries again.
    install('exit 3');
    await open('failed');
    expect(await versionOf('failed')).toBeUndefined();
    install('echo 2.1.353');
    await open('per-turn');
    // A pid no process can have.
    await open('long-lived', 2_147_483_647);
    expect(await versionOf('per-turn')).toBe('2.1.353');
    expect(await versionOf('long-lived')).toBe('2.1.353');
    install('echo upgraded 2.1.354');
    expect(await versionOf('per-turn')).toBe('2.1.354');
    expect(await versionOf('long-lived')).toBe('2.1.353');
    expect((await mgr.engineCapabilities({ name: 'long-lived' }))[0].version).toBe('2.1.353');
    await open('after');
    expect(await versionOf('after')).toBe('2.1.354');
  });

  it('leaves the version out when the CLI prints none', async () => {
    resetEngineVersions();
    const bin = path.join(tmpDir, 'silent-cli');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
    await start((c) => {
      const s = new ScriptedSession(c);
      s.engineBinary = bin;
      return s;
    }, 'nv');
    await mgr.sendMessage('nv', 'hi');
    expect(readRunLedger({ session: 'nv' })[0].engineVersion).toBeUndefined();
  });

  it('reads the version out of what each CLI prints', () => {
    expect(parseCliVersion('2.1.332 (Claude Code)')).toBe('2.1.332');
    expect(parseCliVersion('codex-cli 0.172.0')).toBe('0.172.0');
    expect(parseCliVersion('grok 1.0.92 (b06756fd6256) [stable]')).toBe('1.0.92');
    expect(parseCliVersion('2026.11.22-e9042b2')).toBe('2026.11.22-e9042b2');
    expect(parseCliVersion('opencode v2.4.2')).toBe('2.4.2');
    expect(parseCliVersion('usage: tool [options]')).toBeUndefined();
  });
});
