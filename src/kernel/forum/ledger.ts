/**
 * Who has been handed what, on a forum where every message is the runtime's (the
 * standing forum, a swarm's board): the one record of delivery.
 *
 * A post sent to a member by name (`direct`) is pending for it until the
 * runtime records handing it over (`delivered`). A delivery with a turn is
 * settled when that turn ends (`settled`); one whose turn never ended — its
 * process died — can be handed over once more. A post nobody could hand over in
 * time is `expired`. All of it is read from the runtime's own record (the
 * store's runtime events), never from the spool, which any agent can write.
 *
 * Handing over is claimed per member (`claimFor`), across processes, so a hook,
 * a keyboard delivery and a session host never hand the same post over twice.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pidAlive } from './members.js';
import { liveHubs } from './registry.js';
import { appendLine, forumLocation, forumRuntimeEvents, recordRuntimeEvents, viewOf } from './store.js';
import type { ForumDeliveryVia, ForumEvent, ForumPost } from './types.js';
import { beforeEpoch, epochOf, isVouched } from './view.js';

/** How often a post may be handed over with a turn that never ended before it is no longer handed over again. */
const MAX_HANDINGS = 2;

export interface PendingOptions {
  /** Posts older than this are returned as `expired` rather than pending. */
  expireMs?: number;
  now?: number;
  /**
   * Also count as pending a post handed over only with turns that never ended
   * (each recorded, none settled), at most MAX_HANDINGS times in all: for a host
   * that knows its earlier turns died with their process.
   */
  includeUnsettled?: boolean;
}

/** What is waiting for a member: oldest first. */
export interface Pending {
  pending: ForumPost[];
  /** Older than `expireMs`: to be recorded expired and their senders told. */
  expired: ForumPost[];
}

interface DeliveryState {
  count: number;
  /** Handed over other than with an unsettled turn (pushed, typed, settled): done. */
  final: boolean;
  turns: string[];
}

/** By post id: how the runtime handed posts to `who`, and the posts that expired for it. */
function deliveries(events: ForumEvent[], who: string): { byPost: Map<string, DeliveryState>; expired: Set<string> } {
  const settled = new Set<string>();
  const requeued = new Set<string>();
  for (const e of events) {
    if (e.type === 'settled' && e.who === who) (e.requeue ? requeued : settled).add(e.turn);
  }
  const byPost = new Map<string, DeliveryState>();
  const expired = new Set<string>();
  for (const e of events) {
    if (e.who !== who) continue;
    if (e.type === 'expired') expired.add(e.id);
    if (e.type !== 'delivered') continue;
    // Handed with a turn that was stopped before it did its work: as if never handed.
    if (e.turn && requeued.has(e.turn)) continue;
    let s = byPost.get(e.id);
    if (!s) byPost.set(e.id, (s = { count: 0, final: false, turns: [] }));
    s.count++;
    if (e.via !== 'turn' || !e.turn || settled.has(e.turn)) s.final = true;
    else s.turns.push(e.turn);
  }
  return { byPost, expired };
}

/** Whether a post is a message for `who`: the runtime wrote it, it names `who` as a recipient, someone else wrote it. */
export function isMessageFor(id: string, p: ForumPost, who: string): boolean {
  return p.from !== who && !!p.direct?.includes(who) && isVouched(id, p);
}

/** The posts waiting for `who`, in its current membership (after its last leave with `expire`). */
export function pendingFor(id: string, who: string, opts: PendingOptions = {}): Pending {
  return pendingAmong(id, who, viewOf(id).posts, forumRuntimeEvents(id), opts);
}

