/**
 * `SessionConfig.mcpServers`: one set of MCP servers for a session, on every
 * engine that can take them per session.
 *
 * Each engine gets them its own way, for this session only, beside the MCP
 * servers of the user's own configuration and never written into it (all
 * measured against the CLIs pinned in AGENTS.md):
 *
 *   claude      a `--mcp-config` file of the session's own (owner-only, in
 *               Claude Code's `{"mcpServers": {…}}` format) beside any
 *               `mcpConfig` files, each server's tools approved with
 *               `--allowed-tools mcp__<name>`
 *   codex,      `-c mcp_servers.<name>.…` on every `codex exec` and
 *   codex-app   `codex app-server` process, with `default_tools_approval_mode`
 *               `approve` (`writes` on a read-only session); a stdio server's
 *               `env` in an owner-only launch file, a remote server's headers
 *               through `env_http_headers`; no SSE
 *   cursor      a plugin directory of the session's own (`--plugin-dir`) whose
 *               `mcp.json` holds them, each server allowed as
 *               `Mcp(plugin-clawo-<name>:*)` in the session's config mirror
 *   opencode    `OPENCODE_CONFIG_CONTENT` `mcp` entries (`mcp.servers` on
 *               OpenCode 2), beside the read-only agent's definition; no SSE
 *   acp         the `mcpServers` of `session/new`, `session/load` and
 *               `session/resume`, as far as the agent's `mcpCapabilities` go
 *
 * Codex and OpenCode 1 lay a session's server over a server of the same name
 * in their own configuration, so such a name is refused at start
 * (`refuseConfiguredMcpNames`).
 *
 * agy, grok, the legacy gemini engine and custom engines have no per-run way to
 * take an MCP server, so a session there refuses them at start rather than
 * running without them.
 */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import * as os from 'node:os';
import { pathToFileURL } from 'node:url';

import { execEngine } from './engine-spawn.js';
import { sanitizeSecrets } from './sanitize.js';
import type { EngineType, McpRemoteServerSpec, McpServerSpec, McpStdioServerSpec, McpTransport } from './types.js';

export type McpServers = Record<string, McpServerSpec>;

