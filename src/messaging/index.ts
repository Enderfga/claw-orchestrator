/**
 * clawo's messaging: one forum (the standing forum, `fm-agents`) where every
 * agent that is not in a run is a member — clawo's plain sessions in any clawo
 * process, interactive agents in terminal panes, remote agents — and one
 * deliverer per process that hands each member what is waiting for it, in the
 * way that member can take it.
 *
 * The session manager holds one `Messaging`. A session joins as it starts and
 * leaves as it stops. Every turn of a session carries the messages waiting for
 * it (`turnInbox`), recorded handed over as the turn is dispatched (`handed`)
 * and settled when it ends (`turnEnded`). Between turns, the deliverer hands
 * them over itself: mid-turn where the engine takes it, or as a turn of the
 * session's own where the wake rules allow (policy.ts). An answer is a
 * `<new-forum-post>` block in the reply (`replyRelay`); a turn started for one
 * sender's messages that answers with no block sends its reply back as the answer.
 */

import crypto from 'node:crypto';
import { MAX_INBOX_SIZE } from '../constants.js';
import { agentBlocks, BlockRelay, withoutBlocks } from '../kernel/forum/grammar.js';
import {
  lastPostId,
  messagesFor,
  pendingByMember,
  pendingFor,
  recordDelivered,
  recordExpired,
  recordSettled,
  tryClaimSync,
  type Pending,
} from '../kernel/forum/ledger.js';
import {
  pidAlive,
  readMembers,
  removeMember,
  updateMembers,
  upsertMember,
  type MemberRecord,
} from '../kernel/forum/members.js';
import { blockText, NEW_POST_TAG, replyBlockOf, type ReplyBlock } from '../kernel/forum/post.js';
import { forumRuntimeAppend } from '../kernel/forum/post.js';
import { addStandaloneMember, ForumBusyError, recordRuntimeEvents, viewOf } from '../kernel/forum/store.js';
import type { ForumPost } from '../kernel/forum/types.js';
import { isReservedForumName } from '../kernel/forum/types.js';
import { isVouched } from '../kernel/forum/view.js';
import fs from 'node:fs';
import path from 'node:path';
import { forumLocation } from '../kernel/forum/store.js';
import { TtyEndpoint } from './adapters/tty.js';
import { claudeSessionStatus } from './tty.js';
import { Deliverer } from './deliverer.js';
import {
  clearPending,
  clearSessionBusy,
  isBusyMarked,
  isSessionBusyMarked,
  markSessionBusy,
  memberKey,
  paneKey,
  pendingMarkerPath,
} from './markers.js';
import { WakePolicy } from './policy.js';
import { PeerLinks, peerStore, splitPeerMember, type PeerEndpoint, type PeerStore } from './peers.js';
import { deliveryStateOf } from '../kernel/forum/ledger.js';
import {
  ensureStandingForum,
  isScriptPost,
  kindOf,
  postMessage,
  renderMessages,
  standingForumId,
  textOf,
  viewOfMessage,
  type MessageInput,
} from './standing.js';
import type { Batch, DeliverOutcome, Endpoint, MemberState, MessageView } from './types.js';

export * from './types.js';
export { standingForumId } from './standing.js';

/** Default time a message waits to be handed over before it expires. */
export const DEFAULT_EXPIRE_MS = 6 * 3600_000;
/** `CLAWO_MESSAGE_EXPIRE_HOURS`: how long a message waits to be handed over (fractions allowed). */
function expireMsFromEnv(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const hours = Number(env.CLAWO_MESSAGE_EXPIRE_HOURS);
  return Number.isFinite(hours) && hours > 0 ? Math.round(hours * 3600_000) : undefined;
}

/** How often the delivery lease is kept fresh, and how old it is when nobody holds it. */
const LEASE_BEAT_MS = 5_000;
const LEASE_STALE_MS = 15_000;

/** How often the messages and records of members no process delivers to are looked at. */
const TIDY_MS = 60_000;
/** A message this long past its time is recorded expired with no notice: it is no news to its sender. */
const STALE_NOTICE_MS = 24 * 3600_000;

/** How often a post nobody waits for is tried while the forum is busy, and how long between two tries. */
const BUSY_TRIES = 5;
const BUSY_RETRY_MS = 1_000;

/** What the session manager does for messaging. */
export interface SessionHost {
  /** Where the session is: absent (stopped, starting), idle, or in a turn. */
  state(session: string): MemberState;
  /** Whether its engine takes input mid-turn. */
  canSteer(session: string): boolean;
  /** Hand text to its turn in flight; false when it could not. */
  steer(session: string, text: string): Promise<boolean>;
  /**
   * Start a turn of the session for the messages waiting for it (the turn's
   * message is empty; the turn carries them as every turn does). Resolves once
   * dispatched; rejects when it could not start (a spend cap, a stopped session).
   */
  startTurn(session: string): Promise<void>;
  /** The engine and read-only flag, for the member record. */
  describe(session: string): { engine?: string; readOnly?: boolean } | undefined;
}

/** A turn's messages: the text it carries, their ids, and who an answer goes to. */
export interface TurnInbox {
  text: string;
  ids: string[];
  /** The sender of every message in it, when there is one: an answer with no `re` goes there. */
  replyTo?: string;
}

/** What a session wrote in a turn, as the session manager hands it over when the turn ends. */
export interface TurnEnd {
  turn?: string;
  text?: string;
  error?: string;
  /** The turn was started for its messages (its own message was empty). */
  forMessages?: boolean;
  /** What the turn's inbox carried (`turnInbox`). */
  inbox?: TurnInbox;
}

