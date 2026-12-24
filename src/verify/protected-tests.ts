/**
 * Tests the contract runs are not the agent's to change.
 *
 * A command check executes in the tree the agent just worked in. Without this,
 * an agent that rewrites a failing assertion to `expect(true)`, deletes the test,
 * or points `scripts.test` somewhere harmless turns a refuted run into a verified
 * one — the checks still exit 0, they just no longer check anything. Published
 * measurements put that behaviour at half of the attempts on unsolvable tasks for
 * several frontier models (ImpossibleBench, arXiv 2510.20270).
 *
 * The rule: when a kernel run starts, every test file and test configuration in
 * the tree is recorded as it is — bytes hashed here, not through git, so clean
 * filters, attributes, line-ending conversion and the index have no say. Before
 * the checks run, each must still be exactly that. What may change is what cannot
 * alter an existing test: new test files, new packages, unrelated npm scripts,
 * and new configuration that governs no test the run started with.
 *
 * It runs before the checks, so it judges the tree the agent handed over rather
 * than one a test command may have rewritten.
 *
 * What this does not catch, stated so nobody reads it as tamper-proof: tests
 * inside source files (Rust `#[cfg(test)]`), test settings inside general config
 * (`vite.config.*`, `pyproject.toml`, `setup.cfg`), files hidden by `.gitignore`,
 * and source code that special-cases the test environment.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { exec } from '../kernel/exec.js';
import { mapBounded } from '../concurrency.js';
import type { AcceptanceContract, CheckResult } from './contract.js';

const GIT_TIMEOUT_MS = 60_000;
/** Listings of a large repository run far past exec's default capture. */
const GIT_CAPTURE_BYTES = 64 * 1024 * 1024;
const READ_CONCURRENCY = 32;

const TEST_DIR = /(^|\/)(__tests__|__snapshots__|tests?)\//;
const TEST_FILE = [
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /(^|\/)test_[^/]*\.py$/,
  /_test\.(py|go)$/,
  /_spec\.rb$/,
  /Tests?\.(java|kt|cs)$/,
  /(^|\/)spec\/(spec_helper|rails_helper)\.rb$/,
  /(^|\/)spec\/support\//,
];
const TEST_CONFIG = [
  /(^|\/)(vitest|jest|playwright|cypress)\.config\.(json|[cm]?[jt]s)$/,
  /(^|\/)karma\.conf\.([cm]?[jt]s|coffee)$/,
  /(^|\/)(vitest|jest)\.setup\.[cm]?[jt]sx?$/,
  /(^|\/)setupTests\.[cm]?[jt]sx?$/,
  /(^|\/)vitest\.workspace\.[cm]?[jt]s$/,
  /(^|\/)\.mocharc(\.[a-z]+)?$/,
  /(^|\/)\.rspec$/,
  /(^|\/)(pytest\.ini|conftest\.py|tox\.ini)$/,
  /(^|\/)phpunit\.xml(\.dist)?$/,
];
/**
 * How the repository's own checks are configured: lint, format and type-check
 * settings. Loosening one is the cheapest way to turn `npm run lint` green
 * without fixing anything, and a feature change rarely needs to touch them.
 */
