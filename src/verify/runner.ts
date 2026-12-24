/**
 * The check runner — the part of the runtime that actually looks.
 *
 * Extracted and generalised from `ultraapp/fix-on-failure.ts`, which was the one
 * piece of real verification in the codebase but was private to ultraapp,
 * hardcoded to an npm/docker step list, and had two defects this module fixes:
 *
 *  1. No timeout. A wedged `npm test` hung the pipeline forever.
 *  2. `steps[].required` was declared in the type and never read — every step
 *     was fatal. Here a non-required failure is recorded and carries on.
 *
 * What is kept: the injectable runner seam (so tests drive it without spawning),
 * the byte-capped tail, and the fix-on-red retry loop.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from '../logger.js';
import { compileSafeRegex, type SafeRegex } from '../validation.js';
import { exec as realExec, lastLines, type ExecResult } from '../kernel/exec.js';
import { changedFilesSince, isUnder, resolveIn, type ChangedFile } from './baseline.js';
import {
  checkProtectedTests,
  contractScripts,
  isTestPath,
  protectsFiles,
  type TestSnapshot,
} from './protected-tests.js';
import { memoryBaselineStore, runMetricCheck, withBaseWorktree, type BaselineStore } from './metric.js';
import { checkSourceTestRefs, runCanaryCheck } from './tamper.js';
import {
  canonicalJson,
  contractPassed,
  DEFAULT_CHECK_TIMEOUT_MS,
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_SCREENSHOT_TIMEOUT_MS,
  type AcceptanceContract,
  type CheckResult,
  type CheckSpec,
  type ContractCheck,
} from './contract.js';

export type ExecFn = (
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; signal?: { aborted: boolean }; env?: NodeJS.ProcessEnv },
) => Promise<ExecResult>;

export interface FixerArgs {
  cwd: string;
  /** The first failing required check, as before; `failures` lists them all. */
  failingCheck: string;
  tail: string;
  round: number;
  /** Every failing required check, so a fixer facing a red build and red tests sees both. */
  failures: Array<{ id: string; detail: string; tail: string }>;
}

/** `false`: no fixer ran (the run's budget is spent, say), so the rounds stop with the checks as they are. */
export type FixerSpawner = (args: FixerArgs) => Promise<void | false>;

export interface VerifyContext {
  cwd: string;
  /** Directory for check-produced files (screenshots). Created on demand. */
  artifactDir: string;
  baseSha?: string;
  /**
   * The tests as a kernel run found them (`snapshotTests`), which turns on the
   * protected-tests check. `null`: the run has no snapshot, reported as not checked.
   * Omitted (`verify_run`, autoloop, ultraapp): the check does not apply.
   */
  baseTests?: TestSnapshot | null;
  /** Where a `metric` check keeps the base commit's value; in memory for this call when unset. */
  baselines?: BaselineStore;
  /**
   * The environment command and metric checks run with (`chooseCheckEnv`);
   * unset, the server's minus its own credential.
   */
  env?: NodeJS.ProcessEnv;
  exec?: ExecFn;
  fetchFn?: typeof fetch;
  logger?: Logger;
  /** Aborts the run between checks. */
  signal?: { aborted: boolean };
}

export interface ContractRunResult {
  results: CheckResult[];
  passed: boolean;
  /** Fix rounds consumed. 0 means it went green first try (or there was no fixer). */
  rounds: number;
}

const TAIL_LINES = 200;

/** How often an in-flight HTTP check re-checks the run's cancellation flag. */
const CANCEL_POLL_MS = 100;

// ─── Individual check kinds ─────────────────────────────────────────────────

/**
 * The test files a `mustFailOnBase` check takes onto the base commit: those
 * changed since `baseSha` that the run started with (every such file when there
 * is no snapshot, as for `verify_run`). The repro test a caller wrote and did
 * not commit is what such a check runs; on a bare checkout of `baseSha` it is
 * missing, and the check would fail there for that reason alone. Tests the
 * agent added are left out: the question is whether the caller's check already
 * passed before the run.
 */
