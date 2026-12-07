/**
 * Structured output in a workflow: a node's `jsonSchema` loaded, the value of a
 * reply read and checked against it, and a field of a node's value by path.
 *
 * The session manager already reads and validates a reply when its session has
 * a `jsonSchema` (`structured-output.ts`, with one retry). A node checks the
 * value it is handed against the same schema again, so a manager that took no
 * schema — a fake, an older host — cannot hand a node a value that does not
 * conform; with no value handed over, the node reads the reply itself.
 */

import { loadJsonSchema, readStructuredOutput, type LoadedSchema } from '../structured-output.js';
import type { NodeJsonSchema, RunRecord } from './types.js';

/** The most a node keeps on its record as its structured value, serialised. */
export const MAX_STRUCTURED_CHARS = 256_000;

/**
 * The most each value may take when a node keeps `values` of them as one array
 * of `entries` (a map's items, a fan-out's agents), so the array, with its
 * brackets and commas and a `null` for each entry with no value, stays within
 * `MAX_STRUCTURED_CHARS`: each value checked alone, up to the whole of it, let a
 * node of 32 items keep 32 times that.
 */
export function structuredShare(values: number, entries = values): number {
  const n = Math.max(1, values);
  const overhead = Math.max(n, entries) + 1 + 4 * Math.max(0, entries - n);
  return Math.floor((MAX_STRUCTURED_CHARS - overhead) / n);
}

/** A node's `jsonSchema`, compiled: the object, its JSON text, or a file relative to `cwd`. */
export function loadNodeSchema(schema: NodeJsonSchema, cwd: string): LoadedSchema {
  if (typeof schema === 'string') return loadJsonSchema(schema, cwd);
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error('jsonSchema must be a JSON Schema object, its JSON text, or the path of a file holding it');
  }
  return loadJsonSchema(JSON.stringify(schema), cwd);
}

/** What a send returned that bears on its structured value. */
export interface StructuredReply {
  output: string;
  structuredOutput?: unknown;
  structuredOutputError?: string;
}

/**
 * The value a reply carries, checked: the session's own value checked again,
 * else the reply's JSON. An error when there is none, it does not conform, or
 * it is too large to keep on the run's record: larger than the node keeps, or,
 * as one of a node's `share.values`, larger than its share (`structuredShare`).
 */
export function settleStructured(
  schema: LoadedSchema,
  reply: StructuredReply,
  share?: { values: number; entries?: number },
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (reply.structuredOutputError) return { ok: false, error: reply.structuredOutputError };
  let value: unknown;
  if (reply.structuredOutput !== undefined) {
    const r = schema.check(reply.structuredOutput);
    if (!r.ok) return { ok: false, error: `the structured output does not match the schema: ${r.error}` };
    value = reply.structuredOutput;
  } else {
    const read = readStructuredOutput({ text: reply.output ?? '', event: { type: 'result' } }, schema.check);
    if (read.error !== undefined) return { ok: false, error: read.error };
    value = read.value;
  }
  const size = JSON.stringify(value)?.length ?? 0;
  const max = share ? structuredShare(share.values, share.entries) : MAX_STRUCTURED_CHARS;
  if (size > max) {
    return {
      ok: false,
      error: share
        ? `the structured output is ${size} characters, more than the ${max} each of the node's ${share.values} values may take (${MAX_STRUCTURED_CHARS} together); ask for a smaller value`
        : `the structured output is ${size} characters, more than the ${MAX_STRUCTURED_CHARS} a node keeps; ask for a smaller value`,
    };
  }
  return { ok: true, value };
}

/**
 * The value at a dotted path (`verdict`, `review.blocking`, `items.0.id`); the
 * value itself for an empty path. Only own properties are followed, so a path
 * cannot reach `__proto__` or a prototype's members.
 */
export function valueAtPath(value: unknown, path: string | undefined): unknown {
  const parts = (path ?? '')
    .split('.')
    .map((p) => p.trim())
    .filter(Boolean);
  let at: unknown = value;
  for (const part of parts) {
    if (at === null || typeof at !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(at, part)) return undefined;
    at = (at as Record<string, unknown>)[part];
  }
  return at;
}

/** A field of a node's structured output on the run's record; undefined when the node has none. */
export function structuredField(record: RunRecord, node: string, field: string | undefined): unknown {
  const rec = record.nodes[node];
  if (!rec || rec.structured === undefined) return undefined;
  return valueAtPath(rec.structured, field);
}
