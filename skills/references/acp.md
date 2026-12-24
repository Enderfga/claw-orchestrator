# Agent Client Protocol (ACP)

Claw Orchestrator speaks ACP in both directions:

- **As an ACP agent** (`clawo acp`): a coding agent that any ACP client drives over
  JSON-RPC stdio. Zed, JetBrains IDEs, Neovim, Emacs and the VS Code ACP extension
  are clients; so is `dsh`, whose `@deepseek-ai/dsh-subagent-acp` provider spawns an
  arbitrary command as a subagent. The model selector spans several engines, and
  session modes select the orchestration shape: a single agent, a council, a
  planning pass, or a review. Most of this page covers this direction.
- **As an ACP client** (the `acp` engine): the orchestrator drives an agent that
  serves ACP, such as `kimi acp` or `dsh --profile acp`, as one of its own sessions.
  See [The `acp` engine](#the-acp-engine-driving-other-acp-agents) below.

```bash
clawo acp          # or the dedicated binary:
clawo-acp
# without a global install:
npx -y -p @enderfga/claw-orchestrator clawo-acp
```

Requires Node ≥ 22 and at least one engine CLI (`claude`, `codex`, `agy`,
`grok`, `cursor-agent`) installed and logged in.

Both read the protocol from stdin and write it to stdout. **Stdout carries nothing
but protocol frames** — all logging goes to stderr. The agent exits when the client
closes its stdin, stopping the engine processes it started.

## Protocol version

Built against **stable ACP v1** (`@agentclientprotocol/sdk`, pinned `1.3.0`).
ACP v2 exists but is a published draft whose README warns the wire protocol "may
change incompatibly in any SDK release", so it is deliberately not used.

Implemented: `initialize`, `authenticate`, `session/new`, `session/resume`,
`session/list`, `session/prompt`, `session/set_mode`, `session/set_config_option`,
`session/cancel`.

`session/new` requires an absolute `cwd`.

## MCP servers

The MCP servers a client gives in `session/new` and `session/resume` become the
session's `mcpServers` ([sessions.md](./sessions.md#mcp-servers)): a stdio server
(`command`, `args`, `env`) and, as `initialize` declares
`mcpCapabilities: { http: true, sse: true }`, an HTTP or SSE one (`url`,
`headers`). The engine session gets them every time it starts: after a model or
permission change, an idle restart or a cancel. A `session/resume` that names
other servers than the live session runs with starts it again with them; one that
names none keeps them. Two servers of one name and MCP over ACP (`type: "acp"`)
are refused with `invalid params`. A server the engine cannot take fails
`session/new` with the engine's reason: agy, grok and the legacy gemini engine take
none, and Codex and OpenCode no SSE server. A server name is letters, digits, `_`
and `-`, starting with a letter or `_`, as for any session.

## Configuration

| Env var                       | Default             | Meaning                                                                                         |
| ----------------------------- | ------------------- | ----------------------------------------------------------------------------------------------- |
| `CLAWO_ACP_MODEL`             | `claude-sonnet-5-6` | Model (and therefore engine) for a new session                                                  |
| `CLAWO_ACP_PERMISSION`        | `acceptEdits`       | `plan` \| `acceptEdits` \| `bypassPermissions`; an unrecognised value is ignored with a warning |
| `OPENCLAW_SERVE_MAX_SESSIONS` | `32`                | Maximum number of engine sessions running at once                                               |
| `OPENCLAW_SERVE_TTL_MINUTES`  | `60`                | Idle minutes before an engine session is stopped                                                |
| `OPENCLAW_LOG_LEVEL`          | `info`              | Set `warn` to quieten the stderr channel                                                        |

## Prompt content

Only `text` and `resource_link` blocks are read from a prompt. `text` blocks are
concatenated; a `resource_link` becomes a textual `[resource_link name=… uri=…]`
reference that the engine may open with its own tools; other blocks are dropped
(`initialize` advertises no image, audio or embedded-context support). A prompt
that yields no text this way is refused with `invalid params`.

## Session modes

`session/new` returns the mode list and ACP defines `session/set_mode`, but **whether
a client surfaces a mode picker is up to the client** — the VS Code ACP extension
(0.2.0, measured) renders config options and not modes. So every mode also has a
slash command, advertised through `available_commands_update` when the session opens:

| Command                                                | Effect                                                                                                                        |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `/single` · `/council` · `/ultraplan` · `/ultrareview` | Switch mode. Text after the command runs in that mode straight away — `/council fix the failing test` is one step, not three. |

That is the only way to reach a mode in a client that does not draw the picker.

| Mode          | What a turn does                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `single`      | One engine answers. Text streams as `agent_message_chunk` as the engine writes it; each tool call becomes a `tool_call` when it starts, closed by a `tool_call_update` (`completed` or `failed`) when the engine reports its end with the call's id (an orchestrated session's executor calls are titled `executor: <tool>`). The turn ends with a `usage_update` (context used and size, session cost) when the model's context window is known. |
| `council`     | Several engines debate in isolated git worktrees. Each agent becomes a `tool_call` the client can collapse, each round emits a `plan`, and the synthesis arrives as text.                                                                                                                                                                                                                                                                         |
| `ultraplan`   | Long-horizon planning pass. Result arrives as a `plan` update and as text.                                                                                                                                                                                                                                                                                                                                                                        |
| `ultrareview` | Parallel reviewers sweep the working tree; findings arrive the same way.                                                                                                                                                                                                                                                                                                                                                                          |

