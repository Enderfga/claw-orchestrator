/**
 * A forum's A2A door (src/messaging/a2a-door.ts): a remote A2A client talks to
 * the members of the standing forum as the skills of one agent, through the
 * embedded server, and every message either way is a post on the forum.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as net from 'node:net';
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

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'clawo-a2a-door-'));
// Nothing of this test reaches the real home: the server's token file, the session registry, the ledger.
process.env.HOME = path.join(ROOT, 'home');
fs.mkdirSync(process.env.HOME);
process.env.CLAWO_WF_DIR = path.join(ROOT, 'wf');
process.env.CLAWO_FORUM_SPOOL_ROOT = path.join(ROOT, 'spool');
process.env.CLAWO_A2A_DIR = path.join(ROOT, 'a2a');
process.env.CLAWO_SESSIONS_DIR = path.join(ROOT, 'sessions');
process.env.CLAWO_CONFIG = path.join(ROOT, 'config.json');
const { SessionManager } = await import('../session-manager.js');
const { EmbeddedServer } = await import('../embedded-server.js');
const { forumSnapshot } = await import('../kernel/forum.js');
const { readMembers } = await import('../kernel/forum/members.js');
const { CLAWO_SESSION_EXTENSION: EXT, readSse } = await import('../a2a/protocol.js');
const { A2aClient } = await import('../a2a/client.js');
const { PersistentA2aSession } = await import('../persistent-a2a-session.js');
type SessionManager = InstanceType<typeof SessionManager>;
type EmbeddedServer = InstanceType<typeof EmbeddedServer>;

/** JSON from the wire, read loosely. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Wire = any;

const TOKEN = 'd'.repeat(64);

/** An engine whose busy state and replies the test sets. */
class ScriptedSession extends EventEmitter implements ISession {
  sessionId?: string;
  busy = false;
  turns: string[] = [];
  reply: (message: string) => string = () => 'ok';
  deliverMidTurn = async (): Promise<boolean> => false;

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

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

let mgr: SessionManager;
let engines: Map<string, ScriptedSession>;
let server: EmbeddedServer | undefined;
let port: number;
let forumN = 0;

beforeEach(() => {
  // A standing forum of each test's own.
  process.env.CLAWO_STANDING_FORUM = `fm-agents-door${++forumN}`;
  engines = new Map();
  mgr = new SessionManager({ claudeBin: 'mock-claude', maxConcurrentSessions: 8 });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any)._createSession = (_engine: string, config: SessionConfig): ISession => {
    const s = new ScriptedSession();
    engines.set(config.name, s);
    return s;
  };
});

afterEach(async () => {
  await server?.stop();
  server = undefined;
  await mgr.shutdown();
  delete process.env.OPENCLAW_SERVER_TOKEN;
});

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

async function boot(a2aForums?: string[]): Promise<void> {
  process.env.OPENCLAW_SERVER_TOKEN = TOKEN;
  port = await freePort();
  server = new EmbeddedServer(mgr, port, '127.0.0.1', a2aForums ? { messaging: { a2aForums } } : {});
  await server.start();
}

const forumId = () => mgr.messaging.forumId;
const engine = (name: string) => engines.get(name)!;
const start = (name: string) => mgr.startSession({ name, cwd: os.tmpdir(), engine: 'codex' });
const base = () => `http://127.0.0.1:${port}`;
const DOOR = '/a2a/forums/agents';
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await settle(10);
  return cond();
};

function headers(token: string | null = TOKEN, extra: Record<string, string> = {}) {
  return {
    'Content-Type': 'application/json',
    'A2A-Version': '1.0',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  };
}

