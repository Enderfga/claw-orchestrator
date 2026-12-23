/**
 * Engine failover: a session or a goal that hits a usage limit goes on on the
 * next engine of its `fallbackEngines`, with the conversation carried over.
 *
 * This file holds what does not depend on the session manager: reading the
 * list, choosing the next engine, the settings a session keeps when it moves,
 * the spend of the engines it left, and the brief a goal carries to its next
 * engine. The session manager moves sessions (`_failOver`); the goal node moves
 * goals.
 */

import { ENGINE_TYPES, EFFORT_LEVELS, type EffortLevel, type EngineType, type SessionConfig } from './types.js';
import type { UsageLimit } from './usage-limit.js';
import { turnWritesWorkspace } from './workspace-lock.js';
import { fallbackToolsProblem, TOOL_LIST_ENGINES } from './kernel/limits.js';

/** One engine a session may move to. */
export interface FallbackTarget {
  engine: EngineType;
  model?: string;
  effort?: EffortLevel;
  /** With engine `acp`: the bundled preset. */
  acpAgent?: string;
  /** With engine `custom`: the bundled preset. */
  customEngine?: string;
  /** With engine `a2a`: the A2A agent, a preset id or its URL. */
  a2aAgent?: string;
}

/** One move, in a session's status and on the send that made it. */
export interface FailoverRecord {
  /** The engine left: `grok`, `codex:gpt-5.5`, `acp:kimi-code`. */
  from: string;
  /** The engine that took over. */
  to: string;
  at: string;
  /** What the engine that was left said. */
  reason: string;
  /** When its limit lifts, when it said. */
  resetsAt?: string;
}

const TARGET_KEYS = new Set(['engine', 'model', 'effort', 'acpAgent', 'customEngine', 'a2aAgent']);

/**
 * One entry as a caller writes it: `"engine"`, `"engine:model"`,
 * `"acp:<preset>"`, `"custom:<preset>"`, or an object with those fields.
 * Throws on anything else.
 */
export function normalizeFallbackTarget(raw: unknown): FallbackTarget {
  let spec: Record<string, unknown>;
  if (typeof raw === 'string') {
    const text = raw.trim();
    const i = text.indexOf(':');
    const engine = i === -1 ? text : text.slice(0, i).trim();
    const rest = i === -1 ? undefined : text.slice(i + 1).trim() || undefined;
    spec = { engine };
    if (rest && engine === 'acp') spec.acpAgent = rest;
    else if (rest && engine === 'custom') spec.customEngine = rest;
    else if (rest && engine === 'a2a') spec.a2aAgent = rest;
    else if (rest) spec.model = rest;
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    spec = { ...(raw as Record<string, unknown>) };
  } else {
    throw new Error('a fallback engine is "engine", "engine:model", "acp:<preset>" or an object with an engine');
  }
  const unknown = Object.keys(spec).filter((k) => !TARGET_KEYS.has(k));
  if (unknown.length) throw new Error(`a fallback engine takes no ${unknown.join(', ')}`);
  const engine = spec.engine;
  if (typeof engine !== 'string' || !(ENGINE_TYPES as readonly string[]).includes(engine)) {
    throw new Error(`a fallback engine must be one of ${ENGINE_TYPES.join(', ')}, got ${JSON.stringify(engine)}`);
  }
  for (const k of ['model', 'acpAgent', 'customEngine', 'a2aAgent']) {
    if (spec[k] !== undefined && (typeof spec[k] !== 'string' || !(spec[k] as string).trim())) {
      throw new Error(`a fallback engine's ${k} must be a non-empty string`);
    }
  }
  if (spec.effort !== undefined && !(EFFORT_LEVELS as readonly string[]).includes(spec.effort as string)) {
    throw new Error(`a fallback engine's effort must be one of ${EFFORT_LEVELS.join(', ')}`);
  }
  if (engine === 'acp' && spec.acpAgent === undefined) {
    throw new Error('an acp fallback names its preset: "acp:<preset>"');
  }
  if (engine === 'custom' && spec.customEngine === undefined) {
    throw new Error('a custom fallback names its preset: "custom:<preset>"');
  }
  if (engine === 'a2a' && spec.a2aAgent === undefined) {
    throw new Error('an a2a fallback names its agent: "a2a:<preset|url>"');
  }
  return spec as unknown as FallbackTarget;
}

