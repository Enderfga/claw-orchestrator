/**
 * The mode templates on the kernel, where what an agent is handed and what the
 * runtime checks decide whether the mode did its work:
 *
 *  - teamwork's integrator gets every branch, whole, and the run fails rather
 *    than complete with one unmerged; what the integrator and the tester leave
 *    is committed, so a fix round's items start from it;
 *  - a judge, a synthesizer and a report get each answer of a fan-out or map
 *    with an excerpt of its own, not the first ones of one cut text;
 *  - best-of-n's judges share what is left of the run's budget, and do not run
 *    on a spent one; a goal's judges share it too;
 *  - review's refuters never run on the batch's own engine while there is
 *    another; a map item on a bare engine runs that engine's default model.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunKernel } from '../../kernel/engine.js';
import { registerDefaultExecutors } from '../../kernel/nodes/index.js';
import {
  bestOfNWorkflow,
  reviewWorkflow,
  teamworkWorkflow,
  type ModeTemplateInput,
} from '../../kernel/templates/index.js';
import { commitTreeChanges, snapshotTree } from '../../kernel/candidates.js';
import { runJudge } from '../../kernel/judges.js';
import type { CandidateSelection } from '../../kernel/nodes/verifier.js';
import type { MapNodeData } from '../../kernel/nodes/map.js';
import type { MapNode, RunRecord, WorkflowSpec } from '../../kernel/types.js';

let tmp: string;
const savedWfDir = process.env.CLAWO_WF_DIR;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-mode-runs-')));
  process.env.CLAWO_WF_DIR = path.join(tmp, '.wf');
});
afterEach(() => {
  if (savedWfDir === undefined) delete process.env.CLAWO_WF_DIR;
  else process.env.CLAWO_WF_DIR = savedWfDir;
  try {
    execFileSync('git', ['-C', tmp, 'worktree', 'prune'], { stdio: 'ignore' });
  } catch {
    // Not a repository.
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const input = (over: Partial<ModeTemplateInput> = {}): ModeTemplateInput => ({
  task: 'make the parser handle empty input',
  cwd: tmp,
  engines: ['claude', 'codex'],
  n: 3,
  rounds: 1,
  judges: 2,
  worktree: false,
  readOnly: false,
  timeoutMinutes: 45,
  ...over,
});

const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
    encoding: 'utf8',
  }).trim();

function initRepo(dir: string): void {
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.wf/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
}

interface Turn {
  role: string;
  item?: number;
  session: string;
  prompt: string;
  config: Record<string, unknown>;
}

/** The role a session name stands for: a node id, a map item, a fan-out agent or a verifier's judge. */
function roleOf(session: string): { role: string; item?: number } {
  // Without the run id: one whose random part is all letters (`dabcde`) read as part of the node's name.
  const name = session.replace(/^wf-[0-9a-z]+-[0-9a-f]{6}(?=-)/, '');
  const judge = /-(judge-\d+)$/.exec(name);
  if (judge && /-select-v\d+a\d+-judge-\d+$/.test(name)) return { role: `select.${judge[1]}` };
  const item = /-([a-z]+(?:-\d+)?)-v\d+a\d+-(\d+)$/.exec(name);
  if (item) return { role: item[1], item: Number(item[2]) };
  const step = /-([a-z]+(?:-[a-z0-9]+)?)-v\d+a\d+$/.exec(name);
  if (step) return { role: step[1] };
  const kept = /-((?:improve|integrate)(?:-\d+)?)(?:-a\d+)?$/.exec(name);
  if (kept) return { role: kept[1] };
  const agent = /-((?:candidate-\d+)|correctness|security|performance|tests|maintainability)$/.exec(name);
  if (agent) return { role: agent[1] };
  return { role: name };
}

type Answer = { output: string; structuredOutput?: unknown; error?: string; costUsd?: number };

