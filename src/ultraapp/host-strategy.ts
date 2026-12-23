/**
 * Host-spawn runtime strategy — runs the generated app as a regular Node
 * process on the host, no Docker. The natural default for personal /
 * internal-tool use; Docker is the opt-in mode for shared production
 * hosts where isolation matters.
 *
 * Mirrors the docker.ts shape (`build / run / stop / start / rm`) so the
 * deploy orchestrator and lifecycle helpers stay the same.
 *
 * State persistence:
 *   ~/.claw-orchestrator/host-procs.json keyed by container-name (we keep
 *   the term to match the rest of the API) → { pid, port, cwd, env, since, pidStart }.
 *   Survives orchestrator restarts: hostStart re-spawns from the saved
 *   metadata, hostStop kills the recorded pid + child group.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BuildResult, DockerRunResult, PsResult } from './docker.js';
import { portFree } from './deploy.js';
import { withoutServerCredential } from '../kernel/secrets.js';
import { pidStart } from '../workspace-lock.js';

const STATE_FILE = path.join(os.homedir(), '.claw-orchestrator', 'host-procs.json');

interface HostProcEntry {
  pid: number;
  port: number;
  cwd: string;
  env: Record<string, string>;
  since: string;
  /** The process's start as the system tells it, untouched by a clock step or a suspend. Absent in older records. */
  pidStart?: string;
}

function readState(): Record<string, HostProcEntry> {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as Record<string, HostProcEntry>;
  } catch {
    return {};
  }
}