A `council`, `ultraplan` or `ultrareview` turn gives up after 30 minutes; a council
is aborted at that point.

A single-agent turn that fails part-way (the engine process exits, a spend cap is reached) delivers the text it
had, then ends the prompt with an `internal error` naming the reason.

### Council

Council defaults here are deliberately far below the library's own — that config is
tuned for a long unattended run (three agents, fifteen rounds, one session per agent
_per round_), which is the wrong shape behind an editor turn. The ACP path uses **two
agents on distinct engines (Claude and Codex) and three rounds**.

It still is not fast: a measured two-round run on a one-line bug took **~9 minutes**.
Treat council as a deliberate action, not a default.

Agent deltas are buffered per agent and delivered on that agent's `tool_call_update`
rather than streamed into the text channel. Several agents speak at once, and a
consumer that only reads text — `dsh`'s ACP subagent reads nothing else — would
otherwise receive them interleaved into one unreadable blob. An agent that fails a
round has its `tool_call_update` marked `failed` with the error; the council carries
on with the others.

Council works in git at the session `cwd`: a directory that is not a repository, or
has no commits yet, is initialised and given an initial commit of what it holds,
and each agent gets its own worktree under `.worktrees/` and a `council/<agent>`
branch. A run that fails before any agent answers — a too-short task, a `cwd`
inside the orchestrator's own install directory, a worktree that cannot be
created — ends the prompt with an `invalid params` error naming the reason. A run
that fails later reports the reason as text and ends with stop reason `refusal`.

**Consensus parks the run rather than finishing it.** The turn ends at the gate, and
the decision becomes a slash command, advertised through `available_commands_update`.
Neither command merges anything: the agents merge their own work into the main branch
during the rounds.

