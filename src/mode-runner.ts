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

import { delegateTarget } from './delegation.js';
import type { FallbackTarget } from './failover.js';
import { exec } from './kernel/exec.js';
import { goalWorkflow } from './kernel/templates/index.js';
import { MODE_TEMPLATES, modeTemplateDefaults, type ModeTemplateInput } from './kernel/templates/modes.js';
import { GOAL_ENGINES, type NodeSpec, type RunRecord, type WorkflowSpec } from './kernel/types.js';
import { resolveModeRoute, type ModeDefaults } from './mode-resolver.js';
import {
  MODE_DEFAULT_TIMEOUT_MIN,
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
import type { EngineQuota, EngineType, SendOptions, SendResult, SessionConfig } from './types.js';
import { captureBaseline } from './verify/baseline.js';
import type { AcceptanceContract } from './verify/contract.js';

/** The longest `text` a mode returns; the whole text is written to a file beside it. */
export const MODE_TEXT_CHARS = 20_000;

/** How long `auto` waits for an engine's quota before it calls the engine anyway. */
const QUOTA_READ_MS = 10_000;

/** ACP presets whose agent runs on one of clawo's engines, and so on that engine's quota. */
const ACP_PRESET_QUOTA: Readonly<Record<string, string>> = { grok: 'grok', 'agy-acp': 'agy', cursor: 'cursor' };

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
  /** Start a run as `workflow_start` does, with the session as its parent. */
  startRun(spec: WorkflowSpec, opts: { cwd: string; parentSession: string }): Promise<RunRecord>;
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
  /** What an interrupt of the session does while the mode runs; returns the undo. */
  onInterrupt(name: string, cancel: () => Promise<void>): () => void;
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

/** Whether a quota reading leaves nothing: a window with no part left. */
function exhausted(quota: EngineQuota | undefined): boolean {
  return !!quota?.windows.some((w) => typeof w.remainingPercent === 'number' && w.remainingPercent <= 0);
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

/** The session's engine as clawo's route runs it: with its model, where a route can name one. */
function ownEngine(view: ModeSessionView): string {
  const model = view.config.model;
  return model && !['acp', 'custom', 'a2a'].includes(view.engine) && !view.target.includes(':')
    ? `${view.target}:${model}`
    : view.target;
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
    if (exhausted(quota)) {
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
      await host.startChild(name, {
        name: named,
        target: delegateTarget(decision.engine),
        ...(decision.setting === 'ultracode' ? { ultracode: true } : {}),
      });
      child = named;
      undoInterrupt = host.onInterrupt(name, () => host.interruptChild(named));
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
  // Refused before anything ran (a command the engine lacks, a cap already reached), or failed
  // with nothing spent: the caller hears it as a send's failure. A run cut at its deadline or its
  // cap, or one that spent and failed, returns what came of it.
  if (thrown && !send && failedStatus(thrown.message) === 'failed' && !(spent && spent.costUsd > 0)) throw thrown;

  const result = send?.result;
  const error = thrown?.message ?? result?.error;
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
        verdict = (await host.verify(view.cwd, opts.contract, baseSha)).passed ? 'verified' : 'refuted';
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
  const engines = opts.engines?.length
    ? opts.engines
    : defaults[opts.verb]?.engines?.length
      ? defaults[opts.verb]!.engines!
      : [ownEngine(view)];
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
    timeoutMinutes: Math.round(timeoutMs / 60_000),
    ...(view.budgetLeftUsd !== undefined ? { maxBudgetUsd: view.budgetLeftUsd } : {}),
    parentSession: name,
  };
  let spec = buildSpec(opts, decision, input, view, engines);
  // What the template left out of what the caller asked for, the spec gets here.
  if (opts.contract && spec.contract === undefined) spec = { ...spec, contract: opts.contract };
  if (input.worktree && spec.isolation === undefined) spec = { ...spec, isolation: 'worktree' };
  if (input.maxBudgetUsd !== undefined && spec.maxBudgetUsd === undefined) {
    spec = { ...spec, maxBudgetUsd: input.maxBudgetUsd };
  }
  const answer = answerNode(spec, opts.verb);

  const release = await host.hold(name);
  let record!: RunRecord;
  let timedOut = false;
  let undoInterrupt: (() => void) | undefined;
  let interrupted = false;
  try {
    const started = await host.startRun(spec, { cwd: view.cwd, parentSession: name });
    const runId = started.runId;
    undoInterrupt = host.onInterrupt(name, async () => {
      interrupted = true;
      host.cancelRun(runId);
    });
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
  const raw = (answer ? host.nodeOutput(runId, answer) : undefined) ?? '';
  const structured = answer ? record.nodes?.[answer]?.structured : undefined;
  const contract = spec.contract !== undefined;
  const verdict: ModeResult['verdict'] = !contract
    ? undefined
    : record.outcome === 'verified'
      ? 'verified'
      : record.outcome === 'refuted'
        ? 'refuted'
        : record.selfAssessed?.passed
          ? 'self-assessed'
          : 'not-run';
  const error = timedOut
    ? `${opts.verb} ran past its ${Math.round(timeoutMs / 60_000)} minutes and was cancelled (run ${runId})`
    : interrupted
      ? `${opts.verb} was interrupted (run ${runId})`
      : record.state === 'completed'
        ? undefined
        : record.error || `${opts.verb}'s run ended ${record.state} (run ${runId})`;
  const status: ModeResult['status'] = timedOut ? 'timedOut' : !error ? 'done' : failedStatus(error);
  const iso = record.isolation;
  const changedFiles = iso?.commit ? await branchChanges(iso.repo, iso.baseSha, iso.commit) : undefined;
  const cut = cutText(raw, name, opts.verb);
  const tokensIn = members.reduce((n, m) => n + m.tokensIn, 0);
  const tokensOut = members.reduce((n, m) => n + m.tokensOut, 0);
  const mode: ModeResult = {
    verb: opts.verb,
    route: { ...decision, runId },
    ...(verdict ? { verdict } : {}),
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

/** The workflow a clawo route or a goal runs. Throws for a verb clawo has no route for. */
function buildSpec(
  opts: ModeOptions,
  decision: ModeRouteDecision,
  input: ModeTemplateInput,
  view: ModeSessionView,
  engines: string[],
): WorkflowSpec {
  if (opts.verb === 'goal') {
    // The engine's own loop on the native and source routes; clawo's otherwise, on the first engine given.
    const on: FallbackTarget = delegateTarget(decision.kind === 'clawo' ? engines[0] : decision.engine);
    const engine = GOAL_ENGINES.find((e) => e === on.engine);
    if (!engine) throw new Error(`a goal does not run on ${on.engine}: one of ${GOAL_ENGINES.join(', ')}`);
    const spec = goalWorkflow({
      task: input.task,
      cwd: input.cwd,
      ...(input.contract ? { contract: input.contract } : {}),
      ...(input.worktree ? { isolation: 'worktree' as const } : {}),
      ...(input.maxBudgetUsd !== undefined ? { maxBudgetUsd: input.maxBudgetUsd } : {}),
      engine,
      ...(on.acpAgent ? { acpAgent: on.acpAgent } : {}),
      ...(on.a2aAgent ? { a2aAgent: on.a2aAgent } : {}),
      ...(on.model ? { model: on.model } : {}),
      ...(view.readOnly ? { sandboxMode: 'read-only' as const } : {}),
      goalTimeoutMs: input.timeoutMinutes * 60_000,
      ...(decision.kind === 'clawo' ? {} : { nativeGoal: true }),
      ...(view.config.fallbackEngines?.length ? { fallbackEngines: view.config.fallbackEngines } : {}),
    });
    if (opts.judge === undefined || opts.judge === false) return spec;
    return {
      ...spec,
      nodes: spec.nodes.map((n) => (n.kind === 'goal' ? { ...n, judge: opts.judge as true | string[] } : n)),
    };
  }
  if (opts.verb === 'workflow' && opts.workflow && typeof opts.workflow === 'object') {
    return opts.workflow as unknown as WorkflowSpec;
  }
  if (opts.verb === 'workflow' && typeof opts.workflow === 'string') {
    throw new Error(
      `the saved workflow '${opts.workflow}' runs natively; clawo's route takes a declarative WorkflowSpec as workflow`,
    );
  }
  const build = MODE_TEMPLATES[opts.verb];
  if (!build)
    throw new Error(`there is no clawo route for ${opts.verb}: give a route to an engine that runs it natively`);
  return build(input);
}

const sleep = (ms: number): Promise<undefined> =>
  new Promise((resolve) => {
    const t = setTimeout(() => resolve(undefined), ms);
    t.unref?.();
  });