let nextId = 1;
async function rpc(
  method: string,
  params: unknown,
  opts: { path?: string; token?: string | null } = {},
): Promise<{ status: number; body: Wire }> {
  const res = await fetch(`${base()}${opts.path ?? DOOR}`, {
    method: 'POST',
    headers: headers(opts.token === undefined ? TOKEN : opts.token),
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

/** A streaming call, its events collected as they come; `done` settles when the stream closes. */
function stream(method: string, params: unknown): { events: Wire[]; done: Promise<void> } {
  const events: Wire[] = [];
  const done = (async () => {
    const res = await fetch(`${base()}${DOOR}`, {
      method: 'POST',
      headers: headers(TOKEN, { Accept: 'text/event-stream' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
    });
    for await (const e of readSse(res.body as unknown as AsyncIterable<Uint8Array>)) {
      events.push(JSON.parse(e.data).result);
    }
  })();
  return { events, done };
}

/** A message to `member`, the context's skill. */
const toMember = (member: string | undefined, text: string, extra: Record<string, unknown> = {}) => ({
  message: {
    messageId: `m-${Math.random()}`,
    role: 'ROLE_USER',
    parts: [{ text }],
    ...(member ? { metadata: { [EXT]: { skill: member } } } : {}),
    ...extra,
  },
});

const messagePosts = () => forumSnapshot(forumId()).posts.filter((p) => p.data?.kind);

describe('a forum door', () => {
  it('a member answers a message: the task completes with its answer, and both are posts on the forum', async () => {
    await start('reviewer');
    engine('reviewer').reply = () => 'Looks good; one nit in parse().';
    await boot();

    const { body } = await rpc('SendMessage', toMember('reviewer', 'please review the parser', { contextId: 'ctx-1' }));
    const task = body.result.task;
    expect(task.status.state).toBe('TASK_STATE_COMPLETED');
    expect(task.artifacts).toEqual([
      { artifactId: 'reply', name: 'reply', parts: [{ text: 'Looks good; one nit in parse().' }] },
    ]);
    expect(task.metadata[EXT]).toMatchObject({ session: 'a2a-ctx-1' });

    // The member was handed it as a message from the context's remote member.
    expect(engine('reviewer').turns[0]).toContain('please review the parser');
    expect(engine('reviewer').turns[0]).toMatch(/<cross-session-message from="a2a-ctx-1" id="p\d+"/);
    const [sent, answer] = messagePosts();
    expect(sent).toMatchObject({
      from: 'a2a-ctx-1',
      direct: ['reviewer'],
      body: 'please review the parser',
      data: { kind: 'message' },
    });
    expect(answer).toMatchObject({ from: 'reviewer', direct: ['a2a-ctx-1'], re: [sent.id], data: { kind: 'reply' } });
    expect(readMembers(forumId())['a2a-ctx-1']).toMatchObject({
      kind: 'remote',
      remote: { door: forumId(), contextId: 'ctx-1' },
    });
    // The answer is recorded handed over to the remote member.
    expect(mgr.messaging.inbox('a2a-ctx-1')).toEqual([]);
    expect(mgr.messaging.inbox('a2a-ctx-1', false)).toEqual([expect.objectContaining({ id: answer.id, read: true })]);

    // The context keeps its member: a later message names no skill.
    engine('reviewer').reply = () => 'Fixed now.';
    const again = await rpc('SendMessage', toMember(undefined, 'and now?', { contextId: 'ctx-1' }));
    expect(again.body.result.task.artifacts[0].parts[0].text).toBe('Fixed now.');
    expect(engine('reviewer').turns).toHaveLength(2);
  });

  it('streams the answer to SendStreamingMessage', async () => {
    await start('reviewer');
    engine('reviewer').reply = () => 'streamed answer';
    await boot();

    const s = stream('SendStreamingMessage', toMember('reviewer', 'hello'));
    await s.done;
    const text = s.events
      .filter((e) => e.artifactUpdate)
      .map((e) => e.artifactUpdate.artifact.parts[0].text)
      .join('');
    expect(text).toBe('streamed answer');
    expect(s.events[0].task).toBeDefined();
    expect(s.events.at(-1).statusUpdate.status.state).toBe('TASK_STATE_COMPLETED');
  });

  it('cancel stops waiting; the message stays on the forum for the member', async () => {
    await start('reviewer');
    // Busy with no way in mid-turn: the message waits for it.
    engine('reviewer').busy = true;
    await boot();

    const { body } = await rpc('SendMessage', {
      ...toMember('reviewer', 'when you can', { contextId: 'ctx-c' }),
      configuration: { returnImmediately: true },
    });
    const id = body.result.task.id;
    expect(await until(() => messagePosts().length === 1)).toBe(true);
    const cancelled = await rpc('CancelTask', { id });
    expect(cancelled.body.result.status.state).toBe('TASK_STATE_CANCELED');
    expect(engine('reviewer').turns).toHaveLength(0);
    expect(mgr.sessionInbox('reviewer').map((m) => m.text)).toEqual(['when you can']);

    // Answered later, the answer waits for the context's next task, and comes into it as a status.
    engine('reviewer').busy = false;
    engine('reviewer').reply = () => 'late answer';
    expect(await mgr.sessionDeliverInbox('reviewer')).toBe(1);
    expect(await until(() => mgr.messaging.inbox('a2a-ctx-c').length === 1)).toBe(true);
    engine('reviewer').reply = () => 'second answer';
    const s = stream('SendStreamingMessage', toMember(undefined, 'next', { contextId: 'ctx-c' }));
    await s.done;
    const statuses = s.events.filter((e) => e.statusUpdate?.status.message);
    expect(statuses.map((e) => e.statusUpdate.status.message.parts[0].text)).toContain('late answer');
    expect(s.events.at(-1).statusUpdate.status.state).toBe('TASK_STATE_COMPLETED');
    expect(
      s.events
        .filter((e) => e.artifactUpdate)
        .map((e) => e.artifactUpdate.artifact.parts[0].text)
        .join(''),
    ).toBe('second answer');
  });

  it('a context long unused leaves the forum, and is back with its next message', async () => {
    const before = process.env.CLAWO_MESSAGE_EXPIRE_HOURS;
    // 720 ms.
    process.env.CLAWO_MESSAGE_EXPIRE_HOURS = '0.0002';
    const { Messaging } = await import('../messaging/index.js');
    const old = mgr.messaging;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (mgr as any)._messaging = new Messaging();
    old.close();
    try {
      await start('reviewer');
      await boot();
      const say = async (skill: string | undefined, contextId: string) =>
        (await rpc('SendMessage', toMember(skill, 'hi', { contextId }))).body.result.task.status.state;
      expect(await say('reviewer', 'once')).toBe('TASK_STATE_COMPLETED');
      // No other context starts meanwhile: the door lets it go by itself.
      await until(() => !readMembers(forumId())['a2a-once']?.host);
      await settle(800);
      const beat = new Messaging({ forumId: forumId() });
      beat.startTtyDelivery();
      beat.close();
      expect(Object.keys(readMembers(forumId())).sort()).toEqual(['reviewer']);
      expect(await say(undefined, 'once')).toBe('TASK_STATE_COMPLETED');
      expect(readMembers(forumId())['a2a-once']).toBeDefined();
    } finally {
      if (before === undefined) delete process.env.CLAWO_MESSAGE_EXPIRE_HOURS;
      else process.env.CLAWO_MESSAGE_EXPIRE_HOURS = before;
    }
  });

  it('a post to the remote member that is not the answer arrives as a status update', async () => {
    await start('reviewer');
    await start('lead');
    engine('reviewer').busy = true;
    await boot();

    const s = stream('SendStreamingMessage', toMember('reviewer', 'review please', { contextId: 'ctx-s' }));
    const working = () => s.events.some((e) => e.statusUpdate?.status.state === 'TASK_STATE_WORKING');
    expect(await until(working)).toBe(true);
    expect(await until(() => messagePosts().length === 1)).toBe(true);
    expect(await mgr.sessionSendTo('lead', 'a2a-ctx-s', 'FYI: CI is red on main')).toEqual({
      delivered: true,
      queued: false,
    });
    const fyi = () => s.events.find((e) => e.statusUpdate?.status.message?.parts[0].text?.includes('CI is red'));
    expect(await until(() => !!fyi())).toBe(true);
    expect(fyi().statusUpdate.status).toMatchObject({
      state: 'TASK_STATE_WORKING',
      message: {
        role: 'ROLE_AGENT',
        parts: [{ text: 'lead: FYI: CI is red on main' }],
        metadata: { [EXT]: { post: { from: 'lead', kind: 'message' } } },
      },
    });

    engine('reviewer').busy = false;
    await mgr.sessionDeliverInbox('reviewer');
    await s.done;
    expect(s.events.at(-1).statusUpdate.status.state).toBe('TASK_STATE_COMPLETED');
    expect(mgr.messaging.inbox('a2a-ctx-s')).toEqual([]);
  });

  it("a member's question puts the task in INPUT_REQUIRED, and a message naming the task answers it", async () => {
    await start('reviewer');
    engine('reviewer').reply = (msg) =>
      msg.includes('feature/x')
        ? 'Reviewed feature/x: fine.'
        : '<new-forum-post to="a2a-ctx-q" title="Which branch?">Which branch is it on?</new-forum-post>';
    await boot();

    // A blocking SendMessage answers when the task waits on its client.
    const first = await rpc('SendMessage', toMember('reviewer', 'review my change', { contextId: 'ctx-q' }));
    const task = first.body.result.task;
    expect(task.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
    expect(task.status.message.parts[0].text).toContain('Which branch is it on?');
    const question = task.status.message.metadata[EXT].post;
    expect(question).toMatchObject({ from: 'reviewer', kind: 'message' });

    const second = await rpc('SendMessage', {
      message: {
        messageId: 'm-answer',
        role: 'ROLE_USER',
        taskId: task.id,
        contextId: 'ctx-q',
        parts: [{ text: 'feature/x' }],
      },
    });
    expect(second.body.result.task.status.state).toBe('TASK_STATE_COMPLETED');
    expect(second.body.result.task.artifacts[0].parts[0].text).toBe('Reviewed feature/x: fine.');
    const [sent, , followUp] = messagePosts();
    expect(followUp).toMatchObject({
      from: 'a2a-ctx-q',
      direct: ['reviewer'],
      body: 'feature/x',
      re: [sent.id, question.id],
      data: { kind: 'message' },
    });
  });

  it('the card lists the live members as skills: in the extended card, and to a request with the token', async () => {
    await start('reviewer');
    await start('lead');
    await boot();
    // A context's remote member is on the forum, and is not a skill.
    await rpc('SendMessage', toMember('reviewer', 'hi', { contextId: 'ctx-k' }));
    expect(readMembers(forumId())['a2a-ctx-k']).toBeDefined();

    const ids = (card: Wire) => card.skills.map((s: { id: string }) => s.id).sort();
    const cardUrl = `${base()}${DOOR}/agent-card.json`;
    const pub = await (await fetch(cardUrl)).json();
    expect(ids(pub)).toEqual(['members']);
    expect(pub.supportedInterfaces).toEqual([
      { url: `${base()}/a2a/forums/${forumId()}`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
    ]);
    expect(pub.securitySchemes.bearer.httpAuthSecurityScheme.scheme).toBe('Bearer');
    expect(pub.defaultInputModes).toEqual(['text/plain', 'application/json']);

    const withToken = await fetch(cardUrl, { headers: { Authorization: `Bearer ${TOKEN}` } });
    expect(withToken.headers.get('cache-control')).toBe('private, no-store');
    expect(ids(await withToken.json())).toEqual(['lead', 'reviewer']);
    expect(ids((await rpc('GetExtendedAgentCard', {})).body.result)).toEqual(['lead', 'reviewer']);

    // clawo's own A2A client, given the door's URL, finds its card and the members.
    const client = await A2aClient.connect(
      { name: 'door', url: `${base()}${DOOR}`, tokenEnv: 'DOOR_TOKEN' },
      { env: { DOOR_TOKEN: TOKEN } },
    );
    expect(ids(client.card)).toEqual(['lead', 'reviewer']);

    // A member that left is no skill.
    await mgr.stopSession('lead');
    expect(ids((await rpc('GetExtendedAgentCard', {})).body.result)).toEqual(['reviewer']);
  });

  it('refuses a context that names no member, an unknown one, session fields and images', async () => {
    await start('reviewer');
    await boot();
    const none = await rpc('SendMessage', toMember(undefined, 'hi'));
    expect(none.body.error).toMatchObject({ code: -32602 });
    expect(none.body.error.message).toMatch(/name the member .*reviewer/);
    const unknown = await rpc('SendMessage', toMember('ghost', 'hi'));
    expect(unknown.body.error.message).toMatch(/no member "ghost"/);
    const field = await rpc('SendMessage', {
      message: { ...toMember('reviewer', 'hi').message, metadata: { [EXT]: { skill: 'reviewer', cwd: '/tmp' } } },
    });
    expect(field.body.error.message).toMatch(/"cwd" is not a field of this agent's session extension/);
    const image = await rpc('SendMessage', {
      message: { ...toMember('reviewer', 'hi').message, parts: [{ raw: 'iVBORw0KGgo=', mediaType: 'image/png' }] },
    });
    expect(image.body.error.code).toBe(-32005);
    expect(messagePosts()).toEqual([]);
  });

  it('is served only for a forum on the allowlist, and its JSON-RPC endpoint is behind the token', async () => {
    await start('reviewer');
    await boot();
    expect((await rpc('GetTask', { id: 'x' }, { token: null })).status).toBe(401);
    expect((await rpc('GetTask', { id: 'x' })).body.error.code).toBe(-32001);
    // The standing forum by its own id is the same door.
    expect((await rpc('GetTask', { id: 'x' }, { path: `/a2a/forums/${forumId()}` })).body.error.code).toBe(-32001);
    expect((await rpc('GetTask', { id: 'x' }, { path: '/a2a/forums/fm-other' })).status).toBe(404);
    expect((await fetch(`${base()}/a2a/forums/fm-other/agent-card.json`)).status).toBe(404);
    await server!.stop();

    await boot([]);
    expect((await rpc('GetTask', { id: 'x' })).status).toBe(404);
    expect((await fetch(`${base()}${DOOR}/agent-card.json`)).status).toBe(404);
    // /a2a itself is not a door.
    expect((await rpc('GetTask', { id: 'x' }, { path: '/a2a' })).body.error.code).toBe(-32001);
  });

  it("clawo's a2a engine talks to a member through the door, a question and its answer included", async () => {
    await start('reviewer');
    // The remote member's name is in the envelope of what the member is handed.
    engine('reviewer').reply = (msg) => {
      const from = /from="(a2a-[^"]+)"/.exec(msg)?.[1];
      return msg.includes('feature/x')
        ? 'Reviewed feature/x: fine.'
        : `<new-forum-post to="${from}" title="Which branch?">Which branch is it on?</new-forum-post>`;
    };
    await boot();
    process.env.DOOR_TOKEN = TOKEN;
    const remote = new PersistentA2aSession({
      name: 'remote',
      cwd: os.tmpdir(),
      a2aAgent: { name: 'door', url: `${base()}${DOOR}`, tokenEnv: 'DOOR_TOKEN', skill: 'reviewer' },
    } as SessionConfig);
    try {
      await remote.start();
      const asked = (await remote.send('review my change', { waitForComplete: true })) as TurnResult;
      expect(asked.text).toContain('Which branch is it on?');
      expect(asked.event).toMatchObject({ stop_reason: 'input_required' });
      const answered = (await remote.send('feature/x', { waitForComplete: true })) as TurnResult;
      expect(answered.text).toBe('Reviewed feature/x: fine.');
      expect(answered.event).toMatchObject({ is_error: false, task_state: 'TASK_STATE_COMPLETED' });
    } finally {
      remote.stop();
      delete process.env.DOOR_TOKEN;
    }
  });
});
