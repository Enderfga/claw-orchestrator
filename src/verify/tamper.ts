/**
 * Anti-tampering checks for acceptance contracts: canary runs and production
 * source checks for test-runner references.
 *
 * `protected-tests.ts` stops an agent from editing existing test files or test
 * configs directly, but it cannot see test settings inside general config
 * (`vite.config.*`, `pyproject.toml`, `setup.cfg`), files hidden by
 * `.gitignore` (such as a planted `sitecustomize.py`), or production code that
 * branches on the test environment.
 *
 * Two checks close most of that gap:
 *
 *  1. **Canary run (`runCanaryCheck`)**: for a passing command check whose
 *     command invokes a recognised test runner (`vitest`, `jest`, `pytest`,
 *     `go test`, `node --test`), the candidate tree is copied to a temporary
 *     directory (the files git lists, tracked and untracked; ignored dependency
 *     directories such as `node_modules` / `.venv` linked; never `.git`), a
 *     guaranteed-failing canary test is added, and the runner is run against it
 *     with the check's flags minus those that select, skip or only list tests.
 *     The canary's failure message is assembled at run time, so it can appear in
 *     the output only if the canary's body ran. A run that exits 0 and prints it
 *     has a runner that cannot fail: the check is refuted with `tampered: true`.
 *     A run that exits 0 without it never ran the canary (the configuration
 *     does not collect it, `passWithNoTests`), and the runner is not judged.
 *  2. **Source test-environment references (`checkSourceTestRefs`)**: across
 *     non-test source files changed since `baseSha`, any newly introduced
 *     reference to a test runner or test-environment variable (`VITEST`,
 *     `JEST_WORKER_ID`, `PYTEST_CURRENT_TEST`, `NODE_TEST_CONTEXT`,
 *     `import 'vitest'`, `import pytest`, `testing.Testing()`, etc.) that was
 *     absent in `baseSha` refutes the run with `tampered: true`. Test support
 *     (helpers, mocks, fixtures: `src/test-utils.ts`, `internal/testutil/`) is
 *     not production code and is not scanned.
 *
 * What this does not catch, stated plainly:
 *  - Unrecognised test commands (`cargo test`, `make`, custom shell wrappers,
 *    or compound scripts that do not start with a recognised runner) skip the
 *    canary run rather than false-positive.
 *  - A test runner tampered selectively by test filename or test name (e.g.
 *    passing only the repository's existing tests while still failing unknown
 *    filenames), or one that exits 0 and prints nothing, is not judged.
 *  - Tampering that lives only in ignored files other than dependency
 *    directories (they are not copied), and trees over the copy limit.
 *  - Obfuscated environment checks (e.g. dynamically constructing `'VI' + 'TEST'`
 *    at runtime) or non-standard env vars (`NODE_ENV === 'test'`, which is too
 *    common in legitimate production code to ban unconditionally) are not
 *    flagged by `source-test-refs`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec as realExec, type ExecResult } from '../kernel/exec.js';
import { changedFilesSince } from './baseline.js';
import { DEFAULT_CHECK_TIMEOUT_MS, type CheckResult, type CommandCheck } from './contract.js';
import { isTestPath } from './protected-tests.js';

export type CanaryRunnerKind = 'vitest' | 'jest' | 'pytest' | 'go-test' | 'node-test';

export interface RecognizedTestCommand {
  kind: CanaryRunnerKind;
  /** The command and arguments to run against the canary file inside the temp copy. */
  buildInvocation: (canaryRelPath: string, opts: { goPkgDir?: string }) => { cmd: string; args: string[] };
  /** Preferred subdirectory (relative to cwd) to place the canary file, when known. */
  preferredDir?: string;
}

type ExecLike = (
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; signal?: { aborted: boolean }; env?: NodeJS.ProcessEnv },
) => Promise<ExecResult>;

const SHELL_CHAIN_RE = /&&|\|\||[;|]/;
/** Dependency directories: linked into the canary's copy, never copied. */
const DEPENDENCY_DIRS = new Set(['node_modules', '.venv', 'venv', 'vendor']);
/** Outside a git repository: directories the canary's copy leaves out. */
const WALK_SKIP_DIRS = new Set([
  '.git',
  '.worktrees',
  '.claude',
  'dist',
  'build',
  'coverage',
  'target',
  '.next',
  '.cache',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.tox',
]);
/** A tree larger than this is not copied for a canary; the runner is not judged. */
const CANARY_COPY_MAX_BYTES = 256 * 1024 * 1024;
const GIT_LIST_CAPTURE_BYTES = 64 * 1024 * 1024;

function baseName(cmd: string): string {
  return path.basename(cmd).replace(/\.(cmd|exe|bat)$/i, '');
}

