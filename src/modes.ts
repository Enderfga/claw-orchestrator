/**
 * Modes — the multi-agent features of one harness, usable from every other.
 *
 * A mode is one verb (`boost`, `teamwork`, `swarm`, `workflow`, `best-of-n`,
 * `deep-research`, `review`, `goal`) that a caller asks for on any engine: on a
 * send (`session_send` `mode`), as a session's mode, inside a session mid-turn
 * (the `delegate` tool, `clawo delegate`, a `<delegate>` reply block), or on a
 * member of a fan-out, council, swarm or executor. Where it runs is a route:
 *
 *  - `native`: the session's own engine has it (agy `/boost`, Claude ultracode).
 *  - `source`: another engine has it natively, and a child session on that engine
 *    runs it (an agent in a Codex session calls agy's `/boost`).
 *  - `clawo`: clawo's own engine-agnostic version on the workflow kernel, whose
 *    agents may be on any engines (`engines`).
 *
 * `auto` takes the first that applies, in that order (`resolveModeRoute`). Each
 * wrapper declares what it has natively (`ISession.nativeModes`), the way it
 * declares `nativeGoalSession`; an entry not measured live is `verified: false`
 * and only an explicit `route: 'native'` takes it.
 *
 * This file holds the shared vocabulary; the resolver and the runner live beside it.
 */

import type { GeneratedImage, GeneratedVideo } from './types.js';
import type { AcceptanceContract } from './verify/contract.js';

/** The verbs, canonical names. */
export const MODE_VERBS = [
  'boost',
  'teamwork',
  'swarm',
  'workflow',
  'best-of-n',
  'deep-research',
  'review',
  'goal',
] as const;

export type ModeVerb = (typeof MODE_VERBS)[number];

/** Other names a caller may use for a verb. */
export const MODE_ALIASES: Readonly<Record<string, ModeVerb>> = {
  ultracode: 'workflow',
  'run-workflow': 'workflow',
  team: 'teamwork',
  research: 'deep-research',
  'best-of': 'best-of-n',
};

/**
 * Where a mode runs: `auto` (the resolver decides), `native` (the session's own
 * engine, refused when it has none), `clawo` (clawo's version), or a source to
 * call: `'<engine>[:<model>]'` or `'acp:<preset>'`.
 */
export type ModeRouteChoice = 'auto' | 'native' | 'clawo' | (string & {});

/** A mode with its options. Every number is clamped to `MODE_LIMITS`. */
export interface ModeOptions {
  verb: ModeVerb;
  route?: ModeRouteChoice;
  /** Engines for clawo's route (given, the route is clawo's): `'engine[:model]'` or `'acp:<preset>'`, assigned to roles in turn. */
  engines?: string[];
  /** best-of-n candidates; swarm workers; deep-research breadth. */
  n?: number;
  /** boost improver rounds; teamwork audit rounds. */
  rounds?: number;
  /** review refuters; best-of-n judges. */
  judges?: number;
  /** workflow: a saved workflow's name (native on an engine that has one), or a declarative clawo WorkflowSpec. */
  workflow?: string | Record<string, unknown>;
  /** review: the review level, one of `REVIEW_LEVELS`; `ultra` is refused (it runs in a paid cloud). */
  level?: string;
  /** goal: judges on other engines decide completion; `true` picks them. */
  judge?: boolean | string[];
  /** An acceptance contract the caller declares; one an agent writes counts only as self-assessed. */
  contract?: AcceptanceContract;
  /**
   * `agent`: `contract` is the agent's own (a delegate call's mode), so a pass of it counts only
   * as self-assessed. Set by clawo on the contract an agent writes, never needed from a caller.
   */
  contractBy?: 'agent';
  /** A writing mode lands on a branch of its own (`clawo/<runId>`) instead of the working tree. */
  worktree?: boolean;
  /** Wall-clock budget; defaults per verb (`MODE_DEFAULT_TIMEOUT_MIN`). */
  timeoutMinutes?: number;
}

/** A mode as a caller gives it: a verb, `'verb@route'` (`'boost@agy'`, `'review@clawo'`), or the options. */
export type ModeSpec = string | ModeOptions;

