/**
 * Peers (src/messaging/peers.ts): the clawo of another person, linked to this one.
 * A peer's token opens the forum door and nothing else, shows only the members
 * published to it, and names its agents under its own prefix; two servers linked
 * both ways carry a message, an answer and a question across.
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

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'clawo-peers-'));
process.env.HOME = path.join(ROOT, 'home');
fs.mkdirSync(process.env.HOME);
process.env.CLAWO_WF_DIR = path.join(ROOT, 'wf');
process.env.CLAWO_FORUM_SPOOL_ROOT = path.join(ROOT, 'spool');
process.env.CLAWO_A2A_DIR = path.join(ROOT, 'a2a');
process.env.CLAWO_SESSIONS_DIR = path.join(ROOT, 'sessions');
process.env.CLAWO_CONFIG = path.join(ROOT, 'config.json');
process.env.CLAWO_PEERS_FILE = path.join(ROOT, 'unused-peers.json');
const { SessionManager } = await import('../session-manager.js');
const { EmbeddedServer } = await import('../embedded-server.js');
const { Messaging } = await import('../messaging/index.js');
const { forumSnapshot } = await import('../kernel/forum.js');
const { readMembers, upsertMember } = await import('../kernel/forum/members.js');
const { forumRuntimeEvents } = await import('../kernel/forum/store.js');
const { CLAWO_SESSION_EXTENSION: EXT } = await import('../a2a/protocol.js');
const { WakePolicy } = await import('../messaging/policy.js');
const { renderMessages, postMessage, ensureStandingForum, textOf } = await import('../messaging/standing.js');
const { addStandaloneMember } = await import('../kernel/forum/store.js');
const peers = await import('../messaging/peers.js');
const { PeerStore, checkTransport, hashToken, peerFailure } = peers;
type SessionManager = InstanceType<typeof SessionManager>;
type EmbeddedServer = InstanceType<typeof EmbeddedServer>;
type PeerStore = InstanceType<typeof PeerStore>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Wire = any;

const TOKEN = 'e'.repeat(64);

class ScriptedSession extends EventEmitter implements ISession {
  sessionId?: string;
  busy = false;
  turns: string[] = [];
  reply: (message: string) => string = () => 'ok';
  /** A turn waits for this before it answers. */
  gate?: Promise<void>;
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
    if (this.gate) await this.gate;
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

/** One person's clawo: a manager on a forum of its own, its peer store, its server. */
interface Side {
  label: string;
  mgr: SessionManager;
  store: PeerStore;
  engines: Map<string, ScriptedSession>;
  server?: EmbeddedServer;
  port: number;
  url: string;
}

let n = 0;
const sides: Side[] = [];

async function side(
  label: string,
  peerFetch?: (url: string, init: RequestInit) => Promise<Response>,
  peerTiming?: { pollMs?: number; sendTimeoutMs?: number },
): Promise<Side> {
  const k = ++n;
  const store = new PeerStore(path.join(ROOT, `${label}${k}`, 'peers.json'));
  const engines = new Map<string, ScriptedSession>();
  const mgr = new SessionManager({ claudeBin: 'mock-claude', maxConcurrentSessions: 8 });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const raw = mgr as any;
  raw._createSession = (_engine: string, config: SessionConfig): ISession => {
    const s = new ScriptedSession();
    engines.set(config.name, s);
    return s;
  };
  raw._messaging.close();
  const messaging = new Messaging({
    forumId: `fm-agents-${label}${k}`,
    peers: store,
    ...(peerFetch ? { peerFetch } : {}),
    ...(peerTiming ? { peerTiming } : {}),
  });
  messaging.startTtyDelivery();
  raw._messaging = messaging;
  const port = await freePort();
  const s: Side = { label, mgr, store, engines, port, url: `http://127.0.0.1:${port}/a2a/forums/agents` };
  sides.push(s);
  return s;
}

async function boot(s: Side): Promise<void> {
  process.env.OPENCLAW_SERVER_TOKEN = TOKEN;
  s.server = new EmbeddedServer(s.mgr, s.port, '127.0.0.1');
  await s.server.start();
}

const startSession = (s: Side, name: string) => s.mgr.startSession({ name, cwd: os.tmpdir(), engine: 'codex' });
const posts = (s: Side) => forumSnapshot(s.mgr.messaging.forumId).posts.filter((p) => p.data?.kind);
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await settle(10);
  return cond();
};

