/**
 * clawo's own versions of the multi-agent modes (`src/modes.ts`): `boost`,
 * `teamwork`, `best-of-n`, `deep-research` and `review`, each a workflow on the
 * kernel whose agents may be on any engines. A mode whose route is clawo's
 * (`ModeRouteDecision.kind: 'clawo'`) runs one of these; `workflow_start` also
 * starts them by name (`mode-boost`, …).
 *
 * They follow the native features they are named after: agy's `/boost` (an
 * implementer, rounds of agents that break and fix the work, a coordinator that
 * checks it) and `/teamwork` (a planner, implementers in parallel, an
 * integrator, a tester, an auditor with no shared context), Cursor's
 * `/best-of-n`, grok's `/deep-research`, and a multi-lens code review whose
 * findings must survive refutation.
 *
 * A template is a declarative WorkflowSpec and nothing else: no code an agent
 * wrote runs, every branch is a closed router condition, and what decides is a
 * contract the caller declared, a judge's structured answer, or a bound on
 * visits. Every template holds to the same rules:
 *
 *  - roles take `input.engines` in turn, in the order the roles first act;
 *  - read-only input: every agent only reads (`permissionMode: 'plan'`, sandbox
 *    `read-only`) and nothing runs in a worktree; checkers, judges, critics,
 *    refuters and auditors only read whatever the input;
 *  - no agent goes further than the session the mode runs for may: its
 *    permission mode, sandbox and tool lists (`ModeTemplateInput`) hold every
 *    agent, map item, fan-out candidate and fixer (`heldPermissions`), and a
 *    session that denies tools refuses engines that cannot be held to that;
 *  - `maxBudgetUsd` is the run's cap, and no node or agent turn may run longer
 *    than `timeoutMinutes`, the mode's wall-clock budget, to which the runner
 *    holds the whole run;
 *  - a contract runs in a verifier the template places (`contract: 'run'`)
 *    before the final node, so the kernel appends none after it;
 *  - the final node, last in `nodes`, writes the mode's answer as its output,
 *    and its structured output where the template has one (`review`, and
 *    `best-of-n` when it only reads).
 */

import { normalizeFallbackTarget } from '../../failover.js';
import { grokSandboxRefusal } from '../../grok-cli.js';
import { MODE_DEFAULT_TIMEOUT_MIN, MODE_LIMITS, type ModeVerb } from '../../modes.js';
import type { AgentBinding, PermissionMode, SessionConfig } from '../../types.js';
import {
  heldPermissions,
  limitsBypass,
  limitsReadOnly,
  toolLimitsProblem,
  type AgentPermissions,
  type PermissionLimits,
} from '../limits.js';
import { normalizeContract, type AcceptanceContract, type CheckSpec } from '../../verify/contract.js';
import { isTestPath, protectedPathsFor } from '../../verify/protected-tests.js';
import type {
  AgentNode,
  FanoutAgentSpec,
  FanoutNode,
  MapNode,
  NodeSpec,
  RouterCondition,
  RouterNode,
  VerifierNode,
  WorkflowSpec,
} from '../types.js';

/** What the mode runner hands a template. */
export interface ModeTemplateInput {
  task: string;
  /** The directory the mode works in. */
  cwd: string;
  /** Other directories that belong to the task; named to the agents in their prompts. */
  addDir?: string[];
  /** `'engine[:model]'` or `'acp:<preset>'`, at least one; roles take them in turn. */
  engines: string[];
  /** best-of-n: candidates (2-8); deep-research: sub-questions (2-6); review: reviewers (2-8). */
  n: number;
  /** boost: improver rounds; teamwork: the times the auditor may send the work back (1-5). */
  rounds: number;
  /** best-of-n: judges; deep-research: critics; review: refuters per batch of findings (1-5). */
  judges: number;
  /** Declared by the caller; run by a verifier of the template. */
  contract?: AcceptanceContract;
  /** A writing mode runs in a worktree of its own, its work kept on a branch `clawo/<runId>`. */
  worktree: boolean;
  /** Every agent only reads, and nothing runs in a worktree. */
  readOnly: boolean;
  /**
   * How far a writing agent of the run may go, from the session the mode runs for: its
   * permission mode and sandbox (the engine's default included), and the tools it allows or
   * removes. An agent of the template never runs looser than this — no bypassPermissions
   * unless the session itself bypasses, the same sandbox, the same tool limits — so a mode
   * cannot widen what the session that called it may do. Absent: the session sets none.
   */
  permissionMode?: PermissionMode;
  sandboxMode?: SessionConfig['sandboxMode'];
  allowedTools?: string[];
  disallowedTools?: string[];
  /** The mode's wall-clock budget: no node or turn runs longer. */
  timeoutMinutes: number;
  /** The run's spend cap in USD. */
  maxBudgetUsd?: number;
  /** The session the mode runs for; the runner starts the run with it (`StartOptions.parentSession`), the spec does not carry it. */
  parentSession?: string;
}

export type ModeTemplate = (input: ModeTemplateInput) => WorkflowSpec;

/** How many times boost's router may send the work back to its last improver after a failed check. */
export const BOOST_RECHECKS = 2;
/** The most work items a teamwork planner's plan, or an auditor's findings, run at once. */
export const TEAMWORK_MAX_ITEMS = 8;
/** deep-research's sub-questions. */
export const DEEP_RESEARCH_BREADTH = { min: 2, max: 6, default: 4 } as const;
/** The lenses review's reviewers take in turn. */
export const REVIEW_LENSES: ReadonlyArray<{ name: string; focus: string }> = [
  {
    name: 'correctness',
    focus:
      'correctness: logic errors, wrong results, inputs and cases that are not handled, broken contracts between callers and callees, races, and error handling that hides failures',
  },
  {
    name: 'security',
    focus:
      'security: injection, unsafe handling of input, secrets in code or logs, missing authorization or validation, unsafe file, process and network use',
  },
  {
    name: 'performance',
    focus:
      'performance: needless work on hot paths, repeated I/O or queries, unbounded memory or concurrency, blocking calls, and algorithms that do not scale with their input',
  },
  {
    name: 'tests',
    focus:
      'tests: behaviour that is added or changed and that no test covers, tests that do not check what they claim, flaky or order-dependent tests, and missing edge cases',
  },
  {
    name: 'maintainability',
    focus:
      "maintainability: unclear names and structure, duplication, dead code, leaky abstractions, wrong or missing comments, and code that does not follow the project's patterns",
  },
];

// ─── Shared parts ───────────────────────────────────────────────────────────

const READ_ONLY = { permissionMode: 'plan', sandboxMode: 'read-only' } as const;

/** A mode's input with its numbers bounded and its engines read. */
interface Prepared {
  task: string;
  cwd: string;
  addDir: string[];
  engines: string[];
  n: number;
  rounds: number;
  judges: number;
  contract?: AcceptanceContract;
  /** Runs in a worktree of its own (`isolation`). */
  isolate: boolean;
  readOnly: boolean;
  /** What the session the mode runs for may do; undefined when it sets nothing. */
  limits?: PermissionLimits;
  timeoutMs: number;
  maxBudgetUsd?: number;
}

function bounded(v: unknown, b: { min: number; max: number }, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(b.max, Math.max(b.min, Math.round(v))) : fallback;
}

