/**
 * ACP Session — drives any agent that speaks the Agent Client Protocol on stdio.
 *
 * `acp-server.ts` is the other half: there the orchestrator is the agent. Here
 * it is the client, so one wrapper covers every ACP agent (`kimi acp`,
 * `opencode acp`, a Claude Code ACP adapter, …) with no per-agent parsing. The
 * agent process lives as long as the session; each send is one `session/prompt`.
 *
 * Protocol notes (`@agentclientprotocol/sdk` 1.3.0, protocol v1):
 *   - `initialize` → `session/new` (or `session/load` / `session/resume` for a
 *     stored session id) → `session/prompt` per send. The prompt's response
 *     carries the stop reason; text, tool calls and usage arrive before it as
 *     `session/update` notifications.
 *   - The client advertises no `fs` or `terminal` capability, so the agent
 *     reads, writes and runs commands with its own tools, in its own process.
 *   - `session/request_permission` is answered at once from the session's
 *     permission mode. Nothing here can put a question to a person, and an
 *     unanswered request would hold the turn until it times out.
 *   - An interrupt (`interruptRun`: `session_interrupt`, a spend cap) is
 *     `session/cancel` for the prompt in flight; the agent ends the prompt with
 *     stop reason `cancelled`, and its process and session stay for the next send.
 *   - What the agent advertises is what the session can do (acp-capabilities.ts):
 *     the commands of `available_commands_update` run as the prompt `/name args`
 *     (`commandStyle: 'text'`); its session modes are set with `session/set_mode`
 *     (or its `mode` config option) — `acpMode` at start, its plan mode for a
 *     `plan` send, the `mode` command; its `model` and thought-level config
 *     options (or `session/set_model`) take the session's model and effort at
 *     start, a live switch, and a model or effort for one send, put back after
 *     it. A value the agent does not offer is refused before anything is sent.
 *     Its `plan` updates are the latest plan, on the turn's result and in status.
 *   - An agent's own extensions (`AcpAgentConfig.extension`) can report, by a
 *     notification, every turn that ends — with its usage, and including a turn
 *     the agent started itself (a background workflow reporting back, a
 *     scheduled prompt). Such a turn is delivered as an engine turn
 *     (`SESSION_EVENT.UNSOLICITED_RESULT`), with the text that arrived while no
 *     prompt was in flight. They can also read the agent's plan from its own
 *     methods (Cursor's todo list), and give the agent process an environment of
 *     the session's own (a config directory the agent may write).
 */

import { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';

import { AcpAgentState, type AcpPlanEntry, type AcpSetting, type AcpTurnSettings } from './acp-capabilities.js';
import { killEngineGroupLater, killEngineTree, signalEngineGroup, spawnEngine } from './engine-spawn.js';
import { resolveAcpAgent } from './engine-presets.js';
import { resolveAlias } from './models.js';
import {
  SESSION_EVENT,
  MAX_HISTORY_ITEMS,
  DEFAULT_HISTORY_LIMIT,
  TURN_TIMEOUT_MS,
  AUX_TIMEOUT_MS,
} from './constants.js';
import type {
  AcpAgentConfig,
  ContextBreakdown,
  McpTransport,
  CommandOutcome,
  CostBreakdown,
  EffortLevel,
  EngineCommand,
  ISession,
  SessionConfig,
  SessionSendOptions,
  SessionStats,
  StreamCallbacks,
  StreamEvent,
  TurnResult,
} from './types.js';
import { sanitizeSecrets } from './sanitize.js';
import { StderrTail } from './stderr-tail.js';
import { acpMcpServers, type AcpMcpCapabilities } from './mcp-servers.js';
import { generatedMediaFields, type GrokMedia } from './grok-cli.js';
import { readImageFile } from './validation.js';
import type { NativeModes } from './modes.js';

/**
 * The waits before a prompt is sent again that the agent ended `cancelled` with
 * nothing done and no cancel of this client's: an agent still settling from the
 * previous turn's cancel. Measured on CodeBuddy Code 2.190.0, whose every prompt
 * within about half a second of a cancel ends at once `cancelled`, and runs
 * normally after 0.5 s.
 */
const STALE_CANCEL_WAITS_MS = [500, 1_500, 3_000];
/** The updates that say the agent worked on the prompt in flight. */
const TURN_WORK_UPDATES = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
]);
/** How long a send waits for the agent to end the prompt of a turn that timed out before it. */
const ABANDONED_WAIT_MS = 5_000;
/** The most of an error's `data` put in its message when it has no known shape. */
const MAX_ERROR_DATA_CHARS = 500;
/** How long a mode, model or effort change may take the agent. */
const SETTING_TIMEOUT_MS = 30_000;
/** How long an exited agent's stderr may take to be read to its end. */
const STDERR_DRAIN_MS = 500;
/** How long after its connection closed an agent's exit may take to be reported. */
const EXIT_REPORT_MS = 2_000;
/** How long `listCommands` waits for the agent's first command list. */
const COMMANDS_WAIT_MS = 5_000;
/**
 * How long past the timeout of the send that launched it a background run still
 * counts, at least: whoever waits for the run until that timeout (a send's
 * `awaitBackground`, a mode's time) finds it pending then, and its wait timed
 * out, rather than a run that stopped counting read as one that reported back.
 */
const RUN_PAST_SEND_TIMEOUT_MS = 60_000;
/** How often the files of runs that report by a file are read (`background.fromTool`). */
const FILE_RUN_POLL_MS = 2_000;

/** A turn's end as an agent extension reports it. */
export interface AcpTurnEnd {
  sessionId: string;
  /** The agent's id of the prompt the turn ran (grok: `workflow-completed-<run>-<rev>` for a run reporting back). */
  promptId?: string;
  stopReason?: string;
  /** Why the turn failed, when it did. */
  error?: string;
  /** This turn's own usage, not session totals; `inputTokens` includes the cached reads. */
  usage?: { inputTokens: number; outputTokens: number; cachedReadTokens?: number; costUsd?: number };
}

/** A plan an agent extension reported: the entries, and the agent session they belong to when it says. */
export interface AcpPlanReport {
  sessionId?: string;
  entries: AcpPlanEntry[];
  /** The plan as a document, when the agent wrote one; it is added to the reply of the turn that wrote it. */
  text?: string;
}

/** A run in the background that a prompt started, as the agent's reply says. */
export interface AcpBackgroundLaunch {
  /** Its name in the reply, for the log. */
  name: string;
  /** How long it counts without reporting back: the timeout of the command that launched it. */
  timeoutMs: number;
}

/**
 * A run a finished tool call launched that reports back by a file it writes,
 * not by a turn (Qoder's `Workflow` runs): `read` says whether it is over, and
 * with what report.
 */
export interface AcpFileRun {
  /** The agent's id for it. */
  id: string;
  /** Its name, for the log. */
  name: string;
  /** How long it counts without reporting back. */
  timeoutMs: number;
  /** Its outcome and report once it is over; undefined while it runs or its file is not whole yet. */
  read(): { ok: boolean; report: string } | undefined;
}

/** A finished tool call's output as text: its content blocks' text, else its raw output. */
export function toolOutputText(content: unknown, rawOutput: unknown): string {
  const parts: string[] = [];
  for (const block of Array.isArray(content) ? content : []) {
    const inner = (block as { content?: { type?: unknown; text?: unknown } } | null)?.content;
    if (inner?.type === 'text' && typeof inner.text === 'string') parts.push(inner.text);
  }
  if (parts.length) return parts.join('\n');
  if (typeof rawOutput === 'string') return rawOutput;
  return rawOutput === undefined || rawOutput === null ? '' : JSON.stringify(rawOutput);
}

/** A run the agent named while it goes on: the agent session it belongs to, and its id. */
export interface AcpRunNamed {
  sessionId: string;
  runId: string;
}

/** What the client reads from one agent's protocol extensions. */
export interface AcpExtension {
  /** Extension notifications to listen to, each with a reader that returns the turn end it reports, if any. */
  turnEnds?: Record<string, (params: unknown) => AcpTurnEnd | undefined>;
  /**
   * Extension methods that carry the agent's plan, each with a reader given the
   * plan so far. Read whether the agent sends one as a request or a
   * notification; a request is answered "method not found", as by a client that
   * does not implement it, so the agent goes on as it would without this.
   */
  plans?: Record<string, (params: unknown, previous: AcpPlanEntry[] | undefined) => AcpPlanReport | undefined>;
  /**
   * The environment the agent process starts with, made for this session (a
   * config directory of its own the agent may write), and how to remove it once
   * the process has exited.
   */
  environment?(): { env: Record<string, string>; dispose(): void } | undefined;
  /** The remote MCP transports the agent connects with, where they differ from the `mcpCapabilities` it declares. */
  mcpCapabilities?: AcpMcpCapabilities;
  /**
   * The image or video a finished tool call saved, read from its `rawOutput`
   * (`prompt` is the call's own, from its `rawInput`); returned on the send
   * result as `images` / `videos`.
   */
  media?(rawOutput: unknown, prompt: string | undefined): GrokMedia | undefined;
  /**
   * Runs a prompt leaves going in the background, each reporting back later as a
   * turn the agent starts itself (grok's `/deep-research` and `/workflow` runs):
   * `launched` reads the runs the agent's reply says the prompt started, `reports`
   * names the run a turn's end reports, if any, and `named` lists the extension
   * notifications that name a run by its id while it goes on, each with its
   * reader. A run the session started counts as its `pendingBackground` until it
   * reports back, the agent process ends, or its `timeoutMs` is up.
   */
  background?: {
    launched(prompt: string, reply: string): AcpBackgroundLaunch[];
    reports(end: AcpTurnEnd): string | undefined;
    named?: Record<string, (params: unknown) => AcpRunNamed | undefined>;
    /**
     * A finished run's notice, read from what the agent hands the turn that reports
     * it as the user's message: the run, and its whole report, which then is that
     * turn's text (the agent's own reply may only point at it).
     */
    notice?(text: string): { runId: string; report?: string } | undefined;
    /**
     * What the agent's own record says the session spent in the turns that ended
     * at or after `since`, a run's workers included, where its stream reports less;
     * read when a run reports back, and the difference added.
     */
    spent?(
      bin: string,
      agentSessionId: string,
      since: number,
      cwd: string | undefined,
    ): Promise<NonNullable<AcpTurnEnd['usage']> | undefined>;
    /**
     * A run a finished tool call says it launched, read from the call's output,
     * that reports by a file rather than a turn. It counts as the session's
     * background work until it is over; its report is then the text of an engine
     * turn, as a run's that reports back in a turn of the agent's.
     */
    fromTool?(output: string): AcpFileRun | undefined;
  };
  /** The modes the agent runs itself (`src/modes.ts`), as the session's `nativeModes`. */
  nativeModes?: NativeModes;
  /**
   * What the agent's own record says a turn used beyond the usage its prompt
   * response reported (TRAE's review threads), read as the turn ends and added
   * to it: the agent's session id, and when the turn's prompt was sent.
   */
  unreported?(agentSessionId: string, since: number): NonNullable<AcpTurnEnd['usage']> | undefined;
}

