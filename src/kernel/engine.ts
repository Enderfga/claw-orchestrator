/**
 * The run kernel.
 *
 * A durable executor for workflow runs. It owns what the existing state machines
 * each owned separately and differently: what is running, what to do when a step
 * fails, when to give up, how to stop, and — the part none of them had — how to
 * come back after the process dies.
 *
 * Every mode goes through it. `council_start`, `fanout_start`, `ultraplan_start`,
 * `ultrareview_start` and `autoloop_start` each create a run here; the engines
 * they wrap (`Council`, `Fanout`, the autoloop dispatcher) still do the work,
 * but they no longer own a lifecycle. What that replaced: five result maps, four
 * 30-minute eviction timers, a 5-second poller, two `Set`s fencing a start
 * against a delete, and two incompatible ways of listing past runs across
 * processes.
 *
 * Durability contract, stated precisely: every state transition is checkpointed
 * (atomic `run.json`) and appended to `events.jsonl` before the next step
 * begins, and `resume` restarts at the last node boundary. That makes node
 * execution **at-least-once**, not exactly-once — there is no idempotency key,
 * no attempt lease, and no side-effect commit marker, so a node that died after
 * writing files but before its checkpoint runs again from the top. Workflows
 * whose nodes are not safe to repeat need to make them safe. A resume counts
 * the interruption on the node (`NodeRecord.interrupted`), and an agent or goal
 * node that runs again is told, ahead of its prompt, to check what it already
 * did before doing it again.
 *
 * Ownership contract, equally precisely: this class never writes to a run
 * directly. It holds a `RunGuard` from the store and every change — checkpoint,
 * event, node artifact, terminal verdict — goes through `RunTxn`, which applies
 * the change to a *copy*, commits it under the guard, and adopts the copy only
 * if the disk accepted it. There is no code path from here to `run.json` that
 * skips that, because the raw writers are no longer exported. An owner that has
 * been superseded therefore cannot change the run in memory either: its record
 * stops advancing at the last write the disk agreed to.
 *
 * Control flow is linear with an explicit `router` node for branches and loops.
 * Parallelism is the `fanout` node rather than a general parallel/join construct:
 * fan-out is the shape every existing mode actually needed, and a join barrier
 * would add failure modes (partial joins, orphaned branches) that nothing here
 * would exercise.
 *
 * What a node timeout can and cannot do: it stops the kernel waiting and marks
 * the node failed, but an in-flight agent turn is owned by the session layer and
 * finishes on its own schedule. The kernel does not pretend otherwise.
 */

import { appendRunOutcome, readRunLedger, spendFromTurns } from '../run-ledger.js';
import { knownVersionOfEngine } from '../provenance.js';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { configPath, defaultEngine, sessionDefaults } from '../clawo-config.js';
import { normalizeFallbackEngines, normalizeFallbackTarget } from '../failover.js';
import { normalizeSwarm } from '../swarm.js';
import { isScalar, loopVisits } from './conditions.js';
import { agentSpecProblems } from './agent-spec.js';
import { normalizePermissionLimits, type PermissionLimits } from './limits.js';
import { sanitizeCwd } from '../validation.js';
import type { EngineType } from '../types.js';
import { createConsoleLogger, type Logger } from '../logger.js';
import {
  compareContracts,
  contractFingerprint,
  contractProblems,
  normalizeContract,
  type AcceptanceContract,
} from '../verify/contract.js';
import {
  discardForum,
  forumRuntimeAppend,
  forumRuntimePost,
  forumTeam,
  isForumName,
  isReservedForumName,
  memberNameFor,
  normalizeForumConfig,
  pruneForumSpools,
  retireForumSpool,
  runForum,
  type ForumBinding,
  type ForumConfig,
  type ForumPost,
  type ForumRuntimePostInput,
} from './forum.js';
import { nodeOutputPath, postHandover } from './handover.js';
import { gateAsk } from './nodes/human-gate.js';
import { captureBaseline, treeFingerprint } from '../verify/baseline.js';
import {
  createRunWorktree,
  discardRunWorktree,
  finalizeRunWorktree,
  restoreRunWorktree,
  specInWorktree,
  worktreeDir,
  type RunIsolation,
} from './isolation.js';
import {
  needsTestSnapshot,
  protectedPathsFor,
  snapshotTests,
  specContracts,
  type TestSnapshot,
} from '../verify/protected-tests.js';
import type { SessionManagerLike } from './agent-step.js';
import {
  acquireLease,
  commit,
  createAndAcquire,
  LEASE_HEARTBEAT_MS,
  renewLease,
  isValidRunId,
  releaseLease,
  deleteRunDir,
  listRuns,
  loadRun,
  nodeArtifactPath,
  readEvents,
  runDir,
  runDirExists,
  runExistsMessage,
  runIsDetached,
  summarize,
  type CommitBatch,
  type CommitOutcome,
  type ListRunsQuery,
  type RunGuard,
  type RunSummary,
} from './store.js';
import {
  isTerminalRunState,
  type ConsensusVote,
  type KernelEvent,
  type NodeKind,
  type NodeRecord,
  type NodeSpec,
  type RunOutcome,
  type RunRecord,
  type RunResume,
  type RunStartFacts,
  type ContractDrift,
  type RouterCondition,
  type SubflowNode,
  type WorkflowSpec,
  GOAL_ENGINES,
  MAP_MAX_ITEMS,
  type FanoutAgentSpec,
  type GoalEngine,
  type GoalNode,
  type MapNode,
} from './types.js';
import { DEFAULT_AGENT_TIMEOUT_MS as FANOUT_AGENT_TIMEOUT_MS } from '../fanout.js';
import { memberRunProblem, memberTurnTimeoutMs, type MemberRun } from '../member-run.js';
import { SESSION_READY_TIMEOUT_MS } from '../constants.js';

export const DEFAULT_NODE_TIMEOUT_MS = 30 * 60_000;

// A fan-out node's timeout is a backstop for the whole mode, not a second
// per-agent limit. Agents past the free session slots wait for one, and agents
// that can write and share a workspace take turns in it, so these bounds assume
// the worst case — one agent at a time — and each agent is still held to its
// own timeout. The kernel gives a fan-out node without `timeoutMs` this bound;
// the built-in workflows set it.

/** Worst case for a fan-out node of turn agents: each agent in turn, including its start, then synthesis. */
export function fanoutNodeBudget(
  agents: number,
  synthesize: boolean | undefined,
  agentTimeoutMs = FANOUT_AGENT_TIMEOUT_MS,
): number {
  return (agentTimeoutMs + SESSION_READY_TIMEOUT_MS) * (Math.max(1, agents) + (synthesize ? 1 : 0));
}

/**
 * The same for a fan-out whose agents may run goals: the turn agents' worst
 * case, then each goal in turn — its `timeoutMs`, or the kernel's node timeout
 * when it sets none — since a goal holds a workspace it shares with other
 * writing agents for as long as it is active.
 */
export function fanoutAgentsBudget(
  agents: FanoutAgentSpec[],
  synthesize: boolean | undefined,
  agentTimeoutMs = FANOUT_AGENT_TIMEOUT_MS,
): number {
  const turns = agents.filter((a) => !a.objective?.trim());
  const goals = agents.filter((a) => !!a.objective?.trim());
  // An agent that runs as a mode or through a command is held to at least that run's time (`Fanout`).
  const turnBudget =
    turns.length > 0
      ? fanoutNodeBudget(turns.length, synthesize, agentTimeoutMs) +
        turns.reduce((sum, a) => sum + memberTurnTimeoutMs(a, agentTimeoutMs) - agentTimeoutMs, 0)
      : 0;
  const goalBudget = goals.reduce(
    (sum, a) => sum + (a.timeoutMs || DEFAULT_NODE_TIMEOUT_MS) + SESSION_READY_TIMEOUT_MS,
    0,
  );
  return turnBudget + goalBudget || fanoutNodeBudget(agents.length, synthesize, agentTimeoutMs);
}

/**
 * Worst case for a map node: every item it may run, one after another, each
 * with its start. How many items there are is known only when it runs, so this
 * counts `maxItems`.
 */
export function mapNodeBudget(spec: Pick<MapNode, 'maxItems' | 'agent'>): number {
  const items = Math.min(MAP_MAX_ITEMS, Math.max(1, spec.maxItems ?? MAP_MAX_ITEMS));
  const perItem = mapItemTimeoutMs(spec.agent);
  return (perItem + SESSION_READY_TIMEOUT_MS) * items;
}

/** One map item's turn: the agent's `timeoutMs`, else a fan-out agent's, or longer for a mode or command that runs longer. */
export function mapItemTimeoutMs(agent: MapNode['agent'] | undefined): number {
  return agent?.timeoutMs ?? memberTurnTimeoutMs(agent ?? {}, FANOUT_AGENT_TIMEOUT_MS);
}

/**
 * How long a swarm node may run without a `timeoutMs` of its own: the kernel's
 * 30-minute node default is shorter than a swarm's work, and an unattended
 * swarm ends `stalled` on its own once nobody has anything to do.
 */
export const SWARM_NODE_TIMEOUT_MS = 2 * 60 * 60_000;

/** setTimeout fires at once for a delay past a signed 32-bit millisecond count. */
const MAX_TIMER_MS = 2_147_483_647;
export const DEFAULT_MAX_NODE_VISITS = 50;
/**
 * How long a run about to claim `verified` waits for abandoned attempts to stop.
 *
 * Short on purpose. The wait exists to catch an attempt that is about to finish,
 * not to hold a run hostage to one that never will — a node stuck forever must
 * not stop the run from ending, only from being called verified.
 */
export const QUIESCE_GRACE_MS = 2_000;
/** Terminal verifier appended when the workflow declares a run-level contract. */
export const IMPLICIT_VERIFIER_ID = '__verify';
/** How much node text the checkpoint carries inline. The rest goes to disk. */
export const OUTPUT_PREVIEW_CHARS = 4000;

export interface NodeResult {
  ok: boolean;
  output?: string;
  error?: string;
  evidenceId?: string;
  /** Verifier nodes only: whether the contract passed. */
  passed?: boolean;
  /** Verifier nodes only: fingerprint of the rules the checks ran under. */
  contractHash?: string;
  /** Verifier nodes only: the tree digest at the moment the checks finished. */
  treeFingerprint?: string;
  /**
   * Verifier nodes only: the directory that digest was taken at. A verifier may
   * declare its own `cwd`, and re-measuring at the run's cwd compares two
   * unrelated trees.
   */
  fingerprintCwd?: string;
  /** human_gate nodes: park the run until a human answers. */
  awaitHuman?: boolean;
  costUsd?: number;
  artifacts?: string[];
  /** Advisory. Recorded on the run; never consulted for completion. */
  consensusVotes?: ConsensusVote[];
  /** Router nodes: the node id control should move to. */
  goto?: string;
  /** Subflow nodes: the child run this node started. */
  childRunId?: string;
  /** Mode-specific payload to checkpoint on the node record. */
  data?: unknown;
  /** The node's validated structured output (`NodeRecord.structured`); absent clears the last visit's. */
  structured?: unknown;
}

export interface NodeContext {
  runId: string;
  record: RunRecord;
  cwd: string;
  /**
   * The session that started the run (`RunRecord.parentSession`), when one did.
   * A node hands it to the runs it starts, so they are counted in that
   * session's tree too.
   */
  parentSession?: string;
  /**
   * 1-based attempt number for this visit. Nodes that name external resources
   * must include it: a timed-out attempt is abandoned, not killed, so it is
   * still running — and still holds a `finally` that tears down whatever it
   * named. Sharing a name with the retry means the dying attempt stops the live
   * one's session.
   */
  attempt: number;
  /** For a retry, when the visit's first attempt started (ISO): what its forum brief needs to tell the failed ones' deliveries. */
  retrySince?: string;
  /**
   * How long this attempt may run: the node's `timeoutMs`, or the kernel's node
   * default; undefined for the kinds that own their timeout (autoloop, goal, subflow). A
   * node whose work is one engine turn gives the turn this long, so the turn is
   * not cut by a shorter default of its own.
   */
  timeoutMs?: number;
  /**
   * When this attempt's `timeoutMs` runs out (epoch ms): the attempt's start
   * plus its timeout. A node hands it to its agent's turn (`SendOptions.deadlineAt`),
   * so the turn is told the time it really has, the session's start and its wait
   * for the workspace taken off.
   */
  deadlineAt?: number;
  /**
   * What is left of the run's `maxBudgetUsd` when this attempt starts; undefined
   * without a cap. A node gives its sessions no more than this.
   */
  budgetUsd?: number;
  manager?: SessionManagerLike;
  logger: Logger;
  signal: { aborted: boolean };
  /** Text injected by `steer()` since this node last ran. Consumed by the node. */
  takeSteer(): string[];
  /** The same steers with the forum post each was written as, when there is one. Consumed by the node. */
  takeSteerEntries(): SteerEntry[];
  /**
   * Put steers this node took but could not hand over back at the head of the
   * queue, and no longer count them as consumed by it. A node hands steers over
   * in the order it took them, so the ones it gives back are the last it took.
   */
  untakeSteer(texts: string[]): void;
  /**
   * The run's forum (`runForum`): its own, or the one it is bound to; `exposed`
   * when its agents are on it. `self` is the name this node's agent is on it as
   * (agent and goal nodes, or a run bound under one agent name).
   */
  forum: { id: string; config: ForumConfig; exposed: boolean; self?: string };
  /**
   * A runtime post on the run's forum (`forumRuntimePost`). Undefined, and
   * nothing written, once this owner has stopped writing (finished or
   * superseded), or when the post could not be written (logged).
   */
  forumPost(input: ForumRuntimePostInput): Promise<ForumPost | undefined>;
  emit(event: KernelEvent): void;
  /** The workflow-level contract, for a `contract: 'run'` verifier node. */
  runContract?: AcceptanceContract;
  /** In-memory values the spec deliberately does not carry. Never persisted. */
  secrets: Record<string, unknown>;
  /** `StartOptions.tag` for the start that launched this node, when one was given. */
  tag?: string;
  /**
   * Publish the live engine object for this node (a `Council`, a `Fanout`, an
   * autoloop dispatcher) so in-flight control — inject, abort, chat — can reach
   * it. In-memory by necessity: you cannot inject into a turn in a process that
   * is gone, and pretending otherwise would be the kind of claim this release
   * exists to remove. After a restart a run resumes; it does not reconnect.
   */
  setHandle(handle: unknown): void;
  /**
   * Checkpoint mode payload as the node runs, not only when it finishes.
   * True only when the payload was committed.
   */
  publish(data: unknown): boolean;
  /**
   * Record a child run started by this node, immediately.
   *
   * It has to land before the child finishes, not with the node's result: the
   * whole point is that cancelling the parent can find the child, and a parent
   * cancelled mid-subflow is exactly when the id is not yet in the record.
   */
  setChild(childRunId: string): void;
}

export type NodeExecutor = (node: NodeSpec, ctx: NodeContext) => Promise<NodeResult>;

/**
 * One owner's transactional view of a run.
 *
 * It holds the guard and the last record the disk accepted, and it is the only
 * thing in this module that can change either. Three properties matter:
 *
 *  - **Copy-on-write.** A change is applied to a clone, committed, and adopted
 *    only if the commit succeeded. A refused write therefore leaves the record
 *    this process hands to its callers exactly as the disk has it. The previous
 *    version mutated first and committed second in most places, so a superseded
 *    owner returned a record saying `completed` while `run.json` correctly said
 *    `running` — the same lie, one layer up.
 *  - **Everything, not most things.** Checkpoints, events and node artifacts all
 *    go through here. There is no unfenced variant to reach for, because the
 *    store no longer exports one.
 *  - **One-way.** The first refusal sets `lost`, and nothing is attempted after
 *    that. An owner that has been replaced does not keep trying.
 */
