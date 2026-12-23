/**
 * clawo's mode templates (`kernel/templates/modes.ts`): boost, teamwork,
 * best-of-n, deep-research and review.
 *
 * Each builder is read the way the kernel reads it (validated, prepared, its
 * final node last), for writing and read-only input; the roles take the
 * engines in turn; `n`, `rounds` and `judges` shape the spec; and every
 * template runs end to end on the kernel with a fake manager whose agents
 * answer by role, in a real git repository where the agents write.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IMPLICIT_VERIFIER_ID, prepareSpec, RunKernel, validateSpec } from '../../kernel/engine.js';
import { registerDefaultExecutors } from '../../kernel/nodes/index.js';
import {
  bestOfNWorkflow,
  boostWorkflow,
  contractNote,
  deepResearchWorkflow,
  MODE_TEMPLATE_NAMES,
  MODE_TEMPLATES,
  modeEngineEntry,
  modeTemplateDefaults,
  modeTemplateVerb,
  REVIEW_LENSES,
  reviewWorkflow,
  TEMPLATE_NAMES,
  teamworkWorkflow,
  type ModeTemplateInput,
} from '../../kernel/templates/index.js';
import type { CandidateSelection } from '../../kernel/nodes/verifier.js';
import type { MapNodeData } from '../../kernel/nodes/map.js';
import type {
  AgentNode,
  FanoutNode,
  MapNode,
  NodeSpec,
  RouterNode,
  RunRecord,
  VerifierNode,
  WorkflowSpec,
} from '../../kernel/types.js';
import type { AcceptanceContract } from '../../verify/contract.js';

let tmp: string;
const savedWfDir = process.env.CLAWO_WF_DIR;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-mode-templates-')));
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
  engines: ['claude', 'codex', 'agy'],
  n: 3,
  rounds: 2,
  judges: 2,
  worktree: false,
  readOnly: false,
  timeoutMinutes: 45,
  ...over,
});

const contract: AcceptanceContract = {
  checks: [{ id: 'done', spec: { type: 'file', path: 'done.txt' }, required: true }],
};

const BUILDERS = {
  boost: boostWorkflow,
  teamwork: teamworkWorkflow,
  'best-of-n': bestOfNWorkflow,
  'deep-research': deepResearchWorkflow,
  review: reviewWorkflow,
} as const;

/** Every place in a spec an agent is started from, with its engine and permissions. */
function agentsOf(spec: WorkflowSpec): Array<{ where: string; engine?: string; obj: Record<string, unknown> }> {
  const out: Array<{ where: string; engine?: string; obj: Record<string, unknown> }> = [];
  for (const n of spec.nodes) {
    const o = n as unknown as Record<string, unknown>;
    if (n.kind === 'agent') out.push({ where: n.id, engine: n.engine, obj: o });
    if (n.kind === 'map') out.push({ where: `${n.id}.agent`, engine: n.agent.engine, obj: n.agent as never });
    if (n.kind === 'fanout') {
      for (const a of n.agents) out.push({ where: `${n.id}.${a.name}`, engine: a.engine, obj: a as never });
    }
    if (n.kind === 'verifier' && n.fixer)
      out.push({ where: `${n.id}.fixer`, engine: n.fixer.engine, obj: n.fixer as never });
  }
  return out;
}

const readOnlyAgent = (obj: Record<string, unknown>) =>
  obj.sandboxMode === 'read-only' && obj.permissionMode === 'plan';
const node = <T extends NodeSpec>(spec: WorkflowSpec, id: string) => spec.nodes.find((n) => n.id === id) as T;

// ─── The specs ──────────────────────────────────────────────────────────────

