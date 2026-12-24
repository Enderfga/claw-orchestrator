/**
 * `fanout` node — N agents in parallel, wrapping the existing Fanout engine.
 *
 * The kernel supplies durability, timeout and cancellation around it; `fanout.ts`
 * itself is unchanged. Note what this fixes for free: a fan-out's results used to
 * live only in a 30-minute in-memory map, so a restart (or a slow reader) lost
 * them entirely. Here the node output is checkpointed like any other.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { NodeContext, NodeResult, RunKernel } from '../engine.js';
import {
  isTerminalRunState,
  type FanoutAgentSpec,
  type FanoutNode,
  type GoalNode,
  type NodeSpec,
  type RunRecord,
} from '../types.js';
import type { FanoutAgentResult, FanoutSession } from '../../fanout.js';
import {
  ForumReplyRelay,
  forumBrief,
  forumHub,
  forumTeamOf,
  memberNameFor,
  resolveForum,
  runForum,
  synthesisForumName,
  unreadFor,
} from '../forum.js';
import { openAsksNote, postHandover } from '../handover.js';
import { replyBlocksAsText } from '../projections.js';
import type { GoalNodeData } from './goal.js';
import { loadRun, runDir } from '../store.js';
import { sanitizeCwd } from '../../validation.js';
import { boundedErrorReason } from '../../sanitize.js';
import type { EngineType } from '../../types.js';
import {
  attemptScope,
  finishAgentWorktree,
  prepareAgentWorktree,
  restoreAgentWorktree,
  type AgentWorktree,
} from '../candidates.js';
import { deniedToolsProblem, heldPermissions, limitsReadOnly } from '../limits.js';
import { loadNodeSchema, settleStructured } from '../structured.js';
import type { LoadedSchema } from '../../structured-output.js';

/** The fan-out executor without goal agents; one with them needs the kernel (`makeFanoutExecutor`). */
export async function executeFanoutNode(node: NodeSpec, ctx: NodeContext): Promise<NodeResult> {
  return runFanout(node, ctx, undefined);
}

/**
 * The fan-out executor the default kernel registers. Agents with an `objective`
 * run as goals, each in a child run of one `goal` node, alongside the agents that
 * take one turn.
 */
export function makeFanoutExecutor(kernel: RunKernel) {
  return (node: NodeSpec, ctx: NodeContext) => runFanout(node, ctx, kernel);
}

/** Checkpointed on the node so a resumed parent reattaches to its goal runs. */
interface FanoutNodeData {
  goalRuns?: Record<string, string>;
  /** The `attemptScope` of each goal agent's worktree, '' for none: a reattached goal goes on there. */
  goalScopes?: Record<string, string>;
  /** How much of each goal run's spend is in this run's cost already, by run id: a reattached run reports its total. */
  goalReportedUsd?: Record<string, number>;
}

/**
 * The goal runs of this node's last attempt that this one goes on with, by agent.
 * Only an attempt the process died in left any: a retry, or a visit a red verdict
 * asked for, wants the work done again. `interrupted` stays set through the
 * retries of a resumed visit, so only its first attempt reattaches. A cancelled
 * run has nothing to go on with.
 */
function heldGoalRuns(spec: FanoutNode, ctx: NodeContext): Record<string, string> {
  const rec = ctx.record.nodes[spec.id];
  if (!rec?.interrupted || ctx.attempt > 1) return {};
  const recorded = Object.entries((rec.data as FanoutNodeData | undefined)?.goalRuns ?? {});
  return Object.fromEntries(
    recorded.filter(([, id]) => {
      const run = loadRun(id);
      return !!run && run.state !== 'cancelled';
    }),
  );
}