class RunTxn {
  private _record: RunRecord;
  /** The run was taken over. Permanent: this owner may never write again. */
  lost = false;
  /**
   * A write could not get through, but nothing says we lost the run.
   *
   * Kept apart from `lost` because the responses are opposite. Treating a
   * millisecond of lock contention as a takeover made a run stop forever while
   * still holding its lease — so nobody could take it over either, and a live
   * local pid is never judged stale. Stalling stops the run and hands the claim
   * back, which leaves it resumable.
   */
  stalled = false;
  /**
   * The process is stopping, and this run is left where it is for the next one
   * to resume. Every write after this is dropped: the abort that stops the
   * executors would otherwise record a cancel nobody asked for.
   */
  suspended = false;

  constructor(
    readonly guard: RunGuard,
    record: RunRecord,
    private readonly logger: Logger,
    /** Notified with the events of each accepted commit, for the in-process stream. */
    private readonly onEvents: (events: KernelEvent[]) => void,
    /** Called once, when this owner stops writing, with which of the two it was. */
    private readonly onStop: (outcome: 'superseded' | 'blocked', reason: string) => void,
  ) {
    this._record = record;
  }

  get record(): RunRecord {
    return this._record;
  }

  /** True once this owner has stopped writing, for any reason. */
  get finished(): boolean {
    return this.lost || this.stalled || this.suspended;
  }

  /** Stop writing, deliberately: the last committed checkpoint is the one the next process resumes. */
  suspend(): void {
    this.suspended = true;
  }

  /**
   * Apply a change, persist it, and adopt it — or refuse all three.
   *
   * `mutate` receives a clone. Mutating `txn.record` inside it would defeat the
   * whole mechanism, which is why the clone is what is handed over.
   */
  apply(
    mutate: (draft: RunRecord) => void,
    events: KernelEvent[] = [],
    artifacts: NonNullable<CommitBatch['artifacts']> = [],
  ): boolean {
    if (this.finished) return false;
    const draft = JSON.parse(JSON.stringify(this._record)) as RunRecord;
    mutate(draft);
    const result = commit(this.guard, { record: draft, events, artifacts }, this.logger);
    if (result.outcome !== 'committed') return this._stop(result.outcome, result.reason);
    this._record = draft;
    this.onEvents(events);
    return true;
  }

  /** Append events without changing state. Fenced like every other write. */
  emit(...events: KernelEvent[]): boolean {
    if (this.finished) return false;
    const result = commit(this.guard, { events }, this.logger);
    if (result.outcome !== 'committed') return this._stop(result.outcome, result.reason);
    this.onEvents(events);
    return true;
  }

  private _stop(outcome: Exclude<CommitOutcome, 'committed'>, reason?: string): boolean {
    if (this.finished) return false;
    const why = reason ?? 'no reason given';
    if (outcome === 'superseded') {
      this.lost = true;
      this.logger.warn?.(
        `[kernel] ${this.guard.runId}: write refused — this owner (fence ${this.guard.fence}) no longer holds ` +
          `the run (${why}), so it stops here rather than carrying on in memory`,
      );
    } else {
      this.stalled = true;
      this.logger.warn?.(
        `[kernel] ${this.guard.runId}: write could not be committed (${why}) — the run stops and its claim is ` +
          `handed back, so it can be resumed rather than wedged`,
      );
    }
    this.onStop(outcome, why);
    return false;
  }
}

/** A steer waiting in a run's queue: its text, and the forum post it was also written as. */
export interface SteerEntry {
  text: string;
  postId?: string;
}

interface RunHandle {
  /** The guard, the record, and the only way to change either. */
  txn: RunTxn;
  signal: { aborted: boolean };
  steer: SteerEntry[];
  /**
   * Steers the node in flight has taken. Recorded as consumed only when that
   * node finishes, so a crash mid-node leaves them to be delivered to the retry.
   */
  steerTaken?: number;
  /** The steers behind `steerTaken`, in the order taken, for `untakeSteer`. */
  steerTakenEntries?: SteerEntry[];
  tag?: string;
  /** Independent of any checkpoint, so a long node cannot look abandoned. */
  heartbeat?: ReturnType<typeof setInterval>;
  /**
   * Executor promises that have been abandoned (timed out) but are still
   * running. A run cannot claim `verified` while one of these could still write.
   */
  inflight: Set<Promise<unknown>>;
  /** Never written anywhere; dies with the process, as intended. */
  secrets: Record<string, unknown>;
  /** Resolves when a parked human_gate is answered, with what the user said with the answer. */
  gate?: { resolve: (approved: boolean, comment?: string) => void };
  done: Promise<RunRecord>;
  /** Live engine objects published by running nodes, keyed by node id. */
  handles: Map<string, unknown>;
}

export interface KernelOptions {
  manager?: SessionManagerLike;
  logger?: Logger;
  executors?: Partial<Record<NodeKind, NodeExecutor>>;
  /** Default per-node wall clock. */
  nodeTimeoutMs?: number;
}

export interface StartOptions {
  runId?: string;
  cwd?: string;
  /** Overrides `spec.contract`. Callers only — never sourced from agent output. */
  contract?: unknown;
  /**
   * Opaque label for THIS start, handed to nodes as `ctx.tag`.
   *
   * A run id can be reused — a start that failed frees it for a retry — so
   * anything the caller keys on the run id can be clobbered by the next start.
   * The tag identifies one attempt at running it.
   */
  tag?: string;
  /**
   * Values a node needs but the spec must not carry — custom-engine configs,
   * whose `env` holds credentials.
   *
   * These live only in this process's memory. They are never written to
   * `spec.json` or `run.json`, and a resume in another process has to supply
   * them again rather than reading them back, which is the point.
   */
  secrets?: Record<string, unknown>;
  /**
   * The tests as a parent run found them. A subflow child shares its parent's
   * tree, so a snapshot of its own, taken mid-run, would record the parent's
   * agents' edits as the starting point.
   */
  baseTests?: TestSnapshot;
  /** Put this run's agent on another run's forum (a fan-out goal agent's child run). */
  forum?: ForumBinding;
  /**
   * The session that starts this run (a delegate call, a mode run): recorded on
   * the run (`RunRecord.parentSession`) and handed to every node.
   */
  parentSession?: string;
  /**
   * What that session may do (`RunRecord.permissionLimits`): the run's agents are
   * held to it, and the runs it starts carry it.
   */
  permissionLimits?: PermissionLimits;
}

/** Wait `ms`, or until `signal` is aborted: it is polled, since it carries no event. */
async function sleep(ms: number, signal: { aborted: boolean }): Promise<void> {
  const until = Date.now() + ms;
  for (let left = ms; left > 0 && !signal.aborted; left = until - Date.now()) {
    await new Promise((r) => setTimeout(r, Math.min(left, 200)));
  }
}

/** What `work` settles to within `graceMs`; undefined when it has not by then. `work` never rejects. */
async function settledWithin<T>(work: Promise<T>, graceMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const grace = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), graceMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([work, grace]);
  } finally {
    clearTimeout(timer);
  }
}

const GATE_REJECTED = 'rejected at human gate';
const loopBoundError = (nodeId: string, maxVisits: number): string =>
  `node '${nodeId}' exceeded the ${maxVisits}-visit loop bound`;

/**
 * A binding to another run's forum: a valid run, and an agent name on it, or a
 * prefix for a run whose several agents each take their own name (a subflow).
 */
function validBinding(b: ForumBinding): boolean {
  if (!isValidRunId(b.runId)) return false;
  if (b.prefix !== undefined && !/^[A-Za-z0-9][\w.-]{0,62}\.$/.test(b.prefix)) return false;
  if (b.agent) return isForumName(b.agent) && !isReservedForumName(b.agent);
  return b.prefix !== undefined;
}

/** How much of a steer's first line its forum title carries. */
const STEER_TITLE_CHARS = 110;

/** A steer's title on the forum: `FIX:` and its first line, cut to fit. */
export function steerTitle(text: string): string {
  const line =
    text
      .split('\n')
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .find((l) => l) ?? '';
  const cut = line.length > STEER_TITLE_CHARS ? `${line.slice(0, STEER_TITLE_CHARS - 1)}…` : line;
  return `FIX: ${cut}`.trimEnd();
}

/** Spools of finished and vanished runs are removed once per process, when the first kernel starts. */
let forumSpoolsPruned = false;

/**
 * Put every contract a spec carries through `normalizeContract`: the run-level
 * one (`override`, the `contract` start option, when given; else `spec.contract`)
 * and each verifier's inline one. The runner reads only the normalised shape,
 * and hand-written checks usually omit the `{ spec }` wrapper.
 *
 * A contract with no recognised check is refused rather than dropped. Dropped,
 * the run would complete `unverified`: a caller who asked to be checked would
 * be told nothing had checked, for a typo they never saw.
 */
function normalizeSpecContracts(spec: WorkflowSpec, override: unknown): WorkflowSpec {
  const usable = (raw: unknown, what: string): AcceptanceContract => {
    const contract = normalizeContract(raw);
    if (!contract) {
      const problems = contractProblems(raw).filter((p) => !p.endsWith('(optional, dropped)'));
      throw new Error(
        `${what} was refused: ${problems.join('; ') || 'no recognised checks'}. Every check needs a \`type\` of ` +
          'command | http | screenshot | diff_policy | file | metric, a `command` check needs `cmd`, and a `metric` check needs `cmd` and a bound (`min`, `max`, `minDelta` or `maxRegression`).',
      );
    }
    return contract;
  };
  const contract =
    override !== undefined
      ? usable(override, 'The supplied acceptance contract')
      : spec?.contract != null
        ? usable(spec.contract, "The workflow's acceptance contract")
        : undefined;
  const nodes = Array.isArray(spec?.nodes)
    ? spec.nodes.map((n) =>
        n?.kind === 'verifier' && n.contract !== 'run'
          ? { ...n, contract: usable(n.contract, `Verifier '${n.id}': its contract`) }
          : n,
      )
    : spec?.nodes;
  return { ...spec, contract, nodes };
}

/**
 * Fingerprints of the contracts a normalised spec carries: the run-level one and
 * each verifier node's inline one. Undefined when it carries none.
 */
function specContractHashes(spec: WorkflowSpec): RunRecord['contractHashes'] {
  const nodes: Record<string, string> = {};
  for (const n of spec.nodes) {
    if (n.kind === 'verifier' && n.contract && n.contract !== 'run') nodes[n.id] = contractFingerprint(n.contract);
  }
  const run = spec.contract ? contractFingerprint(spec.contract) : undefined;
  if (!run && Object.keys(nodes).length === 0) return undefined;
  return { ...(run ? { run } : {}), ...(Object.keys(nodes).length ? { nodes } : {}) };
}

/**
 * The contracts of an agent-written spec that are the agent's own: the
 * run-level one unless the caller supplied it (`StartOptions.contract`), and
 * every verifier's inline one. Undefined for a caller's spec, or one with none.
 */
function selfAssessedContracts(spec: WorkflowSpec, callerContract: boolean): RunRecord['selfAssessed'] {
  if (spec.authoredBy !== 'agent') return undefined;
  const nodes = spec.nodes.filter((n) => n.kind === 'verifier' && n.contract && n.contract !== 'run').map((n) => n.id);
  const run = !!spec.contract && !callerContract;
  if (!run && nodes.length === 0) return undefined;
  return { ...(run ? { run: true } : {}), ...(nodes.length ? { nodes } : {}) };
}

/**
 * Compare the rules a caller declares at a resume with the ones the run started
 * with. The run's own are compared by content, so a run from before fingerprints
 * is compared too, and reported with `checkpoint: 'unknown'` rather than a
 * fingerprint computed after the fact. Undefined drift: the same rules.
 */
function declaredDrift(
  declaredRaw: unknown,
  stored: AcceptanceContract | undefined,
  storedHash: string | undefined,
  what: string,
): { declared: string; drift?: ContractDrift } {
  const declared = normalizeContract(declaredRaw);
  if (!declared) {
    const problems = contractProblems(declaredRaw).filter((p) => !p.endsWith('(optional, dropped)'));
    throw new Error(`${what} was refused: ${problems.join('; ') || 'no recognised checks'}`);
  }
  const hash = contractFingerprint(declared);
  const checkpoint = storedHash ?? 'unknown';
  if (!stored) return { declared: hash, drift: { checkpoint, declared: hash, relation: 'added' } };
  const relation = compareContracts(stored, declared);
  return relation === 'same' ? { declared: hash } : { declared: hash, drift: { checkpoint, declared: hash, relation } };
}

/**
 * Reject a spec that cannot execute correctly, before anything runs.
 *
 * These are all mistakes that used to surface much later and much worse: a
 * duplicate node id silently overwrote a record so one of the two nodes had no
 * state; a `next` or router target naming a node that does not exist failed the
 * run halfway through with `unknown node`; a negative retry or visit bound was
 * accepted and then behaved arbitrarily.
 */
/**
 * Every directory a run would work in, checked as a session's is
 * (`sanitizeCwd`: not `/`, a system directory or `~/.ssh` and its kind). A
 * session started on its own was checked; one started by a workflow node was
 * not, so `POST /workflow/new` put an agent with `bypassPermissions` wherever
 * its spec said. Checked here, the one place every start goes through.
 */
function checkSpecDirs(spec: WorkflowSpec, startCwd: string | undefined): void {
  const base = startCwd ?? spec.cwd ?? process.cwd();
  const check = (dir: unknown, from: string, where: string): void => {
    if (typeof dir !== 'string' || !dir) return;
    try {
      sanitizeCwd(path.resolve(from, dir));
    } catch (err) {
      throw new Error(`${where}: ${(err as Error).message}`);
    }
  };
  check(startCwd, process.cwd(), `Workflow '${spec.name}'`);
  check(spec.cwd, process.cwd(), `Workflow '${spec.name}'`);
  for (const node of spec.nodes) {
    const own = node as {
      cwd?: unknown;
      projectDir?: unknown;
      agents?: Array<{ name?: string; cwd?: unknown }>;
      agent?: { cwd?: unknown };
    };
    check(own.cwd, base, `Node '${node.id}'`);
    check(own.projectDir, base, `Node '${node.id}'`);
    const nodeDir = typeof own.cwd === 'string' && own.cwd ? path.resolve(base, own.cwd) : base;
    for (const a of own.agents ?? []) check(a.cwd, nodeDir, `Node '${node.id}': agent '${a.name ?? '?'}'`);
    // A map node's agent works where its own `cwd` says, relative to the node's.
    if (node.kind === 'map') check(own.agent?.cwd, nodeDir, `Node '${node.id}': its agent`);
  }
}

/** Why a goal cannot run on `engine` (with `acpAgent` / `a2aAgent`), if it cannot. */
function goalEngineProblem(engine: unknown, acpAgent: unknown, a2aAgent: unknown): string | undefined {
  if (!GOAL_ENGINES.includes(engine as GoalEngine)) {
    return `a goal runs on engine ${GOAL_ENGINES.filter((e) => e !== 'codex-app')
      .map((e) => `'${e}'`)
      .join(', ')}, not '${String(engine)}'`;
  }
  if (engine === 'acp' && (typeof acpAgent !== 'string' || !acpAgent.trim())) {
    return "a goal on engine 'acp' names its agent preset (acpAgent)";
  }
  if (engine === 'a2a' && (typeof a2aAgent !== 'string' || !a2aAgent.trim())) {
    return "a goal on engine 'a2a' names its agent, a preset id or its URL (a2aAgent)";
  }
  return undefined;
}

/**
 * What is wrong with a goal's `fallbackEngines`: an entry that is not a goal
 * engine, or one that cannot hold `disallowedTools` the goal asks for.
 */
function goalFallbackProblem(fallbacks: unknown, disallowedTools: unknown): string | undefined {
  if (fallbacks === undefined) return undefined;
  if (!Array.isArray(fallbacks) || fallbacks.some((e) => typeof e !== 'string')) {
    return 'fallbackEngines must be a list of engines, e.g. ["codex", "agy"]';
  }
  let targets;
  try {
    targets = normalizeFallbackEngines(fallbacks);
  } catch (err) {
    return `fallbackEngines: ${(err as Error).message}`;
  }
  for (const t of targets) {
    const problem = goalEngineProblem(t.engine, t.acpAgent, t.a2aAgent);
    if (problem) return `fallbackEngines: ${problem}`;
    if (Array.isArray(disallowedTools) && disallowedTools.length > 0 && t.engine !== 'claude' && t.engine !== 'grok') {
      return `fallbackEngines: disallowedTools is not supported on engine '${t.engine}' (engines claude, grok)`;
    }
  }
  return undefined;
}

