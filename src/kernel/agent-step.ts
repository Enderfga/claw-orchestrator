/**
 * The one agent step: start → send → (optionally) stop.
 *
 * This exact sequence was written five times — `council.ts` runSingleAgent,
 * `fanout.ts` twice (agent and synthesis), `session-manager.ts` ultraplan, and
 * autoloop's three `ensure*` helpers — each with its own idea of what counts as
 * success. Four of the five decided by "did it throw", which is the weakest
 * possible signal: an engine that ran, failed, and reported the failure cleanly
 * came back as a success.
 *
 * So the success predicate here reads `turnsSucceeded` — the one honest
 * per-engine terminal verdict in the codebase (`SessionStats.turnsSucceeded`,
 * derived per engine: codex's `turn.failed` at exit 0, codex-app's
 * `status: 'completed'`, gemini's exit 53). Until now nothing outside the ledger
 * read it.
 */

import type { Logger } from '../logger.js';
import { memberSendOptions } from '../member-run.js';
import { readRunLedger } from '../run-ledger.js';
import type { ModeSpec } from '../modes.js';
import type { SendOptions, SendResult, SessionConfig, SessionInfo, SessionStats } from '../types.js';
import type { GoalSession } from './nodes/goal.js';
import type { ClaudeGoalOpen as GoalSessionOpen } from '../claude-goal-session.js';

/** Structural SessionManager surface. Declared once here; the four private copies are gone. */
export interface SessionManagerLike {
  startSession(config: Partial<SessionConfig> & { name?: string }): Promise<SessionInfo>;
  sendMessage(name: string, message: string, options?: Partial<SendOptions>): Promise<SendResult>;
  stopSession(name: string, opts?: { keepPersisted?: boolean }): Promise<void>;
  /** Hand text to the session's turn in flight; false when it cannot be taken mid-turn. */
  deliverMidTurn?(name: string, text: string): Promise<boolean>;
  /** Optional so lightweight fakes stay valid; success falls back to throw/no-throw without it. */
  getStatus?(name: string): SessionInfo & { stats: SessionStats };
  /** What the session's turn in flight has spent beyond its `stats.costUsd`, where its engine can say; else 0. */
  inFlightSpendUsd?(name: string): number;
  /** The live `codex-app` session behind `name`, for the `goal` node. */
  codexGoalSession?(name: string): GoalSession | undefined;
  /**
   * The goal surface of the session behind `name`, `codex-app` or `claude`.
   * `open` is what the node knows about the thread; Codex keeps that itself.
   * `native`: the engine's own goal loop rather than clawo's; throws on an
   * engine that has none.
   */
  goalSession?(name: string, open?: GoalSessionOpen, opts?: { native?: boolean }): GoalSession | undefined;
  /** Move a Claude session its account refused to the next account in the rotation; true when it moved. */
  rotateClaudeAccount?(name: string): Promise<boolean>;
  /** Stop the session's turn, or a turn of it still waiting for its workspace. */
  interruptSession?(name: string): Promise<{ interrupted: boolean }>;
  /** Sessions that may still start; a `map` node starts no more items at once. Without it, no bound is known. */
  freeSessionSlots?(): number;
  /** The swarm a coordinator session leads, live or the last it led (`SwarmRuntime.statusOf`), for the `swarm` node. */
  swarmStatus?(name: string): Record<string, unknown> | undefined;
  /** Whether a session of this name is running; a step never takes over one it did not start. */
  hasSession?(name: string): boolean;
}

export interface AgentStepArgs {
  manager: SessionManagerLike;
  sessionName: string;
  prompt: string;
  config?: Partial<SessionConfig>;
  /** Stamped onto the ledger row so the turn can be traced back to this run. */
  parentRunId?: string;
  timeoutMs?: number;
  /** When the time the step belongs to runs out (`SendOptions.deadlineAt`): a node's attempt. */
  deadlineAt?: number;
  /** Leave the session running (a multi-turn node owns its own teardown). */
  keepAlive?: boolean;
  /** Skip startSession — the caller already started this session. */
  reuseSession?: boolean;
  /**
   * Stop the process but keep the conversation: the next session started under
   * this name resumes it. For a name the workflow author pinned.
   */
  keepConversation?: boolean;
  /** The turn's text as it streams. */
  onChunk?: (text: string) => void;
  /** The turn runs as this mode (`AgentBinding.mode`). */
  mode?: ModeSpec;
  /** The turn goes through this engine command (`AgentBinding.command`). */
  command?: string;
  /**
   * The attempt's cancel flag: set while the session started (a cancel, the
   * attempt's timeout), the step stops the session and sends nothing. The stop
   * asked then found the session still starting, and could not reach it.
   */
  signal?: { aborted: boolean };
  logger?: Logger;
}

export interface AgentStepResult {
  ok: boolean;
  output: string;
  error?: string;
  sessionName: string;
  durationMs: number;
  costUsd?: number;
  /** With `jsonSchema` in the config: the value the session read from the reply, and why there is none. */
  structuredOutput?: unknown;
  structuredOutputError?: string;
  /**
   * How `ok` was decided. `counter` means the engine's own verdict moved;
   * `no-throw` means this manager could not report stats and we fell back.
   */
  okSource: 'counter' | 'no-throw' | 'error';
}

