/**
 * claw-orchestrator — Plugin entry point
 *
 * Registers tools, hooks, and HTTP routes with the OpenClaw Plugin SDK.
 * When used standalone (no OpenClaw), exports SessionManager for direct use.
 *
 * Lazy initialisation: SessionManager and EmbeddedServer are created only on
 * the first tool call. While the plugin is registered but never used, it
 * consumes no memory beyond the tool schema definitions.
 */

import { SessionManager } from './session-manager.js';
import {
  ACP_AGENT_SCHEMA,
  A2A_AGENT_SCHEMA,
  CUSTOM_ENGINE_OR_PRESET_SCHEMA,
  CUSTOM_ENGINE_SCHEMA,
  SESSION_START_PROPERTIES,
} from './session-params.js';
import { createProxyHandler } from './proxy/handler.js';
import { EmbeddedServer } from './embedded-server.js';
import { sanitizeCwd, validateRegex } from './validation.js';
import {
  ENGINE_TYPES,
  EFFORT_LEVELS,
  type PluginConfig,
  type EffortLevel,
  type CouncilConfig,
  type AgentPersona,
  type EngineType,
  type CustomEngineConfig,
} from './types.js';
import type { FanoutConfig } from './fanout.js';
import {
  councilWorkflow,
  fanoutWorkflow,
  goalWorkflow,
  MODE_TEMPLATE_NAMES,
  MODE_TEMPLATES,
  modeEngineEntry,
  modeTemplateDefaults,
  modeTemplateVerb,
  solveWorkflow,
  type GoalArgs,
  type SolveArgs,
} from './kernel/templates/index.js';
import { defaultEngine } from './clawo-config.js';
import { isValidRunId, readEvents as readKernelEvents, runIsDetached } from './kernel/store.js';
import { resolveSecretRefs } from './kernel/secrets.js';
import { runReport } from './kernel/projections.js';
import { GOAL_ENGINES, type RunState, type WorkflowSpec } from './kernel/types.js';
import { AUTOLOOP_TIMEOUT_SCHEMA, validateAutoloopTimeoutConfig } from './autoloop/types.js';
import type { ForumConfig } from './kernel/forum.js';
import { MSG_TOOLS } from './messaging/tools.js';
import type { ModeSpec } from './modes.js';
import { partialResults, type ToolUpdate } from './turn-stream.js';

// ─── Standalone Export ───────────────────────────────────────────────────────

export { SessionManager, CapabilityUnsupportedError } from './session-manager.js';
export {
  registerQuotaReader,
  readEngineQuota,
  quotaEngines,
  type QuotaReader,
  type QuotaReadOptions,
} from './engine-quota.js';
export { PersistentClaudeSession } from './persistent-session.js';
export { BaseOneShotSession, type OneShotEngineConfig } from './base-oneshot-session.js';
export { PersistentCodexSession } from './persistent-codex-session.js';
export { PersistentCodexAppServerSession } from './persistent-codex-app-session.js';
export { PersistentGeminiSession } from './persistent-gemini-session.js';
export { PersistentAgySession } from './persistent-agy-session.js';
export { PersistentCursorSession } from './persistent-cursor-session.js';
export { PersistentGrokSession } from './persistent-grok-session.js';
export { PersistentOpencodeSession } from './persistent-opencode-session.js';
export { PersistentCustomSession } from './persistent-custom-session.js';
export { PersistentAcpSession } from './persistent-acp-session.js';
export { Council, getDefaultCouncilConfig } from './council.js';
export { AutoloopRunner } from './autoloop/runner.js';
export { ClaudeAgentDispatcher } from './autoloop/dispatcher.js';
export { Msg as AutoloopMsg, validateMessage as autoloopValidate } from './autoloop/messages.js';
export type { AutoloopEnvelope, AnyAutoloopMessage, AutoloopMessageType, AutoloopRole } from './autoloop/messages.js';
export type {
  AgentDispatcher,
  AutoloopChatResult,
  AutoloopChatStatus,
  AutoloopConfig,
  AutoloopState,
  AutoloopStatus,
  PushPolicy,
} from './autoloop/types.js';
export { parseConsensus, stripConsensusTags, hasConsensusMarker } from './consensus.js';
export { sanitizeCwd, validateRegex, validateName } from './validation.js';
export type { SafeRegex } from './validation.js';
export { type Logger, createConsoleLogger, nullLogger } from './logger.js';
export { CircuitBreaker } from './circuit-breaker.js';
export { InboxManager, type SessionLookup } from './messaging/inbox-compat.js';
export { Messaging, type MessageView, type MemberView } from './messaging/index.js';
export type { ISession } from './types.js';
export * from './types.js';

// ─── Plugin Entry ────────────────────────────────────────────────────────────

/**
 * OpenClaw Plugin SDK interface (minimal typing for what we use). `onUpdate` is
 * the host's callback for partial results while a tool runs (OpenClaw's
 * `AgentToolUpdateCallback`; the MCP entry turns it into progress notifications).
 */
type ToolExecute = (
  toolCallId: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  onUpdate?: ToolUpdate,
) => Promise<unknown>;

interface ToolDefinition {
  name: string;
  label?: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: ToolExecute;
}

interface AgentToolResult {
  content: unknown[];
  details: unknown;
}

interface PluginAPI {
  pluginConfig: Record<string, unknown>;
  logger: { info(...args: unknown[]): void; error(...args: unknown[]): void; warn(...args: unknown[]): void };
  registerTool(def: ToolDefinition): void;
  on(event: string, handler: (event: Record<string, unknown>, ctx?: unknown) => Promise<void>): void;
  registerHttpRoute(def: {
    path: string;
    auth?: string;
    match?: string;
    handler: (...args: unknown[]) => Promise<boolean>;
  }): void;
  registerService(def: { id: string; start: () => void; stop: () => void | Promise<void> }): void;
  /**
   * A host that already runs a SessionManager (`clawo serve`) hands it in: the
   * tools act on its sessions and runs, and no second manager or server starts.
   */
  sessionManager?: SessionManager;
}

function isAgentToolResult(result: unknown): result is AgentToolResult {
  return (
    typeof result === 'object' &&
    result !== null &&
    'content' in result &&
    Array.isArray(result.content) &&
    'details' in result
  );
}

function normalizeToolResult(result: unknown): AgentToolResult {
  if (isAgentToolResult(result)) return result;

  const text = JSON.stringify(result, (_key, value) => (typeof value === 'bigint' ? value.toString() : value), 2);
  return {
    content: [{ type: 'text', text: text ?? 'null' }],
    details: result,
  };
}

/**
 * `acpAgent` on the surfaces that write their agents into a stored run spec
 * (fan-out, council, workflow templates): a preset id only. An inline config can
 * carry an environment, and the spec is written to disk.
 */
/** One acceptance-contract check, as the contract parameters of `workflow_start` and `verify_run` take it. */
const CHECK_ITEM_SCHEMA = {
  type: 'object',
  description:
    "One check. `command` runs argv and gates on the exit code; `http` polls a URL; `screenshot` captures the page at each viewport and stores the PNGs as evidence (it does NOT judge the pixels); `diff_policy` asserts what the run was allowed to touch; `file` asserts a path exists / matches; `metric` reads a number from a command's output and holds it to bounds and, with `minDelta` / `maxRegression`, to the same command run on the run's base commit.",
  properties: {
    type: { type: 'string', enum: ['command', 'http', 'screenshot', 'diff_policy', 'file', 'metric'] },
    required: {
      type: 'boolean',
      description: 'Default true. A failing non-required check is recorded but does not refute the run.',
    },
    cmd: { type: 'string', description: 'command / metric: executable name. No shell string — argv only.' },
    args: { type: 'array', items: { type: 'string' }, description: 'command / metric: arguments.' },
    cwd: { type: 'string', description: 'command / metric: directory, relative to the run cwd.' },
    expectExit: { type: 'number', description: 'command: passing exit code (default 0).' },
    url: { type: 'string', description: 'http / screenshot: target URL.' },
    expectStatus: { type: 'number', description: 'http: expected status (default 200).' },
    viewports: {
      type: 'array',
      description: 'screenshot: [{ width, height, label? }].',
      items: {
        type: 'object',
        properties: {
          width: { type: 'number' },
          height: { type: 'number' },
          label: { type: 'string' },
        },
        required: ['width', 'height'],
      },
    },
    maxFiles: { type: 'number', description: 'diff_policy: cap on changed files.' },
    forbidPaths: {
      type: 'array',
      items: { type: 'string' },
      description: 'diff_policy: paths that must not be touched.',
    },
    requirePaths: {
      type: 'array',
      items: { type: 'string' },
      description: 'diff_policy: at least one change must land under one of these.',
    },
    path: { type: 'string', description: 'file: path relative to the run cwd.' },
    exists: { type: 'boolean', description: 'file: default true; false asserts absence.' },
    matches: { type: 'string', description: 'file: regex the contents must match.' },
    json: {
      type: 'string',
      description: 'metric: dotted path to the value in the output parsed as JSON (`results.score`, `runs.0.ms`).',
    },
    pattern: {
      type: 'string',
      description:
        'metric: RE2 pattern whose first group is the value. Without `json` or `pattern`, the last number printed.',
    },
    direction: {
      type: 'string',
      enum: ['higher', 'lower'],
      description: 'metric: which way is better (default higher).',
    },
    min: { type: 'number', description: 'metric: lowest passing value.' },
    max: { type: 'number', description: 'metric: highest passing value.' },
    minDelta: {
      type: 'number',
      description: "metric: must beat the base commit's value by at least this much, in `direction`.",
    },
    maxRegression: {
      type: 'number',
      description: "metric: may be worse than the base commit's value by at most this much.",
    },
    timeoutMs: { type: 'number', description: 'Per-check wall clock.' },
  },
  required: ['type'],
};

const AUTOLOOP_ENGINES = ENGINE_TYPES.filter((e) => e !== 'acp' && e !== 'a2a');

const ACP_AGENT_ID_SCHEMA = {
  type: 'string',
  description: 'With engine "acp": the id of a bundled ACP agent preset (`clawo engines`), such as kimi-code or dsh.',
};

/** A member's `mode` (`AgentBinding.mode`): its turn runs as a mode, as `session_send` `mode` runs a send. */
const MEMBER_MODE_SCHEMA = {
  type: ['string', 'object'],
  description:
    'This agent\'s turn runs as a mode, as session_send mode runs a message: boost, teamwork, workflow, best-of-n, deep-research, review, goal or swarm; "verb@route" picks the route ("boost@agy"), or the options {verb, route, engines, n, rounds, judges, level, worktree, timeoutMinutes}. It gets at least the mode\'s own time (boost 60 min, teamwork 240, …). Not with command, jsonSchema or objective.',
  properties: {
    verb: { type: 'string' },
    route: { type: 'string' },
    engines: { type: 'array', items: { type: 'string' } },
    n: { type: 'number' },
    rounds: { type: 'number' },
    judges: { type: 'number' },
    level: { type: 'string' },
    worktree: { type: 'boolean' },
    timeoutMinutes: { type: 'number' },
  },
};

/** A member's `command` (`AgentBinding.command`): its turn goes through an engine command. */
const MEMBER_COMMAND_SCHEMA = {
  type: 'string',
  description:
    'This agent\'s turn goes through an engine command of its engine ("/boost", "/teamwork", "/best-of-n", "review" on Codex), as session_send command runs a message: checked against the engine\'s command list first, and given at least the command\'s own time. Not with mode.',
};

/** `a2aAgent` where a stored run spec holds it: a preset id or the agent's URL, never an inline config. */
const A2A_AGENT_ID_SCHEMA = {
  type: 'string',
  description: 'With engine "a2a": the remote A2A agent, a bundled preset id (`clawo engines`) or its URL.',
};

/**
 * `customEngine` on the surfaces that also take a preset id: session_start,
 * session_handoff and council agents all reach `_createSession`, which expands a
 * string through resolveCustomEngine. Autoloop roles validate an inline config
 * and take CUSTOM_ENGINE_SCHEMA itself.
 */

/**
 * OpenClaw plugin object — standard format
 */
/**
 * The plugin's tools bound to `manager`, for a host that runs its own manager
 * and HTTP server (`clawo serve`): its `/tool` route then calls them.
 */
