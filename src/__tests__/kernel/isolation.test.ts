/**
 * A run in a worktree of its own: it works from the repository's HEAD, the
 * caller's checkout is never written, and what it leaves is committed to a
 * local branch `clawo/<runId>` when it ends — verified or not — and the
 * worktree goes. Real git, a fake agent.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunKernel } from '../../kernel/engine.js';
import { registerDefaultExecutors } from '../../kernel/nodes/index.js';
import { loadRun } from '../../kernel/store.js';
import { createRunWorktree, finalizeRunWorktree } from '../../kernel/isolation.js';
import type { WorkflowSpec } from '../../kernel/types.js';

let tmp: string;
let repo: string;
const saved = process.env.CLAWO_WF_DIR;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-iso-')));
  process.env.CLAWO_WF_DIR = path.join(tmp, 'state', 'wf');
  repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 't@e');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  // An installed dependency the repository does not track.
  fs.mkdirSync(path.join(repo, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'node_modules', 'dep', 'index.js'), 'module.exports = 42;\n');
});
afterEach(() => {
  if (saved === undefined) delete process.env.CLAWO_WF_DIR;
  else process.env.CLAWO_WF_DIR = saved;
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A kernel whose agent writes `src/a.js` in its cwd and records what it could see there. */
function kernelWritingIn(seen: Array<{ cwd: string; dep: boolean }>) {
  const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 20_000 }));
  kernel.setExecutor('agent', async (node, ctx) => {
    const cwd = (node as { cwd?: string }).cwd || ctx.cwd;
    seen.push({ cwd, dep: fs.existsSync(path.join(cwd, 'node_modules', 'dep', 'index.js')) });
    fs.writeFileSync(path.join(cwd, 'src', 'a.js'), 'module.exports = 2;\n');
    fs.writeFileSync(path.join(cwd, 'NEW.md'), 'made by the run\n');
    return { ok: true, output: 'edited' };
  });
  return kernel;
}

const editRun = (extra: Partial<WorkflowSpec> = {}): WorkflowSpec => ({
  name: 'edit',
  cwd: repo,
  isolation: 'worktree',
  nodes: [{ id: 'impl', kind: 'agent', prompt: 'edit', cwd: repo }],
  ...extra,
});

describe('a run in its own worktree', () => {
  it('works from HEAD in the worktree, leaves the checkout alone, and saves its work to clawo/<runId>', async () => {
    // An uncommitted change in the checkout is not the run's.
    fs.writeFileSync(path.join(repo, 'WIP.txt'), 'mine\n');
    const seen: Array<{ cwd: string; dep: boolean }> = [];
    const kernel = kernelWritingIn(seen);
    // Judged in the worktree: the linked node_modules is not one of the run's changes.
    const run = await kernel.start(
      editRun({ contract: { checks: [{ spec: { type: 'diff_policy', maxFiles: 2 } }] } as never }),
    );
    const done = await kernel.wait(run.runId);

    expect(done!.state).toBe('completed');
    expect(done!.outcome).toBe('verified');
    const iso = done!.isolation!;
    // The node's absolute cwd in the checkout was moved into the worktree.
    expect(seen[0].cwd).toBe(iso.worktree);
    expect(seen[0].dep).toBe(true);
    // The checkout: untouched, the uncommitted change still there and still only there.
    expect(fs.readFileSync(path.join(repo, 'src', 'a.js'), 'utf8')).toBe('module.exports = 1;\n');
    expect(fs.existsSync(path.join(repo, 'NEW.md'))).toBe(false);
    expect(git(repo, 'status', '--porcelain')).toBe('?? WIP.txt');
    // The branch holds the work, on the base, without the linked dependencies.
    expect(iso).toMatchObject({ branch: `clawo/${run.runId}`, removed: true, linked: ['node_modules'] });
    expect(git(repo, 'rev-parse', iso.branch)).toBe(iso.commit);
    expect(git(repo, 'rev-parse', `${iso.branch}~1`)).toBe(iso.baseSha);
    expect(git(repo, 'show', '--name-only', '--format=', iso.branch).split('\n').sort()).toEqual([
      'NEW.md',
      'src/a.js',
    ]);
    expect(git(repo, 'log', '-1', '--format=%s', iso.branch)).toMatch(/: completed, verified$/);
    // The worktree is gone; git no longer lists it.
    expect(fs.existsSync(iso.worktree)).toBe(false);
    expect(git(repo, 'worktree', 'list')).not.toContain(iso.worktree);
  });

  it('saves a refuted attempt too, so it can be read', async () => {
    const kernel = kernelWritingIn([]);
    const run = await kernel.start(
      editRun({ contract: { checks: [{ spec: { type: 'file', path: 'src/a.js', matches: 'module.exports = 3' } }] } }),
    );
    const done = await kernel.wait(run.runId);
    expect(done!.outcome).toBe('refuted');
    expect(git(repo, 'log', '-1', '--format=%s', done!.isolation!.branch)).toMatch(/: failed, refuted$/);
    expect(git(repo, 'show', `${done!.isolation!.branch}:src/a.js`)).toBe('module.exports = 2;');
  });

  it('gets its worktree back on the branch when a finished run is resumed', async () => {
    const kernel = kernelWritingIn([]);
    const run = await kernel.start(editRun());
    const done = await kernel.wait(run.runId);
    const iso = done!.isolation!;
    expect(fs.existsSync(iso.worktree)).toBe(false);
    await kernel.resume(run.runId, { restart: true });
    const again = await kernel.wait(run.runId);
    // It worked on the branch it had saved, and saved again.
    expect(again!.isolation).toMatchObject({ removed: true });
    expect(git(repo, 'rev-parse', `${iso.branch}`)).toBe(again!.isolation!.commit);
    expect(loadRun(run.runId)!.state).toBe('completed');
  });

  it('refuses a directory that is not in a git repository', async () => {
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain);
    const kernel = kernelWritingIn([]);
    await expect(
      kernel.start({ ...editRun(), cwd: plain, nodes: [{ id: 'a', kind: 'agent', prompt: 'x' }] }),
    ).rejects.toThrow(/isolation 'worktree' needs a git repository/);
  });
});

