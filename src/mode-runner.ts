/**
 * Runs a send as a mode (`src/modes.ts`): the route `resolveModeRoute` picks,
 * taken, and what came of it as a `ModeResult`.
 *
 *  - `native`: the session's own turn, through the entry's command (the
 *    per-send command path; an RPC on an engine whose commands are calls), or,
 *    for Claude Code's workflow, a plain turn on a session started with
 *    `ultracode`. The send waits for background work its turn leaves running.
 *  - `source`: a child session on the engine that has the mode, named
 *    `<session>-<verb>-<n>`, in the session's directory, held to reading when
 *    the session is, on the session's `fallbackEngines`, working for the
 *    session (its spend counts in the session's tree and under its caps), and
 *    stopped when the send returns.
 *  - `clawo`: clawo's template for the verb (`kernel/templates/modes.ts`), or
 *    the goal workflow for `goal`, started as a workflow run whose parent is the
 *    session, and waited for within the mode's time. The run counts in the
 *    session's tree while it runs and after (`RunRecord.parentSession`): its
 *    spend, and its being busy.
 *
 * The session manager is the host: everything here that touches a session or a
 * run goes through `ModeHost`, so the runner is tested with fakes.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { defaultEngine } from './clawo-config.js';
import { delegateTarget, engineAllowed } from './delegation.js';
import type { FallbackTarget } from './failover.js';
import { exec } from './kernel/exec.js';
import { goalWorkflow } from './kernel/templates/index.js';
import { MODE_TEMPLATES, modeTemplateDefaults, type ModeTemplateInput } from './kernel/templates/modes.js';
import { GOAL_ENGINES, type NodeSpec, type RunRecord, type SwarmNode, type WorkflowSpec } from './kernel/types.js';
import { clawoRefusal, resolveModeRoute, type ModeDefaults } from './mode-resolver.js';
import {
  MODE_DEFAULT_TIMEOUT_MIN,
  modeLandsOnBranch,
  parseModeSpec,
  type ModeMember,
  type ModeOptions,
  type ModeResult,
  type ModeRouteDecision,
  type ModeSpec,
  type ModeVerb,
  type NativeModes,
} from './modes.js';
import { runsDir } from './run-ledger.js';
import { DEFAULT_SWARM_TURN_TIMEOUT_MS } from './swarm.js';
import type {
  EngineQuota,
  EngineType,
  PermissionMode,
  QuotaWindow,
  SendOptions,
  SendResult,
  SessionConfig,
} from './types.js';
import { captureBaseline } from './verify/baseline.js';
import type { AcceptanceContract } from './verify/contract.js';

/** The longest `text` a mode returns; the whole text is written to a file beside it. */
export const MODE_TEXT_CHARS = 20_000;

/** How long `auto` waits for an engine's quota before it calls the engine anyway. */
const QUOTA_READ_MS = 10_000;

/** ACP presets whose agent runs on one of clawo's engines, and so on that engine's quota. */
const ACP_PRESET_QUOTA: Readonly<Record<string, string>> = { grok: 'grok', 'agy-acp': 'agy', cursor: 'cursor' };

/**
 * How far a session's agent may go, as the agents it starts are held to it: its permission mode
 * and the sandbox its turns run in (its engine's default included), and the tools it allows or
 * removes, on `engine`, the session's own.
 */
export interface SessionLimits {
  engine: EngineType;
  /** `bypassPermissions` for a session that skips permission checks however it was told to. */
  permissionMode?: PermissionMode;
  sandboxMode?: SessionConfig['sandboxMode'];
  /** The sandbox the session was given, apart from its engine's default: what a remote agent takes. */
  givenSandbox?: SessionConfig['sandboxMode'];
  allowedTools?: string[];
  disallowedTools?: string[];
}

/** Engines whose turns run in a sandbox of their own by default. */
const SANDBOXED_BY_DEFAULT: ReadonlySet<string> = new Set(['codex', 'codex-app']);
/** Engines that hold an agent's commands in an OS sandbox when given `workspace-write`. */
const WORKSPACE_SANDBOX_ENGINES: ReadonlySet<string> = new Set(['codex', 'codex-app', 'grok', 'cursor']);
/** Engines that read `allowedTools` / `disallowedTools` as Claude Code's permission rules. */
const TOOL_RULE_ENGINES: ReadonlySet<string> = new Set(['claude', 'grok']);

/** The limits of a session on `engine` so configured. */
export function sessionLimits(config: Partial<SessionConfig>, engine: EngineType): SessionLimits {
  const given = config.sandboxMode;
  const sandboxMode = given ?? (SANDBOXED_BY_DEFAULT.has(engine) ? 'workspace-write' : undefined);
  // Codex runs every command its sandbox allows: with none, it bypasses whatever the permission mode says.
  const bypasses =
    sandboxMode !== 'read-only' &&
    (config.dangerouslySkipPermissions === true ||
      (SANDBOXED_BY_DEFAULT.has(engine) && given === 'danger-full-access'));
  const permissionMode = bypasses ? 'bypassPermissions' : config.permissionMode;
  return {
    engine,
    ...(permissionMode ? { permissionMode } : {}),
    ...(sandboxMode ? { sandboxMode } : {}),
    ...(given ? { givenSandbox: given } : {}),
    ...(config.allowedTools?.length ? { allowedTools: [...config.allowedTools] } : {}),
    ...(config.disallowedTools?.length ? { disallowedTools: [...config.disallowedTools] } : {}),
  };
}

