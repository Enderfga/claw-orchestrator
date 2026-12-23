/**
 * ClaudeAgentDispatcher — wires the v2 runner to real persistent coding
 * sessions managed by SessionManager. The historical class name is retained
 * for compatibility; each Autoloop role may use a different engine.
 *
 * Naming convention:
 *   autoloop-<run_id>-planner
 *   autoloop-<run_id>-coder      (S4)
 *   autoloop-<run_id>-reviewer   (S4)
 *
 * Reply path:
 *   When the user chats, we sendMessage(planner, text) and capture the
 *   Planner's natural-language reply. The reply is *not* a v2 message —
 *   it is emitted as the dispatcher's own 'planner_reply' event, with the
 *   `msg_id` of the message the turn handled, so the `autoloop_chat` plugin
 *   tool can return each caller the reply to its own message. Structured
 *   signals (S3+) will be parsed out of the same reply text and pushed
 *   into the runner queue.
 */

import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { SessionManager } from '../session-manager.js';
import type { Logger } from '../logger.js';
import {
  ENGINE_TYPES,
  engineHasNativeConversation,
  type AgentBinding,
  type CustomEngineConfig,
  type EffortLevel,
  type EngineType,
} from '../types.js';
import { nullLogger } from '../logger.js';
import { spawn } from 'node:child_process';
import { withoutServerCredential } from '../kernel/secrets.js';
import { capturePatch, changedFilesSince } from '../verify/baseline.js';
import { runContract } from '../verify/runner.js';
import { fileBaselineStore } from '../verify/metric.js';
import { chooseCheckEnv } from '../verify/check-env.js';
import { writeEvidence } from '../verify/evidence.js';
import { contractFingerprint, type AcceptanceContract } from '../verify/contract.js';
import { protectedPathsFor, snapshotTests, type TestSnapshot } from '../verify/protected-tests.js';
import { type AnyAutoloopMessage, Msg, type SendTimeoutPayload } from './messages.js';
import {
  DEFAULT_SEND_TIMEOUT_MS,
  LEDGER_SCHEMA_VERSION,
  validateAutoloopTimeoutConfig,
  type AgentDispatcher,
  type AutoloopRoleBinding,
  type AutoloopRoleName,
  type AutoloopState,
  type PushPolicy,
} from './types.js';

import {
  applyPlannerToolCalls,
  parsePlannerReply,
  type PlannerArtifactWrite,
  type PlannerToolEffects,
  type SpawnSubagentsArgs,
} from './planner-tools.js';
import {
  extractClarification,
  extractIterComplete,
  extractLogMessages,
  extractReviewComplete,
  parseAgentReply,
} from './agent-tools.js';
import { sanitizeSecrets } from '../sanitize.js';
import type { AutoloopForumBridge } from './forum-bridge.js';

/**
 * Character budget for the replayed transcript handed to engines without native
 * conversation (see hasNativeConversation). Oldest turns are dropped first, so a
 * long run keeps the recent context instead of growing the prompt forever.
 */
const REPLAY_CHAR_BUDGET = 24_000;

/** Sanitize, then keep ≤500 chars (prefix or tail). Null if empty/disallowed controls remain. */
function handoffExcerpt(text: string, fromEnd: boolean): string | null {
  let t = sanitizeSecrets(text);
  if (t.length > 500) t = fromEnd ? t.slice(-500) : t.slice(0, 500);
  t = t.replace(/\s+/g, ' ').trim();
  if (/[\uD800-\uDBFF]$/.test(t)) t = t.slice(0, -1);
  if (!t || /[\p{Cc}\p{Cf}]/u.test(t)) return null;
  return t;
}

/**
 * Files inside <ledger>/reviewer_sandbox/ that survive `stageReviewSandbox`.
 * Anything not listed is wiped between iters. `reviewer_memory.md` is also
 * frozen-injected into the Reviewer system prompt at session start, so
 * mid-session edits won't be reread until the next reset.
 */
const REVIEWER_SANDBOX_PERSIST = new Set(['reviewer_memory.md', 'reviewer_log.jsonl']);

/**
 * Push-policy keys that callers MUST NOT be able to silence at runtime.
 * Prompt-injection could otherwise let a confused/malicious Planner mute the
 * channels we use to surface phase errors and decision points.
 */
const UNSILENCEABLE_POLICY_KEYS = new Set(['on_phase_error', 'on_decision_needed']);

/** The fixed chat-history entry for accepted chat whose delivery was not confirmed. */
export const NOTICE_TEXT =
  'A message that was being delivered when the run stopped may not have reached the Planner. It was not resent automatically; re-send it if needed.';

/**
 * True for an unconfirmed-chat notice entry with a canonical ISO timestamp.
 * The timestamp is the notice's identity: one obligation may be appended more
 * than once, and readers keep the first entry per timestamp.
 */
export function isUnconfirmedChatNotice(entry: unknown): entry is { who: 'system'; text: string; ts: string } {
  if (!entry || typeof entry !== 'object') return false;
  const e = entry as { who?: unknown; text?: unknown; ts?: unknown };
  if (e.who !== 'system' || e.text !== NOTICE_TEXT || typeof e.ts !== 'string') return false;
  const ms = Date.parse(e.ts);
  return Number.isFinite(ms) && new Date(ms).toISOString() === e.ts;
}

export interface ClaudeAgentDispatcherConfig {
  manager: SessionManager;
  runId: string;
  workspace: string;
  /** Override the default Planner system prompt (default loads from configs/autoloop-planner-prompt.md). */
  plannerPromptPath?: string;
  /** Override Coder/Reviewer prompt paths (defaults walk-up to configs/autoloop-{coder,reviewer}-prompt.md). */
  coderPromptPath?: string;
  reviewerPromptPath?: string;
  /** Planner engine/model (default: claude/opus). */
  plannerEngine?: EngineType;
  plannerModel?: string;
  plannerEffort?: EffortLevel;
  plannerCustomEngine?: CustomEngineConfig;
  /** Coder defaults. Engine/model can be overridden per spawn_subagents call. */
  coderEngine?: EngineType;
  coderModel?: string;
  coderEffort?: EffortLevel;
  coderCustomEngine?: CustomEngineConfig;
  /** Reviewer defaults. Engine/model can be overridden per spawn_subagents call. */
  reviewerEngine?: EngineType;
  reviewerModel?: string;
  reviewerEffort?: EffortLevel;
  reviewerCustomEngine?: CustomEngineConfig;
  /** Per-message wall-clock cap. Default 10 min. */
  sendTimeoutMs?: number;
  /** Internal failure-atomic resume marker; never accepted from an agent. */
  suppressFailedStartAudit?: boolean;
  /**
   * Optional acceptance contract. When present the Reviewer's `advance` is no
   * longer sufficient on its own: the contract runs against the workspace and a
   * red result downgrades the verdict to `hold`.
   *
   * Supplied by the caller at autoloop start — never parsed out of Planner or
   * Reviewer output, which would put the agents back in charge of their own
   * grading.
   */
  contract?: AcceptanceContract;
  logger?: Logger;
  /**
   * Auto-compact thresholds (percent of context window). When the agent's
   * `contextPercent` (from getStats) climbs above its threshold after a
   * turn, the dispatcher dispatches `/compact <agent-specific summary>` to
   * that agent. Defaults: Planner 80%, Coder 70%, Reviewer 70%.
   *
   * Per the design doc §7: each agent's context is precious; don't let it
   * silently fill until the API rejects.
   */
  compactThresholds?: { planner?: number; coder?: number; reviewer?: number };
  /**
   * Push-policy ref that S3's update_push_policy mutates. Caller (SessionManager)
   * passes its own policy object so changes are visible to the runner.
   */
  pushPolicyRef?: PushPolicy;
  /** Called when Planner emits spawn_subagents. S4 implements; S3 records the intent. */
  onSpawnSubagents?: (args: SpawnSubagentsArgs) => Promise<void>;
  /**
   * Persist a role binding applied by `requestRoleRebind`, so a resumed run
   * starts that role with it. Non-secret: engine, model and effort only.
   */
  onRoleBindingApplied?: (role: AutoloopRoleName, binding: AutoloopRoleBinding) => void;
  /** Roles whose engine/model came from an earlier rebind (restored on resume); see `boundRoles`. */
  boundRoles?: readonly AutoloopRoleName[];
  /**
   * The run's forum (`AutoloopForumBridge`), when the loop runs in a kernel
   * run. Absent: the roles are on no forum and nothing is mirrored.
   */
  forum?: AutoloopForumBridge;
  /** The kernel run that started the role sessions (`SessionConfig.ownerRunId`). Default: `runId`. */
  ownerRunId?: string;
  /** Persist the effective non-secret role selection after a successful spawn. */
  onRoleSelectionChanged?: (selection: {
    coder: { engine: EngineType; model?: string; effort?: EffortLevel };
    reviewer: { engine: EngineType; model?: string; effort?: EffortLevel };
  }) => Promise<void> | void;
}

function resolveConfigByName(filename: string): string {
  const filePath = fileURLToPath(import.meta.url);
  let dir = path.dirname(filePath);
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, 'configs', filename);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.join(path.dirname(filePath), '..', 'configs', filename);
}
const resolveDefaultPlannerPrompt = (): string => resolveConfigByName('autoloop-planner-prompt.md');
const resolveDefaultCoderPrompt = (): string => resolveConfigByName('autoloop-coder-prompt.md');
const resolveDefaultReviewerPrompt = (): string => resolveConfigByName('autoloop-reviewer-prompt.md');

interface SendMessageResult {
  output: string;
  error?: string;
  /** Set when even the recovery retry failed — caller surfaces as phase_error. */
  fatal?: boolean;
  /** Genuine send deadlines pause for an explicit resume instead of retrying. */
  recoverable_timeout?: SendTimeoutPayload;
}

type PendingSendTimeout = Omit<SendTimeoutPayload, 'error'>;

/**
 * Adapter send deadlines use one of these explicit signals. Deliberately do
 * not classify arbitrary messages containing "timeout": configuration errors
 * and other subprocess failures must retain reset-once/retry-once recovery.
 */
function genuineSendTimeoutMessage(error: unknown): string | null {
  const record = error as { name?: unknown; code?: unknown; message?: unknown } | null;
  const message = typeof error === 'string' ? error : typeof record?.message === 'string' ? record.message : '';
  const namedTimeout = record?.name === 'TimeoutError';
  const codedTimeout = record?.code === 'ETIMEDOUT';
  const adapterTimeout = /^Timeout waiting for (?:(?:.+ )?response|.+ turn to complete)$/i.test(message);
  return namedTimeout || codedTimeout || adapterTimeout ? message || 'Agent send timed out' : null;
}

/**
 * How many settled logical dispatches stay cached for dedup. One iteration
 * spends a handful, so this holds many iterations' worth of replay window while
 * keeping the retained diffs bounded.
 */
const MAX_RETAINED_DISPATCHES = 64;

/**
 * Hash only immutable logical routing identity. `msg_id` distinguishes two
 * intentional sends with otherwise identical content; envelope timestamps,
 * wall-clock time, random values, retry attempts, and mutable counters are not
 * inputs, so re-delivery in this or another dispatcher derives the same ID.
 */
function deriveDispatchId(runId: string, env: AnyAutoloopMessage): string {
  const identity = JSON.stringify([runId, env.msg_id, env.iter, env.from, env.to, env.type]);
  return `dispatch_${createHash('sha256').update(identity).digest('hex')}`;
}

/** A rebind waiting for the role's next delivery. */
interface PendingRebind {
  selection: AutoloopRoleSelection;
  /** Same engine: the role's conversation is kept and resumed with the new model. */
  keepConversation: boolean;
}

interface AutoloopRoleSelection extends AgentBinding {
  engine: EngineType;
  /** User-specified model. Undefined means use the role default for Claude, otherwise the engine default. */
  model?: string;
  /** Trusted config supplied at autoloop start/resume; never accepted from Planner output or written to the ledger. */
  customEngine?: CustomEngineConfig;
}

interface DecisionLogEntry {
  ts: string;
  kind:
    | 'terminate'
    | 'reset_agent'
    | 'rebind_requested'
    | 'rebind_applied'
    | 'update_push_policy'
    | 'compact'
    | 'spawn_subagents'
    | 'phase_error'
    | 'send_timeout'
    | 'policy_silence_blocked'
    | 'planner_control_error'
    | 'coder_control_error'
    | 'reviewer_control_error';
  actor: 'planner' | 'runner' | 'dispatcher';
  payload: Record<string, unknown>;
}