/**
 * A server name every engine takes as it is: a TOML bare key for Codex, a tool
 * prefix for Claude Code (`mcp__<name>__<tool>`) and Cursor, and a name grok's
 * catalog would admit (it must not start with a digit).
 */
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** An HTTP header name (RFC 9110 token). */
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const STDIO_KEYS = new Set(['command', 'args', 'env']);
const REMOTE_KEYS = new Set(['url', 'headers', 'transport']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Whether a server is reached at a URL rather than started as a process. */
export function isRemoteMcpServer(spec: McpServerSpec): spec is McpRemoteServerSpec {
  return typeof (spec as McpRemoteServerSpec).url === 'string';
}

function stringMap(
  value: unknown,
  where: string,
  keyRe: RegExp,
  what: string,
  valueOk: (v: string) => boolean = () => true,
): Record<string, string> {
  if (!isPlainObject(value)) throw new Error(`${where} must be an object of ${what} → string`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (!keyRe.test(k)) throw new Error(`${where}: ${JSON.stringify(k)} is not a valid ${what}`);
    if (typeof v !== 'string' || !valueOk(v)) throw new Error(`${where}.${k} must be a string`);
    out[k] = v;
  }
  return out;
}

function normalizeOne(name: string, spec: unknown): McpServerSpec {
  const where = `mcpServers.${name}`;
  if (!isPlainObject(spec)) throw new Error(`${where} must be an object: {command, args?, env?} or {url, headers?}`);
  const hasCommand = spec.command !== undefined;
  const hasUrl = spec.url !== undefined;
  if (hasCommand === hasUrl) {
    throw new Error(
      `${where} needs a command (a stdio server) or a url (a remote server), not ${hasUrl ? 'both' : 'neither'}`,
    );
  }
  const allowed = hasCommand ? STDIO_KEYS : REMOTE_KEYS;
  const unknown = Object.keys(spec).filter((k) => !allowed.has(k));
  if (unknown.length) {
    throw new Error(
      `${where}: ${unknown.join(', ')} ${unknown.length > 1 ? 'are' : 'is'} not a field of a ${hasCommand ? 'stdio' : 'remote'} server (${[...allowed].join(', ')})`,
    );
  }
  if (hasCommand) {
    if (typeof spec.command !== 'string' || !spec.command.trim()) throw new Error(`${where}.command must be a command`);
    const out: McpStdioServerSpec = { command: spec.command };
    if (spec.args !== undefined) {
      if (!Array.isArray(spec.args) || !spec.args.every((a) => typeof a === 'string')) {
        throw new Error(`${where}.args must be an array of strings`);
      }
      out.args = [...(spec.args as string[])];
    }
    if (spec.env !== undefined) out.env = stringMap(spec.env, `${where}.env`, ENV_NAME_RE, 'environment variable name');
    return out;
  }
  if (typeof spec.url !== 'string') throw new Error(`${where}.url must be a string`);
  let url: URL;
  try {
    url = new URL(spec.url);
  } catch {
    throw new Error(`${where}.url is not a URL: ${spec.url}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${where}.url must be http or https`);
  const out: McpRemoteServerSpec = { url: spec.url };
  if (spec.headers !== undefined) {
    out.headers = stringMap(spec.headers, `${where}.headers`, HEADER_NAME_RE, 'header name', (v) => !/[\r\n]/.test(v));
  }
  if (spec.transport !== undefined) {
    if (spec.transport !== 'http' && spec.transport !== 'sse')
      throw new Error(`${where}.transport must be http or sse`);
    out.transport = spec.transport;
  }
  return out;
}

/**
 * The servers as a session takes them, checked: a name each engine accepts,
 * exactly one of `command` and `url`, no field the shape does not have (a typo
 * would otherwise go unused). Undefined for none. Throws on the first problem.
 */
export function normalizeMcpServers(value: unknown): McpServers | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) throw new Error('mcpServers must be an object of server name → server');
  const out: McpServers = {};
  for (const [name, spec] of Object.entries(value)) {
    if (!NAME_RE.test(name)) {
      throw new Error(
        `mcpServers: ${JSON.stringify(name)} is not a server name (letters, digits, _ and -, starting with a letter or _, at most 64)`,
      );
    }
    out[name] = normalizeOne(name, spec);
  }
  return Object.keys(out).length ? out : undefined;
}

/** Engines with no per-run way to take an MCP server, and why. */
const UNSUPPORTED: Partial<Record<EngineType, string>> = {
  agy:
    'agy reads MCP servers only from its own config file (~/.gemini/config/mcp_config.json) and installed plugins, ' +
    'and its --settings refuses any MCP key; engine "acp" with the agy-acp preset takes them per session',
  grok:
    'grok -p reads MCP servers only from its config files, and its GROK_CONFIG overlay drops mcp_servers; ' +
    'engine "acp" with the grok preset takes them per session',
  gemini: 'the legacy Gemini CLI reads MCP servers only from its settings files; use engine "acp"',
  custom: 'a custom engine has no generic way to take MCP servers',
  a2a: 'a remote A2A agent runs with its own tools, and A2A has no way to hand it MCP servers',
};

/**
 * Engines that reach a remote server only over streamable HTTP. OpenCode 2.4.2,
 * given an SSE endpoint, POSTs to it and fails to connect (HTTP 404); OpenCode 1
 * is held to the same.
 */
const NO_SSE: Partial<Record<EngineType, string>> = {
  codex: 'Codex takes stdio and streamable HTTP servers',
  'codex-app': 'Codex takes stdio and streamable HTTP servers',
  opencode: 'OpenCode connects to a remote server over streamable HTTP only',
};