/**
 * An engine of `input.engines` as a binding: `"codex"`, `"claude:opus"`,
 * `"acp:<preset>"`, `"a2a:<agent>"`. A custom engine cannot be one: its config
 * travels only with a start's secrets, which a mode does not have.
 */
export function modeEngineBinding(entry: string): AgentBinding {
  const t = normalizeFallbackTarget(entry);
  if (t.engine === 'custom') {
    throw new Error(
      `a mode's engines cannot name a custom engine ('${entry}'); use an engine, "engine:model" or "acp:<preset>"`,
    );
  }
  return {
    engine: t.engine,
    ...(t.model ? { model: t.model } : {}),
    ...(t.effort ? { effort: t.effort } : {}),
    ...(t.acpAgent ? { acpAgent: t.acpAgent } : {}),
    ...(t.a2aAgent ? { a2aAgent: t.a2aAgent } : {}),
  };
}

/** An agent binding as an entry of `input.engines`: `"codex"`, `"claude:opus"`, `"acp:<preset>"`, `"a2a:<agent>"`. */
export function modeEngineEntry(b: AgentBinding): string {
  const engine = b.engine ?? 'claude';
  if (engine === 'acp' && b.acpAgent) return `acp:${b.acpAgent}`;
  if (engine === 'a2a' && b.a2aAgent) return `a2a:${b.a2aAgent}`;
  return b.model ? `${engine}:${b.model}` : engine;
}

/** The bounds of `n` per verb: deep-research's sub-questions are fewer than the others' agents. */
function nBounds(verb: ModeVerb): { min: number; max: number; default: number } {
  return verb === 'deep-research' ? DEEP_RESEARCH_BREADTH : MODE_LIMITS.n;
}

/** The numbers a mode template takes when the caller gives none. */
export function modeTemplateDefaults(verb: ModeVerb): {
  n: number;
  rounds: number;
  judges: number;
  timeoutMinutes: number;
} {
  return {
    n: nBounds(verb).default,
    rounds: MODE_LIMITS.rounds.default,
    judges: MODE_LIMITS.judges.default,
    timeoutMinutes: MODE_DEFAULT_TIMEOUT_MIN[verb],
  };
}

function prepare(verb: ModeVerb, input: ModeTemplateInput, opts: { readOnly?: boolean } = {}): Prepared {
  const task = typeof input?.task === 'string' ? input.task.trim() : '';
  if (!task) throw new Error(`mode ${verb} needs a task`);
  if (typeof input.cwd !== 'string' || !input.cwd) throw new Error(`mode ${verb} needs a working directory`);
  const engines = (Array.isArray(input.engines) ? input.engines : [])
    .filter((e): e is string => typeof e === 'string' && !!e.trim())
    .map((e) => e.trim());
  if (engines.length === 0) throw new Error(`mode ${verb} needs at least one engine`);
  for (const e of engines) {
    try {
      modeEngineBinding(e);
    } catch (err) {
      throw new Error(`mode ${verb}: ${(err as Error).message.replace(/a fallback engine/g, 'an engine')}`);
    }
  }
  const limits = sessionLimits(input);
  // A session that denies tools cannot be held to that on an engine without tool lists: refused, not dropped.
  for (const e of engines) {
    const problem = toolLimitsProblem(modeEngineBinding(e).engine, limits);
    if (problem) throw new Error(`mode ${verb}: ${problem}`);
  }
  const readOnly = opts.readOnly === true || input.readOnly === true || limitsReadOnly(limits);
  // A run that only reads takes the engines that can be held to reading in its directory, where any can.
  if (readOnly) {
    const readers = engines.filter((e) => readsHere(input.cwd, e));
    if (readers.length) engines.splice(0, engines.length, ...readers);
  }
  const n = nBounds(verb);
  const minutes = bounded(input.timeoutMinutes, MODE_LIMITS.timeoutMinutes, MODE_DEFAULT_TIMEOUT_MIN[verb]);
  const budget = input.maxBudgetUsd;
  return {
    // A writing run under a contract tells its agents what the runtime checks, and what it may not change.
    task: input.contract && !readOnly ? task + contractNote(input.contract, input.cwd) : task,
    cwd: input.cwd,
    addDir: (input.addDir ?? []).filter((d) => typeof d === 'string' && !!d.trim()),
    engines,
    n: bounded(input.n, n, n.default),
    rounds: bounded(input.rounds, MODE_LIMITS.rounds, MODE_LIMITS.rounds.default),
    judges: bounded(input.judges, MODE_LIMITS.judges, MODE_LIMITS.judges.default),
    ...(input.contract ? { contract: input.contract } : {}),
    isolate: input.worktree === true && !readOnly,
    readOnly,
    ...(limits ? { limits } : {}),
    timeoutMs: minutes * 60_000,
    ...(typeof budget === 'number' && Number.isFinite(budget) && budget > 0 ? { maxBudgetUsd: budget } : {}),
  };
}

/**
 * What the agents of a writing run with a contract are told of it: the checks the
 * runtime runs on their work, and what those checks protect. A test or check
 * configuration that exists at the start, every `protectPaths` entry, and every
 * file in `cwd` a check runs by path, may not
 * be changed or deleted: the run is refuted when one is (`protected-tests.ts`), and
 * an agent that "improves" the tests throws its round away.
 */
export function contractNote(contract: AcceptanceContract, cwd: string): string {
  const checks = (Array.isArray(contract?.checks) ? contract.checks : []).map((c) => {
    // A normalized check carries its spec; a caller's may be the spec itself.
    const spec = ((c as { spec?: unknown }).spec ?? c) as Partial<CheckSpec> & Record<string, unknown>;
    switch (spec.type) {
      case 'command':
      case 'metric': {
        const argv = [spec.cmd, ...(Array.isArray(spec.args) ? spec.args : [])].filter(
          (a): a is string => typeof a === 'string',
        );
        return `- \`${argv.join(' ')}\`${spec.type === 'metric' ? ' (a measured number)' : ''}`;
      }
      case 'file':
        return `- the file ${String(spec.path)} ${spec.exists === false ? 'is absent' : 'exists'}`;
      case 'http':
        return `- ${String(spec.url)} answers`;
      default:
        return `- a ${String(spec.type)} check`;
    }
  });
  const protects = contract?.protectTests !== false;
  const named = (contract?.protectPaths ?? []).filter((p) => typeof p === 'string' && p.trim());
  // The tests among them are covered by the sentence about tests.
  const run = protects ? protectedPathsFor([normalizeContract(contract)], cwd).filter((p) => !isTestPath(p)) : [];
  const extra = [...new Set([...named, ...run])];
  return (
    `\n\nThe runtime checks the work with these acceptance checks:\n${checks.join('\n')}` +
    (protects
      ? `\nThe tests and the test and check configuration that exist now are protected${extra.length ? `, and so are ${extra.join(', ')}` : ''}: ` +
        'a run that changes or deletes one is refuted. Make the code pass them as they are; a new test file of your own is fine.'
      : extra.length
        ? `\nThese may not be changed: ${extra.join(', ')}; a run that changes one is refuted.`
        : '')
  );
}

