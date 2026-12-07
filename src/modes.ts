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
  /** review: the review level; `ultra` is refused (it runs in a paid cloud). */
  level?: string;
  /** goal: judges on other engines decide completion; `true` picks them. */
  judge?: boolean | string[];
  /** An acceptance contract the caller declares; one an agent writes counts only as self-assessed. */
  contract?: AcceptanceContract;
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
  /** `background`: the turn returns at once and the work reports back later; the runner waits for it. */
  completes: 'turn' | 'background';
  /** It can run in a read-only session without writing outside clawo's sandbox. */
  readOnlyOk: boolean;
  /** Measured live; `auto` takes only verified entries. */
  verified: boolean;
  /** Why an entry is as it is, shown in `engine_capabilities`. */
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
  /** A contract's verdict, when one ran. */
  verdict?: 'verified' | 'refuted' | 'self-assessed' | 'not-run';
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

/** A verb by any of its names; undefined for a name that is none. */
export function modeVerbOf(name: string): ModeVerb | undefined {
  const n = name.trim().toLowerCase().replace(/^\//, '');
  if ((MODE_VERBS as readonly string[]).includes(n)) return n as ModeVerb;
  return MODE_ALIASES[n];
}

const clamp = (v: number | undefined, b: { min: number; max: number }): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(b.max, Math.max(b.min, Math.round(v))) : undefined;

/**
 * A mode spec in its full form: the verb canonical, `'verb@route'` split, the
 * numbers clamped. Throws on an unknown verb, and on `review` at level `ultra`.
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
  if (opts.verb === 'review' && /^ultra$/i.test(opts.level ?? '')) {
    throw new Error("review at level 'ultra' runs in a paid cloud and is not run by clawo; use high or max");
  }
  const n = clamp(opts.n, MODE_LIMITS.n);
  const rounds = clamp(opts.rounds, MODE_LIMITS.rounds);
  const judges = clamp(opts.judges, MODE_LIMITS.judges);
  const timeoutMinutes = clamp(opts.timeoutMinutes, MODE_LIMITS.timeoutMinutes);
  return {
    ...opts,
    ...(n !== undefined ? { n } : {}),
    ...(rounds !== undefined ? { rounds } : {}),
    ...(judges !== undefined ? { judges } : {}),
    ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
    ...(opts.engines ? { engines: opts.engines.filter((e) => typeof e === 'string' && e.trim()) } : {}),
  };
}