/**
 * The transports `mcpServers` takes on `engine`; none where it takes no MCP
 * servers. An ACP agent takes stdio, and what its `mcpCapabilities` add, which
 * only a live session of it knows.
 */
export function mcpTransports(engine: EngineType): McpTransport[] {
  if (UNSUPPORTED[engine]) return [];
  if (engine === 'acp') return ['stdio'];
  return NO_SSE[engine] ? ['stdio', 'http'] : ['stdio', 'http', 'sse'];
}

/**
 * Why a session on `engine` cannot take these servers — "mcpServers … is not
 * supported on <engine>: …" — or undefined when it can. ACP agents are checked
 * against their own `mcpCapabilities` when they start (`acpMcpServers`).
 */
export function mcpServersUnsupported(engine: EngineType, servers: McpServers): string | undefined {
  const reason = UNSUPPORTED[engine];
  if (reason) return `mcpServers is not supported on ${engine}: ${reason}`;
  const noSse = NO_SSE[engine];
  if (noSse) {
    const sse = Object.entries(servers).find(([, s]) => isRemoteMcpServer(s) && s.transport === 'sse');
    if (sse) return `an SSE MCP server (mcpServers.${sse[0]}) is not supported on ${engine}: ${noSse}`;
  }
  return undefined;
}

// ─── The directories that hold a session's secrets ──────────────────────────

/** Directories holding MCP server secrets that no session stop has removed yet. */
const liveSecretDirs = new Set<string>();

function removeLiveSecretDirs(): void {
  for (const dir of liveSecretDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Already gone.
    }
  }
}

/**
 * Note a directory that holds a session's MCP server secrets. One still here
 * when this process exits (no session stop removed it) is removed then.
 */
export function holdMcpSecretDir(dir: string): void {
  if (liveSecretDirs.size === 0) process.once('exit', removeLiveSecretDirs);
  liveSecretDirs.add(dir);
}

/** Remove a directory `holdMcpSecretDir` noted. */
export function removeMcpSecretDir(dir: string): void {
  liveSecretDirs.delete(dir);
  if (liveSecretDirs.size === 0) process.removeListener('exit', removeLiveSecretDirs);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Already gone.
  }
}

// ─── Claude Code ─────────────────────────────────────────────────────────────

/** Claude Code's own `{"mcpServers": {…}}` shape. */
export function claudeMcpConfig(servers: McpServers): string {
  const entries = Object.entries(servers).map(([name, s]) => [
    name,
    isRemoteMcpServer(s)
      ? { type: s.transport ?? 'http', url: s.url, ...(s.headers ? { headers: s.headers } : {}) }
      : { type: 'stdio', command: s.command, args: s.args ?? [], ...(s.env ? { env: s.env } : {}) },
  ]);
  return JSON.stringify({ mcpServers: Object.fromEntries(entries) });
}

/**
 * The servers as a `--mcp-config` file, readable by the owner only, in a
 * directory of its own: a server's `env` and `headers` often hold secrets, and
 * a process's arguments are visible to every user of the machine. The caller
 * removes the directory when the session ends (`removeMcpConfigFile`).
 */
export function writeClaudeMcpConfigFile(servers: McpServers): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claw-claude-mcp-'));
  fs.chmodSync(dir, 0o700);
  holdMcpSecretDir(dir);
  const file = path.join(dir, 'mcp.json');
  fs.writeFileSync(file, claudeMcpConfig(servers), { mode: 0o600 });
  return file;
}

/** Remove a file `writeClaudeMcpConfigFile` made, with its directory. */
export function removeMcpConfigFile(file: string | undefined): void {
  if (file) removeMcpSecretDir(path.dirname(file));
}

/**
 * The allow rules that approve every tool of the servers (`mcp__<name>`): with
 * no one to answer a prompt, an unapproved MCP tool is denied. In plan mode
 * Claude Code runs only the tools a server marks read-only, rule or not; under
 * `dontAsk` it runs whatever a rule allows, so an orchestrated session's
 * planner held to reading that way gets none of these (persistent-session.ts).
 */
