/**
 * The deliverer of one forum in one process: for each member it can reach, it
 * hands over what is pending, by that member's endpoint, under the member's
 * claim. It pulls: every pump reads what is pending from the forum's own
 * record, so a message that could not be handed over (a busy member, a closed
 * pane, a refused turn) is simply still pending at the next pump — when a post
 * arrives, when the member goes idle, when the forum's files change (another
 * process posted), and every half minute regardless.
 */

import fs from 'node:fs';
import path from 'node:path';
import { forumLocation } from '../kernel/forum/store.js';
import { claimFor, pendingFor, recordDelivered, recordExpired } from '../kernel/forum/ledger.js';
import { viewOf } from '../kernel/forum/store.js';
import type { ForumPost } from '../kernel/forum/types.js';
import { WakePolicy } from './policy.js';
import { renderMessages } from './standing.js';
import type { Endpoint } from './types.js';

export interface DelivererOptions {
  /** Messages older than this are not handed over: they expire and their senders are told. */
  expireMs: number;
  policy?: WakePolicy;
  /** Called with posts that expired for a member (after they were recorded expired). */
  onExpired?: (member: string, posts: ForumPost[]) => void;
  /** Posts in flight for a member in this process (in a turn being composed): not pending to anyone else. */
  inFlight?: (member: string) => ReadonlySet<string> | undefined;
  logger?: { warn(msg: string): void };
  /** How often the forum's files are looked at for posts from other processes. */
  pollMs?: number;
  /** How often every member is pumped regardless. */
  sweepMs?: number;
  /** Called when nothing waits for a member: its hook's markers can go. */
  onNothingPending?: (member: string) => void;
}

interface Registered {
  endpoint: Endpoint;
  /** Hand over once more what earlier turns of this member took and never finished (a restart). */
  includeUnsettled: boolean;
  /** A delivery failed: no turn of its own is started for it before this time. */
  backoffUntil?: number;
  backoffMs?: number;
}

/** After a failed delivery: the first wait, doubled on each failure in a row, up to the last. */
const FIRST_BACKOFF_MS = 15_000;
const MAX_BACKOFF_MS = 10 * 60_000;

export class Deliverer {
  private readonly members = new Map<string, Registered>();
  private readonly pumping = new Set<string>();
  private readonly again = new Set<string>();
  private readonly waiters = new Map<string, Array<() => void>>();
  private timer?: NodeJS.Timeout;
  private lastStamp = '';
  private lastSweep = 0;
  readonly policy: WakePolicy;

  constructor(
    readonly forumId: string,
    private readonly opts: DelivererOptions,
  ) {
    this.policy = opts.policy ?? new WakePolicy();
  }

  add(name: string, endpoint: Endpoint, opts: { includeUnsettled?: boolean } = {}): void {
    this.members.set(name, { endpoint, includeUnsettled: opts.includeUnsettled ?? false });
    this.start();
    this.kick(name);
  }

  remove(name: string): void {
    this.members.delete(name);
    if (this.members.size === 0) this.stop();
  }

  has(name: string): boolean {
    return this.members.has(name);
  }

  /** The endpoint `name` is delivered through. */
  endpoint(name: string): Endpoint | undefined {
    return this.members.get(name)?.endpoint;
  }

  names(): string[] {
    return [...this.members.keys()];
  }

  /** Pump one member soon, or every member. */
  kick(name?: string): void {
    const names = name === undefined ? [...this.members.keys()] : [name];
    for (const n of names) {
      if (!this.members.has(n)) continue;
      queueMicrotask(() => void this.pump(n));
    }
  }

