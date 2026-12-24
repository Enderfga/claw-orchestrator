<p align="center"><img src="./assets/teaser.webp" alt="Claw Orchestrator: one runtime over Claude Code, Codex, Antigravity, Grok Build, Cursor, OpenCode, ACP and A2A agents, where agents on different engines work together inside one task" width="100%"></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg">
    <img src="./assets/logo.svg" alt="Claw Orchestrator" width="420">
  </picture>
</p>

<h3 align="center">A Unified Runtime for Coding Agent CLIs</h3>

<p align="center">
  📦 <a href="https://www.npmjs.com/package/@enderfga/claw-orchestrator">npm</a> •
  📖 <a href="./skills/references/getting-started.md">Documentation</a> •
  📰 <a href="https://enderfga.cn/blog/clawo/">Blog</a> •
  🎬 <a href="https://enderfga.cn/clawo/demo.mp4">Demo video</a> •
  📝 <a href="./CHANGELOG.md">Changelog</a> •
  📚 <a href="#citation">Citation</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@enderfga/claw-orchestrator"><img src="https://img.shields.io/npm/v/@enderfga/claw-orchestrator.svg" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@enderfga/claw-orchestrator"><img src="https://img.shields.io/npm/dm/@enderfga/claw-orchestrator.svg" alt="npm downloads"></a>
  <a href="https://github.com/Enderfga/claw-orchestrator/actions/workflows/ci.yml"><img src="https://github.com/Enderfga/claw-orchestrator/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT"></a>
</p>