const ACP_EXTENSIONS = new Map<string, AcpExtension>();

/** Register an agent's extensions under `name`, for presets that name it in `extension`. */
export function registerAcpExtension(name: string, extension: AcpExtension): void {
  ACP_EXTENSIONS.set(name, extension);
}

/** The session updates that describe the session rather than a turn. */
const STATE_UPDATES: ReadonlySet<string> = new Set([
  'available_commands_update',
  'current_mode_update',
  'config_option_update',
  'plan',
  'plan_update',
  'plan_removed',
]);
/** At most this many of them are kept from before the session id is known. */
const MAX_EARLY_UPDATES = 50;

/**
 * Extension environments whose agent process has not been seen to exit, with
 * that process. As this process exits — a server stopping its sessions exits
 * before their agents' exits are reported — each agent is killed first and its
 * environment removed after, so the agent never runs on a directory that is gone.
 */
const LIVE_ENVIRONMENTS = new Map<() => void, ChildProcess>();
let environmentsHooked = false;

function removeAtExit(dispose: () => void, proc: ChildProcess): void {
  LIVE_ENVIRONMENTS.set(dispose, proc);
  if (environmentsHooked) return;
  environmentsHooked = true;
  process.once('exit', () => {
    for (const [d, child] of LIVE_ENVIRONMENTS) {
      try {
        if (child.exitCode === null && child.signalCode === null) signalEngineGroup(child, 'SIGKILL');
        d();
      } catch {
        // Already gone.
      }
    }
  });
}

/** A setting request, as an error names it. */
function describeSetting(setting: AcpSetting): string {
  if (setting.method === 'session/set_mode') return `mode '${setting.modeId}'`;
  if (setting.method === 'session/set_model') return `model '${setting.modelId}'`;
  return `${setting.configId} '${setting.value}'`;
}

/** An agent's error with the detail it put in `data`. */
function errorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const detail = errorDetail((err as { data?: unknown } | undefined)?.data);
  return detail && !message.includes(detail) ? `${message} (${detail})` : message;
}

/**
 * The text in an error's `data`. An agent built on the ACP SDK answers a thrown error with `Internal error`
 * and its text in `details`, or, where that text is JSON (a provider's error body), with the parsed JSON.
 */
function errorDetail(data: unknown): string {
  if (typeof data === 'string') return data;
  if (!data || typeof data !== 'object') return '';
  const d = data as { details?: unknown; message?: unknown; error?: { message?: unknown } | null };
  const said = [d.details, d.message, d.error?.message].find((t) => typeof t === 'string' && t);
  if (said) return said as string;
  return Object.keys(d).length ? JSON.stringify(d).slice(0, MAX_ERROR_DATA_CHARS) : '';
}

/** `err` with what its `data` says in the message, where callers and the usage-limit check read it. */
function withDetail(err: unknown): unknown {
  if ((err as { data?: unknown } | undefined)?.data === undefined) return err;
  return new Error(sanitizeSecrets(errorText(err)), { cause: err });
}

/** What an agent has reported of its session's spend, as running totals. */
export interface AcpTotals {
  costUsd: number;
  tokensIn: number;
  tokensOut: number;
  cachedTokens: number;
}

const NO_TOTALS: AcpTotals = { costUsd: 0, tokensIn: 0, tokensOut: 0, cachedTokens: 0 };

/** How long a run's report waits for the agent's record of its spend (`background.spent`). */
const RECONCILE_MS = 20_000;

/** Tool-call kinds (ACP `ToolKind`) that only read. */
const READ_KINDS: ReadonlySet<string> = new Set(['read', 'search', 'think']);
/** Tool-call kinds that change files in the workspace. */
const EDIT_KINDS: ReadonlySet<string> = new Set(['edit', 'delete', 'move']);

/**
 * Whether the session's permission mode lets the agent make a tool call of
 * `kind` without asking, as Claude Code's modes do: `bypassPermissions` and
 * `auto` allow every call; `acceptEdits` reads and edits files but runs no
 * command and fetches nothing; `dontAsk` only reads; any other mode (`plan`,
 * `default`) allows nothing. A call of no kind, or of `execute`, `fetch`,
 * `switch_mode` or `other`, counts as one the mode would ask about.
 */
export function acpPermits(mode: string | undefined, kind: string | undefined): boolean {
  if (mode === 'bypassPermissions' || mode === 'auto') return true;
  if (!kind) return false;
  if (mode === 'acceptEdits') return READ_KINDS.has(kind) || EDIT_KINDS.has(kind);
  if (mode === 'dontAsk') return READ_KINDS.has(kind);
  return false;
}

/**
 * Whether an edit the agent asks about is one `acceptEdits` takes: in the session's directory or one of its added
 * ones, as Claude Code's mode accepts edits only in its working directories. The agent names the files
 * (`locations`); a call that names none is taken by its kind alone, which is all there is to go on.
 */
export function acpEditInside(
  locations: ReadonlyArray<{ path: string }> | null | undefined,
  cwd: string,
  addDir: readonly string[] = [],
): boolean {
  if (!locations?.length) return true;
  const under = (root: string, at: string): boolean => {
    const rel = path.relative(root, at);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  const roots = [cwd, ...addDir].map((d) => path.resolve(cwd, d));
  const realRoots = roots.map(realPath);
  return locations.every((l) => {
    const at = path.resolve(cwd, l.path);
    // A directory may be named through a link (macOS's /var is /private/var): either spelling counts.
    const real = realPath(at);
    return roots.some((root) => under(root, at)) || realRoots.some((root) => under(root, real));
  });
}

/** A path with its links resolved, as far as it exists: a file not written yet is its directory's real path. */
function realPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    const parent = path.dirname(p);
    return parent === p ? p : path.join(realPath(parent), path.basename(p));
  }
}

export class PersistentAcpSession extends EventEmitter implements ISession {
  private readonly options: SessionConfig;
  private readonly agent: AcpAgentConfig;
  private proc: ChildProcess | null = null;
  private conn: acp.ClientConnection | null = null;
  /** The session's MCP servers in ACP's shape, kept for every ACP session it opens. */
  private acpMcpServers: acp.McpServer[] = [];
  /** The MCP transports the agent takes, once it has started: stdio, and what its `mcpCapabilities` add. */
  mcpTransports?: McpTransport[];
  private acpSessionId?: string;
  private _isReady = false;
  private _isPaused = false;
  private _isBusy = false;
  private _startTime: string | null = null;
  private _history: Array<{ time: string; type: string; event: unknown }> = [];
  private _requests = 0;

  /**
   * `systemPrompt` and `appendSystemPrompt`, waiting for the first prompt of a new
   * session. ACP has no system-prompt channel, so they go at the top of the first
   * message, as the one-shot engines do it — a council seat's charter travels this
   * way. A resumed session already holds them.
   */
  private pendingInstructions?: string;

  /** The turn in flight: its text so far and how to fail it if the process dies. */
  private turnText = '';
  /** The media the agent's tools generate, where its extension reads what they saved. */
  get mediaGeneration(): { images: string; videos: string } | undefined {
    return this.extension?.media
      ? {
          images: "the agent's image tool, read by its extension (grok's and Cursor's)",
          videos: "the agent's video tool, read by its extension (grok's and Cursor's)",
        }
      : undefined;
  }

  /** Images and videos the turn's tool calls saved, and the prompt each media call was given, by id. */
  private turnMedia: GrokMedia[] = [];
  private toolPrompts = new Map<string, string>();
  private turnFail: ((e: Error) => void) | null = null;
  /** Rejects when the agent process has ended, with its exit code and the end of its stderr. */
  private exited?: Promise<never>;
  /**
   * The prompt of a turn that timed out, while the agent has not ended it: what it still says belongs to no
   * turn, and its permission requests are answered `cancelled`. `usage` is its own, as the extension reports it.
   */
  private abandoned?: { settled: Promise<void>; usage?: AcpTurnEnd['usage'] };
  /** Ends the wait of a turn for the `abandoned` prompt. */
  private abandonedWake?: () => void;
  /** The turn's prompt has been sent and not answered yet: what `session/cancel` reaches. */
  private promptPending = false;
  /** `interruptRun` was asked to stop the turn in flight. */
  private cancelAsked = false;
  /** Text, thoughts and tool calls the agent has reported for the turn in flight. */
  private turnWork = 0;
  /** The turn in flight's usage, as the agent's extension reported it before the prompt answered. */
  private turnUsage?: AcpTurnEnd['usage'];
  /** While a prompt is in flight, for `liveSpend`: the session's cost when it was sent. */
  private turnLive?: { costBase: number };
  /**
   * What the turns of the agent's other sessions (its subagents, the workers of
   * a background run) have reported spending, through the extension, since the
   * prompt in flight was sent, or, between prompts, since the last one ended:
   * what `liveSpend` adds. Not in the session's totals (`_onOtherSessionTurn`).
   */
  private otherSessionsUsd = 0;
  /** What the turn in flight puts back when it ends (a model, effort or mode for that turn only). */
  private turnRestore?: AcpTurnSettings['restore'];
  /** Text that arrived while no prompt was in flight: a turn the agent started itself. */
  private engineText = '';
  /** What the agent handed a turn it started itself as the user's message (a finished run's notice). */
  private engineUserText = '';
  /** When the prompt in flight started, and what the session had spent then. */
  private promptStart?: AcpTotals & { at: number };
  /**
   * Where the spend of the session's runs is reckoned from (`background.spent`):
   * the start of the prompt that launched the first of the runs now counting.
   */
  private runSpendBase?: AcpTotals & { at: number };
  /** The same for runs that all ended while a prompt was in flight: read once that prompt's own usage is in. */
  private reconcileDue?: AcpTotals & { at: number };
  /** The totals the agent last reported for its session (`usage_update.cost`, `PromptResponse.usage`). */
  private reported: AcpTotals = { ...NO_TOTALS };
  /** What its session had spent before this one resumed it, and so is not this session's. */
  private resumedAt: AcpTotals = { ...NO_TOTALS };
  /** What this session had spent when it opened the agent session it is on (`newConversation`). */
  private carried: AcpTotals = { ...NO_TOTALS };
  /**
   * Runs the session's prompts started in the background that have not reported
   * back (`AcpExtension.background`), oldest first: each with the agent's id for
   * it once the agent has named it, and the time it stops counting.
   */
  private runs: Array<{ name: string; id?: string; until: number }> = [];
  /** Runs that stopped counting unreported (`_expireRuns`) since the agent process started. */
  private expiredRuns = 0;
  /** Runs the agent named that are not the session's to count (another's, or one whose time was up). */
  private runsElsewhere = new Set<string>();
  /** Runs first named while the prompt in flight ran: the ones its reply may say it started. */
  private turnRuns: string[] = [];
  /** Runs that reported back, by the agent's id for them: a run reports once. */
  private runsReported = new Set<string>();
  /** Fires when the first of `runs` is out of time. */
  private runsTimer?: NodeJS.Timeout;
  /** The session's runs that report by a file (`background.fromTool`), by id, while they count. */
  private fileRuns = new Map<string, AcpFileRun>();
  /** File runs the prompt in flight launched: counted once its reply is in. */
  private turnFileRuns: AcpFileRun[] = [];
  /** Reads the file runs' files while any counts. */
  private fileRunsTimer?: NodeJS.Timeout;
  private readonly extension?: AcpExtension;
  /** Removes what the extension made for the process, once it has exited. */
  private disposeEnvironment?: () => void;

