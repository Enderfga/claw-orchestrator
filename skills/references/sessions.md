# Sessions

Sessions are the core abstraction — persistent, multi-turn coding conversations backed by a coding CLI. `claude`, `codex-app`, `acp` and a persistent `custom` engine keep one process alive for the whole session; the one-shot engines (`codex`, `agy`, `grok`, `cursor`, `opencode`) start a process per send and resume their conversation by its id.

## Lifecycle

```
startSession() → sendMessage() → sendMessage() → ... → stopSession()
```

A session that sits idle past the memory TTL is unloaded, and one whose server restarts is gone from memory. Both stay in the resume registry for 7 days, and `startSession()` with the same name resumes the conversation. `stopSession()` ends a session for good: it removes the registry entry too, so the same name later starts a new conversation. See [Session Persistence](#session-persistence).

When an engine's process exits between turns (a crash, a kill, out of memory), the next send, engine command or `startSession()` under that name starts it again on the same conversation; the session's spend and counts carry on. A session whose process exits before its first turn starts again on the conversation it was to resume or fork. A conversation that cannot be resumed goes on in a new one, with clawo's record of it in front of the next message. When the engine cannot be started again, the send fails and says so, and the next one tries again.

### Starting a Session

```typescript
const info = await manager.startSession({
  name: 'my-task',
  cwd: '/path/to/project',
  model: 'opus', // alias or full name
  permissionMode: 'acceptEdits',
  effort: 'high',
  allowedTools: ['Bash', 'Read', 'Edit', 'Write'],
  maxTurns: 50,
  maxBudgetUsd: 5.0,
});
```

Starting a name that is already live returns that session's info with `existing: true`; the options of the second start are not applied. The number of live sessions is capped by `maxConcurrentSessions` (default 5; 32 under `clawo serve`).

Key options:

| Option               | Description                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `engine`             | `'claude'`, `'codex'`, `'codex-app'`, `'agy'`, `'grok'`, `'cursor'`, `'opencode'`, `'acp'` (with `acpAgent`), `'a2a'` (with `a2aAgent`), or `'custom'` (with `customEngine`); omitted, the configured default engine (Claude Code out of the box; see [Defaults](#defaults)) — see [Multi-Engine](./multi-engine.md)                                                                                                                                |
| `model`              | Model alias (`fable`, `opus`, `sonnet`, `haiku`, `agy-pro`, `agy-flash`, `grok`) or full name. A non-Claude model on the `claude` engine goes through the [multi-model proxy](#multi-model-proxy)                                                                                                                                                                                                                                                   |
| `permissionMode`     | `acceptEdits` (default), `bypassPermissions`, `plan`, `auto`, `manual`, `dontAsk` (`default` = legacy alias for `manual`)                                                                                                                                                                                                                                                                                                                           |
| `effort`             | `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `auto` (default) — each engine clamps to its own ladder (see [Multi-Engine](./multi-engine.md))                                                                                                                                                                                                                                                                                                   |
| `sandboxMode`        | `read-only`, `workspace-write`, `danger-full-access`. `codex` and `codex-app` support all three (default `workspace-write`); `read-only` is enforced on `claude`, `agy`, `grok`, `cursor` and `opencode` through their own read-only modes (`cursor` also runs `workspace-write` in its sandbox); a custom engine must map it or the session refuses to start; an `acp` session refuses `read-only`, because the agent's tools run inside the agent |
| `maxBudgetUsd`       | Spend cap in USD, checked before every send on every engine; once spend reaches it, further sends are refused                                                                                                                                                                                                                                                                                                                                       |
| `bare`               | Claude Code: skip hooks, LSP, auto-memory, CLAUDE.md                                                                                                                                                                                                                                                                                                                                                                                                |
| `worktree`           | Claude Code: run in an isolated git worktree                                                                                                                                                                                                                                                                                                                                                                                                        |
| `appendSystemPrompt` | Append custom instructions to the system prompt. Claude Code and Grok take it natively, and `codex-app` as the thread's developer instructions; Codex, Antigravity and OpenCode have no such flag and receive it at the top of the first message of a conversation, as does an `acp` session on a new session                                                                                                                                       |

### Sending Messages

```typescript
const result = await manager.sendMessage('my-task', 'Fix the auth bug', {
  effort: 'high', // override effort for this message
  plan: true, // ask for a plan only, for this turn
  timeout: 3_600_000, // 60 min timeout (default 30 min)
  onChunk: (text) => process.stdout.write(text), // streaming
});

console.log(result.output);
```

A start that hangs, on an agent waiting for a login for example, can be ended with `stopSession()` under the session's name. `codex-app` gives its app-server 30 seconds to answer and 5 minutes to open the thread, and `acp` gives the agent 5 minutes for each step; under a `launcher`, which may queue the process, the first answer has no limit.

Sends to one session run one at a time: a second `sendMessage()` waits for the first to finish. On the engines that start one process per message (Codex, Antigravity, Grok, Cursor, OpenCode and one-shot custom engines), a send that times out returns at once, but its process is only asked to stop: the session stays busy until that process has exited, and the next send waits for it. A process still running 5 seconds after the timeout gets SIGKILL; if it still has not exited 2 seconds later, the next send fails instead of starting a second process beside it. A process counts as running until its output closes, so one whose own children are still running keeps the session busy. SIGKILL goes to the engine's process group, so it reaches those children too, except a child that has left the group; on Windows it reaches the process itself only. `plan` runs the turn in the engine's plan mode where its sends take one (`ISession.planPerSend`), and is sent in clawo's session extension to an A2A agent that declares it; on every engine whose sends take no `plan` (`codex`, a custom engine, an ACP agent with no plan mode, an A2A agent without the extension), a plan-only instruction goes in front of the message and the permission mode is unchanged — on an engine that takes `sandboxMode: 'read-only'`, start the session with it to enforce read-only. The result carries `output`, the engine's resume id as `sessionId`, `error` when the engine reported the turn as failed, `permissionDenials` / `images` when the turn had any, and `workspaceWaitMs` when it waited for another session's writing turn in its workspace ([Workspace turns](#workspace-turns)).

`SendOptions` also accepts `parentRunId`, `nodeKind` and `taskKind`, all stamped onto the turn's run ledger row ([observability.md](./observability.md)). `taskKind` is caller-declared and never inferred from the prompt.

`model` runs this one message on another model, on an engine whose session takes a model per send; the session's own model is unchanged. Any other engine refuses the message before the turn starts, as it does for `images`; switch the session with `switchModel()` there.

`command` sends this one message through an engine command ([Engine commands](#engine-commands)), `mode` runs it as a mode ([Modes](#modes)), and `awaitBackground` makes the send wait for the background work its turn leaves running ([Background work](#background-work)). A send with no `timeout` gets 30 minutes, except a turn that runs a command which starts long work — the send's `command`, the session's `turnCommand`, or a message that starts with `/name` — which gets that command's own default, and a mode, which gets its verb's.

A turn can end early with a budget error: while it runs under a `maxBudgetUsd` (its session's, or that of a session it works for), clawo measures the session tree's spend every 15 seconds and stops the turn once the tree passes the cap. The result then has `budgetLimited: true`, the partial reply as `output` and the cap's message as `error` ([observability.md](./observability.md#spend-caps)); `session_command` turns are held to the cap the same way.

A session started with `jsonSchema` gets structured output on every engine. Claude Code, Antigravity, Grok and both Codex engines take the schema themselves (`ISession.nativeJsonSchema`); on the others the message asks for one JSON value conforming to it. Either way the reply is read — the engine's `structured_output`, else the first conforming JSON value in the text — and validated against the schema, and the result carries the value as `structuredOutput`, or `structuredOutputError` saying why there is none. A reply that does not conform is sent back once, in the same send, with the validation error and the schema; the second reply is the result's `output`, and the send's `usage` and ledger row cover both turns. The schema is inline JSON or a file path relative to `cwd`, read and compiled when the session starts, so a schema that cannot be used fails the start.

A reply the engine gave itself — an info command that ran no model, such as a bare `/goal` or `/help` — comes back with `localCommand: true`. It is not a turn: it has no ledger row, it is not carried by a handoff, and it leaves the context figure as the last turn left it.

### Turn limits note

Each agent turn clawo starts ends its message with a short note of the turn's limits, so the agent can plan by
them rather than guess:

```
Time: it is 14:02 (UTC+08:00); this turn's time limit ends at 14:32, in 30 minutes.
Spend: about $1.84 is left under this session's spend cap.
```

- The time is the server's local time with its UTC offset. The end carries its date when it falls on another day;
  the span is in minutes under two hours, in hours (`in 2.5 hours`) after.
- The time limit ends at the send's timeout, or earlier when the turn belongs to a workflow node (an `agent` or `map`
  node) whose attempt ends first: the attempt's time also covered the session's start and its wait for the workspace.
- The spend line is there only under a `maxBudgetUsd`: the least of what is left under the session's own cap and
  those of the sessions it works for (a delegating session, an orchestrated session, the session a run was started
  for).
- The note says when the limit ends, not what happens then. The limits are enforced as before: on Claude Code,
  `codex-app` and a persistent `custom` engine a timeout ends the send's wait while the engine's turn goes on, and on an engine that reports no spend
  mid-turn a cap refuses the next turn rather than stopping this one.

The note follows the message and a `plan` instruction, and comes before the `jsonSchema` instruction, so "reply with
the JSON value only" stays the last thing the turn reads. A turn sent again under another Claude account, or on
another engine after a usage limit (`fallbackEngines`), gets a note of its own, with the clock of that send. A
command turn — the send's `command`, the session's `turnCommand`, a message that is itself a command — carries none,
except a mode's turn on its native or source route for boost, teamwork, swarm, workflow and best-of-n, whose commands
take a free-text task: there the note is part of the command's argument (`/boost <task>` and the note); a source
route's child runs with the session's `turnNote`. clawo's own goal loop (a goal on agy, grok, Cursor, OpenCode, an
ACP or A2A agent without `nativeGoal`) adds the time line to each turn it sends when the session's turns carry the
note, so on an A2A agent only with `turnNote: true`.

No note goes into side questions, compaction summaries, structured-output retries, commands that run as the engine's
own calls (Codex, OpenCode), text handed to a turn mid-turn, Claude Code's `/goal` condition, native goal objectives,
or the conversation record a handoff carries. Sessions of the [OpenAI-compatible endpoint](./openai-compat.md) and
UltraApp's interview, classifier and narrator start with `turnNote: false`: the endpoint's replies reach a gateway's
users, and UltraApp's turns are a conversation, a label and a narration rather than agent work.

`turnNote: false` turns the note off for a session. It is off by default on `custom`, whose message format is the
user's, and on `a2a`, whose remote agent's own harness sets its limits; `turnNote: true` turns it on there. The
defaults file takes it as `defaults.turnNote` or `engines.<engine>.turnNote` ([Defaults](#defaults)). A ledger row of
a turn that carried the note has `turnNote: true` ([observability.md](./observability.md#row-schema)).

In the SDK, `SendOptions.limitsNote` puts the note into a command turn's argument, and `SendOptions.deadlineAt`
(epoch ms) ends the turn's time limit earlier than its timeout; the mode runner and workflow nodes set them.

### Streaming a turn

A send reports its turn as it runs through `onEvent`: `{ type: 'text', result }` for each piece of reply text,
`{ type: 'tool_use', … }` when a tool call starts and `{ type: 'tool_result', … }` when it ends, each carrying the
engine's own event; an orchestrated session's executor events carry `source: 'executor'`. `onChunk` gets the
session's own text alone.

Every surface carries the same events, built by `src/turn-stream.ts`, with the tool's `name`, the engine's `id` for
the call (shared by a `tool_use` and its `tool_result`), its `input`, `isError` on a failed result, and the engine's
event as `detail`:

| Surface                       | How it is asked for                                          | What arrives                                                                                                               |
| ----------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `POST /session/send`          | `"stream": true` in the body, or `Accept: text/event-stream` | Server-Sent Events `text`, `tool_use`, `tool_result`, then `result` or `error` (below)                                     |
| `clawo session-send --stream` | the flag                                                     | text on stdout as it arrives, tool activity and the executor on stderr ([cli.md](./cli.md#session-send))                   |
| MCP `session_send`            | a `progressToken` on the `tools/call`                        | one `notifications/progress` per event ([mcp.md](./mcp.md#progress-notifications))                                         |
| ACP prompt                    | always                                                       | `agent_message_chunk` per piece of text, `tool_call` / `tool_call_update` per tool call ([acp.md](./acp.md#session-modes)) |
| `/v1/chat/completions`        | `"stream": true`                                             | content deltas ([openai-compat.md](./openai-compat.md))                                                                    |

The streamed `POST /session/send` answers `200` with `Content-Type: text/event-stream` at once. Each event's
`data` is one JSON object: `text` is `{ text, source? }`, `tool_use` and `tool_result` are the tool activity above.
The last event is `result`, whose data is exactly the JSON the unstreamed call answers with (`{ ok, output,
sessionId, … }`, `ok: false` with `error` for a turn that failed), or `error` with `{ ok: false, error }` when the
send was refused or threw (the unstreamed call answers that with a 500). A `: keepalive` comment goes out after
25 seconds without an event. A client that disconnects does not stop the turn: it runs to its end and lands in the
session like any other, and `session_interrupt` is what stops it.

`session_interrupt` stops the turn the session is running, whoever started it. On Claude Code that includes a turn the
CLI starts on its own: a finished background task reporting back, a `/loop` tick, a scheduled wakeup. It answers
`interrupted: false` only when no turn runs.

What streams is the text as the engine writes it, so it can hold more than `output`: Claude Code and Codex return
the last message of the turn as `output` while the stream carries every message, and an orchestrated session
streams every planner turn, `<executor-task>` blocks included, while `output` is the final answer without them. An
engine writes each message's text with nothing between them; the stream starts a message that follows a tool call,
another message, or an earlier turn of the same send on a paragraph of its own when the text before it ends
mid-line. How finely text arrives is the engine's: Claude Code, Grok and `codex-app` send deltas, Codex (`codex`)
sends each message whole, and Antigravity sends its reply in one piece when the turn ends. Codex reports a command
when it starts and closes it when it completes.

### Engine commands

`listSessionCommands()` and `runSessionCommand()` (tool: `session_command`, CLI: `clawo session-command`) reach a session's engine commands: slash commands, skills, custom commands, and engine RPCs. A session says how its engine takes them:

- `commandStyle: 'text'` — a `/name args` message is a command. A command runs through the session's own command call when it has one, else as that message.
- `commandStyle: 'rpc'` — only through the session's command call (an app-server request, for example).
- neither — the engine takes no commands, and both calls fail with `running engine commands is not supported on <engine>`.

Each listed command says whether it starts an agent turn (`startsTurn`). One that does waits for the message in flight, like a send, and has a ledger row; an info command that does not runs at once. A command the engine lists as needing a person (`needsHuman`: a picker, an interview, a TUI screen) is refused, and so is a name the engine's full listing does not have: sent as `/name`, it would reach the model as a paid message (`sendMessage()` sends such text as a message). [multi-engine.md](./multi-engine.md) lists what each engine has. A command is found by its name or one of its aliases (Claude Code's `/review` is `/code-review`).

A command that starts agents of its own carries a default send timeout (`defaultTimeoutMs` in the listing), used when the caller gives no `timeout`, since a turn cut at its deadline ends every agent it started:

| Engine      | Command                       | Default timeout                     |
| ----------- | ----------------------------- | ----------------------------------- |
| Antigravity | `/boost`, `/run-workflow`     | 60 minutes                          |
| Antigravity | `/teamwork`, `/goal`          | 240 minutes                         |
| Antigravity | `/swarm`                      | 120 minutes                         |
| Antigravity | `/browser`                    | 30 minutes                          |
| Cursor      | `/best-of-n`                  | 60 minutes                          |
| Grok        | `/deep-research`              | 45 minutes, runs in the background  |
| Grok        | `/workflow`                   | 120 minutes, runs in the background |
| Grok        | `/goal`                       | 240 minutes                         |
| Claude Code | `/code-review` (`/review`)    | 30 minutes                          |
| Codex       | `review` (both Codex engines) | 30 minutes                          |

A default is at most 8 hours; a timeout the caller gives always wins, longer or shorter. It applies to `session_command run`, to a send's own `command`, to the messages of a `turnCommand` session, and to a message that starts with the command. A name the session's listing lacks is looked up in clawo's table for the engine, and an ACP agent of a preset that runs one of these engines (`grok`, `agy-acp`, `cursor`) takes that engine's.

A send's own command (`command` on `session_send`, `SendOptions.command`, `clawo session-send --command`) runs one message through a command, as a `turnCommand` runs every message. It is checked against the session's listing before anything runs: an unknown name, one that needs a person and an info command that starts no turn are refused, and so is a command with `plan`, on an orchestrated session, and with `disableSlashCommands`. On Codex and OpenCode, whose commands are calls of the engine's own (`commandStyle: 'rpc'`), it runs as `session_command` runs it, with the message as its arguments; `images`, `model` and `effort` are refused there. It does not carry over to a fallback engine a usage limit moves the session to. A command turn with a message of its own — a send's command, or a message that is itself a command — does not carry the messages waiting for the session ([Messages from other agents](#messages-from-other-agents)): they wait for its next turn.

### Turn command

`turnCommand` (a session field: `session_start`, `clawo session-start --turn-command`, and a `clawo config` key) is an engine command every message of the session goes through — `/boost` or `/teamwork` on Antigravity, `/best-of-n` on Cursor:

```typescript
await manager.startSession({ name: 'big-task', engine: 'agy', cwd: '/repo', turnCommand: '/boost' });
await manager.sendMessage('big-task', 'Port the parser to Rust'); // sent as "/boost Port the parser to Rust"
```

A message that is itself a command (it starts with `/`) is sent as it is. An engine may adapt the command to the message (`applyTurnCommand`); otherwise a text-command engine gets `/<command> <message>`. A session on an engine whose messages take no commands is refused at start, before anything spawns. It applies to the messages sent through the session manager (`session_send`, inbox deliveries, workflow agent nodes), not to the turns a goal runs. A send's own `command` or `mode` takes its place for that send. Set it per engine in the defaults file, not under `defaults`: a session on an engine without commands would refuse to start.

### Modes

A mode is one of the multi-agent features engines have — agy's `/boost`, `/teamwork` and `/swarm`, Claude Code's
workflows (`ultracode`), Codex's sub-agents (`teamwork` and `boost` at effort `ultra`) and its review, grok's
`/deep-research`, Cursor's `/best-of-n`, a goal loop — asked for
by its verb from a session on any engine:

| Verb (other names)                       | What it does                                                                                                                                 |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `boost`                                  | One agent does the task, others take turns to break and fix the work, and a coordinator checks the result                                    |
| `teamwork` (`team`)                      | A planner splits the task into items, implementers work on them in parallel, an integrator merges, a tester and an independent auditor check |
| `swarm`                                  | A coordinator adds workers, who work and talk on one board                                                                                   |
| `workflow` (`ultracode`, `run-workflow`) | A workflow: Claude Code's dynamic workflows, an engine's saved workflow by name, or a declarative clawo `WorkflowSpec`                       |
| `best-of-n` (`best-of`)                  | `n` agents do the task independently, and the best result is picked                                                                          |
| `deep-research` (`research`)             | Sub-questions researched in parallel, a cited report, and critics who check its claims                                                       |
| `review`                                 | A code review whose findings must survive refutation                                                                                         |
| `goal`                                   | The agent works until the objective is met or it is blocked                                                                                  |

```bash
clawo mode boost "Port the parser to Rust" --grok              # a grok session; agy runs its /boost
clawo session-send api "Review the change in src/auth" --mode review@clawo
```

```typescript
const r = await manager.sendMessage('api', 'Review the change in src/auth', { mode: 'review' });
r.mode; // { verb: 'review', route: { kind: 'native', engine: 'codex', rpc: 'review', reason }, members, costUsd, … }
```

A mode is asked for on one send (`session_send` `mode`, `clawo session-send --mode`, `clawo mode <verb> <task>`),
for every message of a session (`mode` on `session_start`, below), by a session's agent in the middle of its turn
([Delegation](#delegation)), and on a member of a fan-out, a council, a workflow node, a swarm or an executor's
task ([Members that run as a mode](#members-that-run-as-a-mode)). It is a verb, `"verb@route"` (`"boost@agy"`,
`"review@clawo"`), or the options `{ verb, route?, engines?, n?, rounds?, judges?, level?, workflow?, judge?,
contract?, worktree?, timeoutMinutes? }`; numbers out of bounds are clamped, a number written as a string (a mode
given as JSON) is read as one, and anything else is refused, as is `engines` that is not a list:

| Option           | Meaning                                                                                                                                                                                                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `route`          | `auto` (default), `native`, `clawo`, `"<engine>[:<model>]"` or `"acp:<preset>"` (below)                                                                                                                                                                                 |
| `engines`        | The engines clawo's agents run on (`"codex"`, `"claude:opus"`, `"acp:<preset>"`), the roles taking them in turn. Given, the route is clawo's                                                                                                                            |
| `n`              | best-of-n candidates and review reviewers (2-8, default 3); deep-research sub-questions (2-6, default 4); swarm workers at a time                                                                                                                                       |
| `rounds`         | boost improver rounds; teamwork, the times the auditor may send the work back (1-5, default 2)                                                                                                                                                                          |
| `judges`         | best-of-n judges, deep-research critics, review refuters per batch of findings (1-5, default 2)                                                                                                                                                                         |
| `level`          | review: `low`, `medium`, `high`, `xhigh` or `max` (Claude Code's `/code-review` runs `high` when none is given); `ultra`, which runs in a paid cloud, is refused                                                                                                        |
| `workflow`       | workflow: a saved workflow's name, run natively by an engine that keeps them, or a declarative `WorkflowSpec`, which runs on clawo's route                                                                                                                              |
| `judge`          | goal: judges on other engines decide when the goal is met; `true` picks one, a list names the engines ([workflow.md](./workflow.md#judges))                                                                                                                             |
| `contract`       | An acceptance contract the work is checked against ([verification.md](./verification.md)); its outcome is the result's `verdict`                                                                                                                                        |
| `worktree`       | A mode that writes lands its work on a branch of its own, `clawo/<runId>`, instead of the working tree                                                                                                                                                                  |
| `timeoutMinutes` | The mode's wall-clock budget in minutes (1-480). Default: the send's `timeout`, else per verb: boost 60, teamwork 240, swarm 120, workflow 60, best-of-n 60, deep-research 45, review 30, goal 240. No mode runs longer than 480 minutes, whatever the send's `timeout` |

**Routes.** A mode runs on one of three routes:

- `native` — the session's own engine has it. The session's turn runs through the engine's command (`/boost` on
  agy), its RPC (Codex's `review/start`), an effort (Codex's `teamwork` and `boost`: a turn at `ultra`, told to
  delegate to its sub-agents), or, for Claude Code's workflows, as a turn of a session started with `ultracode`; on
  a Claude Code session started without it, a child that has it runs the workflow.
- `source` — another engine has it natively, and a child session on that engine runs it: an agent in a grok
  session calls agy's `/boost`.
- `clawo` — clawo's own version, a workflow run whose agents may be on any engines
  ([workflow.md](./workflow.md#mode-templates)).

`auto` takes the first that applies:

1. `engines` given, a declarative `WorkflowSpec` as `workflow`, or `worktree` on a mode that writes in a session
   that may write: clawo's route.
2. The session's engine has the verb natively, measured live (`verified`), and, in a session that only reads,
   fit to run read-only: native.
3. The defaults file names a route for the verb (`modes.<verb>.route`, [Defaults](#defaults)): that one.
4. The verb's source engine — agy for `boost` and `teamwork`, Claude Code for `workflow`, grok's ACP route
   (`acp:grok`) for `deep-research` — has it verified; the session may delegate to it (`delegation.engines`);
   its quota is not used up; the tools the session denies can be held there; and, in a session that only reads,
   it runs read-only: a child on that engine.
5. Otherwise clawo's route, where clawo has a version of the verb.

In steps 2 and 4, a session with a spend cap over it (its own `maxBudgetUsd`, or that of a session it works for)
takes no entry whose agents' spend is seen only when it reports back (`spendAtEnd`: grok's ACP `/deep-research` and
`/workflow`), since the cap could not stop it mid-way; it takes clawo's version, which the cap holds as it spends. A
route the caller or the defaults file names still takes such an entry.

`auto` reads the quota of the one source engine it would call, waiting at most 10 seconds for it; a window scoped
to a model family (agy's `Claude and GPT models`) counts only when the child's model is of that family. A source the
defaults file names is taken whatever its quota. grok's `/deep-research` on `acp:grok` is verified, so `auto` calls
it for deep research from a session that may write, whose engine has no verified deep research of its own, and that
has no spend cap over it; elsewhere it runs on clawo's route. A `goal` runs clawo's goal loop unless the route
is `native`, which runs the engine's own (`nativeGoal`). A verb no route can take is refused: a workflow in a
session that only reads (Claude Code's workflows write), unless it is a declarative spec; a swarm in a session that
only reads. An explicit `native` takes an entry that is not verified (the reason says `not verified live`), and is
refused where the engine has none, or where its entry writes outside clawo's sandbox in a session that only reads;
a route naming the session's own engine without a model is its native route. `engine_capabilities` lists the
route `auto` takes for each verb on an engine or a live session, quota aside; for a live session as
its sends take it, its denied tools, a spend cap over it and its `ultracode` setting counted (a Claude Code session without `ultracode`
lists `workflow` as a `source` route on `claude`, the child that has it).

**What each engine runs natively.** Each wrapper declares its own (`ISession.nativeModes`); an entry not measured
end to end is `verified: false`, and only an explicit route takes it:

| Engine                      | Verb            | Runs as                                                      | Verified        | Read-only |
| --------------------------- | --------------- | ------------------------------------------------------------ | --------------- | --------- |
| `claude`                    | `workflow`      | the `ultracode` setting; the workflow runs in the background | yes, on 2.1.337 | no        |
| `claude`                    | `review`        | `/code-review <level>`                                       | yes, on 2.1.332 | yes       |
| `claude`                    | `deep-research` | `/deep-research`, a named workflow, in the background        | no              | no        |
| `claude`                    | `goal`          | `/goal`                                                      | no              | no        |
| `codex`, `codex-app`        | `teamwork`      | effort `ultra`: sub-agents of its own                        | yes, on 0.177.1 | yes       |
| `codex`, `codex-app`        | `boost`         | effort `ultra`: a sub-agent improves the work                | yes, on 0.177.1 | yes       |
| `codex`, `codex-app`        | `review`        | the app-server's `review/start`                              | yes, on 0.175.0 | yes       |
| `codex-app`                 | `goal`          | the thread's goal (`thread/goal/set`)                        | yes, on 0.177.1 | no        |
| `agy`                       | `boost`         | `/boost`                                                     | yes, on 1.5.19  | yes       |
| `agy`                       | `teamwork`      | `/teamwork`, which keeps state in agy's app data             | yes, on 1.5.19  | no        |
| `agy`                       | `swarm`         | `/swarm`                                                     | yes, on 1.5.25  | no        |
| `agy`                       | `workflow`      | `/run-workflow <name>`                                       | yes, on 1.5.25  | no        |
| `agy`                       | `goal`          | `/goal`                                                      | no              | no        |
| `grok`                      | `goal`          | `/goal`                                                      | yes, on 2.0.13  | no        |
| `acp:grok`                  | `deep-research` | `/deep-research <query>`, in the background                  | yes, on 2.0.13  | no        |
| `acp:grok`                  | `workflow`      | `/workflow <name>`, in the background                        | no              | no        |
| `acp:qoder`                 | `deep-research` | `/deep-research`, a workflow in the background               | yes, on 1.1.108 | no        |
| `acp:qoder`                 | `swarm`         | `/batch`, workers in worktrees, merged inside the turn       | yes, on 1.1.108 | no        |
| `acp:codebuddy`             | `review`        | `/code-review`, told to report only                          | yes, on 2.190.0 | no        |
| `acp:traecli`               | `review`        | `/review`, told to report only                               | yes, on 0.221.0 | no        |
| `cursor` (Cursor CLI build) | `best-of-n`     | `/best-of-n`, in worktrees under `~/.cursor`                 | no              | no        |
| `cursor` (Cursor CLI build) | `review`        | `/multi-model-review`                                        | no              | yes       |
| `cursor` (Cursor CLI build) | `goal`          | `/goal`                                                      | no              | no        |
| `opencode` (OpenCode 2)     | `review`        | `/review`                                                    | yes, on 2.4.5   | yes       |
| `opencode` (OpenCode 2)     | `goal`          | `/goal`                                                      | no              | no        |

Cursor's entries hold only while `cursor-agent` runs the Cursor CLI's own build; on the unified Grok CLI it has
none. On agy 1.5.25 print mode returns once every `/swarm` worker has finished, and once the workflow `/run-workflow`
starts in the background has ended. OpenCode 2's `/review` was measured in a session that may write and in one that
only reads, where it runs under clawo's read-only agent (no shell: it reads the files). grok's ACP `/deep-research`
was measured end to end on 2.0.13 — the launch, the report, the file the report is in and grok's record of its spend;
it and `/workflow` are marked `spendAtEnd`, their workers' spend seen only when the run reports back, so `auto` takes
neither for a session with a spend cap over it. Qoder's `/deep-research` launches a workflow whose end its stream does
not mark; clawo reads the `output.json` the run writes into its transcript directory (under `.qoder/` in the project)
and gives the report rendered from its result. Qoder reports no spend over ACP, so that entry is `spendAtEnd` too.
Qoder's `/batch` splits a change among workers in git worktrees of their own and merges their branches; clawo tells it
to finish its workers inside the turn, which it did on every run measured. CodeBuddy's `/code-review` applied the fix
it found when given no instruction, so clawo tells it to report only. Claude Code's `/deep-research` stays unverified: its launch, and a stop
at the CLI's own spend cap, were measured on 2.1.337, a full run was not. An ephemeral Codex session or `codex-app`
thread (`noSessionPersistence`) has no native mode (nor `codex-app` its goal): the reviewer and the sub-agents write
no rollout to bill. Codex's `teamwork` and `boost` run the turn at effort `ultra` with an instruction to delegate to
its sub-agents and wait for them; their spend is a member of its own, and sub-agents a turn left running are stopped
and said in the result ([multi-engine.md](./multi-engine.md#modes-on-each-engine)). OpenCode 1, custom engines, A2A agents and the other ACP agents have none. How each engine runs them is in
[multi-engine.md](./multi-engine.md#modes-on-each-engine).

**How each route runs.**

- **native**: the session's own turn, through the entry's command as a send's `command` runs one, or an RPC on
  Codex. The send waits for the background work the turn leaves running ([Background work](#background-work)).
  Work still running when the mode's time is up or the turn is interrupted is stopped by restarting the engine on
  the same conversation (a session that keeps no transcript, `noSessionPersistence`, is stopped instead), and the
  result's `error` says how many pieces were stopped. Background work the session's earlier turns left running is
  not the mode's: a native mode that runs in the background (Claude Code's workflow or `/deep-research`, grok's runs
  on `acp:grok`) on a session with background work of its own runs in a child on the session's engine and model, a
  `source` route whose reason says why; and a mode whose turn never reached the engine stops nothing.
- **source**: a child named `<session>-<verb>-<n>`, in the session's directory and `addDir`, held to reading when
  the session reads and to the session's limits otherwise (below), on the session's `fallbackEngines`, working for
  the session (its spend in the session's tree and under its caps), waiting for its background work, kept out of
  clawo's registry (its engine keeps the conversation its spend is read from), and stopped when the send returns. A
  child on the session's own engine (Claude Code's workflow on a session without `ultracode`, a mode beside the
  session's own background work) keeps the session's model and effort. The send holds the session's send chain
  meanwhile. An interrupt or a stop of the session reaches the child; one that comes while it starts means it gets
  no task.
- **clawo**: clawo's template for the verb (`boost`, `teamwork`, `best-of-n`, `deep-research`, `review`), one swarm node
  for `swarm` (its coordinator on the first engine adds up to `n` workers at a time, unattended), the goal workflow for
  `goal`, or the declarative spec given as `workflow`, started as a workflow run whose parent is the session
  (`parentSession`) and waited for within the mode's time, after which it is cancelled. Its agents take `engines`, else
  the defaults file's `modes.<verb>.engines`, else the session's own engine, model and effort (a custom engine
  session's: the configured default engine, or the first engine of `delegation.engines` when that one is not allowed;
  refused when no engine there can run them). Engines named, from the defaults file or as a goal's judges, are held to
  the session's `delegation.engines`. A goal's `judge: true` picks a judge on another engine than the goal's among those
  the session may hand work to, Codex, then Claude Code, then agy first, and, when the session denies tools, only one
  that can be held to them (Claude Code, Grok); the goal is refused before it runs when none fits, and so is a judge
  named on an engine that cannot hold the denied tools. A `swarm` mode's coordinator carries the session's allowed and
  denied tools, and in a session that denies tools its workers run only on Claude Code or Grok, the swarm refused when
  none of the engines it may use is one. A declarative spec's own `cwd` (a subdirectory) is kept. An interrupt or a stop
  of the session cancels the run, also one that comes while it starts. The run counts in the session's tree while it
  runs and after: its spend, and its being busy. A template's role that only reads (a planner, checker, judge, critic,
  auditor, refuter or reporter, and every agent of a mode that only reads) runs on an engine that can be held to
  reading in the session's directory. grok and Cursor hold a read-only agent in grok's OS sandbox (Cursor once
  `cursor-agent` runs the unified Grok CLI), which cannot hold a project under the temp directory and runs only on
  macOS and Linux; there such a role moves to the next of the mode's engines that can read in that directory, and a
  mode that only reads takes only those engines, where any can. With none, the role stays on its engine, whose start
  is refused with the reason.

A send as a mode is refused with `plan` and with `command` (a mode runs its own command where it has one), and on
a session with `executor`, `swarm` or `jsonSchema`. A per-send `model` reaches the native route and a child on the
session's own engine (name another source's model in the route: `"agy:gemini-4-neon-high"`), and `images` do not
reach clawo's route, whose agents get the task as text.

**Read-only sessions.** In a session that only reads (`sandboxMode: 'read-only'`, or `permissionMode: 'plan'`)
a native entry must run read-only, a source child is held to reading, and every agent of clawo's route only reads
(`plan`, sandbox `read-only`), with nothing in a worktree: best-of-n compares answers instead of branches, and
`swarm` is refused. `review` and `deep-research` only read in every session.

**`worktree`.** On a mode that writes, in a session that may write, `worktree: true` takes clawo's route, which
works in a git worktree of the repository's HEAD and commits what it leaves to a local branch `clawo/<runId>`
(nothing is pushed); the result names the `branch` and its `changedFiles`. Asked of a native or source route, it
is refused, since those work in the session's directory. `review`, `deep-research` and a session that only reads
ignore it.

A session started with `worktree` (its engine works in a worktree it made for itself) takes only a native route, and
no `contract`: a child, a run, a goal and a contract's checks work in the session's directory, not in that worktree.
Any other route is refused.

**How the agents are held to the session.** No agent a mode starts goes further than the session may itself. The
same rule holds every agent a session's work starts: a mode's child or run, a delegate, a goal's agent and its
judges, a swarm's coordinator and through it its workers, a verifier's fixer, and every agent of a run started for
the session (`RunRecord.permissionLimits`, [workflow.md](./workflow.md#runs-started-for-a-session)):

- A session that only reads: every agent only reads.
- A session that does not bypass permissions, or whose commands run sandboxed to its workspace: no agent bypasses
  them. An agent runs under the session's permission mode at most (accepting edits at most where the session is
  sandboxed), with its commands in a `workspace-write` sandbox on an engine that has one (Codex, Grok, Cursor, and
  Claude Code in its own `sandbox` setting; an A2A agent, which works on a machine of its own, gets none). On
  Antigravity, which has no OS sandbox, accepting edits is as far as it goes: it edits only in its workspace and runs
  no command it would be asked about. A writer on OpenCode or a custom engine, which can be
  held neither by a permission mode nor by an OS sandbox, only reads. An agent that asks for `plan` counts as one
  that reads only where its engine has a plan mode: on Codex and OpenCode, which have none, it is held as a writer.
- A session that bypasses permissions unsandboxed (`bypassPermissions`, `dangerouslySkipPermissions`, or Codex
  with `danger-full-access`): agents run as they ask, bypassing permissions where they ask for nothing. A Codex
  session with no `sandboxMode` runs `workspace-write`, so it counts as sandboxed.
- Tool lists: the session's denied tools go to every agent on Claude Code and Grok, a read-only session's included,
  its allowed tools to the agents there that write. A session that denies tools refuses an agent on any other
  engine, which would run with those tools all the same, and one whose `fallbackEngines` names such an engine; and
  `auto` calls no such engine.
- A `launcher` on the session: every agent runs under it too, on whatever engine, a swarm's workers and an
  executor included, and a contract an agent wrote runs no check on the host. `restricted` and `tools` shape the
  session they are set on and are not passed on; deny a tool with `disallowedTools` to hold the agents as well.
- The defaults file: an agent started for another session's work takes none of its `permissionMode`,
  `acpMode`, `sandboxMode`, `allowedTools`, `addDir` or `instructionDirs` (its instruction directories are its parent's), so a
  default cannot take it further than the session it works for.
- Failover: an agent that writes and moves engine at a usage limit is held on the engine it moves to as it was held
  (a writer moving to OpenCode only reads there).

**Budget.** A clawo run's cap is the least of the spec's own and what is left under the spend caps over the
session; with nothing left, the mode is refused before a run starts. `maxBudgetUsd: 0` is no cap. A child's and a
run's spend count in the session's tree as they spend ([observability.md](./observability.md#spend-caps)). A
source route's child starts with what is left under the caps over the session as its own `maxBudgetUsd`, so an
engine that enforces a cap of its own stops there too, on spend clawo cannot read while it runs: Claude Code counts a
workflow's agents against `--max-budget-usd`. A session under a cap does not take, by `auto`, a native mode whose
agents' spend is seen only at its end (above).

**Contracts.** A mode's `contract` is checked by clawo after the work, on every route. On the native and source
routes its checks get the environment clawo's route would give them: minimal when the agent that did the work (the
session, or its child) ran sandboxed or does not bypass permissions, unless the contract's `checkEnv` says otherwise
([verification.md](./verification.md#the-checks-environment)). They also run the protected-tests check, as a run's
do: the tests are recorded before the mode's send and compared when the contract is checked, so work that changed or
deleted the tests or test configuration its contract runs, or a `protectPaths` entry, is refuted
([verification.md](./verification.md#protected-tests)). A mode that writes, in a session that may write, tells its
agents what the contract checks, each check listed, and, unless the contract sets `protectTests: false`, that the
tests and test and check configuration that exist when it starts, and the contract's `protectPaths`, may not be
changed or deleted (a new test file of their own is fine). On clawo's route every agent's task carries it; on the
native and source routes the message sent to the engine does.

**In a workflow an agent wrote.** A session working for a run whose workflow an agent wrote (`authoredBy: 'agent'`) runs
its modes as that agent's: the verb is held to the `delegation.modes` of the session the workflow came from, the engines
to its `delegation.engines`, a contract's checks that run on the host are refused unless that session runs commands
unsandboxed with permissions bypassed, a passing contract counts as `self-assessed`, and a run the mode starts is held
to that session's directory, permissions and budget ([workflow.md](./workflow.md#workflows-an-agent-writes)).

**A session's mode.** `mode` on `session_start` (`clawo session-start --mode`) runs every message of the session as
that mode, except a `plan` send, a send with its own `command`, a message that is itself a command, and a turn
started for the messages waiting for the session, which run as they are; a send's own `mode` takes its place. It is
read at start (a mode that cannot be read fails the start), refused with `executor`, `swarm` or `jsonSchema`, kept
on a failover, and never taken from the defaults file, so the children a mode starts do not run as a mode again.

**Results.** A send run as a mode carries `mode` (`ModeResult`):

```
{ verb, route: { kind, engine, command?, setting?, rpc?, template?, reason, session?, runId? },
  verdict?, verdictReason?, text, textPath?, structured?, branch?, changedFiles?, images?, videos?,
  members: [{ name, engine, model?, role?, tokensIn, tokensOut, costUsd }], costUsd, durationMs, status, error? }
```

- `output` is the mode's text, at most 20,000 characters; past that the whole text is written to
  `~/.claw-orchestrator/runs/modes/`, readable by its owner only, and named in `textPath`. A goal's text is its
  agent's last message. A mode on clawo's route that stopped before its final answer (at its cap, at its time, on an
  interrupt) returns the work it has: the output of the newest of the template's steps that holds it — deep
  research's `draft`, boost's last improver or its `implement`, teamwork's `integrate`, review's `review`, best-of-n's
  `candidates` — its text starting
  `[partial: the run stopped before its final answer; this is the output of its '<step>' step]`.
- `status` is `done`, `failed`, `budgetLimited` or `timedOut`. A mode that ran and failed returns with `error` and
  `mode`; one refused before anything ran (a command the engine lacks, a cap already reached) fails the send.
- `verdict`: `verified`, a contract the caller declared passed; `refuted`, its checks failed, best-of-n found no
  candidate that passed, or — with no contract — the template's own final judge (boost's coordinator, teamwork's
  auditor or tester) rejected the work, which also makes `status` `failed`; `self-assessed`, it passed only checks
  or a judgement of the agents' own (a contract an agent wrote, a template's judge with no contract);
  `unconfirmed`, the checks passed but the pass cannot stand as verified; `not-run`, a contract was declared and
  its checks did not run. `verdictReason` says why where that needs saying.
- `members` lists each agent with its spend: the session or child that ran a native or source route (on agy, the
  agents its turn started as a member of their own), each agent of a clawo run from the run ledger. `costUsd` is
  the mode's total; on a native route it is the larger of what its turns reported and what the session spent while
  the mode ran — the second holds the background work the turn left and spend the engine reported with no turn
  (Claude Code's running total when its own cap stopped a workflow) — and the send's `usage` is the same.
- A mode answered off the session — by a child or a run — goes into the session's conversation record as a turn
  of its own, so a handoff carries it.

### Background work

Some turns launch work that runs on after the turn ends: a Claude Code workflow (`ultracode`) or sub-agent started
in the background — a Workflow or Agent call of the main conversation whose result is `async_launched`; background
shells and monitors are not counted — and a `/deep-research` or `/workflow` run on grok's ACP route (`acp:grok`),
counted once grok's reply says it started. A piece of work is pending until the turn the engine starts to report it
has ended (`ISession.pendingBackground`).

While work is pending:

- the session is busy, and is not idled out;
- its workspace stays held until the work has reported back ([Workspace turns](#workspace-turns));
- each turn that reports it has its full text written to
  `~/.claw-orchestrator/runs/engine-turns/<session>/<time>.md`, readable by its owner only (`CLAWO_RUNS_DIR` moves
  it), named as `textPath` on its entry in `coding_session_status` `engineTurns`.

On `acp:grok` a run is matched by grok's run id, so another run's report releases nothing, and counts for the
timeout of the command that launched it (`/deep-research` 45 minutes, `/workflow` 120), and at least until a minute
past the timeout of the send that launched it: one that never reports, such as a run stopped with `/workflow stop`,
then stops counting, with a log line. The turn that reports a run has the run's whole report as its text: on 2.0.13
grok opens that turn with a notice of the finished run naming the file the report is in, and the report is read from
that file (else from the notice) rather than taken from the agent's reply, which only points at it. When a run
reports back, the session reads grok's own record of the session (`grok usage <session id>`, for at most 20 seconds,
before the reporting turn is delivered) and adds to its spend what that record counts beyond what grok's stream
reported: on 2.0.13 a run's workers report nothing on the stream, so their spend reaches the session, and a spend
cap, only then. On Claude Code a task that ended counts until the turn that reports it has ended, or for a minute
when the CLI starts no turn for it (a task that was killed); when the CLI stops a workflow's agents at its own spend
cap (`--max-budget-usd`, the session's `maxBudgetUsd`, which counts them), it says so with its running total, which
the session takes as its spend, and the stopped work stops counting at once. An engine turn that reports no
background work, such as a `/loop` tick or a scheduled wakeup, does not count as activity: an unattended loop is
reaped at `sessionTtlMinutes`.

`awaitBackground` (a session field, and per send; default false) makes a send wait for that work. It returns the launch
reply followed by the full text of the turns that report the work, with their spend in `usage`. The wait counts toward
the send's timeout — the caller's, else the command's own (grok `/deep-research` 45 minutes, `/workflow` 120) — and
holds the session's send chain. At the timeout, an interrupt or a stop it returns what there is with `error` set, naming
what was still running and, after a timeout or an interrupt, the directory the rest is written to. Work that stopped
counting without reporting back (a grok run past its time) is not taken for work that is done: the send returns with
`error` saying it may still be running, and where the text of a turn that reports it is written. A spend cap over the
session measures the work while it waits ([observability.md](./observability.md#spend-caps)), and a wait that ends with
the session over its cap (the work stopped by Claude Code's own cap, say) returns with `budgetLimited: true` and the
cap's message. The sessions clawo starts to work for another wait this way always: delegated agents, a mode's children,
fan-out agents and the synthesis session, and council seats.

### MCP servers

`mcpServers` (a session field: `session_start`, `clawo session-start --mcp-servers <json|@file|->`, and a `clawo config` key) gives a session MCP servers by name, on whichever engine it runs — a process the engine starts (`command`, `args`, `env`) or a URL it connects to (`url`, `headers`, `transport` `http` or `sse`):

```bash
cat > servers.json <<'EOF'
{"docs": {"url": "https://mcp.example.com/mcp", "headers": {"Authorization": "Bearer …"}},
 "db":   {"command": "node", "args": ["db-server.js"], "env": {"DB_URL": "postgres://…"}}}
EOF
clawo session-start probe --codex -d ./repo --mcp-servers @servers.json
```

`@servers.json` reads the file and `-` reads stdin, so the credentials in `env` and `headers` are not in the command's arguments, which every user of the machine can read.

Each engine gets them for this session only, beside the MCP servers of the user's own configuration and never written into it: a `--mcp-config` file of the session's own on Claude Code, `-c mcp_servers.*` on Codex, a plugin directory of the session's own on Cursor, `OPENCODE_CONFIG_CONTENT` on OpenCode, `session/new` on an ACP agent ([multi-engine.md](./multi-engine.md) has each). Their tools are approved for the session, since nobody can answer a prompt; on a read-only session Claude Code and Codex run only the tools a server marks read-only, Cursor and OpenCode 2 refuse them all, and a read-only OpenCode 1 session, whose read-only agent would not hold them to read-only, refuses to start with them. An orchestrated session's Claude Code planner under `dontAsk` (how it is held to reading) gets none of their tools approved, so it runs none that `allowedTools` does not name: under `dontAsk` an approved tool runs whether it writes or not. The servers are checked at start (a name each engine takes, exactly one of `command` and `url`, no unknown field), and an engine that cannot take them per session fails the start rather than running without them: agy, grok, custom engines and A2A agents, an SSE server on Codex or OpenCode, and on an ACP agent a transport it does not take. The `agy-acp` and `grok` ACP presets take them where the print engines cannot. Codex and OpenCode 1 lay a session's server over a server of the same name in their own configuration, keeping the fields the session's does not set (its credentials, `enabled`, a tool filter), so a name their configuration already has fails the start too; give the session's server another name. An orchestrated session's executor and the session a handoff starts get the same servers; a side question's throwaway session gets none. In the defaults file, set them per engine (`engines.<engine>.mcpServers`) rather than under `defaults`, or a session on an engine that cannot take them refuses to start. Values in `env` and `headers` are never on a command line: they reach the engine in a file readable by its owner only (Claude Code, Cursor, and on Codex a stdio server's `env`, read by the launcher Codex starts the server through), in its environment (a remote server's headers on Codex, OpenCode) or over its stdin (ACP). The files are removed when the session stops, or when the clawo process exits, and on Claude Code and codex-app also when the engine process ends or the session fails to start; the session registry does not keep the values.

### Orchestrated sessions

`executor` (a session field: `session_start`, `clawo session-start --executor`, and a `clawo config` key) splits a session in two. The session's own model talks with you and plans; an executor — a session of its own, on any engine, named `<name>-executor` — does the work in the same directory. Pair the model that explains and designs well with the one that writes and debugs well, on any two engines:

```bash
clawo session-start web --agy -m gemini-4-neon-high --executor codex       # Gemini plans and talks, Codex works
clawo session-start api --claude -m sonnet --executor codex:gpt-5.5        # Claude Code plans, Codex on GPT-5.5 works
clawo session-send web "Add a dark mode toggle to the settings page, with tests"
```

```typescript
await manager.startSession({
  name: 'web',
  engine: 'agy',
  model: 'gemini-4-neon-high',
  cwd: '/repo',
  executor: { engine: 'codex', effort: 'high' },
});
const r = await manager.sendMessage('web', 'Add a dark mode toggle to the settings page, with tests');
r.output; // the planner's answer
r.orchestration; // { executor: 'web-executor', rounds: 1, tasks: [{ task, ok, output, error? }] }
```

Each message goes like this:

1. The planner gets the message with a short brief ahead of it, and answers, or hands out work in `<executor-task>…</executor-task>` blocks. A task is a complete instruction: the executor sees its tasks, not the conversation.
2. Each task runs on the executor, one after another. The executor keeps its own conversation across messages.
3. Their replies go back to the planner in `<executor-report>` blocks. The planner checks the work (it reads the files) and hands out more, or answers you. After `maxRounds` rounds of tasks (default 3, at most 10) it is told to answer with what was done and what is left.

`executor` is `"engine"`, `"engine:model"`, `"acp:<preset>"`, `"a2a:<preset|url>"`, `"custom:<preset>"`, or an object: `engine`, `model`, `effort`, `permissionMode`, `sandboxMode`, `turnCommand` (agy `/boost` on every task, for example), `acpAgent`, `a2aAgent`, `customEngine`, `maxRounds`, `fallbackEngines` (the engines the executor moves to on a usage limit, as a session's `fallbackEngines`), `engines` (below). The executor runs with the session's directory and `addDir`, and that engine's defaults from the defaults file for anything the spec leaves out.

A task block may say how the task runs: `<executor-task engine="codex" mode="boost" command="/name">…</executor-task>`, each attribute optional. `mode` runs the task as a mode ([Modes](#modes)), `command` through an engine command; not both. `executor.engines` (`["codex", "claude:opus"]`) lists more engines tasks may run on: a task that names none takes them in turn, and one may name one of them. A task on an engine other than the executor's own runs on an executor beside it, `<name>-executor-<engine>`, with the same permissions and sandbox; the executor's `turnCommand` applies only on its own engine. A task naming an engine that is neither the executor's nor in `engines` comes back to the planner as a failed task, and each report names the engine it ran on (`<executor-report engine="…">`). A mode a task asks for runs only on the engines the executor may use: its own, with the model or preset it pins, and `executor.engines`. A task through `/ultrareview` or `/ultraplan`, or a review at level `ultra` or with `--comment` or `--post`, comes back failed: those run in a paid cloud or post outside this machine, and the planner is an agent.

The planner reads but does not change the workspace: it runs read-only (`sandboxMode: 'read-only'`); on Claude Code under `permissionMode: 'dontAsk'`, since Claude Code's read-only mode is plan mode, which presents a plan for approval instead of handing it on; on an ACP agent, and on a custom engine that maps `plan` to a flag of its CLI, under `permissionMode: 'plan'`. An A2A agent, a custom engine with no such flag and the legacy gemini engine cannot be held to reading: there the brief alone tells the planner not to change the workspace. A Claude Code planner under `dontAsk` gets no tool of the session's MCP servers approved, so it runs none that `allowedTools` does not name ([MCP servers](#mcp-servers)); clawo's delegation tools stay approved, since the agents a planner delegates to are read-only. A `sandboxMode` or `permissionMode` given for the session, or in the defaults file, is kept. A question that needs no work is answered by the planner alone.

`executor` is refused together with `jsonSchema` (the planner hands out work in its reply's text) and with `worktree` (the executor works in the session's directory, not in a worktree the planner's engine makes for itself). An executor takes its settings from its planner and its spec only: `executor` and `delegation` in the defaults file do not apply to it. The tools the session denies (`disallowedTools`) are denied to the planner only, as its read-only mode is: denying it `Edit` and `Write` leaves the executor able to work. An executor on an engine that takes tool lists (`claude`, `grok`) is denied the tools that engine's defaults in the defaults file deny.

What else holds:

- Every turn has its own run-ledger row, on the session that ran it; `usage` on the send covers them all. `maxBudgetUsd` on the session caps what the planner and the executor spend together, the spend of an executor that was stopped or idled out included.
- `session_interrupt` stops the step that runs — the executor's task or the planner's turn — and the send ends with `error: 'interrupted'`.
- The send holds the workspace for all its rounds when its planner or its executor can write; the executor's tasks run under that hold ([Workspace turns](#workspace-turns)).
- Orchestrated sends on one session run one at a time. Inbox deliveries are orchestrated like a send; a send with `plan: true` goes to the planner alone, with no brief.
- The conversation record (what `session_handoff` carries) keeps your message and the final answer, not the protocol.
- The executor starts with the session and stops with it, as does every executor beside it on another engine; an interrupt reaches the one at work. Stopped on its own, or idled out, it starts again for the next task, resuming its conversation; an interrupt while it starts again ends the send before the task. Resuming the session by name brings its `executor` back. A planner is not idled out while its send is between steps or its executor works.
- `coding_session_status` shows `executor` (its session, engine, model and spend) on the session and `executorOf` on the executor; `clawo session-send` prints the tasks it ran on stderr.

Antigravity's own Orchestrator models plan and execute inside agy; `orchestratorRoles` picks their two models (see [multi-engine.md](./multi-engine.md#google-antigravity-engine-agy)). That stays within the models agy serves; `executor` pairs any two engines.

### Delegation

`delegation` (a session field: `session_start`, `clawo session-start --delegation`, and a `clawo config` key) lets the session's agent hand work to other agents itself, in the middle of a turn: a task on another engine (or the same one), a task through one of an engine's own commands (`/boost` on agy), or a mode ([Modes](#modes)). The agent reaches clawo by the channels its engine has (`engine_capabilities` `delegationChannels`):

| Channel  | How the agent delegates                                                                                                                               | Sessions that have it                                                                                                                                                        |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp`    | Five tools on an MCP server clawo adds to the session (`clawo-delegate`, beside its own `mcpServers`)                                                 | An engine that takes MCP servers per session: Claude Code, both Codex engines, Cursor and OpenCode when they write, ACP agents (the agy and grok presets among them)         |
| `shell`  | `clawo delegate` from its shell, with the session's endpoint and token in its engine process's environment (`CLAWO_MEMBER_URL`, `CLAWO_MEMBER_TOKEN`) | A session that writes, on an engine that runs on this machine (not an A2A agent); on Codex only with `sandboxMode: 'danger-full-access'`, since its sandbox cuts the network |
| `blocks` | Reply blocks clawo runs between the session's turns                                                                                                   | A session with no `mcp` channel: agy and grok in print mode, custom engines, A2A agents, a read-only Cursor or OpenCode session, whose read-only mode runs no MCP tool       |

An agent with no `mcp` channel is told in its system prompt how to delegate by its other channels, which modes it may run and which engines it may use.

| Tool            | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `delegate`      | Start an agent and give it a task: on an `engine` (`"codex"`, `"codex:gpt-5.5"`, `"claude:opus"`, `"acp:<preset>"`), through a `command`, or as a `mode` (the engine may then be left out). Answers with its result, or `running` after `waitSeconds` (default 45, at most 55). `timeoutMinutes` bounds the task (default: the command's or the mode's own). Given a `name` the session already has an agent under, the task goes to that agent |
| `delegate_wait` | Wait for the result of an agent or run still on its task                                                                                                                                                                                                                                                                                                                                                                                        |
| `delegate_send` | Give an agent its next task, in the same conversation, optionally through a `command`. A run takes no further task                                                                                                                                                                                                                                                                                                                              |
| `delegate_list` | The session's agents and runs: engine and model, or mode; state (`idle`, `running`, `done`, `failed`, `budgetLimited`) and spend                                                                                                                                                                                                                                                                                                                |
| `delegate_stop` | Stop an agent and its conversation, or cancel a run                                                                                                                                                                                                                                                                                                                                                                                             |

`clawo delegate` does the same from the agent's shell: `clawo delegate [<engine>] "task" [--mode <verb>] [--command /name] [--name <name>] [--wait <seconds>] [--timeout-minutes <n>]`, then `clawo delegate wait|send|list|stop <name>` ([cli.md](./cli.md#clawo-delegate)). The reply blocks, each at the start of a line and outside code:

```
<delegate name="reviewer" engine="codex" mode="review" command="/name" timeout-minutes="30">the task</delegate>
<delegate-send name="reviewer" command="/name">the next task</delegate-send>
<delegate-wait name="reviewer"/>
<delegate-stop name="reviewer"/>
```

Every attribute is optional, but a `<delegate>` names an engine or a mode. clawo runs a turn's blocks when the turn ends, in order — each `<delegate>` starts its agent, each `<delegate-send>` waits for that agent's last task to end, each `<delegate-stop>` stops it — then waits for every task they started or reached, and starts the session's next turn with one `<delegate-report name="…" status="…" cost-usd="…" reply-path="…">` for each, the reply fenced and cut at 20,000 characters. `status` is `done`, `failed`, `budgetLimited` or `stopped`, or `refused` for a block clawo did not run, with why. One message takes at most 5 rounds of blocks (an orchestrated session's `maxRounds`); the last report tells the session to answer. The user is shown the reply without its blocks; `session_interrupt` stops the round. A send through a command, or as a mode on the session's native route, is a turn of the session's own agent, so the blocks in its reply run too; blocks a mode's child or run writes are not the session's, and are not run.

```bash
clawo session-start lead --claude -m sonnet --delegation
clawo session-send lead "Have Codex review src/auth.ts and agy write the missing tests, then merge their findings"

clawo session-start lead2 --codex --delegation '{"engines":["claude","agy"],"maxChildren":2,"modes":["boost","review"]}'
clawo session-start lead3 --agy --delegation true        # agy delegates by `clawo delegate` and reply blocks
```

```typescript
await manager.startSession({ name: 'lead', engine: 'claude', model: 'sonnet', cwd: '/repo', delegation: true });
```

Unlike an orchestrated session, where clawo runs the protocol between a planner and one executor, a delegating agent decides itself whether to delegate, to which engines and how many, and when to wait. Each agent it starts is a session of its own:

- It is named `<name>-d<n>`, or `<name>-<the name the agent gave it>`, and works in the session's directory and `addDir`, on the session's `fallbackEngines`, held to how far the session may go ([Modes](#modes), how the agents are held): a read-only session's agents are read-only and carry its denied tools on Claude Code and Grok (a session that denies tools refuses an agent on any other engine, read-only or not), and the tools tell its engine they change nothing, so an engine that runs only read-only MCP tools in a read-only session runs them. (On Claude Code a read-only session is in plan mode, and the model judges whether delegating is allowed there: Sonnet delegates; Haiku was measured to decline.)
- It keeps its conversation between tasks, does not see the session's, and stops with the session — when the session is stopped, and when it is idled out (a session is not idled out while one of its agents works). It is kept out of clawo's registry, while its engine keeps the conversation (a Claude Code transcript, a Codex rollout or thread) that its live spend, sub-agents and reviewers are read from; it takes its settings from the session only (`executor` and `delegation` in the defaults file and the registry do not apply to it), and waits for the background work its turns leave running ([Background work](#background-work)). One on the session's own engine keeps the session's model and effort.
- An agent can delegate too, by the channels its engine has, under the root session's limits, up to `maxDepth` levels (default 2, at most 5); the last level works on its own.
- Agents still starting, runs still running, a mode call whose route is still being decided, and a workflow the agent started through the endpoint (below) count against `maxChildren`, as `delegate` calls can run at once. An agent whose session was stopped or interrupted while it started is stopped and gets no task. The time an agent takes to start comes off the call's `waitSeconds`, so the call is answered within what its engine waits for a tool.
- The session's `maxBudgetUsd` covers what it and every agent and run under it spend, as they spend it, the stopped ones included; a turn anywhere in the tree that would start over the cap is refused. A task refused or stopped at the cap ends `budgetLimited`; a `delegate` call that would start a new agent there is refused. An agent starts with what is left under the caps over the session as its own `maxBudgetUsd`, so an engine that enforces a cap of its own stops there too, on spend clawo cannot read while it runs (Claude Code counts a workflow's agents against `--max-budget-usd`); the tree's caps hold it as well, from what clawo reads.
- Its turns have their own run-ledger rows, with `delegatedBy` set to the session that delegated them. `coding_session_status` lists the session's `delegates` and shows `delegatedBy` on each agent.
- `session_interrupt` on the session interrupts the tasks its agents are running and cancels its runs; `session_stop` stops them.
- What a stopped or idled-out agent spent stays on the session, for its cap.
- A writing agent takes its turn in the session's workspace while the session's turn holds it, as an executor does ([Workspace turns](#workspace-turns)); two agents of the session that both write take turns.

**Modes.** A `delegate` call with `mode` decides the route for the engine it names, as a session on that engine would, else for the session's own; an engine named without a native entry for the mode runs clawo's version on that engine, unless the call gives a route. A native or source route runs on a child session on the engine that has the mode. clawo's route, and every goal, runs as a workflow run whose parent is the session, kept as one of its agents under the name the call gave or `d<n>`; the session's turn goes on while it runs. `delegate` with `engine: 'claude'` (or `claude:<model>`) and the `workflow` mode runs Claude Code's workflow natively on that target, in a child started with `ultracode`. A name that a run of the session holds while it runs is refused for a new agent; once that run has ended, a new agent takes the name. `delegation.modes` limits the verbs (every one when absent, none with `[]`), and the engines a mode names or the defaults file gives it are held to `delegation.engines`. `delegation.contract` is an acceptance contract each mode job is checked against (its `verdict`). A contract the agent writes into its mode counts only as self-assessed, may hold checks that run commands on the host only when the session runs commands unsandboxed with permissions bypassed, and gives way to `delegation.contract`; a workflow it writes as `workflow` is held to the session as every workflow an agent writes is ([workflow.md](./workflow.md#workflows-an-agent-writes)).

**What a call answers.** `{ ok, agent, session | runId, engine?, model?, mode?, status, runningSeconds?, liveCostUsd?, reply, replyPath?, structured?, images?, videos?, branch?, changedFiles?, error?, costUsd, durationMs }`. While the task runs, `status` is `running`, with `runningSeconds` and the spend so far as `liveCostUsd`. Once it has ended, `status` is `done`, `failed` or `budgetLimited`; `reply` is cut at 20,000 characters, the whole of it in `replyPath` (`~/.claw-orchestrator/runs/delegates/<session>/`, readable by its owner only, or a mode's own `textPath`); `changedFiles` are the files the task changed in the working tree, or on its branch for a mode with `worktree`; `mode` is the `ModeResult` of a task that ran as a mode (the verb, while a run is on its task).

**Notices.** A job that ends while no call waits for it sends the session a notice on the standing forum:
`[notice from clawo] delegate reviewer (review) done ok $0.4210 — delegate_wait reviewer`. With `notify` (default true) the notice starts a turn of the session when it is idle, within the wake rules' limit on two members waking each other ([inbox.md](./inbox.md#wake-rules)); with `notify: false` it waits for the session's next turn. A job stopped or interrupted from the session's side sends none.

**Commands.** A command a call or block asks for, or a task that is itself one (`/teamwork …`), counts as the mode it runs for `delegation.modes`: a verb or one of its names (`/boost`, `/teamwork`, `/swarm`, `/run-workflow`, `/goal`), or the command an engine's native mode runs (`/code-review`, `/multi-model-review`, `/best-of-n`). Whatever the session allows, `/ultrareview` and `/ultraplan` are never run for an agent, nor is a review at level `ultra` (`--level=ultra` included) or one with `--comment` or `--post`: they run in a paid cloud or post outside this machine. The same refusals hold an executor's tasks and a swarm's workers.

`delegation` is `true` or an object: `engines` (the engines an agent may run on; an entry naming the engine alone allows any of its models; all engines when absent), `maxDepth`, `maxChildren` (agents and running runs of one session at a time, default 4, at most 16), `modes`, `notify` and `contract`. It is refused together with `worktree` (the agents work in the session's directory), and together with `jsonSchema` where the agent would delegate by reply blocks, on its engine or on one of its `fallbackEngines` (agy, a read-only Cursor or OpenCode session, …): a reply held to a schema cannot carry them.

Each call — a tool, `clawo delegate`, a round of blocks — reaches a loopback-only endpoint of the session manager with a token of the session's own, so it works the same under `clawo serve`, the MCP server, the OpenClaw plugin and the SDK, and an agent can act only for its own session. The token and the added server stay off the session's saved config. The same endpoint takes `workflow/start` (`{ spec, contract?, name?, timeoutMinutes? }`) from a session with `delegation`: a workflow its agent wrote, held to the session before it starts ([workflow.md](./workflow.md#workflows-an-agent-writes)). It runs as one of the session's delegations, the `workflow` mode on clawo's route: held to `delegation.modes` and `maxChildren`, given 60 minutes unless `timeoutMinutes` says otherwise, kept as one of the session's agents under `name` or `d<n>` (`delegate_list`, `delegate_wait`, `delegate_stop`), and sending a notice when it ends. It answers once the run has started, with `agent`, `runId`, `status` and `mode` beside the run's `workflow`, `state` and `nodes`. A spec's own `cwd`, a directory inside the session's, is kept.

### Members that run as a mode

A member of an orchestration can run its turn as a mode, or through one of its engine's commands, as `session_send` runs a send with `mode` or `command` ([Modes](#modes), [Engine commands](#engine-commands)):

| Member                                    | Fields                                                                                        |
| ----------------------------------------- | --------------------------------------------------------------------------------------------- |
| A fan-out agent, a council seat           | `mode` or `command` on the agent ([tools.md](./tools.md#fanout_start))                        |
| A workflow agent node, a map node's agent | `mode` or `command` ([workflow.md](./workflow.md#modes-and-commands-on-members))              |
| A goal node, a fan-out goal agent         | `command` only, on each of clawo's goal turns                                                 |
| A swarm worker                            | `<swarm-add mode="…">` or `command="…"` ([Swarm](#swarm))                                     |
| An executor's task                        | `<executor-task mode="…">` or `command="…"` ([Orchestrated sessions](#orchestrated-sessions)) |

A member takes one or the other, not both, and `mode` is refused with `jsonSchema` and on a fan-out goal agent (`objective`). A member's command is checked against its engine's listing first. Its turn gets at least the mode's or the command's own time (boost 60 minutes, teamwork 240, …), even past the orchestration's per-agent timeout, and the node's budget counts it. A member's mode is held to the engines that the session which started the run, the swarm or the executor allows (an executor: its own engine, with the model or preset it pins, and `executor.engines`). In a workflow an agent wrote, a member's mode is held as a delegate's: its verb to the session's `delegation.modes`, its engines, route and goal judges to `delegation.engines`, its contract the agent's own (self-assessed), and a workflow it carries held as the outer one is ([workflow.md](./workflow.md#workflows-an-agent-writes)).

### Swarm

`swarm` (a session field: `session_start`, `clawo session-start --swarm`) makes the session the **coordinator** of
a swarm: it adds workers on any engines, which work on one task and talk on one board. clawo runs the swarm turn
by turn, so any engine can coordinate or work in one, mixed as the task wants — Claude Code, Codex, Antigravity,
Grok Build, Cursor, OpenCode, ACP agents and custom CLIs alike.

```bash
clawo swarm "Fix the three failing parser tests and add a regression test" --claude --engines codex,agy
clawo session-start lead --agy --swarm '{"maxWorkers":3}'
```

```typescript
await manager.startSession({
  name: 'lead',
  engine: 'claude',
  cwd: '/repo',
  swarm: { maxWorkers: 3 },
  maxBudgetUsd: 10,
});
```

**How members act.** Every member acts by writing blocks in its reply, each at the start of a line and outside a
code block, so every engine can:

| Block                                                                            | Who         | What it does                                                    |
| -------------------------------------------------------------------------------- | ----------- | --------------------------------------------------------------- |
| `<swarm-add name="parser" engine="codex" workspace="worktree">brief</swarm-add>` | coordinator | Adds a worker and posts its brief to it                         |
| `<swarm-post to="parser,verifier">text</swarm-post>`                             | any member  | Posts on the board to the members it names (`all` for everyone) |
| `<swarm-land name="parser"/>`                                                    | coordinator | Merges the worker's branch into the coordinator's directory     |
| `<swarm-kill name="parser"/>`                                                    | coordinator | Stops a worker for good; its branch is kept                     |
| `<swarm-sync/>`                                                                  | an author   | Merges the coordinator's latest work into its own branch        |
| `<swarm-done>summary</swarm-done>`                                               | coordinator | Ends the swarm: every worker stops                              |

The caller sees the reply without its blocks. A worker's reply with no `<swarm-post>` is posted to the coordinator;
the coordinator's own reply is for the user and wakes nobody. Only a block's `to=` wakes anyone: an `@name` in the
text does not. A post block is posted as soon as the reply streams it; the other blocks run after the turn, in the
reply's order, so a post that follows an add reaches the worker it adds. A block shown inside another block's body (a
brief that says how to report) is text.

**Delivery.** The board is a forum of its own (`fm-swarm-<id>`); clawo writes every post for the member it is from,
so no agent posts as another, and the board's own record says who was handed what. A post that names a member is
handed to it: on an engine that takes input mid-turn (Claude Code, `codex-app`, OpenCode 2, A2A) during the turn
it runs; otherwise at its next turn, which clawo starts when the member is idle. Each turn starts with `<swarm-board>` — the posts for the member since its last turn, each
up to 4 KB and 20 KB together, older ones named by id — and `<swarm-roster>`, who works where, on what branch.
A user's message to the coordinator carries the posts for it too, except a send's own `command` and a message that
is itself a command, whose turn leaves the posts for the next one; a swarm turn never starts while a send to the
member is in flight or waiting.

**Members.** A worker is the session `<coordinator>-<name>`, `swarmOf` the coordinator; the add fails when another
session has that name. It runs on the engine the add
names, else on the coordinator's engine and model (refused when the swarm's `engines` leave them out), with the coordinator's `fallbackEngines`, so a worker at a usage
limit moves engine as any session does. The add may also give it `model` and `effort`, and `mode` or `command` for each
of its turns: `<swarm-add name="hardener" engine="agy" mode="boost">brief</swarm-add>`. A mode worker runs every turn as
that mode ([Modes](#modes)), with the board's posts as its task; a command worker runs every turn through the command,
command first. An add whose command the engine does not list fails, and so does one whose command runs in a paid cloud
or posts outside this machine (`/ultrareview`, `/ultraplan`, a review at level `ultra` or with `--comment` or `--post`),
as a delegate's would; a mode routed to an engine outside the swarm's `engines` is refused, and so is `mode="swarm"`
(the coordinator adds more workers instead). Such a turn gets at least the mode's or the command's own time unless the
swarm sets `turnTimeoutMs`, and the roster shows it (`, each turn as mode boost`, `, each turn through /boost`). Its
workspace:

- `worktree` (the default): a git worktree of its own under `~/.claw-orchestrator/worktrees/`, on the branch
  `clawo/swarm-<id>/<name>` from the coordinator's HEAD, with untracked `node_modules` and `.venv` linked in. The
  coordinator's uncommitted changes are not in it, and the add says so. A repository with no commit cannot have one.
- `inherit`: the coordinator's directory, read-only unless `read-only="false"`. A writing worker there takes turns
  with the coordinator's writing turns (it is not in the coordinator's lineage, unlike a delegate).
- the name of a worker with a worktree: that worker's worktree, read-only by default — a verifier of its work.
- `read-only="true"` makes any worker read-only. Under a read-only coordinator, workers in its directory and remote
  (A2A) workers read only, workers in worktrees write there (see below for what holds them on each engine), and
  nothing is landed.

A coordinator that reads only (`sandboxMode: 'read-only'`, or `permissionMode: 'plan'` on Claude Code) still
coordinates: its blocks are not edits, and its charter says so. On Claude Code it runs `dontAsk`, not in plan mode,
which tells the model to present a plan and wait for an approval nobody gives. Under `dontAsk` a tool an allow rule
names runs whatever it does, so the coordinator has only the read-only built-in tools (`--tools
Read,Grep,Glob,WebFetch,WebSearch`, narrowed further by its own `tools`; no shell, no subagents, no workflows, so no
`ultracode`), and no MCP server but clawo's own (`--strict-mcp-config`: none of the user's or the project's, nor its
`mcpConfig`); its `allowedTools` are not passed.

A worker is held as every agent a session starts is (a delegate, a mode's agent): a read-only worker reads only on
its engine. A writing worker goes no further than the coordinator: it bypasses permissions only where the coordinator
does; otherwise it takes the coordinator's permission mode (accepting edits at most where the coordinator is
sandboxed) with `sandboxMode: 'workspace-write'`, and on an engine that can be held neither way (OpenCode, a custom
engine) it reads only. Under a read-only coordinator, a worker in its own worktree is held as a writer accepting
edits with `workspace-write` there, and gets none of the coordinator's extra or instruction directories. What holds
it to the worktree depends on its engine:

- Codex, Grok and Cursor: their OS sandbox. The worker runs commands, its tests included, and nothing it runs writes
  outside the worktree (or the temporary directory).
- Claude Code: its own sandbox (`sandbox.enabled`, set through `--settings`): commands run unasked inside it, a
  command that writes outside the worktree fails even when an allow rule names it, and no command runs outside it.
  Its file tools edit only in its working directories (`acceptEdits`). A machine where the sandbox cannot start
  refuses the worker rather than run it unsandboxed.
- Antigravity: no OS sandbox in print mode. `accept-edits` edits only in its workspace (an edit outside it is denied,
  measured on 1.6.1) and runs no command agy would ask about, so the worker cannot run its tests; an allow rule of
  the user's own agy settings still runs the command it names. Pair it with a verifier on a sandboxed engine
  (`workspace="<author>"`) when its work needs running.
- An ACP agent: what the agent asks permission for. Edits are approved only for the files it names inside its
  directory and added ones; commands are refused. An agent that runs tools without asking is not held.
- An A2A agent works on its own machine: under a read-only coordinator it reads only.

A worker moves at a usage limit only to the coordinator's `fallbackEngines` the swarm's `engines` allow, and is held
there as it was (on OpenCode, which cannot be held short of bypassing, it reads only). Every worker on Claude Code or
Grok takes the coordinator's `disallowedTools`, and a writing one its `allowedTools` too; while the coordinator denies
tools, an add on an engine that takes no tool list fails. A worker is not on the standing forum and not in the
registry, and takes nothing that widens what it may do from the defaults file — no `permissionMode`, `sandboxMode`,
`allowedTools`, `addDir` or `instructionDirs`, as no agent started for another session's work does — and no
`delegation` or `executor`: the swarm keeps what starting it again takes.

**Landing.** `<swarm-land>` commits what the worker left uncommitted, then checks the merge without touching any
tree (`git merge-tree`). A conflict is not merged: clawo merges the coordinator's HEAD into the worker's branch
instead and hands the conflicting files to the worker to resolve, then the coordinator lands again. Until they are
resolved a land is refused, and clawo commits none of git's conflict markers; a conflicting file without markers (a
binary one, one `.gitattributes` keeps git from merging, or one a side deleted) counts as resolved once it changed or `git add` took it. A merge that
would write a file with uncommitted changes in the coordinator's directory is refused, as is a land after the
coordinator's directory moved to another branch. The land holds the coordinator's workspace and the worker's sends.
Git runs with hooks, fsmonitor and submodule recursion off. Stopping a worker or ending the swarm never deletes a
branch, and removes a worktree only once its work is committed: one with an unresolved conflict, or with work git
could not commit, is kept and named. The end lists the branches with commits nobody landed.

**Limits and the end.** `true`, or `{ engines?, maxWorkers?, maxTurns?, turnTimeoutMs?, unattended? }`: the engines
workers may run on (all when absent); workers at a time (default 4, at most 16); turns of all members together
(default 200; the last runs to its end, and the swarm ends `failed` rather than start one more); how long one turn
may run (default 30 minutes, then it is interrupted). The coordinator's
`maxBudgetUsd` covers every worker, stopped ones included. Two workers trading more than six posts without the
coordinator in between have the next one sent to the coordinator. The posts a failed turn carried are handed again
after 30 seconds, except when a person interrupted the turn or stopped the worker. A member whose turns fail twice in a row is `failing`,
and the coordinator is told: posts to it are held until the coordinator posts to it, and a worker that posts to it
hears so. One at a usage limit with no engine left waits until it lifts, its posts too.
The swarm ends `done` (`<swarm-done>`), `budget`, `failed` (its turns, or a coordinator whose turns keep failing),
`stopped` (`session_stop`) or `stalled`: with `unattended` (as `clawo swarm` runs it), when every member is idle
with nothing to read the coordinator is told once, and a coordinator that then does nothing ends the swarm.
Attended, the swarm is `waiting` until the user sends. `session_interrupt` on the coordinator interrupts every
member's turn and starts none until the user sends again; a turn so stopped counts as no failure, and the posts it
was handed are handed again when the swarm goes on. A turn stopped as the swarm ends (`budget`, `failed`) — the
coordinator's in flight included — fails with the swarm's reason.

**Status and restarts.** `coding_session_status` shows `swarm` on the coordinator — state, members (engine, model,
effort, mode or command, state, workspace, branch, landed commits, waiting posts, turns, last error), turns and the
board's last post — and
`swarmOf` on a worker. `clawo swarm status` and `clawo swarm board` read them over HTTP (`/swarm/status`,
`/swarm/board`). The swarm is kept in `~/.claw-orchestrator/swarms/<id>.json`. A coordinator stopped to be resumed
(an idle cleanup, a server shutdown, `keepPersisted`) puts its swarm to sleep with the workers' worktrees
(`asleep: true` in its status); started again by name, it goes on (give `maxBudgetUsd` and `permissionMode` again: a
session started again by name does not keep them), and a worker starts again on its own conversation when a post names
it (a new one when the conversation is on another engine than it starts on). A post handed in
a turn that never ended is handed again, once. A swarm with work in flight is not idled out.

`swarm` is not a `clawo config` default, and is refused with `delegation`, `executor`, `worktree` and `jsonSchema`.
Antigravity's own `/swarm` is a different thing: it runs inside one agy conversation, on agy's models
([multi-engine.md](./multi-engine.md)). A `swarm` mode on clawo's route runs this swarm as one workflow node
([Modes](#modes)).

### Messages from other agents

A plain session is on the standing forum from its start to its stop (`messaging: false` keeps it off), so any
other agent — a session of this or another clawo process, an interactive Claude Code, Codex, Antigravity or Grok
agent in a terminal, a remote agent — can send it a message, and it answers with a `<new-forum-post re="…">` block in
its reply. Every turn of the session carries the messages waiting for it; between turns they reach it mid-turn
where its engine takes them, or as a turn of its own when it is idle (the wake rules allow). On a session whose
messages go through a `turnCommand` they go after the user's task, inside the command's turn, so the command stays
first; a command turn with a message of its own — a send's `command`, or a message that is itself a command —
leaves them for the next turn. A delegated job that ends while nobody waits for it is told to the session the same
way ([Delegation](#delegation)). Its engine processes
are told who it is (`CLAWO_MEMBER_*`), so `clawo msg` run by its agent and its engine's hooks act as it.
`{"tools": true}` gives its agent `msg_send`, `msg_inbox` and `msg_who` on an MCP server of its own. A session
stopped to be resumed keeps its messages for the next session under its name; one stopped for good has none
waiting. See [inbox.md](./inbox.md).

### Workspace turns

Sessions that can write to the same workspace take turns, so two agents never edit the same files at once. A workspace is one git work tree — the top level of the session's directory, symlinks resolved — or, outside git, the directory itself. Separate worktrees of one repository are separate workspaces, so a council's members and a run with `isolation: "worktree"` never wait for each other.

A writing turn holds its workspace from just before it is dispatched until it ends, failed or not. On Claude Code, `codex-app` and a persistent `custom` engine, where a send's timeout ends only its wait, that is when the engine's turn ends. Another writing turn in that workspace waits for it, first come first served, and the waits are shared by every clawo process on the machine: the holds and the queue are a small file per workspace under `~/.claw-orchestrator/workspaces` (`CLAWO_WORKSPACES_DIR` to move it), changed under a file lock. A hold whose process is gone — not running, started under another boot, or a pid now running a process started at another time — is dropped by the next process that looks; a stopped session lets go of its holds and its waits at once. Where that directory cannot be written, the turns of one process still take turns among themselves.

What waits and what does not:

- **Read-only sessions never wait and never hold.** Read-only is what the engine enforces: `sandboxMode: 'read-only'` on any engine, `permissionMode: 'plan'` on an engine with a plan mode (Claude Code, Antigravity, Grok, Cursor, an ACP agent, a custom engine whose config maps `plan` in `permissionModes` to a value of its permission flag), and a `plan: true` send on Claude Code, Grok and Cursor. Codex, codex-app and OpenCode take no permission mode, so `plan` there leaves the session writing.
- **A session in a worktree of its own** (`worktree: true` on Claude Code or Grok) is a workspace of its own. Sessions that name the same worktree share it.
- **An orchestrated send holds the workspace for all its rounds** when its planner or its executor can write, so no other writer comes between the executor's tasks and the planner's checks of them. The executor's turns enter under that hold. More generally a turn enters at once when every holder is its own session or one it descends from: an executor descends from its orchestrated session, and a session started by a clawo process that an engine ran during a turn (an MCP server, a shell command) descends from the session whose turn it was — engine processes carry the session's lineage in `CLAWO_WORKSPACE_LINEAGE`. Two descendants of one holder still take turns with each other. Claude Code hands that variable to its MCP servers and its shell commands; Codex hands it to its shell commands but not to its MCP servers, which it starts with an environment of its own, so a writing session a Codex turn starts through clawo's MCP server in the same workspace waits for that turn to end. A session started through a running `clawo serve` (`clawo session-start` over HTTP) is not a descendant of the caller either. Such a session needs a worktree of its own, `sandboxMode: 'read-only'`, or `workspaceLock: 'off'`.
- **A goal holds its workspace while it is active** (a `goal` node, the `codex_goal_*` tools): its turns follow one another without a send, started by the engine or by clawo's loop, so the hold covers the goal's active stretch and is released once the goal is paused, usage limited, out of budget, blocked, complete or cleared and no turn of it is running, or its session closes. Setting or resuming a goal waits for the workspace as a turn does, up to the session's `workspaceLockTimeoutMs` (a `goal` node's own, or a fan-out's timeout for its goal agents). A wait whose session is stopped or replaced meanwhile fails and takes no hold.
- **A rewind that restores files** (`files: true`) takes the workspace like a writing turn.
- Turns an engine starts by itself (a `/loop` tick, a scheduled wakeup) do not pass through a send and are not held. Background work a writing turn launched (a Claude Code workflow, a grok research run) keeps the turn's hold until it has reported back ([Background work](#background-work)).
- A mode's child, a delegated agent, and the sessions of a run started for the session are in its lineage, so their writing turns enter under its hold.

`workspaceLock: 'off'` (a session field, also a `clawo config` key) takes a session out: its turns neither wait nor hold. An executor follows its orchestrated session's setting. A waiting turn gives up after `workspaceLockTimeoutMs` (default one hour) and its send fails with who holds the workspace; `session_interrupt` calls the wait off, and the send fails with that. A send that waited has `workspaceWaitMs` on its result; `coding_session_status` shows `workspace`: its path, the holders (session, what the hold is for, since when, process), how many turns wait, and since when this session's turn has waited.

### Side questions and rewinds

`askAside()` (tool: `session_aside`) answers a question from the session's conversation without adding to it. Claude Code, both Codex engines, Grok and OpenCode 2 answer it themselves, without tools. On every other engine a throwaway session of the same engine and model in the same directory answers it, read-only (`sandboxMode: 'read-only'`; `permissionMode: 'plan'` on an ACP agent, which cannot be sandboxed), from the session's conversation record and the question, and is stopped after; the session's own conversation is not touched. An A2A agent whose card declares no clawo session extension cannot be asked for read-only, so a side question to such a session is refused (`engine_capabilities` reads `aside: unsupported`). Its spend is a ledger row of the session (`nodeKind: 'aside'`) and counts in the session's `costUsd` and toward `maxBudgetUsd`, though not in the engine's `stats`. `rewindSession()` (tool: `session_rewind`) drops the last `turns` turns, or goes back to `messageId`, after any message in flight; `files: true` also restores the files those turns changed, where the engine can. A rewind also drops those turns from what a later `handoffSession()` carries. On `codex-app` a rewind by turns is `thread/revert` (as `codex_rollback`), which keeps the files. An engine without either fails with `… is not supported on <engine>`.

### Quota

`engineQuota(engine?)` and `sessionQuota(name)` (tool: `engine_quota`, CLI: `clawo quota`) read how much of an engine account's usage quota is left: each window (`5h`, `weekly`, credits, …) with its used or remaining percentage and reset time, and where the figure was read. Each engine's reader registers itself in `src/engine-quota.ts`; a reader that needs a live session (a figure the engine reports during turns) is given the engine's most recently active session. A reader that fails, takes more than 30 seconds, or has nothing to read is listed in `unavailable`; an engine with no reader fails with `quota is not supported on <engine>`.

### Turns the engine starts itself

Some turns start without a send: a `/loop` tick, a scheduled wakeup, a background workflow or sub-agent reporting back. The session never hands such a result to a waiting send and never counts it in `turnsSucceeded`; it emits it as `SESSION_EVENT.UNSOLICITED_RESULT`. The session manager records each one in the run ledger as its own row with `origin: 'engine'`, so a send's row never includes it, and keeps the last five on the session (`coding_session_status` `engineTurns`: time, the end of the reply, outcome, tokens and cost, and `textPath`, the file holding the whole text of a turn that reported background work). It routes them nowhere else — not to a forum, and not to a waiting caller, except a send that waits for the background work they report ([Background work](#background-work)). On a session a goal drives, the spend is the goal's, which its node reports, so such a turn is kept on the status but has no row.

### Session Persistence

A session is recorded in the resume registry, `~/.openclaw/claude-sessions.json` (the directory can be moved with `CLAWO_SESSIONS_DIR`), once its engine has reported a resume id:

- **Memory TTL**: an idle session is unloaded after `sessionTtlMinutes` (default 120; 60 under `clawo serve`), counted from the end of its last turn or other work; a session whose goal is active is not idle. Its registry entry stays.
- **Disk TTL**: 7 days since the last activity.
- **Auto-resume**: `startSession` with a registered name resumes that conversation, restoring its engine, model (a Claude Code alias such as `opus` as named), the agent of an `acp`, `custom` or `a2a` session when it was given as a preset id or a URL, working directory, `sandboxMode`, `autoCompactPercent`, `chrome`, `claudeAccount`, `executor`, `delegation`, `swarm` and `fallbackEngines`: such a session orchestrates, delegates and fails over as before. Other options — the spend cap (`maxBudgetUsd`), permission mode, tool lists, system prompts — are not stored; pass them again, as an agent given as an inline config. Every clawo process reads the registry as it stands, so a session used through one is resumed by another.
- **Not recorded**: sessions started with `noSessionPersistence`, and sessions whose engine has not reported a resume id yet.

### Session Resume & Fork

```typescript
// Resume a conversation by the engine's own id
await manager.startSession({
  name: 'continued',
  resumeSessionId: 'abc123-session-id',
});

// Claude Code and Grok: fork it for experiments (preserves history, new branch)
await manager.startSession({
  name: 'experiment',
  resumeSessionId: 'abc123',
  forkSession: true,
});
```

`resumeSessionId` is the id the engine itself uses: a Claude Code session id, a Codex or `codex-app` thread id, an Antigravity conversation id, a Grok or OpenCode session id, an ACP agent's session id, or a custom engine's id when its config maps a resume flag. `forkSession` becomes `--fork-session` on Claude Code and Grok, `codex exec fork` on Codex, `thread/fork` on `codex-app` and `--fork` on OpenCode; it is a `SessionManager` option and not a `session_start` tool parameter. A Claude Code session started with `resumeSessionId` and no `forkSession` is recorded under that id from its start, so if it stops before its first turn (an idle cleanup, a server restart), starting it again by name resumes the same conversation.

> `claude continue/respawn/stop/logs` are not headless subcommands — session continuation is via `resumeSessionId`/`forkSession`. Use the `claude_agents_list` tool (`claude agents --json`) to enumerate Claude Code background agent sessions.

### Handing off to another engine

`resumeSessionId` and `forkSession` continue a conversation on the engine that holds it. To continue
it somewhere else — a stuck Claude session into Codex, an expensive model into a cheaper one —
use `handoffSession` (tool: `session_handoff`):

```typescript
await manager.handoffSession('refactor', {
  engine: 'codex',
  message: 'Carry on from where we stopped.', // optional: send now and return the reply
});
// → new session 'refactor-codex', same cwd; 'refactor' keeps running untouched
```

`newName` names the new session (default `<name>-<engine>`) and `model` picks its model (default:
that engine's default). The result reports the new session's `name` and `engine`, what was carried
as `carried: { turns, omitted, chars }`, and the reply as `result` when `message` was given. A
session with no recorded exchange yet cannot be handed off.

**How the conversation travels.** No engine can resume another's session, and each keeps its
history in its own undocumented on-disk format. So the conversation is replayed as text: a
`<conversation_history>` block in front of the new session's first message, after which the new
engine holds it itself. Every turn in it is fenced, so a reply that contains the block's own tags
cannot close it early and speak as another role. Nothing is written into either engine's session
store.

**What carries across.** What was said: every message sent through `sendMessage` and every reply,
recorded per session as it happens. The session's own history buffer is not used for this — it is
capped by event count, and on a long session the opening request is the first thing it loses. The
new session inherits the source's working directory and its engine-neutral settings (permission and
sandbox mode, effort, spend cap, turn limit, auto-compact threshold, system prompts, extra directories, `launcher`,
`turnNote`) and the tools it denies (`disallowedTools`); a handoff of a session that denies tools to an engine that takes no
tool list (any but Claude Code and Grok) is refused, since the new session would run with them. A Claude Code
session's `tools`, `restricted` and `strictMcpConfig` go to another Claude Code session only. It does not
inherit anything written for the source engine — its model, tool allowlists in that engine's
tool names, resume ids, profiles.

**What does not.** The source engine's hidden reasoning, which no engine exposes, and the detail of
tool calls — the new agent sees the replies that described the work, and the workspace itself, which
the framing tells it to check before relying on anything the history describes.

**When it is too long.** Up to `maxChars` (default 240,000 characters, ~60k tokens; minimum 4,000)
the whole conversation is sent. Past that, the opening request and the newest turn are kept, then the
user turns in between, newest first (each up to 2,000 characters), then the assistant replies, newest
first, and each run of turns left out is marked with a line saying how many it held. The request
says what the work is for and the newest turn where it stands; a user turn may be a correction the
new agent must not lose, while what a reply did is in the workspace. User turns are left out only
when they alone do not fit. The per-session record itself is bounded (1,000,000 characters) and
drops old replies before old user turns in the same way.

**A fork, not a move.** The two sessions go their separate ways. The new one starts from the
source's record, so handing it off again carries the whole conversation rather than only its own
part. The history is cleared only after a first send succeeds, so a first turn that fails on the
new engine does not strand the conversation it was carrying.

**Messages after a handoff.** The new session takes cross-session messages under its own name, like
any session (see [inbox.md](./inbox.md)); messages already sent to the source stay the source's.
The standing forum records the handoff with an `INFO` post that is delivered to nobody.
The new session keeps the source's `fallbackEngines`.

### Going on on another engine at a usage limit

`fallbackEngines` (a session field: `session_start`, `clawo session-start --fallback-engines`, and a
`clawo config` key, so it can be set per engine in the defaults file) lists the engines a session
goes on on, in order, when a turn is refused on a usage or rate limit:

```bash
clawo session-start work --grok --fallback-engines codex,agy:gemini-4-neon
clawo session-send work "Add retries to the HTTP client"   # grok at its limit: codex answers
```

```typescript
await manager.startSession({ name: 'work', engine: 'grok', cwd: '/repo', fallbackEngines: ['codex', 'agy'] });
const r = await manager.sendMessage('work', 'Add retries to the HTTP client');
r.failovers; // [{ from: 'grok', to: 'codex', at, reason: 'You’ve reached your free Grok Build usage limit…', resetsAt? }]
```

An entry is `"engine"`, `"engine:model"`, `"acp:<preset>"`, `"custom:<preset>"` or `"a2a:<preset|url>"`; an entry naming
the engine the session already runs (without another model) is skipped. When a send fails on a
limit:

1. On Claude Code, the session first moves through its own accounts (see [Claude Account
   Rotation](#claude-account-rotation)). Failover starts when no account is left.
2. A session on the next engine starts in the same directory and takes the place of the engine
   session that refused the turn, under the same name: the send chain, the conversation record, the
   ledger counters and `maxBudgetUsd` stay the session's. It keeps what the session was given about
   where and how to work (directory, `addDir`, permission and sandbox mode, effort, spend cap, turn
   limit, system prompts, `launcher`, `mcpServers`, `jsonSchema`, `delegation`, `mode`, `awaitBackground`, `turnNote`, workspace turns, the
   run it belongs to, its executor and its fallback list), its `allowedTools` and `disallowedTools` when the new
   engine is Claude Code or Grok (which take Claude Code's tool names), and nothing written for the engine it
   leaves (model, tool lists on any other engine, resume ids, profiles, `turnCommand`). Another Claude Code entry
   also keeps `tools`, `restricted` and `strictMcpConfig`. A
   session that reads only — read-only, or in a plan mode — runs read-only on the new engine
   (`sandboxMode: 'read-only'`), whatever way the engine it left had of holding it there, and takes no
   `acpMode` from the defaults file on an ACP agent; and a turn
   that writes on the new engine where it did not on the old (a plan send the new engine takes as an
   instruction) waits for its workspace and holds it.
3. The conversation goes with it as the handoff record (see [Handing off to another
   engine](#handing-off-to-another-engine)), in front of the message, which is sent again. On an
   orchestrated session's planner, the record includes the rounds of the send in progress.
4. The send result lists the moves in `failovers: [{ from, to, at, reason, resetsAt? }]`, and its
   `output` is the answer of the engine that took the turn; `usage` covers the refused turn too.

A message is sent at most once per engine. When every engine has refused it, the send fails with the
last engine's limit. The engine left is set aside until its limit lifts — the reset time the engine
gave, or an hour when it gave none — and a later limit moves the session on to the next engine after
the one it is on, wrapping around to those before it once they are no longer set aside. An engine
that does not start is set aside the same way and the next is tried. A message with images goes only
to an engine that takes images; a model named for the send is the old engine's, and is dropped.

Only a turn that failed is read for a limit: an error the engine threw, or a result it reported as
failed (Claude Code answers a refused turn itself). The classification (`src/usage-limit.ts`) reads
each engine's own signal — Claude Code's `api_error: usage_limit_reached` and `rate_limit_event`,
codex-app's `codexErrorInfo` (`usageLimitExceeded`, `rateLimitExceeded`, the spend-limit codes), the
refusal grok logs — and the words every engine and the providers behind OpenCode and ACP agents use
("usage limit", "rate limit", HTTP 429, `RESOURCE_EXHAUSTED`, "quota exceeded", "out of credits", a
spend cap). A context limit, a turn limit, a disk quota, a limit that names nothing of the account ("Tool
call limit reached"), an auth failure or a crash is not a usage limit, and moves nothing.

After the move the session is the new engine's: `coding_session_status` shows its `engine` and the
moves in `failovers`, its `stats` and `costUsd` add up every engine it ran on, and once the new engine
has answered a turn the registry entry names it, so resuming the session by name resumes there, with
the engine it started on still first in its list. Until then, as when every engine is at its limit, the
entry stays with the engine that holds the conversation. An engine the session comes back to, in the same clawo
process, runs with the settings the session had there (its agents, `settings`, `instructionDirs`, `turnCommand`,
allowed tools, …), on the model it was last switched to there, with an effort or a tool list changed since.

The list is checked when the session starts: an engine that could never take the session — one that
takes no MCP servers when the session has `mcpServers` — fails the start, and so does a list on a session with
`worktree` (the worktree is its engine's own). A session that denies tools (`disallowedTools`) moves only to
engines that take tool lists (Claude Code, Grok), or it would run with those tools after a limit: a list the caller
gives with another engine fails the start, and a list from the registry or the defaults file loses those entries,
with a warning. The same holds for a Claude Code session with `tools` (other than `default`) or `restricted`, which
moves only to other Claude Code entries. A delegating session's agent delegates on the next engine by the
channels that engine has. On a session of your own (not
one a run or an orchestrated session started) the standing forum records each move with an `INFO`
post. An executor takes a fallback list of its own (`executor.fallbackEngines`),
and fan-out agents, council seats and workflow agent nodes take `fallbackEngines` in their specs.
Goals move the same way between engines; see [workflow.md](./workflow.md#goal).

### ultracode (Claude dynamic workflows)

Set `ultracode: true` on a Claude `session_start` to have Claude orchestrate a JS workflow per substantive task and fan out to subagents. It is injected as the `ultracode: true` settings key merged into `--settings`:

```typescript
await manager.startSession({ name: 'big-task', engine: 'claude', ultracode: true });
```

A workflow runs in the background, so `session_send` returns once it is launched — the reply is
Claude saying so, not the workflow's result. When the workflow finishes, Claude Code starts a turn of
its own to report it. That turn answers no send: it is never returned as the reply to a later
`session_send`, it does not count toward `turnsSucceeded`, and its cost is included in the session's
spend. The same holds for any turn the session did not send, such as a message from another Claude
Code session. With `awaitBackground` the send waits for that turn instead and returns the workflow's report
([Background work](#background-work)); without it, read the outcome by sending a follow-up once the workflow has had
time to finish, or from the report turn's text file. While the workflow runs the session is busy and its workspace
held.

`ultracode` is Claude Code's: a session on another engine that asks for it is refused, with a pointer to the
`workflow` mode, which calls Claude Code's workflows from any session or runs a declarative clawo workflow
([Modes](#modes)). Set in the defaults file's general `defaults`, it applies to Claude Code sessions only and is
dropped elsewhere.

### Codex app-server turn control (`engine: 'codex-app'`)

Mid-turn and thread control via the Codex app-server v2 RPCs, surfaced as tools: `codex_interrupt` (cancel the in-flight turn), `codex_steer` (add input without restarting), `codex_fork` (branch the thread), `codex_rollback` (drop the last N turns from the conversation, not from the files), `codex_models` (list models + supported reasoning efforts), `codex_thread_list` (list the threads the session can see).

The same engine carries Codex's `/goal`: set and manage it on a session with the `codex_goal_*` tools, or run it as a checked workflow — goal, then verify, then repair on the same thread — with the `goal` node and `clawo goal` ([workflow.md](./workflow.md#goal)).

### Fan-out (cross-engine parallel)

`fanout_start` runs one task across N engine/model agents in parallel and collects their answers (optional synthesis) — the best-of-N / diverse-perspective primitive. Unlike Council, no rounds/votes/worktrees; use Council for isolated parallel edits. See [tools.md](./tools.md#fanout_start).

Agents that can write and share a workspace take turns ([Workspace turns](#workspace-turns)), goal agents too, each for its goal's active stretch: read-only agents, and agents each in a workspace of their own, run in parallel; `workspaceLock: 'off'` on the fan-out runs writable agents in one workspace in parallel too, where they may overwrite each other's edits. A writable agent waits for the agents ahead of it for as long as the fan-out may run: the fan-out's own timeout, which is sized for its agents one after another ([workflow.md](./workflow.md#spec-and-node-fields)).

Each agent is a session and counts against `maxConcurrentSessions`. Fan-out and Council run no more agents at once than there are free slots when they start, and the rest wait for an agent to finish. When no slot is free at all, the agents fail on the cap rather than wait for sessions they do not own. On a memory-constrained host, the cap is the knob that bounds how many engine processes run at once. An aborted fan-out starts none of the agents still waiting.

## Defaults

What a caller leaves out of `session_start`, every entry point alike — the CLI, the MCP tools, HTTP, workflow
nodes — comes from `~/.claw-orchestrator/config.json` (`CLAWO_CONFIG` to move it), which `clawo config`
reads and writes, readable by its owner only:

```json
{
  "defaults": { "engine": "codex", "effort": "high" },
  "engines": { "codex": { "model": "gpt-6.2-sol" }, "claude": { "model": "opus", "strictMcpConfig": true } }
}
```

`defaults.engine` is the engine a session runs on when it names none: `claude` without a file. Any other
`session_start` field can be a default for every engine (`defaults`) or for one (`engines.<engine>`). A field
comes from, in order: the caller; for a name restarted from the resume registry, what it ran with;
`engines.<its engine>`; `defaults`; the server's built-in defaults (`defaultModel`, `defaultPermissionMode`,
`defaultEffort`). A general `defaults.model` goes only to an engine that runs it: a GPT model stays off `claude`
as it does off `agy` (set `engines.claude.model` to run one through a gateway). A key a caller passes as
`undefined` keeps the engine's own default rather than the file's, except `model`: an agent of a fan-out, council
or workflow that names none still takes `engines.<its engine>.model`, or a general model that fits its engine. The
server reads the file on each session start, so a change applies without a restart; unknown fields and values are
ignored with a warning.

`swarm` and `mode` are never defaults: every session a mode starts would run as a mode again. Subagent definitions (`agents`) and `ultracode` set under `defaults` reach every engine: `agents` fails the start
of a session on an engine that cannot take them, so set it under `engines.<engine>`, and `ultracode` is dropped on
an engine other than Claude Code. A top-level `modes` key says where `auto` runs each mode
([Modes](#modes)):

```json
{ "modes": { "boost": { "route": "clawo", "engines": ["codex", "claude:opus"] }, "review": { "route": "codex" } } }
```

Per verb (or one of its other names), `route` is the route `auto` takes when the session's engine has no verified
native entry, and `engines` the engines clawo's route runs on when the caller names none.

## Runtime Operations

### Model Switching

Switch models mid-conversation with `switchModel()` (tool: `session_switch_model`). Where the engine can switch in place, it does — no restart, nothing reloaded — and the result says `live: true`. Otherwise the session restarts on the new model and resumes the engine's own conversation by its resume id, so history is preserved (`live: false`):

```typescript
await manager.switchModel('my-task', 'haiku'); // fast model for simple tasks
await manager.switchModel('my-task', 'opus'); // back to powerful model
```

The switch is refused while a turn is running, for a model the registry does not know (a `provider/model` string is accepted; on `agy` any name is, since agy lists models the registry has no entry for — an effort suffix, its orchestrators, other vendors' models it serves — and refuses an unknown one at the next turn), and for a session with no resume id yet — except `agy`, which then restarts fresh. Over HTTP, `POST /session/model` with `"now": true` switches this way; without it the model is only stored, as `setModel()` does. If the restart fails, the session is restarted with its old configuration and the call throws. `setModel()` only changes the stored model, which takes effect at the next restart.

`switchEffort()` (`POST /session/effort`) does the same for effort: in place where the engine can (`live: true`), otherwise from the next turn. `setEffort()` only stores it for the next turn.

### Claude Account Rotation

A `claude` session on an account in the server's rotation (`claudeAccount`) moves to another account
on its own: when the account refuses a turn at its usage limit, or before a turn once the account is
near it. The CLI process restarts under the new account's credential and resumes the same
conversation by its session id, so history is kept, and a refused turn is sent again. The session's
status names the account it runs under. See [multi-engine.md](./multi-engine.md#claude-accounts-and-rotation).

### Tool Management

Add/remove tool permissions at runtime with `updateTools()` (tool: `session_update_tools`), which restarts the session the same way:

```typescript
await manager.updateTools('my-task', {
  allowedTools: ['Bash', 'Read'],
  merge: true, // add to the existing lists
});

await manager.updateTools('my-task', {
  removeTools: ['Bash'], // drop Bash from both lists
  merge: true, // keep the rest of each list
});
```

Without `merge: true` both lists are replaced, so a list you omit is cleared — including on a call that only passes `removeTools`. The busy and resume-id guards of `switchModel()` apply here too.

### Context Management

```typescript
// Compact to reclaim context window
await manager.compactSession('my-task', 'We fixed the auth bug, now working on tests');

// Check context usage
const status = manager.getStatus('my-task');
console.log(`Context: ${status.stats.contextPercent}%`);
```

`contextPercent` is how full the live context is right now — the current turn's
prompt over the window the engine actually enforces — so it rises and falls with
the conversation. A `custom` engine's is the prompt of the last request it reported
over the config's `contextWindow` (200,000 when unset): 0 while the CLI reports no
usage for a request or, on a persistent engine, a turn, and after a `/compact` until
the next turn.
`stats.tokensIn` is the different question of how many input tokens the session
has been billed for in total, which only ever grows.

`compactSession()` runs after any message in flight and returns
`{ ok, trigger, preTokens?, postTokens?, summaryTokens?, note? }`. It runs `/compact` (with the
optional summary) on `claude` and a persistent `custom` engine, the thread's own
compaction on `codex` and `codex-app`, agy's and grok's own, and OpenCode 2's server's.
An engine that compacts in the background (`compactDetailed`) is waited for, and
reports the token counts before and after.
A `claude` session started with `disableSlashCommands` refuses it with an error,
since `/compact` would reach the model as text. On `agy` it runs agy's own `/compact`
as a turn of its own, with slash commands on for that turn whatever the session says
(an agy session with no conversation yet has nothing to compact).

On an engine that cannot compact — `cursor`, OpenCode 1, `acp` — clawo compacts
(`trigger: 'fallback'`): a turn asks the session for a summary of the conversation
(`summary` is added to that request as instructions), the session leaves its
conversation (`ISession.newConversation`: a new Cursor chat, a new OpenCode session,
a new ACP session on the same agent process), and the next send starts the new
conversation with the summary in front of its message. The session's stats carry
on. `preTokens` is the context the engine last reported and `summaryTokens` the
summary's output tokens; the summary turn has a ledger row (`nodeKind: 'compaction'`).
A failed summary turn returns `ok: false` and leaves the conversation as it was. A
one-shot `custom` engine keeps no conversation between sends, so there is nothing to
compact (`ok: true` with a `note`).

A long-lived session can compact itself: start it with `autoCompactPercent`
(1–99, off by default) and, before each send, the session is compacted first
if `contextPercent` has reached that value, and the send waits until the
compaction is done. Every call in a turn re-reads the
whole context from cache, so cost grows with context size; compacting earlier
trades detail of older turns for cheaper ones. The setting survives a restart
of the server, and a failed compaction never costs the send.

```typescript
await manager.startSession({ name: 'assistant', cwd: '/srv/bot', autoCompactPercent: 85 });
```

`stats.turns` and `stats.turnsSucceeded` are the same kind of distinction.
`turns` counts turns that reached the engine, whatever their outcome, including
the ones that then failed. `turnsSucceeded` counts only the ones the engine
reported as successful, and it is one per send on every engine.

**The two are only comparable on the one-shot engines.** There `turns` is also
one per send, so the difference between them is the failure count. On `claude`
and a persistent `custom`, `turns` counts `user` events — and the CLI emits one
per tool-result batch as well as the prompt echo, so a send that used eight tools
counts nine. Compare `turnsSucceeded` against the number of sends there, never
against `turns`.

Which outcome counts as a success is the engine's own verdict, not the exit
code's: `codex` fails a turn that emits `turn.failed` while exiting 0, `agy`
requires a `SUCCESS` status, a zero exit _and_ a non-empty reply (it can report
success and then die in cleanup), `codex-app` requires `status: 'completed'` so a
turn cancelled through `interrupt()` does not count, an `acp` agent must end the
turn with the stop reason `end_turn`, `opencode` refuses a turn on purpose when
read-only enforcement did not load, and the legacy `gemini` engine succeeds on
exit 53 because its turn limit resolves.

**A succeeded turn is not a turn that did the work.** When the engine refuses a
tool call it usually does not fail the turn. On Claude Code with
`--permission-prompts none` — which a session gets whenever no prompt tool is
configured — a turn asked to write a file came back `subtype: 'success'`,
`is_error: false`, with the refused Bash call listed in the result event and no
file on disk. It counts in `turnsSucceeded` and sets no `error`. The refused calls
reach the caller as `permissionDenials` on the send result; read that before
treating a successful turn as work done.

The run ledger's `ok` reads this same counter, so a turn cannot be a failure on
`/v1/sessions` and a success in `clawo runs`.

### Cost Tracking

```typescript
const cost = manager.getCost('my-task');
console.log(`Model: ${cost.model}`);
console.log(`Input: $${cost.breakdown.inputCost.toFixed(4)}`);
console.log(`Output: $${cost.breakdown.outputCost.toFixed(4)}`);
console.log(`Total: $${cost.totalUsd.toFixed(4)}`);
```

## Multi-Model Proxy

Built-in format translation lets Claude Code CLI talk to non-Anthropic models:

- **Anthropic ↔ OpenAI** bidirectional message/tool conversion
- **Streaming SSE** format conversion
- **Gemini** schema cleaning (removes unsupported JSON Schema keys)
- **Gemini** thought signature caching (round-trip thinking)
- Auto-detect provider from model name patterns

A `claude` session started with a non-Claude model and no `baseUrl` starts the proxy on a local port and points the session at it, unless `CLAWO_CLAUDE_GATEWAY=1` says the caller's own gateway serves that model (see [Multi-Engine](./multi-engine.md)). Configuration is in the proxy section of [Multi-Engine](./multi-engine.md); see [`src/proxy/`](https://github.com/Enderfga/claw-orchestrator/tree/main/src/proxy) for implementation details.

## Circuit Breaker

SessionManager tracks consecutive failures per engine type. After 3 consecutive start failures for an engine, a circuit breaker opens with exponential backoff (1s × 2^(n-1) after the n-th consecutive failure, capped at 5 minutes). During backoff, new session creation for that engine is rejected with a descriptive error.

- Resets on successful session start
- State visible in the `health()` response (the `sessions_overview` tool) under `circuitBreakers`
- Constants: `CIRCUIT_BREAKER_THRESHOLD` (3), `CIRCUIT_BREAKER_BACKOFF_BASE_MS` (1s), `CIRCUIT_BREAKER_MAX_BACKOFF_MS` (5 min)

## Orphaned Process Cleanup

If the process that owns the sessions exits without stopping them, their engine processes can outlive it. When a session starts, SessionManager records the PID of its engine process in `~/.openclaw/session-pids.json`, together with its own PID, and cleans up on startup:

1. Reads the PID file left by earlier runs
2. Skips entries whose owning SessionManager is still alive, and old-format entries that name no owner
3. For each remaining PID, checks if the process is alive (`kill -0`)
4. Verifies the process started when the recorded one did, so another process that got its PID later, the user's own agent CLI included, is left alone. Without a recorded start time (an entry of an earlier version, or a system whose `ps` does not say), the command line must be the recorded one or name a known engine binary — `claude`, `codex`, `agy`, `grok`, `cursor-agent`, `opencode`, or the legacy `gemini` / `agent`
5. Sends SIGTERM to the process group and the process, then SIGKILL after 3 seconds
6. Rewrites the PID file without the stale entries

The one-shot engines have no process running when a session starts, so they have no PID to record. ACP agents and persistent custom engines are recorded and cleaned up like the others.

## Stats & Monitoring

Session stats are `manager.getStatus(name).stats`, surfaced through `coding_session_status`.

Claude Code–specific stats:

| Field                 | Type                                   | Description                                                                                                                               |
| --------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `retries`             | number                                 | Total API retries that occurred during the session (present on every engine; only Claude Code reports retries)                            |
| `lastRetryError`      | string \| undefined                    | Error category of the most recent retry (e.g. `overloaded`, `rate_limit`), or its HTTP status when the CLI gives no category              |
| `pluginErrors`        | `Array<{plugin, reason}>` \| undefined | Plugins that failed to load due to unmet dependencies, captured from the `system/init` event. `undefined` when no plugin errors occurred. |
| `refusalFallbacks`    | number \| undefined                    | Turns the model refused and the CLI re-ran on another model (`system/model_refusal_fallback`). `undefined` when none happened             |
| `lastRefusalFallback` | `{from, to, category?}` \| undefined   | The most recent of those: the refusing model, the model that re-ran the turn, and the refusal category when the CLI reports one           |

### `system/api_retry` events

When Claude Code CLI performs an API retry (transient errors, overload, etc.) it emits a `system` event with subtype `api_retry`. The plugin parses these events and increments `retries` / updates `lastRetryError` in the session stats. These events are also visible in the session event history returned by `session_grep`, which holds the session's last 100 events.

```typescript
const status = manager.getStatus('my-task');
console.log(`Retries so far: ${status.stats.retries}`);
if (status.stats.lastRetryError) {
  console.log(`Last retry reason: ${status.stats.lastRetryError}`);
}
```

## ISession.pid

All session engine classes expose an optional `pid` readonly property, providing the OS process ID of the underlying CLI subprocess. Returns `undefined` when no process is running — on the one-shot engines, between sends. SessionManager reads it for [orphan cleanup](#orphaned-process-cleanup) and does not expose it; read it from an engine class you construct yourself:

```typescript
import { PersistentClaudeSession } from '@enderfga/claw-orchestrator';

const session = new PersistentClaudeSession({ name: 'probe', cwd: '/path/to/project', permissionMode: 'acceptEdits' });
await session.start();
console.log(session.pid); // e.g., 12345
```

## Verifying what a session did

A plain session leaves no verdict — it ran, and nothing checked the result. To
check it, hand `verify_run` a contract and the directory:

```jsonc
verify_run({
  cwd: "/repo",
  contract: { checks: [{ type: "command", cmd: "npm", args: ["test"] }] }
})
```

For work that should be checked as part of running it, use a workflow instead —
see [`workflow.md`](./workflow.md).