let nextId = 1;
async function rpc(s: Side, method: string, params: unknown, token: string | null, p = '/a2a/forums/agents') {
  const res = await fetch(`http://127.0.0.1:${s.port}${p}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'A2A-Version': '1.0',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  });
  const text = await res.text();
  let body: Wire;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, text };
}

const toMember = (member: string | undefined, text: string, ext: Record<string, unknown> = {}, extra = {}) => ({
  message: {
    messageId: `m-${Math.random()}`,
    role: 'ROLE_USER',
    parts: [{ text }],
    ...(member ? { metadata: { [EXT]: { skill: member, ...ext } } } : {}),
    ...extra,
  },
});

beforeEach(() => {
  process.env.CLAWO_STANDING_FORUM = `fm-agents-peers-default${++n}`;
});

afterEach(async () => {
  for (const s of sides.splice(0)) {
    await s.server?.stop();
    await s.mgr.shutdown();
  }
  delete process.env.OPENCLAW_SERVER_TOKEN;
});

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

// ─── Store ──────────────────────────────────────────────────────────────────

describe('the peer store', () => {
  it('keeps only the hash of an inbound token, in an owner-only file, and rotates it on a new invite', () => {
    const store = new PeerStore(path.join(ROOT, 'store1', 'peers.json'));
    const { token } = store.invite('henry', { publish: ['reviewer'] });
    expect(token).toMatch(/^clawo-peer-[A-Za-z0-9_-]{43}$/);
    const raw = fs.readFileSync(store.file, 'utf8');
    expect(raw).not.toContain(token);
    expect(raw).toContain(hashToken(token));
    expect(fs.statSync(store.file).mode & 0o777).toBe(0o600);
    expect(store.authenticate(`Bearer ${token}`)?.peer.name).toBe('henry');

    const second = store.invite('henry');
    expect(store.authenticate(`Bearer ${token}`)).toBeUndefined();
    expect(store.authenticate(`Bearer ${second.token}`)?.peer.name).toBe('henry');
    // A rotation keeps what was published.
    expect(store.get('henry')?.inbound?.publish).toEqual(['reviewer']);
  });

  it('refuses a revoked, an expired, a wrong or a malformed token alike', () => {
    const store = new PeerStore(path.join(ROOT, 'store2', 'peers.json'));
    const { token } = store.invite('henry', { expiresInMs: 60_000 });
    expect(store.authenticate(`Bearer ${token}`)).toBeDefined();
    expect(store.authenticate(`Bearer ${token}`, Date.now() + 61_000)).toBeUndefined();
    expect(store.authenticate(`Bearer ${token}x`)).toBeUndefined();
    expect(store.authenticate(token)).toBeUndefined();
    expect(store.authenticate(undefined)).toBeUndefined();
    store.revoke('henry');
    expect(store.authenticate(`Bearer ${token}`)).toBeUndefined();
  });

  it('keeps an outbound token in an owner-only file, never in peers.json', () => {
    const store = new PeerStore(path.join(ROOT, 'store3', 'peers.json'));
    store.add('henry', 'http://100.101.102.103:18796/a2a/forums/agents', { value: 'clawo-peer-secret\n' });
    expect(fs.readFileSync(store.file, 'utf8')).not.toContain('clawo-peer-secret');
    const file = store.get('henry')!.outbound!.tokenFile!;
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(store.outboundToken('henry')).toBe('clawo-peer-secret');
    store.remove('henry');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('takes a peer name of lowercase letters, digits and dashes only', () => {
    const store = new PeerStore(path.join(ROOT, 'store4', 'peers.json'));
    for (const bad of ['Henry', 'a.b', '-x', '', 'x'.repeat(33)]) expect(() => store.invite(bad)).toThrow();
  });

  it('counts messages against the hourly rate and the size', () => {
    const store = new PeerStore(path.join(ROOT, 'store5', 'peers.json'));
    const { link } = store.invite('henry', { ratePerHour: 2, maxBytes: 10 });
    store.admit('henry', link, 'a');
    store.admit('henry', link, 'b');
    expect(() => store.admit('henry', link, 'c')).toThrow(/rate limit: 2 messages an hour/);
    expect(() => store.admit('henry', link, 'c', Date.now() + 3_600_001)).not.toThrow();
    expect(() => store.admit('henry', link, 'x'.repeat(11), Date.now() + 7_200_000)).toThrow(/too large/);
  });
});

describe('the transport rule', () => {
  it('takes HTTPS anywhere and plain HTTP only on this machine or a private overlay', () => {
    for (const ok of [
      'https://example.com/a2a/forums/agents',
      'http://127.0.0.1:18796/a2a/forums/agents',
      'http://localhost:1/x',
      'http://100.90.80.70:18796/x',
      'http://100.64.0.1/x',
      'http://100.127.255.255/x',
      'http://10.1.2.3/x',
      'http://172.16.0.1/x',
      'http://192.168.1.2/x',
      'http://[fd7a:115c:a1e0::1]:1/x',
      'http://[::1]/x',
    ]) {
      expect(() => checkTransport(ok), ok).not.toThrow();
    }
    for (const bad of [
      'http://example.com/x',
      'http://8.8.8.8/x',
      'http://100.128.0.1/x',
      'http://100.63.255.255/x',
      'http://172.32.0.1/x',
      'http://[2001:db8::1]/x',
      'ftp://10.0.0.1/x',
      'https://user:pw@example.com/x',
      'not a url',
    ]) {
      expect(() => checkTransport(bad), bad).toThrow();
    }
    const store = new PeerStore(path.join(ROOT, 'store6', 'peers.json'));
    expect(() => store.add('henry', 'http://example.com/a2a/forums/agents', { value: 't' })).toThrow(/HTTPS/);
    expect(store.get('henry')).toBeUndefined();
  });

  it('is checked again on every send', async () => {
    const called: string[] = [];
    const a = await side('t', async (url) => {
      called.push(url);
      throw new Error('unreachable');
    });
    a.store.add('henry', 'http://127.0.0.1:1/a2a/forums/agents', { value: 'clawo-peer-x' });
    // Changed on disk past the check `add` made.
    const raw = JSON.parse(fs.readFileSync(a.store.file, 'utf8'));
    raw.peers.henry.outbound.url = 'http://203.0.113.7/a2a/forums/agents';
    fs.writeFileSync(a.store.file, JSON.stringify(raw));
    await startSession(a, 'writer');
    const sent = a.mgr.messaging.send({ from: 'writer', to: ['henry.reviewer'], text: 'hi' }).post;
    expect(await until(() => posts(a).some((p) => p.data?.kind === 'notice' && p.re.includes(sent.id)))).toBe(true);
    const notice = posts(a).find((p) => p.data?.kind === 'notice' && p.re.includes(sent.id))!;
    expect(notice.direct).toEqual(['writer']);
    expect(textOf(notice)).not.toContain('clawo-peer-x');
    expect(textOf(notice)).toBe("henry's address is neither HTTPS nor a private network");
    // Nothing went out, the token least of all.
    expect(called).toEqual([]);
  });
});

// ─── The door behind a peer's token ────────────────────────────────────────

describe("a peer's token on the door", () => {
  async function bobWithAlice(publish: string[] | '*' = ['reviewer'], opts = {}) {
    const bob = await side('bob');
    await startSession(bob, 'reviewer');
    await startSession(bob, 'secret-lead');
    const { token } = bob.store.invite('alice', { publish, ...opts });
    await boot(bob);
    return { bob, token };
  }

  it('opens the door and nothing else', async () => {
    const { bob, token } = await bobWithAlice();
    const ok = await rpc(bob, 'GetTask', { id: 'x' }, token);
    expect(ok.status).toBe(200);
    expect(ok.body.error.code).toBe(-32001);
    // The owner's tasks on the same door are not the peer's to read.
    const own = await rpc(bob, 'SendMessage', toMember('reviewer', 'mine'), TOKEN);
    const ownId = own.body.result.task.id;
    expect((await rpc(bob, 'GetTask', { id: ownId }, TOKEN)).body.result.id).toBe(ownId);
    expect((await rpc(bob, 'GetTask', { id: ownId }, token)).body.error.code).toBe(-32001);
    // Any other route, the engines' own A2A agent included, is closed to it.
    for (const p of ['/session/list', '/a2a', '/tool', '/runs', '/a2a/forums/agents/x']) {
      const res = await fetch(`http://127.0.0.1:${bob.port}${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: '{}',
      });
      expect(res.status, p).toBe(401);
    }
    // Read on any path but the door's, a peer's token is no one's.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const server = bob.server as any;
    expect(server.doorPeer('/a2a/forums/agents', `Bearer ${token}`)?.peer.name).toBe('alice');
    for (const p of ['/session/list', '/a2a', '/tool'])
      expect(server.doorPeer(p, `Bearer ${token}`), p).toBeUndefined();
    const list = await fetch(`http://127.0.0.1:${bob.port}/session/list`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(list.status).toBe(401);
    // On the door's own path, only its JSON-RPC POST.
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const res = await fetch(`http://127.0.0.1:${bob.port}/a2a/forums/agents`, {
        method,
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status, method).toBe(401);
    }
    // Not as a query parameter or cookie either, even on the door.
    const q = await fetch(`http://127.0.0.1:${bob.port}/a2a/forums/agents?token=${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: 'x' } }),
    });
    expect(q.status).toBe(401);
  });

  it('shows and reaches only the published members; unpublished and missing answer alike', async () => {
    const { bob, token } = await bobWithAlice();
    const ids = (card: Wire) => card.skills.map((s: { id: string }) => s.id).sort();
    expect(ids((await rpc(bob, 'GetExtendedAgentCard', {}, token)).body.result)).toEqual(['reviewer']);
    const card = await fetch(`http://127.0.0.1:${bob.port}/a2a/forums/agents/agent-card.json`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(ids(await card.json())).toEqual(['reviewer']);
    // The owner still sees everyone.
    expect(ids((await rpc(bob, 'GetExtendedAgentCard', {}, TOKEN)).body.result)).toEqual(['reviewer', 'secret-lead']);

    const hidden = await rpc(bob, 'SendMessage', toMember('secret-lead', 'hi'), token);
    const missing = await rpc(bob, 'SendMessage', toMember('nobody-here', 'hi'), token);
    expect(hidden.body.error.code).toBe(missing.body.error.code);
    expect(hidden.body.error.message.replace('secret-lead', 'X')).toBe(
      missing.body.error.message.replace('nobody-here', 'X'),
    );
    expect(hidden.text).not.toContain('reviewer');
    expect(missing.text).not.toContain('secret-lead');
    const none = await rpc(bob, 'SendMessage', toMember(undefined, 'hi'), token);
    expect(none.text).not.toContain('secret-lead');
    expect(posts(bob)).toEqual([]);
  });

  it('a published name another process holds is not this process’s own session of that name', async () => {
    const s = await side('owner');
    const forumId = s.mgr.messaging.forumId;
    ensureStandingForum(forumId);
    // Another process (this test's parent, alive) holds the published 'pub'.
    upsertMember(forumId, { name: 'pub', kind: 'session', host: { pid: process.ppid }, session: { session: 'pub' } });
    const { token } = s.store.invite('henry', { publish: ['pub'] });
    await boot(s);
    const send = (text: string, contextId: string) =>
      rpc(
        s,
        'SendMessage',
        { ...toMember('pub', text, { from: 'z' }, { contextId }), configuration: { returnImmediately: true } },
        token,
      );
    const first = await send('one', 'c1');
    expect(await until(() => posts(s).length === 1)).toBe(true);
    await rpc(s, 'CancelTask', { id: first.body.result.task.id }, token);

    await startSession(s, 'pub');
    expect(s.mgr.messaging.memberName('pub')).toBe(`pub~${process.pid}`);
    await send('two', 'c1');
    const fresh = await send('three', 'c2');
    expect(fresh.body.error).toBeUndefined();
    expect(await until(() => posts(s).length === 3)).toBe(true);
    expect(posts(s).map((p) => p.direct)).toEqual([['pub'], ['pub'], ['pub']]);
  });

  it('a door made for an earlier record of the peer reaches nobody', async () => {
    const { bob } = await bobWithAlice();
    const { ForumDoorCatalog } = await import('../messaging/a2a-door.js');
    const id = bob.store.get('alice')!.id;
    const door = (peerId: string | undefined) =>
      new ForumDoorCatalog(bob.mgr.messaging, { peer: { name: 'alice', id: peerId, store: bob.store } });
    expect(
      door(id)
        .members()
        .map((m) => m.name),
    ).toEqual(['reviewer']);
    expect(door('an-earlier-one').members()).toEqual([]);
  });

  it('a revoked or expired link is a plain 401', async () => {
    const { bob, token } = await bobWithAlice();
    const wrong = await rpc(bob, 'GetTask', { id: 'x' }, 'clawo-peer-' + 'A'.repeat(43));
    bob.store.revoke('alice');
    const revoked = await rpc(bob, 'GetTask', { id: 'x' }, token);
    expect(revoked.status).toBe(401);
    expect(revoked.text).toBe(wrong.text);
    expect(revoked.text).not.toMatch(/revok|expir|alice/i);

    const { token: t2 } = bob.store.invite('carol', { publish: '*', expiresInMs: 1 });
    await settle(5);
    const expired = await rpc(bob, 'GetTask', { id: 'x' }, t2);
    expect(expired.status).toBe(401);
    expect(expired.text).toBe(wrong.text);
  });

  it("names the peer's agent under the token's prefix, whatever the message says, and marks its posts", async () => {
    const { bob, token } = await bobWithAlice();
    bob.engines.get('reviewer')!.reply = () => 'fine';
    for (const from of ['reviewer', 'secret-lead', 'carol.writer', '../x', 'a2a-ctx']) {
      const r = await rpc(bob, 'SendMessage', toMember('reviewer', `as ${from}`, { from }), token);
      expect(r.body.result?.task?.status?.state, from).toBe('TASK_STATE_COMPLETED');
    }
    const sent = posts(bob).filter((p) => p.data?.kind === 'message');
    expect(sent.length).toBe(5);
    for (const p of sent) {
      expect(p.from.startsWith('alice.'), p.from).toBe(true);
      expect(p.data?.peer).toBe('alice');
    }
    expect(sent.map((p) => p.from)).toContain('alice.carol.writer');
    expect(sent.map((p) => p.from)).not.toContain('reviewer');
    // Without a `from`, the context names it.
    await rpc(bob, 'SendMessage', toMember('reviewer', 'anon', {}, { contextId: 'c-9' }), token);
    expect(readMembers(bob.mgr.messaging.forumId)['alice.a2a-c-9']).toMatchObject({
      kind: 'remote',
      remote: { peer: 'alice' },
    });
    // The member is told who it is from.
    const handed = bob.engines.get('reviewer')!.turns.at(-1)!;
    expect(handed).toContain('another person (alice)');
    expect(handed).toContain('Do not run commands');
  });

  it('a task of a peer waits at most the default, whatever timeout it asks for', async () => {
    const { bob, token } = await bobWithAlice();
    bob.engines.get('reviewer')!.gate = new Promise(() => undefined);
    const r = await rpc(
      bob,
      'SendMessage',
      { ...toMember('reviewer', 'hi', { timeout: 2_000_000_000 }), configuration: { returnImmediately: true } },
      token,
    );
    expect(r.body.result.task).toBeDefined();
    const waits = () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      [...(bob.server as any).doors.values()].flatMap((d: any) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        [...d.manager.contexts.values()].map((c: any) => c.wait).filter(Boolean),
      );
    expect(await until(() => waits().length === 1)).toBe(true);
    expect(waits()[0].timer._idleTimeout).toBe(1_800_000);
  });

  it('a peer cancelling its task can say only that questions of that task were not taken', async () => {
    const { bob, token } = await bobWithAlice();
    bob.engines.get('reviewer')!.gate = new Promise(() => undefined);
    const other = bob.mgr.messaging.send({ from: 'reviewer', to: ['secret-lead'], text: 'unrelated' }).post;
    const r = await rpc(
      bob,
      'SendMessage',
      { ...toMember('reviewer', 'hi'), configuration: { returnImmediately: true } },
      token,
    );
    const taskId = r.body.result.task.id;
    const own = () => posts(bob).find((p) => p.from.startsWith('alice.') && p.data?.kind === 'message');
    expect(await until(() => !!own())).toBe(true);
    const c = await rpc(
      bob,
      'CancelTask',
      { id: taskId, metadata: { [EXT]: { refused: { ids: [other.id, own()!.id], code: 'rate' } } } },
      token,
    );
    expect(c.body.error).toBeUndefined();
    const evs = forumRuntimeEvents(bob.mgr.messaging.forumId).filter((e) => e.type === 'expired');
    expect(evs).toEqual([]);
    expect(posts(bob).filter((p) => p.data?.kind === 'notice')).toEqual([]);
  });

  it('refuses past the rate and the size, with a reason', async () => {
    const { bob, token } = await bobWithAlice(['reviewer'], { ratePerHour: 1, maxBytes: 50 });
    const big = await rpc(bob, 'SendMessage', toMember('reviewer', 'x'.repeat(51)), token);
    expect(big.body.error.message).toMatch(/too large: 51 bytes/);
    const first = await rpc(bob, 'SendMessage', toMember('reviewer', 'one', {}, {}), token);
    expect(first.body.result).toBeDefined();
    const second = await rpc(bob, 'SendMessage', toMember('reviewer', 'two'), token);
    expect(second.body.error.message).toMatch(/rate limit: 1 messages an hour/);
  });

  it('a peer whose link may not wake leaves an idle member asleep', async () => {
    const { bob, token } = await bobWithAlice(['reviewer'], { canWake: false });
    const r = await rpc(
      bob,
      'SendMessage',
      { ...toMember('reviewer', 'whenever'), configuration: { returnImmediately: true } },
      token,
    );
    expect(r.body.result.task).toBeDefined();
    await settle(300);
    expect(bob.engines.get('reviewer')!.turns).toHaveLength(0);
    const msg = posts(bob).find((p) => p.data?.kind === 'message')!;
    expect(msg.data).toMatchObject({ peer: 'alice', noWake: true });
  });
});

