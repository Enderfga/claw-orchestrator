# Agent2Agent (A2A)

Claw Orchestrator speaks the [Agent2Agent protocol](https://a2a-protocol.org) in both directions:

- **As an A2A agent**: the embedded server (`clawo serve`, or the OpenClaw plugin's server) publishes an
  Agent Card and answers A2A requests. Each A2A context is a coding session on one of the server's engines;
  each message is a turn of it. See [clawo as an A2A agent](#clawo-as-an-a2a-agent).
- **As an A2A client** (the `a2a` engine): a session drives a remote A2A agent, another clawo server or any
  other implementation, like any other engine. See [The `a2a` engine](#the-a2a-engine).

## Protocol version

Both halves implement **A2A 1.0** (specification release v1.0.1 of
[a2aproject/A2A](https://github.com/a2aproject/A2A), and its normative `specification/a2a.proto`), over the
**JSON-RPC binding**: JSON-RPC 2.0 over HTTP, `text/event-stream` for streams, ProtoJSON field names
(`contextId`) and enum names (`TASK_STATE_COMPLETED`, `ROLE_USER`). The implementation is clawo's own
(`src/a2a/`); no SDK is a dependency. Interoperability was measured against the official JavaScript SDK
(`@a2a-js/sdk` 1.3.0): its client against clawo's agent, and clawo's client against its `sample-agent` and
`cancellable-agent`.

Not implemented, and why:

| Left out                                                          | Why                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| gRPC and HTTP+JSON/REST bindings                                  | The card declares one interface, JSON-RPC; a client picks a binding the card declares (spec §5.2), and both official SDK clients speak JSON-RPC.                                                                                                                                          |
| Push notifications                                                | The card says `pushNotifications: false` and the four push-config methods answer `PushNotificationNotSupportedError` (-32003). Streams, `SubscribeToTask` and `GetTask` deliver every update without the server calling client URLs.                                                      |
| Protocol 0.3                                                      | A request without `A2A-Version` is a 0.3 request by the spec (§3.6.2) and is refused with `VersionNotSupportedError` (-32009); the client refuses a 0.3 card.                                                                                                                             |
| Agent Card signatures (JWS)                                       | Cards are not signed, and the client does not verify signatures.                                                                                                                                                                                                                          |
| Tenants                                                           | The server declares no `tenant` and does not read one. The client sends the `tenant` of the interface it picked when the card declares one.                                                                                                                                               |
| `TASK_STATE_INPUT_REQUIRED` / `TASK_STATE_AUTH_REQUIRED` (server) | A coding session (`/a2a`) runs headless and never asks its client for input or authorization, so its tasks never enter these states; a [forum's door](#a-forums-door) puts a task in `INPUT_REQUIRED` when a member asks its client something. The client handles both from other agents. |

## clawo as an A2A agent

### Endpoints and authentication

| Path                           | Method   | Token | What                                      |
| ------------------------------ | -------- | ----- | ----------------------------------------- |
| `/.well-known/agent-card.json` | GET/HEAD | no    | The public Agent Card                     |
| `/a2a`                         | POST     | yes   | The JSON-RPC endpoint, every method below |

The card is read without a token: it is how a client learns which token to send. It holds no session or
run data. The JSON-RPC endpoint is behind the server's bearer token like every other route
(`Authorization: Bearer <token>`; the token is `~/.openclaw/server-token`, or the `OPENCLAW_SERVER_TOKEN`
the server runs with). The card declares it:

```json
"securitySchemes": { "bearer": { "httpAuthSecurityScheme": { "scheme": "Bearer" } } },
"securityRequirements": [{ "schemes": { "bearer": { "list": [] } } }]
```

With `OPENCLAW_SERVER_TOKEN=disabled` the card declares no security scheme and no extended card, and, as for
every route of a server without a token, only requests from this host are served.

Every request carries `A2A-Version: 1.0` (a header, or the `A2A-Version` query parameter); patch numbers are
ignored. Requests are JSON-RPC 2.0 objects with an `id`; batches are not taken.

### The Agent Card

`supportedInterfaces` is one entry, `{ "url": "<scheme>://<host>/a2a", "protocolBinding": "JSONRPC",
"protocolVersion": "1.0" }`, built from the `Host` header the client used and `X-Forwarded-Proto`, so a card
read through a reverse proxy names the proxy. The card is served with `Cache-Control: public, max-age=300` and
an `ETag`; a matching `If-None-Match` gets a 304.

`capabilities`: `streaming: true`, `pushNotifications: false`, `extendedAgentCard: true` (when the server has
a token), and the [session extension](#the-session-extension), `required: false`.

Skills. With a token, the public card has one skill, `coding` (a session on the server's default engine), and
the authenticated extended card (`GetExtendedAgentCard`) adds one skill per engine installed on the server:
`claude`, `codex`, `codex-app`, `agy`, `grok`, `cursor`, `opencode`, each listed when its binary
(`CLAUDE_BIN`, `CODEX_BIN`, … or the command name on `PATH`) is executable, checked at most once a minute.
The extension's `params` in the extended card name the default skill, the default engine and the engines.
Without a token the public card is the whole card.

Input modes: `text/plain`, `application/json`, `image/png`, `image/jpeg`, `image/gif`, `image/webp`.
Output modes: `text/plain` and the same image types.

### Contexts, messages, tasks

| A2A                       | clawo                                                                                                                                        |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| context (`contextId`)     | one session, `a2a-<contextId>`, started on the context's first message: on the configured default engine, or on the engine its `skill` names |
| message                   | one turn of that session                                                                                                                     |
| task                      | that turn: `SUBMITTED` while an earlier task of the context runs, `WORKING`, then `COMPLETED`, `FAILED` or `CANCELED`                        |
| artifact `reply`          | the reply text (one text part), plus the images the engine generated (raw parts up to 8 MB, `file://` URL parts above that)                  |
| `CancelTask`              | the turn interrupted, as `clawo session-interrupt` does                                                                                      |
| message naming a `taskId` | text for the turn that task runs (see below)                                                                                                 |

- A message without `contextId` opens a context with a new UUID; the response names it. A client may choose
  its own `contextId` (1–128 letters, digits, `.`, `_`, `-`, starting with a letter or digit); another one is
  refused with `InvalidParams`.
- A message sent again in its context — the same `messageId` and parts, after its response was lost — is
  answered with the task the first one started, unless that task failed or was canceled.
- Tasks of one context run one at a time, in the order they arrived; each later one waits `SUBMITTED`.
- A context that names no `cwd` works in a directory of its own, `~/.claw-orchestrator/a2a/a2a-<contextId>`
  (`CLAWO_A2A_DIR` moves the root), created mode 0700.
- A context outlives the process. Its first message's skill and session fields are saved in
  `~/.claw-orchestrator/a2a/contexts/a2a-<contextId>.json` (under `CLAWO_A2A_DIR` when set), mode 0600 in a
  0700 directory, outside every context's working directory. The session is saved in the session registry like
  any other. A message to a context this process has not seen starts its session again with those fields, and
  the session layer continues its conversation by name; where the registry holds a field for the session (its
  engine, model, directory, sandbox), the registry's value is used, so a session that moved to another engine
  on a usage limit continues there. A saved record this server did not write is refused (`-32603`), not
  ignored. Tasks are kept in memory only (the newest 500, the oldest finished ones dropped first); `GetTask`
  for a task of an earlier process answers `TaskNotFoundError`.
- A turn's ceiling is 30 minutes unless the message's `timeout` says otherwise; a client stops one earlier with
  `CancelTask`.
- Parts: `text` as it is; `data` as its JSON; `raw` text, Markdown or JSON decoded as text; `raw` PNG, JPEG,
  GIF or WebP saved to a temporary file and given to the turn as an image (refused by an engine that takes no
  images; each at most 20 MB); `url` named in the text (`[file name: url]`) for the agent to open with its own
  tools, not fetched by the server. Other `raw` types answer `ContentTypeNotSupportedError` (-32005). A task's
  history keeps a note of a file part, not its bytes.
- A request body is at most 29,010,604 bytes: one image of 20 MB in base64 and 1 MiB besides. A larger one is
  answered with a JSON-RPC `-32600` error (`id: null`).

`SendMessage` waits until the task ends or waits on its client (blocking, the default) or answers at once with the task in progress
(`configuration.returnImmediately: true`). While it waits it writes a space every 20 seconds after the
response headers, which keeps a client's idle timeout from dropping a long turn and leaves the body valid
JSON. `historyLength` limits the history in the answer.

`SendStreamingMessage` answers `text/event-stream`, one JSON-RPC response per `data:` line:

1. `{ "task": … }` — the task as it is (`SUBMITTED`);
2. `{ "statusUpdate": … }` — `WORKING`;
3. `{ "artifactUpdate": … }` — each chunk of the reply as the engine streams it (`append: false` for the
   first, `true` after), then a last one with `lastChunk: true`: the rest of the reply, or, when the final
   reply does not continue what streamed, the whole reply with `append: false`;
4. `{ "statusUpdate": … }` — the terminal state, with the task's metadata; then the stream closes.

A tool the turn uses is a `WORKING` status update whose message says `Using <tool>` and whose metadata
carries `{ "toolUse": { "name": … } }` under the extension's URI. A comment line (`: keepalive`) is written
every 20 seconds. The client closing its stream does not end the task.

`SubscribeToTask` streams a running task the same way, starting with its current state (which carries the
reply streamed so far); a finished task answers `UnsupportedOperationError` (-32004).

`CancelTask` on a waiting task cancels it without running it; on a running one it interrupts the turn,
retrying while the turn has not reached the engine yet, and answers with the task once it is `CANCELED` (or
after 15 seconds, as it is then). An engine that cannot be interrupted has its session stopped instead; the
next message of the context starts it again and continues the conversation. The text streamed before the
cancel stays in the artifact. A finished task answers `TaskNotCancelableError` (-32002).

A message that names the `taskId` of a running task goes into that turn on an engine that takes input
mid-turn (Claude Code, `codex-app`, OpenCode 2); on another engine it answers `UnsupportedOperationError`
and can be sent without `taskId`, as the next task. A message naming a waiting task is added to that task's
input. A finished task takes no more messages (`UnsupportedOperationError`); a `contextId` that is not the
task's is refused with `InvalidParams`.

`GetTask` (with `historyLength`) and `ListTasks` (`contextId`, `status`, `statusTimestampAfter`,
`pageSize` 1–100, default 50, `pageToken`, `historyLength`, `includeArtifacts`) read the tasks this process
holds, newest status first; `nextPageToken` is `""` on the last page and artifacts are left out unless
`includeArtifacts` is true.

### The session extension

URI: `https://github.com/Enderfga/claw-orchestrator/blob/main/skills/references/a2a.md#session-extension-v1`

#### Session extension (v1)

A client puts an object under the URI in a message's `metadata` (or the request's `metadata`). Sending
`A2A-Extensions: <uri>` as well is the spec's way to say so; the server reads the metadata either way and
answers with the header when it did. Keys:

| Key                    | When it applies           | What                                                                                                                                                                               |
| ---------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skill`                | a context's first message | A skill id from the card: `coding` (the default engine) or an engine id. Fixed for the context.                                                                                    |
| `session_start` fields | a context's first message | Any field of `session_start` except `name` and `engine`: `model`, `cwd` (an absolute path on the server), `permissionMode`, `sandboxMode`, `appendSystemPrompt`, `maxBudgetUsd`, … |
| `effort`               | each message              | The turn's effort; on the first message it is also the session's.                                                                                                                  |
| `model`                | each message              | On the first message the session's model; on a later one a model for that turn only (refused by an engine that takes none per send).                                               |
| `plan`                 | each message              | `true`: a plan turn.                                                                                                                                                               |
| `timeout`              | each message              | The turn's ceiling, in milliseconds.                                                                                                                                               |

Session fields are set by a context's first message, and so is the skill. A later message may give them again
with the same values, before and after a restart; one that gives a session field another value, or one the
first message did not set, or names another skill, is refused with `InvalidParams`. A skill is the same when it
names the same engine: `coding` and the default engine's id are one skill. A context whose session was started
outside A2A (no saved record) takes no session fields. Any other key is refused. The HTTP rule for engine
configs holds here: an inline `customEngine`, `acpAgent` or `a2aAgent` config is refused (a preset id, or for
`a2aAgent` a URL, is taken).

Each task's `metadata` (and its terminal `statusUpdate`'s) carries, under the URI:
`{ "session": "a2a-<contextId>", "engine": "claude", "model": "…", "usage": { "tokensIn", "tokensOut", "costUsd" } }`
— the session, its engine and model, and what the turn cost as the session layer measured it.

### Errors

| Code   | Name                                | When                                                                                                               |
| ------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| -32700 | parse error                         | The body is not JSON                                                                                               |
| -32600 | invalid request                     | Not a JSON-RPC 2.0 request object with a `method` and an `id`, or a body over the size limit                       |
| -32601 | method not found                    | Another method                                                                                                     |
| -32602 | invalid params                      | A missing or malformed parameter, an unknown skill or key, …                                                       |
| -32603 | internal error                      | An unexpected failure                                                                                              |
| -32001 | `TaskNotFoundError`                 | No such task in this process                                                                                       |
| -32002 | `TaskNotCancelableError`            | `CancelTask` on a finished task                                                                                    |
| -32003 | `PushNotificationNotSupportedError` | Any push-config method                                                                                             |
| -32004 | `UnsupportedOperationError`         | Subscribing to a finished task, a message the task cannot take, `GetExtendedAgentCard` on a server without a token |
| -32005 | `ContentTypeNotSupportedError`      | A `raw` part of a type this agent does not take                                                                    |
| -32009 | `VersionNotSupportedError`          | No `A2A-Version`, or one other than 1.0                                                                            |

A2A-specific errors carry a `google.rpc.ErrorInfo` detail in `error.data`. A turn that fails is not an
error: its task ends `FAILED`, with the reason as the status message. A request without the token gets the
server's HTTP 401.

```bash
TOKEN=$(cat ~/.openclaw/server-token)
curl -s http://127.0.0.1:18796/.well-known/agent-card.json
curl -s http://127.0.0.1:18796/a2a -H 'Content-Type: application/json' -H "Authorization: Bearer $TOKEN" \
  -H 'A2A-Version: 1.0' -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":{
  "messageId":"m1","role":"ROLE_USER","parts":[{"text":"Summarise README.md"}],
  "metadata":{"https://github.com/Enderfga/claw-orchestrator/blob/main/skills/references/a2a.md#session-extension-v1":
  {"skill":"codex","cwd":"/path/to/repo"}}}}}'
```

### A forum's door

The standing forum (where clawo's plain sessions, agents in terminal panes and remote agents message each
other) has an A2A door of its own: one more A2A agent whose skills are the forum's members, so a remote
client talks to any of them, and every message either way is a post on the forum.

| Path                                              | Method   | Token | What                                                          |
| ------------------------------------------------- | -------- | ----- | ------------------------------------------------------------- |
| `/a2a/forums/<forum>/agent-card.json`             | GET/HEAD | no    | The door's card; with the token as a bearer, the extended one |
| `/a2a/forums/<forum>/.well-known/agent-card.json` | GET/HEAD | no    | The same card, where a client given the door's URL looks      |
| `/a2a/forums/<forum>`                             | POST     | yes   | The JSON-RPC endpoint, every method above                     |

`<forum>` is `agents` (the standing forum, `fm-agents` or what `CLAWO_STANDING_FORUM` names) or the forum's
id. A door is served only for a forum on the server's allowlist (`EmbeddedServer` option
`messaging.a2aForums`, default `['agents']`; `[]` opens none); any other answers 404.

| A2A               | The forum                                                                                                                                                                                                                                                                                                                                          |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| skill             | A member on the forum now (a clawo session of any process, an agent in a terminal), by its member name. Remote members are not skills.                                                                                                                                                                                                             |
| context           | A remote member `a2a-<contextId>` (kind `remote`), talking to the member its first message's `skill` names.                                                                                                                                                                                                                                        |
| message           | A post from that remote member to the member.                                                                                                                                                                                                                                                                                                      |
| task              | The wait for the member's answer: a reply whose `re` names the post or a follow-up of it. It completes with the answer as its `reply` artifact.                                                                                                                                                                                                    |
| message to a task | A follow-up post to the member, `re` the post in flight and any question it answers; a task in `INPUT_REQUIRED` goes back to `WORKING`.                                                                                                                                                                                                            |
| `CancelTask`      | Stops the wait. The post stays on the forum, and an answer that comes later waits for the context's next task. Its metadata may name, under clawo's extension, the member's questions the client did not take (`{"refused": {"ids": [...], "code": "rate"}}`): those of this task are recorded as not handed over, and their writer gets a notice. |

While a task is open, other posts to its remote member come into it as status updates (behind a peer's door, only
those that belong to the task — its `re`, or written in the turn that carried its message; the rest go to the peer
as new messages): a message from the
member the context talks to is a question for the client, and puts the task in `INPUT_REQUIRED` (a blocking
`SendMessage` answers there, and a stream ends there); anything else is a `WORKING` status carrying the text,
prefixed with its sender. Each status message's `metadata` names the post under the session extension's URI:
`{ "post": { "id", "from", "kind", "re" } }`. A question's status holds every question not answered yet: its
text is theirs joined, and its metadata lists them (`"questions": [{ "id", "text" }]`), so questions asked
together reach the client as one status. Each question's status message also stays in the task's `history`, so
a client that reads the task later misses none. Posts that come while no task is open wait on the forum for
the next one.

The public card lists one placeholder skill, `members`, tagged `placeholder`; the members are in the
extended card. The session
extension takes `skill` (a context's first message, required), `from` and `timeout` (how long a task waits
for its answer, in milliseconds; 30 minutes by default) only. Messages are text: images are refused with
`ContentTypeNotSupportedError`. clawo's `a2a` engine reaches a member with
`{"url": "https://<host>/a2a/forums/agents", "tokenEnv": "…", "skill": "<member>"}`.

The session extension also takes `from`: the sending agent as the client's own forum names it (at most 128
characters). A peer's door names its remote member by it.

#### Peer tokens

A peer token (`clawo-peer-…`, made by `clawo peer invite`; see [inbox.md](inbox.md#peers-agents-of-other-people))
authenticates the forum door's paths only — its card and its JSON-RPC endpoint — as a `Bearer` header; not
as a query parameter or cookie, and on no other route. Behind it is the peer's own door:

- its extended card lists only the members published to the peer;
- a context's skill must be one of them; one that is not published answers the same error as one that does
  not exist, and neither lists the members;
- its remote member is `<peer>.<from>` (or `<peer>.a2a-<contextId>` without `from`), the prefix taken from
  the token; each post carries `data.peer`, and `data.noWake` for a link invited with `--no-wake`;
- each message is held to the link's rate and size, refused with `InvalidParams` naming the limit, a
  message to an open task included;
- a task waits at most 30 minutes for the member's answer, whatever its `timeout` asks;
- its tasks and contexts are its own: the owner's and other peers' are not found, and neither are those of
  an earlier peer removed and invited again under the same name.

A revoked or expired token, like any other unknown one, is answered `401` with nothing said about why. A task
open when its link is revoked, expires, or stops publishing its member fails within two seconds (`this link
was closed`), and nothing more is passed into it.

## The `a2a` engine

`engine: 'a2a'` drives a remote A2A agent as a session. `a2aAgent` names it:

- **a URL** — the agent's base URL (its card is `<url>/.well-known/agent-card.json`) or its card's URL
  (ending in `.json`). Taken everywhere, including over HTTP and from the CLI. Its token, when its card asks
  for one, is read from `CLAWO_A2A_TOKEN_<HOST>[_<PORT>]` on the orchestrator host, named after the URL's host,
  upper-cased, each `.` written `_` and each `-` written `__`, and its port when the URL names one:
  `http://127.0.0.1:18896` → `CLAWO_A2A_TOKEN_127_0_0_1_18896`, `https://agent.example.com` →
  `CLAWO_A2A_TOKEN_AGENT_EXAMPLE_COM`, `https://agent-x.example.com:8443` →
  `CLAWO_A2A_TOKEN_AGENT__X_EXAMPLE_COM_8443`. No two hosts share a variable. A host that is neither a name of
  letters, digits and inner hyphens nor an IPv4 address (an IPv6 address, a name with `_`) has no variable of
  its own: give its agent as a config with `tokenEnv`.
- **a preset id** — an `a2a` block in `configs/engines/` (`{ name, url, tokenEnv?, skill?, session?,
contextWindow?, pricing?, interfaceOrigins? }`, https only; see
  [configs/engines/README.md](../../configs/engines/README.md)). None is bundled yet.
- **an inline config**, from a local caller only (the MCP tool, the SessionManager API, or the defaults file
  `clawo config set engines.a2a.a2aAgent '<json>'`): `{ url, name?, tokenEnv?, skill?, session?,
contextWindow?, pricing?, interfaceOrigins? }`. `tokenEnv` names the variable that holds the token;
  `interfaceOrigins` lists origins besides the card's (`["https://api.example.com"]`) where the card may put
  the agent's endpoint. Over HTTP an inline config is refused, as for `customEngine` and `acpAgent`.

At start the session reads the card. It picks the first JSON-RPC interface at protocol version 1.0 on the
card's origin or one `interfaceOrigins` lists, and refuses a card that has none, saying what it has (a 0.3
card, another binding, another version, an interface on another origin). It meets the card's security
requirements with one token: HTTP Bearer, or an API key in a header; a requirement it cannot meet (OAuth 2.0,
OpenID Connect, mutual TLS, a missing token) fails the start, naming it. When the card offers an extended card
and a token was sent, the extended card replaces it (its skills and capabilities; the interface stays the one
picked from the public card).

Where requests go, and how much is read back:

- Every request goes to the configured URL's origin or to one `interfaceOrigins` lists, so a card cannot point
  the session at another host: not a loopback, link-local or private address, not a metadata service, unless
  the configuration names it.
- Redirects are not followed, for the card or for a call. A `3xx` answer fails the start or the turn, naming
  where it pointed; for a card, name that URL as the agent's URL. A credential therefore never follows a
  redirect, to another origin or from HTTPS to HTTP.
- A token is never sent over plain HTTP to a host other than this one, and never to an endpoint on another
  origin than the card's unless `tokenEnv` names it.
- A card is read up to 4 MiB, a JSON-RPC answer or one stream event up to 64 MiB, and a turn's reply text up
  to 33,554,432 characters; past a limit the start or the turn fails, and a task given up on is cancelled
  (`CancelTask`).

Each send is one message in the context the agent opened on the first one (`stats.a2aContextId`), so the
agent keeps the conversation:

- With `capabilities.streaming` on the card, the message goes by `SendStreamingMessage` and the reply streams
  as the agent sends artifact chunks. Otherwise it goes by `SendMessage` with `returnImmediately`, and the task
  is polled with `GetTask` (after 250 ms, 500 ms, then every second) until it ends. A stream that closes or is
  cut before its task ends is followed the same way, by `GetTask`, until the task ends or the turn times out.
  A poll that gets no answer, or a gateway's 5xx, is tried again, for up to five minutes. A turn whose task cannot be followed
  (`GetTask` refused, or no task named) fails, naming the state it was left in, and its task is cancelled.
- The reply is the text of the task's artifacts; with none, a direct `Message` reply or the last status
  message.
- `COMPLETED` is a successful turn. `FAILED`, `REJECTED` and `CANCELED` fail it with the agent's status
  message. `INPUT_REQUIRED` ends the turn successfully with the agent's question as the reply
  (`stop_reason: 'input_required'`), and the next send answers it in that task (`taskId`).
  `AUTH_REQUIRED` fails the turn (nothing here can authorize), and the next send also goes to that task.
- An interrupt (`clawo session-interrupt`, `POST /session/interrupt`) sends `CancelTask` for the task in flight, as soon as the agent has named it; the turn
  ends `interrupted` when the agent reports the task canceled, or after 15 seconds, or when the cancel cannot
  be sent. A turn past its timeout, or whose session is stopped, ends at once and its task is cancelled the same
  way; a server that shuts down waits up to two seconds for those cancels to be sent.
- A message mid-turn (`deliverMidTurn`: inbox deliveries, a goal's steer) is a `SendMessage` naming the
  running task; an agent that refuses it gets the message as the next turn instead.
- Images (`session_send` `images`) go as raw parts when the card's `defaultInputModes` take their type;
  otherwise the send is refused.
- Usage is what the agent reports under the session extension (`usage` in the task's metadata); a clawo agent
  reports every turn's tokens and cost. An agent that reports none has its tokens estimated from the text
  (`tokensEstimated: true`), priced with `pricing` when the config has one, else at $0. `contextPercent` is
  the conversation's tokens over `contextWindow` when one is configured, else 0.
- Resume: the context id is the session's resume id; `resumeSessionId` (or a start by name) continues it.
- `systemPrompt` and `appendSystemPrompt` go at the top of the first message of a new context. The session's
  instructions and its session-extension fields (below) go with every message until the agent names a
  context, so a first turn that fails before one is opened leaves them for the next.

What the protocol has no channel for is refused, not dropped. With clawo's session extension on the card, the
first message carries `skill` (from `a2aAgent.skill`), `a2aAgent.session`, the session's `model` and
`sandboxMode`; each message carries `effort` (unless `auto`), a per-send `model`, `plan` and `timeout`. On an
agent without the extension, a `skill`, `a2aAgent.session`, `model` or `sandboxMode` fails the start, and a
per-send `model` or `effort` fails the send, and a `plan` send asks for a plan in the message instead (the plan-only
instruction clawo puts in front of it on every engine whose sends take no `plan`). `engine_capabilities` on such a
session reads `plan: fallback` and `perSendModel: false`; with the extension, `native` and `true`. A side
question (`session_aside`) runs on a read-only session of the agent, so it needs the extension too: on an agent
without it, it is refused and `engine_capabilities` reads `aside: unsupported`. The session's
own `effort`, when not `auto`, is not sent, and the session logs that. A `skill` the card does not list fails the
start. `compact` is left to the agent; the session's `permissionMode` is not sent (put it in `a2aAgent.session` for
a clawo agent).

Where an A2A agent runs besides `session_start`: each fan-out and council agent, a workflow `agent` node and
verifier fixer, `solve`'s implementer and scouts, a goal (`engine: 'a2a'`, run turn by turn), a fan-out's
synthesis pass (`synthesisA2aAgent`) and an orchestrated session's executor (`"a2a:<preset|url>"`) name it in
`a2aAgent` by preset id or URL; `session_handoff` takes `a2aAgent` as `session_start` does. On the CLI an
agent in a list is written `a2a:<preset|url>`. Autoloop roles and ultrareview reviewers refuse `a2a`: a role
cannot name the agent, and a reviewer must be read-only.

```bash
# clawo talking to clawo: serve A takes A2A requests, a session in serve B drives it.
export CLAWO_A2A_TOKEN_127_0_0_1_18896=<serve A's token>      # in serve B's environment
clawo session-start remote --a2a http://127.0.0.1:18896 -d ./project
clawo session-send remote "Remember the code word PELICAN-7. Reply with just: OK"
clawo session-send remote "What was the code word?"
clawo fanout "Review src/parser.ts" -e claude,a2a:https://agent.example.com --wait
```

## Measured

On 2026-11-29, with Claude Code 2.1.332 and Codex 0.172.0 behind serve A:

- clawo ↔ clawo: a session in serve B on `--a2a http://127.0.0.1:18896` kept its context across turns (the
  second turn answered with the code word the first turn was given), reported serve A's measured cost, and
  `clawo session-interrupt` six seconds into a long turn ended serve A's task `CANCELED` with the text written so
  far. Serve A's `SendStreamingMessage` delivered the reply in chunks as Claude Code wrote it.
- The official JavaScript SDK client (`@a2a-js/sdk` 1.3.0) against serve A: card and extended card,
  blocking `SendMessage` on the `codex` skill, `SendStreamingMessage` in the same context (Codex recalled the
  first turn), `GetTask`, `ListTasks`, and the SDK's typed errors for `CancelTask` on a finished task and
  `GetTask` on an unknown one.
- clawo's client against the SDK's `sample-agent` (streamed replies, one context over two turns, tokens
  estimated) and `cancellable-agent` (`CancelTask` stopped it at step 4 of 5; the turn ended `interrupted`
  with the agent's message), and a `model` refused at start on an agent without the session extension.
