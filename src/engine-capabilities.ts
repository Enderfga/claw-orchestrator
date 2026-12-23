/**
 * What each engine can do, and how — read from the engine's session wrapper.
 *
 * Nothing here is a table kept by hand. Each answer is read from a session
 * object: the optional `ISession` methods it has (`askAside`, `rewind`,
 * `compactDetailed`, `setModelLive`, `deliverMidTurn`, …), the readonly fields it
 * declares (`commandStyle`, `perSendModel`, `planPerSend`, `nativeJsonSchema`,
 * `rewindTargets`, `readOnlyMode`, `forksConversation`, `asideUnavailable`), and what clawo fills in
 * where the engine has none (`capability-fallbacks.ts`, `structured-output.ts`).
 * For an engine, the object is a session the wrapper constructs and never
 * starts; for a session name, the live session. A capability a wrapper gains
 * shows here by itself.
 */

import * as os from 'node:os';
import { modeDefaults } from './clawo-config.js';
import { quotaEngines } from './engine-quota.js';
import { mcpTransports } from './mcp-servers.js';
import {
  modeRouteContext,
  resolveModeRoute,
  SOURCE_NATIVE_MODES,
  sourceKey,
  withUltracodeChild,
} from './mode-resolver.js';
import { MODE_VERBS, type ModeVerb, type NativeModes } from './modes.js';
import { delegateTarget, delegationChannels, type DelegationChannel } from './delegation.js';
import { PersistentClaudeSession } from './persistent-session.js';
import { PersistentCodexAppServerSession } from './persistent-codex-app-session.js';
import { noteEngineVersion, versionCommandOf } from './provenance.js';
import {
  ENGINE_TYPES,
  engineHasNativeConversation,
  type CustomEngineConfig,
  type EngineType,
  type ISession,
  type McpTransport,
  type PermissionMode,
  type SessionConfig,
} from './types.js';

/** How a capability is had: the engine's own, or clawo's built from what every engine has. */
export type CapabilityRoute = 'native' | 'fallback';

/** Engines whose own hooks hand a session its messages mid-turn (src/messaging/hooks.ts): agy before a model call, `codex exec` after a tool call. */
const HOOK_ENGINES: ReadonlySet<string> = new Set(['agy', 'codex']);