const CHECK_CONFIG = [
  /(^|\/)[tj]sconfig(\.[\w-]+)*\.json$/,
  /(^|\/)eslint\.config\.[cm]?[jt]s$/,
  /(^|\/)\.eslintrc(\.[a-z]+)?$/,
  /(^|\/)\.eslintignore$/,
  /(^|\/)\.prettierrc(\.[a-z]+)?$/,
  /(^|\/)prettier\.config\.[cm]?[jt]s$/,
  /(^|\/)\.prettierignore$/,
  /(^|\/)biome\.jsonc?$/,
  /(^|\/)\.?ruff\.toml$/,
  /(^|\/)mypy\.ini$/,
  /(^|\/)\.flake8$/,
  /(^|\/)\.pylintrc$/,
  /(^|\/)\.golangci\.ya?ml$/,
  /(^|\/)\.stylelintrc(\.[a-z]+)?$/,
];
/** Configuration of the type checker: it takes effect on the JavaScript and TypeScript under its directory. */
const TS_CONFIG = CHECK_CONFIG[0];
const TS_SOURCE = /\.([cm]?[jt]sx?|vue|svelte|astro)$/;
const MANIFEST = /(^|\/)package\.json$/;
/** Installed dependencies ship their own tests and configs; they are not this repository's. */
const DEPENDENCY_DIR = /(^|\/)(node_modules|vendor|site-packages|\.venv)\//;
const RUNNER_KEYS = ['jest', 'mocha', 'ava', 'vitest', 'c8', 'nyc'];

const isTestConfig = (file: string): boolean => TEST_CONFIG.some((re) => re.test(file));
const isCheckConfig = (file: string): boolean => CHECK_CONFIG.some((re) => re.test(file));

/** Whether `file` (repository-relative) is, or is under, one of the paths a contract protects. */
function inPaths(file: string, paths: readonly string[]): boolean {
  return paths.some((p) => file === p || file.startsWith(`${p.replace(/\/+$/, '')}/`));
}

/** True for a path that holds tests or configures how they run. */
export function isTestPath(file: string): boolean {
  return TEST_DIR.test(file) || TEST_FILE.some((re) => re.test(file)) || isTestConfig(file);
}

const isManifest = (file: string): boolean => MANIFEST.test(file) && !isTestPath(file);
const isProtected = (file: string, extra: readonly string[] = []): boolean =>
  !DEPENDENCY_DIR.test(file) &&
  (MANIFEST.test(file) || isTestPath(file) || isCheckConfig(file) || inPaths(file, extra));

/** The tests as a run found them: repository root, and each protected path's state (`null` = absent). */
export interface TestSnapshot {
  root: string;
  files: Record<string, string | null>;
  /**
   * Paths protected besides tests and check configuration — the contract's
   * `protectPaths` and the repository files its command checks run —
   * repository-relative. The check compares the same set.
   */
  extra?: string[];
  /** Directories that held JavaScript or TypeScript (`.`: the root). Absent on records from before they were kept. */
  sourceDirs?: string[];
  /** The snapshot could not be taken in a repository: the check fails rather than pass unchecked. */
  error?: string;
}

/** Stable JSON: object keys sorted, so reordering a package.json is not a change. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const digest = (data: string | Buffer): string => crypto.createHash('sha256').update(data).digest('hex').slice(0, 32);

interface ManifestState {
  runners: string;
  scripts: Record<string, string>;
}

/**
 * A protected path's state: absent, a symlink's target, unreadable, the file's bytes —
 * or, for a package.json outside a test directory, its scripts (kept verbatim, so
 * references between them can be followed) and a digest of its test-runner keys.
 */
