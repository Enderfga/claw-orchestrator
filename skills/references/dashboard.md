# Dashboard

The dashboard is a single-page HTML app served by the orchestrator's embedded
HTTP server. It lets you **launch and observe** Council sessions, Autoloop
runs and Forge (Ultraapp) builds, and browse durable workflow runs, from a
browser — no CLI, no webchat, no plugin tool calls needed.

URL: `http://127.0.0.1:18796/dash` (or `/dashboard`) locally, or whatever public
hostname you front the embedded server with (the recommended setup uses a
path-based reverse proxy, e.g. `https://<your-host>/dash`).

## Tabs

| Tab      | Backed by                        | Launch endpoint      |
| -------- | -------------------------------- | -------------------- |
| Autoloop | `SessionManager.autoloopStart()` | `POST /autoloop/new` |
| Council  | `SessionManager.councilStart()`  | `POST /council/new`  |
| Forge    | `UltraappManager.createRun()`    | `POST /ultraapp/new` |
| Runs     | `GET /workflow/list`             | — (view only)        |

Autoloop, Council and Forge each have a `+ New` button in the sidebar; Runs is
view-only (start runs with `workflow_start`). Council and Autoloop open a
modal form (because they need workspace/task input); Forge POSTs an empty
body and drops you into an interview (the spec is built conversationally).

- The **Council** form takes a task, a project directory and an optional round
  limit (default 15). It starts a fixed team of three Claude agents — a planner,
  an implementer and a reviewer — with `bypassPermissions`. Use `council_start`
  for your own personas, engines or models.
- The **Autoloop** form takes a workspace and an optional Planner model; the run
  id is generated. Other role choices are available through `POST /autoloop/new`
  or `autoloop_start`.

The header shows the spend recorded in the run ledger over the last 24 hours,
across every engine, refreshed every 30 seconds.

Every run opened in the Autoloop, Council or Runs tab also shows its forum in a
[Forum pane](#forum-pane).

## Forum pane

The pane lists the posts on the run's forum, oldest first, and follows new ones
live. Each row shows:

- **Who wrote it.** `user` and `orchestrator` badges mark posts the forum's
  authored ledger vouches for: the user's words, or clawo and the tool caller
  acting for it. Any other author is an agent, shown by name. A post that carries
  `user` or `orchestrator` as its author without the ledger's backing was written
  by an agent; it is shown as `user (unverified)` (or `orchestrator (unverified)`)
  on an amber badge.
- **Its tags** (`ASK`, `FAIL`, `WIN`, `DONE`, `FIX`, `INFO`), its recipients
  (`→ @name`), and when present how it got there (`via reply`, `via round`,
  `via envelope`, `via output`), `private` for a post only its author and
  recipients see, and the posts it answers (`re p00012`).
- **Its id and time.**

Clicking a row opens the post in full: its body, its score, the recipients it was
sent to directly, and its machine payload (`data`, collapsed). **Reply** marks the
post the next message answers.

The box under the list posts to the run as the user, through `workflow_forum
post`, so the post reaches the run's members by the same rules as any user post.
The first line is the title (start it with a tag and name a member with `@name`
to address it); the rest is the body. Cmd/Ctrl+Enter sends. A refusal or a note
from the forum is shown above the box.

When the run's agents are not on its forum (no `forum` on its spec), the header
says so: the pane then holds the runtime's own posts only, as a log of the run.

The pane reads `/workflow/<id>/forum` and follows `/workflow/<id>/events`, so it
works for any run that is a durable workflow run, whichever process runs it.

## Standalone deployment

The recommended way to run the dashboard 24/7 is a separate `clawo serve`
process under launchd — completely decoupled from the OpenClaw gateway. The
gateway's plugin-side embedded server still works (lazy init on first tool
call); when both processes try to bind the default port, the loser gracefully
skips, so the two coexist without conflict.

