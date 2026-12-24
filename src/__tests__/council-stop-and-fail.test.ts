/**
 * What a council does when it is stopped, resumed, or its seats' turns fail:
 * a stop for a restart keeps the seats' work, an aborted seat gets no further
 * turn, and a turn's returned error is recorded instead of read as a blank reply.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';

vi.mock('../constants.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../constants.js')>()),
  INTER_ROUND_DELAY_MS: 0,
  EMPTY_RESPONSE_RETRY_DELAY_MS: 60,
}));

import { Council } from '../council.js';
import { RunKernel } from '../kernel/engine.js';
import { registerDefaultExecutors } from '../kernel/nodes/index.js';
import { loadRun } from '../kernel/store.js';
import { toCouncilSession } from '../kernel/projections.js';
import type { AgentPersona, SendResult } from '../types.js';

let tmp: string;
let repo: string;
const savedWf = process.env.CLAWO_WF_DIR;
const git = (cwd: string, cmd: string): string => execSync(`git ${cmd}`, { cwd, stdio: 'pipe' }).toString().trim();
const until = async (ready: () => boolean): Promise<void> => {
  for (let i = 0; i < 1000 && !ready(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(ready()).toBe(true);
};
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;
const seat = (name: string): AgentPersona => ({ name, emoji: '', persona: '', engine: 'claude' });
const report = (vote: 'YES' | 'NO'): string => `${'Did the work. '.repeat(10)}\n[CONSENSUS: ${vote}]`;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-council-stop-'));
  process.env.CLAWO_WF_DIR = path.join(tmp, 'wf');
  repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init -q -b main');
  git(repo, 'config user.email t@t.com');
  git(repo, 'config user.name T');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hi\n');
  git(repo, 'add -A');
  git(repo, 'commit -q -m init');
});

afterEach(() => {
  if (savedWf === undefined) delete process.env.CLAWO_WF_DIR;
  else process.env.CLAWO_WF_DIR = savedWf;
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Reply = (round: number, cwd: string) => Partial<SendResult> | Promise<Partial<SendResult>>;

/** A manager whose starts make the directory, as every engine wrapper does. */
function fakeManager(reply: Reply, onStart?: () => void | Promise<void>) {
  const cwds = new Map<string, string>();
  const sends: string[] = [];
  let starts = 0;
  return {
    sends,
    starts: () => starts,
    startSession: async (cfg: { name?: string; cwd?: string }) => {
      starts++;
      await onStart?.();
      fs.mkdirSync(cfg.cwd!, { recursive: true });
      cwds.set(cfg.name!, cfg.cwd!);
      return {} as never;
    },
    sendMessage: async (name: string) => {
      sends.push(name);
      return { output: '', events: [], ...(await reply(Number(/-r(\d+)$/.exec(name)![1]), cwds.get(name)!)) } as never;
    },
    stopSession: async () => {},
  };
}

describe('a council whose process stops', { timeout: 30_000 }, () => {
  const spec = () => ({
    name: 'council',
    cwd: repo,
    nodes: [
      { id: 'council', kind: 'council' as const, task: 'build the thing', maxRounds: 2, agents: [seat('alice')] },
    ],
  });

  /** Round 1 commits; the kernel stops during round 2, and `between` runs before the next process resumes it. */
  async function stopAndResume(between: () => void): Promise<string[]> {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const first = fakeManager(async (round, cwd) => {
      if (round === 2) {
        await held;
        return { output: '', error: 'stopped' };
      }
      fs.writeFileSync(path.join(cwd, 'round1.txt'), 'x\n');
      git(cwd, 'add round1.txt');
      git(cwd, 'commit -q -m "round1 work"');
      return { output: report('NO') };
    });
    const kernel = registerDefaultExecutors(new RunKernel({ manager: first as never, logger: quiet }));
    const { runId } = await kernel.start(spec());
    await until(() => first.sends.length === 2);
    const stopping = kernel.shutdown();
    release();
    await stopping;
    between();

    let files: string[] = [];
    const second = fakeManager((_round, cwd) => {
      files = fs.readdirSync(cwd).sort();
      return { output: report('YES') };
    });
    const next = registerDefaultExecutors(new RunKernel({ manager: second as never, logger: quiet }));
    await next.resume(runId);
    expect((await next.wait(runId))!.state).toBe('completed');
    expect(second.sends).toHaveLength(1);
    return files;
  }

  it('keeps the worktrees, and a resume carries on in them', async () => {
    const files = await stopAndResume(() =>
      expect(fs.existsSync(path.join(repo, '.worktrees', 'alice', 'round1.txt'))).toBe(true),
    );
    expect(files).toContain('round1.txt');
    expect(git(repo, 'log --format=%s council/alice')).toBe('round1 work\ninit');
  });

  it('is resumed from the seat’s branch when the worktree is gone', async () => {
    const files = await stopAndResume(() => fs.rmSync(path.join(repo, '.worktrees'), { recursive: true }));
    expect(files).toContain('round1.txt');
    expect(git(repo, 'log --format=%s council/alice')).toBe('round1 work\ninit');
  });

  it('a new council still starts its seats on fresh branches', async () => {
    git(repo, 'branch council/alice');
    git(repo, 'commit -q --allow-empty -m newer');
    const m = fakeManager(() => ({ output: report('YES') }));
    await new Council({ agents: [seat('alice')], maxRounds: 1, projectDir: repo }, m, quiet).run('build the thing');
    expect(git(repo, 'log --format=%s council/alice')).toBe('newer\ninit');
  });
});

