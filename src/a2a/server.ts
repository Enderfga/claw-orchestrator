/**
 * clawo as an A2A agent: the JSON-RPC binding of A2A 1.0 over the session layer.
 *
 * The embedded server serves the Agent Card at `/.well-known/agent-card.json`
 * (no token needed: it is how a client learns which token to send) and the
 * JSON-RPC endpoint at `/a2a`, behind the server's bearer token like every other
 * route. The mapping:
 *
 *   context (`contextId`)  → one clawo session, `a2a-<contextId>`, started on the
 *                            context's first message: on the configured default
 *                            engine, or on the engine its `skill` names.
 *   message                → one turn of that session.
 *   task                   → that turn's lifecycle: SUBMITTED while an earlier
 *                            task of the context runs, WORKING, then COMPLETED,
 *                            FAILED or CANCELED. A coding session never asks its
 *                            client for input, so on `/a2a` no task enters
 *                            INPUT_REQUIRED.
 *   CancelTask             → the turn interrupted (`interruptSession`).
 *   artifact `reply`       → the reply text, streamed as it arrives, plus the
 *                            images the engine generated.
 *
 * A message carrying the `taskId` of a running task goes into that turn
 * (`deliverMidTurn`) on an engine that takes input mid-turn. Usage, engine and
 * model are in each task's metadata under the session extension's URI.
 *
 * What the agent offers is its catalog (`A2aCatalog`): by default clawo's
 * engines, one skill each. A forum's A2A door (src/messaging/a2a-door.ts) is the
 * same agent over another catalog — the forum's members as skills — and another
 * manager, whose turns can put a status on their task (`A2A_STATUS_EVENT`),
 * INPUT_REQUIRED when a member asks the client something. A message naming that
 * task answers it, and the task goes back to WORKING.
 *
 * Push notifications are not offered (the card says `pushNotifications: false`,
 * and their methods answer PushNotificationNotSupportedError): streaming and
 * `GetTask` deliver every update. Only protocol version 1.0 is served; a request
 * without an `A2A-Version` header is a 0.3 request by the spec, and is refused
 * with VersionNotSupportedError.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import type * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { defaultEngine } from '../clawo-config.js';
import { SESSION_START_PROPERTIES } from '../session-params.js';
import type { EngineType } from '../types.js';
import { sanitizeCwd } from '../validation.js';
import {
  A2A_ERROR,
  A2A_EXTENSIONS_HEADER,
  A2A_JSONRPC_BINDING,
  A2A_PROTOCOL_VERSION,
  A2A_RPC_PATH,
  A2A_VERSION_HEADER,
  A2aError,
  CLAWO_SESSION_EXTENSION,
  INTERRUPTED_STATES,
  TASK_STATES,
  isTerminal,
  majorMinor,
  normalizeState,
  nowIso,
  type AgentCard,
  type AgentSkill,
  type Artifact,
  type Message,
  type Part,
  type StreamResponse,
  type Task,
  type TaskState,
} from './protocol.js';

// ─── The manager surface ────────────────────────────────────────────────────

/** What this agent needs of the SessionManager; structural, so a test passes a fake. */
export interface A2aManager {
  startSession(config: Record<string, unknown>): Promise<{ name: string; engine?: EngineType; model?: string }>;
  sendMessage(
    name: string,
    message: string,
    options?: {
      effort?: string;
      plan?: boolean;
      model?: string;
      images?: string[];
      timeout?: number;
      onChunk?: (chunk: string) => void;
      onEvent?: (event: { type: string; [key: string]: unknown }) => void;
    },
  ): Promise<{
    output: string;
    error?: string;
    images?: Array<{ path: string }>;
    usage?: { tokensIn: number; tokensOut: number; costUsd: number };
  }>;
  interruptSession(name: string): Promise<{ interrupted: boolean }>;
  /**
   * A client cancelling a task says which questions the session asked it did not take (a forum door
   * records them as not handed over and tells their writer; clawo's extension, `refused`).
   */
  refuseQuestions?(name: string, ids: string[], code?: string): Promise<void>;
  deliverMidTurn(name: string, text: string): Promise<boolean>;
  stopSession(name: string, opts?: { keepPersisted?: boolean }): Promise<void>;
  hasSession(name: string): boolean;
  listPersistedSessions(): Array<{ name: string; cwd: string; engine?: EngineType; model?: string }>;
  getVersion(): string;
}

/** The `onEvent` type a manager raises to put a status on the turn's task. */
export const A2A_STATUS_EVENT = 'a2a_status';

/**
 * A status for the task of the turn in flight: `text` the agent's message to
 * the client, `inputRequired` when it waits on the client's answer (a message
 * naming the task). Never terminal: the turn's end decides how the task ends.
 */
export interface A2aStatusEvent {
  type: typeof A2A_STATUS_EVENT;
  text: string;
  inputRequired?: boolean;
  /** Metadata of the status message. */
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

// ─── Constants ──────────────────────────────────────────────────────────────

const SESSION_PREFIX = 'a2a-';
/** A turn's ceiling; the client decides earlier when to give up, by cancelling. */
const A2A_TURN_TIMEOUT_MS = 1_800_000;
/** Tasks kept for GetTask / ListTasks; the oldest finished ones go first. */
const MAX_TASKS = 500;
/** Contexts kept in memory; an idle one past the cap is forgotten, and its next message resumes its session by name. */
const MAX_CONTEXTS = 5000;
/** How long CancelTask waits for the turn to stop before answering with the task as it is. */
const CANCEL_WAIT_MS = 15_000;
/** How often an open stream, or a blocking SendMessage, writes something to keep the connection alive. */
const KEEPALIVE_MS = 20_000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
/** The largest request body `/a2a` reads: an image of the largest size, in base64, and the rest of its message. */
export const A2A_MAX_BODY_BYTES = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 1024 * 1024;
/** A generated image larger than this is named by its path rather than sent inline. */
const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;
const REPLY_ARTIFACT = 'reply';

/** A context id taken from a client: it names a session and a directory. */
const CONTEXT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const IMAGE_MEDIA: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};
const IMAGE_EXT_MEDIA: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const TEXT_MEDIA = new Set(['text/plain', 'text/markdown', 'application/json']);

/** The engines the card offers as skills, with the binary each one runs. */
const SKILL_ENGINES: Array<{ engine: EngineType; label: string; bin: string; binEnv: string }> = [
  { engine: 'claude', label: 'Claude Code', bin: 'claude', binEnv: 'CLAUDE_BIN' },
  { engine: 'codex', label: 'Codex', bin: 'codex', binEnv: 'CODEX_BIN' },
  { engine: 'codex-app', label: 'Codex app-server', bin: 'codex', binEnv: 'CODEX_BIN' },
  { engine: 'agy', label: 'Antigravity', bin: 'agy', binEnv: 'AGY_BIN' },
  { engine: 'grok', label: 'Grok Build', bin: 'grok', binEnv: 'GROK_BIN' },
  { engine: 'cursor', label: 'Cursor', bin: 'cursor-agent', binEnv: 'CURSOR_BIN' },
  { engine: 'opencode', label: 'OpenCode', bin: 'opencode', binEnv: 'OPENCODE_BIN' },
];
const DEFAULT_SKILL = 'coding';

/** Session-extension keys that apply to each message's turn rather than to the session. */
const TURN_KEYS = new Set(['effort', 'model', 'plan', 'timeout']);
/** `session_start` fields the extension may not set: the session's name and engine are the context's. */
const NOT_EXTENSION_FIELDS = new Set(['name', 'engine']);