async function runFanout(node: NodeSpec, ctx: NodeContext, kernel: RunKernel | undefined): Promise<NodeResult> {
  const spec = node as FanoutNode;
  if (!ctx.manager) return { ok: false, error: 'fanout node requires a session manager' };
  if (spec.agents.some((a) => !!a.objective?.trim()) && !kernel) {
    return { ok: false, error: 'fanout goal agents need a kernel; register makeFanoutExecutor' };
  }
  const projectDir = spec.cwd || ctx.cwd;
  const last = ctx.record.nodes[spec.id]?.data as FanoutNodeData | undefined;
  const goals: GoalRuns = { runs: heldGoalRuns(spec, ctx), scopes: {}, reportedUsd: { ...last?.goalReportedUsd } };
  for (const name of Object.keys(goals.runs)) goals.scopes[name] = last?.goalScopes?.[name] ?? '';
  // What this attempt does not go on with is dropped before anything runs, or a resume of it would find that.
  if (last?.goalRuns) publishGoals(ctx, goals);
  // Agents with a worktree of their own get it first, and those with a schema
  // have it read: an agent whose worktree or schema fails does not run.
  const prepared = await prepareAgents(spec, ctx, projectDir, goals);
  const { worktrees, schemas, refused } = prepared;
  let result: NodeResult | undefined;
  try {
    result = await runAgents(spec, ctx, kernel, projectDir, prepared.agents, refused, schemas, goals);
  } finally {
    const saved = await saveWorktrees(spec, ctx, worktrees);
    const results = (result?.data as { results?: FanoutAgentResult[] } | undefined)?.results ?? [];
    for (const r of results) {
      const s = saved[r.agent];
      if (!s) continue;
      r.branch = s.branch;
      if (s.commit) r.commit = s.commit;
      // Where its worktree was: a verifier picking among the candidates works there, and finds one kept.
      r.worktree = s.worktree;
    }
  }
  // The node's structured output: each agent's value, in the spec's order, where agents have a schema;
  // null where it failed, whose value, if its turn left one, was never checked.
  if (schemas.size > 0) {
    const results = (result.data as { results?: FanoutAgentResult[] } | undefined)?.results ?? [];
    result.structured = results.map((r) => (r.ok ? (r.structured ?? null) : null));
    // Kept there only, in the results' order: the record holds each value once.
    for (const r of results) delete r.structured;
  }
  return result;
}

/** The goal runs of the attempt, as `FanoutNodeData` keeps them. */
interface GoalRuns {
  runs: Record<string, string>;
  scopes: Record<string, string>;
  reportedUsd: Record<string, number>;
}

const goalData = (g: GoalRuns): FanoutNodeData => ({
  goalRuns: { ...g.runs },
  goalScopes: { ...g.scopes },
  goalReportedUsd: { ...g.reportedUsd },
});

const publishGoals = (ctx: NodeContext, g: GoalRuns): boolean => ctx.publish(goalData(g));

/** What `prepareAgents` hands on: the agents to run, placed, and what it made or refused. */
interface PreparedAgents {
  agents: FanoutAgentSpec[];
  worktrees: Map<string, AgentWorktree>;
  schemas: Map<string, LoadedSchema>;
  refused: Map<string, string>;
}

async function prepareAgents(
  spec: FanoutNode,
  ctx: NodeContext,
  projectDir: string,
  goals: GoalRuns,
): Promise<PreparedAgents> {
  const worktrees = new Map<string, AgentWorktree>();
  const schemas = new Map<string, LoadedSchema>();
  const refused = new Map<string, string>();
  // Each visit's and attempt's agents on branches of their own: an attempt the kernel abandoned may still work in its.
  const scope = attemptScope(ctx.record.nodes[spec.id]?.visits ?? 1, ctx.attempt);
  for (const a of spec.agents) {
    if (ctx.signal.aborted) break;
    // A goal run that is reattached works where it did: its spec names that worktree, and its branch has its work.
    const own = goals.scopes[a.name] ?? scope;
    if (a.objective?.trim()) goals.scopes[a.name] = own ?? '';
    if (a.workspace === 'worktree') {
      const place = a.name in goals.runs ? restoreAgentWorktree : prepareAgentWorktree;
      try {
        worktrees.set(a.name, await place(projectDir, ctx.runId, spec.id, a.name, own));
      } catch (err) {
        refused.set(a.name, (err as Error).message);
        continue;
      }
    }
    if (a.jsonSchema !== undefined) {
      try {
        schemas.set(a.name, loadNodeSchema(a.jsonSchema, worktrees.get(a.name)?.cwd ?? projectDir));
      } catch (err) {
        refused.set(a.name, (err as Error).message);
      }
    }
  }
  const agents = spec.agents
    .filter((a) => !refused.has(a.name))
    .map((a) => {
      const w = worktrees.get(a.name);
      const s = schemas.get(a.name);
      return { ...a, ...(w ? { cwd: w.cwd } : {}), ...(s ? { jsonSchema: s.text } : {}) };
    });
  return { agents, worktrees, schemas, refused };
}

