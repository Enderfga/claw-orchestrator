/**
 * Unit tests for SessionManager — the core orchestrator.
 *
 * Strategy: mock the ISession interface so no real CLI processes are spawned.
 * We test orchestration logic: lifecycle, concurrency guards, inbox, model
 * resolution, grep, ultraplan/ultrareview, and shutdown.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { asideSessionConfig } from '../capability-fallbacks.js';
import { TURN_NOTE_RE } from '../turn-limits.js';
import { EventEmitter } from 'node:events';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ISession,
  SessionConfig,
  SessionStats,
  SessionSendOptions,
  TurnResult,
  CostBreakdown,
  EffortLevel,
} from '../types.js';

// ─── Mock ISession ──────────────────────────────────────────────────────────

class MockSession extends EventEmitter implements ISession {
  /** Its sends take `plan`. */
  readonly planPerSend = true;
  sessionId?: string;
  conversationId?: string;
  threadId?: string;
  private _isReady = true;
  private _isPaused = false;
  private _isBusy = false;
  private _effort: EffortLevel = 'auto';
  private _history: Array<{ time: string; type: string; event: unknown }> = [];

  // Track calls for assertions
  startCalled = 0;
  stopCalled = 0;
  sendCalls: Array<{ message: string | unknown[]; options?: SessionSendOptions }> = [];
  compactCalls: string[] = [];
  contextPercentOverride?: number;
  compactThrows = false;
  /** Overrides the result event this session resolves with. */
  nextEvent?: Record<string, unknown>;
  /** Test seam for exercising real SessionManager/dispatcher send outcomes. */
  sendImplementation?: (
    message: string | unknown[],
    options?: SessionSendOptions,
  ) => Promise<TurnResult | { requestId: number; sent: boolean }>;
  /** Overrides `turnsSucceeded`, to simulate a turn the engine did not count. */
  turnsSucceededOverride?: number;

  get isReady() {
    return this._isReady;
  }
  get isPaused() {
    return this._isPaused;
  }
  get isBusy() {
    return this._isBusy;
  }

  setBusy(b: boolean) {
    this._isBusy = b;
  }
  setReady(r: boolean) {
    this._isReady = r;
  }

  async start(): Promise<this> {
    this.startCalled++;
    this.sessionId = `mock-session-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    return this;
  }

  stop(): void {
    this.stopCalled++;
  }

  pause(): void {
    this._isPaused = true;
  }

  resume(): void {
    this._isPaused = false;
  }

  async send(
    sent: string | unknown[],
    options?: SessionSendOptions,
  ): Promise<TurnResult | { requestId: number; sent: boolean }> {
    // The turn's limits note (turn-limits.test.ts) is left out of what the session records.
    const message = typeof sent === 'string' ? sent.replace(TURN_NOTE_RE, '') : sent;
    this.sendCalls.push({ message, options });
    if (options?.waitForComplete === false) {
      return { requestId: 1, sent: true };
    }
    if (this.sendImplementation) return await this.sendImplementation(message, options);
    return {
      text: `response to: ${typeof message === 'string' ? message : JSON.stringify(message)}`,
      event: this.nextEvent ?? { type: 'result', result: 'done' },
    };
  }

  private _settledSends(): Array<{ message: string | unknown[]; options?: SessionSendOptions }> {
    return this.sendCalls.filter((c) => c.options?.waitForComplete !== false);
  }

  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    return {
      // A fire-and-forget send has not settled a turn, so a real engine's counters
      // have not moved yet either.
      turns: this._settledSends().length,
      turnsSucceeded: this.turnsSucceededOverride ?? this._settledSends().length,
      toolCalls: 0,
      toolErrors: 0,
      tokensIn: 100,
      tokensOut: 50,
      cachedTokens: 0,
      costUsd: 0.01,
      isReady: this._isReady,
      startTime: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
      contextPercent: this.contextPercentOverride ?? 5,
      retries: 0,
      sessionId: this.sessionId,
      uptime: 60,
    };
  }

  getHistory(limit?: number): Array<{ time: string; type: string; event: unknown }> {
    const h = this._history;
    return limit ? h.slice(-limit) : h;
  }

  addHistory(entries: Array<{ time: string; type: string; event: unknown }>) {
    this._history.push(...entries);
  }

  getCost(): CostBreakdown {
    return {
      model: 'mock-model',
      tokensIn: 100,
      tokensOut: 50,
      cachedTokens: 0,
      pricing: { inputPer1M: 3, outputPer1M: 15, cachedPer1M: 0.3 },
      breakdown: { inputCost: 0.0003, cachedCost: 0, outputCost: 0.00075 },
      totalUsd: 0.00105,
    };
  }

  async compact(summary?: string): Promise<TurnResult | { requestId: number; sent: boolean }> {
    this.compactCalls.push(summary || '');
    if (this.compactThrows) throw new Error('compact unsupported');
    return { text: 'compacted', event: { type: 'result' } };
  }

  getEffort(): EffortLevel {
    return this._effort;
  }
  setEffort(level: EffortLevel): void {
    this._effort = level;
  }
  resolveModel(alias: string): string {
    return alias;
  }
}

// ─── Mock Factory ─────────────────────────────────────────────────────────

let mockSessions: MockSession[] = [];
let createdConfigs: SessionConfig[] = [];

/**
 * We intercept the _createSession private method to inject MockSession
 * instances instead of real PersistentClaudeSession / PersistentCodexSession.
 */
function patchCreateSession(manager: InstanceType<typeof SessionManager>): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (manager as any)._createSession = (_engine: string, _config: SessionConfig): ISession => {
    const mock = new MockSession();
    if (_engine === 'agy' && _config.resumeSessionId) mock.conversationId = _config.resumeSessionId;
    mockSessions.push(mock);
    createdConfigs.push(_config);
    return mock;
  };
}

// ─── Mock fs for persistence tests ──────────────────────────────────────────

// We mock the module-level persistence functions by mocking the node:fs module
// BEFORE importing SessionManager. However, SessionManager also uses fs for
// agents/skills/rules, so we only mock what we need.

// The kernel's run store writes under CLAWO_WF_DIR. Redirect it for the whole
// file: these tests use fixed run ids, and without this they would write into —
// and collide inside — the developer's real ~/.claw-orchestrator/wf.
const TEST_WF_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-sm-wf-'));
process.env.CLAWO_WF_DIR = TEST_WF_DIR;
// The session file's lock is a real file; keep it out of the developer's ~/.openclaw.
process.env.CLAWO_SESSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-sm-sessions-'));

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');

  // Only the two files SessionManager persists into the developer's real
  // ~/.openclaw are stubbed. Everything else passes through.
  //
  // This used to no-op every write in the process, which kept the home
  // directory clean and quietly broke any other code that touched the disk —
  // the run store writes its checkpoints through the same `fs`, so a
  // kernel-backed mode looked like it had lost every run. A mock that stubs a
  // whole module to protect two paths is a landmine; this one names them.
  const PROTECTED = ['claude-sessions.json', 'session-pids.json'];
  const isProtected = (p: unknown): boolean => typeof p === 'string' && PROTECTED.some((name) => p.includes(name));

  const existsSync = vi.fn((p: string) => (isProtected(p) ? false : actual.existsSync(p)));
  const readFileSync = vi.fn((p: string, enc?: string) =>
    isProtected(p) ? '[]' : actual.readFileSync(p, enc as BufferEncoding),
  );
  const writeFileSync = vi.fn((p: unknown, ...rest: unknown[]) => {
    if (isProtected(p)) return;
    (actual.writeFileSync as (...a: unknown[]) => void)(p, ...rest);
  });
  const appendFileSync = vi.fn((p: unknown, ...rest: unknown[]) => {
    if (isProtected(p)) return;
    (actual.appendFileSync as (...a: unknown[]) => void)(p, ...rest);
  });
  const openSync = vi.fn((p: unknown, ...rest: unknown[]) =>
    (actual.openSync as (...a: unknown[]) => number)(p, ...rest),
  );
  const writeSync = vi.fn((fd: unknown, ...rest: unknown[]) =>
    (actual.writeSync as (...a: unknown[]) => number)(fd, ...rest),
  );
  const mkdirSync = vi.fn((p: unknown, ...rest: unknown[]) => {
    if (isProtected(p)) return undefined;
    return (actual.mkdirSync as (...a: unknown[]) => string | undefined)(p, ...rest);
  });
  const renameSync = vi.fn((from: unknown, to: unknown) => {
    if (isProtected(from) || isProtected(to)) return;
    (actual.renameSync as (...a: unknown[]) => void)(from, to);
  });

  const shim = {
    existsSync,
    readFileSync,
    writeFileSync,
    appendFileSync,
    openSync,
    writeSync,
    mkdirSync,
    renameSync,
    // The async persistence path is stubbed wholesale: nothing else in the
    // codebase uses these callback forms.
    writeFile: vi.fn((_p: unknown, _d: unknown, cb: (err: null) => void) => cb(null)),
    rename: vi.fn((_o: unknown, _n: unknown, cb: (err: null) => void) => cb(null)),
    mkdir: vi.fn((_p: unknown, _opts: unknown, cb: (err: null) => void) => cb(null)),
    unlink: vi.fn((_p: unknown, cb: () => void) => cb()),
  };

  return { ...actual, ...shim, default: { ...actual, ...shim } };
});

// Import AFTER mocking fs
const { SessionManager } = await import('../session-manager.js');
const { Msg: AutoloopMsg } = await import('../autoloop/messages.js');
const { leaseIsStale, readLease } = await import('../kernel/store.js');
const { AUTOLOOP_PROOF_BYTES, AUTOLOOP_PROOF_RELPATH } = await import('./helpers/autoloop-owner-child.js');

// ─── Helpers ────────────────────────────────────────────────────────────────

function createManager(overrides?: Record<string, unknown>): InstanceType<typeof SessionManager> {
  const mgr = new SessionManager({
    claudeBin: 'mock-claude',
    maxConcurrentSessions: 5,
    sessionTtlMinutes: 120,
    defaultPermissionMode: 'acceptEdits',
    defaultEffort: 'auto',
    ...overrides,
  });
  patchCreateSession(mgr);
  return mgr;
}

function lastMock(): MockSession {
  return mockSessions[mockSessions.length - 1];
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('SessionManager', () => {
  let mgr: InstanceType<typeof SessionManager>;

  beforeEach(() => {
    // A standing forum of each test's own: messages to a session name do not wait for the next test's.
    process.env.CLAWO_STANDING_FORUM = `fm-agents-sm-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockSessions = [];
    createdConfigs = [];
    // Fresh run store per test. These cases use fixed run ids, and the store
    // now refuses to reuse one — which is the point, but it means the tests
    // have to start from an empty directory rather than leaking into each other.
    fs.rmSync(TEST_WF_DIR, { recursive: true, force: true });
    fs.mkdirSync(TEST_WF_DIR, { recursive: true });
    mgr = createManager();
  });

  afterEach(async () => {
    await mgr.shutdown();
    vi.useRealTimers();
  });

  // ─── Session Lifecycle ──────────────────────────────────────────────

  describe('session lifecycle', () => {
    it('startSession creates a session and returns SessionInfo', async () => {
      const info = await mgr.startSession({ name: 'test1', cwd: '/tmp' });

      expect(info.name).toBe('test1');
      expect(info.cwd).toBe('/tmp');
      expect(info.created).toBeDefined();
      expect(info.stats).toBeDefined();
      expect(info.stats.isReady).toBe(true);
      expect(lastMock().startCalled).toBe(1);
    });

    // ── "Do not save session to disk" means both stores.
    //
    //    The flag reached the engine (Claude Code's --no-session-persistence)
    //    but not this orchestrator's own registry, which is what auto-resume
    //    reads — so `clawo session-start x --skip-persistence` twice silently
    //    reattached to the first conversation.
    it('noSessionPersistence keeps the session out of the resume registry', async () => {
      await mgr.startSession({ name: 'ephemeral', cwd: '/tmp', noSessionPersistence: true });
      expect((mgr as unknown as { persistedSessions: Map<string, unknown> }).persistedSessions.has('ephemeral')).toBe(
        false,
      );
    });

    it('still registers an ordinary session', async () => {
      // Half the contract: skipping everything would be just as wrong.
      await mgr.startSession({ name: 'ordinary', cwd: '/tmp' });
      expect((mgr as unknown as { persistedSessions: Map<string, unknown> }).persistedSessions.has('ordinary')).toBe(
        true,
      );
    });

    // ── A resume id belongs to the engine that issued it.
    //
    //    A start under a registered name on another engine (an autoloop role
    //    rebound to a new engine) handed that engine the old engine's id.
    it('does not resume a conversation from another engine under the same name', async () => {
      const registry = (mgr as unknown as { persistedSessions: Map<string, Record<string, unknown>> })
        .persistedSessions;
      const entry = (name: string) => ({
        name,
        claudeSessionId: `${name}-claude-id`,
        cwd: '/tmp',
        engine: 'claude',
        originalCreated: '2026-11-15T00:00:00.000Z',
        lastResumed: '2026-11-15T00:00:00.000Z',
        lastActivity: 0,
      });
      registry.set('moved', entry('moved'));
      registry.set('stayed', entry('stayed'));

      await mgr.startSession({ name: 'moved', cwd: '/tmp', engine: 'codex' });
      expect(createdConfigs.at(-1)?.resumeSessionId).toBeUndefined();

      await mgr.startSession({ name: 'stayed', cwd: '/tmp', engine: 'claude' });
      expect(createdConfigs.at(-1)?.resumeSessionId).toBe('stayed-claude-id');
    });

    // The label a one-shot engine's session has before its first turn resumes nothing: a goal that kept it as its
    // conversation could not go on after its first visit.
    it.each(['cursor', 'opencode', 'grok'] as const)(
      'gives a goal no conversation id on %s before its turn',
      async (engine) => {
        await mgr.startSession({ name: 'g', cwd: '/tmp', engine });
        lastMock().sessionId = `${engine}-1798049596656-dz84`;
        const goal = mgr.goalSession('g')!;
        expect(goal.codexThreadId).toBeUndefined();
        lastMock().sessionId = `${engine}-live-abc`;
        expect(goal.codexThreadId).toBe(`${engine}-live-abc`);
      },
    );

    // Another process may have used the session since this one read its entry.
    it('drops an entry past its time from its own view only, not from the shared file', async () => {
      const internals = mgr as unknown as {
        persistedSessions: Map<string, Record<string, unknown>>;
        _persistDirty: Set<string>;
        _refreshPersisted(): void;
        _cleanupIdleSessions(): void;
      };
      internals._refreshPersisted = () => undefined;
      internals.persistedSessions.set('daily', { name: 'daily', lastActivity: Date.now() - 8 * 24 * 3_600_000 });
      internals._cleanupIdleSessions();
      expect(internals.persistedSessions.has('daily')).toBe(false);
      expect(internals._persistDirty.has('daily')).toBe(false);
    });

    // ── TTL cleanup must forget the PID it stopped.
    //
    //    `stopSession` deletes from `_activePids` and saves; the TTL path did
    //    not, so the map only ever grew and the next save rewrote dead PIDs to
    //    disk under the current owner. After an unclean exit those come back as
    //    orphan candidates and get probed — and a PID the OS has recycled to a
    //    coding-CLI-shaped process is killed.
    it('idle cleanup forgets the PID along with the session', async () => {
      await mgr.startSession({ name: 'idle-one', cwd: '/tmp' });
      const internals = mgr as unknown as {
        _activePids: Map<string, number>;
        sessions: Map<string, { lastActivity: number }>;
        _cleanupIdleSessions(): void;
      };
      internals._activePids.set('idle-one', 424242);
      internals.sessions.get('idle-one')!.lastActivity = 0; // long past the TTL

      internals._cleanupIdleSessions();

      expect(internals.sessions.has('idle-one')).toBe(false);
      expect(internals._activePids.has('idle-one')).toBe(false);
    });

    it('idle cleanup detaches the goal adapter listening to the session', async () => {
      await mgr.startSession({ name: 'idle-goal', cwd: '/tmp' });
      const internals = mgr as unknown as {
        sessions: Map<string, { lastActivity: number }>;
        _claudeGoals: Map<string, { detach(): void }>;
        _cleanupIdleSessions(): void;
      };
      const detach = vi.fn();
      internals._claudeGoals.set('idle-goal', { detach });
      internals.sessions.get('idle-goal')!.lastActivity = 0;

      internals._cleanupIdleSessions();

      expect(detach).toHaveBeenCalledOnce();
      expect(internals._claudeGoals.has('idle-goal')).toBe(false);
    });

    it('idle cleanup leaves a live session and its PID alone', async () => {
      await mgr.startSession({ name: 'busy-one', cwd: '/tmp' });
      const internals = mgr as unknown as {
        _activePids: Map<string, number>;
        sessions: Map<string, unknown>;
        _cleanupIdleSessions(): void;
      };
      internals._activePids.set('busy-one', 424243);

      internals._cleanupIdleSessions();

      expect(internals.sessions.has('busy-one')).toBe(true);
      expect(internals._activePids.get('busy-one')).toBe(424243);
    });

    // ── One proxy server, however many sessions start at once.
    //
    //    The `if (this._proxyPort)` guard is checked synchronously but the port
    //    is assigned inside listen()'s callback, several awaits later. Council
    //    and fanout start their agents with Promise.all under distinct names,
    //    and `_pendingSessions` only serialises per name — so two callers each
    //    bound a server and shutdown() closed only the last one.
    it('shares one proxy startup between concurrent callers', async () => {
      const internals = mgr as unknown as {
        _ensureProxyServer(): Promise<number | null>;
        _startProxyServer(): Promise<number | null>;
      };
      let starts = 0;
      internals._startProxyServer = async () => {
        starts++;
        await new Promise((r) => setTimeout(r, 20));
        return 4242;
      };

      const ports = await Promise.all([
        internals._ensureProxyServer(),
        internals._ensureProxyServer(),
        internals._ensureProxyServer(),
      ]);

      expect(starts).toBe(1);
      expect(ports).toEqual([4242, 4242, 4242]);
    });

    it('startSession returns existing session without re-creating', async () => {
      const info1 = await mgr.startSession({ name: 'dup', cwd: '/tmp' });
      const info2 = await mgr.startSession({ name: 'dup', cwd: '/other' });

      expect(info1.name).toBe(info2.name);
      expect(info1.existing).toBeUndefined();
      expect(info2).toMatchObject({ existing: true, cwd: '/tmp' });
      // Only one mock was created
      expect(mockSessions.length).toBe(1);
    });

    it("defaultCwd stands in for the server's own directory, and for nothing else", async () => {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-default-cwd-')));
      const gone = path.join(dir, 'gone');
      try {
        expect((await mgr.startSession({ name: 'd1', defaultCwd: dir })).cwd).toBe(dir);
        expect(mgr['sessions'].get('d1')!.config).not.toHaveProperty('defaultCwd');
        expect((await mgr.startSession({ name: 'd2', cwd: '/tmp', defaultCwd: dir })).cwd).toBe('/tmp');
        // A caller on another machine: its directory is not made here.
        expect((await mgr.startSession({ name: 'd3', defaultCwd: gone })).cwd).toBe(process.cwd());
        expect(fs.existsSync(gone)).toBe(false);
        // Where launchd or a container started the caller: no session works there, and none was asked to.
        expect((await mgr.startSession({ name: 'd5', defaultCwd: '/' })).cwd).toBe(process.cwd());
        // A session resumed by name keeps the directory it was started in.
        const registry = mgr['persistedSessions'] as unknown as Map<string, Record<string, unknown>>;
        registry.set('d4', { ...registry.get('d1'), name: 'd4', cwd: '/tmp' });
        expect((await mgr.startSession({ name: 'd4', defaultCwd: dir })).cwd).toBe('/tmp');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('startSession generates name if none provided', async () => {
      const info = await mgr.startSession({ cwd: '/tmp' });
      expect(info.name).toMatch(/^session-\d+$/);
    });

    it('stopSession removes the session', async () => {
      await mgr.startSession({ name: 'to-stop', cwd: '/tmp' });
      expect(mgr.listSessions().length).toBe(1);

      await mgr.stopSession('to-stop');
      expect(mgr.listSessions().length).toBe(0);
      expect(lastMock().stopCalled).toBe(1);
    });

    it('stopSession throws for unknown session', async () => {
      await expect(mgr.stopSession('nonexistent')).rejects.toThrow("Session 'nonexistent' not found");
    });

    it('listSessions returns all active sessions', async () => {
      await mgr.startSession({ name: 'a', cwd: '/tmp' });
      await mgr.startSession({ name: 'b', cwd: '/tmp' });
      await mgr.startSession({ name: 'c', cwd: '/tmp' });

      const list = mgr.listSessions();
      expect(list.length).toBe(3);
      expect(list.map((s) => s.name).sort()).toEqual(['a', 'b', 'c']);
    });

    it('getStatus returns detailed session info', async () => {
      await mgr.startSession({ name: 'status-test', cwd: '/tmp' });
      const status = mgr.getStatus('status-test');

      expect(status.name).toBe('status-test');
      expect(status.stats.uptime).toBeDefined();
      expect(status.stats.isReady).toBe(true);
    });

    it('getStatus throws for unknown session', () => {
      expect(() => mgr.getStatus('nope')).toThrow("Session 'nope' not found");
    });
  });

  // ─── Concurrent Session Guard ───────────────────────────────────────

  describe('concurrent session guard (_pendingSessions)', () => {
    it('deduplicates concurrent startSession calls for same name', async () => {
      // Launch two starts concurrently for the same name
      const [info1, info2] = await Promise.all([
        mgr.startSession({ name: 'concurrent', cwd: '/tmp' }),
        mgr.startSession({ name: 'concurrent', cwd: '/tmp' }),
      ]);

      expect(info1.name).toBe('concurrent');
      expect(info2.name).toBe('concurrent');
      expect([info1.existing, info2.existing]).toEqual([undefined, true]);
      // Only one underlying session should have been created
      expect(mockSessions.length).toBe(1);
    });

    it('allows creation of different names concurrently', async () => {
      const [a, b] = await Promise.all([
        mgr.startSession({ name: 'alpha', cwd: '/tmp' }),
        mgr.startSession({ name: 'beta', cwd: '/tmp' }),
      ]);

      expect(a.name).toBe('alpha');
      expect(b.name).toBe('beta');
      expect(mockSessions.length).toBe(2);
    });
  });

  // ─── Max Concurrent Sessions ────────────────────────────────────────

  describe('max concurrent sessions', () => {
    it('throws when limit is reached', async () => {
      const maxMgr = createManager({ maxConcurrentSessions: 2 });

      await maxMgr.startSession({ name: 's1', cwd: '/tmp' });
      await maxMgr.startSession({ name: 's2', cwd: '/tmp' });

      await expect(maxMgr.startSession({ name: 's3', cwd: '/tmp' })).rejects.toThrow(
        'Max concurrent sessions (2) reached',
      );

      await maxMgr.shutdown();
    });

    it('allows creation after stopping a session', async () => {
      const maxMgr = createManager({ maxConcurrentSessions: 2 });

      await maxMgr.startSession({ name: 's1', cwd: '/tmp' });
      await maxMgr.startSession({ name: 's2', cwd: '/tmp' });
      await maxMgr.stopSession('s1');

      // Now should succeed
      const info = await maxMgr.startSession({ name: 's3', cwd: '/tmp' });
      expect(info.name).toBe('s3');

      await maxMgr.shutdown();
    });
  });

  // ─── sendMessage ────────────────────────────────────────────────────

  describe('sendMessage', () => {
    it('sends message and returns output', async () => {
      await mgr.startSession({ name: 'msg-test', cwd: '/tmp' });
      const result = await mgr.sendMessage('msg-test', 'hello world');

      expect(result.output).toContain('hello world');
      expect(result.sessionId).toBeDefined();
      expect(lastMock().sendCalls.length).toBe(1);
      expect(lastMock().sendCalls[0].message).toBe('hello world');
    });

    it('throws for unknown session', async () => {
      await expect(mgr.sendMessage('nope', 'hi')).rejects.toThrow("Session 'nope' not found");
    });

    // agy resolves with `stop_reason: 'error'` while carrying a usable reply. That
    // must NOT become `SendResult.error`: openai-compat answers 502 on a non-empty
    // error and drops the text, and ultraplan discards the plan. The outcome is
    // recorded in the ledger instead, from the session's own counter.
    it('records a turn the engine did not count as ok:false without failing the caller', async () => {
      await mgr.startSession({ name: 'sr-error', cwd: '/tmp' });
      lastMock().nextEvent = { type: 'result', result: 'agy stopped early', stop_reason: 'error' };
      lastMock().turnsSucceededOverride = 0;
      const ledger = vi.mocked((await import('node:fs')).default.appendFileSync);
      ledger.mockClear();

      const result = await mgr.sendMessage('sr-error', 'hello');

      // The reply still reaches the caller.
      expect(result.error).toBeUndefined();
      expect(result.output).toContain('hello');
      const rows = ledger.mock.calls.map((c) => JSON.parse(String(c[1]))).filter((r) => r.session === 'sr-error');
      expect(rows).toHaveLength(1);
      expect(rows[0].ok).toBe(false);
    });

    // The guard: a session whose getStats() throws leaves both snapshots empty, so the
    // counter cannot be read. A telemetry failure must not be recorded as a failed turn —
    // the row falls back to what it meant before, "nothing was thrown".
    it('keeps ok:true when the counter cannot be read at all', async () => {
      await mgr.startSession({ name: 'sr-blind', cwd: '/tmp' });
      lastMock().getStats = () => {
        throw new Error('engine torn down');
      };
      const ledger = vi.mocked((await import('node:fs')).default.appendFileSync);
      ledger.mockClear();

      await mgr.sendMessage('sr-blind', 'hello');

      const rows = ledger.mock.calls.map((c) => JSON.parse(String(c[1]))).filter((r) => r.session === 'sr-blind');
      expect(rows).toHaveLength(1);
      expect(rows[0].ok).toBe(true);
    });

    // Positive control for the assertion above: the default event still reads as a
    // success, so `ok: false` above is the classification and not a constant.
    it('records a clean turn as ok in the ledger', async () => {
      await mgr.startSession({ name: 'sr-ok', cwd: '/tmp' });
      const ledger = vi.mocked((await import('node:fs')).default.appendFileSync);
      ledger.mockClear();

      const result = await mgr.sendMessage('sr-ok', 'hello');

      expect(result.error).toBeUndefined();
      const rows = ledger.mock.calls.map((c) => JSON.parse(String(c[1]))).filter((r) => r.session === 'sr-ok');
      expect(rows).toHaveLength(1);
      expect(rows[0].ok).toBe(true);
    });

    it('passes effort and plan options through', async () => {
      await mgr.startSession({ name: 'opts-test', cwd: '/tmp' });
      await mgr.sendMessage('opts-test', 'plan this', { effort: 'max', plan: true });

      const sendOpts = lastMock().sendCalls[0].options;
      expect(sendOpts).toBeDefined();
      expect(sendOpts!.effort).toBe('max');
      expect(sendOpts!.plan).toBe(true);
    });

    it('calls onChunk and onEvent callbacks via stream callbacks', async () => {
      await mgr.startSession({ name: 'cb-test', cwd: '/tmp' });
      const chunks: string[] = [];
      const events: unknown[] = [];

      // Override the mock's send to call callbacks
      const mock = lastMock();
      mock.send = async (message, options) => {
        mock.sendCalls.push({ message, options });
        if (options?.callbacks?.onText) options.callbacks.onText('chunk1');
        if (options?.callbacks?.onToolUse) options.callbacks.onToolUse({ tool: 'Read' });
        if (options?.callbacks?.onToolResult) options.callbacks.onToolResult({ result: 'ok' });
        return { text: 'done', event: { type: 'result' } };
      };

      await mgr.sendMessage('cb-test', 'test', {
        onChunk: (c) => chunks.push(c),
        onEvent: (e) => events.push(e),
      });

      expect(chunks).toEqual(['chunk1']);
      // onEvent should receive text, tool_use, and tool_result events
      expect(events.length).toBe(3);
    });

    // Each message's text arrives with nothing between it and the one before.
    it('starts the text after a tool call on a paragraph of its own, for every stream consumer', async () => {
      await mgr.startSession({ name: 'joined', cwd: '/tmp' });
      const mock = lastMock();
      mock.send = async (message, options) => {
        mock.sendCalls.push({ message, options });
        options?.callbacks?.onText?.('Checking the file.');
        options?.callbacks?.onToolUse?.({ tool: { name: 'Bash', input: {} } });
        options?.callbacks?.onText?.('Done.');
        return { text: 'Done.', event: { type: 'result' } };
      };
      const chunks: string[] = [];
      const texts: unknown[] = [];
      const out = await mgr.sendMessage('joined', 'test', {
        onChunk: (c) => chunks.push(c),
        onEvent: (e) => e.type === 'text' && texts.push(e.result),
      });
      expect(chunks).toEqual(['Checking the file.', '\n\nDone.']);
      expect(texts).toEqual(chunks);
      expect(out.output).toBe('Done.');
    });

    // Codex and Grok hand over their own events, each with a `type` of its own.
    it('says tool_use / tool_result on an engine event that has a type of its own', async () => {
      await mgr.startSession({ name: 'typed-events', cwd: '/tmp' });
      const mock = lastMock();
      mock.send = async (message, options) => {
        mock.sendCalls.push({ message, options });
        options?.callbacks?.onToolUse?.({ type: 'item.completed', item: { id: 'i1', type: 'command_execution' } });
        options?.callbacks?.onToolResult?.({ type: 'tool_call_update', toolCallId: 'c1', status: 'completed' });
        return { text: 'done', event: { type: 'result' } };
      };
      const events: Array<Record<string, unknown>> = [];
      await mgr.sendMessage('typed-events', 'test', { onEvent: (e) => events.push(e) });
      expect(events).toEqual([
        { type: 'tool_use', item: { id: 'i1', type: 'command_execution' } },
        { type: 'tool_result', toolCallId: 'c1', status: 'completed' },
      ]);
    });

    it("a send's signal stops its own turn, and drops it while it waits for another's", async () => {
      await mgr.startSession({ name: 'signal', cwd: '/tmp' });
      const session = lastMock();
      const ends: Array<(text: string) => void> = [];
      session.sendImplementation = () =>
        new Promise((resolve) => ends.push((text) => resolve({ text, event: { type: 'result' } })));
      const interrupt = vi.spyOn(mgr, 'interruptSession').mockImplementation(async () => {
        ends.at(-1)!('stopped');
        return { interrupted: true };
      });

      const first = new AbortController();
      const second = new AbortController();
      const running = mgr.sendMessage('signal', 'one', { signal: first.signal });
      const waiting = mgr.sendMessage('signal', 'two', { signal: second.signal });
      await vi.waitFor(() => expect(session.sendCalls).toHaveLength(1));

      second.abort();
      expect(interrupt).not.toHaveBeenCalled();
      first.abort();
      expect(interrupt).toHaveBeenCalledTimes(1);
      expect((await running).output).toBe('stopped');
      await expect(waiting).rejects.toThrow(/abort/i);
      expect(session.sendCalls).toHaveLength(1);
    });

    it('serializes concurrent sendMessage calls on the same session', async () => {
      // Two concurrent sends on the same session must NOT interleave —
      // PersistentClaudeSession's _streamCallbacks and TURN_COMPLETE listener
      // are single-slot, so without serialization the second caller would
      // receive the first caller's response.
      await mgr.startSession({ name: 'race-test', cwd: '/tmp' });
      const mock = lastMock();
      const log: string[] = [];

      // Replace send() with a slow, instrumented version that logs entry/exit.
      mock.send = async (message) => {
        const tag = String(message).replace(TURN_NOTE_RE, '');
        log.push(`enter:${tag}`);
        // Yield to the event loop so any concurrent caller would race here
        // if no mutex was holding them off.
        await new Promise((r) => setTimeout(r, 20));
        log.push(`exit:${tag}`);
        return { text: `reply:${tag}`, event: { type: 'result' } };
      };

      // Fire two sends in parallel — both should resolve with the correct
      // matching reply, and the log must show no interleaving.
      const [r1, r2] = await Promise.all([mgr.sendMessage('race-test', 'one'), mgr.sendMessage('race-test', 'two')]);

      expect(r1.output).toBe('reply:one');
      expect(r2.output).toBe('reply:two');
      // No interleaving: every enter must be immediately followed by its exit
      expect(log).toEqual(['enter:one', 'exit:one', 'enter:two', 'exit:two']);
    });

    it('does not deadlock subsequent sends after a failed send', async () => {
      // If the prior link in the chain rejects, the next caller must still
      // proceed (we catch in the chain hand-off so failures don't poison it).
      await mgr.startSession({ name: 'recover-test', cwd: '/tmp' });
      const mock = lastMock();
      let failedOnce = false;
      mock.send = async (message) => {
        if (!failedOnce) {
          failedOnce = true;
          throw new Error('boom');
        }
        return { text: `ok:${String(message).replace(TURN_NOTE_RE, '')}`, event: { type: 'result' } };
      };

      await expect(mgr.sendMessage('recover-test', 'first')).rejects.toThrow('boom');
      const r2 = await mgr.sendMessage('recover-test', 'second');
      expect(r2.output).toBe('ok:second');
    });
  });

  // ─── Model Resolution ───────────────────────────────────────────────

  describe('model resolution (_resolveModel)', () => {
    it('resolves known aliases (opus -> claude-opus-5-6)', async () => {
      await mgr.startSession({ name: 'alias-test', model: 'opus', cwd: '/tmp' });
      const list = mgr.listSessions();
      expect(list[0].model).toBe('claude-opus-5-6');
    });

    it('resolves sonnet alias', async () => {
      await mgr.startSession({ name: 'sonnet-test', model: 'sonnet', cwd: '/tmp' });
      const list = mgr.listSessions();
      expect(list[0].model).toBe('claude-sonnet-5-6');
    });

    it('resolves haiku alias', async () => {
      await mgr.startSession({ name: 'haiku-test', model: 'haiku', cwd: '/tmp' });
      const list = mgr.listSessions();
      expect(list[0].model).toBe('claude-haiku-5-5');
    });

    it('passes through unknown model strings as-is', async () => {
      await mgr.startSession({ name: 'custom-test', model: 'my-custom-model', cwd: '/tmp' });
      const list = mgr.listSessions();
      expect(list[0].model).toBe('my-custom-model');
    });

    it('respects modelOverrides over default aliases', async () => {
      await mgr.startSession({
        name: 'override-test',
        model: 'opus',
        modelOverrides: { opus: 'claude-opus-custom-v2' },
        cwd: '/tmp',
      });
      const list = mgr.listSessions();
      expect(list[0].model).toBe('claude-opus-custom-v2');
    });

    it('setModel updates model for a session', async () => {
      await mgr.startSession({ name: 'model-set', model: 'opus', cwd: '/tmp' });
      mgr.setModel('model-set', 'sonnet');
      const list = mgr.listSessions();
      expect(list[0].model).toBe('claude-sonnet-5-6');
    });

    // Engines do not share a model namespace: a Claude id handed to codex, agy,
    // grok or opencode names a model that CLI does not have.
    it('gives defaultModel only to an engine that runs that model', async () => {
      await mgr.shutdown();
      mgr = createManager({ defaultModel: 'opus', maxConcurrentSessions: 10 });
      const engines = ['claude', 'codex', 'codex-app', 'agy', 'grok', 'opencode'] as const;
      for (const engine of engines) await mgr.startSession({ name: `dm-${engine}`, cwd: '/tmp', engine });
      expect(createdConfigs.map((c) => [c.engine, c.model])).toEqual([
        ['claude', 'opus'],
        ['codex', undefined],
        ['codex-app', undefined],
        ['agy', undefined],
        ['grok', undefined],
        ['opencode', undefined],
      ]);
      // A model the caller names is theirs, whatever the engine.
      await mgr.startSession({ name: 'dm-explicit', cwd: '/tmp', engine: 'codex', model: 'opus' });
      expect(createdConfigs.at(-1)?.model).toBe('opus');
    });

    it('gives a non-Claude defaultModel to the engines that run it', async () => {
      await mgr.shutdown();
      mgr = createManager({ defaultModel: 'gpt-5.5', maxConcurrentSessions: 10 });
      for (const engine of ['codex', 'codex-app', 'grok'] as const) {
        await mgr.startSession({ name: `dm-${engine}`, cwd: '/tmp', engine });
      }
      expect(createdConfigs.map((c) => c.model)).toEqual(['gpt-5.5', 'gpt-5.5', undefined]);
    });
  });

  // ─── Grep Session ───────────────────────────────────────────────────

  describe('grepSession', () => {
    it('filters history entries by regex pattern', async () => {
      await mgr.startSession({ name: 'grep-test', cwd: '/tmp' });
      const mock = lastMock();
      mock.addHistory([
        { time: '2025-01-01T00:00:00Z', type: 'user', event: { text: 'hello world' } },
        { time: '2025-01-01T00:01:00Z', type: 'assistant', event: { text: 'foo bar' } },
        { time: '2025-01-01T00:02:00Z', type: 'user', event: { text: 'hello again' } },
        { time: '2025-01-01T00:03:00Z', type: 'tool', event: { text: 'something else' } },
      ]);

      const results = await mgr.grepSession('grep-test', 'hello');
      expect(results.length).toBe(2);
      expect(results[0].type).toBe('user');
      expect(results[1].type).toBe('user');
    });

    it('respects limit parameter', async () => {
      await mgr.startSession({ name: 'grep-limit', cwd: '/tmp' });
      const mock = lastMock();
      mock.addHistory(
        Array.from({ length: 100 }, (_, i) => ({
          time: `2025-01-01T00:${String(i).padStart(2, '0')}:00Z`,
          type: 'user',
          event: { text: `message ${i}` },
        })),
      );

      const results = await mgr.grepSession('grep-limit', 'message', 5);
      expect(results.length).toBe(5);
    });

    it('is case-insensitive', async () => {
      await mgr.startSession({ name: 'grep-ci', cwd: '/tmp' });
      lastMock().addHistory([
        { time: '2025-01-01T00:00:00Z', type: 'user', event: { text: 'Hello World' } },
        { time: '2025-01-01T00:01:00Z', type: 'user', event: { text: 'HELLO AGAIN' } },
      ]);

      const results = await mgr.grepSession('grep-ci', 'hello');
      expect(results.length).toBe(2);
    });

    it('returns empty array when no matches', async () => {
      await mgr.startSession({ name: 'grep-empty', cwd: '/tmp' });
      lastMock().addHistory([{ time: '2025-01-01T00:00:00Z', type: 'user', event: { text: 'nothing here' } }]);

      const results = await mgr.grepSession('grep-empty', 'zzz_not_found');
      expect(results.length).toBe(0);
    });

    it('throws for unknown session', async () => {
      await expect(mgr.grepSession('nope', 'test')).rejects.toThrow("Session 'nope' not found");
    });
  });

  // ─── setEffort ──────────────────────────────────────────────────────

  describe('setEffort', () => {
    it('updates effort on the session', async () => {
      await mgr.startSession({ name: 'effort-test', cwd: '/tmp' });
      mgr.setEffort('effort-test', 'max');

      expect(lastMock().getEffort()).toBe('max');
    });

    it('throws for unknown session', () => {
      expect(() => mgr.setEffort('nope', 'high')).toThrow("Session 'nope' not found");
    });
  });

  // ─── compactSession ─────────────────────────────────────────────────

  describe('compactSession', () => {
    it('calls compact on the underlying session', async () => {
      await mgr.startSession({ name: 'compact-test', cwd: '/tmp' });
      await mgr.compactSession('compact-test', 'summarize this');
      expect(lastMock().compactCalls).toEqual(['summarize this']);
    });

    it('works without summary', async () => {
      await mgr.startSession({ name: 'compact-test2', cwd: '/tmp' });
      await mgr.compactSession('compact-test2');
      expect(lastMock().compactCalls).toEqual(['']);
    });
  });

  // ─── generated images ───────────────────────────────────────────────

  describe('generated images', () => {
    it('surfaces the images an engine attached to its result', async () => {
      await mgr.startSession({ name: 'img', cwd: '/tmp', engine: 'codex' });
      lastMock().sendImplementation = async () => ({
        text: 'drawn',
        event: { type: 'result', generated_images: [{ path: '/g/a.png' }, { bogus: true }] },
      });
      const result = await mgr.sendMessage('img', 'draw');
      expect(result.images).toEqual([{ path: '/g/a.png' }]);
    });

    it('returns the videos an engine reports on its result event', async () => {
      await mgr.startSession({ name: 'vid', cwd: '/tmp', engine: 'grok' });
      lastMock().sendImplementation = async () => ({
        text: 'filmed',
        event: {
          type: 'result',
          generated_images: [{ path: '/g/still.jpg' }],
          generated_videos: [{ path: '/g/clip.mp4', revisedPrompt: 'a boat' }, { nope: 1 }],
        },
      });
      const result = await mgr.sendMessage('vid', 'film');
      expect(result.images).toEqual([{ path: '/g/still.jpg' }]);
      expect(result.videos).toEqual([{ path: '/g/clip.mp4', revisedPrompt: 'a boat' }]);
    });

    it('leaves the field out when there are none', async () => {
      await mgr.startSession({ name: 'noimg', cwd: '/tmp' });
      const result = await mgr.sendMessage('noimg', 'hi');
      expect(result).not.toHaveProperty('images');
      expect(result).not.toHaveProperty('videos');
    });
  });

  // ─── autoCompactPercent ─────────────────────────────────────────────

  describe('autoCompactPercent', () => {
    it('compacts before a send once context reaches the threshold', async () => {
      await mgr.startSession({ name: 'ac-hit', cwd: '/tmp', autoCompactPercent: 85 });
      const mock = lastMock();
      mock.contextPercentOverride = 85;
      await mgr.sendMessage('ac-hit', 'hello');
      expect(mock.compactCalls).toEqual(['']);
      expect(mock.sendCalls.map((c) => c.message)).toEqual(['hello']);
    });

    it('leaves the session alone below the threshold or when unset', async () => {
      await mgr.startSession({ name: 'ac-below', cwd: '/tmp', autoCompactPercent: 85 });
      lastMock().contextPercentOverride = 84;
      await mgr.sendMessage('ac-below', 'hello');
      expect(lastMock().compactCalls).toEqual([]);

      await mgr.startSession({ name: 'ac-off', cwd: '/tmp' });
      lastMock().contextPercentOverride = 99;
      await mgr.sendMessage('ac-off', 'hello');
      expect(lastMock().compactCalls).toEqual([]);
    });

    it('still sends when the compact fails', async () => {
      await mgr.startSession({ name: 'ac-fail', cwd: '/tmp', autoCompactPercent: 50 });
      const mock = lastMock();
      mock.contextPercentOverride = 90;
      mock.compactThrows = true;
      await mgr.sendMessage('ac-fail', 'hello');
      expect(mock.sendCalls.map((c) => c.message)).toEqual(['hello']);
    });

    it('does not send a message interrupted while the compact runs, and sends the next', async () => {
      await mgr.startSession({ name: 'ac-int', cwd: '/tmp', autoCompactPercent: 50 });
      const mock = lastMock();
      mock.contextPercentOverride = 90;
      Object.assign(mock, { interruptTurn: () => true });
      let compacted!: () => void;
      mock.compact = () => new Promise((r) => (compacted = () => r({ text: '', event: { type: 'result' } })));
      const sent = mgr.sendMessage('ac-int', 'the wrong one');
      const failed = expect(sent).rejects.toThrow(/interrupted/);
      await vi.waitFor(() => expect(compacted).toBeDefined());
      await mgr.interruptSession('ac-int');
      compacted();
      await failed;
      expect(mock.sendCalls).toEqual([]);
      mock.contextPercentOverride = 5;
      await mgr.sendMessage('ac-int', 'the right one');
      expect(mock.sendCalls.map((c) => c.message)).toEqual(['the right one']);
    });

    it.each([0, 100, Number.NaN])('rejects an out-of-range threshold (%s)', async (value) => {
      await expect(mgr.startSession({ name: 'ac-bad', cwd: '/tmp', autoCompactPercent: value })).rejects.toThrow(
        'autoCompactPercent must be a number from 1 to 99',
      );
    });
  });

  // ─── getCost ────────────────────────────────────────────────────────

  describe('getCost', () => {
    it('returns cost breakdown from session', async () => {
      await mgr.startSession({ name: 'cost-test', cwd: '/tmp' });
      const cost = mgr.getCost('cost-test');
      expect(cost.model).toBe('mock-model');
      expect(cost.totalUsd).toBeGreaterThan(0);
    });
  });

  // ─── Inbox (cross-session messaging) ────────────────────────────────

  describe('inbox / sessionSendTo', () => {
    it('delivers message directly to idle session', async () => {
      await mgr.startSession({ name: 'sender', cwd: '/tmp' });
      await mgr.startSession({ name: 'receiver', cwd: '/tmp' });

      const receiverMock = mockSessions[1]; // second session is receiver
      receiverMock.setBusy(false);
      receiverMock.setReady(true);

      const result = await mgr.sessionSendTo('sender', 'receiver', 'hello from sender');
      expect(result.delivered).toBe(true);
      expect(result.queued).toBe(false);

      // The receiver should have received a send call with cross-session XML wrapper
      expect(receiverMock.sendCalls.length).toBe(1);
      const msg = receiverMock.sendCalls[0].message as string;
      expect(msg).toContain('<cross-session-message');
      expect(msg).toContain('from="sender"');
      expect(msg).toContain('hello from sender');
    });

    it('queues message when target is busy', async () => {
      await mgr.startSession({ name: 'sender', cwd: '/tmp' });
      await mgr.startSession({ name: 'busy-recv', cwd: '/tmp' });

      const receiverMock = mockSessions[1];
      receiverMock.setBusy(true);

      const result = await mgr.sessionSendTo('sender', 'busy-recv', 'queued msg');
      expect(result.delivered).toBe(false);
      expect(result.queued).toBe(true);

      // Check inbox
      const inbox = mgr.sessionInbox('busy-recv');
      expect(inbox.length).toBe(1);
      expect(inbox[0].text).toBe('queued msg');
      expect(inbox[0].from).toBe('sender');
      expect(inbox[0].read).toBe(false);
    });

    it('queues message when target is not ready', async () => {
      await mgr.startSession({ name: 'sender', cwd: '/tmp' });
      await mgr.startSession({ name: 'notready', cwd: '/tmp' });

      const receiverMock = mockSessions[1];
      receiverMock.setBusy(false);
      receiverMock.setReady(false);

      const result = await mgr.sessionSendTo('sender', 'notready', 'queued msg');
      expect(result.delivered).toBe(false);
      expect(result.queued).toBe(true);
    });

    it('broadcast sends to all other sessions', async () => {
      await mgr.startSession({ name: 'broadcaster', cwd: '/tmp' });
      await mgr.startSession({ name: 'recv1', cwd: '/tmp' });
      await mgr.startSession({ name: 'recv2', cwd: '/tmp' });

      const result = await mgr.sessionSendTo('broadcaster', '*', 'broadcast msg');
      expect(result.delivered).toBe(true);

      // Both receivers should have gotten the message
      expect(mockSessions[1].sendCalls.length).toBe(1);
      expect(mockSessions[2].sendCalls.length).toBe(1);
      // Broadcaster should NOT have gotten its own message
      expect(mockSessions[0].sendCalls.length).toBe(0);
    });

    it('throws when sender session does not exist', async () => {
      await mgr.startSession({ name: 'target', cwd: '/tmp' });
      await expect(mgr.sessionSendTo('ghost', 'target', 'hi')).rejects.toThrow("Sender session 'ghost' not found");
    });

    it('throws when target session does not exist', async () => {
      await mgr.startSession({ name: 'sender', cwd: '/tmp' });
      await expect(mgr.sessionSendTo('sender', 'ghost', 'hi')).rejects.toThrow("Target session 'ghost' not found");
    });

    it('sessionInbox returns unread messages by default', async () => {
      await mgr.startSession({ name: 's1', cwd: '/tmp' });
      await mgr.startSession({ name: 's2', cwd: '/tmp' });
      mockSessions[1].setBusy(true);

      await mgr.sessionSendTo('s1', 's2', 'msg1');
      await mgr.sessionSendTo('s1', 's2', 'msg2');

      const unread = mgr.sessionInbox('s2');
      expect(unread.length).toBe(2);

      const all = mgr.sessionInbox('s2', false);
      expect(all.length).toBe(2);
    });

    it('sessionDeliverInbox delivers queued messages', async () => {
      await mgr.startSession({ name: 's1', cwd: '/tmp' });
      await mgr.startSession({ name: 's2', cwd: '/tmp' });
      mockSessions[1].setBusy(true);

      await mgr.sessionSendTo('s1', 's2', 'queued1');
      await mgr.sessionSendTo('s1', 's2', 'queued2');

      mockSessions[1].setBusy(false);

      const delivered = await mgr.sessionDeliverInbox('s2');
      expect(delivered).toBe(2);

      // Messages should be marked as read
      const unread = mgr.sessionInbox('s2');
      expect(unread.length).toBe(0);
    });

    it('stopping a session drops its queued messages, so a new session under the name starts empty', async () => {
      await mgr.startSession({ name: 's1', cwd: '/tmp' });
      await mgr.startSession({ name: 's2', cwd: '/tmp' });
      mockSessions[1].setBusy(true);
      await mgr.sessionSendTo('s1', 's2', 'for the old s2');

      await mgr.stopSession('s2');
      await mgr.startSession({ name: 's2', cwd: '/tmp' });
      expect(mgr.sessionInbox('s2', false)).toEqual([]);
    });

    it('keeps the queued messages of a session stopped to be resumed', async () => {
      await mgr.startSession({ name: 's1', cwd: '/tmp' });
      await mgr.startSession({ name: 's2', cwd: '/tmp' });
      mockSessions[1].setBusy(true);
      await mgr.sessionSendTo('s1', 's2', 'still for s2');

      await mgr.stopSession('s2', { keepPersisted: true });
      await mgr.startSession({ name: 's2', cwd: '/tmp' });
      expect(mgr.sessionInbox('s2').map((m) => m.text)).toEqual(['still for s2']);
    });

    it('sessionDeliverInbox returns 0 when inbox is empty', async () => {
      await mgr.startSession({ name: 'empty-inbox', cwd: '/tmp' });
      const delivered = await mgr.sessionDeliverInbox('empty-inbox');
      expect(delivered).toBe(0);
    });

    it('the inbox shows the newest MAX_INBOX_SIZE messages, read or not', async () => {
      await mgr.startSession({ name: 's1', cwd: '/tmp' });
      await mgr.startSession({ name: 's2', cwd: '/tmp' });
      mockSessions[1].setBusy(true);

      // Fill inbox to MAX_INBOX_SIZE (200)
      for (let i = 0; i < 200; i++) {
        await mgr.sessionSendTo('s1', 's2', `msg-${i}`);
      }

      let inbox = mgr.sessionInbox('s2', false);
      expect(inbox.length).toBe(200);

      // The inbox is a view of the session forum: changing an entry changes nothing there.
      inbox[0].read = true;
      expect(mgr.sessionInbox('s2')).toHaveLength(200);

      // One more: the oldest drops out of the view
      await mgr.sessionSendTo('s1', 's2', 'overflow-msg');
      inbox = mgr.sessionInbox('s2', false);
      expect(inbox.length).toBe(200);
      expect(inbox.find((m) => m.text === 'msg-0')).toBeUndefined();
      expect(inbox.find((m) => m.text === 'msg-1')).toBeDefined();
      // overflow should be the last
      expect(inbox[inbox.length - 1].text).toBe('overflow-msg');
    });

    it('evicts oldest unread if no read messages exist', async () => {
      await mgr.startSession({ name: 's1', cwd: '/tmp' });
      await mgr.startSession({ name: 's2', cwd: '/tmp' });
      mockSessions[1].setBusy(true);

      for (let i = 0; i < 200; i++) {
        await mgr.sessionSendTo('s1', 's2', `msg-${i}`);
      }

      // All unread — send one more
      await mgr.sessionSendTo('s1', 's2', 'overflow-unread');
      const inbox = mgr.sessionInbox('s2', false);
      expect(inbox.length).toBe(200);
      // First message should have been evicted
      expect(inbox.find((m) => m.text === 'msg-0')).toBeUndefined();
      expect(inbox[inbox.length - 1].text).toBe('overflow-unread');
    });

    it('includes summary in cross-session message when provided', async () => {
      await mgr.startSession({ name: 's1', cwd: '/tmp' });
      await mgr.startSession({ name: 's2', cwd: '/tmp' });

      await mgr.sessionSendTo('s1', 's2', 'detailed message', 'TL;DR summary');

      const msg = mockSessions[1].sendCalls[0].message as string;
      expect(msg).toContain('summary="TL;DR summary"');
    });

    it('escapes XML special characters in from and summary', async () => {
      await mgr.startSession({ name: 'a<b', cwd: '/tmp' });
      await mgr.startSession({ name: 'recv', cwd: '/tmp' });

      await mgr.sessionSendTo('a<b', 'recv', 'test', 'say "hi" & <bye>');

      const msg = mockSessions[1].sendCalls[0].message as string;
      expect(msg).toContain('from="a&lt;b"');
      expect(msg).toContain('summary="say &quot;hi&quot; &amp; &lt;bye&gt;"');
    });
  });

  // ─── Team tools (issue #48 regression guard) ────────────────────────────
  // Claude Code CLI does not expose `/team` or `@teammate` syntax. team_list
  // and team_send must use the virtual-team / inbox layer for every engine.

  describe('teamList / teamSend (virtual team across all engines)', () => {
    it('teamList returns virtual team list for claude engine (no /team command)', async () => {
      await mgr.startSession({ name: 'lead', cwd: '/tmp', engine: 'claude' });
      await mgr.startSession({ name: 'helper', cwd: '/tmp', engine: 'claude' });

      const out = await mgr.teamList('lead');

      expect(out).toContain('Virtual team');
      expect(out).toContain('helper');
      expect(out).toContain('claude');
      // Critically, the caller's session must NOT have been sent the literal '/team' string
      expect(mockSessions[0].sendCalls.find((c) => c.message === '/team')).toBeUndefined();
    });

    it('teamList omits the calling session and reports "No other active sessions" when alone', async () => {
      await mgr.startSession({ name: 'solo', cwd: '/tmp', engine: 'claude' });
      const out = await mgr.teamList('solo');
      expect(out).toBe('No other active sessions');
    });

    it('teamSend routes via cross-session inbox for claude engine (no @teammate command)', async () => {
      await mgr.startSession({ name: 'sender', cwd: '/tmp', engine: 'claude' });
      await mgr.startSession({ name: 'receiver', cwd: '/tmp', engine: 'claude' });

      const result = await mgr.teamSend('sender', 'receiver', 'please review');

      // Sender must NOT have been sent a literal '@receiver ...' string
      expect(
        mockSessions[0].sendCalls.find((c) => typeof c.message === 'string' && c.message.startsWith('@')),
      ).toBeUndefined();
      // Receiver got a cross-session-message envelope instead
      expect(mockSessions[1].sendCalls.length).toBe(1);
      const msg = mockSessions[1].sendCalls[0].message as string;
      expect(msg).toContain('<cross-session-message');
      expect(msg).toContain('from="sender"');
      expect(msg).toContain('please review');
      expect(result.output).toContain('delivered');
    });

    it('teamSend throws clearly when teammate session does not exist', async () => {
      await mgr.startSession({ name: 'lone', cwd: '/tmp', engine: 'claude' });
      await expect(mgr.teamSend('lone', 'ghost', 'hi')).rejects.toThrow("Target session 'ghost' not found");
    });
  });

  // ─── Ultraplan / Ultrareview ────────────────────────────────────────
  //
  // Both are kernel runs now, so these drive the real path — a temp run store
  // and stubbed node executors — instead of stubbing `fanoutStart`, which
  // ultrareview no longer calls. The assertions moved with them: what used to be
  // checked on the arguments handed to `fanoutStart` is now checked on the spec
  // that reached the kernel, which is the thing that actually gets executed.

  describe('ultraplan / ultrareview', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let started: any[];

    beforeEach(() => {
      started = [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const kernel = (mgr as any).kernel;
      for (const kind of ['agent', 'fanout'] as const) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        kernel.setExecutor(kind, async (nodeSpec: any) => {
          started.push(nodeSpec);
          // Park so the run stays `running` while the assertions look at it.
          await new Promise((r) => setTimeout(r, 50));
          return { ok: true, output: 'stub' };
        });
      }
    });

    it('ultraplanStart creates a result with running status', async () => {
      const result = await mgr.ultraplanStart('build a feature', { cwd: '/tmp' });
      expect(result.id).toMatch(/^ultraplan-/);
      expect(result.status).toBe('running');
      expect(result.sessionName).toContain('ultraplan-');
      expect(result.startTime).toBeDefined();
    });

    it('ultraplanStatus returns the result by id, from disk', async () => {
      const result = await mgr.ultraplanStart('plan task', { cwd: '/tmp' });
      const status = mgr.ultraplanStatus(result.id);
      expect(status).toBeDefined();
      expect(status!.id).toBe(result.id);
      expect(status!.status).toBe('running');
    });

    it('plans in plan mode at max effort', async () => {
      await mgr.ultraplanStart('plan task', { cwd: '/tmp' });
      expect(started[0]).toMatchObject({ kind: 'agent', permissionMode: 'plan', effort: 'max' });
    });

    it('plans read-only on the engine the defaults file names, with that engine’s own model', async () => {
      await mgr.ultraplanStart('plan task', { cwd: '/tmp' });
      expect(started[0]).toMatchObject({ engine: 'claude', model: 'opus', sandboxMode: 'read-only' });
      const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-sm-ultraplan-'));
      process.env.CLAWO_CONFIG = path.join(cfgDir, 'config.json');
      try {
        // codex and opencode take no plan mode: the sandbox is what keeps the planner from writing.
        fs.writeFileSync(process.env.CLAWO_CONFIG, JSON.stringify({ defaults: { engine: 'codex' } }));
        await mgr.ultraplanStart('plan task', { cwd: '/tmp' });
        expect(started[1]).toMatchObject({ engine: 'codex', permissionMode: 'plan', sandboxMode: 'read-only' });
        expect(started[1].model).toBeUndefined();
      } finally {
        delete process.env.CLAWO_CONFIG;
        fs.rmSync(cfgDir, { recursive: true, force: true });
      }
    });

    it('ultraplanStatus returns undefined for unknown id', () => {
      expect(mgr.ultraplanStatus('nonexistent')).toBeUndefined();
    });

    it('ultrareviewStart creates result with running status', async () => {
      const result = await mgr.ultrareviewStart('/tmp', { agentCount: 3 });
      expect(result.id).toMatch(/^ultrareview-/);
      expect(result.status).toBe('running');
      expect(result.agentCount).toBe(3);
      // The fan-out id and the run id are the same thing now.
      expect(result.councilId).toBe(result.id);
    });

    it('runs reviewers read-only (plan mode) and fans out with synthesis', async () => {
      await mgr.ultrareviewStart('/tmp', { agentCount: 2, engines: ['claude', 'codex'] });
      const spec = started[0];
      expect(spec.kind).toBe('fanout');
      expect(spec.synthesize).toBe(true);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect(spec.agents.every((a: any) => a.permissionMode === 'plan')).toBe(true);
      expect(spec.agents.map((a: { engine: string }) => a.engine)).toEqual(['claude', 'codex']);
    });

    it('ultrareviewStart clamps agentCount', async () => {
      // agentCount: 0 is falsy, so `0 || 5` defaults to 5
      expect((await mgr.ultrareviewStart('/tmp', { agentCount: 0 })).agentCount).toBe(5);
      expect((await mgr.ultrareviewStart('/tmp', { agentCount: 1 })).agentCount).toBe(1);
      expect((await mgr.ultrareviewStart('/tmp', { agentCount: 50 })).agentCount).toBe(20);
    });

    it('ultrareviewStatus returns undefined for unknown id', () => {
      expect(mgr.ultrareviewStatus('nonexistent')).toBeUndefined();
    });

    it('ultrareviewStatus returns the stored result', async () => {
      const result = await mgr.ultrareviewStart('/tmp');
      const status = mgr.ultrareviewStatus(result.id);
      expect(status).toBeDefined();
      expect(status!.id).toBe(result.id);
    });

    it('keeps results readable after the run finishes — no 30-minute eviction', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const kernel = (mgr as any).kernel;
      kernel.setExecutor('fanout', async () => ({
        ok: true,
        output: 'done',
        data: { task: 't', agentCount: 1, results: [{ agent: 'a', ok: true, output: 'found a bug' }] },
      }));
      const result = await mgr.ultrareviewStart('/tmp', { agentCount: 1 });
      await kernel.wait(result.id);
      const status = mgr.ultrareviewStatus(result.id);
      expect(status!.status).toBe('completed');
      expect(status!.findings).toContain('found a bug');
    });
  });

  // Through the real agent node: a spec field the executor drops would pass a
  // spec-level assertion and still reach the session without it.
  it('gives the ultraplan session the plan-only instruction', async () => {
    const result = await mgr.ultraplanStart('plan task', { cwd: '/tmp' });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (mgr as any).kernel.wait(result.id);
    expect(createdConfigs).toHaveLength(1);
    expect(createdConfigs[0].appendSystemPrompt).toContain('plan only');
  });

  // ─── Health ─────────────────────────────────────────────────────────

  describe('health', () => {
    it('returns health with no sessions', () => {
      const h = mgr.health();
      expect(h.ok).toBe(true);
      expect(h.sessions).toBe(0);
      expect(h.sessionNames).toEqual([]);
      expect(h.details).toEqual([]);
    });

    it('returns health with active sessions', async () => {
      await mgr.startSession({ name: 'h1', cwd: '/tmp' });
      await mgr.startSession({ name: 'h2', cwd: '/tmp' });

      const h = mgr.health();
      expect(h.sessions).toBe(2);
      expect(h.sessionNames.sort()).toEqual(['h1', 'h2']);
      expect(h.details.length).toBe(2);
      expect(h.details[0].ready).toBe(true);
      expect(h.details[0].turns).toBeDefined();
    });

    it('counts what a session spent before its engine was restarted, as session_list does', async () => {
      await mgr.startSession({ name: 'h', cwd: '/tmp' });
      await mgr.sendMessage('h', 'hello');
      await mgr.switchModel('h', 'sonnet');
      const listed = mgr.listSessions()[0];
      expect(listed.stats.turns).toBe(1);
      expect(mgr.health().details[0]).toMatchObject({
        turns: 1,
        turnsSucceeded: 1,
        costUsd: listed.costUsd,
      });
    });
  });

  // ─── Shutdown ───────────────────────────────────────────────────────

  describe('shutdown', () => {
    it('stops all sessions', async () => {
      await mgr.startSession({ name: 'shutdown1', cwd: '/tmp' });
      await mgr.startSession({ name: 'shutdown2', cwd: '/tmp' });

      const mock1 = mockSessions[0];
      const mock2 = mockSessions[1];

      await mgr.shutdown();

      expect(mock1.stopCalled).toBe(1);
      expect(mock2.stopCalled).toBe(1);
      expect(mgr.listSessions().length).toBe(0);
    });

    it('clears cleanup timer', async () => {
      // After shutdown, the cleanup timer should be cleared
      // We can verify by checking that no cleanup runs after shutdown
      await mgr.shutdown();

      // Create a fresh manager to verify the timer cleanup logic path
      const mgr2 = createManager();
      // Access the private timer to verify it exists
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((mgr2 as any).cleanupTimer).not.toBeNull();
      await mgr2.shutdown();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((mgr2 as any).cleanupTimer).toBeNull();
    });

    it('cancels live kernel runs (there are no per-mode timers left to clear)', async () => {
      // Ultrareview used to keep a `setInterval` per review and a map of
      // results, both torn down here. Every mode is a kernel run now, so
      // shutdown has exactly one thing to stop.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const kernel = (mgr as any).kernel;
      let cancelled = false;
      kernel.setExecutor('fanout', async (_n: unknown, ctx: { signal: { aborted: boolean } }) => {
        for (let i = 0; i < 200; i++) {
          if (ctx.signal.aborted) {
            cancelled = true;
            return { ok: false, error: 'cancelled' };
          }
          await new Promise((r) => setTimeout(r, 5));
        }
        return { ok: true };
      });

      const review = await mgr.ultrareviewStart('/tmp');
      await vi.waitFor(() => expect(mgr.ultrareviewStatus(review.id)?.status).toBe('running'));
      await mgr.shutdown();
      expect(cancelled).toBe(true);
    });

    it('is idempotent', async () => {
      await mgr.startSession({ name: 'idempotent', cwd: '/tmp' });
      await mgr.shutdown();
      // Second shutdown should not throw
      await mgr.shutdown();
    });

    it('stops a session that is still starting, and starts no other', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const create = (mgr as any)._createSession;
      let up: (() => void) | undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (mgr as any)._createSession = (...a: unknown[]) => {
        const m = create(...a) as MockSession;
        m.start = async () => {
          await new Promise<void>((r) => (up = r));
          return m;
        };
        return m;
      };
      const failed = expect(mgr.startSession({ name: 'slow', cwd: '/tmp' })).rejects.toThrow('shut down');
      await vi.waitFor(() => expect(up).toBeDefined());
      await mgr.shutdown();
      // Its process goes with the manager, whether or not the start ever ends.
      expect(lastMock().stopCalled).toBe(1);
      up!();
      await failed;
      expect(mgr.listSessions()).toEqual([]);
      await expect(mgr.startSession({ name: 'late', cwd: '/tmp' })).rejects.toThrow('shut down');
      expect(mockSessions).toHaveLength(1);
    });
  });

  // ─── TTL Cleanup ────────────────────────────────────────────────────

  describe('TTL cleanup', () => {
    it('cleans up sessions that exceed TTL', async () => {
      const shortTtlMgr = createManager({ sessionTtlMinutes: 1 });

      await shortTtlMgr.startSession({ name: 'ttl-test', cwd: '/tmp' });
      expect(shortTtlMgr.listSessions().length).toBe(1);

      // Advance time past the TTL (1 minute = 60_000ms) + cleanup interval (60_000ms)
      vi.advanceTimersByTime(2 * 60_000);

      expect(shortTtlMgr.listSessions().length).toBe(0);

      await shortTtlMgr.shutdown();
    });
  });

  describe('TTL cleanup after a long turn', () => {
    it('counts idle time from the end of a turn, not from its start', async () => {
      const m = createManager({ sessionTtlMinutes: 1 });
      await m.startSession({ name: 'long', cwd: '/tmp' });
      let finish!: () => void;
      lastMock().sendImplementation = () =>
        new Promise((r) => (finish = () => r({ text: 'done', event: { type: 'result' } })));
      const sent = m.sendMessage('long', 'go');
      await vi.waitFor(() => expect(lastMock().sendCalls).toHaveLength(1));
      // Past the TTL with no cleanup in between, then the turn ends.
      vi.setSystemTime(Date.now() + 61 * 60_000);
      finish();
      await sent;
      vi.advanceTimersByTime(60_000);
      expect(m.hasSession('long')).toBe(true);
      vi.advanceTimersByTime(2 * 60_000);
      expect(m.hasSession('long')).toBe(false);
      await m.shutdown();
    });
  });

  describe('a session whose engine process has exited', () => {
    const dead = async (extra: Partial<SessionConfig> = {}) => {
      await mgr.startSession({ name: 'x', cwd: '/tmp', ...extra });
      await mgr.sendMessage('x', 'first');
      const old = lastMock();
      old.setReady(false);
      return old;
    };

    it('starts it again on its conversation for the next send, keeping what it counted', async () => {
      const old = await dead();
      const spent = mgr.getCost('x').totalUsd;
      const r = await mgr.sendMessage('x', 'second');
      expect(r.output).toBe('response to: second');
      expect(lastMock()).not.toBe(old);
      expect(createdConfigs.at(-1)!.resumeSessionId).toBe(old.sessionId);
      expect(lastMock().sendCalls.map((c) => c.message)).toEqual(['second']);
      expect(mgr.getStatus('x').stats.turns).toBe(2);
      expect(mgr.getCost('x').totalUsd).toBeCloseTo(spent * 2);
    });

    it('starts it again when session_start names it, and for a command', async () => {
      await dead();
      await mgr.startSession({ name: 'x', cwd: '/tmp' });
      expect(mockSessions).toHaveLength(2);
      expect(mgr.getStatus('x').stats.isReady).toBe(true);
      const ran: string[] = [];
      const withCommands = (m: MockSession) =>
        Object.assign(m, {
          runCommand: async (name: string) => {
            if (!m.isReady) throw new Error('Session not ready');
            ran.push(name);
            return { name, ok: true, text: '', startedTurn: false };
          },
        });
      withCommands(lastMock()).setReady(false);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const create = (mgr as any)._createSession;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (mgr as any)._createSession = (...a: unknown[]) => withCommands(create(...a));
      expect((await mgr.runSessionCommand('x', 'usage')).ok).toBe(true);
      expect(ran).toEqual(['usage']);
      expect(mockSessions).toHaveLength(3);
    });

    it('goes on with the record of a conversation that cannot be resumed', async () => {
      await dead({ noSessionPersistence: true });
      await mgr.sendMessage('x', 'second');
      expect(createdConfigs.at(-1)!.resumeSessionId).toBeUndefined();
      expect(String(lastMock().sendCalls[0].message)).toMatch(/first[\s\S]*second/);
    });

    it('starts it again on the conversation it was to fork, when it exits before its first turn', async () => {
      const source = '11111111-1111-4111-8111-111111111111';
      await mgr.startSession({ name: 'x', cwd: '/tmp', resumeSessionId: source, forkSession: true });
      // A fork has no id of its own before its first turn.
      lastMock().sessionId = undefined as never;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (mgr as any).sessions.get('x').claudeSessionId = undefined;
      lastMock().setReady(false);
      await mgr.sendMessage('x', 'first');
      expect(createdConfigs).toHaveLength(2);
      expect(createdConfigs[1]).toMatchObject({ resumeSessionId: source, forkSession: true });
    });

    it('says so when it cannot be started again, and tries once more on the next send', async () => {
      await dead();
      const spent = mgr.getCost('x').totalUsd;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const create = (mgr as any)._createSession;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (mgr as any)._createSession = (...a: unknown[]) => {
        const m = create(...a);
        m.start = () => Promise.reject(new Error('no memory'));
        return m;
      };
      await expect(mgr.sendMessage('x', 'second')).rejects.toThrow(
        "the claude process of session 'x' has exited and could not be started again: no memory",
      );
      expect(mgr.getCost('x').totalUsd).toBeCloseTo(spent);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (mgr as any)._createSession = create;
      expect((await mgr.sendMessage('x', 'third')).output).toBe('response to: third');
      expect(mgr.getCost('x').totalUsd).toBeCloseTo(spent * 2);
    });
  });

  describe('an engine a start names', () => {
    it('is refused when there is none by that name, with the two fields when it reads engine:model', async () => {
      await expect(
        mgr.startSession({ name: 'e', cwd: '/tmp', engine: 'agy:gemini-4-carbon-high' as never }),
      ).rejects.toThrow(/unknown engine 'agy:gemini-4-carbon-high'.*-e agy -m gemini-4-carbon-high/);
      await expect(mgr.startSession({ name: 'e', cwd: '/tmp', engine: 'gpt' as never })).rejects.toThrow(
        /unknown engine 'gpt': engine must be one of claude/,
      );
      expect(mockSessions).toHaveLength(0);
    });

    it('is not taken from a registry entry that holds none, nor is that entry resumed', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (mgr as any).persistedSessions.set('old', {
        name: 'old',
        claudeSessionId: 'conv',
        cwd: '/tmp',
        engine: 'claude:opus',
        lastActivity: Date.now(),
      });
      const info = await mgr.startSession({ name: 'old' });
      expect(info.engine).toBe('claude');
      expect(createdConfigs[0].resumeSessionId).toBeUndefined();
    });
  });

  describe('a message that starts with an absolute path', () => {
    it('runs through the turnCommand and is held to the jsonSchema, as any message', async () => {
      await mgr.startSession({ name: 'tc', cwd: '/tmp' });
      Object.assign(lastMock(), { commandStyle: 'text' });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (mgr as any).sessions.get('tc').config.turnCommand = '/review';
      await mgr.sendMessage('tc', '/repo/src/a.ts please');
      await mgr.sendMessage('tc', '/compact');
      expect(lastMock().sendCalls.map((c) => c.message)).toEqual(['/review /repo/src/a.ts please', '/compact']);

      await mgr.startSession({ name: 'js', cwd: '/tmp', jsonSchema: '{"type":"object","required":["ok"]}' });
      lastMock().sendImplementation = async () => ({ text: '{"ok":true}', event: { type: 'result' } });
      const r = await mgr.sendMessage('js', '/repo/src/a.ts - is it fine?');
      expect(r.structuredOutput).toEqual({ ok: true });
    });
  });

  describe('a model for one send on Claude Code', () => {
    it('goes to it as named when it is an alias, and the ledger row names the model that ran', async () => {
      const runs = process.env.CLAWO_RUNS_DIR;
      process.env.CLAWO_RUNS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-sm-alias-'));
      try {
        await mgr.startSession({ name: 'al', cwd: '/tmp', model: 'sonnet' });
        Object.assign(lastMock(), { perSendModel: true });
        await mgr.sendMessage('al', 'one', { model: 'opus' });
        Object.assign(lastMock(), { engineModel: 'claude-opus-9' });
        await mgr.sendMessage('al', 'two', { model: 'opus' });
        await mgr.sendMessage('al', 'three', { model: 'claude-opus-4-8' });
        expect(lastMock().sendCalls.map((c) => c.options?.model)).toEqual(['opus', 'opus', 'claude-opus-4-8']);
        const { readRunLedger } = await import('../run-ledger.js');
        const { resolveAlias } = await import('../models.js');
        const rows = readRunLedger({ session: 'al' }).sort((a, b) => a.turn - b.turn);
        expect(rows.map((r) => r.model)).toEqual([resolveAlias('opus'), 'claude-opus-9', 'claude-opus-4-8']);
      } finally {
        if (runs === undefined) delete process.env.CLAWO_RUNS_DIR;
        else process.env.CLAWO_RUNS_DIR = runs;
      }
    });
  });

  // ─── Constructor Config ─────────────────────────────────────────────

  describe('constructor config', () => {
    it('uses defaults when no config provided', () => {
      const defaultMgr = new SessionManager();
      patchCreateSession(defaultMgr);

      const h = defaultMgr.health();
      expect(h.ok).toBe(true);

      // Clean up
      defaultMgr.shutdown();
    });

    it('applies pricing overrides', async () => {
      // This is tested indirectly — if pricingOverrides is passed,
      // overrideModelPricing should be called. We test the effect via getModelPricing:
      const { getModelPricing } = await import('../types.js');

      const overrideMgr = createManager({
        pricingOverrides: { 'claude-opus-4-6': { input: 999 } },
      });

      expect(getModelPricing('claude-opus-4-6').input).toBe(999);

      await overrideMgr.shutdown();
    });
  });

  // ─── switchModel ────────────────────────────────────────────────────

  describe('switchModel', () => {
    it('rejects when session is busy', async () => {
      await mgr.startSession({ name: 'busy-switch', cwd: '/tmp' });
      lastMock().setBusy(true);

      await expect(mgr.switchModel('busy-switch', 'sonnet')).rejects.toThrow('currently processing a message');
    });

    it('rejects when session has no session ID', async () => {
      await mgr.startSession({ name: 'no-id', cwd: '/tmp' });
      const mock = lastMock();
      mock.setBusy(false);
      mock.sessionId = undefined;
      // Also clear the managed session's claudeSessionId
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const managed = (mgr as any).sessions.get('no-id');
      managed.claudeSessionId = undefined;

      await expect(mgr.switchModel('no-id', 'sonnet')).rejects.toThrow('has no claude session ID');
    });

    it('leaves a session stopped while its engine restarts stopped', async () => {
      await mgr.startSession({ name: 'sw', cwd: '/tmp' });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const create = (mgr as any)._createSession;
      let up: (() => void) | undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (mgr as any)._createSession = (...a: unknown[]) => {
        const m = create(...a) as MockSession;
        const start = m.start.bind(m);
        m.start = async () => {
          await new Promise<void>((r) => (up = r));
          return start();
        };
        return m;
      };
      const failed = expect(mgr.switchModel('sw', 'sonnet')).rejects.toThrow("Session 'sw' was stopped");
      await vi.waitFor(() => expect(up).toBeDefined());
      await mgr.stopSession('sw');
      expect(lastMock().stopCalled).toBe(1);
      up!();
      await failed;
      // A start that ends after the stop is stopped again: it may have opened a process since.
      await vi.waitFor(() => expect(lastMock().stopCalled).toBe(2));
      expect(mgr.hasSession('sw')).toBe(false);
      expect(mockSessions).toHaveLength(2);
      expect(mgr.listPersistedSessions().map((s) => s.name)).not.toContain('sw');
    });

    // ── The guard checks the registry, not a frozen prefix list.
    //
    //    It was ['claude-','gemini-','gpt-','anthropic/','google/','openai/'],
    //    which rejects every model the registry has gained since — each of
    //    which `_createSession` can dispatch.
    it('accepts every model the registry actually knows', async () => {
      for (const model of ['grok-4.6', 'grok', 'composer-2', 'o3', 'o4-mini', 'codex-mini-latest']) {
        const name = `switch-${model}`;
        await mgr.startSession({ name, cwd: '/tmp' });
        lastMock().setBusy(false);
        await expect(mgr.switchModel(name, model)).resolves.toBeDefined();
        await mgr.stopSession(name); // the fixture caps concurrent sessions at 5
      }
    });

    it('still accepts a provider-qualified string, which the error message offers', async () => {
      await mgr.startSession({ name: 'switch-qualified', cwd: '/tmp' });
      lastMock().setBusy(false);
      await expect(mgr.switchModel('switch-qualified', 'someprovider/some-model')).resolves.toBeDefined();
    });

    it('rejects unknown model that does not match known patterns', async () => {
      await mgr.startSession({ name: 'bad-model', cwd: '/tmp' });
      lastMock().setBusy(false);

      await expect(mgr.switchModel('bad-model', 'totally-unknown')).rejects.toThrow("Unknown model 'totally-unknown'");
    });

    it('successfully switches model for a valid known-pattern model', async () => {
      await mgr.startSession({ name: 'switch-ok', cwd: '/tmp' });
      lastMock().setBusy(false);

      const info = await mgr.switchModel('switch-ok', 'sonnet');
      expect(info.name).toBe('switch-ok');
      // The session should have been recreated
      expect(mockSessions.length).toBe(2); // original + new
    });

    // agy names its models its own way — an effort suffix (gemini-4-neon-high), orchestrators, models of other
    // vendors served through it (gpt-oss-120b-medium) — and most are not in the registry: `agy models` is
    // what knows them, and agy itself refuses a name it doesn't. 2026-11-24: every switch the phone offered
    // for an agy assistant was refused here.
    it('an agy session takes the names agy lists, which the registry does not', async () => {
      for (const model of ['gemini-4-neon-high', 'gemini-pro-orchestrator-argon', 'gpt-oss-120b-medium']) {
        const name = `agy-switch-${model}`;
        await mgr.startSession({ name, cwd: '/tmp', engine: 'agy', model: 'gemini-3.5-flash' });
        lastMock().setBusy(false);
        await expect(mgr.switchModel(name, model)).resolves.toBeDefined();
        await mgr.stopSession(name);
      }
    });

    it('uses the agy conversation UUID, not the synthetic session ID, when switching models', async () => {
      await mgr.startSession({ name: 'agy-switch', cwd: '/tmp', engine: 'agy', model: 'gemini-3.5-flash' });
      lastMock().conversationId = '11111111-2222-3333-4444-555555555555';
      lastMock().setBusy(false);

      await mgr.sendMessage('agy-switch', 'hello');
      await mgr.switchModel('agy-switch', 'agy-pro');

      expect(createdConfigs[1].resumeSessionId).toBe('11111111-2222-3333-4444-555555555555');
      expect(createdConfigs[1].resumeSessionId).not.toMatch(/^mock-session-/);
    });

    // A codex-app session's `sessionId` is our own label. `thread/resume` needs
    // the app-server's thread id; handed the label it failed and the session
    // quietly opened a brand-new thread.
    it('uses the codex-app thread id, not the session label, when switching models', async () => {
      await mgr.startSession({ name: 'cxapp-switch', cwd: '/tmp', engine: 'codex-app', model: 'gpt-6.1-sol' });
      const mock = lastMock() as MockSession & { codexThreadId?: string };
      mock.codexThreadId = '019c6dcb-93ad-7dc1-b531-418d213b8761';
      mock.setBusy(false);

      await mgr.sendMessage('cxapp-switch', 'hello');
      await mgr.switchModel('cxapp-switch', 'gpt-6-luna');

      expect(createdConfigs[1].resumeSessionId).toBe('019c6dcb-93ad-7dc1-b531-418d213b8761');
    });
  });

  // ─── updateTools ────────────────────────────────────────────────────

  describe('updateTools', () => {
    it('rejects when session is busy', async () => {
      await mgr.startSession({ name: 'busy-tools', cwd: '/tmp' });
      lastMock().setBusy(true);

      await expect(mgr.updateTools('busy-tools', { allowedTools: ['Read'] })).rejects.toThrow(
        'currently processing a message',
      );
    });

    it('rejects when no session ID', async () => {
      await mgr.startSession({ name: 'no-id-tools', cwd: '/tmp' });
      const mock = lastMock();
      mock.setBusy(false);
      mock.sessionId = undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (mgr as any).sessions.get('no-id-tools').claudeSessionId = undefined;

      await expect(mgr.updateTools('no-id-tools', { allowedTools: ['Read'] })).rejects.toThrow(
        'has no claude session ID',
      );
    });

    it('restarts session with new tools when merge is false', async () => {
      await mgr.startSession({
        name: 'tools-replace',
        cwd: '/tmp',
        allowedTools: ['Read', 'Write'],
      });
      lastMock().setBusy(false);

      await mgr.updateTools('tools-replace', { allowedTools: ['Bash'] });
      // A new session should have been created
      expect(mockSessions.length).toBe(2);
    });

    it('merges tools when merge is true', async () => {
      await mgr.startSession({
        name: 'tools-merge',
        cwd: '/tmp',
        allowedTools: ['Read'],
      });
      lastMock().setBusy(false);

      const info = await mgr.updateTools('tools-merge', {
        allowedTools: ['Write'],
        merge: true,
      });
      expect(info.name).toBe('tools-merge');
    });

    it('takes what a caller leaves out from the defaults file: engine, then that engine’s fields', async () => {
      const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-sm-config-'));
      process.env.CLAWO_CONFIG = path.join(cfgDir, 'config.json');
      try {
        fs.writeFileSync(
          process.env.CLAWO_CONFIG,
          JSON.stringify({
            defaults: { engine: 'codex', effort: 'high', model: 'opus', strictMcpConfig: true },
            engines: { codex: { model: 'gpt-6.2-sol' }, claude: { effort: 'low' } },
          }),
        );
        await mgr.startSession({ name: 'cfg-default', cwd: '/tmp' });
        expect(createdConfigs[0]).toMatchObject({ engine: 'codex', model: 'gpt-6.2-sol', effort: 'high' });
        // An explicit engine wins, takes its own defaults, and the general model fits it.
        await mgr.startSession({ name: 'cfg-claude', cwd: '/tmp', engine: 'claude' });
        expect(createdConfigs[1]).toMatchObject({
          engine: 'claude',
          effort: 'low',
          model: 'opus',
          strictMcpConfig: true,
        });
        // What the caller sets wins over every default.
        await mgr.startSession({ name: 'cfg-explicit', cwd: '/tmp', model: 'gpt-6.2-astra', effort: 'medium' });
        expect(createdConfigs[2]).toMatchObject({ engine: 'codex', model: 'gpt-6.2-astra', effort: 'medium' });
        // A caller that passes `model: undefined` (a fan-out, council or workflow agent naming none) still gets
        // the engine's own default from the file.
        for (const n of ['cfg-default', 'cfg-claude', 'cfg-explicit']) await mgr.stopSession(n);
        await mgr.startSession({ name: 'cfg-run-agent', cwd: '/tmp', engine: 'codex', model: undefined });
        expect(createdConfigs.at(-1)).toMatchObject({ engine: 'codex', model: 'gpt-6.2-sol' });
        await mgr.startSession({ name: 'cfg-run-claude', cwd: '/tmp', engine: 'claude', model: undefined });
        expect(createdConfigs.at(-1)).toMatchObject({ engine: 'claude', model: 'opus' });
        // The general model is not handed to an engine that does not run it.
        fs.writeFileSync(process.env.CLAWO_CONFIG, JSON.stringify({ defaults: { engine: 'agy', model: 'opus' } }));
        await mgr.startSession({ name: 'cfg-agy', cwd: '/tmp' });
        expect(createdConfigs.at(-1)?.engine).toBe('agy');
        expect(createdConfigs.at(-1)?.model).not.toBe('opus');
        // Nor to one whose caller passes `model: undefined`.
        await mgr.startSession({ name: 'cfg-agy-run', cwd: '/tmp', engine: 'agy', model: undefined });
        expect(createdConfigs.at(-1)?.model).not.toBe('opus');
        // Nor is a GPT default handed to claude, by a caller that leaves the model out or passes undefined: the
        // claude engine would send it to Anthropic.
        for (const n of ['cfg-run-agent', 'cfg-run-claude', 'cfg-agy', 'cfg-agy-run']) await mgr.stopSession(n);
        fs.writeFileSync(
          process.env.CLAWO_CONFIG,
          JSON.stringify({ defaults: { engine: 'codex', model: 'gpt-6.2-sol' } }),
        );
        await mgr.startSession({ name: 'cfg-gpt-claude', cwd: '/tmp', engine: 'claude' });
        expect(createdConfigs.at(-1)).toMatchObject({ engine: 'claude', model: undefined });
        await mgr.startSession({ name: 'cfg-gpt-claude-run', cwd: '/tmp', engine: 'claude', model: undefined });
        expect(createdConfigs.at(-1)).toMatchObject({ engine: 'claude', model: undefined });
        await mgr.startSession({ name: 'cfg-gpt-codex', cwd: '/tmp', engine: 'codex', model: undefined });
        expect(createdConfigs.at(-1)).toMatchObject({ engine: 'codex', model: 'gpt-6.2-sol' });
      } finally {
        delete process.env.CLAWO_CONFIG;
        fs.rmSync(cfgDir, { recursive: true, force: true });
      }
    });

    it('takes no ACP mode from the defaults file for a session started for another, nor from the session for an aside', async () => {
      const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-sm-config-'));
      process.env.CLAWO_CONFIG = path.join(cfgDir, 'config.json');
      try {
        fs.writeFileSync(process.env.CLAWO_CONFIG, JSON.stringify({ engines: { acp: { acpMode: 'auto' } } }));
        await mgr.startSession({ name: 'ro', cwd: '/tmp', engine: 'codex', sandboxMode: 'read-only' });
        const acp = { cwd: '/tmp', engine: 'acp', acpAgent: 'agy-acp' } as const;
        await mgr.startSession({ ...acp, name: 'ro-k', permissionMode: 'plan', delegatedBy: 'ro' });
        expect(createdConfigs.at(-1)?.acpMode).toBeUndefined();
        await mgr.startSession({ ...acp, name: 'own' });
        expect(createdConfigs.at(-1)?.acpMode).toBe('auto');
        expect(asideSessionConfig(createdConfigs.at(-1)!, 'acp')).not.toHaveProperty('acpMode');
      } finally {
        delete process.env.CLAWO_CONFIG;
        fs.rmSync(cfgDir, { recursive: true, force: true });
      }
    });

    it('passes images to an engine that takes them, checked, and refuses them on one that does not', async () => {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-img-send-')));
      const png = path.join(dir, 'shot.png');
      fs.writeFileSync(png, 'x');
      await mgr.startSession({ name: 'img-claude', cwd: dir });
      lastMock().setBusy(false);
      await mgr.sendMessage('img-claude', 'what is this?', { images: [png] });
      expect(lastMock().sendCalls[0].options?.images).toEqual([png]);
      await expect(mgr.sendMessage('img-claude', 'and this?', { images: ['/etc/passwd.png'] })).rejects.toThrow(
        /not found|outside/,
      );

      await mgr.startSession({ name: 'img-agy', cwd: dir, engine: 'agy', model: 'gemini-3.5-flash' });
      lastMock().setBusy(false);
      await expect(mgr.sendMessage('img-agy', 'what is this?', { images: [png] })).rejects.toThrow(
        /agy, which cannot take images/,
      );
      expect(lastMock().sendCalls).toHaveLength(0);

      await mgr.startSession({ name: 'img-cursor', cwd: dir, engine: 'cursor' });
      lastMock().setBusy(false);
      await mgr.sendMessage('img-cursor', 'what is this?', { images: [png] });
      expect(lastMock().sendCalls[0].options?.images).toEqual([png]);
    });

    it('uses the agy conversation UUID, not the synthetic session ID, when updating tools', async () => {
      await mgr.startSession({ name: 'agy-tools', cwd: '/tmp', engine: 'agy', model: 'gemini-3.5-flash' });
      lastMock().conversationId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      lastMock().setBusy(false);

      await mgr.sendMessage('agy-tools', 'hello');
      await mgr.updateTools('agy-tools', { allowedTools: ['Read'] });

      expect(createdConfigs[1].resumeSessionId).toBe('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
      expect(createdConfigs[1].resumeSessionId).not.toMatch(/^mock-session-/);
    });
  });

  // ─── Autoloop role configuration ───────────────────────────────────

  describe('autoloop role configuration', () => {
    it('passes independent role engines, models, efforts, and custom configs into dispatcher sessions', async () => {
      const coderCustomEngine = { name: 'coder-cli', bin: 'coder-cli', args: {} };
      await mgr.autoloopStart({
        runId: 'multi-engine',
        workspace: '/tmp',
        plannerEngine: 'codex',
        plannerEffort: 'high',
        coderEngine: 'custom',
        coderModel: 'coder-model',
        coderEffort: 'ultra',
        coderCustomEngine,
        reviewerEngine: 'gemini',
        reviewerModel: 'reviewer-model',
        reviewerEffort: 'low',
      });
      await mgr.getAutoloop('multi-engine')!.dispatcher.spawnSubagents();

      expect(createdConfigs[0]).toMatchObject({
        name: 'autoloop-multi-engine-planner',
        engine: 'codex',
        model: undefined,
        effort: 'high',
      });
      expect(createdConfigs[1]).toMatchObject({
        name: 'autoloop-multi-engine-coder',
        engine: 'custom',
        model: 'coder-model',
        customEngine: coderCustomEngine,
        effort: 'ultra',
      });
      expect(createdConfigs[2]).toMatchObject({
        name: 'autoloop-multi-engine-reviewer',
        engine: 'gemini',
        model: 'reviewer-model',
        effort: 'low',
      });
    });

    it('rejects an unknown role effort before creating a session', async () => {
      await expect(
        mgr.autoloopStart({
          runId: 'bad-effort',
          workspace: '/tmp',
          plannerEffort: 'impossible' as EffortLevel,
        }),
      ).rejects.toThrow("Planner effort 'impossible' is not supported");
      expect(createdConfigs).toEqual([]);
    });

    it('persists role efforts and restores them on resume', async () => {
      await mgr.autoloopStart({
        runId: 'effort-resume',
        workspace: '/tmp',
        plannerEffort: 'high',
        coderEffort: 'ultra',
        reviewerEffort: 'low',
      });
      await mgr.getAutoloop('effort-resume')!.dispatcher.spawnSubagents();

      const before = mgr.workflowStatus('effort-resume');
      expect(before.spec.nodes[0]).toMatchObject({
        config: { plannerEffort: 'high', coderEffort: 'ultra', reviewerEffort: 'low' },
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const kernel = (mgr as any).kernel;
      kernel.cancel('effort-resume');
      await kernel.wait('effort-resume');
      createdConfigs = [];

      await mgr.autoloopResume('effort-resume');
      await mgr.getAutoloop('effort-resume')!.dispatcher.spawnSubagents();

      expect(createdConfigs.find((config) => config.name.endsWith('-planner'))).toMatchObject({ effort: 'high' });
      expect(createdConfigs.find((config) => config.name.endsWith('-coder'))).toMatchObject({ effort: 'ultra' });
      expect(createdConfigs.find((config) => config.name.endsWith('-reviewer'))).toMatchObject({ effort: 'low' });
    });

    it('rebinds a role at its next message, records the binding, and a resume keeps it', async () => {
      const runId = 'rebind-resume';
      await mgr.autoloopStart({ runId, workspace: '/tmp', coderEngine: 'codex', coderModel: 'gpt-a' });
      const live = mgr.getAutoloop(runId)!;
      await live.dispatcher.spawnSubagents();
      live.runner.markSubagentsSpawned();

      const result = mgr.autoloopRebindRole(runId, 'coder', { model: 'gpt-b', effort: 'high' });
      expect(result).toEqual({
        role: 'coder',
        binding: { engine: 'codex', model: 'gpt-b', effort: 'high' },
        keepConversation: true,
        pending: true,
      });
      createdConfigs = [];
      await live.dispatcher.deliver(
        AutoloopMsg.directive(0, { goal: 'g', constraints: [], success_criteria: [], max_attempts: 1 }),
      );
      expect(createdConfigs.find((config) => config.name.endsWith('-coder'))).toMatchObject({
        engine: 'codex',
        model: 'gpt-b',
        effort: 'high',
      });
      const data = mgr.workflowStatus(runId).nodes.main?.data as Record<string, unknown>;
      expect(data.roleBindings).toEqual({ coder: { engine: 'codex', model: 'gpt-b', effort: 'high' } });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const kernel = (mgr as any).kernel;
      kernel.cancel(runId);
      await kernel.wait(runId);
      createdConfigs = [];
      await mgr.autoloopResume(runId);
      // The Planner re-spawns with its original choice; the operator's binding wins.
      await mgr.getAutoloop(runId)!.dispatcher.spawnSubagents({ coder_engine: 'codex', coder_model: 'gpt-a' });

      expect(createdConfigs.find((config) => config.name.endsWith('-coder'))).toMatchObject({
        engine: 'codex',
        model: 'gpt-b',
        effort: 'high',
      });
      // The spec still records the run as it was started.
      expect(mgr.workflowStatus(runId).spec.nodes[0]).toMatchObject({ config: { coderModel: 'gpt-a' } });
      const resumed = mgr.workflowStatus(runId).nodes.main?.data as Record<string, unknown>;
      expect(resumed.roleBindings).toEqual({ coder: { engine: 'codex', model: 'gpt-b', effort: 'high' } });
    });

    it("forgets a run's role selection and bindings once the run ends", async () => {
      const runId = 'rebind-release';
      await mgr.autoloopStart({ runId, workspace: '/tmp', coderEngine: 'codex', coderModel: 'gpt-a' });
      const live = mgr.getAutoloop(runId)!;
      await live.dispatcher.spawnSubagents();
      live.runner.markSubagentsSpawned();
      mgr.autoloopRebindRole(runId, 'coder', { model: 'gpt-b' });
      await live.dispatcher.deliver(
        AutoloopMsg.directive(0, { goal: 'g', constraints: [], success_criteria: [], max_attempts: 1 }),
      );
      const maps = mgr as unknown as {
        _autoloopSelection: Map<string, unknown>;
        _autoloopRoleBindings: Map<string, unknown>;
      };
      expect(maps._autoloopSelection.has(runId)).toBe(true);
      expect(maps._autoloopRoleBindings.has(runId)).toBe(true);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const kernel = (mgr as any).kernel;
      kernel.cancel(runId);
      await kernel.wait(runId);

      expect(maps._autoloopSelection.has(runId)).toBe(false);
      expect(maps._autoloopRoleBindings.has(runId)).toBe(false);
      // The record still holds what the last publish wrote.
      const data = mgr.workflowStatus(runId).nodes.main?.data as Record<string, unknown>;
      expect(data.roleBindings).toEqual({ coder: { engine: 'codex', model: 'gpt-b' } });
      expect(data.roleSelection).toBeDefined();
    });

    it('refuses a rebind it cannot apply', async () => {
      expect(() => mgr.autoloopRebindRole('no-such-run', 'planner', { model: 'sonnet' })).toThrow(
        /not running in this process/,
      );
      await mgr.autoloopStart({ runId: 'rebind-refusals', workspace: '/tmp' });
      expect(() => mgr.autoloopRebindRole('rebind-refusals', 'planner', {})).toThrow(/at least one/);
      expect(() => mgr.autoloopRebindRole('rebind-refusals', 'coder', { model: 'sonnet' })).toThrow(
        /after they have been spawned/,
      );
      expect(() => mgr.autoloopRebindRole('rebind-refusals', 'planner', { engine: 'acp' })).toThrow(/not supported/);
      expect(() =>
        mgr.autoloopRebindRole('rebind-refusals', 'planner', { effort: 'impossible' as EffortLevel }),
      ).toThrow(/not supported/);
      expect(() => mgr.autoloopRebindRole('rebind-refusals', 'planner', { engine: 'codex' })).toThrow(/force: true/);
    });

    it('suppresses a global default model for non-Claude roles with no explicit model', async () => {
      await mgr.shutdown();
      mgr = createManager({ defaultModel: 'global-claude-default', defaultEffort: 'high' });

      await mgr.autoloopStart({ runId: 'no-global-model', workspace: '/tmp', plannerEngine: 'codex' });

      expect(createdConfigs[0]).toHaveProperty('model', undefined);
      expect(createdConfigs[0]).toHaveProperty('effort', 'high');
    });

    it('rejects an unknown role engine before creating a session', async () => {
      await expect(
        mgr.autoloopStart({
          runId: 'bad-engine',
          workspace: '/tmp',
          plannerEngine: 'not-real' as 'claude',
        }),
      ).rejects.toThrow("Planner engine 'not-real' is not supported");
      expect(createdConfigs).toEqual([]);
    });

    it('rejects an acp role before creating a session', async () => {
      await expect(mgr.autoloopStart({ runId: 'acp-coder', workspace: '/tmp', coderEngine: 'acp' })).rejects.toThrow(
        "Coder engine 'acp' is not supported by Autoloop",
      );
      expect(createdConfigs).toEqual([]);
    });

    it('rejects a custom Planner without its trusted config before creating a session', async () => {
      await expect(
        mgr.autoloopStart({ runId: 'missing-custom', workspace: '/tmp', plannerEngine: 'custom' }),
      ).rejects.toThrow('Planner custom engine config is required');
      expect(createdConfigs).toEqual([]);
    });

    it('rejects malformed custom engine configs before creating a session', async () => {
      await expect(
        mgr.autoloopStart({
          runId: 'malformed-custom',
          workspace: '/tmp',
          plannerEngine: 'custom',
          plannerCustomEngine: {
            name: 'bad-custom',
            bin: 'custom-cli',
            args: null,
          } as unknown as NonNullable<SessionConfig['customEngine']>,
        }),
      ).rejects.toThrow('Planner custom engine config.args must be an object');
      expect(createdConfigs).toEqual([]);

      await expect(
        mgr.autoloopStart({
          runId: 'malformed-custom-flag',
          workspace: '/tmp',
          plannerEngine: 'custom',
          plannerCustomEngine: {
            name: 'bad-custom',
            bin: 'custom-cli',
            args: { permissionMode: 42 },
          } as unknown as NonNullable<SessionConfig['customEngine']>,
        }),
      ).rejects.toThrow('Planner custom engine config.args.permissionMode must be a string');
      expect(createdConfigs).toEqual([]);
    });

    it('rejects an autoloop whose reserved Planner session name is already active', async () => {
      await mgr.startSession({
        name: 'autoloop-name-collision-planner',
        cwd: '/tmp',
        engine: 'cursor',
        sandboxMode: 'workspace-write',
      });

      await expect(
        mgr.autoloopStart({ runId: 'name-collision', workspace: '/tmp', plannerEngine: 'codex' }),
      ).rejects.toThrow("Autoloop session name 'autoloop-name-collision-planner' is already in use");
      expect(mgr.getAutoloop('name-collision')).toBeUndefined();
    });

    it('rejects delete while an Autoloop Planner is still starting', async () => {
      let releaseStart!: () => void;
      const startGate = new Promise<void>((resolve) => {
        releaseStart = resolve;
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (mgr as any)._createSession = (): ISession => {
        const mock = new MockSession();
        mock.start = async () => {
          await startGate;
          mock.sessionId = 'slow-planner-session';
          return mock;
        };
        mockSessions.push(mock);
        return mock;
      };

      const starting = mgr.autoloopStart({ runId: 'slow-start', workspace: '/tmp' });
      // The live handle is published only once the engine is up, which is
      // exactly what this test blocks. "A start is in flight" is observable from
      // the run record existing while nothing has been published on it yet.
      await vi.waitFor(() => expect(mgr.workflowList({ workflow: 'autoloop' }).length).toBe(1));

      await expect(mgr.autoloopDelete('slow-start')).rejects.toThrow("Autoloop with id 'slow-start' is still starting");
      releaseStart();
      await expect(starting).resolves.toMatchObject({ runId: 'slow-start' });
    });

    it('removes a failed autoloop start so the same run id can be retried', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (mgr as any)._createSession = (): ISession => {
        const mock = new MockSession();
        mock.start = async () => {
          throw new Error('planner startup failed');
        };
        return mock;
      };

      await expect(mgr.autoloopStart({ runId: 'retry-start', workspace: '/tmp' })).rejects.toThrow(
        'planner startup failed',
      );
      expect(mgr.getAutoloop('retry-start')).toBeUndefined();

      patchCreateSession(mgr);
      await expect(mgr.autoloopStart({ runId: 'retry-start', workspace: '/tmp' })).resolves.toMatchObject({
        runId: 'retry-start',
      });
    });

    it('leaves the stored run intact when a resume fails to start', async () => {
      // The behaviour this protects: a resume that cannot bring the Planner up
      // must not destroy the record, or the run becomes unrecoverable. It used
      // to be phrased against an append-only registry file; the record is the
      // registry now, so that is what gets checked.
      await mgr.autoloopStart({ runId: 'resume-fail', workspace: '/tmp' });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const kernel = (mgr as any).kernel;
      kernel.cancel('resume-fail');
      await kernel.wait('resume-fail');

      const before = mgr.workflowStatus('resume-fail');
      expect(before).toBeDefined();

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (mgr as any)._createSession = (): ISession => {
        const mock = new MockSession();
        mock.start = async () => {
          throw new Error('resume planner failed');
        };
        return mock;
      };
      await expect(mgr.autoloopResume('resume-fail')).rejects.toThrow('resume planner failed');

      const after = mgr.workflowStatus('resume-fail');
      expect(after).toBeDefined();
      expect(after.spec).toEqual(before!.spec);
    });

    describe('Autoloop send-timeout resume migration', () => {
      type ResumeOverride = {
        sendTimeoutMs?: unknown;
        pendingDispatchId?: string;
      };

      const resumeWithOverride = (runId: string, opts: ResumeOverride = {}) =>
        mgr.autoloopResume(
          runId,
          opts as unknown as Parameters<InstanceType<typeof SessionManager>['autoloopResume']>[1],
        );

      const workspaceFor = (runId: string): string => {
        const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
        fs.mkdirSync(workspace, { recursive: true });
        return workspace;
      };

      const auditPathFor = (workspace: string, runId: string): string =>
        path.join(workspace, 'tasks', runId, 'decisions.jsonl');

      const readIfPresent = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');

      const storedSpecPath = (runId: string): string => path.join(TEST_WF_DIR, runId, 'spec.json');

      const pendingTimeout = (dispatchId: string, timeoutMs: number) => ({
        status: 'awaiting_resume' as const,
        dispatch_id: dispatchId,
        agent: 'planner' as const,
        message_id: `message-${dispatchId}`,
        message_type: 'chat' as const,
        iter: 0,
        timeout_ms: timeoutMs,
        error: `Timed out after ${timeoutMs}ms`,
      });

      const pauseForTimeout = async (runId: string, workspace: string, timeoutMs: number, dispatchId: string) => {
        await mgr.autoloopStart({ runId, workspace, sendTimeoutMs: timeoutMs });
        const handle = mgr.getAutoloop(runId)!;
        const pending = pendingTimeout(dispatchId, timeoutMs);
        await handle.runner.send(AutoloopMsg.sendTimeout(0, pending));
        expect(handle.runner.state).toMatchObject({
          status: 'paused',
          pending_dispatch: pending,
        });
        return { handle, pending };
      };

      const terminateAndReconstructManager = async (runId: string): Promise<void> => {
        await mgr.autoloopStop(runId, 'test-restart');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (mgr as any).kernel.wait(runId);
        await mgr.shutdown();
        mgr = createManager();
      };

      it('increases a live recoverable timeout through the matching dispatch without replaying it', async () => {
        const runId = 'resume-timeout-live';
        const workspace = workspaceFor(runId);
        const dispatchId = 'dispatch-live-planner-0';
        const { handle, pending } = await pauseForTimeout(runId, workspace, 600_000, dispatchId);
        const auditPath = auditPathFor(workspace, runId);
        const historyPath = path.join(workspace, 'tasks', runId, 'chat.jsonl');
        const historicAudit = `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', kind: 'existing' })}\n`;
        const historicChat = `${JSON.stringify({ who: 'user', text: 'keep me', ts: '2026-01-01T00:00:00.000Z' })}\n`;
        fs.writeFileSync(auditPath, historicAudit);
        fs.writeFileSync(historyPath, historicChat);
        const originalSpec = fs.readFileSync(storedSpecPath(runId), 'utf8');
        const sendsBefore = mockSessions[0].sendCalls.length;

        // No override retains the old public behaviour: a live handle is only
        // observed, and its recoverable pause is not discarded.
        await expect(mgr.autoloopResume(runId)).resolves.toEqual(handle.runner.state);
        expect(mgr.getAutoloop(runId)!.runner).toBe(handle.runner);
        expect(handle.runner.state).toMatchObject({ status: 'paused', pending_dispatch: pending });
        expect(readIfPresent(auditPath)).toBe(historicAudit);

        const resumed = await resumeWithOverride(runId, {
          sendTimeoutMs: 7_200_000,
          pendingDispatchId: dispatchId,
        });

        expect(resumed).toEqual(handle.runner.state);
        expect(mgr.getAutoloop(runId)!.runner).toBe(handle.runner);
        expect(resumed).toMatchObject({
          run_id: runId,
          status: 'running',
          status_reason: null,
          pending_dispatch: null,
        });
        expect(handle.dispatcher.config.sendTimeoutMs).toBe(7_200_000);
        expect(fs.readFileSync(storedSpecPath(runId), 'utf8')).toBe(originalSpec);
        expect(fs.readFileSync(historyPath, 'utf8')).toBe(historicChat);

        const auditAfter = fs.readFileSync(auditPath, 'utf8');
        expect(auditAfter.startsWith(historicAudit)).toBe(true);
        const migrations = auditAfter
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>)
          .filter((row) => row.kind === 'timeout_migration');
        expect(migrations).toHaveLength(1);
        expect(migrations[0]).toMatchObject({
          kind: 'timeout_migration',
          runId,
          field: 'sendTimeoutMs',
          oldValue: 600_000,
          newValue: 7_200_000,
          reason: 'recoverable_send_timeout_resume',
          pendingDispatchId: dispatchId,
        });
        expect(Date.parse(String(migrations[0].timestamp))).not.toBeNaN();

        // Replaying the already-resolved timeout result is ignored. In
        // particular it neither starts another Planner turn nor pauses again.
        await handle.runner.send(AutoloopMsg.sendTimeout(0, pending));
        expect(handle.runner.state).toMatchObject({ status: 'running', pending_dispatch: null });
        expect(mockSessions[0].sendCalls).toHaveLength(sendsBefore);
        await mgr.autoloopChat(runId, 'a distinct logical dispatch after resume');
        expect(mockSessions[0].sendCalls.at(-1)?.options?.timeout).toBe(7_200_000);
        await expect(
          resumeWithOverride(runId, { sendTimeoutMs: 7_200_000, pendingDispatchId: dispatchId }),
        ).rejects.toThrow(/not awaiting.*send timeout/i);
        expect(fs.readFileSync(auditPath, 'utf8')).toBe(auditAfter);
      });

      it('rejects equal, decreased, malformed, and out-of-range live overrides atomically', async () => {
        const runId = 'resume-timeout-invalid';
        const workspace = workspaceFor(runId);
        const dispatchId = 'dispatch-invalid-planner-0';
        const { handle } = await pauseForTimeout(runId, workspace, 600_000, dispatchId);
        const auditPath = auditPathFor(workspace, runId);
        const historyPath = path.join(workspace, 'tasks', runId, 'chat.jsonl');
        fs.writeFileSync(auditPath, '{"kind":"existing"}\n');
        fs.writeFileSync(historyPath, '{"who":"user","text":"history"}\n');
        const before = {
          state: JSON.stringify(handle.runner.state),
          timeout: handle.dispatcher.config.sendTimeoutMs,
          sessions: mgr.listSessions().map((session) => session.name),
          audit: fs.readFileSync(auditPath, 'utf8'),
          history: fs.readFileSync(historyPath, 'utf8'),
          spec: fs.readFileSync(storedSpecPath(runId), 'utf8'),
        };
        const invalidValues: unknown[] = [
          600_000,
          599_999,
          4_999,
          7_200_001,
          Number.NaN,
          Number.POSITIVE_INFINITY,
          '700000',
        ];

        for (const sendTimeoutMs of invalidValues) {
          await expect(resumeWithOverride(runId, { sendTimeoutMs, pendingDispatchId: dispatchId })).rejects.toThrow(
            /sendTimeoutMs/,
          );
          expect(JSON.stringify(handle.runner.state)).toBe(before.state);
          expect(handle.dispatcher.config.sendTimeoutMs).toBe(before.timeout);
          expect(mgr.listSessions().map((session) => session.name)).toEqual(before.sessions);
          expect(fs.readFileSync(auditPath, 'utf8')).toBe(before.audit);
          expect(fs.readFileSync(historyPath, 'utf8')).toBe(before.history);
          expect(fs.readFileSync(storedSpecPath(runId), 'utf8')).toBe(before.spec);
        }
      });

      it('rejects a stale pending dispatch identity before changing timeout or audit state', async () => {
        const runId = 'resume-timeout-stale';
        const workspace = workspaceFor(runId);
        const dispatchId = 'dispatch-current-planner-0';
        const { handle } = await pauseForTimeout(runId, workspace, 600_000, dispatchId);
        const auditPath = auditPathFor(workspace, runId);
        const auditBefore = readIfPresent(auditPath);
        const stateBefore = JSON.stringify(handle.runner.state);

        await expect(resumeWithOverride(runId, { sendTimeoutMs: 700_000 })).rejects.toThrow(
          /pendingDispatchId is required/i,
        );
        await expect(
          resumeWithOverride(runId, { sendTimeoutMs: 700_000, pendingDispatchId: 'dispatch-stale-planner-0' }),
        ).rejects.toThrow(/pending dispatch.*does not match/i);

        expect(JSON.stringify(handle.runner.state)).toBe(stateBefore);
        expect(handle.dispatcher.config.sendTimeoutMs).toBe(600_000);
        expect(readIfPresent(auditPath)).toBe(auditBefore);
      });

      it('persists increases across manager reconstruction while leaving the original spec and evidence untouched', async () => {
        const runId = 'resume-timeout-reconstructed';
        const workspace = workspaceFor(runId);
        await mgr.autoloopStart({ runId, workspace, sendTimeoutMs: 650_000 });
        const auditPath = auditPathFor(workspace, runId);
        const historyPath = path.join(workspace, 'tasks', runId, 'chat.jsonl');
        const evidencePath = path.join(workspace, 'tasks', runId, 'iter', '0', 'verdict.json');
        fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
        fs.writeFileSync(historyPath, '{"who":"planner","text":"historic chat"}\n');
        fs.writeFileSync(evidencePath, '{"decision":"hold","historic":true}\n');
        const original = {
          spec: fs.readFileSync(storedSpecPath(runId), 'utf8'),
          history: fs.readFileSync(historyPath, 'utf8'),
          evidence: fs.readFileSync(evidencePath, 'utf8'),
        };

        await terminateAndReconstructManager(runId);
        const first = await resumeWithOverride(runId, { sendTimeoutMs: 700_000 });
        expect(first.run_id).toBe(runId);
        expect(mgr.getAutoloop(runId)!.dispatcher.config.sendTimeoutMs).toBe(700_000);
        const afterFirstAudit = fs.readFileSync(auditPath, 'utf8');
        expect(fs.readFileSync(storedSpecPath(runId), 'utf8')).toBe(original.spec);
        expect(fs.readFileSync(historyPath, 'utf8')).toBe(original.history);
        expect(fs.readFileSync(evidencePath, 'utf8')).toBe(original.evidence);

        // A plain resume after another process reconstruction carries forward
        // the latest effective increase but does not append another migration.
        await terminateAndReconstructManager(runId);
        const beforePlainResume = fs.readFileSync(auditPath, 'utf8');
        expect(beforePlainResume.startsWith(afterFirstAudit)).toBe(true);
        await mgr.autoloopResume(runId);
        expect(mgr.getAutoloop(runId)!.dispatcher.config.sendTimeoutMs).toBe(700_000);
        expect(fs.readFileSync(auditPath, 'utf8')).toBe(beforePlainResume);

        await terminateAndReconstructManager(runId);
        const beforeRejectedEqual = fs.readFileSync(auditPath, 'utf8');
        await expect(resumeWithOverride(runId, { sendTimeoutMs: 700_000 })).rejects.toThrow(/strictly greater/i);
        expect(mgr.getAutoloop(runId)).toBeUndefined();
        expect(fs.readFileSync(auditPath, 'utf8')).toBe(beforeRejectedEqual);

        await resumeWithOverride(runId, { sendTimeoutMs: 800_000 });
        expect(mgr.getAutoloop(runId)!.dispatcher.config.sendTimeoutMs).toBe(800_000);
        const migrations = fs
          .readFileSync(auditPath, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>)
          .filter((row) => row.kind === 'timeout_migration');
        expect(migrations).toMatchObject([
          { runId, oldValue: 650_000, newValue: 700_000 },
          { runId, oldValue: 700_000, newValue: 800_000 },
        ]);
        expect(fs.readFileSync(storedSpecPath(runId), 'utf8')).toBe(original.spec);
        expect(fs.readFileSync(historyPath, 'utf8')).toBe(original.history);
        expect(fs.readFileSync(evidencePath, 'utf8')).toBe(original.evidence);
      });

      it('uses the 600000ms compatibility default for a legacy stored run', async () => {
        const runId = 'resume-timeout-legacy';
        const workspace = workspaceFor(runId);
        await mgr.autoloopStart({ runId, workspace });
        const originalSpec = fs.readFileSync(storedSpecPath(runId), 'utf8');
        expect(JSON.parse(originalSpec).nodes[0].config).not.toHaveProperty('sendTimeoutMs');

        await terminateAndReconstructManager(runId);
        await resumeWithOverride(runId, { sendTimeoutMs: 600_001 });

        expect(mgr.getAutoloop(runId)!.dispatcher.config.sendTimeoutMs).toBe(600_001);
        expect(fs.readFileSync(storedSpecPath(runId), 'utf8')).toBe(originalSpec);
        const migrations = fs
          .readFileSync(auditPathFor(workspace, runId), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Record<string, unknown>)
          .filter((row) => row.kind === 'timeout_migration');
        expect(migrations).toMatchObject([{ oldValue: 600_000, newValue: 600_001 }]);
      });

      it('does not persist an increase or disturb pending evidence when a reconstructed resume fails', async () => {
        const runId = 'resume-timeout-failed';
        const workspace = workspaceFor(runId);
        const dispatchId = 'dispatch-failed-planner-0';
        await pauseForTimeout(runId, workspace, 600_000, dispatchId);
        const historyPath = path.join(workspace, 'tasks', runId, 'chat.jsonl');
        const evidencePath = path.join(workspace, 'tasks', runId, 'iter', '0', 'verdict.json');
        fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
        fs.writeFileSync(historyPath, '{"who":"user","text":"preserve"}\n');
        fs.writeFileSync(evidencePath, '{"decision":"hold"}\n');

        // Simulate loss of the owning process. Unlike an operator terminate,
        // cancellation checkpoints the recoverable pending-dispatch metadata.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const oldKernel = (mgr as any).kernel;
        oldKernel.cancel(runId);
        await oldKernel.wait(runId);
        await mgr.shutdown();
        mgr = createManager();

        const auditPath = auditPathFor(workspace, runId);
        const before = {
          spec: fs.readFileSync(storedSpecPath(runId), 'utf8'),
          audit: readIfPresent(auditPath),
          history: fs.readFileSync(historyPath, 'utf8'),
          evidence: fs.readFileSync(evidencePath, 'utf8'),
          sessions: mgr.listSessions().map((session) => session.name),
          pending: JSON.stringify(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (mgr.workflowStatus(runId).nodes.main.data as any).state.pending_dispatch,
          ),
        };
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (mgr as any)._createSession = (): ISession => {
          const mock = new MockSession();
          mock.start = async () => {
            throw new Error('resume planner failed');
          };
          return mock;
        };

        await expect(
          resumeWithOverride(runId, { sendTimeoutMs: 700_000, pendingDispatchId: dispatchId }),
        ).rejects.toThrow('resume planner failed');

        expect(fs.readFileSync(storedSpecPath(runId), 'utf8')).toBe(before.spec);
        expect(readIfPresent(auditPath)).toBe(before.audit);
        expect(fs.readFileSync(historyPath, 'utf8')).toBe(before.history);
        expect(fs.readFileSync(evidencePath, 'utf8')).toBe(before.evidence);
        expect(mgr.listSessions().map((session) => session.name)).toEqual(before.sessions);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect(JSON.stringify((mgr.workflowStatus(runId).nodes.main.data as any).state.pending_dispatch)).toBe(
          before.pending,
        );
      });

      it('does not start a reconstructed migration when its audit append cannot be prepared', async () => {
        const runId = 'resume-timeout-audit-unavailable';
        const workspace = workspaceFor(runId);
        const dispatchId = 'dispatch-audit-unavailable-planner-0';
        await pauseForTimeout(runId, workspace, 600_000, dispatchId);
        const historyPath = path.join(workspace, 'tasks', runId, 'chat.jsonl');
        const evidencePath = path.join(workspace, 'tasks', runId, 'iter', '0', 'verdict.json');
        fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
        fs.writeFileSync(historyPath, '{"who":"user","text":"preserve"}\n');
        fs.writeFileSync(evidencePath, '{"decision":"hold"}\n');

        // Reconstruct the manager while preserving the recoverable timeout
        // checkpoint, as if the owning process disappeared mid-dispatch.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const oldKernel = (mgr as any).kernel;
        oldKernel.cancel(runId);
        await oldKernel.wait(runId);
        await mgr.shutdown();
        mgr = createManager();

        const auditPath = auditPathFor(workspace, runId);
        const before = {
          spec: fs.readFileSync(storedSpecPath(runId), 'utf8'),
          audit: readIfPresent(auditPath),
          history: fs.readFileSync(historyPath, 'utf8'),
          evidence: fs.readFileSync(evidencePath, 'utf8'),
          sessions: mgr.listSessions().map((session) => session.name),
          pending: JSON.stringify(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (mgr.workflowStatus(runId).nodes.main.data as any).state.pending_dispatch,
          ),
        };
        const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
        const auditOpen = vi.mocked((await import('node:fs')).openSync);
        auditOpen.mockImplementation(((file, flags, mode) => {
          if (String(file) === auditPath && flags === 'a') throw new Error('audit append unavailable');
          return actualFs.openSync(file, flags, mode);
        }) as typeof fs.openSync);

        try {
          await expect(
            resumeWithOverride(runId, { sendTimeoutMs: 700_000, pendingDispatchId: dispatchId }),
          ).rejects.toThrow('audit append unavailable');
        } finally {
          auditOpen.mockImplementation(((file, flags, mode) =>
            actualFs.openSync(file, flags, mode)) as typeof fs.openSync);
        }

        expect(mgr.getAutoloop(runId)).toBeUndefined();
        expect(fs.readFileSync(storedSpecPath(runId), 'utf8')).toBe(before.spec);
        expect(readIfPresent(auditPath)).toBe(before.audit);
        expect(fs.readFileSync(historyPath, 'utf8')).toBe(before.history);
        expect(fs.readFileSync(evidencePath, 'utf8')).toBe(before.evidence);
        expect(mgr.listSessions().map((session) => session.name)).toEqual(before.sessions);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect(JSON.stringify((mgr.workflowStatus(runId).nodes.main.data as any).state.pending_dispatch)).toBe(
          before.pending,
        );
      });

      it('rolls back reconstructed startup when the prepared audit append fails', async () => {
        const runId = 'resume-timeout-audit-write-failed';
        const workspace = workspaceFor(runId);
        const dispatchId = 'dispatch-audit-write-failed-planner-0';
        await pauseForTimeout(runId, workspace, 600_000, dispatchId);
        const historyPath = path.join(workspace, 'tasks', runId, 'chat.jsonl');
        const evidencePath = path.join(workspace, 'tasks', runId, 'iter', '0', 'verdict.json');
        fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
        fs.writeFileSync(historyPath, '{"who":"user","text":"preserve"}\n');
        fs.writeFileSync(evidencePath, '{"decision":"hold"}\n');

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const oldKernel = (mgr as any).kernel;
        oldKernel.cancel(runId);
        await oldKernel.wait(runId);
        await mgr.shutdown();
        mgr = createManager();

        const auditPath = auditPathFor(workspace, runId);
        const before = {
          spec: fs.readFileSync(storedSpecPath(runId), 'utf8'),
          audit: readIfPresent(auditPath),
          history: fs.readFileSync(historyPath, 'utf8'),
          evidence: fs.readFileSync(evidencePath, 'utf8'),
          sessions: mgr.listSessions().map((session) => session.name),
          pending: JSON.stringify(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (mgr.workflowStatus(runId).nodes.main.data as any).state.pending_dispatch,
          ),
        };
        const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
        const auditWrite = vi.mocked((await import('node:fs')).writeSync);
        auditWrite.mockImplementation((() => {
          throw new Error('audit append failed');
        }) as typeof fs.writeSync);

        try {
          await expect(
            resumeWithOverride(runId, { sendTimeoutMs: 700_000, pendingDispatchId: dispatchId }),
          ).rejects.toThrow('audit append failed');
        } finally {
          auditWrite.mockImplementation(((fd, ...args) =>
            (actualFs.writeSync as (...values: unknown[]) => number)(fd, ...args)) as typeof fs.writeSync);
        }

        expect(mgr.getAutoloop(runId)).toBeUndefined();
        expect(fs.readFileSync(storedSpecPath(runId), 'utf8')).toBe(before.spec);
        expect(readIfPresent(auditPath)).toBe(before.audit);
        expect(fs.readFileSync(historyPath, 'utf8')).toBe(before.history);
        expect(fs.readFileSync(evidencePath, 'utf8')).toBe(before.evidence);
        expect(mgr.listSessions().map((session) => session.name)).toEqual(before.sessions);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect(JSON.stringify((mgr.workflowStatus(runId).nodes.main.data as any).state.pending_dispatch)).toBe(
          before.pending,
        );
      });

      describe('Autoloop timeout resilience integration', () => {
        it('publishes a genuine planner send timeout so a non-owning autoloopStatus can see the pause', async () => {
          const runId = 'timeout-status-non-owning';
          const workspace = workspaceFor(runId);
          await mgr.autoloopStart({ runId, workspace, sendTimeoutMs: 600_000 });
          const handle = mgr.getAutoloop(runId)!;
          const planner = mockSessions[0];
          planner.sendImplementation = async () => {
            planner.sendImplementation = undefined;
            throw new Error('Timeout waiting for response');
          };

          await mgr.autoloopChat(runId, 'one planner send that reaches its deadline');

          expect(planner.sendCalls).toHaveLength(1);
          expect(handle.runner.state.status).toBe('paused');
          const pending = handle.runner.state.pending_dispatch!;
          expect(pending.dispatch_id).toMatch(/^dispatch_[a-f0-9]{64}$/);
          expect(handle.runner.state.status_reason).toBe(`awaiting_resume:send_timeout:planner:${pending.dispatch_id}`);

          const auditRows = fs
            .readFileSync(auditPathFor(workspace, runId), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as { kind: string; payload: unknown })
            .filter((row) => row.kind === 'send_timeout');
          expect(auditRows).toHaveLength(1);
          expect(auditRows[0].payload).toEqual(pending);

          const observer = createManager();
          try {
            const observed = observer.autoloopStatus(runId);
            expect(observed?.status).toBe('paused');
            expect(observed?.status_reason).toBe(`awaiting_resume:send_timeout:planner:${pending.dispatch_id}`);
            expect(observed?.pending_dispatch).toEqual(pending);
            expect(observed?.pending_dispatch).toEqual(auditRows[0].payload);
          } finally {
            await observer.shutdown();
          }

          expect(mockSessions).toHaveLength(1);
          expect(createdConfigs.map((config) => config.name)).toEqual([`autoloop-${runId}-planner`]);
          expect(planner.sendCalls).toHaveLength(1);
        });

        it('publishes an operator pause so a non-owning autoloopStatus can see the pause', async () => {
          const runId = 'operator-pause-status-non-owning';
          const workspace = workspaceFor(runId);
          await mgr.autoloopStart({ runId, workspace, sendTimeoutMs: 600_000 });
          const handle = mgr.getAutoloop(runId)!;

          await handle.runner.send(AutoloopMsg.pause(0, { reason: 'operator-hold' }));

          expect(handle.runner.state.status).toBe('paused');
          expect(handle.runner.state.status_reason).toBe('operator-hold');
          expect(handle.runner.state.pending_dispatch).toBeNull();

          const observer = createManager();
          try {
            const observed = observer.autoloopStatus(runId);
            expect(observed?.status).toBe('paused');
            expect(observed?.status_reason).toBe('operator-hold');
            expect(observed?.pending_dispatch).toBeNull();
          } finally {
            await observer.shutdown();
          }
        });

        it('carries a genuine timed-out send through an atomic increase and a distinct later send', async () => {
          const runId = 'timeout-integration-lifecycle';
          const workspace = workspaceFor(runId);
          await mgr.autoloopStart({
            runId,
            workspace,
            sendTimeoutMs: 600_000,
            activityLeaseMs: 60_000,
            autoloopHardTimeoutMs: 86_400_000,
          });
          const handle = mgr.getAutoloop(runId)!;
          const planner = mockSessions[0];
          const auditPath = auditPathFor(workspace, runId);
          const historyPath = path.join(workspace, 'tasks', runId, 'chat.jsonl');
          const evidencePath = path.join(workspace, 'tasks', runId, 'iter', '0', 'verdict.json');
          fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
          fs.writeFileSync(evidencePath, '{"decision":"historic-hold"}\n');
          const originalSpec = fs.readFileSync(storedSpecPath(runId), 'utf8');
          const evidenceBefore = fs.readFileSync(evidencePath, 'utf8');
          const observedTimeouts: unknown[] = [];
          handle.runner.on('send_timeout', (event) => observedTimeouts.push(event));

          planner.sendImplementation = async () => {
            planner.sendImplementation = undefined;
            throw new Error('Timeout waiting for response');
          };
          await mgr.autoloopChat(runId, 'one logical send that reaches its deadline');

          expect(planner.sendCalls).toHaveLength(1);
          expect(planner.sendCalls[0].options?.timeout).toBe(600_000);
          expect(observedTimeouts).toHaveLength(1);
          expect(handle.runner.state).toMatchObject({
            status: 'paused',
            pending_dispatch: {
              status: 'awaiting_resume',
              agent: 'planner',
              message_type: 'chat',
              timeout_ms: 600_000,
            },
          });
          const pending = handle.runner.state.pending_dispatch!;
          expect(pending.dispatch_id).toMatch(/^dispatch_[a-f0-9]{64}$/);
          expect(handle.runner.state.status_reason).toBe(`awaiting_resume:send_timeout:planner:${pending.dispatch_id}`);

          // Even qualified progress cannot replace or conceal the unresolved
          // dispatch identity. The renewable lease remains suspended here.
          expect(handle.runner.recordActivity('agent_progress')).toBe(true);
          expect(handle.runner.state).toMatchObject({
            status: 'paused',
            status_reason: `awaiting_resume:send_timeout:planner:${pending.dispatch_id}`,
            pending_dispatch: pending,
          });

          const beforeResume = {
            state: JSON.stringify(handle.runner.state),
            timeout: handle.dispatcher.effectiveSendTimeoutMs,
            sessions: mgr.listSessions().map((session) => session.name),
            spec: fs.readFileSync(storedSpecPath(runId), 'utf8'),
            audit: fs.readFileSync(auditPath, 'utf8'),
            history: fs.readFileSync(historyPath, 'utf8'),
            evidence: fs.readFileSync(evidencePath, 'utf8'),
          };
          const rejected: ResumeOverride[] = [
            { sendTimeoutMs: 650_000, pendingDispatchId: 'dispatch_stale' },
            { sendTimeoutMs: 600_000, pendingDispatchId: pending.dispatch_id },
            { sendTimeoutMs: 599_999, pendingDispatchId: pending.dispatch_id },
            { sendTimeoutMs: 7_200_001, pendingDispatchId: pending.dispatch_id },
            { sendTimeoutMs: Number.NaN, pendingDispatchId: pending.dispatch_id },
          ];
          for (const override of rejected) {
            await expect(resumeWithOverride(runId, override)).rejects.toThrow();
            expect(JSON.stringify(handle.runner.state)).toBe(beforeResume.state);
            expect(handle.dispatcher.effectiveSendTimeoutMs).toBe(beforeResume.timeout);
            expect(mgr.listSessions().map((session) => session.name)).toEqual(beforeResume.sessions);
            expect(fs.readFileSync(storedSpecPath(runId), 'utf8')).toBe(beforeResume.spec);
            expect(fs.readFileSync(auditPath, 'utf8')).toBe(beforeResume.audit);
            expect(fs.readFileSync(historyPath, 'utf8')).toBe(beforeResume.history);
            expect(fs.readFileSync(evidencePath, 'utf8')).toBe(beforeResume.evidence);
          }

          await resumeWithOverride(runId, {
            sendTimeoutMs: 700_000,
            pendingDispatchId: pending.dispatch_id,
          });
          expect(handle.runner.state).toMatchObject({
            status: 'running',
            status_reason: null,
            pending_dispatch: null,
          });
          expect(handle.dispatcher.effectiveSendTimeoutMs).toBe(700_000);
          expect(planner.sendCalls).toHaveLength(1);
          expect(fs.readFileSync(storedSpecPath(runId), 'utf8')).toBe(originalSpec);
          expect(fs.readFileSync(historyPath, 'utf8')).toBe(beforeResume.history);
          expect(fs.readFileSync(evidencePath, 'utf8')).toBe(evidenceBefore);

          const auditAfterResume = fs.readFileSync(auditPath, 'utf8');
          expect(auditAfterResume.startsWith(beforeResume.audit)).toBe(true);
          const appendedRows = auditAfterResume
            .slice(beforeResume.audit.length)
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as Record<string, unknown>);
          expect(appendedRows).toMatchObject([
            {
              kind: 'timeout_migration',
              runId,
              field: 'sendTimeoutMs',
              oldValue: 600_000,
              newValue: 700_000,
              reason: 'recoverable_send_timeout_resume',
              pendingDispatchId: pending.dispatch_id,
            },
          ]);

          await mgr.autoloopChat(runId, 'a later and distinct logical send');
          expect(planner.sendCalls).toHaveLength(2);
          expect(planner.sendCalls[1].options?.timeout).toBe(700_000);
          expect(observedTimeouts).toHaveLength(1);
          expect(fs.readFileSync(storedSpecPath(runId), 'utf8')).toBe(originalSpec);
          expect(fs.readFileSync(evidencePath, 'utf8')).toBe(evidenceBefore);
        });

        it('keeps all three defaults when public start omits timeout configuration', async () => {
          const runId = 'timeout-integration-defaults';
          const workspace = workspaceFor(runId);
          await mgr.autoloopStart({ runId, workspace });
          const handle = mgr.getAutoloop(runId)!;
          const runtime = handle.runner as unknown as {
            timeouts: {
              sendTimeoutMs: number;
              activityLeaseMs: number;
              autoloopHardTimeoutMs: number;
            };
          };

          expect(runtime.timeouts).toEqual({
            sendTimeoutMs: 600_000,
            activityLeaseMs: 1_800_000,
            autoloopHardTimeoutMs: 86_400_000,
          });
          await mgr.autoloopChat(runId, 'default timeout dispatch');
          expect(mockSessions[0].sendCalls[0].options?.timeout).toBe(600_000);
        });

        it.each(['hard timeout', 'operator stop'] as const)(
          'keeps %s terminal when an in-flight send reports its timeout late',
          async (terminalCause) => {
            const runId = `timeout-integration-${terminalCause.replace(' ', '-')}`;
            const workspace = workspaceFor(runId);
            await mgr.autoloopStart({
              runId,
              workspace,
              sendTimeoutMs: 7_200_000,
              activityLeaseMs: 7_200_000,
              autoloopHardTimeoutMs: 600_000,
            });
            const handle = mgr.getAutoloop(runId)!;
            const planner = mockSessions[0];
            const observedTimeouts: unknown[] = [];
            handle.runner.on('send_timeout', (event) => observedTimeouts.push(event));
            let rejectSend!: (reason?: unknown) => void;
            planner.sendImplementation = () =>
              new Promise((_resolve, reject) => {
                rejectSend = reject;
              });

            const chat = mgr.autoloopChat(runId, 'send still running at terminal transition');
            await vi.waitFor(() => expect(planner.sendCalls).toHaveLength(1));

            if (terminalCause === 'hard timeout') {
              // Qualified progress can renew the lease, but cannot move the
              // absolute deadline anchored at run construction.
              await vi.advanceTimersByTimeAsync(300_000);
              expect(handle.runner.recordActivity('agent_progress')).toBe(true);
              await vi.advanceTimersByTimeAsync(300_000);
            } else {
              await mgr.autoloopStop(runId, 'operator-stop-during-send');
            }

            rejectSend(new Error('Timeout waiting for response'));
            await chat;

            expect(handle.runner.state).toMatchObject({
              status: 'terminated',
              status_reason: terminalCause === 'hard timeout' ? 'hard_timeout_exceeded' : 'operator-stop-during-send',
              pending_dispatch: null,
            });
            expect(observedTimeouts).toHaveLength(0);
            expect(planner.sendCalls).toHaveLength(1);
          },
        );
      });
    });

    describe('abrupt owner loss then public autoloopResume', () => {
      const OWNER_CHILD = fileURLToPath(new URL('./helpers/autoloop-owner-child.ts', import.meta.url));

      const initGitWorkspace = (workspace: string): void => {
        fs.mkdirSync(workspace, { recursive: true });
        execFileSync('git', ['init', '-b', 'main'], { cwd: workspace });
        execFileSync('git', ['config', 'user.email', 'autoloop-test@example.com'], { cwd: workspace });
        execFileSync('git', ['config', 'user.name', 'autoloop-test'], { cwd: workspace });
        fs.writeFileSync(path.join(workspace, 'README.md'), 'workspace\n');
        execFileSync('git', ['add', 'README.md'], { cwd: workspace });
        execFileSync('git', ['commit', '-m', 'init'], { cwd: workspace });
      };

      const spawnOwner = (runId: string, workspace: string, mode: 'committed-iter' | 'planner-only'): ChildProcess =>
        spawn(process.execPath, ['--import', 'tsx', OWNER_CHILD], {
          env: {
            ...process.env,
            AUTOLOOP_MODE: mode,
            AUTOLOOP_RUN_ID: runId,
            AUTOLOOP_WORKSPACE: workspace,
            CLAWO_WF_DIR: TEST_WF_DIR,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });

      const waitReadyThenSigkill = async (proc: ChildProcess): Promise<void> => {
        let stderr = '';
        proc.stderr?.on('data', (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`owner child never READY: ${stderr.slice(0, 800)}`)), 45_000);
          proc.stdout?.on('data', (chunk: Buffer) => {
            if (chunk.toString().includes('READY')) {
              clearTimeout(timer);
              resolve();
            }
          });
          proc.on('exit', (code, signal) => {
            clearTimeout(timer);
            reject(
              new Error(`owner child exited before READY code=${String(code)} signal=${String(signal)} ${stderr}`),
            );
          });
          proc.on('error', reject);
        });
        proc.kill('SIGKILL');
        await new Promise<void>((resolve) => {
          proc.on('exit', () => resolve());
        });
        await vi.waitFor(
          () => {
            expect(proc.pid === undefined || proc.killed || proc.exitCode !== null).toBe(true);
          },
          { timeout: 5_000, interval: 50 },
        );
      };

      beforeEach(() => {
        vi.useRealTimers();
      });

      it('resumes a committed coder iteration into Reviewer after the owner process dies', async () => {
        const runId = 'kill-owner-open-iter';
        const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
        initGitWorkspace(workspace);
        const ledgerIter = path.join(workspace, 'tasks', runId, 'iter', '0');
        const required = ['directive.json', 'eval_output.json', 'coder_summary.txt', 'diff.patch'] as const;

        const proc = spawnOwner(runId, workspace, 'committed-iter');
        await waitReadyThenSigkill(proc);

        const observer = createManager();
        try {
          await vi.waitFor(
            () => {
              expect(leaseIsStale(readLease(runId))).toBe(true);
              expect(observer.workflowStatus(runId).state).toBe('running');
            },
            { timeout: 5_000, interval: 50 },
          );
          for (const name of required) {
            expect(fs.existsSync(path.join(ledgerIter, name))).toBe(true);
          }
          expect(fs.existsSync(path.join(ledgerIter, 'verdict.json'))).toBe(false);
          const subject = execFileSync('git', ['log', '-1', '--format=%s'], { cwd: workspace, encoding: 'utf8' });
          expect(subject.startsWith('autoloop/iter-0:')).toBe(true);
          const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).trim();
          const proofBefore = fs.readFileSync(path.join(workspace, AUTOLOOP_PROOF_RELPATH));
          expect(proofBefore.toString()).toBe(AUTOLOOP_PROOF_BYTES);
          const artifactBefore = Object.fromEntries(
            required.map((name) => [name, fs.readFileSync(path.join(ledgerIter, name))]),
          );

          const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
          const sessionsPath = path.join(process.env.CLAWO_SESSIONS_DIR!, 'claude-sessions.json');
          // Missing must not compare equal to an empty file: null vs Buffer.
          // Snapshot the killed owner's on-disk bytes as they are — do not plant a row.
          const registryBefore: Buffer | null = actualFs.existsSync(sessionsPath)
            ? actualFs.readFileSync(sessionsPath)
            : null;

          createdConfigs = [];
          mockSessions = [];
          const resumeMgr = createManager();
          const coderName = `autoloop-${runId}-coder`;
          const startSession = resumeMgr.startSession.bind(resumeMgr);
          const sendMessage = resumeMgr.sendMessage.bind(resumeMgr);
          const startCalls: Array<Partial<SessionConfig> & { name?: string }> = [];
          const sendCalls: string[] = [];
          resumeMgr.startSession = async (config) => {
            startCalls.push(config);
            return startSession(config);
          };
          resumeMgr.sendMessage = async (name, message, options) => {
            sendCalls.push(name);
            return sendMessage(name, message, options);
          };
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const origCreate = (resumeMgr as any)._createSession.bind(resumeMgr);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (resumeMgr as any)._createSession = (engine: string, config: SessionConfig): ISession => {
            const mock = origCreate(engine, config) as MockSession;
            if (config.name.endsWith('-reviewer')) {
              mock.sendImplementation = async (message) => {
                const text = typeof message === 'string' ? message : JSON.stringify(message);
                expect(text).toContain('[review_request iter=0]');
                return {
                  text: '```autoloop\n{"tool":"review_complete","args":{"decision":"hold","metric":null,"audit_notes":"recovered from ledger"}}\n```',
                  event: { type: 'result', result: 'ok' },
                };
              };
            }
            return mock;
          };

          // The module fs stub no-ops claude-sessions.json, which would hide a
          // destructive write from the unmocked byte snapshot. For this resume
          // window only, route that path through real disk I/O so a sync
          // savePersistedSessions would change the snapshotted bytes.
          const isClaudeSessionsPath = (p: unknown): boolean =>
            typeof p === 'string' && p.includes('claude-sessions.json');
          const prevExists = vi.mocked(fs.existsSync).getMockImplementation();
          const prevRead = vi.mocked(fs.readFileSync).getMockImplementation();
          const prevWrite = vi.mocked(fs.writeFileSync).getMockImplementation();
          const prevRename = vi.mocked(fs.renameSync).getMockImplementation();
          vi.mocked(fs.existsSync).mockImplementation((p: string) =>
            isClaudeSessionsPath(p) ? actualFs.existsSync(p) : prevExists!(p),
          );
          vi.mocked(fs.readFileSync).mockImplementation((p: string, enc?: string) =>
            isClaudeSessionsPath(p) ? actualFs.readFileSync(p, enc as BufferEncoding) : prevRead!(p, enc),
          );
          vi.mocked(fs.writeFileSync).mockImplementation((p: unknown, ...rest: unknown[]) => {
            if (isClaudeSessionsPath(p)) {
              (actualFs.writeFileSync as (...a: unknown[]) => void)(p, ...rest);
              return;
            }
            return prevWrite!(p, ...rest);
          });
          vi.mocked(fs.renameSync).mockImplementation((from: unknown, to: unknown) => {
            if (isClaudeSessionsPath(from) || isClaudeSessionsPath(to)) {
              (actualFs.renameSync as (...a: unknown[]) => void)(from, to);
              return;
            }
            return prevRename!(from, to);
          });
          vi.mocked(fs.writeFileSync).mockClear();
          vi.mocked(fs.renameSync).mockClear();
          vi.mocked(fs.writeFile).mockClear();
          vi.mocked(fs.rename).mockClear();

          const restoreSessionsFsMock = (): void => {
            vi.mocked(fs.existsSync).mockImplementation(prevExists!);
            vi.mocked(fs.readFileSync).mockImplementation(prevRead!);
            vi.mocked(fs.writeFileSync).mockImplementation(prevWrite!);
            vi.mocked(fs.renameSync).mockImplementation(prevRename!);
          };

          try {
            await resumeMgr.autoloopResume(runId);
            const verdictPath = path.join(ledgerIter, 'verdict.json');
            await vi.waitFor(
              () => {
                expect(fs.existsSync(verdictPath)).toBe(true);
              },
              { timeout: 8_000, interval: 50 },
            );
            const reviewer = mockSessions.find((_, i) => createdConfigs[i]?.name.endsWith('-reviewer'));
            const coder = mockSessions.find((_, i) => createdConfigs[i]?.name.endsWith('-coder'));
            expect(reviewer?.sendCalls.some((c) => String(c.message).includes('[review_request iter=0]'))).toBe(true);
            expect(coder?.sendCalls ?? []).toHaveLength(0);
            expect(startCalls.map((c) => c.name)).not.toContain('autoloop-kill-owner-open-iter-coder');
            expect(createdConfigs.map((c) => c.name)).not.toContain('autoloop-kill-owner-open-iter-coder');
            expect(resumeMgr.hasSession(coderName)).toBe(false);
            expect(resumeMgr.listSessions().some((s) => s.name === coderName)).toBe(false);
            expect(startCalls.some((c) => c.name === coderName && c.resumeSessionId)).toBe(false);
            expect(createdConfigs.some((c) => c.name === coderName && c.resumeSessionId)).toBe(false);
            expect(sendCalls.filter((name) => name === coderName)).toHaveLength(0);
            // Any mocked write/rename of the registry during resume fails even
            // when the module stub would otherwise no-op the bytes. Real-disk
            // pass-through is also live, so a sync save would break the snapshot.
            const registryWriteSync = vi.mocked(fs.writeFileSync).mock.calls.filter((c) => isClaudeSessionsPath(c[0]));
            const registryRenameSync = vi
              .mocked(fs.renameSync)
              .mock.calls.filter((c) => isClaudeSessionsPath(c[0]) || isClaudeSessionsPath(c[1]));
            const registryWriteAsync = vi.mocked(fs.writeFile).mock.calls.filter((c) => isClaudeSessionsPath(c[0]));
            const registryRenameAsync = vi
              .mocked(fs.rename)
              .mock.calls.filter((c) => isClaudeSessionsPath(c[0]) || isClaudeSessionsPath(c[1]));
            expect(registryWriteSync, 'mocked writeFileSync of claude-sessions.json during resume').toEqual([]);
            expect(registryRenameSync, 'mocked renameSync of claude-sessions.json during resume').toEqual([]);
            expect(registryWriteAsync, 'mocked writeFile of claude-sessions.json during resume').toEqual([]);
            expect(registryRenameAsync, 'mocked rename of claude-sessions.json during resume').toEqual([]);
            const registryAfter: Buffer | null = actualFs.existsSync(sessionsPath)
              ? actualFs.readFileSync(sessionsPath)
              : null;
            // Missing must stay missing — never treat absence as Buffer.alloc(0).
            if (registryBefore === null) {
              expect(registryAfter, 'missing claude-sessions.json must stay absent').toBeNull();
            } else {
              expect(registryAfter, 'claude-sessions.json must still exist after resume').not.toBeNull();
              expect(registryAfter!.equals(registryBefore), 'historical registry bytes must be unchanged').toBe(true);
            }
            expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).trim()).toBe(
              headBefore,
            );
            expect(fs.readFileSync(path.join(workspace, AUTOLOOP_PROOF_RELPATH)).equals(proofBefore)).toBe(true);
            for (const name of required) {
              expect(fs.readFileSync(path.join(ledgerIter, name)).equals(artifactBefore[name])).toBe(true);
            }
          } finally {
            // Restore the no-op stub before shutdown so a debounced/shutdown
            // persist cannot rewrite the snapshotted registry after the assert.
            restoreSessionsFsMock();
            await resumeMgr.shutdown();
          }
        } finally {
          await observer.shutdown();
        }
      }, 60_000);

      it('plain autoloopResume starts only the Planner after abrupt loss with no open iteration', async () => {
        const runId = 'kill-owner-planner-only';
        const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
        initGitWorkspace(workspace);

        const proc = spawnOwner(runId, workspace, 'planner-only');
        await waitReadyThenSigkill(proc);

        const observer = createManager();
        try {
          await vi.waitFor(
            () => {
              expect(leaseIsStale(readLease(runId))).toBe(true);
              expect(observer.workflowStatus(runId).state).toBe('running');
            },
            { timeout: 5_000, interval: 50 },
          );

          createdConfigs = [];
          mockSessions = [];
          const resumeMgr = createManager();
          try {
            await resumeMgr.autoloopResume(runId);
            await new Promise((resolve) => setTimeout(resolve, 400));
            expect(createdConfigs.map((c) => c.name)).toEqual([`autoloop-${runId}-planner`]);
            expect(mockSessions).toHaveLength(1);
            const auditPath = path.join(workspace, 'tasks', runId, 'decisions.jsonl');
            const audit = fs.existsSync(auditPath) ? fs.readFileSync(auditPath, 'utf8') : '';
            expect(audit).not.toMatch(/timeout_migration/);
          } finally {
            await resumeMgr.shutdown();
          }
        } finally {
          await observer.shutdown();
        }
      }, 60_000);
    });

    it('records the engines and models spawn_subagents actually chose', async () => {
      // Used to be written as a row into autoloop-registry.jsonl. It lands on
      // the run record now, which is what `autoloop_status` and a later resume
      // read — and unlike the registry, it survives alongside the rest of the
      // run's state rather than in a parallel file with its own lifecycle.
      await mgr.autoloopStart({ runId: 'spawn-persist', workspace: '/tmp' });
      await mgr.getAutoloop('spawn-persist')!.dispatcher.spawnSubagents({
        coder_engine: 'codex',
        coder_model: 'gpt-coder',
        reviewer_engine: 'gemini',
      });

      await vi.waitFor(() => {
        const run = mgr.workflowStatus('spawn-persist');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = run.nodes.main?.data as any;
        expect(data?.roleSelection).toMatchObject({
          coder: { engine: 'codex', model: 'gpt-coder' },
          reviewer: { engine: 'gemini' },
        });
      });
    });
  });

  // ─── Persisted Sessions ─────────────────────────────────────────────

  describe('persisted sessions', () => {
    it('listPersistedSessions returns persisted entries', async () => {
      await mgr.startSession({ name: 'persist-test', cwd: '/tmp' });

      // After starting, the session should be persisted (since mock has sessionId)
      const persisted = mgr.listPersistedSessions();
      expect(persisted.length).toBeGreaterThanOrEqual(1);
      const entry = persisted.find((p) => p.name === 'persist-test');
      expect(entry).toBeDefined();
      expect(entry!.claudeSessionId).toBeDefined();
    });

    it('stopSession removes from persisted sessions', async () => {
      await mgr.startSession({ name: 'persist-remove', cwd: '/tmp' });
      expect(mgr.listPersistedSessions().find((p) => p.name === 'persist-remove')).toBeDefined();

      await mgr.stopSession('persist-remove');
      expect(mgr.listPersistedSessions().find((p) => p.name === 'persist-remove')).toBeUndefined();
    });

    it('persists and restores sandboxMode for non-Claude sessions', async () => {
      await mgr.startSession({
        name: 'readonly-persist',
        cwd: '/tmp',
        engine: 'cursor',
        sandboxMode: 'read-only',
      });
      await mgr.stopSession('readonly-persist', { keepPersisted: true });
      await mgr.startSession({ name: 'readonly-persist', cwd: '/tmp' });

      expect(createdConfigs.at(-1)).toMatchObject({
        engine: 'cursor',
        sandboxMode: 'read-only',
      });
    });

    // A long-lived session resumed by name after a restart keeps its compaction
    // threshold; without it the setting silently lapsed on the first restart.
    it('persists and restores autoCompactPercent', async () => {
      await mgr.startSession({ name: 'ac-persist', cwd: '/tmp', engine: 'cursor', autoCompactPercent: 85 });
      await mgr.stopSession('ac-persist', { keepPersisted: true });
      await mgr.startSession({ name: 'ac-persist', cwd: '/tmp' });

      expect(createdConfigs.at(-1)).toMatchObject({ engine: 'cursor', autoCompactPercent: 85 });
    });

    it('persists and restores chrome', async () => {
      await mgr.startSession({ name: 'chrome-persist', cwd: '/tmp', engine: 'cursor', chrome: true });
      await mgr.stopSession('chrome-persist', { keepPersisted: true });
      await mgr.startSession({ name: 'chrome-persist', cwd: '/tmp' });

      expect(createdConfigs.at(-1)).toMatchObject({ engine: 'cursor', chrome: true });
    });

    it("resumes on a Claude Code alias as named, and on an overridden one's model", async () => {
      await mgr.startSession({ name: 'alias', cwd: '/tmp', model: 'opus' });
      await mgr.stopSession('alias', { keepPersisted: true });
      await mgr.startSession({ name: 'alias', cwd: '/tmp' });
      expect(createdConfigs.at(-1)!.model).toBe('opus');

      // The overrides are not stored, so the name alone would lose the model it stood for.
      const modelOverrides = { opus: 'claude-opus-4-1' };
      await mgr.startSession({ name: 'over', cwd: '/tmp', model: 'opus', modelOverrides });
      await mgr.stopSession('over', { keepPersisted: true });
      await mgr.startSession({ name: 'over', cwd: '/tmp' });
      expect(createdConfigs.at(-1)!.model).toBe('claude-opus-4-1');
    });

    it('persists and restores the real Codex thread ID', async () => {
      await mgr.startSession({ name: 'codex-persist', cwd: '/tmp', engine: 'codex', sandboxMode: 'read-only' });
      lastMock().threadId = '019c6dcb-93ad-7dc1-b531-418d213b8761';
      await mgr.sendMessage('codex-persist', 'hello');
      await mgr.stopSession('codex-persist', { keepPersisted: true });

      await mgr.startSession({ name: 'codex-persist', cwd: '/tmp' });

      expect(createdConfigs.at(-1)).toMatchObject({
        engine: 'codex',
        sandboxMode: 'read-only',
        resumeSessionId: '019c6dcb-93ad-7dc1-b531-418d213b8761',
      });
    });

    it('persists the agy conversation UUID after first send and never the synthetic session ID', async () => {
      const info = await mgr.startSession({ name: 'agy-persist', cwd: '/tmp', engine: 'agy' });
      expect(info.claudeSessionId).toBeUndefined();
      expect(mgr.listPersistedSessions().find((p) => p.name === 'agy-persist')).toBeUndefined();

      lastMock().conversationId = '99999999-8888-7777-6666-555555555555';
      const result = await mgr.sendMessage('agy-persist', 'hello');

      expect(result.sessionId).toBe('99999999-8888-7777-6666-555555555555');
      const entry = mgr.listPersistedSessions().find((p) => p.name === 'agy-persist');
      expect(entry?.claudeSessionId).toBe('99999999-8888-7777-6666-555555555555');
      expect(entry?.claudeSessionId).not.toMatch(/^mock-session-/);
    });
  });

  // ─── Council ────────────────────────────────────────────────────────

  describe('council', () => {
    it('councilStatus returns undefined for unknown council', () => {
      expect(mgr.councilStatus('unknown-council')).toBeUndefined();
    });

    it('councilAbort throws for unknown council', () => {
      expect(() => mgr.councilAbort('unknown')).toThrow("Council 'unknown' not found");
    });

    it('councilInject throws for unknown council', () => {
      expect(() => mgr.councilInject('unknown', 'msg')).toThrow("Council 'unknown' not found");
    });

    it('councilReview throws for unknown council', async () => {
      await expect(mgr.councilReview('unknown')).rejects.toThrow("Council 'unknown' not found");
    });

    it('councilAccept throws for unknown council', async () => {
      await expect(mgr.councilAccept('unknown')).rejects.toThrow("Council 'unknown' not found");
    });

    it('councilReject throws for unknown council', async () => {
      await expect(mgr.councilReject('unknown', 'bad work')).rejects.toThrow("Council 'unknown' not found");
    });
  });

  // ─── Agent, skill and rule files ──────────────────────────────────────

  describe('agent, skill and rule files', () => {
    let dir: string;
    beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-sm-files-'))));
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('writes an agent with a name, and descriptions YAML reads whatever they hold', () => {
      const description = 'Use when: "reviewing"\nmore';
      const file = mgr.createAgent('rev', dir, description, 'Review.');
      expect(fs.readFileSync(file, 'utf8')).toBe(
        `---\nname: rev\ndescription: ${JSON.stringify(description)}\n---\n\nReview.\n`,
      );
      expect(mgr.listAgents(dir)[0]).toMatchObject({ name: 'rev', description });

      const skill = mgr.createSkill('deploy', dir, { description, trigger: 'on: deploy' });
      expect(fs.readFileSync(skill, 'utf8')).toContain(
        `description: ${JSON.stringify(description)}\ntrigger: "on: deploy"\n`,
      );
      expect(mgr.listSkills(dir)[0]).toMatchObject({ name: 'deploy', description });

      const rule = mgr.createRule('ts', dir, { description, paths: '**/*.ts', condition: 'a: b' });
      expect(fs.readFileSync(rule, 'utf8')).toContain('paths: "**/*.ts"\nif: "a: b"\n');
      expect(mgr.listRules(dir)[0]).toMatchObject({ description, paths: '**/*.ts', condition: 'a: b' });
      // A list, or a value already quoted, is YAML as it stands.
      const list = mgr.createRule('list', dir, { paths: '["src/**", "bin/**"]', condition: "'a: b'" });
      expect(fs.readFileSync(list, 'utf8')).toContain(`paths: ["src/**", "bin/**"]\nif: 'a: b'\n`);
    });

    it('reads an unquoted description as it stands', () => {
      fs.mkdirSync(path.join(dir, '.claude', 'agents'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.claude', 'agents', 'old.md'), '---\ndescription: "Fast" reviews\n---\n');
      expect(mgr.listAgents(dir)[0].description).toBe('"Fast" reviews');
    });

    it('refuses to create what exists, and leaves it as it is', () => {
      for (const [kind, create] of [
        ['agent', () => mgr.createAgent('x', dir, 'd', 'mine')],
        ['skill', () => mgr.createSkill('x', dir, { prompt: 'mine' })],
        ['rule', () => mgr.createRule('x', dir, { content: 'mine' })],
      ] as const) {
        const file = create();
        const before = fs.readFileSync(file, 'utf8');
        expect(create).toThrow(`${kind} 'x' already exists at ${file}`);
        expect(fs.readFileSync(file, 'utf8')).toBe(before);
      }
    });

    it('lists a skill linked into the directory, and skips a dangling link', () => {
      const skills = path.join(dir, '.claude', 'skills');
      const elsewhere = path.join(dir, 'linked');
      fs.mkdirSync(skills, { recursive: true });
      fs.mkdirSync(elsewhere);
      fs.writeFileSync(path.join(elsewhere, 'SKILL.md'), '---\ndescription: shared\n---\n');
      fs.symlinkSync(elsewhere, path.join(skills, 'linked'));
      fs.symlinkSync(path.join(dir, 'gone'), path.join(skills, 'gone'));
      fs.symlinkSync('loop', path.join(skills, 'loop'));
      expect(mgr.listSkills(dir)).toEqual([{ name: 'linked', hasSkillMd: true, description: 'shared' }]);
    });
  });

  // ─── Input Validation ─────────────────────────────────────────────────

  describe('input validation', () => {
    it('createAgent rejects path-traversal names', () => {
      expect(() => mgr.createAgent('../../etc/evil', '/tmp')).toThrow('Invalid name');
    });

    it('createAgent rejects names with dots', () => {
      expect(() => mgr.createAgent('evil.md', '/tmp')).toThrow('Invalid name');
    });

    it('createSkill rejects path-traversal names', () => {
      expect(() => mgr.createSkill('../../etc/evil', '/tmp')).toThrow('Invalid name');
    });

    it('createRule rejects path-traversal names', () => {
      expect(() => mgr.createRule('../../etc/evil', '/tmp')).toThrow('Invalid name');
    });

    it('listAgents rejects unsafe cwd', () => {
      expect(() => mgr.listAgents('/etc')).toThrow('Unsafe working directory');
    });

    it('listSkills rejects unsafe cwd', () => {
      expect(() => mgr.listSkills('/etc')).toThrow('Unsafe working directory');
    });

    it('listRules rejects unsafe cwd', () => {
      expect(() => mgr.listRules('/etc')).toThrow('Unsafe working directory');
    });

    it('getVersion returns a version string', () => {
      const version = mgr.getVersion();
      expect(typeof version).toBe('string');
      expect(version.length).toBeGreaterThan(0);
    });
  });

  // ─── Closed-ledger resume (S1 RED) + preserve controls (S1 GREEN) ─────
  // Authorized test-only fixtures on pristine base src. NO production fix.
  describe('closed-ledger-resume', () => {
    const OWNER_CHILD = fileURLToPath(new URL('./helpers/autoloop-owner-child.ts', import.meta.url));
    const MARKER = 'CLOSED_LEDGER_MALFORMED_MARKER_9f3c2a';

    const fence = (tool: string, args: Record<string, unknown>): string =>
      `\`\`\`autoloop\n${JSON.stringify({ tool, args })}\n\`\`\``;

    const sha256Hex = (data: Buffer | string): string => {
      const input = typeof data === 'string' ? Buffer.from(data) : data;
      return createHash('sha256').update(input).digest('hex');
    };

    /** Observation-only fact line; must print before the first failing assertion. */
    const s1Fact = (fields: Record<string, unknown>): void => {
      // Paths in fields must already be workspace-relative; no secrets.
      console.log(`S1_FACT ${JSON.stringify(fields)}`);
    };

    /**
     * Capture logger console channels used by the default Logger (info/debug →
     * console.log). Forward every call to the originals so S1_FACT stdout
     * emission and vitest tee keep working.
     */
    const withCapturedConsoleLogs = async <T>(fn: () => Promise<T>): Promise<{ result: T; logText: string }> => {
      const logChunks: string[] = [];
      const origLog = console.log;
      const origInfo = console.info;
      const origWarn = console.warn;
      const origError = console.error;
      const captureAndForward =
        (orig: (...a: unknown[]) => void) =>
        (...args: unknown[]) => {
          logChunks.push(args.map(String).join(' '));
          orig(...args);
        };
      console.log = captureAndForward(origLog) as typeof console.log;
      console.info = captureAndForward(origInfo) as typeof console.info;
      console.warn = captureAndForward(origWarn) as typeof console.warn;
      console.error = captureAndForward(origError) as typeof console.error;
      try {
        const result = await fn();
        return { result, logText: logChunks.join('\n') };
      } finally {
        console.log = origLog;
        console.info = origInfo;
        console.warn = origWarn;
        console.error = origError;
      }
    };

    const initGitWorkspace = (workspace: string): void => {
      fs.mkdirSync(workspace, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: workspace });
      execFileSync('git', ['config', 'user.email', 'autoloop-test@example.com'], { cwd: workspace });
      execFileSync('git', ['config', 'user.name', 'autoloop-test'], { cwd: workspace });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: workspace });
      fs.writeFileSync(path.join(workspace, 'README.md'), 'workspace\n');
      execFileSync('git', ['add', 'README.md'], { cwd: workspace });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: workspace });
    };

    const runJsonPath = (runId: string): string => path.join(TEST_WF_DIR, runId, 'run.json');

    const relCheckpoint = (runId: string): string => `${runId}/run.json`;

    const readPublishedState = (
      manager: InstanceType<typeof SessionManager>,
      runId: string,
    ): { iter: number; metric_history: number[]; status: string; pending_dispatch: unknown } => {
      const status = manager.workflowStatus(runId);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const state = (status.nodes.main?.data as any)?.state;
      return {
        iter: state?.iter ?? -1,
        metric_history: Array.isArray(state?.metric_history) ? state.metric_history : [],
        status: String(state?.status ?? status.state),
        pending_dispatch: state?.pending_dispatch ?? null,
      };
    };

    const recordCheckpointFact = (
      test: string,
      phase: string,
      manager: InstanceType<typeof SessionManager> | null,
      runId: string,
    ): { iter: number; metric_history: number[]; bytes: Buffer; sha256: string; len: number } => {
      const bytes = fs.existsSync(runJsonPath(runId)) ? fs.readFileSync(runJsonPath(runId)) : Buffer.alloc(0);
      const published = manager
        ? readPublishedState(manager, runId)
        : { iter: -1, metric_history: [], status: 'n/a', pending_dispatch: null };
      // Prefer live published state when a manager is attached; fall back to durable bytes.
      let iter = published.iter;
      let metric_history = published.metric_history;
      let pending = published.pending_dispatch !== null && published.pending_dispatch !== undefined;
      if (manager === null && bytes.length > 0) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const parsed = JSON.parse(bytes.toString('utf8')) as any;
          const state = parsed?.nodes?.main?.data?.state;
          iter = state?.iter ?? -1;
          metric_history = Array.isArray(state?.metric_history) ? state.metric_history : [];
          pending = state?.pending_dispatch != null;
        } catch {
          /* durable parse failure recorded via iter=-1 */
        }
      }
      const sha = sha256Hex(bytes);
      s1Fact({
        test,
        path: relCheckpoint(runId),
        phase,
        iter,
        metric_history,
        pending_dispatch: pending,
        checkpoint_sha256: sha,
        checkpoint_len: bytes.length,
      });
      return { iter, metric_history, bytes, sha256: sha, len: bytes.length };
    };

    const snapshotLedgerIter = (workspace: string, runId: string, uptoExclusive: number): Record<string, Buffer> => {
      const out: Record<string, Buffer> = {};
      for (let i = 0; i < uptoExclusive; i++) {
        const dir = path.join(workspace, 'tasks', runId, 'iter', String(i));
        if (!fs.existsSync(dir)) continue;
        for (const name of fs.readdirSync(dir)) {
          const p = path.join(dir, name);
          if (fs.statSync(p).isFile()) out[`iter/${i}/${name}`] = fs.readFileSync(p);
        }
      }
      return out;
    };

    const ledgerFileShas = (workspace: string, runId: string, uptoExclusive: number): Record<string, string> => {
      const snap = snapshotLedgerIter(workspace, runId, uptoExclusive);
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(snap)) out[k] = sha256Hex(v);
      return out;
    };

    /** Exact fixed refusal message (message property, not substring). */
    const CLOSED_LEDGER_REFUSAL_MSG = 'Autoloop resume refused: ledger closed-prefix is incomplete or malformed';

    const snapshotLedgerAll = (workspace: string, runId: string): Record<string, Buffer> => {
      const root = path.join(workspace, 'tasks', runId);
      const out: Record<string, Buffer> = {};
      if (!fs.existsSync(root)) return out;
      const walk = (dir: string, rel: string): void => {
        for (const name of fs.readdirSync(dir).sort()) {
          const p = path.join(dir, name);
          const r = rel ? `${rel}/${name}` : name;
          const st = fs.statSync(p);
          if (st.isDirectory()) walk(p, r);
          else if (st.isFile()) out[r] = fs.readFileSync(p);
        }
      };
      walk(root, '');
      return out;
    };

    const assertLedgerInventoryEqual = (before: Record<string, Buffer>, workspace: string, runId: string): void => {
      const after = snapshotLedgerAll(workspace, runId);
      expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
      for (const [k, v] of Object.entries(before)) {
        expect(after[k]?.equals(v)).toBe(true);
      }
    };

    type CheckpointProgress = {
      iter: number | undefined;
      metric_history: number[];
      pending_dispatch: unknown;
    };

    const readCheckpointProgress = (runId: string): CheckpointProgress => {
      const p = runJsonPath(runId);
      if (!fs.existsSync(p)) return { iter: undefined, metric_history: [], pending_dispatch: null };
      const rec = JSON.parse(fs.readFileSync(p, 'utf8')) as {
        nodes?: { main?: { data?: { state?: Record<string, unknown> } } };
      };
      const state = rec.nodes?.main?.data?.state;
      return {
        iter: typeof state?.iter === 'number' ? state.iter : undefined,
        metric_history: Array.isArray(state?.metric_history) ? (state.metric_history as number[]) : [],
        pending_dispatch: state?.pending_dispatch ?? null,
      };
    };

    const worktreeGitSnapshot = (workspace: string): { head: string; porcelain: string } => ({
      head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace }).toString('utf8').trim(),
      porcelain: execFileSync('git', ['status', '--porcelain'], { cwd: workspace }).toString('utf8'),
    });

    type WireMode = 'auto-continue' | 'chat-driven';

    const wireClosedLedgerSessions = (
      manager: InstanceType<typeof SessionManager>,
      workspace: string,
      closeCount: number,
      opts: {
        mode?: WireMode;
        afterClose?: 'idle' | 'directive-only';
        directiveOnlyIter?: number;
      } = {},
    ): { coderSends: string[]; reviewerSends: string[]; plannerSends: string[]; plannerDirectives: number } => {
      const mode: WireMode = opts.mode ?? 'auto-continue';
      const coderSends: string[] = [];
      const reviewerSends: string[] = [];
      const plannerSends: string[] = [];
      let plannerDirectives = 0;
      let chatDrivenSpawned = false;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const origCreate = (manager as any)._createSession.bind(manager);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (manager as any)._createSession = (engine: string, config: SessionConfig): ISession => {
        const mock = origCreate(engine, config) as MockSession;
        if (config.name.endsWith('-planner')) {
          mock.sendImplementation = async (message) => {
            const text = typeof message === 'string' ? message : JSON.stringify(message);
            plannerSends.push(text);
            const isIterDone = /\[system\] iter \d+ done\./.test(text);
            const isAck = text.includes('directive_ack') || text.includes('[system] coder');
            const isChat = !isIterDone && !isAck;

            if (mode === 'chat-driven') {
              // Exactly one send_directive (or spawn+initial) per chat; plain text otherwise.
              if (isIterDone || isAck) {
                return { text: 'chat-driven: no control on iter_done/ack', event: { type: 'result', result: 'ok' } };
              }
              if (isChat) {
                if (!chatDrivenSpawned) {
                  chatDrivenSpawned = true;
                  plannerDirectives += 1;
                  return {
                    text: fence('spawn_subagents', {
                      initial_directive: {
                        goal: 'close iteration 0',
                        constraints: [],
                        success_criteria: [],
                        max_attempts: 1,
                      },
                    }),
                    event: { type: 'result', result: 'ok' },
                  };
                }
                plannerDirectives += 1;
                return {
                  text: fence('send_directive', {
                    goal: 'chat-driven next iteration',
                    constraints: [],
                    success_criteria: [],
                    max_attempts: 1,
                  }),
                  event: { type: 'result', result: 'ok' },
                };
              }
              return { text: 'chat-driven: plain', event: { type: 'result', result: 'ok' } };
            }

            // auto-continue mode (R1, idempotency, partial, gap, malformed, boot, workflow)
            const done = text.match(/\[system\] iter (\d+) done\./);
            if (done) {
              const finished = Number(done[1]);
              const next = finished + 1;
              if (opts.afterClose === 'directive-only' && opts.directiveOnlyIter === next) {
                plannerDirectives += 1;
                return {
                  text: fence('send_directive', {
                    goal: `directive-only trailing iter ${next}`,
                    constraints: [],
                    success_criteria: [],
                    max_attempts: 1,
                  }),
                  event: { type: 'result', result: 'ok' },
                };
              }
              if (next < closeCount) {
                plannerDirectives += 1;
                return {
                  text: fence('send_directive', {
                    goal: `close iteration ${next}`,
                    constraints: [],
                    success_criteria: [],
                    max_attempts: 1,
                  }),
                  event: { type: 'result', result: 'ok' },
                };
              }
              return { text: 'ledger closed', event: { type: 'result', result: 'ok' } };
            }
            if (isAck) {
              return { text: 'ack noted', event: { type: 'result', result: 'ok' } };
            }
            plannerDirectives += 1;
            return {
              text: fence('spawn_subagents', {
                initial_directive: {
                  goal: 'close iteration 0',
                  constraints: [],
                  success_criteria: [],
                  max_attempts: 1,
                },
              }),
              event: { type: 'result', result: 'ok' },
            };
          };
        } else if (config.name.endsWith('-coder')) {
          mock.sendImplementation = async (message) => {
            const text = typeof message === 'string' ? message : JSON.stringify(message);
            coderSends.push(text);
            if (opts.afterClose === 'directive-only' && opts.directiveOnlyIter !== undefined) {
              const m = text.match(/\[directive iter=(\d+)\]/);
              const iter = m ? Number(m[1]) : -1;
              if (iter === opts.directiveOnlyIter) {
                return { text: 'need clarification on trailing directive', event: { type: 'result', result: 'ok' } };
              }
            }
            const m = text.match(/\[directive iter=(\d+)\]/);
            const iter = m ? Number(m[1]) : 0;
            const metric = 100 + iter;
            fs.writeFileSync(path.join(workspace, `closed-${iter}.txt`), `closed-bytes-${iter}\n`);
            return {
              text: fence('iter_complete', {
                summary: `closed iter ${iter}`,
                eval_output: { metric, gates: [] },
              }),
              event: { type: 'result', result: 'ok' },
            };
          };
        } else if (config.name.endsWith('-reviewer')) {
          mock.sendImplementation = async (message) => {
            const text = typeof message === 'string' ? message : JSON.stringify(message);
            reviewerSends.push(text);
            const m = text.match(/\[review_request iter=(\d+)\]/);
            const iter = m ? Number(m[1]) : 0;
            const metric = 100 + iter;
            return {
              text: fence('review_complete', {
                decision: 'advance',
                metric,
                audit_notes: `advance ${iter}`,
              }),
              event: { type: 'result', result: 'ok' },
            };
          };
        }
        return mock;
      };
      return {
        coderSends,
        reviewerSends,
        plannerSends,
        get plannerDirectives() {
          return plannerDirectives;
        },
      };
    };

    const closeLedger = async (
      manager: InstanceType<typeof SessionManager>,
      runId: string,
      workspace: string,
      closeCount: number,
      opts: {
        mode?: WireMode;
        afterClose?: 'idle' | 'directive-only';
        directiveOnlyIter?: number;
      } = {},
    ) => {
      const tracks = wireClosedLedgerSessions(manager, workspace, closeCount, opts);
      await manager.autoloopStart({ runId, workspace });
      if (opts.mode === 'chat-driven') {
        for (let i = 0; i < closeCount; i++) {
          await manager.autoloopChat(runId, `chat-driven close step ${i}`);
          await vi.waitFor(
            () => {
              expect(fs.existsSync(path.join(workspace, 'tasks', runId, 'iter', String(i), 'verdict.json'))).toBe(true);
            },
            { timeout: 15_000, interval: 50 },
          );
        }
      } else {
        await manager.autoloopChat(runId, `close ${closeCount} iterations`);
        for (let i = 0; i < closeCount; i++) {
          await vi.waitFor(
            () => {
              expect(fs.existsSync(path.join(workspace, 'tasks', runId, 'iter', String(i), 'verdict.json'))).toBe(true);
            },
            { timeout: 15_000, interval: 50 },
          );
        }
        if (opts.afterClose === 'directive-only' && opts.directiveOnlyIter !== undefined) {
          await vi.waitFor(
            () => {
              expect(
                fs.existsSync(
                  path.join(workspace, 'tasks', runId, 'iter', String(opts.directiveOnlyIter), 'directive.json'),
                ),
              ).toBe(true);
            },
            { timeout: 10_000, interval: 50 },
          );
        }
      }
      return tracks;
    };

    const terminateAndReconstruct = async (runId: string): Promise<InstanceType<typeof SessionManager>> => {
      await mgr.autoloopStop(runId, 'closed-ledger-stop');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (mgr as any).kernel.wait(runId);
      await mgr.shutdown();
      mgr = createManager();
      return mgr;
    };

    const spawnClosedOwner = (runId: string, workspace: string, closeCount: number): ChildProcess =>
      spawn(process.execPath, ['--import', 'tsx', OWNER_CHILD], {
        env: {
          ...process.env,
          AUTOLOOP_MODE: 'closed-iterations',
          AUTOLOOP_CLOSE_COUNT: String(closeCount),
          AUTOLOOP_RUN_ID: runId,
          AUTOLOOP_WORKSPACE: workspace,
          CLAWO_WF_DIR: TEST_WF_DIR,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

    const waitReadyThenSigkill = async (proc: ChildProcess): Promise<void> => {
      let stderr = '';
      proc.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`owner child never READY: ${stderr.slice(0, 800)}`)), 60_000);
        proc.stdout?.on('data', (chunk: Buffer) => {
          if (chunk.toString().includes('READY')) {
            clearTimeout(timer);
            resolve();
          }
        });
        proc.on('exit', (code, signal) => {
          clearTimeout(timer);
          reject(new Error(`owner child exited before READY code=${String(code)} signal=${String(signal)} ${stderr}`));
        });
        proc.on('error', reject);
      });
      proc.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        proc.on('exit', () => resolve());
      });
    };

    beforeEach(() => {
      vi.useRealTimers();
    });

    it('R1 two-iteration shape: closed 0..1 then stop/reconstruct/resume restores iter 2 and metrics', async () => {
      const test = 'R1-two-iterations';
      const runId = 'closed-two-iterations-r1';
      const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
      initGitWorkspace(workspace);
      const expectedMetrics = [100, 101];

      await closeLedger(mgr, runId, workspace, 2);
      const beforeStop = recordCheckpointFact(test, 'before-stop', mgr, runId);
      expect(beforeStop.iter).toBe(2);
      expect(beforeStop.metric_history).toEqual(expectedMetrics);

      await terminateAndReconstruct(runId);
      const storedBeforeResume = recordCheckpointFact(test, 'after-stop-before-resume', null, runId);
      expect(storedBeforeResume.iter).toBe(2);
      expect(storedBeforeResume.metric_history).toEqual(expectedMetrics);

      wireClosedLedgerSessions(mgr, workspace, 2);
      const after = await mgr.autoloopResume(runId);
      const afterResume = recordCheckpointFact(test, 'after-resume', mgr, runId);
      // Target behaviour (expected RED on base): resume continues at K+1 with rebuilt history.
      expect(after.iter).toBe(2);
      expect(after.metric_history).toEqual(expectedMetrics);
      expect(afterResume.iter).toBe(2);
      expect(beforeStop.sha256 === afterResume.sha256).toBe(false);
    }, 60_000);

    it('R2 six-iteration shape: closed 0..5, resume bytes, second fresh manager expects iter 6 only', async () => {
      const test = 'R2-six-iterations';
      const runId = 'closed-six-iterations-r2';
      const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
      initGitWorkspace(workspace);
      const expectedMetrics = [100, 101, 102, 103, 104, 105];

      // Phase 1: close 0..5 via chat-driven planner (one directive per chat).
      const closeTracks = await closeLedger(mgr, runId, workspace, 6, { mode: 'chat-driven' });
      s1Fact({
        test,
        path: 'planner',
        phase: 'after-close',
        plannerDirectives: closeTracks.plannerDirectives,
        coderSends: closeTracks.coderSends.length,
        reviewerSends: closeTracks.reviewerSends.length,
      });

      // Phase 2: before any stop, assert checkpoint current; record facts + ledger shas + commits.
      const beforeStop = recordCheckpointFact(test, 'before-stop', mgr, runId);
      expect(beforeStop.iter).toBe(6);
      expect(beforeStop.metric_history).toEqual(expectedMetrics);
      const ledgerShasBefore = ledgerFileShas(workspace, runId, 6);
      s1Fact({ test, path: 'tasks/' + runId + '/iter', phase: 'before-stop-ledger-shas', shas: ledgerShasBefore });
      const commitsBefore = execFileSync('git', ['log', '--format=%H %s'], { cwd: workspace, encoding: 'utf8' })
        .trim()
        .split('\n')
        .filter((line) => line.includes('autoloop/iter-'));
      s1Fact({ test, path: 'git', phase: 'before-stop-iter-commits', commits: commitsBefore });
      expect(commitsBefore.length).toBe(6);

      // Phase 3: stop, reconstruct, resume once — record published checkpoint as FACT ONLY.
      await terminateAndReconstruct(runId);
      wireClosedLedgerSessions(mgr, workspace, 6, { mode: 'chat-driven' });
      const firstResume = await mgr.autoloopResume(runId);
      const firstResumeFact = recordCheckpointFact(test, 'after-first-resume-fact-only', mgr, runId);
      const publishedBytes = firstResumeFact.bytes;
      s1Fact({
        test,
        path: relCheckpoint(runId),
        phase: 'first-resume-returned-iter',
        returned_iter: firstResume.iter,
        returned_metrics: firstResume.metric_history,
      });

      await mgr.autoloopStop(runId, 'capture-bytes');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (mgr as any).kernel.wait(runId);
      await mgr.shutdown();

      // Phase 4–5: plant those bytes; second fresh manager; TARGET iter 6 (expected RED on base).
      mgr = createManager();
      fs.writeFileSync(runJsonPath(runId), publishedBytes);
      const tracks = wireClosedLedgerSessions(mgr, workspace, 6, { mode: 'chat-driven' });
      const second = await mgr.autoloopResume(runId);
      recordCheckpointFact(test, 'after-second-resume', mgr, runId);
      expect(second.iter).toBe(6);
      // NOT REACHED on base after the tip-reset assertion above fails:
      // expect(second.metric_history).toEqual(expectedMetrics)
      // one chat → only iter/6, one coder, one reviewer with 6 prior_metrics
      // iter/0..5 byte-identical; six iteration commits still present
      expect(second.metric_history).toEqual(expectedMetrics);

      const coderBefore = tracks.coderSends.length;
      const reviewerBefore = tracks.reviewerSends.length;
      const plannerName = `autoloop-${runId}-planner`;
      const planner = mockSessions.find((_, i) => createdConfigs[i]?.name === plannerName);
      expect(planner).toBeDefined();
      // One chat → exactly one send_directive (chat-driven already enforces this).
      await mgr.autoloopChat(runId, 'open only the next iteration');
      await vi.waitFor(
        () => {
          expect(fs.existsSync(path.join(workspace, 'tasks', runId, 'iter', '6', 'directive.json'))).toBe(true);
        },
        { timeout: 15_000, interval: 50 },
      );
      await vi.waitFor(
        () => {
          expect(fs.existsSync(path.join(workspace, 'tasks', runId, 'iter', '6', 'verdict.json'))).toBe(true);
        },
        { timeout: 15_000, interval: 50 },
      );
      expect(tracks.coderSends.length - coderBefore).toBe(1);
      expect(tracks.reviewerSends.length - reviewerBefore).toBe(1);
      const lastReview = tracks.reviewerSends[tracks.reviewerSends.length - 1] ?? '';
      // prior_metrics rebuilt with six closed metrics
      for (const m of expectedMetrics) {
        expect(lastReview).toContain(String(m));
      }
      const ledgerShasAfter = ledgerFileShas(workspace, runId, 6);
      for (const [k, v] of Object.entries(ledgerShasBefore)) {
        expect(ledgerShasAfter[k], k).toBe(v);
      }
      const commitsAfter = execFileSync('git', ['log', '--format=%H %s'], { cwd: workspace, encoding: 'utf8' })
        .trim()
        .split('\n')
        .filter((line) => /autoloop\/iter-[0-5]:/.test(line));
      expect(commitsAfter.length).toBe(6);
    }, 180_000);

    it('idempotency: two consecutive resumes yield the same state and write no ledger bytes', async () => {
      const test = 'idempotency';
      const runId = 'closed-idempotent';
      const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
      initGitWorkspace(workspace);
      await closeLedger(mgr, runId, workspace, 2);
      recordCheckpointFact(test, 'before-stop', mgr, runId);
      await terminateAndReconstruct(runId);
      wireClosedLedgerSessions(mgr, workspace, 2);
      const ledgerBefore = snapshotLedgerIter(workspace, runId, 2);
      const a = await mgr.autoloopResume(runId);
      recordCheckpointFact(test, 'after-first-resume', mgr, runId);
      const mid = snapshotLedgerIter(workspace, runId, 2);
      const b = await mgr.autoloopResume(runId);
      recordCheckpointFact(test, 'after-second-resume', mgr, runId);
      expect(a.iter).toBe(2);
      expect(b.iter).toBe(2);
      expect(a.metric_history).toEqual([100, 101]);
      expect(b.metric_history).toEqual(a.metric_history);
      for (const [k, v] of Object.entries(ledgerBefore)) {
        expect(mid[k]?.equals(v), `after first resume ${k}`).toBe(true);
        expect(snapshotLedgerIter(workspace, runId, 2)[k]?.equals(v), `after second resume ${k}`).toBe(true);
      }
    }, 60_000);

    it('partial trailing directive-only iter/K+1: resume expects K+1 and no Coder retry', async () => {
      const test = 'partial-directive-only';
      const runId = 'closed-directive-only';
      const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
      initGitWorkspace(workspace);
      const tracks = await closeLedger(mgr, runId, workspace, 2, {
        afterClose: 'directive-only',
        directiveOnlyIter: 2,
      });
      recordCheckpointFact(test, 'before-stop', mgr, runId);
      expect(fs.existsSync(path.join(workspace, 'tasks', runId, 'iter', '2', 'directive.json'))).toBe(true);
      expect(fs.existsSync(path.join(workspace, 'tasks', runId, 'iter', '2', 'verdict.json'))).toBe(false);
      const coderBefore = tracks.coderSends.length;

      await terminateAndReconstruct(runId);
      const tracks2 = wireClosedLedgerSessions(mgr, workspace, 2);
      const after = await mgr.autoloopResume(runId);
      recordCheckpointFact(test, 'after-resume', mgr, runId);
      expect(after.iter).toBe(2);
      expect(tracks2.coderSends.length).toBe(0);
      expect(tracks.coderSends.length).toBe(coderBefore);
    }, 60_000);

    it('owner-loss path: closed iterations then SIGKILL, reconstruct + resume restores tip', async () => {
      const test = 'owner-loss';
      const runId = 'closed-owner-loss';
      const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
      initGitWorkspace(workspace);
      const proc = spawnClosedOwner(runId, workspace, 2);
      await waitReadyThenSigkill(proc);

      const observer = createManager();
      try {
        await vi.waitFor(
          () => {
            expect(leaseIsStale(readLease(runId))).toBe(true);
            expect(observer.workflowStatus(runId).state).toBe('running');
          },
          { timeout: 5_000, interval: 50 },
        );
        const beforeKill = recordCheckpointFact(test, 'before-resume-after-kill', observer, runId);
        expect(beforeKill.iter).toBe(2);
        expect(beforeKill.metric_history).toEqual([100, 101]);

        createdConfigs = [];
        mockSessions = [];
        const resumeMgr = createManager();
        try {
          wireClosedLedgerSessions(resumeMgr, workspace, 2);
          const after = await resumeMgr.autoloopResume(runId);
          recordCheckpointFact(test, 'after-resume', resumeMgr, runId);
          expect(after.iter).toBe(2);
          expect(after.metric_history).toEqual([100, 101]);
        } finally {
          await resumeMgr.shutdown();
        }
      } finally {
        await observer.shutdown();
      }
    }, 90_000);

    it('workflowResume on terminal closed run records unreachable', async () => {
      const test = 'workflowResume-unreachable';
      const runId = 'closed-workflow-resume';
      const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
      initGitWorkspace(workspace);
      await closeLedger(mgr, runId, workspace, 2);
      await terminateAndReconstruct(runId);
      const before = recordCheckpointFact(test, 'before-workflowResume', null, runId);
      const plannerStartsBefore = createdConfigs.filter((c) => c.name.endsWith('-planner')).length;
      await mgr.workflowResume(runId);
      const after = recordCheckpointFact(test, 'after-workflowResume', null, runId);
      const plannerStartsAfter = createdConfigs.filter((c) => c.name.endsWith('-planner')).length;
      s1Fact({
        test,
        path: 'workflowResume',
        phase: 'reachability',
        reachable: false,
        planner_starts_before: plannerStartsBefore,
        planner_starts_after: plannerStartsAfter,
        checkpoint_unchanged: before.sha256 === after.sha256,
      });
      // Direct unreachability asserts (not a tip-restore success).
      expect(plannerStartsAfter).toBe(plannerStartsBefore);
      expect(after.sha256).toBe(before.sha256);
      expect(before.iter).toBe(2);
    }, 60_000);

    it('gap fixture: closed 0..1 with closed iter/3 marker; no iter/2', async () => {
      const test = 'gap-marker';
      const runId = 'closed-gap-marker';
      const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
      initGitWorkspace(workspace);
      await closeLedger(mgr, runId, workspace, 2);
      // Gap: no iter/2; correctly shaped closed iter/3 with marker in a string field.
      expect(fs.existsSync(path.join(workspace, 'tasks', runId, 'iter', '2'))).toBe(false);
      const iter3 = path.join(workspace, 'tasks', runId, 'iter', '3');
      fs.mkdirSync(iter3, { recursive: true });
      fs.writeFileSync(
        path.join(iter3, 'directive.json'),
        JSON.stringify({
          schema_version: 1,
          iter: 3,
          goal: 'gap',
          constraints: [],
          success_criteria: [],
          max_attempts: 1,
        }),
      );
      fs.writeFileSync(
        path.join(iter3, 'eval_output.json'),
        JSON.stringify({ schema_version: 1, iter: 3, eval_output: { metric: 103, gates: [] } }),
      );
      fs.writeFileSync(path.join(iter3, 'coder_summary.txt'), 'gap planted\n');
      fs.writeFileSync(path.join(iter3, 'diff.patch'), '');
      const verdict3 = {
        schema_version: 1,
        iter: 3,
        decision: 'advance',
        metric: 103,
        audit_notes: `gap fixture contains ${MARKER}`,
      };
      fs.writeFileSync(path.join(iter3, 'verdict.json'), JSON.stringify(verdict3, null, 2));
      const markerLedgerSha = sha256Hex(fs.readFileSync(path.join(iter3, 'verdict.json')));
      s1Fact({
        test,
        path: `tasks/${runId}/iter/3/verdict.json`,
        phase: 'planted',
        sha256: markerLedgerSha,
        has_marker: true,
      });

      const acceptedHistoryBefore = snapshotLedgerIter(workspace, runId, 2);
      const sessionsBeforeReset = createdConfigs.length;
      const specPath = path.join(TEST_WF_DIR, runId, 'spec.json');

      await terminateAndReconstruct(runId);
      createdConfigs = [];
      mockSessions = [];
      const sessionsAfterReset = createdConfigs.length;
      // Snapshot immediately before refusal attempt (after stop/reconstruct).
      const ledgerAllBefore = snapshotLedgerAll(workspace, runId);
      const progressBefore = readCheckpointProgress(runId);
      const checkpointEnvelopeBefore = fs.existsSync(runJsonPath(runId))
        ? fs.readFileSync(runJsonPath(runId))
        : Buffer.alloc(0);
      const specBefore = fs.existsSync(specPath) ? fs.readFileSync(specPath) : Buffer.alloc(0);
      const gitBefore = worktreeGitSnapshot(workspace);
      wireClosedLedgerSessions(mgr, workspace, 2);
      const { result: resumeOutcome, logText } = await withCapturedConsoleLogs(async () => {
        let resumeErr: unknown = null;
        let after: { iter: number; metric_history: number[] } | null = null;
        try {
          after = await mgr.autoloopResume(runId);
        } catch (err) {
          resumeErr = err;
        }
        return { resumeErr, after };
      });
      const { resumeErr, after } = resumeOutcome;
      const sessionsAfterResumeAttempt = createdConfigs.length;

      const errMessage = resumeErr instanceof Error ? resumeErr.message : '';
      const errText =
        resumeErr instanceof Error ? `${resumeErr.message}\n${resumeErr.stack ?? ''}` : String(resumeErr ?? '');
      const statusText = JSON.stringify(mgr.autoloopStatus(runId) ?? null);
      const checkpointEnvelopeAfter = fs.existsSync(runJsonPath(runId))
        ? fs.readFileSync(runJsonPath(runId))
        : Buffer.alloc(0);
      const progressImmediate = readCheckpointProgress(runId);
      const specAfter = fs.existsSync(specPath) ? fs.readFileSync(specPath) : Buffer.alloc(0);
      const gitImmediate = worktreeGitSnapshot(workspace);
      const markerStillInLedger = fs.readFileSync(path.join(iter3, 'verdict.json'), 'utf8').includes(MARKER);
      const markerShaUnchanged = sha256Hex(fs.readFileSync(path.join(iter3, 'verdict.json'))) === markerLedgerSha;

      const markerInError = errText.includes(MARKER);
      const markerInLogs = logText.includes(MARKER);
      const markerInStatus = statusText.includes(MARKER);
      const markerInCheckpoint = checkpointEnvelopeAfter.toString('utf8').includes(MARKER);
      s1Fact({
        test,
        path: 'marker-checks',
        phase: 'after-resume',
        resumeThrew: Boolean(resumeErr),
        markerInError,
        markerInLogs,
        markerInStatus,
        markerInCheckpoint,
        markerStillInLedger,
        markerShaUnchanged,
        captured_console_log: true,
        returned_iter: after?.iter ?? null,
        sessions_before_reset: sessionsBeforeReset,
        sessions_after_reset: sessionsAfterReset,
        sessions_after_resume_attempt: sessionsAfterResumeAttempt,
      });
      expect(markerInError).toBe(false);
      expect(markerInLogs).toBe(false);
      expect(markerInStatus).toBe(false);
      expect(markerInCheckpoint).toBe(false);
      expect(markerStillInLedger).toBe(true);
      expect(markerShaUnchanged).toBe(true);

      expect(resumeErr).toBeInstanceOf(Error);
      expect(errMessage).toBe(CLOSED_LEDGER_REFUSAL_MSG);
      expect(sessionsAfterReset).toBe(0);
      expect(sessionsAfterResumeAttempt).toBe(0);
      expect(createdConfigs.length).toBe(0);
      expect(specAfter.equals(specBefore)).toBe(true);
      expect(gitImmediate).toEqual(gitBefore);
      assertLedgerInventoryEqual(ledgerAllBefore, workspace, runId);
      // Checkpoint PROGRESS preserved (envelope lifecycle may rewrite run.json).
      expect(progressImmediate).toEqual(progressBefore);
      s1Fact({
        test,
        path: 'preservation',
        phase: 'immediate-after-refusal',
        progress_before: progressBefore,
        progress_immediate: progressImmediate,
        progress_equal: JSON.stringify(progressImmediate) === JSON.stringify(progressBefore),
        envelope_bytes_equal: checkpointEnvelopeAfter.equals(checkpointEnvelopeBefore),
        envelope_lifecycle_rewrite_without_progress_loss:
          !checkpointEnvelopeAfter.equals(checkpointEnvelopeBefore) &&
          JSON.stringify(progressImmediate) === JSON.stringify(progressBefore),
        spec_bytes_equal: specAfter.equals(specBefore),
        worktree_git_equal: gitImmediate.head === gitBefore.head && gitImmediate.porcelain === gitBefore.porcelain,
        sessions_after_resume_attempt: sessionsAfterResumeAttempt,
      });

      await vi.waitFor(
        () => {
          expect(['failed', 'cancelled', 'succeeded']).toContain(mgr.workflowStatus(runId).state);
        },
        { timeout: 15_000, interval: 50 },
      );
      const settled = mgr.workflowStatus(runId);
      const progressSettled = readCheckpointProgress(runId);
      const checkpointEnvelopeSettled = fs.existsSync(runJsonPath(runId))
        ? fs.readFileSync(runJsonPath(runId))
        : Buffer.alloc(0);
      const specSettled = fs.existsSync(specPath) ? fs.readFileSync(specPath) : Buffer.alloc(0);
      const gitSettled = worktreeGitSnapshot(workspace);
      s1Fact({
        test,
        path: 'record',
        phase: 'settled-after-refusal',
        record_state: settled.state,
        main_node_state: settled.nodes?.main?.state,
        progress_before: progressBefore,
        progress_settled: progressSettled,
        progress_equal: JSON.stringify(progressSettled) === JSON.stringify(progressBefore),
        envelope_bytes_equal: checkpointEnvelopeSettled.equals(checkpointEnvelopeBefore),
        envelope_lifecycle_rewrite_without_progress_loss:
          !checkpointEnvelopeSettled.equals(checkpointEnvelopeBefore) &&
          JSON.stringify(progressSettled) === JSON.stringify(progressBefore),
        spec_unchanged: specBefore.equals(specSettled),
      });
      expect(settled.state).toBe('failed');
      expect(settled.nodes?.main?.state).toBe('failed');
      expect(progressSettled).toEqual(progressBefore);
      expect(specSettled.equals(specBefore)).toBe(true);
      expect(gitSettled).toEqual(gitBefore);
      assertLedgerInventoryEqual(ledgerAllBefore, workspace, runId);

      // Temp-fixture repair only: remove gapped iter/3, then fresh-manager retry restores tip.
      fs.rmSync(path.join(workspace, 'tasks', runId, 'iter', '3'), { recursive: true, force: true });
      const acceptedAfterRepairPlant = snapshotLedgerIter(workspace, runId, 2);
      expect(Object.keys(acceptedAfterRepairPlant).sort()).toEqual(Object.keys(acceptedHistoryBefore).sort());
      for (const [k, v] of Object.entries(acceptedHistoryBefore)) {
        expect(acceptedAfterRepairPlant[k]?.equals(v)).toBe(true);
      }
      await mgr.shutdown();
      mgr = createManager();
      createdConfigs = [];
      mockSessions = [];
      const tracks = wireClosedLedgerSessions(mgr, workspace, 2);
      const repaired = await mgr.autoloopResume(runId);
      await new Promise((r) => setTimeout(r, 300));
      s1Fact({
        test,
        path: 'record',
        phase: 'after-repaired-retry',
        resumed_iter: repaired.iter,
        resumed_metrics: repaired.metric_history,
        coder_sends: tracks.coderSends.length,
        reviewer_sends: tracks.reviewerSends.length,
        planner_directives: tracks.plannerDirectives,
      });
      expect(repaired.iter).toBe(2);
      expect(repaired.metric_history).toEqual([100, 101]);
      expect(tracks.coderSends).toEqual([]);
      expect(tracks.reviewerSends).toEqual([]);
      expect(tracks.plannerDirectives).toBe(0);
      const acceptedAfterRetry = snapshotLedgerIter(workspace, runId, 2);
      for (const [k, v] of Object.entries(acceptedHistoryBefore)) {
        expect(acceptedAfterRetry[k]?.equals(v)).toBe(true);
      }
      expect(fs.existsSync(path.join(workspace, 'tasks', runId, 'iter', '2'))).toBe(false);
      expect(fs.existsSync(path.join(workspace, 'tasks', runId, 'iter', '3'))).toBe(false);
    }, 90_000);

    it('malformed fixture: closed 0..1 with invalid JSON verdict marker at iter/2', async () => {
      const test = 'malformed-marker';
      const runId = 'closed-malformed-marker';
      const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
      initGitWorkspace(workspace);
      await closeLedger(mgr, runId, workspace, 2);
      const badDir = path.join(workspace, 'tasks', runId, 'iter', '2');
      fs.mkdirSync(badDir, { recursive: true });
      fs.writeFileSync(
        path.join(badDir, 'directive.json'),
        JSON.stringify({
          schema_version: 1,
          iter: 2,
          goal: 'malformed',
          constraints: [],
          success_criteria: [],
          max_attempts: 1,
        }),
      );
      const badVerdict = `{not-json ${MARKER}`;
      fs.writeFileSync(path.join(badDir, 'verdict.json'), badVerdict);
      const markerLedgerSha = sha256Hex(Buffer.from(badVerdict));
      s1Fact({ test, path: `tasks/${runId}/iter/2/verdict.json`, phase: 'planted', sha256: markerLedgerSha });

      const acceptedHistoryBefore = snapshotLedgerIter(workspace, runId, 2);
      const sessionsBeforeReset = createdConfigs.length;
      const specPath = path.join(TEST_WF_DIR, runId, 'spec.json');

      await terminateAndReconstruct(runId);
      createdConfigs = [];
      mockSessions = [];
      const sessionsAfterReset = createdConfigs.length;
      const ledgerAllBefore = snapshotLedgerAll(workspace, runId);
      const progressBefore = readCheckpointProgress(runId);
      const checkpointEnvelopeBefore = fs.existsSync(runJsonPath(runId))
        ? fs.readFileSync(runJsonPath(runId))
        : Buffer.alloc(0);
      const specBefore = fs.existsSync(specPath) ? fs.readFileSync(specPath) : Buffer.alloc(0);
      const gitBefore = worktreeGitSnapshot(workspace);
      wireClosedLedgerSessions(mgr, workspace, 2);
      const { result: resumeOutcome, logText } = await withCapturedConsoleLogs(async () => {
        let resumeErr: unknown = null;
        let after: { iter: number; metric_history: number[] } | null = null;
        try {
          after = await mgr.autoloopResume(runId);
        } catch (err) {
          resumeErr = err;
        }
        return { resumeErr, after };
      });
      const { resumeErr, after } = resumeOutcome;
      const sessionsAfterResumeAttempt = createdConfigs.length;

      const errMessage = resumeErr instanceof Error ? resumeErr.message : '';
      const errText =
        resumeErr instanceof Error ? `${resumeErr.message}\n${resumeErr.stack ?? ''}` : String(resumeErr ?? '');
      const statusText = JSON.stringify(mgr.autoloopStatus(runId) ?? null);
      const checkpointEnvelopeAfter = fs.existsSync(runJsonPath(runId))
        ? fs.readFileSync(runJsonPath(runId))
        : Buffer.alloc(0);
      const progressImmediate = readCheckpointProgress(runId);
      const specAfter = fs.existsSync(specPath) ? fs.readFileSync(specPath) : Buffer.alloc(0);
      const gitImmediate = worktreeGitSnapshot(workspace);
      const markerStillInLedger = fs.readFileSync(path.join(badDir, 'verdict.json'), 'utf8').includes(MARKER);
      const markerShaUnchanged = sha256Hex(fs.readFileSync(path.join(badDir, 'verdict.json'))) === markerLedgerSha;

      const markerInError = errText.includes(MARKER);
      const markerInLogs = logText.includes(MARKER);
      const markerInStatus = statusText.includes(MARKER);
      const markerInCheckpoint = checkpointEnvelopeAfter.toString('utf8').includes(MARKER);
      s1Fact({
        test,
        path: 'marker-checks',
        phase: 'after-resume',
        resumeThrew: Boolean(resumeErr),
        markerInError,
        markerInLogs,
        markerInStatus,
        markerInCheckpoint,
        markerStillInLedger,
        markerShaUnchanged,
        captured_console_log: true,
        returned_iter: after?.iter ?? null,
        sessions_before_reset: sessionsBeforeReset,
        sessions_after_reset: sessionsAfterReset,
        sessions_after_resume_attempt: sessionsAfterResumeAttempt,
      });
      expect(markerInError).toBe(false);
      expect(markerInLogs).toBe(false);
      expect(markerInStatus).toBe(false);
      expect(markerInCheckpoint).toBe(false);
      expect(markerStillInLedger).toBe(true);
      expect(markerShaUnchanged).toBe(true);

      // Independent early-refusal evidence for the malformed fixture (not inferred from gap).
      expect(resumeErr).toBeInstanceOf(Error);
      expect(errMessage).toBe(CLOSED_LEDGER_REFUSAL_MSG);
      expect(sessionsAfterReset).toBe(0);
      expect(sessionsAfterResumeAttempt).toBe(0);
      expect(createdConfigs.length).toBe(0);
      expect(specAfter.equals(specBefore)).toBe(true);
      expect(gitImmediate).toEqual(gitBefore);
      assertLedgerInventoryEqual(ledgerAllBefore, workspace, runId);
      expect(fs.readFileSync(path.join(badDir, 'verdict.json'), 'utf8')).toBe(badVerdict);
      expect(progressImmediate).toEqual(progressBefore);
      s1Fact({
        test,
        path: 'preservation',
        phase: 'immediate-after-refusal',
        progress_before: progressBefore,
        progress_immediate: progressImmediate,
        progress_equal: JSON.stringify(progressImmediate) === JSON.stringify(progressBefore),
        envelope_bytes_equal: checkpointEnvelopeAfter.equals(checkpointEnvelopeBefore),
        envelope_lifecycle_rewrite_without_progress_loss:
          !checkpointEnvelopeAfter.equals(checkpointEnvelopeBefore) &&
          JSON.stringify(progressImmediate) === JSON.stringify(progressBefore),
        spec_bytes_equal: specAfter.equals(specBefore),
        worktree_git_equal: gitImmediate.head === gitBefore.head && gitImmediate.porcelain === gitBefore.porcelain,
        sessions_after_resume_attempt: sessionsAfterResumeAttempt,
      });

      await vi.waitFor(
        () => {
          expect(['failed', 'cancelled', 'succeeded']).toContain(mgr.workflowStatus(runId).state);
        },
        { timeout: 15_000, interval: 50 },
      );
      const settled = mgr.workflowStatus(runId);
      const progressSettled = readCheckpointProgress(runId);
      const checkpointEnvelopeSettled = fs.readFileSync(runJsonPath(runId));
      const specSettled = fs.existsSync(specPath) ? fs.readFileSync(specPath) : Buffer.alloc(0);
      const gitSettled = worktreeGitSnapshot(workspace);
      s1Fact({
        test,
        path: 'record',
        phase: 'settled-after-refusal',
        record_state: settled.state,
        main_node_state: settled.nodes?.main?.state,
        progress_before: progressBefore,
        progress_settled: progressSettled,
        progress_equal: JSON.stringify(progressSettled) === JSON.stringify(progressBefore),
        envelope_bytes_equal: checkpointEnvelopeSettled.equals(checkpointEnvelopeBefore),
        envelope_lifecycle_rewrite_without_progress_loss:
          !checkpointEnvelopeSettled.equals(checkpointEnvelopeBefore) &&
          JSON.stringify(progressSettled) === JSON.stringify(progressBefore),
        spec_unchanged: specBefore.equals(specSettled),
      });
      expect(settled.state).toBe('failed');
      expect(settled.nodes?.main?.state).toBe('failed');
      expect(progressSettled).toEqual(progressBefore);
      expect(specSettled.equals(specBefore)).toBe(true);
      expect(gitSettled).toEqual(gitBefore);
      assertLedgerInventoryEqual(ledgerAllBefore, workspace, runId);

      // Temp-fixture repair: remove malformed iter/2, fresh-manager retry restores tip.
      fs.rmSync(badDir, { recursive: true, force: true });
      const acceptedAfterRepairPlant = snapshotLedgerIter(workspace, runId, 2);
      for (const [k, v] of Object.entries(acceptedHistoryBefore)) {
        expect(acceptedAfterRepairPlant[k]?.equals(v)).toBe(true);
      }
      await mgr.shutdown();
      mgr = createManager();
      createdConfigs = [];
      mockSessions = [];
      const tracks = wireClosedLedgerSessions(mgr, workspace, 2);
      const repaired = await mgr.autoloopResume(runId);
      await new Promise((r) => setTimeout(r, 300));
      s1Fact({
        test,
        path: 'record',
        phase: 'after-repaired-retry',
        resumed_iter: repaired.iter,
        resumed_metrics: repaired.metric_history,
        coder_sends: tracks.coderSends.length,
        reviewer_sends: tracks.reviewerSends.length,
        planner_directives: tracks.plannerDirectives,
      });
      expect(repaired.iter).toBe(2);
      expect(repaired.metric_history).toEqual([100, 101]);
      expect(tracks.coderSends).toEqual([]);
      expect(tracks.reviewerSends).toEqual([]);
      expect(tracks.plannerDirectives).toBe(0);
      const acceptedAfterRetry = snapshotLedgerIter(workspace, runId, 2);
      for (const [k, v] of Object.entries(acceptedHistoryBefore)) {
        expect(acceptedAfterRetry[k]?.equals(v)).toBe(true);
      }
      expect(fs.existsSync(badDir)).toBe(false);
    }, 90_000);

    // K=-1 / no-valid-closed-prefix: missing or open (or malformed) iter/0 plus a
    // later canonical dir must Planner-only resume — same as exact base — before
    // any gap refusal. Valid-prefix gap/malformed fixtures above stay refuse.
    for (const mode of ['missing-zero', 'open-zero', 'malformed-zero'] as const) {
      it(`prefixless ${mode} with later iter/1: no restore no refusal (Planner-only)`, async () => {
        const runId = `closed-prefixless-${mode}-later1`;
        const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
        initGitWorkspace(workspace);
        await mgr.autoloopStart({ runId, workspace });
        const iterRoot = path.join(workspace, 'tasks', runId, 'iter');
        fs.mkdirSync(path.join(iterRoot, '1'), { recursive: true });
        if (mode !== 'missing-zero') {
          fs.mkdirSync(path.join(iterRoot, '0'), { recursive: true });
          fs.writeFileSync(
            path.join(iterRoot, '0', 'directive.json'),
            JSON.stringify({
              schema_version: 1,
              iter: 0,
              goal: mode,
              constraints: [],
              success_criteria: [],
              max_attempts: 1,
            }),
          );
          if (mode === 'malformed-zero') {
            fs.writeFileSync(path.join(iterRoot, '0', 'verdict.json'), `{not-json ${MARKER}`);
          }
        }
        await terminateAndReconstruct(runId);
        createdConfigs = [];
        mockSessions = [];
        wireClosedLedgerSessions(mgr, workspace, 0);
        let resumeErr: unknown = null;
        let after: { iter: number; metric_history: number[] } | null = null;
        try {
          after = await mgr.autoloopResume(runId);
        } catch (err) {
          resumeErr = err;
        }
        expect(resumeErr).toBeNull();
        expect(after?.iter).toBe(0);
        expect(after?.metric_history).toEqual([]);
        expect(createdConfigs.map((c) => c.name)).toEqual([`autoloop-${runId}-planner`]);
      }, 60_000);
    }

    it('boot throw on resume: records base RunRecord state via existing planner-start failure', async () => {
      const test = 'boot-throw';
      const runId = 'closed-boot-throw';
      const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
      initGitWorkspace(workspace);
      await closeLedger(mgr, runId, workspace, 2);
      await terminateAndReconstruct(runId);
      const before = mgr.workflowStatus(runId);
      const beforeFact = recordCheckpointFact(test, 'before-failed-resume', null, runId);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (mgr as any)._createSession = (): ISession => {
        const mock = new MockSession();
        mock.start = async () => {
          throw new Error('closed-ledger boot throw');
        };
        return mock;
      };
      let rejectText = '';
      try {
        await mgr.autoloopResume(runId);
      } catch (err) {
        rejectText = err instanceof Error ? err.message : String(err);
      }

      // Immediate observation: base may still show running/running while failure settles async.
      const immediate = mgr.workflowStatus(runId);
      const immediateFact = recordCheckpointFact(test, 'immediate-after-boot-throw', null, runId);
      s1Fact({
        test,
        path: 'record',
        phase: 'immediate-after-boot-throw',
        rejectText,
        record_state: immediate?.state,
        main_node_state: immediate?.nodes?.main?.state,
        tip_iter: immediateFact.iter,
        tip_metrics: immediateFact.metric_history,
      });

      // Deterministic settled-state observation (do not race a retry against running).
      await vi.waitFor(
        () => {
          const st = mgr.workflowStatus(runId);
          expect(['failed', 'cancelled', 'succeeded']).toContain(st.state);
        },
        { timeout: 15_000, interval: 50 },
      );
      const settled = mgr.workflowStatus(runId);
      const settledFact = recordCheckpointFact(test, 'settled-after-boot-throw', null, runId);
      s1Fact({
        test,
        path: 'record',
        phase: 'settled-after-boot-throw',
        record_state: settled?.state,
        main_node_state: settled?.nodes?.main?.state,
        tip_iter: settledFact.iter,
        tip_metrics: settledFact.metric_history,
      });

      // Later resume after settlement, on a fresh manager (optional but clearer isolation).
      await mgr.shutdown();
      mgr = createManager();
      wireClosedLedgerSessions(mgr, workspace, 2);
      let laterErr: unknown = null;
      let later: { iter: number; metric_history: number[] } | null = null;
      try {
        later = await mgr.autoloopResume(runId);
      } catch (err) {
        laterErr = err;
      }
      const laterFact = recordCheckpointFact(test, 'after-settled-resume-attempt', mgr, runId);
      const laterStatus = mgr.workflowStatus(runId);
      s1Fact({
        test,
        path: 'record',
        phase: 'after-settled-resume-attempt',
        resumed: !laterErr,
        resumed_iter: later?.iter ?? null,
        resumed_metrics: later?.metric_history ?? null,
        later_error: laterErr instanceof Error ? laterErr.message : laterErr ? String(laterErr) : null,
        record_state: laterStatus?.state,
        main_node_state: laterStatus?.nodes?.main?.state,
        checkpoint_iter: laterFact.iter,
        checkpoint_metrics: laterFact.metric_history,
        tip_reset_on_later_resume: !laterErr && typeof later?.iter === 'number' ? later.iter === 0 : null,
      });

      // Tip at throw / settlement is not lost; later resume after settlement restores tip.
      expect(rejectText).toContain('closed-ledger boot throw');
      expect(immediate).toBeDefined();
      expect(settled).toBeDefined();
      expect(settled.spec).toEqual(before.spec);
      expect(beforeFact.iter).toBe(2);
      expect(beforeFact.metric_history).toEqual([100, 101]);
      expect(immediateFact.iter).toBe(2);
      expect(immediateFact.metric_history).toEqual([100, 101]);
      expect(settledFact.iter).toBe(2);
      expect(settledFact.metric_history).toEqual([100, 101]);
      expect(laterErr).toBeNull();
      expect(later?.iter).toBe(2);
      expect(later?.metric_history).toEqual([100, 101]);
      expect(laterFact.iter).toBe(2);
    }, 90_000);

    it('ordered finite metrics restore caps at MAX_METRIC_HISTORY (20) via public resume', async () => {
      const test = 'cap20-metrics';
      const runId = 'closed-cap20';
      const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
      initGitWorkspace(workspace);
      // Provenance: public autoloopStart creates the durable run; contiguous closed
      // prefix 0..21 is written as real ledger bytes (directive+verdict, metric=100+i)
      // after stop — not invented runner state. Live auto-continue close of 22 hits
      // default maxDispatchDepth before the tip; public autoloopResume is still the
      // sole restore path under test (reader → runner.state before runner.start).
      await mgr.autoloopStart({ runId, workspace });
      await terminateAndReconstruct(runId);
      for (let i = 0; i < 22; i++) {
        const iterDir = path.join(workspace, 'tasks', runId, 'iter', String(i));
        fs.mkdirSync(iterDir, { recursive: true });
        fs.writeFileSync(
          path.join(iterDir, 'directive.json'),
          JSON.stringify({
            schema_version: 1,
            iter: i,
            goal: `cap20 ${i}`,
            constraints: [],
            success_criteria: [],
            max_attempts: 1,
          }),
        );
        fs.writeFileSync(
          path.join(iterDir, 'verdict.json'),
          JSON.stringify(
            {
              schema_version: 1,
              iter: i,
              decision: 'advance',
              metric: 100 + i,
              audit_notes: `cap20 ${i}`,
            },
            null,
            2,
          ),
        );
      }
      s1Fact({
        test,
        path: `tasks/${runId}/iter`,
        phase: 'planted-closed-prefix',
        closed_count: 22,
        metric_first: 100,
        metric_last: 121,
        provenance: 'ledger-bytes-after-public-start-stop',
      });
      wireClosedLedgerSessions(mgr, workspace, 22);
      const after = await mgr.autoloopResume(runId);
      recordCheckpointFact(test, 'after-resume', mgr, runId);
      expect(after.iter).toBe(22);
      expect(after.metric_history).toEqual(Array.from({ length: 20 }, (_, i) => 100 + (22 - 20 + i)));
    }, 90_000);
  });

  describe('closed-ledger-preserve', () => {
    const fence = (tool: string, args: Record<string, unknown>): string =>
      `\`\`\`autoloop\n${JSON.stringify({ tool, args })}\n\`\`\``;

    const initGitWorkspace = (workspace: string): void => {
      fs.mkdirSync(workspace, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: workspace });
      execFileSync('git', ['config', 'user.email', 'autoloop-test@example.com'], { cwd: workspace });
      execFileSync('git', ['config', 'user.name', 'autoloop-test'], { cwd: workspace });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: workspace });
      fs.writeFileSync(path.join(workspace, 'README.md'), 'workspace\n');
      execFileSync('git', ['add', 'README.md'], { cwd: workspace });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: workspace });
    };

    beforeEach(() => {
      vi.useRealTimers();
    });

    it('legacy lone iter/0/verdict.json does not crash resume and stays Planner-only', async () => {
      const runId = 'preserve-lone-verdict';
      const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
      initGitWorkspace(workspace);
      await mgr.autoloopStart({ runId, workspace });
      const iter0 = path.join(workspace, 'tasks', runId, 'iter', '0');
      fs.mkdirSync(iter0, { recursive: true });
      fs.writeFileSync(
        path.join(iter0, 'verdict.json'),
        JSON.stringify({ schema_version: 1, iter: 0, decision: 'hold', metric: null, audit_notes: 'legacy' }, null, 2),
      );
      await mgr.autoloopStop(runId, 'plant-lone-verdict');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (mgr as any).kernel.wait(runId);
      await mgr.shutdown();
      mgr = createManager();
      createdConfigs = [];
      mockSessions = [];
      await mgr.autoloopResume(runId);
      await new Promise((r) => setTimeout(r, 300));
      expect(createdConfigs.map((c) => c.name)).toEqual([`autoloop-${runId}-planner`]);
      expect(fs.existsSync(path.join(iter0, 'verdict.json'))).toBe(true);
    }, 60_000);

    it('empty or missing ledger fresh start still boots at iter 0', async () => {
      const runId = 'preserve-empty-ledger';
      const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
      initGitWorkspace(workspace);
      await mgr.autoloopStart({ runId, workspace });
      const handle = mgr.getAutoloop(runId)!;
      expect(handle.runner.state.iter).toBe(0);
      expect(handle.runner.state.metric_history).toEqual([]);
      expect(fs.existsSync(path.join(workspace, 'tasks', runId, 'iter'))).toBe(false);
    }, 30_000);

    it('#132 pending_dispatch resume retains pause without replaying Planner', async () => {
      const runId = 'preserve-pending-dispatch';
      const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
      fs.mkdirSync(workspace, { recursive: true });
      await mgr.autoloopStart({ runId, workspace, sendTimeoutMs: 600_000 });
      const handle = mgr.getAutoloop(runId)!;
      const pending = {
        status: 'awaiting_resume' as const,
        dispatch_id: 'dispatch-preserve-planner-0',
        agent: 'planner' as const,
        message_id: 'message-preserve',
        message_type: 'chat' as const,
        iter: 0,
        timeout_ms: 600_000,
        error: 'Timed out after 600000ms',
      };
      await handle.runner.send(AutoloopMsg.sendTimeout(0, pending));
      expect(handle.runner.state).toMatchObject({ status: 'paused', pending_dispatch: pending });
      const sendsBefore = mockSessions[0].sendCalls.length;
      await expect(mgr.autoloopResume(runId)).resolves.toEqual(handle.runner.state);
      expect(mgr.getAutoloop(runId)!.runner).toBe(handle.runner);
      expect(handle.runner.state).toMatchObject({ status: 'paused', pending_dispatch: pending });
      expect(mockSessions[0].sendCalls).toHaveLength(sendsBefore);
    }, 30_000);

    it('#134/#138 closed prefix plus open committed K+1 is Reviewer-only once', async () => {
      const runId = 'preserve-open-committed';
      const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
      initGitWorkspace(workspace);

      // Reuse the closed-ledger harness helpers from the sibling describe via local mirrors.
      const wire = (manager: InstanceType<typeof SessionManager>, closeCount: number): void => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const origCreate = (manager as any)._createSession.bind(manager);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (manager as any)._createSession = (engine: string, config: SessionConfig): ISession => {
          const mock = origCreate(engine, config) as MockSession;
          if (config.name.endsWith('-planner')) {
            mock.sendImplementation = async (message) => {
              const text = typeof message === 'string' ? message : JSON.stringify(message);
              const done = text.match(/\[system\] iter (\d+) done\./);
              if (done) {
                const next = Number(done[1]) + 1;
                if (next < closeCount) {
                  return {
                    text: fence('send_directive', {
                      goal: `close ${next}`,
                      constraints: [],
                      success_criteria: [],
                      max_attempts: 1,
                    }),
                    event: { type: 'result', result: 'ok' },
                  };
                }
                return { text: 'done', event: { type: 'result', result: 'ok' } };
              }
              return {
                text: fence('spawn_subagents', {
                  initial_directive: {
                    goal: 'close 0',
                    constraints: [],
                    success_criteria: [],
                    max_attempts: 1,
                  },
                }),
                event: { type: 'result', result: 'ok' },
              };
            };
          } else if (config.name.endsWith('-coder')) {
            mock.sendImplementation = async (message) => {
              const text = typeof message === 'string' ? message : JSON.stringify(message);
              const m = text.match(/\[directive iter=(\d+)\]/);
              const iter = m ? Number(m[1]) : 0;
              fs.writeFileSync(path.join(workspace, `preserve-${iter}.txt`), `p-${iter}\n`);
              return {
                text: fence('iter_complete', {
                  summary: `preserve ${iter}`,
                  eval_output: { metric: 10 + iter, gates: [] },
                }),
                event: { type: 'result', result: 'ok' },
              };
            };
          } else if (config.name.endsWith('-reviewer')) {
            mock.sendImplementation = async (message) => {
              const text = typeof message === 'string' ? message : JSON.stringify(message);
              const m = text.match(/\[review_request iter=(\d+)\]/);
              const iter = m ? Number(m[1]) : 0;
              return {
                text: fence('review_complete', {
                  decision: 'advance',
                  metric: 10 + iter,
                  audit_notes: `advance ${iter}`,
                }),
                event: { type: 'result', result: 'ok' },
              };
            };
          }
          return mock;
        };
      };

      wire(mgr, 1);
      await mgr.autoloopStart({ runId, workspace });
      await mgr.autoloopChat(runId, 'close only iter 0');
      await vi.waitFor(
        () => {
          expect(fs.existsSync(path.join(workspace, 'tasks', runId, 'iter', '0', 'verdict.json'))).toBe(true);
        },
        { timeout: 15_000, interval: 50 },
      );

      // Plant open committed iter 1 (artifacts + git subject) without verdict.
      const iter1 = path.join(workspace, 'tasks', runId, 'iter', '1');
      fs.mkdirSync(iter1, { recursive: true });
      fs.writeFileSync(
        path.join(iter1, 'directive.json'),
        JSON.stringify({
          schema_version: 1,
          iter: 1,
          goal: 'open',
          constraints: [],
          success_criteria: [],
          max_attempts: 1,
        }),
      );
      fs.writeFileSync(
        path.join(iter1, 'eval_output.json'),
        JSON.stringify({ schema_version: 1, iter: 1, eval_output: { metric: 11, gates: [] } }),
      );
      fs.writeFileSync(path.join(iter1, 'coder_summary.txt'), 'planted open committed\n');
      fs.writeFileSync(path.join(iter1, 'diff.patch'), '');
      fs.writeFileSync(path.join(workspace, 'preserve-1.txt'), 'p-1\n');
      execFileSync('git', ['add', '-A'], { cwd: workspace });
      execFileSync('git', ['commit', '-m', 'autoloop/iter-1: planted open committed'], { cwd: workspace });

      await mgr.autoloopStop(runId, 'preserve-open-stop');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (mgr as any).kernel.wait(runId);
      await mgr.shutdown();

      createdConfigs = [];
      mockSessions = [];
      mgr = createManager();
      let resumeReviewerSends = 0;
      let resumeCoderSends = 0;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const orig2 = (mgr as any)._createSession.bind(mgr);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (mgr as any)._createSession = (engine: string, config: SessionConfig): ISession => {
        const mock = orig2(engine, config) as MockSession;
        if (config.name.endsWith('-reviewer')) {
          mock.sendImplementation = async (message) => {
            const text = typeof message === 'string' ? message : JSON.stringify(message);
            resumeReviewerSends += 1;
            expect(text).toContain('[review_request iter=1]');
            return {
              text: fence('review_complete', {
                decision: 'hold',
                metric: null,
                audit_notes: 'recovered open committed',
              }),
              event: { type: 'result', result: 'ok' },
            };
          };
        } else if (config.name.endsWith('-coder')) {
          mock.sendImplementation = async () => {
            resumeCoderSends += 1;
            return { text: 'should not run', event: { type: 'result', result: 'ok' } };
          };
        }
        return mock;
      };

      await mgr.autoloopResume(runId);
      await vi.waitFor(
        () => {
          expect(fs.existsSync(path.join(workspace, 'tasks', runId, 'iter', '1', 'verdict.json'))).toBe(true);
        },
        { timeout: 10_000, interval: 50 },
      );
      expect(resumeReviewerSends).toBe(1);
      expect(resumeCoderSends).toBe(0);
      // After a hold on recovered iter 1 the runner advances the tip to 2 —
      // the preserve contract is Reviewer-only once with no Coder replay.
      expect(mgr.getAutoloop(runId)!.runner.state.iter).toBe(2);
      expect(createdConfigs.some((c) => c.name.endsWith('-coder'))).toBe(false);
    }, 90_000);
  });

  describe('Autoloop live pause resume', () => {
    const fence = (tool: string, args: Record<string, unknown>): string =>
      `\`\`\`autoloop\n${JSON.stringify({ tool, args })}\n\`\`\``;

    const workspaceFor = (runId: string): string => {
      const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
      fs.mkdirSync(workspace, { recursive: true });
      return workspace;
    };

    /** What the Planner was sent, without what the run forum adds after it (FORUM_APPENDIX_SEPARATOR). */
    const messageText = (message: string | unknown[]): string =>
      (typeof message === 'string' ? message : JSON.stringify(message)).split('\n\n---\n\n')[0];

    const advanceTo = async (absoluteMs: number): Promise<void> => {
      const delta = absoluteMs - Date.now();
      if (delta > 0) await vi.advanceTimersByTimeAsync(delta);
    };

    it('R1 ordinary pause resumes parked planner input in order', async () => {
      const runId = 'live-ordinary-pause-resume';
      const workspace = workspaceFor(runId);
      await mgr.autoloopStart({ runId, workspace });
      const handle = mgr.getAutoloop(runId)!;
      const planner = mockSessions[0];
      let replies = 0;
      planner.sendImplementation = async () => {
        replies += 1;
        if (replies === 1) {
          return {
            text: fence('pause_loop', { reason: 'operator-hold' }),
            event: { type: 'result', result: 'ok' },
          };
        }
        return { text: 'ack', event: { type: 'result', result: 'ok' } };
      };

      await mgr.autoloopChat(runId, 'pause-trigger');
      expect(handle.runner.state).toMatchObject({
        status: 'paused',
        status_reason: 'operator-hold',
        pending_dispatch: null,
      });
      const parkedAt = planner.sendCalls.length;

      await mgr.autoloopChat(runId, 'U1');
      await mgr.autoloopChat(runId, 'U2');
      expect(planner.sendCalls).toHaveLength(parkedAt);
      expect(planner.sendCalls.map((call) => messageText(call.message)).some((text) => text.includes('U1'))).toBe(
        false,
      );
      expect(planner.sendCalls.map((call) => messageText(call.message)).some((text) => text.includes('U2'))).toBe(
        false,
      );

      const resumed = await mgr.autoloopResume(runId);
      expect(resumed).toEqual(handle.runner.state);
      expect(mgr.getAutoloop(runId)!.runner).toBe(handle.runner);
      expect(resumed).toMatchObject({
        status: 'planning',
        status_reason: null,
        pending_dispatch: null,
      });
      // Parked delivery continues after the sync resume return (same as C2).
      await vi.waitFor(() => {
        const delivered = planner.sendCalls.map((call) => messageText(call.message));
        const u1 = delivered.flatMap((text, index) => (text.includes('U1') ? [index] : []));
        const u2 = delivered.flatMap((text, index) => (text.includes('U2') ? [index] : []));
        expect(u1).toHaveLength(1);
        expect(u2).toHaveLength(1);
        expect(u1[0]).toBeLessThan(u2[0]);
      });
      expect(createdConfigs.map((config) => config.name)).toEqual([`autoloop-${runId}-planner`]);
      expect(mockSessions).toHaveLength(1);
    });

    it('R2 activity expiry resumes, re-arms, and keeps the original hard deadline', async () => {
      const runId = 'live-activity-lease-resume';
      const workspace = workspaceFor(runId);
      const activityLeaseMs = 60_000;
      const hardTimeoutMs = 600_000;
      await mgr.autoloopStart({
        runId,
        workspace,
        activityLeaseMs,
        autoloopHardTimeoutMs: hardTimeoutMs,
      });
      const handle = mgr.getAutoloop(runId)!;
      const planner = mockSessions[0];
      const startedAt = Date.parse(handle.runner.state.started_at);
      const timeouts: string[] = [];
      handle.runner.on('timeout', (event: { kind: string }) => {
        timeouts.push(event.kind);
      });

      await advanceTo(handle.runner.state.last_activity_at + activityLeaseMs);
      expect(handle.runner.state).toMatchObject({
        status: 'paused',
        status_reason: 'activity_lease_expired',
        pending_dispatch: null,
      });
      expect(timeouts).toEqual(['activity_lease_expired']);

      await mgr.autoloopChat(runId, 'U1');
      expect(planner.sendCalls.map((call) => messageText(call.message)).some((text) => text.includes('U1'))).toBe(
        false,
      );

      // deliverToPlanner emits planner_reply (~1071-1073) only after the reply is
      // parsed and its tool calls applied. A no-fenced-block reply returns no
      // messages (~1055-1077), so handleOne (~464-472) records no agent_progress
      // after the signal; last_activity_at is final once planner_reply fires.
      const plannerReplies: Array<{ reply: unknown; sendCallsAtEvent: string[] }> = [];
      const onPlannerReply = (...args: unknown[]) => {
        plannerReplies.push({
          reply: args[0],
          sendCallsAtEvent: planner.sendCalls.map((call) => messageText(call.message)),
        });
      };
      handle.dispatcher.on('planner_reply', onPlannerReply);
      try {
        const resumed = await mgr.autoloopResume(runId);
        expect(resumed).toMatchObject({
          status: 'planning',
          status_reason: null,
          pending_dispatch: null,
        });
        await vi.waitFor(() => {
          expect(plannerReplies).toHaveLength(1);
        });
        expect(plannerReplies[0]!.sendCallsAtEvent.some((text) => text.includes('U1'))).toBe(true);
        expect(
          planner.sendCalls.map((call) => messageText(call.message)).filter((text) => text.includes('U1')),
        ).toEqual(['U1']);
      } finally {
        handle.dispatcher.off('planner_reply', onPlannerReply);
      }

      const renewedDeadline = handle.runner.state.last_activity_at + activityLeaseMs;
      // Synchronous move. advanceTo() awaits advanceTimersByTimeAsync, and the
      // parent beforeEach keeps shouldAdvanceTime on, so its real 20ms interval
      // can tick the clock past this 1ms boundary before the assertion runs.
      vi.advanceTimersByTime(renewedDeadline - 1 - Date.now());
      expect(Date.now()).toBe(renewedDeadline - 1);
      expect(handle.runner.state.status).toBe('planning');
      expect(handle.runner.state.status_reason).toBeNull();
      expect(timeouts).toEqual(['activity_lease_expired']);
      vi.advanceTimersByTime(renewedDeadline - Date.now());
      expect(Date.now()).toBe(renewedDeadline);
      expect(handle.runner.state).toMatchObject({
        status: 'paused',
        status_reason: 'activity_lease_expired',
      });
      expect(timeouts).toEqual(['activity_lease_expired', 'activity_lease_expired']);

      const second = await mgr.autoloopResume(runId);
      expect(second).toMatchObject({ status: 'planning', status_reason: null, pending_dispatch: null });

      await advanceTo(startedAt + hardTimeoutMs);
      expect(handle.runner.state).toMatchObject({
        status: 'terminated',
        status_reason: 'hard_timeout_exceeded',
      });
      expect(createdConfigs.map((config) => config.name)).toEqual([`autoloop-${runId}-planner`]);
    });

    it('C1 an un-paused chat is delivered once and a chat after pause_loop is parked', async () => {
      const runId = 'live-pause-fixture-control';
      const workspace = workspaceFor(runId);
      await mgr.autoloopStart({ runId, workspace });
      const handle = mgr.getAutoloop(runId)!;
      const planner = mockSessions[0];
      planner.sendImplementation = async (message) => {
        const text = messageText(message);
        if (text.includes('pause-now')) {
          return {
            text: fence('pause_loop', { reason: 'operator-hold' }),
            event: { type: 'result', result: 'ok' },
          };
        }
        return { text: 'ack', event: { type: 'result', result: 'ok' } };
      };

      await mgr.autoloopChat(runId, 'live-once');
      const live = planner.sendCalls
        .map((call) => messageText(call.message))
        .filter((text) => text.includes('live-once'));
      expect(live).toEqual(['live-once']);

      await mgr.autoloopChat(runId, 'pause-now');
      expect(handle.runner.state).toMatchObject({
        status: 'paused',
        status_reason: 'operator-hold',
        pending_dispatch: null,
      });
      const parkedAt = planner.sendCalls.length;
      await mgr.autoloopChat(runId, 'parked-after');
      expect(planner.sendCalls).toHaveLength(parkedAt);
      expect(
        planner.sendCalls.map((call) => messageText(call.message)).some((text) => text.includes('parked-after')),
      ).toBe(false);
    });

    it('C2 pending-dispatch no-option resume keeps the pause and an exact-id increase delivers parked input once', async () => {
      const runId = 'live-pending-dispatch-control';
      const workspace = workspaceFor(runId);
      await mgr.autoloopStart({ runId, workspace, sendTimeoutMs: 600_000 });
      const handle = mgr.getAutoloop(runId)!;
      const planner = mockSessions[0];
      planner.sendImplementation = async () => {
        planner.sendImplementation = undefined;
        throw new Error('Timeout waiting for response');
      };

      await mgr.autoloopChat(runId, 'timed-out-turn');
      expect(handle.runner.state.status).toBe('paused');
      const pending = handle.runner.state.pending_dispatch;
      expect(pending?.status).toBe('awaiting_resume');
      expect(handle.runner.state.status_reason).toBe(`awaiting_resume:send_timeout:planner:${pending?.dispatch_id}`);
      const sendsAtPause = planner.sendCalls.length;
      expect(
        planner.sendCalls.map((call) => messageText(call.message)).filter((text) => text.includes('timed-out-turn')),
      ).toEqual(['timed-out-turn']);

      await mgr.autoloopChat(runId, 'U1');
      expect(planner.sendCalls).toHaveLength(sendsAtPause);

      const before = structuredClone(handle.runner.state);
      const observed = await mgr.autoloopResume(runId);
      expect(observed).toEqual(before);
      expect(observed).toEqual(handle.runner.state);
      expect(mgr.getAutoloop(runId)!.runner).toBe(handle.runner);
      expect(observed).toMatchObject({ status: 'paused', pending_dispatch: pending });
      expect(planner.sendCalls).toHaveLength(sendsAtPause);

      const increased = await mgr.autoloopResume(runId, {
        sendTimeoutMs: 700_000,
        pendingDispatchId: pending!.dispatch_id,
      });
      expect(increased).toMatchObject({
        status: 'running',
        status_reason: null,
        pending_dispatch: null,
      });
      await vi.waitFor(() => {
        const delivered = planner.sendCalls.map((call) => messageText(call.message));
        expect(delivered.filter((text) => text.includes('timed-out-turn'))).toEqual(['timed-out-turn']);
        expect(delivered.filter((text) => text.includes('U1'))).toEqual(['U1']);
      });
    });
  });

  describe('planner-control-feedback', () => {
    const fence = (tool: string, args: Record<string, unknown>): string =>
      `\`\`\`autoloop\n${JSON.stringify({ tool, args })}\n\`\`\``;

    it('autoloopChat returns combined notice/prose with zero Coder dispatch', async () => {
      const runId = 'planner-control-feedback-t17';
      const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
      fs.mkdirSync(workspace, { recursive: true });
      await mgr.autoloopStart({ runId, workspace });
      const handle = mgr.getAutoloop(runId)!;
      const planner = mockSessions[0]!;
      planner.sendImplementation = async () => ({
        text: [
          'Submitting the small fixture task.',
          fence('send_directive', {
            goal: 'Update a synthetic README fixture',
            constraints: 'Only README.md',
            success_criteria: ['The fixture heading is present'],
            max_attempts: 1,
          }),
        ].join('\n'),
        event: { type: 'result', result: 'ok' },
      });

      const result = await mgr.autoloopChat(runId, 'submit fixture via manager');

      expect(result).toEqual({ reply: expect.any(String), status: 'completed', msg_id: expect.any(String) });
      expect(result.reply).toContain('Planner control error');
      expect(result.reply).toContain('Submitting the small fixture task.');
      expect(result.reply).toContain('send_directive constraints must be an array of strings');
      expect(createdConfigs.some((config) => config.name.endsWith('-coder'))).toBe(false);
      expect(handle.runner.state.iter).toBe(0);
    });
  });
});