const PLANNER_CONTROL_ERROR_HEADER =
  'Planner control error. Requested actions are not confirmed; inspect run artifacts before retrying.';
const PLANNER_CONTROL_PARSE_DETAIL = 'Unrecognized or malformed planner control block';
const PLANNER_CONTROL_GENERIC_DETAIL = 'Planner control rejected';
const PLANNER_CONTROL_DETAIL_LIMIT = 4;
const PLANNER_CONTROL_DETAIL_CHARS = 160;
const PLANNER_CONTROL_DIAGNOSTIC_CHARS = 1024;
/** Block indices listed in a Coder/Reviewer control-error line; the count is always exact. */
const ROLE_CONTROL_BLOCK_LIMIT = 8;

/**
 * Fixed wording for Coder/Reviewer control blocks the parser dropped. Only
 * block indices and counts are included, never the parser's message or block text.
 */
function roleControlErrorLine(role: 'Coder' | 'Reviewer', parseErrors: Array<{ block_index: number }>): string {
  const blocks = parseErrors.slice(0, ROLE_CONTROL_BLOCK_LIMIT).map((e) => `block ${e.block_index}`);
  const omitted = parseErrors.length - blocks.length;
  return (
    `${role} control error: ${parseErrors.length} autoloop control block(s) could not be parsed and were ignored ` +
    `(${blocks.join(', ')}${omitted > 0 ? `, +${omitted} more` : ''}).`
  );
}

/** Batch phase for projection — selected by the dispatcher/handler branch. */
type PlannerControlProjectionOrigin = 'validation' | 'effect' | 'parse';

/**
 * Project parse/handler errors into bounded diagnostic text for chat/audit.
 * Validation origin uses producer-authored safe messages; parse and effect
 * origins stay on fixed generics. Never infers trust from error text, tool
 * prefixes, or forged properties.
 */
function projectPlannerControlErrors(
  errors: Array<{ tool: string; error: string }>,
  origin: PlannerControlProjectionOrigin,
): {
  diagnostic: string;
  details: string[];
  count: number;
  omitted: number;
} {
  const count = errors.length;
  const details: string[] = [];
  for (const entry of errors) {
    if (details.length >= PLANNER_CONTROL_DETAIL_LIMIT) break;
    let detail: string;
    if (origin === 'validation') {
      detail = entry.error;
    } else if (origin === 'parse') {
      detail = PLANNER_CONTROL_PARSE_DETAIL;
    } else {
      detail = PLANNER_CONTROL_GENERIC_DETAIL;
    }
    if (detail.length > PLANNER_CONTROL_DETAIL_CHARS) {
      detail = detail.slice(0, PLANNER_CONTROL_DETAIL_CHARS);
    }
    details.push(detail);
  }
  const omitted = Math.max(0, count - details.length);
  const lines = [PLANNER_CONTROL_ERROR_HEADER];
  for (let i = 0; i < details.length; i++) {
    lines.push(`${i + 1}. ${details[i]}`);
  }
  if (omitted > 0) {
    lines.push(`(${omitted} additional error(s) omitted)`);
  }
  let diagnostic = lines.join('\n');
  if (diagnostic.length > PLANNER_CONTROL_DIAGNOSTIC_CHARS) {
    diagnostic = diagnostic.slice(0, PLANNER_CONTROL_DIAGNOSTIC_CHARS);
  }
  return { diagnostic, details, count, omitted };
}

export class ClaudeAgentDispatcher extends EventEmitter implements AgentDispatcher {
  readonly config: ClaudeAgentDispatcherConfig;
  private logger: Logger;
  private plannerName: string;
  private coderName: string;
  private reviewerName: string;
  /** Set once by shutdown(); a closed dispatcher never restarts or re-sends to a role. */
  private closed = false;
  /** Whether any shutdown purged the persisted sessions (autoloopDelete). */
  private closedWithPurge = false;
  /** Operator rebinds, applied before the role's next delivery. */
  private readonly pendingRebinds = new Map<AutoloopRoleName, PendingRebind>();
  /**
   * Roles an operator rebind has bound, in this process or before a resume.
   * The Planner's `spawn_subagents` engine and model choices no longer apply
   * to them: the operator's binding supersedes the Planner's.
   */
  private readonly boundRoles: Set<AutoloopRoleName>;
  private plannerStarted = false;
  private coderStarted = false;
  private reviewerStarted = false;
  private plannerSystemPrompt: string;
  private coderSystemPrompt: string;
  private reviewerSystemPrompt: string;
  private reviewerSessionPrompt: string | null = null;
  private plannerSelection: AutoloopRoleSelection;
  private coderSelection: AutoloopRoleSelection;
  private reviewerSelection: AutoloopRoleSelection;
  /** Where Reviewer reads from. Created lazily by stageReviewSandbox(). */
  private reviewerSandboxDir: string;
  private ledgerDir: string;
  /**
   * One promise per immutable logical dispatch, so a re-delivered message is
   * coalesced onto the first send instead of spending a second agent turn.
   *
   * Bounded, because what these promises resolve to is not small: a Coder
   * dispatch returns `iter_artifacts` carrying the iteration's entire diff, and
   * a run may legitimately last up to `MAX_AUTOLOOP_HARD_TIMEOUT_MS` (72 h).
   * Retaining every one of those for the run's lifetime grows without limit.
   *
   * Evicting the oldest is safe: the queue consumes each message once, and the
   * only replay path (`restorePausedMessages`) re-queues messages that were
   * parked *before* delivery. Re-delivery therefore happens within a few
   * messages of the original, far inside this window — while an entry still
   * in flight is never evicted, so concurrent duplicates always coalesce.
   */
  private logicalDispatches = new Map<string, Promise<AnyAutoloopMessage[]>>();
  private readonly settledDispatches = new Set<string>();
  /** Roles whose session was stopped without its conversation: the next one starts a new conversation. */
  private readonly newConversation = new Set<AutoloopRoleName>();

  constructor(config: ClaudeAgentDispatcherConfig) {
    super();
    this.config = config;
    this.logger = config.logger ?? nullLogger;
    this.plannerName = `autoloop-${config.runId}-planner`;
    this.coderName = `autoloop-${config.runId}-coder`;
    this.reviewerName = `autoloop-${config.runId}-reviewer`;

    const promptPath = config.plannerPromptPath ?? resolveDefaultPlannerPrompt();
    this.plannerSystemPrompt = fs.readFileSync(promptPath, 'utf-8');
    this.coderSystemPrompt = fs.readFileSync(config.coderPromptPath ?? resolveDefaultCoderPrompt(), 'utf-8');
    this.reviewerSystemPrompt = fs.readFileSync(config.reviewerPromptPath ?? resolveDefaultReviewerPrompt(), 'utf-8');
    this.plannerSelection = {
      engine: config.plannerEngine ?? 'claude',
      model: config.plannerModel,
      effort: config.plannerEffort,
      customEngine: config.plannerCustomEngine,
    };
    this.coderSelection = {
      engine: config.coderEngine ?? 'claude',
      model: config.coderModel,
      effort: config.coderEffort,
      customEngine: config.coderCustomEngine,
    };
    this.reviewerSelection = {
      engine: config.reviewerEngine ?? 'claude',
      model: config.reviewerModel,
      effort: config.reviewerEffort,
      customEngine: config.reviewerCustomEngine,
    };
    this.boundRoles = new Set(config.boundRoles ?? []);
    this.ledgerDir = path.join(config.workspace, 'tasks', config.runId);
    this.reviewerSandboxDir = path.join(this.ledgerDir, 'reviewer_sandbox');
  }

  get sessionNames(): { planner: string; coder: string; reviewer: string } {
    return { planner: this.plannerName, coder: this.coderName, reviewer: this.reviewerName };
  }

  async init(state: AutoloopState): Promise<void> {
    void state;
    await this.ensurePlanner();
  }

  async shutdown(reason: string, opts: { purge?: boolean } = {}): Promise<void> {
    // Set before the sessions are stopped: stopping them interrupts the
    // in-flight turn, and the send recovery path must see the run as closed
    // when that interruption reaches it.
    this.closed = true;
    // Sticky: deleting a run purges and then cancels it, and the cancel shuts
    // the dispatcher down a second time without `purge`.
    this.closedWithPurge ||= !!opts.purge;
    if (!(reason === 'start-failed' && this.config.suppressFailedStartAudit)) {
      this.appendDecisionLog({
        kind: 'terminate',
        actor: reason === 'phase_error_circuit' ? 'runner' : 'planner',
        payload: { reason },
      });
    }
    // Best-effort cleanup. Stopping a non-existent session is a no-op.
    // keepPersisted: true keeps the persistedSessions entry on disk so a
    // later /autoloop/<id>/resume can re-attach the Planner's Claude
    // conversation. Only autoloopDelete passes purge:true (real teardown).
    for (const name of [this.plannerName, this.coderName, this.reviewerName]) {
      try {
        await this.config.manager.stopSession(name, { keepPersisted: !opts.purge });
      } catch (err) {
        this.logger.warn?.(`[autoloop] failed to stop ${name}: ${(err as Error).message}`);
      }
    }
    this.config.forum?.leaveAll();
  }

  async deliver(env: AnyAutoloopMessage): Promise<AnyAutoloopMessage[]> {
    const dispatchId = deriveDispatchId(this.config.runId, env);
    const existing = this.logicalDispatches.get(dispatchId);
    if (existing) return await existing;

    const pending = this.deliverOnce(env, dispatchId);
    this.logicalDispatches.set(dispatchId, pending);
    // Mark settled before trimming so eviction can tell an in-flight dispatch
    // from a finished one. A rejection settles too; `deliver` still rethrows it
    // to this caller, and the entry is only a dedup record afterwards.
    void pending.then(
      () => this.settledDispatches.add(dispatchId),
      () => this.settledDispatches.add(dispatchId),
    );
    try {
      return await pending;
    } finally {
      this.trimLogicalDispatches();
    }
  }

  /** Drop the oldest settled dispatches once the retained set exceeds its cap. */
  private trimLogicalDispatches(): void {
    if (this.logicalDispatches.size <= MAX_RETAINED_DISPATCHES) return;
    for (const id of this.logicalDispatches.keys()) {
      if (this.logicalDispatches.size <= MAX_RETAINED_DISPATCHES) break;
      if (!this.settledDispatches.has(id)) continue; // still in flight — must stay
      this.logicalDispatches.delete(id);
      this.settledDispatches.delete(id);
    }
  }

  /** Current per-agent deadline, including the backward-compatible default. */
  get effectiveSendTimeoutMs(): number {
    return this.config.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  }

  /**
   * Apply an already-authorized timeout migration. This seam intentionally has
   * no decrease mode: even an internal caller must supply a valid strict
   * increase, while SessionManager owns persistence and dispatch matching.
   */
  increaseSendTimeoutMs(next: number): void {
    validateAutoloopTimeoutConfig({ sendTimeoutMs: next });
    const current = this.effectiveSendTimeoutMs;
    if (next <= current) {
      throw new Error(`sendTimeoutMs must be strictly greater than the current effective value ${current}`);
    }
    this.config.sendTimeoutMs = next;
  }

  private async deliverOnce(env: AnyAutoloopMessage, dispatchId: string): Promise<AnyAutoloopMessage[]> {
    // Deliveries run one at a time, so the role has no turn in flight here.
    // Checked synchronously, so a delivery with nothing pending keeps its timing.
    if ((env.to === 'planner' || env.to === 'coder' || env.to === 'reviewer') && this.pendingRebinds.has(env.to)) {
      await this.applyPendingRebind(env.to);
    }
    switch (env.to) {
      case 'planner':
        return await this.deliverToPlanner(env, dispatchId);
      case 'coder':
        return await this.deliverToCoder(env, dispatchId);
      case 'reviewer':
        return await this.deliverToReviewer(env, dispatchId);
      default:
        throw new Error(`[autoloop] unexpected dispatcher target: ${env.to}`);
    }
  }

  private selectionOf(role: AutoloopRoleName): AutoloopRoleSelection {
    return role === 'planner' ? this.plannerSelection : role === 'coder' ? this.coderSelection : this.reviewerSelection;
  }

  private sessionNameOf(role: AutoloopRoleName): string {
    return role === 'planner' ? this.plannerName : role === 'coder' ? this.coderName : this.reviewerName;
  }

