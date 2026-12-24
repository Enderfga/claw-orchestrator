/**
 * Embedded HTTP Server — auto-starts with plugin, serves CLI commands
 *
 * This is NOT a separate process. It runs inside the plugin (or standalone)
 * and provides HTTP endpoints for the CLI to connect to.
 *
 * Users never need to configure or manage this — it just works.
 */

import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import { SessionManager } from './session-manager.js';
import { sanitizeCwd, validateRegex } from './validation.js';
import { resolveSecretRefs } from './kernel/secrets.js';
import { runIsDetached, summarize, type RunSummary } from './kernel/store.js';
import type { RunRecord } from './kernel/types.js';
import {
  asForumPost,
  forumListing,
  forumOfRun,
  isForumPostId,
  postDetail,
  readForumPosts,
  summarizePost,
  tailForum,
} from './dashboard/forum-feed.js';
import { validateAutoloopTimeoutConfig } from './autoloop/types.js';
import { isUnconfirmedChatNotice } from './autoloop/dispatcher.js';
import { followForumPosts } from './autoloop/forum-bridge.js';
import { boundedErrorReason } from './sanitize.js';
import type { EffortLevel, EngineType } from './types.js';
import type { ModeSpec } from './modes.js';
import { handleChatCompletion } from './openai-compat.js';
import { getModelList } from './models.js';
import { RUN_LIMITS, groupRunOutcomes, readRunOutcomes, type RunLimit, type RunOutcomeGrouping } from './run-ledger.js';
import { MAX_UPLOAD_BODY_BYTES } from './ultraapp/files.js';
import { answerText } from './ultraapp/manager.js';
import { streamSend, wantsEventStream } from './turn-stream.js';
import { A2A_MAX_BODY_BYTES, A2aServer, serveAgentCard, writeRpcError } from './a2a/server.js';
import { A2A_ERROR, A2A_RPC_PATH, AGENT_CARD_PATH } from './a2a/protocol.js';
import { ForumA2aManager, ForumDoorCatalog, forumDoorPath } from './messaging/a2a-door.js';
import type { PeerAuth } from './messaging/peers.js';
import type { Messaging } from './messaging/index.js';

import {
  DEFAULT_SERVER_PORT,
  MAX_BODY_SIZE,
  RATE_LIMIT_MAX_REQUESTS,
  RATE_LIMIT_WINDOW_MS,
  OPENAI_COMPAT_SESSION_PREFIX,
  DEFAULT_MAX_ROUNDS,
} from './constants.js';

// Grace period for server.close() to drain connections before lingering
// SSE/keep-alive sockets are force-dropped (otherwise close() hangs forever).
const SERVER_CLOSE_GRACE_MS = 5000;

function autoloopErrorStatus(error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  if (/^Autoloop run '.+' not found in registry$/.test(message)) return 404;
  if (/^Autoloop with id '.+' (?:already exists|is being deleted|is still starting)$/.test(message)) return 409;
  if (/^Autoloop session name '.+' is already in use$/.test(message)) return 409;
  // The caller's workspace refuses the start; the same request succeeds once
  // the worktree is clean and the run ledger can be ignored.
  if (/^Autoloop workspace has uncommitted changes\b/.test(message)) return 409;
  if (/^Autoloop could not isolate the run ledger from Git$/.test(message)) return 409;
  if (/^(?:Planner|Coder|Reviewer) engine '.+' is not supported(?: by Autoloop)?$/.test(message)) return 400;
  if (/^(?:Planner|Coder|Reviewer) effort\b/.test(message)) return 400;
  // Any custom-engine config complaint is caller error, not a server fault.
  // The old form pinned a single dotted segment and the verb "must be", so
  // `config.args.permissionMode must be a string` and `config.env must contain
  // only string values` both fell through to 500 — the opposite of the split
  // this helper exists to provide.
  if (/^(?:Planner|Coder|Reviewer) custom engine config\b/.test(message)) return 400;
  if (/^(?:sendTimeoutMs|activityLeaseMs|autoloopHardTimeoutMs|pendingDispatchId)\b/.test(message)) return 400;
  if (/^(?:allow_decrease|activity_lease_ms|autoloop_hard_timeout_ms) is not supported\b/.test(message)) return 400;
  if (/^pending dispatch\b/.test(message)) return 400;
  if (/^Autoloop run '.+' (?:has no pending dispatch|is not awaiting a recoverable send timeout)/.test(message)) {
    return 400;
  }
  return 500;
}

/**
 * The HTTP token is a full-control credential: a request that carries it can
 * already run commands as the server's user — a `bypassPermissions` session, a
 * contract `command` check, the `launcher` of a session or a workflow `goal`
 * node. So this refusal is not a security boundary, and nothing should rely on
 * it as one; the threat model is in skills/references/getting-started.md
 * (Security model).
 *
 * What it keeps is that credential-bearing engine configs — a binary, its argv
 * and an env that usually carries credentials — never travel in request bodies
 * or get stored in run specs (see kernel/secrets.ts). Over HTTP they are chosen
 * by bundled preset id, or on autoloop resume by `*CustomEngineRef` name
 * resolved from the server's environment. Built-in engines (the actual ask in
 * #72) stay fully selectable.
 */
//
// Matched by SHAPE, not by an allowlist of known keys, and applied to every
// request body in `route()` rather than to the handful of routes that were
// remembered. The list form covered `planner_/coder_/reviewer_custom_engine`
// and missed `customEngine` — the camelCase spelling `session_start` accepts —
// so `/session/start` handed the object straight to `startSession()`, which
// dispatches it to `PersistentCustomSession` and spawns `bin`. A per-route
// guard is only ever as good as the memory of whoever adds the next route.
// `acpAgent` is the same thing for the `acp` engine: an inline config names the
// command to run. `a2aAgent` names a URL and the variable whose value is sent to it.
const CUSTOM_ENGINE_KEY = /(custom_?engines?|acp_?agents?|a2a_?agents?)$/i;

/**
 * The routes a GET (or HEAD) may reach: reads that change nothing. Every other
 * route answers only POST. An allow-list rather than a list of state-changing
 * routes, so a route added later, or a path `route()` also matches with extra
 * segments (`/ultraapp/<id>/answer/x`), is refused by default.
 */
const READ_ROUTES = new Set([
  '/health',
  '/login',
  '/dashboard',
  '/dashboard/',
  '/dashboard/index.html',
  '/dash',
  '/dash/',
  '/session/list',
  '/session/status',
  '/session/grep',
  '/session/cost',
  '/session/team-list',
  '/swarm/status',
  '/swarm/board',
  '/runs',
  '/runs/outcomes',
  '/agents',
  '/skills',
  '/rules',
  '/v1/models',
  '/v1/sessions',
  '/council/list',
  '/workflow/list',
  '/autoloop/list',
  '/ultraapp/list',
  '/tool',
]);
const READ_ROUTE_PATTERN =
  /^\/(?:council\/[^/]+\/(?:state|events)|workflow\/[^/]+\/(?:state|evidence|events|forum)|autoloop\/[^/]+\/(?:state|push_log|chat_history|events|resume-requirements)|ultraapp\/(?!new$)[^/]+(?:\/(?:artifacts|events))?)$/;

function isReadRoute(path: string): boolean {
  return READ_ROUTES.has(path) || READ_ROUTE_PATTERN.test(path);
}

/**
 * A forum's A2A door: its JSON-RPC endpoint `/a2a/forums/<forum>`, and its card
 * at `<endpoint>/agent-card.json` or `<endpoint>/.well-known/agent-card.json`
 * (where a client given the endpoint's URL looks). `<forum>` is a forum id, or
 * `agents` for the standing forum.
 */
const FORUM_DOOR_ROUTE = /^\/a2a\/forums\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})(\/(?:\.well-known\/)?agent-card\.json)?$/;

/** The forums whose door the server opens by default: the standing forum. */
const DEFAULT_A2A_FORUMS = ['agents'];

/** A JSON-RPC endpoint of an A2A agent: `/a2a`, or a forum's door. */
function isA2aRpcPath(path: string): boolean {
  if (path === A2A_RPC_PATH) return true;
  const door = FORUM_DOOR_ROUTE.exec(path);
  return !!door && !door[2];
}

export interface EmbeddedServerOptions {
  messaging?: {
    /**
     * The forums whose A2A door the server opens (`/a2a/forums/<forum>`):
     * forum ids, `agents` for the standing forum. Default `['agents']`; `[]`
     * opens none.
     */
    a2aForums?: string[];
  };
}

/** A Host header naming this machine by a loopback name, with or without a port. */
const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
/** A browser Origin on this machine. 0.0.0.0 is a bind address, never a real Origin. */
const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const MAX_SCAN_DEPTH = 12;

/**
 * Deep-scan a request body for any custom-engine payload, returning the
 * offending key path. Bodies here are small JSON documents (`MAX_BODY_SIZE`
 * bounds them) and the depth cap stops a pathological nesting from costing
 * more than the parse already did.
 */