describe('mode templates: the specs', () => {
  it('registers the five templates by verb and by name, beside the other built-ins', () => {
    expect(Object.keys(MODE_TEMPLATES).sort()).toEqual(['best-of-n', 'boost', 'deep-research', 'review', 'teamwork']);
    expect(MODE_TEMPLATE_NAMES).toEqual([
      'mode-boost',
      'mode-teamwork',
      'mode-best-of-n',
      'mode-deep-research',
      'mode-review',
    ]);
    for (const name of MODE_TEMPLATE_NAMES) expect(TEMPLATE_NAMES).toContain(name);
    expect(modeTemplateVerb('mode-best-of-n')).toBe('best-of-n');
    expect(modeTemplateVerb('mode-goal')).toBeUndefined();
    expect(modeTemplateVerb('solve')).toBeUndefined();
  });

  for (const [verb, build] of Object.entries(BUILDERS)) {
    for (const readOnly of [false, true]) {
      for (const withContract of [false, true]) {
        it(`${verb}${readOnly ? ', read-only' : ''}${withContract ? ', with a contract' : ''}: a valid spec whose final node stays last`, () => {
          const spec = build(input({ readOnly, ...(withContract ? { contract } : {}) }));
          expect(spec.name).toBe(`mode-${verb}`);
          expect(() => validateSpec(prepareSpec(spec))).not.toThrow();
          // The kernel appends no verifier after the answer: a contract runs in the template's own.
          const prepared = prepareSpec(spec);
          expect(prepared.nodes.map((n) => n.id)).toEqual(spec.nodes.map((n) => n.id));
          expect(prepared.nodes.some((n) => n.id === IMPLICIT_VERIFIER_ID)).toBe(false);
          const last = spec.nodes[spec.nodes.length - 1];
          expect(['agent', 'verifier']).toContain(last.kind);
          if (withContract) {
            const runVerifiers = spec.nodes.filter((n) => n.kind === 'verifier' && n.contract === 'run');
            expect(runVerifiers.length).toBe(1);
          }
        });
      }
    }
  }

  it('read-only: every agent only reads, nothing runs in a worktree, and a contract makes no fix round', () => {
    for (const build of Object.values(BUILDERS)) {
      const spec = build(input({ readOnly: true, worktree: true, contract: { ...contract, fixOnFailureRounds: 2 } }));
      expect(spec.isolation).toBeUndefined();
      for (const a of agentsOf(spec)) {
        expect(readOnlyAgent(a.obj), `${spec.name} ${a.where}`).toBe(true);
        expect(a.obj.workspace, `${spec.name} ${a.where}`).toBeUndefined();
      }
      expect(spec.contract?.fixOnFailureRounds).toBe(0);
    }
  });

  it('keeps a role that only reads off an engine that cannot be held to reading in the directory', () => {
    // grok's read-only sandbox cannot hold a project under the temp directory, where this test's is.
    const engines = ['grok', 'claude'];
    const review = reviewWorkflow(input({ engines }));
    for (const a of agentsOf(review)) expect((a.obj as { engine?: string }).engine, a.where).not.toBe('grok');
    const boost = boostWorkflow(input({ engines }));
    expect(node<AgentNode>(boost, 'implement')).toMatchObject({ engine: 'grok' });
    expect(node<AgentNode>(boost, 'check')).toMatchObject({ engine: 'claude' });
    expect(node<AgentNode>(boost, 'report')).toMatchObject({ engine: 'claude' });
    // Elsewhere grok reads as any engine does.
    const outside = reviewWorkflow(input({ engines, cwd: '/opt/clawo-project' }));
    expect(agentsOf(outside).some((a) => (a.obj as { engine?: string }).engine === 'grok')).toBe(true);
    // With no engine that can read here, the role stays where it was put, and its start says why.
    expect(node<AgentNode>(boostWorkflow(input({ engines: ['grok'] })), 'check')).toMatchObject({ engine: 'grok' });
  });

  it("tells a writing run's agents what the contract checks and that the tests are not theirs to change", () => {
    const checked: AcceptanceContract = {
      checks: [{ id: 'tests', spec: { type: 'command', cmd: 'npm', args: ['test'] }, required: true }],
      protectPaths: ['eval/judge.mjs'],
    };
    const prompt = (node<AgentNode>(boostWorkflow(input({ contract: checked })), 'implement') as AgentNode).prompt;
    expect(prompt).toContain('- `npm test`');
    expect(prompt).toContain('protected, and so are eval/judge.mjs: a run that changes or deletes one is refuted');
    // No contract, or a run that only reads: nothing of the kind.
    expect((node<AgentNode>(boostWorkflow(input()), 'implement') as AgentNode).prompt).not.toContain(
      'acceptance checks',
    );
    const ro = deepResearchWorkflow(input({ readOnly: true, contract: checked }));
    for (const a of agentsOf(ro)) expect(JSON.stringify(a.obj)).not.toContain('are protected');
    // A contract that lets the tests change says only what else it protects.
    expect(contractNote({ ...checked, protectTests: false }, tmp)).toContain(
      'These may not be changed: eval/judge.mjs',
    );
  });

  it("names the files a contract's checks run by path among what may not change", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-note-'));
    try {
      fs.writeFileSync(path.join(dir, 'main.py'), 'print(1)\n');
      const c = { checks: [{ type: 'command', cmd: 'python3', args: ['main.py'] }] } as unknown as AcceptanceContract;
      const prompt = node<AgentNode>(boostWorkflow(input({ contract: c, cwd: dir })), 'implement').prompt;
      expect(prompt).toContain('protected, and so are main.py: a run');
      expect(contractNote({ ...c, protectTests: false }, dir)).not.toContain('may not be changed');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writing: boost, teamwork and best-of-n run in a worktree when asked; deep-research and review only read', () => {
    for (const build of [boostWorkflow, teamworkWorkflow, bestOfNWorkflow]) {
      expect(build(input({ worktree: true })).isolation).toBe('worktree');
      expect(build(input()).isolation).toBeUndefined();
    }
    for (const build of [deepResearchWorkflow, reviewWorkflow]) {
      const spec = build(input({ worktree: true }));
      expect(spec.isolation).toBeUndefined();
      for (const a of agentsOf(spec)) expect(readOnlyAgent(a.obj), `${spec.name} ${a.where}`).toBe(true);
    }
    // Checkers, judges and reporters only read in a writing mode too.
    const boost = boostWorkflow(input());
    expect(readOnlyAgent(node<AgentNode>(boost, 'implement') as never)).toBe(false);
    expect(readOnlyAgent(node<AgentNode>(boost, 'check') as never)).toBe(true);
    expect(readOnlyAgent(node<AgentNode>(boost, 'report') as never)).toBe(true);
    const team = teamworkWorkflow(input());
    for (const id of ['plan', 'audit', 'report']) expect(readOnlyAgent(node(team, id) as never), id).toBe(true);
    expect(node<MapNode>(team, 'implement').agent.workspace).toBe('worktree');
    expect(node<MapNode>(team, 'fix').agent.workspace).toBe('worktree');
  });

  it("applies the budget to the run and the mode's minutes to every node and turn", () => {
    for (const build of Object.values(BUILDERS)) {
      const spec = build(input({ maxBudgetUsd: 4, timeoutMinutes: 12 }));
      expect(spec.maxBudgetUsd).toBe(4);
      for (const n of spec.nodes) {
        if (n.kind === 'router') continue;
        expect(n.timeoutMs, `${spec.name} ${n.id}`).toBe(12 * 60_000);
        if (n.kind === 'map') expect(n.agent.timeoutMs).toBe(12 * 60_000);
        if (n.kind === 'fanout') expect(n.agentTimeoutMs).toBe(12 * 60_000);
      }
      expect(build(input({ maxBudgetUsd: 0 })).maxBudgetUsd).toBeUndefined();
      // Out of bounds, the minutes are held to 1-480; absent, the mode's default.
      const long = build(input({ timeoutMinutes: 10_000 }));
      expect(long.nodes.find((n) => n.kind === 'agent' || n.kind === 'fanout')?.timeoutMs).toBe(480 * 60_000);
    }
    const verb = 'boost';
    const spec = boostWorkflow(input({ timeoutMinutes: Number.NaN }));
    expect(spec.nodes[0].timeoutMs).toBe(modeTemplateDefaults(verb).timeoutMinutes * 60_000);
  });

  it('refuses a task without engines, a custom engine, an engine it cannot read, and an empty task', () => {
    expect(() => boostWorkflow(input({ engines: [] }))).toThrow(/needs at least one engine/);
    expect(() => reviewWorkflow(input({ engines: ['custom:mine'] }))).toThrow(/cannot name a custom engine/);
    expect(() => teamworkWorkflow(input({ engines: ['nope'] }))).toThrow(/mode teamwork: an engine must be one of/);
    expect(() => bestOfNWorkflow(input({ task: '  ' }))).toThrow(/needs a task/);
  });

  it('reads the engines as bindings: models, ACP presets and A2A agents', () => {
    const spec = boostWorkflow(
      input({ engines: ['claude:opus', 'acp:kimi-code', 'a2a:https://agent.example'], rounds: 1 }),
    );
    expect(node<AgentNode>(spec, 'implement')).toMatchObject({ engine: 'claude', model: 'opus' });
    expect(node<AgentNode>(spec, 'improve-1')).toMatchObject({ engine: 'acp', acpAgent: 'kimi-code' });
    expect(node<AgentNode>(spec, 'check')).toMatchObject({ engine: 'a2a', a2aAgent: 'https://agent.example' });
    expect(modeEngineEntry({ engine: 'codex', model: 'gpt-5.5' })).toBe('codex:gpt-5.5');
    expect(modeEngineEntry({ engine: 'acp', acpAgent: 'kimi-code' })).toBe('acp:kimi-code');
    expect(modeEngineEntry({})).toBe('claude');
  });

  it('names the other directories of the task to the agents', () => {
    const spec = deepResearchWorkflow(input({ addDir: ['/srv/docs', '/srv/data'] }));
    expect(node<AgentNode>(spec, 'plan').prompt).toContain(
      'Other directories that belong to the task: /srv/docs, /srv/data.',
    );
    expect(node<MapNode>(spec, 'research').agent.prompt).toContain('/srv/docs');
  });

  it("leaves a map's placeholders in the task as text, so the task cannot pull an item in", () => {
    const spec = teamworkWorkflow(input({ task: 'print {{item}} and {{ index }} literally' }));
    const prompt = node<MapNode>(spec, 'implement').agent.prompt;
    expect(prompt).toContain('print { {item} } and { { index } } literally');
    expect(prompt.match(/\{\{item\}\}/g)).toHaveLength(1);
  });
});