export interface EngineCapabilities {
  engine: EngineType;
  /** A form of the engine with capabilities of its own: a `custom` engine is `one-shot` or `persistent`. */
  variant?: string;
  /** `engine`: read from a session the wrapper constructed and did not start; `session`: the live session named. */
  source: 'engine' | 'session';
  session?: string;
  /** What the engine CLI's `--version` printed, where it could be read. */
  version?: string;
  /** The session carries its conversation from one send to the next. */
  conversation: boolean;
  /** How engine commands run: `/name args` in a message, an RPC, or not at all. */
  commands: 'text' | 'rpc' | 'none';
  /** `session_command list` can list them. */
  commandList: boolean;
  /** `engine_quota` has a reader for the engine. */
  quota: boolean;
  /**
   * `session_aside`: the engine's own; a throwaway read-only session seeded with
   * the conversation; `unsupported` on a live session that cannot have that
   * read-only session (`ISession.asideUnavailable`).
   */
  aside: CapabilityRoute | 'unsupported';
  /** What `session_rewind` takes; empty when the engine cannot rewind. */
  rewind: Array<'turns' | 'messageId' | 'files'>;
  /**
   * `session_compact`: the engine's own; a summary turn and a fresh conversation
   * seeded with it; `not-needed` on an engine that starts every send without the
   * conversation before it; `unsupported`.
   */
  compact: CapabilityRoute | 'not-needed' | 'unsupported';
  /** `jsonSchema`: taken by the engine, or asked for in the message; validated either way. */
  structuredOutput: CapabilityRoute;
  /** `plan` on a send: the engine's plan mode, or asked for in the message. */
  plan: CapabilityRoute;
  /** `model` on a send runs that turn on another model. */
  perSendModel: boolean;
  /** `session_switch_model` switches in place, without a restart. */
  liveModelSwitch: boolean;
  /** An effort switch applies in place. */
  liveEffortSwitch: boolean;
  images: boolean;
  /** `nativeGoal`: the engine's own goal loop behind the goal node. */
  nativeGoal: boolean;
  /** A message to a busy session reaches the turn in flight (`deliverMidTurn`). */
  midTurnSteering: boolean;
  /**
   * How a message from another agent (the standing forum) reaches a session of this engine while
   * it is in a turn: `steer` (into the turn, `deliverMidTurn`), `hook` (the engine's own hook hands
   * it over — before a model call or after a tool call — once `clawo hooks install` has run), or
   * `next-turn` (it waits for the turn to end, and goes in with the next one).
   */
  messagesMidTurn: 'steer' | 'hook' | 'next-turn';
  /** A session resumes a stored conversation by id. */
  resume: boolean;
  /** `forkSession` branches a resumed conversation. */
  fork: boolean;
  /** How `sandboxMode: 'read-only'` is enforced; absent where such a session is refused or not enforced. */
  readOnly?: string;
  /**
   * The media the engine generates itself and returns as files on the send
   * result (`images`, `videos`), each with how; absent where it generates none.
   */
  media?: { images?: string; videos?: string };
  /** `contextBreakdown` reads the context's size from the engine. */
  contextBreakdown: boolean;
  /**
   * The MCP server transports `mcpServers` takes; empty where the engine takes
   * none. `delegation` needs stdio. An ACP agent, described without a live
   * session, is listed with stdio only: what it adds is in its `mcpCapabilities`.
   */
  mcpServers: McpTransport[];
  /**
   * Where each mode (`src/modes.ts`) runs with `route: 'auto'`, quota aside: the
   * engine's own (`native`), a child on an engine that has it (`source`), or
   * clawo's version (`clawo`); `verified` says whether the native entry taken was
   * measured live.
   */
  modes: Partial<Record<ModeVerb, ModeCapability>>;
  /**
   * How an agent in a session of this engine delegates (`delegation`): its own
   * MCP server of delegation tools (`mcp`), `clawo delegate` from its shell
   * (`shell`), or reply blocks clawo runs between turns (`blocks`). For an
   * engine, as a writing session of it would; for a session, as it runs.
   */
  delegationChannels: DelegationChannel[];
}

/** One mode's `auto` route, as `engine_capabilities` reports it. */
export interface ModeCapability {
  route: 'native' | 'source' | 'clawo';
  engine: string;
  verified?: boolean;
}

/**
 * The route `auto` takes for each verb on an engine with these native modes:
 * the resolver's decision without a quota reading, as a send takes it. A verb
 * the resolver refuses (a route in the defaults file that cannot be taken, or no
 * route at all: a workflow with no engine to run it by name, a swarm in a
 * session that only reads) is left out. For a live session, `deniesTools`, `capped`,
 * `ownWorktree` and `ultracode` are its own: a session that denies tools calls no engine that
 * cannot hold it to that, and Claude Code's workflows run in a child with
 * `ultracode` when the session runs without it.
 */
export function autoModeRoutes(
  target: string,
  nativeModes: NativeModes | undefined,
  opts: {
    readOnly?: boolean;
    allowedEngines?: string[];
    deniesTools?: boolean;
    capped?: boolean;
    ownWorktree?: boolean;
    ultracode?: boolean;
  } = {},
): Partial<Record<ModeVerb, ModeCapability>> {
  const out: Partial<Record<ModeVerb, ModeCapability>> = {};
  const ctx = modeRouteContext(
    {
      target,
      nativeModes,
      readOnly: opts.readOnly === true,
      ...(opts.allowedEngines ? { allowedEngines: opts.allowedEngines } : {}),
      ...(opts.deniesTools ? { deniesTools: true } : {}),
      ...(opts.capped ? { capped: true } : {}),
      ...(opts.ownWorktree ? { ownWorktree: true } : {}),
    },
    modeDefaults(),
  );
  for (const verb of MODE_VERBS) {
    try {
      const resolved = resolveModeRoute({ verb }, ctx);
      // An engine described without a session has no ultracode setting to go by.
      const d =
        opts.ultracode === undefined ? resolved : withUltracodeChild(resolved, opts.ultracode, opts.ownWorktree);
      const entry =
        d.kind === 'native'
          ? nativeModes?.[verb]
          : d.kind === 'source'
            ? SOURCE_NATIVE_MODES[sourceKey(delegateTarget(d.engine))]?.[verb]
            : undefined;
      out[verb] = { route: d.kind, engine: d.engine, ...(entry ? { verified: entry.verified } : {}) };
    } catch {
      // A route that cannot be taken is not listed as one.
    }
  }
  return out;
}

