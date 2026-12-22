/**
 * Interactive agents in tmux panes, as messaging sees them: which agent a pane
 * runs, which pane a process runs in, whether an agent's input box holds
 * someone's text, whether someone is pressing keys there, and typing into the
 * box when none of that is in the way.
 *
 * A port of the detection and keyboard half of `ta` (tmux-subagents'
 * ta_mail.py), so both agree on what an agent and its box look like. Every
 * `tmux` and `ps` call goes through a `TtyRunner`, so tests feed fixtures.
 *
 * The rule the keyboard keeps: it never types over a person. Text goes in only
 * when the box is provably empty (placeholder and suggestion text is drawn dim
 * or dark grey in Claude Code, Antigravity and Codex alike; typed text is not)
 * and no tmux client showing the pane has had input lately; and Enter is
 * pressed only while the box holds our text and nothing else.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec } from '../kernel/exec.js';
import { pidAlive, type TtyAgent } from '../kernel/forum/members.js';

/** How tty helpers reach tmux, ps, the file system and the clock. */
export interface TtyRunner {
  /** `tmux <args>`: its stdout, or null when it failed (no server, no such target). */
  tmux(args: readonly string[]): Promise<string | null>;
  /** `ps -A -o pid=,ppid=,comm=,args=` output. */
  ps(): Promise<string>;
  exists(file: string): boolean;
  alive(pid: number): boolean;
  /** Milliseconds since the epoch. */
  now(): number;
  sleep(ms: number): Promise<void>;
  /** `lsof -nP -U -a -p <pids> -F pfdn` output: the processes' unix sockets. Absent: the real one. */
  unixSockets?(pids: readonly number[]): Promise<string>;
  /** `ps -o pid=,etime= -p <pids>` output: how long each process has run. Absent: not known. */
  elapsed?(pids: readonly number[]): Promise<string>;
}

/**
 * The `lsof` to run: the one on PATH, else where systems keep it. A service's PATH (launchd's
 * `EnvironmentVariables`, a systemd unit) often leaves out `/usr/sbin`, where macOS keeps it, and
 * without it no socket is seen: Codex's daemon channel is never found and messages are typed instead.
 */
export function lsofCommand(
  envPath: string = process.env.PATH ?? '',
  exists: (file: string) => boolean = fs.existsSync,
): string {
  for (const dir of [...envPath.split(path.delimiter).filter(Boolean), '/usr/sbin', '/usr/bin', '/sbin', '/bin']) {
    const file = path.join(dir, 'lsof');
    if (exists(file)) return file;
  }
  return 'lsof';
}

const TMUX_TIMEOUT_MS = 5_000;
const PS_TIMEOUT_MS = 10_000;

export const defaultTtyRunner: TtyRunner = {
  async tmux(args) {
    // `-u`: UTF-8 whatever the locale. A process launchd starts (`clawo serve`) has no LANG, and
    // tmux then prints a tab in a format as `_` (measured on 3.8) — every pane read as no agent's —
    // and takes typed non-ASCII text for something else.
    const r = await exec('tmux', ['-u', ...args], { timeoutMs: TMUX_TIMEOUT_MS });
    return r.code === 0 ? r.out : null;
  },
  async ps() {
    // -ww: never cut a command line to the terminal's width.
    const r = await exec('ps', ['-ww', '-A', '-o', 'pid=,ppid=,comm=,args='], {
      timeoutMs: PS_TIMEOUT_MS,
      maxCaptureBytes: 16 * 1024 * 1024,
    });
    // A sandbox that forbids listing processes (Codex's workspace-write on macOS) leaves no way to tell who runs this.
    if (!r.out.trim() && /operation not permitted|not permitted/i.test(r.err ?? '')) {
      throw new Error(
        'clawo msg cannot tell which agent runs it from inside a sandbox (listing processes is not permitted): run it outside the sandbox, or start the agent without one',
      );
    }
    return r.out;
  },
  exists: (file) => fs.existsSync(file),
  alive: (pid) => pidAlive(pid),
  async unixSockets(pids) {
    const r = await exec(lsofCommand(), ['-nP', '-U', '-a', '-p', pids.join(','), '-F', 'pfdn'], {
      timeoutMs: PS_TIMEOUT_MS,
      maxCaptureBytes: 4 * 1024 * 1024,
    });
    return r.out;
  },
  async elapsed(pids) {
    const r = await exec('ps', ['-o', 'pid=,etime=', '-p', pids.join(',')], { timeoutMs: PS_TIMEOUT_MS });
    return r.out;
  },
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export const TTY_AGENTS: readonly TtyAgent[] = ['claude', 'agy', 'codex', 'grok'];

/** Where an interactive Claude Code listens for messages: `<dir>/<pid>.sock`. */
export const CC_SOCK_DIRS: readonly string[] = ['/tmp/cc-socks', '/private/tmp/cc-socks'];

// ─── Processes ──────────────────────────────────────────────────────────────

export interface PsEntry {
  ppid: number;
  /** The command's name (basename of `comm`). */
  comm: string;
  /** The whole command line. */
  args: string;
}

export type PsTable = Map<number, PsEntry>;

/** Parse `ps -A -o pid=,ppid=,comm=,args=` output. */
export function parsePsTable(out: string): PsTable {
  const t: PsTable = new Map();
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
    if (!m) continue;
    t.set(Number(m[1]), { ppid: Number(m[2]), comm: path.basename(m[3]), args: (m[4] ?? '').trimEnd() });
  }
  return t;
}

