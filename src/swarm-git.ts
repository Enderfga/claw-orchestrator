/**
 * A swarm's git: each author works in a worktree of its own on a branch of its
 * own, started from the coordinator's HEAD, and its branch is merged into the
 * coordinator's directory when the coordinator lands it.
 *
 * Every call is asynchronous (a server's event loop does not wait on git), runs
 * without the server's credential, and runs with the repository's hooks, fsmonitor
 * and submodule recursion off: the agents wrote what is in these trees.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { linkDependencies, DEFAULT_LINKS } from './kernel/isolation.js';
import { withoutServerCredential } from './kernel/secrets.js';

const GIT_TIMEOUT_MS = 120_000;

/** git's answer: its exit code and output; never throws for a non-zero exit. */
interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runGit(cwd: string, args: string[], timeout = GIT_TIMEOUT_MS): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'git',
      [
        '-C',
        cwd,
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'diff.ignoreSubmodules=all',
        '-c',
        'submodule.recurse=false',
        '-c',
        'core.quotePath=false',
        ...args,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], env: withoutServerCredential(process.env) },
    );
    let stdout = '';
    let stderr = '';
    // Decoded as streams: a character may be split over two chunks.
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`git ${args[0]} did not finish in ${Math.round(timeout / 1000)} s`));
    }, timeout);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function git(cwd: string, args: string[], timeout?: number): Promise<string> {
  const r = await runGit(cwd, args, timeout);
  if (r.code !== 0) throw new Error(`git ${args[0]}: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`);
  return r.stdout.trim();
}

/** The paths a git command lists with `-z`, as they are: without it git quotes a name with a quote or a tab in it. */
async function gitPaths(cwd: string, args: string[]): Promise<string[]> {
  const r = await runGit(cwd, args);
  if (r.code !== 0) throw new Error(`git ${args[0]}: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`);
  return r.stdout.split('\0').filter(Boolean);
}

/** An identity for commits clawo makes, when the repository has none. */
async function identityArgs(cwd: string): Promise<string[]> {
  const name = await runGit(cwd, ['config', 'user.name']);
  const email = await runGit(cwd, ['config', 'user.email']);
  return name.code === 0 && email.code === 0 ? [] : ['-c', 'user.name=clawo', '-c', 'user.email=clawo@localhost'];
}

/** The coordinator's repository as the swarm starts: its top, HEAD, the branch it is on, its uncommitted files. */
export interface RepoState {
  repo: string;
  head: string;
  branch?: string;
  dirty: string[];
}

/** The repository `cwd` is in, or undefined when it is in none or has no commit yet. */
export async function repoState(cwd: string): Promise<RepoState | undefined> {
  const top = await runGit(cwd, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) return undefined;
  const head = await runGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (head.code !== 0) return undefined;
  const branch = await runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return {
    repo: fs.realpathSync(top.stdout.trim()),
    head: head.stdout.trim(),
    ...(branch.code === 0 && branch.stdout.trim() ? { branch: branch.stdout.trim() } : {}),
    dirty: await dirtyFiles(cwd),
  };
}

/** The files with uncommitted changes in a tree, tracked or not (ignored ones left out). */
export async function dirtyFiles(cwd: string): Promise<string[]> {
  return uncommittedFiles(cwd).catch(() => []);
}

/** The same, throwing when git cannot say. */
async function uncommittedFiles(cwd: string): Promise<string[]> {
  const entries = await gitPaths(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const out: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    out.push(e.slice(3));
    // A rename's second entry is the old path.
    if (e[0] === 'R' || e[0] === 'C') i++;
  }
  return out;
}