export interface DescribeContext {
  engine: EngineType;
  /** The session's custom engine config, resolved. */
  customEngine?: CustomEngineConfig;
  /** Whether a send with images reaches the model (SessionManager's image gate). */
  images: boolean;
  source: 'engine' | 'session';
  session?: string;
  version?: string;
  variant?: string;
  /**
   * What a live session's modes are resolved for: its engine as a route names it
   * (`acp:<preset>`), whether it only reads, the engines it may hand work to,
   * whether it denies tools, and whether it runs Claude Code's workflows (`ultracode`).
   */
  modes?: {
    target: string;
    readOnly?: boolean;
    allowedEngines?: string[];
    deniesTools?: boolean;
    capped?: boolean;
    ownWorktree?: boolean;
    ultracode?: boolean;
  };
  /** A live session's delegation channels, as the session manager reads them from its config. */
  delegationChannels?: DelegationChannel[];
}

/** The capabilities of `session`, as its wrapper and clawo's fallbacks give them. */
export function describeCapabilities(session: ISession, ctx: DescribeContext): EngineCapabilities {
  const { engine } = ctx;
  const custom = ctx.customEngine;
  const conversation = engineHasNativeConversation(engine, custom);
  const compact: EngineCapabilities['compact'] = session.compactDetailed
    ? 'native'
    : !conversation
      ? 'not-needed'
      : session.newConversation
        ? 'fallback'
        : 'unsupported';
  // A custom engine resumes only through its config's `--resume`-style flag, in persistent mode.
  const resume = engine === 'custom' ? !!custom?.persistent && !!custom.args?.resume : conversation;
  return {
    engine,
    ...(ctx.variant ? { variant: ctx.variant } : {}),
    source: ctx.source,
    ...(ctx.session ? { session: ctx.session } : {}),
    ...(ctx.version ? { version: ctx.version } : {}),
    conversation,
    commands: session.commandStyle === 'text' ? 'text' : session.runCommand ? 'rpc' : 'none',
    commandList: typeof session.listCommands === 'function',
    quota: quotaEngines().includes(engine),
    aside: session.askAside ? 'native' : session.asideUnavailable ? 'unsupported' : 'fallback',
    rewind: session.rewind ? [...(session.rewindTargets ?? ['turns'])] : [],
    compact,
    structuredOutput: session.nativeJsonSchema ? 'native' : 'fallback',
    plan: session.planPerSend ? 'native' : 'fallback',
    perSendModel: !!session.perSendModel,
    liveModelSwitch: typeof session.setModelLive === 'function',
    liveEffortSwitch: typeof session.setEffortLive === 'function',
    images: ctx.images,
    // SessionManager.goalSession: Claude Code's /goal and codex-app's thread goal run behind
    // adapters of their own; any other engine's through `nativeGoalSession`.
    nativeGoal:
      session instanceof PersistentClaudeSession ||
      session instanceof PersistentCodexAppServerSession ||
      typeof session.nativeGoalSession === 'function',
    midTurnSteering: typeof session.deliverMidTurn === 'function',
    messagesMidTurn:
      typeof session.deliverMidTurn === 'function' ? 'steer' : HOOK_ENGINES.has(engine) ? 'hook' : 'next-turn',
    resume,
    fork: !!session.forksConversation,
    ...(readOnlyOf(session, engine, custom) ? { readOnly: readOnlyOf(session, engine, custom) } : {}),
    ...(session.mediaGeneration && (session.mediaGeneration.images || session.mediaGeneration.videos)
      ? { media: { ...session.mediaGeneration } }
      : {}),
    contextBreakdown: typeof session.contextBreakdown === 'function',
    mcpServers: [...(session.mcpTransports ?? mcpTransports(engine))],
    modes: autoModeRoutes(ctx.modes?.target ?? engine, session.nativeModes, {
      readOnly: ctx.modes?.readOnly,
      ...(ctx.modes?.allowedEngines ? { allowedEngines: ctx.modes.allowedEngines } : {}),
      ...(ctx.modes?.deniesTools ? { deniesTools: true } : {}),
      ...(ctx.modes?.capped ? { capped: true } : {}),
      ...(ctx.modes?.ownWorktree ? { ownWorktree: true } : {}),
      ...(ctx.modes?.ultracode !== undefined ? { ultracode: ctx.modes.ultracode } : {}),
    }),
    delegationChannels: ctx.delegationChannels ?? delegationChannels(engine, { engine }, false),
  };
}

