/**
 * A forum's A2A door: a remote A2A client talks to the members of a forum with
 * no run (the standing forum) as if each member were a skill of one agent, and
 * every message either way is a post on the forum.
 *
 *   context            → a remote member of the forum, `a2a-<contextId>` (kind
 *                        `remote`, `remote: { door, contextId }`), talking to the
 *                        one member its first message's skill names.
 *   message            → a post from it to that member (`Messaging.send`).
 *   task               → the wait for that member's answer: a reply whose `re`
 *                        names the post, or a follow-up of it. The task completes
 *                        with the answer as its `reply` artifact.
 *   message to a task  → a follow-up post, `re` the post in flight (and the
 *                        member's questions it answers).
 *   CancelTask         → the wait stopped; the post stays on the forum.
 *
 * Other posts to the remote member while a task is open go into that task as
 * status updates: a message from the member the context talks to is a question
 * for the client (INPUT_REQUIRED; the client is an agent, and answers with a
 * message naming the task), anything else a WORKING status carrying its text.
 * Posts that arrive while no task is open wait on the forum for the next one.
 *
 * A peer's door (peers.ts) is the same door behind the peer's own token: it
 * shows and reaches only the members published to that peer, refuses past the
 * link's rate and size, and names each context's remote member
 * `<peer>.<sender>` (the sender as the peer's forum names it, from the session
 * extension's `from`), the prefix taken from the authenticated token, so the
 * peer cannot speak as a local member or another peer. Every post it makes
 * carries `data.peer`. One remote member may hold several contexts (a peer's
 * agent writing to two members here), each answered in its own task.
 */

import {
  A2A_STATUS_EVENT,
  type A2aCatalog,
  type A2aManager,
  type A2aStatusEvent,
  type CardView,
} from '../a2a/server.js';
import { A2A_ERROR, A2aError, CLAWO_SESSION_EXTENSION, type AgentSkill } from '../a2a/protocol.js';
import { recordDelivered, recordExpired } from '../kernel/forum/ledger.js';
import { viewOf } from '../kernel/forum/store.js';
import { readMembers, removeMember, updateMembers, upsertMember, type MemberRecord } from '../kernel/forum/members.js';
import type { ForumPost } from '../kernel/forum/types.js';
import type { Messaging, MemberView } from './index.js';
import { linkState, PLACEHOLDER_TAG, sanitizeMemberPart, type InboundLink, type PeerStore } from './peers.js';
import { ensureStandingForum, kindOf, textOf } from './standing.js';
import type { Batch, DeliverOutcome, Endpoint, MemberState } from './types.js';

/** A context's session name, `a2a-<contextId>`, as `/a2a` names a context's session. */
const PREFIX = 'a2a-';
/** How long a task waits for the answer when its message names no `timeout`, and at most for a peer. */
const DEFAULT_WAIT_MS = 1_800_000;
/** How often a peer's open waits look at its link again: one closed since ends them. */
const LINK_CHECK_MS = 2_000;
/** How often a door with contexts looks for idle ones to let go. */
const IDLE_CHECK_MS = 60_000;
/** Contexts whose delivery endpoint the door keeps at most. One let go is registered again on its next message. */
const MAX_LIVE_CONTEXTS = 200;

/** The JSON-RPC path of a forum's door. */
export function forumDoorPath(forumId: string): string {
  return `/a2a/forums/${forumId}`;
}

/** The peer a door is for: its name, its record's id, and the store its link is read from on every request. */
export interface DoorPeer {
  name: string;
  /** The record the door was made for: a peer removed and invited again under the name is another. */
  id?: string;
  store: PeerStore;
}

/** A peer's inbound link as it is now, while it works; a door for a peer whose link is gone, closed or replaced reaches nobody. */
function linkOf(peer: DoorPeer): InboundLink | undefined {
  const rec = peer.store.get(peer.name);
  if (!rec?.inbound || (rec.id ?? '') !== (peer.id ?? '')) return undefined;
  return linkState(rec.inbound) === 'active' ? rec.inbound : undefined;
}

/**
 * The member a door's client names: the one on record under exactly that name, before a session of
 * this process that goes by another there (`<name>~<pid>`) because the name was taken.
 */