/** Every process: pid → parent, name, command line. */
export async function psTable(runner: TtyRunner = defaultTtyRunner): Promise<PsTable> {
  return parsePsTable(await runner.ps());
}

function childrenMap(t: PsTable): Map<number, number[]> {
  const m = new Map<number, number[]>();
  for (const [pid, { ppid }] of t) {
    const list = m.get(ppid);
    if (list) list.push(pid);
    else m.set(ppid, [pid]);
  }
  return m;
}

function asAgent(name: string): TtyAgent | undefined {
  if ((TTY_AGENTS as readonly string[]).includes(name)) return name as TtyAgent;
  if (name === 'agent-host' || /^agent-host-[\w.-]+/.test(name)) return 'grok';
  return undefined;
}

/**
 * Which agent a process is, by name. `comm` first; then the command line's
 * first word, because macOS cuts `comm` to 16 characters (a Codex started by
 * its full path shows as `/Users/someone/.`).
 */
export function agentNameOf(e: PsEntry | undefined): TtyAgent | undefined {
  if (!e) return undefined;
  return asAgent(e.comm) ?? asAgent(path.basename(e.args.split(/\s+/, 1)[0] ?? ''));
}

/** An interactive Claude Code's socket, by its pid. */
export function ccSocketOf(pid: number, runner: TtyRunner = defaultTtyRunner): string | undefined {
  for (const d of CC_SOCK_DIRS) {
    const p = path.join(d, `${pid}.sock`);
    if (runner.exists(p)) return p;
  }
  return undefined;
}

export interface AgentProcess {
  agent: TtyAgent;
  pid: number;
}

/**
 * The pane's own agent: the shallowest claude/agy/codex under the pane's
 * process (breadth first). A process with a Claude Code socket is `claude`
 * whatever its name. Undefined when the pane runs no agent.
 */
export function agentOf(
  panePid: number,
  table: PsTable,
  runner: TtyRunner = defaultTtyRunner,
): AgentProcess | undefined {
  const kids = childrenMap(table);
  const queue = [panePid];
  const seen = new Set<number>();
  while (queue.length) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    if (ccSocketOf(pid, runner)) return { agent: 'claude', pid };
    const agent = agentNameOf(table.get(pid));
    if (agent) return { agent, pid };
    queue.push(...[...(kids.get(pid) ?? [])].sort((a, b) => a - b));
  }
  return undefined;
}

/** Which tmux pane a process runs in, by walking up to a pane's own process. */
export async function paneOfPid(
  pid: number,
  table: PsTable,
  runner: TtyRunner = defaultTtyRunner,
): Promise<string | undefined> {
  const out = (await runner.tmux(['list-panes', '-a', '-F', '#{pane_id} #{pane_pid}'])) ?? '';
  const panes = new Map<number, string>();
  for (const line of out.split('\n')) {
    const [id, ppid] = line.trim().split(/\s+/);
    if (id && ppid && /^\d+$/.test(ppid)) panes.set(Number(ppid), id);
  }
  let p = pid;
  while (p && p > 1) {
    const pane = panes.get(p);
    if (pane) return pane;
    p = table.get(p)?.ppid ?? 0;
  }
  return undefined;
}