describe('the worktree directory', () => {
  it('is gone when the run ends, with nothing left beside it', async () => {
    const kernel = kernelWritingIn([]);
    const run = await kernel.start(editRun());
    const done = await kernel.wait(run.runId);
    const root = path.dirname(done!.isolation!.worktree);
    expect(fs.existsSync(done!.isolation!.worktree)).toBe(false);
    expect(fs.readdirSync(root)).toEqual([]);
  });
});

describe('a run whose worktree was removed by hand', () => {
  it('ends with the commit its branch holds, not the one it started from', () => {
    const { isolation } = createRunWorktree(repo, 'gone-wt', path.join(tmp, 'wt-gone'), {} as never);
    // The run committed work on its branch, then its worktree was deleted without git knowing.
    fs.writeFileSync(path.join(isolation.worktree, 'src', 'a.js'), 'module.exports = 2;\n');
    git(isolation.worktree, 'add', '-A');
    git(isolation.worktree, 'commit', '-qm', 'work');
    const tip = git(isolation.worktree, 'rev-parse', 'HEAD');
    fs.rmSync(isolation.worktree, { recursive: true, force: true });
    expect(tip).not.toBe(isolation.baseSha);
    expect(finalizeRunWorktree(isolation, 'end')).toEqual({ commit: tip });
    // Nothing was written: the branch still points where the run left it.
    expect(git(repo, 'rev-parse', isolation.branch)).toBe(tip);
  });

  it('falls back to the base when the branch is gone too', () => {
    const { isolation } = createRunWorktree(repo, 'gone-br', path.join(tmp, 'wt-gone-br'), {} as never);
    fs.rmSync(isolation.worktree, { recursive: true, force: true });
    git(repo, 'worktree', 'prune');
    git(repo, 'branch', '-D', isolation.branch);
    expect(finalizeRunWorktree(isolation, 'end')).toEqual({ commit: isolation.baseSha });
  });
});