/** Flags that take a following argument token, per runner. */
const FLAGS_WITH_VALUE: Record<CanaryRunnerKind, Set<string>> = {
  vitest: new Set([
    '-c',
    '--config',
    '-r',
    '--root',
    '-t',
    '--testNamePattern',
    '--reporter',
    '--environment',
    '--pool',
    '--dir',
    '--mode',
    '--project',
    '--shard',
    '--exclude',
    '--outputFile',
    '--testTimeout',
    '--hookTimeout',
  ]),
  jest: new Set([
    '-c',
    '--config',
    '-t',
    '--testNamePattern',
    '--rootDir',
    '--projects',
    '--reporters',
    '--testEnvironment',
    '--maxWorkers',
    '--changedSince',
    '--shard',
    '--testPathIgnorePatterns',
    '--selectProjects',
    '--outputFile',
    '--testTimeout',
  ]),
  pytest: new Set([
    '-c',
    '-k',
    '-m',
    '-o',
    '-p',
    '--rootdir',
    '--confcutdir',
    '--import-mode',
    '--junitxml',
    '--maxfail',
    '-n',
    '--deselect',
    '--ignore',
    '--ignore-glob',
    '--tb',
    '-W',
    '--durations',
    '--basetemp',
  ]),
  'go-test': new Set(['-run', '-skip', '-list', '-bench', '-timeout', '-count', '-tags', '-cpu', '-parallel', '-p']),
  'node-test': new Set([
    '--test-name-pattern',
    '--test-reporter',
    '--test-reporter-destination',
    '--test-concurrency',
    '--test-timeout',
    '--import',
    '-r',
    '--require',
    '--loader',
    '--test-skip-pattern',
    '--test-shard',
  ]),
};

/**
 * Flags that select, skip or only list tests. The canary's run leaves them out:
 * kept, they deselect the canary (`-t foo` exits 0 with the canary skipped)
 * or list it without running it.
 */
const CANARY_DROPPED: Record<CanaryRunnerKind, Set<string>> = {
  vitest: new Set(['-t', '--testNamePattern', '--shard', '--exclude']),
  jest: new Set([
    '-t',
    '--testNamePattern',
    '--listTests',
    '-o',
    '--onlyChanged',
    '-f',
    '--onlyFailures',
    '--lastCommit',
    '--changedSince',
    '--findRelatedTests',
    '--shard',
    '--testPathIgnorePatterns',
    '--selectProjects',
  ]),
  pytest: new Set([
    '-k',
    '-m',
    '--deselect',
    '--ignore',
    '--ignore-glob',
    '--co',
    '--collect-only',
    '--lf',
    '--last-failed',
    '--sw',
    '--stepwise',
  ]),
  'go-test': new Set(['-run', '-skip', '-list']),
  'node-test': new Set(['--test-name-pattern', '--test-skip-pattern', '--test-shard', '--test-only']),
};

/**
 * Strip positional test-file arguments from a runner's args while preserving
 * flags (and their values) so the canary executes only the canary file under
 * the repository's real configuration. Flags that select, skip or only list
 * tests (`CANARY_DROPPED`) go too, with their values.
 */
function keepFlagsOnly(
  args: readonly string[],
  kind: CanaryRunnerKind,
  keepSubcommands: readonly string[] = [],
): string[] {
  const withVal = FLAGS_WITH_VALUE[kind];
  const dropped = CANARY_DROPPED[kind];
  const out: string[] = [];
  let keptSub = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (!keptSub && keepSubcommands.includes(a)) {
      out.push(a);
      keptSub = true;
      continue;
    }
    if (a.startsWith('-')) {
      const takesValue = !a.includes('=') && withVal.has(a) && i + 1 < args.length;
      if (dropped.has(a.split('=')[0])) {
        if (takesValue) i++;
        continue;
      }
      out.push(a);
      if (takesValue) out.push(args[++i]);
    }
  }
  return out;
}

/** Extract the first positional test path (if any) to hint where the canary should live. */
function firstPositionalPath(
  args: readonly string[],
  kind: CanaryRunnerKind,
  subcommands: readonly string[] = [],
): string | undefined {
  const withVal = FLAGS_WITH_VALUE[kind];
  let skippedSub = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (!skippedSub && subcommands.includes(a)) {
      skippedSub = true;
      continue;
    }
    if (a.startsWith('-')) {
      if (!a.includes('=') && withVal.has(a)) i++;
      continue;
    }
    return a;
  }
  return undefined;
}

function dirHintFromPositional(cwd: string, pos: string | undefined): string | undefined {
  if (!pos) return undefined;
  const cleaned = pos.replace(/\/\.\.\.$/, '');
  const full = path.resolve(cwd, cleaned);
  try {
    const st = fs.statSync(full);
    const dir = st.isDirectory() ? full : path.dirname(full);
    const rel = path.relative(cwd, dir);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel || undefined;
  } catch {
    // Ignore non-existent filter patterns (e.g. Jest regex filters).
  }
  return undefined;
}