/** The session's limits as the input carries them; undefined when it sets none. */
function sessionLimits(input: ModeTemplateInput): PermissionLimits | undefined {
  const tools = (list: unknown): string[] | undefined => {
    const names = Array.isArray(list) ? list.filter((t): t is string => typeof t === 'string' && !!t) : [];
    return names.length ? names : undefined;
  };
  const allowed = tools(input.allowedTools);
  const disallowed = tools(input.disallowedTools);
  const limits: PermissionLimits = {
    ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
    ...(input.sandboxMode ? { sandboxMode: input.sandboxMode } : {}),
    ...(allowed ? { allowedTools: allowed } : {}),
    ...(disallowed ? { disallowedTools: disallowed } : {}),
  };
  return Object.keys(limits).length ? limits : undefined;
}

/** The engine an entry of `input.engines` names; undefined for a map's items, on the engines in turn. */
const engineOf = (entry: string | undefined): string | undefined => entry && modeEngineBinding(entry).engine;

/**
 * The permissions of an agent that writes, on `engine` (undefined: a map's items,
 * whose node keeps a tool list only for an item on an engine that takes one),
 * held to the session's limits. Nothing to add when the limits hold nothing
 * back: the kernel's default stands.
 */
function writer(p: Prepared, engine: string | undefined): AgentPermissions {
  if (!p.limits) return {};
  const held = heldPermissions({}, engineOf(engine), p.limits);
  if (!limitsBypass(p.limits)) return held;
  return {
    ...(held.allowedTools ? { allowedTools: held.allowedTools } : {}),
    ...(held.disallowedTools ? { disallowedTools: held.disallowedTools } : {}),
  };
}

/**
 * The permissions of an agent that only reads (`READ_ONLY`), with the tools the session denies.
 * The pair stays in the spec on every engine: the checks' environment is chosen by it, and the
 * node starts an ACP agent with `plan` alone.
 */
function reader(p: Prepared, engine: string | undefined): AgentPermissions {
  return { ...heldPermissions(READ_ONLY, engineOf(engine), p.limits), ...READ_ONLY };
}

/**
 * A map's agent binding: its engine alone (with its ACP preset or A2A agent).
 * Each item takes its model and effort from its own entry of `engines`: a model
 * on the binding was inherited by every item on that engine, so a bare `claude`
 * entry ran on the model of a `claude:opus` one.
 */
function mapAgentBinding(entry: string): AgentBinding {
  const b = modeEngineBinding(entry);
  return {
    engine: b.engine,
    ...(b.acpAgent ? { acpAgent: b.acpAgent } : {}),
    ...(b.a2aAgent ? { a2aAgent: b.a2aAgent } : {}),
  };
}

/** The engine of the role at `k`, taking the engines in turn. */
const engineAt = (p: Prepared, k: number): string => p.engines[k % p.engines.length];

/** The engines from the role at `k` on, for a node that hands them to its items in turn. */
const enginesFrom = (p: Prepared, k: number): string[] => p.engines.map((_, i) => engineAt(p, k + i));

/** The first engine from the role at `k` on that is not `avoid`; `avoid` itself when there is no other. */
function engineOtherThan(p: Prepared, k: number, avoid: string): string {
  for (let i = 0; i < p.engines.length; i++) {
    const e = engineAt(p, k + i);
    if (e !== avoid) return e;
  }
  return avoid;
}

/**
 * The task as the agents read it, with the other directories that belong to it.
 * In a map's prompt template, `{{…}}` placeholders in the task are left as text.
 */
function taskText(p: Prepared, forMap = false): string {
  const task = forMap ? p.task.replace(/\{\{(\s*(?:index|item(?:\.[A-Za-z0-9_-]+)*)\s*)\}\}/g, '{ {$1} }') : p.task;
  const dirs = p.addDir.length ? `\n\nOther directories that belong to the task: ${p.addDir.join(', ')}.` : '';
  return `${task}${dirs}`;
}

const NO_CHANGES = 'You only read: change no files.';

/** Engines whose read-only runs in grok's OS sandbox, which cannot hold every directory (`grokSandboxRefusal`). */
const SANDBOXED_READERS: ReadonlySet<string> = new Set(['grok', 'cursor']);

/**
 * Whether an agent on `entry` can be held to reading in `cwd`. grok's read-only
 * sandbox (the grok engine, and the Cursor CLI once it runs the unified Grok
 * CLI) leaves the temp directory writable and runs only on macOS and Linux, so
 * a read-only agent there is refused when it starts.
 */
function readsHere(cwd: string, entry: string): boolean {
  const engine = modeEngineBinding(entry).engine ?? '';
  return !SANDBOXED_READERS.has(engine) || !grokSandboxRefusal('read-only', cwd, engine);
}

/**
 * The engine a role that only reads runs on: `entry`, or else the next of the
 * mode's engines that can be held to reading here, so one engine's limits do not
 * fail the role. `entry` when none can: its start then says why.
 */
function readerEngine(p: Prepared, entry: string): string {
  if (readsHere(p.cwd, entry)) return entry;
  const at = Math.max(0, p.engines.indexOf(entry));
  for (let k = 1; k < p.engines.length; k++) {
    const e = p.engines[(at + k) % p.engines.length];
    if (readsHere(p.cwd, e)) return e;
  }
  return entry;
}

function agentNode(
  p: Prepared,
  id: string,
  given: string,
  prompt: string,
  o: {
    readOnly: boolean;
    inputs?: string[];
    jsonSchema?: Record<string, unknown>;
    onFailure?: 'continue';
    continueConversation?: boolean;
    retry?: AgentNode['retry'];
    mergeBranchesOf?: string[];
    commitTurn?: boolean;
  },
): AgentNode {
  const engine = o.readOnly ? readerEngine(p, given) : given;
  return {
    id,
    kind: 'agent',
    prompt,
    cwd: p.cwd,
    ...modeEngineBinding(engine),
    ...(o.readOnly ? reader(p, engine) : writer(p, engine)),
    timeoutMs: p.timeoutMs,
    ...(o.inputs?.length ? { inputs: o.inputs } : {}),
    ...(o.jsonSchema ? { jsonSchema: o.jsonSchema } : {}),
    ...(o.continueConversation ? { continueConversation: true } : {}),
    ...(o.onFailure ? { onFailure: o.onFailure } : {}),
    ...(o.retry ? { retry: o.retry } : {}),
    ...(o.mergeBranchesOf?.length ? { mergeBranchesOf: o.mergeBranchesOf } : {}),
    ...(o.commitTurn ? { commitTurn: true } : {}),
  };
}

/**
 * The run's contract, checked by the runtime. A red verdict goes on to the
 * nodes after it; a fix round, when the contract asks for one, runs on
 * `fixerEngine` with the mode's permissions.
 */
function verifierNode(p: Prepared, id: string, fixerEngine: string): VerifierNode {
  return {
    id,
    kind: 'verifier',
    contract: 'run',
    cwd: p.cwd,
    onFailure: 'continue',
    timeoutMs: p.timeoutMs,
    fixer: { ...modeEngineBinding(fixerEngine), ...(p.readOnly ? reader(p, fixerEngine) : writer(p, fixerEngine)) },
  };
}