function doorMember(messaging: Messaging, name: string): string | undefined {
  return readMembers(messaging.forumId)[name] ? name : messaging.resolve(name);
}

function memberSkill(m: MemberView): AgentSkill {
  const what =
    m.kind === 'tty'
      ? `${m.agent ?? 'An agent'} in a terminal${m.where ? ` (${m.where})` : ''}`
      : m.local
        ? `A ${m.engine ?? 'clawo'} session of this server`
        : `A ${m.engine ?? 'clawo'} session of another clawo process`;
  return {
    id: m.name,
    name: m.name,
    description: `${what}, on the forum as ${m.name}. A message is posted to it; the task completes with its answer.`,
    tags: ['forum', m.kind, ...(m.engine ? [m.engine] : []), ...(m.agent ? [m.agent] : [])],
  };
}

/** The forum's members as skills, one each: what a forum's door offers. */
export class ForumDoorCatalog implements A2aCatalog {
  readonly name: string;
  readonly description: string;
  readonly rpcPath: string;
  readonly contextsDir: string;
  readonly sessionFields = false;
  private readonly forumId: string;
  private readonly peer?: DoorPeer;

  constructor(
    private readonly messaging: Messaging,
    opts: { rpcPath?: string; peer?: DoorPeer } = {},
  ) {
    this.forumId = messaging.forumId;
    this.peer = opts.peer;
    this.name = `claw-orchestrator forum ${this.forumId}`;
    this.description =
      `The members of clawo's forum ${this.forumId} — clawo sessions, agents in terminals — behind one A2A agent, a skill each. ` +
      "A context talks to the member its first message's skill names; a message is posted to that member on the forum, " +
      "and its task completes with the member's answer. A question the member asks back puts the task in INPUT_REQUIRED; " +
      'a message naming the task answers it.';
    this.rpcPath = opts.rpcPath ?? forumDoorPath(this.forumId);
    // A peer's contexts are kept apart from the owner's and from every other peer's.
    this.contextsDir = this.peer
      ? `contexts-${this.forumId}-peer-${this.peer.name}${this.peer.id ? `-${this.peer.id}` : ''}`
      : `contexts-${this.forumId}`;
  }

  /** Whether the door's client may reach `member`: the owner any, a peer those published to it. */
  private reaches(member: string): boolean {
    if (!this.peer) return true;
    const link = linkOf(this.peer);
    return !!link && this.peer.store.mayReach(link, member);
  }

  /**
   * The members a context can talk to: on the forum, reachable now, and (for a
   * peer) published to it. Remote agents are not, and neither are the members of
   * this clawo's own peers: a door never passes anyone on to a third party.
   */
  members(): MemberView[] {
    return this.messaging
      .who()
      .filter((m) => m.state !== 'absent' && m.kind !== 'remote' && m.kind !== 'peer' && this.reaches(m.name));
  }

  skills(view: CardView): AgentSkill[] {
    const members = view.auth && !view.extended ? [] : this.members();
    if (members.length) return members.map(memberSkill);
    return [
      {
        id: 'members',
        name: 'Forum members',
        description:
          view.auth && !view.extended
            ? `Each member of the forum is a skill of the authenticated extended card (GetExtendedAgentCard). A context names one with the session extension: message metadata {"${CLAWO_SESSION_EXTENSION}": {"skill": "<member>"}}.`
            : 'Nobody is on the forum now.',
        tags: ['forum', PLACEHOLDER_TAG],
      },
    ];
  }

  resolveSkill(skillId: string | undefined) {
    const names = this.members().map((m) => m.name);
    const here = names.length
      ? `on forum ${this.forumId} now: ${names.join(', ')}`
      : `nobody is on forum ${this.forumId} now`;
    if (skillId === undefined) {
      return {
        skill: '',
        target: '',
        start: {},
        error: `name the member this context talks to: message metadata {"${CLAWO_SESSION_EXTENSION}": {"skill": "<member>"}}; ${here}`,
      };
    }
    const member = doorMember(this.messaging, skillId) ?? skillId;
    if (this.peer) {
      // Unpublished and missing answer alike, and list nobody: a peer learns nothing about who is not published.
      return {
        skill: skillId,
        target: member,
        start: { member },
        ...(names.includes(member) ? {} : { error: `no member "${skillId}" to talk to` }),
      };
    }
    return {
      skill: skillId,
      target: member,
      start: { member },
      ...(names.includes(member) ? {} : { error: `no member "${skillId}" to talk to; ${here}` }),
    };
  }

