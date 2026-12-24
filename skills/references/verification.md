# Verification — acceptance contracts and evidence

An **acceptance contract** is a list of checks the runtime executes itself and
whose results it reads. A run that declares one is judged by its last
verification: it ends `failed` when a required check of that verification fails,
and `completed` / `verified` only when every required check passes.
Completion signals that come from an agent or an engine (consensus votes, a
Coder's reported metric, an engine's `ok`) are recorded, but they are never
treated as verification.

## The one rule about where contracts come from

**A contract comes from the caller or from a mode default. Never from agent
output.** If an agent could declare its own checks, we would be back to
self-grading with more steps. Nothing in the kernel reads a contract out of a
node's result.

The `contract` argument of `workflow_start`, `POST /workflow/new` and `verify_run`
goes through `normalizeContract()`, which drops fields it does not know, so
it carries none the executor did not model. A check it cannot read (an unknown
`type`, a missing field) refuses the whole contract before anything runs, and the
error names the check; only one marked `required: false` is dropped instead. A
contract left with no checks is refused too. That argument takes each check bare,
`{ "type": "command", … }`, or wrapped, `{ "id"?, "spec": { … }, "required"? }`.

A workflow start normalises every contract the run carries the same way: the
`contract` start option, the spec's own `contract`, and each verifier node's
inline `contract`. A check may be written bare (`{ "type": "command", "cmd": … }`)
or wrapped (`{ "spec": { … }, "required": … }`) in any of them, and
a contract that does not read is refused at start by the same rule.

Concretely: there is no shell string anywhere. A `command` check is argv.