/** Whether a session with these limits runs anything unsandboxed with no permission asked. */
export function limitsBypass(limits: SessionLimits): boolean {
  return (
    limits.permissionMode === 'bypassPermissions' &&
    (limits.sandboxMode === undefined || limits.sandboxMode === 'danger-full-access')
  );
}

/**
 * What a writing agent the session starts on `target` is held to (a mode's child, a delegate, a
 * goal's or a swarm's agent). On the session's own engine, the session's limits as they are; on
 * another, the same reach in that engine's words: a session that bypasses gives `bypassPermissions`;
 * any other gives `acceptEdits`, with its commands in a `workspace-write` sandbox on an engine that
 * has one (Codex, grok, Cursor), so no agent goes past the session. Tool limits go to an engine
 * that reads them (Claude Code, grok); on one that cannot, they keep the agent short of
 * bypassing. An engine with no such sandbox (an A2A agent among them, which works on its own
 * machine) takes the sandbox the session was given, if any.
 */
export function childLimits(limits: SessionLimits, target: EngineType): ChildLimits {
  const same = target === limits.engine;
  const tools: ChildLimits =
    same || TOOL_RULE_ENGINES.has(target)
      ? {
          ...(limits.allowedTools ? { allowedTools: [...limits.allowedTools] } : {}),
          ...(limits.disallowedTools ? { disallowedTools: [...limits.disallowedTools] } : {}),
        }
      : {};
  const given: ChildLimits = limits.givenSandbox ? { sandboxMode: limits.givenSandbox } : {};
  if (same) return { ...(limits.permissionMode ? { permissionMode: limits.permissionMode } : {}), ...given, ...tools };
  if (limitsBypass(limits) && (TOOL_RULE_ENGINES.has(target) || !limits.disallowedTools?.length)) {
    return { permissionMode: 'bypassPermissions', ...given, ...tools };
  }
  return {
    permissionMode: 'acceptEdits',
    ...(WORKSPACE_SANDBOX_ENGINES.has(target) ? { sandboxMode: 'workspace-write' } : given),
    ...tools,
  };
}

/** What `childLimits` sets on an agent's session. */
export type ChildLimits = Partial<
  Pick<SessionConfig, 'permissionMode' | 'sandboxMode' | 'allowedTools' | 'disallowedTools'>
>;

/** What the runner needs to know of the session a mode runs for. */
export interface ModeSessionView {
  engine: EngineType;
  /** The session's engine as a route names it: `claude`, `acp:<preset>`. */
  target: string;
  config: SessionConfig;
  cwd: string;
  readOnly: boolean;
  nativeModes?: NativeModes;
  /** The engines the session may hand work to (`delegation.engines`). */
  allowedEngines?: string[];
  /** What is left under the spend caps over the session (USD); undefined when none applies. */
  budgetLeftUsd?: number;
  /** How far the session's agent may go; the agents a mode starts go no further. */
  limits?: SessionLimits;
}

