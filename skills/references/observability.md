# Observability — Run Ledger & Spend Caps

Two related surfaces: a durable record of every turn this runtime executes, and a
spend cap that is enforced by the runtime rather than by whichever CLI happens to
support a budget flag.

## Purpose

`getStats()` / `getCost()` describe a **live** session and are held in memory.
The run ledger is the durable record of every turn across restarts: what ran, on
which engine, for how much. `maxBudgetUsd` is enforced in `SessionManager`, which
every engine passes through, not only through Claude Code's `--max-budget-usd`.

## The ledger

- Location: `~/.claw-orchestrator/runs/YYYY-MM-DD.jsonl` (override with
  `CLAWO_RUNS_DIR`).
- One JSON object per line, one line per completed turn — **successful or not**.
  The turns a goal runs on its own (a workflow `goal` node on any engine, its
  engine's own loop included, or a Codex goal set with the `codex_goal_*` tools) are
  the exception: they do not pass through a send, so they write no rows, not even as
  engine turns, and a goal node's spend is reported on its run instead
  ([`workflow.md`](./workflow.md#goal)).
- Shards are one file per UTC day. Queries always filter on the row timestamp, so
  the shard boundary is a storage detail; `--since 24h` spans midnight correctly.
- Writes are best-effort: a ledger failure is logged at `warn` and swallowed. It
  can never break the turn it is describing.
- Nothing prunes old shards. A row is roughly 250 bytes; delete shards yourself if
  you want the history gone.

### Row schema

| Field                                     | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ts`                                      | ISO timestamp of turn completion                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `session`                                 | SessionManager session name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `engine`                                  | `claude` / `codex` / `codex-app` / `grok` / `cursor` / `opencode` / `agy` / `acp` / `a2a` / `custom`, or a legacy `gemini`                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `model`                                   | Configured model, or the engine's own reported model when none was set (Claude Code: the model named in its `init` event). A configured alias such as `opus[1m]` is recorded as the model the engine reports it resolved to. Absent when neither is known                                                                                                                                                                                                                                                                                                                                   |
| `cwd`                                     | Working directory the turn ran in                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `turn`                                    | 1-based index of the send within the session, counted by the process that recorded it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `tokensIn` / `tokensOut` / `cachedTokens` | **Per-turn deltas**, not session totals                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `costUsd`                                 | Per-turn delta in USD — token count × the registry rate, or the engine's own figure where it reports one (`claude`, `grok`, `opencode`; an `acp` agent uses its own figure or its preset's `pricing` — see [Accuracy](#accuracy-which-engines-report-real-usage)). On a flat-rate plan (a subscription seat) nobody was billed this: set `pricingOverrides` in the plugin config to zero a registry-priced model out (`{"gpt-5.5": {"input": 0, "output": 0, "cached": 0}}`). Read [Zeroing a model's pricing](#zeroing-a-models-pricing) first — it disables `maxBudgetUsd` for that model |
| `tokensEstimated`                         | `true` when the counts came from `estimateTokens()` (see below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `durationMs`                              | Wall-clock for the turn                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `toolCalls` / `toolErrors`                | Per-turn deltas                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ok`                                      | `false` for a turn that threw, or that the session's own `turnsSucceeded` counter did not count (see `sessions.md`). Falls back to "nothing was thrown" when the counter cannot be read                                                                                                                                                                                                                                                                                                                                                                                                     |
| `error`                                   | Failure text, truncated to 500 chars. Absent when the turn resolved but the engine did not count it as succeeded (an interrupted or non-SUCCESS turn), so a failed row does not always carry one                                                                                                                                                                                                                                                                                                                                                                                            |
| `refusalFallback`                         | `{ from, to, category? }` when the model refused and the engine re-ran the turn on another model (Claude Code’s refusal fallback, for example Opus 5.5 to an older Opus on a `cyber` refusal). Absent otherwise                                                                                                                                                                                                                                                                                                                                                                             |
| `origin`                                  | `engine` on a turn the engine started itself (a `/loop` tick, a scheduled wakeup, a background workflow reporting back), not a send; absent on sends. Such a turn is its own row, never part of the row of a send that was waiting. A reply the engine gave without running a model (`localCommand`) has no row. Cursor reports a process's usage only as it exits, so a Cursor `/loop`'s whole usage lands on its last tick's row when the loop ends, on its own or by `session_interrupt`; `session_stop` ends it without that report, and the loop's usage is not recorded               |
| `limited`                                 | `usage` or `rate` on a turn the engine refused on a usage or rate limit, after which the session moved to its next engine (`fallbackEngines`); the turn sent again there is the session's next row, under that engine's `engine` and `model`. `budget` on a turn stopped while it ran because its session tree passed a `maxBudgetUsd` ([A turn in flight](#a-turn-in-flight)), a command's turn included, and one whose engine failed after the interrupt. Absent otherwise                                                                                                                |
| `parent`                                  | The run id — workflow, council, fan-out, ultraplan, ultrareview or autoloop — when the turn belongs to one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `delegatedBy`                             | The session whose agent delegated the work, on a turn of an agent it started (`delegation`). Absent otherwise                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `nodeKind`                                | The kind of work the row was, when it is not a plain send: `fanout` (a fan-out agent), `swarm` (a turn a swarm started), `compaction` (the summary turn of a compaction on an engine that cannot compact) or `aside` (a side question), or what an SDK caller passed as `sendMessage`'s `nodeKind`. Other modes' turns have none: find a council's by `parent`, its run id                                                                                                                                                                                                                  |
| `turnNote`                                | `true` on a turn whose message carried its limits note — the clock, when its time limit ends, the spend left ([sessions.md](./sessions.md#turn-limits-note)); a turn refused at a usage limit and the turn sent again on the next engine each say so for their own message. Absent otherwise, and on rows written before the note existed. Comparing rows with and without it shows what the note changes                                                                                                                                                                                   |
| `clawoVersion`                            | The claw-orchestrator version that recorded the row                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `engineVersion`                           | The engine CLI version the turn ran on, as its `--version` prints it (`2.1.332`, `0.172.0`, `2026.11.22-e9042b2`). Read when a session is created, and again when the executable has changed since the last read; a session whose engine process stays up keeps the version that process was started with. A turn that ends before the read waits for it. Absent when it could not be read, and for a custom engine or ACP agent given inline rather than as a bundled preset (an arbitrary command may not take `--version`)                                                                                                                                                                       |

Deltas rather than totals means summing a query window gives that window's spend
without double-counting.

Rows written before `clawoVersion` and `engineVersion` were recorded have neither;
every read surface takes them as they are.

A side question is a row with `nodeKind: 'aside'`. One the engine answers itself holds what it spent, which the
turn running beside it does not count again; Claude Code reports that spend with the session's next turn, so there
it is in that turn's row and has none of its own. One answered on a throwaway session (an engine with no side questions
of its own, see `session_aside`) is a row of the session it was asked of, with that
session's name, `nodeKind: 'aside'`, and the throwaway's tokens and cost. That spend
is not in the session's engine `stats`; it is in the session's `costUsd` and counts
toward its `maxBudgetUsd`.

Every send funnels through `SessionManager.sendMessage`, so council, fanout,
autoloop, workflow agent nodes and verifier fixers, cross-session inbox
deliveries, the ACP server, the OpenAI-compatible bridge, the MCP server and the
CLI are all covered by the same hook. `parent` is what lets you reassemble a
multi-agent run:

```bash
clawo runs --parent council-mh3k2x1a-1a2b3c4d
```

### Reading it

```bash
clawo runs                                   # last 24h, table
clawo runs --since 7d --engine codex         # one engine, one week
clawo runs --session my-session --json       # raw rows + summary
clawo runs --parent fanout-mh3k2x1a-b5f7c886 # every agent turn of one fan-out
clawo runs --limited budget                  # turns stopped at a spend cap
```

Over HTTP (GET query string or POST JSON body; the body wins). It takes `since`,
`session`, `engine`, `parent`, `verified=true|false`, `limited=usage|rate|budget` (any other value answers 400)
and `limit` (default 200, the newest rows):

```bash
curl "http://127.0.0.1:18796/runs?since=24h&limit=200" -H "Authorization: Bearer $TOKEN"
```

Returns `{ ok, rows, summary }`, where `summary` carries `rows`, `costUsd`,
`tokensIn`, `tokensOut`, `estimatedRows`, `verifiedRows`, `refutedRows`,
`unverifiedRows` and a per-engine breakdown `byEngine`. The dashboard
header shows the 24-hour figure from the same endpoint.

Programmatically: `manager.getRunLedger({ since, session, engine, parent, verified, limited, limit })`. The table's
STATUS column reads `stopped at spend cap` for a `budget` row and `<kind> limit, moved to the next engine` for a
`usage` or `rate` one.

A turn the engine started itself to report background work (an `origin: 'engine'` row) keeps its own row when a
send waited for it (`awaitBackground`); the send's `usage` adds its spend, but the send's row does not. Its whole
text is written to `~/.claw-orchestrator/runs/engine-turns/<session>/` (readable by its owner only), named on the
session's `engineTurns` as `textPath`.

`since` takes a relative window (`30m`, `24h`, `7d`, `2w`), an ISO timestamp or
epoch milliseconds; one it cannot parse widens the query rather than emptying it.
`clawo runs` reads the last 24 h and prints 50 rows by default.

### One row per workflow run

Turn rows say what each session spent, not whether the work was any good. As every
workflow run (`solve`, `goal`, `fanout`, council, a custom spec) ends, the kernel also
writes one **run row** to `~/.claw-orchestrator/runs/outcomes/<day>.jsonl`: `runId`,
`workflow`, `state`, `outcome` (`verified` / `refuted` / `unverified`), `costUsd`,
`durationMs`, `cwd`, `contractId`, `evidenceId`, `error`, the `branch` an isolated run
saved to, `parentSession` (the session a mode or a delegated job ran the run for), `clawoVersion`, and `agents` — the run's spend by engine, model and engine
version (`engineVersion`), from its turns under the run's id and from its goal nodes,
whose turns run inside their session and are not turn rows (a goal's `engineVersion`
is the one the process read for its engine). A goal that moved engines on usage limits
(`fallbackEngines`) has its spend split between them, each engine's part under its own
engine and model. A run that is resumed and ends again writes another row; readers keep
the latest.

```bash
clawo runs --by model                      # last 30 days, grouped by the models a run used
clawo runs --by model --workflow solve     # only solve runs
clawo runs --by engine --since 7d
clawo runs --by run                        # the run rows themselves
```

Grouped by `model` (or `engine`), a run's key is every engine/model that spent in it
(`claude:opus + codex:gpt-6.1-terra`); a run is not split between the models that took
part. Each group shows runs, verified, refuted, unchecked (no contract), the verified
rate — verified over verified plus refuted, so an unchecked run counts as neither — the
total cost, the cost per verified run and the median duration. Over HTTP:
`GET /runs/outcomes?since=30d&by=model&workflow=solve` returns `{ ok, rows, groups }`.

## Spend caps

Set `maxBudgetUsd` on a session (or on a council / fanout, which applies it per
agent). Before each turn the runtime compares the session's cumulative
`getCost().totalUsd` against the cap and refuses to send when it has been reached:

```
Budget exceeded for session "my-session" (codex): spent $1.2400 of $1.0000 cap.
Raise maxBudgetUsd or start a new session to continue.
```

The refusal is a typed `BudgetExceededError` carrying `session`, `engine`,
`spentUsd` and `capUsd`, and it happens **before** the engine is spawned. A turn that
passes the cap while it runs is stopped within about 15 seconds ([A turn in flight](#a-turn-in-flight)).

Notes:

- The check is "has the cap been reached", not "would this turn exceed it" — a
  turn's cost is unknown until it finishes, so the last allowed turn can overshoot,
  by up to what it spends between two readings, or all of it on an engine that reports
  nothing mid-turn. Size the cap accordingly.
- A cap of `0` or a negative number means _unset_, not _refuse everything_.
- Claude Code still receives `--max-budget-usd` as well: an in-CLI stop happens
  earlier and therefore costs less than an after-the-fact refusal. The CLI's cap counts
  a workflow's background agents too; when it stops them it says so on stderr with its
  running total (`Budget limit reached ($2.15 of $2); stopping background agents.`, 2.1.337),
  which the session takes as its spend, and the stopped work no longer counts as pending.
  A delegated agent or a mode's child on Claude Code gets what is left under the caps over
  the session as its own cap, so the CLI stops there too ([Modes, delegates and runs](#modes-delegates-and-runs)).
- `session_list` / `GET /session/list` expose `costUsd`, and `budgetUsd` and
  `budgetExhausted` when a cap is set, so a stalled session shows _why_ it stopped
  taking turns.
- A session that moved engines on a usage limit (`fallbackEngines`) is held to one cap
  across them: `costUsd`, `stats` and the cap check add what the engines it left spent
  to what the engine it runs on now reports. Its `failovers` in `coding_session_status`
  and on the send result list the moves.
- The turns a goal runs on its own (a `goal` workflow node on any engine, or a
  Codex goal set with `codex_goal_set`) are not sends: they write no ledger row, and
  the session's cap does not stop a goal while it runs. Their spend does count toward
  the session's total, so the next send on that session is gated by it; a `goal`
  node's spend is added to its run's `costUsd`, and `tokenBudget` and `timeoutMs` are
  the goal's own limits. A workflow run's own `maxBudgetUsd` does stop a goal node
  while it runs, once the engine has reported the spend
  ([`workflow.md`](./workflow.md#native-goal-loops)).

### A turn in flight

A cap checked only between turns would let one turn run past it for as long as it runs (an agy `/teamwork` runs
for hours). So a turn that runs under a cap — its own session's, or that of a session it works for: a planner's
for its executor, a delegating session's for its agents, a swarm's coordinator for its workers, the session a mode
or a run was started for — is also measured while it runs. Every 15 seconds clawo adds up the session tree's spend,
counting each running turn with what its engine reports so far (`ISession.liveSpend`). Past the cap it interrupts
the turn the engine's own way, kills the engine's process tree if the turn has not ended 10 seconds later, and
kills it again with `SIGKILL` 10 seconds after that. The send then ends with:

```
Budget exceeded for session "lead" (claude): spent $5.1200 of $5.0000 cap. The turn in flight on session "lead-d1" was stopped. …
```

The partial reply stays in `output`, the result has `budgetLimited: true` (as does a `session_command` result), and
the turn's ledger row has `ok: false`, the same error and `limited: 'budget'`. A send whose engine fails the
stopped turn instead of answering throws a `BudgetExceededError` with `stoppedTurnOf` set to the session whose turn
was stopped. A cap passed between a send's turns — moving to another engine or account, or waiting for the
workspace — sends no further turn, and the error has no "turn in flight was stopped" sentence.

Background work is held to the cap the same way. A send waiting for it (`awaitBackground`) has it measured from the
session's spend when the wait starts, the base moving to the landed spend after each turn that reports part of it;
past the cap the work is stopped by stopping the engine process, so the session takes no further turn, the result
has `budgetLimited: true` and the error says `The background work in flight was stopped.` A turn the cap stopped has
the background work it launched stopped with it, and nothing waits for that work: the error ends with `the
background work its turn launched was stopped with the engine process (N not reported back)`. Work the engine
stopped at its own cap (Claude Code's `--max-budget-usd`, above) sends no report: a wait for it ends there, with
`budgetLimited: true` and the cap's message. Work that stopped counting without reporting back (a grok run past
its time) ends a wait with `error` saying it may still be running, rather than as work that reported back.

What each engine reports mid-turn:

| Engine      | Read while the turn runs                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude`    | Each request's usage on the stream, sub-agents included, priced from the registry; pending background sub-agents' requests between turns too                                                                                                                                                                                                                                                                                              |
| `agy`       | The turn's own steps, and its members' transcripts as they grow (`/boost`, `/teamwork`, `/swarm` agents)                                                                                                                                                                                                                                                                                                                                  |
| `acp`       | The agent's `usage_update` cost, or its extension's turn reports, sub-agent sessions included; between prompts, while a background run counts (`acp:grok`), the turns its workers report, which stay out of the session's totals. grok 2.0.13's workers report zeros on the stream: their spend is read from grok's record of the session (`grok usage`) and added to the session's when the run reports back, so a cap sees it only then |
| `codex`     | The thread's rollout and its sub-agents', read as they grow; while a review runs on a short-lived app-server, its reviewer's rollout                                                                                                                                                                                                                                                                                                      |
| `codex-app` | The thread's live usage, and a reviewer's rollout                                                                                                                                                                                                                                                                                                                                                                                         |

`grok` in print mode, `cursor`, `opencode`, custom engines and A2A agents report nothing until the turn ends, so
they are capped by what their totals show between turns. Where the engine prices only at the end of a turn the
reading is an estimate, which is why `budgetExhausted` follows the turn's final spend.

### Modes, delegates and runs

What a session's work starts spends under the session's caps, and counts in its tree as it spends:

- A delegated agent, and a mode's child on another engine, is a session working for the session: its spend is in
  the session's tree, live, and stays there after it stops. It starts with what is left under the caps over the
  session as its own `maxBudgetUsd`, so an engine that enforces a cap of its own stops there too, on spend clawo
  cannot read while it runs (Claude Code counts a workflow's agents against `--max-budget-usd`); the tree's caps
  hold it from what clawo reads as well.
- `auto` takes no native mode whose agents' spend is seen only when it reports back (`spendAtEnd`: grok's ACP
  `/deep-research` and `/workflow`) for a session with a spend cap over it, natively or in a child: it runs clawo's
  version, which the cap holds as it spends. A route the caller or the defaults file names still takes it.
- A workflow run started for the session (a mode on clawo's route, a delegated mode job, a workflow its agent wrote)
  counts through its link to the session (`RunRecord.parentSession`), live while it runs and after; the run's outcome
  row names `parentSession`. Its cap is the least of the spec's own `maxBudgetUsd` and what is left under the caps
  over the session, and a mode is refused before a run starts when nothing is left. A run under a session's cap
  holds its own caps under that.
- A mode's result says what it cost: `mode.costUsd`, and `mode.members` with each agent's engine, model, role, tokens
  and cost (a clawo run's from the run ledger's rows for it). The run's spend is counted once, through the link, not
  charged to the session again. A native route reports the larger of what its turns reported and what the session
  spent while the mode ran: background work the turn left, and spend the engine reported with no turn (Claude Code's
  running total when its own cap stopped a workflow), are only in the second. A Codex review run as a command (an
  RPC) has its spend in the send's `usage`. A mode's text past 20,000 characters is written to
  `~/.claw-orchestrator/runs/modes/`, a delegated reply to `runs/delegates/<session>/`, both readable by their owner
  only.
- Inside a run: each map item's session is capped by the node's `maxBudgetUsd` held to its share of what is left of
  the run's; a fan-out's agents and goal agents each get an even share of what is left; a swarm node's cost is its
  coordinator's and its workers'; a goal's judges' spend is the node's (`data.judging.costUsd`, their turns ledger
  rows under the run), and they and best-of-n's selection judges share what is left of the run's budget evenly, none
  running once it is spent (the selection's reason says so).

### Zeroing a model's pricing

`pricingOverrides` sets a model's per-token rate, so the cost figures for a subscription
seat read 0 instead of an API-rate equivalent. Zeroing a rate also **disables `maxBudgetUsd`
for that model**: the cap compares the session's accrued `getCost().totalUsd` against it,
and that number is pricing-derived, so at a rate of 0 it never reaches any cap. There is
no separate token or turn ceiling behind it.

- `engine: 'claude'` is outside this: its cost is the CLI's own `total_cost_usd`, so an
  override neither zeroes a Claude row nor disables its cap. The registry rate is used only
  for the first turn of a resumed process, a turn with no `result` yet and proxy sessions (see
  below), and the CLI's
  own `--max-budget-usd` applies as well. `engine: 'grok'` is outside it for the same
  reason: it writes the engine's own `total_cost_usd` into `_stats.costUsd` and never
  consults the registry, so zeroing a model's pricing does not disable its cap.
  `engine: 'acp'` is outside it too: it takes the agent's own reported cost, or prices
  tokens from its preset's `pricing`, and never reads the registry — an agent that
  reports no cost and has no `pricing` accrues nothing, so its cap never bites.
  `engine: 'opencode'` is outside it whenever opencode reports a `cost` for its steps,
  which is then the bill; only output that carries none is priced from the registry.
  For `codex`, `codex-app`, `agy`, `custom` and the legacy engines the runtime check
  is the only one.
- `maxTurns` (and `maxRounds` on a council) still bound the work, and they are the right
  ceiling to reach for once a model prices at 0.
- In a council the cap cannot bite before an agent's second turn in any case: the first
  enters with nothing accrued, and one `sendMessage` runs up to `maxTurnsPerAgent` turns
  inside the CLI, so it can pass the whole cap on its own.
- An `opencode` session started without a model records the model each turn ran on, read
  from the conversation on OpenCode 2's held server, its failed and stopped turns included.
  On OpenCode 1 and on turns run `--standalone` it records `opencode-default`, a display name
  that cannot itself be overridden. opencode reports a cost with each model call; a turn it
  reported none for (its usage estimated) prices at the model it ran on when the registry
  knows it, and at the engine default `claude-sonnet-5-6` otherwise (`opencode-default`, or a
  model such as `opencode/big-pickle`), so zeroing a Claude subscription zeroes those turns
  too. A `cursor` session bills the model Cursor reports; `auto` and models the registry
  does not know price as `composer-2.5`.

The override is read once, in the `SessionManager` constructor, from the plugin config.
`clawo serve`, `clawo-acp` and `clawo-mcp` do not pass one, so a ledger written by those
processes prices at registry rates whichever way this is set.

## Accuracy: which engines report real usage

`costUsd` is derived from token counts times the model's price in `models.ts`,
except where the engine reports its own cost (marked in the table below).
Where the engine reports usage, those counts are the engine's own. Where it does
not, the wrapper falls back to `estimateTokens()` (characters ÷ 4) and the row is
flagged `tokensEstimated: true`; the CLI marks those costs with a trailing `~`.
The flag also marks a `grok`, `opencode` or `custom` turn that was cut off (by its
timeout or, on `grok`, a kill) after some of its requests had reported usage: the row
holds what they reported, a lower bound. A timed-out turn that had only streamed text
is estimated from that text.

| Engine      | Token counts                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude`    | Engine-reported, including the **cost** (see below)                                                                                                                                                                                                                                                                                                                                                                                                     |
| `codex`     | Engine-reported. A thread taken up with `resumeSessionId` or a fork is billed from the totals its rollout already holds, its earlier sub-agents' included, so only the session's own turns count. A turn that ends with no `turn.completed` (interrupted, stopped at a cap, timed out, failed) is billed from the newest totals its rollout recorded, a lower bound the next completed turn brings up to date                                           |
| `codex-app` | Engine-reported                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `grok`      | Engine-reported — and so is the **cost**: this engine reports `total_cost_usd`, which the wrapper passes through instead of pricing tokens from the registry, so registry drift cannot affect a grok row. A turn with no closing `end` event (timed out, interrupted, stopped at a cap, failed) reports no cost: it is billed from its requests' tokens at the registry rate, a lower bound                                                             |
| `acp`       | Agent-reported when the prompt response carries `usage`. Cost is the agent's own `usage_update` figure when it sends one in USD, else priced from the preset's `pricing`, else 0. Never estimated. When a background run reports back, an extension that reads the agent's own record of the session (`grok`: `grok usage <id>`) adds what it counts beyond what the stream reported — see [`multi-engine.md`](./multi-engine.md#acp-agents-engine-acp) |
| `cursor`    | Engine-reported (`usage`: input without cache reads, which are added on top), else estimated; priced as the model Cursor reports                                                                                                                                                                                                                                                                                                                        |
| `opencode`  | Engine-reported when the run JSON carries `tokens`, else estimated. The **cost** is opencode's own per-step `cost` when it reports one, else priced from the registry                                                                                                                                                                                                                                                                                   |
| `agy`       | Engine-reported when the result event carries usage, else estimated                                                                                                                                                                                                                                                                                                                                                                                     |
| `custom`    | Depends on the CLI; estimated when it emits no usage                                                                                                                                                                                                                                                                                                                                                                                                    |

How a `claude` row's cost is taken:

- The `result` event's `total_cost_usd` is used as-is, so pricing-table drift
  cannot affect a Claude row.
- That figure is the session's running total, so a turn's cost is the difference
  from the previous report.
- A process started with `--resume` (a model switch, a session recovered after a
  restart) reports a total that includes the resumed history. Its first report is
  taken as a baseline, and that one turn is priced from the registry instead, so
  the history is not billed twice (`maxBudgetUsd` gates against this number).
- What a turn spends before its `result` comes is priced from the registry until the
  next report replaces it, so a turn that timed out is in its row and counts toward the
  cap, also when the session is stopped before the CLI reports it.
- Proxy sessions (a non-Claude `model` with `baseUrl` set) use the registry
  estimate instead: the CLI believes it is running `opus` while another provider
  serves the tokens, so its own figure would be Opus list price.

### What "input tokens" means is not the same on every engine

Two engines can report `input` and `cached` and mean different things by them,
and the difference decides whether the cost math may subtract one from the other:

| Engine     | Its own arithmetic for one turn                      | `input` contains cached reads |
| ---------- | ---------------------------------------------------- | ----------------------------- |
| `codex`    | `total 19704 = input 19699 + output 5`               | yes                           |
| `grok`     | `total 30034 = input 19393 + output 17 + read 10624` | no                            |
| `opencode` | `total 26315 = input 58 + output 17 + read 26240`    | no                            |
| `claude`   | `input_tokens 2` against `cache_read 47371`          | no                            |

On an engine that excludes them, cached reads and cache writes are billed **on
top of** `input`, and the prompt the turn actually carried is the sum of all
three — which is what `contextPercent` measures. Reading `input` alone reports a
nearly-full context as empty on any resumed conversation, because the history
arrives as cached reads.

Anthropic bills cache _writes_ above the input rate, and the premium depends on
the TTL (1.25x for the 5-minute cache, 2x for the 1-hour one); the Claude
estimate prices both tiers from the split the engine reports. Elsewhere cache
writes are priced at the plain input rate, which is a floor rather than an exact
figure — one more reason to prefer the engine's own `total_cost_usd` where it
offers one.

So on an estimating engine the cap is best-effort. It will stop a runaway session;
it is not an accounting guarantee, and it is not a substitute for the spend limits
your provider offers.

Cost figures are also only as good as the pricing table: a model missing from
`models.ts` is priced as its engine's default model (with a warning in the log),
and subscription plans (Claude Max, ChatGPT Pro) bill nothing per token while the
ledger still reports the API-rate equivalent. Read `costUsd` as "what this would
cost at API rates".

## `ok` vs `verified`

A row carries two different judgements.

- **`ok`** — the engine's own terminal verdict for that turn. Codex fails a turn
  that emits `turn.failed` while exiting 0. It is a careful signal, but it is the
  engine talking about itself.
- **`verified`** — an acceptance contract ran against the work and every required
  check passed. That is the runtime's own measurement.

Three states, not two:

| `verified` | Means                                               | CLI column |
| ---------- | --------------------------------------------------- | ---------- |
| `true`     | A contract ran and passed                           | `yes`      |
| `false`    | A contract ran and a required check failed          | `NO`       |
| absent     | **No contract was declared. Nothing checked this.** | `—`        |

Absent is not false. An unchecked run is not a failed one, and reading it as
either would make the ledger useless for the thing it is for.

### Where the verdict comes from

`verified` is **not written at turn time**, deliberately. The turns that produce
the work all finish before the verifier that judges it, so stamping a verdict on
them as they are written would be inventing one. It is joined in at read time
from the run record via the row's `parent`, by `annotateVerdicts()`. A standalone
`verify_run` writes no row at all: its result is the evidence bundle it returns.

Two consequences worth knowing:

- A raw `runs/*.jsonl` line usually has no `verified` field. Read through
  `clawo runs` / `GET /runs` / `getRunLedger()` to get the join.
- Filtering on `--verified` happens _after_ the join. Pushing the filter into the
  ledger read would match on a field no row carries yet and return nothing.

### Verification row fields

| Field                      | Source                                                                                                                                                          |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verified`                 | Joined from the run record: `true` for `verified`, `false` for `refuted`, absent for `unverified` (see above)                                                   |
| `evidenceId`, `contractId` | Joined from the run record: the evidence behind its current verdict, and the id of its run-level contract                                                       |
| `nodeKind`                 | The kind of work the row was, as `nodeKind` in the table above                                                                                                  |
| `repoLang`                 | Detected from a manifest (`package.json`, `pyproject.toml`, `go.mod`, …). Never guessed — a wrong label would corrupt the comparison the field exists to enable |
| `taskKind`                 | Caller-declared only, through `sendMessage`'s `taskKind` option; no tool or route sets it. Never inferred from the prompt                                       |

All are optional and absent on rows written before 6.0.0. The reader already
skips unknown and missing keys, so old shards stay readable; nothing backfills
them, because we cannot know retroactively.

```bash
clawo runs --since 7d --verified     # only turns whose contract passed
clawo runs --since 7d --refuted      # only turns whose contract failed
clawo runs --parent wf-mh3k2x1a-a1b2c3   # every turn of one workflow run
```

## Related

- [`verification.md`](./verification.md) — what a contract is and how a verdict is produced
- [`workflow.md`](./workflow.md) — where run records live