describe('boost spec', () => {
  it('runs an implementer, `rounds` improvers and a coordinator on the engines in turn, then a reporter', () => {
    const spec = boostWorkflow(input({ rounds: 3, engines: ['claude', 'codex'] }));
    expect(spec.nodes.map((n) => n.id)).toEqual([
      'implement',
      'improve-1',
      'improve-2',
      'improve-3',
      'check',
      'gate',
      'report',
    ]);
    expect(spec.nodes.filter((n) => n.kind === 'agent').map((n) => (n as AgentNode).engine)).toEqual([
      'claude',
      'codex',
      'claude',
      'codex',
      'claude',
      'codex',
    ]);
    expect(node<AgentNode>(spec, 'improve-3').continueConversation).toBe(true);
    expect(node<AgentNode>(spec, 'improve-2').continueConversation).toBeUndefined();
    expect(node<AgentNode>(spec, 'check').jsonSchema).toBeDefined();
  });

  it('loops back to the last improver while the check or the contract says no, and visits remain', () => {
    const gate = node<RouterNode>(boostWorkflow(input({ contract })), 'gate');
    expect(gate.routes.map((r) => r.to)).toEqual(['improve-2', 'improve-2']);
    expect(gate.routes[0].when).toEqual({
      type: 'and',
      all: [
        { type: 'node_failed', node: 'verify' },
        { type: 'visits_lt', node: 'improve-2', n: 3 },
      ],
    });
    expect(gate.routes[1].when).toMatchObject({
      all: [{ type: 'structured_eq', node: 'check', field: 'verdict', value: 'fail' }, { type: 'visits_lt' }],
    });
    // A tree that is only read stays as it was: the contract sends nothing back.
    const ro = node<RouterNode>(boostWorkflow(input({ contract, readOnly: true })), 'gate');
    expect(ro.routes).toHaveLength(1);
    expect(ro.routes[0].when).toMatchObject({ all: [{ type: 'structured_eq' }, { type: 'visits_lt' }] });
  });

  it('keeps the coordinator independent: the runtime checks and, when it only reads, the latest answer', () => {
    expect(node<AgentNode>(boostWorkflow(input({ contract })), 'check').inputs).toEqual(['verify']);
    expect(node<AgentNode>(boostWorkflow(input()), 'check').inputs).toBeUndefined();
    expect(node<AgentNode>(boostWorkflow(input({ readOnly: true })), 'check').inputs).toEqual(['improve-2']);
  });
});

