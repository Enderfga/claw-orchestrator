/**
 * Agent Client Protocol (ACP) adapter — claw-orchestrator as an ACP *agent*.
 *
 * ACP is the editor↔coding-agent standard (Zed, JetBrains, Neovim, Emacs, the
 * VS Code ACP extension all speak it as clients; `dsh`'s `subagent-acp` provider
 * spawns an arbitrary ACP server as a subagent). Every agent in the ecosystem is
 * a single agent; this one is a fleet, so pointing any of those clients at it
 * gives them a cross-engine session they cannot get anywhere else.
 *
 * This module is the protocol adapter only — it owns translation, not transport.
 * `bin/acp-server.ts` supplies the stdio stream and a stderr-only logger. The
 * split, the module-private structural `SessionManagerLike`, and the
 * "exported pure helpers, testable without a process" shape all mirror
 * `src/openai-compat.ts`, which is the same kind of adapter over the same
 * manager.
 *
 * Built against **stable ACP v1** (`@agentclientprotocol/sdk` 1.3.0). ACP v2 is
 * a published draft whose wire protocol may change incompatibly in any SDK
 * release, so it is deliberately not used.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import * as acp from '@agentclientprotocol/sdk';

import { ACP_SESSION_PREFIX } from './constants.js';
import type { Logger } from './logger.js';
import { FALLBACK_MODEL, getContextWindow, getModelList, resolveEngineAndModel } from './models.js';
import type {
  CouncilConfig,
  CouncilEvent,
  CouncilSession,
  EngineType,
  McpServerSpec,
  PermissionMode,
  StreamEvent,
} from './types.js';
import { turnStreamMapper } from './turn-stream.js';
import { turnWritesWorkspace } from './workspace-lock.js';

// ─── Manager surface ────────────────────────────────────────────────────────

/**
 * The shape ultraplan and ultrareview status calls have in common.
 *
 * They are separate result types upstream (`plan` vs `findings`), but this
 * adapter polls them identically, so one optional-superset avoids branching the
 * poll loop on which mode is running.
 */
interface OrchestrationSnapshot {
  status: string;
  plan?: string;
  findings?: string;
  error?: string;
}

/** The part of a live `Council` this adapter listens to. */
interface CouncilEmitter {
  on(event: string, cb: (e: CouncilEvent) => void): unknown;
}

/**
 * SessionManager-like interface to avoid circular imports.
 *
 * Structural, so the real `SessionManager` satisfies it without declaring
 * anything, and a test can pass a small object literal. Same technique as
 * `openai-compat.ts`.
 */
interface SessionManagerLike {
  startSession(config: Record<string, unknown>): Promise<{ name: string }>;
  sendMessage(
    name: string,
    message: string,
    options?: {
      onChunk?: (chunk: string) => void;
      onEvent?: (event: { type: string; tool?: { name?: string; input?: unknown }; result?: string }) => void;
    },
  ): Promise<{ output: string; sessionId?: string; images?: Array<{ path: string }>; error?: string }>;
  stopSession(name: string, opts?: { keepPersisted?: boolean }): Promise<void>;
  /** Whether the session is live in memory; one idle past the manager's TTL is not. */
  hasSession?(name: string): boolean;
  /** The sessions on disk that can be resumed by name; see `session/resume`. */
  listPersistedSessions?(): Array<{
    name: string;
    cwd: string;
    engine?: EngineType;
    model?: string;
    lastActivity: number;
  }>;
  getStatus?(name: string): { stats: { contextPercent?: number } };
  getCost?(name: string): { totalUsd?: number };

  councilStart?(task: string, config: CouncilConfig): Promise<CouncilSession>;
  councilStatus?(id: string): CouncilSession | undefined;
  councilAbort?(id: string): void;
  councilAccept?(id: string): Promise<unknown>;
  councilReject?(id: string, feedback: string): Promise<unknown>;
  getCouncil?(id: string): CouncilEmitter | undefined;

  ultraplanStart?(task: string, opts?: { model?: string; cwd?: string; timeout?: number }): Promise<{ id: string }>;
  ultraplanStatus?(id: string): OrchestrationSnapshot | undefined;
  ultrareviewStart?(cwd: string, opts?: { focus?: string; agentCount?: number }): Promise<{ id: string }>;
  ultrareviewStatus?(id: string): OrchestrationSnapshot | undefined;
  /** A run's forum posts (`list`: id, author, title, …); throws for a run with no forum. */
  workflowForum?(args: { runId: string; action: 'list' }): unknown;
}

// ─── Modes ──────────────────────────────────────────────────────────────────

/**
 * Session modes advertised to the client.
 *
 * This is the natural home for "what shape of orchestration should this turn
 * use", and it is the whole point of this agent: a single-engine agent has
 * nothing to put here.
 *
 * Whether a client surfaces them is up to the client, though — measured against
 * the VS Code ACP extension 0.2.0, which renders config options but not modes.
 * So every mode also gets a slash command; see ACP_MODE_COMMANDS.
 */
export const ACP_MODES: acp.SessionMode[] = [
  {
    id: 'single',
    name: 'Single agent',
    description: 'One engine answers the turn. The default, and the fastest.',
  },
  {
    id: 'council',
    name: 'Council',
    description: 'Several engines debate in isolated git worktrees and vote on a result.',
  },
  {
    id: 'ultraplan',
    name: 'Ultraplan',
    description: 'Long-horizon planning pass; produces a plan rather than edits.',
  },
  {
    id: 'ultrareview',
    name: 'Ultrareview',
    description: 'Parallel reviewers sweep the working tree and a synthesis pass merges findings.',
  },
];

export const ACP_DEFAULT_MODE = 'single';

/**
 * Council defaults for the ACP path, deliberately far below the library's own.
 *
 * `getDefaultCouncilConfig` is tuned for a long unattended run: three agents,
 * fifteen rounds, a thirty-minute per-agent timeout, and one session spawned per
 * agent *per round*. Behind an editor turn that is the wrong shape entirely — a
 * client is waiting — so the ACP path uses two agents on distinct engines and
 * three rounds. It also names engines explicitly rather than inheriting the
 * library defaults, which still reference the retired Gemini CLI.
 */
