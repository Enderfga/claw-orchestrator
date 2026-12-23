/**
 * Structured output on every engine.
 *
 * A session with `jsonSchema` gets, with each reply, the value it carries as
 * `SendResult.structuredOutput`, checked against the schema, or
 * `structuredOutputError` saying why there is none. Claude Code, Codex (both
 * engines), Antigravity and Grok take the schema themselves and shape the
 * reply; every other engine is asked for it in the message. Either way the
 * reply is read and validated here, and a reply that does not conform is sent
 * back once with the validation error.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type { TurnResult } from './types.js';

/** A schema's check of one value: `ok`, or why not. */
export type SchemaCheck = (value: unknown) => { ok: true } | { ok: false; error: string };

export interface LoadedSchema {
  /** The schema as JSON text, the form it is shown to a model in. */
  text: string;
  check: SchemaCheck;
}

const compiled = new Map<string, LoadedSchema>();

/**
 * Read and compile a session's `jsonSchema`: inline JSON (text starting with
 * `{`), or the path of a file holding it, relative to `cwd`. Compiled once per
 * schema text. Throws a message that says what is wrong with it.
 */
export function loadJsonSchema(value: string, cwd: string): LoadedSchema {
  const trimmed = value.trim();
  const inline = trimmed.startsWith('{');
  let text = trimmed;
  if (!inline) {
    const file = path.resolve(cwd, trimmed);
    try {
      text = fs.readFileSync(file, 'utf8').trim();
    } catch {
      throw new Error(`jsonSchema: cannot read the schema file ${file}`);
    }
  }
  const cached = compiled.get(text);
  if (cached) return cached;
  let schema: unknown;
  try {
    schema = JSON.parse(text);
  } catch (err) {
    throw new Error(`jsonSchema is not valid JSON: ${(err as Error).message}`);
  }
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new Error('jsonSchema must be a JSON Schema object');
  }
  let validate: ReturnType<AjvJsonSchemaValidator['getValidator']>;
  try {
    // One validator per schema: a shared one answers a known `$id` with the schema it first saw under it.
    validate = new AjvJsonSchemaValidator().getValidator(
      schema as Parameters<AjvJsonSchemaValidator['getValidator']>[0],
    );
  } catch (err) {
    throw new Error(`jsonSchema is not a usable JSON Schema: ${(err as Error).message}`);
  }
  const loaded: LoadedSchema = {
    text,
    check: (v) => {
      const r = validate(v);
      return r.valid ? { ok: true } : { ok: false, error: r.errorMessage };
    },
  };
  compiled.set(text, loaded);
  return loaded;
}

/** What a message gets on an engine that does not take the schema itself. */
export function withSchemaInstruction(message: string, schemaText: string): string {
  return (
    `${message}\n\n---\n\n` +
    'Answer with one JSON value that conforms to the JSON Schema below. Reply with the JSON value only: ' +
    'no other text before or after it, and no Markdown code fence.\n\n' +
    `JSON Schema:\n${schemaText}`
  );
}

/** The message a reply that did not conform is sent back with. */
export function schemaRetryMessage(error: string, schemaText: string): string {
  return (
    `Your last reply is not the required output: ${error}. ` +
    'Reply again with only one JSON value that conforms to this JSON Schema — no other text and no Markdown ' +
    `code fence:\n${schemaText}`
  );
}

/** Characters of a reply searched for JSON. */
const MAX_SCAN_CHARS = 400_000;
/** Candidate values tried per reply. */
const MAX_CANDIDATES = 50;