  /** What the agent advertised: commands, modes, config options, models, its plan. */
  private readonly state: AcpAgentState;
  /** The agent takes images in a prompt (`promptCapabilities.image` at `initialize`). */
  private promptImages = false;

  /** Whether a send's images reach this agent: it declared image prompts at `initialize`. */
  get takesImages(): boolean {
    return this.promptImages;
  }
  /** State updates that came before the agent's session id was known (an agent may list its commands then). */
  private earlyUpdates: acp.SessionNotification[] = [];
  /** Waiters for the agent's first command list. */
  private commandWaiters: Array<() => void> = [];
  /** Set once `listCommands` has waited for a first list: an agent that sent none by then lists none. */
  private commandsWaited = false;

  /** A `/name args` message runs the agent's command `name`. */
  readonly commandStyle = 'text' as const;
  /** A plan per send runs in the agent's plan mode when it offers one; else clawo puts the plan instruction in the message. */
  get planPerSend(): boolean {
    return !!this.state.planMode();
  }
  /** A send can run on another model the agent offers, put back after the turn. */
  readonly perSendModel = true;
  /** The modes the agent runs itself, as its preset's extension declares them. */
  get nativeModes(): NativeModes | undefined {
    return this.extension?.nativeModes;
  }

  public sessionId?: string;
  private _stats = {
    turns: 0,
    turnsSucceeded: 0,
    toolCalls: 0,
    toolErrors: 0,
    tokensIn: 0,
    tokensOut: 0,
    cachedTokens: 0,
    costUsd: 0,
    /** True once the agent has reported a cost; the registry estimate is then never used. */
    costReported: false,
    contextUsed: 0,
    contextSize: 0,
    lastActivity: null as string | null,
  };

  constructor(config: SessionConfig) {
    super();
    const agent = resolveAcpAgent(config.acpAgent);
    if (!agent) throw new Error("engine 'acp' needs `acpAgent`: a bundled preset id or an inline config");
    // The agent's tools run inside the agent process; this client only sees the
    // permission requests the agent chooses to send. Nothing here can stop a write,
    // so a read-only session is refused rather than run writable under that label.
    if (config.sandboxMode === 'read-only') {
      throw new Error(
        `ACP agent '${agent.name}' cannot be held to sandboxMode 'read-only': its tools run inside the agent. ` +
          "permissionMode 'plan' rejects the permission requests it sends, for agents that ask.",
      );
    }
    this.agent = agent;
    this.options = { ...config, permissionMode: config.permissionMode || 'bypassPermissions' };
    this.state = new AcpAgentState(agent.name);
    if (agent.extension) {
      this.extension = ACP_EXTENSIONS.get(agent.extension);
      if (!this.extension) throw new Error(`ACP agent '${agent.name}' names an unknown extension '${agent.extension}'`);
    }
  }

  // ── Property accessors ─────────────────────────────────────────────────

  get pid(): number | undefined {
    return this.proc?.pid ?? undefined;
  }
  get isReady(): boolean {
    return this._isReady;
  }
  get isPaused(): boolean {
    return this._isPaused;
  }
  get isBusy(): boolean {
    return this._isBusy;
  }
  /** The agent's own session id; a later session resumes it. */
  get agentSessionId(): string | undefined {
    return this.acpSessionId;
  }
  /** The totals the agent last reported for its session, for a later session that resumes it. */
  get reportedTotals(): AcpTotals {
    return { ...this.reported };
  }
  /**
   * What the agent had reported for the session this one is about to resume: its totals go on from there, so
   * only what comes on top is this session's. Set before `start`.
   */
  resumesFrom(totals: AcpTotals): void {
    this.reported = { ...totals };
    this.resumedAt = { ...totals };
  }
  /** The command that serves the agent. */
  get engineBinary(): string {
    return (this.agent.commandEnv && process.env[this.agent.commandEnv]) || this.agent.command;
  }

  /**
   * Open a new session on the same agent process (`session/new`); the next prompt
   * goes to it, with the instructions a new session gets.
   */
  async newConversation(): Promise<void> {
    if (!this.conn || !this._isReady) throw new Error('Session not ready. Call start() first.');
    if (this._isBusy) throw new Error('a new ACP session cannot be opened while a turn runs');
    // A new ACP session starts as the agent's default: the session's servers, model, effort and mode go on it again.
    const created = await this.conn.agent.request(acp.methods.agent.session.new, {
      cwd: this.options.cwd || process.cwd(),
      mcpServers: this.acpMcpServers,
    });
    this.acpSessionId = created.sessionId;
    // The new agent session's totals start at zero: they go on top of what this one has spent.
    const { costUsd, tokensIn, tokensOut, cachedTokens } = this._stats;
    this.carried = { costUsd, tokensIn, tokensOut, cachedTokens };
    this.reported = { ...NO_TOTALS };
    this.resumedAt = { ...NO_TOTALS };
    // A prompt still open is the old agent session's.
    this.abandoned = undefined;
    this.state.absorbSession(created);
    await this._applySessionSettings();
    this.pendingInstructions = this._newSessionInstructions();
    this._stats.contextUsed = 0;
  }

  /** The session's model, effort and mode, set on its ACP session (an effort the agent has no thought level for is not passed). */
  private async _applySessionSettings(): Promise<void> {
    const model = this.options.model?.trim();
    if (model) await this._applySetting(this.state.modelSetting(this.options.modelOverrides?.[model] ?? model));
    const effort = this.options.effort;
    if (effort && effort !== 'auto') {
      const setting = this.state.effortSetting(effort);
      if (setting) await this._applySetting(setting);
      else
        this.emit(SESSION_EVENT.LOG, `[acp] ${this.agent.name} has no thought level; effort '${effort}' is not passed`);
    }
    const mode = this.options.acpMode?.trim();
    if (mode) await this._applySetting(this.state.modeSetting(mode));
  }

  /** The context the agent last reported (`usage_update`), against its window. */
  async contextBreakdown(): Promise<ContextBreakdown | undefined> {
    if (this._stats.contextUsed <= 0) return undefined;
    const window = this._stats.contextSize || this.agent.contextWindow || 0;
    return { totalTokens: this._stats.contextUsed, ...(window ? { windowTokens: window } : {}) };
  }

