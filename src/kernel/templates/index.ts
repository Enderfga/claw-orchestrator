/**
 * Built-in workflows.
 *
 * These are ordinary `WorkflowSpec`s — the same thing a caller can hand to
 * `workflow_start` — so the built-ins are not privileged over anything a user
 * writes. Each is a builder rather than a constant because they all need the
 * caller's task, agents, and cwd.
 */

import {
  DEFAULT_CHECK_TIMEOUT_MS,
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_SCREENSHOT_TIMEOUT_MS,
  type AcceptanceContract,
} from '../../verify/contract.js';
import type {
  CouncilAgentSpec,
  CouncilNode,
  FanoutAgentSpec,
  FanoutNode,
  GoalNode,
  NodeSpec,
  WorkflowSpec,
} from '../types.js';
import { DEFAULT_AGENT_TIMEOUT_MS as FANOUT_AGENT_TIMEOUT_MS } from '../../fanout.js';
import { isForumName, isReservedForumName, normalizeForumConfig, type ForumConfig } from '../forum.js';
import { createConsoleLogger } from '../../logger.js';
import { ULTRAAPP_COUNCIL_SEATS } from '../../ultraapp/council-adapter.js';
import { FIXER_TURN_TIMEOUT_MS } from '../nodes/verifier.js';
import { fanoutAgentsBudget, fanoutNodeBudget } from '../engine.js';
import { memberTurnTimeoutMs, type MemberRun } from '../../member-run.js';
import {
  DEFAULT_AGENT_TIMEOUT_MS as COUNCIL_AGENT_TIMEOUT_MS,
  DEFAULT_MAX_ROUNDS,
  EMPTY_RESPONSE_MAX_RETRIES,
  EMPTY_RESPONSE_RETRY_DELAY_MS,
  FOLLOWUP_MAX_RETRIES,
  FOLLOWUP_TIMEOUT_MS,
  INTER_ROUND_DELAY_MS,
  SESSION_READY_TIMEOUT_MS,
} from '../../constants.js';

export { fanoutAgentsBudget, fanoutNodeBudget };

// A council node's timeout is a backstop for the whole mode, not a second
// per-agent limit, as a fan-out's is (`fanoutNodeBudget` in the kernel): it
// assumes the worst case — one agent at a time, every retry taken — and each
// agent is still held to its own timeout.

/**
 * Worst case for a council node. Per agent per round, `Council.runSingleAgent`
 * may start and send up to `EMPTY_RESPONSE_MAX_RETRIES + 1` times and then send
 * `FOLLOWUP_MAX_RETRIES` follow-ups.
 */
export function councilNodeBudget(
  agents: number,
  maxRounds: number | undefined,
  agentTimeoutMs = COUNCIL_AGENT_TIMEOUT_MS,
  seats: MemberRun[] = [],
): number {
  const perAgent = (turnMs: number): number =>
    (EMPTY_RESPONSE_MAX_RETRIES + 1) * (turnMs + SESSION_READY_TIMEOUT_MS + EMPTY_RESPONSE_RETRY_DELAY_MS) +
    FOLLOWUP_MAX_RETRIES * (FOLLOWUP_TIMEOUT_MS + EMPTY_RESPONSE_RETRY_DELAY_MS);
  // A seat that runs as a mode or through a command is held to at least that run's time (`Council`).
  const longer = seats.reduce(
    (sum, s) => sum + perAgent(memberTurnTimeoutMs(s, agentTimeoutMs)) - perAgent(agentTimeoutMs),
    0,
  );
  return (
    (maxRounds ?? DEFAULT_MAX_ROUNDS) * (Math.max(1, agents) * perAgent(agentTimeoutMs) + longer + INTER_ROUND_DELAY_MS)
  );
}

export interface CommonArgs {
  task: string;
  cwd?: string;
  contract?: AcceptanceContract;
  /** Run in a worktree of its own, saved to a local branch (`WorkflowSpec.isolation`). */
  isolation?: WorkflowSpec['isolation'];
  /** The run's spend cap in USD (`WorkflowSpec.maxBudgetUsd`). */
  maxBudgetUsd?: number;
}

