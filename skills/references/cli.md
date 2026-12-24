# CLI Reference

The CLI is an HTTP client that talks to the Claw Orchestrator embedded server. Under OpenClaw, the plugin starts the server on its first tool call (unless `CLAWO_NO_EMBEDDED_SERVER=1`). In standalone mode, run `clawo serve` first. `clawo acp`, `engines`, `config`, `msg`, `peer`, `forum`, `hooks` and `tty` do not go through it: they need no server and do not read `CLAWO_API_URL`. They act on this machine's files, `clawo msg` run by a session's engine through that session's own endpoint.

## Connecting to the server

- **Address**: commands reach the server at `CLAWO_API_URL` (default `http://127.0.0.1:18796`).
- **Token**: every request carries the server's token, when the CLI finds one, as `Authorization: Bearer <token>`. The CLI reads it from `CLAWO_AUTH_TOKEN`, then `OPENCLAW_SERVER_TOKEN`, then `~/.openclaw/server-token`, which the server writes when it starts. See [Getting Started](./getting-started.md) for how the server chooses the token.
- **Reads over GET**: the read routes also answer `GET`, with their fields in the query string: `GET /session/status?name=<session>`, likewise `/session/cost` and `/session/team-list`, `/session/grep?name=<session>&pattern=<regex>&limit=<n>`, and `/runs` and `/runs/outcomes` ([observability.md](./observability.md)). Every other route answers only `POST`. In a `POST` a body field wins over the query string's.
- **Errors**: when the server reports an error or cannot be reached, a command prints `Failed: <error>` to stderr and exits 1. With `--json`, `session-send` and `session-status` print the JSON result instead and still exit 1. A `session-send` whose turn failed exits 1 too. `--wait` keeps asking for up to a minute when the server cannot be reached while a run goes on; after that it exits 1, with `--json` printing `{ "ok": false, "runId", "error" }`. A server that restarted leaves its runs suspended: `--wait` then exits 1 and names `clawo workflow resume <runId>`, which continues the run, with `--json` printing the run as it is.
- **Quotes**: a task, message or other text of several words is one argument and goes in quotes; with words left over, a command starts nothing and exits 1.
- **Numbers**: a flag that takes a number (`--max-budget`, `--budget`, `--timeout`, `--n`, …) refuses anything else, `'$5'` and an empty value included, before anything starts. A budget of 0 is no spend cap, and the command says so on stderr.

## Server

```bash
clawo serve [-p, --port <port>] [-H, --host <host>] [--ultraapp-runtime host|docker]
```

