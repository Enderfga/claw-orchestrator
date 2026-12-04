/**
 * Delegation: a session's agent hands work to another engine itself, mid-turn
 * (`delegation` on session_start). The session gets clawo's delegation tools as
 * an MCP server of its own (bin/member-mcp.ts, given through `mcpServers`);
 * each tool call reaches the session manager's delegation endpoint with that
 * session's delegation token, and the session manager starts the child — a
 * session of its own, `<parent>-d<n>`, on the engine the agent named, in the
 * same directory and with the session's permissions — runs the task on it and
 * hands back the reply.
 *
 * This file holds the spec, the tools' definitions, the limits and the
 * endpoint; the session manager does the rest.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { normalizeFallbackTarget, type FallbackTarget } from './failover.js';

/** `delegation` as a session takes it. */
export interface DelegationSpec {
  /** The engines a child may run on (`"codex"`, `"codex:gpt-5.5"` and `"acp:<preset>"` name them); all, if absent. */
  engines?: string[];
  /** How deep delegation goes: a child of a child of … the session, counting the session as 0 (default 2). */
  maxDepth?: number;
  /** Children of one session at a time (default 4). */
  maxChildren?: number;
}

export const DEFAULT_DELEGATION_DEPTH = 2;
export const MAX_DELEGATION_DEPTH = 5;
export const DEFAULT_DELEGATION_CHILDREN = 4;
export const MAX_DELEGATION_CHILDREN = 16;
/**
 * How long a tool call waits for the child's reply before it answers
 * `running`: under the 60 s an engine such as Codex gives an MCP tool call by
 * default, so the call is answered before the engine gives up on it.
 */
export const DEFAULT_DELEGATE_WAIT_SECONDS = 45;
export const MAX_DELEGATE_WAIT_SECONDS = 55;

/** The name of the MCP server that carries the tools in a session's `mcpServers`. */
export const DELEGATE_SERVER = 'clawo-delegate';

/** Read `delegation` as a caller gives it: `true`, or an object. Undefined for none. */
export function normalizeDelegation(raw: unknown): DelegationSpec | undefined {
  if (raw === undefined || raw === false || raw === null) return undefined;
  if (raw === true) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('delegation must be true or an object');
  const spec = raw as Record<string, unknown>;
  const unknown = Object.keys(spec).filter((k) => !['engines', 'maxDepth', 'maxChildren'].includes(k));
  if (unknown.length) throw new Error(`delegation takes no ${unknown.join(', ')}`);
  const out: DelegationSpec = {};
  if (spec.engines !== undefined) {
    if (!Array.isArray(spec.engines) || !spec.engines.every((e) => typeof e === 'string' && e.trim())) {
      throw new Error('delegation.engines must be a list of engines');
    }
    out.engines = spec.engines.map((e) => (e as string).trim());
  }
  for (const [key, max] of [
    ['maxDepth', MAX_DELEGATION_DEPTH],
    ['maxChildren', MAX_DELEGATION_CHILDREN],
  ] as const) {
    const v = spec[key];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max) {
      throw new Error(`delegation.${key} must be a whole number from 1 to ${max}`);
    }
    out[key] = v;
  }
  return out;
}

/** A wait the agent asked for, in seconds, held to what a tool call can wait. */
export function waitSecondsOf(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? raw : DEFAULT_DELEGATE_WAIT_SECONDS;
  return Math.max(0, Math.min(MAX_DELEGATE_WAIT_SECONDS, n));
}

/** The child session for the n-th delegation of `parent`, or for the name the agent gave it. */
export function childSessionName(parent: string, n: number, given?: string): string {
  const own = given
    ?.trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return own ? `${parent}-${own}` : `${parent}-d${n}`;
}

/**
 * How the session MCP server is launched: the built `bin/member-mcp.js`
 * beside this module's tree, or, in a source checkout run through tsx, the
 * `.ts` file under tsx.
 */