export interface PaneInfo {
  pane: string;
  panePid: number;
  /** The session tmux names for the pane (in a session group, possibly another member of the group). */
  session: string;
  /** The session group, when the session is in one: the name the group's sessions share. */
  group?: string;
  windowName: string;
  windowIndex: string;
  windowId: string;
  /** The window's name follows its running command (tmux's `automatic-rename`). */
  autoRename: boolean;
}

const PANE_FORMAT = [
  '#{pane_id}',
  '#{pane_pid}',
  '#{window_index}',
  '#{window_id}',
  '#{automatic-rename}',
  '#{session_group}',
  '#{session_name}',
  '#{window_name}',
].join('\t');

/**
 * A pane by tmux target. A `sess:win` whose window part names no window of the
 * session is refused: tmux quietly falls back to the session's current window,
 * and a message for a closed window would go to its neighbour.
 */
export async function paneInfo(target: string, runner: TtyRunner = defaultTtyRunner): Promise<PaneInfo | undefined> {
  const out = await runner.tmux(['display', '-p', '-t', target, PANE_FORMAT]);
  if (!out) return undefined;
  const parts = out.replace(/\n$/, '').split('\t');
  if (parts.length < 8 || !/^\d+$/.test(parts[1])) return undefined;
  const [pane, pid, windowIndex, windowId, auto, group, session] = parts;
  const windowName = parts.slice(7).join('\t');
  if (target.includes(':')) {
    const win = target.split(':').slice(1).join(':').split('.')[0];
    if (win && ![windowName, windowIndex, windowId].includes(win) && !/^[%!+\-{^$]/.test(win)) return undefined;
  }
  return {
    pane,
    panePid: Number(pid),
    session,
    ...(group ? { group } : {}),
    windowName,
    windowIndex,
    windowId,
    autoRename: auto === '1',
  };
}

const PRINT_FLAGS = new Set(['-p', '--print', '--prompt']);
/** Codex subcommands that run without a person: `codex exec` and the servers. */
const CODEX_ONE_SHOT = new Set(['exec', 'e', 'review', 'app-server', 'exec-server', 'mcp-server']);
/** Grok CLI subcommands that run non-interactively (`grok acp`, `grok export`, `grok usage`, etc.). */
const GROK_ONE_SHOT = new Set([
  'about',
  'acp',
  'agent',
  'agent-host',
  'ah',
  'automations',
  'bedrock',
  'clone',
  'cloud',
  'completions',
  'doctor',
  'du',
  'disk-usage',
  'env',
  'export',
  'generate-rule',
  'rule',
  'help',
  'inspect',
  'leader',
  'login',
  'logout',
  'mcp',
  'memory',
  'models',
  'plugin',
  'sessions',
  'setup',
  'team',
  'trace',
  'update',
  'usage',
  'version',
  'v',
  'whoami',
  'worker',
  'worktree',
  'wrap',
]);

/** An agent process run once for a prompt (`claude -p`, `agy --prompt=…`, `codex exec`, `grok -p` / `grok export`), not a conversation. */
export function isOneShot(agent: TtyAgent, args: string): boolean {
  const words = args.split(/\s+/).filter(Boolean);
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (
      w === '--' ||
      w === '--prompt-interactive' ||
      w.startsWith('--prompt-interactive=') ||
      (agent === 'agy' && w === '-i')
    ) {
      break;
    }
    if (PRINT_FLAGS.has(w) || w.startsWith('--prompt=') || w.startsWith('--print=')) return true;
  }
  if (agent === 'codex' && CODEX_ONE_SHOT.has(words[1] ?? '')) return true;
  return agent === 'grok' && GROK_ONE_SHOT.has(words[1] ?? '');
}

export interface MyAgent extends AgentProcess {
  pane: string;
  /** Found through the Codex app-server daemon that ran the process, by its thread. */
  viaCodexDaemon?: boolean;
}

/**
 * The local app-server daemon Codex's TUIs share (0.176+): `codex app-server … --managed-daemon`, and
 * the `app-server daemon …` process that keeps it. It runs every TUI's turns and hooks, so a hook's
 * ancestors lead to the TUI that started the daemon, not to its own; and that TUI's TMUX_PANE is what
 * the hook's environment says.
 */