/** A custom engine is held read-only by its config's mapping of `plan` to its CLI's flag, when it has one. */
function readOnlyOf(session: ISession, engine: EngineType, custom: CustomEngineConfig | undefined): string | undefined {
  if (session.readOnlyMode) return session.readOnlyMode;
  if (engine === 'custom' && custom?.args?.permissionMode && custom.permissionModes?.plan) {
    return `the engine's own flag (${custom.args.permissionMode} ${custom.permissionModes.plan})`;
  }
  return undefined;
}

/** A custom engine as the capability listing constructs it: an executable that is never run. */
function probeCustomEngine(persistent: boolean): CustomEngineConfig {
  return { name: 'custom', bin: 'custom-engine', persistent, args: {} } as CustomEngineConfig;
}

export interface ProbeHost {
  /** SessionManager's engine dispatch: constructs the engine's wrapper, starts nothing. */
  createSession(engine: EngineType, config: SessionConfig): ISession;
  permissionMode: PermissionMode;
  images(engine: EngineType): boolean;
}

/**
 * The capabilities of `engine`, or of every engine but the legacy `gemini`: a
 * custom engine in each of its modes. Each is read from a session its wrapper
 * constructs and never starts, at the version its installed CLI's `--version`
 * prints (which decides OpenCode 1 or 2, `applyEngineVersion`).
 */
export async function probeEngineCapabilities(
  engine: EngineType | undefined,
  host: ProbeHost,
): Promise<EngineCapabilities[]> {
  if (engine !== undefined && !ENGINE_TYPES.includes(engine)) throw new Error(`unknown engine '${String(engine)}'`);
  const engines = engine ? [engine] : ENGINE_TYPES.filter((e) => e !== 'gemini');
  type Probe = { engine: EngineType; variant?: string; customEngine?: CustomEngineConfig };
  const probes = engines.flatMap((e): Probe[] =>
    e === 'custom'
      ? [
          { engine: e, variant: 'one-shot', customEngine: probeCustomEngine(false) },
          { engine: e, variant: 'persistent', customEngine: probeCustomEngine(true) },
        ]
      : [{ engine: e }],
  );
  return Promise.all(
    probes.map(async (p) => {
      const config: SessionConfig = {
        name: 'engine-capabilities',
        cwd: os.tmpdir(),
        engine: p.engine,
        permissionMode: host.permissionMode,
        ...(p.customEngine ? { customEngine: p.customEngine } : {}),
        ...(p.engine === 'acp' ? { acpAgent: { name: 'acp-agent', command: 'acp-agent' } } : {}),
        // Never contacted: an a2a session reads its agent's card when it starts, and this one does not.
        ...(p.engine === 'a2a' ? { a2aAgent: { name: 'a2a-agent', url: 'http://127.0.0.1:9/' } } : {}),
      };
      const session = host.createSession(p.engine, config);
      const version = await noteEngineVersion(versionCommandOf(session, p.engine, config), p.engine);
      session.applyEngineVersion?.(version);
      return describeCapabilities(session, {
        engine: p.engine,
        customEngine: p.customEngine,
        images: host.images(p.engine),
        source: 'engine',
        ...(p.variant ? { variant: p.variant } : {}),
        ...(version ? { version } : {}),
      });
    }),
  );
}
