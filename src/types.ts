/**
 * Shared types for claw-orchestrator
 */

// Re-export model types and functions from centralized registry
import type { ModeResult, ModeSpec, ModeVerb, NativeModes } from './modes.js';
import type { ModelPricing, ProviderName, ModelDef } from './models.js';
import type { ExecutorOutcome, ExecutorSpec } from './orchestrator.js';
import type { FailoverRecord } from './failover.js';
import type { DelegationSpec } from './delegation.js';
import type { SwarmSpec } from './swarm.js';

/** How an MCP server is reached: a process on stdio, streamable HTTP, or the older SSE transport. */
export type McpTransport = 'stdio' | 'http' | 'sse';
import { getAliases } from './models.js';
export type { ModelPricing, ProviderName, ModelDef };
export {
  getModelPricing,
  overrideModelPricing,
  _resetPricingOverrides,
  getModelList,
  resolveAlias,
  resolveEngineAndModel,
  resolveProvider,
  getContextWindow,
  isGeminiModel,
  isClaudeModel,
  estimateTokens,
  lookupModelStrict,
  getAliases,
} from './models.js';

// Backward compat: MODEL_ALIASES as a static object
export const MODEL_ALIASES: Record<string, string> = getAliases();

// ─── Permission & Effort ─────────────────────────────────────────────────────

// 'manual' is the CLI 2.1.200+ name for what used to be 'default'; the CLI
// accepts both, so we do too. 'delegate' was removed — the claude CLI now
// hard-rejects it at spawn ("Allowed choices are acceptEdits, auto,
// bypassPermissions, manual, dontAsk, plan"), verified against 2.1.206.
export type PermissionMode = 'acceptEdits' | 'bypassPermissions' | 'default' | 'manual' | 'dontAsk' | 'plan' | 'auto';

// Engines do not share one ladder, so a level is requested here and clamped by
// whichever wrapper receives it. Claude Code takes low|medium|high|xhigh|max,
// Codex adds `ultra` above `max`, Grok stops at `xhigh`, Antigravity at `high`,
// OpenCode forwards the level to its provider without validating it, and Cursor
// picks the model id Cursor lists at that level (logging when it lists none).
// Each wrapper documents its own clamp; none of them silently drops the field.
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'auto'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

// ─── Engine ─────────────────────────────────────────────────────────────────

export const ENGINE_TYPES = [
  'claude',
  'codex',
  'codex-app',
  'gemini',
  'agy',
  'cursor',
  'grok',
  'opencode',
  'custom',
  'acp',
  'a2a',
] as const;
export type EngineType = (typeof ENGINE_TYPES)[number];

// ─── MCP servers ────────────────────────────────────────────────────────────

/** An MCP server the session starts as a process and talks to over stdio. */
export interface McpStdioServerSpec {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/** An MCP server the session reaches at a URL: streamable HTTP (`http`, the default) or legacy SSE. */
export interface McpRemoteServerSpec {
  url: string;
  headers?: Record<string, string>;
  transport?: 'http' | 'sse';
}

/** One entry of `SessionConfig.mcpServers`. */
export type McpServerSpec = McpStdioServerSpec | McpRemoteServerSpec;

/** Common execution binding shared by every directly configured agent. */
export interface AgentBinding {
  engine?: EngineType;
  model?: string;
  effort?: EffortLevel;
  /**
   * The agent an `acp` engine starts: a bundled preset id (`clawo engines`). Only
   * the id travels here — a stored workflow spec is written to disk, and an inline
   * config can carry an environment; `session_start` takes inline configs.
   */
  acpAgent?: string;
  /**
   * Engines the agent's session moves to, in order, when a turn hits a usage
   * limit: `"codex"`, `"codex:gpt-5.5"`, `"acp:<preset>"` (`SessionConfig.fallbackEngines`).
   */
  fallbackEngines?: string[];
  /** The agent an `a2a` engine talks to: a bundled preset id or the agent's URL. */
  a2aAgent?: string;
  /**
   * The agent's turn runs as this mode (`src/modes.ts`: `"boost"`, `"review@clawo"`, or the
   * options), as `session_send` `mode` runs a send. Not with `command`.
   */
  mode?: ModeSpec;
  /**
   * The agent's turn goes through this engine command (`/boost`, `/best-of-n`), as `session_send`
   * `command` runs a send: checked against the engine's command list first. Not with `mode`.
   */
  command?: string;
}

/**
 * The executables the built-in engines actually spawn — the defaults in each
 * `persistent-*-session.ts` (`CODEX_BIN || 'codex'` and friends). Not derivable
 * from ENGINE_TYPES: `codex-app` runs the `codex` binary and `cursor` runs
 * `cursor-agent`. `custom` names its own and so cannot appear here.
 *
 * Kept as one list because orphan reaping matches a live process against it, and
 * a name missing from that match is a CLI that survives a crash forever: `grok`
 * was added as an engine without being added there.
 */
export const ENGINE_BINARY_NAMES = ['claude', 'codex', 'gemini', 'agy', 'cursor-agent', 'grok', 'opencode'] as const;

/**
 * Does this engine carry conversation across sends on its own?
 *
 * claude keeps one subprocess alive. The one-shot engines each resume their own
 * conversation by id: codex / codex-app via `exec resume <thread>`, agy via
 * `--conversation <uuid>`, opencode via `--session <id>`, cursor via
 * `--resume <chatId>`. Only gemini and one-shot custom engines are genuinely
 * amnesiac, having no resume surface to drive.
 *
 * The distinction decides who owns the conversation history. For an engine that
 * carries it, anything injected into a turn stays in the transcript forever, so
 * per-turn boilerplate accumulates and eventually overflows the context window.
 * For an engine that does not, the same content has to be re-sent every turn or
 * it is simply gone.
 *
 * opencode and cursor sat on the `false` side of this for a long time, which was
 * never a property of those CLIs — both have always had a resume flag, and our
 * wrappers even captured the id; they just never passed it back. While that
 * lasted, the autoloop replayed a character-capped (therefore truncating)
 * transcript to them on every turn, and the openai-compat bridge re-sent the
 * whole tool schema block, every tool result, and the system prompt every turn.
 * grok resumes by its own session UUID (`--resume <id>`), verified the same way
 * against 1.0.5: turn 2 answered with the number turn 1 was asked to remember.
 *
 * This is an engine-capability claim, so check an entry with a real two-turn
 * recall test against the binary before trusting it.
 */
export function engineHasNativeConversation(
  engine: EngineType | undefined,
  customEngine?: CustomEngineConfig,
): boolean {
  switch (engine) {
    case 'claude':
    case 'codex':
    case 'codex-app':
    case 'agy':
    case 'opencode':
    case 'cursor':
    case 'grok':
    case 'acp':
    case 'a2a':
      return true;
    case 'custom':
      // A persistent custom engine is a long-running stdin/stdout process, so it
      // keeps context the same way claude does. One-shot ones do not.
      return customEngine?.persistent === true;
    default:
      return false;
  }
}

// ─── Custom Engine Config ───────────────────────────────────────────────────
//
// Allows users to plug in any coding agent CLI (internal or third-party)
// without writing engine-specific code. The config describes how to invoke
// the CLI binary and map its flags to OpenClaw session concepts.
//
// Two protocol modes:
//   persistent  — long-running subprocess with stream-json I/O over stdin/stdout
//                 (like Claude Code: start once, send messages as JSON lines)
//   one-shot    — spawn a new process per send(), message passed as CLI argument
//                 (like Gemini/Codex: each send is a fresh invocation)

export interface CustomEngineConfig {
  /** Display name for this engine (used in logs and session IDs) */
  name: string;

  /** Binary path or command name, e.g. 'my-agent' or '/usr/local/bin/my-agent' */
  bin: string;

  /**
   * Environment variable name that overrides `bin` at runtime.
   * e.g. 'MY_AGENT_BIN' → process.env.MY_AGENT_BIN takes precedence.
   */
  binEnv?: string;

  /**
   * true  = persistent subprocess (Claude Code style: start once, JSON I/O on stdin/stdout)
   * false = one-shot per send (Gemini/Codex style: spawn per message)
   * @default false
   */
  persistent?: boolean;