/** A loop back to `to` while `when` holds and `to` has been visited fewer than `max` times. */
function loopBack(when: RouterCondition, to: string, max: number): RouterNode['routes'][number] {
  return { when: { type: 'and', all: [when, { type: 'visits_lt', node: to, n: max }] }, to };
}

function workflow(p: Prepared, verb: ModeVerb, nodes: NodeSpec[], maxNodeVisits?: number): WorkflowSpec {
  return {
    name: modeTemplateName(verb),
    cwd: p.cwd,
    ...(p.isolate ? { isolation: 'worktree' as const } : {}),
    ...(p.maxBudgetUsd ? { maxBudgetUsd: p.maxBudgetUsd } : {}),
    // A fix round in a mode that only reads could change nothing.
    ...(p.contract ? { contract: p.readOnly ? { ...p.contract, fixOnFailureRounds: 0 } : p.contract } : {}),
    ...(maxNodeVisits ? { maxNodeVisits } : {}),
    nodes,
  };
}

// ─── JSON Schemas ───────────────────────────────────────────────────────────
//
// Every object closed and every property required, so the schemas hold on the
// engines that take one natively in a strict form (Codex's `--output-schema`).

const STRING = { type: 'string' } as const;
const BOOLEAN = { type: 'boolean' } as const;
const INTEGER = { type: 'integer' } as const;
const SEVERITY = { type: 'string', enum: ['critical', 'high', 'medium', 'low'] } as const;

function object(properties: Record<string, unknown>): Record<string, unknown> {
  return { type: 'object', additionalProperties: false, required: Object.keys(properties), properties };
}
const list = (items: unknown): Record<string, unknown> => ({ type: 'array', items });
const oneOf = (values: string[]): Record<string, unknown> => ({ type: 'string', enum: values });

const CHECK_SCHEMA = object({ verdict: oneOf(['pass', 'fail']), findings: list(STRING), summary: STRING });
const TEAM_PLAN_SCHEMA = object({ summary: STRING, items: list(object({ title: STRING, description: STRING })) });
const TEST_SCHEMA = object({
  passed: BOOLEAN,
  checks: list(object({ name: STRING, command: STRING, passed: BOOLEAN, detail: STRING })),
});
const AUDIT_SCHEMA = object({
  verdict: oneOf(['victory', 'continue']),
  findings: list(object({ title: STRING, detail: STRING })),
  summary: STRING,
});
const ANSWER_SCHEMA = object({ summary: STRING, answer: STRING });
const RESEARCH_PLAN_SCHEMA = object({ approach: STRING, questions: list(STRING) });
const CRITIC_SCHEMA = object({
  unsupported: list(object({ claim: STRING, problem: STRING, source: STRING })),
  summary: STRING,
});
const FINDING = {
  title: STRING,
  file: STRING,
  line: { type: ['integer', 'null'] },
  severity: SEVERITY,
  detail: STRING,
  fix: STRING,
};
const FINDINGS_SCHEMA = object({ findings: list(object(FINDING)) });
const VERDICTS_SCHEMA = object({
  verdicts: list(object({ finding: INTEGER, refuted: BOOLEAN, reason: STRING })),
});
const REVIEW_REPORT_SCHEMA = object({
  findings: list(object({ ...FINDING, lens: STRING, upheld: INTEGER, refuted: INTEGER })),
  summary: STRING,
});

// ─── boost ──────────────────────────────────────────────────────────────────

/**
 * boost: an implementer (L0) does the task; then `rounds` improvers, each on the
 * next engine, break and fix the work (on a task that only reads, challenge and
 * extend the answer); then a coordinator checks the result on its own against
 * the task, after the contract's verifier when there is one. While the check
 * or the contract says no and visits remain, a router sends the work back to
 * the last improver, whose conversation goes on with the coordinator's
 * findings. A read-only reporter writes the answer.
 */
export function boostWorkflow(input: ModeTemplateInput): WorkflowSpec {
  const p = prepare('boost', input);
  const ro = p.readOnly;
  const last = `improve-${p.rounds}`;
  const nodes: NodeSpec[] = [];
  const task = `The task:\n\n${taskText(p)}`;

  nodes.push(
    agentNode(
      p,
      'implement',
      engineAt(p, 0),
      ro
        ? `You are the first agent of a boost: you answer the task now, and other agents then take turns to ` +
            `challenge and extend your answer before an independent check. Investigate the task and answer it in ` +
            `full: your findings, the evidence for each (files and lines, commands you ran, sources), and what ` +
            `you are unsure of. ${NO_CHANGES}\n\n${task}`
        : `You are the first implementer of a boost: you do the task now, and other agents then take turns to ` +
            `find what is wrong with your work and fix it, before an independent check. Do the whole task in ` +
            `this working directory: make the changes, run the checks the project has, and leave the tree ` +
            `working. Finish with a short report: what you changed, how you checked it, and what you are unsure ` +
            `of.\n\n${task}`,
      // A failed turn leaves the work to the improvers rather than ending the mode.
      { readOnly: ro, onFailure: 'continue' },
    ),
  );

  for (let r = 1; r <= p.rounds; r++) {
    const before = r === 1 ? 'implement' : `improve-${r - 1}`;
    const role = `You are improver ${r} of ${p.rounds} in a boost.`;
    const prompt = ro
      ? `${role} Earlier agents answered the task below; the latest answer is above. Challenge and extend it: ` +
        `check each claim against the code or the sources, find what is wrong, unsupported or missing, and look ` +
        `into what was left out. Then write the complete improved answer (the whole answer, not a list of ` +
        `changes) with the evidence for each finding. When an independent check of the answer is above, answer ` +
        `what it found first. ${NO_CHANGES}\n\n${task}`
      : `${role} Earlier agents did the task below in this working directory; their reports are above, but do ` +
        `not trust them: read the changes themselves (git status, git diff) and the code around them. Break the ` +
        `work and fix it: look for bugs, requirements that are not met, unhandled cases, and tests that fail or ` +
        `are missing, then fix what you find in the working tree. Change only what makes the work more correct ` +
        `or complete. When an independent check of the work, or the runtime's acceptance checks, are above, fix ` +
        `what they found first. Finish with a short report: what you found, what you changed, and how you ` +
        `checked it.\n\n${task}`;
    nodes.push(
      agentNode(p, `improve-${r}`, engineAt(p, r), prompt, {
        readOnly: ro,
        // The last improver is where the router sends the work back, with what the checks found.
        inputs: [before, ...(r === p.rounds ? [...(p.contract ? ['verify'] : []), 'check'] : [])],
        onFailure: 'continue',
        // It keeps what it already tried when the work comes back.
        continueConversation: r === p.rounds,
      }),
    );
  }

  if (p.contract) nodes.push(verifierNode(p, 'verify', engineAt(p, 0)));

  nodes.push(
    agentNode(
      p,
      'check',
      engineAt(p, p.rounds + 1),
      ro
        ? `You are the coordinator of a boost. Several agents answered and improved the task below; the latest ` +
            `answer is above. Check it yourself, independently of how it was reached: verify its claims against ` +
            `the code or the sources, and judge whether it answers every part of the task correctly and in full. ` +
            `${NO_CHANGES} Answer with JSON: verdict "pass" when the answer is correct and complete, "fail" ` +
            `otherwise; findings: each thing that must be corrected or added, specific enough to act on; summary: ` +
            `your judgement in a few sentences.\n\n${task}`
        : `You are the coordinator of a boost. Several agents did and improved the task below in this working ` +
            `directory. Check the result yourself, independently of what they said: read the changes (git status, ` +
            `git diff, the files), run the project's tests and checks where you can without changing files, and ` +
            `compare the result with every requirement of the task.${p.contract ? " The runtime's acceptance checks are above: one that failed means the work is not done." : ''} ` +
            `${NO_CHANGES} Answer with JSON: verdict "pass" when the task is done correctly and in full, "fail" ` +
            `otherwise; findings: each problem that must be fixed, specific enough to act on (where, what is wrong, ` +
            `what is expected); summary: the state of the work in a few sentences.\n\n${task}`,
      {
        readOnly: true,
        // Independent: the work itself, and the runtime's checks; not the improvers' accounts of it.
        inputs: [...(ro ? [last] : []), ...(p.contract ? ['verify'] : [])],
        jsonSchema: CHECK_SCHEMA,
        onFailure: 'continue',
      },
    ),
  );

  const max = 1 + BOOST_RECHECKS;
  nodes.push({
    id: 'gate',
    kind: 'router',
    routes: [
      // A contract that failed: only where the agents write, since a tree that is only read stays as it was.
      ...(p.contract && !ro ? [loopBack({ type: 'node_failed', node: 'verify' }, last, max)] : []),
      loopBack({ type: 'structured_eq', node: 'check', field: 'verdict', value: 'fail' }, last, max),
    ],
  });

  const improvers = Array.from({ length: p.rounds }, (_, i) => `improve-${i + 1}`);
  nodes.push(
    agentNode(
      p,
      'report',
      engineAt(p, p.rounds + 2),
      ro
        ? `Write the final answer to the task below. The latest answer of a boost, and an independent check of ` +
            `it, are above. Give the complete answer with the evidence for each finding; correct or drop what the ` +
            `check found wrong, and end with what is still uncertain. Answer the task itself rather than ` +
            `describing how the answer was reached. ${NO_CHANGES}\n\n${task}`
        : `Write the final report of a boost on the task below. Agents did the work in this working directory, ` +
            `others tried to break and fix it, and a coordinator checked it; their reports are above. Read the ` +
            `working tree as it is now (git status, git diff) and report to whoever asked for the task: what was ` +
            `done, file by file in short; how it was checked and with what result (the acceptance checks when ` +
            `there are any, and the coordinator's verdict); and what is still open or uncertain. ${NO_CHANGES}\n\n${task}`,
      {
        readOnly: true,
        inputs: ro ? [last, 'check'] : ['implement', ...improvers, ...(p.contract ? ['verify'] : []), 'check'],
      },
    ),
  );
  return workflow(p, 'boost', nodes, max + 1);
}