  extension(): { description: string; params: Record<string, unknown> } {
    return {
      description:
        "Message metadata under this URI: `skill`, the member of the forum a context talks to (its first message names it), `from`, the sending agent as the client's own forum names it, and per message `timeout`, how long its task waits for the member's answer, in milliseconds. A status message's metadata under it names the forum post it carries (`post`: id, from, kind, re).",
      params: { forum: this.forumId },
    };
  }

  /** A peer's message, held to its link: refused past the rate or size, or once the link is gone. */
  admit(text: string): void {
    if (!this.peer) return;
    const link = linkOf(this.peer);
    if (!link) throw new A2aError(A2A_ERROR.InvalidParams, 'this link is closed');
    this.peer.store.admit(this.peer.name, link, text);
  }
}

/** A task waiting for a member's answer. */
interface Wait {
  /** The message the task posted. */
  postId: string;
  /** The posts an answer may name: the message and its follow-ups. */
  awaiting: Set<string>;
  /** The member's questions since the last follow-up, which the next one answers, with their text. */
  asked: Array<{ id: string; text: string }>;
  /** Every question of the member's the task was handed, for a client that says it did not take some. */
  questions: Set<string>;
  /** Looks at a peer's link again while the task waits. */
  watch?: NodeJS.Timeout;
  onChunk?: (chunk: string) => void;
  onEvent?: (event: { type: string; [key: string]: unknown }) => void;
  /** Ends the wait at the message's `timeout`. */
  timer?: NodeJS.Timeout;
  done: boolean;
  finish(result: { output: string; error?: string }): void;
}

export interface DoorContext {
  /** Its remote member's name: `a2a-<contextId>`, or `<peer>.<sender>` behind a peer's door. */
  name: string;
  /** Its session name for the A2A server, `a2a-<contextId>`. */
  session: string;
  /** The member it talks to. */
  member: string;
  wait?: Wait;
  /** When it last sent or was answered, for letting idle ones go. */
  used: number;
}

/**
 * How posts for a remote member reach its client: into the open task of the context they belong
 * to. A peer's agent this clawo also reaches (`outbound`) is sent the rest as new messages.
 */
class DoorEndpoint implements Endpoint {
  readonly kind = 'remote' as const;
  readonly answerBy = 'block' as const;
  /** The member's contexts, by session name. */
  readonly contexts = new Map<string, DoorContext>();

  constructor(
    private readonly door: ForumA2aManager,
    private readonly name: string,
    private readonly outbound: () => Endpoint | undefined,
  ) {}

  /**
   * Always reachable: an open task takes what answers it whatever the member does, and what answers
   * none goes on as a new message (wake rules decide that one), not held back by the open tasks.
   */
  state(): MemberState {
    return 'idle';
  }

