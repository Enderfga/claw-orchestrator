/**
 * Workspace turns: sessions that can write to the same workspace take turns.
 *
 * A workspace is one git work tree — the top level of the session's cwd,
 * realpath'd — or, outside git, the directory itself. Separate worktrees of a
 * repository are separate workspaces, so a council's members and a run in a
 * worktree of its own never wait for each other.
 *
 * A writing turn holds its workspace from just before it is dispatched until it
 * ends, however it ends. A turn that finds the workspace held waits, first come
 * first served, until no one holds it — unless it is a descendant of every
 * current holder: an orchestrated session's executor while the orchestrated send
 * runs, or a session started from inside a running turn, whose clawo process
 * inherits `CLAWO_WORKSPACE_LINEAGE` from the engine. Such a turn enters at once:
 * its ancestor's turn is waiting on it, and queueing it behind that turn would
 * leave each waiting on the other. A turn of a session that cannot write (see
 * `turnWritesWorkspace`) neither waits nor holds.
 *
 * Holds and the queue live in one small JSON file per workspace under the clawo
 * home, read and changed under the file lock, so every clawo process on the
 * machine takes part. A party whose process is gone — not running, started
 * under another boot, or a pid now running a process started at another time —
 * is dropped by the next process that looks, so a crash leaks no hold. Where the
 * directory cannot be written, the turns of this process still take turns among
 * themselves.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SESSION_EVENT } from './constants.js';
import type { Logger } from './logger.js';
import type { GoalSession, GoalSnapshot } from './kernel/nodes/goal.js';
import { withFileLock } from './kernel/file-lock.js';
import { atomicWriteJson, currentBootId, processAlive, processStartTime } from './kernel/store.js';
import type { CustomEngineConfig, SessionConfig } from './types.js';

export type WorkspaceLockPolicy = 'serialize' | 'off';
export const WORKSPACE_LOCK_POLICIES: readonly WorkspaceLockPolicy[] = ['serialize', 'off'];

/** How long a writing turn waits for its workspace before the send fails. */
export const DEFAULT_WORKSPACE_WAIT_MS = 60 * 60_000;

/** The ancestry of the session an engine process runs for, inherited by what it starts. */
export const LINEAGE_ENV = 'CLAWO_WORKSPACE_LINEAGE';

/** What a hold is for: a send's turn, an orchestrated send's rounds, an active goal, a rewind restoring files. */
export type HoldKind = 'turn' | 'orchestration' | 'goal' | 'rewind';

/** A party on another host, or under a host name since changed, is alive while it renews within this. */
const HOST_TTL_MS = 60_000;
const HEARTBEAT_MS = 15_000;
/**
 * Boot times computed from uptime agree to within a second or two; a reboot
 * moves them by far more. Compared only where a boot id is missing on a side.
 */
const BOOT_SLACK_S = 120;
const DEFAULT_POLL_MS = 500;
const MAX_LINEAGE = 32;

// ─── Which turns write ──────────────────────────────────────────────────────

/** Engines that run `permissionMode: 'plan'` as a mode that refuses writes. */
const PLAN_MODE_ENGINES = new Set(['claude', 'agy', 'grok', 'cursor', 'acp']);
/** Engines that run a plan send (`plan: true`) in that mode. */
const PLAN_SEND_ENGINES = new Set(['claude', 'grok', 'cursor']);
/** Engines that run `worktree` in a git worktree of the session's own. */
const OWN_WORKTREE_ENGINES = new Set(['claude', 'grok']);

export type WorkspaceConfig = Partial<
  Pick<SessionConfig, 'engine' | 'sandboxMode' | 'permissionMode' | 'customEngine' | 'worktree' | 'workspaceLock'>
>;

/**
 * Whether a turn of a session with this config can write to its workspace.
 *
 * Read-only is what the session's engine enforces, not what it was asked:
 * `sandboxMode: 'read-only'` (every engine holds it or refuses to start), or the
 * engine's plan mode where `permissionMode: 'plan'` reaches one — Claude Code,
 * Antigravity, Grok, Cursor, an ACP agent (whose write requests are refused), a
 * custom engine whose config maps `plan` to its CLI's permission flag
 * (`customPlanMode`). Codex, codex-app and OpenCode take no permission mode, so
 * there `plan` leaves the session writing. A plan send is read-only where it
 * runs in that mode: Claude Code, Grok, Cursor.
 */
