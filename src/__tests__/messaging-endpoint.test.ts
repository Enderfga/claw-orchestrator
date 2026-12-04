/**
 * A session's endpoint for messaging (`msg/…`, `hook/claim`), the member MCP server a session with
 * `messaging: { tools: true }` gets, and what its engine processes are told of it (`CLAWO_MEMBER_*`).
 */

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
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

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'clawo-messaging-endpoint-'));
process.env.CLAWO_WF_DIR = path.join(ROOT, 'wf');
process.env.CLAWO_FORUM_SPOOL_ROOT = path.join(ROOT, 'spool');
const { SessionManager } = await import('../session-manager.js');
const { runWithSessionEnv, spawnEngine } = await import('../engine-spawn.js');
type SessionManager = InstanceType<typeof SessionManager>;

/** An engine whose busy state, mid-turn input and replies the test sets. */
class ScriptedSession extends EventEmitter implements ISession {
  sessionId?: string;
  busy = false;
  ready = true;
  /** Turns started on it (sends), in order. */
  turns: string[] = [];
  /** Text handed to the turn in flight. */
  midTurn: string[] = [];
  /** Set to give the engine a way in mid-turn. */
  takesMidTurn = false;
  /** The reply to a turn; default `ok`. */
  reply: (message: string) => string = () => 'ok';
  deliverMidTurn?: (text: string) => Promise<boolean>;

  constructor() {
    super();
    this.deliverMidTurn = async (text: string) => {
      if (!this.takesMidTurn || !this.busy) return false;
      this.midTurn.push(text);
      return true;
    };
  }

  get isReady() {
    return this.ready;
  }
  get isPaused() {
    return false;
  }
  get isBusy() {
    return this.busy;
  }
  async start(): Promise<this> {
    this.sessionId = `s-${Math.random().toString(36).slice(2, 8)}`;
    return this;
  }
  stop(): void {}
  pause(): void {}
  resume(): void {}
  async send(
    message: string | unknown[],
    options?: SessionSendOptions,
  ): Promise<TurnResult | { requestId: number; sent: boolean }> {
    const text = String(message);
    this.turns.push(text);
    if (options?.waitForComplete === false) return { requestId: 1, sent: true };
    return { text: this.reply(text), event: { type: 'result', result: 'done' } };
  }
  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    return {
      turns: this.turns.length,
      turnsSucceeded: this.turns.length,
      toolCalls: 0,
      toolErrors: 0,
      tokensIn: 0,
      tokensOut: 0,
      cachedTokens: 0,
      costUsd: 0,
      isReady: true,
      startTime: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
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
  async compact(): Promise<{ requestId: number; sent: boolean }> {
    return { requestId: 0, sent: true };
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
let engines: Map<string, ScriptedSession>;
let configs: Map<string, SessionConfig>;
let forumN = 0;

beforeEach(() => {
  process.env.CLAWO_STANDING_FORUM = `fm-agents-e${++forumN}`;
  engines = new Map();
  configs = new Map();
  mgr = new SessionManager({ claudeBin: 'mock-claude', maxConcurrentSessions: 8 });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any)._createSession = (_engine: string, config: SessionConfig): ISession => {
    const s = new ScriptedSession();
    engines.set(config.name, s);
    configs.set(config.name, config);
    return s;
  };
});

afterEach(async () => {
  await mgr.shutdown();
});

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const engine = (name: string): ScriptedSession => engines.get(name)!;
const start = (name: string, extra: Partial<SessionConfig> = {}) =>
  mgr.startSession({ name, cwd: os.tmpdir(), engine: 'claude', ...extra });
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

/** The member variables the session's engine processes get. */
const memberEnv = (name: string): Record<string, string> =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).sessions.get(name).memberEnv;

async function call(name: string, route: string, args: Record<string, unknown> = {}, token?: string) {
  const env = memberEnv(name);
  const resp = await fetch(`${env.CLAWO_MEMBER_URL}/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token ?? env.CLAWO_MEMBER_TOKEN}` },
    body: JSON.stringify(args),
  });
  return { status: resp.status, body: (await resp.json()) as Record<string, unknown> };
}