/** What one engine does natively for a verb (`ISession.nativeModes`). */
export interface NativeModeEntry {
  /** The engine command it runs as (`/boost`), sent as the turn's command. */
  command?: string;
  /** A session setting instead of a command (Claude's `ultracode`). */
  setting?: 'ultracode';
  /** An RPC instead of a command (Codex's review). */
  rpc?: 'review';
  /** The review level is the command's argument (Claude Code's `/code-review <level>`). */
  levelArg?: boolean;
  /**
   * What clawo adds after the task, for the command to run as the entry says
   * (Qoder's `/batch`, told to finish its workers inside the turn). `{rounds}`
   * is the mode's rounds, `{slots}` its `n` as "at most N at once" (or nothing).
   */
  instruction?: string;
  /**
   * The effort the send runs at: the mode is the engine at that effort with the
   * instruction (Codex's `ultra`, which delegates to sub-agents of its own).
   */
  effort?: 'ultra';
  /** `background`: the turn returns at once and the work reports back later; the runner waits for it. */
  completes: 'turn' | 'background';
  /** It can run in a read-only session without writing outside clawo's sandbox. */
  readOnlyOk: boolean;
  /** Measured live; `auto` takes only verified entries. */
  verified: boolean;
  /**
   * The spend of the agents it starts is seen only when it reports back, not
   * while it runs (grok's ACP runs): `auto` does not take it for a session with a
   * spend cap, which could not stop it mid-way.
   */
  spendAtEnd?: boolean;
  /** Why an entry is as it is: what was measured, on which version. */
  note?: string;
}

/** An engine's native modes. */
export type NativeModes = Readonly<Partial<Record<ModeVerb, NativeModeEntry>>>;

/** The route a mode took, and why. */
export interface ModeRouteDecision {
  kind: 'native' | 'source' | 'clawo';
  /** The engine that runs it (`agy`, `acp:grok`); for clawo's route, the coordinating session's. */
  engine: string;
  /** The native command or setting, for `native` and `source`. */
  command?: string;
  setting?: 'ultracode';
  rpc?: 'review';
  /** The entry's `levelArg`, `instruction` and `effort`, for `native` and `source`. */
  levelArg?: boolean;
  instruction?: string;
  effort?: 'ultra';
  /** The clawo template, for `clawo`. */
  template?: string;
  reason: string;
}