/** What agy's agents of a turn spent (`member_usage` on its result). */
export interface ModeMemberUsage {
  conversations: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

/** A send that ran for a mode, and what the agents its turn started spent. */
export interface ModeSend {
  result: SendResult;
  memberUsage?: ModeMemberUsage;
}

/** A child session a source route starts. */
export interface ModeChildSpec {
  name: string;
  target: FallbackTarget;
  /** Claude Code's workflows (`ultracode`). */
  ultracode?: boolean;
}

/** What a session (a child, or the session itself) has spent. */
export interface ModeSpend {
  model?: string;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

export interface ModeHost {
  session(name: string): ModeSessionView;
  /** The defaults file's `modes`. */
  defaults(): ModeDefaults;
  /** An engine's quota now; undefined when it cannot be read. */
  readQuota?(engine: string, cwd: string, timeoutMs: number): Promise<EngineQuota | undefined>;
  /**
   * A turn of the session itself, through a command when `options.command` names one; never as a
   * mode. `onDispatch` fires once the turn is handed to the engine.
   */
  sendOwn(name: string, message: string, options: SendOptions, onDispatch?: () => void): Promise<ModeSend>;
  /** Start a child that works for `parent`, held to the parent's directory, sandbox and caps. */
  startChild(parent: string, spec: ModeChildSpec): Promise<void>;
  sendChild(name: string, message: string, options: SendOptions): Promise<ModeSend>;
  /** What a session and those working for it have spent. */
  spend(name: string): ModeSpend;
  stopChild(name: string): Promise<void>;
  interruptChild(name: string): Promise<void>;
  /** A child name not in use: `<session>-<verb>-<n>`. */
  childName(parent: string, verb: ModeVerb): string;
  /**
   * Start a run as `workflow_start` does, with the session as its parent, refused at a spend cap
   * over the session already reached. `contract`: the caller's, which the run is verified under
   * whoever wrote the spec.
   */
  startRun(
    spec: WorkflowSpec,
    opts: { cwd: string; parentSession: string; contract?: AcceptanceContract },
  ): Promise<RunRecord>;
  /** The run once it has ended. */
  waitRun(runId: string): Promise<RunRecord | undefined>;
  runRecord(runId: string): RunRecord | undefined;
  cancelRun(runId: string): void;
  /** A node's whole output. */
  nodeOutput(runId: string, nodeId: string): string | undefined;
  /** The run's agents and their spend, from the run ledger's rows for it since `since`. */
  runMembers(runId: string, since: number): ModeMember[];
  /** Run a contract's checks on `cwd`. */
  verify(cwd: string, contract: AcceptanceContract, baseSha: string | undefined): Promise<{ passed: boolean }>;
  /** Hold the session's send chain while a mode runs off it; resolves to its release. */
  hold(name: string): Promise<() => void>;
  /**
   * What an interrupt or a stop of the session does while the mode runs; returns the undo.
   * Throws when the session is gone.
   */
  onInterrupt(name: string, cancel: () => Promise<void>): () => void;
  /**
   * Stop the background work the session's turns left running (a workflow, a research run) that
   * has not reported back, keeping the session; how many pieces were stopped, 0 for none.
   */
  stopBackground?(name: string): Promise<number>;
}

/** Why a send cannot run as a mode with what it carries. */
function refuseWith(options: SendOptions, kind: ModeRouteDecision['kind'], verb: ModeVerb): void {
  if (options.plan) throw new Error('plan and mode cannot be combined: each decides how the message is run');
  if (options.command !== undefined) {
    throw new Error('command and mode cannot be combined: a mode runs its own command where it has one');
  }
  if (kind !== 'native' && options.model !== undefined) {
    throw new Error(
      `a model per send does not reach ${verb} on its ${kind} route; name it in the route (engine:model)`,
    );
  }
  if (kind === 'clawo' && options.images !== undefined) {
    throw new Error(`images do not reach ${verb} on clawo's route; its agents get the task as text`);
  }
}

/** Model families a quota window may be scoped to, as engines name them in a window's name. */
const MODEL_FAMILIES = ['gemini', 'claude', 'gpt', 'opus', 'sonnet', 'haiku', 'fennec', 'grok', 'composer'] as const;

/** The model family each engine runs when a route names no model. */
const DEFAULT_FAMILY: Readonly<Record<string, string>> = { agy: 'gemini' };

/**
 * Whether a quota window holds a child that runs `model` on `engine`: a window of the account
 * (`five_hour`, `seven_day`, `weekly`) does; one scoped to a model family (agy's `Claude and GPT
 * models`, Claude's `seven_day_opus`) only when the child's model is of that family. A child whose
 * model is not known is held only where its engine's default family is known.
 */
function windowHolds(w: QuotaWindow, engine: string, model: string | undefined): boolean {
  const name = w.name.toLowerCase();
  const scoped = MODEL_FAMILIES.filter((f) => name.includes(f));
  if (scoped.length === 0) return true;
  const runs = (model ?? DEFAULT_FAMILY[engine] ?? '').toLowerCase();
  // Claude's models are Claude's family whatever their tier.
  const families = MODEL_FAMILIES.filter((f) => runs.includes(f) || (f === 'claude' && /opus|sonnet|haiku/.test(runs)));
  return families.some((f) => scoped.includes(f));
}

/** Whether a quota reading leaves nothing for a child on `engine` running `model`: a window it is held to, used up. */
function exhausted(quota: EngineQuota | undefined, engine: string, model: string | undefined): boolean {
  return !!quota?.windows.some(
    (w) => typeof w.remainingPercent === 'number' && w.remainingPercent <= 0 && windowHolds(w, engine, model),
  );
}

/** The engine whose quota a source runs on. */
function quotaEngineOf(source: string): string {
  const target = delegateTarget(source);
  return target.engine === 'acp' && target.acpAgent ? (ACP_PRESET_QUOTA[target.acpAgent] ?? source) : target.engine;
}

/** The command a native or source route runs, with what the mode's options add to it. */
function commandFor(decision: ModeRouteDecision, opts: ModeOptions): string | undefined {
  if (!decision.command) return undefined;
  if (opts.verb === 'review' && decision.command === 'code-review') return `code-review ${opts.level ?? 'high'}`;
  if (opts.verb === 'workflow' && typeof opts.workflow === 'string' && opts.workflow.trim()) {
    return `${decision.command} ${opts.workflow.trim()}`;
  }
  return decision.command;
}

/** The message a workflow by name goes with on a route whose workflows are a setting (Claude's ultracode). */
function workflowMessage(message: string, opts: ModeOptions): string {
  return opts.verb === 'workflow' && typeof opts.workflow === 'string' && opts.workflow.trim()
    ? `Run the saved workflow '${opts.workflow.trim()}' for this task.\n\n${message}`
    : message;
}

/** `text` held to `MODE_TEXT_CHARS`, the whole of it written under runs/modes/ when it is longer. */
function cutText(text: string, session: string, verb: ModeVerb): { text: string; textPath?: string } {
  if (text.length <= MODE_TEXT_CHARS) return { text };
  const dir = path.join(runsDir(), 'modes');
  const file = path.join(dir, `${session}-${verb}-${new Date().toISOString().replace(/[:.]/g, '-')}.md`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o600 });
  } catch {
    return { text: `${text.slice(0, MODE_TEXT_CHARS)}\n[… cut at ${MODE_TEXT_CHARS} characters]` };
  }
  return { text: `${text.slice(0, MODE_TEXT_CHARS)}\n[… cut; the whole text is in ${file}]`, textPath: file };
}

/** How a failed send ended: at a spend cap, at its deadline, or otherwise. */
export function failedStatus(error: string): ModeResult['status'] {
  if (/^Budget exceeded|spend cap|maxBudgetUsd/i.test(error)) return 'budgetLimited';
  if (/timed? ?out|timeout|deadline/i.test(error)) return 'timedOut';
  return 'failed';
}

/**
 * The node whose output is the mode's answer: a goal's goal node (its verifier and repair gate
 * follow it); a template's last node that is not a router.
 */
function answerNode(spec: WorkflowSpec, verb: ModeVerb): string | undefined {
  const nodes: NodeSpec[] = spec.nodes ?? [];
  if (verb === 'goal') return nodes.find((n) => n.kind === 'goal')?.id;
  for (let i = nodes.length - 1; i >= 0; i--) if (nodes[i].kind !== 'router') return nodes[i].id;
  return undefined;
}