| Command                        | Effect                                                                                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/council_accept`              | Accept the work the agents have merged on the main branch, and clean up: the agents' worktrees, `council/<agent>` branches and review files, and `plan.md`, are removed. |
| `/council_reject [<feedback>]` | Reject the work: `plan.md` is rewritten with the feedback and committed. Worktrees and branches are kept so the council can retry. Feedback is optional.                 |

Any other prompt while a council is parked is answered with a reminder of these two
commands and runs nothing, so a second run cannot start over the same worktrees.
Either command with no council parked is refused with `invalid params`.

### Ultraplan and ultrareview

Neither emits events — they are started and then polled — so progress is reported as
`agent_thought_chunk` updates: each poll that finds new posts on the run's forum sends their
titles, one `<author>: <title>` line each (the planner's questions, each reviewer's findings; a
`user` or `orchestrator` author the forum does not vouch for is marked `(unverified)`),
and a poll that finds none sends a `.` heartbeat. A run without a forum sends only the heartbeat.
The agent does not stop either run on a cancel: cancelling one abandons the poll, and the run
carries on.

## Cross-engine model selector

`session/new` also returns a `category: "model"` config option whose values are
**grouped by engine**, built from the shared registry in `src/models.ts`. One
dropdown holds five engine groups at once: Claude Code, Codex, Antigravity,
Grok Build and Cursor. Changing it restarts the underlying session; the ACP session id is
unaffected. A model on the same engine continues the conversation; a model on
another engine starts a new one, since one engine cannot read another's.

Other engines are absent for different reasons:

- **`gemini`** — a legacy engine (the Gemini CLI is sunset and superseded by
  Antigravity). Its models are filtered out of the list; a model name that routes
  to it, set through `CLAWO_ACP_MODEL`, still works.
- **`opencode`** — its models are open-ended `provider/model` strings with nothing
  in the registry to enumerate, and no model name routes to it (a `provider/model`
  string resolves to the Claude Code engine), so the ACP agent does not start
  opencode sessions.
- **`acp`**, **`a2a`** — the agent picks its own model.

## Generated images

When the engine generates an image in a turn (Codex does, when asked for one), the agent names the
file's path in a text chunk and then sends the image itself as an `image` content block, so a client
that renders images shows it and one that does not still gets the path. Files over 8 MB, and files
that are not PNG, JPEG, WebP or GIF, are named only.

## Resuming sessions

Sessions outlive the agent process. `initialize` advertises
`sessionCapabilities.resume` and `sessionCapabilities.list`:

- **`session/list`** returns the sessions this agent created, newest first, with
  `sessionId`, `cwd` and `updatedAt`; pass `cwd` to see one project's.
- **`session/resume`** reattaches a session by id after the editor or the agent
  restarts, on the engine and model it was using, and the next prompt continues
  its conversation. The `cwd` must be the one the session was created in — the
  engines keep conversations per directory. A session resumed into a new agent
  process starts from the default permission setting and mode again
  (`CLAWO_ACP_PERMISSION`, `single`).

`session/load` is not offered (`loadSession: false`): it requires replaying the
earlier conversation to the client, and no engine returns its history in a form
that can be replayed. A resumed session therefore opens with an empty view in the
client while the engine still remembers it. Sessions are kept for 7 days after
their last use.

Within a running agent, the session layer stops an engine session that has sat
idle for `OPENCLAW_SERVE_TTL_MINUTES` (default 60) and keeps its resume handle. The
next prompt or `session/resume` on that ACP session starts it again on the same
engine, model and permission, and the conversation continues.

## Permission

ACP can ask the user mid-turn through `session/request_permission`. This agent does
**not** use it, because nothing in the session layer can surface such a request:
permission is resolved once into engine CLI flags at session start, and
`permissionPromptTool` routes to an MCP tool the caller hosts rather than back
through the manager. Offering a prompt that cannot be honoured would be worse than
saying so, so the choice is a session config option instead — which also suits
`dsh-subagent-acp`, whose default is to auto-reject permission requests. The option
accepts `plan`, `acceptEdits` and `bypassPermissions`; any other value is refused
with `invalid params` and the session is left as it was. Changing it restarts the
underlying session on the same engine, which continues the conversation.

`plan` is read-only on every engine the agent starts. Claude Code, Antigravity,
Grok and Cursor run it as their plan mode; on Codex and the legacy `gemini` engine,
which take no permission mode, the session also gets `sandboxMode: 'read-only'`. The
same holds for each council seat: under `plan` the Codex seat runs in Codex's
read-only sandbox.

## Cancellation

What `session/cancel` does depends on the mode:

- **`single`** — the in-flight prompt settles as `cancelled` immediately. The
  underlying session is torn down and recreated, and the recreated session
  resumes the engine's conversation from the saved resume handle. The handle
  exists only once the engine has reported it, so a cancel in the very first turn
  of a session can leave the next prompt on a fresh conversation.
- **`council`** — the council run is aborted, which removes its worktrees, and
  the prompt settles as `cancelled`.
- **`ultraplan`** / **`ultrareview`** — the poll, which checks every 3 seconds,
  stops at its next check and the prompt settles as `cancelled`; the run carries
  on.

A cancel with **nothing in flight does nothing**.

In `single` mode the adapter cancels by stopping the underlying session (`stopSession()`)
and starting it again, not with `session_interrupt`: the engine process is destroyed
rather than the turn stopped in place. So the ACP turn returns promptly while the engine
subprocess may take a moment longer to die, and any partial work in that turn is lost.

## Use from `dsh`

`@deepseek-ai/dsh-subagent-acp` takes an arbitrary `command`, so no plugin code is
needed:

```yaml
- id: subagent-acp
  name: '@deepseek-ai/dsh-subagent-acp'
  config:
    providerName: clawo
    command: npx
    args: ['-y', '-p', '@enderfga/claw-orchestrator', 'clawo-acp']
    permission: reject