export interface CouncilArgs extends CommonArgs {
  agents: CouncilAgentSpec[];
  /** Default `DEFAULT_MAX_ROUNDS`, as for `council_start`. */
  maxRounds?: number;
  /** The seats' run forum (`WorkflowSpec.forum`): on unless `false`; see `councilForum`. */
  forum?: WorkflowSpec['forum'];
  /** Where the warning goes when the forum is turned off for a seat name. Default: the console. */
  logger?: { warn?(msg: string): void };
}

/**
 * The forum a council's seats share. On (`{}`, or the config given) unless
 * `forum` is `false`. A seat name that cannot be a forum name (letters, digits,
 * `.`, `_`, `-`, at most 64, starting with a letter or digit), or that is
 * `user` or `orchestrator`, turns it off with a warning: the kernel refuses a
 * forum with such a member, and the council still runs without one.
 */
export function councilForum(
  agents: Array<{ name: string }>,
  forum: WorkflowSpec['forum'] | undefined,
  logger?: { warn?(msg: string): void },
): ForumConfig | undefined {
  if (forum === false) return undefined;
  const config = normalizeForumConfig(forum ?? true, 'forum') ?? {};
  const bad = agents.map((a) => a.name).filter((n) => !isForumName(n) || isReservedForumName(n));
  if (bad.length > 0) {
    (logger ?? createConsoleLogger('Council')).warn?.(
      `The council's run forum is off: ${bad.map((n) => JSON.stringify(n)).join(', ')} cannot be a forum name ` +
        `(letters, digits, '.', '_' or '-', at most 64, starting with a letter or digit, and not user or orchestrator).`,
    );
    return undefined;
  }
  return config;
}

/**
 * Council, with its verdict demoted.
 *
 * Structurally identical to what `council_start` did, except that reaching
 * consensus no longer ends the story: when a contract is supplied the kernel
 * appends a verifier and the run is judged on that. The votes are still
 * recorded on the run.
 */
export function councilWorkflow(args: CouncilArgs): WorkflowSpec {
  const maxRounds = args.maxRounds ?? DEFAULT_MAX_ROUNDS;
  const forum = councilForum(args.agents, args.forum, args.logger);
  return {
    name: 'council',
    ...(args.maxBudgetUsd ? { maxBudgetUsd: args.maxBudgetUsd } : {}),
    ...(forum ? { forum } : {}),
    cwd: args.cwd,
    contract: args.contract,
    nodes: [
      {
        id: 'council',
        kind: 'council',
        task: args.task,
        agents: args.agents,
        projectDir: args.cwd,
        maxRounds,
        agentTimeoutMs: COUNCIL_AGENT_TIMEOUT_MS,
        timeoutMs: councilNodeBudget(args.agents.length, maxRounds, COUNCIL_AGENT_TIMEOUT_MS, args.agents),
      },
    ],
  };
}

export interface FanoutArgs extends CommonArgs {
  agents: FanoutAgentSpec[];
  synthesize?: boolean;
  /** A forum for the agents (`WorkflowSpec.forum`): they post to and read one board while they work. */
  forum?: WorkflowSpec['forum'];
  /** How long each agent's turn may run. Default 30 minutes. */
  agentTimeoutMs?: number;
  /** See `FanoutNode.workspaceLock`. */
  workspaceLock?: FanoutNode['workspaceLock'];
}

export function fanoutWorkflow(args: FanoutArgs): WorkflowSpec {
  return {
    name: 'fanout',
    ...(args.maxBudgetUsd ? { maxBudgetUsd: args.maxBudgetUsd } : {}),
    ...(args.forum ? { forum: args.forum } : {}),
    cwd: args.cwd,
    contract: args.contract,
    nodes: [
      {
        id: 'fanout',
        kind: 'fanout',
        prompt: args.task,
        agents: args.agents,
        synthesize: args.synthesize,
        cwd: args.cwd,
        agentTimeoutMs: args.agentTimeoutMs ?? FANOUT_AGENT_TIMEOUT_MS,
        timeoutMs: fanoutAgentsBudget(args.agents, args.synthesize, args.agentTimeoutMs),
        ...(args.workspaceLock ? { workspaceLock: args.workspaceLock } : {}),
      },
    ],
  };
}