  /**
   * Change a role's engine, model or effort for the rest of the run. Nothing
   * happens to a turn in progress: the change is applied before the role's
   * next delivery, which stops its session and starts one with the new
   * binding. On the same engine the role's conversation is resumed with the
   * new model; on another engine the role starts a new conversation, which for
   * the Planner requires `force` because it discards the chat with the user.
   * A later request for the same role replaces one that has not applied yet.
   */
  requestRoleRebind(
    role: AutoloopRoleName,
    target: { engine?: EngineType; model?: string; effort?: EffortLevel },
    opts: { force?: boolean } = {},
  ): { binding: AutoloopRoleBinding; keepConversation: boolean } {
    if (this.closed) throw new Error('Autoloop run has stopped');
    const label = role[0].toUpperCase() + role.slice(1);
    const applied = this.selectionOf(role);
    // Naming the engine the role runs now starts from what it runs, so
    // `{ engine }` alone can take a role back from a pending engine change.
    const current =
      target.engine !== undefined && target.engine === applied.engine
        ? applied
        : (this.pendingRebinds.get(role)?.selection ?? applied);
    const engine = target.engine ?? current.engine;
    if (engine === 'custom' || current.engine === 'custom') {
      throw new Error(`${label} rebind does not support custom engines`);
    }
    const sameEngine = engine === current.engine;
    const next: AutoloopRoleSelection = {
      engine,
      model: target.model !== undefined ? target.model : sameEngine ? current.model : undefined,
      effort: target.effort !== undefined ? target.effort : current.effort,
    };
    this.validateSelection(role, next);
    if (
      next.engine === applied.engine &&
      this.roleModel(role, next) === this.roleModel(role, applied) &&
      next.effort === applied.effort
    ) {
      // Back to what the role already runs: withdraw a pending change, if any.
      if (!this.pendingRebinds.delete(role)) {
        throw new Error(`${label} is already bound to that engine, model and effort`);
      }
      const binding: AutoloopRoleBinding = { engine: applied.engine, model: applied.model, effort: applied.effort };
      this.appendDecisionLog({
        kind: 'rebind_requested',
        actor: 'dispatcher',
        payload: { agent: role, ...binding, model: this.roleModel(role, applied), withdrawn: true },
      });
      return { binding, keepConversation: true };
    }
    const keepConversation = next.engine === applied.engine;
    if (role === 'planner' && !keepConversation && !opts.force) {
      throw new Error(
        'Changing the Planner engine starts a new Planner conversation and discards the chat with the user; pass force: true',
      );
    }
    this.pendingRebinds.set(role, { selection: next, keepConversation });
    const binding: AutoloopRoleBinding = { engine: next.engine, model: next.model, effort: next.effort };
    this.appendDecisionLog({
      kind: 'rebind_requested',
      actor: 'dispatcher',
      payload: { agent: role, ...binding, model: this.roleModel(role, next), keep_conversation: keepConversation },
    });
    return { binding, keepConversation };
  }

  /** The rebind waiting for a role, if any. */
  pendingRoleRebind(role: AutoloopRoleName): AutoloopRoleBinding | undefined {
    const pending = this.pendingRebinds.get(role);
    return pending
      ? { engine: pending.selection.engine, model: pending.selection.model, effort: pending.selection.effort }
      : undefined;
  }

  /**
   * Apply a role's pending rebind before its next delivery. Stops the role's
   * session (keeping its resume reference when the engine is unchanged) and
   * swaps the selection; the delivery then starts the role with it. If the
   * session cannot be stopped, the rebind stays pending and the delivery fails,
   * so the run never has two sessions for one role.
   */
  private async applyPendingRebind(role: AutoloopRoleName): Promise<void> {
    const pending = this.pendingRebinds.get(role);
    if (!pending || this.closed) return;
    const name = this.sessionNameOf(role);
    if (this.config.manager.hasSession?.(name) ?? true) {
      try {
        await this.config.manager.stopSession(name, pending.keepConversation ? { keepPersisted: true } : {});
      } catch (err) {
        if (this.config.manager.hasSession?.(name) ?? true) throw err;
      }
    }
    this.pendingRebinds.delete(role);
    this.boundRoles.add(role);
    this.config.forum?.leave(role);
    if (!pending.keepConversation) this.newConversation.add(role);
    if (role === 'planner') {
      this.plannerSelection = { ...this.plannerSelection, ...pending.selection };
      this.plannerStarted = false;
    } else if (role === 'coder') {
      this.coderSelection = { ...this.coderSelection, ...pending.selection };
      this.coderStarted = false;
    } else {
      this.reviewerSelection = { ...this.reviewerSelection, ...pending.selection };
      this.reviewerStarted = false;
      this.reviewerSessionPrompt = null;
    }
    const selection = this.selectionOf(role);
    const binding: AutoloopRoleBinding = { engine: selection.engine, model: selection.model, effort: selection.effort };
    this.appendDecisionLog({
      kind: 'rebind_applied',
      actor: 'dispatcher',
      payload: {
        agent: role,
        ...binding,
        model: this.roleModel(role, selection),
        keep_conversation: pending.keepConversation,
      },
    });
    this.config.onRoleBindingApplied?.(role, binding);
  }

  private roleModel(role: AutoloopRoleName, selection: AutoloopRoleSelection): string | undefined {
    if (selection.model !== undefined) return selection.model;
    if (selection.engine !== 'claude') return undefined;
    return role === 'planner' ? 'opus' : 'sonnet';
  }

  private validateSelection(role: AutoloopRoleName, selection: AutoloopRoleSelection): void {
    const label = role[0].toUpperCase() + role.slice(1);
    if (!ENGINE_TYPES.includes(selection.engine)) {
      throw new Error(`${label} engine '${String(selection.engine)}' is not supported`);
    }
    if (selection.engine === 'custom' && !selection.customEngine) {
      throw new Error(`${label} custom engine config is required`);
    }
    if (selection.engine === 'acp') throw new Error(`${label} engine 'acp' is not supported by Autoloop`);
    if (selection.engine === 'a2a') throw new Error(`${label} engine 'a2a' is not supported by Autoloop`);
  }

  /**
   * Stop a session we started during a failed spawn. Returns true only when the
   * session is genuinely gone — the caller uses that to decide whether it may
   * clear the role's `started` flag. Returning false keeps the role marked as
   * started, which is the safe lie: a later engine change is then rejected
   * instead of silently binding the run to a process that never went away.
   */
  private async stopRolledBackSession(name: string): Promise<boolean> {
    try {
      await this.config.manager.stopSession(name);
      return true;
    } catch (stopErr) {
      this.logger.error?.(
        `[autoloop] rollback could not stop ${name}: ${(stopErr as Error).message} — ` +
          `leaving it marked started so a later engine change is rejected rather than silently ignored`,
      );
      this.appendDecisionLog({
        kind: 'phase_error',
        actor: 'dispatcher',
        payload: { agent: name, phase: 'rollback_stop', error: (stopErr as Error).message },
      });
      return false;
    }
  }

  /**
   * Does this engine carry conversation across sends on its own?
   *
   * claude keeps one subprocess alive; codex / codex-app resume a thread; agy
   * resumes a harvested `--conversation <uuid>`. Everything else (gemini,
   * cursor, opencode, and non-persistent custom engines) spawns a FRESH process
   * per send with zero memory of the last turn — for those the dispatcher must
   * replay the transcript in-band, or the role is amnesiac and a chat-driven
   * Planner can never remember the plan it just proposed (let alone whether the
   * user approved it).
   */
  private hasNativeConversation(selection: AutoloopRoleSelection): boolean {
    return engineHasNativeConversation(selection.engine, selection.customEngine);
  }

  // ─── The run forum ──────────────────────────────────────────────────────

  /** A role's session was stopped without its conversation: off the forum, and the next session is new. */
  private forgetRoleSession(role: AutoloopRoleName): void {
    this.config.forum?.leave(role);
    this.newConversation.add(role);
  }

  /**
   * Put a role's session, just started, on the forum. It is briefed with its
   * next message unless its conversation continues one that already had the
   * brief: a session restarted under the same conversation, or a resumed run's
   * role on an engine that resumes its conversation.
   */
  private joinForum(role: AutoloopRoleName): void {
    const forum = this.config.forum;
    if (!forum) return;
    const fresh = this.newConversation.delete(role);
    const continues =
      !fresh && forum.wasMember(role, { acrossRuns: this.hasNativeConversation(this.selectionOf(role)) });
    forum.join(role, this.sessionNameOf(role), {
      brief: !continues,
      cwd: role === 'reviewer' ? this.reviewerSandboxDir : this.config.workspace,
    });
  }

  /** A role's message with what the forum adds for it after it. */
  private withForum(role: AutoloopRoleName, message: string): string {
    return this.config.forum?.turnMessage(role, message) ?? message;
  }

  /**
   * The runner mirrors an envelope just before it hands it over, and the
   * envelope's post is the role's turn: it is on record as that before the turn
   * is built, so the role is not handed it again from the forum. Nothing to wait
   * for (and no tick spent) when no such post is on its way.
   */
  private forumTurnWritten(role: AutoloopRoleName): Promise<unknown> | undefined {
    return this.config.forum?.turnWritten(role);
  }

  /** The role's turn was sent: what the forum added to it is on record as handed over. */
  private forumTurnSent(role: AutoloopRoleName): void {
    this.config.forum?.turnSent(role);
  }

  /** Post a role's reply blocks; the reply the user sees goes without them. */
  private relayReply(role: AutoloopRoleName, reply: string): void {
    try {
      this.config.forum?.relay(role, reply);
    } catch (err) {
      this.logger.warn?.(`[autoloop] ${role} reply blocks not posted: ${(err as Error).message}`);
    }
  }

  private stripForum(text: string): string {
    return this.config.forum?.strip(text) ?? text;
  }

  /**
   * Replayed transcript for engines without native conversation. Capped so a
   * long run can't grow the prompt without bound: we keep the most recent
   * turns within REPLAY_CHAR_BUDGET, oldest dropped first.
   */
  private transcripts: Record<AutoloopRoleName, Array<{ who: 'user' | 'agent'; text: string }>> = {
    planner: [],
    coder: [],
    reviewer: [],
  };

  private recordTurn(role: AutoloopRoleName, who: 'user' | 'agent', text: string): void {
    if (!text) return;
    const log = this.transcripts[role];
    log.push({ who, text });
    let budget = REPLAY_CHAR_BUDGET;
    let keepFrom = log.length;
    for (let i = log.length - 1; i >= 0; i--) {
      budget -= log[i].text.length;
      if (budget < 0) break;
      keepFrom = i;
    }
    if (keepFrom > 0) log.splice(0, keepFrom);
  }

  private renderHistory(role: AutoloopRoleName, selection: AutoloopRoleSelection): string | null {
    if (this.hasNativeConversation(selection)) return null;
    const log = this.transcripts[role];
    if (log.length === 0) return null;
    const lines = log.map((entry) => `<${entry.who}>\n${entry.text}\n</${entry.who}>`);
    return ['<conversation_history>', ...lines, '</conversation_history>'].join('\n');
  }

  private withRoleInstructions(
    role: AutoloopRoleName,
    selection: AutoloopRoleSelection,
    systemPrompt: string,
    message: string,
  ): string {
    if (selection.engine === 'claude') return message;
    const parts = ['<autoloop_role_instructions>', systemPrompt.trim(), '</autoloop_role_instructions>', ''];
    const history = this.renderHistory(role, selection);
    if (history) parts.push(history, '');
    parts.push('<autoloop_message>', message, '</autoloop_message>');
    return parts.join('\n');
  }

