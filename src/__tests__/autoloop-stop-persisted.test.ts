import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ISession,
  SessionConfig,
  SessionStats,
  SessionSendOptions,
  TurnResult,
  CostBreakdown,
  EffortLevel,
} from '../types.js';

const TEST_WF_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-al-stop-wf-'));
const TEST_SESSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-al-stop-sess-'));
const TEST_HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-al-stop-home-'));
const prevEnv = {
  CLAWO_WF_DIR: process.env.CLAWO_WF_DIR,
  CLAWO_SESSIONS_DIR: process.env.CLAWO_SESSIONS_DIR,
  HOME: process.env.HOME,
  CLAWO_NO_EMBEDDED_SERVER: process.env.CLAWO_NO_EMBEDDED_SERVER,
};
process.env.CLAWO_WF_DIR = TEST_WF_DIR;
process.env.CLAWO_SESSIONS_DIR = TEST_SESSIONS_DIR;
process.env.HOME = TEST_HOME_DIR;
process.env.CLAWO_NO_EMBEDDED_SERVER = '1';

const { default: plugin } = await import('../index.js');
const { SessionManager } = await import('../session-manager.js');
const { loadRun } = await import('../kernel/store.js');

interface RegisteredTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (toolCallId: string, params: Record<string, unknown>) => Promise<unknown>;
}

interface RegisteredService {
  stop: () => void | Promise<void>;
}

function collectRegistration(): { tools: RegisteredTool[]; services: RegisteredService[] } {
  const tools: RegisteredTool[] = [];
  const services: RegisteredService[] = [];
  const fakeApi = {
    pluginConfig: {},
    logger: { info: () => {}, error: () => {}, warn: () => {} },
    registerTool: (def: RegisteredTool) => {
      tools.push(def);
    },
    on: () => {},
    registerHttpRoute: () => {},
    registerService: (def: RegisteredService) => {
      services.push(def);
    },
  };
  (plugin as unknown as { register: (api: unknown) => void }).register(fakeApi);
  return { tools, services };
}