/**
 * Snapshot the two counters we compare across a send.
 *
 * Copied rather than aliased on purpose: the real `getStats()` happens to build
 * a fresh object each call, but nothing states that as a contract, and a
 * before/after pair that turns out to be the same reference silently compares a
 * value against itself and always reports success.
 */
function statsOf(manager: SessionManagerLike, name: string): { turns: number; turnsSucceeded: number } | undefined {
  if (!manager.getStatus) return undefined;
  try {
    const s = manager.getStatus(name).stats;
    return { turns: s.turns, turnsSucceeded: s.turnsSucceeded };
  } catch {
    return undefined;
  }
}

/** What a session has spent so far; undefined when it is gone or its manager reports no stats. */
export function sessionCostUsd(
  manager: { getStatus?(name: string): { stats: { costUsd: number } } },
  name: string,
): number | undefined {
  try {
    const cost = manager.getStatus?.(name).stats.costUsd;
    return typeof cost === 'number' && Number.isFinite(cost) ? cost : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a send that threw had spent: a failed send returns no usage. From the
 * session's own counter, or, when the session was stopped under the send (a
 * cancel, a timeout), from the turn's ledger row, written before the send throws.
 */
export function failedSendCostUsd(
  manager: { getStatus?(name: string): { stats: { costUsd: number } } },
  send: { session: string; parentRunId?: string; startedAt: number; costBefore: number | undefined },
): number {
  const after = sessionCostUsd(manager, send.session);
  if (after !== undefined) return Math.max(0, after - (send.costBefore ?? 0));
  try {
    return readRunLedger({
      session: send.session,
      parent: send.parentRunId,
      since: send.startedAt,
      limit: Number.MAX_SAFE_INTEGER,
    }).reduce((sum, row) => sum + (row.costUsd || 0), 0);
  } catch {
    return 0;
  }
}

/** Run one agent turn. Never throws — a failure comes back as `ok: false` with the message. */
export async function runAgentStep(args: AgentStepArgs): Promise<AgentStepResult> {
  const { manager, sessionName, prompt } = args;
  const startedAt = Date.now();
  let started = false;
  let sent: { costBefore: number | undefined } | undefined;

  try {
    if (!args.reuseSession) {
      // A session of this name that is running is someone else's: starting it would hand back that session
      // as it is (its permissions, not the step's), its turn would be this step's and its stop the step's.
      if (manager.hasSession?.(sessionName)) {
        throw new Error(`a session named '${sessionName}' is already running; a step starts a session of its own`);
      }
      await manager.startSession({
        name: sessionName,
        permissionMode: 'bypassPermissions',
        ...args.config,
      });
      started = true;
    }
    if (args.signal?.aborted) throw new Error('cancelled');

    const before = statsOf(manager, sessionName);
    sent = { costBefore: sessionCostUsd(manager, sessionName) };
    const result = await manager.sendMessage(sessionName, prompt, {
      timeout: args.timeoutMs,
      ...(args.deadlineAt !== undefined ? { deadlineAt: args.deadlineAt } : {}),
      parentRunId: args.parentRunId,
      ...(args.onChunk ? { onChunk: args.onChunk } : {}),
      ...memberSendOptions(args),
    });
    const after = statsOf(manager, sessionName);
    // A mode's agents spend in a run or a child session of their own, which only the send's usage counts.
    const costAfter = sessionCostUsd(manager, sessionName);
    const spent = [
      ...(costAfter === undefined ? [] : [Math.max(0, costAfter - (sent.costBefore ?? 0))]),
      ...(result.usage ? [result.usage.costUsd] : []),
    ];

    let ok: boolean;
    let okSource: AgentStepResult['okSource'];
    if (before && after) {
      // Same predicate the ledger uses: the counter moved, or the engine ran no
      // new turn at all (a no-op send is not a failure).
      ok = after.turns > before.turns ? after.turnsSucceeded > before.turnsSucceeded : true;
      okSource = 'counter';
    } else {
      ok = true;
      okSource = 'no-throw';
    }
    if (result.error) {
      ok = false;
      okSource = 'error';
    }

    return {
      ok,
      output: result.output ?? '',
      error: result.error ?? (ok ? undefined : result.stopDetail),
      sessionName,
      durationMs: Date.now() - startedAt,
      ...(spent.length ? { costUsd: Math.max(...spent) } : {}),
      ...(result.structuredOutput !== undefined ? { structuredOutput: result.structuredOutput } : {}),
      ...(result.structuredOutputError ? { structuredOutputError: result.structuredOutputError } : {}),
      okSource,
    };
  } catch (err) {
    return {
      ok: false,
      output: '',
      error: (err as Error).message,
      sessionName,
      durationMs: Date.now() - startedAt,
      ...(sent
        ? {
            costUsd: failedSendCostUsd(manager, {
              session: sessionName,
              parentRunId: args.parentRunId,
              startedAt,
              costBefore: sent.costBefore,
            }),
          }
        : {}),
      okSource: 'error',
    };
  } finally {
    if (started && !args.keepAlive) {
      await manager.stopSession(sessionName, args.keepConversation ? { keepPersisted: true } : undefined).catch(() => {
        // Best-effort teardown; a session that already died is fine.
      });
    }
  }
}
