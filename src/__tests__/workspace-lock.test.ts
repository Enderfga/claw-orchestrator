/**
 * Workspace turns (src/workspace-lock.ts): which turns write, what a workspace
 * is, the turn lock itself — first come first served, lineage entering under
 * its ancestor, timeouts and cancels, dead holders reclaimed — across managers
 * of one process and across real processes, and the goal surface that holds a
 * workspace while its goal is active.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  inheritedLineage,
  LINEAGE_ENV,
  lineageEnvValue,
  normalizeWorkspaceLock,
  normalizeWorkspaceWait,
  resolveWorkspace,
  runInLineage,
  sessionWorkspace,
  turnWritesWorkspace,
  WorkspaceBusyError,
  WorkspaceHeldGoal,
  WorkspaceLocks,
  type AcquireRequest,
  type WorkspaceHold,
} from '../workspace-lock.js';
import { spawnEngine } from '../engine-spawn.js';
import { withFileLock } from '../kernel/file-lock.js';
import type { GoalSnapshot } from '../kernel/nodes/goal.js';

// The host's boot id, set by a test; unset, the real one (none on macOS).
const boot = vi.hoisted(() => ({ id: undefined as string | undefined }));
vi.mock('../kernel/store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../kernel/store.js')>();
  return { ...actual, currentBootId: () => boot.id ?? actual.currentBootId() };
});

const MODULE = path.resolve('src/workspace-lock.ts');
const WS = '/clawo-test/workspace';

let dir: string;
let stateDir: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-wslock-')));
  stateDir = path.join(dir, 'state');
});

afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL');
  fs.rmSync(dir, { recursive: true, force: true });
});

function locks(opts: ConstructorParameters<typeof WorkspaceLocks>[0] = {}): WorkspaceLocks {
  return new WorkspaceLocks({ dir: stateDir, inherited: [], pollMs: 20, ...opts });
}

function req(l: WorkspaceLocks, name: string, extra: Partial<AcquireRequest> = {}): AcquireRequest {
  return { workspace: WS, name, chain: [l.sessionId(name)], kind: 'turn', timeoutMs: 10_000, ...extra };
}

/** A promise's settled state, without waiting for it. */
function track<T>(p: Promise<T>): { p: Promise<T>; done: () => boolean } {
  let settled = false;
  p.then(
    () => (settled = true),
    () => (settled = true),
  );
  return { p, done: () => settled };
}

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

function stateFile(workspace = WS): string {
  return path.join(stateDir, `${crypto.createHash('sha256').update(workspace).digest('hex').slice(0, 32)}.json`);
}

/** Write a holder record as another process would have left it. */
function plantHolder(extra: Record<string, unknown>): void {
  const at = new Date().toISOString();
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    stateFile(),
    JSON.stringify({
      workspace: WS,
      holders: [
        {
          id: crypto.randomUUID(),
          session: 'elsewhere/ghost',
          name: 'ghost',
          pid: process.pid,
          host: os.hostname(),
          at,
          renewedAt: at,
          kind: 'turn',
          ...extra,
        },
      ],
      queue: [],
    }),
  );
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' });
}

// ─── Which turns write ───────────────────────────────────────────────────────