  /**
   * CLI flag mappings. Each key is an OpenClaw concept; the value is the CLI
   * flag string your agent expects. Omit any flag your CLI doesn't support.
   *
   * Example for a Claude Code-compatible CLI:
   * ```json
   * {
   *   "print": "-p",
   *   "outputFormat": "--output-format",
   *   "outputFormatValue": "stream-json",
   *   "inputFormat": "--input-format",
   *   "inputFormatValue": "stream-json",
   *   "skipPermissions": "-y",
   *   "permissionMode": "--permission-mode",
   *   "model": "--model",
   *   "systemPrompt": "--system-prompt",
   *   "appendSystemPrompt": "--append-system-prompt",
   *   "maxTurns": "--max-turns",
   *   "resume": "--resume",
   *   "verbose": "--verbose",
   *   "replayUserMessages": "--replay-user-messages",
   *   "includePartialMessages": "--include-partial-messages"
   * }
   * ```
   */
  args: {
    /** Flag for non-interactive / print mode, e.g. '-p' */
    print?: string;
    /** Flag for output format, e.g. '--output-format' */
    outputFormat?: string;
    /** Value for stream-json output format, e.g. 'stream-json' */
    outputFormatValue?: string;
    /** Flag for input format (persistent mode only), e.g. '--input-format' */
    inputFormat?: string;
    /** Value for stream-json input format, e.g. 'stream-json' */
    inputFormatValue?: string;
    /** Flag to skip all permissions, e.g. '-y' or '--dangerously-skip-permissions' */
    skipPermissions?: string;
    /** Flag for permission mode, e.g. '--permission-mode' */
    permissionMode?: string;
    /** Flag for model selection, e.g. '--model' */
    model?: string;
    /** Flag for system prompt override, e.g. '--system-prompt' */
    systemPrompt?: string;
    /** Flag for appending to system prompt, e.g. '--append-system-prompt' */
    appendSystemPrompt?: string;
    /** Flag for max agent turns, e.g. '--max-turns' */
    maxTurns?: string;
    /** Flag for resuming a session, e.g. '--resume' */
    resume?: string;
    /** Flag for verbose output, e.g. '--verbose' */
    verbose?: string;
    /** Flag for replaying user messages, e.g. '--replay-user-messages' (persistent only) */
    replayUserMessages?: string;
    /** Flag for including partial messages, e.g. '--include-partial-messages' (persistent only) */
    includePartialMessages?: string;
    /** Flag for effort level, e.g. '--effort' */
    effort?: string;
    /** Flag for workspace/cwd, e.g. '--workspace' (one-shot only; overrides cwd) */
    workspace?: string;
    /** Additional static arguments always appended to the CLI invocation */
    extra?: string[];
  };

  /**
   * Maps OpenClaw permission mode names to CLI-specific values.
   * e.g. { bypassPermissions: 'yolo', default: 'sandbox' }
   * If omitted, mode names are passed through as-is.
   */
  permissionModes?: Record<string, string>;

  /**
   * Maps effort levels to the CLI's values for `args.effort`, e.g.
   * { ultra: 'max' }. With it, a level it leaves out is not passed; without
   * it, the level goes as named.
   */
  effortValues?: Partial<Record<EffortLevel, string>>;

  /**
   * Pricing per 1M tokens for a model the registry cannot price: an unregistered
   * one, or none. Without it such a model is priced at the claude-sonnet-5-6 rate.
   */
  pricing?: { input: number; output: number; cached?: number };

  /** Context window size in tokens. @default 200000 */
  contextWindow?: number;

  /** Extra environment variables to set when spawning the CLI process */
  env?: Record<string, string>;

  /**
   * Regex patterns to sanitize from stderr output (e.g. API key patterns).
   * Applied as global replacements with '***'.
   */
  sanitizePatterns?: string[];

  /**
   * `text`: a message `/name args` runs the CLI's command `name`, so
   * `session_command run` and `turnCommand` send commands as messages. Absent:
   * the session takes no commands.
   */
  commandStyle?: 'text';

