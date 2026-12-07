/**
 * engine `codex` (exec): what runs beside the turns, and what a turn that ends
 * early leaves. A review runs on a short-lived app-server; before the session's
 * first message it runs on a thread started for it. While it runs the session
 * holds that server: `pid`, `interruptRun`, `stop` and `liveSpend` reach it. A
 * turn stopped before its `turn.completed` is billed from its rollout. A session
 * kept out of the registry only (`skipPersistence`, as delegate and mode
 * children are) writes rollouts, so its spend is read mid-turn.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mockSpawn = vi.fn();
vi.mock('../engine-spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../engine-spawn.js')>()),
  spawnEngine: (...args: unknown[]) => mockSpawn(...args),
}));

const { PersistentCodexSession } = await import('../persistent-codex-session.js');
const { PersistentCodexAppServerSession } = await import('../persistent-codex-app-session.js');
const { getModelPricing } = await import('../models.js');

const codexHome = mkdtempSync(join(tmpdir(), 'clawo-codex-jobs-'));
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

afterAll(() => {
  if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = savedCodexHome;
  rmSync(codexHome, { recursive: true, force: true });
});

const THREAD = '019af0aa-0000-7000-8000-0000000000a1';
const SUB = '019af0aa-0000-7000-8000-0000000000b2';
const REVIEW_THREAD = '019af0aa-0000-7000-8000-0000000000c3';
const REVIEWER = '019af0aa-0000-7000-8000-0000000000d4';

const rolloutOf = (threadId: string) => join(day, `rollout-2026-12-07T10-00-00-${threadId}.jsonl`);
const jsonl = (items: unknown[]) => items.map((l) => JSON.stringify(l)).join('\n') + '\n';
const tokenCount = (input: number, cached: number, output: number) => ({
  type: 'event_msg',
  payload: {
    type: 'token_count',
    info: {
      total_token_usage: {
        input_tokens: input,
        cached_input_tokens: cached,
        output_tokens: output,
        reasoning_output_tokens: 0,
      },
    },
  },
});
/** A review's reviewer thread, as codex writes it: its parent, its model, its total. */
function writeReviewer(parent: string, input: number, cached: number, output: number): void {
  writeFileSync(
    rolloutOf(REVIEWER),
    jsonl([
      {
        timestamp: new Date().toISOString(),
        type: 'session_meta',
        payload: { parent_thread_id: parent, source: { subagent: 'review' } },
      },
      { type: 'turn_context', payload: { model: 'gpt-5.4' } },
      tokenCount(input, cached, output),
    ]),
  );
}

/** USD at a model's registry rates; Codex's `input` holds the cached reads. */
function usd(model: string, input: number, cached: number, output: number): number {
  const p = getModelPricing(model, 'gpt-5.5');
  return ((input - cached) * p.input + cached * (p.cached ?? 0) + output * p.output) / 1_000_000;
}

/** One `codex exec` process, held open until the test ends it. */
function execProc() {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: Readable;
    stderr: EventEmitter;
    stdin: { written: string; on: ReturnType<typeof vi.fn>; end: (t?: string) => void };
    kill: ReturnType<typeof vi.fn>;
    pid: number;
    exitCode: null;
  };
  proc.stdout = new Readable({ read() {} });
  proc.stderr = new EventEmitter();
  proc.stdin = {
    written: '',
    on: vi.fn(),
    end(t?: string) {
      this.written += t ?? '';
    },
  };
  proc.kill = vi.fn();
  // A pid no process can have: stopping the session signals the pid's process group on this machine.
  proc.pid = 2_147_483_647;
  proc.exitCode = null;
  return proc;
}

const event = (proc: ReturnType<typeof execProc>, e: unknown) => proc.stdout.push(`${JSON.stringify(e)}\n`);

function finishTurn(proc: ReturnType<typeof execProc>, threadId: string, input: number, output = 0) {
  event(proc, { type: 'thread.started', thread_id: threadId });
  event(proc, { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } });
  event(proc, {
    type: 'turn.completed',
    usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output },
  });
  proc.stdout.push(null);
  proc.emit('close', 0);
}

interface Rpc {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
}