Example `~/Library/LaunchAgents/com.clawo.serve.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key><string>com.clawo.serve</string>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><true/>
    <key>ThrottleInterval</key><integer>5</integer>
    <key>ProgramArguments</key>
    <array>
      <string>/opt/homebrew/bin/node</string>
      <string>/opt/homebrew/bin/clawo</string>
      <string>serve</string>
      <string>--port</string><string>18796</string>
      <string>--host</string><string>127.0.0.1</string>
    </array>
    <key>StandardOutPath</key>
    <string>/Users/USER/.openclaw/logs/clawo-serve.log</string>
    <key>StandardErrorPath</key>
    <string>/Users/USER/.openclaw/logs/clawo-serve.log</string>
  </dict>
</plist>
```

Bootstrap:

```sh
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.clawo.serve.plist
launchctl print "gui/$(id -u)/com.clawo.serve" | grep state
```

## Auth

On first start the embedded server generates a 32-byte token and writes it
to `~/.openclaw/server-token` (mode 0600); later starts reuse it. Same-user
processes on the box read it and present it as `Authorization: Bearer <token>`
(or `?token=<v>` query / `clawo_auth` cookie).

`OPENCLAW_SERVER_TOKEN=<v>` sets an explicit token instead.
`OPENCLAW_SERVER_TOKEN=disabled` turns authentication off entirely — only safe
on a trusted single-user host.

### Local access

```
http://127.0.0.1:18796/dash?token=$(cat ~/.openclaw/server-token)
```