  /**
   * The commands the CLI takes (`session_command list`); with them, a name not
   * listed is refused instead of sent to the model. Needs `commandStyle: 'text'`.
   */
  commands?: Array<{ name: string; description?: string; args?: string }>;
}

// ─── ACP Agent Config ───────────────────────────────────────────────────────
//
// An agent that speaks the Agent Client Protocol on stdio (`kimi acp`,
// `opencode acp`, a Claude Code ACP adapter, …). The protocol is the same for
// all of them, so the config only says how to start the process.

export interface AcpAgentConfig {
  /** Display name (logs, session ids). */
  name: string;
  /** Command name or path that serves ACP on stdio, e.g. 'kimi'. */
  command: string;
  /** Environment variable that overrides `command` at runtime, e.g. 'KIMI_BIN'. */
  commandEnv?: string;
  /** Arguments after the command, e.g. ['acp']. */
  args?: string[];
  /** Extra environment for the process. */
  env?: Record<string, string>;
  /** Context window in tokens, when the agent does not report one. */
  contextWindow?: number;
  /** Price per million tokens, used only when the agent reports no cost. */
  pricing?: { input: number; output: number; cached?: number };
  /**
   * The agent's own protocol extensions the client reads, by the name they are
   * registered under (`registerAcpExtension`), e.g. `grok`: how the agent ends a
   * turn it started itself, and what each turn used.
   */
  extension?: string;
  /**
   * What the agent's `PromptResponse.usage` counts: the session's running totals
   * (`session`, the default), or that turn's own usage (`turn`, as `agy acp`
   * reports it), which is added up instead of taken.
   */
  usage?: 'session' | 'turn';
}

// ─── A2A Agent Config ───────────────────────────────────────────────────────
//
// A remote agent that speaks the Agent2Agent protocol (A2A 1.0, JSON-RPC
// binding). The card at its URL says the rest: its endpoint, whether it
// streams, the credential it takes.

export interface A2aAgentConfig {
  /** Display name (logs, session ids); the URL's host when absent. */
  name?: string;
  /** The agent's base URL, where `/.well-known/agent-card.json` is, or its card's URL. */
  url: string;
  /**
   * Origins besides the card's own (`https://api.example.com`) where the card may
   * put the agent's endpoint. Requests go nowhere else.
   */
  interfaceOrigins?: string[];
  /**
   * The environment variable holding the agent's token, sent as its card asks
   * (HTTP Bearer, or an API key header). Absent: `CLAWO_A2A_TOKEN_<HOST>[_<PORT>]`,
   * named after the URL's origin, when it is set.
   */
  tokenEnv?: string;
  /** The agent's skill to use, by its id on the card; needs clawo's session extension. */
  skill?: string;
  /** Session fields for the agent's session (a clawo agent: `cwd`, `permissionMode`, …), sent with the first message. */
  session?: Record<string, unknown>;
  /** Context window in tokens, for an agent that reports none. */
  contextWindow?: number;
  /** Price per million tokens, used only when the agent reports no cost. */
  pricing?: { input: number; output: number; cached?: number };
}

// ─── Session Config ──────────────────────────────────────────────────────────

/**
 * One entry of Claude Code's `--agents` JSON, passed to the CLI verbatim.
 *
 * Only `prompt` is required. The CLI's schema for this object grows from
 * release to release — `tools`, `model`, `maxTurns`, `background`, `memory`,
 * `isolation` and `effort` already sit beside the two fields this type used to
 * name — so it stays open: a field the CLI adds reaches it without waiting for
 * a change here.
 */
export interface AgentDefinition {
  description?: string;
  prompt: string;
  /**
   * Run the subagent without the user, project and local CLAUDE.md files
   * (CLI 2.1.271+; managed policy still applies). Verified accepted by 2.1.271.
   */
  omitClaudeMd?: boolean;
  [field: string]: unknown;
}

export interface SessionConfig {
  name: string;
  cwd: string;
  engine?: EngineType;
  model?: string;
  baseUrl?: string;
  /**
   * Claude engine only. The Claude account to run under, by name from the
   * server's `claude-accounts.json`, or `auto` for the first available account in
   * its rotation. A session on an account in the rotation moves to the next one
   * when it reaches its usage limit and continues the same conversation. Absent:
   * the file's `default`, else the CLI's own login. The credential is resolved by
   * the server and never part of a session config (see claude-accounts.ts).
   */
  claudeAccount?: string;
  permissionMode: PermissionMode;
  // Tool control
  allowedTools?: string[];
  disallowedTools?: string[];
  /** Claude Code's built-in tool set (`--tools`): names, `''` for none, or `'default'`. */
  tools?: string | string[];
  // Limits
  maxTurns?: number;
  maxBudgetUsd?: number;
  /**
   * Compact the conversation before a send once context use reaches this
   * percentage (1–99). Off when unset. For long-lived sessions, where every
   * call re-reads the whole context from cache and cost grows with its size.
   */
  autoCompactPercent?: number;
  /**
   * An engine command every message of the session goes through, e.g. `/boost`
   * on agy or `/best-of-n` on Cursor. A message that is itself a command (it
   * starts with `/`) is sent as it is. Refused at start on an engine whose
   * session takes no commands (see `ISession.commandStyle`).
   */
  turnCommand?: string;
  /**
   * A mode every message of the session runs as (`src/modes.ts`): `boost`,
   * `teamwork`, `swarm`, `workflow`, `best-of-n`, `deep-research`, `review`,
   * `goal`, `'verb@route'`, or the options. Never inherited from the defaults file.
   */
  mode?: ModeSpec;
  /**
   * A turn that left work running in the background (a Claude workflow, a grok
   * deep-research run) returns when that work reports back, not with the launch
   * reply. Default false; delegated children, mode runs and orchestration members
   * set it.
   */
  awaitBackground?: boolean;
  /**
   * Each turn's message ends with a short note of the clock, when the turn's
   * time limit ends, and, under a spend cap, the spend left (src/turn-limits.ts).
   * Default true; false on the `custom` engine, whose message format is the
   * user's, and on `a2a`, whose remote agent sets its own limits.
   */
  turnNote?: boolean;
  /**
   * The executor of an orchestrated session (src/orchestrator.ts): another
   * session, on any engine, that does the work this session's model plans and
   * checks. `"engine"`, `"engine:model"`, `"acp:<preset>"`, or an `ExecutorSpec`.
   */
  executor?: ExecutorSpec | string;
  /** Set on an executor session: the orchestrated session it works for. */
  executorOf?: string;
  /**
   * The session's agent may hand work to other engines itself (src/delegation.ts):
   * it gets clawo's delegation tools as an MCP server. `true`, or the engines a
   * child may run on and how deep and wide delegation goes.
   */
  delegation?: DelegationSpec | boolean;
  /**
   * The standing forum (src/messaging): a plain session is on it unless this is `false`.
   * `{ tools: true }`: its agent also gets the messaging tools as an MCP server.
   */
  messaging?: boolean | { tools?: boolean };
  /** Set on a session another session's agent delegated to: that session. */
  delegatedBy?: string;
  /**
   * The session coordinates a swarm (src/swarm.ts): it adds workers on any engines, which work
   * and talk on one board, by writing blocks in its replies. `true`, or the swarm's limits.
   */
  swarm?: SwarmSpec | boolean;
  /** Set on a swarm's worker: the coordinator's session. */
  swarmOf?: string;
  /**
   * Engines to go on on, in order, when a turn hits a usage or rate limit:
   * `"engine"`, `"engine:model"`, `"acp:<preset>"`, `"custom:<preset>"`. The
   * session moves to the next one under the same name, with the conversation
   * carried over, and the turn is sent again (src/failover.ts).
   */
  fallbackEngines?: string[];
  /**
   * Whether this session's writing turns take turns with the other writing
   * sessions in its workspace — one git work tree, or one directory outside git
   * (src/workspace-lock.ts). `serialize` (the default): a writing turn waits for
   * the one running there to end. `off`: its turns neither wait nor hold it.
   */
  workspaceLock?: 'serialize' | 'off';
  /** How long a writing turn waits for its workspace before the send fails (default one hour). */
  workspaceLockTimeoutMs?: number;
  /**
   * Antigravity only: the Planner and Executor of agy's Orchestrator model, as
   * model ids from `agy models` (`gemini-4-neon-high`) or their labels. Passed
   * in `--settings` for this session only; agy runs the executor only on the
   * models it allows there, and `getStats().orchestratorRoles` says what ran.
   */
  orchestratorRoles?: { planner?: string; executor?: string };
  // System prompts
  systemPrompt?: string;
  appendSystemPrompt?: string;
  // Permissions
  dangerouslySkipPermissions?: boolean;
  // Agents
  agents?: Record<string, AgentDefinition>;
  agent?: string;
  // Session identity
  customSessionId?: string;
  sessionName?: string;
  claudeResumeId?: string;
  resumeSessionId?: string;
  forkSession?: boolean;
  // Directories
  addDir?: string[];
  /**
   * Claude Code only: directories whose instruction files (CLAUDE.md, rules) the session loads, as
   * `--instruction-dirs`; each is also added as a directory the session may use.
   */
  instructionDirs?: string[];
  // Effort & model
  effort?: EffortLevel;
  modelOverrides?: Record<string, string>;
  enableAutoMode?: boolean;
  resolvedModel?: string;
  // New CLI flags
  bare?: boolean;
  worktree?: string | boolean;
  fallbackModel?: string | string[];
  jsonSchema?: string;
  mcpConfig?: string | string[];
  /**
   * MCP servers for this session, by name, on every engine that can take them
   * per session (src/mcp-servers.ts): given beside the user's own MCP
   * configuration, never written into it. An engine that cannot take them
   * refuses the session at start.
   */
  mcpServers?: Record<string, McpServerSpec>;
  settings?: string;
  /**
   * Enable Claude Code "ultracode" / dynamic workflows for this session (Claude engine only).
   * Passed as the `ultracode: true` settings key, merged into --settings. When on, Claude
   * writes a JS orchestration script per substantive task and fans out to subagents.
   *
   * In this headless session a workflow runs in the background: the send resolves with the
   * launch reply. Its completion arrives later as a turn this session did not send, which no
   * send returns and `turnsSucceeded` does not count; its cost is counted.
   */
  ultracode?: boolean;
  /**
   * Claude engine only. Opt the session into fast mode (the `fastMode` settings key), which a
   * headless process is otherwise refused (`sdk_opt_in_required`). The account and model must
   * allow it; `getStats().fastModeState` says what the CLI made of it.
   */
  fastMode?: boolean;
  /** Claude engine only. The advisor model the session consults (`--advisor`), for this session only. */
  advisor?: string;
  /**
   * Claude engine only. The output style (`outputStyle` settings key), for this session only;
   * `/output-style <style>` would write it into the project's settings file.
   */
  outputStyle?: string;
  /**
   * Do not save this session to disk.
   *
   * Two stores, one switch: the engine's own transcript (Claude Code gets
   * `--no-session-persistence`; other CLIs have no equivalent flag) AND this
   * orchestrator's session registry, which is what auto-resume reads. Setting
   * only the first left the session in `~/.openclaw/claude-sessions.json`, so a
   * later `session-start` under the same name silently reattached to the
   * conversation the caller had asked not to keep.
   */
  noSessionPersistence?: boolean;
  /**
   * Internal spelling of the registry half, for callers that create ephemeral
   * sessions programmatically (the openai-compat bridge, the ACP adapter) and
   * must not pass an engine flag that some CLI forks do not accept. Declared
   * here so the check does not have to read it through a cast.
   */
  skipPersistence?: boolean;
  /**
   * Internal, set by the modes that start sessions for a run (council, autoloop,
   * a workflow's nodes): the run the session belongs to. Not a `session_start`
   * parameter. Such a session is the run's, and its messages go through the
   * run's forum rather than the cross-session tools.
   */
  ownerRunId?: string;
  betas?: string | string[];
  enableAgentTeams?: boolean;
  // CLI 2.1.111 features
  /**
   * Policy for peer messages arriving from other Claude Code sessions on this
   * machine (Claude engine). Delivered as a `crossSessionInbound` settings key.
   *
   * `accept` delivers straight into the session, `hold` parks the message until
   * a human approves it in that session's terminal, `refuse` rejects it.
   *
   * Worth setting explicitly for orchestrated sessions. With no value, the CLI
   * decides from the two sides' permission modes and holds when they differ —
   * and an orchestrated session runs `bypassPermissions` or `acceptEdits` while
   * a human's own terminal is usually prompting, so the default outcome for a
   * message between them is `hold`. A held message waits for someone to approve
   * it in a terminal nobody is watching, which for a headless session means it
   * simply expires.
   */
  crossSessionInbound?: 'accept' | 'hold' | 'refuse';
  /** Stream hook lifecycle events (PreToolUse/PostToolUse) */
  includeHookEvents?: boolean;
  /**
   * Forward subagent text and thinking into the stream-json output (CLI 2.1.211+).
   * Without it the parent stream goes quiet while a subagent works, so sessions that
   * fan out (ultracode, agent teams) surface no intermediate output.
   */
  forwardSubagentText?: boolean;
  /**
   * Give the session the user's Chrome through the Claude in Chrome extension
   * (`--chrome`, Claude engine). It acts with the browser's own sign-ins, so it
   * is off unless asked for. Needs Chrome running with the extension installed
   * and a claude.ai login; the CLI turns it off for API-key logins.
   */
  chrome?: boolean;
  /** Delegate permission prompts to an MCP tool for non-interactive use */
  permissionPromptTool?: string;
  /** Move cwd/env/git status from system prompt to user message for better prompt cache hits */
  excludeDynamicSystemPromptSections?: boolean;
  /** Enable debug output for specific categories (e.g. "api", "mcp") */
  debug?: string | string[];
  /** Write debug output to file instead of stderr */
  debugFile?: string;
  /** Resume session linked to a GitHub PR number or URL */
  fromPr?: string;
  /** MCP channel subscriptions (research preview) */
  channels?: string | string[];
  /** Load development MCP channels */
  dangerouslyLoadDevelopmentChannels?: string | string[];
  /** Enable 1-hour prompt cache TTL (vs default 5-min) */
  enablePromptCaching1H?: boolean;
  // CLI 2.1.121 features
  /** Fork subagent for non-interactive sessions (sets CLAUDE_CODE_FORK_SUBAGENT=1) */
  forkSubagent?: boolean;
  /** Enable Vertex AI tool search (sets ENABLE_TOOL_SEARCH=1) */
  enableToolSearch?: boolean;
  /** OpenTelemetry: include user prompts in logs (sets OTEL_LOG_USER_PROMPTS=1) */
  otelLogUserPrompts?: boolean;
  /** OpenTelemetry: include raw API request/response bodies in logs (sets OTEL_LOG_RAW_API_BODIES=1) — debug only */
  otelLogRawApiBodies?: boolean;
  // CLI 2.1.122 features
  /**
   * AWS Bedrock service tier (sets ANTHROPIC_BEDROCK_SERVICE_TIER → X-Amzn-Bedrock-Service-Tier header).
   * Only effective when routing through Bedrock. Values: 'default' | 'flex' | 'priority'.
   */
  bedrockServiceTier?: 'default' | 'flex' | 'priority';
  // CLI 2.1.129 features
  /**
   * Fetch additional plugin .zip archive(s) from URL(s) for this session.
   * Each value is passed as `--plugin-url <url>` to Claude Code (2.1.129+).
   * Accepts a single URL or array. No effect when engine is not 'claude'.
   */
  pluginUrl?: string | string[];
  // ─── Sandbox policy ───────────────────────────────────────────────────
  /**
   * Sandbox policy. Codex supports all values; other built-in engines consume
   * `read-only` as their native plan/read-only mode when available.
   * Defaults to 'workspace-write' for Codex.
   */
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
  /**
   * Argv prefix the engine binary runs under, e.g. a sandbox wrapper:
   * `['/opt/task/sandbox.sh', 'task', '0 1']`. Set by the caller that owns the
   * session; never taken from an agent.
   */
  launcher?: string[];
  /**
   * Codex only. Named config profile from `~/.codex/config.toml`, passed as
   * `codex exec --profile <name>`. Bundles model + reasoning effort + approval +
   * permissions on the Codex side.
   */
  codexProfile?: string;
  /**
   * Codex only. Run without loading `$CODEX_HOME/config.toml`
   * (`codex exec --ignore-user-config`), so an orchestrated run is decided by
   * what the caller passed rather than by whatever the machine's own Codex
   * config happens to say. Notably `model = …` in that file changes which model
   * a session with no explicit model actually uses, while the ledger still
   * records this engine's default. Auth continues to resolve from CODEX_HOME.
   */
  ignoreUserConfig?: boolean;
  /**
   * Claude Code only. Restricted mode (`--restricted`): the CLI removes the
   * built-in tools that run commands or code — Bash, PowerShell, the REPL — plus
   * WebFetch unless `tools` names them, and ignores user, project and local
   * settings files.
   *
   * Deliberately separate from `sandboxMode: 'read-only'` rather than folded
   * into it. Read-only maps to plan mode, which holds on its own: measured
   * against 2.1.251, a plan-mode session refused a direct write, a shell write
   * and a delegated subagent write. What `--restricted` adds is that the shell
   * is not merely refused but absent — worth having on an untrusted prompt, and
   * not something to switch on behind a caller's back, because dropping their
   * settings files also drops their CLAUDE.md and hooks.
   */
  restricted?: boolean;
  /**
   * Claude Code: use only the MCP servers in `mcpConfig` and `mcpServers`
   * (`--strict-mcp-config`). Without it a session also gets every MCP server of
   * the user's and the project's configuration; with it and neither, none.
   */
  strictMcpConfig?: boolean;
  /**
   * Claude Code: which settings files to load (`--setting-sources`). Leaving out
   * `user` drops the user's model, permission mode, plugins, MCP servers and
   * env from the session; settings passed with `settings` still apply. Empty
   * loads none of them.
   */
  settingSources?: Array<'user' | 'project' | 'local'>;
  /**
   * Claude Code: `--system-prompt-snapshot`. With `on` (the CLI's default, except
   * under `bare`) a conversation's system prompt is recorded on its first
   * request and reused, through resumes, until it is compacted: measured on
   * 2.1.330, a conversation begun with one `appendSystemPrompt` and resumed with
   * another kept the first. `off` renders it on every request, so a resume with
   * a different `appendSystemPrompt` takes effect.
   */
  systemPromptSnapshot?: 'on' | 'off';
  /** Claude Code: local plugin directories or `.zip` files for this session only (`--plugin-dir`, one per entry). */
  pluginDir?: string | string[];
  /**
   * Claude Code: the CLI's own auto-compaction window (`--autocompact`), `auto` or
   * a token count of at least 100,000. Unlike `autoCompactPercent`, which
   * compacts between turns, it also applies within a long turn.
   */
  autoCompactWindow?: 'auto' | number;
  /** Claude Code: standing instructions for the subagents a session starts (`--append-subagent-system-prompt`). */
  appendSubagentSystemPrompt?: string;
  /**
   * Claude Code, agy and grok: send messages as text, without expanding skills
   * or slash commands (`--disable-slash-commands`; grok `--verbatim`). On Claude Code it also removes
   * `/compact`, so `autoCompactPercent` cannot compact the session.
   */
  disableSlashCommands?: boolean;
  /**
   * grok: trust the working directory (`--trust`), which loads its AGENTS.md,
   * skills, MCP servers and hooks; headless grok loads none of them otherwise.
   * The hooks run commands, so this is the caller's decision.
   */
  trustProject?: boolean;
  /**
   * Codex (`codex` and `codex-app`): config overrides for the session, each
   * passed as `-c key=value` (`codex`) or in the thread's `config`
   * (`codex-app`). Values are TOML: a string is quoted, a number or boolean is
   * not. Keys the wrapper sets itself are refused: `sandbox_mode`,
   * `approval_policy`, `approvals_reviewer`, `model_reasoning_effort`. Like
   * `launcher`, an override such as `notify` or `mcp_servers` can run commands.
   */
  codexConfig?: Record<string, string | number | boolean>;
  /** Codex: features to turn on or off for the session (`--enable` / `--disable`). */
  codexFeatures?: { enable?: string[]; disable?: string[] };
  /** `codex` only: do not load the execpolicy `.rules` files (`--ignore-rules`); the app-server has no such flag, so `codex-app` refuses it. */
  ignoreRules?: boolean;
  /**
   * Custom engine configuration — required when engine is 'custom'.
   *
   * Either an inline config, or the id of a bundled community preset from
   * `configs/engines/`. The preset form exists so a third-party CLI can be
   * described once and shipped, rather than re-typed by every caller; see
   * `src/engine-presets.ts` for what a preset promises and what it does not.
   */
  customEngine?: CustomEngineConfig | string;
  /**
   * The agent to run — required when engine is 'acp'. An inline config, or the
   * id of a bundled preset from `configs/engines/` (the only form accepted over
   * HTTP, as for `customEngine`).
   */
  acpAgent?: AcpAgentConfig | string;
  /**
   * ACP engine only: the agent's session mode to start in, by the id or name it
   * lists (`session/set_mode`, or its `mode` config option). Refused at start when
   * the agent offers no such mode.
   */
  acpMode?: string;
  /**
   * The remote agent — required when engine is 'a2a'. A bundled preset id, the
   * agent's URL, or, from a local caller only, an inline config.
   */
  a2aAgent?: A2aAgentConfig | string;
}

// ─── Session Stats ───────────────────────────────────────────────────────────

export interface SessionStats {
  /**
   * Turns that reached the engine, whatever their outcome — NOT sends, and not
   * successes.
   *
   * A turn that ran and then failed still counts here; a turn refused before the
   * engine saw it (spend cap, wrapper timeout) does not. On the one-shot engines
   * this is one per send. On `claude` and a persistent `custom` it counts `user`
   * events, and the CLI emits one per tool-result batch as well as the prompt echo,
   * so a send that used eight tools counts nine — measured against claude-code
   * stream-json, not inferred.
   */
  turns: number;
  /**
   * Turns the engine reported as successful — one per send, on every engine.
   *
   * The predicate is the engine's own terminal verdict, not the exit code: codex
   * fails a turn that emits `turn.failed` while exiting 0, gemini succeeds on exit
   * 53 (its turn limit is a completion), codex-app requires `status: 'completed'`
   * so an interrupted turn does not count.
   *
   * Because `turns` is not one-per-send everywhere, the difference between the two
   * is the failure count on the one-shot engines only. On `claude` and persistent
   * `custom`, compare `turnsSucceeded` against the number of sends instead.
   */
  turnsSucceeded: number;
  toolCalls: number;
  toolErrors: number;
  tokensIn: number;
  tokensOut: number;
  cachedTokens: number;
  costUsd: number;
  isReady: boolean;
  startTime: string | null;
  lastActivity: string | null;
  /**
   * How full the context is (0-100). Two different readings, by engine:
   *
   * - every engine but persistent `custom`: the last turn's prompt over the window
   *   the engine reports it enforces (`claude`, `codex`, `codex-app`, `acp`), else
   *   the model's registry window (the agent preset's window for `acp`). It rises
   *   and falls with the conversation. For `claude` the prompt includes cached
   *   reads and cache writes. `getContextWindow()` falls back to 200,000 for a
   *   model that is not in the registry.
   * - persistent `custom`: cumulative `tokensIn + tokensOut` over the engine
   *   config's `contextWindow` (200,000 when unset), so it only grows and
   *   overcounts a conversation whose history is replayed each turn.
   *
   * Distinct in either case from `tokensIn`, which is total billed input tokens.
   */
  contextPercent: number;
  /** Total API retry attempts during this session */
  retries: number;
  /** Last API retry error category (e.g. "overloaded", "rate_limit") */
  lastRetryError?: string;
  /**
   * Turns the model refused and the CLI re-ran on another model (Claude's
   * `system/model_refusal_fallback`), and the most recent one. The run ledger
   * compares the count across a turn to mark the rows where it happened.
   */
  refusalFallbacks?: number;
  lastRefusalFallback?: { from: string; to: string; category?: string };
  /** Plugins that failed to load due to unmet dependencies (from system/init event, CLI 2.1.121+) */
  pluginErrors?: Array<{ plugin: string; reason: string }>;
  /** Codex thread ID captured from the most recent `thread.started` event (Codex 0.119+). Used by `codex_resume`. */
  codexThreadId?: string;
  /** Antigravity conversation ID harvested from the agy log file after the first turn. Reused via `--conversation` for multi-turn context. */
  agyConversationId?: string;
  /** Cursor chat ID captured from the stream's `session_id`. Reused via `--resume` for multi-turn context. */
  cursorChatId?: string;
  /** OpenCode session ID captured from the run's JSON output. Reused via `--session` for multi-turn context. */
  opencodeSessionId?: string;
  /** Grok Build session ID captured from the turn's JSON result. Reused via `--resume` for multi-turn context. */
  grokSessionId?: string;
  /** ACP session id from `session/new`; a later session loads it with `session/load` or `session/resume`. */
  acpSessionId?: string;
  /** ACP: the agent's current session mode, as it last reported it. */
  acpMode?: string;
  /** ACP: the agent's latest plan (`plan` session update, or an extension's todo list), entries with their status. */
  acpPlan?: Array<{ content: string; status: string; priority?: string; id?: string }>;
  /** A2A context id the remote agent keeps the conversation under; a later session continues it (`resumeSessionId`). */
  a2aContextId?: string;
  /** Antigravity: the models the last Orchestrator turn planned and executed on, read from agy's transcript. */
  orchestratorRoles?: { planner?: string; executor?: string };
  /**
   * True when the most recent turn's token counts came from estimateTokens()
   * because the engine reported no usage. Cost derived from those counts is an
   * estimate; the run ledger and budget docs surface it as such.
   */
  tokensEstimated?: boolean;
}

// ─── Hook Config ─────────────────────────────────────────────────────────────

export interface HookConfig {
  onToolError?: string;
  /**
   * Fires once (on Claude Code, again after a compaction or `/clear`) when a turn ends with the
   * context (the prompt of the turn's last request) past 70% of the session's context window —
   * the window the engine reports (not in proxy mode, where the CLI reports the window of the
   * `opus` it is told it runs), a custom engine's `contextWindow`, else the registry's for the
   * session's model — or past 140,000 tokens when the window is not known.
   * The session also emits `hook:onContextHigh` with `{ tokensUsed, threshold }`.
   */
  onContextHigh?: string;
  onStop?: string;
  onTurnComplete?: string;
  onStopFailure?: string;
}

// ─── Active Session ──────────────────────────────────────────────────────────

export interface ActiveSession {
  config: SessionConfig;
  claudeSessionId?: string;
  created: string;
  stats: SessionStats;
  hooks: HookConfig;
  paused: boolean;
  busy: boolean;
  currentEffort?: EffortLevel;
}

// ─── Send Options ────────────────────────────────────────────────────────────

export interface SendOptions {
  effort?: EffortLevel;
  plan?: boolean;
  /**
   * The model for this send only, on an engine whose session takes one per send
   * (`ISession.perSendModel`); any other engine refuses the turn before it starts.
   * The session's own model is unchanged.
   */
  model?: string;
  /**
   * Images to attach to this message: absolute paths of PNG, JPEG, GIF or WebP
   * files of at most 20 MB, under the session's directory, an `addDir`, or the
   * temp directory. Taken by claude, codex, codex-app, grok, opencode and cursor;
   * any other engine refuses the turn rather than send it without them.
   */
  images?: string[];
  autoResume?: boolean;
  timeout?: number;
  stream?: boolean;
  onChunk?: (chunk: string) => void;
  onEvent?: (event: StreamEvent) => void;
  /**
   * council id / fanout id / autoloop run id / workflow run id. Stamped onto the
   * run-ledger row so a multi-agent run can be reassembled from the ledger.
   */
  parentRunId?: string;
  /** The kind of work this turn is, for its ledger row (`RunLedgerRow.nodeKind`). */
  nodeKind?: string;
  /**
   * An engine command for this send only (`/boost`, `/teamwork`, `/best-of-n`):
   * the message goes through it as through a `turnCommand`. Checked against the
   * session's command list; one that needs a person is refused.
   */
  command?: string;
  /** Run this send as a mode (`src/modes.ts`); the result carries `mode`. */
  mode?: ModeSpec;
  /** This send waits for background work its turn left running (see `SessionConfig.awaitBackground`). */
  awaitBackground?: boolean;
  /**
   * Caller-declared task class, for later grouping in the ledger. Never inferred
   * from the prompt — a guessed label would corrupt the comparison it exists to
   * enable.
   */
  taskKind?: string;
  /**
   * Set by clawo's own callers, not a tool parameter: the turn's note
   * (`SessionConfig.turnNote`) goes into a command turn too, inside the
   * command's argument. The mode runner sets it for the commands whose argument
   * is a free-text task (boost, teamwork, swarm, workflow, best-of-n).
   */
  limitsNote?: boolean;
  /**
   * Set by clawo's own callers, not a tool parameter: when the time this turn
   * belongs to runs out (epoch ms), when that is before its timeout does — a
   * workflow node's attempt, which also counted the wait for the session and
   * its workspace. The turn's note says the earlier of the two.
   */
  deadlineAt?: number;
  /**
   * Set by clawo's own callers, not a tool parameter: aborted, it stops this
   * send — its turn if that is running, never another send's; a send still
   * waiting its turn is dropped.
   */
  signal?: AbortSignal;
}

// ─── Stream Events ───────────────────────────────────────────────────────────

export interface StreamEvent {
  type: string;
  subtype?: string;
  session_id?: string;
  message?: {
    content?: Array<{ type: string; text?: string }>;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
    };
  };
  result?: string;
  is_error?: boolean;
  num_turns?: number;
  total_cost_usd?: number;
  [key: string]: unknown;
}