Start the standalone embedded server (default port 18796, bound to `127.0.0.1`, or `OPENCLAW_SERVER_HOST` when set; pass `-H 0.0.0.0` for remote access, which exposes command execution as the server's user to anyone with the token — see [Security model](./getting-started.md#security-model)). `--ultraapp-runtime` selects how ultraapp builds run: `host` (default, spawns Node directly) or `docker`. The server also starts the ultraapp reverse-proxy router on port 19000 (or the next free port); if the router cannot start, ultraapp deploys are skipped and the server runs without it. If the server's port is already in use, `clawo serve` prints an error and exits 1. On a port other than 18796 it prints the `CLAWO_API_URL` the other commands need.

Under `clawo serve` the session manager allows 32 concurrent sessions and unloads a session after 60 idle minutes (the plugin defaults are 5 and 120). Override with `OPENCLAW_SERVE_MAX_SESSIONS` and `OPENCLAW_SERVE_TTL_MINUTES`.

### Rate Limiting

The embedded server limits each IP address to 300 requests per minute (sliding window; override with `OPENCLAW_RATE_LIMIT`). Requests over the limit receive HTTP 429 (Too Many Requests).

### OpenAI-Compatible API

The server exposes an OpenAI-compatible chat completions endpoint, enabling any webchat frontend to use it as a backend. The full rules — session keying, `X-Session-Reset`, tool calls and environment variables — are in [openai-compat.md](./openai-compat.md).

**Endpoints:**

| Endpoint               | Method | Description                                                                                            |
| ---------------------- | ------ | ------------------------------------------------------------------------------------------------------ |
| `/v1/chat/completions` | POST   | Chat completions (streaming + non-streaming)                                                           |
| `/v1/models`           | GET    | List available models                                                                                  |
| `/v1/sessions`         | GET    | List the live OpenAI-compatible sessions, each with turns, tokens, cached tokens, context use and cost |

**Request format** (same as OpenAI):

```json
{
  "model": "sonnet",
  "messages": [{ "role": "user", "content": "Hello!" }],
  "stream": true
}
```

**Session routing:** Each conversation maps to a persistent session for prompt cache reuse. Session key resolved from (in priority order):

1. `X-Session-Id` header
2. `user` field in the request body
3. A hash of the model, system prompt and tool definitions (`sys-<hash>`)
4. `default`, when all of those are empty

An `X-Session-Reset: 1` (or `true`) header answers the request from a fresh session: with an `X-Session-Id` or `user`, the session under that key is stopped first; under a hashed key, which callers share, it is stopped once its running turn ends, and the new conversation runs beside it in a session of its own. The fresh session is stopped once the reply is sent.

**Model routing:** The `model` field picks the engine. A model id or alias in the model registry routes to the engine it is registered under (`opus` → Claude, `gemini-3.8-flash` / `agy-pro` → Antigravity), and an `agy/` prefix always selects Antigravity (`agy`). Other names route by prefix:

- `gpt*`, `o3*`, `o4*`, `codex*` → Codex engine
- `grok*` → Grok engine
- any other name containing `gemini` → the legacy `gemini` engine (Gemini CLI is sunset; prefer `agy/<model>` or a registered Antigravity model)
- `composer*`, `cursor*`, `auto` → the `cursor` engine (Cursor Agent)
- anything else → Claude engine

**CORS:** `localhost` origins are allowed on every path. With auth on, `/v1/` paths also allow any origin, and `OPENCLAW_CORS_ORIGINS=*` allows all origins on all paths; with auth disabled only loopback origins are allowed, and only loopback `Host` names are served (see [Security model](./getting-started.md#security-model)).

**Auto-compact:** When a session's context utilization exceeds 80%, the endpoint automatically compacts the session before sending the next message.

## ACP agent

```bash
clawo acp
```

Run as an Agent Client Protocol agent over stdio (same as the `clawo-acp` binary). See [acp.md](./acp.md).

## Session Management

### session-start

```bash
clawo session-start [name] [--claude | --codex | --codex-app | --agy | --grok | --cursor | --opencode | --acp <preset> | --a2a <preset|url> | --custom <preset> | -e <engine>] [options]
```

`name` defaults to `session-<timestamp>`. The session runs in `-d <dir>`, or in the
directory the command is run in (the server's own when no session may work there, `/` for example); one resumed by
name without `-d` keeps its own. Starting a name that is already live
returns that session unchanged, and the command says that the options given were not applied; a name in the resume registry resumes its conversation (see [sessions.md](./sessions.md#session-persistence)).

**One set of flags for every engine.** The engine is picked with a shorthand or `-e`; with neither, the
configured default engine runs (Claude Code out of the box — see [`clawo config`](#clawo-config)). Every
`session_start` parameter is a flag, named after it in kebab-case (`strictMcpConfig` → `--strict-mcp-config`,
`sandboxMode` → `--sandbox-mode`), and each engine's wrapper maps it to that engine's own flag;
[tools.md](./tools.md#session_start) says what each does and on which engines, and
`clawo session-start --help` lists them all. The flags are built from the tool's schema, so the CLI and the
MCP tool take the same options. Two different engine picks are an error, and so is an engine clawo does not know; `-e`
takes the engine alone here, and the model goes in `-m`.

| Form           | Example                                                                           |
| -------------- | --------------------------------------------------------------------------------- |
| Switch         | `--strict-mcp-config`, `--trust-project`, `--skip-persistence`                    |
| Value          | `-m opus`, `--effort high`, `--sandbox read-only`                                 |
| Number         | `--max-turns 12`, `--max-budget 2.5`, `--auto-compact-window 200000`              |
| Comma list     | `--add-dir /a,/b`, `--allowed-tools Read,Grep`, `--setting-sources project,local` |
| Repeatable     | `--launcher bwrap --launcher --bind`, `--codex-config model_verbosity=low`        |
| JSON           | `--agents '{"r":{…}}'`, `--codex-features '{"enable":["goals"]}'`                 |
| JSON from file | `--mcp-servers @servers.json`, or `--mcp-servers -` to read stdin                 |
| Optional value | `-w` or `-w my-tree` (worktree)                                                   |

A JSON flag takes `@<file>` or `-` (stdin) in place of the JSON, which keeps a credential in it, such as
the `env` or `headers` of `--mcp-servers`, out of the command's arguments.

`--turn-command /boost` runs every message of the session through that engine command
([sessions.md](./sessions.md#turn-command)).

`--executor codex` (or `codex:gpt-5.5`, `acp:<preset>`, `a2a:<preset|url>`, or a JSON object) orchestrates the session: its own model
plans and talks with you, and a session of its own on that engine, `<name>-executor`, does the work
([sessions.md](./sessions.md#orchestrated-sessions)). On `--agy`, `--orchestrator-roles planner=<model>
--orchestrator-roles executor=<model>` picks the two models of agy's own Orchestrator.

`--delegation` lets the session's agent hand work to other agents itself — a task on another engine, through an
engine command, or as a mode — by the channels its engine has: clawo's delegation tools, `clawo delegate` from its
shell, or reply blocks; `--delegation '{"engines":["codex","agy"],"maxChildren":2,"modes":["review"]}'` limits
where, how many and which modes ([sessions.md](./sessions.md#delegation)).

`--mode boost` (or `boost@agy`, or JSON with its options) runs every message of the session as a mode, and
`--await-background` makes each send wait for the background work its turn leaves running — a Claude workflow, a
grok research run — and return its report ([sessions.md](./sessions.md#modes),
[Background work](./sessions.md#background-work)). `mode` is never taken from the defaults file;
`awaitBackground` can be set there like any other field.

`--turn-note false` sends the session's messages without the note of the turn's limits each one otherwise ends
with — the clock, when the turn's time limit ends, the spend left under a cap
([sessions.md](./sessions.md#turn-limits-note)); `clawo config set defaults.turnNote false` turns it off for every
session. The flag takes `true` or `false` and refuses any other word after it; a bare `--turn-note` is `true`.

`--fallback-engines codex,agy` lists the engines the session goes on on, in order, when a turn hits a usage
limit: the session moves there under the same name, with the conversation carried, and the message is sent
again ([sessions.md](./sessions.md#going-on-on-another-engine-at-a-usage-limit)).

`--workspace-lock off` lets the session write alongside the other writing sessions in its workspace instead of
taking turns with them, and `--workspace-lock-timeout-ms <n>` sets how long a writing turn waits for its turn
([sessions.md](./sessions.md#workspace-turns)).

`-d/--cwd`, `-m/--model` and `-w/--worktree` keep their short forms; `--max-budget` (`maxBudgetUsd`),
`--skip-persistence` (`noSessionPersistence`) and `--sandbox` (`sandboxMode`) keep their earlier names. An ACP
agent or custom engine is named by its bundled preset (`--acp kimi-code`, `--custom zcode`, or
`-e acp --acp-agent kimi-code`); inline configs are not accepted over HTTP. A remote A2A agent is named by its
URL or a preset (`--a2a https://agent.example.com`, or `-e a2a --a2a-agent <preset|url>`); its token comes from
`CLAWO_A2A_TOKEN_<HOST>[_<PORT>]` in the server's environment ([a2a.md](./a2a.md#the-a2a-engine)). The reply
names the engine the session runs on.

### session-send

```bash
clawo session-send <name> <message> [options]
clawo session-send <name> --message-file <file> [options]
```

| Flag                          | Description                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--message-file <file>`       | Read the message from a file (long text, or text starting with `-`)                                                                                                                                                                                                                                                                                                                             |
| `--effort <level>`            | Override effort for this message                                                                                                                                                                                                                                                                                                                                                                |
| `--plan`                      | Ask for a plan only, for this turn: the engine's plan mode on Claude Code, `codex-app`, Antigravity, Grok, Cursor, OpenCode and an ACP agent that offers one; `plan` in clawo's session extension to an A2A agent that declares it; a plan-only instruction in front of the message everywhere else (Codex, custom engines, an ACP agent with no plan mode, an A2A agent without the extension) |
| `--image <path>`              | Attach an image (PNG, JPEG, GIF, WebP), repeatable; Claude Code, Codex, `codex-app`, Grok, OpenCode, Cursor, an A2A agent whose card takes their type and an ACP agent that declares image prompts (agy through `--acp agy-acp`) take images, other engines refuse the message                                                                                                                                                                                          |
| `-m, --model <model>`         | The model for this message only; an engine that cannot take a model per send refuses the message (use `session_switch_model` there)                                                                                                                                                                                                                                                             |
| `-s, --stream`                | Print the reply as it is written: the text on stdout as it arrives, each tool call and the executor's text on stderr; with `--json`, one JSON line per event. See below                                                                                                                                                                                                                         |
| `-t, --timeout <ms>`          | Turn timeout. When none is given the server's default applies: 1800000, or a command's own default when the turn runs a command that starts long work (agy `/boost` 60 minutes, …), or a mode's                                                                                                                                                                                                 |
| `--mode <verb[@route]\|json>` | Run the message as a mode: `boost`, `teamwork`, `swarm`, `workflow`, `best-of-n`, `deep-research`, `review`, `goal`; `verb@route` picks the route (`boost@agy`, `review@clawo`), or JSON with its options. stderr names the route, the agents and the cost                                                                                                                                      |
| `--command <command>`         | An engine command for this message only, e.g. `/boost` or `/teamwork`; checked against the session's command list first                                                                                                                                                                                                                                                                         |
| `--await-background`          | Return once the background work the message's turn leaves running has reported back, with its report                                                                                                                                                                                                                                                                                            |
| `--json`                      | Print the whole result as one line, including `ok`, `output`, `sessionId`, `error`, and `permissionDenials` / `images` when the turn had any                                                                                                                                                                                                                                                    |

On Codex and a persistent custom engine `--plan` does not change the permission mode. For a session that cannot write, start it with `--sandbox read-only`.

On an orchestrated session (`--executor`), the answer is the planner's, and a line on stderr says what the executor
did: `[web-executor: 2 tasks in 1 round]`. `--json` has the tasks themselves, under `orchestration`.

A turn that failed (the result has `ok: false` and `error`) prints what it had written, then `Failed: <error>` on
stderr, and exits 1.

With `--stream`, the CLI asks the server for the turn's events as they happen (`POST /session/send` as
Server-Sent Events, [sessions.md](./sessions.md#streaming-a-turn)) and prints them:

- The session's text goes to stdout as it arrives. An engine that sends no text before the turn ends has its
  reply printed then.
- Each tool call goes to stderr as one line when it starts, `[Bash npm test]`, and again when it fails,
  `[Bash failed]`.
- An orchestrated session's executor goes to stderr too: its tool calls as `[executor: Edit src/a.ts]`, its text
  with `executor: ` at the start of each line. stdout carries every planner turn, `<executor-task>` blocks
  included; the answer alone is the result's `output`.
- On a terminal shared by stdout and stderr, a stderr line starts on a line of its own.
- The turn ends as without `--stream`: the orchestration line on stderr, exit 1 when it failed.

`--stream --json` prints each event as one line, `{"event":"text","data":{"text":"…"}}`, and ends with the
`result` line, whose `data` is what `--json` prints without `--stream` (or an `error` line). A stream that ends
before its result — the connection dropped — exits 1 with a message; the turn goes on in the session. A send the
server refuses before the stream opens (a bad token, the rate limit), and a server without the streamed form, answer
with one JSON body: it is printed as without `--stream`, or with `--json` as one `error` line (a refusal) or
`result` line. An unknown session, or a send the session refuses, arrives in the stream as its `error` event.

On a session with `--fallback-engines`, a turn that moved to another engine on a usage limit says so on stderr:
`[usage limit on grok: answered by codex — You’ve reached your free Grok Build usage limit …]`. `--json` has the
moves under `failovers`.

Images and videos the engine generated in the turn are named on stderr after the reply, one line each:
`[generated image: <path>]`, `[generated video: <path>]` (`--json` carries them as `images` and `videos`).

### session-stop

```bash
clawo session-stop <name>
```

Stops the session and removes it from the resume registry, so a later `session-start` with the same name begins a new conversation.

### session-list

```bash
clawo session-list
```

Lists the server's live sessions as `name — model (cwd)`. Sessions held only in the resume registry are not listed.

### session-status

```bash
clawo session-status <name> [--json]
```

Prints turns, tool calls, cost, tokens and uptime. `--json` prints the whole status as one line: `name`, `cwd`, `model`, `created`, `claudeSessionId` (the engine's resume id), `costUsd` (and `budgetUsd` / `budgetExhausted` when a spend cap is set), `stats` with turns, `turnsSucceeded`, tool calls, tokens, `contextPercent`, uptime and the engine's own conversation id, and, when there are any, `contextBreakdown` and `engineTurns` (the turns the engine started itself — see [sessions.md](./sessions.md#turns-the-engine-starts-itself)).

### session-grep

```bash
clawo session-grep <name> <pattern> [-n, --limit <n>]
```

Case-insensitive regular-expression search over the session's recent event history (`--limit` default 50). Prints the time and event type of each match.

### session-interrupt

```bash
clawo session-interrupt <name>
```

Stops the turn the session is running, by its engine's own means: the Claude CLI's interrupt control
request, Codex app-server's `turn/interrupt`, `session/cancel` on an ACP agent, `CancelTask` on an A2A agent's task, or, on a one-shot
engine (`codex`, `agy`, `grok`, `cursor`, `opencode`), the turn's process. The session stays, and its
next send continues the same conversation. A turn nobody waits on counts too — a goal's, or an inbox
delivery. Prints `No turn was running.` when there was none, or only one an
ACP agent started itself; custom-engine sessions cannot be interrupted this way. Over HTTP:
`POST /session/interrupt {"name": "<session>"}` returns `{ ok, interrupted }`.

### session-compact

```bash
clawo session-compact <name> [--summary <text>]
```

Compacts the conversation after any message in flight, and prints the token counts before and after where the engine reports them. On an engine with no compaction of its own (`cursor`, OpenCode 1, `acp`) clawo compacts: a turn writes a summary of the conversation, and the next send starts a new conversation from it. `--summary` is added to that turn as instructions, and on Claude Code and a persistent custom engine sent with their `/compact`; the other engines compact with their own prompt. A one-shot custom engine keeps no conversation, so there is nothing to compact and the command succeeds with a note saying so; an `a2a` session, whose agent manages its own context, fails with `compaction is not supported on a2a` — see [sessions.md](./sessions.md#context-management).

### session-command

```bash
clawo session-command <name>                          # list the engine's commands
clawo session-command <name> <command> [args...]      # run one
                      [-t, --timeout <ms>] [--json]
```

Lists the session's engine commands — slash commands, skills, custom commands and engine RPCs — with their
source and whether each starts a turn, or runs one and prints its reply (`/` optional:
`clawo session-command s review HEAD~1`). A command that starts a turn waits for the message in flight; one
that needs a person is refused; an engine whose sessions take no commands fails with
`running engine commands is not supported on <engine>`. Tool: `session_command`.

### quota

```bash
clawo quota [engine] [--session <name>] [--json]
```

How much of an engine account's usage quota is left: each window with its used or remaining percentage and
reset time, and where it was read. No engine: every engine clawo has a quota reader for, with the ones that
could not be read listed as unavailable and why. `--session`: the account that session runs under. Tool:
`engine_quota`.

### capabilities

```bash
clawo capabilities [engine] [--session <name>] [--json]
```

What each engine can do and how: engine commands (text or RPC), quota, side questions, rewinds, compaction,
structured output and a plan per send — each the engine's own (`native`) or clawo's (`fallback`) — a model per
send, live model and effort switches, images, a native goal, mid-turn steering, resume and fork, how read-only is
enforced, and the context breakdown, with the engine CLI's version. No engine: every engine but the legacy
`gemini`, a custom engine in its one-shot and persistent modes. `--session`: what that live session can do. Read
from the engine wrappers themselves. Tool: `engine_capabilities`.

The `generates` row says what the engine generates itself and returns as files: `images`, `videos`, or `none`.
The `modes` row says where each mode runs with route `auto`: `boost native`, `boost → agy` (a child on an engine that
has it), `review clawo`, with `(not verified)` on a native entry not measured live. The `delegates by` row lists the
delegation channels of a session on the engine: `mcp`, `shell`, `blocks`.

### session-aside

```bash
clawo session-aside <name> "<question>" [-t, --timeout <ms>]
```

Asks a side question, answered from the session's context without adding to its conversation. On an engine with
no side questions of its own, a throwaway read-only session of the same engine and model answers it from the
conversation record. Tool: `session_aside`.

### session-rewind

```bash
clawo session-rewind <name> (--turns <n> | --message-id <id>) [--files]
```

Drops the last `n` turns of the conversation, or goes back to a message; `--files` restores the files those
turns changed too, where the engine can. On `codex-app`: by turns only, the conversation only. Tool:
`session_rewind`.

## Run Ledger

```bash
clawo runs [-s, --since <window>] [-n, --limit <n>] [--session <name>] [--engine <engine>] [--parent <id>] [--verified | --refuted] [--limited <kind>] [--json]
clawo runs --by <run|model|engine|workflow> [-s, --since <window>] [--workflow <name>] [--json]
```

Show the durable per-turn record kept at `~/.claw-orchestrator/runs/`. Unlike
`session-status`, this survives restarts and covers sessions this process never
owned. `--since` takes `30m` / `24h` / `7d` / `2w` or an ISO timestamp (default
`24h`); `--limit` caps the rows (default 50); `--parent` filters to one council /
fanout / autoloop / workflow run; `--verified` / `--refuted` keep only turns whose
acceptance contract passed / failed; `--limited` keeps only turns a limit stopped: `usage` or `rate` (the engine
refused it and the session moved to its next engine) or `budget` (stopped at a `maxBudgetUsd` while it ran). The
STATUS column says so. Costs marked with a trailing `~` came from
estimated token counts. The `VERIFIED` column reads `yes`, `NO`, or `—` ("no
contract was declared, so nothing checked it"). `--json` prints `{ rows, summary }`.

`--by` reads the per-run rows instead — one per workflow run, written as it ends, with its
verdict, cost and spend by engine and model. `--by run` lists them; `--by model`, `engine`
or `workflow` groups them, with the verified rate over checked runs, total cost, cost per
verified run and median duration. `--since` defaults to `30d` there. See
[observability.md](observability.md#one-row-per-workflow-run).

## Agents, Skills and Rules

```bash
clawo agents-list [-d, --cwd <dir>]            # <dir>/.claude; without -d, ~/.claude
clawo agents-create <name> [-d, --cwd <dir>] [--description <desc>] [--prompt <prompt>]

clawo skills-list [-d, --cwd <dir>]
clawo skills-create <name> [-d, --cwd <dir>] [--description <desc>] [--prompt <prompt>] [--trigger <t>]

clawo rules-list [-d, --cwd <dir>]
clawo rules-create <name> [-d, --cwd <dir>] [--description <desc>] [--content <text>] [--paths <glob>] [--condition <expr>]
```

These manage Claude Code's `.claude/agents/`, `.claude/skills/` and `.claude/rules/` directories. With `-d`, the create commands write under `<dir>/.claude/`; without it, under the user-level `~/.claude/`; a name that exists there already is refused and its file left as it is. The list commands show the entries under `<dir>/.claude/` first, then the user-level entries whose name the project does not define. A rule's `--paths` and `--condition` become its `paths:` and `if:` frontmatter.

## Agent Teams

```bash
clawo session-team-list <name>
clawo session-team-send <name> <teammate> <message>
```

`session-team-list` lists the server's other live sessions as virtual teammates, with each one's engine, state and turn count, then everyone else on the standing forum. `session-team-send` sends one of them a message on the standing forum. See [inbox.md](./inbox.md).

## `clawo msg`

Messages between agents on the standing forum, run by an agent: a clawo session's engine (its
member variables name it), or an interactive Claude Code, Codex, Antigravity or Grok agent in a tmux pane
(known by its pane; it joins the first time). What waits for a terminal agent is shown at the top of
each of its `clawo msg` commands.

```bash
clawo msg who [--json]                            # who is on the forum, idle or busy, what waits for each
clawo msg send <name...> <text|->                 # --summary, --re pNNNNN (repeatable); - reads the text from stdin
clawo msg send --as <script> <name...> <text|->   # from a script no agent runs (a monitor, a cron job)
clawo msg reply <id> <text|->
clawo msg inbox [--all] [--json]
clawo msg read <id> [--json]
clawo msg deliver [--idle <seconds>]              # deliver to terminal agents until idle (started by clawo msg itself)
```

A recipient `<peer>.<member>` is a member of a linked peer ([`clawo peer`](#clawo-peer)). `send` reports it
`handed to` once the peer took the message, `waits for` while the peer cannot be reached, and
`not delivered to <peer>.<member>: <reason>` when the peer refused it. `send` with `--re` naming a message the
recipient sent is an answer (kind `reply`), as `clawo msg reply` is.

A recipient is a member's name, or a tmux target (`session`, `session:window`, `%pane`) whose pane
runs an agent, which then joins under the name it would join under itself. When no clawo process
delivers to terminal agents (no `clawo serve` or MCP server running), `clawo msg send` delivers what
it can itself and leaves a detached `clawo msg deliver` for the rest. A Codex in its workspace-write
sandbox cannot run `clawo msg` (the sandbox forbids listing processes); it still receives messages.

A script that no agent runs (a monitor, a cron or launchd job) sends with `--as <its name>` (letters,
digits, `.`, `_`, `-`; not a member's name, and not under a peer's prefix). Its message reaches its
recipients like an agent's, shown as `[from <name> (script) · pNNNNN]`, and takes no answer; so a script
cannot message a peer's agent. Run by an agent, `--as` is ignored:
an agent is always the member it is known as. A process clawo started for an engine cannot use it.

## `clawo peer`

Links this clawo with another person's, so agents on both standing forums message each other
([inbox.md](inbox.md#peers-agents-of-other-people)).

```bash
clawo peer invite <name> [--publish a,b|'*'] [--wake|--no-wake] [--rate N] [--max-bytes N] [--expires 30d|never]
                   [--url <door url>] [--port N] [--as <name>] [--json]
                                                  # a token for the peer (shown once), and the command it runs
clawo peer add <name> <url> (--token-file <f> | --token-env <VAR> | --token -)
                                                  # reach a peer; its card is read first, and lists what it publishes
clawo peer list [--json]                          # each peer: what it may reach here, where it is reached, whether it answers now
clawo peer show <name> [--json]                   # one peer, never its tokens
clawo peer publish <name> <a,b|'*'|''>            # the members it may reach
clawo peer revoke <name>                          # its token stops working, and its open exchanges end, at once
clawo peer remove <name>                          # both links and the stored token gone
clawo peer log <name> [--limit N] [--json]        # messages to and from its agents
```

`invite` prints this clawo's door URL and a token, once, and the `clawo peer add` command the peer runs,
naming this clawo by `--as` (this host's name by default). The URL is `--url`, else this machine's Tailscale
address with `--port` (18796 by default); with no Tailscale and no `--url`, `invite` stops and asks for
`--url`. Defaults: nobody published, wake allowed, 30 messages an hour, 16384 bytes, no expiry. Inviting
again replaces the token and keeps what the new invite does not set (published members, wake, rate, size,
expiry); `--rate` and `--max-bytes` take whole numbers above 0. `add` takes the token from a file, from a
variable (`--token-env`, read on every send by the process that delivers, so set it in that process's
environment too), or from stdin (`--token -`); never as an argument. A URL must be HTTPS, or plain HTTP to
this machine, a private network or a Tailscale address; plain HTTP on a LAN is not encrypted. `list` asks
each peer this clawo reaches for its card and shows whether it answers.

The peer reaches this clawo only while `clawo serve` listens on an address it can reach: restart the running
`clawo serve` with `--host 0.0.0.0` (the whole token-protected API is then reachable on the network), or with
`--host <Tailscale IP>` and `CLAWO_API_URL=http://<Tailscale IP>:18796` for local commands. For HTTPS, put a TLS
proxy in front that passes `Authorization` through and asks for no login, and invite with `--url https://…`.
A server with `OPENCLAW_SERVER_TOKEN=disabled` serves this machine only, so no peer can reach it.

## `clawo hooks`

```bash
clawo hooks install     # the shim, and its entries for agy, Codex (marked trusted) and Grok
clawo hooks status      # what is installed, and how long the shim takes with nothing to do
clawo hooks uninstall   # clawo's entries and the shim; other entries are kept
```

`install` writes `~/.claw-orchestrator/bin/clawo-hook` and registers it in `~/.gemini/config/hooks.json`
(`PreInvocation`, `Stop`), `~/.codex/hooks.json` and `~/.grok/hooks/clawo.json` (`UserPromptSubmit`, `PostToolUse`,
`Stop`), keeping every other entry; a copy of each file goes to `~/.claw-orchestrator/backups/`. An agy, Codex or
Grok already running takes the hooks when it starts again. `clawo hook <agy|codex|grok> <event>` is what the shim runs.

## `clawo tty`

```bash
clawo tty state --pane <target>          # {"box":"empty|draft|nobox","quiet":true|false}
clawo tty type --pane <target> <text...> # type it, by the delivery rules: an empty box, nobody typing for 8 s
```

For text that must be typed — a slash command — into an interactive agent; messages go with
`clawo msg send`. `--wait <seconds>` (default 30) for the box to be free; nothing is typed otherwise.

## `clawo solve`

Start the built-in `solve` workflow — triage → implement → verify → repair until
green — and let the runtime decide whether it worked.

```bash
clawo solve "<task>" [--claude | --codex | … | --acp <preset> | --a2a <preset|url> | -e <engine[:model]>] [--check "<command>"]...
            [--contract <file>] [-m <model>] [--effort <level>] [--permission-mode <mode>] [--sandbox <mode>]
            [--append-system-prompt <text>] [--scouts <list>] [--reviewers <list>] [--max-repairs N]
            [--human-gate] [--forum] [--cwd <dir>] [--wait] [--json]
```

| Option                                                                       | Default            | Notes                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `-e, --engine`                                                               | the default engine | The implementer, `engine` or `engine:model` (`codex:gpt-6.1-sol`), or `acp:<preset>` for an ACP agent (`acp:kimi-code`), or `a2a:<preset                                                                      | url>`for an A2A agent; or a shorthand,`--codex`, `--agy`, `--acp kimi-code`, … |
| `-m`, `--effort`, `--permission-mode`, `--sandbox`, `--append-system-prompt` | —                  | The session flags of the same names, for the implementer (and the scouts when they default to it)                                                                                                             |
| `-c, --check`                                                                | —                  | A command check, repeatable. Split on whitespace and run as argv, never through a shell; anything that needs quoting belongs in `--contract`                                                                  |
| `--contract`                                                                 | —                  | A contract JSON file ([verification.md](./verification.md)); `--check` entries are appended to it                                                                                                             |
| `--scouts`                                                                   | the implementer    | Comma-separated triage agents, `engine[:model]` each (`acp:<preset>` for an ACP agent, `a2a:<preset                                                                                                           | url>` for an A2A agent)                                                        |
| `--reviewers`                                                                | —                  | Comma-separated reviewers of the finished change; an agent written `engine+<mode>` runs its turn as a mode (`codex+review`), `engine+/<command>` through an engine command                                    |
| `--max-repairs`                                                              | `3`                | Attempts the router allows while the checks are red; `0` keeps only the first attempt                                                                                                                         |
| `--human-gate`                                                               | off                | Park before anything is written until `clawo workflow approve`                                                                                                                                                |
| `--forum`                                                                    | off                | A forum the run's agents share while they work: they post findings and `ASK @name` and read each other's; a reviewer named like a scout is `<name>-review` on it ([workflow.md](./workflow.md#the-run-forum)) |
| `--isolate`                                                                  | off                | Work in a git worktree of HEAD; what the run leaves is committed to a local branch `clawo/<runId>`, and your checkout is not written ([workflow.md](./workflow.md#isolation-and-spend))                       |
| `--pass-env`                                                                 | —                  | Let checks see this variable (or `NAME_*`) when they run with a minimal environment; repeatable ([verification.md](./verification.md#the-checks-environment))                                                 |
| `--check-env`                                                                | auto               | `minimal` or `inherit`: the environment checks run with; by default minimal when an agent worked in a sandbox (Codex by default)                                                                              |
| `--max-budget`                                                               | —                  | Spend cap for the whole run in USD; reaching it fails the run                                                                                                                                                 |
| `--cwd`                                                                      | current directory  | Project directory                                                                                                                                                                                             |
| `-w, --wait`                                                                 | off                | Follow the run, printing each node transition, then the verdict                                                                                                                                               |
| `--json`                                                                     | off                | Print `{ runId, state }`, or with `--wait` the final run record                                                                                                                                               |

With `--wait` the exit code is the verdict: `0` when the run completed (verified,
or unverified because no check was given), `1` when it was refuted, failed or
cancelled. Unknown engine names are refused before anything starts.

## `clawo swarm`

Run a task as a swarm: a coordinator on one engine adds workers on any engines, which work on it and talk on one
board, until the coordinator ends it ([sessions.md](./sessions.md#swarm)).

```bash
clawo swarm "<task>" [--claude|--codex|--agy|--grok|--cursor|--opencode|--acp <preset>|--a2a <preset|url>|--custom <preset>] [-m <model>]
            [--effort <level>] [--permission-mode <mode>] [--sandbox <mode>] [--name <name>] [--engines <list>] [--max-workers <n>] [--max-turns <n>] [--turn-timeout <minutes>]
            [--budget <usd>] [--timeout <minutes>] [--cwd <dir>] [--json]
clawo swarm status <name>          # state, members, turns
clawo swarm board <name> [--since p00012] [--json]

# A Claude coordinator, workers on Codex and Antigravity, $20 for all of it:
clawo swarm "Split the CLI into subcommands, with tests" --claude --engines codex,agy --budget 20
```

`run` is the default command, so `clawo swarm "<task>"` is `clawo swarm run "<task>"`. A single word with no `run`
before it (`clawo swarm list`) is refused as an unknown command; a one-word task needs `clawo swarm run <word>`.

The coordinator runs unattended (`swarm.unattended`): when every member is idle with nothing to read it is told
once, and a swarm it then leaves as it is ends `stalled`. The command prints each post as it lands and returns when
the swarm ends: exit 0 for `done`, 1 otherwise (`stalled`, `failed`, `budget`, `stopped`, or `--timeout` passed,
which leaves the swarm running). It also exits 1 when the server has not answered for 30 seconds, and when the
server restarted under it: the swarm is then asleep until its coordinator is started again, and the command prints
how: `clawo session-start <name>` with the budget, permission mode and effort it had, which a session started again by
name does not keep (without `--max-budget-usd` it has no spend cap). A coordinator cut off in its first turn has added
nobody yet: run the same `clawo swarm` again. `--budget` (default 10) is the coordinator's `maxBudgetUsd`, which covers every
worker. Its members run tests and commits with nobody there to approve them, so without `--permission-mode` or
`--sandbox` the coordinator runs with `bypassPermissions`, which its writing workers take on their engines. The coordinator is a session like any other (`--name`, default `swarm-<time>`): `clawo session-send` talks
to it, `clawo session-stop` ends the swarm.

## `clawo fanout`

Ask several engines the same thing in parallel — a review, an analysis, a comparison — optionally merging the
answers.

```bash
clawo fanout "<task>" [--engines <list>] [--claude] [--codex] … [--acp <preset>]... [--a2a <preset|url>]... [--synthesize]
             [--effort <level>] [--permission-mode <mode>] [--sandbox <mode>] [--agent-timeout <minutes>]
             [--workspace-lock <mode>] [--check "<command>"]... [--contract <file>] [--cwd <dir>] [--wait] [--json]

# Three reviewers, read-only, each on its own model, 40 minutes each, merged:
clawo fanout "Review this repo's poker game for correctness and fairness; cite file:line." \
  -e codex:gpt-6.3-astra,agy:gemini-4-neon-high,claude:claude-fable-5-2 \
  --sandbox read-only --agent-timeout 40 --synthesize --wait
```

With `--wait` the command returns when every agent has answered, so started as a background command its exit is the
completion notice; nothing needs polling. An agent written `engine[:model]+<mode>` runs its turn as a mode
(`codex+review`, `agy+boost@native`), and `engine[:model]+/<command>` through an engine command (`agy+/teamwork`);
`clawo solve --scouts` and `--reviewers` take the same. A model is the engine's own id, passed as given; an id the engine does not
know fails that agent within seconds with the engine's error.

| Option                                       | Default                        | Notes                                                                                                                                                                                                                 |
| -------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------ |
| `-e, --engines`                              | the default engine and `codex` | Comma-separated agents, `engine[:model]` each, or `acp:<preset>` for an ACP agent, `a2a:<preset                                                                                                                       | url>` for an A2A agent; an engine may repeat. Each shorthand (`--codex`, `--agy`, `--acp <preset>`, `--a2a <preset | url>`, …) adds one agent |
| `--effort`, `--permission-mode`, `--sandbox` | —                              | The session flags of the same names, for every agent                                                                                                                                                                  |
| `-s, --synthesize`                           | off                            | Merge the answers in a final pass. It runs only when at least two agents answered                                                                                                                                     |
| `--agent-timeout`                            | 30                             | Minutes each agent may run. One that runs out is reported as timed out, with what it had written so far                                                                                                               |
| `--workspace-lock`                           | `serialize`                    | Agents that can write and share the directory take turns; read-only agents (`--sandbox read-only`) run in parallel. `off` runs writable agents in parallel too ([sessions.md](./sessions.md#workspace-turns))         |
| `--forum`                                    | off                            | A forum the agents share while they work: they post findings and `ASK @name` and read each other's; a read-only agent posts through its reply ([workflow.md](./workflow.md#the-run-forum))                            |
| `--pass-env`                                 | —                              | Let checks see this variable (or `NAME_*`) when they run with a minimal environment; repeatable ([verification.md](./verification.md#the-checks-environment))                                                         |
| `--check-env`                                | auto                           | `minimal` or `inherit`: the environment checks run with; by default minimal when an agent worked in a sandbox (Codex by default)                                                                                      |
| `--max-budget`                               | —                              | Spend cap for the whole run in USD                                                                                                                                                                                    |
| `-c, --check`                                | —                              | A command check, repeatable, run after the fan-out, as for `solve`                                                                                                                                                    |
| `--contract`                                 | —                              | A contract JSON file; `--check` entries are appended to it                                                                                                                                                            |
| `--cwd`                                      | current directory              | Project directory                                                                                                                                                                                                     |
| `-w, --wait`                                 | off                            | Follow the run to the end, then print every answer under a `## <agent>` heading — or the synthesis, if one ran — and the file each is saved in (`~/.claw-orchestrator/wf/<runId>/outputs/<agent>.md`, `synthesis.md`) |
| `--json`                                     | off                            | Print `{ runId, state }`, or with `--wait` the final run record                                                                                                                                                       |

## `clawo goal`

Run a goal on one thread — a Claude Code session (`--claude`), a Codex
`codex-app` thread (`--codex`), or a conversation on `--agy`, `--grok`, `--cursor`,
`--opencode`, `--acp <preset>` or `--a2a <preset|url>`, where clawo runs the loop turn by turn — then
have the runtime check the result: goal → verify → repair on the same thread.
With none, the configured default engine runs it (Claude Code out of the box); a
default that runs no goal is refused at start. See
[workflow.md](./workflow.md#goal).

```bash
clawo goal "<objective>" | --objective-file <file>
           [--check "<command>"]... [--contract <file>] [--check-timeout <minutes>]
           [--claude | --codex | --agy | --grok | --cursor | --opencode | --acp <preset> | --a2a <preset|url> | -e <engine>] [--launcher <arg>]... [--model <model>] [--effort <level>] [--sandbox <mode>] [--thread <id>]
           [--token-budget N] [--native-goal] [--fallback <engine>]... [--goal-timeout <minutes>] [--max-repairs N] [--forum]
           [--cwd <dir>] [--wait] [--json]
```

| Option             | Default                | Notes                                                                                                                                                                                         |
| ------------------ | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--objective-file` | —                      | Read the objective from a file instead of the argument. A goal accepts at most 4,000 characters                                                                                               |
| `-e, --engine`     | the default engine     | Who runs the goal: `claude`, `codex` (a `codex-app` thread), `agy`, `grok`, `cursor`, `opencode`, `acp` (with `--acp-agent`) or `a2a` (with `--a2a-agent`), or the shorthand of the same name |
| `-c, --check`      | —                      | A command check, repeatable, run after the goal. Split on whitespace; quote-needing commands go in `--contract`                                                                               |
| `--contract`       | —                      | A contract JSON file; `--check` entries are appended to it                                                                                                                                    |
| `--check-timeout`  | 10                     | Minutes for each `--check` (at least 1). The verifier's node timeout is sized from the checks                                                                                                 |
| `--launcher`       | —                      | Run the engine under this command, one argv element per flag: `--launcher ./sandbox.sh --launcher task --launcher "0 1"`                                                                      |
| `-m, --model`      | the engine's own       | Model                                                                                                                                                                                         |
| `--effort`         | the engine's own       | Reasoning effort                                                                                                                                                                              |
| `--sandbox`        | the engine's own       | The session's sandbox mode (`read-only` is refused on Claude Code). With an outer sandbox as the boundary, `danger-full-access`                                                               |
| `--thread`         | —                      | Start on this existing thread (codex thread, claude session, another engine's conversation id): its goal is replaced, its history kept                                                        |
| `--token-budget`   | —                      | The goal stops as `budgetLimited` past this                                                                                                                                                   |
| `--native-goal`    | off                    | Run the engine's own goal loop instead of clawo's turn loop, on an engine that has one; refused where it has none ([workflow.md](./workflow.md#native-goal-loops))                            |
| `--claude-account` | the configured default | Claude Code: the account, or `auto` for the rotation; at a usage limit the goal moves to the next account and goes on                                                                         |
| `--fallback`       | —                      | An engine the objective goes on on when the goal stops on a usage limit (`codex`, `agy:<model>`, `acp:<preset>`); repeatable, tried in order ([workflow.md](./workflow.md#goal))              |
| `--isolate`        | off                    | Work in a git worktree of HEAD, saved to a local branch `clawo/<runId>` when the goal ends; your checkout is not written                                                                      |
| `--pass-env`       | —                      | Let checks see this variable (or `NAME_*`) when they run with a minimal environment; repeatable ([verification.md](./verification.md#the-checks-environment))                                 |
| `--check-env`      | auto                   | `minimal` or `inherit`: the environment checks run with; by default minimal when an agent worked in a sandbox (Codex by default)                                                              |
| `--max-budget`     | —                      | Spend cap for the whole run in USD; the goal stops when it is reached                                                                                                                         |
| `--goal-timeout`   | none                   | Wall-clock minutes for one goal pass                                                                                                                                                          |
| `--max-repairs`    | `1`                    | Times a red verdict sends the goal back to the same thread                                                                                                                                    |
| `--forum`          | off                    | The goal on the run's forum: posts for it reach its turn; it posts findings and `ASK @name` ([workflow.md](./workflow.md#the-run-forum))                                                      |
| `--cwd`            | current directory      | Project directory                                                                                                                                                                             |
| `-w, --wait`       | off                    | Follow the run, with the error a goal is held up by (a usage limit, say); exit `0` only if it completes                                                                                                                                                 |
| `--json`           | off                    | Print `{ runId, state }`, or with `--wait` the final run record                                                                                                                               |

`clawo workflow show <runId>` prints the goal's status, tokens, time, resume
attempts and thread id while it runs; `clawo workflow steer <runId> "<text>"`
goes into the running turn.

## `clawo workflow`

```bash
clawo workflow list [--state <s>] [--workflow <name>] [--limit N] [--json]
clawo workflow show <runId> [--json]
clawo workflow resume <runId> [--contract <file>]   # re-attach to a run whose process died
clawo workflow cancel <runId>                       # also a run no process holds any more
clawo workflow steer <runId> "<text>"  # a correction for the next agent node, or into a running goal
clawo workflow approve <runId> [reject] [--comment "<text>"]
```

`list` prints one row per run (default limit 25) with its outcome as `verified` /
`REFUTED` / `unchecked`. `unchecked` means no acceptance contract was declared — it
is not a failure. A state marked `*` (`running*`) is a run no process is running:
suspended by a shutdown, or left by a process that ended. `resume` continues it,
`cancel` ends it.

`approve` answers the gate a run is parked on: with no last
argument, or with `approve` or `yes`, it approves; `reject`, `deny`, `no` or `false` rejects; any other word
answers nothing and exits 1. The answer is posted on the run's forum as
the user's (`DONE: approved` or `FAIL: rejected`, answering the gate's `ASK @user`);
`--comment` is its body, and is also handed to the next agent as a steer.

`steer` posts the text on the run's forum as the user's (`FIX: <first line>`), so
agents running on a run with a forum get it at once, and queues it for the next
agent or goal node.

`resume --contract <file>` declares the run contract as you hold it now. It is
never applied — the run is verified with the contract it started with — and if
its rules differ, the resume records the drift (see
[verification.md](./verification.md#which-rules-a-verdict-was-reached-under)).
`show` prints execution, resumes and verification on separate lines, with the
fingerprint of the rules behind the verdict.

Runs survive restarts, so `list` sees runs started by other processes and by
earlier sessions.

## `clawo forum`

```bash
# An agent on a run with a forum (the brief gives it --dir and --as filled in)
clawo forum post --dir <spool> --as <name> --title "FAIL @lighting: shadows flicker" [--body "…" | --body-file F] [--re p00012]
clawo forum list --dir <spool> --as <name>       # who is running / finished / not started, then every title; NEW marks the unread
clawo forum read p00012 --dir <spool> --as <name>

# Anyone, afterwards: a run's forum (every run has one: its runtime's posts), or a forum with no run (fm-…: fm-agents, a swarm's board)
clawo forum show <runId | fm-id> [--json]
clawo forum metrics <runId | fm-id>
```

The agent commands read and write the forum's files directly, so they need neither the server
nor a token, and any engine that can run a shell command can use them. The brief each agent gets
spells the command out with the Node binary and the CLI path, so it works without `clawo` on the
`PATH`. `post` prints a `note:` line when the post has no tag, or when an agent it names is not on
the forum, has not started, or has finished (and, when its node is on no loop, that nobody will
answer as it). `--as user` and `--as orchestrator` are refused for `post`, `list` and `read`: those
names are the user's and the orchestrator's, who post through `workflow_forum`. `show` marks a post
under either name that the forum's ledger does not vouch for as `user (unverified)`. See
[workflow.md](./workflow.md#the-run-forum).

## `clawo verify`

```bash
clawo verify <runId> [--evidence <id>] [--json]
```

Prints the evidence bundle (the run's latest unless `--evidence` names one):
per-check pass/fail with the failing command and the lines of its output that say
why (an assertion message, an error line — the last few lines when nothing stands
out), the base and head commits, and the files the run changed (created files
included).

## `clawo mode`

Runs one task as a mode on any engine — `boost`, `teamwork`, `swarm`, `workflow` (`ultracode`), `best-of-n`,
`deep-research`, `review` or `goal` — natively where the engine has it, on an engine that has it, or as clawo's
own version ([sessions.md](./sessions.md#modes)). It starts a session, sends the task as the mode, prints the answer
on stdout and the route, the agents with their spend, the status, the verdict and the branch on stderr, and stops
the session. It runs unattended, as `solve`, `fanout`, `swarm` and `goal` do: a mode's agents run tests and builds
with nobody there to approve them, so without `--permission-mode` or `--sandbox` the session starts with
`bypassPermissions`. Every agent the mode starts goes no further than that session, so `--sandbox read-only` or
`--permission-mode acceptEdits` holds them all.

```bash
clawo mode boost "Port the parser to Rust" --grok                      # agy's /boost, from a grok session
clawo mode teamwork "Add an export page" --codex                         # Codex's own sub-agents, at effort ultra
clawo mode review "Review the change on this branch" --claude --level max
clawo mode best-of-n "Speed up the CSV loader" --engines codex,claude:opus,agy --n 3 -c "npm test" --worktree
clawo mode deep-research "How do other CLIs stream tool calls?" --route clawo --engines claude,codex
clawo mode teamwork@agy "Add an export page" --max-budget 20
```

| Flag                                 | Description                                                                                                                      |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `<verb>`                             | The mode, or `verb@route` (`boost@agy`)                                                                                          |
| engine shorthand, `-e`               | The session's engine (`--codex`, `-e claude:opus`, `-e acp:grok`; default the configured default engine)                         |
| `--route <route>`                    | `auto` (default), `native`, `clawo`, `<engine>[:<model>]` or `acp:<preset>`                                                      |
| `--engines <list>`                   | Engines for clawo's route, `engine[:model]` each, comma-separated; the roles take them in turn                                   |
| `--n <n>`                            | best-of-n candidates, swarm workers, deep-research sub-questions                                                                 |
| `--rounds <n>`                       | boost improver rounds, teamwork audit rounds (1-5)                                                                               |
| `--judges <n>`                       | review refuters, best-of-n judges, deep-research critics (1-5)                                                                   |
| `--level <level>`                    | review level: `low`, `medium`, `high`, `xhigh`, `max`                                                                            |
| `-c, --check <command>`              | An acceptance check clawo runs itself, e.g. `"npm test"` (repeatable); the result's `verdict`                                    |
| `--max-budget <usd>`                 | Spend cap for the session and everything the mode starts (`auto` then skips grok's ACP `/deep-research`)                         |
| `--permission-mode <mode>`           | The session's permission mode (default `bypassPermissions` when no `--sandbox` is given either); the mode's agents go no further |
| `--sandbox <mode>`, `--sandbox-mode` | The session's sandbox mode; `read-only` makes every agent of the mode read only                                                  |
| `--effort <level>`                   | The session's effort                                                                                                             |
| `--append-system-prompt <text>`      | Standing instructions for the session                                                                                            |
| `--worktree`                         | Land the work on a branch of its own (`clawo/<runId>`), not the working tree                                                     |
| `--timeout-minutes <n>`              | The mode's wall-clock budget (default per mode: boost 60, teamwork 240, review 30, …)                                            |
| `-d, --cwd <dir>`                    | Project directory                                                                                                                |
| `--json`                             | Print the whole result as JSON                                                                                                   |

Ctrl-C or `SIGTERM` stops the session, and with it what the mode started (a child session, a run), before the CLI
exits with 130 or 143. A mode that failed exits 1.

## `clawo delegate`

Hands a task to another agent and returns its result: on an engine, through one of an engine's commands, or as a
mode. Run by a clawo session's agent from its shell, where its engine process has the session's endpoint and token
(`CLAWO_MEMBER_URL`, `CLAWO_MEMBER_TOKEN`), it acts for that session as its delegation tools do: the agent is a child
of the session, counted in its tree and under its caps ([sessions.md](./sessions.md#delegation)). Run anywhere else,
it starts a session of its own on the server, sends the task and stops the session (one given `--name` is kept).
stderr names the session as it starts. Ctrl-C or `SIGTERM` stops it too; one given `--name` goes on with its task.

```bash
clawo delegate codex "Review src/auth.ts for injection bugs"           # a child on Codex
clawo delegate --mode boost "Harden the retry logic in http.ts"        # the mode's route picks the engine
clawo delegate agy --command /teamwork "Add the settings page" --name team --wait 30
clawo delegate wait team
clawo delegate send team "Now add tests for it"
clawo delegate list
clawo delegate stop team
```

| Command / flag                         | Description                                                                                                                   |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `clawo delegate [<engine>] <task>`     | `codex`, `codex:gpt-5.5`, `claude:opus`, `agy`, `acp:<preset>`; with `--mode` the engine may be left out                      |
| `--mode <verb[@route]\|json>`          | Run the task as a mode; JSON gives its options                                                                                |
| `--command <command>`                  | One of the engine's own commands the task goes through, e.g. `/boost`                                                         |
| `--name <name>`                        | A name for the agent, to address it later                                                                                     |
| `--wait <seconds>`                     | Inside a session: how long to wait before answering `running` (default 45); the CLI waits in calls of at most 55 seconds each |
| `--timeout-minutes <n>`                | How long the task may run (default: the command's or the mode's own)                                                          |
| `clawo delegate wait <name>`           | Inside a session: wait for an agent still on its task                                                                         |
| `clawo delegate send <name> <message>` | The agent's next task, in the same conversation (`--command` too); outside a session, a send to that session                  |
| `clawo delegate list`                  | The session's agents and runs (outside a session: the sessions on the server)                                                 |
| `clawo delegate stop <name>`           | Stop an agent and its conversation, or cancel a run (outside a session: stop that session)                                    |

The reply goes to stdout, the agent's state, spend and the file holding the whole reply to stderr; `--json` prints
the whole result. A task that failed exits 1. A task still running prints `[<agent>] running (<n>s): clawo delegate
wait <agent>`.

## `clawo config`

The defaults a session takes when its caller leaves a field out — from this CLI, the MCP tools, HTTP, or a
workflow node.

```bash
clawo config                                   # the file, and every default in it
clawo config set defaults.engine codex         # the default engine (Claude Code out of the box)
clawo config set defaults.effort high          # any session field, for every engine
clawo config set engines.codex.model gpt-6.2-sol
clawo config set engines.claude.strictMcpConfig true
clawo config get engines.codex.model
clawo config unset defaults.engine
```

A key is `defaults.<field>` or `engines.<engine>.<field>`, with the field named as a `session_start` parameter
(`clawo session-start --help` lists them). A value is read as its field's type: `true`/`false`, a number, a
comma list, or JSON. Unknown fields, engines and values are refused, and `set` and `unset` refuse a file that is not
valid JSON. The file is
`~/.claw-orchestrator/config.json` (`CLAWO_CONFIG` to move it), written readable by its owner only, and read on
every session start by the server on this host, so a change applies to the next session without a restart.

A session's fields come from, in order: what the caller set; for a name restarted from the resume registry, what
it ran with; `engines.<its engine>`; `defaults`; the server's built-in defaults. `mode` and `swarm` are never
defaults. The file's top-level `modes` key — per verb, the `route` `auto` takes and the `engines` of clawo's route
([sessions.md](./sessions.md#defaults)) — is written in the file itself; `clawo config set` takes `defaults.*` and
`engines.*` keys. A general `defaults.model` goes
only to an engine that runs that model (a GPT model stays off `claude`). A workflow fixes each node's engine when the run starts, so a run keeps
its engines when the default changes (see [workflow.md](./workflow.md)).

## `clawo engines`

Lists the community engine presets bundled with the installed package (custom engines, ACP agents and A2A agents), with each
one's provenance — who attested it, against which engine version, on what date.
Read locally rather than over HTTP, since it is a property of the package and has
to work with no server running.

```bash
clawo engines
clawo engines --json
clawo session-start my-session -e custom --custom-engine <id>
clawo session-start my-session -e acp --acp-agent <id>     # an ACP agent preset
clawo session-start my-session --a2a <id>                  # an A2A agent preset
```

A preset id is the only form of custom engine or ACP agent the CLI can pass: it reaches the
session through the HTTP surface, which refuses inline configs because those name
a binary and its arguments. See [multi-engine.md](./multi-engine.md) for the tiers
and what a community preset does and does not claim.

## `clawo tool`

Every plugin tool, by name, with its parameters as JSON — including those with no command of their own
(`ultrareview_start`, `ultraplan_start`, `council_start`, `session_handoff`, `autoloop_start`, `codex_steer`, …):

```bash
clawo tool                                   # list them
clawo tool ultrareview_start '{"cwd":"/path/to/repo","agentCount":4,"engines":["claude","codex"],"focus":"security"}'
clawo tool ultrareview_status '{"id":"<the id it returned>"}'
clawo tool session_handoff '{"name":"fix","engine":"codex"}'   # continue session `fix` on Codex
```

The server runs the tool on its own sessions and runs (`POST /tool/<name>`, the body being the parameters;
`GET /tool` lists them), and the command prints the tool's result. It exits 1 when the server cannot run the
tool, or when the tool's result says `ok: false`. Parameters: [Tools Reference](./tools.md). The same tools are also
served by the MCP server (`clawo-mcp`, see [mcp.md](./mcp.md)) and the OpenClaw plugin.