  /**
   * Start Coder + Reviewer sessions. Idempotent. Called in response to a
   * Planner spawn_subagents tool (the SessionManager wires this via
   * onSpawnSubagents).
   */
  async spawnSubagents(requested: SpawnSubagentsArgs = {}): Promise<void> {
    // A role an operator has rebound keeps that binding; the Planner's engine
    // and model choices for it are recorded as superseded and not applied.
    const superseded: AutoloopRoleName[] = [];
    const args: SpawnSubagentsArgs = { ...requested };
    for (const role of ['coder', 'reviewer'] as const) {
      if (!this.boundRoles.has(role)) continue;
      if (args[`${role}_engine`] !== undefined || args[`${role}_model`] !== undefined) superseded.push(role);
      delete args[`${role}_engine`];
      delete args[`${role}_model`];
    }
    const nextCoderEngine = args.coder_engine ?? this.coderSelection.engine;
    const nextReviewerEngine = args.reviewer_engine ?? this.reviewerSelection.engine;
    const nextCoder: AutoloopRoleSelection = {
      ...this.coderSelection,
      engine: nextCoderEngine,
      model:
        args.coder_model !== undefined
          ? args.coder_model
          : nextCoderEngine !== this.coderSelection.engine
            ? undefined
            : this.coderSelection.model,
    };
    const nextReviewer: AutoloopRoleSelection = {
      ...this.reviewerSelection,
      engine: nextReviewerEngine,
      model:
        args.reviewer_model !== undefined
          ? args.reviewer_model
          : nextReviewerEngine !== this.reviewerSelection.engine
            ? undefined
            : this.reviewerSelection.model,
    };
    this.validateSelection('coder', nextCoder);
    this.validateSelection('reviewer', nextReviewer);

    const coderChanged =
      nextCoder.engine !== this.coderSelection.engine ||
      this.roleModel('coder', nextCoder) !== this.roleModel('coder', this.coderSelection);
    const reviewerChanged =
      nextReviewer.engine !== this.reviewerSelection.engine ||
      this.roleModel('reviewer', nextReviewer) !== this.roleModel('reviewer', this.reviewerSelection);
    if (this.coderStarted && coderChanged) {
      throw new Error('Cannot change Coder engine or model after its session has started');
    }
    if (this.reviewerStarted && reviewerChanged) {
      throw new Error('Cannot change Reviewer engine or model after its session has started');
    }

    const previousCoder = this.coderSelection;
    const previousReviewer = this.reviewerSelection;
    const coderWasStarted = this.coderStarted;
    const reviewerWasStarted = this.reviewerStarted;
    this.coderSelection = nextCoder;
    this.reviewerSelection = nextReviewer;
    try {
      await this.ensureCoder();
      await this.ensureReviewer();
    } catch (err) {
      // Roll back only what THIS call started. Crucially, `<role>Started` may be
      // cleared only when the stop actually succeeded: SessionManager.startSession
      // returns the EXISTING session for a name that is still live and ignores the
      // new engine/model. So if we lied about the session being gone, the next
      // spawn_subagents would sail past the "engine cannot change after start"
      // guard, silently reuse the old engine's process, and still record the new
      // engine in decisions.jsonl and the registry — the exact divergence that
      // guard exists to prevent.
      if (!coderWasStarted && this.coderStarted) {
        this.coderStarted = !(await this.stopRolledBackSession(this.coderName));
        if (!this.coderStarted) this.forgetRoleSession('coder');
      }
      if (!reviewerWasStarted && this.reviewerStarted) {
        this.reviewerStarted = !(await this.stopRolledBackSession(this.reviewerName));
        if (!this.reviewerStarted) this.forgetRoleSession('reviewer');
      }
      this.coderSelection = previousCoder;
      this.reviewerSelection = previousReviewer;
      throw err;
    }
    const effectiveSelection = {
      coder: { engine: nextCoder.engine, model: nextCoder.model, effort: nextCoder.effort },
      reviewer: { engine: nextReviewer.engine, model: nextReviewer.model, effort: nextReviewer.effort },
    };
    this.appendDecisionLog({
      kind: 'spawn_subagents',
      actor: 'planner',
      payload: {
        coder_engine: nextCoder.engine,
        coder_model: this.roleModel('coder', nextCoder),
        coder_effort: nextCoder.effort,
        reviewer_engine: nextReviewer.engine,
        reviewer_model: this.roleModel('reviewer', nextReviewer),
        reviewer_effort: nextReviewer.effort,
        ...(superseded.length > 0 ? { superseded_by_rebind: superseded } : {}),
      },
    });
    await this.config.onRoleSelectionChanged?.(effectiveSelection);
  }

  /**
   * Start only Reviewer so a committed Coder iteration can be reviewed after
   * owner loss. Does not start, send to, or resume Coder. Ordinary
   * `spawnSubagents` still starts both roles.
   */
  async ensureReviewerForCommittedRecovery(): Promise<void> {
    await this.ensureReviewer();
    await this.config.onRoleSelectionChanged?.({
      coder: {
        engine: this.coderSelection.engine,
        model: this.coderSelection.model,
        effort: this.coderSelection.effort,
      },
      reviewer: {
        engine: this.reviewerSelection.engine,
        model: this.reviewerSelection.model,
        effort: this.reviewerSelection.effort,
      },
    });
  }

  /**
   * Reset a single subagent — stop its session, clear the started flag, and
   * (optionally) eagerly start a fresh one. The session-level system prompt is
   * the same; persistent state lives in `<ledger>/{coder,reviewer}_memory.md`
   * which the agent reads on its first turn after reset.
   *
   * Refuses to reset Planner without `force: true` — Planner reset throws away
   * the user-conversation context and must be a deliberate action.
   */
  async resetAgent(
    agent: 'planner' | 'coder' | 'reviewer',
    opts: { force?: boolean; eagerRestart?: boolean } = {},
  ): Promise<void> {
    if (agent === 'planner' && !opts.force) {
      throw new Error('Refusing to reset Planner without force=true (would discard chat context)');
    }
    const name = agent === 'planner' ? this.plannerName : agent === 'coder' ? this.coderName : this.reviewerName;
    this.appendDecisionLog({
      kind: 'reset_agent',
      actor: 'dispatcher',
      payload: { agent, force: !!opts.force, eagerRestart: !!opts.eagerRestart },
    });
    try {
      await this.config.manager.stopSession(name);
    } catch (err) {
      this.logger.warn?.(`[autoloop] resetAgent stop failed for ${name}: ${(err as Error).message}`);
      if (this.config.manager.hasSession?.(name) ?? true) throw err;
    }
    if (agent === 'planner') this.plannerStarted = false;
    if (agent === 'coder') this.coderStarted = false;
    if (agent === 'reviewer') {
      this.reviewerStarted = false;
      this.reviewerSessionPrompt = null;
    }
    // Stopped without keeping its conversation: the next session is new.
    this.forgetRoleSession(agent);
    if (opts.eagerRestart && !this.closed) {
      if (agent === 'planner') await this.ensurePlanner();
      else if (agent === 'coder') await this.ensureCoder();
      else await this.ensureReviewer();
    }
  }

  private pendingSendTimeout(env: AnyAutoloopMessage, agent: AutoloopRoleName, dispatchId: string): PendingSendTimeout {
    return {
      status: 'awaiting_resume',
      dispatch_id: dispatchId,
      agent,
      message_id: env.msg_id,
      message_type: env.type,
      iter: env.iter,
      timeout_ms: this.config.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS,
    };
  }

  private recoverableSendTimeout(pending: PendingSendTimeout, error: string): SendMessageResult {
    const timeout: SendTimeoutPayload = { ...pending, error };
    this.appendDecisionLog({
      kind: 'send_timeout',
      actor: 'dispatcher',
      payload: { ...timeout },
    });
    return { output: '', error, recoverable_timeout: timeout };
  }

  /** One physical send attempt with strict timeout classification. */
  private async sendAttempt(name: string, promptText: string, pending: PendingSendTimeout): Promise<SendMessageResult> {
    // While this turn is in flight, a post for the role is handed to it now.
    const endTurn = this.config.forum?.beginTurn(pending.agent);
    try {
      const result = (await this.config.manager.sendMessage(name, promptText, {
        timeout: this.config.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS,
        parentRunId: this.config.runId,
      })) as SendMessageResult;
      const timeoutMessage = result.error ? genuineSendTimeoutMessage(result.error) : null;
      return timeoutMessage ? this.recoverableSendTimeout(pending, timeoutMessage) : result;
    } catch (err) {
      const timeoutMessage = genuineSendTimeoutMessage(err);
      if (timeoutMessage) return this.recoverableSendTimeout(pending, timeoutMessage);
      throw err;
    } finally {
      endTurn?.();
    }
  }

  /**
   * Wrap a subagent send. Genuine timeouts are never retried because the first
   * turn may still finish with side effects. Other throws/error results retain
   * the established reset-once/retry-once subprocess recovery path.
   */
  private async sendWithRecovery(
    agent: 'coder' | 'reviewer',
    name: string,
    promptText: string,
    pending: PendingSendTimeout,
  ): Promise<SendMessageResult> {
    try {
      const result = await this.sendAttempt(name, promptText, pending);
      if (result.recoverable_timeout || !result.error) return result;
      throw new Error(result.error);
    } catch (err) {
      // A turn interrupted because the run was cancelled or stopped is not a
      // subprocess failure: resetting would start the role again after its
      // session was stopped, and retrying would re-send work the run gave up.
      if (this.closed) return { output: '', error: (err as Error).message, fatal: true };
      this.logger.warn?.(`[autoloop] ${agent} send threw, attempting reset+retry: ${(err as Error).message}`);
      try {
        await this.resetAgent(agent, { eagerRestart: true });
      } catch (resetError) {
        this.logger.error?.(`[autoloop] ${agent} reset failed after send error: ${(resetError as Error).message}`);
        return { output: '', error: (resetError as Error).message, fatal: true };
      }
      // Let the freshly-restarted subprocess settle before retrying — an
      // immediate retry routinely hits the same transient failure (e.g. the
      // old socket still in TIME_WAIT → ECONNREFUSED). Small jitter avoids
      // lockstep retries across concurrent runs.
      await new Promise((r) => setTimeout(r, 500 + Math.floor(Math.random() * 250)));
      if (this.closed) return { output: '', error: (err as Error).message, fatal: true };
      try {
        const result = await this.sendAttempt(name, promptText, pending);
        if (result.recoverable_timeout || !result.error) return result;
        throw new Error(result.error);
      } catch (err2) {
        this.logger.error?.(`[autoloop] ${agent} second attempt failed after reset: ${(err2 as Error).message}`);
        return { output: '', error: (err2 as Error).message, fatal: true };
      }
    }
  }

  /**
   * Append a structured audit row to `<ledger>/decisions.jsonl`. Best-effort:
   * any I/O failure is logged but never thrown. Captures terminate, reset,
   * push-policy mutations, compact triggers, subagent spawns, phase-error
   * passes, and policy-silence attempts that we rejected.
   */
  private appendDecisionLog(entry: Omit<DecisionLogEntry, 'ts'>): void {
    try {
      fs.mkdirSync(this.ledgerDir, { recursive: true });
      const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n';
      fs.appendFileSync(path.join(this.ledgerDir, 'decisions.jsonl'), line);
    } catch (err) {
      this.logger.warn?.(`[autoloop] decisions.jsonl append failed: ${(err as Error).message}`);
    }
  }