function findCustomEngineKey(value: unknown, depth = 0, trail = ''): string | null {
  if (depth > MAX_SCAN_DEPTH || typeof value !== 'object' || value === null) return null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findCustomEngineKey(value[i], depth + 1, `${trail}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const path = trail ? `${trail}.${key}` : key;
    // A string here is a preset id: it selects one of the descriptions this
    // package ships and cannot introduce a binary or argv of its own. That is
    // the same class as naming a built-in engine, which this surface already
    // allows — and `engine: 'codex'` spawns an executable too, so "spawns
    // something" was never the line. Arbitrary argv is.
    if (CUSTOM_ENGINE_KEY.test(key) && isInlineCustomEngine(child)) return path;
    const hit = findCustomEngineKey(child, depth + 1, path);
    if (hit) return hit;
  }
  return null;
}

/**
 * An inline config — the form that carries a binary and argv of its own.
 *
 * Tested by the thing that makes it dangerous: a name that resolves to an
 * executable. `CustomEngineConfig` requires `bin`, and `resolveBin()` reads only
 * `binEnv` then `bin`, so an object carrying neither cannot spawn anything.
 *
 * "Any object at all" was too wide, and not in a harmless direction. A request
 * body may legitimately contain *descriptions* of this shape rather than an
 * instance of it — an OpenAI/Anthropic `tools` array carries JSON Schema, and
 * this package's own `autoloop_start` schema declares
 * `planner_custom_engine` / `coder_custom_engine` / `reviewer_custom_engine`.
 * Those property definitions are objects, so the old test rejected the whole
 * request: every tool-bearing turn through `/v1/chat/completions` failed with a
 * 400 while a tool-free smoke test passed, which is why it went unnoticed.
 */
function isInlineCustomEngine(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const cfg = value as {
    bin?: unknown;
    binEnv?: unknown;
    command?: unknown;
    commandEnv?: unknown;
    url?: unknown;
    tokenEnv?: unknown;
  };
  return (
    typeof cfg.bin === 'string' ||
    typeof cfg.binEnv === 'string' ||
    typeof cfg.command === 'string' ||
    typeof cfg.commandEnv === 'string' ||
    typeof cfg.url === 'string' ||
    typeof cfg.tokenEnv === 'string'
  );
}

function rejectCustomEngineOverHttp(body: unknown): string | null {
  const key = findCustomEngineKey(body);
  if (!key) return null;
  return `${key} may not be given as an inline config over HTTP: it names an executable and its arguments, or a credential to send, so it is accepted only from a local caller (MCP tool / SessionManager API). Pass the id of a bundled engine preset instead (for an A2A agent, its URL), or use a built-in engine.`;
}

/**
 * Exposed so the tool registry can check its own schemas against this guard.
 * The schemas are what a host sends back in a `tools` array, and several of
 * them describe custom-engine properties — the guard must read those as
 * descriptions, not as an attempt to name a binary.
 */
export const __rejectCustomEngineOverHttpForTest = rejectCustomEngineOverHttp;

/**
 * A guarded SSE writer.
 *
 * Every one of these endpoints writes from an EventEmitter callback, and an
 * event can fire between the client closing the socket and the `close` handler
 * detaching the listener. Writing then throws ERR_STREAM_WRITE_AFTER_END inside
 * the emitter callback, where nothing catches it. The autoloop handler was
 * hardened for exactly this and the other three were not, so the guard lives in
 * one place now rather than in each closure that remembers to have it.
 */
/**
 * How often an open event stream gets a comment line when nothing else is sent.
 * A long node can go many minutes without an event, and Node's fetch drops a
 * response body that has been silent for five: `clawo … --wait` then saw its
 * stream end with the run still running, and exited 1 mid-run.
 */
const SSE_HEARTBEAT_MS = 25_000;

function sseSender(res: http.ServerResponse): (event: string, data: unknown, id?: string) => void {
  let closed = false;
  const heartbeat = setInterval(() => {
    if (closed || res.writableEnded || !res.writable) return;
    try {
      res.write(': keepalive\n\n');
    } catch {
      closed = true;
    }
  }, SSE_HEARTBEAT_MS);
  heartbeat.unref?.();
  res.on('close', () => {
    closed = true;
    clearInterval(heartbeat);
  });
  return (event: string, data: unknown, id?: string): void => {
    if (closed || res.writableEnded || !res.writable) return;
    try {
      res.write(`event: ${event}\n`);
      // An id lets a reconnecting EventSource say where it was (`Last-Event-ID`).
      if (id !== undefined && !/[\r\n]/.test(id)) res.write(`id: ${id}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    } catch {
      // Connection broke mid-write; stop sending. The route's own `close`
      // handler detaches listeners and ends the response.
      closed = true;
    }
  };
}

/** Test seam: the guard is invisible from outside, and an unguarded write throws where nothing catches it. */
export const __sseSenderForTest = sseSender;

/**
 * The request target as a URL, or undefined when it is not an origin-form path
 * this server serves. `//host/...` is a network-path reference, not a path, and
 * some targets make `new URL` throw.
 */
export function parseRequestTarget(target: string | undefined, port: number): URL | undefined {
  const raw = target || '/';
  if (!raw.startsWith('/') || raw.startsWith('//')) return undefined;
  try {
    return new URL(raw, `http://localhost:${port}`);
  } catch {
    return undefined;
  }
}

/** Fail one request that threw outside a route's own handling, and keep serving. */
function failRequest(res: http.ServerResponse, err: unknown): void {
  console.warn(`[embedded-server] request failed: ${boundedErrorReason(err)}`);
  try {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Internal error' }));
  } catch {
    res.destroy();
  }
}