/**
 * Each worktree agent's work committed to its branch and its worktree removed,
 * the branch and commit on its result. Done however the node ends: a cancelled
 * or timed-out fan-out leaves no worktree behind, and its work is on the branch.
 */
async function saveWorktrees(
  spec: FanoutNode,
  ctx: NodeContext,
  worktrees: Map<string, AgentWorktree>,
): Promise<Record<string, { branch: string; worktree: string; commit?: string; error?: string }>> {
  const saved: Record<string, { branch: string; worktree: string; commit?: string; error?: string }> = {};
  if (worktrees.size === 0) return saved;
  for (const [agent, w] of worktrees) {
    const done = await finishAgentWorktree(w, `clawo ${ctx.runId} ${spec.id}: ${agent}'s work`);
    if (done.error) ctx.logger.warn?.(`[fanout ${ctx.runId}/${spec.id}] ${done.error}`);
    saved[agent] = { branch: w.branch, worktree: w.worktree, ...done };
  }
  ctx.emit({
    ts: new Date().toISOString(),
    type: 'log',
    level: 'info',
    message: `[fanout] ${spec.id}: agents' branches ${Object.values(saved)
      .map((s) => s.branch)
      .join(', ')}`,
  });
  return saved;
}

async function runAgents(
  spec: FanoutNode,
  ctx: NodeContext,
  kernel: RunKernel | undefined,
  projectDir: string,
  agents: FanoutAgentSpec[],
  refused: Map<string, string>,
  schemas: Map<string, LoadedSchema>,
  held: GoalRuns,
): Promise<NodeResult> {
  const goalAgents = agents.filter((a) => !!a.objective?.trim());
  const turnAgents = agents.filter((a) => !a.objective?.trim());
  const children = new Set<string>();
  let fanoutHandle: { abort?: () => void } | undefined;
  // One handle for the node: cancelling or timing it out stops the turn agents
  // and every goal run it started.
  ctx.setHandle({
    abort: () => {
      fanoutHandle?.abort?.();
      for (const id of children) kernel?.cancel(id);
    },
  });

  const [turns, goals] = await Promise.all([
    turnAgents.length > 0 ? runTurnAgents(spec, ctx, turnAgents, projectDir, (h) => (fanoutHandle = h)) : undefined,
    Promise.all(
      goalAgents.map((a) =>
        runGoalAgent(kernel!, spec, ctx, a, projectDir, held, (id) => {
          children.add(id);
          if (ctx.signal.aborted) kernel!.cancel(id);
        }),
      ),
    ),
  ]);
  let costUsd = turns?.costUsd ?? 0;
  for (const r of goals) {
    if (!r.goal || r.costUsd === undefined) continue;
    costUsd += Math.max(0, r.costUsd - (held.reportedUsd[r.goal.runId] ?? 0));
    held.reportedUsd[r.goal.runId] = r.costUsd;
  }
  // Checkpointed before the result: a retry reads it, and a failed attempt's result keeps no data.
  if (goalAgents.length > 0) publishGoals(ctx, held);
  const goalFields = goalAgents.length > 0 ? goalData(held) : {};
  if (ctx.signal.aborted) return { ok: false, error: 'cancelled', data: goalFields, costUsd };

  // Results in the order the spec lists the agents; an agent refused before it
  // ran (its worktree or schema) is a failed result of its own.
  const byName = new Map<string, FanoutAgentResult>();
  for (const r of [...(turns?.results ?? []), ...goals]) byName.set(r.agent, r);
  for (const [agent, error] of refused) {
    const a = spec.agents.find((x) => x.name === agent);
    byName.set(agent, {
      agent,
      engine: a?.engine ?? 'claude',
      ...(a?.model ? { model: a.model } : {}),
      ok: false,
      output: '',
      error,
      durationMs: 0,
    });
  }
  const results = spec.agents.map((a) => byName.get(a.name)).filter((r): r is FanoutAgentResult => !!r);
  // An agent with a schema whose answer carries no value that conforms has not answered. Each value
  // is held to its share, so the node's values together stay within what a node keeps.
  const share = { values: results.filter((r) => schemas.has(r.agent)).length, entries: results.length };
  for (const r of results) {
    const schema = schemas.get(r.agent);
    if (!schema || !r.ok) continue;
    const settled = settleStructured(
      schema,
      { output: r.output, structuredOutput: r.structured, structuredOutputError: r.structuredError },
      share,
    );
    if (settled.ok) {
      r.structured = settled.value;
      delete r.structuredError;
    } else {
      r.ok = false;
      r.structuredError = settled.error;
      r.error = `no structured output: ${settled.error}`;
    }
  }
  const synthesisFile = writeOutputs(ctx, spec.id, results, turns?.synthesis);
  const failures = results.filter((r) => !r.ok);
  const body =
    turns?.synthesis ??
    results.map((r) => `## ${r.agent}${r.ok ? '' : ' (failed)'}\n\n${r.output || r.error || ''}`).join('\n\n');

  // Each answer, and the synthesis, handed over on the run's forum now that the
  // whole node has finished: the agents never saw each other's while they worked.
  const log = runForum(ctx.record);
  for (const r of results) {
    if (!r.ok) continue;
    postHandover(
      log.id,
      {
        member: memberNameFor(log, r.agent),
        runId: ctx.runId,
        node: spec.id,
        agent: r.agent,
        ...(r.outputFile ? { path: r.outputFile } : {}),
        text: r.output,
      },
      ctx.logger,
    );
  }
  if (turns?.synthesis) {
    const name = synthesisForumName(ctx.record.spec, spec.id);
    postHandover(
      log.id,
      {
        member: memberNameFor(log, name),
        runId: ctx.runId,
        node: spec.id,
        agent: name,
        ...(synthesisFile ? { path: synthesisFile } : {}),
        text: turns.synthesis,
      },
      ctx.logger,
    );
  }

  // The ASKs this node's agents leave unanswered on the forum, named in its
  // result so a later node, and whoever reads the run, sees them.
  const forum = resolveForum(ctx.record);
  const asks = forum
    ? openAsksNote(
        forum.runId,
        spec.agents.map((a) => memberNameFor(forum, a.name)),
      )
    : undefined;
  const forumNote = asks?.note ?? '';

  return {
    ok: turns?.status !== 'error' && failures.length < results.length,
    output: body + forumNote,
    error: turns?.error ?? (failures.length > 0 ? failureSummary(failures, results.length) : undefined),
    // What the agents and the synthesis spent, so the run's cost includes it.
    costUsd,
    data: {
      task: spec.prompt,
      agentCount: spec.agents.length,
      results,
      synthesis: turns?.synthesis,
      ...(synthesisFile ? { synthesisFile } : {}),
      synthesisError: turns?.synthesisError,
      ...goalFields,
      ...(asks ? { forum: { openAsks: asks.openAsks } } : {}),
    },
  };
}