describe('which turns write', () => {
  it('a read-only sandbox never writes, on every engine', () => {
    for (const engine of ['claude', 'codex', 'codex-app', 'agy', 'grok', 'cursor', 'opencode', 'acp'] as const) {
      expect(turnWritesWorkspace({ engine, sandboxMode: 'read-only' })).toBe(false);
    }
  });

  it('permissionMode plan is read-only where the engine runs a plan mode, and writing where it takes no permission mode', () => {
    for (const engine of ['claude', 'agy', 'grok', 'cursor', 'acp'] as const) {
      expect(turnWritesWorkspace({ engine, permissionMode: 'plan' }), engine).toBe(false);
    }
    for (const engine of ['codex', 'codex-app', 'opencode', 'gemini'] as const) {
      expect(turnWritesWorkspace({ engine, permissionMode: 'plan' }), engine).toBe(true);
    }
    expect(turnWritesWorkspace({ permissionMode: 'plan' })).toBe(false);
  });

  it('a custom engine is held to plan only when its config maps plan to a value of its permission flag', () => {
    const base = { name: 'x', bin: 'x', args: {} };
    const flag = { ...base, args: { permissionMode: '--permission-mode' } };
    expect(turnWritesWorkspace({ engine: 'custom', permissionMode: 'plan', customEngine: base })).toBe(true);
    // A flag alone passes `plan` as it is, which the CLI may not take as reading.
    expect(turnWritesWorkspace({ engine: 'custom', permissionMode: 'plan', customEngine: flag })).toBe(true);
    expect(
      turnWritesWorkspace({
        engine: 'custom',
        permissionMode: 'plan',
        customEngine: { ...flag, permissionModes: { plan: 'read-only' } },
      }),
    ).toBe(false);
    expect(
      turnWritesWorkspace({
        engine: 'custom',
        permissionMode: 'plan',
        customEngine: { ...base, permissionModes: { plan: 'read-only' } },
      }),
    ).toBe(true);
    expect(turnWritesWorkspace({ engine: 'custom', permissionMode: 'plan', customEngine: 'zcode' })).toBe(true);
  });

  it('a plan send is read-only on the engines that run it in their plan mode', () => {
    for (const engine of ['claude', 'grok', 'cursor'] as const) {
      expect(turnWritesWorkspace({ engine, permissionMode: 'bypassPermissions' }, { plan: true }), engine).toBe(false);
    }
    for (const engine of ['codex', 'codex-app', 'agy', 'opencode', 'custom'] as const) {
      expect(turnWritesWorkspace({ engine, permissionMode: 'bypassPermissions' }, { plan: true }), engine).toBe(true);
    }
  });

  it('everything else writes', () => {
    expect(turnWritesWorkspace({ engine: 'claude', permissionMode: 'acceptEdits' })).toBe(true);
    expect(turnWritesWorkspace({ engine: 'claude', permissionMode: 'dontAsk' })).toBe(true);
    expect(turnWritesWorkspace({ engine: 'codex', sandboxMode: 'workspace-write' })).toBe(true);
  });
});