// ─── The Agent Card ─────────────────────────────────────────────────────────

let installedCache: { at: number; engines: EngineType[] } | undefined;

/** Whether `bin` runs here: an absolute path that is executable, or a name on PATH. */
function runnable(bin: string): boolean {
  const ok = (p: string) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (path.isAbsolute(bin)) return ok(bin);
  return (process.env.PATH ?? '').split(path.delimiter).some((dir) => dir && ok(path.join(dir, bin)));
}

/** The skill engines whose binary is installed, checked at most once a minute. */
export function installedSkillEngines(now = Date.now()): EngineType[] {
  if (installedCache && now - installedCache.at < 60_000) return installedCache.engines;
  const engines = SKILL_ENGINES.filter((e) => runnable(process.env[e.binEnv] || e.bin)).map((e) => e.engine);
  installedCache = { at: now, engines };
  return engines;
}

/** Test seam. */
export function _resetInstalledEngines(): void {
  installedCache = undefined;
}

/** Which card is being built: the server checks a bearer token (`auth`), and the card is the authenticated extended one. */
export interface CardView {
  auth: boolean;
  extended: boolean;
}

/** What a context's first message's skill names (`A2aCatalog.resolveSkill`). */
export interface ResolvedSkill {
  /** The skill as the context records it. */
  skill: string;
  /** What the skill runs on (an engine, a forum member): a later message's skill must resolve to the same. */
  target: string;
  /** The `startSession` fields that select it. */
  start: Record<string, unknown>;
  /** Why a new context cannot start on the skill; undefined when it can. */
  error?: string;
}

/**
 * What one A2A agent of this server offers: its card's name and skills, and what
 * a context's skill starts. `/a2a` offers clawo's engines (`ENGINE_CATALOG`); a
 * forum's door offers the forum's members (src/messaging/a2a-door.ts).
 */
export interface A2aCatalog {
  name: string;
  description: string;
  /** The path of the JSON-RPC endpoint on this server. */
  rpcPath: string;
  /** The directory, under the A2A root, its contexts' first messages are kept in. */
  contextsDir: string;
  /**
   * A context is a session of its own: the session extension takes session_start
   * fields and per-message `effort`, `model` and `plan`, and a message may carry
   * images. Otherwise it takes `skill` and `timeout` only, and a message is text.
   */
  sessionFields: boolean;
  skills(view: CardView): AgentSkill[];
  resolveSkill(skillId: string | undefined): ResolvedSkill;
  /** The session extension as the card declares it. */
  extension(view: CardView): { description: string; params?: Record<string, unknown> };
  /**
   * Called with each message's text before it is taken (a new task, or a message to a running
   * one); throws an `A2aError` to refuse it (a peer's rate or size, peers.ts).
   */
  admit?(text: string): void;
}

export interface CardOptions extends CardView {
  /** `http(s)://host[:port]` the client reached this server at. */
  baseUrl: string;
  version: string;
}

const labelOf = (engine: EngineType) => SKILL_ENGINES.find((e) => e.engine === engine)?.label ?? engine;

function engineSkills(view: CardView): AgentSkill[] {
  const coding: AgentSkill = {
    id: DEFAULT_SKILL,
    name: 'Coding session',
    description:
      `A coding session on the server's default engine${view.extended || !view.auth ? ` (${labelOf(defaultEngine())})` : ''}. ` +
      'Each context is one session that keeps its conversation; each message is one turn of it.' +
      (view.auth && !view.extended ? ' The skill for each engine is in the authenticated extended card.' : ''),
    tags: ['coding', 'agent', 'session'],
    examples: ['Fix the failing test in src/parser.ts and explain the cause.'],
  };
  if (view.auth && !view.extended) return [coding];
  return [
    coding,
    ...installedSkillEngines().map((engine) => ({
      id: engine,
      name: labelOf(engine),
      description: `A coding session on ${labelOf(engine)}, chosen with the session extension: message metadata {"${CLAWO_SESSION_EXTENSION}": {"skill": "${engine}"}}.`,
      tags: ['coding', engine],
    })),
  ];
}

/** clawo's engines, a skill each: what `/a2a` offers. */
export const ENGINE_CATALOG: A2aCatalog = {
  name: 'claw-orchestrator',
  description:
    'Coding agents on Claude Code, Codex, Antigravity, Grok Build, Cursor and OpenCode behind one A2A agent. ' +
    "A context is one coding session on the server's machine; a message is a turn; a task is that turn, " +
    'its artifact the reply. The session extension picks the engine (skill) and the session fields.',
  rpcPath: A2A_RPC_PATH,
  contextsDir: 'contexts',
  sessionFields: true,
  skills: engineSkills,
  resolveSkill(skillId) {
    const skill = skillId ?? DEFAULT_SKILL;
    const engines = installedSkillEngines();
    const offered = skill === DEFAULT_SKILL || engines.includes(skill as EngineType);
    return {
      skill,
      target: skillEngine(skill),
      start: skill === DEFAULT_SKILL ? {} : { engine: skill },
      ...(offered
        ? {}
        : { error: `unknown skill "${skill}"; this agent has ${[DEFAULT_SKILL, ...engines].join(', ')}` }),
    };
  },
  extension: (view) => ({
    description:
      "Message metadata under this URI: `skill` (a skill id: the engine of the context's session), any session_start field for the session the context's first message starts (model, cwd, permissionMode, sandboxMode, …), and per message `effort`, `model`, `plan`, `timeout`. Each task's metadata under it carries engine, model, session and usage.",
    ...(view.extended || !view.auth
      ? { params: { defaultSkill: DEFAULT_SKILL, defaultEngine: defaultEngine(), engines: installedSkillEngines() } }
      : {}),
  }),
};

/** The public card, or the extended one, as `opts` asks, of the agent `catalog` makes. */
export function buildAgentCard(opts: CardOptions, catalog: A2aCatalog = ENGINE_CATALOG): AgentCard {
  const view: CardView = { auth: opts.auth, extended: opts.extended };
  const extension = catalog.extension(view);
  const media = catalog.sessionFields ? Object.keys(IMAGE_MEDIA) : [];
  const card: AgentCard = {
    name: catalog.name,
    description: catalog.description,
    supportedInterfaces: [
      {
        url: `${opts.baseUrl}${catalog.rpcPath}`,
        protocolBinding: A2A_JSONRPC_BINDING,
        protocolVersion: A2A_PROTOCOL_VERSION,
      },
    ],
    provider: { organization: 'claw-orchestrator', url: 'https://github.com/Enderfga/claw-orchestrator' },
    version: opts.version,
    documentationUrl: 'https://github.com/Enderfga/claw-orchestrator/blob/main/skills/references/a2a.md',
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extendedAgentCard: opts.auth,
      extensions: [
        {
          uri: CLAWO_SESSION_EXTENSION,
          description: extension.description,
          required: false,
          ...(extension.params ? { params: extension.params } : {}),
        },
      ],
    },
    defaultInputModes: ['text/plain', 'application/json', ...media],
    defaultOutputModes: ['text/plain', ...media],
    skills: catalog.skills(view),
  };
  if (opts.auth) {
    card.securitySchemes = {
      bearer: {
        httpAuthSecurityScheme: {
          scheme: 'Bearer',
          description:
            "The clawo server's token: ~/.openclaw/server-token on the server's host, or the OPENCLAW_SERVER_TOKEN it runs with.",
        },
      },
    };
    card.securityRequirements = [{ schemes: { bearer: { list: [] } } }];
  }
  return card;
}