/** Compare a presented secret with the expected one in constant time. */
export function sameSecret(presented: string | null | undefined, expected: string): boolean {
  if (typeof presented !== 'string') return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Where `/login` sends the browser: a path on this server, never another site.
 * Resolved the way a browser resolves `Location`, so `/\\evil.com`, a tab or
 * newline inside `//`, and `/.//evil.com` cannot turn into another host.
 */
export function loginRedirectTarget(raw: string | null | undefined): string {
  const fallback = '/dashboard';
  if (!raw || !raw.startsWith('/')) return fallback;
  const base = 'http://clawo.invalid';
  let u: URL;
  try {
    u = new URL(raw, base);
  } catch {
    return fallback;
  }
  if (u.origin !== base || u.pathname.startsWith('//')) return fallback;
  return u.pathname + u.search + u.hash;
}

/**
 * A plugin tool as the server calls it: `POST /tool/<name>` runs it with the body
 * as its parameters, and `GET /tool` lists them. The plugin entry hands these
 * over (`setTools`), so every tool, not only those with a route of their own, is
 * reachable over HTTP and from `clawo tool`.
 */
export interface HttpTool {
  description?: string;
  parameters?: unknown;
  execute(toolCallId: string, params: Record<string, unknown>): Promise<{ content?: unknown; details?: unknown }>;
}

export class EmbeddedServer {
  private server: http.Server | null = null;
  private manager: SessionManager;
  private port: number;
  private authToken: string | null = null;
  private _rateWindows = new Map<string, number[]>();
  private _rateLimitCleanupTimer: ReturnType<typeof setInterval> | null = null;
  private _rateLimit: number;
  private host: string;

  private tools: ReadonlyMap<string, HttpTool> = new Map();
  private a2a?: A2aServer;
  /** The open forum doors, by forum id. */
  private doors = new Map<string, A2aServer>();
  private readonly a2aForums: string[];

  /** The plugin's tools, for `GET /tool` and `POST /tool/<name>`. */
  setTools(tools: ReadonlyMap<string, HttpTool>): void {
    this.tools = tools;
  }

  constructor(manager: SessionManager, port?: number, host?: string, options: EmbeddedServerOptions = {}) {
    this.manager = manager;
    this.port = port || DEFAULT_SERVER_PORT;
    this.host = host || process.env.OPENCLAW_SERVER_HOST || '127.0.0.1';
    this._rateLimit = parseInt(process.env.OPENCLAW_RATE_LIMIT || '', 10) || RATE_LIMIT_MAX_REQUESTS;
    this.a2aForums = [...(options.messaging?.a2aForums ?? DEFAULT_A2A_FORUMS)];
  }

  /**
   * The A2A door of the forum a door route names (`agents`: the standing forum),
   * opened on first use; undefined when the forum is not on the allowlist, or is
   * not the forum this server's messaging carries. With `peer`, that peer's own
   * door: the same forum, scoped to what its link allows (peers.ts), its
   * contexts and tasks apart from the owner's and every other peer's.
   */
  private forumDoor(segment: string, peer?: PeerAuth): A2aServer | undefined {
    const messaging = (this.manager as { messaging?: Messaging }).messaging;
    if (!messaging) return undefined;
    // `agents` is the standing forum this server's messaging carries.
    const idOf = (name: string) => (name === 'agents' ? messaging.forumId : name);
    const forumId = idOf(segment);
    if (forumId !== messaging.forumId || !this.a2aForums.some((f) => idOf(f) === forumId)) return undefined;
    // A peer's door is its record's: a peer removed and invited again under the name gets a new one.
    const peerKey = peer ? `${forumId}\npeer:${peer.peer.name}\n` : undefined;
    const key = peer ? `${peerKey}${peer.peer.id ?? ''}` : forumId;
    let door = this.doors.get(key);
    if (!door) {
      if (peerKey) for (const k of [...this.doors.keys()]) if (k.startsWith(peerKey)) this.doors.delete(k);
      const scope = peer ? { name: peer.peer.name, id: peer.peer.id, store: messaging.peers } : undefined;
      door = new A2aServer(
        new ForumA2aManager(messaging, {
          getVersion: () => this.manager.getVersion(),
          ...(scope ? { peer: scope } : {}),
        }),
        {
          // A peer's door is reached only with its token: it is always authenticated.
          auth: () => (peer ? true : !!this.authToken),
          fallbackHost: `${this.host}:${this.port}`,
          catalog: new ForumDoorCatalog(messaging, {
            rpcPath: forumDoorPath(forumId),
            ...(scope ? { peer: scope } : {}),
          }),
        },
      );
      this.doors.set(key, door);
    }
    return door;
  }

  /**
   * The peer a request on a door path authenticates with its bearer token (peers.ts): a live
   * inbound link's token opens that peer's door and nothing else. Undefined on any other path,
   * for the control token, and for a token that is no live link's.
   */
  private doorPeer(path: string, authorization: string | undefined): PeerAuth {
    if (!FORUM_DOOR_ROUTE.test(path)) return undefined;
    const messaging = (this.manager as { messaging?: Messaging }).messaging;
    if (!messaging) return undefined;
    const token = this.controlToken();
    if (token && sameSecret(authorization, `Bearer ${token}`)) return undefined;
    return messaging.peers.authenticate(authorization);
  }

  private _checkRateLimit(ip: string): boolean {
    const now = Date.now();
    const window = this._rateWindows.get(ip) || [];
    const recent = window.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
    this._rateWindows.set(ip, recent);
    // A refused request is not recorded: the window stays at most the limit
    // long, and a client over it is let back in as soon as the window allows.
    if (recent.length >= this._rateLimit) return false;
    recent.push(now);
    return true;
  }

  /**
   * Try to reuse the token persisted by a previous server. Returns null if
   * the file is absent, unreadable, the wrong shape, or the wrong perms.
   * We accept any 32+ hex-char string (the format crypto.randomBytes(32)
   * produces) — anything else is treated as garbage and rotated out.
   */
  /**
   * The token a request must carry right now, or undefined when auth is off.
   * Read fresh: another clawo instance can rewrite the token file mid-life (see
   * the request handler). The UltraApp router asks for it too, to keep it from
   * app backends.
   */
  controlToken(): string | undefined {
    if (!this.authToken) return undefined;
    const env = process.env.OPENCLAW_SERVER_TOKEN;
    if (typeof env === 'string' && env !== '' && env !== 'disabled') return env;
    return this._readPersistedToken() ?? this.authToken;
  }

  private _readPersistedToken(): string | null {
    const tokenPath = path.join(os.homedir(), '.openclaw', 'server-token');
    try {
      const raw = fs.readFileSync(tokenPath, 'utf-8').trim();
      // 64 hex chars from crypto.randomBytes(32).toString('hex'). Accept
      // ≥32 to be lenient with env-token-style strings copied into the file.
      if (/^[0-9a-fA-F]{32,256}$/.test(raw)) return raw;
      return null;
    } catch {
      return null;
    }
  }

  private _writeTokenFile(token: string): void {
    const tokenDir = path.join(os.homedir(), '.openclaw');
    try {
      if (!fs.existsSync(tokenDir)) fs.mkdirSync(tokenDir, { recursive: true });
      fs.writeFileSync(path.join(tokenDir, 'server-token'), token, { mode: 0o600 });
    } catch (err) {
      console.warn(`[embedded-server] failed to write server-token file: ${(err as Error).message}`);
    }
  }

  async start(): Promise<number> {
    // Auth token policy (changed in 3.5.6 — closes CWE-306 from issue #61):
    //
    //   default                    → auto-generate 32-byte random token,
    //                                  write to ~/.openclaw/server-token mode 0600.
    //                                  Required on every non-/health request via
    //                                  Bearer header OR `clawo_auth` cookie OR
    //                                  ?token=<v> query.
    //   OPENCLAW_SERVER_TOKEN=<v>  → use the explicit token (legacy behaviour).
    //   OPENCLAW_SERVER_TOKEN=disabled → opt out of auth entirely. Only safe on
    //                                  a single-user host; loud warning at start.
    //
    // The file is mode 0600 (owner-read-only). Same-user CLI + dashboard read it;
    // other users on the same box cannot. Browsers reach /dashboard via the
    // `?token=<v>` query once; the server replies with a Set-Cookie so subsequent
    // requests authenticate via the cookie.
    const envToken = process.env.OPENCLAW_SERVER_TOKEN;
    if (envToken === 'disabled') {
      this.authToken = null;
      console.warn(
        '[embedded-server] OPENCLAW_SERVER_TOKEN=disabled — authentication is OFF. ' +
          'All endpoints are reachable to any process that can connect; only loopback Host names and origins are served. ' +
          'Only safe on a trusted single-user host.',
      );
    } else if (envToken) {
      this.authToken = envToken;
    } else {
      // Reuse the existing on-disk token if one is present and well-formed.
      // Without this, every `clawo serve` restart rotates the token and
      // invalidates the browser cookie / CLI session — users had to re-login
      // to the dashboard after each restart. The token file is mode 0600
      // (owner-read-only), so reuse on a single-user host has the same
      // threat model as the freshly-generated token.
      const persisted = this._readPersistedToken();
      this.authToken = persisted ?? crypto.randomBytes(32).toString('hex');
    }
    // Note: the file write is deferred to the listen()-success callback below,
    // so a loser-of-EADDRINUSE race doesn't clobber the winner's token file.

    this._rateLimitCleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [ip, timestamps] of this._rateWindows) {
        const recent = timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
        if (recent.length === 0) this._rateWindows.delete(ip);
        else this._rateWindows.set(ip, recent);
      }
    }, RATE_LIMIT_WINDOW_MS);
    this._rateLimitCleanupTimer.unref();

    return new Promise((resolve, reject) => {
      // The boundary every request passes: a throw in the handler fails that
      // request, never the process. In the OpenClaw plugin the process is the
      // gateway itself.
      this.server = http.createServer((req, res) => {
        try {
          this.handleRequest(req, res);
        } catch (err) {
          failRequest(res, err);
        }
      });

      this.server.on('error', (err: NodeJS.ErrnoException) => {
        // start() failed after the rate-limit timer was armed — clear it so it
        // does not leak (the listen-success path keeps it; every failure path
        // must tear it down).
        if (this._rateLimitCleanupTimer) {
          clearInterval(this._rateLimitCleanupTimer);
          this._rateLimitCleanupTimer = null;
        }
        if (err.code === 'EADDRINUSE') {
          // Port already in use — another instance running, skip
          console.log(`[embedded-server] Port ${this.port} in use, skipping (another instance running)`);
          this.server = null;
          resolve(0);
        } else {
          this.server = null;
          reject(err);
        }
      });

      this.server.listen(this.port, this.host, () => {
        // Bound successfully — NOW persist the token. A second instance that
        // loses EADDRINUSE never reaches this callback and leaves the file alone.
        if (this.authToken) {
          // A server given its token through OPENCLAW_SERVER_TOKEN does not
          // own the shared file when another server already wrote one: a
          // second instance on another port would otherwise swap the token
          // every file-reading client uses for the first one.
          const persisted = this._readPersistedToken();
          const envToken = process.env.OPENCLAW_SERVER_TOKEN;
          const ownsFile = !envToken || !persisted || persisted === this.authToken;
          if (ownsFile) this._writeTokenFile(this.authToken);
          const tokenFile = ownsFile
            ? path.join(os.homedir(), '.openclaw', 'server-token')
            : 'none (token from OPENCLAW_SERVER_TOKEN)';
          console.log(`[embedded-server] Listening on http://${this.host}:${this.port} (auth enabled)`);
          console.log(`[embedded-server] Token file: ${tokenFile}`);
          // Only print the token-bearing convenience URL to an interactive TTY.
          // When stdout is captured (launchd, journald, log files, CI) the token
          // must NOT land in logs — direct the operator to the 0600 token file.
          if (process.stdout.isTTY) {
            console.log(
              `[embedded-server] Dashboard:  http://${this.host}:${this.port}/dashboard?token=${this.authToken}`,
            );
          } else {
            console.log(
              `[embedded-server] Dashboard:  http://${this.host}:${this.port}/dashboard  (token in ${tokenFile})`,
            );
          }
        } else {
          console.log(`[embedded-server] Listening on http://${this.host}:${this.port} (AUTH DISABLED)`);
        }
        resolve(this.port);
      });
    });
  }

  async stop(): Promise<void> {
    if (this._rateLimitCleanupTimer) {
      clearInterval(this._rateLimitCleanupTimer);
      this._rateLimitCleanupTimer = null;
    }
    // NOTE: we intentionally do NOT delete the token file on stop. Keeping
    // it lets the next server invocation reuse the same token (see
    // _readPersistedToken), which means browser cookies / open dashboard
    // tabs / CLI sessions survive a `clawo serve` restart. The file is
    // mode 0600 so it does not widen the threat surface while the server
    // is down. If you need to rotate the token, delete the file manually
    // or set OPENCLAW_SERVER_TOKEN explicitly.
    if (!this.server) return;
    const server = this.server;
    this.server = null; // clear ref up-front so a concurrent start() can't race on a closing server
    return new Promise((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      // SSE / keep-alive connections never close on their own, so a bare
      // close() can hang forever. Force-drop lingering sockets after a grace
      // period (and immediately on Node versions that expose the helper).
      const forceTimer = setTimeout(() => {
        const closeAll = (server as http.Server & { closeAllConnections?: () => void }).closeAllConnections;
        if (typeof closeAll === 'function') closeAll.call(server);
        done();
      }, SERVER_CLOSE_GRACE_MS);
      forceTimer.unref();
      server.close(() => {
        clearTimeout(forceTimer);
        done();
      });
    });
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    // With auth off (OPENCLAW_SERVER_TOKEN=disabled) only the network guards the
    // agents behind these routes, so a web page in a browser on this host must
    // not reach them. A DNS-rebound hostname arrives with a foreign Host; a page
    // on another site sends its Origin (on every cross-origin POST, preflighted
    // or not) or, for a plain <img>/<script> GET, Sec-Fetch-Site: cross-site.
    // While auth is off, serve only loopback Host names and loopback origins.
    const authOff = !this.authToken;
    if (authOff) {
      const reqOrigin = req.headers.origin;
      const foreignHost = !LOOPBACK_HOST.test(req.headers.host ?? '');
      const foreignOrigin = reqOrigin !== undefined && !LOOPBACK_ORIGIN.test(reqOrigin);
      const crossSiteNoOrigin = reqOrigin === undefined && req.headers['sec-fetch-site'] === 'cross-site';
      if (foreignHost || foreignOrigin || crossSiteNoOrigin) {
        req.resume();
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: false,
            error:
              'Authentication is disabled, so only requests from this host (Host and Origin localhost, 127.0.0.1 or [::1]) are served',
          }),
        );
        return;
      }
    }

    // Parsed once, here, before anything reads it. `new URL()` throws on a target
    // such as `//[/` (a network-path reference with an invalid host), and a throw
    // from this listener is uncaught: it would end the process, which for the
    // plugin is the OpenClaw Gateway, before any token check. A target that
    // parses but is not a path (`//host/...`) is refused too.
    const url = parseRequestTarget(req.url, this.port);
    if (!url) {
      req.resume();
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Invalid request target' }));
      return;
    }
    const path = url.pathname;

    // CORS — localhost by default; with auth on, /v1/ paths allow all origins
    // (for webchat frontends) and OPENCLAW_CORS_ORIGINS=* allows all paths.
    const origin = req.headers.origin || '';
    const corsAllowAll = process.env.OPENCLAW_CORS_ORIGINS === '*';
    const isV1Path = path.startsWith('/v1/');
    const isLocalhost = LOOPBACK_ORIGIN.test(origin);
    if (isLocalhost || (!authOff && (isV1Path || corsAllowAll))) {
      res.setHeader('Access-Control-Allow-Origin', origin || '*');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    // X-Session-Id and X-Session-Reset are how an OpenAI-compat client keys and resets its
    // conversation. A browser only sends a custom header if the preflight allows it, so leaving
    // them out made every cross-origin client that used them fail before the request was sent.
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Session-Id, X-Session-Reset');
    if (req.method === 'OPTIONS') {
      res.writeHead(200);
      res.end();
      return;
    }

    // Health answers before authentication, rate limiting and body reading. It
    // needs none of them, and it is the one route open without a token, so a
    // request to it must neither have its body buffered nor count against the
    // rate limit that authenticated clients from the same address share.
    if (path === '/health') {
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ ok: true, version: this.manager.getVersion(), sessions: this.manager.listSessions().length }),
      );
      return;
    }

    // The A2A agent card is how a client learns which token to send, so it is
    // read without one; it holds no session or run data.
    if (path === AGENT_CARD_PATH) {
      serveAgentCard(req, res, {
        auth: !!this.authToken,
        version: this.manager.getVersion(),
        fallbackHost: `${this.host}:${this.port}`,
      });
      return;
    }

    // A forum door's card, the same way: public without the token. The members,
    // its skills, are in the extended card: given here to a request that carries
    // the token as a bearer, and to GetExtendedAgentCard.
    // A peer's token (peers.ts) is read on door paths only: there it opens that peer's door.
    const peer = this.doorPeer(path, req.headers.authorization);
    const doorCard = FORUM_DOOR_ROUTE.exec(path);
    if (doorCard?.[2]) {
      const door = this.forumDoor(doorCard[1], peer);
      if (!door) {
        req.resume();
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `No A2A door for forum ${doorCard[1]}` }));
        return;
      }
      const token = this.controlToken();
      serveAgentCard(req, res, {
        auth: peer ? true : !!this.authToken,
        extended: !!peer || (!!token && sameSecret(req.headers.authorization, `Bearer ${token}`)),
        version: this.manager.getVersion(),
        fallbackHost: `${this.host}:${this.port}`,
        catalog: door.catalog,
      });
      return;
    }

    // Auth: accept Bearer header, `clawo_auth` cookie, or `?token=` query.
    // We re-read ~/.openclaw/server-token PER REQUEST (64-byte read, kernel
    // page cache, microseconds). Necessary because another clawo instance
    // (nohup test, second launchd, npm test process) can overwrite the file
    // mid-life; a reverse proxy that reads the file fresh on every request
    // would then inject a token we no longer hold, and we would 401 everything
    // it forwards.
    // A peer's token passes here on its door's JSON-RPC path, and on no other.
    const peerOnDoor = !!peer && req.method === 'POST' && isA2aRpcPath(path) && path !== A2A_RPC_PATH;
    if (this.authToken && !peerOnDoor) {
      const liveToken = this.controlToken() as string;

      const authHeader = req.headers.authorization || '';
      const queryToken = url.searchParams.get('token');
      const cookieHeader = req.headers.cookie || '';
      const cookieToken = /(?:^|;\s*)clawo_auth=([^;]+)/.exec(cookieHeader)?.[1];

      const bearerOk = sameSecret(authHeader, `Bearer ${liveToken}`);
      const queryOk = sameSecret(queryToken, liveToken);
      const cookieOk = sameSecret(cookieToken, liveToken);

      if (!bearerOk && !queryOk && !cookieOk) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: false,
            error: 'Unauthorized',
            hint: 'Send Authorization: Bearer <token> (token at ~/.openclaw/server-token), or visit /login?token=<token>&redirect=/dashboard in a browser to set the cookie via redirect (so the token does not appear in the bookmark URL).',
          }),
        );
        return;
      }

      // First-touch via query token → persist as cookie so subsequent same-origin
      // requests (including EventSource) authenticate without exposing the token
      // in URLs / referrers / access logs.
      if (queryOk && !cookieOk) {
        res.setHeader('Set-Cookie', `clawo_auth=${liveToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`);
      }
    }

    // Rate limiting
    const clientIp = req.socket.remoteAddress || 'unknown';
    if (!this._checkRateLimit(clientIp)) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Rate limit exceeded' }));
      return;
    }

    // Only reads answer GET/HEAD; everything else answers only POST. route() does
    // not look at the method and gives a non-POST request an empty body, so
    // without this a GET ran state-changing routes: GET /session/start started a
    // session, and an <img> on a same-site page could answer a workflow gate.
    const readMethod = req.method === 'GET' || req.method === 'HEAD';
    if (req.method !== 'POST' && !(readMethod && isReadRoute(path))) {
      req.resume();
      const message = 'This route accepts only POST';
      res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' });
      res.end(
        JSON.stringify(
          path.startsWith('/v1/')
            ? { error: { message, type: 'invalid_request_error' } }
            : { ok: false, error: message },
        ),
      );
      return;
    }

    // Read body for POST — require JSON content type (CSRF mitigation)
    if (req.method === 'POST') {
      const contentType = req.headers['content-type'] || '';
      // The media type itself, not a substring: `text/plain;application/json` is a
      // CORS-safelisted type a cross-site page can send without a preflight.
      if (contentType.split(';')[0].trim().toLowerCase() !== 'application/json') {
        // Drain before answering. Ending a response while the peer is still
        // writing lets the connection be torn down under it, which surfaces on
        // the client as `write ECONNRESET` — and in a test run as a non-zero exit
        // code while every test still reports passing, so it reads as a mystery
        // flake. Reported against a real run; not covered by a test here, because
        // neither a 4 MB body nor a staged write reproduces the reset on macOS,
        // and a test that passes with this line deleted would be worse than none.
        req.resume();
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Content-Type must be application/json' }));
        return;
      }
      // An ultraapp upload carries the file itself, base64 inside JSON, and an A2A
      // message may carry an image the same way, so those routes are sized to
      // their limits; every other body stays small.
      const bodyLimit =
        path === A2A_RPC_PATH
          ? A2A_MAX_BODY_BYTES
          : /^\/ultraapp\/[^/]+\/files$/.test(path)
            ? MAX_UPLOAD_BODY_BYTES
            : MAX_BODY_SIZE;
      let body = '';
      let aborted = false;
      // A read can end inside a multi-byte character; the stream's decoder holds the rest back.
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        if (aborted) return;
        body += chunk;
        if (body.length > bodyLimit) {
          aborted = true;
          body = '';
          if (isA2aRpcPath(path)) {
            // An A2A client reads a JSON-RPC error; the rest of the body is read and dropped so it can.
            writeRpcError(res, null, A2A_ERROR.InvalidRequest, `the request is over ${bodyLimit} bytes`);
            return;
          }
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
          req.destroy();
        }
      });
      req.on('end', () => {
        if (aborted) return;
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(body || '{}');
        } catch {
          if (isA2aRpcPath(path)) {
            writeRpcError(res, null, A2A_ERROR.ParseError, 'Invalid JSON');
            return;
          }
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
          return;
        }
        this.route(path, parsed, url.searchParams, res, req.headers, peerOnDoor ? peer : undefined).catch((err) =>
          failRequest(res, err),
        );
      });
    } else {
      this.route(path, {}, url.searchParams, res, req.headers).catch((err) => failRequest(res, err));
    }
  }

  private async route(
    path: string,
    body: Record<string, unknown>,
    query: URLSearchParams,
    res: http.ServerResponse,
    headers: http.IncomingHttpHeaders = {},
    /** The peer a door request authenticated as (peers.ts): its door is the one taken. */
    peer?: PeerAuth,
  ): Promise<void> {
    try {
      const json = (status: number, data: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      // A field of a read route: a GET has no body, so its query string carries the
      // fields; on a POST the body's value wins over the query string's.
      const pick = (key: string): string | undefined =>
        (body[key] as string | undefined) ?? query.get(key) ?? undefined;

      // Every body, before any route sees it. See rejectCustomEngineOverHttp.
      const customEngineRejection = rejectCustomEngineOverHttp(body);
      if (customEngineRejection) {
        if (isA2aRpcPath(path)) writeRpcError(res, body, A2A_ERROR.InvalidParams, customEngineRejection);
        else json(400, { ok: false, error: customEngineRejection });
        return;
      }

      // ─── Session Routes ──────────────────────────────────────────

      if (path === '/session/start') {
        if (body.cwd) body.cwd = sanitizeCwd(body.cwd as string);
        const info = await this.manager.startSession(body as Parameters<SessionManager['startSession']>[0]);
        json(200, { ok: true, ...info });
        return;
      }

      if (path === '/session/send') {
        const sendOptions = {
          effort: body.effort as EffortLevel | undefined,
          plan: body.plan as boolean | undefined,
          images: body.images as string[] | undefined,
          model: body.model as string | undefined,
          timeout: body.timeout as number | undefined,
          ...(body.mode !== undefined ? { mode: body.mode as ModeSpec } : {}),
          ...(body.command !== undefined ? { command: body.command as string } : {}),
          ...(body.awaitBackground !== undefined ? { awaitBackground: body.awaitBackground as boolean } : {}),
        };
        // Streamed: Server-Sent Events as the turn runs, ending with the `result` the
        // plain form answers with (or `error`). A client that disconnects does not stop
        // the turn: it runs to its end and lands in the session as any turn does.
        if (wantsEventStream(body, headers.accept)) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          });
          res.flushHeaders();
          const send = sseSender(res);
          await streamSend(send, (callbacks) =>
            this.manager.sendMessage(body.name as string, body.message as string, { ...sendOptions, ...callbacks }),
          );
          if (!res.writableEnded && !res.destroyed) res.end();
          return;
        }
        const result = await this.manager.sendMessage(body.name as string, body.message as string, sendOptions);
        json(200, { ok: !result.error, ...result });
        return;
      }

      if (path === '/session/stop') {
        await this.manager.stopSession(body.name as string);
        json(200, { ok: true });
        return;
      }

      if (path === '/session/list') {
        json(200, { ok: true, sessions: this.manager.listSessions() });
        return;
      }

      if (path === '/session/status') {
        const status = await this.manager.getStatusDetailed(pick('name') as string);
        json(200, { ok: true, ...status });
        return;
      }

      // A coordinator's swarm (src/swarm-runtime.ts): its status, and its board's posts after `since`.
      if (path === '/swarm/status') {
        const name = pick('name') as string;
        const swarm = this.manager.swarmStatus(name);
        if (!swarm) json(404, { ok: false, error: `'${name}' leads no swarm` });
        else json(200, { ok: true, swarm });
        return;
      }

      if (path === '/swarm/board') {
        json(200, { ok: true, posts: this.manager.swarmBoard(pick('name') as string, pick('since')) });
        return;
      }

      if (path === '/session/grep') {
        const pattern = pick('pattern') as string;
        validateRegex(pattern);
        const limit = pick('limit');
        const matches = await this.manager.grepSession(
          pick('name') as string,
          pattern,
          limit === undefined ? undefined : Number(limit),
        );
        json(200, { ok: true, count: matches.length, matches });
        return;
      }

      if (path === '/session/interrupt') {
        const r = await this.manager.interruptSession(body.name as string);
        json(200, { ok: true, ...r });
        return;
      }

      if (path === '/session/compact') {
        const outcome = await this.manager.compactSession(body.name as string, body.summary as string | undefined);
        json(200, { ...outcome });
        return;
      }

      if (path === '/session/cost') {
        const cost = this.manager.getCost(pick('name') as string);
        json(200, { ok: true, ...cost });
        return;
      }

      // Durable run ledger. Unlike /session/cost this outlives the process and
      // covers sessions this server never owned.
      if (path === '/runs') {
        const limitRaw = pick('limit');
        const limited = pick('limited');
        if (limited !== undefined && !(RUN_LIMITS as readonly string[]).includes(limited)) {
          json(400, { ok: false, error: `\`limited\` is one of ${RUN_LIMITS.join(', ')}` });
          return;
        }
        const { rows, summary } = this.manager.getRunLedger({
          since: pick('since'),
          session: pick('session'),
          engine: pick('engine'),
          parent: pick('parent'),
          verified: pick('verified') === undefined ? undefined : pick('verified') === 'true',
          ...(limited !== undefined ? { limited: limited as RunLimit } : {}),
          limit: limitRaw ? Number(limitRaw) : undefined,
        });
        json(200, { ok: true, rows, summary });
        return;
      }

      // One row per workflow run: its verdict, cost and spend by engine/model.
      // `by` groups them (model / engine / workflow), for comparing success and
      // cost across runs.
      if (path === '/runs/outcomes') {
        const by = pick('by');
        if (by !== undefined && !['model', 'engine', 'workflow'].includes(by)) {
          json(400, { ok: false, error: '`by` is one of model, engine, workflow' });
          return;
        }
        const limitRaw = pick('limit');
        const rows = readRunOutcomes({
          since: pick('since'),
          workflow: pick('workflow'),
          limit: limitRaw ? Number(limitRaw) : undefined,
        });
        json(200, { ok: true, rows, ...(by ? { groups: groupRunOutcomes(rows, by as RunOutcomeGrouping) } : {}) });
        return;
      }

      if (path === '/session/model') {
        // now: switch at once, the conversation kept (a restart that resumes it); otherwise the model is only
        // recorded and applies when the session next starts
        if (body.now === true) {
          const info = await this.manager.switchModel(body.name as string, body.model as string);
          json(200, { ok: true, ...info });
          return;
        }
        this.manager.setModel(body.name as string, body.model as string);
        json(200, { ok: true });
        return;
      }

      if (path === '/session/effort') {
        const r = await this.manager.switchEffort(body.name as string, body.level as EffortLevel);
        json(200, { ok: true, ...r });
        return;
      }

      // ─── Agent Teams ─────────────────────────────────────────────

      if (path === '/session/team-list') {
        const response = await this.manager.teamList(pick('name') as string);
        json(200, { ok: true, response });
        return;
      }

      if (path === '/session/team-send') {
        const result = await this.manager.teamSend(
          body.name as string,
          body.teammate as string,
          body.message as string,
        );
        json(200, { ok: true, ...result });
        return;
      }

      // ─── File Management ─────────────────────────────────────────

      if (path === '/agents') {
        const cwd = query.get('cwd') || undefined;
        json(200, { ok: true, agents: this.manager.listAgents(cwd) });
        return;
      }

      if (path === '/agents/create') {
        const p = this.manager.createAgent(
          body.name as string,
          body.cwd as string | undefined,
          body.description as string | undefined,
          body.prompt as string | undefined,
        );
        json(200, { ok: true, path: p });
        return;
      }

      if (path === '/skills') {
        const cwd = query.get('cwd') || undefined;
        json(200, { ok: true, skills: this.manager.listSkills(cwd) });
        return;
      }

      if (path === '/skills/create') {
        const p = this.manager.createSkill(
          body.name as string,
          body.cwd as string | undefined,
          body as Record<string, string>,
        );
        json(200, { ok: true, path: p });
        return;
      }

      if (path === '/rules') {
        const cwd = query.get('cwd') || undefined;
        json(200, { ok: true, rules: this.manager.listRules(cwd) });
        return;
      }

      if (path === '/rules/create') {
        const p = this.manager.createRule(
          body.name as string,
          body.cwd as string | undefined,
          body as Record<string, string>,
        );
        json(200, { ok: true, path: p });
        return;
      }

      // ─── A2A (Agent2Agent) ───────────────────────────────────────

      if (path === A2A_RPC_PATH) {
        this.a2a ??= new A2aServer(this.manager, {
          auth: () => !!this.authToken,
          fallbackHost: `${this.host}:${this.port}`,
        });
        await this.a2a.handle(body, headers, query, res);
        return;
      }

      // A forum's door: its members as the skills of one A2A agent (src/messaging/a2a-door.ts).
      const doorRpc = FORUM_DOOR_ROUTE.exec(path);
      if (doorRpc && !doorRpc[2]) {
        const door = this.forumDoor(doorRpc[1], peer);
        if (!door) {
          json(404, { ok: false, error: `No A2A door for forum ${doorRpc[1]}` });
          return;
        }
        await door.handle(body, headers, query, res);
        return;
      }

      // ─── OpenAI-Compatible Routes ─────────────────────────────

      if (path === '/v1/chat/completions') {
        await handleChatCompletion(this.manager, body, headers, res);
        return;
      }

      if (path === '/v1/models') {
        json(200, getModelList());
        return;
      }

      if (path === '/v1/sessions') {
        // Inspection endpoint for openai-compat sessions only — not interactive
        // CLI sessions. Production observability: lets ops verify the persistent
        // CLI is being reused (cached_tokens grows turn-over-turn) instead of
        // killed every request. Bearer-token gated like the rest of /v1/*.
        const rows = this.manager
          .listSessions()
          .filter((s) => s.name.startsWith(OPENAI_COMPAT_SESSION_PREFIX))
          .map((s) => {
            let stats: ReturnType<SessionManager['getStatus']>['stats'] | null = null;
            try {
              stats = this.manager.getStatus(s.name).stats;
            } catch {
              /* session may have just been reaped */
            }
            return {
              key: s.name.slice(OPENAI_COMPAT_SESSION_PREFIX.length),
              session_name: s.name,
              model: s.model,
              cwd: s.cwd,
              created: s.created,
              turns: stats?.turns,
              turns_succeeded: stats?.turnsSucceeded,
              tokens_in: stats?.tokensIn,
              tokens_out: stats?.tokensOut,
              cached_tokens: stats?.cachedTokens,
              context_percent: stats?.contextPercent,
              cost_usd: stats?.costUsd,
            };
          });
        json(200, { object: 'list', data: rows });
        return;
      }

      // ─── Login redirect ─────────────────────────────────────────
      //
      // First-visit pattern for hosted access (e.g., behind a reverse proxy):
      // visit /login?token=<T>&redirect=<path>, which the auth gate above has
      // already validated. Server sets the auth cookie and 302s to redirect,
      // so the bookmark URL never contains the token (no referrer / CF log /
      // browser-history leak). The redirect target is restricted to same-
      // origin (must start with '/') to prevent open-redirect abuse.

      if (path === '/login') {
        // Auth gate above already passed (queryOk set the cookie via Set-Cookie),
        // so reaching here means the token is valid.
        res.writeHead(302, { Location: loginRedirectTarget(query.get('redirect')) });
        res.end();
        return;
      }

      // ─── Dashboard (single static HTML) ─────────────────────────
      //
      // Serves src/dashboard/index.html (or dist/src/dashboard/index.html in
      // a built install). Walks up like resolveConfigPath does so it works
      // both during dev (tsx) and from the published package.

      if (
        path === '/dashboard' ||
        path === '/dashboard/' ||
        path === '/dashboard/index.html' ||
        path === '/dash' ||
        path === '/dash/'
      ) {
        const fsMod = await import('node:fs');
        const pathMod = await import('node:path');
        const urlMod = await import('node:url');
        const here = pathMod.dirname(urlMod.fileURLToPath(import.meta.url));
        let dir = here;
        let file = null;
        for (let i = 0; i < 8; i++) {
          const candidate = pathMod.join(dir, 'src', 'dashboard', 'index.html');
          if (fsMod.existsSync(candidate)) {
            file = candidate;
            break;
          }
          const parent = pathMod.dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
        if (!file) {
          json(404, { ok: false, error: 'dashboard asset not found' });
          return;
        }
        const html = fsMod.readFileSync(file, 'utf-8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(html);
        return;
      }

      // ─── Council — list / state / events ────────────────────────
      //
      // Mirrors the autoloop endpoints below. The dashboard page consumes
      // these to render the council tab.

      if (path === '/council/list') {
        json(200, { ok: true, councils: this.manager.councilList() });
        return;
      }

      // ─── Council — launch new (dashboard "+ New" button) ────────
      //
      // Minimal contract: { task, projectDir, maxRounds? }. Dashboard form
      // uses a 3-agent Claude Opus preset (planner / implementer / critic);
      // power users who want custom personas can call the `council_start`
      // plugin tool through OpenClaw instead.
      if (path === '/council/new') {
        const task = (body as { task?: string }).task;
        const projectDir = (body as { projectDir?: string }).projectDir;
        if (typeof task !== 'string' || !task.trim()) {
          json(400, { ok: false, error: 'task (string) required' });
          return;
        }
        if (typeof projectDir !== 'string' || !projectDir.trim()) {
          json(400, { ok: false, error: 'projectDir (string) required' });
          return;
        }
        const safeProjectDir = sanitizeCwd(projectDir);
        if (!safeProjectDir) {
          json(400, { ok: false, error: 'projectDir failed sanitization' });
          return;
        }
        const session = await this.manager.councilStart(task, {
          projectDir: safeProjectDir,
          agents: [
            {
              name: 'agent-A',
              emoji: '🔵',
              persona:
                'You are agent A, a careful planner. Lay out the approach and architecture before changing code.',
              engine: 'claude',
              model: 'opus',
            },
            {
              name: 'agent-B',
              emoji: '🟠',
              persona: 'You are agent B, a pragmatic implementer. Make the change small, focused, and review-ready.',
              engine: 'claude',
              model: 'opus',
            },
            {
              name: 'agent-C',
              emoji: '🟢',
              persona:
                'You are agent C, a critical reviewer. Block consensus until the quality bar is met — be specific about what is missing.',
              engine: 'claude',
              model: 'opus',
            },
          ],
          maxRounds: (body as { maxRounds?: number }).maxRounds ?? DEFAULT_MAX_ROUNDS,
          defaultPermissionMode: 'bypassPermissions',
        });
        json(200, { ok: true, id: session.id, status: session.status });
        return;
      }

      const councilStateMatch = path.match(/^\/council\/([^/]+)\/state$/);
      if (councilStateMatch) {
        const session = this.manager.councilStatus(councilStateMatch[1]);
        if (!session) {
          json(404, { ok: false, error: 'council not found' });
        } else {
          json(200, { ok: true, session });
        }
        return;
      }

      // ─── Any plugin tool — GET /tool lists them, POST /tool/<name> runs one ─
      //
      // The body is the tool's parameters, checked like every other body above
      // (an inline custom engine is refused). The reply carries the tool's own
      // result; a tool that reports a failure answers `ok: false` inside it.

      if (path === '/tool') {
        json(200, {
          ok: true,
          tools: [...this.tools].map(([name, t]) => ({ name, description: t.description })),
        });
        return;
      }
      const toolMatch = path.match(/^\/tool\/([A-Za-z0-9_]+)$/);
      if (toolMatch) {
        const tool = this.tools.get(toolMatch[1]);
        if (!tool) {
          json(404, { ok: false, error: `no tool '${toolMatch[1]}' (GET /tool lists them)` });
          return;
        }
        const out = await tool.execute(`http-${crypto.randomUUID()}`, body);
        json(200, { ok: true, result: out.details ?? out.content });
        return;
      }

      // ─── Workflow kernel — list / new / state / control / evidence / SSE ─
      //
      // Reads (list, state, evidence, events) answer GET as well as POST, with POST
      // bodies winning over query params; the actions (new, cancel, resume, steer,
      // approve) answer only POST. The whole block sits behind the shared auth +
      // rate limit.

      if (path === '/workflow/list') {
        json(200, {
          ok: true,
          runs: this.manager.workflowList({
            workflow: (body.workflow as string) ?? query.get('workflow') ?? undefined,
            state: ((body.state as string) ?? query.get('state') ?? undefined) as never,
            limit: Number((body.limit as string) ?? query.get('limit') ?? 25) || 25,
          }),
        });
        return;
      }

      if (path === '/workflow/new') {
        const spec = body.spec as never;
        if (!spec) {
          json(400, { ok: false, error: 'workflow/new requires `spec`' });
          return;
        }
        const record = await this.manager.workflowStart(spec, {
          cwd: body.cwd as string | undefined,
          runId: body.runId as string | undefined,
          contract: body.contract,
        });
        json(200, { ok: true, runId: record.runId, state: record.state });
        return;
      }

      // ─── Workflow run forum — read, and post as the user (dashboard Forum pane) ─
      //
      // `/forum` reads (GET or POST): the newest posts with who each speaks for,
      // or one post in full with `post` / `postId`. It is the orchestrator's view
      // and records no read. `/forum/post` answers only POST: it posts as the user
      // through `workflow_forum post`, so the post is vouched for and reaches the
      // run's members by the same rules as any other.
      const forumMatch = path.match(/^\/workflow\/([^/]+)\/forum(\/post)?$/);
      if (forumMatch) {
        const [, runId, posting] = forumMatch;
        let record: RunRecord;
        try {
          record = this.manager.workflowStatus(runId);
        } catch (err) {
          json(404, { ok: false, error: (err as Error).message });
          return;
        }
        const forum = forumOfRun(record);
        if (!forum) {
          json(404, { ok: false, error: `Workflow run '${runId}' has no forum` });
          return;
        }
        if (posting) {
          const title = typeof body.title === 'string' ? body.title.trim() : '';
          if (!title) {
            json(400, { ok: false, error: 'A post needs a `title`' });
            return;
          }
          if (body.body !== undefined && typeof body.body !== 'string') {
            json(400, { ok: false, error: '`body` must be a string' });
            return;
          }
          const re = (Array.isArray(body.re) ? body.re : body.re === undefined ? [] : [body.re]).filter(isForumPostId);
          // Not a literal at the call: `re` rides along for a workflow_forum that takes it.
          const args = {
            runId,
            action: 'post' as const,
            as: 'user',
            title,
            ...(typeof body.body === 'string' && body.body.trim() ? { body: body.body } : {}),
            ...(re.length ? { re } : {}),
          };
          let result: unknown;
          try {
            result = await this.manager.workflowForum(args);
          } catch (err) {
            const message = (err as Error).message;
            json(/\bnot found\b/.test(message) ? 404 : 400, { ok: false, error: message });
            return;
          }
          const out = (result ?? {}) as { post?: unknown; notes?: unknown };
          const post = asForumPost(out.post) ?? asForumPost(result);
          const notes = Array.isArray(out.notes) ? out.notes.filter((n): n is string => typeof n === 'string') : [];
          json(200, {
            ok: true,
            ...(post ? { post: summarizePost(forum.id, post) } : {}),
            ...(notes.length ? { notes } : {}),
          });
          return;
        }
        const postId = (typeof body.postId === 'string' ? body.postId : undefined) ?? query.get('post') ?? undefined;
        if (postId !== undefined) {
          const post = readForumPosts(forum.id).find((p) => p.id === postId);
          if (!post) {
            json(404, { ok: false, error: `No post ${postId} on the forum of run '${runId}'` });
            return;
          }
          json(200, { ok: true, post: postDetail(forum.id, post) });
          return;
        }
        const limit = Number((body.limit as string | number | undefined) ?? query.get('limit') ?? undefined);
        json(200, { ok: true, forum: forumListing(forum, Number.isFinite(limit) ? limit : undefined) });
        return;
      }

      const wfMatch = path.match(/^\/workflow\/([^/]+)\/(state|cancel|resume|steer|approve|evidence|events)$/);
      if (wfMatch) {
        const [, runId, verb] = wfMatch;
        if (verb === 'events') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          const send = sseSender(res);
          // Read the named run itself: a listing is capped and newest first, so
          // an older run would open with no snapshot.
          let record: RunRecord | undefined;
          let snapshot: RunSummary | undefined;
          try {
            record = this.manager.workflowStatus(runId);
            snapshot = summarize(record);
          } catch {
            // Unknown or unreadable run — the stream opens without a snapshot.
          }
          if (snapshot) send('snapshot', snapshot);
          const unsubscribe = this.manager.onWorkflowEvent((e) => {
            if (e.runId === runId) send('workflow-event', e.event);
          });
          // The run forum's posts as they are written, each a `forum_post` whose
          // SSE id is the post id. A reconnecting client resumes after the last
          // post it got (`Last-Event-ID`); `forumSince` starts after a post on the
          // first connection; without either, only posts written from now on.
          const forum = record ? forumOfRun(record) : undefined;
          const lastEventId = headers['last-event-id'];
          const since =
            (typeof lastEventId === 'string' && isForumPostId(lastEventId) ? lastEventId : undefined) ??
            query.get('forumSince') ??
            undefined;
          const stopForum = forum
            ? tailForum(forum.id, (post) => send('forum_post', post, isForumPostId(post.id) ? post.id : undefined), {
                since,
              })
            : () => {};
          res.on('close', () => {
            unsubscribe();
            stopForum();
            try {
              res.end();
            } catch {
              /* ignore */
            }
          });
          return;
        }

        try {
          switch (verb) {
            case 'state': {
              const run = this.manager.workflowStatus(runId);
              json(200, { ok: true, run, detached: runIsDetached(run) });
              return;
            }
            case 'cancel':
              json(200, { ok: true, ...this.manager.workflowCancel(runId) });
              return;
            case 'resume': {
              const record = await this.manager.workflowResume(runId, {
                ...(body.contract !== undefined ? { contract: body.contract } : {}),
                ...(body.nodeContracts && typeof body.nodeContracts === 'object'
                  ? { nodeContracts: body.nodeContracts as Record<string, unknown> }
                  : {}),
              });
              const last = record.resumes?.at(-1);
              json(200, {
                ok: true,
                runId: record.runId,
                state: record.state,
                ...(last?.contractDrift ? { contractDrift: last.contractDrift } : {}),
              });
              return;
            }
            case 'steer':
              json(200, { ok: true, ...this.manager.workflowSteer(runId, String(body.text ?? '')) });
              return;
            case 'approve':
              // Only an explicit boolean answers a gate: an empty body is not an approval.
              if (typeof body.approved !== 'boolean') {
                json(400, { ok: false, error: 'approve requires `approved`: true or false' });
                return;
              }
              // `comment`: posted with the answer on the run's forum, and handed to the next agent.
              json(200, {
                ok: true,
                ...(await (typeof body.comment === 'string'
                  ? this.manager.workflowApprove(runId, body.approved, body.comment)
                  : this.manager.workflowApprove(runId, body.approved))),
              });
              return;
            case 'evidence': {
              const bundle = this.manager.workflowEvidence(
                runId,
                (body.evidenceId as string) ?? query.get('evidenceId') ?? undefined,
              );
              if (!bundle) {
                json(404, { ok: false, error: 'no evidence recorded for this run' });
                return;
              }
              json(200, { ok: true, evidence: bundle });
              return;
            }
          }
        } catch (err) {
          json(404, { ok: false, error: (err as Error).message });
          return;
        }
      }

      const councilEventsMatch = path.match(/^\/council\/([^/]+)\/events$/);
      if (councilEventsMatch) {
        const id = councilEventsMatch[1];
        const council = this.manager.getCouncil(id);
        if (!council) {
          json(404, { ok: false, error: 'council not found' });
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const send = sseSender(res);
        // Replay current session so the dashboard renders immediately.
        const snap = council.getSession();
        if (snap) send('snapshot', snap);

        const onEvent = (e: unknown): void => send('council-event', e);
        const cleanup = (): void => {
          council.off('council-event', onEvent);
          try {
            res.end();
          } catch {
            /* ignore */
          }
        };
        council.on('council-event', onEvent);
        res.on('close', cleanup);
        return;
      }

      // ─── Autoloop — list / state / push log / SSE events ─────
      //
      // Front-end contract used by the dashboard's 3-pane Orchestrator view.

      if (path === '/autoloop/list') {
        json(200, { ok: true, runs: this.manager.autoloopList() });
        return;
      }

      // ─── Autoloop — launch new (dashboard "+ New" button) ───────
      //
      // Contract: workspace/run_id plus optional per-role engine/model/custom-engine config.
      // When run_id is omitted or malformed, the server generates
      // `auto-{timestamp}-{4-byte-hex}`. Power users wanting a meaningful id
      // (e.g. "ml-refactor-v2") can pass run_id explicitly.
      if (path === '/autoloop/new') {
        const input = body as {
          workspace?: string;
          run_id?: string;
          planner_engine?: EngineType;
          planner_model?: string;
          planner_effort?: EffortLevel;
          coder_engine?: EngineType;
          coder_model?: string;
          coder_effort?: EffortLevel;
          reviewer_engine?: EngineType;
          reviewer_model?: string;
          reviewer_effort?: EffortLevel;
          send_timeout_ms?: unknown;
          activity_lease_ms?: unknown;
          autoloop_hard_timeout_ms?: unknown;
          contract?: unknown;
          forum?: unknown;
        };
        const workspace = input.workspace;
        if (typeof workspace !== 'string' || !workspace.trim()) {
          json(400, { ok: false, error: 'workspace (string) required' });
          return;
        }
        const safeWorkspace = sanitizeCwd(workspace);
        if (!safeWorkspace) {
          json(400, { ok: false, error: 'workspace failed sanitization' });
          return;
        }
        const explicitId = input.run_id;
        const runId =
          typeof explicitId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(explicitId)
            ? explicitId
            : `auto-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
        try {
          const timeoutConfig = {
            sendTimeoutMs: input.send_timeout_ms as number | undefined,
            activityLeaseMs: input.activity_lease_ms as number | undefined,
            autoloopHardTimeoutMs: input.autoloop_hard_timeout_ms as number | undefined,
          };
          validateAutoloopTimeoutConfig(timeoutConfig);
          const result = await this.manager.autoloopStart({
            runId,
            workspace: safeWorkspace,
            plannerEngine: input.planner_engine,
            plannerModel: input.planner_model,
            plannerEffort: input.planner_effort,
            coderEngine: input.coder_engine,
            coderModel: input.coder_model,
            coderEffort: input.coder_effort,
            reviewerEngine: input.reviewer_engine,
            reviewerModel: input.reviewer_model,
            reviewerEffort: input.reviewer_effort,
            ...(input.contract !== undefined ? { contract: input.contract } : {}),
            ...(input.forum !== undefined
              ? { forum: input.forum as NonNullable<Parameters<SessionManager['autoloopStart']>[0]['forum']> }
              : {}),
            ...timeoutConfig,
          });
          json(200, {
            ok: true,
            run_id: result.runId,
            planner_session: result.plannerSession,
          });
        } catch (err) {
          json(autoloopErrorStatus(err), { ok: false, error: (err as Error).message });
        }
        return;
      }

      const v2StateMatch = path.match(/^\/autoloop\/([^/]+)\/state$/);
      if (v2StateMatch) {
        const id = v2StateMatch[1];
        const state = this.manager.autoloopStatus(id);
        const live = Boolean(this.manager.getAutoloop(id));
        if (!state) {
          json(404, { ok: false, error: 'run not found' });
        } else {
          json(200, { ok: true, state, live });
        }
        return;
      }

      const v2PushLogMatch = path.match(/^\/autoloop\/([^/]+)\/push_log$/);
      if (v2PushLogMatch) {
        const id = v2PushLogMatch[1];
        // Use autoloopStatus so terminated/disk-only runs are served from
        // the registry-reconstructed ledger_dir, not just live runs.
        const status = this.manager.autoloopStatus(id);
        if (!status) {
          json(404, { ok: false, error: 'run not found' });
          return;
        }
        const fsMod = await import('node:fs');
        const pathMod = await import('node:path');
        const file = pathMod.join(status.ledger_dir, 'push_log.jsonl');
        const lines: unknown[] = [];
        if (fsMod.existsSync(file)) {
          for (const line of fsMod.readFileSync(file, 'utf-8').split('\n')) {
            if (!line.trim()) continue;
            try {
              lines.push(JSON.parse(line));
            } catch {
              /* skip malformed line */
            }
          }
        }
        json(200, { ok: true, entries: lines });
        return;
      }

      // GET /autoloop/<id>/chat_history → entries from <ledger>/chat.jsonl.
      // Dashboard fetches this when opening a run so historic conversation
      // is restored after page refresh / process restart. Returns [] when
      // the file is missing (new runs).
      const v2HistMatch = path.match(/^\/autoloop\/([^/]+)\/chat_history$/);
      if (v2HistMatch) {
        const id = v2HistMatch[1];
        const status = this.manager.autoloopStatus(id);
        if (!status) {
          json(404, { ok: false, error: 'run not found' });
          return;
        }
        const fsMod = await import('node:fs');
        const pathMod = await import('node:path');
        const file = pathMod.join(status.ledger_dir, 'chat.jsonl');
        const lines: unknown[] = [];
        // One notice may be appended more than once; its timestamp is its identity.
        const noticeTimestamps = new Set<string>();
        if (fsMod.existsSync(file)) {
          for (const line of fsMod.readFileSync(file, 'utf-8').split('\n')) {
            if (!line.trim()) continue;
            let entry: unknown;
            try {
              entry = JSON.parse(line);
            } catch {
              /* skip malformed line */
              continue;
            }
            if (isUnconfirmedChatNotice(entry)) {
              if (noticeTimestamps.has(entry.ts)) continue;
              noticeTimestamps.add(entry.ts);
            }
            lines.push(entry);
          }
        }
        json(200, { ok: true, entries: lines });
        return;
      }

      const v2EventsMatch = path.match(/^\/autoloop\/([^/]+)\/events$/);
      if (v2EventsMatch) {
        const id = v2EventsMatch[1];
        const ctx = this.manager.getAutoloop(id);
        if (!ctx) {
          // Run not in this process's memory. If the registry knows about
          // it, serve a single-shot SSE: snapshot of the reconstructed
          // terminated state, then 'terminated' event, then close. Stops
          // the dashboard from hanging on "Waiting…" for historical runs.
          const histState = this.manager.autoloopStatus(id);
          if (!histState) {
            json(404, { ok: false, error: 'run not found' });
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          res.write('retry: 864000000\n');
          res.write(`event: snapshot\ndata: ${JSON.stringify({ state: histState })}\n\n`);
          res.write(
            `event: terminated\ndata: ${JSON.stringify({ reason: histState.status_reason ?? 'historical' })}\n\n`,
          );
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const send = sseSender(res);
        send('snapshot', { state: ctx.runner.state });

        if (ctx.runner.state.status === 'terminated' || ctx.runner.state.status === 'crashed') {
          res.write('retry: 864000000\n');
          send('terminated', { reason: ctx.runner.state.status_reason ?? ctx.runner.state.status });
          res.end();
          return;
        }

        const onMessage = (env: unknown): void => send('message', env);
        const onState = (s: unknown): void => send('state', s);
        const onPush = (e: unknown): void => send('push', e);
        const onIterDone = (e: unknown): void => send('iter_done', e);
        const onTerm = (r: unknown): void => {
          try {
            res.write('retry: 864000000\n');
          } catch {
            /* ignore */
          }
          send('terminated', { reason: r });
          cleanup();
        };
        const onPlannerReply = (text: unknown): void => send('planner_reply', { text });
        const onPlannerError = (err: unknown): void =>
          send('planner_error', { message: err instanceof Error ? err.message : String(err) });
        const onCoderReply = (text: unknown): void => send('coder_reply', { text });
        const onReviewerReply = (text: unknown): void => send('reviewer_reply', { text });
        const onCompact = (e: unknown): void => send('compact', e);
        // Posts on the run's forum from now on, the agents' own included.
        const forumId = ctx.dispatcher.config.forum?.id;
        let stopForum: (() => void) | undefined;
        if (forumId) {
          try {
            stopForum = followForumPosts(forumId, (p) => send('forum_post', p));
          } catch {
            // No forum to follow: the stream carries the loop's own events only.
          }
        }
        const cleanup = (): void => {
          // sseSender stops writing on its own `close` listener; this just
          // detaches the emitters so a long-lived run stops feeding a dead
          // response.
          stopForum?.();
          stopForum = undefined;
          ctx.runner.off('message', onMessage);
          ctx.runner.off('state', onState);
          ctx.runner.off('push', onPush);
          ctx.runner.off('iter_done', onIterDone);
          ctx.runner.off('terminated', onTerm);
          ctx.dispatcher.off('planner_reply', onPlannerReply);
          ctx.dispatcher.off('planner_error', onPlannerError);
          ctx.dispatcher.off('coder_reply', onCoderReply);
          ctx.dispatcher.off('reviewer_reply', onReviewerReply);
          ctx.dispatcher.off('compact', onCompact);
          try {
            res.end();
          } catch {
            /* ignore */
          }
        };
        ctx.runner.on('message', onMessage);
        ctx.runner.on('state', onState);
        ctx.runner.on('push', onPush);
        ctx.runner.on('iter_done', onIterDone);
        ctx.runner.on('terminated', onTerm);
        ctx.dispatcher.on('planner_reply', onPlannerReply);
        ctx.dispatcher.on('planner_error', onPlannerError);
        ctx.dispatcher.on('coder_reply', onCoderReply);
        ctx.dispatcher.on('reviewer_reply', onReviewerReply);
        ctx.dispatcher.on('compact', onCompact);
        res.on('close', cleanup);
        return;
      }

      // ─── Autoloop — chat into the Planner ─────────────────────
      //
      // POST /autoloop/<run_id>/chat  { text }  →  202 { ok, queued: true }
      //
      // Fire-and-forget. The Planner's reply streams back as a planner_reply
      // event on /autoloop/<id>/events (SSE). We DO NOT await it on this
      // request because first-contact replies routinely exceed the
      // Cloudflare Tunnel origin idle limit (~100s, returns 524). The MCP
      // `autoloop_chat` tool path keeps the await-and-return-reply
      // semantics — it runs in-process, not through Cloudflare.
      const v2ChatMatch = path.match(/^\/autoloop\/([^/]+)\/chat$/);
      if (v2ChatMatch) {
        const id = v2ChatMatch[1];
        const text = (body as { text?: string }).text;
        if (typeof text !== 'string' || !text.trim()) {
          json(400, { ok: false, error: 'text (non-empty string) required' });
          return;
        }
        // Validate run exists synchronously so 404 surfaces cleanly. After
        // this point we hand the message off to the runner and return.
        const live = this.manager.getAutoloop(id);
        if (!live) {
          // Only a run the store still holds can be resumed; anything else —
          // a mistyped id included — is simply not found. MCP and CLI callers
          // use this endpoint too, so the hint names the API, not a button.
          let persisted = false;
          try {
            persisted = Boolean(this.manager.autoloopStatus(id));
          } catch {
            // A malformed id is refused by the store; that is "not found" too.
          }
          json(404, {
            ok: false,
            error: persisted
              ? `Autoloop run '${id}' is not running in this process; resume it with POST /autoloop/${id}/resume`
              : `Autoloop run '${id}' not found`,
          });
          return;
        }
        // 202 means the chat is in the run checkpoint, not that the Planner
        // has it: acceptance is synchronous, delivery is not.
        let env: ReturnType<SessionManager['acceptAutoloopChat']>;
        try {
          env = this.manager.acceptAutoloopChat(id, text);
        } catch (err) {
          json(autoloopErrorStatus(err), { ok: false, error: (err as Error).message });
          return;
        }
        json(202, { ok: true, queued: true });
        void live.runner.send(env).catch((err: unknown) => {
          // Late failures (planner errors, runner shutdown mid-dispatch) flow
          // to SSE as planner_error events; this catch only exists to keep
          // unhandled rejection from crashing the server.
          console.warn(`[autoloop/${id}] chat dispatch failed: ${boundedErrorReason(err)}`);
        });
        return;
      }

      // ─── Autoloop — delete a run ──────────────────────────────
      //
      // POST /autoloop/<run_id>/delete
      //
      // Stops the loop if still alive in this process, then removes the run
      // record. Ledger files under <workspace>/tasks/<run_id>/ are kept on disk
      // for postmortem — deleting the run does not delete its artifacts.
      const v2DeleteMatch = path.match(/^\/autoloop\/([^/]+)\/delete$/);
      if (v2DeleteMatch) {
        const id = v2DeleteMatch[1];
        try {
          const removed = await this.manager.autoloopDelete(id);
          if (!removed) {
            json(404, { ok: false, error: 'run not found' });
          } else {
            json(200, { ok: true });
          }
        } catch (err) {
          json(500, { ok: false, error: (err as Error).message });
        }
        return;
      }

      // ─── Autoloop — resume a terminated run ───────────────────
      //
      // POST /autoloop/<run_id>/resume
      //
      // Re-attaches a run that exists in the registry but isn't in this
      // process's in-memory map (terminated, or live in a different process).
      // SessionManager.autoloopResume re-creates dispatcher + runner; if the
      // Planner's persistedSessions entry survived shutdown (it does for
      // runs that ended via terminate, NOT for autoloopDelete), Claude will
      // resume the original conversation. Otherwise a fresh Planner is
      // spawned and the dashboard replays chat.jsonl visually.
      // ─── Autoloop — what a resume needs before it can run ─────
      //
      // GET /autoloop/<run_id>/resume-requirements
      //
      // Names the roles whose engine was `custom`, so a caller (the dashboard's
      // Resume button, in practice) knows to supply a secret reference for each
      // instead of sending an empty body and failing. Role names only — the
      // engine kind is already in the run's spec, and no credential is involved.
      const v2ResumeReqMatch = path.match(/^\/autoloop\/([^/]+)\/resume-requirements$/);
      if (v2ResumeReqMatch) {
        try {
          json(200, { ok: true, ...this.manager.autoloopResumeRequirements(v2ResumeReqMatch[1]) });
        } catch (err) {
          json(autoloopErrorStatus(err), { ok: false, error: (err as Error).message });
        }
        return;
      }

      const v2ResumeMatch = path.match(/^\/autoloop\/([^/]+)\/resume$/);
      if (v2ResumeMatch) {
        const id = v2ResumeMatch[1];
        try {
          for (const unsupported of ['allow_decrease', 'activity_lease_ms', 'autoloop_hard_timeout_ms']) {
            if (Object.prototype.hasOwnProperty.call(body, unsupported)) {
              throw new Error(`${unsupported} is not supported by Autoloop resume`);
            }
          }
          const sendTimeoutMs = body.send_timeout_ms as number | undefined;
          validateAutoloopTimeoutConfig({ sendTimeoutMs });
          const pendingDispatchId = body.pending_dispatch_id as string | undefined;
          if (
            pendingDispatchId !== undefined &&
            (typeof pendingDispatchId !== 'string' || pendingDispatchId.length === 0)
          ) {
            throw new Error('pendingDispatchId must be a non-empty string');
          }
          if (pendingDispatchId !== undefined && sendTimeoutMs === undefined) {
            throw new Error('pendingDispatchId requires a sendTimeoutMs increase');
          }
          // Custom-engine configs still never cross the wire. What crosses is a
          // *name* the server resolves from its own environment
          // (CLAWO_CUSTOM_ENGINE_<REF>), so a run whose roles used a custom
          // engine can be resumed remotely after a crash — which it could not be
          // before, because the material it needed had nowhere to come from.
          const refs = resolveSecretRefs({
            plannerCustomEngine: body.plannerCustomEngineRef as string | undefined,
            coderCustomEngine: body.coderCustomEngineRef as string | undefined,
            reviewerCustomEngine: body.reviewerCustomEngineRef as string | undefined,
          });
          const resumeOptions = refs as NonNullable<Parameters<SessionManager['autoloopResume']>[1]>;
          if (sendTimeoutMs !== undefined) resumeOptions.sendTimeoutMs = sendTimeoutMs;
          if (pendingDispatchId !== undefined) resumeOptions.pendingDispatchId = pendingDispatchId;
          const state = await this.manager.autoloopResume(id, resumeOptions);
          json(200, { ok: true, state });
        } catch (err) {
          json(autoloopErrorStatus(err), { ok: false, error: (err as Error).message });
        }
        return;
      }

      // ─── ultraapp ─────────────────────────────────────────────
      // Forge-tab routes. The events endpoint is SSE; the rest return JSON.

      const uaSseMatch = path.match(/^\/ultraapp\/([^/]+)\/events$/);
      if (uaSseMatch) {
        const runId = uaSseMatch[1];
        const ua = this.manager.getUltraappManager?.();
        if (!ua) {
          json(404, { ok: false, error: 'ultraapp manager unavailable' });
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const sendUa = sseSender(res);
        let unsub: (() => void) | null = null;
        try {
          unsub = ua.subscribe(runId, (ev: unknown) => sendUa('ultraapp', ev));
        } catch (e) {
          sendUa('error', { message: (e as Error).message });
          res.end();
          return;
        }
        res.on('close', () => unsub?.());
        return;
      }

      const uaMatch = path.match(/^\/ultraapp(?:\/([^/]+))?(?:\/([^/]+))?(?:\/([^/]+))?$/);
      if (uaMatch) {
        const ua = this.manager.getUltraappManager?.();
        if (!ua) {
          json(404, { ok: false, error: 'ultraapp manager unavailable' });
          return;
        }
        const seg1 = uaMatch[1];
        const seg2 = uaMatch[2];
        const seg3 = uaMatch[3];

        if (seg1 === 'list' && !seg2) {
          const runs = await ua.store.listRuns();
          json(200, { ok: true, runs });
          return;
        }
        if (seg1 === 'new' && !seg2) {
          const runId = await ua.createRun();
          json(200, { ok: true, runId });
          return;
        }
        if (seg1 && !seg2) {
          try {
            const [spec, chat, state] = await Promise.all([
              ua.store.readSpec(seg1),
              ua.store.readChat(seg1),
              ua.store.readState(seg1),
            ]);
            json(200, { ok: true, spec, chat, state });
          } catch (e) {
            json(404, { ok: false, error: (e as Error).message });
          }
          return;
        }
        if (seg1 && seg2 === 'answer') {
          const answer = body as { value: string; freeform?: string };
          if (answerText(answer) === undefined) {
            json(400, { ok: false, error: 'answer requires value or freeform' });
            return;
          }
          await ua.submitAnswer(seg1, answer);
          json(200, { ok: true });
          return;
        }
        if (seg1 && seg2 === 'spec-edit') {
          await ua.applySpecEdit(seg1, (body as { patch: unknown[] }).patch as never);
          json(200, { ok: true });
          return;
        }
        if (seg1 && seg2 === 'build' && seg3 === 'cancel') {
          await ua.cancelBuild(seg1);
          json(200, { ok: true });
          return;
        }
        if (seg1 && seg2 === 'build' && !seg3) {
          await ua.startBuild(seg1);
          json(200, { ok: true });
          return;
        }
        if (seg1 && seg2 === 'artifacts' && !seg3) {
          const arts = await ua.store.readArtifacts(seg1);
          json(200, { ok: true, artifacts: arts });
          return;
        }
        if (seg1 && seg2 === 'start' && !seg3) {
          const r = await ua.startContainer(seg1);
          json(r.ok ? 200 : 500, r);
          return;
        }
        if (seg1 && seg2 === 'stop' && !seg3) {
          const r = await ua.stopContainer(seg1);
          json(r.ok ? 200 : 500, r);
          return;
        }
        if (seg1 && seg2 === 'delete' && !seg3) {
          const r = await ua.deleteRun(seg1);
          json(r.ok ? 200 : 500, r);
          return;
        }
        if (seg1 && seg2 === 'feedback' && !seg3) {
          const t = (body as { text?: string }).text;
          if (typeof t !== 'string' || !t.trim()) {
            json(400, { ok: false, error: 'text required' });
            return;
          }
          await ua.submitDoneModeMessage(seg1, t);
          json(200, { ok: true });
          return;
        }
        if (seg1 && seg2 === 'promote-version' && !seg3) {
          const v = (body as { version?: string }).version;
          if (typeof v !== 'string' || !/^v\d+$/.test(v)) {
            json(400, { ok: false, error: 'version (vN) required' });
            return;
          }
          const r = await ua.promoteVersion(seg1, v);
          json(r.ok ? 200 : 500, r);
          return;
        }
        if (seg1 && seg2 === 'files') {
          const b = body as Record<string, unknown>;
          if (typeof b.absolutePath === 'string') {
            const r = await ua.addFile(seg1, { kind: 'path', absolutePath: b.absolutePath });
            json(200, { ok: true, ...r });
            return;
          }
          if (typeof b.filename === 'string' && typeof b.dataB64 === 'string') {
            const data = Buffer.from(b.dataB64, 'base64');
            const r = await ua.addFile(seg1, { kind: 'upload', filename: b.filename, data });
            json(200, { ok: true, ...r });
            return;
          }
          json(400, { ok: false, error: 'must provide absolutePath OR filename+dataB64' });
          return;
        }
      }

      // Use OpenAI error format for /v1/* paths
      if (path.startsWith('/v1/')) {
        json(404, { error: { message: 'Not found', type: 'invalid_request_error', code: null } });
      } else {
        json(404, { ok: false, error: 'Not found' });
      }
    } catch (err) {
      const message = (err as Error).message;
      // A route that already answered, or opened a stream, cannot get a 500 too.
      if (res.headersSent) {
        res.destroy();
      } else if (path.startsWith('/v1/')) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message, type: 'server_error', code: null } }));
      } else {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: message }));
      }
    }
  }
}