/** The files a run's branch changed since the commit it started from. */
async function branchChanges(repo: string, base: string, head: string): Promise<string[]> {
  const r = await exec('git', ['-C', repo, 'diff', '--name-only', base, head], { timeoutMs: 60_000 });
  return r.code === 0
    ? r.out
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
    : [];
}

/**
 * The session's engine as clawo's route runs it: with its model, where a route can name one. A
 * custom engine is no engine a mode's agents can run on: the configured default engine instead.
 */
function ownEngine(view: ModeSessionView): string {
  if (view.engine === 'custom') return defaultEngine();
  const model = view.config.model;
  return model && !['acp', 'a2a'].includes(view.engine) && !view.target.includes(':')
    ? `${view.target}:${model}`
    : view.target;
}

/** A template's own last judgement of the work, where it has one: the node, its field, the value that passes. */
const SELF_JUDGES: ReadonlyArray<{ node: string; field: string; pass: string | boolean; role: string }> = [
  { node: 'audit', field: 'verdict', pass: 'victory', role: 'auditor' },
  { node: 'check', field: 'verdict', pass: 'pass', role: 'coordinator' },
  { node: 'test', field: 'passed', pass: true, role: 'tester' },
];

/** The first of `SELF_JUDGES` that judged in the run, with what it said. */
function selfJudgement(record: RunRecord): { passed: boolean; reason: string } | undefined {
  for (const j of SELF_JUDGES) {
    const node = record.nodes?.[j.node];
    const said = node?.structured as Record<string, unknown> | undefined;
    if (!said || typeof said !== 'object' || !(j.field in said)) continue;
    const summary = typeof said.summary === 'string' && said.summary.trim() ? `: ${said.summary.trim()}` : '';
    const value = said[j.field];
    return {
      passed: value === j.pass,
      reason: `the ${j.role}'s last ${j.field} was ${JSON.stringify(value)}${summary}`.slice(0, 2_000),
    };
  }
  return undefined;
}

/** A candidate selection of the run that found none passing the contract (best-of-n), with why. */
function noCandidatePassed(record: RunRecord): string | undefined {
  for (const node of Object.values(record.nodes ?? {})) {
    const selection = (node.data as { selection?: unknown } | undefined)?.selection as
      | { decidedBy?: unknown; reason?: unknown; candidates?: Array<{ passed?: unknown }> }
      | undefined;
    const candidates = selection?.candidates;
    if (selection?.decidedBy !== 'none' || !Array.isArray(candidates) || candidates.length === 0) continue;
    if (candidates.every((c) => c?.passed === false)) {
      return typeof selection.reason === 'string' ? selection.reason : 'no candidate passed the contract';
    }
  }
  return undefined;
}

/**
 * The verdict of a run on clawo's route: the contract's, when the run has one (an agent's own
 * contract passes only as self-assessed; checks that passed but cannot stand are `unconfirmed`);
 * with none, a template's own final judge's, which passes only as self-assessed and refutes the
 * work when it rejects it.
 */
function runVerdict(
  record: RunRecord,
  contract: boolean,
  agentContract: boolean,
  template: boolean,
): Pick<ModeResult, 'verdict' | 'verdictReason'> {
  const reason = (r: string | undefined) => (r ? { verdictReason: r } : {});
  if (contract) {
    if (record.outcome === 'verified') {
      return agentContract
        ? { verdict: 'self-assessed', verdictReason: 'the contract it passed was written by the agent' }
        : { verdict: 'verified' };
    }
    if (record.outcome === 'refuted') return { verdict: 'refuted', ...reason(record.outcomeReason) };
    if (record.selfAssessed?.passed) return { verdict: 'self-assessed', ...reason(record.outcomeReason) };
    const none = noCandidatePassed(record);
    if (none) return { verdict: 'refuted', verdictReason: none };
    const own = record.runContractVerdict;
    if (own && !own.passed) return { verdict: 'refuted', ...reason(record.outcomeReason) };
    if (own?.passed) {
      return agentContract
        ? { verdict: 'self-assessed', ...reason(record.outcomeReason) }
        : { verdict: 'unconfirmed', ...reason(record.outcomeReason) };
    }
    return { verdict: 'not-run', ...reason(record.outcomeReason) };
  }
  if (!template) return {};
  const judged = selfJudgement(record);
  if (!judged) return {};
  return { verdict: judged.passed ? 'self-assessed' : 'refuted', verdictReason: judged.reason };
}

/**
 * The route `opts` takes for a session seen as `view`: the resolver's decision,
 * with `auto` kept off a source engine whose quota is used up, and Claude Code's
 * workflows moved to a child that has them when the session runs without.
 */