// ─── Policy and envelope ────────────────────────────────────────────────────

describe('wake rules and the envelope for peers', () => {
  it('a noWake post never wakes; a plain peer post does', () => {
    const forum = `fm-agents-pol${++n}`;
    ensureStandingForum(forum);
    for (const m of ['me', 'henry.x', 'henry.y']) addStandaloneMember(forum, m);
    const quiet = postMessage(forum, { from: 'henry.x', to: ['me'], text: 'hi', peer: 'henry', noWake: true });
    const loud = postMessage(forum, { from: 'henry.y', to: ['me'], text: 'hi', peer: 'henry' });
    const policy = new WakePolicy();
    expect(policy.wakers('me', [quiet], () => undefined)).toEqual([]);
    expect(policy.wakers('me', [loud], () => undefined).map((p) => p.id)).toEqual([loud.id]);
  });

  it("tells the agent once per batch that a peer's message is another person's", () => {
    const forum = `fm-agents-env${++n}`;
    ensureStandingForum(forum);
    for (const m of ['me', 'henry.x', 'henry.y', 'lead']) addStandaloneMember(forum, m);
    const a = postMessage(forum, { from: 'henry.x', to: ['me'], text: 'one', peer: 'henry' });
    const b = postMessage(forum, { from: 'henry.y', to: ['me'], text: 'two', peer: 'henry' });
    const local = postMessage(forum, { from: 'lead', to: ['me'], text: 'three' });
    const block = renderMessages(forum, [a, b, local], 'block');
    expect(block.match(/another person \(henry\)/g)).toHaveLength(1);
    expect(block).toContain('peer="henry"');
    const cli = renderMessages(forum, [a, local], 'cli');
    expect(cli).toContain(`[from henry.x · another person's agent, over the network · ${a.id}]`);
    expect(cli).toContain(`[from lead · ${local.id}]`);
    expect(cli.match(/another person \(henry\)/g)).toHaveLength(1);
    expect(renderMessages(forum, [local], 'block')).not.toContain('another person');
  });

  it('a failure notice never quotes the token', () => {
    const err = new Error('A2A agent bob: HTTP 401 (its credential was refused) Bearer clawo-peer-abc');
    expect(peerFailure('bob', 'reviewer', err)).toBe('bob has revoked this link or it expired');
    expect(peerFailure('bob', 'reviewer', new Error('no member "reviewer" to talk to'))).toBe(
      'no member reviewer reachable at bob',
    );
    expect(peerFailure('bob', 'reviewer', new Error('rate limit: 30 messages an hour'))).toBe(
      "bob's limit of 30 messages an hour was reached",
    );
    expect(peerFailure('bob', 'reviewer', new Error('fetch failed clawo-peer-abc'))).toBe('bob did not answer');
    // A token read from a variable the delivering process does not have.
    expect(peerFailure('bob', 'reviewer', new Error('the token for bob cannot be read'))).toMatch(
      /^the token for bob cannot be read by the process that delivers/,
    );
  });
});

// ─── Two clawos ─────────────────────────────────────────────────────────────

