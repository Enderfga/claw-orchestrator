/**
 * `swarm` node — a clawo swarm (src/swarm.ts) as one step of a workflow.
 *
 * The node starts a coordinator session with `swarm` on, through the session
 * manager, which runs the swarm (`SwarmRuntime`, the manager its host): the
 * coordinator gets the task, adds workers on any engines, and they work and
 * talk on the swarm's board until the coordinator writes `<swarm-done>`. The
 * swarm runs unattended, so when every member is idle with nothing to read the
 * coordinator is told once, and a swarm it then leaves as it is ends
 * `stalled`. The node waits for the swarm to end and succeeds only when it
 * ends `done`, with the coordinator's summary as its output.
 *
 * The coordinator carries the run (`ownerRunId`), as every session a node
 * starts does: its turns are on the run's ledger, and its spend, its workers'
 * with it, counts live in the tree of the session the run was started for
 * (`RunRecord.parentSession`). It is the one session of a run the session
 * manager runs a swarm on, which it is told by the `swarm` this node gives it;
 * its members talk on the swarm's board, not the run's forum. It is kept off
 * the standing forum, so nobody else's message lands in it. Cancelling the node
 * stops the coordinator, which ends the swarm `stopped` and its workers with it.
 */

import type { NodeContext, NodeResult } from '../engine.js';
import {
  DEFAULT_SWARM_TURN_TIMEOUT_MS,
  loadSwarm,
  normalizeSwarm,
  SWARM_ENDED,
  type SwarmRunState,
} from '../../swarm.js';
import type { NodeSpec, SwarmNode } from '../types.js';
import type { PermissionMode } from '../../types.js';
import { fallbackEnginesToolsProblem } from '../../failover.js';
import { deniedToolsProblem, heldPermissions } from '../limits.js';
import { failedSendCostUsd } from '../agent-step.js';

/** How often the node reads the swarm's state while it runs. */
export const SWARM_POLL_MS = 2_000;

/** What a swarm node checkpoints. */
export interface SwarmNodeData {
  coordinator: string;
  swarmId?: string;
  board?: string;
  state?: string;
  summary?: string;
  reason?: string;
  turns?: number;
  members?: unknown[];
  /** What the coordinator and the workers spent. */
  costUsd?: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function executeSwarmNode(node: NodeSpec, ctx: NodeContext): Promise<NodeResult> {
  const spec = node as SwarmNode;
  const manager = ctx.manager;
  if (!manager?.swarmStatus) return { ok: false, error: 'swarm node requires a session manager that runs swarms' };
  let swarm;
  try {
    // Unattended: nobody answers the coordinator, so a swarm with nothing left to do ends rather than waits.
    swarm = { ...normalizeSwarm(spec.swarm ?? {}), unattended: true };
  } catch (err) {
    return { ok: false, error: `swarm '${spec.id}': ${(err as Error).message}` };
  }
  const visit = ctx.record.nodes[spec.id]?.visits ?? 1;
  const name = `${ctx.runId}-${spec.id}-v${visit}a${ctx.attempt}`;
  const c = spec.coordinator ?? {};
  // No further than the session the run is for (`RunRecord.permissionLimits`): the coordinator is held as
  // every agent of a run is, and its workers take its permissions and tool lists (`_startSwarmWorker`).
  const limits = ctx.record.permissionLimits;
  const denied = [...new Set([...(c.disallowedTools ?? []), ...(limits?.disallowedTools ?? [])])];
  const refused =
    deniedToolsProblem(c.engine, c.disallowedTools, limits) ?? fallbackEnginesToolsProblem(c.fallbackEngines, denied);
  if (refused) return { ok: false, error: `swarm '${spec.id}': the coordinator cannot start: ${refused}` };
  // As `clawo swarm`: its members run commands with nobody there to approve them, unless told otherwise.
  const held = heldPermissions(c, c.engine, limits);
  const data: SwarmNodeData = { coordinator: name };
  // Stopped once a stop of it went through: one asked while its start was still pending is refused,
  // and must be asked again once it has started.
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    try {
      await manager.stopSession(name);
      stopped = true;
    } catch {
      // Not started yet, or gone already: a later stop, or the end of the start, tries again.
    }
  };
  // An abort ends the wait between two reads: a timed-out attempt's spend is waited for only briefly.
  let wake: (() => void) | undefined;
  ctx.setHandle({
    abort: () => {
      void stop();
      wake?.();
    },
  });