/** `pendingFor` of everyone a post was sent to by name, in one pass over the forum; who has nothing is left out. */
export function pendingByMember(id: string, opts: PendingOptions = {}): Map<string, Pending> {
  const posts = new Map<string, ForumPost[]>();
  const events = new Map<string, ForumEvent[]>();
  const add = <T>(map: Map<string, T[]>, who: string, item: T): void => {
    const list = map.get(who);
    if (list) list.push(item);
    else map.set(who, [item]);
  };
  for (const p of viewOf(id).posts) for (const who of new Set(p.direct ?? [])) add(posts, who, p);
  for (const e of forumRuntimeEvents(id)) add(events, e.who, e);
  const out = new Map<string, Pending>();
  for (const [who, sent] of posts) {
    const p = pendingAmong(id, who, sent, events.get(who) ?? [], opts);
    if (p.pending.length || p.expired.length) out.set(who, p);
  }
  return out;
}

function pendingAmong(
  id: string,
  who: string,
  posts: ForumPost[],
  events: ForumEvent[],
  opts: PendingOptions,
): Pending {
  const epoch = epochOf(events, who);
  const { byPost, expired: gone } = deliveries(events, who);
  const now = opts.now ?? Date.now();
  const pending: ForumPost[] = [];
  const expired: ForumPost[] = [];
  for (const p of posts) {
    if (beforeEpoch(p, epoch) || gone.has(p.id)) continue;
    const s = byPost.get(p.id);
    if (s && (s.final || !opts.includeUnsettled || s.count >= MAX_HANDINGS)) continue;
    if (!isMessageFor(id, p, who)) continue;
    const age = now - Date.parse(p.ts);
    if (opts.expireMs !== undefined && age > opts.expireMs) expired.push(p);
    else pending.push(p);
  }
  return { pending, expired };
}

/**
 * Where one post stands for `who`: handed over (with a turn that never ended, too), recorded as
 * not handed over (`expired`: it ran out of time, or its recipient refused it), or still waiting.
 */
export function deliveryStateOf(id: string, who: string, postId: string): 'delivered' | 'expired' | 'pending' {
  const { byPost, expired } = deliveries(forumRuntimeEvents(id), who);
  if (expired.has(postId)) return 'expired';
  return byPost.has(postId) ? 'delivered' : 'pending';
}

/** Every message `who` has had in its current membership, newest `max`: what an inbox listing shows. */
export function messagesFor(id: string, who: string, max = 50): Array<{ post: ForumPost; handed: boolean }> {
  const { posts } = viewOf(id);
  const events = forumRuntimeEvents(id);
  const epoch = epochOf(events, who);
  const { byPost, expired } = deliveries(events, who);
  return posts
    .filter((p) => !beforeEpoch(p, epoch) && isMessageFor(id, p, who))
    .slice(-max)
    .map((post) => ({ post, handed: byPost.has(post.id) || expired.has(post.id) }));
}

function record(id: string, events: ForumEvent[]): void {
  if (!events.length) return;
  recordRuntimeEvents(id, events);
  // The spool's events too, for a forum command's view of what it has seen; through a live hub when there is one.
  const hub = liveHubs.get(id);
  const delivered = events.filter((e) => e.type === 'delivered');
  if (hub && delivered.length === events.length) return;
  try {
    const file = path.join(forumLocation(id).spool, 'events.jsonl');
    if (fs.existsSync(path.dirname(file))) for (const e of events) appendLine(file, e);
  } catch {
    // The runtime's record has it.
  }
}

/** Record posts handed to `who` (`turn`: with that turn, settled when it ends). */
export function recordDelivered(id: string, who: string, ids: string[], via: ForumDeliveryVia, turn?: string): void {
  const ts = new Date().toISOString();
  record(
    id,
    ids.map((pid) => ({ ts, type: 'delivered', who, id: pid, via, ...(turn ? { turn } : {}) }) satisfies ForumEvent),
  );
}

/**
 * Record that `who`'s turn `turn` ended: what it was handed over with is settled — or, with `requeue` (a turn
 * stopped before it did its work), waits to be handed again.
 */
export function recordSettled(id: string, who: string, turn: string, ok: boolean, requeue = false): void {
  record(id, [{ ts: new Date().toISOString(), type: 'settled', who, turn, ok, ...(requeue ? { requeue: true } : {}) }]);
}

