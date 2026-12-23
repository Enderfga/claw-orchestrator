/**
 * A swarm's git (src/swarm-git.ts), on real temporary repositories: worktrees for authors, landing
 * their branches with the check that touches no tree, syncing, and branches kept.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  addWorkerWorktree,
  branchDiff,
  commitWorktree,
  landBranch,
  removeWorktree,
  repoState,
  syncWorktree,
} from '../swarm-git.js';

let root: string;
let repo: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
const write = (dir: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-swarm-git-')));
  repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  write(repo, 'a.txt', 'one\n');
  write(repo, 'b.txt', 'two\n');
  write(repo, '.gitignore', 'node_modules/\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  fs.mkdirSync(path.join(repo, 'node_modules', 'dep'), { recursive: true });
});

afterEach(() => {
  try {
    git(repo, 'worktree', 'prune');
  } catch {
    // gone already
  }
  fs.rmSync(root, { recursive: true, force: true });
});

async function author(name: string) {
  const state = (await repoState(repo))!;
  const worktree = path.join(root, 'wt', name);
  const made = await addWorkerWorktree({
    repo: state.repo,
    cwd: repo,
    worktree,
    branch: `clawo/swarm-x/${name}`,
    baseSha: state.head,
  });
  return { worktree, branch: `clawo/swarm-x/${name}`, ...made };
}

describe('swarm git', () => {
  it("reads the coordinator's repository, and none without a commit", async () => {
    write(repo, 'c.txt', 'new\n');
    const s = (await repoState(repo))!;
    expect(s.branch).toBe('main');
    expect(s.dirty).toEqual(['c.txt']);
    const empty = path.join(root, 'empty');
    fs.mkdirSync(empty);
    git(empty, 'init', '-q');
    expect(await repoState(empty)).toBeUndefined();
    expect(await repoState(root)).toBeUndefined();
  });

  it('gives an author a worktree from HEAD with dependencies linked, and goes on with its branch when added again', async () => {
    const a = await author('parser');
    expect(a.resumed).toBe(false);
    expect(fs.readFileSync(path.join(a.worktree, 'a.txt'), 'utf8')).toBe('one\n');
    expect(fs.lstatSync(path.join(a.worktree, 'node_modules')).isSymbolicLink()).toBe(true);
    write(a.worktree, 'a.txt', 'one\nparser\n');
    expect(await commitWorktree(a.worktree, 'parser work')).toMatch(/^[0-9a-f]{40}$/);
    expect(await commitWorktree(a.worktree, 'nothing')).toBeUndefined();
    await removeWorktree(repo, a.worktree);
    expect(fs.existsSync(a.worktree)).toBe(false);
    expect(git(repo, 'rev-parse', '--verify', 'refs/heads/clawo/swarm-x/parser')).toMatch(/^[0-9a-f]{40}$/);
    const again = await author('parser');
    expect(again.resumed).toBe(true);
    expect(fs.readFileSync(path.join(again.worktree, 'a.txt'), 'utf8')).toBe('one\nparser\n');
  });

  it("lands a branch into the coordinator's directory", async () => {
    const a = await author('parser');
    write(a.worktree, 'a.txt', 'one\nparser\n');
    await commitWorktree(a.worktree, 'parser work');
    const out = await landBranch(repo, a.branch, 'main');
    expect(out.ok).toBe(true);
    expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('one\nparser\n');
    expect(await landBranch(repo, a.branch, 'main')).toMatchObject({ ok: false, reason: 'nothing' });
  });

  it("refuses a conflicting land without touching the coordinator's tree, and sync leaves the conflict to the author", async () => {
    const a = await author('parser');
    write(a.worktree, 'a.txt', 'parser\n');
    await commitWorktree(a.worktree, 'parser work');
    write(repo, 'a.txt', 'coordinator\n');
    git(repo, 'commit', '-qam', 'coordinator work');
    const head = git(repo, 'rev-parse', 'HEAD');
    const out = await landBranch(repo, a.branch, 'main');
    expect(out).toMatchObject({ ok: false, reason: 'conflict', files: ['a.txt'] });
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(repo, 'status', '--porcelain')).toBe('');
    const sync = await syncWorktree(a.worktree, repo);
    expect(sync.ok).toBe(false);
    expect(sync.conflicts).toEqual(['a.txt']);
    expect(fs.readFileSync(path.join(a.worktree, 'a.txt'), 'utf8')).toContain('<<<<<<<');
    // The author resolves and commits; the land goes through.
    write(a.worktree, 'a.txt', 'coordinator\nparser\n');
    await commitWorktree(a.worktree, 'resolved');
    expect((await landBranch(repo, a.branch, 'main')).ok).toBe(true);
    expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('coordinator\nparser\n');
  });

  it("refuses a land that would write a file with the coordinator's uncommitted changes, or onto another branch", async () => {
    const a = await author('parser');
    write(a.worktree, 'a.txt', 'one\nparser\n');
    await commitWorktree(a.worktree, 'parser work');
    write(repo, 'a.txt', 'one\nuncommitted\n');
    expect(await landBranch(repo, a.branch, 'main')).toMatchObject({ ok: false, reason: 'dirty', files: ['a.txt'] });
    expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('one\nuncommitted\n');
    git(repo, 'checkout', '-q', 'a.txt');
    git(repo, 'checkout', '-qb', 'elsewhere');
    expect(await landBranch(repo, a.branch, 'main')).toMatchObject({ ok: false, reason: 'branch-moved' });
  });

  it('lands with uncommitted changes the merge does not touch, and leaves them be', async () => {
    const a = await author('parser');
    write(a.worktree, 'a.txt', 'one\nparser\n');
    await commitWorktree(a.worktree, 'parser work');
    write(repo, 'b.txt', 'two\nmine\n');
    expect((await landBranch(repo, a.branch, 'main')).ok).toBe(true);
    expect(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8')).toBe('two\nmine\n');
  });
});

describe('branchDiff', () => {
  it('keeps characters that git writes across two reads', async () => {
    git(repo, 'checkout', '-qb', 'other');
    write(repo, 'long.txt', '一二三四五六七八九十\n'.repeat(12_000));
    git(repo, 'add', 'long.txt');
    git(repo, 'commit', '-qm', 'long');
    git(repo, 'checkout', '-q', 'main');
    const diff = await branchDiff(repo, 'other', 10_000_000);
    expect(diff).toContain('一二三四五六七八九十');
    expect(diff).not.toContain('\uFFFD');
  });
});
