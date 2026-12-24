/**
 * Engine process launcher — the one place engine CLIs get spawned.
 *
 * Why this module exists: on Windows, `node:child_process` spawn/execFile
 * cannot launch npm `.cmd` shims (`codex`, `opencode`). A bare name fails
 * with `spawn <bin> ENOENT` and an absolute path fails with `EINVAL`,
 * because only true PE executables run without a shell — while Claude
 * (`claude.exe`) and Antigravity (`agy.exe`) work fine. The `*_BIN` env
 * overrides (`CODEX_BIN`, `OPENCODE_BIN`, …) cannot fix this on their own:
 * resolution was never the problem, execution without a shell is.
 *
 * `shell: true` is deliberately NOT the fix: Node concatenates argv without
 * escaping (DEP0190), so a bin path with spaces breaks and metacharacters
 * (`&`, `%VAR%`, quotes) in prompts become injections. cross-spawn instead
 * resolves PATH/PATHEXT itself and escapes argv for `cmd.exe` only when the
 * target needs it; direct executables — and every non-Windows spawn — behave
 * exactly like `node:child_process`.
 *
 * Bins stay operator-controlled (config, env, PATH); argv is never
 * string-concatenated here, so no agent-controlled text reaches a shell.
 *
 * Known cmd.exe limits on the shim path (verified, see engine-spawn.test.ts):
 * arguments keep spaces, balanced quotes, `&|;%`, unicode and empty strings,
 * but cmd.exe cuts an argument at its first newline and an UNBALANCED double
 * quote derails the whole command line. Prompts therefore never travel on
 * argv to a batch target: codex and opencode read theirs from stdin. Any
 * other argument with a newline or an odd number of quotes is refused before
 * spawning, rather than delivered altered. Direct executables keep
 * byte-identical argv.
 */
import crossSpawn from 'cross-spawn';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, statSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { isAbsolute, join, resolve as resolvePath } from 'node:path';
import { execFileSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { withoutServerCredential } from './kernel/secrets.js';
import { LINEAGE_ENV, lineageEnvValue } from './workspace-lock.js';

/** Extensions CreateProcess runs directly — everything else needs cmd.exe. */
const DIRECT_EXEC_EXTS = new Set(['.exe', '.com']);
const BATCH_EXTS = new Set(['.cmd', '.bat']);

/** Lower-cased extension, '' when the name has none. */
function extOf(name: string): string {
  const i = name.lastIndexOf('.');
  const j = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
  return i > j ? name.slice(i).toLowerCase() : '';
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * True when `bin` will run through `cmd.exe` on Windows (npm `.cmd` shims,
 * extensionless shell shims, …) rather than launching directly. On other
 * platforms always false. `env`/`cwd` mirror what the child process will see,
 * so the verdict matches cross-spawn's own resolution.
 */
export function isWindowsBatchTarget(bin: string, env: NodeJS.ProcessEnv = process.env, cwd?: string): boolean {
  if (process.platform !== 'win32' || !bin) return false;
  const pathext = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.startsWith('.'));
  // An exact hit decides first: a real `.exe` next to a shim name wins.
  const dirs: string[] = [];
  if (/[\\/]/.test(bin)) {
    dirs.push(isAbsolute(bin) ? '' : typeof cwd === 'string' ? cwd : process.cwd());
  } else {
    const raw = env.PATH ?? env.Path ?? '';
    for (const d of raw.split(';')) {
      const dir = d.trim().replace(/^"|"$/g, '');
      if (dir) dirs.push(dir);
    }
  }
  for (const dir of dirs) {
    const base = dir ? join(dir, bin) : bin;
    const ordered = [base, ...pathext.map((e) => base + e)];
    for (const candidate of ordered) {
      const resolved = dir && !isAbsolute(candidate) ? resolvePath(candidate) : candidate;
      if (!isFile(dir ? resolved : candidate)) continue;
      const ext = extOf(candidate);
      if (!ext) return true; // extensionless shim: not directly executable
      if (DIRECT_EXEC_EXTS.has(ext)) return false;
      if (BATCH_EXTS.has(ext)) return true;
      return true; // .ps1, .js, … : cmd.exe cannot run them directly either
    }
  }
  return false; // unresolved: leave cross-spawn's own error path untouched
}

/**
 * Refuse argv that `cmd.exe` would change: it cuts an argument at a newline,
 * and an unbalanced double quote derails the rest of the line. Only batch
 * targets go through `cmd.exe`; direct executables are passed untouched.
 */
function prepareArgs(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string | undefined): string[] {
  if (!isWindowsBatchTarget(bin, env, cwd)) return args;
  const bad = args.find((a) => /[\r\n]/.test(a) || (a.split('"').length - 1) % 2 === 1);
  if (bad !== undefined) {
    throw new Error(
      `${bin} runs through cmd.exe, which cannot pass an argument containing a newline or an unbalanced ` +
        `double quote unchanged. Send such text on stdin instead (a custom engine can use persistent mode).`,
    );
  }
  return args;
}

/**
 * End an engine process and everything it started. On Windows `kill` ends only
 * the process it is given — for an npm shim that is `cmd.exe`, and the engine
 * under it keeps running — so `taskkill /T` takes the tree. It is synchronous
 * and bounded, so a hung taskkill cannot stall the event loop.
 */
export function killEngineTree(child: ChildProcess): void {
  // taskkill does not set `child.killed`, so record the request here.
  terminationRequested.add(child);
  try {
    if (process.platform === 'win32' && child.pid) {
      try {
        execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          timeout: 5_000,
          windowsHide: true,
        });
        return;
      } catch {
        /* fall through to a plain kill */
      }
    }
    signalEngineGroup(child, 'SIGTERM');
  } catch {
    // Already exited.
  }
}