/** `fallbackEngines` as a caller gives it: a list, or one entry. Throws on an entry it cannot read. */
export function normalizeFallbackEngines(raw: unknown): FallbackTarget[] {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [raw];
  return list.filter((e) => !(typeof e === 'string' && !e.trim())).map(normalizeFallbackTarget);
}

/**
 * Why a session or agent that denies `denied` tools cannot list these fallback
 * engines: one without tool lists would run with the tools after a usage limit
 * (`fallbackToolsProblem`). An entry that names no engine is left to
 * `normalizeFallbackEngines` to refuse. `own`: the built-in tool set of a Claude
 * Code session (`builtinToolLimit`), which only Claude Code can hold it to.
 * Undefined when every one can hold them.
 */
export function fallbackEnginesToolsProblem(
  fallbacks: unknown,
  denied: readonly string[] | undefined,
  own?: string,
): string | undefined {
  if ((!denied?.length && !own) || fallbacks === undefined || fallbacks === null) return undefined;
  const engines: string[] = [];
  const list = Array.isArray(fallbacks)
    ? fallbacks
    : typeof fallbacks === 'string'
      ? fallbacks.split(',')
      : [fallbacks];
  for (const entry of list) {
    if (typeof entry === 'string' && !entry.trim()) continue;
    try {
      engines.push(normalizeFallbackTarget(entry).engine);
    } catch {
      // Refused where the list is read.
    }
  }
  const others = own ? [...new Set(engines.filter((e) => e !== 'claude'))] : [];
  if (others.length) return `fallbackEngines: ${others.join(', ')} cannot be held to ${own} (engine claude only)`;
  return fallbackToolsProblem(engines, denied);
}

/** The limit a Claude Code session's `tools` or `restricted` puts on its built-in tools, in words; undefined without one. */
export function builtinToolLimit(config: Partial<SessionConfig>): string | undefined {
  if ((config.engine ?? 'claude') !== 'claude') return undefined;
  const tools = (Array.isArray(config.tools) ? config.tools.join(', ') : config.tools)?.trim();
  if (tools !== undefined && tools !== 'default') return `the session's tools (${tools || 'none'})`;
  return config.restricted ? "the session's restricted mode" : undefined;
}

/** What limits the tools of a Claude Code session, for another one that takes its place. */
export function claudeToolLimits(
  config: Partial<SessionConfig>,
): Pick<SessionConfig, 'tools' | 'restricted' | 'strictMcpConfig'> {
  if ((config.engine ?? 'claude') !== 'claude') return {};
  return { tools: config.tools, restricted: config.restricted, strictMcpConfig: config.strictMcpConfig };
}

/** How a target is named in a record: `codex`, `codex:gpt-5.5`, `acp:kimi-code`. */
export function fallbackLabel(t: FallbackTarget): string {
  const what = t.acpAgent ?? t.customEngine ?? t.a2aAgent ?? t.model;
  return what ? `${t.engine}:${what}` : t.engine;
}

/** The engine a session was started on, as the first entry of its ring. */
export function primaryTarget(config: Partial<SessionConfig>): FallbackTarget {
  const engine = (config.engine ?? 'claude') as EngineType;
  return {
    engine,
    ...(config.model ? { model: config.model } : {}),
    ...(typeof config.acpAgent === 'string' ? { acpAgent: config.acpAgent } : {}),
    ...(typeof config.customEngine === 'string' ? { customEngine: config.customEngine } : {}),
    ...(typeof config.a2aAgent === 'string' ? { a2aAgent: config.a2aAgent } : {}),
  };
}

