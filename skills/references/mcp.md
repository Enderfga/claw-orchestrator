# MCP integration

Claw Orchestrator ships a Model Context Protocol (MCP) server (`clawo-mcp`) so any MCP-compatible host can drive its 89 tools.

This document covers:

- [How it works](#how-it-works)
  - [Progress notifications](#progress-notifications)
- [Host configuration](#host-configuration)
  - [Hermes Agent](#hermes-agent)
  - [Claude Desktop / Claude Code](#claude-desktop--claude-code)
  - [Codex CLI](#codex-cli)
  - [Cursor](#cursor)
  - [Cline (VS Code)](#cline-vs-code)
  - [Continue](#continue)
  - [Zed](#zed)
  - [Windsurf](#windsurf)
  - [Goose](#goose)
  - [Any other MCP host](#any-other-mcp-host)
- [Environment variables](#environment-variables)
- [Tool filtering](#tool-filtering)
- [Tool annotations](#tool-annotations)
- [Troubleshooting](#troubleshooting)
- [MCP vs OpenClaw plugin: when to use which](#mcp-vs-openclaw-plugin-when-to-use-which)

---

## How it works

`clawo-mcp` is a thin stdio MCP server. It reuses the same tool definitions registered by the OpenClaw plugin entry point (`src/index.ts`), so there is exactly one source of truth and zero schema drift between the OpenClaw plugin form and the MCP server form.

Tools fall into a few groups:

| Group                   | Examples                                                                                                                                                                                                                    |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session lifecycle       | `session_start`, `session_send`, `session_handoff`, `session_stop`, `session_list`, `session_grep`, `session_compact`, `session_update_tools`, `session_switch_model`, `session_command`, `session_aside`, `session_rewind` |
| Messages                | `session_send_to`, `session_inbox`, `session_deliver_inbox`, `msg_send`, `msg_inbox`, `msg_who`                                                                                                                             |
| Status / introspection  | `sessions_overview`, `coding_session_status`, `coding_agents_list`, `engine_quota`, `engine_capabilities`                                                                                                                   |
| Multi-agent council     | `council_start`, `council_status`, `council_abort`, `council_inject`, `council_review`, `council_accept`, `council_reject`                                                                                                  |
| Ultraplan / ultrareview | `ultraplan_start`, `ultraplan_status`, `ultrareview_start`, `ultrareview_status`                                                                                                                                            |
| Autoloop                | `autoloop_start`, `autoloop_chat`, `autoloop_status`, `autoloop_list`, `autoloop_reset_agent`, `autoloop_rebind_role`, `autoloop_stop`, `autoloop_resume`                                                                   |
| Codex specifics         | `codex_resume`, `codex_review`, `codex_goal_set`, `codex_goal_get`, `codex_goal_pause`, `codex_goal_resume`, `codex_goal_clear`                                                                                             |
| Codex app-server        | `codex_interrupt`, `codex_steer`, `codex_fork`, `codex_rollback`, `codex_models`, `codex_thread_list`                                                                                                                       |
| Claude specifics        | `claude_goal_set`, `claude_goal_status`, `claude_goal_clear`, `claude_agents_list`, `plugin_details`                                                                                                                        |
| Fan-out                 | `fanout_start`, `fanout_status`, `fanout_abort`                                                                                                                                                                             |
| Workflow & verification | `workflow_start`, `workflow_status`, `workflow_list`, `workflow_resume`, `workflow_cancel`, `workflow_steer`, `workflow_forum`, `workflow_approve`, `verify_run`                                                            |
| Ultraapp                | `ultraapp_*` (14 tools) — see [`ultraapp.md`](./ultraapp.md)                                                                                                                                                                |
| Agent teams             | `team_list`, `team_send`                                                                                                                                                                                                    |
| Maintenance             | `project_purge`                                                                                                                                                                                                             |

Full per-tool parameter documentation lives in [`tools.md`](./tools.md).

Install once:

```bash
npm install -g @enderfga/claw-orchestrator
# `clawo-mcp` is on PATH; the `clawo` CLI is also installed
```

When invoked, `clawo-mcp`:

1. Sets `CLAWO_NO_EMBEDDED_SERVER=1` (unless the variable is already set) so the orchestrator does not bind its HTTP control plane (port 18796) — MCP-only deployments do not need it.
2. Captures the plugin's registered tools via an in-memory shim.
3. Speaks MCP over stdio. All log lines go to stderr; stdout is reserved for the protocol.
4. Exits when the host closes its stdin or sends SIGTERM or SIGINT, after stopping the sessions it started, with their engine processes and temporary files.

A `tools/call` returns the tool's result as text content blocks. A tool that throws, or a name that is not advertised, comes back as a result with `isError: true` and the message as text.

### Progress notifications

A `tools/call` for `session_send` that carries a `progressToken` in its `_meta` gets the turn as it runs: one
`notifications/progress` per event, sent before the result.

| Event                                           | `message`                                          |
| ----------------------------------------------- | -------------------------------------------------- |
| A piece of the session's reply text             | the text itself                                    |
| A tool call starting                            | `[Bash npm test]` — the tool and its main argument |
| A tool call ending                              | `[Bash done]` or `[Bash failed]`                   |
| The executor's text, on an orchestrated session | `executor: <text>`                                 |
| The executor's tool calls                       | `[executor: Edit src/a.ts]`                        |

`progress` counts the notifications (1, 2, 3, …) and there is no `total`. The text messages of the session's own
reply, joined, are its streamed text, which can hold more than the result's `output` (see
[sessions.md](./sessions.md#streaming-a-turn)). The result itself is the same as without a token. A client that
resets its request timeout on progress (the TypeScript SDK's `resetTimeoutOnProgress`) keeps a long turn alive
this way. A call without a token gets no notifications; the other tools send none.

---

## Host configuration

### Hermes Agent

Add to `~/.hermes/config.yaml`:

```yaml
mcp_servers:
  clawo:
    command: clawo-mcp
    env:
      ANTHROPIC_API_KEY: '...'
      OPENAI_API_KEY: '...'
      GEMINI_API_KEY: '...'
    tools:
      include:
        - mcp_clawo_session_start
        - mcp_clawo_session_send
        - mcp_clawo_session_stop
        - mcp_clawo_council_start
        - mcp_clawo_council_status
        - mcp_clawo_council_review
```

Reload without restarting:

```text
/reload-mcp
```

Hermes prefixes tool names with `mcp_<server>_`. The model sees the prefixed names; you do not call them manually.

### Claude Desktop / Claude Code

`~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "clawo": {
      "command": "clawo-mcp",
      "env": {
        "ANTHROPIC_API_KEY": "...",
        "OPENAI_API_KEY": "...",
        "CLAWO_MCP_TOOLS": "session_start,session_send,council_start,council_status"
      }
    }
  }
}
```

For Claude Code, run `claude mcp add clawo -- clawo-mcp` (add `-e KEY=value` for each variable), or
write the same shape under `mcpServers` in `~/.claude.json` or a per-project `.mcp.json`.

### Codex CLI

```bash
codex mcp add clawo -- clawo-mcp
```

or in `~/.codex/config.toml`:

```toml
[mcp_servers.clawo]
command = "clawo-mcp"
```

Codex then offers the tools in every local session — `codex exec`, the TUI and `codex app-server`. For a
one-off run without touching the config, pass `-c 'mcp_servers.clawo.command="clawo-mcp"'`. Each Codex
session starts its own `clawo-mcp` process, so the sessions one Codex session starts through it are not
visible from another.

### Cursor

In Cursor settings → MCP, add a server. The config file is `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "clawo": {
      "command": "clawo-mcp",
      "env": { "ANTHROPIC_API_KEY": "...", "OPENAI_API_KEY": "..." }
    }
  }
}
```

### Cline (VS Code)

VS Code command palette → `Cline: Open MCP Settings`. Add:

```json
{
  "mcpServers": {
    "clawo": {
      "command": "clawo-mcp",
      "env": { "ANTHROPIC_API_KEY": "...", "OPENAI_API_KEY": "..." }
    }
  }
}
```

### Continue

`~/.continue/config.yaml`:

```yaml
mcpServers:
  - name: clawo
    command: clawo-mcp
    env:
      ANTHROPIC_API_KEY: '...'
      OPENAI_API_KEY: '...'
```

### Zed

`~/.config/zed/settings.json` under `context_servers`:

```json
{
  "context_servers": {
    "clawo": {
      "command": { "path": "clawo-mcp", "env": { "ANTHROPIC_API_KEY": "..." } }
    }
  }
}
```

### Windsurf

`~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "clawo": {
      "command": "clawo-mcp",
      "env": { "ANTHROPIC_API_KEY": "..." }
    }
  }
}
```

### Goose

`~/.config/goose/config.yaml`:

```yaml
extensions:
  clawo:
    type: stdio
    cmd: clawo-mcp
    envs:
      ANTHROPIC_API_KEY: '...'
```

### Any other MCP host

Anything that speaks stdio MCP will work. The minimum shape is:

```text
command: clawo-mcp
env:
  ANTHROPIC_API_KEY: "..."
```

Check your host's MCP docs for the exact key names (`command`/`cmd`, `env`/`envs`, `args`/`arguments`).

---

## Environment variables

Hosts deliberately do not forward your full shell environment to MCP subprocesses. Pass every variable your engines need explicitly under the host's `env` block.

| Variable                     | Used by                                                                    |
| ---------------------------- | -------------------------------------------------------------------------- |
| `ANTHROPIC_API_KEY`          | Claude Code engine                                                         |
| `OPENAI_API_KEY`             | Codex engine                                                               |
| `GEMINI_API_KEY`             | Multi-model proxy (Gemini models)                                          |
| `GATEWAY_URL`, `GATEWAY_KEY` | Routing through an OpenClaw / Anthropic-style gateway                      |
| `CLAWO_MCP_TOOLS`            | Comma-separated tool names and toolsets; unlisted tools are not advertised |
| `CLAWO_NO_EMBEDDED_SERVER`   | `1` suppresses port 18796 binding. `clawo-mcp` sets it when it is unset    |

The engines themselves (`claude`, `codex`, `agy`, `grok`, `opencode`, and any ACP agent you start with `engine: 'acp'`, such as `kimi` or `dsh`) must also be installed and authenticated on the host machine — `clawo-mcp` spawns them as subprocesses, it does not bundle them.

---

## Tool filtering

89 tools is a lot for a small context window. Reduce noise either at the host level (most hosts have an `include` / `exclude` filter — see Hermes example above) or at the server level via `CLAWO_MCP_TOOLS`:

```bash
CLAWO_MCP_TOOLS="session_start,session_send,session_stop,council_start,council_status" clawo-mcp
```

Both are valid; host-level filtering keeps the config in one place, server-level filtering hides tools before the host even sees them.

`CLAWO_MCP_TOOLS` also takes toolsets, named with `@`, alone or beside tool names (`@core,@modes,msg_send`). Every tool is in exactly one toolset:

| Toolset       | Tools                                                                                                                                                                                                                                                                                                            |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@core`       | `session_start`, `session_send`, `session_handoff`, `session_stop`, `session_list`, `sessions_overview`, `coding_session_status`, `session_grep`, `session_compact`, `session_update_tools`, `session_switch_model`, `session_command`, `engine_quota`, `engine_capabilities`, `session_aside`, `session_rewind` |
| `@modes`      | `fanout_*`, `workflow_*`, `verify_run`, `council_*`, `ultraplan_*`, `ultrareview_*`                                                                                                                                                                                                                              |
| `@messaging`  | `msg_send`, `msg_inbox`, `msg_who`, `session_send_to`, `session_inbox`, `session_deliver_inbox`, `team_list`, `team_send`                                                                                                                                                                                        |
| `@codex-app`  | `codex_*`: codex-app's goal and thread tools, `codex_resume` and `codex_review`                                                                                                                                                                                                                                  |
| `@claude-cli` | `claude_goal_*`, `claude_agents_list`, `plugin_details`, `project_purge`, `coding_agents_list`                                                                                                                                                                                                                   |
| `@autoloop`   | `autoloop_*`                                                                                                                                                                                                                                                                                                     |
| `@ultraapp`   | `ultraapp_*`                                                                                                                                                                                                                                                                                                     |
| `@all`        | every tool                                                                                                                                                                                                                                                                                                       |

Unset or blank, the server serves every tool; a value of separators only (`,`) serves none and warns, so an allowlist built from an empty list does not expose everything. Each entry that names neither a tool nor a toolset gets a warning on stderr, even when the rest of the list matches, so a misspelt name does not drop a tool silently.

A reasonable minimum set for "let the model drive a single Claude Code session":

- `session_start`, `session_send`, `session_stop`, `session_list`, `coding_session_status`

For "let the model run councils and review work":

- `council_start`, `council_status`, `council_review`, `council_accept`, `council_reject`

For "let the model commission an ultrareview before merging":

- `ultrareview_start`, `ultrareview_status`

---

## Tool annotations

`clawo-mcp` advertises [tool annotations](https://modelcontextprotocol.io/specification/latest/server/tools#annotations) so hosts can prefer safer tools when reasoning:

| Annotation                        | Tools                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `readOnlyHint` + `idempotentHint` | `session_list`, `sessions_overview`, `coding_session_status`, `session_grep`, `session_inbox`, `coding_agents_list`, `team_list`, `msg_who`, `council_status`, `council_review`, `ultraplan_status`, `ultrareview_status`, `autoloop_status`, `autoloop_list`, `codex_goal_get`, `claude_goal_status`, `claude_agents_list`, `plugin_details`, `codex_models`, `codex_thread_list`, `fanout_status`, `workflow_status`, `workflow_list`, `ultraapp_list`, `ultraapp_get`, `ultraapp_status`, `engine_quota`, `engine_capabilities`                                                                                                         |
| `destructiveHint`                 | `session_stop`, `council_abort`, `council_accept`, `council_reject`, `autoloop_stop`, `project_purge`, `codex_interrupt`, `codex_rollback`, `fanout_abort`, `workflow_cancel`, `ultraapp_build_cancel`, `ultraapp_promote_version`, `ultraapp_stop_container`, `ultraapp_delete`, `session_rewind`                                                                                                                                                                                                                                                                                                                                         |
| `openWorldHint`                   | `session_start`, `session_send`, `session_handoff`, `team_send`, `session_send_to`, `session_deliver_inbox`, `msg_send`, `council_start`, `council_inject`, `ultraplan_start`, `ultrareview_start`, `autoloop_start`, `autoloop_chat`, `autoloop_resume`, `codex_resume`, `codex_review`, `codex_goal_set`, `codex_goal_resume`, `session_compact`, `session_command`, `session_aside`, `claude_goal_set`, `codex_steer`, `fanout_start`, `workflow_start`, `workflow_resume`, `workflow_approve`, `verify_run`, `ultraapp_new`, `ultraapp_answer`, `ultraapp_add_file`, `ultraapp_spec_edit`, `ultraapp_build_start`, `ultraapp_feedback` |
| none                              | `msg_inbox`, `autoloop_reset_agent`, `autoloop_rebind_role`, `codex_goal_pause`, `codex_goal_clear`, `session_update_tools`, `session_switch_model`, `claude_goal_clear`, `codex_fork`, `workflow_steer`, `workflow_forum`, `ultraapp_start_container`                                                                                                                                                                                                                                                                                                                                                                                     |

Every registered tool has an entry. A hint that is not set takes the MCP default — not read-only, destructive, open-world — so the tools in the last row are advertised at the defaults, and so is each unset hint in the other rows.

---

## Troubleshooting

**The host shows no tools after restart**

- Confirm `clawo-mcp` resolves on PATH: `which clawo-mcp`. If you used a non-global install, use the absolute path in `command`.
- Confirm the host logs (Hermes: `~/.hermes/logs/`, Claude Desktop: View → Open Logs Folder). Look for the `[clawo-mcp]` lines; a server that started prints `mcp server ready — exposing N of M tools over stdio`.

**Engine starts but fails with `command not found`**

- The underlying coding CLI (`claude`, `codex`, `agy`, etc.) is not on PATH in the host's subprocess environment. Either install globally, pass an explicit `PATH` in the host's `env` block, or point at the binary with `CLAUDE_BIN` / `CODEX_BIN` / `AGY_BIN` / `GROK_BIN` / `OPENCODE_BIN`.

**`401` / `auth` errors from a session**

- The corresponding API key is missing from the `env` block. Hosts do not inherit your shell environment.

**Tool list comes back empty**

- `CLAWO_MCP_TOOLS` filter is set to names that don't exist. Stderr prints a warning for each entry that names neither a tool nor a toolset, and, when nothing matched, one that lists every toolset and tool name; correct the filter from those, or drop it to expose everything.

**Port 18796 in use error**

- `clawo-mcp` does not bind it; this is only reachable via the OpenClaw plugin path or `clawo serve`. If you see this, something else (a stale `clawo` or an OpenClaw gateway) is running. `lsof -i :18796`.

---

## MCP vs OpenClaw plugin: when to use which

| Use case                                                                                                                              | Recommended form                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| You already run OpenClaw and want the tools available to every OpenClaw agent                                                         | OpenClaw plugin                                                                        |
| You want to drive coding agents from Hermes Agent, Claude Desktop, Cursor, Cline, Continue, Zed, Windsurf, Goose, or another MCP host | MCP server                                                                             |
| You want to call the orchestrator from a non-MCP custom runtime (Python, Go, …)                                                       | Standalone `clawo serve` HTTP API                                                      |
| You want an OpenAI-compatible client (a webchat, a gateway) to talk to a coding session                                               | `/v1/chat/completions` on `clawo serve` — see [`openai-compat.md`](./openai-compat.md) |
| You want an editor (Zed, JetBrains, Neovim, Emacs, VS Code) to use the orchestrator as its coding agent                               | ACP agent (`clawo acp`) — see [`acp.md`](./acp.md)                                     |

The same package supports all of these — they share the SessionManager, and the MCP server and the OpenClaw plugin share the tool definitions. Pick whichever entry point matches your host.
