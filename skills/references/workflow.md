# Workflow kernel — durable runs

A durable executor for workflow runs: what is running, what happens when a step
fails, when to stop, and how to come back after the process dies.

## Every mode runs on it

`workflow_start` runs a spec you write or a [built-in template](#built-in-templates);
`clawo solve`, `clawo fanout` and `clawo goal` start the same templates from a
terminal. The mode tools run on the same kernel: `council_start`, `fanout_start`,
`ultraplan_start`, `ultrareview_start` and `autoloop_start` each create a kernel
run, and so does an UltraApp build. The modes' result shapes — `CouncilSession`,
`FanoutSession`, `UltraplanResult`, `UltrareviewResult`, `AutoloopState` — are
_projected_ from the run record, so `workflow_list` lists every one of them. A mode a session runs on clawo's
route (`session_send` `mode`, a delegated job; [sessions.md](./sessions.md#modes)) is a kernel run too, started for
that session ([Runs started for a session](#runs-started-for-a-session)): one of the
[mode templates](#mode-templates), a swarm node, the goal workflow, or a declarative spec.

The mode engines (`Council`, `Fanout`, the autoloop planner/coder/reviewer
dispatcher) do the work; the kernel owns lifecycle, persistence and listing. A
run's record stays on disk until you delete it.

## Durability contract

Every state transition is checkpointed **before the next step begins**:

```
~/.claw-orchestrator/wf/<runId>/        (override with CLAWO_WF_DIR)
  spec.json         the WorkflowSpec, written once, never mutated
  run.json          the mutable checkpoint, rewritten atomically (tmp + rename)
  events.jsonl      append-only audit + SSE source
  incarnation.json  which creation of this run id this is, and its fence counter
  lease.json        who is executing it right now (removed when the run ends)
  lease.lock        the exclusive lock every write takes, present only while held
  .tx/              a committed batch awaiting application (see below)
  nodes/<id>/       per-node artifacts
  evidence/<id>/    evidence bundles
```

Splitting the immutable spec from the mutable checkpoint is what makes recovery
total: if `run.json` is missing or half-written, state is rebuilt by replaying
`events.jsonl` against `spec.json`: the run's state and outcome, and each node's
state, attempts, visits, output preview and evidence id, with the directory, session,
limits, forum, worktree and contract fingerprints the run started with. A log from before those
were kept, of a run whose spec names no `cwd`, does not say where the run worked, and
its resume is refused. Node payloads (`data`), cost, consensus votes, the base commit and the test snapshot are only in
`run.json`. The atomic rewrite makes that path rare; the replay makes it
survivable anyway.

A kernel resumes at a **node boundary**, never mid-node, and at the node the run
was on — not at the first pending node, since a node on a branch the run never
took stays pending. Nodes already marked succeeded are not re-run; the node that
was in flight when the process died is retried from the start, because a
half-finished node left no result to trust. A `subflow` node goes on with the child
run it was waiting for instead, and a fan-out with its goal agents' runs, in the
worktrees they had; a child that was cancelled is started anew. A node that had finished just before
the process died continues at its successor; a router is evaluated again, since
its choice is not recorded. A run parked at a `human_gate` parks there again.

A process that stops cleanly leaves its runs the same way. On SIGTERM or SIGINT —
a host reboot, a service restart, an upgrade, Ctrl-C — `clawo serve` marks each
live run `suspended` (`{ at, reason }` on the record; `execution: suspended` in
`workflow_status`), freezes its checkpoint, stops its executors without
recording their failures, and hands the claim back. The run stays non-terminal
with its running node to be run again, exactly as after a crash, and the next
resume clears the mark and copies it onto the resume entry. A shutdown is not a
cancel: only `workflow_cancel` ends a run as `cancelled`.

A run whose process ended without stopping it — killed, or gone with the host —
has no mark, but no process holds it either: its lease names a process that is
gone. `workflow_status` reports it `execution: suspended` like a suspended run,
and `workflow_list` flags it `detached`. Either kind runs again only when
resumed, and `workflow_cancel` ends either from any process: it claims the run,
marks its interrupted nodes and the run `cancelled` without running anything,
counts the spend a goal node checkpointed but never reported in the run's cost,
and hands the claim back. A run another live process holds is cancelled only
there (`cancelled: false` here).

Steers survive a restart. They are logged when they arrive and recorded as
consumed when the node that took them finishes, so on resume every steer no
finished node consumed is queued again — including one a node was holding when
it died, which goes to that node's retry. When an attempt fails after it took a
steer, the next attempt is given the steer again: it starts a new session that
has not seen it. An `agent` node with a `sessionName` goes on in the same
session, so its agent may see the steer twice. A `goal` node delivers steers into
the running turn as they arrive, so one delivered before a crash is delivered
again after the resume; one it took and never handed over (the goal ended with
no turn running) goes back to the queue when the node ends, for the next node,
and is not counted as consumed by the goal.

**This makes node execution at-least-once, not exactly-once.** There is no
idempotency key and no side-effect commit marker, so a node that wrote files and
then died before its checkpoint runs again from the top. Workflows whose nodes
are not safe to repeat need to make them safe.

A resume records the interruption on the node it found running (`interrupted` in
the node's record, a count, cleared when the node ends). An `agent` node, and a
`goal` node that starts a new thread, then get a note ahead of their prompt: the
step was interrupted and is running again from the beginning, so check what the
earlier run already did — jobs it submitted, messages it sent, services it
called, files it wrote — before doing it again. A `goal` node that picks its
thread back up has that conversation already and gets no note.

Resume is explicit — `workflow_resume` or `clawo workflow resume` — not automatic.
Resuming a run that already ended returns it unchanged. A resume re-checks with the
contract the run started with; rules a caller declares at the resume are recorded as
drift when they differ, never applied, and every resume is listed on the run
(`resumes`) — see [verification.md](./verification.md#which-rules-a-verdict-was-reached-under). Custom-engine configs are
never written to disk (they can carry credentials), so a run whose agents used one
is resumed through `workflow_resume` with `agentCustomEngineRefs:
{ "<agent>": "<REF>" }`, each config read as JSON from `CLAWO_CUSTOM_ENGINE_<REF>`
(upper-cased) on the orchestrator's host.

### One owner, and one way to write

Executing a run means holding a **`RunGuard`** — a capability, not a flag. It
names four things, and all four are checked on every durable write:

| Field           | What it pins down                                       |
| --------------- | ------------------------------------------------------- |
| `incarnationId` | which _creation_ of this run id this is                 |
| `ownerId`       | which `RunKernel` instance (never the pid)              |
| `acquisitionId` | which claim by that owner                               |
| `fence`         | monotonic within the incarnation, for ordering and logs |

- **`commit(guard, batch)` is the only way to change anything durable.**
  Checkpoints, events and node artifacts all go through it, inside one `O_EXCL`
  critical section that verifies the guard first. The raw writers are not
  exported, so there is no path around it.
- **A batch lands whole.** It is staged in a scratch directory and published by a
  single atomic directory rename; the rename is the commit point, and what
  follows is replayable application of an already-committed transaction. A reader
  finishes any transaction a crashed owner left, and applying is idempotent — the
  manifest records the event log's length from before, so recovery truncates and
  re-appends rather than duplicating.
- **Creating a run and claiming it are one step.** The run directory is made with
  a non-recursive `mkdir`, which _is_ the claim — it fails for everyone but the
  first caller, so two processes creating the same id cannot both succeed.
- **The lock is exclusive, and release is not "unlink that path".** A vanished
  lock is retried rather than treated as stale debris; a genuinely stale one is
  broken by atomic rename; and a holder removes the lock file only if it is still
  the one it created.
- **A published transaction is authoritative before it is applied.** Readers
  finish any pending transaction first, and refuse rather than hand back the
  older checkpoint if it cannot be applied. Applying carries a marker written
  after the last data step, so a failure during cleanup cannot make a healthy
  transaction permanently unapplicable.
- **`delete` claims before removing**, so no other process can resume the run
  while its directory is being removed.
- **Contention is not a takeover.** `commit` reports `committed`, `superseded` or
  `blocked`, and only `superseded` is permanent. The lock waits briefly rather
  than failing on sight, and an owner that still cannot write stops _and hands
  its claim back_ — a live local pid is never judged stale, so a lease left
  behind by a stopped run could otherwise never be taken over.
- **Copy-on-write.** A change is applied to a clone, committed, and adopted only
  if the disk accepted it, so the record a superseded owner hands back to its
  caller stops advancing too.
- **A deleted run id is a new run.** The fence lives in `incarnation.json`, which
  survives `releaseLease` (so the counter never restarts while the run exists)
  and dies with the run directory (so the next run under the same id gets a new
  random `incarnationId`). An abandoned attempt from a deleted run therefore
  cannot write into a new run that reuses its id.
- **Re-acquiring supersedes.** A second claim, even by the same owner, mints a
  new `acquisitionId` and kills the previous guard.
- **Owner identity is not the pid.** Two kernels in one process share a pid;
  each has its own owner id, or both would read the other's claim as their own.
- **Atomic acquisition.** The check and the write happen inside the lock, so two
  processes cannot both see "free" and both claim the run.
- **An independent heartbeat.** Renewed every 15 s on a timer, not only at
  checkpoints: a run executing one long node makes no checkpoints, and must not
  look abandoned for it. On the same host a live pid is the authority and is never
  judged stale for going quiet; the heartbeat is the fallback for a holder on
  another machine, whose lease goes stale after 60 s without a renewal.
- **A pid names its owner only within one boot.** On Linux the lease also records
  the host's boot id and the owner process's start time. A lease taken under
  another boot is stale, and so is one whose pid is alive but now belongs to a
  process started at a different time: after a reboot, or once the owner exits,
  the pid can be reused by an unrelated process and would otherwise keep the run
  locked. Leases without these fields are judged by the pid alone.
- **One run per id.** Starting a run with the id of an existing run is refused and
  leaves that run alone, live or finished. A run still live in this process whose
  directory was deleted is stopped before its id is used again: two live runs
  sharing an id would write over each other's checkpoints.

A second process trying to resume a run someone else is executing is refused by
name, with the owner's pid and host in the message.

One thing deliberately sits outside the guard: **evidence bundles**. They are
written by the verifier as its checks run, under
`evidence/<node>-v<visit>-<attempt>/`,
and they are append-only artifacts, never read as state. What makes a bundle
authoritative is the run record's `evidenceId` pointing at it, and that reference
_is_ committed under the guard. So a bundle left behind by an owner that has been
superseded is inert: nothing refers to it, and the run it belonged to did not get
to claim it.

The checkpoint and the events describing it are written by one transaction, so
they cannot disagree: a commit either lands both or neither. The replay is a
plain fallback for a lost `run.json`. A run that lost both it and the event log
is unrecoverable and reads back as "not found".

## Node kinds

| Kind                                | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agent`                             | One session, one turn. A new session per attempt unless `sessionName` pins one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `fanout`                            | N agents in parallel on a shared prompt, optional synthesis pass. Succeeds when at least one agent does. An agent also takes `jsonSchema` (its result's `structured`; the node's `structured` is the array of them), `workspace: 'worktree'` ([below](#worktree-agents-and-picking-a-winner)), `allowedTools` and `disallowedTools` (`claude` and `grok`), `ultracode` (a Claude Code agent's workflows) and `mode` or `command`; agents and the synthesis wait for the background work their turn launches, and return what it reported                                                                                                                                 |
| `council`                           | The council engine; its votes are recorded as advisory. Fails only when the council itself errors                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `verifier`                          | Runs an acceptance contract, writes evidence — see [`verification.md`](./verification.md). `"contract": "run"` with no run-level contract passes through and verifies nothing; an inline contract with a required check that cannot be read, or with no checks left, is refused at start; `fixer.allowedTools` and `fixer.disallowedTools` (`claude` and `grok`); `commitFixes`, committing what each fix round changed on the directory's branch, so a later node's worktrees have the repair; `candidates` (a fan-out node whose agents worked in worktrees) and `select` (`{ metric?, judges? }`), to pick one of their branches and land it before the checks ([below](#worktree-agents-and-picking-a-winner)) |
| `human_gate`                        | Parks the run until a person answers; a rejection fails the run. It asks as the orchestrator's `ASK @user` on the run's forum ([Control](#control))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `router`                            | Picks the next node from declarative conditions; a backwards route is the loop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `subflow`                           | Runs another workflow as a child run and adopts its verdict, with the tree digest the verdict was taken against; a child that ends `unverified` hands up no verdict                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `autoloop`                          | A long-lived Planner / Coder / Reviewer loop; its executor is injected. On the node's first visit (`visits === 1`) the shared fresh-start boundary applies (dirty-worktree refusal + run-local `tasks/<config.runId>/.gitignore`); resume and later visits skip it.                                                                                                                                                                                                                                                                                                                                                                                                      |
| `goal`                              | One objective on one thread, run until the goal finishes: a Codex `codex-app` thread, a Claude Code session, or a conversation on another engine — see [below](#goal)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `map`                               | One agent per item of an earlier node's structured output, engines in turn, at most 32 items; its own structured output is each item's result, in order                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `swarm`                             | A clawo swarm as one step: a coordinator adds workers on any engines, who work on one board; succeeds when the swarm ends `done`, with the coordinator's summary as output                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ultraapp_synth`, `ultraapp_deploy` | UltraApp's synth and deploy stages; their executors are injected too                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

### Spec and node fields

**Engines are fixed when a run starts.** An `agent` or `goal` node, a fan-out or council agent, a map agent, a
swarm coordinator, or the fixer of a verifier that repairs (`fixOnFailureRounds` above 0), that names no engine is
given the configured default engine (`clawo config`, Claude Code out of the box) in the run's spec
when the run starts, so a resume after the default changed keeps the engine its sessions and threads belong to.
A run recorded before this was done resumes with what an unnamed engine meant then: Claude Code for sessions,
Codex for goals.

A `WorkflowSpec` is `{ name, nodes, cwd?, contract?, maxNodeVisits?, forum? }`. `cwd` is
the run's working directory (a start call's `cwd` overrides it), `contract` is the
run-level acceptance contract, `maxNodeVisits` (default 50) bounds every loop, and
`forum` gives the run's agents a shared forum ([below](#the-run-forum)); a forum
config that is malformed, or a forum whose agent names cannot be addressed, is refused.
A spec is checked before anything runs: a missing name, no nodes, a missing or
duplicate node id, a `next`, route or `default` naming a node that does not exist,
a route with no condition, a `retry.max` that is not a non-negative integer, a
`timeoutMs` that is not a positive number, and a `maxNodeVisits` that is not a
positive integer are all refused.

With a run-level contract the kernel appends one more node, the verifier
`__verify`, unless a node already declares `"contract": "run"`.

Every node has an `id` and a `kind`, plus these optional fields:

| Field       | Default                                                                                                    | Meaning                                                                                                       |
| ----------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `next`      | the next node in `nodes` order                                                                             | Explicit successor; a router ignores it and uses `default`. The run ends after the last node in `nodes` order |
| `retry`     | `{ "max": 0 }`                                                                                             | `max` extra attempts per visit, waiting `backoffMs` (default 1000) × the attempt number between them          |
| `timeoutMs` | 30 min; none for `autoloop`, `goal` and `subflow` nodes; on `fanout`, its agents one after another (below) | Wall clock for one attempt                                                                                    |
| `onFailure` | `fail`                                                                                                     | `fail` ends the run; `continue` records the failure and moves on                                              |

The kind-specific fields:

| Kind                                | Fields                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent`                             | `prompt` (required); `engine`, `model`, `effort`, `acpAgent` (a bundled ACP preset id, for `engine: "acp"`), `a2aAgent` (an A2A agent's preset id or URL, for `engine: "a2a"`); `cwd` (default: the run's); `inputs`, nodes whose output it reads before its prompt (framed as data, at most 12,000 characters each with the path of the whole; a map's items and a fan-out's agents each apart, with an even share of 96,000 characters, between 3,000 and 12,000 each, and a map item's whole reply read from its file; a node that has not run is left out; an agent or goal node's output is read from the handover it posted on the run's forum); `continueConversation`, to keep one conversation across this node's visits without naming it; `sessionName`, to keep one conversation across visits and nodes (each turn's process stops, and the next start under the name resumes the conversation; the name outlives the run, so make it unique to the run; a name of a session already running fails the step, which never takes over a session it did not start); `permissionMode` (default `bypassPermissions`, held to the session a run is for — [below](#runs-started-for-a-session)); `appendSystemPrompt`, standing instructions for the session; `allowedTools`, tools the session runs without asking, and `disallowedTools`, tools it may not use (engines `claude` and `grok`; `allowedTools` is ignored on the others, `disallowedTools` refused at start); `jsonSchema`, a reply that is a JSON value conforming to it, which becomes the node's `structured` output ([below](#structured-output)); `mode` or `command`, its turn as a mode or through an engine command ([below](#modes-and-commands-on-members)); `mergeBranchesOf`, map or fan-out nodes whose agents worked in worktrees, whose branches are listed in the prompt in full and must each (every item or agent that succeeded) be merged into the directory's HEAD once the turn ends, else the node fails naming the one that is not; `commitTurn`, committing what a turn that succeeded changed on the directory's branch, so a later node's worktrees, which start from HEAD, have it (files that were uncommitted before the turn and that it left alone are not part of the commit); `fallbackEngines`, engines the session goes on on when a turn hits a usage limit (see [sessions.md](./sessions.md#going-on-on-another-engine-at-a-usage-limit)) |
| `fanout`                            | `prompt` (required, the shared task) and `agents` (required); `synthesize`, `synthesisEngine` (default: the configured default engine), `synthesisModel`, `synthesisAcpAgent`, `synthesisA2aAgent`, `synthesisPermissionMode` (ignored — it runs read-only); `maxTurnsPerAgent` and `maxBudgetUsd`, per agent; `cwd`; `agentTimeoutMs`. An agent's own `cwd` (absolute, or relative to the node's) starts it in a directory of its own, so agents that each write code do not edit the same files; every result records the `cwd` it ran in. An agent with an `objective` runs as a goal instead of one turn (on any goal engine, `acp` with `acpAgent`, `a2a` with `a2aAgent`; omitted, the configured default if it runs goals; `tokenBudget`, `timeoutMs`, `stallMs`, `capacityRetry`, `fallbackEngines` as on a goal node). A turn agent's `fallbackEngines` moves its session on a usage limit, as a session's does: each goal runs in a child run of one `goal` node, checkpointed in `data.goalRuns`, so a resumed parent reattaches to it instead of starting it again (a retry or a later visit of the node starts new ones), and its result carries `goal: { runId, status, tokensUsed, threadId }`. Goal agents start beside the turn agents, and take turns with the other writing agents that share their workspace like any writing agent (see below); `synthesize` is refused with them. A goal agent's `timeoutMs` counts from when the fan-out starts it, a wait for its workspace included; without one, the node's timeout bounds it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `council`                           | `task` (required) and `agents` (required); `projectDir` (default: the run's cwd); `maxRounds` (default 15, as for `council_start`); `maxTurnsPerAgent` and `maxBudgetUsd`, per agent; `defaultPermissionMode`; `agentTimeoutMs`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `verifier`                          | `contract` (required): an inline contract, or `"run"` for the run-level one; `cwd` (default: the run's); `fixer`, the engine, model, permissions and sandbox of a fix-on-red session (default: the default engine, written into the spec when the run starts, and `bypassPermissions`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `human_gate`                        | `prompt` (required)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `router`                            | `routes` (required): `[{ "when": <condition>, "to": <node id> }]`, first match wins; `default`, taken when nothing matches (omitted: fall through to the next node)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `subflow`                           | `workflow` (required): an inline `WorkflowSpec`, or the id of an existing run, whose stored spec runs again as a new child run. Template names do not resolve here                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `goal`                              | `objective` (required); `engine`, `cwd`, `model`, `effort`, `sandboxMode`, `launcher`, `threadId`, `tokenBudget`, `capacityRetry`, `stallMs`, `acpAgent` (for `engine: "acp"`), `a2aAgent` (for `engine: "a2a"`), `disallowedTools` (`claude` and `grok`; refused at start on the others), `nativeGoal` (the engine's own goal loop — see [Native goal loops](#native-goal-loops)), `fallbackEngines` (engines the objective goes on on at a usage limit), `workspaceLock` and `workspaceLockTimeoutMs` (see below), `command` (an engine command each of clawo's goal turns goes through; refused with `nativeGoal` and on `claude` and `codex`), `judge` (judges on other engines decide when the goal is met — [Judges](#judges)) — see [Goal](#goal)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `map`                               | `over` (required): `{ node, field? }`; `agent` (required): an engine binding (`engine`, `model`, `effort`, `acpAgent`, `a2aAgent`) with `prompt` (required, a template: `{{item}}`, `{{item.<key>}}`, `{{index}}`), `permissionMode`, `sandboxMode`, `allowedTools`, `disallowedTools`, `appendSystemPrompt`, `jsonSchema`, `cwd`, `timeoutMs` (one item's turn, default 30 minutes), `workspace: 'worktree'`, `mode` or `command`; `engines`, given to the items in turn; `maxItems` (at most and by default 32); `concurrency`; `cwd`; `maxBudgetUsd`, each item's cap — see [Map nodes](#map-nodes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `swarm`                             | `task` (required); `coordinator` (required): an engine binding with `permissionMode`, `sandboxMode`, `allowedTools`, `disallowedTools`, `appendSystemPrompt`, `fallbackEngines`; `swarm` (required): the swarm spec, as on `session_start` (`engines`, `maxWorkers`, `maxTurns`, `turnTimeoutMs`); `cwd`; `timeoutMs` (default 2 hours) — see [Swarm nodes](#swarm-nodes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `autoloop`                          | `workspace` and `config` (the `autoloop_start` options). Started by `autoloop_start`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ultraapp_synth`, `ultraapp_deploy` | `appRunId`, `runDir`, `slug`; the deploy stage adds `version` and `codebasePath`. Started by UltraApp builds only: `workflow_start` refuses them, inline subflows included                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

An entry in a fan-out's or council's `agents` takes `name` (required), `engine`,
`model`, `effort`, `acpAgent`, `a2aAgent`, `persona`, `prompt`, `permissionMode`, `sandboxMode`
(forwarded to the seat's session; how a mode is applied is engine-specific) and
`baseUrl`, and `mode` or `command`; a fan-out agent also takes `jsonSchema`, `workspace`, `allowedTools`,
`disallowedTools` and `ultracode`, and a council agent `ultracode` and
`emoji` (shown with its name in its charter and the transcript). An agent
node and each of these entries use `engine`, `model` and `effort` the same way;
`effort` accepts `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, or `auto`, and
omitting any of them preserves the session default. `customEngine` is not a spec
field — a spec is written to disk and a custom-engine config can carry
credentials — so custom engines reach a run in memory, through `fanout_start` or
`council_start`, and are re-supplied on resume as described above.

A fan-out's synthesis pass always runs read-only — `permissionMode: "plan"` and
`sandboxMode: "read-only"` (`plan` alone on `acp`, which cannot be held to a
sandbox) — whatever `synthesisPermissionMode` says: it reads the agents' answers
and writes one of its own, in the directory the agents shared. In a run started for
a session that denies tools it is denied them too: a `synthesisEngine` that cannot be
held to that fails the node before its agents start, and with none named an agent's
engine that can stands in for the default.

Any other agent on `acp` that is to read only, because it sets both `permissionMode: "plan"` and
`sandboxMode: "read-only"` or because the run is for a session that only reads, runs under `plan` alone as well. One
that sets `sandboxMode: "read-only"` by itself is refused, and so is a goal on `acp` that sets it.

A council agent's `persona` is its role; one with no `persona` uses its `prompt`
instead. Fan-out agents may also set `persona` for role instructions. When no non-empty
per-agent `prompt` exists, the executor sends the persona followed by a
`## Shared task` section containing the node's shared prompt. A non-empty
per-agent `prompt` remains a complete override and takes precedence over both
persona and the shared task. The spec stores `prompt` and `persona` separately,
so a resumed node reconstructs the same message.

An `agent` node's turn runs as long as the node may: its `timeoutMs`, or the kernel's node default (30 minutes).
Cancelling the run, or the attempt timing out, stops the node's session — and the commands its engine started —
rather than leaving it at work beside a retry. Every directory a run works in (its `cwd`, each node's and each
fan-out agent's) is checked at start as a session's is, so a system or credentials directory is refused.

On `fanout` and `council`, `timeoutMs` bounds the whole node and `agentTimeoutMs` one
agent's send (30 minutes by default on both). A fan-out writes each agent's output, and the synthesis, to
`outputs/<agent>.md` and `outputs/synthesis.md` in the run directory (`outputs/<node>/<agent>.md` and
`outputs/<node>/synthesis.md` in a workflow with more than one fan-out), and its results name them (`outputFile`,
`synthesisFile`); an agent whose send timed out is `timedOut: true`, with what it had streamed as its output. They differ because agents beyond the free session slots wait for one, and writing agents that share a workspace take turns, so
the node can run several agents' worth of time. Without `agentTimeoutMs`, `timeoutMs`
serves as both. A `fanout` node without `timeoutMs` is bounded for the worst case — each turn agent's
`agentTimeoutMs` plus 30 s to start, then the synthesis, then each goal agent's `timeoutMs` (30 minutes when it
sets none) plus 30 s, one after another. `fanout_start`, `ultrareview_start`,
`council_start` and the built-in `fanout`, `council` and `solve` workflows set both: the
agent's own default, and a node bound for the worst case — one agent at a time, every
retry taken.
Cancelling a fan-out (the run, or `fanout_abort`) stops its agents' turns in flight, one still starting included,
and starts no other.

`agent`, `fanout` and `goal` nodes also take `workspaceLock` (`serialize`, the default, or `off`), passed to
their sessions as the session field ([sessions.md](./sessions.md#workspace-turns)): sessions that can write to
the same workspace — one git work tree, or one directory outside git — take turns, across runs and every clawo
process on the machine. A goal holds its workspace while the goal is active, since its turns follow one another
without a send; a writing session in the same workspace waits for the goal to stop, finish or be paused, and a
goal set or resumed while another writer holds the workspace waits for it. A `goal` node also takes
`workspaceLockTimeoutMs`, how long it waits each time (default one hour).

A fan-out's writable agents that share a workspace — turn agents and goal agents alike — therefore run one after
another, inside the node's worst-case bound above: a goal agent keeps the workspace for its goal's whole active
stretch, and lets it go while its goal is paused or waits out a usage limit. Its read-only agents (read-only as
[sessions.md](./sessions.md#workspace-turns) defines it) and agents each in a workspace of their own (a git work
tree of its own, such as another worktree or clone, or a directory of its own outside git) run in parallel. Every
agent of a fan-out waits for its workspace for as long as the node may run (the node's `timeoutMs`, or the bound
above). `workspaceLock: "off"` on the node runs its writable agents in parallel too, where they may overwrite each
other's edits. A run with `isolation: "worktree"` works in a workspace of its own.

Parallelism is the `fanout` node rather than a general parallel/join construct.
Fan-out is the shape every existing mode actually needed, and a join barrier would
add failure modes (partial joins, orphaned branches) that nothing here exercises.

### Structured output

An `agent` node with `jsonSchema` — the schema object, its JSON text, or a file path relative to the node's
directory — asks for a reply that is one JSON value conforming to it. The value, validated as a session's
`jsonSchema` reply is ([sessions.md](./sessions.md#sending-messages)), is the node's `structured` output on the run
record; a reply that carries none fails the node, and a visit that produced none clears the last one. A `map` node's
`structured` is an array in its items' order: each item's value with `agent.jsonSchema`, its reply text without,
`null` for an item that failed. A `fanout` node whose agents have `jsonSchema` has the same array in its agents'
order, each agent's value also on its result as `structured`; `data.results[i]` carries no value of its own.

A node keeps at most 256,000 characters of structured output. An array's values share that evenly (about 7,900
characters each for 32 items, 85,000 for 3), each held once; a value over its share fails its item, with `no
structured output: the structured output is N characters, more than the M each of the node's K values may take
(256000 together)`. What reads `structured`: a `structured_eq` route ([Routing](#routing-is-not-an-expression-language)),
a later `map` node's `over`, and a mode's result.

### Map nodes

A `map` node runs one agent per item of an earlier node's structured output: `over: { node, field }` names the
array (`field` a dotted path, `items` or `review.findings`; empty, the value itself). Each item gets one turn of a
session of its own, with `agent.prompt` filled in for it: `{{item}}` is the item (a string as it is, anything else
as JSON), `{{item.<key>}}` one field of an object item, `{{index}}` its 1-based position. The item came from an
agent, so it is fenced as data; a prompt that names no `{{item…}}` gets the item after it.

```json
{
  "id": "research",
  "kind": "map",
  "over": { "node": "plan", "field": "questions" },
  "engines": ["codex", "claude:opus", "agy"],
  "agent": { "prompt": "Research this sub-question and cite your sources: {{item}}", "sandboxMode": "read-only" }
}
```

- `engines` (`"codex"`, `"claude:opus"`, `"acp:<preset>"`) are given to the items in turn, each item taking its
  model and effort from its own entry; absent, every item runs on the agent's engine. A custom engine is refused.
- At most `maxItems` items run (32, the default and the limit); the rest are cut, and the node's output says how
  many. No more run at once than there are free session slots, and `concurrency` when set. The results are in the
  items' order whatever order they finish in; each item's reply is written to `outputs/<node>-<n>.md` in the run
  directory.
- `agent.timeoutMs` bounds one item's turn (30 minutes by default, longer for an item that runs as a mode or a
  command that needs it); `maxBudgetUsd` caps each item's session, held to what is left of the run's. Under a run
  cap, the items running at once each reserve a share of what is left — the least of the node's `maxBudgetUsd` and
  what is left divided by the items that may start — and give back what they did not spend when they end; an item
  waits while the running ones hold all of it, and the node fails with `the run's budget is spent (maxBudgetUsd)`
  only when nothing is left and no item runs.
- `agent.workspace: 'worktree'` runs each item in a git worktree of its own on the branch
  `clawo/fanout-<run>/<node>-item-<n>` (`<node>-v<visit>-item-<n>` on a revisit, which starts from HEAD as it is then,
  and `<node>-v<visit>a<attempt>-item-<n>` on a retry, so it never works in the worktree of the attempt the kernel gave
  up on, which may still be running), as a fan-out agent's: what the item leaves is committed to its branch and the
  worktree removed; the branch and commit are on the item's result and named in the output's heading for it. It is
  refused with `agent.cwd`.
- `agent.allowedTools` and `agent.disallowedTools` reach an item on Claude Code or Grok; an item on another engine
  runs without the allowed ones and is refused with denied ones, as is an item on the agent's own engine whose
  `fallbackEngines` names an engine that cannot hold them.
- `agent.mode` runs every item as that mode, `agent.command` each item on the agent's own engine through that
  command ([below](#modes-and-commands-on-members)).
- The node succeeds when at least one item does.

### Swarm nodes

A `swarm` node runs a clawo swarm ([sessions.md](./sessions.md#swarm)) as one step: a coordinator session, on the
engine `coordinator` names, gets `task`, adds workers on any engines (`swarm.engines`), and they work and talk on
the swarm's board until the coordinator writes `<swarm-done>`. It runs unattended, so a swarm whose members are all
idle with nothing to read ends `stalled`. The node succeeds only when the swarm ends `done`, with the coordinator's
summary as its output and the coordinator's and workers' spend as its cost; it runs for 2 hours when it sets no
`timeoutMs`. The coordinator carries the run (`ownerRunId`), so its turns are on the run's ledger and its workers'
spend counts in the tree of the session the run was started for; it is kept off the standing forum. Cancelling the
node stops the coordinator, which ends the swarm `stopped` with its workers, also when it comes while the
coordinator starts. A coordinator takes no `mode` or `command` (a worker does: `<swarm-add mode command>`), nor a
custom engine. It takes `allowedTools` and `disallowedTools` (engines `claude` and `grok`), which its workers take
as a swarm's do ([sessions.md](./sessions.md#swarm)). In a run started for a session it is held to the run's
`permissionLimits` as every agent is — permission mode, sandbox, tool lists, `bypassPermissions` only where the
session bypasses — and refused on an engine, or with a fallback engine, that cannot hold the tools the session
denies.

### Worktree agents and picking a winner

A fan-out agent with `workspace: 'worktree'` runs in a git worktree of its own, on a branch of its own from the
fan-out directory's HEAD (`clawo/fanout-<run>/<node>-<agent>`, the worktree under `~/.claw-orchestrator/worktrees`). What it leaves is committed to the branch when it ends and
the worktree removed (kept, with a warning in the log, when git could not commit all of it); its result names `branch`, `commit` and `worktree`. It is refused with the agent's own `cwd`.
A retry or a revisit of the node works on a branch and in a worktree of its own,
`clawo/fanout-<run>/<node>-v<visit>a<attempt>-<agent>`, started from HEAD as it is then, so it never works where the
attempt the kernel gave up on may still be running; the first attempt of the first visit keeps the plain name.

A `verifier` with `candidates: "<fanout node>"` picks one of those branches and lands it in its directory before it
checks the tree:

1. Each candidate is checked against the contract in a worktree of its branch (the one the fan-out recorded),
   without fix rounds; one whose required checks fail is out. The checks include the protected-tests check against
   the tests as the run found them ([verification.md](./verification.md#protected-tests)), comparing only the files
   the candidate changed, committed or not: a candidate that changed the tests its checks run is out, and is never
   landed.
2. Among those left, a `metric` check of the contract ranks them (`select.metric` names one; default its first).
3. Still tied, `select.judges` — read-only judge sessions, `[{ engine, model? }]` — compare them, the majority
   winning; the judges share what is left of the run's budget evenly, and none runs once it is spent.
4. A tie nothing breaks goes to the agent listed first.

The winner is landed with a check that touches no tree first (`git merge-tree`), then the verifier checks the
landed tree as usual. Why the winner won is on the node's `data.selection` (`winner`, `branch`, `decidedBy`,
`reason`, each candidate's result). `select` needs `candidates`; a judge takes no `mode` or `command`.

### Modes and commands on members

An `agent` node, a fan-out or council agent and a map node's agent take `mode` (its turn runs as a mode) or
`command` (its turn goes through an engine command), as `session_send` runs a send with them
([sessions.md](./sessions.md#modes)). A map's `command` applies to the items on the agent's own engine, its `mode` to
every item. A `goal` node and a fan-out goal agent take `command` only: each of clawo's goal turns goes through it on
the goal's own engine, not after a failover; it is refused with `nativeGoal` and on `claude` and `codex`, whose goal
loops run themselves, and a goal refuses `mode`, being a mode of its own. A spec is refused before it runs for `mode`
with `command`, `mode` with `jsonSchema`, an unknown verb, and `mode` or `command` on a swarm coordinator, a verifier's
fixer or a judge. A member that runs as a mode or a command gets at least that mode's or command's own time, past
`agentTimeoutMs` or the map's item timeout, and the node's budget counts it. A member's mode is held to the engines
the session the run was started for may delegate to, and in a workflow an agent wrote it is held as a delegate's
([below](#workflows-an-agent-writes)).

### Runs started for a session

A run started for a session — a mode on clawo's route, a delegated job, a workflow an agent wrote — carries it as
`parentSession` (`StartOptions.parentSession`; `SessionManager.workflowStart` takes it), into its subflows and a
fan-out's goal runs too, and every node sees it. The run's sessions carry the run (`ownerRunId`), so the session
manager counts the run in that session's tree: its spend, live, against the session's caps; its being busy; its
stop and interrupt, which cancel the run; its workspace lineage. The run's outcome row names `parentSession`.

Such a run also carries the session's limits, `permissionLimits` (`StartOptions.permissionLimits`, set from the
session when none is given), into its subflows and fan-out goal runs. Every agent its nodes start without
permissions of its own — fan-out and council agents, agent and map sessions, a verifier's fixer — is held to them:
never further than the session may go, and under its `launcher` ([sessions.md](./sessions.md#modes), how the agents are held). Fan-out agents,
council seats and fixers that name no permission mode bypass permissions only where the session does, and an agent
on an engine that cannot hold the tools the session denies is refused, as is an agent, map item, fan-out agent or
swarm coordinator whose `fallbackEngines` names such an engine. A swarm node's coordinator is held the same way,
and its workers take its tool lists; a goal's judges run with the session's denied tools
([Judges](#judges)). An agent that asks for `plan` counts as one that only reads where its engine has a plan mode
(Codex and OpenCode have none, and their sandbox decides); under limits that do not bypass permissions, a writer
on OpenCode or a custom engine, which neither a permission mode nor an OS sandbox can hold, runs read-only (`plan`,
sandbox `read-only`). A run with no limits runs as before: `bypassPermissions` where a node names none.

### Workflows an agent writes

A spec marked `authoredBy: 'agent'`, or one posted with a session's token to the sessions' endpoint route
`workflow/start` (`{ spec, contract?, name?, timeoutMinutes? }`, only for a session with `delegation`), is held to
the session it came from before it starts:

- **Refused**: `human_gate` (nobody answers an agent's run), `autoloop` and UltraApp nodes, a subflow by name,
  `launcher`, `customEngine` or the custom engine, `secrets`, `allowedTools`, an ACP or A2A agent given inline
  rather than by preset or URL, `sessionName`, `threadId` and `claudeAccount` anywhere in the spec (another
  session's name, a goal's thread or a login are not the agent's to take), and contract checks that run on the host
  (`command`, `metric`, `http`, `screenshot`) unless the session runs commands unsandboxed with permissions
  bypassed. A workflow a member's `mode` carries is held to the same rules.
- **Clamped to the session**: every agent's permissions and sandbox (a read-only session's agents only read; a Codex
  session counts as `workspace-write`), its engines (`delegation.engines`), its directories (inside the session's),
  the budget (what is left under the session's caps; refused at the cap), and the bounds: at most 12 nodes,
  subflows' included, 8 agents per fan-out or council, 8 swarm workers at a time, and `maxNodeVisits` 20. A swarm
  node with no coordinator gets one held as a named one is, and a verifier that repairs with no fixer gets one held
  to the session; when the session lists engines, both run on the first of them.
- **Members' modes**: a member's `mode` is held as a delegate's: its verb to the session's `delegation.modes`, its
  engines, route and goal judges to `delegation.engines`, its contract checked as the workflow's and counted as the
  agent's own (self-assessed), and a declarative workflow it carries normalized as this one is. A session working
  for the run runs its modes as the agent's too, held to the session the workflow came from.
- **Linked**: the run's `parentSession` is the session, and a contract sent with the token, or one the spec
  carries, is the agent's own: a pass of it is self-assessed, so the run ends `unverified` rather than `verified`
  and says so (`RunRecord.selfAssessed`, and `verification.selfAssessed` on `workflow_status`;
  [verification.md](./verification.md)). A contract the caller supplies decides as usual.

The `workflow/start` route runs the spec as one of the session's delegations ([sessions.md](./sessions.md#delegation)):
the `workflow` mode on clawo's route, held to `delegation.modes` and `maxChildren`, given 60 minutes unless
`timeoutMinutes` says otherwise, and kept as one of the session's agents (`name`, else `d<n>`), which
`delegate_list`, `delegate_wait` and `delegate_stop` reach and whose end sends the session a notice. A spec's own
`cwd`, a directory inside the session's, is kept.

A spec marked `authoredBy: 'agent'` with no session named is held to the directory it runs in. A caller's own spec
without `authoredBy` starts as given.

## Routing is not an expression language

A spec can arrive from a tool call, which means it can arrive from an agent. If
routing accepted a JS expression, the kernel would be an arbitrary code execution
surface. These closed forms are evaluated and nothing else:

```jsonc
{ "type": "always" }
{ "type": "node_failed",    "node": "verify" }
{ "type": "node_succeeded", "node": "verify" }
{ "type": "verified",       "node": "verify" }
{ "type": "visits_lt",      "node": "implement", "n": 4 }
{ "type": "structured_eq",  "node": "check", "field": "verdict", "value": "fail" }
{ "type": "and",            "all": [ /* … */ ] }
```

`node_failed` and `node_succeeded` read the named node's current state (a node
that has not run is neither). `verified` holds when the named node produced
evidence and the run's current verdict is `verified`. `visits_lt` counts how many
times the workflow sent control to the node: a node run again because the run was resumed is not counted twice. `structured_eq` holds when the named node succeeded and a field of
its structured output ([Structured output](#structured-output)) equals a JSON scalar: `field` is a dotted path
(`verdict`, `review.blocking`, `items.0.id`; empty, the value itself), and the comparison is strict, so `"1"` is
not `1`. Routes are tried in order and the first match
wins.

`and` is the only recursive one, and nesting is capped at six deep; an `and` with
an empty `all` is false. Use it rather than chaining two routers: **a router whose
routes all miss falls through to the next node** (or to its `default`), so a gate
that failed to match simply hands control to the router after it, which then
matches on its own. Chaining reads as AND and behaves as "whatever the last router
says".

`maxNodeVisits` (default 50) bounds every loop as a safety backstop. Budget loops
with `visits_lt`.

## Example: repair until green

```jsonc
{
  "name": "solve",
  "cwd": "/repo",
  "maxNodeVisits": 6,
  "contract": { "checks": [{ "spec": { "type": "command", "cmd": "npm", "args": ["test"] } }] },
  "nodes": [
    {
      "id": "triage",
      "kind": "fanout",
      "prompt": "Investigate. Change nothing.",
      "agents": [
        { "name": "a", "engine": "claude", "effort": "high" },
        { "name": "b", "engine": "codex", "effort": "ultra" },
      ],
      "synthesize": true,
    },
    { "id": "implement", "kind": "agent", "prompt": "Fix the failing test", "onFailure": "continue" },
    { "id": "verify", "kind": "verifier", "contract": "run", "onFailure": "continue" },
    {
      "id": "repair-gate",
      "kind": "router",
      "routes": [
        {
          "when": {
            "type": "and",
            "all": [
              { "type": "node_failed", "node": "verify" },
              { "type": "visits_lt", "node": "implement", "n": 4 },
            ],
          },
          "to": "implement",
        },
      ],
    },
  ],
}
```

Every contract a run carries — the run-level `contract`, a verifier's inline one,
and the `contract` argument of `workflow_start` and `POST /workflow/new` — is
normalized at start, so a check may be written bare (`{ "type": "command", … }`) or
in the `{ "spec": { … } }` wrapper shown here, with `id` and `required` beside
`spec`. The `contract` argument, when given, replaces the spec's own.
See [`verification.md`](./verification.md#the-one-rule-about-where-contracts-come-from).

When the router sends control back to `implement`, the agent is told what the
last verification found: each failing required check and the lines of its output
that say why, framed as data, ahead of the node's own prompt. This applies to any
`agent` node re-entered after a failed verifier, not only to `solve`.

The run leaves `completed` only if the last `verify` was green. There is no
second verifier at the end on purpose: re-running a contract that shells out to a
test suite would double the most expensive part of the run to learn nothing new.

## Built-in templates

`workflow_start` accepts `template` and `task` instead of `spec` (`template`
defaults to `solve`); `clawo solve`, `clawo fanout` and `clawo goal` build the same
specs and post them.

| Template  | Nodes                                                                                                                                                                    | Arguments                                                                                                                                                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `solve`   | `triage` (fan-out) → `approve` (human gate, only with `humanGate`) → `implement` (agent) → `review` (fan-out, only with `reviewers`) → `verify` → `repair-gate` (router) | `agents` (the triage scouts; default one agent on the default engine), `implementer` (`engine`, `model`), `reviewers`, `humanGate`, `maxRepairs` (default 3), `contract`                                                           |
| `council` | `council`, then `__verify` when a contract is declared                                                                                                                   | `agents`, `maxRounds` (default 15), `contract`                                                                                                                                                                                     |
| `fanout`  | `fanout`, then `__verify` when a contract is declared                                                                                                                    | `agents`, `contract`                                                                                                                                                                                                               |
| `goal`    | `goal` → `verify` → `repair-gate` (router); `task` is the objective. See [below](#goal)                                                                                  | `engine` (`claude`, `codex`, `agy`, `grok`, `cursor`, `opencode`, `acp` or `a2a`; omitted, the configured default), `acpAgent`, `a2aAgent`, `model`, `tokenBudget`, `nativeGoal`, `launcher`, `maxRepairs` (default 1), `contract` |

`solve` is the shape above: the triage and review fan-outs add a synthesis pass
when they have two or more agents, `implement` and `review` continue on failure so
the verifier always judges the tree, `verify` continues so a red result reaches
`repair-gate`, and `maxNodeVisits` is `maxRepairs + 3`. `implement` reads what the
scouts found, and on a repair what the reviewers found (`inputs`), and a repair
continues its conversation (`continueConversation`). `verify`'s timeout is sized
from the checks, and a fix-on-red round runs as the implementer did. Through `workflow_start` a `fanout` template synthesizes when it
has two or more agents; `clawo fanout` synthesizes only with `--synthesize`.
`clawo goal` also takes `--effort`, `--sandbox`, `--thread`, `--goal-timeout`,
`--check-timeout` and `--objective-file`.

These are ordinary specs, not privileged paths. UltraApp's builds run one more
built-in, `ultraapp` (`synth` → `build`, a verifier → `deploy`, when there is
somewhere to deploy to), which only UltraApp starts. The five `mode-*` templates are
[below](#mode-templates).

## Mode templates

clawo's own versions of the modes ([sessions.md](./sessions.md#modes)) are five built-in templates, ordinary
declarative specs whose agents may be on any engines. A mode on clawo's route runs one of them, and
`workflow_start` starts them by name (`template: "mode-boost"`, …, with `task`, `modeOptions`, `contract`,
`maxBudgetUsd` and `isolation`):

| Template             | Nodes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mode-boost`         | `implement` → `improve-1` … `improve-<rounds>` (each on the next engine, breaking and fixing the work; on a task that only reads, challenging and extending the answer) → `verify` (with a contract) → `check` (a read-only coordinator, structured verdict `pass` / `fail` with findings) → `gate`, which sends the work back to the last improver, whose conversation goes on with the findings, up to 2 times while the check says `fail` or the contract is red (where the agents write) → `report`                                                                                                                                                                                                                                                                        |
| `mode-teamwork`      | `plan` (structured work items) → `implement` (a map, one implementer per item, each in a worktree of its own when the team writes) → `integrate` (merges every item's branch; after its turn each succeeded item's branch must be merged into HEAD, one retry, and its changes are committed) → `test` (the contract's verifier, its repairs committed; or, with no contract, a tester who writes tests, committed, whose checks are self-assessed) → `test-gate` (red tests go back to the integrator) → `audit` (a fresh, read-only auditor on another engine than the integrator's, with none of the team's context: `victory` or `continue` with findings) → `audit-gate`, which sends the findings, one per implementer, to `fix` (a map) up to `rounds` times → `report` |
| `mode-best-of-n`     | Writing: `candidates` (a fan-out of `n` agents, each in a worktree of its own) → `select` (a verifier with `candidates`: the contract, then `judges` judges, lands the winner). Read-only: `candidates` (structured answers) → `judge-1` … `judge-<judges>` → `select`, a read-only agent that names the winner by the votes, why, and its answer (structured)                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `mode-deep-research` | `plan` (2-6 sub-questions, default 4) → `research` (a read-only map, one researcher per sub-question) → `draft` (a cited report) → `critic-1` … `critic-<judges>` (checking its claims against the sources) → `report` (the synthesizer's final pass, which fixes, weakens or drops each unsupported claim once)                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `mode-review`        | `review` (a read-only fan-out of `n` reviewers, each with its own lens — correctness, security, performance, tests, maintainability, in turn — and structured findings) → `refute-1` … `refute-<judges>` (maps over the reviewers' findings, each refuter on an engine other than the batch's reviewer where there is one) → `report` (the findings that survive, ranked, structured)                                                                                                                                                                                                                                                                                                                                                                                          |

Shared rules:

- Roles take `engines` in turn, in the order they first act; a bare engine runs its default model. A map's items
  take the engines in turn, each with its own entry's model.
- A read-only input makes every agent read only (`plan`, sandbox `read-only`) with nothing in a worktree;
  `mode-deep-research` and `mode-review` always only read, and checkers, judges, critics, refuters and auditors only
  read whatever the input.
- A role that only reads (teamwork's planner, a checker, judge, critic, auditor, refuter or reporter, and every agent
  of a run that only reads) runs on an engine that can be held to reading in the run's directory. grok and Cursor
  hold a read-only agent in grok's OS sandbox (Cursor once `cursor-agent` runs the unified Grok CLI), which cannot
  hold a project under the temp directory and runs only on macOS and Linux; there the role moves to the next of the
  run's engines that can read in that directory, and a run that only reads takes only those engines, where any can.
  With none, the role stays on its engine, whose start is refused with the reason.
- No agent goes further than the session the mode runs for: its permission mode, sandbox and tool lists hold every
  agent, map item, fan-out candidate and fixer ([Runs started for a session](#runs-started-for-a-session)), and a
  session that denies tools refuses an engine that cannot be held to that. A custom engine cannot be one of the
  engines.
- `maxBudgetUsd` is the run's cap; best-of-n's judges share what is left of it evenly. `timeoutMinutes` bounds every
  node and turn, and the mode runner bounds the whole run by it.
- A contract runs in a verifier the template places before its last node, so the kernel appends none after it. In a
  run that writes, every agent's task carries what the contract checks, each check listed, and, unless it sets
  `protectTests: false`, that the tests and test and check configuration that exist when the run starts, and its
  `protectPaths`, may not be changed or deleted, since the run is refuted when one is; a new test file of the agent's
  own is fine ([Protected tests](./verification.md#protected-tests)).
- The last node writes the answer as its output, and its structured output where it has one (`mode-review`, and
  `mode-best-of-n` when it only reads). Run as a mode, a run that stopped before its last node answered (at its cap,
  at its time, on an interrupt) returns the output of the newest step that holds its work — `draft`, the last
  `improve-<n>` or `implement`, `integrate`, `review`, `candidates` — marked as partial
  ([sessions.md](./sessions.md#modes)).
- Judges, synthesizers and reports read each fan-out or map answer apart, with an excerpt of its own (`inputs`).

`modeOptions` (`workflow_start`): `engines` (default: the engines of `agents`, else the configured default engine),
`n`, `rounds`, `judges`, `readOnly` and `timeoutMinutes`, with the bounds and defaults of a mode's options
([sessions.md](./sessions.md#modes)). `isolation: "worktree"` applies to the templates that write.

## Goal

A `goal` node runs one goal on one thread: a Claude Code session
(`"engine": "claude"`, see [On Claude Code](#on-claude-code)), a Codex
`codex-app` thread (`"engine": "codex"`), or a conversation on `agy`, `grok`, `cursor`,
`opencode`, `acp` or `a2a`, where clawo runs the loop turn by turn (see
[On other engines](#on-other-engines)). A goal with no engine takes the
configured default engine when the run starts (Claude Code out of the box), and
a default no goal runs on (`acp` or `a2a`, which need their agent named, or `custom`) is refused then, as is a goal that names an engine no goal runs on. Codex's app-server runs the goal itself:
`thread/goal/set` starts its turn loop, which keeps going until the goal is
`complete`, out of budget, `blocked`, or stopped by a usage limit. The node adds
what an unattended run needs around that loop.

```jsonc
{
  "id": "goal",
  "kind": "goal",
  "objective": "Reach the goal described in GOAL.md …",
  "engine": "codex", // or "claude"; omitted, the configured default
  "cwd": "/work/task/ws",
  "model": "gpt-6.1-sol", // optional; codex's own default otherwise
  "effort": "high", // optional reasoning effort
  "sandboxMode": "workspace-write", // default; or "read-only" / "danger-full-access"
  "launcher": ["/work/goal/sandbox/sandbox.sh", "task", "0 1"], // optional argv prefix
  "threadId": "019c…", // optional: start on this existing thread, replacing its goal
  "tokenBudget": 50000000, // optional; the goal ends as budgetLimited past it
  "capacityRetry": { "max": 20, "backoffMs": 60000 }, // default
  "stallMs": 300000, // default 5 min
  "timeoutMs": 86400000, // optional wall-clock budget; no default
  "fallbackEngines": ["claude", "agy"], // optional: where the objective goes on at a usage limit
}
```

- **The objective fits Codex's limit.** Codex accepts at most 4,000 characters;
  a longer objective fails the node before a session opens (and `clawo goal`
  refuses it before starting a run). Put a long brief in a file in the working
  directory and name the file in the objective.
- **The thread is checkpointed.** Node data holds `threadId`, the `objective`
  currently set, `status`, `tokensUsed`, `timeUsedSeconds`, `resumes`,
  `lastError`, the agent's last reply (`lastMessage`, at most 4,000 characters)
  and the thread's spend (`costUsd`), updated as the goal moves (progress at most
  every 10 s, status changes at once). `workflow_status` and `clawo workflow show`
  read it while the goal runs. The spend covers every session of the goal, reopened ones and repair rounds
  included, and is added to the run's `costUsd`.
- **Resume reattaches, it does not restart.** A resumed run hands the stored
  thread id to `thread/resume`; a goal that had not finished continues where it
  was. If the resume lands on a different thread the node fails rather than
  starting the objective over. An app-server that exits mid-goal is reopened on
  the same thread the same way. A goal that had already ended (`complete`,
  `budgetLimited`, `blocked`) when the process died ends the node with that
  result on resume; it is not set again.
- **Stalls are resumed within a bound.** A goal that is `usageLimited` or
  `paused`, or `active` with no turn running and either no news for `stallMs` or
  a capacity error the server will not retry (`serverOverloaded`,
  `usageLimitExceeded`, `rateLimitExceeded`, `internalServerError`,
  `responseTooManyFailedAttempts`, or a failed or dropped connection), is set back
  to `active` after a backoff that starts at `capacityRetry.backoffMs` and doubles
  to at most 15 min, or 30 min at a usage limit; a usage limit that says when it lifts is waited out until
  then, as one attempt. Every attempt counts before it is made, reopening a dead
  app-server included; past `capacityRetry.max` the node fails. The count is part
  of the checkpoint, so it carries across process restarts and repair visits.
- **An engine that is not installed fails the node.** When the engine's command cannot be spawned and the
  goal has run no turn there, the goal moves to the next of its `fallbackEngines`, and fails at once when
  none of them can be started either.
- **A Claude Code goal under a rotation of accounts moves on instead of waiting.** With `claudeAccount`
  (`auto`, or an account in the accounts file's `rotation`), a turn the account refuses for its usage moves
  the session to the next available account, continuing the same conversation, and the goal resumes at once
  without spending an attempt (`accountSwitches` in the node's data). Only when no other account is
  available does it wait as above. See [multi-engine.md](./multi-engine.md#claude-accounts-and-rotation).
- **At a usage limit the objective goes on on another engine.** With `fallbackEngines` (goal engines
  only: `"codex"`, `"agy:gemini-4-neon"`, `"acp:<preset>"`; omitted, the defaults file's
  `fallbackEngines` for the goal's engine), a goal that stops `usageLimited` — or a Codex goal `blocked` on
  an account limit (`usageLimitExceeded`, `rateLimitExceeded`, a spend limit) — goes on on the next engine
  in the list instead of waiting, after Claude Code's other accounts. A read-only goal whose list, its own
  or the defaults file's, names Claude Code is refused at start, and fails before opening a session when
  the defaults file names Claude Code only by the time it starts or resumes. A goal there starts on a new thread
  with the objective and, in front of it, what the engine before handed over: that it stopped on a usage
  limit and why, its last reply (at most about 3,000 characters), and to check the workspace before relying
  on it. In front of that go the user's messages the goal has had: the steers (`steers` in the node's data)
  and, on a run with a forum, the user's posts. The failing checks of a red verdict in force and the forum brief
  go with it. A message that has no room whole in the 4,000 characters of an objective, the newest first, is
  shown by its start with a note that it is cut, and steered whole: into the first turn where the engine takes
  input during a turn, in front of the next one elsewhere. It is the same node: `tokensUsed`,
  `timeUsedSeconds` and `costUsd` run on across engines (`carried` holds what the engines left used), a
  `tokenBudget` covers them all, and the run's ledger row splits the spend by engine (`spentBefore`). The
  node's data shows the engine it is on (`fallback`, the index into the goal's own engine then its
  `fallbackEngines`; `engine`, `model`, `threadId`) and every move in `failovers: [{ from, to, at, reason,
resetsAt? }]`; `clawo workflow show` prints them. An engine left is set aside until its limit lifts (the
  reset time it gave, or an hour), so a later limit moves on to the next engine, wrapping around to the
  goal's own once it is no longer set aside; an engine that does not start or does not take the goal is set
  aside too. With every engine set aside the goal is back on the thread it had and waits out the limit as
  above. On an engine that is not installed it waits until another engine's limit lifts, as one attempt; on one
  whose limit names no reset it is resumed after each backoff, and the last attempt waits for the reset
  another engine gave. A failover is not a resume attempt. A resumed run reattaches the thread of the engine it was on.
  `disallowedTools` refuses a fallback engine that cannot hold it (only `claude` and `grok` can). A goal
  keeps its `sandboxMode` on the engine it moves to, and a Codex goal that names none keeps Codex's default,
  `workspace-write`, on Claude Code, Grok and Cursor.
  Codex also marks a goal `blocked` when its turn fails on one of those capacity
  errors (a model at capacity ends the turn with `serverOverloaded`); that goal is
  resumed the same way, on the same thread. A goal `blocked` for any other reason
  ends the node. The error is read from the turn itself as well as from `error`
  notifications, so `lastError` names the cause either way; `recovered` is set on it once the goal works on,
  and an error Codex retries itself is not kept.
- **Repair on the same thread.** Revisited after a red verifier — a red verdict
  other than the one in force when its current objective was set — the node clears
  the finished goal and sets a new objective on the same thread, carrying the
  failing checks (as diagnostic data, like an agent node's repair brief) with the
  original objective. The agent keeps its context. On Codex the checks come first,
  as the definition of done. On Claude they are sent as a message of their own
  just before the goal, which is set to the original objective word for word (see
  below). On Codex the original objective is always kept whole; when the rest does
  not fit in 4,000 characters the checks are cut (the full output stays in the
  run's evidence). A
  first goal that was never set left nothing on its thread, so its revisit starts
  a new one.
- **A fresh thread is told why.** Any goal objective set while the run carries a
  red verdict the node has not seen gets the failing checks: a revisit whose
  thread was never set, and a different goal node that takes over after a red
  verdict on its own first visit.
- **Steering is live.** `workflow_steer` text goes into the running turn through
  `turn/steer`; with no turn running it waits for the next one. Text queued
  before the goal is set is put in front of the objective. On a run with a
  forum the steer also arrives as the user's post, pushed to the goal; it is
  handed over once, and a post pushed to the goal is recorded as delivered
  only once it is in a turn. On an engine whose goal loop is clawo's, or that
  runs a process per turn, that is once the turn that carried it has ended
  well: a steer or a post waits again when the turn fails, the process exits
  or the goal moves to another engine. A goal
  resumed on its thread is steered the posts it has not had, those from while
  nothing ran included. A steer the goal took and could not hand over
  before it ended goes back to the run's queue, for the next node, with any
  that came after it. On Codex
  the forum brief in front of the objective is the short one (at most five
  posts a section, no listing of every title), to leave room in the
  4,000-character objective; a steer that the objective's cut leaves out is
  steered into the running turn instead, or goes back to the run's queue.
- **A finished goal takes news.** A revisit of a goal that ended, with no new red
  verdict, normally returns its result without starting it again. When something
  reached it after it ended — a steer, or a forum post that names it and that it
  has not seen — the revisit sets the goal again on the same thread, with that in
  front of the objective. A fan-out goal agent whose run has finished is taken up
  again the same way when its fan-out node is revisited.
- **No approval prompts.** Nothing can answer one, so the thread runs with
  `approvalPolicy: "never"` and any request the server sends anyway (approval,
  user input) is answered with an error at once; the sandbox mode is the
  boundary.
- **Ends.** `complete` succeeds. `budgetLimited` and `blocked` fail with the
  reason (for a block without an error, the end of the agent's last message).
  Cancel interrupts the running turn and pauses the goal, and so does a
  `timeoutMs` that runs out. Like `autoloop`, the node has no default timeout.

### On Claude Code

With `"engine": "claude"` the same node drives Claude Code's `/goal` (CLI
2.1.139 or later) through `ClaudeGoalSession`. Claude Code has no goal RPCs or
goal notifications, so the adapter reads the goal from what the CLI does in
stream-json mode:

- `/goal <objective>` sets the goal and starts working. A Stop hook — a separate
  model judging the condition against the session — runs after every turn and
  feeds the turn back while the condition does not hold, all inside one send;
  one `result` arrives when the goal is met, and the goal clears itself.
- A bare `/goal` answers at once, without a model turn — `Goal active: …` or
  `No goal set.` A failed turn clears the goal too, so a gone goal is not proof:
  the goal is `complete` only when a turn that started with it set ended without
  an error and it is gone after. A goal still set with nothing driving it, a
  failed turn, and a reopened session whose goal is gone are `paused`, which the
  node resumes within its bound. Resuming sends a short "continue" message when
  the goal is still set and sets it again (`/goal <objective>`) when it is not,
  so a goal that was already met costs one turn to confirm.
- A failed turn is read from its text: usage limits become `usageLimited`,
  overloaded and 5xx errors the matching transient codes, so the node backs off
  and resumes as it does for Codex. A failed login is `blocked` at once.
- When the Stop hook blocks the agent's stop nine times running, the CLI ends
  the turn anyway and says so; the goal is then `blocked` (the agent keeps
  asking to stop, and continuing only repeats that). The template's verifier
  still judges the tree. Write the objective as a condition the agent can show
  it met from inside the session; one that depends on something after the
  agent stops can never be met. Everything after `/goal` is that condition, so a
  repair never adds to it: steers and the failing checks are sent first as an
  ordinary message (the agent replies with one word), and `/goal` carries the
  objective alone. The checks run after the agent stops, where the judge could
  never see them pass.
- The session id is the thread id. A new session is started with
  `--session-id` so it is known before the goal is set, and the session is kept
  out of the registry with `skipPersistence` (not `noSessionPersistence`, which
  would stop the CLI writing the transcript `--resume` needs). A reopened
  process resumes it with `--resume`; the goal is still set there, so the node
  continues it at once.
- Steers are written into the running turn, which the CLI folds in. Cancel and
  pause send stream-json's `interrupt` control request; the goal stays set.
- `tokensUsed` counts the session's input, output and cache-write tokens, and is
  carried across reopened processes. Cache reads are not counted: every turn
  re-reads the whole cached conversation, which would spend a budget on re-reading. `tokenBudget` counts from when the current
  objective was set, across pauses, and also in a session reopened after its process exits or by a
  resumed run: the node keeps where on the thread the objective was set and hands it back. Past it the turn is interrupted and the goal ends
  `budgetLimited`. The loop runs with permissions bypassed; `sandboxMode: 'workspace-write'` holds its
  commands in Claude Code's own sandbox (no network, no writes outside the workspace). A goal on Claude Code with
  `sandboxMode: 'read-only'` fails at start, as does a read-only goal whose `fallbackEngines` (its own,
  or the defaults file's for its engine) name Claude Code; put the boundary in `launcher`, or run a
  read-only goal on another engine.

### On other engines

On Antigravity (`agy`), Grok Build (`grok`), Cursor (`cursor`), OpenCode (`opencode`), ACP agents
(`acp`, with `acpAgent` naming the preset) and A2A agents (`a2a`, with `a2aAgent` naming the preset or
URL) each send is one turn, and the turn ends when the model stops. By default the node's session
goes through `TurnGoalSession`, which runs the loop itself on one conversation (agy, Grok, Cursor
and OpenCode 2 can run their own loop instead; see
[Native goal loops](#native-goal-loops)):

- The first turn is the objective followed by a short protocol: when the
  objective is achieved the agent ends its reply with the line `GOAL COMPLETE`,
  and when it cannot go on without outside help, `GOAL BLOCKED: <reason>`. A
  turn that ends with neither is followed by a continuation turn on the same
  conversation. Only the last line of a reply counts.
- `complete` and `blocked` are what the agent declared, as on Codex; the
  verifier still judges the tree. A repair sends the failing checks in front of
  the objective and tells the agent the checks run again after it stops.
- `budgetLimited` once the turns have spent `tokenBudget` (input and output
  tokens; cache reads are not counted). A turn refused at a usage or rate limit,
  or for an exhausted quota, is `usageLimited`; any other failed turn — a
  timeout, a network error, a crashed CLI — is `paused`. The node resumes both
  within `capacityRetry`, on the same conversation. A failed login is
  `blocked`. So is an agent that ends 30 turns in a row without declaring
  anything. One turn may run 3 hours; one that runs longer is a failed turn.
- The conversation id is the thread id: the engine's own (agy's conversation,
  grok's and opencode's session, Cursor's chat, the ACP agent's session, the A2A agent's context). A new conversation
  has one only after its first turn, and the node checkpoints it then; a repair
  visit and a reattach after a crash resume it. A resumed conversation that
  comes back under another id ends the goal `blocked` rather than starting over,
  and so does one the engine no longer has (agy 1.5.20 and later: `conversation "<id>" not found`).
- Steers reach the turn in flight where the engine takes input mid-turn, and
  otherwise open the next turn. A turn in flight cannot be cut short: a pause
  or a spent budget takes effect when it ends, and cancel stops the session.
- `sandboxMode`, `model`, `effort` and `launcher` apply as for a session on that
  engine; `disallowedTools` is refused at start except on `grok`.

The same holds for a fan-out agent with an `objective`, which runs as a child
run of one goal node: a team of goals can mix engines.

### Native goal loops

Antigravity, Grok Build, Cursor and OpenCode 2 have a goal loop of their own.
`"nativeGoal": true` on the node (`nativeGoal` on the `goal` template,
`clawo goal --native-goal`) runs the engine's loop instead of `TurnGoalSession`,
behind the same node: the thread id is checkpointed, a stall or a usage limit is
resumed within `capacityRetry`, and the template's verifier judges the tree. On
an engine with no loop of its own (`acp`, OpenCode 1) the flag fails the node at
once with `a native goal loop is not supported on <engine>`; without the flag
nothing changes. Claude Code and Codex run their own loop either way, so the
flag changes nothing there. What each adapter reads the goal's state from is in
[multi-engine.md](./multi-engine.md).

The two loops trade differently:

|                  | clawo's turn loop (default)                                                             | the engine's own loop (`nativeGoal`)                                                                                                                     |
| ---------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Turns            | one send per turn, the `GOAL COMPLETE` / `GOAL BLOCKED` line decides                    | the engine decides when to go on and when the goal is met                                                                                                |
| Steers           | reach the turn in flight where the engine takes input mid-turn, else open the next turn | as the engine takes them: often only between its own turns                                                                                               |
| Budget           | checked after every turn; past `tokenBudget` the goal ends `budgetLimited`              | passed to the engine's loop where it takes a budget; otherwise the goal ends `budgetLimited` once the session's totals pass it, which can be a turn late |
| Usage limits     | a refused turn is `usageLimited`; the node resumes on the same conversation             | as the engine reports it; the node resumes it the same way once it does                                                                                  |
| Tokens per turn  | the protocol lines and a continuation message each turn                                 | whatever the engine's own continuation costs                                                                                                             |
| Judgment of done | the agent's own declaration, then the verifier                                          | the engine's own judge or the agent, then the verifier                                                                                                   |

Engine by engine. The run's spend cap (`maxBudgetUsd`) is checked every second against what the
session has reported spending, so it stops a goal once the engine has reported the spend:

| Engine              | Judges completion                                                                          | Steers                                                                                                      | `tokenBudget`; the run's spend cap                                                                                                                                         | Resume                                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Claude Code         | a Stop hook, a separate model, after every turn                                            | written into the running turn                                                                               | clawo's: past it the turn is interrupted                                                                                                                                   | `--resume`; a goal still set gets a short "continue", one that is gone is set again                                                              |
| Codex (`codex-app`) | the agent, in Codex's loop                                                                 | `turn/steer` into the running turn, else the next turn                                                      | Codex's own (`thread/goal/set`)                                                                                                                                            | `thread/resume`; the goal goes on where it was                                                                                                   |
| agy                 | the agent: agy re-prompts it in one process until a reply carries `<!-- GOAL_COMPLETE -->` | cut the running process; the conversation goes on with the steer text, the goal still set                   | clawo's, checked against each step's usage as the run streams; a spent one cuts the process. The spend cap reads a process's spend when it ends                            | the goal is set again with a note to continue; a process that reaches its 3-hour cap is continued at once                                        |
| Grok Build          | grok's skeptic verifiers; the verdict is grok's goal state, read after every process       | cannot reach a running process (`steered: false`); the text goes back to the run's queue when the goal ends | grok's own (`--budget`); the spend cap between processes, not between rounds                                                                                               | `/goal resume`; a reopened conversation takes its status from grok's goal state                                                                  |
| Cursor              | the model, marking the goal complete (Cursor's `UpdateGoal` tool call)                     | wait for the running process, then open the next one, also when that process completed the goal             | both when a process ends: Cursor reports usage once per process. A pause, a cancel or a new objective ends the process at once, and one ended mid-request reports no usage | a continuation on the same chat, where Cursor still holds the goal; a process that ends with the goal unfinished is continued, up to 30 in a row |
| OpenCode 2          | OpenCode's judge model, after every round (at most 50)                                     | reach the round in flight through the held server, else wait in the conversation for the next round         | clawo's (OpenCode's goal has none), checked every few seconds; a spent one pauses the goal and interrupts the round. The spend cap moves as each message reports its usage | `/goal resume` while the server holds the goal; a new server holds none, so the goal is set again                                                |

The `goal` template wraps this in `goal → verify → repair-gate`. The goal node
continues on failure, so a goal that ran out of budget is still judged. The
verifier's node timeout is sized from the contract — the sum of every check's
timeout (its default when unset), times one plus `fixOnFailureRounds`, plus five
minutes, and never under 30 min — so a judge that takes hours is not cut off at
the 30-minute node default. `maxRepairs` defaults to 1, and `maxNodeVisits` is
`maxRepairs + 3`.

```bash
clawo goal "Make the failing tests in tests/ pass; the brief is in GOAL.md" \
  -c "npm test" --check-timeout 20 --token-budget 50000000 --max-repairs 2 --wait
```

### Judges

`judge` on a goal node (a goal mode's `judge` too) has judges on other engines decide when the goal is met. Once the
agent says it is, each judge — a read-only session in the goal's directory, held as a side question's throwaway session
is — reviews the work against the objective and answers in a structured form. The goal is complete only when every judge
agrees; otherwise it goes back to work on its thread with their reasons. `true` picks one judge on an engine other than
the goal's (Codex, then Claude Code, then agy); a list names the engines (`"codex"`, `"claude:opus"`, `"acp:<preset>"`);
`{ engines, maxRounds?, timeoutMs? }` also sets how many times the judges may send the goal back before the node fails
(default 3, at most 10) and how long one judge's turn may run (default 20 minutes). Cancelling the run stops the
judges. A judge that errors fails the node,
and a resume judges again. What the judges said and spent is on the node's data (`judging`), their spend is the node's,
and their turns are ledger rows under the run; under a run cap they share what is left evenly, and none runs once it is
spent. In a run started for a session that denies tools, the judges run with those tools denied: `true` picks the first
of Codex, Claude Code and agy, other than the goal's engine, that can be held to them (Claude Code), and a judge on an
engine that cannot (any but Claude Code and Grok), or `true` with none left, fails the node when it starts, before the
goal runs.

## The verifier is a terminal barrier

A passing verdict only stands while it still describes the tree.

This cannot be enforced by inspecting the spec — a router can send control
anywhere, so which node runs last is not a property of the graph. And "nothing
may follow the verifier" would be the wrong rule anyway: what matters is not that
a node ran, but that the tree moved. So the kernel measures. Each evidence bundle
records a content digest of the working tree (HEAD, the full `git diff HEAD`,
and the path and bytes of every untracked file), and when the run ends, if any
workspace-touching node ran after the verdict, the digest is recomputed in the
directory the checks ran in. Every kind except `verifier`, `router` and
`human_gate` counts as workspace-touching.

If it moved, the outcome drops from `verified` to `unverified` with the reason
recorded on the run. Not `refuted` — no check failed; we simply stopped knowing,
which is exactly what the third outcome is for.

Outside a git repository the digest is unavailable. Nothing running after the
checks means the verdict stands regardless (a contract that passed in a plain
directory passed); something running after it means we cannot vouch, and the run
says so.

The built-in `solve` template puts its reviewer fan-out **before** the verifier,
so anything the reviewers change is covered by the verdict.

## Completion

`RunState` is `pending | running | awaiting_human | verifying | completed |
failed | cancelled`. `verifying` is the state while a verifier node runs; the run
returns to `running` when it finishes, and ends in one of the last three.

`RunOutcome` is `verified | unverified | refuted` and answers a different
question: not "did it stop" but "did anything check it". The outcome is the last
verdict the run produced — each verifier visit replaces it, so a repair loop is
judged by its last check — and a `refuted` run ends `failed`, never `completed`.
A run with no contract completes as `unverified` — it says it does not know,
which is not the same as success.

The implicit `__verify` is the last node, and a run only ends `completed` after
its last node has run, so every such path is checked. A spec that places its own
`"contract": "run"` verifier gets no `__verify`, and must route every path through
that node: a run whose path skips it ends `failed` / `unverified`, with no check
run (see below).

A run whose spec declares a run-level `contract` cannot complete without having
run it. The kernel appends a terminal verifier unless the spec places its own
`contract: "run"` verifier, but a router can still send control past that
verifier; a run that ends with no verdict from a `contract: "run"` verifier ends
`failed`, with outcome `unverified` (nothing ran, so nothing was refuted). A
pass from a verifier with an inline contract does not stand in for the declared
one: when the declared contract's last verdict failed, the run ends `refuted`
whatever a later verifier says (`runContractVerdict` on the run record).

## The run forum

Every run has a forum: a board of titled posts, after the forum in _Test-Time Compute Scales Better
with Parallel Agent Teams_ (arXiv 2611.09798). It carries every message between the run's
participants — its agents, the orchestrator and the user — and it is the run's record of them.
Each mode decides who is on it, who sees what and when, and what it posts. Decisions never come
from it: council votes, verifier verdicts, gate approvals, autoloop controls and acceptance, and
router conditions are read from an agent's own reply or from the kernel. A post may mirror any of
them, and nothing reads one back, because agents can write the forum.

### Log and exposure

The forum of a run exists whether or not its agents are told about it; the runtime posts its
messages there either way (the list below). `forum` decides whether the agents are on it: briefed,
able to run `clawo forum`, and pushed what is addressed to them. It is `true`, `false`, or a config:

```json
{
  "forum": {
    "push": "mentions",
    "digestMs": 60000,
    "score": { "file": "tools/check-last.json", "pick": ["ok", "failures"] }
  }
}
```

On by default: `council_start` and the `council` template (off, with a warning, when a seat name
cannot be a forum name), `autoloop_start`, `ultraplan_start`, `ultrareview_start`. Off by default,
on with `forum`: `fanout_start` (`clawo fanout --forum`), `workflow_start` with any template, a
spec's top-level `forum`.

### Who is on it

| Member                                 | Name                                                                  |
| -------------------------------------- | --------------------------------------------------------------------- |
| An `agent` or `goal` node              | its `forumName`, else its id                                          |
| A fan-out agent                        | its `name`; a fan-out goal agent's child run carries the forum and it |
| A fan-out's synthesis pass (read-only) | `synthesis`, or `<node>.synthesis` with more than one                 |
| A verifier's fixer                     | `<verifier>.fix` (`verify.fix` for the implicit verifier)             |
| A council seat, for its round          | its name                                                              |
| An autoloop role                       | `planner`, `coder`, `reviewer`, or `<node>.<role>` beside another one |
| An ultraplan planner                   | `planner`                                                             |
| An ultrareview reviewer                | its angle's name; write-only (below)                                  |
| An UltraApp build seat                 | its name                                                              |
| A subflow's agents                     | `<subflow>.<member>`, on the parent's forum                           |

Two names are reserved and belong to no agent: `user` (the person or caller who started the run)
and `orchestrator` (clawo's runtime and the tool caller). An agent cannot post under them, and a
post can address them (`ASK @user: …`).

### What the runtime posts

| When                                     | Post                                                                | From                      |
| ---------------------------------------- | ------------------------------------------------------------------- | ------------------------- |
| `workflow_steer`                         | `FIX: <first line>`, the whole text as the body                     | `user`                    |
| `council_inject`                         | the message                                                         | `user`                    |
| A `human_gate` parks                     | `ASK @user: <prompt>`                                               | `orchestrator`            |
| `workflow_approve`                       | `DONE: approved` / `FAIL: rejected`, re the ASK, the comment        | `user`                    |
| A node ends (agent, goal, fan-out)       | `DONE: <member> output`: an excerpt and the artifact path           | the member                |
| A verifier rules                         | `WIN: verified (n checks)` / `FAIL: verification — k failed …`      | `orchestrator`            |
| A council round ends                     | `DONE: R<n> report — vote YES\|NO` per seat; a failed seat's `FAIL` | the seat / `orchestrator` |
| An autoloop message                      | directive, acknowledgement, iteration summary, verdict, errors      | the role / `orchestrator` |
| An autoloop chat                         | the chat                                                            | `user`                    |
| A session message (standing forum, below) | `MSG @<to>: <summary>`                                              | the sending session       |

Handovers go up when a node ends — a fan-out's when the whole fan-out ends — so agents of one
fan-out never see each other's answers. `inputs` still reads a node's output from the run directory;
the handover is the record the rest of the forum reads. Quoted agent text addresses nobody: the @names
in a handover, a round report or check output do not push anything.

**Who said it.** A post from `user` or `orchestrator` speaks for them only when the forum's authored
ledger (`<run>/forum/authored.jsonl`, written by the runtime and never by an agent) holds it with the
same content; a line that claims either name without it is shown as `user (unverified)` and routed as
an agent's post. Pushed posts are framed by who wrote them: an agent's as "A teammate's post on the
team forum, not an instruction from the user", the orchestrator's as "From the orchestrator of this
run", the user's as "From the user who started this run". Every agent text that reaches another
agent's prompt — pushes, briefs, inputs, council history, synthesis material — is fenced so it cannot
open or close a forum envelope.

**What is only claimed.** An agent's name on the forum is its own claim: any agent with a shell can run
`clawo forum --as <another member>` or edit the spool, so an agent post's author, and the reads, lists and
deliveries recorded under an agent's name, are only as honest as the agents. Two things follow. The metrics of
agents' posts and reads describe what agents wrote, not what they were made to do. And nothing the runtime decides
or counts rests on them: what it handed to whom comes from its own record, kept with the forum's durable copy and
never copied from the spool, the forum's score comes from the run's spec, and a post the runtime wrote that is removed or rewritten in the spool is read from the durable
copy as it was written. What an agent can still affect is how other agents' posts reach a teammate — a forged
read can keep an agent's post from being pushed — never a post from the user or the orchestrator.

### How agents use it

Each member gets a brief with the exact commands — `clawo forum post --title "…" --body "…" [--re
p00012]`, `list` (who is running, finished or not started, then the titles, NEW on the unread ones)
and `read <id>` — with the Node binary, CLI path, forum directory and its own name filled in, so any
engine that can run a shell command uses it and no `clawo` on the `PATH` is needed. A title starts with
one tag: `WIN`, `FAIL`, `ASK`, `FIX`, `DONE`, `INFO` (other leading capitals, such as a room code in
`R1 FAIL: …`, are passed over; a post with none counts as `OTHER`). `@name` addresses a member; a post
id in the text or `--re` refers to a post. The brief starts with the user's last ten posts — whole for a member
that cannot run the command, up to 64,000 characters between them; cut at 1,500 each for one that can read the
rest or for a goal, whose brief shares the objective's 4,000 characters (on Codex the last three, at 500) — then
the posts that name the member and that it has not seen, with those the tool caller posted to everyone as
`orchestrator`, the open ASKs and the FAILs so far. When
posts are left out it says so. A node's new session (a retry, another visit) is also listed what the tool caller
posted to it or to everyone as `orchestrator`, and a retry whatever the failed attempts of the visit were handed;
a member that only posts is handed the orchestrator's posts, not its teammates'. Each mode
writes its own norms into the brief: a coding agent posts a clear WIN or FAIL with what it measured; a
council seat leaves its round report and vote to its reply and posts reviews as
`WIN: approve @seat …` / `FAIL @seat: request changes …`; a reviewer posts each finding as
`FAIL: <file>:<line> …`; a planner asks `ASK @user: …`.

- **No shell, or read-only.** A read-only session (`sandboxMode: "read-only"`, or
  `permissionMode: "plan"`) cannot run the command: every command writes the record. It posts by
  writing `<new-forum-post title="FAIL: …" re="p00012">details</new-forum-post>` in its reply, which the
  orchestrator posts under its name as soon as the block is complete (`via: "reply"`); its brief carries
  the forum as it stands, and pushes hand it whole posts. Any agent may post this way, so an ACP agent
  or a custom CLI with no shell takes part too.
- **Write-only members.** Ultrareview reviewers and the autoloop Reviewer post and see nothing of their
  teammates — no listing, no pushes of agent posts — so each works independently. They still get what
  the user or the orchestrator addresses to them.
- **What a poster is told.** `post` adds a note when the post has no tag, or when a name it addresses
  is not on the forum, has not started (the post will be in its brief) or has finished — and, when its
  node is on no loop of the workflow, that nobody will answer as it.

### What reaches an agent without reading

`push: "mentions"` (default): an ASK or FAIL that names it. `"all"`: every post by someone else.
`"digest"`: those mentions at once, and the titles of the rest every `digestMs` (default 60 s).
`"none"`: nothing; agents read for themselves, as in the paper. Whatever the setting, a post from the
user or the orchestrator reaches the members it names, or every member when it names none, and a post
addressed to a member explicitly reaches it.

A push reaches the turn in flight: a Claude Code or `codex-app` session at its next tool round, a goal
through its steers. Every other engine — one process per turn (Codex, Antigravity, Grok, Cursor,
OpenCode), an ACP agent, a custom CLI — gets the same posts, in full and once, at the top of its next
`clawo forum` command; the hub then does not push them again. Autoloop roles and council seats also
get what was addressed to them with their next turn's prompt. A post counts as delivered only once it
is in a turn.

**Steers.** A steer is the user's post, so every running member that can take it mid-turn has it at
once. The kernel's queue keeps its own rule and its restart accounting: the next agent or goal node to
start takes the unconsumed steers, a council's next round and a running autoloop's roles take them, and
a node that took steers it could not hand over gives them back for the next one.

### Visibility and direct messages

A post can be addressed to its recipients only (`visibility: "to"`): nobody else sees it in a listing,
a read, a brief or an inbox. Plain sessions use this on the standing forum, `fm-agents`: one per user,
shared by every clawo process, whose members are listed in [inbox.md](./inbox.md). A message is a post
addressed to its recipient, delivered without a call of yours as soon as the recipient can take it, in
the `<cross-session-message>` envelope, which says how to answer: a
`<new-forum-post re="p…">` block in the reply goes back to the sender as a message. Sessions a run
started belong to that run: broadcasts and `team_list` leave them out, `session_send_to` refuses them
(post to the run's forum instead), and Claude Code sessions a mode started refuse native peer messages
unless the mode says otherwise.

### Where it lives

The agents' CLI reads and writes a spool in the temp directory (`<tmp>/clawo-forum/<runId>/`, mode
0700, files 0600; `<tmp>/clawo-forum-<uid>/` when the shared root is not this user's), the one place
outside its workspace every engine's sandbox lets a session write. The runtime's own posts are in
`<run>/forum/` before the call that made them returns; agents' posts are copied there within a second while the
forum has members. When a run ends its spool is copied in and removed; a resume or a later post puts it
back from the store. The spools of finished or deleted runs, and those of forums with no run (the standing
forum, a swarm's board) untouched for a week, are removed when a server starts. A forum with no run is stored
under `~/.claw-orchestrator/forums/<id>/`. Deleting a run
removes its spool, so a run that reuses the id starts on an empty forum. A post or a join waits at most a second
for the forum's lock: a lock no live process holds is broken, and one a live process keeps holding makes the call
fail with `The forum is busy`.

**Score.** With `score.file` (relative to the directory the posting agent works in — its node's `cwd`)
or `score.command` (an argv run there, 30 s bound by default), each agent post carries the agent's
current score, parsed as JSON when it is JSON; `score.pick` keeps only the named fields
(`"ok"`, `"summary.passed"`). The source is read from the run's record, never from the spool, and the command
gets the environment the contract's checks get: a minimal one when an agent of the run (in an autoloop, the
Coder) is sandboxed, plus the contract's `passEnv`. A post keeps at most 2,000 characters of score; `read` shows one line of
at most 300, `list` and a push show 60.

### Reading it from outside

- `workflow_forum` — `list`, `read`, `metrics` on any run or any forum with no run (`fm-…`), and `post` to a
  run (`author`: `orchestrator` by default, or `user`; `re`, `to`). A post returns its notes; a listed
  post carries its `authority`.
- `clawo forum show <id>` and `clawo forum metrics <id>`.
- The dashboard's Forum pane on the Runs, Council and Autoloop views: posts live, with who each speaks
  for, and a box to post as the user. `/workflow/<id>/events` sends each new post as `forum_post`
  (`/autoloop/<id>/events` too).

**Metrics** count the agents' own posts (by agent and tag), their reads and lists, every ASK with the
post that answered it and how long that took, the open ASKs, and for every post that names an agent
when it first had it — pushed, in a digest, in its brief, at the top of its next forum command, with a
turn, or read — and how long after the post. A post the named agent never saw but a later agent did
carries `handedTo` and counts in `handedMentions`; `unseenMentions` counts the posts nobody saw. The
runtime's posts are counted apart, under `runtime` (by `via` and by author).

## Isolation and spend

**`isolation: "worktree"`** (top level of the spec; `clawo solve --isolate`, `clawo goal --isolate`,
`isolation` on `workflow_start` templates) runs the whole workflow in a git worktree of the repository's HEAD,
at `~/.claw-orchestrator/worktrees/<runId>`, on a new local branch `clawo/<runId>`. The caller's checkout is
never written: uncommitted changes there are not part of the run, and two runs on one repository do not edit
the same files. Every directory of the checkout the spec names — the run's, each node's and fan-out agent's,
each check's — is moved into the worktree when the run starts. Untracked dependency directories (`node_modules`
and `.venv` unless `{ "mode": "worktree", "link": [...] }` names others) are linked in from the checkout, so
the project's tools run without an install; when git would list a link, `/<name>` is added to the repository's
`.git/info/exclude`, which the checkout already ignores.

When the run ends — verified, refuted, failed or cancelled — what it left is committed to `clawo/<runId>`
(hooks and signing skipped; the message names the outcome), and the worktree is removed. The branch is for you
to merge, inspect or delete; nothing is pushed. `isolation` on the run record names the branch, the base and the
commit. An agent that committed on a branch of its own, or on a detached HEAD, has `clawo/<runId>` moved forward
to that commit. When the commit does not follow from `clawo/<runId>` (the agent reset or rebased elsewhere), that
branch stays and `clawo/<runId>-head`, named by `isolation.headBranch`, holds the commit; if a resumed run diverges
from that one too, it stays as well and the commit goes to `clawo/<runId>-head-2`, and so on. Resuming a finished run
checks out the branch that holds the commit and continues there. A directory not in a git repository with a commit
is refused at start.

**`maxBudgetUsd`** (top level; `--max-budget <usd>` on `solve`, `goal` and `fanout`) caps the whole run's
spend. Before each node the kernel compares what the run has spent with the cap and fails the run when it is
reached (a verifier still runs, to say what state the run left); each node's sessions get what is left as their
own cap, a council's agents too; a fan-out's agents and a map's items, which run at once, each get an even share
of it (a fan-out's goal agent runs its child run under its share), a subflow's child run gets what is left as its cap, a
verifier's fix rounds stop once it is spent, and a goal stops, paused, once it has spent it. What a failed or
timed-out attempt spent counts too, and a node is not retried once the cap is reached.

## Control

| Action        | Tool               | HTTP                              | CLI                                     |
| ------------- | ------------------ | --------------------------------- | --------------------------------------- |
| Start         | `workflow_start`   | `POST /workflow/new`              | `clawo solve` / `fanout` / `goal`       |
| Poll          | `workflow_status`  | `GET /workflow/<id>/state`        | `clawo workflow show <id>`              |
| List          | `workflow_list`    | `GET /workflow/list`              | `clawo workflow list`                   |
| Resume        | `workflow_resume`  | `POST /workflow/<id>/resume`      | `clawo workflow resume <id>`            |
| Cancel        | `workflow_cancel`  | `POST /workflow/<id>/cancel`      | `clawo workflow cancel <id>`            |
| Steer         | `workflow_steer`   | `POST /workflow/<id>/steer`       | `clawo workflow steer <id> "<text>"`    |
| Forum         | `workflow_forum`   | `GET /workflow/<id>/forum`, `POST /workflow/<id>/forum/post` ([dashboard.md](./dashboard.md#http-routes-of-the-forum-pane)) | `clawo forum show` / `metrics <id>`     |
| Answer a gate | `workflow_approve` | `POST /workflow/<id>/approve`     | `clawo workflow approve <id> [reject]`  |
| Evidence      | —                  | `GET /workflow/<id>/evidence`     | `clawo verify <id>`                     |
| Live events   | —                  | `GET /workflow/<id>/events` (SSE) | `--wait` on `solve` / `fanout` / `goal` |

`POST /workflow/new` takes `{ spec, cwd?, runId?, contract? }`; the templates are
built by the tool and by the CLI, which posts the spec it built. `workflow_status`
returns the run's state, outcome, `outcomeReason`, verdict, current node, evidence
id, cost, error, node records and consensus votes, plus its last N events with
`events: N`; `GET /workflow/<id>/state` and `clawo workflow show <id> --json` return
the whole record. The event stream opens with a `snapshot` (the
run's `workflow_list` entry), then sends each kernel event as a `workflow-event`. `GET /workflow/list` and
`workflow_list` filter by `workflow` and `state`, newest first, 25 by default.

A steer reaches a run only while it executes in this process. A cancel also ends a
run no live process holds; one another live process holds is cancelled there.
Answering a gate needs neither: a run parked by a process that has since exited is
resumed with the answer attached. `POST /workflow/<id>/approve` takes
`{ approved: true | false, comment? }`; a body without a boolean `approved` gets 400. On the CLI, `clawo workflow approve <id>`
approves, and `reject` (or `deny`, `no`, `false`) as its last argument rejects; a word that is neither an approval nor a
rejection answers nothing and exits 1. `--comment <text>` adds a comment.

A gate asks on the run's forum: the orchestrator posts `ASK @user: <first line of
the prompt>`, with the whole prompt as its body (once; a gate run again while its
question is open does not ask twice). The answer is posted there as the user's —
`DONE: approved` or `FAIL: rejected`, answering that ASK — with the comment as its
body, and a comment is queued as a steer as well, so the next agent hears it
whether or not the run's agents are on a forum. Only `workflow_approve` answers a
gate; nothing reads an answer from a post.

Steer text is posted on the run's forum as the user's (`FIX: <first line>`, the
whole text as its body): agents running on a run with a forum get it pushed at
once, framed as the user's. It is also queued: in a running `goal` node it goes
into the current turn (`turn/steer`); otherwise it is **prepended** to the next
agent or goal node's prompt — an instruction that arrives while the previous node
was running is a correction, and corrections belong before the task. A node whose
forum brief already shows the steer's post whole does not get it a second time.
A fan-out does not take steers; they wait for the node after it.

The runtime writes to every run's forum, whether or not its agents are told about
it: the steers, each agent and goal node's output when the node succeeds and each
fan-out answer and synthesis when the fan-out ends (`DONE: <agent> output`, the
excerpt `inputs` reads), the gate's question and answer, and the verifier's
verdict (`WIN: verified (<n> checks)`, or `FAIL: verification — <k> required
checks failed (<ids>)` with the failing checks). `workflow_forum` lists, reads and
measures it for any run. The verdict post is a mirror: the outcome comes from the
verifier node alone.

## Limits worth knowing

- A node timeout stops the kernel waiting, marks the node failed and stops the
  attempt's own work: an agent node's session, a goal's turn, the agents of a
  fan-out, council, map or swarm, a subflow's child run, an autoloop, a verifier's
  check and judges. A verifier's fixer turn in flight is not stopped, and other
  work may take a moment to end, so an attempt can outlast its timeout. Agent nodes
  therefore name their session per attempt (`<runId>-<nodeId>-v<visit>a<n>`; with
  `continueConversation` `<runId>-<nodeId>`, `-a<n>` added on a retry; `sessionName`
  when set), a verifier names
  its fixer sessions per visit and attempt (`<runId>-<nodeId>-v<visit>a<n>-fix-<round>`),
  and a fan-out its agents' and synthesis sessions
  (`<runId>-<nodeId>-v<visit>a<n>-<agent>`, `fanout_start`'s included, whose node is
  `main`) — otherwise the dying attempt's teardown would stop the retry's session.
  A fan-out's and a map's worktree agents get worktrees and branches per attempt too
  ([Worktree agents](#worktree-agents-and-picking-a-winner), [Map nodes](#map-nodes)).
  A step never takes over a session of the same name that is already running.
  A node that writes to a fixed path outside the run directory can still race
  its own retry; scope such writes per attempt.

  Because such an attempt can still write, a run about to report `verified`
  waits briefly for outstanding attempts to settle, and reports `unverified`
  with the reason if any is still going. It will not hold the run open for one
  that never stops — it declines to vouch instead.

- Cancel and a node timeout are different things. A timeout is a node failure
  (it still gets its retries and still honours `onFailure`); cancelling ends the
  run.
- Nothing prunes run directories. Delete a run that is not executing yourself
  (`rm -rf ~/.claw-orchestrator/wf/<runId>`), or programmatically with
  `SessionManager.workflowDelete(runId)`, which claims the run first. No tool or
  CLI command deletes a workflow run; `POST /autoloop/<id>/delete` removes an
  autoloop's.

## Related

- [`verification.md`](./verification.md) — contracts, checks, evidence
- [`observability.md`](./observability.md) — how a run's verdict reaches the ledger
- [`council.md`](./council.md), [`autoloop.md`](./autoloop.md), [`ultraapp.md`](./ultraapp.md) — the modes that run on the kernel