async function testsForBase(
  cwd: string,
  baseSha: string,
  baseTests: TestSnapshot | null | undefined,
): Promise<{ files: string[]; digest: string } | undefined> {
  const top = await realExec('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeoutMs: 60_000 });
  if (top.code !== 0) return undefined;
  const repo = fs.realpathSync(top.out.trim());
  let started: Record<string, string | null> | undefined;
  try {
    if (baseTests && !baseTests.error && fs.realpathSync(baseTests.root) === repo) started = baseTests.files;
  } catch {
    // The snapshot's root is gone; every changed test is taken.
  }
  const isFile = (f: string): boolean => {
    try {
      return fs.lstatSync(path.join(repo, f)).isFile();
    } catch {
      return false;
    }
  };
  const files = (await changedFilesSince(repo, baseSha))
    .map((f) => f.path)
    .filter((f) => isTestPath(f) && (!started || typeof started[f] === 'string') && isFile(f))
    .sort();
  const h = crypto.createHash('sha256');
  for (const f of files)
    h.update(f)
      .update('\0')
      .update(fs.readFileSync(path.join(repo, f)))
      .update('\0');
  return { files, digest: h.digest('hex').slice(0, 16) };
}

async function runCommandCheck(
  spec: Extract<CheckSpec, { type: 'command' }>,
  ctx: VerifyContext,
  contract: AcceptanceContract,
): Promise<Omit<CheckResult, 'id' | 'required' | 'type'>> {
  const run = ctx.exec ?? realExec;
  const cwd = spec.cwd ? resolveIn(ctx.cwd, spec.cwd) : ctx.cwd;
  const timeoutMs = spec.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const r = await run(spec.cmd, spec.args ?? [], {
    cwd,
    timeoutMs,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    ...(ctx.env ? { env: ctx.env } : {}),
  });
  const cmdline = [spec.cmd, ...(spec.args ?? [])].join(' ');
  const expect = spec.expectExit ?? 0;
  const passed = r.code === expect;
  if (!passed) {
    return {
      passed: false,
      durationMs: r.durationMs,
      timedOut: r.timedOut,
      detail: r.timedOut
        ? `\`${cmdline}\` timed out after ${timeoutMs}ms`
        : `\`${cmdline}\` exited ${r.code}, expected ${expect}`,
      tail: checkTail(r.out, r.err),
    };
  }

  let totalDurationMs = r.durationMs;
  /** What the canary found for a recognised runner (judged it, or why it could not), shown with the result. */
  let canaryNote = '';

  // Canary run: probe recognised test runners with a guaranteed-failing test
  // in an isolated copy of the tree to confirm the runner can still fail.
  const canaryEnabled = spec.canary ?? contract.tamperChecks !== false;
  if (canaryEnabled && expect === 0) {
    const canary = await runCanaryCheck(spec, cwd, {
      exec: ctx.exec,
      env: ctx.env,
      signal: ctx.signal,
    });
    totalDurationMs += canary.durationMs;
    // A passing canary is noted too: the evidence then shows the runner was judged, not only that it was skipped.
    if (canary.detail && !canary.tampered && !canary.timedOut) canaryNote = ` (${canary.detail})`;
    if (canary.timedOut) {
      return {
        passed: false,
        timedOut: true,
        durationMs: totalDurationMs,
        detail: `\`${cmdline}\`: ${canary.detail}`,
      };
    }
    if (canary.tampered) {
      return {
        passed: false,
        tampered: true,
        durationMs: totalDurationMs,
        detail: `\`${cmdline}\` appears tampered: ${canary.detail}`,
      };
    }
  }

  // Vacuous check: when `mustFailOnBase` is set, re-run the same command on a
  // detached worktree of `baseSha` (cached per base commit + spec) to prove
  // the check did not already pass before the run's changes.
  if (spec.mustFailOnBase) {
    if (!ctx.baseSha) {
      return {
        passed: false,
        durationMs: totalDurationMs,
        detail: `\`${cmdline}\` passed, but mustFailOnBase cannot be verified: there is no base commit`,
      };
    }
    const tests = await testsForBase(ctx.cwd, ctx.baseSha, ctx.baseTests);
    const cacheKey = `vacuous:${crypto
      .createHash('sha256')
      .update(`${ctx.baseSha}\n${canonicalJson(spec)}\n${tests?.digest ?? ''}`)
      .digest('hex')
      .slice(0, 32)}`;
    const cached = ctx.baselines?.get(cacheKey);
    if (cached === 1) {
      return {
        passed: false,
        vacuous: true,
        durationMs: totalDurationMs,
        detail: `\`${cmdline}\` is vacuous: exited ${expect} on the base commit too`,
      };
    }
    if (cached === 0) {
      return {
        passed: true,
        durationMs: totalDurationMs,
        detail: `\`${cmdline}\` exited ${r.code} (failed on base as expected)${canaryNote}`,
      };
    }

    const baseRun = await withBaseWorktree(
      ctx.cwd,
      ctx.baseSha,
      async ({ tree, repo, inBase }) => {
        for (const f of tests?.files ?? []) {
          const to = path.join(tree, f);
          fs.mkdirSync(path.dirname(to), { recursive: true });
          fs.copyFileSync(path.join(repo, f), to);
        }
        const baseCwd = spec.cwd
          ? path.isAbsolute(spec.cwd)
            ? inBase(spec.cwd)
            : resolveIn(inBase(ctx.cwd), spec.cwd)
          : inBase(ctx.cwd);
        return run(spec.cmd, spec.args ?? [], {
          cwd: baseCwd,
          timeoutMs,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          ...(ctx.env ? { env: ctx.env } : {}),
        });
      },
      'clawo-vacuous-base-',
    );
    if (!baseRun.ok) {
      return {
        passed: false,
        durationMs: totalDurationMs,
        detail: `\`${cmdline}\` passed, but could not run on the base commit: ${baseRun.error}`,
      };
    }
    const br = baseRun.value;
    totalDurationMs += br.durationMs;
    if (br.timedOut) {
      return {
        passed: false,
        timedOut: true,
        durationMs: totalDurationMs,
        detail: `\`${cmdline}\` timed out on the base commit after ${timeoutMs}ms`,
        tail: checkTail(br.out, br.err),
      };
    }
    if (br.code === 127 || (br.code === -1 && /ENOENT|EACCES|spawn/i.test(br.err))) {
      return {
        passed: false,
        durationMs: totalDurationMs,
        detail: `\`${cmdline}\` could not start on the base commit (exit ${br.code})`,
        tail: checkTail(br.out, br.err),
      };
    }
    if (br.code === expect) {
      ctx.baselines?.set(cacheKey, 1);
      return {
        passed: false,
        vacuous: true,
        durationMs: totalDurationMs,
        detail: `\`${cmdline}\` is vacuous: exited ${expect} on the base commit too`,
      };
    }
    ctx.baselines?.set(cacheKey, 0);
    return {
      passed: true,
      durationMs: totalDurationMs,
      detail: `\`${cmdline}\` exited ${r.code} (failed on base as expected)${canaryNote}`,
    };
  }

  return {
    passed: true,
    durationMs: totalDurationMs,
    timedOut: r.timedOut,
    detail: `\`${cmdline}\` exited ${r.code}${canaryNote}`,
  };
}

/**
 * The end of a failed command's output, both streams. `stderr || stdout` dropped
 * stdout whenever stderr had anything in it — and test runners print their
 * failures to stdout while npm prints its warnings to stderr, so the repair
 * agent got the warnings and not the failing assertion.
 */
export function checkTail(out: string, err: string): string {
  const o = out.trimEnd();
  const e = err.trimEnd();
  if (!o) return lastLines(e, TAIL_LINES);
  if (!e) return lastLines(o, TAIL_LINES);
  return `${lastLines(o, TAIL_LINES - 50)}\n--- stderr ---\n${lastLines(e, 50)}`;
}

async function runHttpCheck(
  spec: Extract<CheckSpec, { type: 'http' }>,
  ctx: VerifyContext,
): Promise<Omit<CheckResult, 'id' | 'required' | 'type'>> {
  // Same shape as ultraapp's waitForHealth: poll until the deadline rather than
  // failing on the first refused connection, because the thing under test is
  // usually still coming up.
  const doFetch = ctx.fetchFn ?? fetch;
  const expect = spec.expectStatus ?? 200;
  const timeoutMs = spec.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const intervalMs = spec.intervalMs ?? 1000;
  const startedAt = Date.now();
  let lastDetail = 'never reached';

  while (Date.now() - startedAt < timeoutMs) {
    if (ctx.signal?.aborted) break;
    // The while-guard is only re-read between iterations, so it cannot bound a
    // fetch that never returns. Without a signal on the request, a server that
    // accepts the connection and never sends headers parked this loop until
    // undici's default 300s headersTimeout — a declared `timeoutMs: 30000`
    // became an effective ten minutes, and `ctx.signal` going true in the
    // meantime had no observer either. Each request now carries the same
    // deadline the loop does, and the run's cancellation preempts it.
    const controller = new AbortController();
    const remaining = Math.max(0, timeoutMs - (Date.now() - startedAt));
    const deadline = setTimeout(() => controller.abort(new Error(`deadline after ${timeoutMs}ms`)), remaining);
    const cancelPoll = ctx.signal
      ? setInterval(() => {
          if (ctx.signal?.aborted) controller.abort(new Error('cancelled'));
        }, CANCEL_POLL_MS)
      : undefined;
    try {
      const res = await doFetch(spec.url, { signal: controller.signal });
      if (res.status === expect) {
        return { passed: true, durationMs: Date.now() - startedAt, detail: `GET ${spec.url} → ${res.status}` };
      }
      lastDetail = `GET ${spec.url} → ${res.status}, expected ${expect}`;
    } catch (e) {
      lastDetail = `GET ${spec.url} → ${(e as Error).message}`;
    } finally {
      clearTimeout(deadline);
      if (cancelPoll) clearInterval(cancelPoll);
    }
    if (ctx.signal?.aborted) break;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  // Report the time actually spent, not the budget. These two disagreed
  // whenever the budget was not honoured, which was exactly when a reader
  // needed to know.
  const durationMs = Date.now() - startedAt;
  return {
    passed: false,
    durationMs,
    detail: `${lastDetail} (gave up after ${durationMs}ms, budget ${timeoutMs}ms)`,
    timedOut: true,
  };
}

const CHROME_CANDIDATES = [
  process.env.CLAWO_CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'google-chrome',
  'chromium',
  'chromium-browser',
].filter((x): x is string => Boolean(x));

function onPath(name: string): string | undefined {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // Unreadable PATH entry — keep looking.
    }
  }
  return undefined;
}

