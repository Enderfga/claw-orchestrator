/**
 * A swarm, run: the board, who is handed what and when, what each member's
 * reply does, landing, and the swarm's end. The session manager is the host:
 * it starts and stops sessions, runs their turns and tells this when one ends.
 * See src/swarm.ts for the grammar and the state.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createForum, forumPosts, forumRuntimeAppend } from './kernel/forum/index.js';
import { lastPostId, pendingFor, recordDelivered, recordSettled } from './kernel/forum/ledger.js';
import { addStandaloneMember, recordRuntimeEvents, viewOf } from './kernel/forum/store.js';
import type { ForumPost } from './kernel/forum/index.js';
import { engineAllowed } from './delegation.js';
import { commandWord } from './command-timeouts.js';
import { parseModeSpec } from './modes.js';
import { EFFORT_LEVELS, type EffortLevel, type EngineType } from './types.js';
import {
  aheadOfActions,
  blockRecipients,
  checkWorkerName,
  COORDINATOR,
  COORDINATOR_BLOCKS,
  DEFAULT_SWARM_TURN_TIMEOUT_MS,
  DEFAULT_SWARM_TURNS,
  DEFAULT_SWARM_WORKERS,
  engineLabel,
  memberEngineLabel,
  newSwarmId,
  openSwarmOf,
  ownEngineAllowed,
  pairKey,
  renderSwarmInbox,
  renderSwarmRoster,
  saveSwarm,
  swarmBlocks,
  swarmBoardId,
  SWARM_ENDED,
  SWARM_FAILURES_TO_FAIL,
  SWARM_PAIR_LIMIT,
  SwarmPostRelay,
  withoutSwarmBlocks,
  workerSessionName,
  workerTarget,
  type SwarmBlock,
  type SwarmMember,
  type SwarmRunState,
  type SwarmSpec,
  type SwarmState,
  type SwarmWorkspace,
} from './swarm.js';
import {
  addWorkerWorktree,
  commitWorktree,
  hasUnlandedCommits,
  landBranch,
  putAwayWorktree,
  removeWorktree,
  repoState,
  syncWorktree,
  UnresolvedConflictError,
} from './swarm-git.js';
import type { FallbackTarget } from './failover.js';

/** What the swarm needs of the session manager. */
export interface SwarmHost {
  logger: { info(msg: string): void; warn(msg: string): void };
  /** Start a worker's session (resumed from `resumeId` when there is one). */
  startWorker(state: SwarmState, member: SwarmMember): Promise<void>;
  stopSession(name: string, opts?: { keepPersisted?: boolean }): Promise<void>;
  hasSession(name: string): boolean;
  /** No send in flight or queued, and no turn running. */
  isIdle(name: string): boolean;
  /**
   * Start a turn on the session carrying its board posts (`inboxFor`). Resolves once the turn
   * reaches the engine; rejects when it is refused before that. Its end comes to `turnEnded`.
   */
  startTurn(name: string, timeoutMs: number): Promise<void>;
  deliverMidTurn(name: string, text: string): Promise<boolean>;
  /** Stop the turn the session runs; `reason` is what its turn's error then says. */
  interrupt(name: string, reason?: string): Promise<void>;
  /** The conversation id a session resumes from. */
  resumeIdOf(name: string): string | undefined;
  /** The engine and model a session runs on (`target`: with its preset or agent), and whether it reads only. */
  describe(
    name: string,
  ): { engine: string; model?: string; target: FallbackTarget; readOnly: boolean; cwd: string } | undefined;
  /** Sessions that may still start. Undefined: no limit known. */
  freeSlots(): number | undefined;
  /** Whether an error ended a turn on a usage limit, and when it lifts. */
  usageLimit(name: string, error: string): { resetsAt?: string } | undefined;
  /** Whether an error is the spend cap. */
  isBudgetError(error: string): boolean;
  /** Whether a turn that ended with this error was ended by a person: the session interrupted, or stopped. */
  isInterruptError(name: string, error: string): boolean;
  /** Run `fn` holding the coordinator's workspace (under a name of the swarm's own) and the member's sends. */
  withLandHold<T>(coordinator: string, member: string, fn: () => Promise<T>): Promise<T>;
  /** What stopped workers spent, kept on the coordinator. */
  retiredUsd(coordinator: string): number;
  setRetiredUsd(coordinator: string, usd: number): void;
  /** The swarm changed state (`clawo swarm` follows it). */
  onState?(state: SwarmState): void;
}

/** A post as the board shows it. */
export interface SwarmBoardPost {
  id: string;
  ts: string;
  from: string;
  to: string[];
  body: string;
}

/** How a turn of a member ended. */
export interface SwarmTurnEnd {
  text: string;
  error?: string;
}

const STATE_SAVE_DEBOUNCE_MS = 50;
/** The longest post kept on the board. */
const SWARM_POST_TEXT_CHARS = 60_000;
/** How long a member that hit a usage limit with no time given waits before it is tried again. */
const LIMIT_BACKOFF_MS = 30 * 60_000;
/**
 * How long a member waits after a failed turn before it is handed the turn's posts again: two failures in a
 * row mark it failing, so a short outage must not use up both, and a turn that timed out is still being stopped.
 */
const FAILED_TURN_BACKOFF_MS = 30_000;

export class SwarmRuntime {
  readonly state: SwarmState;
  private readonly relays = new Map<string, SwarmPostRelay>();
  private pumpScheduled = false;
  private retryTimer?: NodeJS.Timeout;
  private saveTimer?: NodeJS.Timeout;
  /** Members whose turn this swarm started and has not seen end. */
  private readonly inTurn = new Set<string>();
  /** Members' sessions whose turn a pause stopped: the turn's error is the pause, not a failure. */
  private readonly pausedTurns = new Set<string>();
  /** By session: the turn its handed posts went with, settled when it ends. */
  private readonly turnOf = new Map<string, string>();
  /** Members of a reloaded swarm whose posts from unfinished turns are handed again, once. */
  private readonly resumed = new Set<string>();
  /** Actions run one after another, after the turn that wrote them. */
  private actions: Promise<void> = Promise.resolve();
  /** Actions queued and not finished: while any is, the swarm is not quiet (a worker being added is coming). */
  private actionsInFlight = 0;
  /** What the coordinator did in its turn now: a post to a member, or an action. */
  private coordinatorActed = false;
  private detached = false;
  /** The coordinator is being stopped to be resumed: no turn and no action starts any more. */
  private stopping = false;
  /** A worker is being added: its session may still be starting. */
  private adding = false;
  /** Workers whose session is being started: settles once it is up, or has failed to. */
  private readonly starting = new Map<SwarmMember, Promise<void>>();
  /** When a member whose turn failed may be handed posts again. */
  private readonly retryAt = new WeakMap<SwarmMember, number>();