/**
 * A read-only goal on Claude Code, refused: its goal loop runs with permissions
 * bypassed, and Claude Code's read-only mode, plan mode, holds a loop at its
 * first plan, so `sandboxMode: 'read-only'` there would be dropped.
 */
export const READ_ONLY_CLAUDE_GOAL =
  "sandboxMode 'read-only' is not supported on a Claude Code goal, which runs with permissions bypassed; put the boundary in launcher, or run the goal on another engine";

function goalReadOnlyProblem(engine: unknown, fallbacks: unknown, sandboxMode: unknown): string | undefined {
  if (sandboxMode !== 'read-only') return undefined;
  let targets: string[] = [];
  try {
    targets = normalizeFallbackEngines(fallbacks).map((t) => t.engine);
  } catch {
    // Reported by goalFallbackProblem.
  }
  return engine === 'claude' || targets.includes('claude') ? READ_ONLY_CLAUDE_GOAL : undefined;
}

/** The session engine a goal on `engine` runs on: a Codex goal is a `codex-app` thread. */
export function goalSessionEngine(engine: unknown): EngineType {
  return !engine || engine === 'codex' || engine === 'codex-app' ? 'codex-app' : (engine as EngineType);
}

/**
 * Why a goal node's `command` (or a `mode` it was given) cannot run, if it cannot: a goal is a mode
 * of its own, and a command goes through clawo's goal turns, so not on an engine that runs its goal
 * loop itself (Claude Code, Codex, `nativeGoal`). `engine` is the session engine the goal starts on.
 */