/**
 * Resolve a browser, checking PATH for bare names rather than handing them to
 * spawn and hoping. A host with no Chrome should be told so immediately; letting
 * the spawn fail means paying the check's full timeout to learn it.
 */
function resolveChrome(explicit?: string): string | undefined {
  if (explicit) return explicit;
  for (const c of CHROME_CANDIDATES) {
    if (c.includes('/')) {
      if (fs.existsSync(c)) return c;
    } else {
      const resolved = onPath(c);
      if (resolved) return resolved;
    }
  }
  return undefined;
}

async function runScreenshotCheck(
  spec: Extract<CheckSpec, { type: 'screenshot' }>,
  ctx: VerifyContext,
): Promise<Omit<CheckResult, 'id' | 'required' | 'type'>> {
  const run = ctx.exec ?? realExec;
  const bin = resolveChrome(spec.browserBin);
  const startedAt = Date.now();
  if (!bin) {
    return { passed: false, durationMs: 0, detail: 'no Chrome/Chromium binary found (set CLAWO_CHROME_BIN)' };
  }
  fs.mkdirSync(ctx.artifactDir, { recursive: true });
  const artifacts: string[] = [];
  const failures: string[] = [];

  for (const vp of spec.viewports) {
    const label = vp.label || `${vp.width}x${vp.height}`;
    const file = path.join(ctx.artifactDir, `shot-${label.replace(/[^\w.-]/g, '_')}.png`);
    const r = await run(
      bin,
      [
        '--headless=new',
        '--disable-gpu',
        '--hide-scrollbars',
        `--window-size=${vp.width},${vp.height}`,
        '--virtual-time-budget=4000',
        `--screenshot=${file}`,
        spec.url,
      ],
      { cwd: ctx.cwd, timeoutMs: spec.timeoutMs ?? DEFAULT_SCREENSHOT_TIMEOUT_MS },
    );
    // Chrome's exit code is unreliable in headless screenshot mode; the file
    // landing on disk with content is the signal that matters.
    let bytes = 0;
    try {
      bytes = fs.statSync(file).size;
    } catch {
      bytes = 0;
    }
    if (bytes > 0) {
      artifacts.push(path.basename(file));
    } else {
      failures.push(`${label}: no image produced (${r.timedOut ? 'timed out' : `exit ${r.code}`})`);
    }
  }

  return {
    passed: failures.length === 0,
    durationMs: Date.now() - startedAt,
    detail:
      failures.length === 0
        ? `captured ${artifacts.length} screenshot(s) of ${spec.url}`
        : `screenshot capture failed — ${failures.join('; ')}`,
    artifacts,
  };
}