export const ACP_COUNCIL_MAX_ROUNDS = 3;
const ACP_COUNCIL_AGENTS = [
  {
    name: 'Builder',
    emoji: '🟠',
    engine: 'claude' as EngineType,
    persona:
      'You are an implementation engineer. Propose the smallest correct change that satisfies the task, and say plainly what you are unsure of rather than papering over it.',
  },
  {
    name: 'Critic',
    emoji: '🟢',
    engine: 'codex' as EngineType,
    persona:
      'You are an independent quality gate. Do not assume the other agent is right — look for cases where the proposal breaks, and give either a blocking issue list or a reasoned approval.',
  },
];

/** How often the poll-only orchestrations are checked, and how long they may run. */
const ACP_POLL_INTERVAL_MS = 3_000;
const ACP_POLL_TIMEOUT_MS = 1_800_000;

/**
 * How often, and for how long, to look for a council's live handle before
 * leaving it to the slow poll. The kernel publishes it within a tick or two of
 * the start, so the window only bounds a manager that never does.
 */
const ACP_COUNCIL_ATTACH_INTERVAL_MS = 20;
const ACP_COUNCIL_ATTACH_WINDOW_MS = 10_000;

/**
 * Slash commands offered once a council run is parked at its human gate.
 *
 * Neither one merges anything: the agents merge their own work into the main
 * branch during the rounds. Accepting cleans up after them; rejecting records
 * feedback for another attempt.
 */
export const ACP_COUNCIL_COMMANDS = [
  {
    name: 'council_accept',
    description:
      'Accept the council result: keep what the agents merged into the main branch and remove the council worktrees, branches and plan.md.',
  },
  {
    name: 'council_reject',
    description:
      'Reject the council result: rewrite plan.md with the text after the command as feedback. The worktrees are kept for a retry.',
  },
];

/**
 * One slash command per mode, so modes are reachable in clients that do not
 * render the mode picker.
 *
 * `session/new` returns the mode list and ACP defines `session/set_mode`, but
 * whether a client surfaces either is up to the client — the VS Code ACP
 * extension renders config options and not modes, so without these the
 * orchestration modes would be unreachable there. Text after the command runs
 * immediately in that mode, which is a better interaction than a picker anyway:
 * `/council fix the failing test` is one step, not three.
 */
export const ACP_MODE_COMMANDS = ACP_MODES.map((mode) => ({
  name: mode.id,
  description: `${mode.description} Text after the command runs in this mode straight away.`,
}));

// ─── Config options ─────────────────────────────────────────────────────────

export const ACP_CONFIG_MODEL = 'model';
export const ACP_CONFIG_PERMISSION = 'permission';

/** Human-facing group label per engine, used by the model selector. */
const ENGINE_LABELS: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  'codex-app': 'Codex (app-server)',
  agy: 'Antigravity',
  grok: 'Grok Build',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  custom: 'Custom',
  acp: 'ACP agent',
  a2a: 'A2A agent',
};

/**
 * Engines kept out of the picker.
 *
 * `gemini` still works for callers that already name it, but it is a legacy
 * engine — the Gemini CLI is sunset and superseded by Antigravity — so offering
 * it in a new user-facing selector would be advertising a dead end.
 *
 * `opencode` is absent for a different reason: its models are open-ended
 * `provider/model` strings, so the registry holds none to enumerate, and
 * `resolveEngineAndModel` never routes a model to it — a `provider/model`
 * string resolves to the claude engine. This agent therefore cannot open an
 * opencode session at all. `acp` and `a2a` are hidden because such an agent picks
 * its own model.
 */
const HIDDEN_ENGINES = new Set<string>(['gemini', 'acp', 'a2a']);

/**
 * The cross-engine model selector, grouped by engine.
 *
 * This is the cheapest thing that is impossible for a single-engine ACP agent:
 * one dropdown in the editor holding Claude, GPT, Antigravity and Grok models
 * at once. The values come from the shared registry in `models.ts`, so a model
 * added there shows up here with no extra wiring.
 */
export function buildModelConfigOption(currentModel: string): acp.SessionConfigOption {
  const groups = new Map<string, acp.SessionConfigSelectOption[]>();
  for (const entry of getModelList().data) {
    const { engine } = resolveEngineAndModel(entry.id);
    if (HIDDEN_ENGINES.has(engine)) continue;
    const bucket = groups.get(engine) ?? [];
    bucket.push({ value: entry.id, name: entry.id, description: entry.owned_by });
    groups.set(engine, bucket);
  }

  return {
    type: 'select',
    id: ACP_CONFIG_MODEL,
    name: 'Model',
    description: 'Model for this session. Switching model switches engine with it.',
    category: 'model',
    currentValue: currentModel,
    options: [...groups.entries()].map(([engine, options]) => ({
      group: engine,
      name: ENGINE_LABELS[engine] ?? engine,
      options,
    })),
  };
}

/** The permission modes the selector offers, and the only ones a client may set. */
export const ACP_PERMISSION_MODES: readonly PermissionMode[] = ['plan', 'acceptEdits', 'bypassPermissions'];

/**
 * Permission selector.
 *
 * ACP has `session/request_permission` for asking the user mid-turn, but nothing
 * in this codebase can surface such a request: permission is resolved once into
 * engine CLI flags at session start, and `permissionPromptTool` routes to an MCP
 * tool the caller hosts rather than back through the manager. Offering a
 * per-turn prompt we cannot honour would be worse than saying so, so the choice
 * is made up-front instead — which also suits `dsh-subagent-acp`, whose default
 * is to auto-reject permission requests.
 */
export function buildPermissionConfigOption(current: PermissionMode): acp.SessionConfigOption {
  return {
    type: 'select',
    id: ACP_CONFIG_PERMISSION,
    name: 'Permission',
    description: 'How much the agent may do without asking. Chosen up-front, not per turn.',
    currentValue: current,
    options: [
      { value: 'plan', name: 'Plan (read-only)', description: 'Investigate and propose; never writes.' },
      { value: 'acceptEdits', name: 'Accept edits', description: 'May edit files in the workspace.' },
      { value: 'bypassPermissions', name: 'Full access', description: 'No prompts. Use in trusted workspaces.' },
    ],
  };
}