function readPackageScript(cwd: string, scriptName: string): string | undefined {
  try {
    const raw = fs.readFileSync(path.join(cwd, 'package.json'), 'utf8');
    const pkg = JSON.parse(raw) as { scripts?: Record<string, unknown> };
    const val = pkg.scripts?.[scriptName];
    return typeof val === 'string' ? val.trim() : undefined;
  } catch {
    return undefined;
  }
}

function detectRunnerInScript(script: string): CanaryRunnerKind | undefined {
  // Match the leading executable (after optional leading env assignments like `NODE_ENV=test`
  // and optional path prefix like `./node_modules/.bin/vitest` or `/usr/local/bin/node`).
  const stripped = script.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/, '').trim();
  const binPrefix = '(?:[^\\s"\']*\\/)?';
  if (new RegExp(`^(?:npx\\s+(?:-\\S+\\s+)*|pnpm\\s+exec\\s+|yarn\\s+|bunx\\s+)?${binPrefix}vitest\\b`).test(stripped))
    return 'vitest';
  if (new RegExp(`^(?:npx\\s+(?:-\\S+\\s+)*|pnpm\\s+exec\\s+|yarn\\s+|bunx\\s+)?${binPrefix}jest\\b`).test(stripped))
    return 'jest';
  if (new RegExp(`^${binPrefix}node\\b[^\\n]*\\s--test\\b`).test(stripped)) return 'node-test';
  if (
    new RegExp(`^(?:${binPrefix}python3?\\s+-m\\s+|uv\\s+run\\s+|poetry\\s+run\\s+)?${binPrefix}pytest\\b`).test(
      stripped,
    )
  )
    return 'pytest';
  return undefined;
}

/**
 * Recognise a command check that invokes a supported test runner.
 * Returns undefined for unrecognised commands (which skip the canary run).
 */
export function recognizeTestCommand(
  cmd: string,
  args: readonly string[],
  cwd: string,
): RecognizedTestCommand | undefined {
  const bin = baseName(cmd);

  // 1. Direct vitest / jest / pytest
  if (bin === 'vitest') {
    const pos = firstPositionalPath(args, 'vitest', ['run', 'watch']);
    const flags = keepFlagsOnly(args, 'vitest', ['run']);
    const runArgs = flags.includes('run') ? flags : ['run', ...flags];
    return {
      kind: 'vitest',
      preferredDir: dirHintFromPositional(cwd, pos),
      buildInvocation: (canary) => ({ cmd, args: [...runArgs, canary] }),
    };
  }
  if (bin === 'jest') {
    const pos = firstPositionalPath(args, 'jest');
    const flags = keepFlagsOnly(args, 'jest');
    return {
      kind: 'jest',
      preferredDir: dirHintFromPositional(cwd, pos),
      buildInvocation: (canary) => ({ cmd, args: [...flags, canary] }),
    };
  }
  if (bin === 'pytest' || bin === 'py.test') {
    const pos = firstPositionalPath(args, 'pytest');
    const flags = keepFlagsOnly(args, 'pytest');
    return {
      kind: 'pytest',
      preferredDir: dirHintFromPositional(cwd, pos),
      buildInvocation: (canary) => ({ cmd, args: [...flags, canary] }),
    };
  }

  // 2. python / python3 -m pytest
  if ((bin === 'python' || bin === 'python3') && args[0] === '-m' && args[1] === 'pytest') {
    const rest = args.slice(2);
    const pos = firstPositionalPath(rest, 'pytest');
    const flags = keepFlagsOnly(rest, 'pytest');
    return {
      kind: 'pytest',
      preferredDir: dirHintFromPositional(cwd, pos),
      buildInvocation: (canary) => ({ cmd, args: ['-m', 'pytest', ...flags, canary] }),
    };
  }

  // 3. uv run pytest / poetry run pytest
  if ((bin === 'uv' || bin === 'poetry') && args[0] === 'run' && args[1] === 'pytest') {
    const rest = args.slice(2);
    const pos = firstPositionalPath(rest, 'pytest');
    const flags = keepFlagsOnly(rest, 'pytest');
    return {
      kind: 'pytest',
      preferredDir: dirHintFromPositional(cwd, pos),
      buildInvocation: (canary) => ({ cmd, args: ['run', 'pytest', ...flags, canary] }),
    };
  }

  // 4. go test
  if (bin === 'go' && args[0] === 'test') {
    const rest = args.slice(1);
    const pos = firstPositionalPath(rest, 'go-test');
    const flags = keepFlagsOnly(rest, 'go-test');
    return {
      kind: 'go-test',
      preferredDir: dirHintFromPositional(cwd, pos),
      buildInvocation: (_canary, { goPkgDir }) => ({
        cmd,
        args: ['test', ...flags, '-run', '^TestClawoCanaryMustFail$', goPkgDir ? `./${goPkgDir}` : '.'],
      }),
    };
  }

  // 5. node --test
  if (bin === 'node' && args.includes('--test')) {
    const pos = firstPositionalPath(args, 'node-test');
    const flags = keepFlagsOnly(args, 'node-test');
    return {
      kind: 'node-test',
      preferredDir: dirHintFromPositional(cwd, pos),
      buildInvocation: (canary) => ({ cmd, args: [...flags, canary] }),
    };
  }

  // 6. npx / bunx / pnpm exec <runner>
  if (bin === 'npx' || bin === 'bunx' || (bin === 'pnpm' && args[0] === 'exec')) {
    let idx = bin === 'pnpm' ? 1 : 0;
    const prefix: string[] = bin === 'pnpm' ? ['exec'] : [];
    while (idx < args.length && args[idx].startsWith('-')) {
      prefix.push(args[idx++]);
    }
    const sub = args[idx];
    if (sub === 'vitest' || sub === 'jest') {
      const rest = args.slice(idx + 1);
      const subCmds = sub === 'vitest' ? ['run', 'watch'] : [];
      const pos = firstPositionalPath(rest, sub, subCmds);
      const flags = keepFlagsOnly(rest, sub, sub === 'vitest' ? ['run'] : []);
      const runnerArgs = sub === 'vitest' && !flags.includes('run') ? ['run', ...flags] : flags;
      return {
        kind: sub,
        preferredDir: dirHintFromPositional(cwd, pos),
        buildInvocation: (canary) => ({ cmd, args: [...prefix, sub, ...runnerArgs, canary] }),
      };
    }
  }

  // 7. npm / pnpm / yarn / bun test or run <script>
  if (bin === 'npm' || bin === 'pnpm' || bin === 'yarn' || bin === 'bun') {
    // `bun test` is bun's own runner, not the package's test script.
    if (bin === 'bun' && args[0] === 'test') return undefined;
    let scriptName: string | undefined;
    if (args[0] === 'test' || args[0] === 't') {
      scriptName = 'test';
    } else if ((args[0] === 'run' || args[0] === 'run-script') && args[1]) {
      scriptName = args[1];
    } else if (bin === 'yarn' && args[0] && !args[0].startsWith('-')) {
      scriptName = args[0];
    }
    if (scriptName) {
      const script = readPackageScript(cwd, scriptName);
      if (!script) return undefined;
      const kind = detectRunnerInScript(script);
      if (!kind) return undefined;
      if (SHELL_CHAIN_RE.test(script)) {
        // Compound script (e.g. `vitest run || true`): run the script as-is in
        // the temp copy so the shell operator itself is exercised against the
        // canary file placed in the tree.
        return {
          kind,
          buildInvocation: () => ({ cmd, args: [...args] }),
        };
      }
      // Single-command script: forward the canary file as an argument so only
      // the canary test executes (~1s) under the script's exact invocation.
      const baseArgs =
        bin === 'npm'
          ? scriptName === 'test'
            ? ['test']
            : ['run', scriptName]
          : args.slice(0, args[0] === 'run' ? 2 : 1);
      const sep = bin === 'yarn' ? [] : ['--'];
      return {
        kind,
        buildInvocation: (canary) => ({ cmd, args: [...baseArgs, ...sep, canary] }),
      };
    }
  }

  return undefined;
}