export interface MessagingOptions {
  logger?: { warn(msg: string): void; info?(msg: string): void };
  expireMs?: number;
  forumId?: string;
  /** This clawo's peers (peers.ts); default the store at `peersFile()`. */
  peers?: PeerStore;
  /** How the peer links reach a peer's door (tests). */
  peerFetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** How often an open task of a peer is asked about, and how long a peer's member is given to answer (tests). */
  peerTiming?: { pollMs?: number; sendTimeoutMs?: number };
}

export interface SendResult {
  post: ForumPost;
  /** Recipients it was handed to now (a peer's member: its peer took it). */
  delivered: string[];
  /** Recipients it waits for. */
  queued: string[];
  /** Recipients that refused it (a peer's member: its peer said no), and why; the sender was sent a notice too. */
  refused?: Array<{ to: string; reason: string }>;
}

/** A member as `who` lists it. */
export interface MemberView {
  name: string;
  /** `peer`: a member of a peer's forum, as the peer publishes it to this one (`<peer>.<member>`). */
  kind: MemberRecord['kind'] | 'peer';
  /** The peer a `peer` member is reached at, or a remote member came from. */
  peer?: string;
  state: MemberState;
  /** A session's name, when it differs from its member name (`name~pid`). */
  session?: string;
  engine?: string;
  agent?: string;
  where?: string;
  pending: number;
  local: boolean;
}

class SessionEndpoint implements Endpoint {
  readonly kind = 'session' as const;
  readonly answerBy = 'block' as const;

  constructor(
    private readonly host: SessionHost,
    private readonly session: string,
  ) {}

  state(): MemberState {
    return this.host.state(this.session);
  }

  async deliver(batch: Batch, opts: { wake: boolean }): Promise<DeliverOutcome> {
    const state = this.host.state(this.session);
    if (state === 'busy') {
      if (!this.host.canSteer(this.session)) return 'pending';
      const ok = await this.host.steer(this.session, batch.text).catch(() => false);
      return ok ? { via: 'push' } : 'pending';
    }
    if (state !== 'idle' || !opts.wake) return 'pending';
    try {
      // The turn carries the messages and records them handed over as it is dispatched.
      await this.host.startTurn(this.session);
      return { via: 'turn', recorded: true };
    } catch {
      return 'failed';
    }
  }
}

export class Messaging {
  readonly forumId: string;
  readonly expireMs: number;
  private readonly logger?: MessagingOptions['logger'];
  private readonly deliverer: Deliverer;
  /** Session → member name (the same, or `name~pid` when another process has the name). */
  private readonly memberOf = new Map<string, string>();
  private readonly sessionOf = new Map<string, string>();
  /** Posts in a turn being composed, by member: no one else hands them over meanwhile. */
  private readonly inFlight = new Map<string, Set<string>>();
  /** Members of this process marked in a turn for other processes (`busy/<member key>`). */
  private readonly busyMarked = new Set<string>();
  private host?: SessionHost;
  private closed = false;
  /** Terminal agents this process delivers to while it holds the forum's delivery lease, by name: their agent pid. */
  private readonly ttyRegistered = new Map<string, number>();
  private leaseTimer?: NodeJS.Timeout;
  private holdsLease = false;
  private lastTidy = 0;
  /** This messaging, among others on the forum in this process or another: whose door holds a peer's conversation. */
  readonly instance = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  /** This clawo's peers, and the links to their doors. */
  readonly peers: PeerStore;
  readonly peerLinks: PeerLinks;
  /** The endpoints of the peer members this process has sent to. */
  private readonly peerEndpoints = new Map<string, PeerEndpoint>();
  /** Peer members posts were sent to, and how far the forum's posts were read for them. */
  private readonly peerNames = new Set<string>();
  private peerScan = 0;

  constructor(opts: MessagingOptions = {}) {
    this.forumId = opts.forumId ?? standingForumId();
    this.expireMs = opts.expireMs ?? expireMsFromEnv() ?? DEFAULT_EXPIRE_MS;
    this.logger = opts.logger;
    this.peers = opts.peers ?? peerStore();
    this.peerLinks = new PeerLinks(
      this.peers,
      {
        forumId: this.forumId,
        instance: this.instance,
        post: (input) => this.send(input, { admit: false }).post,
        logger: opts.logger,
      },
      { ...(opts.peerFetch ? { fetch: opts.peerFetch } : {}), ...opts.peerTiming },
    );
    this.deliverer = new Deliverer(this.forumId, {
      expireMs: this.expireMs,
      policy: new WakePolicy(),
      inFlight: (member) => this.inFlight.get(member),
      onExpired: (member, posts) => this.noticeExpired(member, posts),
      onNothingPending: (member) => this.clearMarkers(member),
      logger: this.logger,
    });
  }

  get policy(): WakePolicy {
    return this.deliverer.policy;
  }

  // ─── Membership ─────────────────────────────────────────────────────────