/** `http(s)://host[:port]` as the client addressed this server. */
export function requestBaseUrl(headers: http.IncomingHttpHeaders, fallbackHost: string): string {
  const fwd = String(headers['x-forwarded-proto'] ?? '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const proto = fwd === 'https' ? 'https' : 'http';
  const host = typeof headers.host === 'string' && headers.host ? headers.host : fallbackHost;
  return `${proto}://${host}`;
}

/**
 * `GET /.well-known/agent-card.json`: the public card, with the caching headers
 * the spec asks for (§8.6) and a 304 for a matching `If-None-Match`. `catalog`:
 * the agent whose card it is (clawo's engines by default); `extended`: the
 * request carried the server's token, and is given the extended card, not cached.
 */
export function serveAgentCard(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: Omit<CardOptions, 'extended' | 'baseUrl'> & { fallbackHost: string; catalog?: A2aCatalog; extended?: boolean },
): void {
  req.resume();
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'GET, HEAD' });
    res.end(JSON.stringify({ ok: false, error: 'The agent card is read with GET' }));
    return;
  }
  const extended = opts.extended === true;
  const card = buildAgentCard(
    {
      baseUrl: requestBaseUrl(req.headers, opts.fallbackHost),
      auth: opts.auth,
      extended,
      version: opts.version,
    },
    opts.catalog,
  );
  const body = JSON.stringify(card);
  const etag = `W/"${crypto.createHash('sha256').update(body).digest('hex').slice(0, 16)}"`;
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': extended ? 'private, no-store' : 'public, max-age=300',
    ETag: etag,
    Vary: extended ? 'Host, X-Forwarded-Proto, Authorization' : 'Host, X-Forwarded-Proto',
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

// ─── Tasks and contexts ─────────────────────────────────────────────────────

type Listener = (event: StreamResponse) => void;

interface TaskRecord {
  task: Task;
  /** The message that started it (`receipt`), to know the same one sent again. */
  received?: string;
  sessionName: string;
  /** The text the turn is sent, grown by messages that arrive while the task waits. */
  input: string;
  images: string[];
  imageDir?: string;
  turn: { effort?: string; model?: string; plan?: boolean; timeout?: number };
  listeners: Set<Listener>;
  cancelRequested: boolean;
  /** Orders tasks whose status changed in the same millisecond: higher is later. */
  changed: number;
  /** Settles when the task reaches a terminal state. */
  done: Promise<void>;
  settle: () => void;
}

interface ContextRecord {
  id: string;
  sessionName: string;
  /** The session the context starts (its first message's skill and fields); undefined for a session it has no record of. */
  start?: Record<string, unknown>;
  /** The skill its first message named (`coding` when none), and the engine that skill is. */
  skill?: string;
  engine?: string;
  /** The extension's session fields the context started with, to compare later messages against; undefined when unknown. */
  fields?: Record<string, unknown>;
  /** The engine and model of its session, once this process started it. */
  info?: { engine?: EngineType; model?: string };
  /** The task running or last run; a new one waits for it. */
  tail: Promise<void>;
  /** Tasks queued or running. */
  active: number;
}

/** Message metadata under the session extension, checked. */
interface SessionExtension {
  skill?: string;
  /** The sending member, as the client's own forum names it (a forum door's catalog only). */
  from?: string;
  fields: Record<string, unknown>;
  turn: TaskRecord['turn'];
}

