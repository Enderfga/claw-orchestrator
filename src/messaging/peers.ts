/**
 * Peers: the clawo of another person, linked to this one so that the agents on
 * the two standing forums can message each other over the network, each owner
 * deciding what the other may do.
 *
 * - An **inbound link** is what a peer may do here (`clawo peer invite`): a token
 *   that opens this server's forum door and nothing else, the members it may
 *   reach (`publish`), whether its messages may start a turn of an idle member
 *   (`canWake`), a message rate and size, an expiry. The token is stored only as
 *   its sha256 and compared in constant time; revoking or rotating it takes effect
 *   at once.
 * - An **outbound link** is how this clawo reaches a peer (`clawo peer add`): the
 *   URL of its door and the token it gave, kept in an owner-only file. A member of
 *   the peer is addressed as `<peer>.<member>` (`henry.cc-rsi`) and reached through
 *   the A2A client: the post is written here first, sent as a message to the
 *   peer's door, and the answer comes back as a post from `<peer>.<member>`.
 *
 * Every post a peer's agent makes here is written by the runtime with `data.peer`,
 * under a member name whose prefix comes from the authenticated token, so a peer
 * cannot speak as a local member or as another peer.
 *
 * Transport: an outbound URL is `https://`, or `http://` to a private overlay or
 * local address (loopback, RFC 1918, 100.64.0.0/10 as Tailscale uses, Tailscale's
 * IPv6 range), which the overlay itself encrypts. It is checked when the link is
 * added and before every send.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { A2aClient } from '../a2a/client.js';
import { A2A_ERROR, A2aError, CLAWO_SESSION_EXTENSION } from '../a2a/protocol.js';
import { withFileLock } from '../kernel/file-lock.js';
import type { ForumPost } from '../kernel/forum/types.js';
import type { MessageInput } from './standing.js';
import type { Batch, DeliverOutcome, Endpoint, MemberState } from './types.js';

// ─── Names and files ───────────────────────────────────────────────────────

/** A peer's name, as its owner chooses it here. */
export const PEER_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** A peer member: `<peer>.<member>`. */
const PEER_MEMBER = /^([a-z0-9][a-z0-9-]{0,31})\.([A-Za-z0-9][A-Za-z0-9._~-]{0,127})$/;
/** The start of every peer token. */
const TOKEN_PREFIX = 'clawo-peer-';

export const DEFAULT_RATE_PER_HOUR = 30;
export const DEFAULT_MAX_BYTES = 16_384;
/** How long a peer's published members are taken as known. */
const CARD_TTL_MS = 60_000;
/** How often an open task of a peer is asked about when its stream ended without an answer. */
const POLL_MS = 20_000;
/** How long an answer is waited for, at most, on the peer's side. */
const SEND_TIMEOUT_MS = 30 * 60_000;

export function peersFile(): string {
  return process.env.CLAWO_PEERS_FILE || path.join(os.homedir(), '.claw-orchestrator', 'peers.json');
}

function tokensDirOf(file: string): string {
  return path.join(path.dirname(file), 'peer-tokens');
}

export function isPeerName(name: string): boolean {
  return PEER_NAME.test(name);
}

/** `<peer>.<member>` split, or undefined for a name that is not one. */
export function splitPeerMember(name: string): { peer: string; member: string } | undefined {
  const m = PEER_MEMBER.exec(name);
  return m ? { peer: m[1], member: m[2] } : undefined;
}

/** A sender's name as part of a member name: the forum's alphabet, at most 64 characters. */
export function sanitizeMemberPart(name: string): string {
  return name
    .replace(/[^A-Za-z0-9._~-]/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 64);
}

// ─── Records ───────────────────────────────────────────────────────────────

