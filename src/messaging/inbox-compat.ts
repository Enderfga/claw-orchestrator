/**
 * `InboxManager`, as the SDK has exported it: messages between sessions found
 * through a `SessionLookup`, now carried by clawo's messaging (src/messaging) on
 * a forum of the manager's own. The session manager uses `Messaging` directly;
 * this keeps code written against the earlier interface working.
 */

import { escapeAttr, fenceAgentText } from '../kernel/forum/grammar.js';
import type { ReplyBlock } from '../kernel/forum/post.js';
import type { ForumPost } from '../kernel/forum/types.js';
import type { InboxMessage, ISession } from '../types.js';
import { Messaging, MessageRelay, type SessionHost } from './index.js';

/** Callback interface — allows InboxManager to look up sessions without depending on SessionManager. */
export interface SessionLookup {
  getSession(name: string): { session: ISession } | undefined;
  exists(name: string): boolean;
  allNames(): Iterable<string>;
  /**
   * Start a turn carrying `text` on the named session without waiting for its reply. Resolves once
   * the turn has reached the engine; rejects when it could not start, which leaves the message
   * waiting. `context.replyTo`: the session an answer written in that turn goes back to.
   */
  deliver?(name: string, text: string, context?: { replyTo?: string }): Promise<void>;
  /** Hand `text` to the named session's turn in flight; false when it could not. */
  deliverMidTurn?(name: string, text: string): Promise<boolean>;
}

let instances = 0;

export class InboxManager {
  readonly forumId: string;
  private readonly messaging: Messaging;
  private lookup?: SessionLookup;

  constructor(opts: { forumId?: string; logger?: { warn(msg: string): void } } = {}) {
    const n = instances++;
    this.forumId = opts.forumId ?? `fm-sessions-${process.pid}-${Date.now().toString(36)}${n ? `-${n}` : ''}`;
    this.messaging = new Messaging({ forumId: this.forumId, ...(opts.logger ? { logger: opts.logger } : {}) });
  }

  static escapeXmlAttr(s: string): string {
    return escapeAttr(s);
  }

  static fenceEnvelopeTags(s: string): string {
    return fenceAgentText(s);
  }

  wrapCrossSessionMessage(msg: InboxMessage): string {
    const attrs = `from="${escapeAttr(msg.from)}"${msg.summary ? ` summary="${escapeAttr(msg.summary)}"` : ''}`;
    return `<cross-session-message ${attrs}>\n${fenceAgentText(msg.text)}\n</cross-session-message>`;
  }

  private get host(): SessionHost {
    const session = (n: string) => this.lookup?.getSession(n)?.session;
    return {
      state: (n) => {
        const s = session(n);
        if (!s || !s.isReady) return 'absent';
        return s.isBusy ? 'busy' : 'idle';
      },
      canSteer: (n) => !!this.lookup?.deliverMidTurn || typeof session(n)?.deliverMidTurn === 'function',
      steer: async (n, text) => {
        if (this.lookup?.deliverMidTurn) return this.lookup.deliverMidTurn(n, text);
        return (await session(n)?.deliverMidTurn?.(text)) ?? false;
      },
      startTurn: async (n) => {
        const inbox = this.messaging.turnInbox(n);
        if (!inbox) return;
        const turn = Messaging.turnId();
        try {
          if (this.lookup?.deliver) {
            await this.lookup.deliver(n, inbox.text, inbox.replyTo ? { replyTo: inbox.replyTo } : {});
          } else {
            await session(n)?.send(inbox.text, { waitForComplete: false });
          }
          this.messaging.handed(n, inbox.ids, turn);
        } catch (err) {
          this.messaging.released(n, inbox.ids);
          throw err;
        }
      },
      describe: () => ({}),
    };
  }

  join(name: string, lookup?: SessionLookup): void {
    if (lookup) this.lookup = lookup;
    this.messaging.join(name, this.host, { resumed: false });
  }

  leave(name: string, opts: { expire?: boolean } = {}): void {
    this.messaging.leave(name, opts);
  }

  isMember(name: string): boolean {
    return this.messaging.isMember(name);
  }

  close(): void {
    this.messaging.close();
  }

  /**
   * Send a message from one session to another (or to every other with `*`).
   * `delivered`: a recipient got it now. `queued`: a recipient's copy waits.
   */
  async sendTo(
    from: string,
    to: string,
    message: string,
    lookup: SessionLookup,
    summary?: string,
    onBroadcastError?: (name: string, err: Error) => void,
  ): Promise<{ delivered: boolean; queued: boolean }> {
    if (!lookup.exists(from)) throw new Error(`Sender session '${from}' not found`);
    if (to !== '*' && !lookup.exists(to)) throw new Error(`Target session '${to}' not found`);
    if (to === from) throw new Error(`Session '${from}' cannot send a message to itself`);
    this.lookup = lookup;
    const recipients =
      to === '*'
        ? [...new Set(lookup.allNames())].filter((n) => n !== from && lookup.getSession(n))
        : lookup.getSession(to)
          ? [to]
          : [];
    if (recipients.length === 0) return { delivered: false, queued: false };
    for (const n of [from, ...recipients]) this.join(n);
    try {
      const r = await this.messaging.sendAndDeliver({ from, to: recipients, text: message, summary });
      return { delivered: r.delivered.length > 0, queued: r.queued.length > 0 };
    } catch (err) {
      if (to === '*') for (const n of recipients) onBroadcastError?.(n, err as Error);
      throw err;
    }
  }

  /** A record on the forum from the orchestrator, handed to nobody. */
  async note(title: string, body: string, data?: Record<string, unknown>): Promise<void> {
    this.messaging.note(title, body, data);
  }

  /** The relay of one turn of `name`: its `<new-forum-post>` blocks go back to whom they answer. */
  replyRelay(name: string, opts: { replyTo?: string } = {}): MessageRelay | undefined {
    return this.messaging.replyRelay(name, opts);
  }

  /** Post one answer block of `from`; undefined when it answers nobody. */
  reply(from: string, block: ReplyBlock, opts: { replyTo?: string } = {}): ForumPost | undefined {
    const relay = this.messaging.replyRelay(from, opts);
    if (!relay) return undefined;
    const attrs = [`title="${escapeAttr(block.title)}"`, ...(block.re.length ? [`re="${block.re.join(' ')}"`] : [])];
    return relay.take(`<new-forum-post ${attrs.join(' ')}>${block.body}</new-forum-post>`)[0];
  }

  inbox(name: string, unreadOnly = true): InboxMessage[] {
    return this.messaging.inbox(name, unreadOnly).map((m) => ({
      from: m.from,
      text: m.text,
      timestamp: m.timestamp,
      read: m.read,
      ...(m.summary !== undefined ? { summary: m.summary } : {}),
    }));
  }

  /** Hand a session every waiting message in one turn; how many. */
  async deliverInbox(name: string, lookup: SessionLookup): Promise<number> {
    if (!lookup.getSession(name)) throw new Error(`Session '${name}' not found`);
    this.lookup = lookup;
    this.join(name);
    return this.messaging.deliverNow(name);
  }

  /** What `name` has not had is no longer its mail. */
  clear(name: string): void {
    this.leave(name, { expire: true });
  }
}