  private constructor(
    private readonly host: SwarmHost,
    state: SwarmState,
  ) {
    this.state = state;
  }

  /**
   * The swarm a coordinator session leads: the one it left open (after a restart, an idle stop), or a
   * new one. A reloaded swarm's members are asleep until a post names them; posts handed in a turn
   * that never ended are handed again, once.
   */
  static attach(host: SwarmHost, coordinator: string, spec: SwarmSpec, cwd: string): SwarmRuntime {
    const open = openSwarmOf(coordinator);
    if (open) {
      open.spec = spec;
      SwarmRuntime.migrateLegacy(open);
      for (const m of Object.values(open.members)) {
        if (m.name !== COORDINATOR && m.state !== 'killed') m.state = 'asleep';
        if (m.name === COORDINATOR) m.state = 'idle';
      }
      if (open.state === 'waiting') open.state = 'running';
      open.paused = false;
      createForum(open.board, { looseNames: true });
      host.setRetiredUsd(coordinator, Math.max(host.retiredUsd(coordinator), open.retiredUsd));
      const rt = new SwarmRuntime(host, open);
      // Posts handed in a turn that never ended (its process died) are handed again, once.
      for (const m of Object.values(open.members)) rt.resumed.add(m.name);
      rt.save();
      rt.schedule();
      return rt;
    }
    const id = newSwarmId();
    const board = swarmBoardId(id);
    createForum(board, { looseNames: true, config: { push: 'none' } });
    addStandaloneMember(board, COORDINATOR);
    const now = new Date().toISOString();
    const state: SwarmState = {
      id,
      coordinator,
      board,
      cwd,
      spec,
      state: 'running',
      turns: 0,
      retiredUsd: 0,
      pairs: {},
      members: {
        [COORDINATOR]: {
          name: COORDINATOR,
          session: coordinator,
          engine: host.describe(coordinator)?.engine ?? 'claude',
          ...(host.describe(coordinator)?.model ? { model: host.describe(coordinator)!.model } : {}),
          workspace: { kind: 'inherit', cwd },
          readOnly: host.describe(coordinator)?.readOnly ?? false,
          state: 'idle',
          turns: 0,
          errors: 0,
          landed: [],
          briefed: true,
          addedAt: now,
        },
      },
      createdAt: now,
    };
    const rt = new SwarmRuntime(host, state);
    rt.save();
    // The branch the coordinator is on: a land merges only into it.
    void repoState(cwd).then((repo) => {
      if (repo?.branch && !rt.state.branch) {
        rt.state.branch = repo.branch;
        rt.save();
      }
    });
    return rt;
  }

  get id(): string {
    return this.state.id;
  }

  get ended(): boolean {
    return SWARM_ENDED.has(this.state.state);
  }

  /** The member a session is, or undefined. */
  memberOf(session: string): SwarmMember | undefined {
    return Object.values(this.state.members).find((m) => m.session === session);
  }

  /** Whether the swarm has work in flight: a member in a turn, or posts waiting to be handed. */
  get active(): boolean {
    if (this.ended || this.detached) return false;
    return Object.values(this.state.members).some(
      (m) =>
        m.state !== 'killed' &&
        (this.inTurn.has(m.session) || this.turnOf.has(m.session) || this.deliverable(m).length > 0),
    );
  }

  // ─── Board ────────────────────────────────────────────────────────────────

  /** The board's posts, oldest first (`since`: after that post id). */
  board(since?: string): SwarmBoardPost[] {
    return SwarmRuntime.boardOf(this.state.board, since);
  }

  /** A board's posts, oldest first, after `since`; none when the board cannot be read. */
  static boardOf(board: string, since?: string): SwarmBoardPost[] {
    try {
      return forumPosts(board, since ? { since } : {}).map(toBoardPost);
    } catch {
      return [];
    }
  }

  private live(name: string): SwarmMember | undefined {
    const m = this.state.members[name];
    return m && m.state !== 'killed' ? m : undefined;
  }

  /**
   * A post on the board, from a member or the orchestrator, to the members it names: `all` is
   * every member but its author; a name no live member has is answered to the author. Answers the
   * post, or undefined when nobody it names is there.
   */
  post(from: string, to: string[], body: string, opts: { quiet?: boolean } = {}): ForumPost | undefined {
    let text = body.trim();
    if (text.length > SWARM_POST_TEXT_CHARS) text = `${text.slice(0, SWARM_POST_TEXT_CHARS)}\n[… cut]`;
    if (!text || this.detached) return undefined;
    let recipients: string[] = [];
    const unknown: string[] = [];
    for (const n of to) {
      if (n === 'all') {
        recipients.push(
          ...Object.values(this.state.members)
            .filter((m) => m.state !== 'killed')
            .map((m) => m.name),
        );
      } else if (this.live(n)) recipients.push(n);
      else unknown.push(n);
    }
    recipients = [...new Set(recipients)].filter((n) => n !== from);
    // Two workers trading posts without the coordinator: past the limit, the next goes to the coordinator.
    const fromWorker = from !== COORDINATOR && from !== 'orchestrator' && !!this.state.members[from];
    const redirected: string[] = [];
    if (fromWorker) {
      recipients = recipients.flatMap((r) => {
        if (r === COORDINATOR) return [r];
        const key = pairKey(from, r);
        const n = (this.state.pairs[key] = (this.state.pairs[key] ?? 0) + 1);
        if (n > SWARM_PAIR_LIMIT) {
          redirected.push(r);
          return [COORDINATOR];
        }
        return [r];
      });
      recipients = [...new Set(recipients)];
    } else if (from === COORDINATOR) {
      for (const r of recipients) {
        for (const key of Object.keys(this.state.pairs)) if (key.split('|').includes(r)) delete this.state.pairs[key];
      }
    }
    const nl = text.indexOf('\n');
    const title = (nl < 0 ? text : text.slice(0, nl)).slice(0, 110) || '(post)';
    let post: ForumPost;
    try {
      post = forumRuntimeAppend(this.state.board, {
        from,
        title,
        body: nl < 0 ? '' : text.slice(nl + 1),
        direct: recipients,
        mentions: false,
        data: { kind: 'swarm', text },
      }).post;
    } catch (err) {
      this.host.logger.warn(`[swarm ${this.id}] could not post for ${from}: ${(err as Error).message}`);
      return undefined;
    }
    if (fromWorker && recipients.length) this.state.stallPosted = false;
    if (from === COORDINATOR && recipients.length) this.coordinatorActed = true;
    if (!opts.quiet && unknown.length && from !== 'orchestrator' && this.live(from)) {
      this.post('orchestrator', [from], `${post.id} reached nobody named ${unknown.join(', ')}: no such member.`);
    }
    if (redirected.length) {
      this.post(
        'orchestrator',
        [COORDINATOR],
        `${from} and ${redirected.join(', ')} have traded ${SWARM_PAIR_LIMIT} posts without you; ${post.id} came to you instead. Settle it, or post to them to let them go on.`,
      );
    }
    const failing = fromWorker ? recipients.filter((n) => this.state.members[n].state === 'failing') : [];
    if (failing.length) {
      this.post(
        'orchestrator',
        [from],
        `${post.id} is held: ${failing.join(', ')} is failing, and is handed posts again once the coordinator posts to it.`,
      );
    }
    this.save();
    this.schedule();
    return post;
  }