export interface InboundLink {
  tokenHash: string;
  /** The members the peer may reach: names, or `*` for every member. */
  publish: string[] | '*';
  canWake: boolean;
  ratePerHour: number;
  maxBytes: number;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface OutboundLink {
  url: string;
  /** The owner-only file the peer's token is in. */
  tokenFile?: string;
  /** Or the variable it is read from. */
  tokenEnv?: string;
  addedAt: string;
}

export interface PeerRecord {
  name: string;
  inbound?: InboundLink;
  outbound?: OutboundLink;
  /** A context id per (local sender, remote member): `<sender>|<member>`. */
  contexts?: Record<string, string>;
}

interface PeersFile {
  schemaVersion: 1;
  peers: Record<string, PeerRecord>;
}

export function hashToken(token: string): string {
  return `sha256:${crypto.createHash('sha256').update(token).digest('hex')}`;
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** `30d`, `12h`, `90m`: milliseconds. */
export function parseDuration(text: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*([dhm])$/i.exec(text.trim());
  if (!m) throw new Error(`a duration is a number and d, h or m (30d, 12h), not ${JSON.stringify(text)}`);
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  return Math.round(n * (unit === 'd' ? 86_400_000 : unit === 'h' ? 3_600_000 : 60_000));
}

// ─── Transport ─────────────────────────────────────────────────────────────

function ipv4Private(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number);
  if (a === 127 || a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  // 100.64.0.0/10: carrier-grade NAT, which Tailscale's addresses are in.
  return a === 100 && b >= 64 && b <= 127;
}

function ipv6Private(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (v === '::1') return true;
  // Tailscale's IPv6 range, fd7a:115c:a1e0::/48.
  return /^fd7a:115c:a1e0(:|$)/.test(v);
}

/** Whether plain HTTP to `host` stays on this machine or on a private overlay. */
export function isPrivateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '');
  if (h === 'localhost') return true;
  if (net.isIPv4(h)) return ipv4Private(h);
  if (net.isIPv6(h)) return ipv6Private(h);
  return false;
}

/** Throw unless `url` is HTTPS, or HTTP to a private overlay or local address. */
export function checkTransport(url: string): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`a peer's URL must be a URL, not ${JSON.stringify(url)}`);
  }
  if (u.username || u.password) throw new Error("a peer's URL carries no credentials");
  if (u.protocol === 'https:') return u;
  if (u.protocol === 'http:' && isPrivateHost(u.hostname)) return u;
  throw new Error(
    `a peer is reached over HTTPS, or over plain HTTP only on this machine or a private overlay (Tailscale, a LAN); ${u.protocol}//${u.host} is neither`,
  );
}

// ─── The store ─────────────────────────────────────────────────────────────

export interface InviteOptions {
  publish?: string[] | '*';
  canWake?: boolean;
  ratePerHour?: number;
  maxBytes?: number;
  expiresInMs?: number;
}

/** What a bearer token is, on a door path. */
export type PeerAuth = { peer: PeerRecord; link: InboundLink } | undefined;

/**
 * The peers of this clawo, in `peers.json` (owner-only, written whole under a lock), and their
 * outbound tokens in owner-only files beside it.
 */
export class PeerStore {
  readonly file: string;
  readonly tokensDir: string;
  private cached?: { mtimeMs: number; size: number; data: PeersFile };
  /** Inbound messages per peer in the last hour, this process. */
  private readonly sent = new Map<string, number[]>();

  constructor(file = peersFile(), tokensDir?: string) {
    this.file = file;
    this.tokensDir = tokensDir ?? tokensDirOf(file);
  }

  private read(): PeersFile {
    try {
      const st = fs.statSync(this.file);
      if (this.cached && this.cached.mtimeMs === st.mtimeMs && this.cached.size === st.size) return this.cached.data;
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as PeersFile;
      const data: PeersFile = {
        schemaVersion: 1,
        peers: raw && typeof raw.peers === 'object' && raw.peers ? raw.peers : {},
      };
      this.cached = { mtimeMs: st.mtimeMs, size: st.size, data };
      return data;
    } catch {
      return { schemaVersion: 1, peers: {} };
    }
  }