/** The last post on the forum now: what a leave with `expire` puts behind the member. */
export function lastPostId(id: string): string | undefined {
  return viewOf(id).posts.at(-1)?.id;
}

/** Record posts that expired for `who`. */
export function recordExpired(id: string, who: string, ids: string[]): void {
  const ts = new Date().toISOString();
  record(
    id,
    ids.map((pid) => ({ ts, type: 'expired', who, id: pid }) satisfies ForumEvent),
  );
}

// ─── Claims ─────────────────────────────────────────────────────────────────

/** A claim older than this was left by a holder that died mid-delivery, and is broken. */
const CLAIM_STALE_MS = 120_000;
/** A claim that names no pid is broken once it is this old: a holder writes its pid right after making the file. */
const UNNAMED_CLAIM_MS = 250;

function claimFile(id: string, who: string): string {
  return path.join(forumLocation(id).store, 'claims', `${encodeURIComponent(who)}.lock`);
}

/** Claims this process holds now, by file: one of ours on disk that is not here was left behind. */
const heldHere = new Set<string>();

/** Break a claim left behind: its holder is gone, it is this process's and not held, or it is older than CLAIM_STALE_MS. */
function breakStale(lock: string): boolean {
  let st: fs.Stats;
  let pid = 0;
  try {
    st = fs.statSync(lock);
    pid = Number(fs.readFileSync(lock, 'utf8').trim()) || 0;
  } catch {
    return true;
  }
  // Made a moment ago by a holder that has yet to write its pid.
  if (!pid && Date.now() - st.mtimeMs < UNNAMED_CLAIM_MS) return false;
  const leftHere = pid === process.pid && !heldHere.has(lock);
  if (!leftHere && pidAlive(pid) && Date.now() - st.mtimeMs < CLAIM_STALE_MS) return false;
  try {
    if (fs.statSync(lock).ino === st.ino) fs.renameSync(lock, `${lock}.stale.${process.pid}.${Date.now()}`);
    return true;
  } catch {
    return true;
  }
}

/**
 * Take the claim on handing posts to `who`, across processes: the call that gives it back, or undefined
 * when someone else holds it. For a caller that hands over now and records it later; others use
 * `claimFor` or `tryClaimSync`.
 */
export function holdClaim(id: string, who: string): (() => void) | undefined {
  const lock = claimFile(id, who);
  fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
  let fd: number | undefined;
  for (let attempt = 0; attempt < 2 && fd === undefined; attempt++) {
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || !breakStale(lock)) return undefined;
    }
  }
  if (fd === undefined) return undefined;
  let ino: number | undefined;
  try {
    fs.writeSync(fd, String(process.pid));
    ino = fs.fstatSync(fd).ino;
  } finally {
    fs.closeSync(fd);
  }
  heldHere.add(lock);
  return () => {
    heldHere.delete(lock);
    try {
      if (fs.statSync(lock).ino === ino) fs.unlinkSync(lock);
    } catch {
      // Broken by another as stale.
    }
  };
}

/**
 * Run `fn` as the one handing posts to `who` now, across processes. `ok: false`
 * when someone else is (a hook, another host): it will see the same pending
 * posts when it is done, so nothing waits on this caller.
 */
export async function claimFor<T>(
  id: string,
  who: string,
  fn: () => Promise<T> | T,
): Promise<{ ok: true; value: T } | { ok: false }> {
  const release = holdClaim(id, who);
  if (!release) return { ok: false };
  try {
    return { ok: true, value: await fn() };
  } finally {
    release();
  }
}

/** The same claim, synchronous. */
export function tryClaimSync<T>(id: string, who: string, fn: () => T): { ok: true; value: T } | { ok: false } {
  const release = holdClaim(id, who);
  if (!release) return { ok: false };
  try {
    return { ok: true, value: fn() };
  } finally {
    release();
  }
}