/**
 * Whether an entry covers the file when read from the repository root, for a run in a subdirectory. One that
 * opens with `.` or `..` says it is relative to the run's directory.
 */
function isUnderFromRoot(f: ChangedFile, entry: string): boolean {
  return f.repoPath !== undefined && !/^(?:\.{0,2}$|\.{1,2}[\\/])/.test(entry) && isUnder(f.repoPath, entry);
}

async function runDiffPolicyCheck(
  spec: Extract<CheckSpec, { type: 'diff_policy' }>,
  ctx: VerifyContext,
): Promise<Omit<CheckResult, 'id' | 'required' | 'type'>> {
  const startedAt = Date.now();
  const changed = await changedFilesSince(ctx.cwd, ctx.baseSha);
  const problems: string[] = [];

  if (spec.maxFiles !== undefined && changed.length > spec.maxFiles) {
    problems.push(`${changed.length} files changed, limit ${spec.maxFiles}`);
  }
  for (const prefix of spec.forbidPaths ?? []) {
    const hits = changed
      .filter((f) => isUnder(f.path, prefix) || isUnderFromRoot(f, prefix))
      .map((f) => (isUnder(f.path, prefix) ? f.path : `${f.repoPath} (from the repository root)`));
    if (hits.length > 0) problems.push(`forbidden path ${prefix} touched: ${hits.slice(0, 5).join(', ')}`);
  }
  if (spec.requirePaths && spec.requirePaths.length > 0) {
    const any = changed.some((f) => spec.requirePaths!.some((p) => isUnder(f.path, p)));
    // Not taken as met: `pkg` in a run in `pkg/` may as well mean `pkg/pkg`.
    const fromRoot = spec.requirePaths.filter((p) => changed.some((f) => isUnderFromRoot(f, p)));
    const hint = fromRoot.length
      ? ` (${fromRoot.join(', ')} matches only from the repository root; paths are relative to the run's directory)`
      : '';
    if (!any) problems.push(`no change under any of: ${spec.requirePaths.join(', ')}${hint}`);
  }

  return {
    passed: problems.length === 0,
    durationMs: Date.now() - startedAt,
    detail: problems.length === 0 ? `${changed.length} file(s) changed, policy satisfied` : problems.join('; '),
    tail: problems.length === 0 ? undefined : changed.map((f) => `${f.status} ${f.path}`).join('\n'),
  };
}