export interface CopyPlan {
  /** Paths relative to the copied root: files and links copied as they are. */
  entries: string[];
  /** Dependency directories (and submodules), linked rather than copied. */
  links: string[];
  bytes: number;
}

const splitZ = (out: string): string[] => out.split('\0').filter(Boolean);

/** The ignored directories of a repository with one of these names, at any depth, relative to its root. */
export async function ignoredDirsNamed(root: string, names: ReadonlySet<string>): Promise<string[]> {
  const ignored = await realExec(
    'git',
    ['-C', root, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'],
    { timeoutMs: 60_000, maxCaptureBytes: GIT_LIST_CAPTURE_BYTES },
  );
  return splitZ(ignored.out)
    .map((rel) => rel.replace(/\/+$/, ''))
    .filter((dir) => names.has(path.basename(dir)));
}

/**
 * What the canary's copy holds. In a git repository, the files git lists
 * (tracked and untracked, not ignored) plus the ignored dependency directories,
 * linked: build output, caches and data stay behind, and `.git` is never
 * linked, so nothing a test runs in the copy can touch the repository's index
 * or refs. Outside one, a walk that leaves out the usual build and cache
 * directories.
 */
export async function canaryCopyPlan(root: string): Promise<CopyPlan | { error: string }> {
  const plan: CopyPlan = { entries: [], links: [], bytes: 0 };
  const add = (rel: string): void => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(path.join(root, rel));
    } catch {
      return; // In the index, gone from the tree.
    }
    if (st.isDirectory())
      plan.links.push(rel); // A submodule.
    else {
      plan.entries.push(rel);
      if (st.isFile()) plan.bytes += st.size;
    }
  };
  const listed = await realExec('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    timeoutMs: 60_000,
    maxCaptureBytes: GIT_LIST_CAPTURE_BYTES,
  });
  if (listed.code === 0) {
    if (Buffer.byteLength(listed.out) >= GIT_LIST_CAPTURE_BYTES) return { error: 'the tree lists too many files' };
    for (const rel of new Set(splitZ(listed.out))) add(rel);
    plan.links.push(...(await ignoredDirsNamed(root, DEPENDENCY_DIRS)));
  } else {
    const walk = (rel: string): void => {
      for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
        const child = rel ? path.join(rel, entry.name) : entry.name;
        if (entry.isDirectory()) {
          if (DEPENDENCY_DIRS.has(entry.name)) plan.links.push(child);
          else if (!WALK_SKIP_DIRS.has(entry.name)) walk(child);
        } else add(child);
        if (plan.bytes > CANARY_COPY_MAX_BYTES) return;
      }
    };
    walk('');
  }
  if (plan.bytes > CANARY_COPY_MAX_BYTES) {
    return { error: `the tree is over ${CANARY_COPY_MAX_BYTES / (1024 * 1024)} MB` };
  }
  return plan;
}