  const startedAt = Date.now();
  try {
    await manager.startSession({
      name,
      cwd: spec.cwd || ctx.cwd,
      ...(c.engine ? { engine: c.engine } : {}),
      ...(c.model ? { model: c.model } : {}),
      ...(c.effort ? { effort: c.effort } : {}),
      ...(c.acpAgent ? { acpAgent: c.acpAgent } : {}),
      ...(c.a2aAgent ? { a2aAgent: c.a2aAgent } : {}),
      ...(c.fallbackEngines?.length ? { fallbackEngines: c.fallbackEngines } : {}),
      ...(held.sandboxMode ? { sandboxMode: held.sandboxMode } : {}),
      ...(held.allowedTools ? { allowedTools: held.allowedTools } : {}),
      ...(held.disallowedTools ? { disallowedTools: held.disallowedTools } : {}),
      ...(c.appendSystemPrompt ? { appendSystemPrompt: c.appendSystemPrompt } : {}),
      permissionMode: held.permissionMode as PermissionMode,
      swarm,
      ownerRunId: ctx.runId,
      // The whole swarm's cap: the coordinator's tree holds its workers.
      ...(ctx.budgetUsd !== undefined ? { maxBudgetUsd: ctx.budgetUsd } : {}),
      messaging: false,
      skipPersistence: true,
    });
  } catch (err) {
    return { ok: false, error: `swarm '${spec.id}': the coordinator could not start: ${(err as Error).message}` };
  }
  // Cancelled, or timed out, while it started: the stop asked then could not reach it. It gets no task.
  if (ctx.signal.aborted) {
    await stop();
    return { ok: false, error: 'cancelled', data };
  }