export interface SolveArgs extends CommonArgs {
  /** Agents that explore the problem in parallel before anything is written. */
  scouts: FanoutAgentSpec[];
  /** Engine/model that does the implementation. */
  implementer?: {
    engine?: FanoutAgentSpec['engine'];
    model?: string;
    acpAgent?: string;
    a2aAgent?: string;
    effort?: FanoutAgentSpec['effort'];
    permissionMode?: string;
    sandboxMode?: FanoutAgentSpec['sandboxMode'];
    appendSystemPrompt?: string;
  };
  /** Reviewers that read the finished change. */
  reviewers?: FanoutAgentSpec[];
  /** Ask a human before writing anything. */
  humanGate?: boolean;
  /** How many repair attempts the router allows. Default 3. */
  maxRepairs?: number;
  /** The run's forum (`WorkflowSpec.forum`). On it, a reviewer that has a scout's name gets one of its own. */
  forum?: WorkflowSpec['forum'];
}

/**
 * The reviewers, each under a name no scout has. A forum knows an agent by its
 * name, so a scout and a reviewer of one name were one member: the scout's,
 * which is not on the repair loop, so a post naming the reviewer was told it
 * does not run again. A reviewer whose name is taken gets `<name>-review`
 * (`-review2`, … when that is taken too).
 */
function reviewersApartFromScouts(scouts: FanoutAgentSpec[], reviewers: FanoutAgentSpec[]): FanoutAgentSpec[] {
  const taken = new Set(scouts.map((s) => s.name));
  return reviewers.map((r) => {
    let name = r.name;
    for (let i = 1; taken.has(name); i++) name = `${r.name}-review${i === 1 ? '' : i}`;
    taken.add(name);
    return name === r.name ? r : { ...r, name };
  });
}

/**
 * The flagship: triage → (gate) → implement → (review) → verify → repair-until-green.
 *
 * The repair loop is the part that needs the kernel rather than a prompt: the
 * router sends control back to the implementer while the verifier is red and the
 * visit budget holds, and the run cannot leave in `completed` unless the last
 * verification passed.
 */