  /**
   * Each post to the context it belongs to: the one whose open task its `re` answers, or whose message
   * was in the turn that wrote it (`during`). A peer's agent this clawo also reaches is sent the rest as
   * new messages, held to that peer's link and refused at once when it says no. A client reached only
   * through the door gets the rest in the task talking to its sender, else in any task open.
   */
  async deliver(batch: Batch, opts: { wake: boolean }): Promise<DeliverOutcome> {
    const ctxs = [...this.contexts.values()];
    const outbound = this.outbound();
    const byCtx = new Map<DoorContext, ForumPost[]>();
    const onward: ForumPost[] = [];
    for (const p of batch.posts) {
      const open = (c: DoorContext) => !!c.wait && !c.wait.done;
      const during = Array.isArray(p.data?.during) ? (p.data.during as unknown[]) : [];
      const tied = (c: DoorContext) =>
        open(c) &&
        (p.re.some((id) => c.wait!.awaiting.has(id)) ||
          during.some((id) => typeof id === 'string' && c.wait!.awaiting.has(id)));
      const ctx =
        ctxs.find(tied) ??
        (outbound
          ? undefined
          : (ctxs.find((c) => c.member === p.from && open(c)) ??
            ctxs.find((c) => c.member === p.from) ??
            ctxs.find(open)));
      if (ctx) byCtx.set(ctx, [...(byCtx.get(ctx) ?? []), p]);
      else if (outbound) onward.push(p);
    }
    let taken = false;
    for (const [ctx, posts] of byCtx) {
      if (this.door.take(ctx, posts) !== 'pending') taken = true;
    }
    if (outbound && onward.length) {
      const out = await outbound.deliver({ ...batch, posts: onward }, opts);
      if (typeof out === 'object') {
        // The peer's endpoint records what it handed over and what was refused; recorded again here, a refused post
        // would read as delivered too.
        if (!out.recorded) {
          recordDelivered(
            this.door.forumId,
            this.name,
            onward.map((p) => p.id),
            out.via,
          );
        }
        taken = true;
      } else if (out === 'failed') {
        return 'failed';
      }
    }
    return taken ? { via: 'push', recorded: true } : 'pending';
  }
}

export interface ForumA2aManagerOptions {
  getVersion: () => string;
  /** The peer this door is for (peers.ts); absent: the owner's door. */
  peer?: DoorPeer;
}

/** The A2A manager of a forum's door: a context is a remote member, a turn a message to a member and the wait for its answer. */
export class ForumA2aManager implements A2aManager {
  readonly forumId: string;
  /** Contexts by session name. */
  private readonly contexts = new Map<string, DoorContext>();
  /** Endpoints by remote member name. */
  private readonly endpoints = new Map<string, DoorEndpoint>();
  /** Lets idle contexts go while no new one starts; runs only while there are contexts. */
  private idleTimer?: NodeJS.Timeout;

  constructor(
    private readonly messaging: Messaging,
    private readonly opts: ForumA2aManagerOptions,
  ) {
    this.forumId = messaging.forumId;
  }

  getVersion(): string {
    return this.opts.getVersion();
  }

  private get peer(): DoorPeer | undefined {
    return this.opts.peer;
  }

  /** A remote member this door made: its door, and the same peer (or none, for the owner's). */
  private isOurs(m: MemberRecord): boolean {
    return m.kind === 'remote' && m.remote?.door === this.forumId && (m.remote.peer ?? '') === (this.peer?.name ?? '');
  }

  /** The member name a context of `contextId` speaks under. */
  private memberNameOf(contextId: string, from: unknown): string {
    if (!this.peer) return `${PREFIX}${contextId}`;
    const sender = typeof from === 'string' ? sanitizeMemberPart(from) : '';
    // The prefix is the authenticated peer's, whatever the message says.
    return `${this.peer.name}.${sender || `${PREFIX}${contextId}`}`;
  }

  /** A context's remote member on the forum, and its endpoint with the deliverer. */
  async startSession(config: Record<string, unknown>): Promise<{ name: string }> {
    const session = typeof config.name === 'string' ? config.name : '';
    if (!session.startsWith(PREFIX))
      throw new Error(`a context of a door is named ${PREFIX}<contextId>, not "${session}"`);
    const contextId = session.slice(PREFIX.length);
    const member = typeof config.member === 'string' ? config.member : '';
    if (!member) {
      throw new Error(
        `context ${contextId} names no member of forum ${this.forumId}; start a new context, naming the member as its skill`,
      );
    }
    ensureStandingForum(this.forumId);
    const name = this.memberNameOf(contextId, config.from);
    const held = readMembers(this.forumId)[name];
    if (held && !this.isOurs(held)) {
      throw new Error(`${name} is another member of forum ${this.forumId}; send with another contextId`);
    }
    // This process holds the member's conversations: another process that delivers leaves its posts to it.
    upsertMember(this.forumId, {
      name,
      kind: 'remote',
      host: { pid: process.pid, instance: this.messaging.instance },
      remote: { door: this.forumId, contextId, ...(this.peer ? { peer: this.peer.name } : {}) },
    });
    const ctx: DoorContext = { name, session, member, used: Date.now() };
    this.contexts.set(session, ctx);
    let ep = this.endpoints.get(name);
    if (!ep) {
      ep = new DoorEndpoint(this, name, () => (this.peer ? this.messaging.peerEndpoint(name) : undefined));
      this.endpoints.set(name, ep);
      this.messaging.delivery.add(name, ep);
    }
    ep.contexts.set(session, ctx);
    this.letIdleGo(ctx);
    if (!this.idleTimer) {
      this.idleTimer = setInterval(() => this.letIdleGo(), Math.min(this.messaging.expireMs, IDLE_CHECK_MS));
      this.idleTimer.unref();
    }
    return { name: session };
  }

