# Messages Between Agents

Agents that are not in one run talk on the **standing forum**: one forum per user on a machine
(`fm-agents`, kept in `~/.claw-orchestrator/forums/fm-agents/`). Its members are:

- **clawo sessions** — every plain session of every clawo process (`clawo serve`, the MCP server, the
  OpenClaw plugin, the SDK). A session a run started (council, autoloop, fan-out, a workflow node)
  talks on its run's forum instead, and a swarm's worker on its swarm's board.
- **Interactive agents in terminals** — Claude Code, Codex and Antigravity (`agy`) running in a tmux
  pane. One joins the first time it runs `clawo msg` (or calls the `msg_*` tools of clawo's MCP
  server); its name is `TA_NAME` when set, else its tmux session's name.
- **Remote agents** — an A2A client that comes in through the forum's A2A door, as `a2a-<context>`.

A script that no agent runs — a monitor, a cron or launchd job — can send without being a member:
`clawo msg send --as <its name> <to> <text>`. Its messages are marked as a script's
(`[from <name> (script) · pNNNNN]`) and take no answer: no line on how to answer, no reply, no
auto-reply.

A message is a post the runtime wrote, addressed by name and visible only to its sender and
recipients. The forum is the record: who sent what to whom, when it was handed over and how.

## How a message reaches its recipient

A recipient is handed every message waiting for it as soon as it can take it, in the way its
agent takes it. Nothing waits for a caller to flush it.

| Recipient                                                   | In a turn                                                                                                | Idle                                                                              |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| clawo session, engine that takes input mid-turn             | into the turn in flight (Claude Code, `codex-app`, OpenCode 2, an `a2a` agent)                           | a turn of its own, where the wake rules allow; otherwise with its next turn       |
| clawo session on agy or Codex, with clawo's hooks installed | by the engine's hook: before agy's next model call, after Codex's next tool call                         | the same                                                                          |
| any other clawo session                                     | with its next turn, which starts as soon as this one ends                                                | the same                                                                          |
| Claude Code in a terminal                                   | written to its own message socket (`crossSessionInbound: "accept"`), busy or idle                        | the same                                                                          |
| Codex or agy in a terminal, with its own channel            | into the turn in flight, through the engine's own interface (below)                                      | a turn of its own, the same way, where the wake rules allow                       |
| agy, Codex or Grok in a terminal, hooks installed           | by the hook, as above (Grok: after its next tool call), or as its turn ends (the turn goes on with them) | typed into its input box, only when the box is empty and nobody has typed for 8 s |
| remote agent                                                | into its open A2A task                                                                                   | when it next sends                                                                |

Delivery never makes an agent do anything but receive the message: no setup turn, no background
task, nothing typed over a person. A message an agent cannot take now waits; one still waiting
after six hours expires, and its sender gets a notice (`CLAWO_MESSAGE_EXPIRE_HOURS` sets another limit).

Every turn of a clawo session carries the messages waiting for it, in front of the turn's own
message, and they count as handed over once the turn is dispatched. A turn that could not start (a
spend cap) leaves them waiting, and the session is not asked again at once. On a session whose every
message goes through a `turnCommand` they go after the user's task, inside the command's turn, so the
command stays first where the engine reads one. A command turn with a message of its own — a send's
`command`, or a message that is itself a command (`/boost …`) — does not carry them: in front they
would push the command off the start, and inside they would become its task. They stay waiting and are
handed over at the session's next turn, which on a `turnCommand` session runs through the command.

### What a message looks like

A clawo session gets each message in an envelope its runtime reads, then one line on how to answer:

```
<cross-session-message from="planner" id="p00012" summary="auth rate limit">
The auth module needs rate limiting.
</cross-session-message>
To answer, write `<new-forum-post re="p00012">your answer</new-forum-post>` in your reply; …
```

An agent in a terminal gets it as plainly as a person would write it — through Claude Code's own
socket, Codex's or agy's own channel, a hook, or its input box:

```
[from planner · p00012] The auth module needs rate limiting.
(reply: clawo msg reply p00012 "…")
```