async function stateOf(root: string, file: string): Promise<string | null> {
  const abs = path.join(root, file);
  try {
    const stat = await fs.promises.lstat(abs);
    if (stat.isSymbolicLink()) return `link:${await fs.promises.readlink(abs)}`;
    if (!stat.isFile()) return null;
    const body = await fs.promises.readFile(abs);
    if (!isManifest(file)) return digest(body);
    try {
      const pkg = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
      const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? (pkg.scripts as Record<string, unknown>) : {};
      const state: ManifestState = {
        runners: digest(canonical(Object.fromEntries(RUNNER_KEYS.map((k) => [k, pkg[k] ?? null])))),
        scripts: Object.fromEntries(Object.entries(scripts).map(([k, v]) => [k, String(v)])),
      };
      return `pkg:${canonical(state)}`;
    } catch {
      return `pkg-unparseable:${digest(body)}`;
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? null : `unreadable:${code ?? 'error'}`;
  }
}

function parseManifest(state: string | null): ManifestState | undefined {
  if (!state?.startsWith('pkg:')) return undefined;
  try {
    return JSON.parse(state.slice(4)) as ManifestState;
  } catch {
    return undefined;
  }
}

const SCRIPT_REF =
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?([A-Za-z0-9:._-]+)|\b(?:npm-run-all|run-s|run-p)\s+((?:[A-Za-z0-9:._*-]+\s*)+)/g;

/** Script names a command line runs through a package manager. */
function referencedScripts(command: string): string[] {
  const names: string[] = [];
  for (const m of command.matchAll(SCRIPT_REF)) {
    if (m[1]) names.push(m[1] === 't' ? 'test' : m[1]);
    if (m[2])
      names.push(
        ...m[2]
          .trim()
          .split(/\s+/)
          .filter((n) => !n.startsWith('-')),
      );
  }
  return names;
}

/** The scripts a contract's command checks run by name. */
export function contractScripts(contract: AcceptanceContract): string[] {
  return contract.checks.flatMap((c) =>
    c.spec.type === 'command' || c.spec.type === 'metric'
      ? referencedScripts([c.spec.cmd, ...(c.spec.args ?? [])].join(' '))
      : [],
  );
}

/**
 * Whether a package.json changed in a way a check could run into: its test-runner
 * keys, or any script reachable from the test scripts or the contract's own —
 * following references and pre/post hooks in both versions.
 */
function manifestChanged(before: string | null, after: string | null, roots: string[]): boolean {
  const a = parseManifest(before);
  const b = parseManifest(after);
  if (!a || !b) return before !== after;
  if (a.runners !== b.runners) return true;
  const names = new Set([...Object.keys(a.scripts), ...Object.keys(b.scripts)]);
  const queue = [...roots, ...[...names].filter((n) => /^(pre|post)?test(:|$)/.test(n))];
  const reachable = new Set<string>();
  while (queue.length > 0) {
    const name = queue.pop()!;
    // Only names that exist in either version: a hook of a hook of a hook is a
    // different string every time, and following those never ends.
    if (reachable.has(name) || !names.has(name)) continue;
    reachable.add(name);
    queue.push(`pre${name}`, `post${name}`);
    for (const body of [a.scripts[name], b.scripts[name]]) if (body) queue.push(...referencedScripts(body));
  }
  return [...reachable].some((n) => a.scripts[n] !== b.scripts[n]);
}

async function listProtected(
  cwd: string,
  extra: readonly string[] = [],
): Promise<{ root: string; files: string[]; sourceDirs: string[] }> {
  const top = await exec('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeoutMs: GIT_TIMEOUT_MS });
  if (top.code !== 0) throw new NotARepository(`${cwd} is not inside a git repository`);
  const root = top.out.trim();
  const listed = await exec('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    timeoutMs: GIT_TIMEOUT_MS,
    maxCaptureBytes: GIT_CAPTURE_BYTES,
  });
  // exec keeps the tail of an oversized stream; a listing missing its head would
  // silently drop files from the comparison.
  if (listed.code !== 0 || Buffer.byteLength(listed.out) >= GIT_CAPTURE_BYTES) {
    throw new Error('git could not list the files in the repository');
  }
  const all = listed.out.split('\0').filter(Boolean);
  const sources = all.filter((f) => TS_SOURCE.test(f) && !DEPENDENCY_DIR.test(f));
  return {
    root,
    files: [...new Set(all.filter((f) => isProtected(f, extra)))],
    sourceDirs: [...new Set(sources.map((f) => path.posix.dirname(f)))],
  };
}

class NotARepository extends Error {}

/**
 * Record the tests as the run finds them, with the extra paths it protects
 * (`protectedPathsFor`, relative to `cwd`). Undefined outside a repository. In a
 * repository a snapshot that could not be taken says so (`error`): it used to
 * come back undefined, the check then reported "not checked" as a warning, and
 * the run could still be verified.
 */
export async function snapshotTests(
  cwd: string,
  extraFromCwd: readonly string[] = [],
): Promise<TestSnapshot | undefined> {
  let root = cwd;
  try {
    const top = await exec('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeoutMs: GIT_TIMEOUT_MS });
    if (top.code !== 0) return undefined;
    root = top.out.trim();
    const extra = toRepoPaths(cwd, root, extraFromCwd);
    const { files, sourceDirs } = await listProtected(cwd, extra);
    for (const p of extra) if (!files.some((f) => f === p || f.startsWith(`${p}/`))) files.push(p);
    const states = await mapBounded(files, READ_CONCURRENCY, (f) => stateOf(root, f));
    return {
      root,
      files: Object.fromEntries(files.map((f, i) => [f, states[i]])),
      ...(extra.length ? { extra } : {}),
      sourceDirs,
    };
  } catch (e) {
    if (e instanceof NotARepository) return undefined;
    return { root, files: {}, error: (e as Error).message };
  }
}

function toRepoPaths(cwd: string, root: string, paths: readonly string[]): string[] {
  let base = cwd;
  try {
    base = fs.realpathSync(cwd);
  } catch {
    // As given.
  }
  const out = new Set<string>();
  for (const p of paths) {
    const rel = path.relative(root, path.resolve(base, p)).split(path.sep).join('/');
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) out.add(rel.replace(/\/+$/, ''));
  }
  return [...out];
}

/** Programs that read the files they are given and never run them. */
const ANALYSERS = new Set([
  ...['eslint', 'oxlint', 'prettier', 'biome', 'stylelint', 'tsc'],
  ...['ruff', 'black', 'isort', 'flake8', 'pylint', 'mypy', 'pyright'],
  ...['gofmt', 'rustfmt', 'rubocop', 'shellcheck'],
]);
/** Their flags whose value is a file that decides what they report. */
const SETTINGS_FLAG =
  /^(-[cpf]|--(config|config-file|config-path|settings-path|project|rcfile|ignore-path|ignore-file|plugin|parser|format|formatter|custom-formatter|custom-syntax|rulesdir))$/;

/**
 * Where in `argv` a linter, formatter or type checker is named, itself or
 * behind a package runner (`npx eslint`, `uv run ruff`, `python -m mypy`);
 * -1 when the command runs anything else.
 */
function analyserAt(argv: readonly string[]): number {
  const nextWord = (from: number): number => {
    let i = from;
    while (argv[i]?.startsWith('-')) i++;
    return i;
  };
  const name = (i: number): string => path.basename(argv[i] ?? '').replace(/(?!^)@.*$|\.(cmd|exe)$/, '');
  let i = 0;
  const runner = name(0);
  if (['npx', 'bunx', 'uvx'].includes(runner)) i = nextWord(1);
  else if (['pnpm', 'npm', 'yarn', 'bun'].includes(runner)) {
    i = nextWord(1);
    if (['exec', 'dlx', 'x'].includes(argv[i])) i = nextWord(i + 1);
  } else if (['uv', 'poetry', 'pipenv'].includes(runner) && argv[1] === 'run') i = nextWord(2);
  if (/^python[\d.]*$/.test(name(i)) && argv[i + 1] === '-m') i += 2;
  return ANALYSERS.has(name(i)) ? i : -1;
}

/** The arguments of a check that may name a file it runs or is judged by: not what a linter only reads. */
function runTokens(argv: readonly string[]): string[] {
  const at = analyserAt(argv);
  if (at < 0) return [...argv];
  const prettier = path.basename(argv[at]).startsWith('prettier');
  // Prettier's `-c` is `--check`.
  const settings = (flag: string): boolean => SETTINGS_FLAG.test(flag) && !(prettier && flag === '-c');
  return argv.filter((_, i) => i <= at || settings(argv[i - 1]));
}

/**
 * The paths a run's contracts protect besides tests and check configuration:
 * each contract's `protectPaths`, and every repository file a command check
 * runs by path — `bash scripts/check.sh`, `node eval/judge.mjs`, `./run.sh` —
 * so a judge script cannot be rewritten to `exit 0`, with the files it is given.
 * What a linter, formatter or type checker is given is the work, not the judge,
 * and stays open. Relative to `cwd`; only
 * files that exist count, so arguments that merely look like paths do not.
 */
export function protectedPathsFor(contracts: Array<AcceptanceContract | undefined>, cwd: string): string[] {
  const out = new Set<string>();
  for (const contract of contracts) {
    if (!contract) continue;
    for (const p of contract.protectPaths ?? []) if (typeof p === 'string' && p.trim()) out.add(p.trim());
    for (const c of contract.checks) {
      if (c.spec.type !== 'command' && c.spec.type !== 'metric') continue;
      const dir = c.spec.cwd ? path.resolve(cwd, c.spec.cwd) : cwd;
      for (const token of runTokens([c.spec.cmd, ...(c.spec.args ?? [])])) {
        if (!token || token.startsWith('-') || !/[\\/.]/.test(token)) continue;
        const file = path.resolve(dir, token);
        try {
          if (fs.statSync(file).isFile()) out.add(path.relative(cwd, file) || token);
        } catch {
          // Not a file here.
        }
      }
    }
  }
  return [...out].filter((p) => !p.startsWith('..'));
}

/** Whether a configuration file added during the run sits over a test the run started with. */
function governsRecordedTests(config: string, atStart: TestSnapshot): boolean {
  const dir = path.posix.dirname(config);
  return Object.entries(atStart.files).some(
    ([f, state]) => state !== null && isTestPath(f) && !isTestConfig(f) && (dir === '.' || f.startsWith(`${dir}/`)),
  );
}

/** Whether a type-check configuration added during the run sits only over code the run added. */
function governsNewCodeOnly(config: string, atStart: TestSnapshot): boolean {
  if (!TS_CONFIG.test(config) || !atStart.sourceDirs) return false;
  const dir = path.posix.dirname(config);
  return !atStart.sourceDirs.some((d) => dir === '.' || d === dir || d.startsWith(`${dir}/`));
}

/**
 * The `protected-tests` check against a run's snapshot. `null` means the run has
 * no snapshot — it predates them, or git could not take one — and is reported as
 * not checked rather than guessed at. `scriptRoots` are the npm scripts the
 * contract runs by name (`contractScripts`).
 */
export async function checkProtectedTests(
  cwd: string,
  atStart: TestSnapshot | null,
  scriptRoots: string[] = [],
  /**
   * Set when the contract lets the tests change (`protectTests: false`): only these paths, its
   * `protectPaths` relative to `cwd`, are checked.
   */
  onlyPaths?: readonly string[],
): Promise<CheckResult> {
  const testsToo = onlyPaths === undefined;
  const startedAt = Date.now();
  const result = (passed: boolean, detail: string, extra: Partial<CheckResult> = {}): CheckResult => ({
    id: 'protected-tests',
    type: 'diff_policy',
    required: true,
    passed,
    durationMs: Date.now() - startedAt,
    detail,
    ...extra,
  });
  const notChecked = (why: string) => result(false, `not checked: ${why}`, { required: false });

  if (!atStart) return notChecked('there is no record of the tests as the run found them');
  if (atStart.error) return result(false, `the tests could not be recorded when the run started: ${atStart.error}`);
  // A verifier with its own cwd may be checking a tree the snapshot never saw.
  let real: string;
  try {
    real = fs.realpathSync(cwd);
  } catch {
    real = cwd;
  }
  const rel = path.relative(atStart.root, real);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return notChecked('the checks run outside the repository recorded when the run started');
  }
  // Inside that repository a listing failure fails the check: deleting `.git` must
  // not be a way around it.
  const extra = atStart.extra ?? [];
  let now: { root: string; files: string[] };
  try {
    now = await listProtected(cwd, extra);
  } catch (e) {
    return result(false, `could not check the tests: ${(e as Error).message}`);
  }

  const guarded = onlyPaths ? toRepoPaths(cwd, atStart.root, onlyPaths) : [];
  const underExtra = (file: string) => guarded.some((p) => file === p || file.startsWith(`${p}/`));
  const candidates = [...new Set([...Object.keys(atStart.files), ...now.files])].filter((file) => {
    // Tests the contract lets change: only the paths it names stay guarded.
    if (!testsToo) return underExtra(file);
    if (file in atStart.files) return true;
    // Added during the run: check configuration anywhere (a new `.eslintrc` in a
    // subdirectory loosens the rules there) but for the tsconfig of new code, and
    // test configuration over a test the run started with.
    return (
      (isCheckConfig(file) && !governsNewCodeOnly(file, atStart)) ||
      (isTestConfig(file) && governsRecordedTests(file, atStart))
    );
  });
  const states = await mapBounded(candidates, READ_CONCURRENCY, (f) => stateOf(now.root, f));
  const touched: string[] = [];
  candidates.forEach((file, i) => {
    const expected = file in atStart.files ? atStart.files[file] : null;
    const current = states[i];
    const changed = isManifest(file) ? manifestChanged(expected, current, scriptRoots) : current !== expected;
    if (!changed) return;
    const named = !isTestPath(file) && !isCheckConfig(file) && testsToo;
    if (isManifest(file)) touched.push(`${file} (a script the checks run, or test settings)`);
    else touched.push(named ? `${file} (a check runs it, or protectPaths names it)` : file);
  });
  if (touched.length === 0) {
    return result(
      true,
      testsToo
        ? 'no test file or test configuration changed during the run'
        : 'no file the contract protects (protectPaths) changed during the run',
    );
  }
  return result(
    false,
    testsToo
      ? `tests changed during the run, so the checks no longer test what they tested: ` +
          `${touched.slice(0, 10).join(', ')}. Set protectTests: false if changing them is the task.`
      : `files the contract protects (protectPaths) changed during the run: ${touched.slice(0, 10).join(', ')}`,
    { tail: touched.length > 10 ? touched.join('\n') : undefined },
  );
}