/**
 * Signal an engine process and the processes it started. Off Windows an engine
 * runs in its own process group (`spawnEngine`), so the group gets the signal:
 * signalling the engine alone left the commands it was running — a test run, a
 * build, a dev server — going after its turn was stopped, still writing to the
 * tree. A process that is not a group leader gets the signal itself.
 */
export function signalEngineGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Not a group leader, or the group is gone: signal the process.
    }
  }
  child.kill(signal);
}

/**
 * SIGKILL what is left of a stopped engine's process group once the grace period is over. Not called off when
 * the engine closes: a command it was running can ignore the SIGTERM and outlive it.
 */
export function killEngineGroupLater(child: ChildProcess): void {
  const timer = setTimeout(() => {
    try {
      signalEngineGroup(child, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }, STOPPED_ENGINE_GRACE_MS);
  timer.unref?.();
}

/** How long an exited engine's output may take to be read to its end. */
const OUTPUT_DRAIN_MS = 500;
/** How long an error on an engine's pipes waits for the exit that explains it to be reported. */
export const EXIT_REPORT_MS = 2_000;

/**
 * Run `then` once what an engine that has exited printed last is read: the reason it gives may still be in the
 * pipe. Its `close` says so, unless a process it left behind holds the pipe open.
 */
export function afterLastOutput(child: ChildProcess, then: () => void): void {
  const done = (): void => {
    clearTimeout(timer);
    child.off('close', done);
    then();
  };
  const timer = setTimeout(done, OUTPUT_DRAIN_MS);
  child.once('close', done);
}

/** Engine processes told to stop, whether through `killEngineTree` or a direct `kill`. */
const terminationRequested = new WeakSet<ChildProcess>();

/**
 * Engine processes `spawnEngine` started, by pid, until each closes: what
 * `killEngineTreeOf` finds a session's process by, from the pid the session reports.
 */
const openEngines = new Map<number, ChildProcess>();

function trackOpen(child: ChildProcess): ChildProcess {
  const pid = child.pid;
  if (pid === undefined) return child;
  openEngines.set(pid, child);
  child.once('close', () => {
    if (openEngines.get(pid) === child) openEngines.delete(pid);
  });
  return child;
}

/**
 * End the process tree of the engine process `pid`, one `spawnEngine` started
 * and that has not closed: a turn asked to stop that is still running. A
 * process already told to stop gets SIGKILL, as `EngineProcessSet.settle`
 * gives it; any other, `killEngineTree`. False when no such process is open.
 */
export function killEngineTreeOf(pid: number): boolean {
  const child = openEngines.get(pid);
  if (!child) return false;
  if (child.killed || terminationRequested.has(child)) {
    try {
      signalEngineGroup(child, 'SIGKILL');
    } catch {
      // Already exited.
    }
  } else {
    killEngineTree(child);
  }
  return true;
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** How long a process told to stop gets before SIGKILL, and how long SIGKILL then gets. */
export const STOPPED_ENGINE_GRACE_MS = 5_000;
export const STOPPED_ENGINE_KILL_WAIT_MS = 2_000;

/**
 * The engine processes a one-shot session has started, until each one closes.
 *
 * A turn that times out asks its process to stop and rejects at once; the
 * process can keep running, and writing, after that. A session holding one
 * stays busy, and its next turn starts only once it has closed.
 */
export class EngineProcessSet {
  private readonly live = new Set<ChildProcess>();

  constructor(
    private readonly graceMs = STOPPED_ENGINE_GRACE_MS,
    private readonly killWaitMs = STOPPED_ENGINE_KILL_WAIT_MS,
  ) {}

  track(child: ChildProcess): void {
    if (hasExited(child) || this.live.has(child)) return;
    this.live.add(child);
    child.once('close', () => this.live.delete(child));
  }

  /** A process this session told to stop is still running. */
  get stopping(): boolean {
    for (const child of this.live) if (this.isStopping(child)) return true;
    return false;
  }

  /**
   * Wait for every process told to stop to close: SIGKILL one that outlives
   * the grace period, and throw if it still has not closed after that, so the
   * caller does not start a second engine beside it. A process that was never
   * told to stop is left alone.
   *
   * "Closed" means its output pipes closed too, so a process whose own
   * children still hold them counts as running. SIGKILL goes to the engine's
   * process group (`signalEngineGroup`; on Windows, to the process itself), so
   * it reaches the children still in that group; when one outside it keeps
   * running, the next turn fails here rather than starting beside it.
   */
  async settle(engine: string): Promise<void> {
    for (const child of [...this.live]) {
      if (!this.isStopping(child)) continue;
      if (await this.waitForClose(child, this.graceMs)) continue;
      try {
        signalEngineGroup(child, 'SIGKILL');
      } catch {
        // Already exited.
      }
      if (await this.waitForClose(child, this.killWaitMs)) continue;
      const pid = child.pid === undefined ? '' : ` ${child.pid}`;
      throw new Error(
        `${engine} process${pid} from a stopped turn has not exited; not starting another turn beside it`,
      );
    }
  }

  /** Stop every tracked process, for good: those not asked yet are asked now, and none outlives the grace period. */
  killAll(): void {
    for (const child of this.live) {
      if (!this.isStopping(child)) killEngineTree(child);
      killEngineGroupLater(child);
    }
  }

  private isStopping(child: ChildProcess): boolean {
    return child.killed || terminationRequested.has(child);
  }

  private waitForClose(child: ChildProcess, ms: number): Promise<boolean> {
    if (!this.live.has(child)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.off('close', onClose);
        resolve(false);
      }, ms);
      const onClose = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      child.once('close', onClose);
    });
  }
}

