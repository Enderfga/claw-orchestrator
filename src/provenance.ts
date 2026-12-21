/**
 * Provenance — which clawo and which engine CLI a ledger row ran on.
 *
 * A row's numbers mean little without the versions behind them: an engine
 * release changes prompts, tools, pricing paths and how usage is reported.
 * Every run-ledger row and every workflow outcome row carries `clawoVersion`
 * (this package's version) and the `engineVersion` the turn ran on.
 *
 * An engine's version is what its CLI's `--version` prints, read once per
 * executable per process and cached. The read is started when a session is
 * created, so a row written when its turn ends finds it ready; a row never
 * waits for it. An executable whose `--version` fails, or prints nothing that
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

/** This package's version, from its package.json; `unknown` when it cannot be read. */
function readClawoVersion(): string {
  let version = 'unknown';
  try {
    let dir = path.dirname(fileURLToPath(import.meta.url));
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

type VersionEntry = { promise: Promise<string | undefined>; value?: string; done: boolean };

const versions = new Map<string, VersionEntry>();
/** The version last read for each engine, for a row that knows its engine but not its executable. */
const byEngine = new Map<EngineType, string>();

function readVersion(command: string, engine?: EngineType): VersionEntry {
  let entry = versions.get(command);
  if (entry) return entry;
  const created: VersionEntry = { done: false, promise: Promise.resolve(undefined) };
  created.promise = execEngine(command, ['--version'], { timeout: VERSION_READ_TIMEOUT_MS }).then(
    (r) => parseCliVersion(`${r.stdout}\n${r.stderr}`),
    () => undefined,
  );
  created.promise.then((v) => {
    created.value = v;
    created.done = true;
    if (v && engine) byEngine.set(engine, v);
  });
  entry = created;
  versions.set(command, entry);
  return entry;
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

/** Start reading `command`'s version, once per process; later calls return the same read. */
export function noteEngineVersion(command: string | undefined, engine?: EngineType): Promise<string | undefined> {
  if (!command) return Promise.resolve(undefined);
  return readVersion(command, engine).promise;
}

/** `command`'s version when its read has finished, else undefined. Never starts a read. */
export function knownEngineVersion(command: string | undefined): string | undefined {
  if (!command) return undefined;
  return versions.get(command)?.value;
}

/** The read of `command`'s version while it is still running, else undefined. */
export function pendingEngineVersion(command: string | undefined): Promise<string | undefined> | undefined {
  if (!command) return undefined;
  const entry = versions.get(command);
  return entry && !entry.done ? entry.promise : undefined;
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
