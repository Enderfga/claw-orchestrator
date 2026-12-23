/**
 * How far the agents of a run may go: the permission limits of the session the
 * run is for, and the one place an agent is held to them on whatever engine it
 * runs.
 *
 * A run started for a session (a mode on clawo's route, a delegated job) starts
 * agents of its own: a mode's template places them, and a fan-out, a council, a
 * map or a fixer without a permission mode of its own runs `bypassPermissions`.
 * Left at that, a session that may only accept edits, or that runs in its
 * engine's sandbox, could reach further through a mode than it may itself. The
 * limits carry what the session may do (`ModeTemplateInput`, and on the run
 * `StartOptions.permissionLimits`), and `heldPermissions` holds each agent to
 * them:
 *
 *  - a session that only reads: every agent only reads (`plan`, sandbox `read-only`);
 *  - a session that does not bypass permissions, or runs sandboxed to its
 *    workspace: no agent bypasses them. A permission mode is an engine's own
 *    word, so the session's mode caps an agent's, and where the session is
 *    sandboxed an agent is held to accepting edits, which is as far as an engine
 *    without an OS sandbox (Antigravity) goes; every agent runs in
 *    `workspace-write`, the OS sandbox of Codex, Grok, Cursor and Claude Code (an
 *    A2A agent, which works on a machine of its own, gets none). An agent on an engine that
 *    has neither a permission mode nor an OS sandbox (OpenCode, a custom engine)
 *    cannot be held there, and only reads;
 *  - a session that bypasses permissions unsandboxed, or names no limits: the
 *    agents run as they say, `bypassPermissions` when they say nothing;
 *  - the session's tool lists go to every agent on an engine that takes them
 *    (`claude`, `grok`): its denied tools always, its allowed tools to the agents
 *    that write. A session that denies tools cannot be held to that on any
 *    other engine; `toolLimitsProblem` says so, and the caller refuses the agent.
 */

import type { EngineType, PermissionMode } from '../types.js';
import { turnWritesWorkspace } from '../workspace-lock.js';

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

/** What the session a run is for may do. Absent fields: the session sets none. */
export interface PermissionLimits {
  /** Its permission mode, its engine's default included (Claude Code: `acceptEdits`). */
  permissionMode?: PermissionMode;
  /** The sandbox its turns run in, its engine's default included (Codex: `workspace-write`). */
  sandboxMode?: SandboxMode;
  allowedTools?: string[];
  disallowedTools?: string[];
  /** The argv prefix its engine runs under: the session manager starts every agent of the run under it. */
  launcher?: string[];
}

/** An agent's own permission fields, as a node, a fan-out agent or a fixer states them. */
export interface AgentPermissions {
  permissionMode?: string;
  sandboxMode?: SandboxMode;
  allowedTools?: string[];
  disallowedTools?: string[];
}

/** The engines whose sessions take tool lists (`allowedTools`, `disallowedTools`). */
export const TOOL_LIST_ENGINES: ReadonlySet<string> = new Set(['claude', 'grok']);

/**
 * The engines that hold a session's commands in an OS sandbox when it is given `workspace-write`: Codex, Grok and
 * Cursor in their own, Claude Code in its `sandbox` setting (persistent-session.ts, `CLAUDE_WORKSPACE_SANDBOX`).
 */
export const WORKSPACE_SANDBOX_ENGINES: ReadonlySet<string> = new Set([
  'codex',
  'codex-app',
  'grok',
  'cursor',
  'claude',
]);

/**
 * Engines whose agent works on a machine of its own (an A2A agent): nothing it runs
 * touches this one, so no sandbox is added for it where the session's limits only
 * keep writers to their workspace. Read-only still goes to it, and it is refused
 * when the agent cannot be held to that.
 */
const REMOTE_ENGINES: ReadonlySet<string> = new Set(['a2a']);

/**
 * Engines whose writing agent cannot be held short of bypassing permissions: OpenCode
 * takes no permission mode and has no OS sandbox (its default policy lets a turn run
 * any command), and a custom engine's flags are its config's, which clawo cannot read
 * here. Under limits that do not bypass, an agent on one of them only reads.
 */
const UNHELD_WRITER_ENGINES: ReadonlySet<string> = new Set(['opencode', 'custom']);

/** Whether a sandbox on `engine` is one of this machine (every engine but a remote agent). */
export function sandboxedHere(engine: string | undefined): boolean {
  return !REMOTE_ENGINES.has(engine ?? '');
}

