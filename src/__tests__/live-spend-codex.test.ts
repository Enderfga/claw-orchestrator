/**
 * Codex's spend mid-turn (`liveSpend`). `codex exec --json` reports usage only
 * when the turn completes, so the turn is read from the thread's rollout, which
 * codex writes as it goes, its sub-agents' rollouts included. The app-server
 * reports every thread's usage as it goes; a review's reviewer, which reports
 * none while it runs, is read from its rollout. Rollout shapes are 0.172.0's.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mockSpawn = vi.fn();
vi.mock('../engine-spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../engine-spawn.js')>()),
  spawnEngine: (...args: unknown[]) => mockSpawn(...args),
  execEngine: vi.fn(async () => ({ stdout: '[]', stderr: '' })),
}));

const { PersistentCodexSession } = await import('../persistent-codex-session.js');
const { PersistentCodexAppServerSession } = await import('../persistent-codex-app-session.js');
const { getModelPricing } = await import('../models.js');

const codexHome = mkdtempSync(join(tmpdir(), 'clawo-live-codex-'));
const savedCodexHome = process.env.CODEX_HOME;
const now = new Date();
const day = join(
  codexHome,
  'sessions',
  String(now.getFullYear()),
  String(now.getMonth() + 1).padStart(2, '0'),
  String(now.getDate()).padStart(2, '0'),
);

beforeEach(() => {
  process.env.CODEX_HOME = codexHome;
  rmSync(join(codexHome, 'sessions'), { recursive: true, force: true });
  mkdirSync(day, { recursive: true });
  mockSpawn.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(() => {
  if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = savedCodexHome;
  rmSync(codexHome, { recursive: true, force: true });
});

const rolloutOf = (threadId: string) => join(day, `rollout-2026-12-07T10-00-00-${threadId}.jsonl`);
const jsonl = (items: unknown[]) => items.map((l) => JSON.stringify(l)).join('\n') + '\n';
const tokenCount = (input: number, cached: number, output: number, reasoning = 0) => ({
  type: 'event_msg',
  payload: {
    type: 'token_count',
    info: {
      total_token_usage: {
        input_tokens: input,
        cached_input_tokens: cached,
        output_tokens: output,
        reasoning_output_tokens: reasoning,
      },
    },
  },
});

/** USD at a model's registry rates; Codex's `input` holds the cached reads. */
function usd(model: string, input: number, cached: number, output: number): number {
  const p = getModelPricing(model, 'gpt-5.5');
  return ((input - cached) * p.input + cached * (p.cached ?? 0) + output * p.output) / 1_000_000;
}

