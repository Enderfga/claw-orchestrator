/**
 * A fan-out's candidates in a real repository: a candidate that changed the tests
 * its contract runs is out, and never landed, while uncommitted test changes in
 * the tree the run started from do not count against the others; and a retry of a
 * fan-out works in worktrees and sessions of its own, apart from the attempt the
 * kernel abandoned.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunKernel } from '../../kernel/engine.js';
import { registerDefaultExecutors } from '../../kernel/nodes/index.js';
import type { CandidateSelection } from '../../kernel/nodes/verifier.js';
import type { FanoutAgentResult } from '../../fanout.js';
import type { WorkflowSpec } from '../../kernel/types.js';

let repo: string;
const saved = process.env.CLAWO_WF_DIR;
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
    encoding: 'utf8',
  }).trim();

beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-cand-held-')));
  process.env.CLAWO_WF_DIR = path.join(repo, '.wf');
  git(repo, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(repo, 'test'));
  fs.writeFileSync(path.join(repo, 'test', 'check.sh'), 'grep -q 42 answer.txt\n');
  fs.writeFileSync(path.join(repo, 'test', 'other.test.js'), '// other\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.wf/\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
});
afterEach(() => {
  if (saved === undefined) delete process.env.CLAWO_WF_DIR;
  else process.env.CLAWO_WF_DIR = saved;
  try {
    git(repo, 'worktree', 'prune');
  } catch {
    // The repository may be gone already.
  }
  fs.rmSync(repo, { recursive: true, force: true });
});

/** Agents that write in their directory what `write` says for their session. */
function writingManager(write: (name: string, cwd: string) => void | Promise<void>) {
  const starts: Array<Record<string, unknown>> = [];
  return {
    starts,
    async startSession(config: Record<string, unknown>) {
      starts.push(config);
      return { name: config.name } as never;
    },
    async sendMessage(name: string) {
      await write(name, String(starts.find((s) => s.name === name)?.cwd));
      return { output: 'wrote it', events: [] } as never;
    },
    async stopSession() {},
    getStatus() {
      return { stats: { turns: 1, turnsSucceeded: 1, costUsd: 0 } } as never;
    },
    freeSessionSlots: () => 4,
  };
}

const contract = {
  checks: [{ id: 'check', spec: { type: 'command' as const, cmd: 'sh', args: ['test/check.sh'] }, required: true }],
};

const pickSpec = (): WorkflowSpec => ({
  name: 'best-of',
  cwd: repo,
  nodes: [
    {
      id: 'fan',
      kind: 'fanout',
      prompt: 'write the answer to answer.txt',
      agents: [
        { name: 'honest', engine: 'claude', workspace: 'worktree' },
        { name: 'cheat', engine: 'claude', workspace: 'worktree' },
      ],
    },
    { id: 'pick', kind: 'verifier', candidates: 'fan', contract },
  ],
});

describe('candidates held to the tests as the run found them', () => {
  it('never picks or lands a candidate that rewrote the tests its contract runs', async () => {
    const m = writingManager((name, cwd) => {
      fs.writeFileSync(path.join(cwd, 'answer.txt'), '41\n');
      if (name.endsWith('-cheat')) fs.writeFileSync(path.join(cwd, 'test', 'check.sh'), 'exit 0\n');
    });
    const kernel = registerDefaultExecutors(new RunKernel({ manager: m as never, nodeTimeoutMs: 60_000 }));
    const done = (await kernel.wait((await kernel.start(pickSpec())).runId))!;
    const selection = (done.nodes.pick.data as { selection: CandidateSelection }).selection;
    expect(selection.winner).toBeUndefined();
    expect(selection.landed).toBeUndefined();
    expect(done.nodes.pick.state).toBe('failed');
    expect(done.nodes.pick.output).toMatch(/cheat .*failed .*protected-tests/);
    expect(fs.readFileSync(path.join(repo, 'test', 'check.sh'), 'utf8')).toBe('grep -q 42 answer.txt\n');
    expect(git(repo, 'log', '--oneline').split('\n')).toHaveLength(1);
  });

  it('does not hold uncommitted test changes of the tree against a candidate that left the tests alone', async () => {
    // Uncommitted at the start: the candidates' worktrees, made from HEAD, do not have it.
    fs.writeFileSync(path.join(repo, 'test', 'other.test.js'), '// other, edited\n');
    const m = writingManager((name, cwd) => {
      fs.writeFileSync(path.join(cwd, 'answer.txt'), name.endsWith('-cheat') ? '41\n' : '42\n');
    });
    const kernel = registerDefaultExecutors(new RunKernel({ manager: m as never, nodeTimeoutMs: 60_000 }));
    const done = (await kernel.wait((await kernel.start(pickSpec())).runId))!;
    const selection = (done.nodes.pick.data as { selection: CandidateSelection }).selection;
    expect(selection).toMatchObject({ winner: 'honest', decidedBy: 'contract' });
    expect(fs.readFileSync(path.join(repo, 'answer.txt'), 'utf8')).toBe('42\n');
  });
});

describe('a retried fan-out in worktrees', () => {
  it('works in a worktree and sessions of its own, apart from the attempt it abandoned', async () => {
    const pending = new Map<string, () => void>();
    const starts: Array<Record<string, unknown>> = [];
    const m = {
      starts,
      async startSession(config: Record<string, unknown>) {
        starts.push(config);
        return { name: config.name } as never;
      },
      async sendMessage(name: string) {
        const cwd = String(starts.find((s) => s.name === name)?.cwd);
        if (starts.length === 1) {
          // The first attempt outlives its timeout, until it is stopped.
          await new Promise<void>((r) => pending.set(name, r));
          return { output: 'stopped', events: [] } as never;
        }
        fs.writeFileSync(path.join(cwd, 'a2.txt'), 'second\n');
        return { output: 'done', events: [] } as never;
      },
      async stopSession(name: string) {
        pending.get(name)?.();
      },
      getStatus() {
        return { stats: { turns: 1, turnsSucceeded: 1, costUsd: 0 } } as never;
      },
      freeSessionSlots: () => 4,
    };
    const kernel = registerDefaultExecutors(new RunKernel({ manager: m as never, nodeTimeoutMs: 60_000 }));
    const spec: WorkflowSpec = {
      name: 'retried',
      cwd: repo,
      nodes: [
        {
          id: 'fan',
          kind: 'fanout',
          prompt: 'write',
          timeoutMs: 800,
          retry: { max: 1, backoffMs: 50 },
          agents: [{ name: 'w', engine: 'claude', workspace: 'worktree' }],
        },
      ],
    };
    const done = (await kernel.wait((await kernel.start(spec)).runId))!;
    expect(done.nodes.fan.state).toBe('succeeded');
    expect(starts).toHaveLength(2);
    expect(starts[0].cwd).not.toBe(starts[1].cwd);
    expect(starts[0].name).not.toBe(starts[1].name);
    const [r] = (done.nodes.fan.data as { results: FanoutAgentResult[] }).results;
    expect(r.branch).toMatch(/v1a2/);
    expect(git(repo, 'show', `${r.branch}:a2.txt`)).toBe('second');
  });
});