export async function decideModeRoute(
  host: ModeHost,
  view: ModeSessionView,
  opts: ModeOptions,
): Promise<ModeRouteDecision> {
  const ctx = {
    engine: view.target,
    nativeModes: view.nativeModes,
    readOnly: view.readOnly,
    ...(view.allowedEngines ? { allowedEngines: view.allowedEngines } : {}),
    defaults: host.defaults(),
  };
  let decision = resolveModeRoute(opts, ctx);
  // `auto` does not call an engine whose quota is used up: read only the one it would call.
  const auto = !opts.route || opts.route === 'auto';
  if (auto && decision.kind === 'source' && host.readQuota) {
    const quotaEngine = quotaEngineOf(decision.engine);
    const quota = await host.readQuota(quotaEngine, view.cwd, QUOTA_READ_MS).catch(() => undefined);
    if (exhausted(quota, quotaEngine, delegateTarget(decision.engine).model)) {
      const out = decision.engine;
      const again = resolveModeRoute(opts, { ...ctx, quotaExhausted: (e) => e === out });
      // A source the defaults file names is taken whatever its quota: the file said so.
      if (again.kind !== decision.kind || again.engine !== decision.engine) {
        decision = { ...again, reason: `${again.reason}; ${out}'s quota is used up` };
      }
    }
  }
  // Claude Code's workflows are a setting of the session: one started without it runs the
  // workflow in a child that has it.
  if (decision.kind === 'native' && decision.setting === 'ultracode' && !view.config.ultracode) {
    decision = {
      ...decision,
      kind: 'source',
      reason: `${decision.reason}; the session runs without ultracode, so a child with it runs the workflow`,
    };
  }
  return decision;
}

/** The mode's own time, else the send's, else the verb's default. */
export function modeTimeoutMs(opts: ModeOptions, options: SendOptions): number {
  return opts.timeoutMinutes !== undefined
    ? opts.timeoutMinutes * 60_000
    : options.timeout || MODE_DEFAULT_TIMEOUT_MIN[opts.verb] * 60_000;
}

/**
 * Run `message` on session `name` as `spec`. `onDispatch` fires once the route
 * has started its work. Throws before anything runs for a mode that cannot run
 * as asked; a mode that ran and failed returns with `error` and its `mode`.
 */
export async function runMode(
  host: ModeHost,
  name: string,
  message: string,
  options: SendOptions,
  spec: ModeSpec,
  onDispatch?: () => void,
): Promise<SendResult> {
  const startedAt = Date.now();
  const opts = parseModeSpec(spec);
  const view = host.session(name);
  const decision = await decideModeRoute(host, view, opts);
  // A goal runs as a workflow on every route, as clawo's route does.
  refuseWith(options, opts.verb === 'goal' ? 'clawo' : decision.kind, opts.verb);
  const timeoutMs = modeTimeoutMs(opts, options);

  if (opts.verb === 'goal' || decision.kind === 'clawo') {
    return runAsWorkflow(host, name, view, message, opts, decision, host.defaults(), timeoutMs, startedAt, onDispatch);
  }
  return runOnSession(host, name, view, message, options, opts, decision, timeoutMs, startedAt, onDispatch);
}

/** The native and source routes: a turn of the session, or of a child on the source engine. */
async function runOnSession(
  host: ModeHost,
  name: string,
  view: ModeSessionView,
  message: string,
  options: SendOptions,
  opts: ModeOptions,
  decision: ModeRouteDecision,
  timeoutMs: number,
  startedAt: number,
  onDispatch?: () => void,
): Promise<SendResult> {
  const command = commandFor(decision, opts);
  const text = decision.setting === 'ultracode' ? workflowMessage(message, opts) : message;
  const sendOptions: SendOptions = {
    ...(options.effort ? { effort: options.effort } : {}),
    ...(options.images ? { images: options.images } : {}),
    ...(options.parentRunId ? { parentRunId: options.parentRunId } : {}),
    ...(options.onChunk ? { onChunk: options.onChunk } : {}),
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    ...(options.taskKind ? { taskKind: options.taskKind } : {}),
    ...(command ? { command } : {}),
    timeout: timeoutMs,
    awaitBackground: true,
  };
  const baseSha = opts.contract ? await captureBaseline(view.cwd) : undefined;
  let child: string | undefined;
  let release: (() => void) | undefined;
  let undoInterrupt: (() => void) | undefined;
  let send: ModeSend | undefined;
  let thrown: Error | undefined;
  try {
    if (decision.kind === 'native') {
      if (options.model) sendOptions.model = options.model;
      send = await host.sendOwn(name, text, sendOptions, onDispatch);
    } else {
      release = await host.hold(name);
      const named = host.childName(name, opts.verb);
      // An interrupt or a stop of the session while the child starts reaches it too: it is told
      // now, and the child, once started, gets no task.
      let cancelled = false;
      undoInterrupt = host.onInterrupt(name, async () => {
        cancelled = true;
        if (child) await host.interruptChild(named);
      });
      await host.startChild(name, {
        name: named,
        target: delegateTarget(decision.engine),
        ...(decision.setting === 'ultracode' ? { ultracode: true } : {}),
      });
      child = named;
      if (cancelled) throw new Error(`${opts.verb} was interrupted while its child ${named} started`);
      onDispatch?.();
      send = await host.sendChild(named, text, sendOptions);
    }
  } catch (err) {
    thrown = err as Error;
  }
  // What the child and the agents it started spent, read before it stops.
  const spent = child ? host.spend(child) : undefined;
  undoInterrupt?.();
  if (child) await host.stopChild(child).catch(() => undefined);
  release?.();
  // A native turn whose work runs in the background (a Claude workflow, a grok research run) and
  // that ended before the work did (at the mode's time, an interrupt) leaves it running: it is
  // stopped, as a child or a run would be, rather than running on with nothing to watch it.
  const background =
    decision.kind === 'native' && view.nativeModes?.[opts.verb]?.completes === 'background' && host.stopBackground
      ? await host.stopBackground(name).catch(() => 0)
      : 0;
  // Refused before anything ran (a command the engine lacks, a cap already reached), or failed
  // with nothing spent: the caller hears it as a send's failure. A run cut at its deadline or its
  // cap, or one that spent and failed, returns what came of it.
  if (thrown && !send && failedStatus(thrown.message) === 'failed' && !(spent && spent.costUsd > 0)) throw thrown;

  const result = send?.result;
  const error =
    [
      thrown?.message ?? result?.error,
      background
        ? `the background work its turn left running (${background} piece${background === 1 ? '' : 's'}) was stopped`
        : undefined,
    ]
      .filter(Boolean)
      .join('; ') || undefined;
  const engine = decision.kind === 'native' ? view.target : decision.engine;
  const usage =
    decision.kind === 'native'
      ? (result?.usage ?? { tokensIn: 0, tokensOut: 0, costUsd: 0 })
      : { tokensIn: spent?.tokensIn ?? 0, tokensOut: spent?.tokensOut ?? 0, costUsd: spent?.costUsd ?? 0 };
  const model = (decision.kind === 'native' ? host.spend(name) : spent)?.model;
  const members: ModeMember[] = [];
  const agents = send?.memberUsage;
  members.push({
    name: child ?? name,
    engine,
    ...(model ? { model } : {}),
    role: opts.verb,
    tokensIn: Math.max(0, usage.tokensIn - (agents?.tokensIn ?? 0)),
    tokensOut: Math.max(0, usage.tokensOut - (agents?.tokensOut ?? 0)),
    costUsd: Math.max(0, usage.costUsd - (agents?.costUsd ?? 0)),
  });
  if (agents && agents.conversations > 0) {
    members.push({
      name: `${child ?? name}-agents`,
      engine,
      role: `${agents.conversations} agent${agents.conversations === 1 ? '' : 's'} its turn started`,
      tokensIn: agents.tokensIn,
      tokensOut: agents.tokensOut,
      costUsd: agents.costUsd,
    });
  }
  let verdict: ModeResult['verdict'];
  if (opts.contract) {
    verdict = 'not-run';
    if (!error) {
      try {
        const passed = (await host.verify(view.cwd, opts.contract, baseSha)).passed;
        // A contract the agent wrote is its own assessment, whoever runs its checks.
        verdict = !passed ? 'refuted' : opts.contractBy === 'agent' ? 'self-assessed' : 'verified';
      } catch {
        verdict = 'not-run';
      }
    }
  }
  const cut = cutText(result?.output ?? '', name, opts.verb);
  const status: ModeResult['status'] = error ? failedStatus(error) : 'done';
  const mode: ModeResult = {
    verb: opts.verb,
    route: { ...decision, ...(child ? { session: child } : {}) },
    ...(verdict ? { verdict } : {}),
    ...(verdict === 'self-assessed' ? { verdictReason: 'the contract it passed was written by the agent' } : {}),
    ...cut,
    ...(result?.structuredOutput !== undefined ? { structured: result.structuredOutput } : {}),
    ...(result?.images?.length ? { images: result.images } : {}),
    ...(result?.videos?.length ? { videos: result.videos } : {}),
    members,
    costUsd: usage.costUsd,
    durationMs: Date.now() - startedAt,
    status,
    ...(error ? { error } : {}),
  };
  return {
    ...(result ?? { events: [] }),
    output: mode.text,
    events: result?.events ?? [],
    usage,
    ...(error ? { error } : {}),
    mode,
  };
}