export function claudeMcpAllowRules(servers: McpServers): string[] {
  return Object.keys(servers).map((name) => `mcp__${name}`);
}

// ─── Codex (codex exec, codex app-server) ────────────────────────────────────

function tomlString(v: string): string {
  // JSON's string escapes are a subset of a TOML basic string's.
  return JSON.stringify(v);
}

function tomlTable(map: Record<string, string>): string {
  return `{${Object.entries(map)
    .map(([k, v]) => `${tomlString(k)}=${tomlString(v)}`)
    .join(',')}}`;
}

/**
 * The secrets of a session's MCP servers, kept off the engine's command line:
 * a directory of the session's own (owner-only) holding, per stdio server with
 * an `env`, a launch spec and the script that starts the server with it. The
 * session removes it when it stops (`dispose`), and this process as it exits.
 */
export class McpSecretFiles {
  private dir: string | undefined;

  /**
   * The command and arguments that start `spec` with its env, read from a file
   * of this directory named by the server's place in the session's servers:
   * two names may differ only in case, which one file name would not tell apart
   * on a case-insensitive filesystem.
   */
  launch(index: number, spec: McpStdioServerSpec): { command: string; args: string[] } {
    if (!this.dir) {
      this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claw-mcp-'));
      fs.chmodSync(this.dir, 0o700);
      holdMcpSecretDir(this.dir);
    }
    const script = path.join(this.dir, 'launch.mjs');
    if (!fs.existsSync(script)) fs.writeFileSync(script, mcpLauncher(), { mode: 0o600 });
    const file = path.join(this.dir, `server-${index}.json`);
    fs.writeFileSync(file, JSON.stringify({ command: spec.command, args: spec.args ?? [], env: spec.env ?? {} }), {
      mode: 0o600,
    });
    return { command: process.execPath, args: [script, file] };
  }

  dispose(): void {
    if (this.dir) removeMcpSecretDir(this.dir);
    this.dir = undefined;
  }
}

/**
 * The script that starts the server a launch spec names, with its env, on its
 * own stdio, and exits as the server does. It spawns through cross-spawn, as
 * engine-spawn.ts does, imported by its absolute path: no shell on any
 * platform, and on Windows a `.cmd` server resolved through PATHEXT and its
 * arguments escaped for cmd.exe.
 */
function mcpLauncher(): string {
  const crossSpawn = pathToFileURL(createRequire(import.meta.url).resolve('cross-spawn')).href;
  return `import { readFileSync } from 'node:fs';
import spawn from ${JSON.stringify(crossSpawn)};
const spec = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const child = spawn(spec.command, spec.args, { stdio: 'inherit', env: { ...process.env, ...spec.env } });
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => child.kill(sig));
child.on('error', (err) => {
  process.stderr.write(String(err) + '\\n');
  process.exit(127);
});
child.on('exit', (code, signal) => (signal ? process.kill(process.pid, signal) : process.exit(code ?? 1)));
`;
}

/**
 * The environment variable that carries a remote server's header, named by the
 * server's place in the session's servers and the header's in its headers, so
 * two server names never share one. The name holds SECRET, which Codex keeps
 * from commands by default.
 */
function headerEnvName(server: number, header: number): string {
  return `CLAWO_MCP_SECRET_${server}_${header}`;
}

/**
 * `-c mcp_servers.<name>.…` overrides for `codex exec` (every turn: nothing
 * says a resumed thread keeps them) and `codex app-server`, and the variables
 * the Codex process needs for them (`env`). No secret is an argument: a stdio
 * server's env goes through a launch file (`McpSecretFiles`), a remote server's
 * headers through `env_http_headers`, read from the Codex process's environment.
 * Each server's tools are approved by `default_tools_approval_mode`, since a
 * headless run cannot approve a call: `approve` runs them all; on a read-only
 * session `writes` runs only the tools a server marks read-only.
 */