describe('the workspace of a session', () => {
  it('is the work tree, unless the policy is off or the engine made the session a worktree of its own', () => {
    expect(sessionWorkspace({ engine: 'codex' }, '/repo')).toBe('/repo');
    expect(sessionWorkspace({ engine: 'codex', workspaceLock: 'off' }, '/repo')).toBeUndefined();
    expect(sessionWorkspace({ engine: 'claude', worktree: true }, '/repo')).toBeUndefined();
    expect(sessionWorkspace({ engine: 'grok', worktree: 'true' }, '/repo')).toBeUndefined();
    // A named worktree is shared by the sessions that name it.
    expect(sessionWorkspace({ engine: 'claude', worktree: 'feat' }, '/repo')).toBe('/repo#worktree:claude:feat');
    // An engine that takes no worktree writes the work tree itself.
    expect(sessionWorkspace({ engine: 'codex', worktree: true }, '/repo')).toBe('/repo');
  });

  it("is the git work tree's top level, realpath'd, and each worktree is its own", () => {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
    git(repo, 'init', '-q');
    git(repo, '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const wt = path.join(dir, 'wt');
    git(repo, 'worktree', 'add', '-q', wt);
    const link = path.join(dir, 'link');
    fs.symlinkSync(repo, link);

    // A submodule is a work tree of its own too.
    const lib = path.join(dir, 'lib');
    fs.mkdirSync(lib);
    git(lib, 'init', '-q');
    git(lib, '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib');

    expect(resolveWorkspace(path.join(repo, 'src', 'deep'))).toBe(repo);
    expect(resolveWorkspace(path.join(link, 'src'))).toBe(repo);
    expect(resolveWorkspace(wt)).toBe(wt);
    expect(resolveWorkspace(path.join(repo, 'vendor', 'lib'))).toBe(path.join(repo, 'vendor', 'lib'));
    // The same answers git gives.
    for (const at of [path.join(repo, 'src', 'deep'), path.join(link, 'src'), wt, path.join(repo, 'vendor', 'lib')]) {
      const top = execFileSync('git', ['-C', at, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
      expect(resolveWorkspace(at)).toBe(fs.realpathSync(top));
    }
  });

  it('is the directory itself outside git, and the resolved path of one that does not exist', () => {
    const plain = path.join(dir, 'plain');
    fs.mkdirSync(plain);
    expect(resolveWorkspace(plain)).toBe(plain);
    expect(resolveWorkspace(path.join(dir, 'missing', '..', 'gone'))).toBe(path.join(dir, 'gone'));
  });

  it('refuses a policy or a wait it does not know', () => {
    expect(normalizeWorkspaceLock('serialize')).toBe('serialize');
    expect(normalizeWorkspaceLock(undefined)).toBeUndefined();
    expect(() => normalizeWorkspaceLock('serial')).toThrow(/workspaceLock must be one of serialize, off/);
    expect(normalizeWorkspaceWait(5)).toBe(5);
    expect(() => normalizeWorkspaceWait(0)).toThrow(/workspaceLockTimeoutMs must be a positive number/);
    expect(() => normalizeWorkspaceWait('5')).toThrow(/workspaceLockTimeoutMs/);
  });
});

// ─── The turn lock ───────────────────────────────────────────────────────────

describe('a workspace held by a writing turn', () => {
  it('lets the waiting turns in one at a time, first come first served', async () => {
    const l = locks();
    const a = await l.acquire(req(l, 'a'));
    expect(a.waitedMs).toBe(0);
    const b = track(l.acquire(req(l, 'b')));
    await until(() => l.status(WS).waiting === 1);
    const c = track(l.acquire(req(l, 'c')));
    await until(() => l.status(WS).waiting === 2);
    expect(l.status(WS).holders.map((h) => h.session)).toEqual(['a']);
    await tick();
    expect(b.done() || c.done()).toBe(false);

    a.release();
    const bHold = await b.p;
    await tick();
    expect(c.done()).toBe(false);
    expect(l.status(WS).holders.map((h) => h.session)).toEqual(['b']);
    expect(bHold.waitedMs).toBeGreaterThan(0);

    bHold.release();
    const cHold = await c.p;
    cHold.release();
    cHold.release(); // idempotent
    expect(l.status(WS)).toMatchObject({ holders: [], waiting: 0 });
    // A workspace no one holds or waits for leaves no file behind.
    expect(fs.existsSync(stateFile())).toBe(false);
  });

  it('keeps a free workspace for a live turn queued ahead, even one of another process', async () => {
    const at = new Date().toISOString();
    fs.mkdirSync(stateDir, { recursive: true });
    const ahead = {
      id: crypto.randomUUID(),
      session: 'elsewhere/first',
      name: 'first',
      pid: process.ppid,
      host: os.hostname(),
      at,
      renewedAt: at,
      chain: ['elsewhere/first'],
    };
    fs.writeFileSync(stateFile(), JSON.stringify({ workspace: WS, holders: [], queue: [ahead] }));
    const l = locks();
    const later = track(l.acquire(req(l, 'later')));
    await tick(150);
    expect(later.done()).toBe(false);
    expect(l.status(WS).waiting).toBe(2);
    // The turn ahead goes; the next in line enters.
    const removed = withFileLock(`${stateFile()}.lock`, () => {
      const state = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
      state.queue = state.queue.filter((t: { id: string }) => t.id !== ahead.id);
      fs.writeFileSync(stateFile(), JSON.stringify(state));
    });
    expect(removed.ok).toBe(true);
    (await later.p).release();
  });

  it('lets a descendant of every holder in at once, and keeps a sibling waiting', async () => {
    const l = locks();
    const root = await l.acquire(req(l, 'root', { kind: 'orchestration' }));
    // The session itself again (an orchestrated send's planner turn) is in at once.
    const again = await l.acquire(req(l, 'root'));
    expect(again).toMatchObject({ nested: true, waitedMs: 0 });
    again.release();
    const exec = await l.acquire(
      req(l, 'root-executor', { chain: [l.sessionId('root-executor'), l.sessionId('root')] }),
    );
    expect(exec).toMatchObject({ nested: true, waitedMs: 0 });

    // A second child of root waits for the first: neither is the other's ancestor.
    const sibling = track(l.acquire(req(l, 'sib', { chain: [l.sessionId('sib'), l.sessionId('root')] })));
    const stranger = track(l.acquire(req(l, 'stranger')));
    await tick();
    expect(sibling.done() || stranger.done()).toBe(false);
    exec.release();
    const sib = await sibling.p;
    expect(sib.nested).toBe(true);
    sib.release();

    // Root's own next turn waits while its child writes: root is not the child's descendant.
    const exec2 = await l.acquire(
      req(l, 'root-executor', { chain: [l.sessionId('root-executor'), l.sessionId('root')] }),
    );
    const parentTurn = track(l.acquire(req(l, 'root')));
    await tick();
    expect(parentTurn.done()).toBe(false);
    exec2.release();
    (await parentTurn.p).release();

    await tick();
    expect(stranger.done()).toBe(false);
    root.release();
    (await stranger.p).release();
  });

  it('wakes a waiter of another manager in this process at once, without its poll', async () => {
    const one = locks();
    const two = locks({ pollMs: 60_000 });
    const held = await one.acquire(req(one, 'a'));
    const waiting = track(two.acquire(req(two, 'b')));
    await until(() => one.status(WS).waiting === 1);
    const released = Date.now();
    held.release();
    const hold = await waiting.p;
    expect(Date.now() - released).toBeLessThan(2_000);
    hold.release();
  });

  it('fails a wait that outlives its timeout with who holds the workspace, and leaves the queue', async () => {
    const l = locks();
    const held = await l.acquire(req(l, 'builder'));
    const err = await l.acquire(req(l, 'late', { timeoutMs: 80 })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkspaceBusyError);
    expect((err as Error).message).toMatch(/Session 'late' waited 0s for workspace \/clawo-test\/workspace/);
    expect((err as Error).message).toMatch(/session 'builder' \(turn since/);
    expect((err as Error).message).toMatch(/workspaceLock 'off'/);
    expect(l.status(WS).waiting).toBe(0);
    // Gone from the file too: another process would take a ticket of this live process for a turn still waiting.
    expect(JSON.parse(fs.readFileSync(stateFile(), 'utf8')).queue).toEqual([]);
    held.release();
  });

  it('calls off the waits of a session, and releases its holds when it goes', async () => {
    const l = locks();
    const held = await l.acquire(req(l, 'a'));
    const waiting = l.acquire(req(l, 'b')).catch((e: unknown) => e);
    await until(() => l.status(WS, 'b').waitingSince !== undefined);
    expect(l.cancelWaits('nobody', 'x')).toBe(false);
    expect(l.cancelWaits('b', 'interrupted while waiting')).toBe(true);
    expect(((await waiting) as Error).message).toBe('interrupted while waiting');
    expect(l.status(WS).waiting).toBe(0);

    const next = track(l.acquire(req(l, 'c')));
    await until(() => l.status(WS).waiting === 1);
    expect(l.holding('a')).toBe(true);
    l.releaseSession('a');
    expect(l.holding('a')).toBe(false);
    (await next.p).release();
    held.release(); // already released with its session: a no-op
    expect(l.status(WS).holders).toEqual([]);
  });

  it('serializes within the process when the state directory cannot be written', async () => {
    const blocker = path.join(dir, 'not-a-dir');
    fs.writeFileSync(blocker, '');
    const warn = vi.fn();
    const l = locks({ dir: path.join(blocker, 'state'), logger: { warn, info() {}, debug() {}, error() {} } });
    const a = await l.acquire(req(l, 'a', { workspace: '/mem/ws' }));
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/cannot be written .* within this process only/));
    const b = track(l.acquire(req(l, 'b', { workspace: '/mem/ws' })));
    await tick();
    expect(b.done()).toBe(false);
    a.release();
    (await b.p).release();
  });
});

describe('a hold left by a process that is gone', () => {
  const quick = (l: WorkspaceLocks) => l.acquire(req(l, 'next', { timeoutMs: 1_500 }));

  it('is reclaimed when its pid no longer runs', async () => {
    const dead = spawn(process.execPath, ['-e', '0']);
    await new Promise((r) => dead.on('exit', r));
    plantHolder({ pid: dead.pid });
    const l = locks();
    const hold = await quick(l);
    expect(hold.waitedMs).toBe(0);
    hold.release();
  });

  it("is reclaimed when it carries this process's pid but is none of its live holds (a reused pid)", async () => {
    plantHolder({ pid: process.pid });
    const l = locks();
    (await quick(l)).release();
  });

  it('is reclaimed when it was taken under another boot', async () => {
    plantHolder({ pid: process.ppid, bootTime: Math.round(Date.now() / 1000 - os.uptime()) - 86_400 });
    const l = locks();
    (await quick(l)).release();
  });

  it('is judged by the boot id where both sides have one, not by a boot time a clock step moved', async () => {
    boot.id = 'boot-a';
    try {
      // The wall clock was stepped a day after the hold was taken: its boot time, from the uptime, is a day off.
      const dayOff = Math.round(Date.now() / 1000 - os.uptime()) - 86_400;
      plantHolder({ pid: process.ppid, bootId: 'boot-a', bootTime: dayOff });
      const l = locks();
      await expect(l.acquire(req(l, 'next', { timeoutMs: 150 }))).rejects.toThrow(WorkspaceBusyError);
      // A hold taken under another boot id is reclaimed, whatever its boot time says.
      plantHolder({ pid: process.ppid, bootId: 'boot-b', bootTime: Math.round(Date.now() / 1000 - os.uptime()) });
      (await quick(l)).release();
    } finally {
      boot.id = undefined;
    }
  });

  it('is reclaimed when its pid now runs a process started at another time', async () => {
    plantHolder({ pid: process.ppid, pidStart: 'Thu Jan  1 00:00:00 1970' });
    const l = locks();
    (await quick(l)).release();
  });

  it('is kept while its process runs, and judged by its renewals when it is on another host', async () => {
    plantHolder({ pid: process.ppid, bootTime: Math.round(Date.now() / 1000 - os.uptime()) });
    const l = locks();
    await expect(l.acquire(req(l, 'next', { timeoutMs: 150 }))).rejects.toThrow(/held by a session of process/);

    plantHolder({ host: 'another-host.example', pid: 1 });
    await expect(l.acquire(req(l, 'next', { timeoutMs: 150 }))).rejects.toThrow(WorkspaceBusyError);
    plantHolder({ host: 'another-host.example', pid: 1, renewedAt: new Date(Date.now() - 120_000).toISOString() });
    (await quick(l)).release();
  });
});

// ─── Across processes ────────────────────────────────────────────────────────

/** A real other process that takes the workspace and holds it until told to let go. */
function holder(opts: { name: string; env?: NodeJS.ProcessEnv; releaseOn: string }): {
  proc: ChildProcess;
  held: Promise<{ nested: boolean; waitedMs: number }>;
  exited: Promise<void>;
} {
  const src = `
    const fs = await import('node:fs');
    const { WorkspaceLocks } = await import(${JSON.stringify(MODULE)});
    const l = new WorkspaceLocks({ dir: ${JSON.stringify(stateDir)}, pollMs: 20 });
    const parent = ${process.pid};
    const alive = () => { try { process.kill(parent, 0); return true; } catch { return false; } };
    const hold = await l.acquire({ workspace: ${JSON.stringify(WS)}, name: ${JSON.stringify(opts.name)},
      chain: [l.sessionId(${JSON.stringify(opts.name)}), ...l.inherited], kind: 'turn', timeoutMs: 20000 });
    console.log('HELD ' + JSON.stringify({ nested: hold.nested, waitedMs: hold.waitedMs, id: l.sessionId('x') }));
    const end = Date.now() + 20000;
    while (!fs.existsSync(${JSON.stringify(opts.releaseOn)}) && Date.now() < end && alive()) {
      await new Promise((r) => setTimeout(r, 10));
    }
    hold.release();
    console.log('RELEASED');
  `;
  const proc = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', src], {
    env: { ...process.env, [LINEAGE_ENV]: '', ...opts.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(proc);
  let err = '';
  proc.stderr!.on('data', (d: Buffer) => (err += d.toString()));
  const held = new Promise<{ nested: boolean; waitedMs: number }>((resolve, reject) => {
    let out = '';
    proc.stdout!.on('data', (d: Buffer) => {
      out += d.toString();
      const m = /HELD (\{.*\})/.exec(out);
      if (m) resolve(JSON.parse(m[1]));
    });
    proc.on('exit', () => reject(new Error(`holder exited before it held the workspace: ${err}`)));
  });
  const exited = new Promise<void>((resolve) => proc.on('exit', () => resolve()));
  return { proc, held, exited };
}

describe('two processes', () => {
  it('take turns: a writer here waits for a writer there, and enters when it releases', async () => {
    const marker = path.join(dir, 'release');
    const there = holder({ name: 'there', releaseOn: marker });
    await there.held;
    const l = locks();
    const here = track(l.acquire(req(l, 'here')));
    await tick(300);
    expect(here.done()).toBe(false);
    expect(l.status(WS).holders).toMatchObject([{ session: 'there', local: false, pid: there.proc.pid }]);
    fs.writeFileSync(marker, '');
    const hold = await here.p;
    expect(hold.waitedMs).toBeGreaterThan(250);
    hold.release();
    await there.exited;
  }, 30_000);

  it('a holder killed outright leaves nothing that blocks the next writer', async () => {
    const there = holder({ name: 'doomed', releaseOn: path.join(dir, 'never') });
    await there.held;
    const l = locks();
    const here = track(l.acquire(req(l, 'here')));
    await tick(200);
    expect(here.done()).toBe(false);
    there.proc.kill('SIGKILL');
    await there.exited;
    const hold = await here.p;
    hold.release();
  }, 30_000);

  it("a process started from inside a holder's turn enters under it at once", async () => {
    const l = locks();
    const parent = await l.acquire(req(l, 'parent'));
    const lineage = JSON.stringify([l.sessionId('parent')]);
    const marker = path.join(dir, 'release-child');
    const child = holder({ name: 'child', env: { [LINEAGE_ENV]: lineage }, releaseOn: marker });
    expect(await child.held).toMatchObject({ nested: true, waitedMs: 0 });
    // A stranger waits for both.
    const stranger = track(l.acquire(req(l, 'stranger')));
    parent.release();
    await tick(200);
    expect(stranger.done()).toBe(false);
    fs.writeFileSync(marker, '');
    (await stranger.p).release();
    await child.exited;
  }, 30_000);
});

describe('the lineage an engine process inherits', () => {
  it('is the chain of the session it runs for, and nothing outside one', async () => {
    expect(lineageEnvValue()).toBeUndefined();
    expect(runInLineage(['h:1:a/s', 'h:1:a/root'], () => lineageEnvValue())).toBe('["h:1:a/s","h:1:a/root"]');
    const printed = await runInLineage(['h:1:a/s'], () => {
      const proc = spawnEngine(process.execPath, ['-e', `process.stdout.write(process.env.${LINEAGE_ENV} ?? '')`], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return new Promise<string>((resolve) => {
        let out = '';
        proc.stdout!.on('data', (d: Buffer) => (out += d.toString()));
        proc.on('close', () => resolve(out));
      });
    });
    expect(printed).toBe('["h:1:a/s"]');
  });

  it('is read back from the environment, and garbage there is no lineage', () => {
    expect(inheritedLineage({ [LINEAGE_ENV]: '["a","b"]' })).toEqual(['a', 'b']);
    expect(inheritedLineage({ [LINEAGE_ENV]: 'not json' })).toEqual([]);
    expect(inheritedLineage({ [LINEAGE_ENV]: '{"a":1}' })).toEqual([]);
    expect(inheritedLineage({ [LINEAGE_ENV]: '["a",3,""]' })).toEqual(['a']);
    expect(inheritedLineage({})).toEqual([]);
  });
});

// ─── Goals ───────────────────────────────────────────────────────────────────

class FakeGoal extends EventEmitter {
  goal: GoalSnapshot | null = null;
  lastError = null;
  turnActive = false;
  codexThreadId = 'thread-1';
  failNext = false;
  async setGoal(p: { objective?: string; status?: 'active' | 'paused' }): Promise<GoalSnapshot> {
    if (this.failNext) throw new Error('set failed');
    const status = p.status ?? 'active';
    this.goal = {
      objective: p.objective ?? this.goal?.objective ?? '',
      status,
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
    };
    this.turnActive = status === 'active';
    return this.goal;
  }
  async getGoal(): Promise<GoalSnapshot | null> {
    return this.goal;
  }
  async clearGoal(): Promise<void> {
    this.goal = null;
  }
  async steer(): Promise<{ steered: boolean }> {
    return { steered: true };
  }
  async interrupt(): Promise<{ interrupted: boolean }> {
    return { interrupted: true };
  }
  end(status: GoalSnapshot['status'], turnActive = false): void {
    this.turnActive = turnActive;
    this.goal = { ...this.goal!, status };
    this.emit('goal:updated', this.goal);
  }
}

describe('a goal', () => {
  function held(l: WorkspaceLocks) {
    const inner = new FakeGoal();
    const takes: WorkspaceHold[] = [];
    const goal = new WorkspaceHeldGoal(inner, async () => {
      const h = await l.acquire(req(l, 'goal', { kind: 'goal' }));
      takes.push(h);
      return h;
    });
    return { inner, goal, takes };
  }

  it('holds its workspace while active, and lets it go when it completes', async () => {
    const l = locks();
    const { inner, goal } = held(l);
    await goal.setGoal({ objective: 'make it pass' });
    expect(goal.holding).toBe(true);
    expect(l.status(WS).holders).toMatchObject([{ session: 'goal', kind: 'goal' }]);
    const writer = track(l.acquire(req(l, 'writer')));
    await tick();
    expect(writer.done()).toBe(false);
    inner.end('complete');
    (await writer.p).release();
    expect(goal.holding).toBe(false);
  });

  it('keeps holding while a turn of a stopped goal still runs, and takes the workspace again on resume', async () => {
    const l = locks();
    const { inner, goal } = held(l);
    await goal.setGoal({ objective: 'x' });
    inner.end('usageLimited', true);
    expect(goal.holding).toBe(true);
    inner.turnActive = false;
    await until(() => !goal.holding, 2_000);

    await goal.setGoal({ status: 'active' });
    expect(goal.holding).toBe(true);
    await goal.setGoal({ status: 'paused' });
    expect(goal.holding).toBe(false);
  });

  it('lets go when cleared, when its session closes, when setting fails, and when detached', async () => {
    const l = locks();
    const { inner, goal } = held(l);
    await goal.setGoal({ objective: 'x' });
    await goal.clearGoal();
    expect(goal.holding).toBe(false);

    await goal.setGoal({ objective: 'y' });
    inner.emit('close');
    expect(goal.holding).toBe(false);

    inner.failNext = true;
    await expect(goal.setGoal({ objective: 'z' })).rejects.toThrow('set failed');
    expect(goal.holding).toBe(false);
    inner.failNext = false;

    await goal.setGoal({ objective: 'w' });
    goal.detach();
    expect(goal.holding).toBe(false);
    expect(l.status(WS).holders).toEqual([]);
  });

  // Detached while its activation waited for the workspace (its session stopped, or
  // replaced under the same name): no listener would ever let a later hold go.
  it('lets go of a hold that arrives after it was detached, and fails the activation that waited', async () => {
    const l = locks();
    const writer = await l.acquire(req(l, 'writer'));
    const { inner, goal } = held(l);
    const set = track(goal.setGoal({ objective: 'x' }));
    await tick();
    expect(set.done()).toBe(false);
    goal.detach();
    writer.release();
    await expect(set.p).rejects.toThrow(/stopped or replaced/);
    expect(goal.holding).toBe(false);
    expect(l.status(WS).holders).toEqual([]);
    expect(inner.goal).toBeNull();
    // Nor does a detached goal wait for the workspace again: it fails while another writer holds it.
    const next = await l.acquire(req(l, 'writer'));
    await expect(goal.setGoal({ objective: 'y' })).rejects.toThrow(/stopped or replaced/);
    expect(l.status(WS).holders).toMatchObject([{ session: 'writer' }]);
    next.release();
  });

  it('says which steers wait and which a turn carries only where the surface it wraps does', () => {
    const l = locks();
    const { goal, inner } = held(l);
    expect(goal.undelivered).toBeUndefined();
    expect(goal.carrying).toBeUndefined();
    const says = Object.assign(inner, { undelivered: () => ['a'], carrying: () => ['b'] });
    const wrapped = new WorkspaceHeldGoal(says, async () => undefined);
    expect(wrapped.undelivered?.()).toEqual(['a']);
    expect(wrapped.carrying?.()).toEqual(['b']);
  });

  it('takes one hold for activations that race, and passes the rest of the surface through', async () => {
    const l = locks();
    const { goal, takes } = held(l);
    await Promise.all([goal.setGoal({ objective: 'x' }), goal.setGoal({ status: 'active' })]);
    expect(takes).toHaveLength(1);
    expect(goal.codexThreadId).toBe('thread-1');
    expect(await goal.steer('more')).toEqual({ steered: true });
    expect(await goal.interrupt()).toEqual({ interrupted: true });
    const seen: unknown[] = [];
    const listener = (g: unknown) => seen.push(g);
    goal.on('goal:updated', listener);
    goal.off('goal:updated', listener);
    goal.detach();
  });
});