/** Whether a branch exists in `repo`. */
async function branchExists(repo: string, branch: string): Promise<boolean> {
  return (await runGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0;
}

/**
 * A worktree for an author at `worktree`, on `branch` from `baseSha`; on the
 * branch as it is when the branch exists (a worker added again under its old
 * name goes on with its work). Untracked dependency directories are linked in.
 * Answers the directory in it that corresponds to `cwd`.
 */
export async function addWorkerWorktree(opts: {
  repo: string;
  cwd: string;
  worktree: string;
  branch: string;
  baseSha: string;
}): Promise<{ cwd: string; resumed: boolean }> {
  const { repo, worktree, branch, baseSha } = opts;
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  if (fs.existsSync(worktree)) {
    // A worktree from an earlier run that was never removed: one with the branch checked out is reused.
    const at = await runGit(worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (at.code === 0 && at.stdout.trim() === branch) return { cwd: subdir(repo, opts.cwd, worktree), resumed: true };
    throw new Error(`${worktree} exists and is not on ${branch}`);
  }
  await runGit(repo, ['worktree', 'prune']);
  const resumed = await branchExists(repo, branch);
  if (resumed) await git(repo, ['worktree', 'add', '--quiet', worktree, branch]);
  else await git(repo, ['worktree', 'add', '--quiet', '-b', branch, worktree, baseSha]);
  try {
    linkDependencies(repo, worktree, DEFAULT_LINKS);
  } catch {
    // Linking is a convenience: the worker can install what it needs.
  }
  return { cwd: subdir(repo, opts.cwd, worktree), resumed };
}

function subdir(repo: string, cwd: string, worktree: string): string {
  let real = cwd;
  try {
    real = fs.realpathSync(cwd);
  } catch {
    // A directory that is gone maps to the worktree's top.
  }
  const sub = path.relative(repo, real);
  return sub && !sub.startsWith('..') && !path.isAbsolute(sub) ? path.join(worktree, sub) : worktree;
}

/** A worktree's merge has files nobody resolved: committing it would commit git's conflict markers. */
export class UnresolvedConflictError extends Error {
  constructor(readonly files: string[]) {
    super(
      `unresolved conflict in ${files.join(', ')} (a file with no conflict markers is resolved by changing it or by git add)`,
    );
  }
}

/**
 * The files of a pending merge still as git left them. Read from the files, not only from git's index: an
 * author whose sandbox keeps it from running git resolves a conflict by editing alone.
 */
async function unresolvedFiles(worktree: string): Promise<string[]> {
  const stages = new Map<string, Map<string, string>>();
  for (const entry of await gitPaths(worktree, ['ls-files', '-u', '-z'])) {
    const tab = entry.indexOf('\t');
    const [, blob, stage] = entry.slice(0, tab).split(' ');
    const file = entry.slice(tab + 1);
    stages.set(file, (stages.get(file) ?? new Map<string, string>()).set(stage, blob));
  }
  const out: string[] = [];
  for (const [file, blobs] of stages) {
    const at = path.join(worktree, file);
    // Gone, it was resolved by deleting it; a link or a submodule holds nothing to read.
    if (!fs.lstatSync(at, { throwIfNoEntry: false })?.isFile()) continue;
    const text = fs.readFileSync(at, 'latin1');
    if (/^(?:<{7}|>{7}) /m.test(text)) {
      out.push(file);
      continue;
    }
    // git writes no markers for a binary file, where it leaves this side's, nor for one a side deleted, where
    // it leaves the other's: such a file is unresolved while it is what git left.
    const [ours, theirs] = [blobs.get('2'), blobs.get('3')];
    const left = ours && theirs ? (text.includes('\0') ? ours : undefined) : (ours ?? theirs);
    if (left && (await git(worktree, ['hash-object', '--', file])) === left) out.push(file);
  }
  return out;
}

/**
 * Commit what is uncommitted in a worktree to its branch. The commit made, or undefined for nothing to commit.
 * Throws `UnresolvedConflictError` over a merge nobody resolved, and when git cannot take the work.
 */
export async function commitWorktree(worktree: string, message: string): Promise<string | undefined> {
  if (!fs.existsSync(worktree)) return undefined;
  const unresolved = await unresolvedFiles(worktree);
  if (unresolved.length) throw new UnresolvedConflictError(unresolved);
  // --ignore-errors: a file git cannot index does not stop the rest (exit 1). Any other failure staged nothing.
  const added = await runGit(worktree, ['add', '-A', '--ignore-errors', '--', '.']);
  if (added.code > 1) throw new Error(`git add: ${added.stderr.trim() || `exit ${added.code}`}`);
  const staged = (await runGit(worktree, ['diff', '--cached', '--quiet'])).code !== 0;
  // A merge resolved to this side changes no file, and is still to be concluded.
  const merging = (await runGit(worktree, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])).code === 0;
  if (!staged && !merging) return undefined;
  await git(worktree, [
    ...(await identityArgs(worktree)),
    'commit',
    '--no-verify',
    '--no-gpg-sign',
    '-q',
    '-m',
    message,
  ]);
  return git(worktree, ['rev-parse', 'HEAD']);
}

/** Remove a worktree, keeping its branch: what the worker did stays on the branch. */
export async function removeWorktree(repo: string, worktree: string): Promise<void> {
  if (fs.existsSync(worktree)) {
    const r = await runGit(repo, ['worktree', 'remove', '--force', worktree]);
    if (r.code !== 0) fs.rmSync(worktree, { recursive: true, force: true });
  }
  await runGit(repo, ['worktree', 'prune']);
}

/**
 * Commit a worktree's work to its branch and remove the worktree; one whose work is not all committed is
 * kept, as nothing else has that work. Answers why it was kept, or undefined when it is gone.
 */
export async function putAwayWorktree(repo: string, worktree: string, message: string): Promise<string | undefined> {
  if (!fs.existsSync(worktree)) return undefined;
  try {
    await commitWorktree(worktree, message);
    const left = await uncommittedFiles(worktree);
    if (left.length) return `git could not commit ${left.join(', ')}`;
  } catch (err) {
    return (err as Error).message;
  }
  await removeWorktree(repo, worktree);
  return undefined;
}

/** How a land went. */
export type LandOutcome =
  | { ok: true; sha: string; files: string[] }
  | {
      ok: false;
      reason: 'branch-moved' | 'dirty' | 'conflict' | 'nothing' | 'error';
      files?: string[];
      message: string;
    };

/**
 * Merge `branch` into the coordinator's directory, which must still be on
 * `expectBranch`. Checked first without touching any tree (`git merge-tree`):
 * a merge that conflicts is not started, and one that would write a file with
 * uncommitted changes in the coordinator's tree is refused.
 */
export async function landBranch(cwd: string, branch: string, expectBranch: string | undefined): Promise<LandOutcome> {
  try {
    if (expectBranch) {
      const at = await runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
      if (at.code !== 0 || at.stdout.trim() !== expectBranch) {
        return {
          ok: false,
          reason: 'branch-moved',
          message: `the coordinator's directory is on ${at.stdout.trim() || 'a detached HEAD'}, not ${expectBranch}, where the swarm started`,
        };
      }
    }
    const ahead = await git(cwd, ['rev-list', '--count', `HEAD..${branch}`]);
    if (ahead === '0') return { ok: false, reason: 'nothing', message: `${branch} has nothing the coordinator lacks` };
    const check = await runGit(cwd, [
      'merge-tree',
      '--write-tree',
      '-z',
      '--name-only',
      '--no-messages',
      'HEAD',
      branch,
    ]);
    if (check.code === 1) {
      const files = check.stdout.split('\0').slice(1).filter(Boolean);
      return { ok: false, reason: 'conflict', files, message: `merging ${branch} conflicts in ${files.join(', ')}` };
    }
    if (check.code !== 0) throw new Error((check.stderr || check.stdout).trim() || `merge-tree exit ${check.code}`);
    const touched = await gitPaths(cwd, ['diff', '--name-only', '-z', `HEAD...${branch}`]);
    const dirty = new Set(await dirtyFiles(cwd));
    const overlap = touched.filter((f) => dirty.has(f));
    if (overlap.length) {
      return {
        ok: false,
        reason: 'dirty',
        files: overlap,
        message: `the coordinator's directory has uncommitted changes in ${overlap.join(', ')}, which the merge would write`,
      };
    }
    await git(cwd, [
      ...(await identityArgs(cwd)),
      'merge',
      '--no-ff',
      '--no-edit',
      '--no-verify',
      '--no-gpg-sign',
      '-q',
      branch,
    ]);
    return { ok: true, sha: await git(cwd, ['rev-parse', 'HEAD']), files: touched };
  } catch (err) {
    return { ok: false, reason: 'error', message: (err as Error).message };
  }
}

/** Whether `branch` has commits `base` lacks; true when git cannot say, so a branch with work is never passed over. */
export async function hasUnlandedCommits(repo: string, base: string, branch: string): Promise<boolean> {
  const ahead = await runGit(repo, ['rev-list', '--count', `${base}..${branch}`]).catch(() => undefined);
  return ahead?.stdout.trim() !== '0';
}

/**
 * What `branch` changed since it left the HEAD of `cwd`'s repository (`git diff
 * HEAD...branch`): the stat, then the patch, cut to `maxChars`. Empty when it
 * changed nothing or git cannot say.
 */
export async function branchDiff(cwd: string, branch: string, maxChars: number): Promise<string> {
  const stat = await runGit(cwd, ['diff', '--stat', '--no-color', `HEAD...${branch}`]);
  if (stat.code !== 0) return '';
  const patch = await runGit(cwd, ['diff', '--no-color', '--no-ext-diff', `HEAD...${branch}`]);
  const text = `${stat.stdout.trim()}\n\n${patch.code === 0 ? patch.stdout : ''}`.trim();
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n[… cut at ${maxChars} characters]` : text;
}

/**
 * Merge the coordinator's HEAD into an author's worktree (`sync`, and after a
 * land that conflicted). A conflict is left in the files, marked, for the
 * author to resolve and commit.
 */
export async function syncWorktree(
  worktree: string,
  coordinatorCwd: string,
): Promise<{ ok: boolean; conflicts: string[]; message: string }> {
  try {
    const head = await git(coordinatorCwd, ['rev-parse', 'HEAD']);
    const behind = await git(worktree, ['rev-list', '--count', `HEAD..${head}`]);
    if (behind === '0') return { ok: true, conflicts: [], message: "already has the coordinator's latest work" };
    // Uncommitted work is committed first: a merge does not start over it.
    await commitWorktree(worktree, 'swarm: work before sync');
    const r = await runGit(worktree, [
      ...(await identityArgs(worktree)),
      'merge',
      '--no-edit',
      '--no-verify',
      '--no-gpg-sign',
      '-q',
      head,
    ]);
    if (r.code === 0) return { ok: true, conflicts: [], message: `merged the coordinator's ${head.slice(0, 12)}` };
    const conflicts = await gitPaths(worktree, ['diff', '--name-only', '-z', '--diff-filter=U']);
    if (!conflicts.length) throw new Error((r.stderr || r.stdout).trim() || `merge exit ${r.code}`);
    return {
      ok: false,
      conflicts,
      message: `merging the coordinator's ${head.slice(0, 12)} conflicts in ${conflicts.join(', ')}: resolve them, commit, and ask to land again`,
    };
  } catch (err) {
    const conflicts = err instanceof UnresolvedConflictError ? err.files : [];
    return { ok: false, conflicts, message: (err as Error).message };
  }
}