```

With a global install, `command: clawo-acp` and `args: []` does the same.

That provider collects **only `agent_message_chunk` text** into its result — it
ignores tool calls and other updates — and runs a fresh subprocess per run with no
parent context. The adapter therefore keeps the text stream self-sufficient: an
engine that never streams still gets its whole answer emitted as one final chunk.

## The `acp` engine: driving other ACP agents

In the other direction, `engine: 'acp'` starts an ACP agent as a session and drives
it as a client. One wrapper covers every such agent, with no per-agent parsing:

```bash
clawo engines                                              # lists the bundled presets
clawo session-start kimi -e acp --acp-agent kimi-code -d ./project
clawo session-send kimi "Fix the failing test in tests/test_io.py"
```

- `acpAgent` names the agent: a bundled preset id (`kimi-code`, `qwen-code`, `qoder`, `codebuddy`, `traecli`, `minimax-code`, `dsh`,
  `grok`, `cursor`, `agy-acp`), or, from a
  local caller only, an inline config (`name`, `command`, and optionally
  `commandEnv`, `args`, `env`, `contextWindow`, `pricing`).
- One agent process per session; each send is one `session/prompt` on one ACP
  session. The client advertises no `fs` or `terminal` capability, so the agent
  reads, writes and runs commands with its own tools.
- `session/request_permission` is answered at once from the session's permission
  mode and the tool call's kind, as Claude Code's modes allow: `bypassPermissions`
  and `auto` allow every call; `acceptEdits` allows reads and file edits (kinds
  `read`, `search`, `think`, `edit`, `delete`, `move`) and rejects a command, a
  fetch or anything else (`execute`, `fetch`, `switch_mode`, `other`, or no kind);
  `dontAsk` allows reads only; any other mode (such as `plan`) rejects.
- A resumed session reattaches the agent's own session id with `session/resume`, or
  `session/load` when that is all the agent offers.

The full reference — turn outcomes, cost, each preset's environment — is in
[multi-engine.md](./multi-engine.md#acp-agents-engine-acp).

## Development notes

Unit tests cover the translation helpers, the config-option shapes, and session
and council behaviour over an in-process client connection
(`src/__tests__/acp-server.test.ts`, `src/__tests__/acp-session-resume.test.ts`).
They cannot catch a corrupted frame stream, so also drive the real binary:

```bash
npm run build
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}' \
  | node dist/bin/acp-server.js
```

Then run a full session and assert **every stdout line parses as JSON**. A single
stray `console.log` anywhere in the process corrupts the frame stream, and the
client fails in a way that looks like a protocol bug. Two things prevent it, and
both are required: suppress the embedded HTTP server (whose `start()` prints),
and hand `SessionManager` an explicit stderr logger — its default
`createConsoleLogger` writes `info`/`debug` to stdout.