const PERMISSION_RANK: Readonly<Record<string, number>> = {
  plan: 0,
  default: 1,
  manual: 1,
  dontAsk: 1,
  acceptEdits: 2,
  auto: 3,
  bypassPermissions: 4,
};
const BYPASS = PERMISSION_RANK.bypassPermissions;
const PERMISSION_MODES = Object.keys(PERMISSION_RANK);
const SANDBOX_MODES: readonly SandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access'];

/** How much a permission mode lets an agent do; absent or unknown counts as bypassing permissions. */
export function permissionRank(mode: unknown): number {
  return typeof mode === 'string' && Object.hasOwn(PERMISSION_RANK, mode) ? PERMISSION_RANK[mode] : BYPASS;
}

/** The limits only read. */
export function limitsReadOnly(l: PermissionLimits | undefined): boolean {
  return !!l && (l.sandboxMode === 'read-only' || l.permissionMode === 'plan');
}

/** The limits hold no agent's permissions back: none, or a session that bypasses permissions unsandboxed. */
export function limitsBypass(l: PermissionLimits | undefined): boolean {
  if (!l) return true;
  if (limitsReadOnly(l)) return false;
  return permissionRank(l.permissionMode) >= BYPASS && l.sandboxMode !== 'workspace-write';
}

/** The furthest a writing agent's permission mode may go under limits that do not bypass. */
function writerCap(l: PermissionLimits): string {
  const own = l.permissionMode;
  let cap: string = own !== undefined && permissionRank(own) < BYPASS ? own : 'acceptEdits';
  // Sandboxed to its workspace: an engine with no OS sandbox goes no further than accepting edits.
  if (l.sandboxMode === 'workspace-write' && permissionRank(cap) > PERMISSION_RANK.acceptEdits) cap = 'acceptEdits';
  return cap;
}

const union = (a: string[] | undefined, b: string[] | undefined): string[] | undefined => {
  const all = [...new Set([...(a ?? []), ...(b ?? [])])];
  return all.length ? all : undefined;
};

/**
 * What an agent that asks for `own`, on `engine`, runs with under `limits`: never
 * further than they let it, and `bypassPermissions` where it says nothing and the
 * limits allow it. Undefined limits leave it as it asked. An ACP agent takes no
 * sandbox: one that is to read only is held by `plan`, as `readOnlyOn` holds it;
 * one that asked for a read-only sandbox alone keeps it, and is refused.
 */
export function heldPermissions(
  own: AgentPermissions,
  engine: string | undefined,
  limits: PermissionLimits | undefined,
): AgentPermissions & { permissionMode: string } {
  const out: AgentPermissions & { permissionMode: string } = {
    permissionMode: own.permissionMode ?? 'bypassPermissions',
    ...(own.sandboxMode && !(engine === 'acp' && own.permissionMode === 'plan' && own.sandboxMode === 'read-only')
      ? { sandboxMode: own.sandboxMode }
      : {}),
    ...(own.allowedTools?.length ? { allowedTools: own.allowedTools } : {}),
    ...(own.disallowedTools?.length ? { disallowedTools: own.disallowedTools } : {}),
  };
  if (!limits) return out;
  // Read-only as its engine holds it, not as it asked: `plan` reads only where the engine has a
  // plan mode (Codex and OpenCode take none, and run a `plan` agent's sandbox as it says).
  const ownReadOnly = !turnWritesWorkspace({
    engine: (engine ?? 'claude') as EngineType,
    ...(own.permissionMode ? { permissionMode: own.permissionMode as PermissionMode } : {}),
    ...(own.sandboxMode ? { sandboxMode: own.sandboxMode } : {}),
  });
  if (limitsReadOnly(limits) || (!limitsBypass(limits) && UNHELD_WRITER_ENGINES.has(engine ?? ''))) {
    out.permissionMode = 'plan';
    if (engine === 'acp') delete out.sandboxMode;
    else out.sandboxMode = 'read-only';
  } else if (!limitsBypass(limits) && ownReadOnly) {
    // It reads: a sandbox it names beside that reads too (an ACP agent takes none, and reads by `plan`).
    if (out.sandboxMode && out.sandboxMode !== 'read-only') {
      if (engine === 'acp') delete out.sandboxMode;
      else out.sandboxMode = 'read-only';
    }
  } else if (!limitsBypass(limits)) {
    const cap = writerCap(limits);
    if (permissionRank(out.permissionMode) > permissionRank(cap)) out.permissionMode = cap;
    if (sandboxedHere(engine)) out.sandboxMode = 'workspace-write';
  }
  // Allowed tools only widen what runs without asking. Where the session bypasses nothing asks anyway;
  // otherwise an agent's own are held to the session's, and one that only reads gets none of the session's.
  if (!limitsBypass(limits)) {
    const session = limits.allowedTools ?? [];
    const reads = out.sandboxMode === 'read-only' || out.permissionMode === 'plan';
    const allowed = own.allowedTools?.length
      ? own.allowedTools.filter((t) => session.includes(t))
      : reads
        ? []
        : session;
    if (allowed.length) out.allowedTools = [...allowed];
    else delete out.allowedTools;
  }
  if (!TOOL_LIST_ENGINES.has(engine ?? 'claude')) {
    delete out.allowedTools;
    return out;
  }
  const disallowed = union(own.disallowedTools, limits.disallowedTools);
  if (disallowed) out.disallowedTools = disallowed;
  return out;
}