function invalid(message: string): A2aError {
  return new A2aError(A2A_ERROR.InvalidParams, message);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function a2aRoot(): string {
  return process.env.CLAWO_A2A_DIR || path.join(os.homedir(), '.claw-orchestrator', 'a2a');
}

/** `name` under the A2A root, both made mode 0700 when missing and refused unless they are this user's own directories. */
function ownDir(name: string): string {
  const root = a2aRoot();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = path.join(root, name);
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  for (const d of [root, dir]) {
    if (!ownedBy(fs.lstatSync(d), 'dir'))
      throw new Error(`A2A context directory ${d} is not this user's own directory`);
  }
  return dir;
}

function ownedBy(st: fs.Stats, kind: 'dir' | 'file'): boolean {
  const mine = typeof process.getuid !== 'function' || st.uid === process.getuid();
  return mine && (kind === 'dir' ? st.isDirectory() : st.isFile());
}

/** A directory of this user's own for a context that names no `cwd`. */
function contextDir(sessionName: string): string {
  return ownDir(sessionName);
}

/** What a context's first message set, kept for the session's next start in another process. */
interface SavedContext {
  skill: string;
  engine: string;
  fields: Record<string, unknown>;
  start: Record<string, unknown>;
}

/**
 * Where a context's first message is kept: `<root>/<dir>/<session>.json` (`dir`
 * the catalog's `contextsDir`), owner-only, outside every context's working
 * directory, so no agent edits the settings its session starts with.
 */
function savedContextFile(dir: string, sessionName: string): string {
  return path.join(ownDir(dir), `${sessionName}.json`);
}

function saveContext(dir: string, sessionName: string, saved: SavedContext): void {
  const file = savedContextFile(dir, sessionName);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(saved), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * The saved first message of a context; undefined when there is none. A record
 * that is not this user's own file, or not one this server wrote, is refused:
 * the context's session would otherwise start without its settings.
 */
function loadContext(dir: string, sessionName: string): SavedContext | undefined {
  const file = savedContextFile(dir, sessionName);
  let saved: Partial<SavedContext> | undefined;
  try {
    if (ownedBy(fs.lstatSync(file), 'file')) saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<SavedContext>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
  }
  if (
    !isObject(saved) ||
    typeof saved.skill !== 'string' ||
    typeof saved.engine !== 'string' ||
    !isObject(saved.fields) ||
    !isObject(saved.start)
  ) {
    throw new Error(`A2A context record ${file} is not one this server wrote; remove it to start the context afresh`);
  }
  return saved as SavedContext;
}

/** The engine a skill id names: `coding` is the server's default engine. */
function skillEngine(skill: string): string {
  return skill === DEFAULT_SKILL ? defaultEngine() : skill;
}

/**
 * The session extension's metadata of a request: the message's, else the
 * request's. `sessionFields: false` (a catalog whose contexts are no session of
 * their own) takes `skill` and `timeout` only.
 */
function readExtension(message: Message, requestMetadata: unknown, sessionFields = true): SessionExtension {
  const raw =
    (isObject(message.metadata) ? message.metadata[CLAWO_SESSION_EXTENSION] : undefined) ??
    (isObject(requestMetadata) ? requestMetadata[CLAWO_SESSION_EXTENSION] : undefined);
  if (raw === undefined) return { fields: {}, turn: {} };
  if (!isObject(raw)) throw invalid(`metadata["${CLAWO_SESSION_EXTENSION}"] must be an object`);
  const out: SessionExtension = { fields: {}, turn: {} };
  for (const [key, value] of Object.entries(raw)) {
    if (!sessionFields && key !== 'skill' && key !== 'timeout' && key !== 'from') {
      throw invalid(
        `"${key}" is not a field of this agent's session extension: it takes "skill", "from" and "timeout"`,
      );
    }
    if (key === 'from' && !sessionFields) {
      if (typeof value !== 'string' || !value.trim() || value.length > 128) {
        throw invalid('the session extension\'s "from" must be the sender\'s name, at most 128 characters');
      }
      out.from = value.trim();
    } else if (key === 'skill') {
      if (typeof value !== 'string' || !value) throw invalid('the session extension\'s "skill" must be a skill id');
      out.skill = value;
    } else if (TURN_KEYS.has(key)) {
      if (key === 'plan') {
        if (typeof value !== 'boolean') throw invalid('"plan" must be a boolean');
        out.turn.plan = value;
      } else if (key === 'timeout') {
        if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
          throw invalid('"timeout" must be a positive number of milliseconds');
        out.turn.timeout = value;
      } else {
        if (typeof value !== 'string' || !value.trim()) throw invalid(`"${key}" must be a non-empty string`);
        out.turn[key as 'effort' | 'model'] = value.trim();
      }
    } else if (key in SESSION_START_PROPERTIES && !NOT_EXTENSION_FIELDS.has(key)) {
      out.fields[key] = value;
    } else {
      throw invalid(
        `"${key}" is not a field of the session extension: it takes "skill", "effort", "model", "plan", "timeout" and the session_start fields other than name and engine`,
      );
    }
  }
  return out;
}

/** The turn's text and images from a message's parts. */
function readParts(parts: unknown, imageDir: () => string): { text: string; images: string[] } {
  if (!Array.isArray(parts) || parts.length === 0) throw invalid('message.parts must hold at least one part');
  const text: string[] = [];
  const images: string[] = [];
  for (const [i, raw] of parts.entries()) {
    if (!isObject(raw)) throw invalid(`message.parts[${i}] must be an object`);
    const p = raw as Part;
    const media = typeof p.mediaType === 'string' ? p.mediaType.split(';')[0].trim().toLowerCase() : undefined;
    if (typeof p.text === 'string') {
      text.push(p.text);
    } else if (p.data !== undefined) {
      text.push(JSON.stringify(p.data));
    } else if (typeof p.raw === 'string') {
      const ext = media ? IMAGE_MEDIA[media] : undefined;
      if (ext) {
        const bytes = Buffer.from(p.raw, 'base64');
        if (bytes.length > MAX_IMAGE_BYTES) throw invalid(`message.parts[${i}]: an image is at most 20 MB`);
        const file = path.join(imageDir(), `${images.length + 1}${ext}`);
        fs.writeFileSync(file, bytes, { mode: 0o600 });
        images.push(file);
      } else if (media && TEXT_MEDIA.has(media)) {
        text.push(Buffer.from(p.raw, 'base64').toString('utf8'));
      } else {
        throw new A2aError(
          A2A_ERROR.ContentTypeNotSupported,
          `message.parts[${i}]: raw content of type ${media ?? '(none)'} is not taken; this agent takes text, JSON and PNG, JPEG, GIF or WebP images`,
        );
      }
    } else if (typeof p.url === 'string') {
      // Not fetched by the server: named, for the agent to open with its own tools.
      const name = typeof p.filename === 'string' && p.filename ? ` ${p.filename}` : '';
      text.push(`[file${name}: ${p.url}${media ? ` (${media})` : ''}]`);
    } else {
      throw invalid(`message.parts[${i}] carries none of text, raw, url, data`);
    }
  }
  return { text: text.join('\n'), images };
}

/** A copy of `task` with at most `historyLength` history messages (all when undefined). */
function view(task: Task, historyLength?: number, includeArtifacts = true): Task {
  const out: Task = { ...task, status: { ...task.status } };
  if (historyLength !== undefined) {
    if (historyLength <= 0) delete out.history;
    else out.history = (task.history ?? []).slice(-historyLength);
  }
  if (!includeArtifacts) delete out.artifacts;
  return out;
}

function optionalInt(params: Record<string, unknown>, key: string, min: number, max?: number): number | undefined {
  const v = params[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || (max !== undefined && v > max)) {
    throw invalid(`${key} must be an integer${max !== undefined ? ` from ${min} to ${max}` : ` of at least ${min}`}`);
  }
  return v;
}

/** The questions a client cancelling a task did not take, under clawo's extension: their ids and a reason code. */
function refusedParam(params: Record<string, unknown>): { ids: string[]; code?: string } | undefined {
  const ext = isObject(params.metadata) ? params.metadata[CLAWO_SESSION_EXTENSION] : undefined;
  if (!isObject(ext) || !isObject(ext.refused)) return undefined;
  const r = ext.refused;
  const ids = Array.isArray(r.ids)
    ? r.ids.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 64).slice(0, 100)
    : [];
  if (!ids.length) return undefined;
  const code = typeof r.code === 'string' && /^[a-z]{1,16}$/.test(r.code) ? r.code : undefined;
  return { ids, ...(code ? { code } : {}) };
}

function taskIdParam(params: Record<string, unknown>): string {
  if (typeof params.id !== 'string' || !params.id) throw invalid('params.id must name a task');
  return params.id;
}

// ─── The agent ──────────────────────────────────────────────────────────────

export interface A2aServerOptions {
  /** The server checks a bearer token (and so offers the extended card). */
  auth: () => boolean;
  /** `host:port` the server listens on, for a request without a Host header. */
  fallbackHost: string;
  /** What the agent offers; clawo's engines (`ENGINE_CATALOG`) by default. */
  catalog?: A2aCatalog;
}

export class A2aServer {
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly contexts = new Map<string, ContextRecord>();
  private changes = 0;
  readonly catalog: A2aCatalog;

  constructor(
    private readonly manager: A2aManager,
    private readonly options: A2aServerOptions,
  ) {
    this.catalog = options.catalog ?? ENGINE_CATALOG;
  }

  /** The JSON-RPC endpoint: one request, answered as JSON or as an event stream. */
  async handle(
    body: unknown,
    headers: http.IncomingHttpHeaders,
    query: URLSearchParams,
    res: http.ServerResponse,
  ): Promise<void> {
    const id = isObject(body) && (typeof body.id === 'string' || typeof body.id === 'number') ? body.id : null;
    const reply = (payload: { result: unknown } | { error: unknown }, extHeader = false) => {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        ...(extHeader ? { [A2A_EXTENSIONS_HEADER]: CLAWO_SESSION_EXTENSION } : {}),
      });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, ...payload }));
    };
    const fail = (err: unknown) => {
      const e =
        err instanceof A2aError
          ? err
          : new A2aError(A2A_ERROR.Internal, err instanceof Error ? err.message : String(err));
      if (res.headersSent) {
        // A blocking SendMessage already sent its headers; the error goes in the body.
        res.end(JSON.stringify({ jsonrpc: '2.0', id, error: e.toJson() }));
        return;
      }
      reply({ error: e.toJson() });
    };

    try {
      if (!isObject(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string' || id === null) {
        throw new A2aError(
          A2A_ERROR.InvalidRequest,
          'a JSON-RPC 2.0 request object with a method and an id is required (batches are not taken)',
        );
      }
      const version = headerValue(headers, A2A_VERSION_HEADER) ?? query.get(A2A_VERSION_HEADER) ?? '';
      // An absent version is 0.3 by the spec (§3.6.2); this agent serves 1.0 only.
      if (majorMinor(version || '0.3') !== A2A_PROTOCOL_VERSION) {
        throw new A2aError(
          A2A_ERROR.VersionNotSupported,
          `A2A protocol version ${version || '0.3 (no A2A-Version header)'} is not supported; this agent serves ${A2A_PROTOCOL_VERSION} (send ${A2A_VERSION_HEADER}: ${A2A_PROTOCOL_VERSION})`,
        );
      }
      const params = body.params === undefined ? {} : body.params;
      if (!isObject(params)) throw invalid('params must be an object');

      switch (body.method) {
        case 'SendMessage': {
          const configuration = isObject(params.configuration) ? params.configuration : {};
          const historyLength = optionalInt(configuration, 'historyLength', 0);
          const { record, extensionUsed, begin } = await this.accept(params);
          if (configuration.returnImmediately !== true && !isTerminal(record.task.status.state)) {
            // Blocking: the answer comes when the task ends. Headers now and a space
            // (JSON whitespace) every so often, so a client's idle timeout does not
            // drop a long turn.
            let keepalive: NodeJS.Timeout | undefined;
            try {
              res.writeHead(200, {
                'Content-Type': 'application/json',
                ...(extensionUsed ? { [A2A_EXTENSIONS_HEADER]: CLAWO_SESSION_EXTENSION } : {}),
              });
              keepalive = setInterval(() => {
                if (!res.writableEnded) res.write(' ');
              }, KEEPALIVE_MS);
              // A client that has gone away gets no more keepalives; its task runs on.
              onClientGone(res, () => clearInterval(keepalive));
            } finally {
              begin();
            }
            try {
              await this.endedOrWaiting(record);
            } finally {
              clearInterval(keepalive);
            }
            res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { task: view(record.task, historyLength) } }));
            return;
          }
          try {
            reply({ result: { task: view(record.task, historyLength) } }, extensionUsed);
          } finally {
            begin();
          }
          return;
        }
        case 'SendStreamingMessage': {
          const { record, extensionUsed, begin } = await this.accept(params);
          try {
            this.stream(record, id, res, extensionUsed);
          } finally {
            begin();
          }
          return;
        }
        case 'GetTask': {
          const record = this.record(taskIdParam(params));
          reply({ result: view(record.task, optionalInt(params, 'historyLength', 0)) });
          return;
        }
        case 'ListTasks':
          reply({ result: this.list(params) });
          return;
        case 'CancelTask':
          reply({ result: await this.cancel(taskIdParam(params), refusedParam(params)) });
          return;
        case 'SubscribeToTask': {
          const record = this.record(taskIdParam(params));
          if (isTerminal(record.task.status.state)) {
            throw new A2aError(
              A2A_ERROR.UnsupportedOperation,
              `task ${record.task.id} is ${record.task.status.state}: there is nothing to subscribe to`,
            );
          }
          this.stream(record, id, res, false);
          return;
        }
        case 'GetExtendedAgentCard':
          if (!this.options.auth()) {
            throw new A2aError(
              A2A_ERROR.UnsupportedOperation,
              'this server runs without a token, so its public card is the whole card',
            );
          }
          reply({ result: this.card(headers, true) });
          return;
        case 'CreateTaskPushNotificationConfig':
        case 'GetTaskPushNotificationConfig':
        case 'ListTaskPushNotificationConfigs':
        case 'DeleteTaskPushNotificationConfig':
          throw new A2aError(
            A2A_ERROR.PushNotificationNotSupported,
            'push notifications are not offered: use SendStreamingMessage, SubscribeToTask or GetTask',
          );
        default:
          throw new A2aError(A2A_ERROR.MethodNotFound, `Method not found: ${body.method}`);
      }
    } catch (err) {
      fail(err);
    }
  }

  /** The card for this request: public or extended. */
  card(headers: http.IncomingHttpHeaders, extended: boolean): AgentCard {
    return buildAgentCard(
      {
        baseUrl: requestBaseUrl(headers, this.options.fallbackHost),
        auth: this.options.auth(),
        extended,
        version: this.manager.getVersion(),
      },
      this.catalog,
    );
  }

  /** The record of task `id`, or TaskNotFoundError. */
  private record(id: string): TaskRecord {
    const record = this.tasks.get(id);
    if (!record) throw new A2aError(A2A_ERROR.TaskNotFound, `Task not found: ${id}`);
    return record;
  }

  /**
   * Settles when the task ends, or waits on its client (INPUT_REQUIRED,
   * AUTH_REQUIRED): where a blocking SendMessage answers.
   */
  private endedOrWaiting(record: TaskRecord): Promise<void> {
    if (INTERRUPTED_STATES.has(record.task.status.state)) return Promise.resolve();
    return new Promise((resolve) => {
      const listener: Listener = (event) => {
        if ('statusUpdate' in event && INTERRUPTED_STATES.has(event.statusUpdate.status.state)) {
          record.listeners.delete(listener);
          resolve();
        }
      };
      record.listeners.add(listener);
      void record.done.then(() => {
        record.listeners.delete(listener);
        resolve();
      });
    });
  }

  // ── SendMessage / SendStreamingMessage ────────────────────────────────

  /**
   * Take a message: into the task it names, or as a new task of its context.
   * Validation errors throw before anything starts. A message sent again, by a
   * client that lost the response to it, is answered with the task it started.
   *
   * `begin` queues the new task's turn: the caller calls it once its response is
   * ready to carry the task's events, so none is emitted before it listens.
   */
  private async accept(
    params: Record<string, unknown>,
  ): Promise<{ record: TaskRecord; extensionUsed: boolean; begin: () => void }> {
    const message = params.message;
    if (!isObject(message)) throw invalid('params.message is required');
    const msg = message as unknown as Message;
    if (typeof msg.messageId !== 'string' || !msg.messageId) throw invalid('message.messageId is required');
    const role = msg.role as string;
    if (role !== 'ROLE_USER' && role !== 'user') throw invalid('message.role must be ROLE_USER');
    const ext = readExtension(msg, params.metadata, this.catalog.sessionFields);
    const extensionUsed =
      ext.skill !== undefined || Object.keys(ext.fields).length > 0 || Object.keys(ext.turn).length > 0;

    if (msg.taskId !== undefined) {
      return { record: await this.continueTask(msg, ext), extensionUsed, begin: () => undefined };
    }

    let contextId = msg.contextId;
    if (contextId !== undefined && (typeof contextId !== 'string' || !CONTEXT_ID_RE.test(contextId))) {
      throw invalid(
        'message.contextId must be 1-128 letters, digits, ".", "_" or "-", starting with a letter or digit',
      );
    }
    const received = this.receipt(msg, ext);
    for (const known of this.tasks.values()) {
      if (!received || known.received !== received) continue;
      // One that failed or was cancelled may be asked for again.
      const { state } = known.task.status;
      if (!isTerminal(state) || state === 'TASK_STATE_COMPLETED')
        return { record: known, extensionUsed, begin: () => undefined };
    }
    contextId ??= crypto.randomUUID();

    // The parts first: a message refused for its content leaves no context behind.
    let imageDir: string | undefined;
    let context: ContextRecord;
    let parts: { text: string; images: string[] };
    try {
      parts = readParts(msg.parts, () => {
        if (!this.catalog.sessionFields) {
          throw new A2aError(A2A_ERROR.ContentTypeNotSupported, 'this agent takes text and JSON; images are not taken');
        }
        imageDir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-a2a-'));
        return imageDir;
      });
      if (!parts.text.trim() && parts.images.length === 0) throw invalid('the message has no content');
      this.catalog.admit?.(parts.text);
      context = this.contextFor(contextId, ext);
    } catch (err) {
      if (imageDir) fs.rmSync(imageDir, { recursive: true, force: true });
      throw err;
    }

    const taskId = crypto.randomUUID();

    const stored: Message = { ...compactForHistory(msg), role: 'ROLE_USER', contextId, taskId };
    let settle!: () => void;
    const done = new Promise<void>((resolve) => (settle = resolve));
    const record: TaskRecord = {
      task: {
        id: taskId,
        contextId,
        status: { state: 'TASK_STATE_SUBMITTED', timestamp: nowIso() },
        artifacts: [],
        history: [stored],
        metadata: {},
      },
      received,
      sessionName: context.sessionName,
      input: parts.text,
      images: parts.images,
      imageDir,
      turn: ext.turn,
      listeners: new Set(),
      cancelRequested: false,
      changed: ++this.changes,
      done,
      settle,
    };
    this.tasks.set(taskId, record);
    this.prune();
    // One task of a context at a time, in the order they arrived.
    context.active++;
    const previous = context.tail;
    let begin!: () => void;
    const begun = new Promise<void>((resolve) => (begin = resolve));
    context.tail = Promise.all([previous, begun])
      .then(() => this.run(record, context))
      .catch(() => undefined)
      .finally(() => context.active--);
    return { record, extensionUsed, begin };
  }

  /**
   * What makes two messages the same one sent twice: the id alone does not, since not every client makes it unique,
   * and one that names no context asks for a new conversation each time. A forum's door leaves the context out: a
   * peer sends again in another context of the pair when the first is busy.
   */
  private receipt(msg: Message, ext: SessionExtension): string | undefined {
    if (msg.contextId === undefined) return undefined;
    const context = this.catalog.sessionFields ? [msg.contextId] : [];
    const what = JSON.stringify([msg.messageId, ext, msg.parts, ...context]);
    return crypto.createHash('sha256').update(what).digest('hex');
  }

  /** The context `id`, made on its first message. */
  private contextFor(id: string, ext: SessionExtension): ContextRecord {
    const known = this.contexts.get(id);
    if (known) {
      this.checkLater(known, ext);
      return known;
    }
    const sessionName = `${SESSION_PREFIX}${id}`;
    // A context this process has not seen that has been started before: a
    // restart, or a context forgotten past the cap. Its session starts again
    // with what its first message set, and the session layer resumes its
    // conversation by name when it is on disk or still live.
    const saved = loadContext(this.catalog.contextsDir, sessionName);
    const persisted =
      this.manager.listPersistedSessions().find((p) => p.name === sessionName) ??
      (this.manager.hasSession(sessionName) ? { name: sessionName } : undefined);
    let context: ContextRecord;
    if (saved || persisted) {
      context = {
        id,
        sessionName,
        ...(saved ?? { engine: (persisted as { engine?: string } | undefined)?.engine }),
        tail: Promise.resolve(),
        active: 0,
      };
      this.checkLater(context, ext);
    } else {
      const resolved = this.catalog.resolveSkill(ext.skill);
      if (resolved.error) throw invalid(resolved.error);
      const fields = { ...ext.fields };
      if (typeof fields.cwd === 'string') {
        if (!path.isAbsolute(fields.cwd)) throw invalid('"cwd" must be an absolute path on the server');
        fields.cwd = sanitizeCwd(fields.cwd);
      } else if (fields.cwd !== undefined) {
        throw invalid('"cwd" must be an absolute path on the server');
      }
      const start: Record<string, unknown> = {
        ...fields,
        name: sessionName,
        ...resolved.start,
        ...(ext.from ? { from: ext.from } : {}),
        ...(ext.turn.model && fields.model === undefined ? { model: ext.turn.model } : {}),
        ...(ext.turn.effort && fields.effort === undefined ? { effort: ext.turn.effort } : {}),
      };
      // A session works in a directory; a context that is no session of its own has none.
      if (this.catalog.sessionFields) start.cwd ??= contextDir(sessionName);
      const first: SavedContext = { skill: resolved.skill, engine: resolved.target, fields: ext.fields, start };
      saveContext(this.catalog.contextsDir, sessionName, first);
      context = { id, sessionName, ...first, tail: Promise.resolve(), active: 0 };
    }
    this.contexts.set(id, context);
    if (this.contexts.size > MAX_CONTEXTS) {
      for (const [key, c] of this.contexts) {
        if (this.contexts.size <= MAX_CONTEXTS) break;
        if (c.active === 0 && c !== context) this.contexts.delete(key);
      }
    }
    return context;
  }

  /** A later message of `context`: a skill or session field it gives must be the one the context started with. */
  private checkLater(context: ContextRecord, ext: SessionExtension): void {
    if (
      ext.skill !== undefined &&
      ext.skill !== context.skill &&
      this.catalog.resolveSkill(ext.skill).target !== context.engine
    ) {
      throw invalid(
        `context ${context.id} runs on ${context.engine ? `"${context.engine}"` : 'an engine this agent did not choose'}; a context's skill is set by its first message`,
      );
    }
    const keys = Object.keys(ext.fields);
    if (keys.length === 0) return;
    const fields = context.fields;
    if (!fields) {
      throw invalid(
        `context ${context.id} continues session ${context.sessionName}, whose first message this agent has no record of; send its session fields (${keys.join(', ')}) only with a context's first message`,
      );
    }
    for (const [k, v] of Object.entries(ext.fields)) {
      if (JSON.stringify(fields[k]) !== JSON.stringify(v)) {
        // The field is named, its value is not: a session field such as mcpServers carries headers and env.
        throw invalid(
          `"${k}" is a session field, set by a context's first message; context ${context.id} started ${k in fields ? 'with another value' : 'without it'}`,
        );
      }
    }
  }

  /** A message naming a task: into the turn it runs, or onto the input of one that waits. */
  private async continueTask(msg: Message, ext: SessionExtension): Promise<TaskRecord> {
    const record = this.record(String(msg.taskId));
    const task = record.task;
    if (msg.contextId !== undefined && msg.contextId !== task.contextId) {
      throw invalid(`task ${task.id} belongs to context ${task.contextId}, not ${String(msg.contextId)}`);
    }
    // Sent again after its response was lost: the task has it, even when it has ended since.
    const again = JSON.stringify(msg.parts);
    if (task.history?.some((h) => h.messageId === msg.messageId && JSON.stringify(h.parts) === again)) return record;
    if (isTerminal(task.status.state)) {
      throw new A2aError(
        A2A_ERROR.UnsupportedOperation,
        `task ${task.id} is ${task.status.state} and takes no more messages; send without taskId to start a new task in context ${task.contextId}`,
      );
    }
    if (ext.skill !== undefined || Object.keys(ext.fields).length > 0) {
      throw invalid('a message to a running task cannot set the skill or session fields');
    }
    const parts = readParts(msg.parts, () => {
      throw new A2aError(
        A2A_ERROR.ContentTypeNotSupported,
        'images start a turn of their own: send them without taskId',
      );
    });
    this.catalog.admit?.(parts.text);
    const stored: Message = { ...msg, role: 'ROLE_USER', contextId: task.contextId, taskId: task.id };
    if (task.status.state === 'TASK_STATE_SUBMITTED') {
      record.input = `${record.input}\n\n${parts.text}`;
    } else {
      const taken = await this.manager.deliverMidTurn(record.sessionName, parts.text);
      if (!taken) {
        throw new A2aError(
          A2A_ERROR.UnsupportedOperation,
          `the session of task ${task.id} cannot take a message mid-turn; send it without taskId to queue it as the next task of context ${task.contextId}`,
        );
      }
      // The answer the task waited on: it works again.
      if (task.status.state === 'TASK_STATE_INPUT_REQUIRED') this.setState(record, 'TASK_STATE_WORKING');
    }
    task.history = [...(task.history ?? []), stored];
    return record;
  }

  /** Run one task's turn, start to end. Never throws: a failure is the task's state. */
  private async run(record: TaskRecord, context: ContextRecord): Promise<void> {
    const task = record.task;
    try {
      if (record.cancelRequested) return;
      this.setState(record, 'TASK_STATE_WORKING');
      if (!this.manager.hasSession(context.sessionName)) {
        const info = await this.manager.startSession(this.startConfig(context));
        context.info = { engine: info.engine, model: info.model };
      }
      this.noteSession(task, context);
      if (record.cancelRequested) return;

      let streamed = '';
      const result = await this.manager.sendMessage(context.sessionName, record.input, {
        timeout: record.turn.timeout ?? A2A_TURN_TIMEOUT_MS,
        ...(record.turn.effort ? { effort: record.turn.effort } : {}),
        ...(record.turn.plan ? { plan: true } : {}),
        // The model the context started with is the session's own; another one is this turn's.
        ...(record.turn.model && context.start?.model !== record.turn.model ? { model: record.turn.model } : {}),
        ...(record.images.length ? { images: record.images } : {}),
        onChunk: (chunk) => {
          if (!chunk || isTerminal(task.status.state)) return;
          // The task holds the reply so far, for a GetTask or a stream that starts now.
          task.artifacts = [{ artifactId: REPLY_ARTIFACT, name: REPLY_ARTIFACT, parts: [{ text: streamed + chunk }] }];
          this.emit(record, {
            artifactUpdate: {
              taskId: task.id,
              contextId: task.contextId,
              artifact: { artifactId: REPLY_ARTIFACT, name: REPLY_ARTIFACT, parts: [{ text: chunk }] },
              append: streamed.length > 0,
              lastChunk: false,
            },
          });
          streamed += chunk;
        },
        onEvent: (event) => {
          if (isTerminal(task.status.state)) return;
          if (event.type === A2A_STATUS_EVENT) {
            this.putStatus(record, event as A2aStatusEvent);
            return;
          }
          if (event.type !== 'tool_use') return;
          const tool = event.tool as { name?: unknown } | undefined;
          const name =
            typeof event.name === 'string' ? event.name : typeof tool?.name === 'string' ? tool.name : 'tool';
          this.emit(record, {
            statusUpdate: {
              taskId: task.id,
              contextId: task.contextId,
              status: {
                state: 'TASK_STATE_WORKING',
                message: agentMessage(task, `Using ${name}`),
                timestamp: nowIso(),
              },
              metadata: { [CLAWO_SESSION_EXTENSION]: { toolUse: { name } } },
            },
          });
        },
      });
      this.noteSession(task, context, result.usage);
      this.finishArtifact(record, result.output, streamed, result.images);
      // A turn that was cancelled ends CANCELED, whatever it returned.
      if (record.cancelRequested) return;
      if (result.error) this.setState(record, 'TASK_STATE_FAILED', result.error);
      else this.setState(record, 'TASK_STATE_COMPLETED');
    } catch (err) {
      if (!record.cancelRequested) {
        this.setState(record, 'TASK_STATE_FAILED', err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!isTerminal(task.status.state)) this.setState(record, 'TASK_STATE_CANCELED', 'Canceled');
      if (record.imageDir) fs.rmSync(record.imageDir, { recursive: true, force: true });
    }
  }

  /**
   * What starts the context's session: its first message's fields, under what
   * the session registry holds for the session (the engine it is on now, its
   * model, its directory, …); its name alone when there is neither.
   */
  private startConfig(context: ContextRecord): Record<string, unknown> {
    const config: Record<string, unknown> = { ...context.start };
    const registered = this.manager.listPersistedSessions().find((p) => p.name === context.sessionName);
    for (const [k, v] of Object.entries(registered ?? {})) if (v !== undefined) delete config[k];
    config.name = context.sessionName;
    return config;
  }

  /** The task's metadata under the session extension: its session, engine, model and usage. */
  private noteSession(
    task: Task,
    context: ContextRecord,
    usage?: { tokensIn: number; tokensOut: number; costUsd: number },
  ): void {
    task.metadata = {
      ...task.metadata,
      [CLAWO_SESSION_EXTENSION]: {
        session: context.sessionName,
        ...(context.info?.engine ? { engine: context.info.engine } : {}),
        ...(context.info?.model ? { model: context.info.model } : {}),
        ...(usage ? { usage } : {}),
      },
    };
  }

  /** The `reply` artifact in its final form, and its last streamed chunk. */
  private finishArtifact(
    record: TaskRecord,
    output: string,
    streamed: string,
    images: Array<{ path: string }> | undefined,
  ): void {
    const task = record.task;
    const imageParts: Part[] = [];
    for (const image of images ?? []) {
      const mediaType = IMAGE_EXT_MEDIA[path.extname(image.path).toLowerCase()];
      try {
        if (!mediaType || fs.statSync(image.path).size > MAX_INLINE_IMAGE_BYTES) {
          imageParts.push({
            url: `file://${image.path}`,
            filename: path.basename(image.path),
            ...(mediaType ? { mediaType } : {}),
          });
        } else {
          imageParts.push({
            raw: fs.readFileSync(image.path).toString('base64'),
            filename: path.basename(image.path),
            mediaType,
          });
        }
      } catch {
        imageParts.push({ url: `file://${image.path}`, filename: path.basename(image.path) });
      }
    }
    const artifact: Artifact = {
      artifactId: REPLY_ARTIFACT,
      name: REPLY_ARTIFACT,
      parts: [{ text: output }, ...imageParts],
    };
    task.artifacts = [artifact];
    // What streamed is the start of the reply: send the rest. Otherwise the whole reply replaces it.
    const continues = streamed.length > 0 && output.startsWith(streamed);
    this.emit(record, {
      artifactUpdate: {
        taskId: task.id,
        contextId: task.contextId,
        artifact: {
          artifactId: REPLY_ARTIFACT,
          name: REPLY_ARTIFACT,
          parts: [{ text: continues ? output.slice(streamed.length) : output }, ...imageParts],
        },
        append: continues,
        lastChunk: true,
      },
    });
  }

  private setState(record: TaskRecord, state: TaskState, text?: string): void {
    const task = record.task;
    if (isTerminal(task.status.state)) return;
    task.status = { state, timestamp: nowIso(), ...(text ? { message: agentMessage(task, text) } : {}) };
    record.changed = ++this.changes;
    this.emit(record, {
      statusUpdate: {
        taskId: task.id,
        contextId: task.contextId,
        status: task.status,
        ...(isTerminal(state) && task.metadata ? { metadata: task.metadata } : {}),
      },
    });
    if (isTerminal(state)) {
      record.listeners.clear();
      record.settle();
    }
  }

  /** A status the turn puts on its task (`A2aStatusEvent`): WORKING with a message, or INPUT_REQUIRED. */
  private putStatus(record: TaskRecord, event: A2aStatusEvent): void {
    const task = record.task;
    if (isTerminal(task.status.state) || record.cancelRequested || typeof event.text !== 'string') return;
    const message = agentMessage(task, event.text);
    if (isObject(event.metadata)) message.metadata = event.metadata;
    task.status = {
      state: event.inputRequired ? 'TASK_STATE_INPUT_REQUIRED' : 'TASK_STATE_WORKING',
      message,
      timestamp: nowIso(),
    };
    // A question asked of the client stays in the task's history: a later status does not take it away.
    if (event.inputRequired) task.history = [...(task.history ?? []), message];
    record.changed = ++this.changes;
    this.emit(record, { statusUpdate: { taskId: task.id, contextId: task.contextId, status: task.status } });
  }

  private emit(record: TaskRecord, event: StreamResponse): void {
    for (const listener of [...record.listeners]) {
      try {
        listener(event);
      } catch {
        record.listeners.delete(listener);
      }
    }
  }

  /** An event stream of `record`: the task as it is now, then each change, closed when it ends. */
  private stream(record: TaskRecord, id: string | number, res: http.ServerResponse, extensionUsed: boolean): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...(extensionUsed ? { [A2A_EXTENSIONS_HEADER]: CLAWO_SESSION_EXTENSION } : {}),
    });
    const write = (event: StreamResponse) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result: event })}\n\n`);
    };
    const keepalive = setInterval(() => {
      if (!res.writableEnded) res.write(': keepalive\n\n');
    }, KEEPALIVE_MS);
    const close = () => {
      clearInterval(keepalive);
      record.listeners.delete(listener);
      if (!res.writableEnded) res.end();
    };
    // The stream ends where the task ends or waits on its client; an answer opens another.
    const listener: Listener = (event) => {
      write(event);
      if ('statusUpdate' in event) {
        const state = event.statusUpdate.status.state;
        if (isTerminal(state) || INTERRUPTED_STATES.has(state)) close();
      }
    };
    write({ task: view(record.task) });
    if (isTerminal(record.task.status.state)) {
      close();
      return;
    }
    record.listeners.add(listener);
    // The client going away ends its stream, not the task.
    onClientGone(res, close);
  }

  // ── CancelTask ────────────────────────────────────────────────────────

  private async cancel(id: string, refused?: { ids: string[]; code?: string }): Promise<Task> {
    const record = this.record(id);
    const task = record.task;
    if (isTerminal(task.status.state)) {
      throw new A2aError(A2A_ERROR.TaskNotCancelable, `task ${id} is ${task.status.state}`);
    }
    if (refused && this.manager.refuseQuestions) {
      await this.manager.refuseQuestions(record.sessionName, refused.ids, refused.code).catch(() => undefined);
    }
    record.cancelRequested = true;
    if (task.status.state === 'TASK_STATE_SUBMITTED') {
      this.setState(record, 'TASK_STATE_CANCELED', 'Canceled before it started');
      return view(task);
    }
    // The turn may not have reached the engine yet (a session starting); ask again until it has.
    const deadline = Date.now() + CANCEL_WAIT_MS;
    let stopped = false;
    while (!isTerminal(task.status.state) && Date.now() < deadline) {
      try {
        const r = await this.manager.interruptSession(record.sessionName);
        if (r.interrupted) break;
      } catch {
        // An engine with no interrupt: its process is stopped, and the next message resumes the conversation.
        await this.manager.stopSession(record.sessionName, { keepPersisted: true }).catch(() => undefined);
        stopped = true;
        break;
      }
      await Promise.race([record.done, new Promise((r) => setTimeout(r, 250))]);
    }
    await Promise.race([record.done, new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now())))]);
    if (!isTerminal(task.status.state) && !stopped) {
      await this.manager.stopSession(record.sessionName, { keepPersisted: true }).catch(() => undefined);
      await Promise.race([record.done, new Promise((r) => setTimeout(r, 2_000))]);
    }
    return view(task);
  }

  // ── ListTasks ─────────────────────────────────────────────────────────

  private list(params: Record<string, unknown>): {
    tasks: Task[];
    nextPageToken: string;
    pageSize: number;
    totalSize: number;
  } {
    const pageSize = optionalInt(params, 'pageSize', 1, 100) ?? 50;
    const historyLength = optionalInt(params, 'historyLength', 0);
    let status: TaskState | undefined;
    if (params.status !== undefined && params.status !== 'TASK_STATE_UNSPECIFIED') {
      status = normalizeState(params.status);
      if (!status) throw invalid(`status must be one of ${TASK_STATES.join(', ')}`);
    }
    let after: number | undefined;
    if (params.statusTimestampAfter !== undefined) {
      after = Date.parse(String(params.statusTimestampAfter));
      if (!Number.isFinite(after)) throw invalid('statusTimestampAfter must be an ISO 8601 timestamp');
    }
    if (params.contextId !== undefined && typeof params.contextId !== 'string')
      throw invalid('contextId must be a string');
    let offset = 0;
    if (typeof params.pageToken === 'string' && params.pageToken) {
      offset = Number(Buffer.from(params.pageToken, 'base64url').toString('utf8'));
      if (!Number.isInteger(offset) || offset < 0) throw invalid('pageToken is not one this agent issued');
    }
    const time = (t: Task) => Date.parse(t.status.timestamp ?? '');
    const matching = [...this.tasks.values()]
      .filter(
        ({ task: t }) =>
          (!params.contextId || t.contextId === params.contextId) &&
          (!status || t.status.state === status) &&
          (after === undefined || time(t) >= after),
      )
      .sort((a, b) => time(b.task) - time(a.task) || b.changed - a.changed)
      .map((r) => r.task);
    const page = matching.slice(offset, offset + pageSize);
    const next =
      offset + pageSize < matching.length ? Buffer.from(String(offset + pageSize)).toString('base64url') : '';
    return {
      tasks: page.map((t) => view(t, historyLength, params.includeArtifacts === true)),
      nextPageToken: next,
      pageSize,
      totalSize: matching.length,
    };
  }

  /** Forget the oldest finished tasks past the cap. */
  private prune(): void {
    if (this.tasks.size <= MAX_TASKS) return;
    for (const [id, record] of this.tasks) {
      if (this.tasks.size <= MAX_TASKS) break;
      if (isTerminal(record.task.status.state)) this.tasks.delete(id);
    }
  }
}

/**
 * A message as a task's history keeps it: file content is not kept (the turn
 * had it), a note of its type and size stands in its place.
 */
function compactForHistory(msg: Message): Message {
  if (!msg.parts.some((p) => typeof p.raw === 'string')) return msg;
  return {
    ...msg,
    parts: msg.parts.map((p) =>
      typeof p.raw === 'string'
        ? {
            text: `[${p.mediaType ?? 'file'}${p.filename ? ` ${p.filename}` : ''}, ${Buffer.byteLength(p.raw, 'base64')} bytes]`,
            ...(p.metadata ? { metadata: p.metadata } : {}),
          }
        : p,
    ),
  };
}

/** A status message from the agent. */
function agentMessage(task: Task, text: string): Message {
  return {
    messageId: crypto.randomUUID(),
    contextId: task.contextId,
    taskId: task.id,
    role: 'ROLE_AGENT',
    parts: [{ text }],
  };
}

/** A JSON-RPC error answer to `request` (its id, when it has one). */
export function writeRpcError(res: http.ServerResponse, request: unknown, code: number, message: string): void {
  const id =
    isObject(request) && (typeof request.id === 'string' || typeof request.id === 'number') ? request.id : null;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id, error: new A2aError(code, message).toJson() }));
}

/**
 * Runs `stop` when the response closes, which is when its client goes away, or
 * at once if it already has: a client can leave while its request is still being
 * accepted, before anything listens for `close`.
 */
function onClientGone(res: http.ServerResponse, stop: () => void): void {
  if (res.destroyed) stop();
  else res.once('close', stop);
}

function headerValue(headers: http.IncomingHttpHeaders, name: string): string | undefined {
  const v = headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}
