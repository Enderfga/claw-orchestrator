/**
 * Baseline capture — the primitive nothing in this repo had.
 *
 * Two existing call sites tried to answer "what did this run change" and both
 * get it wrong in a way that matters:
 *
 *  - `council.ts` diffs `HEAD~20..HEAD` (with a `HEAD~10` fallback), a hardcoded
 *    magic window that silently returns nothing on shallow history and has no
 *    relationship to when the run actually started.
 *  - `autoloop/dispatcher.ts` runs a bare `git diff`, which lists tracked
 *    modifications only. Files the Coder *created* appear in neither the patch
 *    nor the `--name-only` fallback, yet the following `git add -A` commits them.
 *    So the Reviewer audits a diff that structurally cannot show new files.
 *
 * Here the base commit is recorded when the run starts, and the change set is
 * tracked-diff ∪ untracked-files. Nothing mutates the caller's index: untracked
 * files are rendered with `git diff --no-index /dev/null <file>`, which emits a
 * proper new-file patch without an `add -N`, and tracked changes come from the
 * plumbing `git diff-index`. Porcelain `git diff` refreshes stale stat data (a
 * file an editor or a build touched without changing it) and writes .git/index
 * back under index.lock, which a commit running in the same repository at that
 * moment fails on; `git diff-index` compares the same content and never writes.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { exec } from '../kernel/exec.js';

const GIT_TIMEOUT_MS = 60_000;
/** Listings of a large change set run far past exec's default capture. */
const LIST_CAPTURE_BYTES = 64 * 1024 * 1024;
/** The longest patch kept; the files that do not fit are named in it instead. */
const PATCH_MAX_CHARS = 8 * 1024 * 1024;

export type ChangeStatus = 'added' | 'modified' | 'deleted' | 'untracked';

export interface ChangedFile {
  /** Relative to the directory asked about, as a contract's paths are: `../other/x` for a change outside it. */
  path: string;
  /** The same file from the repository root, when the directory asked about is not the root. */
  repoPath?: string;
  status: ChangeStatus;
  insertions: number;
  deletions: number;
}

/** `git rev-parse HEAD`, or undefined when cwd is not a repo (or has no commits yet). */
export async function captureBaseline(cwd: string): Promise<string | undefined> {
  const r = await exec('git', ['-C', cwd, 'rev-parse', 'HEAD'], { timeoutMs: GIT_TIMEOUT_MS });
  if (r.code !== 0) return undefined;
  const sha = r.out.trim();
  return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : undefined;
}

interface Repo {
  root: string;
  /** The directory asked about, from the root: `''` at the root, else with a trailing slash. */
  prefix: string;
}