describe('an aborted council', { timeout: 30_000 }, () => {
  const councilOn = (m: ReturnType<typeof fakeManager>) =>
    new Council({ agents: [seat('alice')], maxRounds: 1, projectDir: repo }, m, quiet);
  const seatDir = () => path.join(repo, '.worktrees', 'alice');

  it('starts no retry of a seat that was waiting for one', async () => {
    const m = fakeManager(() => ({ output: '' }));
    const council = councilOn(m);
    const running = council.run('build the thing');
    await until(() => m.sends.length === 1);
    await new Promise((r) => setTimeout(r, 10));
    council.abort();
    await running;
    expect(m.starts()).toBe(1);
    expect(m.sends).toHaveLength(1);
    expect(fs.existsSync(seatDir())).toBe(false);
  });

  it('sends nothing to a seat whose engine was still starting', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const m = fakeManager(
      () => ({ output: report('YES') }),
      () => held,
    );
    const council = councilOn(m);
    const running = council.run('build the thing');
    await until(() => m.starts() === 1);
    council.abort();
    await until(() => !fs.existsSync(seatDir()));
    release();
    await running;
    expect(m.sends).toHaveLength(0);
    // The start made the removed worktree's directory again; git there would be the project's checkout.
    expect(fs.existsSync(seatDir())).toBe(false);
  });

  it('a later council leaves the project’s checkout alone when a seat’s directory is no worktree', async () => {
    fs.mkdirSync(seatDir(), { recursive: true });
    git(repo, 'branch council/alice');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'edited\n');
    await councilOn(fakeManager(() => ({ output: report('YES') }))).run('build the thing');
    expect(git(repo, 'branch --show-current')).toBe('main');
    expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('edited\n');
  });
});