/** The counters of the engine sessions a session has left, added to what it reports. */
export interface RetiredTotals {
  turns: number;
  turnsSucceeded: number;
  toolCalls: number;
  toolErrors: number;
  tokensIn: number;
  tokensOut: number;
  cachedTokens: number;
  /** `stats.costUsd` of the sessions left. */
  costUsd: number;
  /** What the session manager counted as their spend (`getCost().totalUsd`). */
  spentUsd: number;
}

export function emptyRetired(): RetiredTotals {
  return {
    turns: 0,
    turnsSucceeded: 0,
    toolCalls: 0,
    toolErrors: 0,
    tokensIn: 0,
    tokensOut: 0,
    cachedTokens: 0,
    costUsd: 0,
    spentUsd: 0,
  };
}

type Counters = Pick<
  RetiredTotals,
  'turns' | 'turnsSucceeded' | 'toolCalls' | 'toolErrors' | 'tokensIn' | 'tokensOut' | 'cachedTokens' | 'costUsd'
>;

const COUNTERS: ReadonlyArray<keyof Counters> = [
  'turns',
  'turnsSucceeded',
  'toolCalls',
  'toolErrors',
  'tokensIn',
  'tokensOut',
  'cachedTokens',
  'costUsd',
];

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Add a session that is being left to the totals. */
export function retire(into: RetiredTotals, stats: Partial<Counters>, spentUsd: number): void {
  for (const k of COUNTERS) into[k] += num(stats[k]);
  into.spentUsd += num(spentUsd);
}

/** `stats` with the sessions left before it added in, so the session's totals run on across a move. */
/** Two sets of retired totals as one; either may be absent. */
export function sumRetired(a: RetiredTotals | undefined, b: RetiredTotals | undefined): RetiredTotals | undefined {
  if (!a) return b;
  if (!b) return a;
  const out = emptyRetired();
  for (const k of Object.keys(out) as Array<keyof RetiredTotals>) out[k] = a[k] + b[k];
  return out;
}

export function withRetired<T extends Partial<Counters>>(stats: T, retired: RetiredTotals | undefined): T {
  if (!retired) return stats;
  const out = { ...stats };
  for (const k of COUNTERS) (out as Record<string, unknown>)[k] = num(stats[k]) + retired[k];
  return out;
}

/** A session's failover bookkeeping. */
export interface FailoverState {
  /** The engine the session started on, then its `fallbackEngines`. */
  ring: FallbackTarget[];
  /** The ring entry the session runs on now. */
  current: number;
  /** Ring entries set aside until a time (epoch ms): they hit a limit. */
  setAside: Map<number, number>;
  records: FailoverRecord[];
  retired: RetiredTotals;
  /**
   * What the session ran with on each ring entry it left: a move drops what the next engine cannot
   * take, and coming back brings it back (`returnConfig`).
   */
  configs: Map<number, SessionConfig>;
}

/** Records kept on a session. */
export const FAILOVER_RECORDS_KEPT = 20;

/** An engine that hit a limit without saying when it lifts is set aside this long, as a spent Claude account is. */
export const SET_ASIDE_MS = 60 * 60_000;

/**
 * The ring of a session started with `config`: its engine, then each fallback
 * that is not that engine again. `primary`: the engine the session started on,
 * when it runs on another now (a session resumed after a move); the ring starts
 * there and the session is placed at the entry of the engine it runs on.
 */