export function isCodexDaemon(args: string): boolean {
  const words = args.split(/\s+/);
  const i = words.indexOf('app-server');
  return i >= 0 && (words.includes('--managed-daemon') || words[i + 1] === 'daemon');
}

/** The Codex daemon among a process's ancestors (the process included), when one ran it. */
export function codexDaemonOf(pid: number, table: PsTable): number | undefined {
  let p = pid;
  while (p && p > 1) {
    const e = table.get(p);
    if (!e) return undefined;
    if (agentNameOf(e) === 'codex' && isCodexDaemon(e.args)) return p;
    p = e.ppid;
  }
  return undefined;
}

export interface UnixSocket {
  pid: number;
  /** The socket's own address. */
  addr: string;
  /** A path it is bound to, or `->addr` of its peer. */
  name: string;
}

export function parseUnixSockets(out: string): UnixSocket[] {
  const socks: UnixSocket[] = [];
  let pid = 0;
  let cur: Partial<UnixSocket> | undefined;
  const flush = (): void => {
    if (cur?.addr && cur.name) socks.push({ pid, addr: cur.addr, name: cur.name });
    cur = undefined;
  };
  for (const line of out.split('\n')) {
    const tag = line[0];
    const v = line.slice(1);
    if (tag === 'p') {
      flush();
      pid = Number(v);
    } else if (tag === 'f') {
      flush();
      cur = {};
    } else if (cur && tag === 'd') cur.addr = v;
    else if (cur && tag === 'n') cur.name = v;
  }
  flush();
  return socks;
}

/** When a UUIDv7 (Codex's thread ids) was made, in milliseconds since the epoch; undefined for any other id. */
export function uuidV7Time(id: string): number | undefined {
  const m = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.exec(id);
  return m ? parseInt(m[1] + m[2], 16) : undefined;
}

/** `ps -o etime=` (`[[dd-]hh:]mm:ss`) in seconds; undefined when it is not that. */
export function parseEtime(s: string): number | undefined {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(s.trim());
  if (!m) return undefined;
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4]);
}

/**
 * How long before or after its TUI started a TUI's first thread is made: a TUI started with no thread
 * named makes one as it starts (0.179: under a second after the process). ps gives the start to the
 * second, hence the slack before it.
 */
const STARTUP_THREAD_BEFORE_MS = 2_000;
const STARTUP_THREAD_AFTER_MS = 15_000;

/**
 * Among `tuis`, the one TUI whose start `thread` was made at (`STARTUP_THREAD_*`), when exactly one
 * was: a TUI started with no thread named (`codex`, not `codex resume <id>`) is on the thread it made
 * as it started. Undefined when the id carries no time, the runner cannot tell how long processes
 * have run, or no TUI or more than one started then.
 */
async function codexTuiStartedOn(
  thread: string,
  tuis: readonly number[],
  runner: TtyRunner,
): Promise<number | undefined> {
  const made = uuidV7Time(thread);
  if (made === undefined || !tuis.length || !runner.elapsed) return undefined;
  const now = runner.now();
  const started: number[] = [];
  for (const line of (await runner.elapsed(tuis)).split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s*$/.exec(line);
    const secs = m ? parseEtime(m[2]) : undefined;
    if (!m || secs === undefined || !tuis.includes(Number(m[1]))) continue;
    const start = now - secs * 1000;
    if (made >= start - STARTUP_THREAD_BEFORE_MS && made <= start + 1000 + STARTUP_THREAD_AFTER_MS) {
      started.push(Number(m[1]));
    }
  }
  return started.length === 1 ? started[0] : undefined;
}

/**
 * The TUI a Codex daemon ran a hook for, by the hook's thread, with its pane: the one TUI connected to
 * the daemon when nothing else is, else the connected TUI started on that thread (`codex resume
 * <thread>`), or the TUI it was found in before (`knownTui`) while that one is still connected, or,
 * when every connection is a TUI's, the one TUI started with no thread named that made this thread as
 * it started (`codexTuiStartedOn`). Undefined when that cannot be told — another client on the daemon
 * (an IDE, a `codex exec`), or several TUIs none of which names the thread — so a message never goes
 * to another TUI's pane; it waits for its own agent to be idle instead.
 */