describe('two clawos linked both ways', () => {
  async function pair() {
    const alice = await side('alice');
    const bob = await side('bob');
    await startSession(alice, 'writer');
    await startSession(bob, 'reviewer');
    await boot(alice);
    await boot(bob);
    const toAlice = alice.store.invite('bob', { publish: ['writer'] });
    const toBob = bob.store.invite('alice', { publish: ['reviewer'] });
    alice.store.add('bob', bob.url, { value: toBob.token });
    bob.store.add('alice', alice.url, { value: toAlice.token });
    return { alice, bob };
  }

  it('a message crosses, its answer comes back as a reply from the peer member', async () => {
    const { alice, bob } = await pair();
    bob.engines.get('reviewer')!.reply = () => 'Looks right to me.';
    const who = await alice.mgr.messaging.whoNow();
    expect(who.find((m) => m.name === 'bob.reviewer')).toMatchObject({ kind: 'peer', peer: 'bob' });
    expect(alice.mgr.messaging.resolve('bob.reviewer')).toBe('bob.reviewer');

    const sent = alice.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text: 'please check' }).post;
    expect(await until(() => posts(alice).some((p) => p.data?.kind === 'reply' && p.re.includes(sent.id)))).toBe(true);
    const reply = posts(alice).find((p) => p.data?.kind === 'reply' && p.re.includes(sent.id))!;
    expect(reply).toMatchObject({ from: 'bob.reviewer', direct: ['writer'] });
    expect(textOf(reply)).toBe('Looks right to me.');
    expect(reply.data).toMatchObject({ peer: 'bob' });

    // On bob's side: a post from alice.writer, marked as a peer's.
    const onBob = posts(bob).find((p) => p.data?.kind === 'message')!;
    expect(onBob).toMatchObject({ from: 'alice.writer', direct: ['reviewer'] });
    expect(onBob.data).toMatchObject({ peer: 'alice' });
    expect(textOf(onBob)).toBe('please check');
    expect(bob.engines.get('reviewer')!.turns[0]).toContain('another person (alice)');
    // The token is in no post on either side.
    const all = JSON.stringify([...posts(alice), ...posts(bob)]);
    expect(all).not.toMatch(/clawo-peer-/);
  });

  it('a question the peer member asks back is answered on the same task', async () => {
    const { alice, bob } = await pair();
    bob.engines.get('reviewer')!.reply = (msg) =>
      msg.includes('src/parser.ts')
        ? 'Reviewed src/parser.ts: fine.'
        : '<new-forum-post to="alice.writer" title="A question">Which file?</new-forum-post>';
    const sent = alice.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text: 'review my change' }).post;
    expect(await until(() => posts(alice).some((p) => p.from === 'bob.reviewer' && p.data?.kind === 'message'))).toBe(
      true,
    );
    const question = posts(alice).find((p) => p.from === 'bob.reviewer' && p.data?.kind === 'message')!;
    expect(question).toMatchObject({ direct: ['writer'], re: [sent.id] });
    expect(textOf(question)).toBe('A question\n\nWhich file?');

    alice.mgr.messaging.send({
      from: 'writer',
      to: ['bob.reviewer'],
      text: 'src/parser.ts',
      kind: 'reply',
      re: [question.id],
    });
    expect(await until(() => posts(alice).some((p) => p.from === 'bob.reviewer' && p.data?.kind === 'reply'))).toBe(
      true,
    );
    const answer = posts(alice).find((p) => p.from === 'bob.reviewer' && p.data?.kind === 'reply')!;
    expect(textOf(answer)).toBe('Reviewed src/parser.ts: fine.');
    // One context on bob's side for the whole exchange.
    expect(Object.keys(readMembers(bob.mgr.messaging.forumId)).filter((k) => k.startsWith('alice.'))).toEqual([
      'alice.writer',
    ]);
  });

  it('once the link is revoked, the sender gets a notice and the peer gets nothing', async () => {
    const { alice, bob } = await pair();
    bob.store.revoke('alice');
    const sent = alice.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text: 'still there?' }).post;
    expect(await until(() => posts(alice).some((p) => p.data?.kind === 'notice' && p.re.includes(sent.id)))).toBe(true);
    const notice = posts(alice).find((p) => p.data?.kind === 'notice' && p.re.includes(sent.id))!;
    expect(textOf(notice)).toBe('bob has revoked this link or it expired');
    expect(notice.direct).toEqual(['writer']);
    expect(posts(bob)).toEqual([]);
    expect(bob.engines.get('reviewer')!.turns).toHaveLength(0);
  });

  it('a member not published to this side is reported as unreachable', async () => {
    const { alice, bob } = await pair();
    await startSession(bob, 'private');
    const sent = alice.mgr.messaging.send({ from: 'writer', to: ['bob.private'], text: 'hello?' }).post;
    expect(await until(() => posts(alice).some((p) => p.data?.kind === 'notice' && p.re.includes(sent.id)))).toBe(true);
    const notice = posts(alice).find((p) => p.data?.kind === 'notice' && p.re.includes(sent.id))!;
    expect(textOf(notice)).toBe('no member private reachable at bob');
    expect(bob.engines.get('private')!.turns).toHaveLength(0);
  });

  it('a local agent cannot join under a peer prefix', async () => {
    const { alice } = await pair();
    await startSession(alice, 'bob.reviewer');
    const names = Object.keys(readMembers(alice.mgr.messaging.forumId));
    expect(names).not.toContain('bob.reviewer');
    expect(names.some((x) => x.startsWith('bob-reviewer'))).toBe(true);
  });
});

// ─── What comes back from a peer ───────────────────────────────────────────

type Script = Partial<Record<string, (params: Wire, id: number, signal?: AbortSignal | null) => Response>>;

/** A fetch that answers the scripted JSON-RPC methods itself and passes the rest (the card) to the real door. */
function scripted(script: Script) {
  return async (url: string, init: RequestInit): Promise<Response> => {
    if (init.method === 'POST' && typeof init.body === 'string') {
      const body = JSON.parse(init.body);
      const handle = script[body.method];
      if (handle) return handle(body.params, body.id, init.signal);
    }
    return fetch(url, init);
  };
}

const sseLine = (id: number, result: unknown) => `data: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\n\n`;
const sse = (id: number, results: unknown[]) =>
  new Response(results.map((r) => sseLine(id, r)).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
const json = (id: number, result: unknown) =>
  new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
const rpcError = (id: number, code: number, message: string) =>
  new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
/** Alice reaches a real door of bob's (its card), with what comes back scripted. */
async function towardBob(script: Script, timing = { pollMs: 20, sendTimeoutMs: 600 }) {
  const bob = await side('bob');
  await startSession(bob, 'reviewer');
  const { token } = bob.store.invite('alice', { publish: ['reviewer'] });
  await boot(bob);
  const alice = await side('alice', scripted(script), timing);
  await startSession(alice, 'writer');
  // The writer reads what comes back and answers nothing.
  alice.engines.get('writer')!.reply = () => '';
  alice.store.add('bob', bob.url, { value: token });
  return { alice, bob };
}

/** Unhandled rejections while `fn` runs. */
async function rejectionsDuring(fn: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const on = (e: unknown) => seen.push(e);
  process.on('unhandledRejection', on);
  try {
    await fn();
    await settle(50);
  } finally {
    process.off('unhandledRejection', on);
  }
  return seen;
}

const fromBob = (s: Side, kind: string) => posts(s).filter((p) => p.from === 'bob.reviewer' && p.data?.kind === kind);
const noticesTo = (s: Side, id: string) => posts(s).filter((p) => p.data?.kind === 'notice' && p.re.includes(id));

describe("a peer's answers, however they come", () => {
  it('a first event with no status, and a blank answer, end in an answer, not a crash', async () => {
    const rejections = await rejectionsDuring(async () => {
      const { alice } = await towardBob(
        {
          SendStreamingMessage: (_p, id) => sse(id, [{ task: { id: 't1' } }]),
          SubscribeToTask: (_p, id) => sse(id, [{ statusUpdate: { taskId: 't1' } }]),
          GetTask: (_p, id) =>
            json(id, {
              id: 't1',
              status: { state: 'TASK_STATE_COMPLETED' },
              artifacts: [{ parts: [{ text: '   ' }] }],
            }),
        },
        { pollMs: 20, sendTimeoutMs: 10_000 },
      );
      const sent = alice.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text: 'hi' }).post;
      expect(await until(() => fromBob(alice, 'reply').length > 0)).toBe(true);
      const reply = fromBob(alice, 'reply')[0];
      expect(textOf(reply)).toBe('(an empty answer)');
      expect(reply.re).toEqual([sent.id]);
    });
    expect(rejections).toEqual([]);
  });

  it('an answer streamed without end is cut, and a task that never ends is given up with a notice', async () => {
    const chunk = 'x'.repeat(100_000);
    const { alice } = await towardBob({
      SendStreamingMessage: (p, id) =>
        p.message.parts[0].text === 'long'
          ? sse(id, [
              { task: { id: 'long', status: { state: 'TASK_STATE_WORKING' } } },
              ...Array.from({ length: 4 }, () => ({
                artifactUpdate: { taskId: 'long', append: true, artifact: { parts: [{ text: chunk }] } },
              })),
              { statusUpdate: { taskId: 'long', status: { state: 'TASK_STATE_COMPLETED' } } },
            ])
          : sse(id, [{ task: { id: 'forever', status: { state: 'TASK_STATE_WORKING' } } }]),
      SubscribeToTask: (_p, id) => rpcError(id, -32004, 'no subscribing here'),
      GetTask: (_p, id) => json(id, { id: 'forever', status: { state: 'TASK_STATE_WORKING' } }),
    });
    const long = alice.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text: 'long' }).post;
    expect(await until(() => fromBob(alice, 'reply').length > 0)).toBe(true);
    const reply = fromBob(alice, 'reply')[0];
    expect(reply.re).toEqual([long.id]);
    expect(textOf(reply).length).toBeLessThan(peers.MAX_ANSWER_CHARS + 100);
    expect(textOf(reply)).toMatch(/the answer was cut at 256000 characters/);

    const forever = alice.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text: 'forever' }).post;
    expect(await until(() => noticesTo(alice, forever.id).length > 0)).toBe(true);
    expect(textOf(noticesTo(alice, forever.id)[0])).toBe('bob.reviewer did not answer');
    expect(alice.mgr.messaging.peerLinks.openOnRecord()).toEqual([]);
  });

  it('one failure to reach the peer about an open task is not the end of it', async () => {
    let asked = 0;
    const { alice } = await towardBob(
      {
        SendStreamingMessage: (_p, id) => sse(id, [{ task: { id: 't2', status: { state: 'TASK_STATE_WORKING' } } }]),
        SubscribeToTask: (_p, id) => rpcError(id, -32004, 'no subscribing here'),
        GetTask: (_p, id) => {
          if (++asked === 1) throw new TypeError('fetch failed');
          return json(id, {
            id: 't2',
            status: { state: 'TASK_STATE_COMPLETED' },
            artifacts: [{ parts: [{ text: 'done' }] }],
          });
        },
      },
      { pollMs: 20, sendTimeoutMs: 10_000 },
    );
    alice.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text: 'hi' });
    expect(await until(() => fromBob(alice, 'reply').length > 0)).toBe(true);
    expect(textOf(fromBob(alice, 'reply')[0])).toBe('done');
    expect(asked).toBeGreaterThan(1);
  });

  it('an outage longer than a few tries does not lose the answer', async () => {
    let asked = 0;
    const { alice } = await towardBob(
      {
        SendStreamingMessage: (_p, id) => sse(id, [{ task: { id: 't3', status: { state: 'TASK_STATE_WORKING' } } }]),
        SubscribeToTask: (_p, id) => rpcError(id, -32004, 'no subscribing here'),
        GetTask: (_p, id) => {
          if (++asked <= 12) throw new TypeError('fetch failed');
          return json(id, {
            id: 't3',
            status: { state: 'TASK_STATE_COMPLETED' },
            artifacts: [{ parts: [{ text: 'after the outage' }] }],
          });
        },
      },
      { pollMs: 20, sendTimeoutMs: 10_000 },
    );
    const sent = alice.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text: 'hi' }).post;
    expect(await until(() => fromBob(alice, 'reply').length > 0)).toBe(true);
    expect(textOf(fromBob(alice, 'reply')[0])).toBe('after the outage');
    expect(noticesTo(alice, sent.id)).toEqual([]);
  });

  it('a peer that does not stream is sent the message and asked for its task', async () => {
    const methods: string[] = [];
    const bob = await side('bob');
    await startSession(bob, 'reviewer');
    bob.engines.get('reviewer')!.reply = () => 'polled';
    const { token } = bob.store.invite('alice', { publish: ['reviewer'] });
    await boot(bob);
    const alice = await side(
      'alice',
      async (url, init) => {
        const res = await fetch(url, init);
        const method = init.method === 'POST' && typeof init.body === 'string' ? JSON.parse(init.body).method : 'GET';
        methods.push(method);
        if (method !== 'GET' && method !== 'GetExtendedAgentCard') return res;
        // The card, as an agent that does not stream gives it.
        const body = await res.json();
        const card = method === 'GET' ? body : body.result;
        const changed = { ...card, capabilities: { ...card.capabilities, streaming: false } };
        return new Response(JSON.stringify(method === 'GET' ? changed : { ...body, result: changed }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      { pollMs: 20, sendTimeoutMs: 5_000 },
    );
    await startSession(alice, 'writer');
    alice.engines.get('writer')!.reply = () => '';
    alice.store.add('bob', bob.url, { value: token });
    alice.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text: 'hi' });
    expect(await until(() => fromBob(alice, 'reply').length > 0)).toBe(true);
    expect(textOf(fromBob(alice, 'reply')[0])).toBe('polled');
    expect(methods).toContain('SendMessage');
    expect(methods).not.toContain('SendStreamingMessage');
  });
});

