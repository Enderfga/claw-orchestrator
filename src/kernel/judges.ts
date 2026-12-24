/**
 * Judges: read-only sessions that look at an agent's work and answer one
 * question with a structured value — is this goal met, which of these
 * candidates is best. A goal node's `judge` and a verifier's `select.judges`
 * run them.
 *
 * A judge is a throwaway session held read-only the way a side question's is
 * (`asideSessionConfig`): `sandboxMode: 'read-only'` on every engine that
 * takes it, `permissionMode: 'plan'` on an ACP agent and a custom engine,
 * nothing that ties it to a conversation or the cross-session tools. It
 * belongs to the run (`ownerRunId`), and its turn is on the run's ledger
 * (`parentRunId`), so what it spends is the run's. Its answer is read against a
 * JSON Schema, by the session where the engine takes one and here again, so a
 * judge that does not answer in the schema has not answered.
 */

import { asideSessionConfig } from '../capability-fallbacks.js';
import { normalizeFallbackTarget, type FallbackTarget } from '../failover.js';
import type { AgentBinding, EngineType, SessionConfig } from '../types.js';
import { failedSendCostUsd, sessionCostUsd, type SessionManagerLike } from './agent-step.js';
import { loadNodeSchema, settleStructured } from './structured.js';
import { TOOL_LIST_ENGINES, toolLimitsProblem } from './limits.js';

/** How long one judge's turn may run, by default. */
export const JUDGE_TURN_TIMEOUT_MS = 20 * 60_000;

/** What a judge said, and what it cost. */
export interface JudgeAnswer {
  judge: string;
  engine: string;
  model?: string;
  /** The value of its answer, conforming to the schema; absent when it gave none. */
  value?: unknown;
  /** Why there is no value: the turn failed, or the answer did not conform. */
  error?: string;
  costUsd: number;
}

/** A judge's engine as a binding takes it: `"codex"`, `"claude:opus"`, `"acp:<preset>"`, or the binding. */
export function judgeTarget(entry: string | AgentBinding): FallbackTarget {
  if (typeof entry === 'string') return normalizeFallbackTarget(entry);
  return normalizeFallbackTarget({
    engine: entry.engine ?? 'claude',
    ...(entry.model ? { model: entry.model } : {}),
    ...(entry.effort ? { effort: entry.effort } : {}),
    ...(entry.acpAgent ? { acpAgent: entry.acpAgent } : {}),
    ...(entry.a2aAgent ? { a2aAgent: entry.a2aAgent } : {}),
  });
}

/** A label for a judge's engine (`codex`, `claude:opus`, `acp:grok`). */
export function targetLabel(t: FallbackTarget): string {
  const named = t.acpAgent ?? t.a2aAgent ?? t.model;
  return named ? `${t.engine}:${named}` : t.engine;
}

/** The session config a judge runs with: read-only, the run's, nothing else of anyone's. */
export function judgeSessionConfig(
  name: string,
  cwd: string,
  target: FallbackTarget,
  schemaText: string,
  runId: string,
  budgetUsd?: number,
  disallowedTools?: string[],
): SessionConfig {
  // `asideSessionConfig` decides the read-only form per engine; `plan` is only the starting point.
  const base: SessionConfig = {
    name,
    cwd,
    permissionMode: 'plan',
    engine: target.engine,
    ...(target.model ? { model: target.model } : {}),
    ...(target.effort ? { effort: target.effort } : {}),
    ...(target.acpAgent ? { acpAgent: target.acpAgent } : {}),
    ...(target.a2aAgent ? { a2aAgent: target.a2aAgent } : {}),
  };
  return {
    ...asideSessionConfig(base, target.engine as EngineType),
    jsonSchema: schemaText,
    // The run's session: counted in its run, and so in the tree of the session that started the run.
    ownerRunId: runId,
    ...(budgetUsd !== undefined ? { maxBudgetUsd: Math.max(0, budgetUsd) } : {}),
    // The tools the session the run is for may not use, where the judge's engine takes a tool list.
    ...(disallowedTools?.length && TOOL_LIST_ENGINES.has(target.engine) ? { disallowedTools } : {}),
  };
}

/**
 * One judge's turn: start its session, ask, read the answer against `schema`,
 * stop it. Never throws: a judge that could not answer comes back with `error`.
 */
export async function runJudge(args: {
  manager: SessionManagerLike;
  sessionName: string;
  cwd: string;
  target: FallbackTarget;
  prompt: string;
  schema: Record<string, unknown>;
  runId: string;
  timeoutMs?: number;
  /** What the judge may spend; 0 or less starts none: a session cap of 0 caps nothing. */
  budgetUsd?: number;
  /** Tools it may not use (the session the run is for denies them); its engine must take a tool list. */
  disallowedTools?: string[];
  /** The node's signal: a judge of a cancelled run is not asked. */
  signal?: { aborted: boolean };
  /** Holds the judge's session name while it is open, for the node's abort to stop (`stopJudges`). */
  live?: Set<string>;
}): Promise<JudgeAnswer> {
  const { manager, sessionName, target } = args;
  const answer: JudgeAnswer = {
    judge: sessionName,
    engine: target.engine,
    ...(target.model ? { model: target.model } : {}),
    costUsd: 0,
  };
  if (args.budgetUsd !== undefined && !(args.budgetUsd > 0)) {
    answer.error = "the run's budget is spent (maxBudgetUsd)";
    return answer;
  }
  if (args.disallowedTools?.length && !TOOL_LIST_ENGINES.has(target.engine)) {
    answer.error = toolLimitsProblem(target.engine, { disallowedTools: args.disallowedTools });
    return answer;
  }
  let started = false;
  try {
    const schema = loadNodeSchema(args.schema, args.cwd);
    await manager.startSession(
      judgeSessionConfig(sessionName, args.cwd, target, schema.text, args.runId, args.budgetUsd, args.disallowedTools),
    );
    started = true;
    args.live?.add(sessionName);
    // Cancelled while it was starting, when there was no session to stop yet.
    if (args.signal?.aborted) {
      answer.error = 'cancelled';
      return answer;
    }
    const before = sessionCostUsd(manager, sessionName);
    const startedAt = Date.now();
    const result = await manager
      .sendMessage(sessionName, args.prompt, {
        timeout: args.timeoutMs ?? JUDGE_TURN_TIMEOUT_MS,
        parentRunId: args.runId,
      })
      .catch((err: unknown) => {
        answer.costUsd = failedSendCostUsd(manager, {
          session: sessionName,
          parentRunId: args.runId,
          startedAt,
          costBefore: before,
        });
        throw err;
      });
    const after = sessionCostUsd(manager, sessionName);
    answer.costUsd =
      after !== undefined && before !== undefined ? Math.max(0, after - before) : (result.usage?.costUsd ?? 0);
    try {
      const model = manager.getStatus?.(sessionName).model;
      if (model) answer.model = model;
    } catch {
      // The status is a nicety; the answer stands without it.
    }
    if (result.error) {
      answer.error = result.error;
      return answer;
    }
    const settled = settleStructured(schema, result);
    if (settled.ok) answer.value = settled.value;
    else answer.error = settled.error;
    return answer;
  } catch (err) {
    answer.error = (err as Error).message;
    return answer;
  } finally {
    args.live?.delete(sessionName);
    if (started) await manager.stopSession(sessionName).catch(() => undefined);
  }
}

/** Stop the judges at work, which ends their turns: a node's abort. */
export function stopJudges(manager: SessionManagerLike, live: ReadonlySet<string>): void {
  for (const name of live) void manager.stopSession(name).catch(() => undefined);
}