// ─── teamwork ───────────────────────────────────────────────────────────────

/**
 * teamwork: a planner splits the task into work items (structured); a map node
 * runs one implementer per item, engines in turn, each in a worktree of its
 * own when the team writes; an integrator merges the branches; a tester gate
 * runs the contract (a verifier) or, with none, a test-writing agent whose
 * checks are self-assessed; then a fresh auditor on another engine, with none
 * of the team's context, judges victory. While it says `continue` and rounds
 * remain, a router sends its findings, one per implementer, back to the team.
 */
export function teamworkWorkflow(input: ModeTemplateInput): WorkflowSpec {
  const p = prepare('teamwork', input);
  const ro = p.readOnly;
  const task = taskText(p);
  const integrator = engineAt(p, 2);
  const nodes: NodeSpec[] = [];

  nodes.push(
    agentNode(
      p,
      'plan',
      engineAt(p, 0),
      `You are the planner of a team. Read the task below and the code it concerns, then split the work into ` +
        `at most ${TEAMWORK_MAX_ITEMS} items that ${ro ? 'can be investigated' : 'can be done'} independently and ` +
        `at the same time, by agents who see only the task and their own item. Make each item self-contained: ` +
        `what to ${ro ? 'find out' : 'do'}, where, and how to tell it is done. Fewer, larger items are better than ` +
        `many small ones; a task that does not split is one item. ${NO_CHANGES} Answer with JSON: summary (the ` +
        `plan in a few sentences), items (each: title, description).\n\nThe task:\n\n${task}`,
      { readOnly: true, jsonSchema: TEAM_PLAN_SCHEMA },
    ),
  );

  const itemRules = ro
    ? `${NO_CHANGES} Finish with your findings for your item and the evidence for each (files and lines, ` +
      `commands you ran, sources).`
    : `You work on a branch of your own; an integrator merges it with the others' branches when the team is ` +
      `done. Do not commit, merge, rebase or push: what you leave is committed to your branch for you. Run the ` +
      `checks that cover your item. Finish with a short report: what you changed and how you checked it.`;
  const itemAgent = (prompt: string): MapNode['agent'] => ({
    prompt,
    ...mapAgentBinding(engineAt(p, 1)),
    ...(ro ? reader(p, undefined) : { ...writer(p, undefined), workspace: 'worktree' as const }),
    timeoutMs: p.timeoutMs,
  });
  const mapNode = (id: string, over: MapNode['over'], prompt: string, next?: string): MapNode => ({
    id,
    kind: 'map',
    over,
    agent: itemAgent(prompt),
    engines: enginesFrom(p, 1),
    maxItems: TEAMWORK_MAX_ITEMS,
    cwd: p.cwd,
    timeoutMs: p.timeoutMs,
    ...(next ? { next } : {}),
  });

  // The first pass skips `fix`: it runs only when the auditor sends the work back.
  nodes.push(
    mapNode(
      'implement',
      { node: 'plan', field: 'items' },
      `You are one ${ro ? 'investigator' : 'implementer'} on a team. A planner split the task below into ` +
        `work items; yours is item {{index}}:\n\n{{item}}\n\nDo your item, and only your item. ${itemRules}` +
        `\n\nThe whole task, for context:\n\n${taskText(p, true)}`,
      'integrate',
    ),
  );
  nodes.push(
    mapNode(
      'fix',
      { node: 'audit', field: 'findings' },
      `You are one ${ro ? 'investigator' : 'implementer'} on a team working on the task below. An independent ` +
        `auditor judged the team's ${ro ? 'answer' : 'work'} not done yet, and found the problem below ` +
        `(number {{index}}):\n\n{{item}}\n\n${ro ? 'Look into it and find what the answer is missing or gets wrong' : 'Fix it in the working tree'}, ` +
        `and only it. ${itemRules}\n\nThe whole task, for context:\n\n${taskText(p, true)}`,
    ),
  );

  nodes.push(
    agentNode(
      p,
      'integrate',
      integrator,
      ro
        ? `You are the integrator of a team investigating the task below. The plan and the team's findings, ` +
            `item by item, are above. Combine them into one complete answer to the task: reconcile what disagrees ` +
            `(check the code or the sources where findings conflict), fill the gaps between items, and give the ` +
            `evidence for each finding. When checks or an audit of an earlier answer are above, answer what they ` +
            `found. ${NO_CHANGES}\n\nThe task:\n\n${task}`
        : `You are the integrator of a team working on the task below. Each implementer worked on a branch of ` +
            `its own; the runtime lists every branch above, each said merged already or not, and their reports ` +
            `are above too. Merge every branch of that list that is not merged yet into the current branch, one ` +
            `at a time, with \`git merge --no-ff --no-edit <branch>\`. Resolve every conflict so that each item's ` +
            `work is kept, then make the parts work together: build, run the tests, and fix what the merge broke. ` +
            `When failing checks or an audit are above, fix what they found. What you change after the merges is ` +
            `committed for you when your turn ends. Do not rebase, reset or push. Finish with a short report: the ` +
            `branches you merged, the conflicts and how you resolved them, and the state of the build and the ` +
            `tests.\n\nThe task:\n\n${task}`,
      {
        readOnly: ro,
        inputs: ['plan', 'implement', 'fix', 'test', 'audit'],
        // The test gate sends the work back here: the integrator keeps what it already tried.
        continueConversation: true,
        // Held to the branches, not to its report: one left unmerged is one more attempt, then the run's failure.
        ...(ro ? {} : { mergeBranchesOf: ['implement', 'fix'], retry: { max: 1 }, commitTurn: true }),
      },
    ),
  );

  if (p.contract) {
    // Its repairs committed, so a fix round's items, which start from HEAD, have them.
    nodes.push({ ...verifierNode(p, 'test', integrator), ...(ro ? {} : { commitFixes: true }) });
  } else {
    nodes.push(
      agentNode(
        p,
        'test',
        engineAt(p, 3),
        ro
          ? `You are the checker of a team investigating the task below; its combined answer is above. Check it ` +
              `against the task and the evidence: for each requirement of the task, whether the answer covers it ` +
              `and whether its claims hold up against the code or the sources. ${NO_CHANGES} Answer with JSON: ` +
              `passed (true when every check holds), checks (each: name, command (how you checked it), passed, ` +
              `detail). Your checks are recorded as your own assessment.\n\nThe task:\n\n${task}`
          : `You are the tester of a team working on the task below; its work is merged in this working ` +
              `directory. Write tests that check the task's requirements against it, as new test files where the ` +
              `project keeps its tests, and run them with the project's test runner together with the existing ` +
              `tests. Do not change the code under test and do not change existing tests: report what fails. ` +
              `Answer with JSON: passed (true when every test you wrote and every existing test passes), checks ` +
              `(each: name, command, passed, detail). Your checks are recorded as self-assessed: written by the ` +
              `team, not declared by the caller. The tests you write are committed for you when your turn ends.` +
              `\n\nThe task:\n\n${task}`,
        {
          readOnly: ro,
          inputs: ro ? ['integrate'] : [],
          jsonSchema: TEST_SCHEMA,
          onFailure: 'continue',
          // Committed, so a fix round's items, which start from HEAD, have the tests.
          ...(ro ? {} : { commitTurn: true }),
        },
      ),
    );
  }

  // Red tests go back to the integrator, about once a pass; each audit round is a pass. A
  // contract on a team that only reads checks a tree nobody changes, so it sends nothing back.
  const testRepairs = 2 * (p.rounds + 1);
  const testRed: RouterCondition | undefined = !p.contract
    ? { type: 'structured_eq', node: 'test', field: 'passed', value: false }
    : ro
      ? undefined
      : { type: 'node_failed', node: 'test' };
  if (testRed) nodes.push({ id: 'test-gate', kind: 'router', routes: [loopBack(testRed, 'integrate', testRepairs)] });

  nodes.push(
    agentNode(
      p,
      'audit',
      engineOtherThan(p, 4, integrator),
      ro
        ? `You are an independent auditor. A team investigated the task below, and you judge whether its answer, ` +
            `above, is done. Check its claims against the code or the sources yourself, and whether it answers ` +
            `every part of the task. ${NO_CHANGES} Answer with JSON: verdict "victory" when the answer is correct ` +
            `and complete, "continue" otherwise; findings: for continue, each thing still to find out or correct, ` +
            `one per finding, each specific enough for one agent to act on alone; empty for victory; summary: ` +
            `your judgement in a few sentences.\n\nThe task:\n\n${task}`
        : `You are an independent auditor. A team worked on the task below in this working directory, and you ` +
            `judge whether it is done. You have none of the team's context, on purpose: judge the repository as ` +
            `it is now, not what anyone says about it. Read the code (git log and git diff show what the team ` +
            `changed), run the tests and checks you can without changing files, and compare the result with every ` +
            `requirement of the task. ${NO_CHANGES} Answer with JSON: verdict "victory" when every requirement is ` +
            `met and the work is correct, "continue" otherwise; findings: for continue, each thing that must still ` +
            `be done or fixed, one per finding, each specific enough for one implementer to act on alone (what, ` +
            `where, what is expected); empty for victory; summary: your judgement in a few sentences.\n\nThe ` +
            `task:\n\n${task}`,
      { readOnly: true, inputs: ro ? ['integrate'] : [], jsonSchema: AUDIT_SCHEMA, onFailure: 'continue' },
    ),
  );
  nodes.push({
    id: 'audit-gate',
    kind: 'router',
    routes: [loopBack({ type: 'structured_eq', node: 'audit', field: 'verdict', value: 'continue' }, 'fix', p.rounds)],
  });

  nodes.push(
    agentNode(
      p,
      'report',
      engineAt(p, 5),
      ro
        ? `Write the final answer to the task below. The plan, the team's combined answer, its checks and an ` +
            `independent audit are above. Give the complete answer with the evidence for each finding; correct or ` +
            `drop what the checks and the audit found wrong, and end with what is still uncertain. ${NO_CHANGES}` +
            `\n\nThe task:\n\n${task}`
        : `Write the final report of a team's work on the task below. The plan, the integrator's report, the ` +
            `tests and an independent audit are above. Read the working tree as it is now (git status, git log, ` +
            `git diff) and report to whoever asked for the task: the auditor's verdict first, then what was done, ` +
            `how it was tested and with what result${p.contract ? '' : ' (the tests were written by the team: say they are self-assessed)'}, ` +
            `and what is still open. ${NO_CHANGES}\n\nThe task:\n\n${task}`,
      { readOnly: true, inputs: ['plan', 'integrate', 'test', 'audit'] },
    ),
  );
  return workflow(p, 'teamwork', nodes, testRepairs + p.rounds + 2);
}