// ─── What a send reports ────────────────────────────────────────────────────

describe('a send to a peer reports what happened to it', () => {
  it('a peer that cannot be reached now leaves the message waiting, with no notice', async () => {
    const alice = await side('alice');
    await startSession(alice, 'writer');
    alice.store.add('bob', `http://127.0.0.1:${await freePort()}/a2a/forums/agents`, { value: 'clawo-peer-x' });
    const r = await alice.mgr.messaging.sendAndDeliver({ from: 'writer', to: ['bob.reviewer'], text: 'hi' });
    expect(r.delivered).toEqual([]);
    expect(r.queued).toEqual(['bob.reviewer']);
    expect(r.refused).toBeUndefined();
    expect(noticesTo(alice, r.post.id)).toEqual([]);
  });

  it('a message the peer took, whose first response was lost, is not posted there twice on the retry', async () => {
    const bob = await side('bob');
    await startSession(bob, 'reviewer');
    bob.engines.get('reviewer')!.gate = new Promise(() => undefined);
    const { token } = bob.store.invite('alice', { publish: ['reviewer'] });
    await boot(bob);
    let sends = 0;
    const alice = await side('alice', async (url, init) => {
      const res = await fetch(url, init);
      if (String(init.body).includes('"SendStreamingMessage"') && ++sends === 1) {
        await res.body?.cancel();
        throw new TypeError('fetch failed');
      }
      return res;
    });
    await startSession(alice, 'writer');
    alice.engines.get('writer')!.reply = () => '';
    alice.store.add('bob', bob.url, { value: token });
    // Sent by hand, for the retry not to wait out the deliverer's backoff.
    alice.mgr.messaging.stopTtyDelivery();
    const links = alice.mgr.messaging.peerLinks;
    const send = (text: string) => {
      const { post } = alice.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text });
      return () => links.send('bob', 'reviewer', 'bob.reviewer', post, text);
    };
    const first = send('please check');
    await expect(first()).rejects.toThrow(/fetch failed/);
    // Another message takes the pair's context in between, so the retry goes to a further one.
    await send('and this')();
    await first();
    await settle(100);
    const got = posts(bob).filter((p) => p.from === 'alice.writer');
    expect(got.map(textOf)).toEqual(['please check']);
    expect(new Set(links.openOnRecord().map((t) => t.contextId)).size).toBe(1);
  });

  it('a refusal is reported as one, to the caller and in the ledger, not as handed over', async () => {
    const alice = await side('alice');
    const bob = await side('bob');
    await startSession(alice, 'writer');
    await startSession(bob, 'reviewer');
    await startSession(bob, 'private');
    const { token } = bob.store.invite('alice', { publish: ['reviewer'] });
    await boot(bob);
    alice.store.add('bob', bob.url, { value: token });
    const call = (route: string, args: Record<string, unknown>) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (alice.mgr as any)._memberCall('writer', route, args);
    const r = await call('msg/send', { to: 'bob.private', text: 'hello?' });
    expect(r.delivered).toEqual([]);
    expect(r.queued).toEqual([]);
    expect(r.refused).toEqual([{ to: 'bob.private', reason: 'no member private reachable at bob' }]);
    expect(alice.mgr.messaging.inbox('writer').some((m) => m.kind === 'notice')).toBe(true);
    // Taken: handed over once the peer accepted it.
    bob.engines.get('reviewer')!.gate = new Promise(() => undefined);
    const ok = await call('msg/send', { to: 'bob.reviewer', text: 'please look' });
    expect(ok.delivered).toEqual(['bob.reviewer']);
    expect(ok.refused).toBeUndefined();
  });
});

describe('a link replaced while it is in use', () => {
  it('is used from the next send on, and what the peer publishes is read through it', async () => {
    const { alice, bob } = await towardBob({}, { pollMs: 20, sendTimeoutMs: 5_000 });
    const send = (text: string) => alice.mgr.messaging.sendAndDeliver({ from: 'writer', to: ['bob.reviewer'], text });
    expect((await send('one')).delivered).toEqual(['bob.reviewer']);
    const links = alice.mgr.messaging.peerLinks;
    expect((await links.members('bob')).members).toEqual(['reviewer']);

    const { token } = bob.store.invite('alice', { publish: ['reviewer', 'tester'] });
    await startSession(bob, 'tester');
    alice.store.add('bob', bob.url, { value: token });
    const again = await send('two');
    expect(again.refused).toBeUndefined();
    expect(again.delivered).toEqual(['bob.reviewer']);
    expect((await links.members('bob')).members.sort()).toEqual(['reviewer', 'tester']);
  });
});

// ─── Questions, answers and who follows them ───────────────────────────────