  // ─── A turn ───────────────────────────────────────────────────────────────

  /**
   * What a member's next turn carries in front of its message: the posts for it it has not been
   * handed, and the roster. Undefined when there is nothing (a session that is not a member, or no
   * posts and a message of its own).
   */
  inboxFor(session: string, hasMessage: boolean): { text: string; ids: string[] } | undefined {
    const m = this.memberOf(session);
    if (!m || this.detached) return undefined;
    const ids = this.pendingIds(m);
    if (!ids.length && hasMessage) return undefined;
    const byId = new Map(this.board().map((p) => [p.id, p]));
    const posts = ids.map((id) => byId.get(id)).filter((p): p is SwarmBoardPost => !!p);
    return { text: renderSwarmInbox(this.id, m.name, posts, this.roster()), ids };
  }

  /** The posts of a turn that went to the engine are handed, with that turn (settled when it ends). */
  handed(session: string, ids: string[], turn = `t-${Date.now().toString(36)}`): void {
    const m = this.memberOf(session);
    if (!m) return;
    if (ids.length) recordDelivered(this.state.board, m.name, ids, 'turn', turn);
    this.turnOf.set(session, turn);
    this.retryAt.delete(m);
    this.resumed.delete(m.name);
    this.pausedTurns.delete(session);
    m.briefed = true;
    if (m.state !== 'killed') m.state = 'working';
    this.state.turns++;
    m.turns++;
    this.relays.set(session, new SwarmPostRelay());
    if (m.name === COORDINATOR) this.coordinatorActed = false;
    this.save();
    // A turn past the limit ends the swarm, which stops it before it reaches its engine.
    if (this.state.turns > this.maxTurns()) void this.end('failed', this.turnsReached());
  }

  private maxTurns(): number {
    return this.state.spec.maxTurns ?? DEFAULT_SWARM_TURNS;
  }

  private turnsReached(): string {
    return `the swarm reached its ${this.maxTurns()} turns`;
  }

  /** A member's reply as it streams: each `<swarm-post>` it completes is posted now. */
  streamed(session: string, text: string): void {
    const m = this.memberOf(session);
    const relay = this.relays.get(session);
    if (!m || !relay || m.state === 'killed') return;
    for (const b of relay.take(aheadOfActions(text))) this.postBlock(m, b);
  }

  private postBlock(m: SwarmMember, b: SwarmBlock): void {
    const to = blockRecipients(b);
    if (!to.length) {
      this.post('orchestrator', [m.name], `Your <swarm-post> named nobody (to="…"); it was not posted.`);
      return;
    }
    this.post(m.name, to, b.body);
  }

  /**
   * A member's turn ended, however it started. Its posts go on the board, the coordinator's actions
   * run after it, and the text a caller sees comes back without the blocks.
   */
  turnEnded(session: string, end: SwarmTurnEnd): string {
    const m = this.memberOf(session);
    if (!m || this.detached) return end.text;
    this.inTurn.delete(session);
    const relay = this.relays.get(session) ?? new SwarmPostRelay();
    this.relays.delete(session);
    // A turn the swarm's pause stopped failed for that alone: its posts wait for the next turn.
    const paused = this.pausedTurns.delete(session) && !!end.error;
    const turn = this.turnOf.get(session);
    if (turn) {
      // What a failed turn carried is handed again, unless a person stopped the turn: starting it again is theirs.
      // A swarm being put to sleep stops its workers itself.
      const again = paused || (!!end.error && (this.stopping || !this.host.isInterruptError(session, end.error)));
      recordSettled(this.state.board, m.name, turn, !end.error, again);
      this.turnOf.delete(session);
    }
    this.noteResume(m);
    if (m.state === 'killed') {
      this.save();
      return withoutSwarmBlocks(end.text);
    }
    if (paused) {
      if (m.state === 'working') m.state = 'idle';
      this.save();
      this.schedule();
      return end.text;
    }
    if (end.error) {
      this.failedTurn(m, end.error);
      this.save();
      this.schedule();
      return end.text;
    }
    m.errors = 0;
    delete m.lastError;
    m.state = 'idle';
    const blocks = swarmBlocks(end.text);
    const visible = withoutSwarmBlocks(end.text, blocks);
    const posted = blocks.some((b) => b.kind === 'post');
    if (!posted && visible) {
      // A worker's reply with no post goes to the coordinator; the coordinator's is for the user,
      // kept on the board for anyone reading it, and wakes nobody.
      this.post(m.name, m.name === COORDINATOR ? [] : [COORDINATOR], visible);
    }
    // In the reply's order: posts ahead of the first action go now, the rest after the actions
    // before them (a post to a worker the reply adds goes once it is added).
    const actions = blocks.filter((b) => b.kind !== 'post');
    let queued = false;
    for (const b of blocks) {
      if (b.kind === 'post') {
        if (relay.has(b)) continue;
        if (!queued) this.postBlock(m, b);
        else this.queue(m, b, async () => this.postBlock(m, b));
        continue;
      }
      if (COORDINATOR_BLOCKS.has(b.kind) && m.name !== COORDINATOR) {
        this.post('orchestrator', [m.name], `<swarm-${b.kind}> is the coordinator's; ask it in a post instead.`);
        continue;
      }
      if (m.name === COORDINATOR) this.coordinatorActed = true;
      queued = true;
      this.queue(m, b, () => this.act(m, b));
    }
    if (m.name === COORDINATOR && this.state.stallPosted) {
      // Told the swarm was idle, it did nothing: it ends, unless the swarm has come alive meanwhile.
      if (!this.coordinatorActed && !actions.length && this.quiet(session)) {
        void this.end('stalled', 'every member was idle, and the coordinator did nothing more when told so');
      } else if (!this.quiet(session)) this.state.stallPosted = false;
    }
    this.save();
    this.schedule();
    return visible;
  }