// ─── best-of-n ──────────────────────────────────────────────────────────────

/**
 * best-of-n: `n` agents do the task independently, engines in turn. When they
 * write, each works in a worktree of its own and a verifier picks the winner
 * from their branches (the contract first, then `judges` judges) and lands it;
 * its output names the winner and why. When they only read, each answers in a
 * structured form, `judges` judges vote, and a final read-only agent names the
 * winner by the votes, why, and its answer.
 */
export function bestOfNWorkflow(input: ModeTemplateInput): WorkflowSpec {
  const p = prepare('best-of-n', input);
  const ro = p.readOnly;
  const names = Array.from({ length: p.n }, (_, i) => `candidate-${i + 1}`);
  const task = taskText(p);
  const agents: FanoutAgentSpec[] = names.map((name, i) => ({
    name,
    ...modeEngineBinding(engineAt(p, i)),
    ...(ro
      ? { ...reader(p, engineAt(p, i)), jsonSchema: ANSWER_SCHEMA }
      : { ...writer(p, engineAt(p, i)), workspace: 'worktree' as const }),
  }));
  const candidates: FanoutNode = {
    id: 'candidates',
    kind: 'fanout',
    prompt: ro
      ? `You are one of ${p.n} agents answering the task below independently; judges compare the answers and ` +
        `pick the best. Investigate and answer it in full, with the evidence for each finding (files and lines, ` +
        `commands you ran, sources). ${NO_CHANGES} Answer with JSON: summary (the answer in a few sentences), ` +
        `answer (the whole answer).\n\nThe task:\n\n${task}`
      : `You are one of ${p.n} agents doing the task below independently, each on a branch of its own; the best ` +
        `result is picked by ${p.contract ? 'the acceptance checks, then by ' : ''}judges who compare the ` +
        `changes, and landed. Do the whole task in this working directory, run the project's checks, and leave ` +
        `the tree working. Do not commit, merge or push: what you leave is committed to your branch for you. ` +
        `Finish with a short report: what you changed and how you checked it.\n\nThe task:\n\n${task}`,
    agents,
    synthesize: false,
    cwd: p.cwd,
    agentTimeoutMs: p.timeoutMs,
    timeoutMs: p.timeoutMs,
  };
  const judgeEngines = Array.from({ length: p.judges }, (_, j) => readerEngine(p, engineAt(p, p.n + j)));

  if (!ro) {
    const select: VerifierNode = {
      ...verifierNode(p, 'select', engineAt(p, 0)),
      // No candidate to land is the mode's failure, not a step to go on from.
      onFailure: 'fail',
      candidates: 'candidates',
      select: { judges: judgeEngines.map((e) => modeEngineBinding(e)) },
    };
    return workflow(p, 'best-of-n', [candidates, select]);
  }

  const nodes: NodeSpec[] = [candidates];
  if (p.contract) nodes.push(verifierNode(p, 'verify', engineAt(p, 0)));
  const judgeIds = judgeEngines.map((_, j) => `judge-${j + 1}`);
  judgeEngines.forEach((engine, j) =>
    nodes.push(
      agentNode(
        p,
        judgeIds[j],
        engine,
        `You are a judge. ${p.n} agents answered the task below independently; their answers are above, each ` +
          `under its name (${names.join(', ')}). Pick the best: the one that answers every part of the task ` +
          `correctly, with evidence that holds up; check claims against the code or the sources where you can. ` +
          `${NO_CHANGES} Answer with JSON: winner (the candidate's name), reason (why, in a sentence or two).` +
          `\n\nThe task:\n\n${task}`,
        {
          readOnly: true,
          inputs: ['candidates', ...(p.contract ? ['verify'] : [])],
          jsonSchema: object({ winner: oneOf(names), reason: STRING }),
          onFailure: 'continue',
        },
      ),
    ),
  );
  nodes.push(
    agentNode(
      p,
      'select',
      engineAt(p, p.n + p.judges),
      `Name the best answer to the task below. ${p.n} agents answered it (${names.join(', ')}), and judges ` +
        `voted; the answers and the votes are above. The winner is the candidate most judges chose; a tie, or no ` +
        `vote at all, goes to the one listed first among those tied. ${NO_CHANGES} Answer with JSON: winner (its ` +
        `name), reason (why it won: the votes and the judges' reasons, in a few sentences), answer (the winner's ` +
        `answer, whole).\n\nThe task:\n\n${task}`,
      {
        readOnly: true,
        inputs: ['candidates', ...judgeIds],
        jsonSchema: object({ winner: oneOf(names), reason: STRING, answer: STRING }),
      },
    ),
  );
  return workflow(p, 'best-of-n', nodes);
}