  /** `systemPrompt` and `appendSystemPrompt`, for the first prompt of a new session. */
  private _newSessionInstructions(): string | undefined {
    const instructions = [this.options.systemPrompt, this.options.appendSystemPrompt]
      .map((t) => t?.trim())
      .filter(Boolean)
      .join('\n\n');
    return instructions || undefined;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────

  /** Start the agent and open its session. A start that fails stops the process it started: no one else would. */
  async start(): Promise<this> {
    try {
      return await this._start();
    } catch (err) {
      const reason = await this._exitReason(err);
      this.stop();
      throw withDetail(reason);
    }
  }

  /**
   * What to report for `err`: when it says the connection closed, the agent's exit, with its code and what
   * it printed last. stdout ends before the exit is reported, so that is waited for. `err` itself when it
   * says something else, when clawo stopped the agent, or when the agent closed stdout and lives on.
   */
  private async _exitReason(err: unknown): Promise<unknown> {
    if (!this.proc || !this.exited || !(err instanceof Error && /connection closed/i.test(err.message))) return err;
    let timer: NodeJS.Timeout | undefined;
    const lives = new Promise<unknown>((resolve) => {
      timer = setTimeout(() => resolve(err), EXIT_REPORT_MS);
    });
    try {
      return await Promise.race([this.exited.catch((exit: unknown) => exit), lives]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async _start(): Promise<this> {
    const cwd = path.resolve(this.options.cwd || process.cwd());
    if (!fs.existsSync(cwd)) fs.mkdirSync(cwd, { recursive: true });
    this.options.cwd = cwd;

    const command = this.engineBinary;
    const own = this.extension?.environment?.();
    this.disposeEnvironment = own?.dispose;
    let proc: ChildProcess;
    try {
      proc = spawnEngine(command, this.agent.args ?? [], {
        launcher: this.options.launcher,
        cwd,
        env: { ...process.env, ...this.agent.env, ...own?.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      this._disposeEnvironment();
      throw err;
    }
    if (own) removeAtExit(own.dispose, proc);
    this.proc = proc;
    const stderrTail = new StderrTail();
    proc.stderr?.on('data', (d: Buffer) => {
      stderrTail.add(d);
      this.emit(SESSION_EVENT.LOG, `[acp:${this.agent.name}] ${sanitizeSecrets(d.toString())}`);
    });
    const exited = new Promise<never>((_, reject) => {
      proc.once('error', (err) => {
        this._disposeEnvironment();
        reject(new Error(`could not start ${command}: ${err.message}`));
      });
      proc.once('exit', (code, signal) => {
        this._isReady = false;
        this._disposeEnvironment();
        this._endRuns();
        // The reason it printed may still be in the pipe; `close` follows once that is read, unless
        // a process it left behind holds the pipe open.
        const ended = (): void => {
          clearTimeout(timer);
          proc.removeListener('close', ended);
          const err = new Error(
            `ACP agent ${this.agent.name} exited (${signal ?? `code ${code}`})${stderrTail.suffix()}`,
          );
          // Not of an agent started since.
          if (!this.proc || this.proc === proc) {
            this.turnFail?.(err);
            this.turnFail = null;
            this.conn?.close(err);
          }
          reject(err);
          this.emit(SESSION_EVENT.CLOSE, code ?? 0);
        };
        const timer = setTimeout(ended, STDERR_DRAIN_MS);
        proc.once('close', ended);
      });
    });
    exited.catch(() => undefined);
    this.exited = exited;

    const stream = acp.ndJsonStream(
      Writable.toWeb(proc.stdin!) as WritableStream<Uint8Array>,
      Readable.toWeb(proc.stdout!) as ReadableStream<Uint8Array>,
    );
    const client = acp
      .client({ name: 'claw-orchestrator' })
      .onRequest(acp.methods.client.session.requestPermission, (ctx) => this._answerPermission(ctx.params))
      .onNotification(acp.methods.client.session.update, (ctx) => this._onUpdate(ctx.params));
    // A notification may end a turn, name a background run, or both: one handler per method reads each.
    const turnEnds = this.extension?.turnEnds ?? {};
    const runsNamed = this.extension?.background?.named ?? {};
    for (const method of new Set([...Object.keys(turnEnds), ...Object.keys(runsNamed)])) {
      client.onNotification(
        method,
        (params: unknown) => params,
        (ctx) => {
          this._onRunNamed(runsNamed[method]?.(ctx.params));
          this._onTurnEnd(turnEnds[method]?.(ctx.params));
        },
      );
    }
    for (const [method, read] of Object.entries(this.extension?.plans ?? {})) {
      const take = (params: unknown) => this._onPlanReport(read(params, this.state.plan));
      client.onNotification(
        method,
        (params: unknown) => params,
        (ctx) => take(ctx.params),
      );
      client.onRequest(
        method,
        (params: unknown) => params,
        (ctx) => {
          take(ctx.params);
          throw acp.RequestError.methodNotFound(method);
        },
      );
    }
    this.conn = client.connect(stream);
    // A closed connection is a dead session, whether or not the exit has been reported yet.
    this.conn.closed.then(
      () => (this._isReady = false),
      () => (this._isReady = false),
    );

    const agent = this.conn.agent;
    /**
     * `work` of the start, until the process exits or the agent has said nothing for too long. Generous: one
     * started through `npx` may be downloading itself, and `session/load` replays the whole conversation.
     */
    const answered = async <T>(what: string, work: Promise<T>, limitMs = AUX_TIMEOUT_MS): Promise<T> => {
      let timer: NodeJS.Timeout | undefined;
      const silent = new Promise<never>((_, reject) => {
        if (limitMs <= 0) return;
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `ACP agent ${this.agent.name} did not answer ${what} within ${limitMs} ms: ` +
                  'its command may not speak ACP, or it may be waiting for a login',
              ),
            ),
          limitMs,
        );
      });
      try {
        return await Promise.race([work, exited, silent]);
      } finally {
        clearTimeout(timer);
      }
    };
    const init = await answered(
      'initialize',
      agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: 'claw-orchestrator', version: '1' },
      }),
      // A launcher may queue the process for as long as it likes; stop() ends such a start.
      this.options.launcher?.length ? 0 : AUX_TIMEOUT_MS,
    );
    const caps = init.agentCapabilities ?? {};
    this.promptImages = caps.promptCapabilities?.image === true;
    // The session's MCP servers, in the shape ACP takes them: a remote one the
    // agent does not take (its mcpCapabilities, or its extension's) ends the start here.
    const mcpCaps = this.extension?.mcpCapabilities ?? caps.mcpCapabilities;
    this.mcpTransports = [
      'stdio',
      ...(mcpCaps?.http ? ['http' as const] : []),
      ...(mcpCaps?.sse ? ['sse' as const] : []),
    ];
    const mcpServers = acpMcpServers(this.options.mcpServers, mcpCaps, this.agent.name, cwd);
    this.acpMcpServers = mcpServers;

    const resumeId = this.options.resumeSessionId;
    if (resumeId) {
      // A stored id that cannot be honoured is an error, not a fresh session:
      // the caller asked for that conversation, and a new one would silently
      // drop everything it knew.
      if (caps.sessionCapabilities?.resume) {
        const resumed = await answered(
          'session/resume',
          agent.request(acp.methods.agent.session.resume, { sessionId: resumeId, cwd, mcpServers }),
        );
        this.state.absorbSession(resumed);
      } else if (caps.loadSession) {
        const loaded = await answered(
          'session/load',
          agent.request(acp.methods.agent.session.load, { sessionId: resumeId, cwd, mcpServers }),
        );
        this.state.absorbSession(loaded);
      } else {
        throw new Error(`ACP agent ${this.agent.name} cannot resume a session (no loadSession or resume capability)`);
      }
      // Set only now: `session/load` replays the conversation as updates
      // before it returns, and an update for an id not yet ours is dropped —
      // that history is not this session's work.
      this.acpSessionId = resumeId;
    } else {
      const created = await answered<acp.NewSessionResponse>(
        'session/new',
        agent.request(acp.methods.agent.session.new, { cwd, mcpServers }),
      );
      this.acpSessionId = created.sessionId;
      this.state.absorbSession(created);
      this.pendingInstructions = this._newSessionInstructions();
    }
    // What the agent said of the session before its id was known (grok lists its commands then).
    for (const early of this.earlyUpdates.splice(0)) {
      if (early.sessionId === this.acpSessionId) this._absorbState(early.update as unknown as Record<string, unknown>);
    }

    // The session's model, effort and mode, on what the agent offers; a value it does not offer ends the start.
    await answered("the session's settings", this._applySessionSettings());

    this.sessionId = `acp-${this.agent.name}-${Date.now().toString(36)}`;
    this._startTime = new Date().toISOString();
    this._isReady = true;
    this.emit(SESSION_EVENT.READY);
    this.emit(SESSION_EVENT.INIT, { type: 'system', subtype: 'init', session_id: this.sessionId });
    return this;
  }

  stop(): void {
    this._isReady = false;
    this._isPaused = false;
    if (this.conn && this.acpSessionId && this._isBusy) {
      this.conn.agent.notify(acp.methods.agent.session.cancel, { sessionId: this.acpSessionId }).catch(() => undefined);
    }
    this.conn?.close();
    this.conn = null;
    if (this.proc) {
      killEngineTree(this.proc);
      killEngineGroupLater(this.proc);
      this.proc = null;
    }
    this._endRuns();
  }

  pause(): void {
    this._isPaused = true;
    this.emit(SESSION_EVENT.PAUSED, { sessionId: this.sessionId });
  }
  resume(): void {
    this._isPaused = false;
    this.emit(SESSION_EVENT.RESUMED, { sessionId: this.sessionId });
  }

  /**
   * Stop the turn in flight the ACP way: `session/cancel` for its prompt, which
   * the agent ends with stop reason `cancelled`; the send then fails with that.
   * The agent process and its session stay, so the next send carries on the
   * conversation. A turn still applying its model, effort or mode is stopped
   * before its prompt is sent. False when no turn is running; a turn the agent
   * started itself has no prompt of this client's to cancel.
   */
  interruptRun(): boolean {
    const conn = this.conn;
    const sessionId = this.acpSessionId;
    if (!this._isBusy || !conn || !sessionId) return false;
    this.cancelAsked = true;
    if (this.promptPending) {
      conn.agent.notify(acp.methods.agent.session.cancel, { sessionId }).catch(() => undefined);
    }
    this.abandonedWake?.();
    return true;
  }

  // ── send() ─────────────────────────────────────────────────────────────

  async send(
    message: string | unknown[],
    options: SessionSendOptions = {},
  ): Promise<TurnResult | { requestId: number; sent: boolean }> {
    if (!this._isReady || !this.conn || !this.acpSessionId) throw new Error('Session not ready. Call start() first.');
    if (this._isBusy) throw new Error('A turn is already running on this ACP session');
    // Refused before anything is sent: a model, effort or plan mode the agent does not offer.
    const settings = this.state.turnSettings({
      model: options.model?.trim() || undefined,
      effort: options.effort && options.effort !== 'auto' ? options.effort : undefined,
      plan: options.plan,
    });
    // Refused, not dropped: a turn about a screenshot answered without it reads as an answer.
    if (options.images?.length && !this.promptImages) {
      throw new Error(
        `images are not supported on ACP agent ${this.agent.name}: it does not take images in a prompt (promptCapabilities.image)`,
      );
    }
    const text = this._withInstructions(typeof message === 'string' ? message : JSON.stringify(message));
    const id = ++this._requests;
    if (!options.waitForComplete) {
      this._turn(text, options, settings).catch((err) => this._emitError(err as Error));
      return { requestId: id, sent: true };
    }
    return this._turn(text, options, settings);
  }

  /**
   * `text` with the instructions still waiting for the first message. A message
   * that runs one of the agent's commands keeps the command first and takes them
   * in its arguments; a bare command leaves them for the next message.
   */
  private _withInstructions(text: string): string {
    const instructions = this.pendingInstructions;
    if (!instructions) return text;
    const cmd = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trimStart());
    if (cmd && this.state.commands?.some((c) => c.name === cmd[1])) {
      if (!cmd[2]?.trim()) return text;
      this.pendingInstructions = undefined;
      return `/${cmd[1]} ${instructions}\n\n---\n\n${cmd[2]}`;
    }
    this.pendingInstructions = undefined;
    return `${instructions}\n\n---\n\n${text}`;
  }

