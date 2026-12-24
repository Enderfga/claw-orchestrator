/**
 * Baseline capture, against a real git repo in a temp dir.
 *
 * The headline case is the untracked file. `autoloop/dispatcher.ts` captures its
 * per-iteration patch with a bare `git diff`, which lists tracked modifications
 * only — so a file the agent *created* appears in neither the patch nor the
 * `--name-only` fallback, while the following `git add -A` commits it anyway.
 * The Reviewer then audits a diff that structurally cannot show new files. These
 * tests pin the fixed behaviour.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec } from '../../kernel/exec.js';
import { capturePatch, captureBaseline, changedFilesSince, isUnder, treeFingerprint } from '../../verify/baseline.js';
import { runChecks } from '../../verify/runner.js';
import { normalizeContract } from '../../verify/contract.js';

let repo: string;

async function git(...args: string[]): Promise<void> {
  const r = await exec('git', ['-C', repo, ...args]);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.err || r.out}`);
}

beforeEach(async () => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-baseline-'));
  await git('init', '-b', 'main');
  await git('config', 'user.email', 'test@example.com');
  await git('config', 'user.name', 'test');
  fs.writeFileSync(path.join(repo, 'existing.txt'), 'one\n');
  await git('add', '-A');
  await git('commit', '-m', 'base');
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

describe('captureBaseline', () => {
  it('records the current HEAD', async () => {
    const sha = await captureBaseline(repo);
    expect(sha).toMatch(/^[0-9a-f]{7,40}$/);
  });

  it('returns undefined outside a repo instead of inventing a base', async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-norepo-'));
    try {
      expect(await captureBaseline(plain)).toBeUndefined();
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe('changedFilesSince', () => {
  it('sees a modification to a tracked file', async () => {
    const base = await captureBaseline(repo);
    fs.writeFileSync(path.join(repo, 'existing.txt'), 'one\ntwo\n');
    const changed = await changedFilesSince(repo, base);
    expect(changed.map((c) => c.path)).toContain('existing.txt');
    expect(changed.find((c) => c.path === 'existing.txt')?.status).toBe('modified');
  });

  it('sees a NEWLY CREATED file — the case a bare `git diff` misses entirely', async () => {
    const base = await captureBaseline(repo);
    fs.writeFileSync(path.join(repo, 'brand-new.ts'), 'export const x = 1;\n');
    const changed = await changedFilesSince(repo, base);
    const created = changed.find((c) => c.path === 'brand-new.ts');
    expect(created).toBeDefined();
    expect(created?.status).toBe('untracked');
    expect(created?.insertions).toBeGreaterThan(0);
  });

  it('sees created files that were subsequently committed', async () => {
    const base = await captureBaseline(repo);
    fs.writeFileSync(path.join(repo, 'committed-new.ts'), 'export const y = 2;\n');
    await git('add', '-A');
    await git('commit', '-m', 'add file');
    const changed = await changedFilesSince(repo, base);
    expect(changed.map((c) => c.path)).toContain('committed-new.ts');
  });

  it('does not double-count a file that is both committed and modified after', async () => {
    const base = await captureBaseline(repo);
    fs.writeFileSync(path.join(repo, 'x.ts'), 'a\n');
    await git('add', '-A');
    await git('commit', '-m', 'add x');
    fs.writeFileSync(path.join(repo, 'x.ts'), 'a\nb\n');
    const changed = await changedFilesSince(repo, base);
    expect(changed.filter((c) => c.path === 'x.ts')).toHaveLength(1);
  });

  it('respects .gitignore for untracked files', async () => {
    const base = await captureBaseline(repo);
    fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored/\n');
    fs.mkdirSync(path.join(repo, 'ignored'));
    fs.writeFileSync(path.join(repo, 'ignored', 'junk.log'), 'noise\n');
    const changed = await changedFilesSince(repo, base);
    expect(changed.map((c) => c.path)).not.toContain('ignored/junk.log');
  });
});

describe('capturePatch', () => {
  it('includes a new-file hunk for an untracked file', async () => {
    const base = await captureBaseline(repo);
    fs.writeFileSync(path.join(repo, 'created.ts'), 'export const z = 3;\n');
    const patch = await capturePatch(repo, base);
    expect(patch).toContain('created.ts');
    expect(patch).toContain('+export const z = 3;');
  });

  it('includes tracked modifications alongside', async () => {
    const base = await captureBaseline(repo);
    fs.writeFileSync(path.join(repo, 'existing.txt'), 'one\nchanged\n');
    fs.writeFileSync(path.join(repo, 'created.ts'), 'new\n');
    const patch = await capturePatch(repo, base);
    expect(patch).toContain('existing.txt');
    expect(patch).toContain('created.ts');
  });

  it('is empty when nothing changed', async () => {
    const base = await captureBaseline(repo);
    expect((await capturePatch(repo, base)).trim()).toBe('');
  });
});

// Verification only reads the tree. Porcelain `git diff` and `git status`
// refresh stale stat data and write .git/index back under index.lock, so a
// commit running in the same repository at that moment could fail on the lock.
describe('reading the tree leaves the Git index alone', () => {
  // `same.txt` is unchanged since the base but its stat data is stale (same
  // bytes, newer mtime), as an editor or a build tool leaves it. That is what
  // makes porcelain `git diff` refresh the index and write it back.
  async function withStaleStat(): Promise<{ base: string | undefined; indexBefore: Buffer; indexPath: string }> {
    fs.writeFileSync(path.join(repo, 'same.txt'), 'same\n');
    await git('add', 'same.txt');
    await git('commit', '-m', 'add same');
    const base = await captureBaseline(repo);
    fs.writeFileSync(path.join(repo, 'existing.txt'), 'one\ntwo\n');
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(repo, 'same.txt'), later, later);
    const indexPath = path.join(repo, '.git', 'index');
    return { base, indexBefore: fs.readFileSync(indexPath), indexPath };
  }

  it('changedFilesSince', async () => {
    const { base, indexBefore, indexPath } = await withStaleStat();
    const files = await changedFilesSince(repo, base);
    expect(files.map((f) => f.path)).toEqual(['existing.txt']);
    expect(fs.readFileSync(indexPath).equals(indexBefore)).toBe(true);
  });

  it('capturePatch', async () => {
    const { base, indexBefore, indexPath } = await withStaleStat();
    const patch = await capturePatch(repo, base);
    expect(patch).toContain('+two');
    expect(fs.readFileSync(indexPath).equals(indexBefore)).toBe(true);
  });

  it('treeFingerprint', async () => {
    const { indexBefore, indexPath } = await withStaleStat();
    expect(await treeFingerprint(repo)).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.readFileSync(indexPath).equals(indexBefore)).toBe(true);
  });
});

describe('names that are not plain ASCII', () => {
  it('are listed, patched and fingerprinted as they are', async () => {
    fs.mkdirSync(path.join(repo, 'docs'));
    fs.writeFileSync(path.join(repo, 'docs/说明.md'), 'one\n');
    await git('add', '-A');
    await git('commit', '-m', 'docs');
    const base = await captureBaseline(repo);
    fs.writeFileSync(path.join(repo, 'docs/说明.md'), 'two\n');
    fs.writeFileSync(path.join(repo, 'docs/新 "x".md'), 'new text\n');
    expect((await changedFilesSince(repo, base)).map((f) => f.path).sort()).toEqual(
      ['docs/说明.md', 'docs/新 "x".md'].sort(),
    );
    expect(await capturePatch(repo, base)).toContain('+new text');
    const before = await treeFingerprint(repo);
    fs.writeFileSync(path.join(repo, 'docs/新 "x".md'), 'other text\n');
    expect(await treeFingerprint(repo)).not.toBe(before);
    const c = normalizeContract({ checks: [{ type: 'diff_policy', forbidPaths: ['docs'] }] })!;
    const [r] = await runChecks(c, { cwd: repo, artifactDir: path.join(repo, '.a'), baseSha: base });
    expect(r.passed).toBe(false);
  });
});

describe('a directory below the repository root', () => {
  beforeEach(async () => {
    for (const d of ['pkg/src', 'other']) fs.mkdirSync(path.join(repo, d), { recursive: true });
    fs.writeFileSync(path.join(repo, 'pkg/src/a.js'), 'a\n');
    fs.writeFileSync(path.join(repo, 'other/b.js'), 'b\n');
    await git('add', '-A');
    await git('commit', '-m', 'pkg');
  });

  it('lists the whole repository relative to that directory, tracked and untracked alike', async () => {
    const base = await captureBaseline(repo);
    fs.writeFileSync(path.join(repo, 'pkg/src/a.js'), 'a2\n');
    fs.writeFileSync(path.join(repo, 'pkg/src/new.js'), 'new\n');
    fs.writeFileSync(path.join(repo, 'other/b.js'), 'b2\n');
    fs.writeFileSync(path.join(repo, 'other/new.js'), 'outside\n');
    const files = await changedFilesSince(path.join(repo, 'pkg'), base);
    expect(files.map((f) => [f.path, f.repoPath, f.insertions]).sort()).toEqual([
      ['../other/b.js', 'other/b.js', 1],
      ['../other/new.js', 'other/new.js', 1],
      ['src/a.js', 'pkg/src/a.js', 1],
      ['src/new.js', 'pkg/src/new.js', 1],
    ]);
    const patch = await capturePatch(path.join(repo, 'pkg'), base);
    expect(patch).toContain('b/pkg/src/new.js');
    expect(patch).toContain('+outside');
  });

  it("matches a contract's paths from that directory", async () => {
    const base = await captureBaseline(repo);
    fs.mkdirSync(path.join(repo, 'pkg/configs'));
    fs.writeFileSync(path.join(repo, 'pkg/configs/x'), 'x\n');
    await git('add', '-A');
    fs.writeFileSync(path.join(repo, 'pkg/src/a.js'), 'a2\n');
    const c = normalizeContract({
      checks: [
        { type: 'diff_policy', forbidPaths: ['configs'] },
        { type: 'diff_policy', requirePaths: ['src'] },
      ],
    })!;
    const results = await runChecks(c, {
      cwd: path.join(repo, 'pkg'),
      artifactDir: path.join(repo, '.a'),
      baseSha: base,
    });
    expect(results.map((r) => r.passed)).toEqual([false, true]);
  });

  it('holds a forbidden path written from the repository root, and says why a required one is not met', async () => {
    const base = await captureBaseline(repo);
    fs.writeFileSync(path.join(repo, 'pkg/src/a.js'), 'a2\n');
    const c = normalizeContract({
      checks: [
        { type: 'diff_policy', forbidPaths: ['pkg/src/a.js'] },
        { type: 'diff_policy', forbidPaths: ['./pkg'] },
        { type: 'diff_policy', requirePaths: ['pkg'] },
      ],
    })!;
    const ctx = { cwd: path.join(repo, 'pkg'), artifactDir: path.join(repo, '.a'), baseSha: base };
    const results = await runChecks(c, ctx);
    expect(results.map((r) => r.passed)).toEqual([false, true, false]);
    expect(results[0].detail).toContain('pkg/src/a.js (from the repository root)');
    expect(results[2].detail).toContain('pkg matches only from the repository root');
  });

  it("reads '.' as that directory, and '..' as the one above it with all it holds", async () => {
    const base = await captureBaseline(repo);
    const policy = async () => {
      const c = normalizeContract({
        checks: [
          { type: 'diff_policy', requirePaths: ['.'] },
          { type: 'diff_policy', forbidPaths: ['.'] },
          { type: 'diff_policy', requirePaths: ['..'] },
        ],
      })!;
      const ctx = { cwd: path.join(repo, 'pkg'), artifactDir: path.join(repo, '.a'), baseSha: base };
      return (await runChecks(c, ctx)).map((r) => r.passed);
    };
    fs.writeFileSync(path.join(repo, 'other/new.js'), 'outside\n');
    expect(await policy()).toEqual([false, true, true]);
    fs.writeFileSync(path.join(repo, 'pkg/src/new.js'), 'inside\n');
    expect(await policy()).toEqual([true, false, true]);
  });
});

describe('a change too large for the default capture', () => {
  const big = (word: string, lines: number) =>
    Array.from({ length: lines }, (_, i) => `line ${i} ${word}`).join('\n') + '\n';

  it('does not hide an edit to another file from the fingerprint, and the patch keeps its head', async () => {
    fs.writeFileSync(path.join(repo, 'big.txt'), 'x\n');
    fs.writeFileSync(path.join(repo, 'aaa.txt'), 'first\n');
    await git('add', '-A');
    await git('commit', '-m', 'big');
    const base = await captureBaseline(repo);
    fs.writeFileSync(path.join(repo, 'big.txt'), big('abc', 60_000));
    fs.writeFileSync(path.join(repo, 'aaa.txt'), 'second\n');
    const before = await treeFingerprint(repo);
    const patch = await capturePatch(repo, base);
    expect(patch.startsWith('diff --git a/aaa.txt b/aaa.txt')).toBe(true);
    fs.writeFileSync(path.join(repo, 'aaa.txt'), 'third\n');
    expect(await treeFingerprint(repo)).not.toBe(before);
  });

  it('leaves whole files out of a patch past the limit, and names them', async () => {
    fs.writeFileSync(path.join(repo, 'big.txt'), 'x\n');
    await git('add', '-A');
    await git('commit', '-m', 'big');
    const base = await captureBaseline(repo);
    const text = big('a longer line of text, to be over the limit with fewer lines', 130_000);
    fs.writeFileSync(path.join(repo, 'big.txt'), text);
    fs.writeFileSync(path.join(repo, 'new-big.txt'), text);
    fs.writeFileSync(path.join(repo, 'existing.txt'), 'edited\n');
    fs.writeFileSync(path.join(repo, 'new.txt'), 'small\n');
    const patch = await capturePatch(repo, base);
    expect(patch.split('\n')[0]).toMatch(/^# Changed, but left out .*: big\.txt, new-big\.txt$/);
    expect(patch).toContain('+edited');
    expect(patch).toContain('+small');
    expect(patch).not.toContain('longer line');
    fs.writeFileSync(path.join(repo, '.git/p.patch'), patch);
    await git('apply', '-R', '--check', '.git/p.patch');
  });
});

describe('treeFingerprint', () => {
  it('holds still when only stat data or the index moved', async () => {
    fs.writeFileSync(path.join(repo, 'new.txt'), 'new\n');
    const before = await treeFingerprint(repo);
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(repo, 'existing.txt'), later, later);
    expect(await treeFingerprint(repo)).toBe(before);
    await git('add', '-A');
    expect(await treeFingerprint(repo)).toBe(before);
  });

  it('moves with a deletion, a link target, and an edit inside a nested repository', async () => {
    const seen = new Set<string | undefined>([await treeFingerprint(repo)]);
    const moved = async () => {
      const now = await treeFingerprint(repo);
      expect(seen.has(now)).toBe(false);
      seen.add(now);
    };
    fs.symlinkSync('one', path.join(repo, 'link'));
    await moved();
    fs.unlinkSync(path.join(repo, 'link'));
    fs.symlinkSync('two', path.join(repo, 'link'));
    await moved();
    fs.rmSync(path.join(repo, 'existing.txt'));
    await moved();
    await exec('git', ['init', '-q', path.join(repo, 'nested')]);
    fs.writeFileSync(path.join(repo, 'nested/f'), 'a\n');
    await moved();
    fs.writeFileSync(path.join(repo, 'nested/f'), 'b\n');
    await moved();
    // A tracked file that became a directory.
    fs.mkdirSync(path.join(repo, 'existing.txt'));
    fs.writeFileSync(path.join(repo, 'existing.txt/in'), 'x\n');
    await moved();
  });

  it('holds still when a linked worktree inside the tree is edited, seen from the main or another worktree', async () => {
    await git('worktree', 'add', '-q', '.wt/x');
    await git('worktree', 'add', '-q', '.wt/y');
    const outer = path.join(repo, '.wt/y');
    await git('-C', outer, 'worktree', 'add', '-q', 'inner', '-b', 'inner');
    const before = [await treeFingerprint(repo), await treeFingerprint(outer)];
    fs.writeFileSync(path.join(repo, '.wt/x/existing.txt'), 'edited\n');
    fs.writeFileSync(path.join(outer, 'inner/existing.txt'), 'edited\n');
    expect([await treeFingerprint(repo), await treeFingerprint(outer)]).toEqual(before);
  });
});

describe('diff_policy check', () => {
  const ctx = () => ({ cwd: repo, artifactDir: path.join(repo, '.artifacts') });

  it('fails when a forbidden path is touched, including by creation', async () => {
    const base = await captureBaseline(repo);
    fs.mkdirSync(path.join(repo, 'config'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'config', 'prod.json'), '{}\n');
    const c = normalizeContract({ checks: [{ type: 'diff_policy', forbidPaths: ['config'] }] })!;
    const [r] = await runChecks(c, { ...ctx(), baseSha: base });
    expect(r.passed).toBe(false);
    expect(r.detail).toContain('config');
  });

  it('enforces a max file count', async () => {
    const base = await captureBaseline(repo);
    for (const n of ['a', 'b', 'c']) fs.writeFileSync(path.join(repo, `${n}.txt`), 'x\n');
    const c = normalizeContract({ checks: [{ type: 'diff_policy', maxFiles: 2 }] })!;
    const [r] = await runChecks(c, { ...ctx(), baseSha: base });
    expect(r.passed).toBe(false);
    expect(r.detail).toContain('limit 2');
  });

  it('requires at least one change under a required path', async () => {
    const base = await captureBaseline(repo);
    fs.writeFileSync(path.join(repo, 'README.md'), 'docs only\n');
    const c = normalizeContract({ checks: [{ type: 'diff_policy', requirePaths: ['src'] }] })!;
    const [r] = await runChecks(c, { ...ctx(), baseSha: base });
    expect(r.passed).toBe(false);
    expect(r.detail).toContain('no change under');
  });

  it('passes a clean policy', async () => {
    const base = await captureBaseline(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'index.ts'), 'export {};\n');
    const c = normalizeContract({
      checks: [{ type: 'diff_policy', maxFiles: 5, requirePaths: ['src'], forbidPaths: ['config'] }],
    })!;
    const [r] = await runChecks(c, { ...ctx(), baseSha: base });
    expect(r.passed).toBe(true);
  });
});

describe('isUnder', () => {
  it('is path-segment aware, so a prefix match is not enough', () => {
    expect(isUnder('src/a.ts', 'src')).toBe(true);
    expect(isUnder('src', 'src')).toBe(true);
    expect(isUnder('srcfoo/a.ts', 'src')).toBe(false);
    expect(isUnder('./src/a.ts', 'src/')).toBe(true);
  });

  it("treats '.' and '' as the run's directory, so a require-anything policy works", () => {
    // Found by the end-to-end run: `requirePaths: ['.']` reported "no change
    // under any of: ." while a created file sat right there in the change set.
    expect(isUnder('created-by-agent.ts', '.')).toBe(true);
    expect(isUnder('deep/nested/file.ts', '.')).toBe(true);
    expect(isUnder('a.ts', '')).toBe(true);
    expect(isUnder('a.ts', './')).toBe(true);
  });

  it('takes a path that only climbs as the directory it reaches', () => {
    expect(isUnder('../other/a.ts', '.')).toBe(false);
    expect(isUnder('..config/a.ts', '.')).toBe(true);
    expect(isUnder('../other/a.ts', '..')).toBe(true);
    expect(isUnder('a.ts', '../')).toBe(true);
    expect(isUnder('../../a.ts', '..')).toBe(false);
  });
});
