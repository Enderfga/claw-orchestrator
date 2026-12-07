# Tools Reference

All 89 tools are registered as OpenClaw plugin tools and exposed over MCP by `clawo-mcp` (see [mcp.md](./mcp.md)). The embedded HTTP server covers a subset of them.

## Session Lifecycle (6)

### `session_start`

Start a persistent coding session with full CLI flag support. Most rows below are Claude Code CLI
flags and are ignored by engines without an equivalent; a row that names other engines says where
else the value applies.

| Parameter                            | Type                                                                                                                              | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                               | string                                                                                                                            | Session name (auto-generated if omitted)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `cwd`                                | string                                                                                                                            | Working directory                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `engine`                             | `'claude'` \| `'codex'` \| `'codex-app'` \| `'agy'` \| `'grok'` \| `'cursor'` \| `'opencode'` \| `'acp'` \| `'a2a'` \| `'custom'` | Engine to use (default: the configured default engine, `clawo config`; Claude Code out of the box). `agy` wraps Google Antigravity CLI. `grok` wraps xAI Grok Build and reports its own per-turn cost. `cursor` wraps Cursor Agent (`cursor-agent`; Cursor's model ids, `auto` by default). `opencode` wraps sst/opencode (pass model as `provider/model`). `acp` drives any Agent Client Protocol agent named by `acpAgent`. `a2a` drives a remote Agent2Agent (A2A 1.0) agent named by `a2aAgent`. Use `custom` with `customEngine` for any CLI. (`'gemini'` is still accepted for existing callers but is legacy — not version-tracked; use `agy` for Google.)                                                                                                                                                                                                                                |
| `model`                              | string                                                                                                                            | Model alias or full name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `claudeAccount`                      | string                                                                                                                            | Claude engine only. The Claude account to run under, by name from the server's `claude-accounts.json`, or `auto` for the first available account in its rotation. A session on an account in the rotation moves to the next one when it reaches its usage limit and continues the same conversation. Omit for the file's `default`, else the CLI's own login. See [multi-engine.md](./multi-engine.md#claude-accounts-and-rotation)                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `permissionMode`                     | string                                                                                                                            | `acceptEdits`, `bypassPermissions`, `plan`, `auto`, `manual`, `dontAsk` (`default` = legacy alias for `manual`). Defaults to the plugin's `defaultPermissionMode` (`acceptEdits`). On `acp`, `bypassPermissions`, `acceptEdits`, `auto` and `dontAsk` allow the agent's permission requests and the others reject them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `sandboxMode`                        | `'read-only'` \| `'workspace-write'` \| `'danger-full-access'`                                                                    | Sandbox policy. Codex supports all values (default `workspace-write`). `read-only` is also enforced on Claude → plan mode; Antigravity → its plan mode; OpenCode → a generated `clawo-readonly` agent denying `edit`/`bash`; Grok → its OS-enforced `--sandbox read-only` profile (refused for a project under the temp directory, on platforms without Seatbelt or Landlock, and when grok cannot apply it); Cursor → Ask mode (`--mode ask`) plus a `.cursor/cli.json` that denies writes and shell commands. On Cursor, `workspace-write` is Cursor's OS sandbox. A `custom` engine must map it via `permissionModes.plan` (run whatever `permissionMode` is), or the session refuses to start. The `acp` engine refuses `read-only`, because the agent runs its own tools; its permission requests are answered from `permissionMode`. Persisted across session resume.                      |
| `workspaceLock`                      | `'serialize'` \| `'off'`                                                                                                          | Whether the session's writing turns take turns with the other writing sessions in its workspace — one git work tree, or one directory outside git — so two agents never edit the same files at once. `serialize` (default): a writing turn waits for the one running there to end, first come first served, across every clawo process on the machine. Read-only sessions (`sandboxMode: 'read-only'`, or `permissionMode: 'plan'` on an engine with a plan mode) never wait; a session in a worktree of its own is a workspace of its own; an orchestrated session's executor works under its send's turn. `off`: the session's turns neither wait nor hold the workspace. See [sessions.md](./sessions.md#workspace-turns)                                                                                                                                                                     |
| `workspaceLockTimeoutMs`             | number                                                                                                                            | How long a writing turn waits for its workspace before its send fails, saying who holds it (default 3600000, one hour)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `allowedTools`                       | string[]                                                                                                                          | Tools to auto-approve                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `disallowedTools`                    | string[]                                                                                                                          | Tools to deny                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `tools`                              | string \| string[]                                                                                                                | Claude only. The built-in tool set (`--tools`): names such as `["Bash", "Edit", "Read"]`, `""` for none, or `"default"`. Under `restricted`, the command-running tools and `WebFetch` it names are kept                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `addDir`                             | string[]                                                                                                                          | Directories the session may use besides `cwd` (`--add-dir`). Claude Code, Codex, Antigravity and Cursor; a resumed Codex thread keeps the directories its first turn opened, and `codex-app` adds them as writable roots of a `workspace-write` session. Grok passes them on a new conversation only, and grok 1.0.92 refuses a headless turn that names one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `instructionDirs`                    | string[]                                                                                                                          | Claude Code only (`--instruction-dirs`): directories whose instruction files (CLAUDE.md, rules) the session loads, as it loads the project's; each is also added as a directory the session may use (`--add-dir`). Absolute, or relative to `cwd`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `maxTurns`                           | number                                                                                                                            | Max agent loop turns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `maxBudgetUsd`                       | number                                                                                                                            | Max API spend (USD). Enforced by the runtime on every engine: once the session's cumulative cost — with that of its executor and the agents it delegated to — reaches the cap, every further turn is refused before it runs: a send, an engine command that starts a turn, a side question, a compaction, a schema retry. See [observability.md](observability.md) for the accuracy caveat on engines that estimate token counts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `autoCompactPercent`                 | number                                                                                                                            | Compact the conversation before a send once `contextPercent` reaches this value (1–99). Off by default. For long-lived sessions, where cost grows with context size; survives a server restart. A failed compaction does not block the send.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `turnCommand`                        | string                                                                                                                            | An engine command every message of the session goes through, e.g. `/boost` or `/teamwork` on Antigravity, `/best-of-n` on Cursor. A message that is itself a command (it starts with `/`) is sent as it is. On Codex (`codex`, `codex-app`) it is `/plan` or a skill's name. Refused at start on an engine whose sessions take no commands (a `custom` engine without `commandStyle: 'text'`) and on Antigravity beside `disableSlashCommands`, and on `acp` at the first send when the agent's command list lacks it; `session_command list` shows what an engine has                                                                                                                                                                                                                                                                                                                           |
| `executor`                           | string \| object                                                                                                                  | Orchestrate the session: its own model talks with you and plans, and an executor — a session of its own, on any engine, named `<name>-executor` — does the work in the same directory. `"codex"`, `"codex:gpt-5.5"`, `"acp:<preset>"`, `"custom:<preset>"`, or `{ engine, model?, effort?, permissionMode?, sandboxMode?, turnCommand?, acpAgent?, a2aAgent?, customEngine?, maxRounds?, fallbackEngines? }` (`maxRounds`: rounds of executor tasks per message, default 3, at most 10; `fallbackEngines`: the executor's own, as on a session). The planner reads but does not change the workspace: read-only, `permissionMode: 'dontAsk'` on Claude Code, `'plan'` on an ACP agent, unless `sandboxMode` or `permissionMode` is given. Refused with `jsonSchema` or `worktree`. See [sessions.md](./sessions.md#orchestrated-sessions)                                                        |
| `delegation`                         | boolean \| object                                                                                                                 | Let the session's agent hand work to other engines itself, mid-turn: it gets clawo's delegation tools (`delegate`, `delegate_wait`, `delegate_send`, `delegate_list`, `delegate_stop`) on an MCP server added for the session. Each agent it starts is a session of its own (`<name>-d<n>`, or the name the agent gives it) in the same directory with the session's permissions — a read-only session's agents are read-only — which keeps its conversation and stops with the session; `maxBudgetUsd` covers the whole tree. `true`, or `{ engines?, maxDepth?, maxChildren? }` (the engines an agent may run on, all when absent; levels of delegation, default 2, at most 5; agents at a time, default 4, at most 16). Refused at start on an engine that takes no MCP servers, on a read-only Cursor or OpenCode session, and with `worktree`. See [sessions.md](./sessions.md#delegation)  |
| `messaging`                          | boolean \| object                                                                                                                 | The standing forum ([inbox.md](./inbox.md)): a plain session is on it by default, so other agents — sessions of any clawo process, interactive agents in terminals, remote agents — can message it and it can answer. `false`: not on it. `{"tools": true}`: its agent also gets `msg_send`, `msg_inbox` and `msg_who` on an MCP server of its own (engines that take MCP servers)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `swarm`                              | boolean \| object                                                                                                                 | Make the session the coordinator of a swarm: it adds workers on any engines, which work on one task and talk on one board; clawo hands each the posts that name it and starts its turns, so engines with no swarm of their own take part. The coordinator writes `<swarm-add name engine workspace>brief</swarm-add>`, `<swarm-post to>`, `<swarm-land name/>`, `<swarm-kill name/>` and `<swarm-done>summary</swarm-done>` blocks; workers post with `<swarm-post>`. An author works in a git worktree of its own and is landed by merge. `true`, or `{ engines?, maxWorkers?, maxTurns?, turnTimeoutMs?, unattended? }` (default 4 workers, 200 turns, 30-minute turns). `maxBudgetUsd` covers every worker. Not a `clawo config` default; refused with `delegation`, `executor`, `worktree` and `jsonSchema`. See [sessions.md](./sessions.md#swarm)                                          |
| `fallbackEngines`                    | string[]                                                                                                                          | Engines to go on on, in order, when a turn hits a usage or rate limit: `"engine"`, `"engine:model"`, `"acp:<preset>"`, `"custom:<preset>"`, `"a2a:<preset                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | url>"`. After Claude Code's own accounts, the session moves to the next engine under the same name and directory, with the conversation carried over as the handoff record, and the message is sent again — at most once per engine; when every engine is spent the send fails with the last limit. An engine left is set aside until its limit lifts (its reset time, or an hour). A read-only session stays read-only on the engine it moves to. An engine that could never take the session (its `mcpServers`, its `delegation`) fails the start, as does a list with `worktree`. See [sessions.md](./sessions.md#going-on-on-another-engine-at-a-usage-limit) |
| `orchestratorRoles`                  | object                                                                                                                            | Antigravity only: `{ planner?, executor? }`, the two models of agy's Orchestrator, as ids from `agy models` (`gemini-4-neon-high`; a family without its effort is read as `-high`) or their labels. Passed in `--settings` for this session; the session runs on `gemini-pro-orchestrator` unless its model is another orchestrator. A model agy does not list fails the start; agy runs its default in place of an executor it does not take, and `coding_session_status` says what ran (`stats.orchestratorRoles`)                                                                                                                                                                                                                                                                                                                                                                             |
| `systemPrompt`                       | string                                                                                                                            | Replace system prompt                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `appendSystemPrompt`                 | string                                                                                                                            | Append custom instructions to the system prompt. Claude Code and Grok take it natively; Codex, Antigravity and OpenCode have no such flag and receive it at the top of the first message of a conversation. ACP has no system-prompt channel: an `acp` session puts `systemPrompt` and `appendSystemPrompt` at the top of the first message of a new session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `agents`                             | object                                                                                                                            | Custom sub-agents JSON                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `agent`                              | string                                                                                                                            | Default agent to use                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `bare`                               | boolean                                                                                                                           | Skip hooks, LSP, auto-memory, CLAUDE.md                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `worktree`                           | string \| boolean                                                                                                                 | Run in git worktree                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `fallbackModel`                      | string \| string[]                                                                                                                | Fallback model(s) when the primary is overloaded; an array is tried in order                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `resumeSessionId`                    | string                                                                                                                            | Resume an earlier conversation by the engine's own id: a Claude Code session id, a Codex or `codex-app` thread id, an Antigravity conversation id, a Grok or OpenCode session id, an ACP agent's session id, an A2A agent's context id, or a custom engine's id when its config maps a resume flag                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `jsonSchema`                         | string                                                                                                                            | JSON Schema for structured output on every engine: inline JSON, or the path of a file holding it (relative to `cwd`); a schema that is not JSON or not a usable schema fails the start. Claude Code, Antigravity and Grok take it as `--json-schema`, Codex as `--output-schema` (a temp file, Codex 0.132+), `codex-app` as each turn's `outputSchema`; on every other engine the message asks for one JSON value conforming to it. Each reply is read and validated either way: `session_send` returns the value as `structuredOutput`, and a reply that does not conform is sent back once with the validation error. See `session_send`.                                                                                                                                                                                                                                                     |
| `mcpConfig`                          | string \| string[]                                                                                                                | MCP server config file(s)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `mcpServers`                         | object                                                                                                                            | MCP servers for this session, by name: `{ command, args?, env? }` (stdio) or `{ url, headers?, transport?: 'http' \| 'sse' }` (remote). Given to the engine for this session only, beside the user's own MCP configuration and never written into it, with their tools approved; read-only, Claude Code and Codex run only the tools a server marks read-only, Cursor and OpenCode 2 none. Claude Code, Codex and codex-app, Cursor, OpenCode and ACP agents take them (no SSE on Codex and OpenCode; an ACP agent, what its `mcpCapabilities` list); agy, grok, custom engines and A2A agents refuse the session, and the `agy-acp` and `grok` ACP presets take them. Codex and OpenCode 1 refuse a name their own configuration already has, since they would merge the two. Checked at start; a defaults-file set applies like any field. See [multi-engine.md](./multi-engine.md) per engine |
| `settings`                           | string                                                                                                                            | Settings.json path or inline JSON, for this session only. Claude Code and Antigravity (`agy --settings`, which validates its keys) take it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `pluginUrl`                          | string \| string[]                                                                                                                | Claude only. Plugin `.zip` URL(s) fetched for this session only (`--plugin-url`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ultracode`                          | boolean                                                                                                                           | Claude only. Enable "ultracode" / dynamic workflows — Claude plans a JS orchestration script per substantive task and fans out to subagents. Injected as the `ultracode:true` settings key (merged into `settings`). The workflow runs in the background: `session_send` returns at launch, and the completion turn is not returned by a later send (see [sessions.md](./sessions.md#ultracode-claude-dynamic-workflows)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `fastMode`                           | boolean                                                                                                                           | Claude Code only. Fast mode for this session, as the `fastMode` settings key merged into `--settings`; a headless session is refused fast mode without it. The account and model must allow it; `fastModeState` in `coding_session_status` says what the CLI made of it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `advisor`                            | string                                                                                                                            | Claude Code only (`--advisor`). The advisor model the session consults at key moments (e.g. `opus`), for this session only. The CLI does not use an advisor less capable than the main model                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `outputStyle`                        | string                                                                                                                            | Claude Code only. The output style (e.g. `Concise`, `Explanatory`), set through `--settings` for this session only; nothing is written to the project                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `noSessionPersistence`               | boolean                                                                                                                           | Do not save session to disk — both the engine's own transcript and this orchestrator's resume registry, so a later start under the same name does not reattach                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `launcher`                           | string[]                                                                                                                          | Argv prefix every engine process of the session runs under, e.g. a sandbox wrapper: `["/opt/sandbox.sh", "task"]`. Any engine; it runs with your authority, like a contract command check. See [Multi-Engine: Running an engine under a launcher](./multi-engine.md#running-an-engine-under-a-launcher)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ignoreUserConfig`                   | boolean                                                                                                                           | Codex only. Run without loading `$CODEX_HOME/config.toml`, so an orchestrated run is decided by what the caller passed rather than by the machine's own Codex config — notably a `model = …` line in that file, which otherwise picks the model while the ledger records this engine's default. Auth still resolves from `CODEX_HOME`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `codexProfile`                       | string                                                                                                                            | Codex only. Named profile from `~/.codex/config.toml`, passed as `codex exec --profile`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `restricted`                         | boolean                                                                                                                           | Claude Code only. Restricted mode (`--restricted`): the CLI removes the built-in tools that run commands or code — Bash, PowerShell, the REPL — plus `WebFetch` unless `tools` names them, and ignores user, project and local settings files. Separate from `sandboxMode: 'read-only'`: that maps to plan mode, which holds on its own, while this makes the shell absent rather than refused. It also drops the caller's CLAUDE.md and hooks, so it is never switched on implicitly.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `sessionName`                        | string                                                                                                                            | The engine's own name for the conversation: Claude Code `-n` (so `--resume <name>` finds it), OpenCode `--title` (defaults to the session name there)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `strictMcpConfig`                    | boolean                                                                                                                           | Claude Code only (`--strict-mcp-config`). Use only the MCP servers in `mcpConfig` and `mcpServers`; without it a session also gets every MCP server of the user's and the project's configuration, and with it and neither, none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `settingSources`                     | (`'user'` \| `'project'` \| `'local'`)[]                                                                                          | Claude Code only (`--setting-sources`). The settings files to load. Leaving out `user` drops the user's model, permission mode, plugins, MCP servers and env from the session; `settings` still applies. Empty loads none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `systemPromptSnapshot`               | `'on'` \| `'off'`                                                                                                                 | Claude Code only (`--system-prompt-snapshot`). With `on`, the CLI's default except under `bare`, a conversation's system prompt is recorded on its first request and reused through resumes until compaction; `off` renders it on each request, so a resume with a different `appendSystemPrompt` takes effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `pluginDir`                          | string \| string[]                                                                                                                | Claude Code and Cursor (`--plugin-dir`, one per entry). Local plugin directories for this session only, in the format of the engine they are for; Claude Code also takes `.zip` files. A plugin can carry hooks and MCP servers, so this runs code, like `settings`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `autoCompactWindow`                  | `'auto'` \| number                                                                                                                | Claude Code (`--autocompact`) and Antigravity (`AGY_CLI_AUTO_COMPACT_OVERRIDE`). The CLI's own compaction window, `auto` or at least 100000 tokens. It applies within a turn, unlike `autoCompactPercent`, which compacts between turns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `appendSubagentSystemPrompt`         | string                                                                                                                            | Claude Code only (`--append-subagent-system-prompt`). Standing instructions for the subagents the session starts, which `appendSystemPrompt` does not reach                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `disableSlashCommands`               | boolean                                                                                                                           | Claude Code, Antigravity and Grok (`--disable-slash-commands`; Grok `--verbatim`). Messages go to the model as text, without expanding skills or slash commands. On Claude Code it also removes `/compact`, so `autoCompactPercent` cannot compact the session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `trustProject`                       | boolean                                                                                                                           | Grok only (`--trust`). Trust the working directory, loading its AGENTS.md, skills, MCP servers and hooks, which headless grok otherwise leaves out. The hooks run commands, so it is never switched on implicitly                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `codexConfig`                        | object                                                                                                                            | `codex` and `codex-app`. Config overrides, `{ key: value }`, each passed as `-c key=value` (TOML: a string is quoted, a number or boolean is not) or in the thread's `config`. `sandbox_mode`, `approval_policy`, `approvals_reviewer` and `model_reasoning_effort` are refused, since the wrapper sets them. Like `launcher`, an override such as `notify` or `mcp_servers` can run commands                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `codexFeatures`                      | `{ enable?: string[], disable?: string[] }`                                                                                       | `codex` and `codex-app` (`--enable` / `--disable`). Features to turn on or off for the session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ignoreRules`                        | boolean                                                                                                                           | `codex` only (`--ignore-rules`). Do not load the execpolicy `.rules` files; the app-server has no such flag, so `codex-app` refuses it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `betas`                              | string \| string[]                                                                                                                | Custom beta headers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `enableAgentTeams`                   | boolean                                                                                                                           | Enable experimental agent teams                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `enableAutoMode`                     | boolean                                                                                                                           | Enable auto permission mode                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `customEngine`                       | object \| string                                                                                                                  | Custom engine config (required when `engine='custom'`), or the id of a bundled preset (`clawo engines` lists them). See [Multi-Engine: Custom Engine](./multi-engine.md#custom-engine-engine-custom).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `acpAgent`                           | string \| object                                                                                                                  | The ACP agent (required when `engine='acp'`): a bundled preset id (`agy-acp`, `cursor`, `grok`, `kimi-code`, `dsh`), or, from a local caller only, `{ name, command, commandEnv?, args?, env?, contextWindow?, pricing?, extension? }`. Fan-out, council and workflow agent specs take a preset id in the same field, and `session_handoff` takes either form. Autoloop and ultrareview refuse `acp`. See [Multi-Engine: ACP agents](./multi-engine.md#acp-agents-engine-acp).                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `a2aAgent`                           | string \| object                                                                                                                  | The A2A agent (required when `engine='a2a'`): its URL (its token from `CLAWO_A2A_TOKEN_<HOST>[_<PORT>]` on the orchestrator host), a bundled preset id, or, from a local caller only, `{ url, name?, tokenEnv?, skill?, session?, contextWindow?, pricing?, interfaceOrigins? }`. Fan-out, council and workflow agent specs, goals and executors take a preset id or URL in the same field, and `session_handoff` takes any form. Autoloop and ultrareview refuse `a2a`. See [a2a.md](./a2a.md#the-a2a-engine).                                                                                                                                                                                                                                                                                                                                                                                  |
| `acpMode`                            | string                                                                                                                            | `acp` only: the session mode to start in, by the id or name the agent lists (`session/set_mode`, or the agent's `mode` config option), e.g. `plan` or `accept-edits` on `agy-acp`, `ask` on `cursor`. Refused at start when the agent offers no such mode. `session_command run mode [<mode>]` lists and switches modes later; `stats.acpMode` is the current one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `crossSessionInbound`                | string                                                                                                                            | `accept` / `hold` / `refuse` — policy for peer messages from other Claude Code sessions on this machine (Claude engine). Delivered as a settings key; there is no CLI flag. Without it the CLI holds messages whose two sides run different permission modes, which is the usual orchestrated-session-to-human-terminal case                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `includeHookEvents`                  | boolean                                                                                                                           | Stream hook lifecycle events. Claude Code (`--include-hook-events`): PreToolUse/PostToolUse as `system` events. `codex-app`: the app-server's `hook/started` and `hook/completed` notifications, as `hook` events                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `forwardSubagentText`                | boolean                                                                                                                           | Forward subagent text and thinking into the output stream (Claude engine, CLI 2.1.211+). Without it the parent stream stays quiet while a subagent works                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `chrome`                             | boolean                                                                                                                           | Let the session use the user's Chrome through the Claude in Chrome extension, acting with that browser's sign-ins (Claude engine, `--chrome`). Off by default. Needs Chrome running with the extension and a claude.ai login; survives a server restart                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `permissionPromptTool`               | string                                                                                                                            | MCP tool name to delegate permission prompts to (non-interactive use). When omitted, the session runs with `--permission-prompts none`: a prompt nobody could answer is denied rather than left waiting until the turn timeout.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `excludeDynamicSystemPromptSections` | boolean                                                                                                                           | Move cwd/env/git context from system prompt to user message for better prompt cache hits; auto-enabled with `bare: true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `enablePromptCaching1H`              | boolean                                                                                                                           | Enable 1-hour prompt cache TTL (vs default 5-min); auto-enabled with `bare: true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `debug`                              | string \| string[]                                                                                                                | Debug categories to enable (e.g. `"api,mcp"` or `["api", "mcp"]`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `debugFile`                          | string                                                                                                                            | File path to write debug output to                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `fromPr`                             | string                                                                                                                            | Resume a session linked to a GitHub PR number or URL                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `channels`                           | string \| string[]                                                                                                                | MCP channel subscription spec (research preview)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `dangerouslyLoadDevelopmentChannels` | string \| string[]                                                                                                                | Development MCP channel subscriptions (research preview)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `forkSubagent`                       | boolean                                                                                                                           | Fork subagent for non-interactive sessions (sets `CLAUDE_CODE_FORK_SUBAGENT=1`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `enableToolSearch`                   | boolean                                                                                                                           | Enable Vertex AI tool search (sets `ENABLE_TOOL_SEARCH=1`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `otelLogUserPrompts`                 | boolean                                                                                                                           | OpenTelemetry: log user prompts (sets `OTEL_LOG_USER_PROMPTS=1`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `otelLogRawApiBodies`                | boolean                                                                                                                           | OpenTelemetry: log raw API request/response bodies (sets `OTEL_LOG_RAW_API_BODIES=1`); debug only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `bedrockServiceTier`                 | `'default'` \| `'flex'` \| `'priority'`                                                                                           | AWS Bedrock service tier (sets `ANTHROPIC_BEDROCK_SERVICE_TIER`); only effective when routing through Bedrock                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `effort`                             | `'low'` \| `'medium'` \| `'high'` \| `'xhigh'` \| `'max'` \| `'ultra'` \| `'auto'`                                                | Reasoning effort level. Engines do not share one ladder: Claude Code takes up to `max` (`--effort`; `ultra` is sent as `max`), Codex (`codex`, `codex-app`) adds `ultra`, Grok stops at `xhigh`, Antigravity at `high`, Cursor writes it into the model id (`<model>-<effort>`, or the nearest lower effort Cursor lists for that model; the `auto` model is left as it is), and OpenCode forwards the level to its provider unvalidated. A level above an engine's ceiling clamps rather than being dropped. `auto` leaves the level to the engine. `acp` sets it through the agent's thought-level config option (agy-acp, grok) and refuses a level the agent does not offer, or any level on an agent with no such option.                                                                                                                                                                   |

### `session_send`

Send a message and get the response.

| Parameter | Type     | Required | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------- | -------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`    | string   | yes      | Session name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `message` | string   | yes      | Message to send                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `effort`  | string   |          | Effort for this message: `low` … `ultra` (no `auto`). Claude Code, `codex`, `codex-app`, Antigravity, Grok, Cursor and OpenCode pass it to the engine for this turn (Claude Code sets it in place and puts the session's back after the turn); `acp` sets the agent's thought level for the turn and puts it back after (clamped to the nearest level the agent offers; not passed to an agent with none); a persistent custom engine prefixes the message with `ultrathink` for `high` and `max`; an A2A agent is sent it in clawo's session extension, and one without the extension refuses the message. Other engines ignore it                                                                   |
| `plan`    | boolean  |          | Ask for a plan only, for this turn. Claude Code, `codex-app`, Antigravity, Grok, Cursor, OpenCode and `acp` (the agent's `plan` mode, where it offers one) run the turn in their plan mode and go back to the session's after it; `codex` and persistent custom engines prefix the message with a plan-only instruction, the permission mode unchanged (to enforce read-only there, start the session with `sandboxMode: 'read-only'`). An A2A agent whose card declares clawo's session extension is sent `plan` in it. On every other engine (an ACP agent with no plan mode, a one-shot custom engine, an A2A agent without the extension) clawo puts the same instruction in front of the message |
| `images`  | string[] |          | Images to attach to this message: absolute paths of PNG, JPEG, GIF or WebP files of at most 20 MB, under the session's directory, an `addDir` entry, or the temp directory (symlinks are judged by where they point). Taken by Claude Code, `codex`, `codex-app`, Grok, OpenCode, Cursor and an A2A agent whose card takes their type; any other engine refuses the message rather than send it without them                                                                                                                                                                                                                                                                                          |
| `model`   | string   |          | The model for this message only; the session's own model is unchanged. Taken by Claude Code (a Claude model, and not on a session that runs another provider's model), `codex`, `codex-app`, Antigravity, Grok, Cursor, OpenCode and `acp` (a model the agent offers, by its own name, set for the turn and put back after it); refused before the turn on any other engine (switch the session with `session_switch_model` there)                                                                                                                                                                                                                                                                    |
| `timeout` | number   |          | Timeout in ms (default 300000)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `stream`  | boolean  |          | Also return the text chunks, in the order they arrived, as `chunks[]` on the result. The turn reaches the caller as it runs whatever this says: as MCP progress notifications when the call carries a `progressToken`, as partial results on a host that takes them (OpenClaw's `onUpdate`)                                                                                                                                                                                                                                                                                                                                                                                                           |

Returns `{ ok, output, sessionId, error?, usage, permissionDenials?, images?, videos?, localCommand?, orchestration?, failovers?, workspaceWaitMs?, structuredOutput?, structuredOutputError?, chunks? }`.
`failovers` lists the engines the send moved the session to on usage limits (`fallbackEngines`), in order:
`[{ from, to, at, reason, resetsAt? }]`, `reason` being the engine's own words and `resetsAt` when its limit
lifts, if it said; `output` is the answer of the engine that took the turn, and `usage` covers the refused
turns as well.
`workspaceWaitMs` is how long the turn waited for another session's writing turn in its workspace, present only when it
waited ([sessions.md](./sessions.md#workspace-turns)); a wait that outlives `workspaceLockTimeoutMs`, or that
`session_interrupt` calls off, fails the send before the turn starts.
On a session with `jsonSchema`, `structuredOutput` is the value the reply carries — the engine's
`structured_output` where it reports one, else the first JSON value in the reply (the whole reply, a fenced block,
or a `{…}`/`[…]` span) that conforms — and `structuredOutputError` says why there is none (`the reply holds no JSON
value`, or the validation error). A reply that does not conform is answered in the same send with one more turn
carrying the validation error and the schema; `output` is then the second reply, and `usage` and the ledger row
cover both turns. A turn that failed (`error`), a command (`/name`), a `plan` send and an orchestrated session's inner
turns are not read for a value.
On an orchestrated session (`executor`), `output` is the planner's answer, `usage` covers every turn of the send, the
executor's included, and `orchestration` is `{ executor, rounds, tasks: [{ task, ok, output, error? }], stoppedAtMaxRounds? }`.
`localCommand: true` marks an answer the engine gave itself, an info command that ran no model: it is not
a turn, so it has no run-ledger row and is not carried by a handoff. A turn that failed
has `ok: false` and `error` set: the engine reported an error result, or its process exited before the turn
finished (`the claude process exited with code 1 before the turn finished`), in which case `output` keeps
whatever it had streamed. `usage` is
`{ tokensIn, tokensOut, costUsd }` for this turn alone — what it added to the session's running totals, which
`coding_session_status` reports. `permissionDenials` lists the tool
calls the engine refused during the turn — `[{ toolName, toolUseId?, input? }]` — and is present only
when there was at least one. Check it even when `error` is absent: a turn whose tool calls were all
denied still ends as a success. See [sessions.md](./sessions.md) on what "succeeded" does and does
not mean. `images` lists the images the engine generated in this turn as `{ path, revisedPrompt? }`,
with `path` a file on the machine running the orchestrator, and `videos` the videos (MP4) the same way;
each is present only when there was at least one. Codex (`codex` and `codex-app`) generates images when
asked for one (an animated GIF with `codexFeatures: { enable: ['image_generation_animation'] }`); grok and
Cursor generate images and videos (on the unified Grok CLI, also through the `grok` and `cursor` ACP
presets), when the account has them. `revisedPrompt` is the prompt the engine's tool was given. The reply
may name copies of the files; these lists are the files the tools saved.

While the turn runs, a call that carries a `progressToken` gets one MCP `notifications/progress` per event of the
turn: a piece of reply text, a tool call starting or ending, the executor's text on an orchestrated session
([mcp.md](./mcp.md#progress-notifications)). The result is the same as without the token. Over HTTP,
`POST /session/send` with `"stream": true` answers with the same events as Server-Sent Events, ending in this
result; `clawo session-send --stream` prints them. See [sessions.md](./sessions.md#streaming-a-turn).

### `session_handoff`

Continue a session's conversation on another engine — or the same engine with another model. Starts
a new session in the source's working directory and carries the conversation into it; the source
keeps running untouched.

| Parameter      | Type             | Required | Description                                                                        |
| -------------- | ---------------- | -------- | ---------------------------------------------------------------------------------- |
| `name`         | string           | yes      | The session to hand off from                                                       |
| `engine`       | string           | yes      | Engine for the new session. May be the same engine with a different model          |
| `model`        | string           |          | Model for the new session (default: the engine's default)                          |
| `newName`      | string           |          | Name for the new session (default `<name>-<engine>`)                               |
| `message`      | string           |          | Send this now and return the reply; otherwise the history waits for `session_send` |
| `maxChars`     | number           |          | Cap on the carried history, in characters (default 240000, minimum 4000)           |
| `acpAgent`     | string \| object |          | With `engine: 'acp'`: the agent to start, as in `session_start`                    |
| `a2aAgent`     | string \| object |          | With `engine: 'a2a'`: the agent, as in `session_start`                             |
| `customEngine` | object \| string |          | As in `session_start`, when `engine` is `custom`                                   |

Returns `{ ok, name, engine, from: { name, engine }, carried: { turns, omitted, chars }, result? }`.
`result` is the send result of `message`, when one was given. See [sessions.md](./sessions.md) for
what carries across, what does not, and what is kept when the conversation is too long to send whole.
The new session takes messages under its own name, and the session forum records the handoff (an
`INFO` post that is delivered to nobody).

### `session_stop`

Graceful shutdown (SIGTERM, then SIGKILL after 3s). The session is also removed from the resume
registry and its inbox is cleared, so a later `session_start` under the same name begins a new
conversation with no messages left over from the old one.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `name`    | string | yes      |

### `session_list`

List all active and persisted sessions. No parameters.

### `sessions_overview`

Dashboard view: all sessions with ready/busy/paused state, cost, context %, last activity. No parameters.

---

## Session Operations (9)

### `coding_session_status`

Detailed status: the `session_list` entry (`costUsd`, `budgetUsd`, `budgetExhausted`, …) plus the engine's `stats` — turns, tokens, cost, context %, tool calls, start time, last activity. (Prefixed to avoid clashing with OpenClaw's built-in `session_status`.)

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `name`    | string | yes      |

**Returned stats fields** (selected):

| Field               | Type                | Description                                                                                                        |
| ------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `retries`           | number              | API retries during this session, from Claude Code's `system/api_retry` events (always 0 on other engines)          |
| `lastRetryError`    | string \| undefined | Category of the most recent retry (e.g. `overloaded`, `rate_limit`), or its HTTP status when no category was given |
| `fastModeState`     | string \| undefined | Claude Code: fast mode as the CLI last reported it (`on`, `off`, `cooldown`)                                       |
| `compactions`       | number \| undefined | Claude Code: compactions the CLI reported, manual and its own within a turn                                        |
| `orchestratorRoles` | object \| undefined | Antigravity: the models the last Orchestrator turn planned and executed on, read from agy's transcript             |

Beside `stats`:

| Field              | Type   | Description                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contextBreakdown` | object | `{ totalTokens, windowTokens?, categories?: [{ name, tokens }] }`, the context as the engine breaks it down; present only on an engine that gives one: Claude Code (by category, from `get_context_usage`), `codex` and `codex-app` (the last request's prompt against the window, no categories)                                                                   |
| `engineTurns`      | array  | The last five turns the engine started itself (a `/loop` tick, a scheduled wakeup, a background workflow reporting back), oldest first: `{ at, text, ok, tokensIn, tokensOut, costUsd }`, `text` being the last 2,000 characters of the reply. Present once there was one. See [sessions.md](./sessions.md#turns-the-engine-starts-itself)                          |
| `executor`         | object | An orchestrated session: `{ session, engine, model?, costUsd? }` of its executor, `costUsd` being what the executor has spent                                                                                                                                                                                                                                       |
| `delegates`        | array  | A delegating session: `[{ agent, session, engine, model?, running, costUsd }]` of the agents it has now, `costUsd` covering each agent's own agents                                                                                                                                                                                                                 |
| `delegatedBy`      | string | An agent another session delegated to: that session                                                                                                                                                                                                                                                                                                                 |
| `swarm`            | object | A coordinator: its swarm — `{ id, board, state, reason?, summary?, paused?, turns, maxTurns, posts, lastPost?, members: [{ name, session, engine, model?, state, workspace, cwd, branch?, landed?, readOnly, pending, turns, lastError?, limitedUntil? }], createdAt, endedAt? }`; the last one it led when none is running. See [sessions.md](./sessions.md#swarm) |
| `swarmOf`          | string | A swarm's worker: the coordinator's session                                                                                                                                                                                                                                                                                                                         |
| `executorOf`       | string | An executor session: the orchestrated session it works for                                                                                                                                                                                                                                                                                                          |
| `failovers`        | array  | The engines the session moved between on usage limits, oldest first (at most 20): `{ from, to, at, reason, resetsAt? }`. Present once it moved. After a move `engine` is the new engine, and `stats` and `costUsd` add up every engine the session ran on                                                                                                           |
| `workspace`        | object | Once a writing turn has resolved it: `{ path, holders: [{ session, kind, since, pid, local }], waiting, waitingSince? }`, who holds the workspace now, how many turns wait for it, and since when this session's turn has waited ([sessions.md](./sessions.md#workspace-turns))                                                                                     |

### `session_grep`

Case-insensitive regex search over the session's in-memory event history, which keeps the 100 most
recent events.

| Parameter | Type   | Required | Description              |
| --------- | ------ | -------- | ------------------------ |
| `name`    | string | yes      | Session name             |
| `pattern` | string | yes      | Regex pattern            |
| `limit`   | number |          | Max results (default 50) |

### `session_compact`

Reclaim context window by compacting the conversation, after any message in flight. It returns when the
compaction is done, on an engine that compacts in the background too.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `name`    | string | yes      |
| `summary` | string |          |

Returns `{ ok, trigger, preTokens?, postTokens?, summaryTokens?, note? }`, with the token counts before and after
where the engine reports them. `trigger` is `manual` when the engine compacted.

Engines: Claude Code (`/compact`; `ok: false` with the CLI's reply when it compacted nothing), `codex` and
`codex-app` (`thread/compact/start`, on a short-lived app-server for `codex`), Antigravity (its `/compact`;
`postTokens` is an estimate until the next turn measures it), Grok (`ok` only when the context `/session-info`
reports has shrunk), OpenCode 2 (its server's compaction), and a persistent custom engine (`/compact` as a
message, no token counts). Only Claude Code and the custom engine send `summary`; the others compact with their
own prompt.

Cursor, OpenCode 1 and `acp` cannot compact: there clawo does it (`trigger: 'fallback'`). One turn asks the
session for a summary of the conversation (the task, decisions, what was done, the current state, what is left;
`summary` is added to that request as instructions), the session then leaves its conversation — a new Cursor
chat, a new OpenCode session (an ephemeral one deletes the old one, as on stop), a new ACP session on the same
agent process — and the next send starts that new conversation with the summary in front of its message. The
resume id the session persists is the old conversation's until that send. `preTokens` is the context the engine
last reported, `summaryTokens` the summary turn's output tokens; the new conversation's size is known after its
first turn. The summary turn has a run-ledger row (`nodeKind: 'compaction'`). A failed summary turn returns
`ok: false` and leaves the conversation as it was; before a first turn, or while a handed-off conversation has
not been sent, there is nothing to compact (`ok: true` and a `note`). A one-shot custom engine starts every send
without the conversation before it, so it has nothing to compact either (`ok: true`, `trigger: 'fallback'`, a
`note`). `autoCompactPercent` uses the same fallback.

### `session_update_tools`

Update tool permissions at runtime. Restarts the engine with `--resume`, under the same session: its
spend, turns, conversation record and fallback state stay. Refused while a turn is in flight.

| Parameter         | Type     | Description                                                                        |
| ----------------- | -------- | ---------------------------------------------------------------------------------- |
| `name`            | string   | Session name                                                                       |
| `allowedTools`    | string[] | New allowed tools (replaces or merges)                                             |
| `disallowedTools` | string[] | New disallowed tools                                                               |
| `removeTools`     | string[] | Tools to remove from lists                                                         |
| `merge`           | boolean  | Merge with existing (default: replace — both lists, so a list you omit is cleared) |

### `session_switch_model`

Hot-swap model mid-conversation; refused while a turn is in flight. In place where the engine can
(`live: true`: no restart, nothing reloaded); otherwise the engine restarts with `--resume`
(`live: false`, `restarted: true`), keeping the session's spend, turns and conversation record.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `name`    | string | yes      |
| `model`   | string | yes      |

Returns the session's `session_list` entry with `live` and `restarted`. In place on Claude Code (`set_model`; a
model of another provider, which runs through the proxy, restarts the session), `codex-app`
(`thread/settings/update`), and the engines that start a process per send (`codex`, Antigravity, Grok, Cursor,
OpenCode), where the next process takes the model, and `acp` (the agent's `model` config option, or `session/set_model`; a model the agent does not offer is refused, naming those it does). Custom engines restart.

### `session_command`

List or run a session's engine commands: slash commands, skills, custom commands, and engine RPCs (review,
init, boost, …). What a command does is the engine's; [multi-engine.md](./multi-engine.md) lists each
engine's.

| Parameter | Type                | Required | Description                                 |
| --------- | ------------------- | -------- | ------------------------------------------- |
| `name`    | string              | yes      | Session name                                |
| `action`  | `'list'` \| `'run'` | yes      | List the commands, or run one               |
| `command` | string              |          | `run`: the command, with or without its `/` |
| `args`    | string              |          | `run`: its arguments, as one string         |
| `timeout` | number              |          | `run`: timeout in ms (default 300000)       |

`list` returns `{ ok, commands: [{ name, description?, source, args?, startsTurn, needsHuman? }] }`,
`source` being `builtin`, `skill`, `custom`, `plugin` or `rpc`. `run` returns
`{ ok, name, text, data?, startedTurn, error? }`. A command that starts a turn waits for the message in flight
and has a run-ledger row like a send; one the engine lists as answering without a turn (`startsTurn: false`)
runs at once. On an engine whose messages take commands and that has no command call of its own, `run` sends
`/<command> <args>` as a message. A command the engine lists as `needsHuman` is refused, and so is every
command on an engine whose sessions take none (`running engine commands is not supported on <engine>`). A name
the engine's listing does not have is refused too (`there is no command /<name> …`) once that listing has been read
in full: sent as `/<name>`, the engine would pass it to the model as a message. `session_send` sends such text as
a message.

Engines: Claude Code (the CLI's `initialize` listing, plus control requests offered as `rpc` commands that run
beside a turn), `codex` and `codex-app` (built-in commands and the directory's skills, run through the app-server;
slash text is never sent), Antigravity (info commands run beside a turn and return `data`), Grok (commands grok
answers itself run in a process of their own beside the turns; its TUI commands are listed as `needsHuman`),
Cursor (listed through `cursor-agent acp`; `run` sends `/<command> <args>`), and OpenCode 2 (its commands, plus
`compact`, `shell`, `skill`, `models`, `agents`, `skills`, `mcp`, `usage` and `goal-status`; `shell` is refused on a
read-only session), `acp` (the agent's `available_commands_update` list; `run` sends `/<command> <args>` as a turn, plus
clawo's `mode` command, no turn, where the agent offers session modes), and a custom engine with
`commandStyle: 'text'` (its config's `commands`, when it lists some). OpenCode 1 runs a command (`run --command`)
but cannot list them. Other custom engines take none. Each engine's commands: [Claude Code](./multi-engine.md#claude-code-features-through-clawo),
[Codex](./multi-engine.md#codex-commands), [Antigravity](./multi-engine.md#agy-commands),
[Grok](./multi-engine.md#grok-headless-features-through-clawo), [Cursor](./multi-engine.md#cursor-engine-cursor),
[OpenCode](./multi-engine.md#opencode-2).

### `engine_quota`

How much of an engine account's usage quota is left. Read-only.

| Parameter | Type   | Required | Description                                                     |
| --------- | ------ | -------- | --------------------------------------------------------------- |
| `engine`  | string |          | One engine (default: every engine clawo has a quota reader for) |
| `name`    | string |          | A session: the quota of the account it runs under               |

Returns `{ ok, quotas: [{ engine, plan?, windows: [{ name, usedPercent?, remainingPercent?, resetsAt? }],
source, readAt, raw? }], unavailable: [{ engine, reason }] }`. `source` says where the figure was read. A reader
that needs a live session is given the engine's most recently active one; a reader that fails, takes more than
30 seconds, or has nothing to read is listed in `unavailable`. Naming an engine that has no reader fails with
`quota is not supported on <engine>`.

Readers: Claude Code (the windows of a live session's last `rate_limit_event`, else `get_usage`; nothing to read
without a session), `codex` and `codex-app` (`account/rateLimits/read`), Antigravity (`/usage`, a window per
model group and period, e.g. `Gemini Models weekly`, with the `/credits` balance in `raw.credits`), Grok (the plan
from `_x.ai/billing`, and the rolling 24-hour window from the last usage-limit refusal in grok's log), Cursor (the
plan only, from `cursor-agent about`: its usage windows are shown only in its TUI) and OpenCode (an OpenCode Go
subscription's limits and the account's budgets).

### `engine_capabilities`

What each engine can do, and how. Read from the engine's session wrapper — the optional capabilities it
implements and the fields it declares — plus what clawo fills in where the engine has no way of its own; nothing
is kept in a separate table.

| Parameter | Type   | Required | Description                                     |
| --------- | ------ | -------- | ----------------------------------------------- |
| `engine`  | string |          | One engine (default: every engine but `gemini`) |
| `name`    | string |          | A session: what its live session can do         |

Returns `{ ok, engines: [{ engine, variant?, source, session?, version?, conversation, commands, commandList,
quota, aside, rewind, compact, structuredOutput, plan, perSendModel, liveModelSwitch, liveEffortSwitch, images,
nativeGoal, midTurnSteering, messagesMidTurn, resume, fork, readOnly?, media?, contextBreakdown, mcpServers }] }`:

- `source`: `engine` (a session the wrapper constructs and never starts, at the version the installed CLI's
  `--version` prints, which decides OpenCode 1 or 2) or `session` (the live session `name`). `version` is that
  CLI version, where it could be read. A custom engine is listed twice, `variant` `one-shot` and `persistent`.
- `conversation`: the session carries its conversation from one send to the next.
- `commands`: `text` (`/name args` in a message), `rpc` (through `session_command` only) or `none`;
  `commandList`: `session_command list` works. `quota`: `engine_quota` has a reader.
- `aside`, `structuredOutput`, `plan`: `native` (the engine's own) or `fallback` (clawo's, see `session_aside`,
  `jsonSchema` and `plan` on `session_send`); `aside` is `unsupported` on a live session that cannot have the
  read-only session clawo's side question runs on (a custom engine whose config maps no `plan`, and the A2A
  agents below), and `session_aside` refuses it there with the reason. `plan` is `native` only where the engine runs a plan send in
  a plan mode of its own; on `codex` and a persistent custom engine it is `fallback` (a plan-only instruction in
  the message). `compact`: `native`, `fallback`, `not-needed` (an engine that keeps no conversation) or
  `unsupported`. An A2A agent's `plan`, `perSendModel` and `aside` depend on its card: `native`, `true` and
  `fallback` for a live session whose agent declares clawo's session extension; `fallback`, `false` and
  `unsupported` for a live session whose agent declares none; `fallback`, `false` and `fallback` when read
  without a live session.
- `rewind`: what `session_rewind` takes (`turns`, `messageId`, `files`); empty where the engine cannot rewind.
- `perSendModel`, `liveModelSwitch`, `liveEffortSwitch`, `images`, `nativeGoal`, `midTurnSteering`
  (`deliverMidTurn`), `resume`, `fork` (`forkSession`), `contextBreakdown`: booleans.
- `media`: what the engine generates itself and returns as files on `session_send`'s `images` and `videos`:
  `{ images?, videos? }`, each saying how (Codex: images, and animated GIFs behind a feature; grok and Cursor:
  images and videos; an ACP agent whose extension reads its media tools). Absent where it generates none.
- `messagesMidTurn`: how a message from another agent reaches a session of the engine while it is in a turn:
  `steer` (into the turn), `hook` (agy and `codex`: the engine's own hook hands it over before a model call or
  after a tool call, once `clawo hooks install` has run) or `next-turn`.
- `readOnly`: how `sandboxMode: 'read-only'` is enforced (`plan mode (--permission-mode plan)`, `Codex sandbox
(--sandbox read-only)`, …); absent where such a session is refused (`acp`) or cannot be enforced.
- `mcpServers`: the transports `mcpServers` takes (`stdio`, `http`, `sse`); empty where the engine takes no MCP
  servers, which also rules out `delegation` (it needs stdio). An ACP agent read without a live session lists
  `stdio` only; a live one adds what its `mcpCapabilities` declare.

An unknown engine fails with `unknown engine '<name>'`.

### `session_aside`

Ask a session a side question, answered from its conversation's context without adding to the conversation.

| Parameter  | Type   | Required | Description                    |
| ---------- | ------ | -------- | ------------------------------ |
| `name`     | string | yes      | Session name                   |
| `question` | string | yes      | The question                   |
| `timeout`  | number |          | Timeout in ms (default 300000) |

Returns `{ ok, text }`.

Engines: Claude Code (`side_question`, possible while a turn runs), `codex-app` (`thread/sample`, the turn in
flight included), `codex` (`thread/sample` on a short-lived app-server; refused while a turn runs), Grok (one
round with every tool removed, on a fork of the conversation that stays in grok's session store) and OpenCode 2
(its server's `generate`), each without tools; what it spends is in the session's totals.

On every other engine — Antigravity, Cursor, OpenCode 1, `acp`, `a2a`, custom engines — a throwaway session of the
same engine and model, in the same directory, answers it: started read-only (`sandboxMode: 'read-only'`; an ACP
agent, which cannot be sandboxed, under `permissionMode: 'plan'`; a custom engine both, so its config must map
`plan` to its CLI's read-only flag or the question is refused; an A2A agent through clawo's session extension, so
one whose card declares none is refused), given the session's conversation record (as
`session_handoff` carries it, up to 120,000 characters) and the question in one message, and stopped after. It
may read files to answer. The session's own conversation is not touched, and nothing about the throwaway is
persisted by clawo; Antigravity and Cursor keep it in their own conversation history. Its spend is a run-ledger
row of the session (`nodeKind: 'aside'`), and counts in the session's `costUsd` and toward its `maxBudgetUsd`
(a session over its budget is refused); it is not in the engine's own totals (`stats`).

### `session_rewind`

Rewind a session's conversation, after any message in flight. Destructive: the dropped turns are gone from the
conversation, and from what a later `session_handoff` carries.

| Parameter   | Type    | Required | Description                                                      |
| ----------- | ------- | -------- | ---------------------------------------------------------------- |
| `name`      | string  | yes      | Session name                                                     |
| `turns`     | number  |          | Turns to drop from the end (at least 1)                          |
| `messageId` | string  |          | The engine's id of the message to go back to, instead of `turns` |
| `files`     | boolean |          | Restore the files the dropped turns changed, too                 |

Give `turns` or `messageId`. Returns `{ ok, turnsRemoved?, filesRestored?, note? }`. An engine that cannot
rewind fails with `rewind is not supported on <engine>`.

Engines: Claude Code (`rewind_conversation`, by the turns this session sent or to a message id; with `files`,
`rewind_files` puts the files back from the session's file checkpoints, checked with a dry run before anything
changes), OpenCode 2 (its server's revert, by turns or to a message id; with `files`, from OpenCode's snapshots),
and `codex` and `codex-app` (`thread/revert`, as `codex_rollback`, on a short-lived app-server for `codex`: by
turns, the conversation only, so `messageId` and `files` are refused).

---

## Project State (1)

### `project_purge`

Wraps `claude project purge` (CLI 2.1.126+). Deletes Claude Code state for a project — transcripts, tasks, file history, config entry. **Defaults to dry-run for safety**; pass `dry_run=false` to actually delete. The CLI's confirmation prompt is bypassed by default (`--yes`) since the wrapper has no TTY; safety is enforced upstream via the dry-run default.

| Parameter | Type    | Required | Description                                                           |
| --------- | ------- | -------- | --------------------------------------------------------------------- |
| `path`    | string  |          | Project path to purge. Resolved to absolute. Ignored when `all=true`. |
| `all`     | boolean |          | Purge state for every project. Mutually exclusive with `path`.        |
| `dry_run` | boolean |          | List what would be deleted without deleting. **Defaults to `true`.**  |

Returns `{ ok, stdout, stderr, dryRun }`.

---

## Claude (5)

Tools targeting Claude Code's CLI. `plugin_details` and `claude_agents_list` are one-shot wrappers. The `claude_goal_*` tools require a session started with `engine: "claude"` (the default) and pre-format the `/goal` slash command introduced in CLI 2.1.139.

### `plugin_details`

Wraps `claude plugin details <name>` (CLI 2.1.139+). Prints the plugin's component inventory (commands, hooks, MCP servers, agents, skills) plus the per-session token cost of loading it.

| Parameter | Type   | Required | Description                                                                |
| --------- | ------ | -------- | -------------------------------------------------------------------------- |
| `name`    | string | yes      | Plugin name (e.g. `superpowers` or `superpowers@claude-plugins-official`). |

Returns `{ ok, stdout, stderr }`.

### `claude_goal_set`

Set a completion condition on a claude session (CLI 2.1.139+). Claude Code keeps working across turns until the condition is met, evaluating after each turn via Haiku. Sends `/goal <objective>` as a normal user message — the CLI's slash-command parser routes it to the goal subsystem. **Requires `engine: "claude"`.**

| Parameter   | Type   | Required | Description                                             |
| ----------- | ------ | -------- | ------------------------------------------------------- |
| `name`      | string | yes      | Session name.                                           |
| `objective` | string | yes      | Completion condition (e.g. "all tests in tests/ pass"). |
| `timeout`   | number |          | Timeout in ms for the resulting turn (default 300000).  |

Returns the regular `session_send` turn result. Unlike Codex's `/goal`, Claude does not emit a separate goal-state notification — the only surface is the assistant's reply text. Use `claude_goal_status` to query later.

### `claude_goal_clear`

Send `/goal clear` to remove the active goal. Requires `engine: "claude"`.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `name`    | string | yes      |
| `timeout` | number |          |

Returns the regular turn result.

### `claude_goal_status`

Send bare `/goal` to query the active goal (objective, elapsed time, turns, tokens). Requires `engine: "claude"`.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `name`    | string | yes      |
| `timeout` | number |          |

Returns the regular turn result; goal info is in the assistant's reply text.

> Note: Claude's `/goal` is interactive-only in the upstream TUI sense — it has no dedicated CLI flag or JSON event. These wrappers work because Claude Code interprets slash-prefixed user messages in non-interactive (`-p` / stream-json) mode the same way. The wrappers exist for engine-guard and discoverability, not protocol translation.

### `claude_agents_list`

Wraps `claude agents --json` — lists Claude Code background agent sessions (state/model/title/progress). One-shot spawn, not tied to a managed session. (`claude continue/respawn/stop/logs` do not exist as headless subcommands; use `resumeSessionId` on `session_start` to resume.)

| Parameter | Type    | Description                                               |
| --------- | ------- | --------------------------------------------------------- |
| `all`     | boolean | Include completed sessions (`--all`).                     |
| `cwd`     | string  | Scope to sessions started under this directory (`--cwd`). |

Returns `{ ok, agents }`.

---

## Codex (13)

Tools targeting OpenAI's `codex` CLI. The `codex_resume` and `codex_review` tools are one-shot wrappers and work without a managed session. The `codex_goal_*` tools require a session started with `engine: "codex-app"` (see [multi-engine.md](./multi-engine.md#openai-codex-app-server-engine-codex-app)) — `engine: "codex"` runs `codex exec` once per send and has no goal surface.

### `codex_resume`

Resume a previously recorded Codex thread by UUID/name, or pick the most recent with `last=true`. Spawns `codex exec resume … --json -c sandbox_mode="workspace-write" -` with the message on stdin, and parses the JSONL output into structured fields. Independent of session manager state.

| Parameter    | Type    | Required | Description                                             |
| ------------ | ------- | -------- | ------------------------------------------------------- |
| `session_id` | string  |          | Codex thread UUID/name. Mutually exclusive with `last`. |
| `last`       | boolean |          | Resume the most recent recorded session.                |
| `message`    | string  | yes      | Prompt to send after resuming.                          |
| `cwd`        | string  |          | Working directory.                                      |
| `model`      | string  |          | Override model.                                         |
| `timeout`    | number  |          | Timeout in ms (default 300000).                         |

> Note: `codex exec resume` does not accept `--sandbox` or `-C`, and a resumed thread does not keep the sandbox it was started with, so the thread runs in `workspace-write`, restated as a `-c` override. The `cwd` parameter only sets the spawn's working directory so `--last`'s session-picker scopes correctly. A `session_id` starting with `-` is refused.

Returns `{ ok, text, threadId?, usage?, events }`. `text` is the turn's final message (codex's `--output-last-message`), not the commentary before it; `usage` is codex's thread-cumulative count.

### `codex_review`

Run a non-interactive Codex code review (`codex exec review --json`). Pick at most one diff scope
(`uncommitted`, `base` or `commit`); passing two is an error. `base` and `commit` must be plain git
refs. `prompt` goes to codex on stdin. The review's usage is recorded in the run ledger as session
`codex_review`: codex reports zero usage for the review turn itself, so it is read from the rollout
of the review sub-agent codex starts.

| Parameter     | Type    | Description                                    |
| ------------- | ------- | ---------------------------------------------- |
| `prompt`      | string  | Custom review instructions.                    |
| `cwd`         | string  | Repository to review.                          |
| `uncommitted` | boolean | Review staged + unstaged + untracked.          |
| `base`        | string  | Review changes against this base branch.       |
| `commit`      | string  | Review changes introduced by this commit SHA.  |
| `title`       | string  | Optional commit title shown in review summary. |
| `model`       | string  | Override model.                                |
| `timeout`     | number  | Timeout in ms (default 600000).                |

Returns `{ ok, stdout, stderr, threadId?, usage? }`. `stdout` is the review itself, the turn's final
message.

### `codex_goal_set`

Set a long-horizon objective (`thread/goal/set`). Codex then works turn after turn on its own until the goal leaves `active`. **Requires `engine: "codex-app"`.**

| Parameter     | Type   | Required | Notes                                                            |
| ------------- | ------ | -------- | ---------------------------------------------------------------- |
| `name`        | string | yes      |                                                                  |
| `objective`   | string | yes      |                                                                  |
| `tokenBudget` | number |          | Tokens the goal may spend; it stops as `budgetLimited` past this |

Returns `{ ok, goal }` where `goal` is `{ objective, status, tokenBudget, tokensUsed, timeUsedSeconds, ... }`. `status` is one of `active`, `paused`, `blocked`, `usageLimited`, `budgetLimited`, `complete`.

### `codex_goal_get`

Ask the app-server for the goal (`thread/goal/get`). Sends no turn.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `name`    | string | yes      |

Returns `{ ok, goal }` (`null` if the thread has no goal).

### `codex_goal_pause` / `codex_goal_resume` / `codex_goal_clear`

Pause (`status: "paused"`), resume (`status: "active"`, also for a goal stopped by a usage limit) or remove (`thread/goal/clear`) the goal. Requires `engine: "codex-app"`.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `name`    | string | yes      |

Returns `{ ok, goal }` (`null` after `clear`).

For a goal that has to run unattended for hours, judged by checks the agent did not write, use the `goal` workflow (`workflow_start` with `template: "goal"`, or `clawo goal`) instead of these tools; see [workflow.md](./workflow.md#goal).

### Codex app-server RPCs

`codex_interrupt`, `codex_steer`, `codex_fork`, `codex_rollback`, `codex_models` and `codex_thread_list` call Codex app-server v2 methods and require `engine: "codex-app"`. Method names and parameter shapes follow `codex app-server generate-json-schema`.

| Tool                | RPC                                   | Params                                                          | Returns                                                                                                                                                         |
| ------------------- | ------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `codex_interrupt`   | `turn/interrupt`                      | `name`                                                          | `{ ok, interrupted }` — cancels the in-flight turn (no-op if idle)                                                                                              |
| `codex_steer`       | `turn/steer`                          | `name`, `message`                                               | `{ ok, steered, turnId? , text? }` — adds input to the in-flight turn; falls back to a normal turn when idle                                                    |
| `codex_fork`        | `thread/fork`                         | `name`                                                          | `{ ok, threadId }` — branches the thread; returns the forked id                                                                                                 |
| `codex_rollback`    | `thread/turns/list` + `thread/revert` | `name`, `numTurns`                                              | `{ ok, numTurns }` — drops the last N turns from the conversation; files they edited stay as they are. Refused mid-turn and on an ephemeral thread              |
| `codex_models`      | `model/list`                          | `name`                                                          | `{ ok, models }` — incl. each model's `supportedReasoningEfforts`                                                                                               |
| `codex_thread_list` | `thread/list`                         | `name`, `searchTerm?`, `cwd?`, `archived?`, `cursor?`, `limit?` | `{ ok, data, nextCursor }` — list threads with filters + pagination, including those `codex exec` started (`sourceKinds`: `cli`, `vscode`, `exec`, `appServer`) |

To **resume** a codex-app thread, start a session with `engine: "codex-app"` and
`resumeSessionId: "<threadId>"` — it loads the existing thread via `thread/resume` instead of
opening a fresh one.

---

## Fan-out (3)

Run one task across N engine/model agents **in parallel** and collect their answers, with an optional synthesis pass. Cross-engine best-of-N / diverse-perspective primitive — having Claude Code, Codex, Antigravity and others review, analyse or compare the same thing — with no rounds, votes, or git worktrees. For isolated parallel _editing_, use Council. From a shell, `clawo fanout … --wait` does the same and exits when every agent has answered ([cli.md](./cli.md#clawo-fanout)).

An agent's `model` is the engine's own id (`claude-fable-5-2`, `gpt-6.2-astra`, `gemini-4-neon-high`, …) or a clawo alias, passed to the engine as given; an id the engine does not know fails that agent's turn within seconds with the engine's own error.

### `fanout_start`

| Parameter                            | Type              | Required | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------ | ----------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task`                               | string            | yes      | Shared task sent to every agent, optionally after its `persona`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `projectDir`                         | string            | yes      | Working directory the agents run in, unless an agent names its own cwd.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `agents`                             | array             | yes      | Up to 16 specs: `{ name, engine?, model?, effort?, prompt?, persona?, cwd?, objective?, baseUrl?, permissionMode?, sandboxMode?, customEngine?, acpAgent?, a2aAgent?, fallbackEngines? }`. `fallbackEngines` moves the agent's session, or its goal, to the next engine on a usage limit, as on `session_start`. Names must be unique (each forms a session name); `permissionMode` defaults to `bypassPermissions`. `cwd` gives the agent its own working directory, absolute or relative to `projectDir` (the default); each result in `fanout_status` records the `cwd` it ran in. `objective` runs the agent as a goal (on any goal engine — `claude`, `codex`, `agy`, `grok`, `cursor`, `opencode`, or `acp` with `acpAgent`; omitted, the configured default) with optional `tokenBudget`, `timeoutMs`, `stallMs`, `capacityRetry`; its result adds `goal: { runId, status, tokensUsed, threadId }`. Not with `synthesize`. |
| `synthesize`                         | boolean           |          | Run a final synthesis pass over the successful results (needs ≥2).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `forum`                              | boolean \| object |          | A forum the agents share while they work: they post findings and `ASK @name` and read each other's, through `clawo forum` or, in a read-only session, as `<new-forum-post>` blocks in their reply. `true`, or a forum config (`push`, `digestMs`, `score`). See [workflow.md](./workflow.md#the-run-forum).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `synthesisModel` / `synthesisEngine` | string            |          | Model/engine for the synthesis pass (default: the configured default engine).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `synthesisAcpAgent`                  | string            |          | With `synthesisEngine: 'acp'`: the ACP agent preset the synthesis pass starts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `synthesisA2aAgent`                  | string            |          | With `synthesisEngine: 'a2a'`: the A2A agent (a preset id or its URL) the synthesis pass talks to.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `agentTimeoutMs`                     | number            |          | Per-agent timeout (default 1800000, 30 min). A turn that outlives it ends `timedOut: true`, its output the text it had streamed so far (agy streams nothing before it finishes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `maxTurnsPerAgent`                   | number            |          | Max agent loop turns (default 30).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `maxBudgetUsd`                       | number            |          | Per-agent spend cap.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `workspaceLock`                      | string            |          | `serialize` (default): agents that can write and share a workspace take turns, so they never edit the same files at once — a goal agent for its goal's active stretch — each waiting for as long as the fan-out may run; read-only agents (`sandboxMode: 'read-only'`) and agents each in a workspace of their own run in parallel. `off`: writable agents in one workspace run in parallel too, and may overwrite each other's edits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

Runs in the background; returns `{ ok, id, status, ... }`. Poll with `fanout_status`.
Each agent's optional `effort` accepts `low`, `medium`, `high`, `xhigh`, `max`,
`ultra`, or `auto`. Omit it to keep the session default. The engine applies or
clamps the value as documented for `session_start`.

Per-agent `permissionMode` uses the same enum and each engine's own permission
handling as `session_start`. Workers that must not write should set
`sandboxMode` to `read-only`. Per-agent `sandboxMode` (`read-only` \|
`workspace-write` \| `danger-full-access`) uses the same values and per-engine
behavior as `session_start` (omit to keep the session default). These worker
fields do not constrain optional synthesis, and `fanout_start` does not expose a
synthesis permission override.

Per-agent `persona` provides role instructions without replacing the shared
task. Fan-out sends `<persona>\n\n## Shared task\n\n<task>`. A non-empty
per-agent `prompt` keeps its original full-override semantics: it is sent by
itself, even when `persona` is also present. With neither field, the agent
receives `task` unchanged. These fields are persisted in the workflow spec, so
resume/recovery repeats the same message construction.

### `fanout_status`

Poll a fan-out by `id`. Returns `{ ok, id, status, results: [{ agent, engine, model, cwd, ok, output, error?, timedOut?, outputFile?, durationMs, costUsd?, workspaceWaitMs? }], synthesis?, synthesisFile?, synthesisError?, error? }`.
`outputFile` is the agent's answer written to the run directory (`~/.claw-orchestrator/wf/<id>/outputs/<agent>.md`,
with the error and the partial output on a failed turn), and `synthesisFile` the synthesis (`outputs/synthesis.md`):
read a long report there whole, since an MCP client may cut a large tool result.
`status` is `running`, `done`, `error` or `aborted`. `synthesisError` is set when synthesis was requested
and failed; without it, a missing `synthesis` means none was requested or fewer than two agents succeeded.

These four statuses (`fanout_status`, `council_status`, `ultraplan_status`, `ultrareview_status`) carry
`suspended: { at, reason }` while the `clawo serve` process running the mode has stopped and its run waits for
`workflow_resume <id>`; `status` still reads `running` then.

### `fanout_abort`

Abort a running fan-out by `id`. Agents already running finish, agents still waiting for a session
slot never start, and synthesis is skipped.

---

## Agent Teams (3)

`team_list` and `team_send` work on every engine and do not need `enableAgentTeams`: a session's
"team" is every other active session in this orchestrator, except the sessions a council, autoloop
or workflow run started, which belong to that run. See
[Multi-Engine: Team Tools Across Engines](./multi-engine.md#team-tools-across-engines).

### `coding_agents_list`

List agent definitions from `.claude/agents/` (project + global). (Prefixed to avoid clashing with OpenClaw's built-in `agents_list`.)

| Parameter | Type   |
| --------- | ------ |
| `cwd`     | string |

### `team_list`

List the other active sessions, each with its engine, idle/busy/paused state and turn count, then
everyone else on the standing forum (sessions of other clawo processes, agents in terminals, remote
agents). Sessions a run started are not listed. Returns `{ ok, response }`, where `response` is that list as
text (`No other active sessions` when there is none).

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `name`    | string | yes      |

### `team_send`

Send a message to another member of the standing forum, as `session_send_to` does, with the summary
`team message from <name>`. Returns `{ ok, output, sessionId, events }`, with `output`
`Message delivered to <teammate>` or `Message queued for <teammate> (session is busy)`. A teammate
that a run started is refused, as in `session_send_to`.

| Parameter  | Type   | Required |
| ---------- | ------ | -------- |
| `name`     | string | yes      |
| `teammate` | string | yes      |
| `message`  | string | yes      |

---

## Council (7)

### `council_start`

Start a multi-agent council. Runs in background, returns session ID immediately. The seats share the run's
forum: each seat's round report is posted there for it, the history in the next round's prompt is built from
those posts, and the seats ask each other (`ASK @seat`, `FAIL @seat`) and post their reviews on it. Votes stay
the `[CONSENSUS: …]` tag in each seat's own reply.

| Parameter               | Type           | Required | Description                                                                                                                                                                                                                                       |
| ----------------------- | -------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task`                  | string         | yes      | Task description                                                                                                                                                                                                                                  |
| `projectDir`            | string         | yes      | Working directory                                                                                                                                                                                                                                 |
| `agents`                | AgentPersona[] |          | `{ name, emoji, persona, engine?, model?, effort?, ultracode?, baseUrl?, permissionMode?, customEngine?, acpAgent?, a2aAgent?, fallbackEngines? }` (`fallbackEngines`: as on `session_start`). Defaults to a Planner / Generator / Evaluator team |
| `maxRounds`             | number         |          | Max rounds (default 15)                                                                                                                                                                                                                           |
| `agentTimeoutMs`        | number         |          | Per-agent timeout (default 1800000)                                                                                                                                                                                                               |
| `maxTurnsPerAgent`      | number         |          | Max tool turns per agent per round (default 50)                                                                                                                                                                                                   |
| `maxBudgetUsd`          | number         |          | Max API spend per agent                                                                                                                                                                                                                           |
| `defaultPermissionMode` | string         |          | Default permission mode for agents (`acceptEdits`, `bypassPermissions`, etc.). Overridden by agent-level `permissionMode`. Default: `bypassPermissions`                                                                                           |
| `forum`                 | boolean/object |          | The seats' run forum. Default on; `false` turns it off; an object is a forum config (see workflow.md). Off, with a warning, when an agent name cannot be a forum name                                                                             |

### `council_status`

Get status of a running or recently completed council. `suspended` as for `fanout_status`. Works on any run
with a council node: `council_start` runs, `workflow_start` runs of the `council` template, and specs of your own.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |

### `council_abort`

Abort a council running in this process, stopping all agent sessions and removing the worktrees it created.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |

**Returns**: `{ ok: true, aborted: true }`. A council that is not running in this process — finished, or
running in another one — is left alone: `{ ok: false, aborted: false, state, error }`, with the run's state.

### `council_inject`

Send the user's message to a council that has not finished. It is posted on the run's forum as the user, kept
with the run, and every agent's next round prompt carries it under `## User Injection`; agents on the forum that
are running now are also handed it mid-turn where their engine allows. Messages add up: a second inject does not
replace the first. It works from any process, so the council need not run in this one. A council that has
finished is refused. Steers (`workflow_steer`) reach the next round the same way.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |
| `message` | string | yes      |

**Returns**: `{ ok: true, postId }`, the id of the post.

### `council_review`

Review a completed council session. Returns a structured report of all changed files, branches, worktrees, plan.md status, review files, the reviews posted on the run's forum, and agent summaries. Does not modify any state.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |

**Returns**: `CouncilReviewResult` with `changedFiles`, `branches`, `worktrees`, `reviews` (files under
`reviews/`), `forumReviews`, `planContent`, and `agentSummaries`. Each of `forumReviews` is
`{ id, ts, from, to, verdict: 'approve' | 'request_changes', title, body, re }`: a seat's `WIN` or `FAIL`
post that names another seat and answers its round report, or says it approves or requests changes.

### `council_accept`

Accept and finalize council work. Cleans up all council scaffolding: removes worktrees, deletes `council/*` branches, removes `plan.md` and `reviews/` directory. The status `accepted` is recorded on the run, so `council_status` reports it, after a restart too.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |

**Returns**: `CouncilAcceptResult` with `branchesDeleted`, `worktreesRemoved`, `planDeleted`, `reviewsDeleted`.

### `council_reject`

Reject council work and provide feedback. Rewrites `plan.md` with rejection feedback and commits it. Does NOT delete any worktrees or branches — the council can be restarted to retry. The status `rejected` is recorded on the run, as for `council_accept`.

| Parameter  | Type   | Required | Description                                 |
| ---------- | ------ | -------- | ------------------------------------------- |
| `id`       | string | yes      | Council session ID                          |
| `feedback` | string | yes      | Detailed feedback on what needs to be fixed |

**Returns**: `CouncilRejectResult` with `planRewritten` and `feedback`.

---

## Messages (6)

Messages between agents travel on the standing forum (see [inbox.md](./inbox.md)): every plain
session of every clawo process, interactive Claude Code, Codex and Antigravity agents in tmux panes,
and remote agents through the forum's A2A door. A message is handed over as soon as the recipient can
take it — mid-turn where its engine takes it (`engine_capabilities` `messagesMidTurn`), as a turn of
its own when it is idle (the wake rules allow), or with its next turn — and the answer comes back the
same way, waking a sender that asked and went idle.

### `session_send_to`

Send a message from a plain session of this server to another member of the standing forum: a session
here or in another clawo process, an agent in a terminal, or a remote agent. It arrives in a
`<cross-session-message from id>` envelope with a line saying how to answer: a `<new-forum-post re="…">`
block in the reply (or `clawo msg reply`). A turn started for one sender's message that writes no
block answers with its reply. `to: "*"` sends to every other plain session of this server. A session
cannot send to itself; a session that a council, autoloop or workflow run started is refused as sender
or target: reach it with `workflow_forum` `post` on its run.

| Parameter | Type   | Required | Description                                       |
| --------- | ------ | -------- | ------------------------------------------------- |
| `from`    | string | yes      | Sender session name                               |
| `to`      | string | yes      | A member's name, or `"*"` for every other session |
| `message` | string | yes      | Message text                                      |
| `summary` | string |          | Short preview (5-10 words)                        |

Returns `{ ok, delivered, queued }`: `delivered` when a recipient got it at once, `queued` when a
recipient's copy waits (it is handed over as soon as the recipient can take it). A broadcast can report both.

### `session_inbox`

Read the messages sent to a session: the newest 200, those not handed over yet by default. Reading
writes nothing. Returns `{ ok, count, messages }`, each message
`{ id, from, to, text, summary?, kind, re, timestamp, read }` (`kind`: `message`, `reply` or `notice`).

| Parameter    | Type    | Required | Description                               |
| ------------ | ------- | -------- | ----------------------------------------- |
| `name`       | string  | yes      | Session name                              |
| `unreadOnly` | boolean |          | Only those not handed over (default true) |

### `session_deliver_inbox`

Hand a session what waits for it now: into its turn in flight, or as a turn of its own when it is
idle. Not needed in normal use — delivery is automatic — but a way to force it. When the turn cannot
start (spend cap reached) the call fails and the messages keep waiting. Returns
`{ ok, delivered }`, the number handed over.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `name`    | string | yes      |

### `msg_send`

Send a message as the agent that runs this MCP server: an interactive Claude Code, Codex or
Antigravity agent in a tmux pane (known by its pane), or the clawo session whose engine started the
server. On a session's own member MCP server (`messaging: {"tools": true}`), as that session. The
identity is never an argument.

| Parameter | Type               | Required | Description                              |
| --------- | ------------------ | -------- | ---------------------------------------- |
| `to`      | string \| string[] | yes      | Member names (or tmux targets of agents) |
| `text`    | string             | yes      | The message, complete in itself          |
| `summary` | string             |          | A one-line summary                       |
| `re`      | string \| string[] |          | The message(s) this answers (`pNNNNN`)   |

Returns `{ ok, you, id, delivered, queued }`.

### `msg_inbox`

The messages sent to the caller: those not handed over yet, every one with `all`, or one in full with
`id`. What waits for the caller is handed over by this call (`waitingForYou`), as at the top of a
`clawo msg` command.

| Parameter | Type    | Required | Description                      |
| --------- | ------- | -------- | -------------------------------- |
| `all`     | boolean |          | Every message, not only new ones |
| `id`      | string  |          | One message in full (`pNNNNN`)   |

### `msg_who`

Who is on the standing forum: `{ ok, you, members }`, each member
`{ name, kind: session|tty|remote, state: idle|busy|absent, engine?, agent?, where?, session?, pending, local }`.

---

## Ultraplan (2)

### `ultraplan_start`

Start a dedicated planning session (up to 30 min) on the default engine, read-only. Runs in background. The planner is `planner` on the
run's forum: it posts `ASK @user: …` when something must be decided and `DONE: plan` when it has finished.
Answer a question with `workflow_forum` `post` on the run; the answer reaches a planner on Claude or
`codex-app` during its turn. See [ultra.md](./ultra.md#the-planners-forum).

| Parameter | Type              | Required | Description                                                                     |
| --------- | ----------------- | -------- | ------------------------------------------------------------------------------- |
| `task`    | string            | yes      | What to plan                                                                    |
| `cwd`     | string            |          | Project directory                                                               |
| `model`   | string            |          | Model (default: opus on Claude Code, the engine's own elsewhere)                |
| `timeout` | number            |          | Timeout ms (default 1800000)                                                    |
| `forum`   | boolean \| object |          | The run's forum (default on); `false` turns it off, an object is a forum config |

### `ultraplan_status`

Get status and plan text when completed. `suspended` as for `fanout_status`. `sessionName` is the planner's
session (`<id>-main-v<visit>a<attempt>`). On a run with a forum, `openAsks: [{ id, from, to, title }]` lists
the questions on it that nobody has answered (read one whole with `workflow_forum` `read`). Forum blocks in
the plan are shown as plain text.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |

---

## Ultrareview (2)

### `ultrareview_start`

Start 1–20 reviewer agents that review the code in parallel, each from a different angle. Runs in background.
Each reviewer posts every finding to the run's forum as it finds it (`FAIL: <file>:<line> …`, then
`DONE: <n> findings`) and sees no other reviewer's posts. See [ultra.md](./ultra.md#the-reviewers-forum).

| Parameter            | Type              | Required | Description                                                                                                                            |
| -------------------- | ----------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `cwd`                | string            | yes      | Project directory                                                                                                                      |
| `agentCount`         | number            |          | Agents (1-20, default 5)                                                                                                               |
| `maxDurationMinutes` | number            |          | Duration (5-25 min, default 10)                                                                                                        |
| `model`              | string            |          | Model for reviewers                                                                                                                    |
| `focus`              | string            |          | Review focus area                                                                                                                      |
| `engines`            | string[]          |          | Engines to spread reviewers across (default `["claude"]`). Every reviewer runs read-only, so `custom`, `acp` and `a2a` are not allowed |
| `forum`              | boolean \| object |          | The reviewers' forum (default on); `false` turns it off, an object is a forum config                                                   |

### `ultrareview_status`

Get status and findings when completed. `suspended` as for `fanout_status`. On a run with a forum, while it
runs and after, `forum: { posts, failTitles, openAsks }`: how many posts it has, the reviewers' FAIL titles so
far (`<reviewer>: <title>`, at most 200), and the ASKs nobody has answered (`{ id, from, to, title }`). Forum
blocks in `findings` are shown as plain text.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `id`      | string | yes      |

---

## Autoloop (8)

Three-agent autonomous iteration loop (Planner / Coder / Reviewer) over a git workspace. See [`autoloop.md`](./autoloop.md) for the operator reference (push policy, ledger layout, smoke test).

### `autoloop_start`

Start a chat-mode autoloop. Planner starts immediately; Coder + Reviewer start only after the Planner receives plan approval and emits `spawn_subagents`.

| Parameter                  | Type              | Required | Description                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------- | ----------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `run_id`                   | string            | yes      | Stable run identifier                                                                                                                                                                                                                                                                                                                                              |
| `workspace`                | string            | yes      | Git workspace path                                                                                                                                                                                                                                                                                                                                                 |
| `planner_engine`           | EngineType        |          | Planner engine (default `claude`)                                                                                                                                                                                                                                                                                                                                  |
| `planner_model`            | string            |          | Planner model (Claude default `opus`; other engines use their own default when omitted)                                                                                                                                                                                                                                                                            |
| `planner_effort`           | EffortLevel       |          | Fixed Planner reasoning effort; omission keeps the session default                                                                                                                                                                                                                                                                                                 |
| `planner_custom_engine`    | object            |          | Trusted `CustomEngineConfig` when Planner engine is `custom`. **Local callers only** — see below                                                                                                                                                                                                                                                                   |
| `coder_engine`             | EngineType        |          | Default Coder engine (default `claude`)                                                                                                                                                                                                                                                                                                                            |
| `coder_model`              | string            |          | Default Coder model (Claude default `sonnet`)                                                                                                                                                                                                                                                                                                                      |
| `coder_effort`             | EffortLevel       |          | Fixed Coder reasoning effort; omission keeps the session default                                                                                                                                                                                                                                                                                                   |
| `coder_custom_engine`      | object            |          | Trusted config when Coder may use `custom`. **Local callers only**                                                                                                                                                                                                                                                                                                 |
| `reviewer_engine`          | EngineType        |          | Default Reviewer engine (default `claude`)                                                                                                                                                                                                                                                                                                                         |
| `reviewer_model`           | string            |          | Default Reviewer model (Claude default `sonnet`)                                                                                                                                                                                                                                                                                                                   |
| `reviewer_effort`          | EffortLevel       |          | Fixed Reviewer reasoning effort; omission keeps the session default                                                                                                                                                                                                                                                                                                |
| `reviewer_custom_engine`   | object            |          | Trusted config when Reviewer may use `custom`. **Local callers only**                                                                                                                                                                                                                                                                                              |
| `send_timeout_ms`          | number            |          | Per-agent send cap in ms (default 600000; inclusive 5000–7200000)                                                                                                                                                                                                                                                                                                  |
| `activity_lease_ms`        | number            |          | Inactivity lease in ms (default 1800000; inclusive 60000–7200000)                                                                                                                                                                                                                                                                                                  |
| `autoloop_hard_timeout_ms` | number            |          | Absolute run cap in ms (default 86400000; inclusive 600000–259200000)                                                                                                                                                                                                                                                                                              |
| `contract`                 | object            |          | Acceptance contract the runtime runs before a Reviewer's `advance` stands; on red the iteration is held. Judged against the commit and tests each iteration started from. Caller-authored                                                                                                                                                                          |
| `forum`                    | boolean \| object |          | The run forum the three roles share (default `true`): each role is briefed with its first message, the Planner and the Coder get the posts for them with their turns, and the loop's messages are posted there. A forum config (`{ push, digestMs, score }`) sets how posts reach them; `false` keeps the roles off it. See [autoloop.md](./autoloop.md#run-forum) |

> **Custom engines are local-only.** A `CustomEngineConfig` names an executable to
> spawn plus its argv and env, so it may only be supplied by a caller that already
> runs on the host (this MCP tool, or the `SessionManager` API). **Every** HTTP
> request body is checked, on every route, and one carrying an inline engine
> config at any depth — `customEngine`, `*_custom_engine`, `agentCustomEngines`,
> `acpAgent` — is rejected with a 400 naming the offending key path. A bundled
> preset id (a string) is accepted, since it cannot name a binary of its own. This keeps
> credential-bearing engine configs out of request bodies and run specs; it is not a security
> boundary, because the server's token already permits running commands (see
> [Security model](./getting-started.md#security-model)). Built-in engines stay fully
> selectable over HTTP.
>
> **Resuming by reference.** A remote or MCP resume names the credential instead of
> carrying it — `plannerCustomEngineRef` and friends on `autoloop_resume` and
> `POST /autoloop/<id>/resume`, `agentCustomEngineRefs` on `workflow_resume` — and
> the orchestrator resolves the name against its own `CLAWO_CUSTOM_ENGINE_<NAME>`
> environment. `GET /autoloop/<id>/resume-requirements` lists which roles need one.
> The name is not sensitive, the value never leaves the host, and an unknown name
> fails rather than starting without credentials.

Custom configs are not persisted or accepted from Planner output. See [`multi-engine.md`](./multi-engine.md) for their shape.

Role efforts accept `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, or
`auto`. They are fixed at run start, stored in the durable run spec, reused on
reset and resume, and are not part of the Planner's `spawn_subagents` control.
Planner-selected Coder/Reviewer engine or model overrides therefore retain the
effort chosen by the caller.

The three timeout controls form a hierarchy. `send_timeout_ms` caps one
Planner, Coder, or Reviewer delivery. A genuine send timeout is not retried:
the run pauses in `awaiting_resume` with a stable pending dispatch identity.
`activity_lease_ms` bounds inactivity and is renewed only by validated user or
agent progress, never by timer checks or runner bookkeeping.
`autoloop_hard_timeout_ms` is anchored to run start and never renews; it wins
when it coincides with lease expiry.

Recovery is exposed by `autoloop_resume` and by `POST /autoloop/<id>/resume`.
Both forward caller options once to `SessionManager.autoloopResume`; omission
stays omission. The timeout body is limited to `send_timeout_ms` plus
`pending_dispatch_id`. The send timeout must be finite, in range, and strictly
larger than the run's latest effective value (600000 for runs that predate this setting). Equal
or smaller values are rejected, and there is deliberately no
`allow_decrease`. Lease and hard-cap overrides are not accepted on resume.
Each successful increase appends one migration row to `decisions.jsonl`; the
original run spec, history, and prior audit bytes are not rewritten. Live
semantics: a live ordinary or activity-lease pause (`pending_dispatch` null)
resumes with no timeout fields (active again, lease re-armed, hard deadline
unchanged, parked Planner chat delivered once); a live send-timeout pending
pause is a no-op when timeout fields are omitted (pending is not cleared), and
advancing it needs the matching live awaiting-resume increase plus
`pending_dispatch_id` without replaying the timed-out logical dispatch. Cold
semantics: omission still follows manager reconstruction even when a pending
dispatch was stored; `pending_dispatch_id` is required only when an increase
and pending coexist; a cold timeout-only increase without pending remains
supported.

### `autoloop_resume`

Resume a v2 autoloop run through the same manager path as the HTTP resume route.
Returns `{ ok, state }` (normalized by the plugin result wrapper). A paused or
terminated state is not completed project work. Live pending omission is a
no-op; cold omission follows reconstruction; pending ID is conditional on
increase+pending; cold timeout-only increase without pending is supported.

| Parameter                 | Type   | Required | Description                                                                                                   |
| ------------------------- | ------ | -------- | ------------------------------------------------------------------------------------------------------------- |
| `run_id`                  | string | yes      | Run id from `autoloop_start` (store grammar: 1–128 ASCII; first letter/digit/underscore)                      |
| `send_timeout_ms`         | number |          | Optional strict increase (schema range 5000–7200000; no default)                                              |
| `pending_dispatch_id`     | string |          | Exact pending id when increasing while a pending dispatch exists (1–128 ASCII letters/digits/`_`/`.`/`:`/`-`) |
| `plannerCustomEngineRef`  | string |          | Host secret name for Planner custom engine (`CLAWO_CUSTOM_ENGINE_<REF>`; same 1–128 ASCII grammar)            |
| `coderCustomEngineRef`    | string |          | Host secret name for Coder custom engine (same grammar)                                                       |
| `reviewerCustomEngineRef` | string |          | Host secret name for Reviewer custom engine (same grammar)                                                    |

Invalid `run_id` / pending / ref shapes fail at the facade with fixed field errors
before any secret resolve or manager call. Valid-input manager and resolver errors
propagate unchanged (no blanket catch).

### `autoloop_chat`

Send a message into the Planner conversation. Returns `{ ok, reply, status, msg_id }`.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `run_id`  | string | yes      |
| `text`    | string | yes      |

`reply` is the reply of the Planner turn that handled this message, matched by
the message's `msg_id`. A message sent while the Planner is busy with another
waits its turn; each message is a turn of its own, so two callers never get the
same reply. The call returns once that turn has finished and the runner-bound
controls it emitted (a pause, say) have been handled; a control that fails is
logged as a run error rather than failing this call. Coder and Reviewer work the
turn starts goes on in the background, and an error there is logged the same
way. `status` says what became of the message:

| `status`       | Meaning                                                                                                                                                                                                                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `completed`    | The Planner turn for this message finished. `reply` is its prose, and `''` when the turn had none (a turn of autoloop controls only).                                                                                                                                                                   |
| `parked`       | The run is paused. The message is listed under `parked` in `autoloop_status` and delivered once, in order, on resume; its reply then reaches chat history and the `planner_reply` event, not this call.                                                                                                 |
| `send_timeout` | The Planner turn for this message hit the send timeout; the run is paused awaiting resume (`pending_dispatch`).                                                                                                                                                                                         |
| `pending`      | The message did not reach the Planner: the run stopped first, or handing over an earlier message failed. That error goes to the caller of that message when it is a waiting chat, and to the run's error log otherwise. This message stays queued and is delivered once on the next delivery or resume. |
| `unconfirmed`  | The run stopped while the Planner had the message. It is not resent; `unconfirmed_chat` in `autoloop_status` reports it.                                                                                                                                                                                |

`reply` is `''` for every status but `completed`. The call fails only with an
error handing over this message itself, such as a Planner transport failure.

The message is accepted only once it is stored in the run checkpoint; otherwise
the call fails with `autoloop chat could not be persisted` (or a stopping,
restoring or limit error) and nothing is sent. Accepted chat survives
`autoloop_stop` and owner loss and is delivered once, in order, after a resume.
A message that was mid-delivery when the run stopped is not resent; it is
reported through `unconfirmed_chat` in `autoloop_status` and one notice in chat
history. A rejected control shows a diagnostic in the chat reply and adds a
best-effort `planner_control_error` row to `decisions.jsonl`; nothing is
retried automatically. On the run forum the message becomes the user's post to
the Planner as it reaches the Planner, and a rejected control a `FAIL @planner`
post the Planner gets with its next turn; see
[autoloop.md](./autoloop.md#run-forum).

### `autoloop_status`

Get the current state: `status`, `iter`, `push_log_count`, `subagents_spawned`, `status_reason`,
`pending_dispatch`, `unconfirmed_chat`, `parked` (the identities of messages held during a pause, present only
while there are any) and the recent phase errors and metrics. Returns `{ ok, state }`.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `run_id`  | string | yes      |

### `autoloop_list`

List the Autoloop runs recorded on this machine, running and finished, newest first.

(no params)

### `autoloop_reset_agent`

Reset one role session while retaining the role's current engine/model selection.

| Parameter       | Type                                     | Required | Description                                   |
| --------------- | ---------------------------------------- | -------- | --------------------------------------------- |
| `run_id`        | string                                   | yes      | Run id                                        |
| `agent`         | `'planner'` \| `'coder'` \| `'reviewer'` | yes      | Role to reset; Planner requires `force: true` |
| `force`         | boolean                                  |          | Allow Planner reset                           |
| `eager_restart` | boolean                                  |          | Start the replacement session immediately     |

### `autoloop_rebind_role`

Change the engine, model or effort of one role of a running run, without restarting the run. The change is
applied before the role's next message, never during a turn. Returns
`{ ok, role, binding, keepConversation, pending }`; see [autoloop.md](./autoloop.md#rebinding-a-role).

| Parameter | Type                                     | Required | Description                                                       |
| --------- | ---------------------------------------- | -------- | ----------------------------------------------------------------- |
| `run_id`  | string                                   | yes      | Run id                                                            |
| `agent`   | `'planner'` \| `'coder'` \| `'reviewer'` | yes      | Role to rebind                                                    |
| `engine`  | string                                   |          | Target engine; `custom`, `acp` and `a2a` are not supported        |
| `model`   | string                                   |          | Target model; omitted on a new engine means that engine's default |
| `effort`  | string                                   |          | Target effort level                                               |
| `force`   | boolean                                  |          | Required to move the Planner to another engine                    |

### `autoloop_stop`

Terminate the run and stop all role sessions. When the run exists in the run store without a live handle in the current process, throws a diagnostic error (`Autoloop run '<id>' is not running in this process; nothing was stopped. If the run is detached (unfinished, and no live process holds it), workflow_cancel ends it as cancelled without running anything.`) without modifying durable state (`Run not found` is kept for unknown, invalid, or non-autoloop ids).

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `run_id`  | string | yes      |
| `reason`  | string |          |

---

## Ultraapp (14)

Forge tab — turn a structured Q&A interview into a deployed web app reachable at `localhost:19000/forge/<slug>/`. See [`ultraapp.md`](./ultraapp.md) for the operator reference (lifecycle, conventions §1–§7, runtime modes, file layout, HTTP routes).

Deploying needs the Forge router, which `clawo serve` starts. Without it a build stops at
`build-complete`, and `ultraapp_promote_version`, `ultraapp_start_container` and
`ultraapp_stop_container` return `{ ok: false, error: 'router not configured' }`.

### `ultraapp_list`

List all ultraapp runs with title, mode and timestamps. Modes: `interview`, `queued`, `building`,
`build-complete`, `deploying`, `done`, `failed`, `cancelled`. Start a new run with `ultraapp_new`.

(no params)

### `ultraapp_get`

Full snapshot of a run: spec + chat + state.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `runId`   | string | yes      |

### `ultraapp_status`

Lightweight status: mode, timestamps, and the failure reason if any.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `runId`   | string | yes      |

### `ultraapp_new`

Create a fresh run and start the interview session. Returns `{ ok, runId }`. The first question arrives via `ultraapp_get`.

(no params)

### `ultraapp_answer`

Submit an answer to the current interview question.

| Parameter  | Type   | Required | Description                                                          |
| ---------- | ------ | -------- | -------------------------------------------------------------------- |
| `runId`    | string | yes      | Run id                                                               |
| `value`    | string | yes      | One of the question's `options[].value`, or `''` when using freeform |
| `freeform` | string |          | Free-form text when none of the options fit                          |

### `ultraapp_add_file`

Reference a local example file by absolute path (under `$HOME` or `/tmp`; symlinks and dotfiles are rejected). The interview extracts metadata from it. To upload a file from a browser, use the dashboard.

| Parameter      | Type   | Required |
| -------------- | ------ | -------- |
| `runId`        | string | yes      |
| `absolutePath` | string | yes      |

### `ultraapp_spec_edit`

Apply RFC 6902 JSON Patch ops to the AppSpec mid-interview.

| Parameter | Type     | Required |
| --------- | -------- | -------- |
| `runId`   | string   | yes      |
| `patch`   | object[] | yes      |

### `ultraapp_build_start`

Validate the spec strictly (shape + cross-refs + DAG) and enqueue the build. Council picks it up FIFO.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `runId`   | string | yes      |

### `ultraapp_build_cancel`

Abort an active build. Council sessions are stopped and the worktrees are left as-is for inspection.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `runId`   | string | yes      |

### `ultraapp_feedback`

Done-mode feedback. Haiku classifier routes into `cosmetic` (Opus patcher), `spec-delta` (focused interview + auto-rerun), or `structural` (suggest fresh run). Before the run reaches `done`, the text goes to the interview as a free-form answer instead.

| Parameter | Type   | Required | Description             |
| --------- | ------ | -------- | ----------------------- |
| `runId`   | string | yes      | Run id                  |
| `text`    | string | yes      | The feedback (1+ chars) |

### `ultraapp_promote_version`

Make a version the one serving the app. A version deployed before is swapped in: the live container/process is stopped, the target's is started, and the router map is updated; if the target does not start, the previous version is put back. A version never deployed (a patched one, typically) is built and deployed first, which replaces the live version.

| Parameter | Type   | Required | Description                          |
| --------- | ------ | -------- | ------------------------------------ |
| `runId`   | string | yes      | Run id                               |
| `version` | string | yes      | Target version label (`v1`, `v2`, …) |

### `ultraapp_start_container`

Start the container/process for the active version (no-op if already running).

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `runId`   | string | yes      |

### `ultraapp_stop_container`

Stop the container/process without deleting any state.

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `runId`   | string | yes      |

### `ultraapp_delete`

Stop + remove the run completely (sessions, container, on-disk state, router entry).

| Parameter | Type   | Required |
| --------- | ------ | -------- |
| `runId`   | string | yes      |

---

## Workflow & Verification (8)

Full semantics in [`workflow.md`](./workflow.md) and
[`verification.md`](./verification.md).

### `workflow_start`

Start a durable run. Every state transition is checkpointed to disk, so a run
survives a process restart and can be resumed.

| Param             | Type                                       | Notes                                                                                                                                                                                                                                                                                              |
| ----------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spec`            | object                                     | `WorkflowSpec`: `{ name, nodes[], cwd?, contract?, maxNodeVisits? }`                                                                                                                                                                                                                               |
| `template`        | `solve` \| `council` \| `fanout` \| `goal` | Build a built-in instead of supplying `spec` (default `solve` when `spec` is omitted)                                                                                                                                                                                                              |
| `task`            | string                                     | Required with `template`; for `goal` it is the objective                                                                                                                                                                                                                                           |
| `agents`          | array                                      | Up to 16 `{ name, engine?, model?, effort?, persona? }` (default one agent named `agent`); not used by `goal`                                                                                                                                                                                      |
| `reviewers`       | array                                      | `solve` only — up to 8, same agent binding, for final reviewers                                                                                                                                                                                                                                    |
| `implementer`     | object                                     | `solve` only — `{ engine?, model?, acpAgent?, a2aAgent? }` for the agent that writes the change                                                                                                                                                                                                    |
| `humanGate`       | boolean                                    | `solve` only — park for approval before anything is written                                                                                                                                                                                                                                        |
| `maxRounds`       | number                                     | `council` only — max collaboration rounds, default 15                                                                                                                                                                                                                                              |
| `maxRepairs`      | number                                     | `solve` / `goal` — repair attempts, default 3 for `solve`, 1 for `goal`                                                                                                                                                                                                                            |
| `engine`          | string                                     | `goal` only — who runs the goal: `claude`, `codex`, `agy`, `grok`, `cursor`, `opencode`, `acp` or `a2a` (default: the configured default engine). On the last six clawo runs the loop turn by turn unless `nativeGoal` ([workflow.md](./workflow.md#on-other-engines))                             |
| `acpAgent`        | string                                     | `goal` with `engine: "acp"` — the ACP agent preset                                                                                                                                                                                                                                                 |
| `a2aAgent`        | string                                     | `goal` with `engine: "a2a"` — the A2A agent, a preset id or its URL                                                                                                                                                                                                                                |
| `model`           | string                                     | `goal` only — model (default: the engine's own)                                                                                                                                                                                                                                                    |
| `tokenBudget`     | number                                     | `goal` only — tokens the goal may spend                                                                                                                                                                                                                                                            |
| `nativeGoal`      | boolean                                    | `goal` only — run the engine's own goal loop instead of clawo's turn loop, on an engine that has one (Antigravity, Grok, Cursor, OpenCode 2); refused where it has none. Claude Code and Codex run their own loop either way. See [workflow.md](./workflow.md#native-goal-loops)                   |
| `claudeAccount`   | string                                     | `goal` on Claude Code — the account, or `auto` for the rotation; at a usage limit the goal moves to the next account                                                                                                                                                                               |
| `fallbackEngines` | string[]                                   | `goal` only — engines the objective goes on on, in order, when the goal stops on a usage limit (goal engines: `codex`, `agy:<model>`, `acp:<preset>`, …), in the same node, with what the engine before handed over; spend and tokens add up across engines. See [workflow.md](./workflow.md#goal) |
| `launcher`        | string[]                                   | `goal` only — argv prefix the engine runs under (e.g. a sandbox wrapper); it runs with your authority                                                                                                                                                                                              |
| `isolation`       | `'worktree'`                               | `solve` / `goal` — run in a git worktree of HEAD; the work is committed to a local branch `clawo/<runId>` when the run ends ([workflow.md](./workflow.md#isolation-and-spend))                                                                                                                     |
| `maxBudgetUsd`    | number                                     | Template runs — spend cap for the whole run in USD                                                                                                                                                                                                                                                 |
| `forum`           | boolean \| object                          | Any template — a forum the run's agents share while they work ([workflow.md](./workflow.md#the-run-forum)); the `council` template's seats have one unless `false`; a spec sets `forum` at its top level                                                                                           |
| `cwd`             | string                                     | Working directory                                                                                                                                                                                                                                                                                  |
| `runId`           | string                                     | Explicit id                                                                                                                                                                                                                                                                                        |
| `contract`        | object                                     | Acceptance contract — see below                                                                                                                                                                                                                                                                    |

Returns `{ runId, workflow, state, nodes }` and runs in the background. The `goal` template runs a
Codex `/goal` on one `codex-app` thread, then the contract, then repairs on the same thread; see
[workflow.md](./workflow.md#goal).

### `workflow_status`

`{ runId, events? }` → run state, per-node status, `outcome`, `outcomeReason`,
`verdict`, `evidenceId`, `costUsd`, `consensusVotes`, and the last N events when
`events` is given; plus three answers kept apart: `execution` (did the nodes run to
the end; `suspended` while a run whose process stopped waits for a resume), `resume` (`count` and the `last` resume) and `verification` (outcome,
evidence, and the fingerprints of the rules behind the verdict and of the run's
contract, with any `contractDrift`; `unknown` on a record from before fingerprints).

`outcome` is `verified` (a contract passed), `refuted` (it failed), or
`unverified` (**nothing checked the work**, which is not the same as a failure):
either no contract was declared, or a pass no longer stands because the tree
changed after it or an abandoned attempt was still running, in which case
`outcomeReason` says why. `verdict` is the most recent verifier result: its node,
`evidenceId` and the tree digest it was taken at.

### `workflow_list` / `workflow_resume` / `workflow_cancel` / `workflow_steer` / `workflow_approve`

- `workflow_list({ workflow?, state?, limit? })` — newest first (`limit` default 25), survives
  restarts. `state` is one of `pending`, `running`, `awaiting_human`, `verifying`, `completed`,
  `failed`, `cancelled`.
- `workflow_resume({ runId, agentCustomEngineRefs?, contract?, nodeContracts? })` — nodes already
  succeeded are not re-run; the node that was in flight is retried, because a half-finished node left
  no result to trust. A run whose agents used a custom engine needs `agentCustomEngineRefs`
  (`{ "<agent>": "<REF>" }`, resolved from `CLAWO_CUSTOM_ENGINE_<REF>` on the orchestrator's host).
  `contract` (and `nodeContracts`, by verifier node id) declare the rules as you hold them now: never
  applied, and when they differ from the run's the result carries `contractDrift` (see
  [verification.md](./verification.md#which-rules-a-verdict-was-reached-under)).
- `workflow_cancel({ runId })` → `{ cancelled }` — ends a run this process is running, or one no process holds
  (suspended by a shutdown, or left by a process that ended without stopping it); `false` for a finished run
  and for one another live process holds. `workflow_status` reports a run no process holds as
  `execution: suspended`, and `workflow_list` gives it `detached: true`.
- `workflow_steer({ runId, text })` → `{ steered }` — the text is **prepended** to the next agent
  or goal node's prompt, and a goal that is running gets it in its turn. It is also posted on the
  run's forum as the user's (`FIX: <first line>`, the whole text as its body), so agents running on
  a run with a forum get it at once and later agents see it in their brief; a node that gets it both
  ways is handed it once. Steers not yet consumed are delivered after a restart too. `steered` is
  false when the run is not live in this process.
- `workflow_approve({ runId, approved, comment? })` — answers a `human_gate` node. A run
  parked before the server restarted is resumed with the answer attached, so it
  needs no separate `workflow_resume`. Returns `{ answered: false }` when the run
  is not parked at a gate. The gate asked on the run's forum (`ASK @user: <first line of its
prompt>`, from the orchestrator); the answer is posted there as the user's, `DONE: approved` or
  `FAIL: rejected`, answering that ASK, with `comment` as its body. A comment is also queued as a
  steer, so the next agent hears it whether or not the run's agents are on a forum. Only this call
  answers a gate; nothing reads an answer from a post.

### `workflow_forum`

A run's forum (see [workflow.md](./workflow.md#the-run-forum)), from outside the team.
`{ runId, action, postId?, title?, body?, author?, re?, to?, as? }` → `{ result }`. Every run
keeps its runtime's posts on its forum — steers (`FIX: …`, the user's), each agent's output when it
finishes (`DONE: <agent> output`), a gate's `ASK @user` and its answer, the verifier's `WIN` or
`FAIL` — whether or not its spec sets `forum`, so `list`, `read` and `metrics` work on any run.
They also take a session forum's id (`fm-…`).

- `list` — every post's `id`, `ts`, `from`, `tags`, `to`, `title`, `score`, and `authority`:
  who it speaks for — `user` or `orchestrator` only when the forum's ledger, written by the
  runtime alone, vouches for it, `agent` otherwise.
- `read` — one post (`postId`) in full, with its `authority`.
- `post` — adds one to a run whose agents are on a forum (otherwise it is refused; `workflow_steer`
  reaches the next agent of any run). `author` is who it speaks for: `orchestrator` (default) or
  `user`, as when answering an agent's `ASK @user`; it is written through the runtime, vouched for,
  and stored at once. `re` names the posts it answers (`["p00012"]`), `to` the agents it is for,
  beside those named with `@name` in its text. `as` posts as that agent instead (`user` or
  `orchestrator` there mean the same as `author`; giving both, different, is refused). A name in
  `to` that is not on the forum is refused. `title`
  starts with a tag. Members running now get it by the forum's push rules: the user's and the
  orchestrator's posts reach the agents they name, or every agent when they name none. The post
  comes back with `notes`: what its poster should know (no tag, a name not on the forum, an
  addressee that has finished or not started).
- `metrics` — posts by agent and tag, the runtime's posts apart (`runtime`: by `via` and author),
  every ASK with its first answer and the time to it, the open ASKs, and for each post that names an
  agent when that agent first had it (pushed, in a digest, in its brief, at the top of its next forum
  command, in a turn, or read) or, if it never did, the later agent that had it instead (`handedTo`);
  `unseenMentions` counts the posts nobody saw, `handedMentions` the handed ones.

Reading through this tool is not recorded as an agent's read. A run bound to another run's forum —
a fan-out goal agent's child run, or a subflow's child run when the parent's agents share a forum —
reaches that forum.

### `verify_run`

Run an acceptance contract against a directory outside any workflow — for a plain
`session_send` that edited a repo, say. `{ cwd, contract, baseSha?, label? }` →
the evidence bundle, stored under `~/.claw-orchestrator/wf/<label>/evidence/`. A
`label` that is the id of an existing workflow run is refused.

Without `baseSha`, `diff_policy` sees untracked files only. `verify_run` has no record of
the tree before the work, so `protectTests` does not apply to it. It runs the checks once and
spawns no repair session, so `fixOnFailureRounds` does not apply either.

### The `contract` parameter

```jsonc
{
  "id": "ship-it",
  "fixOnFailureRounds": 2,
  "checks": [
    { "type": "command", "cmd": "npm", "args": ["test"], "timeoutMs": 600000 },
    { "type": "command", "cmd": "npm", "args": ["run", "lint"], "required": false },
    { "type": "http", "url": "http://localhost:3000/health" },
    { "type": "screenshot", "url": "http://localhost:3000/", "viewports": [{ "width": 1440, "height": 900 }] },
    { "type": "diff_policy", "forbidPaths": ["configs"], "maxFiles": 40 },
    { "type": "file", "path": "dist/index.js" },
    { "type": "metric", "cmd": "node", "args": ["bench.js"], "json": "ms", "direction": "lower", "minDelta": 5 },
  ],
  "protectPaths": ["bench/fixtures"],
}
```

`protectTests` (default on) refutes a workflow run whose test files, test configuration or
lint/type-check configuration changed during it; set it to `false` when changing tests is the
task. `protectPaths` names more files or directories to protect the same way, and scripts a
check runs by path are protected without being named. See
[verification.md](./verification.md#protected-tests).

A `metric` check reads a number from a command's output and holds it to `min`/`max`, and with
`minDelta`/`maxRegression` to the same command run on the run's base commit — "better than
before", measured on both trees. See [verification.md](./verification.md#metric-and-the-base-commit).

Checks run code the agent wrote, outside its sandbox. In a run where an agent worked in a sandbox
(Codex by default), command and metric checks get a minimal environment with nothing named like a
secret; `passEnv` lets named variables through, and `checkEnv: "minimal" | "inherit"` decides it
either way. See [verification.md](./verification.md#the-checks-environment).

**Declare it yourself.** Never copy a contract out of an agent's output: an agent
that writes its own acceptance criteria is grading itself, which is the problem
contracts exist to solve. Unrecognised fields are dropped before anything runs,
and a `command` check is argv — there is no shell string to inject into.

`required` defaults to true; a failing non-required check is recorded in the
evidence bundle without refuting the run.

`screenshot` captures and stores images. It does not compare pixels and is not
visual regression testing.