/** A manager whose agents answer by role; it records every turn, and what each session spent. */
function fakeManager(answer: (t: Turn, visit: number) => Answer | Promise<Answer>) {
  const configs = new Map<string, Record<string, unknown>>();
  const spent = new Map<string, number>();
  const turns: Turn[] = [];
  const visits = new Map<string, number>();
  return {
    turns,
    configs,
    of: (role: string) => turns.filter((t) => t.role === role),
    async startSession(config: Record<string, unknown>) {
      configs.set(String(config.name), config);
      return { name: config.name } as never;
    },
    async sendMessage(name: string, prompt: string) {
      const { role, item } = roleOf(name);
      const turn: Turn = { role, ...(item ? { item } : {}), session: name, prompt, config: configs.get(name) ?? {} };
      turns.push(turn);
      const key = item ? `${role}#${item}` : role;
      const visit = (visits.get(key) ?? 0) + 1;
      visits.set(key, visit);
      const a = await answer(turn, visit);
      spent.set(name, (spent.get(name) ?? 0) + (a.costUsd ?? 0));
      return { ...a, events: [], ...(a.costUsd ? { usage: { costUsd: a.costUsd } } : {}) } as never;
    },
    async stopSession() {},
    getStatus(name: string) {
      return { stats: { turns: 1, turnsSucceeded: 1, costUsd: spent.get(name) ?? 0 } } as never;
    },
    freeSessionSlots: () => 8,
  };
}

const json = (value: unknown): Answer => ({ output: JSON.stringify(value), structuredOutput: value });

async function run(spec: WorkflowSpec, manager: unknown): Promise<RunRecord> {
  const kernel = registerDefaultExecutors(new RunKernel({ manager: manager as never, nodeTimeoutMs: 60_000 }));
  const started = await kernel.start(spec);
  return (await kernel.wait(started.runId))!;
}

/** The branch names a prompt mentions. */
const branchesIn = (prompt: string) => [...new Set(prompt.match(/clawo\/fanout-[^\s,):]+/g) ?? [])];

// ─── teamwork ───────────────────────────────────────────────────────────────