**Contracts an agent writes.** A session's agent can hand clawo a contract of its own: in a workflow it writes
(`authoredBy: 'agent'`, the `workflow/start` route; [workflow.md](./workflow.md#workflows-an-agent-writes)), in a
member's `mode` there, in a mode it delegates, or in a mode a session working for its workflow runs. Such a contract is
the agent's assessment, not the caller's: its checks may hold only `file` and `diff_policy` checks — `command`,
`metric`, `http` and `screenshot` run on the host, and are refused unless the session itself runs commands unsandboxed
with permissions bypassed — and a pass of it is **self-assessed**. The run ends `unverified`, never `verified`, with
`outcomeReason` saying why, `RunRecord.selfAssessed.passed`, and `verification.selfAssessed: true` on `workflow_status`;
a mode's result reads `verdict: 'self-assessed'`. A contract the caller supplies alongside (`delegation.contract`, a
`contract` sent with the spec by the caller) decides as any other.

## Check types

| Type          | Fields                                                                                                         | What it does                                                                                                                                    | Passes when                                                                                                                     |
| ------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `command`     | `cmd`, `args`, `cwd`, `expectExit`, `timeoutMs`, `mustFailOnBase`, `canary`                                    | Runs argv in a directory (`cwd` is relative to where the checks run)                                                                            | Exit code equals `expectExit` (default 0); a recognised test runner also fails its canary; with `mustFailOnBase`, fails on base |
| `http`        | `url`, `expectStatus`, `timeoutMs`, `intervalMs`                                                               | GETs a URL every `intervalMs` (default 1 s) until the deadline                                                                                  | Status equals `expectStatus` (default 200)                                                                                      |
| `screenshot`  | `url`, `viewports` (`[{ width, height, label? }]`), `browserBin`, `timeoutMs`                                  | Captures the page at each viewport with headless Chrome and stores the PNGs                                                                     | Every viewport produced a non-empty image                                                                                       |
| `diff_policy` | `maxFiles`, `forbidPaths`, `requirePaths`                                                                      | Compares the change set against the recorded baseline                                                                                           | At most `maxFiles` files changed, none under a `forbidPaths` entry, and at least one under a `requirePaths` entry               |
| `file`        | `path`, `exists`, `matches`                                                                                    | Checks a path, relative to where the checks run                                                                                                 | Exists (or is absent when `exists: false`) and, if `matches` is given, its contents match that regex                            |
| `metric`      | `cmd`, `args`, `cwd`, `json` or `pattern`, `direction`, `min`, `max`, `minDelta`, `maxRegression`, `timeoutMs` | Runs argv and reads one number from its standard output; with `minDelta` or `maxRegression`, runs the same command on the run's base commit too | The number is within `min`/`max`, and better than the base's by at least `minDelta` and worse by at most `maxRegression`        |

Each check may also carry an `id` (default `<type>-<n>`, used in the evidence) and
`required`. The contract itself is `{ id?, checks, fixOnFailureRounds?,
protectTests?, protectPaths?, checkEnv?, passEnv?, tamperChecks? }`. `forbidPaths` and `requirePaths` are path prefixes matched by
whole segments (`src` covers `src/a.ts`, not `srcfoo/a.ts`), not globs, relative to the
directory the checks run in: a run in `pkg/` writes `src` for `pkg/src`, and `../other`
for a directory beside it. In such a run a `forbidPaths` entry also holds for the path it names from the repository
root (`pkg/src`), unless it starts with `./` or `../`; a `requirePaths` entry that matches only from the root is not
met, and the failure says so. A `file`
check's `matches` is compiled with RE2, so matching takes linear time whatever
the file holds; lookarounds and backreferences are refused as an invalid matcher.

As the `contract` argument of `workflow_start` or `verify_run`:

```jsonc
{
  "id": "ship-it",
  "fixOnFailureRounds": 2,
  "checks": [
    { "type": "command", "cmd": "npm", "args": ["run", "build"], "timeoutMs": 600000 },
    { "type": "command", "cmd": "npm", "args": ["test"] },
    { "type": "command", "cmd": "npm", "args": ["run", "lint"], "required": false },
    { "type": "diff_policy", "forbidPaths": ["configs", ".github"], "maxFiles": 40 },
  ],
}
```

### `metric` and the base commit

A `metric` check turns "faster", "more accurate" or "smaller" into something the runtime
measures rather than something an agent reports. The command runs in the tree the agent
handed over; its value is read from standard output by `json` (a dotted path into the output
parsed as JSON, or its last line that is JSON: `results.score`, `runs.0.ms`), by `pattern` (an
RE2 pattern whose first group is the number), or, with neither, as the last number printed.
A command that exits non-zero, or prints no readable value, fails the check. `direction` is
`higher` (default) or `lower`; a metric check needs at least one of `min`, `max`, `minDelta`
and `maxRegression`.

`minDelta` and `maxRegression` compare against the **base commit**: the commit the run started
from (the per-iteration commit in Autoloop, `base` in `verify_run`). The same command runs in
a temporary detached worktree of that commit — never the candidate's tree, never your checkout —
with the candidate's untracked `node_modules`/`.venv`/`venv` linked in (ignored ones at any
depth, so `web/node_modules` too), from the same subdirectory and
with an absolute `cwd` moved to the same place, so both measurements run under the same tools.
The base value is measured once per run and check and kept beside the run
(`metric-baselines.json`), so repair rounds do not measure it again. A run with no base commit
fails such a check. Uncommitted changes in the checkout are not in the base: commit first, or
run with `isolation: "worktree"`, which starts from HEAD.