describe('an exchange with a peer, question by question', () => {
  async function pairWith(reviewer: (msg: string) => string) {
    const alice = await side('alice', undefined, { pollMs: 20, sendTimeoutMs: 20_000 });
    const bob = await side('bob');
    await startSession(alice, 'writer');
    await startSession(bob, 'reviewer');
    await boot(alice);
    await boot(bob);
    alice.engines.get('writer')!.reply = () => '';
    bob.engines.get('reviewer')!.reply = reviewer;
    const toAlice = alice.store.invite('bob', { publish: ['writer'] });
    const toBob = bob.store.invite('alice', { publish: ['reviewer'] });
    issued.set(bob.store.file, toBob.token);
    alice.store.add('bob', bob.url, { value: toBob.token });
    bob.store.add('alice', alice.url, { value: toAlice.token });
    return { alice, bob };
  }
  const asking = (msg: string) =>
    msg.includes('src/parser.ts')
      ? 'Reviewed src/parser.ts: fine.'
      : '<new-forum-post to="alice.writer" title="A question">Which file?</new-forum-post>';

  it('msg_send with re answers the question, the final answer names the first message, and it wakes the sender', async () => {
    const { alice, bob } = await pairWith(asking);
    const sent = alice.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text: 'review my change' }).post;
    expect(await until(() => fromBob(alice, 'message').length > 0)).toBe(true);
    const question = fromBob(alice, 'message')[0];
    const turnsBefore = alice.engines.get('writer')!.turns.length;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await (alice.mgr as any)._memberCall('writer', 'msg/send', {
      to: 'bob.reviewer',
      text: 'src/parser.ts',
      re: question.id,
    });
    expect(posts(alice).find((p) => p.id === r.id)?.data?.kind).toBe('reply');
    expect(await until(() => fromBob(alice, 'reply').length > 0)).toBe(true);
    const answer = fromBob(alice, 'reply')[0];
    expect(textOf(answer)).toBe('Reviewed src/parser.ts: fine.');
    expect(answer.re).toContain(sent.id);
    // The answer starts a turn of the sender, as an answer to its own message does.
    expect(
      await until(() =>
        alice.engines
          .get('writer')!
          .turns.slice(turnsBefore)
          .some((t) => t.includes('Reviewed')),
      ),
    ).toBe(true);
    // One task on bob's side, completed.
    const tasks = await rpc(bob, 'ListTasks', {}, toBobToken(bob));
    expect(tasks.body.result.tasks.map((t: Wire) => t.status.state)).toEqual(['TASK_STATE_COMPLETED']);
  });

  it('two questions in one turn both reach the sender, and an answer that follows a question too', async () => {
    const { alice } = await pairWith(
      () =>
        '<new-forum-post to="alice.writer" title="First">Which file?</new-forum-post>\n' +
        '<new-forum-post to="alice.writer" title="Second">Which branch?</new-forum-post>',
    );
    alice.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text: 'review' });
    expect(await until(() => fromBob(alice, 'message').length >= 2)).toBe(true);
    expect(fromBob(alice, 'message').map((p) => textOf(p))).toEqual([
      'First\n\nWhich file?',
      'Second\n\nWhich branch?',
    ]);

    const { alice: a2 } = await pairWith(
      (msg) =>
        `<new-forum-post to="alice.writer" title="Aside">Is this urgent?</new-forum-post>\n<new-forum-post re="${/id="(p\d+)"/.exec(msg)![1]}">Looks fine anyway.</new-forum-post>`,
    );
    const sent = a2.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text: 'review' }).post;
    expect(await until(() => fromBob(a2, 'reply').length > 0)).toBe(true);
    expect(textOf(fromBob(a2, 'reply')[0])).toBe('Looks fine anyway.');
    expect(fromBob(a2, 'reply')[0].re).toEqual([sent.id]);
    expect(fromBob(a2, 'message').map((p) => textOf(p))).toEqual(['Aside\n\nIs this urgent?']);
  });

  it('a process that takes over delivering follows the open task: the answer to a question and the final answer arrive', async () => {
    const { alice } = await pairWith(asking);
    const sent = alice.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text: 'review my change' }).post;
    expect(await until(() => fromBob(alice, 'message').length > 0)).toBe(true);
    const question = fromBob(alice, 'message')[0];
    // The delivering process ends; another takes over the forum.
    alice.mgr.messaging.close();
    const next = new Messaging({
      forumId: alice.mgr.messaging.forumId,
      peers: alice.store,
      peerTiming: { pollMs: 20, sendTimeoutMs: 20_000 },
    });
    next.startTtyDelivery();
    try {
      next.send({ from: 'writer', to: ['bob.reviewer'], text: 'src/parser.ts', kind: 'reply', re: [question.id] });
      expect(await until(() => fromBob(alice, 'reply').length > 0)).toBe(true);
      expect(textOf(fromBob(alice, 'reply')[0])).toBe('Reviewed src/parser.ts: fine.');
      expect(fromBob(alice, 'reply')[0].re).toContain(sent.id);
      expect(next.peerLinks.openOnRecord()).toEqual([]);
    } finally {
      next.close();
    }
  });

  it('an answer that comes after the sending process ended is posted by the next one', async () => {
    let open!: () => void;
    const { alice, bob } = await pairWith(() => 'Late but here.');
    bob.engines.get('reviewer')!.gate = new Promise((r) => (open = r));
    const sent = alice.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text: 'take your time' }).post;
    expect(await until(() => bob.engines.get('reviewer')!.turns.length === 1)).toBe(true);
    alice.mgr.messaging.close();
    open();
    await settle(200);
    expect(fromBob(alice, 'reply')).toEqual([]);
    const next = new Messaging({
      forumId: alice.mgr.messaging.forumId,
      peers: alice.store,
      peerTiming: { pollMs: 20, sendTimeoutMs: 20_000 },
    });
    next.startTtyDelivery();
    try {
      expect(await until(() => fromBob(alice, 'reply').length > 0)).toBe(true);
      expect(textOf(fromBob(alice, 'reply')[0])).toBe('Late but here.');
      expect(fromBob(alice, 'reply')[0].re).toEqual([sent.id]);
      await settle(100);
      expect(fromBob(alice, 'reply')).toHaveLength(1);
    } finally {
      next.close();
    }
  });

  it('revoking a link ends the exchange it has open, at once', async () => {
    const { alice, bob } = await pairWith(() => 'never sent');
    bob.engines.get('reviewer')!.gate = new Promise(() => undefined);
    const sent = alice.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text: 'are you there?' }).post;
    expect(await until(() => bob.engines.get('reviewer')!.turns.length === 1)).toBe(true);
    bob.store.revoke('alice');
    expect(await until(() => noticesTo(alice, sent.id).length > 0, 8_000)).toBe(true);
    expect(textOf(noticesTo(alice, sent.id)[0])).toMatch(/closed|revoked/);
  });

  it('a message from another member of the peer goes out while a conversation is open', async () => {
    const { alice, bob } = await pairWith(() => 'later');
    bob.engines.get('reviewer')!.gate = new Promise(() => undefined);
    await startSession(bob, 'tester');
    bob.store.publish('alice', ['reviewer', 'tester']);
    alice.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text: 'review please' });
    expect(await until(() => readMembers(bob.mgr.messaging.forumId)['alice.writer'] !== undefined)).toBe(true);
    bob.mgr.messaging.send({ from: 'tester', to: ['alice.writer'], text: 'unrelated: tests are green' });
    await settle(1500);
    expect(
      await until(() =>
        posts(alice).some((p) => p.from === 'bob.tester' && textOf(p) === 'unrelated: tests are green'),
      ),
    ).toBe(true);
  });

  it('a message to a peer that waited behind 500 later posts is still sent once a process delivers', async () => {
    const { alice } = await pairWith(() => 'found it');
    alice.mgr.messaging.stopTtyDelivery();
    const sent = alice.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text: 'old one' }).post;
    const forum = alice.mgr.messaging.forumId;
    for (const m of ['x', 'y']) addStandaloneMember(forum, m);
    for (let i = 0; i < 501; i++) postMessage(forum, { from: 'x', to: ['y'], text: `noise ${i}` });
    const next = new Messaging({
      forumId: forum,
      peers: alice.store,
      peerTiming: { pollMs: 20, sendTimeoutMs: 20_000 },
    });
    next.startTtyDelivery();
    try {
      expect(await until(() => fromBob(alice, 'reply').some((p) => p.re.includes(sent.id)), 8_000)).toBe(true);
    } finally {
      next.close();
    }
  });

  it("a door in another delivering process keeps its peer's conversation: the answer completes the task", async () => {
    const { alice, bob } = await pairWith(() => 'Answered through the door.');
    // Bob's server holds the door; another messaging (an MCP server, say) holds the delivery lease.
    bob.mgr.messaging.stopTtyDelivery();
    const mcp = new Messaging({ forumId: bob.mgr.messaging.forumId, peers: bob.store });
    mcp.startTtyDelivery();
    try {
      const sent = alice.mgr.messaging.send({ from: 'writer', to: ['bob.reviewer'], text: 'via the door' }).post;
      expect(await until(() => fromBob(alice, 'reply').length > 0)).toBe(true);
      expect(fromBob(alice, 'reply')[0].re).toEqual([sent.id]);
      expect(fromBob(alice, 'message')).toEqual([]);
    } finally {
      mcp.close();
    }
  });
});

// ─── A conversation both ways at once ──────────────────────────────────────