describe('a seat whose turn comes back with an error', { timeout: 30_000 }, () => {
  const run = (replies: Record<string, Reply>, maxRounds = 3) => {
    const managers = Object.fromEntries(Object.entries(replies).map(([n, r]) => [n, fakeManager(r)]));
    const of = (name: string) => managers[Object.keys(managers).find((n) => name.includes(`-${n}-r`))!];
    const manager = {
      startSession: (cfg: { name?: string; cwd?: string }) => of(cfg.name!).startSession(cfg),
      sendMessage: (name: string) => of(name).sendMessage(name),
      stopSession: async () => {},
    };
    const council = new Council(
      { agents: Object.keys(replies).map(seat), maxRounds, projectDir: repo },
      manager as never,
      quiet,
    );
    return { managers, session: council.run('build the thing') };
  };

  it('is recorded with it, and is not asked for a report it cannot give', async () => {
    const { managers, session } = run(
      { alice: () => ({ output: '', error: 'Not logged in' }), bob: () => ({ output: report('YES') }) },
      1,
    );
    const done = await session;
    expect(done.status).toBe('max_rounds');
    expect(done.responses.find((r) => r.agent === 'alice')).toMatchObject({
      content: 'Error: Not logged in',
      consensus: false,
    });
    // One send and its two retries, no follow-up.
    expect(managers.alice.sends).toHaveLength(3);
  });

  it('reads an error the engine also gave as its text as the error', async () => {
    const text = 'API Error: 401 invalid credentials';
    const { managers, session } = run({ alice: () => ({ output: text, error: text }) });
    expect((await session).responses[0].content).toBe(`Error: ${text}`);
    // Tried again like an error that came with no text.
    expect(managers.alice.sends).toHaveLength(3);
  });

  it('goes on when an error the engine gave as its text does not come again', async () => {
    const text = 'API Error: 529 overloaded';
    let sends = 0;
    const { session } = run({
      alice: () => (++sends === 1 ? { output: text, error: text } : { output: report('YES') }),
    });
    const done = await session;
    expect(done.status).toBe('awaiting_user');
    expect(done.responses[0].content).toContain('Did the work.');
  });

  it('keeps a report that came before the error, with the error, and does not count its vote', async () => {
    const { session } = run({
      alice: (round) => ({
        output: report('YES'),
        ...(round === 1 ? { error: 'background work was stopped' } : {}),
      }),
    });
    const done = await session;
    expect(done.status).toBe('awaiting_user');
    expect(done.responses.map((r) => r.consensus)).toEqual([false, true]);
    expect(done.responses[0]).toMatchObject({ error: 'background work was stopped' });
    expect(done.responses[0].content).toContain('Did the work.');
  });

  it('is not counted as failed when only the request for its report failed', async () => {
    for (const late of [
      { output: 'API Error: 529', error: 'API Error: 529', content: 'Done.', failed: undefined },
      { output: 'A partial report', error: 'timed out', content: 'A partial report', failed: 'timed out' },
    ]) {
      let sends = 0;
      const { session } = run({ alice: () => (++sends === 1 ? { output: 'Done.' } : late) }, 1);
      const [response] = (await session).responses;
      expect(response.content).toBe(late.content);
      expect(response.error).toBe(late.failed);
      expect(sends).toBe(2);
    }
  });

  it('ends the council with the errors when every seat failed, and keeps the worktrees', async () => {
    const m = fakeManager((round) =>
      round === 1 ? { output: report('NO') } : { output: '', error: 'usage limit reached' },
    );
    const kernel = registerDefaultExecutors(new RunKernel({ manager: m as never, logger: quiet }));
    const { runId } = await kernel.start({
      name: 'council',
      cwd: repo,
      nodes: [{ id: 'council', kind: 'council', task: 'build the thing', maxRounds: 5, agents: [seat('alice')] }],
    });
    await kernel.wait(runId);
    const record = loadRun(runId)!;
    expect(record.state).toBe('failed');
    const status = toCouncilSession(record);
    expect(status.status).toBe('error');
    expect(status.error).toContain('alice: usage limit reached');
    expect(status.responses.map((r) => r.round)).toEqual([1, 2]);
    expect(fs.existsSync(path.join(repo, '.worktrees', 'alice'))).toBe(true);
  });

  it('carries on after a round in which every seat ran out of time', async () => {
    const { session } = run({
      alice: (round) => {
        if (round === 1) throw new Error('Timeout waiting for response');
        return { output: report('YES') };
      },
    });
    const done = await session;
    expect(done.status).toBe('awaiting_user');
    expect(done.responses).toHaveLength(2);
  });

  const LIMIT = 'the turn reached its max-turns limit (50) and stopped before it finished';

  it('is asked for its report when it spent all its turns on tool calls', async () => {
    let sends = 0;
    const { session } = run(
      { alice: () => (++sends <= 3 ? { output: '', error: LIMIT } : { output: report('YES') }) },
      1,
    );
    const done = await session;
    expect(done.status).toBe('awaiting_user');
    expect(done.responses[0].content).toContain('Did the work.');
    expect(sends).toBe(4);
  });

  it('carries on after a round in which every seat reached its turn limit', async () => {
    const { session } = run({
      alice: (round) => (round === 1 ? { output: '', error: LIMIT } : { output: report('YES') }),
    });
    const done = await session;
    expect(done.status).toBe('awaiting_user');
    expect(done.responses.map((r) => r.consensus)).toEqual([false, true]);
  });

  it('is a NO in the run record too, whatever its text votes', async () => {
    const m = fakeManager(() => ({ output: report('YES'), error: 'timed out' }));
    const kernel = registerDefaultExecutors(new RunKernel({ manager: m as never, logger: quiet }));
    const { runId } = await kernel.start({
      name: 'council',
      cwd: repo,
      nodes: [{ id: 'council', kind: 'council', task: 'build the thing', maxRounds: 1, agents: [seat('alice')] }],
    });
    await kernel.wait(runId);
    expect(loadRun(runId)!.consensusVotes).toEqual([{ agent: 'alice', round: 1, vote: false, source: 'strict' }]);
  });
});
