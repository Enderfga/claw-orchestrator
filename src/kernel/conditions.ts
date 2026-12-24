/**
 * Router condition evaluation — pure, and deliberately not an expression language.
 *
 * A workflow spec can arrive from a tool call, which means it can arrive from an
 * agent. If routing accepted a JS expression the kernel would be an arbitrary
 * code execution surface. These seven closed forms cover the branching the
 * built-in modes do (retry-on-red, loop-while-under-N, skip-if-verified, and a
 * branch on an agent's structured answer) and nothing else is evaluated.
 *
 * `structured_eq` compares one field of a node's validated structured output
 * (`jsonSchema`) with a JSON scalar, by strict equality. It reads a value, it
 * never evaluates one: no operators, no comparison of objects, no paths beyond
 * a node's own output.
 */

import { structuredField } from './structured.js';
import type { NodeRecord, RouterCondition, RunRecord } from './types.js';

/**
 * Nesting bound. `and` is the one recursive form here, and a spec can arrive
 * from a tool call — so the recursion is capped rather than trusted. Six is far
 * past anything the built-in templates express.
 */
const MAX_CONDITION_DEPTH = 6;

export function evaluateCondition(record: RunRecord, cond: RouterCondition, depth = 0): boolean {
  if (depth > MAX_CONDITION_DEPTH) return false;
  switch (cond.type) {
    case 'always':
      return true;
    case 'node_failed':
      return record.nodes[cond.node]?.state === 'failed';
    case 'node_succeeded':
      return record.nodes[cond.node]?.state === 'succeeded';
    case 'verified':
      return Boolean(record.nodes[cond.node]?.evidenceId) && record.outcome === 'verified';
    case 'visits_lt':
      return loopVisits(record.nodes[cond.node]) < cond.n;
    case 'and':
      // Empty `all` is false, not true: a route that names no condition is a
      // spec mistake, and vacuous truth here means an unconditional loop.
      return cond.all.length > 0 && cond.all.every((c) => evaluateCondition(record, c, depth + 1));
    case 'structured_eq': {
      // A node that has not succeeded on its latest visit has no answer to branch on.
      if (record.nodes[cond.node]?.state !== 'succeeded') return false;
      const value = structuredField(record, cond.node, cond.field);
      return value !== undefined && isScalar(cond.value) && value === cond.value;
    }
    default:
      return false;
  }
}

/** Times the workflow itself sent control to a node: what `visits_lt` and `maxNodeVisits` bound. */
export function loopVisits(node: NodeRecord | undefined): number {
  return Math.max(0, (node?.visits ?? 0) - (node?.resumedVisits ?? 0));
}

/** A JSON scalar: what `structured_eq` compares with. */
export function isScalar(v: unknown): v is string | number | boolean | null {
  return v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
}