/** clawo's route, and every goal: a workflow run whose parent is the session. */
export async function runAsWorkflow(
  host: ModeHost,
  name: string,
  view: ModeSessionView,
  message: string,
  opts: ModeOptions,
  decision: ModeRouteDecision,
  defaults: ModeDefaults,
  timeoutMs: number,
  startedAt: number,
  onDispatch?: () => void,
): Promise<SendResult> {
  const fromDefaults = !opts.engines?.length && !!defaults[opts.verb]?.engines?.length;
  const engines = opts.engines?.length
    ? opts.engines
    : fromDefaults
      ? defaults[opts.verb]!.engines!
      : [ownEngine(view)];
  // The agents run on engines the session may hand work to, whoever asked: those named, the defaults
  // file's, a goal's judges. The session's own engine, taken when none is named, it runs on already.
  const named = [
    ...(opts.engines?.length || fromDefaults ? engines : []),
    ...(opts.verb === 'goal' && Array.isArray(opts.judge) ? opts.judge : []),
  ];
  for (const e of named) {
    if (view.allowedEngines && !engineAllowed(delegateTarget(e), view.allowedEngines)) {
      throw new Error(
        `${opts.verb} on ${e} is refused: the session delegates only to ${view.allowedEngines.join(', ')}`,
      );
    }
  }
  // What is left under the spend caps over the session is the run's cap; with nothing left, no run starts.
  const left = view.budgetLeftUsd;
  if (left !== undefined && left <= 0) {
    throw new Error(`Budget exceeded: nothing is left under the spend caps over session '${name}'`);
  }
  const limits = view.limits;
  const templateDefaults = modeTemplateDefaults(opts.verb);
  const input: ModeTemplateInput = {
    task: message,
    cwd: view.cwd,
    ...(view.config.addDir?.length ? { addDir: view.config.addDir } : {}),
    engines,
    // Each template has its own defaults (deep-research: 4 sub-questions, not the generic 3).
    n: opts.n ?? templateDefaults.n,
    rounds: opts.rounds ?? templateDefaults.rounds,
    judges: opts.judges ?? templateDefaults.judges,
    ...(opts.contract ? { contract: opts.contract } : {}),
    worktree: opts.worktree === true,
    readOnly: view.readOnly,
    // No agent of the run goes further than the session: its permission mode, sandbox and tools.
    ...(limits?.permissionMode ? { permissionMode: limits.permissionMode } : {}),
    ...(limits?.sandboxMode ? { sandboxMode: limits.sandboxMode } : {}),
    ...(limits?.allowedTools ? { allowedTools: [...limits.allowedTools] } : {}),
    ...(limits?.disallowedTools ? { disallowedTools: [...limits.disallowedTools] } : {}),
    timeoutMinutes: Math.round(timeoutMs / 60_000),
    ...(left !== undefined ? { maxBudgetUsd: left } : {}),
    parentSession: name,
  };
  const workers = opts.engines?.length || fromDefaults ? engines : view.allowedEngines;
  let spec = buildSpec(opts, decision, input, view, engines, workers);
  // What the template left out of what the caller asked for, the spec gets here.
  if (opts.contract && spec.contract === undefined) spec = { ...spec, contract: opts.contract };
  // A branch of its own only where the run writes: a mode that reads would land nothing, and see
  // only the committed tree, none of the change it is asked about.
  if (input.worktree && modeLandsOnBranch(opts.verb, view.readOnly) && spec.isolation === undefined) {
    spec = { ...spec, isolation: 'worktree' };
  }
  // The run's cap is the least of its own and what is left over the session.
  if (left !== undefined) spec = { ...spec, maxBudgetUsd: Math.min(spec.maxBudgetUsd ?? left, left) };
  // The caller's contract decides the run whoever wrote the spec; an agent's own is the spec's.
  const callerContract = opts.contract && opts.contractBy !== 'agent' ? opts.contract : undefined;
  const answer = answerNode(spec, opts.verb);

  const release = await host.hold(name);
  let record!: RunRecord;
  let timedOut = false;
  let undoInterrupt: (() => void) | undefined;
  let interrupted = false;
  let id: string | undefined;
  try {
    // Told before the run starts: an interrupt or a stop of the session while it starts cancels it
    // once it has, rather than leaving it to run with nobody waiting for it.
    undoInterrupt = host.onInterrupt(name, async () => {
      interrupted = true;
      if (id) host.cancelRun(id);
    });
    const started = await host.startRun(spec, {
      cwd: view.cwd,
      parentSession: name,
      ...(callerContract ? { contract: callerContract } : {}),
    });
    const runId = (id = started.runId);
    if (interrupted) host.cancelRun(runId);
    onDispatch?.();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
      timer.unref?.();
    });
    const ended = await Promise.race([host.waitRun(runId), deadline]);
    clearTimeout(timer);
    if (ended === 'timeout') {
      timedOut = true;
      host.cancelRun(runId);
      record = (await Promise.race([host.waitRun(runId), sleep(5_000)])) ?? host.runRecord(runId) ?? started;
    } else {
      record = ended ?? host.runRecord(runId) ?? started;
    }
  } finally {
    undoInterrupt?.();
    release();
  }

  const runId = record.runId;
  const members = host.runMembers(runId, startedAt);
  // Counted in the session's tree through the run's link to it (`parentSession`), not charged here.
  const costUsd = record.costUsd ?? members.reduce((n, m) => n + m.costUsd, 0);
  // A goal's answer is its agent's last message; the node's own output is a status line.
  const lastMessage =
    opts.verb === 'goal' && answer
      ? (record.nodes?.[answer]?.data as { lastMessage?: unknown } | undefined)?.lastMessage
      : undefined;
  const raw =
    (typeof lastMessage === 'string' && lastMessage.trim() ? lastMessage : undefined) ??
    (answer ? host.nodeOutput(runId, answer) : undefined) ??
    '';
  const structured = answer ? record.nodes?.[answer]?.structured : undefined;
  const contract = spec.contract !== undefined;
  const template = decision.kind === 'clawo' && opts.verb !== 'workflow' && !!MODE_TEMPLATES[opts.verb];
  const judged = runVerdict(record, contract, opts.contractBy === 'agent', template);
  // A run that went through its nodes and whose own final judge rejected the work did not do it.
  const rejected =
    !timedOut && !interrupted && record.state === 'completed' && !contract && judged.verdict === 'refuted';
  const error = timedOut
    ? `${opts.verb} ran past its ${Math.round(timeoutMs / 60_000)} minutes and was cancelled (run ${runId})`
    : interrupted
      ? `${opts.verb} was interrupted (run ${runId})`
      : record.state !== 'completed'
        ? record.error || `${opts.verb}'s run ended ${record.state} (run ${runId})`
        : rejected
          ? `${opts.verb} did not get the work done: ${judged.verdictReason} (run ${runId})`
          : undefined;
  const status: ModeResult['status'] = timedOut
    ? 'timedOut'
    : !error
      ? 'done'
      : rejected
        ? 'failed'
        : failedStatus(error);
  const iso = record.isolation;
  const changedFiles = iso?.commit ? await branchChanges(iso.repo, iso.baseSha, iso.commit) : undefined;
  const cut = cutText(raw, name, opts.verb);
  const tokensIn = members.reduce((n, m) => n + m.tokensIn, 0);
  const tokensOut = members.reduce((n, m) => n + m.tokensOut, 0);
  const mode: ModeResult = {
    verb: opts.verb,
    route: { ...decision, runId },
    ...judged,
    ...cut,
    ...(structured !== undefined ? { structured } : {}),
    ...(iso?.branch ? { branch: iso.branch } : {}),
    ...(changedFiles ? { changedFiles } : {}),
    members,
    costUsd,
    durationMs: Date.now() - startedAt,
    status,
    ...(error ? { error } : {}),
  };
  return {
    output: mode.text,
    events: [],
    usage: { tokensIn, tokensOut, costUsd },
    ...(error ? { error } : {}),
    ...(structured !== undefined ? { structuredOutput: structured } : {}),
    mode,
  };
}