  private update<T>(fn: (peers: Record<string, PeerRecord>) => T): T {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const r = withFileLock(`${this.file}.lock`, () => {
      this.cached = undefined;
      const data = this.read();
      const out = fn(data.peers);
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      fs.chmodSync(this.file, 0o600);
      this.cached = undefined;
      return out;
    });
    if (!r.ok) throw new Error(`peers: ${r.error}`);
    return r.value;
  }

  list(): PeerRecord[] {
    return Object.values(this.read().peers).sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): PeerRecord | undefined {
    return this.read().peers[name];
  }

  /** Whether `name` is a member of a peer this clawo reaches. */
  isOutboundMember(name: string): boolean {
    const p = splitPeerMember(name);
    return !!p && !!this.get(p.peer)?.outbound;
  }

  /** Whether `name` starts with a known peer's name: a local member cannot take it. */
  collides(name: string): boolean {
    const dot = name.indexOf('.');
    return dot > 0 && !!this.get(name.slice(0, dot));
  }

  /** A new inbound link for `name` (a known peer's token is replaced: the old one stops working). Its token, once. */
  invite(name: string, opts: InviteOptions = {}): { token: string; link: InboundLink } {
    if (!isPeerName(name)) throw new Error(`a peer's name is ${PEER_NAME.source}, not ${JSON.stringify(name)}`);
    const token = `${TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
    const now = Date.now();
    const link: InboundLink = {
      tokenHash: hashToken(token),
      publish: opts.publish ?? [],
      canWake: opts.canWake ?? true,
      ratePerHour: opts.ratePerHour ?? DEFAULT_RATE_PER_HOUR,
      maxBytes: opts.maxBytes ?? DEFAULT_MAX_BYTES,
      createdAt: new Date(now).toISOString(),
      expiresAt: opts.expiresInMs ? new Date(now + opts.expiresInMs).toISOString() : null,
      revokedAt: null,
    };
    this.update((peers) => {
      const rec = peers[name] ?? { name };
      // A rotation keeps what the owner set, unless this invite says otherwise.
      const prev = rec.inbound;
      rec.inbound = {
        ...link,
        publish: opts.publish ?? prev?.publish ?? link.publish,
        canWake: opts.canWake ?? prev?.canWake ?? link.canWake,
        ratePerHour: opts.ratePerHour ?? prev?.ratePerHour ?? link.ratePerHour,
        maxBytes: opts.maxBytes ?? prev?.maxBytes ?? link.maxBytes,
      };
      Object.assign(link, rec.inbound);
      peers[name] = rec;
    });
    return { token, link };
  }

  /** The members `name` may reach. */
  publish(name: string, publish: string[] | '*'): void {
    this.update((peers) => {
      const rec = peers[name];
      if (!rec?.inbound) throw new Error(`no inbound link for ${name} (clawo peer invite ${name})`);
      rec.inbound.publish = publish;
    });
  }

  /** The inbound link of `name` dead at once (its record kept, `revokedAt` set). */
  revoke(name: string): void {
    this.update((peers) => {
      const rec = peers[name];
      if (!rec?.inbound) throw new Error(`no inbound link for ${name}`);
      rec.inbound.revokedAt = new Date().toISOString();
    });
  }

  /** Both links of `name` gone, and its outbound token file. */
  remove(name: string): void {
    const file = this.get(name)?.outbound?.tokenFile;
    this.update((peers) => {
      if (!peers[name]) throw new Error(`no peer ${name}`);
      delete peers[name];
    });
    if (file) fs.rmSync(file, { force: true });
  }

  /** The outbound link of `name`: `url` checked, the token in an owner-only file (or read from `tokenEnv`). */
  add(name: string, url: string, token: { value?: string; env?: string }): OutboundLink {
    if (!isPeerName(name)) throw new Error(`a peer's name is ${PEER_NAME.source}, not ${JSON.stringify(name)}`);
    checkTransport(url);
    let tokenFile: string | undefined;
    if (token.value !== undefined) {
      const value = token.value.trim();
      if (!value) throw new Error('the peer token is empty');
      fs.mkdirSync(this.tokensDir, { recursive: true, mode: 0o700 });
      tokenFile = path.join(this.tokensDir, name);
      fs.writeFileSync(tokenFile, value, { mode: 0o600 });
      fs.chmodSync(tokenFile, 0o600);
    } else if (!token.env) {
      throw new Error('a peer needs its token: --token-file, --token-env or --token -');
    }
    const link: OutboundLink = {
      url,
      ...(tokenFile ? { tokenFile } : {}),
      ...(token.env ? { tokenEnv: token.env } : {}),
      addedAt: new Date().toISOString(),
    };
    this.update((peers) => {
      const rec = peers[name] ?? { name };
      rec.outbound = link;
      peers[name] = rec;
    });
    return link;
  }

