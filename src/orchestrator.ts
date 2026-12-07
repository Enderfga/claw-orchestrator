/**
 * Orchestrated sessions: a session whose own model talks with the user and
 * plans, and whose work is done by an executor — a session of its own, on any
 * engine (`executor` on session_start). The planner hands the executor a task
 * in an `<executor-task>` block; the executor's reply comes back to the
 * planner in an `<executor-report>`, which checks the work and either sends
 * another task or answers the user.
 *
 * This file holds the protocol: the spec, the planner's brief, reading its
 * tasks and writing the reports. The session manager runs the rounds.
 */

import { engineAllowed } from './delegation.js';
import { fallbackLabel, normalizeFallbackEngines, normalizeFallbackTarget, type FallbackTarget } from './failover.js';
import { blockAttrs } from './kernel/forum/grammar.js';
import { memberRunProblem } from './member-run.js';
import { ENGINE_TYPES, EFFORT_LEVELS, type EffortLevel, type EngineType, type PermissionMode } from './types.js';

/** The executor of an orchestrated session, as `session_start` takes it. */
export interface ExecutorSpec {
  engine: EngineType;
  model?: string;
  effort?: EffortLevel;
  permissionMode?: PermissionMode;
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
  /** An engine command every task goes through (agy `/boost`, …). */
  turnCommand?: string;
  /** With engine `acp`: the bundled preset. */
  acpAgent?: string;
  /** With engine `a2a`: the bundled preset, or the agent's URL. */
  a2aAgent?: string;
  /** With engine `custom`: the bundled preset. */
  customEngine?: string;
  /** Rounds of executor work one message may take before the planner must answer (default 3). */
  maxRounds?: number;
  /** Engines the executor moves to on a usage limit, as a session's `fallbackEngines`. */
  fallbackEngines?: string[];
  /**
   * Engines the tasks run on (`"codex"`, `"claude:opus"`, `"acp:<preset>"`): a task that names
   * none takes them in turn, and a task may name one of them (`<executor-task engine>`). Each runs
   * on an executor session of its own beside the executor. Absent, every task runs on `engine`.
   */
  engines?: string[];
}

export const DEFAULT_EXECUTOR_ROUNDS = 3;
export const MAX_EXECUTOR_ROUNDS = 10;

/** The executor session of the session `name`; with `key`, the one beside it on another engine. */
export function executorSessionName(name: string, key?: string): string {
  return key ? `${name}-executor-${key}` : `${name}-executor`;
}

const SPEC_KEYS = new Set([
  'engine',
  'model',
  'effort',
  'permissionMode',
  'sandboxMode',
  'turnCommand',
  'acpAgent',
  'a2aAgent',
  'customEngine',
  'maxRounds',
  'fallbackEngines',
  'engines',
]);

/**
 * Read `executor` as a caller gives it: `"engine"`, `"engine:model"`,
 * `"acp:<preset>"`, `"a2a:<preset|url>"`, `"custom:<preset>"`, or an object. Throws on anything else.
 */