// ─── Session state ──────────────────────────────────────────────────────────

interface AcpSessionState {
  /** Name of the underlying orchestrator session. */
  name: string;
  cwd: string;
  model: string;
  engine: EngineType;
  permissionMode: PermissionMode;
  /** The client's MCP servers, given to the engine session every time it starts. */
  mcpServers?: Record<string, McpServerSpec>;
  modeId: string;
  /** Settles the in-flight prompt as cancelled; see `cancel()`. */
  cancelInFlight?: () => void;
  /** Council run parked at its human gate, awaiting /council_accept or /council_reject. */
  parkedCouncilId?: string;
}

/**
 * What holds a session on `engine` to the selector's permission. `plan` is the
 * engine's plan mode where it has one that refuses writes (Claude Code, agy,
 * grok, Cursor, an ACP agent); on an engine that takes no permission mode
 * (Codex, the legacy gemini engine) it is the engine's read-only sandbox too.
 */
function permissionFields(
  engine: EngineType,
  permissionMode: PermissionMode,
): { permissionMode: PermissionMode; sandboxMode?: 'read-only' } {
  const sandboxed = permissionMode === 'plan' && turnWritesWorkspace({ engine, permissionMode });
  return { permissionMode, ...(sandboxed ? { sandboxMode: 'read-only' as const } : {}) };
}

/** The config the engine session of an ACP session starts with, whenever it starts. */
function engineSessionConfig(state: AcpSessionState): Record<string, unknown> {
  return {
    name: state.name,
    cwd: state.cwd,
    engine: state.engine,
    model: state.model,
    ...permissionFields(state.engine, state.permissionMode),
    ...(state.mcpServers ? { mcpServers: state.mcpServers } : {}),
  };
}

/**
 * The MCP servers of a client's `session/new` or `session/resume` as the
 * session's `mcpServers`: a stdio server (`command`, `args`, `env` as name and
 * value pairs) as `{ command, args, env }`, an HTTP or SSE one as
 * `{ url, headers, transport }`. Undefined for none. Two servers of one name,
 * and MCP over ACP, which this agent does not declare, are refused; the
 * session layer checks the rest, and an engine that cannot take a server
 * fails the session with its reason.
 */