  /** The token this clawo sends to `name`. */
  outboundToken(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
    const link = this.get(name)?.outbound;
    if (!link) return undefined;
    if (link.tokenFile) {
      try {
        return fs.readFileSync(link.tokenFile, 'utf8').trim() || undefined;
      } catch {
        return undefined;
      }
    }
    return link.tokenEnv ? env[link.tokenEnv] || undefined : undefined;
  }

  /** The context id a local `sender` talks to `peer`'s `member` in, made on first use. */
  contextFor(peer: string, sender: string, member: string): string {
    const key = `${sender}|${member}`;
    const known = this.get(peer)?.contexts?.[key];
    if (known) return known;
    return this.update((peers) => {
      const rec = peers[peer] ?? { name: peer };
      rec.contexts ??= {};
      rec.contexts[key] ??= `${sanitizeMemberPart(sender)}-${crypto.randomBytes(6).toString('hex')}`;
      peers[peer] = rec;
      return rec.contexts[key];
    });
  }

  // ─── Inbound checks ──────────────────────────────────────────────────────

  /**
   * The peer an `Authorization` header authenticates on a door path: a live
   * inbound link whose token hash it matches. A revoked or expired link, or no
   * match, is undefined, with nothing said about which.
   */
  authenticate(authorization: string | undefined, now = Date.now()): PeerAuth {
    const m = /^Bearer\s+(\S+)$/.exec(authorization ?? '');
    if (!m || !m[1].startsWith(TOKEN_PREFIX)) return undefined;
    const hash = hashToken(m[1]);
    let found: PeerAuth;
    // Every link is compared, so the time taken says nothing about which matched.
    for (const peer of Object.values(this.read().peers)) {
      const link = peer.inbound;
      if (link && sameHash(link.tokenHash, hash)) found = { peer, link };
    }
    if (!found) return undefined;
    const { link } = found;
    if (link.revokedAt) return undefined;
    if (link.expiresAt && Date.parse(link.expiresAt) <= now) return undefined;
    return found;
  }

  /** Whether an inbound link may reach `member`. */
  mayReach(link: InboundLink, member: string): boolean {
    return link.publish === '*' || link.publish.includes(member);
  }

  /** Count one message from `peer`; throws an A2A error past its rate or size, or for content that is not text. */
  admit(peer: string, link: InboundLink, text: string, now = Date.now()): void {
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > link.maxBytes) {
      throw new A2aError(
        A2A_ERROR.InvalidParams,
        `message too large: ${bytes} bytes, this link takes at most ${link.maxBytes}`,
      );
    }
    const times = (this.sent.get(peer) ?? []).filter((t) => now - t < 3_600_000);
    if (times.length >= link.ratePerHour) {
      this.sent.set(peer, times);
      throw new A2aError(A2A_ERROR.InvalidParams, `rate limit: ${link.ratePerHour} messages an hour`);
    }
    times.push(now);
    this.sent.set(peer, times);
  }
}

let defaultStore: PeerStore | undefined;

/** The store at `peersFile()`, for code given none. */
export function peerStore(): PeerStore {
  const file = peersFile();
  if (!defaultStore || defaultStore.file !== file) defaultStore = new PeerStore(file);
  return defaultStore;
}