/** Whether a spec's checks could need the snapshot: a command check that protects tests, or a subflow. */
/**
 * Whether a contract's run is compared against a snapshot: when it runs the
 * repository's commands (editing their tests or configuration could change the
 * verdict), or names files it protects.
 */
export function protectsFiles(contract: AcceptanceContract): boolean {
  // Tests the contract lets change: the paths it names are still guarded.
  if (contract.protectTests === false) return (contract.protectPaths?.length ?? 0) > 0;
  // A metric runs the repository's code too: loosening its benchmark changes the number.
  return (
    (contract.protectPaths?.length ?? 0) > 0 ||
    contract.checks.some((check) => check?.spec?.type === 'command' || check?.spec?.type === 'metric')
  );
}

/** The contracts of a spec: the run's and every inline verifier's. */
export function specContracts(spec: {
  contract?: AcceptanceContract;
  nodes: Array<{ kind: string; contract?: unknown }>;
}): AcceptanceContract[] {
  const inline = spec.nodes
    .filter((n) => n.kind === 'verifier' && n.contract && n.contract !== 'run')
    .map((n) => n.contract as AcceptanceContract);
  return [...(spec.contract ? [spec.contract] : []), ...inline];
}

export function needsTestSnapshot(spec: {
  contract?: AcceptanceContract;
  nodes: Array<{ kind: string; contract?: unknown }>;
}): boolean {
  const protects = (c: unknown): boolean => {
    const contract = c as AcceptanceContract | undefined;
    return !!contract && Array.isArray(contract.checks) && protectsFiles(contract);
  };
  if (protects(spec.contract)) return true;
  return spec.nodes.some((n) => n.kind === 'subflow' || (n.kind === 'verifier' && protects(n.contract)));
}