class MockSession extends EventEmitter implements ISession {
  sessionId?: string;
  startCalls = 0;
  sendCalls: Array<{ message: string | unknown[]; options?: SessionSendOptions }> = [];
  private _isReady = true;
  private _isPaused = false;
  private _isBusy = false;
  private _effort: EffortLevel = 'auto';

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
  async start(): Promise<this> {
    this.startCalls += 1;
    this.sessionId = `mock-session-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    return this;
  }
  stop(): void {}
  pause(): void {
    this._isPaused = true;
  }
  resume(): void {
    this._isPaused = false;
  }
  async send(
    message: string | unknown[],
    options?: SessionSendOptions,
  ): Promise<TurnResult | { requestId: number; sent: boolean }> {
    this.sendCalls.push({ message, options });
    if (options?.waitForComplete === false) return { requestId: 1, sent: true };
    return { text: 'ack', event: { type: 'result', result: 'ok' } };
  }
  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    return {
      turns: this.sendCalls.length,
      turnsSucceeded: this.sendCalls.length,
      toolCalls: 0,
      toolErrors: 0,
      tokensIn: 100,
      tokensOut: 50,
      cachedTokens: 0,
      costUsd: 0.01,
      isReady: this._isReady,
      startTime: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
      contextPercent: 5,
      retries: 0,
      sessionId: this.sessionId,
      uptime: 60,
    };
  }
  getHistory(): Array<{ time: string; type: string; event: unknown }> {
    return [];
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
  async compact(): Promise<TurnResult> {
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

let mockSessions: MockSession[] = [];
let createSessionPatch: ReturnType<typeof vi.spyOn> | undefined;

function installMockSessions(): void {
  const proto = SessionManager.prototype as unknown as {
    _createSession: (engine: string, config: SessionConfig) => ISession;
  };
  createSessionPatch = vi.spyOn(proto, '_createSession').mockImplementation((_engine, _config): ISession => {
    const mock = new MockSession();
    mockSessions.push(mock);
    return mock;
  });
}

function sessionCounts(): { instances: number; starts: number; sends: number } {
  return {
    instances: mockSessions.length,
    starts: mockSessions.reduce((acc, s) => acc + s.startCalls, 0),
    sends: mockSessions.reduce((acc, s) => acc + s.sendCalls.length, 0),
  };
}

function snapshotRunFiles(runId: string): Map<string, Buffer> {
  const root = path.join(TEST_WF_DIR, runId);
  const out = new Map<string, Buffer>();
  const walk = (dir: string, prefix: string): void => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = fs.statSync(full);
      if (stat.isDirectory()) walk(full, rel);
      else if (stat.isFile()) out.set(rel, fs.readFileSync(full));
    }
  };
  walk(root, '');
  return out;
}

function expectIdenticalFiles(before: Map<string, Buffer>, after: Map<string, Buffer>): void {
  expect([...after.keys()]).toEqual([...before.keys()]);
  for (const [name, buf] of before) {
    expect(Buffer.compare(buf, after.get(name)!)).toBe(0);
  }
}

const silentLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

describe('autoloop_stop on persisted runs without a live handle', () => {
  let registration: { tools: RegisteredTool[]; services: RegisteredService[] };
  let stopTool: RegisteredTool;
  let statusTool: RegisteredTool;
  let workflowCancelTool: RegisteredTool;
  const activeCreators: InstanceType<typeof SessionManager>[] = [];

  const workspaceFor = (runId: string): string => {
    const workspace = path.join(TEST_WF_DIR, 'workspaces', runId);
    fs.mkdirSync(workspace, { recursive: true });
    return workspace;
  };

  beforeEach(() => {
    mockSessions = [];
    fs.rmSync(TEST_WF_DIR, { recursive: true, force: true });
    fs.mkdirSync(TEST_WF_DIR, { recursive: true });
    installMockSessions();
    registration = collectRegistration();
    stopTool = registration.tools.find((t) => t.name === 'autoloop_stop')!;
    statusTool = registration.tools.find((t) => t.name === 'autoloop_status')!;
    workflowCancelTool = registration.tools.find((t) => t.name === 'workflow_cancel')!;
    expect(stopTool).toBeDefined();
    expect(statusTool).toBeDefined();
    expect(workflowCancelTool).toBeDefined();
  });

  afterEach(async () => {
    for (const creator of activeCreators.splice(0)) {
      await creator.shutdown();
    }
    for (const svc of registration.services) {
      await svc.stop();
    }
    createSessionPatch?.mockRestore();
    createSessionPatch = undefined;
  });

  afterAll(() => {
    for (const [key, val] of Object.entries(prevEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    fs.rmSync(TEST_WF_DIR, { recursive: true, force: true });
    fs.rmSync(TEST_SESSIONS_DIR, { recursive: true, force: true });
    fs.rmSync(TEST_HOME_DIR, { recursive: true, force: true });
  });

  it('reports an accurate diagnostic for a detached non-terminal run without mutating state', async () => {
    const runId = 'detached_nonterminal_run';
    const creator = new SessionManager({ logger: silentLogger });
    activeCreators.push(creator);
    await creator.autoloopStart({
      runId,
      workspace: workspaceFor(runId),
      forum: false,
    });
    await creator.shutdown();

    const statusRes = (await statusTool.execute('status-1', { run_id: runId })) as {
      details: { ok: boolean; state?: { run_id: string } };
    };
    expect(statusRes.details.ok).toBe(true);
    expect(statusRes.details.state?.run_id).toBe(runId);

    const record = loadRun(runId);
    expect(record).toBeDefined();
    expect(record!.workflow).toBe('autoloop');

    const beforeFiles = snapshotRunFiles(runId);
    expect(beforeFiles.has('run.json')).toBe(true);
    expect(beforeFiles.has('events.jsonl')).toBe(true);
    expect(beforeFiles.has('spec.json')).toBe(true);
    const beforeCounts = sessionCounts();

    let stopResult: { details?: unknown } | undefined;
    let caught: unknown;
    try {
      stopResult = (await stopTool.execute('stop-1', { run_id: runId })) as { details?: unknown };
    } catch (err) {
      caught = err;
    }

    expect(caught, `expected throw, got ${JSON.stringify(stopResult?.details)}`).toBeInstanceOf(Error);
    const msg = (caught as Error).message;
    expect(msg).toBe(
      `Autoloop run '${runId}' is not running in this process; nothing was stopped. If the run is detached (unfinished, and no live process holds it), workflow_cancel ends it as cancelled without running anything.`,
    );
    expect(msg).toContain('not running in this process');
    expect(msg).toContain('nothing was stopped');
    expect(msg).not.toMatch(/\b(terminated|interrupted)\b/i);
    expect(msg).not.toMatch(/(?<!nothing was )stopped/i);

    expectIdenticalFiles(beforeFiles, snapshotRunFiles(runId));
    expect(sessionCounts()).toEqual(beforeCounts);

    const cancelRes = (await workflowCancelTool.execute('cancel-detached', { runId })) as {
      details: { ok: boolean; cancelled?: boolean };
    };
    expect(cancelRes.details).toEqual({ ok: true, cancelled: true });
    expect(loadRun(runId)?.state).toBe('cancelled');
  });

  it('reports an accurate diagnostic for a persisted terminal run without mutating state', async () => {
    const runId = 'persisted_terminal_run';
    const creator = new SessionManager({ logger: silentLogger });
    activeCreators.push(creator);
    await creator.autoloopStart({
      runId,
      workspace: workspaceFor(runId),
      forum: false,
    });
    await creator.autoloopStop(runId, 'done');

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const rec = loadRun(runId);
      if (rec && (rec.state === 'completed' || rec.state === 'failed' || rec.state === 'cancelled')) {
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    await creator.shutdown();

    const statusRes = (await statusTool.execute('status-2', { run_id: runId })) as {
      details: { ok: boolean; state?: { run_id: string } };
    };
    expect(statusRes.details.ok).toBe(true);
    expect(statusRes.details.state?.run_id).toBe(runId);

    const record = loadRun(runId);
    expect(record).toBeDefined();
    expect(['completed', 'failed', 'cancelled']).toContain(record!.state);

    const beforeFiles = snapshotRunFiles(runId);
    const beforeCounts = sessionCounts();

    let stopResult: { details?: unknown } | undefined;
    let caught: unknown;
    try {
      stopResult = (await stopTool.execute('stop-2', { run_id: runId })) as { details?: unknown };
    } catch (err) {
      caught = err;
    }

    expect(caught, `expected throw, got ${JSON.stringify(stopResult?.details)}`).toBeInstanceOf(Error);
    const msg = (caught as Error).message;
    expect(msg).toBe(
      `Autoloop run '${runId}' is not running in this process; nothing was stopped. If the run is detached (unfinished, and no live process holds it), workflow_cancel ends it as cancelled without running anything.`,
    );
    expect(msg).toContain('not running in this process');
    expect(msg).toContain('nothing was stopped');
    expect(msg).not.toMatch(/\b(terminated|interrupted)\b/i);
    expect(msg).not.toMatch(/(?<!nothing was )stopped/i);

    expectIdenticalFiles(beforeFiles, snapshotRunFiles(runId));
    expect(sessionCounts()).toEqual(beforeCounts);
  });

  it('does not apply or mutate a committed pending .tx on an autoloop run', async () => {
    const runId = 'persisted_pending_tx_run';
    const creator = new SessionManager({ logger: silentLogger });
    activeCreators.push(creator);
    await creator.autoloopStart({
      runId,
      workspace: workspaceFor(runId),
      forum: false,
    });
    await creator.shutdown();

    const dir = path.join(TEST_WF_DIR, runId);
    const txDir = path.join(dir, '.tx');
    fs.mkdirSync(txDir, { recursive: true });
    fs.copyFileSync(path.join(dir, 'run.json'), path.join(txDir, 'run.json'));
    fs.writeFileSync(
      path.join(txDir, 'manifest.json'),
      JSON.stringify({
        eventsOffset: fs.statSync(path.join(dir, 'events.jsonl')).size,
        hasRecord: true,
        hasEvents: false,
        artifacts: [],
      }),
    );

    const beforeFiles = snapshotRunFiles(runId);
    expect(beforeFiles.has('.tx/manifest.json')).toBe(true);
    expect(beforeFiles.has('.tx/run.json')).toBe(true);
    const beforeCounts = sessionCounts();

    let stopResult: { details?: unknown } | undefined;
    let caught: unknown;
    try {
      stopResult = (await stopTool.execute('stop-tx', { run_id: runId })) as { details?: unknown };
    } catch (err) {
      caught = err;
    }

    expect(caught, `expected throw, got ${JSON.stringify(stopResult?.details)}`).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(
      `Autoloop run '${runId}' is not running in this process; nothing was stopped. If the run is detached (unfinished, and no live process holds it), workflow_cancel ends it as cancelled without running anything.`,
    );
    expectIdenticalFiles(beforeFiles, snapshotRunFiles(runId));
    expect(fs.existsSync(path.join(txDir, 'manifest.json'))).toBe(true);
    expect(sessionCounts()).toEqual(beforeCounts);
  });

  it('keeps Run not found for unknown valid id, invalid ids, and non-autoloop workflow records', async () => {
    const creator = new SessionManager({ logger: silentLogger });
    activeCreators.push(creator);
    const fanout = await creator.fanoutStart({
      task: 'non-autoloop record',
      projectDir: workspaceFor('fanout-proj'),
      agents: [{ name: 'a', engine: 'claude' }],
    });
    const fanoutDeadline = Date.now() + 5_000;
    while (Date.now() < fanoutDeadline) {
      const rec = loadRun(fanout.id);
      if (rec && (rec.state === 'completed' || rec.state === 'failed' || rec.state === 'cancelled')) {
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    await creator.shutdown();

    const fanoutTxDir = path.join(TEST_WF_DIR, fanout.id, '.tx');
    fs.mkdirSync(fanoutTxDir, { recursive: true });
    // Unapplyable .tx (hasEvents: true with no .tx/events.jsonl): loadRun would throw, stop must still return Run not found.
    fs.writeFileSync(
      path.join(fanoutTxDir, 'manifest.json'),
      JSON.stringify({
        eventsOffset: 0,
        hasRecord: false,
        hasEvents: true,
        artifacts: [],
      }),
    );

    const fanoutBefore = snapshotRunFiles(fanout.id);
    const negatives = ['unknown_valid_run_123', '../x', 'a\nb', '', 'a'.repeat(200), fanout.id];

    for (const badId of negatives) {
      const res = (await stopTool.execute('stop-neg', { run_id: badId })) as {
        details: { ok: boolean; error?: string };
      };
      expect(res.details).toEqual({ ok: false, error: 'Run not found' });
    }

    expectIdenticalFiles(fanoutBefore, snapshotRunFiles(fanout.id));
  });
});