export function normalizeExecutorSpec(raw: unknown): ExecutorSpec {
  let spec: Record<string, unknown>;
  if (typeof raw === 'string') {
    const text = raw.trim();
    const i = text.indexOf(':');
    const engine = i === -1 ? text : text.slice(0, i);
    const rest = i === -1 ? undefined : text.slice(i + 1).trim() || undefined;
    spec = { engine };
    if (rest && engine === 'acp') spec.acpAgent = rest;
    else if (rest && engine === 'a2a') spec.a2aAgent = rest;
    else if (rest && engine === 'custom') spec.customEngine = rest;
    else if (rest) spec.model = rest;
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    spec = { ...(raw as Record<string, unknown>) };
  } else {
    throw new Error('executor must be an engine ("codex", "codex:gpt-5.5") or an object with an engine');
  }
  const unknown = Object.keys(spec).filter((k) => !SPEC_KEYS.has(k));
  if (unknown.length) throw new Error(`executor takes no ${unknown.join(', ')}`);
  const engine = spec.engine;
  if (typeof engine !== 'string' || !(ENGINE_TYPES as readonly string[]).includes(engine)) {
    throw new Error(`executor engine must be one of ${ENGINE_TYPES.join(', ')}, got ${JSON.stringify(engine)}`);
  }
  if (spec.effort !== undefined && !(EFFORT_LEVELS as readonly string[]).includes(spec.effort as string)) {
    throw new Error(`executor effort must be one of ${EFFORT_LEVELS.join(', ')}`);
  }
  if (spec.maxRounds !== undefined) {
    const n = spec.maxRounds;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_EXECUTOR_ROUNDS) {
      throw new Error(`executor maxRounds must be a whole number from 1 to ${MAX_EXECUTOR_ROUNDS}`);
    }
  }
  if (engine === 'acp' && typeof spec.acpAgent !== 'string') {
    throw new Error('an acp executor names its preset: "acp:<preset>" or acpAgent');
  }
  if (engine === 'a2a' && typeof spec.a2aAgent !== 'string') {
    throw new Error('an a2a executor names its agent: "a2a:<preset|url>" or a2aAgent');
  }
  if (engine === 'custom' && typeof spec.customEngine !== 'string') {
    throw new Error('a custom executor names its preset: "custom:<preset>" or customEngine');
  }
  for (const k of ['model', 'turnCommand', 'acpAgent', 'a2aAgent', 'customEngine', 'permissionMode', 'sandboxMode']) {
    if (spec[k] !== undefined && typeof spec[k] !== 'string') throw new Error(`executor ${k} must be a string`);
  }
  if (spec.fallbackEngines !== undefined) {
    const list = spec.fallbackEngines;
    if (!Array.isArray(list) || list.some((e) => typeof e !== 'string')) {
      throw new Error('executor fallbackEngines must be a list of engines, e.g. ["codex", "agy"]');
    }
    // Each entry is read as a session's, so a bad one fails here rather than on the first limit.
    normalizeFallbackEngines(list);
  }
  if (spec.engines !== undefined) {
    const list = spec.engines;
    if (!Array.isArray(list) || list.length === 0 || list.some((e) => typeof e !== 'string' || !e.trim())) {
      throw new Error('executor engines must be a non-empty list of engines, e.g. ["codex", "claude:opus"]');
    }
    try {
      normalizeFallbackEngines(list);
    } catch (err) {
      throw new Error(`executor engines: ${(err as Error).message.replace(/a fallback engine/g, 'an engine')}`);
    }
  }
  return spec as unknown as ExecutorSpec;
}

/**
 * Where a task runs: on the executor (`{}`), or, for an engine other than the executor's own, on
 * an executor beside it, `executorSessionName(name, key)`, started on `target`. `entry` is the
 * engine the task names, or the one it took in turn from `engines`. Throws on an engine that is not
 * the executor's own or one of its `engines`: the planner is an agent, and runs work only where
 * the caller said it may.
 */
export function executorPlacement(
  spec: ExecutorSpec,
  entry: string | undefined,
): { key?: string; target?: FallbackTarget } {
  if (entry === undefined || !entry.trim()) return {};
  let target: FallbackTarget;
  try {
    target = normalizeFallbackTarget(entry.trim());
  } catch (err) {
    throw new Error((err as Error).message.replace(/a fallback engine/g, 'an engine'));
  }
  const own = target.engine === spec.engine;
  const sameAgent =
    (target.acpAgent ?? spec.acpAgent) === spec.acpAgent &&
    (target.a2aAgent ?? spec.a2aAgent) === spec.a2aAgent &&
    (target.customEngine ?? spec.customEngine) === spec.customEngine;
  if (own && sameAgent && (target.model === undefined || target.model === spec.model)) return {};
  if (!engineAllowed(target, spec.engines ?? [])) {
    const allowed = [executorLabel(spec), ...(spec.engines ?? [])].join(', ');
    throw new Error(`the executor runs tasks only on ${allowed}, not ${entry.trim()}`);
  }
  return { key: fallbackLabel(target).replace(/[^A-Za-z0-9_-]+/g, '-'), target };
}

/**
 * The engines the executor's work may run on, as `delegation.engines` names them: its own (with
 * the model, preset or agent it pins) and `engines`. A mode a task runs is held to them, so a
 * source or clawo's workers go nowhere `executorPlacement` would not send the task itself.
 */
export function executorEngines(spec: ExecutorSpec): string[] {
  const pinned = spec.acpAgent ?? spec.a2aAgent ?? spec.customEngine ?? spec.model;
  return [pinned ? `${spec.engine}:${pinned}` : spec.engine, ...(spec.engines ?? [])];
}

/** How the executor is named to the planner: `codex (gpt-5.5)`. */
export function executorLabel(spec: ExecutorSpec): string {
  const what = spec.model ?? spec.acpAgent ?? spec.a2aAgent ?? spec.customEngine;
  return what ? `${spec.engine} (${what})` : spec.engine;
}