  /** One turn, under the settings it asked for, which are put back after it whatever its outcome. */
  private async _turn(text: string, options: SessionSendOptions, settings?: AcpTurnSettings): Promise<TurnResult> {
    this._isBusy = true;
    this.cancelAsked = false;
    this.turnRestore = settings?.restore.length ? [...settings.restore] : undefined;
    try {
      await this._abandonedEnds();
      for (const setting of settings?.apply ?? []) await this._applySetting(setting);
    } catch (err) {
      // Not a turn: the prompt was never sent.
      await this._restoreSettings();
      this._isBusy = false;
      throw err;
    }
    try {
      // Interrupted while its settings were applied: not a turn either.
      if (this.cancelAsked) {
        throw new Error(`ACP agent ${this.agent.name}: the turn was interrupted before its prompt was sent`);
      }
      return await this._prompt(text, options);
    } finally {
      await this._restoreSettings();
      this._isBusy = false;
      this.cancelAsked = false;
    }
  }

  /**
   * Wait for the agent to end the prompt of a turn that timed out, so none of
   * it goes into the turn that starts now. Bounded: an agent that never ends a
   * cancelled prompt gets the next one beside it.
   */
  private async _abandonedEnds(): Promise<void> {
    if (this.abandoned) {
      let timer: NodeJS.Timeout | undefined;
      const over = new Promise<void>((resolve) => {
        this.abandonedWake = resolve;
        timer = setTimeout(resolve, ABANDONED_WAIT_MS);
      });
      await Promise.race([this.abandoned.settled, over]);
      clearTimeout(timer);
      this.abandonedWake = undefined;
      if (!this.cancelAsked) this.abandoned = undefined;
    }
    if (!this.conn)
      throw new Error(`ACP agent ${this.agent.name}: the session stopped before the turn's prompt was sent`);
  }

  /** Keep the prompt of a turn that timed out until the agent ends it, and count what it spent. */
  private _abandon(request: Promise<acp.PromptResponse>, sessionId: string): void {
    const abandoned: NonNullable<typeof this.abandoned> = { settled: Promise.resolve(), usage: this.turnUsage };
    abandoned.settled = request
      .then(
        (response) => response.usage,
        () => undefined,
      )
      .then((usage) => {
        if (this.abandoned === abandoned) this.abandoned = undefined;
        // Totals of an agent session this one has left say nothing of the one it is on.
        if (this.agent.usage === 'turn' || sessionId === this.acpSessionId) this._billPrompt(usage, abandoned.usage);
        void this._reconcileIfDue();
      });
    this.abandoned = abandoned;
  }

  /** Count what a prompt spent: its response's usage, else its turn's own as the extension reported it. */
  private _billPrompt(usage: acp.Usage | null | undefined, reported: AcpTurnEnd['usage']): void {
    // An agent that reports each turn's own usage there has it added up; else it is the session's totals.
    if (usage && this.agent.usage === 'turn') {
      this._addTurnUsage({
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedReadTokens: usage.cachedReadTokens ?? 0,
      });
    } else this._absorbUsage(usage);
    // An agent whose extension reports each turn's usage, instead of the standard totals.
    if (!usage && reported) this._addTurnUsage(reported);
  }