async function repoOf(cwd: string): Promise<Repo | undefined> {
  const r = await exec('git', ['-C', cwd, 'rev-parse', '--show-toplevel', '--show-prefix'], {
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (r.code !== 0) return undefined;
  const [root, prefix = ''] = r.out.split('\n');
  return root ? { root, prefix } : undefined;
}

/**
 * The records of a NUL-separated git listing. `-z` keeps every path as it is:
 * without it git quotes a name that is not plain ASCII. exec keeps the tail of
 * an oversized stream, and a listing missing its head would drop files unseen.
 */
function records(out: string): string[] {
  if (out.length >= LIST_CAPTURE_BYTES) throw new Error('git listed too many files to read');
  return out.split('\0').filter(Boolean);
}

/** The `.git` directory a repository shares with all its linked worktrees. */
async function commonDirOf(root: string): Promise<string | undefined> {
  const r = await exec('git', ['-C', root, 'rev-parse', '--git-common-dir'], { timeoutMs: GIT_TIMEOUT_MS });
  // Relative in the main worktree, absolute in a linked one.
  return r.code === 0 ? fs.promises.realpath(path.resolve(root, r.out.trim())) : undefined;
}

/** Untracked files of the whole repository, relative to its root. */
async function untrackedFiles(root: string): Promise<string[]> {
  const r = await exec('git', ['-C', root, 'ls-files', '-z', '--others', '--exclude-standard'], {
    timeoutMs: GIT_TIMEOUT_MS,
    maxCaptureBytes: LIST_CAPTURE_BYTES,
  });
  return r.code === 0 ? records(r.out) : [];
}

async function trackedChanges(root: string, baseSha: string): Promise<ChangedFile[]> {
  const r = await exec('git', ['-C', root, 'diff-index', '--numstat', '-z', '--no-renames', baseSha, '--'], {
    timeoutMs: GIT_TIMEOUT_MS,
    maxCaptureBytes: LIST_CAPTURE_BYTES,
  });
  if (r.code !== 0) return [];
  return records(r.out).flatMap((record): ChangedFile[] => {
    const parts = record.split('\t');
    if (parts.length < 3) return [];
    const insertions = Number(parts[0]);
    const deletions = Number(parts[1]);
    return [
      {
        path: parts.slice(2).join('\t'),
        status: deletions > 0 && insertions === 0 ? 'deleted' : 'modified',
        // A binary file reports "-\t-"; count it as touched with zero line deltas.
        insertions: Number.isFinite(insertions) ? insertions : 0,
        deletions: Number.isFinite(deletions) ? deletions : 0,
      },
    ];
  });
}

async function countLines(root: string, file: string): Promise<number> {
  const r = await exec('git', ['-C', root, 'diff', '--no-index', '--numstat', '--', '/dev/null', file], {
    timeoutMs: GIT_TIMEOUT_MS,
  });
  // `--no-index` exits 1 when there are differences, which is the normal case here.
  const first = r.out.split('\n').find((l) => l.trim() !== '');
  if (!first) return 0;
  const n = Number(first.split('\t')[0]);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Everything the run touched since `baseSha`, in the whole repository: tracked
 * changes in the working tree (committed or not) plus every untracked file.
 */
export async function changedFilesSince(cwd: string, baseSha: string | undefined): Promise<ChangedFile[]> {
  const repo = await repoOf(cwd);
  if (!repo) return [];
  const files = baseSha ? await trackedChanges(repo.root, baseSha) : [];
  const seen = new Set(files.map((f) => f.path));
  for (const file of await untrackedFiles(repo.root)) {
    if (seen.has(file)) continue;
    files.push({ path: file, status: 'untracked', insertions: await countLines(repo.root, file), deletions: 0 });
  }
  const { prefix } = repo;
  const fromCwd = (file: string): string =>
    file.startsWith(prefix) ? file.slice(prefix.length) : path.posix.relative(prefix, file);
  return files
    .map((f) => (prefix ? { ...f, path: fromCwd(f.path), repoPath: f.path } : f))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * A unified patch covering the same set: `git diff-index -p <base>` for tracked changes,
 * then a synthetic new-file patch per untracked file appended after it. Paths are from the
 * repository root. A patch past the size kept holds whole files only, and starts with a
 * line naming the ones left out.
 */
export async function capturePatch(cwd: string, baseSha: string | undefined): Promise<string> {
  const repo = await repoOf(cwd);
  if (!repo) return '';
  const { root } = repo;
  const parts: string[] = [];
  const omitted: string[] = [];
  let room = PATCH_MAX_CHARS;
  /** Runs a diff and keeps its output when it fits; false when it does not. */
  const add = async (args: string[], okCodes: number[]): Promise<boolean> => {
    const r = await exec('git', ['-C', root, ...args], { timeoutMs: GIT_TIMEOUT_MS, maxCaptureBytes: PATCH_MAX_CHARS });
    if (r.code === null || !okCodes.includes(r.code) || !r.out.trim()) return true;
    if (r.out.length >= room) return false;
    parts.push(r.out.replace(/\n*$/, '\n'));
    room -= r.out.length;
    return true;
  };

  if (baseSha) {
    const tracked = ['diff-index', '-p', '--unified=3', '--no-renames', baseSha, '--'];
    if (!(await add(tracked, [0]))) {
      for (const f of await trackedChanges(root, baseSha)) {
        if (!(await add([...tracked, `:(literal)${f.path}`], [0]))) omitted.push(f.path);
      }
    }
  }
  for (const file of await untrackedFiles(root)) {
    // Exit 1 = "differences found", the expected outcome for a new file.
    if (!(await add(['diff', '--no-index', '--unified=3', '--', '/dev/null', file], [0, 1]))) omitted.push(file);
  }

  if (omitted.length > 0) {
    const more = omitted.length > 50 ? ` and ${omitted.length - 50} more` : '';
    const limit = `${PATCH_MAX_CHARS / (1024 * 1024)} MB`;
    parts.unshift(
      `# Changed, but left out to keep this patch under ${limit}: ${omitted.slice(0, 50).join(', ')}${more}\n`,
    );
  }
  return parts.join('');
}

/**
 * A digest of the working tree's current *content*.
 *
 * Evidence describes the tree as it was when the checks ran. If anything moves
 * afterwards the bundle still exists but no longer describes what is there, and
 * a run that keeps reporting `verified` on the strength of it is claiming
 * something nobody measured. Comparing this before and after is how the kernel
 * notices.
 *
 * The first version of this hashed `git rev-parse HEAD` plus
 * `git status --porcelain`, which does not work: porcelain reports a file's
 * *state*, not its bytes. A file that was already `M` before the verifier and
 * is rewritten afterwards still prints ` M a.txt`, so the digest was unchanged
 * and a stale verdict sailed through. The common case — an agent editing a file
 * it had already edited — was exactly the case it missed.
 *
 * So this hashes content: HEAD, then the path and what is on disk (mode, bytes,
 * a symlink's target, a submodule's own fingerprint) of every file that differs
 * from it or is untracked, anywhere in the repository. A linked worktree of the
 * repository that sits inside it is another checkout, where other agents may be
 * at work, and counts only as being there. The listing comes from
 * `git status`, which looks past stale stat data where `diff-index --raw` reports
 * it as a change; `--no-optional-locks` keeps it from writing the index.
 *
 * Returns undefined outside a repo — a caller that cannot fingerprint must not
 * assume the tree held still.
 */
export async function treeFingerprint(cwd: string): Promise<string | undefined> {
  const repo = await repoOf(cwd);
  return repo && fingerprintOf(repo.root);
}

async function fingerprintOf(root: string): Promise<string | undefined> {
  const status = await exec(
    'git',
    [
      ...['--no-optional-locks', '-C', root, 'status', '--porcelain', '-z'],
      ...['--untracked-files=all', '--no-renames', '--ignore-submodules=none'],
    ],
    { timeoutMs: GIT_TIMEOUT_MS, maxCaptureBytes: LIST_CAPTURE_BYTES },
  );
  if (status.code !== 0 || status.out.length >= LIST_CAPTURE_BYTES) return undefined;
  const head = await exec('git', ['-C', root, 'rev-parse', 'HEAD'], { timeoutMs: GIT_TIMEOUT_MS });

  const hash = crypto.createHash('sha256');
  hash.update(head.code === 0 ? head.out.trim() : 'no-head');
  // Each record is `XY path`. The state stays out of the digest: staging a file does not change the tree.
  const files = records(status.out).map((r) => r.slice(3));
  for (const file of files.sort()) {
    hash.update(`\0${file}\0${await diskState(root, file)}`);
  }
  return hash.digest('hex');
}

/** What is on disk at `file` of the repository at `root`, as one line that differs when it does. */
async function diskState(root: string, file: string): Promise<string> {
  const abs = path.join(root, file);
  try {
    const st = await fs.promises.lstat(abs);
    if (st.isSymbolicLink()) return `link:${await fs.promises.readlink(abs)}`;
    if (st.isDirectory()) {
      // A submodule or a nested repository. Any other directory would have git answer for the repository around it.
      const own = await repoOf(abs);
      if (!own || own.prefix !== '') return 'dir';
      if ((await commonDirOf(own.root)) === (await commonDirOf(root))) return 'worktree';
      return `repo:${await fingerprintOf(own.root)}`;
    }
    if (!st.isFile()) return 'special';
    const bytes = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(abs)) bytes.update(chunk as Buffer);
    return `file:${st.mode & 0o111 ? 'x' : '-'}:${bytes.digest('hex')}`;
  } catch (e) {
    // Deleted, or unreadable: recorded as that rather than treated as empty.
    return `unreadable:${(e as NodeJS.ErrnoException).code ?? 'error'}`;
  }
}

/**
 * True when `file` sits under `prefix`.
 *
 * Both are relative to the run's directory. Segment-aware, so `srcfoo/a.ts` is not
 * under `src`. `.` and `''` both mean that directory and match everything in it, so
 * `requirePaths: ['.']` says "the run must change something here"; `..` is the
 * directory above, with everything in it.
 */
export function isUnder(file: string, prefix: string): boolean {
  const norm = (p: string): string =>
    p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').replace(/^\.$/, '');
  const f = norm(file);
  const p = norm(prefix);
  const climbs = (x: string): number => /^(?:\.\.(?:\/|$))*/.exec(x)![0].split('..').length - 1;
  if (/^(?:\.\.(?:\/|$))*$/.test(p)) return climbs(f) <= climbs(p);
  return f === p || f.startsWith(p + '/');
}

/** Resolve a check-relative path against the run cwd. */
export function resolveIn(cwd: string, p: string): string {
  return path.isAbsolute(p) ? p : path.join(cwd, p);
}