/** A short-lived app-server: answers each request, then pushes what `after` returns. */
function appServer(answer: (m: Rpc) => unknown, after?: (m: Rpc) => Array<{ method: string; params: unknown }>) {
  const written: Rpc[] = [];
  const proc = new EventEmitter() as EventEmitter & {
    stdout: Readable;
    stderr: EventEmitter;
    stdin: EventEmitter & { writable: boolean; write: (s: string, cb?: (e?: Error) => void) => boolean };
    kill: ReturnType<typeof vi.fn>;
    pid: number;
    exitCode: number | null;
    written: Rpc[];
  };
  proc.stdout = new Readable({ read() {} });
  proc.stderr = new EventEmitter();
  proc.kill = vi.fn();
  proc.pid = 2_147_483_646;
  proc.exitCode = null;
  proc.written = written;
  proc.stdin = Object.assign(new EventEmitter(), {
    writable: true,
    write(s: string, cb?: (e?: Error) => void) {
      for (const line of s.split('\n')) {
        if (!line.trim()) continue;
        const m = JSON.parse(line) as Rpc;
        written.push(m);
        if (m.id !== undefined && m.method) {
          const result = answer(m) ?? {};
          proc.stdout.push(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n');
          for (const n of after?.(m) ?? []) proc.stdout.push(JSON.stringify({ jsonrpc: '2.0', ...n }) + '\n');
        }
      }
      cb?.();
      return true;
    },
  });
  return proc;
}

/** spawnEngine: `codex app-server …` gets `server()`, any other `codex …` the next exec process. */
function route(server: () => ReturnType<typeof appServer>, execs: Array<ReturnType<typeof execProc>> = []) {
  const servers: Array<ReturnType<typeof appServer>> = [];
  mockSpawn.mockImplementation((_bin: string, args: string[]) => {
    if (args[0] === 'app-server') {
      const s = server();
      servers.push(s);
      return s;
    }
    return execs.shift() ?? execProc();
  });
  return servers;
}

const config = (extra: Record<string, unknown> = {}) => ({
  permissionMode: 'bypassPermissions' as const,
  name: 'cx',
  cwd: '/tmp',
  model: 'gpt-5.5',
  ...extra,
});

/** A session whose first turn has run on THREAD. */
async function withThread(extra: Record<string, unknown> = {}) {
  const exec = execProc();
  mockSpawn.mockReturnValue(exec);
  const session = new PersistentCodexSession(config(extra));
  await session.start();
  const p = session.send('hi', { waitForComplete: true });
  setTimeout(() => finishTurn(exec, THREAD, 1000), 5);
  await p;
  return session;
}

/** An app-server whose review never ends unless the test says. */
const hangingReview = () =>
  appServer((m) => (m.method === 'review/start' ? { turn: { id: 'rv' } } : m.method === 'thread/start' ? {} : {}));

describe('codex exec — a review before the first message', () => {
  it("runs on a thread started for it, read-only, and leaves the session's own thread to its first message", async () => {
    const servers = route(() =>
      appServer(
        (m) => {
          if (m.method === 'thread/start') return { thread: { id: REVIEW_THREAD } };
          if (m.method === 'review/start') return { turn: { id: 'rv' }, reviewThreadId: REVIEW_THREAD };
          return {};
        },
        (m) => {
          if (m.method !== 'review/start') return [];
          writeReviewer(REVIEW_THREAD, 3000, 1000, 50);
          return [
            {
              method: 'item/completed',
              params: {
                threadId: REVIEW_THREAD,
                turnId: 'rv',
                item: { type: 'exitedReviewMode', review: '[P1] bug' },
              },
            },
            {
              method: 'turn/completed',
              params: { threadId: REVIEW_THREAD, turn: { id: 'rv', rootTurnId: 'rv', status: 'completed' } },
            },
          ];
        },
      ),
    );
    const session = new PersistentCodexSession(
      config({ addDir: ['/tmp/extra'], appendSystemPrompt: 'You review carefully.' }),
    );
    await session.start();
    const outcome = await session.runCommand('review', 'base main');
    expect(outcome).toEqual({ name: 'review', ok: true, text: '[P1] bug', startedTurn: true });
    const [server] = servers;
    expect(server.written.map((m) => m.method)).toEqual(['initialize', 'thread/start', 'review/start']);
    expect(server.written[1].params).toEqual({
      cwd: '/tmp',
      model: 'gpt-5.5',
      sandbox: 'read-only',
      approvalPolicy: 'never',
      developerInstructions: 'You review carefully.',
    });
    expect(server.written[2].params).toEqual({
      threadId: REVIEW_THREAD,
      target: { type: 'baseBranch', branch: 'main' },
    });
    expect(server.kill).toHaveBeenCalled();
    // A turn of the session, billed from its reviewer's rollout.
    const stats = session.getStats();
    expect(stats.turnsSucceeded).toBe(1);
    expect(stats.tokensIn).toBe(3000);
    expect(stats.costUsd).toBeCloseTo(usd('gpt-5.4', 3000, 1000, 50), 4);
    expect(session.threadId).toBeUndefined();

    // The session's own thread starts with its first message, with what only a first turn sets.
    const exec = execProc();
    route(hangingReview, [exec]);
    const sent = session.send('fix it', { waitForComplete: true });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));
    const args = mockSpawn.mock.calls[1][1] as string[];
    expect(args.slice(0, 3)).toEqual(['exec', '--sandbox', 'workspace-write']);
    expect(args).toContain('--add-dir');
    expect(exec.stdin.written.startsWith('You review carefully.')).toBe(true);
    // Once its output is read: a stream starts flowing a tick after it is listened to.
    await new Promise((r) => setTimeout(r, 5));
    finishTurn(exec, THREAD, 1000);
    await sent;
    expect(session.threadId).toBe(THREAD);
  });

  it('refuses a review on an ephemeral session, before any process starts', async () => {
    const session = new PersistentCodexSession(config({ noSessionPersistence: true }));
    await session.start();
    await expect(session.runCommand('review')).rejects.toThrow(/ephemeral session \(noSessionPersistence\)/);
    expect(mockSpawn).not.toHaveBeenCalled();
    // So it offers no native review to a mode, which then takes another route.
    expect(session.nativeModes).toEqual({});
    expect(new PersistentCodexSession(config()).nativeModes.review?.verified).toBe(true);
  });
});

