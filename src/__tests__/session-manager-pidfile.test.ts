/**
 * Cross-process PID file safety tests.
 *
 * The PID file at ~/.openclaw/session-pids.json is shared between any
 * SessionManager instances running on the host (gateway plugin, standalone
 * serve, tests, etc.). The previous implementation overwrote the file on
 * save and treated every live coding CLI as an orphan on construction —
 * which would kill another live manager's children. Tests here lock down
 * the fix: entries are tagged with ownerPid; cleanup only touches entries
 * whose owner SessionManager is dead.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SessionManager } from '../session-manager.js';

const PID_FILE = path.join(os.homedir(), '.openclaw', 'session-pids.json');

describe('SessionManager PID-file cross-process safety', () => {
  let backup: string | null = null;

  beforeEach(() => {
    // Back up any existing pid file so this test doesn't trash the user's state
    try {
      backup = fs.readFileSync(PID_FILE, 'utf8');
    } catch {
      backup = null;
    }
    try {
      fs.unlinkSync(PID_FILE);
    } catch {
      /* ignore */
    }
  });
  afterEach(() => {
    try {
      fs.unlinkSync(PID_FILE);
    } catch {
      /* ignore */
    }
    if (backup !== null) {
      fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
      fs.writeFileSync(PID_FILE, backup);
    }
  });

  it('does NOT kill an entry whose ownerPid points to a live SessionManager (this process)', () => {
    // Simulate: another live SessionManager (us, with our own pid) has spawned
    // a coding CLI child at some pid. Write that into the shared pid file with
    // our process.pid as ownerPid.
    fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
    // Use a pid that is alive (process.pid itself); the cleanup must NOT kill
    // anything in our process — but it shouldn't even reach the kill stage
    // because the owner check passes.
    fs.writeFileSync(
      PID_FILE,
      JSON.stringify({
        'sim-session': {
          pid: process.pid,
          ownerPid: process.pid,
          since: new Date().toISOString(),
        },
      }),
    );
    // Constructing a SessionManager runs _cleanupOrphanedPids. We must not
    // crash and must not signal our own process.
    const mgr = new SessionManager();
    expect(mgr.listSessions().length).toBe(0);
  });

  it('skips entries with legacy bare-number format (no ownerPid info)', () => {
    fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
    fs.writeFileSync(
      PID_FILE,
      JSON.stringify({
        'legacy-session': 99999, // bare number, no ownerPid → must skip
      }),
    );
    const mgr = new SessionManager();
    // Constructor's _savePids drops the legacy entry on read-merge-write.
    // After construction, the file should no longer contain it.
    const after = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
    expect(after['legacy-session']).toBeUndefined();
    expect(mgr.listSessions().length).toBe(0);
  });

  it('save merges instead of overwriting — preserves entries whose owner is still alive', () => {
    fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
    // Use this process's parent (the vitest worker / npm runner) as the
    // "other live manager" — it's guaranteed alive during the test, and
    // process.pid !== process.ppid so the code path that handles
    // other-owner entries is exercised.
    const liveOtherOwner = process.ppid;
    expect(liveOtherOwner).not.toBe(process.pid);
    fs.writeFileSync(
      PID_FILE,
      JSON.stringify({
        'their-session': {
          pid: process.pid + 12345,
          ownerPid: liveOtherOwner,
          since: '2026-05-13T00:00:00Z',
        },
      }),
    );
    const mgr = new SessionManager();
    // Triggering a save should preserve the live-other-owner entry. Force a
    // save by reading the file and re-saving (no public hook; use internal).
    (mgr as unknown as { _savePids: () => void })._savePids();
    const after = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
    expect(after['their-session']).toBeDefined();
    expect(after['their-session'].ownerPid).toBe(liveOtherOwner);
  });

  it('drops entries whose ownerPid is no longer alive (stale-bookkeeping cleanup)', () => {
    fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
    // A previously-active SessionManager whose process has since exited.
    // We pick a high pid that almost certainly isn't allocated; the test
    // sanity-checks liveness first to avoid relying on chance.
    let deadOwner = 999999;
    let alive = true;
    while (alive && deadOwner < 1000050) {
      try {
        process.kill(deadOwner, 0);
        deadOwner += 1;
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);

    fs.writeFileSync(
      PID_FILE,
      JSON.stringify({
        'stale-session': {
          pid: process.pid + 99,
          ownerPid: deadOwner,
          since: '2026-05-13T00:00:00Z',
        },
      }),
    );
    const mgr = new SessionManager();
    // _cleanupOrphanedPids ran in the constructor and called _savePids.
    // The stale entry should be gone from disk now.
    const after = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
    expect(after['stale-session']).toBeUndefined();
    expect(mgr.listSessions().length).toBe(0);
  });

  it('keeps the entry of another live owner whose session has the same name', () => {
    fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
    const theirs = { pid: 4242, ownerPid: process.ppid, since: '2026-05-13T00:00:00Z' };
    fs.writeFileSync(PID_FILE, JSON.stringify({ review: theirs }));
    const mgr = new SessionManager();
    const internals = mgr as unknown as { _activePids: Map<string, number>; _savePids: () => void };
    internals._activePids.set('review', 5151);
    internals._savePids();
    internals._savePids();
    const entries = Object.values(JSON.parse(fs.readFileSync(PID_FILE, 'utf8')) as Record<string, { pid: number }>);
    expect(entries.map((e) => e.pid).sort()).toEqual([4242, 5151]);
  });

  // An ACP agent (`kimi acp`) or a custom engine runs a binary that is on no fixed
  // list. The command line recorded with its pid is what identifies it later.
  describe('an orphan whose binary is on no list', () => {
    const deadOwner = (): number => {
      let pid = 999999;
      for (;;) {
        try {
          process.kill(pid, 0);
          pid += 1;
        } catch {
          return pid;
        }
      }
    };
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const orphan = () => {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'clawo-orphan-probe'], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      const pid = child.pid!;
      const command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim();
      return { pid, command };
    };
    const record = (pid: number, command: string, started?: number) => {
      fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
      fs.writeFileSync(
        PID_FILE,
        JSON.stringify({
          'acp-session': { pid, ownerPid: deadOwner(), since: '2026-10-26T00:00:00Z', command, started },
        }),
      );
    };

    it('is killed when it still runs the command recorded with its pid', async () => {
      const { pid, command } = orphan();
      try {
        record(pid, command);
        new SessionManager();
        await new Promise((r) => setTimeout(r, 500));
        expect(alive(pid)).toBe(false);
      } finally {
        if (alive(pid)) process.kill(pid, 'SIGKILL');
      }
    });

    it('keeps its entry through the saves of a process that outlives its owner', () => {
      const mgr = new SessionManager();
      const { pid, command } = orphan();
      const saved = (): number[] =>
        Object.values(JSON.parse(fs.readFileSync(PID_FILE, 'utf8')) as Record<string, { pid: number }>).map(
          (e) => e.pid,
        );
      try {
        record(pid, command);
        (mgr as unknown as { _savePids: () => void })._savePids();
        expect(saved()).toEqual([pid]);
        record(pid, 'kimi acp');
        (mgr as unknown as { _savePids: () => void })._savePids();
        expect(saved()).toEqual([]);
      } finally {
        process.kill(pid, 'SIGKILL');
      }
    });

    it('is left alone when the pid now runs something else', async () => {
      const { pid } = orphan();
      try {
        record(pid, 'kimi acp');
        new SessionManager();
        await new Promise((r) => setTimeout(r, 500));
        expect(alive(pid)).toBe(true);
      } finally {
        process.kill(pid, 'SIGKILL');
      }
    });

    it('is told from another engine CLI that got its pid by when the process started', async () => {
      const startedAt = (pid: number) =>
        Date.parse(
          `${execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
            encoding: 'utf8',
            env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
          }).trim()} UTC`,
        );
      // Its command line names an engine binary, as the user's own `claude` in a terminal does.
      const cli = () => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '/usr/local/bin/claude'], {
          detached: true,
          stdio: 'ignore',
        });
        child.unref();
        return child.pid!;
      };
      const users = cli();
      const ours = cli();
      try {
        record(users, 'claude -p', startedAt(users) - 60_000);
        new SessionManager();
        // The same process, under a title it gave itself since.
        record(ours, 'claude -p', startedAt(ours));
        new SessionManager();
        await new Promise((r) => setTimeout(r, 500));
        expect(alive(users)).toBe(true);
        expect(alive(ours)).toBe(false);
      } finally {
        for (const pid of [users, ours]) if (alive(pid)) process.kill(pid, 'SIGKILL');
      }
    });

    it('is recorded with when its process started', () => {
      const { pid } = orphan();
      try {
        const mgr = new SessionManager();
        (mgr as unknown as { _trackPid: (name: string, s: { pid: number }) => void })._trackPid('s', { pid });
        const [entry] = Object.values(JSON.parse(fs.readFileSync(PID_FILE, 'utf8')) as Record<string, unknown>);
        expect(entry).toMatchObject({ name: 's', pid, started: expect.any(Number) });
        expect(Math.abs(Date.now() - (entry as { started: number }).started)).toBeLessThan(30_000);
      } finally {
        process.kill(pid, 'SIGKILL');
      }
    });
  });
});