export function toolsFor(manager: SessionManager): Map<string, ToolDefinition> {
  const tools = new Map<string, ToolDefinition>();
  plugin.register({
    pluginConfig: {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    registerTool: (def) => tools.set(def.name, def),
    on: () => {},
    registerHttpRoute: () => {},
    registerService: () => {},
    sessionManager: manager,
  });
  return tools;
}

const plugin = {
  id: 'claw-orchestrator',
  name: 'Claw Orchestrator',
  description:
    'Run Claude Code, Codex, Antigravity, Grok Build, OpenCode, any ACP agent and custom coding CLIs as one unified runtime — persistent sessions, multi-agent council, worktree isolation, multi-model proxy',

  register(api: PluginAPI): void {
    const rawConfig = (api.pluginConfig || {}) as Partial<PluginConfig>;

    // Every tool, as registered, for the embedded server's `/tool` route.
    const tools = new Map<string, ToolDefinition>();
    const registerTool = (definition: ToolDefinition): void => {
      const tool: ToolDefinition = {
        ...definition,
        execute: async (toolCallId, params, signal, onUpdate) =>
          normalizeToolResult(await definition.execute(toolCallId, params, signal, onUpdate)),
      };
      tools.set(definition.name, tool);
      api.registerTool(tool);
    };

    // ─── Lazy Init ────────────────────────────────────────────────────────
    //
    // Neither SessionManager nor EmbeddedServer is created at plugin load
    // time. They are initialised on the first tool invocation and reused
    // thereafter. This keeps memory overhead at zero for users who have the
    // plugin installed but do not actively use Claude Code sessions.

    let manager: SessionManager | null = api.sessionManager ?? null;
    let server: EmbeddedServer | null = null;

    function getManager(): SessionManager {
      if (!manager) {
        api.logger.info('[claw-orchestrator] First use — initialising SessionManager');
        // Pass the host's logger through. Without it SessionManager falls back to
        // createConsoleLogger, whose info/debug write to STDOUT — which silently
        // corrupts the frame stream of any stdio-protocol host (`clawo-mcp` is
        // exactly that, and did carry this bug). PluginAPI's logger has no
        // `debug`, so it folds into `info`, which lands on whatever channel the
        // host chose.
        manager = new SessionManager(rawConfig, {
          debug: (msg: string, ...args: unknown[]) => api.logger.info(msg, ...args),
          info: (msg: string, ...args: unknown[]) => api.logger.info(msg, ...args),
          warn: (msg: string, ...args: unknown[]) => api.logger.warn(msg, ...args),
          error: (msg: string, ...args: unknown[]) => api.logger.error(msg, ...args),
        });
        // When running as a pure MCP server (or any standalone use that
        // doesn't need the HTTP control plane), CLAWO_NO_EMBEDDED_SERVER=1
        // avoids binding port 18796 and pulling in the embedded server's
        // dependencies. The OpenClaw plugin path leaves it enabled so the
        // `clawo` CLI can keep talking to it.
        if (process.env.CLAWO_NO_EMBEDDED_SERVER !== '1') {
          api.logger.info('[claw-orchestrator] Starting embedded HTTP server');
          server = new EmbeddedServer(manager);
          server.setTools(tools as never);
          server.start().catch((err) => api.logger.error('[claw-orchestrator] Embedded server failed to start:', err));
        }
      }
      return manager;
    }

    // ─── Service Lifecycle ────────────────────────────────────────────────

    api.registerService({
      id: 'claw-orchestrator',
      start: () => api.logger.info('[claw-orchestrator] Plugin registered (lazy init — will activate on first use)'),
      // Settles once the server and the sessions have stopped, for a host that waits (`clawo-mcp`).
      stop: async () => {
        const stopping = [server?.stop().catch(() => {}), manager?.shutdown().catch(() => {})];
        server = null;
        manager = null;
        await Promise.all(stopping);
      },
    });

    // ─── Proxy HTTP Route (multi-model support) ───────────────────────────
    //
    // The proxy route handler itself is lightweight (just an HTTP handler
    // function); registering it eagerly is fine. The heavy proxy work only
    // happens when a request actually arrives.

    if (rawConfig.proxy?.enabled !== false) {
      const proxyHandler = createProxyHandler(rawConfig.proxy, {
        anthropicApiKey: process.env.ANTHROPIC_API_KEY,
        openaiApiKey: process.env.OPENAI_API_KEY,
        geminiApiKey: process.env.GEMINI_API_KEY,
        gatewayUrl: process.env.GATEWAY_URL,
        gatewayKey: process.env.GATEWAY_KEY,
      });
      for (const path of ['/v1/claw-orchestrator-proxy', '/v1/claude-code-proxy']) {
        api.registerHttpRoute({
          path,
          auth: 'gateway',
          match: 'prefix',
          handler: proxyHandler as (...args: unknown[]) => Promise<boolean>,
        });
      }
    }

    // ─── Tool: session_start ──────────────────────────────────────────────

    registerTool({
      name: 'session_start',
      description:
        'Start a persistent coding session on any engine; without `engine`, the configured default (Claude Code out of the box). Engines: claude for the Claude Code CLI, codex for the OpenAI Codex CLI, agy for the Google Antigravity CLI, grok for the xAI Grok Build CLI, opencode for the sst/opencode CLI, acp for any Agent Client Protocol agent (Kimi Code, dsh, OpenCode, Claude Code via an ACP adapter), or custom for any user-configured coding agent CLI.',
      parameters: {
        type: 'object',
        properties: SESSION_START_PROPERTIES,
      },
      execute: async (_id, args) => {
        const sanitized = { ...args };
        if (sanitized.cwd) sanitized.cwd = sanitizeCwd(sanitized.cwd as string);
        const info = await getManager().startSession(sanitized as Parameters<SessionManager['startSession']>[0]);
        return { ok: true, ...info };
      },
    });

    // ─── Tool: session_send ───────────────────────────────────────────────

    registerTool({
      name: 'session_send',
      description: 'Send a message to a persistent coding session and get the response',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Session name' },
          message: { type: 'string', description: 'Message to send' },
          effort: {
            type: 'string',
            enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
            description:
              "Effort for this message. claude, codex, codex-app, agy, grok, cursor and opencode pass it to the engine for this turn (claude sets it in place and puts the session effort back after the turn); an acp agent sets its thought level for the turn (the nearest it offers; not passed to an agent with none); a persistent custom engine prefixes the message with `ultrathink` for high and max; an a2a agent is sent it in clawo's session extension, and one without the extension refuses the message. Other engines ignore it.",
          },
          plan: {
            type: 'boolean',
            description:
              "Ask for a plan only, for this turn. claude, codex-app, agy, grok, cursor, opencode and an acp agent with a plan mode run the turn in their plan mode and return to the session mode after it; an a2a agent whose card declares clawo's session extension is sent plan in it. Every other engine gets a plan-only instruction in front of the message, the permission mode unchanged: codex, custom engines, an acp agent with no plan mode, an a2a agent without the extension (on codex and custom engines, start with sandboxMode read-only to enforce it).",
          },
          images: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Images to attach to this message: absolute paths of PNG, JPEG, GIF or WebP files of at most 20 MB, under the session directory, an addDir entry, or the temp directory. Taken by claude, codex, codex-app, grok, opencode and cursor; another engine refuses the message.',
          },
          model: {
            type: 'string',
            description:
              "The model for this message only; the session's own model is unchanged. Refused before the turn on an engine that cannot take a model per send (use session_switch_model there).",
          },
          timeout: {
            type: 'number',
            description:
              "Timeout in ms (default 1800000; a command that starts long work, such as agy's /boost, and a mode default to their own)",
          },
          mode: {
            type: ['string', 'object'],
            description:
              'Run this message as a mode: boost, teamwork, swarm, workflow (ultracode), best-of-n, deep-research, review or goal. "verb@route" picks the route ("boost@agy", "review@clawo"), or give the options {verb, route, engines, n, rounds, judges, level, judge, contract, worktree, timeoutMinutes}. route auto (default) takes the session\'s own engine where it has the mode natively and verified, else the defaults file\'s modes.<verb>.route, else a child session on an engine that has it (boost and teamwork on agy, workflow on Claude Code, deep-research on grok\'s ACP route — not for a session under a spend cap, which would see that run\'s spend only at its end), else clawo\'s own version on the workflow kernel, whose agents run on engines (any engines; given, clawo\'s route is taken). native, clawo, "<engine>[:<model>]" or "acp:<preset>" force one. The result carries mode: the route taken and why, the agents and their spend, a contract\'s verdict, the branch of a worktree run; output is its text (the whole text in mode.textPath past 20,000 characters). Default timeout per verb (boost 60 min, teamwork 240, review 30, …). Refused with plan or command, on a session with executor, swarm or jsonSchema.',
            properties: {
              verb: { type: 'string' },
              route: { type: 'string' },
              engines: { type: 'array', items: { type: 'string' } },
              n: { type: 'number' },
              rounds: { type: 'number' },
              judges: { type: 'number' },
              level: { type: 'string' },
              worktree: { type: 'boolean' },
              timeoutMinutes: { type: 'number' },
            },
          },
          command: {
            type: 'string',
            description:
              'An engine command for this message only ("/boost", "/teamwork", "/best-of-n", "review" on Codex): the message goes through it as through a turnCommand, or, where commands are calls of the engine\'s own (Codex, OpenCode), is its arguments. Checked against the session\'s command list before anything runs; one that needs a person or answers without a turn is refused. The messages waiting for the session wait for the next turn.',
          },
          awaitBackground: {
            type: 'boolean',
            description:
              "Return once the background work this message's turn leaves running (a Claude workflow, a grok /deep-research run on acp:grok) has reported back, with the full text of the turns that report it, instead of with the launch reply. Default: the session's awaitBackground.",
          },
          stream: {
            type: 'boolean',
            description:
              'Also return the text chunks, in the order they arrived, as result.chunks[] (default false). The turn reaches the caller as it runs regardless of this flag: as MCP progress notifications when the call carries a progressToken, as partial results on a host that takes them.',
          },
        },
        required: ['name', 'message'],
      },
      execute: async (_id, args, _signal, onUpdate) => {
        const wantChunks = args.stream as boolean | undefined;
        const chunks: string[] = [];

        const result = await getManager().sendMessage(args.name as string, args.message as string, {
          effort: args.effort as EffortLevel | undefined,
          plan: args.plan as boolean | undefined,
          images: args.images as string[] | undefined,
          model: args.model as string | undefined,
          timeout: args.timeout as number | undefined,
          ...(args.mode !== undefined ? { mode: args.mode as ModeSpec } : {}),
          ...(args.command !== undefined ? { command: args.command as string } : {}),
          ...(args.awaitBackground !== undefined ? { awaitBackground: args.awaitBackground as boolean } : {}),
          onChunk: wantChunks
            ? (chunk: string) => {
                chunks.push(chunk);
              }
            : undefined,
          // The turn as it runs, to a host that takes partial results.
          onEvent: onUpdate ? partialResults(onUpdate) : undefined,
        });
        return {
          // A turn that failed (an error result, or an engine that exited mid-turn)
          // comes back with `error` set; `ok` says the same, so a caller that reads
          // only `ok` does not take an unfinished turn for a reply.
          ok: !result.error,
          ...result,
          ...(wantChunks ? { chunks } : {}),
        };
      },
    });

    // ─── Tool: session_handoff ────────────────────────────────────────────

    registerTool({
      name: 'session_handoff',
      description:
        "Continue a session's conversation on another engine (or another model). Starts a new session on the target engine in the same working directory and carries the conversation into it as text, so the new agent picks up where the old one left off. The source session keeps running untouched — stop it yourself if you are done with it. Pass `message` to send the next instruction immediately; otherwise the history travels with whatever you send next via session_send.",
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'The session to hand off from' },
          engine: {
            type: 'string',
            enum: ENGINE_TYPES,
            description: 'Engine for the new session. May be the same engine with a different model.',
          },
          model: { type: 'string', description: 'Model for the new session (default: the engine default)' },
          newName: { type: 'string', description: 'Name for the new session (default: `<name>-<engine>`)' },
          message: {
            type: 'string',
            description: 'Send this as the first message now and return the reply (default: wait for session_send)',
          },
          maxChars: {
            type: 'number',
            description:
              'Upper bound on the carried history, in characters (default 240000, minimum 4000). When the conversation is longer, the opening request and the newest turns are kept and the turns between them are left out.',
          },
          customEngine: CUSTOM_ENGINE_OR_PRESET_SCHEMA,
          acpAgent: ACP_AGENT_SCHEMA,
          a2aAgent: A2A_AGENT_SCHEMA,
        },
        required: ['name', 'engine'],
      },
      execute: async (_id, args) => {
        const result = await getManager().handoffSession(args.name as string, {
          engine: args.engine as EngineType,
          model: args.model as string | undefined,
          newName: args.newName as string | undefined,
          message: args.message as string | undefined,
          maxChars: args.maxChars as number | undefined,
          customEngine: args.customEngine as Parameters<SessionManager['handoffSession']>[1]['customEngine'],
          acpAgent: args.acpAgent as Parameters<SessionManager['handoffSession']>[1]['acpAgent'],
          a2aAgent: args.a2aAgent as Parameters<SessionManager['handoffSession']>[1]['a2aAgent'],
        });
        return { ok: true, ...result };
      },
    });

    // ─── Tool: session_stop ───────────────────────────────────────────────

    registerTool({
      name: 'session_stop',
      description:
        'Stop a persistent coding session and remove it from the resume registry, so a later session_start under the same name begins a new conversation',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Session name' } },
        required: ['name'],
      },
      execute: async (_id, args) => {
        await getManager().stopSession(args.name as string);
        return { ok: true };
      },
    });

    // ─── Tool: session_list ───────────────────────────────────────────────

    registerTool({
      name: 'session_list',
      description:
        'List the active coding sessions, and the persisted ones that a session_start under the same name resumes',
      parameters: { type: 'object', properties: {} },
      execute: async (_id) => {
        const m = getManager();
        return { ok: true, sessions: m.listSessions(), persisted: m.listPersistedSessions() };
      },
    });

    // ─── Tool: sessions_overview ──────────────────────────────────────────

    registerTool({
      name: 'sessions_overview',
      description:
        'Get an aggregate overview of all active coding sessions — readiness, busy/paused state, cost, context usage, and last activity for each. Use this for a dashboard view across all sessions. For single-session detail, use coding_session_status instead.',
      parameters: { type: 'object', properties: {} },
      execute: async (_id) => {
        if (!manager)
          return {
            ok: true,
            version: 'unknown',
            sessions: 0,
            sessionNames: [],
            uptime: process.uptime(),
            details: [],
          };
        return manager.health();
      },
    });

    // ─── Tool: coding_session_status ──────────────────────────────────────

    registerTool({
      name: 'coding_session_status',
      description:
        'Get detailed status of a coding session: context %, tokens, cost and spend cap, turns, tool calls, retries, start time and last activity; the context breakdown when the engine gives one, and the last turns the engine started itself (engineTurns)',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Session name' } },
        required: ['name'],
      },
      execute: async (_id, args) => {
        const status = await getManager().getStatusDetailed(args.name as string);
        return { ok: true, ...status };
      },
    });

    // ─── Tool: session_grep ───────────────────────────────────────────────

    registerTool({
      name: 'session_grep',
      description:
        "Search the session's in-memory event history (its 100 most recent events) for a regex pattern, case-insensitive",
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Session name' },
          pattern: { type: 'string', description: 'Regex pattern to search' },
          limit: { type: 'number', description: 'Max results (default 50)' },
        },
        required: ['name', 'pattern'],
      },
      execute: async (_id, args) => {
        validateRegex(args.pattern as string);
        const matches = await getManager().grepSession(
          args.name as string,
          args.pattern as string,
          args.limit as number | undefined,
        );
        return { ok: true, count: matches.length, matches };
      },
    });

    // ─── Tool: session_compact ────────────────────────────────────────────

    registerTool({
      name: 'session_compact',
      description:
        "Compact a session to reclaim context window space, after any message in flight. Returns when the compaction is done, with the token counts before and after where the engine reports them. On an engine that cannot compact, a turn summarizes the conversation and the next send starts a fresh conversation seeded with the summary (trigger 'fallback').",
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Session name' },
          summary: { type: 'string', description: 'Optional summary for compaction' },
        },
        required: ['name'],
      },
      execute: async (_id, args) => {
        const outcome = await getManager().compactSession(args.name as string, args.summary as string | undefined);
        return { ...outcome };
      },
    });

    // ─── Tool: coding_agents_list ─────────────────────────────────────────

    registerTool({
      name: 'coding_agents_list',
      description: 'List agent definitions from .claude/agents/',
      parameters: {
        type: 'object',
        properties: { cwd: { type: 'string', description: 'Project directory' } },
      },
      execute: async (_id, args) => {
        const agents = getManager().listAgents(sanitizeCwd(args.cwd as string | undefined));
        return { ok: true, agents };
      },
    });

    // ─── Tool: team_list ──────────────────────────────────────────────────

    registerTool({
      name: 'team_list',
      description:
        "List the other active sessions as this session's teammates, with engine, idle/busy/paused state and turn count. Works on every engine; enableAgentTeams is not required. Sessions that a council, autoloop or workflow run started belong to that run and are not listed.",
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Session name' } },
        required: ['name'],
      },
      execute: async (_id, args) => {
        const response = await getManager().teamList(args.name as string);
        return { ok: true, response };
      },
    });

    // ─── Tool: team_send ──────────────────────────────────────────────────

    registerTool({
      name: 'team_send',
      description:
        'Send a message from a session to another member of the standing forum, as session_send_to does, with the summary "team message from <name>".',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Session name' },
          teammate: { type: 'string', description: 'Teammate name' },
          message: { type: 'string', description: 'Message to send' },
        },
        required: ['name', 'teammate', 'message'],
      },
      execute: async (_id, args) => {
        const result = await getManager().teamSend(
          args.name as string,
          args.teammate as string,
          args.message as string,
        );
        return { ok: true, ...result };
      },
    });

    // ─── Tools: msg_send, msg_inbox, msg_who — as the agent that runs this server ─

    for (const tool of MSG_TOOLS) {
      registerTool({
        name: tool.name,
        description: `${tool.description} Acts as the agent that runs this MCP server: an interactive Claude Code, Codex or Antigravity agent in a tmux pane, or the clawo session whose engine started it. From an orchestrator, use session_send_to.`,
        parameters: tool.inputSchema as never,
        execute: async (_id, args) => {
          const { resolveCaller } = await import('./messaging/cli.js');
          const caller = await resolveCaller();
          if (!caller) {
            throw new Error(
              `${tool.name} acts as the agent running clawo's MCP server, and none was found (an interactive agent in a tmux pane, or a clawo session); from an orchestrator, use session_send_to`,
            );
          }
          // msg_inbox is the caller's pull: what waits for it is handed over here.
          const waiting = tool.name === 'msg_inbox' ? await caller.takeWaiting() : '';
          const extra = waiting ? { waitingForYou: waiting } : {};
          const list = (v: unknown): string[] =>
            Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(/[\s,]+/).filter(Boolean) : [];
          if (tool.name === 'msg_send') {
            const r = await caller.send({
              to: list(args.to),
              text: String(args.text ?? ''),
              ...(typeof args.summary === 'string' ? { summary: args.summary } : {}),
              ...(args.re !== undefined ? { re: list(args.re) } : {}),
            });
            return { ok: true, you: caller.name, ...r, ...extra };
          }
          if (tool.name === 'msg_inbox') {
            if (typeof args.id === 'string' && args.id)
              return { ok: true, message: await caller.read(args.id), ...extra };
            return { ok: true, you: caller.name, messages: await caller.inbox(args.all === true), ...extra };
          }
          return { ok: true, you: caller.name, members: await caller.who(), ...extra };
        },
      });
    }

    // ─── Tool: session_update_tools ───────────────────────────────────────

    registerTool({
      name: 'session_update_tools',
      description:
        'Update allowedTools or disallowedTools for a running session. Restarts the session process with --resume to apply the new tool constraints while preserving conversation history. Rejects if the session is currently busy. Without merge:true both lists are replaced, so a list you omit is cleared.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Session name' },
          allowedTools: {
            type: 'array',
            items: { type: 'string' },
            description: 'New allowedTools list (replaces existing, or merges if merge:true)',
          },
          disallowedTools: {
            type: 'array',
            items: { type: 'string' },
            description: 'New disallowedTools list (replaces existing, or merges if merge:true)',
          },
          removeTools: {
            type: 'array',
            items: { type: 'string' },
            description: 'Tools to remove from allowedTools/disallowedTools (applied after merge)',
          },
          merge: { type: 'boolean', description: 'Merge with existing lists instead of replacing (default false)' },
        },
        required: ['name'],
      },
      execute: async (_id, args) => {
        const info = await getManager().updateTools(args.name as string, {
          allowedTools: args.allowedTools as string[] | undefined,
          disallowedTools: args.disallowedTools as string[] | undefined,
          removeTools: args.removeTools as string[] | undefined,
          merge: args.merge as boolean | undefined,
        });
        return { ok: true, restarted: true, ...info };
      },
    });

    // ─── Tool: session_switch_model ───────────────────────────────────────

    registerTool({
      name: 'session_switch_model',
      description:
        'Switch the model for a running session immediately, keeping the conversation. In place where the engine can (live: true); otherwise the session process restarts with --resume so the new model takes effect on the next message (live: false).',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Session name' },
          model: { type: 'string', description: 'New model (opus, sonnet, haiku, gpt-5.5, agy-pro, etc.)' },
        },
        required: ['name', 'model'],
      },
      execute: async (_id, args) => {
        const info = await getManager().switchModel(args.name as string, args.model as string);
        return { ok: true, restarted: !info.live, ...info };
      },
    });

    // ─── Tool: session_command ────────────────────────────────────────────

    registerTool({
      name: 'session_command',
      description:
        "List or run a session's engine commands — slash commands, skills, custom commands and engine RPCs (review, init, boost, …). `list` returns each command with whether it starts an agent turn; `run` runs one and returns its reply. A command that starts a turn waits for the message in flight; one that needs a person is refused. Fails on an engine whose sessions take no commands.",
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Session name' },
          action: { type: 'string', enum: ['list', 'run'], description: 'list the commands, or run one' },
          command: { type: 'string', description: "`run`: the command, with or without its '/', e.g. review" },
          args: { type: 'string', description: '`run`: its arguments, as one string' },
          timeout: {
            type: 'number',
            description:
              "`run`: timeout in ms (default: the command's own; else 1800000 for a command that runs a turn, and the engine's shorter default for one that does not)",
          },
        },
        required: ['name', 'action'],
      },
      execute: async (_id, args) => {
        const m = getManager();
        if (args.action === 'list') return { ok: true, commands: await m.listSessionCommands(args.name as string) };
        if (args.action !== 'run') throw new Error("action is 'list' or 'run'");
        if (typeof args.command !== 'string' || !args.command.trim()) throw new Error('`run` needs a command');
        const outcome = await m.runSessionCommand(args.name as string, args.command, args.args as string | undefined, {
          timeout: args.timeout as number | undefined,
        });
        return { ...outcome };
      },
    });

    // ─── Tool: engine_quota ───────────────────────────────────────────────

    registerTool({
      name: 'engine_quota',
      description:
        "Read how much of an engine account's usage quota is left — each usage window with its used or remaining percentage and reset time. For one engine, for the engine of a session, or for every engine clawo can read a quota for. Read it before batch work on a subscription engine.",
      parameters: {
        type: 'object',
        properties: {
          engine: {
            type: 'string',
            enum: ENGINE_TYPES,
            description: 'The engine (default: every engine with a reader)',
          },
          name: { type: 'string', description: 'A session: the quota of the account it runs under' },
        },
      },
      execute: async (_id, args) => {
        const m = getManager();
        if (typeof args.name === 'string' && args.name) {
          const quota = await m.sessionQuota(args.name);
          return {
            ok: true,
            quotas: quota ? [quota] : [],
            unavailable: quota ? [] : [{ engine: m.getStatus(args.name).engine, reason: 'nothing to read now' }],
          };
        }
        return { ok: true, ...(await m.engineQuota(args.engine as EngineType | undefined)) };
      },
    });

    // ─── Tool: engine_capabilities ────────────────────────────────────────

    registerTool({
      name: 'engine_capabilities',
      description:
        "What each engine can do and how: engine commands (text/rpc), quota, side questions, rewinds, compaction, structured output and plan per send (native, or clawo's fallback built from what every engine has), per-send model, live model and effort switches, images, native goal, mid-turn steering, resume and fork, read-only enforcement, where each mode runs, and how an agent delegates (delegationChannels: its MCP tools, its shell, reply blocks). For one engine, every engine, or a live session. Read from the engine wrappers themselves.",
      parameters: {
        type: 'object',
        properties: {
          engine: { type: 'string', enum: ENGINE_TYPES, description: 'The engine (default: every engine)' },
          name: { type: 'string', description: 'A session: what its live session can do' },
        },
      },
      execute: async (_id, args) => {
        const engines = await getManager().engineCapabilities({
          ...(typeof args.engine === 'string' ? { engine: args.engine as EngineType } : {}),
          ...(typeof args.name === 'string' && args.name ? { name: args.name } : {}),
        });
        return { ok: true, engines };
      },
    });

    // ─── Tool: session_aside ──────────────────────────────────────────────

    registerTool({
      name: 'session_aside',
      description:
        "Ask a session a side question: answered from its conversation's context without adding to the conversation. On an engine with no side questions of its own, a throwaway read-only session of the same engine and model answers it from the conversation record, and is stopped after.",
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Session name' },
          question: { type: 'string', description: 'The question' },
          timeout: { type: 'number', description: 'Timeout in ms (default 300000)' },
        },
        required: ['name', 'question'],
      },
      execute: async (_id, args) => {
        const answer = await getManager().askAside(args.name as string, args.question as string, {
          timeout: args.timeout as number | undefined,
        });
        return { ok: true, ...answer };
      },
    });

    // ─── Tool: session_rewind ─────────────────────────────────────────────

    registerTool({
      name: 'session_rewind',
      description:
        "Rewind a session's conversation: drop its last N turns, or go back to a message, after any message in flight. `files: true` also restores the files those turns changed, where the engine can. On codex-app it is thread/revert (as codex_rollback): the conversation only. Fails on an engine that cannot rewind.",
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Session name' },
          turns: { type: 'number', minimum: 1, description: 'Turns to drop from the end' },
          messageId: { type: 'string', description: "The engine's id of the message to go back to (instead of turns)" },
          files: { type: 'boolean', description: 'Restore the files the dropped turns changed, too' },
        },
        required: ['name'],
      },
      execute: async (_id, args) => {
        const outcome = await getManager().rewindSession(args.name as string, {
          turns: args.turns as number | undefined,
          messageId: args.messageId as string | undefined,
          files: args.files as boolean | undefined,
        });
        return { ...outcome };
      },
    });

    // ─── Tool: project_purge (CLI 2.1.126) ────────────────────────────────

    registerTool({
      name: 'project_purge',
      description:
        'Delete Claude Code project state (transcripts, tasks, file history, config entry) via `claude project purge`. Defaults to dry-run for safety — pass dry_run=false to actually delete. Use all=true to purge every project.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description:
              "Project path to purge (resolved to absolute). Ignored when all=true. Defaults to the orchestrator process's working directory.",
          },
          all: {
            type: 'boolean',
            description: 'Purge state for every project. Mutually exclusive with path.',
          },
          dry_run: {
            type: 'boolean',
            description: 'List what would be deleted without deleting. Defaults to true for safety.',
          },
        },
      },
      execute: async (_id, args) => {
        const result = await getManager().purgeProject({
          path: args.path as string | undefined,
          all: args.all as boolean | undefined,
          dryRun: args.dry_run as boolean | undefined,
        });
        return { ok: true, ...result };
      },
    });

    // ─── Tool: plugin_details (CLI 2.1.139) ─────────────────────────────

    registerTool({
      name: 'plugin_details',
      description:
        "Show a plugin's component inventory (commands, hooks, MCP servers, agents, skills) plus the per-session token cost of loading it. Wraps `claude plugin details <name>` (CLI 2.1.139+).",
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Plugin name (e.g. "superpowers" or "superpowers@claude-plugins-official").',
          },
        },
        required: ['name'],
      },
      execute: async (_id, args) => {
        const result = await getManager().pluginDetails(args.name as string);
        return { ok: true, ...result };
      },
    });

    // ─── Tools: claude_goal_* (CLI 2.1.139 /goal slash commands) ────────
    //
    // Wraps Claude Code's /goal command, which keeps Claude working across
    // turns until a stated completion condition is met. The CLI runs a
    // small evaluator (Haiku) after each turn to check the condition.
    // These tools just pre-format the slash text and send it via the
    // normal session channel — there is no separate goal-state event to
    // intercept (unlike Codex). Engine must be "claude".

    registerTool({
      name: 'claude_goal_set',
      description:
        'Set a goal condition on a claude session. Claude Code keeps working across turns until the condition is met, evaluating after each turn via Haiku. Sends `/goal <objective>`. Requires engine: "claude".',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Session name (must be a claude session).' },
          objective: {
            type: 'string',
            description: 'The completion condition. Claude pursues this until satisfied, cleared, or session ends.',
          },
          timeout: { type: 'number', description: 'Timeout in ms for the resulting turn (default 1800000).' },
        },
        required: ['name', 'objective'],
      },
      execute: async (_id, args) => {
        return await getManager().claudeGoalSet(
          args.name as string,
          args.objective as string,
          args.timeout as number | undefined,
        );
      },
    });

    registerTool({
      name: 'claude_goal_clear',
      description: 'Clear the active goal on a claude session. Sends `/goal clear`. Requires engine: "claude".',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Session name.' },
          timeout: { type: 'number', description: 'Timeout in ms (default 1800000).' },
        },
        required: ['name'],
      },
      execute: async (_id, args) => {
        return await getManager().claudeGoalClear(args.name as string, args.timeout as number | undefined);
      },
    });

    registerTool({
      name: 'claude_goal_status',
      description:
        'Query the active goal on a claude session (objective, elapsed, turns, tokens). Sends bare `/goal` and returns the assistant reply. Requires engine: "claude".',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Session name.' },
          timeout: { type: 'number', description: 'Timeout in ms (default 1800000).' },
        },
        required: ['name'],
      },
      execute: async (_id, args) => {
        return await getManager().claudeGoalStatus(args.name as string, args.timeout as number | undefined);
      },
    });

    // ─── Tool: codex_resume (Codex 0.119+) ──────────────────────────────

    registerTool({
      name: 'codex_resume',
      description:
        'Resume a previously recorded Codex thread by UUID/name, or pick the most recent with last=true. Spawns `codex exec resume` with --json so the output is parsed into structured fields. Independent of session manager state — useful for cross-process continuity.',
      parameters: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: 'Codex thread UUID or name. Mutually exclusive with last.' },
          last: { type: 'boolean', description: 'Resume the most recent recorded Codex session.' },
          message: { type: 'string', description: 'Prompt to send after resuming.' },
          cwd: { type: 'string', description: 'Working directory to run codex in.' },
          model: { type: 'string', description: 'Override model (e.g. gpt-5.5).' },
          timeout: { type: 'number', description: 'Timeout in ms (default 1800000).' },
        },
        required: ['message'],
      },
      execute: async (_id, args) => {
        return await getManager().codexResume({
          sessionId: args.session_id as string | undefined,
          last: args.last as boolean | undefined,
          message: args.message as string,
          cwd: args.cwd as string | undefined,
          model: args.model as string | undefined,
          timeout: args.timeout as number | undefined,
        });
      },
    });

    // ─── Tool: codex_review ─────────────────────────────────────────────

    registerTool({
      name: 'codex_review',
      description:
        "Run a non-interactive Codex code review (`codex exec review --json`). Pick at most one diff scope — uncommitted (working-tree changes), base (vs branch), or commit (vs SHA); passing two is an error. Returns the review text (the final message), the thread id and the review's token usage, which also reaches the run ledger.",
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Custom review instructions (optional).' },
          cwd: { type: 'string', description: 'Repository to review. Defaults to current cwd.' },
          uncommitted: {
            type: 'boolean',
            description: 'Review staged + unstaged + untracked changes. Mutually exclusive with base/commit.',
          },
          base: {
            type: 'string',
            description: 'Review changes against this base branch. Mutually exclusive with uncommitted/commit.',
          },
          commit: {
            type: 'string',
            description: 'Review changes introduced by this commit SHA. Mutually exclusive with uncommitted/base.',
          },
          title: { type: 'string', description: 'Optional commit title shown in the review summary.' },
          model: { type: 'string', description: 'Override model.' },
          timeout: { type: 'number', description: 'Timeout in ms (default 600000).' },
        },
      },
      execute: async (_id, args) => {
        return await getManager().codexReview({
          prompt: args.prompt as string | undefined,
          cwd: args.cwd as string | undefined,
          uncommitted: args.uncommitted as boolean | undefined,
          base: args.base as string | undefined,
          commit: args.commit as string | undefined,
          title: args.title as string | undefined,
          model: args.model as string | undefined,
          timeout: args.timeout as number | undefined,
        });
      },
    });

    // ─── Tools: codex_goal_* (codex-app thread/goal/* RPCs) ─────────────
    //
    // Thin wrappers over the app-server's typed goal RPCs, scoped to sessions
    // started with engine: "codex-app". Calls against any other engine surface
    // a clear error rather than silently no-op'ing.

    const GOAL_SHAPE =
      'Returns { ok, goal } where goal is { objective, status: "active"|"paused"|"blocked"|"usageLimited"|"budgetLimited"|"complete", tokenBudget, tokensUsed, timeUsedSeconds, ... } or null.';

    registerTool({
      name: 'codex_goal_set',
      description: `Set a long-horizon objective on a codex-app session (thread/goal/set). Codex then works turn after turn on its own until the goal leaves "active". Requires engine: "codex-app". ${GOAL_SHAPE}`,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Session name (must be a codex-app session).' },
          objective: {
            type: 'string',
            description: 'The objective text. Codex will pursue this across turns until achieved, paused, or cleared.',
          },
          tokenBudget: {
            type: 'number',
            description: 'Optional token budget; the goal stops as "budgetLimited" once it is spent.',
          },
        },
        required: ['name', 'objective'],
      },
      execute: async (_id, args) => {
        return await getManager().codexGoal(args.name as string, {
          action: 'set',
          objective: args.objective as string,
          tokenBudget: args.tokenBudget as number | undefined,
        });
      },
    });

    for (const [action, description] of [
      ['get', 'Read the goal of a codex-app session from the app-server (thread/goal/get). Sends no turn.'],
      ['pause', 'Pause goal pursuit on a codex-app session (thread/goal/set status "paused").'],
      ['resume', 'Resume a paused or stopped goal on a codex-app session (thread/goal/set status "active").'],
      ['clear', 'Remove the goal from a codex-app session (thread/goal/clear).'],
    ] as const) {
      registerTool({
        name: `codex_goal_${action}`,
        description: `${description} ${GOAL_SHAPE}`,
        parameters: {
          type: 'object',
          properties: { name: { type: 'string', description: 'Session name (must be a codex-app session).' } },
          required: ['name'],
        },
        execute: async (_id, args) => {
          return await getManager().codexGoal(args.name as string, { action });
        },
      });
    }

    // ─── Codex app-server v2 RPC tools (codex-app engine, Codex 0.137) ────

    registerTool({
      name: 'codex_interrupt',
      description: 'Cancel the in-flight turn on a codex-app session (`turn/interrupt`).',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Session name.' } },
        required: ['name'],
      },
      execute: async (_id, args) => getManager().codexInterrupt(args.name as string),
    });

    registerTool({
      name: 'codex_steer',
      description:
        'Add input to the in-flight turn on a codex-app session without restarting it (`turn/steer`). Falls back to a normal turn when idle.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Session name.' },
          message: { type: 'string', description: 'Text to steer the turn with.' },
        },
        required: ['name', 'message'],
      },
      execute: async (_id, args) => getManager().codexSteer(args.name as string, args.message as string),
    });

    registerTool({
      name: 'codex_fork',
      description: 'Branch a codex-app thread into a new one (`thread/fork`); returns the forked thread id.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Session name.' } },
        required: ['name'],
      },
      execute: async (_id, args) => getManager().codexForkThread(args.name as string),
    });

    registerTool({
      name: 'codex_rollback',
      description:
        'Drop the last N turns from a codex-app thread (`thread/turns/list` + `thread/revert`). Changes the conversation history only, not files.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Session name.' },
          numTurns: { type: 'number', minimum: 1, description: 'Number of turns to roll back (>=1).' },
        },
        required: ['name', 'numTurns'],
      },
      execute: async (_id, args) => getManager().codexRollback(args.name as string, args.numTurns as number),
    });

    registerTool({
      name: 'codex_models',
      description: 'List models available to a codex-app session (`model/list`), incl. supported reasoning efforts.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Session name.' } },
        required: ['name'],
      },
      execute: async (_id, args) => getManager().codexModels(args.name as string),
    });

    registerTool({
      name: 'codex_thread_list',
      description: 'List Codex threads visible to a codex-app session (`thread/list`), with optional filters.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Session name.' },
          searchTerm: { type: 'string', description: 'Filter threads by text.' },
          cwd: { type: 'string', description: 'Filter to threads under this directory.' },
          archived: { type: 'boolean', description: 'Include archived threads.' },
          cursor: { type: 'string', description: 'Pagination cursor (from a prior nextCursor).' },
          limit: { type: 'number', description: 'Max threads to return.' },
        },
        required: ['name'],
      },
      execute: async (_id, args) =>
        getManager().codexThreads(args.name as string, {
          searchTerm: args.searchTerm as string | undefined,
          cwd: args.cwd ? sanitizeCwd(args.cwd as string) : undefined,
          archived: args.archived as boolean | undefined,
          cursor: args.cursor as string | undefined,
          limit: args.limit as number | undefined,
        }),
    });

    // ─── Tool: claude_agents_list (Claude CLI 2.1.x, claude engine) ───────

    registerTool({
      name: 'claude_agents_list',
      description:
        'List Claude Code background agent sessions via `claude agents --json` (state/model/title/progress). One-shot, not tied to a managed session.',
      parameters: {
        type: 'object',
        properties: {
          all: { type: 'boolean', description: 'Include completed sessions (`--all`).' },
          cwd: { type: 'string', description: 'Scope to sessions started under this directory (`--cwd`).' },
        },
      },
      execute: async (_id, args) =>
        getManager().claudeAgentsList({ all: args.all as boolean | undefined, cwd: args.cwd as string | undefined }),
    });

    // ─── Fan-out tools (parallel multi-engine task, no consensus) ─────────

    registerTool({
      name: 'fanout_start',
      description:
        "Run one task across N engine/model agents IN PARALLEL and collect their answers (optional synthesis): the way to have Claude Code, Codex, Antigravity and others review, analyse or compare the same thing at once. Each agent can have its own engine, model (the engine's own id, e.g. gpt-6.2-astra, gemini-4-neon-high), effort, cwd and sandboxMode, and run its turn as a mode or through an engine command (mode, command). No rounds, votes, or worktrees — use council for isolated parallel edits; agents that can write and share a directory take turns (workspaceLock), read-only ones run at once. Runs in background; poll with fanout_status, whose results name each answer's file (outputFile) for reading long reports whole.",
      parameters: {
        type: 'object',
        properties: {
          task: {
            type: 'string',
            description:
              'The shared task sent to every agent, after persona role instructions when supplied; a non-empty per-agent prompt replaces it.',
          },
          projectDir: {
            type: 'string',
            description: 'Working directory the agents run in, unless an agent names its own cwd.',
          },
          agents: {
            type: 'array',
            maxItems: 64,
            description:
              "Agent specs: { name, engine?, model?, effort?, prompt?, persona?, cwd?, baseUrl?, permissionMode?, sandboxMode?, customEngine?, acpAgent?, a2aAgent?, mode?, command? }. cwd gives an agent its own working directory (absolute, or relative to projectDir); agents that all write code need one each, or they edit the same files. permissionMode uses each engine's own permission handling as in session_start; workers that must not write should set sandboxMode to read-only. sandboxMode uses the same values and per-engine behavior as session_start. mode runs an agent's turn as a mode (boost, best-of-n, review, …) and command through an engine command, as session_send does.",
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', minLength: 1, description: 'Unique label (forms the session name).' },
                engine: {
                  type: 'string',
                  enum: ENGINE_TYPES,
                },
                model: {
                  type: 'string',
                  description:
                    "The engine's own model id (claude-fable-5-2, gpt-6.2-astra, gemini-4-neon-high, …) or a clawo alias; passed to the engine as given, and an id the engine does not know fails that agent's turn with the engine's error.",
                },
                effort: { type: 'string', enum: EFFORT_LEVELS },
                prompt: {
                  type: 'string',
                  description: 'Complete per-agent prompt that replaces the shared task when non-empty.',
                },
                persona: {
                  type: 'string',
                  description:
                    'Per-agent role instructions prepended to the shared task when no non-empty prompt is supplied.',
                },
                cwd: {
                  type: 'string',
                  description:
                    "This agent's own working directory, absolute or relative to projectDir. Defaults to projectDir.",
                },
                objective: {
                  type: 'string',
                  description:
                    'Run this agent as a goal (a /goal on engine claude or codex, which must be set) instead of one turn: it works until the objective is met, out of budget, or blocked, with stalls and capacity errors resumed. Not with synthesize.',
                },
                tokenBudget: { type: 'number', description: 'Goal agents: tokens the goal may spend.' },
                timeoutMs: {
                  type: 'number',
                  description: "Goal agents: how long the goal may run. Default: the kernel's node timeout (30 min).",
                },
                stallMs: {
                  type: 'number',
                  description: 'Goal agents: an active goal with no turn and no news for this long is resumed.',
                },
                capacityRetry: {
                  type: 'object',
                  description: 'Goal agents: resume attempts after usage limits, overload or stalls.',
                  properties: { max: { type: 'number' }, backoffMs: { type: 'number' } },
                  required: ['max'],
                },
                baseUrl: { type: 'string' },
                permissionMode: {
                  type: 'string',
                  enum: ['acceptEdits', 'bypassPermissions', 'default', 'manual', 'dontAsk', 'plan', 'auto'],
                  description:
                    "Per-agent permission mode (same values as session_start). Passed through to that engine's own permission handling; see session_start for per-engine mapping.",
                },
                sandboxMode: {
                  type: 'string',
                  enum: ['read-only', 'workspace-write', 'danger-full-access'],
                  description:
                    'Same values and per-engine behavior as session_start. Use read-only for workers that must not write.',
                },
                acpAgent: ACP_AGENT_ID_SCHEMA,
                fallbackEngines: {
                  type: 'array',
                  items: { type: 'string' },
                  description:
                    'Engines the agent goes on on when its turn, or its goal, hits a usage limit, as session_start fallbackEngines.',
                },
                a2aAgent: A2A_AGENT_ID_SCHEMA,
                mode: MEMBER_MODE_SCHEMA,
                command: {
                  ...MEMBER_COMMAND_SCHEMA,
                  description: `${MEMBER_COMMAND_SCHEMA.description} A goal agent (objective) takes it on each of clawo's goal turns, not on Claude Code or Codex.`,
                },
              },
              required: ['name'],
            },
          },
          synthesize: {
            type: 'boolean',
            description: 'Run a final synthesis pass over the successful results (>=2 needed).',
          },
          forum: {
            type: ['boolean', 'object'],
            description:
              "A forum the agents share while they work: each posts findings (WIN/FAIL/ASK @name) and reads the others' — through the clawo forum command, or, in a read-only session, as blocks in its reply. true, or a forum config ({ push, digestMs, score }); see workflow.md.",
          },
          synthesisModel: { type: 'string', description: 'Model for the synthesis pass.' },
          synthesisEngine: {
            type: 'string',
            enum: ENGINE_TYPES,
            description: 'Engine for the synthesis pass (default claude).',
          },
          synthesisAcpAgent: {
            ...ACP_AGENT_ID_SCHEMA,
            description: 'With synthesisEngine "acp": the ACP agent preset the synthesis pass starts.',
          },
          synthesisA2aAgent: {
            ...A2A_AGENT_ID_SCHEMA,
            description:
              'With synthesisEngine "a2a": the A2A agent (a preset id or its URL) the synthesis pass talks to.',
          },
          agentTimeoutMs: {
            type: 'number',
            description:
              'Per-agent timeout in ms (default 1800000, 30 min). A turn that outlives it ends with timedOut: true and the text it had written so far.',
          },
          maxTurnsPerAgent: { type: 'number', description: 'Max agent loop turns (default 30).' },
          maxBudgetUsd: { type: 'number', description: 'Per-agent spend cap (USD).' },
          workspaceLock: {
            type: 'string',
            enum: ['serialize', 'off'],
            description:
              "serialize (default): agents that can write and share a workspace (one git work tree, or one directory outside git) take turns, so they never edit the same files at once; read-only agents (sandboxMode read-only) and agents each in a directory of their own run in parallel. off: writable agents in one workspace run in parallel too, and may overwrite each other's edits.",
          },
        },
        required: ['task', 'projectDir', 'agents'],
      },
      execute: async (_id, args) => {
        const session = await getManager().fanoutStart({
          task: args.task as string,
          projectDir: sanitizeCwd(args.projectDir as string)!,
          agents: args.agents as FanoutConfig['agents'],
          synthesize: args.synthesize as boolean | undefined,
          synthesisModel: args.synthesisModel as string | undefined,
          synthesisEngine: args.synthesisEngine as FanoutConfig['synthesisEngine'],
          synthesisAcpAgent: args.synthesisAcpAgent as string | undefined,
          synthesisA2aAgent: args.synthesisA2aAgent as string | undefined,
          agentTimeoutMs: args.agentTimeoutMs as number | undefined,
          maxTurnsPerAgent: args.maxTurnsPerAgent as number | undefined,
          maxBudgetUsd: args.maxBudgetUsd as number | undefined,
          ...(args.forum ? { forum: args.forum as FanoutConfig['forum'] } : {}),
          ...(args.workspaceLock ? { workspaceLock: args.workspaceLock as FanoutConfig['workspaceLock'] } : {}),
        });
        return { ok: true, ...session, note: 'Fan-out running in background. Poll with fanout_status.' };
      },
    });

    registerTool({
      name: 'fanout_status',
      description:
        'Poll a running or finished fan-out by id; returns per-agent results and any synthesis. Each result names outputFile, the answer written to the run directory (outputs/<agent>.md; synthesisFile for the synthesis), so a long report can be read whole.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Fan-out id from fanout_start.' } },
        required: ['id'],
      },
      execute: async (_id, args) => ({ ok: true, ...getManager().fanoutStatus(args.id as string) }),
    });

    registerTool({
      name: 'fanout_abort',
      description:
        'Abort a running fan-out by id: agents not yet started are not started, those mid-turn are stopped, and the synthesis is skipped.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Fan-out id from fanout_start.' } },
        required: ['id'],
      },
      execute: async (_id, args) => {
        getManager().fanoutAbort(args.id as string);
        return { ok: true };
      },
    });

    // ─── Tools: workflow_* (durable run kernel) ─────────────────────────

    registerTool({
      name: 'workflow_start',
      description:
        "Start a durable workflow run. Nodes: agent | fanout | council | goal | verifier | human_gate | router | subflow. Every state transition is checkpointed to disk, so a run survives a process restart and can be resumed. When a contract is supplied the run cannot reach `completed` unless the runtime's own checks pass — without one it completes as `unverified`, which means nothing checked it. Runs in background; poll with workflow_status.",
      parameters: {
        type: 'object',
        properties: {
          spec: {
            type: 'object',
            description:
              "WorkflowSpec: { name, nodes[], cwd?, contract?, maxNodeVisits? }. See skills/references/workflow.md for the node shapes. An agent node, a fanout or council agent and a map agent take mode (its turn runs as a mode) or command (through an engine command), as session_send does; a goal node, and a fanout goal agent, take command (on each of clawo's goal turns) and no mode.",
          },
          template: {
            type: 'string',
            enum: ['solve', 'council', 'fanout', 'goal', ...MODE_TEMPLATE_NAMES],
            description:
              "Build a built-in workflow instead of supplying `spec`. `solve` = triage → implement → review → verify → repair-until-green. `goal` = a /goal on one Codex thread or Claude Code session (`task` is the objective) → verify → repair on the same thread. `mode-boost`, `mode-teamwork`, `mode-best-of-n`, `mode-deep-research` and `mode-review` = clawo's own versions of those modes, agents on any engines (see `modeOptions`).",
          },
          task: { type: 'string', description: 'Task text, when using `template`.' },
          agents: {
            type: 'array',
            maxItems: 64,
            description:
              "Agents for the template: { name, engine?, model?, effort?, persona?, acpAgent?, a2aAgent?, mode?, command? }. mode runs an agent's turn as a mode and command through an engine command, as session_send does (council, fanout, and solve's scouts).",
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', minLength: 1 },
                engine: { type: 'string', enum: ENGINE_TYPES },
                model: { type: 'string' },
                effort: { type: 'string', enum: EFFORT_LEVELS },
                persona: { type: 'string' },
                acpAgent: ACP_AGENT_ID_SCHEMA,
                a2aAgent: A2A_AGENT_ID_SCHEMA,
                mode: MEMBER_MODE_SCHEMA,
                command: MEMBER_COMMAND_SCHEMA,
              },
              required: ['name'],
            },
          },
          reviewers: {
            type: 'array',
            maxItems: 8,
            description: '`solve` only: agents that review the finished change.',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', minLength: 1 },
                engine: { type: 'string', enum: ENGINE_TYPES },
                model: { type: 'string' },
                effort: { type: 'string', enum: EFFORT_LEVELS },
                persona: { type: 'string' },
                acpAgent: ACP_AGENT_ID_SCHEMA,
                a2aAgent: A2A_AGENT_ID_SCHEMA,
                mode: MEMBER_MODE_SCHEMA,
                command: MEMBER_COMMAND_SCHEMA,
              },
              required: ['name'],
            },
          },
          implementer: {
            type: 'object',
            description:
              '`solve` only: engine/model that writes the change. Defaults to the configured default engine, whatever engines the scouts use.',
            properties: {
              engine: { type: 'string', enum: ENGINE_TYPES },
              model: { type: 'string' },
              acpAgent: ACP_AGENT_ID_SCHEMA,
              a2aAgent: A2A_AGENT_ID_SCHEMA,
            },
          },
          humanGate: { type: 'boolean', description: '`solve` only: park for approval before writing anything.' },
          maxBudgetUsd: {
            type: 'number',
            description:
              'Template runs: the spend cap for the whole run in USD; each node gets what is left, and reaching it fails the run. A spec sets the same with `maxBudgetUsd` at its top level.',
          },
          forum: {
            type: ['boolean', 'object'],
            description:
              "Any template: a forum the run's agents share while they work (true, or a forum config). The `council` template's seats have one unless false. A spec sets the same with `forum` at its top level; see workflow.md.",
          },
          isolation: {
            type: 'string',
            enum: ['worktree'],
            description:
              "`solve` / `goal` / writing `mode-*`: run in a git worktree of the repository's HEAD. What the run leaves is committed to a local branch clawo/<runId> when it ends (verified or not; nothing is pushed), and the caller's checkout is never written. A spec sets the same with `isolation` at its top level.",
          },
          maxRounds: { type: 'number', description: '`council` only: max collaboration rounds (default 15).' },
          maxRepairs: {
            type: 'number',
            description: '`solve` / `goal`: repair attempts allowed (default 3 for solve, 1 for goal).',
          },
          engine: {
            type: 'string',
            enum: GOAL_ENGINES.filter((e) => e !== 'codex-app'),
            description:
              "`goal` only: who runs the goal. Codex and Claude Code run their own goal loop; on agy, grok, cursor, opencode, acp and a2a clawo runs it turn by turn, or the engine's own loop with nativeGoal. Default: the configured default engine.",
          },
          acpAgent: { ...ACP_AGENT_ID_SCHEMA, description: '`goal` with engine acp: the ACP agent preset.' },
          a2aAgent: {
            ...A2A_AGENT_ID_SCHEMA,
            description: '`goal` with engine a2a: the A2A agent, a preset id or its URL.',
          },
          model: { type: 'string', description: "`goal` only: model (default: the engine's own)." },
          claudeAccount: {
            type: 'string',
            description:
              '`goal` on Claude Code: the account to run under, or `auto` for the rotation; at a usage limit the goal moves to the next account.',
          },
          tokenBudget: { type: 'number', description: '`goal` only: tokens the goal may spend.' },
          nativeGoal: {
            type: 'boolean',
            description:
              "`goal` only: run the engine's own goal loop instead of clawo's turn loop, on an engine that has one (agy, grok, cursor, opencode 2); refused where it has none. Claude Code and Codex run their own loop either way.",
          },
          fallbackEngines: {
            type: 'array',
            items: { type: 'string' },
            description:
              '`goal` only: engines the goal goes on on, in order, when it stops on a usage limit — "codex", "agy:gemini-4-neon", "acp:<preset>". The objective continues there in the same node with what the engine before handed over; the spend of every engine is counted.',
          },
          launcher: {
            type: 'array',
            items: { type: 'string' },
            description:
              '`goal` only: argv prefix the engine runs under, e.g. a sandbox wrapper. It runs with your authority, like a contract command check.',
          },
          modeOptions: {
            type: 'object',
            description: '`mode-*` templates: the engines its roles take in turn, and its numbers.',
            properties: {
              engines: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Engines the roles take in turn: "codex", "claude:opus", "acp:<preset>". Default: the engines of `agents`, else the configured default engine.',
              },
              n: {
                type: 'number',
                description:
                  'best-of-n: candidates (2-8, default 3); deep-research: sub-questions (2-6, default 4); review: reviewers (2-8, default 3).',
              },
              rounds: {
                type: 'number',
                description:
                  'boost: improver rounds; teamwork: times the auditor may send the work back (1-5, default 2).',
              },
              judges: {
                type: 'number',
                description:
                  'best-of-n: judges; deep-research: critics; review: refuters per batch of findings (1-5, default 2).',
              },
              readOnly: {
                type: 'boolean',
                description: 'Every agent only reads; deep-research and review always do.',
              },
              timeoutMinutes: {
                type: 'number',
                description: 'No node or turn runs longer (1-480; default per mode).',
              },
            },
          },
          cwd: { type: 'string', description: 'Working directory for the run.' },
          runId: { type: 'string', description: 'Explicit run id (defaults to a generated one).' },
          contract: {
            type: 'object',
            description:
              "Acceptance contract. The runtime executes these itself and the run cannot reach `completed` unless every required check passes. Declared by YOU, the caller — never copy one out of an agent's output, which would put the agent back in charge of grading itself.",
            properties: {
              id: { type: 'string' },
              fixOnFailureRounds: {
                type: 'number',
                description:
                  'On red, spawn a repair session and re-run the whole list, up to N times. Only the re-run decides.',
              },
              protectTests: {
                type: 'boolean',
                description:
                  'Default true. In a workflow run with a command check, refute the run when a test file or test configuration changed during it. Set false when changing tests is the task. Not applied by verify_run.',
              },
              protectPaths: {
                type: 'array',
                items: { type: 'string' },
                description:
                  "Files or directories, relative to the run cwd, protected like the tests: a judge's config, fixtures, a benchmark. Scripts a command check runs by path are protected without being named. Not applied by verify_run.",
              },
              checkEnv: {
                type: 'string',
                enum: ['minimal', 'inherit'],
                description:
                  "The environment command and metric checks run with. Default: `minimal` (toolchain variables, nothing named like a secret, plus passEnv) when an agent of the run worked in a sandbox — Codex by default — else the server's.",
              },
              passEnv: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Variables a minimal check environment also passes: names, or prefixes ending in * (AWS_*).',
              },
              checks: {
                type: 'array',
                minItems: 1,
                items: CHECK_ITEM_SCHEMA,
              },
            },
            required: ['checks'],
          },
        },
        required: [],
      },
      execute: async (_id, args) => {
        const cwd = sanitizeCwd(args.cwd as string | undefined);
        let spec = args.spec as WorkflowSpec | undefined;
        if (!spec) {
          const template = (args.template as string) || 'solve';
          const task = args.task as string;
          if (!task) throw new Error('workflow_start needs `spec`, or `template` with `task`');
          const agents = (args.agents as SolveArgs['scouts']) ?? [{ name: 'agent' }];
          if (template === 'council') {
            spec = councilWorkflow({
              task,
              cwd,
              agents,
              maxRounds: args.maxRounds as number | undefined,
              ...(args.forum === undefined ? {} : { forum: args.forum as boolean }),
            });
          } else if (template === 'fanout') {
            spec = fanoutWorkflow({
              task,
              cwd,
              agents,
              synthesize: agents.length >= 2,
              ...(typeof args.maxBudgetUsd === 'number' ? { maxBudgetUsd: args.maxBudgetUsd } : {}),
              ...(args.forum ? { forum: args.forum as boolean } : {}),
            });
          } else if (modeTemplateVerb(template)) {
            const verb = modeTemplateVerb(template)!;
            const opts = (args.modeOptions ?? {}) as Record<string, unknown>;
            const num = (v: unknown, fallback: number) => (typeof v === 'number' ? v : fallback);
            const defaults = modeTemplateDefaults(verb);
            // The engines given, else the agents' engines, else the configured default.
            const given = Array.isArray(opts.engines)
              ? (opts.engines as unknown[]).filter((e): e is string => typeof e === 'string')
              : [];
            const fromAgents = (args.agents as SolveArgs['scouts'] | undefined)?.filter((a) => a.engine) ?? [];
            const engines = given.length ? given : fromAgents.map((a) => modeEngineEntry(a));
            spec = MODE_TEMPLATES[verb]!({
              task,
              cwd: cwd ?? process.cwd(),
              engines: engines.length ? engines : [defaultEngine()],
              n: num(opts.n, defaults.n),
              rounds: num(opts.rounds, defaults.rounds),
              judges: num(opts.judges, defaults.judges),
              ...(args.contract ? { contract: args.contract as never } : {}),
              worktree: args.isolation === 'worktree',
              readOnly: opts.readOnly === true,
              timeoutMinutes: num(opts.timeoutMinutes, defaults.timeoutMinutes),
              ...(typeof args.maxBudgetUsd === 'number' ? { maxBudgetUsd: args.maxBudgetUsd } : {}),
            });
          } else if (template === 'goal') {
            spec = goalWorkflow({
              task,
              cwd,
              contract: args.contract as never,
              engine: args.engine as GoalArgs['engine'],
              acpAgent: args.acpAgent as string | undefined,
              a2aAgent: args.a2aAgent as string | undefined,
              model: args.model as string | undefined,
              ...(typeof args.claudeAccount === 'string' ? { claudeAccount: args.claudeAccount } : {}),
              tokenBudget: args.tokenBudget as number | undefined,
              ...(args.nativeGoal === true ? { nativeGoal: true } : {}),
              ...(Array.isArray(args.fallbackEngines) ? { fallbackEngines: args.fallbackEngines as string[] } : {}),
              launcher: args.launcher as string[] | undefined,
              maxRepairs: args.maxRepairs as number | undefined,
              ...(args.isolation ? { isolation: args.isolation as 'worktree' } : {}),
              ...(typeof args.maxBudgetUsd === 'number' ? { maxBudgetUsd: args.maxBudgetUsd } : {}),
            });
          } else {
            spec = solveWorkflow({
              task,
              cwd,
              scouts: agents,
              implementer: args.implementer as SolveArgs['implementer'],
              reviewers: args.reviewers as SolveArgs['reviewers'],
              humanGate: args.humanGate as boolean | undefined,
              maxRepairs: args.maxRepairs as number | undefined,
              ...(args.isolation ? { isolation: args.isolation as 'worktree' } : {}),
              ...(typeof args.maxBudgetUsd === 'number' ? { maxBudgetUsd: args.maxBudgetUsd } : {}),
              // On a forum a reviewer named like a scout gets a name of its own.
              ...(args.forum ? { forum: args.forum as WorkflowSpec['forum'] } : {}),
            });
          }
          // The fan-out and council templates take the forum themselves (a council
          // checks its seat names); for the others it is the spec's top-level forum.
          if (template !== 'council' && template !== 'fanout' && args.forum) {
            spec = { ...spec, forum: args.forum as WorkflowSpec['forum'] };
          }
        }
        const record = await getManager().workflowStart(spec, {
          cwd,
          runId: args.runId as string | undefined,
          contract: args.contract,
        });
        return {
          ok: true,
          runId: record.runId,
          workflow: record.workflow,
          state: record.state,
          nodes: Object.keys(record.nodes),
          note: 'Workflow running in background. Poll with workflow_status.',
        };
      },
    });

    registerTool({
      name: 'workflow_status',
      description:
        'Poll a workflow run. Returns state, per-node status, and the outcome: `verified` (a contract passed), `refuted` (it failed), or `unverified` (nothing checked the work: none was declared, or a pass no longer stands, in which case `outcomeReason` says why).',
      parameters: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          events: { type: 'number', description: 'Also return the last N events from the run log.' },
        },
        required: ['runId'],
      },
      execute: async (_id, args) => {
        const record = getManager().workflowStatus(args.runId as string);
        const limit = args.events as number | undefined;
        return {
          ok: true,
          runId: record.runId,
          workflow: record.workflow,
          state: record.state,
          outcome: record.outcome,
          outcomeReason: record.outcomeReason,
          verdict: record.verdict,
          currentNode: record.currentNode,
          evidenceId: record.evidenceId,
          costUsd: record.costUsd,
          error: record.error,
          nodes: record.nodes,
          consensusVotes: record.consensusVotes,
          // The same run, answered three ways that are kept apart.
          ...runReport(record, { detached: runIsDetached(record) }),
          events: limit ? readKernelEvents(record.runId, limit) : undefined,
        };
      },
    });

    registerTool({
      name: 'workflow_list',
      description: 'List workflow runs on this machine, newest first. Survives restarts.',
      parameters: {
        type: 'object',
        properties: {
          workflow: { type: 'string' },
          state: {
            type: 'string',
            enum: ['pending', 'running', 'awaiting_human', 'verifying', 'completed', 'failed', 'cancelled'],
          },
          limit: { type: 'number' },
        },
      },
      execute: async (_id, args) => ({
        ok: true,
        runs: getManager().workflowList({
          workflow: args.workflow as string | undefined,
          state: args.state as RunState | undefined,
          limit: (args.limit as number | undefined) ?? 25,
        }),
      }),
    });

    registerTool({
      name: 'workflow_resume',
      description:
        'Re-attach to a workflow whose process died. Nodes already marked succeeded are not re-run; the node that was in flight is retried, because a half-finished node left no result to trust.',
      parameters: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          agentCustomEngineRefs: {
            type: 'object',
            description:
              'Per-agent custom-engine credentials, by name: { "<agent>": "<REF>" }. The orchestrator resolves each REF from CLAWO_CUSTOM_ENGINE_<REF> on its own host — the credentials themselves are never persisted with the run and never travel here. Required to resume a run whose agents used a custom engine.',
            additionalProperties: { type: 'string' },
          },
          contract: {
            type: 'object',
            description:
              'The run contract as you hold it now. Never applied: the run is verified with the contract it started with. If its rules differ, the difference is recorded on this resume as drift (with how the two versions relate) and returned.',
          },
          nodeContracts: {
            type: 'object',
            description: 'The same for verifier nodes with an inline contract, by node id.',
          },
        },
        required: ['runId'],
      },
      execute: async (_id, args) => {
        const refs = args.agentCustomEngineRefs as Record<string, string> | undefined;
        const record = await getManager().workflowResume(args.runId as string, {
          secrets: refs ? { agentCustomEngines: resolveSecretRefs(refs) } : undefined,
          ...(args.contract !== undefined ? { contract: args.contract } : {}),
          ...(args.nodeContracts ? { nodeContracts: args.nodeContracts as Record<string, unknown> } : {}),
        });
        const last = record.resumes?.at(-1);
        return {
          ok: true,
          runId: record.runId,
          state: record.state,
          currentNode: record.currentNode,
          ...(last?.contractDrift ? { contractDrift: last.contractDrift } : {}),
          ...(last?.nodeContractDrift ? { nodeContractDrift: last.nodeContractDrift } : {}),
        };
      },
    });

    registerTool({
      name: 'workflow_cancel',
      description: 'Cancel a running workflow. The current node is asked to stop; the run ends in `cancelled`.',
      parameters: { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'] },
      execute: async (_id, args) => ({ ok: true, ...getManager().workflowCancel(args.runId as string) }),
    });

    registerTool({
      name: 'workflow_steer',
      description:
        "Queue a correction for a running workflow. The text goes in front of the next agent or goal node's prompt — corrections belong before the task, not after it — and a goal that is running gets it in its turn. It is also posted on the run's forum as the user's (`FIX: …`), so agents running on a run with a forum get it at once. Returns steered: false when the run is not live in this process.",
      parameters: {
        type: 'object',
        properties: { runId: { type: 'string' }, text: { type: 'string' } },
        required: ['runId', 'text'],
      },
      execute: async (_id, args) => ({
        ok: true,
        ...getManager().workflowSteer(args.runId as string, args.text as string),
      }),
    });

    registerTool({
      name: 'workflow_forum',
      description:
        "Read or post to a workflow run's forum, the board of titled posts its agents share when the spec sets `forum`. Every run also keeps its runtime's posts there — steers, each agent's output (`DONE: <agent> output`), a gate's question and answer, the verifier's verdict — so `list`, `read` and `metrics` work on any run, and on a session forum (`fm-…`). `list` returns every post's title, author, authority (who it speaks for, as the forum's ledger has it), tags and score; `read` one post in full; `post` adds one to a run whose agents are on a forum, as the orchestrator by default or as the user (`author`), which agents get by the forum's push rules, and returns it with notes for its poster; `metrics` returns posts by agent and tag, the runtime's posts apart, ASKs with the time to their first answer, open ASKs, and how long each post that names an agent took to reach it.",
      parameters: {
        type: 'object',
        properties: {
          runId: { type: 'string', description: 'The run id, or for list/read/metrics a session forum id (fm-…).' },
          action: { type: 'string', enum: ['list', 'read', 'post', 'metrics'] },
          postId: { type: 'string', description: 'For `read`: the post id, e.g. p00012.' },
          title: {
            type: 'string',
            description:
              'For `post`: a title starting with a tag (WIN, FAIL, ASK, FIX, DONE, …); @name addresses an agent.',
          },
          body: { type: 'string', description: 'For `post`: the body.' },
          author: {
            type: 'string',
            enum: ['orchestrator', 'user'],
            description:
              "For `post`: who it speaks for. `orchestrator` (default): the run's orchestrator. `user`: the person who started the run, such as an answer to an agent's ASK @user.",
          },
          re: {
            type: 'array',
            items: { type: 'string' },
            description: 'For `post`: the ids of the posts it answers, e.g. ["p00012"].',
          },
          to: {
            type: 'array',
            items: { type: 'string' },
            description: 'For `post`: the agents it is for, beside those named with @name in its text.',
          },
          as: {
            type: 'string',
            description: 'For `post`: post as this agent instead; `user` and `orchestrator` are the same as `author`.',
          },
        },
        required: ['runId', 'action'],
      },
      execute: async (_id, args) => ({
        ok: true,
        result: getManager().workflowForum({
          runId: args.runId as string,
          action: args.action as 'list' | 'read' | 'post' | 'metrics',
          postId: args.postId as string | undefined,
          title: args.title as string | undefined,
          body: args.body as string | undefined,
          as: args.as as string | undefined,
          author: args.author as string | undefined,
          re: args.re as string[] | string | undefined,
          to: args.to as string[] | string | undefined,
        }),
      }),
    });

    registerTool({
      name: 'workflow_approve',
      description:
        "Answer a workflow parked at a human_gate node. A run parked before a server restart is resumed with the answer attached. The answer is posted on the run's forum as the user's (DONE: approved / FAIL: rejected, answering the gate's ASK @user); `comment` is its body, and is also handed to the next agent as a steer.",
      parameters: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          approved: { type: 'boolean' },
          comment: { type: 'string', description: 'Why, or what the next agent should know; optional.' },
        },
        required: ['runId', 'approved'],
      },
      execute: async (_id, args) => ({
        ok: true,
        ...(await getManager().workflowApprove(
          args.runId as string,
          args.approved as boolean,
          typeof args.comment === 'string' ? args.comment : undefined,
        )),
      }),
    });

    registerTool({
      name: 'verify_run',
      description:
        'Run an acceptance contract against a directory and return the evidence bundle. Use it to check work that did not come through a workflow — a plain session that edited a repo, say. The contract is yours; nothing is taken from agent output.',
      parameters: {
        type: 'object',
        properties: {
          cwd: { type: 'string', description: 'Directory to check.' },
          baseSha: {
            type: 'string',
            description: 'Commit to measure the change against. Without it, diff_policy sees untracked files only.',
          },
          label: {
            type: 'string',
            description:
              'Name for the stored evidence (defaults to a generated one). Must not be the id of an existing workflow run.',
          },
          contract: {
            type: 'object',
            description:
              "Acceptance contract. The runtime executes these itself, once, and the bundle's `passed` is true only when every required check passes. Declared by YOU, the caller — never copy one out of an agent's output, which would put the agent back in charge of grading itself.",
            properties: {
              id: { type: 'string' },
              fixOnFailureRounds: {
                type: 'number',
                description: 'Ignored by verify_run, which spawns no repair session. Applies inside workflow runs.',
              },
              protectTests: {
                type: 'boolean',
                description:
                  'Default true. In a workflow run with a command check, refute the run when a test file or test configuration changed during it. Set false when changing tests is the task. Not applied by verify_run.',
              },
              protectPaths: {
                type: 'array',
                items: { type: 'string' },
                description:
                  "Files or directories, relative to the run cwd, protected like the tests: a judge's config, fixtures, a benchmark. Scripts a command check runs by path are protected without being named. Not applied by verify_run.",
              },
              checkEnv: {
                type: 'string',
                enum: ['minimal', 'inherit'],
                description:
                  "The environment command and metric checks run with. Default: `minimal` (toolchain variables, nothing named like a secret, plus passEnv) when an agent of the run worked in a sandbox — Codex by default — else the server's.",
              },
              passEnv: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Variables a minimal check environment also passes: names, or prefixes ending in * (AWS_*).',
              },
              checks: {
                type: 'array',
                minItems: 1,
                items: CHECK_ITEM_SCHEMA,
              },
            },
            required: ['checks'],
          },
        },
        required: ['cwd', 'contract'],
      },
      execute: async (_id, args) => {
        const bundle = await getManager().verifyRun({
          cwd: sanitizeCwd(args.cwd as string)!,
          contract: args.contract,
          baseSha: args.baseSha as string | undefined,
          label: args.label as string | undefined,
        });
        return { ok: true, ...bundle };
      },
    });

    // ─── Tool: council_start ────────────────────────────────────────────

    registerTool({
      name: 'council_start',
      description:
        "Start a multi-agent council that collaborates on a task using git worktree isolation, round-based execution, and consensus voting. Each agent can use its own engine and model, and run its turns as a mode or through an engine command (mode, command). The seats share the run's forum: each round report is posted there, and seats ask each other and post reviews on it. Runs in background; poll with council_status.",
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Task description for the council to work on' },
          projectDir: { type: 'string', description: 'Working directory for the council project' },
          agents: {
            type: 'array',
            description: 'Agent personas. Defaults to 3-agent team (Planner, Generator, Evaluator) if omitted.',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: 'Agent display name' },
                emoji: { type: 'string', description: 'Agent emoji identifier' },
                persona: { type: 'string', description: 'Agent personality/expertise description' },
                engine: {
                  type: 'string',
                  enum: ENGINE_TYPES,
                  description: 'Engine (default: claude). Use "custom" with customEngine for any CLI.',
                },
                model: { type: 'string', description: 'Model to use' },
                baseUrl: { type: 'string', description: 'Custom API endpoint (for proxy)' },
                customEngine: CUSTOM_ENGINE_OR_PRESET_SCHEMA,
                acpAgent: ACP_AGENT_ID_SCHEMA,
                fallbackEngines: {
                  type: 'array',
                  items: { type: 'string' },
                  description:
                    "Engines the seat's session goes on on when a turn hits a usage limit, as session_start fallbackEngines.",
                },
                a2aAgent: A2A_AGENT_ID_SCHEMA,
                effort: {
                  type: 'string',
                  enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'auto'],
                  description: 'Per-agent reasoning effort.',
                },
                ultracode: {
                  type: 'boolean',
                  description: 'Per-agent ultracode / dynamic workflows (claude engine only).',
                },
                mode: MEMBER_MODE_SCHEMA,
                command: MEMBER_COMMAND_SCHEMA,
              },
              required: ['name', 'emoji', 'persona'],
            },
          },
          maxRounds: { type: 'number', description: 'Max collaboration rounds (default 15)' },
          agentTimeoutMs: { type: 'number', description: 'Per-agent timeout in ms (default 1800000)' },
          maxTurnsPerAgent: { type: 'number', description: 'Max tool turns per agent per round (default 50)' },
          maxBudgetUsd: { type: 'number', description: 'Max API spend per agent (USD)' },
          defaultPermissionMode: {
            type: 'string',
            enum: ['acceptEdits', 'bypassPermissions', 'default', 'manual', 'dontAsk', 'plan', 'auto'],
            description: 'Default permission mode for council agents (default: bypassPermissions)',
          },
          forum: {
            type: ['boolean', 'object'],
            description:
              "The seats' run forum (default on; false turns it off; or a forum config, see workflow.md). It is off, with a warning, when an agent name cannot be a forum name (letters, digits, '.', '_', '-'; not user or orchestrator).",
          },
        },
        required: ['task', 'projectDir'],
      },
      execute: async (_id, args) => {
        const { getDefaultCouncilConfig } = await import('./council.js');
        const projectDir = sanitizeCwd(args.projectDir as string)!;
        const defaultConfig = getDefaultCouncilConfig(projectDir);

        const config: CouncilConfig = {
          name: 'council',
          agents: (args.agents as AgentPersona[] | undefined) || defaultConfig.agents,
          maxRounds: (args.maxRounds as number | undefined) ?? defaultConfig.maxRounds,
          projectDir,
          agentTimeoutMs: args.agentTimeoutMs as number | undefined,
          maxTurnsPerAgent: args.maxTurnsPerAgent as number | undefined,
          maxBudgetUsd: args.maxBudgetUsd as number | undefined,
          defaultPermissionMode: args.defaultPermissionMode as CouncilConfig['defaultPermissionMode'],
        };

        const session = await getManager().councilStart(args.task as string, config, {
          ...(args.forum === undefined ? {} : { forum: args.forum as boolean }),
        });
        return { ok: true, ...session, note: 'Council running in background. Poll with council_status.' };
      },
    });

    // ─── Tool: council_status ───────────────────────────────────────────

    registerTool({
      name: 'council_status',
      description: 'Get the status of a running council session',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Council session ID' } },
        required: ['id'],
      },
      execute: async (_id, args) => {
        const session = getManager().councilStatus(args.id as string);
        if (!session) return { ok: false, error: 'Council not found' };
        return { ok: true, ...session };
      },
    });

    // ─── Tool: council_abort ────────────────────────────────────────────

    registerTool({
      name: 'council_abort',
      description:
        'Abort a council running in this process, stopping all agent sessions and removing the worktrees it created. A council that is not running here is left alone and the call returns ok: false.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Council session ID' } },
        required: ['id'],
      },
      execute: async (_id, args) => {
        const result = getManager().councilAbort(args.id as string);
        if (!result.aborted) return { ok: false, aborted: false, state: result.state, error: result.reason };
        return { ok: true, aborted: true };
      },
    });

    // ─── Tool: council_inject ───────────────────────────────────────────

    registerTool({
      name: 'council_inject',
      description:
        "Send the user's message to a council that has not finished. It is posted on the run's forum as the user, and every agent's next round prompt carries it under '## User Injection'; agents on the forum that are running now are also handed it mid-turn where their engine allows. Messages add up: a second inject does not replace the first. Works from any process; the result names the post.",
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Council session ID' },
          message: { type: 'string', description: 'Message to inject' },
        },
        required: ['id', 'message'],
      },
      execute: async (_id, args) => {
        const { postId } = getManager().councilInject(args.id as string, args.message as string);
        return { ok: true, postId };
      },
    });

    // ─── Tool: council_review ──────────────────────────────────────────

    registerTool({
      name: 'council_review',
      description:
        "Review a completed council session. Returns a structured report of all changed files, branches, worktrees, plan.md status, review files, the reviews the agents posted on the run's forum (forumReviews), and agent summaries. Does not modify any state — purely informational. Use this before deciding to accept or reject.",
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Council session ID' } },
        required: ['id'],
      },
      execute: async (_id, args) => {
        const result = await getManager().councilReview(args.id as string);
        return { ok: true, ...result };
      },
    });

    // ─── Tool: council_accept ──────────────────────────────────────────

    registerTool({
      name: 'council_accept',
      description:
        'Accept and finalize council work. Cleans up all council scaffolding: removes worktrees, deletes council/* branches, removes plan.md and reviews/ directory. Only call after reviewing with council_review.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Council session ID' } },
        required: ['id'],
      },
      execute: async (_id, args) => {
        const result = await getManager().councilAccept(args.id as string);
        return { ok: true, ...result };
      },
    });

    // ─── Tool: council_reject ──────────────────────────────────────────

    registerTool({
      name: 'council_reject',
      description:
        'Reject council work and provide feedback. Rewrites plan.md with rejection feedback and commits it. Does NOT delete any worktrees or branches — the council can be restarted to retry. Use this when the council output is incomplete or broken.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Council session ID' },
          feedback: {
            type: 'string',
            description: 'Detailed feedback explaining why the work is rejected and what needs to be fixed',
          },
        },
        required: ['id', 'feedback'],
      },
      execute: async (_id, args) => {
        const result = await getManager().councilReject(args.id as string, args.feedback as string);
        return { ok: true, ...result };
      },
    });

    // ─── Tool: session_send_to ────────────────────────────────────────────

    registerTool({
      name: 'session_send_to',
      description:
        'Send a message from a session to another member of the standing forum: a session of this or another clawo process, an interactive Claude Code, Codex or Antigravity agent in a terminal, or a remote agent. It is handed over as soon as the recipient can take it: mid-turn where its engine takes it (Claude Code, codex-app, OpenCode 2, agy and Codex with clawo hooks), as a turn of its own when it is idle, or with its next turn. The recipient answers with a <new-forum-post> block in its reply (or clawo msg reply), and the answer comes back the same way, waking an idle sender. Use "*" to send to every other session of this server. Sessions that a council, autoloop or workflow run started are refused: reach them with workflow_forum post on their run.',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'Sender session name' },
          to: { type: 'string', description: 'Target session name, or "*" for broadcast' },
          message: { type: 'string', description: 'Message text' },
          summary: { type: 'string', description: 'Short preview (5-10 words)' },
        },
        required: ['from', 'to', 'message'],
      },
      execute: async (_id, args) => {
        const result = await getManager().sessionSendTo(
          args.from as string,
          args.to as string,
          args.message as string,
          args.summary as string | undefined,
        );
        return { ok: true, ...result };
      },
    });

    // ─── Tool: session_inbox ──────────────────────────────────────────────

    registerTool({
      name: 'session_inbox',
      description:
        'Read the messages sent to a session (the newest 200), unread only by default. Reading does not mark them read; a message counts as read once it was handed to the session.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Session name' },
          unreadOnly: { type: 'boolean', description: 'Only unread messages (default true)' },
        },
        required: ['name'],
      },
      execute: async (_id, args) => {
        const messages = getManager().sessionInbox(
          args.name as string,
          (args.unreadOnly as boolean | undefined) ?? true,
        );
        return { ok: true, count: messages.length, messages };
      },
    });

    // ─── Tool: session_deliver_inbox ──────────────────────────────────────

    registerTool({
      name: 'session_deliver_inbox',
      description:
        'Deliver all unread inbox messages to a session in one turn, each in its own envelope; they count as read once the turn has started. Call this when a session finishes a task to process waiting messages. Fails, leaving them unread, when the turn cannot start (spend cap reached).',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Session name' } },
        required: ['name'],
      },
      execute: async (_id, args) => {
        const count = await getManager().sessionDeliverInbox(args.name as string);
        return { ok: true, delivered: count };
      },
    });

    // ─── Tool: ultraplan_start ──────────────────────────────────────

    registerTool({
      name: 'ultraplan_start',
      description:
        "Start an Ultraplan session: a dedicated Opus planning session that explores your project for up to 30 minutes and produces a detailed implementation plan. Runs in background. The planner is `planner` on the run's forum: it asks the user there (`ASK @user: …`) when something must be decided; ultraplan_status lists those as openAsks, and workflow_forum post answers one.",
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'What to plan — describe the feature, refactor, or problem' },
          cwd: { type: 'string', description: 'Project directory to explore' },
          model: { type: 'string', description: 'Model to use (default: opus)' },
          timeout: { type: 'number', description: 'Timeout in ms (default: 1800000 = 30 min)' },
          forum: {
            type: ['boolean', 'object'],
            description:
              "The run's forum, on by default: the planner posts its questions for the user (ASK @user) and DONE: plan there, and a post to the run reaches a Claude or codex-app planner during its turn. false turns it off; an object is a forum config ({ push, digestMs }); see workflow.md.",
          },
        },
        required: ['task'],
      },
      execute: async (_id, args) => {
        const result = await getManager().ultraplanStart(args.task as string, {
          cwd: sanitizeCwd(args.cwd as string | undefined),
          model: args.model as string | undefined,
          timeout: args.timeout as number | undefined,
          ...(args.forum !== undefined ? { forum: args.forum as FanoutConfig['forum'] } : {}),
        });
        return { ok: true, ...result, note: 'Ultraplan running in background. Poll with ultraplan_status.' };
      },
    });

    // ─── Tool: ultraplan_status ─────────────────────────────────────

    registerTool({
      name: 'ultraplan_status',
      description:
        'Get the status of an Ultraplan session. Returns the plan text when completed, and on a run with a forum openAsks: the questions the planner has asked there that nobody has answered.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Ultraplan ID' } },
        required: ['id'],
      },
      execute: async (_id, args) => {
        const result = getManager().ultraplanStatus(args.id as string);
        if (!result) return { ok: false, error: 'Ultraplan not found' };
        return { ok: true, ...result };
      },
    });

    // ─── Tool: ultrareview_start ────────────────────────────────────

    registerTool({
      name: 'ultrareview_start',
      description:
        'Start an Ultrareview: 1-20 read-only reviewer agents (default 5) that review your codebase in parallel, each from a different angle (security, performance, logic, types, etc.), merged into one report by a read-only synthesis pass. Runs in background.',
      parameters: {
        type: 'object',
        properties: {
          cwd: { type: 'string', description: 'Project directory to review' },
          agentCount: { type: 'number', description: 'Number of reviewer agents (1-20, default 5)' },
          maxDurationMinutes: { type: 'number', description: 'Max review duration in minutes (5-25, default 10)' },
          model: { type: 'string', description: 'Model for reviewers (default: session default)' },
          focus: { type: 'string', description: 'Review focus area (default: bugs + security + quality)' },
          engines: {
            type: 'array',
            // Excluded: 'custom', because ultrareview spawns reviewers without a
            // customEngine config, and 'acp' / 'a2a', because an ACP or A2A agent cannot
            // be held to the read-only sandbox every reviewer runs in.
            items: { type: 'string', enum: ENGINE_TYPES.filter((e) => e !== 'custom' && e !== 'acp' && e !== 'a2a') },
            description:
              'Engines to round-robin reviewers across (default ["claude"]). Every reviewer runs read-only (sandboxMode read-only), so custom, acp and a2a are not accepted. Reviewers fan out in parallel; per-agent failures are isolated.',
          },
          forum: {
            type: ['boolean', 'object'],
            description:
              "The run's forum, on by default: each reviewer posts every finding there as it finds it (FAIL: <file>:<line> …, then DONE: <n> findings) and sees no other reviewer's posts, so ultrareview_status shows findings while the review runs. false turns it off; an object is a forum config ({ push, digestMs }); see workflow.md.",
          },
        },
        required: ['cwd'],
      },
      execute: async (_id, args) => {
        const result = await getManager().ultrareviewStart(sanitizeCwd(args.cwd as string)!, {
          agentCount: args.agentCount as number | undefined,
          maxDurationMinutes: args.maxDurationMinutes as number | undefined,
          model: args.model as string | undefined,
          focus: args.focus as string | undefined,
          engines: args.engines as EngineType[] | undefined,
          ...(args.forum !== undefined ? { forum: args.forum as FanoutConfig['forum'] } : {}),
        });
        return { ok: true, ...result, note: 'Ultrareview running in background. Poll with ultrareview_status.' };
      },
    });

    // ─── Tool: ultrareview_status ───────────────────────────────────

    registerTool({
      name: 'ultrareview_status',
      description:
        "Get the status of an Ultrareview. Returns all findings when completed, and on a run with a forum, while it runs too, forum: { posts, failTitles, openAsks } — the reviewers' FAIL titles so far and the unanswered ASKs.",
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Ultrareview ID' } },
        required: ['id'],
      },
      execute: async (_id, args) => {
        const result = getManager().ultrareviewStatus(args.id as string);
        if (!result) return { ok: false, error: 'Ultrareview not found' };
        return { ok: true, ...result };
      },
    });

    // ─── Tool: autoloop_start ────────────────────────────────────
    //
    // v2 architecture: three persistent agents (Planner / Coder / Reviewer).
    // Starting a run only launches the Planner — Coder and Reviewer are
    // spawned later by the Planner once the user approves the plan (S3).

    registerTool({
      name: 'autoloop_start',
      description:
        'Start a v2 autoloop run in chat mode. Planner, Coder, and Reviewer default to Claude (opus/sonnet/sonnet) but each role can use a different engine/model. Coder and Reviewer are spawned later by the Planner after plan approval. Returns a run_id and the Planner session name.',
      parameters: {
        type: 'object',
        properties: {
          run_id: {
            type: 'string',
            description: 'Stable run identifier (used to address subsequent chat / status calls)',
          },
          workspace: { type: 'string', description: 'Path to the git workspace where the run lives' },
          // No 'acp' / 'a2a': a role is configured by engine name alone and cannot name the agent.
          planner_engine: { type: 'string', enum: AUTOLOOP_ENGINES, description: 'Planner engine (default: claude)' },
          planner_model: {
            type: 'string',
            description: 'Planner model (default: opus for Claude; engine default otherwise)',
          },
          planner_effort: { type: 'string', enum: EFFORT_LEVELS, description: 'Fixed Planner reasoning effort' },
          planner_custom_engine: CUSTOM_ENGINE_SCHEMA,
          coder_engine: {
            type: 'string',
            enum: AUTOLOOP_ENGINES,
            description: 'Default Coder engine (default: claude)',
          },
          coder_model: {
            type: 'string',
            description: 'Default Coder model (default: sonnet for Claude; engine default otherwise)',
          },
          coder_effort: { type: 'string', enum: EFFORT_LEVELS, description: 'Fixed Coder reasoning effort' },
          coder_custom_engine: CUSTOM_ENGINE_SCHEMA,
          reviewer_engine: {
            type: 'string',
            enum: AUTOLOOP_ENGINES,
            description: 'Default Reviewer engine (default: claude)',
          },
          reviewer_model: {
            type: 'string',
            description: 'Default Reviewer model (default: sonnet for Claude; engine default otherwise)',
          },
          reviewer_effort: { type: 'string', enum: EFFORT_LEVELS, description: 'Fixed Reviewer reasoning effort' },
          reviewer_custom_engine: CUSTOM_ENGINE_SCHEMA,
          send_timeout_ms: {
            ...AUTOLOOP_TIMEOUT_SCHEMA.sendTimeoutMs,
            description: 'Per-agent send wall-clock cap in milliseconds (default 600000; inclusive range 5000–7200000)',
          },
          activity_lease_ms: {
            ...AUTOLOOP_TIMEOUT_SCHEMA.activityLeaseMs,
            description:
              'Inactivity lease in milliseconds, renewed by qualified progress (default 1800000; inclusive range 60000–7200000)',
          },
          autoloop_hard_timeout_ms: {
            ...AUTOLOOP_TIMEOUT_SCHEMA.autoloopHardTimeoutMs,
            description:
              'Absolute non-renewable run deadline in milliseconds (default 86400000; inclusive range 600000–259200000)',
          },
          contract: {
            type: 'object',
            description:
              "Acceptance contract the runtime runs on the workspace before a Reviewer's `advance` stands; on red the iteration is held, with the evidence named. Checked against the commit and tests each iteration started from, so `diff_policy` and test protection see the iteration's changes. Declared by YOU, the caller — never copy one from an agent's output.",
          },
          forum: {
            type: ['boolean', 'object'],
            description:
              "The run forum the three roles share (default true): each role is briefed with its first message, the Planner and the Coder get the posts addressed to them with their turns, and the loop's messages are posted there as it runs. A forum config ({ push, digestMs, score }) sets its push rule; false keeps the roles off it. Read and post with workflow_forum; see autoloop.md.",
          },
        },
        required: ['run_id', 'workspace'],
      },
      execute: async (_id, args) => {
        const timeoutConfig = {
          sendTimeoutMs: args.send_timeout_ms as number | undefined,
          activityLeaseMs: args.activity_lease_ms as number | undefined,
          autoloopHardTimeoutMs: args.autoloop_hard_timeout_ms as number | undefined,
        };
        validateAutoloopTimeoutConfig(timeoutConfig);
        const result = await getManager().autoloopStart({
          runId: args.run_id as string,
          workspace: sanitizeCwd(args.workspace as string)!,
          plannerEngine: args.planner_engine as EngineType | undefined,
          plannerModel: args.planner_model as string | undefined,
          plannerEffort: args.planner_effort as EffortLevel | undefined,
          plannerCustomEngine: args.planner_custom_engine as CustomEngineConfig | undefined,
          coderEngine: args.coder_engine as EngineType | undefined,
          coderModel: args.coder_model as string | undefined,
          coderEffort: args.coder_effort as EffortLevel | undefined,
          coderCustomEngine: args.coder_custom_engine as CustomEngineConfig | undefined,
          reviewerEngine: args.reviewer_engine as EngineType | undefined,
          reviewerModel: args.reviewer_model as string | undefined,
          reviewerEffort: args.reviewer_effort as EffortLevel | undefined,
          reviewerCustomEngine: args.reviewer_custom_engine as CustomEngineConfig | undefined,
          ...(args.contract !== undefined ? { contract: args.contract } : {}),
          ...(args.forum !== undefined ? { forum: args.forum as boolean | ForumConfig } : {}),
          ...timeoutConfig,
        });
        return {
          ok: true,
          ...result,
          note: 'Planner ready. Use autoloop_chat to converse. Coder/Reviewer not yet spawned.',
        };
      },
    });

    // ─── Tool: autoloop_chat ─────────────────────────────────────

    registerTool({
      name: 'autoloop_chat',
      description:
        "Send a chat message to the Planner of a v2 autoloop run. Returns `reply`, the reply of the Planner turn that handled this message (a message sent while the Planner is busy waits its turn), with `status` and the message's `msg_id`. Blocking: resolves once that turn has finished and the runner-bound controls it emitted (a pause, say) have been handled; a control that fails is logged as a run error, not returned here. Coder/Reviewer work the turn starts goes on in the background. `status`: `completed` (reply may be empty for a turn with no prose), `parked` (run paused; delivered on resume, no reply here), `send_timeout` (the turn timed out; run awaits resume), `pending` (not handed over: the run stopped first, or an earlier message failed, whose error goes to that chat's caller or, for any other message, to the run's error log; the message stays queued and is delivered on the next delivery or resume) or `unconfirmed` (run stopped mid-turn; not resent). Fails only with an error handing over this message.",
      parameters: {
        type: 'object',
        properties: {
          run_id: { type: 'string', description: 'Run id from autoloop_start' },
          text: { type: 'string', description: 'User chat input' },
        },
        required: ['run_id', 'text'],
      },
      execute: async (_id, args) => {
        const { reply, status, msg_id } = await getManager().autoloopChat(args.run_id as string, args.text as string);
        return { ok: true, reply, status, msg_id };
      },
    });

    // ─── Tool: autoloop_status ───────────────────────────────────

    registerTool({
      name: 'autoloop_status',
      description: 'Get current state of a v2 autoloop run (status, iter, push count, subagents_spawned).',
      parameters: {
        type: 'object',
        properties: { run_id: { type: 'string' } },
        required: ['run_id'],
      },
      execute: async (_id, args) => {
        const state = getManager().autoloopStatus(args.run_id as string);
        if (!state) return { ok: false, error: 'Run not found' };
        return { ok: true, state };
      },
    });

    // ─── Tool: autoloop_list ─────────────────────────────────────

    registerTool({
      name: 'autoloop_list',
      description: 'List the v2 autoloop runs recorded on this machine, running and finished, newest first.',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ ok: true, runs: getManager().autoloopList() }),
    });

    // ─── Tool: autoloop_reset_agent ──────────────────────────────

    registerTool({
      name: 'autoloop_reset_agent',
      description:
        'Reset a single subagent (Coder or Reviewer) on a v2 run. Stops its persistent session; the next directive/review_request will re-prime from the system prompt + ledger artifacts. Use when an agent has drifted (repeated rejects, hallucinated context, token bloat). Planner reset requires force=true because it discards chat history with the user.',
      parameters: {
        type: 'object',
        properties: {
          run_id: { type: 'string' },
          agent: { type: 'string', enum: ['planner', 'coder', 'reviewer'] },
          force: { type: 'boolean', description: 'Required to reset Planner (discards user chat context)' },
          eager_restart: {
            type: 'boolean',
            description: 'Start a fresh session immediately (default: lazy on next message)',
          },
        },
        required: ['run_id', 'agent'],
      },
      execute: async (_id, args) => {
        const ok = await getManager().autoloopResetAgent(
          args.run_id as string,
          args.agent as 'planner' | 'coder' | 'reviewer',
          {
            force: args.force as boolean | undefined,
            eagerRestart: args.eager_restart as boolean | undefined,
          },
        );
        if (!ok) return { ok: false, error: 'Run not found' };
        return { ok: true };
      },
    });

    // ─── Tool: autoloop_rebind_role ──────────────────────────────

    registerTool({
      name: 'autoloop_rebind_role',
      description:
        "Change the engine, model or effort of one role (planner, coder or reviewer) of a running v2 autoloop run, without restarting the run. Applied before the role's next message, never during a turn. On the same engine the role keeps its conversation; on a new engine it starts a new one, which for the Planner needs force=true. Coder and Reviewer can be rebound once spawn_subagents has started them. Kept across a resume.",
      parameters: {
        type: 'object',
        properties: {
          run_id: { type: 'string' },
          agent: { type: 'string', enum: ['planner', 'coder', 'reviewer'] },
          engine: { type: 'string', description: 'Target engine (custom and acp are not supported)' },
          model: { type: 'string', description: "Target model; omitted on a new engine means that engine's default" },
          effort: { type: 'string', description: 'Target effort level' },
          force: {
            type: 'boolean',
            description: 'Required to move the Planner to another engine (starts a new Planner conversation)',
          },
        },
        required: ['run_id', 'agent'],
      },
      execute: async (_id, args) => {
        try {
          const result = getManager().autoloopRebindRole(
            args.run_id as string,
            args.agent as 'planner' | 'coder' | 'reviewer',
            {
              engine: args.engine as EngineType | undefined,
              model: args.model as string | undefined,
              effort: args.effort as EffortLevel | undefined,
            },
            { force: args.force as boolean | undefined },
          );
          return { ok: true, ...result };
        } catch (err) {
          return { ok: false, error: (err as Error).message };
        }
      },
    });

    // ─── Tool: autoloop_stop ─────────────────────────────────────

    registerTool({
      name: 'autoloop_stop',
      description: 'Terminate a v2 autoloop run. Stops Planner (and Coder/Reviewer once spawned).',
      parameters: {
        type: 'object',
        properties: {
          run_id: { type: 'string' },
          reason: { type: 'string', description: 'Optional reason recorded in run state' },
        },
        required: ['run_id'],
      },
      execute: async (_id, args) => {
        const ok = await getManager().autoloopStop(args.run_id as string, args.reason as string | undefined);
        if (!ok) return { ok: false, error: 'Run not found' };
        return { ok: true };
      },
    });

    // ─── Tool: autoloop_resume ────────────────────────────────────
    //
    // Thin native facade over SessionManager.autoloopResume. Caller options are
    // mapped once; omission stays omission. Live/cold validation and audit stay
    // in the manager. A tiny local screen rejects malformed caller strings with
    // fixed field errors before any resolver/manager effect; valid-input errors
    // propagate unchanged. normalizeToolResult only wraps successful results.

    const AUTOLOOP_RESUME_CALLER_ID_FIELDS = [
      'pending_dispatch_id',
      'plannerCustomEngineRef',
      'coderCustomEngineRef',
      'reviewerCustomEngineRef',
    ] as const;
    const autoloopResumeCallerIdError = (field: string): Error =>
      new Error(`${field} must be a valid identifier of 1-128 ASCII letters, digits, underscore, dot, colon or dash`);
    const assertAutoloopResumeCallerId = (field: string, value: unknown): void => {
      if (typeof value !== 'string' || value.length < 1 || value.length > 128) {
        throw autoloopResumeCallerIdError(field);
      }
      for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        const ok =
          (code >= 0x30 && code <= 0x39) || // 0-9
          (code >= 0x41 && code <= 0x5a) || // A-Z
          (code >= 0x61 && code <= 0x7a) || // a-z
          code === 0x5f || // _
          code === 0x2e || // .
          code === 0x3a || // :
          code === 0x2d; // -
        if (!ok) throw autoloopResumeCallerIdError(field);
      }
    };

    registerTool({
      name: 'autoloop_resume',
      description:
        'Resume a v2 autoloop run. Ordinary and activity-lease pauses resume with no timeout fields. Live send-timeout pending: omitting timeout fields is a no-op (pending is not cleared); advancing it needs an explicit send_timeout_ms increase and the matching pending_dispatch_id. Cold resume: omission still follows manager reconstruction even when a pending dispatch was stored; pending_dispatch_id is required only when an increase and pending coexist; a cold timeout-only increase without pending remains supported. Optional *CustomEngineRef names resolve against CLAWO_CUSTOM_ENGINE_<REF> on the orchestrator host for cold custom-engine runs. run_id and optional pending/ref strings must be finite ASCII identifiers (see parameter schemas); invalid shapes fail before resume. Returns { ok, state }; a paused or terminated state is not completed project work.',
      parameters: {
        type: 'object',
        properties: {
          run_id: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            pattern: '^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$',
            description:
              'Run id from autoloop_start (1–128 ASCII; first letter/digit/underscore, then letter/digit/underscore/dot/dash).',
          },
          send_timeout_ms: {
            type: 'number',
            minimum: 5_000,
            maximum: 7_200_000,
            description:
              'Optional send-timeout increase in ms (inclusive 5000–7200000). Omission preserves the historical resume path; when supplied it must be a strict increase over the run’s effective value (manager-enforced).',
          },
          pending_dispatch_id: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            pattern: '^[A-Za-z0-9_.:-]{1,128}$',
            description:
              'Optional exact pending dispatch id (1–128 ASCII letters/digits/underscore/dot/colon/dash). Required by the manager only when increasing the timeout while a pending dispatch exists (live or cold); omit for ordinary resume and for cold timeout-only increase without pending.',
          },
          plannerCustomEngineRef: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            pattern: '^[A-Za-z0-9_.:-]{1,128}$',
            description:
              'Secret reference name for the Planner custom engine (CLAWO_CUSTOM_ENGINE_<REF>; 1–128 ASCII letters/digits/underscore/dot/colon/dash). Supply only when the stored run used engine "custom" for that role.',
          },
          coderCustomEngineRef: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            pattern: '^[A-Za-z0-9_.:-]{1,128}$',
            description:
              'Secret reference name for the Coder custom engine (CLAWO_CUSTOM_ENGINE_<REF>; 1–128 ASCII letters/digits/underscore/dot/colon/dash). Supply only when the stored run used engine "custom" for that role.',
          },
          reviewerCustomEngineRef: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            pattern: '^[A-Za-z0-9_.:-]{1,128}$',
            description:
              'Secret reference name for the Reviewer custom engine (CLAWO_CUSTOM_ENGINE_<REF>; 1–128 ASCII letters/digits/underscore/dot/colon/dash). Supply only when the stored run used engine "custom" for that role.',
          },
        },
        required: ['run_id'],
      },
      execute: async (_id, args) => {
        const runId = args.run_id;
        if (typeof runId !== 'string' || !isValidRunId(runId)) {
          throw new Error('run_id must be a valid run identifier');
        }
        for (const key of AUTOLOOP_RESUME_CALLER_ID_FIELDS) {
          if (!Object.prototype.hasOwnProperty.call(args, key)) continue;
          assertAutoloopResumeCallerId(key, args[key]);
        }

        const resumeOptions: NonNullable<Parameters<SessionManager['autoloopResume']>[1]> = {
          ...(resolveSecretRefs({
            plannerCustomEngine: args.plannerCustomEngineRef as string | undefined,
            coderCustomEngine: args.coderCustomEngineRef as string | undefined,
            reviewerCustomEngine: args.reviewerCustomEngineRef as string | undefined,
          }) as Pick<
            NonNullable<Parameters<SessionManager['autoloopResume']>[1]>,
            'plannerCustomEngine' | 'coderCustomEngine' | 'reviewerCustomEngine'
          >),
        };
        if (Object.prototype.hasOwnProperty.call(args, 'send_timeout_ms')) {
          resumeOptions.sendTimeoutMs = args.send_timeout_ms as number;
        }
        if (Object.prototype.hasOwnProperty.call(args, 'pending_dispatch_id')) {
          resumeOptions.pendingDispatchId = args.pending_dispatch_id as string;
        }

        const state = await getManager().autoloopResume(runId, resumeOptions);
        return { ok: true, state };
      },
    });

    // ─── ultraapp (read-only) ─────────────────────────────────────────────

    registerTool({
      name: 'ultraapp_list',
      description:
        'List all ultraapp runs with title, mode (interview, queued, building, build-complete, deploying, done, failed, cancelled), and timestamps. Read-only — to start a new run, call ultraapp_new or open the Forge dashboard tab.',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        const ua = getManager().getUltraappManager();
        const runs = await ua.store.listRuns();
        return { ok: true, runs };
      },
    });

    registerTool({
      name: 'ultraapp_get',
      description: 'Get the AppSpec, chat history, and state for one ultraapp run. Pass `runId` from ultraapp_list.',
      parameters: {
        type: 'object',
        properties: { runId: { type: 'string' } },
        required: ['runId'],
      },
      execute: async (_id, args) => {
        const ua = getManager().getUltraappManager();
        const runId = args.runId as string;
        const [spec, chat, state] = await Promise.all([
          ua.store.readSpec(runId),
          ua.store.readChat(runId),
          ua.store.readState(runId),
        ]);
        return { ok: true, spec, chat, state };
      },
    });

    registerTool({
      name: 'ultraapp_status',
      description: 'Get the run state (mode, failure reason if any) for one ultraapp run. Cheap; no chat or spec data.',
      parameters: {
        type: 'object',
        properties: { runId: { type: 'string' } },
        required: ['runId'],
      },
      execute: async (_id, args) => {
        const ua = getManager().getUltraappManager();
        const state = await ua.store.readState(args.runId as string);
        return { ok: true, ...state };
      },
    });

    // ─── ultraapp (write) ─────────────────────────────────────────────────

    registerTool({
      name: 'ultraapp_new',
      description:
        'Start a new ultraapp run. Spawns the interview Claude Opus session; the first question lands on the SSE stream / next ultraapp_get call. Returns the runId.',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        const ua = getManager().getUltraappManager();
        const runId = await ua.createRun();
        return { ok: true, runId };
      },
    });

    registerTool({
      name: 'ultraapp_answer',
      description:
        'Submit an answer to the current interview question. Either pick `value` (one of the option values from the latest question) or pass `freeform` text — both can be used together for "selected X with caveat".',
      parameters: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          value: { type: 'string', description: 'Selected option value (empty string for freeform-only)' },
          freeform: { type: 'string', description: 'Optional free-form text answer' },
        },
        required: ['runId', 'value'],
      },
      execute: async (_id, args) => {
        const ua = getManager().getUltraappManager();
        await ua.submitAnswer(args.runId as string, {
          value: args.value as string,
          freeform: args.freeform as string | undefined,
        });
        return { ok: true };
      },
    });

    registerTool({
      name: 'ultraapp_add_file',
      description:
        'Reference a local example file by absolute path (under $HOME or /tmp; symlinks and dotfiles rejected). Use this to attach reference inputs the interview can extract metadata from. For binary uploads from a browser, use the dashboard.',
      parameters: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          absolutePath: { type: 'string', description: 'Absolute path under $HOME or /tmp' },
        },
        required: ['runId', 'absolutePath'],
      },
      execute: async (_id, args) => {
        const ua = getManager().getUltraappManager();
        const r = await ua.addFile(args.runId as string, {
          kind: 'path',
          absolutePath: args.absolutePath as string,
        });
        return { ok: true, ...r };
      },
    });

    registerTool({
      name: 'ultraapp_spec_edit',
      description:
        'Manually edit the AppSpec via a JSON Patch (RFC 6902). Use sparingly — the interview engine produces and updates the spec automatically. Useful to correct a slot before clicking build.',
      parameters: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          patch: {
            type: 'array',
            description: 'RFC 6902 patch operations',
            items: { type: 'object' },
          },
        },
        required: ['runId', 'patch'],
      },
      execute: async (_id, args) => {
        const ua = getManager().getUltraappManager();
        await ua.applySpecEdit(args.runId as string, args.patch as never);
        return { ok: true };
      },
    });

    registerTool({
      name: 'ultraapp_build_start',
      description:
        'Enqueue a build for the run. Builds run serially. Watch ultraapp_status for transitions: queued → building → build-complete (or → deploying → done if a router is wired).',
      parameters: {
        type: 'object',
        properties: { runId: { type: 'string' } },
        required: ['runId'],
      },
      execute: async (_id, args) => {
        const ua = getManager().getUltraappManager();
        await ua.startBuild(args.runId as string);
        return { ok: true };
      },
    });

    registerTool({
      name: 'ultraapp_build_cancel',
      description:
        "Cancel a queued or in-flight build. A queued build leaves the queue; an in-flight build's workflow run is cancelled, and the build stops at its next cancellation check.",
      parameters: {
        type: 'object',
        properties: { runId: { type: 'string' } },
        required: ['runId'],
      },
      execute: async (_id, args) => {
        const ua = getManager().getUltraappManager();
        ua.cancelBuild(args.runId as string);
        return { ok: true };
      },
    });

    registerTool({
      name: 'ultraapp_feedback',
      description:
        'Submit a done-mode feedback message (after the run reaches `done`). The text is classified by Haiku into cosmetic / spec-delta / structural and routed: cosmetic runs the patcher (Opus diff + validate + auto-revert + version snapshot); spec-delta flips the run back to `interview` with a focused bootstrap; structural posts a "start fresh" suggestion. Before the run reaches `done`, the text is sent to the interview as a free-form answer instead.',
      parameters: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          text: { type: 'string', description: 'The user feedback (1+ chars)' },
        },
        required: ['runId', 'text'],
      },
      execute: async (_id, args) => {
        const ua = getManager().getUltraappManager();
        await ua.submitDoneModeMessage(args.runId as string, args.text as string);
        return { ok: true };
      },
    });

    registerTool({
      name: 'ultraapp_promote_version',
      description:
        'Make a version the one serving the app. A version deployed before is swapped in (the live one is stopped, the target restarted, the router map updated); one never deployed, such as a patched version, is built and deployed first. Requires a router to be wired (see clawo serve).',
      parameters: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
          version: { type: 'string', description: 'Target version like "v1", "v2"' },
        },
        required: ['runId', 'version'],
      },
      execute: async (_id, args) => {
        const ua = getManager().getUltraappManager();
        const r = await ua.promoteVersion(args.runId as string, args.version as string);
        return r;
      },
    });

    registerTool({
      name: 'ultraapp_start_container',
      description:
        'Start the deployed container for a run (e.g., after `ultraapp_stop_container` or after orchestrator restart with a stopped container). Re-registers the slug on the router.',
      parameters: {
        type: 'object',
        properties: { runId: { type: 'string' } },
        required: ['runId'],
      },
      execute: async (_id, args) => {
        const ua = getManager().getUltraappManager();
        const r = await ua.startContainer(args.runId as string);
        return r;
      },
    });

    registerTool({
      name: 'ultraapp_stop_container',
      description:
        'Stop the deployed container and deregister the slug from the router. URL returns 404 until ultraapp_start_container.',
      parameters: {
        type: 'object',
        properties: { runId: { type: 'string' } },
        required: ['runId'],
      },
      execute: async (_id, args) => {
        const ua = getManager().getUltraappManager();
        const r = await ua.stopContainer(args.runId as string);
        return r;
      },
    });

    registerTool({
      name: 'ultraapp_delete',
      description:
        'Delete a run completely: stops the container, removes the image, deregisters the slug, and removes the on-disk run dir at ~/.claw-orchestrator/ultraapps/<runId>/. Irreversible.',
      parameters: {
        type: 'object',
        properties: { runId: { type: 'string' } },
        required: ['runId'],
      },
      execute: async (_id, args) => {
        const ua = getManager().getUltraappManager();
        const r = await ua.deleteRun(args.runId as string);
        return r;
      },
    });
  },
};

export default plugin;