export async function codexDaemonClient(
  daemonPid: number,
  thread: string,
  table: PsTable,
  runner: TtyRunner = defaultTtyRunner,
  knownTui?: number,
): Promise<MyAgent | undefined> {
  const kids = childrenMap(table);
  const underDaemon = new Set<number>();
  const stack = [daemonPid];
  while (stack.length) {
    const p = stack.pop()!;
    if (underDaemon.has(p)) continue;
    underDaemon.add(p);
    stack.push(...(kids.get(p) ?? []));
  }
  const tuis = [...table.entries()]
    .filter(
      ([pid, e]) =>
        !underDaemon.has(pid) && agentNameOf(e) === 'codex' && !isOneShot('codex', e.args) && !isCodexDaemon(e.args),
    )
    .map(([pid]) => pid);
  if (!tuis.length) return undefined;
  const pids = [daemonPid, ...tuis];
  const socks = parseUnixSockets(
    await (runner.unixSockets ? runner.unixSockets(pids) : defaultTtyRunner.unixSockets!(pids)),
  );
  // The daemon's socket: the path most of its sockets are bound to, the listener and each connection.
  const byPath = new Map<string, UnixSocket[]>();
  for (const s of socks) {
    if (s.pid === daemonPid && s.name.startsWith('/')) byPath.set(s.name, [...(byPath.get(s.name) ?? []), s]);
  }
  const served = [...byPath.values()].sort((a, b) => b.length - a.length)[0] ?? [];
  if (served.length < 2) return undefined;
  const ends = new Set(served.map((s) => `->${s.addr}`));
  const clients = [...new Set(socks.filter((s) => s.pid !== daemonPid && ends.has(s.name)).map((s) => s.pid))];
  // One listener; every other socket on the path is a client's connection.
  const connections = served.length - 1;
  const onThread = clients.filter((pid) => table.get(pid)!.args.split(/\s+/).includes(thread));
  // The TUI the thread was found in before, while it is still connected: a thread stays in its TUI.
  const known = knownTui !== undefined && clients.includes(knownTui) ? knownTui : undefined;
  let tui =
    onThread.length === 1
      ? onThread[0]
      : (known ?? (clients.length === 1 && connections === 1 ? clients[0] : undefined));
  // Every connection a TUI's (no `codex exec` or IDE whose thread this may be): a TUI started on no
  // named thread is on the one it made as it started.
  if (tui === undefined && onThread.length === 0 && connections === clients.length) {
    const unnamed = clients.filter((pid) => {
      const words = table.get(pid)!.args.split(/\s+/);
      return !words.includes('resume') && !words.includes('fork');
    });
    tui = await codexTuiStartedOn(thread, unnamed, runner);
  }
  if (tui === undefined) return undefined;
  const pane = await paneOfPid(tui, table, runner);
  if (!pane) return undefined;
  const panePid = (await runner.tmux(['display', '-p', '-t', pane, '#{pane_pid}']))?.trim();
  if (!panePid || !/^\d+$/.test(panePid)) return undefined;
  const top = agentOf(Number(panePid), table, runner);
  if (top?.pid !== tui) return undefined;
  return { ...top, pane, viaCodexDaemon: true };
}

/**
 * The interactive agent a process runs under, and its pane: the topmost
 * agent among the process's ancestors, which must be its pane's own agent.
 * None when any agent above it runs one-shot (a `claude -p` run from inside a
 * conversation belongs to that run, not to the conversation people talk to),
 * or when no agent is above it. Under the Codex daemon, the TUI of `codexThread`
 * (`codexDaemonClient`), and none without it.
 */