  try {
    if (!manager.swarmStatus(name)) {
      return { ok: false, error: `swarm '${spec.id}': the coordinator's session did not take the swarm` };
    }
    // The coordinator's first turn: the task. Its later turns, and the workers', are the swarm's.
    const first = manager
      .sendMessage(name, spec.task, {
        timeout: swarm.turnTimeoutMs ?? DEFAULT_SWARM_TURN_TIMEOUT_MS,
        parentRunId: ctx.runId,
      })
      .then(
        (r) => ({ error: r.error }),
        (err: Error) => ({ error: err.message }),
      );
    // Each worker's spend as last seen, for a worker the swarm's own record has not counted yet, and the
    // coordinator's: a stop of the node ends its session before the node reads it.
    const seen = new Map<string, number>();
    let own = 0;
    const noteOwn = () => {
      own = Math.max(own, spendOf(manager, name) ?? 0);
    };
    for (;;) {
      const status = manager.swarmStatus(name);
      readStatus(data, status);
      noteWorkerSpend(manager, data, seen);
      noteOwn();
      const state = status?.state as SwarmRunState | undefined;
      if (state && SWARM_ENDED.has(state)) {
        // A coordinator that ended the swarm in its first turn is still finishing that turn.
        await first;
        break;
      }
      if (ctx.signal.aborted) break;
      ctx.publish({ ...data });
      await Promise.race([sleep(SWARM_POLL_MS), new Promise<void>((r) => (wake = r))]);
    }
    const firstError = (await first).error;
    noteOwn();
    if (ctx.signal.aborted) {
      await stop();
      const workers = await workersSpend(manager, data, seen);
      // The turn the stop cut short is on the coordinator's ledger rows alone, by now.
      const recorded = failedSendCostUsd(manager, { session: name, startedAt, costBefore: 0 });
      data.costUsd = total(Math.max(own, recorded), workers);
      return { ok: false, error: 'cancelled', data, costUsd: data.costUsd };
    }
    data.costUsd = total(own, await workersSpend(manager, data, seen));
    const state = data.state;
    const ok = state === 'done';
    return {
      ok,
      output: ok
        ? (data.summary ?? 'done')
        : `swarm ${data.swarmId ?? ''} ended ${state}${data.reason ? `: ${data.reason}` : ''}`.trim(),
      ...(ok
        ? {}
        : {
            error: `the swarm ended ${state}${data.reason ? `: ${data.reason}` : ''}${
              firstError ? ` (the coordinator's first turn: ${firstError})` : ''
            }`,
          }),
      costUsd: data.costUsd,
      data,
    };
  } finally {
    await stop();
  }
}

/** The swarm's state, as the manager reports it, onto the node's data. */
function readStatus(data: SwarmNodeData, status: Record<string, unknown> | undefined): void {
  if (!status) return;
  const str = (k: string) => (typeof status[k] === 'string' ? (status[k] as string) : undefined);
  data.swarmId = str('id') ?? data.swarmId;
  data.board = str('board') ?? data.board;
  data.state = str('state') ?? data.state;
  data.summary = str('summary') ?? data.summary;
  data.reason = str('reason') ?? data.reason;
  if (typeof status.turns === 'number') data.turns = status.turns;
  if (Array.isArray(status.members)) data.members = status.members;
}

type Manager = NonNullable<NodeContext['manager']>;

/** A session's spend so far; undefined once it is gone. */
function spendOf(manager: Manager, session: string): number | undefined {
  try {
    const status = manager.getStatus?.(session);
    return status ? (status.costUsd ?? status.stats.costUsd ?? 0) : undefined;
  } catch {
    return undefined;
  }
}

/** What the swarm spent: the coordinator's own, and its workers'. */
const total = (own: number, workers: number): number => Math.round((own + workers) * 10000) / 10000;

/** Each worker's session spend as it is now, kept at the highest seen. */
function noteWorkerSpend(manager: Manager, data: SwarmNodeData, seen: Map<string, number>): void {
  for (const m of (data.members ?? []) as Array<{ name?: string; session?: string }>) {
    if (!m.session || m.name === 'coordinator') continue;
    const usd = spendOf(manager, m.session);
    if (usd !== undefined && usd > (seen.get(m.session) ?? 0)) seen.set(m.session, usd);
  }
}

/** How long the node waits, after the swarm ended, for its workers' sessions to stop. */
const WORKERS_STOP_WAIT_MS = 30_000;
/** The swarm's record is written a moment after a change; this is longer than that. */
const STATE_SETTLE_MS = 250;

/**
 * What the swarm's workers spent. A worker's
 * spend moves to the swarm's record (`retiredUsd`) when its session stops,
 * which a swarm that ended is still doing; the node waits for that, bounded,
 * and takes the larger of the record and what it saw each worker spend.
 */
async function workersSpend(manager: Manager, data: SwarmNodeData, seen: Map<string, number>): Promise<number> {
  const deadline = Date.now() + WORKERS_STOP_WAIT_MS;
  const workers = ((data.members ?? []) as Array<{ name?: string; session?: string }>).filter(
    (m) => m.session && m.name !== 'coordinator',
  );
  while (Date.now() < deadline && workers.some((m) => spendOf(manager, m.session!) !== undefined)) {
    noteWorkerSpend(manager, data, seen);
    await sleep(SWARM_POLL_MS / 4);
  }
  await sleep(STATE_SETTLE_MS);
  const retired = data.swarmId ? (loadSwarm(data.swarmId)?.retiredUsd ?? 0) : 0;
  const observed = [...seen.values()].reduce((a, b) => a + b, 0);
  return Math.max(retired, observed);
}
