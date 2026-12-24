/**
 * Delegation: a session's agent hands work to another engine itself, mid-turn
 * (`delegation` on session_start) — a task on another engine, a task through one
 * of an engine's own commands, or a mode (`src/modes.ts`). The agent reaches
 * clawo by whichever channel its engine has (`delegationChannels`): the
 * delegation tools as an MCP server of its own (bin/member-mcp.ts, given through
 * `mcpServers`), `clawo delegate` from its shell (with the session's endpoint
 * and token in its environment), or reply blocks clawo runs between turns
 * (`delegate-blocks.ts`). Each call reaches the session manager's endpoint with
 * that session's token, and the session manager starts the agent — a child
 * session of its own, `<parent>-d<n>`, in the same directory and with the
 * session's permissions, or, for a mode on clawo's route, a workflow run whose
 * parent is the session — runs the task and hands back the result.
 *
 * This file holds the spec, the channels, the tools' definitions, the limits
 * and the endpoint; the session manager does the rest.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { normalizeFallbackTarget, type FallbackTarget } from './failover.js';
import { mcpServersUnsupported } from './mcp-servers.js';
import { MODE_VERBS, modeVerbOf, type ModeVerb, type NativeModes } from './modes.js';
import type { EngineType, SessionConfig } from './types.js';
import { contractProblems, normalizeContract, type AcceptanceContract } from './verify/contract.js';

/** `delegation` as a session takes it. */
export interface DelegationSpec {
  /** The engines a child may run on (`"codex"`, `"codex:gpt-5.5"` and `"acp:<preset>"` name them); all, if absent. */
  engines?: string[];
  /** How deep delegation goes: a child of a child of … the session, counting the session as 0 (default 2). */
  maxDepth?: number;
  /** Children of one session at a time (default 4); a mode running as a workflow run counts as one while it runs. */
  maxChildren?: number;
  /** The modes its agent may run (`delegate` with `mode`): every one when `true` or absent, none with `[]`. */
  modes?: true | ModeVerb[];
  /**
   * A job that ends while no call waits for it tells the session on the standing
   * forum, and starts a turn of an idle session for it (default true). `false`:
   * the notice waits for the session's next turn.
   */
  notify?: boolean;
  /**
   * Checks the caller declares for what the session's agent delegates: each mode
   * job's work is checked against them (its `verdict`). A contract the agent
   * writes itself is not taken.
   */
  contract?: AcceptanceContract;
}

/** The keys `delegation` takes. */
const DELEGATION_KEYS = ['engines', 'maxDepth', 'maxChildren', 'modes', 'notify', 'contract'];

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
  const unknown = Object.keys(spec).filter((k) => !DELEGATION_KEYS.includes(k));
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
  if (spec.modes !== undefined) {
    if (spec.modes === true) out.modes = true;
    else if (Array.isArray(spec.modes)) {
      out.modes = [
        ...new Set(
          spec.modes.map((m) => {
            const verb = typeof m === 'string' ? modeVerbOf(m) : undefined;
            if (!verb) {
              throw new Error(`delegation.modes: unknown mode ${JSON.stringify(m)}: one of ${MODE_VERBS.join(', ')}`);
            }
            return verb;
          }),
        ),
      ];
    } else throw new Error('delegation.modes must be true or a list of modes');
  }
  if (spec.notify !== undefined) {
    if (typeof spec.notify !== 'boolean') throw new Error('delegation.notify must be true or false');
    out.notify = spec.notify;
  }
  if (spec.contract !== undefined) {
    const contract = normalizeContract(spec.contract);
    if (!contract) {
      const problems = contractProblems(spec.contract).filter((p) => !p.endsWith('(optional, dropped)'));
      throw new Error(`delegation.contract: ${problems.join('; ') || 'no recognised checks'}`);
    }
    out.contract = contract;
  }
  return out;
}

/** Whether `delegation` lets the session's agent run `verb`. */
export function modeAllowed(spec: DelegationSpec, verb: ModeVerb): boolean {
  return spec.modes === undefined || spec.modes === true || spec.modes.includes(verb);
}

/** The verbs `delegation` lets the session's agent run. */
export function allowedModes(spec: DelegationSpec): ModeVerb[] {
  return MODE_VERBS.filter((v) => modeAllowed(spec, v));
}

/** Commands that run in a paid cloud: an agent never has them run, whatever it may do. */
const CLOUD_COMMANDS: ReadonlySet<string> = new Set(['ultrareview', 'ultraplan']);

/**
 * The mode an engine command runs, by its word: a verb's own name or alias (`/boost`,
 * `/run-workflow`), or the command an engine's native mode runs as (`/code-review`,
 * `/multi-model-review`), in any of `tables` (`SOURCE_NATIVE_MODES`). Undefined for a command
 * that is no mode.
 */