export function delegateMcpLaunch(): { command: string; args: string[] } {
  const built = fileURLToPath(new URL('../bin/member-mcp.js', import.meta.url));
  if (fs.existsSync(built)) return { command: process.execPath, args: [built] };
  const source = fileURLToPath(new URL('../bin/member-mcp.ts', import.meta.url));
  if (fs.existsSync(source)) return { command: process.execPath, args: ['--import', 'tsx', source] };
  throw new Error("a session's tools need its MCP server (bin/member-mcp.js), which this install lacks");
}

/** The MCP server name of a session that has the messaging tools and does not delegate. */
export const MEMBER_SERVER = 'clawo-member';

/** The environment variable that tells the delegate MCP server its tools run read-only children. */
export const DELEGATE_READ_ONLY_ENV = 'CLAWO_DELEGATE_READ_ONLY';

/** An engine a delegate tool call names, read as a fallback engine is: `"codex"`, `"codex:gpt-5.5"`, `"acp:<preset>"`. */
export function delegateTarget(raw: unknown): FallbackTarget {
  if (typeof raw !== 'string' || !raw.trim())
    throw new Error('engine must name an engine, e.g. "codex" or "codex:gpt-5.5"');
  try {
    return normalizeFallbackTarget(raw);
  } catch (err) {
    throw new Error((err as Error).message.replace(/a fallback engine/g, 'an engine'));
  }
}

/**
 * Whether `delegation.engines` lets a child run on `target`: an entry naming
 * the engine alone allows any model of it; one naming a model, preset or
 * agent allows only that one. Every engine, when the list is absent.
 */
export function engineAllowed(target: FallbackTarget, engines: string[] | undefined): boolean {
  if (!engines) return true;
  const what = target.acpAgent ?? target.customEngine ?? target.a2aAgent ?? target.model;
  return engines.some((entry) => {
    // An entry is `engine` (any of it) or `engine:<model|preset|agent>`; an agent's URL has colons of its own.
    const at = entry.indexOf(':');
    const engine = (at < 0 ? entry : entry.slice(0, at)).trim();
    const named = at < 0 ? undefined : entry.slice(at + 1).trim() || undefined;
    return engine === target.engine && (named === undefined || named === what);
  });
}

/**
 * What the endpoint does with a call: the session the token belongs to, the route (a delegation
 * tool, or another route the endpoint was given), its arguments.
 */
export type DelegateHandler = (parent: string, tool: string, args: Record<string, unknown>) => Promise<unknown>;

/** Whether the endpoint serves a route. */
export type RouteFilter = (route: string) => boolean;

const isDelegateTool: RouteFilter = (route) => DELEGATE_TOOLS.some((t) => t.name === route);

/** The longest request body the endpoint reads. */
const MAX_BODY = 1_000_000;

/**
 * A session's endpoint: a loopback HTTP server of the session manager's own, so
 * what a session's agent calls back works however clawo runs (`clawo serve`, the
 * MCP stdio server, the OpenClaw plugin, the SDK) — the delegation tools, and
 * the messaging routes (`msg/…`, `hook/…`). Each call is `POST /<route>` with a
 * session's token; a token names one session, and a call acts for that session
 * only. Tokens are kept as their SHA-256, so a lookup compares no secret.
 */
export class DelegationEndpoint {
  private _server?: http.Server;
  private _url?: string;
  private _starting?: Promise<string>;
  /** sha256(token) → session. */
  private readonly _byHash = new Map<string, string>();
  /** session → token. */
  private readonly _tokens = new Map<string, string>();

  constructor(
    private readonly handle: DelegateHandler,
    private readonly serves: RouteFilter = isDelegateTool,
  ) {}