describe('teamwork: the integrator and its branches', () => {
  const plan = (n: number) =>
    json({
      summary: `${n} parts`,
      items: Array.from({ length: n }, (_, i) => ({ title: `part ${i + 1}`, description: `do part ${i + 1}` })),
    });

  it('names every branch to the integrator, however long the reports, and every one is merged', async () => {
    initRepo(tmp);
    const spec = teamworkWorkflow(input());
    const merged: string[] = [];
    const m = fakeManager((t) => {
      switch (t.role) {
        case 'plan':
          return plan(6);
        case 'implement':
          fs.writeFileSync(path.join(String(t.config.cwd), `part-${t.item}.txt`), `${t.item}\n`);
          // A long report: six of them overran the integrator's one excerpt of the map's output.
          return { output: `item ${t.item}: ${'what I changed and how I checked it. '.repeat(70)}` };
        case 'integrate':
          for (const b of branchesIn(t.prompt)) {
            if (merged.includes(b)) continue;
            git(String(t.config.cwd), 'merge', '--no-ff', '--no-edit', '-q', b);
            merged.push(b);
          }
          return { output: `merged ${merged.length}` };
        case 'test':
          return json({ passed: true, checks: [] });
        case 'audit':
          return json({ verdict: 'victory', findings: [], summary: 'done' });
        default:
          return { output: 'FINAL' };
      }
    });
    const done = await run(spec, m);
    expect(done.error).toBeUndefined();
    expect(done.state).toBe('completed');
    const results = (done.nodes.implement.data as MapNodeData).results;
    expect(results).toHaveLength(6);
    expect(branchesIn(m.of('integrate')[0].prompt)).toEqual(expect.arrayContaining(results.map((r) => r.branch!)));
    expect(merged).toHaveLength(6);
    for (let i = 1; i <= 6; i++) expect(fs.existsSync(path.join(tmp, `part-${i}.txt`)), `part ${i}`).toBe(true);
  });

  it('fails the run, after one more attempt, when a branch is left unmerged', async () => {
    initRepo(tmp);
    const spec = teamworkWorkflow(input());
    const m = fakeManager((t) => {
      switch (t.role) {
        case 'plan':
          return plan(2);
        case 'implement':
          fs.writeFileSync(path.join(String(t.config.cwd), `part-${t.item}.txt`), `${t.item}\n`);
          return { output: `item ${t.item} done` };
        case 'integrate': {
          // Merges the first branch only, and says it merged everything.
          const [first] = branchesIn(t.prompt);
          if (!git(String(t.config.cwd), 'branch', '--merged').includes(first.replace(/^.*\//, ''))) {
            git(String(t.config.cwd), 'merge', '--no-ff', '--no-edit', '-q', first);
          }
          return { output: 'merged every branch' };
        }
        default:
          return json({ passed: true, checks: [] });
      }
    });
    const done = await run(spec, m);
    expect(done.state).toBe('failed');
    expect(done.nodes.integrate.state).toBe('failed');
    expect(done.nodes.integrate.error).toMatch(
      /not merged into .*: clawo\/fanout-.*implement-item-2 \(implement item 2\)/,
    );
    expect(m.of('integrate')).toHaveLength(2);
    // The second attempt is told which are merged already.
    expect(m.of('integrate')[1].prompt).toMatch(/implement-item-1 \(implement item 1\): merged already/);
    expect(m.of('audit')).toHaveLength(0);
  });

  it("commits what the integrator and the tester leave, so the fix round's items start from it", async () => {
    initRepo(tmp);
    // The user's own uncommitted work stays theirs.
    fs.writeFileSync(path.join(tmp, 'mine.txt'), 'the user is still writing this\n');
    const spec = teamworkWorkflow(input());
    const m = fakeManager((t, visit) => {
      const cwd = String(t.config.cwd);
      switch (t.role) {
        case 'plan':
          return plan(1);
        case 'implement':
        case 'fix':
          // The fix item sees what the integrator and the tester left.
          if (t.role === 'fix') {
            expect(fs.existsSync(path.join(cwd, 'glue.txt')), 'integrator fix').toBe(true);
            expect(fs.existsSync(path.join(cwd, 'parse.test.txt')), 'tester test').toBe(true);
            expect(fs.existsSync(path.join(cwd, 'mine.txt')), "the user's file").toBe(false);
          }
          fs.writeFileSync(path.join(cwd, `${t.role}.txt`), `${t.role}\n`);
          return { output: `${t.role} done` };
        case 'integrate':
          for (const b of branchesIn(t.prompt)) {
            try {
              git(cwd, 'merge-base', '--is-ancestor', b, 'HEAD');
            } catch {
              // Not merged yet.
              git(cwd, 'merge', '--no-ff', '--no-edit', '-q', b);
            }
          }
          // A fix after the merges, left uncommitted.
          if (visit === 1) fs.writeFileSync(path.join(cwd, 'glue.txt'), 'glue\n');
          return { output: 'merged' };
        case 'test':
          if (visit === 1) fs.writeFileSync(path.join(cwd, 'parse.test.txt'), 'test\n');
          return json({ passed: true, checks: [] });
        case 'audit':
          return visit === 1
            ? json({ verdict: 'continue', findings: [{ title: 'docs', detail: 'document it' }], summary: 'gap' })
            : json({ verdict: 'victory', findings: [], summary: 'done' });
        default:
          return { output: 'FINAL' };
      }
    });
    const done = await run(spec, m);
    expect(done.error).toBeUndefined();
    expect(done.state).toBe('completed');
    expect(m.of('fix')).toHaveLength(1);
    // Committed on the branch: the files are in HEAD; the user's file is still uncommitted.
    const tracked = git(tmp, 'ls-files');
    for (const f of ['glue.txt', 'parse.test.txt', 'implement.txt', 'fix.txt']) expect(tracked).toContain(f);
    expect(tracked).not.toContain('mine.txt');
    expect(git(tmp, 'status', '--porcelain')).toContain('?? mine.txt');
  });
});

describe('teamwork with a contract', () => {
  it("commits the verifier's repairs, so the fix round's items start from them", async () => {
    initRepo(tmp);
    const spec = teamworkWorkflow(
      input({ contract: { checks: [{ type: 'file', path: 'fixed.txt' }], fixOnFailureRounds: 1 } as never }),
    );
    expect(spec.nodes.find((n) => n.id === 'test')).toMatchObject({ kind: 'verifier', commitFixes: true });
    const m = fakeManager((t, visit) => {
      const cwd = String(t.config.cwd);
      // The verifier's fixer: it makes the check pass.
      if (/-test-v\d+a\d+-fix-\d+$/.test(t.session)) {
        fs.writeFileSync(path.join(cwd, 'fixed.txt'), 'repaired\n');
        return { output: 'fixed' };
      }
      switch (t.role) {
        case 'plan':
          return json({ summary: '1 part', items: [{ title: 'part 1', description: 'do part 1' }] });
        case 'implement':
        case 'fix':
          if (t.role === 'fix') expect(fs.existsSync(path.join(cwd, 'fixed.txt')), "the fixer's repair").toBe(true);
          fs.writeFileSync(path.join(cwd, `${t.role}.txt`), `${t.role}\n`);
          return { output: `${t.role} done` };
        case 'integrate':
          for (const b of branchesIn(t.prompt)) {
            try {
              git(cwd, 'merge-base', '--is-ancestor', b, 'HEAD');
            } catch {
              git(cwd, 'merge', '--no-ff', '--no-edit', '-q', b);
            }
          }
          return { output: 'merged' };
        case 'audit':
          return visit === 1
            ? json({ verdict: 'continue', findings: [{ title: 'docs', detail: 'document it' }], summary: 'gap' })
            : json({ verdict: 'victory', findings: [], summary: 'done' });
        default:
          return { output: 'FINAL' };
      }
    });
    const done = await run(spec, m);
    expect(done.error).toBeUndefined();
    expect(done.state).toBe('completed');
    expect(m.of('fix')).toHaveLength(1);
    expect(git(tmp, 'ls-files')).toContain('fixed.txt');
  });
});

describe('commitTreeChanges', () => {
  it('commits what changed since the snapshot and leaves what was uncommitted before, as it was', async () => {
    initRepo(tmp);
    fs.writeFileSync(path.join(tmp, 'README.md'), 'the user edits this\n');
    fs.writeFileSync(path.join(tmp, 'notes.txt'), 'untracked notes\n');
    const before = (await snapshotTree(tmp))!;
    expect(before.files.size).toBe(2);
    fs.writeFileSync(path.join(tmp, 'new.txt'), 'the turn wrote this\n');
    fs.writeFileSync(path.join(tmp, 'notes.txt'), 'the turn changed the notes\n');
    const saved = await commitTreeChanges(before, 'turn');
    expect(saved.error).toBeUndefined();
    expect(saved.files?.sort()).toEqual(['new.txt', 'notes.txt']);
    expect(git(tmp, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort()).toEqual(['new.txt', 'notes.txt']);
    expect(git(tmp, 'status', '--porcelain')).toBe('M README.md');
    expect(await commitTreeChanges((await snapshotTree(tmp))!, 'nothing')).toEqual({});
  });
});

// ─── inputs: each answer with an excerpt of its own ─────────────────────────

describe('a judge and a report get every answer', () => {
  it("best-of-n read-only: each judge sees each candidate's answer, not the first ones of one cut text", async () => {
    const spec = bestOfNWorkflow(input({ readOnly: true, n: 6, judges: 1, engines: ['claude'] }));
    const answerOf = (role: string) => `${role} START ${'evidence and reasoning. '.repeat(200)} ${role} END`;
    const m = fakeManager((t) => {
      if (/^candidate-\d$/.test(t.role)) return json({ summary: t.role, answer: answerOf(t.role) });
      if (t.role === 'judge-1') return json({ winner: 'candidate-6', reason: 'the last is best' });
      return json({ winner: 'candidate-6', reason: 'votes', answer: 'A6' });
    });
    const done = await run(spec, m);
    expect(done.state).toBe('completed');
    const prompt = m.of('judge-1')[0].prompt;
    // Every answer reaches the judge whole: six of them overran the one excerpt of the fan-out's output.
    for (let i = 1; i <= 6; i++) expect(prompt, `candidate ${i}`).toContain(`candidate-${i} END`);
    for (let i = 1; i <= 6; i++) expect(prompt).toContain(`#### candidate-${i}`);
  });

  it("a map item's whole reply, past the record's preview, reaches the reader", async () => {
    const m = fakeManager((t) => {
      if (t.role === 'plan') return json(['a', 'b', 'c']);
      if (t.role === 'research') return { output: `finding ${t.item}: ${'x'.repeat(6_000)} TAIL-${t.item}` };
      return { output: 'report' };
    });
    const done = await run(
      {
        name: 'r',
        cwd: tmp,
        nodes: [
          {
            id: 'plan',
            kind: 'agent',
            prompt: 'plan',
            jsonSchema: { type: 'array', items: { type: 'string' } },
          },
          { id: 'research', kind: 'map', over: { node: 'plan' }, agent: { prompt: 'research {{item}}' } },
          { id: 'draft', kind: 'agent', prompt: 'write it up', inputs: ['research'] },
        ],
      },
      m,
    );
    expect(done.state).toBe('completed');
    const prompt = m.of('draft')[0].prompt;
    for (let i = 1; i <= 3; i++) {
      expect(prompt).toContain(`#### Item ${i} (claude)`);
      expect(prompt).toContain(`TAIL-${i}`);
    }
  });
});

// ─── Budgets ────────────────────────────────────────────────────────────────

describe("best-of-n's judges and the run's budget", () => {
  const candidatesThat = (cost: number) =>
    fakeManager((t) => {
      if (/^candidate-\d$/.test(t.role)) {
        fs.writeFileSync(path.join(String(t.config.cwd), 'answer.txt'), `${t.role}\n`);
        return { output: `${t.role} wrote it`, costUsd: cost };
      }
      if (t.role.startsWith('select.judge')) return json({ winner: 'candidate-2', reason: 'better' });
      throw new Error(`unexpected session ${t.session}`);
    });

  it('each judge gets an even share of what is left', async () => {
    initRepo(tmp);
    const m = candidatesThat(1);
    const done = await run(bestOfNWorkflow(input({ n: 2, judges: 2, maxBudgetUsd: 10 })), m);
    expect(done.state).toBe('completed');
    const judges = [...m.configs.values()].filter((c) => /-judge-\d+$/.test(String(c.name)));
    expect(judges).toHaveLength(2);
    // 10 - 2 spent by the candidates, shared by two judges.
    for (const j of judges) expect(j.maxBudgetUsd).toBeCloseTo(4);
  });

  it('no judge runs once the budget is spent: a cap of 0 would cap nothing', async () => {
    initRepo(tmp);
    const m = candidatesThat(1);
    const done = await run(bestOfNWorkflow(input({ n: 2, judges: 2, maxBudgetUsd: 2 })), m);
    expect([...m.configs.keys()].some((n) => /-judge-\d+$/.test(n))).toBe(false);
    const selection = (done.nodes.select.data as { selection: CandidateSelection }).selection;
    expect(selection.decidedBy).toBe('order');
    expect(selection.reason).toMatch(/the judges were not asked: the run's budget is spent/);
  });

  it('runJudge starts no session on a spent budget', async () => {
    const started: string[] = [];
    const answer = await runJudge({
      manager: {
        async startSession(c: Record<string, unknown>) {
          started.push(String(c.name));
          return { name: c.name } as never;
        },
        async sendMessage() {
          return { output: '{}', events: [] } as never;
        },
        async stopSession() {},
      } as never,
      sessionName: 'j',
      cwd: tmp,
      target: { engine: 'claude' },
      prompt: 'judge',
      schema: { type: 'object' },
      runId: 'r',
      budgetUsd: 0,
    });
    expect(answer.error).toMatch(/budget is spent/);
    expect(started).toHaveLength(0);
  });
});

// ─── Engines ────────────────────────────────────────────────────────────────

describe('engines in turn', () => {
  it("review: no refuter runs on its batch's own engine, however many refuters there are", () => {
    const spec = reviewWorkflow(input({ n: 4, judges: 3, engines: ['claude', 'codex'] }));
    const reviewers = (spec.nodes.find((n) => n.id === 'review') as { agents: Array<{ engine: string }> }).agents;
    for (const id of ['refute-1', 'refute-2', 'refute-3']) {
      const map = spec.nodes.find((n) => n.id === id) as MapNode;
      reviewers.forEach((r, i) => {
        expect(map.engines![i % map.engines!.length], `${id} batch ${i + 1}`).not.toBe(r.engine);
      });
    }
    // Three engines, three refuters: the other two, in turn.
    const three = reviewWorkflow(input({ n: 3, judges: 3, engines: ['claude', 'codex', 'agy'] }));
    const engines = (id: string) => (three.nodes.find((n) => n.id === id) as MapNode).engines;
    expect(engines('refute-1')).toEqual(['codex', 'agy', 'claude']);
    expect(engines('refute-2')).toEqual(['agy', 'claude', 'codex']);
    expect(engines('refute-3')).toEqual(['codex', 'agy', 'claude']);
  });

  it("a map item on a bare engine runs that engine's default model, not another entry's", async () => {
    initRepo(tmp);
    const spec = teamworkWorkflow(input({ engines: ['claude', 'claude:opus'] }));
    const implement = spec.nodes.find((n) => n.id === 'implement') as MapNode;
    expect(implement.agent.model).toBeUndefined();
    const m = fakeManager((t) => {
      if (t.role === 'plan') {
        return json({
          summary: 's',
          items: [
            { title: 'a', description: 'a' },
            { title: 'b', description: 'b' },
          ],
        });
      }
      if (t.role === 'integrate') {
        for (const b of branchesIn(t.prompt)) git(String(t.config.cwd), 'merge', '--no-ff', '--no-edit', '-q', b);
        return { output: 'merged' };
      }
      if (t.role === 'test') return json({ passed: true, checks: [] });
      if (t.role === 'audit') return json({ verdict: 'victory', findings: [], summary: 'done' });
      return { output: `${t.role} done` };
    });
    await run(spec, m);
    const items = m.of('implement').sort((a, b) => a.item! - b.item!);
    expect(items.map((t) => t.config.model)).toEqual(['opus', undefined]);
  });
});