describe('PersistentCodexSession.liveSpend', () => {
  const THREAD = '019af0aa-0000-7000-8000-0000000000a1';
  const SUB = '019af0aa-0000-7000-8000-0000000000b2';

  function heldProcess() {
    const proc = new EventEmitter() as EventEmitter & {
      stdout: Readable;
      stderr: EventEmitter;
      stdin: { on: ReturnType<typeof vi.fn>; end: (text?: string) => void };
      kill: ReturnType<typeof vi.fn>;
      pid: number;
      exitCode: null;
    };
    proc.stdout = new Readable({ read() {} });
    proc.stderr = new EventEmitter();
    proc.stdin = { on: vi.fn(), end: () => undefined };
    proc.kill = vi.fn();
    // A pid no process can have: stopping the session signals the pid's process group on this machine.
    proc.pid = 2_147_483_647;
    proc.exitCode = null;
    return proc;
  }

  it("reads the turn from the rollout as codex writes it, sub-agents included, until the turn's own report", async () => {
    const proc = heldProcess();
    mockSpawn.mockReturnValue(proc);
    const session = new PersistentCodexSession({
      name: 'live',
      cwd: '/tmp',
      permissionMode: 'bypassPermissions',
      model: 'gpt-5.5',
    });
    await session.start();
    expect(session.liveSpend()).toBeUndefined();

    const sent = session.send('delegate the search', { waitForComplete: true });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());
    // No thread yet: nothing to read.
    expect(session.liveSpend()).toBeUndefined();
    proc.stdout.push(`${JSON.stringify({ type: 'thread.started', thread_id: THREAD })}\n`);
    await vi.waitFor(() => expect(session.threadId).toBe(THREAD));
    // The thread has no rollout yet either.
    expect(session.liveSpend()).toBeUndefined();

    writeFileSync(
      rolloutOf(THREAD),
      jsonl([
        { type: 'turn_context', payload: { model: 'gpt-5.5' } },
        tokenCount(100_000, 40_000, 2_000, 1_000),
        { type: 'response_item', item: { type: 'SubAgentActivity', agent_thread_id: SUB } },
      ]),
    );
    writeFileSync(
      rolloutOf(SUB),
      jsonl([{ type: 'turn_context', payload: { model: 'gpt-5.4' } }, tokenCount(200_000, 0, 10_000)]),
    );
    const main = usd('gpt-5.5', 100_000, 40_000, 3_000);
    const sub = usd('gpt-5.4', 200_000, 0, 10_000);
    expect(session.liveSpend()).toBeCloseTo(main + sub, 10);

    // The main thread goes on: its newest total is the one read.
    appendFileSync(rolloutOf(THREAD), jsonl([tokenCount(150_000, 40_000, 5_000, 1_000)]));
    const mainLater = usd('gpt-5.5', 150_000, 40_000, 6_000);
    expect(session.liveSpend()).toBeCloseTo(mainLater + sub, 10);

    proc.stdout.push(
      `${JSON.stringify({
        type: 'turn.completed',
        usage: {
          input_tokens: 150_000,
          cached_input_tokens: 40_000,
          output_tokens: 5_000,
          reasoning_output_tokens: 1_000,
        },
      })}\n`,
    );
    proc.stdout.push(null);
    proc.emit('close', 0);
    await sent;
    expect(session.liveSpend()).toBeUndefined();
    // What the readings saw is what the turn's own accounting comes to.
    expect(session.getCost().totalUsd).toBeCloseTo(mainLater + sub, 10);
  });

  it('reads nothing for a thread that keeps no rollout', async () => {
    const proc = heldProcess();
    mockSpawn.mockReturnValue(proc);
    const session = new PersistentCodexSession({
      name: 'eph',
      cwd: '/tmp',
      permissionMode: 'bypassPermissions',
      noSessionPersistence: true,
    });
    await session.start();
    const sent = session.send('hi', { waitForComplete: true });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());
    proc.stdout.push(`${JSON.stringify({ type: 'thread.started', thread_id: THREAD })}\n`);
    await vi.waitFor(() => expect(session.threadId).toBe(THREAD));
    writeFileSync(rolloutOf(THREAD), jsonl([tokenCount(100_000, 0, 1_000)]));
    expect(session.liveSpend()).toBeUndefined();
    proc.stdout.push(null);
    proc.emit('close', 0);
    await sent;
  });

  it('counts only what the turn adds on a thread this session took up already', async () => {
    // The thread's history: 200K in and an earlier sub-agent, neither of them this turn's.
    const OLD_SUB = '019af0aa-0000-7000-8000-0000000000c3';
    writeFileSync(
      rolloutOf(THREAD),
      jsonl([
        { type: 'turn_context', payload: { model: 'gpt-5.5' } },
        { type: 'response_item', item: { type: 'SubAgentActivity', agent_thread_id: OLD_SUB } },
        tokenCount(200_000, 0, 4_000),
      ]),
    );
    writeFileSync(rolloutOf(OLD_SUB), jsonl([tokenCount(900_000, 0, 9_000)]));
    const proc = heldProcess();
    mockSpawn.mockReturnValue(proc);
    const session = new PersistentCodexSession({
      name: 'resumed',
      cwd: '/tmp',
      permissionMode: 'bypassPermissions',
      model: 'gpt-5.5',
      resumeSessionId: THREAD,
    });
    await session.start();
    const sent = session.send('continue', { waitForComplete: true });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());
    expect(session.liveSpend()).toBe(0);
    appendFileSync(rolloutOf(THREAD), jsonl([tokenCount(250_000, 0, 5_000)]));
    expect(session.liveSpend()).toBeCloseTo(usd('gpt-5.5', 50_000, 0, 1_000), 10);
    proc.stdout.push(null);
    proc.emit('close', 0);
    await sent.catch(() => undefined);
    expect(session.liveSpend()).toBeUndefined();
  });
});

