/**
 * Structured output on a workflow node, and the router condition that reads it.
 *
 * An agent node with `jsonSchema` keeps the reply's validated value as its
 * `structured` output; a reply with none fails the node, so nothing after it
 * branches or maps on a value that is not there. `structured_eq` compares one
 * field of that value with a JSON scalar and nothing else.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunKernel, validateSpec } from '../../kernel/engine.js';
import { registerDefaultExecutors } from '../../kernel/nodes/index.js';
import { evaluateCondition } from '../../kernel/conditions.js';
import { MAX_STRUCTURED_CHARS, valueAtPath } from '../../kernel/structured.js';
import type { RunRecord, WorkflowSpec } from '../../kernel/types.js';

let tmp: string;
const saved = process.env.CLAWO_WF_DIR;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-structured-'));
  process.env.CLAWO_WF_DIR = path.join(tmp, 'wf');
});
afterEach(() => {
  if (saved === undefined) delete process.env.CLAWO_WF_DIR;
  else process.env.CLAWO_WF_DIR = saved;
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Reply {
  output: string;
  structuredOutput?: unknown;
  structuredOutputError?: string;
}

/** A manager whose sessions answer `reply(session, prompt)`, recording each start's config. */
function manager(reply: (session: string, prompt: string) => Reply) {
  const starts: Array<Record<string, unknown>> = [];
  const sent: string[] = [];
  return {
    starts,
    sent,
    async startSession(config: Record<string, unknown>) {
      starts.push(config);
      return { name: config.name } as never;
    },
    async sendMessage(name: string, prompt: string) {
      sent.push(name);
      return { ...reply(name, prompt), events: [] } as never;
    },
    async stopSession() {},
    getStatus() {
      return { stats: { turns: 1, turnsSucceeded: 1, costUsd: 0 } } as never;
    },
  };
}

const kernelWith = (m: unknown) =>
  registerDefaultExecutors(new RunKernel({ manager: m as never, nodeTimeoutMs: 20_000 }));

const schema = {
  type: 'object',
  properties: { verdict: { enum: ['ship', 'fix'] }, items: { type: 'array' } },
  required: ['verdict'],
};

describe('agent node jsonSchema', () => {
  it("keeps the session's validated value as the node's structured output, and hands the schema to the session", async () => {
    const m = manager(() => ({ output: '{"verdict":"ship"}', structuredOutput: { verdict: 'ship' } }));
    const kernel = kernelWith(m);
    const run = await kernel.start({
      name: 's',
      cwd: tmp,
      nodes: [{ id: 'a', kind: 'agent', prompt: 'judge', engine: 'claude', jsonSchema: schema }],
    });
    const done = (await kernel.wait(run.runId))!;
    expect(done.nodes.a.state).toBe('succeeded');
    expect(done.nodes.a.structured).toEqual({ verdict: 'ship' });
    expect(JSON.parse(String(m.starts[0].jsonSchema))).toEqual(schema);
  });

  it('reads the reply itself when the session handed over no value', async () => {
    const m = manager(() => ({ output: 'Here it is:\n```json\n{"verdict":"fix","items":[1,2]}\n```' }));
    const kernel = kernelWith(m);
    const run = await kernel.start({
      name: 's',
      cwd: tmp,
      nodes: [{ id: 'a', kind: 'agent', prompt: 'judge', engine: 'claude', jsonSchema: JSON.stringify(schema) }],
    });
    const done = (await kernel.wait(run.runId))!;
    expect(done.nodes.a.structured).toEqual({ verdict: 'fix', items: [1, 2] });
  });

  it('fails the node on a value that does not conform, or none, and checks a handed value again', async () => {
    for (const reply of [
      { output: 'no json here' },
      { output: '{"verdict":"maybe"}' },
      { output: 'x', structuredOutput: { verdict: 'maybe' } },
      { output: 'x', structuredOutputError: 'the reply holds no JSON value' },
    ] as Reply[]) {
      const kernel = kernelWith(manager(() => reply));
      const run = await kernel.start({
        name: 's',
        cwd: tmp,
        nodes: [{ id: 'a', kind: 'agent', prompt: 'judge', engine: 'claude', jsonSchema: schema }],
      });
      const done = (await kernel.wait(run.runId))!;
      expect(done.nodes.a.state).toBe('failed');
      expect(done.nodes.a.error).toMatch(/no structured output/);
      expect(done.nodes.a.structured).toBeUndefined();
    }
  });

  it('refuses a schema it cannot read without starting a session', async () => {
    const m = manager(() => ({ output: '{}' }));
    const kernel = kernelWith(m);
    const run = await kernel.start({
      name: 's',
      cwd: tmp,
      nodes: [{ id: 'a', kind: 'agent', prompt: 'judge', engine: 'claude', jsonSchema: 'missing-schema.json' }],
    });
    const done = (await kernel.wait(run.runId))!;
    expect(done.nodes.a.state).toBe('failed');
    expect(done.nodes.a.error).toMatch(/cannot read the schema file/);
    expect(m.starts).toHaveLength(0);
  });

  it('refuses a jsonSchema that is neither a schema object nor text at start', () => {
    expect(() =>
      validateSpec({
        name: 's',
        nodes: [{ id: 'a', kind: 'agent', prompt: 'x', jsonSchema: 42 as never }],
      }),
    ).toThrow(/jsonSchema must be/);
  });
});