/**
 * The planner's message: its brief, then what the user wrote. Sent with every
 * message, so a compacted conversation still knows how it works.
 */
export function plannerMessage(message: string, spec: ExecutorSpec, cwd: string): string {
  return [
    '<orchestrator-brief>',
    `You are the orchestrator of this conversation: you talk with the user and plan, and an executor agent, ${executorLabel(spec)}, does the work in ${cwd}. Do not change files or run anything that changes the workspace yourself.`,
    '- Look at the workspace with your file-reading and search tools, not shell commands: a read-only session may refuse a command, and that ends your turn. Anything that needs a command to be run goes to the executor.',
    '- To have work done, write an <executor-task>…</executor-task> block: an instruction the executor can carry out on its own. It sees only its tasks, not this conversation, so say everything it needs. Several blocks run one after another.',
    `- A task may say how it runs, as attributes of its block: ${spec.engines?.length ? `engine="…" (one of ${spec.engines.join(', ')}; a task that names none takes them in turn), ` : ''}mode="…" (a multi-agent mode: boost, teamwork, best-of-n, deep-research, review, workflow, goal) or command="/name" (an engine command of the executor's).`,
    '- Each task comes back to you in an <executor-report>. Check the work (you can read the files), and send another task if more is needed.',
    '- When there is nothing to do, or the work is done, answer the user directly, with no <executor-task> block.',
    '</orchestrator-brief>',
    '',
    message,
  ].join('\n');
}

const TASK_RE = /<executor-task(\s[^>]*)?>([\s\S]*?)<\/executor-task>/gi;

/** A task a planner hands the executor, and how it says the task runs (`<executor-task engine mode command>`). */
export interface ExecutorTask {
  task: string;
  /** `engine="codex"`, `"codex:gpt-5.5"`, `"acp:<preset>"`: one of the executor's `engines`. */
  engine?: string;
  /** `mode="boost"`: the task runs as a mode (`src/modes.ts`). */
  mode?: string;
  /** `command="/boost"`: the task goes through an engine command. */
  command?: string;
}

/** The tasks a planner reply hands the executor, in order, with what each says of how it runs. */
export function executorTaskBlocks(reply: string): ExecutorTask[] {
  const out: ExecutorTask[] = [];
  for (const m of reply.matchAll(TASK_RE)) {
    const task = m[2].trim();
    if (!task) continue;
    const attrs = blockAttrs(m[1] ?? '');
    const field = (k: string): string | undefined => attrs[k]?.trim() || undefined;
    const engine = field('engine');
    const mode = field('mode');
    const command = field('command');
    out.push({ task, ...(engine ? { engine } : {}), ...(mode ? { mode } : {}), ...(command ? { command } : {}) });
  }
  return out;
}

/** The tasks a planner reply hands the executor, in order. */
export function executorTasks(reply: string): string[] {
  return executorTaskBlocks(reply).map((t) => t.task);
}

/** Why a task's mode or command cannot run, if it cannot. */
export function executorTaskProblem(task: ExecutorTask): string | undefined {
  return memberRunProblem(task);
}

/** A planner reply without its task blocks: what the user is shown. */
export function withoutTasks(reply: string): string {
  return reply
    .replace(TASK_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The longest executor output a report carries; the rest is in the executor session. */
export const REPORT_CHARS = 20_000;

export interface ExecutorOutcome {
  task: string;
  ok: boolean;
  output: string;
  error?: string;
  /** The engine the task named (`<executor-task engine>`), or took in turn from `engines`. */
  engine?: string;
  /** The mode it ran as, or the command it went through. */
  mode?: string;
  command?: string;
}

/** The planner's next message: the reports of the tasks it handed out. */
export function reportMessage(outcomes: ExecutorOutcome[], opts: { lastRound: boolean; executor: string }): string {
  const reports = outcomes.map((o, i) => {
    const body = o.output.length > REPORT_CHARS ? `${o.output.slice(0, REPORT_CHARS)}\n[… cut]` : o.output;
    const error = o.error ? `\nError: ${o.error}` : '';
    const engine = o.engine ? ` engine="${o.engine}"` : '';
    return `<executor-report task="${i + 1}" ok="${o.ok}"${engine}>\n${body}${error}\n</executor-report>`;
  });
  const next = opts.lastRound
    ? 'That was the last round of executor work for this message: answer the user now, with what was done and what is left.'
    : 'Check the work. Send another <executor-task> if more is needed; otherwise answer the user.';
  return [...reports, '', next].join('\n');
}
