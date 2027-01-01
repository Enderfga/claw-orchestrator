/**
 * Provenance — which clawo and which engine CLI a ledger row ran on.
 *
 * A row's numbers mean little without the versions behind them: an engine
 * release changes prompts, tools, pricing paths and how usage is reported.
 * Every run-ledger row and every workflow outcome row carries `clawoVersion`
 * (this package's version) and the `engineVersion` the turn ran on.
 *
 * An engine's version is what its CLI's `--version` prints, cached until the
 * executable changes: a server runs on through upgrades of the CLIs it starts.
 * The read is started when a session is created, so a row written when its turn
 * ends finds it ready. An executable whose `--version` fails, or prints nothing that
 * reads as a version, leaves the field absent rather than guessed.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execEngine } from './engine-spawn.js';
import { resolveAcpAgent, resolveCustomEngine } from './engine-presets.js';
import type { EngineType, ISession, SessionConfig } from './types.js';

/** How long one `--version` may take. */
const VERSION_READ_TIMEOUT_MS = 15_000;

/**
 * The version of this code: what the build wrote beside it (`dist/version.json`), else, from source, the package.json
 * above it; `unknown` when neither can be read. A linked checkout whose package.json has moved on while its `dist` has
 * not still runs, and names, the version that was built.
 */
function readClawoVersion(): string {
  let version = 'unknown';
  try {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    const built = path.join(dir, '..', 'version.json');
    if (path.basename(dir) === 'src' && fs.existsSync(built)) {
      const { version: v } = JSON.parse(fs.readFileSync(built, 'utf8')) as { version?: unknown };
      if (typeof v === 'string' && v) return v;
    }
    for (let i = 0; i < 6; i++) {
      const file = path.join(dir, 'package.json');
      if (fs.existsSync(file)) {
        const pkg = JSON.parse(fs.readFileSync(file, 'utf8')) as { name?: string; version?: string };
        if (pkg.name === '@enderfga/claw-orchestrator' && pkg.version) {
          version = pkg.version;
          break;
        }
      }
      dir = path.dirname(dir);
    }
  } catch {
    // An unreadable package.json leaves `unknown`.
  }
  return version;
}

/**
 * Read once, as the module loads: the version of the code this process runs. A process that keeps running while the
 * package is updated on disk (an npm-linked checkout rebuilt under a long-lived server) still names the code it
 * loaded, not the version on disk when it first writes a ledger row.
 */
const LOADED_CLAWO_VERSION = readClawoVersion();

/** The version of the code this process runs: this package's version as it loaded; `unknown` when unreadable. */
export function clawoVersion(): string {
  return LOADED_CLAWO_VERSION;
}

/**
 * The version in a CLI's `--version` output: the first dotted number, with a
 * pre-release or build suffix (`2026.11.22-e9042b2`). `claude` prints
 * `2.1.332 (Claude Code)`, `codex` `codex-cli 0.172.0`, `opencode` `opencode v2.4.2`.
 */
export function parseCliVersion(output: string): string | undefined {
  const m = output.match(/(?:^|[\s(v])(\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z][0-9A-Za-z.]*)?)/);
  return m ? m[1] : undefined;
}

/** One `--version` read: of the file `command` was then. */
export interface EngineVersionRead {
  readonly command: string;
  /** The executable's real path, size and modification time; empty when it was not found. */
  readonly file: string;
  readonly promise: Promise<string | undefined>;
  /** What it printed, once `done`; undefined when that was no version. */
  value?: string;
  done: boolean;
}

/** The last read of each command. */
const versions = new Map<string, EngineVersionRead>();
/** The version last read for each engine, for a row that knows its engine but not its executable. */
const byEngine = new Map<EngineType, string>();

/** What tells one installed version of `command` from the next without running it. */
function executableFile(command: string): string {
  const dirs = /[\\/]/.test(command) ? [''] : (process.env.PATH ?? '').split(path.delimiter);
  for (const dir of dirs) {
    try {
      const file = fs.realpathSync(path.join(dir, command));
      const st = fs.statSync(file);
      if (st.isFile()) return `${file} ${st.size} ${st.mtimeMs}`;
    } catch {
      // Not in this directory.
    }
  }
  return '';
}

/** The read of `command` as it is installed now: the last one while the executable is the same file. */
function readVersion(command: string, engine?: EngineType, retry = false): EngineVersionRead {
  const file = executableFile(command);
  const last = versions.get(command);
  if (last && last.file === file && !(retry && last.done && last.value === undefined)) return last;
  const read: EngineVersionRead = {
    command,
    file,
    done: false,
    promise: execEngine(command, ['--version'], { timeout: VERSION_READ_TIMEOUT_MS }).then(
      (r) => parseCliVersion(`${r.stdout}\n${r.stderr}`),
      () => undefined,
    ),
  };
  read.promise.then((v) => {
    read.value = v;
    read.done = true;
    if (v && engine) byEngine.set(engine, v);
  });
  versions.set(command, read);
  return read;
}

/**
 * The executable whose `--version` names the engine a session runs, or
 * undefined when there is none to ask: a custom engine or an ACP agent given
 * inline (an arbitrary command, which may not take `--version`), or a session
 * whose wrapper does not say what it runs.
 */
export function versionCommandOf(session: ISession, engine: EngineType, config: SessionConfig): string | undefined {
  if (engine === 'custom') {
    if (typeof config.customEngine !== 'string') return undefined;
    const preset = resolveCustomEngine(config.customEngine);
    if (!preset) return undefined;
    return (preset.binEnv && process.env[preset.binEnv]) || preset.bin;
  }
  if (engine === 'acp') {
    if (typeof config.acpAgent !== 'string') return undefined;
    const agent = resolveAcpAgent(config.acpAgent);
    if (!agent) return undefined;
    return (agent.commandEnv && process.env[agent.commandEnv]) || agent.command;
  }
  return session.engineBinary;
}

/**
 * Read `command`'s version for a session starting now: read again when the executable is another
 * file than at the last read, or that read failed. The session keeps the read, so a process that
 * runs on through an upgrade is still named by the version it was launched with.
 */
export function readEngineVersion(command: string | undefined, engine?: EngineType): EngineVersionRead | undefined {
  return command ? readVersion(command, engine, true) : undefined;
}

/** `readEngineVersion`, for its answer alone. */
export function noteEngineVersion(command: string | undefined, engine?: EngineType): Promise<string | undefined> {
  return readEngineVersion(command, engine)?.promise ?? Promise.resolve(undefined);
}

/**
 * The read for a turn that starts a process of its own: `read`, or a new one when the executable
 * has changed since. A read that failed is not tried again for every turn.
 */
export function engineVersionNow(read: EngineVersionRead, engine?: EngineType): EngineVersionRead {
  return read.file === executableFile(read.command) ? read : readVersion(read.command, engine);
}

/** Whether `command`, as installed now, is known to be at least `major.minor`; false while its version is not read. */
export function isAtLeast(command: string, major: number, minor: number): boolean {
  const last = versions.get(command);
  if (!last?.value || last.file !== executableFile(command)) return false;
  const [a, b] = last.value.split('.').map(Number);
  return a > major || (a === major && b >= minor);
}

/** The version read last for `engine` in this process, whichever executable it came from. */
export function knownVersionOfEngine(engine: string): string | undefined {
  return byEngine.get(engine as EngineType);
}

/** Forget every version read (tests). */
export function resetEngineVersions(): void {
  versions.clear();
  byEngine.clear();
}