/** The end of the JSON object or array opening at `start`, or -1 when it does not close. */
function closingIndex(text: string, start: number): number {
  const stack: string[] = [];
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') stack.push('}');
    else if (c === '[') stack.push(']');
    else if (c === '}' || c === ']') {
      if (stack.pop() !== c) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

/**
 * The JSON values a reply holds, most likely first: the whole reply, then
 * each fenced code block from the last, then each balanced `{…}` or `[…]` span
 * in reading order.
 */
export function jsonCandidates(reply: string): unknown[] {
  const text = reply.length > MAX_SCAN_CHARS ? reply.slice(0, MAX_SCAN_CHARS) : reply;
  const out: unknown[] = [];
  /** Each text tried, and whether it parsed. */
  const seen = new Map<string, boolean>();
  const tryParse = (s: string): boolean => {
    const t = s.trim();
    if (!t) return false;
    const known = seen.get(t);
    if (known !== undefined) return known;
    let parsed = false;
    try {
      const value: unknown = JSON.parse(t);
      parsed = true;
      if (out.length < MAX_CANDIDATES) out.push(value);
    } catch {
      // Not JSON.
    }
    seen.set(t, parsed);
    return parsed;
  };
  tryParse(text);
  const fences = [...text.matchAll(/```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)```/g)].map((m) => m[1]);
  for (const body of fences.reverse()) tryParse(body);
  for (let i = 0; i < text.length && out.length < MAX_CANDIDATES; i++) {
    const c = text[i];
    if (c !== '{' && c !== '[') continue;
    const end = closingIndex(text, i);
    if (end < 0) continue;
    // A span that parsed is one value: the spans inside it are its parts.
    if (tryParse(text.slice(i, end + 1))) i = end;
  }
  return out;
}

/** The value a turn's reply carries, checked: the first candidate that conforms, or why none does. */
export function readStructuredOutput(
  result: TurnResult,
  check: SchemaCheck,
): { value: unknown; error?: undefined } | { value?: undefined; error: string } {
  const event = result.event as Record<string, unknown> | undefined;
  // Claude Code and Antigravity also report the value beside the reply text (`structured_output`).
  const reported = event?.structured_output;
  const candidates: unknown[] = reported !== undefined && reported !== null ? [reported] : [];
  candidates.push(...jsonCandidates(result.text ?? ''));
  if (!candidates.length) return { error: 'the reply holds no JSON value' };
  let firstError: string | undefined;
  for (const value of candidates) {
    const r = check(value);
    if (r.ok) return { value };
    firstError ??= r.error;
  }
  return { error: `the JSON in the reply does not match the schema: ${firstError}` };
}

/** Whether the turn itself failed, so its reply is no answer to read a value from. */
function turnFailed(result: TurnResult): boolean {
  const e = result.event as Record<string, unknown> | undefined;
  return !!(e?.is_error || e?.stop_reason === 'process_exit');
}

export interface StructuredOutcome {
  /** The turn whose reply is the answer: the retry's, when there was one. */
  result: TurnResult;
  structuredOutput?: unknown;
  structuredOutputError?: string;
  /** A second turn was sent with the validation error. */
  retried: boolean;
}

/**
 * Read the value of a reply, and when it does not conform, send the reply
 * back once with the error (`retry`) and read the answer to that. A turn that
 * failed is left as it is: its error is the send's.
 */
export async function settleStructuredOutput(
  result: TurnResult,
  schema: LoadedSchema,
  retry: (message: string) => Promise<TurnResult>,
  /** Why the retry may not run (a spend cap reached), when it may not. */
  holdBack?: () => string | undefined,
): Promise<StructuredOutcome> {
  if (turnFailed(result)) return { result, retried: false };
  const first = readStructuredOutput(result, schema.check);
  if (first.error === undefined) return { result, structuredOutput: first.value, retried: false };
  const held = holdBack?.();
  if (held) return { result, structuredOutputError: `${first.error}; not retried: ${held}`, retried: false };
  const second = await retry(schemaRetryMessage(first.error, schema.text));
  if (turnFailed(second)) {
    return {
      result: second,
      structuredOutputError: `${first.error}; the retry with the validation error failed`,
      retried: true,
    };
  }
  const again = readStructuredOutput(second, schema.check);
  if (again.error === undefined) return { result: second, structuredOutput: again.value, retried: true };
  return { result: second, structuredOutputError: `${again.error} (after one retry)`, retried: true };
}