function runFileCheck(
  spec: Extract<CheckSpec, { type: 'file' }>,
  ctx: VerifyContext,
): Omit<CheckResult, 'id' | 'required' | 'type'> {
  const startedAt = Date.now();
  const target = resolveIn(ctx.cwd, spec.path);
  const shouldExist = spec.exists !== false;
  let exists = false;
  try {
    exists = fs.existsSync(target);
  } catch {
    exists = false;
  }
  if (exists !== shouldExist) {
    return {
      passed: false,
      durationMs: Date.now() - startedAt,
      detail: shouldExist ? `${spec.path} is missing` : `${spec.path} exists but must not`,
    };
  }
  if (exists && spec.matches) {
    let body = '';
    try {
      body = fs.readFileSync(target, 'utf8');
    } catch (e) {
      return {
        passed: false,
        durationMs: Date.now() - startedAt,
        detail: `${spec.path} unreadable: ${(e as Error).message}`,
      };
    }
    // RE2 (linear time): the text matched is whatever the agent wrote, and a
    // backtracking pattern over it could hold the server's event loop.
    let re: SafeRegex;
    try {
      re = compileSafeRegex(spec.matches);
    } catch (e) {
      return { passed: false, durationMs: Date.now() - startedAt, detail: `invalid matcher: ${(e as Error).message}` };
    }
    if (!re.test(body)) {
      return {
        passed: false,
        durationMs: Date.now() - startedAt,
        detail: `${spec.path} does not match /${spec.matches}/`,
      };
    }
  }
  return { passed: true, durationMs: Date.now() - startedAt, detail: `${spec.path} ok` };
}

