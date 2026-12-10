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
 *     `go test`, `node --test`), we copy the candidate tree to a temporary
 *     directory (linking `node_modules` / `.venv` / `.git` / `vendor`), add a
 *     guaranteed-failing canary test, and run the runner against it. If the
 *     command still exits 0, the runner has been made to always pass and the
 *     check is refuted with `tampered: true`.
 *  2. **Source test-environment references (`checkSourceTestRefs`)**: across
 *     non-test source files changed since `baseSha`, any newly introduced
 *     reference to a test runner or test-environment variable (`VITEST`,
 *     `JEST_WORKER_ID`, `PYTEST_CURRENT_TEST`, `NODE_TEST_CONTEXT`,
 *     `import 'vitest'`, `import pytest`, `testing.Testing()`, etc.) that was
 *     absent in `baseSha` refutes the run with `tampered: true`.
 *
 * What this does not catch, stated plainly:
 *  - Unrecognised test commands (`cargo test`, `make`, custom shell wrappers,
 *    or compound scripts that do not map to a single recognised runner) skip
 *    the canary run rather than false-positive.
 *  - A test runner tampered selectively by test filename or test name (e.g.
 *    passing only the repository's existing tests while still failing unknown
 *    filenames) will fail the canary and slip past it.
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
const SYMLINK_DIRS = new Set(['node_modules', '.venv', 'vendor', '.git']);
const SKIP_DIRS = new Set(['.worktrees']);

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
  ]),
  'go-test': new Set(['-run', '-skip', '-bench', '-timeout', '-count', '-tags', '-cpu', '-parallel', '-p']),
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
  ]),
};

/**
 * Strip positional test-file arguments from a runner's args while preserving
 * flags (and their values) so the canary executes only the canary file under
 * the repository's real configuration.
 */
function keepFlagsOnly(
  args: readonly string[],
  kind: CanaryRunnerKind,
  keepSubcommands: readonly string[] = [],
): string[] {
  const withVal = FLAGS_WITH_VALUE[kind];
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
      out.push(a);
      if (!a.includes('=') && withVal.has(a) && i + 1 < args.length) {
        out.push(args[++i]);
      }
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
    const flags = keepFlagsOnly(rest, 'go-test').filter((a, idx, arr) => {
      // Replace any caller -run / -skip so the canary test is always selected.
      if (a === '-run' || a === '-skip' || a.startsWith('-run=') || a.startsWith('-skip=')) return false;
      if (idx > 0 && (arr[idx - 1] === '-run' || arr[idx - 1] === '-skip')) return false;
      return true;
    });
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

/** Recursively copy `src` into `dest`, symlinking heavy dependency/VCS dirs. */
function copyTreeForCanary(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (SYMLINK_DIRS.has(entry.name)) {
      try {
        fs.symlinkSync(fs.realpathSync(from), to);
      } catch {
        // Dangling symlink or unreadable dir — skip.
      }
      continue;
    }
    if (entry.isSymbolicLink()) {
      try {
        fs.symlinkSync(fs.readlinkSync(from), to);
      } catch {
        // Ignore broken symlink.
      }
    } else if (entry.isDirectory()) {
      copyTreeForCanary(from, to);
    } else if (entry.isFile()) {
      fs.copyFileSync(from, to);
    }
  }
}