// ─── Results ─────────────────────────────────────────────────────────────────

export interface SessionInfo {
  name: string;
  /** The engine the session runs on: the one asked for, or the configured default. */
  engine?: EngineType;
  claudeSessionId?: string;
  /** On a start: the name was live already, and this is that session, unchanged by the call. */
  existing?: true;
  created: string;
  cwd: string;
  model?: string;
  /** The model the engine says it runs, when it says (Cursor's `auto`, grok's model); `model` is what was configured. */
  reportedModel?: string;
  paused: boolean;
  stats: SessionStats;
  /** Cumulative USD spent by this session, as reported by the engine's cost model. */
  costUsd?: number;
  /** The session's spend cap, when one was configured via `maxBudgetUsd`. */
  budgetUsd?: number;
  /** True once `costUsd` reached `budgetUsd` — further turns are refused. */
  budgetExhausted?: boolean;
  /** The Claude account the session is running under now, when it runs under one. */
  claudeAccount?: string;
  /** An orchestrated session's executor: its session, engine and model, and what it has spent. */
  executor?: { session: string; engine: EngineType; model?: string; costUsd?: number };
  /** An executor session: the orchestrated session it works for. */
  executorOf?: string;
  /** A session another session's agent delegated to: that session. */
  delegatedBy?: string;
  /** A coordinator's swarm: its state, members, turns and board (src/swarm-runtime.ts `status()`). */
  swarm?: Record<string, unknown>;
  /** A swarm's worker: the coordinator's session. */
  swarmOf?: string;
  /**
   * The agents this session's agent delegated to: the sessions live now (engine, model), then the
   * modes it delegated as runs (run id, verb, how the run stands); whether each is on a task, what
   * each spent.
   */
  delegates?: Array<
    | {
        agent: string;
        session: string;
        engine: EngineType;
        model?: string;
        running: boolean;
        costUsd: number;
      }
    | {
        agent: string;
        /** Absent until the run has started. */
        runId?: string;
        mode: ModeVerb;
        status: 'running' | 'done' | 'failed' | 'budgetLimited';
        running: boolean;
        costUsd: number;
      }
  >;
  /** The engines the session has moved between on usage limits, oldest first (`fallbackEngines`). */
  failovers?: FailoverRecord[];
  /**
   * The workspace the session's writing turns take turns in, once a turn has
   * resolved it: who holds it now, how many turns wait for it, and since when
   * this session's turn has waited, when it is waiting.
   */
  workspace?: {
    path: string;
    holders: Array<{ session: string; kind: string; since: string; pid: number; local: boolean }>;
    waiting: number;
    waitingSince?: string;
  };
}