/**
 * The workflow a clawo route or a goal runs. Throws for a verb clawo has no route for. `workers`:
 * the engines a swarm's coordinator may add workers on (every engine, when undefined).
 */
function buildSpec(
  opts: ModeOptions,
  decision: ModeRouteDecision,
  input: ModeTemplateInput,
  view: ModeSessionView,
  engines: string[],
  workers: string[] | undefined,
): WorkflowSpec {
  if (opts.verb === 'goal') {
    // The engine's own loop on the native and source routes; clawo's otherwise, on the first engine given.
    const on: FallbackTarget = delegateTarget(decision.kind === 'clawo' ? engines[0] : decision.engine);
    const engine = GOAL_ENGINES.find((e) => e === on.engine);
    if (!engine) throw new Error(`a goal does not run on ${on.engine}: one of ${GOAL_ENGINES.join(', ')}`);
    // The goal's agent goes no further than the session: read-only, or its sandbox and tool limits.
    const held = !view.readOnly && view.limits ? childLimits(view.limits, engine) : {};
    const spec = goalWorkflow({
      task: input.task,
      cwd: input.cwd,
      ...(input.contract ? { contract: input.contract } : {}),
      ...(input.worktree && !view.readOnly ? { isolation: 'worktree' as const } : {}),
      ...(input.maxBudgetUsd !== undefined ? { maxBudgetUsd: input.maxBudgetUsd } : {}),
      engine,
      ...(on.acpAgent ? { acpAgent: on.acpAgent } : {}),
      ...(on.a2aAgent ? { a2aAgent: on.a2aAgent } : {}),
      ...(on.model ? { model: on.model } : {}),
      ...(view.readOnly
        ? { sandboxMode: 'read-only' as const }
        : held.sandboxMode
          ? { sandboxMode: held.sandboxMode }
          : {}),
      goalTimeoutMs: input.timeoutMinutes * 60_000,
      ...(decision.kind === 'clawo' ? {} : { nativeGoal: true }),
      ...(view.config.fallbackEngines?.length ? { fallbackEngines: view.config.fallbackEngines } : {}),
    });
    const judge = opts.judge === undefined || opts.judge === false ? {} : { judge: opts.judge as true | string[] };
    const tools = held.disallowedTools ? { disallowedTools: held.disallowedTools } : {};
    return {
      ...spec,
      nodes: spec.nodes.map((n) => (n.kind === 'goal' ? { ...n, ...tools, ...judge } : n)),
    };
  }
  if (opts.verb === 'swarm') return swarmSpec(input, view, engines, workers);
  if (opts.verb === 'workflow' && opts.workflow && typeof opts.workflow === 'object') {
    return opts.workflow as unknown as WorkflowSpec;
  }
  const build = MODE_TEMPLATES[opts.verb];
  if (!build) throw new Error(clawoRefusal(opts, view.readOnly) ?? `there is no clawo route for ${opts.verb}`);
  return build(input);
}