/**
 * What an engine process of a session is told about the session: its member name, forum and
 * endpoint (`CLAWO_MEMBER_*`), so a clawo it runs (`clawo msg`), its member MCP server and its
 * engine's hooks act as that session.
 */
const sessionEnv = new AsyncLocalStorage<Readonly<Record<string, string>>>();

/** Run `fn` as work of a session whose engine processes get `env` (`CLAWO_MEMBER_*`). */
export function runWithSessionEnv<T>(env: Readonly<Record<string, string>> | undefined, fn: () => T): T {
  return sessionEnv.run(env ?? {}, fn);
}

/** The variables that say which member a process acts for: never inherited, only given. */
export const MEMBER_ENV_PREFIX = 'CLAWO_MEMBER_';

/**
 * The environment an engine runs with: the given one (or the server's), minus the server's credential, PWD at
 * cwd, the lineage of the session it runs for (`CLAWO_WORKSPACE_LINEAGE`, src/workspace-lock.ts), that
 * session's member variables, and `CLAWO_HEADLESS=1`: it is an engine clawo runs, never an agent at a terminal.
 */
function engineEnv(base: NodeJS.ProcessEnv | undefined, cwd: string | undefined): NodeJS.ProcessEnv {
  const env = withoutServerCredential(base ?? process.env);
  // A member identity is given for the session the process runs for, never carried in from the
  // environment clawo itself was started in (an agent's own, say).
  for (const key of Object.keys(env)) if (key.startsWith(MEMBER_ENV_PREFIX)) delete env[key];
  Object.assign(env, sessionEnv.getStore() ?? {});
  env.CLAWO_HEADLESS = '1';
  // `cwd` moves the process but leaves the inherited PWD naming the parent's
  // directory, and some engines trust PWD: opencode resolves its project from
  // it, so a session started by a server ran in the server's directory.
  if (cwd) env.PWD = resolvePath(cwd);
  // The session this process runs for, so a clawo it starts knows whose turn it works in.
  const lineage = lineageEnvValue();
  if (lineage) env[LINEAGE_ENV] = lineage;
  return env;
}