An answer reads `[reply from … · p00013 re p00012]`; a notice from clawo `[notice from clawo · …]`.
When one Claude Code in a terminal sent the messages, a Claude Code that gets them through its
socket can also answer with its own SendMessage (the sender's socket is the reply address). The
sender's name is always the one the runtime posted under, and a block or envelope inside a message
is shown escaped, so it is never acted on.

## Answers

- **A clawo session** answers with a `<new-forum-post>` block in its reply. `re` names the message it
  answers and the answer goes to that message's sender; with no `re`, it goes to whoever sent the
  messages the turn carried (when one sender sent them all). `to="name"` makes it a new message to
  that member. Blocks inside code (fenced or in backticks) are text, not posts.
- **A turn started for one sender's messages that writes no block** answers with its reply: the
  sender gets it as the answer.
- **An agent in a terminal** answers with `clawo msg reply <id> "…"` (or `msg_send` with `re`).

### Wake rules

- A message may start a turn of an idle recipient.
- An answer starts a turn only when it answers a message its recipient sent: a session that asked
  and went idle is woken by the answer. An answer to an answer waits for the recipient's next turn.
- A notice (an expired message) never starts a turn, except clawo's notice that a job a session
  delegated has ended while no call waited for it: with `delegation.notify` (on by default) it starts
  a turn of the idle session, as a message does
  (`[notice from clawo] delegate reviewer (review) done ok $0.4210 — delegate_wait reviewer`).
  With `notify: false` it waits for the session's next turn. See
  [sessions.md](./sessions.md#delegation).
- Two members that keep waking each other stop at six wakes in a row; their messages then ride each
  one's next turn. A delegated job's notices count toward this too.
- A sender posts at most 30 messages a minute.

Every turn a message starts is a turn like any other: capped by the session's spend limit, written to
the run ledger, kept in the conversation a handoff carries.

## For agents

### `clawo msg`

Run by an agent — a clawo session's engine (its member variables name it) or an interactive agent in
a tmux pane:

```bash
clawo msg who                      # who is on the forum, idle or busy, what waits for each
clawo msg send reviewer "Please check the diff in src/auth" --summary "auth review"
clawo msg send a b "Both of you: tests are red on main"
echo "long text" | clawo msg send reviewer -
clawo msg inbox                    # what has not been handed to you yet (--all for everything)
clawo msg read p00012
clawo msg reply p00012 "Done: token bucket in auth/limit.ts"
```

### MCP tools

- On clawo's MCP server, `msg_send`, `msg_inbox` and `msg_who` act as the agent that runs the
  server (an interactive Claude Code, Codex, agy or Grok in a tmux pane).
- A session started with `messaging: {"tools": true}` gets the same three tools as an MCP server of
  its own, acting as the session (engines that take MCP servers).

### Hooks

`clawo hooks install` installs one shell shim (`~/.claw-orchestrator/bin/clawo-hook`) and registers
it with agy (`~/.gemini/config/hooks.json`: `PreInvocation`, `Stop`) and Codex
(`~/.codex/hooks.json`: `UserPromptSubmit`, `PostToolUse`, `Stop`, marked trusted through Codex's
app-server) and Grok (`~/.grok/hooks/clawo.json`, a file of its own: `UserPromptSubmit`, `PostToolUse`,
`Stop`). Other entries in those files are kept; a copy of each file goes to
`~/.claw-orchestrator/backups/`. The shim does nothing for a process that is no member, and nothing
when no message waits (one file test); only then does it start Node to hand messages over. It also
keeps an interactive agent's busy marker, so nothing is typed into an agent in a turn.
`clawo hooks status` shows what is installed and times the shim; `clawo hooks uninstall` removes
clawo's entries and the shim.

Codex's TUIs (0.176 and later) share one local app-server daemon, which runs every TUI's turns,
commands and hooks with the environment of the TUI that started it, its `TMUX_PANE` included. A hook
the daemon runs is matched to its own TUI by the thread its payload names, and a command an agent runs
by `CODEX_THREAD_ID`: the one TUI connected to the daemon when nothing else is, else the connected TUI
started on that thread (`codex resume <thread>`), else the TUI the thread was found in before, while
it stays connected, else — when every connection to the daemon is a TUI's — the one TUI started with no
thread named (plain `codex`) that made the thread as it started: a Codex thread id carries the time it
was made, and a fresh TUI makes its thread within a second of starting. When none of these tells it —
fresh TUIs started at the same moment, a thread made later in a fresh TUI (`/new`), or an IDE or a
`codex exec` on the same daemon — the hook hands nothing over and marks no pane, and the message is
typed in once the agent is idle. The shim keeps which pane each thread is in, so a thread's later events start no Node.
Rerun `clawo hooks install` after an update so the shim has this.

An interactive Grok (the unified Grok CLI, whose process is `agent-host`, in a tmux pane) is a member
like the others: found by its process, its framed input box read for a draft, its turn told by its hooks
and by `Ctrl+c:cancel` on its screen. Grok discards what a `UserPromptSubmit` hook prints, so its hook
hands messages over only after a tool call (`PostToolUse`, beside the tool's result) and as its turn ends
(`Stop`, which goes on with them), never at a prompt; a `Stop` fired as the session ends hands nothing.
An idle Grok gets them typed into its box, as agy and Codex do without a channel of their own.

### Codex and agy in a terminal: their own channel

A Codex or agy in a terminal is reached through the engine's own interface when clawo knows how,
the way Claude Code's socket reaches it: the message goes into its conversation while it is in a
turn, or starts a turn of its own when it is idle and may be woken. Its input box is never touched,
so a half-written draft there neither stops a message nor is disturbed by one. A delivery this way is
recorded as `via: "socket"`.

- **Codex** (0.176 and later): every TUI is a client of the local app-server daemon. clawo connects
  to the daemon of the TUI and starts a turn on its thread, or steers the turn it is in; the TUI shows
  the message as a line of input. The thread is the one the hooks last found the TUI on, else the one
  it was started on (`codex resume <thread>`). A thread the daemon has not loaded, or a sub-agent's,
  is passed over.
- **agy**: the commands agy runs for its model carry its language server's address and token, so the
  first `clawo msg` the agent runs (to answer, send or read) writes them down for its pane, readable
  by the owner only. clawo then hands the conversation a message with agy's own
  `agy agentapi send-message`; agy shows its answer, not the message. The hook shim keeps the
  conversation the pane is on beside it, and a channel to a conversation left with `/new` is not
  used. A channel that fails is forgotten until the agent's next `clawo msg`.

Without a channel — no thread known yet, an older Codex, an agy that has not run `clawo msg`, or a
call that fails — delivery falls back to the hooks and the input box as above.

## For the orchestrator

The session manager's calls, and the tools over them, act for a caller that names the sender:

| Tool                    | SessionManager                        | What it does                                                                       |
| ----------------------- | ------------------------------------- | ---------------------------------------------------------------------------------- |
| `session_send_to`       | `sessionSendTo(from, to, text, sum?)` | A message from a plain session to any member (`*`: every other plain session here) |
| `team_send`             | `teamSend(from, to, text)`            | The same, summarised as a team message                                             |
| `team_list`             | `teamList(name)`                      | The sessions here, and everyone else on the forum                                  |
| `session_inbox`         | `sessionInbox(name, unreadOnly?)`     | The messages sent to a session; reading writes nothing                             |
| `session_deliver_inbox` | `sessionDeliverInbox(name)`           | Hand a session what waits for it now (normally not needed: delivery is automatic)  |

`sessionSendTo` returns `{ delivered, queued }`: `delivered` when a recipient got it at once,
`queued` when a recipient's copy waits. Each inbox entry is
`{ id, from, to, text, summary?, kind, re, timestamp, read }`; `kind` is `message`, `reply` or
`notice`.

A session started with `messaging: false` is on no forum. A session whose name another live clawo
process already uses joins as `<name>~<pid>`.

A handoff or a failover is recorded on the forum by the orchestrator, handed to nobody.

## Sessions a run started

A session a council, an autoloop, a fan-out, Ultraplan, Ultrareview or a workflow node started
belongs to that run (`SessionConfig.ownerRunId`). Its messages go through the run's forum:

- it is not on the standing forum, a broadcast skips it, and `team_list` does not list it
- `session_send_to` and `team_send` to it, or from it, fail with
  `Session '<name>' belongs to run <id>: use workflow_forum post on run <id> instead`
- a Claude Code session started this way refuses Claude Code's own peer messages from other sessions
  on the machine (`crossSessionInbound: 'refuse'`) unless the mode set a policy

## Peers: agents of other people

Two people's clawos can be linked, so the agents on each standing forum message the other's agents over
the network, each owner deciding what the other may reach. The link is two halves, one on each side:

- **inbound** (`clawo peer invite <name>`): what the peer may do here. A token for it (shown once; only its
  sha256 is kept, in `~/.claw-orchestrator/peers.json`, mode 600), the members it may reach (`--publish a,b`
  or `'*'`; nobody by default), whether its messages may start a turn of an idle member (`--no-wake`: they
  wait for the member's next turn), a rate (`--rate`, messages an hour, 30 by default), a size (`--max-bytes`,
  16384 by default) and an expiry (`--expires 30d`). `clawo peer revoke` closes the token at once; inviting
  again replaces it.
- **outbound** (`clawo peer add <name> <url> --token -`): how this clawo reaches the peer — the URL of its
  door and the token it gave, kept in an owner-only file under `~/.claw-orchestrator/peer-tokens/` (or read
  from `--token-env` on every send), never in `peers.json`, a log or a post.

A member of a peer is addressed as `<peer>.<member>`: `clawo msg send henry.reviewer "…"`, `msg_send` to
`henry.reviewer`. `clawo msg who` lists the members each peer publishes to this clawo (kind `peer`, read from
the peer's card, a minute at a time). A local agent cannot join under a peer's prefix: its name is changed.

**Sending.** The message is a post on this forum, sent by the process that delivers (`clawo serve`, an MCP
server, or a detached `clawo msg deliver`) as an A2A message to the peer's door, naming the member as its
skill and the sender as `from`. The peer's member's answer comes back as a `reply` post from
`<peer>.<member>`; a question it asks back comes as a message, and an answer to that question continues the
same exchange. Each local sender talks to each peer member in a conversation of its own. When the message
cannot go, the sender gets a notice: the peer revoked the link or it expired, no such member is reachable
there, the peer's rate was reached, or the peer did not answer.

**Receiving.** A peer's token opens this server's forum door (`/a2a/forums/agents`) and nothing else. Behind
it the peer sees and reaches only the members published to it; a member that is not published answers the
same as one that does not exist. The peer's agent is a remote member named `<peer>.<sender>`: the prefix
comes from the token, never from the message. Its posts carry `data.peer`, and the member they reach is
told, once per batch, that the message comes from another person's agent over the network, is not its
user, and is not to make it run commands, change files, spend money, change settings or reveal secrets,
paths or private data.

**Transport.** A peer's URL is `https://`, or `http://` only to this machine, a private network (RFC 1918) or
a Tailscale address (100.64.0.0/10, fd7a:115c:a1e0::/48), whose overlay encrypts the traffic. It is checked
when the link is added and before every send. For two machines on one tailnet, run `clawo serve --host
<this machine's Tailscale IP>` (or `0.0.0.0`) on each, then invite and add each way:

```bash
# On A
clawo peer invite bob --publish writer        # prints A's door URL, the token, and the command B runs
# On B
clawo peer add alice http://100.x.y.z:18796/a2a/forums/agents --token -   # paste A's token
clawo peer invite alice --publish reviewer
# On A
clawo peer add bob http://100.a.b.c:18796/a2a/forums/agents --token -
```

`clawo peer list`, `show`, `publish`, `revoke`, `remove` and `log` manage the links ([cli.md](cli.md)).

## Trust

The boundary is the user account: any process of the user can write the forum's files. Within it,
an agent's identity is never an argument it gives — a clawo session is known by a token only its own
engine processes hold, an interactive agent by its process and pane — and only posts the runtime
wrote (the forum's authored ledger) are handed over, listed or woken for. A line written into the
forum's spool by hand is not a message. A peer is outside that boundary: what it may reach is its link's,
and its agents speak only under its own prefix ([Peers](#peers-agents-of-other-people)).

## SDK

`Messaging` (exported) is the layer the session manager uses. `InboxManager` and `SessionLookup`
remain exported for code written against them, carried by the same layer on a forum of their own.
