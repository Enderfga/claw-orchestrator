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
 * Transport: an outbound URL is `https://`, or `http://` to this machine or a
 * private network (loopback, RFC 1918, 100.64.0.0/10 as Tailscale uses, Tailscale's
 * IPv6 range). Plain HTTP is encrypted only where the network itself encrypts it
 * (a Tailscale address is; a LAN is not). It is checked when the link is added and
 * before every send.
 *
 * A message sent to a peer is a task on the peer's door. Its open tasks are kept on
 * record beside the forum (`peer-tasks.json`), so whichever process delivers follows
 * them to their end: a question the peer's member asks back, its answer, or a notice
 * that it ended without one. Each outcome is posted once, however many processes look.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { A2aClient } from '../a2a/client.js';
import { A2A_ERROR, A2aError, CLAWO_SESSION_EXTENSION } from '../a2a/protocol.js';
import { withFileLock } from '../kernel/file-lock.js';
import { recordDelivered, recordExpired } from '../kernel/forum/ledger.js';
import { pidAlive, readMembers } from '../kernel/forum/members.js';
import { forumLocation } from '../kernel/forum/store.js';
import type { ForumPost } from '../kernel/forum/types.js';
import type { MessageInput } from './standing.js';
import type { Batch, DeliverOutcome, Endpoint, MemberState } from './types.js';

// ─── Names and files ───────────────────────────────────────────────────────

/** A peer's name, as its owner chooses it here. */
export const PEER_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
/**
 * A peer member: `<peer>.<member>`, the member any name the peer's forum takes (no control
 * characters), so that every member it publishes has an address here.
 */
// eslint-disable-next-line no-control-regex
const PEER_MEMBER = /^([a-z0-9][a-z0-9-]{0,31})\.([^\x00-\x1f\x7f]{1,95})$/;
/** The start of every peer token. */
const TOKEN_PREFIX = 'clawo-peer-';

export const DEFAULT_RATE_PER_HOUR = 30;
export const DEFAULT_MAX_BYTES = 16_384;
/** How long a peer's published members are taken as known. */
const CARD_TTL_MS = 60_000;
/** How often an open task of a peer is asked about when no stream follows it. */
const POLL_MS = 20_000;
/** How long an answer is waited for, at most, on the peer's side. */
export const SEND_TIMEOUT_MS = 30 * 60_000;
/** The first wait after a failure to reach a peer about an open task, doubled on each one in a row up to the poll time. */
const FOLLOW_RETRY_MS = 1_000;
/** How long a peer has to accept a message (its first event). */
const ACCEPT_TIMEOUT_MS = 60_000;
/** The most of an answer kept: the rest is cut. */
export const MAX_ANSWER_CHARS = 256_000;
/** The most contexts one local member talks to one peer's member in at once: messages past it queue in the pair's own. */
const MAX_PARALLEL_CONTEXTS = 32;
/** The most questions a peer's member asks back in one exchange, when the peer has no inbound link here to hold them to. */
const MAX_QUESTIONS_PER_TASK = 20;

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

/**
 * A sender's name as part of a member name (`<peer>.<sender>`): its own name, without control
 * characters, at most 95 characters, so an answer addressed to it reaches the same member.
 */
export function sanitizeMemberPart(name: string): string {
  return (
    name
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x1f\x7f]/g, '')
      .trim()
      .slice(0, 95)
  );
}

/** A context id for talks of `sender`: the A2A context alphabet, with a random part. */
function contextIdFor(sender: string): string {
  const part = sender
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 48);
  return `${part || 'c'}-${crypto.randomBytes(6).toString('hex')}`;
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
  /** Made when the record is, kept across token rotations: a peer removed and invited again is another. */
  id?: string;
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

/** What tells one outbound link of a peer from the next: its URL and token. */
function linkKey(url: string, token: string): string {
  return hashToken(`${url}\n${token}`);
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
  /** How long the token works; `null`: no expiry. Absent: a new peer's never expires, a rotated one's keeps its expiry. */
  expiresInMs?: number | null;
}