// ─── Outbound: reaching a peer's members ───────────────────────────────────

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** An A2A client of a peer's door: its URL held to the transport rule, its token sent only there. */
export async function connectPeer(name: string, url: string, token: string, fetchImpl?: FetchLike): Promise<A2aClient> {
  const u = checkTransport(url);
  const VAR = 'CLAWO_PEER_TOKEN';
  return A2aClient.connect(
    { name, url, tokenEnv: VAR },
    {
      env: { [VAR]: token },
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
      // Plain HTTP is taken only where checkTransport allowed it: a private overlay.
      plainHttp: u.protocol === 'http:' ? (host) => isPrivateHost(host) : undefined,
    },
  );
}

/** The members a door publishes to the holder of `client`'s token: the skills of its extended card. */
export function publishedMembers(client: A2aClient): string[] {
  return (client.card.skills ?? []).map((s) => s.id).filter((id) => id && id !== 'members');
}

/** Where an inbound link stands now. */
export function linkState(link: InboundLink, now = Date.now()): 'active' | 'revoked' | 'expired' {
  if (link.revokedAt) return 'revoked';
  if (link.expiresAt && Date.parse(link.expiresAt) <= now) return 'expired';
  return 'active';
}

/** What a peer endpoint does on this forum: post what comes back, mark what went out. */
export interface PeerHost {
  readonly forumId: string;
  /** Post a message on this forum for the runtime (a reply, a question, a notice). */
  post(input: MessageInput): ForumPost;
  /** The posts of this forum, for a reply's question. */
  findPost(id: string): ForumPost | undefined;
  logger?: { warn(msg: string): void };
}

/** A question a peer's member asked back on an open task: a local reply to it continues the task. */
interface Asked {
  taskId: string;
  contextId: string;
}

/** The plain reason a send to a peer failed, with no token or URL in it. */
export function peerFailure(peer: string, member: string, err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  if (/credential was refused|HTTP 401|HTTP 403|Unauthorized/i.test(text)) {
    return `${peer} has revoked this link or it expired`;
  }
  if (/no member .* to talk to/i.test(text)) return `no member ${member} reachable at ${peer}`;
  if (/a peer is reached over HTTPS/.test(text)) return `${peer}'s address is neither HTTPS nor a private network`;
  const rate = /rate limit: (\d+) messages an hour/.exec(text);
  if (rate) return `${peer}'s limit of ${rate[1]} messages an hour was reached`;
  const size = /message too large: (\d+) bytes, this link takes at most (\d+)/.exec(text);
  if (size) return `the message is ${size[1]} bytes; ${peer} takes at most ${size[2]}`;
  if (err instanceof A2aError) return `${peer} refused the message`;
  return `${peer} did not answer`;
}

/** A remote member's text from a stream or task: the reply artifact, or a status message. */
function textOfParts(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  return parts
    .map((p) =>
      p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string'
        ? (p as { text: string }).text
        : '',
    )
    .join('');
}

type StreamEvent = {
  task?: {
    id: string;
    contextId: string;
    status: { state: string; message?: { parts?: unknown } };
    artifacts?: Array<{ parts?: unknown }>;
  };
  statusUpdate?: { taskId: string; contextId: string; status: { state: string; message?: { parts?: unknown } } };
  artifactUpdate?: { taskId: string; artifact: { parts?: unknown }; append?: boolean };
  message?: { parts?: unknown };
};

const TERMINAL = new Set(['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED']);

/**
 * The links of this forum to its peers' doors: an A2A client per peer, the members each
 * publishes to this one (its extended card, cached), the open tasks of messages sent, and the
 * questions asked back on them.
 */
export class PeerLinks {
  private readonly clients = new Map<string, { client: A2aClient; at: number }>();
  private readonly cards = new Map<string, { members: string[]; at: number; error?: string }>();
  private readonly asked = new Map<string, Asked>();
  private readonly open = new Set<Promise<void>>();

  constructor(
    readonly store: PeerStore,
    private readonly host: PeerHost,
    private readonly opts: { fetch?: FetchLike } = {},
  ) {}