/** A tool call the engine refused to run during a turn. */
export interface PermissionDenial {
  toolName: string;
  toolUseId?: string;
  /** The arguments the model passed, as the engine reported them. */
  input?: unknown;
}

export interface SendResult {
  output: string;
  sessionId?: string;
  error?: string;
  /**
   * Why the engine stopped a turn it did not finish (its step limit, a refusal), when it said. Not an `error`:
   * the turn's partial reply is in `output`. The turn does not count in `turnsSucceeded`.
   */
  stopDetail?: string;
  events: StreamEvent[];
  /** A send run as a mode: the route it took, its members and their spend. */
  mode?: ModeResult;
  /**
   * Tool calls the engine blocked during this turn. Present only when there was
   * at least one.
   *
   * Read this alongside `error`, not instead of it: a turn whose every tool call
   * was denied still ends `subtype: 'success'` with `is_error: false`, so it
   * counts in `turnsSucceeded` and sets no `error`. Measured against Claude Code
   * 2.1.269 with `--permission-prompts none` (what a session gets when no prompt
   * tool is configured): asked to write a file, the turn "succeeded", the Bash
   * call appeared here, and no file was written. A caller that treats a
   * successful turn as work done needs this field to know otherwise.
   */
  permissionDenials?: PermissionDenial[];
  /**
   * Images the engine generated during this turn, as files on this machine.
   * Present only when there was at least one. Codex generates them with its
   * built-in image generation (an animated GIF with its `image_generation_animation`
   * feature), agy with its `generate_image` tool, and the grok and cursor engines
   * on the unified Grok CLI with its image tool; the reply text may name the same files, or copies of them, but
   * this list is the one to read.
   */
  images?: GeneratedImage[];
  /**
   * Videos the engine generated during this turn, as files on this machine
   * (MP4). Present only when there was at least one. The grok and cursor
   * engines on the unified Grok CLI generate them with its video tool.
   */
  videos?: GeneratedVideo[];
  /**
   * Tokens and cost this send added to the session's running totals — `getStats()` accumulates
   * over the session, so it cannot say what one turn cost. Measured inside the per-session send
   * chain, so a send queued behind another is not charged for it.
   */
  usage?: { tokensIn: number; tokensOut: number; costUsd: number };
  /**
   * An orchestrated session's send: the tasks its planner handed the executor
   * and what each returned, over how many rounds. `usage` covers every turn of
   * the send, the executor's included.
   */
  orchestration?: { executor: string; rounds: number; tasks: ExecutorOutcome[]; stoppedAtMaxRounds?: boolean };
  /**
   * How long the turn waited for its workspace, while another session's writing
   * turn held it (src/workspace-lock.ts). Present only when it waited.
   */
  workspaceWaitMs?: number;
  /**
   * True when the engine answered the message itself, as an info command that
   * ran no model (`TurnResult.localCommand`). Such an answer is not a turn: it is
   * not in the run ledger and not in the conversation a handoff carries.
   */
  localCommand?: true;
  /**
   * On a session with `jsonSchema`: the value the reply carries, parsed and
   * checked against the schema. A reply that did not conform was sent back once
   * with the validation error, and `output` is the answer to that.
   */
  structuredOutput?: unknown;
  /** On a session with `jsonSchema`: why there is no `structuredOutput` (no JSON, or JSON that does not conform). */
  structuredOutputError?: string;
  /**
   * The engines this send moved the session to on usage limits, in order: the
   * message was sent again on each, and `output` is the last one's answer.
   */
  failovers?: FailoverRecord[];
  /**
   * Background work that ended unreported because the send moved the session off the engine process it
   * ran in, to another account or engine, at a usage limit. Not an `error`: the turn sent again was answered.
   */
  backgroundLost?: string;
  /**
   * The turn was stopped while it ran because its session tree passed a
   * `maxBudgetUsd` (`LiveBudgetWatch`): `output` is what it had written,
   * `error` the cap's message, and its run-ledger row has `limited: 'budget'`.
   * A send whose engine failed the stopped turn instead of answering throws a
   * `BudgetExceededError` with `stoppedTurnOf` set.
   */
  budgetLimited?: true;
}