/** How many failed agents a node's error names with their reasons. */
const NAMED_FAILURES = 3;

function failureSummary(failures: FanoutAgentResult[], total: number): string {
  const named = failures
    .slice(0, NAMED_FAILURES)
    .map((r) => `${r.agent}: ${boundedErrorReason(r.error ?? 'no reason given').slice(0, 200)}`);
  const more = failures.length - named.length;
  return `${failures.length}/${total} agent(s) failed: ${named.join('; ')}${more > 0 ? `; +${more} more` : ''}`;
}

const fileName = (s: string): string => s.replace(/[^A-Za-z0-9._-]/g, '_');

/**
 * Every agent's output, and the synthesis, as files in the run directory
 * (`outputs/<agent>.md`, `outputs/synthesis.md`), each result naming its own;
 * under `outputs/<node>/` in a workflow with more than one fan-out, whose agents
 * may share names.
 * A caller reads a long report there whole: an MCP client may cut a large tool
 * result, and three full reviews in one status reply are large. A failed turn's
 * file holds the error and whatever the agent had written. Best effort: a file
 * that cannot be written leaves its result without `outputFile`.
 */
function writeOutputs(
  ctx: NodeContext,
  node: string,
  results: FanoutAgentResult[],
  synthesis: string | undefined,
): string | undefined {
  let dir: string;
  try {
    const shared = ctx.record.spec.nodes.filter((n) => n.kind === 'fanout').length > 1;
    dir = path.join(runDir(ctx.runId), 'outputs', shared ? fileName(node) : '');
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    return undefined;
  }
  const write = (name: string, text: string): string | undefined => {
    const file = path.join(dir, `${fileName(name)}.md`);
    try {
      fs.writeFileSync(file, text);
      return file;
    } catch {
      return undefined;
    }
  };
  // The forum blocks in an answer were posted to the run's forum; in the file they read as text.
  for (const r of results) {
    const output = replyBlocksAsText(r.output);
    const text = r.ok ? output : `<!-- failed: ${r.error ?? 'unknown error'} -->\n\n${output}`;
    const file = write(r.agent, text);
    if (file) r.outputFile = file;
  }
  return synthesis ? write('synthesis', replyBlocksAsText(synthesis)) : undefined;
}