  /** Put a session of this process on the forum; its member name (the session's, unless another process has it). */
  join(
    session: string,
    host: SessionHost,
    opts: { resumed?: boolean; engine?: string; readOnly?: boolean } = {},
  ): string {
    if (this.closed) throw new Error('messaging is closed');
    this.host = host;
    const existing = this.memberOf.get(session);
    if (existing) return existing;
    ensureStandingForum(this.forumId);
    let name = session;
    const other = readMembers(this.forumId)[session];
    if (other && other.kind === 'session' && other.host && other.host.pid !== process.pid && pidAlive(other.host.pid)) {
      name = `${session}~${process.pid}`;
    } else if (other && other.kind !== 'session') {
      name = `${session}~${process.pid}`;
    }
    // A name that starts with a peer's (`henry.x`) belongs to that peer's agents.
    if (this.peers.collides(name)) name = `${session.replace(/\./g, '-')}~${process.pid}`;
    const d = host.describe(session) ?? { engine: opts.engine, readOnly: opts.readOnly };
    upsertMember(this.forumId, {
      name,
      kind: 'session',
      host: { pid: process.pid },
      session: { session, ...(d?.engine ? { engine: d.engine } : {}), ...(d?.readOnly ? { readOnly: true } : {}) },
    });
    this.memberOf.set(session, name);
    this.sessionOf.set(name, session);
    // A marker an earlier host of the name left as it died says nothing of this one.
    clearSessionBusy(this.forumId, name);
    this.busyMarked.delete(name);
    this.syncBusy(session);
    // A session resumed after its process died gets once more what its unfinished turns took.
    this.deliverer.add(name, new SessionEndpoint(host, session), { includeUnsettled: opts.resumed ?? true });
    return name;
  }

  /**
   * Take a session off the forum. `expire`: its conversation is over; what it
   * has not had is no longer its mail (its senders are told), and a later session under the name starts with none.
   */
  leave(session: string, opts: { expire?: boolean } = {}): void {
    const name = this.memberOf.get(session);
    if (!name) return;
    this.memberOf.delete(session);
    this.sessionOf.delete(name);
    this.inFlight.delete(name);
    this.deliverer.remove(name);
    this.busyMarked.delete(name);
    clearSessionBusy(this.forumId, name);
    try {
      if (opts.expire) this.returnMail(name);
      const upTo = opts.expire ? lastPostId(this.forumId) : undefined;
      recordRuntimeEvents(this.forumId, [
        {
          ts: new Date().toISOString(),
          type: 'leave',
          who: name,
          ...(opts.expire ? { expire: true } : {}),
          ...(upTo ? { upTo } : {}),
        },
      ]);
      if (opts.expire) removeMember(this.forumId, name);
      // Kept on record (its mail waits for it), but no process runs it now.
      else
        updateMembers(this.forumId, (members) => {
          if (members[name]?.host?.pid === process.pid) delete members[name].host;
        });
    } catch (err) {
      this.logger?.warn(`[messaging] ${session}: leave not recorded: ${(err as Error).message}`);
    }
  }

  /** What waits for a session whose conversation is over goes to nobody: recorded so, and its senders told. */
  private returnMail(name: string): void {
    const { pending } = pendingFor(this.forumId, name);
    if (!pending.length) return;
    recordExpired(
      this.forumId,
      name,
      pending.map((p) => p.id),
    );
    this.noticeUndelivered(name, pending, 'was not handed over: the session was stopped.');
  }

  isMember(session: string): boolean {
    return this.memberOf.has(session);
  }

  /** The marker file a session's engine hook tests before it asks for messages. */
  pendingMarker(session: string): string | undefined {
    const name = this.memberOf.get(session);
    return name ? pendingMarkerPath(this.forumId, memberKey(name)) : undefined;
  }

  /** The member name of a session of this process. */
  memberName(session: string): string | undefined {
    return this.memberOf.get(session);
  }

  close(): void {
    for (const s of [...this.memberOf.keys()]) this.leave(s);
    this.stopTtyDelivery();
    this.deliverer.stop();
    this.peerLinks.close();
    this.closed = true;
  }

  // ─── Terminal agents ────────────────────────────────────────────────────

  /**
   * Deliver to the forum's interactive agents in terminals from this process, while it holds the
   * forum's delivery lease (one process at a time; `clawo serve`, an MCP server, or a `clawo msg
   * deliver` started when no clawo process ran). The lease is a file with the holder's pid, kept
   * fresh every few seconds; one whose holder is gone, or that went stale, is taken over.
   */
  startTtyDelivery(): void {
    if (this.leaseTimer || this.closed) return;
    const beat = (): void => {
      try {
        for (const session of this.memberOf.keys()) this.syncBusy(session);
        this.holdsLease = this.takeLease();
        if (this.holdsLease) {
          this.syncTtyMembers();
          this.syncPeerMembers();
          if (Date.now() - this.lastTidy >= TIDY_MS) {
            this.lastTidy = Date.now();
            this.tidyUnreached();
          }
        } else this.dropTtyMembers();
      } catch (err) {
        this.logger?.warn(`[messaging] terminal delivery: ${(err as Error).message}`);
      }
    };
    beat();
    this.leaseTimer = setInterval(beat, LEASE_BEAT_MS);
    this.leaseTimer.unref();
  }

  /** Whether this process delivers to terminal agents now. */
  get deliversToTerminals(): boolean {
    return this.holdsLease;
  }

  stopTtyDelivery(): void {
    if (this.leaseTimer) clearInterval(this.leaseTimer);
    this.leaseTimer = undefined;
    this.dropTtyMembers();
    if (this.holdsLease) {
      try {
        const f = this.leasePath();
        if (Number(fs.readFileSync(f, 'utf8').trim()) === process.pid) fs.unlinkSync(f);
      } catch {
        // Taken over or gone.
      }
    }
    this.holdsLease = false;
  }

  private leasePath(): string {
    return path.join(forumLocation(this.forumId).store, 'deliverer.lease');
  }