export function acpClientMcpServers(list: unknown): Record<string, McpServerSpec> | undefined {
  if (list === undefined || list === null) return undefined;
  if (!Array.isArray(list)) throw acp.RequestError.invalidParams('mcpServers must be a list');
  const pairs = (v: unknown, what: string): Record<string, string> => {
    if (v === undefined || v === null) return {};
    if (!Array.isArray(v)) throw acp.RequestError.invalidParams(`${what} must be a list of name and value pairs`);
    return Object.fromEntries(
      v.map((p) => {
        const { name, value } = (p ?? {}) as { name?: unknown; value?: unknown };
        if (typeof name !== 'string' || typeof value !== 'string') {
          throw acp.RequestError.invalidParams(`${what} must be a list of name and value pairs`);
        }
        return [name, value];
      }),
    );
  };
  const out: Record<string, McpServerSpec> = {};
  for (const entry of list) {
    const s = (entry ?? {}) as Record<string, unknown>;
    const name = s.name;
    if (typeof name !== 'string' || !name) throw acp.RequestError.invalidParams('an MCP server needs a name');
    if (name in out) throw acp.RequestError.invalidParams(`two MCP servers are named ${name}`);
    if (s.type === 'http' || s.type === 'sse') {
      const headers = pairs(s.headers, `mcpServers ${name}: headers`);
      out[name] = {
        url: s.url as string,
        ...(Object.keys(headers).length ? { headers } : {}),
        transport: s.type,
      };
    } else if (s.type === undefined || s.type === 'stdio') {
      const env = pairs(s.env, `mcpServers ${name}: env`);
      out[name] = {
        command: s.command as string,
        ...(Array.isArray(s.args) && s.args.length ? { args: s.args as string[] } : {}),
        ...(Object.keys(env).length ? { env } : {}),
      };
    } else {
      throw acp.RequestError.invalidParams(
        `mcpServers ${name}: a ${String(s.type)} MCP server is not supported; this agent takes stdio, http and sse`,
      );
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** Parse a leading slash command out of a prompt. */
export function parseSlashCommand(message: string): { name: string; rest: string } | null {
  const match = /^\/([a-z_]+)\s*([\s\S]*)$/.exec(message.trim());
  return match ? { name: match[1], rest: match[2].trim() } : null;
}

/** `session/new` ids are ours to mint; keep them short, opaque and prefixed. */
function mintSessionId(): string {
  return `${ACP_SESSION_PREFIX}${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

/** Concatenate the text blocks of a prompt into one user message. */
export function flattenPromptContent(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  const parts: string[] = [];
  for (const block of blocks) {
    const b = block as { type?: string; text?: string; uri?: string; name?: string };
    if (b?.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    // A resource link is flattened to a textual reference the model may open
    // with its own tools; we do not fetch it on the model's behalf.
    else if (b?.type === 'resource_link' && b.uri) parts.push(`[resource_link name=${b.name ?? ''} uri=${b.uri}]`);
  }
  return parts.join('');
}

// ─── Agent ──────────────────────────────────────────────────────────────────

export interface AcpAgentOptions {
  /** Model for a session that does not pick one. */
  defaultModel?: string;
  /** Permission mode for a session that does not pick one. */
  defaultPermissionMode?: PermissionMode;
  logger?: Logger;
}

/**
 * Build the ACP agent over a SessionManager.
 *
 * Returns the configured `AgentApp` without connecting it, so a test can drive
 * the handlers directly and `bin/acp-server.ts` owns the stdio stream.
 */
export function createAcpAgent(manager: SessionManagerLike, options: AcpAgentOptions = {}): acp.AgentApp {
  const sessions = new Map<string, AcpSessionState>();
  const defaultModel = options.defaultModel || FALLBACK_MODEL;
  const defaultPermissionMode: PermissionMode = options.defaultPermissionMode || 'acceptEdits';
  const log = options.logger;

  const stateFor = (sessionId: string): AcpSessionState => {
    const state = sessions.get(sessionId);
    if (!state) throw acp.RequestError.invalidParams(`Unknown session: ${sessionId}`);
    return state;
  };

  return acp
    .agent({ name: 'claw-orchestrator' })

    .onRequest('initialize', () => ({
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        // `session/load` must replay the whole conversation to the client, and no
        // engine here hands its history back in a form that can be replayed.
        // `session/resume` reattaches without replay: the session layer keeps
        // each engine's own resume handle (Claude session id, codex thread id,
        // agy conversation id, opencode session id) under the ACP session id.
        loadSession: false,
        sessionCapabilities: { resume: {}, list: {} },
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        // The client's MCP servers go to the engine session (`mcpServers`): stdio on every engine
        // that takes them, HTTP and SSE where the engine does; one it cannot take fails the session.
        mcpCapabilities: { http: true, sse: true },
      },
    }))

    .onRequest('authenticate', () => ({}))

    .onRequest('session/new', async (ctx) => {
      const cwd = ctx.params.cwd;
      if (!cwd || !cwd.startsWith('/')) {
        throw acp.RequestError.invalidParams('cwd must be an absolute path');
      }
      const sessionId = mintSessionId();
      const { engine, model } = resolveEngineAndModel(defaultModel);
      const state: AcpSessionState = {
        name: sessionId,
        cwd,
        model,
        engine,
        permissionMode: defaultPermissionMode,
        mcpServers: acpClientMcpServers(ctx.params.mcpServers),
        modeId: ACP_DEFAULT_MODE,
      };

      await manager.startSession(engineSessionConfig(state));

      sessions.set(sessionId, state);
      log?.info(`session/new ${sessionId} engine=${engine} model=${model} cwd=${cwd}`);

      // Advertise the mode commands once the client knows this session exists.
      // Notifying before returning would reference a sessionId the client has
      // not been told about yet, so this is deferred past the response write.
      setTimeout(() => {
        void ctx.client
          .notify('session/update', {
            sessionId,
            update: { sessionUpdate: 'available_commands_update', availableCommands: ACP_MODE_COMMANDS },
          })
          .catch(() => {});
      }, 0);

      return {
        sessionId,
        modes: { currentModeId: ACP_DEFAULT_MODE, availableModes: ACP_MODES },
        configOptions: [buildModelConfigOption(model), buildPermissionConfigOption(defaultPermissionMode)],
      } as acp.NewSessionResponse;
    })

    .onRequest('session/resume', async (ctx) => {
      const { sessionId, cwd } = ctx.params;
      const mcpServers = acpClientMcpServers(ctx.params.mcpServers);
      const live = sessions.get(sessionId);
      if (live) {
        // Servers other than the ones it runs with start the engine session again with them.
        if (ctx.params.mcpServers !== undefined && JSON.stringify(mcpServers) !== JSON.stringify(live.mcpServers)) {
          live.mcpServers = mcpServers;
          await manager.stopSession(live.name, { keepPersisted: true }).catch(() => {});
          await manager.startSession(engineSessionConfig(live));
        } else await ensureEngineSession(manager, live, log);
        return {
          modes: { currentModeId: live.modeId, availableModes: ACP_MODES },
          configOptions: [buildModelConfigOption(live.model), buildPermissionConfigOption(live.permissionMode)],
        } as acp.ResumeSessionResponse;
      }
      const saved = sessionId.startsWith(ACP_SESSION_PREFIX)
        ? manager.listPersistedSessions?.().find((p) => p.name === sessionId)
        : undefined;
      if (!saved) throw acp.RequestError.invalidParams(`Unknown session: ${sessionId}`);
      // The engines keep conversations per working directory; resuming from
      // another one would start a new conversation under the old id.
      if (saved.cwd !== cwd) {
        throw acp.RequestError.invalidParams(`Session ${sessionId} belongs to ${saved.cwd}, not ${cwd}`);
      }
      const engine = saved.engine ?? 'claude';
      const model = saved.model ?? resolveEngineAndModel(defaultModel).model;

      // Started by name, the session layer resumes the engine's own conversation.
      const state: AcpSessionState = {
        name: sessionId,
        cwd,
        model,
        engine,
        permissionMode: defaultPermissionMode,
        mcpServers,
        modeId: ACP_DEFAULT_MODE,
      };
      await manager.startSession(engineSessionConfig(state));
      sessions.set(sessionId, state);
      log?.info(`session/resume ${sessionId} engine=${engine} model=${model} cwd=${cwd}`);

      setTimeout(() => {
        void ctx.client
          .notify('session/update', {
            sessionId,
            update: { sessionUpdate: 'available_commands_update', availableCommands: ACP_MODE_COMMANDS },
          })
          .catch(() => {});
      }, 0);

      return {
        modes: { currentModeId: ACP_DEFAULT_MODE, availableModes: ACP_MODES },
        configOptions: [buildModelConfigOption(model), buildPermissionConfigOption(defaultPermissionMode)],
      } as acp.ResumeSessionResponse;
    })

    .onRequest('session/list', (ctx) => {
      const cwd = ctx.params.cwd ?? undefined;
      const listed = (manager.listPersistedSessions?.() ?? [])
        .filter((p) => p.name.startsWith(ACP_SESSION_PREFIX) && (!cwd || p.cwd === cwd))
        .sort((a, b) => b.lastActivity - a.lastActivity)
        .map((p) => ({ sessionId: p.name, cwd: p.cwd, updatedAt: new Date(p.lastActivity).toISOString() }));
      return { sessions: listed } as acp.ListSessionsResponse;
    })

    .onRequest('session/set_mode', (ctx) => {
      const state = stateFor(ctx.params.sessionId);
      const mode = ACP_MODES.find((m) => m.id === ctx.params.modeId);
      if (!mode) throw acp.RequestError.invalidParams(`Unknown mode: ${ctx.params.modeId}`);
      state.modeId = mode.id;
      return {};
    })

    .onRequest('session/set_config_option', async (ctx) => {
      const state = stateFor(ctx.params.sessionId);
      const value = String(ctx.params.value ?? '');

      if (ctx.params.configId === ACP_CONFIG_MODEL) {
        const { engine, model } = resolveEngineAndModel(value);
        // Engine is fixed at spawn time, so a model that changes engine has to
        // be a new underlying session; the old engine's conversation cannot carry
        // over. On the same engine the restart resumes it. The ACP session id is
        // unaffected either way.
        await manager.stopSession(state.name, { keepPersisted: engine === state.engine }).catch(() => {});
        await manager.startSession(engineSessionConfig({ ...state, engine, model }));
        state.engine = engine;
        state.model = model;
      } else if (ctx.params.configId === ACP_CONFIG_PERMISSION) {
        // The value goes straight into engine CLI flags, so only the modes the
        // selector offers are accepted.
        if (!ACP_PERMISSION_MODES.includes(value as PermissionMode)) {
          throw acp.RequestError.invalidParams(
            `Unknown permission mode: ${value}. Expected one of ${ACP_PERMISSION_MODES.join(', ')}`,
          );
        }
        state.permissionMode = value as PermissionMode;
        await manager.stopSession(state.name, { keepPersisted: true }).catch(() => {});
        await manager.startSession(engineSessionConfig(state));
      } else {
        throw acp.RequestError.invalidParams(`Unknown config option: ${ctx.params.configId}`);
      }

      return {
        configOptions: [buildModelConfigOption(state.model), buildPermissionConfigOption(state.permissionMode)],
      };
    })

    .onRequest('session/prompt', async (ctx) => {
      const state = stateFor(ctx.params.sessionId);
      const sessionId = ctx.params.sessionId;

      const message = flattenPromptContent(ctx.params.prompt);
      if (!message.trim()) throw acp.RequestError.invalidParams('Prompt contained no text content');

      const emit = (update: Record<string, unknown>) => ctx.client.notify('session/update', { sessionId, update });
      const say = (text: string) => emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });

      // A parked council owns the turn until it is accepted or rejected: any
      // other prompt would start a second run over the same worktrees.
      const command = parseSlashCommand(message);
      const parked = await resolveParkedCouncil(manager, state, command, say, emit);
      if (parked === 'blocked') {
        // A parked council owns the turn: falling through here started a second
        // `councilStart` over the worktrees and branches the parked one holds.
        await say(
          'A council result is waiting on you. Run `/council_accept` to keep what the agents merged and ' +
            'remove the council worktrees, or `/council_reject [reason]` to write your feedback into plan.md. ' +
            'Nothing else can run until then.',
        );
        return { stopReason: 'end_turn' as const };
      }
      if (parked === 'decided') return { stopReason: 'end_turn' as const };
      if (command && command.name.startsWith('council_')) {
        throw acp.RequestError.invalidParams('No council is awaiting a decision.');
      }

      // `/council`, `/ultraplan`, … switch mode, and run the rest of the line in
      // it when there is one. This is the only way to reach a mode in a client
      // that does not render the picker.
      let task = message;
      if (command && ACP_MODES.some((m) => m.id === command.name)) {
        state.modeId = command.name;
        await emit({ sessionUpdate: 'current_mode_update', currentModeId: command.name });
        if (!command.rest) {
          const mode = ACP_MODES.find((m) => m.id === command.name);
          await say(`Switched to **${mode?.name}**. ${mode?.description ?? ''}`);
          return { stopReason: 'end_turn' as const };
        }
        task = command.rest;
      }

      if (state.modeId === 'council') {
        return runCouncilMode(manager, state, sessionId, task, emit, say, log);
      }
      if (state.modeId === 'ultraplan' || state.modeId === 'ultrareview') {
        return runPollingMode(manager, state, task, emit, say);
      }

      // There is no mid-turn cancel in the session layer, so cancellation is
      // modelled here: the prompt races a settle-on-cancel promise, and the
      // underlying session is torn down separately. The turn returns promptly
      // even though the engine subprocess may take a moment longer to die.
      let cancelled = false;
      const cancelSignal = new Promise<'cancelled'>((resolve) => {
        state.cancelInFlight = () => {
          cancelled = true;
          resolve('cancelled');
        };
      });

      // `sendMessage` reports the whole answer as its return value AND streams it
      // through `onChunk` for engines that have a delta channel. Emitting both
      // would send the answer twice, so the final block is only emitted when
      // nothing streamed — which is the case for one-shot wrappers.
      let streamedChars = 0;
      // Tool calls in every engine's shape; a call the engine gives an id is closed by its result.
      const toolEvents = turnStreamMapper();

      const send = () =>
        manager.sendMessage(state.name, task, {
          onChunk: (chunk: string) => {
            if (cancelled || !chunk) return;
            streamedChars += chunk.length;
            void ctx.client.notify('session/update', {
              sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } },
            });
          },
          onEvent: (event) => {
            if (cancelled) return;
            const e = toolEvents(event as StreamEvent);
            if (!e || e.event === 'text') return;
            const a = e.data;
            const callId = a.id
              ? `${sessionId}-${a.source ? `${a.source}-` : ''}${a.id}`
              : `${sessionId}-${a.name}-${Date.now()}`;
            if (e.event === 'tool_use' && a.name) {
              const input = a.input;
              void ctx.client.notify('session/update', {
                sessionId,
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: callId,
                  title: a.source ? `${a.source}: ${a.name}` : a.name,
                  kind: 'other',
                  status: 'in_progress',
                  rawInput: (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<
                    string,
                    unknown
                  >,
                },
              });
            } else if (e.event === 'tool_result' && a.id && a.name) {
              void ctx.client.notify('session/update', {
                sessionId,
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: callId,
                  status: a.isError ? 'failed' : 'completed',
                },
              });
            }
          },
        });
      // A cancel that lands while a dropped session is being restarted must not
      // still send the prompt once the restart finishes.
      const turn = ensureEngineSession(manager, state, log).then(() => (cancelled ? undefined : send()));

      try {
        const raced = await Promise.race([turn, cancelSignal]);
        if (raced === 'cancelled') return { stopReason: 'cancelled' };

        // Engines that never stream (one-shot wrappers with no delta channel)
        // still have to deliver something, and the text stream is the only
        // channel some consumers read — dsh's ACP subagent collects nothing else.
        const output = (raced as { output: string }).output ?? '';
        if (output && streamedChars === 0) {
          await ctx.client.notify('session/update', {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: output } },
          });
        }
        await emitImages((raced as { images?: Array<{ path: string }> }).images, emit);
        await emitUsage(manager, state, emit);
        if (cancelled) return { stopReason: 'cancelled' };
        // A turn that failed part-way (the engine died, a spend cap) returns what it had, with the error beside it.
        const { error } = raced as { error?: string };
        if (error) throw new Error(error);
        return { stopReason: 'end_turn' };
      } catch (err) {
        if (cancelled) return { stopReason: 'cancelled' };
        throw err;
      } finally {
        state.cancelInFlight = undefined;
      }
    })

    .onNotification('session/cancel', (ctx) => {
      const state = sessions.get(ctx.params.sessionId);
      if (!state) return;
      cancelAcpTurn(manager, state, log);
    });
}

/** Larger images are named by path only, to keep a session/update frame bounded. */
const ACP_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/**
 * Send the images an engine generated this turn (Codex image generation).
 *
 * Each one is named by its path in a text chunk — a client that does not
 * render images still learns where the file is — and then sent as an image
 * content block when it is small enough. A file that cannot be read is named
 * and skipped.
 */
export async function emitImages(
  images: Array<{ path: string }> | undefined,
  emit: (update: Record<string, unknown>) => Promise<unknown>,
): Promise<void> {
  for (const image of images ?? []) {
    await emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `\n\nImage: ${image.path}\n` } });
    const mimeType = IMAGE_MIME[path.extname(image.path).toLowerCase()];
    if (!mimeType) continue;
    try {
      if (fs.statSync(image.path).size > ACP_MAX_IMAGE_BYTES) continue;
      const data = fs.readFileSync(image.path).toString('base64');
      await emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', data, mimeType } });
    } catch {
      /* named above; an unreadable file is not worth failing the turn */
    }
  }
}

/**
 * Cancel the turn this ACP session has in flight, if it has one.
 *
 * Returns whether anything was torn down. The guard is the point: the teardown
 * destroys and recreates the engine process, which is not free, and an idle
 * session has nothing to cancel. The restart keeps the persisted resume handle,
 * so the conversation continues once the engine has reported one.
 */
export function cancelAcpTurn(manager: SessionManagerLike, state: AcpSessionState, log?: Logger): boolean {
  const cancelInFlight = state.cancelInFlight;
  if (!cancelInFlight) return false;
  cancelInFlight();
  // Best-effort teardown: the session is stopped and started again, not
  // interrupted (`interruptSession`), so the engine process is destroyed rather
  // than the turn stopped in place. The persisted resume handle is kept, so the
  // restart rejoins the engine's conversation once the engine has reported one.
  void manager
    .stopSession(state.name, { keepPersisted: true })
    .then(() => manager.startSession(engineSessionConfig(state)))
    .catch((err) => log?.warn(`cancel teardown failed for ${state.name}: ${String(err)}`));
  return true;
}

/**
 * Start the underlying session again if the manager has dropped it.
 *
 * SessionManager stops a session idle past its TTL and keeps only the persisted
 * resume handle, while the ACP session outlives it here. Starting it again by
 * name resumes the engine's conversation, so the client sees the same session
 * carry on rather than a "not found".
 */
async function ensureEngineSession(manager: SessionManagerLike, state: AcpSessionState, log?: Logger): Promise<void> {
  if (!manager.hasSession || manager.hasSession(state.name)) return;
  log?.info(`restarting ${state.name}: the session layer dropped it while idle`);
  await manager.startSession(engineSessionConfig(state));
}

// ─── Orchestration modes ────────────────────────────────────────────────────

type Emit = (update: Record<string, unknown>) => Promise<void>;
type Say = (text: string) => Promise<void>;

/**
 * Run a council behind one ACP turn.
 *
 * The council emits progress on an EventEmitter and parks at a human gate rather
 * than finishing, so the translation is not a straight pipe:
 *
 * - Each agent becomes a `tool_call` the client can collapse, so an editor shows
 *   who is thinking and how far along they are.
 * - Agent deltas are buffered per agent and delivered on that agent's
 *   `tool_call_update`, NOT streamed into `agent_message_chunk`. Several agents
 *   speak at once, and a consumer that only reads the text stream — `dsh`'s ACP
 *   subagent reads nothing else — would receive them interleaved into one
 *   unreadable blob.
 * - Only the synthesis reaches the text stream, which keeps that stream
 *   self-sufficient without making it a transcript of everyone at once.
 */
async function runCouncilMode(
  manager: SessionManagerLike,
  state: AcpSessionState,
  sessionId: string,
  task: string,
  emit: Emit,
  say: Say,
  log?: Logger,
): Promise<{ stopReason: 'end_turn' | 'cancelled' | 'refusal' }> {
  if (!manager.councilStart || !manager.getCouncil || !manager.councilStatus) {
    throw acp.RequestError.internalError('Council is not available on this manager');
  }

  let council: CouncilSession;
  try {
    council = await manager.councilStart(task, {
      name: 'ACP Council',
      agents: ACP_COUNCIL_AGENTS.map((a) => ({ ...a, ...permissionFields(a.engine, state.permissionMode) })),
      maxRounds: ACP_COUNCIL_MAX_ROUNDS,
      projectDir: state.cwd,
      defaultPermissionMode: state.permissionMode,
    });
  } catch (err) {
    // Only a spec the kernel refuses outright throws here. The council's own
    // guardrails run inside the run and are read back from it below.
    throw acp.RequestError.invalidParams(`Council could not start: ${(err as Error).message}`);
  }

  const buffers = new Map<string, string>();
  const toolCallId = (agent: string, round?: number) => `${sessionId}-${agent}-r${round ?? 0}`;
  const abort = () => {
    try {
      manager.councilAbort?.(council.id);
    } catch (err) {
      log?.warn(`council ${council.id} abort failed: ${String(err)}`);
    }
  };

  let cancelled = false;
  /** Why the run failed, when the council said so in an event. */
  let failure: string | undefined;
  let attach: ReturnType<typeof setInterval> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;

  const terminal = new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      // Clear here rather than after the await: the polls and the 30-minute cap
      // must stop the moment the run is over, or every council turn leaves a
      // live timer behind for the rest of the process's life.
      if (attach) clearInterval(attach);
      if (poll) clearInterval(poll);
      if (timeout) clearTimeout(timeout);
      resolve();
    };

    const onEvent = (event: CouncilEvent) => {
      if (settled) return;
      const agent = event.agent ?? 'agent';
      switch (event.type) {
        case 'round-start':
          void emit({
            sessionUpdate: 'plan',
            entries: ACP_COUNCIL_AGENTS.map((a) => ({
              content: `Round ${event.round ?? 1}: ${a.name} (${a.engine})`,
              priority: 'medium',
              status: 'in_progress',
            })),
          });
          break;
        case 'agent-start':
          buffers.set(toolCallId(agent, event.round), '');
          void emit({
            sessionUpdate: 'tool_call',
            toolCallId: toolCallId(agent, event.round),
            title: `${agent} — round ${event.round ?? 1}`,
            kind: 'think',
            status: 'in_progress',
          });
          break;
        case 'agent-chunk': {
          const id = toolCallId(agent, event.round);
          buffers.set(id, (buffers.get(id) ?? '') + (event.content ?? ''));
          break;
        }
        case 'agent-complete': {
          const id = toolCallId(agent, event.round);
          void emit({
            sessionUpdate: 'tool_call_update',
            toolCallId: id,
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: buffers.get(id) || '(no output)' } }],
          });
          break;
        }
        case 'error':
          // An event naming an agent is that agent failing its round; the
          // council carries on with the others. Only an unattributed error ends
          // the run.
          if (event.agent) {
            void emit({
              sessionUpdate: 'tool_call_update',
              toolCallId: toolCallId(agent, event.round),
              status: 'failed',
              content: [{ type: 'content', content: { type: 'text', text: event.error ?? 'failed' } }],
            });
            break;
          }
          failure = event.error;
          log?.warn(`council ${council.id} error: ${event.error ?? 'unknown'}`);
          done();
          break;
        case 'complete':
          done();
          break;
        default:
          break;
      }
    };

    // The kernel publishes the live council from inside its node, after
    // `councilStart` has returned, so the first lookup usually misses. It is
    // retried on a short interval until it finds the council; the first round
    // opens only once the worktrees are set up, so attaching this late still
    // sees every event translated above.
    //
    // The emitter is live-only with no replay buffer, and a run that finishes
    // before the listener attaches would never resolve. Reading the status is
    // the backstop; it is also how the parked state is detected, because parking
    // is a status, not an event.
    let emitter: CouncilEmitter | undefined;
    const check = () => {
      if (!emitter) {
        emitter = manager.getCouncil?.(council.id);
        emitter?.on('council-event', onEvent);
        if (emitter && attach) clearInterval(attach);
      }
      const snapshot = manager.councilStatus?.(council.id);
      if (snapshot && snapshot.status !== 'running') done();
    };
    const attachUntil = Date.now() + ACP_COUNCIL_ATTACH_WINDOW_MS;
    attach = setInterval(() => {
      check();
      if (attach && Date.now() > attachUntil) clearInterval(attach);
    }, ACP_COUNCIL_ATTACH_INTERVAL_MS);
    poll = setInterval(check, ACP_POLL_INTERVAL_MS);
    timeout = setTimeout(() => {
      abort();
      done();
    }, ACP_POLL_TIMEOUT_MS);

    state.cancelInFlight = () => {
      cancelled = true;
      done();
      abort();
    };
    check();
  });

  await terminal;
  state.cancelInFlight = undefined;
  // ACP v1 ends a cancelled prompt with `cancelled`, whatever the run reports.
  if (cancelled) return { stopReason: 'cancelled' };

  const final = manager.councilStatus(council.id);
  const reason = failure ?? final?.error ?? 'unknown error';
  if (final?.status === 'error' && !final.responses?.length) {
    // No agent ever answered: the task, the directory or the agents were
    // refused. Those are the caller's to fix, so the reason goes back as the
    // error rather than as a turn that seemed to run.
    throw acp.RequestError.invalidParams(`Council could not start: ${reason}`);
  }
  const summary = final?.finalSummary?.trim();
  if (final?.status === 'error') {
    await say(`Council failed: ${reason}${summary ? `\n\n${summary}` : ''}`);
  } else {
    await say(summary || `Council finished with status '${final?.status ?? 'unknown'}' and produced no summary.`);
  }

  // Consensus parks the run for a human decision rather than completing it, so
  // the ACP turn ends at the gate and the decision becomes a slash command.
  if (final?.status === 'awaiting_user') {
    state.parkedCouncilId = council.id;
    await emit({ sessionUpdate: 'available_commands_update', availableCommands: ACP_COUNCIL_COMMANDS });
    await say(
      '\n\nThe council reached consensus and is holding its worktrees for you. ' +
        'Send `/council_accept` to keep what the agents merged into the main branch and clean up, ' +
        'or `/council_reject <feedback>` to write your feedback into plan.md for a retry.',
    );
  }

  return { stopReason: final?.status === 'error' ? 'refusal' : 'end_turn' };
}

/**
 * A post's author as a forum listing shows it: a reserved name (`user`,
 * `orchestrator`) that the post does not speak for, by the `authority` the
 * listing returns, is marked unverified.
 */
function authorShown(from: string, authority: unknown): string {
  const reserved = from === 'user' || from === 'orchestrator';
  return reserved && typeof authority === 'string' && authority !== from ? `${from} (unverified)` : from;
}

/**
 * Run one of the poll-only orchestrations (ultraplan, ultrareview).
 *
 * Neither emits events — they return a handle and are polled — so progress is
 * reported as thought chunks: the title of each new post on the run's forum
 * (the planner's questions, each reviewer's findings) as it appears, and a dot
 * for a poll that found none. The result arrives as both a `plan` update and
 * text. Ultraplan in particular has no abort path at all, so cancelling here
 * abandons the poll rather than stopping the work.
 */
async function runPollingMode(
  manager: SessionManagerLike,
  state: AcpSessionState,
  task: string,
  emit: Emit,
  say: Say,
): Promise<{ stopReason: 'end_turn' | 'cancelled' | 'refusal' }> {
  const isPlan = state.modeId === 'ultraplan';
  const started = isPlan
    ? await manager.ultraplanStart?.(task, { cwd: state.cwd, model: state.model })
    : await manager.ultrareviewStart?.(state.cwd, { focus: task });
  if (!started) throw acp.RequestError.internalError(`Mode '${state.modeId}' is not available on this manager`);

  const readStatus = () => (isPlan ? manager.ultraplanStatus?.(started.id) : manager.ultrareviewStatus?.(started.id));

  let cancelled = false;
  state.cancelInFlight = () => {
    cancelled = true;
  };

  // The run's forum, read the way `workflow_forum list` returns it. A run with
  // no forum, or a manager that cannot list one, keeps the plain heartbeat.
  const shown = new Set<string>();
  let forumOff = !manager.workflowForum;
  const newPosts = (): string[] => {
    if (forumOff) return [];
    let list: unknown;
    try {
      list = manager.workflowForum!({ runId: started.id, action: 'list' });
    } catch {
      forumOff = true;
      return [];
    }
    const out: string[] = [];
    type Row = { id?: unknown; from?: unknown; authority?: unknown; title?: unknown };
    for (const p of Array.isArray(list) ? (list as Row[]) : []) {
      if (typeof p?.id !== 'string' || typeof p.title !== 'string' || shown.has(p.id)) continue;
      shown.add(p.id);
      out.push(typeof p.from === 'string' ? `${authorShown(p.from, p.authority)}: ${p.title}` : p.title);
    }
    return out;
  };

  const deadline = Date.now() + ACP_POLL_TIMEOUT_MS;
  let snapshot = readStatus();
  while (snapshot?.status === 'running' && Date.now() < deadline && !cancelled) {
    await new Promise((r) => setTimeout(r, ACP_POLL_INTERVAL_MS));
    snapshot = readStatus();
    const posts = newPosts();
    await emit({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: posts.length ? `\n${posts.join('\n')}\n` : '.' },
    });
  }
  state.cancelInFlight = undefined;

  if (cancelled) return { stopReason: 'cancelled' };

  const body = (isPlan ? snapshot?.plan : snapshot?.findings) ?? '';
  if (snapshot?.status === 'error' || !body) {
    await say(snapshot?.error ? `${state.modeId} failed: ${snapshot.error}` : `${state.modeId} produced no output.`);
    return { stopReason: 'refusal' };
  }

  await emit({
    sessionUpdate: 'plan',
    entries: [{ content: body.slice(0, 500), priority: 'high', status: 'completed' }],
  });
  await say(body);
  return { stopReason: 'end_turn' };
}

/**
 * What a prompt did to a parked council: nothing was parked, the prompt decided
 * it, or one is parked and the prompt was not a decision — which is a stop, not
 * a pass-through.
 */
export type ParkedCouncilOutcome = 'none' | 'decided' | 'blocked';

/** Apply `/council_accept` or `/council_reject` to a parked run. */
export async function resolveParkedCouncil(
  manager: SessionManagerLike,
  state: AcpSessionState,
  command: { name: string; rest: string } | null,
  say: Say,
  emit: Emit,
): Promise<ParkedCouncilOutcome> {
  const id = state.parkedCouncilId;
  // Three outcomes, not two. `false` used to mean both "no council is parked"
  // and "one is, but this prompt is not a decision", and the caller read both as
  // "carry on" — which in council mode started a second run over the worktrees
  // the parked one still holds.
  if (!id) return 'none';
  if (!command) return 'blocked';

  if (command.name === 'council_accept') {
    await manager.councilAccept?.(id);
    await say(
      'Council result accepted. What the agents merged into the main branch stays; ' +
        'the council worktrees, branches and plan.md have been removed.',
    );
  } else if (command.name === 'council_reject') {
    await manager.councilReject?.(id, command.rest || 'rejected via ACP');
    await say('Council result rejected. plan.md now carries your feedback, and the worktrees are kept for a retry.');
  } else {
    return 'blocked';
  }

  state.parkedCouncilId = undefined;
  // Restore the mode commands rather than clearing: the gate commands replaced
  // them while the run was parked, and an empty list would leave the client with
  // no way to reach any mode again.
  await emit({ sessionUpdate: 'available_commands_update', availableCommands: ACP_MODE_COMMANDS });
  return 'decided';
}

/**
 * Report context occupancy and cumulative cost to the client.
 *
 * ACP wants absolute token counts; the session layer exposes a percentage and a
 * window, so `used` is derived from the two. That is the honest reading — the
 * percentage is what the engines actually report, and reconstructing a token
 * count from it is lossy in the last digit but not in the shape.
 *
 * Cost is the cross-engine total, which is the number worth showing here: a
 * session that switched from Claude to Codex mid-way has spent on both, and no
 * single-engine agent can report that.
 */
async function emitUsage(manager: SessionManagerLike, state: AcpSessionState, emit: Emit): Promise<void> {
  try {
    const percent = manager.getStatus?.(state.name)?.stats?.contextPercent ?? 0;
    const size = getContextWindow(state.model);
    const cost = manager.getCost?.(state.name)?.totalUsd;
    if (!size) return;
    await emit({
      sessionUpdate: 'usage_update',
      used: Math.round((size * percent) / 100),
      size,
      ...(typeof cost === 'number' ? { cost: { amount: cost, currency: 'USD' } } : {}),
    });
  } catch {
    // Usage is decoration. A manager that cannot report it must not break a turn.
  }
}
