/**
 * The shapes of clawo's messaging: what a member is handed, how it is reached,
 * and what a delivery did.
 */

import type { ForumDeliveryVia, ForumPost } from '../kernel/forum/types.js';

/**
 * What a post is. `message`: written to someone, may start a turn of theirs.
 * `reply`: an answer, which starts a turn only when it answers a message its
 * recipient sent. `notice`: from clawo itself (expired, could not be handed
 * over, a delegated job ended); never starts a turn, but for a delegated job's
 * end where the session asked to be woken (`delegation.notify`).
 */
export type MessageKind = 'message' | 'reply' | 'notice';

/** Where a member is now: not reachable, free, or in a turn. */
export type MemberState = 'absent' | 'idle' | 'busy';

/** The posts a member is about to be handed, rendered for it. */
export interface Batch {
  posts: ForumPost[];
  text: string;
  senders: string[];
}

/**
 * What a delivery did. `{ via }`: handed over that way (`turn`: with the turn
 * named; `recorded`: the endpoint recorded the delivery itself). `'pending'`:
 * not now, it waits (for idle, for a hook). `'failed'`: could not, it waits.
 */
export type DeliverOutcome = { via: ForumDeliveryVia; turn?: string; recorded?: boolean } | 'pending' | 'failed';

/** How the posts for one member reach it. */
export interface Endpoint {
  readonly kind: 'session' | 'tty' | 'remote' | 'pull';
  state(): MemberState | Promise<MemberState>;
  /** How an answer is written: in a reply block, or with the `clawo msg` command. */
  readonly answerBy: 'block' | 'cli';
  /**
   * Hand the batch over. `wake`: an idle member may be given a turn of its own
   * for it (the wake rules allow it); otherwise it waits for the member's next turn.
   */
  deliver(batch: Batch, opts: { wake: boolean }): Promise<DeliverOutcome>;
}

/** A message as an inbox lists it. */
export interface MessageView {
  id: string;
  from: string;
  to: string[];
  text: string;
  summary?: string;
  kind: MessageKind;
  re: string[];
  timestamp: string;
  /** Handed over (or expired). */
  read: boolean;
  /** Sent by a script, not an agent: it takes no answer. */
  script?: boolean;
}