describe('PersistentCodexAppServerSession.liveSpend', () => {
  interface WrittenMsg {
    id?: number;
    method?: string;
    params?: Record<string, unknown>;
  }
  let turnSeq = 0;

  /** An app-server that answers initialize, thread/start, turn/start and review/start. */
  function appServer() {
    const written: WrittenMsg[] = [];
    const proc = new EventEmitter() as EventEmitter & {
      stdout: Readable;
      stderr: EventEmitter;
      stdin: EventEmitter & { writable: boolean; write: (s: string, cb?: (e?: Error) => void) => boolean };
      kill: ReturnType<typeof vi.fn>;
      pid: number;
      written: WrittenMsg[];
    };
    proc.stdout = new Readable({ read() {} });
    proc.stderr = new EventEmitter();
    proc.kill = vi.fn();
    // A pid no process can have: stopping the session signals the pid's process group on this machine.
    proc.pid = 2_147_483_647;
    proc.written = written;
    const answer = (msg: WrittenMsg): unknown => {
      if (msg.method === 'thread/start') return { thread: { id: 'T' }, model: 'gpt-5.5', reasoningEffort: 'high' };
      if (msg.method === 'turn/start') return { turn: { id: `turn${++turnSeq}`, status: 'inProgress' } };
      if (msg.method === 'review/start') return { turn: { id: 'rev', rootTurnId: null } };
      return {};
    };
    proc.stdin = Object.assign(new EventEmitter(), {
      writable: true,
      write(s: string, cb?: (e?: Error) => void) {
        for (const line of s.split('\n')) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as WrittenMsg;
          written.push(msg);
          if (msg.id !== undefined && msg.method !== undefined) {
            proc.stdout.push(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: answer(msg) }) + '\n');
          }
        }
        cb?.();
        return true;
      },
    });
    return proc;
  }

  const notify = (proc: ReturnType<typeof appServer>, method: string, params: Record<string, unknown>) =>
    proc.stdout.push(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  const usage = (input: number, output = 0) => ({
    totalTokens: input + output,
    inputTokens: input,
    cachedInputTokens: 0,
    outputTokens: output,
    reasoningOutputTokens: 0,
  });
  const tick = () => new Promise((r) => setTimeout(r, 5));

  async function started() {
    const proc = appServer();
    mockSpawn.mockReturnValue(proc);
    const session = new PersistentCodexAppServerSession({
      permissionMode: 'bypassPermissions',
      name: 'live-app',
      cwd: '/tmp',
      engine: 'codex-app',
    });
    await session.start();
    return { proc, session };
  }

  it("is the session's spend since the turn started, its sub-agents' threads included", async () => {
    const { proc, session } = await started();
    expect(session.liveSpend()).toBeUndefined();

    const first = session.send('one', { waitForComplete: true });
    await tick();
    const t1 = `turn${turnSeq}`;
    notify(proc, 'turn/started', { threadId: 'T', turn: { id: t1, rootTurnId: t1 } });
    await tick();
    expect(session.liveSpend()).toBe(0);
    notify(proc, 'thread/tokenUsage/updated', {
      threadId: 'T',
      turnId: t1,
      tokenUsage: { total: usage(100_000, 1_000), last: usage(100_000, 1_000) },
    });
    notify(proc, 'item/completed', {
      threadId: 'T',
      turnId: t1,
      item: { type: 'subAgentActivity', kind: 'started', agentThreadId: 'C', agentPath: '/root/a', model: 'gpt-5.4' },
    });
    notify(proc, 'thread/tokenUsage/updated', {
      threadId: 'C',
      turnId: 'c1',
      tokenUsage: { total: usage(400_000, 2_000), last: usage(400_000, 2_000) },
    });
    await tick();
    const spent = usd('gpt-5.5', 100_000, 0, 1_000) + usd('gpt-5.4', 400_000, 0, 2_000);
    expect(session.liveSpend()).toBeCloseTo(spent, 10);
    notify(proc, 'item/completed', { threadId: 'T', turnId: t1, item: { type: 'agentMessage', text: 'ok' } });
    notify(proc, 'turn/completed', { threadId: 'T', turn: { id: t1, rootTurnId: t1, status: 'completed' } });
    await first;
    expect(session.liveSpend()).toBeUndefined();

    // The next turn counts from what the session had spent when it started.
    const second = session.send('two', { waitForComplete: true });
    await tick();
    const t2 = `turn${turnSeq}`;
    notify(proc, 'turn/started', { threadId: 'T', turn: { id: t2, rootTurnId: t2 } });
    notify(proc, 'thread/tokenUsage/updated', {
      threadId: 'T',
      turnId: t2,
      tokenUsage: { total: usage(150_000, 1_000), last: usage(50_000, 0) },
    });
    await tick();
    expect(session.liveSpend()).toBeCloseTo(usd('gpt-5.5', 50_000, 0, 0), 10);
    notify(proc, 'item/completed', { threadId: 'T', turnId: t2, item: { type: 'agentMessage', text: 'ok' } });
    notify(proc, 'turn/completed', { threadId: 'T', turn: { id: t2, rootTurnId: t2, status: 'completed' } });
    await second;
    session.stop();
  });

  it("reads a review's reviewer from its rollout while it runs", async () => {
    const { proc, session } = await started();
    const run = session.runCommand('review', 'base main');
    await tick();
    expect(session.liveSpend()).toBe(0);
    writeFileSync(
      join(day, 'rollout-2026-12-07T10-00-01-019af0aa-0000-7000-8000-0000000000e1.jsonl'),
      jsonl([
        {
          timestamp: new Date().toISOString(),
          type: 'session_meta',
          payload: { parent_thread_id: 'T', source: { subagent: 'review' } },
        },
        { type: 'turn_context', payload: { model: 'gpt-5.4' } },
        tokenCount(300_000, 100_000, 4_000),
      ]),
    );
    expect(session.liveSpend()).toBeCloseTo(usd('gpt-5.4', 300_000, 100_000, 4_000), 10);
    notify(proc, 'item/completed', { threadId: 'T', turnId: 'rev', item: { type: 'exitedReviewMode', review: 'ok' } });
    notify(proc, 'turn/completed', { threadId: 'T', turn: { id: 'rev', rootTurnId: 'rev', status: 'completed' } });
    await run;
    expect(session.liveSpend()).toBeUndefined();
    session.stop();
  });
});