export interface GeneratedImage {
  /** Absolute path of the saved image. */
  path: string;
  /** The prompt the engine actually used, when it reports one. */
  revisedPrompt?: string;
}

export interface GeneratedVideo {
  /** Absolute path of the saved video. */
  path: string;
  /** The prompt the engine actually used, when it reports one. */
  revisedPrompt?: string;
}

export interface GrepMatch {
  time: string;
  type: string;
  content: string;
}

export interface AgentInfo {
  name: string;
  file: string;
  description: string;
}

export interface SkillInfo {
  name: string;
  hasSkillMd: boolean;
  description: string;
}

export interface RuleInfo {
  name: string;
  file: string;
  description: string;
  paths: string;
  condition: string;
}

// ─── Session Send Types (used by ISession) ──────────────────────────────────

export interface SessionSendOptions {
  effort?: EffortLevel;
  plan?: boolean;
  /**
   * The model for this send only, resolved by the session manager. Passed only
   * to a session that sets `perSendModel`; the session's own model is unchanged.
   */
  model?: string;
  /**
   * Absolute paths of images to attach to this message, already checked by the
   * session manager (`validateImagePaths`). An engine that cannot take images
   * is refused before the turn starts.
   */
  images?: string[];
  waitForComplete?: boolean;
  timeout?: number;
  callbacks?: StreamCallbacks;
}

export interface StreamCallbacks {
  onText?: (text: string) => void;
  onToolUse?: (event: unknown) => void;
  onToolResult?: (event: unknown) => void;
}

export interface TurnResult {
  text: string;
  event: StreamEvent;
  /**
   * The engine answered without a model turn: an info command (`/help`, a bare
   * `/goal`, `/usage`). A wrapper that sets it keeps the context-size figure the
   * previous turn left and does not count the answer in `turnsSucceeded`.
   */
  localCommand?: boolean;
}

export interface CostBreakdown {
  model: string;
  tokensIn: number;
  tokensOut: number;
  cachedTokens: number;
  pricing: { inputPer1M: number; outputPer1M: number; cachedPer1M: number | undefined };
  breakdown: { inputCost: number; cachedCost: number; outputCost: number };
  totalUsd: number;
}

// ─── Engine capabilities (optional ISession methods) ─────────────────────────

/** An engine command a session can run: a slash command, a skill, an RPC. */
export interface EngineCommand {
  /** Without the leading `/`, e.g. `boost`, `review`, `my-skill`, `plugin:skill`. */
  name: string;
  /** Other names the engine runs the command by (`review` for Claude Code's `code-review`). */
  aliases?: string[];
  description?: string;
  source: 'builtin' | 'skill' | 'custom' | 'plugin' | 'rpc';
  /** Usage hint for the arguments. */
  args?: string;
  /** False: the command answers without an agent turn (an info command). */
  startsTurn: boolean;
  /**
   * How long a send through this command may take when the caller gives no
   * timeout (agy `/boost` runs for many minutes, `/teamwork` for hours).
   */
  defaultTimeoutMs?: number;
  /** `background`: the command's turn returns at once and its work reports back later. */
  completes?: 'turn' | 'background';
  /**
   * True: the command needs a person (a picker, an interview, a TUI screen) and
   * cannot run headless. `session_command` refuses it.
   */
  needsHuman?: boolean;
}

/** What running an engine command produced. */
export interface CommandOutcome {
  name: string;
  ok: boolean;
  /** The command's reply text; `''` is allowed when `ok`. */
  text: string;
  /** Structured payload, when the engine gives one (agy's `command_result`, a Claude control response). */
  data?: unknown;
  /** Whether an agent turn ran (and was billed and recorded as a turn). */
  startedTurn: boolean;
  error?: string;
  /** The command's turn was stopped at a spend cap while it ran (`SendResult.budgetLimited`). */
  budgetLimited?: true;
}

/** One usage window of an engine account: a 5-hour window, a week, a credit balance. */
export interface QuotaWindow {
  name: string;
  usedPercent?: number;
  remainingPercent?: number;
  /** ISO time the window resets. */
  resetsAt?: string;
}

/** An engine account's remaining quota, as one reader found it. */
export interface EngineQuota {
  engine: EngineType;
  plan?: string;
  windows: QuotaWindow[];
  /** Where it was read: `agy /usage`, `codex account/rateLimits/read`, `claude rate_limit_event`, … */
  source: string;
  /** ISO time of the reading. */
  readAt: string;
  raw?: unknown;
}

export interface CompactOutcome {
  ok: boolean;
  preTokens?: number;
  postTokens?: number;
  /**
   * `fallback`: the engine cannot compact, so clawo summarized the conversation in
   * a turn and the next send starts a fresh conversation seeded with the summary.
   */
  trigger: 'manual' | 'auto' | 'fallback';
  /** A fallback's summary, in the output tokens its turn reported. */
  summaryTokens?: number;
  note?: string;
}

/** What `rewind` goes back to: the last `turns` turns, or up to a message. */
export interface RewindTarget {
  turns?: number;
  messageId?: string;
  /** Restore the files the dropped turns changed, too. */
  files?: boolean;
}

export interface RewindOutcome {
  ok: boolean;
  turnsRemoved?: number;
  filesRestored?: boolean;
  note?: string;
}

export interface AsideOutcome {
  text: string;
}

/** What a side question the engine answered itself spent, as the session's stats counted it. */
export interface AsideSpend {
  tokensIn: number;
  tokensOut: number;
  cachedTokens: number;
  costUsd: number;
}

export interface ContextBreakdown {
  totalTokens: number;
  windowTokens?: number;
  categories?: Array<{ name: string; tokens: number }>;
}

/** A turn the engine started itself (a `/loop` tick, a background workflow reporting back), as recorded. */
export interface EngineTurn {
  /** ISO time its result arrived. */
  at: string;
  /** The reply, at most the last 2,000 characters. */
  text: string;
  ok: boolean;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

/** What a goal adapter is opened with: what the goal node knows of the thread. */
export type { ClaudeGoalOpen as GoalSessionOpen } from './claude-goal-session.js';

// ─── ISession Interface ─────────────────────────────────────────────────────
//
// Engine-agnostic session interface. Every coding engine (Claude Code, Codex,
// Aider, …) implements this so SessionManager can orchestrate them uniformly.

export interface ISession {
  // ── Identity ────────────────────────────────────────────────────────────
  sessionId?: string;
  readonly pid?: number;