describe('teamwork spec', () => {
  it('plans, implements per item in turn, integrates, tests, audits on another engine, and reports', () => {
    const spec = teamworkWorkflow(input({ engines: ['claude', 'codex'] }));
    expect(spec.nodes.map((n) => n.id)).toEqual([
      'plan',
      'implement',
      'fix',
      'integrate',
      'test',
      'test-gate',
      'audit',
      'audit-gate',
      'report',
    ]);
    const implement = node<MapNode>(spec, 'implement');
    expect(implement).toMatchObject({
      over: { node: 'plan', field: 'items' },
      engines: ['codex', 'claude'],
      next: 'integrate',
    });
    expect(node<MapNode>(spec, 'fix').over).toEqual({ node: 'audit', field: 'findings' });
    // The auditor is on an engine other than the integrator's.
    expect(node<AgentNode>(spec, 'integrate').engine).toBe('claude');
    expect(node<AgentNode>(spec, 'audit').engine).toBe('codex');
    expect(node<AgentNode>(spec, 'audit').inputs).toBeUndefined();
    expect(node<RouterNode>(spec, 'audit-gate').routes[0]).toEqual({
      when: {
        type: 'and',
        all: [
          { type: 'structured_eq', node: 'audit', field: 'verdict', value: 'continue' },
          { type: 'visits_lt', node: 'fix', n: 2 },
        ],
      },
      to: 'fix',
    });
  });

  it("gates on the contract's verifier when there is one, else on the self-assessed tester", () => {
    const withContract = teamworkWorkflow(input({ contract, rounds: 3 }));
    expect(node(withContract, 'test').kind).toBe('verifier');
    expect(node<RouterNode>(withContract, 'test-gate').routes[0].when).toMatchObject({
      all: [
        { type: 'node_failed', node: 'test' },
        { type: 'visits_lt', node: 'integrate', n: 8 },
      ],
    });
    expect(node<RouterNode>(withContract, 'audit-gate').routes[0].when).toMatchObject({
      all: [{ type: 'structured_eq' }, { type: 'visits_lt', node: 'fix', n: 3 }],
    });
    const tester = teamworkWorkflow(input());
    expect(node<AgentNode>(tester, 'test')).toMatchObject({ kind: 'agent', onFailure: 'continue' });
    expect(node<AgentNode>(tester, 'test').prompt).toMatch(/self-assessed/);
    expect(node<RouterNode>(tester, 'test-gate').routes[0].when).toMatchObject({
      all: [{ type: 'structured_eq', node: 'test', field: 'passed', value: false }, { type: 'visits_lt' }],
    });
    // A contract on a team that only reads checks a tree nobody changes: no test gate.
    expect(teamworkWorkflow(input({ contract, readOnly: true })).nodes.some((n) => n.id === 'test-gate')).toBe(false);
  });
});