  /** Keep the conversation a member's session resumes from, and the engine it is on: another cannot take it. */
  private noteResume(m: SwarmMember): void {
    const id = this.host.resumeIdOf(m.session);
    if (!id) return;
    m.resumeId = id;
    const on = this.host.describe(m.session)?.target;
    m.resumeOn = on ? engineLabel(on) : memberEngineLabel(m);
  }

  /** Run `fn` after the actions queued before it, its failure posted back to the member. */
  private queue(m: SwarmMember, b: SwarmBlock, fn: () => Promise<void>): void {
    this.actionsInFlight++;
    this.actions = this.actions
      .then(fn)
      .catch((err: Error) => {
        this.host.logger.warn(`[swarm ${this.id}] ${b.kind} failed: ${err.message}`);
        this.post('orchestrator', [m.name], `<swarm-${b.kind}> failed: ${err.message}`);
      })
      .finally(() => {
        this.actionsInFlight--;
        this.schedule();
      });
  }

  private failedTurn(m: SwarmMember, error: string): void {
    if (this.host.isBudgetError(error)) {
      void this.end('budget', error);
      return;
    }
    m.lastError = error.slice(0, 500);
    const limit = this.host.usageLimit(m.session, error);
    if (limit) {
      m.state = 'limited';
      m.limitedUntil = limit.resetsAt ?? new Date(Date.now() + LIMIT_BACKOFF_MS).toISOString();
      this.post(
        'orchestrator',
        [COORDINATOR],
        `${m.name} hit a usage limit${limit.resetsAt ? ` until ${limit.resetsAt}` : ''}: ${m.lastError}`,
      );
      return;
    }
    m.errors++;
    this.retryAt.set(m, Date.now() + FAILED_TURN_BACKOFF_MS);
    if (m.errors >= SWARM_FAILURES_TO_FAIL) {
      m.state = 'failing';
      m.failedAt = lastPostId(this.state.board);
      if (m.name === COORDINATOR) {
        void this.end('failed', `the coordinator's turns keep failing: ${m.lastError}`);
        return;
      }
      this.post(
        'orchestrator',
        [COORDINATOR],
        `${m.name}'s last ${m.errors} turns failed (${m.lastError}). Kill it and add another, or post to it to try again: it is handed what its failed turns carried too.`,
      );
    } else m.state = 'idle';
  }

  // ─── Delivery ─────────────────────────────────────────────────────────────

  /** The ids of the posts waiting for a member, from the board's own record of what it was handed. */
  private pendingIds(m: SwarmMember): string[] {
    return pendingFor(this.state.board, m.name, { includeUnsettled: this.resumed.has(m.name) }).pending.map(
      (p) => p.id,
    );
  }

  /**
   * The posts waiting for a member that will reach it by themselves: a failing member's are held until the
   * coordinator, which was told, posts to it after the failure.
   */
  private deliverable(m: SwarmMember): string[] {
    const waiting = this.pendingIds(m);
    if (m.state !== 'failing' || !waiting.length) return waiting;
    const released = this.board(m.failedAt).some((p) => p.from === COORDINATOR && waiting.includes(p.id));
    return released ? waiting : [];
  }

  /** How many posts wait for a member of a swarm (one not running here too). */
  static pendingCount(state: SwarmState, member: string): number {
    try {
      return pendingFor(state.board, member).pending.length;
    } catch {
      return 0;
    }
  }

  /**
   * A swarm saved before the board's record kept who was handed what: what its members were handed
   * goes on the record (posts in a turn that never ended as unsettled, handed once more), once.
   */
  private static migrateLegacy(state: SwarmState): void {
    let posts: ForumPost[] | undefined;
    for (const m of Object.values(state.members)) {
      const legacy = m as SwarmMember & { pending?: string[]; handed?: string[]; redelivered?: string[] };
      if (!Array.isArray(legacy.pending) && !Array.isArray(legacy.handed)) continue;
      posts ??= viewOf(state.board).posts;
      const waiting = new Set(legacy.pending ?? []);
      const inTurn = new Set((legacy.handed ?? []).filter((id) => !(legacy.redelivered ?? []).includes(id)));
      const done: string[] = [];
      const unsettled: string[] = [];
      for (const p of posts) {
        if (!p.direct?.includes(m.name) || waiting.has(p.id)) continue;
        (inTurn.has(p.id) ? unsettled : done).push(p.id);
      }
      if (done.length) {
        recordDelivered(state.board, m.name, done, 'turn', 'legacy');
        recordSettled(state.board, m.name, 'legacy', true);
      }
      if (unsettled.length) recordDelivered(state.board, m.name, unsettled, 'turn', 'legacy-unfinished');
      delete legacy.pending;
      delete legacy.handed;
      delete legacy.redelivered;
    }
  }

  /** Look again at who has posts to be handed, soon. */
  schedule(): void {
    if (this.pumpScheduled || this.detached) return;
    this.pumpScheduled = true;
    setImmediate(() => {
      this.pumpScheduled = false;
      this.pump().catch((err: Error) => this.host.logger.warn(`[swarm ${this.id}] ${err.message}`));
    });
  }