describe('fan-out node jsonSchema', () => {
  it("holds the agents' values together to what a node keeps, each to its share, and keeps them once", async () => {
    // Each value is well within what one node keeps; the three together are not.
    const value = (n: number) => ({ verdict: 'ship', items: ['x'.repeat(n)] });
    const m = manager((session) => {
      const v = value(session.endsWith('-b') ? 120_000 : 80_000);
      return { output: JSON.stringify(v), structuredOutput: v };
    });
    const kernel = kernelWith(m);
    const run = await kernel.start({
      name: 's',
      cwd: tmp,
      nodes: [
        {
          id: 'f',
          kind: 'fanout',
          prompt: 'judge',
          synthesize: false,
          agents: ['a', 'b', 'c'].map((name) => ({ name, engine: 'claude', jsonSchema: schema })),
        } as never,
      ],
    });
    const done = (await kernel.wait(run.runId))!;
    const results = (done.nodes.f.data as { results: Array<Record<string, unknown>> }).results;
    expect(results.map((r) => r.ok)).toEqual([true, false, true]);
    expect(String(results[1].error)).toMatch(/no structured output: .*more than the \d+ .*3 values/);
    expect(JSON.stringify(done.nodes.f.structured).length).toBeLessThanOrEqual(MAX_STRUCTURED_CHARS);
    expect(done.nodes.f.structured).toEqual([value(80_000), null, value(80_000)]);
    // On the node once: not again on each agent's result.
    for (const r of results) expect(r).not.toHaveProperty('structured');
  });
});

describe('structured_eq', () => {
  const record = (structured: unknown, state = 'succeeded'): RunRecord =>
    ({ nodes: { a: { id: 'a', kind: 'agent', state, attempts: 1, visits: 1, structured } } }) as unknown as RunRecord;

  it('compares a field at a dotted path with a scalar, strictly', () => {
    const r = record({ review: { blocking: false, count: 1 }, list: [{ id: 'x' }] });
    expect(evaluateCondition(r, { type: 'structured_eq', node: 'a', field: 'review.blocking', value: false })).toBe(
      true,
    );
    expect(evaluateCondition(r, { type: 'structured_eq', node: 'a', field: 'review.count', value: 1 })).toBe(true);
    expect(evaluateCondition(r, { type: 'structured_eq', node: 'a', field: 'review.count', value: '1' })).toBe(false);
    expect(evaluateCondition(r, { type: 'structured_eq', node: 'a', field: 'list.0.id', value: 'x' })).toBe(true);
    expect(evaluateCondition(record('done'), { type: 'structured_eq', node: 'a', field: '', value: 'done' })).toBe(
      true,
    );
  });

  it('is false for a node that has not succeeded, has no value, or a path that is not its own', () => {
    expect(
      evaluateCondition(record({ v: 1 }, 'failed'), { type: 'structured_eq', node: 'a', field: 'v', value: 1 }),
    ).toBe(false);
    expect(evaluateCondition(record(undefined), { type: 'structured_eq', node: 'a', field: '', value: null })).toBe(
      false,
    );
    expect(
      evaluateCondition(record({}), { type: 'structured_eq', node: 'a', field: 'constructor.name', value: 'Object' }),
    ).toBe(false);
    expect(valueAtPath({}, '__proto__')).toBeUndefined();
  });

  it('is checked at start: a known node, a field, and a scalar value, inside `and` too', () => {
    const base = (when: unknown): WorkflowSpec => ({
      name: 's',
      nodes: [
        { id: 'a', kind: 'agent', prompt: 'x' },
        { id: 'r', kind: 'router', routes: [{ when: when as never, to: 'a' }] },
      ],
    });
    expect(() => validateSpec(base({ type: 'structured_eq', node: 'nope', field: 'v', value: 1 }))).toThrow(
      /unknown node 'nope'/,
    );
    expect(() => validateSpec(base({ type: 'structured_eq', node: 'a', field: 'v', value: { x: 1 } }))).toThrow(
      /string, number, boolean or null/,
    );
    expect(() => validateSpec(base({ type: 'and', all: [{ type: 'structured_eq', node: 'a', value: 1 }] }))).toThrow(
      /needs a field/,
    );
    expect(() => validateSpec(base({ type: 'structured_eq', node: 'a', field: 'v', value: null }))).not.toThrow();
  });

  it("routes a run on an agent's structured answer, and a revisit without one clears it", async () => {
    let calls = 0;
    const m = manager((session) => {
      if (session.includes('-review-')) {
        calls += 1;
        // First visit: fix. Second visit: no JSON at all, so the node fails and has no value.
        return calls === 1 ? { output: '{"verdict":"fix"}' } : { output: 'no json' };
      }
      return { output: 'fixed' };
    });
    const kernel = kernelWith(m);
    const run = await kernel.start({
      name: 'route',
      cwd: tmp,
      maxNodeVisits: 5,
      nodes: [
        {
          id: 'review',
          kind: 'agent',
          prompt: 'review',
          engine: 'claude',
          jsonSchema: schema,
          onFailure: 'continue',
          next: 'gate',
        },
        {
          id: 'gate',
          kind: 'router',
          routes: [
            {
              when: {
                type: 'and',
                all: [
                  { type: 'structured_eq', node: 'review', field: 'verdict', value: 'fix' },
                  { type: 'visits_lt', node: 'fix', n: 1 },
                ],
              },
              to: 'fix',
            },
          ],
          default: 'end',
        },
        { id: 'fix', kind: 'agent', prompt: 'fix', engine: 'claude', next: 'review' },
        { id: 'end', kind: 'agent', prompt: 'end', engine: 'claude' },
      ],
    });
    const done = (await kernel.wait(run.runId))!;
    expect(done.nodes.fix.visits).toBe(1);
    expect(done.nodes.review.visits).toBe(2);
    expect(done.nodes.review.state).toBe('failed');
    expect(done.nodes.review.structured).toBeUndefined();
    expect(done.nodes.end.state).toBe('succeeded');
  });
});