  // ── State ───────────────────────────────────────────────────────────────
  readonly isReady: boolean;
  readonly isPaused: boolean;
  readonly isBusy: boolean;

  // ── Lifecycle ───────────────────────────────────────────────────────────
  /** Initialise the engine subprocess. Engine-specific; config passed via constructor. */
  start(): Promise<this>;
  stop(): void;
  pause(): void;
  resume(): void;

  // ── Communication ───────────────────────────────────────────────────────
  send(
    message: string | unknown[],
    options?: SessionSendOptions,
  ): Promise<TurnResult | { requestId: number; sent: boolean }>;
  /**
   * Hand `text` to the turn in flight, where the engine takes it in at its next
   * tool round. False when no turn is in flight or the engine has no way in
   * mid-turn (the other one-shot engines); the caller then queues it for the
   * next turn. Claude Code (stream-json input), the `codex-app` engine
   * (`turn/steer`) and OpenCode 2 (its held server's `/prompt` with delivery
   * `steer`) implement it.
   */
  deliverMidTurn?(text: string): Promise<boolean>;

  // ── Observability ───────────────────────────────────────────────────────
  getStats(): SessionStats & { sessionId?: string; uptime: number };
  getHistory(limit?: number): Array<{ time: string; type: string; event: unknown }>;
  getCost(): CostBreakdown;

  // ── Context Management ──────────────────────────────────────────────────
  /**
   * Compact the conversation. An engine that cannot resolves with
   * `event.compacted === false`, which SessionManager reports as not supported.
   */
  compact(summary?: string): Promise<TurnResult | { requestId: number; sent: boolean }>;
  getEffort(): EffortLevel;
  setEffort(level: EffortLevel): void;

  // ── Model ───────────────────────────────────────────────────────────────
  resolveModel(alias: string): string;

  // ── Optional capabilities ──────────────────────────────────────────────
  //
  // Each is implemented by the engines that can; SessionManager refuses the
  // feature with "not supported on <engine>" on a session without it.
  //
  // Engine-initiated turns (a `/loop` tick, a scheduled fire, a background
  // workflow or sub-agent reporting back): the wrapper emits
  // `SESSION_EVENT.UNSOLICITED_RESULT` with the `TurnResult` (a bare result
  // `StreamEvent` is read too), never resolves a pending send with it and never
  // counts it in `turnsSucceeded`. SessionManager records it as an engine turn.

  /**
   * How `runCommand` reaches the engine. `text`: a `/name args` message is a
   * command, so SessionManager runs one as a send when there is no `runCommand`.
   * `rpc`: only through `runCommand`. Absent: the session takes no commands.
   */
  readonly commandStyle?: 'text' | 'rpc';
  /** True: `send()` honours `options.model` for that turn only. */
  readonly perSendModel?: boolean;
  /** True: `send()` honours `options.plan` for that turn. */
  readonly planPerSend?: boolean;
  /**
   * True: the engine takes `jsonSchema` itself and shapes the reply to it. Without
   * it the schema goes in the message (see `structured-output.ts`).
   */
  readonly nativeJsonSchema?: boolean;
  /** True: `forkSession` branches the resumed conversation instead of continuing it. */
  readonly forksConversation?: boolean;
  /** What `rewind` takes: a number of turns, a message id, and whether it can restore files. */
  readonly rewindTargets?: ReadonlyArray<'turns' | 'messageId' | 'files'>;
  /** How a `sandboxMode: 'read-only'` session is held to it. Absent: such a session is refused or not enforced. */
  readonly readOnlyMode?: string;
  /**
   * The media the engine generates itself, returned as files on the send result
   * (`images`, `videos`), each with how it is had. Absent: none.
   */
  readonly mediaGeneration?: { readonly images?: string; readonly videos?: string };
  /** The modes the engine runs natively (`src/modes.ts`); read by the mode resolver and `engine_capabilities`. */
  readonly nativeModes?: NativeModes;
  /**
   * What the turn in flight has spent so far, its sub-agents included, where the
   * engine lets it be read mid-turn (USD); the budget gate polls it to stop a
   * runaway turn. Undefined: not readable now.
   */
  liveSpend?(): number | undefined;
  /**
   * Background work the session's turns launched and that has not reported back
   * yet: a Claude workflow or background sub-agent whose call answered
   * `async_launched`, a grok `/deep-research` or `/workflow` run on the ACP route.
   * A piece of work counts until the turn the engine starts to report it has
   * ended. The session emits `SESSION_EVENT.BACKGROUND_DONE` when this falls to 0,
   * and when the engine process ends with work still counted (the work ends with
   * it). Absent: the engine reports no such work.
   */
  pendingBackground?(): number;
  /**
   * Background work that stopped counting in `pendingBackground` because it did
   * not report back in time, since the engine process started: it may still be
   * running in that process. Absent: the engine expires none.
   */
  expiredBackground?(): number;
  /** The MCP server transports this live session's engine takes, where they are its own (an ACP agent's). */
  readonly mcpTransports?: ReadonlyArray<McpTransport>;
  /** The executable the session runs, as the wrapper resolved it (its `--version` is the ledger's `engineVersion`). */
  readonly engineBinary?: string;
  /**
   * Leave the conversation the session continues: the next send starts a new
   * one on the engine (a new chat, session or thread) and the session's stats
   * carry on. What a compaction falls back to on an engine that cannot compact.
   */
  newConversation?(): Promise<void>;
  /**
   * Take the capabilities of the installed engine release (its `--version`):
   * for a wrapper whose capabilities depend on it, as OpenCode 1 and 2 differ.
   * `start()` applies it; the capability listing applies it to a session it never starts.
   */
  applyEngineVersion?(version: string | undefined): void;
  /**
   * The commands this session can run. Called per `session_command list`, so cache it when it is
   * costly; `fresh` reads it again past any cache (agy's `/skills` can come back partial).
   */
  listCommands?(opts?: { fresh?: boolean }): Promise<EngineCommand[]>;
  /** Run one command (`name` without the `/`). */
  runCommand?(
    name: string,
    args?: string,
    opts?: { timeout?: number; callbacks?: StreamCallbacks },
  ): Promise<CommandOutcome>;
  /**
   * The text `send()` gets for `message` under the session's `turnCommand`
   * (`command` without the `/`). Without it a `commandStyle: 'text'` session gets
   * `/<command> <message>`. A wrapper that runs the command another way (an RPC)
   * returns the message and routes the next send itself.
   */
  applyTurnCommand?(command: string, message: string): string;
  /** Compact, and resolve once the compaction is done. Preferred over `compact()` when present. */
  compactDetailed?(summary?: string): Promise<CompactOutcome>;
  /**
   * Answer a question from the conversation's context without adding to it. `onSpend` is called as
   * its spend enters the session's stats, whether or not it got an answer; never on an engine that
   * reports that spend with a later turn's (Claude Code).
   */
  askAside?(
    question: string,
    opts?: { timeout?: number; onSpend?: (spend: AsideSpend) => void },
  ): Promise<AsideOutcome>;
  /**
   * Why clawo's side question (a throwaway read-only session of the same engine,
   * `capability-fallbacks.ts`) cannot run for this session, where it has no
   * `askAside`: the error `session_aside` refuses it with. Undefined when it can run.
   */
  readonly asideUnavailable?: string;
  rewind?(target: RewindTarget): Promise<RewindOutcome>;
  /**
   * Switch the model in place (`model` is resolved); true when it did, with no
   * respawn and later turns priced at the new model; false to fall back to a
   * restart. A throw fails the switch.
   */
  setModelLive?(model: string): Promise<boolean>;
  /**
   * Switch the effort in place; true when it did, false to fall back to the next
   * turn. `setEffort` is called after it either way.
   */
  setEffortLive?(level: EffortLevel): Promise<boolean>;
  /** The context as the engine breaks it down; undefined when it cannot say now. */
  contextBreakdown?(): Promise<ContextBreakdown | undefined>;
  /** The engine's own goal loop behind the goal node's surface (`nativeGoal`). */
  nativeGoalSession?(
    open?: import('./claude-goal-session.js').ClaudeGoalOpen,
  ): import('./kernel/nodes/goal.js').GoalSession | undefined;