  /**
   * Append a role's `coder_log` / `reviewer_log` entries, one JSONL row each.
   * The prompts route these through the tool rather than a file write (the
   * Coder may not touch `tasks/`), so this is the only writer. Best-effort.
   */
  private appendRoleLog(file: string, iter: number, messages: string[]): void {
    if (messages.length === 0) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const ts = new Date().toISOString();
      fs.appendFileSync(file, messages.map((message) => JSON.stringify({ ts, iter, message }) + '\n').join(''));
    } catch (err) {
      this.logger.warn?.(`[autoloop] ${path.basename(file)} append failed: ${(err as Error).message}`);
    }
  }

  /**
   * Append a Planner-pane chat entry to <ledger>/chat.jsonl. Used by the
   * dashboard's GET /autoloop/<id>/chat_history endpoint so a browser
   * refresh / cross-process / re-opening a terminated run can replay the
   * conversation instead of starting visibly blank.
   */
  private appendChatEntry(entry: {
    who: 'user' | 'planner' | 'coder' | 'reviewer' | 'system';
    text: string;
    ts: string;
  }): void {
    try {
      fs.mkdirSync(this.ledgerDir, { recursive: true });
      fs.appendFileSync(path.join(this.ledgerDir, 'chat.jsonl'), JSON.stringify(entry) + '\n');
    } catch (err) {
      this.logger.warn?.(`[autoloop] chat.jsonl append failed: ${(err as Error).message}`);
    }
  }

  /**
   * Append the unconfirmed-chat notice with timestamp `ts` and fsync it. A
   * torn last line is isolated with a newline rather than rewritten. Returns
   * false on any I/O failure so the caller keeps its obligation and retries
   * with the same timestamp.
   */
  appendUnconfirmedChatNotice(ts: string): boolean {
    let fd: number | undefined;
    try {
      fs.mkdirSync(this.ledgerDir, { recursive: true });
      fd = fs.openSync(path.join(this.ledgerDir, 'chat.jsonl'), 'a+');
      const size = fs.fstatSync(fd).size;
      let prefix = '';
      if (size > 0) {
        const last = Buffer.alloc(1);
        fs.readSync(fd, last, 0, 1, size - 1);
        if (last[0] !== 0x0a) prefix = '\n';
      }
      const bytes = Buffer.from(prefix + JSON.stringify({ who: 'system', text: NOTICE_TEXT, ts }) + '\n', 'utf8');
      let written = 0;
      while (written < bytes.length) written += fs.writeSync(fd, bytes, written, bytes.length - written);
      fs.fsyncSync(fd);
      return true;
    } catch {
      this.logger.warn?.('[autoloop] unconfirmed-chat notice append failed');
      return false;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // Closing cannot change the outcome reported above.
        }
      }
    }
  }

  // ─── Auto-compact ────────────────────────────────────────────────────────
  //
  // After each agent turn we check getStats().contextPercent. When it crosses
  // the per-agent threshold we send `/compact <hint>` to ask Claude Code to
  // drop chunks of history while preserving what each role needs to keep
  // working. /compact preserves the session id — no reset, no memory-file
  // dance, no reprime — so this is cheap.
  //
  // We track lastCompactAt per agent to avoid re-firing within 30 s in case
  // the immediate post-compact stats haven't refreshed yet.

  private lastCompactAt: Partial<Record<'planner' | 'coder' | 'reviewer', number>> = {};

  private compactSummaryFor(agent: 'planner' | 'coder' | 'reviewer'): string {
    if (agent === 'planner') {
      return [
        'Preserve: current plan.md state and goal.json criteria; what the user has asked',
        "for and approved; what directions have been tried and rejected; the user's style",
        'preferences for this run; iter-by-iter Reviewer verdicts. Drop: verbose tool',
        'output, intermediate file dumps, redundant context.',
      ].join(' ');
    }
    if (agent === 'coder') {
      return [
        'Preserve: codebase familiarity (what files do what), what patches you have already',
        'tried and why they failed, what is currently working, the current plan and goal.',
        'Drop: full file dumps, verbose stack traces, intermediate eval output beyond the',
        'last few iters.',
      ].join(' ');
    }
    return [
      'Preserve: patterns of fakery you have caught (in reviewer_memory.md), recent metric',
      'history, structural rules from goal.json, your accumulating model of what cheating',
      'looks like in this codebase. Drop: full diff dumps from older iters, verbose audit',
      'transcripts beyond the last few iters.',
    ].join(' ');
  }

  private async maybeCompact(agent: 'planner' | 'coder' | 'reviewer', name: string): Promise<void> {
    const cfg = this.config.compactThresholds ?? {};
    const threshold =
      agent === 'planner' ? (cfg.planner ?? 80) : agent === 'coder' ? (cfg.coder ?? 70) : (cfg.reviewer ?? 70);
    let pct: number | undefined;
    try {
      const stats = this.config.manager.getStatus(name).stats;
      pct = stats.contextPercent;
    } catch {
      // Session might be gone (terminate races); silent skip.
      return;
    }
    if (pct == null || pct < threshold) return;
    const last = this.lastCompactAt[agent] ?? 0;
    if (Date.now() - last < 30_000) return;
    this.lastCompactAt[agent] = Date.now();
    this.logger.info?.(
      `[autoloop/${this.config.runId}] ${agent} context ${pct.toFixed(0)}% ≥ ${threshold}% — auto-compact`,
    );
    this.emit('compact', { agent, percent: pct, threshold });
    this.appendDecisionLog({
      kind: 'compact',
      actor: 'dispatcher',
      payload: { agent, percent: pct, threshold },
    });
    try {
      await this.config.manager.compactSession(name, this.compactSummaryFor(agent));
    } catch (err) {
      this.logger.warn?.(`[autoloop/${this.config.runId}] compact ${agent} failed: ${(err as Error).message}`);
    }
  }

  // ─── Planner-specific ────────────────────────────────────────────────────

  private async ensurePlanner(): Promise<void> {
    if (this.plannerStarted && (this.config.manager.hasSession?.(this.plannerName) ?? true)) return;
    this.validateSelection('planner', this.plannerSelection);
    await this.config.manager.startSession({
      name: this.plannerName,
      cwd: this.config.workspace,
      engine: this.plannerSelection.engine,
      model: this.roleModel('planner', this.plannerSelection),
      ...(this.plannerSelection.effort === undefined ? {} : { effort: this.plannerSelection.effort }),
      customEngine: this.plannerSelection.engine === 'custom' ? this.plannerSelection.customEngine : undefined,
      permissionMode: 'manual',
      sandboxMode: 'read-only',
      systemPrompt: this.plannerSystemPrompt,
      // Hard role boundary: Planner must NEVER author content files itself.
      // Its only writes are plan.md / goal.json via the write_plan /
      // write_goal autoloop tools. Disallowing the editing tools here is
      // the load-bearing enforcement — prompt rules alone proved
      // insufficient (the model would happily produce user-requested
      // deliverables directly). Read/Glob/Grep/Bash stay enabled so
      // Planner can still discover, audit, and `git status` the workspace.
      disallowedTools: ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'],
      ownerRunId: this.ownerRunId,
    });
    if (this.closed) await this.stopRoleStartedAfterShutdown(this.plannerName);
    this.plannerStarted = true;
    this.joinForum('planner');
  }

  /** The kernel run the role sessions belong to. */
  private get ownerRunId(): string {
    return this.config.ownerRunId ?? this.config.runId;
  }

  /**
   * A role session can finish starting after shutdown() has run: shutdown's
   * stopSession() for a name that is still starting finds no session. Such a
   * session belongs to no run, so stop it the way shutdown() would have, and
   * throw so the caller does not go on to use it.
   */
  private async stopRoleStartedAfterShutdown(name: string): Promise<void> {
    try {
      await this.config.manager.stopSession(name, { keepPersisted: !this.closedWithPurge });
    } catch (err) {
      this.logger.warn?.(`[autoloop] failed to stop ${name} started after shutdown: ${(err as Error).message}`);
    }
    throw new Error(`[autoloop] run stopped while ${name} was starting`);
  }

  /**
   * Replace a Planner turn's complete artifact set or leave the prior set
   * untouched. Every new body is staged before the first visible rename; if a
   * later rename fails, already-replaced targets are restored from byte
   * snapshots before the error reaches the control handler.
   */
  private replacePlannerArtifacts(writes: readonly PlannerArtifactWrite[]): void {
    const nonce = randomUUID();
    const entries = writes.map((write, index) => {
      const target = path.join(this.config.workspace, write.file);
      const existed = fs.existsSync(target);
      const stat = existed ? fs.statSync(target) : undefined;
      if (stat && !stat.isFile()) throw new Error(`${write.file} exists but is not a regular file`);
      return {
        ...write,
        target,
        staged: path.join(this.config.workspace, `.${write.file}.${nonce}.${index}.tmp`),
        existed,
        original: existed ? fs.readFileSync(target) : undefined,
        originalMode: stat ? stat.mode & 0o777 : undefined,
      };
    });
    const replaced: typeof entries = [];

    try {
      for (const entry of entries) {
        fs.writeFileSync(entry.staged, entry.content, { encoding: 'utf-8', flag: 'wx', mode: 0o666 });
      }
      for (const entry of entries) {
        fs.renameSync(entry.staged, entry.target);
        replaced.push(entry);
        if (entry.originalMode !== undefined) fs.chmodSync(entry.target, entry.originalMode);
      }
    } catch (error) {
      const rollbackErrors: string[] = [];
      for (const entry of [...replaced].reverse()) {
        try {
          if (!entry.existed) {
            if (fs.existsSync(entry.target)) fs.unlinkSync(entry.target);
            continue;
          }
          const restore = `${entry.staged}.restore`;
          try {
            fs.writeFileSync(restore, entry.original!, { flag: 'wx', mode: entry.originalMode });
            fs.renameSync(restore, entry.target);
            if (entry.originalMode !== undefined) fs.chmodSync(entry.target, entry.originalMode);
          } finally {
            if (fs.existsSync(restore)) fs.unlinkSync(restore);
          }
        } catch (rollbackError) {
          rollbackErrors.push(`${entry.file}: ${(rollbackError as Error).message}`);
        }
      }
      for (const entry of entries) {
        try {
          if (fs.existsSync(entry.staged)) fs.unlinkSync(entry.staged);
        } catch (cleanupError) {
          rollbackErrors.push(`${entry.file} staging cleanup: ${(cleanupError as Error).message}`);
        }
      }
      if (rollbackErrors.length > 0) {
        throw new Error(`${(error as Error).message}; artifact rollback failed: ${rollbackErrors.join('; ')}`);
      }
      throw error;
    }
  }

  private async deliverToPlanner(env: AnyAutoloopMessage, dispatchId: string): Promise<AnyAutoloopMessage[]> {
    if (env.type !== 'chat' && env.type !== 'directive_ack' && env.type !== 'iter_done') {
      // Other types (push_user / pause / resume / terminate) are runner-only
      // or planner-emitted; they should never arrive *to* planner.
      throw new Error(`[autoloop] planner does not accept message type=${env.type}`);
    }

    try {
      await this.ensurePlanner();
    } catch (err) {
      if (env.type === 'chat') throw err;
      return this.plannerFailed(env, (err as Error).message);
    }

    // Compose the prompt fed into the Planner session. For S2 we only handle
    // user chat; iter_done / directive_ack are wired in S4.
    let promptText: string;
    if (env.type === 'chat') {
      promptText = env.payload.text;
      // Persist user message so the dashboard can replay history after
      // refresh / cross-process / terminated-run reopen.
      this.appendChatEntry({ who: 'user', text: env.payload.text, ts: env.ts });
    } else if (env.type === 'directive_ack') {
      promptText = `[system] coder directive_ack iter=${env.iter}: ${JSON.stringify(env.payload)}`;
    } else {
      // iter_done
      promptText = `[system] iter ${env.iter} done. verdict=${env.payload.verdict} metric=${env.payload.metric}`;
    }

    // What the forum has for the Planner, then the chat itself on the forum:
    // the user's post, handed over as this turn.
    const written = this.forumTurnWritten('planner');
    if (written) await written;
    const message = this.withForum('planner', promptText);
    if (env.type === 'chat') this.config.forum?.mirrorChat(env);
    const pendingTimeout = this.pendingSendTimeout(env, 'planner', dispatchId);
    const send = () =>
      this.sendAttempt(
        this.plannerName,
        this.withRoleInstructions('planner', this.plannerSelection, this.plannerSystemPrompt, message),
        pendingTimeout,
      );
    // Failed with no reply: an engine may give the error as the reply's text too. Where nobody reads the reply,
    // text with no control in it is none either: a turn cut short leaves what it wrote until then.
    const failed = (r: SendMessageResult): boolean => {
      if (!r.error) return false;
      const text = (r.output ?? '').trim();
      return env.type === 'chat' ? ['', r.error.trim()].includes(text) : parsePlannerReply(text).calls.length === 0;
    };
    let result: SendMessageResult;
    if (env.type === 'chat') {
      result = await send();
    } else {
      // Nobody waits for this turn, so a failure is tried again here and then
      // surfaced. The Planner's conversation is kept: only the send is repeated.
      const attempt = () =>
        this.ensurePlanner()
          .then(send)
          .catch((err: unknown) => ({ output: '', error: (err as Error).message }));
      result = await attempt();
      if (failed(result) && !result.recoverable_timeout && !this.closed) {
        this.logger.warn?.(`[autoloop] planner send failed, trying again: ${result.error}`);
        await new Promise((r) => setTimeout(r, 500 + Math.floor(Math.random() * 250)));
        if (!this.closed) result = await attempt();
      }
    }

    if (result.recoverable_timeout) {
      this.forumTurnSent('planner');
      return [Msg.sendTimeout(env.iter, result.recoverable_timeout)];
    }

    if (result.error && failed(result)) return this.plannerFailed(env, result.error);
    if (result.error) {
      this.logger.error?.(`[autoloop] planner send error: ${result.error}`);
      this.emit('planner_error', new Error(result.error));
    }
    this.forumTurnSent('planner');

    const replyText = (result.output ?? '').trim();

    // Feed the transcript that engines without native conversation replay next
    // turn. Recorded AFTER the send so the current message isn't duplicated in
    // its own history block.
    this.recordTurn('planner', 'user', message);
    this.recordTurn('planner', 'agent', replyText);

    this.relayReply('planner', replyText);
    // S3: parse autoloop-fenced tool calls out of the reply, apply effects,
    // and bubble emitted messages back into the runner queue.
    const parsed = parsePlannerReply(replyText);
    parsed.cleaned_reply = this.stripForum(parsed.cleaned_reply);
    if (parsed.parse_errors.length > 0) {
      this.logger.warn?.(`[autoloop] planner emitted ${parsed.parse_errors.length} malformed autoloop block(s)`);
    }
    const effects: PlannerToolEffects = {
      spawnSubagents: async (args) => {
        if (this.config.onSpawnSubagents) {
          await this.config.onSpawnSubagents(args);
        } else {
          this.logger.warn?.('[autoloop] spawn_subagents called but no handler is installed');
        }
      },
      updatePushPolicy: (delta) => {
        if (!this.config.pushPolicyRef) return;
        // Shallow-merge whitelisted keys onto the policy object.
        const policyKeys = new Set([
          'on_start',
          'on_iter_done_ok',
          'on_target_hit',
          'on_metric_regression_2',
          'on_reviewer_reject_2',
          'on_phase_error',
          'on_stall_30min',
          'on_decision_needed',
        ]);
        const applied: Record<string, unknown> = {};
        const silenced_blocked: string[] = [];
        const VALID_LEVELS = new Set(['info', 'warn', 'decision', 'error']);
        const VALID_CHANNELS = new Set(['auto', 'wechat', 'webchat', 'both', 'email']);
        for (const [k, v] of Object.entries(delta)) {
          if (!policyKeys.has(k) || typeof v !== 'object' || v === null) continue;
          // Only accept known, correctly-typed fields — a malformed rule
          // (wrong types, bogus level/channel) must not enter the live policy.
          const raw = v as Record<string, unknown>;
          const rule: Record<string, unknown> = {};
          if (typeof raw.silent === 'boolean') rule.silent = raw.silent;
          if (typeof raw.level === 'string' && VALID_LEVELS.has(raw.level)) rule.level = raw.level;
          if (typeof raw.channel === 'string' && VALID_CHANNELS.has(raw.channel)) rule.channel = raw.channel;
          // B2: refuse to silence the channels that surface phase errors and
          // user decisions. Other fields on the same rule still apply, so the
          // operator can re-target level/channel without going dark.
          if (UNSILENCEABLE_POLICY_KEYS.has(k) && rule.silent === true) {
            silenced_blocked.push(k);
            this.logger.warn?.(`[autoloop] refused to set silent=true on critical policy key ${k}`);
            delete rule.silent;
          }
          (this.config.pushPolicyRef as unknown as Record<string, unknown>)[k] = rule;
          applied[k] = rule;
        }
        if (silenced_blocked.length > 0) {
          this.appendDecisionLog({
            kind: 'policy_silence_blocked',
            actor: 'planner',
            payload: { keys: silenced_blocked },
          });
        }
        if (Object.keys(applied).length > 0) {
          this.appendDecisionLog({
            kind: 'update_push_policy',
            actor: 'planner',
            payload: { applied },
          });
        }
      },
      writePlanFiles: async (writes) => {
        // Author plan.md / goal.json on the Planner's behalf. The Planner
        // can't Write/Edit directly (disallowedTools), so this autoloop tool
        // is the single legitimate authoring path. Materialize the entire set
        // before commit or any spawn effect.
        this.replacePlannerArtifacts(writes);
        const writtenPaths = writes.map(({ file }) => file);
        const filenames = writtenPaths.join(', ');
        const commitMessage =
          writes.find(({ commitMessage: candidate }) => candidate)?.commitMessage ??
          `autoloop: planner writes ${filenames}`;
        await this.gitCommit(writtenPaths, commitMessage);
      },
    };
    // After iter_done(N) the run has advanced to iter N+1 in runner state;
    // any directive Planner emits in response targets the new iter.
    const nextIter = env.type === 'iter_done' ? env.iter + 1 : env.iter;
    const handlerResult =
      parsed.parse_errors.length > 0
        ? {
            emitted_messages: [] as Awaited<ReturnType<typeof applyPlannerToolCalls>>['emitted_messages'],
            errors: parsed.parse_errors.map(({ block_index, error }) => ({
              tool: `autoloop block ${block_index}`,
              error,
            })),
            error_origin: 'parse' as const,
          }
        : await applyPlannerToolCalls(parsed.calls, effects, nextIter);

    // Legacy operator sink: one raw warn per error with original tool/error.
    for (const errEntry of handlerResult.errors) {
      this.logger.warn?.(`[autoloop] tool '${errEntry.tool}' failed: ${errEntry.error}`);
    }

    // Surface rejected controls as one safe diagnostic + identical chat history.
    // Ordinary valid / prose-only / nonrecognized fences keep cleaned prose only.
    if (handlerResult.errors.length > 0) {
      const origin: PlannerControlProjectionOrigin =
        handlerResult.error_origin === 'validation'
          ? 'validation'
          : handlerResult.error_origin === 'parse'
            ? 'parse'
            : 'effect';
      const projection = projectPlannerControlErrors(handlerResult.errors, origin);
      this.appendDecisionLog({
        kind: 'planner_control_error',
        actor: 'dispatcher',
        payload: {
          iter: nextIter,
          dispatch_id: dispatchId,
          count: projection.count,
          details: projection.details,
          omitted: projection.omitted,
        },
      });
      // The Planner hears of it with its next turn.
      this.config.forum?.controlRejected(nextIter, dispatchId, projection.diagnostic);
      const combined = parsed.cleaned_reply
        ? `${projection.diagnostic}\n\n${parsed.cleaned_reply}`
        : projection.diagnostic;
      this.emit('planner_reply', combined, env.msg_id);
      this.appendChatEntry({ who: 'planner', text: combined, ts: new Date().toISOString() });
    } else if (parsed.cleaned_reply) {
      this.emit('planner_reply', parsed.cleaned_reply, env.msg_id);
      this.appendChatEntry({ who: 'planner', text: parsed.cleaned_reply, ts: new Date().toISOString() });
    }
    // Auto-compact after each Planner turn if context is filling up.
    await this.maybeCompact('planner', this.plannerName);
    const emitted = handlerResult.emitted_messages;
    // Cut short before it wrote anything that takes the loop on (telling the user does not): nobody acts next.
    if (result.error && env.type !== 'chat' && emitted.every((m) => m.type === 'push_user')) {
      return [...emitted, ...this.phaseFailed(env.iter, 'planner', 'send', result.error)];
    }
    return emitted;
  }

  /** The Planner took no turn for `env`: on record, and for the runner to act on. */
  private plannerFailed(env: AnyAutoloopMessage, error: string): AnyAutoloopMessage[] {
    this.logger.error?.(`[autoloop] planner send error: ${error}`);
    this.emit('planner_error', new Error(error));
    return this.phaseFailed(env.iter, 'planner', 'send', error);
  }

  private phaseFailed(iter: number, agent: AutoloopRoleName, phase: string, error: string): AnyAutoloopMessage[] {
    // A turn cut by the run's own stop is no failure to act on.
    if (this.closed) return [];
    const payload = { agent, phase, error };
    this.appendDecisionLog({ kind: 'phase_error', actor: 'dispatcher', payload });
    return [Msg.phaseError(iter, payload)];
  }

  // ─── Coder ──────────────────────────────────────────────────────────────

  private async ensureCoder(): Promise<void> {
    if (this.coderStarted && (this.config.manager.hasSession?.(this.coderName) ?? true)) return;
    this.validateSelection('coder', this.coderSelection);
    await this.config.manager.startSession({
      name: this.coderName,
      cwd: this.config.workspace,
      engine: this.coderSelection.engine,
      model: this.roleModel('coder', this.coderSelection),
      ...(this.coderSelection.effort === undefined ? {} : { effort: this.coderSelection.effort }),
      customEngine: this.coderSelection.engine === 'custom' ? this.coderSelection.customEngine : undefined,
      permissionMode: 'bypassPermissions',
      systemPrompt: this.coderSystemPrompt,
      ownerRunId: this.ownerRunId,
    });
    if (this.closed) await this.stopRoleStartedAfterShutdown(this.coderName);
    this.coderStarted = true;
    this.joinForum('coder');
  }

  private async deliverToCoder(env: AnyAutoloopMessage, dispatchId: string): Promise<AnyAutoloopMessage[]> {
    if (env.type !== 'directive') {
      throw new Error(`[autoloop] coder does not accept message type=${env.type}`);
    }
    try {
      await this.ensureCoder();
    } catch (err) {
      return this.phaseFailed(env.iter, 'coder', 'start', (err as Error).message);
    }

    // Compose directive prompt + write directive.json to ledger so Reviewer
    // and history can see exactly what the Coder was asked.
    const iterDir = path.join(this.ledgerDir, 'iter', String(env.iter));
    fs.mkdirSync(iterDir, { recursive: true });
    // Where the iteration starts, for the acceptance gate: the commit before the
    // Coder's turn and the tests it found there.
    if (this.config.contract) await this.recordIterationBase(iterDir);
    fs.writeFileSync(
      path.join(iterDir, 'directive.json'),
      JSON.stringify(
        {
          schema_version: LEDGER_SCHEMA_VERSION,
          iter: env.iter,
          ts: env.ts,
          ...env.payload,
        },
        null,
        2,
      ),
    );

    // Defensive: Planner may emit constraints / success_criteria as either
    // a string or a string[]. Normalise.
    const constraints: string[] = Array.isArray(env.payload.constraints)
      ? env.payload.constraints.map(String)
      : env.payload.constraints
        ? [String(env.payload.constraints)]
        : [];
    const success: string[] = Array.isArray(env.payload.success_criteria)
      ? env.payload.success_criteria.map(String)
      : env.payload.success_criteria
        ? [String(env.payload.success_criteria)]
        : [];

    const promptText = [
      `[directive iter=${env.iter}]`,
      `goal: ${env.payload.goal}`,
      constraints.length ? `constraints:\n  - ${constraints.join('\n  - ')}` : '',
      success.length ? `success_criteria:\n  - ${success.join('\n  - ')}` : '',
      `max_attempts: ${env.payload.max_attempts}`,
      '',
      'Read plan.md / goal.json, make the change, run the evaluator, then emit `iter_complete`.',
    ]
      .filter(Boolean)
      .join('\n');

    // Heartbeat so the dashboard's Coder pane shows "iter N started" even
    // before Coder produces a reply — useful for liveness checks on long
    // turns, and survives refresh because it's in chat.jsonl.
    this.appendChatEntry({
      who: 'coder',
      text: `🔨 Coder iter ${env.iter} working…`,
      ts: new Date().toISOString(),
    });

    const written = this.forumTurnWritten('coder');
    if (written) await written;
    const message = this.withForum('coder', promptText);
    const result = await this.sendWithRecovery(
      'coder',
      this.coderName,
      this.withRoleInstructions('coder', this.coderSelection, this.coderSystemPrompt, message),
      this.pendingSendTimeout(env, 'coder', dispatchId),
    );
    if (!result.fatal) this.forumTurnSent('coder');
    if (result.recoverable_timeout) {
      return [Msg.sendTimeout(env.iter, result.recoverable_timeout)];
    }
    this.recordTurn('coder', 'user', message);
    this.recordTurn('coder', 'agent', (result.output ?? '').trim());
    // A3: subprocess died (recovery retry exhausted). Surface as phase_error
    // rather than silently masquerading as a "clarification request"; the
    // runner's circuit breaker can then trip after enough consecutive failures.
    if (result.fatal) {
      this.appendDecisionLog({
        kind: 'phase_error',
        actor: 'dispatcher',
        payload: { agent: 'coder', phase: 'send', error: result.error ?? 'unknown' },
      });
      return [
        Msg.phaseError(env.iter, {
          agent: 'coder',
          phase: 'send',
          error: result.error ?? 'unknown send failure',
        }),
      ];
    }
    const replyText = (result.output ?? '').trim();
    if (!replyText) {
      const error = 'Coder returned an empty response';
      this.appendDecisionLog({
        kind: 'phase_error',
        actor: 'dispatcher',
        payload: { agent: 'coder', phase: 'send', error },
      });
      return [Msg.phaseError(env.iter, { agent: 'coder', phase: 'send', error })];
    }
    this.relayReply('coder', replyText);
    const parsed = parseAgentReply(replyText);
    parsed.cleaned_reply = this.stripForum(parsed.cleaned_reply);
    this.emit('coder_reply', parsed.cleaned_reply);
    if (parsed.cleaned_reply) {
      this.appendChatEntry({
        who: 'coder',
        text: parsed.cleaned_reply,
        ts: new Date().toISOString(),
      });
    }
    const coderLog = extractLogMessages(parsed.calls, 'coder_log');
    this.appendRoleLog(path.join(this.ledgerDir, 'coder_log.jsonl'), env.iter, coderLog);
    this.config.forum?.coderLog(env.iter, coderLog);

    // A malformed block is dropped by the parser. Record it, so a broken
    // iter_complete or coder_log is not lost without a trace.
    const controlError = parsed.parse_errors.length > 0 ? roleControlErrorLine('Coder', parsed.parse_errors) : null;
    if (controlError) {
      this.logger.warn?.(`[autoloop] coder emitted ${parsed.parse_errors.length} malformed autoloop block(s)`);
      for (const { block_index, error } of parsed.parse_errors) {
        this.logger.warn?.(`[autoloop] coder block ${block_index}: ${error}`);
      }
      this.appendDecisionLog({
        kind: 'coder_control_error',
        actor: 'dispatcher',
        payload: {
          iter: env.iter,
          dispatch_id: dispatchId,
          count: parsed.parse_errors.length,
          blocks: parsed.parse_errors.slice(0, ROLE_CONTROL_BLOCK_LIMIT).map((e) => e.block_index),
        },
      });
    }

    const ic = extractIterComplete(parsed.calls);
    if (!ic) {
      // Write-time incomplete handoff: reply is in hand; no later evidence reread.
      await this.maybeCompact('coder', this.coderName);
      const clarificationQ = extractClarification(parsed.calls);
      if (clarificationQ) {
        if (!parsed.cleaned_reply) {
          this.appendChatEntry({ who: 'coder', text: clarificationQ, ts: new Date().toISOString() });
        }
        const q = handoffExcerpt(clarificationQ, false);
        if (q) {
          // The question stays first: the forum titles the ASK post from the first line.
          const clarification = controlError ? `${q}\n${controlError}` : q;
          return [Msg.directiveAck(env.iter, { understood: false, clarification })];
        }
      }
      const body = clarificationQ || parsed.cleaned_reply || replyText;
      if (!parsed.cleaned_reply && !clarificationQ) {
        this.appendChatEntry({ who: 'coder', text: this.stripForum(replyText), ts: new Date().toISOString() });
      }
      const replyFile = path.join(iterDir, `coder_reply_${dispatchId}.txt`);
      const rel = path.relative(this.config.workspace, replyFile);
      let persistedRel: string | null = null;
      try {
        fs.mkdirSync(path.dirname(replyFile), { recursive: true });
        // The whole reply, control blocks included, so a dropped block can be read.
        fs.writeFileSync(replyFile, this.stripForum(replyText));
        persistedRel = rel;
      } catch {
        /* write failure → report not persisted; do not probe */
      }
      const tail = handoffExcerpt(body, true);
      const clarification = [
        `Coder turn ended without a valid iter_complete (iter=${env.iter}). No review was requested and the iteration was not advanced.`,
        ...(controlError ? [controlError] : []),
        'You may: (1) send_directive for the same iteration to continue the existing Coder, (2) ask the user, or (3) stop.',
        tail
          ? `Coder reply tail (bounded, truncated excerpt): ${tail}`
          : 'Coder reply tail omitted (disallowed form after sanitization).',
        persistedRel
          ? `Full coder reply persisted at handoff: ${persistedRel}`
          : 'Full coder reply was not persisted (write failed).',
      ].join('\n');
      return [Msg.directiveAck(env.iter, { understood: false, clarification })];
    }

    // Persist eval output to ledger.
    fs.writeFileSync(
      path.join(iterDir, 'eval_output.json'),
      JSON.stringify({ schema_version: LEDGER_SCHEMA_VERSION, iter: env.iter, eval_output: ic.eval_output }, null, 2),
    );
    fs.writeFileSync(
      path.join(iterDir, 'coder_summary.txt'),
      `${ic.summary}\n\n--- coder cleaned reply ---\n${parsed.cleaned_reply}\n`,
    );

    // Compute diff + files_changed via git so we don't trust Coder's claim.
    //
    // Two things this used to get wrong, both of which made the Reviewer audit a
    // picture that could not show what actually happened:
    //
    //  1. A bare `git diff` lists tracked modifications only. Files the Coder
    //     *created* appeared in neither the patch nor the `--name-only`
    //     fallback, while the `git add -A` a few lines below committed them
    //     anyway. `capturePatch` covers tracked changes ∪ untracked files.
    //  2. `ic.files_changed` — the Coder's own claim — won whenever it was
    //     supplied, so the git fallback only ran when the Coder said nothing.
    //     The comment above said we don't trust the claim; now we don't.
    const diffText = await capturePatch(this.config.workspace, 'HEAD');
    fs.writeFileSync(path.join(iterDir, 'diff.patch'), diffText);
    const observed = await changedFilesSince(this.config.workspace, 'HEAD');
    const filesChanged = observed.map((f) => f.path);
    // Commit the iteration so Reviewer's git view is clean for the next iter.
    await this.runGit(['git', 'add', '-A']);
    const commitMsg = `autoloop/iter-${env.iter}: ${ic.summary}`.slice(0, 200);
    const commitRes = await this.runGit(['git', 'commit', '-m', commitMsg]);
    // A6: a non-"nothing to commit" failure (hook reject, signing missing,
    // index lock) means the next iter's diff would be wrong. Bail to runner.
    if (commitRes.code !== 0 && !/nothing to commit/i.test(commitRes.out + commitRes.err)) {
      this.appendDecisionLog({
        kind: 'phase_error',
        actor: 'dispatcher',
        payload: { agent: 'coder', phase: 'git_commit', error: commitRes.err.slice(0, 500) },
      });
      return [
        Msg.phaseError(env.iter, {
          agent: 'coder',
          phase: 'git_commit',
          error: `git commit failed (code=${commitRes.code}): ${commitRes.err.slice(0, 300)}`,
        }),
      ];
    }

    await this.maybeCompact('coder', this.coderName);
    return [
      Msg.iterArtifacts(env.iter, {
        diff: diffText,
        eval_output: ic.eval_output,
        files_changed: filesChanged,
      }),
    ];
  }

  // ─── Reviewer ───────────────────────────────────────────────────────────

  /**
   * Compose the Reviewer's system prompt with a frozen snapshot of
   * `reviewer_memory.md` appended. Read once at session start; mid-session
   * edits to the file do NOT take effect until the next Reviewer reset. This
   * keeps the per-iter prompt prefix stable so Claude's prefix cache hits.
   */
  private buildReviewerSystemPrompt(): string {
    const memoryPath = path.join(this.reviewerSandboxDir, 'reviewer_memory.md');
    let memory = '';
    try {
      if (fs.existsSync(memoryPath)) {
        memory = fs.readFileSync(memoryPath, 'utf-8').trim();
      }
    } catch (err) {
      this.logger.warn?.(`[autoloop] failed to read reviewer_memory.md: ${(err as Error).message}`);
    }
    if (!memory) return this.reviewerSystemPrompt;
    return [
      this.reviewerSystemPrompt.trimEnd(),
      '',
      '<frozen_memory_snapshot>',
      memory,
      '</frozen_memory_snapshot>',
      '',
      'The snapshot above was injected into your system prompt at session start',
      'and is frozen for this Reviewer session. Append new fakery patterns or',
      'observations to reviewer_memory.md on disk; they will be re-injected on',
      'the next Reviewer reset, not mid-session.',
    ].join('\n');
  }

  private async ensureReviewer(): Promise<void> {
    if (this.reviewerStarted && (this.config.manager.hasSession?.(this.reviewerName) ?? true)) return;
    this.validateSelection('reviewer', this.reviewerSelection);
    fs.mkdirSync(this.reviewerSandboxDir, { recursive: true });
    const sessionPrompt = this.buildReviewerSystemPrompt();
    this.reviewerSessionPrompt = sessionPrompt;
    try {
      await this.config.manager.startSession({
        name: this.reviewerName,
        cwd: this.reviewerSandboxDir,
        engine: this.reviewerSelection.engine,
        model: this.roleModel('reviewer', this.reviewerSelection),
        ...(this.reviewerSelection.effort === undefined ? {} : { effort: this.reviewerSelection.effort }),
        customEngine: this.reviewerSelection.engine === 'custom' ? this.reviewerSelection.customEngine : undefined,
        permissionMode: 'bypassPermissions',
        systemPrompt: sessionPrompt,
        ownerRunId: this.ownerRunId,
      });
      if (this.closed) await this.stopRoleStartedAfterShutdown(this.reviewerName);
      this.reviewerStarted = true;
      this.joinForum('reviewer');
    } catch (err) {
      this.reviewerSessionPrompt = null;
      throw err;
    }
  }

  /**
   * Stage the iter's artifacts into the Reviewer sandbox cwd. Reviewer is a
   * persistent session whose cwd is fixed at <ledger>/reviewer_sandbox/, so
   * every review must rewrite the sandbox to "this iter's view".
   */
  private stageReviewSandbox(iter: number): void {
    fs.mkdirSync(this.reviewerSandboxDir, { recursive: true });
    // Wipe top-level files but preserve the Reviewer's cross-iter memory and
    // append-only audit log (see REVIEWER_SANDBOX_PERSIST). The Reviewer prompt
    // promises both survive across iters; the wipe used to break the log.
    for (const ent of fs.readdirSync(this.reviewerSandboxDir)) {
      if (REVIEWER_SANDBOX_PERSIST.has(ent)) continue;
      const full = path.join(this.reviewerSandboxDir, ent);
      try {
        fs.rmSync(full, { recursive: true, force: true });
      } catch (err) {
        // A stale file the Reviewer then reads as "this iter" causes silent
        // context corruption — surface anything that isn't an already-gone file.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.logger.warn?.(`[autoloop] failed to clear sandbox entry ${ent}: ${(err as Error).message}`);
        }
      }
    }
    const iterSrc = path.join(this.ledgerDir, 'iter', String(iter));
    if (!fs.existsSync(iterSrc)) return;
    const dest = path.join(this.reviewerSandboxDir, `iter-${iter}`);
    fs.mkdirSync(dest, { recursive: true });
    // Files only: a gate that was interrupted leaves its evidence directory here.
    for (const ent of fs.readdirSync(iterSrc, { withFileTypes: true })) {
      if (ent.isFile()) fs.copyFileSync(path.join(iterSrc, ent.name), path.join(dest, ent.name));
    }
    // Also surface goal.json + plan.md if they exist at the workspace root.
    for (const f of ['plan.md', 'goal.json']) {
      const src = path.join(this.config.workspace, f);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(this.reviewerSandboxDir, f));
    }
    // Last iter's verdict for context (if exists).
    if (iter > 0) {
      const prior = path.join(this.ledgerDir, 'iter', String(iter - 1), 'verdict.json');
      if (fs.existsSync(prior)) {
        fs.copyFileSync(prior, path.join(this.reviewerSandboxDir, 'prior_verdict.json'));
      }
    }
  }

  private async deliverToReviewer(env: AnyAutoloopMessage, dispatchId: string): Promise<AnyAutoloopMessage[]> {
    if (env.type !== 'review_request') {
      throw new Error(`[autoloop] reviewer does not accept message type=${env.type}`);
    }
    try {
      await this.ensureReviewer();
    } catch (err) {
      return this.phaseFailed(env.payload.iter, 'reviewer', 'start', (err as Error).message);
    }
    this.stageReviewSandbox(env.payload.iter);

    const promptText = [
      `[review_request iter=${env.payload.iter}]`,
      `Artifacts staged at: iter-${env.payload.iter}/ (directive.json, diff.patch, eval_output.json)`,
      `prior_verdict: ${fs.existsSync(path.join(this.reviewerSandboxDir, 'prior_verdict.json')) ? 'prior_verdict.json' : '(none)'}`,
      `prior_metrics: ${JSON.stringify(env.payload.prior_metrics ?? [])}`,
      '',
      'Audit and emit `review_complete`.',
    ].join('\n');

    // Heartbeat so the dashboard's Reviewer pane shows "auditing" the moment
    // a review_request lands, instead of staying blank until the verdict.
    this.appendChatEntry({
      who: 'reviewer',
      text: `🔍 Reviewer iter ${env.payload.iter} auditing…`,
      ts: new Date().toISOString(),
    });

    const message = this.withForum('reviewer', promptText);
    const result = await this.sendWithRecovery(
      'reviewer',
      this.reviewerName,
      this.withRoleInstructions(
        'reviewer',
        this.reviewerSelection,
        this.reviewerSessionPrompt ?? this.reviewerSystemPrompt,
        message,
      ),
      this.pendingSendTimeout(env, 'reviewer', dispatchId),
    );
    if (!result.fatal) this.forumTurnSent('reviewer');
    if (result.recoverable_timeout) {
      return [Msg.sendTimeout(env.iter, result.recoverable_timeout)];
    }
    this.recordTurn('reviewer', 'user', message);
    this.recordTurn('reviewer', 'agent', (result.output ?? '').trim());
    if (result.fatal) {
      this.appendDecisionLog({
        kind: 'phase_error',
        actor: 'dispatcher',
        payload: { agent: 'reviewer', phase: 'send', error: result.error ?? 'unknown' },
      });
      return [
        Msg.phaseError(env.payload.iter, {
          agent: 'reviewer',
          phase: 'send',
          error: result.error ?? 'unknown send failure',
        }),
      ];
    }
    const replyText = (result.output ?? '').trim();
    this.relayReply('reviewer', replyText);
    const parsed = parseAgentReply(replyText);
    parsed.cleaned_reply = this.stripForum(parsed.cleaned_reply);
    this.emit('reviewer_reply', parsed.cleaned_reply);
    if (parsed.cleaned_reply) {
      this.appendChatEntry({
        who: 'reviewer',
        text: parsed.cleaned_reply,
        ts: new Date().toISOString(),
      });
    }
    // In the sandbox, where it survives restaging and the Reviewer can reread it.
    this.appendRoleLog(
      path.join(this.reviewerSandboxDir, 'reviewer_log.jsonl'),
      env.payload.iter,
      extractLogMessages(parsed.calls, 'reviewer_log'),
    );

    // As on the Coder path: a malformed block is dropped by the parser, so
    // record it rather than let a broken review_complete vanish.
    const controlError = parsed.parse_errors.length > 0 ? roleControlErrorLine('Reviewer', parsed.parse_errors) : null;
    if (controlError) {
      this.logger.warn?.(`[autoloop] reviewer emitted ${parsed.parse_errors.length} malformed autoloop block(s)`);
      for (const { block_index, error } of parsed.parse_errors) {
        this.logger.warn?.(`[autoloop] reviewer block ${block_index}: ${error}`);
      }
      this.appendDecisionLog({
        kind: 'reviewer_control_error',
        actor: 'dispatcher',
        payload: {
          iter: env.payload.iter,
          dispatch_id: dispatchId,
          count: parsed.parse_errors.length,
          blocks: parsed.parse_errors.slice(0, ROLE_CONTROL_BLOCK_LIMIT).map((e) => e.block_index),
        },
      });
    }

    const rc = extractReviewComplete(parsed.calls);
    if (!rc) {
      // Reviewer didn't emit a verdict — treat as 'hold' with the cleaned
      // reply as audit notes so the loop doesn't stall silently.
      const verdict = Msg.reviewVerdict(env.payload.iter, {
        decision: 'hold',
        metric: null,
        audit_notes: `[no verdict emitted]${controlError ? ` ${controlError}` : ''} ${parsed.cleaned_reply.slice(0, 500)}`,
      });
      this.persistVerdict(env.payload.iter, {
        decision: 'hold',
        metric: null,
        audit_notes: verdict.payload.audit_notes,
      });
      await this.maybeCompact('reviewer', this.reviewerName);
      return [verdict];
    }

    const gated = await this.gateVerdict(env.payload.iter, rc);
    this.persistVerdict(env.payload.iter, gated);
    await this.maybeCompact('reviewer', this.reviewerName);
    return [Msg.reviewVerdict(env.payload.iter, gated)];
  }

  /**
   * Run the acceptance contract before letting an `advance` stand.
   *
   * The Reviewer is asked to "re-derive the metric independently", but its
   * sandbox holds only the iteration's artifacts — no code, no evaluator — so it
   * cannot, and its verdict is ultimately a reading of the Coder's own report.
   * When a contract is configured, this runs the checks against the real
   * workspace and downgrades `advance` to `hold` on red. Without a contract the
   * verdict passes through unchanged, exactly as before.
   */
  private async gateVerdict<T extends { decision: string; metric: number | null; audit_notes: string }>(
    iter: number,
    rc: T,
  ): Promise<T & { accepted?: boolean; evidence_id?: string }> {
    const contract = this.config.contract;
    if (!contract || rc.decision !== 'advance') return rc;

    const iterDir = path.join(this.ledgerDir, 'iter', String(iter));
    const evidenceId = `iter-${iter}`;
    const base = this.iterationBase(iter);
    // The Coder writes what the checks run; on an engine that sandboxes it
    // (Codex by default), the checks do not get the server's secrets either.
    const checkEnv = chooseCheckEnv(contract, {
      nodes: [{ kind: 'agent', id: 'coder', engine: this.coderSelection.engine }],
    });
    const { results, passed, rounds } = await runContract(contract, {
      cwd: this.config.workspace,
      artifactDir: path.join(iterDir, 'evidence'),
      ...(base.baseSha ? { baseSha: base.baseSha } : {}),
      ...(base.baseTests !== undefined ? { baseTests: base.baseTests } : {}),
      baselines: fileBaselineStore(path.join(this.ledgerDir, 'metric-baselines.json')),
      ...(checkEnv.env ? { env: checkEnv.env } : {}),
      logger: this.logger,
    });
    await writeEvidence({
      runDir: this.ledgerDir,
      runId: this.config.runId,
      node: `reviewer-iter-${iter}`,
      evidenceId,
      cwd: this.config.workspace,
      ...(base.baseSha ? { baseSha: base.baseSha } : {}),
      contractId: contract.id,
      contractHash: contractFingerprint(contract),
      results,
      rounds,
      checkEnv: { mode: checkEnv.mode, reason: checkEnv.reason, passEnv: checkEnv.passEnv },
      logger: this.logger,
    });

    if (passed) {
      this.emit('target_hit', { iter, evidenceId });
      return { ...rc, accepted: true, evidence_id: evidenceId };
    }
    const failed = results.filter((r) => r.required && !r.passed).map((r) => r.detail);
    this.appendDecisionLog({
      kind: 'phase_error',
      actor: 'dispatcher',
      payload: { agent: 'reviewer', phase: 'acceptance', error: failed.join('; '), iter },
    });
    return {
      ...rc,
      decision: 'hold',
      audit_notes: `${rc.audit_notes}\n\n[acceptance] advance withheld — ${failed.join('; ')} (evidence: ${evidenceId})`,
    };
  }

  /**
   * The commit and tests an iteration starts from, written once per iteration:
   * a Coder turn re-run after a crash finds the tree already changed, so the
   * first record stands. Without them the gate judged every iteration against
   * nothing — `diff_policy` saw only untracked files, since the iteration was
   * committed before the gate ran, and the tests the Coder edited were never
   * compared.
   */
  private async recordIterationBase(iterDir: string): Promise<void> {
    const file = path.join(iterDir, 'base.json');
    if (fs.existsSync(file)) return;
    const head = await this.runGit(['git', 'rev-parse', 'HEAD']);
    const baseSha = head.code === 0 ? head.out.trim() : undefined;
    const baseTests = baseSha
      ? await snapshotTests(this.config.workspace, protectedPathsFor([this.config.contract], this.config.workspace))
      : undefined;
    fs.writeFileSync(file, JSON.stringify({ baseSha: baseSha ?? null, baseTests: baseTests ?? null }));
  }

  private iterationBase(iter: number): { baseSha?: string; baseTests?: TestSnapshot | null } {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.ledgerDir, 'iter', String(iter), 'base.json'), 'utf8')) as {
        baseSha?: string | null;
        baseTests?: TestSnapshot | null;
      };
      // A repository whose tests could not be snapshotted reports them as not checked.
      return raw.baseSha ? { baseSha: raw.baseSha, baseTests: raw.baseTests ?? null } : {};
    } catch {
      return {};
    }
  }

  private persistVerdict(
    iter: number,
    payload: { decision: string; metric: number | null; audit_notes: string },
  ): void {
    const iterDir = path.join(this.ledgerDir, 'iter', String(iter));
    fs.mkdirSync(iterDir, { recursive: true });
    fs.writeFileSync(
      path.join(iterDir, 'verdict.json'),
      JSON.stringify(
        { schema_version: LEDGER_SCHEMA_VERSION, iter, ts: new Date().toISOString(), ...payload },
        null,
        2,
      ),
    );
  }

  /** Run a git command in the workspace; returns combined output. Used by Coder commits. */
  private async runGit(argv: string[]): Promise<{ code: number; out: string; err: string }> {
    return new Promise((resolve) => {
      const child = spawn(argv[0], argv.slice(1), {
        cwd: this.config.workspace,
        // `git commit` runs the workspace's hooks, which the agent can write.
        env: withoutServerCredential(process.env),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout?.on('data', (b) => (out += b.toString()));
      child.stderr?.on('data', (b) => (err += b.toString()));
      child.on('error', (e) => resolve({ code: 127, out: '', err: (e as Error).message }));
      child.on('exit', (code) => resolve({ code: code ?? 0, out, err }));
    });
  }

  // ─── git helper for write_plan_committed / write_goal_committed ──────────

  private async gitCommit(paths: readonly string[], message: string): Promise<void> {
    const uniquePaths = [...new Set(paths.filter(Boolean))];
    if (uniquePaths.length === 0) return;
    const label = uniquePaths.join(', ');

    const run = (argv: string[]): Promise<{ code: number; out: string; err: string }> =>
      new Promise((resolve) => {
        const child = spawn(argv[0], argv.slice(1), {
          cwd: this.config.workspace,
          // `git commit` runs the workspace's hooks, which the agent can write.
          env: withoutServerCredential(process.env),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        child.stdout?.on('data', (b) => (out += b.toString()));
        child.stderr?.on('data', (b) => (err += b.toString()));
        child.on('error', (e) => resolve({ code: 127, out: '', err: (e as Error).message }));
        child.on('exit', (code) => resolve({ code: code ?? 0, out, err }));
      });

    // Respect .gitignore: skip untracked ignored artifacts with an explicit
    // warning rather than force-adding them or letting `git add` fail, so
    // ignored paths never stay silently uncommitted or pull in other files.
    const ignoredCheck = await run(['git', 'check-ignore', '--', ...uniquePaths]);
    const ignored = new Set(
      ignoredCheck.code === 0
        ? ignoredCheck.out
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
        : [],
    );
    if (ignored.size > 0) {
      this.logger.warn?.(`[autoloop] skipping git-ignored artifact(s): ${[...ignored].join(', ')}`);
    }
    const commitPaths = uniquePaths.filter((p) => !ignored.has(p));
    if (commitPaths.length === 0) return;

    const add = await run(['git', 'add', '--', ...commitPaths]);
    if (add.code !== 0) {
      const detail = add.err.slice(0, 200);
      this.logger.error?.(`[autoloop] git add failed for ${label}: ${detail}`);
      this.emit('planner_error', new Error(`git add failed for ${label}: ${detail}`));
      return;
    }
    // Probe staged diff rather than `git status`, which hides untracked files
    // when `status.showUntrackedFiles=no` is configured.
    const diff = await run(['git', 'diff', '--cached', '--quiet', '--', ...commitPaths]);
    if (diff.code === 0) {
      this.logger.info?.(`[autoloop] commit_${label}: no changes to commit`);
      return;
    }
    if (diff.code !== 1) {
      const detail = diff.err.slice(0, 200);
      this.logger.error?.(`[autoloop] git diff failed for ${label}: ${detail}`);
      this.emit('planner_error', new Error(`git diff failed for ${label}: ${detail}`));
      return;
    }
    // `--only` commits only the specified pathspecs, leaving pre-existing
    // staged index entries for other files intact.
    const commit = await run(['git', 'commit', '--only', '-m', message, '--', ...commitPaths]);
    if (commit.code !== 0) {
      const detail = commit.err.slice(0, 200);
      // Surface, don't just log: a silent commit failure leaves the file on disk
      // but uncommitted, so the next Coder iter sees inconsistent git state.
      this.logger.error?.(`[autoloop] git commit failed for ${label}: ${detail}`);
      this.emit('planner_error', new Error(`git commit failed for ${label}: ${detail}`));
    }
  }
}