export async function myAgentAndPane(
  table?: PsTable,
  opts: { pid?: number; runner?: TtyRunner; codexThread?: string; codexTui?: number } = {},
): Promise<MyAgent | undefined> {
  const runner = opts.runner ?? defaultTtyRunner;
  const t = table ?? (await psTable(runner));
  const seen: number[] = [];
  let pid = opts.pid ?? process.pid;
  while (pid && pid > 1) {
    const e = t.get(pid);
    if (!e) break;
    const agent = agentNameOf(e);
    if (agent === 'codex' && isCodexDaemon(e.args)) {
      // Run by the daemon Codex's TUIs share: its own TUI is found by the thread, when the caller knows it.
      return opts.codexThread ? codexDaemonClient(pid, opts.codexThread, t, runner, opts.codexTui) : undefined;
    }
    if (agent) {
      if (isOneShot(agent, e.args)) return undefined;
      seen.push(pid);
    }
    pid = e.ppid;
  }
  if (!seen.length) return undefined;
  const pane = await paneOfPid(seen[seen.length - 1], t, runner);
  if (!pane) return undefined;
  const panePid = (await runner.tmux(['display', '-p', '-t', pane, '#{pane_pid}']))?.trim();
  if (!panePid || !/^\d+$/.test(panePid)) return undefined;
  const top = agentOf(Number(panePid), t, runner);
  if (!top || !seen.includes(top.pid)) return undefined;
  return { ...top, pane };
}

// ─── The input box ──────────────────────────────────────────────────────────

// eslint-disable-next-line no-control-regex
const SGR = /\x1b\[([0-9;:]*)([A-Za-z])/g;
/** The caret that opens an input box: Claude Code ❯ (followed by a no-break space), Codex ›, Antigravity >, Grok │ ❯ … │. */
const CARET = /^\s*(?:│\s*)?(❯|›|>)(\s|$)/;
/** What an agent shows for a large paste instead of its text. */
const PASTE_PLACEHOLDER = /^\[Pasted(?:text|Content)[^\]]*\]$/;

function isSpace(ch: string): boolean {
  return /\s/.test(ch);
}

function plain(line: string): string {
  return line.replace(SGR, '');
}

interface Cell {
  ch: string;
  /** Drawn dim or dark grey: placeholder or suggestion text, not typed text. */
  faint: boolean;
}

/** The characters of one captured line (with escapes), each marked faint or not. */
function cells(line: string): Cell[] {
  let dim = false;
  let grey = false;
  const out: Cell[] = [];
  let pos = 0;
  const push = (s: string): void => {
    for (const ch of s) out.push({ ch, faint: dim || grey });
  };
  for (const m of line.matchAll(SGR)) {
    push(line.slice(pos, m.index));
    pos = m.index + m[0].length;
    if (m[2] !== 'm') continue;
    const ps = (m[1] || '0').split(/[;:]/).map((x) => (/^\d+$/.test(x) ? Number(x) : 0));
    for (let i = 0; i < ps.length; i++) {
      const c = ps[i];
      if (c === 0) {
        dim = false;
        grey = false;
      } else if (c === 2) dim = true;
      else if (c === 22) dim = false;
      else if (c === 90) grey = true;
      else if (c === 39 || (c >= 30 && c <= 37) || (c >= 91 && c <= 97)) grey = false;
      else if (c === 38 && i + 1 < ps.length) {
        if (ps[i + 1] === 5 && i + 2 < ps.length) {
          const n = ps[i + 2];
          grey = n === 8 || (n >= 237 && n <= 250);
          i += 2;
        } else if (ps[i + 1] === 2 && i + 4 < ps.length) {
          const [r, g, b] = ps.slice(i + 2, i + 5);
          const hi = Math.max(r, g, b);
          grey = hi - Math.min(r, g, b) <= 16 && hi >= 80 && hi <= 180;
          i += 4;
        }
      }
    }
  }
  push(line.slice(pos));
  return out;
}

/**
 * Where the input box is in a capture: from the last caret line down to the
 * first rule line (Claude Code, Antigravity), bottom frame border (Grok `╰───`), or blank line (Codex), exclusive.
 */
function boxRange(lines: string[]): { start: number; end: number; framed: boolean } | undefined {
  let start = -1;
  lines.forEach((l, i) => {
    if (CARET.test(plain(l))) start = i;
  });
  if (start < 0) return undefined;
  const framed = /^\s*│/.test(plain(lines[start]));
  let end = start + 1;
  while (end < lines.length) {
    const p = plain(lines[end]).trim();
    if (!p || p.startsWith('─') || p.startsWith('╰')) break;
    if (framed && !p.startsWith('│')) break;
    end++;
  }
  return { start, end, framed };
}

/** Strip Grok's left and right `│` border cells from a single framed box line. */
function stripFrameCells(cs: Cell[]): Cell[] {
  let left = 0;
  while (left < cs.length && isSpace(cs[left].ch)) left++;
  if (left < cs.length && cs[left].ch === '│') left++;
  let right = cs.length;
  while (right > left && isSpace(cs[right - 1].ch)) right--;
  if (right > left && cs[right - 1].ch === '│') right--;
  return cs.slice(left, right);
}