  /** The endpoint's URL, starting it on first use. */
  async url(): Promise<string> {
    if (this._url) return this._url;
    this._starting ??= new Promise<string>((resolve, reject) => {
      const server = http.createServer((req, res) => void this._serve(req, res));
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        // The server keeps no process alive on its own: it serves sessions, which do.
        server.unref();
        this._server = server;
        this._url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        resolve(this._url);
      });
    });
    try {
      return await this._starting;
    } finally {
      this._starting = undefined;
    }
  }

  /** The session's token, made on first use and kept until `revoke`. */
  token(session: string): string {
    let token = this._tokens.get(session);
    if (!token) {
      token = crypto.randomBytes(32).toString('hex');
      this._tokens.set(session, token);
      this._byHash.set(hash(token), session);
    }
    return token;
  }

  revoke(session: string): void {
    const token = this._tokens.get(session);
    if (!token) return;
    this._tokens.delete(session);
    this._byHash.delete(hash(token));
  }

  close(): void {
    this._server?.close();
    this._server?.closeAllConnections?.();
    this._server = undefined;
    this._url = undefined;
    this._tokens.clear();
    this._byHash.clear();
  }

  private async _serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    const session = bearer ? this._byHash.get(hash(bearer)) : undefined;
    if (!session) return send(401, { ok: false, error: 'not a session token' });
    const tool = (req.url ?? '').replace(/^\/+/, '').split('?')[0];
    if (req.method !== 'POST' || !this.serves(tool)) {
      return send(404, { ok: false, error: `no tool ${tool}` });
    }
    let raw = '';
    try {
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > MAX_BODY) return send(413, { ok: false, error: 'request too large' });
      }
      const args = raw.trim() ? (JSON.parse(raw) as unknown) : {};
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return send(400, { ok: false, error: 'the arguments must be an object' });
      }
      send(200, await this.handle(session, tool, args as Record<string, unknown>));
    } catch (err) {
      send(200, { ok: false, error: (err as Error).message });
    }
  }
}

function hash(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

const WAIT = {
  type: 'number',
  description: `Seconds to wait for the reply before answering "running" (default ${DEFAULT_DELEGATE_WAIT_SECONDS}, at most ${MAX_DELEGATE_WAIT_SECONDS}); then call delegate_wait`,
};

/** The tools, as the MCP server lists them and the server's endpoint takes them. */
export const DELEGATE_TOOLS = [
  {
    name: 'delegate',
    description:
      'Hand a task to an agent on another engine (or the same one), working in this directory: a session of its own that keeps its conversation, so later tasks to it (delegate_send) can build on earlier ones. Give it everything it needs: it does not see this conversation. Answers with its reply, or "running" if it takes longer than waitSeconds.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        engine: {
          type: 'string',
          description: 'The engine, e.g. "codex", "codex:gpt-5.5", "claude:opus", "agy", "acp:<preset>"',
        },
        task: { type: 'string', description: 'What the agent should do, complete in itself' },
        name: { type: 'string', description: 'A short name for the agent, to address it later (optional)' },
        waitSeconds: WAIT,
      },
      required: ['engine', 'task'],
    },
  },
  {
    name: 'delegate_wait',
    description: 'Wait for the reply of an agent still running a task (delegate answered "running").',
    inputSchema: {
      type: 'object' as const,
      properties: { name: { type: 'string', description: 'The agent, as delegate named it' }, waitSeconds: WAIT },
      required: ['name'],
    },
  },
  {
    name: 'delegate_send',
    description: 'Give an agent you delegated to its next task, in the same conversation.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: { type: 'string', description: 'The agent, as delegate named it' },
        message: { type: 'string', description: 'The next task' },
        waitSeconds: WAIT,
      },
      required: ['name', 'message'],
    },
  },
  {
    name: 'delegate_list',
    description: 'The agents this session delegated to: engine, model, whether a task runs, what each has spent.',
    inputSchema: { type: 'object' as const, properties: {} },
  },
  {
    name: 'delegate_stop',
    description: 'Stop an agent you delegated to, and its conversation.',
    inputSchema: {
      type: 'object' as const,
      properties: { name: { type: 'string', description: 'The agent, as delegate named it' } },
      required: ['name'],
    },
  },
];

export type DelegateToolName = (typeof DELEGATE_TOOLS)[number]['name'];