/**
 * One goal agent: a child run of one `goal` node in the agent's directory. A run
 * held for this agent (`heldGoalRuns`) is reattached, so a goal interrupted by
 * the parent's process dying carries on instead of starting over.
 */
async function runGoalAgent(
  kernel: RunKernel,
  spec: FanoutNode,
  ctx: NodeContext,
  a: FanoutAgentSpec,
  projectDir: string,
  goals: GoalRuns,
  track: (runId: string) => void,
): Promise<FanoutAgentResult> {
  // The session engine the goal runs on: a Codex goal is a `codex-app` thread.
  const engine: EngineType = !a.engine || a.engine === 'codex' ? 'codex-app' : a.engine;
  const started = Date.now();
  let cwd = projectDir;
  try {
    cwd = a.cwd ? sanitizeCwd(path.resolve(projectDir, a.cwd))! : projectDir;
    let record: RunRecord;
    const existing = goals.runs[a.name];
    const forum = resolveForum(ctx.record);
    // Its name on the forum: the agent's, after the prefix of a run bound under one (a subflow's).
    const member = forum ? memberNameFor(forum, a.name) : a.name;
    const prev = existing ? loadRun(existing) : undefined;
    if (existing && prev) {
      // A finished goal run is taken up again, on its thread, when the forum has
      // posts that name its agent and that it has not seen; otherwise its result
      // stands, as a resume of a finished run returns it.
      const news = !!forum && isTerminalRunState(prev.state) && unreadFor(forum.runId, member).length > 0;
      record = await kernel.resume(existing, { secrets: ctx.secrets, ...(news ? { restart: true } : {}) });
    } else {
      // A goal is held to what the session the run is for may do: its sandbox, and its denied tools.
      const limits = ctx.record.permissionLimits;
      const refused = deniedToolsProblem(engine, a.disallowedTools, limits);
      if (refused) throw new Error(refused);
      const held = heldPermissions(
        {
          ...(a.sandboxMode ? { sandboxMode: a.sandboxMode } : {}),
          ...(a.permissionMode ? { permissionMode: a.permissionMode } : {}),
          ...(a.disallowedTools?.length ? { disallowedTools: a.disallowedTools } : {}),
        },
        engine,
        limits,
      );
      const goal: GoalNode = {
        id: 'goal',
        kind: 'goal',
        objective: a.objective!,
        // Stamped and checked at start (`validateSpec`): one of the goal engines.
        engine: a.engine as GoalNode['engine'],
        ...(a.acpAgent ? { acpAgent: a.acpAgent } : {}),
        ...(a.a2aAgent ? { a2aAgent: a.a2aAgent } : {}),
        cwd,
        ...(a.model ? { model: a.model } : {}),
        ...(a.effort ? { effort: a.effort } : {}),
        // A goal node takes no permission mode, so a goal asked to read only keeps saying so by its
        // sandbox, even where its engine then refuses to start.
        ...(a.sandboxMode === 'read-only'
          ? { sandboxMode: a.sandboxMode }
          : held.sandboxMode
            ? { sandboxMode: held.sandboxMode }
            : {}),
        ...(held.disallowedTools ? { disallowedTools: held.disallowedTools } : {}),
        ...(a.tokenBudget ? { tokenBudget: a.tokenBudget } : {}),
        ...(a.capacityRetry ? { capacityRetry: a.capacityRetry } : {}),
        ...(a.stallMs ? { stallMs: a.stallMs } : {}),
        ...(a.timeoutMs ? { timeoutMs: a.timeoutMs } : {}),
        ...(a.fallbackEngines?.length ? { fallbackEngines: a.fallbackEngines } : {}),
        // Each of the goal's turns through the agent's command (a goal is a mode of its own: no `mode`).
        ...(a.command !== undefined ? { command: a.command } : {}),
        ...(spec.workspaceLock ? { workspaceLock: spec.workspaceLock } : {}),
        // A writing goal waits for the agents ahead of it in its workspace for as long as the fan-out may run.
        ...(ctx.timeoutMs ? { workspaceLockTimeoutMs: ctx.timeoutMs } : {}),
      };
      // The goal's run gets what a turn agent's session gets: the node's per-agent cap, held to its share of what is left of the run's.
      const maxBudgetUsd = minDefined(spec.maxBudgetUsd, agentShareUsd(spec, ctx));
      record = await kernel.start(
        {
          name: `${ctx.record.spec.name}/${spec.id}/${a.name}`,
          cwd,
          nodes: [goal],
          ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
          // An agent's workflow stays one in the runs it starts.
          ...(ctx.record.spec.authoredBy ? { authoredBy: ctx.record.spec.authoredBy } : {}),
        },
        {
          cwd,
          secrets: ctx.secrets,
          ...(forum ? { forum: { runId: forum.runId, agent: member } } : {}),
          // The session that started the parent run counts this one in its tree too.
          ...(ctx.parentSession ? { parentSession: ctx.parentSession } : {}),
          // And its goal is held to what that session may do.
          ...(ctx.record.permissionLimits ? { permissionLimits: ctx.record.permissionLimits } : {}),
        },
      );
      goals.runs[a.name] = record.runId;
      // Checkpointed at once: a parent that dies from here on must find this run.
      publishGoals(ctx, goals);
    }
    track(record.runId);
    const done = (await kernel.wait(record.runId)) ?? record;
    const node = done.nodes.goal;
    const data = node?.data as GoalNodeData | undefined;
    const ok = done.state === 'completed' && node?.state === 'succeeded';
    return {
      agent: a.name,
      engine,
      model: a.model,
      cwd,
      ok,
      output: data?.lastMessage ?? node?.output ?? '',
      error: ok ? undefined : (node?.error ?? done.error ?? `goal run ended ${done.state}`),
      durationMs: Date.now() - started,
      ...(typeof done.costUsd === 'number' ? { costUsd: done.costUsd } : {}),
      goal: { runId: done.runId, status: data?.status, tokensUsed: data?.tokensUsed, threadId: data?.threadId },
    };
  } catch (err) {
    return {
      agent: a.name,
      engine,
      model: a.model,
      cwd,
      ok: false,
      output: '',
      error: (err as Error).message,
      durationMs: Date.now() - started,
    };
  }
}

