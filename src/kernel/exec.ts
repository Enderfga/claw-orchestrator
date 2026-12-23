/**
 * The one child-process wrapper.
 *
 * Before this module the repo had four, with three different failure contracts:
 * `council.ts` `spawnAsync` rejects on a non-zero exit (so every caller wraps it
 * in `.catch(() => ({stdout:'',stderr:''}))` and loses the exit code),
 * `autoloop/dispatcher.ts` `runGit` returns `{code,out,err}`, and ultraapp had
 * both a `spawnSync` and its own `realShell`. This takes the non-throwing shape
 * — a non-zero exit is data, not an exception — and adds the two things none of
 * them had: a timeout that actually kills, and a cap on captured output.
 *
 * Kill discipline follows the same rule as the rest of our recovery paths: a
 * wedged process does not respond to SIGTERM, and killing only the direct child
 * orphans its grandchildren (an `npm test` that spawned a watcher). So the child
 * gets its own process group via `detached` and the timeout kills the group with
 * SIGKILL.
 */

import { spawn } from 'node:child_process';
import { resolve as resolvePath } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { withoutServerCredential } from './secrets.js';

export interface ExecResult {
  code: number | null;
  out: string;
  err: string;
  /** True when the timeout fired. `code` is then the signal-terminated null. */
  timedOut: boolean;
  durationMs: number;
}

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Fed to the child's stdin and then closed. */
  input?: string;
  /** Per-stream capture cap. Older bytes are dropped, keeping the tail. */
  maxCaptureBytes?: number;
  /**
   * Polled while the command runs; once set the command's process group is
   * killed, as on a timeout. A cancelled run's check stopped only between
   * checks, so a long test suite ran on to its own timeout.
   */
  signal?: { aborted: boolean };
}

/** How often a running command looks at its `signal`. */
const SIGNAL_POLL_MS = 200;

/** How long after the command exits, or is killed, its output may stay open. */
const OUTPUT_GRACE_MS = 2_000;

/** Only the tail of output is ever used, so a runaway printer cannot OOM us. */
export const MAX_CAPTURE_BYTES = 512 * 1024;
export const DEFAULT_EXEC_TIMEOUT_MS = 10 * 60_000;

function appendCapped(buf: string, chunk: string, cap: number): string {
  const next = buf + chunk;
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/**
 * Kill the child's whole process group, falling back to the bare pid when the
 * platform refused to give us a group (Windows, or a spawn that never started).
 * `groupOnly`: the child has ended, and its pid may be another process by now.
 */
function killTree(pid: number | undefined, groupOnly = false): void {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGKILL');
    return;
  } catch {
    // No process group — fall through to the direct kill.
  }
  if (groupOnly) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

/** The environment a command runs with: the given one (or the server's), minus the server's credential, PWD at cwd. */
function execEnv(base: NodeJS.ProcessEnv | undefined, cwd: string | undefined): NodeJS.ProcessEnv {
  const env = withoutServerCredential(base ?? process.env);
  if (cwd) env.PWD = resolvePath(cwd);
  return env;
}

/** Run a command. Never throws: a spawn failure comes back as `code: null` with the message in `err`. */
export function exec(cmd: string, args: string[] = [], opts: ExecOptions = {}): Promise<ExecResult> {
  const cap = opts.maxCaptureBytes ?? MAX_CAPTURE_BYTES;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  const startedAt = Date.now();

  return new Promise<ExecResult>((resolve) => {
    let out = '';
    let err = '';
    let timedOut = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    let exitCode: number | null = null;

    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (poll) clearInterval(poll);
      if (grace) clearTimeout(grace);
      resolve({ code, out, err, timedOut, durationMs: Date.now() - startedAt });
    };

    let child;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        // Never the server's credential: a contract's command check usually runs
        // code the agent wrote. Keep PWD in step with cwd: a check script that
        // reads $PWD would otherwise see the server's directory.
        env: execEnv(opts.env, opts.cwd),
        stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        // Own process group, so the timeout can take the whole tree down.
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      err = (e as Error).message;
      finish(null);
      return;
    }

    // 'close' waits for every process that holds the output open, and one in a session of its own
    // outlives the kill of the group. So the wait for it is bounded once the command has ended.
    const closeSoon = (): void => {
      grace ??= setTimeout(() => {
        // After a poll phase: output that arrived while this process was busy is read first.
        setImmediate(() => {
          if (settled) return;
          killTree(child.pid, child.exitCode !== null || child.signalCode !== null);
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(exitCode);
        });
      }, OUTPUT_GRACE_MS);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        err = appendCapped(err, `\n[exec] timed out after ${timeoutMs}ms — killed\n`, cap);
        killTree(child.pid);
        closeSoon();
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }
    if (opts.signal) {
      const signal = opts.signal;
      const stop = (): void => {
        err = appendCapped(err, `\n[exec] cancelled — killed\n`, cap);
        killTree(child.pid);
        closeSoon();
      };
      if (signal.aborted) stop();
      else {
        poll = setInterval(() => {
          if (!signal.aborted) return;
          clearInterval(poll);
          stop();
        }, SIGNAL_POLL_MS);
        if (typeof poll.unref === 'function') poll.unref();
      }
    }

    // One decoder per stream: a multi-byte character split across two chunks
    // decoded chunk by chunk came out as two replacement characters.
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    child.stdout?.on('data', (d: Buffer) => (out = appendCapped(out, outDecoder.write(d), cap)));
    child.stderr?.on('data', (d: Buffer) => (err = appendCapped(err, errDecoder.write(d), cap)));
    child.on('error', (e: Error) => {
      err = appendCapped(err, e.message, cap);
      finish(null);
    });
    child.on('exit', (code: number | null) => {
      // The command has ended: neither its timeout nor a cancel applies to what it left behind.
      exitCode = code;
      if (timer) clearTimeout(timer);
      if (poll) clearInterval(poll);
      closeSoon();
    });
    child.on('close', (code: number | null) => {
      out = appendCapped(out, outDecoder.end(), cap);
      err = appendCapped(err, errDecoder.end(), cap);
      finish(code);
    });

    if (opts.input !== undefined && child.stdin) {
      // A child that exits before reading all of its input closes the pipe, and an
      // unhandled EPIPE on the write would take this whole process down. The exit
      // code already says what happened.
      child.stdin.on('error', () => undefined);
      child.stdin.end(opts.input);
    }
  });
}

/** Convenience for the common "did it exit 0" question. */
export async function execOk(cmd: string, args: string[] = [], opts: ExecOptions = {}): Promise<boolean> {
  const r = await exec(cmd, args, opts);
  return r.code === 0;
}

/** Last N lines of a string — the shape every failure tail wants. */
export function lastLines(s: string, n: number): string {
  const lines = s.split('\n');
  return lines.length <= n ? s : lines.slice(-n).join('\n');
}