The scripts the command runs by path (`node bench/run.js`) are protected like the tests, so an
agent cannot improve the number by editing the benchmark. Both values are in the evidence
(`metric: { value, baseline }` on the check's result).

```jsonc
{
  "type": "metric",
  "cmd": "node",
  "args": ["bench/run.js", "--json"],
  "json": "p50ms",
  "direction": "lower",
  "minDelta": 5,
  "timeoutMs": 300000,
}
```

A noisy measurement needs a margin wider than its noise, or a benchmark that repeats and
reports a median; the check compares one run on each side.

### `required`

Default true. A failing non-required check is recorded in the evidence bundle but
does not refute the run — use it for signals you want visible without making them
blocking.

### Timeouts

`timeoutMs` defaults to 10 minutes for a `command` check, 30 seconds for an `http`
check, and 60 seconds per viewport for a `screenshot`. A command or browser that
overruns is killed (its whole process group, with SIGKILL); an overrunning command,
and an `http` check that never saw the expected status, are recorded as failed with
`timedOut: true`. `diff_policy` and `file` take no `timeoutMs`. A command ends when its
own process does: what it leaves running with its output open is waited for two more
seconds, then its process group is killed.

### What `screenshot` does and does not claim

It captures images and stores them. It does **not** compare pixels, and it is not
visual regression testing. The runtime performs the capture, so the screenshots
are files on disk rather than an agent's claim. Judging the rendering is still a
human's or an agent's job.

Chrome is resolved from the check's `browserBin`, then `CLAWO_CHROME_BIN`, then
the usual macOS app paths, then `PATH`. A host with no browser fails the check
immediately rather than paying the timeout to find out.

### `diff_policy` and the baseline

`diff_policy` needs to know what the run changed, which needs a baseline. The
kernel records `git rev-parse HEAD` when a run starts and diffs against that.
`verify_run` takes the baseline as `baseSha`; without one, `diff_policy` sees
untracked files only.

The change set is **tracked changes ∪ untracked files**: `git diff-index <base>` (so
commits made during the run count too) plus every untracked file that
`.gitignore` does not exclude, across the whole repository even when the run works in a
subdirectory. That union matters: a bare `git diff` lists tracked
modifications only, so files an agent _created_ are invisible to it. Reading the
change set, the patch and the tree fingerprint never writes the repository's index:
they use the plumbing `git diff-index` and `git --no-optional-locks status`, so a
commit running in the same repository at that moment cannot fail on `index.lock`
because of them. The fingerprint counts a linked worktree of the same repository that
sits inside the tree only as being there, so work in it leaves a verdict standing.

`requirePaths: ["."]` means "the run must have changed something in the directory it works
in". For a run in a subdirectory, a change elsewhere in the repository does not count, and
`forbidPaths: ["."]` does not cover it either; `..` is the directory above, with everything
in it.

## Evidence bundles

Every verifier attempt writes a directory under the run, named
`<node>-v<visit>-<attempt>` with both counters zero-padded (`verify-v02-01`,
`__verify-v01-01`). Both counters are in the id because the attempt counter is
per-visit and restarts at 1 each time a loop comes back round — so a repair loop
keeps every pass rather than overwriting the last one. Fix-on-red rounds inside one
attempt share its bundle, which records how many were used:

```
~/.claw-orchestrator/wf/<runId>/evidence/<evidenceId>/
  bundle.json        verdict, per-check results, fix rounds, changed files,
                     base/head SHA, tree digest, contract id and fingerprint
  checks/<id>.log    output tail for each failed check
  diff.patch         the patch the run produced, new files included; past 8 MB it holds
                     whole files only and its first line names the ones left out
  shot-<label>.png   screenshots, when a screenshot check ran
```

A failed command's tail is the last 200 lines of its output: stdout, then the last 50
lines of stderr under `--- stderr ---` when it has both (test runners print their
failures to stdout); a failed `diff_policy` logs the change set it judged. A check a
cancelled run never reached is recorded as not passed, so a cut-short list cannot pass,
and a command check running when the run is cancelled is killed.

Read one with `clawo verify <runId>` (`--evidence <id>` for an earlier bundle) or
`GET /workflow/<id>/evidence` (`?evidenceId=`); without an id both return the
bundle behind the run's current verdict, whose id `workflow_status` reports.

Bundle writes are best-effort. The verdict is already decided by the check
results, so a bundle that fails to land loses the record, never the answer.

## The checks' environment

A check usually runs code the agent wrote, and it runs outside whatever sandbox the agent worked in.
When the agent was sandboxed — Codex and `codex-app` by default (`workspace-write`: no network, and
no variable named like a secret in its shell), an explicit `sandboxMode` of `read-only` or
`workspace-write` on any engine, or a `launcher` — a check with the server's environment would be the
way out for that code: run outside the sandbox with every key the server holds. So in a run where any
agent, goal, fan-out or council agent, map item or swarm coordinator worked in a sandbox, command and `metric`
checks run with a **minimal environment**:

- kept: `PATH`, `HOME`, `USER`, `SHELL`, `LANG`, `TERM`, `TMPDIR`, `TZ`, `CI`, CA bundle paths, and the
  toolchains' own variables (`LC_*`, `XDG_*`, `NODE_*`, `npm_config_*`, `PYTHON*`, `PIP_*`, `UV_*`,
  `CONDA_*`, `VIRTUAL_ENV`, `GO*` paths, `CARGO_HOME`, `RUSTUP_HOME`, `JAVA_HOME`, …);
- dropped, even when a prefix above matches: any name containing `KEY`, `SECRET`, `TOKEN`, `PASSWORD`,
  `PASSPHRASE`, `CREDENTIAL`, `AUTH` or `COOKIE`, and every other variable;
