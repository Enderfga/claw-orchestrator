/**
 * SessionManager — manages multiple PersistentClaudeSession instances
 *
 * Replaces the Express server layer. Pure class with no HTTP dependency.
 * Can be used by Plugin tools, CLI, or any other consumer.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import { withoutServerCredential } from './kernel/secrets.js';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  execEngine,
  killEngineTree,
  killEngineTreeOf,
  runWithSessionEnv,
  spawnEngine,
  STOPPED_ENGINE_GRACE_MS,
  STOPPED_ENGINE_KILL_WAIT_MS,
} from './engine-spawn.js';

import * as http from 'node:http';
import { createRequire } from 'node:module';

const _require = createRequire(import.meta.url);
function getPluginVersion(): string {
  try {
    // Walk up from this file to find package.json
    let dir = path.dirname(_require.resolve('./session-manager.js').replace('/dist/', '/'));
    for (let i = 0; i < 5; i++) {
      const pkgPath = path.join(dir, 'package.json');
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
        if (pkg.version) return pkg.version;
      }
      dir = path.dirname(dir);
    }
  } catch {
    /* ignore */
  }
  return 'unknown';
}

// ─── Persistence ─────────────────────────────────────────────────────────────

// CLAWO_SESSIONS_DIR relocates the file, so tests never touch the real one.
const PERSIST_DIR = process.env.CLAWO_SESSIONS_DIR || path.join(os.homedir(), '.openclaw');
const PERSIST_FILE = path.join(PERSIST_DIR, 'claude-sessions.json');
/** Largest request body the auto-proxy accepts: Anthropic's own Messages API limit (32 MB). */
const PROXY_MAX_BODY_BYTES = 32 * 1024 * 1024;
// PERSIST_DISK_TTL_MS imported from ./constants.js

interface PersistedSession {
  name: string;
  claudeSessionId: string;
  cwd: string;
  model?: string;
  engine?: EngineType;
  /** The agent an `acp`, `custom` or `a2a` session runs, when named by id or URL: an inline config may hold secrets. */
  acpAgent?: string;
  customEngine?: string;
  a2aAgent?: string;
  sandboxMode?: SessionConfig['sandboxMode'];
  autoCompactPercent?: number;
  chrome?: boolean;
  /** The Claude account the caller asked for (a name or `auto`), not the one it moved to. */
  claudeAccount?: string;
  /** An orchestrated session's executor, so a resume by name orchestrates again. */
  executor?: ExecutorSpec;
  /** A delegating session's `delegation`, so a resume by name delegates again. */
  delegation?: DelegationSpec;
  /** A coordinator's `swarm`, so a resume by name goes on with its swarm. */
  swarm?: SwarmSpec;
  /** The engine a session with `fallbackEngines` started on, as `engine[:model]`, when it has moved since. */
  failoverPrimary?: string;
  /** The engines it moves to on a usage limit, so a resume by name keeps them. */
  fallbackEngines?: string[];
  /** What an ACP agent had reported spending in the conversation, which it goes on counting from when resumed. */
  acpTotals?: AcpTotals;
  originalCreated: string;
  lastResumed: string;
  lastActivity: number;
}

/** The field that names the agent a session on one of these engines runs. */
const AGENT_FIELDS = { acp: 'acpAgent', custom: 'customEngine', a2a: 'a2aAgent' } as const;

function loadPersistedSessions(): Map<string, PersistedSession> {
  try {
    if (!fs.existsSync(PERSIST_FILE)) return new Map();
    const raw = fs.readFileSync(PERSIST_FILE, 'utf8');
    const arr: PersistedSession[] = JSON.parse(raw);
    const now = Date.now();
    // Filter out entries older than disk TTL
    const valid = arr.filter((s) => now - s.lastActivity < PERSIST_DISK_TTL_MS);
    return new Map(valid.map((s) => [s.name, s]));
  } catch {
    return new Map();
  }
}

/** What tells one version of the session file from the next (it is replaced by rename); undefined without one. */
function persistStamp(): string | undefined {
  try {
    const st = fs.statSync(PERSIST_FILE);
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return undefined;
  }
}

/**
 * Write this process's changes into the shared session file.
 *
 * Several processes share the file — the server, the OpenClaw plugin, every
 * `clawo-mcp` and `clawo acp` a host starts. Each used to write its whole
 * in-memory map back, so the last writer erased whatever the others had added
 * since it loaded: a long-lived session's resume record could vanish because an
 * unrelated process exited. Now only the names this process changed (`dirty`,
 * set or deleted) are merged into what is on disk, under a lock, and the merged
 * map is returned so the caller sees the other processes' sessions too.
 *
 * Returns undefined when the lock stays busy; `dirty` is left as it was, so
 * the changes go out with the next save instead of being lost.
 */
function savePersistedSessions(
  mine: Map<string, PersistedSession>,
  dirty: Set<string>,
  logger?: Logger,
): Map<string, PersistedSession> | undefined {
  const log = logger || createConsoleLogger('SessionManager');
  try {
    fs.mkdirSync(PERSIST_DIR, { recursive: true });
    const result = withFileLock(`${PERSIST_FILE}.lock`, () => {
      const merged = loadPersistedSessions();
      for (const name of dirty) {
        const entry = mine.get(name);
        if (entry) merged.set(name, entry);
        else merged.delete(name);
      }
      const tmp = `${PERSIST_FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Array.from(merged.values()), null, 2));
      fs.renameSync(tmp, PERSIST_FILE);
      return merged;
    });
    if (!result.ok) {
      log.warn('Session file busy; changes kept for the next save');
      return undefined;
    }
    dirty.clear();
    return result.value;
  } catch (err) {
    log.warn('Failed to persist sessions:', (err as Error).message);
    return undefined;
  }
}

function makeDebounced(fn: () => void, ms: number): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn();
    }, ms);
  };
}

import { type Logger, createConsoleLogger } from './logger.js';
import { CircuitBreaker } from './circuit-breaker.js';
import { detectRepoLang } from './kernel/repo.js';
import { RunKernel, runDir as kernelRunDir } from './kernel/engine.js';
import { registerDefaultExecutors } from './kernel/nodes/index.js';
import {
  autoloopBindingConfig,
  autoloopStateFromRecord,
  makeAutoloopExecutor,
  type AutoloopHandle,
} from './kernel/nodes/autoloop.js';
import { isValidRunId, loadRun, loadSpec, readNodeOutput, runExists, type RunSummary } from './kernel/store.js';
import {
  LEGACY_NODE,
  joinFindings,
  toCouncilSession,
  toFanoutSession,
  toUltraplanResult,
  toUltrareviewResult,
  type FanoutNodeData,
  type UltraForumView,
} from './kernel/projections.js';
import {
  legacyCouncilWorkflow,
  legacyFanoutWorkflow,
  legacyUltraplanWorkflow,
  splitAgentSecrets,
  ULTRAREVIEW_FORUM_NORMS,
} from './kernel/templates/index.js';
import type { KernelEvent, RunRecord, RunState, WorkflowSpec } from './kernel/types.js';
import { TOOL_LIST_ENGINES, toolLimitsProblem, type PermissionLimits } from './kernel/limits.js';
import { normalizeAgentSpec, type AgentSpecParent } from './kernel/agent-spec.js';
import { councilInjectPost, councilNodeId, councilReviewsOf } from './kernel/nodes/council.js';
import { isTerminalRunState } from './kernel/types.js';
import {
  contractFingerprint,
  contractProblems,
  normalizeContract,
  type AcceptanceContract,
} from './verify/contract.js';
import {
  ensureForumSpool,
  forumAuthority,
  forumMetrics,
  forumPost,
  forumPostNotes,
  forumRuntimeAppend,
  forumSnapshot,
  isReservedForumName,
  isStandaloneForumId,
  openAsksOf,
  resolveForum,
  runForum,
} from './kernel/forum.js';
import { runContract } from './verify/runner.js';
import { chooseCheckEnv } from './verify/check-env.js';
import type { TestSnapshot } from './verify/protected-tests.js';
import {
  evidenceDir,
  listEvidence,
  nextEvidenceId,
  readEvidence,
  writeEvidence,
  type EvidenceBundle,
} from './verify/evidence.js';
import {
  annotateVerdicts,
  appendRunRow,
  readRunLedger,
  runsDir,
  summarizeRuns,
  type RunLedgerQuery,
  type RunLedgerRow,
  type RunLedgerSummary,
  type RunLimit,
} from './run-ledger.js';
import {
  BudgetExceededError,
  hasBudgetCap,
  isBudgetExceeded,
  LIVE_BUDGET_KILL_GRACE_MS,
  LiveBudgetWatch,
} from './budget.js';
import { withFileLock } from './kernel/file-lock.js';
import { Messaging, type SessionHost as MessagingHost, type TurnInbox } from './messaging/index.js';
import { compileSafeRegex, sanitizeCwd, validateImagePaths, validateName } from './validation.js';
import { defaultEngine, modeDefaults, sessionDefaults } from './clawo-config.js';
import {
  loadJsonSchema,
  settleStructuredOutput,
  withSchemaInstruction,
  type StructuredOutcome,
} from './structured-output.js';
import {
  asideMessage,
  asideSessionConfig,
  compactionSeed,
  compactionSummaryPrompt,
  withPlanInstruction,
} from './capability-fallbacks.js';
import { engineVersionNow, readEngineVersion, versionCommandOf, type EngineVersionRead } from './provenance.js';
import { describeCapabilities, probeEngineCapabilities, type EngineCapabilities } from './engine-capabilities.js';

/**
 * Engines whose wrapper passes `SendOptions.images` to the model. An `a2a` agent takes them when its card
 * does, an `acp` agent when it declares `promptCapabilities.image`; each session refuses them otherwise.
 */
const IMAGE_ENGINES = new Set<string>(['claude', 'codex', 'codex-app', 'grok', 'opencode', 'cursor', 'a2a', 'acp']);

/**
 * Engines whose sessions can run read-only: an orchestrated session's planner
 * does, unless told otherwise. Not Claude Code, whose read-only mode is plan
 * mode — a plan presented for approval, not a task handed on — so its planner
 * runs `dontAsk` instead: reads go on, an edit or a command is refused.
 */
const READ_ONLY_PLANNER_ENGINES: ReadonlySet<EngineType> = new Set<EngineType>([
  'codex',
  'codex-app',
  'agy',
  'grok',
  'cursor',
  'opencode',
]);

/**
 * How an orchestrated session's planner on `engine` is held to reading, when
 * the caller did not say how it works: its engine's read-only sandbox;
 * `dontAsk` on Claude Code; `plan` on an ACP agent, whose permission requests
 * are then refused, and on a custom engine that maps `plan` to a flag of its
 * CLI. Undefined on an engine that cannot be held to it (an A2A agent, a
 * custom engine with no such flag, the legacy gemini engine): its brief alone
 * tells it not to change the workspace.
 */
function plannerReadOnly(
  engine: EngineType,
  customEngine: SessionConfig['customEngine'],
): Partial<Pick<SessionConfig, 'sandboxMode' | 'permissionMode'>> | undefined {
  if (READ_ONLY_PLANNER_ENGINES.has(engine)) return { sandboxMode: 'read-only' };
  if (engine === 'claude') return { permissionMode: 'dontAsk' };
  if (engine === 'acp') return { permissionMode: 'plan' };
  if (engine === 'custom') {
    const custom = resolveCustomEngine(customEngine);
    if (custom && !turnWritesWorkspace({ engine, customEngine: custom, permissionMode: 'plan' })) {
      return { permissionMode: 'plan' };
    }
  }
  return undefined;
}

/**
 * Whether a session only reads, as delegation holds its agents to it: a session
 * whose turns do not write, and an orchestrated session's Claude Code planner
 * under `dontAsk`, which reads and hands writing to its executor.
 */
function readsOnly(config: Partial<SessionConfig>): boolean {
  if (!turnWritesWorkspace(config)) return true;
  return !!config.executor && (config.engine ?? 'claude') === 'claude' && config.permissionMode === 'dontAsk';
}

/** What a turn interrupted with no reason given fails with. */
function interruptedReason(name: string): string {
  return `Session '${name}' was interrupted`;
}

/** How much of one engine log line the server's own log keeps. */
const LOG_LINE_MAX = 2000;

/**
 * An engine's log line as the server's log takes it. Codex's carry each tool's whole output, a file or a web page at
 * a time, which filled the log with little else; the `log` event itself still has all of it.
 */
function clipLog(args: unknown[]): unknown[] {
  return args.map((a) =>
    typeof a === 'string' && a.length > LOG_LINE_MAX
      ? `${a.slice(0, LOG_LINE_MAX)}… (${a.length - LOG_LINE_MAX} more characters)`
      : a,
  );
}

/**
 * An executor held to the tools its session denies: `problem` names the engines of the spec that take no tool
 * list, and would run its tasks with those tools; `spec` is the spec without them, none when its own engine is one.
 */
function heldExecutor(spec: ExecutorSpec, denied: string[] | undefined): { spec?: ExecutorSpec; problem?: string } {
  const holds = (target: string): boolean => TOOL_LIST_ENGINES.has(target.trim().split(':')[0]);
  const bad = denied?.length
    ? [spec.engine, ...(spec.engines ?? []), ...(spec.fallbackEngines ?? [])].filter((t) => !holds(t))
    : [];
  if (!bad.length) return { spec };
  const problem =
    `executor: ${[...new Set(bad)].join(', ')} cannot be held to the tools the session denies ` +
    `(${denied!.join(', ')}; engines ${[...TOOL_LIST_ENGINES].join(', ')})`;
  if (!holds(spec.engine)) return { problem };
  const kept = { ...spec };
  for (const k of ['engines', 'fallbackEngines'] as const) {
    const list = spec[k]?.filter(holds);
    if (list?.length) kept[k] = list;
    else delete kept[k];
  }
  return { problem, spec: kept };
}

/** The first `key:` of a Markdown file's frontmatter, unquoted when it is a JSON string (as clawo writes it). */
function frontmatterValue(content: string, key: string): string {
  const value = new RegExp(`^---\\n(?:[\\s\\S]*?\\n)?${key}:\\s*(.+)`).exec(content)?.[1].trim() ?? '';
  if (!value.startsWith('"')) return value;
  try {
    return String(JSON.parse(value));
  } catch {
    return value;
  }
}

/** Whether `target`, links followed, is a directory; false for one that cannot be reached. */
function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** `text` as a YAML value, whatever it holds. */
const yamlText = (text: string): string => JSON.stringify(text);

/** `text` as a YAML value, unless the caller wrote one: a list, or a quoted string. */
const yamlValue = (text: string): string => (/^\s*[["']/.test(text) ? text : yamlText(text));

/** Write a file that is not there yet; one that is stays as it is. */
function createFile(what: string, filePath: string, content: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  try {
    fs.writeFileSync(filePath, content, { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    throw new Error(`${what} already exists at ${filePath}`, { cause: err });
  }
  return filePath;
}

/** What a turn running when its session is stopped fails with. */
function stoppedReason(name: string): string {
  return `Session '${name}' was stopped`;
}

/** The session was stopped while an engine started for it: no other start is tried. */
class SessionStoppedError extends Error {
  override name = 'SessionStoppedError';
}

/** Throws for an `engine` a session cannot run on, naming the two fields when it reads as `engine:model`. */
function refuseUnknownEngine(engine: string): void {
  if (!engine || ENGINE_TYPES.includes(engine as EngineType)) return;
  const [, on, model] = /^([^:]+):(.+)$/.exec(engine) ?? [];
  throw new Error(
    `unknown engine '${engine}': engine must be one of ${ENGINE_TYPES.join(', ')}` +
      (ENGINE_TYPES.includes(on as EngineType)
        ? `; to run ${on} on ${model}, give the model on its own: engine ${on}, model ${model} (-e ${on} -m ${model})`
        : ''),
  );
}

/** The defaults-file fields that widen what a session may do or where it may write. */
const REACH_FIELDS = ['permissionMode', 'acpMode', 'sandboxMode', 'allowedTools', 'addDir', 'instructionDirs'] as const;

/** Session defaults without the fields that widen a session's reach (`REACH_FIELDS`). */
function withoutReach(fields: Partial<SessionConfig>): Partial<SessionConfig> {
  const out = { ...fields };
  for (const k of REACH_FIELDS) delete out[k];
  return out;
}

/**
 * The error of a turn the engine stopped at its turn limit (`maxTurns`, the limit the session passed). Claude
 * Code ends such a turn with a result event of subtype `error_max_turns` and no `result` text, so without this
 * the error would be the progress the turn had streamed: it reads as if that were the failure, and a usage
 * limit it happens to mention would move the session to its next engine.
 */
function turnLimitError(event: Record<string, unknown>, maxTurns?: number): string | undefined {
  if (event.subtype !== 'error_max_turns') return undefined;
  return `the turn reached its max-turns limit${maxTurns ? ` (${maxTurns})` : ''} and stopped before it finished`;
}

/**
 * The configuration a session starts with on `target` when it moves there at a
 * usage limit: what it keeps, with a planner's read-only way left to the engine
 * it moves to, which makes it read-only in its own way, as when the session started.
 */
function failoverStartConfig(config: SessionConfig, target: FallbackTarget, from: EngineType): Partial<SessionConfig> {
  const next = failoverConfig(config, target);
  // An agent started for another session's work (a swarm's worker, a delegate, a run's agent) was held to that
  // session's limits on the engine it leaves; on the one it moves to it is held as far, said in that engine's
  // words — an engine that cannot be held short of bypassing (OpenCode, a custom engine) only reads there.
  if ((config.swarmOf || config.delegatedBy || config.ownerRunId) && turnWritesWorkspace(config)) {
    const held = childLimits(sessionLimits(config, from), target.engine);
    for (const k of ['permissionMode', 'sandboxMode', 'allowedTools', 'disallowedTools'] as const) delete next[k];
    if (held.permissionMode !== 'bypassPermissions') delete next.dangerouslySkipPermissions;
    Object.assign(next, held);
  }
  if (
    config.executor &&
    (next.sandboxMode === 'read-only' || next.permissionMode === 'dontAsk' || next.permissionMode === 'plan')
  ) {
    delete next.sandboxMode;
    delete next.permissionMode;
  }
  return next;
}

/**
 * The channels the agent of a session so configured delegates by
 * (`delegationChannels`): its own MCP server, `clawo delegate` from its shell,
 * reply blocks — read-only as delegation holds the session.
 */
function channelsOf(engine: EngineType, config: Partial<SessionConfig>): DelegationChannel[] {
  return delegationChannels(engine, config, readsOnly({ ...config, engine }));
}

/**
 * The engines whose wrappers pass subagent definitions (`agents`) on: Claude
 * Code and grok as `--agents`, Cursor as a plugin directory of the session's
 * own. The others (agy, Codex, codex-app, OpenCode, ACP, A2A, custom engines)
 * have no way to, and would run without them.
 */
const AGENT_DEFINITION_ENGINES: ReadonlySet<EngineType> = new Set(['claude', 'grok', 'cursor']);

/** Why `agents` cannot be used on `engine`, or undefined when it can or none are given. */
function agentsUnsupported(engine: EngineType, agents: unknown, fromDefaults: boolean): string | undefined {
  const given =
    typeof agents === 'string'
      ? agents.trim() !== ''
      : !!agents && typeof agents === 'object' && Object.keys(agents).length > 0;
  if (!given || AGENT_DEFINITION_ENGINES.has(engine)) return undefined;
  return (
    `agents is not supported on ${engine}: only Claude Code, grok and Cursor take subagent definitions` +
    (fromDefaults ? '; the defaults file gives them to every engine, so set them under engines.<engine> instead' : '')
  );
}

/** A send's own command (`SendOptions.command`), checked (`_checkSendCommand`). */
interface SendCommand {
  /** Without its `/`, with any arguments of its own (`teamwork [skip-interview]`). */
  command: string;
  /** Its name. */
  word: string;
  /** It runs as the engine's own call (`commandStyle: 'rpc'`), not in the message. */
  rpc: boolean;
  /** The session's listing, as the check read it. */
  listed?: EngineCommand[];
}
import { PersistentClaudeSession } from './persistent-session.js';
import {
  ClaudeAccountPool,
  accountEnv,
  claudeAccountsFile,
  loadClaudeAccounts,
  readAccountSecret,
  type AccountState,
  type ClaudeAccount,
} from './claude-accounts.js';
import {
  cloneTranscript,
  DEFAULT_HANDOFF_CHARS,
  dropLastTurns,
  MIN_HANDOFF_CHARS,
  newTranscript,
  recordExchange,
  renderHandoff,
  type Transcript,
} from './handoff.js';
import { PersistentGeminiSession } from './persistent-gemini-session.js';
import { CODEX_EXEC_NO_APPROVALS, CODEX_NON_TOOL_ITEMS, PersistentCodexSession } from './persistent-codex-session.js';
import { PersistentCodexAppServerSession, type ThreadGoal } from './persistent-codex-app-session.js';
import type { GoalSession } from './kernel/nodes/goal.js';
import { ClaudeGoalSession, type ClaudeGoalOpen } from './claude-goal-session.js';
import { isOneShotLabel } from './base-oneshot-session.js';
import { TURN_GOAL_ENGINES, TurnGoalSession, type TurnGoalHost } from './turn-goal-session.js';
import { turnNoteOn, withTurnLimitsNote, type TurnLimits } from './turn-limits.js';
import {
  DEFAULT_WORKSPACE_WAIT_MS,
  normalizeWorkspaceLock,
  normalizeWorkspaceWait,
  resolveWorkspace,
  runInLineage,
  sessionWorkspace,
  turnWritesWorkspace,
  WorkspaceHeldGoal,
  WorkspaceLocks,
  type HoldKind,
  type WorkspaceHold,
} from './workspace-lock.js';
import { PersistentCursorSession } from './persistent-cursor-session.js';
import { PersistentGrokSession } from './persistent-grok-session.js';
import { PersistentOpencodeSession } from './persistent-opencode-session.js';
import { PersistentAgySession } from './persistent-agy-session.js';
import { PersistentCustomSession } from './persistent-custom-session.js';
import { PersistentAcpSession, type AcpTotals } from './persistent-acp-session.js';
import { PersistentA2aSession, a2aCancelsSent } from './persistent-a2a-session.js';
import { resolveCustomEngine } from './engine-presets.js';
import {
  DEFAULT_EXECUTOR_ROUNDS,
  executorEngines,
  executorSessionName,
  executorPlacement,
  executorTaskBlocks,
  executorTaskProblem,
  normalizeExecutorSpec,
  plannerMessage,
  reportMessage,
  withoutTasks,
  type ExecutorOutcome,
  type ExecutorSpec,
} from './orchestrator.js';
import { TextJoiner } from './turn-stream.js';
import {
  commandDefaultTimeoutMs,
  commandWord,
  leadingCommandWord,
  listedCommand,
  tableCommandTiming,
} from './command-timeouts.js';
import { memberSendOptions, memberTurnTimeoutMs } from './member-run.js';
import {
  MODE_LIMITS,
  parseModeSpec,
  type ModeMember,
  type ModeOptions,
  type ModeResult,
  type ModeRouteDecision,
  type ModeVerb,
} from './modes.js';
import { clawoRefusal, SOURCE_NATIVE_MODES, sourceKey, type ModeDefaults } from './mode-resolver.js';
import {
  childLimits,
  decideModeRoute,
  failedStatus,
  modeSessionFacts,
  modeTimeoutMs,
  runAsWorkflow,
  runMode,
  sessionLimits,
  type ChildLimits,
  type SessionLimits,
  type ModeCheckAgent,
  type ModeHost,
  type ModeMemberUsage,
  type ModeSend,
  type ModeSessionView,
} from './mode-runner.js';
import {
  DELEGATE_BLOCK_ROUNDS,
  delegateBlocks,
  delegateReportMessage,
  withoutDelegateBlocks,
  type DelegateAction,
  type DelegateBlock,
  type DelegateReport,
} from './delegate-blocks.js';
import { captureBaseline, changedFilesSince } from './verify/baseline.js';
import {
  type SessionConfig,
  type SessionInfo,
  type SendOptions,
  type PermissionDenial,
  type GeneratedImage,
  type GeneratedVideo,
  type SendResult,
  type PluginConfig,
  type EffortLevel,
  EFFORT_LEVELS,
  ENGINE_TYPES,
  type EngineType,
  type CustomEngineConfig,
  type AgentInfo,
  type SkillInfo,
  type RuleInfo,
  type StreamEvent,
  type ISession,
  type CouncilConfig,
  type CouncilSession,
  type CouncilReviewResult,
  type CouncilAcceptResult,
  type CouncilRejectResult,
  type InboxMessage,
  type UltraplanResult,
  type UltrareviewResult,
  type EngineCommand,
  type CommandOutcome,
  type CompactOutcome,
  type RewindTarget,
  type RewindOutcome,
  type AsideOutcome,
  type AsideSpend,
  type ContextBreakdown,
  type CostBreakdown,
  type EngineQuota,
  type EngineTurn,
  type TurnResult,
  overrideModelPricing,
  ENGINE_BINARY_NAMES,
  engineHasNativeConversation,
} from './types.js';
import {
  codexCostParts,
  codexTotalsSince,
  findCodexRollout,
  rolloutModel,
  rolloutTotals,
  rolloutTotalsBefore,
  type CodexTokenTotals,
} from './codex-rollout.js';
import { quotaEngines, readEngineQuota } from './engine-quota.js';
import {
  AGY_ALIAS_CHAINS,
  resolveAlias,
  isClaudeModel,
  lookupModel,
  resolveEngineAndModel,
  claudeGatewayMode,
} from './models.js';
import { isAgyConversationId } from './agy-conversation.js';
import { classifyUsageLimit, type UsageLimit } from './usage-limit.js';
import {
  builtinToolLimit,
  claudeToolLimits,
  failoverConfig,
  fallbackLabel,
  fallbackEnginesToolsProblem,
  newFailoverState,
  nextTarget,
  normalizeFallbackEngines,
  primaryTarget,
  normalizeFallbackTarget,
  readOnlyOn,
  pushRecord,
  retire,
  returnConfig,
  setAside,
  sumRetired,
  withRetired,
  emptyRetired,
  type FallbackTarget,
  type FailoverRecord,
  type FailoverState,
  type RetiredTotals,
} from './failover.js';
import { Council } from './council.js';
import { Fanout, type FanoutConfig, type FanoutSession, type FanoutAgentSpec } from './fanout.js';
import { AutoloopRunner, type AutoloopInputSnapshot } from './autoloop/runner.js';
import { boundedErrorReason, sanitizeSecrets } from './sanitize.js';
import { ClaudeAgentDispatcher, type ClaudeAgentDispatcherConfig } from './autoloop/dispatcher.js';
import type {
  AutoloopChatResult,
  AutoloopRoleBinding,
  AutoloopRoleBindings,
  AutoloopState,
  PushPolicy,
} from './autoloop/types.js';
import {
  DEFAULT_PUSH_POLICY,
  DEFAULT_SEND_TIMEOUT_MS,
  MAX_METRIC_HISTORY,
  validateAutoloopTimeoutConfig,
} from './autoloop/types.js';
import {
  Msg as AutoloopMsg,
  type AnyAutoloopMessage,
  type PushChannel,
  type PushLevel,
  type SendTimeoutPayload,
} from './autoloop/messages.js';
import { appendPushLog, notifyUserFallbackChain } from './autoloop/notify.js';
import { AutoloopForumBridge, type AutoloopForumTarget } from './autoloop/forum-bridge.js';
import { normalizeForumConfig, type ForumConfig } from './kernel/forum.js';
import { UltraappManager } from './ultraapp/manager.js';
import { UltraappStore, defaultStoreRoot } from './ultraapp/store.js';
import type { UltraappRouter } from './ultraapp/router.js';
import { mcpServersUnsupported, normalizeMcpServers } from './mcp-servers.js';
import {
  agentCommandProblem,
  childSessionName,
  DEFAULT_DELEGATION_CHILDREN,
  DEFAULT_DELEGATION_DEPTH,
  DELEGATE_READ_ONLY_ENV,
  DELEGATE_SERVER,
  DELEGATE_TOOLS,
  MEMBER_SERVER,
  delegateMcpLaunch,
  delegateNotice,
  delegateTarget,
  delegationBrief,
  delegationChannels,
  DelegationEndpoint,
  engineAllowed,
  modeAllowed,
  normalizeDelegation,
  waitSecondsOf,
  type DelegateToolName,
  type DelegationChannel,
  type DelegationSpec,
} from './delegation.js';
import {
  coordinatorCharter,
  memberEngineLabel,
  ownEngineAllowed,
  normalizeSwarm,
  swarmsOf,
  workerCharter,
  SWARM_ENDED,
  type SwarmMember,
  type SwarmSpec,
  type SwarmState,
} from './swarm.js';
import { SwarmRuntime, type SwarmBoardPost, type SwarmHost } from './swarm-runtime.js';
import {
  PERSIST_DISK_TTL_MS,
  DEBOUNCED_SAVE_MS,
  CLEANUP_INTERVAL_MS,
  TURN_TIMEOUT_MS,
  AUX_TIMEOUT_MS,
  GREP_HISTORY_FETCH,
  ULTRAPLAN_TIMEOUT_MS,
  STOP_SIGKILL_DELAY_MS,
  SESSION_EVENT,
  DEFAULT_HISTORY_LIMIT,
} from './constants.js';

// ─── Internal Types ──────────────────────────────────────────────────────────

/** A task a delegating session's agent handed to one of its agents (a child session or a run), and how it ended. */
interface DelegateTask {
  startedAt: number;
  /** Settles when the task does, never rejects. */
  promise: Promise<void>;
  /** What runs it, as a notice names it: the mode's verb, or the engine. */
  label: string;
  /** Calls waiting for its end now (a tool call, a round of reply blocks): a task that ends while none does sends a notice. */
  waiting: number;
  /** Stopped or interrupted from the session's side: its end sends no notice. */
  quiet?: boolean;
  done?: DelegateDone;
}

/** How a delegated task ended, as a tool call, a report and a notice give it. */
interface DelegateDone {
  ok: boolean;
  status: 'done' | 'failed' | 'budgetLimited';
  output: string;
  error?: string;
  durationMs: number;
  /** What the task spent. */
  costUsd: number;
  /** The whole reply, on disk. */
  replyPath?: string;
  structured?: unknown;
  images?: GeneratedImage[];
  videos?: GeneratedVideo[];
  branch?: string;
  changedFiles?: string[];
  mode?: ModeResult;
}

/** A job a delegating session's agent runs as a workflow run (a mode on clawo's route, a goal). */
interface DelegateRun {
  verb: ModeVerb;
  /** Set once the run has started. */
  runId?: string;
  task: DelegateTask;
  /** Cancels the run as an interrupt does: its result says it was interrupted. */
  cancel?: () => Promise<void>;
}

/** An agent of a delegating session: a child session, or a run. */
type DelegateRef =
  | { kind: 'session'; agent: string; session: string }
  | { kind: 'run'; agent: string; run: DelegateRun };

/** An agent as a delegate call lists it. */
interface DelegateInfo {
  agent: string;
  session?: string;
  runId?: string;
  engine?: EngineType;
  model?: string;
  mode?: ModeVerb;
  status: string;
  costUsd: number;
}

/** A command a delegate call names, as a send takes it; undefined for none. */
function commandArg(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('command must name an engine command, e.g. "/boost"');
  return raw.trim();
}

/**
 * Why a command an agent asks to have run is refused (`agentCommandProblem`): `command` with the
 * task it goes with, or a task that is itself a command (`/teamwork …`). `spec`: the delegating
 * session's, whose `modes` a command's mode is held to. Undefined when it may run, or none is asked for.
 */
function agentCommandOf(command: string | undefined, task: string, spec?: DelegationSpec): string | undefined {
  const text = command !== undefined ? `${command} ${task}` : leadingCommandWord(task) !== undefined ? task : undefined;
  return text === undefined ? undefined : agentCommandProblem(text, Object.values(SOURCE_NATIVE_MODES), spec);
}

/** The minutes a delegate call gives a task, held to what a mode may take; undefined for none. */
function minutesArg(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new Error('timeoutMinutes must be a number of minutes');
  }
  return Math.min(MODE_LIMITS.timeoutMinutes.max, Math.max(MODE_LIMITS.timeoutMinutes.min, Math.round(raw)));
}

/** A delegated task that failed before it had a result. */
function failedTask(err: Error, startedAt: number): DelegateDone {
  return {
    ok: false,
    status: failedStatus(err.message) === 'budgetLimited' ? 'budgetLimited' : 'failed',
    output: '',
    error: err.message,
    durationMs: Date.now() - startedAt,
    costUsd: 0,
  };
}

/** The working tree's changes from its HEAD, file by file, when `cwd` is a repository. */
async function workingChanges(cwd: string): Promise<{ base: string; files: Map<string, string> } | undefined> {
  const base = await captureBaseline(cwd).catch(() => undefined);
  if (!base) return undefined;
  const files = await changedFilesSince(cwd, base).catch(() => []);
  return { base, files: new Map(files.map((f) => [f.path, `${f.status}:${f.insertions}:${f.deletions}`])) };
}

/** The files a task changed: those whose change from the base is not what it was when the task started. */
async function changesSince(cwd: string, before: { base: string; files: Map<string, string> }): Promise<string[]> {
  const after = await changedFilesSince(cwd, before.base).catch(() => []);
  const now = new Map(after.map((f) => [f.path, `${f.status}:${f.insertions}:${f.deletions}`]));
  const changed = [...now].filter(([file, sig]) => before.files.get(file) !== sig).map(([file]) => file);
  // A change the task undid is one it made too.
  const undone = [...before.files.keys()].filter((file) => !now.has(file));
  return [...changed, ...undone];
}

/** The longest reply a delegate tool call hands back; the rest stays in the child's conversation. */
const DELEGATE_REPLY_CHARS = 20_000;

/** The messaging routes of the sessions' endpoint (`clawo msg` inside a session, its hooks). */
const MEMBER_ROUTES: ReadonlySet<string> = new Set([
  'msg/send',
  'msg/reply',
  'msg/inbox',
  'msg/read',
  'msg/who',
  'hook/claim',
]);

/** The sessions' endpoint route a session's agent starts a workflow of its own with, held to the session. */
const WORKFLOW_ROUTE = 'workflow/start';

interface ManagedSession {
  session: ISession;
  config: SessionConfig;
  /** What the session's engine processes are told of it (`CLAWO_MEMBER_*`): a plain session's only. */
  memberEnv?: Record<string, string>;
  created: string;
  lastActivity: number;
  cwd: string;
  claudeSessionId?: string;
  skipPersistence?: boolean;
  /** The Claude account the session runs under now; it changes when the session rotates. */
  account?: string;
  /**
   * Per-session send chain. Concurrent sendMessage() calls on the same session
   * MUST serialize, otherwise PersistentClaudeSession's single _streamCallbacks
   * field and shared TURN_COMPLETE listener race — the second caller would
   * receive the first caller's response. Each call awaits the previous chain
   * link, then installs its own; release happens in a finally block so a
   * thrown send still unblocks waiters.
   */
  sendChain?: Promise<unknown>;
  /**
   * Latched once cumulative spend reaches `config.maxBudgetUsd`. The gate in
   * sendMessage re-derives this from getCost() anyway; the flag exists so the
   * session listings can show *why* a session stopped accepting turns.
   */
  budgetExhausted?: boolean;
  /**
   * Rows recorded in the run ledger for this session in this process — the
   * row's `turn` index: sends, and turns the engine started itself. Not
   * `stats.turns`: on claude that counts every `user` event, one per tool-result
   * batch, so it is not an index of anything.
   */
  ledgerTurns?: number;
  /**
   * The session's stats as far as a ledger row has counted them. A send's row
   * and an engine turn's row both count from here, so a turn the engine started
   * while a send waited is not counted in the send's row as well.
   */
  ledgerMark?: LedgerSnapshot;
  /** The last turns the engine started itself, oldest first (`coding_session_status.engineTurns`). */
  engineTurns?: KeptEngineTurn[];
  /** A send waiting for the background work its turn left running (`awaitBackground`). */
  background?: BackgroundWaiter;
  /** Set once the engine said it cannot compact: `autoCompactPercent` stops trying. */
  cannotCompact?: boolean;
  /** An orchestrated send in progress: which side runs now (the executor session that does), and whether it was interrupted. */
  orchestration?: { stage: 'planner' | 'executor'; aborted: boolean; executor?: string };
  /** On a session another session's agent delegated to: its last task, running or done. */
  delegateTask?: DelegateTask;
  /** On a delegating session: how many children it has started, for their names. */
  delegateCount?: number;
  /** What the sessions that worked for it (its executor, its delegates) spent before they stopped, theirs included. */
  retiredWorkersUsd?: number;
  /** Once it has left the session it worked for: that session, and how much of its own spend is counted there. */
  retiredTo?: { owner: ManagedSession; ownUsd: number };
  /** The stop in progress, which a second one joins; its registry entry goes unless every stop asked to keep it. */
  stopping?: { done: Promise<void>; keepPersisted: boolean };
  /** On a delegating session: delegate calls starting a child now, held against `maxChildren`. */
  delegatesStarting?: number;
  /** On a delegating session: the jobs its agent delegated that run as workflow runs, by agent name. */
  delegateRuns?: Map<string, DelegateRun>;
  /**
   * The workflow runs started for the session (`RunRecord.parentSession`: a mode, a delegated job),
   * by run id, with what each had spent when last read and when it ended: they count in its tree.
   */
  runs?: Map<string, { lastUsd?: number; endedUsd?: number }>;
  /** A mode running off the session (a child, a run): what an interrupt of the session stops (`mode-runner.ts`). */
  modeInterrupt?: (reason?: string) => Promise<void>;
  /**
   * A swarm worker's turn runs as its mode or through its command (`_startSwarmRunTurn`), which
   * hands the worker its posts and reads its reply itself: the sends it makes do not.
   */
  swarmRunTurn?: boolean;
  /** How many children its modes have started, for their names. */
  modeCount?: number;
  /** Counts interrupts, so a delegate call that started a child before one does not hand it the task. */
  interrupts?: number;
  /**
   * Why the runtime interrupted the turn in flight (`interruptSession`: a person, the coordinator interrupted, the
   * swarm it works in ended): recorded as the turn's error in place of what the engine printed as its process was
   * ended. A plain stop sets none, as a stop usually follows the turn's own failure (a timeout), which stays its error.
   */
  halted?: string;
  /** The workspace the session's writing turns take turns in, once one has resolved it. */
  workspace?: string;
  /** Orchestrated sends, one at a time: each holds it for all its rounds. */
  orchestrateChain?: Promise<unknown>;
  /**
   * The conversation as sent and answered, kept for `handoffSession()`. Not the
   * engine's history buffer, which is capped by event count and loses the
   * opening request first on a long session. Created on first send.
   */
  transcript?: Transcript;
  /**
   * The rendered history of a session this one was handed off from, put in
   * front of the first message it receives. Cleared only once a send succeeds,
   * so a first turn that fails does not strand the conversation it was carrying.
   */
  pendingHandoff?: string;
  /**
   * What the session spent outside its engine's own totals: side questions
   * answered on a throwaway session of the same engine. Counted toward
   * `maxBudgetUsd` and in the session's `costUsd`, and each has its own ledger row.
   */
  sideSpendUsd?: number;
  /** The `--version` read of the CLI its engine process runs: the `engineVersion` of its ledger rows. */
  versionRead?: EngineVersionRead;
  /** The engines it moves between on usage limits (`fallbackEngines`), and the spend of those it left. */
  failover?: FailoverState;
  /**
   * The registry entry is still that of an engine the session moved away from, which holds its
   * conversation: the one it runs on has not answered a turn yet, and may never. A resume by name
   * goes back to the conversation until it has (`_entryMoved`).
   */
  entryOfLeft?: boolean;
  /**
   * What the engine processes it restarted in place counted before they stopped
   * (a new tool list, a model the engine switches only by restarting): the
   * session's spend, turns and tokens, kept as the failover's are.
   */
  restarted?: RetiredTotals;
  /**
   * While a turn of the session runs under a spend cap (`_watchTurnBudget`):
   * what the session had spent when it started, to which the turn's own
   * spend so far (`ISession.liveSpend`) is added.
   */
  liveSpendBase?: number;
}

/** The counters a ledger row is the difference of. */
type LedgerSnapshot = {
  turns: number;
  turnsSucceeded: number;
  tokensIn: number;
  tokensOut: number;
  cachedTokens: number;
  toolCalls: number;
  toolErrors: number;
  costUsd: number;
  refusalFallbacks: number;
};

/** Engine turns kept on a session for its status. */
const ENGINE_TURNS_KEPT = 5;
/** Characters of an engine turn's reply kept on the session. */
const ENGINE_TURN_TEXT_CHARS = 2_000;
/** How often a wait on background work looks again at what an event does not announce (an interrupt, a stop). */
const BACKGROUND_POLL_MS = 1_000;
/** How long a shutdown waits for remote A2A agents to take the cancels of the turns it stopped. */
const A2A_CANCEL_WAIT_MS = 2_000;
/** How many ended ACP conversations have their reported totals kept in memory. */
const ACP_TOTALS_KEPT = 500;

/** An engine turn as the session keeps it, with where its full text was written when it was. */
type KeptEngineTurn = EngineTurn & { textPath?: string };

/** A send waiting for the background work its turn left running (`awaitBackground`). */
interface BackgroundWaiter {
  /** The engine turns that ended since the send was dispatched, oldest first, with their full text. */
  turns: Array<Omit<KeptEngineTurn, 'at'>>;
  /** Called when one more has ended. */
  wake?: () => void;
  /** The spend cap over the work while the send waits for it (`_watchBackgroundBudget`). */
  budgetWatch?: LiveBudgetWatch;
}

/** Where the full text of a session's engine turns is written. */
function engineTurnsDir(name: string): string {
  return path.join(runsDir(), 'engine-turns', name.replace(/[^A-Za-z0-9_-]/g, '_'));
}

/** Write an engine turn's full text under `engineTurnsDir`; its path, or undefined when it could not be written. */
function writeEngineTurnText(name: string, text: string, at: string): string | undefined {
  try {
    const dir = engineTurnsDir(name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stem = path.join(dir, at.replace(/[:.]/g, '-'));
    for (let n = 1; ; n++) {
      const file = n === 1 ? `${stem}.md` : `${stem}-${n}.md`;
      try {
        // A reply may quote what the engine read: readable by its owner only.
        fs.writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
        return file;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
  } catch {
    return undefined;
  }
}

/**
 * An engine-initiated result as a `TurnResult`: wrappers emit one, and Claude's
 * emits the bare result event.
 */
function engineTurnOf(payload: unknown): TurnResult | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const p = payload as Record<string, unknown>;
  if (p.event && typeof p.event === 'object' && typeof p.text === 'string') return payload as TurnResult;
  const event = payload as StreamEvent;
  return { text: typeof event.result === 'string' ? event.result : '', event };
}

/** A capability the session's engine does not have: "… is not supported on <engine>". */
export class CapabilityUnsupportedError extends Error {
  override name = 'CapabilityUnsupportedError';
}

/** A command name as `session_command` takes it: without the `/`, one word. */
function commandName(command: unknown): string {
  const name = typeof command === 'string' ? command.trim().replace(/^\//, '') : '';
  if (!name || /\s/.test(name)) {
    throw new Error(`a command is one name, with or without its '/' (e.g. review), not '${String(command)}'`);
  }
  return name;
}

/** The session's `turnCommand` without its `/`, or undefined when it names none. */
function turnCommandOf(config: SessionConfig): string | undefined {
  const cmd = config.turnCommand?.trim().replace(/^\//, '').trim();
  return cmd || undefined;
}

/** What of a session's config decides how its messages run, and so cannot go with a mode. */
function modeClash(config: Partial<SessionConfig>): string | undefined {
  if (config.executor) return 'executor';
  if (config.swarm) return 'swarm';
  if (config.jsonSchema !== undefined) return 'jsonSchema';
  return undefined;
}

/**
 * Structural type for the `codex-app` engine session, exposing the app-server
 * v2 RPC methods used by the codex_interrupt/steer/fork/rollback/models tools.
 * The `interrupt` method is the discriminator for "this is a codex-app session".
 */
type CodexAppSession = ISession & {
  interrupt: () => Promise<{ interrupted: boolean }>;
  steer: (text: string) => Promise<{ steered: boolean; turnId?: string; text?: string }>;
  forkThread: () => Promise<{ threadId: string }>;
  rollback: (numTurns: number) => Promise<void>;
  listModels: () => Promise<unknown[]>;
  listThreads: (opts?: {
    cwd?: string;
    searchTerm?: string;
    archived?: boolean;
    cursor?: string;
    limit?: number;
  }) => Promise<{ data: unknown[]; nextCursor: string | null }>;
  setGoal: PersistentCodexAppServerSession['setGoal'];
  getGoal: PersistentCodexAppServerSession['getGoal'];
  clearGoal: PersistentCodexAppServerSession['clearGoal'];
};

/** `turn.completed.usage` of `codex exec --json`. */
type CodexUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cached_input_tokens?: number;
  reasoning_output_tokens?: number;
};

// ─── Cross-process visibility ───────────────────────────────────────────────
//
// There used to be two separate answers here, neither of them good. Councils
// were enumerated by reading `~/.openclaw/council-logs/*.md` and pulling the id,
// task and status out with regexes — a stub session with no responses and an
// empty config. Autoloop kept its own append-only JSONL registry at
// `~/.claw-orchestrator/autoloop-registry.jsonl`, with its own append / upsert /
// reverse-scan-dedup / rewrite-via-tmp-file implementation, because its ledgers
// lived in whichever workspace the user picked.
//
// Both are gone. Every mode is a kernel run, every run lives under one root, and
// the run store is the index — so `listRuns()` is the single answer, and it
// returns real records rather than reconstructions. Council transcripts are
// still written for humans to read; nothing parses them.

type AutoloopRoleName = 'planner' | 'coder' | 'reviewer';

interface SendTimeoutMigrationAuditRecord {
  ts: string;
  kind: 'timeout_migration';
  actor: 'operator';
  timestamp: string;
  runId: string;
  field: 'sendTimeoutMs';
  oldValue: number;
  newValue: number;
  reason: 'recoverable_send_timeout_resume' | 'stored_run_resume';
  pendingDispatchId?: string;
}

interface StoredAutoloopResumeContext {
  effectiveSendTimeoutMs: number;
  pendingDispatch: SendTimeoutPayload | null;
}

interface PreparedSendTimeoutMigrationAppend {
  fd: number;
  line: string;
}

function isSendTimeoutPayload(value: unknown): value is SendTimeoutPayload {
  if (typeof value !== 'object' || value === null) return false;
  const pending = value as Partial<SendTimeoutPayload>;
  return (
    pending.status === 'awaiting_resume' &&
    typeof pending.dispatch_id === 'string' &&
    pending.dispatch_id.length > 0 &&
    (pending.agent === 'planner' || pending.agent === 'coder' || pending.agent === 'reviewer') &&
    typeof pending.message_id === 'string' &&
    typeof pending.message_type === 'string' &&
    typeof pending.iter === 'number' &&
    typeof pending.timeout_ms === 'number' &&
    typeof pending.error === 'string'
  );
}

/**
 * Replay only timeout-resume audit rows. The original run spec remains the
 * immutable starting point; each coherent append advances the effective value.
 * Failing closed on a malformed migration prevents a corrupt audit tail from
 * accidentally authorizing a timeout decrease after process reconstruction.
 */
function readStoredAutoloopResumeContext(
  workspace: string,
  runId: string,
  originalSendTimeoutMs: unknown,
): StoredAutoloopResumeContext {
  validateAutoloopTimeoutConfig({ sendTimeoutMs: originalSendTimeoutMs as number | undefined });
  let effectiveSendTimeoutMs = (originalSendTimeoutMs as number | undefined) ?? DEFAULT_SEND_TIMEOUT_MS;
  let pendingDispatch: SendTimeoutPayload | null = null;
  const auditPath = path.join(workspace, 'tasks', runId, 'decisions.jsonl');
  if (!fs.existsSync(auditPath)) return { effectiveSendTimeoutMs, pendingDispatch };

  const lines = fs.readFileSync(auditPath, 'utf8').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      throw new Error(`Cannot safely resume Autoloop '${runId}': decisions.jsonl contains malformed JSON`);
    }
    if (row.kind === 'send_timeout' && isSendTimeoutPayload(row.payload)) {
      pendingDispatch = row.payload;
      continue;
    }
    if (row.kind === 'terminate') {
      pendingDispatch = null;
      continue;
    }
    if (row.kind !== 'timeout_migration' || row.runId !== runId || row.field !== 'sendTimeoutMs') continue;
    const oldValue = row.oldValue;
    const newValue = row.newValue;
    try {
      validateAutoloopTimeoutConfig({ sendTimeoutMs: oldValue as number });
      validateAutoloopTimeoutConfig({ sendTimeoutMs: newValue as number });
    } catch {
      throw new Error(`Cannot safely resume Autoloop '${runId}': timeout migration audit is invalid`);
    }
    if (oldValue !== effectiveSendTimeoutMs || (newValue as number) <= (oldValue as number)) {
      throw new Error(`Cannot safely resume Autoloop '${runId}': timeout migration audit chain is inconsistent`);
    }
    effectiveSendTimeoutMs = newValue as number;
    if (row.pendingDispatchId === pendingDispatch?.dispatch_id) pendingDispatch = null;
  }
  return { effectiveSendTimeoutMs, pendingDispatch };
}

/** A process's command line as `ps` prints it, or undefined when it cannot be read. */
function processCommand(pid: number): string | undefined {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 3_000 }).trim();
  } catch {
    return undefined;
  }
}

/** When a process started, epoch ms, or undefined when `ps` cannot say. */
function processStarted(pid: number): number | undefined {
  try {
    // In one locale and time zone, so every process that asks reads the same time.
    const env = { ...process.env, LC_ALL: 'C', TZ: 'UTC' };
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 3_000, env });
    const at = Date.parse(`${out.trim()} UTC`);
    return Number.isFinite(at) ? at : undefined;
  } catch {
    return undefined;
  }
}

/** What the pid file holds of an engine process, keyed `<ownerPid>:<session>` (by session name alone before that). */
interface PidEntry {
  name?: string;
  pid: number;
  ownerPid: number;
  since?: string;
  /** Its command line and start time as recorded, which tell it from another process that got its pid later. */
  command?: string;
  started?: number;
}

/** How far apart two readings of one process's start may be: Linux works it out from the boot time, to the second. */
const PROCESS_START_SLACK_MS = 2_000;

function validateSendTimeoutIncrease(value: unknown, current: number): asserts value is number {
  validateAutoloopTimeoutConfig({ sendTimeoutMs: value as number });
  if ((value as number) <= current) {
    throw new Error(`sendTimeoutMs must be strictly greater than the current effective value ${current}`);
  }
}

function encodeSendTimeoutMigration(
  migration: Omit<SendTimeoutMigrationAuditRecord, 'ts' | 'timestamp' | 'kind' | 'actor'>,
): string {
  const timestamp = new Date().toISOString();
  const record: SendTimeoutMigrationAuditRecord = {
    ts: timestamp,
    kind: 'timeout_migration',
    actor: 'operator',
    timestamp,
    ...migration,
  };
  return `${JSON.stringify(record)}\n`;
}

function appendSendTimeoutMigration(
  workspace: string,
  migration: Omit<SendTimeoutMigrationAuditRecord, 'ts' | 'timestamp' | 'kind' | 'actor'>,
): void {
  const ledgerDir = path.join(workspace, 'tasks', migration.runId);
  fs.mkdirSync(ledgerDir, { recursive: true });
  fs.appendFileSync(path.join(ledgerDir, 'decisions.jsonl'), encodeSendTimeoutMigration(migration));
}

/**
 * Hold an append-capable descriptor before a stored run is restarted. Opening
 * it is the fallible permission/path part of the append; doing that first keeps
 * an unavailable audit ledger from starting agents or changing kernel state.
 * The descriptor stays open across startup so the eventual commit cannot be
 * redirected by a path replacement.
 */
function prepareSendTimeoutMigrationAppend(
  workspace: string,
  migration: Omit<SendTimeoutMigrationAuditRecord, 'ts' | 'timestamp' | 'kind' | 'actor'>,
): PreparedSendTimeoutMigrationAppend {
  const ledgerDir = path.join(workspace, 'tasks', migration.runId);
  fs.mkdirSync(ledgerDir, { recursive: true });
  return {
    fd: fs.openSync(path.join(ledgerDir, 'decisions.jsonl'), 'a'),
    line: encodeSendTimeoutMigration(migration),
  };
}

function commitPreparedSendTimeoutMigration(prepared: PreparedSendTimeoutMigrationAppend): void {
  const expectedBytes = Buffer.byteLength(prepared.line);
  const writtenBytes = fs.writeSync(prepared.fd, prepared.line, null, 'utf8');
  if (writtenBytes !== expectedBytes) {
    throw new Error(`Could not append the complete sendTimeoutMs migration audit record`);
  }
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((entry) => typeof entry === 'string')
  );
}

function validateAutoloopCustomEngine(role: AutoloopRoleName, config: CustomEngineConfig): void {
  const label = role[0].toUpperCase() + role.slice(1);
  const raw = config as unknown as Record<string, unknown>;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${label} custom engine config must be an object`);
  }
  if (typeof raw.name !== 'string' || !raw.name.trim()) {
    throw new Error(`${label} custom engine config.name must be a non-empty string`);
  }
  if (typeof raw.bin !== 'string' || !raw.bin.trim()) {
    throw new Error(`${label} custom engine config.bin must be a non-empty string`);
  }
  if (typeof raw.args !== 'object' || raw.args === null || Array.isArray(raw.args)) {
    throw new Error(`${label} custom engine config.args must be an object`);
  }
  for (const [key, value] of Object.entries(raw.args)) {
    if (value === undefined) continue;
    if (key === 'extra') {
      if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
        throw new Error(`${label} custom engine config.args.extra must be an array of strings`);
      }
    } else if (typeof value !== 'string') {
      throw new Error(`${label} custom engine config.args.${key} must be a string`);
    }
  }
  if (raw.persistent !== undefined && typeof raw.persistent !== 'boolean') {
    throw new Error(`${label} custom engine config.persistent must be a boolean`);
  }
  if (raw.env !== undefined && !isStringRecord(raw.env)) {
    throw new Error(`${label} custom engine config.env must contain only string values`);
  }
  if (raw.permissionModes !== undefined && !isStringRecord(raw.permissionModes)) {
    throw new Error(`${label} custom engine config.permissionModes must contain only string values`);
  }
  if (raw.effortValues !== undefined && !isStringRecord(raw.effortValues)) {
    throw new Error(`${label} custom engine config.effortValues must contain only string values`);
  }
  if (
    raw.sanitizePatterns !== undefined &&
    (!Array.isArray(raw.sanitizePatterns) || raw.sanitizePatterns.some((entry) => typeof entry !== 'string'))
  ) {
    throw new Error(`${label} custom engine config.sanitizePatterns must be an array of strings`);
  }
}

function validateAutoloopRole(
  role: AutoloopRoleName,
  engine: EngineType | undefined,
  customEngine: CustomEngineConfig | undefined,
): EngineType {
  const resolved = engine ?? 'claude';
  const label = role[0].toUpperCase() + role.slice(1);
  if (!ENGINE_TYPES.includes(resolved)) {
    throw new Error(`${label} engine '${String(resolved)}' is not supported`);
  }
  if (resolved === 'custom') {
    if (!customEngine) throw new Error(`${label} custom engine config is required`);
    validateAutoloopCustomEngine(role, customEngine);
  }
  // An Autoloop role is configured by engine name alone and has no field for the
  // agent an `acp` engine starts, so the session could only fail later.
  if (resolved === 'acp') throw new Error(`${label} engine 'acp' is not supported by Autoloop`);
  if (resolved === 'a2a') throw new Error(`${label} engine 'a2a' is not supported by Autoloop`);
  return resolved;
}

/**
 * A default model for a session on `engine` that names no model, or undefined
 * to let the engine run its own default. Engines do not share a model
 * namespace, so the default goes only to an engine that runs it. The plugin's
 * `defaultModel` (`claudeTakesAny`) goes to the claude engine whatever it is,
 * proxied to the gateway when it is not a Claude model; the defaults file's
 * general `defaults.model` does not: a GPT or Gemini default there is another
 * engine's, and Claude Code would send it to Anthropic.
 */
function defaultModelFor(
  engine: EngineType,
  defaultModel: string | undefined,
  claudeTakesAny = false,
): string | undefined {
  if (!defaultModel || (engine === 'claude' && claudeTakesAny)) return defaultModel;
  const owner = resolveEngineAndModel(defaultModel).engine;
  return owner === (engine === 'codex-app' ? 'codex' : engine) ? defaultModel : undefined;
}

function validateAutoloopEffort(role: AutoloopRoleName, effort: EffortLevel | undefined): void {
  if (effort === undefined) return;
  const label = role[0].toUpperCase() + role.slice(1);
  if (!EFFORT_LEVELS.includes(effort)) {
    throw new Error(`${label} effort '${String(effort)}' is not supported`);
  }
}

/** True when path is under tasks/<id>/ and tasks/<id>/goal.json is a regular file. */
function isMarkedAutoloopLedgerPath(workspace: string, filePath: string): boolean {
  const parts = filePath.split('/');
  if (parts.length < 3 || parts[0] !== 'tasks') return false;
  for (const seg of parts) {
    if (seg === '' || seg === '.' || seg === '..') return false;
  }
  const id = parts[1]!;
  try {
    return fs.statSync(path.join(workspace, 'tasks', id, 'goal.json')).isFile();
  } catch {
    return false;
  }
}

/** Porcelain XY allowed for a marked ledger: untracked or index-clean worktree mod. */
function isAllowedAutoloopLedgerStatus(x: string, y: string): boolean {
  return (x === '?' && y === '?') || (x === ' ' && y === 'M');
}

/** True for an index gitlink, false for an ordinary path, null when Git cannot answer. */
/**
 * Environment for the Git reads in this module: C locale, and never the server's
 * credential, because repository config such as `core.fsmonitor` can run a
 * command from the workspace.
 */
function gitReadEnv(): NodeJS.ProcessEnv {
  return withoutServerCredential({ ...process.env, LC_ALL: 'C' });
}

function isTrackedGitlink(workspace: string, filePath: string): boolean | null {
  try {
    const record = execFileSync(
      'git',
      ['--literal-pathspecs', '-C', workspace, 'ls-files', '--stage', '-z', '--', filePath],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: gitReadEnv(),
      },
    );
    return record.startsWith('160000 ');
  } catch {
    return null;
  }
}

/**
 * `git status` paths are repo-root-relative. Strip a verified `--show-prefix` so
 * ledger checks see workspace-relative paths. Null = outside the workspace.
 */
function workspaceRelativePorcelainPath(repoRelPath: string, prefix: string): string | null {
  if (prefix.length === 0) return repoRelPath;
  if (!repoRelPath.startsWith(prefix)) return null;
  return repoRelPath.slice(prefix.length);
}

/**
 * Read and verify `rev-parse --show-prefix` against toplevel↔workspace relative
 * path. Returns null when verification fails (caller fail-closes as dirty).
 */
function readVerifiedGitShowPrefix(workspace: string): string | null {
  try {
    const toplevel = execFileSync('git', ['-C', workspace, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      env: withoutServerCredential(process.env),
      stdio: ['ignore', 'pipe', 'pipe'],
    }).replace(/\r?\n$/, '');
    const prefix = execFileSync('git', ['-C', workspace, 'rev-parse', '--show-prefix'], {
      encoding: 'utf8',
      env: withoutServerCredential(process.env),
      stdio: ['ignore', 'pipe', 'pipe'],
    }).replace(/\r?\n$/, '');
    const resolvedTop = fs.realpathSync(toplevel);
    const resolvedWs = fs.realpathSync(workspace);
    const rel = path.relative(resolvedTop, resolvedWs);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
    const expected = rel === '' ? '' : `${rel.split(path.sep).join('/')}/`;
    return expected === prefix ? prefix : null;
  } catch {
    return null;
  }
}

/** Only this deterministic git failure means a non-repository workspace. */
function isNotGitRepositoryError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const stderr = (err as { stderr?: string | Buffer }).stderr;
  const text = typeof stderr === 'string' ? stderr : Buffer.isBuffer(stderr) ? stderr.toString('utf8') : '';
  const lines = text.trim().split(/\r?\n/);
  if (lines.length === 1) {
    return lines[0] === 'fatal: not a git repository (or any of the parent directories): .git';
  }
  return (
    lines.length === 2 &&
    /^fatal: not a git repository \(or any parent up to mount point .+\)$/.test(lines[0]!) &&
    lines[1] === 'Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).'
  );
}

/**
 * Parse `git status --porcelain=v1 -z` output. Returns true when any record must
 * refuse autoloopStart. Ignore only status exactly `??` or index-clean ` M`
 * under a marked ledger (after normalizing repo-root paths with a verified
 * show-prefix).
 */
function porcelainHasDisallowedAutoloopDirt(workspace: string, porcelain: string, prefix: string): boolean {
  if (porcelain.length === 0) return false;
  let i = 0;
  while (i < porcelain.length) {
    if (i + 3 > porcelain.length) return true;
    const x = porcelain[i]!;
    const y = porcelain[i + 1]!;
    if (porcelain[i + 2] !== ' ') return true;
    i += 3;
    const nul = porcelain.indexOf('\0', i);
    if (nul < 0) return true;
    const repoRelPath = porcelain.slice(i, nul);
    i = nul + 1;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const nul2 = porcelain.indexOf('\0', i);
      if (nul2 < 0) return true;
      i = nul2 + 1;
      return true;
    }
    const filePath = workspaceRelativePorcelainPath(repoRelPath, prefix);
    if (filePath === null || !isAllowedAutoloopLedgerStatus(x, y) || !isMarkedAutoloopLedgerPath(workspace, filePath)) {
      return true;
    }
    // Porcelain v1 -z collapses every kind of submodule dirt to worktree `M`.
    // Never let a gitlink inherit the ordinary ledger-file ` M` exception.
    if (x === ' ' && y === 'M' && isTrackedGitlink(workspace, filePath) !== false) return true;
  }
  return false;
}

/** Fixed generic refusal — no runId, path, file bytes, or git stderr. */
const AUTOLOOP_LEDGER_ISOLATION_ERROR = 'Autoloop could not isolate the run ledger from Git';

function refuseAutoloopLedgerIsolation(): never {
  throw new Error(AUTOLOOP_LEDGER_ISOLATION_ERROR);
}

/** Ensure absPath is a real directory (not a symlink); mkdir non-recursively if missing. */
function ensureRealAutoloopDir(absPath: string): void {
  if (!fs.existsSync(absPath)) fs.mkdirSync(absPath);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(absPath);
  } catch {
    refuseAutoloopLedgerIsolation();
  }
  if (!st.isDirectory() || st.isSymbolicLink()) refuseAutoloopLedgerIsolation();
}

/**
 * After dirty refusal: create `tasks/<runId>/.gitignore` (`*`) and prove via
 * check-ignore. Never deletes ledger state. Invalid runIds skip (kernel rejects).
 */
function ensureAutoloopRunLedgerIgnored(workspace: string, runId: string): void {
  if (!isValidRunId(runId)) return;
  const relLedger = path.posix.join('tasks', runId);
  const gitEnv = gitReadEnv();
  let tracked: string;
  try {
    tracked = execFileSync('git', ['-C', workspace, '--literal-pathspecs', 'ls-files', '-z', '--', relLedger], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: gitEnv,
    });
  } catch {
    refuseAutoloopLedgerIsolation();
  }
  if (tracked.length > 0) refuseAutoloopLedgerIsolation();

  const tasksAbs = path.join(workspace, 'tasks');
  const ledgerAbs = path.join(tasksAbs, runId);
  try {
    ensureRealAutoloopDir(tasksAbs);
    ensureRealAutoloopDir(ledgerAbs);
    if (fs.realpathSync(ledgerAbs) !== path.join(fs.realpathSync(workspace), 'tasks', runId)) {
      refuseAutoloopLedgerIsolation();
    }
  } catch (err) {
    if (err instanceof Error && err.message === AUTOLOOP_LEDGER_ISOLATION_ERROR) throw err;
    refuseAutoloopLedgerIsolation();
  }

  const ignoreAbs = path.join(ledgerAbs, '.gitignore');
  try {
    const fd = fs.openSync(ignoreAbs, 'wx');
    try {
      fs.writeFileSync(fd, '*\n');
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') refuseAutoloopLedgerIsolation();
    try {
      const st = fs.lstatSync(ignoreAbs);
      if (!st.isFile() || st.isSymbolicLink()) refuseAutoloopLedgerIsolation();
      const bytes = fs.readFileSync(ignoreAbs, 'utf8');
      if (bytes !== '*' && bytes !== '*\n' && bytes !== '*\r\n') refuseAutoloopLedgerIsolation();
    } catch (inner) {
      if (inner instanceof Error && inner.message === AUTOLOOP_LEDGER_ISOLATION_ERROR) throw inner;
      refuseAutoloopLedgerIsolation();
    }
  }

  // check-ignore rejects --literal-pathspecs; valid runIds have no pathspec magic.
  for (const probe of [
    `${relLedger}/.gitignore`,
    `${relLedger}/chat.jsonl`,
    `${relLedger}/decisions.jsonl`,
    `${relLedger}/iter/0/verdict.json`,
    `${relLedger}/reviewer_sandbox/prior_verdict.json`,
  ]) {
    try {
      execFileSync('git', ['-C', workspace, 'check-ignore', '-q', '--', probe], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: gitEnv,
      });
    } catch {
      refuseAutoloopLedgerIsolation();
    }
  }
}

/**
 * Fresh-start workspace boundary shared by `autoloopStart` and a fresh workflow
 * `autoloop` boot: refuse a dirty Git worktree, then isolate the run ledger.
 * `invalidRunId: 'defer'` skips isolation for invalid ids (direct start — the
 * kernel rejects them). `'refuse'` fails closed with the fixed isolation error
 * (fresh workflow path — config.runId is not the kernel run id).
 */
function applyAutoloopFreshStartBoundary(
  workspace: string,
  runId: string,
  opts: { invalidRunId: 'defer' | 'refuse' },
): void {
  // Refuse a dirty git worktree before the run directory or Planner exists.
  // --no-optional-locks: this check only reads, so it must not refresh and
  // rewrite .git/index under index.lock, which a commit running in the same
  // repository at that moment would then fail on.
  // --porcelain=v1 -z keeps paths literal (spaces/quotes). --untracked-files=all
  // overrides status.showUntrackedFiles=no, while --ignore-submodules=none
  // prevents repository config from hiding submodule dirt; do not pass
  // --ignored. Only the deterministic not-a-git-repository error allows the
  // start; every other status failure rejects. Do not raise maxBuffer:
  // ENOBUFS or already-nonempty stdout means dirt. Untracked (??) or
  // index-clean worktree mods
  // (` M`) under tasks/<id>/ are ignored only when tasks/<id>/goal.json is a
  // regular file — every other status (staged/rename/copy/delete/conflict/
  // malformed) rejects.
  // Nested workspaces: status paths are repo-root-relative; strip a verified
  // `rev-parse --show-prefix` before the ledger check; paths outside the
  // workspace still refuse.
  const dirtyStartError = new Error('Autoloop workspace has uncommitted changes; commit or stash them before starting');
  let porcelain = '';
  let inGitRepository = false;
  try {
    porcelain = execFileSync(
      'git',
      [
        '--no-optional-locks',
        '-C',
        workspace,
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--ignore-submodules=none',
      ],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: gitReadEnv(),
      },
    );
    inGitRepository = true;
  } catch (err) {
    const e = err as { code?: string; stdout?: string | Buffer };
    const partial =
      typeof e.stdout === 'string' ? e.stdout : Buffer.isBuffer(e.stdout) ? e.stdout.toString('utf8') : '';
    if (e.code === 'ENOBUFS' || partial.trim() !== '' || !isNotGitRepositoryError(err)) {
      throw dirtyStartError;
    }
    porcelain = '';
  }
  if (porcelain.length > 0) {
    const prefix = readVerifiedGitShowPrefix(workspace);
    if (prefix === null || porcelainHasDisallowedAutoloopDirt(workspace, porcelain, prefix)) {
      throw dirtyStartError;
    }
  }
  // Run-local ledger isolation: tasks/<runId>/.gitignore (*) + check-ignore proof.
  // Git workspaces only; skips invalid ids so kernel.start rejects them unchanged.
  if (inGitRepository) {
    if (!isValidRunId(runId)) {
      if (opts.invalidRunId === 'refuse') refuseAutoloopLedgerIsolation();
      return;
    }
    ensureAutoloopRunLedgerIgnored(workspace, runId);
  }
}

/**
 * The tool calls a turn's `result` event says the engine refused, normalized.
 *
 * Read defensively: the field is Claude Code's, and a persistent `custom`
 * engine emits a result event of its own shape, so anything that is not an
 * array of objects naming a tool is ignored rather than trusted.
 */
/** Images or videos an engine attached to its result event as `generated_images` / `generated_videos`. */
function readGeneratedMedia(
  evt: Record<string, unknown> | undefined,
  field: 'generated_images' | 'generated_videos',
): GeneratedImage[] {
  const raw = evt?.[field];
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (i): i is GeneratedImage => !!i && typeof i === 'object' && typeof (i as GeneratedImage).path === 'string',
  );
}

function readPermissionDenials(evt: Record<string, unknown> | undefined): PermissionDenial[] {
  const raw = evt?.permission_denials;
  if (!Array.isArray(raw)) return [];
  const out: PermissionDenial[] = [];
  for (const d of raw) {
    if (!d || typeof d !== 'object') continue;
    const r = d as Record<string, unknown>;
    if (typeof r.tool_name !== 'string') continue;
    out.push({
      toolName: r.tool_name,
      ...(typeof r.tool_use_id === 'string' ? { toolUseId: r.tool_use_id } : {}),
      ...('tool_input' in r ? { input: r.tool_input } : {}),
    });
  }
  return out;
}

/** Fixed refusal when a non-fresh boot cannot trust the closed-ledger prefix. */
const AUTOLOOP_CLOSED_LEDGER_REFUSAL = 'Autoloop resume refused: ledger closed-prefix is incomplete or malformed';

const REVIEWER_DECISIONS = new Set(['advance', 'hold', 'rollback']);

type ClosedLedgerRestore = { iter: number; metric_history: number[] };

/**
 * One-reader closed-ledger restore for non-fresh `_bootAutoloop`.
 *
 * Derives typed `iter` / `metric_history` from the contiguous valid closed
 * prefix starting at 0. Checkpoint bytes are never progress authority.
 * Returns null when there is no valid prefix (legacy lone verdict, empty).
 * Throws {@link AUTOLOOP_CLOSED_LEDGER_REFUSAL} on gap / malformed tail.
 */
/** Canonical numeric iter directory names — no leading zeros. */
const CLOSED_LEDGER_ITER_DIR = /^(0|[1-9][0-9]*)$/;

function readClosedLedgerRestore(ledgerDir: string): ClosedLedgerRestore | null {
  const iterRoot = path.join(ledgerDir, 'iter');
  if (!fs.existsSync(iterRoot)) return null;

  let numericDirs: number[];
  try {
    numericDirs = fs
      .readdirSync(iterRoot)
      .filter((name) => CLOSED_LEDGER_ITER_DIR.test(name))
      .map((name) => Number(name))
      .sort((a, b) => a - b);
  } catch {
    return null;
  }
  if (numericDirs.length === 0) return null;
  const present = new Set(numericDirs);

  const metrics: number[] = [];
  let i = 0;
  for (;;) {
    const iterDir = path.join(iterRoot, String(i));
    if (!fs.existsSync(iterDir)) {
      // K=-1 / no valid closed prefix: never refuse on higher dirs (base Planner-only).
      if (i === 0) return null;
      for (const j of present) {
        if (j > i) throw new Error(AUTOLOOP_CLOSED_LEDGER_REFUSAL);
      }
      break;
    }

    const directivePath = path.join(iterDir, 'directive.json');
    const verdictPath = path.join(iterDir, 'verdict.json');
    const hasDirective = fs.existsSync(directivePath);
    const hasVerdict = fs.existsSync(verdictPath);

    if (!hasDirective) {
      if (hasVerdict) {
        // Legacy lone verdict (or directive-less "closed" appearance).
        if (i === 0) return null;
        throw new Error(AUTOLOOP_CLOSED_LEDGER_REFUSAL);
      }
      // Empty/non-closed at 0: prefixless compat before any gap check.
      if (i === 0) return null;
      for (const j of present) {
        if (j > i) throw new Error(AUTOLOOP_CLOSED_LEDGER_REFUSAL);
      }
      break;
    }

    if (!hasVerdict) {
      // Open / directive-only / committed-without-review tail at i.
      // No closed prefix yet: return null before gap checks (open0+lateriter1 compat).
      if (i === 0) return null;
      for (const j of present) {
        if (j > i) throw new Error(AUTOLOOP_CLOSED_LEDGER_REFUSAL);
      }
      const history =
        metrics.length > MAX_METRIC_HISTORY ? metrics.slice(metrics.length - MAX_METRIC_HISTORY) : metrics.slice();
      return { iter: i, metric_history: history };
    }

    let raw: string;
    try {
      raw = fs.readFileSync(verdictPath, 'utf8');
    } catch {
      // Prefixless unreadable verdict at 0: no-restore / no-refusal (base compat).
      if (i === 0) return null;
      throw new Error(AUTOLOOP_CLOSED_LEDGER_REFUSAL);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      if (i === 0) return null;
      throw new Error(AUTOLOOP_CLOSED_LEDGER_REFUSAL);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      if (i === 0) return null;
      throw new Error(AUTOLOOP_CLOSED_LEDGER_REFUSAL);
    }
    const verdict = parsed as Record<string, unknown>;
    if (verdict.iter !== i) {
      if (i === 0) return null;
      throw new Error(AUTOLOOP_CLOSED_LEDGER_REFUSAL);
    }
    if (typeof verdict.decision !== 'string' || !REVIEWER_DECISIONS.has(verdict.decision)) {
      if (i === 0) return null;
      throw new Error(AUTOLOOP_CLOSED_LEDGER_REFUSAL);
    }
    if (typeof verdict.metric === 'number' && Number.isFinite(verdict.metric)) {
      metrics.push(verdict.metric);
    }
    i += 1;
  }

  if (i === 0) return null;
  const history =
    metrics.length > MAX_METRIC_HISTORY ? metrics.slice(metrics.length - MAX_METRIC_HISTORY) : metrics.slice();
  return { iter: i, metric_history: history };
}

/**
 * Stop a session's running turn by the means its engine has: the Claude CLI's `interrupt` control request
 * (`interruptTurn`), codex app-server's turn/interrupt (`interrupt`), or, for an engine that runs a process
 * per turn (agy and the other one-shot engines), that process ended (`interruptRun`; the conversation id is
 * kept, so the next send carries on), and an ACP or A2A agent's own cancel (`interruptRun` too: `session/cancel`,
 * `CancelTask`). `interrupted: false`: no turn was running.
 */
export async function interruptRunning(session: unknown, engine: string): Promise<{ interrupted: boolean }> {
  const s = session as {
    isBusy?: boolean;
    turnRunning?: boolean;
    interruptTurn?: () => boolean;
    interrupt?: () => Promise<{ interrupted: boolean }>;
    interruptRun?: () => boolean;
  };
  // Each engine decides from its own record of the running turn, not from `isBusy`, which only a send
  // that waits sets: a goal's turns and inbox deliveries run with nobody waiting.
  // A one-shot engine: the turn's process.
  if (typeof s.interruptRun === 'function') return { interrupted: s.interruptRun() };
  if (typeof s.interruptTurn === 'function') {
    // The Claude CLI takes an interrupt between turns too, and the answer would say a turn was stopped:
    // ask only while one runs.
    const running = typeof s.turnRunning === 'boolean' ? s.turnRunning : s.isBusy !== false;
    return { interrupted: running ? s.interruptTurn() : false };
  }
  // codex app-server: its current turn id, a goal loop's turn included.
  if (typeof s.interrupt === 'function') return await s.interrupt();
  throw new Error(`An ${engine} session can't be interrupted`);
}

/** `dir`, checked as a working directory, when it is a directory on this machine: its caller may be on another. */
function existingDir(dir: string | undefined): string | undefined {
  return dir && fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? sanitizeCwd(dir) : undefined;
}

export class SessionManager {
  private sessions = new Map<string, ManagedSession>();
  /** Goal adapters over `claude` sessions, by session name; dropped when the session stops. */
  private _claudeGoals = new Map<string, ClaudeGoalSession | TurnGoalSession>();
  /** By session: what clawo's goal loop sends to on a session whose turns go through a command (`_turnGoalHost`). */
  private _commandGoalHosts = new WeakMap<ISession, TurnGoalHost>();
  /** Engines' own goal adapters (`nativeGoal`), by session name, with the session each was made over. */
  private _nativeGoals = new Map<string, { host: ISession; adapter: GoalSession & { detach?(): void } }>();
  /** Writing sessions in one workspace take turns (src/workspace-lock.ts). */
  private readonly _workspaceLocks: WorkspaceLocks;
  /** The delegation endpoint, started when the first delegating session starts. */
  private _delegation?: DelegationEndpoint;
  /** The swarms coordinators run, by coordinator session (src/swarm-runtime.ts). */
  private _swarms = new Map<string, SwarmRuntime>();
  /** Each session's goal surface, holding its workspace while the goal is active. */
  private _heldGoals = new Map<string, WorkspaceHeldGoal>();
  private _pendingSessions = new Map<string, Promise<SessionInfo>>();
  /**
   * What each ended ACP session's agent had reported for its conversation, by the agent's session id: a goal
   * reopens one under another name, and its sessions are not in the registry.
   */
  private _acpTotals = new Map<string, AcpTotals>();
  /** What ends each engine start still running, by session name: not in `sessions`, it can hang there. */
  private _startStops = new Map<string, () => void>();
  /**
   * Starts that passed the capacity check and are not in `sessions` yet. The
   * check runs before the first await and a session enters the map only after
   * its process is up, so without this every start launched in the same tick —
   * a fan-out's agents — passed it, and the cap limited nothing.
   */
  private _startsInFlight = 0;
  /** Set once `shutdown()` stops the sessions: none starts after that. */
  private _closed = false;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private pluginConfig: PluginConfig;
  private persistedSessions: Map<string, PersistedSession>;
  private _debouncedSave: () => void;
  private _proxyServer: http.Server | null = null;
  private _proxyPort: number | null = null;
  /** Per-process secret every request to the auto-proxy must carry as its first path segment. */
  private _proxyToken: string | null = null;
  /** In-flight proxy startup, so concurrent callers share one server. */
  private _proxyStartPromise: Promise<number | null> | null = null;
  private _activePids = new Map<string, number>();
  /**
   * Each recorded pid's start time and command line when it was recorded. An
   * orphan is killed only if it is still that process, whatever binary it runs
   * (an ACP agent's or a custom engine's is no fixed name).
   */
  private _pidMarks = new Map<number, Pick<PidEntry, 'command' | 'started'>>();
  private _circuitBreaker = new CircuitBreaker();
  /** Messages between plain sessions, on this manager's session forum (made by the first message). */
  private _messaging: Messaging;
  /** cwd → detected language, so the manifest probe runs once per directory. */
  private _repoLangCache = new Map<string, string | undefined>();
  private logger: Logger;
  private _ultraappManager: UltraappManager | null = null;
  private _ultraappRouter: UltraappRouter | null = null;
  private _ultraappRuntimeMode: 'host' | 'docker' = 'host';

  constructor(config?: Partial<PluginConfig>, logger?: Logger) {
    this.logger = logger || createConsoleLogger('SessionManager');
    // The session forum of this manager, `fm-sessions-<pid>-<start>`: its id now, its files with the first message.
    this._messaging = new Messaging({ logger: this.logger });
    // This process delivers to the agents in terminals while it holds the forum's delivery lease.
    this._messaging.startTtyDelivery();
    this._workspaceLocks = new WorkspaceLocks({ logger: this.logger });
    this.pluginConfig = {
      // CLAUDE_BIN is what PersistentClaudeSession already honours when it gets no
      // explicit binary; the manager always passed one, so the variable was dead.
      claudeBin: config?.claudeBin || process.env.CLAUDE_BIN || 'claude',
      defaultModel: config?.defaultModel,
      defaultPermissionMode: config?.defaultPermissionMode || 'acceptEdits',
      defaultEffort: config?.defaultEffort || 'auto',
      maxConcurrentSessions: config?.maxConcurrentSessions || 5,
      sessionTtlMinutes: config?.sessionTtlMinutes || 120,
    };

    // Apply pricing overrides if provided
    if (config?.pricingOverrides) {
      overrideModelPricing(config.pricingOverrides);
    }

    // Load persisted session registry from disk
    this._persistStamp = persistStamp();
    this.persistedSessions = loadPersistedSessions();
    // Clean up orphaned child processes from a previous unclean exit
    this._cleanupOrphanedPids();
    // Debounced async writer — at most one write per 5 seconds on hot paths
    this._debouncedSave = makeDebounced(() => this._savePersisted(), DEBOUNCED_SAVE_MS);

    // Start TTL cleanup timer
    this.cleanupTimer = setInterval(() => this._cleanupIdleSessions(), CLEANUP_INTERVAL_MS);
  }

  /**
   * Lazily-constructed ultraapp manager. The ultraapp manager itself uses
   * `this` as its session-manager dependency; building it lazily avoids any
   * circular initialisation concerns.
   */
  getUltraappManager(): UltraappManager {
    if (!this._ultraappManager) {
      this._ultraappManager = new UltraappManager({
        store: new UltraappStore(defaultStoreRoot()),
        sessionManager: this,
        router: this._ultraappRouter ?? undefined,
        runtimeMode: this._ultraappRuntimeMode,
        // The same kernel every other mode runs on, so an ultraapp build is a
        // run like any other: listed by `workflow_list`, visible in the Runs
        // tab, owned by one process, and resumable at a node boundary.
        kernel: this.kernel,
      });
    }
    return this._ultraappManager;
  }

  /**
   * Inject a started UltraappRouter so deploy + lifecycle wiring becomes
   * available. Must be called BEFORE the first `getUltraappManager()` call —
   * the manager is constructed lazily and reads the router reference at that
   * point. Production: bin/cli.ts wires this. Tests: leave unset to keep
   * v0.2-style "build-complete is resting state" behaviour.
   */
  setUltraappRouter(router: UltraappRouter): void {
    if (this._ultraappManager) {
      throw new Error('setUltraappRouter must be called before getUltraappManager');
    }
    this._ultraappRouter = router;
  }

  /**
   * Pick the ultraapp runtime mode. 'host' (default) spawns the generated
   * app as a regular Node process — works anywhere Node works, no Docker
   * required. 'docker' uses `docker build` + `docker run` for isolation,
   * intended for shared production hosts. Must be called before the first
   * `getUltraappManager()` call.
   */
  setUltraappRuntimeMode(mode: 'host' | 'docker'): void {
    if (this._ultraappManager) {
      throw new Error('setUltraappRuntimeMode must be called before getUltraappManager');
    }
    this._ultraappRuntimeMode = mode;
  }

  // ─── Session Lifecycle ─────────────────────────────────────────────────

  /**
   * `defaultCwd`: where the caller is, used in place of this process's own directory when neither the
   * call nor the resume registry names one. Not part of the session's config.
   */
  async startSession(config: Partial<SessionConfig> & { name?: string; defaultCwd?: string }): Promise<SessionInfo> {
    const name = config.name || `session-${Date.now()}`;
    const compactAt = config.autoCompactPercent;
    if (compactAt !== undefined && !(Number.isFinite(compactAt) && compactAt >= 1 && compactAt <= 99)) {
      throw new Error('autoCompactPercent must be a number from 1 to 99');
    }
    if (
      config.turnCommand !== undefined &&
      (typeof config.turnCommand !== 'string' || !turnCommandOf(config as SessionConfig))
    ) {
      throw new Error('turnCommand must name an engine command, e.g. /boost');
    }
    if (config.engine !== undefined) refuseUnknownEngine(config.engine);
    if (this._closed) throw new Error(`Session '${name}' was not started: its session manager has shut down`);

    // Check pending first — a concurrent caller may have already started creation
    const pending = this._pendingSessions.get(name);
    if (pending) return { ...(await pending), existing: true };

    if (this.sessions.has(name)) {
      const existing = this.sessions.get(name)!;
      if (!existing.session.isReady) {
        await this._withSendChain(name, existing, () => this._reviveEngine(name, existing));
      }
      return { ...this._toSessionInfo(name, existing), existing: true };
    }

    // Create the promise and register it in _pendingSessions BEFORE any async work,
    // so concurrent callers arriving between now and completion see the pending entry.
    const promise = this._doStartSession(name, config);
    this._pendingSessions.set(name, promise);
    try {
      return await promise;
    } finally {
      this._pendingSessions.delete(name);
    }
  }

  /** Session slots a new start could take right now. */
  freeSessionSlots(): number {
    return Math.max(0, this.pluginConfig.maxConcurrentSessions - this.sessions.size - this._startsInFlight);
  }

  private async _doStartSession(
    name: string,
    config: Partial<SessionConfig> & { name?: string; defaultCwd?: string },
  ): Promise<SessionInfo> {
    if (this.freeSessionSlots() === 0) {
      throw new Error(`Max concurrent sessions (${this.pluginConfig.maxConcurrentSessions}) reached`);
    }
    this._startsInFlight++;
    let reserved = true;
    // Released at the moment the session enters the map, in the same tick, so no
    // other start ever sees it counted twice; or when the start fails.
    const release = () => {
      if (reserved) {
        reserved = false;
        this._startsInFlight--;
      }
    };
    try {
      return await this._startReservedSession(name, config, release);
    } finally {
      release();
    }
  }

  /**
   * `replaces`: the started session goes into an existing managed session instead of a new one
   * (`_failOver`, `_restartEngine`), which keeps its send chain, record and ledger. Throws
   * `SessionStoppedError`, with the new engine stopped, when that session was stopped meanwhile.
   * `newConversation`: the registry's entry is another engine's, and nothing is taken from it.
   */
  private async _startReservedSession(
    name: string,
    { defaultCwd, ...config }: Partial<SessionConfig> & { name?: string; defaultCwd?: string },
    release: () => void,
    replaces?: { managed: ManagedSession; adopt: (fresh: ManagedSession) => void; newConversation?: boolean },
  ): Promise<SessionInfo> {
    // Auto-resume: if we have a persisted claudeSessionId for this name, inject it.
    // Skip when the caller asked for no persistence — either spelling. This read
    // used to be `skipPersistence` alone, through a cast, and that field is set
    // only by in-process callers (openai-compat bridge, ACP adapter); everything
    // that arrives over the CLI (`--skip-persistence`) or the MCP tool spells it
    // `noSessionPersistence`, so those sessions were written to the registry and
    // auto-resumed on the next start under the same name.
    const skipPersist = !!(config.skipPersistence || config.noSessionPersistence);
    // Another process may have used the name since. A session of this one's goes on from what it holds.
    if (!skipPersist && !replaces) this._refreshPersisted();
    const persisted =
      skipPersist || replaces?.newConversation || replaces?.managed.entryOfLeft
        ? undefined
        : this.persistedSessions.get(name);
    // Unified: only use resumeSessionId (claudeResumeId is an internal alias, not exposed)
    // The defaults file (src/clawo-config.ts) decides what a caller leaves out:
    // the engine, then that engine's other fields.
    // A registry entry whose engine is none this version knows is read as naming none.
    const persistedEngine = persisted?.engine && ENGINE_TYPES.includes(persisted.engine) ? persisted.engine : undefined;
    const engine: EngineType = config.engine || persistedEngine || defaultEngine();
    const { fields: configured, generalModel } = sessionDefaults(engine);
    // A resume id belongs to the engine that issued it. A start under the same
    // name on another engine (an Autoloop role rebound to a new engine) begins a
    // new conversation instead of handing that engine a foreign id.
    // So is one of another agent of an engine that runs several.
    const agentField = engine in AGENT_FIELDS ? AGENT_FIELDS[engine as keyof typeof AGENT_FIELDS] : undefined;
    const persistedAgent = agentField && persistedEngine === engine ? persisted?.[agentField] : undefined;
    const agent = agentField && (config[agentField] ?? persistedAgent);
    const own =
      persisted && (persisted.engine ?? 'claude') === engine && (!persistedAgent || agent === persistedAgent)
        ? persisted
        : undefined;
    const resumeId = config.resumeSessionId ?? own?.claudeSessionId;

    // ORDER IS LOAD-BEARING — do not "fix" it by moving `...config` up.
    //
    // Object spread copies own keys even when their value is `undefined`, so any
    // key the caller sets EXPLICITLY (even to undefined) wins over the resolved
    // fallbacks above it. That is deliberate: the autoloop dispatcher passes
    // `model: undefined` for a non-Claude role to mean "use that engine's own
    // default", which must NOT be replaced by the Claude-shaped global default;
    // likewise `sandboxMode: undefined` means "no sandbox". Callers that simply
    // omit a key (MCP session_start, HTTP /session/start, auto-resume by name)
    // leave it absent, so the persisted/default fallback below still applies.
    // The model is the exception: its chain below gives an engine only a model it
    // runs (the defaults file's `engines.<engine>.model`, a general default that
    // fits it), so an explicit `model: undefined` (a fan-out, council or workflow
    // agent that names none, an autoloop role) still takes that engine's own
    // default, and the Claude-shaped global default stays off other engines.
    const model =
      config.model ||
      // A registry entry's model is its engine's: a session restarted on another engine does not take it.
      own?.model ||
      configured.model ||
      defaultModelFor(engine, generalModel) ||
      defaultModelFor(engine, this.pluginConfig.defaultModel, true);
    const worksFor = config.executorOf ?? config.delegatedBy;
    // Started for another session's work, which holds it: as above, a swarm's worker, and an agent of
    // a run started for a session (a mode, a delegated job).
    const startedFor = worksFor ?? config.swarmOf ?? this._runParentOf(config.ownerRunId);
    // Nor does it take the defaults' permissions or directories: how far it may go and where it may write are
    // its parent's to give (`childLimits`), and a default allow rule, directory or permission mode would take it
    // past a parent that holds it short of them. Its instruction directories are its parent's.
    const defaults = startedFor ? withoutReach(configured) : configured;
    const parentDirs = startedFor ? this.sessions.get(startedFor)?.config.instructionDirs : undefined;
    // The caller's launcher holds everything started for the session it was put on, whoever starts it: it may
    // be the only sandbox the session has. A run keeps it on its record, as it may outlive that session.
    const direct = worksFor ?? config.swarmOf;
    const heldLauncher =
      direct !== undefined
        ? this.sessions.get(direct)?.config.launcher
        : config.ownerRunId
          ? this._kernel?.get(config.ownerRunId)?.permissionLimits?.launcher
          : undefined;
    const fullConfig: SessionConfig = {
      // Configured defaults first: anything below, and anything the caller set,
      // goes over them.
      ...defaults,
      ...(parentDirs?.length ? { instructionDirs: parentDirs } : {}),
      name,
      cwd: config.cwd || persisted?.cwd || existingDir(defaultCwd) || process.cwd(),
      permissionMode: config.permissionMode || defaults.permissionMode || this.pluginConfig.defaultPermissionMode,
      effort: config.effort || configured.effort || this.pluginConfig.defaultEffort,
      sandboxMode: config.sandboxMode ?? persisted?.sandboxMode ?? defaults.sandboxMode,
      autoCompactPercent: config.autoCompactPercent ?? persisted?.autoCompactPercent ?? configured.autoCompactPercent,
      chrome: config.chrome ?? persisted?.chrome ?? configured.chrome,
      claudeAccount: config.claudeAccount ?? persisted?.claudeAccount ?? configured.claudeAccount,
      // A session that works for another (an executor, an agent another session delegated to, a
      // swarm's worker, an agent of a run started for a session) takes neither from the defaults
      // file or the registry: only what its parent gave it.
      executor: startedFor ? config.executor : (config.executor ?? persisted?.executor ?? configured.executor),
      delegation: startedFor
        ? config.delegation
        : (config.delegation ?? persisted?.delegation ?? configured.delegation),
      fallbackEngines: config.fallbackEngines ?? persisted?.fallbackEngines ?? configured.fallbackEngines,
      ...config,
      model,
      ...(resumeId ? { resumeSessionId: resumeId } : {}),
      ...(heldLauncher?.length && !config.launcher?.length ? { launcher: heldLauncher } : {}),
      ...(agentField && agent ? { [agentField]: agent } : {}),
    };

    // Resolve model alias (an ACP agent's models are its own names)
    if (fullConfig.model) {
      fullConfig.resolvedModel =
        engine === 'acp'
          ? (fullConfig.modelOverrides?.[fullConfig.model] ?? fullConfig.model)
          : this._resolveModel(fullConfig.model, fullConfig.modelOverrides, engine);
    }

    // Write the resolved engine back so downstream consumers of the managed
    // config (agy resume-id lookups, _persistSession's registry entry) see the
    // real engine even when it came from the persisted registry.
    fullConfig.engine = engine;

    // An ACP agent is held to reading by clawo refusing its permission requests, which it does not send in a mode
    // that accepts edits: the defaults file's mode stays off a session something else made read-only.
    if (
      engine === 'acp' &&
      config.acpMode === undefined &&
      readsOnly(fullConfig) &&
      !readsOnly({ ...configured, engine })
    ) {
      delete fullConfig.acpMode;
    }

    // Subagent definitions, the defaults file's included, refused before anything spawns on an engine
    // that cannot pass them on: the session would run without them.
    const agentsRefused = agentsUnsupported(engine, fullConfig.agents, config.agents === undefined);
    if (agentsRefused) throw new CapabilityUnsupportedError(agentsRefused);
    // Workflows (`ultracode`) are Claude Code's: asked for on another engine, they are refused rather than
    // dropped. The defaults file's general defaults reach every engine, so there it applies to Claude Code only.
    if (fullConfig.ultracode && engine !== 'claude') {
      if (config.ultracode) {
        throw new CapabilityUnsupportedError(
          `ultracode is not supported on ${engine}: it is Claude Code's; send with mode 'workflow' instead, which ` +
            "calls Claude Code's workflows from any session (or runs clawo's own)",
        );
      }
      delete fullConfig.ultracode;
    }

    // The session's MCP servers, the defaults file's included: checked, and refused
    // before anything spawns on an engine that cannot take them per session.
    if (fullConfig.mcpServers !== undefined) {
      const servers = normalizeMcpServers(fullConfig.mcpServers);
      const unsupported = servers && mcpServersUnsupported(engine, servers);
      if (unsupported) throw new CapabilityUnsupportedError(unsupported);
      if (servers) fullConfig.mcpServers = servers;
      else delete fullConfig.mcpServers;
    }

    // An orchestrated session: its model plans, an executor session does the work.
    if (fullConfig.executor === undefined) delete fullConfig.executor;
    else {
      if (fullConfig.executorOf) throw new Error('an executor session cannot have an executor of its own');
      const executor = heldExecutor(normalizeExecutorSpec(fullConfig.executor), fullConfig.disallowedTools);
      if (executor.problem) {
        // One the caller gave is refused; of one from the registry or the defaults file, what can hold them is kept.
        if (config.executor !== undefined) throw new CapabilityUnsupportedError(executor.problem);
        this.logger.warn(`[SessionManager] ${name}: ${executor.problem}; left out`);
      }
      if (executor.spec) fullConfig.executor = executor.spec;
      else delete fullConfig.executor;
    }
    if (fullConfig.executor) {
      // The planner's turns hand out work in text blocks: a reply held to a schema cannot.
      if (fullConfig.jsonSchema !== undefined) {
        throw new Error('executor and jsonSchema cannot be combined: the planner hands out work in its reply text');
      }
      // The executor works in the session's directory, not in a worktree the planner's engine makes for itself.
      if (fullConfig.worktree) {
        throw new Error("executor and worktree cannot be combined: the executor works in the session's directory");
      }
      // The planner reads and plans; the executor writes. Unless the caller said
      // how the planner may work, it works read-only where its engine can.
      const saidHow =
        (config.sandboxMode ?? persisted?.sandboxMode ?? configured.sandboxMode) !== undefined ||
        (config.permissionMode ?? configured.permissionMode) !== undefined;
      const readOnly = saidHow ? undefined : plannerReadOnly(engine, fullConfig.customEngine);
      if (readOnly) Object.assign(fullConfig, readOnly);
    }
    // Delegation: the session's agent reaches clawo by the channels its engine has
    // (`delegationChannels`): its own MCP server, `clawo delegate` from its shell, reply blocks.
    const delegation = normalizeDelegation(fullConfig.delegation);
    if (!delegation) delete fullConfig.delegation;
    else {
      // The agents it starts work in the session's directory, not in a worktree its engine makes for itself.
      if (fullConfig.worktree) {
        throw new Error(
          "delegation and worktree cannot be combined: the agents it starts work in the session's directory",
        );
      }
      if (fullConfig.mcpServers && DELEGATE_SERVER in fullConfig.mcpServers) {
        throw new Error(
          `mcpServers.${DELEGATE_SERVER} is the name of the delegation tools' server; name yours otherwise`,
        );
      }
      // An agent that delegates by reply blocks hands out work in its reply text, which a reply held to a
      // schema cannot carry: on its engine, or on one it may move to at a usage limit.
      if (fullConfig.jsonSchema !== undefined) {
        const onBlocks = [{ engine }, ...normalizeFallbackEngines(fullConfig.fallbackEngines)].find((t) =>
          channelsOf(t.engine, { ...fullConfig, engine: t.engine }).includes('blocks'),
        );
        if (onBlocks) {
          throw new Error(
            `delegation and jsonSchema cannot be combined on ${onBlocks.engine}: its agent delegates by reply blocks, ` +
              'which a reply held to a schema cannot carry',
          );
        }
      }
      fullConfig.delegation = delegation;
    }
    // A swarm: the session coordinates it. A session that works for another never does, nor does a
    // run's session, but for the coordinator a workflow's swarm node starts, which carries its run.
    const swarmNode = !!fullConfig.ownerRunId && config.swarm !== undefined && config.swarm !== false;
    const swarm =
      worksFor || fullConfig.swarmOf || (fullConfig.ownerRunId && !swarmNode)
        ? undefined
        : normalizeSwarm(fullConfig.swarm ?? persisted?.swarm);
    if (!swarm) delete fullConfig.swarm;
    else {
      const clash = fullConfig.delegation
        ? 'delegation'
        : fullConfig.executor
          ? 'executor'
          : fullConfig.worktree
            ? 'worktree'
            : fullConfig.jsonSchema !== undefined
              ? 'jsonSchema'
              : undefined;
      if (clash) throw new Error(`swarm and ${clash} cannot be combined: the coordinator adds workers of its own`);
      fullConfig.swarm = swarm;
      const model = fullConfig.resolvedModel || fullConfig.model;
      const own = { ...primaryTarget(fullConfig), ...(model ? { model } : {}) };
      const charter = coordinatorCharter(swarm, ownEngineAllowed(own, swarm.engines));
      if (!fullConfig.appendSystemPrompt?.includes(charter)) {
        fullConfig.appendSystemPrompt = [fullConfig.appendSystemPrompt, charter].filter(Boolean).join('\n\n');
      }
    }
    // A mode every message runs as (mode-runner.ts), read now so one that cannot be read fails the start.
    // Another way of running every message cannot go with it.
    if (fullConfig.mode === undefined) delete fullConfig.mode;
    else {
      parseModeSpec(fullConfig.mode);
      const clash = modeClash(fullConfig);
      if (clash) throw new Error(`mode and ${clash} cannot be combined: each decides how the session's messages run`);
    }
    // Read before anything spawns: an entry that names no engine fails the start.
    if (fullConfig.fallbackEngines === undefined) delete fullConfig.fallbackEngines;
    else {
      // A session that denies tools moves only to engines that take a tool list, or it would run with them
      // after a usage limit. A list the caller gave is refused; one from the registry or the defaults file
      // keeps only the engines that can hold them.
      // A session whose engine is replaced (a move at a limit, a restart) had its list checked when it started,
      // and defaults an engine it moved to adds do not take the list away: only tools denied since are checked.
      const before = replaces?.managed.config.disallowedTools;
      const denied = replaces?.newConversation
        ? undefined
        : fullConfig.disallowedTools?.filter((t) => !before?.includes(t));
      // The same for a Claude Code session with a built-in tool set of its own, which no restart changes.
      const own = replaces ? undefined : builtinToolLimit(fullConfig);
      const problemOf = (list: unknown): string | undefined => fallbackEnginesToolsProblem(list, denied, own);
      if (problemOf(fullConfig.fallbackEngines)) {
        if (config.fallbackEngines !== undefined) {
          throw new CapabilityUnsupportedError(problemOf(config.fallbackEngines)!);
        }
        const holds = (e: unknown): boolean => !problemOf([e]);
        const list = Array.isArray(fullConfig.fallbackEngines)
          ? fullConfig.fallbackEngines
          : normalizeFallbackEngines(fullConfig.fallbackEngines).map(fallbackLabel);
        this.logger.warn(
          `[SessionManager] ${name}: ${list.filter((e) => !holds(e)).join(', ')} left out: ${problemOf(list)}`,
        );
        fullConfig.fallbackEngines = list.filter(holds);
      }
      // An engine the session could never go on on is refused now, not found out at a limit.
      for (const target of normalizeFallbackEngines(fullConfig.fallbackEngines)) {
        const label = fallbackLabel(target);
        const mcp = fullConfig.mcpServers && mcpServersUnsupported(target.engine, fullConfig.mcpServers);
        if (mcp)
          throw new CapabilityUnsupportedError(
            `fallbackEngines: ${label} cannot take the session's mcpServers: ${mcp}`,
          );
      }
      // The worktree is one its engine made: another engine would work outside it.
      if (fullConfig.worktree && normalizeFallbackEngines(fullConfig.fallbackEngines).length) {
        throw new Error("fallbackEngines and worktree cannot be combined: the worktree is the engine's own");
      }
    }

    // A session that reads only never skips permission checks: on an engine where reading
    // only and approval run on one switch (Claude Code, agy), skipping them would undo it.
    if (fullConfig.dangerouslySkipPermissions && readsOnly({ ...fullConfig, engine })) {
      delete fullConfig.dangerouslySkipPermissions;
    }

    normalizeWorkspaceLock(fullConfig.workspaceLock);
    normalizeWorkspaceWait(fullConfig.workspaceLockTimeoutMs);

    // A session a run's mode started takes its messages through that run's forum: Claude Code's
    // own peer messages from other sessions on this machine are refused unless the mode said otherwise.
    if (config.ownerRunId && engine === 'claude' && config.crossSessionInbound === undefined) {
      fullConfig.crossSessionInbound = 'refuse';
    }

    // Circuit breaker — reject early if engine is in backoff
    this._circuitBreaker.check(engine);

    // The Claude account the session runs under, resolved before anything spawns:
    // a missing credential fails the start instead of falling back to another login.
    // Only a session that takes an account awaits anything here: an extra await on
    // every claude start would reorder concurrent starts.
    const pick = engine === 'claude' ? this._pickStartAccount(fullConfig) : undefined;
    const account = pick ? { name: pick.name, env: accountEnv(pick, await readAccountSecret(pick)) } : undefined;

    // Auto-inject proxy baseUrl for non-Claude models on the claude engine.
    // Starts a local proxy server that converts Anthropic → OpenAI format
    // and forwards to the OpenClaw gateway. Zero config required.
    // Not in gateway mode: there the caller's own gateway serves the model by name.
    // Given to the engine only: in the session's own config it would read as the caller's, and stay
    // when the session is restarted on a Claude model.
    let proxyUrl: string | undefined;
    if (engine === 'claude' && fullConfig.resolvedModel && !fullConfig.baseUrl && !claudeGatewayMode()) {
      if (!isClaudeModel(fullConfig.resolvedModel!)) {
        const proxyPort = await this._ensureProxyServer();
        if (proxyPort) proxyUrl = this._proxyBaseUrl(proxyPort);
      }
    }
    // Read and compiled once here, so a schema that cannot be used fails the start, not every send.
    // The engine is given the schema itself: one named by its file's path is read here.
    const schema =
      fullConfig.jsonSchema === undefined ? undefined : loadJsonSchema(fullConfig.jsonSchema, fullConfig.cwd);
    const forEngine =
      schema || proxyUrl
        ? {
            ...fullConfig,
            ...(schema ? { jsonSchema: schema.text } : {}),
            ...(proxyUrl ? { baseUrl: proxyUrl } : {}),
          }
        : fullConfig;
    // Only a session with tools of its own awaits here (the endpoint starts on first use), as with accounts above.
    const memberTools =
      typeof fullConfig.messaging === 'object' &&
      fullConfig.messaging?.tools === true &&
      !fullConfig.ownerRunId &&
      !fullConfig.swarmOf;
    // A delegating agent with no delegation tools is told how it delegates instead (shell, blocks).
    const channels = delegation ? channelsOf(engine, fullConfig) : [];
    const delegates = channels.includes('mcp');
    const briefed =
      delegation && !delegates
        ? {
            ...forEngine,
            appendSystemPrompt: [forEngine.appendSystemPrompt, delegationBrief(channels, delegation)]
              .filter(Boolean)
              .join('\n\n'),
          }
        : forEngine;
    const session = this._createSession(
      engine,
      delegates || memberTools ? await this._withSessionServer(name, briefed, memberTools, delegates) : briefed,
    );
    const versionRead = readEngineVersion(versionCommandOf(session, engine, fullConfig), engine);
    // Refused before anything spawns: a session whose engine takes no commands
    // would send `/boost …` to the model as text.
    if (turnCommandOf(fullConfig) && session.commandStyle !== 'text' && !session.applyTurnCommand) {
      throw new Error(
        `turnCommand is not supported on ${engine}: its sessions take no engine commands in their messages`,
      );
    }
    if (account && session instanceof PersistentClaudeSession) session.setAccountEnv(account.env);
    if (session instanceof PersistentAcpSession && resumeId) {
      // The totals of the session it restarts, if there is one here, else those saved as the conversation's last ended.
      const old = this.sessions.get(name)?.session;
      const spent =
        old instanceof PersistentAcpSession && old.agentSessionId === resumeId
          ? old.reportedTotals
          : persisted?.claudeSessionId === resumeId
            ? persisted.acpTotals
            : this._acpTotals.get(resumeId);
      if (spent) session.resumesFrom(spent);
    }

    session.on(SESSION_EVENT.LOG, (...args: unknown[]) => this.logger.info(`[Session:${name}]`, ...clipLog(args)));

    // A plain session is on the standing forum from start to stop (a run's session is on its run's,
    // a swarm's worker on its swarm's board), and its engine processes know it: they act as it.
    const plain = !fullConfig.ownerRunId && !fullConfig.swarmOf && fullConfig.messaging !== false;
    // An engine that takes an existing session's place finds it a member already.
    const joins = plain && !this._messaging.isMember(name);
    let memberEnv: Record<string, string> | undefined;
    if (plain) {
      try {
        // Not in the session map yet: what the member record says of it comes from its config.
        this._messaging.join(name, this._messagingHost, { engine, readOnly: readsOnly(fullConfig) });
        memberEnv = await this._memberEnv(name);
      } catch (err) {
        this.logger.warn(`[SessionManager] ${name}: not on the standing forum: ${(err as Error).message}`);
      }
    }
    // `clawo delegate` in its shell acts for the session with its endpoint and token, on the forum or not.
    if (!memberEnv && channels.includes('shell')) memberEnv = await this._delegateEnv(name);
    let stopped = false;
    const refuseStopped = (): void => {
      if (!stopped && !this._closed && (!replaces || this.sessions.get(name) === replaces.managed)) return;
      if (!stopped) session.stop();
      // The start may have opened the endpoint again after the shutdown closed it.
      if (this._closed) this._delegation?.close();
      // Unless another session has the name by now, or is starting under it.
      if (!replaces || (!this.sessions.has(name) && !this._pendingSessions.has(name))) {
        this._messaging.leave(name);
        this._delegation?.revoke(name);
      }
      throw new SessionStoppedError(
        stoppedReason(name) +
          (replaces ? '' : ' while it was starting') +
          (this._closed ? ': its session manager has shut down' : ''),
      );
    };
    // Stopped while the start waited for what comes before the engine (a credential, the proxy).
    refuseStopped();
    let stopStart: (() => void) | undefined;
    try {
      const started = runInLineage(this._lineage(name, fullConfig), () =>
        runWithSessionEnv(memberEnv, () => session.start()),
      );
      await new Promise<void>((resolve, reject) => {
        stopStart = () => {
          stopped = true;
          try {
            session.stop();
          } catch {
            // The start is refused all the same.
          }
          // A start that was not waiting on the process yet may still open one.
          started.then(
            () => session.stop(),
            () => undefined,
          );
          reject(new SessionStoppedError(stoppedReason(name)));
        };
        this._startStops.set(name, stopStart);
        started.then(() => resolve(), reject);
      });
    } catch (err) {
      refuseStopped();
      this._circuitBreaker.recordFailure(engine);
      if (joins) this._messaging.leave(name);
      throw err;
    } finally {
      if (this._startStops.get(name) === stopStart) this._startStops.delete(name);
    }
    refuseStopped();

    // Engine started successfully — reset circuit breaker
    this._circuitBreaker.reset(engine);

    // Track child process PID for orphan cleanup
    this._trackPid(name, session);

    const fresh: ManagedSession = {
      session,
      config: fullConfig,
      ...(memberEnv ? { memberEnv } : {}),
      created: persisted?.originalCreated || new Date().toISOString(),
      lastActivity: Date.now(),
      cwd: fullConfig.cwd,
      claudeSessionId: this._sessionResumeId(engine, session),
      skipPersistence: skipPersist,
      ...(account ? { account: account.name } : {}),
      ...(versionRead ? { versionRead } : {}),
      ...(fullConfig.fallbackEngines?.length ? { failover: this._failoverStateOf(fullConfig, own) } : {}),
    };
    replaces?.adopt(fresh);
    const managed = replaces?.managed ?? fresh;

    release();
    this.sessions.set(name, managed);
    managed.ledgerMark = this._statsSnapshot(managed);
    session.on(SESSION_EVENT.UNSOLICITED_RESULT, (payload: unknown) => this._onEngineTurn(name, session, payload));
    // Registered on the standing forum before its engine started (above): what waits for it goes in now.
    if (plain) this._messaging.idle(name);

    // A coordinator leads its swarm from its start: the one it left open, or a new one.
    if (fullConfig.swarm && !this._swarms.get(name)?.memberOf(name)) this._attachSwarm(name, managed);

    // The executor starts with the session, so a missing engine or model fails the start.
    if (fullConfig.executor) {
      try {
        await this._executorSession(name, managed);
      } catch (err) {
        await this.stopSession(name, { keepPersisted: true }).catch(() => undefined);
        throw err;
      }
    }

    // Persist registry after session is live (skip for ephemeral sessions
    // like the openai-compat bridge that set skipPersistence: true)
    if (!skipPersist) {
      this._persistSession(name, managed);
    }

    return this._toSessionInfo(name, managed);
  }

  async sendMessage(name: string, message: string, options: SendOptions = {}): Promise<SendResult> {
    const { signal } = options;
    if (!signal) return this._sendOrOrchestrate(name, message, options);
    // An interrupt hits whatever turn the session is running, so it goes out only once this send's
    // own is; until then `_sendTurn` drops the send when it comes to it.
    let dispatched = false;
    const stop = (): void => {
      if (dispatched) void this.interruptSession(name).catch(() => undefined);
    };
    signal.addEventListener('abort', stop, { once: true });
    try {
      return await this._sendOrOrchestrate(name, message, options, () => {
        dispatched = true;
      });
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  /**
   * A send, through the session's executor when it is orchestrated (a plan-only send never is), and
   * as a mode when it asks for one or the session runs every message as one (`mode-runner.ts`). A
   * session's mode leaves alone a plan, a command of the send's own, a message that is itself a
   * command, and a turn started for the messages waiting for it. On a session that delegates by
   * reply blocks, a turn run as a mode or through a command is the first of `_orchestrate`'s rounds.
   */
  private _sendOrOrchestrate(
    name: string,
    message: string,
    options: SendOptions,
    onDispatch?: () => void,
    replyTo?: string,
  ): Promise<SendResult> {
    const managed = this._getSession(name);
    const mode =
      options.mode ??
      (options.plan || options.command !== undefined || !message.trim() || leadingCommandWord(message) !== undefined
        ? undefined
        : managed.config.mode);
    if (mode !== undefined) {
      const clash = modeClash(managed.config);
      if (clash) {
        return Promise.reject(
          new Error(`a mode cannot run on session '${name}', whose ${clash} decides how its messages run`),
        );
      }
      const run = (): Promise<SendResult> =>
        this._halting(name, managed, () => runMode(this._modeHost, name, message, options, mode, onDispatch)).then(
          (r) => {
            this._recordModeTurn(name, message, r);
            return r;
          },
        );
      return this._delegatesByBlocks(managed)
        ? this._orchestrate(name, message, options, undefined, undefined, run)
        : run();
    }
    if (options.command !== undefined) {
      const run = (): Promise<SendResult> =>
        this._halting(name, managed, () => this._sendWithCommand(name, managed, message, options, onDispatch, replyTo));
      return this._delegatesByBlocks(managed) && !managed.config.executor
        ? this._orchestrate(name, message, options, undefined, undefined, run)
        : run();
    }
    if ((managed.config.executor || this._delegatesByBlocks(managed)) && !options.plan) {
      return this._orchestrate(name, message, options, onDispatch, replyTo);
    }
    return this._sendTurn(name, message, options, onDispatch, replyTo);
  }

  /**
   * A send that does not run as one engine turn (a mode, a command): interrupted by the runtime, it fails with the
   * runtime's reason rather than with what the route made of the stop, as a turn does. The reason is cleared as
   * it starts; a send that runs as a turn clears it again, as each turn does.
   */
  private async _halting(name: string, managed: ManagedSession, send: () => Promise<SendResult>): Promise<SendResult> {
    managed.halted = undefined;
    // An interrupt that gave no reason leaves the route's own account of the stop, which says more.
    const given = (): string | undefined =>
      managed.halted && managed.halted !== interruptedReason(name) ? managed.halted : undefined;
    let r: SendResult;
    try {
      r = await send();
    } catch (err) {
      const reason = given();
      if (reason && !(err instanceof BudgetExceededError)) throw new Error(reason, { cause: err });
      throw err;
    }
    const reason = given();
    return r.error && reason && !r.budgetLimited ? { ...r, error: reason } : r;
  }

  /**
   * A mode's answer from a route that ran off the session — a child on another engine, a workflow
   * run — goes into the session's conversation record as a turn of its own would (`handoff`); a
   * native route's turn is recorded as it runs.
   */
  private _recordModeTurn(name: string, message: string, r: SendResult): void {
    const route = r.mode?.route;
    const managed = this.sessions.get(name);
    if (!managed || !route || (route.session === undefined && route.runId === undefined)) return;
    managed.transcript ??= newTranscript();
    recordExchange(managed.transcript, 'user', message);
    if (!r.error) recordExchange(managed.transcript, 'assistant', r.output);
  }

  /** Whether the session's agent delegates by reply blocks (`delegate-blocks.ts`), run between its turns. */
  private _delegatesByBlocks(managed: ManagedSession): boolean {
    return !!managed.config.delegation && channelsOf(this._engineOf(managed), managed.config).includes('blocks');
  }

  /**
   * A send through an engine command of its own (`SendOptions.command`), checked first. On an engine
   * whose messages take commands, the message goes through it as through a `turnCommand`; on one whose
   * commands are calls of their own (`commandStyle: 'rpc'`: Codex, OpenCode), the command runs as
   * `session_command` runs it, with the message as its arguments.
   */
  private async _sendWithCommand(
    name: string,
    managed: ManagedSession,
    message: string,
    options: SendOptions,
    onDispatch?: () => void,
    replyTo?: string,
  ): Promise<SendResult> {
    const checked = await this._checkSendCommand(name, managed, options);
    if (!checked.rpc) return this._sendTurn(name, message, options, onDispatch, replyTo, { command: checked });
    // Refused, not dropped: the engine's command call takes none of them.
    for (const key of ['images', 'model', 'effort'] as const) {
      if (options[key] !== undefined) {
        throw new Error(
          `${key} cannot go with a command on ${this._engineOf(managed)} (session '${name}'): its commands run as calls of the engine's own, which take none`,
        );
      }
    }
    const args = [checked.command.slice(checked.word.length).trim(), message.trim()].filter(Boolean).join(' ');
    onDispatch?.();
    // The call reports no usage of its own: what the session's counters moved by while it ran is its.
    const before = this._statsSnapshot(managed);
    const outcome = await this.runSessionCommand(name, checked.word, args || undefined, {
      timeout: options.timeout,
      parentRunId: options.parentRunId,
    });
    const after = this._statsSnapshot(managed);
    const moved = (key: 'tokensIn' | 'tokensOut' | 'costUsd'): number => Math.max(0, after[key] - before[key]);
    return {
      output: outcome.text,
      sessionId: this._managedResumeId(managed),
      events: [],
      usage: { tokensIn: moved('tokensIn'), tokensOut: moved('tokensOut'), costUsd: moved('costUsd') },
      ...(outcome.ok ? {} : { error: outcome.error || `/${checked.word} failed` }),
      ...(outcome.startedTurn ? {} : { localCommand: true as const }),
      ...(outcome.budgetLimited ? { budgetLimited: true as const } : {}),
    };
  }

  /**
   * A command for one send (`SendOptions.command`), checked as `session_command` checks one: a
   * command the session lists (when its listing can be read), that runs a turn and needs no person.
   */
  private async _checkSendCommand(name: string, managed: ManagedSession, options: SendOptions): Promise<SendCommand> {
    const raw = options.command;
    const command = typeof raw === 'string' ? raw.trim().replace(/^\//, '').trim() : '';
    const word = commandWord(command);
    if (!word) throw new Error('command must name an engine command, e.g. /boost');
    const engine = this._engineOf(managed);
    if (!managed.session.isReady) {
      await this._withSendChain(name, managed, () => this._reviveEngine(name, managed));
    }
    const session = managed.session;
    const rpc = session.commandStyle === 'rpc' && !!session.runCommand;
    if (!rpc && session.commandStyle !== 'text' && !session.applyTurnCommand) {
      throw new CapabilityUnsupportedError(
        `a command per send is not supported on ${engine} (session '${name}'): its sessions take no engine commands`,
      );
    }
    if (options.plan) throw new Error('plan and command cannot be combined: each decides how the message is run');
    if (managed.config.executor) {
      throw new Error(
        `session '${name}' is orchestrated: its executor runs a command on every task through executor.turnCommand`,
      );
    }
    if (!rpc && managed.config.disableSlashCommands) {
      throw new Error(
        `a command needs ${engine} to read slash commands, which disableSlashCommands turns off for session '${name}'`,
      );
    }
    let listed = await this._listedCommands(name, managed);
    let entry = listedCommand(listed, word);
    // A listing without the name is read once more, past any cache: agy's `/skills` can come back partial.
    if (listed?.length && !entry) {
      listed = (await this._listedCommands(name, managed, { fresh: true })) ?? listed;
      entry = listedCommand(listed, word);
    }
    // Sent as `/name`, a name the engine has no command for reaches the model as a message: a paid turn.
    if (listed?.length && !entry) {
      throw new Error(
        `there is no command /${word} on ${engine} (session '${name}'): session_command list shows what there is`,
      );
    }
    if (entry?.needsHuman) throw new Error(`/${word} needs a person on ${engine} and cannot run headless`);
    if (entry && !entry.startsTurn) {
      throw new Error(`/${word} answers without a turn on ${engine}: run it with session_command, not with a message`);
    }
    return { command, word, rpc, ...(listed ? { listed } : {}) };
  }

  /** The session's command listing (`fresh`: read past its cache); undefined when it has none or it could not be read. */
  private async _listedCommands(
    name: string,
    managed: ManagedSession,
    opts: { fresh?: boolean } = {},
  ): Promise<EngineCommand[] | undefined> {
    if (!managed.session.listCommands) return undefined;
    try {
      return await (opts.fresh ? managed.session.listCommands({ fresh: true }) : managed.session.listCommands());
    } catch (err) {
      this.logger.warn(`[SessionManager] ${name}: could not list the engine's commands: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * The timeout a send that runs as `command` gets when its caller gives none: what the session's
   * listing (`listed`, else read now) says of the command, else clawo's tables for the engine, at most
   * `COMMAND_TIMEOUT_CAP_MS`. Undefined for no command, or one that names no timeout.
   */
  private async _commandTimeout(
    name: string,
    managed: ManagedSession,
    command: string | undefined,
    listed?: EngineCommand[],
  ): Promise<number | undefined> {
    const word = command ? commandWord(command) : undefined;
    if (!word) return undefined;
    const list = listed ?? (await this._listedCommands(name, managed));
    return commandDefaultTimeoutMs(
      listedCommand(list, word),
      tableCommandTiming(this._engineOf(managed), word, managed.config.acpAgent),
    );
  }

  /** The command a message itself is (`/compact …`), on an engine that reads commands in its messages. */
  private _messageCommand(managed: ManagedSession, message: string): string | undefined {
    if (managed.session.commandStyle !== 'text' || managed.config.disableSlashCommands) return undefined;
    return leadingCommandWord(message);
  }

  /**
   * `onDispatch` fires once the turn has passed every check and is handed to the engine. `replyTo`:
   * the session that sent the messages this turn was started with, where an answer the session
   * writes in it goes back to when the answer names no message.
   */
  private async _sendTurn(
    name: string,
    message: string,
    options: SendOptions,
    onDispatch?: () => void,
    replyTo?: string,
    internal: { record?: boolean; continues?: string; handoff?: Transcript; command?: SendCommand } = {},
  ): Promise<SendResult> {
    const managed = this._getSession(name);
    const releaseChain = await this._acquireSendChain(name, managed);
    const interrupts = managed.interrupts ?? 0;
    let workspaceHold: WorkspaceHold | undefined;
    let msgInbox: TurnInbox | undefined;
    let msgDispatched = false;
    let background: BackgroundWaiter | undefined;

    try {
      options.signal?.throwIfAborted();
      managed.lastActivity = Date.now();
      if (!managed.session.isReady) await this._reviveEngine(name, managed);
      // A swarm's member: the posts for it go in front of its message. The user sending to a
      // coordinator lets a paused swarm go on, or, after one ended, starts the next.
      if (managed.config.swarm && options.nodeKind !== 'swarm') {
        const open = this._swarms.get(name);
        if (!open || open.ended) this._attachSwarm(name, managed);
        else open.userSent();
      }
      // A worker's turn run as its mode or through its command hands over the posts itself.
      const member = this._swarmFor(name, managed);
      const swarm = managed.swarmRunTurn ? undefined : member;
      // The command the turn runs as: this send's own, else the session's turnCommand, which a message
      // that is itself a command (`/compact`) goes without. Read for the engine the turn goes to:
      // neither carries to another engine a usage limit moves the session to.
      const checkedOn = managed.session;
      const commandOf = (): string | undefined =>
        internal.command
          ? managed.session === checkedOn
            ? internal.command.command
            : undefined
          : leadingCommandWord(message) !== undefined
            ? undefined
            : turnCommandOf(managed.config);
      const turnCommand = commandOf();
      const messageCommand = turnCommand ? undefined : this._messageCommand(managed, message);
      // A swarm member's posts go in front of its message, or inside the command every message of it
      // runs through. A turn of the send's own command, or of a message that is itself a command, leaves
      // them for the turn the swarm starts next: in front they would push the command off the start.
      const swarmInbox = internal.command || messageCommand ? undefined : swarm?.inboxFor(name, !!message.trim());
      let sent = swarmInbox ? (message.trim() ? `${swarmInbox.text}\n\n${message}` : swarmInbox.text) : message;
      // A command of the send's own runs whether or not it has a message (`/compact`).
      const forMessages = !message.trim() && !swarmInbox && !internal.command;
      // The messages waiting for the session go in front of its turns, held for this turn until it is
      // dispatched. A turn with no message of its own was started for them. On a session whose every
      // message runs through its turnCommand they go after the user's task, inside the command's turn,
      // so the command stays first, where the engine reads one. A turn of the send's own command, or of
      // a message that is itself a command, leaves them waiting for the next turn: in front they would
      // push the command off the start, and in a command run for one send they would become its task.
      const sessionCommandTurn = !forMessages && !!turnCommand && !internal.command;
      const ownCommandTurn = !forMessages && !sessionCommandTurn && (!!turnCommand || !!messageCommand);
      msgInbox = member || ownCommandTurn ? undefined : this._messaging.turnInbox(name);
      if (msgInbox) {
        sent = !sent.trim()
          ? msgInbox.text
          : sessionCommandTurn
            ? `${sent}\n\n${msgInbox.text}`
            : `${msgInbox.text}\n\n${sent}`;
      }
      // Started for messages that were handed over meanwhile: nothing to send.
      if (forMessages && !msgInbox) return { output: '', sessionId: this._managedResumeId(managed), events: [] };
      const turnId = Messaging.turnId();
      const answerTo = msgInbox?.replyTo ?? replyTo;

      // Spend cap, enforced here rather than per-engine. Claude Code also gets
      // --max-budget-usd (an in-CLI stop is cheaper than an after-the-fact one),
      // but every other engine ignores that flag, so this gate is what actually
      // makes `maxBudgetUsd` mean something on codex/cursor/agy/opencode/custom.
      this._checkBudgets(name, managed);

      // A model for this turn only, refused before anything runs on an engine that
      // cannot take one per send, as images are: an answer from the session's own
      // model would read as the other model's.
      let sendModel: string | undefined;
      let sendAlias: string | undefined;
      if (options.model !== undefined) {
        if (typeof options.model !== 'string' || !options.model.trim()) {
          throw new Error('model must name a model');
        }
        if (!managed.session.perSendModel) {
          throw new Error(
            `a model per send is not supported on ${this._engineOf(managed)} (session '${name}'); ` +
              'switch the session with session_switch_model instead',
          );
        }
        // An ACP agent names its own models (`default`, `opus`, `gpt-5.4[reasoning=medium]`): no registry aliases.
        const named = options.model.trim();
        sendModel =
          managed.config.engine === 'acp'
            ? (managed.config.modelOverrides?.[named] ?? named)
            : this._resolveModel(named, managed.config.modelOverrides, managed.config.engine);
        // An alias of Claude Code's own goes to it as named, as at the start of a session.
        if (
          (managed.config.engine ?? 'claude') === 'claude' &&
          !managed.config.modelOverrides?.[named] &&
          !/^claude-|\//.test(named) &&
          sendModel.startsWith('claude-')
        ) {
          sendAlias = named;
        }
      }

      // Compact before the send rather than after the previous reply, so the
      // caller is never kept waiting for it, and inside the send chain, so no
      // other send can interleave. An engine that compacts in the background is
      // waited for (`compactDetailed`), so the send goes on the compacted
      // conversation. Best effort: a failed or unsupported compact must not cost
      // the caller their turn.
      const compactAt = managed.config.autoCompactPercent;
      if (compactAt && !managed.cannotCompact && managed.session.getStats().contextPercent >= compactAt) {
        try {
          await this._compact(name, managed);
          this.logger.info(`[SessionManager] ${name}: context at or above ${compactAt}% — compacted before send`);
        } catch (err) {
          // Said once: an engine that cannot compact will not learn to by the next send.
          if (err instanceof CapabilityUnsupportedError) managed.cannotCompact = true;
          this.logger.warn(`[SessionManager] ${name}: auto-compact failed: ${(err as Error).message}`);
        }
      }

      // Leave an account the pool already knows is spent before the turn hits it.
      // Awaited only when there is a move to make, so a session without an
      // account sends on the same tick it always did.
      const leaving = this._rotateBeforeTurn(name, managed);
      if (leaving) await leaving;

      // A command that starts long work (agy /teamwork, Cursor /best-of-n) has a default of its own. Read
      // only for a command turn its caller gave no timeout, so any other send goes on the same tick.
      const runsAs = turnCommand ?? messageCommand;
      const commandTimeout =
        !options.timeout && runsAs
          ? await this._commandTimeout(name, managed, runsAs, internal.command?.listed)
          : undefined;
      const sendOpts: Record<string, unknown> = {
        waitForComplete: true,
        timeout: options.timeout || commandTimeout || TURN_TIMEOUT_MS,
      };

      if (options.effort) sendOpts.effort = options.effort;
      if (sendModel) sendOpts.model = sendAlias ?? sendModel;
      // `jsonSchema`: a reply to a message is read for the value it carries (structured-output.ts).
      // A command, a plan and an orchestrated session's inner turns answer in other shapes.
      const schema =
        managed.config.jsonSchema !== undefined &&
        !options.plan &&
        internal.record !== false &&
        !internal.command &&
        leadingCommandWord(message) === undefined
          ? loadJsonSchema(managed.config.jsonSchema, managed.cwd)
          : undefined;
      if (options.images !== undefined) {
        // Refused, not dropped: a turn about a screenshot answered without it
        // reads as an answer.
        const engine = managed.config.engine ?? 'claude';
        if (!IMAGE_ENGINES.has(engine)) {
          throw new Error(
            `Session '${name}' runs on ${engine}, which cannot take images; claude, codex, codex-app, grok, opencode, cursor, an a2a agent whose card takes them and an acp agent that declares image prompts can${engine === 'agy' ? " (agy does through its ACP preset: engine acp, acpAgent 'agy-acp')" : ''}`,
          );
        }
        sendOpts.images = validateImagePaths(options.images, [
          managed.config.cwd,
          ...(managed.config.addDir ?? []),
          os.tmpdir(),
        ]);
      }

      // A writing turn waits for its workspace's turn, after the session's own sends.
      workspaceHold = await this._holdWorkspace(
        name,
        managed,
        'turn',
        turnWritesWorkspace(managed.config, { plan: options.plan }),
      );
      // Interrupted since the send took its turn in the chain (its compaction, an account change): not sent.
      if ((managed.interrupts ?? 0) !== interrupts) throw new Error(managed.halted ?? interruptedReason(name));
      const waited = workspaceHold?.waitedMs ? { workspaceWaitMs: workspaceHold.waitedMs } : {};
      // Called off while it waited for the workspace, or for a compaction.
      options.signal?.throwIfAborted();

      // A plain session answers a message by writing a `<new-forum-post>` block: it goes back to
      // the sender, as the block is completed and from the whole reply.
      const relay = this._messaging.replyRelay(name, { replyTo: answerTo, answers: msgInbox?.ids });
      let streamed = '';
      if (options.onEvent || options.onChunk || relay || swarm) {
        // A throwing user callback must not corrupt the turn or leave the
        // sendChain unreleased — isolate each invocation.
        const safe = (fn: () => void): void => {
          try {
            fn();
          } catch (err) {
            this.logger.warn?.(`sendMessage stream callback threw: ${(err as Error).message}`);
          }
        };
        // Each message's text on a paragraph of its own once joined: after a tool call, and,
        // for a turn that continues an earlier one in the same stream, after that one's text.
        const joiner = new TextJoiner(internal.continues);
        sendOpts.callbacks = {
          onText: (raw: string) => {
            const text = joiner.text(raw);
            safe(() => options.onChunk?.(text));
            safe(() => options.onEvent?.({ type: 'text', result: text } as StreamEvent));
            if (relay || swarm) {
              streamed += text;
              // Only a chunk that can complete a block is worth a scan of the whole text.
              const tail = streamed.slice(-(text.length + 17));
              if (relay && /<\/new-forum-post>/i.test(tail)) safe(() => relay.take(streamed));
              if (swarm && /<\/swarm-post/i.test(tail)) safe(() => swarm.streamed(name, streamed));
            }
          },
          // `type` last: an engine's own event has a `type` of its own (Codex `item.completed`,
          // Grok `tool_call`), which would otherwise replace the one that says what this is.
          onToolUse: (event: unknown) => {
            joiner.boundary();
            safe(() => options.onEvent?.({ ...(event as object), type: 'tool_use' } as StreamEvent));
          },
          onToolResult: (event: unknown) => {
            joiner.boundary();
            safe(() => options.onEvent?.({ ...(event as object), type: 'tool_result' } as StreamEvent));
          },
        };
      }

      // Ledger bookkeeping. The snapshot/record pair brackets the one place
      // every caller funnels through (council, fanout, autoloop, ACP,
      // openai-compat, MCP, CLI), so a single hook covers all of them.
      const ledgerBefore = this._statsSnapshot(managed);
      managed.ledgerMark = ledgerBefore;
      // With no process between turns, this one runs the CLI as it is installed now.
      if (managed.versionRead && managed.session.pid === undefined) {
        managed.versionRead = engineVersionNow(managed.versionRead, this._engineOf(managed));
      }
      let startedAt = Date.now();
      let turnError: string | undefined;
      let stopDetail: string | undefined;
      let localCommand = false;
      let budgetWatch: LiveBudgetWatch | undefined;
      const dims: { nodeKind?: string; taskKind?: string; model?: string } = {
        nodeKind: options.nodeKind,
        taskKind: options.taskKind,
        ...(sendModel ? { model: sendModel } : {}),
      };
      // Whether the turn last sent carried its limits note, for its ledger row.
      let noted = false;
      // The engines this send moved to on usage limits, and what the turns they refused spent.
      const moves = {
        tried: new Set<number>(),
        records: [] as FailoverRecord[],
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
      };
      // With `awaitBackground` the send returns once the background work its turn leaves running has
      // reported back, within its timeout: the engine turns that end from the dispatch on are collected.
      if ((options.awaitBackground ?? managed.config.awaitBackground) === true && managed.session.pendingBackground) {
        background = managed.background = { turns: [] };
      }
      // The wait ends where the send's turn would: at its timeout, else its command's own (a grok
      // `/deep-research` launches its run in seconds and reports it up to 45 minutes later).
      const backgroundDeadline = Date.now() + (sendOpts.timeout as number);
      let launched: SendResult;
      // The pieces of background work a turn stopped at its spend cap had left running, stopped with it.
      let stoppedBackground = 0;
      // Those that ended with the engine process this send left for another account or engine.
      let leftBackground = 0;
      const pendingWork = (): number => managed.session.pendingBackground?.() ?? 0;

      try {
        // A session handed off from another engine carries that conversation in
        // front of its first message; after that the engine holds it itself.
        const compose = (): string => {
          // An engine whose sends take no `plan` is asked for a plan in the message. Decided
          // for the engine the turn goes to now: a move to another engine may change it.
          const planInMessage = !!options.plan && !managed.session.planPerSend;
          if (options.plan && !planInMessage) sendOpts.plan = true;
          else delete sendOpts.plan;
          let body = planInMessage ? withPlanInstruction(sent) : sent;
          // The turn's command (this send's, else the session's) takes the whole message.
          const command = commandOf();
          // The turn's limits as they stand when it is sent: after the plan instruction, before the
          // schema's, whose "reply with the JSON value only" stays the last thing the turn reads.
          noted = this._turnNoteFor(managed, sent, !!command || !!messageCommand, options);
          if (noted) {
            body = withTurnLimitsNote(
              body,
              this._turnLimits(name, managed, sendOpts.timeout as number, options.deadlineAt),
            );
          }
          if (schema && !managed.session.nativeJsonSchema) body = withSchemaInstruction(body, schema.text);
          let outgoing = managed.pendingHandoff ? `${managed.pendingHandoff}\n\n${body}` : body;
          if (command) {
            outgoing = managed.session.applyTurnCommand
              ? managed.session.applyTurnCommand(command, outgoing)
              : `/${command}${outgoing ? ` ${outgoing}` : ''}`;
          }
          return outgoing;
        };
        // Cleared before the turn is handed out: a swarm that ends on it stops it with its own reason.
        managed.halted = undefined;
        onDispatch?.();
        swarm?.handed(name, swarmInbox?.ids ?? [], turnId);
        if (msgInbox) this._messaging.handed(name, msgInbox.ids, turnId);
        msgDispatched = true;
        const lineage = this._lineage(name);
        // Whether one of this send's turns is with the engine now: not while it moves to another
        // engine or account, or waits for the workspace, between them.
        let inFlight = false;
        // Under a spend cap the turn is measured while it runs, and stopped once its tree passes the cap.
        budgetWatch = this._watchTurnBudget(name, managed, () => inFlight);
        // Each of the send's turns, its first, one sent again after a move, a structured-output retry.
        // A cap passed since the last one sends no other: the move (an engine starting, the workspace
        // waited for) ran no turn the watch could stop.
        const sendNow = async (text: string): Promise<Awaited<ReturnType<ISession['send']>>> => {
          if (budgetWatch?.tripped) throw budgetWatch.tripped;
          // Interrupted before it reached the engine (a swarm that ended as it was handed out): not sent.
          if (managed.halted) throw new Error(managed.halted);
          inFlight = true;
          // A turn sent again is measured from what the send's earlier ones left spent.
          if (budgetWatch) managed.liveSpendBase = this._spentUsd(managed);
          try {
            return await runInLineage(lineage, () =>
              runWithSessionEnv(managed.memberEnv, () => managed.session.send(text, sendOpts)),
            );
          } finally {
            inFlight = false;
          }
        };
        let result!: Awaited<ReturnType<ISession['send']>>;
        // A turn refused on a usage limit goes on on the session's next engine and is
        // sent again there, at most once per engine (`fallbackEngines`, `_failOver`).
        for (;;) {
          const outgoing = compose();
          let limit: UsageLimit | undefined;
          let refusal: { error: unknown } | undefined;
          try {
            result = await sendNow(outgoing);
            // An account that refused the turn: continue the conversation under the next
            // account in the rotation and send the turn again, at most once per account,
            // composed again so its limits note reads the clock of that send.
            for (let tries = this._rotationSize(); tries > 0 && !budgetWatch?.tripped; tries--) {
              const pending = pendingWork();
              const rotated = await this._rotateAfterTurn(name, managed);
              leftBackground += Math.max(0, pending - pendingWork());
              if (!rotated) break;
              result = await sendNow(compose());
            }
            limit = this._turnLimit(managed, { result }, startedAt);
          } catch (err) {
            // A turn stopped at its spend cap moves to no other engine.
            if (budgetWatch?.tripped) throw err;
            limit = this._turnLimit(managed, { error: err }, startedAt);
            if (!limit) throw err;
            refusal = { error: err };
          }
          const pending = pendingWork();
          const moved =
            !!limit &&
            !budgetWatch?.tripped &&
            (await this._failOver(name, managed, limit, {
              startedAt,
              parent: options.parentRunId,
              dims: noted ? { ...dims, turnNote: true } : dims,
              moves,
              images: sendOpts.images !== undefined,
              handoff: internal.handoff,
            }));
          if (!moved) {
            if (refusal) throw refusal.error;
            break;
          }
          leftBackground += pending;
          // A model named for this send is the old engine's; the engine moved to runs its own.
          delete sendOpts.model;
          // The engine moved to may write where the one left did not (a plan send it takes
          // as an instruction): the re-sent turn then waits for the workspace and holds it.
          if (!workspaceHold && turnWritesWorkspace(managed.config, { plan: options.plan })) {
            workspaceHold = await this._holdWorkspace(name, managed, 'turn', true);
          }
          startedAt = Date.now();
        }
        // A reply that does not carry a conforming value is sent back once, in this send.
        let structured: StructuredOutcome | undefined;
        if (schema && 'text' in result && !result.localCommand && !budgetWatch?.tripped) {
          structured = await settleStructuredOutput(
            result,
            schema,
            async (retry) => {
              const r = await sendNow(retry);
              return 'text' in r ? r : { text: '', event: { type: 'result' } };
            },
            // The retry is a turn: it runs only under the spend cap.
            () => {
              try {
                this._checkBudgets(name, managed);
                return undefined;
              } catch (err) {
                return (err as Error).message;
              }
            },
          );
          result = structured.result;
        }
        const after = this._statsSnapshot(managed);
        // From the mark, not from `ledgerBefore`: a turn the engine started and
        // finished while this one waited has its own row, and is not this send's.
        const base = managed.ledgerMark ?? ledgerBefore;
        const usage = {
          tokensIn: Math.max(0, after.tokensIn - base.tokensIn) + moves.tokensIn,
          tokensOut: Math.max(0, after.tokensOut - base.tokensOut) + moves.tokensOut,
          costUsd: Math.max(0, after.costUsd - base.costUsd) + moves.costUsd,
        };

        // Update the resume-capable session ID if available (skip disk persist
        // for ephemeral sessions that were started with skipPersistence)
        const resumableId = this._managedResumeId(managed);
        if (resumableId) {
          managed.claudeSessionId = resumableId;
          if (!managed.skipPersistence) {
            this._persistSession(name, managed);
          }
        }

        if ('text' in result) {
          // The CLI reports turn-level failures (invalid --model, auth loss) as a
          // result event with is_error and the explanation as its text — without
          // surfacing that here, the error text is indistinguishable from a reply.
          //
          // Deliberately NOT widened to `stop_reason === 'error'`: agy reaches this
          // point with that stop reason while carrying a usable reply, and `error` is
          // read as a hard failure downstream — openai-compat answers 502 and drops
          // the reply, ultraplan discards the plan. The ledger learns the outcome from
          // the session's own counter instead (see `_recordRunTurn`).
          const evt = (result as { event?: Record<string, unknown> }).event;
          if (evt?.is_error) {
            turnError = String(
              (evt.result as string) || turnLimitError(evt, managed.config.maxTurns) || result.text || 'turn failed',
            );
          } else if (evt?.stop_reason === 'process_exit') {
            // A long-running engine process that dies mid-turn resolves the send
            // with whatever it had streamed and no result event. That is an
            // unfinished turn, not a reply: the partial text stays in `output`,
            // and the exit code goes into the error the caller sees.
            const code = evt.exit_code;
            turnError =
              `the ${managed.config.engine || 'claude'} process exited` +
              `${typeof code === 'number' ? ` with code ${code}` : ''} before the turn finished` +
              `${typeof evt.stderr_tail === 'string' ? evt.stderr_tail : ''}`;
          }
          if (typeof evt?.stop_detail === 'string') stopDetail = evt.stop_detail;
          // Stopped at a spend cap: the partial reply stays in `output`, the cap is the error.
          if (budgetWatch?.tripped) turnError = budgetWatch.tripped.message;
          // Ended by the runtime: the reason is its own, not the engine's last words as it was stopped.
          else if (turnError && managed.halted) turnError = managed.halted;
          // The whole reply too: an engine that streams nothing has written its blocks here.
          if (relay) relay.take(result.text);
          // Surfaced here because this is the one place every caller funnels
          // through. The result event was dropped at this line, and it is the
          // only record of a blocked call: the turn itself still reports success.
          const permissionDenials = readPermissionDenials(evt);
          const images = readGeneratedMedia(evt, 'generated_images');
          const videos = readGeneratedMedia(evt, 'generated_videos');
          // An info command the engine answered itself is not a turn: no ledger
          // row, and nothing a handoff should carry as conversation.
          localCommand = result.localCommand === true;
          // An orchestrated send records the user's message and the final answer itself.
          if (!localCommand && internal.record === false) {
            if (!turnError) managed.pendingHandoff = undefined;
          } else if (!localCommand) {
            // The record holds what the caller said, never the replayed history in
            // front of it — a second handoff would otherwise nest one inside the other.
            managed.transcript ??= newTranscript();
            recordExchange(managed.transcript, 'user', message.trim() ? message : sent);
            if (!turnError) {
              recordExchange(managed.transcript, 'assistant', result.text);
              managed.pendingHandoff = undefined;
            }
          }
          if (!turnError && !localCommand) this._entryMoved(name, managed);
          const value = structured?.structuredOutput;
          // Its answers go back to whoever they answer; one turn started for a sender's messages answers with its text.
          this._messaging.turnEnded(
            name,
            { turn: turnId, text: result.text, error: turnError, forMessages, inbox: msgInbox },
            relay,
          );
          // A swarm member's posts go on the board and its actions run; the caller sees the rest.
          const said = swarm ? swarm.turnEnded(name, { text: result.text, error: turnError }) : result.text;
          launched = {
            // A value the engine reported beside an empty reply (`structured_output`) is the answer.
            output: said || (value !== undefined ? JSON.stringify(value) : ''),
            sessionId: this._managedResumeId(managed),
            error: turnError,
            ...(stopDetail && !turnError ? { stopDetail } : {}),
            events: [],
            usage,
            ...(permissionDenials.length ? { permissionDenials } : {}),
            ...(images.length ? { images } : {}),
            ...(videos.length ? { videos } : {}),
            ...(localCommand ? { localCommand: true as const } : {}),
            ...(value !== undefined ? { structuredOutput: value } : {}),
            ...(structured?.structuredOutputError ? { structuredOutputError: structured.structuredOutputError } : {}),
            ...(moves.records.length ? { failovers: moves.records } : {}),
            ...(budgetWatch?.tripped ? { budgetLimited: true as const } : {}),
            ...waited,
          };
        } else {
          this._messaging.turnEnded(name, { turn: turnId, text: '', forMessages, inbox: msgInbox }, relay);
          swarm?.turnEnded(name, { text: '' });
          launched = {
            output: '',
            sessionId: this._managedResumeId(managed),
            events: [],
            usage,
            ...(moves.records.length ? { failovers: moves.records } : {}),
            ...waited,
          };
        }
      } catch (err) {
        // A turn stopped at a spend cap ends with that, whatever the engine made of the stop.
        // So does one the runtime interrupted for another reason (a person, the coordinator, its swarm ending):
        // what the engine printed as its process was ended is not why the turn failed.
        // A send that had already timed out when its session was stopped keeps its timeout.
        const timedOut = managed.halted === stoppedReason(name) && /^Timeout waiting for /.test((err as Error).message);
        const thrown =
          budgetWatch?.tripped ?? (managed.halted && !timedOut ? new Error(managed.halted, { cause: err }) : err);
        turnError = (thrown as Error).message;
        if (msgDispatched) this._messaging.turnEnded(name, { turn: turnId, error: turnError, inbox: msgInbox });
        swarm?.turnEnded(name, { text: '', error: turnError });
        throw thrown;
      } finally {
        budgetWatch?.stop();
        // What the alias ran is the engine's to say; the registry's reading stands in until it has.
        const ran = sendAlias && (managed.session as { engineModel?: string }).engineModel;
        if (ran && !turnError) dims.model = ran;
        // A turn stopped at its spend cap: so is the background work it left running, which would
        // spend on past the cap with no turn to stop. Nobody waits for it.
        if (budgetWatch?.tripped) stoppedBackground = this._stopBackgroundWork(name, managed);
        // Started with the session; a row waits for it only on a first turn quicker than `--version`.
        if (managed.versionRead && !managed.versionRead.done) await managed.versionRead.promise;
        if (localCommand) managed.ledgerMark = this._statsSnapshot(managed);
        else {
          const kept = moves.records.length ? { nodeKind: options.nodeKind, taskKind: options.taskKind } : dims;
          const rowDims = noted ? { ...kept, turnNote: true } : kept;
          this._recordRunTurn(
            name,
            managed,
            managed.ledgerMark ?? ledgerBefore,
            startedAt,
            turnError ?? stopDetail,
            options.parentRunId,
            // A turn stopped at a spend cap says so on its row, whatever error it ended with.
            budgetWatch?.tripped ? { ...rowDims, limited: 'budget' } : rowDims,
          );
        }
      }
      if (leftBackground) {
        const backgroundLost =
          'background work was stopped as the session left the engine process it ran in, at a usage ' +
          `limit (${leftBackground} not reported back)`;
        this.logger.warn(`[SessionManager] ${name}: ${backgroundLost}`);
        launched = { ...launched, backgroundLost };
      }
      if (stoppedBackground) {
        const note = `the background work its turn launched was stopped with the engine process (${stoppedBackground} not reported back)`;
        launched = { ...launched, error: [launched.error, note].filter(Boolean).join('; ') };
      }
      // The launch turn has its ledger row; the engine turns that report its work have theirs.
      return background && !budgetWatch?.tripped
        ? await this._awaitBackground(name, managed, background, launched, backgroundDeadline)
        : launched;
    } finally {
      if (background && managed.background === background) managed.background = undefined;
      if (workspaceHold) this._releaseWhenIdle(managed, workspaceHold);
      // Messages held for a turn that was never sent wait again.
      if (msgInbox && !msgDispatched) this._messaging.released(name, msgInbox.ids);
      releaseChain();
      // Free now: what waits for the session is handed over (a turn of its own where the wake rules allow).
      this._messaging.idle(name);
    }
  }

  /**
   * Wait for the background work a send's turn left running (a Claude workflow or background
   * sub-agent, a grok run) to report back, and return the launch reply followed by the full text of
   * the engine turns that reported it, their spend added to the send's. The caller holds the send
   * chain and the workspace meanwhile. The wait ends at the send's deadline, at an interrupt, or when
   * the session stops or its engine process ends; the result then says so, and where the text of
   * the turns that report the rest is written. Under a spend cap the work is measured while the send
   * waits, and past the cap it is stopped with the engine process it runs in, which ends the wait.
   */
  private async _awaitBackground(
    name: string,
    managed: ManagedSession,
    waiter: BackgroundWaiter,
    launched: SendResult,
    deadline: number,
  ): Promise<SendResult> {
    const session = managed.session;
    const pending = (): number => session.pendingBackground?.() ?? 0;
    // Work that stopped counting unreported is not done: it may still be running in the engine.
    const expired0 = session.expiredBackground?.() ?? 0;
    const expired = (): number => (session.expiredBackground?.() ?? 0) - expired0;
    if (pending() === 0) return launched;
    const interrupts = managed.interrupts ?? 0;
    const startedAt = Date.now();
    const watch = (waiter.budgetWatch = this._watchBackgroundBudget(name, managed, waiter));
    let outcome: 'done' | 'expired' | 'timeout' | 'interrupted' | 'stopped' | 'budget';
    try {
      outcome = await new Promise((resolve) => {
        const check = (): void => {
          const ended = watch?.tripped
            ? 'budget'
            : this.sessions.get(name) !== managed || managed.session !== session || !session.isReady
              ? 'stopped'
              : pending() === 0
                ? expired() > 0
                  ? 'expired'
                  : 'done'
                : (managed.interrupts ?? 0) !== interrupts
                  ? 'interrupted'
                  : Date.now() >= deadline
                    ? 'timeout'
                    : undefined;
          if (!ended) return;
          clearInterval(poll);
          clearTimeout(timer);
          session.removeListener(SESSION_EVENT.BACKGROUND_DONE, check);
          session.removeListener(SESSION_EVENT.CLOSE, check);
          waiter.wake = undefined;
          resolve(ended);
        };
        const poll = setInterval(check, BACKGROUND_POLL_MS);
        const timer = setTimeout(check, Math.max(0, deadline - Date.now()));
        session.on(SESSION_EVENT.BACKGROUND_DONE, check);
        session.on(SESSION_EVENT.CLOSE, check);
        waiter.wake = check;
      });
    } finally {
      watch?.stop();
      waiter.budgetWatch = undefined;
    }
    // Work the engine stopped at its own spend cap (Claude Code's `--max-budget-usd`) ends with no
    // report; its spend is the session's by now, and the wait ended at the cap, not with the work done.
    let capped: BudgetExceededError | undefined;
    if ((outcome === 'done' || outcome === 'expired') && !watch?.tripped) {
      capped = this._budgetOver(name, managed, false, 'background');
      if (capped) outcome = 'budget';
    }
    const turns = waiter.turns;
    const sum = (key: 'tokensIn' | 'tokensOut' | 'costUsd'): number =>
      (launched.usage?.[key] ?? 0) + turns.reduce((n, t) => n + t[key], 0);
    const notes: string[] = [];
    const failed = turns.filter((t) => !t.ok).length;
    if (failed) notes.push(`${failed} of the engine turns that reported background work failed`);
    if (outcome === 'budget') {
      // The cap's own words: which session's cap, what was spent, and that the work was stopped.
      notes.push((capped ?? (watch?.tripped as BudgetExceededError)).message);
    } else if (outcome === 'expired') {
      notes.push(
        `background work did not report back in time (${expired()} piece${expired() === 1 ? '' : 's'}) and may ` +
          `still be running; the full text of any turn that reports it is written to ${engineTurnsDir(name)}`,
      );
      this.logger.warn(`[SessionManager] ${name}: ${notes[notes.length - 1]}`);
    } else if (outcome !== 'done') {
      const left = pending();
      const why =
        outcome === 'timeout'
          ? `after ${Math.round((Date.now() - startedAt) / 1000)}s of waiting, at the send's timeout`
          : outcome === 'interrupted'
            ? `when the session was interrupted${managed.halted && managed.halted !== interruptedReason(name) ? ` (${managed.halted})` : ''}`
            : 'when the session stopped or its engine process ended, which ends it';
      notes.push(
        `background work was still running ${why}` +
          (left ? ` (${left} not reported back)` : '') +
          (outcome === 'timeout' || outcome === 'interrupted'
            ? `; the full text of the turns that report it is written to ${engineTurnsDir(name)}`
            : ''),
      );
      this.logger.warn(`[SessionManager] ${name}: ${notes[notes.length - 1]}`);
    }
    return {
      ...launched,
      output: [launched.output, ...turns.map((t) => t.text)].filter((t) => t.trim()).join('\n\n'),
      usage: { tokensIn: sum('tokensIn'), tokensOut: sum('tokensOut'), costUsd: sum('costUsd') },
      ...(notes.length ? { error: [launched.error, ...notes].filter(Boolean).join('; ') } : {}),
      ...(outcome === 'budget' ? { budgetLimited: true as const } : {}),
    };
  }

  /**
   * The executor session of an orchestrated session, started — or started
   * again, after a stop or an idle timeout — when it is not running. `entry`:
   * the engine a task runs on (`<executor-task engine>`, or `executor.engines`
   * in turn); one other than the executor's own runs on an executor beside it
   * (`executorPlacement`), which works as the executor does. Its name.
   */
  private async _executorSession(name: string, managed: ManagedSession, entry?: string): Promise<string> {
    const spec = managed.config.executor as ExecutorSpec;
    const { key, target } = executorPlacement(spec, entry);
    const child = executorSessionName(name, key);
    const running = this.sessions.get(child);
    if (running) {
      if (running.config.executorOf !== name) {
        throw new Error(`a session named '${child}' exists and is not the executor of '${name}'`);
      }
      return child;
    }
    const refuseStopped = (): void => {
      if (managed.stopping || this.sessions.get(name) !== managed) throw new SessionStoppedError(stoppedReason(name));
    };
    refuseStopped();
    // The executor's engine, or the task's: its model, effort and agent are the target's, and the
    // executor's command, one engine's, goes only to an executor on that engine.
    const on = target ?? spec;
    const sameEngine = on.engine === spec.engine;
    const effort = target ? (target.effort ?? (sameEngine ? spec.effort : undefined)) : spec.effort;
    await this.startSession({
      name: child,
      engine: on.engine,
      cwd: managed.cwd,
      ...(managed.config.addDir?.length ? { addDir: managed.config.addDir } : {}),
      ...(managed.config.disallowedTools?.length ? { disallowedTools: managed.config.disallowedTools } : {}),
      ...(managed.config.mcpServers ? { mcpServers: managed.config.mcpServers } : {}),
      ...(on.model ? { model: on.model } : {}),
      ...(effort ? { effort } : {}),
      ...(spec.permissionMode ? { permissionMode: spec.permissionMode } : {}),
      ...(spec.sandboxMode ? { sandboxMode: spec.sandboxMode } : {}),
      ...(spec.turnCommand && sameEngine ? { turnCommand: spec.turnCommand } : {}),
      ...(on.acpAgent ? { acpAgent: on.acpAgent } : {}),
      ...(on.a2aAgent ? { a2aAgent: on.a2aAgent } : {}),
      ...(on.customEngine ? { customEngine: on.customEngine } : {}),
      ...(spec.fallbackEngines?.length ? { fallbackEngines: spec.fallbackEngines } : {}),
      ...(managed.skipPersistence ? { noSessionPersistence: true } : {}),
      ...(managed.config.ownerRunId ? { ownerRunId: managed.config.ownerRunId } : {}),
      ...(managed.config.workspaceLock ? { workspaceLock: managed.config.workspaceLock } : {}),
      ...(managed.config.workspaceLockTimeoutMs
        ? { workspaceLockTimeoutMs: managed.config.workspaceLockTimeoutMs }
        : {}),
      executorOf: name,
    });
    try {
      refuseStopped();
    } catch (err) {
      // Stopped while its executor started: the stop did not find this one.
      if (this.sessions.has(child)) await this.stopSession(child).catch(() => undefined);
      throw err;
    }
    return child;
  }

  // ─── Delegation ────────────────────────────────────────────────────────────

  /**
   * The session's config as its engine gets it: its MCP servers with the session's own server added
   * — the delegation tools when it delegates, the messaging tools when it asked for them — which
   * reaches the session endpoint with this session's token. The token and the server stay off the
   * session's own config, so neither is persisted nor handed to an executor or a child.
   */
  private async _withSessionServer(
    name: string,
    config: SessionConfig,
    memberTools: boolean,
    delegates: boolean,
  ): Promise<SessionConfig> {
    const endpoint = this._endpoint();
    const url = await endpoint.url();
    const launch = delegateMcpLaunch();
    const readOnly = readsOnly(config);
    return {
      ...config,
      mcpServers: {
        ...config.mcpServers,
        [delegates ? DELEGATE_SERVER : MEMBER_SERVER]: {
          command: launch.command,
          args: launch.args,
          env: {
            ...(delegates
              ? {
                  CLAWO_DELEGATE_URL: url,
                  CLAWO_DELEGATE_TOKEN: endpoint.token(name),
                  ...(readOnly ? { [DELEGATE_READ_ONLY_ENV]: '1' } : {}),
                }
              : {}),
            ...(memberTools
              ? { CLAWO_MEMBER_TOOLS: '1', CLAWO_MEMBER_URL: url, CLAWO_MEMBER_TOKEN: endpoint.token(name) }
              : {}),
          },
        },
      },
    };
  }

  /**
   * The sessions' endpoint: the delegation tools, the messaging routes and an agent's own workflow,
   * each call with a session's token.
   */
  private _endpoint(): DelegationEndpoint {
    this._delegation ??= new DelegationEndpoint(
      (session, route, args) =>
        MEMBER_ROUTES.has(route)
          ? this._memberCall(session, route, args)
          : route === WORKFLOW_ROUTE
            ? this._workflowCall(session, args)
            : this._delegateCall(session, route as DelegateToolName, args),
      (route) => MEMBER_ROUTES.has(route) || route === WORKFLOW_ROUTE || DELEGATE_TOOLS.some((t) => t.name === route),
    );
    return this._delegation;
  }

  /** What a delegating session's engine processes off the standing forum are told: where `clawo delegate` calls back. */
  private async _delegateEnv(name: string): Promise<Record<string, string>> {
    const endpoint = this._endpoint();
    return { CLAWO_MEMBER_URL: await endpoint.url(), CLAWO_MEMBER_TOKEN: endpoint.token(name) };
  }

  /**
   * A workflow the session's agent wrote, sent with the session's token (the endpoint has checked
   * it): started for a session that may start agents (`delegation`), as one of its delegations —
   * the mode `workflow` on clawo's route, held to `delegation.modes`, its agents at a time and its
   * spend, held to the session as an agent's workflow is, and kept with its agents (`delegate_list`,
   * `delegate_wait`, `delegate_stop`). Answers once the run has started.
   */
  private async _workflowCall(session: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const managed = this.sessions.get(session);
    const spec = managed?.config.delegation;
    if (!managed || !spec || typeof spec !== 'object') {
      throw new Error(`session '${session}' does not delegate, so its agent starts no workflow`);
    }
    if (!args.spec || typeof args.spec !== 'object' || Array.isArray(args.spec)) {
      throw new Error('spec must be a workflow spec: { name, nodes }');
    }
    const workflow = args.spec as Record<string, unknown>;
    const out = await this._delegate(
      session,
      managed,
      spec,
      {
        task: typeof workflow.name === 'string' && workflow.name.trim() ? `workflow ${workflow.name}` : 'workflow',
        mode: {
          verb: 'workflow',
          route: 'clawo',
          workflow,
          ...(args.contract !== undefined ? { contract: args.contract } : {}),
        },
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.timeoutMinutes !== undefined ? { timeoutMinutes: args.timeoutMinutes } : {}),
      },
      0,
    );
    const record = typeof out.runId === 'string' ? this.kernel.get(out.runId) : undefined;
    return {
      ...out,
      ...(record ? { workflow: record.workflow, state: record.state, nodes: Object.keys(record.nodes) } : {}),
    };
  }

  /** What a plain session's engine processes are told: who they act for, and where to call back. */
  private async _memberEnv(name: string): Promise<Record<string, string> | undefined> {
    const member = this._messaging.memberName(name);
    if (!member) return undefined;
    const endpoint = this._endpoint();
    return {
      CLAWO_MEMBER_URL: await endpoint.url(),
      CLAWO_MEMBER_TOKEN: endpoint.token(name),
      CLAWO_MEMBER_NAME: member,
      CLAWO_MEMBER_FORUM: this._messaging.forumId,
      CLAWO_MEMBER_PENDING: this._messaging.pendingMarker(name) ?? '',
    };
  }

  /** One messaging call of a session's agent, its CLI or its engine's hook (the endpoint has checked its token). */
  private async _memberCall(session: string, route: string, args: Record<string, unknown>): Promise<unknown> {
    const messaging = this._messaging;
    const member = messaging.memberName(session);
    if (!member) throw new Error(`session '${session}' is not on the standing forum`);
    const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);
    const list = (v: unknown): string[] =>
      Array.isArray(v)
        ? v.filter((x): x is string => typeof x === 'string')
        : typeof v === 'string'
          ? v.split(/[\s,]+/).filter(Boolean)
          : [];
    switch (route) {
      case 'msg/send': {
        const text = str(args.text);
        if (!text) throw new Error('text is required');
        const names = list(args.to);
        if (!names.length) throw new Error('to names no one');
        const to = names.map((n) => {
          const m = messaging.resolve(n);
          if (!m) throw new Error(`nobody named '${n}' is on the forum (clawo msg who lists who is)`);
          return m;
        });
        const re = list(args.re);
        const r = await messaging.sendAndDeliver({
          from: member,
          to,
          text,
          // An answer to a message its recipient sent is a reply, as msg/reply sends it.
          kind: messaging.answerKind(member, to, re),
          ...(str(args.summary) ? { summary: str(args.summary) } : {}),
          ...(re.length ? { re } : {}),
        });
        return {
          ok: true,
          id: r.post.id,
          delivered: r.delivered,
          queued: r.queued,
          ...(r.refused ? { refused: r.refused } : {}),
        };
      }
      case 'msg/reply': {
        const id = str(args.id);
        const text = str(args.text);
        if (!id || !text) throw new Error('id and text are required');
        const asked = messaging.read(session, id);
        if (!asked || asked.from === member) throw new Error(`no message ${id} was sent to you`);
        if (asked.script) throw new Error(`${id} came from a script (${asked.from}); it takes no answer`);
        const r = await messaging.sendAndDeliver({ from: member, to: [asked.from], text, kind: 'reply', re: [id] });
        return {
          ok: true,
          id: r.post.id,
          delivered: r.delivered,
          queued: r.queued,
          ...(r.refused ? { refused: r.refused } : {}),
        };
      }
      case 'msg/inbox':
        return { ok: true, member, messages: messaging.inbox(session, args.all !== true) };
      case 'msg/read': {
        const id = str(args.id);
        const m = id ? messaging.read(session, id) : undefined;
        if (!m) throw new Error(`no message ${id ?? ''} for you`);
        return { ok: true, message: m };
      }
      case 'msg/who':
        return { ok: true, you: member, members: await messaging.whoNow() };
      case 'hook/claim': {
        const text = messaging.claimForHook(session);
        return { ok: true, ...(text ? { text } : {}) };
      }
      default:
        throw new Error(`no route ${route}`);
    }
  }

  /** One delegate tool call of the session `parent`'s agent (the endpoint has checked its token). */
  private async _delegateCall(
    parent: string,
    tool: DelegateToolName,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const managed = this.sessions.get(parent);
    const spec = managed?.config.delegation;
    if (!managed || !spec || typeof spec !== 'object') throw new Error(`session '${parent}' does not delegate`);
    const wait = waitSecondsOf(args.waitSeconds);
    switch (tool) {
      case 'delegate':
        return this._delegate(parent, managed, spec, args, wait);
      case 'delegate_wait':
        return this._delegateOutcome(parent, this._findDelegate(parent, args.name), wait);
      case 'delegate_send': {
        const agent = this._findDelegate(parent, args.name);
        if (typeof args.message !== 'string' || !args.message.trim()) throw new Error('message must say the next task');
        if (agent.kind === 'run') {
          throw new Error(`'${agent.agent}' is a run: it takes no further task; delegate a new one`);
        }
        return this._delegateSend(parent, agent.session, args.message, wait, { command: commandArg(args.command) });
      }
      case 'delegate_list':
        return { ok: true, agents: this._delegateAgents(parent).map((a) => this._delegateInfo(parent, a)) };
      case 'delegate_stop': {
        const agent = this._findDelegate(parent, args.name);
        const info = this._delegateInfo(parent, agent);
        await this._stopDelegate(parent, agent);
        return {
          ok: true,
          agent: info.agent,
          ...(agent.kind === 'session' ? { session: agent.session } : { runId: agent.run.runId }),
          stopped: true,
          costUsd: info.costUsd,
        };
      }
    }
    throw new Error(`no tool ${String(tool)}`);
  }

  /**
   * `delegate`: a child started on the engine the agent named, or one it named before, given the
   * task — through a command when it names one. With a mode, the mode's route is decided for the
   * engine named, else for the session's own: a native or source route runs on a child on the
   * engine that has the mode; clawo's route, and every goal, as a workflow run whose parent is
   * the session.
   */
  private async _delegate(
    parent: string,
    managed: ManagedSession,
    spec: DelegationSpec,
    args: Record<string, unknown>,
    wait: number,
  ): Promise<Record<string, unknown>> {
    if (typeof args.task !== 'string' || !args.task.trim()) throw new Error('task must say what the agent should do');
    const given = typeof args.name === 'string' && args.name.trim() ? args.name : undefined;
    const command = commandArg(args.command);
    const minutes = minutesArg(args.timeoutMinutes);
    let opts =
      args.mode !== undefined ? this._delegateModeOptions(parent, managed, spec, args.mode, minutes) : undefined;
    if (opts && command !== undefined) {
      throw new Error('command and mode cannot be combined: a mode runs its own command where it has one');
    }
    // A command, or a task that is itself one, is held as a mode is, and never runs in a paid cloud.
    const commandProblem = opts ? undefined : agentCommandOf(command, args.task, spec);
    if (commandProblem) throw new Error(commandProblem);
    // An agent it already has, by that name: the task goes to it.
    const existing = given
      ? this._delegatesOf(parent).find((c) => c === childSessionName(parent, 0, given))
      : undefined;
    if (existing) {
      if (opts) {
        throw new Error(
          `'${given}' is an agent of this session already; a mode starts a new one: give it another name`,
        );
      }
      return this._delegateSend(parent, existing, args.task, wait, {
        command,
        ...(minutes ? { timeoutMs: minutes * 60_000 } : {}),
      });
    }
    // A name a run of the session holds while it runs is that run's: another agent by it could not be told apart.
    const named = given ? this._agentName(parent, childSessionName(parent, 0, given)) : undefined;
    const holder = named ? managed.delegateRuns?.get(named) : undefined;
    if (holder && !holder.task.done) {
      throw new Error(
        `'${named}' is a run of this session still on its task: delegate_wait for it, or give the agent another name`,
      );
    }

    const target =
      args.engine === undefined || args.engine === null || args.engine === '' ? undefined : delegateTarget(args.engine);
    if (!target && !opts)
      throw new Error('engine must name an engine, e.g. "codex" or "codex:gpt-5.5", or give a mode');
    if (target && !engineAllowed(target, spec.engines)) {
      throw new Error(`session '${parent}' delegates only to ${spec.engines!.join(', ')}`);
    }
    // Counted with the children still starting (delegate calls run concurrently) and the runs still running.
    const live = this._delegateAgents(parent).filter((a) => a.kind === 'session' || !a.run.task.done).length;
    const busy = live + (managed.delegatesStarting ?? 0);
    const maxChildren = spec.maxChildren ?? DEFAULT_DELEGATION_CHILDREN;
    if (busy >= maxChildren) {
      throw new Error(`'${parent}' has ${busy} agents, as many as it may have at a time; stop one with delegate_stop`);
    }
    const depth = this._delegationDepth(parent) + 1;
    const maxDepth = spec.maxDepth ?? DEFAULT_DELEGATION_DEPTH;
    if (depth > maxDepth) throw new Error(`delegation goes ${maxDepth} levels deep, and '${parent}' is at the last`);
    // Refused before anything starts, like a send: the children's spend counts against this session's cap.
    this._checkBudgets(parent, managed);

    let childTarget = target;
    let mode: { opts: ModeOptions; decision: ModeRouteDecision } | undefined;
    if (opts) {
      const view = this._delegateModeView(parent, target);
      // The engine the agent named is the one the mode runs on: where it has no native entry for
      // the mode, clawo's version runs there rather than a child on another engine (whose quota is
      // then not read). A route the agent gave still wins.
      const honour = !!target && (!opts.route || opts.route === 'auto');
      // The agent's slot is held while the route is decided (auto may read a source's quota), so
      // concurrent calls count it, until the child it starts or the run takes it over.
      managed.delegatesStarting = (managed.delegatesStarting ?? 0) + 1;
      let decision: ModeRouteDecision;
      try {
        decision = await decideModeRoute(
          honour ? { ...this._modeHost, readQuota: undefined } : this._modeHost,
          view,
          opts,
        );
      } finally {
        managed.delegatesStarting -= 1;
      }
      if (honour) {
        const label = String(args.engine).trim();
        if (decision.kind === 'source') {
          const refusal = clawoRefusal(opts, view.readOnly);
          if (refusal) {
            throw new Error(
              `${label} has no native ${opts.verb}, and ${refusal}; give route '${decision.engine}' to run it there`,
            );
          }
          decision = {
            kind: 'clawo',
            engine: view.target,
            template: opts.verb,
            reason: `${label} has no verified native ${opts.verb}: clawo's version runs on ${label}`,
          };
        }
        if (decision.kind === 'clawo' && !opts.engines?.length) opts = { ...opts, engines: [label] };
      }
      if (opts.verb === 'goal' || decision.kind === 'clawo') {
        return this._delegateRun(parent, managed, view, args.task, opts, decision, given, wait);
      }
      // The engine that runs it natively: the one named, the session's own, or the source. A source
      // that is the engine decided for (Claude Code's workflow, moved to a child with ultracode) is
      // the one named, or the session's own: its model and effort kept.
      const own = decision.kind === 'native' || decision.engine === view.target;
      childTarget = own ? (target ?? this._ownTarget(managed)) : delegateTarget(decision.engine);
      mode = { opts, decision };
    }
    const engineTarget = childTarget!;

    managed.delegateCount = (managed.delegateCount ?? 0) + 1;
    const child = childSessionName(parent, managed.delegateCount, given);
    if (this.sessions.has(child)) throw new Error(`a session named '${child}' exists; give the agent another name`);
    const cfg = managed.config;
    // The child works as the session does: in its directory, read-only when it is, on its fallback
    // engines, and its turns return once the background work they leave has reported back.
    const childConfig: Partial<SessionConfig> & { name: string } = {
      name: child,
      engine: engineTarget.engine,
      ...(engineTarget.model ? { model: engineTarget.model } : {}),
      ...(engineTarget.effort ? { effort: engineTarget.effort } : {}),
      ...(engineTarget.acpAgent ? { acpAgent: engineTarget.acpAgent } : {}),
      ...(engineTarget.customEngine ? { customEngine: engineTarget.customEngine } : {}),
      ...(engineTarget.a2aAgent ? { a2aAgent: engineTarget.a2aAgent } : {}),
      cwd: managed.cwd,
      ...(cfg.addDir?.length ? { addDir: cfg.addDir } : {}),
      // No further than the session: its own limits on its engine, the same reach in another's words.
      ...this._heldChild(managed, engineTarget.engine),
      ...(cfg.fallbackEngines?.length ? { fallbackEngines: cfg.fallbackEngines } : {}),
      // Claude Code's workflows are a setting of the session that runs them.
      ...(mode?.decision.setting === 'ultracode' ? { ultracode: true } : {}),
      ...(cfg.ownerRunId ? { ownerRunId: cfg.ownerRunId } : {}),
      ...(cfg.workspaceLock ? { workspaceLock: cfg.workspaceLock } : {}),
      ...(cfg.workspaceLockTimeoutMs ? { workspaceLockTimeoutMs: cfg.workspaceLockTimeoutMs } : {}),
      ...this._childCap(parent),
      awaitBackground: true,
      // Kept out of the registry only: the engine keeps its conversation (a Codex rollout, a
      // persisted thread), which is what its live spend, sub-agents and reviewers are read from.
      skipPersistence: true,
      delegatedBy: parent,
    };
    // The root's limits hold for the whole tree. The last level gets no delegation: it works on
    // its own. Every other level delegates by the channels its engine has.
    if (depth < maxDepth) childConfig.delegation = spec;
    // A run that ended under the name the agent gave answers to it no more: the name is this agent's.
    if (named && managed.delegateRuns?.get(named)?.task.done) managed.delegateRuns.delete(named);

    // A tool call is answered within what its engine waits for it: the child's start comes off the wait.
    const startedAt = Date.now();
    const interrupts = managed.interrupts ?? 0;
    managed.delegatesStarting = (managed.delegatesStarting ?? 0) + 1;
    try {
      await this.startSession(childConfig);
    } finally {
      managed.delegatesStarting -= 1;
    }
    // Stopped or interrupted while the child started: the child does not get the task.
    if (this.sessions.get(parent) !== managed || (managed.interrupts ?? 0) !== interrupts) {
      const stopped = this.sessions.get(parent) !== managed;
      await this.stopSession(child).catch(() => undefined);
      throw new Error(`'${parent}' was ${stopped ? 'stopped' : 'interrupted'} while the agent started`);
    }
    const left = Math.max(0, wait - (Date.now() - startedAt) / 1000);
    return this._delegateSend(parent, child, args.task, left, {
      command,
      ...(minutes && !mode ? { timeoutMs: minutes * 60_000 } : {}),
      ...(mode ? { mode } : {}),
    });
  }

  /**
   * The mode a delegate call asks for, held to the session: a verb `delegation.modes` lets it run,
   * engines `delegation.engines` lets it use, the caller's contract (`delegation.contract`) over
   * one the agent wrote, which counts only as self-assessed, and what the agent wrote (a
   * workflow, a contract) held to the session as a workflow it writes is (`normalizeAgentSpec`).
   */
  private _delegateModeOptions(
    parent: string,
    managed: ManagedSession,
    spec: DelegationSpec,
    raw: unknown,
    minutes: number | undefined,
  ): ModeOptions {
    let given: unknown = raw;
    if (typeof raw === 'string' && raw.trim().startsWith('{')) {
      try {
        given = JSON.parse(raw) as unknown;
      } catch (err) {
        throw new Error(`mode takes a verb, verb@route or the options as JSON: ${(err as Error).message}`);
      }
    }
    if (typeof given !== 'string' && (!given || typeof given !== 'object' || Array.isArray(given))) {
      throw new Error('mode takes a verb, verb@route or the options as JSON');
    }
    const parsed = parseModeSpec(given as string | ModeOptions);
    if (!modeAllowed(spec, parsed.verb)) {
      throw new Error(`session '${parent}' may not run ${parsed.verb} (delegation.modes)`);
    }
    for (const e of parsed.engines ?? []) {
      if (!engineAllowed(delegateTarget(e), spec.engines)) {
        throw new Error(
          `${parsed.verb} on ${e} is refused: session '${parent}' delegates only to ${spec.engines!.join(', ')}`,
        );
      }
    }
    // What the agent writes is held to the session as a workflow it writes is.
    const held = this._agentSpecParent(parent, managed);
    const opts: ModeOptions = { ...parsed };
    delete opts.contract;
    delete opts.contractBy;
    // The caller's contract decides. With none, one the agent wrote is held as the contract of a
    // workflow it wrote is (checks that run on the host only for a session that runs commands
    // unsandboxed) and counts only as self-assessed.
    if (spec.contract) {
      opts.contract = spec.contract;
    } else if (parsed.contract !== undefined) {
      opts.contract = normalizeAgentSpec({ name: 'contract', nodes: [], contract: parsed.contract }, held).contract;
      opts.contractBy = 'agent';
    }
    if (minutes !== undefined) opts.timeoutMinutes = minutes;
    if (opts.workflow && typeof opts.workflow === 'object') {
      const wf = opts.workflow;
      // An agent's own contract rides in its workflow, where the run counts its pass as self-assessed.
      const withContract =
        opts.contractBy === 'agent' && wf.contract === undefined ? { ...wf, contract: opts.contract } : wf;
      opts.workflow = normalizeAgentSpec(withContract, held) as unknown as Record<string, unknown>;
    }
    return opts;
  }

  /**
   * How a mode a delegate call asks for is decided: for the engine named, as a session on it would
   * be (its native modes, its model), under the delegating session's reading and engines; for the
   * session's own engine when it names none.
   */
  private _delegateModeView(parent: string, target: FallbackTarget | undefined): ModeSessionView {
    const own = this._modeHost.session(parent);
    if (!target) return own;
    const key = sourceKey(target);
    const native = SOURCE_NATIVE_MODES[key];
    return {
      ...own,
      engine: target.engine,
      target: key,
      // The child that runs the mode is a new session, started with ultracode where the mode needs it.
      // Its effort is the target's: the session's is a word of its own engine's.
      config: {
        ...own.config,
        engine: target.engine,
        model: target.model,
        effort: target.effort as SessionConfig['effort'],
        ultracode: target.engine === 'claude' ? true : undefined,
      },
      ...(native ? { nativeModes: native } : { nativeModes: undefined }),
    };
  }

  /** The session's own engine as a child takes it: engine, model, effort, preset. */
  private _ownTarget(managed: ManagedSession): FallbackTarget {
    const cfg = managed.config;
    const engine = this._engineOf(managed);
    const preset =
      engine === 'acp'
        ? cfg.acpAgent
        : engine === 'custom'
          ? cfg.customEngine
          : engine === 'a2a'
            ? cfg.a2aAgent
            : undefined;
    if (preset !== undefined && typeof preset !== 'string') {
      throw new Error(`the session runs an ${engine} agent given inline: name the engine the mode runs on`);
    }
    return {
      engine,
      ...(!preset && cfg.model ? { model: cfg.model } : {}),
      ...(cfg.effort ? { effort: cfg.effort } : {}),
      ...(engine === 'acp' && preset ? { acpAgent: preset } : {}),
      ...(engine === 'custom' && preset ? { customEngine: preset } : {}),
      ...(engine === 'a2a' && preset ? { a2aAgent: preset } : {}),
    };
  }

  /**
   * A mode delegated on clawo's route, or a goal: a workflow run whose parent is the session, kept
   * as one of its agents (`delegateRuns`) by the name the agent gave it or `d<n>`. The session's turn
   * goes on while it runs: the run holds none of its sends.
   */
  private async _delegateRun(
    parent: string,
    managed: ManagedSession,
    view: ModeSessionView,
    task: string,
    opts: ModeOptions,
    decision: ModeRouteDecision,
    given: string | undefined,
    wait: number,
  ): Promise<Record<string, unknown>> {
    managed.delegateCount = (managed.delegateCount ?? 0) + 1;
    const agent = this._agentName(parent, childSessionName(parent, managed.delegateCount, given));
    const runs = (managed.delegateRuns ??= new Map());
    const before = runs.get(agent);
    if (before && !before.task.done) throw new Error(`'${agent}' is still on its task; delegate_wait for it`);
    const startedAt = Date.now();
    const job: DelegateRun = {
      verb: opts.verb,
      task: { startedAt, promise: Promise.resolve(), label: opts.verb, waiting: 0 },
    };
    let started!: (runId: string) => void;
    let notStarted!: (err: Error) => void;
    const runStarted = new Promise<string>((resolve, reject) => {
      started = resolve;
      notStarted = reject;
    });
    const base = this._modeHost;
    const host: ModeHost = {
      ...base,
      hold: async () => () => undefined,
      onInterrupt: (_name, cancel) => {
        job.cancel = cancel;
        return () => {
          if (job.cancel === cancel) job.cancel = undefined;
        };
      },
      startRun: async (spec, o) => {
        const record = await base.startRun(spec, o);
        job.runId = record.runId;
        started(record.runId);
        return record;
      },
    };
    runs.set(agent, job);
    job.task.promise = runAsWorkflow(
      host,
      parent,
      view,
      task,
      opts,
      decision,
      base.defaults(),
      modeTimeoutMs(opts, {}),
      startedAt,
    ).then(
      (r) => {
        // A run that never started is the call's refusal, not a job that ended: no notice.
        if (!job.runId) {
          job.task.quiet = true;
          notStarted(new Error(r.error ?? `${opts.verb}'s run did not start`));
        }
        this._delegateEnded(
          parent,
          agent,
          job.task,
          this._delegateDone(parent, agent, r, startedAt, r.mode?.costUsd ?? 0),
        );
      },
      (err: Error) => {
        if (!job.runId) job.task.quiet = true;
        notStarted(err);
        this._delegateEnded(parent, agent, job.task, failedTask(err, startedAt));
      },
    );
    try {
      await runStarted;
    } catch (err) {
      if (runs.get(agent) === job) runs.delete(agent);
      throw err;
    }
    const left = Math.max(0, wait - (Date.now() - startedAt) / 1000);
    return this._delegateOutcome(parent, { kind: 'run', agent, run: job }, left);
  }

  /**
   * A task given to the child `child` — through `command`, or as `mode` — answered with its result,
   * or `running` after `wait` seconds.
   */
  private async _delegateSend(
    parent: string,
    child: string,
    message: string,
    wait: number,
    how: {
      command?: string;
      timeoutMs?: number;
      mode?: { opts: ModeOptions; decision: ModeRouteDecision };
    } = {},
  ): Promise<Record<string, unknown>> {
    const managed = this._getSession(child);
    const agent = this._agentName(parent, child);
    // A command, or a task that is itself one, as a delegate call's: a mode's own command is clawo's.
    const spec = this.sessions.get(parent)?.config.delegation;
    const commandProblem = how.mode
      ? undefined
      : agentCommandOf(how.command, message, typeof spec === 'object' ? spec : undefined);
    if (commandProblem) throw new Error(commandProblem);
    const busy = (): void => {
      if (managed.delegateTask && !managed.delegateTask.done) {
        throw new Error(`'${agent}' is still on its task; delegate_wait for it`);
      }
    };
    busy();
    const startedAt = Date.now();
    // What the working tree had changed before the task, so the files the task changes are told apart.
    const changes = readsOnly(managed.config) ? undefined : await workingChanges(managed.cwd);
    busy();
    if (this.sessions.get(child) !== managed) throw new Error(`'${agent}' was stopped`);
    const label = how.mode ? how.mode.opts.verb : (managed.delegateTask?.label ?? this._engineLabel(managed));
    const task: DelegateTask = { startedAt, promise: Promise.resolve(), label, waiting: 0 };
    const run = async (): Promise<DelegateDone> => {
      const spentBefore = this._treeSpentUsd(child, managed);
      let result: SendResult;
      if (how.mode) {
        // Decided already: the child is on the engine that runs it natively.
        result = await runMode(this._modeHost, child, message, {}, { ...how.mode.opts, route: 'native' });
        if (result.mode) result.mode = { ...result.mode, route: { ...how.mode.decision, session: child } };
      } else {
        result = await this.sendMessage(child, message, {
          ...(how.command !== undefined ? { command: how.command } : {}),
          ...(how.timeoutMs ? { timeout: how.timeoutMs } : {}),
        });
      }
      const live = this.sessions.get(child);
      const spent = live ? Math.max(0, this._treeSpentUsd(child, live) - spentBefore) : 0;
      const done = this._delegateDone(parent, agent, result, startedAt, spent);
      const changedFiles = changes ? await changesSince(managed.cwd, changes) : undefined;
      return changedFiles?.length ? { ...done, changedFiles } : done;
    };
    task.promise = run().then(
      (done) => this._delegateEnded(parent, agent, task, done),
      (err: Error) => this._delegateEnded(parent, agent, task, failedTask(err, startedAt)),
    );
    managed.delegateTask = task;
    return this._delegateOutcome(parent, { kind: 'session', agent, session: child }, wait);
  }

  /** How a delegated task's send ended, its reply on disk. */
  private _delegateDone(
    parent: string,
    agent: string,
    r: SendResult,
    startedAt: number,
    costUsd: number,
  ): DelegateDone {
    const m = r.mode;
    const status: DelegateDone['status'] = !r.error
      ? 'done'
      : r.budgetLimited || m?.status === 'budgetLimited' || failedStatus(r.error) === 'budgetLimited'
        ? 'budgetLimited'
        : 'failed';
    const replyPath = m?.textPath ?? this._saveDelegateReply(parent, agent, r.output ?? '');
    const structured = m?.structured ?? r.structuredOutput;
    const images = m?.images ?? r.images;
    const videos = m?.videos ?? r.videos;
    return {
      ok: !r.error,
      status,
      output: r.output ?? '',
      ...(r.error ? { error: r.error } : {}),
      durationMs: Date.now() - startedAt,
      costUsd: Math.round(costUsd * 10000) / 10000,
      ...(replyPath ? { replyPath } : {}),
      ...(structured !== undefined ? { structured } : {}),
      ...(images?.length ? { images } : {}),
      ...(videos?.length ? { videos } : {}),
      ...(m?.branch ? { branch: m.branch } : {}),
      ...(m?.changedFiles ? { changedFiles: m.changedFiles } : {}),
      ...(m ? { mode: m } : {}),
    };
  }

  /** A delegated reply's whole text, under the run ledger's directory; undefined when it cannot be written. */
  private _saveDelegateReply(parent: string, agent: string, text: string): string | undefined {
    const safe = (s: string): string => s.replace(/[^A-Za-z0-9_.-]+/g, '-');
    const dir = path.join(runsDir(), 'delegates', safe(parent));
    const file = path.join(dir, `${safe(agent)}-${new Date().toISOString().replace(/[:.]/g, '-')}.md`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, text, { mode: 0o600 });
      return file;
    } catch (err) {
      this.logger.warn(`[SessionManager] ${parent}: ${agent}'s reply was not written: ${(err as Error).message}`);
      return undefined;
    }
  }

  /** A delegated task has ended: kept for the next call that asks, and told to the session if no call waits for it. */
  private _delegateEnded(parent: string, agent: string, task: DelegateTask, done: DelegateDone): void {
    task.done = done;
    if (task.waiting > 0 || task.quiet) return;
    const managed = this.sessions.get(parent);
    const member = this._messaging.memberName(parent);
    if (!managed || !member) return;
    const spec = managed.config.delegation as DelegationSpec | undefined;
    this._messaging
      .sendAndDeliver(
        {
          from: 'orchestrator',
          to: [member],
          kind: 'notice',
          text: delegateNotice(agent, task.label, done.status, done.costUsd),
          summary: `delegate ${agent} ended`,
          delegate: agent,
          ...(spec?.notify !== false ? { wake: true } : {}),
        },
        { admit: false },
      )
      .catch((err: Error) =>
        this.logger.warn(`[SessionManager] ${parent}: no notice that ${agent} ended: ${err.message}`),
      );
  }

  /** The delegated task's result as a call answers it, after waiting up to `wait` seconds for it to end. */
  private async _delegateOutcome(parent: string, ref: DelegateRef, wait: number): Promise<Record<string, unknown>> {
    const task = this._taskOf(ref);
    if (task && !task.done && wait > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      task.waiting++;
      try {
        await Promise.race([task.promise, new Promise<void>((resolve) => (timer = setTimeout(resolve, wait * 1000)))]);
      } finally {
        clearTimeout(timer);
        task.waiting--;
      }
    }
    const info = this._delegateInfo(parent, ref);
    if (!task?.done) {
      return task
        ? {
            ok: true,
            ...info,
            runningSeconds: Math.round((Date.now() - task.startedAt) / 1000),
            liveCostUsd: this._delegateSpentUsd(parent, ref, true),
          }
        : { ok: true, ...info };
    }
    const d = task.done;
    const reply =
      d.output.length > DELEGATE_REPLY_CHARS
        ? `${d.output.slice(0, DELEGATE_REPLY_CHARS)}\n[… cut; the whole reply is in ${d.replyPath ?? "the agent's conversation"}]`
        : d.output;
    return {
      ok: d.ok,
      ...info,
      reply,
      ...(d.replyPath ? { replyPath: d.replyPath } : {}),
      ...(d.structured !== undefined ? { structured: d.structured } : {}),
      ...(d.images ? { images: d.images } : {}),
      ...(d.videos ? { videos: d.videos } : {}),
      ...(d.branch ? { branch: d.branch } : {}),
      ...(d.changedFiles ? { changedFiles: d.changedFiles } : {}),
      ...(d.mode ? { mode: d.mode } : {}),
      ...(d.error ? { error: d.error } : {}),
      durationMs: d.durationMs,
    };
  }

  /** The task an agent of a session is on or ended last. */
  private _taskOf(ref: DelegateRef): DelegateTask | undefined {
    return ref.kind === 'run' ? ref.run.task : this.sessions.get(ref.session)?.delegateTask;
  }

  /** Wait for a delegated task to end, as a call that waits for it does: no notice for it then. */
  private async _awaitTask(task: DelegateTask): Promise<void> {
    if (task.done) return;
    task.waiting++;
    try {
      await task.promise;
    } finally {
      task.waiting--;
    }
  }

  /** Stop an agent of a session: its session, or its run, cancelled. No notice comes of it. */
  private async _stopDelegate(parent: string, ref: DelegateRef): Promise<void> {
    const task = this._taskOf(ref);
    if (task) task.quiet = true;
    if (ref.kind === 'session') {
      await this.stopSession(ref.session);
      return;
    }
    if (!ref.run.task.done) {
      if (ref.run.cancel) await ref.run.cancel().catch(() => undefined);
      else if (ref.run.runId) this.kernel.cancel(ref.run.runId);
    }
    const runs = this.sessions.get(parent)?.delegateRuns;
    if (runs?.get(ref.agent) === ref.run) runs.delete(ref.agent);
  }

  /** The live sessions `parent`'s agent delegated to. */
  private _delegatesOf(parent: string): string[] {
    return [...this.sessions].filter(([, m]) => m.config.delegatedBy === parent).map(([name]) => name);
  }

  /** The agents `parent`'s agent delegated to: its live child sessions, then its runs. */
  private _delegateAgents(parent: string): DelegateRef[] {
    const sessions: DelegateRef[] = this._delegatesOf(parent).map((session) => ({
      kind: 'session',
      agent: this._agentName(parent, session),
      session,
    }));
    const runs: DelegateRef[] = [...(this.sessions.get(parent)?.delegateRuns ?? [])].map(([agent, run]) => ({
      kind: 'run',
      agent,
      run,
    }));
    return [...sessions, ...runs];
  }

  /** An agent of `parent`, as the agent names it: the name `delegate` gave back, or its session. */
  private _findDelegate(parent: string, raw: unknown): DelegateRef {
    if (typeof raw !== 'string' || !raw.trim()) throw new Error('name must name an agent this session delegated to');
    const agents = this._delegateAgents(parent);
    const found = agents.find((a) =>
      a.kind === 'session'
        ? a.session === raw.trim() || a.session === childSessionName(parent, 0, raw)
        : a.agent === raw.trim() || a.agent === this._agentName(parent, childSessionName(parent, 0, raw)),
    );
    if (!found) {
      throw new Error(
        `'${raw}' is not an agent of this session${agents.length ? `; its agents: ${agents.map((a) => a.agent).join(', ')}` : ''}`,
      );
    }
    return found;
  }

  /** A child's name to the agent that delegated to it: the session name without its parent's. */
  private _agentName(parent: string, child: string): string {
    return child.startsWith(`${parent}-`) ? child.slice(parent.length + 1) : child;
  }

  /** The engine a child runs on, as a notice names it: `codex`, `codex:gpt-5.5`, `acp:kimi-code`. */
  private _engineLabel(managed: ManagedSession): string {
    const engine = this._engineOf(managed);
    const cfg = managed.config;
    const preset =
      engine === 'acp'
        ? cfg.acpAgent
        : engine === 'custom'
          ? cfg.customEngine
          : engine === 'a2a'
            ? cfg.a2aAgent
            : undefined;
    if (typeof preset === 'string') return `${engine}:${preset}`;
    return cfg.model ? `${engine}:${cfg.model}` : engine;
  }

  /** What an agent has spent: a child's tree, or a run so far. `live`: a turn in flight counted as far as its engine says. */
  private _delegateSpentUsd(parent: string, ref: DelegateRef, live = false): number {
    let usd = 0;
    if (ref.kind === 'session') {
      const m = this.sessions.get(ref.session);
      usd = m ? this._treeSpentUsd(ref.session, m, 0, live) : 0;
    } else {
      const m = this.sessions.get(parent);
      usd = ref.run.task.done
        ? ref.run.task.done.costUsd
        : m && ref.run.runId
          ? this._runSpentUsd(m, ref.run.runId, 0, live)
          : 0;
    }
    return Math.round(usd * 10000) / 10000;
  }

  /** How a call describes an agent: its name to the agent, session or run, engine or mode, state and spend. */
  private _delegateInfo(parent: string, ref: DelegateRef): DelegateInfo {
    const task = this._taskOf(ref);
    const status = !task ? 'idle' : !task.done ? 'running' : task.done.status;
    if (ref.kind === 'run') {
      return {
        agent: ref.agent,
        ...(ref.run.runId ? { runId: ref.run.runId } : {}),
        mode: ref.run.verb,
        status,
        costUsd: this._delegateSpentUsd(parent, ref),
      };
    }
    const m = this._getSession(ref.session);
    const model = this._ranModelOf(m);
    return {
      agent: ref.agent,
      session: ref.session,
      engine: this._engineOf(m),
      ...(model ? { model } : {}),
      status,
      costUsd: this._delegateSpentUsd(parent, ref),
    };
  }

  /**
   * Run the delegate blocks a turn of the session wrote (`delegate-blocks.ts`), in order: start
   * each `<delegate>`, give each `<delegate-send>` its task once the agent's last one has ended,
   * stop each `<delegate-stop>`; then wait for every task they started or reached
   * (`<delegate-wait>`), and report each. An interrupt of the session (`aborted`) stops the round.
   */
  private async _runDelegateBlocks(
    name: string,
    managed: ManagedSession,
    blocks: DelegateBlock[],
    state: { aborted: boolean },
  ): Promise<DelegateReport[]> {
    const spec = managed.config.delegation as DelegationSpec;
    const reports: Array<DelegateReport | { agent: string; task?: DelegateTask; ref: DelegateRef }> = [];
    // A task the round reaches is waited for from then on: its end, however soon, sends no notice.
    const held: DelegateTask[] = [];
    const reach = (agent: string, ref: DelegateRef): void => {
      const task = this._taskOf(ref);
      if (task && !task.done) {
        task.waiting++;
        held.push(task);
      }
      reports.push({ agent, task, ref });
    };
    try {
      return await this._runBlocks(name, managed, spec, blocks, state, reports, reach);
    } finally {
      for (const task of held) task.waiting--;
    }
  }

  /** `_runDelegateBlocks`' round: each block run, then each task it reached waited for and reported. */
  private async _runBlocks(
    name: string,
    managed: ManagedSession,
    spec: DelegationSpec,
    blocks: DelegateBlock[],
    state: { aborted: boolean },
    reports: Array<DelegateReport | { agent: string; task?: DelegateTask; ref: DelegateRef }>,
    reach: (agent: string, ref: DelegateRef) => void,
  ): Promise<DelegateReport[]> {
    for (const b of blocks) {
      if (state.aborted) break;
      if ('error' in b) {
        reports.push({ name: b.block.attrs.name ?? '?', status: 'refused', text: b.error });
        continue;
      }
      const a: DelegateAction = b.action;
      try {
        if (a.kind === 'delegate') {
          const r = await this._delegate(
            name,
            managed,
            spec,
            {
              task: a.task,
              ...(a.name ? { name: a.name } : {}),
              ...(a.engine ? { engine: a.engine } : {}),
              ...(a.mode ? { mode: a.mode } : {}),
              ...(a.command ? { command: a.command } : {}),
              ...(a.timeoutMinutes ? { timeoutMinutes: a.timeoutMinutes } : {}),
            },
            0,
          );
          const ref = this._findDelegate(name, r.agent);
          reach(ref.agent, ref);
        } else if (a.kind === 'send') {
          const ref = this._findDelegate(name, a.name);
          if (ref.kind === 'run')
            throw new Error(`'${ref.agent}' is a run: it takes no further task; delegate a new one`);
          const prior = this._taskOf(ref);
          if (prior) await this._awaitTask(prior);
          if (state.aborted) break;
          await this._delegateSend(name, ref.session, a.message, 0, { command: commandArg(a.command) });
          reach(ref.agent, ref);
        } else if (a.kind === 'wait') {
          const ref = this._findDelegate(name, a.name);
          reach(ref.agent, ref);
        } else {
          const ref = this._findDelegate(name, a.name);
          const costUsd = this._delegateSpentUsd(name, ref);
          await this._stopDelegate(name, ref);
          reports.push({ name: ref.agent, status: 'stopped', costUsd, text: 'stopped' });
        }
      } catch (err) {
        reports.push({ name: a.name ?? '?', status: 'refused', text: (err as Error).message });
      }
    }
    const out: DelegateReport[] = [];
    for (const r of reports) {
      if (!('ref' in r)) {
        out.push(r);
        continue;
      }
      if (r.task && !r.task.done && !state.aborted) await r.task.promise;
      const d = r.task?.done;
      if (!d) {
        out.push({
          name: r.agent,
          status: r.task ? 'running' : 'idle',
          costUsd: this._delegateSpentUsd(name, r.ref),
          text: r.task ? 'still running: wait for it with a delegate-wait block' : 'no task',
        });
        continue;
      }
      out.push({
        name: r.agent,
        status: d.status,
        costUsd: d.costUsd,
        ...(d.replyPath ? { replyPath: d.replyPath } : {}),
        text: d.error ? `${d.output}${d.output ? '\n' : ''}Error: ${d.error}` : d.output,
      });
    }
    return out;
  }

  /** How many delegations down the session is: 0 for a session no one delegated to. */
  private _delegationDepth(name: string): number {
    let depth = 0;
    let at = this.sessions.get(name)?.config.delegatedBy;
    while (at !== undefined && depth < 16) {
      depth++;
      at = this.sessions.get(at)?.config.delegatedBy;
    }
    return depth;
  }

  // ─── Runs started for a session ───────────────────────────────────────────

  /**
   * A run started for the session (`RunRecord.parentSession`: a mode, a delegated job) joins its
   * tree: its spend counts there while it runs and after (`_runsSpentUsd`), it keeps the session
   * busy while it runs, and it is cancelled when the session is stopped or interrupted.
   */
  private _linkRun(name: string, runId: string): void {
    const managed = this.sessions.get(name);
    if (!managed) return;
    const entry: { lastUsd?: number; endedUsd?: number } = {};
    (managed.runs ??= new Map()).set(runId, entry);
    void this.kernel.wait(runId).then(
      (record) => {
        entry.endedUsd = record?.costUsd ?? entry.lastUsd ?? 0;
      },
      () => {
        entry.endedUsd = entry.lastUsd ?? 0;
      },
    );
  }

  /** The runs this process runs now that carry the session as their parent: its own, and the runs they started. */
  private _liveRunsOf(name: string): RunRecord[] {
    return this._kernel?.liveRecords().filter((r) => r.parentSession === name) ?? [];
  }

  /** The session a run this process runs now was started for. */
  private _runParentOf(runId: string | undefined): string | undefined {
    if (!runId || !this._kernel) return undefined;
    return this._kernel.liveRecords().find((r) => r.runId === runId)?.parentSession;
  }

  /** The runs started for the session that run now. */
  private _runningRuns(name: string, managed: ManagedSession): string[] {
    if (!managed.runs?.size) return [];
    const live = new Set(this._liveRunsOf(name).map((r) => r.runId));
    return [...managed.runs].filter(([id, e]) => e.endedUsd === undefined && live.has(id)).map(([id]) => id);
  }

  /**
   * What the runs started for the session have spent: an ended run its total; a running one so
   * far — what its ended nodes reported, and the trees of the sessions it runs now — and the runs
   * it started (a subflow, a fan-out's goal agents), which carry the same parent and reach its
   * total only as they end. One way of counting: nothing of a run is charged to the session.
   */
  private _runsSpentUsd(name: string, managed: ManagedSession, depth: number, live: boolean): number {
    const running = this._liveRunsOf(name);
    if (!managed.runs?.size && !running.length) return 0;
    const liveIds = new Set(running.map((r) => r.runId));
    let total = 0;
    for (const [runId, entry] of managed.runs ?? []) {
      if (entry.endedUsd !== undefined) total += entry.endedUsd;
      // Ended a moment ago, its end not read yet: what it had spent when last read.
      else if (!liveIds.has(runId)) total += entry.lastUsd ?? 0;
    }
    for (const record of running) {
      const usd = record.costUsd ?? 0;
      const entry = managed.runs?.get(record.runId);
      if (entry) entry.lastUsd = usd;
      total += usd;
    }
    return total + this._runSessionsSpentUsd(liveIds, depth, live);
  }

  /** One run started for the session, as `_runsSpentUsd` counts it, with the subflows it runs now. */
  private _runSpentUsd(managed: ManagedSession, runId: string, depth: number, live: boolean): number {
    const entry = managed.runs?.get(runId);
    if (entry?.endedUsd !== undefined) return entry.endedUsd;
    const records = this._kernel?.liveRecords() ?? [];
    const record = records.find((r) => r.runId === runId);
    if (!record) return entry?.lastUsd ?? 0;
    const ids = new Set<string>([runId]);
    for (const node of Object.values(record.nodes)) {
      if (node.state === 'running' && node.childRunId) ids.add(node.childRunId);
    }
    let total = 0;
    for (const r of records) if (ids.has(r.runId)) total += r.costUsd ?? 0;
    return total + this._runSessionsSpentUsd(ids, depth, live);
  }

  /** What the sessions of the runs `runIds` have spent, each with its tree; a session working for another is in that one's. */
  private _runSessionsSpentUsd(runIds: Set<string>, depth: number, live: boolean): number {
    if (!runIds.size) return 0;
    let total = 0;
    for (const [s, m] of this.sessions) {
      const cfg = m.config;
      if (!cfg.ownerRunId || !runIds.has(cfg.ownerRunId) || cfg.executorOf || cfg.delegatedBy || cfg.swarmOf) continue;
      total += this._treeSpentUsd(s, m, depth + 1, live);
    }
    return total;
  }

  // ─── Modes ────────────────────────────────────────────────────────────────

  /** What the mode runner (mode-runner.ts) needs of this manager. */
  private get _modeHost(): ModeHost {
    return {
      session: (name) => {
        const managed = this._getSession(name);
        const cfg = managed.config;
        const engine = this._engineOf(managed);
        const preset =
          engine === 'acp'
            ? cfg.acpAgent
            : engine === 'custom'
              ? cfg.customEngine
              : engine === 'a2a'
                ? cfg.a2aAgent
                : undefined;
        // What is left under each cap over the session, the least of them (`maxBudgetUsd: 0` caps nothing).
        const left = this._budgetLeftUsd(name, managed);
        // A swarm's worker hands its mode only to the engines the swarm's workers may run on, an executor
        // only to its own and `executor.engines`, and a run's member (a fan-out agent, a seat, a node)
        // only to those the session that started the run may delegate to.
        const ownerParent = cfg.ownerRunId ? this.kernel.get(cfg.ownerRunId)?.parentSession : undefined;
        const parentDelegation = ownerParent ? this.sessions.get(ownerParent)?.config.delegation : undefined;
        const executorSpec = cfg.executorOf
          ? (this.sessions.get(cfg.executorOf)?.config.executor as ExecutorSpec | undefined)
          : undefined;
        const heldTo = cfg.swarmOf
          ? (this.sessions.get(cfg.swarmOf)?.config.swarm as SwarmSpec | undefined)?.engines
          : executorSpec
            ? executorEngines(executorSpec)
            : typeof parentDelegation === 'object'
              ? parentDelegation.engines
              : undefined;
        // A run an agent wrote: what its members run as modes is that agent's, held to its session.
        const agentParent = this._agentRunParent(cfg.ownerRunId);
        const allowedEngines =
          typeof cfg.delegation === 'object' && cfg.delegation.engines
            ? cfg.delegation.engines
            : (heldTo ?? agentParent?.engines);
        const pending = managed.session.pendingBackground?.() ?? 0;
        return {
          engine,
          target: typeof preset === 'string' ? `${engine}:${preset}` : engine,
          config: cfg,
          cwd: managed.cwd,
          readOnly: readsOnly(cfg),
          ...(managed.session.nativeModes ? { nativeModes: managed.session.nativeModes } : {}),
          ...(allowedEngines ? { allowedEngines } : {}),
          ...(left !== undefined ? { budgetLeftUsd: left } : {}),
          limits: sessionLimits(cfg, engine),
          ...(pending > 0 ? { pendingBackground: pending } : {}),
          ...(agentParent ? { agentParent } : {}),
        };
      },
      defaults: (): ModeDefaults => modeDefaults(),
      readQuota: async (engine, cwd, timeoutMs) =>
        quotaEngines().includes(engine as EngineType)
          ? readEngineQuota(engine as EngineType, { cwd, timeoutMs })
          : undefined,
      sendOwn: (name, message, options, onDispatch) => {
        const managed = this._getSession(name);
        return this._modeSend(name, () =>
          options.command !== undefined
            ? this._sendWithCommand(name, managed, message, options, onDispatch)
            : this._sendTurn(name, message, options, onDispatch),
        );
      },
      startChild: (parent, spec) => this._startModeChild(parent, spec.name, spec.target, spec.ultracode === true),
      sendChild: (name, message, options) => this._modeSend(name, () => this.sendMessage(name, message, options)),
      spend: (name) => {
        // A child stopped with its session (a stop mid-mode) has handed its spend to the session already.
        const managed = this.sessions.get(name);
        if (!managed) return { tokensIn: 0, tokensOut: 0, costUsd: 0 };
        const stats = this._statsSnapshot(managed);
        const model = this._ranModelOf(managed);
        return {
          ...(model ? { model } : {}),
          tokensIn: stats.tokensIn,
          tokensOut: stats.tokensOut,
          costUsd: this._treeSpentUsd(name, managed),
        };
      },
      stopChild: (name) => this.stopSession(name),
      interruptChild: async (name, reason) => {
        if (this.sessions.has(name)) await this.interruptSession(name, reason);
      },
      childName: (parent, verb: ModeVerb) => {
        const managed = this._getSession(parent);
        let child: string;
        do {
          managed.modeCount = (managed.modeCount ?? 0) + 1;
          child = `${parent}-${verb}-${managed.modeCount}`;
        } while (this.sessions.has(child) || this._pendingSessions.has(child));
        return child;
      },
      startRun: (spec, opts) => {
        // Refused before anything starts, as a send is: the run's spend counts against the session's caps.
        this._checkBudgets(opts.parentSession, this._getSession(opts.parentSession));
        return this.workflowStart(spec, opts);
      },
      waitRun: (runId) => this.kernel.wait(runId),
      runRecord: (runId) => this.kernel.get(runId),
      cancelRun: (runId) => {
        this.kernel.cancel(runId);
      },
      nodeOutput: (runId, nodeId) => readNodeOutput(runId, nodeId),
      runMembers: (runId, since) => {
        const bySession = new Map<string, ModeMember>();
        for (const row of readRunLedger({ parent: runId, since, limit: Number.MAX_SAFE_INTEGER }, this.logger)) {
          const m = bySession.get(row.session) ?? {
            name: row.session,
            engine: row.engine,
            ...(row.model ? { model: row.model } : {}),
            ...(row.nodeKind ? { role: row.nodeKind } : {}),
            tokensIn: 0,
            tokensOut: 0,
            costUsd: 0,
          };
          m.tokensIn += row.tokensIn;
          m.tokensOut += row.tokensOut;
          m.costUsd += row.costUsd;
          bySession.set(row.session, m);
        }
        return [...bySession.values()].map((m) => ({ ...m, costUsd: Math.round(m.costUsd * 10000) / 10000 }));
      },
      checkAgent: (name) => {
        const managed = this.sessions.get(name);
        if (!managed) return undefined;
        const cfg = managed.config;
        return {
          name,
          engine: this._engineOf(managed),
          ...(cfg.sandboxMode ? { sandboxMode: cfg.sandboxMode } : {}),
          ...(cfg.launcher?.length ? { launcher: cfg.launcher } : {}),
        };
      },
      verify: async (cwd, contract, baseSha, agent, baseTests) => ({
        passed: (
          await this.verifyRun({
            cwd,
            contract,
            baseSha,
            ...(agent ? { agent } : {}),
            ...(baseTests !== undefined ? { baseTests } : {}),
          })
        ).passed,
      }),
      hold: (name) => this._acquireSendChain(name, this._getSession(name)),
      onInterrupt: (name, cancel) => {
        const managed = this._getSession(name);
        managed.modeInterrupt = cancel;
        return () => {
          if (managed.modeInterrupt === cancel) managed.modeInterrupt = undefined;
        };
      },
      stopBackground: async (name) => {
        const managed = this.sessions.get(name);
        return managed ? this._stopModeBackground(name, managed) : 0;
      },
    };
  }

  /**
   * When `runId` (the run a session works for) runs a workflow an agent wrote (`authoredBy:
   * 'agent'`), the session that workflow is held to, as `normalizeAgentSpec` takes it: the session
   * it came from, past the runs an agent's workflow started on the way (a member's mode run is one).
   * A workflow that came from no session is held to its run's directory alone, as `workflowStart`
   * holds it; one whose session is gone, to reading. Undefined for a run no agent wrote.
   */
  private _agentRunParent(runId: string | undefined): AgentSpecParent | undefined {
    let record = runId ? this.kernel.get(runId) : undefined;
    if (record?.spec?.authoredBy !== 'agent') return undefined;
    for (let depth = 0; depth < 16; depth++) {
      const from = record.parentSession;
      if (from === undefined) return { cwd: record.cwd };
      const managed = this.sessions.get(from);
      if (!managed) break;
      const up = managed.config.ownerRunId ? this.kernel.get(managed.config.ownerRunId) : undefined;
      if (up?.spec?.authoredBy !== 'agent') {
        const parent = this._agentSpecParent(from, managed);
        const modes = typeof managed.config.delegation === 'object' ? managed.config.delegation.modes : undefined;
        return parent.modes === undefined && Array.isArray(modes) ? { ...parent, modes } : parent;
      }
      record = up;
    }
    return { cwd: record.cwd, readOnly: true };
  }

  /**
   * Stop the background work the session's turns left running past a mode's end (its time, an
   * interrupt), keeping the session: its engine is started again in place on the same
   * conversation, which ends the work with the old process. A session that cannot be resumed has
   * its engine process stopped, as at a spend cap. How many pieces were pending; 0 for none.
   */
  private async _stopModeBackground(name: string, managed: ManagedSession): Promise<number> {
    // A mode's own work counts past its deadline (an ACP run until the send's timeout and more), so
    // work that has stopped counting by now is earlier work, which the mode leaves alone.
    const pending = managed.session.pendingBackground?.() ?? 0;
    if (pending === 0) return 0;
    // A session that keeps no transcript (noSessionPersistence) cannot be resumed: its engine is stopped.
    const resumeId = managed.config.noSessionPersistence ? undefined : this._managedResumeId(managed);
    if (!resumeId) return this._stopBackgroundWork(name, managed);
    this.logger.warn(
      `[SessionManager] ${name}: ${pending} piece(s) of background work ran past the mode; its engine is restarted on the same conversation`,
    );
    const config = { ...managed.config, name, resumeSessionId: resumeId };
    try {
      await this._withSendChain(name, managed, () => this._restartEngine(name, managed, config, config));
    } catch (err) {
      this.logger.warn(
        `[SessionManager] ${name}: the restart failed (${(err as Error).message}); its engine is stopped`,
      );
      if (this.sessions.get(name) === managed) this._stopBackgroundWork(name, managed);
    }
    return pending;
  }

  /**
   * A send for a mode, with what the agents its turn started spent where the engine reports
   * it on the turn's result (`member_usage`: agy's members, Codex's sub-agents, and the sub-agents a
   * `codex exec` turn stopped as it ended).
   */
  private async _modeSend(name: string, run: () => Promise<SendResult>): Promise<ModeSend> {
    const session = this._getSession(name).session;
    let agents: ModeMemberUsage | undefined;
    const onResult = (event: unknown): void => {
      const u = (event as { member_usage?: Partial<ModeMemberUsage> } | undefined)?.member_usage;
      if (!u || typeof u !== 'object') return;
      const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      const stopped = (agents?.stopped ?? 0) + n(u.stopped);
      agents = {
        conversations: (agents?.conversations ?? 0) + n(u.conversations),
        tokensIn: (agents?.tokensIn ?? 0) + n(u.tokensIn),
        tokensOut: (agents?.tokensOut ?? 0) + n(u.tokensOut),
        costUsd: (agents?.costUsd ?? 0) + n(u.costUsd),
        ...(stopped ? { stopped } : {}),
      };
    };
    session.on(SESSION_EVENT.RESULT, onResult);
    try {
      const result = await run();
      return { result, ...(agents ? { memberUsage: agents } : {}) };
    } finally {
      session.removeListener(SESSION_EVENT.RESULT, onResult);
    }
  }

  /**
   * A mode's child on the engine that runs it natively: in the session's directory, held to
   * reading when the session is and otherwise to how far the session may go (`_heldChild`), on
   * its `fallbackEngines`, working for it as a delegated agent does (its spend in the session's
   * tree and under its caps; stopped with it), waiting for the background work its turns leave
   * running, with the session's `turnNote` (its turn is the session's), and not kept in the registry.
   */
  private async _startModeChild(
    parent: string,
    child: string,
    target: FallbackTarget,
    ultracode: boolean,
  ): Promise<void> {
    const managed = this._getSession(parent);
    const cfg = managed.config;
    await this.startSession({
      name: child,
      engine: target.engine,
      ...(target.model ? { model: target.model } : {}),
      ...(target.effort ? { effort: target.effort } : {}),
      ...(target.acpAgent ? { acpAgent: target.acpAgent } : {}),
      ...(target.customEngine ? { customEngine: target.customEngine } : {}),
      ...(target.a2aAgent ? { a2aAgent: target.a2aAgent } : {}),
      cwd: managed.cwd,
      ...(cfg.addDir?.length ? { addDir: cfg.addDir } : {}),
      ...this._heldChild(managed, target.engine),
      ...(cfg.fallbackEngines?.length ? { fallbackEngines: cfg.fallbackEngines } : {}),
      ...(ultracode ? { ultracode: true } : {}),
      ...(cfg.ownerRunId ? { ownerRunId: cfg.ownerRunId } : {}),
      ...(cfg.workspaceLock ? { workspaceLock: cfg.workspaceLock } : {}),
      ...(cfg.workspaceLockTimeoutMs ? { workspaceLockTimeoutMs: cfg.workspaceLockTimeoutMs } : {}),
      // As set; unset, the child's engine decides, as it would for the session's own turn there.
      ...(cfg.turnNote !== undefined ? { turnNote: cfg.turnNote } : {}),
      ...this._childCap(parent),
      awaitBackground: true,
      // Out of the registry only: the engine keeps the conversation its spend is read from.
      skipPersistence: true,
      delegatedBy: parent,
    });
  }

  /**
   * The spend cap a child of `parent` starts with: what is left of the caps over the session, as
   * its own `maxBudgetUsd`. The tree's caps hold the child from here as they hold the session, from
   * what clawo reads; an engine that enforces a cap of its own also stops there with spend clawo
   * cannot read while it runs — Claude Code counts a workflow's agents against `--max-budget-usd`.
   */
  private _childCap(parent: string): { maxBudgetUsd?: number } {
    const left = this._modeHost.session(parent).budgetLeftUsd;
    return left !== undefined && left > 0 ? { maxBudgetUsd: left } : {};
  }

  /**
   * How far an agent the session starts on `engine` itself (a delegate, a mode's child) may go:
   * where the session only reads, reading, with the tools it denies on an engine that takes tool
   * lists; otherwise `childLimits`. Throws when the session denies tools and an agent on `engine`
   * cannot be held to that, read-only or not: reading reaches the network, MCP servers and the
   * shell's reads all the same.
   */
  private _heldChild(managed: ManagedSession, engine: EngineType): ChildLimits {
    const cfg = managed.config;
    const limits = sessionLimits(cfg, this._engineOf(managed));
    if (!readsOnly(cfg)) return childLimits(limits, engine);
    const problem = toolLimitsProblem(engine, limits);
    if (problem) throw new Error(problem);
    return {
      ...readOnlyOn(engine),
      ...(TOOL_LIST_ENGINES.has(engine) && limits.disallowedTools
        ? { disallowedTools: [...limits.disallowedTools] }
        : {}),
    };
  }

  /** The session's spend cap, held to what the planner, its executor and their delegates have spent together. */
  private _checkOrchestrationBudget(name: string, managed: ManagedSession): void {
    this._checkBudgets(name, managed);
  }

  /**
   * The spend caps a turn of the session is held to: its own `maxBudgetUsd`,
   * and that of every session it works for (an orchestrated session, for its
   * executor; a delegating session, for its children), each over what that
   * session and everything working for it have spent.
   */
  private _checkBudgets(name: string, managed: ManagedSession): void {
    const over = this._budgetOver(name, managed);
    if (over) throw over;
  }

  /**
   * The first of the spend caps a turn of the session is held to (see
   * `_checkBudgets`) that is reached, or undefined. `live`: the turns in flight
   * in each tree count with what they have spent so far (`_liveSpentUsd`).
   * `stopping`: what of the session's is stopped at the cap, which the error says.
   */
  private _budgetOver(
    name: string,
    managed: ManagedSession,
    live = false,
    stopping?: 'turn' | 'background',
  ): BudgetExceededError | undefined {
    for (const capped of this._cappedChain(name, managed)) {
      const spent = this._treeSpentUsd(capped.name, capped.managed, 0, live);
      if (isBudgetExceeded(spent, capped.cap)) {
        return new BudgetExceededError(
          { session: capped.name, engine: capped.managed.config.engine || 'claude' },
          spent,
          capped.cap,
          stopping ? { stoppedTurnOf: name, ...(stopping === 'background' ? { background: true } : {}) } : {},
        );
      }
    }
    return undefined;
  }

  /** The session and the sessions it works for, those of them with a `maxBudgetUsd`, nearest first. */
  private _cappedChain(
    name: string,
    managed: ManagedSession,
  ): Array<{ name: string; managed: ManagedSession; cap: number }> {
    const capped: Array<{ name: string; managed: ManagedSession; cap: number }> = [];
    let at: string | undefined = name;
    let m: ManagedSession | undefined = managed;
    for (let hops = 0; at !== undefined && m && hops < 16; hops++) {
      if (m.config.maxBudgetUsd !== undefined) capped.push({ name: at, managed: m, cap: m.config.maxBudgetUsd });
      // A run's session works for the session the run was started for.
      at = m.config.executorOf ?? m.config.delegatedBy ?? m.config.swarmOf ?? this._runParentOf(m.config.ownerRunId);
      m = at === undefined ? undefined : this.sessions.get(at);
    }
    return capped;
  }

  /**
   * What is left under the spend caps over the session (its own, and those of the sessions it
   * works for), the least of them; undefined when none caps it (`maxBudgetUsd: 0` caps nothing).
   */
  private _budgetLeftUsd(name: string, managed: ManagedSession): number | undefined {
    const left = this._cappedChain(name, managed)
      .filter((c) => hasBudgetCap(c.cap))
      .map((c) => c.cap - this._treeSpentUsd(c.name, c.managed));
    return left.length ? Math.max(0, Math.min(...left)) : undefined;
  }

  /**
   * Whether a turn's message ends with its limits note (src/turn-limits.ts): the session's
   * `turnNote` (its default read for the engine the turn goes to now), a message with text of its
   * own, and not a command turn unless the send asks for the note inside the command's argument
   * (`SendOptions.limitsNote`).
   */
  private _turnNoteFor(managed: ManagedSession, text: string, commandTurn: boolean, options: SendOptions): boolean {
    if (!turnNoteOn(managed.config.turnNote, this._engineOf(managed))) return false;
    if (!text.trim()) return false;
    return !commandTurn || options.limitsNote === true;
  }

  /**
   * A turn's limits as they stand now: its time limit ends at its timeout, or at the earlier
   * deadline of the work it belongs to (`SendOptions.deadlineAt`), and under a spend cap what is
   * left of it (`_budgetLeftUsd`).
   */
  private _turnLimits(name: string, managed: ManagedSession, timeoutMs: number, deadlineAt?: number): TurnLimits {
    const now = Date.now();
    const byTimeout = now + timeoutMs;
    const endsAt =
      typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) ? Math.min(byTimeout, deadlineAt) : byTimeout;
    const leftUsd = this._budgetLeftUsd(name, managed);
    return { now, endsAt, ...(leftUsd !== undefined ? { leftUsd } : {}) };
  }

  /**
   * What a session and the sessions working for it have spent: its executor,
   * the children its agent delegated to, theirs, the children it stopped, and
   * the workflow runs started for it (`_runsSpentUsd`).
   * `live`: with each turn in flight counted as far as its engine can say (`_liveSpentUsd`).
   */
  private _treeSpentUsd(name: string, managed: ManagedSession, depth = 0, live = false): number {
    let total = (live ? this._liveSpentUsd(managed) : this._spentUsd(managed)) + (managed.retiredWorkersUsd ?? 0);
    if (depth >= 16) return total;
    // The runs started for it (a mode, a delegated job), as far as they have spent.
    total += this._runsSpentUsd(name, managed, depth, live);
    for (const [child, m] of this.sessions) {
      if (m.config.executorOf === name || m.config.delegatedBy === name || m.config.swarmOf === name) {
        total += this._treeSpentUsd(child, m, depth + 1, live);
      }
    }
    return total;
  }

  /**
   * What a session has spent, its turn in flight under a spend cap included as
   * far as the engine can say mid-turn (`ISession.liveSpend`): what it had spent
   * when the turn started plus the turn's spend so far, or its totals now where
   * those are more, as on an engine that counts part of the turn as it goes.
   */
  private _liveSpentUsd(managed: ManagedSession): number {
    const spent = this._spentUsd(managed);
    if (managed.liveSpendBase === undefined) return spent;
    let live: number | undefined;
    try {
      live = managed.session.liveSpend?.();
    } catch {
      live = undefined;
    }
    if (live === undefined || !Number.isFinite(live) || live <= 0) return spent;
    return Math.max(spent, managed.liveSpendBase + live);
  }

  /**
   * Hold the turn now starting to the spend caps over it while it runs: its
   * session's `maxBudgetUsd` and those of the sessions it works for. Every
   * `LIVE_BUDGET_POLL_MS` each capped tree is measured with its turns in flight
   * (`_budgetOver` live); past a cap the turn is interrupted, and its engine's
   * process tree is killed if the turn has not ended `LIVE_BUDGET_KILL_GRACE_MS`
   * later, and again (`SIGKILL`) a grace period after that. `inFlight`: whether
   * a turn the watch is for is with the engine now; a cap passed while none is
   * (a send moving to another engine) interrupts and kills nothing, and the
   * caller sends no further turn. Undefined, and nothing polled, when no cap applies.
   */
  private _watchTurnBudget(
    name: string,
    managed: ManagedSession,
    inFlight: () => boolean = () => true,
  ): LiveBudgetWatch | undefined {
    if (!this._cappedChain(name, managed).some((c) => hasBudgetCap(c.cap))) return undefined;
    managed.liveSpendBase = this._spentUsd(managed);
    // The turn's engine process as it was when the cap was passed: the interrupt may
    // end it, and a one-shot engine no longer reports its pid after that.
    let pid: number | undefined;
    let kills = 0;
    return new LiveBudgetWatch({
      // `budgetExhausted` is left to the spend the turn ends with, as after any turn: a
      // reading mid-turn is an estimate on some engines.
      check: () => {
        const running = inFlight();
        const over = this._budgetOver(name, managed, true, running ? 'turn' : undefined);
        if (over) {
          this.logger.warn(
            `[SessionManager] ${name}: ${running ? 'stopping its turn' : 'it sends no further turn'} — ${over.message}`,
          );
        }
        return over;
      },
      interrupt: () => {
        if (!inFlight()) return undefined;
        pid = managed.session.pid;
        return interruptRunning(managed.session, this._engineOf(managed));
      },
      kill: () => {
        if (!inFlight()) return;
        // Read now, as the turn's process may have started after the interrupt (a one-shot engine
        // that had not spawned it yet); else the one the interrupt stopped.
        const target = managed.session.pid ?? pid;
        if (target === undefined || !killEngineTreeOf(target)) return;
        kills++;
        this.logger.warn(
          `[SessionManager] ${name}: the turn was still running ` +
            `${(kills * LIVE_BUDGET_KILL_GRACE_MS) / 1000} s after the interrupt; its engine's process tree was killed` +
            (kills > 1 ? ' again' : ''),
        );
      },
      stopped: () => {
        managed.liveSpendBase = undefined;
      },
    });
  }

  /**
   * Hold the background work a send waits for (`awaitBackground`) to the spend
   * caps over its session, as a turn in flight is held: measured every
   * `LIVE_BUDGET_POLL_MS` from what the session had spent when the wait began,
   * the work's requests counted as far as the engine can say
   * (`ISession.liveSpend`), and the base moved to the session's spend as each
   * turn that reports part of the work lands it (`_onEngineTurn`). Past a cap the
   * work is stopped with the engine process it runs in, which ends the wait.
   * Undefined, and nothing polled, when no cap applies.
   */
  private _watchBackgroundBudget(
    name: string,
    managed: ManagedSession,
    waiter: BackgroundWaiter,
  ): LiveBudgetWatch | undefined {
    if (!this._cappedChain(name, managed).some((c) => hasBudgetCap(c.cap))) return undefined;
    managed.liveSpendBase = this._spentUsd(managed);
    const session = managed.session;
    let pid: number | undefined;
    return new LiveBudgetWatch({
      check: () => {
        const over = this._budgetOver(name, managed, true, 'background');
        if (over) this.logger.warn(`[SessionManager] ${name}: stopping its background work — ${over.message}`);
        return over;
      },
      interrupt: () => {
        pid = session.pid;
        this._stopBackgroundWork(name, managed);
        waiter.wake?.();
      },
      // The process outlived its stop: its tree is killed.
      kill: () => {
        if (pid !== undefined) killEngineTreeOf(pid);
      },
      stopped: () => {
        managed.liveSpendBase = undefined;
      },
    });
  }

  /**
   * Stop the background work the session's turns left running (a Claude workflow or background
   * sub-agents, a grok run), past a spend cap: it runs inside the engine process, which is stopped,
   * so the session takes no further turn. How many pieces of work were pending; 0, and nothing
   * stopped, when none were.
   */
  private _stopBackgroundWork(name: string, managed: ManagedSession): number {
    const pending = managed.session.pendingBackground?.() ?? 0;
    if (pending === 0) return 0;
    this.logger.warn(
      `[SessionManager] ${name}: past its spend cap with ${pending} piece(s) of background work running; ` +
        'its engine process is stopped, which ends them',
    );
    try {
      managed.session.stop();
    } catch {
      // Already gone, and the work with it.
    }
    return pending;
  }

  /**
   * A new session's failover ring: from the engine it starts on, or, resumed by
   * name after a move, from the engine it first started on, placed at the one it
   * runs on now.
   */
  private _failoverStateOf(config: SessionConfig, resumed: PersistedSession | undefined): FailoverState {
    // Only a resume of the session as it was: started on another engine, it is a new ring.
    if (resumed?.failoverPrimary) {
      try {
        return newFailoverState(config, normalizeFallbackTarget(resumed.failoverPrimary));
      } catch {
        // An entry this version cannot read starts the ring afresh.
      }
    }
    return newFailoverState(config);
  }

  /**
   * A session that worked for another (an executor, a delegate) is leaving: what
   * it and its own workers spent stays on the session it worked for, for that
   * session's cap. A turn in flight counts as far as its engine can say; the
   * rest is added once the turn has ended (`_settleRetired`).
   */
  private _retireWorker(name: string, managed: ManagedSession): void {
    const owner = managed.config.executorOf ?? managed.config.delegatedBy ?? managed.config.swarmOf;
    const parent = owner === undefined ? undefined : this.sessions.get(owner);
    if (!parent) return;
    parent.retiredWorkersUsd = (parent.retiredWorkersUsd ?? 0) + this._treeSpentUsd(name, managed, 0, true);
    managed.retiredTo = { owner: parent, ownUsd: this._liveSpentUsd(managed) };
  }

  /**
   * What a session that has left the one it worked for spent beyond what was counted there: most
   * engines count a turn only as its process closes, after the stop. Added there, and to the sessions
   * that one worked for where it has left too. Never taken back: a killed turn may never be counted.
   */
  private _settleRetired(managed: ManagedSession): void {
    const counted = managed.retiredTo;
    if (!counted) return;
    const more = this._spentUsd(managed) - counted.ownUsd;
    if (more <= 0) return;
    counted.ownUsd += more;
    let owner: ManagedSession | undefined = counted.owner;
    for (let hops = 0; owner && hops < 16; hops++) {
      owner.retiredWorkersUsd = (owner.retiredWorkersUsd ?? 0) + more;
      owner = owner.retiredTo?.owner;
    }
  }

  /**
   * Whether the session, or a session working for it, is doing something: a
   * send in flight or queued, an orchestrated send between its steps, a
   * delegated task running, a delegate call starting a child, a run started
   * for it running, background work a turn left running that has not reported back,
   * a goal at work, whose turns pass through no send.
   */
  private _busy(name: string, managed: ManagedSession, depth = 0): boolean {
    if (managed.sendChain || managed.orchestration || managed.delegatesStarting) return true;
    if (managed.delegateTask && !managed.delegateTask.done) return true;
    if ([...(managed.delegateRuns?.values() ?? [])].some((job) => !job.task.done)) return true;
    if (this._runningRuns(name, managed).length) return true;
    if ((managed.session.pendingBackground?.() ?? 0) > 0) return true;
    // The goal of an engine that died may still read active.
    const goal = this._heldGoals.get(name)?.inner;
    if (goal && managed.session.isReady && (goal.goal?.status === 'active' || goal.turnActive)) return true;
    if (depth >= 16) return false;
    for (const [child, m] of this.sessions) {
      if ((m.config.executorOf === name || m.config.delegatedBy === name) && this._busy(child, m, depth + 1)) {
        return true;
      }
    }
    return false;
  }

  // ─── Swarm ────────────────────────────────────────────────────────────────

  /** The swarm a session coordinates or works in, while its coordinator runs and the swarm goes on. */
  private _swarmFor(name: string, managed: ManagedSession): SwarmRuntime | undefined {
    const rt = this._swarms.get(managed.config.swarmOf ?? name);
    return rt && !rt.ended && rt.memberOf(name) ? rt : undefined;
  }

  /** A coordinator leads the swarm it left open, or a new one. */
  private _attachSwarm(name: string, managed: ManagedSession): void {
    try {
      const rt = SwarmRuntime.attach(this._swarmHost(name), name, managed.config.swarm as SwarmSpec, managed.cwd);
      this._swarms.set(name, rt);
      this.logger.info(`[SessionManager] ${name}: coordinates swarm ${rt.id}`);
    } catch (err) {
      this.logger.warn(`[SessionManager] ${name}: could not start its swarm: ${(err as Error).message}`);
    }
  }

  /** A swarm's worker, started on its engine in its workspace, or started again on its conversation. */
  private async _startSwarmWorker(state: SwarmState, member: SwarmMember): Promise<void> {
    const coordinator = this.sessions.get(state.coordinator);
    if (!coordinator) throw new Error(`the coordinator '${state.coordinator}' is not running`);
    // A start under a name in use answers with the session that has it: checked before, and after for
    // one that was starting.
    const refuseForeign = (): void => {
      const taken = this.sessions.get(member.session);
      if (taken && taken.config.swarmOf !== state.coordinator) {
        throw new Error(`a session named '${member.session}' exists; give the worker another name`);
      }
    };
    refuseForeign();
    const cfg = coordinator.config;
    const target = member.target ? delegateTarget(member.target) : undefined;
    const engine = (target?.engine ?? member.engine) as EngineType;
    const sameEngine = engine === this._engineOf(coordinator);
    const where = member.workspace.cwd;
    // The tools the coordinator may not use, no worker uses either: a worker on an engine that takes no tool
    // list would run with them, so it is refused and the add fails. Its allowed tools go to a writer.
    const denied = cfg.disallowedTools?.length ? cfg.disallowedTools : undefined;
    const refused = toolLimitsProblem(engine, denied ? { disallowedTools: denied } : undefined);
    if (refused) throw new Error(`worker '${member.name}' cannot start: ${refused}`);
    // A command the coordinator gives a worker runs for an agent: not in a paid cloud, posting nothing outside.
    const commandRefused = member.command
      ? agentCommandProblem(member.command, Object.values(SOURCE_NATIVE_MODES))
      : undefined;
    if (commandRefused) throw new Error(`worker '${member.name}' cannot start: ${commandRefused}`);
    const lists = TOOL_LIST_ENGINES.has(engine);
    // How far the worker may go: the one rule every agent a session starts is held to (`childLimits`, the
    // kernel's `heldPermissions`). A reader reads only on its engine. A writer under a coordinator that reads
    // only writes in its own worktree and nowhere else: held as a writer in a `workspace-write` sandbox there,
    // accepting edits at most, and read-only on an engine that cannot be held to a sandbox. Any other writer is
    // held to the coordinator's own limits, with the tools the coordinator denies, on whatever engine it runs.
    const limits: SessionLimits = {
      ...sessionLimits(cfg, this._engineOf(coordinator)),
      ...(denied ? { disallowedTools: [...denied] } : {}),
    };
    // Under a coordinator that reads only, a worker with no worktree of its own reads too.
    const reads = member.readOnly || (readsOnly(cfg) && member.workspace.kind === 'inherit');
    const held: ChildLimits = reads
      ? { ...readOnlyOn(engine), ...(denied && lists ? { disallowedTools: [...denied] } : {}) }
      : readsOnly(cfg)
        ? childLimits(
            {
              engine: limits.engine,
              permissionMode: 'acceptEdits',
              sandboxMode: 'workspace-write',
              ...(denied ? { disallowedTools: [...denied] } : {}),
            },
            engine,
          )
        : childLimits(limits, engine);
    const fallbacks = (cfg.fallbackEngines ?? []).filter((t) => {
      try {
        return engineAllowed(delegateTarget(t), state.spec.engines);
      } catch {
        return false;
      }
    });
    const config: Partial<SessionConfig> & { name: string } = {
      name: member.session,
      engine,
      ...(member.model ? { model: member.model } : {}),
      ...(member.effort
        ? { effort: member.effort }
        : target?.effort
          ? { effort: target.effort }
          : sameEngine && cfg.effort
            ? { effort: cfg.effort }
            : {}),
      // Every message of the worker runs as its mode (`<swarm-add mode>`), read now so one that cannot be read fails the add.
      ...(member.mode ? { mode: member.mode } : {}),
      ...(target?.acpAgent ? { acpAgent: target.acpAgent } : {}),
      ...(target?.customEngine ? { customEngine: target.customEngine } : {}),
      ...(target?.a2aAgent ? { a2aAgent: target.a2aAgent } : {}),
      cwd: where,
      // A writer under a coordinator that reads only gets no other directory to write in (an instruction
      // directory is one on Claude Code, which reads instructions only from a directory it may edit).
      ...(reads || !readsOnly(cfg) ? (cfg.addDir?.length ? { addDir: cfg.addDir } : {}) : { instructionDirs: [] }),
      ...held,
      // The coordinator's fallback engines the swarm allows: a worker moves at a usage limit only within it.
      ...(fallbacks.length ? { fallbackEngines: fallbacks } : {}),
      ...(cfg.workspaceLock ? { workspaceLock: cfg.workspaceLock } : {}),
      ...(cfg.workspaceLockTimeoutMs ? { workspaceLockTimeoutMs: cfg.workspaceLockTimeoutMs } : {}),
      appendSystemPrompt: workerCharter(member.name, where, member.readOnly),
      // A conversation belongs to the engine that had it: on another, the worker begins a new one.
      ...(member.resumeId && (member.resumeOn ?? memberEngineLabel(member)) === memberEngineLabel(member)
        ? { resumeSessionId: member.resumeId }
        : {}),
      // Not in the registry: the swarm's state keeps what it takes to start it again.
      skipPersistence: true,
      swarmOf: state.coordinator,
    };
    await this.startSession(config);
    refuseForeign();
    // A command the worker's engine does not have, or cannot run headless, fails the add rather than its turns.
    const started = member.command ? this.sessions.get(member.session) : undefined;
    if (started) {
      try {
        await this._checkSendCommand(member.session, started, { command: member.command });
      } catch (err) {
        await this.stopSession(member.session).catch(() => undefined);
        throw err;
      }
    }
  }

  /** What the swarm `coordinator` leads needs of this manager. A session of another's that has a worker's name is none of its. */
  private _swarmHost(coordinator: string): SwarmHost {
    const own = (name: string): ManagedSession | undefined => {
      const m = this.sessions.get(name);
      return name === coordinator || m?.config.swarmOf === coordinator ? m : undefined;
    };
    return {
      logger: { info: (m) => this.logger.info(m), warn: (m) => this.logger.warn(m) },
      startWorker: (state, member) => this._startSwarmWorker(state, member),
      stopSession: (name, opts) => this.stopSession(name, opts),
      hasSession: (name) => !!own(name),
      isIdle: (name) => {
        const m = own(name);
        if (!m) return true;
        const running = (m.session as { turnRunning?: boolean }).turnRunning;
        return !m.sendChain && !m.orchestration && !(running ?? m.session.isBusy);
      },
      startTurn: (name, timeoutMs) => this._startSwarmTurn(name, timeoutMs),
      deliverMidTurn: (name, text) => this.deliverMidTurn(name, text),
      interrupt: async (name, reason) => {
        if (own(name)) await this.interruptSession(name, reason);
      },
      resumeIdOf: (name) => {
        const m = own(name);
        return m ? this._managedResumeId(m) : undefined;
      },
      describe: (name) => {
        const m = own(name);
        if (!m) return undefined;
        const model = m.config.resolvedModel || m.config.model;
        const engine = this._engineOf(m);
        return {
          engine,
          ...(model ? { model } : {}),
          target: { ...primaryTarget(m.config), engine },
          readOnly: readsOnly(m.config),
          cwd: m.cwd,
        };
      },
      freeSlots: () => this.freeSessionSlots(),
      usageLimit: (name, error) => {
        const m = own(name);
        if (!m) return undefined;
        const limit = classifyUsageLimit(this._engineOf(m), { text: error, session: m.session });
        return limit ? { ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}) } : undefined;
      },
      // The session's record too: a turn run as a mode ends with the mode's own account of an interrupt.
      isInterruptError: (name, error) => {
        const halted = own(name)?.halted;
        return [interruptedReason(name), stoppedReason(name)].some((r) => r === error || r === halted);
      },
      isBudgetError: (error) => /^Budget exceeded for session /.test(error),
      withLandHold: (coordinator, member, fn) => this._withSwarmLandHold(coordinator, member, fn),
      retiredUsd: (coordinator) => this.sessions.get(coordinator)?.retiredWorkersUsd ?? 0,
      setRetiredUsd: (coordinator, usd) => {
        const m = this.sessions.get(coordinator);
        if (m) m.retiredWorkersUsd = usd;
      },
    };
  }

  /**
   * A turn of a swarm's member that nobody waits on, carrying the posts for it. Resolves once it
   * reaches the engine, rejects when refused before; its end goes to the swarm. A turn that runs
   * past the swarm's turn timeout is interrupted, so its engine does not go on in the background.
   */
  private _startSwarmTurn(name: string, timeoutMs: number): Promise<void> {
    const managed = this.sessions.get(name);
    const rt = managed ? this._swarmFor(name, managed) : undefined;
    const member = rt?.memberOf(name);
    if (managed && rt && member && (member.mode || member.command)) {
      return this._startSwarmRunTurn(name, managed, rt, member, timeoutMs);
    }
    return new Promise((resolve, reject) => {
      let dispatched = false;
      this._sendOrOrchestrate(name, '', { timeout: timeoutMs, nodeKind: 'swarm' }, () => {
        dispatched = true;
        resolve();
      }).then(
        () => resolve(),
        (err: Error) => {
          if (!dispatched) return reject(err);
          this.logger.warn(`[SessionManager] swarm turn on '${name}' failed: ${err.message}`);
          if (/timeout/i.test(err.message) && this.sessions.has(name)) {
            void this.interruptSession(name).catch(() => undefined);
          }
        },
      );
    });
  }

  /**
   * A turn of a swarm worker that runs as its mode or through its command (`<swarm-add mode|command>`):
   * its posts are the turn's task, handed whole to the mode or the command, which stays first. A mode's
   * route may run off the worker's own session (a child on another engine, a workflow run), so the
   * posts are handed and the reply read here, not by the sends it makes. Unless the swarm sets a turn
   * timeout of its own, the turn gets at least the mode's or the command's own time.
   */
  private _startSwarmRunTurn(
    name: string,
    managed: ManagedSession,
    rt: SwarmRuntime,
    member: SwarmMember,
    timeoutMs: number,
  ): Promise<void> {
    const inbox = rt.inboxFor(name, false);
    if (!inbox) return Promise.reject(new Error(`${member.name} has nothing on the board to work on`));
    const run = member.mode ? { mode: member.mode } : { command: member.command };
    const acpAgent = typeof managed.config.acpAgent === 'string' ? managed.config.acpAgent : undefined;
    const timeout =
      rt.state.spec.turnTimeoutMs !== undefined
        ? timeoutMs
        : memberTurnTimeoutMs({ ...run, engine: this._engineOf(managed), acpAgent }, timeoutMs);
    const turnId = Messaging.turnId();
    let streamed = '';
    managed.swarmRunTurn = true;
    return new Promise((resolve, reject) => {
      let dispatched = false;
      this._sendOrOrchestrate(
        name,
        inbox.text,
        {
          timeout,
          nodeKind: 'swarm',
          ...run,
          // Its posts go up as they are written, as any member's do.
          onChunk: (text: string) => {
            streamed += text;
            if (/<\/swarm-post/i.test(streamed.slice(-(text.length + 17)))) rt.streamed(name, streamed);
          },
        },
        () => {
          dispatched = true;
          rt.handed(name, inbox.ids, turnId);
          resolve();
        },
      ).then(
        (result) => {
          managed.swarmRunTurn = false;
          rt.turnEnded(name, { text: result.output, ...(result.error ? { error: result.error } : {}) });
          resolve();
        },
        (err: Error) => {
          managed.swarmRunTurn = false;
          if (!dispatched) return reject(err);
          this.logger.warn(`[SessionManager] swarm turn on '${name}' failed: ${err.message}`);
          rt.turnEnded(name, { text: '', error: err.message });
          if (/timeout/i.test(err.message) && this.sessions.has(name)) {
            void this.interruptSession(name).catch(() => undefined);
          }
        },
      );
    });
  }

  /**
   * Run `fn` holding the coordinator's workspace, under a name of the swarm's own (a land is not one
   * of the coordinator's turns, so a worker in the coordinator's lineage does not enter beside it),
   * and the member's sends, so it does not start a turn while its work is committed and merged.
   */
  private async _withSwarmLandHold<T>(coordinator: string, member: string, fn: () => Promise<T>): Promise<T> {
    const coord = this.sessions.get(coordinator);
    if (!coord) throw new Error(`the coordinator '${coordinator}' is not running`);
    const rt = this._swarms.get(coordinator);
    const workspace =
      coord.config.workspaceLock === 'off' ? undefined : sessionWorkspace(coord.config, resolveWorkspace(coord.cwd));
    const party = `swarm:${rt?.id ?? coordinator}:land`;
    const hold = workspace
      ? await this._workspaceLocks.acquire({
          workspace,
          name: party,
          chain: [party],
          kind: 'turn',
          timeoutMs: coord.config.workspaceLockTimeoutMs ?? DEFAULT_WORKSPACE_WAIT_MS,
        })
      : undefined;
    const worker = this.sessions.get(member);
    const releaseChain =
      worker?.config.swarmOf === coordinator ? await this._acquireSendChain(member, worker) : undefined;
    try {
      return await fn();
    } finally {
      releaseChain?.();
      hold?.release();
    }
  }

  /**
   * A coordinator's swarm as `coding_session_status` and `clawo swarm status` show it: live, or the last one it led.
   * `asleep`: one that has not ended and does not run here, until its coordinator is started again.
   */
  swarmStatus(name: string): Record<string, unknown> | undefined {
    const rt = this._swarms.get(name);
    if (rt) return rt.status();
    const last = swarmsOf(name)[0];
    if (!last) return undefined;
    return { ...SwarmRuntime.statusOf(last), ...(SWARM_ENDED.has(last.state) ? {} : { asleep: true }) };
  }

  /** A coordinator's swarm board, oldest first: its posts after `since` (a post id). */
  swarmBoard(name: string, since?: string): SwarmBoardPost[] {
    const rt = this._swarms.get(name);
    if (rt) return rt.board(since);
    const last = swarmsOf(name)[0];
    return last ? SwarmRuntime.boardOf(last.board, since) : [];
  }

  /**
   * A send whose turns hand out work between them: an orchestrated session's
   * (`executor`), and a session whose agent delegates by reply blocks
   * (`delegate-blocks.ts`). The session answers, or hands out work — tasks in
   * `<executor-task>` blocks, each run on the executor session, one after
   * another; `<delegate…>` blocks, run as delegate calls are — and the reports
   * go back to it in its next turn, which checks the work, for up to
   * `maxRounds` rounds. The conversation record keeps the user's message and the
   * final answer; every turn has its own ledger row, on the session that ran it.
   * `first`: the first turn, run another way (as a mode, or through a command),
   * which records itself; its blocks are run only when the session's own agent
   * wrote them, never when a mode's child or run did.
   */
  private async _orchestrate(
    name: string,
    message: string,
    options: SendOptions,
    onDispatch?: () => void,
    replyTo?: string,
    first?: () => Promise<SendResult>,
  ): Promise<SendResult> {
    const managed = this._getSession(name);
    const prior = managed.orchestrateChain ?? Promise.resolve();
    let releaseLink!: () => void;
    const link = new Promise<void>((resolve) => {
      releaseLink = resolve;
    });
    const chained = prior.then(
      () => link,
      () => link,
    );
    managed.orchestrateChain = chained;
    await prior.catch(() => undefined);

    const spec = managed.config.executor as ExecutorSpec | undefined;
    const blocks = this._delegatesByBlocks(managed);
    const maxRounds = spec ? (spec.maxRounds ?? DEFAULT_EXECUTOR_ROUNDS) : DELEGATE_BLOCK_ROUNDS;
    const executorName = executorSessionName(name);
    const state: { stage: 'planner' | 'executor'; aborted: boolean; executor?: string } = {
      stage: 'planner',
      aborted: false,
    };
    // The engines tasks that name none take in turn, across this send's rounds.
    let nextEngine = 0;
    managed.orchestration = state;
    this._messaging.syncBusy(name);
    const total = { tokensIn: 0, tokensOut: 0, costUsd: 0 };
    const add = (r: SendResult): void => {
      total.tokensIn += r.usage?.tokensIn ?? 0;
      total.tokensOut += r.usage?.tokensOut ?? 0;
      total.costUsd += r.usage?.costUsd ?? 0;
    };
    // A report is a follow-up turn: what the caller asked of the turn, without what was only for the first.
    const followUp: SendOptions = {
      ...(options.timeout ? { timeout: options.timeout } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.parentRunId ? { parentRunId: options.parentRunId } : {}),
      ...(options.nodeKind ? { nodeKind: options.nodeKind } : {}),
      ...(options.taskKind ? { taskKind: options.taskKind } : {}),
      ...(options.onChunk ? { onChunk: options.onChunk } : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    };
    const onEvent = options.onEvent;
    const executorOptions: SendOptions = {
      ...(options.timeout ? { timeout: options.timeout } : {}),
      ...(options.parentRunId ? { parentRunId: options.parentRunId } : {}),
      ...(options.nodeKind ? { nodeKind: options.nodeKind } : {}),
      ...(options.taskKind ? { taskKind: options.taskKind } : {}),
      ...(onEvent ? { onEvent: (e: StreamEvent) => onEvent({ ...e, source: 'executor' }) } : {}),
    };
    const tasks: ExecutorOutcome[] = [];
    let rounds = 0;
    let stopped = false;
    // The conversation with this send's rounds in it so far: what the planner carries
    // to another engine if one of its turns here hits a usage limit (`fallbackEngines`).
    const live = cloneTranscript(managed.transcript ?? newTranscript());
    let workspaceHold: WorkspaceHold | undefined;
    try {
      // One turn of the workspace for the whole send: the executor's tasks and the
      // planner's checks of them, with no other writer between them. Delegated agents
      // take turns of their own, under the session's lineage.
      workspaceHold = spec
        ? await this._holdWorkspace(
            name,
            managed,
            'orchestration',
            this._orchestrationWrites(managed, spec, executorName),
          )
        : undefined;
      const opening = first
        ? await first()
        : await this._sendTurn(
            name,
            spec ? plannerMessage(message, spec, managed.cwd) : message,
            options,
            onDispatch,
            replyTo,
            { record: false },
          );
      let reply = opening;
      // A first turn run another way is in the conversation record already; its reply is the session's
      // own agent's on the session's own turn only (a command, a mode's native route).
      let recorded = !!first;
      const ownOpening = !opening.mode || opening.mode.route.kind === 'native';
      add(reply);
      recordExchange(live, 'user', message);
      recordExchange(live, 'assistant', reply.output);
      while (!reply.error && !state.aborted) {
        // Executor tasks only on a session with an executor; delegate blocks on one that takes them.
        const pending = spec ? executorTaskBlocks(reply.output) : [];
        const asked = blocks && (rounds > 0 || ownOpening) ? delegateBlocks(reply.output) : [];
        if (!pending.length && !asked.length) break;
        if (rounds >= maxRounds) {
          stopped = true;
          break;
        }
        rounds++;
        // The first turn's own record gives way to the user's message and the final answer, as below.
        if (recorded) {
          if (managed.transcript) dropLastTurns(managed.transcript, 1);
          recorded = false;
        }
        const outcomes: ExecutorOutcome[] = [];
        for (const block of pending) {
          // `pending` is empty without an executor; this narrows `spec` for the compiler.
          if (state.aborted || !spec) break;
          this._checkOrchestrationBudget(name, managed);
          const { task } = block;
          // The engine it names, else the next of `engines`; the mode it runs as, or the command it goes through.
          const engine =
            block.engine ?? (spec.engines?.length ? spec.engines[nextEngine++ % spec.engines.length] : undefined);
          const how = {
            ...(engine !== undefined ? { engine } : {}),
            ...(block.mode ? { mode: block.mode } : {}),
            ...(block.command ? { command: block.command } : {}),
          };
          // A task that cannot run as it says, or names an engine the executor may not run on, is said back to
          // the planner, which can hand it out again in a way that can run. A command it goes through, or one
          // it is, never runs in a paid cloud or posts outside: the planner is an agent.
          try {
            const problem =
              executorTaskProblem(block) ?? (block.mode ? undefined : agentCommandOf(block.command, task));
            if (problem) throw new Error(problem);
            executorPlacement(spec, engine);
          } catch (err) {
            outcomes.push({ task, ok: false, output: '', error: (err as Error).message, ...how });
            continue;
          }
          const runOn = await this._executorSession(name, managed, engine);
          // An interrupt that came while the executor (re)started stops the send here, before the task.
          if (state.aborted) break;
          state.stage = 'executor';
          state.executor = runOn;
          try {
            const done =
              block.mode || block.command
                ? await this._sendOrOrchestrate(runOn, task, { ...executorOptions, ...memberSendOptions(block) })
                : await this._sendTurn(runOn, task, executorOptions);
            add(done);
            outcomes.push({
              task,
              ok: !done.error,
              output: done.output,
              ...(done.error ? { error: done.error } : {}),
              ...how,
            });
          } catch (err) {
            outcomes.push({ task, ok: false, output: '', error: (err as Error).message, ...how });
          } finally {
            state.stage = 'planner';
            state.executor = undefined;
          }
        }
        tasks.push(...outcomes);
        const delegated =
          asked.length && !state.aborted ? await this._runDelegateBlocks(name, managed, asked, state) : [];
        if (state.aborted || (!outcomes.length && !delegated.length)) break;
        this._checkOrchestrationBudget(name, managed);
        const lastRound = rounds >= maxRounds;
        const report = [
          ...(outcomes.length ? [reportMessage(outcomes, { lastRound, executor: executorName })] : []),
          ...(delegated.length ? [delegateReportMessage(delegated, { lastRound })] : []),
        ].join('\n\n');
        reply = await this._sendTurn(name, report, followUp, undefined, undefined, {
          record: false,
          continues: reply.output,
          handoff: live,
        });
        add(reply);
        recordExchange(live, 'user', report);
        recordExchange(live, 'assistant', reply.output);
      }
      // A first turn run another way that handed out nothing is answered as it ran.
      const answer = first && rounds === 0 ? reply.output : withoutDelegateBlocks(withoutTasks(reply.output));
      if (!recorded && !reply.error && !reply.localCommand) {
        managed.transcript ??= newTranscript();
        recordExchange(managed.transcript, 'user', message);
        recordExchange(managed.transcript, 'assistant', answer);
      }
      return {
        ...reply,
        // What the mode the send ran as came to, when a report turn answered after it.
        ...(reply.mode === undefined && opening.mode ? { mode: opening.mode } : {}),
        output: answer,
        usage: {
          tokensIn: total.tokensIn,
          tokensOut: total.tokensOut,
          costUsd: Math.round(total.costUsd * 1e6) / 1e6,
        },
        ...(state.aborted && !reply.error
          ? {
              error: managed.stopping || this.sessions.get(name) !== managed ? stoppedReason(name) : 'interrupted',
            }
          : {}),
        ...(spec
          ? {
              orchestration: {
                executor: executorName,
                rounds,
                tasks,
                ...(stopped ? { stoppedAtMaxRounds: true } : {}),
              },
            }
          : {}),
        ...(workspaceHold?.waitedMs ? { workspaceWaitMs: workspaceHold.waitedMs } : {}),
      };
    } finally {
      workspaceHold?.release();
      managed.orchestration = undefined;
      releaseLink();
      this._messaging.syncBusy(name);
      if (managed.orchestrateChain === chained) managed.orchestrateChain = undefined;
    }
  }

  /**
   * Wait for the session's earlier sends, then hold it until the returned
   * release is called.
   *
   * Per-session serialization. Two concurrent sendMessage() calls on the
   * same session previously raced on PersistentClaudeSession._streamCallbacks
   * and the shared TURN_COMPLETE listener — the second caller would receive
   * the first caller's response, and stream callbacks would clobber each
   * other. Chain waiters via a per-session promise so a slow turn blocks
   * (rather than corrupts) subsequent sends. Compaction, rewinds and engine
   * commands that start a turn hold the same chain.
   */
  private async _acquireSendChain(name: string, managed: ManagedSession): Promise<() => void> {
    const prior = managed.sendChain ?? Promise.resolve();
    let resolveLink!: () => void;
    const link = new Promise<void>((resolve) => {
      resolveLink = resolve;
    });
    const tail = prior.then(() => link).catch(() => link);
    managed.sendChain = tail;
    // Other processes' `who` sees it busy from here on (a send that waits counts: the session is not free).
    this._messaging.syncBusy(name);
    const release = () => {
      // Idle from here, not from when the work started: a turn can outlast the idle TTL.
      managed.lastActivity = Date.now();
      resolveLink();
      // The tail of the chain: nothing waits behind this send, and nothing is in flight.
      if (managed.sendChain === tail) managed.sendChain = undefined;
      this._messaging.syncBusy(name);
    };
    try {
      await prior;
    } catch {
      /* prior failure shouldn't block this caller */
    }

    // The prior-chain await can sleep arbitrarily long. In that window a
    // concurrent stopSession() may have stopped this session and removed it
    // from the map. Re-check before writing, so we fail cleanly instead of
    // calling send() on a detached/stopped session (TOCTOU on the sessions map).
    if (this.sessions.get(name) !== managed) {
      release();
      throw new Error(`Session '${name}' was stopped while a prior turn was in flight`);
    }
    return release;
  }

  /** Run `fn` holding the session's send chain (see `_acquireSendChain`). */
  private async _withSendChain<T>(name: string, managed: ManagedSession, fn: () => Promise<T>): Promise<T> {
    const release = await this._acquireSendChain(name, managed);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  // ─── Workspace turns (src/workspace-lock.ts) ─────────────────────────────

  /**
   * The session's lineage, itself first: the session it works for (an
   * executor's orchestrated session, the session that delegated to it, or the
   * session a run it belongs to was started for), that
   * one's, and then the ancestry this process was started under. `config` is the session's own, before it is in
   * the session map.
   */
  private _lineage(name: string, config?: SessionConfig): string[] {
    const locks = this._workspaceLocks;
    const chain: string[] = [];
    let at: string | undefined = name;
    let cfg: SessionConfig | undefined = config ?? this.sessions.get(name)?.config;
    while (at !== undefined && chain.length < 16 && !chain.includes(locks.sessionId(at))) {
      chain.push(locks.sessionId(at));
      at = cfg?.executorOf ?? cfg?.delegatedBy ?? this._runParentOf(cfg?.ownerRunId);
      cfg = at === undefined ? undefined : this.sessions.get(at)?.config;
    }
    return [...chain, ...locks.inherited];
  }

  /**
   * Hold the session's workspace for a turn that `writes`, waiting for the
   * writing turns ahead of it; undefined when it needs no hold (read-only,
   * `workspaceLock: 'off'`, a worktree of its own). Throws when the wait times
   * out or is called off, and when the session was stopped meanwhile.
   */
  private async _holdWorkspace(
    name: string,
    managed: ManagedSession,
    kind: HoldKind,
    writes: boolean,
  ): Promise<WorkspaceHold | undefined> {
    if (!writes || managed.config.workspaceLock === 'off') return undefined;
    const workspace = sessionWorkspace(managed.config, resolveWorkspace(managed.cwd));
    if (!workspace) return undefined;
    managed.workspace = workspace;
    const hold = await this._workspaceLocks.acquire({
      workspace,
      name,
      chain: this._lineage(name),
      kind,
      timeoutMs: managed.config.workspaceLockTimeoutMs ?? DEFAULT_WORKSPACE_WAIT_MS,
    });
    if (this.sessions.get(name) !== managed) {
      hold.release();
      throw new Error(`Session '${name}' was stopped while its turn waited for the workspace`);
    }
    if (hold.waitedMs) this.logger.info(`[SessionManager] ${name}: waited ${hold.waitedMs}ms for ${workspace}`);
    return hold;
  }

  /**
   * Let the workspace go once the session's engine is idle: a turn that timed
   * out leaves its process stopping, and it can still write until it exits
   * (at most the stop grace and the kill wait). On an engine whose one process
   * runs every turn (claude, codex-app, a persistent custom engine), a send that timed out only stopped
   * waiting: the turn goes on, and so does the hold until it ends. Work a turn
   * left running in the background writes as the turn did, so the hold stays
   * until it has reported back or the engine process has ended. A stopped session's holds are
   * released with it.
   */
  private _releaseWhenIdle(managed: ManagedSession, hold: WorkspaceHold): void {
    const session = managed.session as ISession & { turnRunning?: boolean; turnActive?: boolean };
    const working = (): boolean =>
      session.isReady &&
      ((session.pendingBackground?.() ?? 0) > 0 || (session.turnRunning ?? session.turnActive ?? false));
    if (working()) {
      const poll = setInterval(() => {
        if (working()) return;
        clearInterval(poll);
        this._releaseWhenIdle(managed, hold);
      }, BACKGROUND_POLL_MS);
      poll.unref?.();
      return;
    }
    if (!managed.session.isBusy) return hold.release();
    const until = Date.now() + STOPPED_ENGINE_GRACE_MS + STOPPED_ENGINE_KILL_WAIT_MS + 1_000;
    const timer = setInterval(() => {
      if (managed.session.isBusy && Date.now() < until) return;
      clearInterval(timer);
      hold.release();
    }, 100);
    timer.unref?.();
  }

  /** Whether an orchestrated send can write: its planner can, or its executor can. */
  private _orchestrationWrites(managed: ManagedSession, spec: ExecutorSpec, executorName: string): boolean {
    if (turnWritesWorkspace(managed.config)) return true;
    const executor = this.sessions.get(executorName)?.config;
    return turnWritesWorkspace(
      executor ?? { engine: spec.engine, sandboxMode: spec.sandboxMode, permissionMode: spec.permissionMode },
    );
  }

  /** The goal surface of `name`, holding its workspace while the goal is active. */
  private _heldGoal(name: string, surface: GoalSession): WorkspaceHeldGoal {
    const existing = this._heldGoals.get(name);
    if (existing?.inner === surface) return existing;
    existing?.detach();
    const managed = this._getSession(name);
    const held = new WorkspaceHeldGoal(
      surface,
      () => this._holdWorkspace(name, managed, 'goal', turnWritesWorkspace(managed.config)),
      (fn) => runInLineage(this._lineage(name), () => runWithSessionEnv(managed.memberEnv, fn)),
    );
    this._heldGoals.set(name, held);
    return held;
  }

  // ─── Handoff ───────────────────────────────────────────────────────────

  /**
   * Continue a session's conversation in a new session on another engine.
   *
   * The source is left running and untouched — this is a fork, not a move: the
   * two go their separate ways from here, and the caller stops the source if it
   * is done with it. The new session inherits the source's working directory and
   * its engine-neutral settings (permission and sandbox mode, effort, spend cap, turn limit,
   * system prompts, extra directories, launcher, `turnNote`), the tools it denies (an engine that
   * takes no tool list is refused), and nothing tied to the source engine
   * (model, tool allowlists written in its tool names, resume ids, profiles).
   *
   * The conversation travels as text in front of the new session's first message
   * — see `src/handoff.ts` for why, and for what is kept when it does not all fit.
   * With `message`, that first message is sent now and its reply returned; without
   * it, the history waits for whatever the caller sends next.
   */
  async handoffSession(
    name: string,
    opts: {
      engine: EngineType;
      model?: string;
      newName?: string;
      message?: string;
      maxChars?: number;
      customEngine?: SessionConfig['customEngine'];
      acpAgent?: SessionConfig['acpAgent'];
      a2aAgent?: SessionConfig['a2aAgent'];
    },
  ): Promise<{
    name: string;
    engine: EngineType;
    from: { name: string; engine: EngineType };
    carried: { turns: number; omitted: number; chars: number };
    result?: SendResult;
  }> {
    const source = this._getSession(name);
    const record = source.transcript;
    if (!record || record.entries.length === 0) {
      throw new Error(`Session '${name}' has no completed exchange to hand off yet`);
    }
    if (opts.maxChars !== undefined && (!Number.isFinite(opts.maxChars) || opts.maxChars < MIN_HANDOFF_CHARS)) {
      throw new Error(`maxChars must be a number of at least ${MIN_HANDOFF_CHARS}`);
    }
    const fromEngine = (source.config.engine || 'claude') as EngineType;
    const targetName = opts.newName ?? `${name}-${opts.engine}`;

    const inherited: Partial<SessionConfig> = {
      cwd: source.cwd,
      permissionMode: source.config.permissionMode,
      dangerouslySkipPermissions: source.config.dangerouslySkipPermissions,
      sandboxMode: source.config.sandboxMode,
      effort: source.config.effort,
      maxBudgetUsd: source.config.maxBudgetUsd,
      autoCompactPercent: source.config.autoCompactPercent,
      claudeAccount: source.config.claudeAccount,
      systemPrompt: source.config.systemPrompt,
      appendSystemPrompt: source.config.appendSystemPrompt,
      addDir: source.config.addDir,
      // It may be the only sandbox the session has.
      launcher: source.config.launcher,
      mcpServers: source.config.mcpServers,
      fallbackEngines: source.config.fallbackEngines,
      // As set; unset, the target engine's default applies, as on failover.
      turnNote: source.config.turnNote,
    };
    // The tools it denies and its turn limit hold on the new engine too; an engine that takes no tool
    // list would run with those tools, so it is refused before anything starts.
    const deniedProblem = toolLimitsProblem(opts.engine, { disallowedTools: source.config.disallowedTools });
    if (deniedProblem) throw new CapabilityUnsupportedError(`cannot hand off session '${name}': ${deniedProblem}`);
    inherited.disallowedTools = source.config.disallowedTools;
    inherited.maxTurns = source.config.maxTurns;
    const ownTools = builtinToolLimit(source.config);
    if (opts.engine === 'claude') Object.assign(inherited, claudeToolLimits(source.config));
    else if (ownTools) {
      this.logger.warn(`[SessionManager] ${targetName}: ${opts.engine} does not hold ${ownTools}, which '${name}' has`);
    }
    // A session that reads only reads on the engine it hands off to too, whatever way its own
    // engine had; skipping permission checks is a writer's setting and stays behind.
    if (readsOnly(source.config)) {
      delete inherited.sandboxMode;
      delete inherited.dangerouslySkipPermissions;
      Object.assign(inherited, readOnlyOn(opts.engine));
    }
    for (const k of Object.keys(inherited) as (keyof SessionConfig)[]) {
      if (inherited[k] === undefined) delete inherited[k];
    }

    const rendered = renderHandoff(
      record,
      { engine: fromEngine, model: source.config.model, cwd: source.cwd },
      opts.maxChars ?? DEFAULT_HANDOFF_CHARS,
    );

    await this.startSession({
      ...inherited,
      name: targetName,
      engine: opts.engine,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.customEngine ? { customEngine: opts.customEngine } : {}),
      ...(opts.acpAgent ? { acpAgent: opts.acpAgent } : {}),
      ...(opts.a2aAgent ? { a2aAgent: opts.a2aAgent } : {}),
    });
    const target = this._getSession(targetName);
    // The new session's record starts as the source's, so a second handoff from
    // it carries the whole conversation rather than only the part it has seen.
    target.transcript = cloneTranscript(record);
    target.pendingHandoff = rendered.text;
    // The target is on the session forum under its own name (it joined as it started); the forum
    // records where the conversation went.
    if (!target.config.ownerRunId) {
      try {
        this._messaging.note(
          `INFO: ${name} handed off to ${targetName} (${opts.engine})`,
          `Session ${name} (${fromEngine}) handed its conversation to ${targetName} (${opts.engine}): ` +
            `${rendered.turns} turns carried, ${rendered.omitted} left out. ${name} keeps running.`,
          { kind: 'handoff', from: name, to: targetName, engine: opts.engine },
        );
      } catch (err) {
        this.logger.warn(`[SessionManager] handoff of ${name} not recorded: ${(err as Error).message}`);
      }
    }

    const out = {
      name: targetName,
      engine: opts.engine,
      from: { name, engine: fromEngine },
      carried: { turns: rendered.turns, omitted: rendered.omitted, chars: rendered.text.length },
    };
    if (opts.message === undefined) return out;
    return { ...out, result: await this.sendMessage(targetName, opts.message) };
  }

  // ─── Run ledger + budget bookkeeping ───────────────────────────────────
  //
  // Every helper here is defensive by design: a session that throws from
  // getCost()/getStats() (unknown model pricing, engine already torn down)
  // must degrade to "no data" rather than fail the turn it is measuring.

  /** Cumulative USD this session has spent, its side questions included. */
  /** The counters of the engine processes the session no longer runs: those it moved away from, and those it restarted. */
  private _retiredOf(managed: ManagedSession): RetiredTotals | undefined {
    return sumRetired(managed.failover?.retired, managed.restarted);
  }

  private _spentUsd(managed: ManagedSession): number {
    return this._engineSpentUsd(managed) + (managed.sideSpendUsd ?? 0);
  }

  /**
   * Cumulative USD the session's engines report — the one it runs on, and those
   * it moved away from on usage limits — or 0 when they can't say.
   */
  private _engineSpentUsd(managed: ManagedSession): number {
    const left = this._retiredOf(managed)?.spentUsd ?? 0;
    try {
      const total = managed.session.getCost()?.totalUsd;
      return (Number.isFinite(total) ? total : 0) + left;
    } catch {
      return left;
    }
  }

  private _statsSnapshot(managed: ManagedSession): LedgerSnapshot {
    const empty = {
      turns: 0,
      turnsSucceeded: 0,
      tokensIn: 0,
      tokensOut: 0,
      cachedTokens: 0,
      toolCalls: 0,
      toolErrors: 0,
      costUsd: 0,
      refusalFallbacks: 0,
    };
    try {
      const st = withRetired(managed.session.getStats(), this._retiredOf(managed));
      return {
        turns: st.turns || 0,
        turnsSucceeded: st.turnsSucceeded || 0,
        tokensIn: st.tokensIn || 0,
        tokensOut: st.tokensOut || 0,
        cachedTokens: st.cachedTokens || 0,
        toolCalls: st.toolCalls || 0,
        toolErrors: st.toolErrors || 0,
        costUsd: this._engineSpentUsd(managed),
        refusalFallbacks: st.refusalFallbacks || 0,
      };
    } catch {
      return empty;
    }
  }

  /**
   * Append one ledger row for the turn that just settled, and latch
   * budgetExhausted when this turn took the session over its cap.
   *
   * Rows carry per-turn deltas rather than session totals so that summing a
   * query gives the spend for that window without double-counting.
   */
  private _recordRunTurn(
    name: string,
    managed: ManagedSession,
    before: LedgerSnapshot,
    startedAt: number,
    error: string | undefined,
    parent: string | undefined,
    dims: {
      nodeKind?: string;
      taskKind?: string;
      origin?: 'engine';
      ok?: boolean;
      model?: string;
      limited?: RunLimit;
      /** The turn's message carried its limits note (`SessionConfig.turnNote`). */
      turnNote?: boolean;
    } = {},
  ): void {
    const after = this._statsSnapshot(managed);
    managed.ledgerMark = after;
    const delta = (a: number, b: number): number => Math.max(0, a - b);
    const row: RunLedgerRow = {
      ts: new Date().toISOString(),
      session: name,
      engine: (managed.config.engine || 'claude') as EngineType,
      cwd: managed.cwd,
      turn: (managed.ledgerTurns = (managed.ledgerTurns ?? 0) + 1),
      tokensIn: delta(after.tokensIn, before.tokensIn),
      tokensOut: delta(after.tokensOut, before.tokensOut),
      cachedTokens: delta(after.cachedTokens, before.cachedTokens),
      costUsd: Math.round(delta(after.costUsd, before.costUsd) * 10000) / 10000,
      tokensEstimated: this._turnWasEstimated(managed),
      durationMs: Date.now() - startedAt,
      toolCalls: delta(after.toolCalls, before.toolCalls),
      toolErrors: delta(after.toolErrors, before.toolErrors),
      // One signal, not two predicates: the row is successful when the session's own
      // counter moved, so `ok` and `stats.turnsSucceeded` cannot disagree. `turns` is the
      // guard — when no turn was recorded at all (a getStats() that threw and left both
      // snapshots empty, so the counter cannot be read) this falls back to "nothing was
      // thrown", which is what the field meant before. The counter is also what closes
      // `stop_reason: 'process_exit'`: a CLI that dies mid-turn resolves without a result
      // event, so the counter never moves and the row is no longer recorded as a success.
      ok: dims.ok ?? (!error && (after.turns > before.turns ? after.turnsSucceeded > before.turnsSucceeded : true)),
    };
    if (dims.origin) row.origin = dims.origin;
    const engineVersion = managed.versionRead?.value;
    if (engineVersion) row.engineVersion = engineVersion;
    if (dims.limited) row.limited = dims.limited;
    const model = this._ranModelOf(managed, dims.model);
    if (model) row.model = model;
    if (error) row.error = error.slice(0, 500);
    if (after.refusalFallbacks > before.refusalFallbacks) {
      const fallback = managed.session.getStats().lastRefusalFallback;
      if (fallback) row.refusalFallback = fallback;
    }
    if (parent) row.parent = parent;
    if (managed.config.delegatedBy) row.delegatedBy = managed.config.delegatedBy;
    if (dims.nodeKind) row.nodeKind = dims.nodeKind;
    if (dims.taskKind) row.taskKind = dims.taskKind;
    if (dims.turnNote) row.turnNote = true;
    // Detected from a manifest, never guessed. `verified` is deliberately absent
    // here: the verdict does not exist yet at turn time, and is joined in at read
    // time by annotateVerdicts().
    const repoLang = this._repoLang(managed.cwd);
    if (repoLang) row.repoLang = repoLang;

    appendRunRow(row, this.logger);

    if (isBudgetExceeded(this._spentUsd(managed), managed.config.maxBudgetUsd)) {
      managed.budgetExhausted = true;
    }
    this._settleRetired(managed);
  }

  /**
   * A turn the engine started itself (a `/loop` tick, a scheduled wakeup, a
   * background workflow or sub-agent reporting back): its own ledger row, marked
   * `origin: 'engine'`, and kept on the session for its status. A turn that
   * reports background work, or that ends while a send waits for some
   * (`awaitBackground`), has its full text written under
   * `runs/engine-turns/<session>/`, and the waiting send gets it. It goes to no
   * other send. On a session a goal adapter drives, the spend is the goal's,
   * which its node reports, so there is no row.
   */
  private _onEngineTurn(name: string, session: ISession, payload: unknown): void {
    const managed = this.sessions.get(name);
    if (!managed || managed.session !== session) return;
    const turn = engineTurnOf(payload);
    if (!turn) return;
    // A turn that reports background work, or ends while a send waits for some, is activity: the
    // session is not idle from when the work was launched. A `/loop` tick or a scheduled wakeup is
    // not: a loop nobody sends to any more is reaped at the idle TTL, and stops with it.
    if (managed.background || (session.pendingBackground?.() ?? 0) > 0) managed.lastActivity = Date.now();
    // The spend of the work this turn reports has landed: what still runs is measured from here.
    if (managed.background?.budgetWatch) managed.liveSpendBase = this._spentUsd(managed);
    // An info command that ran no model is not a turn.
    if (turn.localCommand) {
      managed.ledgerMark = this._statsSnapshot(managed);
      return;
    }
    const event = turn.event as Record<string, unknown>;
    const failed = !!(event.is_error || event.stop_reason === 'error');
    const duration = typeof event.duration_ms === 'number' && event.duration_ms > 0 ? event.duration_ms : 0;
    try {
      const before = managed.ledgerMark ?? this._statsSnapshot(managed);
      const after = this._statsSnapshot(managed);
      const goalOwned = this._claudeGoals.has(name) || this._nativeGoals.has(name);
      if (goalOwned) managed.ledgerMark = after;
      else {
        this._recordRunTurn(
          name,
          managed,
          before,
          Date.now() - duration,
          failed ? String(turn.text || event.result || 'the engine turn failed') : undefined,
          managed.config.ownerRunId,
          { origin: 'engine', ok: !failed },
        );
      }
      const at = new Date().toISOString();
      const spent = {
        ok: !failed,
        tokensIn: Math.max(0, after.tokensIn - before.tokensIn),
        tokensOut: Math.max(0, after.tokensOut - before.tokensOut),
        costUsd: Math.round(Math.max(0, after.costUsd - before.costUsd) * 10000) / 10000,
      };
      // The wrapper counts the work this turn reports until the turn is out, so it is still pending here.
      const waiter = managed.background;
      const textPath =
        waiter || (session.pendingBackground?.() ?? 0) > 0 ? writeEngineTurnText(name, turn.text, at) : undefined;
      const kept = (managed.engineTurns ??= []);
      kept.push({ at, text: turn.text.slice(-ENGINE_TURN_TEXT_CHARS), ...spent, ...(textPath ? { textPath } : {}) });
      if (kept.length > ENGINE_TURNS_KEPT) kept.splice(0, kept.length - ENGINE_TURNS_KEPT);
      this.logger.info(`[SessionManager] ${name}: a turn the engine started ended (${failed ? 'failed' : 'ok'})`);
      if (waiter) {
        waiter.turns.push({ text: turn.text, ...spent, ...(textPath ? { textPath } : {}) });
        waiter.wake?.();
      }
      // Its answers go out as any turn's do: a message handed mid-turn that the engine ran as a turn
      // of its own is answered here.
      this._messaging.turnEnded(name, {
        text: turn.text,
        ...(failed ? { error: String(turn.text || event.result || 'the engine turn failed') } : {}),
      });
      // A swarm member's turn, whoever started it: its posts and actions count as any turn's.
      this._swarmFor(name, managed)?.turnEnded(name, {
        text: turn.text,
        ...(failed ? { error: String(turn.text || event.result || 'the engine turn failed') } : {}),
      });
    } catch (err) {
      this.logger.warn(`[SessionManager] ${name}: could not record an engine turn: ${(err as Error).message}`);
    }
  }

  /**
   * Repo language for the ledger row, memoised per cwd — the detector stats a
   * handful of manifest paths and a turn-rate filesystem probe is wasteful when
   * a session's cwd never changes.
   */
  private _repoLang(cwd: string): string | undefined {
    if (!cwd) return undefined;
    if (!this._repoLangCache.has(cwd)) {
      this._repoLangCache.set(cwd, detectRepoLang(cwd));
    }
    return this._repoLangCache.get(cwd);
  }

  /**
   * The model a session's turn ran on, for its ledger row and a mode's or a delegate's spend: a send's own model,
   * else the session's, else what the engine reported, so a session started without one still records what
   * answered. An alias the engine resolves itself is its to say: Claude Code is handed `opus` or `opus[1m]` as
   * named and the agy session an alias chain (`agy-flash`), so what each runs wins over the registry's reading.
   */
  private _ranModelOf(managed: ManagedSession, sendModel?: string): string | undefined {
    const engine = managed.config.engine ?? 'claude';
    const chain = (m: string | undefined) => !!m && Object.hasOwn(AGY_ALIAS_CHAINS, m.replace(/^agy\//, ''));
    if (sendModel) return engine === 'agy' && chain(sendModel) ? managed.session.resolveModel(sendModel) : sendModel;
    const configured = managed.config.resolvedModel || managed.config.model;
    const bare = managed.config.model?.replace(/\[1m\]$/i, '');
    const resolvesItself =
      !!bare && (engine === 'agy' ? chain(bare) : engine === 'claude' && resolveAlias(bare) !== bare);
    return (resolvesItself ? this._reportedModel(managed) : undefined) || configured || this._reportedModel(managed);
  }

  private _reportedModel(managed: ManagedSession): string | undefined {
    try {
      // 'default' is getCost()'s placeholder when neither the caller nor the
      // engine named a model — recording it would name a model that does not exist.
      const model = managed.session.getCost()?.model;
      return model && model !== 'default' ? model : undefined;
    } catch {
      return undefined;
    }
  }

  private _turnWasEstimated(managed: ManagedSession): boolean {
    try {
      return managed.session.getStats().tokensEstimated === true;
    } catch {
      return false;
    }
  }

  /**
   * Query the durable run ledger. Unlike getStats()/getCost(), this survives a
   * process restart and covers sessions this manager never owned.
   */
  getRunLedger(query: RunLedgerQuery = {}): { rows: RunLedgerRow[]; summary: RunLedgerSummary } {
    // Join each row to the verdict of the run it belonged to. The turns that did
    // the work all finish before the verifier that judged it, so the verdict
    // cannot be written at turn time — see `annotateVerdicts`.
    //
    // `verified` is deliberately withheld from the read: applying it there would
    // filter on a field no row carries yet and return nothing. It is applied
    // after the join instead.
    const { verified, ...readQuery } = query;
    // For the same reason the row limit cannot be applied during the read: it
    // would cut the newest N rows first and filter them afterwards, returning
    // fewer than asked while older matching rows exist. Read every row in the
    // window, filter, then keep the newest N.
    const limit = query.limit && query.limit > 0 ? query.limit : 200;
    if (verified !== undefined) readQuery.limit = Number.MAX_SAFE_INTEGER;
    const rows = annotateVerdicts(readRunLedger(readQuery, this.logger), (parent) => {
      const record = loadRun(parent);
      if (!record || record.outcome === 'unverified') return undefined;
      return {
        verified: record.outcome === 'verified',
        evidenceId: record.evidenceId,
        contractId: record.spec?.contract?.id,
      };
    });
    const filtered = verified === undefined ? rows : rows.filter((r) => r.verified === verified).slice(-limit);
    return { rows: filtered, summary: summarizeRuns(filtered) };
  }

  // ─── Workflow kernel ──────────────────────────────────────────────────────

  /**
   * Lazily built, like every other subsystem here — constructing it at plugin
   * load would create run directories for a process that may never run anything.
   */
  private get kernel(): RunKernel {
    if (!this._kernel) {
      const kernel = registerDefaultExecutors(new RunKernel({ manager: this, logger: this.logger }), (name) =>
        this._resolveTemplate(name),
      );
      // The autoloop engine needs sessions, prompt files and push channels, so
      // its executor is registered here with a builder closed over `this`
      // rather than living in the kernel.
      kernel.setExecutor(
        'autoloop',
        makeAutoloopExecutor({
          boot: (config, secrets, { freshStart, restoredInput, roleBindings, forum, ownerRunId }) =>
            this._bootAutoloop({
              ...(config as Parameters<SessionManager['_bootAutoloop']>[0]),
              // Rebinds applied earlier in the run replace the start-time choice
              // for their role; the spec keeps the run as it was started.
              ...autoloopBindingConfig(roleBindings),
              // Custom-engine configs never reach the spec, so they come from
              // the run's in-memory secret bag — supplied at start, and
              // re-supplied by the caller on a resume.
              ...(secrets as Partial<Parameters<SessionManager['_bootAutoloop']>[0]>),
              // Internal never-persisted marker LAST so spec.config / secrets
              // cannot override the kernel visits===1 fresh-start signal.
              // Always set (including false on resume) — omitting false left a
              // `_freshStart: true` from config/secrets intact.
              _freshStart: freshStart,
              _restoredInput: restoredInput,
              _roleBindings: roleBindings,
              _forum: forum,
              _ownerRunId: ownerRunId,
            }),
          ready: (key, value) => {
            const deferred = this._autoloopReady.get(key);
            if (!deferred) return;
            if (value instanceof Error) deferred.reject(value);
            else deferred.resolve(value);
          },
          waitForExit: (handle, signal) => this._awaitAutoloopExit(handle, signal),
          registerPublisher: (runId, publish) => this._autoloopPublishers.set(runId, publish),
          unregisterPublisher: (runId) => this._autoloopPublishers.delete(runId),
          release: (runId) => {
            this._autoloopSelection.delete(runId);
            this._autoloopRoleBindings.delete(runId);
          },
          extra: (runId) => {
            const roleSelection = this._autoloopSelection.get(runId);
            const roleBindings = this._autoloopRoleBindings.get(runId);
            return {
              ...(roleSelection ? { roleSelection } : {}),
              ...(roleBindings && Object.keys(roleBindings).length > 0 ? { roleBindings } : {}),
            };
          },
        }),
      );
      this._kernel = kernel;
    }
    return this._kernel;
  }

  /** Named built-ins available to `subflow` nodes and to `workflow_start`. */
  private _resolveTemplate(name: string): WorkflowSpec | undefined {
    // Built-ins need caller arguments, so a bare name only resolves to a
    // previously started run's spec — a subflow referencing a template by name
    // without arguments has nothing to run.
    const record = loadRun(name);
    if (!record?.spec || hasInternalNodes(record.spec)) return undefined;
    return record.spec;
  }

  /**
   * Subscribe to kernel events (for the SSE endpoint). Returns an unsubscribe
   * function — SessionManager is not an EventEmitter, and making it one just for
   * this would widen its surface for one consumer.
   */
  onWorkflowEvent(listener: (e: { runId: string; event: KernelEvent }) => void): () => void {
    const k = this.kernel;
    k.on('kernel-event', listener);
    return () => {
      k.off('kernel-event', listener);
    };
  }

  /**
   * Start a workflow run. A spec an agent wrote — marked `authoredBy: 'agent'`,
   * or sent with a session's token (`fromSession`) — is held first to the
   * session it came from (`normalizeAgentSpec`): refused for what an agent's
   * workflow may never carry, and its agents' permissions, sandbox, engines,
   * directories and budget clamped to that session's; the run is that
   * session's (`parentSession`), and a contract sent with the token is the
   * agent's own (self-assessed). A spec marked so with no session named is held
   * to the directory it runs in. A caller's own spec starts as given.
   */
  async workflowStart(
    spec: WorkflowSpec,
    opts: {
      runId?: string;
      cwd?: string;
      contract?: unknown;
      parentSession?: string;
      fromSession?: string;
      permissionLimits?: PermissionLimits;
    } = {},
  ): Promise<RunRecord> {
    refuseInternalNodes(spec);
    const { fromSession, ...given } = opts;
    // A run for a session goes no further than the session may: every agent of it is held to the
    // session's permission mode, sandbox and tool lists (`RunRecord.permissionLimits`).
    const owner = this.sessions.get(fromSession ?? given.parentSession ?? '');
    const start =
      owner && given.permissionLimits === undefined
        ? { ...given, permissionLimits: sessionLimits(owner.config, this._engineOf(owner)) }
        : given;
    if (fromSession === undefined && spec?.authoredBy !== 'agent') {
      const record = await this.kernel.start(spec, start);
      // Started for a session (a mode, a delegated job): the run is in that session's tree.
      if (start.parentSession) this._linkRun(start.parentSession, record.runId);
      return record;
    }
    const from = fromSession ?? start.parentSession;
    let parent: AgentSpecParent;
    let cwd = start.cwd ?? spec?.cwd;
    if (from !== undefined) {
      const managed = this._getSession(from);
      // Refused before anything starts, like a delegation: the run's spend counts against the session's caps.
      this._checkBudgets(from, managed);
      parent = this._agentSpecParent(from, managed);
    } else {
      cwd = path.resolve(cwd ?? process.cwd());
      parent = { cwd };
    }
    const contract = fromSession !== undefined && start.contract !== undefined ? { contract: start.contract } : {};
    const held = normalizeAgentSpec({ ...spec, ...(cwd ? { cwd } : {}), ...contract }, parent);
    const { contract: callerContract, ...rest } = start;
    const record = await this.kernel.start(held, {
      ...rest,
      cwd: held.cwd,
      ...(fromSession === undefined && callerContract !== undefined ? { contract: callerContract } : {}),
      ...(from !== undefined ? { parentSession: from } : {}),
    });
    // An agent's workflow runs in the tree of the session it came from.
    if (from !== undefined) this._linkRun(from, record.runId);
    return record;
  }

  /**
   * The session an agent's workflow is held to: its directory, whether it only
   * reads, its permission mode and the sandbox its turns run in (the engine's
   * default included: Codex runs `workspace-write` when none is set), the
   * engines it may delegate to and the modes it may run, and what is left under
   * the spend caps over it.
   */
  private _agentSpecParent(name: string, managed: ManagedSession): AgentSpecParent {
    const cfg = managed.config;
    const engine = this._engineOf(managed);
    const readOnly = readsOnly(cfg);
    const limits = sessionLimits(cfg, engine);
    const sandboxMode =
      cfg.sandboxMode ?? (engine === 'codex' || engine === 'codex-app' ? ('workspace-write' as const) : undefined);
    const left = this._budgetLeftUsd(name, managed);
    return {
      cwd: managed.cwd,
      readOnly,
      ...(limits.permissionMode ? { permissionMode: limits.permissionMode } : {}),
      ...(sandboxMode ? { sandboxMode } : {}),
      ...(typeof cfg.delegation === 'object' && cfg.delegation.engines ? { engines: cfg.delegation.engines } : {}),
      ...(typeof cfg.delegation === 'object' && Array.isArray(cfg.delegation.modes)
        ? { modes: cfg.delegation.modes }
        : {}),
      ...(left !== undefined ? { maxBudgetUsd: left } : {}),
      // A launcher is a sandbox of the caller's own.
      runsCommands:
        !readOnly &&
        !cfg.launcher?.length &&
        limits.permissionMode === 'bypassPermissions' &&
        (sandboxMode === undefined || sandboxMode === 'danger-full-access'),
    };
  }

  workflowStatus(runId: string): RunRecord {
    const record = this.kernel.get(runId);
    if (!record) throw new Error(`Workflow run '${runId}' not found`);
    return record;
  }

  /**
   * A forum from outside the team (`kernel/forum.ts`): list its posts, read one,
   * post to it, or measure it. Every run has a forum log — its runtime's posts:
   * steers, handovers, a gate's question and answer, the verdict — so `list`,
   * `read` and `metrics` work on any run, and on a forum with no run (`fm-…`).
   * A run bound to another run's forum (a fan-out's goal agent, a subflow's
   * child) reaches that one. Reading here is not an agent's read and is not
   * recorded as one.
   *
   * `post` needs a run whose agents are on a forum. The post is the
   * orchestrator's by default, or the user's (`author`, or `as` naming either);
   * those go through the runtime's writer, which vouches for them in the
   * forum's ledger and stores the post at once, live hub or not. Any other `as`
   * posts as that agent. Members running now get it by the forum's push rules;
   * `to` names members (or `user`) it is for. The post comes back with `notes`:
   * what its poster should know (no tag, a name not on the forum, an addressee
   * that has finished).
   */
  workflowForum(args: {
    runId: string;
    action: 'list' | 'read' | 'post' | 'metrics';
    postId?: string;
    title?: string;
    body?: string;
    as?: string;
    author?: string;
    re?: string[] | string;
    to?: string[] | string;
  }): unknown {
    const standalone = isStandaloneForumId(args.runId);
    let forumId = args.runId;
    let exposed = false;
    let config = {};
    let cwd: string | undefined;
    if (!standalone) {
      const record = this.kernel.get(args.runId);
      if (!record) throw new Error(`Workflow run '${args.runId}' not found`);
      // The log every run has; its agents' forum, when they are on one, is the same forum.
      forumId = runForum(record).id;
      const forum = resolveForum(record);
      exposed = !!forum;
      config = forum?.config ?? {};
      cwd = record.cwd;
    }
    if (args.action === 'metrics') return forumMetrics(forumId);
    if (args.action === 'list' || args.action === 'read') {
      const { posts } = forumSnapshot(forumId);
      if (args.action === 'list') {
        return posts.map((p) => ({
          id: p.id,
          ts: p.ts,
          from: p.from,
          tags: p.tags,
          to: p.to,
          title: p.title,
          score: p.score,
          authority: forumAuthority(forumId, p),
        }));
      }
      const post = posts.find((p) => p.id === args.postId);
      if (!post) throw new Error(`No post ${String(args.postId)} on the forum of run '${forumId}'`);
      return { ...post, authority: forumAuthority(forumId, post) };
    }
    if (args.action === 'post') {
      if (standalone)
        throw new Error(`Forum '${forumId}' carries messages between sessions: post with session_send_to`);
      if (!exposed) {
        throw new Error(
          `Workflow run '${args.runId}' has no forum (set \`forum\` on its spec); workflow_steer reaches its next agent`,
        );
      }
      if (!args.title) throw new Error('A post needs a title');
      const list = (v: string[] | string | undefined): string[] =>
        (Array.isArray(v) ? v : (v ?? '').split(/[\s,]+/)).map((x) => x.trim().replace(/^@/, '')).filter(Boolean);
      const re = list(args.re);
      const to = list(args.to);
      if (args.as !== undefined && args.author !== undefined && args.as !== args.author) {
        throw new Error('Give `author` (orchestrator or user) or `as` (an agent), not both');
      }
      const as = args.as ?? args.author ?? 'orchestrator';
      // The user and the orchestrator post through the runtime's writer, which
      // vouches for them in the forum's ledger and stores the post at once.
      if (isReservedForumName(as)) {
        const w = forumRuntimeAppend(forumId, {
          from: as,
          title: args.title,
          body: args.body,
          ...(re.length ? { re } : {}),
          ...(to.length ? { to } : {}),
        });
        return { ...w.post, notes: w.notes };
      }
      if (args.as === undefined) throw new Error(`author must be orchestrator or user, not ${JSON.stringify(as)}`);
      const dir = ensureForumSpool(forumId, config);
      const post = forumPost(dir, as, {
        title: args.title,
        body: args.body,
        cwd,
        ...(re.length ? { re } : {}),
        ...(to.length ? { direct: to } : {}),
      });
      return { ...post, notes: forumPostNotes(dir, post) };
    }
    throw new Error(`Unknown forum action '${String(args.action)}'`);
  }

  workflowList(query: { workflow?: string; state?: RunState; limit?: number } = {}): RunSummary[] {
    return this.kernel.list(query);
  }

  workflowCancel(runId: string): { cancelled: boolean } {
    return { cancelled: this.kernel.cancel(runId) };
  }

  /**
   * Re-attach to a run.
   *
   * `secrets` re-supplies the material the spec deliberately does not carry —
   * per-agent custom-engine configs, keyed as `{ agentCustomEngines: { <name>: cfg } }`.
   * A run that used one cannot be resumed in a fresh process without them,
   * because they were never written down.
   */
  /**
   * Resume a run. `contract` / `nodeContracts` declare the rules as the caller
   * holds them now: they are never applied (the run is verified with the rules
   * it started with), and rules that differ are recorded on the resume as drift.
   */
  async workflowResume(
    runId: string,
    opts: { secrets?: Record<string, unknown>; contract?: unknown; nodeContracts?: Record<string, unknown> } = {},
  ): Promise<RunRecord> {
    return this.kernel.resume(runId, {
      secrets: opts.secrets,
      ...(opts.contract !== undefined ? { contract: opts.contract } : {}),
      ...(opts.nodeContracts ? { nodeContracts: opts.nodeContracts } : {}),
    });
  }

  workflowSteer(runId: string, text: string): { steered: boolean } {
    return { steered: this.kernel.steer(runId, text) };
  }

  /**
   * Answer a parked `human_gate`. A run parked by a process that has since
   * restarted is resumed with the answer attached, so a caller does not need to
   * know whether the server restarted in between. The answer is posted on the
   * run's forum as the user's, with `comment` as its body; a comment is also
   * queued as a steer for the next agent.
   */
  async workflowApprove(runId: string, approved: boolean, comment?: string): Promise<{ answered: boolean }> {
    // Tool arguments arrive unchecked: the string "false" is not an approval, nor a missing value a refusal.
    if (typeof approved !== 'boolean') throw new Error('`approved` must be true or false');
    return { answered: await this.kernel.approveStored(runId, approved, comment) };
  }

  workflowDelete(runId: string): void {
    this.kernel.delete(runId);
  }

  workflowEvidence(runId: string, evidenceId?: string): EvidenceBundle | undefined {
    const dir = kernelRunDir(runId);
    const id = evidenceId ?? this.kernel.get(runId)?.evidenceId ?? listEvidence(dir).at(-1);
    return id ? readEvidence(dir, id) : undefined;
  }

  /**
   * Run an acceptance contract against a directory, outside any workflow.
   *
   * This is the escape hatch for work that did not come through the kernel — a
   * plain `session_send` that edited a repo, or a run from an older version. The
   * contract comes from the caller and is normalized before anything executes.
   */
  async verifyRun(args: {
    cwd: string;
    contract: unknown;
    baseSha?: string;
    label?: string;
    /** The agent that did the work (a mode's session or child): a sandboxed one gets its checks a minimal environment. */
    agent?: ModeCheckAgent;
    /** The tests as the work found them: the contract's protected-tests check compares the tree with them. */
    baseTests?: TestSnapshot | null;
  }): Promise<EvidenceBundle> {
    const contract = normalizeContract(args.contract);
    if (!contract) {
      const problems = contractProblems(args.contract).filter((p) => !p.endsWith('(optional, dropped)'));
      throw new Error(`verifyRun refused the contract: ${problems.join('; ') || 'no recognised checks'}`);
    }
    const runId = args.label || `verify-${Date.now().toString(36)}`;
    // The bundle goes under the run store, keyed by the label. A label naming a
    // workflow run would plant this evidence in that run's directory.
    if (runExists(runId)) {
      throw new Error(`verify_run label '${runId}' names an existing workflow run; choose another label`);
    }
    const dir = kernelRunDir(runId);
    const evidenceId = nextEvidenceId(dir, 'verify');
    // The contract's own `checkEnv`, else minimal when the agent that did the work, where the caller
    // names it, ran sandboxed; with no record of who did it, the server's environment.
    const { name: agentName, ...agent } = args.agent ?? { name: '' };
    const checkEnv = chooseCheckEnv(
      contract,
      args.agent ? { nodes: [{ kind: 'agent', id: agentName, ...agent }] } : undefined,
    );
    const { results, rounds } = await runContract(contract, {
      cwd: args.cwd,
      artifactDir: evidenceDir(dir, evidenceId),
      baseSha: args.baseSha,
      ...(args.baseTests !== undefined ? { baseTests: args.baseTests } : {}),
      ...(checkEnv.env ? { env: checkEnv.env } : {}),
      logger: this.logger,
    });
    return writeEvidence({
      runDir: dir,
      runId,
      node: 'run',
      evidenceId,
      cwd: args.cwd,
      baseSha: args.baseSha,
      contractId: contract.id,
      contractHash: contractFingerprint(contract),
      results,
      rounds,
      checkEnv: { mode: checkEnv.mode, reason: checkEnv.reason, passEnv: checkEnv.passEnv },
      logger: this.logger,
    });
  }

  async stopSession(name: string, opts: { keepPersisted?: boolean } = {}): Promise<void> {
    if (!this.sessions.has(name)) {
      const stopStart = this._startStops.get(name);
      // The start fails with the stop; a conversation it was taking up stays resumable.
      if (stopStart) {
        stopStart();
        await this._pendingSessions.get(name)?.catch(() => undefined);
        return;
      }
    }
    const managed = this._getSession(name);
    if (managed.stopping) {
      if (!opts.keepPersisted) managed.stopping.keepPersisted = false;
      return managed.stopping.done;
    }
    const stopping = { done: Promise.resolve(), keepPersisted: !!opts.keepPersisted };
    managed.stopping = stopping;
    // An orchestrated send hands out no further task while the rest of the session stops.
    if (managed.orchestration) managed.orchestration.aborted = true;
    stopping.done = this._stopManaged(name, managed, stopping);
    try {
      await stopping.done;
    } catch (err) {
      managed.stopping = undefined;
      throw err;
    }
  }

  private async _stopManaged(name: string, managed: ManagedSession, opts: { keepPersisted: boolean }): Promise<void> {
    // A coordinator's swarm: ended by a stop, or put to sleep by one that keeps the session resumable.
    const swarm = this._swarms.get(name);
    if (swarm) {
      this._swarms.delete(name);
      await swarm
        .detach(opts.keepPersisted)
        .catch((err: Error) =>
          this.logger.warn(`[SessionManager] ${name}: its swarm did not stop cleanly: ${err.message}`),
        );
    }
    // A mode running off it stops with it: a workflow run is cancelled (a mode's child is one of its delegates).
    // Its send ends here, before the session does, and for this reason.
    if (managed.modeInterrupt) managed.halted ??= stoppedReason(name);
    await managed.modeInterrupt?.().catch(() => undefined);
    // So do the runs started for it (a mode, a delegated job); their ends tell it nothing now. A
    // delegated run still starting, not linked to it yet, is cancelled once it has started.
    for (const job of managed.delegateRuns?.values() ?? []) {
      job.task.quiet = true;
      if (!job.task.done) await job.cancel?.().catch(() => undefined);
    }
    for (const runId of this._runningRuns(name, managed)) this.kernel.cancel(runId);
    // The sessions its agent delegated to stop with it, their own children first.
    for (const child of this._delegatesOf(name)) {
      const task = this.sessions.get(child)?.delegateTask;
      if (task) task.quiet = true;
      await this.stopSession(child).catch((err: Error) =>
        this.logger.warn(`[SessionManager] ${name}: its delegate ${child} did not stop cleanly: ${err.message}`),
      );
    }
    this._retireWorker(name, managed);
    this._delegation?.revoke(name);
    // An orchestrated session's executors stop with it: its executor, and those beside it on other engines.
    const executors = [...this.sessions].filter(([, m]) => m.config.executorOf === name).map(([child]) => child);
    for (const executor of managed.config.executor ? executors : []) {
      await this.stopSession(executor, { keepPersisted: opts.keepPersisted }).catch((err: Error) =>
        this.logger.warn(`[SessionManager] ${name}: its executor ${executor} did not stop cleanly: ${err.message}`),
      );
    }
    // A turn still running ends with it: that is why it failed, not what the engine printed as its process ended.
    managed.halted ??= stoppedReason(name);
    managed.session.stop();
    // What follows is by name: not when another session has it by now.
    if (this.sessions.has(name) && this.sessions.get(name) !== managed) return;
    // The next engine a failover was starting for it.
    this._startStops.get(name)?.();
    // Off the session forum. Its unread mail was for this conversation: a stop that ends it ends
    // the mail too, so a later session that takes the name does not receive it; a stop that keeps
    // the session resumable leaves the mail waiting for it.
    this._messaging.leave(name, { expire: !opts.keepPersisted });
    this._removeSession(name);
    // Remove PID tracking
    this._forgetPid(name);
    this._savePids();
    if (!opts.keepPersisted) {
      // Explicit stop = user intent to end session — remove from disk too.
      // Callers that want the session resumable (autoloop terminate that
      // should still allow /autoloop/<id>/resume to reattach the Planner's
      // Claude conversation) pass keepPersisted: true.
      // A send still ending would save it again.
      managed.skipPersistence = true;
      this._forgetPersisted(name);
      this._savePersisted();
    }
  }

  hasSession(name: string): boolean {
    return this.sessions.has(name);
  }

  listSessions(): SessionInfo[] {
    return Array.from(this.sessions.entries()).map(([name, managed]) => this._toSessionInfo(name, managed));
  }

  listPersistedSessions(): PersistedSession[] {
    this._refreshPersisted();
    return Array.from(this.persistedSessions.values());
  }

  getStatus(name: string): SessionInfo & { stats: ReturnType<ISession['getStats']>; engineTurns?: EngineTurn[] } {
    const managed = this._getSession(name);
    const workspace = managed.workspace ? this._workspaceLocks.status(managed.workspace, name) : undefined;
    return {
      ...this._toSessionInfo(name, managed),
      stats: withRetired(managed.session.getStats(), this._retiredOf(managed)),
      ...(managed.engineTurns?.length ? { engineTurns: managed.engineTurns.map((t) => ({ ...t })) } : {}),
      ...(workspace
        ? {
            workspace: {
              path: workspace.workspace,
              holders: workspace.holders,
              waiting: workspace.waiting,
              ...(workspace.waitingSince ? { waitingSince: workspace.waitingSince } : {}),
            },
          }
        : {}),
    };
  }

  /** `getStatus`, with the engine's context breakdown when it gives one (`coding_session_status`). */
  async getStatusDetailed(
    name: string,
  ): Promise<ReturnType<SessionManager['getStatus']> & { contextBreakdown?: ContextBreakdown }> {
    const status = this.getStatus(name);
    try {
      const contextBreakdown = await this.contextBreakdown(name);
      return contextBreakdown ? { ...status, contextBreakdown } : status;
    } catch (err) {
      this.logger.warn(`[SessionManager] ${name}: no context breakdown: ${(err as Error).message}`);
      return status;
    }
  }

  // ─── Session Operations ────────────────────────────────────────────────

  async grepSession(
    name: string,
    pattern: string,
    limit = DEFAULT_HISTORY_LIMIT,
  ): Promise<Array<{ time: string; type: string; content: string }>> {
    const managed = this._getSession(name);
    const history = managed.session.getHistory(GREP_HISTORY_FETCH);
    const regex = compileSafeRegex(pattern, { ignoreCase: true });
    return history
      .filter((ev) => regex.test(JSON.stringify(ev)))
      .slice(0, limit)
      .map((ev) => ({
        time: ev.time,
        type: ev.type,
        content: JSON.stringify(ev.event),
      }));
  }

  /**
   * Stop the turn a session is running, whatever runs it (see `interruptRunning`). The session stays: its
   * conversation carries on with the next send.
   */
  async interruptSession(name: string, reason?: string): Promise<{ interrupted: boolean }> {
    const managed = this._getSession(name);
    managed.interrupts = (managed.interrupts ?? 0) + 1;
    managed.halted = reason ?? interruptedReason(name);
    // A coordinator's swarm stops its members' turns and starts none until the user sends again.
    await this._swarms.get(name)?.interrupted();
    // A task a delegate is running for this session stops too: the agent that asked for it is stopped.
    for (const child of this._delegatesOf(name)) {
      const task = this.sessions.get(child)?.delegateTask;
      if (task && !task.done) {
        task.quiet = true;
        await this.interruptSession(child).catch(() => undefined);
      }
    }
    // So does a run its agent delegated, and any other run started for it.
    for (const job of managed.delegateRuns?.values() ?? []) {
      if (job.task.done) continue;
      job.task.quiet = true;
      await job.cancel?.().catch(() => undefined);
    }
    for (const runId of this._runningRuns(name, managed)) this.kernel.cancel(runId);
    // A mode running off the session (a child on another engine, a workflow run) stops with it.
    if (managed.modeInterrupt) {
      await managed.modeInterrupt(reason).catch(() => undefined);
      return { interrupted: true };
    }
    // A turn still waiting for its workspace is called off before it starts.
    if (
      this._workspaceLocks.cancelWaits(
        name,
        reason ?? `Session '${name}' was interrupted while its turn waited for the workspace`,
      )
    ) {
      return { interrupted: true };
    }
    // An orchestrated send stops after the step it is on: the executor's task, or the planner's turn.
    const running = managed.orchestration;
    if (running) {
      running.aborted = true;
      const executor = this.sessions.get(running.executor ?? executorSessionName(name));
      if (running.stage === 'executor' && executor) {
        return interruptRunning(executor.session, executor.config.engine ?? 'claude');
      }
    }
    return interruptRunning(managed.session, managed.config.engine ?? 'claude');
  }

  /**
   * Compact the session's conversation, after any send in flight. Waits for an
   * engine that compacts in the background (`compactDetailed`). Throws on an
   * engine that cannot compact.
   */
  async compactSession(name: string, summary?: string): Promise<CompactOutcome> {
    const managed = this._getSession(name);
    return this._withSendChain(name, managed, async () => {
      // A compaction runs a turn on most engines: only under the spend cap.
      this._checkBudgets(name, managed);
      const outcome = await this._compact(name, managed, summary);
      // Compaction is not a turn: what it spent goes in no row.
      managed.ledgerMark = this._statsSnapshot(managed);
      return outcome;
    });
  }

  private async _compact(name: string, managed: ManagedSession, summary?: string): Promise<CompactOutcome> {
    const session = managed.session;
    if (session.compactDetailed) return session.compactDetailed(summary);
    if (session.newConversation) return this._compactByNewConversation(name, managed, summary);
    const result = await session.compact(summary);
    if ('event' in result && (result.event as Record<string, unknown> | undefined)?.compacted === false) {
      const engine = this._engineOf(managed);
      const custom = engine === 'custom' ? resolveCustomEngine(managed.config.customEngine) : undefined;
      // Nothing grows on an engine that starts every send without the conversation before it.
      if (!engineHasNativeConversation(engine, custom)) {
        return {
          ok: true,
          trigger: 'fallback',
          note: `nothing to compact: ${engine} starts every send without the conversation before it`,
        };
      }
      throw new CapabilityUnsupportedError(
        `compaction is not supported on ${engine} (session '${name}'): ${result.text}`,
      );
    }
    return { ok: true, trigger: 'manual' };
  }

  /**
   * Compaction on an engine that cannot compact: a turn writes a summary of the
   * conversation, the session leaves that conversation (`newConversation`), and
   * the next send starts a new one seeded with the summary. The summary turn has
   * a ledger row (`nodeKind: 'compaction'`). A failed summary turn leaves the
   * conversation as it was.
   */
  private async _compactByNewConversation(
    name: string,
    managed: ManagedSession,
    instructions?: string,
  ): Promise<CompactOutcome> {
    const session = managed.session;
    const engine = this._engineOf(managed);
    if (managed.pendingHandoff) {
      return { ok: true, trigger: 'fallback', note: 'nothing to compact: the conversation it carries is not sent yet' };
    }
    if (!managed.transcript?.entries.length) {
      return { ok: true, trigger: 'fallback', note: 'nothing to compact: no turn yet' };
    }
    // The summary is a turn: it runs only under the spend cap.
    this._checkBudgets(name, managed);
    const pre = await session.contextBreakdown?.().catch(() => undefined);
    const before = this._statsSnapshot(managed);
    const startedAt = Date.now();
    let summary = '';
    let error: string | undefined;
    try {
      const r = await session.send(compactionSummaryPrompt(instructions), {
        waitForComplete: true,
        timeout: AUX_TIMEOUT_MS,
      });
      const turn = 'text' in r ? r : undefined;
      const e = turn?.event as Record<string, unknown> | undefined;
      summary = turn?.text.trim() ?? '';
      if (e?.is_error || e?.stop_reason === 'process_exit') error = summary || 'the summary turn failed';
      else if (!summary) error = 'the summary turn returned no text';
    } catch (err) {
      error = (err as Error).message;
    } finally {
      this._recordRunTurn(name, managed, before, startedAt, error, managed.config.ownerRunId, {
        nodeKind: 'compaction',
      });
    }
    if (error) {
      return {
        ok: false,
        trigger: 'fallback',
        note: `the summary turn failed, the conversation is unchanged: ${error}`,
      };
    }
    await session.newConversation!();
    managed.pendingHandoff = compactionSeed(summary);
    const summaryTokens = Math.max(0, this._statsSnapshot(managed).tokensOut - before.tokensOut);
    return {
      ok: true,
      trigger: 'fallback',
      ...(pre?.totalTokens ? { preTokens: pre.totalTokens } : {}),
      ...(summaryTokens > 0 ? { summaryTokens } : {}),
      note: `summarized in a turn; the next send starts a new ${engine} conversation seeded with the summary`,
    };
  }

  /** Record an effort for the session's next turns, without asking the engine (see `switchEffort`). */
  setEffort(name: string, level: EffortLevel): void {
    const managed = this._getSession(name);
    managed.session.setEffort(level);
    this._keepEffort(managed, level);
  }

  /** The effort is the session's on whatever engine it runs, those it may come back to included. */
  private _keepEffort(managed: ManagedSession, level: EffortLevel): void {
    managed.config.effort = level;
    for (const config of managed.failover?.configs.values() ?? []) config.effort = level;
  }

  /**
   * Switch the session's effort: in place when the engine can (`live: true`),
   * else from its next turn on.
   */
  async switchEffort(name: string, level: EffortLevel): Promise<{ effort: EffortLevel; live: boolean }> {
    const managed = this._getSession(name);
    if (!EFFORT_LEVELS.includes(level)) {
      throw new Error(`effort must be one of ${EFFORT_LEVELS.join(', ')}, not '${String(level)}'`);
    }
    const live = managed.session.setEffortLive ? await managed.session.setEffortLive(level) : false;
    managed.session.setEffort(level);
    this._keepEffort(managed, level);
    return { effort: level, live };
  }

  // ─── Engine commands, quota, asides, rewinds ───────────────────────────

  private _engineOf(managed: ManagedSession): EngineType {
    return (managed.config.engine || 'claude') as EngineType;
  }

  /**
   * Work checked against the engine the session ran on when it was asked for, and that waited for the
   * send chain since: refused when a send it waited behind replaced that engine (a usage limit, a crash).
   */
  private _refuseReplaced(name: string, managed: ManagedSession, session: ISession): void {
    if (managed.session === session) return;
    throw new Error(
      `the engine of session '${name}' was replaced while this waited (it now runs on ${this._engineOf(managed)}); ask again`,
    );
  }

  private _unsupported(name: string, managed: ManagedSession, what: string): CapabilityUnsupportedError {
    return new CapabilityUnsupportedError(`${what} is not supported on ${this._engineOf(managed)} (session '${name}')`);
  }

  /** The commands the session's engine can run (`session_command list`). */
  async listSessionCommands(name: string): Promise<EngineCommand[]> {
    const managed = this._getSession(name);
    if (!managed.session.listCommands) throw this._unsupported(name, managed, 'listing engine commands');
    return managed.session.listCommands();
  }

  /**
   * Run an engine command on the session (`session_command run`): through the
   * session's `runCommand`, or, on an engine whose messages take commands
   * (`commandStyle: 'text'`), as the message `/<command> <args>`. A command the
   * engine lists as needing a person is refused. A command that starts a turn
   * waits for the send in flight and has a ledger row; an info command the
   * engine lists as answering without a turn runs at once.
   */
  async runSessionCommand(
    name: string,
    command: string,
    args?: string,
    opts: { timeout?: number; parentRunId?: string } = {},
  ): Promise<CommandOutcome> {
    const managed = this._getSession(name);
    const cmd = commandName(command);
    // Before the listing is read: it, and what runs the command, are the engine process's.
    if (!managed.session.isReady) {
      await this._withSendChain(name, managed, () => this._reviveEngine(name, managed));
    }
    const session = managed.session;
    if (!session.runCommand && session.commandStyle !== 'text') {
      throw this._unsupported(name, managed, 'running engine commands');
    }
    const listed = await this._listedCommands(name, managed);
    const entry = listedCommand(listed, cmd);
    if (entry?.needsHuman) {
      throw new Error(`/${cmd} needs a person on ${this._engineOf(managed)} and cannot run headless`);
    }
    // A command that starts long work (agy /teamwork, a Codex review) has a default of its own. With
    // none, the engine's runCommand picks one for what the command is (a Claude control request 15 s,
    // a Codex info call AUX_TIMEOUT_MS, a turn TURN_TIMEOUT_MS); a command sent as a message is a turn.
    const timeout = opts.timeout || (await this._commandTimeout(name, managed, cmd, listed ?? []));
    const argText = args?.trim() || undefined;
    const runCommand = session.runCommand?.bind(session);
    if (!runCommand) {
      // Sent as `/name`, a name the engine has no command for reaches the model
      // as a message: a paid turn that answers about the text.
      if (listed?.length && !entry) {
        throw new Error(
          `there is no command /${cmd} on ${this._engineOf(managed)} (session '${name}'): session_command list ` +
            'shows what there is, and session_send sends the text to the model as a message',
        );
      }
      const result = await this._sendTurn(name, `/${cmd}${argText ? ` ${argText}` : ''}`, {
        timeout: timeout || TURN_TIMEOUT_MS,
        parentRunId: opts.parentRunId,
      });
      return {
        name: cmd,
        ok: !result.error,
        text: result.output,
        startedTurn: !result.localCommand,
        ...(result.error ? { error: result.error } : {}),
      };
    }
    // Counted like a send when it holds the chain; one that runs beside a send
    // counts from the mark, as a turn the engine started would, so the two rows
    // never count the same usage. A command that may start a turn runs as a send
    // does: under the spend cap, holding the workspace when the session writes.
    const run = async (held: boolean): Promise<CommandOutcome> => {
      let hold: WorkspaceHold | undefined;
      let watch: LiveBudgetWatch | undefined;
      if (held) {
        this._refuseReplaced(name, managed, session);
        this._checkBudgets(name, managed);
        hold = await this._holdWorkspace(name, managed, 'turn', turnWritesWorkspace(managed.config));
        // Measured while it runs, and stopped past a cap, as a send's turn is.
        watch = this._watchTurnBudget(name, managed);
      }
      try {
        return await runHeld(held, watch);
      } catch (err) {
        // Stopped at a spend cap: the command ends with that, whatever the engine made of the stop.
        throw watch?.tripped ?? err;
      } finally {
        watch?.stop();
        // So is the background work its turn left running (a grok `/deep-research` run), as a send's.
        if (watch?.tripped) this._stopBackgroundWork(name, managed);
        if (hold) this._releaseWhenIdle(managed, hold);
      }
    };
    const runHeld = async (held: boolean, watch?: LiveBudgetWatch): Promise<CommandOutcome> => {
      const before = this._statsSnapshot(managed);
      if (held) {
        managed.ledgerMark = before;
        managed.halted = undefined;
      }
      const startedAt = Date.now();
      let outcome: CommandOutcome;
      try {
        outcome = await runInLineage(this._lineage(name), () =>
          runWithSessionEnv(managed.memberEnv, () => runCommand(cmd, argText, timeout ? { timeout } : {})),
        );
      } catch (err) {
        // A turn stopped at a spend cap has its row whatever the engine made of the stop, as a send's does.
        if (watch?.tripped) {
          this._recordRunTurn(
            name,
            managed,
            managed.ledgerMark ?? before,
            startedAt,
            watch.tripped.message,
            opts.parentRunId,
            { limited: 'budget' },
          );
        }
        throw err;
      }
      // Stopped at a spend cap: the partial reply stays, the cap is the error, on the ledger row too.
      if (watch?.tripped) Object.assign(outcome, { ok: false, error: watch.tripped.message, budgetLimited: true });
      // Stopped by the runtime: its reason, as a turn's.
      else if (!outcome.ok && held && managed.halted) outcome.error = managed.halted;
      if (outcome.startedTurn) {
        this._recordRunTurn(
          name,
          managed,
          managed.ledgerMark ?? before,
          startedAt,
          outcome.ok ? undefined : outcome.error || `/${cmd} failed`,
          opts.parentRunId,
          watch?.tripped ? { limited: 'budget' } : {},
        );
      } else if (held) managed.ledgerMark = this._statsSnapshot(managed);
      return outcome;
    };
    managed.lastActivity = Date.now();
    return entry && !entry.startsTurn ? run(false) : this._withSendChain(name, managed, () => run(true));
  }

  /** Answer a question from the session's context without adding it to the conversation. */
  async askAside(name: string, question: string, opts: { timeout?: number } = {}): Promise<AsideOutcome> {
    const managed = this._getSession(name);
    if (typeof question !== 'string' || !question.trim()) throw new Error('question must not be empty');
    managed.lastActivity = Date.now();
    const timeout = opts.timeout || AUX_TIMEOUT_MS;
    if (managed.session.askAside) {
      // The engine's own side question is a turn of its: it runs only under the spend cap.
      this._checkBudgets(name, managed);
      return this._askEngineAside(name, managed, question, timeout);
    }
    // clawo's own way needs a read-only session of the same engine, which not every agent can be asked for.
    const unavailable = managed.session.asideUnavailable;
    if (unavailable) throw new CapabilityUnsupportedError(unavailable);
    return this._askAsideOnThrowaway(name, managed, question, timeout);
  }

  /**
   * A side question the engine answers itself, with a ledger row (`nodeKind: 'aside'`) for what it
   * spent, answered or not. A turn may be running: the ledger's mark moves by the aside's spend only,
   * so the turn's row counts the rest. An engine that reports the spend with a later turn's (Claude
   * Code) gets no row: that turn's has it.
   */
  private async _askEngineAside(
    name: string,
    managed: ManagedSession,
    question: string,
    timeout: number,
  ): Promise<AsideOutcome> {
    const startedAt = Date.now();
    const session = managed.session;
    let spend: AsideSpend | undefined;
    let error: string | undefined;
    try {
      return await session.askAside!(question, {
        timeout,
        onSpend: (s) => {
          spend = s;
          const mark = managed.ledgerMark;
          if (mark && managed.session === session) {
            managed.ledgerMark = {
              ...mark,
              tokensIn: mark.tokensIn + s.tokensIn,
              tokensOut: mark.tokensOut + s.tokensOut,
              cachedTokens: mark.cachedTokens + s.cachedTokens,
              costUsd: mark.costUsd + s.costUsd,
            };
          }
        },
      });
    } catch (err) {
      error = (err as Error).message;
      throw err;
    } finally {
      if (spend) this._recordAside(name, managed, session, spend, startedAt, error);
    }
  }

  /**
   * A side question on an engine with no way to answer one aside: a throwaway
   * session of the same engine and model in the same directory, read-only
   * (`asideSessionConfig`), takes the session's conversation record and the
   * question in one message and is stopped after. The session's own
   * conversation is not touched. What it spends counts toward the session's
   * `maxBudgetUsd` and `costUsd`, in a ledger row of the session's (`nodeKind: 'aside'`).
   */
  private async _askAsideOnThrowaway(
    name: string,
    managed: ManagedSession,
    question: string,
    timeout: number,
  ): Promise<AsideOutcome> {
    const engine = this._engineOf(managed);
    this._checkBudgets(name, managed);
    const side = this._createSession(engine, { ...asideSessionConfig(managed.config, engine), name: `${name}-aside` });
    side.on(SESSION_EVENT.LOG, (...args: unknown[]) => this.logger.info(`[Session:${name}-aside]`, ...clipLog(args)));
    const startedAt = Date.now();
    let text = '';
    let error: string | undefined;
    try {
      await side.start();
      const message = asideMessage(question, managed.transcript, {
        engine,
        model: managed.config.resolvedModel || managed.config.model,
        cwd: managed.cwd,
      });
      const r = await side.send(message, { waitForComplete: true, timeout });
      const turn = 'text' in r ? r : undefined;
      const e = turn?.event as Record<string, unknown> | undefined;
      text = turn?.text.trim() ?? '';
      if (e?.is_error || e?.stop_reason === 'process_exit') {
        // The event names the failure where the text is a partial answer.
        error = String(e.result || text || 'the turn failed');
      } else if (!text) error = 'the answer was empty';
    } catch (err) {
      error = (err as Error).message;
    } finally {
      this._recordAside(name, managed, side, undefined, startedAt, error);
      side.stop();
    }
    if (error) throw new Error(`the side question, on a read-only ${engine} session of its own, failed: ${error}`);
    return { text };
  }

  /**
   * The ledger row of a side question, answered by `answeredBy`: the session's own engine, `spend` of
   * its totals, or a session of its own (`_askAsideOnThrowaway`), whose spend is added to the session's.
   */
  private _recordAside(
    name: string,
    managed: ManagedSession,
    answeredBy: ISession,
    spend: AsideSpend | undefined,
    startedAt: number,
    error: string | undefined,
  ): void {
    try {
      const st = answeredBy.getStats();
      const cost = answeredBy.getCost();
      const costUsd = spend ? spend.costUsd : Number.isFinite(cost.totalUsd) ? cost.totalUsd : 0;
      if (!spend) managed.sideSpendUsd = (managed.sideSpendUsd ?? 0) + costUsd;
      // 'default' is getCost()'s placeholder for a model nobody named.
      const reported = cost.model && cost.model !== 'default' ? cost.model : undefined;
      const model = reported || managed.config.resolvedModel || managed.config.model;
      const engineVersion = managed.versionRead?.value;
      const used = spend ?? st;
      const row: RunLedgerRow = {
        ts: new Date().toISOString(),
        session: name,
        engine: this._engineOf(managed),
        cwd: managed.cwd,
        turn: (managed.ledgerTurns = (managed.ledgerTurns ?? 0) + 1),
        tokensIn: used.tokensIn || 0,
        tokensOut: used.tokensOut || 0,
        cachedTokens: used.cachedTokens || 0,
        costUsd: Math.round(costUsd * 10000) / 10000,
        tokensEstimated: st.tokensEstimated === true,
        durationMs: Date.now() - startedAt,
        // An engine answers a side question of its own without tools.
        toolCalls: spend ? 0 : st.toolCalls || 0,
        toolErrors: spend ? 0 : st.toolErrors || 0,
        ok: !error && (!!spend || (st.turnsSucceeded || 0) > 0),
        nodeKind: 'aside',
        ...(model ? { model } : {}),
        ...(engineVersion ? { engineVersion } : {}),
        ...(error ? { error: error.slice(0, 500) } : {}),
        ...(managed.config.ownerRunId ? { parent: managed.config.ownerRunId } : {}),
      };
      appendRunRow(row, this.logger);
      if (isBudgetExceeded(this._spentUsd(managed), managed.config.maxBudgetUsd)) managed.budgetExhausted = true;
    } catch (err) {
      this.logger.warn(`[SessionManager] ${name}: could not record a side question: ${(err as Error).message}`);
    }
  }

  /**
   * Rewind the session's conversation by `turns` turns, or to `messageId`, after
   * any send in flight; `files: true` restores the files those turns changed,
   * where the engine can. On `codex-app` it is `thread/revert` (as
   * `codex_rollback`), which keeps the files.
   */
  async rewindSession(name: string, target: RewindTarget): Promise<RewindOutcome> {
    const managed = this._getSession(name);
    const turns = target.turns;
    const byTurns = turns !== undefined;
    const byMessage = target.messageId !== undefined;
    if (byTurns === byMessage) throw new Error('rewind takes turns or messageId, one of the two');
    if (byTurns && !(Number.isInteger(turns) && (turns as number) >= 1)) {
      throw new Error('turns must be a whole number of at least 1');
    }
    if (byMessage && (typeof target.messageId !== 'string' || !target.messageId.trim())) {
      throw new Error('messageId must not be empty');
    }
    // Restoring overwrites files, and tool arguments arrive unchecked: the string "false" is not a yes.
    if (target.files != null && typeof target.files !== 'boolean') throw new Error('`files` must be true or false');
    const session = managed.session;
    const codexApp = session as Partial<CodexAppSession>;
    const codexRollback = typeof codexApp.interrupt === 'function' && typeof codexApp.rollback === 'function';
    if (!session.rewind && !codexRollback) throw this._unsupported(name, managed, 'rewind');
    if (!session.rewind) {
      if (byMessage) throw new Error(`codex-app rewinds by turns, not to a message (session '${name}')`);
      if (target.files) {
        throw new Error(`restoring files on rewind is not supported on codex-app (session '${name}'); omit files`);
      }
    }
    return this._withSendChain(name, managed, async () => {
      this._refuseReplaced(name, managed, session);
      // Restoring files writes them: it takes the workspace's turn as a writing turn does.
      const hold = await this._holdWorkspace(name, managed, 'rewind', !!target.files);
      let outcome: RewindOutcome;
      try {
        if (session.rewind) outcome = await session.rewind(target);
        else {
          await codexApp.rollback!(turns as number);
          outcome = { ok: true, turnsRemoved: turns, filesRestored: false };
        }
      } finally {
        hold?.release();
      }
      const removed = outcome.turnsRemoved ?? (outcome.ok ? turns : undefined);
      if (outcome.ok && removed && managed.transcript) dropLastTurns(managed.transcript, removed);
      return outcome;
    });
  }

  /** The session's context as its engine breaks it down; undefined when the engine gives none. */
  async contextBreakdown(name: string): Promise<ContextBreakdown | undefined> {
    const managed = this._getSession(name);
    return managed.session.contextBreakdown ? managed.session.contextBreakdown() : undefined;
  }

  /**
   * What `engine` (every engine when none is named, `gemini` only by name) or the
   * session `name` can do, and how (`engine-capabilities.ts`). An engine is read
   * from a session its wrapper constructs and never starts, at the version of its
   * installed CLI; a session is read live.
   */
  async engineCapabilities(opts: { engine?: EngineType; name?: string } = {}): Promise<EngineCapabilities[]> {
    if (opts.name !== undefined) {
      const managed = this._getSession(opts.name);
      const engine = this._engineOf(managed);
      const view = this._modeHost.session(opts.name);
      return [
        describeCapabilities(managed.session, {
          engine,
          customEngine: engine === 'custom' ? resolveCustomEngine(managed.config.customEngine) : undefined,
          // An ACP agent takes images only when it declared image prompts.
          images:
            engine === 'acp'
              ? (managed.session as { takesImages?: boolean }).takesImages === true
              : IMAGE_ENGINES.has(engine),
          source: 'session',
          session: opts.name,
          version: await managed.versionRead?.promise,
          // As a send routes them: the session's denied tools, its spend cap and its ultracode setting count.
          modes: {
            target: view.target,
            readOnly: view.readOnly,
            ...(view.allowedEngines ? { allowedEngines: view.allowedEngines } : {}),
            ...(modeSessionFacts(view).deniesTools ? { deniesTools: true } : {}),
            ...(modeSessionFacts(view).capped ? { capped: true } : {}),
            ...(modeSessionFacts(view).ownWorktree ? { ownWorktree: true } : {}),
            ultracode: view.config.ultracode === true,
          },
          delegationChannels: channelsOf(engine, managed.config),
        }),
      ];
    }
    return probeEngineCapabilities(opts.engine, {
      createSession: (engine, config) => this._createSession(engine, config),
      permissionMode: this.pluginConfig.defaultPermissionMode,
      images: (engine) => IMAGE_ENGINES.has(engine),
    });
  }

  /** The quota of the account the session's engine runs under. Throws on an engine with no quota reader. */
  async sessionQuota(name: string): Promise<EngineQuota | undefined> {
    const managed = this._getSession(name);
    return readEngineQuota(this._engineOf(managed), { session: managed.session, cwd: managed.cwd });
  }

  /**
   * The quota of `engine`, or of every engine with a reader. A reader is given
   * the engine's most recently active session, when there is one. A reader that
   * fails or has nothing to read is listed in `unavailable` with why.
   */
  async engineQuota(engine?: EngineType): Promise<{
    quotas: EngineQuota[];
    unavailable: Array<{ engine: EngineType; reason: string }>;
  }> {
    if (engine !== undefined && !ENGINE_TYPES.includes(engine)) throw new Error(`unknown engine '${String(engine)}'`);
    // One engine named, and it has no reader: say so, rather than an empty answer.
    if (engine !== undefined && !quotaEngines().includes(engine)) {
      throw new Error(`quota is not supported on ${engine}: it has no quota reader`);
    }
    const engines = engine ? [engine] : quotaEngines();
    const readings = await Promise.all(
      engines.map(async (e): Promise<EngineQuota | { engine: EngineType; reason: string }> => {
        const live = [...this.sessions.values()]
          .filter((m) => this._engineOf(m) === e)
          .sort((a, b) => b.lastActivity - a.lastActivity)[0];
        try {
          const quota = await readEngineQuota(e, { session: live?.session, cwd: live?.cwd });
          return quota ?? { engine: e, reason: 'nothing to read now' };
        } catch (err) {
          return { engine: e, reason: (err as Error).message };
        }
      }),
    );
    return {
      quotas: readings.filter((r): r is EngineQuota => 'windows' in r),
      unavailable: readings.filter((r): r is { engine: EngineType; reason: string } => 'reason' in r),
    };
  }

  /**
   * Switch model for a session.
   * Updates in-memory config only (takes effect on next restart/resume).
   * For immediate effect, call restartWithConfig() explicitly.
   */
  setModel(name: string, model: string): void {
    const managed = this._getSession(name);
    const resolved = this._resolveModel(model, managed.config.modelOverrides, managed.config.engine);
    managed.config.model = model;
    managed.config.resolvedModel = resolved;
  }

  /**
   * Switch model immediately by restarting the session with --resume.
   * Conversation history is preserved via the claude session ID.
   *
   * Guards:
   * - Rejects if session is currently processing a message (busy guard)
   * - Validates model string against known aliases before restarting
   * - Rolls back to old session if startSession fails
   */
  async switchModel(name: string, model: string): Promise<SessionInfo & { live: boolean }> {
    const managed = this._getSession(name);

    // Busy guard — don't restart mid-message
    if (managed.session.isBusy) {
      throw new Error(
        `Session '${name}' is currently processing a message. Wait for it to finish before switching model.`,
      );
    }

    // Validate against the registry, not against a frozen prefix list. The list
    // was ['claude-','gemini-','gpt-','anthropic/','google/','openai/'] and the
    // registry has since grown grok-4.6, composer-*, o3, o4-mini and
    // codex-mini-latest — every one of which `_createSession` can dispatch and
    // this guard rejected. A provider-qualified string stays accepted because
    // the error message below offers it.
    // An ACP agent's models are the ones it lists, by its own names: no registry aliases, and it refuses the rest.
    const acpAgent = managed.config.engine === 'acp';
    const resolvedModel = acpAgent
      ? (managed.config.modelOverrides?.[model] ?? model)
      : this._resolveModel(model, managed.config.modelOverrides, managed.config.engine);
    // agy and Cursor name their models their own way (an effort suffix, orchestrators, other vendors' models
    // they serve), mostly not in the registry: `agy models` / `cursor-agent models` know them, and the engine
    // refuses at the next turn a name it doesn't
    const ownNames = acpAgent || managed.config.engine === 'agy' || managed.config.engine === 'cursor';
    const looksValid = ownNames || !!lookupModel(resolvedModel) || resolvedModel.includes('/');
    if (!looksValid) {
      throw new Error(
        `Unknown model '${model}' (resolved: '${resolvedModel}'). Use a known alias (opus, sonnet, haiku, gemini-pro, etc.) or a full provider/model string.`,
      );
    }

    // In place, when the engine can: no restart, nothing reloaded.
    // An alias of Claude Code's own goes to it as named, as at the start of a session.
    const asNamed = (managed.config.engine ?? 'claude') === 'claude' && !managed.config.modelOverrides?.[model];
    if (managed.session.setModelLive && (await managed.session.setModelLive(asNamed ? model : resolvedModel))) {
      managed.config.model = model;
      managed.config.resolvedModel = resolvedModel;
      if (!managed.skipPersistence) this._persistSession(name, managed);
      return { ...this._toSessionInfo(name, managed), live: true };
    }

    // An agy session with no harvested conversation yet has no history to
    // preserve — restart it fresh instead of rejecting the switch.
    const sessionId = this._managedResumeId(managed);
    if (!sessionId && managed.config.engine !== 'agy') {
      throw new Error(`Session '${name}' has no claude session ID — cannot resume after restart`);
    }

    this._refuseRestart(name, managed, 'switching model');
    const oldConfig = { ...managed.config };
    const resume = sessionId ? { resumeSessionId: sessionId } : {};
    try {
      const info = await this._withSendChain(name, managed, () =>
        this._restartEngine(name, managed, { ...oldConfig, name, model, ...resume }, { ...oldConfig, name, ...resume }),
      );
      return { ...info, live: false };
    } catch (err) {
      this.logger.error(`switchModel failed for '${name}':`, err);
      throw new Error(`Failed to switch model for '${name}': ${(err as Error).message}`);
    }
  }

  /**
   * Restarting the engine takes the session's workspace hold and ends the background work running in its
   * process: refused while a send runs or waits, an orchestrated send is between its steps, or such work is pending.
   */
  private _refuseRestart(name: string, managed: ManagedSession, what: string): void {
    if (managed.session.isBusy || managed.sendChain || managed.orchestrateChain) {
      throw new Error(`Session '${name}' has work in progress or waiting. Wait for it to finish before ${what}.`);
    }
    const pending = managed.session.pendingBackground?.() ?? 0;
    if (pending > 0) {
      throw new Error(
        `Session '${name}' has ${pending} piece${pending === 1 ? '' : 's'} of background work running, which restarting ` +
          `its engine would end. Wait for the work to report back before ${what}.`,
      );
    }
  }

  // ─── Claude accounts ─────────────────────────────────────────────────────

  /** The accounts file as last read, keyed by path and mtime so an edit is picked up. */
  private _accounts:
    | { file: string; mtimeMs: number; pool: ClaudeAccountPool | null; brokenMtimeMs?: number }
    | undefined;
  /** Per-account usage, kept across reloads of the accounts file. */
  private readonly _accountState = new Map<string, AccountState>();

  /**
   * The account pool from `claude-accounts.json`, or null without one. While the file cannot be read (an
   * edit half saved), the pool it last held, so a session is not moved off its account; with none, it throws.
   */
  private _accountPool(): ClaudeAccountPool | null {
    const file = claudeAccountsFile();
    let mtimeMs = -1;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      /* no file: no accounts */
    }
    if (this._accounts?.file === file && this._accounts.mtimeMs === mtimeMs) return this._accounts.pool;
    let config: ReturnType<typeof loadClaudeAccounts> | null = null;
    try {
      if (mtimeMs >= 0) config = loadClaudeAccounts(file);
    } catch (err) {
      const last = this._accounts;
      if (last?.file !== file || !last.pool) throw err;
      if (last.brokenMtimeMs !== mtimeMs) {
        last.brokenMtimeMs = mtimeMs;
        this.logger.warn(`[SessionManager] going on with the Claude accounts last read: ${(err as Error).message}`);
      }
      return last.pool;
    }
    const pool = config ? new ClaudeAccountPool(config, Date.now, this._accountState) : null;
    this._accounts = { file, mtimeMs, pool };
    return pool;
  }

  /**
   * The account a starting claude session runs under; its credential is read by the caller.
   *
   * An account means a Claude model reached with the account's own credential,
   * so it does not combine with a `baseUrl`, a non-Claude model (served through
   * the built-in proxy) or `CLAWO_CLAUDE_GATEWAY`. Asking for one there is an
   * error; the file's `default` simply does not apply. A named account the pool
   * already knows is spent starts the session on the next one in the rotation.
   */
  private _pickStartAccount(config: SessionConfig): ClaudeAccount | undefined {
    const explicit = config.claudeAccount;
    let pool: ClaudeAccountPool | null;
    try {
      pool = this._accountPool();
    } catch (err) {
      if (explicit !== undefined) throw err;
      this.logger.warn(`[SessionManager] Claude accounts ignored: ${(err as Error).message}`);
      return undefined;
    }
    const want = explicit ?? pool?.defaultAccount;
    if (want === undefined) return undefined;
    const direct =
      !config.baseUrl && !claudeGatewayMode() && (!config.resolvedModel || isClaudeModel(config.resolvedModel));
    if (!direct) {
      if (explicit === undefined) return undefined;
      throw new Error(
        `claudeAccount '${explicit}' runs a Claude model under the account's own credential; it cannot be combined with baseUrl, a non-Claude model, or CLAWO_CLAUDE_GATEWAY`,
      );
    }
    if (!pool) throw new Error(`Claude account '${want}' requested, but ${claudeAccountsFile()} does not exist`);
    let name = want === 'auto' ? (pool.pick() ?? pool.rotation[0]) : want;
    if (want !== 'auto' && pool.inRotation(name) && !pool.available(name)) name = pool.pick(name) ?? name;
    const account = pool.account(name);
    if (!account) throw new Error(`Unknown Claude account '${name}' (not in ${claudeAccountsFile()})`);
    return account;
  }

  /**
   * The pool, when this session can move between accounts: it runs under an
   * account in the rotation, and its conversation is saved, so another process
   * can resume it. A session started with `noSessionPersistence` keeps no
   * transcript, and moving it would silently drop its history.
   */
  private _rotationPool(managed: ManagedSession): ClaudeAccountPool | null {
    if (!managed.account || !(managed.session instanceof PersistentClaudeSession)) return null;
    if (managed.config.noSessionPersistence) return null;
    let pool: ClaudeAccountPool | null;
    try {
      pool = this._accountPool();
    } catch {
      return null;
    }
    return pool?.inRotation(managed.account) ? pool : null;
  }

  private _rotationSize(): number {
    try {
      return this._accountPool()?.rotation.length ?? 0;
    } catch {
      return 0;
    }
  }

  /** Before a turn: leave an account the pool knows is spent, when another is available. */
  private _rotateBeforeTurn(name: string, managed: ManagedSession): Promise<void> | undefined {
    const pool = this._rotationPool(managed);
    if (!pool || pool.available(managed.account!)) return undefined;
    // The move is a precaution, and would end the background work running in the process: if the
    // account does refuse the turn, `_rotateAfterTurn` moves the session.
    if ((managed.session.pendingBackground?.() ?? 0) > 0) return undefined;
    return (async () => {
      for (let next = pool.pick(managed.account); next; next = pool.pick(managed.account)) {
        if (await this._switchAccount(name, managed, pool, next)) return;
      }
    })();
  }

  /**
   * After a turn: record what it reported about the account's usage, and when
   * the account refused the turn, move the session to the next available account.
   * True when it moved, so the caller sends the turn again.
   */
  private async _rotateAfterTurn(name: string, managed: ManagedSession): Promise<boolean> {
    if (!managed.account || !(managed.session instanceof PersistentClaudeSession)) return false;
    const usage = managed.session.accountUsage;
    if (!usage) return false;
    let pool: ClaudeAccountPool | null;
    try {
      pool = this._accountPool();
    } catch {
      return false;
    }
    pool?.record(managed.account, usage);
    if (!usage.limited) return false;
    const rotation = this._rotationPool(managed);
    if (!rotation) return false;
    for (let next = rotation.pick(managed.account); next; next = rotation.pick(managed.account)) {
      if (await this._switchAccount(name, managed, rotation, next)) return true;
    }
    return false;
  }

  /**
   * After a turn that did not go through `sendMessage` — a goal drives its own
   * turns inside the session — do what `sendMessage` does after a turn: record
   * what it reported about the account's usage and, when the account refused it
   * (the CLI said so), move the session to the next available account in the
   * rotation. True when it moved; the conversation goes on under the new
   * account. False when the account was not spent, the session is not under a
   * rotated account, or every other account is spent.
   */
  async rotateClaudeAccount(name: string): Promise<boolean> {
    const managed = this.sessions.get(name);
    if (!managed) return false;
    return this._rotateAfterTurn(name, managed);
  }

  /**
   * Restart the session's CLI under `next`, resuming the same conversation. An
   * account whose credential cannot be read, or whose process does not start,
   * is set aside for an hour; a failed start puts the session back on the account
   * it had, so a session is never left without a process. Throws `SessionStoppedError`,
   * with no process left running, when the session was stopped meanwhile.
   */
  private async _switchAccount(
    name: string,
    managed: ManagedSession,
    pool: ClaudeAccountPool,
    next: string,
  ): Promise<boolean> {
    const session = managed.session as PersistentClaudeSession;
    const from = managed.account;
    const target = pool.account(next);
    if (!target) return false;
    const refuseStopped = (): void => {
      if (this.sessions.get(name) === managed) return;
      session.stop();
      throw new SessionStoppedError(stoppedReason(name));
    };
    let env: Record<string, string>;
    try {
      env = accountEnv(target, await readAccountSecret(target));
    } catch (err) {
      refuseStopped();
      this.logger.warn(`[SessionManager] ${name}: Claude account '${next}' unusable: ${(err as Error).message}`);
      pool.record(next, { limited: true });
      return false;
    }
    refuseStopped();
    try {
      await session.switchAccount(env);
    } catch (err) {
      // The stop ended the process that was starting: the account is not at fault.
      refuseStopped();
      this.logger.warn(
        `[SessionManager] ${name}: moving to Claude account '${next}' failed: ${(err as Error).message}`,
      );
      pool.record(next, { limited: true });
      const back = from ? pool.account(from) : undefined;
      if (!back) throw err;
      const backEnv = accountEnv(back, await readAccountSecret(back));
      refuseStopped();
      try {
        await session.switchAccount(backEnv);
      } finally {
        refuseStopped();
      }
      this._trackPid(name, session);
      return false;
    }
    refuseStopped();
    managed.account = next;
    this._trackPid(name, session);
    this.logger.info(`[SessionManager] ${name}: Claude account '${from}' -> '${next}'`);
    return true;
  }

  /** Record a session's current process for orphan cleanup, after it was replaced. */
  private _trackPid(name: string, session: ISession): void {
    if (!session.pid) return;
    this._activePids.set(name, session.pid);
    this._pidMarks.set(session.pid, {
      command: processCommand(session.pid) || undefined,
      started: processStarted(session.pid),
    });
    this._savePids();
  }

  // ─── Engine failover ───────────────────────────────────────────────────

  /**
   * The usage or rate limit a turn failed on, when the session has another
   * engine to go to. A turn that came back is read only when it failed (Claude
   * Code answers a refused turn itself, `is_error`); one that threw, by its error.
   */
  private _turnLimit(
    managed: ManagedSession,
    outcome: { result?: unknown; error?: unknown },
    since: number,
  ): UsageLimit | undefined {
    if (!managed.failover || managed.failover.ring.length < 2) return undefined;
    let text: string;
    let event: Record<string, unknown> | undefined;
    if ('error' in outcome) {
      text = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
    } else {
      const r = outcome.result as { text?: unknown; event?: Record<string, unknown> } | undefined;
      event = r?.event;
      if (!event?.is_error) return undefined;
      text = String(event.result || turnLimitError(event, managed.config.maxTurns) || r?.text || '');
    }
    return classifyUsageLimit(this._engineOf(managed), { text, event, session: managed.session, since });
  }

  /**
   * Move a session whose turn hit `limit` to the next engine of its
   * `fallbackEngines`, under the same name: a session on that engine starts in
   * the same directory and takes the place of the engine session that refused
   * the turn — the way `_switchAccount` replaces an account — and the
   * conversation goes with it as the handoff record (`renderHandoff`), in front
   * of the message the caller sends again. The refused turn keeps its own ledger
   * row, on the engine that refused it. An engine that does not start is set
   * aside like one that hit a limit, and the next is tried. Undefined when no
   * engine is left: then the send fails with the last limit.
   */
  private async _failOver(
    name: string,
    managed: ManagedSession,
    limit: UsageLimit,
    ctx: {
      startedAt: number;
      parent?: string;
      dims: { nodeKind?: string; taskKind?: string; model?: string; turnNote?: boolean };
      moves: { tried: Set<number>; records: FailoverRecord[]; tokensIn: number; tokensOut: number; costUsd: number };
      /** The turn carries images: only an engine that takes them can answer it. */
      images: boolean;
      /** The conversation to carry, when it is not the session's record (an orchestrated send in progress). */
      handoff?: Transcript;
    },
  ): Promise<FailoverRecord | undefined> {
    const state = managed.failover;
    if (!state) return undefined;
    const now = Date.now();
    const leaving = state.current;
    ctx.moves.tried.add(leaving);
    setAside(state, leaving, limit, now);
    // The session may have been switched to another model since the ring was made.
    if (managed.config.model) state.ring[leaving] = { ...state.ring[leaving], model: managed.config.model };
    const fromEngine = this._engineOf(managed);
    const fromModel = managed.config.resolvedModel || managed.config.model;
    const conversation = ctx.handoff ?? managed.transcript;
    const carried = conversation?.entries.length
      ? renderHandoff(conversation, { engine: fromEngine, model: fromModel, cwd: managed.cwd }).text
      : undefined;

    for (let next = nextTarget(state, ctx.moves.tried, now); next !== undefined; ) {
      ctx.moves.tried.add(next);
      const target = state.ring[next];
      const label = fallbackLabel(target);
      try {
        if (ctx.images && !IMAGE_ENGINES.has(target.engine)) {
          throw new Error(`the message has images, which ${target.engine} cannot take`);
        }
        const left = state.configs.get(next);
        const config = left ? returnConfig(left, target) : failoverStartConfig(managed.config, target, fromEngine);
        // An orchestrated session's executor runs before its planner moves, so a
        // failed executor start fails this move and not the session.
        if (managed.config.executor) await this._executorSession(name, managed);
        const oldPid = managed.session.pid;
        // The registry entry is the old engine's: its model and resume id must not
        // reach the new one. The new engine's entry replaces it, at once when the old
        // one's conversation is empty, else once the new one has answered a turn.
        const keepEntry =
          managed.entryOfLeft ||
          (this.persistedSessions.has(name) &&
            (!!carried || !!managed.config.resumeSessionId || managed.session.getStats().turnsSucceeded > 0));
        await this._startReservedSession(name, config, () => undefined, {
          managed,
          newConversation: true,
          adopt: (fresh) => {
            const old = managed.session;
            // The refused turn's own row, on the engine that refused it, and its spend in the send's usage.
            const before = managed.ledgerMark ?? this._statsSnapshot(managed);
            const at = this._statsSnapshot(managed);
            ctx.moves.tokensIn += Math.max(0, at.tokensIn - before.tokensIn);
            ctx.moves.tokensOut += Math.max(0, at.tokensOut - before.tokensOut);
            ctx.moves.costUsd += Math.max(0, at.costUsd - before.costUsd);
            this._recordRunTurn(name, managed, before, ctx.startedAt, limit.message, ctx.parent, {
              ...ctx.dims,
              limited: limit.kind,
            });
            let spent = 0;
            try {
              const total = old.getCost()?.totalUsd;
              spent = Number.isFinite(total) ? total : 0;
            } catch {
              // An engine that cannot price its turns has spent nothing we can count.
            }
            retire(state.retired, old.getStats(), spent);
            this._saveAcpTotals(name);
            old.stop();
            managed.session = fresh.session;
            state.configs.set(leaving, managed.config);
            managed.config = fresh.config;
            managed.entryOfLeft = keepEntry;
            managed.claudeSessionId = fresh.claudeSessionId;
            managed.lastActivity = fresh.lastActivity;
            managed.cannotCompact = undefined;
            // The ledger's `engineVersion` is the new engine's.
            if (fresh.versionRead) managed.versionRead = fresh.versionRead;
            else delete managed.versionRead;
            if (fresh.account) managed.account = fresh.account;
            else delete managed.account;
          },
        });
        if (oldPid !== undefined && oldPid !== managed.session.pid) this._pidMarks.delete(oldPid);
        const record: FailoverRecord = {
          from: fallbackLabel(state.ring[leaving]),
          to: label,
          at: new Date().toISOString(),
          reason: limit.message,
          ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}),
        };
        state.current = next;
        pushRecord(state, record);
        // The new engine's entry was saved before `current` moved: save it again now, with
        // the engine the session started on, so a re-sent turn that fails still resumes the ring.
        if (!keepEntry) this._saveMovedEntry(name, managed);
        ctx.moves.records.push(record);
        managed.pendingHandoff = carried;
        this.logger.info(
          `[SessionManager] ${name}: ${record.from} hit a usage limit (${limit.message}); moved to ${label}` +
            `${limit.resetsAt ? `, ${record.from} resets ${limit.resetsAt}` : ''}`,
        );
        if (!managed.config.ownerRunId && !managed.config.executorOf) {
          try {
            this._messaging.note(
              `INFO: ${name} moved from ${record.from} to ${label}`,
              `Session ${name} hit a usage limit on ${record.from} (${limit.message}) and goes on on ${label}, with its conversation carried over.`,
              { kind: 'failover', session: name, from: record.from, to: label },
            );
          } catch (err) {
            this.logger.warn(`[SessionManager] failover of ${name} not recorded: ${(err as Error).message}`);
          }
        }
        return record;
      } catch (err) {
        if (err instanceof SessionStoppedError) throw err;
        setAside(state, next, undefined);
        this.logger.warn(`[SessionManager] ${name}: could not move to ${label}: ${(err as Error).message}`);
        next = nextTarget(state, ctx.moves.tried, Date.now());
      }
    }
    return undefined;
  }

  /**
   * Update allowedTools or disallowedTools at runtime.
   *
   * The claude CLI does not support changing tool lists while running, so
   * the only way to apply new constraints is to restart the process with
   * the updated flags and --resume to replay conversation history.
   *
   * Guards:
   * - Rejects if session is busy
   * - Rolls back to old session if startSession fails
   * - merge:true adds tools; removeTools removes specific tools from the list
   */
  async updateTools(
    name: string,
    opts: {
      allowedTools?: string[];
      disallowedTools?: string[];
      removeTools?: string[];
      merge?: boolean;
    },
  ): Promise<SessionInfo> {
    const managed = this._getSession(name);

    // Busy guard
    if (managed.session.isBusy) {
      throw new Error(
        `Session '${name}' is currently processing a message. Wait for it to finish before updating tools.`,
      );
    }
    this._refuseRestart(name, managed, 'updating tools');
    const executors = [...this.sessions].filter(([, m]) => m.config.executorOf === name);
    for (const [child, m] of executors) this._refuseRestart(child, m, `updating the tools of '${name}'`);

    // An agy session with no harvested conversation yet has no history to
    // preserve — restart it fresh instead of rejecting the update.
    const sessionId = this._managedResumeId(managed);
    if (!sessionId && managed.config.engine !== 'agy') {
      throw new Error(`Session '${name}' has no claude session ID — cannot resume after restart`);
    }

    const oldConfig = { ...managed.config };
    const change = (config: SessionConfig): Pick<SessionConfig, 'allowedTools' | 'disallowedTools'> => {
      const list = (current: string[] | undefined, given: string[] | undefined): string[] | undefined => {
        const next = !opts.merge ? given : given ? [...new Set([...(current || []), ...given])] : current;
        // Remove specific tools if requested
        return opts.removeTools?.length ? next?.filter((t) => !opts.removeTools!.includes(t)) : next;
      };
      return {
        allowedTools: list(config.allowedTools, opts.allowedTools),
        disallowedTools: list(config.disallowedTools, opts.disallowedTools),
      };
    };

    const resume = sessionId ? { resumeSessionId: sessionId } : {};
    try {
      const info = await this._withSendChain(name, managed, () =>
        this._restartEngine(
          name,
          managed,
          { ...oldConfig, name, ...change(oldConfig), ...resume },
          { ...oldConfig, name, ...resume },
        ),
      );
      // The same change on the engines a usage limit moved the session from, for when it comes back.
      for (const config of managed.failover?.configs.values() ?? []) Object.assign(config, change(config));
      // An executor takes the session's denied tools as it starts: the next task starts it again, on its conversation.
      const denied = (config: SessionConfig): string => JSON.stringify(config.disallowedTools ?? []);
      if (denied(managed.config) !== denied(oldConfig)) {
        for (const [child, m] of executors) {
          if (this.sessions.get(child) === m) await this.stopSession(child, { keepPersisted: true });
        }
      }
      return info;
    } catch (err) {
      this.logger.error(`updateTools failed for '${name}':`, err);
      throw new Error(`Failed to update tools for '${name}': ${(err as Error).message}`);
    }
  }

  /**
   * The session's cost: the engine it runs on, priced and broken down by that
   * engine, plus what it spent on the engines it moved away from and on side
   * questions clawo answered for it — the spend its cap and its status count.
   */
  getCost(name: string): CostBreakdown {
    const managed = this._getSession(name);
    const base = managed.session.getCost();
    const retired = this._retiredOf(managed);
    return {
      ...base,
      tokensIn: base.tokensIn + (retired?.tokensIn ?? 0),
      tokensOut: base.tokensOut + (retired?.tokensOut ?? 0),
      cachedTokens: base.cachedTokens + (retired?.cachedTokens ?? 0),
      totalUsd: this._spentUsd(managed),
    };
  }

  // ─── Agent/Skill/Rule Management ──────────────────────────────────────

  listAgents(cwd?: string): AgentInfo[] {
    const safeCwd = sanitizeCwd(cwd);
    const projectDir = path.join(safeCwd || os.homedir(), '.claude', 'agents');
    const globalDir = path.join(os.homedir(), '.claude', 'agents');
    const project = this._listMdFiles(projectDir);
    const global = this._listMdFiles(globalDir);
    const seen = new Set(project.map((a) => a.name));
    return [...project, ...global.filter((a) => !seen.has(a.name))];
  }

  createAgent(name: string, cwd?: string, description?: string, prompt?: string): string {
    validateName(name);
    const safeCwd = sanitizeCwd(cwd);
    const filePath = path.join(safeCwd || os.homedir(), '.claude', 'agents', `${name}.md`);
    // Claude Code takes no agent file without a `name`.
    const content =
      `---\nname: ${name}\ndescription: ${yamlText(description || name)}\n---\n\n` +
      `${prompt || `You are ${name}.`}\n`;
    return createFile(`agent '${name}'`, filePath, content);
  }

  listSkills(cwd?: string): SkillInfo[] {
    const safeCwd = sanitizeCwd(cwd);
    const dirs = [
      path.join(safeCwd || os.homedir(), '.claude', 'skills'),
      path.join(os.homedir(), '.claude', 'skills'),
    ];
    const all: SkillInfo[] = [];
    const seen = new Set<string>();
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (seen.has(entry.name)) continue;
        if (!entry.isDirectory() && !(entry.isSymbolicLink() && isDirectory(path.join(dir, entry.name)))) continue;
        seen.add(entry.name);
        const skillMd = path.join(dir, entry.name, 'SKILL.md');
        let description = '';
        if (fs.existsSync(skillMd)) {
          description = frontmatterValue(fs.readFileSync(skillMd, 'utf8'), 'description');
        }
        all.push({ name: entry.name, hasSkillMd: fs.existsSync(skillMd), description });
      }
    }
    return all;
  }

  createSkill(name: string, cwd?: string, opts?: { description?: string; prompt?: string; trigger?: string }): string {
    validateName(name);
    const safeCwd = sanitizeCwd(cwd);
    const filePath = path.join(safeCwd || os.homedir(), '.claude', 'skills', name, 'SKILL.md');
    let content = '---\n';
    if (opts?.description) content += `description: ${yamlText(opts.description)}\n`;
    if (opts?.trigger) content += `trigger: ${yamlValue(opts.trigger)}\n`;
    content += `---\n\n${opts?.prompt || `# ${name}\n\nSkill instructions here.\n`}\n`;
    return createFile(`skill '${name}'`, filePath, content);
  }

  listRules(cwd?: string): RuleInfo[] {
    const safeCwd = sanitizeCwd(cwd);
    const dirs = [path.join(safeCwd || os.homedir(), '.claude', 'rules'), path.join(os.homedir(), '.claude', 'rules')];
    const all: RuleInfo[] = [];
    const seen = new Set<string>();
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.md'))) {
        const name = f.replace('.md', '');
        if (seen.has(name)) continue;
        seen.add(name);
        const content = fs.readFileSync(path.join(dir, f), 'utf8');
        all.push({
          name,
          file: f,
          description: frontmatterValue(content, 'description'),
          paths: frontmatterValue(content, 'paths'),
          condition: frontmatterValue(content, 'if'),
        });
      }
    }
    return all;
  }

  createRule(
    name: string,
    cwd?: string,
    opts?: { description?: string; content?: string; paths?: string; condition?: string },
  ): string {
    validateName(name);
    const safeCwd = sanitizeCwd(cwd);
    const filePath = path.join(safeCwd || os.homedir(), '.claude', 'rules', `${name}.md`);
    let fileContent = '---\n';
    if (opts?.description) fileContent += `description: ${yamlText(opts.description)}\n`;
    if (opts?.paths) fileContent += `paths: ${yamlValue(opts.paths)}\n`;
    if (opts?.condition) fileContent += `if: ${yamlValue(opts.condition)}\n`;
    fileContent += `---\n\n${opts?.content || `# ${name}\n\nRule instructions here.\n`}\n`;
    return createFile(`rule '${name}'`, filePath, fileContent);
  }

  // ─── Agent Teams ───────────────────────────────────────────────────────

  async teamList(name: string): Promise<string> {
    // Validate the calling session exists, but list all other sessions as virtual
    // teammates regardless of engine. Claude Code's native Agent Teams (v2.1.32+,
    // gated by CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS) is an in-process TUI
    // mechanism — it has no `/team` slash command and no stdin-driven mailbox
    // accessible to a subprocess wrapper. Earlier code assumed `/team` existed
    // and got back `Unknown command: /team` (issue #48).
    this._getSession(name);

    const teammates: string[] = [];
    for (const [sessionName, m] of this.sessions) {
      // A session a run's mode started is the run's, not a teammate of plain sessions.
      if (sessionName === name || m.config.ownerRunId) continue;
      const eng = m.config.engine || 'claude';
      const stats = m.session.getStats();
      const status = m.session.isBusy ? 'busy' : m.session.isPaused ? 'paused' : 'idle';
      teammates.push(`- ${sessionName} (${eng}, ${status}, ${stats.turns} turns)`);
    }
    // Everyone else on the standing forum: sessions of other clawo processes, agents in terminals.
    const own = this._messaging.memberName(name);
    const elsewhere: string[] = [];
    try {
      for (const m of await this._messaging.whoNow()) {
        if (m.local || m.name === own || m.state === 'absent') continue;
        const what =
          m.kind === 'tty'
            ? `${m.agent ?? 'agent'} in a terminal${m.where ? ` (${m.where})` : ''}`
            : m.kind === 'remote'
              ? 'remote agent'
              : `${m.engine ?? 'session'} in another clawo process`;
        elsewhere.push(`- ${m.name} (${what}, ${m.state})`);
      }
    } catch (err) {
      this.logger.warn(`[SessionManager] team_list: the standing forum could not be read: ${(err as Error).message}`);
    }
    const all = [...teammates, ...elsewhere];
    return all.length > 0 ? `Virtual team (${all.length} members):\n${all.join('\n')}` : 'No other active sessions';
  }

  async teamSend(name: string, teammate: string, message: string): Promise<SendResult> {
    const managed = this._getSession(name);

    if (!this.sessions.has(teammate) && !this._messaging.resolve(teammate)) {
      throw new Error(`Target session '${teammate}' not found. Use team_list to see available sessions.`);
    }
    const deliveryResult = await this.sessionSendTo(name, teammate, message, `team message from ${name}`);
    return {
      output: deliveryResult.delivered
        ? `Message delivered to ${teammate}`
        : `Message queued for ${teammate} (session is busy)`,
      sessionId: this._managedResumeId(managed),
      events: [],
    };
  }

  // ─── Health ────────────────────────────────────────────────────────────

  /**
   * Returns an overview of all active sessions — analogous to a dashboard.
   * Unlike coding_session_status (single session), this gives the aggregate
   * view: how many sessions are running, which are busy, total uptime, etc.
   */
  health(): {
    ok: boolean;
    version: string;
    sessions: number;
    sessionNames: string[];
    uptime: number;
    details: Array<{
      name: string;
      ready: boolean;
      busy: boolean;
      paused: boolean;
      turns: number;
      turnsSucceeded: number;
      costUsd: number;
      contextPercent: number;
      lastActivity: string | null;
    }>;
    circuitBreakers: Record<string, { failures: number; backoffUntil: string | null }>;
  } {
    const details = Array.from(this.sessions.entries()).map(([name, managed]) => {
      const stats = withRetired(managed.session.getStats(), this._retiredOf(managed));
      return {
        name,
        ready: stats.isReady,
        busy: managed.session.isBusy,
        paused: managed.session.isPaused,
        turns: stats.turns,
        turnsSucceeded: stats.turnsSucceeded,
        costUsd: Math.round(this._spentUsd(managed) * 10000) / 10000,
        contextPercent: stats.contextPercent,
        lastActivity: stats.lastActivity,
      };
    });

    return {
      ok: true,
      version: getPluginVersion(),
      sessions: this.sessions.size,
      sessionNames: Array.from(this.sessions.keys()),
      uptime: process.uptime(),
      details,
      circuitBreakers: this._circuitBreaker.getStatus(),
    };
  }

  /** Return plugin version from package.json */
  getVersion(): string {
    return getPluginVersion();
  }

  // ─── Shutdown ──────────────────────────────────────────────────────────

  /**
   * Gracefully shut down the session manager.
   *
   * 1. Cancels the periodic TTL cleanup timer
   * 2. Stops all ultrareview polling intervals
   * 3. Sends SIGTERM to all active session child processes
   * 4. Persists final session registry to disk
   *
   * After shutdown(), no new sessions can be started. Idempotent.
   */
  async shutdown(): Promise<void> {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    // Council, fan-out, ultraplan and ultrareview no longer have timers or maps
    // to tear down here: the kernel owns their lifecycle, and `shutdown` on it
    // stops every live run and leaves it suspended, to be resumed — a process
    // stopping is not a cancel. Four separate 30-minute TTL closures used to sit
    // in this method, each capturing `this`.
    // Autoloops included: stopping their run stops the loop, which shuts down
    // its three persistent agents. One teardown path for every mode.
    if (this._kernel) await this._kernel.shutdown();
    // Swarms sleep, to go on when their coordinators are started again.
    for (const [name, swarm] of this._swarms) {
      this._swarms.delete(name);
      await swarm.detach(true).catch(() => undefined);
    }
    // Stop all sessions, those still starting included
    this._closed = true;
    for (const stopStart of this._startStops.values()) stopStart();
    for (const [name, managed] of this.sessions) {
      try {
        managed.session.stop();
      } catch {
        // Best-effort — session may already be dead; must not block cleanup
      }
      this._saveAcpTotals(name);
      this.logger.info(`Stopped session: ${name}`);
    }
    this.sessions.clear();
    // Every session off the session forum, and its spool retired; its record stays in the clawo home.
    this._messaging.close();
    for (const adapter of this._claudeGoals.values()) adapter.detach();
    this._claudeGoals.clear();
    for (const { adapter } of this._nativeGoals.values()) adapter.detach?.();
    this._nativeGoals.clear();
    for (const held of this._heldGoals.values()) held.detach();
    this._heldGoals.clear();
    this._workspaceLocks.dispose();
    this._delegation?.close();
    this._delegation = undefined;
    // Clear PID tracking
    this._activePids.clear();
    this._pidMarks.clear();
    this._savePids();
    // Stop proxy server
    if (this._proxyServer) {
      this._proxyServer.close();
      this._proxyServer = null;
      this._proxyPort = null;
      this._proxyToken = null;
    }
    // Persist final state (TTL-expired sessions already removed by cleanup)
    this._savePersisted();
    // The process usually exits next, and a cancel not sent by then leaves the remote agent working.
    await a2aCancelsSent(A2A_CANCEL_WAIT_MS);
  }

  // ─── Codex goals (codex-app engine only) ─────────────────────────────

  /** The live `codex-app` session behind `name`, for the kernel's `goal` node. */
  codexGoalSession(name: string): GoalSession | undefined {
    const session = this.sessions.get(name)?.session;
    return session instanceof PersistentCodexAppServerSession ? session : undefined;
  }

  /**
   * The goal surface of the session behind `name`: a `codex-app` session as it
   * is, a `claude` session through `ClaudeGoalSession`, and a session on another
   * engine (`agy`, `grok`, `cursor`, `opencode`, `acp`) through `TurnGoalSession`,
   * which runs the loop itself, unless `native` asks for its own. One adapter per
   * session, made on first use with what the node knows of the thread.
   *
   * `native`: the engine's own goal loop (`ISession.nativeGoalSession`) instead
   * of clawo's turn loop. Claude Code and codex-app run their own either way;
   * any other engine without one throws.
   */
  goalSession(name: string, open?: ClaudeGoalOpen, opts: { native?: boolean } = {}): GoalSession | undefined {
    const surface = this._goalSurface(name, open, opts);
    // Its workspace is held while the goal is active: the goal's turns do not pass through a send.
    return surface ? this._heldGoal(name, surface) : undefined;
  }

  private _goalSurface(name: string, open?: ClaudeGoalOpen, opts: { native?: boolean } = {}): GoalSession | undefined {
    const managed = this.sessions.get(name);
    const session = managed?.session;
    if (!managed || !session) return undefined;
    if (session instanceof PersistentCodexAppServerSession) return session;
    const engine = managed.config.engine ?? 'claude';
    const claude = session instanceof PersistentClaudeSession;
    if (opts.native && !claude) return this._nativeGoalSession(name, managed, open);
    if (!claude && !TURN_GOAL_ENGINES.has(engine)) return undefined;
    const host = claude ? session : this._turnGoalHost(session, managed.config);
    let adapter = this._claudeGoals.get(name);
    // A session replaced under the same name (model switch, tool update) gets a new adapter.
    if (adapter && adapter.host !== host) {
      adapter.detach();
      adapter = undefined;
    }
    if (!adapter) {
      adapter = claude
        ? new ClaudeGoalSession(session, open)
        : new TurnGoalSession(host, () => this._storedResumeId(engine, this._sessionResumeId(engine, session)), open, {
            // Each turn of clawo's loop says when its time limit ends, as a send's does.
            limitsNote: turnNoteOn(managed.config.turnNote, engine),
          });
      this._claudeGoals.set(name, adapter);
    }
    return adapter;
  }

  /**
   * The session as clawo's goal loop sends to it: each turn through the session's `turnCommand` (a
   * goal node's `command`), as a send's turn goes through one, else the session itself. One per
   * session, so the goal keeps its adapter while the session is the same.
   */
  private _turnGoalHost(session: ISession, config: SessionConfig): TurnGoalHost {
    const command = turnCommandOf(config);
    if (!command) return session;
    let host = this._commandGoalHosts.get(session);
    if (!host) {
      const deliver = session.deliverMidTurn?.bind(session);
      host = {
        send: (message, options) =>
          session.send(
            session.applyTurnCommand
              ? session.applyTurnCommand(command, message)
              : `/${command}${message ? ` ${message}` : ''}`,
            options,
          ),
        ...(deliver ? { deliverMidTurn: deliver } : {}),
        getStats: () => session.getStats(),
        on: (event, listener) => session.on(event, listener),
        removeListener: (event, listener) => session.removeListener(event, listener),
      };
      this._commandGoalHosts.set(session, host);
    }
    return host;
  }

  private _nativeGoalSession(name: string, managed: ManagedSession, open?: ClaudeGoalOpen): GoalSession {
    const session = managed.session;
    if (!session.nativeGoalSession) {
      throw new Error(
        `a native goal loop is not supported on ${this._engineOf(managed)}; without nativeGoal clawo runs the goal turn by turn`,
      );
    }
    let entry = this._nativeGoals.get(name);
    // A session replaced under the same name gets a new adapter.
    if (entry && entry.host !== session) {
      entry.adapter.detach?.();
      entry = undefined;
    }
    if (!entry) {
      const adapter = session.nativeGoalSession(open);
      if (!adapter) throw new Error(`the ${this._engineOf(managed)} session has no native goal loop now`);
      entry = { host: session, adapter };
      this._nativeGoals.set(name, entry);
    }
    return entry.adapter;
  }

  /**
   * Act on a `codex-app` session's goal through the app-server's
   * `thread/goal/*` RPCs. Used by the `codex_goal_*` tools; `get` asks the
   * server rather than a cache.
   *
   * Errors clearly when called against a non-`codex-app` session — `codex
   * exec` has no goal surface.
   */
  async codexGoal(
    name: string,
    op:
      | { action: 'set'; objective: string; tokenBudget?: number | null }
      | { action: 'pause' | 'resume' | 'clear' | 'get' },
  ): Promise<{ ok: true; goal: ThreadGoal | null }> {
    // Through the surface that holds the workspace while the goal is active.
    const goal = this._heldGoal(name, this._getCodexAppSession(name, '/goal') as unknown as GoalSession);
    switch (op.action) {
      case 'set':
        return {
          ok: true,
          goal: (await goal.setGoal({ objective: op.objective, tokenBudget: op.tokenBudget })) as ThreadGoal,
        };
      case 'pause':
        return { ok: true, goal: (await goal.setGoal({ status: 'paused' })) as ThreadGoal };
      case 'resume':
        return { ok: true, goal: (await goal.setGoal({ status: 'active' })) as ThreadGoal };
      case 'clear':
        await goal.clearGoal();
        return { ok: true, goal: null };
      case 'get':
        return { ok: true, goal: (await goal.getGoal()) as ThreadGoal | null };
    }
  }

  // ─── Codex app-server v2 RPCs (codex-app engine only, Codex 0.137) ────────
  //
  // turn/interrupt, turn/steer, thread/fork, thread/turns/list + thread/revert
  // (rollback), model/list — the high-value app-server surface beyond /goal.
  // Each requires a `codex-app` session; the discriminator is the presence of
  // the `interrupt` method.

  private _getCodexAppSession(name: string, feature: string): CodexAppSession {
    const managed = this.sessions.get(name);
    if (!managed) throw new Error(`Session not found: ${name}`);
    const session = managed.session as CodexAppSession;
    if (typeof session.interrupt !== 'function') {
      const engine = managed.config.engine || 'claude';
      throw new Error(
        `Session "${name}" uses engine "${engine}" which does not support ${feature}. ` +
          `Start a session with engine: "codex-app".`,
      );
    }
    return session;
  }

  async codexInterrupt(name: string): Promise<{ ok: true; interrupted: boolean }> {
    const r = await this._getCodexAppSession(name, 'turn/interrupt').interrupt();
    return { ok: true, ...r };
  }

  async codexSteer(
    name: string,
    text: string,
  ): Promise<{ ok: true; steered: boolean; turnId?: string; text?: string }> {
    const r = await this._getCodexAppSession(name, 'turn/steer').steer(text);
    return { ok: true, ...r };
  }

  async codexForkThread(name: string): Promise<{ ok: true; threadId: string }> {
    const r = await this._getCodexAppSession(name, 'thread/fork').forkThread();
    return { ok: true, ...r };
  }

  /** Drops the last `numTurns` turns from the conversation; files the turns changed stay changed. */
  async codexRollback(name: string, numTurns: number): Promise<{ ok: true; numTurns: number }> {
    const managed = this._getSession(name);
    await this._getCodexAppSession(name, 'thread/revert').rollback(numTurns);
    if (managed.transcript) dropLastTurns(managed.transcript, numTurns);
    return { ok: true, numTurns };
  }

  async codexModels(name: string): Promise<{ ok: true; models: unknown[] }> {
    const models = await this._getCodexAppSession(name, 'model/list').listModels();
    return { ok: true, models };
  }

  async codexThreads(
    name: string,
    opts: { cwd?: string; searchTerm?: string; archived?: boolean; cursor?: string; limit?: number } = {},
  ): Promise<{ ok: true; data: unknown[]; nextCursor: string | null }> {
    const r = await this._getCodexAppSession(name, 'thread/list').listThreads(opts);
    return { ok: true, ...r };
  }

  // ─── Claude /goal helpers (CLI 2.1.139, claude engine only) ────────
  //
  // Claude Code's /goal slash command works in non-interactive stream-json
  // sessions: the CLI parses any user message starting with `/goal` and
  // routes it to the goal subsystem. Unlike Codex's app-server protocol,
  // Claude does not emit a separate goal-state notification — the only
  // surface is the assistant's reply text. These wrappers are thin
  // pre-formatters around `sendMessage()` that enforce the engine guard
  // and pass the slash text through.

  private _assertClaudeSession(name: string): void {
    const managed = this.sessions.get(name);
    if (!managed) throw new Error(`Session not found: ${name}`);
    const engine = managed.config.engine || 'claude';
    if (engine !== 'claude') {
      throw new Error(
        `Session "${name}" uses engine "${engine}" which does not support Claude /goal. ` +
          `Start a session with engine: "claude" (or omit engine) to use claude_goal_* tools.`,
      );
    }
  }

  /** Send `/goal <objective>` to a claude session. Sets a completion condition that
   *  Claude Code pursues across turns, evaluating after each turn via Haiku. */
  async claudeGoalSet(name: string, objective: string, timeoutMs?: number): Promise<unknown> {
    this._assertClaudeSession(name);
    return await this.sendMessage(name, `/goal ${objective}`, { timeout: timeoutMs });
  }

  /** Send `/goal clear` to remove the active goal. */
  async claudeGoalClear(name: string, timeoutMs?: number): Promise<unknown> {
    this._assertClaudeSession(name);
    return await this.sendMessage(name, '/goal clear', { timeout: timeoutMs });
  }

  /** Send bare `/goal` to query the active goal (elapsed time, turns, tokens). */
  async claudeGoalStatus(name: string, timeoutMs?: number): Promise<unknown> {
    this._assertClaudeSession(name);
    return await this.sendMessage(name, '/goal', { timeout: timeoutMs });
  }

  // ─── Plugin Details (CLI 2.1.139) ─────────────────────────────────────

  /**
   * Wraps `claude plugin details <name>` — prints the plugin's component
   * inventory (commands, hooks, MCP servers, agents, skills) plus the
   * per-session token cost of loading it. Returns raw stdout/stderr.
   */
  async pluginDetails(name: string): Promise<{ stdout: string; stderr: string }> {
    if (!name || typeof name !== 'string') throw new Error('plugin name required');
    const { stdout, stderr } = await execEngine(this.pluginConfig.claudeBin, ['plugin', 'details', name], {
      maxBuffer: 8 * 1024 * 1024,
    });
    return { stdout, stderr };
  }

  /**
   * Wraps `claude agents --json` — lists Claude Code background agent sessions
   * (state/model/title/progress). One-shot spawn; not tied to a managed session.
   * `all` adds `--all` (include completed); `cwd` scopes to a directory.
   */
  async claudeAgentsList(opts: { all?: boolean; cwd?: string } = {}): Promise<{ ok: true; agents: unknown[] }> {
    const args = ['agents', '--json'];
    if (opts.all) args.push('--all');
    if (opts.cwd) args.push('--cwd', path.resolve(opts.cwd));
    const { stdout } = await execEngine(this.pluginConfig.claudeBin, args, {
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30_000,
    });
    let agents: unknown[] = [];
    const trimmed = stdout.trim();
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed);
        agents = Array.isArray(parsed) ? parsed : ((parsed as { agents?: unknown[] }).agents ?? []);
      } catch {
        throw new Error(`claude agents --json returned non-JSON output: ${trimmed.slice(0, 200)}`);
      }
    }
    return { ok: true, agents };
  }

  // ─── Codex one-shot wrappers ──────────────────────────────────────────

  private _codexBin(): string {
    return process.env.CODEX_BIN || 'codex';
  }

  /**
   * Parse Codex `--json` JSONL output from a stdout buffer.
   *
   * One event per line: `thread.started`, `turn.started`, `item.completed`
   * (`agent_message` for assistant text, the tool types for shell, file and MCP
   * calls), `turn.completed` (with usage). `assistantText` is every agent
   * message concatenated, the turn's commentary included, so the
   * `--output-last-message` file is the answer whenever codex wrote one.
   */
  private _parseCodexJsonl(stdout: string): {
    assistantText: string;
    threadId?: string;
    usage?: CodexUsage;
    toolCalls: number;
    toolErrors: number;
    /** Why the turn failed, as codex said it. */
    failure?: string;
    events: unknown[];
  } {
    let assistantText = '';
    let threadId: string | undefined;
    let usage: CodexUsage | undefined;
    let toolCalls = 0;
    let toolErrors = 0;
    let turnFailure: string | undefined;
    let streamError: string | undefined;
    const events: unknown[] = [];
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let ev: unknown;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        continue; // Non-JSON lines are tolerated (banners, etc.)
      }
      events.push(ev);
      const e = ev as { type?: string };
      if (e.type === 'thread.started') {
        const t = ev as { thread_id?: string };
        if (t.thread_id) threadId = t.thread_id;
      } else if (e.type === 'item.completed') {
        const item = (ev as { item?: { type?: string; text?: string; exit_code?: number } }).item;
        if (item?.type === 'agent_message' && typeof item.text === 'string') {
          assistantText += item.text;
        } else if (item?.type && !CODEX_NON_TOOL_ITEMS.has(item.type)) {
          toolCalls++;
          if (item.type === 'command_execution' && typeof item.exit_code === 'number' && item.exit_code !== 0) {
            toolErrors++;
          }
        }
      } else if (e.type === 'turn.completed') {
        const tc = ev as { usage?: CodexUsage };
        if (tc.usage) usage = tc.usage;
        // An `error` before it was one the turn got over (a reconnect).
        streamError = undefined;
      } else if (e.type === 'turn.failed') {
        turnFailure = (ev as { error?: { message?: string } }).error?.message || turnFailure;
      } else if (e.type === 'error') {
        streamError = (ev as { message?: string }).message || streamError;
      }
    }
    const failure = turnFailure ?? streamError;
    return { assistantText, threadId, usage, toolCalls, toolErrors, ...(failure ? { failure } : {}), events };
  }

  /**
   * Run one `codex exec …` to its end: the prompt, when there is one, on stdin
   * (`-`), and the turn's final message read back from `--output-last-message`
   * (codex 0.171 streams the turn's commentary as agent messages too). The
   * prompt never goes on argv, where cmd.exe would cut it at a newline on
   * Windows.
   *
   * Rejects like `execEngine`: on a spawn failure, a timeout, more output than
   * `maxBuffer`, or a non-zero exit, the error carrying `stdout`.
   */
  private _runCodexOnce(
    args: string[],
    prompt: string | undefined,
    opts: { cwd?: string; timeout: number; maxBuffer: number },
  ): Promise<{ stdout: string; stderr: string; lastMessage?: string }> {
    const lastMessagePath = path.join(os.tmpdir(), `clawo-codex-last-${process.pid}-${randomUUID()}.txt`);
    const argv = [...args, '--output-last-message', lastMessagePath, ...(prompt !== undefined ? ['-'] : [])];
    const takeLastMessage = (): string | undefined => {
      try {
        return fs.readFileSync(lastMessagePath, 'utf8') || undefined;
      } catch {
        return undefined;
      } finally {
        try {
          fs.unlinkSync(lastMessagePath);
        } catch {
          // Never written.
        }
      }
    };
    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let proc: ReturnType<typeof spawnEngine>;
      try {
        proc = spawnEngine(this._codexBin(), argv, {
          cwd: opts.cwd,
          env: { ...process.env },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        takeLastMessage();
        reject(new Error(`codex: ${(err as Error).message}`));
        return;
      }
      const timer = setTimeout(() => {
        killEngineTree(proc);
        fail(`codex timed out after ${opts.timeout}ms`);
      }, opts.timeout);
      timer.unref?.();
      const fail = (message: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        takeLastMessage();
        reject(Object.assign(new Error(message), { stdout, stderr }));
      };
      // Decoded by the streams, so a character split between two chunks stays whole.
      proc.stdout?.setEncoding('utf8');
      proc.stderr?.setEncoding('utf8');
      const onData = (chunk: string, stream: 'out' | 'err'): void => {
        if (stream === 'out') stdout += chunk;
        else stderr += chunk;
        if (stdout.length + stderr.length > opts.maxBuffer) {
          killEngineTree(proc);
          fail(`codex output exceeded ${opts.maxBuffer} bytes`);
        }
      };
      proc.stdout?.on('data', (d: string) => onData(d, 'out'));
      proc.stderr?.on('data', (d: string) => onData(d, 'err'));
      // A process that dies before reading surfaces through 'close'.
      proc.stdin?.on('error', () => {});
      proc.stdin?.end(prompt ?? '');
      proc.on('error', (err: Error) => fail(`codex: ${err.message}`));
      proc.on('close', (code: number | null) => {
        if (settled) {
          // A process that outlived its timeout may still have written the file.
          takeLastMessage();
          return;
        }
        if (code !== 0) {
          // Codex reports why a turn failed (a usage limit, a bad model) on stdout; stderr may say nothing of it.
          const reason = this._parseCodexJsonl(stdout).failure ?? stderr.trim();
          fail(`codex exited with code ${code}: ${sanitizeSecrets(reason).slice(0, 500)}`);
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve({ stdout, stderr, lastMessage: takeLastMessage() });
      });
    });
  }

  /**
   * Wraps `codex exec resume [SESSION_ID|--last] -` (Codex 0.119+).
   *
   * Resumes a previously recorded Codex thread by UUID/name or picks the most
   * recent via `--last`, in `workspace-write`: `exec resume` rejects
   * `--sandbox`, and a resumed thread does not keep its first turn's mode (the
   * `codex` engine found that out the hard way), so the mode is restated as
   * `-c sandbox_mode="workspace-write"`. The prompt goes on stdin and the
   * answer is the turn's final message.
   *
   * Note: this is a one-shot operation independent of the session manager's
   * tracked sessions. For in-session continuity (each send within one session
   * resumes the prior thread automatically), `PersistentCodexSession`
   * already handles that via the captured `thread_id` from `thread.started`.
   */
  async codexResume(opts: {
    sessionId?: string;
    last?: boolean;
    message: string;
    cwd?: string;
    model?: string;
    timeout?: number;
  }): Promise<{
    ok: true;
    text: string;
    threadId?: string;
    usage?: CodexUsage;
    events: unknown[];
  }> {
    if (!opts.sessionId && !opts.last) {
      throw new Error('codexResume requires either sessionId or last=true');
    }
    // A positional that starts with `-` is read as an option.
    if (opts.sessionId?.startsWith('-')) {
      throw new Error(`codexResume: invalid session id '${opts.sessionId}'`);
    }
    // `codex exec resume` does not accept --sandbox or -C. `cwd` is the spawn's
    // working directory, which is also what scopes `--last` to this directory.
    const args: string[] = ['exec', 'resume'];
    if (opts.last) args.push('--last');
    else if (opts.sessionId) args.push(opts.sessionId);
    args.push('--skip-git-repo-check', '--json', '-c', 'sandbox_mode="workspace-write"', ...CODEX_EXEC_NO_APPROVALS);
    if (opts.model) args.push('--model', opts.model);
    const cwd = opts.cwd ? path.resolve(opts.cwd) : undefined;
    const startedAt = Date.now();
    let run: { stdout: string; stderr: string; lastMessage?: string };
    try {
      run = await this._runCodexOnce(args, opts.message, {
        cwd,
        timeout: opts.timeout || TURN_TIMEOUT_MS,
        maxBuffer: 32 * 1024 * 1024,
      });
    } catch (err) {
      const stdout = (err as { stdout?: unknown }).stdout;
      this._recordCodexResume(opts, cwd, startedAt, typeof stdout === 'string' ? stdout : '', boundedErrorReason(err));
      throw err;
    }
    const parsed = this._recordCodexResume(opts, cwd, startedAt, run.stdout);
    return {
      ok: true,
      text: run.lastMessage ?? parsed.assistantText,
      threadId: parsed.threadId,
      usage: parsed.usage,
      events: parsed.events,
    };
  }

  /**
   * Write the run-ledger row for one `codex exec resume`, and return what it printed, read.
   *
   * Codex counts the whole thread in `turn.completed`, so what the thread's rollout had recorded
   * before this run began is taken off; the rollout also has the spend of a run that ended without one.
   */
  private _recordCodexResume(
    opts: { sessionId?: string; model?: string },
    cwd: string | undefined,
    startedAt: number,
    stdout: string,
    error?: string,
  ): ReturnType<SessionManager['_parseCodexJsonl']> {
    const parsed = this._parseCodexJsonl(stdout);
    const threadId = parsed.threadId ?? opts.sessionId;
    const file = threadId ? findCodexRollout(threadId) : undefined;
    const before = file ? rolloutTotalsBefore(file, startedAt) : undefined;
    const u = parsed.usage;
    const now = u
      ? { input: u.input_tokens ?? 0, cached: u.cached_input_tokens ?? 0, output: u.output_tokens ?? 0 }
      : ((file ? rolloutTotals(file) : undefined) ?? { input: 0, cached: 0, output: 0 });
    this._codexToolRow('codex_resume', cwd, startedAt, {
      model: opts.model ?? (file ? rolloutModel(file) : undefined),
      used: codexTotalsSince(now, before),
      parsed,
      error,
    });
    return parsed;
  }

  /** The run-ledger row of a one-shot codex tool, which belongs to no session: the tool's name stands for one. */
  private _codexToolRow(
    session: 'codex_resume' | 'codex_review',
    cwd: string = process.cwd(),
    startedAt: number,
    run: {
      model?: string;
      used: CodexTokenTotals;
      parsed: ReturnType<SessionManager['_parseCodexJsonl']>;
      error?: string;
    },
  ): void {
    const cost = codexCostParts(run.model, run.used);
    const row: RunLedgerRow = {
      ts: new Date().toISOString(),
      session,
      engine: 'codex',
      cwd,
      turn: 1,
      tokensIn: run.used.input,
      tokensOut: run.used.output,
      cachedTokens: run.used.cached,
      costUsd: Math.round((cost.input + cost.cached + cost.output) * 10000) / 10000,
      tokensEstimated: false,
      durationMs: Date.now() - startedAt,
      toolCalls: run.parsed.toolCalls,
      toolErrors: run.parsed.toolErrors,
      ok: !run.error,
    };
    if (run.model) row.model = run.model;
    if (run.error) row.error = run.error.slice(0, 500);
    const repoLang = this._repoLang(cwd);
    if (repoLang) row.repoLang = repoLang;
    appendRunRow(row, this.logger);
  }

  /**
   * Wraps `codex exec review --json [--uncommitted | --base BRANCH | --commit SHA] [-]`.
   *
   * `exec review` (rather than the plain-text `codex review`) reports the
   * thread and the review's final message, and the review's usage is recorded
   * in the run ledger as session `codex_review`, like any other turn. The custom
   * instructions, when given, go on stdin. `stdout` in the result is the
   * review itself.
   */
  async codexReview(opts: {
    prompt?: string;
    cwd?: string;
    uncommitted?: boolean;
    base?: string;
    commit?: string;
    title?: string;
    model?: string;
    timeout?: number;
  }): Promise<{ ok: true; stdout: string; stderr: string; threadId?: string; usage?: CodexUsage }> {
    // Mutex: at most one diff scope flag.
    const scopes = [opts.uncommitted, opts.base, opts.commit].filter((v) => v != null && v !== false);
    if (scopes.length > 1) {
      throw new Error('codexReview: --uncommitted, --base, and --commit are mutually exclusive');
    }
    // Validate git refs: reject leading-dash (argument injection) and shell/path
    // metacharacters. args go through spawn (no shell) but a '--flag'-shaped
    // value could still be misread by codex's parser.
    const GIT_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
    if (opts.base != null && !GIT_REF.test(opts.base)) {
      throw new Error(`codexReview: invalid base ref '${opts.base}'`);
    }
    if (opts.commit != null && !GIT_REF.test(opts.commit)) {
      throw new Error(`codexReview: invalid commit ref '${opts.commit}'`);
    }
    // No --ephemeral: the review's usage is read from its rollout.
    const args: string[] = ['exec', 'review', '--json', '--skip-git-repo-check', ...CODEX_EXEC_NO_APPROVALS];
    if (opts.uncommitted) args.push('--uncommitted');
    if (opts.base) args.push('--base', opts.base);
    if (opts.commit) args.push('--commit', opts.commit);
    if (opts.title) args.push('--title', opts.title);
    if (opts.model) args.push('--model', opts.model);
    const cwd = opts.cwd ? path.resolve(opts.cwd) : undefined;
    const startedAt = Date.now();
    let run: { stdout: string; stderr: string; lastMessage?: string };
    try {
      run = await this._runCodexOnce(args, opts.prompt, {
        cwd,
        timeout: opts.timeout || 600_000,
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch (err) {
      const stdout = (err as { stdout?: unknown }).stdout;
      this._recordCodexReview(
        cwd ?? process.cwd(),
        startedAt,
        opts.model,
        typeof stdout === 'string' ? stdout : '',
        boundedErrorReason(err),
      );
      throw err;
    }
    const { parsed, usage } = this._recordCodexReview(cwd ?? process.cwd(), startedAt, opts.model, run.stdout);
    return {
      ok: true,
      stdout: run.lastMessage ?? parsed.assistantText,
      stderr: run.stderr,
      threadId: parsed.threadId,
      usage,
    };
  }

  /**
   * Write the run-ledger row for one `codex exec review`, and return its usage.
   *
   * Measured on 0.171.0: the review runs as a sub-agent thread of its own, and
   * the exec thread's `turn.completed` reports zero usage. When codex reported
   * none, the usage is the sub-agent's, from its rollout.
   */
  private _recordCodexReview(
    cwd: string,
    startedAt: number,
    model: string | undefined,
    stdout: string,
    error?: string,
  ): { parsed: ReturnType<SessionManager['_parseCodexJsonl']>; usage?: CodexUsage } {
    const parsed = this._parseCodexJsonl(stdout);
    let usage = parsed.usage;
    let billedModel = model;
    const reported = Object.values(usage ?? {}).some((v) => typeof v === 'number' && v > 0);
    if (!reported && parsed.threadId) {
      const sub = this._codexReviewRollout(parsed.threadId, startedAt);
      if (sub.usage) usage = sub.usage;
      billedModel ??= sub.model;
    }
    this._codexToolRow('codex_review', cwd, startedAt, {
      model: billedModel,
      used: {
        input: usage?.input_tokens ?? 0,
        cached: usage?.cached_input_tokens ?? 0,
        output: usage?.output_tokens ?? 0,
      },
      parsed,
      error,
    });
    return { parsed, usage };
  }

  /**
   * The usage and model of the review sub-agent a `codex exec review` thread
   * started, from the sub-agent's rollout: the one whose `session_meta` names
   * the exec thread as `parent_thread_id` with source `{subagent: "review"}`.
   * Only the two newest day directories, and only files written since the
   * review began, are read. Empty when there is none (an older codex, or a
   * rollout that could not be read).
   */
  private _codexReviewRollout(parentThreadId: string, since: number): { usage?: CodexUsage; model?: string } {
    try {
      const root = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
      const newestFirst = (dir: string): string[] =>
        fs
          .readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => path.join(dir, e.name))
          .sort()
          .reverse();
      const days: string[] = [];
      for (const year of newestFirst(root)) {
        for (const month of newestFirst(year)) {
          for (const day of newestFirst(month)) {
            if (days.length < 2) days.push(day);
          }
        }
      }
      const parentRe = new RegExp(`"parent_thread_id":\\s*"${parentThreadId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`);
      for (const dir of days) {
        const names = fs
          .readdirSync(dir)
          .filter((f) => f.startsWith('rollout-') && f.endsWith('.jsonl'))
          .sort()
          .reverse();
        for (const name of names) {
          const file = path.join(dir, name);
          if (fs.statSync(file).mtimeMs < since - 60_000) continue;
          const fd = fs.openSync(file, 'r');
          const head = Buffer.alloc(8192);
          const n = fs.readSync(fd, head, 0, head.length, 0);
          fs.closeSync(fd);
          const meta = head.subarray(0, n).toString('utf8');
          if (!parentRe.test(meta) || !/"subagent":\s*"review"/.test(meta)) continue;
          const text = fs.readFileSync(file, 'utf8');
          const totals = text.match(/"total_token_usage":\s*\{[^}]*\}/g);
          const last = totals?.[totals.length - 1];
          const total = last
            ? (JSON.parse(`{${last}}`) as { total_token_usage?: Record<string, number> }).total_token_usage
            : undefined;
          let model: string | undefined;
          for (const line of text.split('\n')) {
            if (!line.includes('"turn_context"')) continue;
            try {
              const entry = JSON.parse(line) as { type?: string; payload?: { model?: unknown } };
              if (entry.type === 'turn_context' && typeof entry.payload?.model === 'string')
                model = entry.payload.model;
            } catch {
              // A torn line.
            }
          }
          return {
            ...(total
              ? {
                  usage: {
                    input_tokens: total.input_tokens ?? 0,
                    cached_input_tokens: total.cached_input_tokens ?? 0,
                    output_tokens: total.output_tokens ?? 0,
                    reasoning_output_tokens: total.reasoning_output_tokens ?? 0,
                  },
                }
              : {}),
            ...(model ? { model } : {}),
          };
        }
      }
    } catch {
      // Best effort: no usage beats a failed review.
    }
    return {};
  }

  // ─── Project Purge (CLI 2.1.126) ──────────────────────────────────────

  /**
   * Wraps `claude project purge` — deletes Claude Code state for a project
   * (transcripts, tasks, file history, config entry).
   *
   * Defaults to dry-run for safety: callers must pass `dryRun: false` to
   * actually delete. When `all` is true, `path` is ignored.
   *
   * The `--yes` flag is always passed (we have no TTY for confirmation prompts);
   * safety is enforced via the dry-run default at the wrapper level instead.
   */
  async purgeProject(opts: {
    path?: string;
    all?: boolean;
    dryRun?: boolean;
  }): Promise<{ stdout: string; stderr: string; dryRun: boolean }> {
    // Tool arguments arrive unchecked: the string "false" must not purge every project.
    if (opts.all != null && typeof opts.all !== 'boolean') throw new Error('`all` must be true or false');
    const dryRun = opts.dryRun !== false; // default true
    const args = ['project', 'purge'];
    if (opts.all) args.push('--all');
    if (dryRun) args.push('--dry-run');
    else args.push('--yes');
    if (!opts.all && opts.path) args.push(path.resolve(opts.path));
    const { stdout, stderr } = await execEngine(this.pluginConfig.claudeBin, args, {
      maxBuffer: 8 * 1024 * 1024,
    });
    return { stdout, stderr, dryRun };
  }

  // ─── Auto Proxy ───────────────────────────────────────────────────────

  /**
   * Read OpenClaw gateway config from ~/.openclaw/openclaw.json.
   * Returns { url, key } or null if not configured.
   */
  private _readGatewayConfig(): { url: string; key: string } | null {
    try {
      const configPath = path.join(os.homedir(), '.openclaw', 'openclaw.json');
      if (!fs.existsSync(configPath)) return null;
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
      const gw = config.gateway as Record<string, unknown> | undefined;
      if (!gw) return null;

      const port = (gw.port as number) || 18789;
      const auth = gw.auth as Record<string, string> | undefined;
      // Support both password and token auth modes
      const key = auth?.password || auth?.token || '';

      return { url: `http://127.0.0.1:${port}/v1`, key };
    } catch {
      return null;
    }
  }

  /**
   * Start a local proxy server (if not running) that converts Anthropic format
   * to OpenAI format and forwards to the OpenClaw gateway.
   * Returns the proxy port, or null if gateway is not available.
   */
  private async _ensureProxyServer(): Promise<number | null> {
    if (this._proxyPort) return this._proxyPort;
    // The port is only assigned inside listen()'s callback, several awaits
    // later, so a bare null-check is not an idempotency guard: council and
    // fanout start their agents with Promise.all under distinct names, and
    // `_pendingSessions` only serialises per name. Two callers each bound their
    // own server; the last one to call back won `_proxyServer`, and shutdown()
    // closed only that one. Memoised the same way `startSession` memoises
    // `_pendingSessions`.
    if (this._proxyStartPromise) return this._proxyStartPromise;
    this._proxyStartPromise = this._startProxyServer().finally(() => {
      this._proxyStartPromise = null;
    });
    return this._proxyStartPromise;
  }

  /** The base URL a session reaches the auto-proxy at: the port plus this process's secret path segment. */
  private _proxyBaseUrl(port: number): string {
    return this._proxyToken ? `http://127.0.0.1:${port}/${this._proxyToken}` : `http://127.0.0.1:${port}`;
  }

  private async _startProxyServer(): Promise<number | null> {
    // Auto-detect gateway config
    const gwConfig = this._readGatewayConfig();
    const gatewayUrl = process.env.GATEWAY_URL || gwConfig?.url;
    const gatewayKey = process.env.GATEWAY_KEY || gwConfig?.key;

    if (!gatewayUrl) {
      this.logger.info('No OpenClaw gateway found — proxy not available');
      return null;
    }

    // Lazy import to avoid circular deps
    const { createProxyHandler } = await import('./proxy/handler.js');
    const proxyHandler = createProxyHandler(undefined, {
      anthropicApiKey: process.env.ANTHROPIC_API_KEY,
      openaiApiKey: process.env.OPENAI_API_KEY,
      geminiApiKey: process.env.GEMINI_API_KEY,
      gatewayUrl,
      gatewayKey,
    });

    // The proxy forwards with the host's provider and gateway credentials, so
    // loopback alone is not enough: any local process could spend them. Each
    // request must carry this process's secret as its first path segment, which
    // only the sessions given _proxyBaseUrl() know, and it is checked before
    // the body is read. Bodies are bounded and, for POST, must be JSON.
    const token = randomBytes(24).toString('hex');
    const expected = Buffer.from(token);
    const refuse = (res: http.ServerResponse, status: number, error: string) => {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Connection', 'close');
      res.end(JSON.stringify({ error }));
    };

    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        const rawUrl = req.url || '/';
        const segment = rawUrl.split('/')[1] ?? '';
        const presented = Buffer.from(segment.split('?')[0]);
        if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
          refuse(res, 401, 'Unauthorized');
          req.destroy();
          return;
        }
        const method = req.method || 'GET';
        if (method !== 'POST' && method !== 'GET' && method !== 'HEAD') {
          refuse(res, 405, 'Method not allowed');
          req.destroy();
          return;
        }
        if (method === 'POST') {
          const contentType = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
          if (contentType !== 'application/json') {
            refuse(res, 415, 'Content-Type must be application/json');
            req.destroy();
            return;
          }
          if (Number(req.headers['content-length'] || 0) > PROXY_MAX_BODY_BYTES) {
            refuse(res, 413, 'Payload too large');
            req.destroy();
            return;
          }
        }
        const chunks: Buffer[] = [];
        let size = 0;
        let aborted = false;
        req.on('data', (chunk: Buffer) => {
          if (aborted) return;
          size += chunk.length;
          if (size > PROXY_MAX_BODY_BYTES) {
            aborted = true;
            refuse(res, 413, 'Payload too large');
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', () => {
          if (aborted) return;
          const httpReq = {
            method,
            url: rawUrl.slice(token.length + 1) || '/',
            headers: req.headers as Record<string, string>,
            json: async () => JSON.parse(Buffer.concat(chunks).toString('utf8')),
          };
          const httpRes = {
            status: (code: number) => {
              res.statusCode = code;
              return httpRes;
            },
            json: (data: unknown) => {
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify(data));
            },
            setHeader: (k: string, v: string) => res.setHeader(k, v),
            write: (data: string) => res.write(data),
            end: () => res.end(),
            flushHeaders: () => res.flushHeaders(),
          };
          proxyHandler(httpReq, httpRes).catch((err) => {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: (err as Error).message }));
          });
        });
      });

      server.listen(0, '127.0.0.1', () => {
        // Shut down while it started: nothing would close it any more.
        if (this._closed) {
          server.close();
          resolve(null);
          return;
        }
        const addr = server.address() as { port: number };
        this._proxyServer = server;
        this._proxyToken = token;
        this._proxyPort = addr.port;
        this.logger.info(`Auto-proxy started on port ${addr.port} (gateway: ${gatewayUrl})`);
        resolve(addr.port);
      });

      server.on('error', (err) => {
        this.logger.error('Failed to start proxy server:', err.message);
        resolve(null);
      });
    });
  }

  // ─── Private ───────────────────────────────────────────────────────────

  /** Names this process has set or deleted since its last save; see savePersistedSessions. */
  private readonly _persistDirty = new Set<string>();

  /** The version of the shared file `persistedSessions` was last read from. */
  private _persistStamp: string | undefined;

  /** Read the shared file again when another process has written it, under this process's unsaved changes. */
  private _refreshPersisted(): void {
    const stamp = persistStamp();
    if (stamp === undefined || stamp === this._persistStamp) return;
    const onDisk = loadPersistedSessions();
    for (const name of this._persistDirty) {
      const entry = this.persistedSessions.get(name);
      if (entry) onDisk.set(name, entry);
      else onDisk.delete(name);
    }
    this.persistedSessions = onDisk;
    this._persistStamp = stamp;
  }

  private _forgetPersisted(name: string): void {
    this.persistedSessions.delete(name);
    this._persistDirty.add(name);
  }

  /** Merge this process's changes into the shared file and adopt the merged view. */
  private _savePersisted(): void {
    if (this._persistDirty.size === 0) return;
    const merged = savePersistedSessions(this.persistedSessions, this._persistDirty, this.logger);
    if (merged) this.persistedSessions = merged;
  }

  /** A turn was answered on the engine the session runs on: the registry entry is that engine's from here on. */
  private _entryMoved(name: string, managed: ManagedSession): void {
    if (!managed.entryOfLeft) return;
    managed.entryOfLeft = undefined;
    this._saveMovedEntry(name, managed);
  }

  /** Put the entry of the engine the session moved to in place of the old one's, which goes even when the new has no id. */
  private _saveMovedEntry(name: string, managed: ManagedSession): void {
    if (managed.skipPersistence) return;
    if (this._managedResumeId(managed)) this._persistSession(name, managed);
    else if (this.persistedSessions.has(name)) {
      this._forgetPersisted(name);
      this._debouncedSave();
    }
  }

  private _persistSession(name: string, managed: ManagedSession): void {
    if (managed.entryOfLeft) return;
    const resumeSessionId = this._managedResumeId(managed);
    if (!resumeSessionId) {
      if (managed.config.engine === 'agy' && this.persistedSessions.has(name)) {
        this._forgetPersisted(name);
        this._debouncedSave();
      }
      return;
    }
    managed.claudeSessionId = resumeSessionId;
    const existing = this.persistedSessions.get(name);
    const { model, resolvedModel, modelOverrides, engine, acpAgent, customEngine, a2aAgent } = managed.config;
    // An alias of Claude Code's own is resumed as named, so it follows the alias. The overrides are not
    // stored: a name one of them maps is kept as the model it stood for.
    const asNamed = (engine ?? 'claude') === 'claude' && !!model && !modelOverrides?.[model];
    this._persistDirty.add(name);
    this.persistedSessions.set(name, {
      name,
      claudeSessionId: resumeSessionId,
      cwd: managed.cwd,
      model: asNamed ? model : resolvedModel || model,
      engine,
      ...(engine === 'acp' && typeof acpAgent === 'string' ? { acpAgent } : {}),
      ...(engine === 'custom' && typeof customEngine === 'string' ? { customEngine } : {}),
      ...(engine === 'a2a' && typeof a2aAgent === 'string' ? { a2aAgent } : {}),
      sandboxMode: managed.config.sandboxMode,
      autoCompactPercent: managed.config.autoCompactPercent,
      chrome: managed.config.chrome,
      claudeAccount: managed.config.claudeAccount,
      ...(managed.config.executor ? { executor: managed.config.executor as ExecutorSpec } : {}),
      ...(managed.config.delegation ? { delegation: managed.config.delegation as DelegationSpec } : {}),
      ...(managed.config.swarm ? { swarm: managed.config.swarm as SwarmSpec } : {}),
      ...(managed.config.fallbackEngines?.length ? { fallbackEngines: managed.config.fallbackEngines } : {}),
      ...(managed.failover && managed.failover.current !== 0
        ? { failoverPrimary: fallbackLabel(managed.failover.ring[0]) }
        : {}),
      ...(managed.session instanceof PersistentAcpSession ? { acpTotals: managed.session.reportedTotals } : {}),
      originalCreated: existing?.originalCreated || managed.created,
      lastResumed: new Date().toISOString(),
      lastActivity: managed.lastActivity,
    });
    this._debouncedSave();
  }

  // ─── PID Tracking ──────────────────────────────────────────────────────

  private static PID_FILE = path.join(os.homedir(), '.openclaw', 'session-pids.json');

  /** Keep an ACP session's totals up to its last turn, a failed one included, before it goes. */
  private _saveAcpTotals(name: string): void {
    const session = this.sessions.get(name)?.session;
    if (!(session instanceof PersistentAcpSession) || !session.agentSessionId) return;
    this._acpTotals.delete(session.agentSessionId);
    this._acpTotals.set(session.agentSessionId, session.reportedTotals);
    if (this._acpTotals.size > ACP_TOTALS_KEPT) this._acpTotals.delete(this._acpTotals.keys().next().value!);
    const entry = this.persistedSessions.get(name);
    if (!entry || entry.claudeSessionId !== session.agentSessionId) return;
    this.persistedSessions.set(name, { ...entry, acpTotals: session.reportedTotals });
    this._persistDirty.add(name);
    this._debouncedSave();
  }

  /** Take a session out of memory, with the goal adapter listening to it. */
  private _removeSession(name: string): void {
    this._saveAcpTotals(name);
    this._detachEngine(name);
    this.sessions.delete(name);
    // Off the standing forum; its mail waits for a session under the name (a restart, a resume).
    this._messaging.leave(name);
  }

  /** What is bound to the session's engine process: its goals, and its workspace waits and holds, whatever its turn is doing. */
  private _detachEngine(name: string): void {
    this._heldGoals.get(name)?.detach();
    this._heldGoals.delete(name);
    this._workspaceLocks.releaseSession(name);
    this._claudeGoals.get(name)?.detach();
    this._claudeGoals.delete(name);
    this._nativeGoals.get(name)?.adapter.detach?.();
    this._nativeGoals.delete(name);
  }

  /**
   * Starts the session's engine again under the same session: a new tool list, or
   * a model its engine switches to only by restarting. The old process stops first
   * and the new one resumes its conversation. What the old one counted stays the
   * session's (the spend its cap reads, its turns and tokens), as do its
   * conversation record, its executor and delegates, and its failover state. When
   * the new start fails, the old configuration (`rollback`) is started again the
   * same way; without one the session stays, its engine stopped. The caller holds
   * the send chain, so no turn goes to the engine that is being replaced.
   */
  private async _restartEngine(
    name: string,
    managed: ManagedSession,
    config: Partial<SessionConfig> & { name?: string },
    rollback?: Partial<SessionConfig> & { name?: string },
  ): Promise<SessionInfo> {
    const old = managed.session;
    const oldPid = old.pid;
    let spent = 0;
    try {
      const total = old.getCost()?.totalUsd;
      spent = Number.isFinite(total) ? total : 0;
    } catch {
      // An engine that cannot price its turns has spent nothing we can count.
    }
    const counted = old.getStats();
    this._detachEngine(name);
    old.stop();
    const adopt = (fresh: ManagedSession): void => {
      // Once the engine is replaced, not before: until then the session's totals still read the old one.
      if (managed.session === old) retire((managed.restarted ??= emptyRetired()), counted, spent);
      managed.session = fresh.session;
      managed.config = fresh.config;
      managed.claudeSessionId = fresh.claudeSessionId;
      managed.lastActivity = fresh.lastActivity;
      managed.cannotCompact = undefined;
      if (fresh.versionRead) managed.versionRead = fresh.versionRead;
      else delete managed.versionRead;
      if (fresh.account) managed.account = fresh.account;
      else delete managed.account;
    };
    const replaces = { managed, adopt };
    try {
      return await this._startReservedSession(name, config, () => undefined, replaces);
    } catch (err) {
      if (!rollback || err instanceof SessionStoppedError) throw err;
      try {
        await this._startReservedSession(name, rollback, () => undefined, replaces);
      } catch (rollbackErr) {
        this.logger.error(`Rollback also failed for '${name}':`, rollbackErr);
        this._removeSession(name);
      }
      throw err;
    } finally {
      if (oldPid !== undefined && oldPid !== managed.session.pid) this._pidMarks.delete(oldPid);
    }
  }

  /**
   * Start the session's engine again when its process has exited (a crash, a kill, out of memory), before
   * work that needs it: on the same conversation, or, where that cannot be resumed, on a new one that gets
   * the session's record of it with its next message. The caller holds the send chain. A start that fails
   * leaves the session as it was, for the next call to try again; the circuit breaker bounds that.
   */
  private async _reviveEngine(name: string, managed: ManagedSession): Promise<void> {
    if (managed.session.isReady) return;
    this._checkBudgets(name, managed);
    const interrupts = managed.interrupts ?? 0;
    const engine = this._engineOf(managed);
    // A session that keeps no transcript (noSessionPersistence) cannot be resumed.
    const own = managed.config.noSessionPersistence ? undefined : this._managedResumeId(managed);
    // Before its first turn the session still is what it was started on: a conversation to resume or fork.
    const resumeSessionId = own ?? (managed.transcript?.entries.length ? undefined : managed.config.resumeSessionId);
    const carried =
      !resumeSessionId && managed.transcript?.entries.length
        ? renderHandoff(managed.transcript, {
            engine,
            model: managed.config.resolvedModel || managed.config.model,
            cwd: managed.cwd,
          }).text
        : undefined;
    this.logger.warn(`[SessionManager] ${name}: its ${engine} process has exited; starting it again`);
    try {
      await this._restartEngine(name, managed, {
        ...managed.config,
        name,
        resumeSessionId,
        // The conversation is the session's own by now: not forked or given an id a second time.
        ...(own ? { forkSession: false, customSessionId: undefined } : {}),
      });
    } catch (err) {
      if (err instanceof SessionStoppedError) throw err;
      throw new Error(
        `the ${engine} process of session '${name}' has exited and could not be started again: ${(err as Error).message}`,
        { cause: err },
      );
    }
    managed.pendingHandoff ??= carried;
    // Interrupted while the engine started: what was to run on it does not.
    if ((managed.interrupts ?? 0) !== interrupts) throw new Error(managed.halted ?? interruptedReason(name));
  }

  private _forgetPid(name: string): void {
    const pid = this._activePids.get(name);
    if (pid !== undefined) this._pidMarks.delete(pid);
    this._activePids.delete(name);
  }

  private _savePids(): void {
    try {
      const file = SessionManager.PID_FILE;
      const saved = withFileLock(
        `${file}.lock`,
        () => {
          // The PID file is host-shared: any SessionManager (gateway, dashboard,
          // standalone test runner) writes here. We MUST NOT overwrite entries
          // owned by another live SessionManager process — that would erase its
          // record of pids it spawned, and after a crash of that process no
          // cleanup would find them.
          let existing: Record<string, unknown> = {};
          try {
            existing = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
          } catch {
            /* missing or malformed — start fresh */
          }
          const merged: Record<string, unknown> = {};
          // Keep entries from OTHER LIVE owners untouched. An entry whose
          // ownerPid is a dead process stays while the engine it records
          // runs: the owner may have crashed after this process started, and
          // the next SessionManager's _cleanupOrphanedPids finds the engine
          // by it. The others are stale bookkeeping — drop them so the file
          // doesn't grow unboundedly across server restarts.
          for (const [key, raw] of Object.entries(existing)) {
            if (typeof raw === 'number') continue; // legacy format — drop on first save
            const entry = raw as Partial<PidEntry>;
            if (typeof entry.pid !== 'number' || typeof entry.ownerPid !== 'number') continue;
            if (entry.ownerPid === process.pid) continue; // ours; we're about to rewrite
            try {
              process.kill(entry.ownerPid, 0);
            } catch {
              if (!this._isRecordedProcess(entry.pid, entry)) continue;
            }
            merged[key] = entry;
          }
          // Add OUR current entries
          const now = new Date().toISOString();
          for (const [name, pid] of this._activePids) {
            const entry: PidEntry = { name, pid, ownerPid: process.pid, since: now, ...this._pidMarks.get(pid) };
            merged[`${process.pid}:${name}`] = entry;
          }
          const tmp = `${file}.${process.pid}.tmp`;
          fs.writeFileSync(tmp, JSON.stringify(merged));
          fs.renameSync(tmp, file);
        },
        { createParent: true },
      );
      if (!saved.ok) this.logger.warn(`PID file not updated: ${saved.error}`);
    } catch {
      /* best effort */
    }
  }

  /**
   * Verify that a PID still belongs to the recorded process before killing it, not to one that got the
   * PID later. The start time decides where it was recorded: a CLI may change its command line, and the
   * user's own agent in a terminal has one like it. Without it, the command line, or a known coding CLI.
   */
  private _isRecordedProcess(pid: number, { command: recordedCommand, started }: Partial<PidEntry>): boolean {
    const startedNow = started === undefined ? undefined : processStarted(pid);
    if (started !== undefined && startedNow !== undefined) {
      return Math.abs(startedNow - started) <= PROCESS_START_SLACK_MS;
    }
    // Match known CLI binaries by basename to avoid false positives
    // (e.g., 'agent' must not match 'ssh-agent' or 'gpg-agent')
    // Anchor each name to executable/path position ((?:^|[/\s])name(?:[\s/]|$))
    // so a hyphenated lookalike ('vim claude-notes.md', 'ssh-agent') can never
    // match, while the real binary ('claude', '/usr/local/bin/claude',
    // 'node /x/claude/cli.js') still does. \b alone treated '-' as a boundary.
    // Built from ENGINE_BINARY_NAMES rather than restated here: this list had
    // fallen a binary behind (no `grok`), and the failure is silent — an orphan
    // that matches nothing is logged as "alive but not a known CLI" and left
    // running for the life of the machine.
    const knownPatterns = [
      ...ENGINE_BINARY_NAMES.map((bin) => new RegExp(`(?:^|[/\\s])${bin}(?:[\\s/]|$)`)),
      /(?:^|\/)agent(?:[\s/]|$)/, // 'agent' only as executable/after a slash (not ssh-agent)
    ];
    const cmd = processCommand(pid);
    if (cmd === undefined) return false; // ps failed — process likely dead or not accessible
    // The same command line as when it was recorded: the process itself, not a
    // recycled pid — whatever binary it runs.
    if (recordedCommand && cmd === recordedCommand) return true;
    return knownPatterns.some((pattern) => pattern.test(cmd));
  }

  private _cleanupOrphanedPids(): void {
    try {
      if (!fs.existsSync(SessionManager.PID_FILE)) return;
      const data = JSON.parse(fs.readFileSync(SessionManager.PID_FILE, 'utf8')) as Record<string, unknown>;
      for (const [key, raw] of Object.entries(data)) {
        // Resolve entry shape: legacy = number; current = PidEntry.
        let pid: number;
        let ownerPid: number | null;
        let entry: Partial<PidEntry> = {};
        if (typeof raw === 'number') {
          pid = raw;
          ownerPid = null; // unknown owner — treat conservatively (skip kill)
        } else if (raw && typeof raw === 'object') {
          entry = raw as Partial<PidEntry>;
          if (typeof entry.pid !== 'number') continue;
          pid = entry.pid;
          ownerPid = typeof entry.ownerPid === 'number' ? entry.ownerPid : null;
        } else {
          continue;
        }
        const name = entry.name ?? key;
        // Cross-process safety: if this PID has a known owner SessionManager
        // and that owner is still alive, the child is NOT an orphan — it's
        // owned by another live manager. Only kill if owner is dead or unknown
        // AND the conservative legacy-format path has been ruled out.
        if (ownerPid !== null && ownerPid !== process.pid) {
          let ownerAlive = false;
          try {
            process.kill(ownerPid, 0);
            ownerAlive = true;
          } catch {
            /* owner dead */
          }
          if (ownerAlive) {
            this.logger.info(`PID ${pid} (session: ${name}) owned by live SessionManager pid=${ownerPid} — skipping`);
            continue;
          }
        } else if (ownerPid === null) {
          // Legacy format with no owner info — too risky to kill if a host
          // shares the file across managers. Skip; the entry will be cleaned
          // up on the next save (read-merge-write drops legacy format).
          this.logger.info(`PID ${pid} (session: ${name}) is legacy-format (no ownerPid) — skipping kill`);
          continue;
        }
        try {
          process.kill(pid, 0); // check if alive
          // Alive — but verify it's the recorded process, not a recycled PID
          if (!this._isRecordedProcess(pid, entry)) {
            this.logger.info(`PID ${pid} (session: ${name}) is alive but not the recorded process — skipping kill`);
            continue;
          }
          this.logger.info(`Killing orphaned process ${pid} (session: ${name})`);
          // Graceful shutdown: SIGTERM first
          try {
            process.kill(-pid, 'SIGTERM');
          } catch {
            /* group kill failed */
          }
          try {
            process.kill(pid, 'SIGTERM');
          } catch {
            /* individual kill failed */
          }
          // Give process time to shut down, then SIGKILL
          const orphanSigkill = setTimeout(() => {
            try {
              process.kill(pid, 0);
              process.kill(-pid, 'SIGKILL');
            } catch {
              /* already dead or group kill failed */
            }
            try {
              process.kill(pid, 0);
              process.kill(pid, 'SIGKILL');
            } catch {
              /* already dead */
            }
          }, STOP_SIGKILL_DELAY_MS);
          orphanSigkill.unref(); // force-kill fallback must not keep the loop alive
        } catch {
          // Process already dead — nothing to do
        }
      }
    } catch {
      /* file doesn't exist or parse error */
    }
    // Clear the PID file
    this._savePids();
  }

  // Circuit breaker is delegated to this._circuitBreaker (src/circuit-breaker.ts)

  private _getSession(name: string): ManagedSession {
    const managed = this.sessions.get(name);
    if (!managed) throw new Error(`Session '${name}' not found`);
    return managed;
  }

  private _toSessionInfo(name: string, managed: ManagedSession): SessionInfo {
    const stats = withRetired(managed.session.getStats(), this._retiredOf(managed));
    const resumeSessionId = this._managedResumeId(managed);
    if (resumeSessionId) managed.claudeSessionId = resumeSessionId;
    const costUsd = this._spentUsd(managed);
    // What the engine says it runs, when that is a model and not a placeholder label.
    const configured = managed.config.resolvedModel || managed.config.model;
    const said = this._reportedModel(managed);
    const reported = said && said !== configured && !/-default$/.test(said) ? said : undefined;
    const info: SessionInfo = {
      name,
      engine: (managed.config.engine || 'claude') as EngineType,
      claudeSessionId: resumeSessionId,
      created: managed.created,
      cwd: managed.cwd,
      model: configured,
      ...(reported ? { reportedModel: reported } : {}),
      paused: false,
      stats,
      costUsd: Math.round(costUsd * 10000) / 10000,
      ...(managed.account ? { claudeAccount: managed.account } : {}),
    };
    if (managed.config.maxBudgetUsd) {
      info.budgetUsd = managed.config.maxBudgetUsd;
      info.budgetExhausted =
        managed.budgetExhausted || isBudgetExceeded(this._treeSpentUsd(name, managed), managed.config.maxBudgetUsd);
    }
    const spec = managed.config.executor as ExecutorSpec | undefined;
    if (spec) {
      const session = executorSessionName(name);
      const executor = this.sessions.get(session);
      const model = executor ? executor.config.resolvedModel || executor.config.model : spec.model;
      info.executor = {
        session,
        engine: spec.engine,
        ...(model ? { model } : {}),
        ...(executor ? { costUsd: Math.round(this._spentUsd(executor) * 10000) / 10000 } : {}),
      };
    }
    if (managed.config.executorOf) info.executorOf = managed.config.executorOf;
    if (managed.config.delegatedBy) info.delegatedBy = managed.config.delegatedBy;
    if (managed.config.swarmOf) info.swarmOf = managed.config.swarmOf;
    if (managed.config.swarm) {
      const swarm = this.swarmStatus(name);
      if (swarm) info.swarm = swarm;
    }
    const delegates: NonNullable<SessionInfo['delegates']> = this._delegatesOf(name).map((child) => {
      const d = this._delegateInfo(name, { kind: 'session', agent: this._agentName(name, child), session: child });
      return {
        agent: d.agent,
        session: d.session!,
        engine: d.engine!,
        ...(d.model ? { model: d.model } : {}),
        running: d.status === 'running',
        costUsd: d.costUsd,
      };
    });
    // The modes it delegated as runs, as `delegate_list` lists them.
    for (const [agent, run] of managed.delegateRuns ?? []) {
      const task = run.task;
      delegates.push({
        agent,
        ...(run.runId ? { runId: run.runId } : {}),
        mode: run.verb,
        status: task.done ? task.done.status : 'running',
        running: !task.done,
        costUsd: this._delegateSpentUsd(name, { kind: 'run', agent, run }),
      });
    }
    if (delegates.length) info.delegates = delegates;
    if (managed.failover?.records.length) info.failovers = managed.failover.records.map((r) => ({ ...r }));
    return info;
  }

  /**
   * A model name as the session's engine is handed it: the caller's override, else the registry's alias resolved.
   * An alias chain of agy (`agy-flash`, `agy-pro`) reaches the agy session as named: which model of the chain it
   * runs on depends on what the sign-in offers, which only the session reads (`agy models`).
   */
  private _resolveModel(alias: string, overrides?: Record<string, string>, engine?: EngineType): string {
    if (overrides?.[alias]) return overrides[alias];
    if (engine === 'agy' && Object.hasOwn(AGY_ALIAS_CHAINS, alias.replace(/^agy\//, ''))) return alias;
    return resolveAlias(alias);
  }

  private _managedResumeId(managed: ManagedSession): string | undefined {
    return (
      this._sessionResumeId(managed.config.engine, managed.session) ||
      this._storedResumeId(managed.config.engine, managed.claudeSessionId)
    );
  }

  /**
   * Return only IDs that can actually resume the engine. Agy and Codex expose
   * harvested conversation/thread IDs; their BaseOneShot sessionId values are
   * synthetic wrapper identifiers and must never be persisted for resume.
   */
  private _sessionResumeId(engine: EngineType | undefined, session: ISession): string | undefined {
    if (engine === 'agy') {
      const conversationId = (session as { conversationId?: string }).conversationId;
      return isAgyConversationId(conversationId) ? conversationId : undefined;
    }
    if (engine === 'codex') {
      return (session as { threadId?: string }).threadId;
    }
    // `sessionId` on a codex-app session is a label of ours; `thread/resume`
    // needs the app-server's own thread id, and silently opened a new thread
    // when handed the label.
    if (engine === 'codex-app') {
      return (session as { codexThreadId?: string }).codexThreadId;
    }
    // Likewise an ACP session's `sessionId` is ours; the agent resumes its own.
    if (engine === 'acp') {
      return (session as { agentSessionId?: string }).agentSessionId;
    }
    // An A2A session's conversation is the remote agent's context.
    if (engine === 'a2a') {
      return (session as { a2aContextId?: string }).a2aContextId;
    }
    return session.sessionId;
  }

  private _storedResumeId(engine: EngineType | undefined, id: string | undefined): string | undefined {
    if (engine === 'agy') return isAgyConversationId(id) ? id : undefined;
    if (engine === 'codex') return isOneShotLabel(id) ? undefined : id;
    if (engine === 'grok' || engine === 'cursor' || engine === 'opencode') {
      return isOneShotLabel(id) ? undefined : id;
    }
    if (engine === 'codex-app') return id && !id.startsWith('codex-app-') ? id : undefined;
    if (engine === 'acp') return id && !id.startsWith('acp-') ? id : undefined;
    if (engine === 'a2a') return id && !id.startsWith('a2a-') ? id : undefined;
    return id;
  }

  private _listMdFiles(dir: string): AgentInfo[] {
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.md'))
      .map((f) => {
        const content = fs.readFileSync(path.join(dir, f), 'utf8');
        return { name: f.replace('.md', ''), file: f, description: frontmatterValue(content, 'description') };
      });
  }

  private _createSession(engine: EngineType, config: SessionConfig): ISession {
    // A `customEngine` given as a preset id is expanded here, once, so every
    // consumer downstream sees a config object rather than having to know both
    // shapes. An unknown id throws instead of falling through to the default
    // engine, which would silently run something the caller did not ask for.
    if (typeof config.customEngine === 'string') {
      config = { ...config, customEngine: resolveCustomEngine(config.customEngine) };
    }
    switch (engine) {
      case 'gemini':
        return new PersistentGeminiSession(config, process.env.GEMINI_BIN);
      case 'agy':
        return new PersistentAgySession(config, process.env.AGY_BIN);
      case 'codex':
        return new PersistentCodexSession(config, process.env.CODEX_BIN);
      case 'codex-app':
        return new PersistentCodexAppServerSession(config, process.env.CODEX_BIN);
      case 'cursor':
        return new PersistentCursorSession(config, process.env.CURSOR_BIN);
      case 'grok':
        return new PersistentGrokSession(config, process.env.GROK_BIN);
      case 'opencode':
        return new PersistentOpencodeSession(config, process.env.OPENCODE_BIN);
      case 'custom':
        if (!config.customEngine) throw new Error('customEngine config is required for engine type "custom"');
        return new PersistentCustomSession(config);
      case 'acp':
        return new PersistentAcpSession(config);
      case 'a2a':
        return new PersistentA2aSession(config);
      case 'claude':
        return new PersistentClaudeSession(config, this.pluginConfig.claudeBin);
      default:
        throw new Error(`unknown engine '${String(engine)}'`);
    }
  }

  // ─── Council ──────────────────────────────────────────────────────────
  //
  // The council's lifecycle belongs to the run kernel now. What used to live
  // here — a `Map` of live `Council` objects, a 30-minute TTL timer per entry,
  // and a `councilList` that regex-scraped markdown transcripts to see runs from
  // other processes — is gone. A council is a one-node workflow; its state is
  // the run record, which is durable, cross-process, and does not evaporate.
  //
  // What still needs a live object is `abort`: it has to reach the `Council`
  // instance that is running right now, which the kernel publishes for the
  // duration of the node. `inject` does not: it is a post on the run's forum,
  // which any process can write and the council reads at its next round.
  //
  // A council run's council node is `main` (`council_start`), `council` (the
  // workflow template) or whatever a spec calls it; `councilNodeId` finds it.

  async councilStart(
    task: string,
    config: CouncilConfig,
    opts: { forum?: WorkflowSpec['forum'] } = {},
  ): Promise<CouncilSession> {
    const runId = `council-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const { agents, secrets } = splitAgentSecrets(config.agents);
    const record = await this.kernel.start(
      legacyCouncilWorkflow({
        task,
        cwd: config.projectDir,
        agents,
        maxRounds: config.maxRounds,
        timeoutMs: config.agentTimeoutMs,
        maxTurnsPerAgent: config.maxTurnsPerAgent,
        maxBudgetUsd: config.maxBudgetUsd,
        defaultPermissionMode: config.defaultPermissionMode,
        forum: opts.forum,
        logger: this.logger,
      }),
      { runId, cwd: config.projectDir, secrets: { agentCustomEngines: secrets } },
    );
    return toCouncilSession(record);
  }

  councilStatus(id: string): CouncilSession | undefined {
    const record = loadRun(id);
    if (!record || !councilNodeId(record)) return undefined;
    return toCouncilSession(record);
  }

  /**
   * Every council this machine has run, newest first.
   *
   * Cross-process visibility used to come from scraping `~/.openclaw/council-logs/*.md`
   * with a regex and fabricating a stub session with no responses and an empty
   * config. Runs are stored records now, so the dashboard sees the real thing.
   */
  councilList(): CouncilSession[] {
    return this.kernel
      .list({ workflow: 'council' })
      .map((r) => loadRun(r.runId))
      .filter((r): r is RunRecord => Boolean(r))
      .map(toCouncilSession);
  }

  /** Used by embedded-server to subscribe to a council's event stream. */
  getCouncil(id: string): Council | undefined {
    return this._councilHandle(id);
  }

  /** The `Council` a run's council node published in this process, if it is running here. */
  private _councilHandle(id: string, record: RunRecord | undefined = loadRun(id)): Council | undefined {
    const nodeId = record ? councilNodeId(record) : undefined;
    return nodeId ? this.kernel.handle<Council>(id, nodeId) : undefined;
  }

  /**
   * Abort a council running in this process. One that is not — finished, or
   * running elsewhere — is left alone and the result says so: its worktrees are
   * either awaiting accept/reject or in use by the process that runs it.
   */
  councilAbort(id: string): { aborted: boolean; state?: RunState; reason?: string } {
    // Cancel the run first so the kernel stops advancing, then abort the engine
    // so the current round tears down its worktrees.
    const live = this._councilHandle(id);
    if (this.kernel.cancel(id)) {
      live?.abort();
      return { aborted: true };
    }
    const record = loadRun(id);
    if (!record) throw new Error(`Council '${id}' not found`);
    return {
      aborted: false,
      state: record.state,
      reason: `Council '${id}' is ${record.state} and not running in this process — nothing was aborted`,
    };
  }

  /**
   * Post the user's message on the council's run forum. Every seat's next round
   * prompt carries it (`## User Injection`), and a seat running now on an exposed
   * forum is pushed it. It works from any process, is kept with the run, and
   * adds to earlier messages rather than replacing them.
   */
  councilInject(id: string, message: string): { postId: string } {
    const record = loadRun(id);
    const nodeId = record ? councilNodeId(record) : undefined;
    if (!record || !nodeId) throw new Error(`Council '${id}' not found`);
    if (isTerminalRunState(record.state)) {
      throw new Error(
        `Council '${id}' is ${record.state}: it opens no further round, so there is nothing to inject into`,
      );
    }
    // Only the node the run is on reads it: running, or pending for a resume to
    // carry on (a run that has not started is at its first node). Once the run
    // has moved on, a later node's start cuts the message off from the council.
    const at = record.currentNode ?? record.spec.nodes[0]?.id;
    const state = record.nodes[nodeId]?.state;
    if (at !== nodeId || (state !== 'running' && state !== 'pending')) {
      throw new Error(
        `Council '${id}': its council has finished and the run is at '${at ?? '?'}', so no further round reads this`,
      );
    }
    return { postId: councilInjectPost(record, message).id };
  }

  async councilReview(id: string): Promise<CouncilReviewResult> {
    const result = await this._councilForPostProcessing(id).review();
    const record = loadRun(id);
    return { ...result, forumReviews: record ? councilReviewsOf(record) : [] };
  }

  async councilAccept(id: string): Promise<CouncilAcceptResult> {
    const result = await this._councilForPostProcessing(id).accept();
    this._recordCouncilDecision(id, 'accepted');
    return result;
  }

  async councilReject(id: string, feedback: string): Promise<CouncilRejectResult> {
    const result = await this._councilForPostProcessing(id).reject(feedback);
    this._recordCouncilDecision(id, 'rejected');
    return result;
  }

  /**
   * Write the decision onto the run, which is where `council_status` reads it.
   * The `Council` that took it is usually rebuilt from the record and dropped,
   * so its own status would go nowhere.
   */
  private _recordCouncilDecision(id: string, status: 'accepted' | 'rejected'): void {
    const record = loadRun(id);
    // A council live in this process carries the status on its own session.
    if (this._councilHandle(id, record)) return;
    let recorded = false;
    let why = 'the run has not finished';
    try {
      const nodeId = record ? councilNodeId(record) : undefined;
      recorded = nodeId
        ? this.kernel.amendFinishedNode(id, nodeId, { councilStatus: status }, `council ${status}`)
        : false;
    } catch (err) {
      why = (err as Error).message;
    }
    if (!recorded) this.logger.warn(`[council] ${id}: ${status}, but the status could not be recorded (${why})`);
  }

  /**
   * A `Council` for review / accept / reject.
   *
   * These three act on the git state a finished council left behind — branches,
   * worktrees, plan.md — so they do not need the instance that produced it, only
   * one pointed at the same project directory. Reconstructing from the run
   * record is what makes them work after a restart, which the in-memory map made
   * impossible.
   */
  private _councilForPostProcessing(id: string): Council {
    const record = loadRun(id);
    const live = this._councilHandle(id, record);
    if (live) return live;
    if (!record || !councilNodeId(record)) throw new Error(`Council '${id}' not found`);
    const session = toCouncilSession(record);
    const council = new Council(session.config, this, this.logger);
    council.adoptSession(session);
    return council;
  }

  // ─── Fan-out (parallel multi-engine task, no consensus) ────────────────
  //
  // Also a one-node workflow. This is the mode the old design failed hardest:
  // a fan-out wrote nothing to disk at all, so 30 minutes after it finished
  // `fanoutStatus` threw "not found" and the results were simply gone.

  /**
   * Start a fan-out: run the task across N engine/model agents in parallel and
   * collect their answers (optional synthesis). Runs in the background; poll
   * with fanoutStatus. Distinct from council — no rounds, votes, or worktrees.
   */
  async fanoutStart(config: FanoutConfig): Promise<FanoutSession> {
    if (!config.agents?.length) throw new Error('fanoutStart: at least one agent is required');
    const names = config.agents.map((a) => a.name);
    if (new Set(names).size !== names.length) {
      throw new Error('fanoutStart: agent names must be unique (they form session names)');
    }
    const runId = `fanout-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const { agents, secrets } = splitAgentSecrets(config.agents);
    const record = await this.kernel.start(
      legacyFanoutWorkflow({
        task: config.task,
        cwd: config.projectDir,
        agents,
        synthesize: config.synthesize,
        synthesisEngine: config.synthesisEngine,
        synthesisModel: config.synthesisModel,
        synthesisAcpAgent: config.synthesisAcpAgent,
        synthesisA2aAgent: config.synthesisA2aAgent,
        synthesisPermissionMode: config.synthesisPermissionMode,
        maxTurnsPerAgent: config.maxTurnsPerAgent,
        maxBudgetUsd: config.maxBudgetUsd,
        timeoutMs: config.agentTimeoutMs,
        ...(config.forum ? { forum: config.forum } : {}),
        ...(config.workspaceLock ? { workspaceLock: normalizeWorkspaceLock(config.workspaceLock) } : {}),
      }),
      { runId, cwd: config.projectDir, secrets: { agentCustomEngines: secrets } },
    );
    return toFanoutSession(record);
  }

  fanoutStatus(id: string): FanoutSession {
    const record = loadRun(id);
    if (!record) throw new Error(`Fanout '${id}' not found`);
    return toFanoutSession(record);
  }

  fanoutAbort(id: string): void {
    if (!loadRun(id)) throw new Error(`Fanout '${id}' not found`);
    this.kernel.cancel(id);
    this.kernel.handle<Fanout>(id, LEGACY_NODE)?.abort();
  }

  // ─── Messages (cross-session) — on the standing forum, through Messaging ────
  //
  // Only plain sessions take part. A session a run's mode started (`ownerRunId`) belongs to that run:
  // it is not on the standing forum, a broadcast and `team_list` pass it over, and a message to or
  // from it is refused with the way to reach it, the run's forum.

  /** What messaging needs of this manager. */
  private get _messagingHost(): MessagingHost {
    return {
      state: (name) => {
        const m = this.sessions.get(name);
        if (!m || !m.session.isReady) return 'absent';
        const running = (m.session as { turnRunning?: boolean }).turnRunning;
        return !m.sendChain && !m.orchestration && !(running ?? m.session.isBusy) ? 'idle' : 'busy';
      },
      canSteer: (name) => typeof this.sessions.get(name)?.session.deliverMidTurn === 'function',
      steer: (name, text) => this.deliverMidTurn(name, text),
      startTurn: (name) => this._deliverInboxTurn(name, ''),
      describe: (name) => {
        const m = this.sessions.get(name);
        return m ? { engine: this._engineOf(m), readOnly: readsOnly(m.config) } : undefined;
      },
    };
  }

  /** A session a run's mode started is reached through the run's forum, not the cross-session tools. */
  private _refuseRunSession(name: string): void {
    const runId = this.sessions.get(name)?.config.ownerRunId;
    if (runId) {
      throw new Error(`Session '${name}' belongs to run ${runId}: use workflow_forum post on run ${runId} instead`);
    }
  }

  /**
   * Hand `text` to the named session's turn in flight (`ISession.deliverMidTurn`).
   * False when there is no such session, no turn in flight, or the engine has no
   * way in mid-turn. What is delivered joins the session's handoff record as a
   * user turn, since the engine now holds it as one.
   */
  async deliverMidTurn(name: string, text: string): Promise<boolean> {
    const managed = this.sessions.get(name);
    if (!managed?.session.deliverMidTurn) return false;
    const ok = await managed.session.deliverMidTurn(text).catch(() => false);
    if (ok) {
      managed.transcript ??= newTranscript();
      recordExchange(managed.transcript, 'user', text);
    }
    return ok;
  }

  /**
   * A turn for the messages waiting for a session — capped, written to the run
   * ledger and kept in the handoff record like any other — that nobody waits on.
   * Resolves once the turn reaches the engine; a refusal before that (spend cap,
   * session stopped) rejects, and the messages keep waiting. A failure after it
   * belongs to the turn and is recorded with it.
   */
  private _deliverInboxTurn(name: string, text: string): Promise<void> {
    return new Promise((resolve, reject) => {
      let dispatched = false;
      this._sendOrOrchestrate(name, text, {}, () => {
        dispatched = true;
        resolve();
      }).then(
        () => resolve(),
        (err: Error) => {
          if (!dispatched) reject(err);
          else this.logger.warn(`[SessionManager] message turn on '${name}' failed: ${err.message}`);
        },
      );
    });
  }

  /** The plain sessions of this manager (on the standing forum). */
  private _plainSessions(): string[] {
    return [...this.sessions.keys()].filter(
      (n) => !this.sessions.get(n)?.config.ownerRunId && this._messaging.isMember(n),
    );
  }

  /**
   * A message from one plain session to another — a session of this manager, or anyone else on the
   * standing forum (a session of another clawo process, an agent in a terminal) — or with `*` to
   * every other plain session here. `delivered`: a recipient got it now; `queued`: a recipient's copy waits.
   */
  async sessionSendTo(
    from: string,
    to: string,
    message: string,
    summary?: string,
  ): Promise<{ delivered: boolean; queued: boolean }> {
    if (!this.sessions.has(from)) throw new Error(`Sender session '${from}' not found`);
    this._refuseRunSession(from);
    const sender = this._messaging.memberName(from);
    if (!sender) throw new Error(`Session '${from}' is not on the standing forum`);
    let recipients: string[];
    if (to === '*') {
      recipients = this._plainSessions()
        .filter((n) => n !== from)
        .map((n) => this._messaging.memberName(n)!)
        .filter(Boolean);
    } else {
      if (to === from) throw new Error(`Session '${from}' cannot send a message to itself`);
      if (this.sessions.has(to)) this._refuseRunSession(to);
      const member = this._messaging.resolve(to);
      if (!member || member === sender) throw new Error(`Target session '${to}' not found`);
      recipients = [member];
    }
    if (recipients.length === 0) return { delivered: false, queued: false };
    // The orchestrator's send, not an agent's: no rate cap.
    const r = await this._messaging.sendAndDeliver(
      { from: sender, to: recipients, text: message, summary },
      { admit: false },
    );
    return { delivered: r.delivered.length > 0, queued: r.queued.length > 0 };
  }

  /** The messages sent to a session, unread only by default. Writes nothing. */
  sessionInbox(name: string, unreadOnly = true): InboxMessage[] {
    return this._messaging.inbox(name, unreadOnly);
  }

  /** Hand a session its waiting messages now; a run's session has none. */
  async sessionDeliverInbox(name: string): Promise<number> {
    if (!this.sessions.has(name)) throw new Error(`Session '${name}' not found`);
    if (this.sessions.get(name)?.config.ownerRunId) return 0;
    return this._messaging.deliverNow(name);
  }

  /** The messaging of this manager: the standing forum and its deliveries. */
  get messaging(): Messaging {
    return this._messaging;
  }

  // ─── Ultraplan ────────────────────────────────────────────────────────
  //
  // A one-node workflow. What is gone: a `Map` of results, and an inline
  // 30-minute timer that doubled as the timeout — a plan still running when the
  // TTL fired was rewritten as `error: 'Timed out (TTL expired)'` and then
  // deleted, so a long plan could be destroyed by its own eviction timer. The
  // node's `timeoutMs` is the timeout now, and the record does not expire.

  private _kernel: RunKernel | null = null;
  /**
   * Deferreds resolved by the `autoloop` node once its engine is up, so
   * `autoloopStart` can return the Planner session name the caller expects
   * without polling.
   */
  /**
   * Deferreds resolved by the `autoloop` node once its engine is up.
   *
   * Keyed by the start's tag rather than its run id. A run id gets reused — a
   * start that failed frees it for a retry — so keying on the id let a dying
   * start settle, or clear, the retry's deferred instead of its own, and the
   * retry then waited forever for a signal with nowhere to land.
   */
  private _autoloopReady = new Map<
    string,
    { resolve: (v: { plannerSession: string; state: AutoloopState }) => void; reject: (e: Error) => void }
  >();
  /** Planner replies of waiting `autoloopChat` calls, per run dispatcher, by `msg_id`. */
  private readonly _chatReplies = new WeakMap<ClaudeAgentDispatcher, Map<string, string>>();
  /**
   * Run ids with a start in flight — the window between "run created" and
   * "engine up". Deleting inside it would drop the run while its Planner
   * session is still being created, orphaning a session that finishes a moment
   * later with nothing pointing at it.
   */
  private _autoloopStarting = new Map<string, string>();
  /** Latest role selection per run, published into the node payload. */
  private _autoloopSelection = new Map<string, unknown>();
  /** Role rebinds applied in each live run, published so a resume keeps them. */
  private _autoloopRoleBindings = new Map<string, AutoloopRoleBindings>();
  /** Per-run checkpoint refreshers, registered by the autoloop node executor. */
  private _autoloopPublishers = new Map<string, () => boolean>();

  /**
   * `forum` (default on): the planner is `planner` on the run's forum. It asks
   * the user there (`ASK @user: …`) when something must be decided, and the
   * caller answers with `workflow_forum` `post`, which reaches a planner whose
   * engine takes input mid-turn (Claude, codex-app) in the turn it is in.
   * `false` turns it off.
   */
  async ultraplanStart(
    task: string,
    opts?: { model?: string; cwd?: string; timeout?: number; forum?: boolean | ForumConfig },
  ): Promise<UltraplanResult> {
    const runId = `ultraplan-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const cwd = opts?.cwd || process.cwd();
    const forum = this._ultraForumConfig(opts?.forum);
    // The engine the defaults file names. Plan mode alone does not hold every engine
    // (codex and opencode take none), so the planner also runs in a read-only sandbox
    // on every engine that has one; an ACP or A2A agent has none, and plan mode refuses
    // its permission requests. `opus` goes only to an engine that runs it.
    const engine = defaultEngine();
    const model = opts?.model || defaultModelFor(engine, 'opus');
    const record = await this.kernel.start(
      legacyUltraplanWorkflow({
        task,
        cwd,
        engine,
        ...(model ? { model } : {}),
        ...(engine === 'acp' || engine === 'a2a' ? {} : { sandboxMode: 'read-only' as const }),
        timeoutMs: opts?.timeout || ULTRAPLAN_TIMEOUT_MS,
        ...(forum ? { forum } : {}),
      }),
      { runId, cwd },
    );
    return toUltraplanResult(record, undefined, forum ? { openAsks: [] } : undefined);
  }

  ultraplanStatus(id: string): UltraplanResult | undefined {
    const record = loadRun(id);
    if (!record || record.workflow !== 'ultraplan') return undefined;
    // Read the plan from the node artifact, not the record's preview: a plan is
    // routinely longer than the inline cap, and returning a truncated one would
    // quietly hand back a broken deliverable.
    return toUltraplanResult(record, readNodeOutput(id, LEGACY_NODE), this._ultraForumView(record));
  }

  // ─── Ultrareview ──────────────────────────────────────────────────────

  // No map and no poller. Ultrareview used to hold its results in a `Map`, then
  // `setInterval` every 5 seconds asking the fan-out whether it had finished —
  // which meant its correctness depended on the fan-out's 30-minute eviction
  // timer: evict first and the poll threw, the interval was cleared, and the
  // review stayed `running` forever. It is one run now, and there is nothing to
  // poll.
  async ultrareviewStart(
    cwd: string,
    opts?: {
      agentCount?: number;
      maxDurationMinutes?: number;
      model?: string;
      focus?: string;
      engines?: EngineType[];
      /** The reviewers' forum: on by default (`{}`), `false` off, or a forum config. */
      forum?: boolean | ForumConfig;
    },
  ): Promise<UltrareviewResult> {
    // Every reviewer runs read-only (see below). A custom reviewer has no config
    // to start from, so it is turned away here instead of failing one reviewer
    // at a time. (grok was turned away too until its read-only mode moved onto
    // grok's OS sandbox.) An ACP agent cannot be held read-only at all: its tools
    // run inside the agent, so the session would refuse to start.
    if ((opts?.engines ?? []).includes('custom')) {
      throw new Error(
        'ultrareview cannot use custom: reviewers run read-only, which a custom engine cannot be configured for here',
      );
    }
    if ((opts?.engines ?? []).includes('acp')) {
      throw new Error('ultrareview cannot use acp: reviewers run read-only, which an ACP agent cannot be held to');
    }
    if ((opts?.engines ?? []).includes('a2a')) {
      throw new Error(
        'ultrareview cannot use a2a: reviewers run read-only, which a remote agent cannot be held to here',
      );
    }
    const id = `ultrareview-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const agentCount = Math.min(20, Math.max(1, opts?.agentCount || 5));

    const result: UltrareviewResult = {
      id,
      status: 'running',
      councilId: '',
      agentCount,
      startTime: new Date().toISOString(),
    };

    // Build reviewer agents
    const reviewAngles = [
      {
        name: 'SecurityReviewer',
        emoji: '🔒',
        persona:
          'You are a security expert. Focus on: injection vulnerabilities, auth flaws, data exposure, OWASP top 10, secrets in code.',
      },
      {
        name: 'LogicReviewer',
        emoji: '🧠',
        persona:
          'You are a logic analyst. Focus on: off-by-one errors, race conditions, null/undefined handling, edge cases, incorrect assumptions.',
      },
      {
        name: 'PerformanceReviewer',
        emoji: '⚡',
        persona:
          'You are a performance engineer. Focus on: O(n^2) loops, memory leaks, unnecessary allocations, missing caching, N+1 queries.',
      },
      {
        name: 'APIReviewer',
        emoji: '🔌',
        persona:
          'You are an API design reviewer. Focus on: inconsistent interfaces, missing validation, error handling gaps, backwards compatibility.',
      },
      {
        name: 'TestReviewer',
        emoji: '🧪',
        persona:
          'You are a test coverage analyst. Focus on: untested code paths, missing edge case tests, flaky test patterns, assertion quality.',
      },
      {
        name: 'TypeReviewer',
        emoji: '📐',
        persona:
          'You are a type safety reviewer. Focus on: any casts, unsafe assertions, missing null checks, generic misuse, type narrowing gaps.',
      },
      {
        name: 'ConcurrencyReviewer',
        emoji: '🔀',
        persona:
          'You are a concurrency expert. Focus on: race conditions, deadlocks, shared state mutations, async error handling, promise leaks.',
      },
      {
        name: 'ErrorReviewer',
        emoji: '💥',
        persona:
          'You are an error handling reviewer. Focus on: swallowed errors, missing try/catch, unhelpful error messages, crash-on-startup paths.',
      },
      {
        name: 'DependencyReviewer',
        emoji: '📦',
        persona:
          'You are a dependency auditor. Focus on: outdated packages, known CVEs, unnecessary dependencies, license issues.',
      },
      {
        name: 'ReadabilityReviewer',
        emoji: '📖',
        persona:
          'You are a readability reviewer. Focus on: unclear naming, complex functions, missing context, dead code, confusing control flow.',
      },
      {
        name: 'DataReviewer',
        emoji: '💾',
        persona:
          'You are a data integrity reviewer. Focus on: data validation, schema mismatches, migration issues, encoding problems, data loss paths.',
      },
      {
        name: 'ConfigReviewer',
        emoji: '⚙️',
        persona:
          'You are a configuration reviewer. Focus on: hardcoded values, missing env vars, insecure defaults, missing fallbacks.',
      },
      {
        name: 'ScalabilityReviewer',
        emoji: '📈',
        persona:
          'You are a scalability reviewer. Focus on: single points of failure, stateful bottlenecks, missing pagination, unbounded growth.',
      },
      {
        name: 'DocReviewer',
        emoji: '📝',
        persona:
          'You are a documentation reviewer. Focus on: outdated docs, missing API docs, misleading comments, undocumented behavior.',
      },
      {
        name: 'A11yReviewer',
        emoji: '♿',
        persona:
          'You are an accessibility reviewer. Focus on: missing ARIA labels, keyboard navigation, color contrast, screen reader support.',
      },
      {
        name: 'I18nReviewer',
        emoji: '🌍',
        persona:
          'You are an i18n reviewer. Focus on: hardcoded strings, locale handling, date/number formatting, RTL support.',
      },
      {
        name: 'NetworkReviewer',
        emoji: '🌐',
        persona:
          'You are a network reviewer. Focus on: missing timeouts, retry logic, connection pooling, request size limits.',
      },
      {
        name: 'AuthReviewer',
        emoji: '🔑',
        persona:
          'You are an auth reviewer. Focus on: token handling, session management, CSRF protection, permission checks.',
      },
      {
        name: 'CryptoReviewer',
        emoji: '🔐',
        persona:
          'You are a cryptography reviewer. Focus on: weak algorithms, key management, random number generation, hash collisions.',
      },
      {
        name: 'MemoryReviewer',
        emoji: '🧹',
        persona:
          'You are a memory reviewer. Focus on: memory leaks, circular references, large object retention, stream handling.',
      },
    ];

    const maxMinutes = Math.min(25, Math.max(5, opts?.maxDurationMinutes || 10));
    const focus = opts?.focus || 'Find bugs, security issues, and code quality problems';
    const reviewInstruction =
      `# Code Review Task\n\nReview the codebase in this project. ${focus}.\n\n` +
      `Examine the code from your specialty angle and report bugs found with file paths and line numbers.`;

    // Cross-engine review: round-robin the requested engines across reviewers
    // (default claude-only — unchanged behavior). Each reviewer's persona is
    // its prompt; per-agent failures are isolated by the fan-out runner.
    const engines = opts?.engines?.length ? opts.engines : (['claude'] as EngineType[]);
    const agents: FanoutAgentSpec[] = reviewAngles.slice(0, agentCount).map((a, i) => ({
      name: a.name,
      engine: engines[i % engines.length],
      model: opts?.model,
      prompt: `${a.persona}\n\n${reviewInstruction}`,
      // Review is read-only: reviewers analyse and report without modifying the
      // very code they review. Unlike council, fan-out shares the project dir —
      // there is no worktree to contain an edit — so this has to hold on every
      // engine. `plan` reaches only the engines with a plan mode (Claude, Grok);
      // `sandboxMode: 'read-only'` is the engine-agnostic setting, which codex,
      // agy and opencode map to their own read-only modes. Before it was set, a
      // codex reviewer ran workspace-write.
      permissionMode: 'plan',
      sandboxMode: 'read-only',
    }));

    const runId = id;
    // On the forum each reviewer posts its findings as it finds them and reads
    // nothing: write-only membership keeps the reviews independent, and the
    // brief goes after the prompt so the persona stays its first line.
    const forum = this._ultraForumConfig(opts?.forum);
    await this.kernel.start(
      legacyFanoutWorkflow({
        name: 'ultrareview',
        task: reviewInstruction,
        cwd,
        ...(forum ? { forum, forumBriefAfter: true, forumNorms: ULTRAREVIEW_FORUM_NORMS, forumCanRead: false } : {}),
        // Each reviewer's own prompt and `permissionMode: 'plan'` travel with it.
        // They were being dropped, so every reviewer got the shared task under
        // `bypassPermissions` — a read-only review that could edit the code.
        agents,
        synthesize: true,
        // The synthesiser reads the reviewers' text, not the code, and it shares
        // the project directory — so it is held to the same read-only rule. It
        // was not, which meant an ultrareview could still write through its
        // final pass.
        synthesisPermissionMode: 'plan',
        maxTurnsPerAgent: 20,
        timeoutMs: maxMinutes * 60 * 1000,
      }),
      { runId, cwd },
    );
    // `councilId` is kept for the UltrareviewResult contract; it holds the run
    // id, which is also the fan-out id — they are the same run now.
    result.councilId = runId;
    return result;
  }

  ultrareviewStatus(id: string): UltrareviewResult | undefined {
    const record = loadRun(id);
    if (!record || record.workflow !== 'ultrareview') return undefined;
    const data = record.nodes[LEGACY_NODE]?.data as FanoutNodeData | undefined;
    return toUltrareviewResult(record, joinFindings(data), this._ultraForumView(record));
  }

  /** An ultra mode's `forum` option: on (`{}`) unless it is `false`; a config object as given. */
  private _ultraForumConfig(forum: boolean | ForumConfig | undefined): ForumConfig | undefined {
    if (forum === false) return undefined;
    return forum === undefined || forum === true ? {} : forum;
  }

  /**
   * What an ultra status reports of the run's forum: every post (the
   * orchestrator's view) and the ASKs nobody has answered. Undefined for a run
   * whose agents are not on one. Reads only, so the status tools stay read-only.
   */
  private _ultraForumView(record: RunRecord): UltraForumView | undefined {
    const forum = resolveForum(record);
    if (!forum) return undefined;
    try {
      return { posts: forumSnapshot(forum.runId).posts, openAsks: openAsksOf(forum.runId) };
    } catch {
      return { posts: [], openAsks: [] };
    }
  }

  // ─── Autoloop (three-agent architecture) ───────────────────────────

  // No map, no registry file, and no start/delete fences.
  //
  // What used to live here: `autoloops`, holding the live runner and dispatcher;
  // `_deletingAutoloops` and `_startingAutoloops`, two `Set`s that existed only
  // because a start and a delete could race each other over that map; and four
  // bespoke helpers over `~/.claw-orchestrator/autoloop-registry.jsonl` for
  // cross-process listing. A run has exactly one owner now, run ids collide in
  // the run store rather than in a map that only saw this process, and the
  // record is the registry.

  /**
   * Build and start the Planner/Coder/Reviewer engine for a run.
   *
   * This is everything `autoloopStart` used to be except the bookkeeping: the
   * `autoloops` map and the private JSONL registry are gone, and the kernel owns
   * the lifecycle. Called from the `autoloop` node executor, which holds the
   * returned objects for as long as the loop runs.
   */
  /**
   * Resolve until the loop stops.
   *
   * The runner is an event emitter, not a promise: it settles when a
   * `terminate` envelope is drained or the phase-error circuit trips. Cancelling
   * the run stops it too, which is what makes `workflow_cancel` work on an
   * autoloop.
   */
  private _awaitAutoloopExit(handle: AutoloopHandle, signal: { aborted: boolean }): Promise<void> {
    return new Promise<void>((resolve) => {
      const runner = handle.runner as unknown as {
        state: AutoloopState;
        on(event: string, fn: () => void): void;
        off(event: string, fn: () => void): void;
        stop(): void;
      };
      const done = (): boolean => runner.state.status === 'terminated' || runner.state.status === 'crashed';
      if (done()) return resolve();
      const check = (): void => {
        if (done() || signal.aborted) {
          runner.off('state', check);
          clearInterval(poll);
          if (signal.aborted) {
            // Cancelling a run has to tear the loop down the way a stop does.
            // Without this the three persistent agents keep running and their
            // session names stay claimed, so the run cannot be restarted — the
            // failure looks like "session name already in use" a long way from
            // its cause.
            runner.stop();
            void handle.dispatcher.shutdown('cancelled').catch(() => undefined);
          }
          resolve();
        }
      };
      runner.on('state', check);
      // The runner emits on state changes, but a cancel arrives out of band and
      // a crashed loop may emit nothing at all, so poll as the backstop.
      const poll = setInterval(check, 1000);
      if (typeof poll.unref === 'function') poll.unref();
    });
  }

  private async _bootAutoloop(opts: {
    runId: string;
    workspace: string;
    plannerPromptPath?: string;
    plannerEngine?: EngineType;
    plannerModel?: string;
    plannerEffort?: EffortLevel;
    plannerCustomEngine?: CustomEngineConfig;
    coderEngine?: EngineType;
    coderModel?: string;
    coderEffort?: EffortLevel;
    coderCustomEngine?: CustomEngineConfig;
    reviewerEngine?: EngineType;
    reviewerModel?: string;
    reviewerEffort?: EffortLevel;
    reviewerCustomEngine?: CustomEngineConfig;
    sendTimeoutMs?: number;
    activityLeaseMs?: number;
    autoloopHardTimeoutMs?: number;
    /** The caller's acceptance contract, which a Reviewer's `advance` must pass. */
    contract?: AcceptanceContract;
    /** Internal restart marker: a failed timeout migration must not append a
     *  cleanup decision or purge the resumable session registry. Never stored. */
    _resumeTimeoutMigration?: boolean;
    /** In-memory commit barrier for a prepared append-only migration record. */
    _commitTimeoutMigration?: () => void;
    /** Internal fresh-boot marker from kernel visits===1. Never stored. */
    _freshStart?: boolean;
    /** Validated accepted-chat fields from the stored checkpoint. Never stored as config. */
    _restoredInput?: AutoloopInputSnapshot;
    /** Role rebinds restored from the checkpoint; already merged into the role fields above. */
    _roleBindings?: AutoloopRoleBindings;
    /** The run's forum and the roles' names on it, from the kernel node. Never stored as config. */
    _forum?: AutoloopForumTarget;
    /** The kernel run the role sessions belong to. Never stored as config. */
    _ownerRunId?: string;
  }): Promise<{
    runner: AutoloopRunner;
    dispatcher: ClaudeAgentDispatcher;
    ledgerDir: string;
    pushPolicy: PushPolicy;
    abort: () => void;
    afterPublishReconcile: () => Promise<void>;
    forum?: AutoloopForumBridge;
  }> {
    const plannerEngine = validateAutoloopRole('planner', opts.plannerEngine, opts.plannerCustomEngine);
    const coderEngine = validateAutoloopRole('coder', opts.coderEngine, opts.coderCustomEngine);
    const reviewerEngine = validateAutoloopRole('reviewer', opts.reviewerEngine, opts.reviewerCustomEngine);
    validateAutoloopEffort('planner', opts.plannerEffort);
    validateAutoloopEffort('coder', opts.coderEffort);
    validateAutoloopEffort('reviewer', opts.reviewerEffort);
    for (const role of ['planner', 'coder', 'reviewer'] as const) {
      const sessionName = `autoloop-${opts.runId}-${role}`;
      if (this.sessions.has(sessionName) || this._pendingSessions.has(sessionName)) {
        throw new Error(`Autoloop session name '${sessionName}' is already in use`);
      }
    }
    const ledgerDir = path.join(opts.workspace, 'tasks', opts.runId);
    if (opts._roleBindings && Object.keys(opts._roleBindings).length > 0) {
      this._autoloopRoleBindings.set(opts.runId, { ...opts._roleBindings });
    } else {
      this._autoloopRoleBindings.delete(opts.runId);
    }
    if (opts._freshStart === true) {
      applyAutoloopFreshStartBoundary(opts.workspace, opts.runId, { invalidRunId: 'refuse' });
    }
    if (!fs.existsSync(ledgerDir)) {
      fs.mkdirSync(ledgerDir, { recursive: true });
    }
    // Non-fresh boots: restore typed progress from the contiguous closed ledger
    // prefix before any dispatcher/runner/session work. Refusal throws here so
    // no Planner start or checkpoint publish occurs.
    let closedLedgerRestore: ClosedLedgerRestore | null = null;
    if (opts._freshStart !== true) {
      closedLedgerRestore = readClosedLedgerRestore(ledgerDir);
    }
    // Per-run policy object — mutable so Planner's update_push_policy is visible
    // to the runner without re-wiring.
    const pushPolicy: PushPolicy = JSON.parse(JSON.stringify(DEFAULT_PUSH_POLICY)) as PushPolicy;
    const runId = opts.runId;
    let runnerRef: AutoloopRunner | null = null;
    let dispatcherRef: ClaudeAgentDispatcher | null = null;
    // The loop on its run's forum: envelopes mirrored, roles members while it is exposed.
    const forum = opts._forum
      ? new AutoloopForumBridge(opts._forum, {
          ledgerDir,
          deliverMidTurn: (session, text) => this.deliverMidTurn(session, text),
          logger: this.logger,
        })
      : undefined;
    const dispatcherConfig: ClaudeAgentDispatcherConfig = {
      manager: this,
      runId: opts.runId,
      workspace: opts.workspace,
      ...(forum ? { forum } : {}),
      ...(opts._ownerRunId ? { ownerRunId: opts._ownerRunId } : {}),
      plannerPromptPath: opts.plannerPromptPath,
      plannerEngine,
      plannerModel: opts.plannerModel,
      plannerEffort: opts.plannerEffort,
      plannerCustomEngine: opts.plannerCustomEngine,
      coderEngine,
      coderModel: opts.coderModel,
      coderEffort: opts.coderEffort,
      coderCustomEngine: opts.coderCustomEngine,
      reviewerEngine,
      reviewerModel: opts.reviewerModel,
      reviewerEffort: opts.reviewerEffort,
      reviewerCustomEngine: opts.reviewerCustomEngine,
      sendTimeoutMs: opts.sendTimeoutMs,
      ...(opts.contract ? { contract: opts.contract } : {}),
      suppressFailedStartAudit: opts._resumeTimeoutMigration,
      logger: this.logger,
      pushPolicyRef: pushPolicy,
      onSpawnSubagents: async (args) => {
        this.logger.info?.(`[autoloop/${runId}] spawn_subagents starting Coder + Reviewer sessions`);
        await dispatcherRef?.spawnSubagents(args);
        runnerRef?.markSubagentsSpawned();
      },
      onRoleSelectionChanged: async (selection) => {
        // Used to write a row into a private append-only registry file. The run
        // record is the registry now, so this just refreshes the published
        // payload the `autoloop_status` projection reads.
        this._autoloopSelection.set(runId, selection);
        this._autoloopPublishers.get(runId)?.();
      },
      boundRoles: Object.keys(opts._roleBindings ?? {}) as AutoloopRoleName[],
      onRoleBindingApplied: (role, binding) => {
        this._autoloopRoleBindings.set(runId, { ...this._autoloopRoleBindings.get(runId), [role]: binding });
        const selection = this._autoloopSelection.get(runId) as Record<string, unknown> | undefined;
        if (selection && role !== 'planner') this._autoloopSelection.set(runId, { ...selection, [role]: binding });
        if (this._autoloopPublishers.get(runId)?.() === false) {
          this.logger.warn?.(
            `[autoloop/${runId}] ${role} rebind applied but not checkpointed; a resume would not keep it`,
          );
        }
      },
    };
    const dispatcher = new ClaudeAgentDispatcher(dispatcherConfig);
    dispatcherRef = dispatcher;
    const runner = new AutoloopRunner({
      run_id: opts.runId,
      workspace: opts.workspace,
      ledger_dir: ledgerDir,
      persistCheckpoint: () => {
        const publish = this._autoloopPublishers.get(runId);
        return publish ? publish() : false;
      },
      push_policy: pushPolicy,
      notifyUser: async (level: PushLevel, summary: string, detail, channel: PushChannel) => {
        const result = await notifyUserFallbackChain({
          level,
          summary,
          detail,
          channel,
          logger: this.logger,
        });
        appendPushLog(ledgerDir, {
          ts: new Date().toISOString(),
          level,
          summary,
          detail,
          channel_requested: channel,
          channel_used: result.channel_used,
        });
        this.logger.info?.(
          `[autoloop/${runId}] push level=${level} channel=${channel}→${result.channel_used} summary="${summary.slice(0, 80)}"`,
        );
      },
      dispatcher,
      sendTimeoutMs: opts.sendTimeoutMs,
      activityLeaseMs: opts.activityLeaseMs,
      autoloopHardTimeoutMs: opts.autoloopHardTimeoutMs,
    });
    // Background resume/deadline/stall paths emit 'error' after a void catch.
    // Without a listener, Node turns that into an unhandled rejection.
    runner.on('error', (err: unknown) => {
      this.logger.error?.(`[autoloop/${runId}] background runner task failed: ${boundedErrorReason(err)}`);
    });
    runnerRef = runner;
    forum?.attach(runner);
    if (closedLedgerRestore) {
      runner.state.iter = closedLedgerRestore.iter;
      runner.state.metric_history = closedLedgerRestore.metric_history.slice();
    }
    if (opts._restoredInput) runner.loadRestoredInput(opts._restoredInput);
    try {
      await runner.start();
      // A reconstructed migration becomes externally visible only after its
      // Planner is ready and its prepared audit append has committed. Keeping
      // this inside the startup try makes an append failure follow the same
      // cleanup path as any other failed resume.
      opts._commitTimeoutMigration?.();
    } catch (err) {
      try {
        await dispatcher.shutdown('start-failed', {
          purge: !opts._resumeTimeoutMigration,
        });
      } catch (cleanupErr) {
        this.logger.warn?.(`[autoloop/${runId}] cleanup after failed start failed: ${(cleanupErr as Error).message}`);
      }
      runner.stop();
      forum?.close();
      throw err;
    }
    // Committed-iteration recovery runs after publisher registration, the
    // initial-publish check and notice reconciliation (see afterPublishReconcile
    // in makeAutoloopExecutor) — never inside boot before that gate.
    return {
      runner,
      dispatcher,
      ledgerDir,
      pushPolicy,
      abort: () => runner.markCancelledByKernel(),
      afterPublishReconcile: () =>
        this._recoverCommittedCoderIteration(opts.workspace, ledgerDir, runId, runner, dispatcher),
      ...(forum ? { forum } : {}),
    };
  }

  /**
   * If the durable ledger has a committed Coder iteration with no Reviewer
   * verdict, and HEAD still names that iter, deliver it to Reviewer once.
   * Git failure or a subject mismatch leaves this resume as a Planner-only boot.
   */
  private async _recoverCommittedCoderIteration(
    workspace: string,
    ledgerDir: string,
    runId: string,
    runner: AutoloopRunner,
    dispatcher: ClaudeAgentDispatcher,
  ): Promise<void> {
    const iterRoot = path.join(ledgerDir, 'iter');
    if (!fs.existsSync(iterRoot)) return;
    const iters = fs
      .readdirSync(iterRoot)
      .filter((name) => /^\d+$/.test(name))
      .map((name) => Number(name));
    if (iters.length === 0) return;
    const n = Math.max(...iters);
    const artifacts = ['directive.json', 'eval_output.json', 'coder_summary.txt', 'diff.patch'];
    const iterDir = path.join(iterRoot, String(n));
    if (artifacts.some((name) => !fs.existsSync(path.join(iterDir, name)))) return;
    if (fs.existsSync(path.join(iterDir, 'verdict.json'))) return;
    for (let i = 0; i < n; i++) {
      if (!fs.existsSync(path.join(iterRoot, String(i), 'verdict.json'))) return;
    }
    let subject: string;
    try {
      subject = execFileSync('git', ['-C', workspace, 'log', '-1', '--format=%s'], {
        encoding: 'utf8',
        env: withoutServerCredential(process.env),
      }).trim();
    } catch {
      return;
    }
    if (!subject.startsWith(`autoloop/iter-${n}:`)) return;

    this.logger.info?.(`[autoloop/${runId}] recovering committed iter ${n} into Reviewer`);
    await dispatcher.ensureReviewerForCommittedRecovery();
    // Keep a reconciled chat_notice_pending pause so Planner-bound follow-ups
    // park until the notice is recorded; live spawn_subagents stays unchanged.
    runner.markSubagentsSpawned({ preservePause: true });
    runner.state.iter = n;
    // Queue only — never await the physical Reviewer turn. Readiness and the
    // cancellation observer must install before any model transport settles.
    void runner
      .send(
        AutoloopMsg.reviewRequest(n, {
          iter: n,
          ledger_path: ledgerDir,
          prior_metrics: runner.state.metric_history.slice(-10),
        }),
      )
      .catch((err: unknown) => {
        this.logger.warn?.(
          `[autoloop/${runId}] recovered review_request failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  /**
   * Start a v2 autoloop in chat mode. Creates the Planner persistent session,
   * returns the run handle. Coder/Reviewer are NOT started until S3's
   * spawn_subagents tool is called.
   *
   * The run is a kernel run whose single `autoloop` node holds the loop for as
   * long as it lives. That is what replaced the `autoloops` map, the
   * `autoloop-registry.jsonl` file with its four bespoke read/write helpers, and
   * the two `Set`s that fenced start against delete: a run has one owner now,
   * and `runId` collisions are refused by the run store rather than by a map
   * lookup that only saw this process.
   */
  async autoloopStart(opts: {
    runId: string;
    workspace: string;
    plannerPromptPath?: string;
    plannerEngine?: EngineType;
    plannerModel?: string;
    plannerEffort?: EffortLevel;
    plannerCustomEngine?: CustomEngineConfig;
    coderEngine?: EngineType;
    coderModel?: string;
    coderEffort?: EffortLevel;
    coderCustomEngine?: CustomEngineConfig;
    reviewerEngine?: EngineType;
    reviewerModel?: string;
    reviewerEffort?: EffortLevel;
    reviewerCustomEngine?: CustomEngineConfig;
    sendTimeoutMs?: number;
    activityLeaseMs?: number;
    autoloopHardTimeoutMs?: number;
    /**
     * Checks the runtime runs before a Reviewer's `advance` stands; on red the
     * iteration is held. Caller-authored, like a workflow's contract. Stored
     * with the run, so a resume keeps it.
     */
    contract?: unknown;
    /**
     * The run forum the three roles share: `true` (the default) or a forum
     * config; `false` keeps them off it. The loop's envelopes are mirrored to
     * the run's forum either way.
     */
    forum?: boolean | ForumConfig;
  }): Promise<{ runId: string; plannerSession: string; state: AutoloopState }> {
    // Malformed is refused before the run exists; the default is on.
    const forum = opts.forum === false ? undefined : normalizeForumConfig(opts.forum ?? true, 'autoloop forum');
    if (opts.contract !== undefined) {
      const contract = normalizeContract(opts.contract);
      if (!contract || contract.checks.length === 0) {
        throw new Error('autoloop contract must be an acceptance contract with at least one valid check');
      }
      opts = { ...opts, contract };
    }
    // Fail before the run directory exists, so a rejected start leaves nothing.
    validateAutoloopTimeoutConfig({
      sendTimeoutMs: opts.sendTimeoutMs,
      activityLeaseMs: opts.activityLeaseMs,
      autoloopHardTimeoutMs: opts.autoloopHardTimeoutMs,
    });
    validateAutoloopRole('planner', opts.plannerEngine, opts.plannerCustomEngine);
    validateAutoloopRole('coder', opts.coderEngine, opts.coderCustomEngine);
    validateAutoloopRole('reviewer', opts.reviewerEngine, opts.reviewerCustomEngine);
    validateAutoloopEffort('planner', opts.plannerEffort);
    validateAutoloopEffort('coder', opts.coderEffort);
    validateAutoloopEffort('reviewer', opts.reviewerEffort);
    for (const role of ['planner', 'coder', 'reviewer'] as const) {
      const sessionName = `autoloop-${opts.runId}-${role}`;
      if (this.sessions.has(sessionName) || this._pendingSessions.has(sessionName)) {
        throw new Error(`Autoloop session name '${sessionName}' is already in use`);
      }
    }

    applyAutoloopFreshStartBoundary(opts.workspace, opts.runId, { invalidRunId: 'defer' });

    const tag = `${opts.runId}:${randomUUID()}`;
    const ready = new Promise<{ plannerSession: string; state: AutoloopState }>((resolve, reject) => {
      this._autoloopReady.set(tag, { resolve, reject });
    });
    this._autoloopStarting.set(tag, opts.runId);
    // Custom-engine configs hold credentials and the spec is written to disk, so
    // they travel in memory. Without this split, `spec.json` contained the token
    // from `CustomEngineConfig.env` in plain text.
    const { plannerCustomEngine, coderCustomEngine, reviewerCustomEngine, ...persistable } = opts;
    // The forum is the run's, on the spec; the node's config does not repeat it.
    delete persistable.forum;
    try {
      await this.kernel.start(
        {
          name: 'autoloop',
          cwd: opts.workspace,
          ...(forum ? { forum } : {}),
          nodes: [
            {
              id: LEGACY_NODE,
              kind: 'autoloop',
              workspace: opts.workspace,
              config: persistable as Record<string, unknown>,
            },
          ],
        },
        {
          runId: opts.runId,
          cwd: opts.workspace,
          tag,
          secrets: { plannerCustomEngine, coderCustomEngine, reviewerCustomEngine },
        },
      );
      try {
        const { plannerSession, state } = await ready;
        return { runId: opts.runId, plannerSession, state };
      } catch (err) {
        // A start that never came up must not leave the id claimed. The store
        // refuses to reuse a run id, so without this a failed Planner startup
        // would make that id permanently unusable.
        //
        // Tag-guarded: by the time this runs, a retry may already hold the id, and
        // deleting it would take out the run that replaced us. Not for a start the
        // kernel refused: the run that has the id is then another one.
        this.kernel.delete(opts.runId, { expectTag: tag });
        throw err;
      }
    } finally {
      this._autoloopReady.delete(tag);
      this._autoloopStarting.delete(tag);
    }
  }

  /**
   * Durably accept a chat message for a live run's Planner and return the
   * envelope to deliver. Throws, with nothing accepted, when the run cannot
   * checkpoint it. Internal: callers pass the result to `runner.send`.
   */
  acceptAutoloopChat(runId: string, text: string): AnyAutoloopMessage {
    return this._liveAutoloop(runId).runner.acceptChat(text);
  }

  /**
   * Inject a user chat message into a v2 run's Planner. Returns the reply of
   * the Planner turn that handled this message, matched by its `msg_id`, and
   * `status` saying what became of it: a message sent while the Planner is busy
   * waits its turn, and one parked by a paused run comes back `parked` with no
   * reply rather than an empty one. Each chat is a turn of its own; nothing
   * merges two messages into one turn.
   */
  async autoloopChat(runId: string, text: string): Promise<AutoloopChatResult> {
    const ctx = this._liveAutoloop(runId);
    const env = this.acceptAutoloopChat(runId, text);
    const replies = this._autoloopChatReplies(ctx.dispatcher);
    replies.set(env.msg_id, '');
    let status: AutoloopChatResult['status'];
    let reply: string;
    try {
      status = await ctx.runner.sendChat(env);
    } finally {
      reply = replies.get(env.msg_id) ?? '';
      replies.delete(env.msg_id);
    }
    return { reply: status === 'completed' ? reply : '', status, msg_id: env.msg_id };
  }

  /**
   * The Planner replies of a run's waiting chats, by `msg_id`. One
   * `planner_reply` listener per dispatcher fills it, however many chats wait.
   */
  private _autoloopChatReplies(dispatcher: ClaudeAgentDispatcher): Map<string, string> {
    let replies = this._chatReplies.get(dispatcher);
    if (!replies) {
      const waiting = new Map<string, string>();
      dispatcher.on('planner_reply', (text: unknown, msgId: unknown) => {
        if (typeof text === 'string' && typeof msgId === 'string' && waiting.has(msgId)) waiting.set(msgId, text);
      });
      this._chatReplies.set(dispatcher, waiting);
      replies = waiting;
    }
    return replies;
  }

  /**
   * The running loop for a run, or a clear reason why there is not one.
   *
   * Chatting with a Planner needs the live dispatcher; a run that finished or
   * belongs to another process has a readable record and no one to talk to.
   */
  private _liveAutoloop(runId: string): AutoloopHandle & {
    runner: AutoloopRunner;
    dispatcher: ClaudeAgentDispatcher;
  } {
    const handle = this.kernel.handle<AutoloopHandle & { runner: AutoloopRunner; dispatcher: ClaudeAgentDispatcher }>(
      runId,
      LEGACY_NODE,
    );
    if (handle) return handle;
    const record = loadRun(runId);
    if (!record || record.workflow !== 'autoloop') throw new Error(`Autoloop run '${runId}' not found`);
    throw new Error(
      `Autoloop run '${runId}' is ${record.state} and not running in this process — resume it before chatting`,
    );
  }

  autoloopStatus(runId: string): AutoloopState | undefined {
    const runner = this.kernel.handle<AutoloopHandle & { runner: AutoloopRunner }>(runId, LEGACY_NODE)?.runner;
    if (runner) {
      // The parked messages live only in this process's runner, so they are
      // added here rather than checkpointed with the state.
      const parked = runner.parkedMessages();
      // A copy: callers (tool hosts included) may freeze or edit what they
      // get, and the runner keeps writing to its own state.
      const state = structuredClone(runner.state);
      return parked.length > 0 ? { ...state, parked } : state;
    }
    // Not running here. The record still holds the last state the loop
    // published, so a historical run opens with its real iteration count and
    // workspace instead of the all-zero stub the registry fallback produced.
    const record = loadRun(runId);
    if (!record || record.workflow !== 'autoloop') return undefined;
    return autoloopStateFromRecord(record);
  }

  autoloopList(): AutoloopState[] {
    return this.kernel
      .list({ workflow: 'autoloop' })
      .map((r) => this.autoloopStatus(r.runId))
      .filter((s): s is AutoloopState => Boolean(s));
  }

  /**
   * Change the engine, model or effort of one role of a live run. The change
   * applies before the role's next delivery, never during a turn; see
   * `ClaudeAgentDispatcher.requestRoleRebind`. Coder and Reviewer can be
   * rebound once `spawn_subagents` has chosen them.
   */
  autoloopRebindRole(
    runId: string,
    role: AutoloopRoleName,
    target: { engine?: EngineType; model?: string; effort?: EffortLevel },
    opts: { force?: boolean } = {},
  ): { role: AutoloopRoleName; binding: AutoloopRoleBinding; keepConversation: boolean; pending: boolean } {
    if (role !== 'planner' && role !== 'coder' && role !== 'reviewer') {
      throw new Error(`Unknown autoloop role '${String(role)}'`);
    }
    if (target.engine === undefined && target.model === undefined && target.effort === undefined) {
      throw new Error('Name at least one of engine, model or effort');
    }
    if (target.engine !== undefined) validateAutoloopRole(role, target.engine, undefined);
    validateAutoloopEffort(role, target.effort);
    const ctx = this.kernel.handle<AutoloopHandle & { runner: AutoloopRunner; dispatcher: ClaudeAgentDispatcher }>(
      runId,
      LEGACY_NODE,
    );
    if (!ctx) throw new Error(`Autoloop run '${runId}' is not running in this process`);
    const status = ctx.runner.state.status;
    if (status === 'terminated' || status === 'crashed') throw new Error(`Autoloop run '${runId}' has stopped`);
    if (role !== 'planner' && !ctx.runner.state.subagents_spawned) {
      throw new Error('Coder and Reviewer are chosen by spawn_subagents; rebind them after they have been spawned');
    }
    const { binding, keepConversation } = ctx.dispatcher.requestRoleRebind(role, target, opts);
    return { role, binding, keepConversation, pending: ctx.dispatcher.pendingRoleRebind(role) !== undefined };
  }

  async autoloopResetAgent(
    runId: string,
    agent: 'planner' | 'coder' | 'reviewer',
    opts: { force?: boolean; eagerRestart?: boolean } = {},
  ): Promise<boolean> {
    const ctx = this.kernel.handle<AutoloopHandle & { dispatcher: ClaudeAgentDispatcher }>(runId, LEGACY_NODE);
    if (!ctx) return false;
    await ctx.dispatcher.resetAgent(agent, opts);
    return true;
  }

  async autoloopStop(runId: string, reason = 'user-stop'): Promise<boolean> {
    const ctx = this.kernel.handle<AutoloopHandle & { runner: AutoloopRunner }>(runId, LEGACY_NODE);
    if (!ctx) {
      if (loadSpec(runId)?.name !== 'autoloop') return false;
      throw new Error(
        `Autoloop run '${runId}' is not running in this process; nothing was stopped. If the run is detached (unfinished, and no live process holds it), workflow_cancel ends it as cancelled without running anything.`,
      );
    }
    // Soft stop: a terminate envelope, so the three persistent agents shut down
    // and the persisted sessions survive for a later resume. The node's exit
    // watcher sees the status change and lets the run finish on its own.
    await ctx.runner.send(AutoloopMsg.terminate(ctx.runner.state.iter, { reason }));
    return true;
  }

  /**
   * Re-attach a terminated run that lives in the registry but not in this
   * process's in-memory map. Re-creates dispatcher + runner with the same
   * run_id / workspace; ensurePlanner will pick up the Planner's claudeSessionId
   * from persistedSessions (kept on disk because dispatcher.shutdown was
   * called with keepPersisted) and Claude will resume the prior conversation.
   *
   * Returns the new in-memory state. Throws if the registry has no record
   * of this run.
   *
   * Note: if persistedSessions for the planner is empty (older run that
   * pre-dates this feature, OR the run was explicitly deleted), Claude will
   * start a fresh session with the same system prompt — chat memory from
   * Claude's own context is lost, but the chat.jsonl history we now persist
   * is still served via /autoloop/<id>/chat_history so the dashboard can
   * replay the conversation visually.
   */
  /**
   * Which roles of a stored autoloop run need a custom-engine config before it
   * can be resumed.
   *
   * Custom-engine configs are never persisted, so a resume has to be given them
   * again — and a caller that cannot find out which roles need one can only
   * guess. The dashboard's Resume button used to send an empty body
   * unconditionally, which meant a custom-engine run could be resumed from the
   * library and from the HTTP API but not from the UI that offers the button.
   *
   * Returns role names only. Nothing here is sensitive: the engine kind is
   * already in `spec.json`, and the answer is a list of roles, not credentials.
   */
  autoloopResumeRequirements(runId: string): { runId: string; rolesNeedingCustomEngine: AutoloopRoleName[] } {
    const record = loadRun(runId);
    if (!record || record.workflow !== 'autoloop') throw new Error(`Autoloop run '${runId}' not found`);
    const config = (record.spec.nodes.find((n) => n.id === LEGACY_NODE) as { config?: Record<string, unknown> })
      ?.config;
    const roles: AutoloopRoleName[] = [];
    for (const role of ['planner', 'coder', 'reviewer'] as AutoloopRoleName[]) {
      if (config?.[`${role}Engine`] === 'custom') roles.push(role);
    }
    return { runId, rolesNeedingCustomEngine: roles };
  }

  async autoloopResume(
    runId: string,
    opts: {
      plannerCustomEngine?: CustomEngineConfig;
      coderCustomEngine?: CustomEngineConfig;
      reviewerCustomEngine?: CustomEngineConfig;
      /** Optional I4 migration. Omission preserves the historical resume path. */
      sendTimeoutMs?: number;
      /** Guards the exact I3 logical dispatch being advanced, when supplied. */
      pendingDispatchId?: string;
    } = {},
  ): Promise<AutoloopState> {
    const hasTimeoutIncrease = opts.sendTimeoutMs !== undefined;
    if (!hasTimeoutIncrease && opts.pendingDispatchId !== undefined) {
      throw new Error('pendingDispatchId requires a sendTimeoutMs increase');
    }
    if (
      opts.pendingDispatchId !== undefined &&
      (typeof opts.pendingDispatchId !== 'string' || opts.pendingDispatchId.length === 0)
    ) {
      throw new Error('pendingDispatchId must be a non-empty string');
    }

    const live = this.kernel.handle<AutoloopHandle & { runner: AutoloopRunner; dispatcher: ClaudeAgentDispatcher }>(
      runId,
      LEGACY_NODE,
    );
    if (live) {
      if (!hasTimeoutIncrease) {
        // Ordinary and activity-lease pauses have no uncertain in-flight
        // dispatch. A pending send timeout stays the historical no-op until
        // an explicit timeout increase names that dispatch.
        if (live.runner.state.status === 'paused' && live.runner.state.pending_dispatch === null) {
          live.runner.resumePaused();
          this._autoloopPublishers.get(runId)?.();
        }
        return structuredClone(live.runner.state);
      }

      const pending = live.runner.state.pending_dispatch;
      if (live.runner.state.status !== 'paused' || !pending) {
        throw new Error(`Autoloop run '${runId}' is not awaiting a recoverable send timeout`);
      }
      if (opts.pendingDispatchId === undefined) {
        throw new Error(`pendingDispatchId is required to resume timed-out dispatch '${pending.dispatch_id}'`);
      }
      const current = live.dispatcher.effectiveSendTimeoutMs;
      validateSendTimeoutIncrease(opts.sendTimeoutMs, current);
      if (opts.pendingDispatchId !== undefined && opts.pendingDispatchId !== pending.dispatch_id) {
        throw new Error(
          `pending dispatch '${opts.pendingDispatchId}' does not match current dispatch '${pending.dispatch_id}'`,
        );
      }

      // The checks above and the three operations below are synchronous. Audit
      // first, so an append failure leaves both the dispatcher and runner
      // untouched; after that no asynchronous work can swap the pending id.
      appendSendTimeoutMigration(live.runner.state.workspace, {
        runId,
        field: 'sendTimeoutMs',
        oldValue: current,
        newValue: opts.sendTimeoutMs,
        reason: 'recoverable_send_timeout_resume',
        pendingDispatchId: pending.dispatch_id,
      });
      live.dispatcher.increaseSendTimeoutMs(opts.sendTimeoutMs);
      if (!live.runner.resumeTimedOutDispatch(pending.dispatch_id)) {
        throw new Error(`Autoloop run '${runId}' pending dispatch changed during resume`);
      }
      this._autoloopPublishers.get(runId)?.();
      return structuredClone(live.runner.state);
    }

    const record = loadRun(runId);
    if (!record || record.workflow !== 'autoloop') throw new Error(`Autoloop run '${runId}' not found`);
    const config = (record.spec.nodes.find((n) => n.id === LEGACY_NODE) as { config?: Record<string, unknown> })
      ?.config;
    if (!config) throw new Error(`Autoloop run '${runId}' has no stored configuration to restart from`);

    // Validate the full restart configuration before touching anything. The
    // spec is the immutable record of how the run was started, so a resume
    // reproduces it exactly instead of reconstructing it from a registry row
    // whose older versions omitted the engine fields entirely.
    validateAutoloopRole('planner', config.plannerEngine as EngineType | undefined, opts.plannerCustomEngine);
    validateAutoloopRole('coder', config.coderEngine as EngineType | undefined, opts.coderCustomEngine);
    validateAutoloopRole('reviewer', config.reviewerEngine as EngineType | undefined, opts.reviewerCustomEngine);
    validateAutoloopEffort('planner', config.plannerEffort as EffortLevel | undefined);
    validateAutoloopEffort('coder', config.coderEffort as EffortLevel | undefined);
    validateAutoloopEffort('reviewer', config.reviewerEffort as EffortLevel | undefined);

    const workspace = typeof config.workspace === 'string' ? config.workspace : record.cwd;
    const storedContext = readStoredAutoloopResumeContext(workspace, runId, config.sendTimeoutMs);
    const nodeState = (record.nodes[LEGACY_NODE]?.data as { state?: AutoloopState } | undefined)?.state;
    const recordCarriesPending = nodeState
      ? Object.prototype.hasOwnProperty.call(nodeState, 'pending_dispatch')
      : false;
    const pending = recordCarriesPending
      ? isSendTimeoutPayload(nodeState?.pending_dispatch)
        ? nodeState.pending_dispatch
        : null
      : storedContext.pendingDispatch;

    if (hasTimeoutIncrease && pending && opts.pendingDispatchId === undefined) {
      throw new Error(`pendingDispatchId is required to resume timed-out dispatch '${pending.dispatch_id}'`);
    }
    if (opts.pendingDispatchId !== undefined) {
      if (!pending) {
        throw new Error(`Autoloop run '${runId}' has no pending dispatch to match '${opts.pendingDispatchId}'`);
      }
      if (opts.pendingDispatchId !== pending.dispatch_id) {
        throw new Error(
          `pending dispatch '${opts.pendingDispatchId}' does not match stored dispatch '${pending.dispatch_id}'`,
        );
      }
    }

    const nextSendTimeoutMs = opts.sendTimeoutMs ?? storedContext.effectiveSendTimeoutMs;
    if (hasTimeoutIncrease) validateSendTimeoutIncrease(nextSendTimeoutMs, storedContext.effectiveSendTimeoutMs);

    const migration: Omit<SendTimeoutMigrationAuditRecord, 'ts' | 'timestamp' | 'kind' | 'actor'> | undefined =
      hasTimeoutIncrease
        ? {
            runId,
            field: 'sendTimeoutMs',
            oldValue: storedContext.effectiveSendTimeoutMs,
            newValue: nextSendTimeoutMs,
            reason: pending ? 'recoverable_send_timeout_resume' : 'stored_run_resume',
            ...(pending ? { pendingDispatchId: pending.dispatch_id } : {}),
          }
        : undefined;
    const preparedMigration = migration ? prepareSendTimeoutMigrationAppend(workspace, migration) : undefined;
    let migrationCommitted = false;
    try {
      // Custom-engine configs are never persisted (they can carry secrets), so
      // a resume must be given them again by the caller.
      return await this._resumeAutoloopRun(
        runId,
        {
          ...config,
          // Effective migrations are replayed from append-only audit rather
          // than written back into the immutable original spec.
          sendTimeoutMs: nextSendTimeoutMs,
          plannerCustomEngine: opts.plannerCustomEngine,
          coderCustomEngine: opts.coderCustomEngine,
          reviewerCustomEngine: opts.reviewerCustomEngine,
        } as Parameters<SessionManager['_bootAutoloop']>[0],
        {
          timeoutMigration: hasTimeoutIncrease,
          commitTimeoutMigration: preparedMigration
            ? () => {
                if (migrationCommitted) return;
                commitPreparedSendTimeoutMigration(preparedMigration);
                migrationCommitted = true;
              }
            : undefined,
        },
      );
    } finally {
      if (preparedMigration) {
        try {
          fs.closeSync(preparedMigration.fd);
        } catch (err) {
          // Descriptor cleanup cannot retroactively turn a committed append
          // and successful startup into a failed migration.
          this.logger.warn?.(`[autoloop/${runId}] failed to close migration audit: ${(err as Error).message}`);
        }
      }
    }
  }

  /** Re-attach a stored autoloop run: same run id, same spec, fresh engine. */
  private async _resumeAutoloopRun(
    runId: string,
    config: Parameters<SessionManager['_bootAutoloop']>[0],
    opts: { timeoutMigration?: boolean; commitTimeoutMigration?: () => void } = {},
  ): Promise<AutoloopState> {
    const tag = `${runId}:${randomUUID()}`;
    const ready = new Promise<{ plannerSession: string; state: AutoloopState }>((resolve, reject) => {
      this._autoloopReady.set(tag, { resolve, reject });
    });
    this._autoloopStarting.set(tag, runId);
    // The custom-engine configs the caller re-supplied go into the run's secret
    // bag, which is where the node reads them from. They used to be stashed in a
    // separate map the executor no longer consulted, so a resume in a fresh
    // process — the case that matters — silently got none of them.
    const secrets = {
      plannerCustomEngine: config.plannerCustomEngine,
      coderCustomEngine: config.coderCustomEngine,
      reviewerCustomEngine: config.reviewerCustomEngine,
      // Resume-only effective value. This travels in the in-memory bag so the
      // immutable spec continues to describe the run's original configuration.
      sendTimeoutMs: config.sendTimeoutMs,
      _resumeTimeoutMigration: opts.timeoutMigration || undefined,
      _commitTimeoutMigration: opts.commitTimeoutMigration,
    };
    try {
      // `restart: true` because an autoloop resume means "bring the loop back
      // up", not "carry on from where the kernel left off" — the run is
      // normally terminated when someone resumes it.
      const record = await this.kernel.resume(runId, { restart: true, secrets, tag });
      // Race readiness against the run ending: a node that fails before it
      // publishes would otherwise leave this awaiting a signal that is never
      // coming.
      const finished = this.kernel
        .wait(record.runId)
        .then((r) => Promise.reject(new Error(r?.error ?? `autoloop run '${runId}' ended before it came up`)));
      const { state } = await Promise.race([ready, finished]);
      return state;
    } finally {
      this._autoloopReady.delete(tag);
      this._autoloopStarting.delete(tag);
    }
  }

  /**
   * Delete a run: really gone, not paused.
   *
   * The two `Set` fences this used to open with — one refusing a delete while a
   * start was in flight, one blocking a concurrent start during the async
   * teardown — protected a shared `Map` that no longer exists. Cancelling the
   * run is what stops it, and the run store refuses to recreate a live id.
   */
  async autoloopDelete(runId: string): Promise<boolean> {
    // Refuse to tear down a run that is still coming up: its Planner session is
    // mid-startSession, so deleting now would drop the run and orphan a session
    // that finishes starting a moment later. `_autoloopReady` holds an entry for
    // exactly the window between "run created" and "engine up", which is the
    // window that used to need a dedicated `_startingAutoloops` Set.
    if ([...this._autoloopStarting.values()].includes(runId)) {
      throw new Error(`Autoloop with id '${runId}' is still starting`);
    }
    const ctx = this.kernel.handle<AutoloopHandle & { runner: AutoloopRunner; dispatcher: ClaudeAgentDispatcher }>(
      runId,
      LEGACY_NODE,
    );
    let touched = false;
    if (ctx) {
      // Delete = "really gone". Call dispatcher.shutdown directly with
      // purge:true so persistedSessions entries are removed too —
      // otherwise the Claude Planner conversation lingers on disk and the
      // run could be /resume'd back to life. Bypassing runner.send is
      // intentional: the runner's terminate path is meant to be the
      // soft-pause we use for autoloopStop / autoloopResume, which keeps
      // persisted state intact.
      try {
        await ctx.dispatcher.shutdown('user-delete', { purge: true });
      } catch (err) {
        this.logger.warn?.(`[autoloop/${runId}] dispatcher shutdown during delete failed: ${(err as Error).message}`);
      }
      try {
        ctx.runner.stop();
      } catch {
        /* runner may already be stopped */
      }
      this.kernel.cancel(runId);
      touched = true;
    } else {
      // Disk-only run: ensure any leftover persistedSessions entry for the
      // Planner is cleaned up so it isn't resumed by accident later.
      try {
        await this.stopSession(`autoloop-${runId}-planner`);
      } catch {
        /* session not in memory — fine */
      }
      for (const role of ['planner', 'coder', 'reviewer']) this._forgetPersisted(`autoloop-${runId}-${role}`);
      this._savePersisted();
    }
    // No registry to scrub: the run record IS the registry, and removing it is
    // the delete. The ledger directory under tasks/<runId>/ is deliberately left
    // alone — postmortem artifacts (chat history, push log, plan.md) outlive the
    // run, exactly as before.
    if (loadRun(runId)) {
      this.kernel.delete(runId);
      touched = true;
    }
    return touched;
  }

  /** Used by embedded-server to attach SSE listeners. Live runs only. */
  getAutoloop(runId: string): { runner: AutoloopRunner; dispatcher: ClaudeAgentDispatcher } | undefined {
    const handle = this.kernel.handle<{ runner: AutoloopRunner; dispatcher: ClaudeAgentDispatcher }>(
      runId,
      LEGACY_NODE,
    );
    return handle ? { runner: handle.runner, dispatcher: handle.dispatcher } : undefined;
  }

  private _cleanupIdleSessions(): void {
    const ttlMs = this.pluginConfig.sessionTtlMinutes * 60_000;
    const now = Date.now();
    let pidsChanged = false;
    // Not idle while it, or a session working for it, is doing something, nor while its swarm has work in
    // flight, coordinator and workers alike: its idle time counts from the end of that.
    for (const [name, managed] of this.sessions) {
      if (managed.stopping) continue;
      if (this._busy(name, managed) || this._swarms.get(managed.config.swarmOf ?? name)?.active) {
        managed.lastActivity = now;
        continue;
      }
      if (now - managed.lastActivity > ttlMs) {
        const swarm = this._swarms.get(name);
        if (swarm) {
          this._swarms.delete(name);
          void swarm.detach(true).catch(() => undefined);
        }
        this.logger.info(`Cleaning up idle in-memory session: ${name}`);
        // What a worker spent stays with the session it worked for; a session's delegates go with it.
        this._retireWorker(name, managed);
        for (const child of this._delegatesOf(name)) {
          void this.stopSession(child).catch((err: Error) =>
            this.logger.warn(`[SessionManager] ${name}: its delegate ${child} did not stop cleanly: ${err.message}`),
          );
        }
        try {
          managed.session.stop();
        } catch {
          // Best-effort — session may already be dead; must not block TTL cleanup
        }
        this._removeSession(name);
        this._delegation?.revoke(name);
        // The child is gone, so its PID must go too — `stopSession` does this
        // and the TTL path did not, so `_activePids` only ever grew and the
        // next `_savePids()` rewrote those dead PIDs to disk under the current
        // owner. After an unclean exit `_cleanupOrphanedPids()` reads them back
        // and probes each one; a PID the OS has since recycled to a
        // coding-CLI-shaped process gets killed.
        this._forgetPid(name);
        pidsChanged = true;
        // NOTE: do NOT delete from persistedSessions — idle cleanup is
        // in-memory only. Persisted entries survive for PERSIST_DISK_TTL_MS
        // (7 days) so the session can be resumed after a gateway restart.
      }
    }
    if (pidsChanged) this._savePids();
    // Entries past the longer disk TTL go from this process's view only: another process may have used the
    // session since, and the file drops an entry by its own age whenever it is read.
    this._refreshPersisted();
    for (const [name, entry] of this.persistedSessions) {
      if (now - entry.lastActivity > PERSIST_DISK_TTL_MS && !this._persistDirty.has(name)) {
        this.persistedSessions.delete(name);
      }
    }
  }
}

/**
 * Node kinds only UltraApp's own build pipeline places. Their fields (the app's
 * directories, slug and version) are trusted as UltraApp wrote them, so a
 * caller's spec may not use them, directly or inside an inline subflow, and a
 * subflow may not name a stored run that does.
 */
const INTERNAL_NODE_KINDS: ReadonlySet<string> = new Set(['ultraapp_synth', 'ultraapp_deploy']);

function hasInternalNodes(spec: WorkflowSpec): boolean {
  return (spec.nodes ?? []).some(
    (n) =>
      INTERNAL_NODE_KINDS.has(n.kind) ||
      (n.kind === 'subflow' && typeof n.workflow === 'object' && n.workflow !== null && hasInternalNodes(n.workflow)),
  );
}

function refuseInternalNodes(spec: WorkflowSpec): void {
  if (spec && Array.isArray(spec.nodes) && hasInternalNodes(spec)) {
    throw new Error(
      `Workflow '${spec.name}' uses a node kind internal to UltraApp (${[...INTERNAL_NODE_KINDS].join(', ')})`,
    );
  }
}