  /** Hold the lease: keep ours fresh, or take one nobody holds. */
  private takeLease(): boolean {
    ensureStandingForum(this.forumId);
    const file = this.leasePath();
    try {
      const st = fs.statSync(file);
      const pid = Number(fs.readFileSync(file, 'utf8').trim());
      if (pid === process.pid) {
        const now = new Date();
        fs.utimesSync(file, now, now);
        return true;
      }
      if (pidAlive(pid) && Date.now() - st.mtimeMs < LEASE_STALE_MS) return false;
    } catch {
      // None yet.
    }
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, String(process.pid), { mode: 0o600 });
    fs.renameSync(tmp, file);
    // Two takers at once: the one whose write landed last holds it.
    return Number(fs.readFileSync(file, 'utf8').trim()) === process.pid;
  }

  /** An endpoint for every terminal agent on record (a new one when its agent restarted); those gone, pruned once nothing waits for them. */
  private syncTtyMembers(): void {
    const members = readMembers(this.forumId);
    for (const m of Object.values(members)) {
      if (m.kind !== 'tty' || !m.tty) continue;
      if (!pidAlive(m.tty.agentPid) && pendingFor(this.forumId, m.name).pending.length === 0) {
        removeMember(this.forumId, m.name);
        continue;
      }
      if (this.ttyRegistered.get(m.name) === m.tty.agentPid) continue;
      this.deliverer.add(m.name, new TtyEndpoint(this.forumId, m));
      this.ttyRegistered.set(m.name, m.tty.agentPid);
    }
    for (const name of [...this.ttyRegistered.keys()]) {
      if (members[name]?.kind === 'tty') continue;
      this.deliverer.remove(name);
      this.ttyRegistered.delete(name);
    }
  }

  /**
   * For members no process delivers to (a stopped session, a remote agent whose door let it go): what
   * waited past its time expires and its sender is told, as a deliverer does it for the rest; and a
   * remote agent not seen for that long, with nothing waiting, goes off the record. It is back on it
   * with its next message.
   */
  private tidyUnreached(): void {
    const members = readMembers(this.forumId);
    const waiting = pendingByMember(this.forumId, { expireMs: this.expireMs });
    const reached = (name: string): boolean =>
      this.deliverer.has(name) ||
      members[name]?.kind === 'tty' ||
      pidAlive(members[name]?.host?.pid) ||
      isReservedForumName(name);
    for (const [name, { expired }] of waiting) {
      if (!expired.length || reached(name)) continue;
      const taken = tryClaimSync(this.forumId, name, () => {
        const late = pendingFor(this.forumId, name, { expireMs: this.expireMs }).expired;
        recordExpired(
          this.forumId,
          name,
          late.map((p) => p.id),
        );
        return late;
      });
      const fresh = Date.now() - this.expireMs - STALE_NOTICE_MS;
      if (taken.ok) {
        this.noticeExpired(
          name,
          taken.value.filter((p) => Date.parse(p.ts) > fresh),
        );
      }
    }
    const before = Date.now() - this.expireMs;
    const gone = (m: MemberRecord): boolean =>
      m.kind === 'remote' &&
      !pidAlive(m.host?.pid) &&
      Date.parse(m.lastSeen) < before &&
      !waiting.get(m.name)?.pending.length;
    if (!Object.values(members).some(gone)) return;
    updateMembers(this.forumId, (now) => {
      for (const m of Object.values(now)) if (gone(m)) delete now[m.name];
    });
  }

  private dropTtyMembers(): void {
    for (const name of this.ttyRegistered.keys()) this.deliverer.remove(name);
    this.ttyRegistered.clear();
    for (const [name, ep] of this.peerEndpoints) if (this.deliverer.endpoint(name) === ep) this.deliverer.remove(name);
  }

  /**
   * Members of the peers this clawo reaches that posts were sent to: their endpoints, registered once
   * (every post read once per process, however old), and the open tasks of messages sent to them,
   * followed here.
   */
  private syncPeerMembers(): void {
    if (!this.peers.list().some((p) => p.outbound)) return;
    const posts = viewOf(this.forumId).posts;
    if (this.peerScan > posts.length) this.peerScan = 0;
    for (const p of posts.slice(this.peerScan)) {
      for (const name of p.direct ?? []) {
        if (!this.peerNames.has(name) && this.peers.isOutboundMember(name)) this.peerNames.add(name);
      }
    }
    this.peerScan = posts.length;
    for (const name of this.peerNames) this.addPeerEndpoint(name);
    this.peerLinks.resume();
  }

  /** The endpoint of a member of a peer this clawo reaches (`<peer>.<member>`). */
  peerEndpoint(name: string): PeerEndpoint | undefined {
    if (!this.peers.isOutboundMember(name)) return undefined;
    let ep = this.peerEndpoints.get(name);
    if (!ep) {
      ep = this.peerLinks.endpoint(name);
      this.peerEndpoints.set(name, ep);
    }
    return ep;
  }

  /**
   * Deliver to the peer member `name` from this process. A door's endpoint for the same name (the
   * peer's agent wrote here first) is kept: it sends on through this one what answers no open task.
   */
  private addPeerEndpoint(name: string): boolean {
    if (this.deliverer.has(name)) return true;
    const ep = this.peerEndpoint(name);
    if (!ep) return false;
    this.deliverer.add(name, ep);
    return true;
  }

  /** A door let `name` go: deliver to it as a peer member again, if this process delivers. */
  resumePeerDelivery(name: string): void {
    if (this.holdsLease) this.addPeerEndpoint(name);
  }

  /**
   * Hand peer members what waits for them now, from this process (a `clawo msg deliver`), and
   * whether this process still follows a task of a peer for its answer.
   */
  async deliverToPeers(names?: string[]): Promise<boolean> {
    this.syncPeerMembers();
    for (const n of names ?? []) this.addPeerEndpoint(n);
    await Promise.all([...this.peerEndpoints.keys()].map((n) => this.deliverer.pump(n)));
    return this.peerLinks.openTasks > 0;
  }

  /** Hand terminal agents what waits for them now, from this process (a `clawo msg` with no clawo running). */
  async deliverToTerminals(names?: string[]): Promise<void> {
    this.syncTtyMembers();
    const which = names ?? [...this.ttyRegistered.keys()];
    await Promise.all(which.filter((n) => this.ttyRegistered.has(n)).map((n) => this.deliverer.pump(n)));
  }

  // ─── Turns ──────────────────────────────────────────────────────────────

  /**
   * The messages a turn of `session` carries: everything waiting for it, held
   * for this turn until `handed` (dispatched) or `released` (not sent).
   */
  turnInbox(session: string): TurnInbox | undefined {
    const name = this.memberOf.get(session);
    if (!name) return undefined;
    const held = this.inFlight.get(name);
    const { pending } = pendingFor(this.forumId, name, { expireMs: this.expireMs });
    const posts = held?.size ? pending.filter((p) => !held.has(p.id)) : pending;
    if (posts.length === 0) return undefined;
    let set = held;
    if (!set) this.inFlight.set(name, (set = new Set()));
    for (const p of posts) set.add(p.id);
    const senders = new Set(posts.map((p) => p.from));
    return {
      text: renderMessages(this.forumId, posts, 'block'),
      ids: posts.map((p) => p.id),
      // A script takes no answer.
      ...(senders.size === 1 && !isScriptPost(posts[0]) ? { replyTo: posts[0].from } : {}),
    };
  }

  /** The turn carrying these messages was dispatched: they are handed over with it. */
  handed(session: string, ids: string[], turn: string): void {
    const name = this.memberOf.get(session);
    if (!name || ids.length === 0) return;
    recordDelivered(this.forumId, name, ids, 'turn', turn);
    this.release(name, ids);
  }

  /**
   * The turn carrying these messages was not sent: they wait again, for the deliverer's next look
   * (not at once: a turn that could not start now, a spend cap say, would not start a moment later).
   */
  released(session: string, ids: string[]): void {
    const name = this.memberOf.get(session);
    if (name) this.release(name, ids);
  }

  private release(name: string, ids: string[]): void {
    const set = this.inFlight.get(name);
    if (!set) return;
    for (const id of ids) set.delete(id);
    if (set.size === 0) this.inFlight.delete(name);
  }

  /** A new turn id. */
  static turnId(): string {
    return `t-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  }

  /**
   * A turn of `session` ended: what it was handed over with is settled, the
   * blocks of its reply not posted while it streamed are posted, and a turn
   * started for one sender's messages that wrote no block answers with its text.
   */
  turnEnded(session: string, end: TurnEnd, relay?: MessageRelay): void {
    const name = this.memberOf.get(session);
    if (!name) return;
    if (end.turn && end.inbox?.ids.length) recordSettled(this.forumId, name, end.turn, !end.error);
    if (!end.error && end.text) {
      const r = relay ?? this.replyRelay(session, { replyTo: end.inbox?.replyTo, answers: end.inbox?.ids });
      r?.take(end.text);
      const to = end.inbox?.replyTo;
      if (r && r.posted === 0 && end.forMessages && to && end.inbox?.ids.length && this.wasMessage(end.inbox.ids)) {
        const answer = withoutBlocks(end.text, agentBlocks(end.text, [NEW_POST_TAG], { anywhere: true })).trim();
        if (answer) {
          const re = end.inbox.ids;
          this.sendSoon(
            `the answer of ${session} to ${to}`,
            () => this.send({ from: name, to: [to], text: answer, kind: 'reply', re }).post,
          );
        }
      }
    }
    // Idle now, or soon: whatever came meanwhile goes in.
    this.deliverer.kick(name);
  }

  /** Whether the turn carried a message written to this member alone: a question, not an announcement to many. */
  private wasMessage(ids: string[]): boolean {
    const byId = new Map(viewOf(this.forumId).posts.map((p) => [p.id, p]));
    return ids.some((id) => {
      const p = byId.get(id);
      return !!p && kindOf(p) === 'message' && (p.direct?.length ?? 0) === 1;
    });
  }

  /**
   * What an engine hook of `session` hands its agent now (before a model call, after a tool call, as
   * a turn ends): the messages waiting for it, recorded handed over by the hook. Undefined when none.
   * Only in a turn: an idle session gets them with its next turn, or a turn of its own.
   */
  claimForHook(session: string): string | undefined {
    const name = this.memberOf.get(session);
    if (!name || !this.host || this.host.state(session) !== 'busy') return undefined;
    const held = this.inFlight.get(name);
    const { pending } = pendingFor(this.forumId, name, { expireMs: this.expireMs });
    const posts = held?.size ? pending.filter((p) => !held.has(p.id)) : pending;
    if (posts.length === 0) return undefined;
    const text = renderMessages(this.forumId, posts, 'block');
    recordDelivered(
      this.forumId,
      name,
      posts.map((p) => p.id),
      'hook',
    );
    clearPending(this.forumId, memberKey(name));
    return text;
  }

  /** Nothing waits for `member`: its hooks' pending markers go. */
  private clearMarkers(member: string): void {
    clearPending(this.forumId, memberKey(member));
    const pane = readMembers(this.forumId)[member]?.tty?.pane;
    if (pane) clearPending(this.forumId, paneKey(pane));
  }

  /** The session may be idle now: hand it what waits. */
  idle(session: string): void {
    const name = this.memberOf.get(session);
    this.syncBusy(session);
    if (name) this.deliverer.kick(name);
  }

  /**
   * Write down for other processes whether a session of this one is in a turn, as its host says now
   * (`busy/<member key>`, read by their `who`). Called as a turn starts and ends; the lease beat
   * catches turns the engine starts itself. Costs a file write only when the state changed.
   */
  syncBusy(session: string): void {
    const name = this.memberOf.get(session);
    if (!name || !this.host) return;
    const busy = this.host.state(session) === 'busy';
    if (busy === this.busyMarked.has(name)) return;
    if (busy) {
      markSessionBusy(this.forumId, name);
      this.busyMarked.add(name);
    } else {
      clearSessionBusy(this.forumId, name);
      this.busyMarked.delete(name);
    }
  }

  // ─── Answers ────────────────────────────────────────────────────────────

  /**
   * The relay of one turn of `session`: each `<new-forum-post>` block in what it
   * writes is posted once — to the names in its `to`, or as an answer to the
   * sender of the message its `re` names, or else to `replyTo`.
   */
  replyRelay(session: string, opts: { replyTo?: string; answers?: string[] } = {}): MessageRelay | undefined {
    const name = this.memberOf.get(session);
    if (!name || isReservedForumName(name)) return undefined;
    return new MessageRelay((block, text) =>
      this.sendSoon(`a message block of ${name}`, () => this.postBlock(name, block, text, opts.replyTo, opts.answers)),
    );
  }

  /**
   * Make a post nobody waits for an error from. A busy forum is tried again a moment later (`later`);
   * any other failure is logged: it is never the failure of the turn the post came from.
   */
  private sendSoon(
    what: string,
    post: () => ForumPost | undefined,
    tries = BUSY_TRIES,
  ): ForumPost | 'later' | undefined {
    try {
      return post();
    } catch (err) {
      if (err instanceof ForumBusyError && tries > 1) {
        setTimeout(() => this.sendSoon(what, post, tries - 1), BUSY_RETRY_MS);
        return 'later';
      }
      this.logger?.warn(`[messaging] ${what} was not sent: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * One block of `from`'s reply as a post, with its whole text. `replyTo`, `answers`: the sender of the messages the turn
   * carried and their ids, for an answer that names no message of its own.
   */
  private postBlock(
    from: string,
    block: ReplyBlock,
    text: string,
    replyTo?: string,
    answers?: string[],
  ): ForumPost | undefined {
    const members = readMembers(this.forumId);
    if (block.to?.length) {
      const to = block.to.map((n) => this.resolve(n, members)).filter((n): n is string => !!n && n !== from);
      if (!to.length) {
        this.logger?.warn(`[messaging] ${from}: a message block names nobody on the forum (${block.to.join(', ')})`);
        return undefined;
      }
      // Written in a turn that carried messages from its recipients: those are what it was written during.
      const byId = answers?.length ? new Map(viewOf(this.forumId).posts.map((p) => [p.id, p])) : undefined;
      const during = (answers ?? []).filter((id) => {
        const p = byId?.get(id);
        return !!p && to.includes(p.from);
      });
      return this.send({
        from,
        to,
        text,
        kind: 'message',
        summary: block.title,
        re: block.re,
        ...(during.length ? { during } : {}),
      }).post;
    }
    let to: string | undefined;
    if (block.re.length) {
      const byId = new Map(viewOf(this.forumId).posts.map((p) => [p.id, p]));
      for (const id of block.re) {
        const p = byId.get(id);
        if (p && p.from !== from && p.direct?.includes(from) && isVouched(this.forumId, p) && !isScriptPost(p)) {
          to = p.from;
          break;
        }
      }
    }
    let re = block.re;
    if (!to && replyTo) {
      to = replyTo;
      // An answer to the turn's messages names them, so its recipient knows what it answers.
      if (!re.length && answers?.length) re = answers;
    }
    if (!to || to === from) return undefined;
    return this.send({ from, to: [to], text, kind: 'reply', summary: block.title, re }).post;
  }

  // ─── Sending ────────────────────────────────────────────────────────────

  /**
   * A name as a recipient: a member's name, a session of this process by its own name, or a member
   * of a peer this clawo reaches (`<peer>.<member>`; the peer says whether it is published).
   */
  resolve(name: string, members: Record<string, MemberRecord> = readMembers(this.forumId)): string | undefined {
    const n = name.replace(/^@/, '').trim();
    if (!n) return undefined;
    const local = this.memberOf.get(n);
    if (local) return local;
    if (members[n]) return n;
    if (isReservedForumName(n)) return n;
    if (this.peers.isOutboundMember(n)) return n;
    return undefined;
  }

  /** Post a message; the members this process reaches are handed it as soon as they can be. */
  /**
   * Post a message. `admit: false` for the orchestrator's own sends (session_send_to): the rate
   * cap is for what agents send.
   */
  send(input: MessageInput & { from: string }, opts: { kick?: boolean; admit?: boolean } = {}): SendResult {
    if (opts.admit !== false && input.kind !== 'notice' && !isReservedForumName(input.from)) {
      this.policy.admit(input.from);
    }
    // A member of a peer is on this forum's team for as long as it is written to; it has no record here.
    for (const n of [input.from, ...input.to]) {
      if (this.peers.isOutboundMember(n)) addStandaloneMember(this.forumId, n);
    }
    const post = postMessage(this.forumId, input);
    for (const n of post.direct ?? []) if (this.peers.isOutboundMember(n)) this.peerNames.add(n);
    if (this.holdsLease) for (const n of post.direct ?? []) this.addPeerEndpoint(n);
    if (opts.kick !== false) for (const n of post.direct ?? []) this.deliverer.kick(n);
    return { post, delivered: [], queued: [...(post.direct ?? [])] };
  }

  /**
   * Post and wait for the deliveries this process makes now: `delivered` the
   * recipients handed it, `queued` the rest (they get it when they can).
   */
  async sendAndDeliver(input: MessageInput & { from: string }, opts: { admit?: boolean } = {}): Promise<SendResult> {
    const r = this.send(input, { kick: false, admit: opts.admit });
    const to = r.post.direct ?? [];
    for (const n of to) if (!this.deliverer.has(n)) this.deliverer.kick(n);
    await Promise.all(to.filter((n) => this.deliverer.has(n)).map((n) => this.deliverer.pump(n)));
    return { post: r.post, ...this.outcome(r.post, to) };
  }

  /**
   * Where `post` stands for each of `to`: handed over (no longer pending, or held for a turn being
   * composed now), waiting, or refused (recorded as never handed over, its sender sent the reason).
   */
  outcome(post: ForumPost, to: string[]): Omit<SendResult, 'post'> {
    const delivered: string[] = [];
    const queued: string[] = [];
    const refused: Array<{ to: string; reason: string }> = [];
    for (const n of to) {
      const state = deliveryStateOf(this.forumId, n, post.id);
      if (state === 'expired') {
        refused.push({ to: n, reason: this.refusal(post) ?? 'not delivered' });
        continue;
      }
      const held = this.inFlight.get(n)?.has(post.id) ?? false;
      (state === 'pending' && !held ? queued : delivered).push(n);
    }
    return { delivered, queued, ...(refused.length ? { refused } : {}) };
  }

  /** The reason clawo gave the sender of `post` for not handing it over. */
  private refusal(post: ForumPost): string | undefined {
    const posts = viewOf(this.forumId).posts;
    for (let i = posts.length - 1; i >= 0; i--) {
      const p = posts[i];
      if (
        p.from === 'orchestrator' &&
        kindOf(p) === 'notice' &&
        p.re.includes(post.id) &&
        p.direct?.includes(post.from)
      ) {
        return textOf(p);
      }
    }
    return undefined;
  }

  /**
   * The kind of a message `from` sends with `re`: an answer (`reply`) when it goes back to the
   * sender of a message it names, else a `message`. `msg_send` with `re` and `clawo msg reply`
   * then answer alike, and a peer's open task is answered, not asked again.
   */
  answerKind(from: string, to: string[], re: string[] | undefined): 'reply' | 'message' {
    if (!re?.length || !to.length) return 'message';
    const byId = new Map(viewOf(this.forumId).posts.map((p) => [p.id, p]));
    const asked = re
      .map((id) => byId.get(id))
      .filter(
        (p): p is ForumPost =>
          !!p && p.from !== from && !!p.direct?.includes(from) && isVouched(this.forumId, p) && !isScriptPost(p),
      );
    return to.every((n) => asked.some((p) => p.from === n)) ? 'reply' : 'message';
  }

  /** A record on the forum from the orchestrator, for whoever reads it; handed to nobody. */
  note(title: string, body: string, data?: Record<string, unknown>): void {
    ensureStandingForum(this.forumId);
    forumRuntimeAppend(this.forumId, { from: 'orchestrator', title, body, ...(data ? { data } : {}) });
  }

  private noticeExpired(member: string, posts: ForumPost[]): void {
    const minutes = Math.round(this.expireMs / 60_000);
    this.noticeUndelivered(member, posts, `could not be handed over within ${minutes} minutes and expired.`);
  }

  /** Tell the senders of `posts`, those still on the forum, that `member` was not handed them, and why. */
  private noticeUndelivered(member: string, posts: ForumPost[], why: string): void {
    const members = readMembers(this.forumId);
    const bySender = new Map<string, ForumPost[]>();
    for (const p of posts) {
      if (kindOf(p) === 'notice' || isReservedForumName(p.from)) continue;
      // Gone for good: a later member under its name did not write this.
      if (!members[p.from] && !this.peers.isOutboundMember(p.from)) continue;
      const list = bySender.get(p.from) ?? [];
      list.push(p);
      bySender.set(p.from, list);
    }
    for (const [sender, list] of bySender) {
      this.sendSoon(`the notice to ${sender} that ${member} did not get its message`, () =>
        postMessage(this.forumId, {
          from: 'orchestrator',
          to: [sender],
          kind: 'notice',
          re: list.map((p) => p.id),
          summary: `not delivered to ${member}`,
          text: `${list.length === 1 ? `Your message ${list[0].id}` : `Your messages ${list.map((p) => p.id).join(', ')}`} to ${member} ${why}`,
        }),
      );
    }
  }

  // ─── Reading ────────────────────────────────────────────────────────────

  /** The messages sent to `session` (a session of this process, or any member by name), newest last. */
  inbox(who: string, unreadOnly = true): MessageView[] {
    const name = this.memberOf.get(who) ?? who;
    const list = messagesFor(this.forumId, name, MAX_INBOX_SIZE).map(({ post, handed }) => viewOfMessage(post, handed));
    return unreadOnly ? list.filter((m) => !m.read) : list;
  }

  /** One message, as `who` may see it. */
  read(who: string, id: string): MessageView | undefined {
    const name = this.memberOf.get(who) ?? who;
    const p = viewOf(this.forumId).posts.find((x) => x.id === id);
    if (!p || !(p.from === name || p.direct?.includes(name)) || !isVouched(this.forumId, p)) return undefined;
    return viewOfMessage(p, true);
  }

  /** Hand a session of this process what waits for it now: mid-turn, or a turn of its own. How many were handed over. */
  async deliverNow(session: string): Promise<number> {
    const name = this.memberOf.get(session);
    if (!name || !this.host) return 0;
    const before = pendingFor(this.forumId, name, { expireMs: this.expireMs }).pending.length;
    if (before === 0) return 0;
    const state = this.host.state(session);
    if (state === 'idle') {
      await this.host.startTurn(session);
    } else {
      await this.deliverer.pump(name);
    }
    const after = pendingFor(this.forumId, name, { expireMs: this.expireMs }).pending.filter(
      (p) => !this.inFlight.get(name)?.has(p.id),
    ).length;
    return before - after;
  }

  /** Everyone on the forum. */
  who(): MemberView[] {
    const members = readMembers(this.forumId);
    const waiting = pendingByMember(this.forumId, { expireMs: this.expireMs });
    const onRecord = Object.values(members).map((m): MemberView => {
      const local = this.sessionOf.has(m.name);
      const session = local ? this.sessionOf.get(m.name) : m.session?.session;
      let state: MemberState = 'absent';
      if (local && this.host && session) state = this.host.state(session);
      // Another process's session: in a turn by the marker that process keeps, while that process lives.
      else if (m.kind === 'session')
        state =
          m.host && pidAlive(m.host.pid) ? (isSessionBusyMarked(this.forumId, m.name) ? 'busy' : 'idle') : 'absent';
      else if (m.kind === 'tty') state = this.ttyStateQuick(m);
      else state = 'idle';
      return {
        name: m.name,
        kind: m.kind,
        state,
        ...(session && session !== m.name ? { session } : {}),
        ...(m.session?.engine ? { engine: m.session.engine } : {}),
        ...(m.tty
          ? { agent: m.tty.agent, where: m.tty.tmuxSession ? `${m.tty.tmuxSession}:${m.tty.window ?? ''}` : m.tty.pane }
          : {}),
        ...(m.remote?.peer ? { peer: m.remote.peer } : {}),
        pending: waiting.get(m.name)?.pending.length ?? 0,
        local,
      };
    });
    // A peer's agent that also wrote here is one member: listed once, as the peer's.
    const peerMembers = this.peerMembers(waiting);
    const reached = new Map(peerMembers.map((v) => [v.name, v]));
    const merged = onRecord.map((v) => {
      const p = reached.get(v.name);
      if (!p) return v;
      reached.delete(v.name);
      return { ...p, pending: v.pending };
    });
    return [...merged, ...reached.values()];
  }

  /**
   * The members each peer this clawo reaches publishes to it, as last read (`whoNow` reads them):
   * absent when the peer could not be reached, and a peer never reached shown as one line.
   */
  private peerMembers(waiting: Map<string, Pending>): MemberView[] {
    const out: MemberView[] = [];
    for (const rec of this.peers.list()) {
      if (!rec.outbound) continue;
      const known = this.peerLinks.cachedMembers(rec.name);
      const where = known?.error ? `${rec.name}: ${known.error}` : rec.name;
      if (known?.error && !known.members.length) {
        out.push({
          name: `${rec.name}.*`,
          kind: 'peer',
          peer: rec.name,
          state: 'absent',
          where,
          pending: 0,
          local: false,
        });
        continue;
      }
      for (const member of known?.members ?? []) {
        const name = `${rec.name}.${member}`;
        if (!splitPeerMember(name)) continue;
        out.push({
          name,
          kind: 'peer',
          peer: rec.name,
          state: known?.error ? 'absent' : 'idle',
          where,
          pending: waiting.get(name)?.pending.length ?? 0,
          local: false,
        });
      }
    }
    return out;
  }

  /** A terminal agent's state from what costs nothing to read: its pid, Claude Code's own record, the hooks' marker. */
  private ttyStateQuick(m: MemberRecord): MemberState {
    if (!m.tty || !pidAlive(m.tty.agentPid)) return 'absent';
    if (m.tty.agent === 'claude') {
      const status = claudeSessionStatus(m.tty.agentPid);
      if (status) return status;
    }
    return isBusyMarked(this.forumId, m.tty.pane) ? 'busy' : 'idle';
  }

  /**
   * Everyone on the forum, a terminal agent's state read as its delivery reads it: whether its pane
   * still runs it, and every sign of a turn (its screen included).
   */
  async whoNow(): Promise<MemberView[]> {
    const members = readMembers(this.forumId);
    // The members each peer publishes to this one, asked of the peer.
    await Promise.all(
      this.peers
        .list()
        .filter((p) => p.outbound)
        .map((p) => this.peerLinks.members(p.name)),
    );
    const quick = this.who();
    return Promise.all(
      quick.map(async (v) => {
        const m = members[v.name];
        if (m?.kind !== 'tty' || v.state === 'absent') return v;
        try {
          return { ...v, state: await new TtyEndpoint(this.forumId, m).state() };
        } catch {
          return v;
        }
      }),
    );
  }

  /** The deliverer, for endpoints other than sessions (terminal agents, remote agents). */
  get delivery(): Deliverer {
    return this.deliverer;
  }
}

/**
 * The `<new-forum-post>` blocks of one turn as its reply streams in: each posted
 * once, by `post`. `posted` counts those that went out, or go out once the forum is free (`later`).
 */
export class MessageRelay {
  private readonly blocks = new BlockRelay([NEW_POST_TAG], { anywhere: true });
  posted = 0;

  constructor(private readonly post: (b: ReplyBlock, text: string) => ForumPost | 'later' | undefined) {}

  take(text: string): ForumPost[] {
    const out: ForumPost[] = [];
    for (const b of this.blocks.take(text)) {
      const block = replyBlockOf(b);
      if (!block) continue;
      const p = this.post(block, blockText(b));
      if (p) this.posted++;
      if (p && p !== 'later') out.push(p);
    }
    return out;
  }
}

export { textOf };