describe('a session’s endpoint', () => {
  it('sends, answers, lists and reads for the session its token names, and for no other', async () => {
    await start('a');
    await start('b');
    expect(memberEnv('a')).toMatchObject({
      CLAWO_MEMBER_NAME: 'a',
      CLAWO_MEMBER_FORUM: process.env.CLAWO_STANDING_FORUM,
      CLAWO_MEMBER_URL: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
      CLAWO_MEMBER_TOKEN: expect.stringMatching(/^[0-9a-f]{64}$/),
    });

    const sent = await call('a', 'msg/send', { to: 'b', text: 'ping', summary: 'p' });
    expect(sent.body).toMatchObject({ ok: true, delivered: ['b'], queued: [] });
    expect(engine('b').turns[0]).toContain('ping');

    const who = await call('a', 'msg/who');
    expect(who.body.you).toBe('a');
    expect((who.body.members as Array<{ name: string }>).map((m) => m.name).sort()).toEqual(['a', 'b']);

    const inbox = await call('a', 'msg/inbox', { all: true });
    // b's turn was started for a's message and answered with its text.
    expect(inbox.body.messages).toEqual([expect.objectContaining({ from: 'b', kind: 'reply' })]);
    const id = (inbox.body.messages as Array<{ id: string }>)[0].id;
    expect((await call('a', 'msg/read', { id })).body).toMatchObject({ ok: true, message: { id, from: 'b' } });
    // b's message to a is not b's to read as if sent to it, nor anyone's with a wrong token.
    expect((await call('b', 'msg/reply', { id, text: 'x' })).body).toMatchObject({ ok: false });
    expect((await call('a', 'msg/who', {}, 'f'.repeat(64))).status).toBe(401);
    expect((await call('a', 'msg/send', { to: 'nobody', text: 'x' })).body).toMatchObject({
      ok: false,
      error: expect.stringContaining("nobody named 'nobody'"),
    });
  });

  it('hands a busy session’s hook what waits for it, once, recorded as handed by the hook', async () => {
    await start('a');
    await start('b');
    engine('b').busy = true;
    await call('a', 'msg/send', { to: 'b', text: 'mid-turn news' });
    const claimed = await call('b', 'hook/claim');
    expect(claimed.body.text).toContain('mid-turn news');
    expect((await call('b', 'hook/claim')).body.text).toBeUndefined();
    engine('b').busy = false;
    mgr.messaging.delivery.kick();
    await settle(80);
    // Handed over by the hook: no turn carries it again.
    expect(engine('b').turns.join('\n')).not.toContain('mid-turn news');
  });

  it('hands an idle session’s hook nothing: it gets its messages with a turn', async () => {
    await start('a');
    await start('b');
    expect((await call('b', 'hook/claim')).body).toEqual({ ok: true });
  });
});

describe('the messaging tools of a session', () => {
  it('come as an MCP server of the session’s own when it asks for them, and stay off its config', async () => {
    await start('a', { messaging: { tools: true } });
    const server = configs.get('a')?.mcpServers?.['clawo-member'] as { args: string[]; env: Record<string, string> };
    expect(server.args.at(-1)).toMatch(/bin[\\/]member-mcp\.(js|ts)$/);
    expect(server.env).toMatchObject({
      CLAWO_MEMBER_TOOLS: '1',
      CLAWO_MEMBER_TOKEN: memberEnv('a').CLAWO_MEMBER_TOKEN,
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((mgr as any).sessions.get('a').config.mcpServers?.['clawo-member']).toBeUndefined();
  });

  it('are not there by default, and a session with messaging false is on no forum', async () => {
    await start('a');
    await start('quiet', { messaging: false });
    expect(configs.get('a')?.mcpServers?.['clawo-member']).toBeUndefined();
    expect(mgr.messaging.isMember('quiet')).toBe(false);
    expect(memberEnv('quiet')).toBeUndefined();
  });
});

describe('what an engine process is told', () => {
  it('its session’s member variables, never ones it inherited, and that it is headless', async () => {
    const before = process.env.CLAWO_MEMBER_TOKEN;
    process.env.CLAWO_MEMBER_TOKEN = 'inherited-from-elsewhere';
    try {
      const run = (env?: Record<string, string>) =>
        new Promise<Record<string, string>>((resolve, reject) => {
          runWithSessionEnv(env, () => {
            const child = spawnEngine(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], {
              stdio: ['ignore', 'pipe', 'inherit'],
            });
            let out = '';
            child.stdout!.on('data', (d) => (out += d));
            child.on('close', () => resolve(JSON.parse(out)));
            child.on('error', reject);
          });
        });
      const given = await run({ CLAWO_MEMBER_NAME: 'a', CLAWO_MEMBER_TOKEN: 't' });
      expect(given).toMatchObject({ CLAWO_MEMBER_NAME: 'a', CLAWO_MEMBER_TOKEN: 't', CLAWO_HEADLESS: '1' });
      const none = await run(undefined);
      expect(none.CLAWO_MEMBER_TOKEN).toBeUndefined();
      expect(none.CLAWO_HEADLESS).toBe('1');
    } finally {
      if (before === undefined) delete process.env.CLAWO_MEMBER_TOKEN;
      else process.env.CLAWO_MEMBER_TOKEN = before;
    }
  });
});