export function solveWorkflow(args: SolveArgs): WorkflowSpec {
  const maxRepairs = args.maxRepairs ?? 3;
  // Off a forum the names stay as given: they name each agent's output.
  const reviewers =
    args.forum && args.reviewers ? reviewersApartFromScouts(args.scouts, args.reviewers) : args.reviewers;
  const nodes: WorkflowSpec['nodes'] = [
    {
      id: 'triage',
      kind: 'fanout',
      prompt: `Investigate this task and report what you found. Do not change any files yet.\n\n${args.task}`,
      agents: args.scouts,
      synthesize: args.scouts.length >= 2,
      cwd: args.cwd,
      agentTimeoutMs: FANOUT_AGENT_TIMEOUT_MS,
      timeoutMs: fanoutAgentsBudget(args.scouts, args.scouts.length >= 2, FANOUT_AGENT_TIMEOUT_MS),
    },
  ];

  if (args.humanGate) {
    nodes.push({ id: 'approve', kind: 'human_gate', prompt: `Approve the plan for: ${args.task}` });
  }

  nodes.push({
    id: 'implement',
    kind: 'agent',
    prompt: args.task,
    engine: args.implementer?.engine,
    model: args.implementer?.model,
    acpAgent: args.implementer?.acpAgent,
    ...(args.implementer?.a2aAgent ? { a2aAgent: args.implementer.a2aAgent } : {}),
    ...(args.implementer?.effort ? { effort: args.implementer.effort } : {}),
    ...(args.implementer?.permissionMode ? { permissionMode: args.implementer.permissionMode } : {}),
    ...(args.implementer?.sandboxMode ? { sandboxMode: args.implementer.sandboxMode } : {}),
    ...(args.implementer?.appendSystemPrompt ? { appendSystemPrompt: args.implementer.appendSystemPrompt } : {}),
    cwd: args.cwd,
    // What the scouts found, and on a repair what the reviewers found: before
    // this the implementer got the task alone, and the fan-outs' findings were
    // recorded and never read.
    inputs: ['triage', 'review'],
    // A repair continues the implementer's own conversation, so it knows what it
    // already tried instead of starting cold with only the failing checks.
    continueConversation: true,
    // A failed implementation attempt still goes to the verifier, so the
    // evidence bundle records what was actually wrong rather than just "the
    // agent errored".
    onFailure: 'continue',
  });

  // Review sits BEFORE the gate, not after it.
  //
  // It used to come last, which put a fan-out that shares the project directory
  // downstream of the evidence: the reviewers could edit the tree the verifier
  // had already signed off, and the run still reported `verified`. "Reviewers
  // only read" was a sentence in a prompt, not something the runtime could
  // enforce. Ordering it before the gate makes the question moot — anything the
  // reviewers change is checked, and their findings feed the repair loop.
  if (reviewers?.length) {
    nodes.push({
      id: 'review',
      kind: 'fanout',
      prompt: `Review the change that was just made for this task. Report problems only.\n\n${args.task}`,
      agents: reviewers,
      synthesize: reviewers.length >= 2,
      cwd: args.cwd,
      agentTimeoutMs: FANOUT_AGENT_TIMEOUT_MS,
      timeoutMs: fanoutAgentsBudget(reviewers, reviewers.length >= 2, FANOUT_AGENT_TIMEOUT_MS),
      onFailure: 'continue',
    });
  }

  nodes.push({
    id: 'verify',
    kind: 'verifier',
    contract: 'run',
    cwd: args.cwd,
    onFailure: 'continue',
    // Sized from the checks and any fix rounds, as on the goal template; the
    // kernel's 30-minute default cut a long judge off.
    timeoutMs: contractBudget(args.contract),
    // A fix-on-red round runs as the implementer did, with no more permission.
    ...(args.implementer
      ? {
          fixer: {
            ...(args.implementer.engine ? { engine: args.implementer.engine } : {}),
            ...(args.implementer.model ? { model: args.implementer.model } : {}),
            ...(args.implementer.acpAgent ? { acpAgent: args.implementer.acpAgent } : {}),
            ...(args.implementer.a2aAgent ? { a2aAgent: args.implementer.a2aAgent } : {}),
            ...(args.implementer.effort ? { effort: args.implementer.effort } : {}),
            ...(args.implementer.permissionMode ? { permissionMode: args.implementer.permissionMode } : {}),
            ...(args.implementer.sandboxMode ? { sandboxMode: args.implementer.sandboxMode } : {}),
          },
        }
      : {}),
  });

  // Loop back only while the verifier is red AND there is repair budget left.
  // The `visits_lt` guard is what stops this becoming an infinite retry; the
  // kernel's visit bound is the backstop, not the mechanism.
  //
  // One router, not two chained ones. Chaining does not mean AND: a router
  // whose routes all miss falls through to the NEXT node, so on a green verify
  // the red-check missed, control fell into the budget check, and that matched
  // on its own — measured, a first-try green run made four implement passes
  // instead of one, each of which could also edit a tree the verifier had
  // already signed off.
  nodes.push({
    id: 'repair-gate',
    kind: 'router',
    routes: [
      {
        when: {
          type: 'and',
          all: [
            { type: 'node_failed', node: 'verify' },
            { type: 'visits_lt', node: 'implement', n: maxRepairs + 1 },
          ],
        },
        to: 'implement',
      },
    ],
    // Budget spent and still red: fall through, leaving the failed verdict to
    // decide the run.
  });

  // No second verifier at the end: the last `verify` visit already produced the
  // run's verdict, and re-running a contract that shells out to a test suite
  // would double the most expensive part of the run to learn nothing new.
  return {
    name: 'solve',
    ...(args.isolation ? { isolation: args.isolation } : {}),
    ...(args.maxBudgetUsd ? { maxBudgetUsd: args.maxBudgetUsd } : {}),
    ...(args.forum ? { forum: args.forum } : {}),
    cwd: args.cwd,
    contract: args.contract,
    // Each repair pass revisits implement / verify / the router once. The
    // router's own `visits_lt` guard is the real budget; this is the backstop.
    maxNodeVisits: maxRepairs + 3,
    nodes,
  };
}

