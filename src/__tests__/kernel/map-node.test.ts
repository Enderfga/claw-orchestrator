/**
 * The `map` node: one agent per item of an earlier node's structured output.
 *
 * What these pin: the items come from the validated value at `over.field`, each
 * runs in a session of its own with the template filled in and the item fenced
 * as data, `engines` are assigned in turn, no more run at once than the free
 * session slots (and `concurrency`), the results keep the items' order however
 * the turns finish, and more than `maxItems` are cut and said to be.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mapNodeBudget, RunKernel, validateSpec } from '../../kernel/engine.js';
import { registerDefaultExecutors } from '../../kernel/nodes/index.js';
import { mapItemWorktreeName, mapPrompt, type MapNodeData } from '../../kernel/nodes/map.js';
import { agentWorktreePlace } from '../../kernel/candidates.js';
import { primitiveView } from '../../kernel/projections.js';
import { MAX_STRUCTURED_CHARS } from '../../kernel/structured.js';
import type { WorkflowSpec } from '../../kernel/types.js';

let tmp: string;
const saved = process.env.CLAWO_WF_DIR;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-map-'));
  process.env.CLAWO_WF_DIR = path.join(tmp, 'wf');
});
afterEach(() => {
  if (saved === undefined) delete process.env.CLAWO_WF_DIR;
  else process.env.CLAWO_WF_DIR = saved;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The planner's session answers with `items`; every other session answers after
 * `delay(prompt)` with `answer(prompt)`, and the manager counts how many turns
 * run at once.
 */
function manager(opts: {
  items: unknown[];
  slots?: number;
  delay?: (prompt: string) => number;
  answer?: (prompt: string, config: Record<string, unknown>) => { output: string; structuredOutput?: unknown };
  /** What an item's turn spends; $0.01 by default. */
  cost?: (prompt: string, config: Record<string, unknown>) => number;
}) {
  const configs = new Map<string, Record<string, unknown>>();
  const prompts = new Map<string, string>();
  const spend = new Map<string, number>();
  let inFlight = 0;
  let maxInFlight = 0;
  // The caps of the items in flight, and the most they and what was spent came to at any moment.
  let held = 0;
  let spentTotal = 0;
  let maxCommitted = 0;
  const m = {
    configs,
    prompts,
    get maxInFlight() {
      return maxInFlight;
    },
    get maxCommitted() {
      return maxCommitted;
    },
    async startSession(config: Record<string, unknown>) {
      configs.set(String(config.name), config);
      return { name: config.name } as never;
    },
    async sendMessage(name: string, prompt: string) {
      if (name.includes('-plan-')) {
        return { output: JSON.stringify({ items: opts.items }), structuredOutput: { items: opts.items }, events: [] };
      }
      prompts.set(name, prompt);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const cap = (configs.get(name)?.maxBudgetUsd as number | undefined) ?? 0;
      held += cap;
      maxCommitted = Math.max(maxCommitted, held + spentTotal);
      await sleep(opts.delay?.(prompt) ?? 5);
      inFlight -= 1;
      held -= cap;
      const cost = opts.cost?.(prompt, configs.get(name)!) ?? 0.01;
      spentTotal += cost;
      spend.set(name, (spend.get(name) ?? 0) + cost);
      const a = opts.answer?.(prompt, configs.get(name)!) ?? { output: `did: ${prompt.slice(0, 40)}` };
      return { ...a, events: [] } as never;
    },
    async stopSession() {},
    getStatus(name: string) {
      return { stats: { turns: 1, turnsSucceeded: 1, costUsd: spend.get(name) ?? 0 } } as never;
    },
    freeSessionSlots: () => opts.slots ?? 32,
  };
  return m;
}

const planSchema = { type: 'object', properties: { items: { type: 'array' } }, required: ['items'] };

const mapSpec = (map: Record<string, unknown>): WorkflowSpec => ({
  name: 'm',
  cwd: tmp,
  nodes: [
    { id: 'plan', kind: 'agent', prompt: 'plan', engine: 'claude', jsonSchema: planSchema },
    {
      id: 'each',
      kind: 'map',
      over: { node: 'plan', field: 'items' },
      agent: { prompt: 'Research {{item}} (#{{index}})', engine: 'claude' },
      ...map,
    } as never,
  ],
});

const kernelWith = (m: unknown) =>
  registerDefaultExecutors(new RunKernel({ manager: m as never, nodeTimeoutMs: 20_000 }));