  /** Tasks this process still follows for an answer. */
  get openTasks(): number {
    return this.open.size;
  }

  /** The client of `peer`'s door, its URL checked first. */
  private async client(peer: string, fresh = false): Promise<A2aClient> {
    const link = this.store.get(peer)?.outbound;
    if (!link) throw new Error(`no outbound link to ${peer}`);
    checkTransport(link.url);
    const known = this.clients.get(peer);
    if (known && !fresh && Date.now() - known.at < CARD_TTL_MS) return known.client;
    const token = this.store.outboundToken(peer);
    if (!token) throw new Error(`the token for ${peer} cannot be read`);
    const client = await connectPeer(peer, link.url, token, this.opts.fetch);
    this.clients.set(peer, { client, at: Date.now() });
    return client;
  }

  /** The members `peer` publishes to this clawo, from its extended card (cached for a minute). */
  async members(peer: string): Promise<{ members: string[]; error?: string }> {
    const cached = this.cards.get(peer);
    if (cached && Date.now() - cached.at < CARD_TTL_MS) return cached;
    try {
      const client = await this.client(peer, true);
      const v = { members: publishedMembers(client), at: Date.now() };
      this.cards.set(peer, v);
      return v;
    } catch (err) {
      const v = { members: [], at: Date.now(), error: peerFailure(peer, '', err) };
      this.cards.set(peer, v);
      return v;
    }
  }

  /** What `members()` last found for `peer`, with no request. */
  cachedMembers(peer: string): { members: string[]; error?: string } | undefined {
    return this.cards.get(peer);
  }

  /** An endpoint for the peer member `name` (`<peer>.<member>`). */
  endpoint(name: string): PeerEndpoint {
    const p = splitPeerMember(name);
    if (!p) throw new Error(`${name} is not a peer member`);
    return new PeerEndpoint(this, p.peer, p.member, name);
  }

  /** Send one post of a local member to `peer`'s `member`; resolves once the peer accepted it. */
  async send(peer: string, member: string, name: string, post: ForumPost, text: string): Promise<void> {
    const rec = this.store.get(peer);
    if (!rec?.outbound) throw new Error(`no outbound link to ${peer}`);
    checkTransport(rec.outbound.url);
    const client = await this.client(peer);
    const question = post.re.map((id) => this.asked.get(id)).find((a): a is Asked => !!a);
    const contextId = question?.contextId ?? this.store.contextFor(peer, post.from, member);
    const message: Record<string, unknown> = {
      messageId: post.id,
      role: 'ROLE_USER',
      contextId,
      parts: [{ text }],
      ...(question
        ? { taskId: question.taskId }
        : { metadata: { [CLAWO_SESSION_EXTENSION]: { skill: member, from: post.from, timeout: SEND_TIMEOUT_MS } } }),
    };
    const it = client.stream('SendStreamingMessage', { message })[Symbol.asyncIterator]();
    const first = await it.next();
    if (first.done) throw new Error(`${peer} accepted nothing`);
    const ev = first.value as StreamEvent;
    const taskId = ev.task?.id ?? ev.statusUpdate?.taskId ?? question?.taskId;
    if (!taskId) throw new Error(`${peer} answered with no task`);
    // Accepted: the answer is followed in the background.
    const follow = this.follow(peer, name, post, client, it, taskId, contextId, ev).finally(() =>
      this.open.delete(follow),
    );
    this.open.add(follow);
  }

