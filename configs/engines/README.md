# Community engine presets

Each `*.json` here describes one third-party coding CLI or remote agent, so a caller can
name it by id instead of retyping its configuration. A preset carries exactly one of three
blocks:

- `engine` — a `CustomEngineConfig`, started with `engine: "custom", customEngine: "<id>"`
  (`clawo session-start <name> -e custom --custom-engine <id>`);
- `acp` — an agent that serves the Agent Client Protocol on stdio, started with
  `engine: "acp", acpAgent: "<id>"` (`clawo session-start <name> -e acp --acp-agent <id>`);
- `a2a` — a remote agent that serves the Agent2Agent protocol (A2A 1.0) over HTTPS, reached
  with `engine: "a2a", a2aAgent: "<id>"` (`clawo session-start <name> --a2a <id>`). None is
  bundled yet.

The `id` is lower-case kebab-case, 3–40 characters, and the filename must match it.
`clawo engines` lists what is bundled:

| Preset         | Block    | Runs                 |
| -------------- | -------- | -------------------- |
| `zcode`        | `engine` | `zcode-claw-adapter` |
| `step-code`    | `engine` | `step -p --mode json` |
| `kimi-code`    | `acp`    | `kimi acp`           |
| `minimax-code` | `acp`    | `mcode acp`          |
| `qwen-code`    | `acp`    | `qwen --acp`         |
| `qoder`        | `acp`    | `qodercli --acp`     |
| `codebuddy`    | `acp`    | `codebuddy --acp`    |
| `traecli`      | `acp`    | `traecli acp serve`  |
| `dsh`          | `acp`    | `dsh --profile acp`  |
| `grok`         | `acp`    | `grok agent stdio`   |
| `cursor`       | `acp`    | `cursor-agent acp`   |
| `agy-acp`      | `acp`    | `agy acp`            |

These are **community** entries. This project validates their schema and ships
them; it does not claim they work. What stands behind a preset is its
`provenance` block: a named maintainer, the engine version they ran it against,
and the date. The bar is an attributable claim rather than a run by a maintainer
here because most of these CLIs are gated behind credentials this project does
not hold; see
[`src/engine-presets.ts`](https://github.com/Enderfga/claw-orchestrator/blob/main/src/engine-presets.ts).

A preset never contains protocol translation. If the CLI speaks its own wire
format rather than something `CustomEngineConfig` can already describe, the
adapter belongs in your own package as a binary, and the preset points `bin` at
it. The `zcode` preset is an example: its `bin` is `zcode-claw-adapter`, an
adapter published from its maintainer's own repository. An agent that serves ACP
needs no adapter.

Contribution steps, the smoke script, and the full field reference are in
[CONTRIBUTING.md](https://github.com/Enderfga/claw-orchestrator/blob/main/CONTRIBUTING.md#contributing-an-engine).

## Shape

```json
{
  "id": "my-engine",
  "tier": "community",
  "description": "One line on what this engine is and who makes it.",
  "provenance": {
    "maintainer": "your-github-handle",
    "verifiedAgainst": "0.4.2",
    "verifiedOn": "2026-09-02",
    "sourceUrl": "https://github.com/you/my-engine-adapter",
    "smokeUrl": "https://gist.github.com/you/..."
  },
  "engine": {
    "name": "my-engine",
    "bin": "my-engine-adapter",
    "binEnv": "MY_ENGINE_BIN",
    "persistent": true,
    "args": { "print": "-p", "outputFormat": "--output-format", "outputFormatValue": "stream-json" }
  }
}
```

`id`, `tier` (always `"community"`) and `description` are required, and so are
`provenance.maintainer`, `verifiedAgainst` and an ISO `verifiedOn` date;
`sourceUrl` and `smokeUrl` are optional in the schema, and `smokeUrl` is expected
in review. `engine.name`, `engine.bin` and `engine.args` (which may be empty) are
required.

`engine.bin` must be a command name, not an absolute path — one machine's layout
is not a preset. Use `binEnv` so people who installed it elsewhere can point at it.

## ACP agents

An `acp` block takes the place of `engine` and needs no protocol mapping, since
every ACP agent speaks the same protocol: it names the command and its arguments.

```json
{
  "id": "kimi-code",
  "tier": "community",
  "description": "…",
  "provenance": { "maintainer": "…", "verifiedAgainst": "2.3.1", "verifiedOn": "2026-10-24" },
  "acp": { "name": "kimi-code", "command": "kimi", "commandEnv": "KIMI_BIN", "args": ["acp"] }
}
```

`acp.name` and `acp.command` are required; `commandEnv`, `args`, `env`,
`contextWindow`, `pricing` (per million tokens, used only when the agent
reports no cost) and `extension` are optional. `extension` names protocol
extensions of the agent's own that the client reads, registered in code
(`grok`: grok's turn reports, which carry each turn's usage and the turns grok
starts itself; `cursor`: Cursor's todo list and plan-mode plans as the session's
plan, and a config directory of the session's own, so a model the session selects
is not written into the user's Cursor config); a preset cannot define one.
`acp.command` follows the same rule as `engine.bin`: a command name, with
`commandEnv` for an install elsewhere.

A preset does not list an agent's commands, modes or models: the agent advertises
them on each session (`available_commands_update`, `modes`, `configOptions`), and
the session offers what it advertises.

A custom engine whose CLI takes `/commands` in its messages says so with
`"commandStyle": "text"` in its `engine` block, and may list them in `"commands"`
(`[{ "name": "review", "description": "…", "args": "<target>" }]`), which is what
`session_command list` shows; with a list, a name not in it is refused.

## A2A agents

An `a2a` block names a remote agent; its agent card says the rest (its endpoint, whether it
streams, the credential it takes).

```json
{
  "id": "my-agent",
  "tier": "community",
  "description": "…",
  "provenance": { "maintainer": "…", "verifiedAgainst": "1.0", "verifiedOn": "2026-11-29" },
  "a2a": { "name": "my-agent", "url": "https://agent.example.com", "tokenEnv": "MY_AGENT_TOKEN" }
}
```

`a2a.name` and `a2a.url` are required, and the URL must be `https`: a preset is shared, and its
token travels to that URL. `tokenEnv` names the environment variable that holds the token (a
preset never carries the token itself); without it, the variable named after the URL's host,
`CLAWO_A2A_TOKEN_<HOST>[_<PORT>]` (each `.` written `_` and each `-` written `__`), is read when
set. Requests go only to the URL's origin and to the `https` origins `interfaceOrigins` lists
(`["https://api.example.com"]`, for a card that puts its endpoint there); redirects are not
followed. `skill` (a skill id from the agent's card), `session` (session fields for a clawo
agent), `contextWindow` and `pricing` (per million tokens, used only when the agent reports no
usage) are optional. `skill` and `session` need an agent that declares clawo's session extension.
See
[a2a.md](https://github.com/Enderfga/claw-orchestrator/blob/main/skills/references/a2a.md#the-a2a-engine).