export function codexMcp(
  servers: McpServers | undefined,
  readOnly: boolean,
  secrets: McpSecretFiles,
): { args: string[]; env: Record<string, string> } {
  const args: string[] = [];
  const env: Record<string, string> = {};
  if (!servers) return { args, env };
  const set = (name: string, key: string, toml: string) => args.push('-c', `mcp_servers.${name}.${key}=${toml}`);
  Object.entries(servers).forEach(([name, s], n) => {
    if (isRemoteMcpServer(s)) {
      set(name, 'url', tomlString(s.url));
      const headers = Object.entries(s.headers ?? {});
      if (headers.length) {
        const byEnv: Record<string, string> = {};
        headers.forEach(([header, value], i) => {
          const variable = headerEnvName(n, i);
          env[variable] = value;
          byEnv[header] = variable;
        });
        set(name, 'env_http_headers', tomlTable(byEnv));
      }
    } else if (s.env && Object.keys(s.env).length) {
      const started = secrets.launch(n, s);
      set(name, 'command', tomlString(started.command));
      set(name, 'args', `[${started.args.map(tomlString).join(',')}]`);
    } else {
      set(name, 'command', tomlString(s.command));
      set(name, 'args', `[${(s.args ?? []).map(tomlString).join(',')}]`);
    }
    set(name, 'default_tools_approval_mode', tomlString(readOnly ? 'writes' : 'approve'));
  });
  return { args, env };
}

// ─── Cursor ──────────────────────────────────────────────────────────────────

/**
 * The name of the plugin directory that carries the session's servers. Cursor
 * names a plugin's server `plugin-<directory name>-<server>`, so the directory
 * is named this, inside a directory of the session's own.
 */
export const CURSOR_MCP_PLUGIN = 'clawo';

/** Cursor's id for a server of the session's plugin, as its permission rules name it. */
export function cursorMcpServerId(name: string): string {
  return `plugin-${CURSOR_MCP_PLUGIN}-${name}`;
}

/**
 * The permission rules that approve the servers' tools (`Mcp(<server>:*)`). In
 * Cursor's sandbox (workspace-write) a call nothing approves is rejected as the
 * user's refusal; `--force` runs it without one. Ask mode, which a read-only
 * session runs in, refuses MCP calls, rule or not.
 */
export function cursorMcpAllowRules(servers: McpServers | undefined): string[] {
  return servers ? Object.keys(servers).map((name) => `Mcp(${cursorMcpServerId(name)}:*)`) : [];
}

/** Cursor's `mcp.json` for the servers. */
export function cursorMcpJson(servers: McpServers): string {
  const entries = Object.entries(servers).map(([name, s]) => [
    name,
    isRemoteMcpServer(s)
      ? { url: s.url, ...(s.headers ? { headers: s.headers } : {}) }
      : { command: s.command, args: s.args ?? [], ...(s.env ? { env: s.env } : {}) },
  ]);
  return JSON.stringify({ mcpServers: Object.fromEntries(entries) });
}

/**
 * Write the plugin that carries the servers under `root` (a directory of the
 * session's own, owner-only: the file can hold credentials) and return its
 * directory, for `--plugin-dir`. The session removes `root` with
 * `removeMcpSecretDir`; this process removes it as it exits if no stop did.
 */
export function writeCursorMcpPlugin(root: string, servers: McpServers): string {
  const dir = path.join(root, CURSOR_MCP_PLUGIN);
  fs.mkdirSync(path.join(dir, '.cursor-plugin'), { recursive: true, mode: 0o700 });
  fs.chmodSync(root, 0o700);
  holdMcpSecretDir(root);
  fs.writeFileSync(path.join(dir, '.cursor-plugin', 'plugin.json'), JSON.stringify({ name: CURSOR_MCP_PLUGIN }));
  fs.writeFileSync(path.join(dir, 'mcp.json'), cursorMcpJson(servers), { mode: 0o600 });
  return dir;
}