describe('best-of-n spec', () => {
  it('writing: n candidates in worktrees, engines in turn, and a verifier with the judges that lands the winner', () => {
    const spec = bestOfNWorkflow(input({ n: 4, judges: 3, engines: ['claude', 'codex', 'agy'] }));
    expect(spec.nodes.map((n) => n.id)).toEqual(['candidates', 'select']);
    const fan = node<FanoutNode>(spec, 'candidates');
    expect(fan.agents.map((a) => [a.name, a.engine, a.workspace])).toEqual([
      ['candidate-1', 'claude', 'worktree'],
      ['candidate-2', 'codex', 'worktree'],
      ['candidate-3', 'agy', 'worktree'],
      ['candidate-4', 'claude', 'worktree'],
    ]);
    const select = node<VerifierNode>(spec, 'select');
    expect(select).toMatchObject({ contract: 'run', candidates: 'candidates', onFailure: 'fail' });
    expect(select.select?.judges?.map((j) => j.engine)).toEqual(['codex', 'agy', 'claude']);
  });

  it('read-only: structured answers, `judges` judges, and a final agent that names the winner', () => {
    const spec = bestOfNWorkflow(input({ readOnly: true, n: 2, judges: 3, engines: ['claude', 'codex'] }));
    expect(spec.nodes.map((n) => n.id)).toEqual(['candidates', 'judge-1', 'judge-2', 'judge-3', 'select']);
    expect(node<FanoutNode>(spec, 'candidates').agents.every((a) => a.jsonSchema)).toBe(true);
    const judge = node<AgentNode>(spec, 'judge-1');
    expect(judge.inputs).toEqual(['candidates']);
    expect((judge.jsonSchema as { properties: { winner: { enum: string[] } } }).properties.winner.enum).toEqual([
      'candidate-1',
      'candidate-2',
    ]);
    expect(node<AgentNode>(spec, 'select').inputs).toEqual(['candidates', 'judge-1', 'judge-2', 'judge-3']);
  });

  it('holds n to 2-8', () => {
    expect(node<FanoutNode>(bestOfNWorkflow(input({ n: 20 })), 'candidates').agents).toHaveLength(8);
    expect(node<FanoutNode>(bestOfNWorkflow(input({ n: 1 })), 'candidates').agents).toHaveLength(2);
  });
});

describe('deep-research spec', () => {
  it('plans 2-6 sub-questions, researches each in turn, drafts, has `judges` critics, and revises once', () => {
    const spec = deepResearchWorkflow(input({ n: 5, judges: 3, engines: ['claude', 'codex', 'agy'] }));
    expect(spec.nodes.map((n) => n.id)).toEqual([
      'plan',
      'research',
      'draft',
      'critic-1',
      'critic-2',
      'critic-3',
      'report',
    ]);
    expect(node<MapNode>(spec, 'research')).toMatchObject({ maxItems: 5, engines: ['codex', 'agy', 'claude'] });
    // The synthesizer revises its own report.
    expect(node<AgentNode>(spec, 'report').engine).toBe(node<AgentNode>(spec, 'draft').engine);
    expect(node<AgentNode>(spec, 'report').inputs).toEqual(['draft', 'critic-1', 'critic-2', 'critic-3', 'research']);
    expect(node<MapNode>(deepResearchWorkflow(input({ n: 9 })), 'research').maxItems).toBe(6);
    expect(modeTemplateDefaults('deep-research').n).toBe(4);
    expect(node<MapNode>(deepResearchWorkflow(input({ n: Number.NaN })), 'research').maxItems).toBe(4);
  });
});

describe('review spec', () => {
  it('runs n reviewers with distinct lenses, `judges` refuters per batch on other engines, and a ranked report', () => {
    const spec = reviewWorkflow(input({ n: 7, judges: 2, engines: ['claude', 'codex', 'agy'] }));
    expect(spec.nodes.map((n) => n.id)).toEqual(['review', 'refute-1', 'refute-2', 'report']);
    const reviewers = node<FanoutNode>(spec, 'review').agents;
    expect(reviewers.map((a) => a.name)).toEqual([...REVIEW_LENSES.map((l) => l.name), 'correctness-2', 'security-2']);
    expect(reviewers.map((a) => a.engine)).toEqual(['claude', 'codex', 'agy', 'claude', 'codex', 'agy', 'claude']);
    expect(reviewers[1].persona).toMatch(/security/);
    // Batch i, reviewed on engine i, is refuted on engines i + 1 and i + 2.
    expect(node<MapNode>(spec, 'refute-1')).toMatchObject({
      over: { node: 'review' },
      engines: ['codex', 'agy', 'claude'],
    });
    expect(node<MapNode>(spec, 'refute-2').engines).toEqual(['agy', 'claude', 'codex']);
    expect(node<AgentNode>(spec, 'report').jsonSchema).toBeDefined();
  });
});