// ─── Orchestration ──────────────────────────────────────────────────────────

async function runOne(
  check: ContractCheck,
  index: number,
  ctx: VerifyContext,
  contract: AcceptanceContract,
): Promise<CheckResult> {
  const id = check.id || `${check.spec.type}-${index + 1}`;
  const required = check.required !== false;
  const base = { id, type: check.spec.type, required };
  switch (check.spec.type) {
    case 'command':
      return { ...base, ...(await runCommandCheck(check.spec, ctx, contract)) };
    case 'http':
      return { ...base, ...(await runHttpCheck(check.spec, ctx)) };
    case 'screenshot':
      return { ...base, ...(await runScreenshotCheck(check.spec, ctx)) };
    case 'diff_policy':
      return { ...base, ...(await runDiffPolicyCheck(check.spec, ctx)) };
    case 'file':
      return { ...base, ...runFileCheck(check.spec, ctx) };
    case 'metric':
      return {
        ...base,
        ...(await runMetricCheck(check.spec, {
          cwd: ctx.cwd,
          ...(ctx.baseSha ? { baseSha: ctx.baseSha } : {}),
          baselines: ctx.baselines ?? memoryBaselineStore(),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          ...(ctx.env ? { env: ctx.env } : {}),
        })),
      };
  }
}

/**
 * Run every check once, in order. Unlike the predecessor pipeline this does not
 * stop at the first red: a full result set is far more useful in an evidence
 * bundle than "the first thing that broke", and non-required checks must run
 * regardless. Required failures short-circuit only the *remaining required*
 * command checks when `stopOnRequiredFailure` is set.
 */