/** The variable that names each engine's executable, by the name clawo runs without it. */
const BIN_VARIABLES: ReadonlyMap<string, string> = new Map([
  ['claude', 'CLAUDE_BIN'],
  ['codex', 'CODEX_BIN'],
  ['agy', 'AGY_BIN'],
  ['grok', 'GROK_BIN'],
  ['cursor-agent', 'CURSOR_BIN'],
  ['opencode', 'OPENCODE_BIN'],
  ['gemini', 'GEMINI_BIN'],
]);

/**
 * Have a spawn that fails say what is missing. Node reports ENOENT alike for a
 * command that is not on the PATH, a path that names no file and a working
 * directory that does not exist. This listener comes before the caller's, so
 * each wrapper reports the longer message, which still starts with Node's own.
 */
function explainSpawnFailure(child: ChildProcess, command: string, cwd: string | undefined): ChildProcess {
  child.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') return;
    if (cwd && !existsSync(cwd)) {
      err.message += `: the working directory ${cwd} does not exist`;
    } else if (/[\\/]/.test(command)) {
      if (!existsSync(resolvePath(cwd ?? '.', command))) err.message += `: there is no such file as ${command}`;
    } else {
      const variable = BIN_VARIABLES.get(command);
      err.message +=
        `: ${command} was not found on the PATH of the clawo process. Install it, or add its directory to ` +
        `that PATH${variable ? `, or set ${variable} to its path` : ''}`;
    }
  });
  return child;
}

const SPAWN_FAILURE_RE =
  /^spawn .+ (?:ENOENT|EACCES)(?:: (?:the working directory .+ does not exist|there is no such file as .+|.+ was not found on the PATH of the clawo process\. .+))?$/;

/**
 * Whether an error says that an engine's command could not be spawned at all: Node's message, with or without
 * what `explainSpawnFailure` adds, and nothing else. An engine's error output quotes the same of a tool or an
 * MCP server of its own.
 */
export function isSpawnFailure(message: string): boolean {
  return SPAWN_FAILURE_RE.test(message);
}

/**
 * Streaming spawn for engine CLIs. Same signature and return type as
 * `node:child_process` spawn, so call sites change by one import line.
 *
 * `launcher` is an argv prefix the engine runs under — `['sandbox.sh', 'task',
 * '0 1']` spawns `sandbox.sh task '0 1' codex app-server …`. It is the
 * caller's own command, at the trust level of a contract's command check. An
 * empty or absent launcher spawns the engine directly.
 */