/**
 * Why an agent on `engine` that denies `own` tools, under `limits`, cannot run:
 * an engine without tool lists would run with the tools all the same. Refused,
 * not dropped, as an agent node's `disallowedTools` is. Undefined when it can.
 */
export function deniedToolsProblem(
  engine: string | undefined,
  own: string[] | undefined,
  limits: PermissionLimits | undefined,
): string | undefined {
  if (own?.length && !TOOL_LIST_ENGINES.has(engine ?? 'claude')) {
    return `disallowedTools is not supported on engine '${engine}' (engines ${[...TOOL_LIST_ENGINES].join(', ')})`;
  }
  return toolLimitsProblem(engine, limits);
}

/** Why an agent on `engine` cannot be held to the tools `limits` deny; undefined when it can, or they deny none. */
export function toolLimitsProblem(
  engine: string | undefined,
  limits: PermissionLimits | undefined,
): string | undefined {
  const denied = limits?.disallowedTools ?? [];
  if (denied.length === 0 || TOOL_LIST_ENGINES.has(engine ?? 'claude')) return undefined;
  return (
    `the session denies tools (${denied.join(', ')}), and an agent on engine '${engine}' cannot be held to that ` +
    `(engines ${[...TOOL_LIST_ENGINES].join(', ')})`
  );
}

/**
 * Why an agent that denies `denied` tools (its own and the session's) cannot go on to
 * the fallback `engines` it names: a session moves to one at a usage limit, and one
 * that takes no tool list would run with those tools. Undefined when every one can,
 * or nothing is denied.
 */
export function fallbackToolsProblem(
  engines: readonly string[],
  denied: readonly string[] | undefined,
): string | undefined {
  if (!denied?.length) return undefined;
  const bad = [...new Set(engines.filter((e) => !TOOL_LIST_ENGINES.has(e)))];
  if (bad.length === 0) return undefined;
  return (
    `fallbackEngines: ${bad.join(', ')} cannot be held to the denied tools (${denied.join(', ')}) ` +
    `(engines ${[...TOOL_LIST_ENGINES].join(', ')})`
  );
}

/**
 * Limits as a caller hands them (`StartOptions.permissionLimits`), checked: throws
 * on a field that is not one; undefined when they set nothing.
 */
export function normalizePermissionLimits(raw: unknown, where: string): PermissionLimits | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${where} must be an object`);
  const r = raw as Record<string, unknown>;
  const out: PermissionLimits = {};
  if (r.permissionMode !== undefined) {
    if (typeof r.permissionMode !== 'string' || !PERMISSION_MODES.includes(r.permissionMode)) {
      throw new Error(`${where}.permissionMode must be one of ${PERMISSION_MODES.join(', ')}`);
    }
    out.permissionMode = r.permissionMode as PermissionMode;
  }
  if (r.sandboxMode !== undefined) {
    if (!SANDBOX_MODES.includes(r.sandboxMode as SandboxMode)) {
      throw new Error(`${where}.sandboxMode must be one of ${SANDBOX_MODES.join(', ')}`);
    }
    out.sandboxMode = r.sandboxMode as SandboxMode;
  }
  for (const key of ['allowedTools', 'disallowedTools'] as const) {
    const list = r[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.some((t) => typeof t !== 'string' || !t)) {
      throw new Error(`${where}.${key} must be a list of tool names`);
    }
    if (list.length) out[key] = [...(list as string[])];
  }
  if (r.launcher !== undefined) {
    if (!Array.isArray(r.launcher) || r.launcher.some((a) => typeof a !== 'string')) {
      throw new Error(`${where}.launcher must be a list of arguments`);
    }
    if (r.launcher.length) out.launcher = [...(r.launcher as string[])];
  }
  return Object.keys(out).length ? out : undefined;
}
