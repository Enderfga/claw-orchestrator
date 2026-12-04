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
 */

import {
  A2A_STATUS_EVENT,
  type A2aCatalog,
  type A2aManager,
  type A2aStatusEvent,
  type CardView,
} from '../a2a/server.js';
import { CLAWO_SESSION_EXTENSION, type AgentSkill } from '../a2a/protocol.js';
import { recordDelivered } from '../kernel/forum/ledger.js';
import { readMembers, removeMember, upsertMember, type MemberRecord } from '../kernel/forum/members.js';
import type { ForumPost } from '../kernel/forum/types.js';
import type { Messaging, MemberView } from './index.js';
import { ensureStandingForum, kindOf, textOf } from './standing.js';
import type { Batch, DeliverOutcome, Endpoint, MemberState } from './types.js';

/** A context's member name: `a2a-<contextId>`, as `/a2a` names a context's session. */
const PREFIX = 'a2a-';
/** How long a task waits for the answer when its message names no `timeout`. */
const DEFAULT_WAIT_MS = 1_800_000;
/** Contexts whose delivery endpoint the door keeps; past it the longest idle are let go, and registered again on their next message. */
const MAX_LIVE_CONTEXTS = 200;

/** The JSON-RPC path of a forum's door. */
export function forumDoorPath(forumId: string): string {
  return `/a2a/forums/${forumId}`;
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

  constructor(
    private readonly messaging: Messaging,
    opts: { rpcPath?: string } = {},
  ) {
    this.forumId = messaging.forumId;
    this.name = `claw-orchestrator forum ${this.forumId}`;
    this.description =
      `The members of clawo's forum ${this.forumId} — clawo sessions, agents in terminals — behind one A2A agent, a skill each. ` +
      "A context talks to the member its first message's skill names; a message is posted to that member on the forum, " +
      "and its task completes with the member's answer. A question the member asks back puts the task in INPUT_REQUIRED; " +
      'a message naming the task answers it.';
    this.rpcPath = opts.rpcPath ?? forumDoorPath(this.forumId);
    this.contextsDir = `contexts-${this.forumId}`;
  }

  /**
   * The members a context can talk to: on the forum and reachable now. Remote
   * agents are not: they answer nobody through a door.
   */
  members(): MemberView[] {
    return this.messaging.who().filter((m) => m.state !== 'absent' && m.kind !== 'remote');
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
        tags: ['forum'],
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
    const member = this.messaging.resolve(skillId) ?? skillId;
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
        "Message metadata under this URI: `skill`, the member of the forum a context talks to (its first message names it), and per message `timeout`, how long its task waits for the member's answer, in milliseconds. A status message's metadata under it names the forum post it carries (`post`: id, from, kind, re).",
      params: { forum: this.forumId },
    };
  }
}

/** A task waiting for a member's answer. */
interface Wait {
  /** The message the task posted. */
  postId: string;
  /** The posts an answer may name: the message and its follow-ups. */
  awaiting: Set<string>;
  /** The member's questions since the last follow-up, which the next one answers. */
  asked: string[];
  onChunk?: (chunk: string) => void;
  onEvent?: (event: { type: string; [key: string]: unknown }) => void;
  /** Ends the wait at the message's `timeout`. */
  timer?: NodeJS.Timeout;
  done: boolean;
  finish(result: { output: string; error?: string }): void;
}

export interface DoorContext {
  /** Its member name, `a2a-<contextId>`. */
  name: string;
  /** The member it talks to. */
  member: string;
  wait?: Wait;
  /** When it last sent or was answered, for letting idle ones go. */
  used: number;
}

/** How posts for a context's remote member reach its client: into the task open now. */
class DoorEndpoint implements Endpoint {
  readonly kind = 'remote' as const;
  readonly answerBy = 'block' as const;

  constructor(
    private readonly door: ForumA2aManager,
    private readonly ctx: DoorContext,
  ) {}

  state(): MemberState {
    return this.ctx.wait && !this.ctx.wait.done ? 'busy' : 'idle';
  }

  async deliver(batch: Batch): Promise<DeliverOutcome> {
    return this.door.take(this.ctx, batch.posts);
  }
}

export interface ForumA2aManagerOptions {
  getVersion: () => string;
}

/** The A2A manager of a forum's door: a context is a remote member, a turn a message to a member and the wait for its answer. */
export class ForumA2aManager implements A2aManager {
  readonly forumId: string;
  private readonly contexts = new Map<string, DoorContext>();

  constructor(
    private readonly messaging: Messaging,
    private readonly opts: ForumA2aManagerOptions,
  ) {
    this.forumId = messaging.forumId;
  }

  getVersion(): string {
    return this.opts.getVersion();
  }

  private isOurs(m: MemberRecord, contextId?: string): boolean {
    return (
      m.kind === 'remote' &&
      m.remote?.door === this.forumId &&
      (contextId === undefined || m.remote.contextId === contextId)
    );
  }

  /** A context's remote member on the forum, and its endpoint with the deliverer. */
  async startSession(config: Record<string, unknown>): Promise<{ name: string }> {
    const name = typeof config.name === 'string' ? config.name : '';
    if (!name.startsWith(PREFIX)) throw new Error(`a context of a door is named ${PREFIX}<contextId>, not "${name}"`);
    const contextId = name.slice(PREFIX.length);
    const member = typeof config.member === 'string' ? config.member : '';
    if (!member) {
      throw new Error(
        `context ${contextId} names no member of forum ${this.forumId}; start a new context, naming the member as its skill`,
      );
    }
    ensureStandingForum(this.forumId);
    const held = readMembers(this.forumId)[name];
    if (held && !this.isOurs(held, contextId)) {
      throw new Error(`${name} is another member of forum ${this.forumId}; send with another contextId`);
    }
    upsertMember(this.forumId, { name, kind: 'remote', remote: { door: this.forumId, contextId } });
    const ctx: DoorContext = { name, member, used: Date.now() };
    this.contexts.set(name, ctx);
    this.messaging.delivery.add(name, new DoorEndpoint(this, ctx));
    this.letIdleGo(ctx);
    return { name };
  }