// ─── End to end on the kernel ───────────────────────────────────────────────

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
  /** The node (or fan-out agent, or judge) a session belongs to. */
  role: string;
  /** The item's index, for a map node's session. */
  item?: number;
  session: string;
  prompt: string;
  config: Record<string, unknown>;
}

/** The role a session name stands for: a node id, a map item, a fan-out agent or a verifier's judge. */
function roleOf(name: string): { role: string; item?: number } {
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

type Answer = { output: string; structuredOutput?: unknown; error?: string };

/** A manager whose agents answer by role; it records every turn. */
function fakeManager(answer: (t: Turn, visit: number) => Answer | Promise<Answer>) {
  const configs = new Map<string, Record<string, unknown>>();
  const turns: Turn[] = [];
  const visits = new Map<string, number>();
  return {
    turns,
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
      return { ...(await answer(turn, visit)), events: [] } as never;
    },
    async stopSession() {},
    getStatus() {
      return { stats: { turns: 1, turnsSucceeded: 1, costUsd: 0 } } as never;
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

const finalOf = (spec: WorkflowSpec, done: RunRecord) => done.nodes[spec.nodes[spec.nodes.length - 1].id];

describe('mode templates on the kernel', () => {
  it('boost: the coordinator sends the work back once, the last improver goes on, the reporter answers', async () => {
    const spec = boostWorkflow(input({ engines: ['claude', 'codex', 'agy'] }));
    const m = fakeManager((t, visit) => {
      if (t.role === 'check') {
        return visit === 1
          ? json({ verdict: 'fail', findings: ['empty input still throws in parse()'], summary: 'not yet' })
          : json({ verdict: 'pass', findings: [], summary: 'done' });
      }
      if (t.role === 'report') return { output: 'FINAL: parse() handles empty input' };
      return { output: `${t.role} did its part` };
    });
    const done = await run(spec, m);
    expect(done.error).toBeUndefined();
    expect(done.state).toBe('completed');
    expect(m.turns.map((t) => t.role)).toEqual([
      'implement',
      'improve-1',
      'improve-2',
      'check',
      'improve-2',
      'check',
      'report',
    ]);
    // The second pass of the last improver continues its conversation, with the coordinator's findings.
    const again = m.of('improve-2');
    expect(again[0].session).toBe(again[1].session);
    expect(again[1].prompt).toContain('empty input still throws in parse()');
    // Engines in turn; the coordinator and the reporter only read.
    expect(m.of('implement')[0].config.engine).toBe('claude');
    expect(m.of('improve-1')[0].config.engine).toBe('codex');
    expect(m.of('improve-2')[0].config.engine).toBe('agy');
    expect(m.of('check')[0].config).toMatchObject({
      engine: 'claude',
      sandboxMode: 'read-only',
      permissionMode: 'plan',
    });
    expect(m.of('report')[0].config).toMatchObject({ engine: 'codex', sandboxMode: 'read-only' });
    expect(m.of('implement')[0].config.sandboxMode).toBeUndefined();
    // The coordinator is not handed the improvers' accounts.
    expect(m.of('check')[0].prompt).not.toContain('did its part');
    expect(finalOf(spec, done).output).toBe('FINAL: parse() handles empty input');
  });

  it('boost: a red contract sends the work back too, and the run ends verified', async () => {
    // A repository: the coordinator and the reporter run after the checks, and the tree's
    // digest is how the kernel knows they left it as the checks found it.
    initRepo(tmp);
    const spec = boostWorkflow(input({ contract, rounds: 1 }));
    const m = fakeManager((t, visit) => {
      if (t.role === 'improve-1' && visit === 2) fs.writeFileSync(path.join(tmp, 'done.txt'), 'ok\n');
      if (t.role === 'check') return json({ verdict: 'pass', findings: [], summary: 'looks done' });
      return { output: `${t.role} ran` };
    });
    const done = await run(spec, m);
    expect(m.of('improve-1')).toHaveLength(2);
    expect(done.nodes.verify.visits).toBe(2);
    expect(done.outcome).toBe('verified');
    expect(done.nodes.report.state).toBe('succeeded');
  });

  it('teamwork: items in worktrees, merged by the integrator, sent back once by the auditor', async () => {
    initRepo(tmp);
    const spec = teamworkWorkflow(input({ engines: ['claude', 'codex'], rounds: 1 }));
    const merged: string[] = [];
    const m = fakeManager((t, visit) => {
      switch (t.role) {
        case 'plan':
          return json({
            summary: 'two parts',
            items: [
              { title: 'lexer', description: 'empty input yields no tokens' },
              { title: 'parser', description: 'no tokens parse to an empty tree' },
            ],
          });
        case 'implement':
        case 'fix': {
          const cwd = String(t.config.cwd);
          // Each item writes in a worktree of its own, never in the checkout.
          expect(cwd).not.toBe(tmp);
          fs.writeFileSync(path.join(cwd, `${t.role}-${t.item}.txt`), `${t.role} ${t.item}\n`);
          return { output: `${t.role} item ${t.item} done` };
        }
        case 'integrate': {
          for (const b of new Set(t.prompt.match(/clawo\/fanout-[^\s,)]+/g) ?? [])) {
            if (merged.includes(b)) continue;
            git(String(t.config.cwd), 'merge', '--no-ff', '--no-edit', '-q', b);
            merged.push(b);
          }
          return { output: `merged ${merged.length}` };
        }
        case 'test':
          return json({ passed: true, checks: [{ name: 'all', command: 'npm test', passed: true, detail: 'ok' }] });
        case 'audit':
          return visit === 1
            ? json({
                verdict: 'continue',
                findings: [{ title: 'docs', detail: 'document empty input' }],
                summary: 'one gap',
              })
            : json({ verdict: 'victory', findings: [], summary: 'done' });
        case 'report':
          return { output: 'FINAL: victory' };
        default:
          throw new Error(`unexpected session ${t.session}`);
      }
    });
    const done = await run(spec, m);
    expect(done.error).toBeUndefined();
    expect(done.state).toBe('completed');
    expect(m.turns.map((t) => t.role)).toEqual([
      'plan',
      'implement',
      'implement',
      'integrate',
      'test',
      'audit',
      'fix',
      'integrate',
      'test',
      'audit',
      'report',
    ]);
    // Implementers in turn from the second engine, the fix of the auditor's one finding on the first of them.
    expect(m.of('implement').map((t) => t.config.engine)).toEqual(['codex', 'claude']);
    expect(m.of('fix').map((t) => t.item)).toEqual([1]);
    expect(m.of('fix')[0].prompt).toContain('document empty input');
    // Every item's branch was named to the integrator and merged into the checkout.
    const results = (done.nodes.implement.data as MapNodeData).results;
    expect(results.map((r) => r.branch)).toEqual(merged.slice(0, 2));
    expect(merged).toHaveLength(3);
    for (const f of ['implement-1.txt', 'implement-2.txt', 'fix-1.txt'])
      expect(fs.existsSync(path.join(tmp, f))).toBe(true);
    // The auditor sees none of the team's context; the integrator's second turn goes on with the audit.
    expect(m.of('audit')[0].prompt).not.toContain('merged');
    expect(m.of('integrate')[1].session).toBe(m.of('integrate')[0].session);
    expect(m.of('audit')[0].config.engine).not.toBe(m.of('integrate')[0].config.engine);
    expect(finalOf(spec, done).output).toBe('FINAL: victory');
  });

  it('best-of-n writing: the judges pick a branch, it lands, and the final output names it and why', async () => {
    initRepo(tmp);
    const spec = bestOfNWorkflow(input({ engines: ['claude', 'codex'], n: 3, judges: 2 }));
    const m = fakeManager((t) => {
      if (/^candidate-\d$/.test(t.role)) {
        fs.writeFileSync(path.join(String(t.config.cwd), 'answer.txt'), `${t.role}\n`);
        return { output: `${t.role} wrote it` };
      }
      if (t.role.startsWith('select.judge')) return json({ winner: 'candidate-2', reason: 'handles the edge case' });
      throw new Error(`unexpected session ${t.session}`);
    });
    const done = await run(spec, m);
    expect(done.error).toBeUndefined();
    expect(done.state).toBe('completed');
    expect(m.turns.filter((t) => /^candidate/.test(t.role)).map((t) => [t.role, t.config.engine])).toEqual(
      expect.arrayContaining([
        ['candidate-1', 'claude'],
        ['candidate-2', 'codex'],
        ['candidate-3', 'claude'],
      ]),
    );
    expect(
      m.turns
        .filter((t) => t.role.startsWith('select.judge'))
        .map((t) => t.config.engine)
        .sort(),
    ).toEqual(['claude', 'codex']);
    const selection = (done.nodes.select.data as { selection: CandidateSelection }).selection;
    expect(selection).toMatchObject({ winner: 'candidate-2', decidedBy: 'judges' });
    expect(fs.readFileSync(path.join(tmp, 'answer.txt'), 'utf8')).toBe('candidate-2\n');
    expect(finalOf(spec, done).output).toMatch(/^Picked candidate-2 \(.*\): the judges' choice \(2 of 2 votes\)/);
  });

  it('best-of-n read-only: answers, votes, and a structured winner with its answer', async () => {
    const spec = bestOfNWorkflow(input({ readOnly: true, engines: ['claude', 'codex'], n: 2, judges: 1 }));
    const m = fakeManager((t) => {
      if (t.role === 'candidate-1') return json({ summary: 'A', answer: 'answer A' });
      if (t.role === 'candidate-2') return json({ summary: 'B', answer: 'answer B' });
      if (t.role === 'judge-1') return json({ winner: 'candidate-2', reason: 'B cites the code' });
      if (t.role === 'select') return json({ winner: 'candidate-2', reason: '1 of 1 votes', answer: 'answer B' });
      throw new Error(`unexpected session ${t.session}`);
    });
    const done = await run(spec, m);
    expect(done.state).toBe('completed');
    expect(m.of('judge-1')[0].prompt).toContain('answer A');
    expect(m.of('judge-1')[0].prompt).toContain('answer B');
    expect(m.of('select')[0].prompt).toContain('B cites the code');
    expect(m.turns.every((t) => t.config.sandboxMode === 'read-only')).toBe(true);
    expect(finalOf(spec, done).structured).toEqual({
      winner: 'candidate-2',
      reason: '1 of 1 votes',
      answer: 'answer B',
    });
  });

  it('deep-research: sub-questions cut to n, researched in turn, criticised, and revised once', async () => {
    const spec = deepResearchWorkflow(input({ n: 2, judges: 2, engines: ['claude', 'codex', 'agy'] }));
    const m = fakeManager((t) => {
      if (t.role === 'plan') return json({ approach: 'split', questions: ['what is X', 'what is Y', 'what is Z'] });
      if (t.role === 'research') return { output: `finding ${t.item} [https://example.com/${t.item}]` };
      if (t.role === 'draft') return { output: 'X is 1 [1]. Y is 2 [2].' };
      if (/^critic-\d$/.test(t.role)) {
        return json({ unsupported: [{ claim: 'Y is 2', problem: 'source says 3', source: '[2]' }], summary: 'one' });
      }
      if (t.role === 'report') return { output: 'FINAL: X is 1 [1]. Y is 3 [2].' };
      throw new Error(`unexpected session ${t.session}`);
    });
    const done = await run(spec, m);
    expect(done.state).toBe('completed');
    expect(m.of('research').map((t) => [t.item, t.config.engine])).toEqual(
      expect.arrayContaining([
        [1, 'codex'],
        [2, 'agy'],
      ]),
    );
    expect((done.nodes.research.data as MapNodeData).truncated).toBe(1);
    expect(m.of('critic-1')[0].prompt).toContain('X is 1 [1]');
    expect(m.of('report')[0].prompt).toContain('source says 3');
    expect(m.of('report')[0].config.engine).toBe(m.of('draft')[0].config.engine);
    expect(m.turns.every((t) => t.config.sandboxMode === 'read-only')).toBe(true);
    expect(finalOf(spec, done).output).toBe('FINAL: X is 1 [1]. Y is 3 [2].');
  });

  it("review: lensed reviewers, each batch refuted on other engines, the survivors as the final node's value", async () => {
    const spec = reviewWorkflow(input({ n: 3, judges: 2, engines: ['claude', 'codex', 'agy'] }));
    const finding = (title: string) => ({
      title,
      file: 'src/parse.ts',
      line: 3,
      severity: 'high',
      detail: 'd',
      fix: 'f',
    });
    const report = {
      findings: [{ ...finding('throws on empty'), lens: 'correctness', upheld: 2, refuted: 0 }],
      summary: 's',
    };
    const m = fakeManager((t) => {
      if (REVIEW_LENSES.some((l) => l.name === t.role)) return json({ findings: [finding(`${t.role} issue`)] });
      if (/^refute-\d$/.test(t.role)) return json({ verdicts: [{ finding: 1, refuted: t.item === 3, reason: 'r' }] });
      if (t.role === 'report') return json(report);
      throw new Error(`unexpected session ${t.session}`);
    });
    const done = await run(spec, m);
    expect(done.state).toBe('completed');
    // Each refuter is handed its reviewer's batch, on an engine other than the reviewer's.
    const engineOf = (role: string) => m.of(role)[0].config.engine;
    const reviewers = ['correctness', 'security', 'performance'];
    for (const j of [1, 2]) {
      for (const t of m.of(`refute-${j}`)) {
        expect(t.prompt).toContain(`${reviewers[t.item! - 1]} issue`);
        expect(t.config.engine).not.toBe(engineOf(reviewers[t.item! - 1]));
      }
    }
    expect(m.of('refute-1')).toHaveLength(3);
    expect(m.of('report')[0].prompt).toContain('security issue');
    expect(finalOf(spec, done).structured).toEqual(report);
  });
});