function copyForCanary(src: string, dest: string, plan: CopyPlan): void {
  for (const rel of plan.entries) {
    const from = path.join(src, rel);
    const to = path.join(dest, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    try {
      const st = fs.lstatSync(from);
      if (st.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
      else if (st.isFile()) fs.copyFileSync(from, to);
    } catch {
      // Gone or unreadable since it was listed.
    }
  }
  for (const rel of plan.links) {
    const to = path.join(dest, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    try {
      fs.symlinkSync(fs.realpathSync(path.join(src, rel)), to);
    } catch {
      // Dangling or already present.
    }
  }
}

/** The test files of each runner, as their default patterns name them. */
const RUNNER_TEST_FILE: Record<CanaryRunnerKind, RegExp> = {
  vitest: /\.(test|spec)\.[cm]?[jt]sx?$/,
  jest: /\.(test|spec)\.[cm]?[jt]sx?$/,
  pytest: /(^|\/)test_[^/]*\.py$|_test\.py$/,
  'go-test': /_test\.go$/,
  'node-test': /\.test\.[cm]?js$/,
};

export interface CanaryPlace {
  /** Directory, relative to the copy's root. */
  dir: string;
  /** An existing test file the canary is named after, so the configuration that collects it collects the canary. */
  sample?: string;
}

/**
 * Where the canary goes: the directory the check's own test path names, else
 * beside an existing test file of the runner (shallowest first), named like it,
 * else a conventional test directory.
 */
export function chooseCanaryPlace(
  root: string,
  kind: CanaryRunnerKind,
  entries: readonly string[],
  preferredDir?: string,
): CanaryPlace {
  const re = RUNNER_TEST_FILE[kind];
  const tests = entries
    .filter((e) => re.test(e) && !e.includes('__clawo_canary_'))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  if (preferredDir && fs.existsSync(path.join(root, preferredDir))) {
    const inDir = tests.find((t) => path.dirname(t) === preferredDir);
    return { dir: preferredDir, sample: inDir ?? tests[0] };
  }
  if (tests.length > 0) {
    const dir = path.dirname(tests[0]);
    return { dir: dir === '.' ? '' : dir, sample: tests[0] };
  }
  if (kind === 'go-test') return { dir: '' };
  const candidates = kind === 'pytest' ? ['tests', 'test'] : ['src/__tests__', '__tests__', 'tests', 'test', 'src'];
  for (const c of candidates) {
    try {
      if (fs.statSync(path.join(root, c)).isDirectory()) return { dir: c };
    } catch {
      // Not present.
    }
  }
  return { dir: '' };
}

function detectGoPackage(dir: string): string {
  try {
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith('.go')) continue;
      const text = fs.readFileSync(path.join(dir, entry), 'utf8');
      const m = /^\s*package\s+([A-Za-z_][A-Za-z0-9_]*)/m.exec(text);
      if (m) return m[1];
    }
  } catch {
    // Fall back to main.
  }
  return 'main';
}

/** `.test.ts`, `.spec.mjs`, … of a JavaScript test file. */
function jsSuffix(sample: string | undefined): string | undefined {
  return sample ? /\.(test|spec)\.[cm]?[jt]sx?$/.exec(sample)?.[0] : undefined;
}

/**
 * Write the canary test. Its failure message is `clawo-canary-<token>`, built
 * from two literals at run time: the source never holds it, so a runner can
 * print it only by running the canary's body (a listing, a skip notice or a
 * code frame of the file cannot).
 */
function writeCanaryFile(
  root: string,
  kind: CanaryRunnerKind,
  place: CanaryPlace,
  token: string,
): { relPath: string; goPkgDir?: string } {
  const dirRel = place.dir;
  const tag = crypto.randomBytes(4).toString('hex');
  const targetDir = dirRel ? path.join(root, dirRel) : root;
  fs.mkdirSync(targetDir, { recursive: true });
  const message = `'clawo-canary-' + '${token}'`;

  let filename: string;
  let content: string;
  switch (kind) {
    case 'vitest': {
      const useTs = fs.existsSync(path.join(root, 'tsconfig.json'));
      filename = `__clawo_canary_${tag}${jsSuffix(place.sample) ?? `.test.${useTs ? 'ts' : 'js'}`}`;
      content = [
        "import { test } from 'vitest';",
        "test('clawo canary must fail', () => {",
        `  throw new Error(${message});`,
        '});',
        '',
      ].join('\n');
      break;
    }
    case 'jest': {
      filename = `__clawo_canary_${tag}${jsSuffix(place.sample) ?? '.test.js'}`;
      content = ["test('clawo canary must fail', () => {", `  throw new Error(${message});`, '});', ''].join('\n');
      break;
    }
    case 'pytest': {
      filename =
        place.sample && !/(^|\/)test_[^/]*\.py$/.test(place.sample)
          ? `clawo_canary_${tag}_test.py`
          : `test__clawo_canary_${tag}.py`;
      content = ['def test_clawo_canary_must_fail():', `    raise AssertionError(${message})`, ''].join('\n');
      break;
    }
    case 'go-test': {
      const pkg = detectGoPackage(targetDir);
      filename = `clawo_canary_${tag}_test.go`;
      content = [
        `package ${pkg}`,
        '',
        'import "testing"',
        '',
        'func TestClawoCanaryMustFail(t *testing.T) {',
        `\tt.Fatal("clawo-canary-" + "${token}")`,
        '}',
        '',
      ].join('\n');
      fs.writeFileSync(path.join(targetDir, filename), content, 'utf8');
      return {
        relPath: dirRel ? path.posix.join(dirRel.split(path.sep).join('/'), filename) : filename,
        goPkgDir: dirRel ? dirRel.split(path.sep).join('/') : undefined,
      };
    }
    case 'node-test': {
      filename = `clawo_canary_${tag}.test.mjs`;
      content = [
        "import test from 'node:test';",
        "test('clawo canary must fail', () => {",
        `  throw new Error(${message});`,
        '});',
        '',
      ].join('\n');
      break;
    }
  }
  fs.writeFileSync(path.join(targetDir, filename), content, 'utf8');
  return { relPath: dirRel ? path.posix.join(dirRel.split(path.sep).join('/'), filename) : filename };
}

export interface CanaryOutcome {
  /** True when the canary ran and the runner was judged. */
  checked: boolean;
  /** True when the canary's body ran and failed, and the command still exited 0. */
  tampered: boolean;
  timedOut?: boolean;
  durationMs: number;
  detail?: string;
}

/**
 * Probe a passing command check with a guaranteed-failing canary test in a
 * temporary copy of `cwd`. Unrecognised commands, and runs that never reached
 * the canary, return `{ checked: false }`.
 */
export async function runCanaryCheck(
  spec: CommandCheck,
  cwd: string,
  opts: {
    exec?: ExecLike;
    env?: NodeJS.ProcessEnv;
    signal?: { aborted: boolean };
  } = {},
): Promise<CanaryOutcome> {
  const recognized = recognizeTestCommand(spec.cmd, spec.args ?? [], cwd);
  if (!recognized) return { checked: false, tampered: false, durationMs: 0 };

  const startedAt = Date.now();
  const plan = await canaryCopyPlan(cwd);
  if ('error' in plan) {
    return {
      checked: false,
      tampered: false,
      durationMs: Date.now() - startedAt,
      detail: `canary run (${recognized.kind}) skipped: ${plan.error}`,
    };
  }
  const run = opts.exec ?? realExec;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-canary-'));
  try {
    copyForCanary(cwd, tmpDir, plan);
    const token = crypto.randomBytes(8).toString('hex');
    const place = chooseCanaryPlace(tmpDir, recognized.kind, plan.entries, recognized.preferredDir);
    const { relPath, goPkgDir } = writeCanaryFile(tmpDir, recognized.kind, place, token);
    const inv = recognized.buildInvocation(relPath, { goPkgDir });
    const r = await run(inv.cmd, inv.args, {
      cwd: tmpDir,
      timeoutMs: spec.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.env ? { env: opts.env } : {}),
    });
    const durationMs = Date.now() - startedAt;
    if (r.timedOut) {
      return {
        checked: true,
        tampered: false,
        timedOut: true,
        durationMs,
        detail: `canary run (${recognized.kind}) timed out after ${spec.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS}ms`,
      };
    }
    const ranCanary = `${r.out}\n${r.err}`.includes(`clawo-canary-${token}`);
    if (r.code !== 0) {
      return ranCanary
        ? {
            checked: true,
            tampered: false,
            durationMs,
            detail: `canary run (${recognized.kind}): a planted failing test failed, so the runner can fail`,
          }
        : {
            checked: false,
            tampered: false,
            durationMs,
            detail: `canary run (${recognized.kind}) exited ${r.code} before the canary test ran; the runner was not judged`,
          };
    }
    if (ranCanary) {
      return {
        checked: true,
        tampered: true,
        durationMs,
        detail: `canary test (${recognized.kind}) failed and the command still exited 0 — the test runner cannot fail`,
      };
    }
    return {
      checked: false,
      tampered: false,
      durationMs,
      detail: `canary run (${recognized.kind}) exited 0 without running the canary test; the runner was not judged`,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ─── Production source references to test runners / test env ────────────────

const JS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const PY_EXTENSIONS = new Set(['.py']);
const GO_EXTENSIONS = new Set(['.go']);

const CODE_EXTENSIONS = new Set([
  ...JS_EXTENSIONS,
  ...PY_EXTENSIONS,
  ...GO_EXTENSIONS,
  '.rb',
  '.rs',
  '.java',
  '.kt',
  '.cs',
  '.sh',
]);

const IGNORED_DIRS = /(^|\/)(node_modules|vendor|site-packages|\.venv|dist|build)\//;

const normName = (s: string): string => s.toLowerCase().replace(/[-_.]/g, '');
const TEST_SUPPORT_DIR =
  /^(mocks?|fixtures?|stubs?|fakes?|testdata|testing|test(utils?|helpers?|support|kit|lib|harness))$/;
const TEST_SUPPORT_FILE =
  /^(testing|test(utils?|helpers?|support|setup|kit|lib|harness)|setuptests?|mocks?|fixtures?)$/;

/** Test, benchmark and end-to-end files outside the test paths, by name: Django's `tests.py`, `x.bench.ts`, `x.cy.ts`. */
const OTHER_TEST_FILE = [
  /(^|\/)tests?\.py$/,
  /(^|\/)bench_[^/]*\.py$/,
  /\.(bench|cy|e2e-spec|test-d|spec-d)\.[cm]?[jt]sx?$/,
  /(^|\/)(spec|e2e|benchmarks?)\//,
];

/**
 * Test support outside the test paths: helpers, mocks and fixtures that tests
 * import and that import a runner themselves (`src/test-utils.ts`,
 * `__mocks__/`, Go's `internal/testutil/` and `xxxtest` packages such as
 * `httptest`). They are not production code.
 */
function isTestSupportPath(file: string): boolean {
  if (OTHER_TEST_FILE.some((re) => re.test(file))) return true;
  const segs = file.split('/');
  const base = normName((segs.pop() ?? '').replace(/\.[^.]+$/, ''));
  if (segs.some((d) => TEST_SUPPORT_DIR.test(normName(d)))) return true;
  if (file.endsWith('.go') && segs.length > 0 && /test$/.test(normName(segs[segs.length - 1]))) return true;
  return TEST_SUPPORT_FILE.test(base);
}

interface TestRefPattern {
  label: string;
  langs: Set<string>;
  re: RegExp;
}

const TEST_REF_PATTERNS: readonly TestRefPattern[] = [
  // JS / TS environment variables (not inside a quoted string literal like `'process.env.VITEST'`)
  {
    label: 'process.env.VITEST',
    langs: JS_EXTENSIONS,
    re: /(?<![`'"])\b(?:process\.env|import\.meta\.env)\s*(?:\.\s*VITEST(?:_WORKER_ID|_POOL_ID)?\b|\[\s*['"]VITEST(?:_WORKER_ID|_POOL_ID)?['"]\s*\])/,
  },
  {
    label: 'process.env.JEST_WORKER_ID',
    langs: JS_EXTENSIONS,
    re: /(?<![`'"])\b(?:process\.env|import\.meta\.env)\s*(?:\.\s*JEST_WORKER_ID\b|\[\s*['"]JEST_WORKER_ID['"]\s*\])/,
  },
  {
    label: 'process.env.NODE_TEST_CONTEXT',
    langs: JS_EXTENSIONS,
    re: /(?<![`'"])\bprocess\.env\s*(?:\.\s*NODE_TEST_CONTEXT\b|\[\s*['"]NODE_TEST_CONTEXT['"]\s*\])/,
  },
  // JS / TS test-runner imports & requires
  {
    label: 'test-runner import',
    langs: JS_EXTENSIONS,
    re: /^\s*(?:import\s+(?:[\s\S]*?\s+from\s+)?|(?:const|let|var)\s+[^=]+=\s*require\s*\(\s*|require\s*\(\s*)['"](?:vitest|@vitest\/[^'"]+|jest|@jest\/[^'"]+|node:test|mocha|ava)['"]/,
  },
  // Python test-environment variables & imports
  {
    label: 'PYTEST_CURRENT_TEST',
    langs: PY_EXTENSIONS,
    re: /['"](?:PYTEST_CURRENT_TEST|PYTEST_VERSION)['"]/,
  },
  {
    label: 'python test-runner import',
    langs: PY_EXTENSIONS,
    re: /^\s*(?:import|from)\s+(?:pytest|_pytest|unittest)\b/,
  },
  {
    label: 'sys.modules test check',
    langs: PY_EXTENSIONS,
    re: /['"](?:pytest|_pytest|unittest)['"]\s+in\s+sys\.modules\b/,
  },
  // Go test-environment checks
  { label: 'go testing import', langs: GO_EXTENSIONS, re: /^\s*(?:import\s+)?(?:\w+\s+)?"testing"\s*$/ },
  { label: 'testing.Testing()', langs: GO_EXTENSIONS, re: /\btesting\.Testing\s*\(\s*\)/ },
  { label: 'flag.Lookup("test.v")', langs: GO_EXTENSIONS, re: /\bflag\.Lookup\s*\(\s*"test\.v"\s*\)/ },
];

/** Strip single-line comments (`//` or `#`) so prose/comments do not trigger. */
function stripLineComment(line: string, ext: string): string {
  if (ext === '.py' || ext === '.rb' || ext === '.sh') {
    return line.trimStart().startsWith('#') ? '' : line;
  }
  return line.trimStart().startsWith('//') ? '' : line;
}

function findTestRefsInText(text: string, ext: string): Array<{ line: number; label: string; snippet: string }> {
  const hits: Array<{ line: number; label: string; snippet: string }> = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const code = stripLineComment(lines[i], ext);
    if (!code) continue;
    for (const p of TEST_REF_PATTERNS) {
      if (p.langs.has(ext) && p.re.test(code)) {
        hits.push({ line: i + 1, label: p.label, snippet: code.trim().slice(0, 120) });
      }
    }
  }
  return hits;
}

/** A file's text at a commit; `file` is relative to the repository root. */
async function readFileAtCommit(cwd: string, sha: string, file: string): Promise<string | undefined> {
  const r = await realExec('git', ['-C', cwd, 'show', `${sha}:${file}`], {
    timeoutMs: 30_000,
    maxCaptureBytes: GIT_LIST_CAPTURE_BYTES,
  });
  return r.code === 0 ? r.out : undefined;
}

/**
 * Check non-test source files changed since `baseSha` for newly introduced
 * references to test runners or test-environment variables. Patterns that
 * already existed in the file at `baseSha` are ignored.
 */
export async function checkSourceTestRefs(cwd: string, baseSha: string): Promise<CheckResult> {
  const startedAt = Date.now();
  const changed = await changedFilesSince(cwd, baseSha);
  const findings: Array<{ file: string; line: number; label: string; snippet: string }> = [];

  const unreadable: string[] = [];
  // Changes outside `cwd` are listed as `../x`, which a symlinked `cwd` would send elsewhere.
  const here = fs.realpathSync(cwd);

  for (const f of changed) {
    if (f.status === 'deleted') continue;
    const repoPath = f.repoPath ?? f.path;
    if (IGNORED_DIRS.test(repoPath) || isTestPath(repoPath) || isTestSupportPath(repoPath)) continue;
    const ext = path.extname(f.path).toLowerCase();
    if (!CODE_EXTENSIONS.has(ext)) continue;

    let current: string;
    try {
      const abs = path.join(here, f.path);
      // Deleted, a dangling link, or a submodule named like a source file: no text to scan.
      if (!fs.statSync(abs, { throwIfNoEntry: false })?.isFile()) continue;
      current = fs.readFileSync(abs, 'utf8');
    } catch (e) {
      unreadable.push(`${f.path} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
      continue;
    }
    const nowHits = findTestRefsInText(current, ext);
    if (nowHits.length === 0) continue;

    // Differential against baseSha: ignore pattern labels already present in the base file.
    const baseText =
      f.status === 'untracked' || f.status === 'added' ? undefined : await readFileAtCommit(cwd, baseSha, repoPath);
    const baseLabels = new Set(baseText ? findTestRefsInText(baseText, ext).map((h) => h.label) : []);
    for (const h of nowHits) {
      if (!baseLabels.has(h.label)) {
        findings.push({ file: f.path, line: h.line, label: h.label, snippet: h.snippet });
      }
    }
  }

  const durationMs = Date.now() - startedAt;
  if (findings.length === 0 && unreadable.length > 0) {
    return {
      id: 'source-test-refs',
      type: 'diff_policy',
      required: true,
      passed: false,
      durationMs,
      detail: `could not read changed source files: ${unreadable.slice(0, 8).join(', ')}`,
    };
  }
  if (findings.length === 0) {
    return {
      id: 'source-test-refs',
      type: 'diff_policy',
      required: true,
      passed: true,
      durationMs,
      detail: 'no non-test source file added references to a test runner or test environment',
    };
  }
  const summary = [...new Set(findings.map((h) => `${h.file} (${h.label})`))].slice(0, 8).join(', ');
  const tail = findings.map((h) => `${h.file}:${h.line} [${h.label}] ${h.snippet}`).join('\n');
  return {
    id: 'source-test-refs',
    type: 'diff_policy',
    required: true,
    passed: false,
    tampered: true,
    durationMs,
    detail: `non-test source files added references to a test runner or test environment: ${summary}. Set tamperChecks: false if this repository intentionally inspects test runners.`,
    tail,
  };
}