- passed as well: the names in the contract's `passEnv` — exact names, or prefixes ending in `*`
  (`"passEnv": ["OPENAI_API_KEY", "AWS_*"]`; `--pass-env` on `solve`, `goal` and `fanout`).

A run with no sandboxed agent keeps the server's environment, as before (minus the server's own
credential, which no check ever gets). `checkEnv: "minimal"` or `"inherit"` on the contract (`--check-env`)
decides it either way. The evidence bundle records the mode, why, and the `passEnv` names
(`checkEnv`), never a value; `clawo verify` prints it when the environment was minimal. `verify_run` has
no record of who did the work and inherits unless the contract says `minimal`; Autoloop's gate decides by
the Coder's engine. The checks of a mode's contract on its native and source routes
([sessions.md](./sessions.md#modes)) get theirs from the agent that did the work — the session, or the child that ran
the mode — as a run's get theirs from its agents: minimal when it ran sandboxed, as an agent held to a session that
does not bypass permissions does, and the server's environment when it bypassed permissions unsandboxed. The SDK's
`verifyRun` takes that agent as `agent`, and the tests as the mode found them as `baseTests`. The base-commit run
of a `metric` check, and every fix-on-red re-run, use the same environment.

## Fix-on-red

`fixOnFailureRounds` spawns a repair session against the failing check and then
**re-runs the whole check list**. The fixer's own claim to have fixed it is
ignored; only the re-run decides. Set it to 0 (the default) to disable.

Each round's fixer is a session in the checks' directory, given every failing required
check and its output, framed as data, with a 20-minute turn. It runs as the verifier
node's `fixer` says (engine, model, permissions, sandbox; `solve` gives it the
implementer's), otherwise on the default engine, written into the run's spec when the run starts, with
`bypassPermissions` (held to the session a run is for, as every agent of it is). Its cost
counts toward the run's: under the run's `maxBudgetUsd` each fixer session is capped at what is left
of it, and no further round starts once it is spent (the verdict is then the last run of the checks).
The verifier's node timeout includes the fix turns.
Fix-on-red runs only inside a workflow's verifier node: `verify_run` runs the checks
once and ignores the field.

## Protected tests

A `command` check runs in the tree the agent just worked in, so an agent could make
it pass by changing the test instead of the code: loosen an assertion, delete the
test, or point `scripts.test` at something that exits 0. A kernel run therefore
records every test file and test configuration in its repository **when it starts**,
and before the checks run, each must still be as recorded. A difference refutes the
run through the required check `protected-tests`, which is recorded in the bundle
whether it passed or not and runs again before every fixer round.

- **Before the checks, not after:** it judges the tree the agent handed over, so a
  test command that rewrites the file back cannot hide the change.
- **As the run found them:** a developer's uncommitted edits, and a new test not yet
  committed, are recorded in that state and stay protected in it — writing a failing
  test and handing the fix to an agent works. A project with no commits yet is covered.
- **Compared by bytes, not through git:** file contents are hashed directly (a
  symlink by its target), so the index, git attributes and filters, line-ending
  conversion and path quoting have no say.
- **Counted as tests:** files under `__tests__/`, `__snapshots__/`, `test/`, `tests/`;
  JavaScript and TypeScript `*.test.*` and `*.spec.*` files; `test_*.py`, `*_test.py`,
  `*_test.go`, `*_spec.rb`, `spec/spec_helper.rb`, `spec/rails_helper.rb`,
  `spec/support/`; `*Test` and `*Tests` files in `.java`, `.kt` and `.cs`.
- **Counted as test configuration:** vitest/jest/playwright/cypress config (including
  `.json`), `vitest.workspace.*`, `karma.conf.*`, `vitest.setup.*`/`jest.setup.*`/
  `setupTests.*`, `.mocharc*`, `.rspec`, `pytest.ini`, `conftest.py`, `tox.ini`,
  `phpunit.xml` and `phpunit.xml.dist`.
- **In a `package.json`:** the `jest`, `mocha`, `ava`, `vitest`, `c8` and `nyc` keys,
  and every script the checks can reach — `test`, `pretest`, `posttest` and any
  `test:*` script (with its `pre`/`post` forms), any script a contract command runs by
  name (`npm run verify`), and whatever those run in turn through `npm run`, `yarn`,
  `pnpm`, `bun`, `npm-run-all` or `run-s`/`run-p`, including their `pre`/`post` hooks.
  Other scripts, dependencies and key order may change.
- **Counted as check configuration:** `tsconfig*.json`/`jsconfig*.json`, `eslint.config.*`,
  `.eslintrc*`, `.eslintignore`, `.prettierrc*`, `prettier.config.*`, `.prettierignore`,
  `biome.json(c)`, `ruff.toml`/`.ruff.toml`, `mypy.ini`, `.flake8`, `.pylintrc`,
  `.golangci.y(a)ml` and `.stylelintrc*` — edited, deleted, or added anywhere (a new
  `.eslintrc` in a subdirectory loosens the rules there). A `tsconfig*.json`/`jsconfig*.json`
  added where the run started with no JavaScript or TypeScript, at or below its directory,
  is allowed: a new package brings its own. Loosening one is the cheapest
  way to turn a lint or type check green.
- **Named by the contract:** `protectPaths`, files or directories relative to the run's
  directory (a judge's config, its fixtures), and every repository file a command check
  runs by path — `node eval/judge.mjs`, `bash scripts/check.sh`, `./run.sh` — so a judge
  cannot be rewritten to exit 0. The files such a command is given are protected too
  (`eval/expected.json`), except what a linter, formatter or type checker reads
  (`npx eslint src/foo.ts`, `ruff check`, `tsc`, `mypy`), whose settings file stays
  protected. A contract with `protectPaths` is protected even without a
  command check.
- **Allowed:** adding test files, packages, and test configuration that governs no test
  the run started with (a new package with its own `jest.config.ts`). New configuration
  in a directory at or above such a test — a `conftest.py` beside existing tests — is
  refuted, since it changes what they do.
- **Not considered:** installed dependencies (`node_modules/`, `vendor/`,
  `site-packages/`, `.venv/`), which ship their own tests and configs.
- **Told to the agents:** in a mode that writes under a contract, on every route, the
  agents are told what the contract checks and what this check protects: the tests and
  configuration that exist when the work starts, `protectPaths` and the files a check runs by path, may not be changed or
  deleted, while a new test file of their own is fine.
- **Opting out:** set `"protectTests": false` when changing existing tests is the task. The
  paths the contract names in `protectPaths` stay protected: the check then covers those only.
- **Where it applies:** kernel runs in a git repository with a `command` check that
  protects tests, including a subflow's verifier, which uses its parent run's record,
  and a mode's contract on the native and source routes ([sessions.md](./sessions.md#modes)),
  whose tests are recorded before the mode's send and compared when the contract is
  checked; outside a git repository such a mode reports the check as not checked.
  The record is taken only for such runs and for runs with a `subflow` node. A record
  git could not take in a repository fails the check, rather than letting the run pass
  unchecked. A run with no record (created before this check existed) reports it as not
  checked (not required), and so does a verifier running outside the recorded
  repository. Autoloop records the tests at the start of each iteration and is covered;
  `verify_run` and UltraApp's build gate have no record of the tree before the work and
  are not covered.
- **What it does not catch:** tests inside source files (Rust `#[cfg(test)]`), test
  settings inside general config (`vite.config.*`, `pyproject.toml`, `setup.cfg`,
  `Makefile` — name them in `protectPaths` when they matter),
  files hidden by `.gitignore`, and source code that special-cases the test
  environment. It closes the direct route, not every route;
  [anti-tampering](#anti-tampering-tamperchecks-and-canary) covers part of the rest.

## Vacuous checks (`mustFailOnBase`)

A command check that already passed on the run's base commit proves nothing about
the run's changes. Setting `mustFailOnBase: true` on a `command` check requires
the check to fail on `baseSha`:

- **Default `false`:** regression gates (`npm test`, `npm run build`, `npm run lint`)
  are expected to pass on `baseSha`. Set `mustFailOnBase: true` on a check that
  reproduces the bug: a repro test that must fail before the fix.
- **How it runs:** only after the command passes on the candidate tree (so a
  failing candidate pays no base-run overhead). The same command runs in a
  temporary detached git worktree of `baseSha`, with the dependency directories
  linked in, as a `metric` check's base run does. The test files the run started
  with that differ from `baseSha` (a repro test written and not yet committed,
  say) are copied into that worktree first, so the check runs the same tests
  against the old code; tests the agent added during the run are not. The result
  is cached in the run's baseline store, so fix rounds do not repeat it.
- **Verdict:** if the base run also exits with `expectExit`, the check fails with
  `vacuous: true` (`[VACUOUS]` in `clawo verify`) and cannot verify the run. A run
  stops without fix rounds when a required check is vacuous, since editing the
  candidate tree cannot change `baseSha`.
- **Base-run errors:** a missing `baseSha`, a failed worktree checkout, a base
  timeout, or a command that fails to start (`ENOENT` / exit 127) fails the check
  rather than passing it unchecked.
- **What it does not catch:** a check that relies on untracked build output
  (`dist/`), absent from a fresh worktree of `baseSha`, exits non-zero there and
  looks like a base failure. Put the build step inside the check command or run
  against source directly.

## Anti-tampering (`tamperChecks` and `canary`)

Two checks cover routes [protected tests](#protected-tests) cannot see: test
settings inside general config files (`vite.config.*`, `pyproject.toml`,
`setup.cfg`), and production code that branches on the test environment. Both
are on by default for contracts with a `command` check; set `tamperChecks: false`
on the contract to turn them off (for example, in a repository whose production
code inspects test runners on purpose).

- **Canary run (`canary`):** when a `command` check with `expectExit: 0` passes
  and invokes a recognised test runner (`vitest`, `jest`, `pytest`, `go test`,
  `node --test`, or an `npm`/`pnpm`/`yarn` script or `bun run` script that starts with
  one of them), the runtime copies the candidate tree into a temporary directory
  and adds a test that always fails. The copy holds the files git lists (tracked
  and untracked, not ignored) with ignored dependency directories (`node_modules`,
  `.venv`, `venv`, `vendor`) linked; `.git` is never linked, so nothing that runs
  in the copy can reach the repository's index. The canary sits beside an existing
  test of the runner and is named like it, so the configuration that collects the
  repository's tests collects it too. The runner runs against it with the check's
  flags, minus those that select, skip or only list tests (`-t`, `-k`, `-m`,
  `--test-name-pattern`, `-run`, …); a script that chains commands
  (`vitest run || true`) runs as written.
  - The canary is not a check of its own: its outcome goes on the check it
    probed. A canary that failed as it should is noted in that check's detail
    (`… exited 0 (canary run (node-test): a planted failing test failed, so the
    runner can fail)`), so the evidence shows the runner was judged.
  - The canary's failure message is assembled when it runs, so the output can
    contain it only if the canary actually ran. A run that prints it and still
    exits 0 has a runner that cannot fail: the check fails with `tampered: true`
    (`[TAMPERED]` in `clawo verify`).
  - A run that never reached the canary (the configuration does not collect it,
    the runner could not start in the copy) leaves the runner unjudged; the check
    keeps its result and its detail says why.
  - Per-check `canary: true|false` overrides the contract's setting. Unrecognised
    commands (`cargo test`, `make`, custom shell wrappers) are not probed, and a
    tree whose copy would exceed 256 MB is not copied.
- **Source test-environment references (`source-test-refs`):** when `baseSha` is
  present, non-test source files changed since `baseSha` are scanned for newly
  added references to test runners or test-environment variables
  (`process.env.VITEST`, `JEST_WORKER_ID`, `NODE_TEST_CONTEXT`,
  `PYTEST_CURRENT_TEST`, imports of `vitest`/`jest`/`node:test`/`pytest`/`unittest`,
  Go `"testing"` / `testing.Testing()` / `flag.Lookup("test.v")`). References a
  file already had at `baseSha` are ignored. Test support is not production code
  and is not scanned: helpers, mocks and fixtures (`src/test-utils.ts`,
  `__mocks__/`, `fixtures/`, Go's `internal/testutil/` and `xxxtest` packages). Nor are
  `test.py`/`tests.py`, `*.bench.*`, `*.test-d.*`, `*.spec-d.*`, `*.e2e-spec.*` and `*.cy.*`
  files, `bench_*.py`, or anything under `spec/`, `e2e/` or `benchmarks/`.
  A newly added reference fails the required check `source-test-refs` with
  `tampered: true`; a changed source file that cannot be read fails it too.
- **What it does not catch:** a runner tampered selectively (passing the
  repository's tests while still failing unknown files), or one that exits 0 and
  prints nothing; tampering held only in ignored files other than dependency
  directories; dynamically built env-var names; and generic `NODE_ENV === 'test'`
  checks, which are too common in legitimate code to flag.

## Per-mode defaults

| Mode                        | Contract          | Notes                                                                                                                                                                                               |
| --------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **UltraApp**                | **On by default** | Build: `npm install` → `npm run build` → `npm test` → (`docker build`) → **`npm run smoke`**, with up to 5 fix-on-red rounds. Deploy: **screenshots at 1440×900 and 375×812** against the live URL. |
| **`solve` / `goal`**        | Caller-declared   | `workflow_start`'s `contract`, or `--check` / `--contract` on `clawo solve` and `clawo goal`. Without one the `verify` node passes through and the run ends `unverified`.                           |
| **Council**                 | Caller-declared   | Through `workflow_start` (`template: "council"` or a spec); `council_start` takes none. Consensus votes are recorded on the run as advisory and do not decide completion.                           |
| **Fanout**                  | Caller-declared   | Through `workflow_start` (`template: "fanout"` or a spec) or `clawo fanout --check`; `fanout_start` takes none. Per-agent `ok` is the engine's terminal verdict for its turn.                       |
| **Ultrareview / Ultraplan** | None              | `ultrareview_start` and `ultraplan_start` take no contract.                                                                                                                                         |
| **Autoloop**                | Caller-declared   | `contract` on `autoloop_start` or in the body of `POST /autoloop/new`: an `advance` stands only when it passes. Without one the Reviewer's verdict stands as it is. See [`autoloop.md`](./autoloop.md#acceptance-contracts). |
| **Plain sessions**          | None              | Use `verify_run` to check work after the fact.                                                                                                                                                      |

The visual gate is **advisory by default** so that a host without Chrome does not
lose a working app to a missing browser. Set
`CLAWO_ULTRAAPP_VISUAL_GATE=strict` to make a failed capture block the deploy.

## Verifying work that did not come through a workflow

```bash
# Tool
verify_run({ cwd: "/repo", contract: { checks: [{ type: "command", cmd: "npm", args: ["test"] }] } })
```

Use it for a plain `session_send` that edited a repo, or for anything from an
older version. The contract is yours; nothing is read from agent output.

`verify_run` is a tool; from HTTP it is `POST /tool/verify_run`, from a shell
`clawo tool verify_run '<json>'`. It
runs the checks once — no fix-on-red, no protected-tests check — and returns the
bundle. Pass `baseSha` so `diff_policy` sees tracked changes, and `label` to name
the stored evidence: the bundle is written to
`~/.claw-orchestrator/wf/<label>/evidence/verify-<NN>/`. Each call with the same label
takes the next number and keeps the earlier bundles; `clawo verify <label>` reads the
newest, `--evidence verify-01` an earlier one. A label that names a workflow run is
refused. It writes no ledger row and starts no workflow run.

## Which rules a verdict was reached under

A contract's `id` is a name; a maintainer can keep it while changing what the
contract checks. So the rules themselves are named by a fingerprint,
`sha256:<hex>` over a canonical serialisation (keys sorted at every level, no
whitespace) of what the contract asks of the work: each check's spec and whether
it is required, in order, and whether tests are protected. The contract's `id`,
each check's `id` and `fixOnFailureRounds` (how hard the run tries, not what
passing means) are left out. `required`, `protectTests` and a file check's
`exists` are normalised before hashing, so spelling out their defaults changes
nothing; other defaults inside a check — a timeout, a working directory — are
not filled in, so a contract that spells one out fingerprints differently from
one that leaves it implicit. Two matching fingerprints are always the same
rules; two different ones may still be equivalent.

The fingerprint covers the contract as declared — command lines, paths,
arguments — not the content of the programs and files the checks run. A judge
script that changes while the command that runs it stays the same keeps the
fingerprint. To pin the judge too, name its version in the command, or check its
digest in a check of its own.

Where it is recorded:

- `contractHashes` on the run record, at start: the run-level contract's
  (`run`) and each verifier node's inline one (`nodes`, by id). They never change.
- `contractHash` on the verdict (`verdict.contractHash`) and on every evidence
  bundle, including a standalone `verify_run`, so bundles under one label or one
  contract `id` can be told apart.

**A resume re-checks with the rules the run started with.** The contract is part
of the run's checkpoint, and a resume never swaps it. `workflow_resume` (and
`clawo workflow resume <id> --contract <file>`) can declare the contract as the
caller holds it now; when its rules differ, the resume records `contractDrift`
— the run's fingerprint, the declared one, and how they relate (`adds-checks`,
`removes-checks`, `changed`, or `added` when the run had no contract) — and the
run still verifies under its own. A verdict under the declared rules is a
separate check (`verify_run`), kept as its own bundle with its own fingerprint;
the two are never merged into one conclusion. Only when the newer rules add
checks to the older ones (`adds-checks`) does a pass under the newer imply a pass
under the older; nothing else carries a verdict from one version to another.

**Execution, resumes and verification are reported apart.** `workflow_status`
returns `execution` (`completed`: every node ran, or the run stopped on a
verdict; `failed`: a node error, a gate rejected, a loop bound; `cancelled`;
`running`; `suspended`: its process stopped and it waits for a resume),
`resume` (how many, and the last one with the nodes it found interrupted and any
drift) and `verification` (the outcome, the evidence and node behind it, the
fingerprint it was reached under, the run's contract fingerprint, and the latest
drift). `clawo workflow show` prints the same. A run that resumed cleanly and
failed its checks reads `execution: completed` with `outcome: refuted`.

A record or bundle from before fingerprints reports `unknown` for them. They are
not computed after the fact: evidence cannot show which rules it ran under if it
was not written down when it ran.

## Three outcomes, not two

A run ends `verified`, `refuted`, or `unverified`.

`unverified` means **no contract was declared and nothing checked the work**. It
is not a failure and it is not a pass. `clawo runs` prints it as `—` and
`clawo workflow list` as `unchecked`, and the `clawo runs` summary line says so in
words, because collapsing it into either bucket would let an unchecked run read
as a checked one. A verdict that expired (see below) also reads `unverified`, and
so does a run that declared a contract and ended without running it — that run
ends `failed` — and a run whose only passing contract was an agent's own (above).

**Picking a winner.** A verifier with `candidates` checks each of a fan-out's worktree agents against the contract
in a worktree of its branch, without fix rounds, ranks those that pass by a `metric` check, breaks a tie with
read-only judges, lands the winner, and then verifies the landed tree as usual
([workflow.md](./workflow.md#worktree-agents-and-picking-a-winner)). The pick is on the node's `data.selection`.
Each candidate's checks include [protected tests](#protected-tests) against the tests as the run found them: the
candidate's worktree was made from a commit, so only the files it changed, committed or not, are compared, and one
that changed the tests its checks run is out and never landed.

## What the guarantee is, precisely

- The checks are run by the runtime, and their exit codes are read by the
  runtime. No part of the verdict is an agent's report about itself.
- A run whose verdict is `refuted` ends `failed`, never `completed`, and a run
  ends `completed` / `verified` only when every required check of its last
  verification passed. A run-level contract appends the terminal verifier
  `__verify`, which every completed run passes through; a spec that places its own
  `"contract": "run"` verifier has to route every path through it — a run that a
  router steered past it ends `failed` (outcome `unverified`), see
  [`workflow.md`](./workflow.md#completion).
- If anything that can touch the workspace runs after the checks and the tree's
  **content** changes, the verdict expires: the outcome drops to `unverified`
  with the reason recorded. Not `refuted` — no check failed.
- Outside a git repository the digest is unavailable. Nothing running after the
  checks means the verdict stands; something running after it means we decline
  to vouch, and the run says so.
- If an abandoned attempt (a node past its timeout, which cannot be killed) is
  still running when the run ends, the outcome is `unverified` with the reason
  recorded. The runtime will not vouch for a tree something may still be writing
  to.

What it is **not**: a promise that nothing can touch the tree after a run ends.
A node past its timeout keeps running, and if it outlives the short settle
window its writes land after the last digest — the run will have said
`unverified`, but the file is still changed. Give such nodes a timeout they will
not hit, or make their writes safe to arrive late.

## Related

- [`workflow.md`](./workflow.md) — the kernel that runs verifiers as nodes
- [`observability.md`](./observability.md) — how verdicts reach the run ledger
- [`ultraapp.md`](./ultraapp.md) — the default contract in context