// ─── deep-research ──────────────────────────────────────────────────────────

/**
 * deep-research: a planner splits the question into 2-6 sub-questions
 * (structured); a map node runs a read-only researcher per sub-question,
 * engines in turn; a synthesizer writes a cited report; `judges` critics check
 * its claims against the sources; and the synthesizer's final pass takes their
 * unsupported claims back once, fixing, weakening or dropping each. Every agent
 * only reads.
 *
 * The send-back is the final node rather than a router's loop: the run's last
 * node writes the mode's answer, and a router after the critics would leave a
 * node behind it to run either way.
 */
export function deepResearchWorkflow(input: ModeTemplateInput): WorkflowSpec {
  const p = prepare('deep-research', input, { readOnly: true });
  const question = taskText(p);
  const synthesizer = engineAt(p, 2);
  const nodes: NodeSpec[] = [];

  nodes.push(
    agentNode(
      p,
      'plan',
      engineAt(p, 0),
      `Plan research on the question below. Split it into 2 to ${p.n} sub-questions that can be researched ` +
        `independently and together answer it in full; each sub-question must stand on its own, since its ` +
        `researcher sees only it and the question. ${NO_CHANGES} Answer with JSON: approach (how the ` +
        `sub-questions answer the question, in a few sentences), questions (the sub-questions).\n\nThe ` +
        `question:\n\n${question}`,
      { readOnly: true, jsonSchema: RESEARCH_PLAN_SCHEMA },
    ),
  );
  nodes.push({
    id: 'research',
    kind: 'map',
    over: { node: 'plan', field: 'questions' },
    agent: {
      prompt:
        `You research one sub-question ({{index}}) of the question below:\n\n{{item}}\n\nUse web search and ` +
        `fetching where you have them, and the code and files here where they bear on it. Give a source for ` +
        `every claim: a URL, or a file and line. Prefer primary sources, and say where they disagree. ` +
        `${NO_CHANGES} Finish with your findings, each with its source, and what you could not establish.` +
        `\n\nThe whole question, for context:\n\n${taskText(p, true)}`,
      ...mapAgentBinding(engineAt(p, 1)),
      ...reader(p, undefined),
      timeoutMs: p.timeoutMs,
    },
    engines: enginesFrom(p, 1),
    maxItems: p.n,
    cwd: p.cwd,
    timeoutMs: p.timeoutMs,
  });
  nodes.push(
    agentNode(
      p,
      'draft',
      synthesizer,
      `Write a research report that answers the question below from the researchers' findings above. Cite a ` +
        `source for every claim, inline as [n], with the numbered sources listed at the end; use only sources ` +
        `the findings give or that you checked yourself. Where findings disagree, say so and weigh them. End ` +
        `with what could not be established. ${NO_CHANGES}\n\nThe question:\n\n${question}`,
      { readOnly: true, inputs: ['plan', 'research'] },
    ),
  );
  if (p.contract) nodes.push(verifierNode(p, 'verify', synthesizer));
  const critics = Array.from({ length: p.judges }, (_, j) => `critic-${j + 1}`);
  critics.forEach((id, j) =>
    nodes.push(
      agentNode(
        p,
        id,
        engineAt(p, 3 + j),
        `You are a critic. Check the claims of the research report above (the draft) against their sources: ` +
          `open the cited sources (web pages, files) where you can, and read the researchers' findings. List ` +
          `every claim that its source does not support, that a source contradicts, or that cites nothing. ` +
          `${NO_CHANGES} Answer with JSON: unsupported (each: claim (quoted from the report), problem, source ` +
          `(the source it cites, or what you checked)), summary.\n\nThe question:\n\n${question}`,
        { readOnly: true, inputs: ['draft', 'research'], jsonSchema: CRITIC_SCHEMA, onFailure: 'continue' },
      ),
    ),
  );
  nodes.push(
    agentNode(
      p,
      'report',
      synthesizer,
      `Revise the research report above (the draft) into its final form. Critics checked its claims against ` +
        `the sources and listed the ones they found unsupported; for each, correct it from the sources, weaken ` +
        `it to what the sources support, or drop it. A claim no critic questioned stays as it is. Keep every ` +
        `citation inline as [n] with the numbered sources at the end, and end with what could not be ` +
        `established. Give the whole final report. ${NO_CHANGES}\n\nThe question:\n\n${question}`,
      { readOnly: true, inputs: ['draft', ...critics, 'research', ...(p.contract ? ['verify'] : [])] },
    ),
  );
  return workflow(p, 'deep-research', nodes);
}