function writeState(state: Record<string, HostProcEntry>): void {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Epoch ms of a start time given as Linux gives it: clock ticks since boot, 100 a second.
 * The system's uptime counts suspended time as those ticks do; a process's own uptime does not.
 */
export function linuxStartedAt(ticks: string, uptimeSec: number, now: number): number {
  return now - uptimeSec * 1000 + Number(ticks) * 10;
}

/** When `pid` was started, in epoch ms; undefined where the system does not tell. */
function startedAt(pid: number): number | undefined {
  const start = pidStart(pid);
  if (start === undefined) return undefined;
  const ms = process.platform === 'linux' ? linuxStartedAt(start, os.uptime(), Date.now()) : Date.parse(`${start} UTC`);
  return Number.isNaN(ms) ? undefined : ms;
}

/** Start times are read to the second or worked out from the uptime. */
const START_SLACK_MS = 2_000;

/**
 * Whether the recorded process is still the one running under its pid.
 *
 * Entries outlive their processes, across reboots too, and the pid may since have
 * been given to something else. A record without `pidStart` is judged by `since`,
 * written right after the spawn: a process that started later is not the app.
 */
function procState(entry: HostProcEntry): 'running' | 'gone' | 'unknown' {
  if (!isAlive(entry.pid)) return 'gone';
  const start = entry.pidStart ? pidStart(entry.pid) : undefined;
  if (start !== undefined) return start === entry.pidStart ? 'running' : 'gone';
  const started = startedAt(entry.pid);
  if (started === undefined) return isAlive(entry.pid) ? 'unknown' : 'gone';
  return started > Date.parse(entry.since) + START_SLACK_MS ? 'gone' : 'running';
}

/**
 * The record under `name`, or why it cannot be acted on.
 *
 * Names come from the app name and version, so runs sharing an app name could
 * replace each other's record. With `port`, the port the caller's version was
 * deployed on, a record another run left is refused.
 */
function findEntry(name: string, port?: number): { entry: HostProcEntry } | { error: string } {
  const entry = readState()[name];
  if (!entry) return { error: `no host proc named ${name}` };
  if (port !== undefined && entry.port !== port) {
    return { error: `host proc ${name} belongs to another deploy, on port ${entry.port}` };
  }
  return { entry };
}

export interface HostBuildArgs {
  tag: string;
  cwd: string;
  buildArgs?: Record<string, string>;
}

/**
 * Host build = `npm install` + `npm run build` (if a build script exists).
 * No isolation; we mutate the worktree directly. The "tag" is metadata only
 * — host-mode doesn't have container images.
 */
export async function hostBuild(args: HostBuildArgs): Promise<BuildResult> {
  if (!fs.existsSync(path.join(args.cwd, 'package.json'))) {
    return { ok: false, error: `no package.json at ${args.cwd}` };
  }
  const install = await runCmd('npm', ['install'], { cwd: args.cwd, env: args.buildArgs });
  if (!install.ok) return { ok: false, error: `npm install failed: ${install.stderr.slice(0, 500)}` };

  // Only run build if the script exists.
  const pkg = JSON.parse(fs.readFileSync(path.join(args.cwd, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  if (pkg.scripts?.build) {
    const build = await runCmd('npm', ['run', 'build'], { cwd: args.cwd, env: args.buildArgs });
    if (!build.ok) return { ok: false, error: `npm run build failed: ${build.stderr.slice(0, 500)}` };
  }
  return { ok: true, imageId: `host:${args.tag}` };
}

export interface HostRunArgs {
  image: string; // for host mode: the cwd of the codebase to run
  name: string;
  hostPort: number;
  env: Record<string, string>;
  // volumes: ignored in host mode (we run in-place)
  volumes?: Record<string, string>;
}

/**
 * Host run = spawn `npm start` (or `node server.js` fallback) detached, with
 * PORT + caller env. Records pid in host-procs.json keyed by name.
 */
export async function hostRun(args: HostRunArgs): Promise<DockerRunResult> {
  // image arg is repurposed to mean "cwd of the codebase" in host mode. The
  // caller (deploy orchestrator) passes `tag` as image; we accept either
  // a tag (which we look up — but we don't have a registry, so we expect
  // the caller passes the cwd directly via image).
  // NOTE: deploy.ts currently passes `tag` not `cwd`. We need the cwd
  // separately — passed via env.HOST_CWD as a contract for host mode.
  const cwd = args.env.HOST_CWD || args.image;
  if (!fs.existsSync(path.join(cwd, 'package.json'))) {
    return { ok: false, error: `no package.json at ${cwd}` };
  }
  // Strip the contract env keys from what gets exported to the child, and the
  // server's credential: the generated app is code the agents wrote.
  const childEnv = withoutServerCredential({ ...process.env, ...args.env }) as Record<string, string>;
  delete childEnv.HOST_CWD;
  childEnv.PORT = String(args.hostPort);

  const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
    main?: string;
  };
  let cmd: string;
  let cmdArgs: string[];
  if (pkg.scripts?.start) {
    cmd = 'npm';
    cmdArgs = ['start'];
  } else if (pkg.main) {
    cmd = 'node';
    cmdArgs = [pkg.main];
  } else {
    return { ok: false, error: 'no scripts.start and no main entry in package.json' };
  }

  const child = spawn(cmd, cmdArgs, {
    cwd,
    env: childEnv,
    detached: true,
    stdio: 'ignore',
  });
  // A failed spawn (npm or node not on PATH, the directory gone) reports on a
  // later tick as 'error', which with no listener would end the server; wait
  // for it or for 'spawn' before recording anything.
  const failed = await new Promise<Error | undefined>((resolve) => {
    child.once('spawn', () => resolve(undefined));
    child.once('error', resolve);
  });
  child.on('error', () => {
    /* the app is detached and on its own; later errors are not the server's */
  });
  if (failed) return { ok: false, error: `could not start ${cmd}: ${failed.message}` };
  child.unref();
  const pid = child.pid;
  if (typeof pid !== 'number') {
    return { ok: false, error: 'spawn returned no pid' };
  }

  const state = readState();
  state[args.name] = {
    pid,
    port: args.hostPort,
    cwd,
    env: args.env,
    since: new Date().toISOString(),
    pidStart: pidStart(pid),
  };
  writeState(state);
  return { ok: true, containerName: args.name };
}

/** A live pid whose start time cannot be read is neither signalled nor replaced. */
const unverified = (name: string, pid: number) => ({
  ok: false,
  error: `cannot tell whether pid ${pid} is still ${name}: its start time could not be read`,
});

export async function hostStop(name: string, port?: number): Promise<{ ok: boolean; error?: string }> {
  const found = findEntry(name, port);
  if ('error' in found) return { ok: false, error: found.error };
  const { entry } = found;
  const proc = procState(entry);
  if (proc === 'unknown') return unverified(name, entry.pid);
  if (proc === 'running') {
    try {
      // Kill the process group (child + grandchildren via npm)
      process.kill(-entry.pid, 'SIGTERM');
    } catch {
      try {
        process.kill(entry.pid, 'SIGTERM');
      } catch {
        /* already dead */
      }
    }
    // Give it a beat then SIGKILL if still alive
    await new Promise((r) => setTimeout(r, 250));
    if (isAlive(entry.pid)) {
      try {
        process.kill(-entry.pid, 'SIGKILL');
      } catch {
        try {
          process.kill(entry.pid, 'SIGKILL');
        } catch {
          /* already dead */
        }
      }
    }
  }
  return { ok: true };
}

export async function hostStart(name: string, port?: number): Promise<{ ok: boolean; error?: string }> {
  const found = findEntry(name, port);
  if ('error' in found) return { ok: false, error: found.error };
  const { entry } = found;
  const proc = procState(entry);
  if (proc === 'unknown') return unverified(name, entry.pid);
  if (proc === 'running') return { ok: true };
  // With the port held by something else, the app would exit at once and its URL
  // serve the other process. A moment is given to an app that is still stopping.
  for (let tries = 0; !(await portFree(entry.port)); tries++) {
    if (tries === 10) return { ok: false, error: `port ${entry.port} of ${name} is in use by another process` };
    await new Promise((r) => setTimeout(r, 200));
  }
  // Re-spawn using saved metadata
  const r = await hostRun({
    image: entry.cwd,
    name,
    hostPort: entry.port,
    env: { ...entry.env, HOST_CWD: entry.cwd },
  });
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

export async function hostRm(name: string, port?: number): Promise<{ ok: boolean; error?: string }> {
  const stopped = await hostStop(name, port);
  const state = readState();
  // The record stays while its process may still be running.
  if (!stopped.ok && state[name]) return stopped;
  delete state[name];
  writeState(state);
  return { ok: true };
}

/** Stub matching dockerRmi — host mode has no images, so this is a no-op. */
export async function hostRmi(_tag: string): Promise<{ ok: boolean; error?: string }> {
  return { ok: true };
}

export async function hostPs(): Promise<PsResult> {
  const state = readState();
  const containers = Object.entries(state).map(([name, entry]) => ({
    name,
    state: procState(entry) === 'gone' ? 'exited' : 'running',
    ports: `${entry.port}->${entry.port}`,
  }));
  return { containers };
}

interface CmdResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function runCmd(cmd: string, args: string[], opts: { cwd: string; env?: Record<string, string> }): Promise<CmdResult> {
  return new Promise((resolve) => {
    const child: ChildProcess = spawn(cmd, args, {
      cwd: opts.cwd,
      // `npm install` and `npm run build` run the generated app's lifecycle
      // scripts, code the agents wrote: never with the server's credential.
      env: withoutServerCredential({ ...process.env, ...(opts.env ?? {}) }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('close', (code) => resolve({ ok: code === 0, stdout, stderr }));
    child.on('error', (e) => resolve({ ok: false, stdout, stderr: stderr + e.message }));
  });
}