// ─── OpenCode ────────────────────────────────────────────────────────────────

/**
 * The servers as `OPENCODE_CONFIG_CONTENT` takes them: `{ mcp: { <name>: … } }`
 * on OpenCode 1, `{ mcp: { servers: { <name>: … } } }` on OpenCode 2 (the shape
 * `opencode mcp add` writes on 2.4.2). A local server's command is one argv.
 */
export function opencodeMcpConfig(servers: McpServers, v2: boolean): { mcp: Record<string, unknown> } {
  const entries = Object.fromEntries(
    Object.entries(servers).map(([name, s]) => [
      name,
      isRemoteMcpServer(s)
        ? { type: 'remote', url: s.url, ...(s.headers ? { headers: s.headers } : {}) }
        : { type: 'local', command: [s.command, ...(s.args ?? [])], ...(s.env ? { environment: s.env } : {}) },
    ]),
  );
  return { mcp: v2 ? { servers: entries } : entries };
}

// ─── A server of the engine's own configuration with the same name ──────────

/**
 * The engines that lay a session's server over a server of the same name in
 * their own configuration, keeping every field the session's server does not
 * set, and how each lists the servers of that configuration with no model
 * turn. Measured: Codex 0.172.0 sets `-c mcp_servers.<name>.…` (one key at a
 * time or as one inline table) in the table its config already has, so the
 * user's `bearer_token_env_var`, `env`, `enabled = false` or `enabled_tools`
 * stay; `codex mcp list --json` reads the config Codex runs with, a
 * `--profile`'s file and a trusted project's `.codex/config.toml` included.
 * OpenCode 1.19.6 merges `OPENCODE_CONFIG_CONTENT` deep into its config files,
 * so a configured server's `headers` and `enabled: false` stay;
 * `opencode debug config` prints the merged config. OpenCode 2.4.2 puts the
 * session's server in place of the configured one, whole.
 */
const CONFIGURED_MCP = {
  codex: {
    label: 'Codex',
    args: (profile?: string) => [...(profile ? ['--profile', profile] : []), 'mcp', 'list', '--json'],
    names(stdout: string): string[] {
      const list = JSON.parse(stdout) as unknown;
      if (!Array.isArray(list)) throw new Error('it printed no list of servers');
      return list.map((s) => (s as { name?: unknown })?.name).filter((n): n is string => typeof n === 'string');
    },
  },
  opencode1: {
    label: 'OpenCode 1',
    args: () => ['debug', 'config'],
    names(stdout: string): string[] {
      const config = JSON.parse(stdout) as unknown;
      if (!isPlainObject(config)) throw new Error('it printed no config');
      return isPlainObject(config.mcp) ? Object.keys(config.mcp) : [];
    },
  },
} as const;

/**
 * `run`, tried up to three times: OpenCode 1 opens its database for
 * `debug config`, and one started beside another (sessions starting together)
 * can find it locked (measured on 1.19.6).
 */
async function withRetries<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      if (attempt >= 3) throw err;
      await new Promise((r) => setTimeout(r, 200 * attempt + Math.floor(Math.random() * 200)));
    }
  }
}

/**
 * Refuse, before the session starts, a server named like one the engine's own
 * configuration has, on the engines that would merge the two
 * (`CONFIGURED_MCP`): the user's credentials would go to the session's URL or
 * command, or the user's `enabled = false` turn the session's server off.
 * The listing runs as the session's turns do (its directory, its launcher);
 * a listing that cannot be read refuses the start too.
 */