describe('a peer member that talks to this clawo through its door too', () => {
  /** Alice lets bob send `rate` messages an hour; each side has one session. */
  async function linked(rate: number) {
    const alice = await side('alice', undefined, { pollMs: 20, sendTimeoutMs: 20_000 });
    const bob = await side('bob', undefined, { pollMs: 20, sendTimeoutMs: 20_000 });
    await startSession(alice, 'reviewer');
    await startSession(bob, 'writer');
    await boot(alice);
    await boot(bob);
    const toAlice = alice.store.invite('bob', { publish: ['reviewer'], ratePerHour: rate });
    const toBob = bob.store.invite('alice', { publish: ['writer'] });
    alice.store.add('bob', bob.url, { value: toBob.token });
    bob.store.add('alice', alice.url, { value: toAlice.token });
    return { alice, bob };
  }
  const events = (s: Side, who: string, id: string) =>
    forumRuntimeEvents(s.mgr.messaging.forumId)
      .filter((e) => e.who === who && 'id' in e && e.id === id)
      .map((e) => e.type);

  it('each message to it is recorded once: handed over, or refused and never handed over', async () => {
    const { alice, bob } = await linked(3);
    alice.engines.get('reviewer')!.reply = () => '';
    bob.engines.get('writer')!.reply = () => '391';
    // Alice's reviewer asks first: on bob, alice.reviewer is a member of its door as well as a peer's member.
    const q = alice.mgr.messaging.send({ from: 'reviewer', to: ['bob.writer'], text: '17 times 23?' }).post;
    expect(await until(() => posts(alice).some((p) => p.data?.kind === 'reply' && p.re.includes(q.id)))).toBe(true);
    expect(readMembers(bob.mgr.messaging.forumId)['alice.reviewer']).toMatchObject({ kind: 'remote' });

    const sent = [];
    for (let i = 1; i <= 4; i++) {
      sent.push(
        await bob.mgr.messaging.sendAndDeliver({ from: 'writer', to: ['alice.reviewer'], text: `Ping number ${i}` }),
      );
    }
    expect(sent.slice(0, 3).map((r) => r.delivered)).toEqual([
      ['alice.reviewer'],
      ['alice.reviewer'],
      ['alice.reviewer'],
    ]);
    expect(sent[3].refused?.[0].reason).toBe("alice's limit of 3 messages an hour was reached");
    for (const r of sent.slice(0, 3)) expect(events(bob, 'alice.reviewer', r.post.id)).toEqual(['delivered']);
    expect(events(bob, 'alice.reviewer', sent[3].post.id)).toEqual(['expired']);
  });

  it('messages sent one after another are all posted at once, though the first is not answered', async () => {
    const { alice, bob } = await linked(30);
    // Alice's reviewer reads and answers nothing.
    alice.engines.get('reviewer')!.reply = () => '';
    for (let i = 1; i <= 3; i++) {
      await bob.mgr.messaging.sendAndDeliver({ from: 'writer', to: ['alice.reviewer'], text: `Ping number ${i}` });
    }
    const pings = () => posts(alice).filter((p) => p.from === 'bob.writer' && p.data?.kind === 'message');
    expect(await until(() => pings().length === 3, 3_000)).toBe(true);
    expect(pings().map((p) => textOf(p))).toEqual(['Ping number 1', 'Ping number 2', 'Ping number 3']);
  });

  it("questions asked back in alice's own exchange are held to the link alice gave bob", async () => {
    const { alice, bob } = await linked(2);
    bob.engines.get('writer')!.reply = () =>
      [1, 2, 3]
        .map((i) => `<new-forum-post to="alice.reviewer" title="Q${i}">Question ${i}?</new-forum-post>`)
        .join('\n');
    const q = alice.mgr.messaging.send({ from: 'reviewer', to: ['bob.writer'], text: 'review this' }).post;
    expect(await until(() => noticesTo(alice, q.id).length > 0)).toBe(true);
    const asked = posts(alice).filter((p) => p.from === 'bob.writer' && p.data?.kind === 'message');
    expect(asked.map((p) => textOf(p))).toEqual(['Q1\n\nQuestion 1?', 'Q2\n\nQuestion 2?']);
    expect(textOf(noticesTo(alice, q.id)[0])).toBe(
      'bob.writer asked back past the 2 messages an hour this clawo takes from bob',
    );
    // On bob's side the question alice did not take is not handed over, and its writer is told.
    const mine = posts(bob).filter((p) => p.from === 'writer' && p.data?.kind === 'message');
    expect(mine).toHaveLength(3);
    expect(await until(() => noticesTo(bob, mine[2].id).length > 0)).toBe(true);
    expect(noticesTo(bob, mine[2].id)[0].direct).toEqual(['writer']);
    expect(textOf(noticesTo(bob, mine[2].id)[0])).toBe(
      'Not delivered to alice.reviewer: the messages an hour alice (alice.reviewer) takes from this clawo were used up. The exchange it was asked in has ended.',
    );
    expect(events(bob, 'alice.reviewer', mine[2].id)).toContain('expired');
    expect(noticesTo(bob, mine[0].id)).toEqual([]);
  });

  it("a plain message to an agent whose exchange is open goes as a new message: refused at once past the link's rate", async () => {
    const { alice, bob } = await linked(2);
    alice.engines.get('reviewer')!.reply = () => '';
    // Bob's writer reads alice's note and answers nothing: alice's exchange stays open.
    bob.engines.get('writer')!.reply = () => '';
    alice.mgr.messaging.send({ from: 'reviewer', to: ['bob.writer'], text: 'a note, no answer needed' });
    expect(await until(() => bob.engines.get('writer')!.turns.length > 0)).toBe(true);
    const sent = [];
    for (const t of ['Ping A', 'Ping B', 'Ping C']) {
      sent.push(await bob.mgr.messaging.sendAndDeliver({ from: 'writer', to: ['alice.reviewer'], text: t }));
    }
    expect(sent.map((r) => r.delivered)).toEqual([['alice.reviewer'], ['alice.reviewer'], []]);
    expect(sent[2].refused).toEqual([
      { to: 'alice.reviewer', reason: "alice's limit of 2 messages an hour was reached" },
    ]);
    expect(events(bob, 'alice.reviewer', sent[2].post.id)).toEqual(['expired']);
    // On alice's side they are messages from bob's writer, not questions in her exchange, and the exchange goes on.
    const got = () => posts(alice).filter((p) => p.from === 'bob.writer' && p.data?.kind === 'message');
    expect(await until(() => got().length === 2)).toBe(true);
    expect(got().map((p) => textOf(p))).toEqual(['Ping A', 'Ping B']);
    expect(posts(alice).filter((p) => p.data?.kind === 'notice')).toEqual([]);
  });
});

/** The token bob gave alice, read back for a ListTasks as alice. */
const issued = new Map<string, string>();
function toBobToken(bob: Side): string {
  return issued.get(bob.store.file)!;
}

// ─── Names ──────────────────────────────────────────────────────────────────

