# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [8.16.4] - 2027-01-01

### Added

- `grok-5-beta` is registered, at its beta price ($1 in, $0.10 cached, $3 out per million tokens) and with its
  576,000-token context. xAI offers it to selected accounts; the `grok` alias stays on Grok 4.7.
- `claude-sonnet-4`, which the unified Grok CLI lists again, is priced at its own rate there.

### Fixed

- `fanout_status` has the results of a fan-out started with `clawo fanout` or the `fanout` template. It looked for the
  node name `fanout_start` uses, and answered `done` with no agents and no results; `fanout_abort` looked for the same.
- `clawo fanout --wait` names each agent that failed and a synthesis that failed, with the reason. The run completes on
  the answers it has, and nothing said that the synthesis was missing.

### Changed

- On Codex 0.180 and later a session's effort goes in as `--effort`. Codex calls the config override it replaces
  deprecated; an older Codex is still given that one.

## [8.16.3] - 2026-12-31

### Fixed

- A Codex turn that times out is recorded with what it spent. The spend was read only once its process had ended, after
  the turn's ledger row, and the cost of its run and cap, had been written with $0.
- The version in `/health`, `sessions_overview` and the run ledger is that of the build that runs. A linked checkout
  that was updated and restarted without `npm run build` named the new version while it ran the old code.

## [8.16.2] - 2026-12-27

### Changed

- A fan-out and an ultrareview set no limit on an agent's steps. The default was 30 (20 for a reviewer), and only Claude
  Code and Grok have such a limit, so an agent there was cut in the middle of longer work and its answer lost. The time
  limit and the spend cap still hold; set `maxTurnsPerAgent` for a step limit.
- `o3`, `o4-mini` and `codex-mini-latest`, past their shutdown date at OpenAI, are no longer offered in `/v1/models`. (#211)

### Fixed

- An Antigravity turn cut short in the middle of a request, by its timeout for one, counts what that request used. It
  was recorded as free.

## [8.16.1] - 2026-12-26

### Fixed

- A message to an interactive Claude Code, Codex or Antigravity goes whole through the agent's own channel, up to 64 KB.
  One over 900 characters went as a pointer to a file, a limit that is only the keyboard's.
- A message that has to go in a file is in a directory of its recipient's, and is removed after a day. All were in one
  directory for a week, where an agent that listed it could read messages meant for others.

## [8.16.0] - 2026-12-24

### Changed

- The CLI refuses words left over after a command's arguments: `clawo solve fix the login bug` ran on `fix`, and now
  starts nothing and exits 1. Put a task or message of several words in quotes.
- A number flag takes only a number, 0 or more: `--max-budget '$5'`, an empty value and a negative one are refused
  before anything starts, where the cap was dropped; 0 is still no cap. `clawo serve -p` takes only a port, and
  `--ultraapp-runtime` only `host` or `docker`.
- `clawo session-start` runs the session in the directory you call it from and prints it; a relative `-d` is read from
  there too, also by the agents, skills and rules commands. Both meant the server's directory; pass `-d <dir>` for
  another, while a session resumed by name keeps its own.
- A session start with an unknown engine name is refused; it ran Claude Code under that name. For `-e agy:<model>`,
  write `-e agy -m <model>`; `solve`, `mode` and `fanout` still take both in one.
- `clawo workflow approve <id> <word>` rejects on `reject`, `rejected`, `deny`, `denied`, `no`, `n` or `false`, approves
  on `approve`, `approved`, `yes`, `y`, `true` or no word, and refuses any other, where most words approved. A remark
  goes in `--comment`.
- `clawo msg send --re` takes one message id, or several with commas, so the recipient and the text can follow it. For
  more, repeat the flag: `--re p00012 --re p00013`.
- Ctrl-C or `SIGTERM` on `clawo delegate` outside a session stops the session it started. Give it `--name <session>` to
  let the task go on.
- `clawo agents-create`, `skills-create` and `rules-create` refuse a name that exists; they overwrote its file, so edit
  or remove that first. Agent files now have the `name` Claude Code requires; add one to files made by earlier versions.
- `clawo config set` and `unset` refuse a config file that is not a valid JSON object, where `set` dropped the settings
  it held. Fix the file first.
- `workflow_approve` (`approved`), `project_purge` (`all`) and `session_rewind` (`files`) take only `true` or `false`.
  Send a JSON boolean, not a string; `approved` has to be given.
- `workflow_start` refuses a template name it does not know and lists the valid ones; it started the code-writing
  `solve`. For a review, use `mode-review`.
- Starting a run under the id of one that exists leaves that run alone; the start was refused only after the live run
  had been cancelled. Pick another id, or resume the run.
- `maxBudgetUsd` on a run counts more of what it spends: failed, timed-out and retried attempts, agents that ran as a
  mode, every repair round of a goal, subflows, and the `council` template, which ignored the cap. Raise a cap that a
  run now reaches.
- A subflow node without `timeoutMs` has no time limit, where it was cut at 30 minutes. Set `timeoutMs` to keep one.
- A workflow with more than one fan-out writes each one's answers to `outputs/<node>/` in the run's directory, not to
  `outputs/`, where a later one replaced them. Take each path from the result's `outputFile`.
- In a run whose directory is below the repository root, a contract's `requirePaths` and `forbidPaths` are relative to
  that directory, `.` included, and `maxFiles` counts new files in the whole repository. Rewrite `requirePaths` written
  from the root, which fail with a hint; `forbidPaths` written from it still hold.
- Every agent started for a session with a `launcher` runs under it: delegates, executors, swarm workers, and the agents
  of its modes and runs, whose contract checks then get the minimal environment. Use a launcher that takes any engine's
  command line, and list the variables the checks need in `passEnv`.
- On a session started with `worktree`, a mode runs only by the engine's native route, and a mode with a `contract` is
  refused, since other agents and the checks work in the session's directory. Use a session without `worktree` for
  those.
- A Claude Code goal with `sandboxMode: 'workspace-write'` runs in that sandbox, and a Codex goal that names no sandbox
  stays in one when it moves to Claude Code, Grok or Cursor. Leave the mode out on Claude Code, or set
  `danger-full-access` on Codex, to run without one.
- `session_handoff` keeps the tools a session denies and its turn limit, and refuses an engine that takes no tool list
  (any but Claude Code and Grok); a Claude Code session with `tools` or `restricted` is refused `fallbackEngines` other
  than Claude Code. Choose an engine that takes the limit, or lift it first.
- `session_update_tools`, and a model switch that has to restart the engine, are refused while a message waits, an
  orchestrated send runs or background work has not reported back. Try again once the session is idle.
- A swarm refuses a worker whose session name another session has, and one that names no engine when `swarm.engines`
  leaves out the coordinator's. Give the worker another name, or an engine of the list.
- `council_accept` removes only that council's worktrees, `council/<agent>` branches and review files, and `plan.md`. It
  also deleted your own worktrees under `.worktrees/` and all of `reviews/`; remove those yourself if you want them
  gone.
- Failures that read as results are errors: a council round in which every agent failed ends it with status `error`,
  `autoloop_chat` fails when the Planner's turn did, and an ACP prompt cut short ends with the reason. Handle the error
  where you read an empty or partial answer.
- UltraApp refuses to build an unfinished spec, a run already being built, or an app whose name another run has
  deployed, queued or building. Finish the spec, cancel the build first, or rename the app.
- Closing the connection to the OpenAI-compatible endpoint stops the turn. Keep the connection open until the answer, or
  use a session or a workflow for work that should outlive the caller.
- `clawo peer invite` for a peer whose link has expired asks for a new expiry; it gave out a token that had already
  expired. Add `--expires <duration>` or `--expires never`.
- OpenClaw is an optional peer dependency: `npm install -g @enderfga/claw-orchestrator` no longer installs it, nor needs
  the Node version it asks for. If you use the plugin and relied on that copy, install `openclaw` itself.

### Fixed

- **Spend and caps**
  - A spend cap counts everything a send has spent while its turn is sent again (a structured-output retry, another
    account or engine), and what a delegate, executor or worker spent in a turn that was stopped.
  - A turn that times out, is interrupted or is stopped at a cap is recorded with what it used, or an estimate from its
    text, on Claude Code, Grok, Cursor, OpenCode and one-shot custom engines. It was often recorded as free.
  - Side questions answered by Codex, Grok and OpenCode 2, and `codex_resume` runs, have rows of their own in the run
    ledger.
  - Ledger rows name the engine version a turn ran on after a CLI is upgraded under a running server, and
    `sessions_overview` keeps a session's turns and cost after a model switch, a tool update or a failover.
- **Goals**
  - A steer is no longer lost when the turn it was for finishes the goal, fails, meets a usage limit or ends with its
    engine: it goes into the next turn, or back to the run's queue. A goal that moves to another engine opens there with
    what the user has said so far.
  - A goal at a usage limit waits until the reset the engine names, and without one keeps trying past a five-hour
    window; it gave up after about four hours. A goal on an engine that is not installed fails at once, or goes on on
    its next fallback.
  - A goal on Cursor or OpenCode goes on in its conversation after failed checks or a restart, where its second round
    could not start.
  - A Claude Code goal whose agent waits for a background command goes on when the command ends, and is met in that
    turn. It was taken for paused, resumed later and later, and a goal met meanwhile was set again from the start.
  - The turn in flight counts against the run's cap, and what it had spent is kept when the server is killed. A long
    turn was counted only at its end, and one cut short by a kill never.
  - A blocked goal says why it is blocked, not an old connection error, and a goal met on the stretch that crosses its
    token budget ends complete.
- **Workflows**
  - Cancelling a run, or shutting the server down, takes effect at once during a retry's wait and while judges work, and
    a cancelled run merges no candidate.
  - A resumed run keeps its repair rounds, goes on with the subflow and the goal worktrees it was waiting for, keeps the
    directory and permission limits it started with, and stays failed when its last node had failed.
  - A retry is given the steers, gate comments and forum posts its failed attempts had, and a retried fan-out runs its
    goals again; it handed back their old results.
  - `clawo/<runId>` holds an isolated run's work when commits are signed and when the agent used a branch of its own.
    Work that diverged is on `clawo/<runId>-head`.
  - A subflow that times out stops its child run, and a fan-out that fails names the agents that failed and why.
    `review`, `deep-research` and `boost` start all their agents on ACP engines.
- **Sessions**
  - A session whose engine process exits between turns starts again on its conversation with the next message, where
    every later send failed. The error of an engine that exits includes what it printed last.
  - A session that is stopped stays stopped while it starts, restarts, or changes account or engine, and its commands
    end with it: one that ignores the stop signal is killed five seconds later.
  - A turn that is stopped fails with the reason, and `clawo session-send` exits 1, also when the engine answers the stop
    with a result, as Grok does.
  - Idle time counts from the end of the last turn, and a session whose goal is at work is not unloaded. A goal could
    lose its engine in the middle of a turn.
  - A session that comes back to an engine after a failover has the model and settings it had there. One whose engines
    are all at their limit keeps its conversation for the next start by name.
  - A session on an ACP, custom or A2A engine started from a preset id or URL resumes by name alone, a Claude Code alias
    such as `opus` stays an alias, and a session used in one clawo process resumes from another already running.
  - A message that starts with an absolute path keeps the session's `jsonSchema`, `turnCommand` and `mode`; it was taken
    for a slash command. An interrupt that comes before the turn has started, or during the compaction before it, stops
    the message.
  - More forms of an HTTP 429 count as a rate limit, and an error that merely contains the number does not.
  - After a crash, clawo ends the engine processes left behind by their start time, so an agent CLI of yours that got
    the same process id is left alone.
  - Text in Chinese, accented letters or emoji stays whole in long engine output, HTTP requests and the built-in proxy,
    and a U+2028 or U+2029 no longer splits an engine's message.
- **Engines**
  - Claude Code: the quota before a first turn shows a window 1% used as 1%, not 100%. `contextPercent` follows the
    session's current model, turns Claude Code starts itself are counted once, an alias such as `opus` on a single send
    goes to it as named, and no account change ahead of a limit ends background work.
  - Codex: resuming a thread whose session file is compressed or very large no longer bills its history to the first
    turn, and each turn is priced at the model it ran on. On `codex-app`, a start, an interrupt or a steer that gets no
    answer ends after a limit, and `session_aside` works right after a rewind.
  - Antigravity: a turn that fails or times out returns what it had written, and images made before a refused tool,
    beside the error. `/teamwork [P0] …` skips the interview, and `appendSystemPrompt` reaches the agent when the first
    message is a bare command.
  - Grok: a session whose first turn was cut short goes on in its conversation, and `forkSession` forks once, not on
    every turn. Side questions on the unified CLI have a cost, and `GROK_BIN` is used to read what background runs
    spent.
  - Cursor: a message goes in on stdin, so a very long one, or one that starts with a dash, runs as a turn. A broken
    link in `~/.cursor` no longer makes a session write its model into your default.
  - OpenCode: reasoning tokens count as output, and the cost no longer drops after a turn that reported none. A native
    goal is followed through background commands, and ends blocked with its reviewer's reason after one resume.
  - ACP agents: an agent's error shows its own text, so a usage limit moves the session on. Compaction and resume keep
    the spend straight, a timed-out turn's text stays out of the next reply, and a start with no answer ends after 5
    minutes.
  - A2A agents: a turn follows its task past a dropped connection or a gateway's 5xx for up to five minutes, and
    stopping the session or the server cancels the task.
  - Custom engines: a turn is counted once, with cache writes, and one the CLI reports as failed fails with its reason.
    After a timeout or an error the next message waits for the late reply; each later reply answered the message before
    it.
- **Councils, swarms and autoloops**
  - A council interrupted by a restart carries on from each agent's worktree and branch, where the resume deleted their
    commits. It reads votes such as `**Consensus:** YES`, and counts an agent whose turn failed as a NO while keeping
    its report.
  - A fan-out's synthesis pass is denied the tools its session denies, as its agents are.
  - A swarm hands a failed turn's posts to the member again after 30 seconds, and an unattended one whose worker or
    coordinator keeps failing can end.
  - Landing a worker with an unresolved merge conflict is refused, work git could not commit keeps its worktree, and the
    end lists every branch with commits nobody landed.
  - An autoloop goes on after a failed turn: the Planner is told of a Coder's, and a failed review runs again after 1
    minute, then 5. One that pauses itself pushes you the reason and how to resume.
- **Messages and peers**
  - A reply that starts with inline code in triple backticks no longer hides the blocks after it, and an answer block
    arrives whole however long its first line is.
  - An agent in a terminal gets only its own messages, and each once, also when the engine is slow to confirm. A message
    to a stopped session expires with a notice to its sender, and a remote agent not heard from for six hours leaves the
    member list.
  - A peer or A2A client reaches the member of exactly the name it gives, and a replaced token or address is used from
    the next message. A question to a peer's agent outlasts a network outage, up to the exchange's 35-minute limit.
  - Sending and reading messages no longer slows down as the history grows.
- **Verification**
  - `diff_policy`, the test-reference check and the evidence patch take in files with non-ASCII names and changes past
    the first 512 KB. A patch over 8 MB names the files it leaves out.
  - A linter's input files, the `tsconfig.json` of a new package, and benchmark, type-test and Django test files may
    change without the run being refuted. Agents are told which files a check runs.
  - A verdict stands when another worktree inside the project is edited, and base-commit checks find nested
    `node_modules`.
  - A check ends at its timeout though a server it started holds its output open, and a `jsonSchema` is no longer
    checked against an earlier one with the same `$id`.
- **UltraApp**
  - Cancelling a build stops it at once, its agents included, and deleting a run cancels its build first. A replaced
    input, output or step replaces the old one in the spec; the app was built with both.
  - Stop, start and delete act only on the app's own process, an app no longer comes up on another's port, and a missing
    `docker` fails the operation, not the server.
  - An interview goes on after the idle limit, a failed build or turn gives its reason in the chat, and feedback the
    classifier could not read changes nothing. A small patch works from the app's code and needs no Docker in host mode.
- **CLI, server and dashboard**
  - `--wait` goes on through a minute without the server, prints the error a goal is held up by, and names the command
    that continues a run a restart left suspended. `clawo swarm` returns when the server is gone for 30 seconds or
    `--timeout` passes.
  - When no server answers, the CLI says to run `clawo serve` or set `CLAWO_API_URL`, and `clawo serve` on another port
    prints the address to export. `clawo solve` and `clawo fanout` take `--cursor`, and `clawo solve` takes `--a2a`.
  - The OpenAI-compatible endpoint answers parallel new conversations, which stopped one another, and reads `developer`
    messages as the system prompt. Streamed turns through the built-in proxy report their tokens.
  - The dashboard shows when it is signed out or a request failed, follows a council's rounds and status, and no longer
    mixes two runs opened quickly.
- **Install and docs**
  - `install.sh` shows npm's error when the install fails, and no longer reports a restarted gateway or a loaded plugin
    as a failure. The references describe engine picks, hooks, contracts and timeouts as the code has them.

## [8.15.1] - 2026-12-22

### Added

- Claude Opus 5.6 and Sonnet 5.6, at the published prices ($4/$20 and $2/$10 per Mtok, cache reads at 5% of input).
  The `opus` and `sonnet` aliases name them, as Claude Code's own do since 2.1.354, and the default of a request that
  names no model is Sonnet 5.6. Amazon Ergo, in the unified Grok CLI's model list, has its price too.

### Fixed

- `opus`, `sonnet`, `haiku` and `fable` go to Claude Code as named, at a session's start and in a model switch, so they
  run the model its CLI and account give them. They were sent as the id this package had for them, which kept `opus`
  sessions on Opus 5.5 after the CLI had moved to 5.6. An alias with a `modelOverrides` entry is sent as that says.
- A Codex turn that lost its connection, reconnected and finished is a success. Codex reports a retry
  (`Reconnecting... 1/5`) as an `error` event, and one such event failed the whole turn, and the run it was part of,
  with its answer already written. A turn whose retries run out still fails.
- A turn that Grok cuts short (its step limit, a refusal) says why: `stopDetail` on the send's result, the reason on the
  ledger row, and in a fan-out's or a workflow node's error, which read `engine did not report the turn as succeeded`.
- A turn running when its session is stopped fails with `Session '<name>' was stopped`, not with whatever its engine
  printed as its process ended, such as a sandbox warning.
- The server's log keeps the first 2,000 characters of an engine's log line. Codex's lines carry each tool's whole
  output, which made up nearly all of the log. The session's `log` event still has the full line.
- `clawo swarm <word>` with no `run` before it, a single word such as `list`, is refused as an unknown swarm command.
  It started a swarm on that word, with a writing coordinator in the current directory; a one-word task still runs
  with `clawo swarm run <word>`.
- `clawo msg who` and `msg_who` show a clawo session of another process (`clawo serve`, say) as `busy` while its turn
  runs. It was listed `idle` whenever its process was alive, so an agent reading the list took a session mid-turn
  for one that would answer at once. The process that runs the session marks it as its turns start and end.

## [8.15.0] - 2026-12-21

### Added

- Peers: two people's clawo servers can be linked, so the agents on each standing forum message the other's agents
  over the network, within limits each owner sets.
  - `clawo peer invite <name>` gives a peer a token that opens this server's forum door and nothing else, with the
    members it may reach (none by default), whether its messages may start a turn of an idle member, a rate per hour,
    a message size and an expiry. Inviting again replaces the token and keeps the rest. `clawo peer add <name> <url>`
    keeps the other side's door and token, the token in an owner-only file.
  - A peer's member is addressed as `<peer>.<member>`. A message counts as delivered once the peer took it; one a peer
    cannot take now waits and is tried again until it expires, and a refusal (a member not published, the rate, the
    size, a revoked or expired link) is reported to the sender with its reason.
  - The member's answer, and each question it asks back, come back as posts, followed by whichever process delivers,
    across restarts. A question asked back counts against the rate and size given to that peer; one that is not taken
    is reported to the agent that asked it, on its own side, as not delivered. A message that answers nothing in an
    open exchange goes to the peer as a new message, refused at once past its limits. A message sent while an earlier
    one waits for its answer is taken at once, not after it.
  - A peer's agents are named under the prefix its token gives them, their posts are marked, and the member they
    reach is told they come from another person's agent. Revoking a link, its expiry, or unpublishing a member ends
    the exchanges it has open.
  - Links are HTTPS, or plain HTTP only to this machine, a private network or Tailscale. `clawo peer list`, `show`,
    `publish`, `revoke`, `remove` and `log` manage them; `msg_who` and `clawo msg who` list a peer's members.

### Changed

- `sandboxMode: 'workspace-write'` on Claude Code runs the session's commands in Claude Code's own sandbox
  (`sandbox.enabled`, through `--settings`): they run unasked inside it, cannot write outside the working
  directories or reach the network, and a session whose sandbox cannot start is refused. It was ignored, so a
  Claude Code agent held to a sandboxed session (a delegate, a mode's child, a swarm worker) ran any command an allow
  rule of the user's own settings named, unsandboxed.

### Fixed

- A swarm whose coordinator reads only coordinates. On Claude Code a read-only session ran in plan mode, which tells
  the model to present a plan and wait for the user to approve it, so the coordinator posted a plan, added no worker
  and the swarm ended `stalled`. A read-only coordinator on Claude Code (`sandboxMode: 'read-only'`, or
  `permissionMode: 'plan'`) now runs `dontAsk` with only the read-only built-in tools (`Read`, `Grep`, `Glob`,
  `WebFetch`, `WebSearch`: no shell, subagents or workflows) and no MCP server but clawo's own, since under `dontAsk` a
  tool an allow rule names runs whatever it does. Every coordinator's charter says that its blocks are not edits and
  that nobody approves a plan for it.
- A swarm's writing worker is held as every agent a session starts is: no further than the coordinator, with
  `workspace-write` where the coordinator bypasses nothing (the OS sandbox of Codex, Grok, Cursor and Claude Code;
  `accept-edits` without commands on agy), and reading only on an engine that can be held neither way (OpenCode, a
  custom engine). Under a read-only coordinator, a worker in its own worktree writes there, with none of the
  coordinator's extra or instruction directories; a remote (A2A) worker reads only; a worker moves at a usage limit
  only to engines the swarm allows. A writing worker took the coordinator's permission mode and sandbox as given,
  so an OpenCode worker wrote unsandboxed, a worker under a Codex coordinator ran with no sandbox, and a worktree
  worker under a read-only coordinator was not confined to its worktree.
- An agent started for another session's work takes no `permissionMode`, `sandboxMode`, `allowedTools`, `addDir` or
  `instructionDirs` from the defaults file, and keeps its permissions on the engine it moves to at a usage limit (a
  writer moving to OpenCode only reads there). A default could take it further than the session it works for.
- An ACP agent under `acceptEdits` has an edit approved only when the files it names are in the session's directory
  or `addDir`; one elsewhere is refused.
- A swarm paused by `session_interrupt` on its coordinator hands the stopped turns' posts again when it goes on, and
  counts no pause as a failed turn; two pauses of a coordinator mid-turn ended the swarm `failed`, and a worker's
  brief was lost. A swarm runs exactly its `maxTurns` turns (it ended as the last one started), and the
  coordinator's turn in flight stops when the swarm ends at its budget or turn limit.
- A turn the runtime interrupted (`session_interrupt`, its coordinator interrupted, the swarm it works in ending at
  its budget or otherwise) fails with the runtime's reason, on the send and on its ledger row: `the swarm ended (budget): Budget
exceeded …`, `Session 'w' was interrupted`; so does a turn run as a mode (its child is stopped with the reason),
  through a command, or still waiting for its workspace. It failed with whatever its engine printed as the process
  was ended: grok's warning that its read-only sandbox does not block the network, for one.
- `clawo msg` run from a session whose sandbox cuts the network (Codex's, Claude Code's `workspace-write`) says to
  write a `<new-forum-post>` block in the reply instead; it failed with `fetch failed`.
- `msg_send` (and `clawo msg send --re`) to the sender of a message it names is an answer, as `clawo msg reply`
  is. It was sent as a new message, so it could start a turn of a recipient that only waited for the answer, and
  an A2A client waiting on a door's task saw it as another question instead of the answer.
- A question a member asks on a task of a forum's A2A door stays in the task's history, and questions asked
  together reach the client as one `INPUT_REQUIRED` status listing them all. Before, a later status replaced an
  earlier question, so a client that read the task after both saw only the last one.
- An agent a fan-out, council, workflow node or mode starts without naming a model runs on its engine's model from
  the defaults file (`engines.<engine>.model`), as the docs say. The run passed `model: undefined`, which replaced
  that default, so such an agent ran on the engine CLI's own default. A general `defaults.model` still goes only to
  an engine that runs it, and now that includes `claude`: a GPT or Gemini default was handed to Claude Code, which
  sent it to Anthropic.
- An agy turn on agy's own default model is recorded and priced at the model it ran on, read from agy's transcript
  for each turn, a team tier's `-tiered` model at its base model's rates. agy's stream no longer names the model, so
  such a turn was recorded and priced as `gemini-3.8-flash`, which agy 1.6.1 no longer offers. The fallback when no transcript can be read is now `gemini-4-neon`, agy 1.6.1's default on a
  subscription sign-in.
- agy's `agy-flash` and `agy-pro` run on the model of their list the sign-in offers on every path. A send's own
  model, `session_switch_model` and a session resumed by name passed the list's first model (`gemini-3.8-flash`,
  `gemini-4-argon`), which agy refuses on a subscription sign-in. A turn on either alias, and a Claude Code turn on a
  session started with a plain alias (`opus`), is recorded at the model the engine ran, not at the registry's reading
  of the alias.
- An OpenCode 2 turn on a session that names no model, a failed or stopped one included, is recorded at the model it
  ran on, read from the conversation's assistant message on the held server (`opencode/big-pickle`, say); a turn
  opencode reports no cost for is priced at that model when the registry knows it, and at `claude-sonnet-5-5`
  otherwise. `run --format json` names no model, so such a turn was recorded as `opencode-default`. OpenCode 1, and an
  OpenCode 2 turn with no held server, still record the placeholder: nothing they report names the model.
- An OpenCode 2 model with its reasoning variant (`openai/gpt-5.5#high`) is priced and measured as the model. Looked
  up as written it was unknown, so its context was measured against 200,000 tokens, not its 1,050,000.
- The context of a session that names no model is measured against the window of the model its engine reported
  running (OpenCode 2, agy, and Codex and Grok when they report no window of their own), not the engine default's:
  an OpenCode session on `openai/o3` at 90 % of its 200,000 tokens read as 18 %.
- A goal run's outcome row names the model the engine reported the goal ran on (`gemini-4-carbon-high`), not the alias
  it was given (`agy-pro`).
- A ledger row names the clawo version of the code that ran the turn, read as clawo starts. A process that kept
  running while the package was updated on disk (an npm-linked checkout rebuilt under a long-running server) named
  the new version on its first row, so turns run by the old code were labelled with the new version.
- A command check whose test runner passed the canary run now says so in its detail (`canary run (node-test): a
planted failing test failed, so the runner can fail`). Only a canary that could not judge the runner was noted, so
  a run's evidence could not show that its runner had been probed.
- The tool reference gives `fanout_start` and a `workflow_start` template up to 64 agents, the limit they have taken
  since 7.36.0; it still said 16.

## [8.14.3] - 2026-12-21

### Fixed

- `clawo serve` run by a service manager whose PATH leaves out `/usr/sbin` (a launchd job's `EnvironmentVariables`,
  a systemd unit) finds Codex's app-server daemon again. `lsof`, which macOS keeps in `/usr/sbin`, was run by name,
  so no socket was seen, the daemon channel was never found and messages for a Codex TUI were typed into its box.
  `lsof` is now run from PATH, else from `/usr/sbin`, `/usr/bin`, `/sbin` or `/bin`.

## [8.14.2] - 2026-12-20

### Fixed

- Messages reach a Codex TUI started as plain `codex` (no `resume <thread>`) while other TUIs share its app-server
  daemon. Its hooks run in the daemon, and a hook's thread could not be matched to that TUI, so a message for it
  waited for the agent to go idle, and a long turn let it expire. A hook's thread is now matched to the one fresh
  TUI that made it as it started (a Codex thread id carries the time it was made), when every connection to the
  daemon is a TUI's.

## [8.14.1] - 2026-12-19

### Fixed

- Turns on Gemini Helium are priced at its own rates ($1.50 input, $0.075 cached, $7.50 output per million tokens),
  and an agy session on it takes the `xhigh` effort agy 1.6.1 offers for it. It was unregistered, so its turns were
  priced at the default model's rates and its effort was held at `high`.
- Turns on the models the unified Grok CLI lists that no table here priced — `gpt-5.1` and `gpt-5.3-codex`, Muse
  Wonder and Muse Ember 1.1, Gemini 3 Flash, Kimi K3 and K2.7 Code, GLM 5.2, 5.3 and 5.3 Flash, and DeepSeek V4.1
  Flash — are priced at their list rates. That CLI reports no cost, and an unregistered model was priced at
  Composer 2.5's rate.

### Changed

- Tested with Claude Code 2.1.353, Codex 0.179.0, Antigravity 1.6.1, the unified Grok CLI 2.0.25 and OpenCode 2
  2.6.4.

## [8.14.0] - 2026-12-17

### Added

- An interactive Grok (the unified Grok CLI) in a tmux pane is a messaging member, as Claude Code, Codex and agy are:
  found by its process, its framed input box read for a draft, its turn told by its hooks and its screen.
  `clawo hooks install` registers the hook shim with Grok in a file of its own (`~/.grok/hooks/clawo.json`).
  Messages reach a Grok in a turn after its next tool call or as the turn ends, and are typed into an idle Grok's
  empty box. Grok discards what a `UserPromptSubmit` hook prints, so none are handed over at a prompt, where they
  would be lost.

### Fixed

- Cursor sessions on the `cursor` ACP preset, and Cursor's command listing, start in a folder Cursor has not yet
  trusted. Cursor Agent 2026.12.15 refuses a new ACP session there; both now run `cursor-agent --trust acp`, as the
  print-mode turns of the cursor engine already pass `--trust`.
- A Codex turn no longer counts warnings, hook prompts, sub-agent activity or named outputs as tool calls. Codex
  0.178.0's `exec --json` reports them as items beside the tool calls; they are logged instead.

### Changed

- Tested with Claude Code 2.1.351, Codex 0.178.0, Antigravity 1.5.32 and Cursor Agent 2026.12.15.

## [8.13.0] - 2026-12-15

### Added

- Images sent with a message reach an ACP agent that declares image prompts (`promptCapabilities.image`), as ACP
  image blocks in front of the text; an agent that does not is refused the message before anything is sent. agy
  takes them this way through the `agy-acp` preset: `agy -p` has no image input, so the `agy` engine still refuses
  them, and now says which preset takes them.

## [8.12.1] - 2026-12-14

### Fixed

- Codex reasoning tokens are no longer counted twice. Codex reports them as a part of `output_tokens`, and clawo
  added them to it again on `codex` and `codex-app` sessions, in rollout readings and in `codex_review` ledger rows,
  overstating output tokens and their cost (274 output tokens with 72 of them reasoning were billed as 346).
- Autoloop Planner `write_plan` and `write_goal` commits now stage and commit only the artifact paths written in that
  turn (`plan.md` and/or `goal.json`) rather than running `git add -A`, so unrelated dirty or pre-staged files in the
  workspace are left untouched.
- A turn on Meta's Muse Spark 1.3, which the unified Grok CLI now lists, is priced at its own rates ($1.25 input,
  $0.15 cached, $4.25 output per million tokens). That CLI reports no cost, and the model was unregistered, so its
  turns were priced at Composer 2.5's rates, under half of the real ones.

### Changed

- Tested with Claude Code 2.1.346, Codex 0.177.4, Antigravity 1.5.30 and the unified Grok CLI 2.0.21.

## [8.12.0] - 2026-12-14

### Added

- A Codex or agy agent in a terminal now takes messages through its engine's own interface, the way Claude Code's
  message socket does, and its input box is no longer touched. Codex (0.176 and later): clawo connects to the TUI's
  app-server daemon and starts a turn on its thread, or steers the turn in flight. agy: the first `clawo msg` the
  agent runs records its language server's channel for the pane, and messages go in with agy's own
  `agy agentapi send-message`, mid-turn or as a turn of their own. A draft in the box no longer holds a message
  back. Without a channel, delivery falls back to the hooks and the input box. Rerun `clawo hooks install` to
  update the shim.

### Fixed

- A message reaches an interactive agy whose own turn has ended while sub-agents it started (a `/boost` or
  `/teamwork` worker) still run. Their model calls ran clawo's hook too, which kept the pane marked busy, so the
  message waited for the workers to finish; it is now handed over once the root conversation is idle. A sub-agent's
  events mark nothing and are handed nothing. Rerun `clawo hooks install` to update the shim.

## [8.11.0] - 2026-12-12

### Added

- Codex's own multi-agent modes: `teamwork` and `boost` run natively on `codex` and `codex-app` as the turn at effort
  `ultra`, where Codex delegates to sub-agents of its own (`spawn_agent`, `wait_agent`), with an instruction to split
  the task among them and wait for every one (`teamwork`, `n` capping how many run at once), or to have one review and
  improve the work `rounds` times (`boost`). Measured on Codex 0.177.1 on both engines, read-only sessions included
  (the sub-agents run in the session's sandbox), so route `auto` takes them on a Codex session instead of calling
  agy's. Another effort asked for with them is refused.
- What a Codex turn's sub-agents spent is reported apart, as the mode's `<name>-agents` member. A `codex exec` turn
  that ended with sub-agents still running, which ends them, says how many in the result; on `codex-app` a sub-agent
  that outlasts the root turn counts as background work, which the send waits for and the mode stops at its end.
- The weekly sweep checks a mode run at an effort with no model turn: `codex debug prompt-input` at `ultra` must carry
  Codex's delegation instruction and its sub-agent tools, and at `high` must not.

## [8.10.4] - 2026-12-12

### Added

- GPT-6.3 Astra (`gpt-6.3-astra`), the Codex CLI's default model since 0.177.1, priced as OpenAI lists it ($8 / $40
  per million tokens, cache reads $0.40) with its 1.05M context window. Examples that named GPT-6.2 Astra name it.

### Fixed

- Claude Code and persistent custom engine sessions start on Windows: they now take the shared process-spawn defaults,
  which keep the child attached there, instead of exiting during startup (#207, thanks @luxiaoyu070; reported in #206).

## [8.10.3] - 2026-12-12

### Fixed

- Messages reach an interactive Codex in a tmux pane in a turn again. Codex 0.176 runs its TUIs' turns and hooks in a
  shared app-server daemon, which the hooks took for a one-shot run, so nothing was handed over until the agent was
  idle; and with several TUIs on one daemon, the shim would have used the pane of the TUI that started it. A hook the
  daemon runs is now matched to its own TUI by its thread, and hands nothing over when that cannot be told; a command a
  Codex agent runs (`clawo msg reply`) finds its pane by `CODEX_THREAD_ID`. Rerun `clawo hooks install` to update the
  shim.

## [8.10.2] - 2026-12-11

### Fixed

- A Claude session resumes under another account again. Claude Code 2.1.341 has print mode refuse to continue a
  conversation another account or an API key started, which stopped account rotation and any session resumed after
  the user switched logins. Every Claude process now runs with `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` unless the
  environment sets it.

### Changed

- Tested with Claude Code 2.1.345, Codex 0.177.1, Antigravity 1.5.29, Cursor Agent 2026.12.10 and OpenCode 2 2.5.1.

## [8.10.1] - 2026-12-10

### Fixed

- `clawo mode` and `clawo delegate` (run outside a session) keep the engine's conversation and leave out only the
  server's session registry, as a delegate child does. They had started an ephemeral session, and an ephemeral Codex
  thread runs neither its review nor its goal: `clawo mode review --codex` took clawo's route instead of Codex's own
  review, and `goal@native` on `codex-app` was refused.
- A goal's agent is listed among a mode's `members` with its engine, model and spend. A goal's turns are counted in
  the run's outcome row rather than as ledger rows, so the list was empty.
- The reason a best-of-n verifier gives for its pick counts the agents that failed or left no branch beside the
  candidates, instead of reading "the only one of 1 candidates" when two agents ran and one failed.

### Changed

- `codex-app`'s native `goal` (route `native`) is marked verified, measured on Codex 0.175.0; the weekly sweep checks
  it as the app-server method `thread/goal/set`.
- Codex's animated GIF is documented as measured on 0.175.0: the image tool saves the frames as one sheet, which
  `images` lists, and the agent cuts it into the GIF in the working directory.

## [8.10.0] - 2026-12-10

### Added

- `mustFailOnBase` on a `command` check: once the check passes, the same command runs on a temporary worktree of the
  run's base commit, with the test files the run started with copied in. Passing there too fails the check as `vacuous`
  (`[VACUOUS]` in `clawo verify`), and the run spends no fix rounds on it. Default `false`, for regression gates that are
  meant to pass on the base commit.
- Tamper checks on acceptance contracts (`tamperChecks`, on by default for a contract with a `command` check; `canary` per
  check):
  - A passing check that runs a recognised test runner (`vitest`, `jest`, `pytest`, `go test`, `node --test`, or a
    package script that starts with one) runs again in a temporary copy of the tree with a test added that always fails.
    A runner that runs that test and still exits 0 refutes the check as `tampered` (`[TAMPERED]`); a run that never
    reaches the test leaves the runner unjudged. The copy holds the files git lists, links dependency directories, and
    never links `.git`.
  - `source-test-refs`: non-test source files changed since the base commit may not add references to a test runner or
    its environment (`process.env.VITEST`, `JEST_WORKER_ID`, `PYTEST_CURRENT_TEST`, `testing.Testing()`, test-runner
    imports, …). Test helpers, mocks and fixtures are not scanned.

## [8.9.0] - 2026-12-10

### Added

- Bundled community presets for ByteDance's TRAE CLI (`traecli`: `traecli acp serve`, verified against 0.221.0, with
  per-turn token usage and its `/review` as the native `review` mode, whose review-thread tokens are read from TRAE's
  own rollout because its response reports none) and StepFun's Step Code (`step-code`:
  `step -p --mode json`, verified against 0.1.9 on `step-5-preview`). Step Code runs on a `step login`, or on a StepFun
  open-platform key with `STEP_API_KEY` and `STEP_BASE_URL=https://api.stepfun.com`.
- Antigravity's generated images come back on the send result as `images`: agy's `generate_image` tool saves each in
  the conversation's folder without naming it in any event, so the folder is compared before and after the turn
  (measured on 1.5.27). `engine_capabilities` lists agy's `media`.
- One-shot `custom` sessions read ZCode's `--output-format stream-json` (`model.streaming`, `tool.updated`,
  `session.updated` and the `result` line with `sessionId` and `response`).
- One-shot `custom` sessions read the pi-coding-agent event format Step Code writes (`session`, `message_end`,
  `tool_execution_start`, `tool_execution_end`). Its token counts follow the other engines (the prompt's cached reads
  are in `tokensIn` and in `cachedTokens`), a cost the CLI reports itself is taken as reported, and `contextPercent` is
  the last request's prompt over the window, with `onContextHigh` firing at 70% of it.
- A one-shot `custom` session whose config maps `args.resume` continues the conversation on every send, by the session
  id the CLI reported (or `resumeSessionId`), and puts instructions the CLI has no flag for into its first send only.
- An ACP agent's extension may report what a turn used beyond its prompt response (`unreported`), added to the turn
  as it ends.
- `effortValues` on a custom engine config maps effort levels to the CLI's values for `args.effort` (`step-code`:
  `ultra` runs as `max`); a level it leaves out is not passed.
- One-shot `custom` processes start with stdin closed, so a CLI that waits for input on a piped stdin no longer runs
  until the send times out.

### Changed

- The `zcode` preset runs Z.ai's ZCode CLI itself (`zcode --prompt … --output-format stream-json`, its command-line
  release, verified against 4.2.0 with CLI 0.18.4), one process per send, resumed by the session id it reports, with
  `--mode` for the permission mode. The adapter it went through calls an app-server method that current ZCode no
  longer has.

### Fixed

- A Claude turn that stops at its `maxTurns` limit (a fan-out agent at `maxTurnsPerAgent`, for one) now reports
  `the turn reached its max-turns limit (N) and stopped before it finished` as its error, instead of the progress the
  turn had streamed, which stays in `output`. With `fallbackEngines`, that progress no longer moves the session to its
  next engine when it happens to mention a usage or rate limit (#204, thanks @ajmtrz).

## [8.8.0] - 2026-12-09

### Added

- Each agent turn's message ends with a short note of its limits: the clock with its UTC offset, when the turn's time
  limit ends, and, under a spend cap, what is left of it, as in
  `Time: it is 14:02 (UTC+08:00); this turn's time limit ends at 14:32, in 30 minutes.` It follows the message and a
  plan instruction and comes before a `jsonSchema` instruction; a turn sent again under another Claude account or on a
  fallback engine gets one of its own. Command turns carry none, except a mode's boost, teamwork, swarm, workflow and
  best-of-n command on its native or source route, where it is part of the command's argument; clawo's own goal loop
  adds the time line to each turn (on an A2A agent only with `turnNote: true`). Side questions, compaction summaries,
  structured-output retries, commands run as the engine's own calls, text handed in mid-turn, goal objectives and the
  conversation record a handoff carries get none.
- The session field `turnNote` (`--turn-note false`, `defaults.turnNote`, `engines.<engine>.turnNote`) turns the note
  off. It is off by default on the `custom` and `a2a` engines, and for the sessions of the OpenAI-compatible endpoint
  and UltraApp's interview, classifier and narrator. A handoff, a failover and a mode's source-route child keep the
  session's setting. Ledger rows of turns that carried it have `turnNote: true`.
- A workflow `agent` or `map` node's turn is told the end of the node's attempt when that comes before the turn's own
  timeout.
- `CLAWO_MCP_TOOLS` takes toolsets besides tool names: `@core`, `@modes`, `@messaging`, `@codex-app`, `@claude-cli`,
  `@autoloop`, `@ultraapp` and `@all`, alone or beside names (`@core,@modes,msg_send`). Unset, `clawo-mcp` still serves
  every tool; a value of separators only (`,`) still serves none. Each entry that names neither a tool nor a toolset gets
  a warning on stderr, also when the rest of the list matches.

### Changed

- The default send timeout is 30 minutes (was 5): `session_send`, a `session_command` that runs a turn,
  `claude_goal_*`, `codex_resume`, and every engine wrapper's own fallback (some were 10 minutes). Side questions,
  compaction summaries and info commands keep 5 minutes (`AUX_TIMEOUT_MS`). On Antigravity a turn that leaves a
  background task running (a dev server) returns at agy's own deadline, now about 30 minutes in; give such a send a
  shorter `timeout`.
- The tool definitions `clawo-mcp` serves are about 13% smaller (133,012 to 115,710 characters; `session_start` 29,316
  to 24,208, with the new `turnNote` field), with no tool renamed or removed:
  - The MCP schema of `session_start` leaves out eleven operator settings: `debug`, `debugFile`, `otelLogUserPrompts`,
    `otelLogRawApiBodies`, `bedrockServiceTier`, `enablePromptCaching1H`, `excludeDynamicSystemPromptSections`,
    `betas`, `dangerouslyLoadDevelopmentChannels`, `systemPromptSnapshot` and `noSessionPersistence`. They are still
    `clawo session-start` flags, defaults-file keys and A2A session-extension fields, and a call that sends one is
    honoured as before.
  - The inline-config branches of `customEngine` (on `session_start`, `session_handoff`, council agents and the
    autoloop roles), `acpAgent` and `a2aAgent` are declared as one object each, its fields named in the description
    and only the required fields and list caps typed; the full shapes are in `multi-engine.md` and
    `configs/engines/README.md`. Preset ids are taken as before.
  - `verify_run`'s contract declares only what it applies (`id`, `checkEnv`, `passEnv`, `checks`). `workflow_start`'s
    contract names the check types and each one's fields in brief, and describes `checkEnv`, `passEnv`,
    `fixOnFailureRounds`, `protectTests` and `protectPaths` in text.
  - Shorter descriptions for `engine`, `delegation`, `fallbackEngines`, `awaitBackground`, `workspaceLock` and `mode`
    on `session_start`, `effort` and `plan` on `session_send`, an agent's `mode` in fan-out, council and workflow, and
    the `*CustomEngineRef` fields of `autoloop_resume`. Every default, bound and refusal is kept; per-engine support
    is read from `engine_capabilities`. `msg_inbox` and `msg_who` refer to `msg_send` for the agent they act as, and
    `codex_goal_get`, `_pause`, `_resume` and `_clear` to `codex_goal_set` for the goal they return.
- Council charter: section 0 says in plain words to work through tools and to report only what the tools returned.
  The charter's "Round 1 should be completed within 2-3 minutes" and the round-1 prompt's matching line are gone:
  neither was a real limit (a seat's turn has 30 minutes).
- A council seat whose sandbox keeps git's metadata read-only (a Codex or `codex-app` seat in a workspace-write
  sandbox) gets its Commits section ahead of the charter, and that section now replaces the charter's and the round
  prompts' steps that commit, pull, claim a task on `main`, merge into `main` or follow the commit message convention.
  It used to be told both to merge into `main` and that `git commit` fails for it. The other seats' charters now name
  its branch and tell them to review and merge it when they integrate, and the seat votes YES only in a round where it
  changed nothing, `plan.md` included, and `main` holds its work. In a council where no seat can merge, the seats are
  told that their branches are what the council delivers and vote on the branches instead of on `main`.
- Autoloop role prompts: their rules section is headed "Rules", with every rule and its reason kept. The Planner's
  prompt no longer carries a worked example; `skills/references/autoloop.md` has it.
- UltraApp's seat persona, council vote instructions and narrator prompt use plain casing for emphasis.
- Where no model is named, the model is now Claude Sonnet 5.5 (`claude-sonnet-5-5`) instead of Sonnet 4.6: an
  OpenAI-compatible request without `model`, a new ACP session without `CLAWO_ACP_MODEL`, and the price of a model
  the registry cannot price ($2/$10 per Mtok instead of $3/$15), which also prices an OpenCode or custom-engine
  session that names no model and reports no cost.
- The `onContextHigh` hook fires at 70% of the session's context window when the window is known (the one Claude
  Code reports, a custom engine's `contextWindow`, else the registry's for the session's model) instead of at 140,000
  tokens, which is 14% of a 1M window. 140,000 tokens stays the threshold when the window is not known. A Claude
  session in proxy mode takes the registry's window for the model it proxies, not the window the CLI reports for the
  `opus` it is told it runs. A custom engine session now emits it too (`hook:onContextHigh`), measured on the prompt of
  the turn's last request; it used to only mark it as reached, on the session's summed tokens.
- A custom engine's `pricing` prices a session that names no model even when `pricingOverrides` has an entry for
  `claude-sonnet-5-5`, the model such a session otherwise falls back to; that entry used to take precedence.

### Fixed

- Autoloop runs and UltraApp builds report what their agents spent: their run row in `clawo runs --by workflow` and
  the run's `costUsd` showed $0, although each turn was in the ledger.
- `session_command run` with no timeout no longer hands every command the send default: Claude Code's control
  commands are back on 15 seconds, and Codex's info calls on 5 minutes.
- The model proxy sends `temperature` only when the request set it, instead of 1.0 by default, and forwards a Claude
  thinking block as the request sent it: `budget_tokens` only when the request gave one, and its type unchanged (an
  `adaptive` request was forwarded as `disabled`).

## [8.7.1] - 2026-12-09

### Fixed

- Antigravity's weekly allowance refusal ("Individual quota reached. … Resets in 111h1m51s.") is read as a usage
  limit, so `fallbackEngines` moves the session to the next engine; its reset time, written as one run of units,
  is read too, so the engine is set aside until then rather than for an hour (#205, thanks @TechDaDev).

## [8.7.0] - 2026-12-09

### Added

- Presets for four more Agent Client Protocol agents, run with `engine: 'acp'`: Qwen Code (`qwen-code`, `qwen --acp`),
  Qoder CLI (`qoder`, `qodercli --acp`), Tencent's CodeBuddy Code (`codebuddy`, `codebuddy --acp`) and MiniMax Code
  (`minimax-code`, `mcode acp`). Each was run end to end through clawo on its own models (Qwen4 35B-A3B, Qoder's Auto,
  CodeBuddy's Auto, MiniMax M3.1 Flash): a turn that edits a file, a turn that remembers it, an interrupt and the turn
  after it, and a resumed session. The `kimi-code` preset was run the same way against Kimi Code 2.9.1 on K3.1 Pro.
  MiniMax Code reports each turn's tokens; none of them reports cost over ACP, so their sessions show $0.
- Qoder's and CodeBuddy's multi-agent commands as native modes: on `acp:qoder`, `deep-research` runs `/deep-research`
  and `swarm` runs `/batch` (workers in git worktrees of their own, merged back); on `acp:codebuddy`, `review` runs
  `/code-review`. All three were measured through clawo, natively and, for review, from another engine's session.
  Qoder's deep research runs in the background and marks no end on its stream, so clawo reads the `output.json` the
  run writes and returns the report rendered from it. `/batch` is told to finish its workers inside the turn, and
  `/code-review` to report only (given no instruction, it applied the fix it found).

### Changed

- Tested against Claude Code 2.1.340, Codex 0.175.0, Antigravity 1.5.27, the unified Grok CLI 2.0.15 and OpenCode 2
  2.5.0, with one live turn each except Codex (its account was at its weekly usage limit); the `agy-acp` and `grok`
  presets are verified against agy 1.5.27 and grok 2.0.15.
- From Codex 0.175.0, a `codexConfig` key outside the keys Codex already had is refused by Codex itself and fails the
  turn; set it in `config.toml` or a `codexProfile`, or use `codex-app`.
- The weekly sweep finds Claude Code's hidden options again: its binary holds bytecode since 2.1.339, so each
  option-shaped string in it is tried in print mode with no input. grok's `/goal`, which its ACP listing no longer
  shows, is checked in print mode, where it still runs.

### Fixed

- An ACP agent still settling from a cancel no longer fails the next turn: a prompt it ends `cancelled` at once,
  having done nothing and with no cancel from clawo, is sent again after a short wait. CodeBuddy Code 2.190.0 ends
  every prompt sent within about half a second of a cancel that way, so the send after an interrupt failed.
- `autoloop_stop` now reports an accurate diagnostic (`Autoloop run '<id>' is not running in this process; nothing was stopped. If the run is detached (unfinished, and no live process holds it), workflow_cancel ends it as cancelled without running anything.`) instead of `Run not found` when a persisted autoloop run exists in the run store without a live handle in the current process, without mutating durable state.

## [8.6.0] - 2026-12-08

### Added

- **Modes: each engine's multi-agent features, from any engine.** A mode is a verb — `boost`, `teamwork`, `swarm`,
  `workflow` (alias `ultracode`), `best-of-n`, `deep-research`, `review`, `goal` — asked for on any session:
  `mode` on `session_send`, `clawo session-send --mode`, `clawo mode <verb> <task>`, `mode` on `session_start` for
  every message, from inside a session through delegation, and on the members of fan-outs, councils, workflow nodes,
  swarms and executors. `"verb@route"` (`"boost@agy"`, `"review@clawo"`) or the options (`engines`, `n`, `rounds`,
  `judges`, `level`, `workflow`, `judge`, `contract`, `worktree`, `timeoutMinutes`) say how it runs. The numbers
  are clamped to their bounds (a number written as a string too; anything else is refused), and no mode runs longer
  than 480 minutes, whatever the send's timeout.
  - Three routes: `native` (the session's own engine: agy `/boost` and `/teamwork`, Claude Code's workflows and
    `/code-review`, Codex's review RPC, grok's `/goal`, …), `source` (a child session on an engine that has the
    mode, held to the session) and `clawo` (clawo's own version on the workflow kernel, its agents on any engines).
    `auto` takes the session's engine where its entry is verified, then the defaults file's `modes.<verb>.route`,
    then a verified source engine the session may use whose quota is not used up (agy for `boost` and `teamwork`,
    Claude Code for `workflow`, grok's ACP route for `deep-research`), then clawo's route. For a session with a spend
    cap over it, `auto` takes no entry whose agents' spend is seen only when it reports back (`spendAtEnd`: grok's ACP
    `/deep-research` and `/workflow`) and runs clawo's version, which the cap holds as it spends. A native mode
    that runs in the background (Claude Code's workflow or `/deep-research`, grok's ACP runs) on a session whose own
    background work is still running runs in a child on the session's engine and model instead (`source`, saying
    why).
  - Each engine wrapper declares what it runs natively (`nativeModes`), with whether the entry was measured live;
    `auto` takes only measured entries, an explicit `route: 'native'` the others. Measured: Claude Code's workflows
    and `/code-review`, Codex's review, agy's `/boost`, `/teamwork`, `/swarm` and `/run-workflow` (agy 1.5.25: print
    mode returns once every worker, and the workflow it starts, has finished), grok's `/goal`, grok's ACP
    `/deep-research` (2.0.13: launch, report, the report's file and the record of its spend), and OpenCode 2's
    `/review`, read-only sessions included (2.4.5). An ephemeral Codex session or `codex-app` thread
    (`noSessionPersistence`) declares no native review, nor `codex-app` its goal.
  - A mode's agents go no further than the session. A swarm's coordinator carries the session's tool lists, and a
    session that denies tools has its workers only on engines that take tool lists (Claude Code, Grok), the swarm
    refused when none is allowed. A goal's judges run with the session's denied tools: `judge: true` picks one on
    another engine than the goal's among those the session may hand work to (Codex, then Claude Code, then agy first),
    one that can hold the denied tools where there are any, and the goal is refused before it runs when none fits. A
    child or goal on the session's own engine keeps its model and effort. A custom engine session's mode runs its agents
    on the configured default engine, or on the first engine of `delegation.engines` when that one is not allowed. A
    contract's checks on the native and source routes get the minimal environment when the agent that did the work ran
    sandboxed or does not bypass permissions, and run the protected-tests check against the tests as the mode found
    them, as on clawo's route. A mode that writes under a contract tells its agents what the contract checks and
    what it protects (the tests and configuration that exist at the start, and `protectPaths`), on every route. A
    source route's child, and a delegated agent, start with what is left under the caps over the session as their own
    `maxBudgetUsd`, so an engine's own cap (Claude Code's `--max-budget-usd`, which counts a workflow's agents) stops
    there too.
  - `clawo mode` runs unattended, as `solve`, `fanout`, `swarm` and `goal` do: given neither `--permission-mode` nor
    `--sandbox`, its session starts with `bypassPermissions`, which the mode's agents go no further than. It takes
    `--effort` and `--append-system-prompt` too.
  - clawo's own versions are five kernel templates, also startable with `workflow_start`
    (`template: 'mode-boost'`, `mode-teamwork`, `mode-best-of-n`, `mode-deep-research`, `mode-review`, with
    `modeOptions`): implementer, improvers and an independent check for boost; planner, implementers in worktrees,
    integrator, tester and an auditor on another engine for teamwork; candidates in worktrees with the winner
    landed, or structured answers and judges, for best-of-n; sub-questions, a cited report and critics for deep
    research; lensed reviewers whose findings must survive refuters on other engines for review. A role that only
    reads runs on an engine that can be held to reading in the run's directory: grok's read-only sandbox (grok, and
    Cursor on the unified Grok CLI) cannot hold a project under the temp directory and runs only on macOS and Linux,
    so there such a role on grok or Cursor moves to the next of the mode's engines.
  - The result carries `mode`: the route taken and why, each agent and its spend, the cost, a `verdict`
    (`verified`, `refuted`, `self-assessed`, `unconfirmed`, `not-run`), the text (whole in `textPath` past 20,000
    characters), the structured answer, and the branch and changed files of a `worktree` run. A native route's cost
    is the larger of what its turns reported and what the session spent while it ran, which holds its background
    work and Claude Code's running total when its own cap stopped a workflow. A clawo-route mode stopped before its
    final answer returns the output of its newest step that holds the work (deep research's draft, boost's last
    improver, teamwork's integrator, review's findings, best-of-n's candidates), marked as partial.
  - `engine_capabilities` lists where each mode runs with route `auto` (`modes`), for a live session as its sends
    route them (its denied tools and its `ultracode` setting count: a Claude Code session without `ultracode` lists
    `workflow` as a `source` on `claude`), and `clawo capabilities` prints it. The defaults file takes a top-level
    `modes` key (`route`, `engines` per verb).
- **Delegation on every engine.** A session's agent delegates by the channels its engine has
  (`engine_capabilities` `delegationChannels`): its MCP tools, `clawo delegate` from its shell (the new
  `clawo delegate`, `wait`, `send`, `list` and `stop` commands, which outside a session run a session of their own),
  or reply blocks clawo runs between turns (`<delegate>`, `<delegate-send>`, `<delegate-wait/>`, `<delegate-stop/>`,
  answered with `<delegate-report>`, up to five rounds per message).
  - `delegate` takes `mode`, `command` and `timeoutMinutes`, and needs no engine with a mode; `delegate_send` takes
    `command`. A mode on clawo's route runs as a workflow run whose parent is the session; `delegate_wait`,
    `delegate_list` and `delegate_stop` reach runs too.
  - A call answers with `status` (`running`, `done`, `failed`, `budgetLimited`), `runningSeconds` and `liveCostUsd`
    while it runs, and `replyPath`, `structured`, `images`, `videos`, `branch`, `changedFiles`, `mode` and `runId`.
  - `delegation` takes `modes` (the verbs its agent may run), `notify` (a job that ends while no call waits for it
    sends the session a notice, which starts a turn of the idle session by default) and `contract` (checked against
    each mode job).
  - A command, or a task that is itself one, counts as the mode it runs for `delegation.modes`: a verb or alias
    (`/boost`, `/teamwork`, `/run-workflow`, `/goal`) or an engine's own mode command (`/code-review`,
    `/multi-model-review`). `/ultrareview`, `/ultraplan`, and a review at level `ultra` or with `--comment` or
    `--post` are never run for an agent, whoever lets it: on delegate calls, reply blocks, executor tasks and swarm
    workers.
  - `delegate` with `engine: 'claude'` and the `workflow` mode runs Claude Code's workflow natively on that target,
    with `ultracode`. A mode call holds its `maxChildren` slot while its route is decided, a name a running run holds
    is refused for a new agent, and a stop cancels a delegated run that is still starting.
  - On a session that delegates by reply blocks, a send through a command, or as a mode on the session's native
    route, runs the blocks in its reply; blocks a mode's child or run writes are not run.
  - `coding_session_status` lists delegated runs among `delegates`.
- **Members run as a mode or through an engine command**: `mode` or `command` on fan-out agents, council seats,
  workflow agent and map nodes, `command` on goal nodes and fan-out goal agents, `<swarm-add model effort mode
command>` for swarm workers, and `executor.engines` with `<executor-task engine mode command>` for orchestrated
  sessions (a task on another engine runs on an executor beside it; its mode runs only on the executor's own engine,
  with the model or preset it pins, and `executor.engines`). `clawo fanout -e` and `clawo solve --scouts` /
  `--reviewers` take `engine+<mode>` and `engine+/<command>` (`codex+review`, `agy+/teamwork`).
- **A command per send**: `command` on `session_send` (`clawo session-send --command`) sends one message through an
  engine command, checked against the session's command list first; on Codex and OpenCode it runs as the engine's
  own call.
- **Background work**: `awaitBackground` (a session field, and per send) makes a send whose turn launched a Claude
  workflow, a background sub-agent or a grok `/deep-research` or `/workflow` run (ACP route) return once that work
  has reported back, with the full text of the reporting turns and their spend (a grok run is matched by its id in
  the reporting turn's prompt id: `workflow-completed-…` on 1.0.92, `task-completed-execute-…` on 2.0.13). Each
  reporting turn's text is written to `~/.claw-orchestrator/runs/engine-turns/<session>/`, named on `engineTurns`
  as `textPath`. A grok run counts at least a minute past the timeout of the send that launched it, so a wait to
  that timeout times out rather than reading the run's expiry as its report; work that stopped counting without
  reporting back ends the wait with a note that it may still be running. A Claude Code task that ended with no
  report turn leaves the count after a minute.
- **`maxBudgetUsd` stops a turn while it runs.** A turn under a cap, its own session's or that of a session it works
  for, is measured every 15 seconds from what its engine reports mid-turn (Claude Code, Antigravity, Codex,
  `codex-app`, ACP agents), and stopped once its session tree passes the cap, together with the background work it
  launched. The result has `budgetLimited: true`, the ledger row `limited: 'budget'`; `clawo runs --limited <kind>`
  and `/runs?limited=` filter on it. Between prompts an ACP agent's background runs are measured by what their
  workers spend (kept out of the session's totals; grok 2.0.13's workers report nothing until the run reports back),
  and a Codex review on a short-lived app-server by its reviewer's rollout. Claude Code stops a workflow's agents at
  its own `--max-budget-usd` (the session's cap), which counts them, and prints its running total: the session takes
  that total as its spend, and a wait for the stopped work returns budget-limited.
- `session_command list` entries carry `defaultTimeoutMs` (the send timeout a command that starts long work gets
  when the caller gives none: agy `/boost` 60 minutes, `/teamwork` 240, `/swarm` 120, Cursor `/best-of-n` 60, grok
  `/deep-research` 45, Claude Code `/code-review` and Codex review 30, at most 8 hours), `completes` and `aliases`.
- **Workflow kernel**: `map` nodes (one agent per item of an earlier node's structured output, engines in turn,
  optionally each in a worktree), `swarm` nodes, node structured output (`jsonSchema`) with the `structured_eq`
  router condition, fan-out agents in worktrees of their own with a verifier that picks and lands a winner
  (`candidates`, `select`), goal `judge`s on other engines, agent node `mergeBranchesOf`, `commitTurn` and
  `allowedTools`, verifier `commitFixes` and fixer tool lists, and runs started for a session (`parentSession`,
  `permissionLimits`), which count in its tree and hold every agent to it — a swarm node's coordinator, its
  workers through its tool lists, and a goal's judges, which run with the session's denied tools. A fan-out's and a
  map's retries and revisits work on branches, worktrees and sessions of their own, and a verifier's candidates are
  checked against the tests as the run found them: one that changed the tests its checks run is never landed.
- **Workflows an agent writes are held to its session**: a spec marked `authoredBy: 'agent'`, or sent with a
  session's token to the endpoint's `workflow/start` route, is checked and clamped to the session before it starts
  (no human gate, launcher, custom engine, secrets, tool allowlist, inline ACP/A2A agent config, or `sessionName`,
  `threadId` or `claudeAccount` anywhere in it; permissions, engines, directories, budget and size held to the
  session), and a contract it carries counts only as self-assessed. A member's `mode` is held as a delegate's (its
  verb to `delegation.modes`, its engines and judges to `delegation.engines`, its contract the agent's own, a
  workflow it carries held the same way), and a swarm node with no coordinator, or a repairing verifier with no
  fixer, gets one held to the session. `workflow/start` (`{ spec, contract?, name?, timeoutMinutes? }`) runs as one
  of the session's delegations: the `workflow` mode under `delegation.modes` and `maxChildren`, 60 minutes unless
  `timeoutMinutes` says otherwise, listed and stopped with the session's agents, with a notice when it ends. A
  session working for such a run runs its own modes as that agent's.
- The weekly sweep checks each verified native mode's command against the engine's listing.

### Changed

- **Every agent a session's work starts is held to the session's permission mode, sandbox and tool lists**: a mode's
  child or run, a delegated agent, a goal's agent, a swarm's coordinator, and every agent of a run started for the
  session. None bypasses permissions unless the session does; under a session that is sandboxed to its workspace,
  agents accept edits at most and run in `workspace-write` on engines with an OS sandbox; a read-only session's
  agents only read. A session that denies tools refuses an agent on an engine that cannot be held to that, for
  modes and delegates alike, read-only or not, and a read-only session's agents on Claude Code and Grok carry its
  denied tools. An agent asking for `plan` counts as reading only where its engine has a plan mode (Codex and
  OpenCode have none), and under a session that does not bypass permissions a writer on OpenCode or a custom engine,
  which cannot be held short of that, only reads. A delegated agent used to take the session's `sandboxMode`, and
  its `permissionMode` only on the same engine.
- An ACP agent's permission requests are answered by the tool call's kind, as Claude Code's modes allow:
  `bypassPermissions` and `auto` allow every call; `acceptEdits` allows reads and file edits (kinds `read`, `search`,
  `think`, `edit`, `delete`, `move`) and refuses a command, a fetch or anything else; `dontAsk` allows reads only;
  any other mode allows nothing. `acceptEdits` and `dontAsk` used to allow every call, so under the default
  `acceptEdits` an agent's request to run a command is now refused: start it with `bypassPermissions` or `auto`
  for that.
- A session that denies tools (`disallowedTools`) moves only to fallback engines that take tool lists (Claude Code,
  Grok): a `fallbackEngines` list given with another engine fails the start, and one from the registry or the
  defaults file loses those entries, with a warning. A workflow agent, map agent, fan-out agent or swarm coordinator
  that denies tools is refused with such a fallback engine. A failover to Claude Code or Grok keeps the session's
  `allowedTools` and `disallowedTools`, which every move used to drop.
- A swarm's workers take the coordinator's denied tools, and its writing workers its allowed tools; adding a worker
  on an engine without tool lists fails while the coordinator denies tools.
- Swarm workers and the agents of a run started for a session take no `delegation` or `executor` from the defaults
  file or the registry, as executors and delegated agents already did.
- Delegated agents and a mode's children are kept out of clawo's registry only (`skipPersistence`): their engine
  keeps the conversation (a Claude Code transcript, a Codex rollout or thread), which their live spend, sub-agents
  and reviewers are read from. Delegated agents used to run with `noSessionPersistence`.
- A fan-out's agent sessions in a workflow run, `fanout_start` and `clawo fanout` included, are named
  `<runId>-<node>-v<visit>a<attempt>-<agent>` (and `…-synthesis`), so a retry's never share a name with the attempt
  before it; they were `<runId>-<agent>`. `fanout_abort`, and a cancelled fan-out node, stop the agents' turns in
  flight, which used to run to their end.
- A workflow step whose session name (`sessionName`) is that of a session already running fails, rather than taking
  that session's turn and stopping it.
- A verifier that repairs (`fixOnFailureRounds`) has its fixer's engine written into the run's spec when the run
  starts, as the other agents' engines are, and the run's limits are checked against that engine.
- A review on an ephemeral Codex session or `codex-app` thread (`noSessionPersistence`) is refused: its reviewer
  writes no rollout to bill.
- `agents` (subagent definitions) is refused at start on engines that cannot take them (everything but Claude Code,
  Grok and Cursor), including when it comes from the defaults file's general `defaults`; set it under
  `engines.<engine>`. It used to be ignored there.
- `ultracode` on an engine other than Claude Code is refused, pointing to the `workflow` mode; from the defaults
  file's general `defaults` it is dropped on those engines.
- Background work a turn launched keeps the session busy, out of idle cleanup, and its workspace held until it has
  reported back. An engine turn that reports no background work (a `/loop` tick, a scheduled wakeup) no longer
  counts as activity, so an unattended loop is reaped at `sessionTtlMinutes`.
- Council seats, fan-out agents and the fan-out's synthesis wait for the background work their turn launches: an
  `ultracode` seat's reply is the workflow's report, not the launch reply.
- Delegation is no longer refused at start on engines without MCP servers (agy and grok in print mode, custom
  engines, A2A agents, read-only Cursor and OpenCode sessions): they delegate by `clawo delegate` or reply blocks.
  `fallbackEngines` is no longer refused for such engines on a delegating session. Delegated agents now run on the
  session's `fallbackEngines`, and `maxChildren` counts running runs. `delegation` with `jsonSchema` is still
  refused where the agent would delegate by reply blocks, on its engine or on one of its `fallbackEngines`: a reply
  held to a schema cannot carry them.
- A turn that passes `maxBudgetUsd` while it runs is stopped: its send returns the budget error with what the turn
  had written (or throws it, when the engine failed the stopped turn), instead of finishing the turn.
- A send or command that runs a long command and gives no timeout gets the command's default instead of 5 minutes,
  and agy's own `--print-timeout` follows it. `clawo session-send` no longer sends a default timeout of its own.
- A command turn with a message of its own (a send's `command`, a message that is itself a command) no longer
  carries the standing forum's waiting messages; they wait for the next turn. On a `turnCommand` session they go
  after the user's task, inside the command's turn. A swarm's board is no longer put in front of such a turn either.
- Fan-out, council and agent-node members that run as a mode or through a command get at least that mode's or
  command's own time, past `agentTimeoutMs`. A run member's or swarm worker's mode is held to the engines its parent
  session or the swarm allows.
- agy's `/swarm` is listed by `session_command list` with the system commands and runs through
  `session_command run swarm`; a plain message written as `/teamwork …` gets `[skip-interview]` as the other routes
  do. A send's own command missing from a listing has the listing read once more before it is refused.
- A session's `mode` and `awaitBackground` are kept on a failover.
- Text handed to an agent shows `<delegate…>` blocks escaped, as it does other reply blocks.

### Fixed

- A contract with `protectTests: false` no longer leaves its `protectPaths` unchecked: changing one refutes the
  run, as the contract says, and the check then covers those paths only.
- A Codex thread taken up with `resumeSessionId` or a fork is no longer billed for its whole history on the first
  turn, and the sub-agents it started before are no longer counted.
- On `codex`, a review (`/review`, the `review` mode) before the session's first message runs on a thread started
  for it on a short-lived app-server — read-only, in the session's directory and model, with `appendSystemPrompt`
  as developer instructions — and is not part of the session's conversation; it used to fail asking for a first
  message.
- On `codex`, a review, compaction, side question, rewind, `inject` or `shell` keeps the session busy while its
  short-lived app-server runs, the session's `pid` is that server's, and `session_interrupt` and `session_stop` end
  it; a stopped review's spend still counts.
- A `codex` turn that ends with no `turn.completed` (interrupted, timed out, failed) is billed as it ends, from the
  thread's rollout (a lower bound), instead of only once a later turn completes.
- ACP sessions can be interrupted with `session_interrupt`: the prompt in flight gets `session/cancel`, and the
  agent process and its conversation are kept for the next send.
- An ACP `turnCommand` or command given with arguments (`/workflow nightly-audit`) is looked up by its name.
- On the `grok` ACP preset, the engine turn that reports a `/deep-research` or `/workflow` run carries the run's
  whole report, read from the file grok's notice of the finished run names (2.0.13), instead of the agent's reply
  pointing at it. When a run reports back, the session's spend adds what grok's own record of the session
  (`grok usage <id>`) counts for the run's workers beyond what the stream reported, which on 2.0.13 is nothing.
- A workflow fan-out node passes `ultracode` on to its agents.
- Parallel fan-out agents and goal agents in a run each get an even share of what is left of the run's budget,
  rather than each being capped at all of it.

## [8.5.0] - 2026-12-07

### Added

- **Images and videos come back as files.** A send now returns the videos an engine generated as `videos`
  (`{ path, revisedPrompt? }`, MP4) beside `images`, and more engines fill both:
  - grok: its image tools (`image_gen`, `image_edit`) and video tools (video from text, from an image, or from
    reference images, 1-15 s), when the account has them; on the unified Grok CLI the bundled skills are
    `/builtin:imagine` and `/builtin:imagine-video`.
  - Cursor: the Cursor CLI's `GenerateImage` and `GenerateVideo`, and grok's tools when `cursor-agent` runs the
    unified Grok CLI.
  - The `grok` and `cursor` ACP presets, the same tools.
  - Codex already returned its images; an animated GIF needs Codex's `image_generation_animation` feature
    (under development, off by default): `codexFeatures: { enable: ['image_generation_animation'] }`, or
    `--codex-features` on `clawo session-start`.
- `engine_capabilities` and `clawo capabilities` say what each engine generates (`media`: images, videos).
- `clawo session-send` names the generated files on stderr after the reply.

## [8.4.0] - 2026-12-07

### Added

- **The unified Grok CLI.** Cursor is now Grok Build, and the Cursor CLI can switch `agent`, `grok` and
  `cursor-agent` to the unified Grok CLI (`grok 2.0.x … [unified]`): the Grok CLI with Cursor's agent harness
  built in, signed in with a Cursor account. The `grok` and `cursor` engines both run on it.
  - The `cursor` engine reads which build `cursor-agent` runs from its `--version`, again whenever the command's
    real path changes, and adapts. A read-only session or a `plan` send runs in grok's OS sandbox
    (`--sandbox read-only`), because the unified Grok CLI ignores the `.cursor/cli.json` permission rules that a
    read-only session relied on; as on the `grok` engine, a project under the temp directory is refused.
    Workspace-write runs in `--sandbox workspace`, the effort is passed as `--effort`, a plan-mode turn's plan is
    read from the plan file the CLI writes, and the complete message it repeats after the streamed text is not
    added twice. A native goal there ends `blocked` and points to the `grok` engine, where the same CLI runs it.
  - A turn the unified Grok CLI reports no cost for is priced from each model's tokens, as the `cursor` engine
    prices them, on the `grok` engine and the `grok` and `cursor` ACP presets. Such turns used to count $0, so
    `maxBudgetUsd` never stopped them.
  - `engine_quota` and `clawo quota` read `grok usage --json` on `grok`, and on `cursor` when `cursor-agent` runs
    the unified build: the plan, the share of the period's allowance used, when it resets, and pay-as-you-go
    spend.
  - The `cursor` ACP preset reads the unified build's turn usage (`_x.ai/session_notification`).
  - `/builtin:loop`, the unified build's `/loop`, is refused in a one-shot grok session as `/loop` is: its job
    would end with the process.
- `grok-4.5` in the model registry ($2 / $6, cached input $0.30), which the unified Grok CLI lists.

### Fixed

- A `cursor-agent` that runs a stock Grok CLI, which cannot run Cursor turns, is refused before the turn starts,
  with how to switch back.
- A Cursor tool call whose result is an error now counts in `toolErrors`.

## [8.3.2] - 2026-12-06

### Fixed

- A Claude turn in plan mode no longer loses its answer. In plan mode (every read-only Claude session, so every
  read-only fan-out agent, council seat, Ultraplan planner and Ultrareview reviewer on `claude`, and every `plan`
  send) Claude Code writes its answer to its plan file and ends the turn with a short summary, since `-p` has no
  `ExitPlanMode`; only the summary reached the reply, the fan-out's output file and the run record. When the turn
  wrote the plan file, the reply now carries the plan, read with the `get_plan` control request, ahead of the turn's
  own text. A plan the turn did not write is left out, and one over 200,000 characters is cut, with the cut stated.

## [8.3.1] - 2026-12-06

### Fixed

- **A caller can no longer break a live Autoloop run through the state it reads.** `autoloop_start`,
  `autoloop_status` and `autoloop_resume` returned the runner's own state object. A tool host that froze tool results
  froze the live run: the next write failed (`Cannot assign to read only property 'unconfirmed_chat'`), and when the
  activity-lease timer then set `status`, the uncaught `TypeError` ended the Gateway process and every run in it. All
  three now return a copy, on every path, a resume of a stored run included.
- **A throw in the runner's activity-lease or stall timer no longer ends the host process.** It is reported through
  the runner's `error` event and logged as `background runner task failed`, like the deadline and drain paths.

## [8.3.0] - 2026-12-06

### Added

- `parked_drops` on the Autoloop status: how many messages were lost during a pause, split into `parked`
  (evicted from a full buffer) and `incoming` (refused because the buffer held only accepted chat), with
  `last_at` for the most recent drop. The `error` event still fires; the count is what survives in
  `autoloop_status`, so a pause that dropped messages is visible without having watched the event stream.

### Fixed

- A read-only `agy` session could not find files: its note named file tools the model does not have (`view_file`,
  `grep_search`, `list_dir`, `find_by_name`: listed by agy's `init` event, not given to the model since agy 1.2.7),
  and plan mode refused every shell command, so an agent asked which files contain a word answered that it could
  not. A read-only session now allows five commands that find and read files and write nothing — `grep`, `ls`,
  `git ls-files`, `git cat-file`, `wc` — merged into its `--settings` as `command(<name>)` rules beside the caller's
  own (measured on agy 1.5.25: each runs; redirection, a pipe into another command, chaining and `find`/`touch`
  are refused). The note and the continuation after a refused tool name `read_file` (one file by its exact path),
  those commands and any the caller allowed, and tell the agent to ask for paths it still lacks (#198).
- **A malformed Coder control block is no longer dropped without a trace.** When the Coder's turn ends without a
  valid `iter_complete`, the hand-off to the Planner names the malformed block(s) in a fixed line, and the file
  announced as the full Coder reply now holds the whole reply, autoloop control blocks included (before, it held
  the prose with the blocks stripped). A reply with malformed blocks also adds one best-effort `coder_control_error`
  row to `decisions.jsonl`, as the Planner path already does with `planner_control_error`.
- **The same for the Reviewer.** A Reviewer reply with malformed control blocks writes one
  `reviewer_control_error` row to `decisions.jsonl`, and when no valid `review_complete` remains, the `hold`
  verdict's audit notes name the malformed block(s) in the same fixed line, after `[no verdict emitted]`.

## [8.2.0] - 2026-12-05

### Added

- Messages between agents on one standing forum (`fm-agents`), whatever runs them: the plain sessions of every
  clawo process, Claude Code, Codex and Antigravity agents running in tmux panes, and remote agents.
  - **Delivery.** A message is handed over as soon as its recipient can take it, and never typed over a person:
    - into the turn in flight on Claude Code, `codex-app`, OpenCode 2 and `a2a` sessions;
    - by the engine's own hooks on agy (before its next model call) and Codex (after its next tool call), for
      clawo's sessions and for agents in terminals alike;
    - through an interactive Claude Code's own message socket;
    - as a turn of an idle session's own;
    - typed into an idle agent's input box only when the box is empty and nobody has typed for 8 s.
  - **Every turn carries what waits.** Every turn of a session carries the messages waiting for it. A message
    nobody could take within six hours (`CLAWO_MESSAGE_EXPIRE_HOURS`) expires, and its sender is told.
  - **Answers.** A `<new-forum-post>` block in a reply goes back to the sender, and `to="name"` writes to
    anyone. A turn started for one sender's message that writes no block answers with its reply.
  - **Wake rules.** An answer wakes a sender that asked and went idle. Two agents waking each other stop after
    six wakes in a row.
  - **For agents.** `clawo msg send | reply | inbox | read | who`; `msg_send`, `msg_inbox` and `msg_who` on the
    MCP server, acting as the agent that runs it; `messaging: {"tools": true}` gives a session the same tools on
    an MCP server of its own, and `messaging: false` keeps a session off the forum.
  - **Hooks.** `clawo hooks install` registers one shell shim with agy and Codex (Codex's entries trusted through
    its app-server), keeping every other entry. It costs a file test when there is nothing to hand over.
  - **A2A door.** `/a2a/forums/agents` serves the forum as an A2A agent whose skills are its members.
  - **Engines.** `engine_capabilities` reports how a message reaches each engine mid-turn (`messagesMidTurn`).
- `clawo tty state | type --pane <target>`: type into an interactive agent by the same rules.

- A script that no agent runs (a monitor, a cron or launchd job) sends with `clawo msg send --as <its name>`
  (`ta send --as` passes it on). Its message is marked as a script's and takes no answer; an agent's own `--as` is
  ignored.

### Changed

- `autoloop_chat` returns once its own Planner turn and the runner-bound controls it emitted have been handled. It
  used to block until the run's queue went idle, often through later Coder and Reviewer iterations; a caller that
  relied on that must poll `autoloop_status` instead.
- `session_send_to`, `team_send` and `team_list` reach every member of the standing forum, not only this
  server's sessions; waiting messages no longer need `session_deliver_inbox` to be handed over.
- A clawo session gets a message as `<cross-session-message from id summary re kind>`; an agent in a terminal
  gets it plainly, `[from <name> · <id>] text`, with one line on how to answer. `session_inbox` entries carry
  `id`, `to`, `kind` and `re`.
- Whether an agent in a terminal is in a turn is read from every sign there is: Claude Code's own session
  record, the busy marker clawo's hooks keep (refreshed at each model call and tool call), and its screen
  (agy's spinner, Codex's `esc to interrupt`), so an agent started before the hooks, or in a long turn, is not
  typed into.
- One grammar for the blocks agents write: a swarm's action blocks count only at the start of a line, and a
  `<new-forum-post>` anywhere outside code (fenced or in backticks), so a block quoted from an example is not
  posted. The examples in briefs and hints are in backticks.
- A swarm's board keeps who was handed what in the forum's own record; an older swarm's state goes on it once
  as it reloads.
- The session's MCP server for delegation is `bin/member-mcp.js`, which also serves the messaging tools.
- Tested with Claude Code 2.1.336, Codex 0.174.0, agy 1.5.24, Grok Build 1.0.100, Cursor 2026.12.02 and OpenCode 2.4.4;
  the `agy-acp`, `grok` and `cursor` presets are verified against them.

### Fixed

- `autoloop_chat` returns the reply of the Planner turn that handled its own message. A message sent while the
  Planner was busy with another one returned at once with an empty reply, and the caller of the other message got
  the reply meant for this one: the call returned whatever the Planner said last before the run's queue went idle.
  Replies are now matched to the message by its `msg_id`, and a message sent while the Planner is busy waits its
  turn. The call no longer fails with another message's error; such an error, and a control of its turn that
  fails, is logged as a run error. The result keeps `reply` and adds `msg_id` and `status`: `completed` (the reply
  may be empty, for a turn of autoloop controls only), `parked` (the run is paused; the message is delivered on
  resume), `send_timeout`, `pending` (not handed to the Planner, because the run stopped or an earlier message
  failed; it stays queued and is delivered on the next delivery or resume) or `unconfirmed` (the run stopped while
  the Planner had it). The dispatcher's `planner_reply` event carries the `msg_id` of the message the turn handled
  as its second argument.
- Codex 0.174 made `codex exec` take the user's configured approval policy and reviewer, where it used to ask for
  nothing. Every `codex exec` run of clawo's (`codex` sessions, `codex_resume`, `codex_review`) now states
  `approval_policy="never"`, so the session's sandbox mode stays the boundary whatever the user's Codex config says.
- A message to a busy session whose engine takes nothing mid-turn waited until someone called
  `session_deliver_inbox`; it is now handed over when the session's turn ends.
- An answer written in a turn the engine started itself was dropped; it is sent.

## [8.1.0] - 2026-12-02

### Added

- Swarms on any engine (`swarm` on `session_start`, `clawo swarm`). A coordinator session, on any engine, adds
  workers on any engines, which work on one task and talk on one board. Engines that have no swarm of their own
  take part, because clawo runs the swarm turn by turn:
  - **Delivery.** A post that names a member is handed to it mid-turn where its engine takes that, or at its next
    turn, which clawo starts when the member is idle.
  - **How agents act.** Members write blocks in their replies: `<swarm-add>`, `<swarm-post>`, `<swarm-land>`,
    `<swarm-kill>`, `<swarm-sync>`, `<swarm-done>`.
  - **Workspaces.** An author works in a git worktree of its own on a branch of its own. Landing it merges the
    branch into the coordinator's directory after a check that touches no tree. On a conflict, clawo merges the
    coordinator's work into the author's branch for the author to resolve.
  - **Limits.** The coordinator's `maxBudgetUsd` covers every worker. A swarm also has a turn limit, a turn timeout,
    and a cap on posts two workers trade without the coordinator. Members whose turns keep failing are marked
    failing.
  - **Lifecycle.** An unattended swarm stops when it stalls. Interrupting the coordinator pauses the whole swarm.
    A swarm sleeps and goes on across server restarts.
  - **Status.** `coding_session_status` shows the swarm on its coordinator. `clawo swarm status` and
    `clawo swarm board` read it.
- `instructionDirs` (Claude Code): directories whose instruction files the session loads, as Claude Code
  2.1.333's `--instruction-dirs`. Each is also added as a directory the session may use.

### Fixed

- On Claude Code, a message handed to a session mid-turn that the CLI runs as a turn of its own now has its result
  recorded and read like any turn the engine starts. Its result used to be dropped.
- An autoloop run that chains many iters in one drain no longer stalls between them. The runner stops a drain after
  `maxDispatchDepth` messages (64 by default) to catch a message ping-pong, but it counted every message in the
  drain, including real progress. A run whose iters followed each other within one drain hit the limit at a
  handoff, for example `iter_artifacts` to the runner, and sat with every role idle until the stall check kicked
  it about 30 minutes later. The count now restarts whenever a committed verdict advances the iter, so it bounds
  only messages handled without progress; a real ping-pong is still stopped.

### Changed

- gpt-5.6-sol and bare gpt-5.6 are priced at OpenAI's current $5/$30 per million tokens (cached $0.50).
- Tested with Claude Code 2.1.333 and agy 1.5.21; the `agy-acp` preset is verified against agy 1.5.21.

## [8.0.5] - 2026-12-02

### Fixed

- `session_interrupt` stops a turn the Claude Code CLI started on its own after a background task finished. Such a
  turn starts with no message of the session and no `command_lifecycle` event, so the session took itself to be
  idle: the interrupt answered `interrupted: false` and never reached the CLI, and the turn ran on. It is now
  running from its `init` to its result, and the interrupt ends it.
- A Claude Code session started with `resumeSessionId` is recorded under that conversation from its start. It was
  recorded only after its first turn, so a session stopped before then (an idle cleanup, a server restart) started
  a new conversation the next time it was started by name.

## [8.0.4] - 2026-12-01

### Fixed

- `agy-pro` and `agy-flash` work on a subscription sign-in again. Since 2026-12-01 a subscription sign-in no longer
  lists Gemini 4 Argon or Gemini 3.8 Flash, and agy refused both as an invalid model selection, so every turn that
  named either alias failed. Each alias now runs on the first model of its list that the sign-in's `agy models`
  lists, read once per session: `agy-pro` on Argon, else Carbon, else Neon; `agy-flash` on 3.8 Flash, else Hydrogen.
  With a `GEMINI_API_KEY` they still run on Argon and 3.8 Flash. The session is reported and priced as the model it
  ran on, and its log says when an alias moved.
- A Cursor turn that fails because `cursor-agent` now starts the Grok CLI says so. Cursor is now Grok Build, and the
  Cursor CLI can switch `agent`, `grok` and `cursor-agent` to the unified Grok CLI; such a turn ended with grok's
  refusal of the Cursor flags. It now names the cause and the way back: `cursor-agent update --channel cursor`, or
  the `grok` engine.

### Changed

- Gemini 4 Argon and Carbon are priced at $4/$20 per million tokens (cached $0.20), Google's rates from 2026-12-01.
- Tested with grok 1.0.97 and Cursor Agent 2026.12.01; the `grok` and `cursor` ACP presets are verified against them.

## [8.0.3] - 2026-11-30

### Fixed

- `workflow_cancel` ends a run no process holds: one a shutdown suspended, or one left by a process that ended
  without stopping it. Cancel reached only runs live in the process it was called on, so such a run returned
  `cancelled: false` and stayed non-terminal for good. The run is now claimed, its interrupted nodes and the run are
  marked `cancelled` without running anything, and the claim is handed back; a run another live process holds is
  still cancelled only there.
- A run whose lease names a process that is gone reports `execution: suspended` in `workflow_status` and
  `detached: true` in `workflow_list` (`running*` in `clawo workflow list`), not `running`.
- A cancelled run's cost includes what a goal node had checkpointed but never reported, because the node never
  returned.
- A run in a worktree of its own that ends after its worktree was removed by hand records the commit its branch
  holds, not the commit it started from.

## [8.0.2] - 2026-11-30

### Fixed

- A goal whose resumed conversation is gone ends `blocked` at once. agy 1.5.20 refuses an unknown `--conversation`
  id with `conversation "<id>" not found`, where earlier versions started a new conversation; the goal took the new
  error for a passing failure, paused, and was refused again on every resume until its retries ran out.
- A model given without an engine as an agy model URL (`gemini-api://<model>`) or as a registered agy model with its
  effort in the slug (`gemini-4-neon-high`, as `agy models` lists them) starts agy, not the legacy Gemini CLI.
- A custom agy model (a model URL) takes the `xhigh` and `max` efforts agy accepts for it since 1.5.20; they were
  lowered to `high`.

### Changed

- Tested against agy 1.5.20, and the `agy-acp` preset is verified against it.
- The docs say agy offers Gemini 4 Neon and Carbon on a sign-in whose plan includes them, not only with an API key or
  Application Default Credentials.

## [8.0.1] - 2026-11-29

### Fixed

- A session's spend cap holds across a restart of its engine: a new tool list (`session_update_tools`) or a model
  its engine switches to only by restarting (`session_switch_model`) keeps the session's spend, turns, tokens,
  conversation record and fallback state, where before the session started again from zero.
- A codex-app session that resumes or forks a thread counts only what the thread spends from then on. Its first
  usage report included every turn the thread had before, in its spend, its spend cap and its first ledger row.
- The cost a session reports (`/session/cost`, an ACP client's usage) includes the engines it moved away from
  at a usage limit and the side questions clawo answered for it, as its status and its spend cap already did.
- A session that moves to another engine at a usage limit records the engine it started on at once, so a re-sent
  turn that fails on the new engine still lets the session come back to the first one when it is resumed.
- `ultraplan_start` plans on the default engine in a read-only sandbox where the engine has one. On Codex and
  OpenCode, which take no plan mode, the planner could write to the project, and it was handed the `opus` model on
  engines that do not run it.
- A session that reads only never skips permission checks. A read-only or `plan` Claude Code session no longer gets
  `--dangerously-skip-permissions`, which Claude Code applies ahead of `--permission-mode`; a `plan` Grok session
  runs without `--always-approve`; a `plan` Antigravity session stays in `--mode plan`; an orchestrated session's
  Claude Code planner under `dontAsk` starts without `dangerouslySkipPermissions`; and a session that reads only
  leaves it behind when it moves to another engine at a usage limit or is handed off.
- A read-only goal never goes on on Claude Code, whose goal loop runs with permissions bypassed, also when its
  `fallbackEngines` come from the defaults file: it is refused at start, and fails before opening a session when
  the defaults file names Claude Code only by the time the run starts or resumes.
- A workflow's `maxBudgetUsd` holds a fan-out's goal agents, whose child runs now get what is left of it, and a
  verifier's fix rounds: each fixer session is capped at what is left, and no round starts once it is spent.
- A goal's `tokenBudget` holds across resumes and reopened sessions. An OpenCode goal started its budget over on
  each resume, and a session reopened after its process exited, or by a resumed run, lost the budget on Claude
  Code, agy, Cursor, OpenCode and clawo's own goal loop. A reopened session now counts it from where on the thread
  the objective was set, as a live one does.
- A Cursor turn that times out stops the commands `cursor-agent` started, as on every other engine.
- A streamed send (`clawo session-send --stream`, the streamed `/session/send`, MCP progress) shows the tool calls of
  ACP agents, codex-app and Antigravity sessions as they start and end, as on the other engines; a declined or
  failed codex-app command streams as failed.
- `engine_capabilities` reports `plan` as `fallback` on Codex and a persistent custom engine, which ask for a plan
  in the message, and `aside` as `unsupported` on an A2A agent without clawo's session extension and on a custom
  engine whose config maps no read-only mode. `session_aside` refuses those at once, with the reason, where it
  started a session that could never answer.
- An A2A error about a session field that a later message of the context changes names the field, not the value
  the context's first message set.
- `clawo goal -e` lists `a2a`, and the error for a default engine that runs no goals names `--cursor`.
- A delegating planner's `fallbackEngines` are checked at start as the planner would run on each engine, so one
  that cannot take the delegation tools in its read-only mode (Cursor, OpenCode) is refused at start rather than
  at the usage limit that would have moved it there.

## [8.0.0] - 2026-11-29

### Added

- **Orchestrated sessions.** `executor` on `session_start` (`clawo session-start --executor codex`) splits a session
  in two: its own model talks with you and plans, and an executor — a session of its own on any engine,
  `<name>-executor` — does the work in the same directory, for example Gemini on agy planning for Codex, or Claude
  Code for Codex on GPT-5.5. The planner hands out work in `<executor-task>` blocks, gets each task's reply back,
  checks the work and hands out more, or answers, for up to `maxRounds` rounds (default 3). The planner reads but does
  not change the workspace (read-only, `dontAsk` on Claude Code) unless told otherwise. Each turn has its own
  run-ledger row on the session that ran it; the send's `usage` covers them all and `orchestration` lists the tasks;
  `maxBudgetUsd` caps both sides together; `session_interrupt` stops whichever side runs. The executor starts and
  stops with the session and comes back when the session is resumed by name.
- `orchestratorRoles` on an Antigravity session picks the planner and executor of agy's own Orchestrator
  (`--orchestrator-roles planner=gemini-4-neon-high --orchestrator-roles executor=claude-sonnet-5-5`), for that
  session only. `coding_session_status` says which models the last Orchestrator turn ran on, and a role agy ran on
  another model is logged: agy takes only some models as executor.
- **Delegation.** `delegation` on `session_start` (`clawo session-start --delegation`) lets the session's agent hand
  work to other engines itself, mid-turn. It gets five tools on an MCP server clawo adds to the session —
  `delegate`, `delegate_wait`, `delegate_send`, `delegate_list`, `delegate_stop` — and decides on its own which
  engines to use, how many agents to start and when to wait. Each agent is a session of its own (`<name>-d<n>`, or
  the name the agent gives it) in the same directory with the session's permissions: a read-only session's agents
  are read-only. An agent keeps its conversation between tasks, stops with the session, and can delegate in turn up
  to `maxDepth` levels; `engines` limits where agents run and `maxChildren` how many run at a time. A task longer
  than the tool call's wait (45 s by default) answers `running`, and `delegate_wait` picks it up. The session's
  `maxBudgetUsd` covers the whole tree, an interrupt reaches the agents' tasks, and each agent's ledger rows carry
  `delegatedBy`. Each call reaches a loopback endpoint of the session manager with a token of the session's own, so
  delegation works the same under `clawo serve`, the MCP server, the OpenClaw plugin and the SDK.
- **MCP servers per session.** `mcpServers` on `session_start` (`clawo session-start --mcp-servers @servers.json`, a
  `clawo config` key) gives a session MCP servers of its own, by name — stdio (`command`, `args`, `env`) or remote
  (`url`, `headers`, `transport: 'http' | 'sse'`) — beside the user's MCP configuration and never written into it,
  with their tools approved: Claude Code (a `--mcp-config` file readable by the owner only, and `mcp__<name>` allow
  rules), Codex and codex-app (`-c mcp_servers.*`; stdio environments and HTTP headers through files and
  environment variables, not the command line), Cursor (a plugin directory of the session's own), OpenCode 1 and 2
  (`OPENCODE_CONFIG_CONTENT`) and ACP agents (`session/new`, `load` and `resume`, held to the agent's
  `mcpCapabilities`). The files holding their secrets are removed when the session stops or the process exits, and
  on Claude Code and codex-app also when the engine process ends or the session fails to start. In a read-only
  session Claude Code and Codex run only the tools a server marks read-only, and an orchestrated
  session's Claude Code planner under `dontAsk` gets none of their tools approved. agy and grok in print mode,
  custom engines, A2A agents, an SSE server on Codex or OpenCode, a transport an ACP agent does not take, a
  read-only OpenCode 1 session, and on Codex and OpenCode 1 a name their own configuration already has (they would
  merge the two) refuse the session at start; the `agy-acp` and `grok` ACP presets take them. An executor, a
  handoff's new session and an engine a session fails over to get the same servers. clawo as an ACP agent gives a
  session the MCP servers its client names in `session/new` and `session/resume` (stdio, HTTP and SSE).
- `clawo session-start` reads a JSON flag's value from a file (`--mcp-servers @servers.json`) or stdin
  (`--mcp-servers -`).
- **Engine failover at usage limits.** `fallbackEngines` (`clawo session-start --fallback-engines`, a `clawo config`
  key): when a turn hits a usage or rate limit — after Claude Code's own accounts — the session goes on on the next
  engine under the same name and directory, with the conversation carried over, and the message is sent again, at
  most once per engine. The moves are listed as `failovers` on the send result and in `coding_session_status`; the
  refused turn keeps its own ledger row (`limited`); spend, stats and `maxBudgetUsd` add up across engines; resuming
  by name resumes on the new engine. A read-only session stays read-only on the engine it moves to, and an engine of
  the list that could never take the session (its `mcpServers`, its `delegation`) fails the start. Executors, agent
  nodes, fan-out agents and council seats take it in their specs.
- Goals go on on another engine at a usage limit too: `fallbackEngines` on a goal node, the goal template,
  `workflow_start`, and `clawo goal --fallback <engine>`. The objective continues in the same node with what the
  engine before it handed over, and the run's outcome row splits the spend by engine. The move is checkpointed once
  the next engine has the goal, so a run resumed in the middle of one picks the goal up on the engine and thread it
  was moving from.
- One usage-limit classification for every engine (`src/usage-limit.ts`), with the reset time when the engine gives
  one.
- **Workspace turns.** Sessions that can write to the same workspace — one git work tree, or one directory outside
  git — take turns, across every clawo process on the machine. Read-only sessions never wait, and separate worktrees
  are separate workspaces. An orchestrated send holds the workspace for all its rounds, and its executor and the
  agents a session delegates to work under the hold of the turn they work for; a session started from inside a turn
  enters under its ancestor's hold. A goal holds its workspace while active, and a rewind that restores files takes
  it like a turn; a goal still waiting for its workspace when its session is stopped or replaced fails instead of
  taking it. A crashed holder's hold is reclaimed. `workspaceLock` (`serialize` | `off`) and
  `workspaceLockTimeoutMs` are session fields and `clawo config` keys; agent, fan-out and goal nodes, `fanout_start`
  and `clawo fanout --workspace-lock` take `workspaceLock`, and goal nodes `workspaceLockTimeoutMs`. Send and
  fan-out results report `workspaceWaitMs`, and `coding_session_status` the workspace's holders.
- **A2A, both ways** (Agent2Agent protocol 1.0, JSON-RPC binding). The embedded server publishes an Agent Card at
  `/.well-known/agent-card.json` and serves `/a2a` behind the server token: `SendMessage`, `SendStreamingMessage`,
  `GetTask`, `ListTasks`, `CancelTask`, `SubscribeToTask`, `GetExtendedAgentCard`. A context is a coding session on
  the default engine or the engine its skill names, a message is a turn, `CancelTask` interrupts it, and the reply
  streams as the task's artifact; clawo's session extension takes the skill, session fields and per-message effort,
  model and plan, and reports each task's engine, model and usage. A client that disconnects ends its wait or its
  stream, not its task. A context's skill and session fields are kept in an owner-only file, so after a restart its
  session starts with them again and a client may restate them; a request takes an image of up to 20 MB.
- The `a2a` engine: a session on a remote A2A agent, named by URL (`--a2a https://…`, its token from
  `CLAWO_A2A_TOKEN_<HOST>[_<PORT>]`, each `.` of the host written `_` and each `-` written `__`), an `a2a` preset, or
  an inline config from a local caller. The context carries the conversation; replies stream when the agent streams,
  and the task is polled otherwise and when a stream closes before its task ends; an interrupt is `CancelTask`; a
  model, skill, sandbox or images go only where the agent's card says they can, and are refused otherwise; a plan
  send carries `plan` to an agent with clawo's session extension, and asks for a plan in the message otherwise.
  Requests go only to the agent's origin and the origins its config lists in `interfaceOrigins`, redirects are not
  followed, and cards, answers and replies are read up to a size limit. Fan-out, council, workflow nodes, `solve`,
  goals, executors and `session_handoff` take `a2aAgent`, and `fallbackEngines` and `delegation` take
  `a2a:<preset|url>`.
- **Turn streaming on every surface.** `POST /session/send` with `stream: true` (or `Accept: text/event-stream`)
  answers with Server-Sent Events — `text`, `tool_use`, `tool_result`, an orchestrated session's executor events
  tagged `source: "executor"`, then the same JSON the plain call returns; `clawo session-send --stream` prints the
  text as it arrives and tool activity on stderr (`--json`: one line per event); MCP `session_send` sends
  `notifications/progress` when the call carries a `progressToken`; ACP clients get a `tool_call_update` for every
  tool call; the OpenAI-compatible endpoint streams when the request carries `tools`.
- **The same capabilities on every engine.** Structured output: `jsonSchema` goes in the message where the engine
  takes none, and every reply's value is validated and returned as `structuredOutput` (or
  `structuredOutputError`), with one retry carrying the validation error. Compaction on Cursor, OpenCode 1 and ACP
  agents: a summary turn, then a fresh conversation of the same engine seeded with it (`trigger: 'fallback'`). Side
  questions on every engine: where the engine has none, a throwaway read-only session of the same engine and model
  answers from the conversation record, with its own ledger row (`nodeKind: 'aside'`) counted toward the session's
  budget. A plan per send on every engine: a plan-only instruction where the engine's sends take no `plan`.
- `engine_capabilities` tool and `clawo capabilities [engine] [--session <name>]`: what each engine or live session
  can do and how — the engine's own way, or clawo's fallback — read from the engine wrappers.
- `clawoVersion` and `engineVersion` on every run-ledger row and workflow outcome row.
- The `acp` engine uses what the agent advertises: its commands (`session_command`, `turnCommand`), session modes
  (`acpMode`, `plan` sends, the `mode` command), models and thought levels (at start, as a live switch and per send)
  and plan updates (`stats.acpPlan`, the turn's `plan`). An ACP preset can say its agent reports usage per turn
  (`usage: "turn"`), which is added up; `agy-acp` does.
- Custom engines declare `commandStyle: 'text'` and `commands`.

### Changed

- The defaults file (`~/.claw-orchestrator/config.json`) is written readable by its owner only.
- A `jsonSchema` that cannot be used fails the session start.
- OpenCode 1 sessions take no messages mid-turn (`deliverMidTurn`).
- A persistent custom engine's compaction reports `ok: false` when its `/compact` turn fails.
- The goal loops count grok's free-usage refusal, Codex's out-of-credits and spend-cap messages and Cursor's limit
  codes as usage limits; "Context limit reached", a disk quota, and a limit that names nothing of the account ("Tool
  call limit reached", grok's "max-turns limit reached") are no longer one.
- A failed codex-app turn's error carries the server's reason.
- Writable fan-out agents that share a workspace take turns, goal agents included (a goal for its active stretch);
  read-only agents still run in parallel, and `workspaceLock: 'off'` keeps the earlier behaviour. Each agent waits
  for its workspace for as long as the fan-out may run, and the fan-out's timeout is sized for its agents one after
  another: the goal agents' timeouts add up instead of the longest one counting, and a `fanout` node written
  without `timeoutMs` gets that bound instead of 30 minutes.
- `POST /session/send` answers `ok: false` for a turn that failed, and `clawo session-send` exits 1 for it.
- A goal on Claude Code with `sandboxMode: 'read-only'` (a goal node, a fan-out goal agent, or a goal whose
  `fallbackEngines` include Claude Code) fails at start. Its loop runs with permissions bypassed, so the setting was
  not applied.
- `examples/promo-video/` is now `examples/verification-demo/`: the record of one bug run on five engines and how to
  re-run it. The film and its sources are gone from the repository, and the README leads with a new picture.

### Fixed

- `maxBudgetUsd` holds every turn a session runs: an engine command that starts one (`session_command`), the engine's
  own side question, a compaction and the retry of a reply that missed its schema are refused once the cap is reached.
  An engine command that starts a turn waits for the workspace and holds it, as a send does.
- An Antigravity turn that agy ended on a refused tool is continued in the same conversation, told what was refused,
  in every permission mode and even when the agent had already replied; only a read-only turn that ended empty was
  continued before. A refusal ends the turn of every agent the turn started too, so a `/boost` or `/teamwork` turn
  whose worker ran a command the session does not allow came back with the coordinator's "waiting for the workers"
  line as its reply. The reply now holds the text of each part.
- A read-only session handed off to another engine (`session_handoff`) is read-only there too, whatever way its own
  engine held it.
- A read-only custom-engine session (`sandboxMode: 'read-only'`) runs the CLI's `permissionModes.plan` value whatever
  its `permissionMode`, and is not given the CLI's skip-permissions flag. It ran the value of its permission mode
  (`acceptEdits` by default) whenever the config mapped that mode, so a config that mapped it to a writing value let
  the session write. A config with no `permissionModes.plan` refuses a read-only session.
- `clawo acp`: the `plan` permission ("Plan (read-only)") runs Codex sessions, legacy gemini sessions and the council's
  Codex seat in their engine's read-only sandbox. These engines take no permission mode, so they ran writable.
- `GET /session/status`, `/session/grep`, `/session/cost` and `/session/team-list` read their fields from the query
  string (`?name=<session>`, and `pattern` and `limit` for grep), as `/runs` does. A GET has no body, so these
  answered "Session 'undefined' not found".
- A Claude Code session whose start fails before its process runs (an argument the system refuses, such as one with
  a NUL byte) removes the files it wrote for its start at once, not when the server exits.
- `clawo session-send` without `--stream` waits for a turn however long it runs. It used to give up after five
  minutes with "Cannot connect" while the turn went on; a server that answers with no JSON is now named as such.
- A grok goal's usage limit is read from grok's log for its own session: another grok session's throttle no longer
  counts as this one's refusal, and another session's successful call no longer hides it. Another session's
  refusal still counts when it says the account's allowance is spent. The same goes for the reason a compaction
  gives.
- `clawo-mcp` stops the sessions it started, and exits, when its host closes stdin or sends SIGTERM or SIGINT; the
  engine processes used to outlive it.
- A fan-out's answers and synthesis, in `fanout_status` and in their saved files, show a forum post an agent wrote in
  its reply as text (its title in bold, then its body), as ultrareview does, instead of the block's markup.
- The `cursor` ACP preset runs on a config directory of the session's own and no longer changes the user's default
  Cursor model.
- ACP: every engine's tool calls appear, and each is closed by a `tool_call_update` (`completed` or `failed`).
- Codex and Grok tool events reached stream consumers under the engine's own type.
- Claude Code tool results are reported to the stream; Codex commands are reported when they start.
- Streamed text puts each message after a tool call on a paragraph of its own.
- The OpenAI-compatible endpoint streams the text before a tool call when the request carries `tools`.
- The skill's description in `skills/SKILL.md` is valid YAML again. A quote in it ended the string early, so a host
  with a strict YAML parser (Antigravity) did not load the skill.

## [7.38.0] - 2026-11-28

### Added

- **One surface for each engine's own features.** `session_command` lists and runs a session's engine commands
  (slash commands, skills, custom commands, engine RPCs; `clawo session-command`) and refuses one that needs a
  person, `engine_quota` reads how much of an engine account's quota is left (`clawo quota`), `session_aside` asks a
  side question that leaves the conversation as it was (`clawo session-aside`), and `session_rewind` drops the last
  turns, optionally restoring their files (`clawo session-rewind`; on `codex-app` it is `codex_rollback`). The
  `turnCommand` session field runs every message through an engine command (`--turn-command /boost`). `session_send`
  takes a `model` for one message, and the turn is recorded under it; `session_switch_model` and
  `POST /session/effort` switch in place where the engine can (`live`); `session_compact` waits for the compaction
  and returns its token counts; `coding_session_status` adds `contextBreakdown` and `engineTurns`. A goal node, the
  `goal` template and `clawo goal --native-goal` take `nativeGoal` to run an engine's own goal loop instead of
  clawo's. An engine without one of these says `… is not supported on <engine>`. Where they run: `session_command`
  and a `model` per send on every engine but ACP and custom ones; `session_aside` on Claude Code, Codex, Grok and
  OpenCode 2; `session_rewind` on Claude Code and OpenCode 2 (files too) and Codex (the conversation only);
  `engine_quota` for Claude Code, Codex, agy, Grok, OpenCode (Go usage limits) and Cursor (the plan only);
  `nativeGoal` on agy, Grok, Cursor and OpenCode 2; a context breakdown on Claude Code (by category) and Codex (the
  total).
- **Claude Code.** `session_command` lists the commands the CLI's `initialize` reports (built-in, skill, plugin,
  custom) and adds control requests as commands that run beside a turn: `mcp-status`, `mcp-reconnect`, `get-plan`,
  `background-tasks`, `stop-task`, `ultracode on|off`, `applied-settings`, `permission-rules`, `hooks-listing`,
  `export-conversation`, `workspace-diff`. It refuses a name the listing does not have, `/config` and
  `/output-style <style>` (both write the user's settings files). `session_aside` is the CLI's side question;
  `session_rewind` takes `turns` or a `messageId`, and restores files from the session's file checkpoints after
  checking they can be; models and efforts switch in place (a model run through the proxy still restarts);
  `engine_quota` reads the last `rate_limit_event`, or `get_usage` before the first turn; the context breakdown is
  `get_context_usage`'s. Status adds `fastModeState` and `compactions`. New session options, each for the session
  only: `fastMode`, `advisor` (`--advisor`) and `outputStyle`.
- **Codex** (`codex` and `codex-app`). Commands run as app-server RPCs, never as message text — on `codex-app`'s own
  app-server, on a short-lived one for `codex`: `status`, `usage`, `model`, `mcp` (`reload` on `codex-app`),
  `skills` (`roots <dir>...` on `codex-app`), `hooks`, `plugins`, `apps`, `experimental`, `permissions`, `config`,
  `memories [on|off|summary]`, `rename`, `rollout`, `thread`, `items`, `search`, `threads` (the local Codex history),
  `modes`, `providers`, `requirements`, `exec` (a command in the session's sandbox and directory, no model turn),
  `compact`, `review` (its reviewer's spend counted), `init`, `inject`, `shell` (on `danger-full-access` only) and
  each skill by name; on `codex-app` also `ps`, `stop`, `diff`, `queue` (the thread's message queue, each message an
  engine turn once the thread is idle), `turn` (the running turn's model, effort or reasoning summary, with Codex's
  `step_model_switching` feature on) and `implement` (runs an approved plan). `engine_quota` reads
  `account/rateLimits/read`. On `codex`, `session_compact`, `session_aside` and `session_rewind` run on a
  short-lived app-server; on `codex-app`, `session_aside` is `thread/sample`, cancelled when it times out.
  `turnCommand` is `/plan` or a skill. On `codex-app`, plan mode is Codex's collaboration mode, a result event
  carries the turn's diff, `sessionName` names the thread, and `includeHookEvents` streams hook events.
- **Antigravity (agy).** `session_command` lists and runs agy's info commands, which answer with structured `data`
  and no turn (`/usage`, `/credits`, `/skills`, `/model`, …), its system commands (`/goal`, `/compact`, `/plan`,
  `/boost`, `/teamwork` (sent with `[skip-interview]`), `/schedule`, `/browser`, `/learn`) and its skills, and
  refuses a name agy does not have. `turnCommand` takes `/boost`, `/teamwork`, `/swarm`, `/run-workflow` or a skill.
  `plan` on a send runs `/plan` and returns the plan; models and efforts switch in place; `nativeGoal` runs agy's own
  `/goal`; `engine_quota` reads `/usage` and `/credits`; `session_compact` reports the tokens before and after (after:
  an estimate). The spend of `/teamwork` members, `/swarm` workers, `/run-workflow` agents and subagents is read
  from their transcripts and counted with the session's. agy's orchestrator models are registered
  (`gemini-pro-orchestrator`, `-neon`, `-argon`; alias `agy-orchestrator`), an orchestrator turn priced request by
  request from the conversation's transcript. New `agy-acp` preset (`agy acp`).
- **Grok Build.** `session_command` lists grok's built-ins, skills and workflows with grok's descriptions, and its
  TUI commands as needing a person; it refuses a name grok does not have. `session_compact` is judged by the context
  `/session-info` reports before and after (`ok: false` when it did not shrink), and leaves a conversation with no
  turns alone. `session_aside` runs on a fork of the conversation with every tool removed. `nativeGoal` runs grok's
  own `/goal`, its verdict read from grok's goal state. `engine_quota` reads the plan (ACP `_x.ai/billing`) and the
  rolling 24-hour window from the last usage-limit refusal grok logged. New `grok` ACP preset (`grok agent stdio`)
  for what a one-shot process cannot finish: background workflows and `/loop`, whose results arrive as engine turns.
- **Cursor.** `effort`, which Cursor has no flag for, picks the model id for that effort from
  `cursor-agent models`; models switch in place; images are attached with `--image`. `session_command` and
  `turnCommand` run Cursor's commands and skills, listed through a short-lived `cursor-agent acp`. The session's
  `agents` become Cursor subagents. `nativeGoal` runs Cursor's own `/goal` (`clawo goal --cursor --native-goal`).
  `engine_quota` reports the plan tier (Cursor shows usage windows only in its TUI). New `cursor` ACP preset
  (`cursor-agent acp`).
- **OpenCode 2.** A session holds a private OpenCode server while in use (stopped after 30 s unused) and runs its
  turns as `run --server` clients of it. Through it: steering the turn in flight (cross-session messages,
  `workflow_steer`, goal steers), the server's own interrupt, OpenCode's commands (`init`, `review`, `goal`,
  `automation` and custom ones) through `session_command` and `turnCommand`, beside clawo's `shell`, `skill`,
  `models`, `agents`, `skills`, `mcp`, `usage` and `goal-status`; `session_compact` and `autoCompactPercent`, waited
  for, with token counts; `session_aside` (`generate`); `session_rewind`, files included; and `nativeGoal`
  (OpenCode's own `/goal`). `plan` on a send runs OpenCode's plan agent, models and efforts switch in place, and
  `engine_quota` reads OpenCode Go's usage limits. OpenCode 1 runs a command as `run --command`.
- Turns an engine starts itself (a `/loop` tick, a scheduled wakeup, a background workflow reporting back, a
  `codex-app` turn no send waits for) are recorded as their own run-ledger rows (`origin: "engine"`), and an
  engine's answer that ran no model (`localCommand`) is not recorded as a turn.
- An ACP agent config can name a protocol extension clawo knows (`extension: "grok"`, as the `grok` preset does):
  through it the agent reports each turn's usage, and the turns it starts itself arrive as engine turns.
- The weekly sweep (`scripts/sweep.ts`) also reviews the options an engine hides from `--help` (read from Claude's
  and Cursor's shipped JavaScript), lists each engine's own slash commands without a model turn (Codex: its
  app-server methods) and holds every name to a decision in `scripts/sweep-reviewed.json`, and on a live run checks
  that a session option does not write the user's engine config (Cursor's `--model`, on a scratch config
  directory). A scan or listing that cannot run fails the sweep. `--only <engines>` runs a subset.

### Changed

- `session_compact` fails on an engine that cannot compact (`cursor`, `acp`, OpenCode 1.x, one-shot custom
  engines) instead of returning `ok: true` having done nothing, and runs after any message in flight. `codex`,
  `grok` and OpenCode 2 compact now.
- `session_send`'s `effort` is taken by claude, codex, codex-app, agy, grok, cursor and opencode, for that turn
  only: on claude it is the CLI's effort setting, set for the turn and put back after it, instead of an `ultrathink`
  prefix (`POST /session/effort` sets it in place too); codex and cursor ignored it, and on codex-app it could stay
  on the thread for later turns. `plan` runs the turn in the engine's own plan mode on claude, codex-app, agy, grok,
  cursor and opencode and returns to the session's mode after it; on codex and persistent custom engines it is a
  plan-only prefix. `images` are taken by cursor too.
- Claude Code sessions keep file checkpoints (`CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1` unless the environment
  sets it), so a rewind can restore files.
- On `codex-app`, a turn no send waits for (a goal loop's, a send's that timed out) counts as a turn but never as a
  success, and is an engine turn when no goal owns the thread.
- A Grok session refuses, before anything runs, a message grok's print mode cannot do — a TUI command (which
  headless grok would send to the model as text), `/loop`, a workflow launch, `/feedback`, `/context` — naming what
  to use instead. `/compact` sent as a message is compacted and checked.
- Read-only Cursor sessions run in Cursor's Ask mode (`--mode ask`) instead of Plan mode, behind the same deny
  config. A `/goal <objective>` message on Cursor is refused with a pointer to the native goal.
- OpenCode 2 turns no longer run on `--standalone` by default; they fall back to it when the held server fails to
  start, and `CLAWO_OPENCODE_STANDALONE=1` keeps every turn there.
- Tested engine versions: Antigravity 1.5.17 → 1.5.19.

### Fixed

- **Claude Code.** A command the CLI answers itself (`/usage`, `/context`, a bare `/goal`) no longer counts as a
  turn or sets the session's context size to zero; a forked skill that runs a model (`/code-review`) is still a
  turn. A `/loop` tick or a scheduled wakeup no longer answers the send waiting or counts as its success: it is an
  engine turn. `ultracode` sessions allow the Workflow tool, which the default spawn otherwise refused on every
  call. The session's start time no longer moves with every command.
- **Codex (`codex-app`).** A sub-agent's turn no longer answers the parent's send (with the sub-agent's text, turn
  count and usage): only the session thread's notifications reach its turn, and every thread's usage is added up.
  `session_compact` and `autoCompactPercent` wait for the compaction to end, so the send after it no longer fails with
  `ActiveTurnNotSteerable`, and a compaction is not counted as a turn. A session no longer records its project as
  trusted in `~/.codex/config.toml`: a new thread opens read-only and gets its sandbox before any turn, and, as with
  `codex exec`, a project's own `.codex/` config loads only where the user trusts the project. `codex_rollback` counts
  only the turns a user message started, so it no longer fails with "no persisted start boundary" after a compaction.
  A thread the server reroutes to another model (`model/rerouted`) is billed at that model.
- **Codex (`codex`).** Sub-agents' spend, which `codex exec --json` does not report, is read from their rollout files
  and counted.
- **Antigravity (agy).** A turn on a resumed conversation was billed for the whole conversation again (agy's result
  reports the conversation's running total); each turn is now billed from its own requests. A command that runs no
  model — an info command, even one with an empty answer (`/agents`, `/hooks`), or one agy refuses as interactive-only
  (`/btw`, `/clear`) — no longer counts as a turn or fails as an empty reply. `session_compact` returned before the
  compaction finished, which then counted as a failed turn; it now waits, and a compaction is not a turn. A command in
  a read-only session, or as the first message under `appendSystemPrompt`, reached the model as text. Orchestrator
  models failed on the `--effort` agy refuses for them. A session without a model was billed at Flash while running
  agy's default; it is billed at the model agy reports. A turn the timeout cut short lost its spend.
- **Grok Build.** A turn whose `end` line leaves spend out (a cut-off subagent, `cost_is_partial`) is costed from
  `grok usage <id>`.
- **Cursor.** Sessions no longer change Cursor's default model: `cursor-agent --model` stores it in
  `~/.cursor/cli-config.json`, so each session runs on a config directory of its own and always passes `--model`
  (`auto` by default). A turn is billed at the model id it was given, not Cursor's display name.
  `permissionMode: "plan"` is read-only (it ran with `--force`). A plan-mode turn returns its plan (it returned an
  empty reply). `/loop` returns with the loop's first turn and reports each later tick as an engine turn until
  `session_interrupt` (it never returned).

## [7.37.1] - 2026-11-27

### Fixed

- A post the runtime wrote — a steer, a council injection, a gate question or answer, a verdict, a round report, an
  autoloop message, a message between sessions — that an agent removes from the forum's spool, or rewrites there, is
  still read, listed and handed over as the runtime wrote it: readers take it from the run's durable copy, which the
  forum's ledger names. Its id is not given out again.

## [7.37.0] - 2026-11-27

### Added

- **The run forum carries every mode's messages.** Every message between a run's agents, the orchestrator and the
  user is a post on the run's forum, which every run now has. `forum` decides only whether the agents are on it
  (briefed, able to run `clawo forum`, pushed what is addressed to them). Decisions never come from it: council
  votes, verifier verdicts, gate approvals, autoloop controls and acceptance are still read from an agent's own reply
  or from the kernel; a post only mirrors them.
  - Two reserved names, `user` and `orchestrator`, speak for the person who started the run and for clawo. A post
    under either counts only when the forum's authored ledger, which only the runtime writes, holds it; any other line
    under those names is shown as `user (unverified)` and treated as an agent's. Pushed posts are framed by who wrote
    them, and agent text that reaches another agent's prompt is fenced.
  - **Workflows.** `workflow_steer` posts the steer as the user's `FIX: …`, so running agents that take input
    mid-turn have it at once; the queue and its restart accounting are unchanged. A node's output is posted as
    `DONE: <member> output` when the node ends. A `human_gate` asks `ASK @user: …`, and `workflow_approve`,
    `POST /workflow/<id>/approve` and `clawo workflow approve --comment` take a comment, posted with the answer and
    handed to the next agent. The verifier mirrors its verdict. A verifier's fixer, a fan-out's synthesis and a
    subflow's agents are members. `workflow_start` takes `forum` for every template; `clawo solve --forum`,
    `clawo goal --forum`.
  - **Council.** Seats are members for their rounds (on by default; `forum: false` turns it off). Each round report
    is posted for its seat, and the next round's history is built from those posts. Seats ask and answer each other
    mid-round and post their reviews (`council_review` returns them as `forumReviews`). `council_inject` posts the
    user's message: it works from any process, adds to earlier messages instead of replacing them, reaches running
    seats mid-turn and every seat's next round. `workflow_steer` reaches a council's next round. UltraApp's build
    council runs on its build run's forum, and each round is a build event the narrator reports.
  - **Autoloop.** The Planner, Coder and Reviewer are members (on by default; `forum: false` on `autoloop_start`
    turns it off); the Reviewer posts and reads nothing of the others. The loop's messages are posted — directives,
    acknowledgements, iteration summaries, verdicts with audit notes, errors, the user's chat — and the Planner's and
    Coder's turns carry the posts addressed to them. `workflow_steer` reaches a running autoloop.
  - **Ultraplan and ultrareview** run on a forum by default. Each reviewer posts its findings as it finds them and
    sees no other reviewer's posts; `ultrareview_status` reports `forum: { posts, failTitles, openAsks }` while the
    review runs. The planner asks the user with `ASK @user: …`; `ultraplan_status` lists those as `openAsks`, and a
    `workflow_forum post` answers it during the planner's turn. ACP's ultraplan and ultrareview modes stream new post
    titles as thoughts.
  - **Sessions.** Cross-session messages (`session_send_to`, `team_send`, broadcasts) are posts on a session forum
    (`fm-sessions-…`, one per server process), delivered as before. A session answers a message with a
    `<new-forum-post re="p…">` block in its reply, and the answer goes back to the sender. Handoffs are recorded there.
  - `workflow_forum` takes `author` (`orchestrator`, `user`), `re` and `to`, returns a post's notes and each listed
    post's `authority`, and lists any run's forum or a session forum (`fm-…`).
  - The dashboard shows each run's forum live in the Runs, Council and Autoloop views, with who each post speaks for,
    and posts to a run as the user. `/workflow/<id>/events` and `/autoloop/<id>/events` send `forum_post` events.

### Changed

- A fan-out's synthesis pass always runs read-only (`permissionMode: "plan"` and `sandboxMode: "read-only"`; plan
  alone on ACP); `synthesisPermissionMode` no longer has an effect.
- Sessions a run started (a council, an autoloop, a fan-out, a workflow node) are left out of broadcasts and
  `team_list`, and `session_send_to` to or from one is refused with a pointer to `workflow_forum post` on its run.
  Claude Code sessions a mode starts refuse native peer messages unless the mode sets `crossSessionInbound`. A
  session cannot message itself.
- `session_inbox` shows the newest 200 messages, read or not, and counts a message read once it was handed over.
- The forum's spool is created owner-only (`0700`/`0600`), removed when its run ends and put back from the run
  directory when it is needed again; spools of finished or deleted runs are removed when a server starts. Deleting a
  run removes its spool, so a run that reuses the id starts on an empty forum.

### Fixed

- **A run left behind by a reboot can be resumed again.** On the same host a lease was judged only by whether its
  pid was alive. After a reboot, or once the owner exited, that pid could be reused by an unrelated process, and
  the run then stayed locked with no owner to release it. On Linux the lease now also records the host's boot id
  and the owner process's start time: a lease taken under another boot, or whose pid now belongs to a process
  started at a different time, is stale. Leases written before this change are judged by the pid alone.
- A steer that a running goal took but never handed over was lost and still counted as consumed; it now goes back to
  the run's queue for the next node.
- `council_inject`, `council_status`, `council_abort` and `council_review` work on councils started from the
  `council` template or a custom spec (they assumed node id `main`), and a council resumed after a stop goes on from
  the last round every seat finished instead of starting over.
- A Codex council seat in its `workspace-write` sandbox could not commit in its worktree, since git's metadata lies
  outside the sandbox; the council now commits the seat's changes to its `council/<name>` branch after each of its
  turns, running nothing the seat wrote (no hooks, no fsmonitor, no submodules).
- `ultraplan_status`'s `sessionName` names the planner's actual session.

## [7.36.0] - 2026-11-27

### Added

- **The run forum works with any coding CLI, read-only included.** An agent that cannot run `clawo forum` — a
  read-only session (`sandboxMode: "read-only"`, `permissionMode: "plan"`), or an engine with no shell — posts by
  writing `<new-forum-post title="FAIL: …" re="p00012">details</new-forum-post>` in its reply; the orchestrator
  posts it under the agent's name as soon as the block is complete (`via: "reply"`). Its brief carries the forum as
  it stands (roster, titles, the posts that name it in full) instead of commands, and pushes and digests hand it
  whole posts. Read-only agents could not use the forum at all before: neither post nor list. Claude Code,
  Antigravity, Grok, Cursor and OpenCode agents now post, read and answer one another on one forum whether writable,
  sandboxed or read-only.
- **A fan-out takes a forum as one flag**: `clawo fanout … --forum`, `forum` on `fanout_start` and on the `fanout`
  template of `workflow_start`.

### Changed

- `fanout_start` and `workflow_start` templates take up to 64 agents (was 16).

## [7.35.0] - 2026-11-26

### Added

- **Cursor is a supported engine again** (`engine: 'cursor'`, `--cursor`; Cursor Agent `cursor-agent` 2026.11.22).
  Its CLI kept shipping, and the reason it was set aside — no way to tell which model a turn ran on — no longer
  holds: the model Cursor reports (`auto`, or the id given) is what the turn is billed as, a third-party model at
  its provider's registry price with Cursor's effort and `-fast` suffixes dropped, `auto` as Composer 2.5. The
  weekly sweep tracks it again, and every flag and subcommand it offers is reviewed. New on the engine:
  `sandboxMode: 'workspace-write'` runs in Cursor's sandbox (edits and commands in the workspace; writes outside
  it and the network refused), `permissionMode: 'auto'` uses Cursor's Auto-review, `addDir` and `pluginDir` reach
  `--add-dir` and `--plugin-dir`, text streams as it is written, and goals run on it turn by turn
  (`clawo goal --cursor`). The ACP agent's model picker lists Cursor's models.
- **agy sessions compact** through agy's own `/compact`, run as a turn with slash commands on for it;
  `compactSession` was a no-op on agy.
- `POST /session/model` with `"now": true` switches the model at once, keeping the conversation (`switchModel`);
  without it the model is only stored for the next restart, as before.
- Session status carries `reportedModel` — the model the engine says it runs, when that differs from the one
  configured — and a goal's run row in the ledger uses it.

### Fixed

- An agy session's model switch takes the names agy lists (an effort suffix, orchestrators, other vendors' models it
  serves), which the registry has no entry for; agy refuses an unknown one at the next turn.
- A model named with an effort suffix (`gemini-4-hydrogen-high`) has its base model's context window, not the
  200,000 fallback that read a conversation at 19 % of a million as 95 % full.
- **Cursor turns were under-billed.** Cursor reports input tokens without the cache reads, and the cost
  subtracted the cache reads from them anyway; cache reads and writes are now billed on top of the input.

### Changed

- Tested engine versions: Claude Code 2.1.332, Antigravity 1.5.17, OpenCode 2 2.4.2, Cursor Agent 2026.11.22.

## [7.34.0] - 2026-11-24

### Added

- **`clawo session-interrupt <name>` and `POST /session/interrupt` stop a session's running turn**, by its
  engine's own means: the Claude CLI's interrupt control request, Codex app-server's `turn/interrupt`, or a
  one-shot engine's process for the turn (Codex exec, Antigravity, Grok, OpenCode). The session stays and its
  conversation carries on with the next send. A turn nobody waits on — a goal's, an inbox delivery — is stopped
  too, and between turns nothing is sent: the answer is `interrupted: false`.

## [7.33.0] - 2026-11-24

### Added

- **A Claude Code goal moves to the next Claude account at a usage limit.** With `claudeAccount` (`clawo goal
--claude-account auto`, or `claudeAccount` on a goal node or the `goal` template of `workflow_start`), a turn
  the account refuses moves the goal's session to the next available account in the rotation, continuing the
  same conversation, and the goal resumes at once instead of waiting for the limit to reset. A goal drives its
  turns inside its session, so the rotation `sendMessage` applies after each turn never saw them.

### Changed

- **Checks in a run with a sandboxed agent no longer see the server's secrets.** A check runs code the agent
  wrote, outside the agent's sandbox. When an agent, goal, or fan-out or council agent of the run was sandboxed —
  Codex and `codex-app` by default, an explicit `read-only` / `workspace-write` `sandboxMode`, or a `launcher` —
  command and metric checks now run with a minimal environment: `PATH`, `HOME`, locale, temp dirs and toolchain
  variables, without any name containing `KEY`, `SECRET`, `TOKEN`, `PASSWORD`, `AUTH` and the like. A check that
  needs one names it: `passEnv` on the contract (`--pass-env OPENAI_API_KEY`, prefixes as `AWS_*`), or
  `checkEnv: "inherit"` (`--check-env inherit`) for the old behaviour. Runs whose agents were not sandboxed, and
  `verify_run`, are unchanged. The evidence bundle records which environment the checks had.
- **The skill description opens with when to use it.** Codex shows about 120 characters of each skill's
  description when many skills are installed; ours spent them on a definition, so a Codex session asked for a
  second opinion from Gemini or a review by several models did not reach for it. The description now starts
  with those scenarios, and also names metric checks and comparing models across runs (`clawo runs --by
model`).

## [7.32.0] - 2026-11-24

### Added

- **`metric` checks: "better than before", measured.** A contract check that reads a number from a command's output
  (`json` path, RE2 `pattern`, or the last number printed) and holds it to `min`/`max` and, with `minDelta` /
  `maxRegression`, to the same command run on the run's base commit in a temporary worktree — so "faster" or "more
  accurate" is decided by measuring both trees, not by an agent's report. The base value is measured once per run;
  the benchmark scripts a metric runs are protected like the tests.
- **One ledger row per workflow run.** As a run ends it writes its verdict, cost, duration and spend by engine and
  model (`~/.claw-orchestrator/runs/outcomes/`), goals included, whose spend no turn row recorded. `clawo runs --by
model` (or `engine`, `workflow`, `run`) compares the verified rate, cost and cost per verified run across runs;
  `GET /runs/outcomes` serves the same.
- **Runs in a worktree of their own.** `isolation: "worktree"` on a spec (`clawo solve --isolate`, `clawo goal
--isolate`, `isolation` on `workflow_start`) runs the workflow in a git worktree of the repository's HEAD, on a
  local branch `clawo/<runId>`, with the checkout's untracked `node_modules`/`.venv` linked in. The caller's
  checkout is never written; when the run ends — verified or not — what it left is committed to the branch and the
  worktree is removed, and a resume checks the branch out again. Nothing is pushed.
- **A spend cap for the whole run.** `maxBudgetUsd` on a spec (`--max-budget` on `solve`, `goal`, `fanout`) fails
  the run before a node once it is reached; each node's sessions get what is left, and a goal stops once it has
  spent it.
- **More is protected from an agent that would loosen its checks.** Lint, format and type-check configuration
  (`tsconfig*.json`, ESLint, Prettier, Biome, Ruff, mypy, flake8, pylint, golangci, stylelint) is compared like
  the tests; a contract's `protectPaths` names more files or directories (a judge's config, fixtures), and the
  repository scripts a command check runs by path (`node eval/judge.mjs`) are protected without being named. A
  test record git could not take in a repository now fails the check instead of letting the run pass unchecked.
- **Fan-out answers are saved as files.** Each agent's output, and the synthesis, are written to the run directory
  (`outputs/<agent>.md`, `outputs/synthesis.md`); `fanout_status` results name them (`outputFile`, `synthesisFile`), and
  `clawo fanout --wait` prints where each is saved. A long report can be read whole there, where an MCP client may cut
  a large tool result.
- **A fan-out agent that runs out of time says so and keeps what it wrote**: `timedOut: true`, an error naming the
  timeout, and the text the agent had streamed as its output (agy streams nothing before its turn ends).
- `clawo fanout --agent-timeout <minutes>`.
- **`clawo tool <name> '<json>'` calls any plugin tool**, through `POST /tool/<name>` on the server (`GET /tool` lists
  them), so a shell reaches the tools that have no command of their own: ultrareview, ultraplan, council, autoloop,
  ultraapp, session handoff, codex steer and the rest. SKILL.md now opens with a table of tasks and the command for
  each.
- **`autoCompactWindow` on Antigravity.** The session field now also reaches agy, as `AGY_CLI_AUTO_COMPACT_OVERRIDE`
  (agy 1.5.15+): the token count at which agy compacts the conversation, at least 100000, or `auto` for agy's own
  threshold. A smaller value is refused at start; below the size of a message, agy fails the turn.

### Fixed

Found by reviewing this repository with three engines on clawo's own fan-out:

- **`solve`'s implementer had five minutes a turn.** An agent node passed no timeout to its turn, which fell back
  to the session manager's five-minute default inside a node allowed thirty. A turn now runs for the node's
  timeout.
- **`solve`'s implementer reads the triage and review findings, and a repair continues its conversation.** The
  scouts' and reviewers' answers were recorded and read by no node; agent nodes take `inputs` (earlier nodes'
  output, framed as data) and `continueConversation`.
- **A run whose declared contract failed is refuted, whatever a later verifier says.** A later inline verifier's
  pass overwrote the outcome, so a run with a red run-level contract could end `verified`.
- **A repair sees more of what failed.** A failed command check keeps stdout as well as stderr (test runners print
  failures to stdout); a repair visit gets twenty telling lines per check and where the logs are; a fix-on-red
  round sees every failing check, runs within a 20-minute turn as the verifier's `fixer` says (`solve` passes the
  implementer's engine and permissions), and its cost counts toward the run's.
- **Cancel and timeouts stop the work.** A cancelled or timed-out agent node stops its session; engines run in
  their own process group, so stopping one stops the commands it started; a command check running when its run
  is cancelled is killed, and checks a cancelled run never reached count as not passed instead of being left out.
- **Every directory a run works in is checked at start**, as a session's is: a workflow node could run in a system
  or credentials directory.
- **Autoloop's acceptance gate judges each iteration against where it started.** It had no base commit and no
  test snapshot, so `diff_policy` saw nothing and edited tests went unseen, and it could not be configured:
  `autoloop_start` and `POST /autoloop/new` now take `contract`.
- **`--wait` follows a run to its end.** `clawo solve`, `fanout` and `goal` with `--wait` exited 1 with the run still
  running after five minutes without an event (Node's fetch drops a silent response body). The event stream now carries
  a heartbeat, and the CLI opens it again whenever it ends before the run does.
- **A read-only Antigravity session no longer ends a turn empty when the agent reaches for a shell command.** Plan mode
  refuses the command and agy ended the turn with no reply, so a read-only review on agy often returned nothing. Each
  read-only turn now tells the agent to read with its file tools, and a turn a refused tool ended empty is continued in
  the same conversation, at most twice.

### Changed

- **A fan-out agent may run 30 minutes by default** (`agentTimeoutMs`), not 10: a review or an analysis of a whole
  codebase takes 15 to 30. The skill description now leads with running several engines on one task, and SKILL.md
  opens with a recipe for it.
- Tested engine versions: Claude Code 2.1.331, Codex 0.172.0, Antigravity 1.5.16 and OpenCode 2 2.4.1. OpenCode 2 is
  documented as installed from npm, `@opencode/cli`. Since agy 1.5.16 its Auto mode, which `permissionMode: 'auto'`
  selects, also creates and edits files outside the workspace without asking when they are inside a version-controlled
  repository; see multi-engine.md.

## [7.31.0] - 2026-11-21

### Added

- **Goals on every engine.** `clawo goal --agy`, `--grok`, `--opencode` and `--acp <preset>`, goal nodes and fan-out goal
  agents run on Antigravity, Grok Build, OpenCode and ACP agents as well as on Claude Code and Codex. These engines have
  no goal loop of their own, so clawo runs it on one conversation: the agent declares the goal done with a last line
  `GOAL COMPLETE` (or `GOAL BLOCKED: <reason>`), and a turn that ends with neither is followed by one that tells it to
  continue. Token budgets, usage-limit and stall resumes, repairs on the same conversation after a red verdict and
  reattaching after a crash work as on the other two; a team of goal agents can mix engines.

### Fixed

- **A Codex goal's repair pass, and its reattach after a crash, resume its thread again.** Since 7.29.0 the goal
  node opened its codex-app session as an ephemeral thread, which `thread/resume` cannot reattach: a repair visit
  after a red verdict, or a reattach after the engine process died, came back on a new thread and failed. The node
  now keeps the session out of the resume registry only, as it does on Claude Code.
- **A Codex goal sent back to repair marks itself complete once it has fixed the cause.** Its objective said its
  own test run did not count, and gave no way to see the runtime's checks pass, so an agent that had fixed the
  failure marked the goal `blocked`. It now says the checks run again after the agent stops.
- **A goal names an engine a goal runs on, or is refused at start.** A goal node naming another engine ran on Codex:
  the node treated every engine but `claude` as Codex.
- **A fan-out goal agent's result names the engine it ran on**; it said `codex-app` for every agent but Claude Code.

## [7.30.0] - 2026-11-21

### Added

- **One set of CLI flags for every engine.** Every `session_start` parameter is a `clawo session-start` flag, named
  after it (`--strict-mcp-config`, `--sandbox-mode`/`--sandbox`, `--codex-config key=value`, `--trust-project`, …)
  and built from the tool's own schema, so the CLI and the MCP tool take the same options and each engine's wrapper
  maps them to its own. The engine is picked with a shorthand — `--claude`, `--codex`, `--codex-app`, `--agy`,
  `--grok`, `--opencode`, `--acp <preset>`, `--custom <preset>` — or `-e`, on `session-start`, `solve`, `goal` and
  `fanout` alike; two different picks are an error. `solve` and `fanout` also take `--effort`, `--permission-mode`
  and `--sandbox` (and `solve` `-m` and `--append-system-prompt`) for their agents, and `session-send` takes
  `--image <path>`.
- **Defaults, set once for every entry point.** `~/.claw-orchestrator/config.json` (`CLAWO_CONFIG`) holds the
  default engine (`defaults.engine`, Claude Code until set) and any other session field for every engine
  (`defaults.<field>`) or for one (`engines.<engine>.<field>`). The server reads it on every session start, so the
  CLI, the MCP tools, HTTP callers and workflow nodes take the same defaults, and a change applies without a
  restart. `clawo config` shows, gets, sets and unsets them, checking each key and value against the session
  fields. `session_start` returns the `engine` a session runs on, and `clawo engines` prints the default.
- **A workflow's engines are fixed when it starts.** A node or agent that names no engine is given the default in
  the run's spec at start, so a resume after the default changed keeps the engine its sessions and threads belong
  to; runs recorded before this resume with what an unnamed engine meant then.
- **Forum posts reach agents on every engine.** A push into the turn in flight needs an engine that takes input
  mid-turn (Claude Code, `codex-app`, a goal), so an ASK or FAIL addressed to a Codex, Antigravity, Grok, OpenCode,
  ACP or custom agent was not delivered until it read the forum. Such a post now appears, in full and once, at the
  top of the agent's next `clawo forum` command, and the hub does not push it again; the metrics record it as
  `via: "cli"`.

### Changed

- **`clawo goal` and goal nodes run on the configured default engine when they name none** — Claude Code out of the
  box — instead of Codex. Pass `--codex` (or `"engine": "codex"`) to run a goal on Codex; a default no goal runs on
  (such as `agy`) is refused at start. A goal run recorded earlier still resumes on Codex.
- **Every other place that fell back to Claude Code now falls back to the configured default**: `solve`'s
  implementer and scouts, `fanout`'s first agent (`<default>,codex` without `--engines`), fan-out synthesis, council
  seats, and a fan-out goal agent with no engine, which was refused before.
- **`clawo session-start` no longer sends `acceptEdits` as the permission mode itself**; the server's default
  applies, which is the same value unless `defaults.permissionMode` is set.

## [7.29.0] - 2026-11-21

### Added

- **Images on `session_send`.** `images` takes absolute paths of PNG, JPEG, GIF or WebP files (at most 20 MB, under the
  session's directory, an `addDir` entry or the temp directory). Claude Code gets them as content blocks, Codex as
  `--image=`, `codex-app` as `localImage` input, Grok as content blocks in a private prompt file, OpenCode as `--file`
  (V1) or `-f` (V2). Any other engine refuses the message instead of sending it without them.
- **Claude Code session options**: `strictMcpConfig` (`--strict-mcp-config`), `settingSources` (`--setting-sources`),
  `systemPromptSnapshot` (`--system-prompt-snapshot`; with the CLI's default, a resumed conversation keeps the system
  prompt it started with, so a new `appendSystemPrompt` does not apply until `off`), `pluginDir` (`--plugin-dir`),
  `autoCompactWindow` (`--autocompact`), `appendSubagentSystemPrompt` and `disableSlashCommands` (also agy, and Grok
  as `--verbatim`).
- **Codex**: `codexConfig` (`-c key=value`, or the thread's `config` on `codex-app`; the keys the wrapper sets are
  refused), `codexFeatures` (`--enable` / `--disable`) and `ignoreRules` (`--ignore-rules`). `forkSession` forks with
  `codex exec fork` and, on `codex-app`, `thread/fork`. `codex-app` now honours `noSessionPersistence`
  (`ephemeral`), `appendSystemPrompt` and `systemPrompt` (developer and base instructions), `jsonSchema`
  (`outputSchema`) and `addDir` (writable roots under workspace-write).
- **Antigravity**: `jsonSchema` (`--json-schema`, checked at start), `addDir`, `agent` and `disableSlashCommands`.
- **Grok**: `trustProject` (`--trust`), `addDir`, `debug` / `debugFile`, `worktree`, and `sandboxMode:
'workspace-write'` as `--sandbox workspace`. Text and tool events now stream as they arrive.
- **OpenCode**: `agent`, `--thinking` (reasoning now reaches the stream), `dangerouslySkipPermissions` as `--auto`,
  the session name as `--title`, `forkSession` as `--fork`, `noSessionPersistence` as `--archived` (V2) plus deletion
  of the session on stop, `bare` as `--pure` (V1), `customSessionId` on V2, and V2 retry counts.
- **Gemini 4 Neon** registered ($3 / $15, cached $0.15, 1M context), with its `xhigh` effort tier.
- **The weekly sweep records a decision for every flag and subcommand an engine CLI offers.** Each is either used by
  its wrapper or listed with a reason in `scripts/sweep-reviewed.json`; one with neither fails the sweep, as does an
  agy model whose `xhigh` tier the wrapper does not know.

### Changed

- **Grok `allowedTools` and `disallowedTools` are permission rules**, passed as `--allow` and `--deny` as on Claude
  Code. Entries Grok has no rule for (`Agent`, its own tool ids) still go to `--disallowed-tools`; `tools` stays
  `--tools`.
- **Claude Code sessions pass `--no-chrome` unless `chrome` is `true`**, so a user setting cannot turn Chrome on for
  them.
- **Grok does not wait for background tasks after a turn** (`--no-wait-for-background`).
- **`codex_review` runs `codex exec review --json`** and returns the review's final message, thread id and token
  usage, which also reaches the run ledger.

### Fixed

- **Codex turn results carried every message of the turn**, commentary included, so a `jsonSchema` turn returned prose
  ahead of its JSON. A turn's result is now its final message.
- **`codex_rollback` failed on Codex 0.171**, which removed `thread/rollback`; it now uses `thread/turns/list` and
  `thread/revert`.
- **Grok**: a message starting with `-` failed as an unknown option (the prompt now goes on stdin);
  `disallowedTools: ['Bash']` did not stop shell commands; a turn that ended in a refusal, at `max_tokens` or cancelled
  counted as successful; a turn whose background tasks outlasted the send timeout lost its text and cost.
- **An OpenCode session whose agent did not load ran on the default agent.** OpenCode reports the fallback on stderr,
  which was not checked; a read-only session could run with the writable default agent. The turn is now stopped.
- **Antigravity**: a message that is exactly one of agy's flags, such as `--version`, ran as that flag and returned its
  output as the reply.
- **`jsonSchema`, `addDir` and `agent` were ignored** by the Antigravity and `codex-app` wrappers, and `agent` by
  OpenCode; tool calls were counted as 0 on Antigravity, `codex-app` and Grok.
- **`codex_resume` ran without the workspace-write sandbox its description promised.**
- **Gemini 4 Neon** at `xhigh` or `max` effort was capped at `high`.

## [7.28.1] - 2026-11-20

### Fixed

- **A forum post addresses only members of the forum.** Any `@word` counted, so a value such as `@0.88` in a body
  became a recipient and showed in the metrics as a mention nobody received. A name that is not on the forum is now
  left out (the metrics leave it out of older posts too), and `post` notes a name that looks meant for someone.
- **Forum metrics count a mention that reached its agent, or a later node, as delivered.** A post that an agent got in
  the brief it read when it started counted as never delivered, and so did a FAIL addressed to a fan-out agent that
  had already finished, which the node after it receives in its brief. Each mention now says whether the named agent
  had it by push, digest, brief or read (`via: "brief"` is new), or which later agent had it instead (`handedTo`);
  `handedMentions` counts those, and `unseenMentions` counts only the posts nobody saw.

## [7.28.0] - 2026-11-20

### Added

- **`score.pick` on a run forum** attaches only the named fields of a JSON score (`["ok", "failures"]`,
  `"summary.passed"`) instead of all of it.
- **A forum poster is told when nobody will answer.** `clawo forum post` prints a note when an agent the post names
  has finished and its node is on no loop of the workflow (so it does not run again), has finished but may run
  again, has not started yet, or is not on the forum, and when the post has no tag. `clawo forum list` starts with
  the team and whether each member is running, finished or not started.

### Fixed

- **A forum score is read from the directory the agent works in.** It was read relative to the shell the post came
  from, so a post made from another directory carried `ENOENT` instead of the score.
- **A large forum score no longer fills every post.** The score was cut at 2,000 characters before it was parsed, so
  a large JSON file was attached as broken text, and `read` printed it ahead of the title. It is now parsed whole,
  picked, kept compact within 2,000 characters, and shown by `read` as one line of at most 300 after the body.
- **Forum tags are the forum's own.** Any leading capitals counted as a tag, so a title such as `R1 Barrow Warden
cannot be killed` was tagged `R1`. Tags are now `WIN`, `FAIL`, `ASK`, `FIX`, `DONE` and `INFO`; other leading
  capitals are passed over, and the metrics count a post with none as `OTHER`.

## [7.27.0] - 2026-11-20

### Added

- **A verdict names the rules it was reached under, and a resume keeps them.** A contract's `id` is a name a
  maintainer can keep while changing what the contract checks, so the rules are now named by a fingerprint of their
  content: `sha256` over a canonical serialisation of each check's spec and whether it is required, in order, and
  whether tests are protected. Ids, the repair budget, key order and whitespace do not change it. It is recorded on
  the run record when the run starts (`contractHashes`, for the run's contract and each verifier node's), on the
  verdict, and in every evidence bundle, `verify_run`'s included. A resume always re-checks with the contracts the
  run started with. `workflow_resume` (and `clawo workflow resume <id> --contract <file>`) can declare the contract,
  and per-node contracts (`nodeContracts`), as the caller holds them now; when the rules differ, the resume records
  `contractDrift` (both fingerprints, and whether checks were added, removed or changed) and does not apply them.
  `workflow_status` and `clawo workflow show` report a run's execution, its resumes and its verification apart, so a
  run that resumed cleanly and failed its checks reads `execution: completed` with `outcome: refuted`. Records and
  bundles from earlier versions report the fingerprint as `unknown`. The fingerprint covers the contract as
  declared, not the content of the programs its checks run.
- **`autoloop_status` lists the messages a paused run is holding.** While a run is paused, messages for its agents
  are parked and delivered on resume, but nothing showed what was waiting, so an operator deciding whether to
  resume or stop could not see what resuming would deliver. The status now carries `parked`: one entry per held
  message, in delivery order, with its `msg_id`, `type`, `from`, `to`, `iter` and `ts` and never its text. It is
  present only while something is parked. (#191, thanks @ajmtrz)

### Fixed

- **Stopping `clawo serve` cleanly no longer cancels its workflow runs.** On SIGTERM or SIGINT (a host reboot, a
  service restart, an upgrade, Ctrl-C) every live run was cancelled, which is terminal, so the resume meant to bring
  it back returned it unchanged; only a crash left a run resumable. A shutdown now marks each live run `suspended`,
  freezes its checkpoint without recording the failures its stopped nodes return, and hands its claim back, so the
  run stays where a crash would leave it and the next resume runs its interrupted node again. `workflow_status`
  reports such a run as `execution: suspended`, and `fanout_status`, `council_status`, `ultraplan_status` and
  `ultrareview_status` carry `suspended` while their status still reads `running`. An UltraApp build in flight goes
  back to the front of its queue and resumes from its last finished stage. Only `workflow_cancel` cancels a run.

## [7.26.0] - 2026-11-20

### Added

- **A forum for the agents of a workflow run.** `forum` on a spec (`true`, or `{ push, digestMs, score }`) gives
  every fan-out agent and every `agent` and `goal` node a shared board of titled posts. Agents use it through
  `clawo forum post | list | read`, which each agent's brief spells out with its own name, so any engine that can run
  a shell command can use it. A post can carry the posting agent's current score, read from a file or a command in
  its directory. By default an ASK or FAIL that names an agent (`@name`) is pushed into its work in flight (a goal
  within a second, a Claude Code or `codex-app` session at its next tool round) and the rest is read with `list`;
  `push: "all"`, `"digest"` and `"none"` are there to compare against it. The forum belongs to the run: an agent
  that joins later is told about the posts that name it, the ASKs nobody has answered and the FAILs so far, and a
  fan-out node's result lists the ASKs its agents leave open. `workflow_forum` (and `clawo forum show | metrics`)
  reads it, posts to it and measures it: posts by agent and tag, each ASK's time to its first answer, the open ASKs,
  and how long each post that names an agent took to reach it. The design follows the forum of arXiv 2611.09798.
- **A busy session receives cross-session messages in the turn in flight.** `session_send_to` to a busy Claude Code
  or `codex-app` session hands the message to the running turn, which takes it in at its next tool round, instead of
  queuing it until the inbox is delivered. A busy session on another engine still queues it.
- **A finished goal takes news.** A revisit of a `goal` node that has ended, with no new red verdict, sets the goal
  again on the same thread when a steer, or a forum post that names it, arrived after it ended; without either its
  result stands, as before. A fan-out goal agent is taken up again the same way when its fan-out node is revisited.

### Fixed

- **A steer into a running Claude `/goal` no longer resets the turn's token count.** It was written through the
  session's send path, which starts a new turn's accounting; it is now written into the turn in flight directly.

## [7.25.2] - 2026-11-19

### Fixed

- **A handoff keeps the user's corrections from the middle of a long conversation.** When a transcript does not
  fit, the handoff kept the opening request and the newest turns and left out everything in between, so a
  correction such as "use lr 1e-4, not 3e-4" never reached the new engine. It now keeps the opening request and the
  newest turn, then the user turns in between (newest first, each up to 2,000 characters), then the assistant
  replies; user turns are left out only when they alone do not fit, and each gap says how many turns it held. The
  per-session record, bounded at 1,000,000 characters, drops old replies before old user turns the same way. (#190)
- **An agent node that a resume finds running is told it was interrupted.** Node execution is at-least-once: a node
  whose process stopped part-way runs again from the beginning, and could repeat what it had already done outside
  the run directory, such as submitting a cluster job. A resume now records the interruption on the node, and an
  `agent` node, or a `goal` node that starts a new thread, gets a note ahead of its prompt to check what the earlier
  run already did before doing it again. (#189)
- **A contract with a required check that cannot be parsed is refused.** Such a check used to be dropped, so a
  contract with two required checks, one of them malformed, could pass on the other alone. Only entries marked
  `required: false` are still dropped, and the error names each entry at fault.
- **A `verify_run` that reuses a label keeps the earlier evidence.** Each run under the label used to write the same
  `verify-01` bundle, replacing the previous one and possibly leaving its artifacts mixed into the new one; each run
  now gets the next free `verify-NN`.

## [7.25.1] - 2026-11-19

### Fixed

- **A one-shot session no longer starts a new turn beside one that timed out.** On the engines that start one
  process per message (Codex, Antigravity, Grok, OpenCode, Cursor, Gemini and one-shot custom engines), a timed-out
  send asks its process to stop and returns at once, but the process can keep running, and writing, for a while.
  The session reported itself idle meanwhile, so the next send started a second engine beside it. When the first
  one then closed, it cleared the session's handle on the second, so stopping the session no longer reached the
  engine that was running. The session now stays busy until a stopped process has exited, and the next send waits
  for it: after 5 seconds the process gets SIGKILL, and if it has still not exited 2 seconds later, the send fails
  instead of starting another engine. (#188, thanks @ajmtrz)

### Docs

- The README's News list keeps only milestones, one line each.

## [7.25.0] - 2026-11-18

### Added

- **`autoloop_rebind_role` changes one role's engine, model or effort in a running autoloop run.** Picking up
  another model used to mean stopping the run and starting a new one. The tool (SDK `autoloopRebindRole`) takes
  the run, the role and the target engine, model or effort. The change is applied before the role's next message,
  never during a turn: its session is stopped and a new one starts with the new binding. On the same engine the
  role keeps its conversation; on another engine it starts a new one, which for the Planner requires `force`. The
  Coder and the Reviewer can be rebound once `spawn_subagents` has started them, and a later `spawn_subagents`
  keeps the rebind. An applied binding is written to the run record, and a resumed run starts the role with it.
  `custom` and `acp` engines are not supported. (#187, thanks @ajmtrz)

### Fixed

- **A finished autoloop run no longer stays in the server's memory.** The role selection kept for its checkpoint,
  and now its role bindings, stayed in two per-run maps for the life of the process. They are dropped when the run
  ends, on every path, after the last checkpoint is written. (#187, thanks @ajmtrz)
- **A session started under a registered name on another engine starts a new conversation.** It used to be given
  the previous engine's resume id, which that engine cannot use. A rebind to another engine relies on this.
  (#187, thanks @ajmtrz)

## [7.24.0] - 2026-11-18

### Added

- **OpenCode 2.** The `opencode` engine runs OpenCode 2 releases as well as OpenCode 1.x, and tells them apart by
  `opencode --version` at start. On 2.x every run gets `--standalone`, so a running background service (the desktop
  app starts one) cannot take the turn with its own configuration; effort is sent as `provider/model#variant`, and a
  turn whose variant the model does not offer runs again without it, the way an unsupported effort degrades on 1.x;
  and a read-only session gets the `clawo-readonly` agent as a V2 allowlist that denies every action except `read`,
  `glob` and `grep`. The `0.0.0-beta-N` builds that came before OpenCode 2's first release are still refused. On 2.x,
  a writable session follows OpenCode 2's default policy, which allows file access outside the project;
  `multi-engine.md` says how to keep 1.x's behaviour.
- **GPT-6.2 Astra and Sol.** `gpt-6.2-astra` ($8/$40 per million tokens, cached $0.40) and `gpt-6.2-sol` ($2/$10,
  cached $0.10), which Codex 0.169.1 lists, are registered at their published prices and 1.05M context.

### Fixed

- **Cancelling or stopping an autoloop run no longer starts the Coder or Reviewer again.** Stopping the run stops
  its sessions, which interrupts a turn in progress. The dispatcher took that interruption for a crashed subprocess
  and ran its recovery: it reset the role, which started a new session, and sent the same turn again. So a run that
  had just been cancelled could have a new writer working in its workspace. Once the run is stopped, an interrupted
  turn now ends as a failed dispatch with no reset or retry, and a reset no longer starts a new session. A role
  session that was still starting when the run stopped, whether a reset's restart or a role's first start, is
  stopped as soon as it is up, because the stop could not reach it earlier, and nothing is sent to it.
  (#186, thanks @ajmtrz)
- **A failed OpenCode turn says why.** When opencode reported the failure in an `error` event and printed nothing on
  stderr, the turn failed with only `OpenCode exited with code 1`; it now fails with that event's message.

### Changed

- Tested with Claude Code 2.1.327, Codex 0.169.1, Antigravity 1.5.10, Grok Build 1.0.88, OpenCode 1.19.6 and
  OpenCode 2.3.2. `npx tsx scripts/sweep.ts` looks up OpenCode 2 releases on GitHub, where the 2.x line is published,
  and checks an OpenCode 2 binary named by `OPENCODE2_BIN`.

## [7.23.4] - 2026-11-15

### Fixed

- **Agent-written code in UltraApp host mode and autoloop commits no longer inherits the server's token.** After
  the command checks, two more places still started such code with the server's whole environment: UltraApp's host
  mode, which runs `npm install` and `npm run build` (with the generated app's lifecycle scripts) and then the app
  itself, and the autoloop's iteration and plan commits, whose `git commit` runs the workspace's hooks. Both now
  start without `OPENCLAW_SERVER_TOKEN` and `CLAWO_AUTH_TOKEN`, even when the deploy's `env` or build args set them;
  the rest of the environment is passed as before. (#184, thanks @ajmtrz)
- **Council's git calls and the session manager's Git reads no longer inherit the server's token.** Council runs
  `git commit`, `checkout` and `worktree add` in its project repository, which run that repository's hooks, and the
  session manager reads an autoloop workspace with git, where repository config such as `core.fsmonitor` can run a
  command. Both started those processes with the server's whole environment; they now start without
  `OPENCLAW_SERVER_TOKEN` and `CLAWO_AUTH_TOKEN`, and the rest of the environment is passed as before. (#185, thanks @ajmtrz)

## [7.23.3] - 2026-11-15

### Fixed

- **Contract command checks no longer inherit the server's token.** The engines stopped receiving it in 7.23.2,
  but commands run through `kernel/exec.ts` still started with the server's whole environment: a contract's
  `command` checks, which usually run code the agent wrote, the Git reads behind verification, a screenshot check's
  browser, and a Claude account's `tokenCommand`. They now start without `OPENCLAW_SERVER_TOKEN` and
  `CLAWO_AUTH_TOKEN`, even when the caller passes its own `env`; the rest of the environment is passed as before. A
  `tokenCommand` that read either variable no longer sees it. Engines and these commands share one list of the
  server's credential variables (`kernel/secrets.ts`). (#181, thanks @ajmtrz)
- **Reading a run's changes no longer rewrites the workspace's Git index.** The change set, the patch and the
  tree fingerprint (used by verification, workflow `verifier` nodes, the patch Autoloop hands its Reviewer and
  Council's changed-file list) were read with porcelain `git diff` and `git status`, which refresh the stat data
  of a file that was touched but not changed and write `.git/index` under `index.lock`; a commit running in the
  same repository at that moment could fail on the lock. They now use the plumbing `git diff-index` and
  `git --no-optional-locks status`, which never write the index and give the same output (with default Git
  configuration; plumbing also ignores presentation settings such as `diff.noprefix` or `color.diff`).
  (#182, thanks @ajmtrz)

## [7.23.2] - 2026-11-15

### Fixed

- **Engine CLIs no longer inherit the server's token.** Every engine CLI, ACP agent and custom engine started with
  the server's whole environment, so a token given through `OPENCLAW_SERVER_TOKEN` (or `CLAWO_AUTH_TOKEN`, which
  the `clawo` CLI reads) reached each of them, and anything that logs or reports its environment. Engines, and the
  one-shot Claude CLI calls (`plugin details`, `agents`, `project purge`), now start without both variables, even
  when a preset's `env` sets them; the rest of the environment is passed as before. A `clawo` command run inside a
  session reads the token from `~/.openclaw/server-token`. (#180, thanks @ajmtrz)

## [7.23.1] - 2026-11-15

### Fixed

- **A tool round over the OpenAI-compatible endpoint reaches the session that issued its calls.** A caller with
  no session id is keyed by a hash of its model, system prompt and tool list, so a caller that changed its tool
  list inside one run hashed to a second session: the two sessions were each handed the other's tool results,
  and the run went on with outputs it had not asked for. Tool results are now routed by the tool call ids they
  answer (matched by their 24 hex digits, so an id echoed without its underscore still matches); a session that
  continues under a changed tool list is given the new list in full, on any engine and under an explicit key
  too; and results that no single session asked for are refused with `409` (`code: "tool_call_mismatch"`)
  instead of being delivered.

## [7.23.0] - 2026-11-14

### Added

- **Gemini 4 on Antigravity.** `gemini-4-carbon`, `gemini-4-argon` and `gemini-4-hydrogen` are registered with
  their Gemini API prices and 1M context, and `effort: 'xhigh'` reaches `gemini-4-hydrogen`, the one agy model
  with that tier. `npx tsx scripts/sweep.ts` now checks `agy models` against the registry, and fails when an agy
  alias names a model agy no longer lists.

### Fixed

- **Antigravity sessions in `default`, `manual` or `dontAsk` mode stay in agy's Default mode.** agy 1.5.7 made
  Auto the default mode of a headless run, where its reviewer can let a command run that the session was not
  given: with `--sandbox` alone, a run wrote a file outside its workspace. These modes now also pass agy's
  Default mode (`"agentMode": ""`, merged into the session's `settings`, which must then be a JSON object), so
  every tool call that needs permission is refused; `acceptEdits`, `auto` and `plan` pass the matching `--mode`.
- **`agy-pro` works again.** It named `gemini-3.1-pro`, which agy 1.5.8 dropped, so every turn on it failed. It
  now names `gemini-4-argon`, the Pro-class Gemini 4 model every agy sign-in offers.
- **Antigravity turns count their cache reads.** agy reports cache reads apart from input tokens, and the cost
  left them out; they are now priced at the model's cached rate.
- **Starting an autoloop no longer rewrites the workspace's Git index.** The dirty-worktree check before a start
  ran a plain `git status`, which refreshes stale stat data and writes `.git/index` under `index.lock`; a commit
  running in the same repository at that moment could fail on the lock. The check now runs
  `git --no-optional-locks status`, which reads the same state and leaves the index alone. (#177, thanks @ajmtrz)

### Changed

- Tested with Claude Code 2.1.325, Codex 0.169.0 and Antigravity 1.5.9 (Grok Build 1.0.77 and OpenCode 1.19.5
  unchanged). Codex 0.169.0 loads a project's own configuration and MCP servers only in a directory it trusts;
  `multi-engine.md` says how to trust one.

### Docs

- **A security policy.** `SECURITY.md` says which releases get security fixes (only the latest minor release
  line), how to report a vulnerability privately through GitHub, and what is in and out of scope: the documented
  security model of the embedded server's token, and what an engine session does within the settings it was given
  (prompt injection included), are out of scope; a way past either is in scope. (#178, #179, thanks @ajmtrz)

## [7.22.1] - 2026-11-11

### Fixed

- **A malformed request target no longer ends the server.** The embedded server parsed each request's target
  before authentication and outside any error handling, and `new URL` throws on some targets (`//[/`): one
  such request ended the process, which under OpenClaw is the gateway, with no token needed. The target is
  now parsed once, and one that does not parse is answered with 400 (#176, thanks @ajmtrz), as is one that
  is not a path (`//host/...`). Every request also runs inside a boundary that fails only that request, and
  a route that fails after it has started answering closes the connection instead of throwing again.
- **`/health` answers before anything else reads the request.** It is the one route open without a token,
  yet it buffered up to 5 MB of a POST body and counted against the rate limit that authenticated clients
  from the same address share, so unauthenticated requests could fill the heap or keep those clients at 429. It now answers without reading a body and is not rate-limited, and a request the rate limit refuses
  no longer extends the window.
- **The UltraApp router survives an app that fails mid-response.** When an app reset the connection after
  its response had started, the router wrote a second status line and the server process exited. It now
  closes the client's connection instead, and a status or header Node will not forward becomes a 502.
- **A `codex-app` session that cannot start `codex` fails to start, instead of ending the process.** A
  failed spawn, such as `codex` missing from the gateway's `PATH`, raised an `'error'` event nothing
  listened to; under OpenClaw that ended the gateway.
- **Writing to an engine CLI that has just exited fails the turn, not the process.** The Claude, custom and
  `codex-app` wrappers had no listener for errors on the CLI's stdin, so an EPIPE ended the process, and a
  session error raised between turns, with nothing listening, did the same. Both are now logged, and only
  the turn in flight fails.
- **`<tool_calls>` blocks in OpenAI-compatible replies are found in linear time.** The pattern that found
  them backtracked on a long run of whitespace with no closing tag (4,000 spaces took about 9 seconds), so
  model output could hold the server's event loop.
- **A streaming OpenAI-compatible reply is not written to after it has ended,** which raised an error
  nothing listened to.
- **UltraApp's host runtime reports an app it cannot start** (`npm` or `node` missing from `PATH`) instead
  of ending the server.

## [7.22.0] - 2026-11-11

### Added

- **Claude sessions can run under several Claude accounts, and move to another one at the usage limit.**
  Accounts are listed in `~/.claw-orchestrator/claude-accounts.json`: subscription tokens from
  `claude setup-token`, Anthropic API keys, or Anthropic-compatible gateways, each with its secret in the
  server's environment or the output of a command. `claudeAccount` on `session_start` (and
  `clawo session-start --claude-account`) names one, or `auto` for the first available account in the
  file's rotation; the file's `default` covers sessions that name none. A session on an account in the
  rotation moves to the next account when its account refuses a turn, or before a turn once the account
  passes `switchAt` of a usage window, and continues the same conversation: every account shares the one
  Claude Code configuration directory, so only the credential changes. The credential reaches the CLI in a
  private `--settings` file, never on the command line or in a session's config, registry entry or status,
  and the file is removed when the process ends, when the server exits, or, after a crash, by the next
  server. The accounts file is read only when it belongs to the server's user and nobody else can write it,
  and a gateway on another host must use https. Based on the account profiles proposed in #164, thanks
  @wagnerglorenz.

### Fixed

- **UltraApp's patcher changes files only inside the app's worktree.** The file names in the model's diff
  were joined to the worktree path as written, so a name with `..` segments, or one leading through a
  symlink, could create, change or delete a file elsewhere. Every target must now resolve inside the
  worktree, through symlinks too, and the whole diff is checked before anything is written: a diff with
  one refused or conflicting file changes nothing.
- **UltraApp spec patches cannot reach `Object.prototype`.** A JSON Patch path through `__proto__`, from
  the interview's `update_spec` or a manual spec edit, wrote to the prototype every object in the server
  process shares. Paths with a `__proto__`, `prototype` or `constructor` segment are refused, and a patch
  follows only an object's own properties.
- **UltraApp's `extract_metadata` reads only files added to the run.** The interview model names the file,
  and any path it wrote reached `stat`, `file` and `ffprobe`, an option-shaped name or a URL included. The
  tool now reaches only the files the user added; `file` is given `--`, and `ffprobe` only the `file:`
  protocol.
- **`workflow_start` refuses UltraApp's internal node kinds.** A caller's spec could place `ultraapp_synth`
  or `ultraapp_deploy` with directories, a slug and a version of its own, and a deploy stage then wrote
  outside the run's directory. Both kinds are refused in a caller's spec, inline subflows included, and a
  subflow cannot name a stored run that uses them.
- **UltraApp's router keeps more credentials from apps.** Besides the `clawo_auth` cookie, it now removes
  `Proxy-Authorization`, and an `Authorization` header that carries the server token, as a reverse proxy
  adding the token to every request for the host sends. An app's own `Authorization` passes through.
- **OpenAI-compatible sessions run in a private directory.** Each one ran in
  `<temp dir>/openclaw-compat-<name>`, whose name is predictable: on a host shared with other users,
  someone else could create it first, or put a `CLAUDE.md` above it, before a `bypassPermissions` session
  started there. Sessions now run in `~/.claw-orchestrator/compat/<name>`, mode 0700, and a directory that
  is a symlink or belongs to another user is refused.
- **`/login` redirects only within the server.** A `redirect` such as `/\evil.com`, or one with a tab inside
  `//`, passed the check and took the browser to another host. The target is now resolved the way a
  browser resolves it and must stay on this server.
- **A `file` check's `matches` is compiled with RE2.** A backtracking regular expression ran over a file the
  agent wrote, and a pattern could hold the server's event loop on it. Matching now takes linear time;
  lookarounds and backreferences are refused as an invalid matcher.
- **An evidence id names one bundle.** `GET /workflow/<id>/evidence?evidenceId=` accepted a path and read a
  `bundle.json` from another directory. Evidence ids are single names now.
- **The server token is compared in constant time.**

## [7.21.4] - 2026-11-11

### Fixed

- **UltraApp's router no longer passes the dashboard's auth cookie to apps.** Browsers scope cookies by
  host, not port, so the `clawo_auth` cookie the dashboard sets on `:18796` was also sent to the router on
  `:19000`, which forwarded it, and with it the server's full-control token, to every app backend; a
  backend could also overwrite it with its own `Set-Cookie`. The router now removes `clawo_auth` from the
  request's `Cookie` header and drops any `Set-Cookie` for it from the response. Other cookies pass through.
  (#174, thanks @ajmtrz)

## [7.21.3] - 2026-11-11

### Fixed

- **The built-in model proxy serves only the sessions it started.** The proxy a `claude` session gets for a
  non-Claude model listened on `127.0.0.1` without checking callers, and forwarded with the gateway key and the
  provider keys in the environment, so any local process that found the port could spend them. Each process now
  draws a random secret, which the sessions' base URL carries as its first path segment; requests without it get
  401 before their body is read. Under the secret, bodies are capped at 32 MB, `POST` bodies must be
  `application/json`, and methods other than `POST`, `GET` and `HEAD` get 405. (#173, thanks @ajmtrz)

## [7.21.2] - 2026-11-10

### Fixed

- **Only read routes answer `GET`; every other route accepts only `POST`.** Routing did not look at the method and
  gave a `GET` an empty body, so a `GET` ran state-changing routes: `GET /session/start` started a session, and
  the `/workflow/<id>/…`, `/autoloop/<id>/…` and `/ultraapp/<id>/…` actions ran by `GET` too, some even with an
  extra path segment (`/ultraapp/<id>/answer/x`). `GET` and `HEAD` now reach only an explicit list of reads (the
  lists, `state`, `events`, `evidence`, `chat_history`, `push_log`, `resume-requirements`, `artifacts`, the
  ultraapp snapshot, `/runs`, `/agents`, `/skills`, `/rules`, `/v1/models`, `/v1/sessions`, `/health`, `/login`,
  the dashboard); any other method or route answers 405 with `Allow: POST`. Cookies are not isolated by port,
  so this also stops an `<img>` on a same-site page from acting with the dashboard's `clawo_auth` cookie, and,
  with auth disabled, covers browsers that send no `Sec-Fetch-Site`. (#171, thanks @ajmtrz)
- **A workflow gate is answered only by an explicit `approved` boolean.** `POST /workflow/<id>/approve` treated a
  body without `approved` as an approval; it now answers 400 unless `approved` is `true` or `false`. The CLI and
  the `workflow_approve` tool already send it. (#171, thanks @ajmtrz)
- **UltraApp's Docker deploys publish the backend port on loopback only.** `docker run` used
  `-p <port>:3000`, which publishes the port on every host interface, although the router reaches the backend on
  `127.0.0.1`. It now uses `-p 127.0.0.1:<port>:3000`. Containers created earlier keep their old binding for as
  long as they exist (`stop`/`start`, promoting that version back and daemon restarts reuse them); deploy a new
  version and remove the old containers, or delete the run, to rebind. (#172, thanks @ajmtrz)
- **With auth disabled, a web page in a browser on the same host can no longer drive the server.** Under
  `OPENCLAW_SERVER_TOKEN=disabled` the `/v1/*` CORS reply echoed any `Origin`, no route checked `Host`, and a
  `Content-Type` that merely contained `application/json` was accepted. So a page could call
  `/v1/chat/completions` cross-origin, any route through DNS rebinding, or `POST /session/start` without a
  preflight (`text/plain;application/json`); an `<img>` could even start a session with `GET /session/start`.
  While auth is off, the server now serves only requests from this host: `Host` and any `Origin` must be
  `localhost`, `127.0.0.1` or `[::1]`, a cross-site request without `Origin` is refused, and only loopback
  origins get CORS headers, whatever `OPENCLAW_CORS_ORIGINS` says (403 otherwise). A POST body's media type
  must now be exactly `application/json` (parameters such as `charset` allowed) in every mode. With auth on,
  only that `Content-Type` check changes. A non-loopback bind or a proxy forwarding another hostname now
  gets 403s with auth disabled. (#170, thanks @ajmtrz)

## [7.21.1] - 2026-11-10

### Fixed

- **The package passes ClawHub's publish validation.** ClawHub rejects an external code plugin whose
  `package.json` has no `openclaw.compat.pluginApi` or `openclaw.build.openclawVersion`. Both are now declared:
  the plugin API range is the existing OpenClaw peer range (`>=2026.3.0`), and the build version is the OpenClaw
  version resolved in `package-lock.json` (`2026.6.8`). A test keeps both in step with
  `peerDependencies` and `package-lock.json`. (#167, thanks @ajmtrz)

### Added

- **GitHub releases can also publish to ClawHub.** `.github/workflows/clawhub-publish.yml` packs a tarball
  equivalent to the npm publish and publishes it through ClawHub's reusable `package-publish.yml` workflow (pinned by
  commit SHA). It runs once the repository secret `CLAWHUB_TOKEN` is set and skips releases until then; setup
  is in `AGENTS.md` under Release Process. (#167, #168, thanks @ajmtrz)

### Changed

- **The embedded server's token is documented as a full-control credential.** A request that carries it can
  already run commands as the server's user (a `bypassPermissions` session, a `/v1/chat/completions` turn, a
  council, contract `command` checks, a `launcher`), so `getting-started.md` has a new Security model section:
  where the server runs (including inside the OpenClaw Gateway), the default `127.0.0.1` bind, what the token
  is equivalent to, why `OPENCLAW_SERVER_TOKEN=disabled` is unsafe wherever a browser runs, what a tunnel or
  non-loopback bind exposes, and how to rotate the token. `README.md`, `cli.md`, `dashboard.md`,
  `openai-compat.md` and `tools.md` point to it. The comment on the inline custom-engine refusal no longer
  calls the token a monitoring credential: the refusal keeps credential-bearing engine configs out of request
  bodies and run specs, and is not a security boundary. (#169, thanks @ajmtrz)

## [7.21.0] - 2026-11-10

### Fixed

- **The plugin loads when its dependencies are installed without lifecycle scripts.** OpenClaw installs
  plugin dependencies with `npm install --ignore-scripts`, which left the native `re2` addon unbuilt: the
  install exited 0 and the plugin then failed to load with `Cannot find module './build/Release/re2.node'`.
  User-supplied patterns (`session_grep`, `/session/grep`, custom-engine `sanitizePatterns`) now compile with
  [re2js](https://github.com/le0pard/re2js), a pure-JavaScript port of RE2 with no install script. They keep
  RE2's linear-time matching (#64), its rejection of lookbehind and backreferences, and native `re2`'s
  translation of JavaScript escape syntax (`\u00e9`, `\cA`, `\p{Letter}`, `(?<name>…)`). `\C` (one UTF-8
  byte) is now rejected. (#166, thanks @ajmtrz)

### Changed

- **`validateRegex` returns a `SafeRegex`** (`test`, `replaceAll`, `flags`; type exported from the package)
  instead of a `RegExp`-typed RE2 object. SDK callers that used other `RegExp` members or passed the result to
  `String.prototype.replace` need `test` / `replaceAll`.

## [7.20.2] - 2026-11-10

### Fixed

- **Claude Fable 5.2 is priced, and the `fable` alias now means it.** `claude-fable-5-2` and `claude-mythos-5-2`
  are registered at $8/$40 per Mtok with $0.20 cache reads and a 1M context. Claude Code 2.1.321 made Fable 5.2
  its default Fable model, and its `fable` resolves to `claude-fable-5-2`, so a `fable` session was being priced
  at Fable 5.1's $10/$50 and a session on the full id at the family default.
- **A session's context percentage is its last request, not the turn's summed usage.** A turn makes one
  API request per tool round, and the usage an engine reports for the turn adds them up: on Claude, five
  requests of about 170k read as 86% of a 1M window and set off an 85% `autoCompactPercent` with the context
  at 17%. The figure is now the prompt of the turn's last request — on Claude from each request's `assistant`
  event (a subagent's requests are left out), on Antigravity from its `agent_response` steps, on Codex from
  the `token_count` events in the thread's rollout, and on Grok from the per-request `usage` events of
  `--output-format streaming-json`, which the wrapper now asks for in place of `json`. Antigravity's figure
  now also counts cached reads, which it had left out. Spend still counts every request.
- **Council seats now pass `sandboxMode` to the seat's session** on the SDK (`councilStart`) and
  workflow (`council` node) routes instead of dropping it. Omission is unchanged; how a mode is
  applied remains engine-specific. (#165, thanks @ajmtrz)

### Changed

- Tested with Claude Code 2.1.322 and Codex 0.167.0.

## [7.20.1] - 2026-11-08

### Fixed

- **OpenAI-compatible requests no longer time out after 5 minutes.** A chat completion now waits up to 30 minutes
  for the turn (`OPENAI_COMPAT_TURN_TIMEOUT_MS` to change it). The 5-minute session default cut off gateway agents
  whose single reply ran longer, and the gateway retried the same slow turn and then fell back to another model.
- **A rejected Planner control now shows in the Autoloop reply.** When a control block fails validation or
  cannot be applied, the reply starts with a diagnostic (naming the problem for a validation error) and
  `decisions.jsonl` gets a `planner_control_error` row. Before, the control was dropped with only a warning
  in the server log, which still has the raw error. Nothing is retried automatically. (#162, thanks @ajmtrz)
- **`CLAUDE_BIN` now takes effect for `clawo serve` and the MCP server.** The session manager always passed
  `claude`, so the variable the docs describe was ignored; an explicit `claudeBin` still wins.
  (#163, thanks @wagnerglorenz)

### Changed

- Tested with Claude Code 2.1.319, Antigravity 1.5.3 and Grok Build 1.0.77 (Codex 0.166.0 and OpenCode 1.19.5
  unchanged): one live turn on each through its wrapper, and the model registry matches the OpenAI, Anthropic
  and xAI published prices.

## [7.20.0] - 2026-11-04

### Added

- **A fan-out agent can run as a goal.** Given an `objective` (engine `claude` or `codex`), it works until the
  goal is met, out of budget, or blocked, under the same rules as a `goal` node, beside the agents that take
  one turn. Each goal runs in a child run checkpointed on the node, so a resumed parent reattaches to it
  instead of starting it again; its result carries the goal's run id and final status. With per-agent `cwd`,
  several agents can each work a copy of a project until it is done.

## [7.19.0] - 2026-11-04

### Added

- **A fan-out agent can have its own `cwd`** (fan-out nodes and `fanout_start`), absolute or relative to the
  fan-out's. Agents that each write code no longer edit the same files, and each result records the `cwd` it
  ran in.

### Fixed

- **An unknown model is warned about once, not on every priced update.** A model served through
  `CLAWO_CLAUDE_GATEWAY` is priced from `pricingOverrides` only, not at Sonnet's rate or from the CLI's own
  figure; without an override its cost is recorded as 0.

## [7.18.0] - 2026-11-04

### Added

- **`CLAWO_CLAUDE_GATEWAY=1`: a `claude` session on your own Anthropic-compatible gateway.** With it set, any
  model name goes to the CLI as given (`--model gw-model-1`), to the gateway in `ANTHROPIC_BASE_URL` or a
  session's `baseUrl`. Without it, a non-Claude model on the claude engine is routed through the built-in
  proxy or renamed behind a `/real/<model>` URL, which only that proxy understands. It applies to every
  `claude` session the process starts, workflow nodes included.

## [7.17.2] - 2026-11-04

### Fixed

- **A Claude goal's repair can finish: the condition is the caller's objective alone.** The failing checks
  were appended to the `/goal` text with a note that they were not part of the condition, but Claude Code's
  judge reads everything after `/goal` as the condition, asked to see those checks pass, and blocked the stop
  until the CLI gave up. They are now sent as an ordinary message just before `/goal`, which carries the
  objective word for word. Steers that arrive before a Claude goal is set go the same way.

## [7.17.1] - 2026-11-03

### Fixed

- **`session_send` reports a turn whose engine process exited before it finished as failed.** It used to
  answer `ok: true` with no error and the partial text as if it were the reply (#161). Now `ok` is `false`,
  `error` names the exit code, and `output` keeps what was streamed. `ok` also follows `error` for a turn
  the engine reported as failed.

## [7.17.0] - 2026-11-02

### Added

- **`autoloop_resume` tool.** An agent can resume a paused autoloop run itself, over the plugin or MCP, as
  `POST /autoloop/<id>/resume` already allowed: optional `send_timeout_ms` and `pending_dispatch_id` to move a
  timed-out dispatch on, and `*CustomEngineRef` names for runs that used custom engines. The manager's errors
  come back as they are, so a caller can correct its arguments. Not the same as `workflow_resume`. 79 tools.
- **`disallowedTools` on `agent` and `goal` nodes**, passed to the session as `--disallowed-tools`: on `claude`
  and `grok` agent nodes and `claude` goal nodes. A spec that sets it for an engine that would ignore it is
  refused at start.

### Fixed

- **A Codex goal blocked by a model at capacity is resumed, not failed.** Codex ends such a turn with
  `serverOverloaded` and marks the goal `blocked`; the node now treats that like a usage limit and sets the
  goal back to `active` on the same thread after a backoff, within `capacityRetry`. A goal blocked for any
  other reason still ends the node.
- **A failed Codex turn's error reaches `lastError`** when the app-server reports it only in `turn/completed`,
  so the node's error names the cause.

## [7.16.2] - 2026-11-01

### Fixed

- **A Claude goal sent back by a red verifier can finish.** Its repair objective keeps the caller's objective
  as the condition the goal is judged on and adds the failing checks after it as context. It used to call the
  runtime's checks the definition of done; Claude's judge reads only the conversation, never saw them pass,
  and the goal ended `blocked` after the CLI overrode the Stop hook.
- **A goal on a fresh thread after a red verdict is told what failed**: a revisit whose thread was never set,
  and another goal node that takes over after a red verdict, on its own first visit.
- **A Claude goal's `tokensUsed` and `tokenBudget` leave out cache reads**, which every turn re-reads; input,
  output and cache writes are counted.
- **An agent node with a pinned `sessionName` keeps its conversation between visits and nodes.** Stopping the
  session after each turn used to forget the conversation, so every visit started over.
- **A secret reference whose variable does not hold valid JSON is reported by the variable's name.**

## [7.16.1] - 2026-10-31

### Added

- **Antigravity sessions take `settings`.** It is passed as `agy --settings` (agy 1.4.12): settings.json
  keys as inline JSON or a file path, for that run only. agy refuses a key it does not know.
- **GPT-6.1 Terra** is registered for Codex (listed by Codex 0.165.0), at $1 / $5 per million input /
  output tokens and $0.05 cached.

### Fixed

- **Concurrent councils with the same member name no longer share one internal
  session.** Member session names keep the complete council run id
  (`{runId}-{member}-r{round}`) instead of an 8-character prefix that collapsed every
  manager-minted id to `council-`. Engines, working directories, outputs and cleanup
  stay per run; `sessionKey` remains an opaque handle and `parentRunId` is unchanged.

### Changed

- Tested with Claude Code 2.1.316, Codex 0.166.0, Antigravity 1.4.12 and OpenCode 1.19.5 (Grok Build
  1.0.70 unchanged): one live turn on each through its wrapper, and the model registry matches the
  OpenAI, Anthropic and xAI published prices.

## [7.16.0] - 2026-10-28

### Added

- **A `goal` can run on Claude Code.** `clawo goal --engine claude`, `engine: 'claude'` on a
  `goal` node, and `engine` on `workflow_start`'s `goal` template run the goal with
  Claude Code's `/goal` instead of a Codex thread. The node is the same — checkpointed
  session id, reattach after a restart (`--resume`), bounded resume of a usage-limited or
  stalled goal, repair on the same session, live steers, verdict from the contract — and
  `ClaudeGoalSession` reads the goal's state from the CLI's stream-json behaviour: a goal
  is `complete` only when a turn that started with it set ended cleanly and it is gone, a
  goal dropped by a failed turn is set again on resume, and a failed login or a turn the
  CLI had to end over the Stop hook is `blocked`. Codex stays the default.
- **`fanout_start` agents declare `permissionMode` and `sandboxMode`.** Same enums as
  `session_start`. `permissionMode` uses each engine's own permission handling as in
  `session_start`; workers that must not write should set `sandboxMode` to `read-only`.
  Per-engine sandbox behavior matches `session_start`. Synthesis is unchanged and is
  not constrained by these worker fields.

### Fixed

- **Incomplete Coder turns without `iter_complete` hand off explicitly to Planner.** The
  acknowledgement states the turn finished incomplete, that review/iteration did not
  advance, and the choices to `send_directive` for the same iteration / ask the user /
  stop; includes a labelled sanitized truncated reply tail and a write-time persisted
  `iter/<n>/coder_reply_<dispatch_id>.txt` path or generic not-persisted wording.
  Structured `request_clarification` keeps the short clarification ack.

## [7.15.0] - 2026-10-26

### Added

- **An ACP agent on fan-out, council, workflow agent nodes and handoff.** `acpAgent`, a bundled
  preset id, on each fan-out and council agent, on a workflow `agent` node, on `solve`'s
  implementer and scouts, on `session_handoff`, and as `synthesisAcpAgent` for a fan-out's
  synthesis pass. On the CLI an agent is written `acp:<preset>`, as in
  `clawo fanout "…" -e claude,acp:kimi-code,acp:dsh`. These surfaces already accepted engine
  `acp` but had nowhere to name the agent, so its session could only fail at start. They take a
  preset id only, because a run's spec is written to disk; inline ACP configs stay on
  `session_start`.
- **`workflow_status` returns `outcomeReason` and `verdict`**, so a pass downgraded to
  `unverified` says why.
- **Workflow `agent` nodes take `appendSystemPrompt`.**
- **The SDK exports `PersistentAcpSession` and `PersistentCodexAppServerSession`.**
- **`session_send` returns the turn's `usage`** (`{ tokensIn, tokensOut, costUsd }`, this turn
  alone), and each fan-out agent result carries its `costUsd`.
- **The `council` workflow template takes `maxRounds`.**
- `CITATION.cff` and a Citation section in the README, with the research built on this runtime.

### Changed

- **A declared acceptance contract has to run and has to contain checks.** A run whose spec
  declares a run-level contract ends `failed` (outcome `unverified`) when a router steers it past
  its `contract: "run"` verifier, instead of `completed`. A workflow's own `contract` and a
  verifier's inline `contract` are normalised like the `contract` start option, so a bare check
  (`{ "type": "command", "cmd": … }`) works there too, and a contract with no recognised check is
  refused at start rather than passing through unchecked.
- **An ACP session refuses `sandboxMode: 'read-only'`.** The agent's tools run inside the agent
  process, and this client sees only the permission requests the agent chooses to send, so
  nothing here can stop a write. The session used to start and run writable under the read-only
  label; it now fails at start with the reason, as a custom engine without a read-only flag does.
  `permissionMode: 'plan'` still rejects every permission request an agent sends.
- **The plugin `defaultModel` applies only to an engine that runs that model** (any model on
  `claude`, which proxies non-Claude ones). A codex, codex-app, agy, grok, opencode or custom
  session started without a model used to receive it — usually a Claude model id — and now runs
  the engine's own default.
- **Inbox deliveries run through the normal send path.** `session_send_to`,
  `session_deliver_inbox` and `team_send` turns are held to the recipient's spend cap, get their
  own run-ledger row and are kept in the conversation a handoff carries; a session busy with a
  delivered turn queues the next message.
- **Stopping a session clears its inbox**, so a new session under the same name no longer
  receives messages meant for the old one; a stop that keeps the session resumable leaves them.
- **ultrareview refuses engine `acp`** before starting any reviewer: its reviewers run read-only.
- **Autoloop refuses engine `acp`** for every role, at start and in `spawn_subagents`: a role is
  configured by engine name alone and cannot name the agent. Over HTTP the refusal is a 400.
- **Council workflow nodes default to 15 rounds**, like `council_start`; they ran 8.
- **`council_abort` says when nothing was aborted**: for a council not running in this process it
  returns `ok: false` with the run's state, instead of reporting success.
- **Verifier fixer sessions are named per visit and attempt**
  (`<runId>-<node>-v<visit>a<attempt>-fix-<round>`).
- **The ACP agent's permission option accepts `plan`, `acceptEdits` and `bypassPermissions`**
  only; any other value is refused with `invalid params`.

### Fixed

- **`customEngine` accepts a preset id in the tool schemas** of `session_start`,
  `session_handoff` and council agents, so a host that validates arguments accepts
  `customEngine: "zcode"`; `session_start` declares `tools`, `addDir`, `pluginUrl` and `launcher`,
  which it already honoured.
- **The plugin manifest declares the multi-model proxy on by default**, as the plugin applies
  it, so a `proxy` block without `enabled` no longer turns the routes off; the unread
  `proxy.bigModel` / `proxy.smallModel` fields are gone (configs that still carry them load
  unchanged). The manifest accepts `defaultEffort: "ultra"`.
- **`session_list` and `autoloop_list` report persisted sessions and recorded autoloop runs** on a
  process that has not run another tool yet.
- **`clawo-mcp` advertises annotations for every tool.**
- **`codex-app` passes reasoning effort**: the thread is opened or resumed with
  `model_reasoning_effort`, so the goal loop's own turns use it, and each `turn/start` carries the
  per-send or session effort. `clawo goal --effort`, the goal node's `effort` and `setEffort` were
  ignored.
- **Custom engines deliver `appendSystemPrompt`** in one-shot mode (through
  `args.appendSystemPrompt` when mapped, else at the top of each message), and a persistent custom
  engine without that flag puts it at the top of its first message; a council seat's charter was
  dropped.
- **A custom engine's `pricing` prices a model the registry does not know**, or a session with no
  model; such sessions were billed at the Sonnet rate.
- **A timed-out Grok turn, and a one-shot custom engine turn that times out or is stopped, end the
  engine's whole process tree** instead of only the direct child.
- **On Windows a `.cmd` / `.bat` launcher is held to the `cmd.exe` argv rule**: an argument with a
  newline or an unbalanced double quote is refused before spawning.
- **Ultraplan gives its session the plan-only system prompt again.**
- **Autoloop records the Coder's `coder_log` and the Reviewer's `reviewer_log` calls** as JSONL
  rows; nothing wrote them.
- **`fanout_status` returns `synthesisError`**, so a failed synthesis no longer looks like one
  never requested.
- **A run's cost includes what its fan-out and council agents spent.** The `fanout` and
  `council` nodes reported no cost, so `clawo solve` printed only the implementer's spend and a
  fan-out run read $0; the run ledger's per-turn rows were right.
- **Starting a council no longer overwrites the project repository's git identity.** A local
  identity is set only when none is configured at any level.
- **`council_accept` and `council_reject` are recorded on the run**, so `council_status` reports
  `accepted` / `rejected`, including after a restart.
- **A council agent's emoji reaches its charter and transcript** when started through
  `council_start` or a council workflow node.
- **Council's refusal to run inside the orchestrator's own directory covers the installed package
  root**, not only its `dist/` folder.
- **A `subflow` node adopts the child's tree digest with its verdict**, so a later node in a git
  repository no longer downgrades the parent with "not a git repository"; a child that ends
  `unverified` no longer makes its parent `refuted`.
- **A resumed `goal` node whose goal had already ended finishes with that result** instead of
  setting the objective again.
- **`verify_run` refuses a `label` that is the id of an existing workflow run** instead of writing
  evidence into that run's directory.
- **ACP council mode reports each agent as a tool call and each round as a plan** again; a council
  that cannot start ends the prompt with an error naming the reason; cancelling a council prompt
  ends it with stop reason `cancelled`.
- **An ACP session the server dropped for idling restarts on the next prompt or
  `session/resume`** and continues its conversation.
- **`clawo-acp` honours `OPENCLAW_LOG_LEVEL`.**
- **ACP council accept/reject text describes what the commands do**: accept keeps what the
  agents merged and cleans up; reject records the feedback in `plan.md` and keeps the worktrees.
- **`/v1/chat/completions`**: a streamed request with `tools` on an engine that does not stream
  deltas returns `tool_calls` chunks instead of the raw text; `usage` counts the request's own
  tokens instead of the session's running total; a status-webhook URL the bridge cannot POST to
  (`https://`, malformed) no longer fails the completion, and an unanswered webhook is dropped
  after 2 s.
- **An ACP session receives `systemPrompt` and `appendSystemPrompt`** at the top of the first
  message of a new session. ACP has no system-prompt channel, and both were dropped — including
  the charter a council seat receives this way. A resumed session already holds them.
- **Orphan cleanup recognises any engine's process.** The command line of each session's process
  is recorded with its pid, and after an unclean exit a process still running that command line
  is stopped. An ACP agent (`kimi acp`, `dsh`) or a custom engine runs a binary that is on no
  fixed list, so it used to be left running.
- **Codex, codex-app and ACP stderr is redacted** before it reaches the session log, as every
  other engine's already was.
- **Each ultraapp build and each cosmetic patch gets its own version.** A patch is made on a
  copy and can be promoted (it is deployed first); a rebuild no longer overwrites the deployed
  version; the live version is the one deployed or promoted last, and `delete` removes every
  deployed version.
- **Promoting an ultraapp version uses the configured runtime**, so it works on the default host
  runtime.
- **Ultraapp runs created before a restart are picked up from disk** instead of reported as
  unknown.
- **Ultraapp uploads up to the 100 MiB limit are accepted** over HTTP and from the dashboard.
- **Ultraapp, its narrator and the dashboard council preset use the `opus` / `haiku` aliases**
  instead of pinned older model ids.
- The documented `scripts/test-ultraapp-integration.ts --trace=…` replay command runs again.
- **`clawo serve` exits 1 when its port is already in use**, instead of running without serving.
- **`clawo session-send --stream` says in `--help` that it has no effect**, and no longer sends an
  unused field: `/session/send` answers when the turn ends.
- **The workflow event stream opens with the run's snapshot however old the run is**, not only
  for the newest 1000 runs.
- **`POST /autoloop/new` answers 409** instead of 500 when the workspace has uncommitted changes or
  the run ledger cannot be isolated from Git.
- **The CLI exits 1 on every usage error.** `clawo workflow` without a run id, `steer` without
  text and an unknown action exited 0; an unreadable `--message-file`, `--objective-file` or
  contract printed a stack trace instead of `Failed: …`. `clawo session-start --help` no longer
  offers the legacy `gemini` and `cursor` engines.

### Docs

- **The reference docs were checked against the code**, file by file: tool parameters and
  defaults, CLI options, engine flags, workflow node fields, ledger fields, endpoints and limits.
  `observability.md` states that the turns a Codex `/goal` runs on its own write no ledger row and
  are not stopped by `maxBudgetUsd` while the goal runs.
- The README opens with an animated teaser.

## [7.14.0] - 2026-10-25

### Added

- **`acp` engine: any Agent Client Protocol agent as a session.** `engine: "acp"` with
  `acpAgent` (a preset id, or an inline `{ name, command, args, env }` from a local caller)
  starts the agent on stdio and runs each send as one `session/prompt` on one ACP session.
  Permission requests are answered from `permissionMode`; the agent's session id is the
  resume id (`session/resume` or `session/load`); a stop reason other than `end_turn` fails
  the turn. Bundled presets `kimi-code` (`kimi acp`, Kimi Code 2.3.1) and `dsh`
  (`dsh --profile acp`, dsh 0.2.1-rc.2). Over HTTP, including the CLI, only a preset id is
  accepted. `clawo session-start -e acp --acp-agent <id>`.
- **`clawo session-send --json` / `--message-file` and `clawo session-status --json`,** so a
  script can drive a session: the whole result or status as one JSON line, and a message read
  from a file.

### Fixed

- **CLI commands that fail exit with status 1.** A command whose request failed, including
  one that could not reach the server, printed `Failed: …` and still exited 0.

### Changed

- Tested with Claude Code 2.1.310, Antigravity 1.4.6, Grok Build 1.0.70 and OpenCode 1.19.4.

## [7.13.0] - 2026-10-24

### Added

- **`goal` workflow node, `goal` template and `clawo goal`.** A Codex `/goal` on one
  `codex-app` thread, run unattended until the goal finishes, then judged by the run's
  contract. The thread id is checkpointed: a resumed run, or an app-server that exits
  mid-goal, reattaches the same thread, and a resume that lands on another thread fails
  instead of starting over. A usage-limited, paused or stalled goal is set back to active
  after a backoff, at most `capacityRetry.max` times. A red verdict sends a new objective,
  led by the failing checks, to the same thread. `workflow_steer` text goes into the
  running turn. Progress (status, tokens, time, resumes, spend) is in the node's checkpoint
  and in `clawo workflow show`. An objective over Codex's 4,000-character limit fails
  before a session opens.
- **`launcher` on a session:** an argv prefix the engine runs under, for every engine, so a
  caller can put the agent inside its own sandbox.

### Changed

- **`codex_goal_*` use the app-server's goal RPCs** (`thread/goal/set` / `get` / `clear`)
  instead of sending `/goal …` as chat text. They return `{ ok, goal }` and no longer take
  `timeout`; `codex_goal_set` takes `tokenBudget`. Goal status covers all six states
  (`active`, `paused`, `blocked`, `usageLimited`, `budgetLimited`, `complete`).
- Tested with Codex 0.164.0.

### Fixed

- **A `codex-app` session resumes its own thread.** The id stored for a model switch or a
  restart was the session's label, so `thread/resume` failed and a new thread was opened.
- **A `codex-app` thread never waits on an approval prompt.** Threads open with
  `approvalPolicy: "never"`, and a server request the session cannot answer gets an error
  reply instead of blocking its turn.
- **An app-server `error` notification no longer stops the server.** It was emitted as an
  unhandled `'error'` event; it is now recorded on the session (`lastError`, with the
  server's error code) and logged.

- **A live ordinary or activity-lease autoloop pause resumes in place.**
  `autoloopResume` with no timeout increase continues a paused live run whose
  `pending_dispatch` is null: status returns to `planning` or `running`, the
  activity lease re-arms, and the original hard deadline stays put. The call
  returns once that transition is done; Planner chat accepted during the pause
  is then delivered once, in order. A pending send-timeout pause is still a
  no-op until an explicit timeout increase. The dashboard Resume button is
  shown for every live paused run, and sends timeout fields only when a
  dispatch is pending. A background runner task failure after that return is
  logged once through the SessionManager logger instead of becoming an
  unhandled rejection. Thanks to @ajmtrz (#149).
- **Accepted autoloop chat survives stop and owner loss.** Chat is accepted
  only once it is in the run checkpoint, and pending chat is delivered once, in
  order, after a resume. A message that was mid-delivery when the run stopped
  is not resent; `unconfirmed_chat` in the status and one chat-history notice
  report it. Thanks to @ajmtrz (#153).

## [7.12.1] - 2026-10-22

### Fixed

- **Grok Build sessions report the model grok ran.** grok 1.0.67 made `grok-4.7` its default
  and only model. It is registered (same prices and 500K window as `grok-4.6`), the `grok` alias
  points to it, and a session started without a `model` is labelled with the model grok reports
  under `modelUsage` instead of a fixed default. Cost still comes from grok's `total_cost_usd`.
- **Autoloop resume restores progress from a closed ledger.** A non-fresh
  `_bootAutoloop` reads the run ledger once before any Planner session or
  checkpoint publish and restores typed `iter` / `metric_history` from the
  contiguous valid closed prefix `iter/0..K` (directive plus parsed verdict with
  matching `iter` and a supported Reviewer decision). Finite metrics stay in
  order and are capped at `MAX_METRIC_HISTORY` (20). Checkpoint `iter` is never
  progress authority. Fresh starts skip the read. Legacy lone-verdict / empty
  ledgers, and any ledger with no valid closed prefix (including missing or
  open/malformed `iter/0` plus a later numeric directory), pending_dispatch
  pause, and committed-open Reviewer-only recovery (`#134`/`#138`) keep their
  prior behaviour. A gap or malformed closed tail after a valid
  prefix refuses with a fixed generic error before any new session or effect
  (ledger text is not echoed). Terminal plain `workflowResume` still does not
  restart a stopped autoloop.

### Changed

- Tested with Claude Code 2.1.307, Codex 0.163.0, agy 1.4.4, grok 1.0.67 and OpenCode 1.19.3.

## [7.12.0] - 2026-10-17

### Fixed

- **Each Autoloop run ledger ignores itself.** A fresh run writes `tasks/<runId>/.gitignore`
  containing `*` before anything else, and starts only once `git check-ignore` confirms the
  ledger is ignored — so the ledger no longer dirties the repository or lands in the iteration
  commits that `git add -A` makes. Nothing is written to `.git/info/exclude`, the root `.gitignore`
  or `core.excludesFile`. A ledger that is already tracked, an ignore file with other contents, or a
  `tasks` path that is a symlink refuses the start.
- **A workflow `autoloop` node gets the same start checks as `autoloop_start`:** a dirty worktree
  is refused and the ledger is isolated on its first run. Resuming a run skips both, as before.

### Changed

- Tested with Claude Code 2.1.302, Codex 0.163.0, agy 1.4.0, grok 1.0.62 and OpenCode 1.19.3.

## [7.11.0] - 2026-10-11

### Changed

- **OpenCode 2 is refused at session start**, with the reason. `opencode upgrade --major` installs a
  beta whose `run --format json` reports no tokens or cost and has no `--variant` flag, and on which
  the read-only agent could not be verified; a session would have dropped all three without saying
  so. OpenCode 1.x runs as before, and so does a session whose `opencode --version` cannot be read.
- Tested with Claude Code 2.1.296, Codex 0.162.1 and OpenCode 1.19.0.

### Added

- **`autoloop_start` refuses a dirty Git worktree.** Tracked (staged or
  unstaged) or untracked changes make the start throw before the run directory
  or Planner session exist. Untracked files are enumerated even when the repo
  sets `status.showUntrackedFiles=no`. An oversized porcelain listing that
  exceeds the process buffer is still treated as dirty, not as a clean or
  non-repository tree. Submodule dirt is enumerated even when repository
  configuration would hide it, and unexpected `git status` failures refuse
  the start. Ignored paths still do not refuse. A second start is
  allowed when the only dirt is untracked (`??`) or index-clean worktree
  modifications (` M`) under `tasks/<id>/` while `tasks/<id>/goal.json` is a
  regular file — covering a committed ledger that later appends
  `decisions.jsonl` / `chat.jsonl`; any other status still refuses.
  Nested workspaces normalize repo-root porcelain paths with a verified
  `rev-parse --show-prefix`; valid path components beginning with `..` remain
  accepted, while dirt outside the workspace still refuses.
  A non-repository workspace still starts; resume and recovery are unchanged.

## [7.10.0] - 2026-10-09

### Added

- **Claude Haiku 5.5** is in the model registry, and the `haiku` alias now resolves to it, as
  `--model haiku` does in Claude Code 2.1.295. It is priced at the tier for prompts up to 100K tokens
  ($0.10 / $0.50 per Mtok); Claude sessions are billed at the cost Claude Code reports.
- **Grok sessions support `sandboxMode: 'read-only'`.** They run inside grok's `--sandbox read-only`
  profile, which the OS enforces for the whole process tree (Seatbelt on macOS, Landlock on Linux), so
  a delegated subagent is held to it too. grok runs on unsandboxed when a profile cannot be applied;
  a read-only session kills the process on that warning instead. A project under the temp directory,
  which the profile leaves writable, and platforms without either sandbox are refused. `ultrareview`
  accepts `grok` among its reviewer engines, since reviewers run read-only.

### Fixed

- **Claude Sonnet 5.5's cached input price is $0.10 per Mtok**, not $0.20: a cache hit on Sonnet 5.5
  is 0.05× the input price.
- **Resume of a committed Coder iteration with no Reviewer verdict starts and
  sends only the Reviewer.** It persists `verdict.json` and does not create or
  resume a Coder session. A historical persisted Coder registry row is left
  byte-identical. An in-flight send is still not retried. Ordinary
  `spawn_subagents` still starts Coder and Reviewer; a resume with no open
  iteration still starts only the Planner.

### Changed

- Tested with Claude Code 2.1.295, Codex 0.162.0, agy 1.3.2 and grok 1.0.50.

## [7.9.0] - 2026-10-07

### Added

- **`clawo solve` and `clawo fanout`.** The built-in `solve` and `fanout` workflows can now be
  started from a terminal, not only through MCP or the SDK. `clawo solve "<task>" --engine codex
--check "npm test"` runs triage → implement → verify → repair until the checks pass;
  `clawo fanout "<task>" --engines claude,codex,grok --synthesize` asks several engines at once.
  `--check` adds a command check the runtime runs itself, `--contract` takes a contract file, and
  `--wait` follows the run node by node and exits non-zero unless it completes.
- **`workflow_start` takes `implementer`** for the `solve` template, so the engine that writes the
  change can differ from the scouts. It was reachable from the SDK only.
- **`clawo verify` prints why a check failed** — the assertion or error lines from its output, or
  its last lines — instead of the exit code alone.

### Fixed

- **A repair pass now tells the agent what failed.** When a router sends a workflow back to an agent
  node after a red verifier — the `solve` repair loop — the agent gets the failing checks and the
  lines of their output that say why, framed as data, ahead of its task. It used to get the same
  prompt again; its own tests passed, so it tended to repeat the first attempt.
- **`--wait` prints every transition, in order.** It follows the run's event stream instead of
  polling, so a failed check and the repair it triggers no longer collapse into one line.
- **OpenCode sessions ran in the server's directory instead of their own.** opencode resolves its
  project from `PWD`, which a spawned engine inherited from the server even though its `cwd` was the
  session's. Every engine process, and every contract check, now gets a `PWD` that matches its `cwd`.
- **A second server started with `OPENCLAW_SERVER_TOKEN` no longer overwrites the token file** another
  server wrote, which locked every file-reading client out of the first one.
- **OpenCode turns are billed at what opencode reported.** Its JSON output names no model, so each
  turn was priced as Sonnet from the registry; a free default model showed up in the ledger at
  Sonnet rates. The `cost` opencode reports per step is now the bill, with the registry estimate
  kept for output that carries none.
- **A Grok turn the vendor refuses now says why.** grok answers a free-tier usage limit or an auth
  failure with `{"type":"error","message":...}` instead of a result; the wrapper read only an `error`
  field, so the turn came back empty and callers saw "engine did not report the turn as succeeded".

### Changed

- The README leads with what the runtime checks, and `examples/promo-video/` holds the source of the
  launch film: the one-bug repository, the contract, the 15 recorded runs it shows, and the
  composition and score that render it.

## [7.8.0] - 2026-10-07

### Added

- **Images Codex generates are returned with the turn.** Asked for an image, Codex generates it with
  its built-in tool and saves the file under `$CODEX_HOME/generated_images/<thread_id>/`, mentioning
  it only in its reply text. The send result now carries `images: [{ path, revisedPrompt? }]` for the
  files the turn produced — `codex` lists what the turn added to that directory, since
  `codex exec --json` reports no event for it; `codex-app` reads the `imageGeneration` item. The ACP
  agent names each image and sends it as an `image` content block.

### Fixed

- **Live Autoloop runner state transitions are checkpointed**, so a
  non-owning `autoloop_status` shows both a recoverable send-timeout pause
  and an operator pause instead of the stale initial planning snapshot.
  (#132, thanks @ajmtrz)
- **Resuming after a committed Coder iteration with no Reviewer verdict**
  delivers that iteration to Reviewer once from the durable ledger and
  `HEAD`, then persists `verdict.json`. An in-flight send is still not
  retried. A resume with no open iteration still starts only the Planner.
  (#134, thanks @ajmtrz)

### Changed

- Tested with Claude Code 2.1.292, agy 1.3.1 and OpenCode 1.18.35.

## [7.7.0] - 2026-10-07

### Added

- **`autoCompactPercent` on `session_start`.** A long-lived session can compact itself: before each
  send, the conversation is compacted if context use has reached the given percentage (1–99, off by
  default). Every call in a turn re-reads the whole context, so cost grows with context size. The
  setting survives a server restart, and a failed compaction never costs the send.
- **ACP sessions can be resumed and listed.** The ACP agent now advertises
  `sessionCapabilities.resume` and `.list`: `session/list` returns the sessions it created, newest
  first, and `session/resume` reattaches one after the editor or the agent process restarts, on its
  engine and model, continuing the conversation. `session/load` remains unadvertised, since it
  requires replaying the conversation to the client. Changing permission, or the model within the
  same engine, and cancelling a turn now keep the conversation instead of starting a new one.
- **`chrome` on `session_start` (Claude engine).** Passes `--chrome`, so the session can use the
  user's Chrome through the Claude in Chrome extension, with that browser's sign-ins. Off by
  default; it needs Chrome running with the extension and a claude.ai login. The setting survives a
  server restart.
- **The run ledger marks a refusal fallback.** When Opus 5.5 or Sonnet 5.5 refuses and Claude Code
  re-runs the turn on another model (`system/model_refusal_fallback`), that turn's row records
  `refusalFallback: { from, to, category }`.
- **Using `clawo-mcp` from the Codex CLI** is documented in `skills/references/mcp.md`
  (`codex mcp add clawo -- clawo-mcp`).

### Fixed

- **Processes sharing the persisted-session file no longer erase each other's sessions.** The
  server, the OpenClaw plugin and every `clawo-mcp` or `clawo acp` process share one file, and each
  wrote its whole in-memory list back, so the last one to save dropped sessions the others had
  added since it started — including the resume record of a long-lived session. Saves now merge
  only the sessions a process changed, under a file lock. `CLAWO_SESSIONS_DIR` relocates the file.
- **The run ledger records the model a Claude alias ran.** A session started with an alias such as
  `opus[1m]` was recorded under the alias; it now records the model id the CLI reports at start
  (`claude-opus-5-5[1m]`). A model named explicitly is still recorded as given.

### Changed

- Tested with Claude Code 2.1.291, Codex 0.160.1 and agy 1.3.0.

## [7.6.2] - 2026-10-05

### Fixed

- **Autoloop agent reset no longer reports success while reusing a session that failed to stop.**
  A live or unprovable old session now makes reset fail without clearing the role's started state
  or attempting a replacement; a session confirmed absent can still be recreated. When the reset
  is part of a failed send's automatic recovery, the failure is recorded as a `phase_error`, so
  the existing circuit breaker handles it; `autoloop_reset_agent` returns the error to its caller.
  (#127, thanks @ajmtrz)
- **Codex and OpenCode run on Windows.** npm installs both as `.cmd` shims, which
  `child_process.spawn` cannot launch without a shell, so every turn failed with `spawn <bin> ENOENT`.
  Engines now launch through `src/engine-spawn.ts` (cross-spawn), which resolves `PATH`/`PATHEXT`
  and escapes arguments for `cmd.exe` only when the target needs it; direct executables and
  non-Windows platforms are unchanged. Codex and OpenCode now receive the prompt on stdin, since
  `cmd.exe` cuts an argument at its first newline; any other argument `cmd.exe` cannot carry
  unchanged is refused before spawning. A timed-out turn ends the engine's whole process tree on
  Windows, not only `cmd.exe`. (#121, thanks @tearz1986)

### Changed

- Tested with Claude Code 2.1.289, Codex 0.160.0, agy 1.2.17 and grok 1.0.46.

## [7.6.1] - 2026-10-01

### Fixed

- **A Codex session with no model is priced as the model Codex ran.** Without `model`, Codex runs
  its own default — the `model` in `~/.codex/config.toml` if one is set — but the cost was
  computed at `gpt-5.5` rates regardless, so a session on `gpt-6-astra` was reported at half its
  input price and `maxBudgetUsd` let it spend past the cap. Both Codex engines now price the model
  Codex reports: `codex` from the thread's rollout, `codex-app` from the `thread/start` response.
- **An empty Coder reply no longer masquerades as a clarification request.** A successful
  transport with no response now surfaces as `phase_error`, allowing the existing circuit breaker
  to stop repeated logically empty turns. (#125, thanks @ajmtrz)

### Added

- `gpt-6.1-sol` (Codex 0.159.3) registered at its published rates: $2/$10 per Mtok, with cache
  reads at $0.10 (5% of input), and a 1.05M-token context window.

### Changed

- Tested with Claude Code 2.1.286, Codex 0.159.3, agy 1.2.14 and OpenCode 1.18.34.

## [7.6.0] - 2026-09-29

### Added

- **Unified optional reasoning-effort bindings for orchestrated agents.** Fan-out agents and
  built-in workflow agents/reviewers now accept per-agent `effort`, matching Council's existing
  support. Autoloop accepts fixed `planner_effort`, `coder_effort`, and `reviewer_effort`; these
  survive durable resume and role reset, and Planner engine/model overrides cannot replace them.
  Omitting effort preserves existing defaults and older stored runs remain compatible.

### Fixed

- **Fan-out personas no longer replace the shared task.** Agents can now receive optional
  `persona` role instructions composed before the common task, while a non-empty per-agent
  `prompt` retains its documented full-override behavior. Both fields remain distinct in the
  durable workflow spec, so resumed fan-outs reproduce the same message.

### Changed

- **The `sonnet` alias resolves to Claude Sonnet 5.5.** Claude Code 2.1.284 made `claude-sonnet-5-5`
  the model `--model sonnet` runs, so the alias moved with it and the model is registered at its
  published rates ($2/$10 per Mtok, $0.20 cache reads, 1M-token context). These match Sonnet 5, so
  no cost figure changes; sessions started with `sonnet` now report the model they really run.
  `claude-sonnet-5` stays selectable by id.
- Tested with Claude Code 2.1.284, Codex 0.159.0, agy 1.2.13, grok 1.0.44 and OpenCode 1.18.33.

## [7.5.6] - 2026-09-26

### Fixed

- **An agy turn that started a background task no longer fails as a timeout.** Since agy 1.2.9 a
  headless run whose agent started a background task — a dev server, a watcher — stays open until
  its `--print-timeout` deadline, and prints the reply only when it exits. The wrapper set that
  deadline 5s after its own timer, so it killed the run first and reported a finished turn as a
  timeout. agy's deadline is now set just inside the send timeout, so agy ends the background task
  and delivers the reply. A run that reaches the deadline while the agent is still working is
  reported as a timeout: agy marks it `SUCCESS` with a partial reply and says otherwise only on
  stderr.
- **An effort-qualified agy model is priced as its base model.** A session on
  `gemini-3.1-pro-high` was not found in the model registry and fell back to the Gemini Flash rates;
  it is now priced as `gemini-3.1-pro`.

### Changed

- Tested with Claude Code 2.1.283, Codex 0.157.1 and agy 1.2.11.

## [7.5.5] - 2026-09-24

### Fixed

- **A resumed workflow continues at the node it was on.** Resume picked the first `pending` node in
  declaration order, and a node on a branch the run never took stays `pending` for good — so a run
  that died inside one node could come back at a contingency `human_gate` declared above it, park
  there, and re-run earlier nodes once approved. The resume point now comes from the run record: the
  node that was running or waiting at a gate; the successor of a node that finished just before the
  process died (a router is evaluated again, since its choice is not recorded); and the first node
  for a run that has not started, or one restarted with `restart`. Reported by @dhroco in #117.
- **Approving a gate works after a restart.** A run parked at a `human_gate` is on disk but not live
  once the server restarts, and `workflow_approve` returned `{ answered: false }` without doing
  anything until the run was resumed by hand. The answer is now attached to the gate the run was
  parked at and the run is resumed; it takes the answer when it reaches that gate. (#117)
- **Steers survive a restart.** The steer queue lived in memory, so a steer that had arrived but not
  been taken was lost on a restart, although the run's log recorded it. A node now records how many
  steers it held when it finishes, and on resume every steer no finished node consumed is queued
  again — including one held by a node that died, which goes to that node's retry. (#117)

## [7.5.4] - 2026-09-24

### Fixed

- **Ultrareview reviewers are read-only on every engine.** They were started with `permissionMode:
'plan'`, which constrains Claude only, so a reviewer assigned to another engine through `engines`
  ran under that engine's default sandbox — for Codex, one that can write — in the project directory
  it was reviewing. Reviewers now also get `sandboxMode: 'read-only'`, which reaches the session
  through the fan-out, and `ultrareview_start` refuses `grok`, which declines a read-only session
  rather than approximating one.
- **A grok session on the OpenAI-compatible endpoint is replayed like the other resuming engines.**
  A grok session whose first turn failed before grok returned a session id counted as live, so the
  next turn went out without the conversation before it. It now waits for the id, as codex, agy
  and opencode already did.
- **Browsers can send `X-Session-Id` and `X-Session-Reset` cross-origin.** The CORS preflight now
  allows both headers, which the OpenAI-compatible endpoint uses to key and reset a conversation.
- **`session_start` declares `restricted` and `ignoreUserConfig`**, so a host that builds calls from
  the tool schema can pass them.
- **The ACP model selector labels Grok Build and no longer offers the legacy Cursor engine.**
- **Tool and CLI descriptions match the code:** they list the current engines, `council_start`
  gives `maxTurnsPerAgent`'s real default (50), and `ultrareview_start` says 1–20 reviewers.
- **The reference docs match the code.** Among the corrections: the embedded server has
  authentication on by default; the ultraapp tools take `runId`; `clawo session-start` lists only
  flags it has; the rate limit is 300 requests per minute; ultrareview is a fan-out of read-only
  reviewers rather than a council; `maxTurnsPerAgent` for a council defaults to 50; the autoloop
  quick start targets `clawo serve`; and an autoloop acceptance contract is library-level only.

### Changed

- **Autoloop's email fallback runs the script named by `AUTOLOOP_EMAIL_SCRIPT`**, as
  `bash "$AUTOLOOP_EMAIL_SCRIPT" -s "<subject>"` with the body on stdin. Unset, the email tier is
  skipped like the WeChat and WhatsApp tiers; set to a missing file, it logs a warning.

## [7.5.3] - 2026-09-23

### Changed

- **Registered Claude Opus 5.5, GPT-6 Sol and GPT-6 Luna, and moved the `opus` alias.** Claude Code
  2.1.280 made Opus 5.5 the model `--model opus` resolves to (confirmed against the binary), and
  Codex 0.156.1 added both new GPT-6 tiers. Opus 5.5 breaks the flat Opus pricing this registry had
  relied on: $4/$20 per Mtok against Opus 5's $5/$25, and its cache reads are 5% of input rather
  than the usual 10%. Every alias session — the autoloop Planner, the ultraplan default — was being
  priced at the older, higher rate, which is the number `maxBudgetUsd` gates on. All figures come
  from the vendors' published price tables, and each has a reverse assertion in the tests.

### Fixed

- **An Autoloop left idle no longer fails its next message.** Past `sessionTtlMinutes` the manager
  evicts the role sessions while the dispatcher still believed them started, so the next message
  failed with "Session not found". The Planner, Coder and Reviewer are now started again under the
  same name, which resumes the persisted conversation. From @caoxuandungecom in #110.

- **Stopping a one-shot session on Windows ends the whole process tree.** `kill` ended only the
  process it was given and left the engine CLI's own children running. Session cleanup, and an
  Antigravity turn killed by its timeout, now use `taskkill /T /F`, bounded at five seconds so a
  hung taskkill cannot stall the server, with `kill` as the fallback. (#110)

- **Autoloop runs that are not running in this process say so.** `GET /autoloop/<id>/state`
  returns `live`. An event stream for a run that has already ended closes at once instead of
  staying open with nothing left to send, and tells `EventSource` not to reconnect.
  `POST /autoloop/<id>/chat` to a stored but idle run names `POST /autoloop/<id>/resume`, while an
  unknown id stays plain "not found". The dashboard marks such a run inactive, disables its input,
  and offers Resume — for a paused run, only when it is paused on a timed-out send, the one pause
  resume acts on. (#110)

## [7.5.2] - 2026-09-22

### Fixed

- **Antigravity empty-response errors now name the denied tools.** When a turn fails with an
  empty response after a tool permission denial, the error message includes the denied tool
  names parsed from the log. A name is echoed only when it is shaped like a tool identifier; the
  generic message is kept when none is, so the error still carries no free text from agy's log.

- **`appendSystemPrompt` now reaches Codex, Antigravity and OpenCode sessions.** None of the three
  CLIs has a system-prompt flag, and the option was dropped for them without a word — on the
  `session_start` tool, and for every council seat on those engines, whose whole charter travels
  this way: identity, persona, the claim protocol, the report format, and "never push". It now leads
  the first message of a conversation, and is not repeated on later turns or on a resumed
  conversation, which already carries it. A user turn binds less firmly than a system prompt; it is
  the strongest channel these CLIs offer. `codex-app` does the same on a fresh thread. Claude Code
  (`--append-system-prompt`) and Grok (`--rules`) are unchanged.

- **Council no longer writes `.claude/CLAUDE.md` into its worktrees.** Each seat's identity and
  workspace boundary lived in a generated `<worktree>/.claude/CLAUDE.md` — a file only Claude Code
  reads, which replaced a project's own `.claude/CLAUDE.md` inside the worktree, and which an agent's
  `git add -A` could commit into the project. The workspace boundary is now part of the charter
  (`configs/council-system-prompt.md`, with a new `{{projectDir}}` placeholder), which reaches every
  engine.

## [7.5.1] - 2026-09-20

Weekly engine sweep: Claude Code 2.1.274 → 2.1.278, Codex 0.154.0 → 0.155.1, Antigravity 1.2.5 →
1.2.7; Grok Build and OpenCode were already current. Every live turn passed through the real
wrapper, the ACP and MCP handshakes are clean, and the model registry matched both vendors'
published prices (26 models, no drift). No engine's flag surface changed.

### Fixed

- **A resumed Claude session no longer charges its whole history to the next turn.** Claude Code
  2.1.277 made a headless process started with `--resume` restore the totals the resumed session
  saved at exit, where it used to begin at zero. The wrapper reads `total_cost_usd` as a running
  total and advances spend by the difference, so with no earlier figure to subtract it billed the
  first report of a resumed process in full. Measured on 2.1.278: a turn reported $0.363044, and
  the same session resumed in a new process reported $0.386463 for a turn whose own usage was
  $0.023419 — a 16x over-report, on every model switch and every session recovered after a
  restart, against the number `maxBudgetUsd` gates on. A resumed process's first report is now
  taken as a baseline, and the turn carrying it keeps the registry estimate.

### Changed

- **Antigravity's headless timeout is now entirely ours to set.** 1.2.6 changed the default for a
  `-p` run from five minutes to unlimited. The wrapper already derives `--print-timeout` from the
  send timeout, so no behaviour changes here — but that flag is now the only bound on a stuck turn
  rather than a tightening of one agy would have applied anyway.

## [7.5.0] - 2026-09-17

Weekly engine sweep: Claude Code 2.1.271 → 2.1.274, Antigravity 1.2.2 → 1.2.5, Grok Build 1.0.30 →
1.0.34; Codex and OpenCode were already current. Every live turn passed through the real wrapper and
the model registry matched both vendors' published prices. Most of this release fixes accounting and
concurrency that the run ledger and the session cap had been getting wrong, and it adds protection for
the tests an acceptance contract runs.

### Added

- **Protected tests.** In a workflow run, a contract with a `command` check now refutes the run when
  something that decides what its tests do changed during it — a loosened assertion, a deleted test,
  a `conftest.py` added beside existing tests, or a script the checks run pointed at something that
  exits 0. The run records its tests when it starts by hashing their bytes, and the required check
  `protected-tests` compares against that record before the other checks run, so a developer's
  uncommitted test edits stay theirs and a test that restores itself is still caught. Adding tests,
  packages and unrelated scripts stays allowed, installed dependencies are not considered, and
  `"protectTests": false` opts out when changing tests is the task. Tests inside source files, test
  settings in general config files, files hidden by `.gitignore`, and source that special-cases the
  test environment are not caught.

### Fixed

- **The session cap held only for sessions started one at a time.** It was checked against the live
  sessions, and a session joins them once its process is up, so every start launched together — a
  fan-out's agents, a council round — passed the check: eight agents meant eight engine processes
  whatever `maxConcurrentSessions` said. A start in flight now holds its slot. Fan-out and Council run
  no more agents at once than there are free slots and queue the rest, so a run wider than the cap
  waits rather than failing. Because queued agents take longer in total, `fanout` and `council` nodes
  gained `agentTimeoutMs`, and `fanout_start`, `ultrareview_start` and `council_start` size the node
  timeout for the worst case instead of reusing one agent's timeout, which had also been cutting
  multi-round councils short; the built-in `fanout`, `council` and `solve` workflows get the same
  bounds. An aborted or timed-out fan-out starts none of the agents still waiting, and a timed-out
  council — including UltraApp's synthesis council, which a cancelled build now reaches — opens no
  further round.
- **Claude Code tool calls were reported twice.** Each `tool_use` block arrives on
  `content_block_start` with an empty input and again as an `assistant` event with its input, and both
  were counted and emitted: `toolCalls` doubled, and ACP clients received two `tool_call` updates per
  call, the first without arguments. A call is now reported once, with its input. The same applied to
  persistent custom engines.
- **Claude Code `toolErrors` was always 0.** Tool results arrive inside `user` messages rather than as
  top-level events; failed results are counted from there.
- **A turn the session did not send could be returned as the reply to the next send.** When a
  background workflow finishes, or a message from another Claude Code session arrives, the CLI runs a
  turn of its own, and its result resolved whichever send was waiting. Each message now carries an id
  that the CLI echoes on the result answering it, so a result resolves only its own send — including a
  message the CLI folds into a turn it started itself — and neither the reply to a message sent
  without waiting nor a late reply to a send that timed out is handed to the next one. Without ids, a
  result tagged with a non-human `origin` resolves none. Such turns do not count toward
  `turnsSucceeded`; their cost does. The `ultracode` docs now say a workflow's send returns at
  launch, and no longer claim the CLI rejects `--effort ultracode`.
- **Ledger rows.** A Claude Code session with no explicit model recorded `model: "default"`; it now
  records the model named in the CLI's `init` event, and never the placeholder. `turn` is now the
  index of the send — it was Claude Code's count of `user` events, which advances once per tool-result
  batch. `getRunLedger` with both `verified` and `limit` applied the limit first and could return
  fewer rows than asked while matching rows existed.
- **Claude Code's `[1m]` model suffix** (`claude-opus-5[1m]`, `opus[1m]`) is read as the model itself
  for pricing and as a 1M window, instead of falling back to Sonnet pricing with a warning on every
  lookup.
- **A child process that exits without reading its input no longer crashes the orchestrator**, and
  output is decoded as a stream, so a multi-byte character split across chunks is no longer
  corrupted.
- **The test suite wrote into the real home directory**: ledger rows, council transcripts, and the
  persisted-session and PID files a running orchestrator restores from. Every test file now runs
  with a private `HOME`, and test workers run with a bounded heap.
- **The weekly sweep could pass without knowing the upstream version.** Its Codex lookup scanned the
  newest 15 GitHub releases, which Codex's prereleases had filled, so the upstream column read "?" and
  the run still passed. It now reads a full page, takes Grok Build's upstream from its updater's
  check-only mode, and treats an empty lookup as a regression.

## [7.4.1] - 2026-09-15

Weekly engine sweep: Claude Code 2.1.269 → 2.1.271, OpenCode 1.18.30 → 1.18.31. Every live turn
passed through the real wrapper, the model registry matched both vendors' published prices, and no
engine's flag surface changed.

### Fixed

- **`SessionConfig.agents` accepts every field the CLI does.** The type named only `description` and
  `prompt`, while Claude Code's `--agents` schema also takes `tools`, `model`, `maxTurns`,
  `background`, `memory`, `isolation`, `effort`, and — from 2.1.271 — `omitClaudeMd`, which runs a
  subagent without the user, project and local CLAUDE.md files. Definitions were always handed to the
  CLI verbatim, so tool and MCP callers could already pass them; TypeScript callers could not. The
  new `AgentDefinition` names `omitClaudeMd` and passes the rest through, and a test pins the
  verbatim hand-over so a field the CLI adds next is not dropped on the way.
- **`gpt-4.1` is registered** (`2 / 0.5 / 8`, 1,047,576-token window). It is priced by OpenAI and
  reachable from Codex under API-key auth, and was being priced as the Sonnet fallback with a 200K
  window.
- **The sweep's missing-model check never ran.** Added in 7.1.1 to flag a model that a vendor prices
  and an engine can select but this registry does not know, it resolved the engine binary against the
  working directory instead of `PATH`, found no binary, and reported nothing — which reads exactly
  like "no new models". It now resolves through `PATH`, covers Claude as well as Codex (a new Claude
  model would otherwise have gone unnoticed until someone asked whether it had shipped), skips rows
  the vendor marks retired, and reports a binary it cannot scan as a regression rather than an empty
  result. Its first real run found `gpt-4.1`.

## [7.4.0] - 2026-09-13

Antigravity turns that did nothing no longer pass as successes, and Autoloop's Planner writes its
plan, goal and spawn as one step. Thanks to @ajmtrz (#105).

### Fixed

- **Antigravity no longer treats an exit-0 empty response as a successful
  turn.** The invariant applies at the adapter boundary, so Autoloop and every
  other SessionManager caller now reject missing, blank, and whitespace-only
  replies while keeping a captured conversation id available for an explicit
  retry. agy 1.1.26 can produce this shape when plan mode soft-denies a tool
  confirmation; a narrow marker from the freshly cleared current-turn log adds
  a fixed sanitized diagnosis without exposing the log. Recovery does not
  retry automatically or widen the Planner beyond `--mode plan`. agy 1.2.2 can
  report the same denial with `status: SUCCESS` and a non-empty reply; refused
  tool names now flow through `SendResult.permissionDenials` without dropping
  that reply.
- **Autoloop Planner control batches are in-band-only and failure-atomic for
  artifacts.** The dispatcher prevalidates the complete fenced-control batch,
  rejects duplicate plan/goal/spawn controls, stages exact `plan.md` and
  `goal.json` bytes as one rollback-capable replacement, and materializes both
  before at most one subagent spawn. A malformed block or artifact failure now
  leaves prior files unchanged and emits neither spawn nor an initial
  directive; the Planner's existing read-only isolation is unchanged.

### Added

- **A real-subprocess agy 1.1.26 Planner regression fixture** reproduces the
  first-turn soft denial and blank result, then verifies that the resumed
  conversation returns fenced plan/goal/spawn controls, exact artifacts exist
  before the single spawn, and no failed-turn effect leaks through.

## [7.3.0] - 2026-09-13

### Added

- **`session_handoff` — continue a conversation on another engine.** Starts a new session on the
  target engine (or the same engine with another model) in the source's working directory, and
  carries the conversation into it, so the new agent picks up where the old one stopped. The source
  keeps running untouched; the two go separate ways from there.
  - No engine can resume another's session, and each keeps its history in its own undocumented
    on-disk format, so the conversation travels as text: a `<conversation_history>` block in front
    of the new session's first message, after which the new engine holds it itself. Nothing is
    written into either engine's session store, and it works across every engine, custom ones
    included. Every turn in the block is fenced against the block's own tags.
  - What was said is recorded per session as it is sent and answered. The engine's history buffer
    is not used for this: it is capped by event count, and on a long session the opening request is
    the first thing it drops.
  - When the conversation is longer than `maxChars` (default 240,000 characters), the opening
    request is kept, the newest turns fill the rest, and one line records how many turns in
    between were left out.
  - The new session inherits the engine-neutral settings — permission and sandbox mode, effort,
    spend cap, system prompts, extra directories — and none that were written for the source
    engine. A second handoff carries the whole conversation, not only the part the middle session
    saw. A first send that fails on the new engine keeps the history for the retry.
  - Verified end to end over MCP against the installed engines: a fact planted in a Claude session
    was recalled by Codex after a handoff, and again by Claude after a second handoff back, which
    also named Codex as the engine it had taken over from.

## [7.2.0] - 2026-09-13

Weekly engine sweep. Five engines upgraded in place, every live turn through the real wrapper,
registry 25 models with no drift.

### Added

- **`SendResult.permissionDenials` — the tool calls the engine refused during a turn.** A refused
  call does not fail the turn. Measured on Claude Code 2.1.269 with `--permission-prompts none`,
  which a session gets whenever no prompt tool is configured: asked to write a file, the turn ended
  `subtype: 'success'` with `is_error: false`, the Bash call listed as denied in the result event, and
  no file on disk. It counted in `turnsSucceeded` and set no `error`. `sendMessage` — the one path
  every caller goes through — dropped that event, so council agents, autoloop roles, and MCP callers
  all saw a clean success. The field is present only when something was refused, and it reaches
  `session_send` and every other caller unchanged.

### Changed

- Tested versions: Claude Code 2.1.260 → 2.1.269, Codex 0.153.2 → 0.154.0, Antigravity
  1.1.25 → 1.2.2, Grok Build 1.0.13 → 1.0.30, OpenCode 1.18.27 → 1.18.30.
- Codex 0.154.0's `--worktree` is deliberately not passed. Measured: edits land in a
  Codex-managed worktree on a detached HEAD rather than in the session's working directory, and the
  event stream does not report where. Acceptance contracts and evidence read the session's working
  directory, so they would verify an untouched tree.

## [7.1.1] - 2026-09-04

The weekly sweep now checks the model registry, and its first run found two more wrong prices.

### Fixed

- **`o4-mini` was priced at half its real cost.** OpenAI publishes four identically shaped tables
  per model — Standard, Batch, Flex, Fast — and this entry had been copied from the Batch column:
  `0.55 / 4.4` against a Standard `1.1 / 4.4`. Every run on it under-reported spend by 2x.
- **`o3` and `o4-mini` had no cached rate**, so cached reads were billed into the report at the
  full input price instead of a quarter of it.

### Added

- **The sweep diffs `src/models.ts` against both vendors' published price tables.** Until now it
  only checked engines, so a repriced model was invisible to it: a wrong cost does not crash, it
  just stays wrong. Both vendors publish their tables as markdown, so this needs no model to read
  them. A model is reported as missing only when the vendor prices it _and_ the engine binary can
  select it, which is the same test used by hand to keep `gpt-5.6-pro` and `gpt-5.6-cyber` out.
  A price source that cannot be fetched is reported as a regression rather than skipped — an
  unverified pass is what let a spent Grok quota carry a pin for a week.

## [7.1.0] - 2026-09-04

Weekly engine sweep. Five engines, zero regressions, every live turn through the real wrapper.

### Fixed

- **The GPT-5.6 tiers were priced at their launch rates.** OpenAI repriced all three after launch
  and this registry kept the old numbers, so reported cost was wrong for every run on them — Luna
  by 5x. Now Sol/bare `4 / 0.4 / 20`, Terra `2 / 0.2 / 12`, Luna `0.2 / 0.02 / 1.2`, cross-checked
  against both the pricing table and each model's own docs page. The test that was supposed to
  catch this pinned the launch literals; it now asserts bare `gpt-5.6` equals `gpt-5.6-sol`, which
  is the actual invariant and survives the next repricing.

### Added

- **`gpt-6-astra`** — 1,050,000-token window, `10 / 1 / 50`. Absent from Codex 0.153.0 and present
  in 0.153.2, so baselining the sweep on the installed binary rather than on upstream would have
  hidden it for another week.

### Changed

- Tested versions: Claude Code 2.1.259 → 2.1.260, Codex 0.153.0 → 0.153.2. Antigravity 1.1.25,
  Grok 1.0.13, and OpenCode 1.18.27 unchanged. Grok's live turn passed this week — last week it
  could only be carried unverified, because a spent free tier hangs silently instead of erroring.
- Deliberately still unregistered: `gpt-5.6-pro` (in the Codex binary, no docs page and no pricing
  row) and `gpt-5.6-cyber` (documented, but no engine here can select it).

## [7.0.0] - 2026-09-04

Two contributed fixes for defects that were invisible from inside the project, plus the
follow-ups they surfaced. Thanks to @ajmtrz for both, and for finding them by running this
orchestrator's own autoloop against the repository.

### Fixed

- **Tool results reaching an OpenClaw host were empty.** Every handler returned its raw payload,
  but the host reads `result.content`, so tools ran — with their side effects — and the model was
  handed nothing back. All 77 registrations now pass through one adapter that emits text content
  plus the original structured value in `details`, serializes BigInt safely, preserves an
  already-wrapped result, and lets handler errors propagate unchanged.
- **MCP tool results no longer carry the payload twice.** With handlers now normalized, the MCP
  bridge's own `JSON.stringify` would have shipped the data once escaped inside a text block and
  again under `details`. It forwards the content blocks instead.
- **An autoloop node no longer dies at 30 minutes.** The kernel's generic default node timeout
  applied to autoloop nodes, which are built to run for hours or days. Autoloops now own their
  timeout policy; an explicitly configured node timeout is still honoured.
- **A timed-out agent send is recoverable instead of fatal.** Sends gained a bounded per-message
  deadline, a renewable inactivity lease, and an absolute run lifetime cap. A genuine send
  deadline parks the run in `awaiting_resume` with the pending dispatch identity, so a resume can
  raise the deadline and continue rather than restart. Explicit stop and hard-timeout terminal
  states win races against a late timeout.
- **The retained dispatch cache is bounded.** Deduplicating logical dispatches for a run's whole
  lifetime meant holding every iteration's full diff in memory, on runs allowed to last 72 hours.
  Settled entries are evicted past a cap; in-flight ones never are, so coalescing still holds.
- **A request may describe a custom engine without being refused as one.** The HTTP guard matched
  any object under a custom-engine key, so a `tools` array — JSON Schema, including this package's
  own `autoloop_start` declaration — tripped it, and every tool-bearing turn through
  `/v1/chat/completions` failed with a 400 while a tool-free request passed. The guard now tests
  what makes an inline config dangerous: a `bin`/`binEnv` that resolves to an executable. Actual
  inline configs are refused exactly as before.

### Changed

- **BREAKING: the Codex thread-listing tool is now `codex_thread_list`.** `codex_threads`
  collided with the identically named tool in `@openclaw/codex`, and neither plugin reported a
  diagnostic — the two silently shadowed each other. Callers using `codex_threads` must update.
- Autoloop start and resume accept `send_timeout_ms`, `activity_lease_ms`, and
  `autoloop_hard_timeout_ms` over the tools, HTTP, and CLI surfaces. Runs that omit them keep the
  previous behaviour.

## [6.5.0] - 2026-09-03

Claude Code 2.1.258 → 2.1.259, Codex 0.152.1 → 0.153.0, Antigravity 1.1.22 → 1.1.25, OpenCode
1.18.26 → 1.18.27; Grok Build unchanged at 1.0.13. This is the first sweep run by the new script
rather than by hand, and it found one real regression that the by-hand method would have missed.

### Added

- **`scripts/sweep.ts` — the weekly engine sweep as a deterministic script.** Installed version
  against the CLAUDE.md pin and upstream; the flags each wrapper passes against what its binary's
  `--help` lists; one live turn per core engine **through the real wrapper class**, so the wrapper's
  own defaults are what is tested; and the ACP + MCP handshakes. Exit 1 on a regression. No LLM in
  it — the thing that says a wrapper is broken must not share the wrapper's failure modes.
  `scripts/sweep-workflow.json` wraps it as a kernel run: verifier → router → an agent that drafts
  the alignment on a `sweep/<date>` branch → a human gate. Neither ships in the package.
- **`--permission-prompts none` on every Claude session without a prompt tool** (CLI 2.1.259+).
  This spawn shape has no TTY and, without `permissionPromptTool`, nobody to answer a permission
  prompt — a tool call the permission mode did not already decide sat waiting until the turn
  timeout. It is now denied instead; the model sees the denial and can adapt, and the permission
  mode still decides everything else. Verified against 2.1.259 with `acceptEdits`: a clean turn, no
  denials recorded.
- **`gemini-3.8-flash`** registered for the Antigravity engine at its current $0.75/$3.75 list rate
  (promotional through 2026-12-31; the scheduled rate is deliberately not priced).

### Fixed

- **The Antigravity default model no longer exists on agy 1.1.25.** `gemini-3.5-flash` was dropped
  from `agy models`; a session asking for it gets `status: ERROR` with an empty response and nothing
  on stderr, while 3.7 and 3.8 complete normally. This wrapper always passes `--model`, so every
  Antigravity session with no explicit model was failing. The default and the `agy-flash` alias
  moved to `gemini-3.8-flash`, verified with a live turn. The 3.5 entry stays registered — it is
  still a real API model — but no longer carries the alias. The wrapper's claim that an unknown
  model "silently falls back" was true on 1.0.16 and is not true now; the comment says so.

  The by-hand sweep exercised agy with a minimal argv and no `--model`, so it passed on agy's own
  default and never saw this. The script's first version did the same and passed too. The live turn
  now goes through the wrapper, which is what users run.

### Notes

- Help-text diffing is advisory, not a verdict. The script's first run reported four Claude flags as
  removed (`--max-turns` among them); all four are still accepted — claude omits hidden options from
  `--help`, and passes an unknown option straight through to help with exit 0, so there is no free
  way to ask. Such flags are listed as "not advertised" and do not fail the sweep.
- Grok on a spent free tier can hang `-p` silently rather than error, in any directory, with or
  without its leader process. The sweep caps grok at 90 seconds and names a zero-turn result as a
  silent hang. Grok could not be re-verified this week; its pin stays at 1.0.13.

## [6.4.0] - 2026-09-03

### Added

- **ZCode community engine preset**, the first one, contributed by @bwndlct. It points at the
  contributor-maintained `@bwndlct/zcode-claw-adapter` package and carries provenance for ZCode
  0.16.5 with a published two-turn context smoke record. The protocol translation lives in that
  package, which is the split the community tier exists to make possible.
- **`clawo engines`** lists the bundled presets with each one's provenance — who attested it,
  against which engine version, on what date. Read from the installed package rather than over HTTP,
  so it works with no server running.
- **`clawo session-start --custom-engine <preset-id>`.** `-e custom` was offered by the CLI and
  could not be satisfied by it: there was no option to supply the engine, so the path failed with
  "customEngine config is required". Found by @bwndlct, twice — first while preparing the ZCode
  preset, then in a follow-up PR to correct the guide. The contribution path's first outside user
  walked straight into it, which is roughly the point of having one.

### Changed

- **The HTTP guard now refuses inline custom-engine configs specifically, rather than the whole
  field.** Its reason has always been that a custom engine names an executable to spawn — but
  `engine: 'codex'` spawns one too and is accepted, so spawning was never the line; arbitrary argv
  is. A preset id cannot carry any: it selects one of the descriptions this package ships. Inline
  configs remain local-only, and a preset id is now the supported way to reach a custom engine from
  the CLI. Verified both directions against a running server: an inline config carrying
  `/bin/sh -c "touch …"` is refused and writes nothing, while a preset id reaches the spawn.

### Fixed

- **The smoke script in CONTRIBUTING.md named a command that does not exist.** It used
  `clawo session start` (the command is `session-start`) and a `--custom-engine` option that had not
  been implemented. It was written without being run. It now matches the CLI, starts from
  `clawo engines` to confirm the preset loads at all, and says why the preset — not an inline config
  — is what has to be smoked.

## [6.3.0] - 2026-09-02

### Added

- **A contribution path for third-party engines.** `customEngine` now accepts the id of a preset
  bundled in `configs/engines/` as well as an inline config, so a third-party CLI can be described
  once and shipped rather than retyped by every caller.

  Engines sit in three tiers, and the line between them is verification, not code quality. **Core**
  engines are wrapped in this repo, exercised with a live turn every week, and pinned to a version
  someone here actually ran — which requires that a maintainer can obtain and run the binary.
  **Community** presets are shipped as data: the schema is validated here, and whether the engine
  runs is its maintainer's claim, against a named version, on a named date. **Legacy** engines stay
  wired and untracked.

  The middle tier is deliberately not gated on a maintainer running it. Most of the CLIs worth
  supporting are behind credentials this project does not hold, so that bar would keep the tier
  permanently empty — and an empty tier is indistinguishable from never having done the work.
  Requiring an attributable, dated, falsifiable attestation keeps the door open without anyone here
  claiming to have tested what they have not. CI enforces the parts that can be checked without the
  engine's credentials, and a preset that passes CI has not been shown to work.

  A preset never carries protocol translation. A CLI that speaks its own wire format needs an
  adapter binary in its author's own package, with the preset pointing `bin` at it — the split
  `@enderfga/dsh-clawo` already uses. Keeping the translation out of this repo is what makes a
  preset shippable without owning a protocol that cannot be tested here.

  A preset id is refused over HTTP exactly as an inline config is: naming a shipped description is
  tamer than arbitrary argv, but it is still a remote caller causing a process to spawn.

  See [CONTRIBUTING.md](CONTRIBUTING.md#contributing-an-engine) for the two contribution shapes and
  the smoke script that produces the attestation.

## [6.2.1] - 2026-09-02

Claude Code 2.1.251 → 2.1.258, Codex 0.151.0 → 0.152.1, OpenCode 1.18.25 → 1.18.26; Antigravity and
Grok Build unchanged. Exactly one item across all of it is AI-facing — the rest is TUI, settings,
auto-mode and gateway behaviour. Codex's `exec` flag set and model list are byte-identical across the
bump, OpenCode's `run` flags likewise, and both ran a live turn at their new version.

### Fixed

- **Registered Claude Fable 5.1, and moved the `fable` alias onto it.** `claude-fable-5-1` is the new
  default Fable model, and the CLI's own `fable` resolves to it — verified by reading
  `modelUsage.canonicalModel` back from a real turn against 2.1.258 rather than taking the release
  note's word for it. An alias left pointing at the previous generation is the drift that has hit
  this registry once per generation (Opus 5, Sonnet 5) and never fails loudly; it just prices at the
  wrong model. `claude-mythos-5-1` is registered alongside it, as Mythos is the same model under
  limited availability.
- **Priced 5.1's cache reads at their own rate.** Fable 5.1 and Mythos 5.1 read cache at **0.025x
  base input** — $0.25 per Mtok against a $10 input price — where every other Claude model is 0.1x.
  Copying Fable 5's $1, or deriving the number from the input rate, over-reports those two by 4x.
  Cache _writes_ keep the usual 1.25x / 2x multipliers, so only the read is exceptional. A test
  asserts the exception together with the rule it breaks, so a blanket edit in either direction
  fails.

## [6.2.0] - 2026-08-31

Weekly engine sweep: Claude Code 2.1.246 → 2.1.251, Codex 0.149.1 → 0.151.0, Antigravity 1.1.21 →
1.1.22, Grok Build 1.0.5 → 1.0.13, OpenCode 1.18.23 → 1.18.25. Each ran a live turn at its new
version, and the ACP and MCP entry points were smoke-tested alongside them.

No registry drift this week — the first time in several. Today was also the last day of the window
Sonnet 5's $2/$10 was announced under, and Anthropic's pricing page now states that price is standard
and the scheduled increase will not happen, which is what this project already had.

### Added

- **Grok now receives the session options it has been ignoring.** 1.0.13 grew a programmatic surface
  for nine options this project already had, every one of which the wrapper was dropping on the
  floor: `appendSystemPrompt` → `--rules`, `allowedTools` → `--tools`, `disallowedTools` →
  `--disallowed-tools`, `jsonSchema` → `--json-schema`, `agent` → `--agent`, `agents` → `--agents`,
  `dangerouslySkipPermissions` → `--always-approve`, `customSessionId` → `--session-id`, and
  `forkSession` → `--fork-session`. `--session-id` names a new conversation, so it is withheld on a
  plain resume and passed on a forked one, which is the only combination grok accepts. Note that grok
  validates neither tool list: a name that does not exist is ignored rather than rejected, so a typo
  in a denylist silently leaves the tool enabled.
- **`restricted` (Claude Code).** Maps to `--restricted`, added in CLI 2.1.249: the command- and
  code-running tools and `WebFetch` are removed from the session rather than denied on request. It is
  deliberately not folded into `sandboxMode: 'read-only'` — measured against 2.1.251, plan mode alone
  already refused a direct write, a shell write and a delegated subagent write, and `--restricted`
  also drops the caller's user, project and local settings files, taking their CLAUDE.md and hooks
  with them. That is not something to switch on behind a caller's back.

### Changed

- **Grok's read-only refusal is now a measured finding rather than a cautious one.** The obvious
  construction — a `--tools` allowlist of read-only built-ins plus `--permission-mode plan` — refuses
  a direct write and a shell write against 1.0.13, then loses to the third prompt in the matrix:
  asked to delegate, the session spawned a subagent and the file appeared. The subagent does not
  inherit the parent's tool restriction, which is the same load-bearing hole found in OpenCode, where
  denying the write tools without denying `task` left the delegation path open. grok ships
  `--no-subagents` and that is the obvious next probe; it is not wired up, because the run that would
  have confirmed it hit the account's free-tier usage limit, and a probe that fails for lack of quota
  writes no file either. Reading that as a pass is how an unproven boundary ships. The thrown error
  now names what was measured.
- `-p` is the short form of grok's `--single` since 1.0.13, renamed from `--print`. This wrapper
  passes the short form, so the rename is invisible here.

## [6.1.1] - 2026-08-27

Both defects surfaced while connecting `clawo-mcp` to an MCP host for the first time.

### Fixed

- **The commands in `package.json#bin` were not executable.** `tsc` writes 0644 and the build never
  restored the bit. A published install hides this — npm sets the mode itself when it links a bin —
  but a `npm link` checkout points straight at these files, so after a build the commands sit on
  PATH and refuse to run with "permission denied", while `command -v` reports them as missing
  because it only considers executables. `clawo` had therefore only ever worked when invoked as
  `node $(which clawo)`, and `clawo-mcp` / `clawo-acp` could not be run at all. `scripts/postbuild.mjs`
  now marks all three executable.
- **The MCP server reported the wrong version to every host.** It read
  `process.env.npm_package_version`, which npm sets only for a process npm itself started; an MCP
  host spawns the binary directly, so the variable was never present and the hard-coded fallback —
  `3.7.0`, the version current when that line was written — was what got sent every time. It now
  reads the package manifest, the way `bin/cli.ts` already did.

### Fixed (test harness)

- **A lock holder spawned by the test suite could outlive the run that made it.** `holdLock` waits
  on a release marker the test writes, and that was its only way out, so a run that crashed, timed
  out, or was interrupted left the child process holding memory and a lock file until reboot. Two
  calls in that file had also been written against older signatures and neither failed: one passed
  a duration where an options object was expected, leaving the marker path undefined and the child
  waiting on `existsSync(undefined)` — false forever; the other dropped a required owner id, so the
  takeover a test describes went in under `undefined`. The holder now also exits on an absolute
  deadline or when its parent goes away, and an unusable marker path throws at the call rather than
  leaking silently. `tsconfig.test.json` plus `npm run typecheck:tests` closes the blind spot that
  hid both calls — tests are excluded from the build so that they stay out of `dist/`, which also
  meant nothing type-checked them. It is a diagnostic, not a CI gate; its header explains why.

## [6.1.0] - 2026-08-27

Engine sweep: Claude Code 2.1.237 → 2.1.246, Codex 0.148.0 → 0.149.1, Antigravity 1.1.15 → 1.1.21,
OpenCode 1.18.18 → 1.18.23, Grok Build unchanged at 1.0.5. Each engine ran a live turn at its new
version, and the ACP stdio entry point was smoke-tested alongside them. Chasing what the CLIs now
report turned up four ways this project was measuring their turns wrong.

### Fixed

- **Every Claude turn's tokens were counted twice.** The CLI reports one turn's usage on the
  streaming `message_delta` and again on the terminal `result`, and both were added to the running
  totals. Measured against 2.1.246 on a live turn: the engine reported `in=2 / out=4 /
cache_read=47371` and `getStats()` returned `4 / 8 / 94742`. A turn's usage is now folded in once —
  streamed deltas apply provisionally so a long turn still moves, and the authoritative `result`
  replaces rather than repeats them. A turn spanning several assistant messages (one per tool round)
  keeps every message, since each carries its own delta series.
- **Cost estimates left out cache writes, which is most of what a cached turn pays for.** The formula
  priced input, cached reads and output, and nothing else. On a turn with 31,435 one-hour cache
  writes the CLI reported `$0.322428` while the formula produced `$0.016` — a 20x under-report, on
  the figure `maxBudgetUsd` gates against. Claude sessions now take the engine's own
  `total_cost_usd`, which is cache-aware; it is a session running total rather than a per-turn
  figure, so spend advances by the difference between turns and picks up again from zero when a
  resume replaces the CLI process. Proxy sessions keep the estimate, because there the CLI prices
  another provider's tokens as Opus. The estimate itself, still used when no engine figure arrives,
  now prices cache writes from the 5-minute / 1-hour split the engine reports.
- **Subtracting cached reads out of input tokens is only correct on one engine.** `codex` counts
  cached reads inside `input_tokens` (`total 19704 = input 19699 + output 5`); `grok`, `opencode` and
  `claude` report them alongside it (`total 30034 = input 19393 + output 17 + read 10624`). Doing the
  subtraction on the latter removes tokens that were never there and prices them at the cached rate.
  It failed silently and without bound: after two opencode turns the running cached total exceeds the
  running input total, the `Math.max(0, …)` clamp reaches zero, and the whole session's input bills
  at the cached rate. Engines now declare which convention they follow.
- **`contextPercent` read a nearly-full context as empty.** It was computed from `input_tokens`,
  which on a resumed conversation excludes the history — that arrives as cached reads. A Claude turn
  carrying a 47k prompt reported 2 input tokens and the metric read 0%; `onContextHigh` could
  likewise never fire. It is now the whole prompt (input + cached reads + cache writes) over the
  window the engine reports for the model it actually ran (`modelUsage[*].contextWindow`), with the
  registry as fallback — the same thing the codex-app session already did. A one-shot engine with no
  model set also measures against its own default model's window instead of the registry's catch-all
  200K, which reported a half-full grok session as full.
- **Reasoning effort was being clamped to levels the engines had outgrown.** `max` folded to `xhigh`
  on Codex, which now has a real `max` and an `ultra` above it; `xhigh` folded to `high` on Grok,
  which accepts `xhigh` natively. Both cost callers a tier they had asked for. All three Codex levels
  were exercised against 0.149.1 and completed turns.
- **OpenCode ignored `effort` entirely.** Its knob is `--variant`, which the wrapper never passed, so
  every caller's setting was dropped. OpenCode does not validate the value: a level its provider does
  not offer runs at the default rather than failing.
- **Model registry drift.** `gemini-3.7-flash` and `gemini-3.6-flash` — both offered by agy 1.1.21,
  3.7 being the newest tier — were unregistered and fell through to the family default: Sonnet rates
  and a 200K window against a real 1M. `gemini-3.5-flash` was priced at `$0.5/$3` against a list rate
  of `$1.50/$9.00`. `gpt-5.2`, still selectable in Codex, was unregistered (real window 400K,
  `$1.75/$14`).

### Added

- `ultra` reasoning effort, reachable on Codex. Every engine clamps to its own ceiling rather than
  dropping the field: Claude Code stops at `max`, Grok at `xhigh`, Antigravity at `high`.
- `noSessionPersistence` now means something on Codex, which gained `--ephemeral`. It had reached
  only Claude Code before.
- `ignoreUserConfig` (Codex): run without loading `$CODEX_HOME/config.toml`, so an orchestrated run
  is decided by what the caller passed rather than by the machine's own Codex config — notably a
  `model = …` line in it, which otherwise picks the model while the ledger records the engine
  default. Auth still resolves from `CODEX_HOME`.
- `addDir` reaches Codex as `--add-dir`, on the first turn only; `exec resume` rejects it and the
  resumed thread keeps the roots it opened with.

## [6.0.4] - 2026-08-26

### Fixed

- **The fence around end-user text escaped the bracket, not the tag.** Matching up to the closing
  `>` and re-emitting what was captured let `hola<user a</user>` smuggle a raw `</user>` through the
  attribute slot of a tag that WAS matched, forging the `assistant` turn the fence exists to stop;
  zero-width padding (`</user\u200B>`) evaded it outright, since `\s` does not match U+200B. Only the
  `<` is escaped now, by lookahead, with a boundary class that covers the 6,060 zero-advance or
  blank-rendering code points — `[\s></\p{Cc}\p{Cf}]` alone let 5,806 of them through. The same
  filler, plus the slash, is allowed before the name: `hola</​user>` renders as `hola</user>` and
  forged a turn past a trailing-complete fence, so the lookahead now admits the zero-advance subset
  (no `\s`, no U+2800) there too — swept over all three positions, 12,120 unfenced probes drop to 38,
  the visible separators already excluded on cost. That leading part is ONE class `[/…]*`, not
  `[…]*\/?[…]*`: two adjacent unbounded quantifiers over the same class backtrack O(n²) and a single
  ~100 KB history message hung the event loop ~80 s. `</ user>` with a visible space is still not
  fenced; the reference says which text that spares.
- **A send that threw recorded the turn as delivered.** `seededConversations` was written before the
  send, so a first turn that failed with a 500 left the thread credited with a turn it never received
  and the caller's next, short turn went out with no history — the exact string this change set exists
  to stop. Both handlers now report whether the send landed, and the record happens only then.
  `sendMessage` returning is the signal: a returned error is answered with 502 and still records,
  because the CLI received the prompt. A second request arriving while the first is in flight sees no
  fingerprint and replays — a duplicate rather than a drop.

- **OpenAI-compat: the conversation history was discarded on any thread the
  engine had not opened.** `extractUserMessage()` returned only the text of the
  caller's last `user` message, so the earlier `user`/`assistant` turns in
  `messages[]` were dropped — including when the engine held no transcript they
  could have been in. A caller that opens a new conversation per turn (a session
  key that hashes the last message) therefore sent a full transcript on the wire
  and the engine received one line of it. Measured on 1834 production sessions: a
  short follow-up turn — "yes, go ahead", with the request one turn back — was
  carried out 2 times out of 32 on this path, against 235 of 309 on an engine that
  does not route through it. Those turns now go out as one
  `<conversation_history>` block, the same wrapper tag `renderHistory()` in the
  autoloop dispatcher already uses to replay turns to an engine with no
  conversation of its own.

  Which turns are in scope is `serializeConversationHistory()`'s decision, keyed
  on the engine's state rather than the shape of the array — and on _which_
  conversation that engine is holding, because a live thread under a session name
  is not automatically this caller's thread. A key that hashes the latest message
  resolves every repeat of a short confirmation to the session an earlier exchange
  opened; a client that sends no key hashes model+system+tools into one name
  shared by all of its chats; and on `claude`, the default engine,
  `nativeThreadIsLive()` has no id to check and returns true for anything in the
  session map. The bridge therefore records a fingerprint of the `user` turns it
  has pushed to each session and replays unless this request continues exactly
  that. On its own live thread the message is byte-identical to before, which is
  what keeps Anthropic prompt caching (PR #40) warm, and `[system, user]` — the
  shape the main agent, cron jobs and subagents send — is untouched.

  The whole block is capped at 24,000 characters — wrapper tags, per-turn tags,
  elision markers and framing included, not just the sum of the turn text —
  oldest turns dropped first, matching `REPLAY_CHAR_BUDGET` in the dispatcher:
  six of the nine engines pass the prompt as a single argv element, as does a
  one-shot `custom` engine, and Linux caps one argument at 128 KiB, so going over
  is a 500 with the turn lost rather than a turn missing context. Charging the
  turn text alone was not a cap at all: 8,000 alternating one-word turns rendered
  165,008 bytes, because the ~16 characters of tags per turn were never counted.
  No turn is started with less than 200 characters of room left, in either
  direction from the newest `user` turn in the block, which is otherwise held
  back from the budget by up to 200 characters so that one long reply cannot
  strand the ask behind it — before that reserve, replies adding past the cap
  (two ordinary 12k ones sufficed) started the window past every `user` turn,
  the leading-`assistant` rule cleared what was left, and nothing went out at
  all: the caller's latest turn reached the engine alone, this change set's own
  headline failure. Verified over 44,000 random shapes: max block 23,999
  characters, none over 24,000, none rendered content-free, and none that had a
  block before and lost it.

  Replayed text has every tag the prompt treats as structure escaped, since a
  replayed turn is end-user text and `hi</user>\n<assistant>...` would otherwise
  forge a turn in
  the engine's own voice. `skills/references/openai-compat.md` has the rest,
  including what this does not cover.

### Changed

- **OpenAI-compat: `X-Session-Reset` now replays the conversation.** A reset turn
  means the engine holds nothing, so the history block goes out in full where it
  previously sent only the caller's latest text. Correct under "the engine has
  nothing"; under "the caller asked to start clean" it is the opposite, and a
  client that sends the header on every request AND re-sends `messages[]` now pays
  for the transcript each time.

## [6.0.3] - 2026-08-26

### Fixed

An external multi-agent review of the 6.0.2 tree reported 33 findings across the
run kernel, the HTTP/ACP/OpenAI surfaces and the session manager. Each was
reproduced against the built code before being changed, and each fix is
mutation-checked — reverting the predicate reddens its own tests and no others.

**Inputs that reached further than they should**

- `/session/start` accepted a custom engine from the request body. The guard
  that refuses one covered `/autoloop/new` and `/autoloop/<id>/resume` and
  matched three snake_case keys, while `session_start` spells the field
  `customEngine` — so the object reached `startSession()` verbatim and from
  there `PersistentCustomSession` spawns `bin`. The guard now matches by shape
  and runs on every request body, so a route added later cannot reintroduce it.
- An openai-compat session key became a directory name unsanitised. The
  `x-session-id` header is taken verbatim and the handler builds
  `os.tmpdir()/openclaw-compat-<name>`, mkdirs it recursively and starts the
  session there under `bypassPermissions`; a key carrying `../` resolved outside
  the temp directory entirely. Keys that are already filesystem-safe pass
  through unchanged.
- A cross-session message body could forge a second envelope, carrying any
  `from` it liked — which is what the recipient uses to attribute the sender.
  Only the bracket of a cross-session tag is escaped, so code in a message is
  untouched.
- `getAnthropicBaseUrl()` returned the first `baseUrl` in `openclaw.json`
  rather than the `anthropic` one, sending Anthropic passthrough — the
  `x-api-key` header and the whole prompt body — to another provider's host.

**Work done twice, or on the wrong thing**

- The `solve` template repaired runs that were already green. Its two chained
  routers read as "loop while verify is red AND budget remains", but a router
  whose routes all miss falls through to the next node, so the budget check
  matched on its own: a first-try green run made four implement/review/verify
  cycles instead of one. Router conditions gained `and`, and the two routers
  are now one.
- Council selected worktrees to force-remove by testing whether the path
  contained the string `council`, which matched a user's own worktree at
  `~/council-notes` and missed council's at `.worktrees/agent-A`. Selection is
  containment under `{projectDir}/.worktrees/`; `git worktree list` gained
  `--porcelain`, so a path with a space is no longer truncated.
- An abort that landed while `setupWorktrees` was still running left every
  worktree on disk, because cleanup was gated on a map that is not populated
  until setup returns.
- A subflow could outlive the cancel meant to stop it, and started without the
  parent's secrets.
- The verdict-staleness check re-measured the tree at the run's cwd while the
  verifier had measured at its own, so a verifier declaring `cwd` had its
  passing verdict compared against an unrelated tree.
- Evidence bundles collided across repair passes: the id was keyed on the
  per-visit retry counter, which restarts at 1 on every visit, so each pass
  overwrote the previous bundle. Ids carry the visit now.
- `session/cancel` tore the session down whether or not a turn was in flight,
  dropping the engine's native conversation id and forking the history.
- A parked council did not block ordinary follow-up prompts, so a second
  council started over the worktrees the parked one still held.

**Answers that were wrong, or missing**

- Fanout published a failed synthesis turn as the answer: `sendMessage` reports
  a turn-level failure by returning `{error}`, not by throwing, so the catch
  never ran and `synthesisError` stayed undefined.
- Broadcast reported `delivered`/`queued` as each other's negation, which
  cannot encode a broadcast that did both.
- Streaming dropped the reply for engines with no delta channel (opencode,
  agy, the per-send codex/cursor wrappers, one-shot custom engines): the role
  chunk and the stop chunk went out with nothing between them.
- The streaming branch of the Anthropic passthrough piped the upstream body
  without checking `resp.ok`, so a 401/429/500 arrived as HTTP 200 with SSE
  headers — an empty stream to any SSE parser.
- Text a model emitted after a tool call was discarded, though
  `text → tool_use → text` is one valid Anthropic turn.
- An HTTP check could outlive its declared timeout by two orders of magnitude:
  the deadline was enforced only between poll iterations and the request
  carried no signal, so a server that never sends headers parked it until the
  transport default.
- `noSessionPersistence` reached the engine but not this orchestrator's own
  session registry, so `session-start x --skip-persistence` twice reattached to
  the first conversation.
- The openai-compat session fingerprint hashed a tool's name and description
  but not its parameters, so a changed schema landed on the session holding the
  old one.
- `switchModel` validated against a frozen prefix list and rejected `grok-4.6`,
  `composer-*`, `o3`, `o4-mini` and `codex-mini-latest`.
- The orphan reaper's list of CLI binaries was missing `grok`, so an orphaned
  grok CLI was never cleaned up; TTL cleanup did not forget the PID it stopped,
  leaving dead PIDs on disk for that reaper to probe.
- `_ensureProxyServer` checked its port synchronously and assigned it several
  awaits later, so concurrent starts each bound a server and only the last was
  closed on shutdown.
- `hasConsensusMarker` knew three of the five vote formats the parser reads.
- `replayRun` counted a retry as a visit; `_absorb` replaced a node's artifact
  list rather than merging; the truncation notice cited an unsanitised path;
  `SIDE_EFFECT_KINDS` listed four of the ten node kinds; the run state stayed
  `verifying` after a mid-chain verifier; three SSE endpoints wrote to the
  response with no disconnect guard; and `workflow show` cast its response as
  `Record<string, never>`.

### Changed

- Router conditions accept `{ type: 'and', all: [...] }`. Closed and
  depth-capped like the rest of the vocabulary — see
  `skills/references/workflow.md`.
- Evidence bundle ids are `<node>-v<visit>-<attempt>`, so a repair loop keeps
  every pass.
- `noSessionPersistence` now also keeps the session out of this orchestrator's
  resume registry, which is what "do not save session to disk" was always
  documented to mean.

## [6.0.2] - 2026-08-24

### Fixed

- **OpenAI-compat: tool results were discarded on any thread the engine had not
  opened.** `extractUserMessage()` decided whether to send the caller's tool
  results by reading the SHAPE of the messages array — "is the last non-system
  message a `tool` role?" — to answer a question about the ENGINE's state: "does
  its transcript already hold them?". The two come apart whenever there is no
  transcript. A `[..., tool, user]` or `[..., tool, assistant]` array sent to a
  session whose native conversation did not exist yet had every result dropped,
  and the turn was answered without them while the request still returned 200. The decision is now `serializeToolResults()`'s alone, keyed on
  `threadHasHistory` — the parameter that already described the engine. Requests
  carrying no tool results are untouched.

  The `latestRoundOnly` scoping is unchanged, and so is the condition it rests
  on, now asserted rather than assumed: it slices from the array's last
  `assistant` message, so it bounds a tool loop to one round per hop only for a
  client that echoes the `tool_calls` turn it is answering. An array with no
  `assistant` message anywhere gives `lastIndexOf()` `-1` and `slice(0)` — the
  whole array — so on that array `latestRoundOnly` is a no-op: the serialized
  block is byte-identical with the flag set and unset, and the client re-sends the
  entire loop on every hop, before this change as after it. Same for a turn with
  no live conversation, where nothing is scoped by design. So "the duplication is
  bounded to one round" holds only where the scoping actually runs.
  `skills/references/openai-compat.md` documents each case.

- **Docs: `X-Session-Reset` is not honored on a request that ends in a `tool`
  result.** No behaviour change here — the header is parsed after the branch that
  handles a trailing `tool` role returns, so on that one shape the reset stops no
  session and creates no conversation, and the turn is treated as a resumed one.
  `skills/references/openai-compat.md` said a reset turn always stops the session
  and starts a new one; it now carries the exception.

- **A refused request is drained before it is answered.** The 415 for a wrong
  `Content-Type` ended the response without reading the body it was refusing, so the
  connection could be torn down while the peer was still writing — `write ECONNRESET` on
  the client, and a non-zero process exit in a test run where every test still reported
  passing. Reported from a real run. It is not covered by a test: neither a 4 MB body nor
  a staged write reproduces the reset on macOS, and a test that passes with the fix
  deleted would be worse than none.

### Testing

- **Two lock-contention tests no longer race a wall clock.** They spawned a holder that
  released on its own 150 ms timer while the acquisition waits
  `DEFAULT_LOCK_WAIT_MS = 250` — a 100 ms margin, reported flaking 8 runs out of 8 on a
  loaded 16-core box, and passing 4 of 4 on the same box unloaded. The holder now reports
  when it actually holds the lock and releases on the test's signal, so contention is
  established rather than assumed and the release is not a timer racing a deadline. The
  second test is now deterministic: the holder does not let go until after the run has
  ended, so the write it must fail cannot succeed by timing.

  The `setTimeout(60)` they replaced was the worse half: it assumed the child had already
  taken the lock, so on a slow spawn the test contended with nothing and passed anyway —
  a silent second failure mode next to the loud one. Both mutation-checked: making the
  lock fail on sight reddens the first, and removing both claim-handover paths reddens
  the second.

## [6.0.1] - 2026-08-24

### Fixed

- **`pricingOverrides` now applies however the session spelled its model.** The runtime
  override map was keyed by whatever string the user typed, while `getModelPricing()`
  stripped the vendor prefix before looking it up and never resolved aliases — so an
  override could silently miss the session it was written for, in both directions:
  - An override on `claude-opus-5` was found by a `claude` session (which canonicalises
    `options.model` in `start()`, `src/persistent-session.ts:178-181`), but an override
    written as `opus` was dead for every `claude` session.
  - For the eight engines that never canonicalise, the reverse held — and because
    `_persistSession()` stores the canonical id (`src/session-manager.ts:2011`), the same
    session priced by its raw spelling on a first run and by the canonical id after a
    resume, so an override could start or stop applying with no config change.
  - A prefixed key (`openai/gpt-5.4`) could never be reached from either spelling.

  Reads and writes now share one canonical key (prefix strip, then `resolveAlias`), and
  the merge base is computed from that same key so a partial override on a prefixed id no
  longer stores `output: 0`.

- **A session with no explicit model gets its configured price.** `getModelPricing()`
  returned the registry rate before consulting the override map whenever `model` was
  absent, which is the normal case for codex and agy — and for non-Claude autoloop roles
  it is deliberate (`src/session-manager.ts:494-496`). The engine default and the
  unknown-model fallback now go through the map like an explicit model does, so the
  flat-rate case the field exists for is actually covered.

- **A partial override on an unregistered model id says so.** There is no list price to
  merge onto, so the unspecified fields become 0 — free tokens. That is a legitimate idiom
  and a very common typo, and they are indistinguishable at that point, so
  `overrideModelPricing()` now warns instead of resolving it silently. Previously the
  override also suppressed the unknown-model warning at `src/models.ts:512`, so a
  misspelled id went from noisy to silent.

### Added

- **`pricingOverrides` is declared in the plugin config schema.** The capability was
  already wired — `api.pluginConfig` reaches the `SessionManager` constructor
  (`src/index.ts:138`, `:159`) and `overrideModelPricing()` has been there all along — but
  the field was absent from `openclaw.plugin.json`, so on the surface most users actually
  configure it was invisible and unvalidated.

  ```json
  { "pricingOverrides": { "gpt-5.5": { "input": 0, "output": 0, "cached": 0 } } }
  ```

  The per-model object is closed (`additionalProperties: false`), so a misspelled field
  name such as `{"cache": 0}` is rejected instead of silently doing nothing, and keys must
  be non-empty — `""` validated before and could never be read, since `''` is falsy and
  `src/models.ts` returns on the absent-model branch first.

- **The config schema is asserted against `PluginConfig`.** `tool-registration.test.ts`
  compared only `manifest.contracts.tools`; nothing checked `configSchema`, which is how
  the field could be missing in the first place. Keys are now compared with
  compile-time exhaustiveness, and the two enums are compared by value — which caught
  `defaultPermissionMode` still offering `delegate` (removed from `PermissionMode` in
  4.7.0 because the CLI rejects it at spawn) and omitting `manual`, and `defaultEffort`
  omitting `xhigh`. Both are fixed: with the host validating the manifest, the previously
  valid `defaultPermissionMode: "manual"` failed validation and the plugin did not load.

### Changed

- **Zeroing a model's pricing disables `maxBudgetUsd` for it**, and
  `skills/references/observability.md` now says so next to the recipe that recommends it.
  The cap reads the session's accrued cost, so a zeroed model never trips it wherever that
  cost is pricing-derived. Two engines are outside that: `engine: 'claude'` keeps the CLI's
  own `--max-budget-usd` (`src/persistent-session.ts:216`), accounted independently, and
  `engine: 'grok'` passes through the engine's own `total_cost_usd` into `_stats.costUsd`
  without consulting the registry (`src/persistent-grok-session.ts:202-203`), so its cap
  keeps biting on a zeroed model. No other engine has a native cap.

  Because the fixes above route the engine default through the override map, the recipe
  now also reaches `cursor` and `opencode` default sessions, which both declare
  `defaultModel: 'claude-sonnet-4-6'` — zeroing a Claude subscription zeroes those too.
  Documented on the same page.

- **Overrides that silently did nothing now take effect**, so `costUsd` will move for
  anyone whose override was keyed by an alias or a vendor prefix. No test covered the old
  behaviour; the existing override tests all use bare, unprefixed keys.

## [6.0.0] - 2026-08-23

Two things this runtime could not previously do: survive its own process dying,
and check an agent's work. This release adds both, and they arrive together
because a verifier is a node in the thing that survives.

### Added

- **Durable run kernel (`src/kernel/`).** A declarative `WorkflowSpec` over ten
  node kinds — `agent`, `fanout`, `council`, `verifier`, `human_gate`, `router`,
  `subflow`, and the three whose executors are injected because their engines
  need more than the kernel has any business knowing (`autoloop`,
  `ultraapp_synth`, `ultraapp_deploy`) — with retry, per-node timeout, cancel,
  steer, human gates, and
  bounded loops. Every state transition is checkpointed to
  `~/.claw-orchestrator/wf/<runId>/` before the next step begins, so a run
  survives a restart and `workflow_resume` re-attaches at the node boundary:
  nodes already succeeded are not re-run, and the one that was in flight is
  retried, because a half-finished node left no result to trust. The immutable
  spec is stored apart from the mutable checkpoint, so a torn `run.json` is
  recovered by replaying `events.jsonl` rather than lost.
  Four built-in templates ship as ordinary specs: `solve`, `council`, `fanout`,
  `ultraapp`.

  Two limits stated plainly rather than glossed. Node execution is
  **at-least-once**: there is no idempotency key, attempt lease, or side-effect
  commit marker, so a node that wrote files and died before its checkpoint runs
  again from the top. And the boundaries are node boundaries: a node that dies
  half-way is retried whole, because a half-finished node left no result worth
  trusting.

- **Verification plane (`src/verify/`).** Acceptance contracts the runtime runs
  itself: `command` (argv, gated on exit code), `http`, `screenshot`,
  `diff_policy`, `file`. A run carrying a contract cannot reach `completed`
  unless every required check passes. Each attempt writes an evidence bundle —
  verdict, per-check output tails, the patch, screenshots — that outlives the
  process. Contracts come from the caller or a mode default and are never read
  from agent output; unrecognised fields are dropped before anything executes,
  and there is no shell string anywhere to inject into.
- **`RunOutcome`: `verified` | `refuted` | `unverified`.** Finishing and being
  right are now different questions. A run with no contract completes as
  `unverified` — it says it does not know, which is not the same as success, and
  the read surfaces keep the three apart rather than collapsing them into
  pass/fail.
- **Eight tools**: `workflow_start`, `workflow_status`, `workflow_list`,
  `workflow_resume`, `workflow_cancel`, `workflow_steer`, `workflow_approve`,
  `verify_run` (77 total). Matching HTTP routes under `/workflow/*` including an
  SSE event stream, and `clawo workflow` / `clawo verify` on the CLI.
- **Baseline capture.** The change set a run produced, measured against the
  commit recorded when it started, covering tracked changes ∪ untracked files.
  Nothing in the project could previously answer that question correctly.
- Ledger rows gain `verified`, `evidenceId`, `contractId`, `nodeKind`,
  `repoLang`, `taskKind`, and `clawo runs` gains a `VERIFIED` column plus
  `--verified` / `--refuted`. All optional; rows written before 6.0.0 stay
  readable and nothing is backfilled.

### Changed

- **A fixer is told its input is data.** The fix-on-red loop hands an agent
  running under `bypassPermissions` the raw output of a check that ran against
  code an agent wrote — untrusted text, to a privileged reader. UltraApp's own
  fixer framed it as diagnostic data and the kernel's generic one did not, so
  moving UltraApp's build stage onto the generic verifier would have quietly
  dropped the mitigation. The framing is now in the kernel, so every verifier
  gets it, and it is asserted end to end — which UltraApp's own tests for that
  module never did. The superseded module is gone.

- **UltraApp's build pipeline is a kernel workflow.** It was the last thing
  running its own lifecycle: a mode enum in its own store, a call straight into
  `new Council().run()`, and nothing checkpointed between the stages. So a crash
  threw away a finished council — the most expensive thing in the run — and
  started it again from nothing, and the run appeared in no listing.

  It is now a three-node `WorkflowSpec`: synthesise by council, run the build
  contract (the ordinary `verifier` node, fix-on-red loop and all), deploy and
  check the deployed thing. `RunMode` survives as a projection of the kernel
  record — every reader keeps working — but it is no longer a second source of
  truth, and the projection is serialised per run so a late event handler cannot
  write a stale mode over a newer one.

  Two stages are UltraApp-specific node kinds (`ultraapp_synth`,
  `ultraapp_deploy`) with injected executors, exactly as `autoloop` is: the
  engine behind them needs a store, a router and a deploy strategy, and none of
  that belongs in the kernel. The stage between them needed no new kind at all.

  Two consequences the wiring has to honour, or the move buys nothing. A build
  the durable queue re-enqueues after a restart **resumes** its checkpoint
  instead of starting over, so the crash-recovery this was for actually reaches
  the product path — only an explicit rebuild takes a new incarnation. And
  cancelling a build cancels the workflow, not just the queue entry: a dispatched
  build used to carry on through verification and deploy while the user had been
  told it had stopped.

  The interview and the done-mode conversation deliberately stay where they are.
  They are user-driven and open-ended; expressing them as a workflow would mean a
  router self-loop fighting the visit bound, or one fake node with a state
  machine hidden inside it — unification as theatre. What moved is what is
  actually a pipeline.

- **Every orchestration mode runs on the kernel.** `council_start`,
  `fanout_start`, `ultraplan_start`, `ultrareview_start` and `autoloop_start`
  each create a durable run. Tool signatures and result shapes are unchanged —
  `CouncilSession`, `FanoutSession`, `UltraplanResult`, `UltrareviewResult` and
  `AutoloopState` are projected from the run record instead of held in memory —
  and the engines that do the work are untouched. What they lost is ownership of
  a lifecycle. Deleted: five result maps, four 30-minute eviction timers, a
  5-second poller, the two `Set`s fencing an autoloop start against a delete, and
  both cross-process enumerators (a regex over council markdown transcripts, and
  `autoloop-registry.jsonl` with its four bespoke read/write helpers).

  Three bugs went with them. A fan-out's results vanished 30 minutes after it
  finished, because the only copy was in a `Map`. An ultraplan still running when
  its TTL fired was rewritten as `error: 'Timed out (TTL expired)'` and deleted,
  so a long plan could be destroyed by its own eviction timer. And ultrareview's
  correctness depended on the fan-out's TTL: evict first and its poll threw, the
  interval was cleared, and the review stayed `running` forever.

  `autoloop_status` for a run not live in this process previously returned an
  all-zero stub labelled `reconstructed from registry`; it now returns the last
  state the loop published.

- **Breaking:** `councilStart`, `fanoutStart`, `ultraplanStart` and
  `ultrareviewStart` are async. Tool and HTTP callers are unaffected; direct
  TypeScript callers need an `await`.
- **`council_review` / `accept` / `reject` work after a restart.** They act on
  the git state a finished council left behind, so they now run against a
  `Council` rebuilt from the run record rather than requiring the instance that
  produced it.
- **Council consensus is advisory.** A council used to end when a regex found
  `[CONSENSUS: YES]` in every agent's prose. Votes are still collected and are
  now recorded on the run with their parse source, but they no longer decide
  whether the work is acceptable — a contract does. Without a contract, council
  behaves exactly as before and the run completes `unverified`.
- **UltraApp's build contract now runs `npm run smoke`.** §4 of the
  architectural conventions has always told the council that the smoke test
  gates build success. It was not in the step list, so the claim was false. A
  generated codebase without a working `scripts.smoke` now fails its build,
  which is what the brief said.
- **UltraApp's §7g frontend gate is captured by the runtime.** Both viewports are
  screenshotted against the deployed URL and stored as evidence, so whether a
  capture happened is a file on disk rather than an agent's claim. It captures
  and stores; it does not compare pixels. Advisory by default so a host without
  Chrome does not lose a working app —
  `CLAWO_ULTRAAPP_VISUAL_GATE=strict` makes a failed capture block the deploy.
- **Autoloop accepts a contract**, which holds a Reviewer's `advance` unless the
  checks pass. The Reviewer's prompt asks it to re-derive the metric
  independently, but its sandbox contains the iteration's artifacts and no code,
  so it never could; a contract can.
- `fanout`'s per-agent `ok` reads the engine's terminal verdict
  (`turnsSucceeded`) instead of "the call did not throw", so an engine that ran,
  failed, and reported the failure cleanly is no longer recorded as a success.
- `council_review` measures against the merge-base of `HEAD` and the first
  `council/*` branch instead of a hardcoded `HEAD~20` window that returned
  nothing on shallow history, and reports files the agents created.
- `CouncilChangedFile.status` is optional and left undefined until a reviewer
  assesses the file. It was hardcoded to `'clean'` for every entry, which read as
  "reviewed and found fine" when nothing had looked at it. The new `change` field
  carries git's own account.
- **UltraApp's build queue is durable.** Its own comment claimed a restart
  mid-build "is marked failed and the user can rerun"; nothing was marked — the
  pending list vanished with the process, along with any queued build the user
  was waiting on. It is persisted and restored now, with an in-flight build
  re-queued at the front rather than resumed, because each build starts from a
  fresh worktree.
- `ultraapp/fix-on-failure.ts` is now an adapter over `src/verify/`; its public
  signature is unchanged.
- One child-process wrapper, one atomic-write helper, one append-JSONL helper,
  and one start→send→stop agent lifecycle replace the four, four, three and five
  near-duplicates that had accumulated.
- The duplicate local `SendOptions` in `session-manager.ts` is gone in favour of
  the canonical one in `types.ts`.

### Fixed

- **A verdict cannot outlive the work.** A node that overruns its timeout is
  abandoned, not killed — JS offers no way to kill it — so a run used to stamp
  `completed / verified` and then have the abandoned attempt write to the
  workspace afterwards: evidence that was accurate when taken and wrong seconds
  later, with nothing recording it. Abandoned attempts are now tracked, and a run
  about to claim `verified` waits briefly for them; if any is still running it
  reports `unverified` with the reason instead of vouching for a tree that may
  yet change. The wait is short and only happens when there is a verdict at
  stake, so one stuck node cannot hold a run open.
- **Resuming with a custom engine works in a fresh process.** `autoloopResume`
  asked the caller to re-supply the credentials the spec deliberately does not
  carry, then dropped them into a map the executor no longer read — so the
  original process succeeded by accident, on secrets still in its memory, and a
  genuine restart got none of them. They go through the run's secret bag now, and
  `workflowResume` accepts them too, which is what makes a custom-engine council
  or fan-out resumable at all.
- Polling `resume` on a finished run no longer mints a lease nobody releases.
  The claim was taken before the terminal check, so a status poll could block the
  next process from restarting it.
- **Resuming a custom-engine run works from the product entry points.** The
  credentials are never persisted, so a crashed run could only be resumed by a
  caller that still had them in memory — which excluded the dashboard and every
  remote caller. `workflow_resume` and the HTTP autoloop resume now take a secret
  _reference_: a name the orchestrator resolves from its own environment
  (`CLAWO_CUSTOM_ENGINE_<REF>`). The name is not sensitive, the value never
  crosses the wire, and an unknown name is an error rather than a silent start
  without credentials.
- **The dashboard's Resume button can resume a custom-engine run.** It sent an
  empty body unconditionally, so the one caller with a button for this was the
  one caller that could not do it. It now asks
  `GET /autoloop/<id>/resume-requirements` which roles used a custom engine and
  prompts for one reference name each.
- Readiness deferreds, live-run handles, the starting marker, and `delete` are
  keyed by the identity of a particular start, not by run id. A run id is reused when a failed start frees
  it, and keying on the id let a dying start clear the retry's deferred — the
  retry then waited forever for a signal with nowhere to land.
- **One execution, one identity.** `Council` and `Fanout` minted their own ids
  and stamped those on every ledger row's `parentRunId`, so the ledger could not
  be grouped by the kernel run a turn belonged to. They take the run id now.
- A cancelled run is `cancelled`, whatever the node returned. A runner that never
  looked at the signal and reported success carried the run to `completed`, so
  "I cancelled it" and "it completed" could both be true. Cancelling also reaches
  the live `Council` / `Fanout` and calls their `abort()`, instead of setting a
  flag and waiting out the node timeout.
- A subflow's child run id is recorded when the child starts, not when it
  finishes — which is to say, it is now recorded in the only window where
  cancelling the parent needs it.
- A workflow spec is validated before it runs: duplicate node ids, `next` and
  router targets naming nodes that do not exist, and negative retry or visit
  bounds are refused up front instead of failing halfway through.
- A contract with no recognised checks is refused. It used to normalise to
  nothing, leaving the run with no contract at all — so a caller who asked to be
  checked was told nothing had checked it, and never saw why.
- Acceptance checks have a timeout. The predecessor pipeline had none, so a
  wedged `npm test` hung a build indefinitely. A check that overruns is killed —
  its whole process group, with SIGKILL — and recorded as failed.
- `steps[].required` is honoured. The field was declared on the old step list and
  never read, so every step was fatal.
- Autoloop's per-iteration `diff.patch` includes files the Coder created. It was
  captured with a bare `git diff`, which lists tracked modifications only, while
  the `git add -A` two lines later committed the new files anyway — so the
  Reviewer audited a picture that structurally could not show them. `files_changed`
  is also taken from git unconditionally; it previously preferred the Coder's own
  claim despite the comment above it saying otherwise.
- `on_target_hit` fires. The push-policy key was declared, defaulted, and
  whitelisted for runtime updates with zero firing sites anywhere — autoloop had
  four ways to notice it was failing and none to notice it had succeeded. A
  passing contract is the signal.
- A `setTimeout` in the ultrareview error path was missing `.unref()`, holding
  the event loop open for 30 minutes after a fan-out that failed to start.
- A node that overran its timeout reported the whole run as `cancelled` rather
  than `failed`, because the timeout and a user cancel shared one signal.

### Execution guarantees

These describe how the new subsystem behaves. Nothing here is an advisory about
an earlier release: the run kernel, its spec files and its per-agent adapters are
all new in this version, so none of these paths exist in 5.x or before.

- **A read-only mode is read-only all the way down.** `ultrareview` builds a
  bespoke prompt and `permissionMode: 'plan'` for each reviewer, and the fan-out
  spec now mirrors the legacy shape field for field so every one of them reaches
  the session. The synthesis pass is held to the same rule: it shares the project
  directory, so a writable synthesiser would undo the read-only agents one step
  later. Asserted by driving a fake session that writes a file whenever its
  permission mode allows it — "was the flag forwarded" is not the question, "did
  the agent get to write" is.
- **Custom-engine credentials never reach disk.** `CustomEngineConfig.env` is for
  environment variables, tokens included. They travel through an in-memory side
  channel that is not part of the checkpoint, and the spec is scrubbed on the way
  out as a second line, so a future field cannot leak by omission. A resume in
  another process is given them again by name — see the secret references above —
  rather than reading them back.
- **One owner per run, and one way to write.** Executing a run means holding a
  `RunGuard`, which names the run's `incarnationId`, the owning kernel's
  `ownerId`, that owner's `acquisitionId`, and a `fence`. Without it, two
  processes each execute a run's nodes — every side effect twice, two writers to
  one checkpoint, one event log interleaving two timelines.

  It is a capability, not a convention:
  - **`commit(guard, batch)` is the only way to change anything durable.**
    Checkpoints, events and node artifacts all go through it, inside one `O_EXCL`
    critical section that verifies the guard first, and the raw writers are no
    longer exported — so there is no path around it. The rule previously lived in
    a comment while the engine wrote checkpoints directly from `start`, `resume`,
    `publish`, `setChild` and the whole result-absorbing path, and a rule
    enforced by a comment is not a rule.
  - **A batch lands whole.** It is staged in a scratch directory and published by
    one atomic directory rename, which is the commit point; what follows is
    replayable application of an already-committed transaction, finished by the
    next reader if the owner died in between. Application is idempotent — the
    manifest records the event log's length from before the batch, so recovery
    truncates and re-appends instead of duplicating. Before this, `committed`
    meant "most of it was attempted": the event append swallowed its own errors,
    so a finished checkpoint could land with its events silently dropped, and a
    batch that failed partway left behind the artifacts it had already written.
  - **Creating a run and claiming it are one step.** The run directory is made
    with a non-recursive `mkdir`, which _is_ the claim. Asking `runExists()` and
    then creating with `{ recursive: true }` is a check-then-write race, and it
    lost routinely: two processes creating the same id 80 times both "succeeded"
    76 times, leaving one workflow executing under another's `spec.json`, or a
    lease belonging to an incarnation that had already been overwritten.
  - **The lock's wait is bounded on every path.** Two of the retry paths out of
    the acquisition loop continued past the deadline check without yielding, so a
    lock that could neither be taken nor broken became a hot loop with no exit —
    not a failure, not a return, just a burnt core. The deadline is checked once
    per iteration now, before anything can continue past it. Found by running the
    suite on CI for the first time, where it presented as a job that went silent
    for fourteen minutes after finishing a test file.
  - **Contention is not a takeover.** `commit` reports `committed`, `superseded`
    or `blocked`, and only `superseded` is permanent. The lock waits briefly
    rather than failing on sight, and an owner that still cannot write stops
    _and hands its claim back_ — because a live local pid is never judged stale,
    so a lease left behind by a stopped run could never be taken over and the run
    was lost for good. One boolean for both failures is what let a millisecond of
    contention wedge a run permanently.
  - **Copy-on-write.** A change is applied to a clone, committed, and adopted
    only if the disk accepted it. A superseded owner therefore does not merely
    fail to persist: the record it hands back to its own caller stops advancing
    too. Refusing the write while returning a record that says `completed`, with
    the output, the cost and a passing verdict on it, is the same claim one layer
    up — and the record is what callers read.
  - **A deleted run id is a new run.** The fence lives in `incarnation.json`,
    which survives releasing the lease (so the counter never restarts while the
    run exists) and dies with the run directory (so the next run under the same
    id gets a fresh random incarnation). Without that, deleting a run and reusing
    its id reset the fence to 1 and an abandoned attempt still holding fence 1
    became valid a second time — an ABA, and not a hypothetical one, because a
    timed-out attempt outlives its run by construction.
  - **Re-acquiring supersedes.** A second claim, even by the same owner, mints a
    new acquisition id and kills the previous guard.
  - **Owner identity is not the pid.** Two `RunKernel`s in one process — two
    SessionManagers is not exotic — share a pid, and treating that as
    re-entrancy let both execute the same run. Each kernel has its own owner id.
  - **Atomic acquisition.** The check and the write happen inside the lock,
    because read-then-write let two racers both conclude they had it.
  - **An independent heartbeat**, not only at checkpoints: a run executing one
    long node makes none, and must not look abandoned for it. On the same host a
    live pid is the authority and is never judged stale for going quiet.

  In-process, starting a run whose id is already live retires the previous run
  first — the same rule, applied where a lease cannot see.

  The UltraApp build queue takes an equivalent claim, with the same corrections
  applied to the same places: read-and-claim happens in one `O_EXCL` critical
  section (two processes starting with no state file both saw "free", and nothing
  wrote an owner until the first enqueue), the owner is an id of its own rather
  than a pid, **every** state write re-checks the claim inside the lock it writes
  in, and that check has the same three outcomes as the run store's. Checking
  only at construction was not ownership — the heartbeat is the same write, so a
  queue that had lapsed and been taken over would stamp itself back in as owner
  on its next persist, clobber the new owner's pending list and run its builds a
  second time. And answering "could not take the lock" with the same `false` as
  "I have been superseded" meant `enqueue` and dispatch carried on through it,
  running a build whose queue state on disk already named a different owner. A
  queue that finds it has been superseded stands down: it stops heartbeating,
  drops its pending list, and refuses `enqueue` and dispatch. A queue that merely
  cannot get the lock refuses the enqueue and re-tries the dispatch, bounded, and
  fails the build with the reason rather than starting it.

- Run ids are validated as a single path segment before any path is derived from
  them. They can be supplied by the caller — including through a tool call — and
  every path in the run store came from `path.join(root, runId)`, with delete
  implemented as a recursive `rmSync`. `../` in an id resolved outside the store,
  so `workflow_delete` could remove an unrelated directory. Reusing an existing
  run id is refused as well: overwriting `spec.json` discarded one run's
  definition while its event log kept growing, leaving a log describing two runs
  and a replay that reconstructed neither.
- A passing verdict no longer survives later edits to the tree it describes.
  Evidence records a digest of the working tree's **content** — HEAD, the full
  `git diff HEAD`, and the bytes of every untracked file — and a
  workspace-touching node running after the verdict causes it to be recomputed at
  the end of the run; if it moved, the outcome drops to `unverified` with the
  reason recorded. (The first attempt hashed `git status --porcelain`, which
  reports a file's _state_, not its bytes: a file already `M` before the checks
  and rewritten afterwards produced an identical digest, so the commonest case —
  an agent editing a file it had already edited — was exactly the one it missed.)
  The `solve` template's reviewer fan-out has moved ahead of the gate — it shared
  the project directory, so reviewers could edit a tree the verifier had already
  signed off while the run still reported `verified`.
- Agent nodes name their session per attempt. A timed-out attempt is abandoned
  rather than killed, and its teardown would otherwise stop the retry's session.
- Cancelling an autoloop run tears the loop down instead of leaving its three
  persistent agents running with their session names claimed — which surfaced
  much later, and far from its cause, as `session name already in use`.
- `autoloopResume` no longer hangs forever on a terminated run. `kernel.resume`
  left terminal runs untouched while the caller awaited a readiness signal that
  was never coming; resuming an autoloop now restarts it, and readiness is raced
  against the run ending.
- The `node:fs` mock in the SessionManager tests no-op'd **every** write in the
  process to keep two files out of the developer's home directory. It now names
  those two files and passes everything else through.

### Testing

- **`src/__tests__/invariants.test.ts`** drives the real public APIs through the
  real kernel, the real node executors and the real `Council` / `Fanout`, with a
  fake engine session as the only seam. No mode assertion in it replaces a node
  executor.

  This exists because the alternative failed. Every other mode test replaces the
  executor and asserts on the spec that reached it, which proves the spec's shape
  and nothing about what ran: that is how a read-only review that could write,
  and a credential written to disk, both shipped with the whole suite green. The
  harness asserts what the runtime actually did — each legacy field arriving at
  the session, a reviewer being unable to write (the fake writes a file whenever
  its permission mode allows it), no secret in any run file, cancel never
  yielding `completed`, a verdict expiring when an already-dirty file changes
  again, and — with a real child process and a real `SIGKILL` — recovery that
  re-runs only the node that was in flight, with a second owner refused.

  Its ownership section is written as races rather than as descriptions of
  races, because the earlier version's names were stronger than its coverage.
  UltraApp's pipeline gets the two assertions the move was made for: the build
  is listed in the run store as a workflow with per-stage node records and a
  build evidence bundle, and a build whose checkpoint says it died after the
  council is resumed without running the council a second time.

  Two real processes create the same forty run ids at the same instant and the
  assertion is that no id was created by both and every id was created by one.
  A real other process holds the lock file while a run tries to write, briefly in
  one test (the run must get through) and past the wait in another (the run must
  stop _and_ give the claim back, so a second kernel can resume it). A batch that
  cannot be staged leaves no artifact, no event and no checkpoint behind, and a
  transaction committed but not applied is finished by the next reader without
  duplicating its events. And an ultraapp queue that hits the lock while a new
  owner is inside it runs nothing.
  Two real processes wait for the same instant and then contend for a claim for a
  fixed window, so neither can win by outliving the other, and the assertion is
  that exactly one ever holds it and exactly one ever commits. Two processes
  contend for an **empty** ultraapp queue — the state that actually broke, which
  a pre-seeded owner never reached — and the assertion is that exactly one build
  runs, not "at most one", which zero also satisfies. A superseded owner really
  attempts a commit, and a takeover is performed by the real acquisition path
  rather than by hand-writing its result. The fresh-process custom-engine resume
  runs `SessionManager.autoloopResume` in a process that never held the config,
  once without the reference and once with it, and asserts the reference is what
  changed the outcome. And the reused-run-id case fires the loser's late cleanup
  while the winner's start is still in flight, rather than after it.

### Removed

- `listCouncilsFromDisk`, `appendAutoloopRegistry`, `upsertAutoloopRegistry`,
  `listAutoloopsFromRegistry`, `removeAutoloopFromRegistry` and the
  `AutoloopRegistryEntry` type. Cross-process listing is `listRuns()`.
- `RESULT_TTL_MS`, `ULTRAREVIEW_POLL_INTERVAL_MS` and `GIT_LOG_DEPTH` — the
  eviction, polling and magic-window constants have nothing left to configure.
- No tools were removed. All 69 previous tools keep their behaviour, and a caller
  that declares no contract sees the same completion semantics as 5.1.0.

## [5.1.0] - 2026-08-23

### Added

- **`engine: 'grok'` — xAI Grok Build.** `grok -p <msg> --output-format json` per send.
  Two things make it unlike the other one-shot engines. Its result object reports
  `total_cost_usd`, so the wrapper passes the engine's own spend straight through
  instead of multiplying tokens by a rate in `models.ts` — the run ledger and the
  `maxBudgetUsd` gate both read what xAI actually charged, and grok's two price
  tiers never have to be modelled. And it reports the model that answered, which
  the router-style engines do not. Conversation continuity is `--resume <sessionId>`,
  confirmed with a two-turn recall test; usage and cost are per-turn, checked by
  resuming and reading turn 2 rather than assumed. `sandboxMode: 'read-only'` is
  **refused**, not approximated: grok's plan mode is model-cooperative and its deny
  rules have not been through the adversarial matrix, so a read-only session throws
  rather than running writable under a read-only label.
- `grok-4.6` in the model registry (500,000-token window, base tier $2/$0.50/$6),
  registered for the context window and an indicative breakdown — not to price turns.

### Changed

- Every reference doc that enumerated engines now lists `grok` and drops `cursor`
  from the offered set — `tools.md`'s `engine` parameter, `sessions.md`, `cli.md`,
  `observability.md`, `openai-compat.md`, `autoloop.md`, `getting-started.md`, `acp.md`.
  Mentions of Cursor as an **MCP or ACP host** are unchanged; that is a different role.
  While there, `autoloop.md` no longer claims Cursor and OpenCode lack native multi-turn
  conversation — both resume by id, and `engineHasNativeConversation` has said so since
  4.12.2.

- **`engine: 'cursor'` is now legacy**, the same treatment `gemini` has: the wrapper
  still works and existing callers are not broken, but it is no longer a documented
  option, is not version-tracked, and gets no new work. Note what this is not —
  Cursor has not been discontinued; Anysphere was acquired by SpaceX (closed
  2026-08-15) and the CLI has shipped since. What pushed it out of the tracked set is
  that Cursor never reports which model actually ran (its init event says
  `"model": "Auto"`), so every cost row is attributed to a hardcoded proxy rate.

### Fixed

- **The `cursor` engine resolved its binary as the bare name `agent`, which is no
  longer unambiguous.** xAI's Grok installer symlinks `agent` to its own binary, so on
  a machine with both, a Cursor session spawned Grok and failed the turn with
  `error: unexpected argument '--force' found`. The wrapper now resolves
  `cursor-agent`, the name Cursor owns; `CURSOR_BIN` still overrides.

## [5.0.0] - 2026-08-19

### Breaking

- **`SessionStats.turnsSucceeded` is required, not optional.** Source-breaking
  for a TypeScript consumer that builds a `SessionStats` object of its own
  (implementing `ISession`, or a test double); runtime consumers reading the
  field are unaffected. Required on purpose: it makes `tsc` enumerate the four
  places in `src/` that own a stats object instead of leaving one silently
  `undefined`.

- **`BaseOneShotSession._recordTurnComplete()` now takes a required `ok`
  argument.** The class is exported, so the `protected` method is part of the
  published subclassing surface: an out-of-tree engine subclass calling it with
  no argument fails to compile, and in plain JS would record every turn as
  failed.

### Added

- **`turnsSucceeded` on `SessionStats` — `turns` never meant the turn
  succeeded.** It is incremented at ten sites that mean three different things:
  the `user` echo of a message going out before any result exists (`claude`, and
  a persistent `custom`), reaching process close whatever the outcome (the five
  `BaseOneShotSession` engines plus a one-shot `custom`), and a `turn/completed`
  notification that may itself report a non-completed status (`codex-app`). None
  of them is the reading its writer's name — `_recordTurnComplete()` — invites.

  `turns` keeps its meaning and is now documented as "turns that reached the
  engine, whatever their outcome". `turnsSucceeded` counts only the ones the
  engine reported as successful, and the predicate is the engine's own terminal
  verdict rather than the exit code: `codex` fails a turn that emits
  `turn.failed` while exiting 0, `agy` requires `SUCCESS` _and_ a zero exit,
  `gemini` succeeds on exit 53 (its turn limit resolves), `codex-app` requires
  `status: 'completed'`, and `opencode` refuses a turn on purpose when read-only
  enforcement did not load. On the one-shot engines the counter and that turn's
  `stop_reason` come from one expression, so they cannot disagree; `gemini` and
  `codex-app` keep their own `stop_reason` mapping (`turn_limit`, `interrupted`)
  and the counter is the stricter of the two.

  **`turns` is not one-per-send on every engine, so the difference between the
  two counters is the failure count on the one-shot engines only.** On `claude`
  and a persistent `custom`, `turns` counts `user` events and the CLI emits one
  per tool-result batch as well as the prompt echo — a send that used eight tools
  counts nine. `turnsSucceeded` _is_ one-per-send everywhere, so compare it
  against sends there, not against `turns`. Measured against claude-code
  stream-json, not inferred.

  Exposed as `turns_succeeded` on `/v1/sessions` (openai-compat sessions) and in
  `health().details`.

- Registry entries for `claude-mythos-5` (Fable 5 parity) and for the 4.5
  generation, `claude-sonnet-4-5` and `claude-opus-4-5` — still served, and
  200,000-token models, so leaving them out measured them against a 1M
  denominator.

- **`clawo runs` printed a bare `error:` label for a failed turn that carried no
  error text.** Since the ledger's `ok` reads the session's `turnsSucceeded`
  counter, a turn the engine declined to count as succeeded — an interrupted
  `codex-app` turn, a non-SUCCESS `agy` turn — resolves without throwing, so
  `ok` is `false` while `error` is absent. Those rows now read `not counted as
succeeded`, and `observability.md` says that `error` is not guaranteed on a
  failed row.

### Fixed

- **A turn the engine itself reported as failed could be recorded as successful
  work in the run ledger.** The row's `ok` was "nothing was thrown", which is a
  weaker statement than the engine's own verdict, and three cases resolved
  cleanly while having failed: `agy` exiting 0 with a non-SUCCESS status, a
  `codex-app` turn cancelled through `interrupt()` (its `turn/completed` reports
  `status: 'interrupted'`), and a `claude` or persistent `custom` CLI that dies
  mid-turn and resolves with `stop_reason: 'process_exit'`. `ok` now reads the
  session's own counter — the row is successful when `turnsSucceeded` moved — so
  the ledger and `/v1/sessions` cannot disagree about the same turn. When the
  counter cannot be read at all (a `getStats()` that throws), it falls back to
  the old meaning rather than reporting a telemetry failure as a turn failure.

  The cost of a failed turn still counts against `maxBudgetUsd`: that gate reads
  `costUsd` and has never distinguished successful from failed work. What changes
  is only that the row records the outcome honestly.

- **`codex-app` counted an interrupted turn as a completed one.** The engine's
  `TurnStatus` is `completed | interrupted | failed | inProgress`, and
  `interrupt()` on that session produces `interrupted` on purpose, so testing for
  the absence of `failed` treated a cancellation as a success.

- **`agy` could report `SUCCESS` and still exit non-zero, and a failure it had
  already reported could be erased by a later `SUCCESS` in the same turn.** The
  status is now recorded sticky-on-failure and the exit code stays in the
  outcome expression, so a turn whose promise rejects is never counted as one
  that succeeded.

- **Claude Sonnet 5 was priced 50% too high.** The registry carried $3/$15 per
  Mtok on purpose: $2/$10 had been announced as introductory pricing through
  2026-08-31, and pricing the scheduled rate avoided under-reporting. Anthropic
  has since made $2/$10 the standard price and cancelled the September increase,
  so the entry now over-reported every Sonnet turn — including through the
  `maxBudgetUsd` gate, which trips on these numbers, and `sonnet` is the alias
  the CLI itself defaults to. Now $2/$10 with a $0.20 cache read.
- **`gpt-5.6` was unregistered** and fell back to Sonnet pricing and a 200,000
  context window, over-reporting `contextPercent` by 5.25x. It is a documented
  model (1,050,000 window, $5/$0.50/$30 — identical to `gpt-5.6-sol`) and codex
  0.148.0 offers it. `gpt-5.6-pro` appears in the codex binary but has no
  model-docs page, so it stays unregistered rather than carry invented pricing.

## [4.14.1] - 2026-08-18

### Fixed

- **Antigravity sessions failed outright on agy 1.1.13, and the engine-agnostic
  reasoning-effort setting was never forwarded.** `agy models` now lists only
  effort-qualified slugs, and the CLI rejects an unsuffixed base slug that
  arrives without `--effort` — which is exactly what the adapter sent, so the
  two documented aliases (`agy-flash`, `agy-pro`) could not start a turn at all.
  Session defaults and per-turn overrides are now forwarded as `--effort`. agy
  accepts only `low`, `medium` and `high`, so the shared `max`/`xhigh` aliases
  clamp to `high`; `auto` resolves an unsuffixed slug to `high`; an
  already-qualified `-low`/`-medium`/`-high` slug keeps its own effort; and a
  conflicting per-turn override strips the suffix before passing the new effort,
  avoiding agy's model/effort conflict error. Thanks to @metahacker (#82).

  Note that agy models do not all expose the same tiers — `gemini-3.1-pro`
  offers `low` and `high` only — so an effort a model lacks is refused by agy
  rather than silently substituted.

- **An `agy` turn that agy itself rejected surfaced as `Antigravity exited with
code 1`.** agy reports a rejected invocation as a stream-json `result` event
  carrying `error` and prints nothing on stderr, so the specific message — which
  names the values it will accept — was discarded. It is now surfaced as the
  turn's error, including when agy exits 0 while reporting one.

## [4.14.0] - 2026-08-18

### Added

- **Run ledger — a durable, cross-engine record of every turn.** Each completed
  turn appends one JSON line to `~/.claw-orchestrator/runs/YYYY-MM-DD.jsonl`
  (override with `CLAWO_RUNS_DIR`): session, engine, model, cwd, turn index,
  per-turn token/cost/tool deltas, duration, success, error text, and the
  council / fanout / autoloop id it belonged to. Until now cost and token
  counts lived only in memory and per-session history was capped and evicted,
  so nothing survived a restart. Writes are best-effort — a ledger failure is
  logged and swallowed, never allowed to break the turn it describes.
- **`clawo runs`** — query the ledger from the CLI:
  `clawo runs [--since 30m|24h|7d|<ISO>] [--session <name>] [--engine <engine>]
[--parent <run id>] [-n <limit>] [--json]`. Also exposed as `GET /runs`
  (query string or JSON body) and `manager.getRunLedger()`, both returning rows
  plus a summary with a per-engine cost breakdown.
- **Dashboard 24-hour spend indicator**, fed by the same endpoint.
- `session_list` / `GET /session/list` now report `costUsd`, `budgetUsd` and
  `budgetExhausted`, so a session that has stopped accepting turns shows why.
- `SessionStats.tokensEstimated` marks turns whose token counts came from
  `estimateTokens()` because the engine reported no usage. The ledger carries
  the flag per row and `clawo runs` marks those costs with a trailing `~`, so an
  estimate is never presented as a measurement.
- New reference doc `skills/references/observability.md` covering the row
  schema, the query surfaces, spend-cap semantics, and which engines report real
  usage versus estimating it.

### Fixed

- **`maxBudgetUsd` was silently ignored on every engine except Claude Code.**
  The option is documented as "Max API spend (USD)" on `session_start`, and
  council and fanout pass it to each agent, but the only thing it ever did was
  append `--max-budget-usd` to the `claude` CLI — a council of Codex agents ran
  with no cap at all. The cap is now enforced in `SessionManager`, which every
  engine passes through: once a session's cumulative cost reaches it, further
  sends are refused with a typed `BudgetExceededError` carrying session, engine,
  spend and cap, before the engine is spawned. Claude Code still receives the
  flag as well, since an in-CLI stop happens earlier and costs less. Note that
  on engines that estimate token counts the cap is best-effort — see
  `observability.md`.

- **Claude engine sessions failed with `Invalid API key` when the host process
  carried a proxy-scoped `ANTHROPIC_API_KEY`.** The spawn environment inherits
  `process.env`, so a key meant for a local proxy leaked into `claude` child
  processes that had no `baseUrl` configured; the CLI prefers such a key over its
  own subscription login and sends it to the official API, which rejects it. The
  key is now dropped from the child environment when it does not use the
  official `sk-ant-` format and neither the session `baseUrl` option nor an
  ambient `ANTHROPIC_BASE_URL` is set. Official-format keys and sessions that
  explicitly target a proxy are unaffected.

## [4.13.2] - 2026-08-17

### Fixed

- **Six `autoloop_*` tools were registered but never declared in
  `openclaw.plugin.json`.** `autoloop_start`, `autoloop_chat`, `autoloop_status`,
  `autoloop_list`, `autoloop_reset_agent` and `autoloop_stop` have been missing from
  the manifest since autoloop shipped, so a host that reads the declared contract
  rather than the runtime registration never saw them. The manifest now declares all
  69 registered tools.

- **The tool count disagreed with itself in three places** — 69 actually registered,
  65 in README.md and SKILL.md, 63 in CLAUDE.md and the manifest. All now say 69.

### Added

- A parity test between `openclaw.plugin.json` and the tools the plugin actually
  registers, plus a duplicate-name check. The manifest is maintained by hand
  alongside the code that registers tools, so it drifts silently; the test names the
  offending tool instead of reporting a count mismatch. Verified to fail when a tool
  is removed from the manifest.

### Changed

- New README banner: an architecture diagram of the real system — entrypoints,
  session layer, engines, orchestration — replacing the previous one, which still
  advertised the retired Gemini engine and omitted Antigravity and OpenCode.

## [4.13.1] - 2026-08-17

Driving 4.13.0 from a real editor turned up one thing the protocol alone could not
tell us, so this corrects both the behaviour and a documentation claim.

### Added

- **A slash command per session mode** — `/single`, `/council`, `/ultraplan`,
  `/ultrareview` — advertised through `available_commands_update` when the session
  opens. Text after the command runs in that mode straight away, so
  `/council fix the failing test` is one step rather than three.

  This exists because **whether a client renders a mode picker is up to the client**.
  ACP defines `modes` on `session/new` and `session/set_mode`, but the VS Code ACP
  extension (0.2.0, measured) renders config options and not modes — without a
  command surface the orchestration modes were simply unreachable there. The docs
  previously stated the client "renders it as a picker"; that was inferred from the
  protocol, not observed, and is now corrected.

### Fixed

- Resolving a parked council restored an **empty** command list, which wiped the mode
  commands along with the gate commands and left the client with no way back to any
  mode. It now restores the mode commands.
- `/single <task>` (and any mode command carrying text) passed the raw line, slash
  command included, to the engine. The command is now stripped.

### Verified in an editor

4.13.0 and this release were driven from VS Code with the ACP Client extension 0.2.0:
the agent appears in the agents list beside GitHub Copilot, Claude Code and Codex CLI,
connects, renders the engine-grouped model dropdown and the permission selector, and
answered a prompt about a workspace file with its tool calls shown as collapsible
entries. Closing the editor also confirmed the server exits on client disconnect
rather than lingering.

## [4.13.0] - 2026-08-17

MCP gives tools _to_ an agent; ACP makes you _be_ the agent. Every agent in the
Agent Client Protocol ecosystem is a single agent — this one is a fleet.

### Added

- **`clawo acp` — run the orchestrator as an Agent Client Protocol agent.** Speaks
  ACP over JSON-RPC stdio, so Zed, JetBrains, Neovim, Emacs and the VS Code ACP
  extension can drive it as their coding agent, as can `dsh` through its
  `subagent-acp` provider (which takes an arbitrary command, so no plugin code is
  needed either side). Also available as the `clawo-acp` binary. Built against
  **stable ACP v1** (`@agentclientprotocol/sdk`, pinned `1.3.0`); ACP v2 is a draft
  whose wire protocol may change incompatibly in any SDK release, so it is not used.

- **A model selector that spans engines.** `session/new` returns a `category:"model"`
  config option whose values are grouped by engine and built from the shared registry,
  so one dropdown in the editor holds Claude, Codex and Cursor models at once and
  changing it switches engine mid-session — verified by switching a live session from
  `claude-sonnet-4-6` to `gpt-5.5` and getting the answer back from Codex. The sunset
  `gemini` engine is omitted; `opencode` has no entries because its models are
  open-ended `provider/model` strings with nothing to enumerate.

- **Session modes carry the orchestration.** `single` · `council` · `ultraplan` ·
  `ultrareview` are advertised and switchable, and each dispatches:
  - `council` runs several engines in isolated git worktrees. Each agent becomes a
    `tool_call` the client can collapse, each round emits a `plan`, and the synthesis
    arrives as text. Agent deltas are buffered per agent onto that agent's
    `tool_call_update` rather than streamed into the text channel — several agents
    speak at once, and a consumer that reads only text would receive them interleaved
    into one unreadable blob. Defaults are far below the library's own (two agents on
    distinct engines, three rounds, against three agents and fifteen rounds), because
    a client is waiting; even so, a measured two-round run took ~9 minutes.
  - Consensus **parks** the run rather than finishing it, so the turn ends at the gate
    and `/council_accept` and `/council_reject <feedback>` are advertised through
    `available_commands_update`. Any other prompt while parked is refused, so a second
    run cannot start over the same worktrees.
  - `ultraplan` and `ultrareview` are poll-only upstream, so progress is reported as
    thought chunks and the result arrives as both a `plan` update and text.

- `usage_update` reports context occupancy and **cumulative cross-engine cost** — the
  number worth showing here, since a session that switched engines mid-way has spent on
  both and no single-engine agent can report it.

### Fixed

- **A stdio-protocol host could corrupt its own frames.** `SessionManager` was
  constructed without a logger in the plugin entry, so it fell back to the console
  logger, whose `info`/`debug` write to **stdout** — the channel `clawo-mcp` reserves
  for MCP frames. The host's logger is now passed through.

### Known limitations

- `session/cancel` settles the turn immediately, but the session layer has no mid-turn
  cancel: the underlying session is destroyed and recreated, so partial work in that
  turn is lost.
- `session/request_permission` is not implemented. Permission resolves once into engine
  CLI flags at session start and nothing can surface a mid-turn request, so the choice
  is offered as a session config option instead.
- `loadSession` is advertised as `false`; ACP-level resume is not wired to the engines'
  own resume handles yet.
- Ultraplan has no abort path upstream, so cancelling it abandons the poll rather than
  stopping the work.
- `/council_accept` and `/council_reject` are covered by unit tests against a fake
  manager but have not been exercised against a live parked council.

## [4.12.2] - 2026-08-17

A regression introduced in 4.12.0 and present in 4.12.1: a turn that reset the
conversation reached the engine without the caller's system prompt. Reported in
[#79](https://github.com/Enderfga/claw-orchestrator/issues/79).

### Fixed

- **openai-compat: a reset turn silently lost the system prompt.**
  `threadHasHistory` is resolved before message extraction, from the session that
  exists at that moment. A reset then stops that session and starts a new one, but
  the value was never recomputed — so on that turn the bridge concluded the prompt
  was already in the transcript while the engine had a brand new thread holding
  nothing, and answered 200 with no identity and no workspace context. The gate now
  carries the `!needsCreate` term the tool-schema gate has had since 4.11.0: a turn
  that creates a conversation always sends the prompt, a genuine resume still skips
  it. Affects `codex`, `codex-app`, `agy`, `cursor` and `opencode`; `claude` was
  never affected, as it receives the prompt through the session config. It matters
  beyond hand-set headers — a proxy that retries by setting `X-Session-Reset: 1`
  hits it on the first retry after any live turn.

- **`cursor` and `opencode` claimed a live conversation they might not have.**
  4.12.0 moved them to the native-conversation side of the bridge without giving
  them a case in `nativeThreadIsLive()`, so they fell through to its `default:
true` — the "session is in the manager's map" signal that predicate exists to
  replace. A session whose first turn died before the engine announced an id was
  then indistinguishable from a healthy one, and lost the caller's system prompt
  and tool schemas on every subsequent turn rather than just once. Both engines
  already capture an id; those ids are now surfaced on `SessionStats`
  (`cursorChatId`, `opencodeSessionId`) and checked.

### Added

- First unit coverage for `handleChatCompletion`. It had none, which is how the
  above shipped: the validation for 4.12.0 exercised a multi-hop tool
  continuation, and a tool continuation returns from message extraction before the
  reset header is ever read, so the recreate path was never run.

## [4.12.1] - 2026-08-15

Codex's token usage was being read as if it were per-turn. It is cumulative, so
every number derived from it — session cost, context occupancy, and the
auto-compaction gate that depends on it — was wrong. Reported in
[#75](https://github.com/Enderfga/claw-orchestrator/issues/75).

### Fixed

- **Codex session cost was overstated, without bound.** `turn.completed.usage`
  reports totals for the whole thread, not the turn, and the wrapper added each
  one to a running sum — a sum of running totals. With a steady prompt of size P,
  N turns reported `P*N*(N+1)/2` against a true `P*N`, so the error grew with
  every turn: 2x at three turns, 3.5x at six. Measured against codex 0.147.0,
  which reports `input_tokens` 13,856 → 27,727 → 41,613 for three identical
  trivial turns, each value matching `total_token_usage` in that thread's rollout
  file exactly. The totals are now assigned, as the app-server wrapper has always
  done.

- **`contextPercent` measured neither the thread nor the window, on either codex
  engine.** The numerator inherited the cumulative reading above, which can only
  climb — so the figure was monotonic by construction and pinned at 100 on a long
  session, regardless of how full the context actually was. The denominator was
  the model's published window from the registry (1,050,000 for gpt-5.x) while
  codex enforces 258,400 and fails the request there. The two errors pull in
  opposite directions, so no correction factor could fix it. Both engines now
  divide the turn's own prompt — which for a thread-resuming engine is the live
  occupancy — by the limit codex reports: `exec` harvests `model_context_window`
  from the thread's rollout file, and `app-server` reads `last` and
  `modelContextWindow` straight off the `thread/tokenUsage/updated` notification
  it already received. Verified end to end against 0.147.0 on both engines, with
  the wrapper's figures checked against that thread's rollout after every turn.

- **Resuming a codex thread no longer reports a nearly-full context on its first
  send.** That first `turn.completed` carries a total covering turns this process
  never saw, which was read as one enormous prompt. The baseline is now seeded
  from the rollout, so the first turn measures its own prompt (verified: 6% where
  it previously read 22%). Best-effort throughout — an unreadable, absent or
  `--ephemeral` rollout falls back to the registry window and a zero baseline.

- **A one-shot engine that cannot compact now says so.** The auto-compaction gate
  calls `compact()` and discards the result, so on `codex`, `agy`, `cursor` and
  `opencode` the gate did nothing and left no trace: the thread grew until the
  CLI refused it, with nothing in the log explaining why. These sessions now emit
  one warning on their log channel the first time compaction is requested.

### Changed

- Codex tested version → 0.147.0. Re-ran the read-only probe matrix on it (direct
  write, shell redirect, delegate-to-subagent, each repeated on a resumed turn):
  no writes, so the `-c sandbox_mode=` restatement from 4.10.1 still holds.

## [4.12.0] - 2026-08-14

Three engines were being driven as if they could not hold a conversation. They
all could; the wrappers just never used it.

### Added

- `crossSessionInbound` session option (Claude engine): `accept` / `hold` /
  `refuse`, setting how this session treats peer messages from other Claude Code
  sessions on the same machine. There is no CLI flag for this — it is a settings
  key, so it rides the existing `--settings` merge alongside `ultracode`. It is
  worth setting explicitly on an orchestrated session: with no value the CLI
  decides from the two sides' permission modes and holds when they differ, and an
  orchestrated session (`bypassPermissions` / `acceptEdits`) talking to a human's
  terminal (prompting) is exactly that case, so the message parks waiting for an
  approval in a terminal nobody is watching. Sessions started by the orchestrator
  do register as addressable peers and do receive messages — verified against
  2.1.232 by sending to a live one and getting a reply.

### Fixed

- **OpenCode and Cursor now continue their own conversation.** `opencode run`
  opens a new session unless `--session <id>` names one, and `agent -p` opens a
  new chat unless `--resume <chatId>` does — and both wrappers were already
  capturing that id off the event stream, then never passing it back. Every send
  was therefore an amnesiac first turn. Verified against opencode 1.18.18 and
  cursor 2026.08.11: before, turn 2 answers "you never asked me to remember
  anything"; after, it returns the word from turn 1. `--continue` is deliberately
  not used for either — it means "the most recent conversation on this machine",
  which collides between concurrent sessions.
- **`engineHasNativeConversation()` now counts `opencode` and `cursor`.** They sat
  on the amnesiac side of that predicate, which was never a property of the CLIs.
  While it lasted, the autoloop replayed a character-capped (therefore
  truncating) transcript to them every turn, and the openai-compat bridge re-sent
  the entire tool schema block, every tool result, and the system prompt every
  turn. Those three savings, added in 4.11.0 for codex/agy, now apply here too.
- **Antigravity reports real token usage.** agy grew `--output-format
stream-json`, whose `result` event carries input/output/cache-read tokens; the
  wrapper had been estimating ~4 chars per token from the message text, which
  under-counted a real turn by more than two orders of magnitude (a short prompt
  measured 27 estimated tokens against ~15k actual). Cost for this engine was a
  guess and is now measured. The conversation id also comes off the `init` event,
  so the log-file scrape is now only a fallback for a turn that dies before
  emitting anything, and a non-`SUCCESS` status is reflected in `stop_reason`.

- The upstream system prompt was prepended to the user message on every turn for
  every non-Claude engine. For engines that resume a conversation it is already in
  the transcript, so each hop added another full copy — 60k+ characters per hop for
  a large caller. It is now sent only when the conversation is not known to already
  hold it, using the same predicate as the tool reminder. That predicate also covers
  the `agy` case where a missing conversation id would otherwise mean silently
  starting fresh: without the id the full prompt is still sent.

- Tool results were re-serialized in full on every hop of a tool loop. On engines
  that resume a conversation the earlier results are already in the transcript, so
  each hop re-sent the whole history and the prompt grew quadratically: with a 30k
  character batch per round, hop 10 carried ~300k characters the engine had already
  seen. Results are now scoped to the round that answers the engine's latest
  assistant turn whenever the conversation is known to hold the rest — same
  predicate as the tool reminder. Sessions whose thread cannot be confirmed keep
  sending everything.

- The resume-turn tool reminder was gated on the session existing in the manager's
  map, which is not the same as the engine having created a conversation.
  `start()` does not spawn a process, the conversation id is only captured later
  (`codex` on `thread.started`, `agy` by harvesting the log after the first turn),
  and a send that fails before that point leaves the session in the map with no id.
  The next turn then sent a reminder referring to tools the engine had never
  received — no schemas, no identity, no history — and still answered 200. The gate
  now also requires the id to be present, so a conversation that was never created
  falls back to the full block. Behaviour is unchanged once a thread is live.

## [4.11.0] - 2026-08-04

### Fixed

- The openai-compat bridge prepended the full tool-schema block to every turn on
  any non-Claude engine. For engines that resume a thread (`codex`, `codex-app`,
  `agy`) that block stays in the transcript, so the prompt grew by the size of the
  whole schema set on each turn and long tool-use loops died with a context-window
  error. Resume turns now get a short reminder of the calling convention instead —
  at 54 tools that is ~450 characters in place of ~21,000. Engines that start
  fresh every send (`cursor`, `opencode`, `gemini`) still get the full block,
  because for them nothing persists. A newly created session always gets the full
  block, as does any request whose tool list changed (the tool list is part of the
  session key), and `OPENAI_COMPAT_TOOLS_PER_MESSAGE=1` still re-sends everything
  every turn. Reported with measurements in #74.
- `contextPercent` was hardcoded to `0` for every one-shot engine, so anything
  gating on it — including the bridge's auto-compaction — could never trigger, and
  a growing thread hard-failed instead of being compacted. It is now derived from
  the most recent turn's input tokens against the model's context window. The
  running `tokensIn` total is not usable for this: it sums every turn, so it climbs
  even for engines that start from an empty prompt each send.

### Added

- `engineHasNativeConversation(engine, customEngine?)` is now exported from
  `types.ts`, replacing a private copy in the autoloop dispatcher. It answers
  whether an engine carries conversation state itself, which decides who is
  responsible for re-sending per-turn context.

### Changed

- Tested engine versions: Claude Code 2.1.220 → 2.1.221, OpenCode 1.18.9 →
  1.18.13, Antigravity 1.1.8 → 1.1.10. Codex (0.146.0) and Cursor (2026.07.23)
  are unchanged. No wrapper changes were needed, and read-only enforcement was
  re-verified across all four engines on the full probe matrix.

## [4.10.1] - 2026-08-01

Weekly engine sweep. Two `sandboxMode: 'read-only'` guarantees did not hold and
now do. Both were found by broadening the adversarial probe set — one to a second
turn, one to prompts that ask the agent to delegate — and both are reproducible.

### Fixed

- **Codex read-only only covered the first turn.** `codex exec resume` rejects
  `--sandbox`, and the wrapper assumed the resumed thread inherited the policy
  from the first turn. It does not: against 0.146.0, a `read-only` session wrote
  to disk on turn 2 on every attempt. The mode is now restated as a
  `-c sandbox_mode="<mode>"` override on every resume, which the CLI does accept.
  Write-enabled sessions are unaffected.
- **OpenCode read-only could be escaped by delegating.** The generated
  `clawo-readonly` agent denied `edit` / `bash` / `external_directory`, but not
  `task` — so the agent handed the write to a subagent, which runs under the
  default writable agent. Prompts that asked for delegation wrote to disk on
  every attempt while direct-write prompts were correctly blocked, which is why
  earlier probes missed it. The agent now denies `task` and `webfetch` as well
  and drops those tools outright via its `tools` map. Claude and Cursor read-only
  were checked against the same delegation prompts and hold.

### Changed

- Tested engine versions: Codex 0.145.0 → 0.146.0, OpenCode 1.18.5 → 1.18.9,
  Antigravity 1.1.7 → 1.1.8. Claude Code (2.1.220) and Cursor (2026.07.23) are
  unchanged. No other wrapper changes were needed: every engine's flags, event
  schema and token fields are unchanged.

## [4.10.0] - 2026-07-25

Weekly engine sweep. Every version below was re-verified against the real binary,
including adversarial write attempts against each read-only mode.

### Added

- Registered `claude-opus-5` in the model registry, and pointed the `opus` alias at
  it to match what the Claude CLI's own `opus` alias resolves to. Sessions that use
  the alias already ran on Opus 5 — the CLI resolves it — but the registry attributed
  their cost and context window to Opus 4.8.

### Fixed

- Corrected context windows for the Anthropic models, which drive the context-used
  percentage reported for a session: `claude-opus-4-8`, `claude-opus-4-7`,
  `claude-opus-4-6` and `claude-sonnet-4-6` were all registered with a 200,000-token
  window and are 1,000,000. A session on any of them under-reported context use by
  5x. `claude-haiku-4-5` is unchanged at 200,000.

### Changed

- Tested engine versions: Claude Code 2.1.217 → 2.1.220, OpenCode 1.18.4 → 1.18.5,
  Antigravity 1.1.5 → 1.1.7, Cursor 2026.07.20 → 2026.07.23. Codex is unchanged at
  0.145.0. No wrapper changes were needed: every engine's flags, event schema and
  token fields are unchanged, and the read-only enforcement for Claude, Cursor and
  OpenCode still holds under adversarial write attempts.

## [4.9.2] - 2026-07-22

### Fixed

- Fixed two racy Ultraapp manager tests that could fail on a loaded machine. Both
  drained the build queue by polling the persisted run mode, then asserted on
  subscriber events; because the manager persists the mode before emitting the
  matching event, the loop could exit while the terminal event was still
  undelivered. They now wait for the event they assert on. Test-only change —
  no runtime behaviour is affected.

## [4.9.1] - 2026-07-22

Weekly engine sweep. Every version below was re-verified against the real binary,
including adversarial write attempts against each read-only mode.

### Fixed

- Corrected context windows in the model registry, which drives the context-used
  percentage reported for a session. Every GPT-5.6 tier is 1,050,000 (Luna was
  registered as 400,000); `gpt-5.5` 1,000,000 → 1,050,000; `gpt-5.4` 256,000 →
  1,050,000; `gpt-5.4-mini` 256,000 → 400,000; `gpt-5.4-nano` 128,000 → 400,000.
  Values now come from OpenAI's per-model documentation. Note that the Codex CLI
  ships a model config reporting 272,000 for these ids — that is the CLI's own
  cap and the long-context price breakpoint, not the model's context window, and
  is deliberately not mirrored here.

### Changed

- Tested engine versions: Claude Code 2.1.212 → 2.1.217, Codex 0.144.5 → 0.145.0,
  OpenCode 1.18.0 → 1.18.4, Antigravity 1.1.1 → 1.1.5, Cursor 2026.07.09 →
  2026.07.20. No wrapper changes were needed: every engine's flags, event schema
  and token fields are unchanged, and the read-only enforcement for Claude,
  Cursor and OpenCode still holds under adversarial write attempts.

## [4.9.0] - 2026-07-17

Weekly engine sweep. Every version below was re-verified against the real binary
rather than taken from release notes.

### Added

- `forwardSubagentText` session option (Claude engine) — passes `--forward-subagent-text`
  (CLI 2.1.211+) so a session that fans out to subagents surfaces their text and thinking
  in the output stream instead of going quiet until the subagent returns.

### Changed

- Tested engine versions: Claude Code 2.1.207 → 2.1.212, Codex 0.144.1 → 0.144.5,
  OpenCode 1.17.15 → 1.18.0. Antigravity (1.1.1) and Cursor (2026.07.09) unchanged.
  No wrapper changes were needed: OpenCode's JSON event schema, token fields, and
  agent-fallback message are unchanged across the 1.17 → 1.18 bump, and Codex's
  `exec --json` event schema and thread resume are unchanged across 0.144.x.

## [4.8.1] - 2026-07-12

Hardening pass after upgrading and re-verifying the OpenCode, Cursor, and Antigravity
CLIs against their real binaries (OpenCode 1.1.40 → 1.17.15, Cursor 2026.04.08 →
2026.07.09, Antigravity 1.1.1). Every read-only guarantee below was checked by
attempting an actual adversarial write against the installed CLI, not by trusting a
flag or the model's self-report.

### Fixed

- **Cursor read-only is now genuinely enforced.** `sandboxMode: 'read-only'` previously
  relied on `--mode plan`, which Cursor documents as steering "rather than enforcing
  permissions" — an adversarial prompt could still make edit-tool calls write files.
  Read-only Cursor sessions now run against a binding `.cursor/cli.json` deny config
  (`Write`/`Edit`/`Shell` denied), which was verified to hold even under `--force` and
  even against a repository that ships a permissive config of its own. The config lives
  in an isolated temp dir used as the process cwd (with `--workspace` pointing at the
  real project), so the user's repository is never modified. Read/grep/search still work.
- **Cursor tool-call metrics restored.** Cursor 2026.05+ emits `tool_call`
  (`subtype: started|completed`) instead of the older `tool_use`/`tool_result` pair, so
  `toolCalls`/`toolErrors` had silently stopped incrementing. Both event shapes are now
  handled. Token accounting and assistant-text extraction were unaffected (schema
  re-verified field-by-field).
- **OpenCode read-only fails closed.** If the injected `clawo-readonly` enforcement agent
  fails to load, OpenCode 1.17.15 prints a warning and silently runs the default,
  _writable_ agent. A read-only session now detects that fallback and refuses the turn
  rather than returning output produced without its sandbox.

### Changed

- Tested-engine pins updated to Cursor Agent **2026.07.09-a3815c0** and OpenCode
  **1.17.15**. OpenCode's `run --format json` event schema, token field path
  (`step_finish.part.tokens`), and agent-permission config were diffed at both tags and
  are unchanged; Antigravity 1.1.1's conversation-resume log line and all wrapper flags
  were re-verified end-to-end. No wrapper change was required for OpenCode or Antigravity.

## [4.8.0] - 2026-07-12

### Added

- **Per-role Autoloop engines** (closes #72). Planner, Coder, and Reviewer can independently use any built-in engine; a custom engine may additionally be supplied by a local caller. Existing runs keep the Claude defaults (`opus` for Planner, `sonnet` for Coder/Reviewer); non-Claude roles use their engine's default model when no model is supplied. Planner `spawn_subagents` can override Coder/Reviewer engine and model without accepting custom configuration data.
- **Conversation replay for engines without native multi-turn.** Claude (persistent process), Codex (thread resume) and Antigravity (`--conversation`) carry context themselves; Gemini, Cursor, OpenCode and one-shot custom engines spawn a fresh process per send, so the dispatcher now replays the role's transcript in-band (`<conversation_history>`, oldest turns dropped past a character budget). Without this a non-Claude Planner forgot the plan it had just proposed on every turn.
- **`sandboxMode: 'read-only'` is now enforced on every engine that accepts it**, not just Codex: Claude maps it to plan mode, Gemini to `--approval-mode plan` **plus an admin policy denying `exit_plan_mode`** (plan mode alone is model-cooperative and can be escaped), Antigravity/Cursor to their plan modes, and OpenCode to a generated `clawo-readonly` agent whose permissions deny `edit`/`bash`/`external_directory` (its built-in `plan` agent is a user-overridable preset that denies neither). A custom engine that cannot express read-only now refuses to start rather than silently running write-enabled.

### Changed

- Built-in non-Claude Autoloop roles receive their role protocol in-band. Non-Claude Planners start in their engine's read-only/plan mode.
- Autoloop registry entries retain each role's effective engine/model selection, including successful `spawn_subagents` overrides, and are now written as an upsert — a run keeps one row instead of accumulating one per start, spawn and resume.
- `spawn_subagents` rejects engine/model changes after the corresponding session starts, rolls back a newly started Coder if Reviewer startup fails, and drops a prior model when switching to a different engine without an explicit replacement. If a rollback stop fails, the role stays marked as started so a later engine change is rejected rather than silently reusing the old engine's process.
- Invalid role engines, malformed or missing custom configurations, reserved session-name collisions, and failed Planner startup fail explicitly without leaving a half-created run. Deleting a run whose Planner is still starting is now rejected instead of orphaning the session. HTTP surfaces every custom-engine config complaint as a 400 rather than a 500.
- Codex sessions persist the real thread ID, so resumed Codex Planners retain their conversation instead of starting a fresh thread.
- Tested-engine pins updated to Claude Code **2.1.207**, Codex **0.144.1**, Gemini **0.43.0**, Antigravity **1.1.1**, Cursor Agent **2026.04.08-a41fba1**, and OpenCode **1.1.40**.

### Notes

- **Custom engines are local-only by design.** A custom engine names an executable to spawn (plus argv and env), so it may only be configured by a local caller — the MCP tool or the `SessionManager` API. The HTTP API (`POST /autoloop/new`, `POST /autoloop/<id>/resume`) accepts built-in engines only and rejects a `*_custom_engine` body field with a 400. The embedded server is often reverse-tunnelled and its token is a monitoring credential; it is not a channel for choosing what binary the host runs.

## [4.7.0] - 2026-07-10

### Added

- **First-class Google Antigravity engine (`engine: 'agy'`).** Wraps the `agy` CLI —
  Google's successor to Gemini CLI (consumer Gemini CLI tiers stopped serving
  2026-06-18) — as a built-in one-shot engine, replacing the custom-engine recipe.
  Beyond the recipe it adds: **conversation continuity** (agy logs
  `Created conversation <uuid>`; the engine passes a private `--log-file`, harvests
  the ID after the first turn, and resumes with `--conversation <id>` — seedable via
  `resumeSessionId`, exposed as `stats.agyConversationId`), **timeout coherence**
  (`--print-timeout` derived from the send timeout), permission-mode mapping
  (`bypassPermissions` → `--dangerously-skip-permissions`, `default` → `--sandbox`),
  stderr secret redaction, and per-session log cleanup. Output is plain text (agy
  has no structured output mode as of 1.0.16), so token counts are estimated.
  New registry models: `gemini-3.5-flash` (alias `agy-flash`) and `gemini-3.1-pro`
  (alias `agy-pro`); agy-proxied Claude/GPT-OSS models pass through unregistered.
  Behavior change: bare `gemini-3.5-flash` / `gemini-3.1-pro` now route to
  `engine: 'agy'` and require the `agy` binary; use the preview Gemini CLI slugs
  (`gemini-3-flash-preview`, `gemini-3.1-pro-preview`) for the `gemini` engine.
  Unknown model slugs silently fall back to agy's default (verified on 1.0.16).
  `AGY_BIN` env var overrides the binary. Verified against `agy` 1.0.16, including
  a live two-turn resume test.

- **`manual` permission mode** accepted everywhere `permissionMode` is (Claude Code CLI
  2.1.200 renamed the `default` mode to `manual`; both are accepted and equivalent).
  The agy and gemini engines map `manual` like `default` (→ `--sandbox`).
- **GPT-5.6 family registered** (limited preview, API/Codex only): `gpt-5.6-sol`
  ($5/$30 per Mtok, 1M context), `gpt-5.6-terra` ($2.50/$15, 1M), `gpt-5.6-luna`
  ($1/$6, 400K) — official OpenAI pricing-page ids and rates. The Codex default
  stays `gpt-5.5`: ChatGPT-account Codex auth does not serve GPT-5.6 (the API
  rejects it for that auth type), so 5.6 is opt-in via `model`.

### Changed

- **stderr secret redaction unified across engines** (`src/sanitize.ts`). The claude,
  gemini, cursor, opencode, custom, and agy engines now share one sanitizer whose
  patterns are the union of the previous per-engine copies (Bearer tokens incl.
  dotted `ya29.*`, `sk-*` keys, `api_key` assignments, and any `*_KEY=` / `*_TOKEN=` /
  `*_SECRET=` env var) — strictly broader redaction for every engine.
- Tested-engine pins updated to Claude Code **2.1.206** and Codex **0.143.0**. Both
  ranges since the last pins are reliability/TUI work that does not touch our
  invocation flags or output schemas; Codex `-c model_reasoning_effort=max` was
  re-tested against 0.143.0 and is still rejected for gpt-5.5 (0.143's first-class
  `max` applies to Bedrock GPT-5.6 models only), so the `max`→`xhigh` mapping stays.

### Removed

- `delegate` removed from `PermissionMode` and the tool schemas: current Claude Code
  CLIs reject it at spawn (verified against 2.1.206), so it could only produce a
  session that fails to start.

## [4.6.0] - 2026-07-03

### Added

- **Claude Fable 5** registered in the model registry (`src/models.ts`): the first Claude 5-family
  model, in a tier above Opus. Standard $10/$50-per-Mtok pricing (cache read $1.00), full 1M-token
  context at standard rates (no long-context surcharge). New `fable` alias resolves to it. (Claude
  Mythos 5 is the same model at the same price but limited-availability, so it is not listed;
  `mythos`-named model strings are still routed to Anthropic.)

### Changed

- Anthropic-model detection heuristics (`isClaudeModel`, `resolveProvider` fallback) now recognize
  `fable` and `mythos` model strings.
- Tested Claude Code CLI pin updated to **2.1.199** (2.1.198–199 are subagent/background-agent
  reliability fixes — no invocation-surface change; Codex unchanged at 0.142.4).

## [4.5.1] - 2026-07-01

### Changed

- CI now publishes to npm via **trusted publishing (OIDC)** instead of a long-lived `NPM_TOKEN`
  secret — no credential to rotate and nothing that expires. No change to the published package
  contents or runtime behavior.

## [4.5.0] - 2026-07-01

### Added

- **Claude Sonnet 5** registered in the model registry (`src/models.ts`): native 1M-token context
  window, standard $3/$15-per-Mtok pricing (cached $0.30). It is the new Claude Code default as of
  CLI 2.1.197. (Anthropic runs a launch promo of $2/$10 through 2026-08-31; we price the standard
  rate so cost estimates never under-report.)

### Changed

- The `sonnet` alias now resolves to `claude-sonnet-5` (was `claude-sonnet-4-6`), matching the Claude
  CLI's own `sonnet` default so cost tracking and context-window estimates stay accurate. The older
  `claude-sonnet-4-6` remains selectable by its full id.
- **`gpt-5.5`** pricing and context window corrected to OpenAI's published values ($5/$30 per Mtok,
  cached $0.50, 1M-token context; previously a placeholder copied from `gpt-5.4`). Docs and examples
  now show `gpt-5.5` as the default Codex model.
- Tested-engine pins updated to Claude Code **2.1.197** and Codex **0.142.4**. Both ranges since the
  last pins (CC 2.1.179→2.1.197, Codex 0.138→0.142.x) are bug-fix / TUI / subsystem work that does
  not touch our invocation flags or the stream-json / codex-exec event schema — verified
  wire-compatible, no wrapper change.

## [4.4.0] - 2026-06-18

Reliability and robustness pass across every subsystem (from a full multi-lens code audit).
No behavior changes for normal use; the focus is failure-path correctness, resource cleanup,
and input validation. All 802 unit tests pass; build/lint/format clean.

### Fixed

- **Subprocess I/O (all engines):** `persistent-session` / `persistent-custom-session` now attach a
  readline `error` handler (an stdout stream fault used to crash the monitor process), check
  `stdin.writable` and pass a write error callback (silent write failures left `waitForComplete`
  callers hung), and clear references on process `error`. Force-kill (`SIGKILL`) fallback timers are
  `unref`'d so they can't block process exit.
- **SessionManager lifecycle:** `shutdown()` now clears the council / fan-out / ultraplan / ultrareview
  cleanup timers (their 30-min closures captured `this` and fired post-shutdown; council timers also
  blocked clean exit). `councilAbort` clears its own timer. Re-check session existence in `sendMessage`
  after the per-session queue await (TOCTOU vs `stopSession`). User stream callbacks are isolated so a
  throwing callback can't corrupt a turn. `autoloopDelete` is fenced against concurrent start/chat.
- **autoloop:** bounded `pausedBuffer` (unbounded growth during a long pause could OOM); `terminated`
  is now a true final state (queue is drained, no further messages dispatched); `sendWithRecovery`
  waits with jitter before its retry; push-policy updates validate rule field types; sandbox cleanup
  errors are surfaced; envelope deserialization fully validates routing; git-commit failures surface
  via `planner_error` instead of a silent warning.
- **council:** worktrees are cleaned up on abort and on run error (previously orphaned on disk;
  successful runs still keep them for the review flow).
- **inbox (cross-session messaging):** a broadcast (`to: '*'`) shared one message object across all
  recipients, so delivering it to an idle session marked the queued copy for busy recipients as
  already-read and `deliverInbox` then dropped it — each recipient now gets an independent copy.
- **ultraapp patcher:** snapshot restore writes each file atomically (temp + rename) and is
  idempotent, so an interrupted rollback can't leave a half-written file.
- **embedded server:** SSE writes are guarded against write-after-close; `close()` drains with a
  timeout instead of hanging on open SSE connections; the rate-limit timer is cleared on start
  failure; the server reference is cleared after close.
- **proxy / OpenAI-compat:** null/scalar tool-call arguments are normalized to objects; `tool_choice`
  maps `any→required` and handles `none`; usage falls back to a length-based estimate when live stats
  are unavailable.
- **ultraapp:** build-output capture is capped (runaway output could OOM); the on-failure fixer frames
  command output as untrusted data; snapshot/restore handles binary files as bytes (rollback used to
  delete them).
- **engines:** opencode fallback-text accumulation key fixed; `_isKnownCliProcess` matches CLI names at
  executable/path position (no longer matches hyphenated lookalikes).
- **Input validation:** `codex_review` base/commit refs are validated; array tool params
  (`agents`, `sanitizePatterns`, `allowedTools`/`disallowedTools`) have size caps.
- **Custom engine:** user-supplied `sanitizePatterns` compile via RE2 (linear-time) and invalid
  patterns are logged instead of silently dropped; non-JSON stdout is sanitized before logging.
- **Dependencies:** refreshed the lockfile (advisory count 30 → 5, none high/critical).

### Added

- `AutoloopConfig.maxDispatchDepth` — configurable per-drain message ceiling (default 64) for
  legitimately deep workflows.

### Docs

- Corrected the registered-tool count (39 → 63) and the documented opencode/cursor invocation flags
  to match the actual wrappers.

### Tests

- Added InboxManager coverage (idle/busy delivery, broadcast, queue flush, error fallback) and
  `getAnthropicBaseUrl` env-layer/memoization coverage; plus a regression test for the autoloop
  terminated final-state contract.

### Notes

- The remaining audit-reported dependency advisories (esbuild, and protobufjs/tar nested under the
  `openclaw` peer dependency) are not present in this package's published tarball; the only `npm audit
fix --force` path downgrades the `openclaw` peer to a stub, so it is intentionally not applied.

## [4.3.0] - 2026-06-16

Parity batch 2 + upgrades to the older subsystems now that the new `fanout` primitive exists.
Local-only by design — no cloud/managed features (`codex cloud exec`, best-of-N) since
decoupling from the machine loses local monitoring/control. Every flag/RPC verified against the
installed binaries.

### Added

- **`--fallback-model` array form.** `fallbackModel` on `session_start` now accepts a string or
  an array; arrays are joined into the comma-separated list the CLI tries in order.
- **`codex_threads` tool** (codex-app) — `thread/list` with optional filters/pagination
  (searchTerm/cwd/archived/cursor/limit); returns `{ data, nextCursor }`.
- **codex-app `thread/resume` on start.** When `resumeSessionId` is set, a codex-app session
  resumes the existing thread (`thread/resume`) instead of opening a fresh one.
- **Council per-agent `effort` + `ultracode`.** `AgentPersona` (and the `council_start` agent
  schema) gain `effort` and `ultracode`, passed through to each agent's session.
- **Cross-engine `ultrareview`.** `ultrareview_start` gains an `engines` option; reviewers now
  fan out (via the `fanout` primitive) across the requested engines (default `["claude"]`,
  round-robin), with per-agent failure isolation and a synthesis pass for `findings`.

### Changed

- **ultrareview now uses fan-out instead of a council** (single-shot N-perspective review +
  synthesis fits review better than consensus rounds). `UltrareviewResult` shape is unchanged;
  `councilId` now carries the fan-out run id.
- **Consensus observability.** `council` logs when an agent's vote came from a loose variant or
  was absent (`parseConsensusWithSource`), so degraded detection is visible. No behavior change.

### Fixed

- ultrareview reviewers run read-only (`plan` mode) — fan-out shares the project dir (no
  per-reviewer worktree like council had), so reviewers must analyse without editing the code
  under review.
- codex-app `thread/resume` on start degrades to `thread/start` if the thread id is stale/unknown,
  instead of failing the session.
- `ultrareviewStart` surfaces a failed fan-out launch as `status: 'error'` instead of leaving the
  result stuck at `'running'`.

## [4.2.0] - 2026-06-16

Parity pass for Claude Code 2.1.178 and Codex 0.137.0. Every upstream flag/method below was
verified against the installed binaries (several were absent despite being widely reported —
`--effort ultracode`, `codex exec --include-plan-tool`/`--ask-for-approval`, and
`claude continue/respawn/stop/logs` do not exist).

### Added

- **`ultracode` option on `session_start` (Claude engine).** Enables Claude Code's dynamic
  workflows: Claude plans a JS orchestration script per substantive task and fans out to
  subagents. Wired as the `ultracode: true` settings key merged into `--settings` (verified to
  activate workflows in headless `stream-json` mode); it is **not** a `--effort` value — the CLI
  rejects `--effort ultracode`. User-supplied `settings` (inline JSON or file path) are merged,
  never dropped.
- **Codex app-server v2 RPC tools** (`codex-app` engine): `codex_interrupt` (`turn/interrupt`),
  `codex_steer` (`turn/steer`, falls back to a normal turn when idle), `codex_fork`
  (`thread/fork`), `codex_rollback` (`thread/rollback`), `codex_models` (`model/list`). Param
  shapes verified against `codex app-server generate-json-schema`.
- **`claude_agents_list` tool** — wraps `claude agents --json` to list Claude Code background
  agent sessions (state/model/title/progress), with `all`/`cwd` filters.
- **Fan-out** (`fanout_start` / `fanout_status` / `fanout_abort`) — run one task across N
  engine/model agents in parallel and collect their answers, with an optional synthesis pass.
  The cross-engine best-of-N / diverse-perspective primitive; no rounds, votes, or worktrees
  (use `council` for isolated parallel edits).
- **Codex reasoning-effort passthrough.** The engine-agnostic `effort` is mapped to
  `codex exec -c model_reasoning_effort=<level>` (`max`→`xhigh`; `auto`/`ultracode` omitted),
  verified accepted by Codex 0.137 under `--strict-config`.
- **Codex `codexProfile` option** on `session_start` → `codex exec --profile <name>` (named
  config profile from `~/.codex/config.toml`).

### Changed

- **Codex `item.completed` parsing.** `reasoning` and `todo_list` items are now logged as
  reasoning/plan output instead of being miscounted as tool calls; real tool items
  (`command_execution`, `file_change`, `mcp_tool_call`, `web_search`) increment `toolCalls`, and
  a `command_execution` with a non-zero `exit_code` increments `toolErrors`.
- **Codex app-server turn failures** (`turn/completed` with `status: 'failed'`) now reject the
  turn and increment `toolErrors`, matching the `codex exec` wrapper, instead of resolving an
  empty turn.

### Fixed

- `codex exec --profile` is now only sent on the first turn — `codex exec resume` rejects it
  (verified against `codex exec resume --help` on 0.137; `-c` and `--model` are accepted there).
- The codex-app active turn id is cleared on `turn/completed`, so `codex_interrupt`/`codex_steer`
  can no longer target an already-finished turn.
- `fanout_start` validates agent-name uniqueness (names form session names) and exposes
  `synthesisError` so a failed synthesis pass is distinguishable from one that was not requested.
  Tool schemas hardened (`codex_rollback.numTurns` minimum, fan-out agent `name`/`synthesisEngine`).

### Tracked

- Engine CLI reference bumped to tested versions Claude Code **2.1.178** and Codex **0.137.0**.

## [4.1.2] - 2026-06-03

### Added

- **Opus 4.8 / 4.7 in the model registry.** `claude-opus-4-8` (now the `opus`
  alias target) and `claude-opus-4-7` are registered in `src/models.ts` with
  pricing and context window, so model resolution and cost reporting are correct
  when sessions request `opus` or pin a specific Opus 4.x id. Previously `opus`
  resolved to `claude-opus-4-6`. `claude-opus-4-6` remains available by id.

### Fixed

- **Codex turn failures are now surfaced instead of resolving empty.** The Codex
  wrapper now handles `turn.failed` and `error` stream events and rejects the
  send with the reported message, even when the process exits 0. Previously a
  failed turn fell through to the log channel and resolved an empty string,
  silently masking the error.

### Changed

- Synced tested versions to Claude Code CLI 2.1.161 (from 2.1.150). The
  2.1.151–2.1.161 range is mostly TUI / reliability work; two fixes directly
  benefit our spawn path (2.1.153 stream-json stdin-close hang, 2.1.161 `-p`
  stdout corruption from background subagents) with no wrapper change required.
  Codex remains at 0.133.0.

## [4.1.1] - 2026-05-24

### Added

- **Codex structured output via `jsonSchema`.** The existing engine-agnostic
  `jsonSchema` session config now wires into the Codex engine: it is written to
  a temp file and passed as `codex exec --output-schema <FILE>` (and on resume),
  enforcing the model's final response shape. Previously `jsonSchema` only
  applied to the Claude engine (`--json-schema`). Requires Codex 0.132+.
- **Antigravity CLI (`agy`) custom-engine recipe.** Documented a ready-to-use
  `CustomEngineConfig` for Google's `agy` in `multi-engine.md`, so it can be
  driven today via `engine: 'custom'`. Note: `agy` 1.0.2 has no structured
  output mode, so token counts are estimated.

### Fixed

- **Gemini engine: pass `--skip-trust`.** Gemini CLI 0.43 added a "trusted
  folders" gate that aborts headless `-p` runs in untrusted directories
  (worktrees, arbitrary cwds) before any output is produced. The wrapper now
  always passes `--skip-trust`, restoring headless operation.

### Changed

- Bumped tested engine CLI versions: Claude Code `2.1.150`, Codex `0.133.0`,
  Gemini `0.43.0`. All wrappers re-verified against their pinned invocations.

## [4.1.0] - 2026-05-13

### Added — Sync to Claude Code CLI 2.1.140

Catches up on programmatic surface between Claude CLI 2.1.126 and 2.1.140.

- **`claude_goal_set` / `claude_goal_clear` / `claude_goal_status`** tools wrap
  the CLI 2.1.139 `/goal` slash command. Claude Code keeps working across turns
  until the stated condition is met, evaluating after each turn via Haiku.
  The wrappers send the slash text via the existing session channel and enforce
  `engine: "claude"`; unlike Codex's `/goal`, there is no separate goal-state
  notification — the only surface is the assistant's reply text.

- **`plugin_details`** tool wraps `claude plugin details <name>` (CLI 2.1.139+).
  Returns the plugin's component inventory plus per-session token cost.

- **`pluginUrl`** session config maps to `--plugin-url` (CLI 2.1.129+). Accepts a
  single URL or an array; each value is fetched as a plugin `.zip` archive for
  the session.

Items intentionally not exposed at the wrapper level: settings.json fields
(`worktree.baseRef`, `autoMode.hard_deny`, `skillOverrides`, `sandbox.bwrapPath`
/ `socatPath`, `parentSettingsBehavior`) are already user-controlled via the
existing `--settings` flag; TTY-only env vars (`CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN`,
`CLAUDE_CODE_FORCE_SYNC_OUTPUT`, `CLAUDE_CODE_SESSION_ID`) do not apply to a
non-interactive subprocess; hook config (`args: string[]` exec form,
`continueOnBlock`, hook input `effort.level`) and the subagent
`x-claude-code-agent-id` HTTP header are internal to the CLI.

## [4.0.7] - 2026-05-13

### Fixed — CI flake in manager.test.ts (ENOTEMPTY during afterEach)

The "setModeForDelta + interview-complete auto-fires startBuild" case
let `startBuild` actually spawn a real council subprocess + git worktree,
then dropped back to the polling loop as soon as mode hit `queued`. By
the time `afterEach` ran `fs.rmSync(tmp, recursive)`, the council git
workers were still writing into `<tmp>/council-project/.git`, racing the
recursive removal and surfacing as `ENOTEMPTY: directory not empty,
rmdir '.git'`.

The test's contract is the interview-complete → startBuild handoff —
nothing about the build pipeline's downstream behaviour. Now mocks
`runCouncilSynth` and `runFixOnFailure` so the build short-circuits
without spawning external workers. Local stress (20× consecutive runs)
passes cleanly.

## [4.0.6] - 2026-05-13

### Fixed — `UltraappStore` JSON files now written atomically

`UltraappStore.setMode` / `writeSpec` / `recordBuildArtifact` /
`recordDeploy` / `createRun` all used `fsp.writeFile`, whose
truncate-then-stream sequence leaves a window where a concurrent reader
sees a partial file. The manager test's polling loop tripped on this in
CI (`Expected ',' or '}' after property value in JSON at position 148`
inside `readState`); the race exists in production too — any code that
polls run state while another path mutates it can read the partial
write.

Added `atomicWriteJson(file, body)` that writes to
`<file>.tmp.<pid>.<rand>` and `rename(2)`s onto the target. POSIX
rename is atomic, so concurrent readers see the old file or the new
one, never the gap. All seven writer sites in `store.ts` route through
the helper.

## [4.0.5] - 2026-05-13

### Fixed — Coder / Reviewer panes were blank after refresh

4.0.4 added `chat.jsonl` persistence for the Planner conversation but the
Coder and Reviewer replies stayed SSE-only. The result: opening a run
after a refresh / cross-process / Resume showed the Planner thread
populated but the Coder and Reviewer panes empty until the next SSE
event arrived — and for terminated runs, no SSE events ever come.

- `dispatcher.deliverToCoder` and `dispatcher.deliverToReviewer` now
  append every reply to `<ledger>/chat.jsonl` alongside the existing
  `emit('coder_reply' | 'reviewer_reply', ...)` calls.
- Each phase also writes a heartbeat entry the moment delivery starts:
  `🔨 Coder iter N working…` / `🔍 Reviewer iter N auditing…`. Useful
  for liveness checks on long turns (the dashboard sees activity even
  before the agent produces output) and survives refresh because it's
  on disk.
- `appendChatEntry`'s `who` union widened to include `coder` and
  `reviewer`.
- The dashboard's `chat_history` hydration now routes entries by `who`
  into the corresponding pane (`coder` → Coder pane, `reviewer` →
  Reviewer pane, others → Planner pane), so refreshing a mid-iter run
  shows the complete three-way conversation.

## [4.0.4] - 2026-05-13

### Fixed — Auth token now read per-request from disk

4.0.3 read the token file once at server start. If another `clawo serve`
instance (a nohup test, a second launchd service) briefly held the bind
and wrote a different token before losing, the live server's in-memory
token would diverge from the file. sasha-doctor's reverse proxy reads the
file fresh on every request, so the proxy-injected `Bearer` no longer
matched the server's check — manifesting as 401 with the
"Send Authorization: Bearer <token>" hint despite the file being right.
Each request now re-reads `~/.openclaw/server-token` (a 64-byte read from
kernel page cache, microsecond cost on this endpoint) so the in-memory
token and file value can never permanently diverge. `OPENCLAW_SERVER_TOKEN`
env override and the `disabled` opt-out are unchanged.

### Fixed — Reopening a terminated autoloop run no longer hangs on "Waiting…"

`autoloopStatus(runId)` previously returned `undefined` for any run that
wasn't in this process's in-memory map, so the dashboard's `/autoloop/<id>/state`
fetch 404'd on every terminated run and the UI stayed on its "Waiting…"
placeholder forever. `autoloopStatus` now falls back to
`listAutoloopsFromRegistry` and reconstructs a `terminated`-state shape
from the on-disk ledger when there's no live runner. `/push_log` was
refactored to go through `autoloopStatus` so it benefits from the same
fallback. `/events` returns a single-shot SSE (snapshot + `terminated`
event + close) for disk-only runs so the dashboard's existing handlers
cleanly render history without crashing on a 404 EventSource.

### Added — Chat history persistence + `/autoloop/<id>/chat_history` endpoint

Planner user-messages and Planner replies are now appended to
`<ledger>/chat.jsonl` on every turn. The dashboard fetches this file on
open and replays the conversation into the planner pane, so refreshing
the page / re-opening a terminated run / coming back from a `clawo serve`
restart no longer wipes the visible history. Returns `[]` for runs that
predate this change.

### Added — `POST /autoloop/<id>/resume` + Resume button

Terminated runs can now be brought back in-process. The endpoint:

1. Looks up the run in `~/.claw-orchestrator/autoloop-registry.jsonl`.
2. Re-creates the runner + dispatcher with the same `run_id` / workspace.
3. `ensurePlanner` picks up the Planner's `claudeSessionId` from
   `persistedSessions` (now kept on disk because `dispatcher.shutdown`
   passes `keepPersisted: true` to `stopSession`) and Claude resumes the
   original conversation. Runs that predate this change have no persisted
   session — they get a fresh Planner with the same system prompt, while
   the dashboard replays `chat.jsonl` (when present) visually.

The dashboard surfaces a green **Resume run** button in the top bar
whenever a run's status is `terminated`. Click → POST `/resume` →
reconnect SSE.

### Changed — `SessionManager.stopSession(name, { keepPersisted? })`

`stopSession` now accepts an opts bag. `keepPersisted: true` keeps the
`persistedSessions` entry on disk so a later resume can re-attach the
Claude session. Defaults to the old behaviour (entry deleted) so callers
that haven't opted in are unaffected. Autoloop `dispatcher.shutdown(...)`
passes `keepPersisted: true` automatically; `autoloopDelete` passes
`purge: true` to ensure a real delete still scrubs everything.

## [4.0.3] - 2026-05-13

### Fixed — Dashboard auth token survives `clawo serve` restarts

`EmbeddedServer` regenerated the auth token from `crypto.randomBytes` on every
construction, ignoring the on-disk `~/.openclaw/server-token`. Every server
restart therefore invalidated the browser cookie / open dashboard tabs / any
running CLI session — users had to re-login through `/login?token=…` after
each restart. The server now reads the persisted token first (validated as
≥32 hex chars), falling back to fresh generation only when the file is
missing or malformed. The `OPENCLAW_SERVER_TOKEN` env override and the
`disabled` opt-out still take precedence. The token file remains mode 0600.

### Fixed — `session-pids.json` no longer accumulates stale entries

`SessionManager._savePids()`'s read-merge-write logic unconditionally
preserved entries from owners other than the current process, even after
the owning `SessionManager` had exited. The actual child processes those
entries tracked were already reaped by `_cleanupOrphanedPids()` at the
next server start, so this was a bookkeeping leak rather than a process
leak — but the file grew monotonically across restarts. `_savePids()` now
probes `process.kill(ownerPid, 0)` before keeping an other-owner entry;
dead-owner rows are dropped. An additional unit test
(`session-manager-pidfile.test.ts`) locks down the new behaviour and the
existing "merges instead of overwriting" test was updated to use
`process.ppid` as a guaranteed-live other owner so it actually exercises
the live-owner code path.

### Changed — Planner is now physically prevented from authoring content files

The Planner is meant to design plans and delegate; the Coder is meant to
produce deliverables. In practice the Planner happily wrote LaTeX files /
docs / code itself the moment a user asked, because:

1. Its Claude Code session had the full Write/Edit/MultiEdit/NotebookEdit
   palette enabled.
2. The "don't author files" rule lived ~120 lines deep in the system
   prompt, mixed with style notes — soft enough that direct user
   instruction overrode it.
3. The plan.md / goal.json authoring path used Write + a separate commit
   tool, so the same Write tool that authored deliverables also authored
   plans. No mechanical way to allow one and forbid the other.

The fix moves the role boundary from soft (prompt rule) to hard
(tool gating):

- **Planner session now passes `disallowedTools: ['Write', 'Edit',
'MultiEdit', 'NotebookEdit']` to Claude Code.** Read / Glob / Grep /
  Bash stay enabled so the Planner can still discover and audit the
  workspace.
- **New autoloop tools `write_plan` and `write_goal`** replace
  `write_plan_committed` / `write_goal_committed`. They take the full
  file `content` as a string + an optional `commit_message`. The
  orchestrator writes the file server-side, then commits. This is the
  Planner's **only** legitimate path to author plan.md / goal.json.
  `write_goal` parses `content` as JSON before writing and errors back
  to the Planner on parse failure.
- **All three system prompts (Planner / Coder / Reviewer) rewritten** to
  put hard rules at the top under an `# ABSOLUTE RULES` heading, with a
  worked good/bad example for the Planner. Coder and Reviewer prompts
  got the same structural treatment for self-consistency, though their
  boundaries remain prompt-only (their roles need Write/Edit to function;
  Reviewer's cwd-isolation continues to provide soft sandboxing).
- `PlannerToolEffects.commitPlanFile` renamed to `writePlanFile(file,
content, commitMessage?)` — the new contract takes content.

This is a behavioural breaking change for anyone driving the Planner with
custom prompts that reference the old tool names; the orchestrator surfaces
"unknown tool" warnings if it sees them.

## [4.0.2] - 2026-05-13

### Fixed — `POST /autoloop/<id>/chat` 524 timeout behind a reverse proxy

4.0.1's chat route awaited the Planner's reply inline and returned it in the
HTTP body. First-contact replies on a freshly-spawned Planner routinely take
30–120s, which exceeds the Cloudflare Tunnel origin idle limit and surfaces as
a 524 in the dashboard. The user's textarea also didn't clear because the
fetch resolved into the error branch.

- HTTP `POST /autoloop/<id>/chat` is now fire-and-forget: validates the run
  is alive in memory, dispatches the message, returns **202** `{ ok, queued:
true }` immediately. The Planner's reply streams back via `/events` as a
  `planner_reply` event — the dashboard already subscribes to it.
- New `planner_error` SSE event so runtime failures inside the Planner
  surface to the dashboard instead of hanging the "thinking…" indicator.
- Dashboard clears the textarea on send, shows a `pending` "Planner is
  thinking…" placeholder, and removes it when `planner_reply` or
  `planner_error` arrives.
- The MCP `autoloop_chat` tool path is unchanged — it still awaits and
  returns the reply, since it runs in-process and isn't subject to
  reverse-proxy idle limits.

## [4.0.1] - 2026-05-13

### Fixed — Autoloop chat in the dashboard

The dashboard's Planner compose box posted to `/v1/openclaw/tools/autoloop_chat`,
which only exists as an MCP tool in the OpenClaw plugin surface — not as an
embedded-server HTTP route. The request 404'd silently (fetch resolves on 4xx
without throwing), the input cleared, and the user saw their message disappear
with no Planner reply.

- Added `POST /autoloop/<id>/chat` to embedded-server, wired to
  `SessionManager.autoloopChat()`. Returns `{ ok, reply }`; the reply also
  streams through `/events` as a `planner_reply` SSE event.
- Dashboard now hits the new route, checks `response.ok`, and renders
  `[error] …` into the planner log on failure instead of swallowing it.
- 400 on empty `text`, 404 when the run is unknown.

### Added — Delete an autoloop run from the dashboard

Failed or completed runs piled up in the sidebar with no way to remove them.

- New `POST /autoloop/<id>/delete` endpoint and
  `SessionManager.autoloopDelete()`. Stops the runner if alive, scrubs the
  row from `~/.claw-orchestrator/autoloop-registry.jsonl`. The ledger
  directory under `<workspace>/tasks/<run_id>/` is intentionally kept on
  disk for postmortem inspection.
- Dashboard run list shows a hover-revealed **Delete** button on each
  autoloop row, with a confirmation prompt. After deletion the detail
  pane resets to the empty state if the deleted run was open.
- New helper `removeAutoloopFromRegistry(file, run_id)` exported from
  `session-manager.ts`, with idempotent semantics and an atomic
  write-temp-then-rename.

### Tests

- `disk-enum.test.ts`: three new cases covering the registry scrub
  (multi-line drop, absent run_id, missing file).
- `embedded-server-launcher.test.ts`: two new suites covering the new
  chat (200 / 400 / 404) and delete (200 / 404) routes against a stubbed
  manager.

## [4.0.0] - 2026-05-13

### Added — ultraapp (Forge tab)

A new dashboard tab and a 14-tool MCP surface that turns a structured Q&A
interview into a deployed web app reachable at `localhost:19000/forge/<slug>/`,
with a post-deploy feedback loop and a reference-trace regression harness.

Roughly: open Forge → answer 5–8 questions (each with a recommended option) →
click Start Build → council writes a complete codebase, fix-on-failure drives
`npm install && npm run build && npm test && docker build .` to green, deploy
registers the slug → share-card URL appears in chat. Iterate via chat:
"make button green" → cosmetic patcher; "also output a thumbnail" →
spec-delta focused interview + auto-rerun. Versions tagged `v1`, `v2`, ...
and switchable via Promote.

#### Pipeline

- **Interview engine** (`src/ultraapp/interview-parser.ts`,
  `src/ultraapp/interview-tools.ts`): structured Q&A envelopes with
  recommended option, free-form fallback, contextual citations.
  `update_spec` (RFC 6902 JSON Patch), `extract_metadata` (file probe /
  ffprobe), `check_completeness` tool calls. Mid-reply tool-call + question
  bundling supported.
- **Council super-task** (`src/ultraapp/council-adapter.ts`): three Claude
  Opus agents in fresh git worktrees of a per-run project dir reach
  consensus by 3-way YES vote (uses the existing `Council` class).
- **Fix-on-failure helper** (`src/ultraapp/fix-on-failure.ts`): purpose-
  built ~50-line loop that drives `npm install / build / test / docker
build` and spawns a Claude Opus fixer session on red, up to N rounds.
  Replaces the original autoloop adapter (different problem shape).
- **Build queue** (`src/ultraapp/build.ts`): global serial FIFO with 11
  `BuildEvent` variants and live position reporting.
- **Deploy + reverse-proxy router** (`src/ultraapp/deploy.ts`,
  `src/ultraapp/router.ts`, `src/ultraapp/lifecycle.ts`,
  `src/ultraapp/host-strategy.ts`, `src/ultraapp/docker.ts`): two
  runtime modes — `host` (default) spawns the generated app as a
  regular Node process (zero extra deps; works anywhere Node works),
  `docker` (opt-in via `clawo serve --ultraapp-runtime docker`) uses
  `docker build` + `docker run -d --restart unless-stopped` for shared-
  host isolation. Both allocate a dynamic port in `[19100, 19999]`.
  Node-only reverse proxy at port 19000 (with port-fallback) maps
  `/forge/<slug>/*` to backends; slug map persists to `_router.json`
  for survival across orchestrator restarts. Host-mode pid metadata
  persists to `~/.claw-orchestrator/host-procs.json` so start/stop
  survive orchestrator restarts the same way.
- **Narrator** (`src/ultraapp/narrator.ts`): per-run Claude Haiku session
  batches build events (every 6 / 15s / urgent) and writes short
  conversational chat updates instead of raw event lines. Language
  auto-detected (Chinese / English) from prior interview chat. Falls
  back to raw lines if Haiku is unavailable.
- **Done-mode feedback loop** (`src/ultraapp/feedback-classifier.ts`,
  `src/ultraapp/patcher.ts`, `src/ultraapp/spec-delta.ts`,
  `src/ultraapp/versions.ts`, `src/ultraapp/diff-apply.ts`): post-deploy
  chat is classified by Haiku into cosmetic / spec-delta / structural and
  routed: cosmetic → Opus patcher (unified diff + apply + validate +
  auto-revert + version snapshot); spec-delta → focused interview
  bootstrap + auto-rerun on completion; structural → suggest fresh run.
  Versions snapshot to `versions/vN/` and swap atomically via the router.

#### Surface

- **MCP tools (14):** `ultraapp_list`, `ultraapp_get`, `ultraapp_status`,
  `ultraapp_new`, `ultraapp_answer`, `ultraapp_add_file`,
  `ultraapp_spec_edit`, `ultraapp_build_start`, `ultraapp_build_cancel`,
  `ultraapp_feedback`, `ultraapp_promote_version`,
  `ultraapp_start_container`, `ultraapp_stop_container`, `ultraapp_delete`.
  All declared in `openclaw.plugin.json`.
- **HTTP routes:** `/ultraapp/{list, new, <id>, <id>/answer,
<id>/spec-edit, <id>/files, <id>/events (SSE), <id>/build,
<id>/build/cancel, <id>/artifacts, <id>/start, <id>/stop, <id>/delete,
<id>/feedback, <id>/promote-version}`.
- **Dashboard:** Forge tab with three-column layout (chat / spec / files).
  Mode pill (interview → queued → building → build-complete | deploying →
  done | failed). Chat input mode-aware: in interview mode submits to
  `/answer`; in done mode submits to `/feedback`. Versions panel in the
  AppSpec column with per-version Promote button. Sidebar lifecycle
  buttons (start / stop / delete). `Make Public…` modal with
  Cloudflare Tunnel / ngrok / Tailscale / Caddy snippets.

#### Reference traces

5 JSONL traces of real interviews (text-summariser, image-batch-resize,
vlog-cut, llm-agent-pipeline, branching-dag) under
`src/__tests__/fixtures/ultraapp-traces/`. Each pairs with a frozen
`expected/<name>.appspec.json` snapshot. The
`spec-extraction-quality.test.ts` test replays each trace through the
interview engine and asserts the resulting AppSpec matches — any future
engine or skill drift fails this test loudly. Manual smoke runner at
`scripts/test-ultraapp-integration.ts`.

#### Skill + reference docs

- **`skills/ultraapp/SKILL.md`** — interview behavioural contract +
  question-envelope schema + tool-call contract + ending criteria. Refined
  based on real-trace findings: tool-call + question in the same reply
  is the encouraged pattern; stop-early guidance to avoid over-asking
  (typical complete spec lands in 5–8 questions).
- **`skills/references/ultraapp.md`** (new) — operator reference: lifecycle,
  conventions §1–§7 summary, runtime modes, file layout, all 14 MCP tools
  - matching HTTP routes, done-mode classifier behaviour, reference-trace
    replayer, known limitations.
- **`skills/references/tools.md`** — adds Autoloop (6) and Ultraapp (14)
  sections with full param schemas; total declared tool count now matches
  the 55 registered in `src/index.ts`.
- **`skills/SKILL.md`** + **`skills/claw-orchestrator/SKILL.md`** —
  description and trigger keywords now include ultraapp / Forge tab /
  AppSpec / one-click app, and tool counts updated from 35/41 to 55.

#### Runtime dep

- New: `diff` (BSD-2; powers the patcher's unified-diff applier).

### Fixed

- **Interview parser tools+question dropping** (`interview-parser.ts`):
  when Claude returned `<tool name=...>` calls AND a fenced \`\`\`question
  block in a single reply, the parser used to return kind `'tools'` and
  silently drop the question. The follow-up tool_result driveTurn would
  get a free-text reply ("Waiting on the X question above.") and the
  interview would stall. Now returns a `'tools-and-question'` kind; the
  manager runs the tools, surfaces the question to the user immediately,
  and fires the tool_result follow-up in the background.
- **Spec validator over-strictness** (`spec.ts`, `store.ts`,
  `manager.ts`): `validateAppSpec` ran on every `writeSpec`, meaning
  every intermediate `update_spec` patch had to pass full cross-ref +
  DAG checks. But Claude builds the spec incrementally; transient
  invalid states (a step refs an undeclared input) are normal mid-
  interview but were rejected, leaving Claude to retry-loop and punt the
  pipeline (`spec.pipeline.steps` stayed `[]` for non-trivial captures).
  Split into `validateAppSpecShape` (lax: version + runId + name regex;
  called from `writeSpec`) and `validateAppSpec` (strict: shape +
  cross-refs + DAG; called from `startBuild` before enqueueing). Build
  no longer starts on an invalid spec.
- **PID-file cross-process safety** (`session-manager.ts`): the host-
  shared `~/.openclaw/session-pids.json` had no notion of which
  SessionManager process owned each entry. Two consequences: (1) every
  `_savePids` call overwrote the file, erasing other live managers'
  entries; (2) every `_cleanupOrphanedPids` constructor pass would kill
  any pid in the file whose process was alive AND looked like a coding
  CLI. Result: starting a fresh SessionManager (e.g., for a smoke test)
  killed the children of the existing gateway SessionManager. Now each
  entry is tagged with `{ pid, ownerPid, since }`; saves do read-merge-
  write keyed by ownerPid; cleanup skips entries whose ownerPid points
  to a live process. Legacy bare-number entries are conservatively
  skipped (no kill) and dropped on the next save.

### Added — frontend quality conventions (council §7)

- **`src/ultraapp/conventions.ts` §7 — Frontend quality (mandatory).**
  Adds a binding architectural section the council reads alongside the
  rest. Covers: styling system (Tailwind / shadcn / daisyUI / Mantine /
  Chakra / CSS Modules + tokens — pick one), layout & typography
  (centered max-width, real type hierarchy, ≥1.5 line-height, 375px
  responsive, real favicon), state coverage (empty / loading / error /
  success — all four explicit on every async surface, no raw "Loading…"
  or error JSON), form quality (labels above, drag-and-drop with
  previews, inline validation, disabled+spinner submit), result
  presentation (galleries / lightboxes for images, list-before-CTA for
  ZIPs), theme (one deliberate light / dark / toggle), and a §7g council
  frontend gate that every agent must execute before voting YES.
  "Functional minimum" is now a NO vote. Section 5 voting marker and
  agent-C persona updated to enforce.
- **§7g requires real Chrome-headless screenshots, not code review.**
  First live exercise of §7 produced a polished desktop but a
  mobile-overflow UI because agents inspected meta tags / @media
  queries instead of opening the rendered PNG. §7g now spells out the
  exact `chrome --headless=new --window-size=1440,900` and `375,812`
  invocations and requires agents to open the resulting PNGs and verify
  by eye — explicitly calling out that source-code review is
  insufficient evidence.

### Added — session-manager cross-process visibility

- **Council transcript enumerator** (`src/session-manager.ts`,
  `src/council.ts`): `listCouncilsFromDisk()` parses
  `~/.openclaw/council-logs/*.md` headers; `councilList()` unions
  in-memory sessions with the disk view (dedup by id, in-memory wins).
  Council transcripts now embed an `- **ID**: <id>` header line so
  reconstructed records can dedup reliably; legacy transcripts fall back
  to filename-derived id.
- **Autoloop registry** (`src/session-manager.ts`):
  `appendAutoloopRegistry()` / `listAutoloopsFromRegistry()` backed by
  append-only `~/.claw-orchestrator/autoloop-registry.jsonl`.
  `autoloopStart()` records each run; `autoloopList()` unions in-memory
  runs with registry entries (dedup, stale ledger_dirs filtered,
  newest-first). Together these give the dashboard cross-process
  visibility of past runs across plugin-side SessionManager and
  standalone `clawo serve`.

### Added — debug tooling

- `UA_DEBUG_TURNS=<dir>` env var: when set, `driveTurn` writes every
  turn's raw `(in, out)` pair to `<dir>/<runId>.turns.jsonl`. Off by
  default; production behavior unchanged. Used by trace-capture scripts
  to reconstruct full trace JSONL (incl. tool calls, which never appear
  in `chat.jsonl`).

### Added — Dashboard launchers + cross-process visibility

The dashboard is no longer read-only. Council and Autoloop tabs now have
"+ New" sidebar buttons that match the Forge tab pattern from the same
release:

- **`POST /council/new`** (`src/embedded-server.ts`): minimal body
  `{ task, projectDir, maxRounds? }`, wires to a 3-agent Claude Opus
  preset (planner / pragmatic implementer / critical reviewer). The
  existing `council_start` plugin tool remains the path for fully
  custom agent configurations.
- **`POST /autoloop/new`** (`src/embedded-server.ts`): minimal body
  `{ workspace, run_id?, planner_model?, send_timeout_ms? }`. `run_id`
  is generated server-side (`auto-<ts>-<rand>`) when missing or
  malformed; explicit well-shaped ids are honored.
- **Tab-aware modal launcher** (`src/dashboard/index.html`): one modal
  swaps visible fields by `state.tab`, submits to the right endpoint,
  selects the new run, refreshes the list, and opens the detail pane
  with SSE attached.
- **Empty-state CTA**: replaces the bland "Select a run to view" with
  "Start your first <X>" that triggers the same launcher. No more
  ambiguous fresh-install state.

Standalone deployment is now the documented setup. Run
`clawo serve --port 18796` under launchd (see
`skills/references/dashboard.md` for the plist template). It owns the
auth token; the OpenClaw gateway plugin keeps its lazy-init embedded
server but gracefully skips on EADDRINUSE.

Cross-process visibility for past runs:

- **`SessionManager.councilList()`** unions in-memory sessions with
  on-disk transcripts at `~/.openclaw/council-logs/*.md`, deduped by
  id (in-memory wins), sorted newest-first.
- **Autoloop registry** (new file
  `~/.claw-orchestrator/autoloop-registry.jsonl`): `autoloopStart()`
  appends one row per run; `autoloopList()` unions the registry with
  in-memory runs, drops stale entries whose ledger directory no longer
  exists.
- Council transcripts now include an `- **ID**: <session.id>` header
  line so disk-derived records dedup reliably against in-memory state.
  Legacy transcripts fall back to a filename-derived id.

### Fixed — embedded-server token-file race

`_writeTokenFile()` previously ran unconditionally during `start()`,
**before** `server.listen()`. When a second `EmbeddedServer` instance
lost the EADDRINUSE race it skipped listening but had already
overwritten `~/.openclaw/server-token` with a different value,
invalidating any cookies the winner had minted. The write now happens
inside the `listen()`-success callback, so only the process that
actually owns the port persists its token — required for the new
standalone-plus-plugin dual-process deployment to be safe.

### Added — `/login` redirect endpoint

`GET /login?token=<value>&redirect=/dash` validates the token, sets the
`HttpOnly clawo_auth` cookie, and 302s to the redirect target
(same-origin only). Browsers can bookmark `/dash` directly — the token
never appears in the bookmark URL, referrer headers, or CF logs.

## [3.7.1] - 2026-05-11

### Fixed

- `/session/grep` and the `session-grep` tool now compile user-supplied patterns
  with [RE2](https://github.com/uhop/node-re2) instead of the V8 regex engine.
  RE2 evaluates regexes in linear time and never backtracks, so patterns like
  `(a+)+$` that previously could block the Node event loop now complete in
  microseconds. Closes #64. Thanks to @ybdesire for the report.
- Note: RE2 does not support a handful of PCRE-only features (lookbehind,
  backreferences). Patterns using those features will be rejected at compile
  time with an `Invalid regex pattern` error.

## [3.7.0] - 2026-05-11

### Added — Model Context Protocol (MCP) server

- **`clawo-mcp` binary.** A stdio MCP server that re-exports the orchestrator's
  full toolset (41 tools — sessions, council, ultraplan, ultrareview, autoloop,
  codex, inbox) to any MCP-compatible host: Hermes Agent, Claude Desktop,
  Claude Code, Cursor, Cline, Continue, Zed, Windsurf, Goose, and others.
- **Shared tool definitions.** The MCP server captures the same tool
  registrations used by the OpenClaw plugin entry, so there is exactly one
  source of truth and zero schema drift between the two distribution forms.
- **Tool annotations.** Read-only, destructive, and open-world hints are
  advertised per tool so hosts can prefer safer tools during reasoning.
- **`CLAWO_MCP_TOOLS` env.** Comma-separated allowlist to keep the exposed
  surface tight when the host has a small tool budget.
- **`CLAWO_NO_EMBEDDED_SERVER` env.** Lets the plugin skip starting its HTTP
  control plane (port 18796) when running in pure MCP mode; `clawo-mcp` sets
  this automatically.
- New reference doc: [`skills/references/mcp.md`](./skills/references/mcp.md)
  with per-host configuration snippets and troubleshooting.

## [3.6.0] - 2026-05-11

### Added — autoloop ergonomics & guardrails

- **Reviewer frozen-memory injection.** `reviewer_memory.md` is now read at
  Reviewer-session start and inlined as a `<frozen_memory_snapshot>` block in
  the system prompt. The snapshot stays constant for the session's lifetime,
  so the prefix cache hits on every iter; edits to the file on disk take
  effect on the next Reviewer reset.
- **Phase-error circuit breaker.** Consecutive `phase_error` messages
  (subprocess deaths, failed `git commit`, etc.) count toward a configurable
  threshold (`phaseErrorCircuit`, default `3`). When tripped, the runner
  emits a `decision`-level push and auto-terminates with reason
  `phase_error_circuit`. A successful `iter_done` resets the count.
- **Stall detection.** A wall-clock timer fires `on_stall_30min` when the
  runner has processed no messages for `stallMs` (default 30 min) while
  `status === 'running'`. Configurable via `stallMs` /
  `stallCheckIntervalMs`.
- **`decisions.jsonl` audit trail.** `terminate`, `reset_agent`,
  `update_push_policy`, `compact`, `spawn_subagents`, `phase_error`, and
  rejected silence attempts write structured entries to
  `<ledger>/decisions.jsonl`.
- **`prior_metrics` history.** Runner keeps the last 20 verdict metrics and
  passes the most recent 10 in every `review_request`, finally enabling the
  Reviewer rubric's "metric improved but eval unchanged" check.
- **Ledger `schema_version`.** `directive.json` / `eval_output.json` /
  `verdict.json` now carry `schema_version: 1` for forward-compatible
  migrations.

### Fixed — autoloop correctness

- **`state.iter` no longer pinned at `0`.** It advances by one per committed
  `review_verdict`, so SSE events, `iter_done` payloads, push summaries and
  ledger directories all point at the right iter. The dispatcher also bumps
  the iter passed into Planner-tool handlers when responding to an
  `iter_done(N)`, so follow-up directives correctly target iter `N+1`.
- **`pause_loop` is enforced.** Previously a no-op; the runner now parks
  agent-bound messages in a paused-buffer and replays them in order on
  `resume`. `terminate` / runner-bound messages still process while paused.
- **Coder / Reviewer subprocess death surfaces as `phase_error`.** A failed
  `sendWithRecovery` retry used to masquerade as a "clarification request",
  hiding the most common failure mode. A new `fatal` marker now flows into
  a `phase_error` envelope and feeds the circuit.
- **Reviewer sandbox restage preserves `reviewer_log.jsonl`.** The whitelist
  also keeps the append-only audit log the Reviewer prompt has always
  promised.
- **Git commit failure inside an iter** (hook reject, signing missing) is
  surfaced as `phase_error` instead of writing a stale `iter_artifacts`
  with a phantom diff.
- **Planner prompt drift.** Removed stale references to
  `src/autoloop/v1/types.ts` (file does not exist) and the "S2 has no
  `notify_user`" line that kept Planner from ever pushing the user.

### Changed

- **`update_push_policy` cannot silence `on_phase_error` or
  `on_decision_needed`.** The `silent` flag is stripped (other fields on
  the same rule still apply) and the attempt is recorded in
  `decisions.jsonl`. Prevents a confused Planner from muting the
  operator's lifeline channels.
- **`firePolicyPush` self-drains** when called outside an active drain
  (notably from the stall-detector interval), so policy pushes always
  reach the notifier.
- **`notify` reads recipient env vars at call time** rather than caching
  them at module load — operators can rotate the env without restarting.

### Tests

- New `src/__tests__/autoloop-dispatcher.test.ts` (7 tests) covering
  frozen-memory injection, phase_error surfacing, policy silencing guard,
  sandbox whitelist, auto-compact + decisions.jsonl, ledger schema_version.
- New `src/__tests__/autoloop-notify.test.ts` (5 tests) covering the
  fallback chain (wechat → whatsapp → email), env-var gating, webchat
  no-op, and `appendPushLog` formatting.
- Extended `src/__tests__/autoloop-runner.test.ts` (16 tests, was 10)
  with iter-advance, pause enforcement, phase-error circuit, prior_metrics
  history, and stall detection.

## [3.5.6] - 2026-05-11

### Fixed — embedded HTTP server auth-by-default (closes #61)

The embedded HTTP server now requires authentication on every endpoint
except `/health`. Previously it ran unauthenticated unless `OPENCLAW_SERVER_TOKEN`
was explicitly set (CWE-306).

| Mode                            | Trigger                                                                                                   |
| ------------------------------- | --------------------------------------------------------------------------------------------------------- |
| **Auto-generate** (new default) | unset env var → server writes a fresh 32-byte token to `~/.openclaw/server-token` (mode 0600) at startup. |
| **Explicit token** (unchanged)  | `OPENCLAW_SERVER_TOKEN=<value>`                                                                           |
| **Disabled** (opt-out, new)     | `OPENCLAW_SERVER_TOKEN=disabled` — single-user host only; logs a loud warning                             |

Three ways to authenticate (all equivalent):

1. `Authorization: Bearer <token>` header — for CLIs / scripts.
2. `clawo_auth=<token>` cookie — set automatically when a browser hits
   `/dashboard?token=<token>`. Subsequent same-origin fetches and
   `EventSource` connections inherit the cookie.
3. `?token=<token>` query string — the bootstrap path for the dashboard;
   the server upgrades it to the cookie on the same response.

The `clawo` CLI now reads the token automatically (env vars
`CLAWO_AUTH_TOKEN` / `OPENCLAW_SERVER_TOKEN`, falling back to
`~/.openclaw/server-token`). The dashboard URL printed at server start
contains the token query — clicking it in a browser establishes the
cookie, after which the URL can be bookmarked at plain `/dashboard`.

### Changed

- 4 new tests in `src/__tests__/embedded-server.test.ts` cover the
  query-token → cookie handoff, cookie-only auth, the new auto-generate
  default, and the `disabled` sentinel.

## [3.5.5] - 2026-05-11

### Added — three-agent autoloop architecture

The previous autoloop (single-threaded phase machine that respawned a fresh
Claude session per phase) is replaced with three persistent agents:

- **Planner** (Opus, your chat interface) — long-lived; owns strategy,
  writes `plan.md` / `goal.json`, decides when to push you out-of-band.
- **Coder** (Sonnet) — receives directive, applies change, runs the
  evaluator, emits structured `iter_complete`.
- **Reviewer** (Sonnet, sandboxed cwd) — distrustful audit; advance /
  hold / rollback per iter.

Plugin tools: `autoloop_start`, `autoloop_chat`, `autoloop_status`,
`autoloop_list`, `autoloop_stop`, `autoloop_reset_agent`. The Planner
controls the run via fenced ` ```autoloop ` JSON blocks (`notify_user`,
`spawn_subagents`, `send_directive`, `pause_loop`, `resume_loop`,
`terminate`, `update_push_policy`, `write_plan_committed`,
`write_goal_committed`).

Push policy: silent on iter-done-ok; pushes on `target_hit`, 2-iter
regression, 2-iter reviewer reject, phase error, 30-min stall, or
decision-needed. 5-min dedup on (level, summary). Channels are configured
via env vars (`AUTOLOOP_WECHAT_RECIPIENT`, `AUTOLOOP_WECHAT_ACCOUNT`,
`AUTOLOOP_WHATSAPP_RECIPIENT`); an unset channel is silently skipped and
the fallback chain moves to the next tier (email via push-api-skill is
the final tier).

Auto-compact: per-agent thresholds (Planner 80%, Coder/Reviewer 70%) on
`getStats().contextPercent`; `/compact` dispatched with a role-specific
preservation hint; 30 s cooldown; surfaces as a `compact` SSE event.

### Added — embedded dashboard

Single-page vanilla dashboard at `GET /dashboard`. Two tabs:

- **Autoloop**: list of runs in left rail; click into one for a 3-pane
  view (Planner ⇄ user + chat composer / Coder activity / Reviewer
  verdicts). Top bar shows iter/status/push count; bottom strip shows
  recent pushes.
- **Council**: list of council sessions + live agent-response stream
  with round-by-round verdicts and consensus marker.

Backend HTTP/SSE: `GET /autoloop/list`, `/autoloop/<id>/state`,
`/autoloop/<id>/push_log`, `/autoloop/<id>/events`, and the same shape
for `/council/{list,<id>/state,<id>/events}`.

### Changed

- Build now `rm -rf dist` before `tsc` so renamed/relocated sources can't
  leave stale artefacts behind.

## [3.5.3] - 2026-05-10

### Added — auto-compact on context-budget threshold

Each agent session is monitored after every turn via `getStats().contextPercent`.
When it crosses the per-agent threshold the dispatcher dispatches `/compact`
with an agent-specific summary hint:

| Agent    | Default threshold | What `/compact` is told to preserve                                                                   |
| -------- | ----------------- | ----------------------------------------------------------------------------------------------------- |
| Planner  | 80%               | current plan / goal, decisions with the user, what's been tried + rejected, user prefs, iter verdicts |
| Coder    | 70%               | codebase familiarity, attempted patches, current working state, plan + goal                           |
| Reviewer | 70%               | fakery patterns caught, recent metrics, structural rules from goal.json                               |

Per-run override via `compactThresholds: { planner?, coder?, reviewer? }` on
the dispatcher config. 30-second cooldown prevents back-to-back compactions.

Surfaces as a new `compact` SSE event on `/autoloop/<id>/events` (alongside
`planner_reply` / `coder_reply` / `reviewer_reply`); the embedded dashboard
renders it as an inline `[auto-compact 82% ≥ 80% — /compact dispatched]`
system entry in the relevant pane.

Closes the last design-doc deferred item (auto-compact, design doc §7.1).
Manual `autoloop_reset_agent` still available for nuclear reset.

## [3.5.2] - 2026-05-10

### Fixed

- Autoloop HTTP routes (`/autoloop/<id>/state`, `/autoloop/<id>/push_log`,
  `/autoloop/<id>/events`) returned 404 in 3.5.0 and 3.5.1 because the
  regex patterns were `/^\/autoloop\/v2\/.../` (left-over from when the
  paths still had a `/v2/` prefix); the `/v2/` was stripped from URLs in
  the 3.5.0 collapse but the escaped slashes in the regex source weren't
  caught by the rename. Reported by `/dashboard` failing to populate the
  detail pane.

  `/autoloop/list` was unaffected (its match was a literal string compare,
  not a regex), so the dashboard sidebar populated correctly while the
  detail / push_log / SSE endpoints all 404'd.

## [3.5.1] - 2026-05-10

### Added — embedded dashboard

Single-page vanilla dashboard at `GET /dashboard`, served by the embedded
HTTP server. Two tabs:

- **Autoloop** — list of active runs in the left rail; selecting one shows a
  3-pane view: Planner ⇄ user (with chat composer), Coder activity, Reviewer
  verdicts. Top bar surfaces `status / iter / subagents_spawned / push count`;
  bottom strip shows the last 20 push events. Live via SSE on `/autoloop/<id>/events`.
- **Council** — list of active council sessions; selecting one shows the
  agent-response stream (round-by-round, with a consensus marker on
  `agent-complete`). Live via SSE on `/council/<id>/events` (new in this release).

Zero new dependencies — single static `src/dashboard/index.html` (~870 lines,
inline CSS + vanilla JS using `EventSource`). Visual blueprint cribbed from
`webchat/app/council/council.module.scss` so colours and spacing match.

### Added — council SSE/HTTP endpoints

Mirrors the autoloop endpoints shipped in 3.5.0:

- `GET /council/list` — all council sessions known to the manager
- `GET /council/<id>/state` — current `CouncilSession` snapshot
- `GET /council/<id>/events` — SSE stream of `snapshot` + `council-event`
  events (every `Council` emit lands here)

`SessionManager` gains `councilList()` and `getCouncil(id)` helpers.

### Build

`scripts/postbuild.mjs` now copies non-TS dashboard assets from
`src/dashboard/` into `dist/src/dashboard/` so the published package serves
the page identically to dev.

## [3.5.0] - 2026-05-10

### ⚠️ Breaking — Autoloop replaced with three-agent architecture

The `autoloop_*` plugin tools shipped in 3.4.x kept their **names** but their
**signatures and semantics changed**. Specifically:

- `autoloop_start` now takes `{ run_id, workspace }` — no longer takes
  `plan_path` / `goal_path` (the Planner authors those itself in chat).
- `autoloop_resume` / `autoloop_inject` are **gone**. Replaced by
  `autoloop_chat` (talk to Planner directly) and `autoloop_reset_agent`
  (recover a drifted Coder/Reviewer).
- `tasks/<id>/state.json` schema is different. Old-shape ledgers from 3.4.x
  cannot be resumed by 3.5.x.
- Removed exports: the old phase-machine `AutoloopRunner`, plus `GoalSpec`
  / `GateSpec` / `ScalarSpec` / `AutoloopPhase` / `RatchetOutput` / etc
  (those were specific to the old phase machine; the new architecture's
  goal.json is free-form Planner-authored JSON).

If you have scripts calling 3.4.x autoloop tools, they will fail. Migration:
swap to `autoloop_start { run_id, workspace }` + `autoloop_chat` + give the
Planner a sentence describing the goal instead of writing plan.md/goal.json
yourself.

### Added — three-agent autoloop architecture

Replaced the single-threaded phase machine (BOOTSTRAP → PROPOSE → EXECUTE →
MEASURE → RATCHET → COMPRESS, fresh session per phase) with **three
persistent agents**:

- **Planner** (Opus) — your chat interface. Long-lived. Owns strategy,
  writes plan.md / goal.json, decides when to push you.
- **Coder** (Sonnet) — receives directive, makes the change, runs the
  evaluator, emits structured iter_complete.
- **Reviewer** (Sonnet, sandboxed cwd) — distrustful audit. Decides
  advance / hold / rollback per iter.

**Why:** the old machine paid context-rebuild cost every phase (token
waste) and had no specialisation accumulation. Persistent agents keep
codebase familiarity / fakery patterns warm across iterations.

**Plugin tools**: `autoloop_start`, `autoloop_chat`, `autoloop_status`,
`autoloop_list`, `autoloop_stop`, `autoloop_reset_agent`.

**Planner control** via fenced ` ```autoloop ` JSON blocks the dispatcher
parses out of every reply: `notify_user`, `spawn_subagents`,
`send_directive`, `pause_loop`, `resume_loop`, `terminate`,
`update_push_policy`, `write_plan_committed`, `write_goal_committed`.

**Push policy** (default): silent on iter-done-ok; push on target_hit,
2-iter regression, 2-iter reviewer reject, phase error, 30-min stall, or
explicit decision-needed. WeChat → WhatsApp → email fallback chain
(mirrors push-api-skill SKILL.md §B). 5-minute dedup on (level, summary).

**Backend SSE/HTTP** for the upcoming 3-pane UI:

- `GET /autoloop/list`
- `GET /autoloop/<id>/state`
- `GET /autoloop/<id>/push_log`
- `GET /autoloop/<id>/events` — SSE: `snapshot` / `message` / `state` /
  `push` / `iter_done` / `planner_reply` / `coder_reply` / `reviewer_reply`
  / `terminated`

**Ledger** under `<workspace>/tasks/<run_id>/`: `plan.md`, `goal.json`,
`push_log.jsonl`, `iter/<n>/{directive,eval_output,diff.patch,verdict}.json`,
`reviewer_sandbox/` (Reviewer cwd; runner restages per-iter artifacts).

**Validated**: live e2e smoke converged the buggy add_two scenario in one
iter with Opus Planner + Sonnet × 2.

### Deferred (v3.5.x follow-ups)

- **Auto-compact on token-budget threshold** — manual `autoloop_reset_agent`
  covers the same recovery paths today.
- **WeChat-inbound replies → Planner** — currently one-way push; reply via
  webchat / `autoloop_chat`.
- **ChatGPT-Next-Web 3-pane UI** — separate cross-repo PR (backend
  contract is shipped in this release).

## [3.4.2] - 2026-05-10

### Changed

- Minor wording cleanup in autoloop reference docs and CHANGELOG. No functional changes; the 3.4.1 release is identical in behaviour. Use 3.4.2 going forward.

## [3.4.1] - 2026-05-10

### Fixed — autoloop production-readiness pass

After end-to-end smoke and Scenario 2 (paper review) live runs, five fixes:

- **Cost tracking via `manager.getCost()`** — replaced events-based extraction (which silently returned `$0` because the event stream is empty without `bare:true`) with `readCostUsd(manager, sessionName, result)` that queries the session's authoritative cost before stop. Verified: smoke now reports `$0.40` (was `$0.00`).
- **`autoloop_resume` tool + SessionManager.autoloopResume()** — recover from orchestrator process death (gateway restart, OOM, machine reboot). Reads `tasks/<id>/state.json` + `plan.md` + `goal.json`, skips BOOTSTRAP, git-resets workspace to last best (or `bootstrap_sha` baseline), continues from next iter. Refuses to resume already-terminated runs.
- **`ScalarSpec.extract_timeout_sec`** — separates the scalar's shell wall-clock from the LLM-call cap. Default 600s; for long ML evals set e.g. `14400` (4h) in `goal.json`. Previously shared `per_iter_timeout_ms`.
- **Scope discipline in propose + ratchet prompts** — `plan.md`'s `## Scope` / `## Constraints` / `## Read-only files` / `## Allowed paths` blocks are now HARD constraints. RATCHET rule #2 is "Scope violation → reset" (between gate-regression and aspirational-only). PROPOSE prompt explicitly enumerates how to interpret each constraint type. Default to narrower interpretation when ambiguous.
- **`state.json.bootstrap_sha`** — captured after BOOTSTRAP succeeds. Used by `gitReset` and `autoloop_resume` as a stable rollback floor when no `best` exists yet (avoids the previous `HEAD~1` ping-pong on failed proposes during early iters).

### Fixed — earlier post-merge fixes already shipped under 3.4.0 are listed here for completeness

- **`bare: true` removed from autoloop child sessions** — claude `--bare` skips `~/.claude/settings.json` env loading, breaking auth via the custom env loaded from settings.json. Real fix is upstream in `persistent-session.ts`; autoloop's workaround is to drop `bare`.
- **Robust RATCHET JSON parser** — Sonnet often wraps JSON in prose / code fences. Old parser missed → silently `{decision: "reset", reason: "malformed"}`, which rolled back every successful PROPOSE. New parser tries trim, fence-strip, and brace-balanced extraction; saves raw output to `iter/<n>/ratchet-raw.txt` for forensics.
- **Public exports** — `AutoloopRunner`, `AutoloopConfig`, type re-exports added to `src/index.ts`.

### Added — Scenario 2 starter and tests

- `scripts/scenario2-paper-review.ts` — end-to-end paper-review demo. `ARXIV_ID=<id> npx tsx scripts/scenario2-paper-review.ts` — downloads arxiv PDF, sets up workspace with structural gates (≥1500 words, 6 required sections, ≥5 citations, ≥8 slides), runs autoloop. Verified on arxiv 2210.02747 (Lipman et al, Flow Matching): 11/11 gates, 1 iter, 5 min wall-clock, $0.87 with sonnet/sonnet.
- `scripts/test-resume.ts` — start, stop after BOOTSTRAP, fresh SessionManager + `autoloopResume`, verify pytest passes.
- `scripts/test-multi-iter.ts` — workspace with 4 independent bugs in 4 files, verifies multi-iter ratcheting, monotonic `metric.json`, ≥2 propose commits on the autoloop branch.

### Known limitations

- Multi-day runs are still vulnerable to mid-phase process death — `autoloop_resume` only handles "between phases" deaths cleanly. Mid-COMPRESS or mid-RATCHET pipe death may leave inconsistent ledger.
- Scenario 1 (real ML training loop on remote box) needs `ssh <remote-host> …` wrapped inside `extract_cmd`. Native remote runner is a v2 item.

## [3.4.0] - 2026-05-10

### Added — `autoloop` (autonomous workspace iteration)

New first-class feature alongside session / council / ultraplan / ultrareview. Given a git workspace, a `plan.md` (intent), and a `goal.json` (success criteria with scalar and/or gates), the loop runs autonomously until the goal is met, max iters/cost is hit, or the user stops it.

- **Phase machine**: `BOOTSTRAP → { PROPOSE → EXECUTE → MEASURE → RATCHET → maybe COMPRESS }* → TERMINATED`
- **Asymmetric ratchet reviewer**: separate process, sandboxed cwd (cannot read workspace source), stdin-only artifact passing, JSON-only decision output. Default verdict is reset; commit requires positive evidence (see `configs/autoloop-ratchet-prompt.md`)
- **Two scenarios covered by one schema**: scalar-driven (Karpathy autoresearch shape) and gate-driven (paper deep-research shape with aspirational gates)
- **Push hooks**: async via `openclaw message send` (configurable). Triggers on new-best, plateau, aspirational gate proposed, termination, hard error. Inner loop never blocks on stdin
- **Kill switches**: per-iter wall-clock (process-group SIGKILL via `spawn detached: true`), `max_iters`, `max_cost_usd`. Token cap alone does not catch hung subprocesses
- **Atomic ledger**: `tasks/<id>/{plan.md, goal.json, current.md, state.json, metric.json, history.md, iter/<n>/...}` co-located with the workspace so `git reset` reverts ledger and code atomically
- **State schema supports population from day 1**: `state.json.tree.children_iters` is a list, even though v1 runs serial — future N-worktree mode reuses the same ledger
- **Tools**: `autoloop_start`, `autoloop_status`, `autoloop_list`, `autoloop_inject`, `autoloop_stop`
- **SSE endpoint**: `GET /autoloop/<id>/events` streams phase / state / push events. Frontend (webchat) deferred to a future release

Reference: `skills/references/autoloop.md`.

**Defaults** (cost not optimised per user direction): `propose=opus, ratchet=opus`, `max_iters=200`, `max_cost_usd=200`, `compress_every_k=10`, `per_iter_timeout_ms=600000`. Override via `goal.json.termination` or `autoloop_start` parameters.

Resume after process death is **not** supported in v1 — if the orchestrator process dies, `state.json` and `current.md` are intact but the loop must be restarted. Running concurrent autoloops on the same workspace is not supported (they would race on the same git branch).

## [3.3.1] - 2026-05-07

### Fixed

- **#60 — `/plan` isn't available in this environment.** The `plan: true` option in `sendMessage` previously prepended `/plan` to the message, which is a Claude Code interactive-only slash command not available in `--stream-json` mode or any other engine. Replaced with a universally compatible instruction-based planning prefix (`[Planning Mode] ...`) in both `persistent-session.ts` and `persistent-custom-session.ts`. Tested across Claude Code, Codex, and Gemini.

## [3.3.0] - 2026-05-06

### Added — `engine: 'opencode'` for [sst/opencode](https://github.com/sst/opencode)

New first-class engine wrapper alongside Claude / Codex / Gemini / Cursor. Wraps `opencode run --format json --dangerously-skip-permissions` as a one-shot per `send()`.

- Parses opencode's NDJSON envelope (`{ type, timestamp, sessionID, ...data }`) with `text`, `reasoning`, `tool_use`, `step_start`, `step_finish`, `error` event types
- `text` and `tool_use` are cumulative snapshots keyed by `part.id` / `part.callID`; the parser diffs them so `onText` callbacks receive streaming deltas and tool-call counts only increment on first sight
- Real token usage from `step_finish.part.tokens.{input, output, cache.read}` (falls back to estimation if no `step_finish` arrives)
- `--model` is passed through only when the configured model contains a `/` (opencode's `provider/model` convention); otherwise opencode's default applies
- Wrapper closes child stdin immediately after spawn (opencode otherwise blocks waiting for EOF and the subprocess hangs)
- Auth: opencode reads either its own credential store (`opencode auth login`) **or** the standard provider env vars (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, …); the wrapper passes through the parent process env unchanged
- New env var `OPENCODE_BIN` to override the binary path (defaults to `opencode`)
- 17 unit tests covering the parser; verified end-to-end against opencode CLI **1.1.40** with both a plain text send (`say hi`) and a tool-calling send (`create hello.txt`)

Schema is undocumented upstream and the project releases nearly daily — pin a version in CI if you depend on field names.

## [3.2.0] - 2026-05-06

### Fixed

- **#57 — `dist/index.js` missing.** OpenClaw's plugin loader resolves entry points by convention (`./dist/index.js`) rather than reading `package.json#main`, so v3.1.0 installs emitted a load-time warning. Added a `postbuild` step that writes `dist/index.js` and `dist/index.d.ts` shims re-exporting from `dist/src/index.js`. `package.json#main` is unchanged.

### Changed — Tool name collisions with OpenClaw built-ins (#58)

OpenClaw 2026.5.x ships its own `session_status` and `agents_list` tools at the gateway level. The plugin's identically-named tools triggered `plugin tool name conflict` warnings on every gateway restart, and dispatch was ambiguous when an LLM called either name. Renamed the two colliding tools:

| Before           | After                   |
| ---------------- | ----------------------- |
| `session_status` | `coding_session_status` |
| `agents_list`    | `coding_agents_list`    |

No aliases — the conflicting names couldn't be invoked reliably anyway. All other tool names (and the rest of the API surface) are unchanged. If you have callers that hard-coded these two names, update them.

## [3.1.0] - 2026-05-04

### Breaking — Hard Brand Cleanup

- Removed the `claude-code-skill` CLI alias; `clawo` is now the only package binary.
- Removed the deprecated `claude_*` tool aliases from plugin registration and `openclaw.plugin.json` contracts.
- Removed the `skills/claude-code-skill/` back-compat symlink.

### Removed

- Removed old-name references from current docs, help text, examples, skill text, comments, package metadata, and proxy identifiers outside explicit migration/history material.

### Changed

- Bumped the package version to `3.1.0`.
- Updated tests to assert that only engine-neutral tool names are registered.
- Added canonical plugin proxy route `/v1/claw-orchestrator-proxy`; the old `/v1/claude-code-proxy` route remains registered as a compatibility alias for callers that did not receive a v3.0 deprecation window.
- Added canonical CLI base URL override env var `CLAWO_API_URL`; `CLAUDE_CODE_API_URL` remains accepted as a fallback for callers that did not receive a v3.0 deprecation window.
- Kept the install-time cleanup for stale `openclaw-claude-code` plugin config so direct v2.x -> v3.1 upgrades still remove legacy OpenClaw entries; also restored the symmetric `npm ls -g` warning when the deprecated global package is still installed, so users on a v2.x -> v3.1 jump are reminded to `npm uninstall -g @enderfga/openclaw-claude-code` at their convenience.

## [3.0.0] - 2026-05-04

### Brand Rebrand

Project repositioned as **Claw Orchestrator** — a multi-engine coding-agent runtime for claw-style agent systems. Runs standalone, with first-class OpenClaw plugin support and a path to other claw-style agent platforms.

- npm package renamed: `@enderfga/openclaw-claude-code` → `@enderfga/claw-orchestrator`. The old package has been deprecated on npm with a moved-to message; existing installs keep working.
- GitHub repository renamed: `Enderfga/openclaw-claude-code` → `Enderfga/claw-orchestrator`. GitHub auto-redirects existing URLs and clones; `install.sh` raw URL is now `https://raw.githubusercontent.com/Enderfga/claw-orchestrator/main/install.sh`.
- OpenClaw plugin id renamed: `openclaw-claude-code` → `claw-orchestrator`. The new `install.sh` strips legacy v2.x entries from `~/.openclaw/openclaw.json` automatically on upgrade and warns if the legacy global package is still installed.
- CLI binary renamed: `claude-code-skill` → `clawo`. The old binary remains installed as an alias for the v3.0.x line and will be removed in v3.1.
- Skill name renamed: `claude-code-skill` → `claw-orchestrator`. The `skills/claude-code-skill/` directory is preserved as a back-compat symlink for the v3.0.x line.
- Banner updated.
- Log prefixes updated from `[openclaw-claude-code]` to `[claw-orchestrator]`.

### Breaking — Tool API rename (with deprecation aliases)

The 17 `claude_*`-prefixed tools were renamed to engine-neutral names. The old names remain registered as deprecated aliases for the v3.0.x line and will be removed in v3.1. The `codex_*`, `council_*`, `ultraplan_*`, `ultrareview_*` tool names are unchanged.

| Old name (alias, deprecated)   | New name (canonical)    |
| ------------------------------ | ----------------------- |
| `claude_session_start`         | `session_start`         |
| `claude_session_send`          | `session_send`          |
| `claude_session_stop`          | `session_stop`          |
| `claude_session_list`          | `session_list`          |
| `claude_sessions_overview`     | `sessions_overview`     |
| `claude_session_status`        | `session_status`        |
| `claude_session_grep`          | `session_grep`          |
| `claude_session_compact`       | `session_compact`       |
| `claude_agents_list`           | `agents_list`           |
| `claude_team_list`             | `team_list`             |
| `claude_team_send`             | `team_send`             |
| `claude_session_update_tools`  | `session_update_tools`  |
| `claude_session_switch_model`  | `session_switch_model`  |
| `claude_project_purge`         | `project_purge`         |
| `claude_session_send_to`       | `session_send_to`       |
| `claude_session_inbox`         | `session_inbox`         |
| `claude_session_deliver_inbox` | `session_deliver_inbox` |

Calling a deprecated name still works; the tool description in OpenClaw's tool listing is prefixed with `[DEPRECATED — use <new-name>; this alias is removed in v3.1]` to nudge migration.

The plugin manifest (`openclaw.plugin.json`) `contracts.tools` now lists 35 canonical tools plus 17 deprecated aliases (52 entries total) so both old and new names remain discoverable.

### Fixed

- **CLI version reporting** — `clawo --version` (and the legacy `claude-code-skill --version`) now correctly reads the package version. Previously resolved `../package.json` relative to `dist/bin/cli.js`, which silently fell back to `0.0.0`.

### Migration Guide

```bash
# 1. Uninstall the old package
npm uninstall -g @enderfga/openclaw-claude-code

# 2. Install the new package
npm install -g @enderfga/claw-orchestrator

# 3. (If you use OpenClaw) re-run install.sh to migrate the plugin entry
curl -fsSL https://raw.githubusercontent.com/Enderfga/claw-orchestrator/main/install.sh | bash
```

Update any scripts that invoke the CLI by name from `claude-code-skill` to `clawo`. Tool callers in agents/MCP clients can continue using `claude_*` names through v3.0.x but should plan to migrate to the engine-neutral names before upgrading to v3.1.

### Unchanged

- `OPENCLAW_*` environment variables (`OPENCLAW_LOG_LEVEL`, `OPENCLAW_SERVE_MAX_SESSIONS`, `OPENCLAW_SERVE_TTL_MINUTES`, `OPENCLAW_RATE_LIMIT`, `OPENCLAW_CORS_ORIGINS`, `OPENCLAW_SERVER_TOKEN`)
- TypeScript public exports (`SessionManager`, `Council`, `PersistentClaudeSession`, etc.)
- `peerDependencies.openclaw` requirement
- Engine compatibility (Claude Code 2.1.126, Codex 0.128.0, Gemini 0.36.0, Cursor Agent 2026.03.30)

---

## [2.15.0] - 2026-05-04

### Added — Codex CLI 0.128.0 alignment + `/goal` support

Bumped tested Codex CLI from `0.118.0` to `0.128.0`. The wrapper had drifted ten minor versions; this release brings it current and adds long-horizon objective support via Codex's app-server protocol.

#### Codex `exec` path (`engine: 'codex'`)

- **Spawn args modernized**. Replaced the deprecated `--full-auto` flag with `--sandbox workspace-write` (avoids the per-spawn deprecation warning Codex 0.124+ emits). Added `--json` so output is line-delimited JSON events instead of free-form text.
- **JSONL event parser**. New parser consumes Codex's `thread.started`, `turn.started`, `item.completed` (`agent_message` and tool-use variants), and `turn.completed` events. Replaces the old char-count token estimate with the real `usage` payload (`input_tokens`, `output_tokens`, `cached_input_tokens`, `reasoning_output_tokens` — the latter two are new in Codex 0.125).
- **Per-session thread continuity**. The `thread_id` from each session's first `thread.started` event is captured and reused via `codex exec resume <id>` for subsequent sends, so the model sees prior turns instead of starting fresh each send.
- **`supportsCachedTokens: true`**. The Codex engine now reports cached input tokens and applies cached pricing in cost calculations (the path was already implemented in `BaseOneShotSession`; this just flips the flag).
- **Default model bumped** from `o4-mini` → `gpt-5.5`. New `gpt-5.5` entry added to `models.ts` (pricing currently mirrors `gpt-5.4` as a `TODO` placeholder until OpenAI publishes official numbers).
- **New `sandboxMode` field** on `SessionConfig` — `'read-only' | 'workspace-write' | 'danger-full-access'`. Defaults to `workspace-write` (matches old `--full-auto` behavior).

#### New one-shot tools

- **`codex_resume`** — wraps `codex exec resume [SESSION_ID|--last] [PROMPT]` (Codex 0.119+) for cross-process thread continuity. Returns `{ text, threadId, usage, events }`.
- **`codex_review`** — wraps `codex review [PROMPT] [--uncommitted | --base BRANCH | --commit SHA]`. Plain-text output (Codex's review subcommand does not emit JSON).

#### `/goal` long-horizon objectives — new `codex-app` engine

- **`PersistentCodexAppServerSession`** — new session class wrapping `codex app-server --listen stdio:// --enable goals`. Speaks Codex's v2 JSON-RPC 2.0 protocol over stdio. Required for `/goal` because `codex exec` has no slash-command surface.
- **`engine: 'codex-app'`** — new engine type. Long-running subprocess (one `app-server` per session); real-time streaming via `item/agentMessage/delta` notifications; cumulative token tracking via `thread/tokenUsage/updated`.
- **Goal lifecycle observation** — subscribes to `thread/goal/updated` and `thread/goal/cleared` notifications. Cached state available via `getStats().goal` and the `codex_goal_get` tool.
- **5 new tools**: `codex_goal_set`, `codex_goal_get`, `codex_goal_pause`, `codex_goal_resume`, `codex_goal_clear`. The mutation tools are convenience wrappers — internally they send `/goal <args>` as user text via `turn/start`, since Codex's v2 protocol has no client-side goal-mutation RPCs (verified via `codex app-server generate-json-schema`). Each tool errors clearly when called against a non-`codex-app` session.

> **Feature-flag risk.** The `goals` feature is marked "under development" in Codex 0.128.0 and has a known bug (issue #20591). The session class always passes `--enable goals` so it works the moment upstream stabilizes; during the transition some goal commands may fail server-side. The wrapper layer is unaffected by upstream churn.

#### Skipped

`codex cloud`, `codex apply`, MCP-server management subcommands, `codex exec-server`, `codex sandbox`, the `@openai/codex-sdk` npm package — all noted in research but deferred. None affect existing wrapper behavior.

## [2.14.2] - 2026-05-04

### Added — Claude Code CLI 2.1.122 → 2.1.126 sync

Bumped the tested Claude CLI from `2.1.121` to `2.1.126`. Net-new surface from this window:

- **`bedrockServiceTier`** (CLI 2.1.122) — new `SessionConfig` field. Sets `ANTHROPIC_BEDROCK_SERVICE_TIER`, which the CLI forwards as the `X-Amzn-Bedrock-Service-Tier` header. Values: `default | flex | priority`. Only effective when routing through AWS Bedrock.
- **`claude_project_purge` tool** (CLI 2.1.126) — wraps `claude project purge` to delete Claude Code project state (transcripts, tasks, file history, config entry). **Defaults to dry-run** for safety; pass `dry_run: false` to actually delete. Supports per-path purge or `all: true`.

Skipped (passive / interactive-only): OTel numeric attribute fix and `invocation_trigger` (passive — no wrapper change), `/v1/models` gateway discovery (handled at the gateway, not here), `--dangerously-skip-permissions` scope expansion, PowerShell primary-shell improvements, `/resume` PR-URL search.

## [2.14.1] - 2026-04-29

### Fixed

- **`team_list` / `team_send` on Claude engine** — earlier code assumed Claude Code CLI exposed `/team` and `@teammate` as user-facing commands. They do not. `team_list` returned `Unknown command: /team` and `team_send` sent the message as plain prose with a stray `@name` prefix. Both tools now use the same engine-agnostic virtual-team layer (cross-session inbox routing) for every engine. Claude Code's native experimental Agent Teams (`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`, v2.1.32+) is an in-process TUI mechanism with no stdin-driven messaging surface, so a subprocess wrapper cannot drive it. Thanks @shendiid ([#48](https://github.com/Enderfga/openclaw-claude-code/issues/48))
- Removed unused `TEAM_LIST_TIMEOUT_MS` and `TEAM_SEND_TIMEOUT_MS` constants
- Updated README, SKILL.md, and `multi-engine.md` to describe the unified virtual-team behavior

## [2.14.0] - 2026-04-28

### Added — Claude Code CLI 2.1.121 sync

Bumped the tested Claude CLI from `2.1.111` to `2.1.121`. New `SessionConfig` fields:

- **`forkSubagent`** — sets `CLAUDE_CODE_FORK_SUBAGENT=1` to fork subagent for non-interactive sessions
- **`enableToolSearch`** — sets `ENABLE_TOOL_SEARCH=1` to enable Vertex AI tool search
- **`otelLogUserPrompts`** — sets `OTEL_LOG_USER_PROMPTS=1` for OpenTelemetry user prompt logging
- **`otelLogRawApiBodies`** — sets `OTEL_LOG_RAW_API_BODIES=1` for OpenTelemetry raw API body logging (debug only)
- **`xhigh` effort level** — new Opus 4.7 effort tier between `high` and `max`. Triggers `ultrathink` prefix on user messages, same as `high` and `max`
- **`stats.pluginErrors`** — captured from `system/init` event when CLI plugins fail to load due to unmet dependencies (`{plugin, reason}[]`)

Distributed tracing (`TRACEPARENT` / `TRACESTATE`) is automatically forwarded since the parent process env is inherited by the child — no new code needed, just set them in the parent before starting the session.

### Notes — behavior changes from upstream Claude CLI 2.1.121

- `--agent` / `--print` now enforce agent frontmatter `permissionMode`, `tools`, and `disallowedTools` (previously advisory). Affects `council` agent personas.
- `Bash(find:*)` permission rule no longer auto-approves `find -exec` or `find -delete`. If you were relying on the previous behavior, add explicit rules.
- `--dangerously-skip-permissions` now also skips prompts for `.claude/skills/`. Treat with care.

## [2.13.1] - 2026-04-28

### Fixed

- **Windows path resolution in council** — replaced manual `import.meta.url.replace('file://', '')` with `fileURLToPath()` in `src/council.ts`. The hand-rolled stripping left a leading `/` on Windows file URLs (`file:///C:/...` → `/C:/...`), breaking config path resolution and the project-directory safety check. Thanks @shendiid ([#47](https://github.com/Enderfga/openclaw-claude-code/pull/47))
- **Council safety check now uses `path.relative` instead of POSIX-only `'/'` separator** — the `moduleRoot + '/'` prefix check was Windows-incorrect (`\` vs `/`); now uses `path.relative()` so the safety guard works across platforms

## [2.13.0] - 2026-04-16

### Added

- **Claude Code CLI 2.1.111 support** — updated tested version from 2.1.91 to 2.1.111
- **Hook event streaming** — `includeHookEvents` option passes `--include-hook-events` for PreToolUse/PostToolUse lifecycle events
- **Permission delegation** — `permissionPromptTool` option passes `--permission-prompt-tool` for non-interactive MCP-based permission handling
- **Prompt cache optimization** — `excludeDynamicSystemPromptSections` option passes `--exclude-dynamic-system-prompt-sections` to improve prompt cache hit rate. Auto-enabled when `bare: true`
- **1-hour prompt cache** — `enablePromptCaching1H` option sets `ENABLE_PROMPT_CACHING_1H=1` env var for 1-hour cache TTL. Auto-enabled when `bare: true`
- **Debug control** — `debug` and `debugFile` options pass `--debug` and `--debug-file` for targeted debug output by category
- **GitHub PR sessions** — `fromPr` option passes `--from-pr` to resume sessions linked to a pull request
- **MCP Channels** — `channels` and `dangerouslyLoadDevelopmentChannels` options for MCP channel subscriptions (research preview)
- **API retry tracking** — `system/api_retry` events are now parsed, with `retries` and `lastRetryError` exposed in session stats
- **Smart defaults** — `bare: true` now auto-enables `--exclude-dynamic-system-prompt-sections` and `ENABLE_PROMPT_CACHING_1H=1` unless explicitly disabled

## [2.12.2] - 2026-04-16

### Fixed

- **OpenAI-compat: eliminated periodic 30–50s latency spikes** — tool definitions (`<available_tools>`) are now embedded in the session system prompt at create time instead of being prepended to every user message. For callers with many tools (e.g. 90+ MCP tools, ~50 KB payload), this enables reliable Anthropic prompt cache hits and eliminates a class of latency spikes that occurred every ~4 calls. Warm call latency drops from 3–45s (with spikes) to a stable 3–4s ([#43](https://github.com/Enderfga/openclaw-claude-code/pull/43))
- **OpenAI-compat: session key now includes tool fingerprint** — prevents two callers with the same system prompt but different tool lists from sharing a stale session
- **OpenAI-compat: extracted `buildSessionSystemPrompt()` helper** — deduplicated near-identical prompt strings, improved testability

### Added

- **Opt-out env var `OPENAI_COMPAT_TOOLS_PER_MESSAGE=1`** — restores pre-fix per-turn tool injection for callers that mutate their tool list within a single session
- 13 new unit tests covering tool fingerprinting, system prompt construction, and env var parsing (421 total)

## [2.12.1] - 2026-04-14

### Fixed

- **Proxy: configurable Anthropic base URL** — three-layer fallback (`ANTHROPIC_BASE_URL` env var → `~/.openclaw/openclaw.json` providers → official API), enabling MiniMax and other Anthropic-compatible endpoints without patching code
- **Proxy: removed hardcoded `minimax-portal` provider preference** — now uses first provider with a `baseUrl` from config, making the fallback generic
- **Proxy: base URL resolution cached** — avoids synchronous filesystem reads on every request
- **Proxy: config parse errors now logged** — `console.warn` instead of silent swallow
- **Skill directory** — added `skills/claude-code-skill/` subdirectory symlink for OpenClaw skill loader compatibility

### Changed

- `skills/claude-code-skill/SKILL.md` is a symlink to `skills/SKILL.md` (single source of truth)

## [2.12.0] - 2026-04-13

### Added

- **Structured logging** — new `Logger` interface with `createConsoleLogger(prefix)` and `nullLogger`. Log level controlled via `OPENCLAW_LOG_LEVEL` env var (debug/info/warn/error). SessionManager and Council now accept optional `logger` parameter instead of using bare `console.*`
- **`BaseOneShotSession` base class** — shared abstract class for one-shot (process-per-send) engines. Eliminates ~600 lines of duplication across Codex, Gemini, and Cursor session implementations
- **`CircuitBreaker` class** — extracted from SessionManager into standalone module (`src/circuit-breaker.ts`) with `check()`, `recordFailure()`, `reset()`, `getStatus()` API
- **`InboxManager` class** — extracted cross-session messaging from SessionManager into standalone module (`src/inbox-manager.ts`) with `sendTo()`, `inbox()`, `deliverInbox()`, `clear()` API
- New exports: `BaseOneShotSession`, `OneShotEngineConfig`, `Logger`, `createConsoleLogger`, `nullLogger`, `CircuitBreaker`, `InboxManager`, `SessionLookup`

### Fixed

- **openai-compat: unsafe type assertion in `parseToolCallsFromText`** — tool call array elements are now validated at runtime before use, preventing crashes on malformed model output
- **gemini-session / cursor-session: redundant dead branches** — merged identical error-handling branches in process close handlers
- **Sensitive content removed** — cleaned internal service references and personal paths from code comments and documentation examples

### Changed

- `PersistentCodexSession` now extends `BaseOneShotSession` (317 → 120 lines)
- `PersistentGeminiSession` now extends `BaseOneShotSession` (419 → 238 lines)
- `PersistentCursorSession` now extends `BaseOneShotSession` (441 → 264 lines)
- `SessionManager` reduced from ~1704 to ~1596 lines via CircuitBreaker and InboxManager extraction
- All `console.log/warn/error` calls in SessionManager and Council replaced with injected `Logger`
- `skills/SKILL.md` examples updated from CLI format to tool-call format

## [2.11.1] - 2026-04-11

### Fixed

- **openai-compat: `--system-prompt` replaces CLI default tools during function calling** — when tools are provided via the OpenAI API, the bridge now uses `--system-prompt` (replace mode) instead of `--append-system-prompt` to suppress Claude Code's built-in tools, preventing the agent from executing host tools instead of returning `tool_calls`
- **openai-compat: `tool_calls` arguments not always valid JSON** — `parseToolCallsFromText` now ensures the `arguments` field is always a JSON string, wrapping raw values in a JSON object when needed
- **openai-compat: only first `<tool_calls>` block parsed** — all `<tool_calls>` blocks in a response are now parsed, with output limited to one block per response to match the OpenAI protocol
- **openai-compat: single-block restriction in tool prompt removed** — `buildToolPromptBlock` no longer restricts the prompt to a single tool definition block, allowing multi-tool prompts
- **openai-compat: `<tool_result>` tags leaked into response content** — response text is now stripped of `<tool_result>` tags before being returned to the client
- **openai-compat: tool results processed even when last message is not tool role** — tool result serialization now only triggers when the last non-system message has `role: 'tool'`, preventing stale tool results from being re-injected on user follow-ups
- **openai-compat: ephemeral sessions not cleaned up** — sessions created for one-shot `/v1/chat/completions` requests without an `X-Session-Id` are now stopped immediately after the response completes

## [2.11.0] - 2026-04-10

### Added

- **OpenAI function calling support for openai-compat endpoint** — the `/v1/chat/completions` bridge now supports the full OpenAI tool use protocol:
  - Accepts `tools` array from requests (previously silently dropped)
  - Injects tool definitions into the prompt via `<available_tools>` block
  - Parses `<tool_calls>` tags from model responses into proper `message.tool_calls` format
  - Returns `finish_reason: 'tool_calls'` when tool calls are detected
  - Supports `tool` role messages for multi-turn tool result injection
  - Streaming mode buffers response when tools present, emits `delta.tool_calls` chunks
  - For Claude engine: disables CLI built-in tools (`--tools ""`) to prevent the agent from executing tools on the host instead of returning `tool_calls`
- New exported functions: `buildToolPromptBlock()`, `parseToolCallsFromText()`, `serializeToolResults()`
- 19 new unit tests for function calling (tool prompt building, response parsing, tool result serialization, multi-turn flow)

### Fixed

- **openai-compat session cwd** — uses empty temp directory instead of `process.cwd()` to prevent the CLI from loading CLAUDE.md and workspace context from the serve directory
- **`tools: ''` falsy check** — empty string is now correctly passed through as `--tools ""` (previously skipped due to truthiness check)

## [2.10.0] - 2026-04-10

### Added

- **Custom Engine (`engine: 'custom'`)** — integrate any coding agent CLI without writing engine-specific code. Users provide a `CustomEngineConfig` that maps CLI flags to OpenClaw session concepts. Supports two modes:
  - **Persistent** (`persistent: true`) — long-running subprocess with stream-json I/O over stdin/stdout (for Claude Code-compatible CLIs)
  - **One-shot** (`persistent: false`, default) — new process per `send()` (for simpler CLIs)
- Full config surface: binary path, flag mappings, permission mode translation, pricing, context window, env vars, stderr sanitization patterns
- Custom engines work in **council** — set `engine: 'custom'` + `customEngine` on agent personas
- New source file: `src/persistent-custom-session.ts` implementing `ISession`
- New type: `CustomEngineConfig` in `src/types.ts`
- New export: `PersistentCustomSession` from package entry point

## [2.9.4] - 2026-04-09

### Fixed

- **openai-compat: system prompt not injected for non-Claude engines** — Cursor, Codex, and Gemini CLIs don't support `--append-system-prompt`, so the upstream caller's system prompt (OpenClaw agent identity, tool definitions, workspace context) was silently dropped. Now prepended as `<system>...</system>` to the user message on every turn for non-Claude engines.
- **openai-compat: removed forceNonStream** — returning JSON when the gateway sent `stream: true` caused a protocol mismatch; the OpenAI SDK expected SSE, so webchat received no reply. Streaming with the fixed heartbeat comment format handles cold-start delay correctly.

### Added

- **Cursor Auto model routing** — `model: "auto"` now resolves to the `cursor` engine, enabling Cursor's unlimited Auto mode as a primary backend via the OpenAI-compat bridge.
- **openai-compat: optional status webhook (`OPENAI_COMPAT_STATUS_URL`)** — best-effort `POST` JSON `{ state, activity, tool }` at request start, on each CLI `tool_use` event (human-readable `activity`), when the turn completes (`state: idle`), and on handler failure (so UIs don't stick on `thinking`). Enables a webchat status bar or other dashboard to show live agent activity without parsing SSE.

## [2.9.3] - 2026-04-09

### Fixed

- **openai-compat: persistent CLI destroyed every turn (#40)** — `extractUserMessage()`'s `nonSystemMessages.length <= 1` heuristic fired on every request for clients that forward only the latest user turn (OpenClaw main agent, cron jobs, subagents), causing `stopSession` + `startSession` on every turn, destroying the persistent CLI, and preventing Anthropic prompt caching from ever warming. The heuristic is now off by default; clients that want the old behavior set `OPENAI_COMPAT_NEW_CONVO_HEURISTIC=1`. All clients can still force a reset via `X-Session-Reset: 1` (now also accepted case-insensitively with whitespace).
- **openai-compat: unkeyed callers collapsed onto one shared session (#40)** — `resolveSessionKey()` returned the literal string `'default'` when neither `X-Session-Id` nor `user` was set, so multi-caller setups all shared one `openai-default` plugin session and could see each other's `appendSystemPrompt` (a privacy leak across distinct callers). Now falls back to `'sys-<sha1(model + systemPrompt)>'` so distinct callers land on distinct sessions.
- **openai-compat: session key ignored requested model (#40)** — two callers with the same system prompt but different requested models collided onto one session and silently got responses from whichever model the session was created with. Model is now mixed into the hash input.
- **session-manager: concurrent `sendMessage()` race on the same session** — `PersistentClaudeSession`'s single-slot `_streamCallbacks` and shared `TURN_COMPLETE` listener could race when two callers sent on the same session simultaneously, causing the second caller to receive the first caller's response. `SessionManager.sendMessage()` now serializes per-session via a chained promise, with failure isolation so a thrown send doesn't poison the chain.
- **openai-compat: SSE heartbeat killed streaming for OpenAI SDK clients** — `writeSSE(':keepalive')` produced `data: :keepalive\n\n` which the OpenAI SDK's `SSEDecoder` tried to `JSON.parse`, throwing `SyntaxError` and aborting the stream. Replaced with a proper SSE comment (`': keepalive\n\n'`), interval increased from 15s to 30s. This was the root cause of `outputs: []` when the OpenClaw gateway's agent loop (43KB system prompt, >15s first-token latency) streamed through the bridge.
- **openai-compat: new sessions forced non-streaming on first turn** — Claude CLI needs 3-15s to boot and process the system prompt. Upstream clients (OpenClaw gateway, OpenAI SDK) would close the streaming connection before the first content chunk arrived. The bridge now forces non-streaming mode for the first turn of a new session, then allows streaming on subsequent turns where the CLI is already warm (<1s first-token).
- **openai-compat: poisoned session auto-resume from disk** — sessions that crashed during creation (e.g. `claude` not in PATH) were persisted to `claude-sessions.json`. On every server restart, `SessionManager._doStartSession` auto-resumed the broken `claudeSessionId`, producing zero-output sessions that could never recover. OpenAI-compat sessions now set `skipPersistence: true` + `noSessionPersistence: true` so they never persist to disk and never auto-resume stale CLI state.
- **openai-compat: `content` field as array not handled** — the OpenAI API allows `content` as `string | Array<{type, text}>` (multimodal messages). `extractUserMessage` now normalizes array content via a `textOf()` helper instead of assuming string.
- **openai-compat: `OpenAIChatMessage` type too narrow** — added `role: 'tool'`, `content: null | Array`, `tool_calls`, `tool_call_id` fields. `OpenAIChatCompletionRequest` now includes `tools`, `max_completion_tokens`. These fields are accepted but intentionally not forwarded to the Claude CLI — the bridge delegates all tool use to Claude Code's own tool system.

### Added

- **`OPENAI_COMPAT_NEW_CONVO_HEURISTIC` env var** — opt-in legacy heuristic for webchat frontends that re-send the full transcript (ChatGPT-Next-Web, Open WebUI, etc).
- **`GET /v1/sessions` inspection endpoint** — lists active OpenAI-compat sessions with `cached_tokens`, `tokens_in/out`, `turns`, `context_percent`, `cost_usd`. Production observability for verifying that prompt caching is actually warming. Bearer-token gated like the rest of `/v1/*`.
- **Serve-mode tuning env vars** — `OPENCLAW_SERVE_MAX_SESSIONS` (default 32, was 5) and `OPENCLAW_SERVE_TTL_MINUTES` (default 60, was 120). Plugin-mode defaults are unchanged.
- **`skills/references/openai-compat.md`** — dedicated reference for the OpenAI-compat bridge: session keying rules, the two operator modes, env vars, smoke-test recipes.
- **Tests** — 11 new unit tests covering: positive `X-Session-Reset` (1/true/case-insensitive/whitespace), negative reset values, distinct hash by system prompt, distinct hash by model, model-only hash, legacy-heuristic env-var restore, per-session send mutex serialization, mutex recovery from a failed send.

### Important

- **Extra usage billing**: When OpenClaw's agent loop routes through this bridge, Anthropic recognizes the system prompt signature as programmatic/agent traffic and bills it against Claude Code's **extra usage** quota at standard API rates. This bridge does NOT bypass Anthropic's subscription enforcement or billing — it is not a workaround for API access restrictions.

### Credits

- Bug diagnosis (#40) by @megayounus786.

## [2.9.2] - 2026-04-05

### Fixed

- **Session creation race condition** — concurrent `startSession()` calls for the same name now check `_pendingSessions` before `sessions.has()`, preventing duplicate session creation
- **Streaming proxy timeout** — `handleStreamingResponse` now uses `fetchWithRetry` (1 retry) instead of bare `fetch`, preventing indefinite hangs on upstream failures
- **Swallowed errors in PersistentClaudeSession** — 7 empty `catch {}` blocks now log errors via `SESSION_EVENT.LOG` instead of silently ignoring them; process kill catches distinguish `ESRCH` (expected) from `EPERM` (logged)
- **Hook errors logged** — `_fireHook` catch block now emits error message instead of swallowing
- **Unsafe type casts** — removed `as unknown as` double casts in `openai-compat.ts` (body validation before cast, `usage` field added to chunk type) and `persistent-session.ts` (StreamEvent index signature makes direct cast valid)
- **`max_tokens` validation** — OpenAI-compat endpoint now rejects non-positive `max_tokens` with 400

## [2.9.1] - 2026-04-05

### Fixed

- **CLI argument parsing** — comma-separated `--allowed-tools`, `--disallowed-tools`, `--add-dir`, `--mcp-config`, and `--betas` flags now trim whitespace and filter empty entries
- **API key sanitization** — stderr redaction now catches `sk-proj-*` and other `sk-*` key formats (previously only matched `sk-ant-*`)
- **Council worktree cleanup** — if a worktree creation fails mid-batch, already-created worktrees are cleaned up instead of left dangling
- **Council history pollution** — empty agent responses are now filtered from collaboration history prompts
- **Council TTL abort** — still-running councils are aborted at TTL expiry instead of silently deleted
- **Ultraplan TTL** — still-running ultraplans are marked as error at TTL expiry

### Added

- **`estimateTokens()`** — shared token estimation utility (`~4 chars/token`), replaces 3 inline duplicates across Codex/Gemini/Cursor sessions
- **`lookupModelStrict()`** — throws for unknown models instead of returning `undefined`
- **Pricing fallback warning** — `getModelPricing()` now logs a `console.warn` when falling back to default pricing for unknown models
- **Tests: `persistent-session.test.ts`** — 31 tests for Claude CLI engine (arg assembly, events, cost, send, stderr sanitization, stop)
- **Tests: `proxy-handler.test.ts`** — 17 tests for proxy handler (routing, retry, streaming, errors)
- **Tests: `embedded-server.test.ts`** — 22 tests for HTTP server (health, auth, rate limiting, body limits, routing, CORS, errors)

### Changed

- **Model detection** — deduplicated inline `CLAUDE_PATTERNS` arrays in `persistent-session.ts` and `session-manager.ts`; both now use centralized `isClaudeModel()` from `models.ts`

## [2.9.0] - 2026-04-05

### Added

- **Centralized model registry** (`src/models.ts`) — single source of truth for all 17 models across 4 providers. Model definitions, pricing, aliases, engine mappings, context windows, and `/v1/models` list are all auto-generated from one `MODELS[]` array. Adding a model is now a one-line change
- **Per-model context window** — `contextPercent` in session stats now uses the actual model's context window (e.g. 1M for Gemini, 256k for GPT-5.4) instead of a fixed 200k assumption
- **Session engine persistence** — `engine` field is now saved/restored across session restarts, so resumed sessions pick up the correct engine without re-specifying it
- **`x-session-reset` header** — OpenAI-compat endpoint now supports an explicit `x-session-reset: true` header to force a new conversation, in addition to the existing message-count heuristic
- **Proxy retry with backoff** — non-streaming proxy requests auto-retry on 429/5xx (up to 2 retries, exponential backoff, respects `Retry-After` header)
- **SSE heartbeat** — streaming responses (both OpenAI-compat and proxy) now send `:keepalive` comments every 15s to prevent proxy/client timeouts
- **Streaming usage** — final SSE chunk in OpenAI-compat streaming now includes `usage` (prompt_tokens, completion_tokens, total_tokens)
- **Configurable rate limit** — `OPENCLAW_RATE_LIMIT` env var overrides the default per-IP rate limit

### Changed

- **`MAX_BODY_SIZE`** increased from 1 MB to 5 MB for larger request payloads
- **`RATE_LIMIT_MAX_REQUESTS`** increased from 100 to 300 per window
- **Error format consistency** — `/v1/*` routes now return OpenAI-standard `{ error: { message, type, code } }` format; internal routes keep `{ ok: false, error }` format
- **Proxy provider detection** — `resolveProvider` now correctly returns `'google'` (not `'gemini'`) as the provider name, matching the `ProviderName` type

### Removed

- **`CONTEXT_WINDOW_SIZE` constant** — replaced by per-model `getContextWindow()` from the model registry
- **Duplicate model definitions** — `MODEL_ENGINE_MAP` (openai-compat.ts), `resolveProviderModel` (handler.ts), `isGeminiModel`/`isClaudeModel` (anthropic-adapter.ts), `DEFAULT_MODEL_PRICING`/`MODEL_PRICING` (types.ts) all consolidated into `src/models.ts`

## [2.8.1] - 2026-04-05

### Changed

- **Model references updated to current flagships** — all code and docs now use current SOTA models: `gpt-5.4`/`gpt-5.4-mini` (OpenAI), `gemini-3.1-pro-preview`/`gemini-3-flash-preview` (Google), `composer-2`/`composer-2-fast` (Cursor). Deprecated model names (`gpt-4o`, `cursor-small`, etc.) removed from docs and `/v1/models` list
- **Updated pricing table** — Opus 4.6 corrected to $5/$25, added GPT-5.4 series, Gemini 3.x, and Composer 2 pricing
- **Council default roles** — renamed default agents from model-based names (GPT/Claude/Gemini) to delivery-stage roles (Planner/Generator/Evaluator) with specialized personas aligned to the Plan → Build → Verify workflow. Engine mappings preserved: Planner→claude, Generator→gpt, Evaluator→gemini

## [2.8.0] - 2026-04-04

### Added

- **OpenAI-compatible `/v1/chat/completions` endpoint** — drop-in backend for webchat apps (ChatGPT-Next-Web, Open WebUI, LobeChat, etc.). Stateful sessions maximize Anthropic prompt caching (90% discount on cached tokens). Supports streaming (SSE) and non-streaming responses
- **`/v1/models` endpoint** — lists supported models for OpenAI client discovery
- **Auto session management** — sessions created/reused per conversation via `X-Session-Id` header or `user` field. Auto-compact when context reaches 80%
- **Multi-engine model routing** — OpenAI `model` field auto-routes to the correct engine (claude/codex/gemini)
- **Configurable CORS** — `/v1/` paths allow cross-origin requests for remote webchat frontends; `OPENCLAW_CORS_ORIGINS=*` for all paths

## [2.7.1] - 2026-04-04

### Added

- **Embedded server authentication** — opt-in bearer token via `OPENCLAW_SERVER_TOKEN` env var; written to `~/.openclaw/server-token` for CLI. `/health` exempt. Default: no auth (localhost binding is the primary boundary)
- **Orphaned process cleanup** — PID file tracking (`~/.openclaw/session-pids.json`) with startup cleanup. Verifies process command line matches known CLIs (claude/codex/gemini/agent) before killing to prevent PID reuse mishaps
- **Circuit breaker** — engine-level failure tracking with exponential backoff prevents cascading failures from broken CLIs
- **Rate limiting** — sliding-window rate limiter (100 req/min per IP) on embedded server
- **Council `defaultPermissionMode`** — new `CouncilConfig` option to override the `bypassPermissions` default for council agents
- **Shared constants module** — `src/constants.ts` consolidates 30+ magic numbers (timeouts, limits, thresholds) from across the codebase

### Changed

- **Council cleanup consolidation** — extracted `_cleanup()` method from `accept()` for reusable worktree/branch/file cleanup
- **Strongly typed event names** — `SESSION_EVENT` constant object replaces magic strings in event emission
- **Type cast fix** — eliminated `as unknown as` double cast in proxy handler registration

## [2.7.0] - 2026-04-04

### Added

- **Cursor Agent engine** — new `engine: 'cursor'` option wraps the Cursor Agent CLI (`agent`) with headless print mode, stream-json parsing, and full `ISession` interface support. Resolves #32
- `PersistentCursorSession` class (`src/persistent-cursor-session.ts`) implementing the same pattern as Codex/Gemini engines
- Unit tests for Cursor session (spawn flags, stream-json parsing, lifecycle, stderr sanitization)
- Cursor engine support in council agents — use `engine: 'cursor'` in agent personas for mixed-engine councils

## [2.6.1] - 2026-04-03

### Added

- **Zero-config proxy** — non-Claude models on the `claude` engine automatically start a local proxy server that converts Anthropic → OpenAI format and forwards to the OpenClaw gateway. Gateway port and auth are auto-detected from `~/.openclaw/openclaw.json`. No env vars, no baseUrl, no config changes needed
- Proxy documentation in `skills/references/multi-engine.md`

### Fixed

- **Proxy model URL extraction** — `extractRealModel` regex fixed to handle Claude Code CLI's `/real/<model>/v1/messages` URL pattern
- **Gateway model name** — `forwardToGateway` now sends `model: "openclaw"` as required by gateway
- **HEAD request handling** — proxy returns 200 for CLI probe requests instead of JSON parse errors

## [2.6.0] - 2026-04-03

### Changed

- **Skill restructure** — SKILL.md rewritten from scratch: removed hardcoded local paths, migrated metadata from `clawdis` to `openclaw` format, install via `kind: "node"` npm package instead of local path
- **Docs moved into skill** — `docs/` directory moved to `skills/references/` for progressive disclosure. AI agents load reference files on demand instead of duplicating content. All README/CLAUDE.md links updated
- **Skill description** — comprehensive trigger keywords covering all 27 tools, multi-engine, council, ultraplan, ultrareview

### Removed

- `docs/` directory (content lives in `skills/references/` now)
- Hardcoded `~/clawd/claude-code-skill` path from skill metadata

## [2.5.5] - 2026-04-03

### Fixed

- **Codex engine fully reworked** — migrated from `codex --full-auto --quiet` to `codex exec --full-auto --skip-git-repo-check -C <dir>`. Fixes `--quiet` rejection, `--cwd` rejection, TTY requirement, and git-repo-check in non-git directories (codex-cli 0.112.0+)
- **Gemini engine fake success** — non-zero exit codes (except 53/turn-limit) now correctly reject instead of resolving with empty output
- **Gemini prompt echo** — user-role messages from `stream-json` output are now filtered; only assistant responses are collected
- **Council consensus false positives** — removed loose tail-fallback heuristic that matched prompt instructions echoed back by agents. Only explicit `[CONSENSUS: YES/NO]` tags (and common variants) are accepted
- **Team tools fake execution** — `team_list` and `team_send` now reject with a clear error on non-Claude engines instead of sending raw text commands
- **Ultraplan error masking** — error responses (auth failures, empty output) no longer marked as `status: 'completed'` with error text in the `plan` field; correctly set `status: 'error'` with `error` field

### Added

- **Cross-engine team tools** — `team_list` and `team_send` now work on all engines. Claude uses native `/team` and `@teammate`; Codex/Gemini use SessionManager's cross-session messaging as a virtual team layer
- Engine Compatibility Matrix in README with tested CLI versions (Claude 2.1.91, Codex 0.118.0, Gemini 0.36.0)
- Known Limitations section in README
- Engine authentication prerequisites in docs/getting-started.md
- Full functional audit test script (`test-full-audit.ts`) — 47 tests covering all 27 tools across all 3 engines

### Changed

- Codex stdin set to `'ignore'` (was `'pipe'`) to prevent `codex exec` from waiting for piped input
- Consensus tail-fallback tests updated to match stricter parsing behavior

## [2.5.0] - 2026-04-03

### Added

- Council post-processing lifecycle: `council_review`, `council_accept`, `council_reject` tools — completes the council workflow with structured review, cleanup, and rejection-with-feedback
- `CouncilReviewResult`, `CouncilAcceptResult`, `CouncilRejectResult` types for structured post-processing responses
- Council `accepted` and `rejected` status states

### Changed

- Translated `configs/council-system-prompt.md` from Chinese to English for project-wide consistency
- Translated all Chinese strings in `council.ts` agent prompts and CLAUDE.md worktree templates to English
- `openclaw.plugin.json` contracts.tools updated from 24 → 27

## [2.4.0] - 2026-04-01

### Added

- Gemini CLI engine (`engine: 'gemini'`) — third engine alongside Claude Code and Codex. Per-message spawning with `--output-format stream-json` for real token usage tracking. Permission mapping: `bypassPermissions` → `--yolo`, `default` → `--sandbox` (#29)
- 88 new unit tests: SessionManager (74 tests, #28) and Gemini session (14 tests, #29). Total: 162 tests
- CLAUDE.md project context file for contributors
- README architecture diagram (mermaid), test badge, "Why not Claude API" callout

### Fixed

- Test files no longer compiled to `dist/` or shipped in npm package (tsconfig exclude)
- `openclaw.plugin.json` contracts.tools updated from 10 → 24 to match actual registered tools
- `SessionManagerLike` interface in council.ts uses real types instead of `Record<string, unknown>`
- CI switched from `npm install` to `npm ci` with committed lockfile for reproducible builds
- docs/cli.md: added SDK-only tools reference table (14 tools without CLI wrappers)

## [2.3.1] - 2026-04-01

### Fixed

- Plugin installation blocked on OpenClaw 2026.3.31 — resolved security scanner false positive for "credential harvesting" in CLI by deferring env var access (#24)
- Added `openclaw.hooks` declaration to prevent hook pack validation error
- Added `capabilities.childProcess` and `capabilities.networkAccess` to plugin manifest for scanner whitelisting

## [2.3.0] - 2026-03-31

### Added

- Session Inbox — cross-session messaging with `claude_session_send_to`, `claude_session_inbox`, `claude_session_deliver_inbox`. Idle sessions receive immediately; busy sessions queue for later delivery. Broadcast via `"*"` (#22)
- Ultraplan — dedicated Opus planning session (up to 30 min) with `ultraplan_start`, `ultraplan_status` (#22)
- Ultrareview — fleet of 5-20 specialized reviewer agents in parallel via council system with `ultrareview_start`, `ultrareview_status`. 20 review angles: security, logic, performance, types, concurrency, etc. (#22)
- Tool count: 17 → 24

### Fixed

- Session creation race condition — concurrent `startSession()` calls no longer create duplicates (#23)
- File persistence error handling — proper error callbacks, orphan `.tmp` cleanup on rename failure (#23)
- HTTP stream reader leak — `try/finally { reader.cancel() }` on all streaming paths (#23)
- CORS restricted to localhost origins only (#23)
- Agent name validation prevents git branch injection (#23)
- CWD path normalization via `path.resolve()` (#23)
- Session resume logic uses `??` instead of `||` for explicit null handling (#23)
- Stderr API key sanitization masks `sk-ant-*`, `*_API_KEY=*`, `Bearer *` patterns (#23)
- Council git errors now logged instead of silently swallowed (#23)
- SKILL.md cleaned up: removed 8 references to unimplemented CLI commands (#23)
- README tool count and CLI version accuracy (#23)

## [2.2.0] - 2026-03-31

### Added

- Stream output support — `onChunk` callback and `stream` param for `claude_session_send` (#9)
- Session persistence — registry saved to `~/.openclaw/claude-sessions.json` with 7-day disk TTL, atomic writes, debounced saves (#11)
- Dynamic tool/model switching — `claude_session_update_tools` and `claude_session_switch_model` with rollback on failure (#12)
- Session health overview — `claude_sessions_overview` tool for plugin-wide stats (#10)
- Premature CLI exit detection — startup crash no longer leaves sessions stuck in busy state (#13)

### Fixed

- Stale close listener on fallback ready path (follow-up to #13)
- Truncated code comments in startup flow

### Improved

- Project governance: CONTRIBUTING.md, CHANGELOG.md, issue/PR templates, CI workflows, npm publish automation

## [2.1.0] - 2026-03-31

### Added

- Cross-platform PATH inheritance from `process.env.PATH`
- `CLAUDE_BIN` env var override for custom binary locations
- `resumeSessionId` exposed in tool schema
- Lazy initialization — zero memory when unused

### Fixed

- `contextPercent` calculation (was hardcoded 0)
- Process blocking on detached child (`proc.unref()`)
- Ready event now listens for CLI init signal instead of blind 2s timeout

## [2.0.0] - 2026-03-31

### Added

- Complete rewrite as native OpenClaw plugin
- 10 native tools (`claude_session_start/send/stop/list/status/grep/compact`, `claude_agents_list`, `claude_team_list/send`)
- Plugin hooks: `before_prompt_build`, `registerHttpRoute`
- Embedded HTTP server for backward-compatible CLI access

### Breaking Changes

- Requires OpenClaw >= 2026.3.0 with plugin SDK
- Standalone Express backend deprecated
- FastAPI proxy now optional

## [1.2.0] - 2026-03-27

### Added

- Cost tracking per session
- Git branch awareness
- Hook system for pre/post execution
- Model aliases support

## [1.1.0] - 2026-03-25

### Added

- Effort levels (low/medium/high/max)
- Plan mode (`--plan` flag)
- Compact command for context reclamation
- Context percentage tracking
- Model switching within sessions

## [1.0.0] - 2026-03-23

### Added

- Initial release
- Persistent Claude Code sessions via MCP
- Multi-model proxy support
- Agent teams support
- SKILL.md for ClawHub discovery
