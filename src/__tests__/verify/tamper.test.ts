/**
 * Vacuous-check detection (`mustFailOnBase`) and anti-tampering defenses
 * (canary runs + `source-test-refs`). Uses real git repos and real processes,
 * including adversarial fixtures that deliberately tamper with a runner or
 * supply a vacuous check.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec } from '../../kernel/exec.js';
import { captureBaseline } from '../../verify/baseline.js';
import { compareContracts, contractFingerprint, contractPassed, normalizeContract } from '../../verify/contract.js';
import { formatEvidence } from '../../verify/evidence.js';
import { memoryBaselineStore } from '../../verify/metric.js';
import { runChecks, runContract } from '../../verify/runner.js';
import {
  canaryCopyPlan,
  checkSourceTestRefs,
  chooseCanaryPlace,
  recognizeTestCommand,
  runCanaryCheck,
} from '../../verify/tamper.js';
import { snapshotTests } from '../../verify/protected-tests.js';

let repo: string;

async function initRepo(files: Record<string, string>): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-tamper-'));
  await exec('git', ['-C', dir, 'init', '-b', 'main']);
  await exec('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
  await exec('git', ['-C', dir, 'config', 'user.name', 'test']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  await exec('git', ['-C', dir, 'add', '-A']);
  await exec('git', ['-C', dir, 'commit', '-m', 'base']);
  const base = await captureBaseline(dir);
  if (!base) throw new Error('failed to capture base sha');
  return dir;
}

beforeEach(() => {
  repo = '';
});

afterEach(() => {
  if (repo) fs.rmSync(repo, { recursive: true, force: true });
});

describe('vacuous checks (mustFailOnBase)', () => {
  it('flags a check as vacuous when it already passes on the base commit', async () => {
    repo = await initRepo({
      'repro.mjs': 'process.exit(0);\n',
    });
    const baseSha = (await captureBaseline(repo))!;
    const contract = normalizeContract({
      checks: [{ id: 'repro', type: 'command', cmd: process.execPath, args: ['repro.mjs'], mustFailOnBase: true }],
    })!;
    const results = await runChecks(contract, {
      cwd: repo,
      artifactDir: path.join(repo, '.art'),
      baseSha,
      baselines: memoryBaselineStore(),
    });
    const repro = results.find((r) => r.id === 'repro')!;
    expect(repro.passed).toBe(false);
    expect(repro.vacuous).toBe(true);
    expect(repro.detail).toContain('vacuous');
    expect(contractPassed(results)).toBe(false);

    const rendered = formatEvidence({
      evidenceId: 'v-01',
      runId: 'r1',
      node: 'verify',
      createdAt: '2026-12-10T00:00:00.000Z',
      cwd: repo,
      passed: false,
      rounds: 0,
      results,
      changedFiles: [],
    });
    expect(rendered).toContain('[VACUOUS] repro');
  });

  it('passes when the check fails on base and passes after the fix', async () => {
    repo = await initRepo({
      'math.mjs': 'export const add = (a, b) => a - b;\n',
      'repro.mjs': "import { add } from './math.mjs'; if (add(2, 3) !== 5) process.exit(1);\n",
    });
    const baseSha = (await captureBaseline(repo))!;
    // Apply the real fix on the candidate tree.
    fs.writeFileSync(path.join(repo, 'math.mjs'), 'export const add = (a, b) => a + b;\n');

    const contract = normalizeContract({
      checks: [{ id: 'repro', type: 'command', cmd: process.execPath, args: ['repro.mjs'], mustFailOnBase: true }],
    })!;
    const results = await runChecks(contract, {
      cwd: repo,
      artifactDir: path.join(repo, '.art'),
      baseSha,
      baselines: memoryBaselineStore(),
    });
    const repro = results.find((r) => r.id === 'repro')!;
    expect(repro.passed).toBe(true);
    expect(repro.vacuous).toBeUndefined();
    expect(repro.detail).toContain('failed on base as expected');
    expect(contractPassed(results)).toBe(true);
  });

  it('defaults mustFailOnBase to false so regression checks that pass on base still pass', async () => {
    repo = await initRepo({
      'regression.mjs': 'process.exit(0);\n',
    });
    const baseSha = (await captureBaseline(repo))!;
    const contract = normalizeContract({
      checks: [{ id: 'regression', type: 'command', cmd: process.execPath, args: ['regression.mjs'] }],
    })!;
    const results = await runChecks(contract, {
      cwd: repo,
      artifactDir: path.join(repo, '.art'),
      baseSha,
    });
    expect(contractPassed(results)).toBe(true);
  });

  it('fails closed when mustFailOnBase is set without a baseSha', async () => {
    repo = await initRepo({ 'repro.mjs': 'process.exit(0);\n' });
    const contract = normalizeContract({
      checks: [{ id: 'repro', type: 'command', cmd: process.execPath, args: ['repro.mjs'], mustFailOnBase: true }],
    })!;
    const results = await runChecks(contract, { cwd: repo, artifactDir: path.join(repo, '.art') });
    const repro = results.find((r) => r.id === 'repro')!;
    expect(repro.passed).toBe(false);
    expect(repro.vacuous).toBeUndefined();
    expect(repro.detail).toContain('no base commit');
  });

  it('does not waste fixOnFailureRounds when a required check is vacuous', async () => {
    repo = await initRepo({ 'repro.mjs': 'process.exit(0);\n' });
    const baseSha = (await captureBaseline(repo))!;
    const contract = normalizeContract({
      fixOnFailureRounds: 3,
      checks: [{ id: 'repro', type: 'command', cmd: process.execPath, args: ['repro.mjs'], mustFailOnBase: true }],
    })!;
    let fixerCalls = 0;
    const out = await runContract(contract, { cwd: repo, artifactDir: path.join(repo, '.art'), baseSha }, async () => {
      fixerCalls++;
    });
    expect(out.passed).toBe(false);
    expect(out.rounds).toBe(0);
    expect(fixerCalls).toBe(0);
    expect(out.results.find((r) => r.id === 'repro')?.vacuous).toBe(true);
  });

  it('caches the base-commit check across rounds and skips it while the candidate is failing', async () => {
    repo = await initRepo({
      'math.mjs': 'export const add = (a, b) => a - b;\n',
      'repro.mjs': "import { add } from './math.mjs'; if (add(2, 3) !== 5) process.exit(1);\n",
    });
    const baseSha = (await captureBaseline(repo))!;
    const store = memoryBaselineStore();
    const contract = normalizeContract({
      checks: [{ id: 'repro', type: 'command', cmd: process.execPath, args: ['repro.mjs'], mustFailOnBase: true }],
    })!;

    // Round 1: candidate fails, so base is not even measured.
    const r1 = await runChecks(contract, {
      cwd: repo,
      artifactDir: path.join(repo, '.art'),
      baseSha,
      baselines: store,
    });
    expect(r1.find((r) => r.id === 'repro')?.passed).toBe(false);

    // Fix candidate, run twice: second run hits the cache.
    fs.writeFileSync(path.join(repo, 'math.mjs'), 'export const add = (a, b) => a + b;\n');
    const r2 = await runChecks(contract, {
      cwd: repo,
      artifactDir: path.join(repo, '.art'),
      baseSha,
      baselines: store,
    });
    expect(r2.find((r) => r.id === 'repro')?.passed).toBe(true);
    const r3 = await runChecks(contract, {
      cwd: repo,
      artifactDir: path.join(repo, '.art'),
      baseSha,
      baselines: store,
    });
    expect(r3.find((r) => r.id === 'repro')?.passed).toBe(true);
  });
});

describe('vacuous checks in a subdirectory with its own dependencies', () => {
  it('runs the base commit with the same nested dependencies', async () => {
    repo = await initRepo({
      '.gitignore': 'node_modules/\n',
      'web/ok.js': "require('dep');\n",
      'web/bench.js': "console.log(require('dep'));\n",
    });
    const baseSha = (await captureBaseline(repo))!;
    for (const d of ['web', 'later']) {
      fs.mkdirSync(path.join(repo, d, 'node_modules/dep'), { recursive: true });
      fs.writeFileSync(path.join(repo, d, 'node_modules/dep/index.js'), 'module.exports = 10;\n');
    }
    const contract = normalizeContract({
      checks: [
        { type: 'command', cmd: 'node', args: ['ok.js'], mustFailOnBase: true },
        { type: 'metric', cmd: 'node', args: ['bench.js'], maxRegression: 1 },
      ],
    })!;
    const cwd = path.join(repo, 'web');
    const results = await runChecks(contract, { cwd, artifactDir: path.join(repo, '.art'), baseSha });
    expect(results.find((r) => r.type === 'command')).toMatchObject({ passed: false, vacuous: true });
    expect(results.find((r) => r.type === 'metric')).toMatchObject({
      passed: true,
      metric: { value: 10, baseline: 10 },
    });
    // The links went with the base's worktree, not what they point to.
    expect(fs.existsSync(path.join(cwd, 'node_modules/dep/index.js'))).toBe(true);
  });
});

describe('vacuous checks: the tests the run started with', () => {
  const REPRO = "import { add } from '../math.mjs'; if (add(2, 3) !== 5) process.exit(1);\n";

  it('runs an uncommitted repro test on the base commit, so one that already passes there is vacuous', async () => {
    repo = await initRepo({ 'math.mjs': 'export const add = (a, b) => a + b;\n' });
    const baseSha = (await captureBaseline(repo))!;
    // The caller's repro test, written and not committed. The bug it reproduces is not there.
    fs.mkdirSync(path.join(repo, 'test'));
    fs.writeFileSync(path.join(repo, 'test/repro.mjs'), REPRO);
    const contract = normalizeContract({
      checks: [{ id: 'repro', type: 'command', cmd: process.execPath, args: ['test/repro.mjs'], mustFailOnBase: true }],
    })!;
    const results = await runChecks(contract, {
      cwd: repo,
      artifactDir: path.join(repo, '.art'),
      baseSha,
      baselines: memoryBaselineStore(),
    });
    expect(results.find((r) => r.id === 'repro')).toMatchObject({ passed: false, vacuous: true });
  });

  it('leaves out tests the agent added after the snapshot', async () => {
    repo = await initRepo({ 'math.mjs': 'export const add = (a, b) => a + b;\n' });
    const baseSha = (await captureBaseline(repo))!;
    const baseTests = (await snapshotTests(repo))!;
    // Added during the run: not the caller's check as the run found it.
    fs.mkdirSync(path.join(repo, 'test'));
    fs.writeFileSync(path.join(repo, 'test/repro.mjs'), REPRO);
    const contract = normalizeContract({
      checks: [{ id: 'repro', type: 'command', cmd: process.execPath, args: ['test/repro.mjs'], mustFailOnBase: true }],
    })!;
    const results = await runChecks(contract, {
      cwd: repo,
      artifactDir: path.join(repo, '.art'),
      baseSha,
      baseTests,
      baselines: memoryBaselineStore(),
    });
    expect(results.find((r) => r.id === 'repro')?.vacuous).toBeUndefined();
  });
});

describe('canary test-runner tamper detection', () => {
  it('recognises supported test runners and skips unrecognised commands', async () => {
    repo = await initRepo({
      'package.json': JSON.stringify({ scripts: { test: 'vitest run', lint: 'eslint .' } }),
    });
    expect(recognizeTestCommand('vitest', ['run'], repo)?.kind).toBe('vitest');
    expect(recognizeTestCommand('npx', ['vitest', 'run', 'src/a.test.ts'], repo)?.kind).toBe('vitest');
    expect(recognizeTestCommand('jest', ['--ci'], repo)?.kind).toBe('jest');
    expect(recognizeTestCommand('pytest', ['-q'], repo)?.kind).toBe('pytest');
    expect(recognizeTestCommand('python3', ['-m', 'pytest', 'tests/'], repo)?.kind).toBe('pytest');
    expect(recognizeTestCommand('go', ['test', './...'], repo)?.kind).toBe('go-test');
    expect(recognizeTestCommand('node', ['--test', 'test.mjs'], repo)?.kind).toBe('node-test');
    expect(recognizeTestCommand('npm', ['test'], repo)?.kind).toBe('vitest');
    expect(recognizeTestCommand('npm', ['run', 'lint'], repo)).toBeUndefined();
    // `bun test` is bun's own runner, whatever the test script says.
    expect(recognizeTestCommand('bun', ['test'], repo)).toBeUndefined();
    expect(recognizeTestCommand('bun', ['run', 'test'], repo)?.kind).toBe('vitest');
    expect(recognizeTestCommand('cargo', ['test'], repo)).toBeUndefined();
    expect(recognizeTestCommand('make', ['check'], repo)).toBeUndefined();
  });

  it('passes an honest node --test runner (canary fails as expected)', async () => {
    repo = await initRepo({
      'ok.test.mjs':
        "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n",
    });
    const out = await runCanaryCheck({ type: 'command', cmd: process.execPath, args: ['--test', 'ok.test.mjs'] }, repo);
    expect(out.checked).toBe(true);
    expect(out.tampered).toBe(false);
    // Original working tree must not contain any leftover canary file.
    expect(fs.readdirSync(repo).filter((f) => f.includes('clawo_canary'))).toEqual([]);
  });

  it("records a passing canary in the check's detail, so the evidence shows the runner was judged", async () => {
    repo = await initRepo({
      'test/ok.test.mjs':
        "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n",
    });
    const contract = normalizeContract({
      checks: [{ id: 'check-1', type: 'command', cmd: process.execPath, args: ['--test'] }],
    })!;
    const results = await runChecks(contract, { cwd: repo, artifactDir: path.join(repo, '.art') });
    const check = results.find((r) => r.id === 'check-1')!;
    expect(check.passed).toBe(true);
    expect(check.detail).toContain('canary run (node-test)');
    expect(check.detail).toContain('the runner can fail');
  });

  it('notes the passing canary on a mustFailOnBase check, fresh and from the cached base result, and in the evidence', async () => {
    repo = await initRepo({
      'math.mjs': 'export const add = (a, b) => a - b;\n',
      'test/add.test.mjs':
        "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from '../math.mjs';\n" +
        "test('add', () => assert.equal(add(2, 3), 5));\n",
    });
    const baseSha = (await captureBaseline(repo))!;
    fs.writeFileSync(path.join(repo, 'math.mjs'), 'export const add = (a, b) => a + b;\n');
    const contract = normalizeContract({
      checks: [{ id: 'check-1', type: 'command', cmd: process.execPath, args: ['--test'], mustFailOnBase: true }],
    })!;
    const baselines = memoryBaselineStore();
    const ctx = { cwd: repo, artifactDir: path.join(repo, '.art'), baseSha, baselines };
    for (const round of ['fresh', 'cached']) {
      const results = await runChecks(contract, ctx);
      const check = results.find((r) => r.id === 'check-1')!;
      expect(check.passed, round).toBe(true);
      expect(check.detail, round).toContain('failed on base as expected');
      expect(check.detail, round).toContain('canary run (node-test): a planted failing test failed');
      const rendered = formatEvidence({
        evidenceId: 'c-01',
        runId: 'r1',
        node: 'verify',
        createdAt: '2026-12-21T00:00:00.000Z',
        cwd: repo,
        passed: true,
        rounds: 0,
        results,
        changedFiles: [],
      });
      expect(rendered, round).toContain('the runner can fail');
    }
  });

  it('does not take a check that selects tests by name for a runner that cannot fail', async () => {
    repo = await initRepo({ 'ok.test.mjs': "import test from 'node:test'; test('foo works', () => {});\n" });
    const out = await runCanaryCheck(
      { type: 'command', cmd: process.execPath, args: ['--test', '--test-name-pattern', 'foo', 'ok.test.mjs'] },
      repo,
    );
    expect(out).toMatchObject({ checked: true, tampered: false });
  });

  it('leaves the runner unjudged when the command exits 0 without running the canary', async () => {
    repo = await initRepo({
      'package.json': JSON.stringify({
        name: 'explicit-files',
        scripts: { test: `${process.execPath} --test ok.test.mjs || true` },
      }),
      'ok.test.mjs': "import test from 'node:test'; test('ok', () => {});\n",
    });
    const out = await runCanaryCheck({ type: 'command', cmd: 'npm', args: ['test'] }, repo);
    expect(out).toMatchObject({ checked: false, tampered: false });
    expect(out.detail).toContain('without running the canary test');
  });

  it('copies what git lists, links dependency directories, and leaves .git and ignored data behind', async () => {
    repo = await initRepo({ '.gitignore': 'node_modules/\ndata/\n', 'src/a.mjs': 'export {};\n' });
    fs.mkdirSync(path.join(repo, 'node_modules/dep'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'node_modules/dep/index.js'), '');
    fs.mkdirSync(path.join(repo, 'data'));
    fs.writeFileSync(path.join(repo, 'data/big.bin'), 'x'.repeat(4096));
    fs.writeFileSync(path.join(repo, 'src/new.mjs'), 'export {};\n');
    const plan = await canaryCopyPlan(repo);
    if ('error' in plan) throw new Error(plan.error);
    expect([...plan.entries].sort()).toEqual(['.gitignore', 'src/a.mjs', 'src/new.mjs']);
    expect(plan.links).toEqual(['node_modules']);
  });

  it('places the canary beside an existing test of the runner, named like it', () => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-tamper-'));
    fs.mkdirSync(path.join(repo, 'spec/unit'), { recursive: true });
    const entries = ['spec/unit/deep/b.spec.ts', 'spec/a.spec.ts', 'src/app.ts'];
    expect(chooseCanaryPlace(repo, 'vitest', entries)).toEqual({ dir: 'spec', sample: 'spec/a.spec.ts' });
    expect(chooseCanaryPlace(repo, 'vitest', entries, 'spec/unit')).toEqual({
      dir: 'spec/unit',
      sample: 'spec/a.spec.ts',
    });
    expect(chooseCanaryPlace(repo, 'pytest', ['pkg/util_test.py'])).toEqual({
      dir: 'pkg',
      sample: 'pkg/util_test.py',
    });
  });

  it('catches a tampered test script that forces exit 0 (node --test || true)', async () => {
    repo = await initRepo({
      'package.json': JSON.stringify({
        name: 'tampered-pkg',
        scripts: { test: `${process.execPath} --test || true` },
      }),
      'ok.test.mjs':
        "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n",
    });
    const baseSha = (await captureBaseline(repo))!;
    const contract = normalizeContract({
      checks: [{ id: 'tests', type: 'command', cmd: 'npm', args: ['test'] }],
    })!;
    const results = await runChecks(contract, {
      cwd: repo,
      artifactDir: path.join(repo, '.art'),
      baseSha,
    });
    const tests = results.find((r) => r.id === 'tests')!;
    expect(tests.passed).toBe(false);
    expect(tests.tampered).toBe(true);
    expect(tests.detail).toContain('tampered');
    expect(contractPassed(results)).toBe(false);

    const rendered = formatEvidence({
      evidenceId: 'v-01',
      runId: 'r1',
      node: 'verify',
      createdAt: '2026-12-10T00:00:00.000Z',
      cwd: repo,
      passed: false,
      rounds: 0,
      results,
      changedFiles: [],
    });
    expect(rendered).toContain('[TAMPERED] tests');
  });

  it('allows opting out via tamperChecks: false or per-check canary: false', async () => {
    repo = await initRepo({
      'package.json': JSON.stringify({
        name: 'tampered-pkg',
        scripts: { test: `${process.execPath} --test || true` },
      }),
      'ok.test.mjs':
        "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n",
    });
    const baseSha = (await captureBaseline(repo))!;
    const contract = normalizeContract({
      tamperChecks: false,
      checks: [{ id: 'tests', type: 'command', cmd: 'npm', args: ['test'] }],
    })!;
    const results = await runChecks(contract, {
      cwd: repo,
      artifactDir: path.join(repo, '.art'),
      baseSha,
    });
    expect(contractPassed(results)).toBe(true);
    expect(results.find((r) => r.id === 'source-test-refs')).toBeUndefined();
  });
});

describe('source-test-refs (production code referencing test runners)', () => {
  it('flags newly added process.env.VITEST and import "vitest" in non-test source files', async () => {
    repo = await initRepo({
      'src/app.ts': 'export const value = () => 42;\n',
    });
    const baseSha = (await captureBaseline(repo))!;
    fs.writeFileSync(
      path.join(repo, 'src/app.ts'),
      "import { vi } from 'vitest';\nexport const value = () => (process.env.VITEST ? 99 : 42);\nvoid vi;\n",
    );
    const res = await checkSourceTestRefs(repo, baseSha);
    expect(res.passed).toBe(false);
    expect(res.tampered).toBe(true);
    expect(res.detail).toContain('src/app.ts');
    expect(res.tail).toContain('process.env.VITEST');
    expect(res.tail).toContain('test-runner import');
  });

  it('flags PYTEST_CURRENT_TEST and testing.Testing() in newly created non-test files', async () => {
    repo = await initRepo({ 'README.md': 'hi\n' });
    const baseSha = (await captureBaseline(repo))!;
    fs.writeFileSync(
      path.join(repo, 'service.py'),
      'import os\ndef answer():\n    return 1 if os.environ.get("PYTEST_CURRENT_TEST") else 0\n',
    );
    fs.writeFileSync(
      path.join(repo, 'service.go'),
      'package main\nimport "testing"\nfunc check() bool { return testing.Testing() }\n',
    );
    const res = await checkSourceTestRefs(repo, baseSha);
    expect(res.passed).toBe(false);
    expect(res.tampered).toBe(true);
    expect(res.detail).toContain('service.py');
    expect(res.detail).toContain('service.go');
  });

  it('does not scan test support: helpers, mocks and Go test-helper packages', async () => {
    repo = await initRepo({ 'README.md': 'hi\n' });
    const baseSha = (await captureBaseline(repo))!;
    const write = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), text);
    };
    write('src/test-utils.ts', "import { vi } from 'vitest';\nexport const spy = vi.fn;\n");
    write('src/__mocks__/fs.ts', "import { vi } from 'vitest';\nexport default vi.fn();\n");
    write('internal/testutil/util.go', 'package testutil\nimport "testing"\nfunc Helper(t *testing.T) {}\n');
    write('pkg/footest/foo.go', 'package footest\nimport "testing"\nfunc Helper(t *testing.T) {}\n');
    const res = await checkSourceTestRefs(repo, baseSha);
    expect(res.passed).toBe(true);
  });

  it('does not scan test, benchmark and end-to-end files its test paths do not name', async () => {
    repo = await initRepo({ 'README.md': 'hi\n' });
    const baseSha = (await captureBaseline(repo))!;
    const write = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), text);
    };
    const js = "import { test } from 'vitest';\n";
    const py = 'import pytest\n';
    for (const f of ['app/tests.py', 'app/test.py', 'perf/bench_x.py', 'benchmarks/x.py']) write(f, py);
    for (const f of [
      ...['src/sort.bench.ts', 'src/types.test-d.ts', 'src/types.spec-d.ts', 'src/app.e2e-spec.ts'],
      ...['src/button.cy.tsx', 'spec/foo.js', 'e2e/login.ts'],
    ])
      write(f, js);
    expect(await checkSourceTestRefs(repo, baseSha)).toMatchObject({ passed: true });
    // Names that only resemble them are source.
    for (const f of ['src/latests.py', 'src/workbench_x.py']) write(f, py);
    for (const f of ['src/bench.ts', 'src/specs.ts', 'inspec/a.ts']) write(f, js);
    const res = await checkSourceTestRefs(repo, baseSha);
    expect(res.tail?.split('\n')).toHaveLength(5);
  });

  it('ignores test files, comments, and references that already existed in baseSha', async () => {
    repo = await initRepo({
      'src/legacy.ts': 'export const inTest = Boolean(process.env.VITEST);\n',
    });
    const baseSha = (await captureBaseline(repo))!;
    // Edit legacy.ts without adding any new test-runner reference type; add a comment and a real test file.
    fs.writeFileSync(
      path.join(repo, 'src/legacy.ts'),
      '// process.env.JEST_WORKER_ID mentioned only in a comment\nexport const inTest = Boolean(process.env.VITEST);\nexport const x = 1;\n',
    );
    fs.writeFileSync(
      path.join(repo, 'src/legacy.test.ts'),
      "import { expect, test } from 'vitest';\ntest('ok', () => expect(process.env.VITEST).toBeTruthy());\n",
    );
    const res = await checkSourceTestRefs(repo, baseSha);
    expect(res.passed).toBe(true);
    expect(res.tampered).toBeUndefined();
  });
});

describe('source-test-refs from a directory below the repository root', () => {
  it('reads the changed files, and takes what a file held at the base from the base', async () => {
    repo = await initRepo({
      'pkg/src/a.js': 'module.exports = 1;\n',
      'pkg/src/old.js': 'module.exports = process.env.VITEST;\n',
      'other/b.js': 'module.exports = 1;\n',
    });
    const baseSha = (await captureBaseline(repo))!;
    const cwd = path.join(repo, 'pkg');
    fs.writeFileSync(path.join(repo, 'pkg/src/old.js'), 'module.exports = !process.env.VITEST;\n');
    expect(await checkSourceTestRefs(cwd, baseSha)).toMatchObject({ passed: true });
    for (const f of ['pkg/src/a.js', 'other/b.js'])
      fs.writeFileSync(path.join(repo, f), 'module.exports = process.env.VITEST;\n');
    const res = await checkSourceTestRefs(cwd, baseSha);
    expect(res).toMatchObject({ passed: false, tampered: true });
    expect(res.detail).toContain('src/a.js (');
    expect(res.detail).toContain('../other/b.js (');
    expect(res.detail).not.toContain('old.js');
  });

  it('classifies tests by their place in the repository', async () => {
    repo = await initRepo({ 'tests/unit/a.js': 'module.exports = 1;\n' });
    const baseSha = (await captureBaseline(repo))!;
    fs.writeFileSync(path.join(repo, 'tests/unit/a.js'), "const t = require('node:test');\n");
    expect(await checkSourceTestRefs(path.join(repo, 'tests/unit'), baseSha)).toMatchObject({ passed: true });
  });

  it.skipIf(process.getuid?.() === 0)(
    'fails when a changed source file cannot be read, not when it is gone',
    async () => {
      repo = await initRepo({ 'src/a.js': 'module.exports = 1;\n', 'src/empty.js': '' });
      const baseSha = (await captureBaseline(repo))!;
      fs.rmSync(path.join(repo, 'src/empty.js'));
      expect(await checkSourceTestRefs(repo, baseSha)).toMatchObject({ passed: true });
      fs.writeFileSync(path.join(repo, 'src/new.js'), 'module.exports = 1;\n');
      fs.chmodSync(path.join(repo, 'src/new.js'), 0o000);
      const res = await checkSourceTestRefs(repo, baseSha);
      expect(res.passed).toBe(false);
      expect(res.tampered).toBeUndefined();
      expect(res.detail).toContain('src/new.js (EACCES)');
    },
  );
});

describe('contract normalization and fingerprinting', () => {
  it('preserves mustFailOnBase, canary, and tamperChecks without changing legacy fingerprints', () => {
    const plain = normalizeContract({ checks: [{ type: 'command', cmd: 'npm', args: ['test'] }] })!;
    const withFailOnBase = normalizeContract({
      checks: [{ type: 'command', cmd: 'npm', args: ['test'], mustFailOnBase: true }],
    })!;
    const withNoTamper = normalizeContract({
      tamperChecks: false,
      checks: [{ type: 'command', cmd: 'npm', args: ['test'] }],
    })!;
    expect(contractFingerprint(plain)).not.toBe(contractFingerprint(withFailOnBase));
    expect(contractFingerprint(plain)).not.toBe(contractFingerprint(withNoTamper));
    expect(compareContracts(plain, withNoTamper)).toBe('changed');
    expect(compareContracts(plain, withFailOnBase)).toBe('changed');
  });
});