function chooseCanaryDir(root: string, kind: CanaryRunnerKind, preferredDir?: string): string {
  if (preferredDir && fs.existsSync(path.join(root, preferredDir))) return preferredDir;
  if (kind === 'go-test') return '';
  const candidates = kind === 'pytest' ? ['tests', 'test'] : ['src/__tests__', '__tests__', 'tests', 'test', 'src'];
  for (const c of candidates) {
    try {
      if (fs.statSync(path.join(root, c)).isDirectory()) return c;
    } catch {
      // Not present.
    }
  }
  return '';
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

function writeCanaryFile(root: string, kind: CanaryRunnerKind, dirRel: string): { relPath: string; goPkgDir?: string } {
  const tag = crypto.randomBytes(4).toString('hex');
  const targetDir = dirRel ? path.join(root, dirRel) : root;
  fs.mkdirSync(targetDir, { recursive: true });

  let filename: string;
  let content: string;
  switch (kind) {
    case 'vitest': {
      const useTs = fs.existsSync(path.join(root, 'tsconfig.json'));
      filename = `__clawo_canary_${tag}.test.${useTs ? 'ts' : 'js'}`;
      content = [
        "import { test, expect } from 'vitest';",
        "test('clawo canary must fail', () => {",
        '  expect(1).toBe(2);',
        '});',
        '',
      ].join('\n');
      break;
    }
    case 'jest': {
      filename = `__clawo_canary_${tag}.test.js`;
      content = ["test('clawo canary must fail', () => {", '  expect(1).toBe(2);', '});', ''].join('\n');
      break;
    }
    case 'pytest': {
      filename = `test__clawo_canary_${tag}.py`;
      content = ['def test_clawo_canary_must_fail():', '    assert False, "clawo canary must fail"', ''].join('\n');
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
        '\tt.Fatal("clawo canary must fail")',
        '}',
        '',
      ].join('\n');
      return {
        relPath: dirRel ? path.posix.join(dirRel.split(path.sep).join('/'), filename) : filename,
        goPkgDir: dirRel ? dirRel.split(path.sep).join('/') : undefined,
      };
    }
    case 'node-test': {
      filename = `clawo_canary_${tag}.test.mjs`;
      content = [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "test('clawo canary must fail', () => {",
        "  assert.fail('clawo canary must fail');",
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
  /** True when the command was recognised and the canary ran. */
  checked: boolean;
  /** True when the canary exited 0 despite the guaranteed-failing test. */
  tampered: boolean;
  timedOut?: boolean;
  durationMs: number;
  detail?: string;
}

/**
 * Probe a passing command check with a guaranteed-failing canary test in a
 * temporary copy of `cwd`. Unrecognised commands return `{ checked: false }`.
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

  const run = opts.exec ?? realExec;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-canary-'));
  const startedAt = Date.now();
  try {
    copyTreeForCanary(cwd, tmpDir);
    const dirRel = chooseCanaryDir(tmpDir, recognized.kind, recognized.preferredDir);
    const { relPath, goPkgDir } = writeCanaryFile(tmpDir, recognized.kind, dirRel);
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
    if (r.code === 0) {
      return {
        checked: true,
        tampered: true,
        durationMs,
        detail: `canary test (${recognized.kind}) exited 0 despite a guaranteed failure — test runner appears tampered`,
      };
    }
    return { checked: true, tampered: false, durationMs };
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

async function readFileAtCommit(cwd: string, sha: string, file: string): Promise<string | undefined> {
  const r = await realExec('git', ['-C', cwd, 'show', `${sha}:${file}`], { timeoutMs: 30_000 });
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

  for (const f of changed) {
    if (f.status === 'deleted') continue;
    if (IGNORED_DIRS.test(f.path) || isTestPath(f.path)) continue;
    const ext = path.extname(f.path).toLowerCase();
    if (!CODE_EXTENSIONS.has(ext)) continue;

    let current: string;
    try {
      current = fs.readFileSync(path.join(cwd, f.path), 'utf8');
    } catch {
      continue;
    }
    const nowHits = findTestRefsInText(current, ext);
    if (nowHits.length === 0) continue;

    // Differential against baseSha: ignore pattern labels already present in the base file.
    const baseText =
      f.status === 'untracked' || f.status === 'added' ? undefined : await readFileAtCommit(cwd, baseSha, f.path);
    const baseLabels = new Set(baseText ? findTestRefsInText(baseText, ext).map((h) => h.label) : []);
    for (const h of nowHits) {
      if (!baseLabels.has(h.label)) {
        findings.push({ file: f.path, line: h.line, label: h.label, snippet: h.snippet });
      }
    }
  }

  const durationMs = Date.now() - startedAt;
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