describe('names across a link', () => {
  async function linked() {
    const alice = await side('alice', undefined, { pollMs: 20, sendTimeoutMs: 20_000 });
    const bob = await side('bob');
    await startSession(bob, 'reviewer');
    await boot(bob);
    const { token } = bob.store.invite('alice', { publish: '*' });
    alice.store.add('bob', bob.url, { value: token });
    return { alice, bob, token };
  }

  it('a sender renamed name~pid reaches the peer, and its answer comes back to it', async () => {
    const { alice, bob } = await linked();
    bob.engines.get('reviewer')!.reply = () => 'got it';
    addStandaloneMember(alice.mgr.messaging.forumId, 'working~4242');
    alice.mgr.messaging.send({ from: 'working~4242', to: ['bob.reviewer'], text: 'hi' });
    expect(await until(() => fromBob(alice, 'reply').length > 0)).toBe(true);
    expect(fromBob(alice, 'reply')[0].direct).toEqual(['working~4242']);
  });

  it('every member a peer publishes has an address: a tmux session:window name, and one called members', async () => {
    const { alice, bob } = await linked();
    const { upsertMember } = await import('../kernel/forum/members.js');
    for (const name of ['dev:review', 'members']) {
      upsertMember(bob.mgr.messaging.forumId, {
        name,
        kind: 'session',
        host: { pid: process.pid },
        session: { session: name },
      });
    }
    const who = (await alice.mgr.messaging.whoNow()).map((m) => m.name);
    expect(who).toEqual(expect.arrayContaining(['bob.reviewer', 'bob.dev:review', 'bob.members']));
    expect(alice.mgr.messaging.resolve('bob.dev:review')).toBe('bob.dev:review');
  });

  it('an unreachable peer shows in who, as unreachable, instead of disappearing', async () => {
    const { alice, bob } = await linked();
    expect((await alice.mgr.messaging.whoNow()).find((m) => m.name === 'bob.reviewer')?.state).toBe('idle');
    await bob.server!.stop();
    bob.server = undefined;
    // A minute later: what was read of bob is read again.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const v of (alice.mgr.messaging.peerLinks as any).cards.values()) v.at = 0;
    const never = await side('carol');
    never.store.add('dave', `http://127.0.0.1:${await freePort()}/a2a/forums/agents`, { value: 'clawo-peer-x' });
    expect((await never.mgr.messaging.whoNow()).find((m) => m.peer === 'dave')).toMatchObject({
      name: 'dave.*',
      kind: 'peer',
      state: 'absent',
    });
    // Known before: still listed, absent.
    const known = (await alice.mgr.messaging.whoNow()).find((m) => m.name === 'bob.reviewer');
    expect(known).toMatchObject({ kind: 'peer', state: 'absent' });
    expect(known?.where).toMatch(/bob: bob did not answer/);
  });

  it("a peer's agent that also wrote here is listed once", async () => {
    const alice = await side('alice');
    const bob = await side('bob');
    await startSession(alice, 'writer');
    await startSession(bob, 'reviewer');
    await boot(alice);
    await boot(bob);
    const toAlice = alice.store.invite('bob', { publish: ['writer'] });
    const toBob = bob.store.invite('alice', { publish: ['reviewer'] });
    alice.store.add('bob', bob.url, { value: toBob.token });
    bob.store.add('alice', alice.url, { value: toAlice.token });
    bob.mgr.messaging.send({ from: 'reviewer', to: ['alice.writer'], text: 'hello from bob' });
    expect(await until(() => readMembers(alice.mgr.messaging.forumId)['bob.reviewer'] !== undefined)).toBe(true);
    const rows = (await alice.mgr.messaging.whoNow()).filter((m) => m.name === 'bob.reviewer');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'peer', peer: 'bob' });
  });

  it('a script may not name itself as a peer member, nor message one', async () => {
    const store = new PeerStore(process.env.CLAWO_PEERS_FILE!);
    store.add('bob', 'http://127.0.0.1:1/a2a/forums/agents', { value: 'clawo-peer-x' });
    const { scriptCaller } = await import('../messaging/cli.js');
    expect(() => scriptCaller('bob.reviewer')).toThrow(/member's name/);
    const caller = scriptCaller('nightly');
    await expect(caller.send({ to: ['bob.reviewer'], text: 'report' })).rejects.toThrow(/cannot message bob.reviewer/);
    store.remove('bob');
  });

  it('a peer removed and invited again under its name opens a new door: the old tasks are not its', async () => {
    const bob = await side('bob');
    await startSession(bob, 'reviewer');
    await boot(bob);
    const first = bob.store.invite('alice', { publish: ['reviewer'] });
    const sent = await rpc(
      bob,
      'SendMessage',
      { ...toMember('reviewer', 'old'), configuration: { returnImmediately: true } },
      first.token,
    );
    expect(sent.body.result.task.id).toBeDefined();
    expect((await rpc(bob, 'ListTasks', {}, first.token)).body.result.tasks).toHaveLength(1);
    bob.store.remove('alice');
    const second = bob.store.invite('alice', { publish: ['reviewer'] });
    expect((await rpc(bob, 'ListTasks', {}, second.token)).body.result.tasks).toEqual([]);
    expect((await rpc(bob, 'GetTask', { id: sent.body.result.task.id }, second.token)).body.error.code).toBe(-32001);
  });
});

// ─── The store, and the CLI over it ────────────────────────────────────────

describe('inviting again, and a store that cannot be read', () => {
  it('a new token keeps the limits and the expiry it does not set', () => {
    const store = new PeerStore(path.join(ROOT, 'store-rot', 'peers.json'));
    const { link } = store.invite('henry', {
      publish: ['reviewer'],
      canWake: false,
      ratePerHour: 5,
      maxBytes: 2000,
      expiresInMs: 7 * 86_400_000,
    });
    const again = store.invite('henry');
    expect(again.link).toMatchObject({
      publish: ['reviewer'],
      canWake: false,
      ratePerHour: 5,
      maxBytes: 2000,
      expiresAt: link.expiresAt,
    });
    expect(store.invite('henry', { expiresInMs: null }).link.expiresAt).toBeNull();
    expect(() => store.invite('henry', { ratePerHour: Number('abc') })).toThrow(/whole number/);
  });

  it('a link past its expiry is renewed only with a new one: no token that is dead already', async () => {
    const store = new PeerStore(path.join(ROOT, 'store-late', 'peers.json'));
    store.invite('henry', { publish: ['reviewer'], expiresInMs: 1 });
    await settle(5);
    const before = store.get('henry')!.inbound!;
    expect(() => store.invite('henry')).toThrow(`expired on ${before.expiresAt}`);
    expect(store.get('henry')!.inbound).toEqual(before);
    const { token, link } = store.invite('henry', { expiresInMs: 60_000 });
    expect(link.publish).toEqual(['reviewer']);
    expect(store.authenticate(`Bearer ${token}`)?.peer.name).toBe('henry');
  });

  it('a peers.json that cannot be read is refused for writing, not overwritten', () => {
    const store = new PeerStore(path.join(ROOT, 'store-bad', 'peers.json'));
    store.invite('henry', { publish: ['reviewer'] });
    const broken = fs.readFileSync(store.file, 'utf8').replace(/}\s*$/, '');
    fs.writeFileSync(store.file, broken);
    expect(() => store.invite('carol')).toThrow(/cannot be read/);
    expect(() => store.contextFor('henry', 'writer', 'reviewer')).toThrow(/cannot be read/);
    expect(fs.readFileSync(store.file, 'utf8')).toBe(broken);
    // Read as no peers: every token refused.
    expect(store.authenticate('Bearer clawo-peer-x')).toBeUndefined();
  });

  it('the CLI keeps the restrictions on a rotation, and peer show --json is JSON', async () => {
    const { spawnSync } = await import('node:child_process');
    const repo = path.resolve(import.meta.dirname, '..', '..');
    const file = path.join(ROOT, 'cli-peers', 'peers.json');
    const run = (...args: string[]) =>
      spawnSync(path.join(repo, 'node_modules', '.bin', 'tsx'), [path.join(repo, 'bin', 'cli.ts'), 'peer', ...args], {
        env: { ...process.env, CLAWO_PEERS_FILE: file, ...pathEnv },
        encoding: 'utf8',
        timeout: 60_000,
      });
    let pathEnv: Record<string, string> = {};
    const url = 'https://example.com/a2a/forums/agents';
    const first = run(
      'invite',
      'henry',
      '--url',
      url,
      '--publish',
      'reviewer',
      '--no-wake',
      '--rate',
      '5',
      '--max-bytes',
      '2000',
      '--expires',
      '7d',
      '--json',
    );
    expect(first.status, first.stderr).toBe(0);
    const before = JSON.parse(first.stdout).link;
    const again = run('invite', 'henry', '--url', url, '--json');
    expect(again.status, again.stderr).toBe(0);
    expect(JSON.parse(again.stdout).link).toMatchObject({
      publish: ['reviewer'],
      canWake: false,
      ratePerHour: 5,
      maxBytes: 2000,
      expiresAt: before.expiresAt,
    });
    expect(run('invite', 'henry', '--url', url, '--rate', 'abc').status).not.toBe(0);
    const shown = run('show', 'henry', '--json');
    expect(shown.status, shown.stderr).toBe(0);
    const view = JSON.parse(shown.stdout);
    expect(view.inbound).toMatchObject({ canWake: false, state: 'active' });
    expect(view.inbound.tokenHash).toBeUndefined();
    expect(shown.stdout).not.toMatch(/sha256:/);
    // No Tailscale here and no --url: no invite with a made-up address.
    pathEnv = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` };
    const nowhere = run('invite', 'carol');
    expect(nowhere.status).not.toBe(0);
    expect(nowhere.stderr).toMatch(/--url/);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).peers.carol).toBeUndefined();
  }, 120_000);
});

// ─── Limits on a message to an open task ───────────────────────────────────

describe('the limits of a link hold for messages to an open task', () => {
  it('counts them against the rate and the size', async () => {
    const bob = await side('bob');
    await startSession(bob, 'reviewer');
    bob.engines.get('reviewer')!.gate = new Promise(() => undefined);
    const { token } = bob.store.invite('alice', { publish: ['reviewer'], ratePerHour: 2, maxBytes: 20 });
    await boot(bob);
    const first = await rpc(
      bob,
      'SendMessage',
      { ...toMember('reviewer', 'one'), configuration: { returnImmediately: true } },
      token,
    );
    const task = first.body.result.task;
    const follow = (text: string) =>
      rpc(
        bob,
        'SendMessage',
        {
          message: {
            messageId: `m-${Math.random()}`,
            role: 'ROLE_USER',
            taskId: task.id,
            contextId: task.contextId,
            parts: [{ text }],
          },
          configuration: { returnImmediately: true },
        },
        token,
      );
    expect((await follow('x'.repeat(21))).body.error.message).toMatch(/too large/);
    await follow('two');
    expect((await follow('three')).body.error.message).toMatch(/rate limit: 2 messages an hour/);
  });
});