/**
 * clawo's swarm (`src/swarm.ts`) as a mode: one swarm node whose coordinator, on the first engine,
 * adds up to `n` workers at a time on `workers` and ends the swarm with a summary, its answer. Its
 * workers work as it was told to on whichever engine, so it is held to the session as an agent of
 * a mode is, and its commands to a sandbox wherever the session's are.
 */
function swarmSpec(
  input: ModeTemplateInput,
  view: ModeSessionView,
  engines: string[],
  workers: string[] | undefined,
): WorkflowSpec {
  const refusal = clawoRefusal({ verb: 'swarm' }, view.readOnly);
  if (refusal) throw new Error(refusal);
  const on = delegateTarget(engines[0]);
  const held = view.limits ? childLimits(view.limits, on.engine) : {};
  const bypasses = held.permissionMode === 'bypassPermissions';
  const timeoutMs = input.timeoutMinutes * 60_000;
  const node: SwarmNode = {
    id: 'swarm',
    kind: 'swarm',
    task: input.task,
    cwd: input.cwd,
    timeoutMs,
    coordinator: {
      engine: on.engine,
      ...(on.model ? { model: on.model } : {}),
      ...(on.effort ? { effort: on.effort } : {}),
      ...(on.acpAgent ? { acpAgent: on.acpAgent } : {}),
      ...(on.a2aAgent ? { a2aAgent: on.a2aAgent } : {}),
      ...(view.config.fallbackEngines?.length ? { fallbackEngines: view.config.fallbackEngines } : {}),
      permissionMode: held.permissionMode ?? 'acceptEdits',
      // Carried to every worker: a worker on an engine with a sandbox runs its commands in it.
      ...(!bypasses
        ? { sandboxMode: 'workspace-write' as const }
        : held.sandboxMode
          ? { sandboxMode: held.sandboxMode }
          : {}),
    },
    swarm: {
      ...(workers?.length ? { engines: [...workers] } : {}),
      maxWorkers: input.n,
      turnTimeoutMs: Math.min(DEFAULT_SWARM_TURN_TIMEOUT_MS, timeoutMs),
      unattended: true,
    },
  };
  return {
    name: 'mode-swarm',
    cwd: input.cwd,
    ...(input.worktree ? { isolation: 'worktree' as const } : {}),
    ...(input.maxBudgetUsd !== undefined ? { maxBudgetUsd: input.maxBudgetUsd } : {}),
    nodes: [node],
  };
}

const sleep = (ms: number): Promise<undefined> =>
  new Promise((resolve) => {
    const t = setTimeout(() => resolve(undefined), ms);
    t.unref?.();
  });