  /** Follow a task to its end: its answer, a question asked back, or its failure, each a post here. */
  private async follow(
    peer: string,
    name: string,
    post: ForumPost,
    client: A2aClient,
    it: AsyncIterator<unknown>,
    taskId: string,
    contextId: string,
    first: StreamEvent,
  ): Promise<void> {
    let reply = textOfParts(first.task?.artifacts?.[0]?.parts);
    let state = first.task?.status.state ?? first.statusUpdate?.status.state ?? 'TASK_STATE_SUBMITTED';
    let statusText = textOfParts(first.task?.status.message?.parts ?? first.statusUpdate?.status.message?.parts);
    const handle = (ev: StreamEvent): void => {
      if (ev.artifactUpdate) {
        const chunk = textOfParts(ev.artifactUpdate.artifact.parts);
        reply = ev.artifactUpdate.append ? reply + chunk : chunk;
      }
      if (ev.statusUpdate) {
        state = ev.statusUpdate.status.state;
        statusText = textOfParts(ev.statusUpdate.status.message?.parts);
      }
      if (ev.task) {
        state = ev.task.status.state;
        statusText = textOfParts(ev.task.status.message?.parts);
        reply = textOfParts(ev.task.artifacts?.[0]?.parts) || reply;
      }
    };
    try {
      for (;;) {
        const next = await it.next();
        if (next.done) break;
        handle(next.value as StreamEvent);
        if (TERMINAL.has(state) || state === 'TASK_STATE_INPUT_REQUIRED') break;
      }
    } catch (err) {
      this.host.logger?.warn(`[peers] ${peer}: the stream of task ${taskId} broke: ${(err as Error).message}`);
    }
    // A stream that ended before the task did: ask for it until it does.
    while (!TERMINAL.has(state) && state !== 'TASK_STATE_INPUT_REQUIRED') {
      await new Promise((r) => setTimeout(r, POLL_MS).unref());
      try {
        handle({ task: (await client.call('GetTask', { id: taskId })) as StreamEvent['task'] });
      } catch (err) {
        this.notice(post, `${peer} did not answer`);
        this.host.logger?.warn(`[peers] ${peer}: task ${taskId}: ${(err as Error).message}`);
        return;
      }
    }
    if (state === 'TASK_STATE_INPUT_REQUIRED') {
      const q = this.host.post({
        from: name,
        to: [post.from],
        text: statusText || '(a question with no text)',
        kind: 'message',
        re: [post.id],
        peer,
      });
      this.asked.set(q.id, { taskId, contextId });
      return;
    }
    if (state === 'TASK_STATE_COMPLETED') {
      this.host.post({
        from: name,
        to: [post.from],
        text: reply || '(an empty answer)',
        kind: 'reply',
        re: [post.id],
        peer,
      });
      return;
    }
    this.notice(post, statusText ? `${name}: ${statusText}` : `${name} did not answer`);
  }

  /** A notice to the sender of `post` from clawo. */
  notice(post: ForumPost, text: string): void {
    try {
      this.host.post({ from: 'orchestrator', to: [post.from], kind: 'notice', re: [post.id], text, summary: text });
    } catch (err) {
      this.host.logger?.warn(`[peers] notice to ${post.from} not posted: ${(err as Error).message}`);
    }
  }
}

/** How posts for a peer member leave this forum: each a message to the peer's door. */
export class PeerEndpoint implements Endpoint {
  readonly kind = 'remote' as const;
  readonly answerBy = 'block' as const;

  constructor(
    private readonly links: PeerLinks,
    private readonly peer: string,
    private readonly member: string,
    private readonly name: string,
  ) {}

  /** Always reachable from here: the peer's side decides whether its member is woken. */
  state(): MemberState {
    return 'idle';
  }

  async deliver(batch: Batch, opts: { wake: boolean }): Promise<DeliverOutcome> {
    // Sending is what starts the peer's member: only what may wake one goes (wake rules, policy.ts).
    if (!opts.wake) return 'pending';
    for (const post of batch.posts) {
      // What came from a peer is never passed on to one, and clawo's notices stay here.
      if (post.from === this.name || post.data?.peer || post.data?.kind === 'notice') continue;
      const text = typeof post.data?.text === 'string' ? post.data.text : post.body;
      try {
        await this.links.send(this.peer, this.member, this.name, post, text);
      } catch (err) {
        this.links.notice(post, peerFailure(this.peer, this.member, err));
      }
    }
    // Handed over, or answered with a notice: either way it is no longer waiting here.
    return { via: 'push' };
  }
}