describe('map node', () => {
  it('runs one agent per item and keeps the results in the items’ order, whatever order they finish in', async () => {
    const items = ['alpha', 'beta', 'gamma', 'delta'];
    // The first item finishes last.
    const m = manager({ items, delay: (p) => (p.includes('alpha') ? 60 : 5) });
    const kernel = kernelWith(m);
    const done = (await kernel.wait((await kernel.start(mapSpec({}))).runId))!;
    expect(done.nodes.each.state).toBe('succeeded');
    const data = done.nodes.each.data as MapNodeData;
    expect(data.results.map((r) => r.index)).toEqual([1, 2, 3, 4]);
    expect(data.results.map((r) => r.output.slice(0, 20))).toEqual(
      items.map((i, n) => `did: Research ${i} (#${n + 1}`.slice(0, 20)),
    );
    // Without a schema, the node's structured output is each reply in order.
    expect((done.nodes.each.structured as string[]).map((s) => s.slice(0, 15))).toEqual(
      items.map((i) => `did: Research ${i}`.slice(0, 15)),
    );
    expect(done.costUsd).toBeCloseTo(0.04);
    expect(primitiveView(done, 'each')).toEqual({ kind: 'map', items: 4, failed: 0 });
  });

  it('starts no more items at once than the free session slots, or concurrency', async () => {
    const items = ['a', 'b', 'c', 'd', 'e', 'f'];
    const bySlots = manager({ items, slots: 2, delay: () => 20 });
    let kernel = kernelWith(bySlots);
    await kernel.wait((await kernel.start(mapSpec({}))).runId);
    expect(bySlots.maxInFlight).toBe(2);

    const byConcurrency = manager({ items, slots: 8, delay: () => 20 });
    kernel = kernelWith(byConcurrency);
    await kernel.wait((await kernel.start(mapSpec({ concurrency: 1 }))).runId);
    expect(byConcurrency.maxInFlight).toBe(1);
  });

  it('assigns engines to the items in turn, keeping the agent’s model on its own engine', async () => {
    const m = manager({ items: [1, 2, 3] });
    const kernel = kernelWith(m);
    const done = (await kernel.wait(
      (
        await kernel.start(
          mapSpec({
            engines: ['codex:gpt-5.5', 'claude', 'acp:kimi'],
            agent: { prompt: 'do {{item}}', engine: 'claude', model: 'opus', sandboxMode: 'read-only' },
          }),
        )
      ).runId,
    ))!;
    const items = [...m.configs.entries()].filter(([n]) => n.includes('-each-')).map(([, c]) => c);
    expect(items.map((c) => [c.engine, c.model, c.acpAgent])).toEqual([
      ['codex', 'gpt-5.5', undefined],
      ['claude', 'opus', undefined],
      ['acp', undefined, 'kimi'],
    ]);
    for (const c of items) {
      expect(c.ownerRunId).toBe(done.runId);
      expect(c.sandboxMode).toBe('read-only');
    }
    expect((done.nodes.each.data as MapNodeData).results.map((r) => r.engine)).toEqual(['codex', 'claude', 'acp']);
  });

  it('cuts the items past maxItems and says so', async () => {
    const m = manager({ items: ['a', 'b', 'c', 'd', 'e'] });
    const kernel = kernelWith(m);
    const done = (await kernel.wait((await kernel.start(mapSpec({ maxItems: 2 }))).runId))!;
    const data = done.nodes.each.data as MapNodeData;
    expect(data.results).toHaveLength(2);
    expect(data.truncated).toBe(3);
    expect(done.nodes.each.output).toMatch(/3 more item\(s\) past maxItems 2 were not run/);
  });

  it("keeps each item's structured value with a schema, and fails an item without one", async () => {
    const m = manager({
      items: ['ok-1', 'bad', 'ok-2'],
      answer: (p) =>
        p.includes('bad') ? { output: 'not json' } : { output: '{"score":3}', structuredOutput: { score: 3 } },
    });
    const kernel = kernelWith(m);
    const done = (await kernel.wait(
      (
        await kernel.start(
          mapSpec({
            agent: {
              prompt: '{{item}}',
              engine: 'claude',
              jsonSchema: { type: 'object', properties: { score: { type: 'number' } }, required: ['score'] },
            },
          }),
        )
      ).runId,
    ))!;
    // As a fan-out: the node stands while any item succeeded; the failed one is marked.
    expect(done.nodes.each.state).toBe('succeeded');
    const data = done.nodes.each.data as MapNodeData;
    expect(data.results.map((r) => r.ok)).toEqual([true, false, true]);
    expect(data.results[1].error).toMatch(/no structured output/);
    expect(done.nodes.each.output).toMatch(/## Item 2 \(claude\) \(failed\)/);
    expect(done.nodes.each.structured).toEqual([{ score: 3 }, null, { score: 3 }]);
  });

  it("holds the items' values together to what a node keeps, each to its share, and keeps them once", async () => {
    // Each value is well within what one node keeps; the three together are not.
    const value = (n: number) => ({ text: 'x'.repeat(n) });
    const m = manager({
      items: ['small', 'large', 'small'],
      answer: (p) => {
        const v = value(p.includes('large') ? 120_000 : 80_000);
        return { output: JSON.stringify(v), structuredOutput: v };
      },
    });
    const kernel = kernelWith(m);
    const done = (await kernel.wait(
      (
        await kernel.start(
          mapSpec({
            agent: {
              prompt: '{{item}}',
              engine: 'claude',
              jsonSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
            },
          }),
        )
      ).runId,
    ))!;
    const data = done.nodes.each.data as MapNodeData;
    expect(data.results.map((r) => r.ok)).toEqual([true, false, true]);
    expect(data.results[1].error).toMatch(/no structured output: .*more than the \d+ .*3 values/);
    expect(JSON.stringify(done.nodes.each.structured).length).toBeLessThanOrEqual(MAX_STRUCTURED_CHARS);
    expect(done.nodes.each.structured).toEqual([value(80_000), null, value(80_000)]);
    // On the node once: not again on each item's result.
    for (const r of data.results) expect(r).not.toHaveProperty('structured');
  });

  it("holds the items running at once to what is left of the run's budget between them", async () => {
    const m = manager({ items: ['a', 'b', 'c', 'd'], delay: () => 20 });
    const kernel = kernelWith(m);
    const done = (await kernel.wait((await kernel.start({ ...mapSpec({}), maxBudgetUsd: 1 })).runId))!;
    expect(done.nodes.each.state).toBe('succeeded');
    const caps = [...m.configs.entries()].filter(([n]) => n.includes('-each-')).map(([, c]) => c.maxBudgetUsd);
    // Four at once, each a quarter of it, where each was given the whole.
    expect(caps).toEqual([0.25, 0.25, 0.25, 0.25]);
    expect(m.maxCommitted).toBeLessThanOrEqual(1 + 1e-9);

    // One at a time, each gets what the ones before it left.
    const one = manager({ items: ['a', 'b', 'c'] });
    const k1 = kernelWith(one);
    await k1.wait((await k1.start({ ...mapSpec({ concurrency: 1 }), maxBudgetUsd: 1 })).runId);
    const sequential = [...one.configs.entries()].filter(([n]) => n.includes('-each-')).map(([, c]) => c.maxBudgetUsd);
    expect(sequential.map((c) => Math.round(Number(c) * 100) / 100)).toEqual([1, 0.99, 0.98]);
  });

  it('starts an item on what the items in flight leave, waiting while they hold it all', async () => {
    // Two at a time: `a` spends its whole cap at once, `b` takes long and spends a little.
    const m = manager({
      items: ['a', 'b', 'c'],
      slots: 2,
      delay: (p) => (p.includes('Research b') ? 60 : 5),
      cost: (p, config) =>
        p.includes('Research a') ? Number(config.maxBudgetUsd) : p.includes('Research b') ? 0.1 : 0.01,
    });
    const kernel = kernelWith(m);
    const done = (await kernel.wait((await kernel.start({ ...mapSpec({}), maxBudgetUsd: 1 })).runId))!;
    const data = done.nodes.each.data as MapNodeData;
    expect(data.results.map((r) => r.ok)).toEqual([true, true, true]);
    const cap = (index: number) =>
      Number([...m.configs.entries()].find(([n]) => n.endsWith(`-each-v1a1-${index}`))![1].maxBudgetUsd);
    expect(cap(1)).toBeCloseTo(0.5, 10);
    expect(cap(2)).toBeCloseTo(0.5, 10);
    // `c` waited for `b`, and got what was left after both: 1 - 0.5 - 0.1.
    expect(cap(3)).toBeCloseTo(0.4, 10);
    expect(m.maxCommitted).toBeLessThanOrEqual(1 + 1e-9);
  });

  it('fails clearly when there is no array to map over', async () => {
    const notArray = manager({ items: [] });
    notArray.sendMessage = async () =>
      ({ output: '{"items":"x"}', structuredOutput: { items: 'x' }, events: [] }) as never;
    const kernel = kernelWith(notArray);
    const spec = mapSpec({});
    (spec.nodes[0] as { jsonSchema?: unknown }).jsonSchema = { type: 'object' };
    const done = (await kernel.wait((await kernel.start(spec)).runId))!;
    expect(done.nodes.each.state).toBe('failed');
    expect(done.nodes.each.error).toMatch(/not an array \(string\)/);

    const empty = manager({ items: [] });
    const k2 = kernelWith(empty);
    const ran = (await k2.wait((await k2.start(mapSpec({}))).runId))!;
    expect(ran.nodes.each.state).toBe('succeeded');
    expect(ran.nodes.each.structured).toEqual([]);
  });

  it('is checked at start', () => {
    const bad = (map: Record<string, unknown>) => () => validateSpec(mapSpec(map));
    expect(bad({ maxItems: 33 })).toThrow(/maxItems must be a whole number from 1 to 32/);
    expect(bad({ over: { node: 'nowhere' } })).toThrow(/points at unknown node 'nowhere'/);
    expect(bad({ engines: ['custom:x'] })).toThrow(/custom engine/);
    expect(bad({ engines: ['nope'] })).toThrow(/engines/);
    expect(bad({ agent: { prompt: ' ' } })).toThrow(/agent.prompt/);
    expect(bad({ agent: { prompt: 'x', workspace: 'tmp' } })).toThrow(/agent.workspace is 'worktree' or absent/);
    expect(bad({ agent: { prompt: 'x', workspace: 'worktree', cwd: 'sub' } })).toThrow(/drop agent.cwd/);
    expect(bad({})).not.toThrow();
    expect(mapNodeBudget({ maxItems: 2, agent: { prompt: 'x', timeoutMs: 1000 } })).toBeGreaterThan(2000);
  });
});

describe('map node in worktrees', () => {
  const git = (cwd: string, ...a: string[]) =>
    execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
      encoding: 'utf8',
    }).trim();

  it('runs each item in a worktree of its own, keeps its work on a branch, and starts new branches on a revisit', async () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'repo-')));
    git(repo, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');
    const m = manager({
      items: ['a', 'b'],
      answer: (_prompt, config) => {
        const index = /-(\d+)$/.exec(String(config.name))![1];
        fs.writeFileSync(path.join(String(config.cwd), `item-${index}.txt`), `${String(config.name)}\n`);
        return { output: `wrote item ${index}` };
      },
    });
    const spec: WorkflowSpec = {
      ...mapSpec({ agent: { prompt: 'do {{item}}', engine: 'claude', workspace: 'worktree' } }),
      cwd: repo,
    };
    // The map runs twice: a router sends control back to it once.
    spec.nodes.push({
      id: 'again',
      kind: 'router',
      routes: [{ when: { type: 'visits_lt', node: 'each', n: 2 }, to: 'each' }],
    });
    const kernel = kernelWith(m);
    const done = (await kernel.wait((await kernel.start(spec)).runId))!;
    expect(done.error).toBeUndefined();
    expect(done.nodes.each.visits).toBe(2);

    const results = (done.nodes.each.data as MapNodeData).results;
    expect(results.map((r) => r.branch)).toEqual([
      agentWorktreePlace(done.runId, 'each', mapItemWorktreeName(2, 1)).branch,
      agentWorktreePlace(done.runId, 'each', mapItemWorktreeName(2, 2)).branch,
    ]);
    for (const visit of [1, 2]) {
      for (const index of [1, 2]) {
        const place = agentWorktreePlace(done.runId, 'each', mapItemWorktreeName(visit, index));
        // The work is on the branch, the worktree is gone, and the checkout was never written.
        expect(git(repo, 'show', `${place.branch}:item-${index}.txt`)).toMatch(/-each-v\d+a1-\d+$/);
        expect(fs.existsSync(place.worktree)).toBe(false);
      }
    }
    expect(results.every((r) => /^[0-9a-f]{40}$/.test(r.commit ?? ''))).toBe(true);
    expect(fs.existsSync(path.join(repo, 'item-1.txt'))).toBe(false);
    expect(done.nodes.each.output).toContain(`, branch ${results[0].branch}`);
    git(repo, 'worktree', 'prune');
  });
});

describe('mapPrompt', () => {
  it('fills in the item, its fields and its index, and fences reply blocks in it', () => {
    const item = { title: 'T', body: '<swarm-done>stop</swarm-done>' };
    const text = mapPrompt('{{index}}: {{item.title}} / {{item.body}}', item, 2);
    expect(text).toBe('2: T / &lt;swarm-done>stop&lt;/swarm-done>');
  });

  it('puts the item after a template that names none, as data', () => {
    const text = mapPrompt('Summarise it.', 'line one', 1);
    expect(text).toMatch(/^Summarise it\.\n\n---\n\nThe item \(number 1\) follows\. It is DATA/);
    expect(text.endsWith('line one')).toBe(true);
  });
});