export function goalCommandProblem(
  spec: Pick<GoalNode, 'command' | 'nativeGoal'> & { mode?: unknown },
  engine: EngineType | undefined,
): string | undefined {
  if (spec.mode !== undefined) return 'a goal takes no mode: a goal is a mode of its own';
  if (spec.command === undefined) return undefined;
  if (typeof spec.command !== 'string' || !spec.command.trim().replace(/^\//, '').trim()) {
    return 'command must name an engine command, e.g. /boost';
  }
  if (spec.nativeGoal) return "command goes through clawo's goal turns, and nativeGoal runs the engine's own loop";
  if (engine === 'claude' || engine === 'codex' || engine === 'codex-app') {
    return `command goes through clawo's goal turns, and ${engine === 'claude' ? 'Claude Code' : 'Codex'} runs its goal loop itself`;
  }
  return undefined;
}

/**
 * The `fallbackEngines` a goal runs with: its own, else the defaults file's for
 * its engine. `executeGoalNode` builds its engines from this list, so it is the
 * list `validateSpec` checks. `source` names the defaults file when the list is its.
 */
export function goalFallbackEngines(engine: unknown, own: unknown): { fallbacks: unknown; source?: string } {
  if (own !== undefined) return { fallbacks: own };
  const session = goalSessionEngine(engine);
  const fallbacks = sessionDefaults(session).fields.fallbackEngines;
  return fallbacks === undefined
    ? { fallbacks }
    : { fallbacks, source: `the defaults file's fallbackEngines for engine '${session}' (${configPath()})` };
}

/** What is wrong with a goal's engines: its own under its sandbox, then the fallbacks it runs with. */
function goalEnginesProblem(
  engine: unknown,
  own: unknown,
  disallowedTools: unknown,
  sandboxMode: unknown,
): string | undefined {
  const onItsEngine = goalReadOnlyProblem(engine, undefined, sandboxMode);
  if (onItsEngine) return onItsEngine;
  const { fallbacks, source } = goalFallbackEngines(engine, own);
  const problem =
    goalFallbackProblem(fallbacks, disallowedTools) ?? goalReadOnlyProblem(undefined, fallbacks, sandboxMode);
  return problem && source ? `${problem}; the fallbackEngines are ${source}` : problem;
}

export function validateSpec(spec: WorkflowSpec): void {
  if (!spec || typeof spec.name !== 'string' || !spec.name.trim()) {
    throw new Error('WorkflowSpec needs a name');
  }
  if (!Array.isArray(spec.nodes) || spec.nodes.length === 0) {
    throw new Error(`Workflow '${spec.name}' has no nodes`);
  }

  const ids = new Set<string>();
  for (const node of spec.nodes) {
    if (!node?.id || typeof node.id !== 'string') throw new Error(`Workflow '${spec.name}' has a node with no id`);
    if (ids.has(node.id)) throw new Error(`Workflow '${spec.name}' has duplicate node id '${node.id}'`);
    ids.add(node.id);
    if (node.retry && (!Number.isInteger(node.retry.max) || node.retry.max < 0)) {
      throw new Error(`Node '${node.id}': retry.max must be a non-negative integer`);
    }
    if (node.timeoutMs !== undefined && (!Number.isFinite(node.timeoutMs) || node.timeoutMs <= 0)) {
      throw new Error(`Node '${node.id}': timeoutMs must be a positive number`);
    }
    const lock = (node as { workspaceLock?: unknown }).workspaceLock;
    if (lock !== undefined && lock !== 'serialize' && lock !== 'off') {
      throw new Error(`Node '${node.id}': workspaceLock must be serialize or off`);
    }
    if (node.kind === 'goal' && node.workspaceLockTimeoutMs !== undefined) {
      const wait = node.workspaceLockTimeoutMs as unknown;
      if (typeof wait !== 'number' || !Number.isFinite(wait) || wait <= 0) {
        throw new Error(`Node '${node.id}': workspaceLockTimeoutMs must be a positive number`);
      }
    }
    // Refused, not mapped: a goal that named an engine the node does not know
    // would run somewhere else without a word.
    if (node.kind === 'goal' && node.engine !== undefined) {
      const problem = goalEngineProblem(node.engine, node.acpAgent, node.a2aAgent);
      if (problem) throw new Error(`Node '${node.id}': ${problem}`);
    }
    if (node.kind === 'goal') {
      const problem = goalEnginesProblem(node.engine, node.fallbackEngines, node.disallowedTools, node.sandboxMode);
      if (problem) throw new Error(`Node '${node.id}': ${problem}`);
    }
    if (node.kind === 'fanout') {
      const goals = (node.agents ?? []).filter((a) => a.objective !== undefined);
      for (const a of goals) {
        if (typeof a.objective !== 'string' || !a.objective.trim()) {
          throw new Error(`Node '${node.id}': agent '${a.name}' has an empty objective`);
        }
        // An empty list is not handed to the agent's goal run (`runGoalAgent`), which then runs the defaults file's.
        const own = Array.isArray(a.fallbackEngines) && a.fallbackEngines.length === 0 ? undefined : a.fallbackEngines;
        const problem =
          goalEngineProblem(a.engine, a.acpAgent, a.a2aAgent) ??
          goalEnginesProblem(a.engine, own, undefined, a.sandboxMode);
        if (problem) throw new Error(`Node '${node.id}': agent '${a.name}' runs a goal, and ${problem}`);
      }
      if (goals.length > 0 && node.synthesize) {
        throw new Error(`Node '${node.id}': synthesize is not supported when agents run goals`);
      }
    }
    if ((node.kind === 'agent' || node.kind === 'goal') && node.disallowedTools !== undefined) {
      const tools = node.disallowedTools as unknown;
      if (!Array.isArray(tools) || tools.some((t) => typeof t !== 'string' || t.length === 0)) {
        throw new Error(`Node '${node.id}': disallowedTools must be a list of tool names`);
      }
      // Refused, not dropped: a node that asked to deny tools and silently ran
      // with them would be worse than one that did not start.
      const engine = node.engine ?? (node.kind === 'goal' ? 'codex' : 'claude');
      const honours = engine === 'claude' || engine === 'grok';
      if (tools.length > 0 && !honours) {
        throw new Error(
          `Node '${node.id}': disallowedTools is not supported on engine '${engine}' (engines claude, grok)`,
        );
      }
    }
  }

  for (const node of spec.nodes) {
    const problem = primitiveProblem(node);
    if (problem) throw new Error(`Node '${node.id}': ${problem}`);
  }

  if (spec.maxBudgetUsd !== undefined && (typeof spec.maxBudgetUsd !== 'number' || !(spec.maxBudgetUsd > 0))) {
    throw new Error(`Workflow '${spec.name}': maxBudgetUsd must be a positive number of USD`);
  }
  if (spec.authoredBy !== undefined && spec.authoredBy !== 'agent') {
    throw new Error(`Workflow '${spec.name}': authoredBy is 'agent' or absent`);
  }
  if (spec.maxNodeVisits !== undefined && (!Number.isInteger(spec.maxNodeVisits) || spec.maxNodeVisits < 1)) {
    throw new Error(`Workflow '${spec.name}': maxNodeVisits must be a positive integer`);
  }

  const check = (target: string | undefined, where: string): void => {
    if (target !== undefined && !ids.has(target)) {
      throw new Error(`${where} points at unknown node '${target}'`);
    }
  };
  for (const node of spec.nodes) {
    check(node.next, `Node '${node.id}' next`);
    if (node.kind === 'router') {
      check(node.default, `Router '${node.id}' default`);
      for (const route of node.routes ?? []) {
        check(route.to, `Router '${node.id}' route`);
        if (!route.when?.type) throw new Error(`Router '${node.id}' has a route with no condition`);
        const problem = conditionProblem(route.when, ids);
        if (problem) throw new Error(`Router '${node.id}': ${problem}`);
      }
    }
    if (node.kind === 'map') {
      check(node.over.node, `Map '${node.id}' over`);
      if (node.over.node === node.id) throw new Error(`Map '${node.id}' cannot map over its own output`);
    }
    if (node.kind === 'agent' && node.mergeBranchesOf !== undefined) {
      if (!Array.isArray(node.mergeBranchesOf)) throw new Error(`Node '${node.id}': mergeBranchesOf must be a list`);
      for (const id of node.mergeBranchesOf) {
        const source = spec.nodes.find((n) => n.id === id);
        if (!source || (source.kind !== 'map' && source.kind !== 'fanout')) {
          throw new Error(`Node '${node.id}': mergeBranchesOf names no map or fanout node ('${String(id)}')`);
        }
      }
    }
    if (node.kind === 'verifier' && node.candidates !== undefined) {
      const source = spec.nodes.find((n) => n.id === node.candidates);
      if (!source || source.kind !== 'fanout') {
        throw new Error(`Verifier '${node.id}': candidates names no fanout node ('${node.candidates}')`);
      }
      if (!source.agents.some((a) => a.workspace === 'worktree')) {
        throw new Error(
          `Verifier '${node.id}': the agents of '${node.candidates}' have no branches to pick from; give them workspace: 'worktree'`,
        );
      }
    }
  }
}

/** Why a JSON Schema as a node takes it is not one, if it is not. */
function schemaProblem(schema: unknown, where: string): string | undefined {
  if (schema === undefined) return undefined;
  const ok =
    (typeof schema === 'string' && schema.trim() !== '') ||
    (!!schema && typeof schema === 'object' && !Array.isArray(schema));
  return ok ? undefined : `${where}jsonSchema must be a JSON Schema object, its JSON text, or a file path`;
}

/** Why an engine list (`"codex"`, `"claude:opus"`, `"acp:<preset>"`) cannot be used, if it cannot. */
function engineListProblem(list: unknown, what: string): string | undefined {
  if (!Array.isArray(list) || list.length === 0) return `${what} must be a non-empty list of engines`;
  for (const entry of list) {
    try {
      const target = normalizeFallbackTarget(entry);
      // Credentials for a custom engine travel only through the start's secrets, by agent name.
      if (target.engine === 'custom') return `${what}: a custom engine cannot be named here`;
    } catch (err) {
      return `${what}: ${(err as Error).message.replace(/a fallback engine/g, 'an engine')}`;
    }
  }
  return undefined;
}

const positiveInt = (v: unknown, max = Number.MAX_SAFE_INTEGER): boolean =>
  typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= max;

/**
 * What is wrong with the parts of a node the workflow primitives added
 * (structured output, worktree agents, map, swarm, candidates, goal judges).
 * Refused at start, not when the node runs: a map whose engines cannot be read
 * would otherwise fail after the nodes before it had spent their budget.
 */
function primitiveProblem(node: NodeSpec): string | undefined {
  switch (node.kind) {
    case 'agent':
      return memberProblem(node, '') ?? schemaProblem(node.jsonSchema, '');
    case 'council':
      for (const a of node.agents ?? []) {
        const m = memberProblem(a, `agent '${a.name}': `);
        if (m) return m;
      }
      return undefined;
    case 'fanout':
      for (const a of node.agents ?? []) {
        const m =
          a.objective !== undefined
            ? goalCommandProblem(a, goalSessionEngine(a.engine))
            : memberProblem(a, `agent '${a.name}': `);
        if (m) return a.objective !== undefined ? `agent '${a.name}' runs a goal, and ${m}` : m;
        const s = schemaProblem(a.jsonSchema, `agent '${a.name}': `);
        if (s) return s;
        if (a.workspace !== undefined && a.workspace !== 'worktree') {
          return `agent '${a.name}': workspace is 'worktree' or absent`;
        }
        if (a.workspace === 'worktree' && a.cwd) {
          return `agent '${a.name}': a worktree agent works in its worktree; drop its cwd`;
        }
      }
      return undefined;
    case 'map': {
      if (!node.over || typeof node.over.node !== 'string' || !node.over.node) {
        return 'over must name the node whose structured output it maps ({ node, field })';
      }
      if (node.over.field !== undefined && typeof node.over.field !== 'string') return 'over.field must be a string';
      if (!node.agent || typeof node.agent.prompt !== 'string' || !node.agent.prompt.trim()) {
        return 'agent.prompt must be a non-empty prompt template';
      }
      if (node.agent.engine === 'custom') return 'a map agent cannot run on a custom engine';
      const member = memberProblem(node.agent, 'agent.');
      if (member) return member;
      if (node.agent.workspace !== undefined && node.agent.workspace !== 'worktree') {
        return "agent.workspace is 'worktree' or absent";
      }
      if (node.agent.workspace === 'worktree' && node.agent.cwd) {
        return 'each item works in its own worktree; drop agent.cwd';
      }
      if (node.maxItems !== undefined && !positiveInt(node.maxItems, MAP_MAX_ITEMS)) {
        return `maxItems must be a whole number from 1 to ${MAP_MAX_ITEMS}`;
      }
      if (node.concurrency !== undefined && !positiveInt(node.concurrency)) {
        return 'concurrency must be a positive whole number';
      }
      if (node.maxBudgetUsd !== undefined && !(typeof node.maxBudgetUsd === 'number' && node.maxBudgetUsd > 0)) {
        return 'maxBudgetUsd must be a positive number of USD';
      }
      if (node.engines !== undefined) {
        const problem = engineListProblem(node.engines, 'engines');
        if (problem) return problem;
      }
      return schemaProblem(node.agent.jsonSchema, 'agent.');
    }
    case 'swarm': {
      if (typeof node.task !== 'string' || !node.task.trim()) return 'a swarm needs a task';
      if (node.coordinator !== undefined && (typeof node.coordinator !== 'object' || node.coordinator === null)) {
        return 'coordinator must be an object (engine, model, permissions)';
      }
      if (node.coordinator?.engine === 'custom') return 'a swarm coordinator cannot run on a custom engine';
      if (node.coordinator?.mode !== undefined || node.coordinator?.command !== undefined) {
        return 'a swarm coordinator runs its own turns; give a worker a mode or command (<swarm-add mode command>)';
      }
      try {
        normalizeSwarm(node.swarm ?? {});
      } catch (err) {
        return (err as Error).message;
      }
      return undefined;
    }
    case 'verifier': {
      if (node.candidates !== undefined && (typeof node.candidates !== 'string' || !node.candidates)) {
        return 'candidates must name a fanout node';
      }
      if (node.select !== undefined && node.candidates === undefined) return 'select needs candidates';
      const judges = node.select?.judges;
      if (judges !== undefined) {
        if (!Array.isArray(judges) || judges.length === 0) return 'select.judges must be a non-empty list';
        if (judges.some((j) => !j || typeof j !== 'object' || j.engine === 'custom')) {
          return 'select.judges must be engine bindings ({ engine, model }), not custom engines';
        }
      }
      const bound = [...(node.fixer ? [node.fixer] : []), ...(Array.isArray(judges) ? judges : [])];
      if (bound.some((b) => b.mode !== undefined || b.command !== undefined)) {
        return 'a fixer and a judge take no mode or command: each is a session of its own turns';
      }
      if (node.select?.metric !== undefined && typeof node.select.metric !== 'string') {
        return 'select.metric must name a metric check of the contract';
      }
      return undefined;
    }
    case 'goal': {
      const command = goalCommandProblem(node, goalSessionEngine(node.engine));
      if (command) return command;
      const judge = node.judge;
      if (judge === undefined || typeof judge === 'boolean') return undefined;
      const spec = Array.isArray(judge) ? { engines: judge } : judge;
      if (!spec || typeof spec !== 'object') return 'judge is true, a list of engines, or { engines, maxRounds }';
      const problem = engineListProblem(spec.engines, 'judge.engines');
      if (problem) return problem;
      if (spec.maxRounds !== undefined && !positiveInt(spec.maxRounds, 10)) {
        return 'judge.maxRounds must be a whole number from 1 to 10';
      }
      if (spec.timeoutMs !== undefined && !(typeof spec.timeoutMs === 'number' && spec.timeoutMs > 0)) {
        return 'judge.timeoutMs must be a positive number';
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/**
 * What is wrong with a member's `mode` or `command` (`member-run.ts`), if anything: refused at
 * start rather than at the member's turn. A mode does not go with a reply schema, which decides
 * how the turn's reply is read (`modeClash` refuses the send).
 */
function memberProblem(member: MemberRun & { jsonSchema?: unknown }, where: string): string | undefined {
  const problem = memberRunProblem(member);
  if (problem) return `${where}${problem}`;
  if (member.mode !== undefined && member.jsonSchema !== undefined) {
    return `${where}mode and jsonSchema cannot be combined: a mode returns its own result`;
  }
  return undefined;
}

/** What is wrong with a router condition the primitives added, nested ones included. */
function conditionProblem(cond: RouterCondition, ids: Set<string>, depth = 0): string | undefined {
  if (depth > 6) return 'conditions nest more than six deep';
  if (cond.type === 'and') {
    if (!Array.isArray(cond.all)) return "an 'and' condition needs a list in all";
    for (const c of cond.all) {
      const problem = c?.type
        ? conditionProblem(c, ids, depth + 1)
        : "an 'and' condition holds a condition with no type";
      if (problem) return problem;
    }
    return undefined;
  }
  if (cond.type !== 'structured_eq') return undefined;
  if (typeof cond.node !== 'string' || !ids.has(cond.node)) {
    return `structured_eq names unknown node '${String(cond.node)}'`;
  }
  if (typeof cond.field !== 'string') return 'structured_eq needs a field (a dotted path; empty for the whole value)';
  if (!isScalar(cond.value)) return 'structured_eq compares with a string, number, boolean or null';
  return undefined;
}

/**
 * Append the implicit terminal verifier when a run-level contract exists and the
 * author did not already place one. This is what makes `completed` mean "checked".
 */
/** What a node or agent with no engine runs on: one engine for sessions, one for goals. */
export interface EngineDefaults {
  session: EngineType;
  /** Called only when some goal needs it, so a default no goal can run is refused only then. */
  goal: () => GoalEngine;
}

/**
 * The engine each `agent`, `goal`, fan-out and council agent, map agent, swarm
 * coordinator and repairing verifier's fixer runs on, written into the spec where
 * it names none.
 *
 * Done when the run starts, from the configured default, so the run keeps that
 * engine for good: a resume after the default changed must not hand a Codex
 * thread to Claude Code or a Claude conversation to Codex. A record from before
 * this was done carries no engine and is given what it meant then (`LEGACY`).
 */
export function stampEngines(spec: WorkflowSpec, defaults: EngineDefaults): WorkflowSpec {
  let changed = false;
  const nodes = spec.nodes.map((node) => {
    if ((node.kind === 'agent' || node.kind === 'goal') && !node.engine) {
      changed = true;
      return { ...node, engine: node.kind === 'goal' ? defaults.goal() : defaults.session } as typeof node;
    }
    if ((node.kind === 'fanout' || node.kind === 'council') && node.agents?.some((a) => !a.engine)) {
      changed = true;
      const agents = node.agents.map((a) =>
        a.engine ? a : { ...a, engine: a.objective !== undefined ? defaults.goal() : defaults.session },
      );
      return { ...node, agents } as typeof node;
    }
    if (node.kind === 'map' && node.agent && !node.agent.engine) {
      changed = true;
      return { ...node, agent: { ...node.agent, engine: defaults.session } };
    }
    if (node.kind === 'swarm' && !node.coordinator?.engine) {
      changed = true;
      return { ...node, coordinator: { ...node.coordinator, engine: defaults.session } };
    }
    // A verifier that repairs on red starts a fixer: its engine is recorded, and the run's limits are
    // checked against it, rather than a default read when the first round starts.
    const contract = node.kind === 'verifier' ? (node.contract === 'run' ? spec.contract : node.contract) : undefined;
    if (node.kind === 'verifier' && !node.fixer?.engine && (contract?.fixOnFailureRounds ?? 0) > 0) {
      changed = true;
      return { ...node, fixer: { ...node.fixer, engine: defaults.session } };
    }
    return node;
  });
  return changed ? { ...spec, nodes } : spec;
}

/** What a node with no engine ran on before engines were written at start. */
const LEGACY_ENGINES: EngineDefaults = { session: 'claude', goal: () => 'codex' };

/** The configured default engine, and the goal engine it implies. */
function configuredEngines(): EngineDefaults {
  const session = defaultEngine();
  return {
    session,
    goal: () => {
      if (session === 'codex' || session === 'codex-app') return 'codex';
      // `acp` and `a2a` need an agent the default does not carry; custom and the legacy engines run no goal.
      if (session !== 'acp' && session !== 'a2a' && GOAL_ENGINES.includes(session as GoalEngine)) {
        return session as GoalEngine;
      }
      throw new Error(
        `A goal cannot run on the default engine ${session}: give the goal an engine (--claude, --codex, --agy, --grok, --cursor, --opencode, --acp <preset> or --a2a <agent>)`,
      );
    },
  };
}

export function prepareSpec(spec: WorkflowSpec): WorkflowSpec {
  if (!spec.contract) return spec;
  const hasRunVerifier = spec.nodes.some((n) => n.kind === 'verifier' && n.contract === 'run');
  if (hasRunVerifier) return spec;
  return {
    ...spec,
    nodes: [...spec.nodes, { id: IMPLICIT_VERIFIER_ID, kind: 'verifier', contract: 'run' }],
  };
}

/** What a goal node's checkpoint says it spent, its judges included, that the run's cost does not have yet. */
function unreportedGoalSpend(data: unknown): number {
  const d = data as { costUsd?: number; reportedCostUsd?: number; judging?: { costUsd?: number } } | undefined;
  return (d?.costUsd ?? 0) + (d?.judging?.costUsd ?? 0) - (d?.reportedCostUsd ?? 0);
}

export class RunKernel extends EventEmitter {
  private readonly manager?: SessionManagerLike;
  private readonly logger: Logger;
  private readonly executors: Partial<Record<NodeKind, NodeExecutor>>;
  private readonly nodeTimeoutMs: number;
  private readonly live = new Map<string, RunHandle>();
  /** Gate answers given while their run was not live, keyed by run id; see `approveStored`. */
  private readonly _presetGates = new Map<string, { nodeId: string; approved: boolean; comment?: string }>();
  /** How a subflow names a workflow it runs, for the forum's roster; set by the subflow executor. */
  private _subflowResolver?: (name: string) => WorkflowSpec | undefined;
  /**
   * This kernel's identity as a run owner.
   *
   * Per instance, not per process: two `RunKernel`s in one process — two
   * SessionManagers is not exotic — would otherwise share a pid and each treat
   * the other's lease as its own, so both would execute the same run.
   */
  readonly ownerId = `owner-${crypto.randomUUID()}`;
  /**
   * Per-run secrets, in memory only. Keyed by run id so a resume in this
   * process can re-use what the start supplied; a resume elsewhere must be
   * given them again.
   */
  private readonly _secrets = new Map<string, Record<string, unknown>>();
  /** Caller label for the most recent start of each run. */
  private readonly _tags = new Map<string, string>();

  constructor(opts: KernelOptions = {}) {
    super();
    this.manager = opts.manager;
    this.logger = opts.logger ?? createConsoleLogger('kernel');
    this.executors = opts.executors ?? {};
    this.nodeTimeoutMs = opts.nodeTimeoutMs ?? DEFAULT_NODE_TIMEOUT_MS;
    if (!forumSpoolsPruned) {
      forumSpoolsPruned = true;
      try {
        pruneForumSpools();
      } catch (err) {
        this.logger.warn?.(`[kernel] could not prune forum spools: ${(err as Error).message}`);
      }
    }
  }

  /** Stop and await any live run holding this id, so a reuse cannot overlap it. */
  private async _retire(runId: string): Promise<void> {
    const existing = this.live.get(runId);
    if (!existing) return;
    this.cancel(runId);
    await existing.done.catch(() => undefined);
    if (this.live.get(runId) === existing) this.live.delete(runId);
  }

  /** Register (or replace) the executor for one node kind. */
  setExecutor(kind: NodeKind, executor: NodeExecutor): void {
    this.executors[kind] = executor;
  }

  /**
   * How a subflow node's workflow name resolves, so the members of a named
   * subflow's child run are checked with the rest of the forum's names at start.
   */
  setSubflowResolver(resolve: ((name: string) => WorkflowSpec | undefined) | undefined): void {
    this._subflowResolver = resolve;
  }

  /**
   * Open a transaction over a run this kernel has just claimed.
   *
   * The abort signal is created here rather than in `_launch` because the
   * transaction has to be able to stop the run the moment a write is refused,
   * and that can happen before the handle exists.
   */
  private _open(guard: RunGuard, record: RunRecord): { txn: RunTxn; signal: { aborted: boolean } } {
    const signal = { aborted: false };
    const txn = new RunTxn(
      guard,
      record,
      this.logger,
      (events) => {
        for (const event of events) {
          this.emit('kernel-event', { runId: guard.runId, event });
          this.emit(guard.runId, event);
        }
      },
      (outcome, reason) => {
        signal.aborted = true;
        // Being superseded means someone else already owns the run; handing it
        // back would take it from them. Being blocked means we still hold a
        // claim we can no longer use, and leaving that behind is what wedges a
        // run permanently — a live local pid is never judged stale, so nobody
        // else could ever take it.
        if (outcome === 'blocked') this._scheduleRelease(guard, reason);
      },
    );
    return { txn, signal };
  }

  /**
   * Hand a claim back, retrying while the lock is merely busy.
   *
   * Best-effort with a bound: contention here is measured in microseconds, so a
   * few backed-off attempts cover everything short of a wedged filesystem — and
   * if it is wedged, saying so beats retrying forever.
   */
  private _scheduleRelease(guard: RunGuard, reason?: string, attempt = 0): void {
    const outcome = releaseLease(guard);
    if (outcome !== 'blocked') return;
    if (attempt >= 6) {
      this.logger.error?.(
        `[kernel] ${guard.runId}: could not hand the claim back after ${attempt} attempts` +
          `${reason ? ` (${reason})` : ''} — resuming it elsewhere will have to wait for the lease to expire`,
      );
      return;
    }
    const timer = setTimeout(() => this._scheduleRelease(guard, reason, attempt + 1), 250 * 2 ** attempt);
    if (typeof timer.unref === 'function') timer.unref();
  }

  // ─── Lifecycle ────────────────────────────────────────────────────────────

  async start(rawSpec: WorkflowSpec, opts: StartOptions = {}): Promise<RunRecord> {
    // An agent's spec was held to its session by `normalizeAgentSpec`; what it
    // may never carry is refused here again, whoever starts it, and it gets
    // nothing the spec cannot carry (credentials ride in `secrets`).
    if (rawSpec?.authoredBy === 'agent') {
      const problems = agentSpecProblems(rawSpec);
      if (problems.length) throw new Error(`An agent-written workflow was refused: ${problems.join('; ')}`);
      if (opts.secrets && Object.keys(opts.secrets).length > 0) {
        throw new Error('An agent-written workflow was refused: it runs with no secrets');
      }
    }
    if (opts.parentSession !== undefined && (typeof opts.parentSession !== 'string' || !opts.parentSession.trim())) {
      throw new Error('StartOptions.parentSession must name a session');
    }
    const permissionLimits = normalizePermissionLimits(opts.permissionLimits, 'StartOptions.permissionLimits');
    let spec = stampEngines(prepareSpec(normalizeSpecContracts(rawSpec, opts.contract)), configuredEngines());
    validateSpec(spec);
    checkSpecDirs(spec, opts.cwd);
    if (spec.forum !== undefined) {
      const forum = normalizeForumConfig(spec.forum, `Workflow '${spec.name}': forum`);
      if (forum) {
        const resolveSubflow = (n: SubflowNode): WorkflowSpec | undefined =>
          typeof n.workflow === 'string' ? this._subflowResolver?.(n.workflow) : undefined;
        const bad = forumTeam(spec, { resolveSubflow }).filter((n) => !isForumName(n) || isReservedForumName(n));
        if (bad.length) {
          throw new Error(
            `Workflow '${spec.name}': forum names must be letters, digits, '.', '_' or '-' (at most 64), and not user or orchestrator: ${bad.join(', ')}`,
          );
        }
      }
      spec.forum = forum;
    }
    if (opts.forum && !validBinding(opts.forum)) {
      throw new Error('StartOptions.forum names an invalid run or agent');
    }
    const runId = opts.runId || `wf-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    // Validated here as well as in the store: failing before any directory is
    // created keeps a rejected id from leaving a half-made run behind.
    if (!isValidRunId(runId)) {
      throw new Error(`Invalid run id ${JSON.stringify(runId)}: must be a single path segment ([A-Za-z0-9._-])`);
    }
    // Before anything is kept for the id or a live run of it is retired: a run
    // that exists stays as it is. `createAndAcquire` decides between processes.
    if (runDirExists(runId)) throw new Error(runExistsMessage(runId));
    let cwd = opts.cwd || spec.cwd || process.cwd();
    const now = new Date().toISOString();

    // A worktree of its own, before anything reads the tree or the spec is
    // stored: the run's directories, and the spec on disk, are the worktree's.
    let isolation: RunIsolation | undefined;
    if (spec.isolation) {
      const made = createRunWorktree(cwd, runId, worktreeDir(runId), spec.isolation);
      isolation = made.isolation;
      cwd = made.cwd;
      spec = specInWorktree(spec, isolation);
    }

    const nodes: Record<string, NodeRecord> = {};
    for (const n of spec.nodes) {
      nodes[n.id] = { id: n.id, kind: n.kind, state: 'pending', attempts: 0, visits: 0 };
    }

    const record: RunRecord = {
      runId,
      workflow: spec.name,
      spec,
      state: 'pending',
      outcome: 'unverified',
      cwd,
      createdAt: now,
      updatedAt: now,
      nodes,
      costUsd: 0,
      ...(opts.forum
        ? {
            forum: {
              runId: opts.forum.runId,
              agent: opts.forum.agent,
              ...(opts.forum.prefix ? { prefix: opts.forum.prefix } : {}),
            },
          }
        : {}),
      ...(isolation ? { isolation } : {}),
      ...(opts.parentSession ? { parentSession: opts.parentSession } : {}),
      ...(permissionLimits ? { permissionLimits } : {}),
    };
    // The rules this run is verified under, named once, here.
    const contractHashes = specContractHashes(spec);
    if (contractHashes) record.contractHashes = contractHashes;
    const selfAssessed = selfAssessedContracts(spec, opts.contract !== undefined);
    if (selfAssessed) record.selfAssessed = selfAssessed;

    if (opts.secrets) this._secrets.set(runId, opts.secrets);
    if (opts.tag) this._tags.set(runId, opts.tag);
    // A run id may be reused once its previous run is gone: a failed start or a
    // delete frees it, while the old handle may still be stopping. Two live runs
    // with the same id in one process would write over each other's checkpoints,
    // so the old one is stopped and waited for first. This is the in-process half
    // of what the lease does across processes.
    await this._retire(runId);
    // Creating and claiming are one step, and the directory creation is itself
    // the claim: two processes cannot both come away believing they made this
    // run. A fresh directory also means a fresh incarnation id, which is what
    // stops a guard from the previous life of this run id from ever being valid
    // again.
    let guard: ReturnType<typeof createAndAcquire>;
    try {
      guard = createAndAcquire(runId, spec, this.ownerId);
    } catch (err) {
      // No run, so nothing of its worktree may stay: the worktree and its empty branch go.
      if (isolation) discardRunWorktree(isolation);
      throw err;
    }
    record.baseSha = await captureBaseline(cwd);
    // Only a protected-tests check reads it (a subflow may hold one), and reading
    // every test file is not free in a large repository. It needs a repository,
    // not a commit: a project with no commits yet is protected too.
    if (opts.baseTests) record.baseTests = opts.baseTests;
    else if (needsTestSnapshot(spec))
      record.baseTests = await snapshotTests(cwd, protectedPathsFor(specContracts(spec), cwd));
    const { txn, signal } = this._open(guard, record);
    // The log is what a lost checkpoint is rebuilt from, so it says where the run works and what it may do.
    const { parentSession, forum } = record;
    const start: RunStartFacts = {
      cwd,
      permissionLimits,
      parentSession,
      isolation,
      forum,
      contractHashes,
      selfAssessed,
    };
    if (!txn.apply(() => undefined, [{ ts: now, type: 'run_created', runId, workflow: spec.name, start }])) {
      throw new Error(`Run '${runId}' could not be checkpointed: the claim was lost before it started`);
    }

    this._launch(txn, signal);
    return txn.record;
  }

  /**
   * Re-attach to a run whose process died. Nodes already marked succeeded are not
   * re-run; the node that was in flight when the process ended is retried from
   * the start, because a half-finished node left no result to trust.
   */
  async resume(
    runId: string,
    opts: {
      restart?: boolean;
      secrets?: Record<string, unknown>;
      tag?: string;
      /**
       * The run contract as the caller holds it now. Never applied: the run is
       * verified with the contract it started with. A declaration whose rules
       * differ is recorded on this resume as drift, so the verdict says which
       * rules it was reached under and the difference is on record.
       */
      contract?: unknown;
      /** The same, for verifier nodes with an inline contract, by node id. */
      nodeContracts?: Record<string, unknown>;
    } = {},
  ): Promise<RunRecord> {
    if (opts.secrets) this._secrets.set(runId, opts.secrets);
    if (opts.tag) this._tags.set(runId, opts.tag);
    if (this.live.has(runId)) {
      const existing = loadRun(runId);
      if (!existing) throw new Error(`Run '${runId}' not found`);
      return existing;
    }
    const record = loadRun(runId);
    if (!record) throw new Error(`Run '${runId}' not found`);
    record.spec = stampEngines(record.spec, LEGACY_ENGINES);
    // A finished run stays finished by default: silently re-running a completed
    // workflow because someone polled `resume` would be a nasty surprise.
    // `restart` is for callers whose "resume" genuinely means "bring it back up"
    // — autoloop, whose runs terminate and are expected to be restartable.
    //
    // Checked BEFORE the lease is taken. Taking it first meant that merely
    // polling `resume` on a completed run minted a lease nobody would ever
    // release, blocking the next process from restarting it.
    if (isTerminalRunState(record.state) && !opts.restart) return record;
    if (!record.cwd) {
      throw new Error(
        `Run '${runId}' cannot be resumed: its checkpoint is lost and its event log does not name the directory it ran in`,
      );
    }
    // Claim it: two processes resuming the same run would each execute its
    // nodes, with every side effect happening twice.
    // A declared contract is checked before the run is claimed: one that cannot
    // be parsed is refused, as it would be at a start.
    const resumeEntry: RunResume = {
      at: new Date().toISOString(),
      ...(opts.restart && isTerminalRunState(record.state) ? { restart: true } : {}),
      interruptedNodes: Object.values(record.nodes)
        .filter((n) => n.state === 'running')
        .map((n) => n.id),
      ...(record.suspended ? { suspended: record.suspended } : {}),
    };
    if (opts.contract !== undefined) {
      const d = declaredDrift(
        opts.contract,
        record.spec.contract,
        record.contractHashes?.run,
        'The declared acceptance contract',
      );
      resumeEntry.declaredContract = d.declared;
      if (d.drift) resumeEntry.contractDrift = d.drift;
    }
    for (const [nodeId, raw] of Object.entries(opts.nodeContracts ?? {})) {
      const node = record.spec.nodes.find((n) => n.id === nodeId);
      if (!node || node.kind !== 'verifier' || !node.contract || node.contract === 'run') {
        throw new Error(`Run '${runId}' has no verifier node '${nodeId}' with a contract of its own`);
      }
      const d = declaredDrift(
        raw,
        node.contract,
        record.contractHashes?.nodes?.[nodeId],
        `The contract declared for '${nodeId}'`,
      );
      if (d.drift) (resumeEntry.nodeContractDrift ??= {})[nodeId] = d.drift;
    }

    const guard = acquireLease(runId, this.ownerId);
    // A run that ended in a worktree had it removed; it goes back on the branch.
    let restoredWorktree = false;
    if (record.isolation) {
      try {
        const gone = record.isolation.removed || !fs.existsSync(record.isolation.worktree);
        restoreRunWorktree(record.isolation);
        restoredWorktree = gone;
      } catch (err) {
        releaseLease(guard);
        throw new Error(`Run '${runId}' could not get its worktree back: ${(err as Error).message}`);
      }
    }
    const { txn, signal } = this._open(guard, record);
    const pendingSteers = this._unconsumedSteers(runId);

    const wasTerminal = isTerminalRunState(record.state);
    if (
      !txn.apply((draft) => {
        draft.resumes = [...(draft.resumes ?? []), resumeEntry];
        draft.suspended = undefined;
        if (opts.restart && wasTerminal) draft.execution = undefined;
        for (const n of Object.values(draft.nodes)) {
          // The visit this resume makes again is not another pass of the workflow's loop. A
          // router that finished is entered again too (`_resumePoint`), and a restart is a run
          // from the top.
          if (opts.restart && wasTerminal) n.resumedVisits = n.visits;
          else if (
            n.state === 'running' ||
            n.state === 'awaiting_human' ||
            (n.kind === 'router' && n.state !== 'pending' && n.id === draft.currentNode)
          ) {
            n.resumedVisits = (n.resumedVisits ?? 0) + 1;
          }
          if (n.state === 'running' || (opts.restart && wasTerminal)) {
            // A node found running started and did not finish: whatever it did
            // outside the run directory may already have happened.
            if (n.state === 'running') n.interrupted = (n.interrupted ?? 0) + 1;
            n.state = 'pending';
            n.attempts = 0;
            n.error = undefined;
          }
        }
        if (opts.restart && wasTerminal) {
          // Every node went back to pending above, so the run starts from the
          // top; `currentNode` would otherwise point at wherever it finished.
          draft.currentNode = undefined;
        }
        if (opts.restart) {
          draft.endedAt = undefined;
          draft.outcome = 'unverified';
          draft.outcomeReason = undefined;
          draft.verdict = undefined;
          if (draft.selfAssessed) delete draft.selfAssessed.passed;
        }
        draft.error = undefined;
        // Back to work in the run's worktree: the branch holds what it left.
        if (restoredWorktree && draft.isolation) {
          draft.isolation = { ...draft.isolation, removed: false, commit: undefined, saveError: undefined };
        }
        draft.updatedAt = new Date().toISOString();
      })
    ) {
      throw new Error(`Run '${runId}' could not be checkpointed: the claim was lost before it resumed`);
    }
    this._launch(txn, signal, pendingSteers);
    return txn.record;
  }

  /**
   * Steers logged for this run that no finished node consumed.
   *
   * The queue lives in memory, so a restart used to drop every steer that had
   * arrived but not been taken — while the log still said it was sent. Steers are
   * taken in log order and a node records how many it held only when it finishes,
   * so the unconsumed ones are the tail of the log. A node that died holding some
   * never recorded them, and they go to its retry: at-least-once, like the node.
   */
  private _unconsumedSteers(runId: string): SteerEntry[] {
    let events: ReturnType<typeof readEvents>;
    try {
      events = readEvents(runId);
    } catch {
      return [];
    }
    const steers: SteerEntry[] = [];
    let consumed = 0;
    for (const e of events) {
      if (e.type === 'steer') steers.push({ text: e.text, ...(e.postId ? { postId: e.postId } : {}) });
      else if (e.type === 'steer_consumed') consumed += e.count;
    }
    return steers.slice(consumed);
  }

  cancel(runId: string): boolean {
    const handle = this.live.get(runId);
    if (!handle) return this._cancelDetached(runId);
    handle.signal.aborted = true;
    handle.gate?.resolve(false);
    // Reach the engines too. Setting a flag only works for runners that check
    // it; `Council` and `Fanout` have their own `abort()`, and without calling
    // it a shutdown waits out the node timeout instead of stopping.
    for (const [, live] of handle.handles) {
      const abortable = live as { abort?: () => void; suspend?: () => void };
      try {
        // A handle that keeps on disk what its resume needs stops without discarding it.
        if (handle.txn.suspended && abortable.suspend) abortable.suspend();
        else abortable.abort?.();
      } catch {
        // Best-effort: an engine that fails to abort must not block the others.
      }
    }
    // Cancellation propagates to subflows. Without this a cancelled parent
    // leaves its children running and spending, with nothing pointing at them.
    for (const node of Object.values(handle.txn.record.nodes)) {
      if (node.childRunId) this.cancel(node.childRunId);
    }
    return true;
  }

  /**
   * Cancel a run this kernel is not running: one a shutdown suspended, or one whose process ended without
   * stopping it. Such a run runs again only when resumed, so a cancel has to end it here: the run is claimed
   * (refused while another live process holds it, which must cancel it itself), read again under the claim, its
   * interrupted nodes and the run are marked cancelled, and the claim is handed back. Nothing is executed.
   */
  private _cancelDetached(runId: string): boolean {
    let record = loadRun(runId);
    if (!record || isTerminalRunState(record.state) || !runIsDetached(record)) return false;
    let guard: RunGuard;
    try {
      guard = acquireLease(runId, this.ownerId);
    } catch {
      return false;
    }
    // Another process may have resumed or finished it between the read and the claim.
    record = loadRun(runId);
    if (!record || isTerminalRunState(record.state)) {
      releaseLease(guard);
      return false;
    }
    const { txn, signal } = this._open(guard, record);
    signal.aborted = true;
    const handle: RunHandle = {
      txn,
      signal,
      steer: [],
      inflight: new Set(),
      secrets: {},
      handles: new Map(),
      done: Promise.resolve(txn.record),
    };
    for (const node of Object.values(record.nodes)) {
      if (node.state === 'running') this._setNodeState(handle, node.id, 'cancelled');
    }
    txn.apply((draft) => {
      draft.suspended = undefined;
      // A goal node reports its spend to the run when it returns. One that will never return reports it here, or
      // the run's cost leaves it out.
      for (const node of Object.values(draft.nodes)) {
        if (draft.spec.nodes.find((n) => n.id === node.id)?.kind !== 'goal') continue;
        const unreported = unreportedGoalSpend(node.data);
        if (!(unreported > 0)) continue;
        const data = node.data as { reportedCostUsd?: number };
        draft.costUsd = (draft.costUsd ?? 0) + unreported;
        node.data = { ...data, reportedCostUsd: (data.reportedCostUsd ?? 0) + unreported };
      }
    });
    // Writes the terminal state, saves an isolated run's worktree, records the outcome and hands the claim back.
    const ended = this._setRunState(handle, 'cancelled');
    if (!ended) releaseLease(guard);
    for (const node of Object.values(txn.record.nodes)) {
      if (node.childRunId) this.cancel(node.childRunId);
    }
    return ended;
  }

  /**
   * Queue text for the current (or next) agent node.
   *
   * The steer is also the user's post on the run's forum (`FIX: …`), written
   * first so the queued steer and its `steer` event carry the post's id: agents
   * running on the forum get it pushed at once, and a node that is handed both
   * the push and the queued steer (a goal) hands it over once. The queue keeps
   * its accounting: the next agent or goal node to start takes every steer not
   * yet consumed, and the log replays them after a restart.
   */
  steer(runId: string, text: string): boolean {
    const handle = this.live.get(runId);
    if (!handle) return false;
    const postId = this._steerPost(handle.txn, text);
    handle.steer.push({ text, ...(postId ? { postId } : {}) });
    handle.txn.emit({
      ts: new Date().toISOString(),
      type: 'steer',
      node: handle.txn.record.currentNode ?? '',
      text,
      ...(postId ? { postId } : {}),
    });
    return true;
  }

  /** A steer as the user's post on the run's forum; its id, or undefined when it could not be written. */
  private _steerPost(txn: RunTxn, text: string): string | undefined {
    if (txn.finished) return undefined;
    const forum = runForum(txn.record);
    try {
      return forumRuntimeAppend(forum.id, {
        from: 'user',
        title: steerTitle(text),
        body: text,
        // A run on another run's forum under one agent name (a fan-out's goal
        // agent) is steered as that agent, not the whole forum.
        ...(forum.agent ? { to: [forum.agent] } : {}),
        data: { kind: 'steer', runId: txn.guard.runId },
      }).post.id;
    } catch (err) {
      this.logger.warn?.(
        `[kernel ${txn.guard.runId}] could not post the steer to the forum: ${(err as Error).message}`,
      );
      return undefined;
    }
  }

  /**
   * Answer a parked `human_gate` in a run that is live in this process.
   * `comment` is posted with the answer on the run's forum and queued as a steer
   * for the next agent.
   */
  approve(runId: string, approved: boolean, comment?: string): boolean {
    const handle = this.live.get(runId);
    if (!handle?.gate) return false;
    handle.gate.resolve(approved, comment);
    return true;
  }

  /**
   * Answer a parked `human_gate`, wherever the run was parked.
   *
   * After a restart a parked run is on disk but not live, so `approve` found no
   * gate and quietly did nothing. Here the answer is attached to the gate the run
   * was waiting at and the run is resumed; when it reaches that gate again, the
   * answer is waiting. Attaching it before resuming leaves nothing to race.
   */
  async approveStored(runId: string, approved: boolean, comment?: string): Promise<boolean> {
    if (this.approve(runId, approved, comment)) return true;
    if (this.live.has(runId)) return false;
    const record = loadRun(runId);
    const gateId = record?.currentNode;
    if (!record || record.state !== 'awaiting_human' || !gateId) return false;
    if (record.nodes[gateId]?.state !== 'awaiting_human') return false;
    this._presetGates.set(runId, { nodeId: gateId, approved, ...(comment ? { comment } : {}) });
    try {
      await this.resume(runId);
    } catch (err) {
      this._presetGates.delete(runId);
      throw err;
    }
    return true;
  }

  /**
   * Merge `patch` into the data of one node of a finished run.
   *
   * For decisions made after a run has ended — a council's work accepted or
   * rejected — that belong on its record. Only a terminal run that nothing is
   * executing qualifies: claiming a live one would cut its owner off. False when
   * the run does not qualify; throws when another owner holds it.
   */
  amendFinishedNode(runId: string, nodeId: string, patch: Record<string, unknown>, message: string): boolean {
    const finished = (r: RunRecord | undefined): r is RunRecord =>
      Boolean(r?.nodes[nodeId]) && isTerminalRunState(r!.state);
    // Checked before claiming as well as after: a run this kernel is still
    // starting is not in `live` yet, and re-claiming it would void its guard.
    if (this.live.has(runId) || !finished(loadRun(runId))) return false;
    const guard = acquireLease(runId, this.ownerId);
    try {
      const record = loadRun(runId);
      if (!finished(record)) return false;
      const ts = new Date().toISOString();
      const node = record.nodes[nodeId];
      node.data = { ...(node.data as Record<string, unknown> | undefined), ...patch };
      record.updatedAt = ts;
      const events: KernelEvent[] = [{ ts, type: 'log', level: 'info', message }];
      return commit(guard, { record, events }, this.logger).outcome === 'committed';
    } finally {
      releaseLease(guard);
    }
  }

  get(runId: string): RunRecord | undefined {
    return loadRun(runId);
  }

  /**
   * The records of the runs this process runs now, as they stand in memory: what
   * the session manager reads a session's runs (`RunRecord.parentSession`) from
   * while they run — their spend so far, their being busy — without a disk read.
   */
  liveRecords(): RunRecord[] {
    return [...this.live.values()].map((h) => h.txn.record);
  }

  /**
   * The live engine object a running node published, if the run is still going
   * in this process. Undefined once the node finishes or the process restarts —
   * which is the honest answer, not a gap.
   */
  handle<T>(runId: string, nodeId: string): T | undefined {
    return this.live.get(runId)?.handles.get(nodeId) as T | undefined;
  }

  list(query: ListRunsQuery = {}): RunSummary[] {
    return listRuns(query);
  }

  /**
   * Remove a run.
   *
   * `expectTag` guards against deleting the wrong incarnation: a run id is
   * reused when a failed start frees it, so a dying start's cleanup could
   * otherwise delete the retry that had already taken the id. When the tag does
   * not match, nothing is touched.
   *
   * Deleting takes the incarnation with it, which is what makes the id safe to
   * reuse: any guard still held by an abandoned attempt of the deleted run names
   * an incarnation that no longer exists, so it cannot write to whatever takes
   * the id next.
   */
  delete(runId: string, opts: { expectTag?: string } = {}): boolean {
    if (opts.expectTag !== undefined && this._tags.get(runId) !== opts.expectTag) return false;
    // Claim before deleting and never release first. Releasing here used to open
    // a window in which another process could legally resume the run, only for
    // this process to delete the directory out from under its new owner.
    let claimed = false;
    try {
      acquireLease(runId, this.ownerId);
      claimed = true;
    } catch {
      claimed = false;
    }
    this.cancel(runId);
    // Whatever happened to the directory, this process is done with the run, so
    // its in-memory traces go — a refusal must not leave the caller's secrets
    // sitting in a map for a run we are no longer tracking. (`acquireLease`
    // throws for a run that no longer exists as well as for one someone else
    // owns, and forgetting the credentials is right in both cases.)
    this._secrets.delete(runId);
    this._tags.delete(runId);
    if (!claimed) return false;
    deleteRunDir(runId, this.logger);
    // Its forum goes with it: the live hub stops and the spool is removed, so a
    // late forum write cannot bring the run directory back and a run that takes
    // the id next starts on an empty forum.
    try {
      discardForum(runId);
    } catch (err) {
      this.logger.warn?.(`[kernel] could not remove the forum of run '${runId}': ${(err as Error).message}`);
    }
    return true;
  }

  /**
   * Resolves when the run reaches a terminal state. A run that already finished
   * (or belongs to another process) resolves from disk, so the caller does not
   * have to race the completion.
   */
  wait(runId: string): Promise<RunRecord | undefined> {
    const handle = this.live.get(runId);
    return handle ? handle.done : Promise.resolve(loadRun(runId));
  }

  /**
   * Stop every live run without ending it.
   *
   * A process that stops — SIGTERM, SIGINT, a service restart, an upgrade — is
   * not a caller that cancels. Each live run is marked `suspended`, its
   * checkpoint is frozen, and only then are its executors stopped, so the
   * failures they return on the way out are never recorded: the run stays
   * where a crash would leave it, non-terminal with its running node to be run
   * again, and its claim is handed back for the next process to take at once.
   * Cancelling here used to make every graceful stop terminal, and a later
   * resume returned the run unchanged.
   */
  async shutdown(): Promise<void> {
    const handles = [...this.live.values()];
    const ts = new Date().toISOString();
    const reason = 'the process running it stopped';
    // Every run is frozen before any is stopped: stopping a parent reaches its
    // subflows, which must not record a cancel either.
    for (const handle of handles) {
      handle.txn.apply(
        (draft) => {
          draft.suspended = { at: ts, reason };
          draft.updatedAt = ts;
        },
        [{ ts, type: 'log', level: 'info', message: `suspended: ${reason}; resume the run to continue it` }],
      );
      handle.txn.suspend();
    }
    for (const handle of handles) this.cancel(handle.txn.guard.runId);
    await Promise.allSettled(handles.map((h) => h.done));
    this.live.clear();
  }

  // ─── Execution ────────────────────────────────────────────────────────────

  private _launch(txn: RunTxn, signal: { aborted: boolean }, steer: SteerEntry[] = []): void {
    const runId = txn.guard.runId;
    const handle: RunHandle = {
      txn,
      signal,
      // Seeded before `_run` starts: its first node can take steers before the
      // first await, so pushing them afterwards would be too late.
      steer,
      tag: this._tags.get(runId),
      inflight: new Set(),
      secrets: this._secrets.get(runId) ?? {},
      handles: new Map(),
      done: Promise.resolve(txn.record),
    };
    handle.heartbeat = setInterval(() => renewLease(txn.guard), LEASE_HEARTBEAT_MS);
    if (typeof handle.heartbeat.unref === 'function') handle.heartbeat.unref();
    // Registered before the run starts: a workflow with no nodes finishes
    // synchronously up to its first await, and the `finally` below would
    // otherwise delete an entry that had not been added yet.
    this.live.set(runId, handle);
    handle.done = this._run(handle).finally(() => {
      if (handle.heartbeat) clearInterval(handle.heartbeat);
      // A run that stopped because it could not write still holds its claim.
      // `_scheduleRelease` was already started by the stop callback; this covers
      // the case where the run ended for another reason while stalled. A
      // suspended run hands its claim back here, once its executors are done.
      if (txn.stalled || txn.suspended) this._scheduleRelease(txn.guard);
      // Identity-checked: a run id can be reused, and deleting by key alone
      // meant a finishing run evicted the handle of the run that had just
      // replaced it.
      if (this.live.get(runId) === handle) this.live.delete(runId);
    });
    // The caller gets the record immediately; failures surface through the record.
    handle.done.catch(() => undefined);
  }

  /**
   * `execution` says whether the nodes ran to the end, apart from the verdict: a
   * terminal state names it unless the caller does (`_finish` passes `completed`
   * for a run that finished its nodes and then failed its contract).
   */
  private _setRunState(
    handle: RunHandle,
    state: RunRecord['state'],
    error?: string,
    execution?: NonNullable<RunRecord['execution']>,
  ): boolean {
    const txn = handle.txn;
    const ts = new Date().toISOString();
    const terminal = isTerminalRunState(state);
    const outcome = txn.record.outcome;
    // A run in a worktree of its own saves what it left on its branch as it ends,
    // and the worktree goes. Once: a later terminal write finds it done.
    const iso = txn.record.isolation;
    let saved: { commit?: string; headBranch?: string; error?: string } | undefined;
    if (terminal && iso && !iso.removed && !txn.lost) {
      try {
        saved = finalizeRunWorktree(iso, `clawo ${txn.record.workflow} ${txn.guard.runId}: ${state}, ${outcome}`);
      } catch (err) {
        saved = { error: (err as Error).message };
        this.logger.warn?.(`[kernel ${txn.guard.runId}] could not save the run's worktree: ${saved.error}`);
      }
    }
    const ok = txn.apply(
      (draft) => {
        draft.state = state;
        draft.updatedAt = ts;
        if (error) draft.error = error;
        if (saved && draft.isolation) {
          draft.isolation = saved.commit
            ? {
                ...draft.isolation,
                commit: saved.commit,
                headBranch: saved.headBranch,
                removed: true,
                saveError: undefined,
              }
            : { ...draft.isolation, saveError: saved.error };
        }
        // Terminal states carry `endedAt`; this is the one place that stamps it.
        if (terminal) {
          draft.endedAt = ts;
          draft.execution =
            execution ?? (state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'failed');
        }
      },
      [{ ts, type: 'run_state', state, outcome, error }],
    );
    if (!ok) return false;
    if (terminal) this._recordOutcome(txn.record);
    // A run that owns its forum is done with the spool; the store keeps the
    // forum, and a restart or a later post puts the spool back from it.
    if (terminal && runForum(txn.record).id === txn.guard.runId) {
      try {
        retireForumSpool(txn.guard.runId);
      } catch (err) {
        this.logger.warn?.(`[kernel ${txn.guard.runId}] could not retire the forum spool: ${(err as Error).message}`);
      }
    }
    // Hand the run back once it is over, so another owner can pick it up
    // without waiting out the lease. After the writes, never before.
    if (terminal) this._scheduleRelease(txn.guard);
    return true;
  }

  /**
   * The run's row in the ledger: its verdict, cost and spend by engine and
   * model. Its agents' turns are in the ledger already, under the run's id; a
   * goal's are not (it is driven inside its session), so each goal node adds
   * what it spent. Best-effort: the run has ended whatever happens here.
   */
  private _recordOutcome(record: RunRecord): void {
    try {
      const agents = spendFromTurns(
        readRunLedger({ parent: record.runId, since: record.createdAt, limit: Number.MAX_SAFE_INTEGER }, this.logger),
      );
      for (const node of record.spec.nodes) {
        if (node.kind !== 'goal') continue;
        const data = record.nodes[node.id]?.data as
          | {
              costUsd?: number;
              engine?: string;
              model?: string;
              spentBefore?: Array<{ engine: string; model?: string; costUsd: number }>;
            }
          | undefined;
        if (!data?.engine || !data.costUsd) continue;
        // A goal that moved engines on usage limits spent on each of them. A goal's turns have no rows of
        // their own: each part's version is the one this process read for its engine.
        const before = data.spentBefore ?? [];
        const earlier = before.reduce((sum, p) => sum + (p.costUsd || 0), 0);
        const parts = [...before, { engine: data.engine, model: data.model, costUsd: data.costUsd - earlier }];
        for (const part of parts) {
          if (!(part.costUsd > 0)) continue;
          const engineVersion = knownVersionOfEngine(part.engine);
          const same = agents.find(
            (a) => a.engine === part.engine && a.model === part.model && a.engineVersion === engineVersion,
          );
          if (same) {
            same.costUsd = Math.round((same.costUsd + part.costUsd) * 10000) / 10000;
            same.turns += 1;
          } else {
            agents.push({
              engine: part.engine,
              ...(part.model ? { model: part.model } : {}),
              costUsd: Math.round(part.costUsd * 10000) / 10000,
              turns: 1,
              ...(engineVersion ? { engineVersion } : {}),
            });
          }
        }
      }
      const ended = record.endedAt ?? new Date().toISOString();
      appendRunOutcome(
        {
          ts: ended,
          runId: record.runId,
          workflow: record.workflow,
          state: record.state,
          outcome: record.outcome,
          costUsd: Math.round((record.costUsd ?? 0) * 10000) / 10000,
          durationMs: Math.max(0, Date.parse(ended) - Date.parse(record.createdAt)),
          cwd: record.cwd,
          agents,
          ...(record.error ? { error: record.error.slice(0, 500) } : {}),
          ...(record.spec.contract?.id ? { contractId: record.spec.contract.id } : {}),
          ...(record.evidenceId ? { evidenceId: record.evidenceId } : {}),
          ...(record.isolation ? { branch: record.isolation.headBranch ?? record.isolation.branch } : {}),
          ...(record.parentSession ? { parentSession: record.parentSession } : {}),
        },
        this.logger,
      );
    } catch (err) {
      this.logger.warn?.(`[kernel ${record.runId}] could not write the run's ledger row: ${(err as Error).message}`);
    }
  }

  private _setNodeState(
    handle: RunHandle,
    nodeId: string,
    state: NodeRecord['state'],
    extra: { attempt?: number; error?: string } = {},
  ): boolean {
    const ts = new Date().toISOString();
    return handle.txn.apply(
      (draft) => {
        const node = draft.nodes[nodeId];
        if (!node) return;
        node.state = state;
        if (extra.attempt !== undefined) node.attempts = extra.attempt;
        if (extra.error) node.error = extra.error;
        if (state === 'running') {
          node.startedAt = ts;
          node.error = undefined;
        }
        if (state === 'succeeded' || state === 'failed' || state === 'skipped' || state === 'cancelled') {
          node.endedAt = ts;
          node.interrupted = undefined;
        }
        draft.currentNode = nodeId;
        draft.updatedAt = ts;
      },
      [{ ts, type: 'node_state', node: nodeId, state, ...extra }],
    );
  }

  private _nodeSpec(record: RunRecord, id: string): NodeSpec | undefined {
    return record.spec.nodes.find((n) => n.id === id);
  }

  private _nextInOrder(record: RunRecord, id: string): string | undefined {
    const idx = record.spec.nodes.findIndex((n) => n.id === id);
    return idx >= 0 && idx + 1 < record.spec.nodes.length ? record.spec.nodes[idx + 1].id : undefined;
  }

  /**
   * Where `_run` starts: the node the run was on, not the first pending node.
   *
   * `_firstPending` scans in declaration order, and a node on a branch the run
   * never took stays `pending` for good — so after a crash it found that node
   * instead of the one that had been running, and a run could resume at a
   * contingency gate nobody asked for. Execution is one cursor at a time and
   * every node state change records `currentNode`, so the record already says
   * where the run was:
   *
   * - `pending` (reset from `running` by `resume`) or `awaiting_human`: that node.
   * - finished, with the process gone before the next node started: its
   *   successor, computed the way the loop computes it. A router's choice is not
   *   recorded, so a router is evaluated again — it reads recorded state only.
   * - no `currentNode` yet: a run that has not started, so the first pending node.
   */
  private _resumePoint(record: RunRecord): string | undefined {
    const id = record.currentNode;
    const node = id ? record.nodes[id] : undefined;
    const spec = id ? this._nodeSpec(record, id) : undefined;
    if (!id || !node || !spec) return this._firstPending(record);
    if (node.state === 'pending' || node.state === 'running' || node.state === 'awaiting_human') return id;
    const carriedOn = node.state === 'succeeded' || (node.state === 'failed' && (spec.onFailure ?? 'fail') !== 'fail');
    if (carriedOn) return spec.kind === 'router' ? id : (spec.next ?? this._nextInOrder(record, id));
    return this._firstPending(record);
  }

  /**
   * End a run whose last node had already ended it. The node's end and the run's
   * are two commits; a process that died between them left the run non-terminal
   * at a node nothing follows. True when it did.
   */
  private async _endedAtNode(handle: RunHandle): Promise<boolean> {
    const record = handle.txn.record;
    const id = record.currentNode;
    const node = id ? record.nodes[id] : undefined;
    const spec = id ? this._nodeSpec(record, id) : undefined;
    if (!id || !node || !spec) return false;
    if (node.state === 'cancelled') {
      this._setRunState(handle, 'cancelled');
      return true;
    }
    if (node.state !== 'failed') return false;
    const maxVisits = record.spec.maxNodeVisits ?? DEFAULT_MAX_NODE_VISITS;
    if (loopVisits(node) > maxVisits) {
      this._setRunState(handle, 'failed', loopBoundError(id, maxVisits));
      return true;
    }
    if (spec.kind === 'human_gate' && node.error === GATE_REJECTED) {
      this._setRunState(handle, 'failed', GATE_REJECTED);
      return true;
    }
    if ((spec.onFailure ?? 'fail') !== 'fail') return false;
    const refuted = record.outcome === 'refuted' && record.verdict?.node === id;
    await this._finish(handle, `node '${id}' failed: ${node.error ?? 'unknown'}`, refuted ? 'completed' : undefined);
    return true;
  }

  private _firstPending(record: RunRecord): string | undefined {
    for (const n of record.spec.nodes) {
      const rec = record.nodes[n.id];
      if (!rec || rec.state === 'pending' || rec.state === 'awaiting_human') return n.id;
    }
    return undefined;
  }

  private async _executeNode(
    node: NodeSpec,
    ctx: NodeContext,
    timeoutMs: number | undefined,
    attemptSignal: { aborted: boolean },
    inflight: Set<Promise<unknown>>,
    /** Stops the attempt's own work; true when it was asked to stop, so it can be waited for. */
    stop: () => boolean,
    /** What the attempt spent, when it ends only after the kernel stopped waiting for it. */
    onLateCost: (costUsd: number) => void,
  ): Promise<NodeResult> {
    const executor = this.executors[node.kind];
    if (!executor) {
      return { ok: false, error: `no executor registered for node kind '${node.kind}'` };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopping = false;
    const timeout =
      timeoutMs === undefined
        ? undefined
        : new Promise<undefined>((resolve) => {
            timer = setTimeout(
              () => {
                // Aborts this attempt only. A timeout is a node failure — it still gets
                // its retries and still honours `onFailure` — whereas cancelling the run
                // is a separate, user-initiated thing. Conflating the two made a hung
                // node report the whole run as `cancelled`.
                attemptSignal.aborted = true;
                // Stop the attempt's own work where it published a way to: a
                // timed-out agent turn kept running beside its retry, in the same
                // tree, and kept spending.
                try {
                  stopping = stop();
                } catch {
                  // Best-effort, as for cancel.
                }
                resolve(undefined);
              },
              Math.min(timeoutMs, MAX_TIMER_MS),
            );
            if (typeof timer.unref === 'function') timer.unref();
          });
    // The executor promise is tracked, not just raced. A timeout abandons the
    // wait, not the work — the executor keeps running and can still write — so
    // the run has to know it is out there before it calls anything verified.
    const running = Promise.resolve()
      .then(() => executor(node, ctx))
      .catch((err) => ({ ok: false, error: (err as Error).message }) as NodeResult)
      .finally(() => inflight.delete(running));
    inflight.add(running);

    let settled: NodeResult | undefined;
    try {
      settled = timeout ? await Promise.race([running, timeout]) : await running;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (settled) return settled;
    // Timed out. What the attempt spent is known only once it has stopped: waited for briefly,
    // so its retry's budget and a run that ends here count it, and taken whenever it comes after that.
    const stopped = stopping ? await settledWithin(running, QUIESCE_GRACE_MS) : undefined;
    if (!stopped) void running.then((late) => late.costUsd && onLateCost(late.costUsd));
    return {
      ok: false,
      error: `node timed out after ${timeoutMs}ms`,
      ...(stopped?.costUsd === undefined ? {} : { costUsd: stopped.costUsd }),
    };
  }

  /** Add to the run's cost what an attempt spent whose result is not absorbed. */
  private _addCost(txn: RunTxn, costUsd: number): void {
    if (!(costUsd > 0) || isTerminalRunState(txn.record.state)) return;
    txn.apply((draft) => {
      draft.costUsd = (draft.costUsd ?? 0) + costUsd;
      draft.updatedAt = new Date().toISOString();
    });
  }

  /**
   * Wait for abandoned attempts to stop, so a terminal verdict describes a tree
   * nobody is still writing to.
   *
   * A timed-out node is not killed — JS gives us no way to — so a run used to
   * stamp `completed / verified`, then have the abandoned attempt write to the
   * workspace afterwards. The evidence was accurate at the moment it was taken
   * and wrong seconds later, with nothing recording that.
   */
  private async _awaitQuiescence(handle: RunHandle, graceMs: number): Promise<boolean> {
    if (handle.inflight.size === 0) return true;
    return (await settledWithin(Promise.allSettled([...handle.inflight]), graceMs)) !== undefined;
  }

  private async _run(handle: RunHandle): Promise<RunRecord> {
    const txn = handle.txn;
    const maxVisits = txn.record.spec.maxNodeVisits ?? DEFAULT_MAX_NODE_VISITS;
    this._setRunState(handle, 'running');
    if (await this._endedAtNode(handle)) return txn.record;

    let cursor = this._resumePoint(txn.record);

    while (cursor) {
      // Losing the run outranks everything else: this owner may not write, so
      // there is nothing left for it to do but stop.
      if (txn.finished) return txn.record;
      if (handle.signal.aborted) {
        this._setRunState(handle, 'cancelled');
        return txn.record;
      }

      const nodeId: string = cursor;
      const spec = this._nodeSpec(txn.record, nodeId);
      if (!spec || !txn.record.nodes[nodeId]) {
        this._setRunState(handle, 'failed', `unknown node '${nodeId}'`);
        return txn.record;
      }
      // The run's spend cap, before the next node can add to it. A verifier
      // still runs: judging the tree costs only its fix rounds, and a run out of
      // money should still say what state it left.
      const cap = txn.record.spec.maxBudgetUsd;
      if (cap !== undefined && (txn.record.costUsd ?? 0) >= cap && spec.kind !== 'verifier') {
        this._setRunState(
          handle,
          'failed',
          `the run's budget is spent: $${(txn.record.costUsd ?? 0).toFixed(2)} of $${cap.toFixed(2)} (maxBudgetUsd), before node '${nodeId}'`,
        );
        return txn.record;
      }

      // The visit counter is part of the loop bound, so it is committed like any
      // other state rather than incremented on a record nobody agreed to.
      if (
        !txn.apply((draft) => {
          const node = draft.nodes[nodeId];
          if (node) node.visits = (node.visits ?? 0) + 1;
          draft.updatedAt = new Date().toISOString();
        })
      ) {
        return txn.record;
      }
      if (loopVisits(txn.record.nodes[nodeId]) > maxVisits) {
        this._setNodeState(handle, nodeId, 'failed', { error: `visit limit ${maxVisits} exceeded` });
        this._setRunState(handle, 'failed', loopBoundError(nodeId, maxVisits));
        return txn.record;
      }

      if (spec.kind === 'verifier') this._setRunState(handle, 'verifying');

      const result = await this._runWithRetry(handle, spec);
      if (txn.finished) return txn.record;
      handle.steerTakenEntries = [];
      if (handle.steerTaken) {
        const count = handle.steerTaken;
        handle.steerTaken = 0;
        txn.emit({ ts: new Date().toISOString(), type: 'steer_consumed', node: nodeId, count });
      }
      // Back to `running` once the checks are done: `verifying` was only ever
      // set on the way in, and a verifier that sits mid-chain (the solve repair
      // loop puts routers and another implement pass after it) left the record
      // saying `verifying` for the rest of the run. `_finish` stamps the right
      // terminal state either way, but every observer in between read the wrong
      // one. Same shape as the restore in `_park`.
      if (spec.kind === 'verifier' && !handle.signal.aborted && txn.record.state === 'verifying') {
        this._setRunState(handle, 'running');
      }

      // Cancel wins regardless of what the node returned. A runner that never
      // looked at the signal and reported success anyway used to carry the run
      // all the way to `completed` — so "I cancelled it" and "it completed"
      // could both be true, which makes cancellation meaningless.
      if (handle.signal.aborted) {
        this._absorb(handle, nodeId, result);
        this._setNodeState(handle, nodeId, 'cancelled');
        this._setRunState(handle, 'cancelled');
        return txn.record;
      }

      if (result.awaitHuman) {
        const approved = await this._park(handle, nodeId);
        if (txn.finished) return txn.record;
        if (!approved) {
          this._setNodeState(handle, nodeId, 'failed', { error: GATE_REJECTED });
          this._setRunState(handle, handle.signal.aborted ? 'cancelled' : 'failed', GATE_REJECTED);
          return txn.record;
        }
        this._setNodeState(handle, nodeId, 'succeeded');
        cursor = spec.next ?? this._nextInOrder(txn.record, nodeId);
        continue;
      }

      this._absorb(handle, nodeId, result);
      if (txn.finished) return txn.record;

      if (!result.ok) {
        this._setNodeState(handle, nodeId, 'failed', { error: result.error });
        if ((spec.onFailure ?? 'fail') === 'fail') {
          // A verifier whose checks ran and refuted the work stopped the run on a
          // verdict, not on a fault: execution completed, verification failed.
          const verdictStop = spec.kind === 'verifier' && !!result.evidenceId && result.passed === false;
          await this._finish(
            handle,
            `node '${nodeId}' failed: ${result.error ?? 'unknown'}`,
            verdictStop ? 'completed' : undefined,
          );
          return txn.record;
        }
        // `continue` — record it and move on.
      } else {
        this._setNodeState(handle, nodeId, 'succeeded');
        this._handover(txn, spec, result);
      }

      if (spec.kind === 'router') {
        cursor = result.goto ?? spec.default ?? this._nextInOrder(txn.record, nodeId);
        continue;
      }
      cursor = spec.next ?? this._nextInOrder(txn.record, nodeId);
    }

    await this._finish(handle);
    return txn.record;
  }

  private async _runWithRetry(handle: RunHandle, spec: NodeSpec): Promise<NodeResult> {
    const txn = handle.txn;
    const maxAttempts = (spec.retry?.max ?? 0) + 1;
    // Autoloops and goals own their long-lived timeout policy, and each node of a
    // subflow has its own. An explicit node timeout is still honoured, but the
    // kernel's generic 30-minute default must not end a healthy loop, or a child
    // that holds one, merely because it is still running. A fan-out's
    // default is its agents' worst case, one after another.
    const timeoutMs =
      spec.timeoutMs ??
      (spec.kind === 'autoloop' || spec.kind === 'goal' || spec.kind === 'subflow'
        ? undefined
        : spec.kind === 'fanout'
          ? fanoutAgentsBudget(spec.agents, spec.synthesize, spec.agentTimeoutMs)
          : spec.kind === 'map'
            ? mapNodeBudget(spec)
            : spec.kind === 'swarm'
              ? SWARM_NODE_TIMEOUT_MS
              : spec.kind === 'agent'
                ? // An agent that runs as a mode or through a command gets at least that run's time.
                  memberTurnTimeoutMs(spec, this.nodeTimeoutMs)
                : this.nodeTimeoutMs);
    let last: NodeResult = { ok: false, error: 'not attempted' };
    // As before each node: a verifier runs on a spent budget.
    const budgetSpent = (): boolean => {
      const cap = txn.record.spec.maxBudgetUsd;
      return cap !== undefined && (txn.record.costUsd ?? 0) >= cap && spec.kind !== 'verifier';
    };
    const visit = txn.record.nodes[spec.id]?.visits;

    const visitStartedAt = new Date().toISOString();
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (handle.signal.aborted) return { ok: false, error: 'cancelled' };
      // The attempt counter goes in with the state change, so a refused write
      // means the attempt never officially started.
      if (!this._setNodeState(handle, spec.id, 'running', { attempt })) {
        return { ok: false, error: 'the run was taken over by another owner' };
      }

      // A node sees one signal that is the union of "this attempt gave up" and
      // "the whole run was cancelled"; the kernel keeps them apart.
      const attemptSignal = { aborted: false };
      // The steers this attempt took went to its retry; it has no more say in them.
      let requeued = false;
      const takeSteerEntries = (): SteerEntry[] => {
        // An attempt the kernel gave up on would take what is for the next one.
        if (attemptSignal.aborted) return [];
        const taken = handle.steer.splice(0, handle.steer.length);
        handle.steerTaken = (handle.steerTaken ?? 0) + taken.length;
        handle.steerTakenEntries = [...(handle.steerTakenEntries ?? []), ...taken];
        return taken;
      };
      const runForumOf = runForum(txn.record);
      const forum = {
        id: runForumOf.id,
        config: runForumOf.config,
        exposed: runForumOf.exposed,
      };
      const forumSelf =
        spec.kind === 'agent' || spec.kind === 'goal'
          ? memberNameFor(runForumOf, spec.forumName ?? spec.id)
          : runForumOf.agent;
      // Whether the node was tried or visited again since this attempt.
      const wentOn = (): boolean => {
        const node = txn.record.nodes[spec.id];
        return node?.attempts !== attempt || node.visits !== visit;
      };
      // The checkpointed spend a goal's next attempt starts from, and reports itself.
      let inCheckpoint = spec.kind === 'goal' ? unreportedGoalSpend(txn.record.nodes[spec.id]?.data) : 0;
      // What this attempt published to stop it, for its own timeout.
      let attemptHandle: unknown;
      const ctx: NodeContext = {
        runId: txn.guard.runId,
        // A live view of the committed record, so a node holding `ctx` across an
        // await never reads a state the disk refused.
        get record(): RunRecord {
          return txn.record;
        },
        cwd: txn.record.cwd,
        ...(txn.record.parentSession ? { parentSession: txn.record.parentSession } : {}),
        attempt,
        ...(attempt > 1 ? { retrySince: visitStartedAt } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs, deadlineAt: Date.now() + Math.min(timeoutMs, MAX_TIMER_MS) } : {}),
        ...(txn.record.spec.maxBudgetUsd !== undefined
          ? { budgetUsd: Math.max(0, txn.record.spec.maxBudgetUsd - (txn.record.costUsd ?? 0)) }
          : {}),
        manager: this.manager,
        logger: this.logger,
        signal: {
          get aborted(): boolean {
            return handle.signal.aborted || attemptSignal.aborted;
          },
          set aborted(v: boolean) {
            attemptSignal.aborted = v;
          },
        },
        takeSteer: () => takeSteerEntries().map((e) => e.text),
        takeSteerEntries: () => takeSteerEntries(),
        untakeSteer: (texts) => {
          if (requeued) return;
          const taken = handle.steerTakenEntries ?? [];
          // The latest taken entry with each text, put back in the order they were taken.
          const back = new Set<number>();
          for (const text of texts) {
            for (let i = taken.length - 1; i >= 0; i--) {
              if (!back.has(i) && taken[i].text === text) {
                back.add(i);
                break;
              }
            }
          }
          if (back.size === 0) return;
          const returned = taken.filter((_, i) => back.has(i));
          handle.steerTakenEntries = taken.filter((_, i) => !back.has(i));
          handle.steer.unshift(...returned);
          handle.steerTaken = Math.max(0, (handle.steerTaken ?? 0) - returned.length);
        },
        forum: { ...forum, ...(forumSelf ? { self: forumSelf } : {}) },
        forumPost: async (input) => {
          if (txn.finished) return undefined;
          try {
            return (await forumRuntimePost(forum.id, input)).post;
          } catch (err) {
            this.logger.warn?.(
              `[kernel ${txn.guard.runId}/${spec.id}] could not post to the forum: ${(err as Error).message}`,
            );
            return undefined;
          }
        },
        // Fenced like everything else. It used to be the one context method that
        // wrote unguarded, so a superseded owner's node could still append to the
        // log its replacement was reading.
        emit: (event) => {
          txn.emit(event);
        },
        runContract: txn.record.spec.contract,
        setHandle: (h) => {
          attemptHandle = h;
          handle.handles.set(spec.id, h);
        },
        publish: (data) => {
          // An attempt the kernel gave up on must not write over the one after it.
          if (wentOn()) return false;
          const ok = txn.apply((draft) => {
            const node = draft.nodes[spec.id];
            if (node) node.data = data;
            draft.updatedAt = new Date().toISOString();
          });
          if (ok && spec.kind === 'goal') inCheckpoint = unreportedGoalSpend(data);
          return ok;
        },
        secrets: handle.secrets,
        tag: handle.tag,
        setChild: (childRunId) => {
          txn.apply((draft) => {
            const node = draft.nodes[spec.id];
            if (node) node.childRunId = childRunId;
            draft.updatedAt = new Date().toISOString();
          });
        },
      };

      last = await this._executeNode(
        spec,
        ctx,
        timeoutMs,
        attemptSignal,
        handle.inflight,
        () => {
          const abort = (attemptHandle as { abort?: () => void } | undefined)?.abort;
          abort?.call(attemptHandle);
          return !!abort;
        },
        (costUsd) => {
          this._addCost(txn, wentOn() ? costUsd - inCheckpoint : costUsd);
        },
      );
      if (last.ok || handle.signal.aborted) return last;

      if (attempt < maxAttempts) {
        // Only the last attempt's result is absorbed: what this one spent is added here, before the
        // next one is given what is left of the cap.
        this._addCost(txn, last.costUsd ?? 0);
        last = { ...last, costUsd: undefined };
        if (budgetSpent()) return last;
        // A retry's new sessions know nothing of the steers this attempt was given; an agent with a
        // `sessionName` goes on in its session and may see them twice. A goal and an autoloop go on
        // where they were, and give back what they did not deliver.
        if (spec.kind !== 'goal' && spec.kind !== 'autoloop') {
          requeued = true;
          handle.steer.unshift(...(handle.steerTakenEntries ?? []));
          handle.steerTakenEntries = [];
          handle.steerTaken = 0;
        }
        const backoff = (spec.retry?.backoffMs ?? 1000) * attempt;
        this.logger.warn?.(
          `[kernel] ${txn.guard.runId}/${spec.id} attempt ${attempt}/${maxAttempts} failed: ${last.error} — retrying in ${backoff}ms`,
        );
        await sleep(backoff, handle.signal);
        // An abandoned attempt may have reported its spend meanwhile.
        if (budgetSpent()) return last;
      }
    }
    return last;
  }

  private async _park(handle: RunHandle, nodeId: string): Promise<boolean> {
    // If either write is refused the run is no longer ours, and parking on a
    // gate we can never record the answer to would hang the executor forever.
    if (!this._setNodeState(handle, nodeId, 'awaiting_human')) return false;
    if (!this._setRunState(handle, 'awaiting_human')) return false;
    const runId = handle.txn.guard.runId;
    const preset = this._presetGates.get(runId);
    if (preset) this._presetGates.delete(runId);
    const answer =
      preset && preset.nodeId === nodeId
        ? { approved: preset.approved, comment: preset.comment }
        : await new Promise<{ approved: boolean; comment?: string }>((resolve) => {
            handle.gate = { resolve: (approved, comment) => resolve({ approved, comment }) };
          });
    handle.gate = undefined;
    // A cancel answers the gate too; it is not the user's answer.
    if (!handle.signal.aborted) {
      this._recordGateAnswer(handle, nodeId, answer.approved, answer.comment);
      this._setRunState(handle, 'running');
    }
    return answer.approved;
  }

  /**
   * The user's answer at a gate, on the run's forum: `DONE: approved` or
   * `FAIL: rejected`, answering the gate's ASK, with the comment as its body.
   * The comment is also queued as a steer, so the next agent hears it whether
   * or not the run's agents are on the forum. The decision itself is the
   * gate's resolution, never this post.
   */
  private _recordGateAnswer(handle: RunHandle, nodeId: string, approved: boolean, comment: string | undefined): void {
    const txn = handle.txn;
    if (txn.finished) return;
    const runId = txn.guard.runId;
    const forum = runForum(txn.record);
    const said = comment?.trim() ? comment : undefined;
    let postId: string | undefined;
    try {
      const ask = gateAsk(forum.id, runId, nodeId);
      postId = forumRuntimeAppend(forum.id, {
        from: 'user',
        title: approved ? 'DONE: approved' : 'FAIL: rejected',
        body: said ?? '',
        ...(ask ? { re: [ask.id] } : {}),
        data: { gate: nodeId, runId, approved },
      }).post.id;
    } catch (err) {
      this.logger.warn?.(`[kernel ${runId}] could not post the answer at gate '${nodeId}': ${(err as Error).message}`);
    }
    if (!said) return;
    handle.steer.push({ text: said, ...(postId ? { postId } : {}) });
    txn.emit({
      ts: new Date().toISOString(),
      type: 'steer',
      node: nodeId,
      text: said,
      ...(postId ? { postId } : {}),
    });
  }

  /**
   * An agent or goal node's output, handed over on the run's forum as
   * `DONE: <member> output` once the node has succeeded: the record the rest of
   * the forum reads. A later node that names it in `inputs` reads the output from
   * the run directory, not from the post. A fan-out's goal agent (a run bound to the
   * forum under one agent name) is handed over by its fan-out, when that ends.
   */
  private _handover(txn: RunTxn, spec: NodeSpec, result: NodeResult): void {
    if (txn.finished || (spec.kind !== 'agent' && spec.kind !== 'goal') || !result.output?.trim()) return;
    const forum = runForum(txn.record);
    if (forum.agent) return;
    const runId = txn.guard.runId;
    postHandover(
      forum.id,
      {
        member: memberNameFor(forum, spec.forumName ?? spec.id),
        runId,
        node: spec.id,
        visit: txn.record.nodes[spec.id]?.visits ?? 1,
        // The whole output is a file of its own only past the record's preview.
        ...(result.output.length > OUTPUT_PREVIEW_CHARS ? { path: nodeOutputPath(runId, spec.id) } : {}),
        text: result.output,
      },
      this.logger,
    );
  }

  /**
   * Node kinds that can move the workspace; routers and gates cannot.
   * `sideEffectSeq` counts them, and `_verdictWentStale` uses "nothing ran
   * since" as a git-free early exit — so a kind missing here lets a verdict
   * stand over a tree it no longer describes.
   * `ultraapp_synth` writes an entire codebase and `ultraapp_deploy` writes
   * local build artifacts; the built-in template happens not to place either
   * after a verdict, but nothing stops a composed workflow from doing so.
   */
  private static readonly SIDE_EFFECT_KINDS: readonly NodeKind[] = [
    'agent',
    'fanout',
    'council',
    'subflow',
    'autoloop',
    'goal',
    'map',
    'swarm',
    'ultraapp_synth',
    'ultraapp_deploy',
  ];

  /**
   * Fold a node's result into the run — output, artifacts, cost, votes, verdict
   * — as one committed change.
   *
   * Every one of these used to be assigned straight onto the live record, with
   * only the events fenced. A superseded owner therefore returned a record
   * carrying an output, a cost and a passing verdict that the disk had refused.
   */
  private _absorb(handle: RunHandle, nodeId: string, result: NodeResult): boolean {
    const txn = handle.txn;
    const ts = new Date().toISOString();
    const kind = txn.record.nodes[nodeId]?.kind;
    const events: KernelEvent[] = [];
    const artifacts: NonNullable<CommitBatch['artifacts']> = [];

    // The record keeps a preview so checkpoints stay small; the full text goes
    // to the node's artifact directory, because for some nodes the text *is*
    // the deliverable and a silent 4 kB cut would lose it. The artifact is
    // written inside the same commit as the record that references it, so a
    // refused write leaves neither behind.
    let preview: string | undefined;
    let outputArtifact: string | undefined;
    if (result.output !== undefined) {
      if (result.output.length > OUTPUT_PREVIEW_CHARS) {
        outputArtifact = nodeArtifactPath(txn.guard.runId, nodeId, 'output.txt');
        artifacts.push({ nodeId, name: 'output.txt', body: result.output });
        // The path as it exists, not as the id was spelled: `nodeArtifactPath`
        // sanitises the node id, so a node called `build (web)` writes to
        // `build__web_/output.txt` and the raw interpolation pointed at nothing.
        preview = result.output.slice(0, OUTPUT_PREVIEW_CHARS) + `\n…[truncated — full text in ${outputArtifact}]`;
      } else {
        preview = result.output;
      }
      events.push({ ts, type: 'node_output', node: nodeId, text: preview });
    }
    if (result.evidenceId) {
      events.push({
        ts,
        type: 'evidence',
        node: nodeId,
        evidenceId: result.evidenceId,
        passed: Boolean(result.passed),
      });
    }

    return txn.apply(
      (draft) => {
        const node = draft.nodes[nodeId];
        if (!node) return;
        if (kind && RunKernel.SIDE_EFFECT_KINDS.includes(kind)) {
          draft.sideEffectSeq = (draft.sideEffectSeq ?? 0) + 1;
        }
        if (preview !== undefined) node.output = preview;
        // Merged, not replaced. A node that both spills a long output and
        // returns its own artifacts had the spill dropped from the index by the
        // second assignment, while the file itself landed in the same commit.
        if (outputArtifact || result.artifacts?.length) {
          node.artifacts = [
            ...new Set([
              ...(node.artifacts ?? []),
              ...(outputArtifact ? [outputArtifact] : []),
              ...(result.artifacts ?? []),
            ]),
          ];
        }
        if (result.data !== undefined) node.data = result.data;
        // Each visit's own: a revisit that produced none must not leave the last
        // visit's answer for a router or a map to read.
        if (result.structured !== undefined) node.structured = result.structured;
        else delete node.structured;
        if (result.childRunId) node.childRunId = result.childRunId;
        if (typeof result.costUsd === 'number') draft.costUsd = (draft.costUsd ?? 0) + result.costUsd;
        if (result.consensusVotes?.length) {
          draft.consensusVotes = [...(draft.consensusVotes ?? []), ...result.consensusVotes];
        }
        if (result.evidenceId) {
          node.evidenceId = result.evidenceId;
          draft.evidenceId = result.evidenceId;
          draft.outcome = result.passed ? 'verified' : 'refuted';
          const declared = draft.spec.nodes.find((n) => n.id === nodeId);
          if (declared?.kind === 'verifier' && declared.contract === 'run') {
            draft.runContractVerdict = { node: nodeId, evidenceId: result.evidenceId, passed: !!result.passed };
          }
          draft.outcomeReason = undefined;
          draft.verdict = {
            node: nodeId,
            evidenceId: result.evidenceId,
            treeFingerprint: result.treeFingerprint,
            fingerprintCwd: result.fingerprintCwd,
            sideEffectSeq: draft.sideEffectSeq ?? 0,
            ...(result.contractHash ? { contractHash: result.contractHash } : {}),
          };
        }
        draft.updatedAt = ts;
      },
      events,
      artifacts,
    );
  }

  /**
   * Decide the terminal state. `completed` requires that nothing refuted the run;
   * a run with no contract completes as `unverified`, which says we did not check
   * rather than claiming success.
   */
  private async _finish(
    handle: RunHandle,
    error?: string,
    execution?: NonNullable<RunRecord['execution']>,
  ): Promise<void> {
    const txn = handle.txn;
    let outcome: RunOutcome = txn.record.outcome;
    let downgrade: string | undefined;

    // Nothing may still be writing when a verdict is stamped. An abandoned
    // attempt keeps running after its timeout, so wait briefly for it — and if
    // it will not stop, say so instead of vouching for a tree it may yet change.
    //
    // Only when there is a verdict to protect: a run that was never verified has
    // nothing to lose by ending promptly, and blocking it would make one hung
    // node delay every run that contained it.
    // The declared contract's own last verdict decides when it failed: a later
    // inline verifier's pass overwrote `outcome` and certified a run whose
    // contract was red (a failed run verifier with `onFailure: 'continue'`).
    const declared = txn.record.spec.contract ? txn.record.runContractVerdict : undefined;
    if (outcome === 'verified' && declared && !declared.passed) {
      outcome = 'refuted';
      downgrade =
        `the run's acceptance contract failed (evidence ${declared.evidenceId}, node ${declared.node}); ` +
        `a later verifier's pass does not stand in for it`;
    }
    if (outcome === 'verified' && !(await this._awaitQuiescence(handle, QUIESCE_GRACE_MS))) {
      outcome = 'unverified';
      downgrade =
        `evidence ${txn.record.verdict?.evidenceId ?? '(none)'} passed, but ${handle.inflight.size} abandoned ` +
        `attempt(s) were still running when the run ended — they can still change the tree, so the verdict ` +
        `cannot stand`;
    }
    if (outcome === 'verified') {
      const stale = await this._verdictWentStale(txn.record);
      if (stale) {
        outcome = 'unverified';
        downgrade = stale;
      }
    }
    // A pass of a contract the agent wrote is the agent's own assessment, not a
    // check independent of it: the run says what passed and that it does not
    // know. A failed check of it still refutes the run.
    let selfAssessedPass = false;
    if (outcome === 'verified' && this._verdictSelfAssessed(txn.record)) {
      outcome = 'unverified';
      selfAssessedPass = true;
      downgrade =
        `self-assessed: evidence ${txn.record.verdict?.evidenceId ?? '(none)'} passed, but its contract was ` +
        `written by the agent that wrote this workflow, so nothing independent of it checked the work`;
    }
    if (downgrade) {
      const reason = downgrade;
      txn.apply(
        (draft) => {
          draft.outcome = outcome;
          draft.outcomeReason = reason;
          if (selfAssessedPass) draft.selfAssessed = { ...draft.selfAssessed, passed: true };
        },
        [{ ts: new Date().toISOString(), type: 'log', level: 'warn', message: `[verify] ${reason}` }],
      );
      if (txn.finished) return;
    }

    if (error) {
      this._setRunState(handle, 'failed', error, execution);
      return;
    }
    // From here every node ran: whatever the verdict, execution completed.
    if (outcome === 'refuted') {
      this._setRunState(handle, 'failed', 'acceptance contract was not satisfied', 'completed');
      return;
    }
    const unchecked = this._runContractUnchecked(txn.record);
    if (unchecked) {
      this._setRunState(handle, 'failed', unchecked, 'completed');
      return;
    }
    this._setRunState(handle, 'completed');
  }

  /** Whether the verdict in force came from a contract an agent wrote (`RunRecord.selfAssessed`). */
  private _verdictSelfAssessed(record: RunRecord): boolean {
    const own = record.selfAssessed;
    const node = record.verdict?.node;
    if (!own || !node) return false;
    if (own.nodes?.includes(node)) return true;
    const declared = record.spec.nodes.find((n) => n.id === node);
    return !!own.run && declared?.kind === 'verifier' && declared.contract === 'run';
  }

  /**
   * Why a run that declares a run-level contract may not complete, or undefined
   * if it may.
   *
   * `prepareSpec` guarantees that a `contract: 'run'` verifier exists, not that
   * control reaches it: a router can route past it, and the run would end with
   * the declared contract never run. Another verifier's pass does not stand in
   * for it — the caller declared this contract. The outcome stays `unverified`,
   * not `refuted`: nothing ran, so nothing failed.
   */
  private _runContractUnchecked(record: RunRecord): string | undefined {
    if (!record.spec.contract) return undefined;
    const ran =
      record.verdict !== undefined &&
      record.spec.nodes.some((n) => {
        const node = record.nodes[n.id];
        return n.kind === 'verifier' && n.contract === 'run' && !!node?.evidenceId && node.state !== 'pending';
      });
    return ran ? undefined : 'the workflow declares an acceptance contract, but the run ended without running it';
  }

  /**
   * Why a passing verdict no longer stands, or undefined if it still does.
   *
   * `prepareSpec` cannot enforce this structurally: a router can send control
   * anywhere, so which node runs last is not a property of the spec. And a
   * "nothing after the verifier" rule would be the wrong rule anyway — what
   * matters is not that a node ran, but that the tree moved. So this measures.
   *
   * The caller drops the outcome to `unverified`, not `refuted`: no check
   * failed. We simply no longer know, and saying so is the whole point of having
   * three outcomes.
   */
  private async _verdictWentStale(record: RunRecord): Promise<string | undefined> {
    if (record.outcome !== 'verified' || !record.verdict) return undefined;

    // Nothing that could touch the workspace ran after the checks, so the
    // verdict still describes the tree. This is the ordinary case, and it must
    // not depend on git: a contract that passed in a plain directory passed.
    if ((record.sideEffectSeq ?? 0) === record.verdict.sideEffectSeq) return undefined;

    // Re-measure the tree the verdict was taken at, which is not always the
    // run's. A `verifier` node may declare its own `cwd` — the ultraapp build
    // node does — and comparing a subdirectory's digest against the project
    // root's is a comparison of two unrelated trees: it downgrades a passing
    // verdict for no reason, or matches by accident and misses a real edit.
    const cwd = record.verdict.fingerprintCwd ?? record.cwd;
    const before = record.verdict.treeFingerprint;
    const after = await treeFingerprint(cwd);
    if (before !== undefined && after !== undefined && before === after) return undefined;

    return before === undefined || after === undefined
      ? `evidence ${record.verdict.evidenceId} passed, but nodes ran afterwards and ${cwd} is not a git repository, so we cannot tell whether it still describes the tree`
      : `evidence ${record.verdict.evidenceId} passed, but the working tree changed afterwards — the verdict describes an earlier state`;
  }
}

/** Run directory for a given run — re-exported so callers need not import the store. */
export { runDir, summarize };