export interface GoalArgs extends CommonArgs {
  /** Who runs the goal (see `GoalNode.engine`); omitted, the configured default engine. */
  engine?: GoalNode['engine'];
  /** The ACP agent preset, for `engine: 'acp'`. */
  acpAgent?: string;
  /** The A2A agent, a preset id or its URL, for `engine: 'a2a'`. */
  a2aAgent?: string;
  /** Model for the goal's thread; omitted means the engine's own default. */
  model?: string;
  effort?: string;
  sandboxMode?: GoalNode['sandboxMode'];
  /** Claude Code: the account, or `auto` for the rotation (`GoalNode.claudeAccount`). */
  claudeAccount?: string;
  /** Argv prefix the engine runs under, e.g. a sandbox wrapper. */
  launcher?: string[];
  /** Start on this existing thread or Claude session (its goal is replaced). */
  threadId?: string;
  tokenBudget?: number;
  /** Wall-clock budget for one goal pass. Omitted means none. */
  goalTimeoutMs?: number;
  /** How many times a red verifier may send the goal back. Default 1. */
  maxRepairs?: number;
  /** The engine's own goal loop instead of clawo's (`GoalNode.nativeGoal`). */
  nativeGoal?: boolean;
  /** Engines the goal goes on on when it stops on a usage limit (`GoalNode.fallbackEngines`). */
  fallbackEngines?: string[];
}

/**
 * A `/goal` judged by checks it did not write: goal → verify → repair.
 *
 * The goal runs on one thread — a Codex `codex-app` thread, a Claude Code
 * session, or a conversation clawo drives turn by turn — until the agent calls
 * it complete. That is the agent's opinion;
 * the verifier's contract is the verdict. On red, the router sends control
 * back to the same thread with the failing checks while repair budget remains.
 */
export function goalWorkflow(args: GoalArgs): WorkflowSpec {
  const maxRepairs = args.maxRepairs ?? 1;
  const goal: GoalNode = {
    id: 'goal',
    kind: 'goal',
    objective: args.task,
    ...(args.engine ? { engine: args.engine } : {}),
    ...(args.acpAgent ? { acpAgent: args.acpAgent } : {}),
    ...(args.a2aAgent ? { a2aAgent: args.a2aAgent } : {}),
    cwd: args.cwd,
    model: args.model,
    effort: args.effort,
    sandboxMode: args.sandboxMode,
    ...(args.claudeAccount ? { claudeAccount: args.claudeAccount } : {}),
    launcher: args.launcher,
    threadId: args.threadId,
    tokenBudget: args.tokenBudget,
    timeoutMs: args.goalTimeoutMs,
    ...(args.nativeGoal ? { nativeGoal: true } : {}),
    ...(args.fallbackEngines?.length ? { fallbackEngines: args.fallbackEngines } : {}),
    // A goal that ends out of budget or blocked still goes to the verifier, so
    // the verdict says what state the tree was left in.
    onFailure: 'continue',
  };
  return {
    name: 'goal',
    ...(args.isolation ? { isolation: args.isolation } : {}),
    ...(args.maxBudgetUsd ? { maxBudgetUsd: args.maxBudgetUsd } : {}),
    cwd: args.cwd,
    contract: args.contract,
    maxNodeVisits: maxRepairs + 3,
    nodes: [
      goal,
      {
        id: 'verify',
        kind: 'verifier',
        contract: 'run',
        cwd: args.cwd,
        onFailure: 'continue',
        // A judge that times a training run takes hours; the kernel's 30-minute
        // node default would cut the verdict off. Sized from the checks.
        timeoutMs: contractBudget(args.contract),
      },
      {
        id: 'repair-gate',
        kind: 'router',
        routes: [
          {
            when: {
              type: 'and',
              all: [
                { type: 'node_failed', node: 'verify' },
                { type: 'visits_lt', node: 'goal', n: maxRepairs + 1 },
              ],
            },
            to: 'goal',
          },
        ],
      },
    ],
  };
}

/** Every check run once, in turn, at its own timeout, plus a margin for evidence. */
function contractBudget(contract: AcceptanceContract | undefined): number {
  const checks = contract?.checks ?? [];
  const sum = checks.reduce((total, c) => {
    const spec = ('spec' in c ? c.spec : c) as {
      type?: string;
      timeoutMs?: number;
      minDelta?: number;
      maxRegression?: number;
    };
    const fallback =
      spec.type === 'http'
        ? DEFAULT_HTTP_TIMEOUT_MS
        : spec.type === 'screenshot'
          ? DEFAULT_SCREENSHOT_TIMEOUT_MS
          : DEFAULT_CHECK_TIMEOUT_MS;
    const once = spec.timeoutMs && spec.timeoutMs > 0 ? spec.timeoutMs : fallback;
    // A metric compared with the base runs twice: on the candidate, and once on the base commit.
    const runs = spec.type === 'metric' && (spec.minDelta !== undefined || spec.maxRegression !== undefined) ? 2 : 1;
    return total + once * runs;
  }, 0);
  const fixRounds = contract?.fixOnFailureRounds ?? 0;
  // Each fix round is a run of the checks and a fix turn before it.
  const fixTurns = fixRounds * (FIXER_TURN_TIMEOUT_MS + SESSION_READY_TIMEOUT_MS);
  return Math.max(30 * 60_000, sum * (fixRounds + 1) + fixTurns + 5 * 60_000);
}