function positiveInt(what: string, n: number | undefined): void {
  if (n !== undefined && !(Number.isInteger(n) && n > 0)) {
    throw new Error(`${what} is a whole number above 0, not ${String(n)}`);
  }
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

  /**
   * The file as it is now. One that cannot be read as peers is read as no peers (every token
   * refused), or, `strict`, thrown, so that nothing writes over it.
   */
  private read(strict = false): PeersFile {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.file);
    } catch {
      return { schemaVersion: 1, peers: {} };
    }
    if (this.cached && this.cached.mtimeMs === st.mtimeMs && this.cached.size === st.size) return this.cached.data;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as PeersFile;
      if (!raw || typeof raw.peers !== 'object' || !raw.peers || Array.isArray(raw.peers)) {
        throw new Error('it has no "peers" object');
      }
      const data: PeersFile = { schemaVersion: 1, peers: raw.peers };
      this.cached = { mtimeMs: st.mtimeMs, size: st.size, data };
      return data;
    } catch (err) {
      if (strict) {
        throw new Error(`${this.file} cannot be read (${(err as Error).message}); fix it or move it away`);
      }
      return { schemaVersion: 1, peers: {} };
    }
  }

  private update<T>(fn: (peers: Record<string, PeerRecord>) => T): T {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const r = withFileLock(`${this.file}.lock`, () => {
      this.cached = undefined;
      const data = this.read(true);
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

  /**
   * A new inbound link for `name`. A known peer's token is replaced (the old one stops working),
   * and what this invite does not say is kept: what it may reach, wake, rate, size and expiry (one
   * already past is not: the new link's has to be given). Its token, once.
   */
  invite(name: string, opts: InviteOptions = {}): { token: string; link: InboundLink } {
    if (!isPeerName(name)) throw new Error(`a peer's name is ${PEER_NAME.source}, not ${JSON.stringify(name)}`);
    positiveInt('the rate', opts.ratePerHour);
    positiveInt('the largest message', opts.maxBytes);
    if (opts.expiresInMs !== undefined && opts.expiresInMs !== null) positiveInt('the expiry', opts.expiresInMs);
    const token = `${TOKEN_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
    const now = Date.now();
    const link = this.update((peers) => {
      const rec = peers[name] ?? { name, id: crypto.randomBytes(6).toString('hex') };
      const prev = rec.inbound;
      if (opts.expiresInMs === undefined && prev?.expiresAt && Date.parse(prev.expiresAt) <= now) {
        throw new Error(
          `the link for ${name} expired on ${prev.expiresAt}; say how long the new one works: --expires <duration> (30d, 12h), or --expires never`,
        );
      }
      rec.inbound = {
        tokenHash: hashToken(token),
        publish: opts.publish ?? prev?.publish ?? [],
        canWake: opts.canWake ?? prev?.canWake ?? true,
        ratePerHour: opts.ratePerHour ?? prev?.ratePerHour ?? DEFAULT_RATE_PER_HOUR,
        maxBytes: opts.maxBytes ?? prev?.maxBytes ?? DEFAULT_MAX_BYTES,
        createdAt: new Date(now).toISOString(),
        expiresAt:
          opts.expiresInMs === undefined
            ? (prev?.expiresAt ?? null)
            : opts.expiresInMs === null
              ? null
              : new Date(now + opts.expiresInMs).toISOString(),
        revokedAt: null,
      };
      peers[name] = rec;
      return { ...rec.inbound };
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
      const rec = peers[name] ?? { name, id: crypto.randomBytes(6).toString('hex') };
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
      const rec = peers[peer] ?? { name: peer, id: crypto.randomBytes(6).toString('hex') };
      rec.contexts ??= {};
      rec.contexts[key] ??= contextIdFor(sender);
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

/** The tag of a door's stand-in skill, listed when it publishes nobody: not a member. */
export const PLACEHOLDER_TAG = 'placeholder';

/** The members a door publishes to the holder of `client`'s token: the skills of its extended card. */
export function publishedMembers(client: A2aClient): string[] {
  return (client.card.skills ?? [])
    .filter((s) => s && typeof s.id === 'string' && s.id && !(s.tags ?? []).includes(PLACEHOLDER_TAG))
    .map((s) => s.id);
}

/** Where an inbound link stands now. */
export function linkState(link: InboundLink, now = Date.now()): 'active' | 'revoked' | 'expired' {
  if (link.revokedAt) return 'revoked';
  if (link.expiresAt && Date.parse(link.expiresAt) <= now) return 'expired';
  return 'active';
}

/** What a peer endpoint does on this forum: post what comes back. */
export interface PeerHost {
  readonly forumId: string;
  /** The messaging this is for (`Messaging.instance`). */
  readonly instance: string;
  /** Post a message on this forum for the runtime (a reply, a question, a notice). */
  post(input: MessageInput): ForumPost;
  logger?: { warn(msg: string): void };
}

/** The plain reason a send to a peer failed, with no token or URL in it. */
export function peerFailure(peer: string, member: string, err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  if (/credential was refused|HTTP 401|HTTP 403|Unauthorized/i.test(text)) {
    return `${peer} has revoked this link or it expired`;
  }
  if (/^the token for \S+ cannot be read/.test(text)) {
    return `the token for ${peer} cannot be read by the process that delivers (its file, or its variable in that process's environment)`;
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

/**
 * Whether a send that failed may go through later (the peer cannot be reached now), rather than
 * being refused: a refusal by the peer, a closed link, or a link this side cannot use is final.
 */
export function isTransientPeerFailure(err: unknown): boolean {
  if (err instanceof A2aError) return false;
  const text = err instanceof Error ? err.message : String(err);
  return !/credential was refused|HTTP 40[13]|Unauthorized|a peer is reached over HTTPS|cannot be read|no outbound link|carries no credentials|must be a URL|over plain HTTP|answered with no task|not a peer member/i.test(
    text,
  );
}

// ─── Reading what a peer's door sends back ─────────────────────────────────

function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/** A remote member's text from a stream or task: the reply artifact, or a status message. */
function textOfParts(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  return parts.map((p) => str(obj(p)?.text) ?? '').join('');
}

/** A question of the peer's member: its post on the peer's forum, and its text. */
interface Question {
  id: string;
  text: string;
}

interface StatusSeen {
  state?: string;
  text: string;
  /**
   * The questions open on the task. A clawo door lists them under its extension; any other
   * agent's status message is one question, known by its message id.
   */
  questions: Question[];
}

/** One event or task from the peer, read field by field: nothing it sends can throw here. */
interface Seen {
  taskId?: string;
  /** The context of a task, when the event carries the task. */
  contextId?: string;
  status?: StatusSeen;
  /** The questions a task's history holds (the peer's own messages in it): none is missed for a later status. */
  asked?: Question[];
  artifact?: { text: string; append: boolean };
  /** A message given as the whole answer, with no task (SendMessage). */
  message?: string;
}

/** The questions of one message of the peer's: listed under clawo's extension, else the message itself. */
function questionsOf(msg: Record<string, unknown> | undefined): Question[] {
  const text = textOfParts(msg?.parts);
  const listed = obj(obj(msg?.metadata)?.[CLAWO_SESSION_EXTENSION])?.questions;
  const questions = Array.isArray(listed)
    ? listed
        .map((q) => obj(q))
        .filter((q): q is Record<string, unknown> => !!q && typeof q.id === 'string' && typeof q.text === 'string')
        .map((q) => ({ id: q.id as string, text: q.text as string }))
    : [];
  if (!questions.length) {
    const id = str(msg?.messageId) ?? `text:${crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)}`;
    questions.push({ id, text });
  }
  return questions;
}

function statusOf(v: unknown): StatusSeen | undefined {
  const s = obj(v);
  if (!s) return undefined;
  const msg = obj(s.message);
  return { state: str(s.state), text: textOfParts(msg?.parts), questions: questionsOf(msg) };
}

export function readEvent(raw: unknown): Seen {
  const ev = obj(raw) ?? {};
  const task = obj(ev.task);
  if (task) {
    const arts = Array.isArray(task.artifacts) ? task.artifacts : [];
    const text = textOfParts(obj(arts[0])?.parts);
    const history = Array.isArray(task.history) ? task.history : [];
    const asked = history
      .map((m) => obj(m))
      .filter((m) => m?.role === 'ROLE_AGENT')
      .flatMap((m) => questionsOf(m));
    return {
      taskId: str(task.id),
      contextId: str(task.contextId),
      status: statusOf(task.status),
      ...(asked.length ? { asked } : {}),
      ...(text ? { artifact: { text, append: false } } : {}),
    };
  }
  const su = obj(ev.statusUpdate);
  if (su) return { taskId: str(su.taskId), status: statusOf(su.status) };
  const au = obj(ev.artifactUpdate);
  if (au) {
    return {
      taskId: str(au.taskId),
      artifact: { text: textOfParts(obj(au.artifact)?.parts), append: au.append === true },
    };
  }
  const message = obj(ev.message);
  if (message) return { message: textOfParts(message.parts) };
  return {};
}

const TERMINAL = new Set(['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED']);
const INPUT_REQUIRED = 'TASK_STATE_INPUT_REQUIRED';

// ─── Open tasks ────────────────────────────────────────────────────────────

/** Questions of a peer's member not taken here: their ids at the peer, a reason code for the peer, and the reason for the sender. */
interface Refusal {
  ids: string[];
  code: 'rate' | 'size' | 'count';
  reason: string;
}

/** A message sent to a peer whose task is still open: followed to its end by whichever process delivers. */
export interface OpenTask {
  taskId: string;
  peer: string;
  /** The peer's member, and its name here (`<peer>.<member>`). */
  member: string;
  name: string;
  contextId: string;
  /** The local member that sent it. */
  sender: string;
  /** The post that started the task: the answer names it. */
  origin: string;
  /** The latest post sent into the task. */
  last: string;
  /** The questions the peer's member asked back, as posted here: a reply to one goes into the task while it is open. */
  questions: string[];
  /** The peer's questions already posted here, by their id there. */
  seen: string[];
  /** How many of them were posted. */
  asks?: number;
  /** When the task is given up. */
  deadline: number;
}

/** The open tasks of a forum's messages to peers: one file beside the forum, written whole under a lock. */
class OpenTasks {
  constructor(readonly file: string) {}

  private load(): Record<string, OpenTask> {
    try {
      return (obj(obj(JSON.parse(fs.readFileSync(this.file, 'utf8')))?.tasks) ?? {}) as Record<string, OpenTask>;
    } catch {
      return {};
    }
  }

  list(): OpenTask[] {
    return Object.values(this.load());
  }

  update<T>(fn: (tasks: Record<string, OpenTask>) => T): T {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const r = withFileLock(
      `${this.file}.lock`,
      () => {
        const tasks = this.load();
        const out = fn(tasks);
        const tmp = `${this.file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ tasks }, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, this.file);
        return out;
      },
      { waitMs: 2_000 },
    );
    if (!r.ok) throw new Error(`peer tasks: ${r.error}`);
    return r.value;
  }
}

/** A stream of a peer's door, read with a deadline and stopped for good by `abort`. */
interface Stream {
  next(deadline: number): Promise<{ value: unknown } | undefined>;
  abort(): void;
}

/** What has come back on a task so far. */
interface Answer {
  state: string;
  statusText: string;
  reply: string;
  cut: boolean;
}

export interface PeerLinksOptions {
  fetch?: FetchLike;
  /** How often a task no stream follows is asked about (tests). */
  pollMs?: number;
  /** How long a peer's member is given to answer (tests). */
  sendTimeoutMs?: number;
}

/**
 * The links of this forum to its peers' doors: an A2A client per peer, the members each
 * publishes to this one (its extended card, cached), and the open tasks of messages sent,
 * followed to their end.
 */
export class PeerLinks {
  /** By peer; `link`: the URL and token it was made with (`linkKey`), and it serves only while they are the same. */
  private readonly clients = new Map<string, { client: A2aClient; link: string; at: number }>();
  private readonly cards = new Map<string, { members: string[]; link?: string; at: number; error?: string }>();
  private readonly following = new Map<string, Promise<void>>();
  private readonly streams = new Set<Stream>();
  private readonly tasks: OpenTasks;
  private readonly pollMs: number;
  private readonly sendTimeoutMs: number;
  private closed = false;

  constructor(
    readonly store: PeerStore,
    private readonly host: PeerHost,
    private readonly opts: PeerLinksOptions = {},
  ) {
    this.tasks = new OpenTasks(path.join(forumLocation(host.forumId).store, 'peer-tasks.json'));
    this.pollMs = opts.pollMs ?? POLL_MS;
    this.sendTimeoutMs = opts.sendTimeoutMs ?? SEND_TIMEOUT_MS;
  }

  get forumId(): string {
    return this.host.forumId;
  }

  get instance(): string {
    return this.host.instance;
  }

  /** Tasks this process follows for an answer now. */
  get openTasks(): number {
    return this.following.size;
  }

  /** The open tasks on record, followed here or not. */
  openOnRecord(): OpenTask[] {
    return this.tasks.list();
  }

  /** Until every task this process follows has ended (tests). */
  async idle(): Promise<void> {
    while (this.following.size) await Promise.all([...this.following.values()]);
  }

  /** Stop following: what is open stays on record for the next process that delivers. */
  close(): void {
    this.closed = true;
    for (const s of [...this.streams]) s.abort();
  }

  warn(msg: string): void {
    this.host.logger?.warn(msg);
  }

  /** The client of `peer`'s door, its URL checked first. */
  private async client(peer: string, fresh = false): Promise<A2aClient> {
    const link = this.store.get(peer)?.outbound;
    if (!link) throw new Error(`no outbound link to ${peer}`);
    checkTransport(link.url);
    const token = this.store.outboundToken(peer);
    if (!token) throw new Error(`the token for ${peer} cannot be read`);
    const key = linkKey(link.url, token);
    const known = this.clients.get(peer);
    if (known?.link === key && !fresh && Date.now() - known.at < CARD_TTL_MS) return known.client;
    const client = await connectPeer(peer, link.url, token, this.opts.fetch);
    this.clients.set(peer, { client, link: key, at: Date.now() });
    return client;
  }

  /** The members `peer` publishes to this clawo, from its extended card (cached for a minute; the last known kept when it cannot be read). */
  async members(peer: string): Promise<{ members: string[]; error?: string }> {
    const url = this.store.get(peer)?.outbound?.url;
    const token = this.store.outboundToken(peer);
    const link = url && token ? linkKey(url, token) : undefined;
    const cached = this.cards.get(peer);
    if (cached && cached.link === link && Date.now() - cached.at < CARD_TTL_MS) return cached;
    try {
      const client = await this.client(peer, true);
      const v = { members: publishedMembers(client), link, at: Date.now() };
      this.cards.set(peer, v);
      return v;
    } catch (err) {
      const v = { members: cached?.members ?? [], link, at: Date.now(), error: peerFailure(peer, '', err) };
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

  /** A stream of `client`, aborted on its deadline, by `abort`, or when the links close. */
  private open(client: A2aClient, method: string, params: Record<string, unknown>): Stream {
    const ac = new AbortController();
    const gen = client.stream(method, params, ac.signal)[Symbol.asyncIterator]();
    const stream: Stream = {
      next: async (deadline) => {
        const step = gen.next();
        // An abort while it waits rejects it: that is not an error anyone waits for.
        step.catch(() => undefined);
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<'late'>((resolve) => {
          timer = setTimeout(() => resolve('late'), Math.max(0, deadline - Date.now()));
          timer.unref();
        });
        try {
          const r = await Promise.race([step, late]);
          if (r === 'late') {
            stream.abort();
            return undefined;
          }
          return r.done ? undefined : { value: r.value };
        } finally {
          clearTimeout(timer);
        }
      },
      abort: () => {
        this.streams.delete(stream);
        ac.abort();
      },
    };
    this.streams.add(stream);
    return stream;
  }

  /**
   * Send one post of a local member to `peer`'s `member`; resolves once the peer accepted it (its
   * task is on record and followed), throws when it did not. A reply to a question the member
   * asked back goes into that question's task.
   */
  async send(peer: string, member: string, name: string, post: ForumPost, text: string): Promise<void> {
    const client = await this.client(peer);
    const asked = this.tasks.list().find((t) => t.name === name && t.questions.some((q) => post.re.includes(q)));
    if (asked && (await this.continueTask(client, asked, post, text))) return;
    const contextId = this.freeContext(peer, this.store.contextFor(peer, post.from, member));
    const message = {
      messageId: post.id,
      role: 'ROLE_USER',
      contextId,
      parts: [{ text }],
      metadata: { [CLAWO_SESSION_EXTENSION]: { skill: member, from: post.from, timeout: this.sendTimeoutMs } },
    };
    let first: unknown;
    let stream: Stream | undefined;
    if (client.streaming) {
      stream = this.open(client, 'SendStreamingMessage', { message });
      const got = await stream.next(Date.now() + ACCEPT_TIMEOUT_MS).catch((err: unknown) => {
        stream?.abort();
        throw err;
      });
      if (!got) throw new Error(`${peer} did not take the message in time`);
      first = got.value;
    } else {
      // Where streaming is not offered: the task now, followed by asking for it.
      first = await client.call('SendMessage', { message, configuration: { returnImmediately: true } });
    }
    const seen = readEvent(first);
    if (!seen.taskId) {
      stream?.abort();
      if (seen.message !== undefined) {
        // The whole answer, with no task.
        this.post(name, post.from, seen.message, [post.id], peer);
        return;
      }
      throw new Error(`${peer} answered with no task`);
    }
    const task: OpenTask = {
      taskId: seen.taskId,
      peer,
      member,
      name,
      // A message the peer already had, sent again, is a task of the context it was first sent in.
      contextId: seen.contextId ?? contextId,
      sender: post.from,
      origin: post.id,
      last: post.id,
      questions: [],
      seen: [],
      // A sixth more than the peer's wait (35 minutes): its own failure comes first when it has one.
      deadline: Date.now() + Math.round((this.sendTimeoutMs * 7) / 6),
    };
    this.tasks.update((tasks) => {
      tasks[task.taskId] = task;
    });
    this.follow(task, { stream, first });
  }

  /**
   * The context a new message goes in: the pair's own, unless a task of it is still open. A door runs one task of a
   * context at a time, so a message behind one that is never answered would wait out that task's whole wait; it goes
   * in the first of the pair's further contexts (`<context>-2`, …) with no task open instead.
   */
  private freeContext(peer: string, base: string): string {
    const busy = new Set(
      this.tasks
        .list()
        .filter((t) => t.peer === peer)
        .map((t) => t.contextId),
    );
    if (!busy.has(base)) return base;
    for (let n = 2; n <= MAX_PARALLEL_CONTEXTS; n++) {
      const id = `${base}-${n}`;
      if (!busy.has(id)) return id;
    }
    return base;
  }

  /** A reply to a question, into its task; false when the task no longer takes one (it ended), to send it as a new message. */
  private async continueTask(client: A2aClient, task: OpenTask, post: ForumPost, text: string): Promise<boolean> {
    const message = {
      messageId: post.id,
      role: 'ROLE_USER',
      contextId: task.contextId,
      taskId: task.taskId,
      parts: [{ text }],
    };
    try {
      await client.call('SendMessage', { message, configuration: { returnImmediately: true } });
    } catch (err) {
      if (
        err instanceof A2aError &&
        (err.code === A2A_ERROR.UnsupportedOperation || err.code === A2A_ERROR.TaskNotFound)
      ) {
        return false;
      }
      throw err;
    }
    const now = this.tasks.update((tasks) => {
      const t = tasks[task.taskId];
      if (t) t.last = post.id;
      return t;
    });
    if (now) this.follow(now);
    return true;
  }

  /** Follow every open task on record that this process does not follow yet: a process that took over delivering. */
  resume(): void {
    if (this.closed) return;
    for (const t of this.tasks.list()) this.follow(t);
  }

  private follow(task: OpenTask, first?: { stream?: Stream; first: unknown }): void {
    if (this.closed || this.following.has(task.taskId)) {
      first?.stream?.abort();
      return;
    }
    const run = this.run(task, first)
      .catch((err: unknown) => this.warn(`[peers] ${task.name}: task ${task.taskId}: ${(err as Error).message}`))
      .finally(() => this.following.delete(task.taskId));
    this.following.set(task.taskId, run);
  }

  /**
   * Follow a task to its end, by its stream while there is one, else by asking for it and
   * subscribing to it again: a question asked back, its answer, or its failure, each posted
   * here once. A peer that cannot be reached is tried again until the task's deadline: its answer waits there.
   */
  private async run(task: OpenTask, first?: { stream?: Stream; first: unknown }): Promise<void> {
    const a: Answer = { state: '', statusText: '', reply: '', cut: false };
    let stream = first?.stream;
    if (first && this.apply(task, a, readEvent(first.first))) return stream?.abort();
    let failures = 0;
    let subscribe = true;
    while (!this.closed && Date.now() < task.deadline) {
      if (!stream) {
        try {
          const client = await this.client(task.peer);
          const got = await client.call('GetTask', { id: task.taskId });
          failures = 0;
          if (this.apply(task, a, readEvent({ task: got }))) return;
          if (subscribe) stream = this.open(client, 'SubscribeToTask', { id: task.taskId });
        } catch (err) {
          if (this.closed) return;
          if (!isTransientPeerFailure(err)) {
            const lost = err instanceof A2aError && err.code === A2A_ERROR.TaskNotFound;
            return this.end(task, lost ? `${task.name} did not answer` : peerFailure(task.peer, task.member, err));
          }
          this.warn(`[peers] ${task.name}: task ${task.taskId}: ${(err as Error).message}`);
          failures++;
        }
      }
      if (stream) {
        try {
          for (;;) {
            const next = await stream.next(task.deadline);
            if (!next) break;
            failures = 0;
            if (this.apply(task, a, readEvent(next.value))) return;
          }
        } catch (err) {
          if (this.closed) return;
          // A peer that cannot subscribe to a task is asked about it instead.
          if (err instanceof A2aError) subscribe = false;
          else this.warn(`[peers] ${task.name}: the stream of task ${task.taskId} broke: ${(err as Error).message}`);
        } finally {
          stream.abort();
          stream = undefined;
        }
      }
      if (this.closed) return;
      const next = failures
        ? Math.min(FOLLOW_RETRY_MS * 2 ** (failures - 1), this.pollMs)
        : subscribe
          ? 1_000
          : this.pollMs;
      const wait = Math.min(next, Math.max(0, task.deadline - Date.now()));
      await new Promise((r) => setTimeout(r, wait).unref());
    }
    if (!this.closed) this.end(task, `${task.name} did not answer`);
  }

  /** Take one event of a task; true when the task ended (its outcome posted). */
  private apply(task: OpenTask, a: Answer, seen: Seen): boolean {
    if (seen.artifact) {
      const next = seen.artifact.append ? a.reply + seen.artifact.text : seen.artifact.text;
      a.cut ||= next.length > MAX_ANSWER_CHARS;
      a.reply = next.slice(0, MAX_ANSWER_CHARS);
    }
    if (seen.status?.state) {
      a.state = seen.status.state;
      a.statusText = seen.status.text;
    }
    // Every question asked on the task is posted, the ones a later status replaced too, before its answer.
    const asked = [...(seen.asked ?? []), ...(a.state === INPUT_REQUIRED && seen.status ? seen.status.questions : [])];
    const refused = asked.length ? this.asked(task, asked) : undefined;
    if (refused) {
      // The peer is told which of its member's questions were not taken, so its member hears so too.
      void this.refuse(task, refused.ids, refused.code);
      this.end(task, refused.reason);
      return true;
    }
    if (!TERMINAL.has(a.state)) return false;
    this.settle(task, (t) => {
      const re = t.last === t.origin ? [t.origin] : [t.origin, t.last];
      if (a.state === 'TASK_STATE_COMPLETED') {
        const text = a.reply.trim()
          ? a.cut
            ? `${a.reply}\n\n[the answer was cut at ${MAX_ANSWER_CHARS} characters]`
            : a.reply
          : '(an empty answer)';
        this.post(t.name, t.sender, text, re, t.peer, 'reply');
      } else {
        const why = a.statusText.trim();
        this.notice(t.sender, re, why ? `${t.name}: ${why.slice(0, 2_000)}` : `${t.name} did not answer`);
      }
    });
    return true;
  }

  /**
   * The peer's member asks back: each question not posted yet, once, from it to the sender. A question is a message
   * the peer sends here, so it is held to the peer's inbound link (its rate and size) when there is one, and to
   * MAX_QUESTIONS_PER_TASK when there is none. Returns why a question was refused: the task ends with it.
   */
  private asked(task: OpenTask, questions: Question[]): Refusal | undefined {
    let refused: Refusal | undefined;
    const now = this.tasks.update((tasks) => {
      const t = tasks[task.taskId];
      if (!t) return undefined;
      for (const q of questions) {
        if (t.seen.includes(q.id)) continue;
        t.seen = [...t.seen, q.id].slice(-100);
        if (refused) {
          // Asked after one that was not taken: not taken either.
          refused.ids.push(q.id);
          continue;
        }
        const text = q.text.trim() ? q.text.slice(0, MAX_ANSWER_CHARS) : '(a question with no text)';
        const no = this.admitQuestion(t, text);
        if (no) {
          refused = { ...no, ids: [q.id] };
          continue;
        }
        t.asks = (t.asks ?? 0) + 1;
        const posted = this.post(t.name, t.sender, text, [t.last], t.peer, 'message');
        if (posted) t.questions = [...t.questions, posted.id].slice(-100);
      }
      return t;
    });
    if (now) Object.assign(task, now);
    return refused;
  }

  /** Why a question of the peer's in `t` is not posted, or undefined when it may be. */
  private admitQuestion(t: OpenTask, text: string): Omit<Refusal, 'ids'> | undefined {
    const link = this.store.get(t.peer)?.inbound;
    if (link && linkState(link) === 'active') {
      try {
        this.store.admit(t.peer, link, text);
        return undefined;
      } catch (err) {
        return /rate limit/.test((err as Error).message)
          ? {
              code: 'rate',
              reason: `${t.name} asked back past the ${link.ratePerHour} messages an hour this clawo takes from ${t.peer}`,
            }
          : {
              code: 'size',
              reason: `${t.name} asked back a message larger than the ${link.maxBytes} bytes this clawo takes from ${t.peer}`,
            };
      }
    }
    return (t.asks ?? 0) >= MAX_QUESTIONS_PER_TASK
      ? { code: 'count', reason: `${t.name} asked more than ${MAX_QUESTIONS_PER_TASK} questions in one exchange` }
      : undefined;
  }

  /** Cancel the peer's task, naming the questions of its member's that were not taken and why; best effort. */
  private async refuse(task: OpenTask, ids: string[], code: string): Promise<void> {
    try {
      const client = await this.client(task.peer);
      await client.call('CancelTask', {
        id: task.taskId,
        metadata: { [CLAWO_SESSION_EXTENSION]: { refused: { ids, code } } },
      });
    } catch (err) {
      this.warn(`[peers] ${task.name}: task ${task.taskId} could not be cancelled: ${(err as Error).message}`);
    }
  }

  /** Take `task` off the record, and post its outcome if this process is the one that took it. */
  private settle(task: OpenTask, outcome: (t: OpenTask) => void): void {
    this.tasks.update((tasks) => {
      const t = tasks[task.taskId];
      if (!t) return;
      delete tasks[task.taskId];
      outcome(t);
    });
  }

  /** The task given up, its sender told why. */
  private end(task: OpenTask, reason: string): void {
    this.settle(task, (t) => this.notice(t.sender, t.last === t.origin ? [t.origin] : [t.origin, t.last], reason));
  }

  private post(
    from: string,
    to: string,
    text: string,
    re: string[],
    peer: string,
    kind: 'reply' | 'message' = 'reply',
  ): ForumPost | undefined {
    try {
      return this.host.post({ from, to: [to], text, kind, re, peer });
    } catch (err) {
      this.warn(`[peers] ${from} → ${to}: not posted: ${(err as Error).message}`);
      return undefined;
    }
  }

  private notice(to: string, re: string[], text: string): void {
    try {
      this.host.post({ from: 'orchestrator', to: [to], kind: 'notice', re, text, summary: text });
    } catch (err) {
      this.warn(`[peers] notice to ${to} not posted: ${(err as Error).message}`);
    }
  }

  /** A notice to the sender of `post` from clawo. */
  noticeFor(post: ForumPost, text: string): void {
    this.notice(post.from, [post.id], text);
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

  /**
   * Reachable from here, unless the peer's agent talks to this clawo through the door of another
   * messaging, in a live process: that one holds the conversation, and hands over what answers it.
   */
  state(): MemberState {
    try {
      const m = readMembers(this.links.forumId)[this.name];
      const host = m?.kind === 'remote' && m.remote?.peer === this.peer ? m.host : undefined;
      if (host && host.instance !== this.links.instance && pidAlive(host.pid)) return 'absent';
    } catch {
      // No record: reached from here.
    }
    return 'idle';
  }

  /**
   * Each post as a message to the peer's door, recorded delivered once the peer took it. A peer
   * that cannot be reached now leaves the rest waiting ('failed': tried again later, until they
   * expire); a refusal is final, recorded as not delivered, and its sender is told why.
   */
  async deliver(batch: Batch, opts: { wake: boolean }): Promise<DeliverOutcome> {
    // Sending is what starts the peer's member: only what may wake one goes (wake rules, policy.ts).
    if (!opts.wake) return 'pending';
    const forumId = this.links.forumId;
    const done: string[] = [];
    try {
      for (const post of batch.posts) {
        // What came from a peer is never passed on to one, and clawo's notices stay here.
        if (post.from === this.name || post.data?.peer || post.data?.kind === 'notice') {
          done.push(post.id);
          continue;
        }
        const text = typeof post.data?.text === 'string' ? post.data.text : post.body;
        try {
          await this.links.send(this.peer, this.member, this.name, post, text);
          done.push(post.id);
        } catch (err) {
          if (isTransientPeerFailure(err)) {
            this.links.warn(`[peers] ${this.name}: ${post.id} not taken now: ${(err as Error).message}`);
            return 'failed';
          }
          recordExpired(forumId, this.name, [post.id]);
          this.links.noticeFor(post, peerFailure(this.peer, this.member, err));
        }
      }
    } finally {
      if (done.length) recordDelivered(forumId, this.name, done, 'push');
    }
    return { via: 'push', recorded: true };
  }
}