describe('codex exec — a review is held by the session while it runs', () => {
  it('reports its server as the pid, reads its reviewer live, and is stopped by an interrupt, its spend kept', async () => {
    const session = await withThread();
    const before = session.getStats();
    const servers = route(hangingReview);
    const run = session.runCommand('review', 'base main');
    await vi.waitFor(() => expect(servers[0]?.written.some((m) => m.method === 'review/start')).toBe(true));
    expect(session.isBusy).toBe(true);
    expect(session.pid).toBe(servers[0].pid);
    expect(session.liveSpend()).toBe(0);
    writeReviewer(THREAD, 300_000, 100_000, 4_000);
    expect(session.liveSpend()).toBeCloseTo(usd('gpt-5.4', 300_000, 100_000, 4_000), 10);
    // A second job beside it is refused.
    await expect(session.askAside('what now?')).rejects.toThrow(/a turn is running/);

    expect(session.interruptRun()).toBe(true);
    await expect(run).rejects.toThrow(/codex app-server/);
    expect(servers[0].kill).toHaveBeenCalled();
    expect(session.isBusy).toBe(false);
    expect(session.pid).toBeUndefined();
    expect(session.liveSpend()).toBeUndefined();
    expect(session.interruptRun()).toBe(false);
    // What the reviewer spent counts, as a turn that failed.
    const after = session.getStats();
    expect(after.tokensIn - before.tokensIn).toBe(300_000);
    expect(after.turns).toBe(before.turns + 1);
    expect(after.turnsSucceeded).toBe(before.turnsSucceeded);
  });

  it('ends with the session: stop() closes the server a review runs on', async () => {
    const session = await withThread();
    const servers = route(hangingReview);
    const run = session.runCommand('review');
    await vi.waitFor(() => expect(servers[0]?.written.some((m) => m.method === 'review/start')).toBe(true));
    session.stop();
    await expect(run).rejects.toThrow(/codex app-server/);
    expect(servers[0].kill).toHaveBeenCalled();
  });

  it('holds a compaction the same way', async () => {
    const session = await withThread();
    const servers = route(() => appServer(() => ({})));
    const compacting = session.compactDetailed();
    await vi.waitFor(() => expect(servers[0]?.written.some((m) => m.method === 'thread/compact/start')).toBe(true));
    expect(session.pid).toBe(servers[0].pid);
    expect(session.interruptRun()).toBe(true);
    await expect(compacting).rejects.toThrow(/codex app-server/);
  });
});