// ─── Legacy mode workflows ──────────────────────────────────────────────────
//
// The `council_*`, `fanout_*`, `ultraplan_*` and `ultrareview_*` tools keep
// their signatures, but each now starts one of these instead of a mode-private
// state machine. Every one uses a single node called `main`, which is what the
// projections in `kernel/projections.ts` read.

import type { EngineType, EffortLevel, PermissionMode } from '../../types.js';
import { LEGACY_NODE } from '../projections.js';

export interface LegacyCouncilArgs {
  task: string;
  cwd: string;
  agents: CouncilNode['agents'];
  maxRounds: number;
  timeoutMs?: number;
  maxTurnsPerAgent?: number;
  maxBudgetUsd?: number;
  defaultPermissionMode?: string;
  /** The seats' run forum: on unless `false`; see `councilForum`. */
  forum?: WorkflowSpec['forum'];
  /** Where the warning goes when the forum is turned off for a seat name. Default: the console. */
  logger?: { warn?(msg: string): void };
}

export function legacyCouncilWorkflow(args: LegacyCouncilArgs): WorkflowSpec {
  const forum = councilForum(args.agents, args.forum, args.logger);
  return {
    name: 'council',
    ...(forum ? { forum } : {}),
    cwd: args.cwd,
    nodes: [
      {
        id: LEGACY_NODE,
        kind: 'council',
        task: args.task,
        agents: args.agents,
        projectDir: args.cwd,
        maxRounds: args.maxRounds,
        // Explicit even when the caller set none: the executor falls back to the
        // node timeout, which is the whole council's budget, not one agent's.
        // `||`: a zero or negative timeout means "use the default" to Council itself.
        agentTimeoutMs: args.timeoutMs || COUNCIL_AGENT_TIMEOUT_MS,
        timeoutMs: councilNodeBudget(
          args.agents.length,
          args.maxRounds,
          args.timeoutMs || COUNCIL_AGENT_TIMEOUT_MS,
          args.agents,
        ),
        maxTurnsPerAgent: args.maxTurnsPerAgent,
        maxBudgetUsd: args.maxBudgetUsd,
        defaultPermissionMode: args.defaultPermissionMode,
      },
    ],
  };
}

export interface LegacyFanoutArgs {
  task: string;
  cwd: string;
  agents: FanoutNode['agents'];
  synthesize?: boolean;
  synthesisEngine?: FanoutNode['synthesisEngine'];
  synthesisModel?: string;
  synthesisAcpAgent?: string;
  synthesisA2aAgent?: string;
  synthesisPermissionMode?: string;
  maxTurnsPerAgent?: number;
  maxBudgetUsd?: number;
  timeoutMs?: number;
  name?: string;
  forum?: WorkflowSpec['forum'];
  /** On a forum: the brief after each agent's prompt, so its first line stays the agent's role. */
  forumBriefAfter?: boolean;
  /** On a forum: the mode's posting rules, in place of the brief's default ones. */
  forumNorms?: string;
  /** On a forum, `false`: the agents post and do not read (see `FanoutNode.forumCanRead`). */
  forumCanRead?: boolean;
  /** See `FanoutNode.workspaceLock`. */
  workspaceLock?: FanoutNode['workspaceLock'];
}