describe('what a run leaves', () => {
  /** A run whose agent does `work` in its worktree. */
  const runDoing = async (work: (wt: string) => void) => {
    const kernel = registerDefaultExecutors(new RunKernel({ nodeTimeoutMs: 20_000 }));
    kernel.setExecutor('agent', async (_node, ctx) => {
      work(ctx.cwd);
      return { ok: true, output: 'edited' };
    });
    const run = await kernel.start(editRun());
    return { kernel, runId: run.runId, iso: (await kernel.wait(run.runId))!.isolation! };
  };
  const commitFile = (wt: string, name: string) => {
    fs.writeFileSync(path.join(wt, name), `${name}\n`);
    git(wt, 'add', name);
    git(wt, 'commit', '-qm', name);
  };

  it('is saved unsigned when the user signs commits', async () => {
    git(repo, 'config', 'commit.gpgsign', 'true');
    git(repo, 'config', 'gpg.program', '/usr/bin/false');
    const { iso } = await runDoing((wt) => fs.writeFileSync(path.join(wt, 'NEW.md'), 'x\n'));
    expect(iso.saveError).toBeUndefined();
    expect(git(repo, 'show', `${iso.branch}:NEW.md`)).toBe('x');
  });

  it('is on clawo/<runId> when the agent committed on a branch of its own', async () => {
    const { iso } = await runDoing((wt) => {
      git(wt, 'checkout', '-qb', 'feature/x');
      commitFile(wt, 'x.md');
    });
    expect(git(repo, 'rev-parse', iso.branch)).toBe(iso.commit);
    expect(git(repo, 'rev-parse', 'feature/x')).toBe(iso.commit);
    expect(iso.headBranch).toBeUndefined();
  });

  it('is on clawo/<runId> when the agent left a detached HEAD', async () => {
    const { iso } = await runDoing((wt) => {
      git(wt, 'checkout', '-q', '--detach');
      commitFile(wt, 'x.md');
    });
    expect(git(repo, 'rev-parse', iso.branch)).toBe(iso.commit);
  });

  it('keeps the branch where it is when HEAD ends behind it', async () => {
    const { iso } = await runDoing((wt) => {
      commitFile(wt, 'x.md');
      git(wt, 'checkout', '-q', '--detach', 'HEAD~1');
    });
    expect(git(repo, 'show', `${iso.branch}:x.md`)).toBe('x.md');
    expect(iso.headBranch).toBeUndefined();
  });

  it('gets a branch of its own when it diverged from clawo/<runId>, and a restart goes on from there', async () => {
    const { kernel, runId, iso } = await runDoing((wt) => {
      if (fs.existsSync(path.join(wt, 'y.md'))) return commitFile(wt, 'z.md');
      commitFile(wt, 'x.md');
      git(wt, 'checkout', '-q', '--detach', 'HEAD~1');
      commitFile(wt, 'y.md');
    });
    expect(iso.headBranch).toBe(`${iso.branch}-head`);
    expect(git(repo, 'rev-parse', iso.headBranch!)).toBe(iso.commit);
    expect(git(repo, 'show', `${iso.branch}:x.md`)).toBe('x.md');
    await kernel.resume(runId, { restart: true });
    const again = (await kernel.wait(runId))!.isolation!;
    expect(git(repo, 'show', `${again.headBranch}:z.md`)).toBe('z.md');
    expect(git(repo, 'rev-parse', again.headBranch!)).toBe(again.commit);
  });

  it('stays on a branch when a resumed run leaves the one it went on from', async () => {
    const sideways = (wt: string, name: string) => {
      git(wt, 'checkout', '-q', '--detach', 'HEAD~1');
      commitFile(wt, name);
    };
    const holders = (name: string) =>
      git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/clawo')
        .split('\n')
        .filter((b) => git(repo, 'ls-tree', '--name-only', b).split('\n').includes(name));
    let round = 0;
    const { kernel, runId, iso } = await runDoing((wt) => {
      round++;
      if (round === 1) {
        commitFile(wt, 'x.md');
        sideways(wt, 'y.md');
      } else if (round === 2) {
        // HEAD ends behind the branch it went on from.
        commitFile(wt, 'z.md');
        git(wt, 'checkout', '-q', '--detach', 'HEAD~1');
      } else sideways(wt, 'w.md');
    });
    const head = `${iso.branch}-head`;
    const again = async () => {
      await kernel.resume(runId, { restart: true });
      return (await kernel.wait(runId))!.isolation!;
    };
    expect((await again()).headBranch).toBe(head);
    expect(holders('z.md')).toEqual([head]);
    const third = await again();
    expect(third.headBranch).toBe(`${head}-2`);
    expect(git(repo, 'rev-parse', third.headBranch!)).toBe(third.commit);
    expect([holders('x.md'), holders('z.md'), holders('w.md')]).toEqual([[iso.branch], [head], [`${head}-2`]]);
  });

  it('stays in a worktree that still has its dependencies when it cannot be saved', async () => {
    const lock = (wt: string) => path.resolve(wt, git(wt, 'rev-parse', '--git-path', 'index.lock'));
    const dep = (wt: string) => fs.existsSync(path.join(wt, 'node_modules', 'dep', 'index.js'));
    const seen: boolean[] = [];
    const { kernel, runId, iso } = await runDoing((wt) => {
      seen.push(dep(wt));
      if (seen.length === 1) fs.writeFileSync(lock(wt), '');
      else fs.rmSync(lock(wt));
      fs.writeFileSync(path.join(wt, 'NEW.md'), 'x\n');
    });
    expect(iso.saveError).toMatch(/index\.lock/);
    expect(dep(iso.worktree)).toBe(true);
    // As a process that died between the unlink and the commit leaves it.
    fs.unlinkSync(path.join(iso.worktree, 'node_modules'));
    await kernel.resume(runId, { restart: true });
    const again = (await kernel.wait(runId))!.isolation!;
    expect(seen).toEqual([true, true]);
    expect(again.saveError).toBeUndefined();
    expect(git(repo, 'show', `${again.branch}:NEW.md`)).toBe('x');
  });
});