export function newFailoverState(config: Partial<SessionConfig>, primary = primaryTarget(config)): FailoverState {
  const seen = new Set([fallbackLabel(primary), primary.engine]);
  const rest = normalizeFallbackEngines(config.fallbackEngines).filter((t) => {
    const label = fallbackLabel(t);
    // `codex` on a codex session is the engine it already runs; `codex:other-model` is not.
    if (seen.has(label)) return false;
    seen.add(label);
    return true;
  });
  const ring = [primary, ...rest];
  const here = primaryTarget(config);
  const same = (t: FallbackTarget) =>
    t.engine === here.engine &&
    t.acpAgent === here.acpAgent &&
    t.customEngine === here.customEngine &&
    t.a2aAgent === here.a2aAgent;
  let current = ring.findIndex((t) => same(t) && (t.model === undefined || t.model === here.model));
  if (current < 0) current = ring.findIndex(same);
  if (current < 0) {
    ring.unshift(here);
    current = 0;
  }
  return {
    ring,
    current,
    setAside: new Map(),
    records: [],
    retired: emptyRetired(),
    configs: new Map(),
  };
}

/** Set an entry aside after `limit`, until it lifts. */
export function setAside(state: FailoverState, index: number, limit: UsageLimit | undefined, now = Date.now()): void {
  const resets = limit?.resetsAt ? Date.parse(limit.resetsAt) : Number.NaN;
  state.setAside.set(index, Number.isFinite(resets) && resets > now ? resets : now + SET_ASIDE_MS);
}

/**
 * The next ring entry to move to: after the current one, wrapping around to
 * the engines before it, skipping those `tried` in this send and those set
 * aside. Undefined when none is left.
 */
export function nextTarget(state: FailoverState, tried: ReadonlySet<number>, now = Date.now()): number | undefined {
  const n = state.ring.length;
  for (let step = 1; step < n; step++) {
    const i = (state.current + step) % n;
    if (tried.has(i)) continue;
    const until = state.setAside.get(i);
    if (until !== undefined && until > now) continue;
    return i;
  }
  return undefined;
}

/** Keep a record, the newest last. */
export function pushRecord(state: FailoverState, record: FailoverRecord): void {
  state.records.push(record);
  if (state.records.length > FAILOVER_RECORDS_KEPT)
    state.records.splice(0, state.records.length - FAILOVER_RECORDS_KEPT);
}

/**
 * What a session keeps when it moves to `target`: everything about where and
 * how it works (directory, permission and sandbox mode, effort, spend cap,
 * system prompts, launcher, the run it belongs to, its executor and its own
 * fallback list), its tool lists where the new engine takes them (Claude Code's
 * tool names, which Grok's rules take too), and nothing tied to the engine it
 * leaves (model, resume ids, profiles, engine commands).
 */