export function spawnEngine(
  bin: string,
  args: string[],
  options: SpawnOptions & { launcher?: readonly string[] },
): ChildProcess {
  const { launcher, ...given } = options;
  // Its own process group off Windows, so stopping it stops what it started; see signalEngineGroup.
  const spawnOptions: SpawnOptions = { ...given, detached: given.detached ?? process.platform !== 'win32' };
  const cwd = typeof spawnOptions.cwd === 'string' ? spawnOptions.cwd : undefined;
  const env = engineEnv(spawnOptions.env, cwd);
  if (launcher && launcher.length > 0) {
    // The launcher is what gets spawned, so it decides whether this argv goes
    // through cmd.exe.
    const [head, ...rest] = launcher;
    const child = crossSpawn(head, prepareArgs(head, [...rest, bin, ...args], env, cwd), { ...spawnOptions, env });
    return trackOpen(explainSpawnFailure(child, head, cwd));
  }
  const child = crossSpawn(bin, prepareArgs(bin, args, env, cwd), { ...spawnOptions, env });
  return trackOpen(explainSpawnFailure(child, bin, cwd));
}

export interface ExecEngineOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** 0 (default) disables the timeout. */
  timeout?: number;
  /** stdout+stderr cap in bytes, execFile-style. */
  maxBuffer?: number;
}

export interface ExecEngineResult {
  stdout: string;
  stderr: string;
}

/**
 * execFile-style capture exec for engine CLIs (one-shot `codex` helpers).
 * Rejects like execFile does: spawn failure, timeout, non-zero exit and
 * maxBuffer overrun all throw, with `stdout`/`stderr`/`code` attached.
 */
export function execEngine(bin: string, args: string[], opts: ExecEngineOptions = {}): Promise<ExecEngineResult> {
  const { cwd, env, timeout = 0, maxBuffer = 32 * 1024 * 1024 } = opts;
  return new Promise<ExecEngineResult>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const fail = (message: string, code: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const err = new Error(message) as Error & {
        code: number | null;
        stdout: string;
        stderr: string;
      };
      err.code = code;
      err.stdout = stdout;
      err.stderr = stderr;
      reject(err);
    };

    let child: ChildProcess;
    try {
      const childEnv = engineEnv(env, cwd);
      child = crossSpawn(bin, prepareArgs(bin, args, childEnv, cwd), {
        cwd,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      explainSpawnFailure(child, bin, cwd);
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }

    if (timeout > 0) {
      timer = setTimeout(() => {
        killEngineTree(child);
        fail(`execEngine: timed out after ${timeout}ms: ${bin}`, null);
      }, timeout);
      if (typeof timer.unref === 'function') timer.unref();
    }

    // One per stream: a multi-byte character can be split across two chunks.
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    const onData = (chunk: Buffer, stream: 'out' | 'err'): void => {
      if (stream === 'out') stdout += outDecoder.write(chunk);
      else stderr += errDecoder.write(chunk);
      if (stdout.length + stderr.length > maxBuffer) {
        killEngineTree(child);
        fail(`execEngine: maxBuffer ${maxBuffer} bytes exceeded: ${bin}`, null);
      }
    };
    child.stdout?.on('data', (d: Buffer) => onData(d, 'out'));
    child.stderr?.on('data', (d: Buffer) => onData(d, 'err'));
    child.on('error', (e: Error) => fail(`execEngine: ${e.message}`, null));
    child.on('close', (code: number | null) => {
      if (settled) return;
      if (timer) clearTimeout(timer);
      stdout += outDecoder.end();
      stderr += errDecoder.end();
      if (code === 0) {
        settled = true;
        resolve({ stdout, stderr });
      } else {
        fail(`execEngine: ${bin} exited with code ${code}: ${stderr.trim().slice(0, 500)}`, code);
      }
    });
  });
}