describe('codex exec — a turn that ends before its turn.completed', () => {
  function heldTurn(threadId: string) {
    const proc = execProc();
    event(proc, { type: 'thread.started', thread_id: threadId });
    return proc;
  }

  it('is billed from its rollout when it is interrupted, and the next turn adds only its own', async () => {
    const first = heldTurn(THREAD);
    mockSpawn.mockReturnValue(first);
    const session = new PersistentCodexSession(config());
    await session.start();
    const sent = session.send('work', { waitForComplete: true });
    await vi.waitFor(() => expect(session.threadId).toBe(THREAD));
    writeFileSync(
      rolloutOf(THREAD),
      jsonl([{ type: 'turn_context', payload: { model: 'gpt-5.5' } }, tokenCount(1_000_000, 0, 20_000)]),
    );
    const live = usd('gpt-5.5', 1_000_000, 0, 20_000);
    expect(session.liveSpend()).toBeCloseTo(live, 10);
    expect(session.interruptRun()).toBe(true);
    first.stdout.push(null);
    first.emit('close', null, 'SIGTERM');
    await expect(sent).rejects.toThrow();
    expect(session.getCost().totalUsd).toBeCloseTo(live, 10);
    expect(session.getStats().tokensIn).toBe(1_000_000);

    const second = execProc();
    mockSpawn.mockReturnValue(second);
    const again = session.send('go on', { waitForComplete: true });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));
    // Nothing yet: the stopped turn is not counted again.
    expect(session.liveSpend()).toBe(0);
    appendFileSync(rolloutOf(THREAD), jsonl([tokenCount(1_200_000, 0, 25_000)]));
    event(second, {
      type: 'turn.completed',
      usage: { input_tokens: 1_200_000, cached_input_tokens: 0, output_tokens: 25_000 },
    });
    second.stdout.push(null);
    second.emit('close', 0);
    await again;
    expect(session.getCost().totalUsd).toBeCloseTo(usd('gpt-5.5', 1_200_000, 0, 25_000), 10);
  });

  it('is billed from its rollout when it times out', async () => {
    const proc = heldTurn(THREAD);
    mockSpawn.mockReturnValue(proc);
    const session = new PersistentCodexSession(config());
    await session.start();
    const sent = (session.send('work', { waitForComplete: true, timeout: 200 }) as Promise<unknown>).catch(
      (err: Error) => err,
    );
    await vi.waitFor(() => expect(session.threadId).toBe(THREAD), { interval: 5 });
    writeFileSync(rolloutOf(THREAD), jsonl([tokenCount(400_000, 0, 1_000)]));
    expect(((await sent) as Error).message).toMatch(/Timeout/);
    proc.stdout.push(null);
    proc.emit('close', null, 'SIGTERM');
    expect(session.getCost().totalUsd).toBeCloseTo(usd('gpt-5.5', 400_000, 0, 1_000), 10);
  });
});

describe('a codex session kept out of the registry only (skipPersistence)', () => {
  it('codex exec: keeps its rollouts, so its spend and its sub-agents’ are read mid-turn and billed', async () => {
    const proc = execProc();
    mockSpawn.mockReturnValue(proc);
    const session = new PersistentCodexSession(config({ skipPersistence: true }));
    await session.start();
    const sent = session.send('delegate', { waitForComplete: true });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());
    expect(mockSpawn.mock.calls[0][1]).not.toContain('--ephemeral');
    event(proc, { type: 'thread.started', thread_id: THREAD });
    await vi.waitFor(() => expect(session.threadId).toBe(THREAD));
    writeFileSync(
      rolloutOf(THREAD),
      jsonl([
        { type: 'turn_context', payload: { model: 'gpt-5.5' } },
        tokenCount(100_000, 0, 1_000),
        { type: 'response_item', item: { type: 'SubAgentActivity', agent_thread_id: SUB } },
      ]),
    );
    writeFileSync(
      rolloutOf(SUB),
      jsonl([{ type: 'turn_context', payload: { model: 'gpt-5.4' } }, tokenCount(200_000, 0, 0)]),
    );
    const spent = usd('gpt-5.5', 100_000, 0, 1_000) + usd('gpt-5.4', 200_000, 0, 0);
    expect(session.liveSpend()).toBeCloseTo(spent, 10);
    event(proc, {
      type: 'turn.completed',
      usage: { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 1_000 },
    });
    proc.stdout.push(null);
    proc.emit('close', 0);
    await sent;
    expect(session.getCost().totalUsd).toBeCloseTo(spent, 10);
  });

  it("codex-app: its thread is not ephemeral, so a review's reviewer is billed", async () => {
    const proc = appServer(
      (m) => {
        if (m.method === 'thread/start') return { thread: { id: THREAD }, model: 'gpt-5.5' };
        if (m.method === 'review/start') return { turn: { id: 'rv', rootTurnId: null } };
        return {};
      },
      (m) => {
        if (m.method !== 'review/start') return [];
        writeReviewer(THREAD, 300_000, 0, 4_000);
        return [
          {
            method: 'item/completed',
            params: { threadId: THREAD, turnId: 'rv', item: { type: 'exitedReviewMode', review: 'ok' } },
          },
          {
            method: 'turn/completed',
            params: { threadId: THREAD, turn: { id: 'rv', rootTurnId: 'rv', status: 'completed' } },
          },
        ];
      },
    );
    mockSpawn.mockReturnValue(proc);
    const session = new PersistentCodexAppServerSession({ ...config({ skipPersistence: true }), engine: 'codex-app' });
    await session.start();
    expect(proc.written.find((m) => m.method === 'thread/start')?.params).not.toHaveProperty('ephemeral');
    expect((await session.runCommand('review', 'base main')).ok).toBe(true);
    expect(session.getStats().costUsd).toBeCloseTo(usd('gpt-5.4', 300_000, 0, 4_000), 4);
    session.stop();
  });
});