/** The box's characters, without the caret, without frame borders, and without whitespace. */
function boxCells(lines: string[], r: { start: number; end: number; framed: boolean }): Cell[] {
  const out: Cell[] = [];
  for (let j = r.start; j < r.end; j++) {
    let cs = cells(lines[j]);
    if (r.framed) cs = stripFrameCells(cs);
    if (j === r.start) {
      let k = 0;
      while (k < cs.length && isSpace(cs[k].ch)) k++;
      cs = cs.slice(k + 1);
    }
    for (const c of cs) if (!isSpace(c.ch)) out.push(c);
  }
  return out;
}

export type BoxState = 'empty' | 'draft' | 'nobox';

/**
 * What a captured screen (`capture-pane -p -e`) shows in its input box:
 * `empty` (nothing, or only faint placeholder text), `draft` (someone's text,
 * or a menu such as `❯ 1. Yes`), or `nobox` (no caret on screen: a busy redraw).
 */
export function boxStateOf(capture: string): BoxState {
  const lines = capture.split('\n');
  const r = boxRange(lines);
  if (!r) return 'nobox';
  return boxCells(lines, r).some((c) => !c.faint) ? 'draft' : 'empty';
}

async function capture(pane: string, runner: TtyRunner): Promise<string[] | null> {
  const out = await runner.tmux(['capture-pane', '-p', '-e', '-J', '-t', pane]);
  return out === null ? null : out.split('\n');
}

/** What the pane's input box holds now. */
export async function boxState(pane: string, runner: TtyRunner = defaultTtyRunner): Promise<BoxState> {
  const lines = await capture(pane, runner);
  return lines === null ? 'nobox' : boxStateOf(lines.join('\n'));
}

/**
 * Whether a captured screen shows the agent at work: agy's status line, a braille spinner at the
 * start of a line (`⣯  Running command... 6s`); Codex's and Claude Code's `esc to interrupt`.
 * Read beside the hooks' busy marker, so an agent with no hooks (started before they were
 * installed) and a long turn are seen as busy too.
 */
export function workingOnScreen(agent: string, capture: string): boolean {
  // eslint-disable-next-line no-control-regex -- the escape sequences of a captured screen
  const text = capture.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  if (agent === 'agy') return /^\s*[\u2801-\u28FF]\s+\S/mu.test(text);
  if (agent === 'grok') {
    if (/^\s*\d+\/\d+:select\s+│\s+Tab:next option\b/m.test(text)) return false;
    return /\bCtrl\+c:cancel\b/.test(text) || /^\s*[\u2801-\u28FF]\s+\S.*\[stop\]\s*$/mu.test(text);
  }
  return /esc to interrupt/i.test(text);
}

/** Whether the pane's agent shows it is at work now. */
export async function workingNow(pane: string, agent: string, runner: TtyRunner = defaultTtyRunner): Promise<boolean> {
  const lines = await capture(pane, runner);
  return lines !== null && workingOnScreen(agent, lines.join('\n'));
}

/**
 * An interactive Claude Code's own record of whether it is in a turn: `status` in
 * `~/.claude/sessions/<pid>.json` (`busy`, `shell` or `idle`). Undefined when it has none.
 */
export function claudeSessionStatus(pid: number, home = os.homedir()): 'busy' | 'idle' | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'sessions', `${pid}.json`), 'utf8')) as {
      status?: unknown;
    };
    if (raw.status === 'idle') return 'idle';
    if (raw.status === 'busy' || raw.status === 'shell') return 'busy';
    return undefined;
  } catch {
    return undefined;
  }
}

/** The latest input time (epoch seconds) of the tmux clients showing `pane`; 0 when none. */
async function lastKeyActivity(pane: string, runner: TtyRunner): Promise<number> {
  const out = (await runner.tmux(['list-clients', '-F', '#{pane_id}\t#{client_activity}'])) ?? '';
  let last = 0;
  for (const line of out.split('\n')) {
    const [p, act] = line.split('\t');
    if (p === pane && act && /^\d+$/.test(act.trim())) last = Math.max(last, Number(act.trim()));
  }
  return last;
}

