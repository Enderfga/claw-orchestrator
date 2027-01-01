# Multi-Engine

Claw Orchestrator supports multiple coding CLI engines behind a unified `ISession` interface. Each engine manages its own subprocess, event stream, and cost tracking independently.

## Architecture

```
SessionManager
├── engine: 'claude'    → PersistentClaudeSession
│   └── Wraps: claude CLI (stream-json protocol, persistent subprocess)
├── engine: 'codex'     → PersistentCodexSession
│   └── Wraps: codex exec --sandbox workspace-write --json (per-message spawning)
├── engine: 'codex-app' → PersistentCodexAppServerSession
│   └── Wraps: codex app-server --listen stdio:// (long-running JSON-RPC; required for /goal)
├── engine: 'agy'       → PersistentAgySession
│   └── Wraps: agy -p (Google Antigravity CLI, per-message spawning, stream-json output)
├── engine: 'grok'      → PersistentGrokSession
│   └── Wraps: grok -p --output-format streaming-json (xAI Grok Build, per-message spawning)
├── engine: 'cursor'    → PersistentCursorSession
│   └── Wraps: cursor-agent -p --output-format stream-json (Cursor Agent, per-message spawning)
├── engine: 'opencode'  → PersistentOpencodeSession
│   └── Wraps: opencode run --format json, message on stdin (per-message spawning)
├── engine: 'acp'       → PersistentAcpSession
│   └── Wraps: any Agent Client Protocol agent on stdio (long-running, one ACP session)
├── engine: 'a2a'       → PersistentA2aSession
│   └── Talks to: a remote Agent2Agent (A2A 1.0) agent over HTTP (JSON-RPC, one context)
└── engine: 'custom'    → PersistentCustomSession
    └── Wraps: any CLI via user-provided CustomEngineConfig
```

The `gemini` engine is legacy: still wired for existing callers, not documented as an option
(see the note under [Antigravity](#google-antigravity-engine-agy)).

### At a glance

| Engine      | Process                             | How the conversation carries over                                       | Where cost comes from                                                  |
| ----------- | ----------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `claude`    | one long-running `claude -p`        | the live process; `--resume <id>` when a session is restarted           | the CLI's own `total_cost_usd` (registry estimate in proxy mode)       |
| `codex`     | one `codex exec` per send           | `codex exec resume <thread_id>`                                         | registry price × reported tokens                                       |
| `codex-app` | one long-running `codex app-server` | the live thread; `thread/resume` when a session is restarted            | registry price × reported tokens                                       |
| `agy`       | one `agy -p` per send               | `--conversation <id>`                                                   | registry price × reported tokens                                       |
| `grok`      | one `grok -p` per send              | `--resume <sessionId>`                                                  | grok's own `total_cost_usd`                                            |
| `cursor`    | one `cursor-agent -p` per send      | `--resume <chatId>`                                                     | registry price × reported tokens, for the model id each turn was given |
| `opencode`  | one `opencode run` per send         | `--session <id>`                                                        | opencode's own `step_finish` cost (registry estimate when none)        |
| `acp`       | one long-running agent process      | one ACP session; `session/resume` or `session/load` on restart          | what the agent reports (estimated from `pricing` when it reports none) |
| `a2a`       | none here: a remote agent over HTTP | the agent's A2A context (`contextId`), sent with every message          | what the agent reports; estimated from the text when it reports none   |
| `custom`    | persistent, or one process per send | persistent: the live process (`args.resume` on restart); one-shot: `args.resume` with the session id the CLI reported | the CLI's own cost when it reports one, else registry price × reported tokens (see `pricing` below) |

## Supported Engines

### Claude Code (`engine: 'claude'`)

Default engine. Long-running subprocess with streaming JSON I/O. Tested with Claude Code CLI **2.1.358**.

On Windows, Claude Code and persistent custom engines start as attached child processes with piped JSON I/O.

- Persistent multi-turn conversations
- Real-time streaming (text, tool_use, tool_result, system events)
- Session resume via `--resume`
- Cost is the CLI's own `total_cost_usd`, which prices cache writes. It is a running total for the
  process, so spend advances by the difference between reports. The registry estimate is used
  instead in proxy mode (the CLI is told it runs `opus`) and for the first turn of a process started
  with `--resume`, whose first report includes the spend of the turns it resumed
- Cross-session peer messaging (`crossSessionInbound`): this session's policy for messages from
  other Claude Code sessions on the same machine — `accept` delivers them, `hold` waits for approval
  in that session's terminal, `refuse` rejects them. It is a settings key, passed through
  `--settings`. Set it explicitly on orchestrated sessions: when it is unset, the CLI holds messages
  whenever the two sides' permission modes differ, so a message can wait for approval in a terminal
  nobody is watching. A user-level `~/.claude/settings.json` value may take precedence over the
  per-session one.
- Hook lifecycle events (`includeHookEvents`), subagent output forwarding (`forwardSubagentText`), permission delegation (`permissionPromptTool`), prompt cache optimization (`bare` + `excludeDynamicSystemPromptSections` + `enablePromptCaching1H`), debug control, `--from-pr` resume, and MCP channel subscriptions
- `--permission-prompts none` is passed whenever no `permissionPromptTool` is configured. The
  session has no TTY and no prompt tool, so a tool call the permission mode does not already decide
  is denied (the model sees the denial and can adapt) instead of waiting until the turn timeout.
  With a prompt tool configured, the CLI's default (`host`) is kept so the tool is asked
- `restricted` → `--restricted`: removes the command- and code-running tools and `WebFetch` from
  the session, and ignores user/project/local settings files (including CLAUDE.md). It is separate
  from `sandboxMode: 'read-only'`, which maps to plan mode (a swarm's read-only coordinator, also one started in
  `plan`, runs `dontAsk` instead, since plan mode waits for an approval: with `--tools
  Read,Grep,Glob,WebFetch,WebSearch`, no shell, subagents or workflows, `--strict-mcp-config` with only clawo's own
  server, no `allowedTools` and no `ultracode`, since under `dontAsk` a tool an allow rule names runs whatever it does)
- `sandboxMode: 'workspace-write'` → Claude Code's own sandbox, through `--settings`: `{"sandbox": {"enabled": true,
  "failIfUnavailable": true, "autoAllowBashIfSandboxed": true, "allowUnsandboxedCommands": false}}`, replacing a
  `sandbox` key of the session's `settings`. Measured on 2.1.353, headless: a command runs unasked inside it; a write
  outside the working directories (its temporary directory aside) fails with `Operation not permitted`, also for a
  command an allow rule names; the network is refused, so `clawo` commands from its shell do not reach clawo (the
  session delegates by its MCP tools, and `clawo msg` there says to write a `<new-forum-post>` block instead); a
  compound `git` command asks for approval and is refused. A machine where the sandbox cannot start refuses the
  session. The file tools are held by the permission mode: `acceptEdits` edits only in the working directories
- A plan-mode turn's plan is part of its reply. In plan mode (a read-only session, a session started
  in `plan`, or a `plan` send) the model writes its answer to the CLI's plan file with `Write` or
  `Edit` and ends with a short summary; headless, it has no `ExitPlanMode` to hand the plan over
  (measured on 2.1.337). When the turn wrote that file, clawo reads it with the `get_plan` control
  request and puts it ahead of the reply, so a fan-out agent's or a council seat's output holds the
  whole answer. A plan an earlier turn left, or one the turn did not write, is not added; a plan over
  200,000 characters is cut, and the reply says where
- `dangerouslySkipPermissions` → `--dangerously-skip-permissions`, never beside plan mode: Claude Code
  resolves the flag to `bypassPermissions` ahead of `--permission-mode`, so a read-only or `plan`
  session would run with every permission bypassed
- `settingSources` → `--setting-sources`, comma-joined: the settings files to load (`user`,
  `project`, `local`). An empty list is passed as `''` and loads none of them, so the user's MCP
  servers, plugins, model and env are not loaded; `settings` still applies. Another value is
  refused at start
- `strictMcpConfig` → `--strict-mcp-config`: only the servers of `mcpConfig` and `mcpServers`; with
  neither, no MCP servers at all
- `mcpServers` → one more `--mcp-config`: a file of the session's own (`<tmp>/claw-claude-mcp-*/mcp.json`,
  readable by its owner only, removed when the session stops, its process ends, its start fails or the
  clawo process exits) in Claude
  Code's own `{"mcpServers": {…}}` format, beside the `mcpConfig` files, and `mcp__<name>` added to
  `--allowed-tools` for each server unless `disallowedTools` names it. Measured on 2.1.332: under
  `--permission-prompts none` an MCP tool no rule allows is denied. In plan mode (`sandboxMode:
'read-only'`) Claude Code runs only the tools a server marks `readOnlyHint`, rule or not. Under
  `dontAsk` a rule runs a tool whether it writes or not, so an orchestrated session's planner under
  `dontAsk` gets no `mcp__<name>` rules
- `pluginDir` → one `--plugin-dir` per entry: local plugin directories or `.zip` files, loaded for
  this session only
- `systemPromptSnapshot` → `--system-prompt-snapshot on|off`. With `on`, the CLI's default
  except under `bare`, the system prompt is recorded on the conversation's first request and sent
  as recorded on every later request and resume until the conversation is compacted: a session
  resumed with a different `appendSystemPrompt` keeps answering to the old one. `off` renders the
  prompt on every request, so the new one takes effect, including on a conversation that began
  with a recorded prompt
- `appendSubagentSystemPrompt` → `--append-subagent-system-prompt` (a flag `claude --help` does
  not list): standing instructions for the subagents the session starts
- `autoCompactWindow` → `--autocompact`: the CLI's own auto-compaction window, `auto` or a whole
  token count of at least 100000. It applies inside a turn, unlike `autoCompactPercent`, which
  compacts between turns. Anything else is refused at start; the CLI reads 100 to 1000 as
  thousands, so `200` is refused rather than taken as 200k
- `disableSlashCommands` → `--disable-slash-commands`: messages go in as text, with no skill or
  slash command expanded. That includes `/compact`: `compact()` then fails instead of sending it,
  and `autoCompactPercent` cannot compact the session (each attempt is logged as a failed
  auto-compact)
- `chrome: true` → `--chrome`; otherwise `--no-chrome`, so Claude in Chrome stays off even where
  the user has it on by default
- `sessionName` → `-n <name>`: the conversation's display name, which `--resume <name>` also
  accepts
- `images` on a send go in the stream-json user message as base64 `image` content blocks, media
  type from the file extension, ahead of the text block, which keeps the plan prefix. A file that
  cannot be read fails the send before the turn starts
- Fork subagent (`forkSubagent`), tool search (`enableToolSearch`), OpenTelemetry logging toggles (`otelLogUserPrompts`, `otelLogRawApiBodies`), the `xhigh` effort tier, and `stats.pluginErrors` capture — see [SKILL.md](../SKILL.md#claude-engine-options) and [tools.md](./tools.md)

```typescript
await manager.startSession({
  name: 'claude-task',
  engine: 'claude', // default, can omit
  model: 'opus',
  cwd: '/project',
});
```

#### Claude Code features through clawo

Most of what a Claude session can do beyond a plain message goes through stream-json control
requests, which the CLI answers in milliseconds, between turns or during one, without starting a
turn and without restarting the process.

| Feature                              | How clawo reaches it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Commands, skills, custom commands    | `session_command list` reads the `initialize` control request: every slash command, skill (`source: skill`), plugin skill (`plugin`) and `.claude/commands` command (`custom`), with its description and argument hint. `session_command run` sends `/name args` as a message. A name the CLI has no command for is refused, since the CLI would pass it to the model as a paid turn. Aliases (`review`, `cost`) run.                                                                                                                                                                                                       |
| Commands the CLI answers itself      | `/usage`, `/context`, `/model`, a bare `/goal`, `/mcp` and the like end in a result with `local_command` set and no model turn. Such a result keeps the context size the last turn left, does not count in `turnsSucceeded` or `turns`, has no ledger row, and is not recorded for a handoff (`localCommand: true` on the send result). A forked skill such as `/code-review` is reported the same way by the CLI but runs a model: it is counted as a turn, with its spend, and leaves the context size alone.                                                                                                             |
| Effort                               | Per send and `POST /session/effort` set `apply_flag_settings {effortLevel}` (`ultra` → `max`; `auto` clears it, since the CLI ignores `auto` there). A per-send effort is put back after its turn. The `ultrathink` keyword is not sent: on 2.1.332 it raises nothing (`ultrathink_available: false`).                                                                                                                                                                                                                                                                                                                      |
| Model                                | `session_switch_model` uses `set_model` in place (`live: true`), with no restart and no MCP or plugin reload. `model` on `session_send` runs that turn on another Claude model and switches back after it; a refused model fails the send. A model of another provider (the proxy) still restarts the session.                                                                                                                                                                                                                                                                                                              |
| Plan per send                        | `plan: true` runs the turn under `set_permission_mode plan` and returns to the session's mode after it, with the planning instruction ahead of the message. The CLI writes the plan to its plans directory; the reply carries it ahead of the turn's own text, and `session_command run get-plan` reads it back.                                                                                                                                                                                                                                                                                                            |
| Compaction                           | `session_compact` sends `/compact` and returns `{ok, preTokens, postTokens, trigger}` from `system/compact_boundary`; `ok: false` with the CLI's reply when nothing was compacted. The context size becomes the size after compaction, including after a compaction the CLI runs itself inside a turn (`stats.compactions` counts both).                                                                                                                                                                                                                                                                                    |
| Side question                        | `session_aside` uses `side_question`: answered from the conversation's context, nothing added to it, possible while a turn runs. Its spend shows in the next result's running cost.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Rewind                               | `session_rewind` uses `rewind_conversation` to the message that started the first dropped turn (`turns`, counting this session's model turns, or `messageId`); with `files`, `rewind_files` restores the files changed since. File checkpoints are on (`CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1` unless the environment sets it); a files rewind is checked with a dry run before anything changes.                                                                                                                                                                                                                     |
| Context breakdown                    | `coding_session_status.contextBreakdown` from `get_context_usage`: the categories in the context (system prompt, tools, memory files, skills, messages), read once per result.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Quota                                | `engine_quota` reads the windows of the session's last `rate_limit_event` (one comes with every turn), or `get_usage` before the first turn, which reports them only for a claude.ai login with the profile scope.                                                                                                                                                                                                                                                                                                                                                                                                          |
| Turns the CLI starts itself          | A `/loop` tick or scheduled wakeup is recognised from its `command_lifecycle` start (`wakeup_source`, or an id no message of the session has), a finished background workflow or task from its `origin`. Neither answers a waiting send nor counts as its success; each is an engine turn (`coding_session_status.engineTurns`, a ledger row with `origin: engine`). `/loop` runs until it is cancelled or the session stops.                                                                                                                                                                                               |
| ultracode                            | `ultracode: true` adds `Workflow` to `--allowed-tools` (unless `disallowedTools` names it, or in plan mode), since the default spawn denies a tool nobody can approve. `session_command run ultracode on` (or `off`) toggles it in a live session, allowing `Workflow` when on.                                                                                                                                                                                                                                                                                                                                             |
| Background work                      | A Workflow run or an Agent of the main conversation whose `tool_use_result` has `status: 'async_launched'` counts as background work (`pendingBackground`), tracked by the task ids of `system/task_started` and `system/background_tasks_changed`, until the turn the CLI starts for its `system/task_notification` has ended (measured on 2.1.337). Background shells and monitors do not count. The session stays busy and its workspace held meanwhile, and `awaitBackground` waits for it ([sessions.md](./sessions.md#background-work)). Its sub-agents' requests count toward a live spend cap between turns as well |
| Modes                                | `workflow` runs natively as a turn of a session with `ultracode` (a child with it, when the session has none), `review` as `/code-review <level>` (`/review` is its alias), declared `deep-research` (its launch and a stop at the CLI's own spend cap measured on 2.1.337, a full run not) and `goal` entries are not verified ([sessions.md](./sessions.md#modes))                                                                                                                                                                                                                                                        |
| `fastMode`, `advisor`, `outputStyle` | Session options: `fastMode` and `outputStyle` go in `--settings` (a headless session is refused fast mode without the opt-in; the account and model must allow it, `stats.fastModeState` says what the CLI made of it), `advisor` is `--advisor <model>`, which the CLI ignores when the advisor is less capable than the main model. None writes a settings file.                                                                                                                                                                                                                                                          |

Control requests offered as commands (`source: rpc`, run beside a turn): `mcp-status` (servers,
status, tool names; a server's config, which can hold credentials, is left out), `mcp-reconnect
<server>`, `get-plan`, `background-tasks`, `stop-task <id>`, `ultracode on|off`, `applied-settings`
(the model, effort, advisor and ultracode in force; the merged settings, which can hold the
session's credential, are not returned), `permission-rules`, `hooks-listing`, `export-conversation`,
`workspace-diff`.

Not run through `session_command`: `/config` (writes the user settings file; use `settings`),
`/output-style <style>` (writes the project's `.claude/settings.local.json`; use `outputStyle`),
and the commands that need a person (`needsHuman`): `/focus`, `/doctor`, `/import`,
`/usage-credits`, `/design`, `/design-consent`, `/design-revoke`, `/auto-mode-setup`. Commands the
CLI itself refuses headless (`/help`, `/status`, `/btw`) have the control requests above as their
headless form. `fork_conversation` is refused by the CLI (it needs a remote-control server), so a
fork is still a new process with `--resume --fork-session`.

#### Claude accounts and rotation

One server can run Claude sessions under several Claude accounts, and move a session to another
account when one reaches its usage limit. Every account keeps the one Claude Code configuration
directory, so skills, hooks, settings and conversation transcripts are shared, and a conversation
continues under another account by its own session id. Every Claude process runs with
`CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` unless the environment sets it: since 2.1.341 print mode refuses to
resume a session another account or an API key started without it, which would also stop a session
resumed after the user switched logins. Accounts are listed in
`~/.claw-orchestrator/claude-accounts.json` (`CLAWO_CLAUDE_ACCOUNTS` relocates it):

```json
{
  "accounts": {
    "team": { "kind": "oauth" },
    "max": { "kind": "oauth", "tokenCommand": ["security", "find-generic-password", "-s", "claude-max", "-w"] },
    "payg": { "kind": "apiKey", "tokenEnv": "ANTHROPIC_BACKUP_KEY" },
    "gateway": { "kind": "gateway", "baseUrl": "http://127.0.0.1:8080" }
  },
  "rotation": ["team", "max", "payg", "gateway"],
  "default": "auto",
  "switchAt": 0.95
}
```

- **Kinds.** `oauth` is a subscription token from `claude setup-token`; `apiKey` an Anthropic API key,
  billed per use; `gateway` an Anthropic-compatible endpoint (`baseUrl`) with its own auth token, plus
  any environment it needs (`env`). A gateway on another host must use https; plain http is accepted
  only on this machine (`localhost`, `127.0.0.0/8`, `::1`).
- **The file is trusted like your Claude Code settings.** It names commands the server runs and
  endpoints it sends credentials to, so the server reads it only when it belongs to the server's user
  and neither group nor others can write it (`chmod 600`); otherwise sessions that need it fail to
  start, naming the file. While a file the server has read before cannot be read (an edit half saved), it goes on
  with the accounts it last read and logs a warning.
- **Credentials** come from the server's own environment, `tokenEnv` (default
  `CLAWO_CLAUDE_TOKEN_<NAME>`), or from the stdout of `tokenCommand`, an argv run without a shell. A
  session is never started on another login when an account's credential is missing; the start fails
  and names the source. The credential reaches the CLI in a `--settings` file with mode 0600 in a
  private directory, removed when the process ends, when the server exits, or, after a crash, by the
  next server: a `--settings` value outranks the `env` of the user's settings file, which in turn
  outranks the process environment. The other kinds' variables are set to neutral values in the same
  file, so a gateway or token configured in the user settings does not win over the account.
- **Choosing.** `claudeAccount` on `session_start` names an account, or `auto` for the first available
  account in `rotation`; `default` applies the same to sessions that name none, and without it they
  use the CLI's own login. An account runs a Claude model against the account's own endpoint, so it
  cannot be combined with `baseUrl`, a non-Claude model (served through the built-in proxy) or
  `CLAWO_CLAUDE_GATEWAY`; the default simply does not apply to such sessions. The session's status
  reports the account it runs under (`claudeAccount`).
- **Rotation.** A session on an account in `rotation` moves to the next available one, in rotation
  order, when the account refuses a turn (`usage_limit_reached`), and the turn is sent again on the
  same conversation, at most once per account. It also moves before a turn once any of the account's
  usage windows has reached `switchAt`, as reported by the CLI after every turn, but not while background work its
  turns launched is running, which would end with the process; when a refused turn moves such a session, the
  result's `backgroundLost` says how much work ended. A refused account is
  skipped until its window resets, and the server shares this across its sessions. An account outside
  `rotation` never moves. A Claude Code goal (`clawo goal --claude-account auto`, `claudeAccount` on a goal
  node) moves the same way when the account refuses one of its turns, and goes on at once instead of waiting
  for the limit to reset. A session started with `noSessionPersistence` keeps no transcript to
  resume, so it does not move either: its turn fails with the limit.

### OpenAI Codex (`engine: 'codex'`)

Wraps the `codex exec` subcommand. Each `send()` spawns a new process. Tested with `codex` CLI **0.180.0**.

- Non-interactive execution via `codex exec --sandbox workspace-write --skip-git-repo-check --json`
- No approval is ever asked: every `codex exec` run of clawo's (`exec`, `exec resume`, `exec fork`, `exec review`, `codex_resume`, `codex_review`) passes `-c approval_policy="never"`, and the sandbox mode is the boundary. Up to 0.172 `codex exec` forced that itself; from 0.174 it takes the user's configured approval policy and reviewer. Measured on 0.174.0: with `approval_policy = "on-request"` and `approvals_reviewer = "auto_review"` configured, a read-only run asked for escalation, was approved and wrote a file; with `never` it is refused in the sandbox and asks nothing
- Real `usage` from the `turn.completed` JSON event (input, output, cached, reasoning tokens; the reasoning tokens are a part of `output_tokens`, as in the Responses API, so they are not added to it again). **These are cumulative over the thread, not per turn**, so they replace the session totals rather than being added to them; subtracting consecutive values gives one turn's prompt. A turn that ends with no `turn.completed` (interrupted, stopped at a spend cap, timed out, failed) is billed as it ends from the newest totals the thread's rollout recorded, a lower bound that the next `turn.completed` brings up to date; an `--ephemeral` thread has no rollout to read
- `contextPercent` is the per-turn prompt measured against **codex's own context limit** (`model_context_window`, read from the thread's rollout file), not the model's published window in the registry. Resuming a thread also seeds the token baseline from the rollout, so the first send does not count the whole thread history as one prompt. This is best-effort: an unreadable or `--ephemeral` thread falls back to the registry window
- `item.completed` parsing distinguishes `reasoning` / `todo_list` (logged, not counted) from real tool items (`command_execution`, `file_change`, `mcp_tool_call`, `web_search`, which increment `toolCalls`; a non-zero `command_execution.exit_code` increments `toolErrors`)
- Reasoning effort: the engine-agnostic `effort` maps to `--effort <level>` (`-c model_reasoning_effort=<level>` before Codex 0.180) for `low|medium|high|xhigh|max|ultra`; `auto` passes nothing. Only those levels are passed, because codex does not validate `-c` values at spawn: an unlisted one would fail at the API rather than at the command line. A send's own `effort` applies to that turn's process only
- Per-send model (`perSendModel`): `session_send` `model` → `--model` for that turn's process only, billed at that model; the next turn goes back to the session's. `session_switch_model` and effort switches are live (`live: true`): each turn is a new process, so nothing restarts
- Plan mode: `codex exec` has none, so `plan: true` on a send (or `turnCommand: "/plan"` on the session) puts the planning prefix the Claude and custom engines use in front of the message
- Sub-agents (on by default; proactive at effort `ultra`) are threads of their own, and `turn.completed` reports the main thread's usage only. After each turn the session reads the sub-agents' ids from the thread's rollout (`SubAgentActivity.agent_thread_id`) and each sub-agent's total from its own rollout, and adds them to the session's usage, priced at the sub-agent's model. An `--ephemeral` thread writes no rollouts, so its sub-agents go uncounted. A thread taken up with `resumeSessionId` or a fork is billed from the totals its rollout already holds when the session takes it up, the sub-agents it started before included, so the session's tokens and cost are its own turns'. While a turn runs, the rollouts are read as they grow (each sub-agent's path looked up once), which is what a live spend cap reads mid-turn
- Modes: a `review` mode runs as the app-server's `review/start` (the `review` command, 30 minutes when the caller gives no timeout), the task going in as the reviewer's instructions; measured on 0.172.0. Before the session's first message it runs on a thread started for it (below), and an ephemeral session (`noSessionPersistence`) has no native review: `/review` is refused there, since its reviewer writes no rollout to bill, and `auto` runs the `review` mode elsewhere. A send's own `command` runs as that RPC with the message as its arguments ([sessions.md](./sessions.md#modes)). An agent of a Codex session delegates by its MCP tools; its shell reaches clawo only under `sandboxMode: 'danger-full-access'`, since the sandbox cuts the network
- `appendSystemPrompt`: codex has no system-prompt flag, so it is placed at the top of the first message of each new conversation (a resumed thread already carries it)
- `jsonSchema` → `--output-schema <file>` (written to a temp file, accepted by `exec` and `exec resume`)
- The turn's result is the final message, which codex writes to the file named by `--output-last-message` (a temp file per turn, removed after it is read). The JSON stream carries every agent message of the turn, commentary included ("Running the command." before the answer, with no phase to tell them apart), and those still stream through `onText`; when codex writes no file, the result falls back to all of them
- `images` on a send → one `--image=<path>` per image, before the trailing `-` (accepted by `exec`, `exec resume` and `exec fork`). The `=` form matters: `-i <file>…` takes several values and would read the `-` as one more image
- `codexConfig` → `-c key=value` on every turn (a string value quoted as TOML); `codexFeatures` → `--enable` / `--disable` on every turn; `ignoreRules` → `--ignore-rules`. A `codexConfig` key the wrapper sets itself (`sandbox_mode`, `approval_policy`, `approvals_reviewer`, `model_reasoning_effort`) fails the session at start. From 0.175.0 `-c` takes only the keys Codex already had (a frozen list) and fails the turn on any other (`unknown configuration field … for -c/--config`): set such a key in `config.toml` or a `codexProfile`, or use `codex-app`, whose thread `config` is not checked this way (measured on 0.175.0: the keys the wrapper passes itself, `mcp_servers.*` included, are accepted)
- `mcpServers` → `-c mcp_servers.<name>.command` / `args` (stdio) or `url` / `env_http_headers` (streamable HTTP) on every turn, before the `codexConfig` overrides, so a caller's own `mcp_servers.*` key wins (a later `-c` does). No value of `env` or `headers` is an argument: a stdio server with an `env` is started as `node <launch.mjs> <spec>`, a launcher that reads the command, arguments and env from a spec file readable by its owner only and spawns the server without a shell; each header of a remote server is named in `env_http_headers` by a variable of the Codex process, `CLAWO_MCP_SECRET_<server>_<header>` (the places of the server and the header), which holds its value. The files are removed when the session stops or the clawo process exits. Each server also gets `default_tools_approval_mode="approve"`: under the `never` approval policy codex otherwise fails every MCP call ("MCP tool call requires approval"). A read-only session gets `"writes"`, which runs only the tools a server marks read-only and refuses the others. Codex has no SSE transport, so an SSE server fails the session at start. Codex sets these keys in a table of the same name its configuration already has, keeping that table's other fields (`bearer_token_env_var`, `env`, `enabled = false`, `enabled_tools`), one key at a time or as one inline table alike, so a server named like one `codex [--profile <codexProfile>] mcp list --json` shows in the session's directory (the user's config, the profile's file, a trusted project's `.codex/config.toml`) fails the session at start. The short-lived app-server the session's commands, side questions and compaction use gets the same overrides. Measured on 0.172.0
- `noSessionPersistence` → `--ephemeral` (accepted by `exec` and `exec resume`); `ignoreUserConfig` → `--ignore-user-config`, which stops `$CODEX_HOME/config.toml` from choosing the model for an orchestrated run (auth still resolves from `CODEX_HOME`); `addDir` → `--add-dir` on the first turn only, since `exec resume` rejects it and the resumed thread keeps the roots it opened with
- `codexProfile` → `--profile <name>` (named config profile from `~/.codex/config.toml`), first turn only
- `forkSession` with `resumeSessionId`: the first send runs `codex exec fork <id>`, which starts a new thread holding that thread's history; the session takes the new thread's id from `thread.started` and resumes it from then on. Like `exec resume`, `exec fork` takes no `--sandbox`, `-C`, `--profile` or `--add-dir`, so the sandbox is restated as `-c sandbox_mode="<mode>"`. The fork continues the source thread's cumulative usage, so the source's rollout is the first turn's token baseline
- Project trust: since codex 0.169.0 a run loads a project's own configuration and MCP servers (`.codex/` in the project) only in a directory codex trusts, whatever the sandbox mode; the user's `~/.codex/config.toml` applies everywhere. The wrapper does not pass `--trust`, which saves the trust for every later run. Trust a project once with `codex exec --trust` or under `[projects]` in `~/.codex/config.toml`
- `--worktree` is not passed. With it, codex writes the turn's edits to `~/.codex/worktrees/<hash>/<repo>` instead of the session's `cwd`, while acceptance contracts, evidence diffs and the baseline change set all read the session's `cwd`. Council's per-agent git worktrees cover the isolation use case
- Continuity: the `thread_id` from the first turn's `thread.started` event is captured and reused via `codex exec resume <id>` for later sends, so the model sees prior turns. The id is persisted too, so a restarted session (and `resumeSessionId`) resumes the same thread
- `sandboxMode` maps to `--sandbox <mode>` on the first turn (default `workspace-write`). A resumed thread does not keep it, and `codex exec resume` rejects `--sandbox`, so the policy is restated as `-c sandbox_mode="<mode>"` on every resumed turn
- Working directory passed via `-C` on the first turn
- Model: with no `model`, codex runs its own default — the `model` in `~/.codex/config.toml` if set. Cost is then priced as the model codex reports it ran (the rollout's `turn_context`; `thread/start` on `codex-app`), and as `gpt-5.5` only when that cannot be read. Cached reads are inside codex's `input_tokens`, so they are taken out and priced at the cached rate
- Requires `codex` CLI >= 0.119 (for `exec resume`): `npm install -g @openai/codex`
- The prompt is sent on stdin (`codex exec … -`), never on the command line.
- **Windows:** the npm `.cmd` shim launches through `src/engine-spawn.ts` (cross-spawn), which escapes the remaining arguments for `cmd.exe`. Because the prompt is on stdin it arrives unchanged, newlines and quotes included. A timed-out turn ends the whole process tree (`taskkill /T /F`), not only `cmd.exe`.
- **Image generation**: ask for an image (or use its `$imagegen` skill) and Codex generates it with its built-in
  tool (the `image_generation` feature, on by default) and saves it under
  `$CODEX_HOME/generated_images/<thread_id>/`. `codex exec --json` reports no event for it, so the
  adapter lists the files the turn added there and returns them as `images` on the send result
  (`codex-app` reads them from the `imageGeneration` item, with the revised prompt). It uses the
  account's image-generation allowance. An animated GIF needs Codex's `image_generation_animation` feature,
  under development and off by default: `codexFeatures: { enable: ['image_generation_animation'] }` (both Codex
  engines pass it as `--enable`). With it the tool saves the frames as one image (a 3×3 sheet on 0.175.0), and
  that sheet is what `images` lists; the agent cuts it into the GIF in the working directory with its shell, so a
  session that may not run commands gets the sheet only.
- **Through a short-lived app-server.** What `codex exec` cannot do runs on a `codex app-server` started for the
  job, with the session's `codexConfig`, `codexFeatures` and effort, that loads the thread (`thread/resume`) and
  is stopped when the job ends; the next `codex exec resume` goes on from what it left in the rollout. While a job
  that works on the thread runs (a review, a compaction, a side question, a rewind, `inject`, `shell`), the session
  is busy and its `pid` is that app-server's; `session_interrupt` and `session_stop` close the server, which ends
  the job, and a spend cap can stop a review mid-way, its reviewer's rollout being read as it grows. Each job needs
  the thread (after the first send) and a persisted one (not `noSessionPersistence`), except a review before the
  first message, which runs on a thread started for it (`thread/start`): read-only, in the session's directory and
  model, with `appendSystemPrompt` as its developer instructions. That review is not part of the session's
  conversation, whose own thread starts with its first message:
  - `session_compact` and `autoCompactPercent`: `thread/compact/start`, waiting for the compaction's turn to end.
    Before the first send, or on an ephemeral thread, the outcome is `ok: false` with the reason, and no process starts
  - `session_aside`: `thread/sample` after the thread's latest turn (`experimentalApi`); the answer is not added
    to the conversation and uses no tools. Its usage, reported in the response only, is added to the session's.
    Loading the thread appends to its rollout, which a running `codex exec` writes too, so on `codex` an aside
    is refused while a turn runs (on `codex-app` it samples the turn in flight)
  - `session_rewind` (`turns`): `thread/revert`, counting the turns a user message started (a review's and a
    compaction's turns go with the turn before them). Files stay as they are; `files: true` and `messageId` are refused.
    A reverted thread goes on in a rollout file of its own (`rollout-…-<thread_id>_<segment>.jsonl`), which the
    session reads from then on
  - `review` and `inject`, `shell`, `rename`, `memories on|off|summary` below
  - `thread`, `items` and `search` read the stored thread on a short-lived app-server without loading it, so they
    also run while a turn does; `exec`, `threads`, `modes`, `providers` and `requirements` need no thread
- **Commands** (`commandStyle: 'rpc'`; `session_command`). Codex parses slash commands in its TUI only: `codex exec`
  and the app-server's `turn/start` hand `/status` to the model as text (0.172.0), so clawo never sends slash text.
  Each command is the RPC behind it ([the list](#codex-commands)); on `codex`, `ps`, `stop`, `diff`, `queue`,
  `turn` and `implement` are not offered (no live app-server holds the thread, its terminals or its diffs), nor
  `mcp reload` or `skills roots` (each `codex exec` turn is a process of its own that reads its configuration).
  `init` sends Codex's own `/init` prompt
  (it writes `AGENTS.md`), and a skill runs as a turn with Codex's `$name` mention
- `turnCommand`: `/plan` (the planning prefix on every message) or a skill name (`$name` before every message);
  anything else is refused at start
- `engine_quota` (`codex`, `codex-app`): `account/rateLimits/read` on a short-lived app-server (free); a live
  `codex-app` session is asked on its own
- **Does not support `/goal`** — for that, use `engine: 'codex-app'` below

```typescript
await manager.startSession({
  name: 'codex-task',
  engine: 'codex',
  model: 'gpt-5.5',
  cwd: '/project',
  sandboxMode: 'workspace-write', // optional, this is the default
});
```

### OpenAI Codex App-Server (`engine: 'codex-app'`)

Wraps `codex app-server --listen stdio:// --enable goals` as a long-running JSON-RPC subprocess. **Required for `/goal` long-horizon objective support** — Codex's exec subcommand has no goal surface. Goals are stable and on by default since 0.172; `--enable goals` stays for older builds. Tested with `codex` CLI **0.180.0**.