/** One agent of a mode run and what it spent. */
export interface ModeMember {
  name: string;
  engine: string;
  model?: string;
  role?: string;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

/** What a mode returns (`SendResult.mode`, the delegate tool's `mode`). */
export interface ModeResult {
  verb: ModeVerb;
  route: ModeRouteDecision & { session?: string; runId?: string };
  /**
   * The verdict on the work, when one was reached: `verified`, checks the caller declared passed;
   * `refuted`, checks failed, or the mode's own final judge (boost's coordinator, teamwork's
   * auditor) rejected the work; `self-assessed`, it passed only checks or a judgement of the
   * agents' own; `unconfirmed`, the checks passed but the pass cannot stand as verified
   * (`verdictReason` says why); `not-run`, a contract was declared and its checks did not run.
   */
  verdict?: 'verified' | 'refuted' | 'self-assessed' | 'unconfirmed' | 'not-run';
  /** Why the verdict is what it is, where that needs saying. */
  verdictReason?: string;
  text: string;
  /** The whole text on disk when `text` was cut. */
  textPath?: string;
  structured?: unknown;
  /** The branch a writing mode landed on (`worktree`). */
  branch?: string;
  changedFiles?: string[];
  images?: GeneratedImage[];
  videos?: GeneratedVideo[];
  members: ModeMember[];
  costUsd: number;
  durationMs: number;
  status: 'done' | 'failed' | 'budgetLimited' | 'timedOut';
  error?: string;
}

/** Bounds of the numeric options. */
export const MODE_LIMITS = {
  n: { min: 2, max: 8, default: 3 },
  rounds: { min: 1, max: 5, default: 2 },
  judges: { min: 1, max: 5, default: 2 },
  timeoutMinutes: { min: 1, max: 480 },
} as const;

/** Wall-clock budget per verb, in minutes, when the caller gives none. */
export const MODE_DEFAULT_TIMEOUT_MIN: Readonly<Record<ModeVerb, number>> = {
  boost: 60,
  teamwork: 240,
  swarm: 120,
  workflow: 60,
  'best-of-n': 60,
  'deep-research': 45,
  review: 30,
  goal: 240,
};

/** The levels `review` takes. */
export const REVIEW_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** The verbs whose agents only read, whatever the session: a branch of their own would hold nothing. */
const READING_VERBS: ReadonlySet<ModeVerb> = new Set<ModeVerb>(['review', 'deep-research']);

/** Whether `worktree` means anything for `verb` in a session: the mode writes, and the session may. */
export function modeLandsOnBranch(verb: ModeVerb, readOnly: boolean): boolean {
  return !readOnly && !READING_VERBS.has(verb);
}

/** A verb by any of its names; undefined for a name that is none. */
export function modeVerbOf(name: string): ModeVerb | undefined {
  const n = name.trim().toLowerCase().replace(/^\//, '');
  if ((MODE_VERBS as readonly string[]).includes(n)) return n as ModeVerb;
  return MODE_ALIASES[n];
}

/**
 * A numeric option clamped to its bounds: a number, or a string that is one (a mode given as JSON by
 * an agent). Absent stays absent; anything else is refused rather than carried on unchecked.
 */
function clamp(key: string, v: unknown, b: { min: number; max: number }): number | undefined {
  if (v === undefined || v === null) return undefined;
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v.trim()) : NaN;
  if (!Number.isFinite(n)) throw new Error(`${key} must be a number, not ${String(JSON.stringify(v)).slice(0, 80)}`);
  return Math.min(b.max, Math.max(b.min, Math.round(n)));
}

/**
 * A mode spec in its full form: the verb canonical, `'verb@route'` split, the
 * numbers clamped, a review's level read. Throws on an unknown verb, on a
 * review level other than `REVIEW_LEVELS` (`ultra` among them), on a number
 * that is none, and on `engines` that is not a list.
 */
export function parseModeSpec(spec: ModeSpec): ModeOptions {
  let opts: ModeOptions;
  if (typeof spec === 'string') {
    const [name, route] = spec.split('@', 2);
    const verb = modeVerbOf(name ?? '');
    if (!verb) throw new Error(`unknown mode '${name}': one of ${MODE_VERBS.join(', ')}`);
    opts = { verb, ...(route?.trim() ? { route: route.trim() } : {}) };
  } else {
    const verb = modeVerbOf(String(spec?.verb ?? ''));
    if (!verb) throw new Error(`unknown mode '${String(spec?.verb)}': one of ${MODE_VERBS.join(', ')}`);
    opts = { ...spec, verb };
  }
  if (opts.verb === 'review' && opts.level !== undefined) {
    // The level becomes part of an engine command (`/code-review <level>`): anything else in it would be
    // arguments of that command (`--comment`, a cloud review), so only a level is taken.
    const level = typeof opts.level === 'string' ? opts.level.trim().toLowerCase() : '';
    if (level === 'ultra') {
      throw new Error("review at level 'ultra' runs in a paid cloud and is not run by clawo; use high or max");
    }
    if (!(REVIEW_LEVELS as readonly string[]).includes(level)) {
      throw new Error(`review level must be one of ${REVIEW_LEVELS.join(', ')}, not '${String(opts.level)}'`);
    }
    opts = { ...opts, level };
  }
  const n = clamp('n', opts.n, MODE_LIMITS.n);
  const rounds = clamp('rounds', opts.rounds, MODE_LIMITS.rounds);
  const judges = clamp('judges', opts.judges, MODE_LIMITS.judges);
  const timeoutMinutes = clamp('timeoutMinutes', opts.timeoutMinutes, MODE_LIMITS.timeoutMinutes);
  const engines: unknown = opts.engines;
  if (engines !== undefined && engines !== null && !Array.isArray(engines)) {
    throw new Error("engines must be a list of engines: 'engine[:model]' or 'acp:<preset>'");
  }
  const out: ModeOptions = { ...opts };
  for (const [key, value] of [
    ['n', n],
    ['rounds', rounds],
    ['judges', judges],
    ['timeoutMinutes', timeoutMinutes],
  ] as const) {
    if (value === undefined) delete out[key];
    else out[key] = value;
  }
  if (Array.isArray(engines)) out.engines = engines.filter((e): e is string => typeof e === 'string' && !!e.trim());
  else delete out.engines;
  return out;
}