**Claw Orchestrator** runs Claude Code, Codex, Antigravity, Grok Build, Cursor, OpenCode, any
[Agent Client Protocol](https://agentclientprotocol.com) agent and any remote [A2A](https://a2a-protocol.org) agent
as persistent sessions behind one API. Agents on different engines work together inside one task: an agent hands
work to other engines itself, one model plans while another engine does the work, and a session goes on on another
engine when one hits its usage limit. Everything runs headless, from one command to the end. A run counts as done
only when checks the agent did not write pass, and every turn on every engine is recorded with its model, tokens,
cost and the CLI version it ran on.

## News

- **[2026-12]** v8.15.0: peers — link your clawo with another person's over Tailscale or HTTPS, and your agents message theirs, each owner deciding which of its agents the other may reach (`clawo peer`, [blog](https://enderfga.cn/blog/agent-peers/)).
- **[2026-12]** v8.6.0: each engine's multi-agent features from any engine — agy's `/boost` and `/teamwork`, Claude Code's workflows, grok's deep research, and clawo's own boost, teamwork, best-of-n, deep research and review on any mix of engines (`clawo mode`).
- **[2026-12]** Agent2Figure, built on Claw Orchestrator, was accepted at AAAI 2027 ([arXiv](https://arxiv.org/abs/2612.02439)).
- **[2026-12]** v8.2.0: one forum for every agent on a machine — clawo sessions of any process and the Claude Code, Codex and Antigravity agents in tmux panes message each other, handed over mid-turn or when idle, never typed over a person (`clawo msg`).
- **[2026-12]** v8.1.0: swarms on any engine — a coordinator adds workers on any engines that work and talk on one board (`clawo swarm`).
- **[2026-11]** v8.0.0: agents hand work to other engines themselves (`delegation`), one model plans while another engine works (`executor`), and a session goes on on another engine at a usage limit ([blog](https://enderfga.cn/blog/clawo/)).

## Highlights

- 💬 **One forum for every agent**: clawo sessions of any process, Claude Code, Codex, Antigravity and Grok running in
  tmux panes, and remote agents send each other messages; each is handed over mid-turn or when the agent is idle, never
  typed over a person, and the answer comes back (`clawo msg`, `msg_send`, `clawo hooks install`).
- 🤝 **Peers**: link your clawo with another person's over Tailscale or HTTPS, and your agents message theirs; each
  owner publishes the members the other may reach, and a peer's token opens the forum door and nothing else
  (`clawo peer`).
- 🐝 **Swarms on any engine**: a coordinator on any engine adds workers on any engines, which work on one task and
  talk on one board; clawo hands each the posts that name it and starts its turns, gives authors worktrees of their
  own and lands their branches, so engines with no swarm of their own take part (`swarm`, `clawo swarm`)
  ([guide](./skills/references/sessions.md#swarm)).
- 🧩 **Every engine's multi-agent modes, from any engine**: agy's `/boost` and `/teamwork`, Claude Code's workflows,
  Codex's sub-agents and review, and grok's deep research run from a session on any engine — natively, on an engine that has them, or
  as clawo's own boost, teamwork, best-of-n, deep-research and review with agents on mixed engines, every agent held
  to the calling session's permissions and budget (`clawo mode`, `mode` on a send)
  ([guide](./skills/references/sessions.md#modes)).
- 🤝 **Agents that work across engines**: an agent starts agents on other engines in the middle of a turn — or runs
  a mode or an engine command through them — gives them tasks, waits for them and stops them, within the session's
  permissions and budget, by MCP tools, `clawo delegate` or reply blocks on every engine (`delegation`); one model
  talks with you and plans while an executor on another engine does the work, such as Gemini planning for Codex
  (`executor`); a session or goal refused at a usage limit goes on on the next engine with its conversation
  (`fallbackEngines`), and `session_handoff` moves one on request ([guide](./skills/references/sessions.md#delegation)).
- 🔀 **Every engine, the same way**: one set of CLI flags (`--codex`, `--agy`, …, and a default engine set once with
  `clawo config`); structured output, compaction, side questions and plan mode on every engine, done by clawo where
  an engine has none (`clawo capabilities` says which); MCP servers given for one session, never written into the
  user's MCP config; and each engine's own commands, skills and goal loop
  ([guide](./skills/references/multi-engine.md)).
- 🧱 **Writing sessions take turns**: sessions that write to one repository take turns, across every clawo process on
  the machine; read-only sessions and separate worktrees run alongside
  ([guide](./skills/references/sessions.md#workspace-turns)).
- ✅ **Verdicts the agent cannot write**: acceptance contracts (commands, HTTP probes, screenshots, diff policy, file
  assertions, and metrics measured against the base commit) run by the runtime. A run ends `verified`, `refuted` or
  `unverified`. Editing the tests or benchmark its contract runs refutes it, and so do a test runner made unable to
  fail and production code that checks for the test environment; a repro check that already passes on the base
  commit is reported vacuous ([guide](./skills/references/verification.md); [one bug on five engines](./examples/verification-demo/)).
- 💾 **Runs for hours, survives a crash**: workflows are checkpointed, with resume, retry, timeout, cancel and steer;
  `clawo goal` keeps one agent working toward an objective unattended, on any engine
  ([guide](./skills/references/workflow.md)).
- 🧾 **Known cost and provenance**: one per-turn ledger across engines (`clawo runs`), each row with the clawo version
  and the engine CLI's version; a `maxBudgetUsd` cap the runtime enforces on every engine, over a whole delegation
  tree ([guide](./skills/references/observability.md)).
- 🔌 **Fits your tools**: a CLI, an MCP server, an ACP agent for editors, an A2A agent, an OpenAI-compatible endpoint,
  a TypeScript SDK and an OpenClaw plugin ([ways to run](#ways-to-run)).

claude-squad, Conductor and Vibe Kanban are interfaces for running agents side by side in worktrees; Claude Code
subagents and Codex's parallel attempts stay within one vendor. Claw Orchestrator is a headless runtime underneath:
several vendors behind one API, agents of different vendors in one task, durable workflows, and a verification step
the agents cannot edit. They can be used together.

## Quick Start

Requires Node 22+ and at least one engine CLI installed and logged in (`claude`, `codex`, `agy`, `grok` or `opencode`).

```bash
npm install -g @enderfga/claw-orchestrator
clawo serve &    # local runtime + dashboard on 127.0.0.1:18796
```

```bash
clawo solve "The test fails. Fix price.js." --codex \
  --check "npm test" --check "node ../holdout/price.spec.mjs" --wait
clawo verify <runId>    # each check, why it failed, the files that changed
clawo runs --since 1h   # every turn on every engine: model, tokens, cost, verdict
```

```bash
clawo session-start web --agy -m gemini-4-neon-high --executor codex   # Gemini plans and talks, Codex works
clawo session-start lead --claude --delegation --fallback-engines codex
clawo session-send lead "Split the migration across Codex and Antigravity, then review their changes" --stream
```

```bash
clawo fanout "How would you speed up this test suite?" --engines claude,codex,grok --synthesize --wait
clawo goal --objective-file GOAL.md --check "npm run bench:check" --check-timeout 120 --wait
```

The server writes an access token to `~/.openclaw/server-token` and the CLI reads it from there. To sign in the
browser once, open `http://127.0.0.1:18796/login?token=<token>&redirect=/dash`. The token grants full control,
including running commands as the server's user, so keep it private; see
[Security model](./skills/references/getting-started.md#security-model) before exposing the server beyond localhost.

- 🧪 **Acceptance contracts and evidence bundles** ([guide](./skills/references/verification.md))
- 🔁 **Workflows, resume and the goal node** ([guide](./skills/references/workflow.md))
- 🖥️ **Every CLI command** ([guide](./skills/references/cli.md))
- 🧰 **All 89 tools** ([guide](./skills/references/tools.md))

## Ways to run

|                                | For                                                                                      | Start here                                                                                           |
| ------------------------------ | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| **CLI and dashboard**          | Terminals and scripts                                                                    | `clawo serve`, then [`cli.md`](./skills/references/cli.md)                                           |
| **MCP server**                 | Claude Code, Claude Desktop, Cursor, Cline, Continue, Zed, Windsurf, Goose, Hermes Agent | `claude mcp add clawo -- clawo-mcp`, then [`mcp.md`](./skills/references/mcp.md)                     |
| **ACP agent**                  | Zed, JetBrains, Neovim, Emacs, the VS Code ACP extension, dsh                            | `clawo acp`, then [`acp.md`](./skills/references/acp.md)                                             |
| **OpenAI-compatible endpoint** | Any OpenAI SDK client or webchat, without changing call sites                            | `POST /v1/chat/completions` ([`openai-compat.md`](./skills/references/openai-compat.md))             |
| **A2A agent**                  | Any A2A 1.0 client or agent                                                              | `clawo serve`, Agent Card at `/.well-known/agent-card.json` ([`a2a.md`](./skills/references/a2a.md)) |
| **TypeScript SDK**             | Embedding the runtime in your own service                                                | `import { SessionManager } from '@enderfga/claw-orchestrator'` (below)                               |
| **OpenClaw plugin**            | Every OpenClaw agent gets all 89 tools                                                   | `curl -fsSL https://raw.githubusercontent.com/Enderfga/claw-orchestrator/main/install.sh \| bash`    |

```ts
import { SessionManager } from '@enderfga/claw-orchestrator';

const manager = new SessionManager();
await manager.startSession({ name: 'fix-tests', engine: 'claude', cwd: '/project' });
const result = await manager.sendMessage('fix-tests', 'Fix the failing tests');
await manager.shutdown(); // stops the sessions and the manager's timers, so the process can exit
```

From an MCP host, ask for `workflow_start` with template `solve`, a task, and a contract such as
`{"checks":[{"type":"command","cmd":"npm","args":["test"]}]}`. In an ACP editor, the model selector is grouped by
engine, so one dropdown switches between Claude, Codex, Antigravity, Grok and Cursor models mid-session.

## Engine compatibility

| Engine      | CLI            | Tested version                                                                                                                                                             |
| ----------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | `claude`       | 2.1.354                                                                                                                                                                    |
| Codex       | `codex`        | 0.179.0                                                                                                                                                                    |
| Antigravity | `agy`          | 1.6.1                                                                                                                                                                      |
| Grok Build  | `grok`         | 1.0.104, 2.0.25 (the unified build)                                                                                                                                        |
| Cursor      | `cursor-agent` | 2026.12.15, and the unified Grok CLI 2.0.25 under that name                                                                                                                |
| OpenCode    | `opencode`     | 1.19.6, 2.6.6                                                                                                                                                              |
| ACP agent   | any            | Kimi Code 2.9.1, Qwen Code 0.29.7, Qoder CLI 1.1.108, CodeBuddy Code 2.190.0, TRAE CLI 0.221.0, MiniMax Code 0.8.5, dsh 0.2.1-rc.2, Grok Build 2.0.25, Cursor 2026.12.04, Antigravity 1.5.27 |
| Custom CLI  | any            | Step Code 0.1.9 (`step-code`), ZCode 4.2.0 (`zcode`), or any `CustomEngineConfig`                                                                                                                  |
| A2A agent   | any            | A2A 1.0, JSON-RPC binding (`@a2a-js/sdk` 1.3.0 and its samples)                                                                                                            |

An agent that serves the Agent Client Protocol on stdio runs as
[`engine: 'acp'`](./skills/references/multi-engine.md#acp-agents-engine-acp); any other coding CLI that runs as a
subprocess can be wired up as a [custom engine](./skills/references/multi-engine.md#custom-engine-engine-custom).

<details>
<summary><b>How the table stays current</b></summary>

The versions above are what the weekly sweep last ran. `scripts/sweep.ts` measures each core engine's installed,
pinned and upstream version, diffs the flags the wrapper passes against the binary's `--help` and, for Claude Code
and Cursor, against the options their own JavaScript declares, hidden ones included, lists each engine's built-in
slash commands (Codex: its app-server methods) and holds every listed name to a recorded decision, runs one live turn
**through the real wrapper class**, checks on a scratch copy that a session option does not rewrite the user's engine
config, smokes the ACP and MCP entry points, and checks `src/models.ts` against the OpenAI, Anthropic and xAI
published price tables. No model judges any of it, so the check that reports a wrapper as broken does not share the
wrapper's failure modes.

`scripts/sweep-workflow.json` wraps the same script as a durable run on this project's own kernel: verifier → router
→ an agent that drafts the alignment on a `sweep/<date>` branch → a human gate. A person reviews and merges; the
orchestrator does not edit its own code unattended.

</details>

## All features

| Capability                   | What it does                                                                                                                                                                                                                                                                                                                                                                                      | Reference                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| **Persistent sessions**      | Long-lived agents kept alive across requests, with context, tool, model and worktree control.                                                                                                                                                                                                                                                                                                     | [`sessions.md`](./skills/references/sessions.md)                                             |
| **Multi-engine runtime**     | One interface and one set of CLI flags over the engines above, any ACP agent, and custom CLIs; a configurable default engine.                                                                                                                                                                                                                                                                     | [`multi-engine.md`](./skills/references/multi-engine.md)                                     |
| **Session handoff**          | Moves a live conversation to another engine or model in the same workspace; the old session keeps running.                                                                                                                                                                                                                                                                                        | [`sessions.md`](./skills/references/sessions.md)                                             |
| **Engine features**          | Each engine's own commands and skills, quota, side questions, rewinds, a model per send, live model switches and its own goal loop (`session_command`, `engine_quota`, `session_aside`, `session_rewind`, `nativeGoal`).                                                                                                                                                                          | [`sessions.md`](./skills/references/sessions.md#engine-commands)                             |
| **Modes**                    | agy's `/boost`, `/teamwork` and `/swarm`, Claude Code's workflows, Codex's sub-agents and review, grok's deep research, best-of-n and goal, asked for by verb from any engine: run natively, by a child on an engine that has it, or as clawo's own with agents on any engine; on a send, a session, a delegate call or a member of a fan-out, council, swarm or executor (`mode`, `clawo mode`). | [`sessions.md`](./skills/references/sessions.md#modes)                                       |
| **Background work**          | A send that launches a Claude workflow, a background sub-agent or a grok research run can wait for its report (`awaitBackground`); the session stays busy and its workspace held until it reports.                                                                                                                                                                                                | [`sessions.md`](./skills/references/sessions.md#background-work)                             |
| **Images and videos**        | Images from Codex (an animated GIF behind its `image_generation_animation` feature) and Antigravity, images and 1–15 s videos from grok and Cursor, returned on the send result as `images` and `videos`, files on your machine.                                                                                                                                                                                  | [`multi-engine.md`](./skills/references/multi-engine.md)                                     |
| **Orchestrated sessions**    | One model plans and talks with you, another engine does the work: Gemini on agy planning for Codex, Claude Code for Codex, any pair (`executor`).                                                                                                                                                                                                                                                 | [`sessions.md`](./skills/references/sessions.md#orchestrated-sessions)                       |
| **Delegation**               | An agent hands work to other engines itself, mid-turn — a task, an engine command or a mode: it starts agents, gives them tasks, waits and stops them, within the session's permissions and budget, by MCP tools, `clawo delegate` or reply blocks on every engine; a job that ends wakes the session (`delegation`).                                                                             | [`sessions.md`](./skills/references/sessions.md#delegation)                                  |
| **Messages between agents**  | One standing forum for clawo sessions of every process, agents in tmux panes and remote agents (an A2A door): messages handed over mid-turn (steer, or agy's, Codex's and Grok's own hooks) or as a turn of the idle recipient, never typed over a person; answers come back (`clawo msg`, `msg_send`, `session_send_to`). Linked peers' agents too, as `<peer>.<member>` (`clawo peer`). | [`inbox.md`](./skills/references/inbox.md)                                                   |
| **Swarm**                    | A coordinator on any engine adds workers on any engines, on one board; clawo carries each post to the member it names, gives authors worktrees and lands their branches (`swarm`, `clawo swarm`).                                                                                                                                                                                                 | [`sessions.md`](./skills/references/sessions.md#swarm)                                       |
| **Engine failover**          | A session or goal that hits a usage limit goes on on the next engine of `fallbackEngines`, with the conversation carried over.                                                                                                                                                                                                                                                                    | [`sessions.md`](./skills/references/sessions.md#going-on-on-another-engine-at-a-usage-limit) |
| **MCP servers per session**  | `mcpServers` on Claude Code, Codex, Cursor, OpenCode and ACP agents, given for one session and never written into the user's MCP config.                                                                                                                                                                                                                                                          | [`sessions.md`](./skills/references/sessions.md#mcp-servers)                                 |
| **Workspace turns**          | Writing sessions in one repository take turns, across processes; read-only sessions and separate worktrees run alongside.                                                                                                                                                                                                                                                                         | [`sessions.md`](./skills/references/sessions.md#workspace-turns)                             |
| **Same features everywhere** | Structured output, compaction, side questions and plan mode on every engine, done by clawo where an engine has none; `clawo capabilities` says which.                                                                                                                                                                                                                                             | [`tools.md`](./skills/references/tools.md)                                                   |
| **Live streaming**           | A turn's text and tool calls as they happen: SSE on HTTP, `clawo session-send --stream`, MCP progress, ACP tool updates.                                                                                                                                                                                                                                                                          | [`sessions.md`](./skills/references/sessions.md#streaming-a-turn)                            |
| **A2A, both ways**           | `clawo serve` is an A2A 1.0 agent (`/.well-known/agent-card.json`, JSON-RPC at `/a2a`), and any A2A agent runs as an engine (`--a2a <url>`).                                                                                                                                                                                                                                                      | [`a2a.md`](./skills/references/a2a.md)                                                       |
| **Claude accounts**          | Several Claude accounts, keys or gateways; a session moves to the next one at its usage limit and keeps its conversation.                                                                                                                                                                                                                                                                         | [`multi-engine.md`](./skills/references/multi-engine.md#claude-accounts-and-rotation)        |
| **Verification plane**       | Acceptance contracts the runtime runs itself, metrics against the base commit included, with tamper and vacuity checks and an evidence bundle on disk.                                                                                                                                                                                                                                            | [`verification.md`](./skills/references/verification.md)                                     |
| **Durable run kernel**       | Declarative workflows over `agent`, `goal`, `fanout`, `council`, `verifier`, `human_gate`, `router`, `map`, `swarm` and more, checkpointed; structured output and routing on it, worktree candidates with a winner landed, goals judged by other engines, and workflows an agent writes held to its session.                                                                                      | [`workflow.md`](./skills/references/workflow.md)                                             |
| **Fan-out**                  | One task across N engine/model agents in parallel, with an optional synthesis pass.                                                                                                                                                                                                                                                                                                               | [`tools.md`](./skills/references/tools.md)                                                   |
| **Team forum**               | Every mode's agents — fan-out, council, autoloop, ultraplan/ultrareview, workflow nodes, sessions — talk over their run's forum; the user's steers and the runtime's messages go there too, each framed by who wrote it.                                                                                                                                                                          | [`workflow.md`](./skills/references/workflow.md)                                             |
| **Council**                  | Parallel agents in isolated git worktrees, voting until they reach consensus.                                                                                                                                                                                                                                                                                                                     | [`council.md`](./skills/references/council.md)                                               |
| **Autoloop**                 | A Planner, Coder and Reviewer iterating on a workspace, each with its own engine and model; you chat with the Planner.                                                                                                                                                                                                                                                                            | [`autoloop.md`](./skills/references/autoloop.md)                                             |
| **Ultraapp**                 | A short structured interview turned into a deployed web app at `localhost:19000/forge/<slug>/`.                                                                                                                                                                                                                                                                                                   | [`ultraapp.md`](./skills/references/ultraapp.md)                                             |
| **ultracode**                | `session_start({ ultracode: true })` lets Claude orchestrate a dynamic workflow of subagents; the `workflow` mode reaches it from any engine.                                                                                                                                                                                                                                                     | [`tools.md`](./skills/references/tools.md)                                                   |
| **Run ledger, spend caps**   | Every turn and every workflow run in a JSONL ledger (`clawo runs`, `--by model`); `maxBudgetUsd` per session or per run, which stops a turn in flight within about 15 seconds of passing it.                                                                                                                                                                                                      | [`observability.md`](./skills/references/observability.md)                                   |
| **OpenAI-compatible proxy**  | `POST /v1/chat/completions` routed to persistent sessions on the engine the model name selects, streamed back in OpenAI shape.                                                                                                                                                                                                                                                                    | [`openai-compat.md`](./skills/references/openai-compat.md)                                   |
| **Dashboard**                | Autoloop, Council and Forge tabs with lifecycle controls and live event streams, and a Runs tab of durable workflow runs.                                                                                                                                                                                                                                                                         | [`dashboard.md`](./skills/references/dashboard.md)                                           |

## Built on Claw Orchestrator

- [ResearchBoost-Agent](https://github.com/DAGroup-PKU/ResearchBoost-Agent): an autonomous agent that profiles,
  optimizes and validates AI training code; its long goal-mode runs use `clawo goal`
  ([blog](https://ydove0324.github.io/hx_resume/blog/researchboost/)).
- [Agent2Figure](https://github.com/Enderfga/Agent2Figure): evidence-grounded scientific figure generation via
  geometry compilation to editable vectors, AAAI 2027 ([arXiv](https://arxiv.org/abs/2612.02439)).
- [Declare, Compile, Look](https://openreview.net/forum?id=Romd50Ce0w): coordinate-free layout generation with
  vision-in-the-loop repair, ECCV 2026 Workshop on Multimodal Digital Agents (talk).

Using Claw Orchestrator in a project or paper? Open a pull request to add it here.

## Citation

If Claw Orchestrator helps your research, please cite its
[technical report](https://doi.org/10.5281/zenodo.23874036):

```bibtex
@techreport{fang2026claworchestrator,
  title     = {Claw Orchestrator: A Unified Runtime for Coding Agent CLIs},
  author    = {Fang, Guian},
  year      = {2026},
  publisher = {Zenodo},
  doi       = {10.5281/zenodo.23874036},
  url       = {https://doi.org/10.5281/zenodo.23874036}
}
```

Research built on Claw Orchestrator:

```bibtex
@misc{researchboost2026infra,
  author = {{ResearchBoost Team}},
  title  = {{ResearchBoost}: {RSI} starts with Infra},
  year   = {2026},
  url    = {https://ydove0324.github.io/hx_resume/blog/researchboost/}
}

@misc{fang2026agent2figure,
  title         = {Agent2Figure: Evidence-Grounded Scientific Figure Generation via Geometry Compilation to Editable Vectors},
  author        = {Fang, Guian and Liu, Mengsha and Shou, Mike Zheng},
  year          = {2026},
  eprint        = {2612.02439},
  archivePrefix = {arXiv},
  primaryClass  = {cs.CV}
}

@inproceedings{fang2026declare,
  title     = {Declare, Compile, Look: Coordinate-Free Layout Generation with Vision-in-the-Loop Repair},
  author    = {Fang, Guian and Liu, Mengsha and Shou, Mike Zheng},
  booktitle = {ECCV 2026 Multimodal Digital Agents Workshop},
  year      = {2026},
  url       = {https://openreview.net/forum?id=Romd50Ce0w}
}
```

## Contributing

See [`CONTRIBUTING.md`](./CONTRIBUTING.md). Run `npm run build && npm run lint && npm run format:check && npm run test`
before submitting.

## License

MIT, see [`LICENSE`](./LICENSE).