/** The agents that take one turn: the Fanout engine, as before. */
async function runTurnAgents(
  spec: FanoutNode,
  ctx: NodeContext,
  agents: FanoutAgentSpec[],
  projectDir: string,
  setHandle: (h: { abort?: () => void }) => void,
): Promise<FanoutSession | undefined> {
  // Every field, forwarded. The first cut mapped four of them and dropped the
  // rest, which is how an ultrareview's per-reviewer prompt and its
  // `permissionMode: 'plan'` stopped reaching the session — a read-only review
  // that ran under `bypassPermissions`.
  const customEngines = (ctx.secrets.agentCustomEngines ?? {}) as Record<string, unknown>;
  const forum = resolveForum(ctx.record);
  const relays = new Map<string, ForumReplyRelay>();
  // The synthesis pass is on the forum too, under its own name, read-only like its session.
  const synthesis =
    forum && spec.synthesize ? memberNameFor(forum, synthesisForumName(ctx.record.spec, spec.id)) : undefined;
  const readOnly = (agent: string): boolean => {
    const a = agents.find((x) => x.name === agent);
    if (!a) return agent === synthesis;
    return a.sandboxMode === 'read-only' || a.permissionMode === 'plan' || limitsReadOnly(ctx.record.permissionLimits);
  };
  // Each agent's name on the forum; the synthesis is called by its member name already.
  const nameOf = (agent: string): string =>
    !forum || (agent === synthesis && !agents.some((x) => x.name === agent)) ? agent : memberNameFor(forum, agent);
  // The node's own posting rules and, for agents that must not see each other
  // (reviewers), membership that posts without reading.
  const writeOnly = spec.forumCanRead === false ? { canRead: false } : {};
  const norms = spec.forumNorms ? { norms: spec.forumNorms } : {};
  const { Fanout } = await import('../../fanout.js');
  const fanout = new Fanout(
    {
      // One identity for the whole execution: the ledger's `parentRunId` is the
      // kernel run id, so rows group by the run they belong to.
      runId: ctx.runId,
      // Sessions named for the visit and attempt, as an agent node's: an attempt the kernel abandoned
      // still stops its own sessions as it unwinds, and must not stop a retry's.
      sessionPrefix: `${ctx.runId}-${spec.id}-v${ctx.record.nodes[spec.id]?.visits ?? 1}a${ctx.attempt}`,
      task: spec.prompt,
      projectDir,
      agents: agents.map((a) => ({
        name: a.name,
        engine: a.engine,
        model: a.model,
        effort: a.effort,
        acpAgent: a.acpAgent,
        a2aAgent: a.a2aAgent,
        prompt: a.prompt,
        persona: a.persona,
        cwd: a.cwd,
        baseUrl: a.baseUrl,
        permissionMode: a.permissionMode as never,
        sandboxMode: a.sandboxMode,
        ...(a.allowedTools?.length ? { allowedTools: a.allowedTools } : {}),
        ...(a.disallowedTools?.length ? { disallowedTools: a.disallowedTools } : {}),
        ...(a.fallbackEngines?.length ? { fallbackEngines: a.fallbackEngines } : {}),
        ...(a.ultracode ? { ultracode: true } : {}),
        ...(a.mode !== undefined ? { mode: a.mode } : {}),
        ...(a.command !== undefined ? { command: a.command } : {}),
        // Read already (`prepareAgents`): the schema's JSON text.
        ...(typeof a.jsonSchema === 'string' ? { jsonSchema: a.jsonSchema } : {}),
        // Credentials never travel in the spec; they arrive through the
        // in-memory side channel keyed by agent name.
        customEngine: customEngines[a.name] as never,
      })),
      synthesize: spec.synthesize,
      synthesisEngine: spec.synthesisEngine,
      synthesisModel: spec.synthesisModel,
      synthesisAcpAgent: spec.synthesisAcpAgent,
      synthesisA2aAgent: spec.synthesisA2aAgent,
      synthesisPermissionMode: spec.synthesisPermissionMode as never,
      maxTurnsPerAgent: spec.maxTurnsPerAgent,
      // No agent goes further than the session the run is for may.
      ...(ctx.record.permissionLimits ? { permissionLimits: ctx.record.permissionLimits } : {}),
      ...(spec.workspaceLock ? { workspaceLock: spec.workspaceLock } : {}),
      // A writing agent waits for the agents ahead of it, goals included, for as long as the node may run.
      ...(ctx.timeoutMs ? { workspaceLockTimeoutMs: ctx.timeoutMs } : {}),
      // The node's per-agent cap, held to each agent's share of what is left of the run's.
      maxBudgetUsd: minDefined(spec.maxBudgetUsd, agentShareUsd(spec, ctx)),
      agentTimeoutMs: spec.agentTimeoutMs ?? spec.timeoutMs,
      // A cancelled run, or an attempt the kernel timed out, must stop taking
      // queued agents off the queue rather than keep starting paid turns.
      signal: ctx.signal,
      // On a run with a forum, each agent is on it for its turn and reads its
      // brief first; a post pushed to it reaches the turn in flight where the
      // engine allows it.
      ...(forum
        ? {
            agentPreface: (agent: string) =>
              forumBrief(forum.runId, nameOf(agent), forumTeamOf(forum.runId), forum.config, {
                readOnly: readOnly(agent),
                retrySince: ctx.retrySince,
                ...(agent === synthesis ? {} : { ...writeOnly, ...norms }),
              }),
            ...(spec.forumBriefAfter ? { agentPrefaceAfter: true } : {}),
            // A read-only agent posts by writing blocks in its reply; any agent may.
            onAgentText: (agent: string, text: string) => {
              let relay = relays.get(agent);
              if (!relay) relays.set(agent, (relay = new ForumReplyRelay(forum.runId, nameOf(agent), ctx.logger)));
              relay.take(text);
            },
            onAgentSession: (agent: string, sessionName: string) => {
              // The directory the Fanout engine runs this agent in, where its score is read.
              const own = agents.find((a) => a.name === agent)?.cwd;
              return forumHub(forum.runId, forum.config).join(
                nameOf(agent),
                (text) => ctx.manager!.deliverMidTurn?.(sessionName, text) ?? false,
                {
                  cwd: own ? (sanitizeCwd(path.resolve(projectDir, own)) ?? projectDir) : projectDir,
                  readOnly: readOnly(agent),
                  // The synthesis reads what the agents posted, even when they may not read each other.
                  ...(agent === synthesis ? {} : writeOnly),
                },
              );
            },
            ...(synthesis ? { synthesisName: synthesis } : {}),
          }
        : {}),
    },
    ctx.manager!,
    ctx.logger,
  );

  if (ctx.signal.aborted) return undefined;
  setHandle(fanout);
  return fanout.run();
}

/**
 * What one agent of the node may spend of what is left of the run's budget. The
 * agents run at once, each under its own cap, so each cap is an even share — the
 * synthesis pass, which runs after them, counted as one more — or the node could
 * spend the remaining budget once per agent before the kernel's check between
 * nodes refuses the next one.
 */
function agentShareUsd(spec: FanoutNode, ctx: NodeContext): number | undefined {
  if (ctx.budgetUsd === undefined) return undefined;
  const parties = spec.agents.length + (spec.synthesize ? 1 : 0);
  return ctx.budgetUsd / Math.max(1, parties);
}

function minDefined(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined ? b : b === undefined ? a : Math.min(a, b);
}