  private async pump(): Promise<void> {
    if (this.state.paused) return;
    const now = Date.now();
    let next: number | undefined;
    for (const m of Object.values(this.state.members)) {
      // Asked for each member: the swarm may end while one is started or handed its posts.
      if (this.ended || this.detached || this.stopping) return;
      if (m.state === 'killed' || !this.deliverable(m).length) continue;
      const retry = this.retryAt.get(m);
      if (retry !== undefined && retry > now) {
        next = Math.min(next ?? retry, retry);
        continue;
      }
      if (m.state === 'limited') {
        const until = m.limitedUntil ? Date.parse(m.limitedUntil) : NaN;
        if (!(until <= now)) {
          if (Number.isFinite(until)) next = Math.min(next ?? until, until);
          continue;
        }
        m.state = 'idle';
        delete m.limitedUntil;
      }
      if (this.inTurn.has(m.session)) {
        await this.deliverMidTurn(m);
        continue;
      }
      if (!this.host.hasSession(m.session)) {
        if (m.name === COORDINATOR) continue;
        try {
          await this.startSession(m);
        } catch (err) {
          if (this.live(m.name) !== m) continue;
          if (this.ended || this.stopping) return;
          m.state = 'failing';
          m.failedAt = lastPostId(this.state.board);
          m.lastError = (err as Error).message;
          this.post('orchestrator', [COORDINATOR], `${m.name} could not start again: ${m.lastError}`);
          continue;
        }
        // Killed while it started, or the swarm ended or was put to sleep: that stops the session.
        if (this.live(m.name) !== m) continue;
        if (this.ended || this.stopping) return;
      }
      if (!this.host.isIdle(m.session)) {
        await this.deliverMidTurn(m);
        continue;
      }
      // Its turns are spent: the swarm ends rather than start one past them.
      if (this.state.turns >= this.maxTurns()) {
        void this.end('failed', this.turnsReached());
        return;
      }
      this.inTurn.add(m.session);
      m.state = 'working';
      const timeout = this.state.spec.turnTimeoutMs ?? DEFAULT_SWARM_TURN_TIMEOUT_MS;
      this.host.startTurn(m.session, timeout).catch((err: Error) => {
        this.inTurn.delete(m.session);
        this.turnEnded(m.session, { text: '', error: err.message });
      });
    }
    if (next !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => this.schedule(), Math.max(1000, next - now));
      this.retryTimer.unref?.();
    }
    this.checkQuiet();
  }

  /** Start a worker's session, kept in `starting` until it is up or has failed to. */
  private startSession(m: SwarmMember): Promise<void> {
    const start = this.host.startWorker(this.state, m).finally(() => this.starting.delete(m));
    this.starting.set(
      m,
      start.catch(() => undefined),
    );
    return start;
  }

  /** End a worker's start still running: it may hang, or wait in a launcher's queue. */
  private async endStart(m: SwarmMember): Promise<void> {
    // Asked again: until its engine is started there is nothing to stop yet.
    for (let start = this.starting.get(m); start; start = this.starting.get(m)) {
      await this.host.stopSession(m.session).catch(() => undefined);
      await Promise.race([start, new Promise((r) => setTimeout(r, 50))]);
    }
  }

  private async deliverMidTurn(m: SwarmMember): Promise<void> {
    const ids = this.pendingIds(m);
    if (!ids.length) return;
    const byId = new Map(this.board().map((p) => [p.id, p]));
    const posts = ids.map((id) => byId.get(id)).filter((p): p is SwarmBoardPost => !!p);
    const ok = await this.host
      .deliverMidTurn(m.session, renderSwarmInbox(this.id, m.name, posts, this.roster()))
      .catch(() => false);
    if (!ok) return;
    // With the turn it went into: one that fails hands it again.
    recordDelivered(this.state.board, m.name, ids, 'push', this.turnOf.get(m.session));
    this.resumed.delete(m.name);
    this.save();
  }

  /**
   * Nothing is happening or coming: no action running, and every member idle with nothing it will be handed.
   * `ending`: a member whose turn is ending now counts as idle.
   */
  private quiet(ending?: string): boolean {
    if (this.actionsInFlight > 0) return false;
    return Object.values(this.state.members)
      .filter((m) => m.state !== 'killed')
      .every(
        (m) =>
          !this.deliverable(m).length &&
          !this.turnOf.has(m.session) &&
          (m.session === ending ||
            (!this.inTurn.has(m.session) && (!this.host.hasSession(m.session) || this.host.isIdle(m.session)))),
      );
  }

  /** Every member idle with nothing to read: the swarm waits, or, unattended, the coordinator is told once. */
  private checkQuiet(): void {
    if (this.ended) return;
    const quiet = this.quiet();
    if (!quiet) {
      this.setState('running');
      return;
    }
    if (!this.state.spec.unattended) {
      this.setState('waiting');
      return;
    }
    if (this.state.stallPosted) return;
    this.state.stallPosted = true;
    this.post(
      'orchestrator',
      [COORDINATOR],
      '[stall] Every member is idle and nothing is waiting to be read. Hand out the next step by name, land what is ready, or end the swarm with <swarm-done>.',
    );
  }

  private setState(s: SwarmRunState): void {
    if (this.state.state === s || this.ended) return;
    this.state.state = s;
    this.save();
    this.host.onState?.(this.state);
  }

  // ─── Actions ──────────────────────────────────────────────────────────────

  private async act(m: SwarmMember, b: SwarmBlock): Promise<void> {
    if (this.ended) return;
    if (this.stopping) throw new Error('the swarm was stopped before it ran; write it again');
    switch (b.kind) {
      case 'add':
        this.adding = true;
        return this.add(b).finally(() => (this.adding = false));
      case 'kill':
        return this.kill(b.attrs.name ?? '');
      case 'land':
        return this.land(b.attrs.name ?? '');
      case 'sync':
        return this.sync(m.name === COORDINATOR ? (b.attrs.name ?? '') : m.name, m.name);
      case 'done':
        return this.end('done', b.body || 'done');
      default:
        return;
    }
  }

  private async add(b: SwarmBlock): Promise<void> {
    const name = checkWorkerName(b.attrs.name);
    const brief = b.body.trim();
    if (!brief) throw new Error(`a worker needs a brief: what it owns, what it must not touch, what done looks like`);
    const prior = this.state.members[name];
    if (prior && prior.state !== 'killed') throw new Error(`${name} is already a member`);
    const live = Object.values(this.state.members).filter((m) => m.name !== COORDINATOR && m.state !== 'killed');
    const max = this.state.spec.maxWorkers ?? DEFAULT_SWARM_WORKERS;
    if (live.length >= max) throw new Error(`the swarm has ${live.length} workers, its most at a time; kill one first`);
    const free = this.host.freeSlots();
    if (free !== undefined && free < 1) throw new Error('no session slot is free on this server');

    const coordinator = this.state.members[COORDINATOR];
    const raw = (b.attrs.engine ?? '').trim();
    const target = raw ? workerTarget(raw) : undefined;
    const run = workerRun(b.attrs);
    // A model named apart from the engine is the worker's, and the engine list holds it as one named with it.
    const allowedAs = run.model
      ? { ...(target ?? { engine: coordinator.engine as EngineType }), model: run.model }
      : target;
    const own = this.host.describe(coordinator.session)?.target;
    const ownTarget: FallbackTarget = {
      ...(own?.engine === coordinator.engine ? own : {}),
      engine: coordinator.engine as EngineType,
      ...coordinatorModel(coordinator),
    };
    const allowed = allowedAs
      ? engineAllowed(allowedAs, this.state.spec.engines)
      : ownEngineAllowed(ownTarget, this.state.spec.engines);
    if (!allowed) {
      throw new Error(`this swarm's workers run only on ${this.state.spec.engines!.join(', ')}`);
    }
    // A mode sent to another engine goes only where the swarm's workers may run.
    if (run.source && !engineAllowed(workerTarget(run.source), this.state.spec.engines)) {
      throw new Error(
        `mode="${run.mode}" runs on ${run.source}, and this swarm's workers run only on ${this.state.spec.engines!.join(', ')}`,
      );
    }
    const engine = target?.engine ?? coordinator.engine;
    const roAttr = b.attrs['read-only'] ?? b.attrs.readonly;
    const wsAttr = (b.attrs.workspace ?? '').trim().toLowerCase();
    let readOnly = roAttr === undefined ? undefined : roAttr === 'true' || roAttr === '';
    let workspace: SwarmWorkspace;
    const session = workerSessionName(this.state.coordinator, name);
    if (wsAttr === 'inherit') {
      // Sharing the coordinator's directory, a worker reads only unless told it may write; under a
      // read-only coordinator it never writes there.
      readOnly = coordinator.readOnly ? true : (readOnly ?? true);
      workspace = { kind: 'inherit', cwd: this.state.cwd };
    } else if (wsAttr && wsAttr !== 'worktree') {
      const author = this.live(wsAttr);
      if (!author?.workspace.worktree) throw new Error(`workspace="${wsAttr}" names no worker with a worktree`);
      workspace = { kind: 'author', cwd: author.workspace.cwd, author: author.name };
      readOnly = readOnly ?? true;
    } else if (engine === 'a2a') {
      // A remote agent works where it runs: no worktree here, nothing to land. Under a read-only coordinator
      // it reads, as an agent such a session delegates to does.
      workspace = { kind: 'inherit', cwd: this.state.cwd };
      readOnly = coordinator.readOnly ? true : (readOnly ?? false);
    } else {
      const repo = await repoState(this.state.cwd);
      if (!repo) {
        throw new Error(
          `${this.state.cwd} is not in a git repository with a commit, so a worker cannot have a worktree; commit first, or add it with workspace="inherit"`,
        );
      }
      const branch = prior?.workspace.branch ?? `clawo/swarm-${this.id}/${name}`;
      const worktree = path.join(os.homedir(), '.claw-orchestrator', 'worktrees', `swarm-${this.id}-${name}`);
      const made = await addWorkerWorktree({
        repo: repo.repo,
        cwd: this.state.cwd,
        worktree,
        branch,
        baseSha: repo.head,
      });
      if (this.ended) {
        await putAwayWorktree(repo.repo, worktree, `swarm ${this.id}: ${name}'s work`);
        return;
      }
      workspace = { kind: 'worktree', cwd: made.cwd, repo: repo.repo, worktree, branch, baseSha: repo.head };
      readOnly = readOnly ?? false;
      if (repo.dirty.length && !made.resumed) {
        this.post(
          'orchestrator',
          [COORDINATOR],
          `${name}'s worktree starts from your last commit; your uncommitted changes (${repo.dirty.slice(0, 20).join(', ')}${repo.dirty.length > 20 ? ', …' : ''}) are not in it.`,
          { quiet: true },
        );
      }
    }
    const now = new Date().toISOString();
    const member: SwarmMember = {
      name,
      session,
      engine,
      ...(run.model
        ? { model: run.model }
        : target?.model
          ? { model: target.model }
          : !target
            ? coordinatorModel(coordinator)
            : {}),
      ...(raw ? { target: raw } : {}),
      ...(run.effort ? { effort: run.effort } : {}),
      ...(run.mode ? { mode: run.mode } : {}),
      ...(run.command ? { command: run.command } : {}),
      workspace,
      readOnly: !!readOnly,
      state: 'idle',
      ...(prior?.resumeId ? { resumeId: prior.resumeId, resumeOn: prior.resumeOn ?? memberEngineLabel(prior) } : {}),
      turns: prior?.turns ?? 0,
      errors: 0,
      landed: prior?.landed ?? [],
      briefed: false,
      addedAt: now,
    };
    this.state.members[name] = member;
    addStandaloneMember(this.state.board, name);
    try {
      // Put to sleep meanwhile, it is a member with its brief, and starts when the swarm goes on.
      if (!this.stopping) await this.startSession(member);
    } catch (err) {
      if (this.ended) return;
      if (this.stopping) return this.brief(member, brief);
      member.state = 'killed';
      if (workspace.kind === 'worktree' && workspace.repo && workspace.worktree && !prior) {
        await removeWorktree(workspace.repo, workspace.worktree).catch(() => undefined);
      }
      this.save();
      throw new Error(`${name} could not start: ${(err as Error).message}`);
    }
    // The end stops it with the other workers.
    if (this.ended) return;
    this.brief(member, brief);
  }

  private brief(m: SwarmMember, text: string): void {
    this.save();
    this.post(COORDINATOR, [m.name], text);
  }

  private async kill(raw: string): Promise<void> {
    const name = raw.trim().toLowerCase();
    const m = this.live(name);
    if (!m || m.name === COORDINATOR) throw new Error(`no worker named ${raw}`);
    m.state = 'killed';
    // What it had not been handed is no longer its to read; a worker added again under the name starts clean.
    const upTo = lastPostId(this.state.board);
    recordRuntimeEvents(this.state.board, [
      { ts: new Date().toISOString(), type: 'leave', who: m.name, expire: true, ...(upTo ? { upTo } : {}) },
    ]);
    this.save();
    const left = await this.retire(m, { kill: true, reason: 'the coordinator removed this worker from the swarm' });
    const branch = m.workspace.branch ? `; its branch ${m.workspace.branch} is kept` : '';
    const worktree = left ? `; its worktree ${m.workspace.worktree} is kept, its work not all committed: ${left}` : '';
    this.post('orchestrator', [COORDINATOR], `[killed] ${name}${branch}${worktree}.`);
  }

  /** Stop a worker's session and put its worktree away, its branch kept. Answers why the worktree had to stay, if it had. */
  private async retire(
    m: SwarmMember,
    opts: { kill?: boolean; keepWorktree?: boolean; reason?: string } = {},
  ): Promise<string | undefined> {
    await this.endStart(m);
    this.noteResume(m);
    if (this.host.hasSession(m.session)) {
      if (opts.kill) await this.host.interrupt(m.session, opts.reason).catch(() => undefined);
      await this.host
        .stopSession(m.session)
        .catch((err: Error) =>
          this.host.logger.warn(`[swarm ${this.id}] ${m.name} did not stop cleanly: ${err.message}`),
        );
    }
    this.inTurn.delete(m.session);
    this.state.retiredUsd = Math.max(this.state.retiredUsd, this.host.retiredUsd(this.state.coordinator));
    const ws = m.workspace;
    if (ws.kind === 'worktree' && ws.repo && ws.worktree && !opts.keepWorktree) {
      // Its engine may still be writing for a moment after the stop.
      await new Promise((r) => setTimeout(r, 1500));
      const left = await putAwayWorktree(ws.repo, ws.worktree, `swarm ${this.id}: ${m.name}'s work`).catch(
        (err: Error) => err.message,
      );
      if (left) this.host.logger.warn(`[swarm ${this.id}] ${m.name}'s worktree ${ws.worktree} is kept: ${left}`);
      return left;
    }
    return undefined;
  }

  private async land(raw: string): Promise<void> {
    const name = raw.trim().toLowerCase();
    const m = this.state.members[name];
    if (!m || m.name === COORDINATOR) throw new Error(`no worker named ${raw}`);
    const ws = m.workspace;
    if (ws.kind !== 'worktree' || !ws.branch) throw new Error(`${name} has no branch of its own to land`);
    if (this.state.members[COORDINATOR].readOnly) {
      throw new Error(
        `you work read-only, so nothing is merged into your directory; ${name}'s work is on ${ws.branch}`,
      );
    }
    const outcome = await this.host.withLandHold(this.state.coordinator, m.session, async () => {
      try {
        if (ws.worktree) await commitWorktree(ws.worktree, `swarm ${this.id}: ${name}'s work`);
      } catch (err) {
        if (err instanceof UnresolvedConflictError) return err;
        throw err;
      }
      return landBranch(this.state.cwd, ws.branch!, this.state.branch);
    });
    if (outcome instanceof UnresolvedConflictError) {
      const asked = this.live(name) ? ` ${name} has been asked to resolve it.` : ` It is in ${ws.worktree}.`;
      this.post('orchestrator', [COORDINATOR], `[not landed] ${name}: ${outcome.message}.${asked}`);
      if (this.live(name)) {
        this.post(
          'orchestrator',
          [name],
          `Your branch cannot be landed yet: ${outcome.message}. Resolve it, then say so.`,
        );
      }
      return;
    }
    if (outcome.ok) {
      m.landed.push(outcome.sha);
      this.save();
      this.post(
        'orchestrator',
        [COORDINATOR, ...(this.live(name) ? [name] : [])],
        `[landed] ${name}'s ${ws.branch} at ${outcome.sha.slice(0, 12)} (${outcome.files.length} files).`,
      );
      return;
    }
    if (outcome.reason === 'conflict' && ws.worktree && this.live(name)) {
      const sync = await this.host.withLandHold(this.state.coordinator, m.session, () =>
        syncWorktree(ws.worktree!, this.state.cwd),
      );
      this.post('orchestrator', [COORDINATOR], `[conflict] ${outcome.message}. ${name} has been asked to resolve it.`);
      this.post('orchestrator', [name], `Landing your branch conflicted. ${sync.message}`);
      return;
    }
    this.post('orchestrator', [COORDINATOR], `[not landed] ${name}: ${outcome.message}`);
  }

  private async sync(raw: string, asker: string): Promise<void> {
    const name = raw.trim().toLowerCase();
    const m = this.live(name);
    if (!m || m.workspace.kind !== 'worktree' || !m.workspace.worktree) {
      throw new Error(`${raw || asker} has no worktree to sync`);
    }
    const r = await this.host.withLandHold(this.state.coordinator, m.session, () =>
      syncWorktree(m.workspace.worktree!, this.state.cwd),
    );
    this.post('orchestrator', [name, ...(asker !== name ? [asker] : [])], `[sync] ${r.message}`);
  }

  // ─── Status, the end ─────────────────────────────────────────────────────

  private roster(): string {
    return renderSwarmRoster(
      Object.values(this.state.members)
        .filter((m) => m.state !== 'killed')
        .map((m) => ({
          name: m.name,
          engine: m.engine,
          model: m.model,
          state: this.inTurn.has(m.session) ? 'working' : m.state,
          where: m.workspace.cwd,
          branch: m.workspace.branch,
          readOnly: m.readOnly,
          ...(m.mode ? { mode: m.mode } : {}),
          ...(m.command ? { command: m.command } : {}),
        })),
    );
  }

  status(): Record<string, unknown> {
    return SwarmRuntime.statusOf(this.state, this.inTurn);
  }

  /** A swarm's status from its state; `working`: the sessions in a turn now. */
  static statusOf(s: SwarmState, working: ReadonlySet<string> = new Set()): Record<string, unknown> {
    const board = SwarmRuntime.boardOf(s.board);
    return {
      id: s.id,
      board: s.board,
      state: s.state,
      ...(s.reason ? { reason: s.reason } : {}),
      ...(s.summary ? { summary: s.summary } : {}),
      ...(s.paused ? { paused: true } : {}),
      turns: s.turns,
      maxTurns: s.spec.maxTurns ?? DEFAULT_SWARM_TURNS,
      posts: board.length,
      ...(board.length ? { lastPost: board[board.length - 1].id } : {}),
      members: Object.values(s.members).map((m) => ({
        name: m.name,
        session: m.session,
        engine: m.engine,
        ...(m.model ? { model: m.model } : {}),
        ...(m.effort ? { effort: m.effort } : {}),
        ...(m.mode ? { mode: m.mode } : {}),
        ...(m.command ? { command: m.command } : {}),
        state: working.has(m.session) ? 'working' : m.state,
        workspace: m.workspace.kind,
        cwd: m.workspace.cwd,
        ...(m.workspace.branch ? { branch: m.workspace.branch } : {}),
        ...(m.landed.length ? { landed: m.landed } : {}),
        readOnly: m.readOnly,
        pending: SwarmRuntime.pendingCount(s, m.name),
        turns: m.turns,
        ...(m.lastError ? { lastError: m.lastError } : {}),
        ...(m.limitedUntil ? { limitedUntil: m.limitedUntil } : {}),
      })),
      createdAt: s.createdAt,
      ...(s.endedAt ? { endedAt: s.endedAt } : {}),
    };
  }

  /** The coordinator was interrupted: every member's turn is stopped, and no turn starts until the user sends. */
  async interrupted(): Promise<void> {
    if (this.ended) return;
    this.state.paused = true;
    this.save();
    // The coordinator's own turn, if it has one, is being stopped by the same interrupt.
    this.pausedTurns.add(this.state.coordinator);
    for (const m of Object.values(this.state.members)) {
      if (m.name !== COORDINATOR && this.inTurn.has(m.session)) {
        this.pausedTurns.add(m.session);
        await this.host.interrupt(m.session, 'the coordinator was interrupted').catch(() => undefined);
      }
    }
  }

  /** The user sent to the coordinator: a paused swarm goes on. */
  userSent(): void {
    if (!this.state.paused) return;
    this.state.paused = false;
    this.save();
    this.schedule();
  }

  /**
   * The swarm ends: every worker stops, worktrees are put away with their branches kept, and the
   * end is posted with the branches that have work nobody landed.
   */
  async end(state: Exclude<SwarmRunState, 'running' | 'waiting'>, text: string): Promise<void> {
    if (this.ended) return;
    this.state.state = state;
    if (state === 'done') this.state.summary = text;
    else this.state.reason = text;
    this.state.endedAt = new Date().toISOString();
    this.save();
    const workers = Object.values(this.state.members).filter((m) => m.name !== COORDINATOR && m.state !== 'killed');
    const reason = `the swarm ended (${state}): ${text.split('\n')[0].slice(0, 200)}`;
    // Ended by a limit, the coordinator's turn in flight stops too: it would go on spending past it.
    if ((state === 'budget' || state === 'failed') && !this.host.isIdle(this.state.coordinator)) {
      await this.host.interrupt(this.state.coordinator, reason).catch(() => undefined);
    }
    for (const m of workers) await this.retire(m, { kill: state !== 'done', reason });
    const unlanded: string[] = [];
    const kept: string[] = [];
    for (const { workspace: ws } of Object.values(this.state.members)) {
      if (ws.kind !== 'worktree') continue;
      if (ws.branch && (await hasUnlandedCommits(this.state.cwd, this.state.branch ?? 'HEAD', ws.branch))) {
        unlanded.push(ws.branch);
      }
      if (ws.worktree && fs.existsSync(ws.worktree)) kept.push(ws.worktree);
    }
    const branches =
      (unlanded.length ? `\nBranches not landed: ${unlanded.join(', ')}.` : '') +
      (kept.length ? `\nWorktrees kept, their work not all committed: ${kept.join(', ')}.` : '');
    try {
      forumRuntimeAppend(this.state.board, {
        from: 'orchestrator',
        title: `[${state}] ${text.split('\n')[0].slice(0, 100)}`,
        body: `${text}${branches}`,
        mentions: false,
      });
    } catch {
      // The board is a record; an end is an end without it.
    }
    this.save();
    this.host.onState?.(this.state);
  }

  /**
   * The coordinator's session stops. `keep`: it stops to be resumed (an idle stop, a shutdown): the
   * workers sleep with their worktrees, and the swarm goes on when the coordinator is started again.
   * Otherwise the swarm ends `stopped`.
   */
  async detach(keep: boolean): Promise<void> {
    if (!keep) {
      await this.end('stopped', 'the coordinator was stopped');
    } else {
      this.stopping = true;
      // A worker still starting is a member with its brief first; the actions queued after it do not run.
      if (this.adding) {
        for (const m of [...this.starting.keys()]) await this.endStart(m);
        await this.actions;
      }
      for (const m of Object.values(this.state.members)) {
        if (m.name === COORDINATOR || m.state === 'killed') continue;
        await this.retire(m, { keepWorktree: true });
        m.state = 'asleep';
      }
      this.save();
    }
    this.detached = true;
    clearTimeout(this.retryTimer);
    this.flush();
  }

  private save(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), STATE_SAVE_DEBOUNCE_MS);
    this.saveTimer.unref?.();
  }

  /** Write the state now. */
  flush(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    try {
      this.state.retiredUsd = Math.max(this.state.retiredUsd, this.host.retiredUsd(this.state.coordinator));
      saveSwarm(this.state);
    } catch (err) {
      this.host.logger.warn(`[swarm ${this.id}] could not save its state: ${(err as Error).message}`);
    }
  }

  /** Actions still running (tests, and a stop that waits for them). */
  settled(): Promise<void> {
    return this.actions;
  }
}