  /** Let a context go from its endpoint; the endpoint goes when it holds none. */
  private drop(ctx: DoorContext): void {
    this.contexts.delete(ctx.session);
    if (this.contexts.size === 0) {
      clearInterval(this.idleTimer);
      this.idleTimer = undefined;
    }
    const ep = this.endpoints.get(ctx.name);
    if (!ep) return;
    ep.contexts.delete(ctx.session);
    if (ep.contexts.size === 0) {
      this.endpoints.delete(ctx.name);
      this.messaging.delivery.remove(ctx.name);
      try {
        updateMembers(this.forumId, (members) => {
          const m = members[ctx.name];
          if (m?.host?.instance !== this.messaging.instance) return;
          delete m.host;
          // When it was last here, for letting its record go too (`Messaging.tidyUnreached`).
          m.lastSeen = new Date(Math.max(ctx.used, Date.parse(m.lastSeen) || 0)).toISOString();
        });
      } catch {
        // Its record says a live process holds it until this one ends.
      }
      if (this.peer) this.messaging.resumePeerDelivery(ctx.name);
    }
  }

  /** Let the contexts go that were not used for as long as a message waits, and past MAX_LIVE_CONTEXTS the longest idle (never `keep`, the one starting now). */
  private letIdleGo(keep?: DoorContext): void {
    const old = Date.now() - this.messaging.expireMs;
    const idle = [...this.contexts.values()].filter((c) => !c.wait && c !== keep).sort((a, b) => a.used - b.used);
    for (const c of idle) {
      if (this.contexts.size <= MAX_LIVE_CONTEXTS && c.used >= old) break;
      this.drop(c);
    }
  }

  hasSession(name: string): boolean {
    return this.contexts.has(name);
  }

  /** The door's remote members on the forum's record, by their contexts' session names. */
  listPersistedSessions(): Array<{ name: string; cwd: string }> {
    return Object.values(readMembers(this.forumId))
      .filter((m) => this.isOurs(m))
      .map((m) => ({ name: `${PREFIX}${m.remote!.contextId}`, cwd: '' }));
  }

