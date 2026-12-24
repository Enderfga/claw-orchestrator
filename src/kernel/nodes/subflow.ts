/**
 * `subflow` node — run another workflow as a step and adopt its verdict.
 *
 * The child gets its own run directory and its own evidence, so a composed
 * workflow is still auditable one level down. Named workflows resolve through an
 * injected resolver rather than a global registry, which keeps the kernel free of
 * a module-level mutable table.
 */

import type { NodeContext, NodeResult } from '../engine.js';
import type { RunKernel } from '../engine.js';
import type { NodeSpec, SubflowNode, WorkflowSpec } from '../types.js';
import { loadRun } from '../store.js';
import { resolveForum, subflowForumPrefix, type ForumBinding } from '../forum.js';

/** Checkpointed on the node: the last child whose result, and spend, the parent has taken. */
interface SubflowNodeData {
  settledRun?: string;
}

/**
 * The child run to go on with: the one that was still the parent's to wait for
 * when its process died. A retry or another visit starts a new one, and so does
 * a cancelled child, which has nothing to go on with. `interrupted` stays set
 * through the retries of a resumed visit, so only its first attempt looks.
 */
function heldChild(ctx: NodeContext, nodeId: string): string | undefined {
  const rec = ctx.record.nodes[nodeId];
  if (!rec?.interrupted || ctx.attempt > 1 || !rec.childRunId) return undefined;
  if ((rec.data as SubflowNodeData | undefined)?.settledRun === rec.childRunId) return undefined;
  const run = loadRun(rec.childRunId);
  return run && run.state !== 'cancelled' ? run.runId : undefined;
}

export type WorkflowResolver = (name: string) => WorkflowSpec | undefined;

/** What a binding's prefix may be: a forum name ending in a dot. */
const PREFIX_RE = /^[A-Za-z0-9][\w.-]{0,62}\.$/;

/**
 * The binding a subflow's child run takes on its parent's forum, when the
 * parent's agents are on one: each of the child's members is named
 * `<subflowId>.<name>` (after the parent's own prefix, for a parent that is
 * itself a child), as the parent's roster lists them.
 */
function childBinding(ctx: NodeContext, nodeId: string): ForumBinding | undefined {
  const forum = resolveForum(ctx.record);
  if (!forum) return undefined;
  if (forum.agent) return { runId: forum.runId, agent: forum.agent };
  const prefix = `${forum.prefix ?? ''}${subflowForumPrefix(nodeId)}`;
  // A prefix the forum cannot carry (too long, nested too deep) leaves the child off it rather than failing the node.
  return PREFIX_RE.test(prefix) ? { runId: forum.runId, agent: '', prefix } : undefined;
}

export function makeSubflowExecutor(kernel: RunKernel, resolve?: WorkflowResolver) {
  // The forum's roster lists a named subflow's members through the same resolver.
  kernel.setSubflowResolver(resolve);
  return async function executeSubflowNode(node: NodeSpec, ctx: NodeContext): Promise<NodeResult> {
    const spec = node as SubflowNode;
    const held = heldChild(ctx, spec.id);
    const child = typeof spec.workflow === 'string' ? resolve?.(spec.workflow) : spec.workflow;
    if (!held && !child) {
      return { ok: false, error: `unknown workflow '${String(spec.workflow)}'` };
    }

    // The cap bounds the whole run, so the child may spend what is left of it.
    if (!held && ctx.budgetUsd !== undefined && ctx.budgetUsd <= 0) {
      return { ok: false, error: "the run's budget is spent (maxBudgetUsd)" };
    }

    // Secrets travel with the child. They are the custom-engine configs the
    // spec deliberately cannot carry, so a child that does not get them starts
    // its agents on a different engine than the parent was told to use — and
    // `kernel/nodes/council.ts` reads them straight out of `ctx.secrets`.
    const forum = childBinding(ctx, spec.id);
    // A subflow of an agent's workflow is the agent's too, whatever it says of itself.
    const start = (workflow: WorkflowSpec) =>
      kernel.start(
        {
          ...workflow,
          ...(ctx.record.spec.authoredBy === 'agent' ? { authoredBy: 'agent' as const } : {}),
          ...(ctx.budgetUsd === undefined
            ? {}
            : { maxBudgetUsd: Math.min(workflow.maxBudgetUsd ?? Infinity, ctx.budgetUsd) }),
        },
        {
          cwd: ctx.cwd,
          secrets: ctx.secrets,
          // The child works in the parent's tree; the tests as the parent found them are the reference.
          baseTests: ctx.record.baseTests,
          // On a parent whose agents share a forum, the child's agents are on it too.
          ...(forum ? { forum } : {}),
          // The session that started the parent run counts the child in its tree too.
          ...(ctx.parentSession ? { parentSession: ctx.parentSession } : {}),
          // And the child's agents are held to what that session may do.
          ...(ctx.record.permissionLimits ? { permissionLimits: ctx.record.permissionLimits } : {}),
        },
      );
    const record = held ? await kernel.resume(held, { secrets: ctx.secrets }) : await start(child!);
    // A cancel of the parent finds the child by its id; an attempt that times out has only this.
    ctx.setHandle({ abort: () => kernel.cancel(record.runId) });
    // Recorded now, not with the result: a parent cancelled while the child is
    // still running has to be able to find it.
    ctx.setChild(record.runId);
    // `kernel.start` awaits internally, and `cancel(parent)` walks the parent's
    // nodes looking for a `childRunId` that does not exist until the line
    // above. A cancel that landed in that window returned true having stopped
    // nothing, and this child then ran to completion — spending budget and
    // writing to the shared cwd after the parent was cancelled. The flag is
    // already set by then, so re-check it here rather than widen the window.
    if (ctx.signal.aborted) {
      kernel.cancel(record.runId);
      return {
        childRunId: record.runId,
        ok: false,
        error: 'cancelled',
      };
    }
    ctx.emit({
      ts: new Date().toISOString(),
      type: 'log',
      level: 'info',
      message: `[subflow] ${spec.id} → run ${record.runId}`,
    });

    const finished = (await kernel.wait(record.runId)) ?? record;
    // Before the result: a resume must not take this child's spend again.
    ctx.publish({ settledRun: record.runId } satisfies SubflowNodeData);
    // Only a verdict that stands is adopted. A child that ended `unverified`
    // has none — its checks may have passed on a tree that moved since — and
    // reporting its evidence as not passed would make the parent `refuted`.
    const judged = finished.outcome !== 'unverified';
    return {
      childRunId: record.runId,
      ok: finished.state === 'completed',
      output: `subflow ${finished.runId}: ${finished.state} / ${finished.outcome}`,
      error: finished.state === 'completed' ? undefined : (finished.error ?? `subflow ended ${finished.state}`),
      evidenceId: judged ? finished.evidenceId : undefined,
      passed: finished.outcome === 'verified',
      // The digest goes with the verdict: without it, any workspace-touching node
      // the parent runs afterwards finds nothing to compare and downgrades it.
      treeFingerprint: finished.verdict?.treeFingerprint,
      fingerprintCwd: finished.verdict?.fingerprintCwd ?? finished.cwd,
      costUsd: finished.costUsd,
    };
  };
}