  private start(): void {
    if (this.timer) return;
    const poll = this.opts.pollMs ?? 1_000;
    this.timer = setInterval(() => this.tick(), poll);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** What changes when another process posts or records a delivery. */
  private stamp(): string {
    try {
      const { spool, store } = forumLocation(this.forumId);
      return ['posts.jsonl', 'runtime-events.jsonl']
        .flatMap((f) => [path.join(spool, f), path.join(store, f)])
        .map((f) => {
          try {
            const st = fs.statSync(f);
            return `${st.size}:${st.mtimeMs}`;
          } catch {
            return '-';
          }
        })
        .join('|');
    } catch {
      return '';
    }
  }

  private tick(): void {
    const now = Date.now();
    const stamp = this.stamp();
    if (stamp !== this.lastStamp || now - this.lastSweep >= (this.opts.sweepMs ?? 30_000)) {
      this.lastStamp = stamp;
      this.lastSweep = now;
      this.kick();
    }
  }

  /**
   * Hand `name` what is pending for it, if it can be now. A pump already running for it goes round
   * once more, and this resolves when that round is done: a caller that just posted sees its post
   * handed over (or not) when this returns.
   */
  async pump(name: string): Promise<void> {
    if (!this.members.has(name)) return;
    if (this.pumping.has(name)) {
      this.again.add(name);
      return new Promise<void>((resolve) => {
        const list = this.waiters.get(name) ?? [];
        list.push(resolve);
        this.waiters.set(name, list);
      });
    }
    this.pumping.add(name);
    try {
      do {
        this.again.delete(name);
        const m = this.members.get(name);
        if (!m) break;
        try {
          await claimFor(this.forumId, name, () => this.handOver(name, m));
        } catch (err) {
          this.opts.logger?.warn(`[messaging] delivery to ${name} failed: ${(err as Error).message}`);
        }
      } while (this.again.has(name));
    } finally {
      this.pumping.delete(name);
      const waiting = this.waiters.get(name);
      this.waiters.delete(name);
      for (const resolve of waiting ?? []) resolve();
    }
  }

  private async handOver(name: string, m: Registered): Promise<void> {
    const includeUnsettled = m.includeUnsettled;
    m.includeUnsettled = false;
    const { pending: all, expired } = pendingFor(this.forumId, name, {
      expireMs: this.opts.expireMs,
      includeUnsettled,
    });
    if (expired.length) {
      recordExpired(
        this.forumId,
        name,
        expired.map((p) => p.id),
      );
      this.opts.onExpired?.(name, expired);
    }
    const busy = this.opts.inFlight?.(name);
    const pending = busy?.size ? all.filter((p) => !busy.has(p.id)) : all;
    if (all.length === 0) this.opts.onNothingPending?.(name);
    if (pending.length === 0) return;
    const state = await m.endpoint.state();
    if (state === 'absent') return;
    let wakers: ForumPost[] = [];
    // A member whose delivery just failed (a turn that could not start) is not woken again at once.
    const backingOff = m.backoffUntil !== undefined && Date.now() < m.backoffUntil;
    if (state === 'idle' && !backingOff) {
      const byId = new Map(viewOf(this.forumId).posts.map((p) => [p.id, p]));
      wakers = this.policy.wakers(name, pending, (id) => byId.get(id));
    }
    const batch = {
      posts: pending,
      text: renderMessages(this.forumId, pending, m.endpoint.answerBy),
      senders: [...new Set(pending.map((p) => p.from))],
    };
    const out = await m.endpoint.deliver(batch, { wake: wakers.length > 0 });
    if (out === 'failed') {
      m.backoffMs = Math.min(MAX_BACKOFF_MS, m.backoffMs ? m.backoffMs * 2 : FIRST_BACKOFF_MS);
      m.backoffUntil = Date.now() + m.backoffMs;
      return;
    }
    if (typeof out !== 'object') return;
    m.backoffMs = undefined;
    m.backoffUntil = undefined;
    if (!out.recorded) {
      recordDelivered(
        this.forumId,
        name,
        pending.map((p) => p.id),
        out.via,
        out.turn,
      );
    }
    // A wake of an idle member, however it went in (a turn of its own, its socket, its keyboard), counts.
    if (wakers.length && (out.via === 'turn' || out.via === 'socket' || out.via === 'keyboard')) {
      this.policy.noteWake(name, [...new Set(wakers.map((p) => p.from))]);
    }
  }
}