  /** Post `message` to the context's member and wait for its answer. */
  async sendMessage(
    name: string,
    message: string,
    options: {
      images?: string[];
      timeout?: number;
      onChunk?: (chunk: string) => void;
      onEvent?: (event: { type: string; [key: string]: unknown }) => void;
    } = {},
  ): Promise<{ output: string; error?: string }> {
    const ctx = this.contexts.get(name);
    if (!ctx) return { output: '', error: `${name} is no context of the door of forum ${this.forumId}` };
    if (options.images?.length)
      return { output: '', error: 'a message to a forum member is text; images are not taken' };
    if (ctx.wait) return { output: '', error: `${name} already waits for an answer from ${ctx.member}` };
    const to = doorMember(this.messaging, ctx.member);
    // A member unpublished since the context started is answered as one that is not here.
    const link = this.peer ? linkOf(this.peer) : undefined;
    if (!to || (this.peer && (!link || !this.peer.store.mayReach(link, to)))) {
      return { output: '', error: `no member "${ctx.member}" to talk to` };
    }
    ctx.used = Date.now();
    const asked = options.timeout && options.timeout > 0 ? options.timeout : DEFAULT_WAIT_MS;
    // A peer waits at most the default: it does not choose how long an exchange stays open here.
    const ms = this.peer ? Math.min(asked, DEFAULT_WAIT_MS) : asked;
    return new Promise((resolve) => {
      const wait: Wait = {
        postId: '',
        awaiting: new Set(),
        asked: [],
        questions: new Set(),
        onChunk: options.onChunk,
        onEvent: options.onEvent,
        done: false,
        finish: (result) => {
          if (wait.done) return;
          wait.done = true;
          clearTimeout(wait.timer);
          clearInterval(wait.watch);
          if (ctx.wait === wait) ctx.wait = undefined;
          ctx.used = Date.now();
          resolve(result);
        },
      };
      // Waiting before the post exists: an answer cannot come before it is looked for.
      ctx.wait = wait;
      let post: ForumPost;
      try {
        post = this.messaging.send({ from: ctx.name, to: [to], text: message, ...this.provenance(link) }).post;
      } catch (err) {
        wait.finish({ output: '', error: (err as Error).message });
        return;
      }
      wait.postId = post.id;
      wait.awaiting.add(post.id);
      wait.timer = setTimeout(
        () =>
          wait.finish({
            output: '',
            error: `no answer from ${ctx.member} within ${Math.round(ms / 1000)}s; the message ${post.id} stays on forum ${this.forumId}`,
          }),
        ms,
      );
      wait.timer.unref();
      if (this.peer) {
        // A link revoked, expired, replaced or no longer reaching the member ends the exchange at once.
        wait.watch = setInterval(() => {
          if (!this.peerMayReach(ctx.member)) wait.finish({ output: '', error: 'this link was closed' });
        }, LINK_CHECK_MS);
        wait.watch.unref();
      }
      // What came for the remote member while no task was open comes into this one.
      this.messaging.delivery.kick(ctx.name);
    });
  }

  /** Whether this door may reach `member` now: always the owner's, a peer's while its link works and publishes it. */
  private peerMayReach(member: string): boolean {
    if (!this.peer) return true;
    const link = linkOf(this.peer);
    return !!link && this.peer.store.mayReach(link, member);
  }

  /** What a peer's post carries: the peer, and whether it may start a turn of an idle member. */
  private provenance(link: InboundLink | undefined): { peer?: string; noWake?: boolean } {
    if (!this.peer) return {};
    return { peer: this.peer.name, ...(link && !link.canWake ? { noWake: true } : {}) };
  }

  /**
   * Posts for a context's remote member, into its open task: the answer ends the
   * wait, the rest are status updates. Posts after the answer wait for the next
   * task. 'pending' when no task is open.
   */
  take(ctx: DoorContext, posts: ForumPost[]): DeliverOutcome {
    const wait = ctx.wait;
    if (!wait || wait.done) return 'pending';
    // A peer's link closed since the task started: the exchange ends, and nothing more goes to it.
    if (!this.peerMayReach(ctx.member)) {
      wait.finish({ output: '', error: 'this link was closed' });
      return 'pending';
    }
    const emit = (event: A2aStatusEvent): void => {
      try {
        wait.onEvent?.(event);
      } catch {
        // The listener's own failure ends nothing.
      }
    };
    /**
     * The member's questions not answered yet, as one status: every one of them in its text, and
     * listed under clawo's extension, so a client that reads only the latest status misses none.
     */
    let asking: ForumPost | undefined;
    const ask = (): void => {
      if (!asking) return;
      const p = asking;
      asking = undefined;
      emit({
        type: A2A_STATUS_EVENT,
        text: wait.asked.map((q) => q.text).join('\n\n'),
        inputRequired: true,
        metadata: {
          [CLAWO_SESSION_EXTENSION]: {
            post: { id: p.id, from: p.from, kind: kindOf(p), re: p.re },
            questions: wait.asked,
          },
        },
      });
    };
    const taken: string[] = [];
    for (const p of posts) {
      if (wait.done) break;
      taken.push(p.id);
      const kind = kindOf(p);
      const names = p.re.some((id) => wait.awaiting.has(id));
      if (kind === 'reply' && names) {
        ask();
        const text = textOf(p);
        try {
          wait.onChunk?.(text);
        } catch {
          // as above
        }
        wait.finish({ output: text });
      } else if (kind === 'notice' && names) {
        // The message could not be handed over in time (it expired).
        ask();
        wait.finish({ output: '', error: textOf(p) });
      } else if (kind === 'message' && p.from === ctx.member) {
        wait.asked.push({ id: p.id, text: textOf(p) });
        wait.questions.add(p.id);
        asking = p;
      } else {
        emit({
          type: A2A_STATUS_EVENT,
          text: p.from === ctx.member ? textOf(p) : `${p.from}: ${textOf(p)}`,
          inputRequired: false,
          metadata: { [CLAWO_SESSION_EXTENSION]: { post: { id: p.id, from: p.from, kind, re: p.re } } },
        });
      }
    }
    ask();
    recordDelivered(this.forumId, ctx.name, taken, 'push');
    return { via: 'push', recorded: true };
  }