export function legacyFanoutWorkflow(args: LegacyFanoutArgs): WorkflowSpec {
  return {
    name: args.name ?? 'fanout',
    ...(args.forum ? { forum: args.forum } : {}),
    cwd: args.cwd,
    nodes: [
      {
        id: LEGACY_NODE,
        kind: 'fanout',
        prompt: args.task,
        agents: args.agents,
        synthesize: args.synthesize,
        synthesisEngine: args.synthesisEngine,
        synthesisModel: args.synthesisModel,
        synthesisAcpAgent: args.synthesisAcpAgent,
        synthesisA2aAgent: args.synthesisA2aAgent,
        synthesisPermissionMode: args.synthesisPermissionMode,
        maxTurnsPerAgent: args.maxTurnsPerAgent,
        maxBudgetUsd: args.maxBudgetUsd,
        cwd: args.cwd,
        // `||`: a zero timeout reaches the send as "use the default", so budget for that.
        agentTimeoutMs: args.timeoutMs || FANOUT_AGENT_TIMEOUT_MS,
        timeoutMs: fanoutAgentsBudget(args.agents, args.synthesize, args.timeoutMs || FANOUT_AGENT_TIMEOUT_MS),
        ...(args.forumBriefAfter ? { forumBriefAfter: true } : {}),
        ...(args.forumNorms ? { forumNorms: args.forumNorms } : {}),
        ...(args.forumCanRead === false ? { forumCanRead: false } : {}),
        ...(args.workspaceLock ? { workspaceLock: args.workspaceLock } : {}),
      },
    ],
  };
}

/**
 * Split per-agent custom-engine configs out of a legacy agent list.
 *
 * They hold credentials and the spec is written to disk, so they travel through
 * `StartOptions.secrets` instead — keyed by agent name, which is unique within a
 * run because both council and fan-out already require it.
 */
export function splitAgentSecrets<T extends { name: string; customEngine?: unknown }>(
  agents: T[],
): { agents: Omit<T, 'customEngine'>[]; secrets: Record<string, unknown> } {
  const secrets: Record<string, unknown> = {};
  const stripped = agents.map((a) => {
    const { customEngine, ...rest } = a;
    if (customEngine) secrets[a.name] = customEngine;
    return rest;
  });
  return { agents: stripped, secrets };
}

export const ULTRAPLAN_SYSTEM_PROMPT =
  'You are in ultraplan mode. Explore the project thoroughly, analyze feasibility, and produce a detailed, ' +
  'actionable plan. Do NOT write code — plan only. Output your final plan in a clear markdown format.';

/** The planner's name on an ultraplan's forum (its node id is `main`, which the projections read). */
export const ULTRAPLAN_FORUM_NAME = 'planner';

/** What the planner's forum brief asks of it, in place of the default rules for an agent that writes code. */
export const ULTRAPLAN_FORUM_NORMS =
  'When something must be decided by the user before the plan can be settled, post `ASK @user: <the question>` ' +
  'with the options and the one you recommend in the body, then go on with the parts it does not hold up; the ' +
  'answer can reach you during this turn. When the plan is finished, post `DONE: plan` with a summary of a few ' +
  'lines in the body. The whole plan is your final reply, not a post.';

/**
 * What a reviewer's forum brief asks of it. Reviewers post and do not read: each
 * reviews on its own, and no finding of one steers another.
 */
export const ULTRAREVIEW_FORUM_NORMS =
  'Post every finding as a block of its own, titled `FAIL: <file>:<line> <the problem in one line>`, with the ' +
  'evidence in the body: the code, why it is wrong, and how to fix it. When your review is finished, post one ' +
  'block titled `DONE: <n> findings`, where <n> is the number of FAIL blocks you posted. The other reviewers do ' +
  'not see your posts, and you do not see theirs.';

export interface LegacyUltraplanArgs {
  task: string;
  cwd: string;
  model?: string;
  engine?: EngineType;
  /** The planner's sandbox: read-only on every engine that has one, beside plan mode. */
  sandboxMode?: 'read-only';
  timeoutMs: number;
  /** The run's forum; omitted, the planner has none. */
  forum?: WorkflowSpec['forum'];
}

export function legacyUltraplanWorkflow(args: LegacyUltraplanArgs): WorkflowSpec {
  return {
    name: 'ultraplan',
    ...(args.forum ? { forum: args.forum } : {}),
    cwd: args.cwd,
    nodes: [
      {
        id: LEGACY_NODE,
        kind: 'agent',
        cwd: args.cwd,
        engine: args.engine,
        model: args.model,
        permissionMode: 'plan' as PermissionMode,
        ...(args.sandboxMode ? { sandboxMode: args.sandboxMode } : {}),
        effort: 'max' as EffortLevel,
        appendSystemPrompt: ULTRAPLAN_SYSTEM_PROMPT,
        timeoutMs: args.timeoutMs,
        forumName: ULTRAPLAN_FORUM_NAME,
        forumNorms: ULTRAPLAN_FORUM_NORMS,
        prompt:
          `# Ultraplan Task\n\n${args.task}\n\nExplore the project, understand the codebase, analyze ` +
          `feasibility, and produce a comprehensive implementation plan. Take your time (up to 30 minutes). ` +
          `Be thorough.`,
      },
    ],
  };
}