export function failoverConfig(config: SessionConfig, target: FallbackTarget): Partial<SessionConfig> {
  const kept: Partial<SessionConfig> = {
    cwd: config.cwd,
    addDir: config.addDir,
    permissionMode: config.permissionMode,
    dangerouslySkipPermissions: config.dangerouslySkipPermissions,
    sandboxMode: config.sandboxMode,
    effort: target.effort ?? config.effort,
    maxBudgetUsd: config.maxBudgetUsd,
    maxTurns: config.maxTurns,
    autoCompactPercent: config.autoCompactPercent,
    systemPrompt: config.systemPrompt,
    appendSystemPrompt: config.appendSystemPrompt,
    launcher: config.launcher,
    ownerRunId: config.ownerRunId,
    executor: config.executor,
    executorOf: config.executorOf,
    noSessionPersistence: config.noSessionPersistence,
    skipPersistence: config.skipPersistence,
    claudeAccount: config.claudeAccount,
    modelOverrides: config.modelOverrides,
    fallbackEngines: config.fallbackEngines,
    mcpServers: config.mcpServers,
    delegation: config.delegation,
    messaging: config.messaging,
    delegatedBy: config.delegatedBy,
    swarm: config.swarm,
    swarmOf: config.swarmOf,
    workspaceLock: config.workspaceLock,
    workspaceLockTimeoutMs: config.workspaceLockTimeoutMs,
    jsonSchema: config.jsonSchema,
    // Resolved for the engine each send runs on, so it carries to any.
    mode: config.mode,
    awaitBackground: config.awaitBackground,
    // As set; its default is decided for the engine each turn goes to.
    turnNote: config.turnNote,
  };
  // A session that reads only reads on the engine it moves to too: its read-only way
  // (plan mode, say) may be one the new engine lacks.
  // Skipping permission checks is a writer's setting, and would undo it on an engine
  // where read-only and approval run on the same switch.
  if (!turnWritesWorkspace(config)) {
    delete kept.sandboxMode;
    delete kept.dangerouslySkipPermissions;
    Object.assign(kept, readOnlyOn(target.engine));
  }
  // Denied tools hold on the engine it moves to: a session refuses at start a fallback engine that takes no
  // tool list while it denies tools (`fallbackEnginesToolsProblem`).
  if (TOOL_LIST_ENGINES.has(target.engine)) {
    if (config.disallowedTools?.length) kept.disallowedTools = [...config.disallowedTools];
    if (config.allowedTools?.length) kept.allowedTools = [...config.allowedTools];
  }
  if (target.engine === 'claude') Object.assign(kept, claudeToolLimits(config));
  for (const k of Object.keys(kept) as (keyof SessionConfig)[]) {
    if (kept[k] === undefined) delete kept[k];
  }
  return {
    ...kept,
    engine: target.engine,
    ...(target.model ? { model: target.model } : {}),
    ...(target.acpAgent ? { acpAgent: target.acpAgent } : {}),
    ...(target.customEngine ? { customEngine: target.customEngine } : {}),
    ...(target.a2aAgent ? { a2aAgent: target.a2aAgent } : {}),
  };
}

/** The configuration a session starts with on an engine it ran on before: what it had there, on a new conversation. */
export function returnConfig(left: SessionConfig, target: FallbackTarget): Partial<SessionConfig> {
  const back: Partial<SessionConfig> = { ...left, ...target };
  // The entry's effort was for its first visit; what the session had there follows a change made since.
  if (left.effort) back.effort = left.effort;
  for (const k of ['resumeSessionId', 'claudeResumeId', 'forkSession', 'customSessionId', 'resolvedModel'] as const) {
    delete back[k];
  }
  return back;
}

/**
 * How a session that reads only is held to it on `engine`: an ACP agent takes no
 * sandbox and is held by `permissionMode: 'plan'`, which refuses the permission
 * requests it sends; every other engine that can be held to reading takes
 * `sandboxMode: 'read-only'`.
 */
export function readOnlyOn(
  engine: EngineType,
): Pick<SessionConfig, 'sandboxMode'> | Pick<SessionConfig, 'permissionMode'> {
  return engine === 'acp' ? { permissionMode: 'plan' } : { sandboxMode: 'read-only' };
}

/** The most of a goal's last reply a carry-over brief quotes. */
const BRIEF_REPLY_CHARS = 3_000;

/**
 * What a goal tells the engine it moves to, ahead of the objective: that the
 * work started elsewhere, where it stood, and that the workspace holds it.
 */
export function goalCarryOver(args: {
  from: string;
  cwd: string;
  reason: string;
  lastMessage?: string;
  maxChars?: number;
}): string {
  const reply = args.lastMessage?.trim();
  const room = Math.max(0, (args.maxChars ?? BRIEF_REPLY_CHARS) - 600);
  const quoted = reply ? (reply.length > room ? `[…]\n${reply.slice(reply.length - room)}` : reply) : undefined;
  return [
    `This objective was being worked on by another coding agent, ${args.from}, in ${args.cwd}; it stopped on a usage limit (${args.reason.slice(0, 200)}) and the work has been handed to you to continue.`,
    quoted ? `Its last reply:\n<previous-agent-reply>\n${quoted}\n</previous-agent-reply>` : 'It had not replied yet.',
    'Its work is in the workspace: check the current state there before relying on the reply above, and carry on from where it stands rather than starting over.',
  ].join('\n\n');
}