export function commandModeVerb(word: string, tables: Iterable<NativeModes>): ModeVerb | undefined {
  const name = word.trim().replace(/^\//, '').toLowerCase();
  const verb = modeVerbOf(name);
  if (verb) return verb;
  for (const modes of tables) {
    for (const v of MODE_VERBS) if (modes[v]?.command === name) return v;
  }
  return undefined;
}

/**
 * Why a command an agent asks to have run — `text`, the command and then what it goes with — is
 * refused: it runs a mode `spec.modes` does not let the agent run (a command is a mode as much as
 * `mode` is); or, whoever lets it, it runs in a paid cloud (`/ultrareview`, a review at level
 * `ultra`, which `parseModeSpec` refuses as a mode) or posts outside this machine (a review's
 * `--comment`, `--post`). Undefined when it is none of these.
 */
export function agentCommandProblem(
  text: string,
  tables: Iterable<NativeModes>,
  spec?: DelegationSpec,
): string | undefined {
  const [first = '', ...args] = text.trim().replace(/^\//, '').split(/\s+/);
  const word = first.toLowerCase();
  if (!word) return undefined;
  if (CLOUD_COMMANDS.has(word)) return `/${word} runs in a paid cloud and is not run for an agent`;
  const verb = commandModeVerb(word, tables);
  if (!verb) return undefined;
  if (spec && !modeAllowed(spec, verb)) {
    return `/${word} runs ${verb}, which this session may not run (delegation.modes)`;
  }
  // A review's variants: the cloud review, and posting its findings to a pull request.
  if (verb !== 'review') return undefined;
  if (args.some((a) => /^-{0,2}(?:[\w-]+[=:])?ultra$/i.test(a))) {
    return `/${word} at level 'ultra' runs in a paid cloud and is not run for an agent; use high or max`;
  }
  const outward = args.find((a) => /^--?(comment|post)(=|$)/i.test(a));
  if (outward) return `/${word} ${outward} posts outside this machine and is not run for an agent`;
  return undefined;
}

/**
 * How a session's agent reaches clawo to delegate:
 *
 *  - `mcp`: the delegation tools as an MCP server of its own — on an engine
 *    that takes MCP servers per session, except a read-only Cursor or OpenCode
 *    session, whose read-only mode runs no MCP tool.
 *  - `shell`: `clawo delegate` from its shell, with the session's endpoint and
 *    token its engine process has (`CLAWO_MEMBER_URL`, `CLAWO_MEMBER_TOKEN`) —
 *    where its agent runs commands and they reach the loopback: a session that
 *    writes, on an engine that runs here (not a remote A2A agent), outside a
 *    sandbox that cuts the network (`shellOffline`: Codex's unless the session
 *    runs `danger-full-access`, Claude Code's `workspace-write`).
 *  - `blocks`: reply blocks clawo runs between turns (`delegate-blocks.ts`),
 *    for an agent that has no tools of clawo's: what it writes, clawo reads.
 */
export type DelegationChannel = 'mcp' | 'shell' | 'blocks';

/**
 * Whether the commands of a session on `engine` with `config` run in a sandbox that cuts the network, so a
 * `clawo` command from its shell cannot reach the loopback: Codex's unless it runs `danger-full-access`, and
 * Claude Code's `workspace-write` sandbox (measured on 2.1.353: a request out is refused).
 */
export function shellOffline(engine: EngineType, config: Partial<SessionConfig>): boolean {
  if (engine === 'codex' || engine === 'codex-app') return config.sandboxMode !== 'danger-full-access';
  return engine === 'claude' && config.sandboxMode === 'workspace-write';
}

/** The channels a session on `engine` with `config` delegates by; `readOnly` as the session manager holds it. */
export function delegationChannels(
  engine: EngineType,
  config: Partial<SessionConfig>,
  readOnly: boolean,
): DelegationChannel[] {
  const out: DelegationChannel[] = [];
  const mcp =
    !mcpServersUnsupported(engine, { [DELEGATE_SERVER]: { command: 'node' } }) &&
    !((engine === 'cursor' || engine === 'opencode') && readOnly);
  if (mcp) out.push('mcp');
  if (!readOnly && engine !== 'a2a' && !shellOffline(engine, config)) out.push('shell');
  if (!mcp) out.push('blocks');
  return out;
}

/**
 * What a session's agent is told of delegating where it has no delegation
 * tools (`shell`, `blocks`), appended to its system prompt: how to delegate by
 * each channel it has, the modes it may run, and the engines it may use.
 */
export function delegationBrief(channels: DelegationChannel[], spec: DelegationSpec): string {
  const engines = spec.engines?.length ? spec.engines.join(', ') : 'any engine clawo runs';
  const modes = allowedModes(spec);
  const lines = [
    `You can hand work to other agents — on ${engines} — and get their result back. An agent works in this`,
    'directory and does not see this conversation: give it everything it needs. An agent you name keeps its',
    'conversation, so a later task to it builds on earlier ones.',
  ];
  if (modes.length) {
    lines.push(
      `A task can also run as a mode: ${modes.join(', ')} (natively where an engine has it, else clawo's own version).`,
    );
  }
  lines.push("A task can go through one of an engine's own commands, e.g. /boost on agy.");
  if (channels.includes('shell')) {
    lines.push(
      '',
      'From your shell:',
      '  clawo delegate <engine> "task" [--mode <verb>] [--command /name] [--name <name>] [--wait <seconds>]',
      `    prints the reply, or "running" with the agent's name when it takes longer than --wait (default ${DEFAULT_DELEGATE_WAIT_SECONDS}).`,
      '  clawo delegate wait <name> · clawo delegate send <name> "next task" · clawo delegate list · clawo delegate stop <name>',
    );
  }
  if (channels.includes('blocks')) {
    lines.push(
      '',
      `${channels.includes('shell') ? 'Or in' : 'In'} your reply, with a block at the start of a line (not in a code block):`,
      '  <delegate name="reviewer" engine="codex" mode="review" command="/name" timeout-minutes="30">the task</delegate>',
      '    (each attribute optional; with a mode the engine may be left out)',
      '  <delegate-send name="reviewer">the next task</delegate-send>',
      '  <delegate-wait name="reviewer"/>',
      '  <delegate-stop name="reviewer"/>',
      'clawo runs them when your turn ends and starts your next turn with a <delegate-report> for each: its',
      'status, cost, the reply, and the file that holds the whole reply.',
    );
  }
  lines.push('', 'When a job you did not wait for ends, you get a notice from clawo.');
  return lines.join('\n');
}

/** What a session is told when a job it delegated ends and no call waits for it. */
export function delegateNotice(agent: string, what: string, status: string, costUsd: number): string {
  const how = status === 'done' ? 'done ok' : `done ${status}`;
  return `[notice from clawo] delegate ${agent} (${what}) ${how} $${costUsd.toFixed(4)} — delegate_wait ${agent}`;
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
    // One still starting is closed once it listens.
    if (!this._server) {
      void this._starting?.then(
        () => this._server && this.close(),
        () => undefined,
      );
    }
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
    // A read can end inside a multi-byte character; the stream's decoder holds the rest back.
    req.setEncoding('utf8');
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

const COMMAND = {
  type: 'string',
  description:
    'One of the engine\'s own commands the task goes through, e.g. "/boost" on agy or "/code-review high" on claude',
};

/** The tools, as the MCP server lists them and the server's endpoint takes them. */
export const DELEGATE_TOOLS = [
  {
    name: 'delegate',
    description: `Hand a task to an agent working in this directory: on another engine (or the same one), through one of an engine's own commands, or as a mode — ${MODE_VERBS.join(', ')} — run natively where the engine has it, by an engine that has it, or as clawo's own multi-agent version. An agent keeps its conversation, so later tasks to it (delegate_send) build on earlier ones; a mode on clawo's route runs as a workflow run of its own. Give it everything it needs: it does not see this conversation. Answers with its reply, or "running" if it takes longer than waitSeconds; you get a notice when a job you did not wait for ends, and delegate_wait returns its result.`,
    inputSchema: {
      type: 'object' as const,
      properties: {
        engine: {
          type: 'string',
          description:
            'The engine, e.g. "codex", "codex:gpt-5.5", "claude:opus", "agy", "acp:<preset>"; with a mode it may be left out (the mode\'s route picks one)',
        },
        task: { type: 'string', description: 'What the agent should do, complete in itself' },
        mode: {
          type: 'string',
          description: `Run the task as a mode: ${MODE_VERBS.join(', ')}; "verb@route" picks the route (boost@agy, review@clawo), or the options as JSON ({"verb":"best-of-n","engines":["codex","claude"],"n":3})`,
        },
        command: COMMAND,
        name: { type: 'string', description: 'A short name for the agent, to address it later (optional)' },
        waitSeconds: WAIT,
        timeoutMinutes: {
          type: 'number',
          description:
            "How long the task may run, in minutes (default: the command's or the mode's own, else the engine's)",
        },
      },
      required: ['task'],
    },
  },
  {
    name: 'delegate_wait',
    description: 'Wait for the result of an agent or run still on its task (delegate answered "running").',
    inputSchema: {
      type: 'object' as const,
      properties: { name: { type: 'string', description: 'The agent, as delegate named it' }, waitSeconds: WAIT },
      required: ['name'],
    },
  },
  {
    name: 'delegate_send',
    description:
      'Give an agent you delegated to its next task, in the same conversation (optionally through a command).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: { type: 'string', description: 'The agent, as delegate named it' },
        message: { type: 'string', description: 'The next task' },
        command: COMMAND,
        waitSeconds: WAIT,
      },
      required: ['name', 'message'],
    },
  },
  {
    name: 'delegate_list',
    description:
      'The agents and runs this session delegated to: engine or mode, whether a task runs, what each has spent.',
    inputSchema: { type: 'object' as const, properties: {} },
  },
  {
    name: 'delegate_stop',
    description: 'Stop an agent you delegated to and its conversation, or cancel a run.',
    inputSchema: {
      type: 'object' as const,
      properties: { name: { type: 'string', description: 'The agent, as delegate named it' } },
      required: ['name'],
    },
  },
];

export type DelegateToolName = (typeof DELEGATE_TOOLS)[number]['name'];