The server sets a `clawo_auth` cookie on the first query-token request, so a
bookmarked `/dash` works for the next 24 hours (the cookie's lifetime). An open page then says
`signed out` in its header and keeps the runs it last read; open the URL with the token again.

### Hosted access via reverse proxy (recommended)

Don't expose the token to the public internet: it is a full-control credential that permits running
commands as the server's user (see [Security model](./getting-started.md#security-model)). Instead, gate the public
hostname with whatever auth layer you already trust (Cloudflare Access,
Tailscale, mTLS, etc.) and have the reverse proxy **inject the Bearer
token on behalf of the user** when forwarding to port 18796. The browser
authenticates only against your edge auth; the dashboard's own token stays
inside the box. Everyone your edge auth admits then has the token's full control, so
admit only people you would give a shell on the host.

Example reverse-proxy pattern (Node):

```js
// after the edge auth check passes:
if (!req.headers.authorization) {
  const tokenFile = path.join(os.homedir(), '.openclaw', 'server-token');
  req.headers.authorization = 'Bearer ' + fs.readFileSync(tokenFile, 'utf-8').trim();
}
proxyHTTP(req, res, 18796);
```

The `/login?token=...&redirect=/dash` endpoint exists as a fallback for
quick one-shot setups (works locally and through proxies that DON'T inject
the Bearer for you), but the proxy-injects-Bearer pattern is preferred
because users never see or paste the token. `redirect` must be a path on this
server; anything that would resolve to another host goes to `/dashboard`.

The token file is written only after the server has bound its port, so a
second process that fails to bind does not overwrite the running server's
token. The token is read from disk on every request, so a server and a proxy
that both read the file always agree.

## Resuming a terminated autoloop run

Opening any autoloop run fetches `/autoloop/<id>/chat_history` and replays it
into the three panes, so the conversation survives a page refresh. A green
**Resume run** button appears in the topbar when the run is not live in this
server's process (it has exited, or another process owns it), or when its status
is `paused` or `terminated`. It follows later SSE state: a pause adds it, and
returning to an active status removes it.

Clicking it POSTs `/autoloop/<id>/resume`. Timeout fields are included only when
`pending_dispatch` exists — the button then sends that dispatch's id with a
send timeout one minute longer than the one that expired; an ordinary or
activity-lease pause resumes with an empty timeout body. The orchestrator
re-attaches the Planner (reusing its persisted conversation where the engine
supports resume, so its context picks up where it left off) and the dashboard
reconnects to `/events` for live updates.

If the run used a **custom engine** for any role, the button first asks
`/autoloop/<id>/resume-requirements` and prompts for one reference name per
role — the name of a `CLAWO_CUSTOM_ENGINE_<NAME>` variable on the orchestrator
host, whose value is the JSON custom-engine config. The config itself is never
stored and never sent; only the name is.

A run without a `chat.jsonl` or a persisted session still resumes, with a blank
Planner pane and a fresh Planner context.

## Cross-process visibility

Every council, autoloop and workflow run is a durable kernel run stored under
`~/.claw-orchestrator/wf/` (or `$CLAWO_WF_DIR`), so the dashboard lists runs
started by any process — the OpenClaw plugin, `clawo serve`, or the CLI — sorted
newest-first, until the run records are deleted. Forge runs are read from
`~/.claw-orchestrator/ultraapps/`.

## Reverse-proxy integration

If you front the embedded server with a reverse proxy, route these paths to
`127.0.0.1:18796`:

- `/dashboard`, `/dash`, `/login`
- `/autoloop/*`, `/council/*`, `/ultraapp/*`
- `/workflow/*`, `/runs`

The dashboard's relative `fetch()` calls expect the proxy to preserve the
path verbatim — no prefix stripping. `/v1/openclaw/*` should keep routing
to the OpenClaw gateway, not the embedded server.

## Reset

To rotate the auth token, delete the token file and restart the server — a
restart alone reuses the existing token:

```sh
rm ~/.openclaw/server-token
launchctl kickstart -k "gui/$(id -u)/com.clawo.serve"
# Then visit /login?token=$(cat ~/.openclaw/server-token)&redirect=/dash once
# to refresh the cookie.
```

## Runs tab

Lists the 50 most recent durable workflow runs. Because runs are checkpointed to
disk, this sees runs started by other processes and by earlier sessions, not just
what the current server started.

Each row shows the run state, its recorded cost when there is one, and its verdict
as one of three things:

- **verified** — an acceptance contract ran and passed.
- **refuted** — a contract ran and a required check failed.
- **unchecked** — no contract was declared. Rendered in neutral grey, not red:
  an unchecked run is not a failed one, and colouring it like one would misreport
  every run that simply never asked to be checked.

Opening a run shows per-node state (kind, attempts, visit count for loops, and
any error), the consensus votes when a council node ran — labelled advisory,
because they are recorded rather than used to decide completion — the
evidence bundle: per-check pass/fail with the failing detail, the fix rounds
consumed, and how many files changed since the base commit — and the run's
[Forum pane](#forum-pane).

## HTTP routes of the forum pane

| Route                             | Method    | What it does                                                                                                                                                                              |
| --------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/workflow/<id>/forum`            | GET, POST | The newest posts of the run's forum (500 by default, `limit` up to 5000), with `total`, the highest post id (`last`) and whether the run's agents are on it (`exposed`). Records no read. |
| `/workflow/<id>/forum?post=<pid>` | GET       | One post in full (`postId` in a POST body does the same). 404 when there is no such post.                                                                                                 |
| `/workflow/<id>/forum/post`       | POST only | Posts as the user through `workflow_forum post`. Body: `{ title, body?, re? }` (`re`: a post id or a list of them). Returns the post as listed, and `notes` when the forum gave any.      |
| `/workflow/<id>/events`           | GET (SSE) | Besides `snapshot` and `workflow-event`, sends one `forum_post` event per post written while it is open.                                                                                  |

A listed post and the data of a `forum_post` event have the same fields: `id`,
`ts`, `from`, `authority` (`user`, `orchestrator` or `agent`, from the forum's
authored ledger, never from the post's own `from`), `tags`, `to`, `title`, and
when present `re`, `via` and `visibility`. A post in full adds `body`, and when
present `score`, `direct` and `data`.

Each `forum_post` event carries the post id as its SSE `id`, so a reconnecting
`EventSource` resumes after the last post it received (`Last-Event-ID`). On a
first connection, `?forumSince=<pid>` sends the posts after that one before the
new ones; without it, only posts written from then on are sent. The forum of a
run bound to another run's forum (a fan-out goal agent's or a subflow's child run)
is that run's forum. New posts are found by polling the forum's files every
second, so they arrive within about a second of being written, whichever
process wrote them.