  /** A message naming the task: a follow-up to the member, `re` the post in flight and the questions it answers. */
  async deliverMidTurn(name: string, text: string): Promise<boolean> {
    const ctx = this.contexts.get(name);
    const wait = ctx?.wait;
    if (!ctx || !wait || wait.done || !wait.postId) return false;
    const to = doorMember(this.messaging, ctx.member);
    if (!to) return false;
    const link = this.peer ? linkOf(this.peer) : undefined;
    if (this.peer && (!link || !this.peer.store.mayReach(link, to))) return false;
    const post = this.messaging.send({
      from: ctx.name,
      to: [to],
      text,
      re: [wait.postId, ...wait.asked.map((q) => q.id)],
      ...this.provenance(link),
    }).post;
    wait.awaiting.add(post.id);
    wait.asked = [];
    return true;
  }

  /**
   * The client did not take questions its task was handed (`ids`, posts of the member's): each is recorded
   * as not handed over, and its writer is told why. Only questions of the context's open task count; the
   * reason is one of clawo's own (`code`), never text the client wrote.
   */
  async refuseQuestions(name: string, ids: string[], code?: string): Promise<void> {
    const ctx = this.contexts.get(name);
    const wait = ctx?.wait;
    if (!ctx || !wait) return;
    const refused = ids.filter((id) => wait.questions.has(id));
    if (!refused.length) return;
    recordExpired(this.forumId, ctx.name, refused);
    const who = this.peer ? `${this.peer.name} (${ctx.name})` : ctx.name;
    const why =
      code === 'rate'
        ? `the messages an hour ${who} takes from this clawo were used up`
        : code === 'size'
          ? `it is larger than ${who} takes from this clawo`
          : code === 'count'
            ? `${who} takes no more questions in one exchange`
            : `${who} did not take it`;
    const byId = new Map(viewOf(this.forumId).posts.map((p) => [p.id, p]));
    const writers = new Set(refused.map((id) => byId.get(id)?.from ?? ctx.member));
    for (const writer of writers) {
      const mine = refused.filter((id) => (byId.get(id)?.from ?? ctx.member) === writer);
      const text = `Not delivered to ${ctx.name}: ${why}. The exchange it was asked in has ended.`;
      this.messaging.send({ from: 'orchestrator', to: [writer], kind: 'notice', re: mine, text, summary: text });
    }
  }

  /** Stop waiting: the posts stay on the forum, and an answer that comes later waits for the context's next task. */
  async interruptSession(name: string): Promise<{ interrupted: boolean }> {
    const wait = this.contexts.get(name)?.wait;
    if (!wait || wait.done) return { interrupted: false };
    wait.finish({ output: '', error: 'interrupted' });
    return { interrupted: true };
  }

  /** The context let go: its endpoint, and its remote member unless `keepPersisted` or another context holds it. */
  async stopSession(name: string, opts: { keepPersisted?: boolean } = {}): Promise<void> {
    const ctx = this.contexts.get(name);
    ctx?.wait?.finish({ output: '', error: 'stopped' });
    if (!ctx) return;
    this.drop(ctx);
    if (opts.keepPersisted || this.endpoints.has(ctx.name)) return;
    const held = readMembers(this.forumId)[ctx.name];
    if (held && this.isOurs(held)) removeMember(this.forumId, ctx.name);
  }
}