export async function refuseConfiguredMcpNames(
  engine: keyof typeof CONFIGURED_MCP,
  servers: McpServers | undefined,
  opts: { bin: string; cwd?: string; launcher?: readonly string[]; env?: NodeJS.ProcessEnv; codexProfile?: string },
): Promise<void> {
  if (!servers || !Object.keys(servers).length) return;
  const how = CONFIGURED_MCP[engine];
  const args = how.args(opts.codexProfile);
  const [head, ...rest] = opts.launcher ?? [];
  const command = `${path.basename(opts.bin)} ${args.join(' ')}`;
  let configured: string[];
  try {
    const exec = { cwd: opts.cwd, env: opts.env, timeout: 30_000 };
    const run = () => (head ? execEngine(head, [...rest, opts.bin, ...args], exec) : execEngine(opts.bin, args, exec));
    configured = how.names((await withRetries(run)).stdout);
  } catch (err) {
    throw new Error(
      `mcpServers cannot be checked against the MCP servers of ${how.label}'s own configuration ` +
        `(${command}: ${sanitizeSecrets(String((err as Error)?.message ?? err)).slice(0, 300)}), ` +
        `and ${how.label} would merge a server of the same name into the session's`,
    );
  }
  const clash = Object.keys(servers).find((name) => configured.includes(name));
  if (clash) {
    throw new Error(
      `mcpServers.${clash}: ${how.label}'s own configuration has an MCP server named ${clash} (${command}), ` +
        `and ${how.label} would merge the two, keeping that server's fields the session's does not set ` +
        `(its credentials, enabled, tool filters); name the session's server otherwise`,
    );
  }
}

// ─── ACP ─────────────────────────────────────────────────────────────────────

/** What an ACP agent's `mcpCapabilities` says it takes beside stdio, which every agent must. */
export interface AcpMcpCapabilities {
  http?: boolean;
  sse?: boolean;
}

/** One server in ACP's `McpServer` shape. */
export type AcpMcpServer =
  | { name: string; command: string; args: string[]; env: AcpNameValue[] }
  | { type: 'http'; name: string; url: string; headers: AcpNameValue[] }
  | { type: 'sse'; name: string; url: string; headers: AcpNameValue[] };

type AcpNameValue = { name: string; value: string };

/**
 * A command as ACP's stdio server takes it, an absolute path: found on `PATH`
 * when it is a bare name, resolved against `cwd` when it is a relative path,
 * and left as it is when neither finds an executable.
 */
export function resolveMcpCommand(command: string, cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  if (path.isAbsolute(command)) return command;
  if (command.includes('/') || command.includes(path.sep)) return path.resolve(cwd, command);
  const exts = process.platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Not here.
      }
    }
  }
  return command;
}

/**
 * The servers for `session/new`, `session/load` and `session/resume`. A remote
 * server needs the transport in the agent's `mcpCapabilities`; one it does not
 * declare is refused, naming the agent, rather than left out.
 */
export function acpMcpServers(
  servers: McpServers | undefined,
  caps: AcpMcpCapabilities | null | undefined,
  agentName: string,
  cwd: string,
): AcpMcpServer[] {
  if (!servers) return [];
  return Object.entries(servers).map(([name, s]) => {
    if (!isRemoteMcpServer(s)) {
      return {
        name,
        command: resolveMcpCommand(s.command, cwd),
        args: s.args ?? [],
        env: Object.entries(s.env ?? {}).map(([k, value]) => ({ name: k, value })),
      };
    }
    const transport = s.transport ?? 'http';
    if (!caps?.[transport]) {
      throw new Error(
        `an ${transport === 'http' ? 'HTTP' : 'SSE'} MCP server (mcpServers.${name}) is not supported on the ACP agent ${agentName}: ` +
          `its mcpCapabilities do not include ${transport}`,
      );
    }
    const headers = Object.entries(s.headers ?? {}).map(([k, value]) => ({ name: k, value }));
    return transport === 'http'
      ? { type: 'http', name, url: s.url, headers }
      : { type: 'sse', name, url: s.url, headers };
  });
}