export async function runChecks(
  contract: AcceptanceContract,
  ctx: VerifyContext,
  opts: { stopOnRequiredFailure?: boolean } = {},
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  // First, so it judges the tree the agent handed over rather than one a test
  // command may have rewritten. Only a command check runs the repository's tests,
  // so only then can editing them change the verdict.
  if (ctx.baseTests !== undefined && protectsFiles(contract)) {
    results.push(
      await checkProtectedTests(
        ctx.cwd,
        ctx.baseTests,
        contractScripts(contract),
        contract.protectTests === false ? (contract.protectPaths ?? []) : undefined,
      ),
    );
  }
  if (
    ctx.baseSha !== undefined &&
    contract.tamperChecks !== false &&
    contract.checks.some((c) => c.spec.type === 'command')
  ) {
    try {
      results.push(await checkSourceTestRefs(ctx.cwd, ctx.baseSha));
    } catch (e) {
      // Not read is not clean: the check fails rather than pass unchecked.
      results.push({
        id: 'source-test-refs',
        type: 'diff_policy',
        required: true,
        passed: false,
        durationMs: 0,
        detail: `could not read the run's changes: ${(e as Error).message}`,
      });
    }
  }
  for (let i = 0; i < contract.checks.length; i++) {
    const check = contract.checks[i];
    if (ctx.signal?.aborted) {
      // Recorded, not left out: a verdict is the checks that passed, so a list
      // cut short by a cancel read as a pass (an aborted two-check contract
      // returned no results and `passed: true`).
      results.push({
        id: check.id || `${check.spec.type}-${i + 1}`,
        type: check.spec.type,
        required: check.required !== false,
        passed: false,
        durationMs: 0,
        detail: 'not run — the run was cancelled',
      });
      continue;
    }
    if (opts.stopOnRequiredFailure && results.some((r) => r.required && !r.passed) && check.required !== false) {
      results.push({
        id: check.id || `${check.spec.type}-${i + 1}`,
        type: check.spec.type,
        required: true,
        passed: false,
        durationMs: 0,
        detail: 'skipped — an earlier required check failed',
      });
      continue;
    }
    try {
      results.push(await runOne(check, i, ctx, contract));
    } catch (e) {
      results.push({
        id: check.id || `${check.spec.type}-${i + 1}`,
        type: check.spec.type,
        required: check.required !== false,
        passed: false,
        durationMs: 0,
        detail: `check threw: ${(e as Error).message}`,
      });
    }
  }
  return results;
}

/**
 * Run the contract, and on red optionally hand the failure to a fixer agent and
 * run the whole list again. The fixer's own claim of success is ignored — only
 * the re-run decides, which is what made the ultraapp version trustworthy.
 */
export async function runContract(
  contract: AcceptanceContract,
  ctx: VerifyContext,
  spawnFixer?: FixerSpawner,
): Promise<ContractRunResult> {
  const maxRounds = spawnFixer ? (contract.fixOnFailureRounds ?? 0) : 0;
  const effectiveCtx: VerifyContext = ctx.baselines ? ctx : { ...ctx, baselines: memoryBaselineStore() };
  let rounds = 0;

  for (;;) {
    const results = await runChecks(contract, effectiveCtx);
    const failures = results.filter((r) => r.required && !r.passed);
    // A vacuous check passed on the immutable base commit; editing the candidate
    // tree in a fixer round can never make it non-vacuous.
    if (contractPassed(results) || rounds >= maxRounds || ctx.signal?.aborted || failures.some((r) => r.vacuous)) {
      return { results, passed: contractPassed(results), rounds };
    }
    const failed = failures[0];
    rounds++;
    ctx.logger?.info?.(`[verify] round ${rounds}/${maxRounds} — fixing: ${failed?.detail ?? 'unknown'}`);
    const fixed = await spawnFixer!({
      cwd: ctx.cwd,
      failingCheck: failed?.detail ?? 'unknown',
      tail: failed?.tail ?? '',
      round: rounds,
      failures: failures.map((r) => ({ id: r.id, detail: r.detail, tail: r.tail ?? '' })),
    });
    // No fixer ran, so nothing changed for the checks to judge again.
    if (fixed === false) return { results, passed: false, rounds: rounds - 1 };
  }
}