  /** Past MAX_LIVE_CONTEXTS, let the longest idle contexts go (never `keep`, the one starting now). */
  private letIdleGo(keep: DoorContext): void {
    if (this.contexts.size <= MAX_LIVE_CONTEXTS) return;
    const idle = [...this.contexts.values()].filter((c) => !c.wait && c !== keep).sort((a, b) => a.used - b.used);
    for (const c of idle) {
      if (this.contexts.size <= MAX_LIVE_CONTEXTS) break;
      this.contexts.delete(c.name);
      this.messaging.delivery.remove(c.name);
    }
  }

  hasSession(name: string): boolean {
    return this.contexts.has(name);
  }

  /** The door's remote members on the forum's record. */
  listPersistedSessions(): Array<{ name: string; cwd: string }> {
    return Object.values(readMembers(this.forumId))
      .filter((m) => this.isOurs(m))
      .map((m) => ({ name: m.name, cwd: '' }));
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
    const to = this.messaging.resolve(ctx.member);
    if (!to) return { output: '', error: `${ctx.member} is no longer on forum ${this.forumId}` };
    ctx.used = Date.now();
    const ms = options.timeout && options.timeout > 0 ? options.timeout : DEFAULT_WAIT_MS;
    return new Promise((resolve) => {
      const wait: Wait = {
        postId: '',
        awaiting: new Set(),
        asked: [],
        onChunk: options.onChunk,
        onEvent: options.onEvent,
        done: false,
        finish: (result) => {
          if (wait.done) return;
          wait.done = true;
          clearTimeout(wait.timer);
          if (ctx.wait === wait) ctx.wait = undefined;
          ctx.used = Date.now();
          resolve(result);
        },
      };
      // Waiting before the post exists: an answer cannot come before it is looked for.
      ctx.wait = wait;
      let post: ForumPost;
      try {
        post = this.messaging.send({ from: name, to: [to], text: message }).post;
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
      // What came for the remote member while no task was open comes into this one.
      this.messaging.delivery.kick(name);
    });
  }

  /**
   * Posts for a context's remote member, into its open task: the answer ends the
   * wait, the rest are status updates. Posts after the answer wait for the next
   * task. 'pending' when no task is open.
   */
  take(ctx: DoorContext, posts: ForumPost[]): DeliverOutcome {
    const wait = ctx.wait;
    if (!wait || wait.done) return 'pending';
    const taken: string[] = [];
    for (const p of posts) {
      if (wait.done) break;
      taken.push(p.id);
      const kind = kindOf(p);
      const names = p.re.some((id) => wait.awaiting.has(id));
      if (kind === 'reply' && names) {
        const text = textOf(p);
        try {
          wait.onChunk?.(text);
        } catch {
          // The listener's own failure ends nothing.
        }
        wait.finish({ output: text });
      } else if (kind === 'notice' && names) {
        // The message could not be handed over in time (it expired).
        wait.finish({ output: '', error: textOf(p) });
      } else {
        const question = kind === 'message' && p.from === ctx.member;
        if (question) wait.asked.push(p.id);
        const event: A2aStatusEvent = {
          type: A2A_STATUS_EVENT,
          text: p.from === ctx.member ? textOf(p) : `${p.from}: ${textOf(p)}`,
          inputRequired: question,
          metadata: { [CLAWO_SESSION_EXTENSION]: { post: { id: p.id, from: p.from, kind, re: p.re } } },
        };
        try {
          wait.onEvent?.(event);
        } catch {
          // as above
        }
      }
    }
    recordDelivered(this.forumId, ctx.name, taken, 'push');
    return { via: 'push', recorded: true };
  }

  /** A message naming the task: a follow-up to the member, `re` the post in flight and the questions it answers. */
  async deliverMidTurn(name: string, text: string): Promise<boolean> {
    const ctx = this.contexts.get(name);
    const wait = ctx?.wait;
    if (!ctx || !wait || wait.done || !wait.postId) return false;
    const to = this.messaging.resolve(ctx.member);
    if (!to) return false;
    const post = this.messaging.send({ from: name, to: [to], text, re: [wait.postId, ...wait.asked] }).post;
    wait.awaiting.add(post.id);
    wait.asked = [];
    return true;
  }

  /** Stop waiting: the posts stay on the forum, and an answer that comes later waits for the context's next task. */
  async interruptSession(name: string): Promise<{ interrupted: boolean }> {
    const wait = this.contexts.get(name)?.wait;
    if (!wait || wait.done) return { interrupted: false };
    wait.finish({ output: '', error: 'interrupted' });
    return { interrupted: true };
  }

  /** The context let go: its endpoint, and its remote member unless `keepPersisted`. */
  async stopSession(name: string, opts: { keepPersisted?: boolean } = {}): Promise<void> {
    this.contexts.get(name)?.wait?.finish({ output: '', error: 'stopped' });
    this.contexts.delete(name);
    this.messaging.delivery.remove(name);
    if (opts.keepPersisted) return;
    const held = readMembers(this.forumId)[name];
    if (held && this.isOurs(held)) removeMember(this.forumId, name);
  }
}