export function turnWritesWorkspace(config: WorkspaceConfig, turn: { plan?: boolean } = {}): boolean {
  if (config.sandboxMode === 'read-only') return false;
  const engine = config.engine ?? 'claude';
  if (config.permissionMode === 'plan') {
    if (PLAN_MODE_ENGINES.has(engine)) return false;
    if (engine === 'custom' && typeof config.customEngine === 'object' && customPlanMode(config.customEngine)) {
      return false;
    }
  }
  if (turn.plan && PLAN_SEND_ENGINES.has(engine)) return false;
  return true;
}

/**
 * The value a custom engine's CLI takes for read-only work: its config's
 * `permissionModes.plan`, passed with `args.permissionMode`. Undefined when the
 * config lacks either, and the engine then cannot be held to reading. A
 * read-only custom session runs this value whatever its `permissionMode`.
 */
export function customPlanMode(engine: CustomEngineConfig | undefined): string | undefined {
  return engine?.args?.permissionMode ? engine.permissionModes?.plan || undefined : undefined;
}

/**
 * The workspace a session's turns are held to, or undefined when they need no
 * hold: the policy is off, or the session works in a worktree its engine made
 * for it alone (`worktree: true` on Claude Code or Grok). A named worktree is
 * shared by the sessions that name it, and is a workspace of its own.
 */
export function sessionWorkspace(config: WorkspaceConfig, workspace: string): string | undefined {
  if (config.workspaceLock === 'off') return undefined;
  const engine = config.engine ?? 'claude';
  const worktree = config.worktree;
  if (worktree && OWN_WORKTREE_ENGINES.has(engine)) {
    if (worktree === true || worktree === 'true') return undefined;
    return `${workspace}#worktree:${engine}:${worktree}`;
  }
  return workspace;
}

/** The policy a caller gave, or a clear refusal. */
export function normalizeWorkspaceLock(value: unknown): WorkspaceLockPolicy | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && (WORKSPACE_LOCK_POLICIES as readonly string[]).includes(value)) {
    return value as WorkspaceLockPolicy;
  }
  throw new Error(`workspaceLock must be one of ${WORKSPACE_LOCK_POLICIES.join(', ')}, got ${JSON.stringify(value)}`);
}

