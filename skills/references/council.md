# Council

The council system orchestrates multiple AI agents working in parallel on the same codebase, using git worktree isolation, round-based execution, and consensus voting.

Ported from [three-minds](https://github.com/Enderfga/three-minds) and adapted to run directly through `SessionManager` + `ISession`.

## How It Works

```
┌──────────────────────────────────────────────┐
│                  Council                      │
│                                              │
│  Round 1 (Planning):                         │
│    Agent 1 ──┐                               │
│    Agent 2 ──┼── parallel ── plan.md         │
│    Agent 3 ──┘                               │
│                                              │
│  Round 2+ (Execution):                       │
│    Agent 1 ──┐                               │
│    Agent 2 ──┼── parallel ── code + tests    │
│    Agent 3 ──┘                               │
│                                              │
│  Vote: all YES? ─── yes ──→ Review           │
│         │                    │               │
│         no ──→ next round    ├─ Accept ──→ Cleanup & Done
│                              └─ Reject ──→ Rewrite plan.md
└──────────────────────────────────────────────┘
```

### Two-Phase Protocol

**Round 1 — Planning**: All agents create `plan.md` in parallel. No business code allowed. Each agent works in its own git worktree, merges plan to `main`.

**Rounds 2+ — Execution**: Agents claim tasks from `plan.md`, write code, run tests, merge to `main`, and review each other's work.

### Git Worktree Isolation

Each agent gets a physically isolated working directory:

```
project/
├── .worktrees/
│   ├── Architect/     ← council/Architect branch
│   ├── Engineer/      ← council/Engineer branch
│   └── Reviewer/      ← council/Reviewer branch
└── (main branch)
```

Agents cannot interfere with each other's files. All integration happens via `git merge` to `main`.

If `projectDir` does not exist it is created; if it is not a git repository the council runs `git init`, and if
the repository has no commit yet it commits whatever the directory holds. Commits need a git identity: when the
repository has none at any level, the council sets a local `Council <council@openclaw>` in `.git/config`; an
identity you configured is left untouched. Agent names become branch names, so they must match
`^[a-zA-Z0-9_-]+$`. A council refuses to start with a `projectDir` inside the orchestrator's own package
directory.

### Consensus Voting

Every agent must include `[CONSENSUS: YES]` or `[CONSENSUS: NO]` at the end of each round's response. The council continues until:

- **All agents vote YES** — consensus reached; status becomes `awaiting_user` (ready for review / accept / reject)
- **Max rounds reached** — status `max_rounds`
- **Every agent failed in a round** — no login, no quota, an unknown model; status `error`, with each agent's
  error. A round in which an agent ran out of time or reached its turn limit does not end the council
  this way
- **Aborted** — user intervention; status `error`

An agent that fails or errors in a round counts as a NO for that round, whatever it had written by then; a report
it wrote before the error is kept. An agent that reaches its turn limit with nothing written is asked once more for
its report and vote, and that answer counts. A loosely formatted vote (for example `CONSENSUS=YES` or `**Consensus:** YES`) is
still read, and a missing vote counts as NO. Votes are read from each agent's own reply only; a vote shown in a forum
post is a copy for readers and is never counted.

### The run forum

A council's agents (its seats) share their run's forum, the board of posts described in
[workflow.md](./workflow.md#the-run-forum). It is on by default for `council_start` and the `council` workflow
template; `forum: false` turns it off, and an object sets its config (`push`, `digestMs`, `score`). It is off,
with a warning in the log, when an agent name cannot be a forum name: forum names are letters, digits, `.`, `_`
and `-`, at most 64 characters, start with a letter or digit, and are not `user` or `orchestrator`. In a
workflow spec of your own with a forum, such a council is left off the forum and runs as with the forum off.

- **Round reports.** When a round ends, each seat's reply, without its consensus tag, is posted for it as
  `DONE: R<n> report — vote YES|NO`. A reply longer than 60,000 characters keeps its end, where the report and
  the vote are. A seat whose round failed gets an orchestrator post `FAIL: R<n> @<seat> errored: <message>`.
  One whose turn failed after it had written a reply (a timeout) gets both posts, and its vote is NO.
  These posts are written to the run's forum whether or not the forum is on, so the run keeps them either way.
- **History.** The `## Previous Collaboration History` block of each round prompt is built from the round
  reports: the last 1,500 characters of each report, grouped by round. Which replies appear and the vote shown
  for each come from the replies themselves. Forum envelopes quoted in a report are escaped, so an agent that
  repeats one does not post it again.
- **Seats as members.** With the forum on, each seat is a member for its round. Its round prompt starts with the
  forum brief (how to post, who else is on the forum, open ASKs and FAIL posts, posts that name it, and the
  user's posts), followed by the council's norms: the round report is posted for it, the vote stays the
  `[CONSENSUS: …]` tag, task claims stay in `plan.md`, and `ASK @seat` / `FAIL @seat` are for coordinating
  inside a round. A post that names a seat reaches it mid-turn where its engine allows; `<new-forum-post>`
  blocks in its reply are posted under its name.
- **Reviews.** With the forum on, charter §5 asks for reviews as posts that answer the reviewed round report:
  `WIN: approve @<seat> …` or `FAIL @<seat>: request changes …`. `council_review` returns them as
  `forumReviews`, alongside any `reviews/` files.
- **The user's messages.** `council_inject` posts the message on the forum as the user. Every seat's next round
  prompt carries the user's posts it has not been given yet, under `## User Injection`; messages add up in the
  order they came. A seat whose round failed gets that round's messages again in its next one. A seat that is
  running when the post arrives is also handed it mid-turn where its engine allows. Steers (`workflow_steer`)
  reach the next round the same way. User posts made before the run reached the council node are left to the
  nodes they were for.
- **Sessions.** The seats' sessions belong to the run: they are marked with the run id, so the cross-session
  tools leave them to the run's forum.

### Resume

A council whose process stopped part-way carries on when its run is resumed (`workflow_resume`): the rounds
every seat finished are on the run record, and the council starts again at the round after them, with the
history built from the forum. Each seat carries on from its `council/<agent>` branch, in the worktree the stopped
council left. A round some seats had not finished runs again in full: what they committed in it stays on their
branches, uncommitted changes are discarded.

## Quick Start

### Via Tool

```json
{
  "tool": "council_start",
  "args": {
    "task": "Build a REST API with authentication and rate limiting",
    "projectDir": "/tmp/my-api-project",
    "maxRounds": 10
  }
}
```

This starts a 3-agent council (Planner, Generator, Evaluator) with default settings.

### Via TypeScript

```typescript
import { SessionManager } from '@enderfga/claw-orchestrator';

const manager = new SessionManager();

const session = await manager.councilStart('Build a REST API with authentication', {
  agents: [
    {
      name: 'Planner',
      emoji: '🟠',
      persona: 'Technical planner focused on requirements decomposition and architecture',
    },
    { name: 'Generator', emoji: '🟢', persona: 'Implementation engineer focused on shipping correct code per plan' },
    { name: 'Evaluator', emoji: '🔵', persona: 'Independent quality gate focused on verification and acceptance' },
  ],
  maxRounds: 10,
  projectDir: '/tmp/my-api-project',
});

console.log(`Council started: ${session.id}`);
// Poll for status
const status = manager.councilStatus(session.id);
```

`councilStart`, `fanoutStart`, `ultraplanStart` and `ultrareviewStart` are async (each creates a durable run before
returning); direct TypeScript callers need `await`.

### Mixed Engines

Agents can use different engines and models. Each agent also accepts `effort`, `sandboxMode` (forwarded
to the seat's session; how a mode is applied is engine-specific), on Claude `ultracode`, and `mode` or `command`:
each of the seat's turns runs as a mode (`"boost"`, `"review@clawo"`) or through an engine command (`"/teamwork"` on
agy), as `session_send` runs them ([sessions.md](./sessions.md#modes)), with at least that mode's or command's own
time per turn, past `agentTimeoutMs`. A seat waits for the background work its turn launches, so an `ultracode`
seat's reply is the workflow's report, not the launch reply, and is judged whole. A Codex or
`codex-app` seat in a workspace-write sandbox (Codex's default) cannot write git's metadata, so the council
commits the seat's changes to `council/<agent>` for it after each of its turns, leaving out submodules and any
repository the seat creates inside its worktree. Such a seat's charter opens with a Commits section that replaces the
charter's steps that commit, pull, claim on `main` or merge into `main`: it leaves its changes in its worktree, and the
seats that can merge are told, in a Commits section of their own, to review its branch and merge it into `main` when
they integrate. It votes YES only in a round where it changed nothing, `plan.md` included, and `main` holds its work.
When no seat of the council can merge (every seat is such a Codex seat), nobody merges into `main`: the seats' branches
are what the council delivers, each seat votes on the branches together, and `council_accept` deletes those branches,
so merge them before accepting. Grok and Cursor seats in their workspace-write sandboxes commit in their worktrees
themselves.

```json
{
  "agents": [
    { "name": "Claude", "emoji": "🎭", "engine": "claude", "model": "opus", "persona": "Deep reasoning" },
    { "name": "Codex", "emoji": "🧠", "engine": "codex", "model": "gpt-5.5", "persona": "Fast implementation" },
    { "name": "Antigravity", "emoji": "💎", "engine": "agy", "model": "agy-pro", "persona": "Creative solutions" }
  ]
}
```

## Council Tools

| Tool             | Description                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------- |
| `council_start`  | Start a council. Runs in background, returns session ID immediately.                                                |
| `council_status` | Status (`running`, `awaiting_user`, `max_rounds`, `error`, `accepted`, `rejected`) and each response with its vote. |
| `council_abort`  | Stop all agent sessions, terminate a council running in this process, and remove the worktrees it created.          |
| `council_inject` | Post the user's message on the run's forum; every agent's next round prompt carries it. Messages add up.            |
| `council_review` | Review completed council output: changed files, branches, plan status, reviews (files and forum posts), summaries.  |
| `council_accept` | Accept work and clean up: remove its worktrees, branches and review files, and plan.md.                             |
| `council_reject` | Reject work: rewrite plan.md with feedback for the council to retry.                                                |

## Post-Processing Lifecycle

After a council reaches consensus or hits max rounds, use the review/accept/reject tools to finalize the work.

### 1. Review

```json
{ "tool": "council_review", "args": { "id": "<council-id>" } }
```

Returns a structured report:

- **changedFiles**: all files modified by the council with insertion/deletion counts
- **branches**: this council's remaining `council/<agent>` branches
- **worktrees**: this council's remaining worktrees
- **planContent**: full plan.md text (check for unchecked tasks)
- **reviews**: review files in `reviews/` directory
- **agentSummaries**: final-round output preview from each agent
- **reviewerGuidance**: the checklist from `configs/council-reviewer-prompt.md`, for whoever reviews the output

### 2. Accept

```json
{ "tool": "council_accept", "args": { "id": "<council-id>" } }
```

Checks out `main` (or `master`), then cleans up all council scaffolding:

- Removes this council's worktrees, `{projectDir}/.worktrees/<agent>` on branch `council/<agent>`, and the
  `.worktrees/` directory when that empties it. Worktrees of your own there, and what an earlier council with
  other agent names left, stay
- Deletes the agents' `council/<agent>` branches
- Removes `plan.md` and the agents' review files (`reviews/<agent>-on-<target>.md`), and `reviews/` when that
  empties it
- Sets council status to `accepted`, recorded on the run so `council_status` reports it

### 3. Reject

```json
{ "tool": "council_reject", "args": { "id": "<council-id>", "feedback": "..." } }
```

Rewrites `plan.md` with rejection feedback and commits it, and sets council status to `rejected`, recorded on the run. All worktrees and branches are preserved so the council can be restarted to address the feedback: a new `council_start` on the same `projectDir` with the same agent names reuses those worktrees (resetting each to its branch head, which discards uncommitted changes in them).

## Configuration

| Parameter          | Default            | Description                        |
| ------------------ | ------------------ | ---------------------------------- |
| `maxRounds`        | 15                 | Maximum collaboration rounds       |
| `agentTimeoutMs`   | 1,800,000 (30 min) | Per-agent timeout per round        |
| `maxTurnsPerAgent` | 50                 | Max tool turns per agent per round |
| `maxBudgetUsd`     | —                  | API spend limit per agent          |

These are the `council_start` defaults. The `council` workflow template (`workflow_start`) has the same 15-round default.

### defaultPermissionMode

Optional. Sets the default permission mode for council agents when individual agents don't specify one. Defaults to `bypassPermissions`.

```typescript
await manager.councilStart('task', {
  agents: [...],
  maxRounds: 10,
  projectDir: '/project',
  defaultPermissionMode: 'acceptEdits', // override the bypassPermissions default
});
```

Permission priority: agent-level `permissionMode` > `defaultPermissionMode` > `'bypassPermissions'`. A council a
workflow run started for a session (a mode, a delegated job) holds every seat to that session's permission mode,
sandbox and tool lists: a seat bypasses permissions only where the session does
([workflow.md](./workflow.md#runs-started-for-a-session)).

## System Prompt

The council system prompt is loaded from `configs/council-system-prompt.md` and supports hot-editing. It has 9 charter sections:

| Section                           | Purpose                                                          |
| --------------------------------- | ---------------------------------------------------------------- |
| §0 Work Through Tools             | Agents act through tools and report only what the tools returned |
| §1 Blueprint First                | Two-phase protocol with plan.md                                  |
| §2 Parallel Coordination          | Claim/done protocol for concurrent work                          |
| §3 Truth in Git                   | Git state over conversation memory                               |
| §4 Integration Is Completion      | Local only, never push                                           |
| §5 Cross-Review                   | Approve or request changes, with reasons                         |
| §6 Autonomous Conflict Resolution | Never stop on merge conflicts                                    |
| §7 Action Over Words              | Never ask permission, just work                                  |
| §8 Efficient Tool Use             | Minimum necessary principle                                      |

Placeholders: `{{emoji}}`, `{{name}}`, `{{persona}}`, `{{workDir}}`, `{{projectDir}}`, `{{otherBranches}}`,
`{{reviewRules}}`, `{{commits}}` (the Commits section: for a seat whose sandbox keeps git's metadata read-only, what
it does instead of the git steps; for the other seats, which branches to merge for those seats; empty in a council
without such seats). `{{reviewRules}}` is filled by the council: with the run forum on, reviews are posts
(`WIN: approve @<seat> …`, `FAIL @<seat>: request changes …`) that answer the reviewed round report; without it,
they are files `reviews/<name>-on-<target>.md` with `[APPROVE]` or `[REQUEST_CHANGES]`.

The charter is each seat's only instruction channel, and it reaches every engine through `appendSystemPrompt`:
natively on Claude Code and Grok, as the top of the seat's first message on Codex, Antigravity and OpenCode.
Nothing is written into the worktrees.

## Member session names

Each council member starts an internal `SessionManager` session named
`{councilRunId}-{memberName}-r{round}` (for example
`council-m1abc2de-9f3c1a2b-Architect-r1`). The name carries the complete council
run id so two concurrent councils that share a member name and round do not
reuse one engine session, working directory, or cleanup target. `sessionKey` on
each agent response is that opaque name; callers should treat it as an opaque
handle, not parse it. `parentRunId` on ledger turns remains the full council run
id.

## Transcript Logging

All council sessions save transcripts to `~/.openclaw/council-logs/council-<timestamp>.md`. Transcripts are for humans to read; nothing parses them. Completed councils stay queryable via `council_status` indefinitely — the run record is on disk.

## Votes end the rounds; contracts decide the verdict

A council stops early when every agent votes YES, but the votes do not decide
whether the work is acceptable. They are recorded on the run as
`consensusVotes`, each with the parse `source` (`strict` / `variant` / `none`),
so a loosely detected vote is visible as such.

To have the result checked, give the run an acceptance contract and the runtime
runs the checks itself:

```jsonc
workflow_start({
  template: "council",
  task: "Fix the failing integration tests",
  agents: [{ name: "alice", engine: "claude" }, { name: "bob", engine: "codex" }],
  contract: { checks: [{ type: "command", cmd: "npm", args: ["test"] }] }
})
```

Without a contract the run completes `unverified` — nothing checked it.

## Durable runs

A council is a durable kernel run. `GET /council/list` (and the dashboard)
returns real records from disk, across processes.

| Route                      | Purpose                                                                                                                                                                |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /council/list`        | Every council run, newest first.                                                                                                                                       |
| `POST /council/new`        | Body `{ task, projectDir, maxRounds? }`. Starts the dashboard preset: three Claude agents, 15 rounds by default.                                                       |
| `GET /council/<id>/state`  | The council session (status, config, responses).                                                                                                                       |
| `GET /council/<id>/events` | SSE: a `snapshot`, then a `council-event` for each session, round and agent event (output chunks included). Only for a council running in this process; 404 otherwise. |

`council_review` / `council_accept` / `council_reject` work after a restart:
they act on the git state the council left behind, not on live agents, and the
accept / reject decision is written to the run record.
`council_abort` needs the live run and says so plainly when there is none: it
then returns `ok: false` with the run's state and leaves the run and its
worktrees as they are. `council_inject` does not: it posts to the run's forum,
which any process can write, and the council reads it at its next round; it
refuses a council whose run has finished or has moved past the council node,
where no further round would read it.

The council tools find a run's council node by its kind, so they work on a
`council_start` run (node `main`), a `council` template run (node `council`),
and a spec of your own.

## Changed-file reporting

`council_review` diffs against the **merge-base** of `HEAD` and the first of its
agents' `council/<agent>` branches — the point where the council's work started —
and includes files the agents created, which a tracked-file diff cannot see.

Each `CouncilChangedFile` carries `change` — git's own account (`added` /
`modified` / `deleted`). `status` is optional and stays undefined until a
reviewer assesses the file.

## Related

- [`verification.md`](./verification.md) — acceptance contracts
- [`workflow.md`](./workflow.md) — the council node inside a durable run