  // ── EventEmitter ────────────────────────────────────────────────────────
  on(event: string, listener: (...args: unknown[]) => void): this;
  once(event: string, listener: (...args: unknown[]) => void): this;
  emit(event: string, ...args: unknown[]): boolean;
  removeListener(event: string, listener: (...args: unknown[]) => void): this;
}

// ─── Plugin Config ───────────────────────────────────────────────────────────

export interface PluginConfig {
  claudeBin: string;
  defaultModel?: string;
  defaultPermissionMode: PermissionMode;
  defaultEffort: EffortLevel;
  maxConcurrentSessions: number;
  sessionTtlMinutes: number;
  proxy?: ProxyConfig;
  /** Override or extend model pricing at runtime without a new release. */
  pricingOverrides?: Record<string, Partial<ModelPricing>>;
}

export interface ProxyConfig {
  /** Register the proxy routes on the gateway. On unless this is `false`. */
  enabled: boolean;
}

// ─── Inbox Types ────────────────────────────────────────────────────────────

export interface InboxMessage {
  from: string;
  text: string;
  timestamp: string;
  read: boolean;
  summary?: string;
  /** The message's post id on the standing forum (`pNNNNN`), what an answer's `re` names. */
  id?: string;
  /** Who it was sent to. */
  to?: string[];
  /** `message`, `reply` (an answer) or `notice` (from clawo itself, such as an expired message). */
  kind?: 'message' | 'reply' | 'notice';
  /** The messages it answers. */
  re?: string[];
}

export interface UltraplanResult {
  id: string;
  status: 'running' | 'completed' | 'error' | 'timeout';
  plan?: string;
  sessionName: string;
  startTime: string;
  endTime?: string;
  error?: string;
  /** Set while the process running it has stopped and the run waits for `workflow_resume`; `status` still reads `running`. */
  suspended?: { at: string; reason: string };
  /**
   * On a run with a forum: the ASKs nobody has answered yet, such as the
   * planner's `ASK @user: …`. Answer one with `workflow_forum` `post` (author
   * `user`, `re` its id).
   */
  openAsks?: Array<{ id: string; from: string; to: string[]; title: string }>;
}

export interface UltrareviewResult {
  id: string;
  status: 'running' | 'completed' | 'error';
  councilId: string;
  findings?: string;
  agentCount: number;
  startTime: string;
  endTime?: string;
  error?: string;
  /** Set while the process running it has stopped and the run waits for `workflow_resume`; `status` still reads `running`. */
  suspended?: { at: string; reason: string };
  /**
   * On a run with a forum, while it runs and after: how many posts it has, the
   * reviewers' FAIL titles so far (`<reviewer>: <title>`, at most 200), and the
   * ASKs nobody has answered.
   */
  forum?: {
    posts: number;
    failTitles: string[];
    openAsks: Array<{ id: string; from: string; to: string[]; title: string }>;
  };
}

// ─── Council Types ──────────────────────────────────────────────────────────

export type CouncilEventType =
  | 'session-start'
  | 'round-start'
  | 'agent-start'
  | 'agent-chunk'
  | 'agent-tool'
  | 'agent-complete'
  | 'round-end'
  | 'complete'
  | 'error';

export interface CouncilEvent {
  type: CouncilEventType;
  sessionId: string;
  timestamp: string;
  round?: number;
  agent?: string;
  content?: string;
  consensus?: boolean;
  status?: string;
  task?: string;
  error?: string;
  tool?: string;
  toolInput?: string;
  toolStatus?: 'start' | 'end';
}

export interface AgentPersona extends AgentBinding {
  name: string;
  emoji: string;
  persona: string;
  role?: string;
  baseUrl?: string;
  permissionMode?: PermissionMode;
  /** Forwarded to the seat's session; engine adapters apply it as they already do. */
  sandboxMode?: SessionConfig['sandboxMode'];
  customEngine?: CustomEngineConfig;
  /** Per-agent reasoning effort passed to the agent's session. */
  /** Per-agent ultracode / dynamic workflows (council, claude engine only). */
  ultracode?: boolean;
}

export interface CouncilConfig {
  name?: string;
  /**
   * Identity for this run, supplied by the kernel. Omitted, the council mints
   * its own UUID — which then appears as the ledger's `parentRunId` instead of
   * the run id everything else uses.
   */
  runId?: string;
  agents: AgentPersona[];
  maxRounds: number;
  projectDir: string;
  agentTimeoutMs?: number;
  maxTurnsPerAgent?: number;
  maxBudgetUsd?: number;
  defaultPermissionMode?: PermissionMode;
  /**
   * What the session the council runs for may do, set by the kernel from its run
   * (`RunRecord.permissionLimits`): every seat is held to it, so a seat with no
   * permission mode bypasses permissions only where that session does.
   */
  permissionLimits?: import('./kernel/limits.js').PermissionLimits;
  /** Polled like `abort()`; set by the kernel so a cancelled or timed-out run stops opening sessions. */
  signal?: { aborted: boolean };
  /**
   * The seats are on a run forum: the charter tells them to post their reviews
   * there instead of writing `reviews/` files. Set by the kernel with the forum hooks.
   */
  forum?: boolean;
  /**
   * Responses of the rounds a previous process ran (a resumed run). The council
   * carries on with the round after the last of them.
   */
  previousResponses?: AgentResponse[];
  /** Text put in front of a seat's round prompt, such as the run forum's brief for it. */
  agentPreface?: (agent: string, round: number) => string | undefined;
  /**
   * Called once a seat's round session is up; the returned function is called
   * when the seat's round ends. The run forum joins the seat here.
   */
  onAgentSession?: (agent: string, sessionName: string, round: number, cwd: string) => (() => void) | undefined;
  /** A seat's reply so far as it streams, and then each whole reply of its round (the forum posts written in it). */
  onAgentText?: (agent: string, text: string, round: number) => void;
  /** Called once a round's replies are in, before the votes are counted: the round reports are posted here. */
  onRoundEnd?: (round: number, results: CouncilRoundResult[]) => Promise<void> | void;
  /** The user's messages for one seat's prompt in this round, rendered as its `## User Injection`. */
  takeInjections?: (round: number, agent: string) => string[];
  /**
   * The entries of the history block of round `round`'s prompt, from the
   * responses so far; undefined to build them from `responses` alone.
   */
  history?: (round: number, responses: AgentResponse[]) => CouncilHistoryEntry[] | undefined;
}

/** One seat's result in a round: its response, or the error its round ended with. */
export type CouncilRoundResult = { agent: string; response: AgentResponse } | { agent: string; error: string };

/** One seat's report in the history block of a round prompt. */
export interface CouncilHistoryEntry {
  agent: string;
  round: number;
  /** The report with its consensus tag removed. */
  report: string;
  consensus: boolean;
}

export interface AgentResponse {
  agent: string;
  round: number;
  content: string;
  consensus: boolean;
  sessionKey: string;
  timestamp: string;
  /** Why the seat's turn failed, when it did after writing `content`; such a turn votes NO. */
  error?: string;
}

export interface CouncilSession {
  id: string;
  task: string;
  config: CouncilConfig;
  responses: AgentResponse[];
  status: 'running' | 'consensus' | 'awaiting_user' | 'max_rounds' | 'error' | 'accepted' | 'rejected';
  startTime: string;
  endTime?: string;
  finalSummary?: string;
  compactContext?: string;
  /** Why the run failed, when it did — a refused task or directory, a worktree that could not be made. */
  error?: string;
  /** Every agent turn summed, as each send measured it — the council's share of its run's cost. */
  costUsd?: number;
  /** Set while the process running it has stopped and the run waits for `workflow_resume`; `status` still reads `running`. */
  suspended?: { at: string; reason: string };
}

// ─── Council Post-Processing Types ─────────────────────────────────────────

/**
 * A reviewer's assessment of a changed file. This is a judgement, not a git
 * fact — nothing in the orchestrator can compute it, and it is populated only
 * when a reviewer supplies one.
 */
export type CouncilFileStatus = 'clean' | 'needs_rework' | 'redundant' | 'missing';

/** What git says happened to the file. Computed, unlike `status`. */
export type CouncilFileChange = 'added' | 'modified' | 'deleted';

export interface CouncilChangedFile {
  file: string;
  /**
   * Absent until a reviewer assesses the file.
   *
   * Through 5.1.0 this was hardcoded to `'clean'` for every entry, which read as
   * "the council reviewed this and found nothing wrong" when in fact nothing had
   * looked at it at all. An unassessed file now says so by being undefined.
   */
  status?: CouncilFileStatus;
  /** Git's own account of the change. */
  change?: CouncilFileChange;
  insertions: number;
  deletions: number;
  note?: string;
}

export interface CouncilReviewResult {
  councilId: string;
  projectDir: string;
  status: 'consensus' | 'max_rounds' | 'error';
  rounds: number;
  planExists: boolean;
  planContent?: string;
  changedFiles: CouncilChangedFile[];
  branches: string[];
  worktrees: string[];
  reviews: string[];
  agentSummaries: Array<{ agent: string; consensus: boolean; preview: string }>;
  /** Reviewer guidance loaded from configs/council-reviewer-prompt.md */
  reviewerGuidance: string;
  /** The reviews the seats posted on the run forum (`WIN: approve @x …`, `FAIL @x: request changes …`). */
  forumReviews?: CouncilForumReview[];
}

/** A review one seat posted on the run forum about another seat's work. */
export interface CouncilForumReview {
  /** The post id. */
  id: string;
  ts: string;
  /** The seat that reviewed. */
  from: string;
  /** The seats it reviewed. */
  to: string[];
  verdict: 'approve' | 'request_changes';
  title: string;
  body: string;
  /** The posts it answers, such as the round report it reviewed. */
  re: string[];
}

export interface CouncilAcceptResult {
  councilId: string;
  branchesDeleted: string[];
  worktreesRemoved: string[];
  planDeleted: boolean;
  reviewsDeleted: boolean;
}

export interface CouncilRejectResult {
  councilId: string;
  planRewritten: boolean;
  feedback: string;
}