/**
 * What a `<swarm-add>` says of how its worker runs, besides its engine: `model`, `effort`, and
 * `mode` or `command` for each of its turns. `source`: the engine a mode's route names, when it
 * names one. Throws on a value that is none, as an engine that is none is refused.
 */
export function workerRun(attrs: Record<string, string>): {
  model?: string;
  effort?: EffortLevel;
  mode?: string;
  command?: string;
  source?: string;
} {
  const model = (attrs.model ?? '').trim();
  const effort = (attrs.effort ?? '').trim().toLowerCase();
  const mode = (attrs.mode ?? '').trim();
  const command = (attrs.command ?? '').trim();
  if (effort && !(EFFORT_LEVELS as readonly string[]).includes(effort)) {
    throw new Error(`effort="${effort}" is none of ${EFFORT_LEVELS.join(', ')}`);
  }
  if (mode && command) throw new Error('a worker runs its turns as a mode or through a command, not both');
  if (command && !commandWord(command)) throw new Error('command must name an engine command, e.g. command="/boost"');
  let source: string | undefined;
  if (mode) {
    const opts = parseModeSpec(mode);
    if (opts.verb === 'swarm') throw new Error('a worker runs no swarm of its own: add more workers instead');
    const route = opts.route?.trim();
    if (route && route !== 'auto' && route !== 'native' && route !== 'clawo') source = route;
  }
  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort: effort as EffortLevel } : {}),
    ...(mode ? { mode } : {}),
    ...(command ? { command } : {}),
    ...(source ? { source } : {}),
  };
}

function coordinatorModel(c: SwarmMember): { model?: string } {
  return c.model ? { model: c.model } : {};
}

function toBoardPost(p: ForumPost): SwarmBoardPost {
  const text = typeof p.data?.text === 'string' ? p.data.text : p.body ? `${p.title}\n${p.body}` : p.title;
  return { id: p.id, ts: p.ts, from: p.from, to: p.direct ?? p.to, body: text };
}