/** No tmux client showing `pane` has had input in the last `secs` seconds. */
export async function keysQuiet(pane: string, secs = 8, runner: TtyRunner = defaultTtyRunner): Promise<boolean> {
  const last = await lastKeyActivity(pane, runner);
  return !last || runner.now() / 1000 - last >= secs;
}

// ─── Typing ─────────────────────────────────────────────────────────────────

/**
 * Text as one line of keys: newlines become spaces, and so does every other
 * control character — typed, a carriage return submits, a tab completes or
 * queues, an escape starts a key sequence.
 */
export function flattenForKeys(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n|[\u0000-\u001f\u007f-\u009f]/g, ' ');
}

function squeeze(s: string): string {
  return s.replace(/\s/g, '');
}

/** Our text (its tail: `needle`) is somewhere from the box down. */
function boxHas(lines: string[] | null, needle: string): boolean {
  if (!lines) return false;
  const r = boxRange(lines);
  if (!r) return false;
  const slice = r.framed
    ? lines.slice(r.start, r.end).map((l) => plain(l).replace(/^\s*│/, '').replace(/│\s*$/, ''))
    : lines.slice(r.start).map(plain);
  const region = squeeze(slice.join(''));
  return region.includes(needle) || region.includes('[Pastedtext') || region.includes('[PastedContent');
}

/**
 * The box holds our text and nothing else: all of it, its visible end (a long
 * text scrolled), or the placeholder an agent shows for a paste. Faint cells
 * are left out first (a suggestion drawn after the text), then counted (an
 * agent that draws the whole box dim).
 */
function boxHoldsOnly(lines: string[] | null, ours: string, needle: string): boolean {
  if (!lines) return false;
  const r = boxRange(lines);
  if (!r) return false;
  const cs = boxCells(lines, r);
  const ok = (s: string): boolean =>
    s === ours || (s.length >= needle.length && ours.endsWith(s)) || PASTE_PLACEHOLDER.test(s);
  return (
    ok(
      cs
        .filter((c) => !c.faint)
        .map((c) => c.ch)
        .join(''),
    ) || ok(cs.map((c) => c.ch).join(''))
  );
}

export type TypeResult = 'sent' | 'not-landed' | 'stuck' | 'aborted';

const LAND_TRIES = 12;
const LAND_WAIT_MS = 300;
const ENTER_TRIES = 8;
const ENTER_WAIT_MS = 600;

/**
 * Type `text` into the pane's input box and submit it. The text goes in as
 * one line, literally; it must be seen in the box before Enter is pressed, as
 * a key of its own, again until the text has left the box. Before each Enter
 * the box is looked at once more: if anything but our text is in it, or a key
 * was pressed in a client showing the pane since typing began, Enter is not
 * pressed and the result is `aborted` (our text stays where it is).
 *
 * `sent`: submitted. `not-landed`: never seen in the box. `stuck`: in the box,
 * but Enter did not take it out. `aborted`: someone else is at the box.
 */
export async function typeText(pane: string, text: string, runner: TtyRunner = defaultTtyRunner): Promise<TypeResult> {
  const flat = flattenForKeys(text);
  const ours = squeeze(flat);
  if (!ours) return 'not-landed';
  const needle = Array.from(ours).slice(-24).join('');
  const since = Math.floor(runner.now() / 1000);
  if (!boxHas(await capture(pane, runner), needle)) {
    await runner.tmux(['send-keys', '-t', pane, '-l', '--', flat]);
    let landed = false;
    for (let i = 0; i < LAND_TRIES && !landed; i++) {
      await runner.sleep(LAND_WAIT_MS);
      landed = boxHas(await capture(pane, runner), needle);
    }
    if (!landed) return 'not-landed';
  }
  for (let i = 0; i < ENTER_TRIES; i++) {
    const now = await capture(pane, runner);
    if (i > 0 && !boxHas(now, needle)) return 'sent';
    if (!boxHoldsOnly(now, ours, needle) || (await lastKeyActivity(pane, runner)) >= since) return 'aborted';
    await runner.tmux(['send-keys', '-t', pane, 'Enter']);
    await runner.sleep(ENTER_WAIT_MS);
    if (!boxHas(await capture(pane, runner), needle)) return 'sent';
  }
  return 'stuck';
}
