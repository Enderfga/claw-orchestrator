/**
 * When a message may start a turn of its own on an idle member, and how much a
 * sender may post: the rules that let agents talk without talking forever.
 *
 * - A `message` may start a turn.
 * - A `reply` starts one only when it answers a message its recipient sent: a
 *   question asked and gone idle is woken by its answer. An answer to an answer
 *   waits for the recipient's next turn.
 * - A peer's post whose link may not wake (`noWake`, peers.ts) never starts a turn.
 * - A `notice` never starts a turn, except clawo's notice that a job a session
 *   delegated has ended, when the session asked to be woken for it
 *   (`delegation.notify`, on by default).
 * - Two members that keep waking each other are stopped at `pairLimit` wakes in
 *   a row (within `pairWindowMs`); after that their messages ride each one's next turn.
 * - A sender posts at most `perMinute` messages a minute.
 */

import type { ForumPost } from '../kernel/forum/types.js';
import { isDelegateWake, kindOf } from './standing.js';

export interface WakePolicyOptions {
  pairLimit?: number;
  pairWindowMs?: number;
  perMinute?: number;
}

export const DEFAULT_PAIR_LIMIT = 6;
const DEFAULT_PAIR_WINDOW_MS = 30 * 60_000;
const DEFAULT_PER_MINUTE = 30;

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\n${b}` : `${b}\n${a}`;
}

export class WakePolicy {
  private readonly pairLimit: number;
  private readonly pairWindowMs: number;
  private readonly perMinute: number;
  private readonly pairs = new Map<string, { count: number; last: number }>();
  private readonly sent = new Map<string, number[]>();

  constructor(opts: WakePolicyOptions = {}) {
    this.pairLimit = opts.pairLimit ?? DEFAULT_PAIR_LIMIT;
    this.pairWindowMs = opts.pairWindowMs ?? DEFAULT_PAIR_WINDOW_MS;
    this.perMinute = opts.perMinute ?? DEFAULT_PER_MINUTE;
  }

  private pairCount(a: string, b: string, now: number): number {
    const p = this.pairs.get(pairKey(a, b));
    if (!p || now - p.last > this.pairWindowMs) return 0;
    return p.count;
  }

  /**
   * The posts of a batch that may start a turn on an idle `recipient`.
   * `lookup` finds a post a reply answers.
   */
  wakers(recipient: string, posts: ForumPost[], lookup: (id: string) => ForumPost | undefined, now = Date.now()) {
    return posts.filter((p) => {
      // A peer whose link may not wake: its posts wait for the member's next turn.
      if (p.data?.noWake === true) return false;
      const kind = kindOf(p);
      if (kind === 'notice' && !isDelegateWake(p)) return false;
      if (kind === 'reply') {
        const asked = p.re.some((id) => {
          const q = lookup(id);
          return !!q && q.from === recipient && kindOf(q) === 'message';
        });
        if (!asked) return false;
      }
      return this.pairCount(p.from, recipient, now) < this.pairLimit;
    });
  }

  /** A turn of `recipient` was started for messages from `senders`. */
  noteWake(recipient: string, senders: string[], now = Date.now()): void {
    for (const s of new Set(senders)) {
      const key = pairKey(s, recipient);
      const p = this.pairs.get(key);
      if (!p || now - p.last > this.pairWindowMs) this.pairs.set(key, { count: 1, last: now });
      else {
        p.count++;
        p.last = now;
      }
    }
  }

  /** Count a message from `sender`; throws past `perMinute` in the last minute. */
  admit(sender: string, now = Date.now()): void {
    const times = (this.sent.get(sender) ?? []).filter((t) => now - t < 60_000);
    if (times.length >= this.perMinute) {
      throw new Error(`${sender} has sent ${times.length} messages in the last minute; wait before sending more`);
    }
    times.push(now);
    this.sent.set(sender, times);
  }
}