/** The wait limit a caller gave, or a clear refusal. */
export function normalizeWorkspaceWait(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`workspaceLockTimeoutMs must be a positive number of milliseconds, got ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * The workspace `cwd` belongs to: the top level of the git work tree it is in,
 * else the directory itself, realpath'd either way. The top level is found as
 * git finds it (`git rev-parse --show-toplevel`): the nearest directory upward
 * with a `.git` entry — a repository's directory, or the `gitdir:` file of a
 * linked worktree or a submodule. Read from the file system rather than by
 * running git, so a turn is not held back by a process start. A directory that
 * does not exist is its own workspace, by its resolved path.
 */
export function resolveWorkspace(cwd: string): string {
  const dir = path.resolve(cwd);
  let real: string;
  try {
    real = fs.realpathSync(dir);
  } catch {
    return dir;
  }
  for (let at = real; ; ) {
    if (isGitEntry(path.join(at, '.git'))) return at;
    const up = path.dirname(at);
    if (up === at) return real;
    at = up;
  }
}

function isGitEntry(entry: string): boolean {
  try {
    const st = fs.statSync(entry);
    if (st.isDirectory()) return fs.existsSync(path.join(entry, 'HEAD'));
    return st.isFile() && fs.readFileSync(entry, 'utf8').startsWith('gitdir:');
  } catch {
    return false;
  }
}

// ─── Lineage ────────────────────────────────────────────────────────────────

const lineage = new AsyncLocalStorage<readonly string[]>();

/** Run `fn` as work of the session whose ancestry is `chain`: engine processes it spawns inherit it. */
export function runInLineage<T>(chain: readonly string[], fn: () => T): T {
  return lineage.run(chain, fn);
}

/** The `CLAWO_WORKSPACE_LINEAGE` value for an engine process spawned now, if it runs for a session. */
export function lineageEnvValue(): string | undefined {
  const chain = lineage.getStore();
  return chain?.length ? JSON.stringify(chain) : undefined;
}

/** The ancestry this process was started under, from its environment. */
export function inheritedLineage(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env[LINEAGE_ENV];
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(0, MAX_LINEAGE);
  } catch {
    return [];
  }
}

// ─── Parties and their liveness ─────────────────────────────────────────────

interface Party {
  /** One hold, or one place in the queue; a ticket keeps its id when it becomes a hold. */
  id: string;
  /** The session, as `<instance>/<name>`: what a descendant's lineage names. */
  session: string;
  /** The session's name, for display. */
  name: string;
  pid: number;
  host: string;
  bootId?: string;
  /** Boot time in seconds since the epoch, from the uptime, on every platform. */
  bootTime?: number;
  pidStart?: string;
  at: string;
  renewedAt: string;
}

interface Holder extends Party {
  kind: HoldKind;
}

interface Ticket extends Party {
  /** The session first, then its ancestors. */
  chain: string[];
}

interface WorkspaceState {
  workspace: string;
  holders: Holder[];
  queue: Ticket[];
}

/** The parties of this process that are still holding or waiting, across every `WorkspaceLocks` in it. */
const LIVE = new Set<string>();

function bootTime(): number {
  return Math.round(Date.now() / 1000 - os.uptime());
}

const startCache = new Map<number, { value: string | undefined; at: number }>();

/**
 * When `pid` was started: `/proc` on Linux, `ps` elsewhere (in one locale and
 * time zone, so two processes read the same text). Undefined where neither tells.
 */
export function pidStart(pid: number): string | undefined {
  const proc = processStartTime(pid);
  if (proc !== undefined || process.platform === 'linux' || process.platform === 'win32') return proc;
  const cached = startCache.get(pid);
  if (cached && Date.now() - cached.at < 10_000) return cached.value;
  let value: string | undefined;
  try {
    value =
      execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 2_000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      }).trim() || undefined;
  } catch {
    value = undefined;
  }
  startCache.set(pid, { value, at: Date.now() });
  return value;
}

let ownStart: { value: string | undefined } | undefined;
function ownPidStart(): string | undefined {
  ownStart ??= { value: pidStart(process.pid) };
  return ownStart.value;
}

/** Whether a recorded party still stands for a live process. */
function partyAlive(p: Party, now: number): boolean {
  if (p.pid === process.pid && LIVE.has(p.id)) return true;
  if (p.host !== os.hostname()) {
    const age = now - Date.parse(p.renewedAt);
    return Number.isFinite(age) && age <= HOST_TTL_MS;
  }
  // The boot id where both sides have one: a boot time read from the uptime
  // also moves when the wall clock is stepped (NTP, a VM resumed), and a live
  // hold judged by it would be dropped.
  const boot = currentBootId();
  if (p.bootId && boot) {
    if (p.bootId !== boot) return false;
  } else if (typeof p.bootTime === 'number' && Math.abs(p.bootTime - bootTime()) > BOOT_SLACK_S) return false;
  // This process, but not one of its live parties: an earlier process that had this pid.
  if (p.pid === process.pid) return false;
  if (!processAlive(p.pid)) return false;
  if (p.pidStart) {
    const started = pidStart(p.pid);
    if (started !== undefined && started !== p.pidStart) return false;
  }
  return true;
}

function prune(state: WorkspaceState, now: number): void {
  state.holders = state.holders.filter((h) => partyAlive(h, now));
  state.queue = state.queue.filter((t) => partyAlive(t, now));
}

/**
 * Enter the workspace, or take (or keep) a place in its queue. A ticket enters
 * when every holder is its own session or an ancestor, or when no one holds the
 * workspace and no live ticket is ahead of it.
 */
function enter(
  state: WorkspaceState,
  ticket: Ticket,
  kind: HoldKind,
  now: number,
): { holder: Holder; nested: boolean } | undefined {
  prune(state, now);
  const at = new Date(now).toISOString();
  const mine = state.queue.findIndex((t) => t.id === ticket.id);
  const nested = state.holders.length > 0 && state.holders.every((h) => ticket.chain.includes(h.session));
  const first = state.holders.length === 0 && (mine === -1 ? state.queue.length === 0 : mine === 0);
  if (nested || first) {
    if (mine !== -1) state.queue.splice(mine, 1);
    const holder: Holder = { ...ticket, kind, at, renewedAt: at, host: os.hostname() };
    delete (holder as Partial<Ticket>).chain;
    state.holders.push(holder);
    return { holder, nested };
  }
  if (mine === -1) state.queue.push({ ...ticket, renewedAt: at });
  else state.queue[mine] = { ...state.queue[mine], renewedAt: at, host: os.hostname() };
  return undefined;
}

// ─── Where the state lives ──────────────────────────────────────────────────

type Update<T> = { ok: true; value: T } | { ok: false; error: string };

interface StateStore {
  readonly key: string;
  /** Run `fn` on the workspace's state with no one else changing it, and keep what it changed. */
  update<T>(workspace: string, fn: (state: WorkspaceState) => T): Update<T>;
  read(workspace: string): WorkspaceState | undefined;
}

function emptyState(workspace: string): WorkspaceState {
  return { workspace, holders: [], queue: [] };
}

function parseState(raw: unknown, workspace: string): WorkspaceState {
  if (!raw || typeof raw !== 'object') return emptyState(workspace);
  const r = raw as Partial<WorkspaceState>;
  return {
    workspace,
    holders: Array.isArray(r.holders) ? r.holders.filter(isParty) : [],
    queue: Array.isArray(r.queue) ? r.queue.filter((t): t is Ticket => isParty(t) && Array.isArray(t.chain)) : [],
  };
}

function isParty(p: unknown): p is Holder {
  const x = p as Partial<Party> | null;
  return !!x && typeof x.id === 'string' && typeof x.session === 'string' && typeof x.pid === 'number';
}

/** One JSON file per workspace, changed under the file lock. */
class FileStore implements StateStore {
  constructor(readonly key: string) {}

  private file(workspace: string): string {
    const digest = crypto.createHash('sha256').update(workspace).digest('hex').slice(0, 32);
    return path.join(this.key, `${digest}.json`);
  }

  read(workspace: string): WorkspaceState | undefined {
    try {
      return parseState(JSON.parse(fs.readFileSync(this.file(workspace), 'utf8')), workspace);
    } catch {
      return undefined;
    }
  }

  update<T>(workspace: string, fn: (state: WorkspaceState) => T): Update<T> {
    const file = this.file(workspace);
    try {
      const locked = withFileLock(
        `${file}.lock`,
        () => {
          const state = this.read(workspace) ?? emptyState(workspace);
          const value = fn(state);
          if (!state.holders.length && !state.queue.length) fs.rmSync(file, { force: true });
          else atomicWriteJson(file, state);
          return value;
        },
        { createParent: true },
      );
      return locked.ok ? locked : { ok: false, error: locked.error };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }
}

const MEMORY = new Map<string, WorkspaceState>();

/** This process alone, for a clawo home that cannot be written. */
class MemoryStore implements StateStore {
  readonly key = 'memory';

  read(workspace: string): WorkspaceState | undefined {
    const state = MEMORY.get(workspace);
    return state ? structuredClone(state) : undefined;
  }

  update<T>(workspace: string, fn: (state: WorkspaceState) => T): Update<T> {
    const state = MEMORY.get(workspace) ?? emptyState(workspace);
    const value = fn(state);
    if (!state.holders.length && !state.queue.length) MEMORY.delete(workspace);
    else MEMORY.set(workspace, state);
    return { ok: true, value };
  }
}

/** Waiters of this process, by store and workspace: told when a hold or a place in the queue goes. */
const WAKERS = new Map<string, Set<() => void>>();

function notify(store: StateStore, workspace: string): void {
  for (const wake of WAKERS.get(`${store.key}\0${workspace}`) ?? []) wake();
}

// ─── The locks ──────────────────────────────────────────────────────────────

export function defaultWorkspacesDir(): string {
  return process.env.CLAWO_WORKSPACES_DIR || path.join(os.homedir(), '.claw-orchestrator', 'workspaces');
}

/** A send refused because its workspace did not come free, or because the wait was called off. */
export class WorkspaceBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceBusyError';
  }
}

export interface WorkspaceHold {
  readonly workspace: string;
  /** How long the turn waited for the workspace. */
  readonly waitedMs: number;
  /** Entered under an ancestor's hold rather than on its own. */
  readonly nested: boolean;
  /** Idempotent. */
  release(): void;
}

export interface WorkspaceHolderInfo {
  session: string;
  kind: HoldKind;
  since: string;
  pid: number;
  /** A session of this process rather than of another clawo process. */
  local: boolean;
}

export interface WorkspaceLockStatus {
  workspace: string;
  holders: WorkspaceHolderInfo[];
  /** Turns waiting for the workspace, on this machine. */
  waiting: number;
  /** When this session's turn started waiting, when it is waiting. */
  waitingSince?: string;
}

export interface AcquireRequest {
  workspace: string;
  /** The session the hold is for. */
  name: string;
  /** The session's lineage, itself first (`WorkspaceLocks.sessionId`). */
  chain: readonly string[];
  kind: HoldKind;
  timeoutMs: number;
}

export interface WorkspaceLocksOptions {
  /** Where the state files live. Default: `CLAWO_WORKSPACES_DIR`, else `~/.claw-orchestrator/workspaces`. */
  dir?: string;
  /** The ancestry this process runs under. Default: from `CLAWO_WORKSPACE_LINEAGE`. */
  inherited?: readonly string[];
  /** How often a waiting turn looks again for a release by another process. */
  pollMs?: number;
  logger?: Logger;
}

interface HoldEntry {
  id: string;
  name: string;
  workspace: string;
  released: boolean;
}

interface Waiter {
  name: string;
  workspace: string;
  since: number;
  cancelled?: string;
  wake: () => void;
}

/** The workspace turns of one session manager. */
export class WorkspaceLocks {
  /** This manager among every clawo process: session names are unique only within one. */
  readonly instance = `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`;
  readonly inherited: readonly string[];
  private readonly pollMs: number;
  private readonly dir: string;
  private readonly logger?: Logger;
  private store?: StateStore;
  private readonly holds = new Map<string, Set<HoldEntry>>();
  private readonly waits = new Map<string, Set<Waiter>>();
  /** Parties whose removal could not be written yet, by id: workspace. */
  private readonly unwritten = new Map<string, string>();
  private heartbeat?: ReturnType<typeof setInterval>;
  private retry?: ReturnType<typeof setTimeout>;

  constructor(opts: WorkspaceLocksOptions = {}) {
    this.dir = opts.dir ?? defaultWorkspacesDir();
    this.inherited = opts.inherited ?? inheritedLineage();
    this.pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
    this.logger = opts.logger;
  }

  /** How a session of this manager is named in a lineage and in the state files. */
  sessionId(name: string): string {
    return `${this.instance}/${name}`;
  }

  private _store(): StateStore {
    if (this.store) return this.store;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.accessSync(this.dir, fs.constants.W_OK);
      this.store = new FileStore(this.dir);
    } catch (err) {
      this.logger?.warn(
        `[workspace-lock] ${this.dir} cannot be written (${(err as Error).message}); ` +
          'writing turns take turns within this process only',
      );
      this.store = new MemoryStore();
    }
    return this.store;
  }

  private _party(name: string): Party {
    const at = new Date().toISOString();
    return {
      id: crypto.randomUUID(),
      session: this.sessionId(name),
      name,
      pid: process.pid,
      host: os.hostname(),
      ...(currentBootId() ? { bootId: currentBootId() } : {}),
      bootTime: bootTime(),
      ...(ownPidStart() ? { pidStart: ownPidStart() } : {}),
      at,
      renewedAt: at,
    };
  }

  /**
   * Hold `workspace` for a turn of `name`, waiting for it first come first
   * served, or enter at once under a holder that is the session itself or an
   * ancestor. Throws `WorkspaceBusyError` when `timeoutMs` passes, or when the
   * wait is called off (`cancelWaits`, `releaseSession`).
   */
  async acquire(req: AcquireRequest): Promise<WorkspaceHold> {
    const store = this._store();
    const started = Date.now();
    const deadline = started + req.timeoutMs;
    const party = this._party(req.name);
    const ticket: Ticket = { ...party, chain: [...req.chain] };
    LIVE.add(ticket.id);
    const waiter: Waiter = { name: req.name, workspace: req.workspace, since: started, wake: () => {} };
    this._add(this.waits, req.name, waiter);
    const wakeKey = `${store.key}\0${req.workspace}`;
    let entered: { holder: Holder; nested: boolean } | undefined;
    let lastError: string | undefined;
    let queued = false;
    try {
      for (;;) {
        this._flushUnwritten();
        const r = store.update(req.workspace, (state) => enter(state, ticket, req.kind, Date.now()));
        if (r.ok && r.value) {
          entered = r.value;
          break;
        }
        if (!r.ok) lastError = r.error;
        queued = true;
        if (waiter.cancelled) throw new WorkspaceBusyError(waiter.cancelled);
        const left = deadline - Date.now();
        if (left <= 0) throw new WorkspaceBusyError(this._timeoutMessage(req, store, lastError));
        await new Promise<void>((resolve) => {
          let wakers = WAKERS.get(wakeKey);
          if (!wakers) WAKERS.set(wakeKey, (wakers = new Set()));
          const set = wakers;
          let fired = false;
          const done = (): void => {
            if (fired) return;
            fired = true;
            clearTimeout(timer);
            set.delete(done);
            if (!set.size && WAKERS.get(wakeKey) === set) WAKERS.delete(wakeKey);
            resolve();
          };
          const timer = setTimeout(done, Math.min(this.pollMs, left));
          set.add(done);
          waiter.wake = done;
        });
        if (waiter.cancelled) throw new WorkspaceBusyError(waiter.cancelled);
      }
    } finally {
      this._remove(this.waits, req.name, waiter);
      if (!entered) {
        LIVE.delete(ticket.id);
        this._drop(store, req.workspace, ticket.id);
      }
    }

    const entry: HoldEntry = { id: ticket.id, name: req.name, workspace: req.workspace, released: false };
    this._add(this.holds, req.name, entry);
    this._startHeartbeat();
    // A turn that entered on its first look did not wait, whatever the look cost.
    const waitedMs = queued ? Date.now() - started : 0;
    return {
      workspace: req.workspace,
      waitedMs,
      nested: entered.nested,
      release: () => this._release(entry),
    };
  }

  private _timeoutMessage(req: AcquireRequest, store: StateStore, lastError: string | undefined): string {
    const holders = this._holders(store, req.workspace);
    const who = holders.length
      ? holders
          .map(
            (h) =>
              `${h.local ? `session '${h.session}'` : `a session of process ${h.pid} ('${h.session}')`} (${h.kind} since ${h.since})`,
          )
          .join(', ')
      : lastError
        ? `its state could not be read (${lastError})`
        : 'turns ahead of this one';
    return (
      `Session '${req.name}' waited ${Math.round(req.timeoutMs / 1000)}s for workspace ${req.workspace}, held by ${who}. ` +
      'Writing sessions in one workspace take turns; give this session a worktree of its own, run it read-only, ' +
      "set workspaceLockTimeoutMs to wait longer, or workspaceLock 'off' to let it write alongside."
    );
  }

  /** Call off this session's waits; each throws `reason`. True when one was waiting. */
  cancelWaits(name: string, reason: string): boolean {
    const waiting = [...(this.waits.get(name) ?? [])];
    for (const w of waiting) {
      w.cancelled = reason;
      w.wake();
    }
    return waiting.length > 0;
  }

  /** The session is gone: its waits are called off and its holds released. */
  releaseSession(name: string): void {
    this.cancelWaits(name, `Session '${name}' was stopped while its turn waited for the workspace`);
    for (const entry of [...(this.holds.get(name) ?? [])]) this._release(entry);
  }

  /** Whether the session holds a workspace now. */
  holding(name: string): boolean {
    return (this.holds.get(name)?.size ?? 0) > 0;
  }

  /** Who holds `workspace` and how many wait for it; `name`'s own wait, when it is waiting. */
  status(workspace: string, name?: string): WorkspaceLockStatus {
    const store = this._store();
    const state = store.read(workspace);
    const now = Date.now();
    const waiting = name ? [...(this.waits.get(name) ?? [])].find((w) => w.workspace === workspace) : undefined;
    return {
      workspace,
      holders: this._holders(store, workspace, state),
      waiting: state ? state.queue.filter((t) => partyAlive(t, now)).length : 0,
      ...(waiting ? { waitingSince: new Date(waiting.since).toISOString() } : {}),
    };
  }

  private _holders(store: StateStore, workspace: string, state = store.read(workspace)): WorkspaceHolderInfo[] {
    const now = Date.now();
    return (state?.holders ?? [])
      .filter((h) => partyAlive(h, now))
      .map((h) => ({
        session: h.name,
        kind: h.kind,
        since: h.at,
        pid: h.pid,
        local: h.session.startsWith(`${this.instance}/`),
      }));
  }

  /** Release every hold and stop the heartbeat; for a manager shutting down. */
  dispose(): void {
    for (const name of [...this.holds.keys(), ...this.waits.keys()]) this.releaseSession(name);
    this._flushUnwritten();
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    if (this.retry) clearTimeout(this.retry);
    this.retry = undefined;
  }

  private _release(entry: HoldEntry): void {
    if (entry.released) return;
    entry.released = true;
    this._remove(this.holds, entry.name, entry);
    LIVE.delete(entry.id);
    this._drop(this._store(), entry.workspace, entry.id);
    if (!this.holds.size && this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
  }

  /** Take a party off the workspace's state, now or as soon as the state can be written. */
  private _drop(store: StateStore, workspace: string, id: string): void {
    const r = store.update(workspace, (state) => {
      state.holders = state.holders.filter((h) => h.id !== id);
      state.queue = state.queue.filter((t) => t.id !== id);
    });
    if (r.ok) {
      this.unwritten.delete(id);
      notify(store, workspace);
      return;
    }
    // Not lost while this process lives: a party of this process that is no
    // longer live is dropped by any of its own reads, and the retry writes it.
    this.unwritten.set(id, workspace);
    this.logger?.warn(`[workspace-lock] could not record a release for ${workspace} yet: ${r.error}`);
    this.retry ??= setTimeout(() => {
      this.retry = undefined;
      this._flushUnwritten();
    }, 1_000);
    this.retry.unref?.();
  }

  private _flushUnwritten(): void {
    for (const [id, workspace] of [...this.unwritten]) {
      this.unwritten.delete(id);
      this._drop(this._store(), workspace, id);
    }
  }

  /** Renew this manager's holds, for a reader on another host (or under a host name since changed). */
  private _startHeartbeat(): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      const store = this._store();
      const mine = new Map<string, Set<string>>();
      for (const entries of this.holds.values()) {
        for (const e of entries) {
          if (!mine.has(e.workspace)) mine.set(e.workspace, new Set());
          mine.get(e.workspace)!.add(e.id);
        }
      }
      for (const [workspace, ids] of mine) {
        store.update(workspace, (state) => {
          const at = new Date().toISOString();
          for (const h of state.holders) {
            if (ids.has(h.id)) {
              h.renewedAt = at;
              h.host = os.hostname();
            }
          }
        });
      }
      this._flushUnwritten();
    }, HEARTBEAT_MS);
    this.heartbeat.unref?.();
  }

  private _add<T>(map: Map<string, Set<T>>, name: string, item: T): void {
    let set = map.get(name);
    if (!set) map.set(name, (set = new Set()));
    set.add(item);
  }

  private _remove<T>(map: Map<string, Set<T>>, name: string, item: T): void {
    const set = map.get(name);
    if (!set) return;
    set.delete(item);
    if (!set.size) map.delete(name);
  }
}

// ─── Goals ──────────────────────────────────────────────────────────────────

/** Why an activation of a detached goal fails. */
const DETACHED_GOAL = 'the session behind this goal was stopped or replaced';

/**
 * A goal surface that holds the session's workspace while its goal is active.
 *
 * A goal's turns follow one another without passing through a send: the engine
 * starts each one itself (Codex's app-server, Claude Code's `/goal`) or
 * `TurnGoalSession` does. So the hold spans the goal's active stretch — taken
 * before the goal is set or resumed, and released once the goal is paused,
 * usage limited, out of budget, blocked, complete or cleared and no turn of it
 * is still running, or its session closes — rather than each turn, which clawo
 * cannot hold back.
 */
export class WorkspaceHeldGoal implements GoalSession {
  private hold?: WorkspaceHold;
  private taking?: Promise<WorkspaceHold | undefined>;
  /** Set by detach(): no longer the session's goal surface, so it holds nothing again. */
  private detached = false;
  /** Polls for the end of a turn that outlives its goal's active stretch. */
  private turnEnd?: ReturnType<typeof setInterval>;
  private readonly onGoal = (...args: unknown[]): void => this.reconcile(args[0] as GoalSnapshot | null);
  private readonly onClose = (): void => this.drop();
  /** Only where the inner surface has them: the goal node reads from that whether a steer taken is in a turn. */
  readonly undelivered?: () => readonly string[];
  readonly carrying?: () => readonly string[];

  constructor(
    readonly inner: GoalSession,
    /** The hold for an active stretch, or undefined when the session needs none. */
    private readonly take: () => Promise<WorkspaceHold | undefined>,
    /** Runs a call of the inner surface as work of the session, so the processes it spawns inherit its lineage. */
    private readonly scope: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn(),
  ) {
    if (inner.undelivered) this.undelivered = () => inner.undelivered!();
    if (inner.carrying) this.carrying = () => inner.carrying!();
    inner.on('goal:updated', this.onGoal);
    inner.on(SESSION_EVENT.CLOSE, this.onClose);
  }

  get codexThreadId(): string | undefined {
    return this.inner.codexThreadId;
  }
  get goal(): GoalSnapshot | null {
    return this.inner.goal;
  }
  get lastError(): GoalSession['lastError'] {
    return this.inner.lastError;
  }
  get turnActive(): boolean {
    return this.inner.turnActive;
  }
  /** Whether the goal holds its workspace now. */
  get holding(): boolean {
    return !!this.hold;
  }

  async setGoal(p: Parameters<GoalSession['setGoal']>[0]): Promise<GoalSnapshot> {
    const activates = p.status === 'active' || (p.objective !== undefined && p.status !== 'paused');
    const had = !!this.hold;
    if (activates) await this.ensureHold();
    try {
      const goal = await this.scope(() => this.inner.setGoal(p));
      this.reconcile(goal);
      return goal;
    } catch (err) {
      if (activates && !had) this.drop();
      throw err;
    }
  }

  async getGoal(): Promise<GoalSnapshot | null> {
    const goal = await this.inner.getGoal();
    this.reconcile(goal);
    return goal;
  }

  async clearGoal(): Promise<void> {
    try {
      await this.inner.clearGoal();
    } finally {
      this.drop();
    }
  }

  steer(text: string): Promise<{ steered: boolean }> {
    return this.scope(() => this.inner.steer(text));
  }

  interrupt(): Promise<{ interrupted: boolean }> {
    return this.inner.interrupt();
  }

  on(event: string, listener: (...args: unknown[]) => void): unknown {
    return this.inner.on(event, listener);
  }

  off(event: string, listener: (...args: unknown[]) => void): unknown {
    return this.inner.off(event, listener);
  }

  /**
   * Stop listening and let the workspace go. An activation still waiting for the
   * workspace lets go of the hold it then gets, and fails.
   */
  detach(): void {
    this.detached = true;
    this.inner.off('goal:updated', this.onGoal);
    this.inner.off(SESSION_EVENT.CLOSE, this.onClose);
    this.drop();
  }

  /** One hold, however many activations ask for it at once; none once detached. */
  private async ensureHold(): Promise<void> {
    if (this.detached) throw new Error(DETACHED_GOAL);
    this.stopWatchingTurn();
    if (this.hold) return;
    this.taking ??= this.take().finally(() => {
      this.taking = undefined;
    });
    const hold = await this.taking;
    if (this.detached) {
      // Detached while waiting: nothing listens to this goal any more, so nothing would let it go.
      hold?.release();
      throw new Error(DETACHED_GOAL);
    }
    if (hold && !this.hold) this.hold = hold;
    else if (hold && this.hold !== hold) hold.release();
  }

  private reconcile(goal: GoalSnapshot | null | undefined): void {
    if (goal && goal.status === 'active') return this.stopWatchingTurn();
    if (!this.hold) return;
    if (!this.inner.turnActive) return this.drop();
    // The goal stopped while a turn of it still runs: hold on until the turn ends.
    this.turnEnd ??= setInterval(() => {
      if (!this.inner.turnActive) this.drop();
    }, 500);
    this.turnEnd.unref?.();
  }

  private stopWatchingTurn(): void {
    if (this.turnEnd) clearInterval(this.turnEnd);
    this.turnEnd = undefined;
  }

  private drop(): void {
    this.stopWatchingTurn();
    const hold = this.hold;
    this.hold = undefined;
    hold?.release();
  }
}