  private async _prompt(text: string, options: SessionSendOptions): Promise<TurnResult> {
    const conn = this.conn!;
    const sessionId = this.acpSessionId!;
    this.turnText = '';
    this.turnUsage = undefined;
    this.promptStart = {
      at: Date.now(),
      costUsd: this._stats.costUsd,
      tokensIn: this._stats.tokensIn,
      tokensOut: this._stats.tokensOut,
      cachedTokens: this._stats.cachedTokens,
    };
    this.turnLive = { costBase: this._stats.costUsd };
    this.otherSessionsUsd = 0;
    this.turnMedia = [];
    this.toolPrompts.clear();
    const planVersion = this.state.planVersion;
    const call = (fn: () => void) => {
      try {
        fn();
      } catch {
        // A caller's callback failing does not fail the turn.
      }
    };
    const onText = (chunk: string) => call(() => options.callbacks?.onText?.(chunk));
    const onToolUse = (event: unknown) => call(() => options.callbacks?.onToolUse?.(event));
    const onToolResult = (event: unknown) => call(() => options.callbacks?.onToolResult?.(event));
    this.on(SESSION_EVENT.TEXT, onText);
    this.on(SESSION_EVENT.TOOL_USE, onToolUse);
    this.on(SESSION_EVENT.TOOL_RESULT, onToolResult);
    let timer: NodeJS.Timeout | undefined;
    let open: Promise<acp.PromptResponse> | undefined;
    try {
      const aborted = new Promise<never>((_, reject) => {
        this.turnFail = reject;
        timer = setTimeout(() => {
          if (open) this._abandon(open, sessionId);
          conn.agent.notify(acp.methods.agent.session.cancel, { sessionId }).catch(() => undefined);
          reject(new Error(`Timeout waiting for ACP agent ${this.agent.name} to finish the turn`));
        }, options.timeout || TURN_TIMEOUT_MS);
      });
      // Images go in front of the text, each as an ACP image block (`send` refused them where the agent takes none).
      const images: acp.ContentBlock[] = (options.images ?? []).map((file) => {
        const { mediaType, data } = readImageFile(file);
        return { type: 'image', mimeType: mediaType, data };
      });
      this.promptPending = true;
      const promptAt = Date.now();
      let response: acp.PromptResponse;
      for (let attempt = 0; ; attempt++) {
        this.turnWork = 0;
        open = conn.agent.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [...images, { type: 'text', text }],
        });
        response = await Promise.race([open, aborted]);
        open = undefined;
        // Ended `cancelled` with nothing done, and nobody here cancelled it: the agent was still
        // settling from a cancel, so the same prompt goes again once it has.
        const stale = response.stopReason === 'cancelled' && !this.cancelAsked && this.turnWork === 0;
        if (!stale || attempt >= STALE_CANCEL_WAITS_MS.length) break;
        await Promise.race([new Promise((r) => setTimeout(r, STALE_CANCEL_WAITS_MS[attempt])), aborted]);
        if (this.cancelAsked) break;
      }
      clearTimeout(timer);
      this._billPrompt(response.usage, this.turnUsage);
      // What the turn used that its response left out, as the agent's own record has it.
      const unreported = this.extension?.unreported?.(sessionId, promptAt);
      if (unreported) this._addTurnUsage(unreported);
      await this._reconcileIfDue();
      const ok = response.stopReason === 'end_turn';
      // Counted before the turn is out, so whoever the reply reaches finds the run pending: each run the
      // agent's reply says the prompt started, with the run the agent named meanwhile, in order.
      for (const launch of this.extension?.background?.launched(text, this.turnText) ?? []) {
        this._runStarted(launch, this.turnRuns.shift(), options.timeout);
      }
      for (const run of this.turnFileRuns.splice(0)) this._startFileRun(run, options.timeout);
      this._stats.turns++;
      if (ok) this._stats.turnsSucceeded++;
      this._stats.lastActivity = new Date().toISOString();
      // A plan the turn wrote as a document (Cursor's plan mode) is part of its answer.
      const planned = this.state.planVersion !== planVersion;
      const doc = planned ? this.state.planText : undefined;
      if (doc && !this.turnText.includes(doc))
        this.turnText = this.turnText.trim() ? `${this.turnText}\n\n${doc}` : doc;
      const event: StreamEvent = {
        type: 'result',
        subtype: ok ? 'success' : 'error',
        result: this.turnText,
        is_error: !ok,
        stop_reason: response.stopReason,
        session_id: this.sessionId,
        total_cost_usd: this._stats.costUsd,
        // The plan as the agent last reported it during this turn.
        ...(planned && this.state.plan ? { plan: this.state.plan } : {}),
        ...generatedMediaFields(this.turnMedia),
      };
      this._addHistory({ time: this._stats.lastActivity, type: 'result', event });
      this.emit(SESSION_EVENT.RESULT, event);
      this.emit(SESSION_EVENT.TURN_COMPLETE, event);
      if (!ok) throw new Error(`ACP agent ${this.agent.name} stopped the turn: ${response.stopReason}`);
      return { text: this.turnText, event };
    } catch (err) {
      if (!(err instanceof Error && err.message.startsWith(`ACP agent ${this.agent.name} stopped`))) {
        this._stats.turns++;
      }
      // One that timed out is counted, and what is due read, when the agent ends it.
      if (!this.abandoned) await this._reconcileIfDue();
      const reason = await this._exitReason(err);
      if (reason instanceof Error && /connection closed/i.test(reason.message)) {
        throw new Error(`ACP agent ${this.agent.name} exited mid-turn`);
      }
      throw withDetail(reason);
    } finally {
      clearTimeout(timer);
      this.promptPending = false;
      // Runs named during the prompt that its reply did not say it started.
      for (const id of this.turnRuns.splice(0)) this._placeRun(id);
      // A file run a failed prompt launched still runs, and counts.
      for (const run of this.turnFileRuns.splice(0)) this._startFileRun(run, options.timeout);
      this.turnFail = null;
      this.turnLive = undefined;
      // The wait for the runs it started, if any, begins here: their workers' spend is read from now.
      this.otherSessionsUsd = 0;
      this.removeListener(SESSION_EVENT.TEXT, onText);
      this.removeListener(SESSION_EVENT.TOOL_USE, onToolUse);
      this.removeListener(SESSION_EVENT.TOOL_RESULT, onToolResult);
    }
  }

  // ── Session settings ───────────────────────────────────────────────────

  /** Send one setting request and keep what the agent answered. */
  private async _applySetting(setting: AcpSetting): Promise<void> {
    const conn = this.conn;
    const sessionId = this.acpSessionId;
    if (!conn || !sessionId) throw new Error(`ACP agent ${this.agent.name} is not running`);
    const { method, ...fields } = setting;
    let timer: NodeJS.Timeout | undefined;
    try {
      const response = await Promise.race([
        conn.agent.request<unknown>(method as string, { sessionId, ...fields }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`no answer within ${SETTING_TIMEOUT_MS / 1000} s`)),
            SETTING_TIMEOUT_MS,
          );
        }),
      ]);
      this.state.applied(setting, response);
      this._addHistory({ time: new Date().toISOString(), type: 'setting', event: setting });
    } catch (err) {
      const reason = await this._exitReason(err);
      if (reason !== err) throw reason;
      throw new Error(`ACP agent ${this.agent.name} refused ${describeSetting(setting)}: ${errorText(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Put back what the turn in flight changed, where it still differs; a failure is logged, not thrown. */
  private async _restoreSettings(): Promise<void> {
    const restore = this.turnRestore;
    this.turnRestore = undefined;
    for (const r of restore ?? []) {
      if (!this.state.differs(r.what, r.value)) continue;
      try {
        await this._applySetting(r.setting);
      } catch (err) {
        this.emit(
          SESSION_EVENT.LOG,
          `[acp:${this.agent.name}] could not put the ${r.what} back to ${r.value}: ${(err as Error).message}`,
        );
      }
    }
  }

  /** A switch made while a turn runs is kept: that turn no longer puts `what` back. */
  private _keepSwitch(what: 'model' | 'effort' | 'mode'): void {
    if (this.turnRestore) this.turnRestore = this.turnRestore.filter((r) => r.what !== what);
  }

  // ── Commands ───────────────────────────────────────────────────────────

  /**
   * The commands the agent lists (waiting a moment for its first list), and
   * clawo's `mode` command when the agent offers modes and has no `mode` of its
   * own.
   */
  async listCommands(): Promise<EngineCommand[]> {
    if (!this.state.commands && this._isReady && !this.commandsWaited) {
      await this._commandsListed(COMMANDS_WAIT_MS);
      this.commandsWaited = true;
    }
    const listed = this.state.commands ?? [];
    const modes = this.state.modes();
    if (!modes || listed.some((c) => c.name === 'mode')) return listed;
    return [
      ...listed,
      {
        name: 'mode',
        description: `List the agent's session modes, or switch to one: ${modes.available.map((m) => m.id).join(', ')}`,
        source: 'rpc',
        args: '[mode id or name]',
        startsTurn: false,
      },
    ];
  }

  /**
   * Run one of the agent's commands as the prompt `/name args` (a turn), or
   * clawo's `mode` command (no turn). A name the agent does not list is refused.
   */
  async runCommand(
    name: string,
    args?: string,
    opts: { timeout?: number; callbacks?: StreamCallbacks } = {},
  ): Promise<CommandOutcome> {
    if (!this._isReady || !this.conn || !this.acpSessionId) throw new Error('Session not ready. Call start() first.');
    const listed = await this.listCommands();
    const entry = listed.find((c) => c.name === name);
    if (entry?.source === 'rpc' && name === 'mode') return this._runModeCommand(args);
    if (!listed.length) {
      throw new Error(`ACP agent '${this.agent.name}' lists no commands, so there is no /${name} to run`);
    }
    if (!entry) {
      throw new Error(
        `there is no command /${name} on ACP agent '${this.agent.name}': session_command list shows what it has`,
      );
    }
    if (this._isBusy) throw new Error('A turn is already running on this ACP session');
    const text = `/${name}${args?.trim() ? ` ${args.trim()}` : ''}`;
    try {
      const r = await this._turn(this._withInstructions(text), { timeout: opts.timeout, callbacks: opts.callbacks });
      return {
        name,
        ok: true,
        text: r.text,
        startedTurn: true,
        ...(r.event.plan ? { data: { plan: r.event.plan } } : {}),
      };
    } catch (err) {
      return { name, ok: false, text: this.turnText, startedTurn: true, error: (err as Error).message };
    }
  }

  /**
   * `/<command> <message>`, refused when the agent's command list lacks the command. A command given
   * with arguments (`workflow nightly-audit`) is looked up by its name, and keeps them.
   */
  applyTurnCommand(command: string, message: string): string {
    const listed = this.state.commands;
    const name = command.trim().split(/\s+/)[0];
    if (listed?.length && !listed.some((c) => c.name === name)) {
      throw new Error(
        `there is no command /${name} on ACP agent '${this.agent.name}' for the session's turnCommand: ` +
          'session_command list shows what it has',
      );
    }
    return `/${command} ${message}`;
  }

  /** clawo's `mode`: the modes with the current one marked, or a switch to the one `args` names. */
  private async _runModeCommand(args?: string): Promise<CommandOutcome> {
    const want = args?.trim();
    if (want) {
      await this._applySetting(this.state.modeSetting(want));
      this._keepSwitch('mode');
    }
    const modes = this.state.modes()!;
    const lines = modes.available.map(
      (m) =>
        `${m.id === modes.current ? '*' : ' '} ${m.id}${m.name !== m.id ? ` (${m.name})` : ''}` +
        `${m.description ? ` — ${m.description}` : ''}`,
    );
    return {
      name: 'mode',
      ok: true,
      text: want ? `mode: ${modes.current}` : lines.join('\n'),
      data: { current: modes.current, modes: modes.available },
      startedTurn: false,
    };
  }

  /** Resolves once the agent has listed its commands, or after `ms`. */
  private _commandsListed(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const waiter = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.commandWaiters = this.commandWaiters.filter((w) => w !== waiter);
        resolve();
      }, ms);
      timer.unref?.();
      this.commandWaiters.push(waiter);
    });
  }

  // ── Model and effort ───────────────────────────────────────────────────

  /** Select `model` among the models the agent offers, in place; refused, naming them, when it offers none such. */
  async setModelLive(model: string): Promise<boolean> {
    await this._applySetting(this.state.modelSetting(model));
    this._keepSwitch('model');
    this.options.model = model;
    return true;
  }

  /** Set the agent's thought level to `level`, in place; refused when it has no such level. */
  async setEffortLive(level: EffortLevel): Promise<boolean> {
    const setting = this.state.effortSetting(level);
    if (!setting) return false;
    await this._applySetting(setting);
    this._keepSwitch('effort');
    return true;
  }

  // ── Agent → client ─────────────────────────────────────────────────────

  private _answerPermission(params: acp.RequestPermissionRequest): acp.RequestPermissionResponse {
    const kind = params.toolCall.kind ?? undefined;
    const allow =
      acpPermits(this.options.permissionMode, kind) &&
      (this.options.permissionMode !== 'acceptEdits' ||
        !EDIT_KINDS.has(kind ?? '') ||
        acpEditInside(params.toolCall.locations, this.options.cwd || process.cwd(), this.options.addDir));
    const kinds = allow ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
    // A prompt this client cancelled has every permission request of its answered `cancelled`, as ACP requires.
    const cancelled =
      ((this.cancelAsked && this.promptPending) || !!this.abandoned) && params.sessionId === this.acpSessionId;
    const option = cancelled ? undefined : kinds.map((k) => params.options.find((o) => o.kind === k)).find(Boolean);
    this._addHistory({
      time: new Date().toISOString(),
      type: 'permission',
      event: { tool: params.toolCall.title, answer: option?.kind ?? 'cancelled' },
    });
    return option
      ? { outcome: { outcome: 'selected', optionId: option.optionId } }
      : { outcome: { outcome: 'cancelled' } };
  }

  private _onUpdate(params: acp.SessionNotification): void {
    if (params.sessionId !== this.acpSessionId) {
      // Before the session id is known, what the agent says of the session is kept for it.
      if (this.acpSessionId === undefined && STATE_UPDATES.has(params.update.sessionUpdate)) {
        if (this.earlyUpdates.length < MAX_EARLY_UPDATES) this.earlyUpdates.push(params);
      } else if (this.acpSessionId === undefined && params.sessionId === this.options.resumeSessionId) {
        this._noteResumedCost(params.update);
      }
      return;
    }
    const update = params.update;
    this._stats.lastActivity = new Date().toISOString();
    if (this._absorbState(update as unknown as Record<string, unknown>)) return;
    if (this._isBusy && TURN_WORK_UPDATES.has(update.sessionUpdate)) this.turnWork++;
    switch (update.sessionUpdate) {
      case 'user_message_chunk':
        // A turn the agent starts itself for a finished run opens with the run's notice as the user's message.
        if (!this._isBusy && this.runs.length && update.content.type === 'text') {
          this.engineUserText += update.content.text;
        }
        break;
      case 'agent_message_chunk':
        if (update.content.type === 'text' && !this.abandoned) {
          // With no prompt in flight, the agent is running a turn of its own: its text is kept for that
          // turn where the extension reports the turn's end, the only way such a turn comes out.
          if (this._isBusy || !this.extension?.turnEnds) this.turnText += update.content.text;
          else this.engineText += update.content.text;
          this.emit(SESSION_EVENT.TEXT, update.content.text);
        }
        break;
      case 'tool_call': {
        this._stats.toolCalls++;
        this.emit(SESSION_EVENT.TOOL_USE, { id: update.toolCallId, name: update.title, input: update.rawInput });
        if (update.status === 'failed') this._stats.toolErrors++;
        const prompt = (update.rawInput as { prompt?: unknown } | undefined)?.prompt;
        if (this.extension?.media && typeof prompt === 'string' && prompt)
          this.toolPrompts.set(update.toolCallId, prompt);
        if (update.status === 'completed') {
          this._noteMedia(update.toolCallId, update.rawOutput);
          this._noteFileRun(update.content, update.rawOutput);
        }
        // A call can be reported once, already over.
        if (update.status === 'completed' || update.status === 'failed') {
          this.emit(SESSION_EVENT.TOOL_RESULT, {
            id: update.toolCallId,
            is_error: update.status === 'failed',
            output: update.rawOutput,
          });
        }
        break;
      }
      case 'tool_call_update':
        if (update.status === 'failed') this._stats.toolErrors++;
        if (update.status === 'completed') {
          this._noteMedia(update.toolCallId, update.rawOutput);
          this._noteFileRun(update.content, update.rawOutput);
        }
        if (update.status === 'completed' || update.status === 'failed') {
          this.emit(SESSION_EVENT.TOOL_RESULT, {
            id: update.toolCallId,
            is_error: update.status === 'failed',
            output: update.rawOutput,
          });
        }
        break;
      case 'usage_update':
        this._stats.contextUsed = update.used;
        this._stats.contextSize = update.size;
        // Before the first prompt of a resumed session, its cost is what was spent before.
        if (this.options.resumeSessionId && !this.promptStart) this._noteResumedCost(update);
        if (update.cost && update.cost.currency.toUpperCase() === 'USD') {
          this._reportCost(update.cost.amount);
          this._stats.costReported = true;
        }
        break;
      default:
        break;
    }
  }

  /** The cost a resumed agent session reports before anything is sent to it. */
  private _noteResumedCost(update: acp.SessionUpdate): void {
    if (update.sessionUpdate !== 'usage_update' || update.cost?.currency.toUpperCase() !== 'USD') return;
    this.reported.costUsd = this.resumedAt.costUsd = update.cost.amount;
  }

  /** The agent session's cost so far, as this session's: a total below the one it resumed at was counted afresh. */
  private _reportCost(total: number): void {
    if (total < this.resumedAt.costUsd) this.resumedAt.costUsd = 0;
    this.reported.costUsd = total;
    this._stats.costUsd = this.carried.costUsd + total - this.resumedAt.costUsd;
  }

  /** A session update that describes the session (commands, modes, options, plan); true when it was one. */
  private _absorbState(update: Record<string, unknown>): boolean {
    if (!this.state.absorbUpdate(update)) return false;
    if (update.sessionUpdate === 'available_commands_update') {
      for (const wake of this.commandWaiters.splice(0)) wake();
    }
    return true;
  }

  /** A plan the agent's extension reported. */
  private _onPlanReport(report: AcpPlanReport | undefined): void {
    if (!report || (report.sessionId !== undefined && report.sessionId !== this.acpSessionId)) return;
    this.state.setPlan(report.entries, report.text);
  }

  /** Remove what the extension made for the process; once. */
  private _disposeEnvironment(): void {
    const dispose = this.disposeEnvironment;
    this.disposeEnvironment = undefined;
    if (dispose) LIVE_ENVIRONMENTS.delete(dispose);
    try {
      dispose?.();
    } catch {
      // Already gone.
    }
  }

  /**
   * A turn ended, as the agent's extension reports it. The prompt in flight
   * ends with its response, so its report only carries usage; any other is a
   * turn the agent started, delivered as an engine turn.
   */
  /** An image or video a finished call of the turn in flight saved, as the agent's extension reads it. */
  private _noteMedia(toolCallId: string, rawOutput: unknown): void {
    if (!this._isBusy || !this.extension?.media) return;
    const media = this.extension.media(rawOutput, this.toolPrompts.get(toolCallId));
    if (media && !this.turnMedia.some((m) => m.path === media.path)) this.turnMedia.push(media);
  }

  private _onTurnEnd(end: AcpTurnEnd | undefined): void {
    if (!end) return;
    // Subagents' and workers' own sessions report their turns too.
    if (end.sessionId !== this.acpSessionId) {
      this._onOtherSessionTurn(end);
      return;
    }
    const run = this.extension?.background?.reports(end);
    if (this.abandoned && !run) {
      this.abandoned.usage = end.usage;
      return;
    }
    if (this._isBusy) {
      // A run reporting back while a prompt is in flight is a turn of its own, whose text went into that
      // prompt's reply; its usage is added, not taken for the prompt's.
      if (run) {
        if (end.usage) this._addTurnUsage(end.usage);
        this._runReported(run);
      } else this.turnUsage = end.usage;
      return;
    }
    if (end.usage) this._addTurnUsage(end.usage);
    const ok = (end.stopReason ?? 'end_turn') === 'end_turn' && !end.error;
    // A run's whole report, from its notice, is the text of the turn that reports it.
    const notice = run ? this.extension?.background?.notice?.(this.engineUserText) : undefined;
    const report = notice && notice.runId === run ? notice.report : undefined;
    this.engineUserText = '';
    const text = report || this.engineText || (ok ? '' : (end.error ?? `the turn stopped: ${end.stopReason}`));
    this.engineText = '';
    const event = this._engineTurnEvent(text, ok);
    const out = (): void => {
      this.emit(SESSION_EVENT.UNSOLICITED_RESULT, { text, event });
      // After the turn is out: whoever waits for the run has its text first.
      if (run) this._runReported(run);
    };
    // The run's workers' spend, which the stream did not report, is in the session's before the turn is out.
    if (run && this.extension?.background?.spent) void this._reconcileRunSpend(this.runSpendBase).finally(out);
    else out();
  }

  /** The result event of a turn the agent ran itself, kept in the session's history. */
  private _engineTurnEvent(text: string, ok: boolean): StreamEvent {
    this._stats.lastActivity = new Date().toISOString();
    const event: StreamEvent = {
      type: 'result',
      subtype: ok ? 'success' : 'error',
      result: text,
      is_error: !ok,
      stop_reason: ok ? 'end_turn' : 'error',
      session_id: this.sessionId,
    };
    this._addHistory({ time: this._stats.lastActivity, type: 'engine_turn', event });
    return event;
  }

  /**
   * Add what the agent's own record says the session's runs spent beyond what its
   * stream reported (`background.spent`): their workers report nothing while they
   * work. At most `RECONCILE_MS`; nothing is added when the record cannot be read.
   */
  private async _reconcileRunSpend(base: typeof this.runSpendBase): Promise<void> {
    const spent = this.extension?.background?.spent;
    const id = this.acpSessionId;
    if (!base || !spent || !id) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), RECONCILE_MS);
      timer.unref?.();
    });
    const recorded = await Promise.race([
      spent(this.engineBinary, id, base.at, this.options.cwd).catch(() => undefined),
      timeout,
    ]);
    clearTimeout(timer);
    if (!recorded) {
      this.emit(
        SESSION_EVENT.LOG,
        `[acp:${this.agent.name}] its record of the session's spend could not be read; what its background runs spent is not counted`,
      );
      return;
    }
    const missing = (recorded.costUsd ?? 0) - (this._stats.costUsd - base.costUsd);
    if (missing <= 1e-9) return;
    this._addTurnUsage({
      inputTokens: Math.max(0, recorded.inputTokens - (this._stats.tokensIn - base.tokensIn)),
      outputTokens: Math.max(0, recorded.outputTokens - (this._stats.tokensOut - base.tokensOut)),
      cachedReadTokens: Math.max(0, (recorded.cachedReadTokens ?? 0) - (this._stats.cachedTokens - base.cachedTokens)),
      costUsd: missing,
    });
    this.emit(
      SESSION_EVENT.LOG,
      `[acp:${this.agent.name}] its record counts $${missing.toFixed(4)} more for the session's background runs than it reported`,
    );
  }

  /** The spend of runs that ended while a prompt was in flight, once that prompt's own is counted. */
  private async _reconcileIfDue(): Promise<void> {
    const base = this.reconcileDue;
    this.reconcileDue = undefined;
    if (base) await this._reconcileRunSpend(base);
  }

  /**
   * A turn of another of the agent's sessions ended: a subagent's, or a worker's
   * of a background run. Its spend is what `liveSpend` adds, while a prompt is in
   * flight and between prompts while runs go on, so a spend cap can stop a run
   * mid-way. It is kept out of the session's totals: whether the agent's own turn
   * reports (the prompt's, and the turn a run reports back with) already include
   * it is not measured. This is the one place that decides it.
   */
  private _onOtherSessionTurn(end: AcpTurnEnd): void {
    if (end.usage) this.otherSessionsUsd += this._usageUsd(end.usage) ?? 0;
  }

  /**
   * Background runs the session's prompts started that have not reported back, while they count.
   * A run out of time is expired here too, not only by the timer: the count and BACKGROUND_DONE then
   * agree even when the timer fires late on a busy event loop.
   */
  pendingBackground(): number {
    const now = Date.now();
    if (this.runs.some((r) => r.until <= now)) this._expireRuns();
    return this.runs.length;
  }

  /**
   * A prompt started a run, which the agent may have named already (`id`); one
   * that has reported is over. It counts for its command's timeout, and at least
   * past the timeout of the send that launched it (`sendTimeoutMs`).
   */
  private _runStarted(launch: AcpBackgroundLaunch, id: string | undefined, sendTimeoutMs?: number): void {
    if (id && this.runsReported.has(id)) return;
    // The record counts a run in the turn that launched it: its spend is reckoned from that prompt's start.
    if (!this.runs.length && this.promptStart) this.runSpendBase = { ...this.promptStart };
    const counts = Math.max(launch.timeoutMs, sendTimeoutMs ? sendTimeoutMs + RUN_PAST_SEND_TIMEOUT_MS : 0);
    this.runs.push({ name: launch.name, ...(id ? { id } : {}), until: Date.now() + counts });
    this._armRunsTimer();
  }

  /** The agent named a run of this session. One first named while a prompt runs waits for its reply. */
  private _onRunNamed(named: AcpRunNamed | undefined): void {
    if (!named || named.sessionId !== this.acpSessionId) return;
    const id = named.runId;
    const known =
      this.runsReported.has(id) ||
      this.runsElsewhere.has(id) ||
      this.turnRuns.includes(id) ||
      this.runs.some((r) => r.id === id);
    if (known) return;
    if (this.promptPending) this.turnRuns.push(id);
    else this._placeRun(id);
  }

  /**
   * A run first named outside the reply of the prompt that started it: the
   * oldest of the session's runs the agent has not named yet, or else one that is
   * not the session's to count. An agent names its runs as they start, so a run
   * of the session's is unnamed only until its first update arrives.
   */
  private _placeRun(id: string): void {
    if (this.runsReported.has(id)) return;
    const unnamed = this.runs.find((r) => r.id === undefined);
    if (unnamed) unnamed.id = id;
    else this.runsElsewhere.add(id);
  }

  /**
   * A run reported back. Only a run the session started stops counting: one
   * the agent named as another's (the model's own, a resumed one) changes
   * nothing. A run the agent never named reports for the oldest unnamed run of
   * the session's, as an agent that names no runs leaves them all (grok 1.0.92).
   */
  private _runReported(id: string): void {
    if (this.runsReported.has(id)) return;
    this.runsReported.add(id);
    let i = this.runs.findIndex((r) => r.id === id);
    if (i < 0 && !this.runsElsewhere.has(id) && !this.turnRuns.includes(id)) {
      i = this.runs.findIndex((r) => r.id === undefined);
    }
    if (i < 0) return;
    this.runs.splice(i, 1);
    if (this.runs.length) this._armRunsTimer();
    else this._runsSettled();
  }

  /**
   * Runs out of time stop counting, so a run the agent never reports (one
   * stopped, which ends with no result, or a launch miscounted) does not keep
   * the session busy and its workspace held for good. A report of one the agent
   * named, should it come after all, changes nothing.
   */
  private _expireRuns(): void {
    const now = Date.now();
    const expired = this.runs.filter((r) => r.until <= now);
    this.runs = this.runs.filter((r) => r.until > now);
    this.expiredRuns += expired.length;
    for (const r of expired) {
      if (r.id) this.runsElsewhere.add(r.id);
      this.emit(
        SESSION_EVENT.LOG,
        `[acp:${this.agent.name}] background run ${r.name}${r.id ? ` (${r.id})` : ''} did not report back in time; ` +
          'it no longer keeps the session busy',
      );
    }
    if (this.runs.length) this._armRunsTimer();
    else if (expired.length) {
      if (!this._isBusy) void this._reconcileRunSpend(this.runSpendBase);
      this._runsSettled();
    }
  }

  /** Wake when the first of the session's runs is out of time. */
  private _armRunsTimer(): void {
    clearTimeout(this.runsTimer);
    this.runsTimer = undefined;
    if (!this.runs.length) return;
    const first = Math.min(...this.runs.map((r) => r.until));
    // setTimeout takes at most 2^31 - 1 ms; a later deadline is checked again then.
    this.runsTimer = setTimeout(() => this._expireRuns(), Math.min(Math.max(0, first - Date.now()), 2 ** 31 - 1));
    this.runsTimer.unref?.();
  }

  /** None of the session's runs counts any more. */
  private _runsSettled(): void {
    clearTimeout(this.runsTimer);
    this.runsTimer = undefined;
    // The agent's record counts the prompt in flight too: read before its usage is in, it would count twice.
    if (this._isBusy && this.extension?.background?.spent) this.reconcileDue ??= this.runSpendBase;
    this.runSpendBase = undefined;
    this.emit(SESSION_EVENT.BACKGROUND_DONE);
  }

  /** Runs that stopped counting unreported since the agent process started; they may still be running in it. */
  expiredBackground(): number {
    return this.expiredRuns;
  }

  /** A finished tool call's output, read for a run that reports by a file (`background.fromTool`). */
  private _noteFileRun(content: unknown, rawOutput: unknown): void {
    const fromTool = this.extension?.background?.fromTool;
    if (!fromTool) return;
    const run = fromTool(toolOutputText(content, rawOutput));
    if (!run) return;
    const known =
      this.fileRuns.has(run.id) || this.runsReported.has(run.id) || this.turnFileRuns.some((r) => r.id === run.id);
    if (known) return;
    if (this.promptPending) this.turnFileRuns.push(run);
    else this._startFileRun(run);
  }

  /** A file run counts from here, and its file is read until it is over. */
  private _startFileRun(run: AcpFileRun, sendTimeoutMs?: number): void {
    if (this.fileRuns.has(run.id) || this.runsReported.has(run.id)) return;
    this._runStarted({ name: run.name, timeoutMs: run.timeoutMs }, run.id, sendTimeoutMs);
    this.fileRuns.set(run.id, run);
    if (!this.fileRunsTimer) {
      this.fileRunsTimer = setInterval(() => this._readFileRuns(), FILE_RUN_POLL_MS);
      this.fileRunsTimer.unref?.();
    }
  }

  /**
   * Each file run that is over reports back as an engine turn with its report, as
   * a run reporting back in a turn of the agent's does. Not while a prompt is in
   * flight: its report waits for the next read, after the prompt. One that no
   * longer counts (out of time, its process gone) is no longer read.
   */
  private _readFileRuns(): void {
    if (!this._isBusy) {
      for (const [id, run] of this.fileRuns) {
        if (!this.runs.some((r) => r.id === id)) {
          this.fileRuns.delete(id);
          continue;
        }
        let state: ReturnType<AcpFileRun['read']>;
        try {
          state = run.read();
        } catch {
          state = undefined;
        }
        if (!state) continue;
        this.fileRuns.delete(id);
        const event = this._engineTurnEvent(state.report, state.ok);
        this.emit(SESSION_EVENT.UNSOLICITED_RESULT, { text: state.report, event });
        this._runReported(id);
      }
    }
    if (!this.fileRuns.size) this._stopFileRuns();
  }

  private _stopFileRuns(): void {
    clearInterval(this.fileRunsTimer);
    this.fileRunsTimer = undefined;
    this.fileRuns.clear();
  }

  /** The agent process ended, and the runs in it with it. */
  private _endRuns(): void {
    this.turnRuns = [];
    this.turnFileRuns = [];
    this._stopFileRuns();
    this.expiredRuns = 0;
    if (this.runs.length === 0) return;
    this.runs = [];
    this.runSpendBase = undefined;
    this._runsSettled();
  }

  /** One turn's usage, added to the session's: an extension reports turns, not totals. */
  private _addTurnUsage(usage: NonNullable<AcpTurnEnd['usage']>): void {
    this._stats.tokensIn += usage.inputTokens;
    this._stats.tokensOut += usage.outputTokens;
    this._stats.cachedTokens += usage.cachedReadTokens ?? 0;
    if (typeof usage.costUsd === 'number') {
      this._stats.costUsd += usage.costUsd;
      this._stats.costReported = true;
    } else if (!this._stats.costReported) {
      this._stats.costUsd += this._usageUsd(usage) ?? 0;
    }
  }

  /** What one turn's usage cost: as the agent reported it, else at the preset's rates; undefined when neither says. */
  private _usageUsd(usage: NonNullable<AcpTurnEnd['usage']>): number | undefined {
    if (typeof usage.costUsd === 'number') return usage.costUsd;
    const p = this.agent.pricing;
    if (!p) return undefined;
    const cached = usage.cachedReadTokens ?? 0;
    return (
      (Math.max(0, usage.inputTokens - cached) * p.input +
        cached * (p.cached ?? p.input) +
        usage.outputTokens * p.output) /
      1_000_000
    );
  }

  /**
   * What the prompt in flight has spent so far: the session's cost as
   * `usage_update` has moved it since the prompt was sent, or the turn's own
   * usage where the extension has already reported it, whichever is more, and
   * the turns of the agent's other sessions (its subagents) since. Between
   * prompts, while background runs the session started go on, what the turns of
   * the agent's other sessions (the runs' workers) have spent since the last
   * prompt ended; the turns that report a run back are the session's, and in its
   * totals. Undefined when no prompt is in flight and no run is counted.
   */
  liveSpend(): number | undefined {
    const live = this.turnLive;
    if (live) {
      const reported = Math.max(0, this._stats.costUsd - live.costBase);
      const own = this.turnUsage ? (this._usageUsd(this.turnUsage) ?? 0) : 0;
      return Math.max(reported, own) + this.otherSessionsUsd;
    }
    return this.runs.length ? this.otherSessionsUsd : undefined;
  }

  /** `PromptResponse.usage` holds the agent session's totals, so it replaces what it last said, never adds. */
  private _absorbUsage(usage: acp.Usage | null | undefined): void {
    if (!usage) return;
    const now = {
      tokensIn: usage.inputTokens,
      tokensOut: usage.outputTokens,
      cachedTokens: usage.cachedReadTokens ?? 0,
    };
    // Totals below those the session was resumed at: the agent counts from the resume.
    if (now.tokensIn < this.resumedAt.tokensIn) {
      this.resumedAt = { ...NO_TOTALS, costUsd: this.resumedAt.costUsd };
    }
    Object.assign(this.reported, now);
    for (const k of ['tokensIn', 'tokensOut', 'cachedTokens'] as const) {
      this._stats[k] = this.carried[k] + now[k] - this.resumedAt[k];
    }
    if (!this._stats.costReported && this.agent.pricing) {
      this._reportCost(
        this._usageUsd({
          inputTokens: now.tokensIn,
          outputTokens: now.tokensOut,
          cachedReadTokens: now.cachedTokens,
        }) ?? 0,
      );
    }
  }

  // ── ISession surface ───────────────────────────────────────────────────

  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    const window = this._stats.contextSize || this.agent.contextWindow || 0;
    return {
      turns: this._stats.turns,
      turnsSucceeded: this._stats.turnsSucceeded,
      toolCalls: this._stats.toolCalls,
      toolErrors: this._stats.toolErrors,
      tokensIn: this._stats.tokensIn,
      tokensOut: this._stats.tokensOut,
      cachedTokens: this._stats.cachedTokens,
      costUsd: Math.round(this._stats.costUsd * 10000) / 10000,
      isReady: this._isReady,
      startTime: this._startTime,
      lastActivity: this._stats.lastActivity,
      contextPercent: window ? Math.min(100, Math.round((this._stats.contextUsed / window) * 100)) : 0,
      retries: 0,
      sessionId: this.sessionId,
      uptime: this._startTime ? Math.round((Date.now() - new Date(this._startTime).getTime()) / 1000) : 0,
      acpSessionId: this.acpSessionId,
      ...(this.state.currentMode() !== undefined ? { acpMode: this.state.currentMode() } : {}),
      ...(this.state.plan ? { acpPlan: this.state.plan } : {}),
    };
  }

  getHistory(limit = DEFAULT_HISTORY_LIMIT): Array<{ time: string; type: string; event: unknown }> {
    return this._history.slice(-limit);
  }

  getCost(): CostBreakdown {
    const p = this.agent.pricing;
    return {
      model: this.state.currentModel() || this.options.model || this.agent.name,
      tokensIn: this._stats.tokensIn,
      tokensOut: this._stats.tokensOut,
      cachedTokens: this._stats.cachedTokens,
      pricing: { inputPer1M: p?.input ?? 0, outputPer1M: p?.output ?? 0, cachedPer1M: p?.cached },
      breakdown: { inputCost: 0, cachedCost: 0, outputCost: 0 },
      totalUsd: this._stats.costUsd,
    };
  }

  async compact(_summary?: string): Promise<TurnResult> {
    const event: StreamEvent = { type: 'result', result: 'ACP agents manage their own context', compacted: false };
    return { text: 'ACP agents manage their own context', event };
  }

  getEffort(): EffortLevel {
    return this.options.effort || 'auto';
  }
  setEffort(level: EffortLevel): void {
    this.options.effort = level;
  }
  resolveModel(alias: string): string {
    return resolveAlias(alias);
  }

  // ── Helpers ────────────────────────────────────────────────────────────

  /** As in codex-app: with no listener, an `'error'` event would throw and take the process down. */
  private _emitError(err: Error): void {
    if (this.listenerCount(SESSION_EVENT.ERROR) > 0) this.emit(SESSION_EVENT.ERROR, err);
    else this.emit(SESSION_EVENT.LOG, `[acp:${this.agent.name}] ${err.message}`);
  }

  private _addHistory(entry: { time: string; type: string; event: unknown }): void {
    this._history.push(entry);
    if (this._history.length > MAX_HISTORY_ITEMS) this._history.shift();
  }
}