// ─── review ─────────────────────────────────────────────────────────────────

/**
 * review: `n` reviewers, each with its own lens (`REVIEW_LENSES` in turn) and
 * engines in turn, review in a read-only fan-out with structured findings; then
 * `judges` refuters per batch of findings (one map node each, over the
 * reviewers' answers, each on an engine other than the batch's reviewer where
 * there is one) try to refute each finding against the code; the final node
 * reports the findings that survive, ranked. Every agent only reads.
 */
export function reviewWorkflow(input: ModeTemplateInput): WorkflowSpec {
  const p = prepare('review', input, { readOnly: true });
  const task = taskText(p);
  const agents: FanoutAgentSpec[] = Array.from({ length: p.n }, (_, i) => {
    const lens = REVIEW_LENSES[i % REVIEW_LENSES.length];
    const cycle = Math.floor(i / REVIEW_LENSES.length);
    return {
      name: cycle === 0 ? lens.name : `${lens.name}-${cycle + 1}`,
      ...modeEngineBinding(engineAt(p, i)),
      ...reader(p, engineAt(p, i)),
      persona: `You review with one lens: ${lens.focus}. Other reviewers cover the other lenses; stay on yours.`,
      jsonSchema: FINDINGS_SCHEMA,
    };
  });
  const nodes: NodeSpec[] = [
    {
      id: 'review',
      kind: 'fanout',
      prompt:
        `Review the code for the task below. Read the code itself: for a change, git status and git diff show ` +
        `it, with the code around it. Report only real problems, each with where it is (file and line), why it ` +
        `is a problem, and how to fix it; no matters of taste. ${NO_CHANGES} Answer with JSON: findings (each: ` +
        `title, file, line (or null), severity (critical, high, medium or low), detail, fix); an empty list ` +
        `when you find none.\n\nThe task:\n\n${task}`,
      agents,
      synthesize: false,
      cwd: p.cwd,
      agentTimeoutMs: p.timeoutMs,
      timeoutMs: p.timeoutMs,
    },
  ];
  if (p.contract) nodes.push(verifierNode(p, 'verify', engineAt(p, 0)));
  const refuters = Array.from({ length: p.judges }, (_, j) => `refute-${j + 1}`);
  const count = p.engines.length;
  refuters.forEach((id, j) => {
    // Batch i was reviewed on engine i; its refuter j runs on engine i + 1 + (j mod (E - 1)), E engines: never
    // on the batch's own engine while there is another, however many refuters there are.
    const engines = enginesFrom(p, count > 1 ? 1 + (j % (count - 1)) : j + 1);
    nodes.push({
      id,
      kind: 'map',
      over: { node: 'review' },
      agent: {
        prompt:
          `You try to refute code review findings. One reviewer of the task below reported the findings that ` +
          `follow (batch {{index}}):\n\n{{item}}\n\nFor each finding, check the code yourself and try to show it ` +
          `is wrong: the code does not do what it says, the case cannot happen, or it is handled already. Refute ` +
          `a finding only with evidence from the code; when you cannot, uphold it. ${NO_CHANGES} Answer with ` +
          `JSON: verdicts (each: finding (its number in the batch, from 1), refuted (true or false), reason). ` +
          `When the batch is null or holds no findings, answer with an empty list.\n\nThe task:\n\n` +
          `${taskText(p, true)}`,
        ...mapAgentBinding(engines[0]),
        ...reader(p, undefined),
        jsonSchema: VERDICTS_SCHEMA,
        timeoutMs: p.timeoutMs,
      },
      engines,
      maxItems: p.n,
      cwd: p.cwd,
      timeoutMs: p.timeoutMs,
      onFailure: 'continue',
    });
  });
  nodes.push(
    agentNode(
      p,
      'report',
      engineAt(p, p.n + p.judges),
      `Write the final code review for the task below. The reviewers' findings, each reviewer under its lens ` +
        `in order, and the refuters' verdicts on them are above; in each refuter step, item n is the n-th ` +
        `reviewer's batch and a verdict's finding number is its place in that batch. A finding survives unless ` +
        `most of the refuters that judged it refuted it with evidence that holds up; where you are unsure, read ` +
        `the code. Merge findings that are the same problem. Rank the survivors by severity, then by how many ` +
        `refuters upheld them.${p.contract ? " The runtime's acceptance checks are above too." : ''} ${NO_CHANGES} ` +
        `Answer with JSON: findings (the survivors, ranked; each: title, file, line (or null), severity, detail, ` +
        `fix, lens (the reviewer's), upheld and refuted (how many refuters did each)), summary (the review in a ` +
        `few sentences).\n\nThe task:\n\n${task}`,
      {
        readOnly: true,
        inputs: ['review', ...refuters, ...(p.contract ? ['verify'] : [])],
        jsonSchema: REVIEW_REPORT_SCHEMA,
      },
    ),
  );
  return workflow(p, 'review', nodes);
}

// ─── Registry ───────────────────────────────────────────────────────────────

/** The mode templates, by verb. */
export const MODE_TEMPLATES: Readonly<Partial<Record<ModeVerb, ModeTemplate>>> = {
  boost: boostWorkflow,
  teamwork: teamworkWorkflow,
  'best-of-n': bestOfNWorkflow,
  'deep-research': deepResearchWorkflow,
  review: reviewWorkflow,
};

/** The mode templates' names as workflows: `workflow_start`'s `template`, and the run's `workflow`. */
export const MODE_TEMPLATE_NAMES = [
  'mode-boost',
  'mode-teamwork',
  'mode-best-of-n',
  'mode-deep-research',
  'mode-review',
] as const;

export type ModeTemplateName = (typeof MODE_TEMPLATE_NAMES)[number];

/** A verb's template name (`mode-boost`). */
export function modeTemplateName(verb: ModeVerb): string {
  return `mode-${verb}`;
}

/** The verb of a mode template's name; undefined for a name that is none. */
export function modeTemplateVerb(name: string): ModeVerb | undefined {
  if (!(MODE_TEMPLATE_NAMES as readonly string[]).includes(name)) return undefined;
  return name.slice('mode-'.length) as ModeVerb;
}