- Long-running subprocess; one `codex app-server` per session
- JSON-RPC 2.0 over stdio with v2 protocol method names (`initialize`, `thread/start`, `turn/start`, ...). `initialize` declares `capabilities.experimentalApi`, which plan mode, `thread/sample`, `thread/settings/update`, `thread/memoryMode/set` and the background-terminal RPCs need
- Real-time streaming via `item/agentMessage/delta` notifications (`item/plan/delta` in plan mode)
- **Sub-agents.** Multi-agent is on by default, and the app-server carries each sub-agent's thread beside the session's: its items, usage and `turn/completed` arrive with the sub-agent's thread id, often before the parent's turn ends. Only the session thread's notifications reach the turn (text, answer, tool counts, `turn/completed`), as `codex exec`'s own client filters them; a send resolves on its own turn's `turn/completed` (the id `turn/start` returned). Each thread's cumulative usage is kept, and the session's is their sum, each thread priced at its own model (`subAgentActivity.model`). A sub-agent's messages are logged
- Cumulative token tracking from `thread/tokenUsage/updated` notifications. The same notification's `last` breakdown and `modelContextWindow` drive `contextPercent`, so it reports live occupancy against the window the server enforces rather than a running total over the model's published window. A compaction reports `last.inputTokens: 0` with the compacted context as `last.totalTokens`, which is then the figure
- Turns no send waits for: a goal loop's turns, a turn whose send timed out. They are counted in `turns` but never in `turnsSucceeded`, and emit `result`; without a goal on the thread they are also `unsolicited_result` (an engine turn in the ledger). With a goal, the goal reports its own spend
- `appendSystemPrompt` → `developerInstructions` and `systemPrompt` → `baseInstructions` on `thread/start` (`baseInstructions` replaces codex's own base prompt). Each reaches the model as a developer message of its own; a resumed or forked thread already carries the ones it was opened with, so they are not sent again
- The turn's result is the agent message the server marks `phase: "final_answer"`, else a plan-mode turn's plan, else the turn's last agent message: the turn's commentary arrives as agent messages too. Every message still streams through `onText`
- The turn's diff (`turn/diff/updated`, the last of the turn) is on its result event as `diff` and answers the `diff` command. Codex reports the edits its patch tool made; a file written by a shell command is not in it
- `noSessionPersistence` → `ephemeral: true` on `thread/start` (an ephemeral thread cannot list its turns, so `codex_rollback` does not work on it, and its reviewer writes no rollout, so `/review` is refused and the session declares no native `review` or `goal` mode); `jsonSchema` → `outputSchema` (the parsed schema) on every `turn/start`, refused at start if it is not JSON
- `images` on a send → `localImage` inputs before the text of `turn/start`
- `addDir` (workspace-write only) → `sandboxPolicy` on every `turn/start`: the policy `thread/start` reported, with the directories added to its `writableRoots`, so the network access and roots the user's config gives are kept. It applies from the first send on; a goal loop started before any send runs without them
- Project trust: `thread/start` with a writable sandbox in a git repository records the project as trusted in the
  user's `~/.codex/config.toml` (0.172.0; `thread/resume` and `thread/fork` do not). A new thread is therefore opened
  `read-only` and given the session's sandbox with `thread/settings/update` before any turn: `dangerFullAccess`, or a
  `workspaceWrite` policy built as codex builds it from `[sandbox_workspace_write]` (the user's configuration for the
  directory, read with `config/read`, under the session's `codexConfig` `sandbox_workspace_write.*` keys). As with
  `codex exec`, a project's own `.codex/` configuration then loads only where the user trusts the project
- `codexConfig` → merged into the thread's `config` on `thread/start`, `thread/resume` and `thread/fork`, beside `model_reasoning_effort`; `codexFeatures` → `--enable` / `--disable` on the `codex app-server` command line, after `--enable goals`. `ignoreRules` fails the session at start: `codex app-server` has no `--ignore-rules`
- `mcpServers` → the same `-c mcp_servers.<name>.…` overrides as on `codex`, approval mode included, on the `codex app-server` command line, so the thread, a resume or fork of it, and the goal loop's turns all have them (measured on 0.172.0). No SSE, and no name `codex mcp list --json` shows, as on `codex`. The launch files go when the session stops, its app-server exits or its start fails (a failed start also stops the app-server), or the clawo process exits
- `item/completed` items that are not messages, reasoning or the plan (`commandExecution`, `fileChange`, `mcpToolCall`, `webSearch`, …) count as `toolCalls`; a `commandExecution` with a non-zero `exitCode` counts as a `toolErrors`. Each tool item streams through `onToolUse` and the `tool_use` event when it starts (`item/started`, or `item/completed` for an item reported only once it is over) and through `onToolResult` and `tool_result` when it completes; a sub-agent thread's items and `thread/shellCommand` are left out
- Reasoning effort: the session `effort` opens or resumes the thread with `config: { model_reasoning_effort }`, so the goal loop's own turns use it too, and each `turn/start` carries `effort` (the per-send override, else the session's), so `setEffort` reaches the next turn. The levels are the same as `codex`'s; `auto` passes nothing. `turn/start`'s model and effort stay on the thread for the turns after it, so a per-send one is undone on the next turn: the session's, else the one the thread opened with
- Per-send model (`perSendModel`): `session_send` `model` → `turn/start` `model` for that turn, billed at that model, restored on the next turn
- Live switches: `session_switch_model` and effort switches go through `thread/settings/update` (`live: true`), with no restart. `auto` has no value to set, so it waits for the next turn
- Plan mode: `plan: true` on a send (or `turnCommand: "/plan"`) → `turn/start` `collaborationMode: { mode: "plan", settings: { model, reasoning_effort } }`. The mode stays on the thread, so the next send without it sends `mode: "default"`. The answer is the `plan` item; a plan turn has no final agent message. `item/tool/requestUserInput` in plan mode is answered with an error like every server request
- `model/rerouted` moves the billing to the model the server rerouted the thread to; `warning`, `configWarning`, `deprecationNotice` and `guardianWarning` go to the log; `hook/started` / `hook/completed` are logged, and emitted as `event` with `includeHookEvents`
- `sessionName` → `thread/name/set` after the thread opens (the TUI's `/rename`)
- Goals through the typed RPCs `thread/goal/set` / `get` / `clear`: setting an objective starts the server's own turn loop, which runs until the goal is `complete`, `budgetLimited`, `blocked`, `usageLimited` or `paused`. Each change arrives as `thread/goal/updated`. The `codex_goal_*` tools wrap these; the kernel's `goal` node drives them for unattended runs ([workflow.md](./workflow.md#goal))
- `error` notifications are read as `{ error: { message, codexErrorInfo }, willRetry }`. The session keeps the last one (`lastError`, with `codexErrorInfo` as a name such as `serverOverloaded`) and emits it as `codex:error`; an error notification never throws when nothing listens for errors
- v2 RPC tools (Codex 0.137): `codex_interrupt` (`turn/interrupt`), `codex_steer` (`turn/steer`, including into a turn the goal loop started), `codex_fork` (`thread/fork`), `codex_rollback`, `codex_models` (`model/list`), `codex_thread_list` (`thread/list`). A `turn/completed` with `status: 'failed'` rejects the turn and increments `toolErrors`.
- `codex_rollback` and `session_rewind` (`turns`): codex 0.171 removed `thread/rollback`. The session lists the newest turns (`thread/turns/list`, newest first), counts the ones a user message started, and reverts the thread to before the oldest of N of them (`thread/revert`). A review's turn and its reviewer's inner turn, and a compaction's turn, have no start boundary to revert to (0.172.0 refuses one), so they go with the turn before them. This changes the conversation history only; files the dropped turns edited stay as they are (`files: true` is refused, as is `messageId`). It is refused while a turn is in flight, and when the thread has fewer than N turns
- `codex_thread_list` passes `sourceKinds: ["cli", "vscode", "exec", "appServer"]`: without it the server lists interactive threads only, leaving out the ones `codex exec` started
- Threads are opened and resumed with `approvalPolicy: "never"`, and a server request the session cannot handle (an approval, a request for user input) gets an error reply at once: nothing here can answer one, and an unanswered request blocks its turn. The sandbox mode is the boundary.
- Thread resume: starting with `resumeSessionId` loads the existing thread via `thread/resume` (with `excludeTurns: true`: the session does not read the history it would return) instead of `thread/start`. With `forkSession` as well, `thread/fork` opens a new thread holding that one's history and the session continues the new thread. The id the session manager stores and replays (model switch, restart) is the app-server's own thread id. A thread resumed with an active goal continues it on its own. An id that `thread/resume` or `thread/fork` rejects falls back to a new thread (logged); the `goal` node refuses that case rather than start the goal over.
- `session_compact` and `autoCompactPercent`: `thread/compact/start`, resolved once the compaction's own turn has ended; a send right after it would otherwise be refused (`ActiveTurnNotSteerable { turn_kind: Compact }`). The compaction's turn is not counted and reports no result; it is refused while a turn is in flight. Codex compacts with its own prompt
- `session_aside`: `thread/sample` after the thread's latest turn, the one in flight included (`allowInProgressTurn`); nothing is added to the conversation and no tool runs. Its usage is in the response only, and is added to the session's. An answer with no text (the model tried a tool) is an error
- `engine_quota`: `account/rateLimits/read` on the session's own app-server
- **Commands** (`commandStyle: 'rpc'`, `session_command`); see [the list](#codex-commands). `review` runs `review/start` on the session's thread (inline, as the TUI's `/review`); its answer is the `exitedReviewMode` review. The reviewer sends no usage while it runs, so its rollout (`"subagent": "review"`, `parent_thread_id` the thread) is read when it ends. `shell` (`thread/shellCommand`, the TUI's `!cmd`) runs unsandboxed whatever the thread's sandbox, so it is offered and run only on a `danger-full-access` session; like a compaction, its turn is no model turn
- `exec` (`command/exec`) runs a command through the platform shell (`/bin/sh -c`, `cmd.exe /c` on Windows) in the
  session's directory and in the thread's own sandbox: the policy `thread/start` or the start-time settings update
  reported, the user's network setting included, with `addDir` writable. On `codex` the policy is built from
  `sandboxMode` with network access off, Codex's default. Nothing reaches the conversation; a timeout is exit code 124
- `queue` drives the thread's message queue (`thread/queue/*`), which Codex keeps with the thread: once the thread
  is idle, after a turn that was not interrupted, the server starts the first queued message as a turn of its own,
  so its result arrives as an engine turn (`coding_session_status` `engineTurns`, a ledger row with
  `origin: "engine"`). A message queued on an idle thread starts at once; between a goal's turns, a queued message
  runs before the goal's next turn. A send while a queued message's turn runs is steered into that turn. A message
  still queued when the session stops runs when the thread is next resumed; `queue start [<id>]` starts one now,
  which an interrupted turn needs (the queue does not move on after an interrupt)
- `turn` (`turn/settings/update`) changes the running turn's model, effort or reasoning summary for the rest of
  that turn; the next turns keep the session's. The rest of the turn bills at the model it switched to. Codex takes
  it only with its `step_model_switching` feature on (under development, off by default in 0.172.0):
  `codexFeatures: { enable: ['step_model_switching'] }`. Codex refuses some model switches within a turn (a model
  with other tool requirements); its reason is passed on
- `implement` (`thread/prepareApprovedPlan`) puts an approved plan in the thread's context, as the output of the
  plan tool, and runs the turn Codex prepares ("Implement the plan."). Given a file instead of text, it is read and
  also named as the plan's attachment, which Codex has the turn read. It needs no turn in flight
- `thread` adds the threads loaded on the session's app-server (`thread/loaded/list`): its own and its
  sub-agents'. `mcp reload` (`config/mcpServer/reload`) rereads the MCP servers' configuration for the next turn;
  `skills roots <dir>...` (`skills/extraRoots/set`) adds skill directories for this app-server only, nothing is
  written to the user's configuration
- A `session_aside` that times out cancels its sample (`thread/sample/cancel`), which would otherwise go on spending
- `turnCommand`: `/plan` or a skill name (the skill as a `skill` input item on every turn); anything else is refused at start
- `clawo goal "<objective>" --check "npm test"` runs the `goal` workflow from the command line: one goal on one thread, then the runtime's own checks, then repair on the same thread ([cli.md](./cli.md#clawo-goal)).

#### Codex commands

`session_command` on `codex` and `codex-app`. Info commands run beside a turn and record no ledger row; the
others wait for the send in flight.

| Command                                                                   | RPC                                                                                                                                     | Turn                 |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `status`                                                                  | `account/rateLimits/read`: plan and windows; `account/read`: how the account signs in (no address or ids)                               | no                   |
| `usage`                                                                   | `account/usage/read`: lifetime and the last 7 days                                                                                      | no                   |
| `model`                                                                   | `model/list`: ids and reasoning efforts                                                                                                 | no                   |
| `mcp [reload]`                                                            | `mcpServerStatus/list`: name, auth, tool count; `reload` (codex-app) `config/mcpServer/reload`                                          | no                   |
| `skills [roots <dir>...]`                                                 | `skills/list` for the session directory; `roots` (codex-app) `skills/extraRoots/set`, this app-server only                              | no                   |
| `hooks`                                                                   | `hooks/list`                                                                                                                            | no                   |
| `plugins`                                                                 | `plugin/installed`                                                                                                                      | no                   |
| `apps`                                                                    | `app/installed`                                                                                                                         | no                   |
| `experimental`                                                            | `experimentalFeature/list`: stage, on/off                                                                                               | no                   |
| `permissions`                                                             | `permissionProfile/list`                                                                                                                | no                   |
| `config`                                                                  | `config/read`: model, provider, sandbox, approval keys, feature flags, MCP server and profile names; nothing that can hold a credential | no                   |
| `memories [on\|off\|summary]`                                             | `memory/status`; `on`/`off` `thread/memoryMode/set` on the thread; `summary` `thread/memory/read`                                       | no                   |
| `rename <name>`                                                           | `thread/name/set`                                                                                                                       | no                   |
| `rollout`                                                                 | the thread's rollout file                                                                                                               | no                   |
| `ps`, `stop [<processId>]` (codex-app)                                    | `thread/backgroundTerminals/list`, `…/clean`, one with `…/terminate`                                                                    | no                   |
| `thread`                                                                  | `thread/read`: name, status, model, directory, Git, rollout; on codex-app `thread/loaded/list`                                          | no                   |
| `items [<turnId> [<itemId>...]]`                                          | `thread/items/list`: the last 20 items, or a turn's; `thread/items/read` for the items named                                            | no                   |
| `search <text>`                                                           | `thread/searchOccurrences`: where the text occurs in the thread's messages                                                              | no                   |
| `threads <text>`                                                          | `thread/search`: full-text search of the local Codex history                                                                            | no                   |
| `modes`                                                                   | `collaborationMode/list`                                                                                                                | no                   |
| `providers`                                                               | `modelProvider/list` (id, name, kind, default) and `modelProvider/capabilities/read`                                                    | no                   |
| `requirements`                                                            | `configRequirements/read`: what an administrator restricts; provider entries by name only                                               | no                   |
| `exec <command>`                                                          | `command/exec` in the session's sandbox and directory                                                                                   | no                   |
| `queue [add \| delete \| update \| reorder \| start …]` (codex-app)       | `thread/queue/*`: each queued message runs as the next turn once the thread is idle                                                     | an engine turn       |
| `turn model=… effort=… summary=…` (codex-app)                             | `turn/settings/update` on the turn in flight (needs `codexFeatures` `step_model_switching`)                                             | no                   |
| `diff` (codex-app)                                                        | the last turn's `turn/diff/updated`                                                                                                     | no                   |
| `compact`                                                                 | `thread/compact/start`                                                                                                                  | not billed as a turn |
| `review [uncommitted \| base <branch> \| commit <sha> \| <instructions>]` | `review/start` inline; on `codex` before the first message, on a read-only thread started for it; refused on an ephemeral session       | yes                  |
| `init`                                                                    | Codex's `/init` prompt as a turn                                                                                                        | yes                  |
| `implement <plan \| plan file>` (codex-app)                               | `thread/prepareApprovedPlan`, then the turn it prepares                                                                                 | yes                  |
| `inject <text>`                                                           | `thread/inject_items`: a user message in the history, no turn                                                                           | no                   |
| `shell <command>` (danger-full-access only)                               | `thread/shellCommand`                                                                                                                   | not a model turn     |
| `<skill>`                                                                 | a turn with the skill (`skill` input on codex-app, `$name` on codex)                                                                    | yes                  |

Not offered, with where clawo has them: `/goal` (`codex_goal_*`, the workflow goal node), `/plan` (`plan` on a
send, `turnCommand`), `/fork` and `/side` (`codex_fork`, `session_aside`), `/model` switching
(`session_switch_model`), `/new` `/clear` `/resume` (`session_start`). The TUI's pickers, account and global
settings commands (`/approve`, `/logout`, `/import`, `/theme`, `/statusline`, `/keymap`, `/vim`, `/voice`,
`/feedback`, `/archive`, `/delete`, …) need a person or change the user's own state, and are not offered.
Of the app-server's other methods, those that sign in, set up providers or the Windows sandbox, write the user's
configuration, plugins or skills settings, send something outward (plugin sharing, emails), or serve a client's own
screens (file pickers, sidebar sections, projects, attachments, read markers, MCP Apps, host file and process access)
are not offered; `memory/reset` (it deletes the user's memories for every thread) and `rollout/compress` (it
compresses every rollout in the user's Codex home) are not either. The decision for each method is in
`scripts/sweep-reviewed.json`.

```typescript
await manager.startSession({
  name: 'codex-goal-task',
  engine: 'codex-app',
  model: 'gpt-5.5',
  cwd: '/project',
});
await manager.codexGoal('codex-goal-task', { action: 'set', objective: 'build a tic-tac-toe app' });
// or via the codex_goal_set tool:
//   await tool('codex_goal_set', { name: 'codex-goal-task', objective: 'build a tic-tac-toe app' });
```

### Google Antigravity (`engine: 'agy'`)

Wraps Google's **Antigravity CLI** (`agy`) — the successor to Gemini CLI (consumer
Gemini CLI tiers stopped serving 2026-06-18). Each `send()` spawns a new process
in print mode, with the message as the `-p` argument. Tested with `agy` **1.6.7**.

- One-shot execution per message (no persistent subprocess)
- Images sent with a message (`session_send` `images`) are refused: `agy -p` takes none. Run the session on the `agy-acp` preset (`engine: 'acp'`), which takes them ([ACP agents](#acp-agents-engine-acp)).
- **Generated images**: agy's `generate_image` tool (its `image-generator` subagent) saves each image in the
  conversation's folder (`~/.gemini/antigravity-cli/brain/<conversation>/<name>_<ms>.jpg`, measured on 1.5.27)
  and no event names the file, so the folder is compared before and after the turn; the send result returns the
  new ones as `images`. agy has no video tool.
- **Structured output and real usage** — `--output-format stream-json` emits an
  `init` event with the conversation id and the model the run is on, progress
  events, and a final `result` with the response. A turn's usage is the sum of its
  own requests, each reported on its `agent_response` (or, for a compaction,
  `checkpoint`) step: the result's `usage` is the conversation's running total
  (measured on 1.5.18–1.5.19: a resumed conversation's result reports every
  request since it began, and equals the sum of agy's transcript for it). agy's
  input count leaves the cache reads out, so they are counted and priced
  separately, at the model's cached rate. A run cut short is counted from the
  steps it reported; estimated usage remains the fallback when there are none.
- **Billing model**: a turn is priced at the model it ran on — the send's own
  `model` when it has one, the session's otherwise, and agy's reported `init.model`
  for a session that names none (agy's own default, which can be a Pro model).
- **Real conversation continuity**: the engine captures the id from stream-json
  and resumes with `--conversation <id>` on later sends. A private `--log-file`
  scrape remains as a fallback for turns that die before emitting `init`. Seed it
  externally via `resumeSessionId` (bare UUID only); read it back from
  `getStats().agyConversationId`.
  From agy 1.5.20 an id agy no longer has fails the turn with `conversation "<id>" not found`
  (earlier versions started a new conversation without a word); a goal ends `blocked` on it.
- **Empty responses fail**: an exit-0 model turn with a missing or blank response
  is treated as a failed turn, not a successful empty reply, and is not retried
  unless a refused tool ended it (below).
  An info command's answer and a `/compact` are judged otherwise (below).
  A conversation id already received from `init` is kept for the next send. When
  the failure follows a tool confirmation refused in plan mode, the error says so
  (a fixed message; native log content is not exposed).
- **Refused tools**: a headless agy run cannot ask, so it refuses a tool the
  session's permission mode does not allow, and the refusal ends the whole turn:
  the agent's own and that of every agent it started, a `/boost` or `/teamwork`
  worker's included (measured on agy 1.5.19). clawo continues such a turn in the
  same conversation, naming the refused tool and telling the agent to go on without
  it (in a read-only session, with `read_file` and the commands it allows) and to tell the agents
  it hands work to the same, at most twice within the send's timeout. The reply is
  the text of every part, in order; the refused tool names are exposed as
  `SendResult.permissionDenials`. Without a conversation id, or with less than 30
  seconds of the timeout left, the turn ends as agy ended it: empty, it fails as
  above; with a reply, that is the reply. When a continuation fails, the text of the
  parts before it comes back as `output` beside the failure in `error`.
- `appendSystemPrompt`: agy has no system-prompt flag, so it is placed at the top
  of the first message of each new conversation — after the command, when that
  message is one (`/goal <instructions> --- <objective>`), since agy reads a command
  only at the very start of the prompt. A first message that is a bare command (`/my-skill`)
  cannot carry it, so the next message that can does. The read-only note goes the same way.
  An info command takes neither.
- **Reasoning effort**: session `effort` and per-turn `session_send` overrides map
  to `--effort`. agy accepts `low`, `medium` and `high`, and `xhigh` on
  `gemini-4-hydrogen` and `gemini-4-neon`; anything above a model's top tier (`xhigh`, `max`,
  `ultra`) clamps to that tier. A model URL (`gemini-api://<model>`, agy's custom models) takes
  `xhigh` and `max` (`ultra` becomes `max`), as agy 1.5.20 does. Without an engine, such a URL
  and a registered agy model with its effort in the slug (`gemini-4-neon-high`) start agy, not
  the legacy Gemini CLI. agy requires an effort with unsuffixed base
  slugs such as `gemini-3.8-flash`, so `auto` resolves those to `high`; a model
  already ending in `-low`, `-medium`, `-high` or `-xhigh` keeps that qualified effort.
  Per-turn overrides also work with qualified slugs: the adapter removes a
  conflicting suffix before passing the new `--effort`, avoiding agy's conflict
  error.

  Tiers are not uniform across agy models — `gemini-4-argon` (the first model of
  the `agy-pro` alias) has no `xhigh`, and agy names the tiers a model has when it refuses one.
  The adapter passes `low`, `medium` and `high` through rather than substituting a
  tier the caller did not ask for; run `agy models` to see the tiers a slug actually exposes.

- Permission modes are always passed explicitly, because agy's own default for a
  headless run is Auto mode (since 1.5.7), where its reviewer can let a command run
  that the session was not given:
  - `bypassPermissions` (or `dangerouslySkipPermissions`) → `--dangerously-skip-permissions`, except on a
    read-only or `plan` session, which runs `--mode plan` whatever else is set;
  - `default`, `manual` and `dontAsk` → `--sandbox` (terminal-restricted) in agy's
    Default mode (`"agentMode": ""` merged into `--settings`). A headless run cannot
    ask, so every tool call that needs permission is refused;
  - `acceptEdits` → `--mode accept-edits`, `auto` → `--mode auto`, `plan` → `--mode plan`.
    Auto mode is agy's own policy and widens with agy releases: since 1.5.14 it reads
    files outside the workspace without asking, and since 1.5.16 it also creates and
    edits them when the file is inside a version-controlled repository or the change
    only adds content;
  - `sandboxMode: 'read-only'` → `--mode plan` (takes precedence). Plan mode refuses shell commands and edits, and
    a headless agy turn whose tool is refused ends with no reply (measured on 1.5.16). The only file tool the model is
    given in plan mode is `read_file`, which reads one file by its exact path and cannot list a directory or search
    (measured on 1.5.25: the `init` event's list of 60 names `view_file`, `grep_search`, `list_dir` and
    `find_by_name`, which the model cannot call, and a custom agent that lists them does not get them either). So a
    read-only session allows five commands that find and read files and write nothing — `grep`, `ls`,
    `git ls-files`, `git cat-file`, `wc` — as `command(<name>)` rules merged into its `--settings` beside the
    caller's own rules (kept as they are; settings that cannot be read fail the turn). Measured on 1.5.25: each runs
    plainly, while `ls > f`, `grep … | tee f`, `ls ; touch f`, `find … -fprint f` and `… | xargs -0 touch` are not
    run (redirection, a pipe into a command not allowed, chaining, and `find`/`touch`/`xargs` are refused) and no
    file appears. Every read-only turn tells the agent this: `read_file` for reading, those commands for listing and
    searching, and to ask in its answer for paths it still lacks. A caller may allow more commands in `settings`,
    and the note names them too; such a rule is the caller's choice and not a read-only boundary, since it covers
    every option of its command (`command(git diff)` lets `git diff --output=f` write), and `command(*)` also
    approves a command's request to run outside agy's terminal sandbox, which then wrote to the workspace, the home
    directory and git (measured). A turn a refused tool ended is continued as described under **Refused tools**
    above.

  Since agy reads only the last `--settings` it is given, the Default mode is merged
  into the session's own `settings`, which must then be a JSON object, inline or in a
  file; anything else fails the turn rather than run without it. A caller must
  explicitly choose `bypassPermissions` for a write-enabled session; it is
  not a recovery mechanism. In particular, an Autoloop Planner stays on
  `--mode plan` when its preserved conversation is resumed.

- `settings` is passed as `--settings`: settings.json keys as inline JSON or a file path, for this run only. agy refuses a key it does not know.
- `mcpServers` fails the session at start: agy reads MCP servers only from its own
  `~/.gemini/config/mcp_config.json` and from installed plugins, and `--settings` refuses an MCP key
  (`unknown setting "mcpServers"`, measured on 1.5.19). `agy acp` takes them per session: the
  `agy-acp` preset of the [ACP engine](#acp-agents-engine-acp) runs a stdio server's tools.
- `autoCompactWindow` → the `AGY_CLI_AUTO_COMPACT_OVERRIDE` environment variable (agy 1.5.15+): the token count
  at which agy compacts the conversation, at least 100000; `auto` leaves agy's own threshold. Measured on 1.5.16 in
  print mode: a window of 110000 compacted a conversation of two 65K-token messages on the second turn, and a
  window smaller than the message failed the turn.
- Session options passed on every turn (each turn is a new process):
  - `jsonSchema` → `--json-schema`. agy enforces it on the turn's final result,
    returning the JSON as the reply text and the parsed value as `structured_output`
    on the result event; if the reply text is empty, the structured value is the
    reply. A value starting with `{` is inline JSON, anything else a file path,
    passed as an absolute path resolved against the session's `cwd`. agy refuses a
    schema whose root is not an object with `"type": "object"`, so `start()` refuses
    it first, along with an unreadable file;
  - `addDir` → one `--add-dir` per entry. Measured on agy 1.5.13 with one added
    directory: a shell command the agent ran without naming a directory ran in the
    added directory, not in `cwd`;
  - `agent` → `--agent`. An unknown name fails the turn with agy's message listing
    the agents there are;
  - `disableSlashCommands` → `--disable-slash-commands`. Without it a message
    starting with `/` that names a skill or command is read as one (see
    [Commands](#agy-commands)). A message starting with an absolute path names
    neither and reaches the model as written. A command run through
    `session_command`, a `plan` send, a compaction and a native goal read commands
    whatever this says; `turnCommand` is refused beside it.
- A message that is a single token starting with `-` (`--version`, `-h`, `-c`) is
  passed with a trailing newline, because agy reads a `-p` value that is exactly
  one of its flags as that flag (printing its version or help, or exiting 2).
- Tool calls are counted in `stats.toolCalls` from the `tool_info` and
  `subagent_info` steps of the stream, once per step (agy reports a tool step when
  it starts and again when it is done), including those of a subagent. Each step
  also streams: its first report through `onToolUse` and the `tool_use` event, its
  end (the first report that is not `ACTIVE`) through `onToolResult` and
  `tool_result`, failed when it ended other than `DONE`; the call's id is
  `<conversation>#<step_index>`.
- The engine always passes `--print-timeout`, set just inside the send timeout
  (10% earlier, at most 10s), so the default timeout of a long command (`/boost` 60 minutes, `/teamwork` 240) is also agy's own deadline. Since agy 1.2.9 a headless run whose agent started a
  background task (a dev server, a watcher) stays open until that deadline and
  delivers the reply when it exits, ending the task; the earlier deadline lets it
  do so before the send times out. Such a turn therefore returns at the deadline, about
  30 minutes in with the default send timeout, however soon its agent finished; pass a
  shorter `timeout` to a send that may leave a server running. A run that reaches the deadline while the agent
  is still working fails as a timeout, with the reply so far, if any, as `output` beside
  the `error`. agy 1.4.11+ reports
  that as `finished_reason: print_timeout` on the result, which decides; for a
  result without the field, agy's stderr line and the elapsed time do. Any other
  `finished_reason` (`interrupted`, `error`) also marks the turn failed. Without
  the flag a stuck headless agy turn can run indefinitely
- Do not rely on an unknown `--model` falling back: current agy versions can
  report `status: ERROR` with no usable response. The adapter rejects result
  errors, non-success statuses, and empty responses. A session that names no
  model runs on agy's own default, which depends on the sign-in (Gemini 4 Neon
  on a subscription sign-in with agy 1.6.1) and which agy's stream does not name:
  each such turn is recorded and priced at the model its transcript says it ran
  on, request by request (a team tier's `-tiered` model at its base model's
  rates), and at `gemini-4-neon` when the transcript cannot be read. The two aliases run on the first model of their list that
  the sign-in's `agy models` lists, read once per session: `agy-pro` on
  `gemini-4-argon`, else `gemini-4-carbon`, else `gemini-4-neon`; `agy-flash` on
  `gemini-3.8-flash`, else `gemini-4-hydrogen`. A `GEMINI_API_KEY` lists Argon
  and 3.8 Flash; a subscription sign-in lists neither since 2026-12-01 (agy
  refuses them as an invalid model selection), so there the aliases run on Carbon
  and Hydrogen, and the session's log says so. The alias reaches the agy session
  as named on every path (a send's own model, `session_switch_model`, a session
  resumed by name), and the session is priced, and its turns recorded, as the
  model it ran on; its status keeps the alias as `model` and names the model as
  `reportedModel`. `gemini-4-hydrogen`, `gemini-4-carbon` and
  `gemini-4-neon` are registered too; agy offers Carbon and Neon with a
  `GEMINI_API_KEY`, with Application Default Credentials, and on a sign-in whose
  plan includes them (`agy models` lists what the account has).
  The registry also describes the 3.5/3.6/3.7 Flash and 3.1 Pro API models for
  pricing and routing, but agy's own `agy models` output decides which slugs are
  executable (agy 1.5.8 dropped `gemini-3.1-pro`). agy also proxies Claude and
  GPT-OSS models, which pass through unregistered. The `agy/` prefix forces
  Antigravity routing for provider-like model strings.
- Consumer auth is a one-time `agy` Google OAuth login (subscription quotas, no
  per-token billing — registry pricing mirrors Gemini API rates as a value proxy).
  An effort-qualified slug such as `gemini-4-argon-high` is priced as its base model
- Requires `agy` installed: `curl -fsSL https://antigravity.google/cli/install.sh | bash`
- Binary: `agy` (set `AGY_BIN` env var to override)

- **Orchestrator models** (`gemini-pro-orchestrator`, `-neon`, `-argon`, alias
  `agy-orchestrator`) plan on one model and execute on another, and take no
  `--effort`: none is passed, and a session effort is ignored with a log line.
  Left to agy, every variant planned on `gemini-4-neon-high` and executed on
  `gemini-4-hydrogen-high` (measured on 1.5.19). Such a turn is priced request by
  request from agy's transcript of the conversation, which names each request's
  model; anything the transcript does not account for is priced at the
  registry's orchestrator rate (Neon's).
- **Orchestrator roles** (`orchestratorRoles: { planner, executor }`,
  `clawo session-start --agy --orchestrator-roles planner=gemini-4-neon-high
--orchestrator-roles executor=claude-sonnet-5-5`) pick the two models for this
  session only: agy's `orchestrator` setting, passed in `--settings`, nothing
  written to agy's own settings. agy reads that setting by label (`Claude Sonnet
5.5 (High)`) and ignores a model id there, so a role given as an id, or as a
  family without its effort (read as `-high`), is looked up in `agy models` at
  start; a model agy does not list fails the start. The session runs on
  `gemini-pro-orchestrator` unless its model is another orchestrator. agy takes
  only some models as executor — measured on 1.5.19: Claude Sonnet 5.5 yes,
  Gemini 4 Argon and Gemini 3.8 Flash no — and runs its default in place of
  another, without a word; each turn's transcript says which models ran
  (`getStats().orchestratorRoles`, in `coding_session_status`), and a role that
  ran on another model is logged. To pair a planner with a model agy does not
  serve (GPT on a ChatGPT login through Codex, for one), use an orchestrated
  session instead ([sessions.md](./sessions.md#orchestrated-sessions)): the
  planner on agy, `executor: "codex"`.

#### agy commands

The session's `commandStyle` is `text`: a message `/name args` is a command.
`session_command` lists and runs them (`clawo session-command <name> [command] [args]`):

- **Info commands** — `/help`, `/usage` (`/quota`), `/credits`, `/model`, `/effort`,
  `/skills`, `/agents`, `/hooks`, `/permissions`, `/config` (`/settings`),
  `/changelog`, `/plugin list`. agy answers them without a model turn (a
  `command_result`, `num_turns: 0`, no conversation): `session_command run` spawns
  them as a process of their own, beside any turn in flight, with the session's
  `--model`/`--effort` so `/model` and `/effort` report the session, and returns
  the structured answer as `data` and the tab-separated text as `text`. Sent as a
  message they resolve with `localCommand: true`: no ledger row, no turn counted,
  the context figure unchanged, an empty answer (no agents) not a failure. They
  take no arguments (agy refuses `/skills list`), except `/plugin`, run as
  `/plugin list` since a bare `/plugin` is interactive.
- **System commands** — `/goal`, `/compact`, `/plan`, `/boost`, `/teamwork`,
  `/swarm`, `/schedule`, `/browser`, `/learn`, `/grill-me` (agy's ACP server lists these, and
  clawo adds `/swarm`, a skill agy ships that `/skills` leaves out since it is not
  model-invocable; print mode has no listing of them). They start a turn. Those that start
  agents of their own have a default send timeout: `/boost` 60 minutes, `/teamwork` and `/goal` 240,
  `/swarm` 120, `/browser` 30 (`/run-workflow` 60). A print-mode turn waits for the
  agents a command starts (measured on agy 1.5.19: a `/boost` review went on for 12
  minutes after its coordinator handed the work to its workers); a tool refused to
  one of them ends the whole turn, and clawo continues it (see **Refused tools**). `/teamwork` gets
  `[skip-interview]`, since print mode cannot answer its interview — through `session_command`, a
  `turnCommand`, a send's `command`, and a plain message written as `/teamwork …` — unless the message
  starts with `[interview]` or a bracket naming `skip-interview`; any other bracket (`[P0] fix it`) is part of
  the task. `/grill-me` is
  listed as needing a person: print mode skips its questions and the agent answers
  them itself. `/schedule` timers fire within the turn, which waits for them up to
  the send timeout; a recurring schedule therefore ends the turn at its timeout, and
  durable schedules belong to a workflow. `/learn` may edit rule and skill files
  outside the workspace, including user-global ones.
- **Skills** — every skill `/skills` lists for the session's directory (agy's own,
  the user's, the workspace's `.agents/skills`, plugins', and agy's native skills such as
  `/run-workflow`), as commands that start a turn.
- **Refused** — interactive-only commands (`/clear`, `/new`, `/resume`, `/fork`,
  `/rewind`, `/diff`, `/context`, `/btw`, `/add-dir`, …) are refused by agy at no
  cost, naming what replaces them; that answer is an error result with
  `localCommand: true`, not a failed turn. clawo already covers `--conversation`
  and `addDir`; a side question is a send after the turn.
- A `/word` that is none of these reaches the model as text; the session logs that
  once per word. `init.expanded_commands` names what each turn ran, and is on the
  result event as `expanded_commands`.

The list is read once (`/help` and `/skills`, both free) and again after ten minutes; a send's own
`command` that the list lacks has it read once more first, since `/skills` can come back partial.

**`turnCommand`** puts every message of the session through one command:
`"/boost"`, `"/teamwork"` (with `[skip-interview]`), `"/swarm"`, `"/run-workflow"`,
`"/plan"`, or a skill. A message that is itself a command is sent as it is.

agy's own `/swarm` runs its workers inside one agy conversation, on agy's models (a native mode, measured
on 1.5.25: print mode returns once every worker has finished). clawo's `swarm` session field is another thing: any engine coordinates, workers run on any
engines, and clawo carries the board between them ([sessions.md](./sessions.md#swarm)).

**`session_send plan: true`** sends `/plan <message>`: agy writes a plan into its own
folder for the conversation and stops for approval. The reply is that plan's text
(the result event's `plan` holds `{ path, text }`); approving it is the next message
(`Approved. Proceed with the plan.`), which executes it on the same conversation.

**`session_send model`** runs that one send on another model (`perSendModel`): each
turn is a process of its own, so the flag goes on that process only and the turn is
priced at that model. `session_switch_model` and the effort switch apply in place
(`live: true`), with nothing to restart.

**Compaction**: `session_compact` (and `autoCompactPercent`) runs agy's `/compact` as a
turn of its own, waits for it, and judges it by its summary pass (a `checkpoint`
step); its reply is empty by design. It is not a turn of the conversation and has no
ledger row. `preTokens` is the summary pass's prompt (the conversation before);
`postTokens` is an estimate — the summary on top of what every request carries —
until the next turn measures it. agy takes no instructions for `/compact` (text after
it is answered as a message once it is done), so a `summary` is not sent, and the
outcome's note says so.

**Native goal** (`nativeGoal: true`, `clawo goal --native-goal`): the goal runs in
agy's own `/goal` loop instead of clawo's turn loop. One process works on it, agy
re-prompting the agent itself until a reply carries `<!-- GOAL_COMPLETE -->`
(`complete`) or `<!-- GOAL_CANCELLED -->` (`blocked`); the markers are stripped from
the text the node sees. The goal belongs to the conversation: a process cut short
leaves it set, and the next message on the conversation is driven by it again. So:

- a **steer** cuts the running process and continues the conversation with the steer
  text (steers that arrive meanwhile go together); the goal stays set (a steer that
  comes before the process has started is sent with the objective instead);
- a **budget** is checked against each step's usage as the run streams, and a spent
  one cuts the process (`budgetLimited`);
- a **pause**, the node's cancel and an interrupt cut the process (`paused`);
- a failed run is `usageLimited` at a usage limit, `blocked` on a failed login and
  `paused` otherwise; a **resume** sets the goal again (`/goal <objective>` with a
  note to continue from where the work stands), which is harmless when agy still
  holds it;
- one process runs at most 3 hours, then the goal continues in a new one, up to 24
  in a row; a run that ends without a marker is `paused`, and five such endings in
  a row are `blocked`;
- **clearing** a goal agy still holds asks the agent to cancel it (one short turn).

A bare `/goal` is not a status query on agy (it starts a goal with no objective), so
the status is the adapter's own. Against clawo's turn loop: agy's loop costs no
protocol lines or continuation messages per turn and lets agy decide when to go
on, while steers cut a running process rather than wait for a turn boundary.

**Quota**: `engine_quota` (`clawo quota agy`) reads `/usage` and `/credits`, both
free: one window per model group and period (`Gemini Models weekly`, `Gemini Models
5h`, `Claude and GPT models …`), remaining and used percent, reset time; the credit
balance is in `raw.credits`. Under a `GEMINI_API_KEY` there is no account quota and
the reading is empty.

**Agents a turn starts** — `/teamwork` members, `/swarm` workers, `/run-workflow`
agents, subagents — each run in a conversation of their own, and their spend is not
in the turn's usage. The session follows them where agy names them (a subagent step's
conversation id, an `invoke_subagent` or `/swarm` result in agy's transcript, a
workflow agent's line in its task log), reads their transcripts, and adds what each
request spent, priced at its own model, to the turn: to the session's tokens and cost,
so `maxBudgetUsd` and the ledger see it, and as `member_usage` on the result event.
A member still working when the turn ends is counted further by the next turn.
Measured on a `/teamwork` turn whose own usage was 30K input tokens: its members used
528K input, 3.2M cache-read and 124K output tokens.

**ACP**: the `agy-acp` preset runs `agy acp` as an ACP agent (`engine: 'acp'`,
`acpAgent: 'agy-acp'`): one long-lived agy process per session, through which agy
forwards its questions and permission requests to the client. agy reports no cost
there. Its commands and skills, its modes (`default`, `accept-edits`, `auto`, `plan`),
its models and thought levels are the session's, as for every
[ACP agent](#acp-agents-engine-acp).

```typescript
await manager.startSession({
  name: 'antigravity-task',
  engine: 'agy',
  model: 'gemini-3.8-flash',
  effort: 'high',
  cwd: '/project',
});
```

> **Legacy: `engine: 'gemini'`.** Google sunset the consumer Gemini CLI (tiers stopped
> serving 2026-06-18) in favour of Antigravity. The `gemini` engine still exists and
> still works for existing callers, but it is no longer a documented option, is not
> version-tracked, and gets no new work. Use `agy` for Google. The OpenAI-compatible
> endpoint and the ACP agent pick the engine from the model name, and there `gemini-*`
> strings outside agy's registered slugs (including the `gemini-pro` and `gemini-flash`
> aliases) still route to the `gemini` engine. (Unrelated: the multi-model **proxy**
> still talks to the Gemini **API**; that is a different subsystem and is unaffected.)

### Grok Build (`engine: 'grok'`)

Wraps xAI's **Grok Build** CLI. Each `send()` spawns `grok -p --output-format streaming-json` with
the message on stdin, which prints one JSON object per line and exits: the reply as `text` pieces, a
`usage` event per request, tool calls, and an `end` event with the rest. Tested with `grok`
**2.0.31** (the unified build) and **1.0.104** (the stock build). Since 2026-11-30 Grok Build is also the
name of the former Cursor desktop app, and this CLI is its terminal product.

- **Two builds, one wrapper.** The stock Grok CLI (`grok 1.0.x`) signs in with an xAI account. The unified
  Grok CLI (`grok 2.0.x … [unified]` in `--version`) is the same CLI with Cursor's agent harness built in;
  it signs in with a Cursor account (`grok login`, through cursor.com), bills through the Cursor plan, and
  `model` takes Cursor's catalog (`grok models`: Grok, Composer, Claude, GPT, Gemini, …). The Cursor CLI
  installs it on `cursor-agent update --channel grok` (and switches `agent`, `grok` and `cursor-agent` to
  it); `https://x.ai/cli/unified/install.sh` installs it without the Cursor CLI. Both builds take the same
  flags; what differs is below.

- **The message is never an argument.** `-p` with no value reads the prompt from stdin, so a
  message that starts with `-` (`- item`, `-5 degrees`, `--- heading`) arrives as written, where
  grok's option parser would read it as a flag; nor does it show in `ps` or meet the argument size
  limit. `systemPrompt` and `appendSystemPrompt` go in the `--flag=value` form for the same reason.
- **Streaming**: `text` pieces reach `onText` and the `text` event as they arrive. A `tool_call` is
  reported through `onToolUse` and the `tool_use` event, and its final `tool_call_update`
  (`completed` or `failed`) through `onToolResult` and `tool_result`; the session counts them in
  `toolCalls` and `toolErrors`.
- **Only `end_turn` is a completed turn.** grok's stop reasons are open-ended (`max_tokens`,
  `max_turn_requests`, `refusal`, `cancelled`, `hook_blocked`, `hook_stopped`, and more may come),
  and its docs say to treat an unknown one as not a success. Any other reason resolves the send with
  the text it produced and `stop_reason: 'error'`, and does not count toward `turnsSucceeded`; a
  hook that stopped the turn rejects it with the hook's message.

- **Cost comes from the engine, not from the price table.** The `end` event carries
  `total_cost_usd`, and the wrapper writes it straight into the session's spend, so the run ledger
  and the `maxBudgetUsd` gate both read what xAI charged. Other engines multiply tokens by a rate in
  `models.ts`. `grok-5-beta` (for accounts xAI gave beta access; name it with `model`), `grok-4.7` (grok's
  default since 1.0.67), `grok-4.6` and `grok-4.5` are still registered,
  for their context window and an indicative breakdown; with no `model` set, the session is labelled with
  the model grok reports under `modelUsage`. The unified build on a Cursor account reports no cost at
  all (no `total_cost_usd`, no `costUsdTicks` in `grok usage <id>`): its turns are priced from the tokens
  each model in `modelUsage` used, as the cursor engine prices them (a third-party model at its API list
  price, `auto` as Composer 2.5), so the ledger and `maxBudgetUsd` still see the spend.
- **Real conversation continuity**: the `sessionId` from turn 1 is replayed as `--resume <id>`. A new
  conversation is opened under an id clawo names (`--session-id`), so a first turn that times out or is
  stopped is resumed too, up to its last completed tool call.
  `--continue` is not used — it means "the most recent session for this cwd", which collides
  between concurrent sessions.
- Real token counts from the `end` event's `usage` (`input_tokens`, `output_tokens`,
  `cache_read_input_tokens`, `cache_creation_input_tokens`). These are **per-turn**, unlike codex,
  where the same field is cumulative, and `input_tokens` excludes the cached reads. They sum every
  request of the turn, so the context percentage comes from the last request's own `usage` event.
- Permission modes pass straight through: grok's `--permission-mode` takes the same vocabulary we
  use. The one exception is our `manual`, which grok spells `default`.
- Reasoning effort maps to `--effort`; grok accepts `low|medium|high|xhigh`, so `max` and `ultra`
  clamp to `xhigh`.
- Session options that reach grok: `cwd` → `--cwd`, `appendSystemPrompt` → `--rules` (appends,
  unlike `systemPrompt` → `--system-prompt-override`, which replaces), `maxTurns` → `--max-turns`,
  `jsonSchema` → `--json-schema` (inline, and it implies the JSON output format already asked for),
  `agent` → `--agent`, `agents` → `--agents`, `dangerouslySkipPermissions` → `--always-approve` (not in plan mode, the session's or a plan send's: grok keeps it armed under plan mode, where shell commands still run unasked),
  `forkSession` → `--fork-session` (with `resumeSessionId`, on the first turn: later turns resume the
  fork), `customSessionId` → `--session-id` (on a first turn, or the forking one), `trustProject` → `--trust`, `debug` → `--debug`, `debugFile` →
  `--debug-file`.
- **Tool control.** `allowedTools` and `disallowedTools` are permission rules, as on Claude Code:
  - `allowedTools` → one `--allow <rule>` per entry. An allow rule only auto-approves.
  - `disallowedTools` → one `--deny <rule>` per entry. A deny rule refuses every matching call, in
    any permission mode, and wins over allow: with `--deny Bash` a shell call came back "Denied by
    permission policy" and did not run (1.0.92).
  - grok's rules name `Bash`, `Read`, `Edit`, `Write`, `Grep`, `Glob`, `WebFetch`, `WebSearch` and
    `MCPTool`, bare or with a pattern (`Bash(npm *)`, `Read(./src/**)`); `mcp__<server>__<tool>`
    becomes `MCPTool(<server>__<tool>)`. A `disallowedTools` entry naming anything else — a
    subagent (`Agent`, `Agent(explore)`, `Task`), one of grok's own tool ids (`run_terminal_cmd`), a
    Claude tool grok lacks — goes to `--disallowed-tools`, which removes the tool; a name grok does
    not know there only warns. An `allowedTools` entry grok has no rule for is left out and named
    once in the session log: `--allow NotebookEdit` would stop grok at start.
  - `tools` → `--tools a,b`, grok's built-in toolset allowlist, which takes grok's tool ids
    (`read_file`, `grep`, `run_terminal_cmd`), not permission rules: `--tools Bash` or
    `--disallowed-tools Bash` names no tool and changes nothing. `tools: 'default'` passes nothing.

- **No wait for background work.** After a turn, grok would wait up to 600 s for background shells
  and subagents it started, and answer each in a further turn: a server left running in the
  background would hold every such turn for the full 600 s, finished or not, and a send whose
  timeout ended inside the wait would time out without the reply, the cost or the session id. The
  session passes `--no-wait-for-background`: grok exits when the turn ends and stops the work still running,
  with the exit code and the `end` event unchanged (a turn that left `sleep 90` running returned in
  12 s). A model that needs a background result has to wait for it within its turn. The one
  exception is a `/goal` set or resumed (by `session_send`, `session_command` or `nativeGoal`): the
  goal's later rounds are turns grok runs after the prompt, so that process is let wait for them.
- **`sandboxMode: 'read-only'` runs inside grok's `--sandbox read-only` profile**, which the OS
  enforces (Seatbelt on macOS, Landlock on Linux) for the whole process tree: the session reads
  anywhere and can write only to `~/.grok/` and the temp directory. Measured on 1.0.50 with
  `bypassPermissions`: a direct write, a shell write, a delegated subagent, a write on a resumed turn
  and a write outside the project all fail with `Operation not permitted`. A tool allowlist was not
  enough — a delegated subagent does not inherit it. **`sandboxMode: 'workspace-write'` runs inside
  `--sandbox workspace`**, which also lets the session write its working directory; under
  `--permission-mode acceptEdits` it still runs shell commands unasked inside it, and a write outside the
  directory and the temp directory fails (measured on 2.0.25). Cases refused
  rather than claimed:
  - for read-only, a project under the temp directory, which the profile leaves writable;
  - a platform other than macOS or Linux;
  - a sandbox grok reports it could not apply. grok itself would carry on unsandboxed; the session
    kills the process on that warning, which grok prints at startup before any model call.

  Child-process network access is not blocked on macOS (grok enforces that part on Linux only). A
  session keeps the profile it was created with; grok refuses a resume under a different one. A mode
  on clawo's route moves a role that only reads off grok in the first two cases, to the next of its
  engines that can read there ([sessions.md](./sessions.md#modes)).

- **Images** (`session_send` `images`) go with the message as ACP content blocks in a private
  `.json` file passed as `--prompt-file`, removed when the turn ends. `--prompt-json` takes the same
  blocks as an argument, which caps an image at what one argument may hold (128 KiB on Linux); a
  28 MB prompt file was read whole. Measured on 1.0.92: the model read the number in a PNG sent this
  way, and did not see one sent as a `resource_link` to the file.
- **`addDir`** → one `--add-dir` per entry, on the session's first turn only (grok refuses it beside
  `--resume`; a resumed session keeps its folders). grok refuses a folder it does not trust or that
  the sandbox profile cannot write (`workspace` writes only the working directory), and grok 1.0.92's
  headless route refuses every added folder: "additionalDirectories is not supported: a session
  works only in its cwd". The refusal comes before any model call, as the turn's error.
- **`trustProject`** → `--trust`: grok loads the folder's AGENTS.md, skills, MCP servers and hooks,
  which headless grok otherwise skips, and records the grant in `~/.grok/trusted_folders.toml`, so
  it holds for later runs in that folder too.
- **`mcpServers`** fails the session at start. `grok -p` reads MCP servers from its config files
  only (`~/.grok/config.toml`, a trusted project's `.grok/config.toml`, the compat sources); its
  `GROK_CONFIG` overlay drops `mcp_servers` (`grok inspect` reports the overlay "set but ignored",
  measured on 1.0.92), `grok mcp add` writes the user's config, and `--plugin-dir` is a `grok agent
stdio` flag. The `grok` preset of the [ACP engine](#acp-agents-engine-acp) takes them per session.
- **`debug`** → `--debug`, which takes no categories: grok writes the log to
  `$GROK_HOME/debug/<session-id>.txt`, or to `debugFile` (`--debug-file`), not to stderr.
- **`worktree`** → `--worktree=<name>` (or a bare `--worktree` for `true`) on the first turn: grok
  creates a git worktree under `~/.grok/worktrees/` and runs the session there. Later turns resume
  with `--cwd` set to the worktree, which the first `end` event names and `getStats()` reports as
  `grokWorktreePath`; grok resumes a session in the folder it was created in in any case. The
  worktree outlives the session: remove it with `grok worktree rm <path>`.

- **On an exhausted free tier grok answers with an error object** (`{"type":"error","message":...}`),
  and the session reports that message as the turn's error. A goal reads it as a usage limit
  (`usageLimited`), in each of grok's wordings: "free Grok Build usage limit", "resource-exhausted:
  Too many requests", "429 … free-usage-exhausted". Where grok's output says less (an exit with no
  JSON, a native goal's turn), the refusal is read from grok's log (`~/.grok/logs/unified.jsonl`)
  since the turn started: a 429 of one of the session's own model calls — its id's, or a
  subagent's in its grok process — and another session's only when it says the account's allowance
  is spent (`subscription:…`); a model call of the session that succeeded after it clears it, one of
  another session does not.
- Binary: `grok` (set `GROK_BIN` to override). Not `agent`: xAI's installer claims that name too,
  and so did Cursor's.
- Requires Grok Build: see `x.ai/cli`.

#### Grok headless features through clawo

How each of grok's headless features is reached, measured on 1.0.92.

- **Commands** (`session_command`, `commandStyle: 'text'`): a `/name args` message is a grok command.
  `session_command list` returns grok's shell built-ins (`compact`, `session-info`, `goal`,
  `plugins`, `hooks-*`, `always-approve`, `workflow`, `deep-research`, `loop`, …), its skills and
  workflows with grok's own descriptions and argument hints (ACP `_x.ai/commands/list`, read from a
  short-lived `grok agent stdio` with no session, so nothing is created and no model is called), and
  its TUI commands, marked as needing a person. A command grok answers itself (`/session-info`,
  `/goal status`, `/plugins list`, `/workflow runs`, …) runs as a process of its own on the
  conversation, after any turn in flight, and is not a turn: no ledger row, no change to the context
  figure (`localCommand`). The same holds for such a message sent with `session_send`. A skill
  (`/brainstorming …`, `/review`, `/bundled:imagine …`) is an ordinary turn. `turnCommand` puts every
  message through a skill, e.g. `turnCommand: '/review'`.
- **Refused before anything runs**, with what to use instead, unless the session sends text verbatim
  (`disableSlashCommands`):
  - grok's TUI commands (`/help`, `/model`, `/plan`, `/fork`, `/rewind`, `/btw`, `/usage`, `/export`,
    …). Headless grok does not run them: it sends them to the model as text, which costs a turn
    (`/help` measured at $0.066). The refusal names the clawo equivalent (`session_switch_model`,
    `plan` on the send, `forkSession`, `session_aside`, `engine_quota`, …).
  - `/loop`, `/deep-research <query>`, `/workflow <name>` and a workflow's own name
    (`/learn-traces`): the job or run lives in the grok process, which exits after the turn and
    stops it. These run on the long-lived ACP route below.
  - `/feedback` (it sends the session to xAI) and `/context` (headless grok answers it empty).
- **Compaction** (`session_compact`, `autoCompactPercent`): `/compact`, and the proof it worked. grok
  reports the compaction done even when its compaction call was refused, so the context is read
  from `/session-info` before and after, and the outcome is `ok` only when it shrank, with
  `preTokens`/`postTokens`. A conversation with no model turn yet is left alone (compacting one took
  117 s and grew it). grok's `/compact` takes no summary. Its own call is billed nowhere grok
  reports. grok also compacts by itself past its threshold (`auto_compact_threshold_percent`); the
  session logs it.
- **Side questions** (`session_aside`): asked on a fork of the conversation (`--resume <id>
--fork-session`), one model round, every tool removed and the model told so, so the session's
  conversation is unchanged. The fork stays in grok's session store. Its spend counts in the
  session's stats; it is not a turn. Not beside a running turn: it waits for the turn to end.
- **A model for one send** (`session_send` `model`): every turn is its own process, so `--model`
  names it for that turn only. **`plan: true`** on a send runs that turn in grok's plan mode (and
  without `--always-approve`). **`session_switch_model`** switches in place (`live: true`): the next
  process takes the model.
- **Goals.** By default clawo runs a goal on grok turn by turn (`GOAL COMPLETE` / `GOAL BLOCKED`).
  With `nativeGoal` (`clawo goal --native-goal`) grok's own `/goal` runs instead: one process plans,
  implements and has skeptic verifiers check the result, round after round, and the verdict is
  grok's goal state (`goal/state.json` in the session's folder, or `/goal status`), not the turn's
  outcome — a goal refused at the usage limit ends `end_turn` like a finished one. The unified build
  keeps its sessions elsewhere (`~/.grok/agent-host/sessions/`, no `goal/state.json`), so its state is
  read from `/goal status`, which it answers locally; its goal is a bundled skill that has the model
  create the goal, and a first round in which the model did the work without creating it ends paused
  ("the agent did not create the goal") and is resumed by the goal node (measured on 2.0.13: complete
  on the second round). `tokenBudget` is
  grok's `--budget`. Trade-offs against the turn loop: grok's verifiers judge completion and grok
  enforces the budget; but steer text cannot reach a running grok process (`steer` answers
  `steered: false`), and spend is checked between processes, not between rounds.
- **Spend beyond the `end` line.** grok's `end` leaves out what it could not cost (`cost_is_partial`,
  a cut-off subagent) and some of a native goal's verifier calls ($0.515 over 19 calls on `end`,
  $0.612 over 22 in grok's record). After a goal turn, or a turn whose `end` has no complete cost,
  the session adds the difference from `grok usage <id>` (`costUsdTicks`, 1e10 per dollar; on the
  unified build, which records tokens but no cost, the record's tokens priced as above).
- **Quota** (`engine_quota`, `clawo quota grok`): `grok usage --json` first (no session, no model
  call): the plan, its period (`monthly` on a Cursor plan), the share of the period's allowance used and
  when it resets, and pay-as-you-go spend past it when it has a limit. When that has no answer, the plan
  from ACP `_x.ai/billing` (a stock build on an xAI account): tier, billing period, the on-demand cap and
  its use. The free tier's rolling 24-hour token window appears only in a refusal, so it is reported from
  the last usage-limit refusal in grok's log (`~/.grok/logs/unified.jsonl`, "tokens (actual/limit):
  601197/600000") while no model call has succeeded since.
- **Images and videos**: grok's own tools generate them when the account has them (measured on the unified
  build with a Cursor Team account): `image_gen` and `image_edit`, and video from text, from an image, or from
  reference images (1–15 s MP4). Ask for one, or use the bundled skills (`/builtin:imagine`,
  `/builtin:imagine-video` on the unified build; `/bundled:imagine` on the stock build). grok saves each file
  under `~/.grok/agent-host/projects/<project>/assets/` and reports its path on the tool's result; the send
  result returns them as `images` and `videos`, each with the prompt the tool was given (`revisedPrompt`).
  Generation draws on the plan's allowance; the turn's cost counts only its model tokens.
- **Long-lived route for background features**: the `grok` ACP preset (`engine: 'acp', acpAgent:
'grok'`) runs `grok agent stdio` for the session's life. There `/deep-research <query>`,
  `/workflow <name>` and `/loop` keep running after their turn; a finished workflow run reports back,
  and a loop fires, as a turn grok starts itself, which reaches clawo as an engine turn
  (`coding_session_status.engineTurns`, a ledger row marked `origin: 'engine'`). Turn usage and cost
  come from grok's `turn_completed` notifications (the prompt response carries no standard usage); on
  the unified build, which sends no `costUsdTicks`, from each model's tokens in them. Its `/loop` is the
  bundled skill `builtin:loop`, refused in the one-shot wrapper as `/loop` is.
  Measured: a deep-research run whose agents were refused at the usage limit reported back as a
  failed engine turn with grok's reason. A `/deep-research` or `/workflow` run counts as background work
  (`awaitBackground`, a busy session, its workspace held) once grok's reply says it started (`Started
  /<name> in the background.` on 2.0.13, `Workflow '<name>' started in the background.` and `Deep research
  '<name>' started in the background.` on 1.0.x). Runs are matched by grok's run id (`workflow_updated`'s
  `run_id`, and the `turn_completed` `prompt_id` of the turn that reports it: `workflow-completed-<run>-<rev>`
  on 1.0.92, `task-completed-execute-<run>-<n>#<uuid>` on 2.0.13), so another run's report releases nothing; a
  run that never reports (one stopped with `/workflow stop`) stops counting after its command's timeout (deep
  research 45 minutes, workflow 120), and never before a minute past the timeout of the send that launched it,
  with a log line; a send waiting for it is told it may still be running. On 2.0.13 the reporting turn opens
  with grok's notice of the finished run as the user's message, naming the file the whole report is in
  (`output_path`, a JSON `{"report": …}`), and the agent's reply only points at it: the engine turn's text is
  the report read from that file (an absolute path, at most 8 MB), else the report the notice carries, else the
  agent's reply. Between prompts, while a run counts, the turns grok's other sessions (the run's workers) report
  are what a spend cap reads, and that spend stays out of the session's totals; on 2.0.13 the workers report zeros
  on the stream (`response_completed` and `workflow_updated` too), so a cap sees nothing of them while the run
  works. When a run reports back the session reads grok's record of the session (`grok usage <session id>`,
  which counts the workers in the turn that launched the run), waiting at most 20 seconds before the reporting
  turn is delivered, and adds what the record counts since that turn began beyond what the stream reported,
  with a log line. A command given with arguments (`turnCommand: '/workflow nightly-audit'`) is looked up by its
  name. These two are grok's native `deep-research` and `workflow` modes on the `acp:grok` route:
  `/deep-research` measured end to end on 2.0.13 (launch, report, the report's file, the record of its spend),
  `/workflow` declared and not measured end to end; both marked `spendAtEnd` ([sessions.md](./sessions.md#modes)).
- **Not reached, and why**: rewind (print mode has none; ACP `_x.ai/rewind/execute` exists but is
  not driven), the `/context` breakdown (TUI only; ACP `_x.ai/session/info` has it), mid-turn
  interjection (ACP `_x.ai/interject`), cross-session memory (`/memory`, `/flush`, `/dream`: TUI
  commands, and memory is off unless configured), and `/feedback`.

```typescript
await manager.startSession({
  name: 'grok-task',
  engine: 'grok',
  model: 'grok-4.7',
  cwd: '/project',
});
```

### Cursor (`engine: 'cursor'`)

Wraps the [Cursor Agent](https://cursor.com/cli) CLI in print mode. Each `send()` spawns
`cursor-agent -p … --trust --output-format stream-json --stream-partial-output --model <id>`, with the
message on stdin.
Tested with `cursor-agent` **2026.12.29**.

- **Cursor is now Grok Build** (2026-11-30): the desktop app was renamed, and the CLI is still
  `cursor-agent`, installed from `cursor.com/install`. The Cursor CLI can switch its commands to the unified
  Grok CLI (see the Grok Build section), on request (`cursor-agent update --channel grok`) or in the
  background when a person runs it in a terminal (not in headless runs, CI or behind a proxy): `agent`,
  `grok` and `cursor-agent` then run it. It answers to the Cursor CLI's flags and writes Cursor's
  `stream-json` events, signed in with the Cursor account, so the session keeps running on it; clawo reads
  which build `cursor-agent` runs from its `--version` (`[unified]`), again whenever the command's real
  path changes, and adapts where the two differ — marked **unified** below (measured on 2.0.13).
  `cursor-agent update --channel cursor` switches back. A stock Grok CLI (one without Cursor's harness)
  under `cursor-agent` cannot run Cursor turns, and a send is refused with that explanation.

- **Models.** `model` takes the ids `cursor-agent models` lists — Composer (`composer-2.5`),
  Claude (`claude-opus-5-5-high`), GPT (`gpt-5.6-sol-xhigh`), Grok, Gemini — or a bracketed id
  (`gpt-5.4-mini[reasoning=low]`). Every process is given `--model`, `auto` when the session names
  none: without it Cursor runs the model last selected by any Cursor run on the machine.
- **Cursor's own config is not touched.** Cursor stores every `--model` it is given as the user's
  default in `~/.cursor/cli-config.json`, and refreshes caches there on every run. Each session runs
  Cursor with `CURSOR_CONFIG_DIR` set to a directory of its own under the temp directory: every
  entry links to the user's (chats, skills, commands, MCP servers, plugins, permissions), except
  `cli-config.json`, which is copied in before each turn. What Cursor writes into the copy stays
  there; chats are written through the link, so `--resume` and the user's own `cursor-agent` see
  them. The login is not in that directory (the keychain on macOS). `cursor-agent models` and
  `about` run the same way. The directory is removed when the session stops. Cursor starts a
  per-workspace helper (`cursor-agent worker-server`) that outlives the process; it is Cursor's,
  not the session's.
- **Effort** (unified: `--effort <level>`, as on the grok engine, `max` and `ultra` as `xhigh`; the model
  id is passed as given) is written into the model id: `effort` (session or send) picks the listed id
  `<model>-<effort>` (`-fast` stays last), or the nearest lower effort the model is listed with;
  `ultra` is `max`. An id that already names an effort or parameters, and `auto`, are passed as
  given, and an effort no listed id carries is logged once and not applied. The listing is read
  once an hour.
- **A model per send** (`session_send` `model`) runs that turn on another model; the session's own
  is unchanged. `session_switch_model` is in place (`live: true`): the next process takes the new
  `--model`, nothing restarts.
- **Cost**: real token counts from the `result` event's `usage`. Its `inputTokens` is the uncached
  remainder, so cache reads (`cacheReadTokens`) and writes are billed on top of it, and
  `outputTokens` includes `reasoningTokens`. Each turn is priced at the id it was given — never the
  name the init event displays (`Auto Balance`, `GPT-5.4 Mini Low`), which is kept as
  `stats.cursorModelName` — so a send on another model does not reprice the turns before it. A
  third-party model is priced at its provider's registry price (Cursor bills those at list price),
  with the effort, `-fast` and bracket parts dropped; `auto`, which has no per-token price, as
  Composer 2.5, the Cursor model it bills as. A fast variant's surcharge (2x on GPT and Grok) is not
  modelled, and a model the registry does not know is priced as Composer 2.5. Cursor reports usage
  once per process, in the `result` it writes as it exits: a process stopped mid-request reports
  none, and its turn falls back to an estimate.
- Conversation continuity: the chat id from the `system` init event is passed back as
  `--resume <chatId>`; `--continue` (the latest chat) is not used, as it collides between
  concurrent sessions.
- Text streams as Cursor writes it (`--stream-partial-output`): the deltas go to `onText`, and the
  complete message Cursor sends after them is not counted twice (unified: it carries a timestamp like a
  delta, and is told by repeating the deltas word for word).
- Permissions:
  - `--force`, which runs every command unasked and unsandboxed, under every `permissionMode` but `auto` and
    `plan`: `acceptEdits` (clawo's default), `manual`, `default` and `dontAsk` hold nothing here, any more than
    `bypassPermissions` does. A `sandboxMode` (below) is what holds a Cursor session.
  - `permissionMode: 'auto'`: `--auto-review` instead — Cursor's server-side classifier runs safe
    tool calls and declines the rest; headless, a declined call is skipped, not waited on.
  - `sandboxMode: 'workspace-write'`: Cursor's OS sandbox (`--sandbox enabled`) and never `--force`,
    which runs commands outside it. Edits and commands inside the workspace run; a write outside
    it and the network are refused (measured on 2026.11.22; `/tmp` stays writable). Unified: grok's
    `--sandbox workspace`, the same line.
  - `sandboxMode: 'read-only'`: Ask mode (`--mode ask`), which always answers in text, plus the
    actual boundary: a `.cursor/cli.json` that denies `Write(**)`, `Edit(**)` and `Shell(**)`,
    written to a temporary directory that is the process's cwd while `--workspace` names the
    project. Deny rules hold even under `--force` and against a permissive config in the
    repository; the modes only steer the model. Unified: the unified Grok CLI ignores
    `.cursor/cli.json` (measured: with it as cwd and `--force`, a direct and a shell write went
    through, in the project and outside it), so the boundary is grok's OS sandbox,
    `--sandbox read-only`, and the process runs in the project; as on the grok engine, a project under
    the temp directory (which that sandbox leaves writable) is refused, and so is a platform without
    Seatbelt or Landlock, and a turn grok says it could not sandbox is stopped before it runs. A mode
    on clawo's route moves a role that only reads off Cursor in those two cases, whichever build
    `cursor-agent` runs, to the next of its engines that can read there ([sessions.md](./sessions.md#modes)).
  - `permissionMode: 'plan'`, and `plan` on one send: Plan mode (`--mode plan`) behind the same
    boundary. Cursor writes the plan with its CreatePlan tool and no text beside it; the plan (name,
    overview, body, todos) is put into the reply as markdown. Unified: the CreatePlan call carries only
    the name and overview, and the plan goes to the file its result names (`~/.cursor/plans/*.plan.md`),
    which is read into the reply (up to 200,000 characters).
- **Images**: `session_send` `images` are attached with `--image <path>`, one per image (a flag
  `--help` does not list).
- **Generated images and videos**: Cursor's image and video tools, when the account has them: the Cursor CLI's
  `GenerateImage` (measured on 2026.12.04: `generateImageToolCall`, the file under
  `~/.cursor/projects/<project>/assets/`) and `GenerateVideo`, and on the unified Grok CLI grok's media tools
  (see the Grok Build section). The send result returns the files as `images` and `videos`, with the prompt each
  tool was given.
- **Commands and skills**: a `/name args` message runs a Cursor command (`.cursor/commands`, user
  and team commands) or skill (Cursor's built-in ones, `.cursor/skills`, user skills — which include
  `~/.claude/skills`). `session_command list` returns what the session's directory offers, read
  from a short-lived `cursor-agent --trust acp` (no prompt, no turn; its ACP session is kept out of
  `~/.cursor/acp-sessions`), cached for five minutes; `copy-request-id`, a TUI clipboard action, is
  marked as needing a person. `session_command run` and `turnCommand` (e.g. `/best-of-n`) send
  `/<command> <text>`. `/best-of-n` and `/multi-model-review` make their worktrees under
  `~/.cursor/worktrees`, outside clawo's isolation, and wait for every sub-agent: a sub-agent that
  never finishes holds the turn until its timeout. There is no switch that stops command expansion,
  so `disableSlashCommands` does not apply.
- **`agents`**: written as Cursor subagents (`agents/<name>.md`) to a plugin directory the session
  loads with `--plugin-dir`. Cursor runs a subagent only on the models it allows for subagents.
- **`/goal`**: Cursor's goal runs in one process until the model marks it done, past any send's
  timeout, so a plain `/goal <objective>` send is refused with a pointer to the goal surface. A goal
  runs either way:
  - `clawo goal --cursor` (default): clawo's turn loop (`TurnGoalSession`), one turn per send,
    ended by the agent's `GOAL COMPLETE` / `GOAL BLOCKED` line; steers reach the next turn, the
    token budget is checked after every turn.
  - `clawo goal --cursor --native-goal` (`nativeGoal`): Cursor's own loop (`CursorGoalSession`).
    clawo sends `/goal <objective>` once and reads the goal's state from Cursor's CreateGoal /
    UpdateGoal tool calls; `GOAL_STATUS_COMPLETE` ends it. Unified: its `/goal` reports no goal state
    in the stream (the goal tools are called with no arguments and no status), so a native goal is
    refused and ends `blocked`: run the native goal on the grok engine, the same CLI and account, or
    without `nativeGoal`. Because usage arrives only when a
    process ends, `tokenBudget` and the run's spend cap are checked between processes, and a steer
    waits for the running process to end and opens the next one. A process that ends with the goal
    still armed is continued on the same chat (Cursor picks the goal back up), up to 30 times in a
    row; a failed one is resumed by the goal node like any other.
- **`/loop`**: a `/loop <interval> <prompt>` send returns with the loop's first turn — at its first
  tick, or once the stream has been quiet for 15 s after the loop's background shell started — and
  the process runs on. Each tick is an engine turn (`coding_session_status.engineTurns`, a ledger
  row with `origin: 'engine'`); a message to the session is refused while the loop runs.
  `session_interrupt` ends the loop between ticks, when Cursor writes its usage, which comes with the
  last tick (within a minute); `session_stop` ends it at once, without it.
- **Quota**: `engine_quota` reports the subscription tier `cursor-agent about` prints, with no usage
  windows: Cursor shows those only in its TUI (`/usage`). Unified: `cursor-agent usage --json`, the
  plan's usage limit (the period's share used, its reset, pay-as-you-go), as on the grok engine.
- `addDir` → `--add-dir` (repeated); `pluginDir` → `--plugin-dir` (Cursor plugin directories).
- `mcpServers` → a plugin of the session's own, `--plugin-dir <tmp>/claw-cursor-mcp-<id>/clawo`,
  whose `mcp.json` (owner-only) holds the servers; it is removed when the session stops or the clawo
  process exits. Cursor reads
  MCP servers only from `~/.cursor/mcp.json` (under the home directory, not `CURSOR_CONFIG_DIR`), the
  project's `.cursor/mcp.json` and plugins, and names a plugin's server `plugin-<directory>-<name>`:
  here `plugin-clawo-<name>`. Each is allowed as `Mcp(plugin-clawo-<name>:*)` in the session's copy of
  `cli-config.json`, since in Cursor's sandbox (workspace-write) a call nothing allows is rejected as
  the user's refusal (`--approve-mcps` does not change that); `--force` runs it either way. Ask mode,
  which a read-only session runs in, refuses every MCP call. A remote server's URL may be streamable
  HTTP or SSE: Cursor's client takes both. Measured on 2026.11.22
- Compaction and side questions are clawo's: Cursor summarises server-side and `/summarize` exists
  only in the TUI, so `session_compact` and `autoCompactPercent` run a summary turn and start a new
  chat from it (`trigger: 'fallback'`), and `session_aside` is answered by a throwaway read-only
  Cursor session seeded with the conversation.
- Not available headless: rewind and fork, and the TUI-only commands (`/usage`, `/context`, `/model`,
  `/mcp`, `/rewind`, `/fork`, …). `disallowedTools` is not passed.
- Cursor also serves ACP (`cursor-agent --trust acp`; `--trust` since 2026.12.15, which refuses a new session in an untrusted folder without it): the `cursor` preset runs it as an
  [ACP agent](#acp-agents-engine-acp) — one long-lived process, Cursor's own sessions, modes,
  models and commands, its todo list as the session's plan, on a config directory of the session's
  own.
- Binary: `cursor-agent` (set `CURSOR_BIN` to override), never the bare `agent`, which xAI's
  installer links to `grok`. Install with `curl https://cursor.com/install -fsS | bash` and sign in
  with `cursor-agent login`, or set `CURSOR_API_KEY`.

```typescript
await manager.startSession({
  name: 'cursor-task',
  engine: 'cursor',
  model: 'claude-opus-5-5',
  effort: 'high', // runs claude-opus-5-5-high
  cwd: '/project',
});
```

### OpenCode (`engine: 'opencode'`)

Wraps the [OpenCode](https://github.com/anomalyco/opencode) CLI with `run --format json`. Each `send()` spawns a new `run` process; on OpenCode 2 it is a client of a server the session holds (see [OpenCode 2](#opencode-2)). Tested with `opencode` **1.19.6** and OpenCode 2 **2.7.0**; the session reads `opencode --version` once at start and drives either line.

- Conversation continuity: the session id from the event envelope is captured and passed back as `--session <id>` on later sends, so the model sees prior turns. `--continue` is deliberately not used: it means "the last session on this machine", which collides between concurrent sessions.
- NDJSON event stream with envelope `{ type, timestamp, sessionID, ... }`
- Event types: `text`, `reasoning`, `tool_use`, `step_start`, `step_finish`, `error`
- `text` and `tool_use` are **cumulative snapshots** keyed by `part.id` / `part.callID`; the wrapper diffs them to produce streaming deltas for `onText` callbacks and counts each tool invocation once
- Real token counts from `step_finish.part.tokens.{input,output,reasoning,cache.{read,write}}`; reasoning tokens are reported beside `output` and count as output. **`input` is the uncached remainder only** — opencode's own `total` is `input + output + reasoning + cache.read + cache.write` — so the cached part is billed on top of it, not carved out of it, and `contextPercent` is measured against the whole input side. On a resumed turn the uncached remainder is usually a small fraction of the cached part
- Cost is what opencode reports on each `step_finish` (`part.cost`), so a free model costs $0; the registry prices only the usage that came with no cost, on top of what was reported. `opencode run --format json` does not name the model it ran: a session that names none records `opencode-default`, except on OpenCode 2's held server (see below)
- A failed turn reports the message of opencode's `error` event when there is one
- Reasoning effort maps to `--variant`, opencode's provider-specific effort knob. opencode does not validate the value: a level the provider does not offer runs the turn at its default rather than failing
- Every turn runs with `--thinking`, without which opencode sends no `reasoning` events; reasoning goes to the log channel, never into the result
- `appendSystemPrompt`: opencode has no system-prompt flag, so it is placed at the top of the first message of each new conversation
- `plan` on a send → `--agent plan`, OpenCode's plan mode (it refuses edits outside its plan directory). A read-only session keeps its read-only agent, which is stricter
- `model` on a send runs that turn on the model (`perSendModel`); `session_switch_model` and `effort` apply from the next turn with nothing restarted (`live: true`), since every turn names its model and variant
- `agent` → `--agent <name>`. When 1.x cannot run the agent (not found, or a subagent), it prints a warning to stderr and runs the default agent; the wrapper kills the turn on sight of that warning and fails it instead. `agent` together with `sandboxMode: 'read-only'` is refused at session start
- `dangerouslySkipPermissions` → `--auto`: a request that would have asked for permission is approved once instead of rejected; a rule that denies still denies. Never sent on a read-only session, and not derived from `permissionMode`
- The turn that creates a session passes `--title <sessionName, else the session name>`. opencode applies a title only to a session it creates, not to a resumed one or a fork
- `forkSession` with `resumeSessionId`: the first turn runs `--session <id> --fork`, and the session continues the fork's own id from then on; that id is also what a restart (model switch, tool update) resumes
- `noSessionPersistence` (or `skipPersistence`): when the session stops, the opencode session it created (or forked) is deleted with `opencode session delete <id>`, run under the session's `launcher`; best effort, and stopping never fails because of it. The delete waits two seconds, so a restart that resumes the same id takes the session over and deletes it when it stops in turn. A session the caller named (`resumeSessionId` without `forkSession`, or `customSessionId`) is never deleted
- `images` on a send: one `--file=<path>` per image. opencode reads the file with its Read tool, which passes an image to the model as an attachment, so the model must take images
- `bare` → `--pure` (no external plugins)
- The message is written to the subprocess's stdin, which is then closed: opencode waits for EOF before it starts
- Provider-agnostic: opencode's `--model` expects `provider/model` form (e.g. `anthropic/claude-sonnet-4`). The wrapper passes `--model` through only when the value contains a `/`; otherwise opencode's own default applies
- `sandboxMode: 'read-only'` runs a generated `clawo-readonly` agent (`--agent clawo-readonly` plus an `OPENCODE_CONFIG_CONTENT` env var defining it):
  - it denies `edit`, `bash`, `external_directory`, `webfetch` and `task` at the permission level, and also removes those tools via the agent's `tools` map
  - denying `task` matters: otherwise the agent can hand a write to a subagent that runs under the default writable agent
  - OpenCode's built-in `plan` agent is not used, because it permits both `bash` and `edit`
  - if the `clawo-readonly` agent fails to load, the turn is killed when 1.x warns that it is falling back to the default agent (before the prompt is sent) and refused, rather than run with write access
  - to test a change to this config, use adversarial prompts that include asking the agent to delegate; `opencode agent list` shows compiled rules that look the same for a safe and an unsafe agent
- Install OpenCode 2 with `npm install -g @opencode/cli` (the package its installer, `curl -fsSL https://opencode.ai/v2/install | bash`, downloads), or OpenCode 1.x with `npm install -g opencode-ai`. Both provide `opencode`; uninstall one before installing the other. OpenCode 2 keeps the session database in the same place and migrates a V1 database in place on first start. Auth via `opencode auth login` **or** any provider env var (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, etc.) — opencode picks up either path
- The `0.0.0-beta-N` builds that preceded OpenCode 2's first release (from `opencode upgrade --major` and the `@opencode-ai/cli` npm package) are refused at session start: they send no `step_finish`, so a turn has no tokens and no cost. If the version cannot be read, the session starts as OpenCode 1.x
- `mcpServers` → `mcp` entries in `OPENCODE_CONFIG_CONTENT`: `{ type: 'local', command: [command, ...args], environment }` or `{ type: 'remote', url, headers }`, beside the read-only agent's definition when there is one. OpenCode 1 merges the variable deep into its config files, so a configured server of the same name keeps its fields (`headers`, `enabled: false`) on the session's: a server named like one in the config `opencode debug config` prints in the session's directory fails the session at start (measured on 1.19.6). OpenCode 2 puts the session's server in place of a configured one of the same name, whole (measured on 2.4.2). OpenCode connects to a remote server over streamable HTTP only, so an SSE server fails the session at start (OpenCode 2.4.2 POSTs to an SSE endpoint and fails to connect). OpenCode 1's read-only agent leaves MCP tools callable (it denies edit, bash, webfetch, task and external_directory); OpenCode 2's denies every action but reads, so a read-only session there has no MCP tools
- Binary: `opencode` (set `OPENCODE_BIN` env var to override). **Windows:** the npm `.cmd` shim launches through `src/engine-spawn.ts` (cross-spawn), as for codex above.

```typescript
await manager.startSession({
  name: 'opencode-task',
  engine: 'opencode',
  model: 'anthropic/claude-sonnet-4',
  cwd: '/project',
});
```

> **Schema stability:** opencode releases nearly daily and the JSON event schema is not formally documented. The parser tolerates unknown event types and missing fields — but pin a tested `opencode` version in CI if you depend on field names.

#### OpenCode 2

OpenCode 2 keeps `run --format json` and the same event stream, including `step_finish` with tokens and cost. Where it differs, the wrapper follows it (measured on 2.3.2):

- The session holds a private server, `opencode serve --stdio --port 0`, started on first use in the session's directory with the session's environment (the read-only agent's `OPENCODE_CONFIG_CONTENT` included), on 127.0.0.1 behind a random `OPENCODE_PASSWORD`. Turns run as `run --server <url>` clients of it. It is stopped once nothing has used it for 30 seconds and started again when needed, so an idle session holds no process (a server is about 0.5 GB resident). A server that does not start leaves the turn on `--standalone`, a private server for that one run; after two failures in a row the session stops trying. `CLAWO_OPENCODE_STANDALONE=1` runs every turn on `--standalone`. Never the background service: without `--server` or `--standalone`, `run` hands the turn to OpenCode's background service when one is running (the desktop app starts one), and that service uses its own configuration and environment instead of the session's
- An `--agent` or `--model` stays the conversation's for the turns after it. The turn after a `plan` turn passes the session's agent (`build` when it names none); after a send with its own model, a session that names no model passes the model the conversation had before (or the server's default)
- Effort is sent as part of the model, `--model provider/model#effort`; there is no `--variant`. A variant the model does not offer fails the turn before the model is called (`Variant unavailable`), so the wrapper runs the turn again without it and does not ask for that variant again in the session; the level degrades as it does on 1.x. A model already written as `provider/model#variant` is passed as is, and priced and measured as `provider/model`. Without a `provider/model`, effort is not sent, and the session logs that once
- The model a turn ran on: `run` does not name it, so on a session that names no model the wrapper reads it from the conversation's newest assistant message on the held server after each turn, a failed or stopped one included. The ledger records it, the session is priced at it when opencode reports no cost, and the context is measured against its window. A turn run `--standalone` has no server to read it from and keeps the last model read, or `opencode-default`
- The read-only agent is defined in the V2 format: ordered `permissions` rules that deny every action and then allow only `read`, `glob` and `grep`, with `.env` reads left to ask (a non-interactive run rejects an ask). Agent rules apply after the user's global and project rules, so a user's `allow` cannot reopen them. Measured: a write, a shell heredoc, a delegation to a subagent and a read outside the project were each refused, and the denied tools are not offered to the model
- An `--agent` that does not exist fails the turn, rather than falling back to the default agent as 1.x does
- Images are passed as `-f <path>` and sent to the model as data URLs; OpenCode 2 refuses a file over 10 MiB, which fails the turn
- `mcpServers` go under `mcp.servers.<name>` (the shape `opencode mcp add` writes on 2.4.2), in the environment of the held server, which starts them
- `noSessionPersistence` (or `skipPersistence`) also creates the session (or fork) with `--archived`, and the delete on stop runs with `--standalone`: without it the command goes to the background service and starts one when none is running
- `customSessionId` (an id starting with `ses`; anything else is refused at session start): the first turn runs `--session <id>`, which creates the session under that id, or continues it if it already exists. OpenCode 1 cannot create a session under a given id, so there the option is not sent and the session logs that once
- `bare` has no equivalent; the session logs that once
- `retry` events (an API call being retried) count in the session's `retries`, with the error's type, else its HTTP status, as `lastRetryError`
- Writable sessions run under OpenCode 2's default policy, which allows file access outside the project without asking; 1.x asked, which a non-interactive run rejects. To keep the 1.x behaviour, add `{ "action": "external_directory", "resource": "*", "effect": "ask" }` to `permissions` in your OpenCode configuration
- The shell tool is named `shell` (1.x: `bash`), and the permission actions `subagent` and `edit` replace `task`, `write` and `patch`
- A `background_wait` event (`run` waiting for a subagent it started) is logged as `waiting for N background job(s)`

#### What a session reaches on OpenCode

Through the held server (OpenCode 2 only, except where noted):

| Feature                                                                                                                                        | How                                                                                                                                                                                                                                                          | Through clawo                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| Steering the turn in flight                                                                                                                    | `POST /api/session/<id>/prompt` with delivery `steer`; the agent reads it before its next model call, in the same turn                                                                                                                                       | `deliverMidTurn`: inbox messages, `workflow_steer`, goal steers    |
| Interrupt                                                                                                                                      | `POST /api/session/<id>/interrupt`, which also stops the turn's background shells and subagents; `run` ends with `Session interrupted`, read as `stop_reason: 'interrupted'`. A first turn or a fork with no id of its own yet is stopped with its server    | `session_interrupt`                                                |
| OpenCode's commands: `init`, `review [commit\|branch\|pr]`, `goal`, `automation`, and the user's and project's own (`.opencode/commands/*.md`) | `POST /api/session/<id>/command`, followed until the session is idle; text, tools, tokens and cost come from the messages it wrote, and it counts as a turn. A command OpenCode refuses (unknown name, bad arguments) is no turn                             | `session_command` (`commandStyle: 'rpc'`), `turnCommand`           |
| `/compact`                                                                                                                                     | `POST /api/session/<id>/compact`, waited for; `preTokens` is the last prompt, `postTokens` the summary; its tokens and cost are the session's. OpenCode writes the summary with its own prompt, so a `summary` is not sent                                   | `session_compact`, `autoCompactPercent`, `session_command compact` |
| `/btw` side question                                                                                                                           | `POST /api/session/<id>/generate`: an answer from the conversation's context, which stays as it was; no tools run                                                                                                                                            | `session_aside`                                                    |
| `/undo`                                                                                                                                        | `revert/stage` at the user message `turns` back (or `messageId`), then `revert/commit`; with `files` the files those turns changed are restored from OpenCode's snapshots and named in the note                                                              | `session_rewind`                                                   |
| `!cmd` shell                                                                                                                                   | `POST /api/session/<id>/shell`: the output goes into the conversation for the agent's next turn, with no model call. Refused on a read-only session: it is the user's shell, not the agent's                                                                 | `session_command shell <command>`                                  |
| Skills                                                                                                                                         | `POST /api/experimental/session/<id>/skill` loads a skill without a turn. OpenCode loads the user's Claude Code skills as well (`OPENCODE_DISABLE_CLAUDE_CODE_SKILLS` turns that off)                                                                        | `session_command skill <id>`                                       |
| Info                                                                                                                                           | `models`, `agents`, `skills`, `mcp`, `usage`, `goal-status`: read from the server, no turn. An OpenCode command of the same name wins                                                                                                                        | `session_command <name>`                                           |
| Native `/goal`                                                                                                                                 | `OpencodeGoalSession`: `/goal <objective>`, `pause`, `resume`, `clear`; state from `POST /api/rpc/opencode.goal/get`. OpenCode's judge model decides after each round whether the objective is met; at most 50 rounds                                        | goal node `nativeGoal: true`, `clawo goal --native-goal`           |
| Quota                                                                                                                                          | `GET /api/experimental/usage/limits` (OpenCode Go's rolling, weekly and monthly meters, and budgets), through the session's server or `opencode api --standalone`; nothing to report without a subscription or budget                                        | `engine_quota`, `clawo quota opencode`                             |

While it follows a command, a compaction or a goal, the session does what `run` does for its own turns: a permission request is rejected (answered `once` under `dangerouslySkipPermissions`, never on a read-only session), and a question form is cancelled with `run`'s message, since nobody is there to answer it; requests from subagents are answered too. Before the work, the conversation is moved to the session's agent (the read-only agent on a read-only session) and model. A session with no conversation yet creates one (`POST /api/session`, titled, archived when ephemeral), and a fork not yet made is forked (`POST /api/session/<id>/fork`).

The native goal against clawo's turn loop (`TurnGoalSession`, the default): OpenCode's judge, not a `GOAL COMPLETE` line in the reply, decides the goal is complete; a steer reaches the round in flight, or waits in the conversation for the next round; OpenCode's goal has no token budget, so clawo checks `tokenBudget` every few seconds and, when it is spent, pauses the goal and interrupts the round (`budgetLimited`); a loop that ends with the plugin still `active` (a timeout, a server that stopped) reads `paused`, which the node resumes with `/goal resume`, or sets again when the server no longer holds the goal. A goal that is idle while it waits for a background command or subagent is still being worked on: clawo follows it, and keeps the server, until it goes on or OpenCode pauses it (30 minutes). OpenCode pauses a goal its judge finds blocked or making no progress; clawo reports the judge's reason, resumes the goal once, and ends it `blocked` when it stops for such a reason again. Automations (`/automation create`) fire from a running OpenCode server; the session's server stops with the session, so a scheduled automation needs OpenCode's own background service.

OpenCode 1 has no server API clawo drives: a command runs as `run --command <name>` with its arguments on stdin (and `turnCommand` the same way); an unknown one fails before any model call and is no turn. Listing commands, rewinds, steering and the native goal are not supported there; compaction and side questions are clawo's (a summary turn and a new OpenCode session, `trigger: 'fallback'`; a throwaway read-only session for `session_aside`).

### ACP agents (`engine: 'acp'`)

Drives any agent that serves the [Agent Client Protocol](https://agentclientprotocol.com) on stdio, with no per-agent code. Run through it so far: Kimi Code 2.9.1 (`kimi acp`), Qwen Code 0.29.7 (`qwen --acp`), Qoder CLI 1.1.108 (`qodercli --acp`), CodeBuddy Code 2.190.0 (`codebuddy --acp`), TRAE CLI 0.221.0 (`traecli acp serve`), MiniMax Code 0.8.5 (`mcode acp`), DeepSeek's dsh 0.2.1-rc.2 (`dsh --profile acp`), OpenCode 1.19.4 and 2.4.2 (`opencode acp`), Cursor Agent 2026.12.15 (`cursor-agent --trust acp`), Antigravity 1.5.19 (`agy acp`) and Grok Build 1.0.92 (`grok agent stdio`). This is the client side of the protocol; [acp.md](./acp.md) is the other side, where the orchestrator is the agent.

- `acpAgent` names the agent: a bundled preset id (`agy-acp`, `cursor`, `grok`, `kimi-code`, `minimax-code`, `qwen-code`, `qoder`, `codebuddy`, `traecli`, `dsh`; `clawo engines` lists them), or, from a local caller only, an inline `{ name, command, commandEnv?, args?, env?, contextWindow?, pricing?, extension? }`. Over HTTP, which includes the `clawo` CLI, only a preset id is accepted, as for `customEngine`.
- `extension` names an agent's own protocol extensions the client reads (registered in code; `grok`, `cursor`, `qoder`, `codebuddy` and `traecli` today). An extension can also declare the modes the agent runs natively (`AcpExtension.nativeModes`: `grok`'s `/deep-research` and `/workflow`) and count the runs it launches as background work until they report back (`AcpExtension.background`) — in a turn the agent starts, or by a file the run writes, found from the finished tool call that launched it and read until it says the run is over (`background.fromTool`; `qoder`: a `Workflow` run's `output.json`) — take a finished run's whole report from the notice the agent opens the reporting turn with (`background.notice`), and, when a run reports back, add what the agent's own record of the session counts beyond what its stream reported (`background.spent`; `grok`: `grok usage <session id>`). An extension can report every turn's end and usage by a notification, including a turn the agent started itself — a background run reporting back, a scheduled prompt — which is delivered as an engine turn, with the text that arrived while no prompt was in flight (`grok`). It can read the agent's plan from the agent's own methods, read as requests or notifications and answered "method not found", so the agent goes on as with a client that does not implement them (`cursor`: `cursor/update_todos`, `cursor/create_plan`). And it can start the agent process with an environment of the session's own, removed once the process exits or the server does (`cursor`: a config directory, below). The `grok` preset is Grok Build's long-lived route; see [Grok headless features through clawo](#grok-headless-features-through-clawo).
- One agent process per session; each send is one `session/prompt` on one ACP session, so the conversation carries over between sends. `initialize` advertises no `fs` or `terminal` capability: the agent reads, writes and runs commands with its own tools.
- A turn succeeds when the agent ends it with `stopReason: "end_turn"`; any other stop reason (`refusal`, `max_tokens`, `cancelled`, …) fails it. A turn that runs past its timeout is cancelled with `session/cancel`; until the agent ends that prompt, for up to 5 seconds, the next send waits, so nothing it still says goes into the next reply, its permission requests are answered `cancelled`, and what it spent is counted. An agent that exits mid-turn fails the turn and the session.
- `session_interrupt`, and a spend cap a turn passes while it runs, send `session/cancel` for the prompt in flight: the agent ends the turn with stop reason `cancelled`, and the send fails with `stopped the turn: cancelled`. The agent process and its session are kept, and the next send goes on in the same conversation. A turn interrupted while clawo is still setting its model, effort or mode sends no prompt and is not a turn; a permission request the agent sends after the cancel is answered `cancelled`. A turn the agent started itself cannot be interrupted. A prompt the agent ends `cancelled` at once, with no text, thought or tool call and no cancel from clawo, is an agent still settling from the last cancel, and is sent again after 0.5 s, 1.5 s and 3 s (measured: CodeBuddy Code 2.190.0 ends every prompt within about half a second of a cancel that way).
- `session/request_permission` is answered at once from `permissionMode` and the tool call's kind (ACP `ToolKind`), as Claude Code's modes allow: `bypassPermissions` and `auto` pick an allow option for every call; `acceptEdits` for reads and file edits (kinds `read`, `search`, `think`, `edit`, `delete`, `move`; an edit whose `locations` name a file outside the session's directory and `addDir` is rejected, one that names none is taken by its kind), and a reject option for a command, a fetch or anything else (`execute`, `fetch`, `switch_mode`, `other`, or no kind); `dontAsk` for reads only; any other mode rejects every call. Under the default `acceptEdits` an agent that asks before running a command is refused, so give the session `bypassPermissions` or `auto` for work that runs commands. Nothing waits on a person.
- Resume: the agent's session id is the resume id (`stats.acpSessionId`). A resumed session reattaches it with `session/resume`, or `session/load` when that is all the agent offers; an agent with neither fails the start rather than opening a new conversation. A start that fails, or in which the agent leaves a request unanswered for 5 minutes, ends the agent process.
- Usage and cost are whatever the agent reports (`PromptResponse.usage`, `usage_update`, or its extension's turn reports). Totals an agent keeps for its own session are counted from where a resumed session stood, and go on top of what was spent before a compaction. A session resumed by an id clawo did not save has no starting figure unless the agent reports its cost at the resume, so its first turn counts the whole conversation. With `pricing` set and no reported cost, the cost is estimated from the reported tokens. Kimi Code 2.9.1, Qwen Code 0.29.7, Qoder CLI 1.1.108, CodeBuddy Code 2.190.0 and dsh 0.2.1-rc.2 report neither, so their sessions show 0 tokens and $0 (Kimi Code, Qwen Code and CodeBuddy report the context they use; Qoder and CodeBuddy bill in credits of their own). MiniMax Code 0.8.5 and TRAE CLI 0.221.0 report each turn's tokens and no cost (their presets set `usage: 'turn'`). OpenCode reports tokens; grok, through its extension, tokens and cost.
- **Images** (`session_send` `images`) go in front of the message as ACP `image` content blocks, to an agent that declares `promptCapabilities.image` at `initialize`; one that does not refuses the message before anything is sent. agy 1.5.30's `agy acp` declares them (measured: the model named the colour of a PNG sent this way), so the `agy-acp` preset is how a session on agy takes images; `agy -p` has no image input and the `agy` engine refuses them.
- `sandboxMode: 'read-only'` is refused at start. The agent's tools run inside the agent process and this client sees only the permission requests the agent chooses to send, so nothing here can stop a write. `permissionMode: 'plan'` rejects every permission request the agent does send.
- What the agent advertises is what the session can do; nothing here is per agent. Measured shapes: agy and Cursor return session `modes` and a `mode` config option, OpenCode only the option, grok neither; all four a `model` config option, and agy, Cursor and grok the unstable `models` list too; a thought-level option on agy (`thought_level`) and grok (`reasoning_effort`), none on Cursor or OpenCode.
  - **Commands** (`commandStyle: 'text'`): the agent's `available_commands_update` list is `session_command list` — name, description, the input hint as `args`, each one starting a turn — waited for up to 5 s once when it has not arrived (grok lists before `session/new` answers; that list is kept). `session_command run <name> [args]` sends the prompt `/name args` as a turn; a name the list lacks is refused, and an agent that lists nothing takes no commands. `turnCommand` and a send's own `command` work the same way, looked up by their name when given with arguments (`/workflow nightly-audit`), and are refused at the first send when the list lacks them. The instructions of a new session (`systemPrompt`, `appendSystemPrompt`) go into the arguments of a first message that runs a listed command, so the command stays first.
  - **Modes**: `acpMode` sets the session's mode at start, by the id or name the agent lists (`session/set_mode`, or the `mode` config option on an agent without `modes`); a mode it does not list fails the start. One from the defaults file is not given to a session held to reading by its caller or by a move or handoff, since an accepting mode asks for no permission clawo could refuse. A `plan` send switches to the agent's plan mode (id or name `plan`) for that turn and back after it, whatever its outcome; on an agent with no plan mode clawo puts the plan-only instruction in front of the message instead. clawo's own `mode` command (no turn) lists the modes with the current one marked, or switches: `session_command run mode accept-edits`; it is listed only when the agent offers modes and has no `mode` command of its own. The current mode is `stats.acpMode`, as the agent last reported it (`current_mode_update`, `config_option_update`), including a switch the agent makes itself.
  - **Model and effort**: the session's `model` and `effort` are set at start through the agent's `model` and thought-level config options, or `session/set_model` for an id only the `models` list has (agy's `gemini-3.8-flash-low`, which sets the thought level too). A model matches an option value exactly, else by value or name ignoring case, else by the value without its parameters or provider (`claude-opus-5-5` is Cursor's `claude-opus-5-5[context=300k,effort=medium,fast=false]`, `big-pickle` is OpenCode's `opencode/big-pickle`). The names are the agent's own: no registry alias is applied, so `opus` reaches an agent as `opus`. A model or effort the agent does not offer is refused, naming what it offers; `effort: 'auto'` sets nothing. `session_switch_model` and an effort switch change them in place (`live: true`); `model` and `effort` on `session_send` run one turn on them and put the previous values back after it (`perSendModel`). A switch made while such a turn runs is kept. `getCost().model`, and so the session's `reportedModel`, is the model the agent reports now.
  - **Plans**: the agent's `plan` update (and the unstable `plan_update` of items) is the latest plan, entries with `content`, `status` and `priority`: on the `result` event of the turn that reported it (`plan`) and in `stats.acpPlan`. A plan an extension reads as a document (Cursor's `cursor/create_plan`) is added to the reply of the turn that wrote it.
- The credentials are the agent's own configuration, set in its environment, and `compact` is left to the agent:
  - Kimi Code: a `kimi login` (its Kimi Code models need a Kimi plan that includes Kimi Code), or `KIMI_MODEL_NAME`, `KIMI_MODEL_API_KEY`, `KIMI_MODEL_PROVIDER_TYPE` (`kimi` by default; `anthropic`, `openai_responses`, …), `KIMI_MODEL_BASE_URL`, `KIMI_MODEL_MAX_CONTEXT_SIZE`, `KIMI_MODEL_CAPABILITIES` (measured: `anthropic` on Kimi's coding endpoint, `https://api.kimi.com/coding`, model `k3.1-pro`). `KIMI_BIN` overrides the command.
  - Qwen Code: an OpenAI-compatible key (`OPENAI_API_KEY`, `OPENAI_BASE_URL`, with `security.auth.selectedType: "openai"` in `~/.qwen/settings.json`), or a Qwen subscription; the free Qwen OAuth tier is gone. Measured on Alibaba's endpoint (`https://maas.qianwenaiapi.com/compatible-mode/v1`, model `qwen4-35b-a3b`). `QWEN_BIN` overrides the command.
  - Qoder: a `qodercli login`; turns spend the account's Qoder credits, which ACP does not report. `QODER_BIN` overrides the command.
  - CodeBuddy: its own login (Google or GitHub, WeChat, Tencent iOA or an enterprise domain, from its TUI's `/login`). A `model` in its `settings.json` that the account cannot use fails every turn; give the session a `model` it lists (`default-model` is Auto). `CODEBUDDY_BIN` overrides the command.
  - TRAE CLI (`traecli`): `traecli login` (TRAE App, Enterprise SSO or PAT) or a `model_providers` entry (`wire_api = "responses"`) in `~/.trae/traecli.toml` (measured on 0.221.0 with an OpenAI Responses-compatible endpoint). Its `/review` runs as a review thread whose tokens the turn's response leaves out; they are read from that thread's rollout under TRAE's home (`TRAECLI_HOME`, else `TRAE_HOME/cli`, else `~/.trae/cli`) as the turn ends. TRAE reports no cost, so its turns show $0. `TRAECLI_BIN` overrides the command.
  - MiniMax Code: an `mcode login` with MiniMax credits or a Token Plan, or a MiniMax API key added as a provider (measured: `mcode provider add --api-format openai-completions --base-url https://api.minimaxi.com/v1 --model MiniMax-M3.1-Flash --api-key-env <VAR> --use`, which writes the key's value into `~/.minimax/config.yaml`). `MCODE_BIN` overrides the command.
  - dsh: `DEEPSEEK_API_KEY` (and `DEEPSEEK_BASE_URL`); its profile chooses the model. `DSH_BIN` overrides the command.
  - Cursor: a `cursor-agent login` (or `CURSOR_API_KEY`); without a `model` it runs Cursor's stored default, and it reports no usage, so its sessions show 0 tokens and $0. `CURSOR_BIN` overrides the command. `cursor-agent acp` writes the user's `cli-config.json` on `session/new` and stores a selected model there as the user's default and in `acp-config.json` (measured on 2026.11.22), so the `cursor` preset runs it with `CURSOR_CONFIG_DIR` on a directory of the session's own: links to the user's entries, copies of those two files; ACP sessions are written through their link, so a later session loads them. Its todo list (`cursor/update_todos`, merged by id when Cursor says `merge`) and plan-mode plans (`cursor/create_plan`) are the session's plan. A question Cursor would put to a person (`cursor/ask_question`, which the client does not implement) comes back as a permission request, answered from `permissionMode`.
  - Antigravity (`agy-acp`): its own login. Model, thought level and mode changes stay in the agy process (measured: agy's `settings.json` unchanged).
- ACP has no system-prompt channel, so `systemPrompt` and `appendSystemPrompt` go at the top of the first message of a new session (a council seat's charter travels this way); a resumed session already holds them.
- `mcpServers` → the `mcpServers` of `session/new`, `session/load` and `session/resume`: a stdio server as `{ name, command, args, env: [{ name, value }] }`, its command looked up on `PATH` (ACP asks for an absolute path), a remote one as `{ type: 'http' | 'sse', name, url, headers: [{ name, value }] }`. A remote server's transport must be in the agent's `initialize` `mcpCapabilities`, or in what its extension says it takes, else the start fails naming the agent. Measured: `agy acp` 1.5.19 declares no `mcpCapabilities` and runs a stdio server's tools; `cursor-agent acp` 2026.11.22 declares HTTP and SSE and runs both; `grok agent stdio` 1.0.92 declares both but connects to an SSE server as to a streamable-HTTP one and leaves it unavailable, so the `grok` extension holds it to HTTP. The agent asks permission for an MCP call like any tool call, and `permissionMode` answers it
- `launcher` applies as for every engine.
- Where an ACP agent runs besides `session_start`: each fan-out and council agent, a workflow `agent` node, `solve`'s implementer and scouts, and a fan-out's synthesis pass (`synthesisAcpAgent`) name it by preset id in `acpAgent`; `session_handoff` takes `acpAgent` as `session_start` does. On the CLI an agent in a list is written `acp:<preset>`. Autoloop roles and ultrareview reviewers refuse `acp`: a role cannot name the agent, and a reviewer must be read-only.

```bash
clawo fanout "How would you cut this test suite's run time?" -e claude,acp:kimi-code,acp:dsh --synthesize --wait
clawo session-start kimi -e acp --acp-agent kimi-code --permission-mode bypassPermissions -d ./project
clawo session-send kimi "Fix the failing test in tests/test_io.py"
```

### A2A agents (`engine: 'a2a'`)

Drives a remote agent that speaks the [Agent2Agent protocol](https://a2a-protocol.org) (A2A 1.0, JSON-RPC binding): another clawo server, or any other A2A implementation. This is the client side; the embedded server is the other side, an A2A agent of its own. Both are in [a2a.md](./a2a.md).

- `a2aAgent` names the agent: its URL (its token, when its card asks for one, from `CLAWO_A2A_TOKEN_<HOST>[_<PORT>]` on the orchestrator host), a bundled preset id (an `a2a` block, https only), or, from a local caller only, an inline `{ url, name?, tokenEnv?, skill?, session?, contextWindow?, pricing?, interfaceOrigins? }`. Over HTTP, which includes the `clawo` CLI, a URL or a preset id is accepted; an inline config is refused, as for `acpAgent`.
- The agent card decides the rest: the first JSON-RPC interface at protocol version 1.0, the credential (HTTP Bearer or a header API key; anything else fails the start), streaming or polling. Requests go only to the agent URL's origin and the origins `interfaceOrigins` lists, redirects are not followed, and a token is never sent over plain HTTP to another host.
- Each send is one message in the agent's context, so the conversation carries over; the context id is the resume id (`stats.a2aContextId`). With `streaming` on the card the reply streams; otherwise, and when a stream closes before its task ends, the task is polled with `GetTask`. `COMPLETED` succeeds; `FAILED`, `REJECTED`, `CANCELED` and `AUTH_REQUIRED` fail the turn with the agent's message; `INPUT_REQUIRED` ends the turn with the agent's question, and the next send answers it in that task.
- An interrupt is `CancelTask`; a message mid-turn is a message naming the running task.
- `model`, `sandboxMode`, `a2aAgent.skill` and `a2aAgent.session` go to the agent in clawo's session extension, and so do `effort`, `model` and `plan` per send; a clawo agent takes them. On an agent whose card does not declare the extension they are refused, not dropped, except `plan`: clawo puts the plan-only instruction in front of the message, as on every engine whose sends take no `plan`.
- Usage is what the agent reports (a clawo agent reports each turn's tokens and cost); otherwise the tokens are estimated from the text (`tokensEstimated`), priced with `pricing` when the config has one.
- Images go as raw parts when the card's input modes take their type. `compact` is left to the agent.
- Where an A2A agent runs besides `session_start`: fan-out and council agents, workflow `agent` nodes, `solve`'s implementer and scouts, a goal (clawo runs it turn by turn), a fan-out's synthesis pass (`synthesisA2aAgent`), an executor (`"a2a:<preset|url>"`) and `session_handoff`; on the CLI `--a2a <agent>` and, in an agent list, `a2a:<preset|url>`. Autoloop roles and ultrareview reviewers refuse `a2a`.

```bash
export CLAWO_A2A_TOKEN_127_0_0_1_18896=<the other server's token>   # in this server's environment
clawo session-start remote --a2a http://127.0.0.1:18896 -d ./project
clawo session-send remote "Fix the failing test in tests/test_io.py"
```

### Community engine presets

`customEngine` accepts either an inline `CustomEngineConfig` or the id of a preset
bundled in `configs/engines/`, and `acpAgent` and `a2aAgent` do the same for the `acp`
and `a2a` engines. The preset form exists so a third-party CLI is described once and
shipped, rather than retyped by every caller. A preset carries exactly one of an
`engine` block (started with `engine: 'custom'`), an `acp` block (started with
`engine: 'acp'`) or an `a2a` block (started with `engine: 'a2a'`); naming one with
another engine fails with a message that says which to use. Bundled today:
`zcode` and `step-code` (custom), `kimi-code`, `minimax-code`, `qwen-code`, `qoder`, `codebuddy`, `traecli`, `dsh`, `grok`, `cursor` and `agy-acp` (ACP). The format is in
[configs/engines/README.md](../../configs/engines/README.md).

Engines fall into three tiers, decided by how they are verified. Bundled presets
are always `community`:

| Tier          | Maintainer  | What is verified                                                                                    |
| ------------- | ----------- | --------------------------------------------------------------------------------------------------- |
| **core**      | Maintainers | Wrapped in code, exercised live weekly, pinned to a tested version                                  |
| **community** | Contributor | The schema is validated and the preset ships. Whether it runs is the maintainer's dated attestation |
| **legacy**    | —           | Still wired, no longer tracked                                                                      |

A community preset must name its maintainer and the engine version and date it
was verified against (`provenance.maintainer`, `provenance.verifiedAgainst`,
`provenance.verifiedOn`); a link to the captured smoke-test transcript
(`provenance.smokeUrl`) is expected in review but not enforced by the schema check.

A preset never carries protocol translation. A CLI speaking its own wire format
needs an adapter binary in its author's package, with the preset pointing `bin`
at it. An agent that serves ACP needs no adapter: its preset names the command.

The `step-code` preset runs StepFun's Step Code on its own login (`step login`, a Step Plan), or on a StepFun
open-platform key: `STEP_API_KEY` with `STEP_BASE_URL=https://api.stepfun.com`, since the default endpoint
serves Step Plan subscriptions only (measured on 0.1.9 with `step-5-preview`). A cost Step reports itself is
taken as reported; Step's catalog has no price for the platform models, so their turns are priced at the
fallback rate (see `pricing` in the custom engine fields below). Each send resumes the conversation by the session id Step reports, and
`effort: 'ultra'` runs as `--thinking max`. `STEP_BIN` overrides the command.

The `zcode` preset runs Z.ai's ZCode CLI headless (`zcode --prompt … --output-format stream-json`), one process
per send, resumed by the `sess_…` id its result line reports. Z.ai publishes ZCode as a desktop app; the CLI is
its command-line release, built from the open-source repository (`pnpm build:zcode` in `zai-org/ZCode`) and
installed by the `install.sh` that build writes (`~/.local/bin/zcode`). It signs in with `zcode login` (Z.AI or
BigModel), or runs any provider in `~/.zcode/v2/provider_config.json` (`anthropic-messages`,
`openai-chat-completions`, …); the model is the one that file selects, so the session's `model` is not passed.
Its events (`model.streaming`, `tool.updated`, `session.updated`, `result`) give the reply, tool calls, each
request's prompt for `contextPercent`, and the turn's usage; `permissionMode` maps to `--mode` (read-only is
`plan`). Measured on 4.2.0 (CLI 0.18.4). `ZCODE_BIN` overrides the command.

Over HTTP — which includes the `clawo` CLI — a custom engine or an ACP agent may be
given **only** as a preset id. An inline config names a binary and its arguments and
is refused there; a preset id cannot introduce either, so it is the same class as
naming a built-in engine, and `engine: 'codex'` already spawns an executable over
that surface. Presets are therefore the supported way to reach either from the CLI:
`clawo engines` lists what is bundled, and
`clawo session-start <name> -e custom --custom-engine <id>` (or
`-e acp --acp-agent <id>` for an ACP preset) starts one.

Contribution steps and the smoke script: [CONTRIBUTING.md](../../CONTRIBUTING.md#contributing-an-engine).

### Running an engine under a launcher

`SessionConfig.launcher` is an argv prefix the engine binary runs under, for every
engine: `launcher: ['/opt/task/sandbox.sh', 'task', '0 1']` spawns
`/opt/task/sandbox.sh task '0 1' codex app-server …`. This is how a caller puts
the agent inside its own sandbox (bubblewrap, a container entry point, `taskset`)
without a custom engine. The agents started for the session (delegates, executors,
swarm workers, the agents of its modes and runs) run under the same launcher, on
any engine, so it must take any engine's command line. The launcher is the caller's own command, at the same
trust level as a contract's command check, which the HTTP API also accepts: set
it through the SessionManager API, the `session_start` tool, `/session/start` or a
workflow spec (the `goal` node's `launcher`, which `workflow_start` and
`clawo goal --launcher` also take). On Windows, a launcher that runs through
`cmd.exe` (a `.cmd` or `.bat`) is held to the same argv rule as an engine shim: an
argument with a newline or an unbalanced double quote is refused before spawning,
so an engine that takes its prompt on the command line needs a launcher that is a
real executable.

## Modes on each engine

A mode ([sessions.md](./sessions.md#modes)) runs natively where the session's engine has it, on a child on an
engine that has it, or as clawo's own version on the workflow kernel. What each engine runs natively, and how:

| Engine                       | Verb            | How it runs                                                                                                                                                                                                                                    | Verified     |
| ---------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| Claude Code                  | `workflow`      | A setting, not a command: a turn of a session with `ultracode`; the Workflow tool's run reports back in a turn the CLI starts, which the send waits for                                                                                        | yes, 2.1.337 |
| Claude Code                  | `review`        | `/code-review <level>` (`high` by default), a forked command whose agents only read; 30 minutes by default                                                                                                                                     | yes, 2.1.332 |
| Claude Code                  | `deep-research` | `/deep-research`, a named workflow of parallel web agents, in the background. Its launch, and a stop at the CLI's own spend cap, measured on 2.1.337; a full run not                                                                           | no           |
| Claude Code                  | `goal`          | `/goal` (`nativeGoal`)                                                                                                                                                                                                                         | no           |
| Codex (`codex`, `codex-app`) | `teamwork`      | The turn at effort `ultra`, told to split the task among sub-agents of Codex's own (`spawn_agent`, `wait_agent`), wait for every one and integrate their work; `n` caps how many run at once. Sub-agents run in the session's sandbox, so a read-only session's cannot write | yes, 0.177.1 |
| Codex (`codex`, `codex-app`) | `boost`         | The turn at effort `ultra`: Codex does the task, then a sub-agent reviews and improves the work, `rounds` times (1 by default)                                                                                                                 | yes, 0.177.1 |
| Codex (`codex`, `codex-app`) | `review`        | An RPC: the app-server's `review/start`, a reviewer agent of Codex's own over the change, the task as its instructions; 30 minutes by default. Not on an ephemeral session (`noSessionPersistence`)                                            | yes, 0.172.0 |
| `codex-app`                  | `goal`          | The thread's own goal (`thread/goal/set`); not on an ephemeral thread                                                                                                                                                                          | yes, 0.177.1 |
| Antigravity                  | `boost`         | `/boost` as the turn's command; 60 minutes by default. A `/boost` review ran 12 minutes in a read-only session                                                                                                                                 | yes, 1.5.19  |
| Antigravity                  | `teamwork`      | `/teamwork [skip-interview]`; 240 minutes by default. The team keeps state in agy's app data, outside clawo's sandbox                                                                                                                          | yes, 1.5.19  |
| Antigravity                  | `swarm`         | `/swarm`; 120 minutes by default. Print mode returns once every worker has finished                                                                                                                                                            | yes, 1.5.25  |
| Antigravity                  | `workflow`      | `/run-workflow <name>`; 60 minutes by default. Print mode returns once the workflow it starts in the background has ended                                                                                                                      | yes, 1.5.25  |
| Antigravity                  | `goal`          | `/goal` (`nativeGoal`); 240 minutes by default                                                                                                                                                                                                 | no           |
| Grok (print)                 | `goal`          | `/goal` (`nativeGoal`); 240 minutes by default                                                                                                                                                                                                 | yes, 2.0.13  |
| Grok (`acp:grok`)            | `deep-research` | `/deep-research <query>`, a run that reports back in a turn grok starts (background); 45 minutes by default. Its workers' spend is seen when it reports back (`spendAtEnd`), so `auto` does not take it for a session with a spend cap over it | yes, 2.0.13  |
| Grok (`acp:grok`)            | `workflow`      | `/workflow <name>`, the same way, also `spendAtEnd`; 120 minutes by default                                                                                                                                                                    | no           |
| Qoder (`acp:qoder`)          | `deep-research` | `/deep-research`, a workflow in the background, read from the `output.json` it writes when it is over (its end is not on the stream); the report is rendered from the result there. `spendAtEnd`: Qoder reports no spend over ACP              |
| Qoder (`acp:qoder`)          | `swarm`         | `/batch`, workers in git worktrees of their own whose branches it merges, told to finish them inside the turn                                                                                                                                  |
| CodeBuddy (`acp:codebuddy`)  | `review`        | `/code-review` over the working tree's changes, told to report only (given no instruction it applied its fix)                                                                                                                                  | yes, 2.190.0 |
| TRAE CLI (`acp:traecli`)     | `review`        | `/review` over the working tree's changes, told to report only                                                                                                                                                                                 | yes, 0.221.0 |
| Cursor (its own build)       | `best-of-n`     | `/best-of-n`, in worktrees under `~/.cursor`, outside clawo's sandbox; 60 minutes by default                                                                                                                                                   | no           |
| Cursor (its own build)       | `review`        | `/multi-model-review`                                                                                                                                                                                                                          | no           |
| Cursor (its own build)       | `goal`          | `/goal`                                                                                                                                                                                                                                        | no           |
| OpenCode 2                   | `review`        | `/review`, through the held server. Measured in a session that may write, and in one that only reads, where it runs under clawo's read-only agent (no shell: it reads the files)                                                               | yes, 2.4.5   |
| OpenCode 2                   | `goal`          | `/goal` (`nativeGoal`)                                                                                                                                                                                                                         | no           |

The modes are read from each wrapper (`nativeModes`), as `engine_capabilities` reports them. Cursor's entries hold
only while `cursor-agent` runs the Cursor CLI's own build: on the unified Grok CLI it declares none. Grok's
`/deep-research` and `/workflow` run in the background and finish only on the ACP route (`acp:grok`), so those two
modes are that route's. `auto` calls `acp:grok` for deep research from a session whose engine has no verified deep
research of its own, though not from one that only reads or has a spend cap over it ([sessions.md](./sessions.md#modes)).
Qoder's and CodeBuddy's are read from their ACP presets' extensions (`qoder`, `codebuddy`). OpenCode 1, custom
engines, A2A agents and the other ACP agents run no mode natively. A command a mode runs is checked
against the session's listing first, so a build that lacks it is refused before anything runs. The weekly sweep
checks each core engine's verified entries against the engine's listing (`npx tsx scripts/sweep.ts --no-live`).

Codex's `teamwork` and `boost` are Codex at effort `ultra`, which delegates to sub-agents of its own: the mode runs
the session's turn at that effort (another effort asked for is refused) with an instruction to use its sub-agents and
to wait for them. What the sub-agents spent is read from their rollouts (`codex`) or their threads' usage
(`codex-app`) and reported as a member of its own (`<name>-agents`). A `codex exec` process ends with its root turn
and ends any sub-agent still running then: the mode's result says how many. On `codex-app` a sub-agent can outlast the
root turn; it counts as background work, which the send waits for and the mode stops at its end. Codex's
`persistent` effort ("keep working on long-running tasks") is set with `codexConfig: { model_reasoning_effort:
'persistent' }`; a session that sets no effort runs at the one in the user's `config.toml`.

`ultracode` is Claude Code's: on another engine a session that asks for it is refused, pointing to the `workflow`
mode, which reaches Claude Code's workflows from any session. Claude Code command aliases (`/review` for
`/code-review`) are matched when a command is checked. Subagent definitions (`agents`) are taken by Claude Code and Grok
(`--agents`) and Cursor (a plugin directory); any other engine refuses a session that is given them.

**Delegation channels.** How an agent in a session delegates ([sessions.md](./sessions.md#delegation)), as
`engine_capabilities` `delegationChannels` reports it for a writing session:

| Engine                                    | Channels                                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------------------- |
| Claude Code                               | `mcp`, `shell`                                                                              |
| `codex`, `codex-app`                      | `mcp`; `shell` too under `sandboxMode: 'danger-full-access'` (the sandbox cuts the network) |
| Cursor, OpenCode                          | `mcp`, `shell`; read-only: `blocks` only                                                    |
| ACP agents (the agy and grok presets too) | `mcp`, `shell`                                                                              |
| agy, grok (print), custom engines         | `shell`, `blocks`                                                                           |
| A2A agents                                | `blocks`                                                                                    |

A session that only reads has no `shell` channel.

**A session's limits on other engines.** The agents a session's work starts — a mode's child or run, a delegate, a
goal's agent and its judges, a swarm's coordinator and through it its workers, a verifier's fixer, every agent of a
run started for the session — are held to the session, on whatever engine they run, through each engine's own
settings:

- A session that bypasses permissions (`bypassPermissions` or `dangerouslySkipPermissions` unsandboxed, Codex with
  `danger-full-access`) lets its agents bypass them too.
- Any other session that writes holds its agents to its own permission mode at most, `acceptEdits` at most where the
  session runs sandboxed to its workspace (a Codex session with no `sandboxMode` does), and runs them in
  `workspace-write` on Codex, Grok, Cursor and Claude Code, whose OS sandbox holds a command to the workspace
  (Claude Code through its own `sandbox` setting). On Antigravity, which has no OS sandbox in print mode, `acceptEdits`
  is as far as it goes: edits only in its workspace and no command it would ask about. An ACP agent under
  `acceptEdits` has an edit approved only for the files it names inside its directories. An A2A agent works on a
  machine of its own and gets no sandbox; under a session that only reads it reads too.
- Such an agent takes from the defaults file nothing that widens what it may do (`permissionMode`, `sandboxMode`,
  `allowedTools`, `addDir`, `instructionDirs`), and moving engine at a usage limit it is held on the new engine as
  it was on the old. OpenCode has neither a permission mode nor an OS sandbox, and a custom engine's flags are
  its own config's, so a writer on either only reads under such a session.
- An agent that asks for `plan` counts as one that only reads where its engine has a plan mode; on Codex and
  OpenCode, which have none, its sandbox decides, and is held as a writer's.
- A session that only reads holds every agent to reading, in each engine's read-only mode.
- Tool lists reach Claude Code and Grok, the engines that take them: the session's denied tools on every agent there,
  a read-only session's included, its allowed tools on the writing ones. A session that denies tools refuses an
  agent on any other engine: a delegate, a mode's child, a swarm worker, a goal's judge, and an agent whose
  `fallbackEngines` names such an engine, which it would move to at a usage limit. A failover to Claude Code or Grok
  keeps the session's tool lists.

## ISession Interface

All engines implement `ISession`, making them interchangeable at the `SessionManager` level:

```typescript
interface ISession {
  // Identity
  sessionId?: string;
  readonly pid?: number;

  // State
  readonly isReady: boolean;
  readonly isPaused: boolean;
  readonly isBusy: boolean;

  // Lifecycle
  start(): Promise<this>;
  stop(): void;
  pause(): void;
  resume(): void;

  // Communication
  send(message, options?): Promise<TurnResult | { requestId; sent }>;

  // Observability
  getStats(): SessionStats & { sessionId?; uptime };
  getHistory(limit?): Array<{ time; type; event }>;
  getCost(): CostBreakdown;

  // Context
  compact(summary?): Promise<TurnResult | { requestId; sent }>;
  getEffort(): EffortLevel;
  setEffort(level): void;

  // Model
  resolveModel(alias): string;

  // Events (EventEmitter)
  on(event, listener): this;
  once(event, listener): this;
  emit(event, ...args): boolean;
  removeListener(event, listener): this;
}
```

`SessionStats` requires `turnsSucceeded` as well as `turns`, so an engine that
implements this interface has to say which of its turns succeeded — the exit code
is not the answer on every engine. See [Stats & Monitoring](./sessions.md#stats--monitoring).

Optional members a wrapper implements where its engine can:

- `nativeModes` — the modes the engine runs itself, each `{ command? | setting? | rpc?, completes: 'turn' |
'background', readOnlyOk, verified, spendAtEnd?, note? }` ([Modes on each engine](#modes-on-each-engine)). Declare an entry
  `verified: false` until it has been run end to end; `auto` takes only verified ones, and the weekly sweep checks
  each verified entry's command against the engine's listing. Mark it `spendAtEnd` when the spend of the agents it
  starts is seen only when it reports back: `auto` does not take it for a session with a spend cap over it.
- `pendingBackground()` — how many pieces of background work the session's turns launched have not reported
  back. The session emits `SESSION_EVENT.BACKGROUND_DONE` when it falls to 0, and when the engine process ends with
  work still counted. An ACP agent's extension does this through `AcpExtension.background`.
- `liveSpend()` — what the turn in flight has spent so far, its sub-agents included, where the engine lets it be
  read mid-turn; the live spend cap polls it ([observability.md](./observability.md#spend-caps)).

## Team Tools Across Engines

Team tools (`team_list`, `team_send`) operate on the standing forum for **every** engine: its members are the plain sessions of every clawo process, whatever engine each one runs, the interactive Claude Code, Codex, Antigravity and Grok agents in tmux panes, and remote agents. `team_list` lists the other active sessions with their engine and status, then everyone else on the forum; `team_send` sends a message the way `session_send_to` does.

Delivery is per engine (see [inbox.md](./inbox.md)), and never makes an agent do anything but receive the message:

| Engine                                      | In a turn                                                                                                 | Idle                                          |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Claude Code, `codex-app`, OpenCode 2, `a2a` | into the turn in flight (`deliverMidTurn`)                                                                | a turn of its own, where the wake rules allow |
| agy, `codex` (exec)                         | the engine's hook, with `clawo hooks install`: before agy's next model call, after Codex's next tool call | the same                                      |
| any other                                   | with its next turn, which starts as soon as this one ends                                                 | the same                                      |
| Claude Code in a terminal                   | its own message socket                                                                                    | the same                                      |
| agy, Codex in a terminal                    | the engine's own interface where clawo can use it, else its hook                                          | the same interface, else typed into an empty box nobody is typing in |
| Grok in a terminal                          | the engine's hook, after its next tool call or as its turn ends                                           | typed into an empty box nobody is typing in   |

`engine_capabilities` reports the in-turn route as `messagesMidTurn` (`steer`, `hook`, `next-turn`). A teammate answers with a `<new-forum-post re="…">` block in its reply (an agent in a terminal: `clawo msg reply`), which comes back to the sender and wakes it if it asked and went idle.

Sessions that a council, an autoloop, a fan-out or a workflow node started belong to their run: `team_list` leaves them out, and `team_send` to one fails with the way to reach it (`workflow_forum` `post` on that run). A Claude Code session started this way also refuses Claude Code's own peer messages (`crossSessionInbound: 'refuse'`) unless its mode set a policy.

> **Note:** Claude Code does have a native experimental "Agent Teams" feature (v2.1.32+, `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`), but it is an in-process TUI mechanism with no slash command or stdin-driven messaging — a subprocess wrapper cannot access its mailbox. Plugin team tools therefore use the engine-agnostic virtual team across the board.

## Proxy: Any Model via OpenClaw Gateway

Claude Code CLI only speaks Anthropic protocol. The built-in proxy translates Anthropic ↔ OpenAI format, letting you drive Claude Code with **any model** routed through the OpenClaw gateway.

### Zero Config

If OpenClaw gateway is running, everything is automatic:

```typescript
// No baseUrl, no env vars, no extra config
await manager.startSession({
  name: 'task',
  engine: 'claude',
  model: 'openclaw', // gateway routes to your configured model
  cwd: '/project',
});
```

What happens behind the scenes:

1. The session manager reads `~/.openclaw/openclaw.json` for the gateway port + auth (in plugin and `clawo serve` mode alike)
2. Starts a local proxy server on `127.0.0.1` (random port, auto-managed) the first time a Claude session names a non-Claude model, provided a gateway URL was found
3. Claude Code CLI sends Anthropic-format requests → proxy converts to OpenAI → gateway → any model

The proxy forwards with the gateway key and any provider keys in the environment, so it serves only the
sessions it started. Each process draws a random secret, and a session's base URL carries it as the first path
segment (`http://127.0.0.1:<port>/<secret>`). A request without it gets 401 before its body is read, so a process
that only knows the port cannot spend those credentials. The secret is in the Claude child's environment, so the
processes that session runs, and other processes of the same user that can read it, still reach the proxy. It is
not persisted, and a restarted process uses a new one. Under the secret, `POST` must be `application/json` (415
otherwise), bodies are capped at 32 MB (413), and methods other than `POST`, `GET` and `HEAD` get 405.

### Your own Anthropic-compatible gateway

A gateway that speaks the Anthropic API and serves other models under their own names (an internal model
gateway, for instance) needs none of this. Set `CLAWO_CLAUDE_GATEWAY=1` in the environment clawo runs in,
with the gateway in `ANTHROPIC_BASE_URL` (and its token in `ANTHROPIC_AUTH_TOKEN`) or in a session's
`baseUrl`. A `claude` session then passes any model name to the CLI as given (`--model gw-model-1`), starts no
proxy, and does not rewrite the base URL. Because it is read from the environment, it applies to every
`claude` session the process starts, including those of workflow, fan-out and council nodes.

Such a model is priced only from `pricingOverrides` (or the registry, if it knows the name). The CLI's own
cost figure is ignored, since it prices tokens from Anthropic's table, and without an override the cost is
recorded as 0, with a single warning per model name.

### Manual Config (optional)

Override with environment variables if needed:

| Variable         | Default                          | Description                                               |
| ---------------- | -------------------------------- | --------------------------------------------------------- |
| `GATEWAY_URL`    | Auto-detected from openclaw.json | Gateway endpoint (e.g. `http://127.0.0.1:18789/v1`)       |
| `GATEWAY_KEY`    | Auto-detected from openclaw.json | Gateway auth password/token                               |
| `GEMINI_API_KEY` | -                                | Direct Gemini API access, used when no gateway key is set |
| `OPENAI_API_KEY` | -                                | Direct OpenAI API access, used when no gateway key is set |

### Architecture

```
Claude Code CLI (Anthropic format)
  → Auto-proxy (Anthropic → OpenAI conversion)
    → OpenClaw Gateway (/v1/chat/completions, model="openclaw")
      → Any model (Gemini, GPT, local, etc.)
```

## Custom Engine (`engine: 'custom'`)

Integrate **any** coding agent CLI without writing engine-specific code. You provide a `CustomEngineConfig` that maps your CLI's flags to OpenClaw session concepts.

Two protocol modes:

- **Persistent** (`persistent: true`) — long-running subprocess with stream-json I/O over stdin/stdout (like Claude Code). It keeps the conversation; `args.resume` passes `resumeSessionId` when a session is restarted
- **One-shot** (`persistent: false`, default) — new process spawned per `send()`, with the message on the command line right after `args.print`. A send carries nothing over from the one before unless the config maps `args.resume` and the CLI reports its session id; the next send then resumes that conversation. On Windows, a CLI that runs through `cmd.exe` (an npm `.cmd` shim) cannot take a message containing a newline or an unbalanced double quote this way; use persistent mode

`appendSystemPrompt` goes through `args.appendSystemPrompt` when the config maps it. Without that flag it is put at the top of the first message of a conversation: in one-shot mode every message, or only the first when the config maps `args.resume` and the CLI reports its session id, so later sends resume that conversation; in persistent mode the first one unless the session resumed through `args.resume`.

`sandboxMode: 'read-only'` needs both `args.permissionMode` and `permissionModes.plan`, the CLI's read-only or plan value. A read-only session runs that value whatever its `permissionMode`, and never gets `args.skipPermissions`. Without them the CLI is never run writable: a persistent session refuses to start, and a one-shot session refuses every send. With both, `permissionMode: 'plan'` makes a session read-only as well: its turns do not wait for the workspace, and an orchestrated session's planner on the engine is held to reading that way.

`mcpServers` fails the session at start: there is no generic way to hand a CLI MCP servers.

### CustomEngineConfig

| Field              | Type     | Required | Description                                                  |
| ------------------ | -------- | -------- | ------------------------------------------------------------ |
| `name`             | string   | yes      | Display name (used in logs, session IDs)                     |
| `bin`              | string   | yes      | Binary path or command name                                  |
| `binEnv`           | string   |          | Env var name that overrides `bin` at runtime                 |
| `persistent`       | boolean  |          | `true` = persistent subprocess, `false` = one-shot (default) |
| `args`             | object   | yes      | CLI flag mappings (see below)                                |
| `permissionModes`  | object   |          | Maps OpenClaw mode names to CLI-specific values              |
| `effortValues`     | object   |          | Maps effort levels to the CLI's values for `args.effort`; a level it leaves out is not passed |
| `pricing`          | object   |          | `{ input, output, cached? }` per 1M tokens (see below)       |
| `contextWindow`    | number   |          | Context window size (default: 200,000)                       |
| `env`              | object   |          | Extra environment variables for the CLI process              |
| `sanitizePatterns` | string[] |          | Regex patterns to redact from stderr                         |
| `commandStyle`     | `'text'` |          | A `/name args` message runs a CLI command (see below)        |
| `commands`         | object[] |          | `{ name, description?, args? }`: the commands the CLI takes  |

With `commandStyle: 'text'`, `session_command run <name> [args]` sends the message
`/name args` as a turn and `turnCommand` puts `/<command>` in front of every message;
without it the session takes no commands. `commands` is what `session_command list`
shows, each command starting a turn, and with it a name not listed is refused rather
than sent to the model. A config with `commands` but no `commandStyle: 'text'`, or a
command name that is not one word, fails at session start.

Cost is the reported tokens priced at the registry rate for the session's `model`,
or at its `pricingOverrides` entry when it has one. An unregistered model, or no
model, is priced at `pricing`, and at the `claude-sonnet-5-6` rate (its
`pricingOverrides` entry included) when the engine sets none. A `pricingOverrides`
entry for `claude-sonnet-5-6` does not replace `pricing` for a session with no model:
it prices that model, not the CLI's own default.

Usage is read from the CLI's `usage` objects. `cache_read_input_tokens` and
`cache_creation_input_tokens` are billed on top of `input_tokens`, as the Anthropic
API means them, when the CLI names cache writes or reports more cached reads than
input; when its `total_tokens` is input plus output, or neither holds, the input is
taken to contain them.

A one-shot turn fails when the CLI's last answer ended in an error (a `message_end`
with `stopReason` `error` or `aborted`, a `result` with `is_error`), whatever the exit
code. An `error` event alone is the turn's failure only when the turn gave no answer or
the CLI exited non-zero.

A persistent engine's `result` lines name no message, so after a send that timed out,
or that an `error` event ended, the next one waits for the late result before it writes
its message; if that does not come within the send's timeout, the send fails with "the
previous turn is still running" and nothing was sent. A turn may also end on its `error`
with no result: when neither a result nor more work of the turn follows within 30
seconds, the wait is over. A writing turn keeps its workspace for as long.

### args field

| Key                      | Example                        | Description                                |
| ------------------------ | ------------------------------ | ------------------------------------------ |
| `print`                  | `"-p"`                         | Non-interactive/print mode flag            |
| `outputFormat`           | `"--output-format"`            | Output format flag                         |
| `outputFormatValue`      | `"stream-json"`                | Value for stream-json output               |
| `inputFormat`            | `"--input-format"`             | Input format flag (persistent only)        |
| `inputFormatValue`       | `"stream-json"`                | Value for stream-json input                |
| `skipPermissions`        | `"-y"`                         | Passed when `dangerouslySkipPermissions`   |
| `permissionMode`         | `"--permission-mode"`          | Permission mode flag                       |
| `model`                  | `"--model"`                    | Model selection flag                       |
| `systemPrompt`           | `"--system-prompt"`            | System prompt override flag                |
| `appendSystemPrompt`     | `"--append-system-prompt"`     | Append system prompt flag                  |
| `maxTurns`               | `"--max-turns"`                | Max agent turns flag                       |
| `resume`                 | `"--resume"`                   | Session resume flag; one-shot: passed with the session id the CLI reported |
| `verbose`                | `"--verbose"`                  | Verbose output flag (persistent only)      |
| `replayUserMessages`     | `"--replay-user-messages"`     | Replay user messages (persistent only)     |
| `includePartialMessages` | `"--include-partial-messages"` | Include partial messages (persistent only) |
| `effort`                 | `"--effort"`                   | Effort level flag                          |
| `workspace`              | `"--workspace"`                | Workspace/cwd flag (one-shot only)         |
| `extra`                  | `["--trust"]`                  | Additional static arguments                |

### Example: Persistent mode (Claude Code-compatible CLI)

```typescript
await manager.startSession({
  name: 'my-agent-task',
  engine: 'custom',
  cwd: '/project',
  customEngine: {
    name: 'my-agent',
    bin: 'my-agent',
    binEnv: 'MY_AGENT_BIN',
    persistent: true,
    args: {
      print: '-p',
      outputFormat: '--output-format',
      outputFormatValue: 'stream-json',
      inputFormat: '--input-format',
      inputFormatValue: 'stream-json',
      skipPermissions: '-y',
      permissionMode: '--permission-mode',
      model: '--model',
      systemPrompt: '--system-prompt',
      appendSystemPrompt: '--append-system-prompt',
      maxTurns: '--max-turns',
      resume: '--resume',
      verbose: '--verbose',
      replayUserMessages: '--replay-user-messages',
      includePartialMessages: '--include-partial-messages',
    },
    pricing: { input: 3, output: 15, cached: 0.3 },
    contextWindow: 200_000,
    sanitizePatterns: ['MY_API_KEY=[^\\s]+'],
  },
});
```

### Example: One-shot mode (simple CLI)

```typescript
await manager.startSession({
  name: 'simple-agent-task',
  engine: 'custom',
  cwd: '/project',
  customEngine: {
    name: 'simple-agent',
    bin: '/usr/local/bin/simple-agent',
    persistent: false, // default
    args: {
      print: '-p',
      outputFormat: '--output-format',
      outputFormatValue: 'stream-json',
      skipPermissions: '--yolo',
      model: '--model',
      workspace: '--workspace',
      extra: ['--no-color'],
    },
    permissionModes: {
      bypassPermissions: 'yolo',
      default: 'sandbox',
    },
    pricing: { input: 1, output: 5 },
  },
});
```

### Custom Engine in Council

Custom engines work in council by setting `engine: 'custom'` and `customEngine` on the agent persona:

```typescript
manager.councilStart('Build feature X', {
  agents: [
    {
      name: 'Planner',
      emoji: '🟠',
      persona: 'Architecture expert',
      engine: 'custom',
      customEngine: { name: 'my-agent', bin: 'my-agent', persistent: true, args: { ... } },
    },
    { name: 'Reviewer', emoji: '🔵', persona: 'Code reviewer', engine: 'claude', model: 'opus' },
  ],
  maxRounds: 10,
  projectDir: '/project',
});
```

## Adding a New Built-in Engine

To add a built-in engine (for CLIs that need custom protocol handling beyond what `CustomEngineConfig` supports):

1. Create `src/persistent-<engine>-session.ts` implementing `ISession`
2. Add the engine name to `ENGINE_TYPES` (from which `EngineType` is derived) and its binary to `ENGINE_BINARY_NAMES` in `src/types.ts`
3. Add a case to `engineHasNativeConversation()` in `src/types.ts` and, if the engine resumes a conversation by id, to `nativeThreadIsLive()` in `src/openai-compat.ts` and to `_sessionResumeId()` / `_storedResumeId()` in `src/session-manager.ts`, so a restart replays an id the engine can resume rather than a synthetic wrapper id
4. Add a case to `SessionManager._createSession()`
5. Add model pricing to `MODELS[]` in `src/models.ts`
6. For a core engine: add it to `ENGINES` in `scripts/sweep.ts` and pin its tested version in the engine table of `AGENTS.md`

The `ISession` interface is deliberately minimal — each engine handles its own subprocess bootstrapping, I/O protocol, and cleanup internally.

For most third-party CLIs, the `custom` engine with `CustomEngineConfig` is sufficient and requires zero code changes.