// clawo's own versions of the modes (boost, teamwork, best-of-n, deep-research, review).
import { MODE_TEMPLATE_NAMES, type ModeTemplateName } from './modes.js';

export type TemplateName = 'council' | 'fanout' | 'solve' | 'goal' | ModeTemplateName;

/** Every built-in workflow by name: the four above, and the mode templates (`./modes.ts`). */
export const TEMPLATE_NAMES: readonly TemplateName[] = ['council', 'fanout', 'solve', 'goal', ...MODE_TEMPLATE_NAMES];

export {
  BOOST_RECHECKS,
  DEEP_RESEARCH_BREADTH,
  MODE_TEMPLATES,
  MODE_TEMPLATE_NAMES,
  REVIEW_LENSES,
  TEAMWORK_MAX_ITEMS,
  bestOfNWorkflow,
  boostWorkflow,
  contractNote,
  deepResearchWorkflow,
  modeEngineBinding,
  modeEngineEntry,
  modeTemplateDefaults,
  modeTemplateName,
  modeTemplateVerb,
  reviewWorkflow,
  teamworkWorkflow,
  type ModeTemplate,
  type ModeTemplateInput,
  type ModeTemplateName,
} from './modes.js';

export interface UltraappArgs {
  /** UltraApp's own run id, which its store is keyed by. */
  appRunId: string;
  /** Absolute per-run directory. */
  runDir: string;
  slug: string;
  version: string;
  /** Where the synthesised codebase will be, and where the build contract runs. */
  codebasePath: string;
  buildContract: AcceptanceContract;
  /**
   * Whether to deploy. Without a router there is nowhere to deploy to, and
   * `build-complete` is the resting state — so the workflow genuinely has one
   * fewer node rather than a node that quietly does nothing.
   */
  deploy: boolean;
}

/**
 * UltraApp's build pipeline.
 *
 * Three nodes, and the middle one is not UltraApp's: synthesise a codebase by
 * council, run the build contract against it (the ordinary `verifier`, with its
 * fix-on-red loop), then deploy and check the deployed thing.
 *
 * There is deliberately no run-level `contract` here. A run-level contract makes
 * the kernel append an implicit terminal verifier, and this workflow already
 * ends in one — the deploy stage returns its own evidence, because the §7g
 * screenshots are taken against a URL that does not exist until the deploy has
 * run. The last verdict is the run's verdict, which is what makes `completed`
 * mean "the deployed app passed", not "the code compiled".
 */
export function ultraappWorkflow(args: UltraappArgs): WorkflowSpec {
  const nodes: NodeSpec[] = [
    {
      id: 'synth',
      kind: 'ultraapp_synth',
      appRunId: args.appRunId,
      runDir: args.runDir,
      slug: args.slug,
      codebasePath: args.codebasePath,
      // The council's seats, so the run forum knows them as members.
      seats: [...ULTRAAPP_COUNCIL_SEATS],
      // The synth stage is a three-agent, eight-round council (ultraapp/council-adapter.ts).
      timeoutMs: councilNodeBudget(ULTRAAPP_COUNCIL_SEATS.length, 8),
    },
    {
      id: 'build',
      kind: 'verifier',
      contract: args.buildContract,
      cwd: args.codebasePath,
    },
  ];
  if (args.deploy) {
    nodes.push({
      id: 'deploy',
      kind: 'ultraapp_deploy',
      appRunId: args.appRunId,
      runDir: args.runDir,
      slug: args.slug,
      version: args.version,
      codebasePath: args.codebasePath,
    });
  }
  // The council's seats share the run forum: they post their round reports and
  // talk to each other there, and the narrator hears each round from it.
  return { name: 'ultraapp', forum: {}, cwd: args.runDir, nodes };
}
