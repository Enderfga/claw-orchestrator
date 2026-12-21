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
const { readMembers } = await import('../kernel/forum/members.js');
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

async function side(label: string, peerFetch?: (url: string, init: RequestInit) => Promise<Response>): Promise<Side> {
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
      expect([401, 404], p).toContain(res.status);
      expect(res.status === 401 || p === '/a2a/forums/agents/x', p).toBe(true);
    }
    const list = await fetch(`http://127.0.0.1:${bob.port}/session/list`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(list.status).toBe(401);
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
