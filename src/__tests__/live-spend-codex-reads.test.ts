/**
 * What a `codex exec` session's `liveSpend` reads. The budget watch takes a
 * reading every 15 s while a turn runs, on the server's event loop, so each
 * reading reads what codex wrote since the last one — not the turn's whole
 * growth of the main rollout and every sub-agent's rollout again — and finds
 * each thread's rollout once (`CodexRolloutTail`).
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Bytes read with `readSync` and directories listed, since the last reset. */
const reads = vi.hoisted(() => ({ bytes: 0, dirs: 0 }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readSync = (...args: unknown[]): number => {
    const n = (actual.readSync as (...a: unknown[]) => number)(...args);
    reads.bytes += n;
    return n;
  };
  const readdirSync = (...args: unknown[]): unknown => {
    reads.dirs += 1;
    return (actual.readdirSync as (...a: unknown[]) => unknown)(...args);
  };
  return { ...actual, default: { ...actual, readSync, readdirSync }, readSync, readdirSync };
});

const mockSpawn = vi.fn();
vi.mock('../engine-spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../engine-spawn.js')>()),
  spawnEngine: (...args: unknown[]) => mockSpawn(...args),
  execEngine: vi.fn(async () => ({ stdout: '[]', stderr: '' })),
}));

const { PersistentCodexSession } = await import('../persistent-codex-session.js');
const { CodexRolloutTail, rolloutTotals, turnBaseTotals } = await import('../codex-rollout.js');
const { getModelPricing } = await import('../models.js');

const codexHome = mkdtempSync(join(tmpdir(), 'clawo-codex-reads-'));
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
/** A line as large as a long tool output in a rollout. */
const filler = (n: number) => ({
  type: 'response_item',
  payload: { type: 'function_call_output', output: 'y'.repeat(n) },
});

function usd(model: string, input: number, cached: number, output: number): number {
  const p = getModelPricing(model, 'gpt-5.5');
  return ((input - cached) * p.input + cached * (p.cached ?? 0) + output * p.output) / 1_000_000;
}

/** Bytes read and directories listed by `fn`. */
function measured<T>(fn: () => T): { value: T; bytes: number; dirs: number } {
  reads.bytes = 0;
  reads.dirs = 0;
  const value = fn();
  return { value, bytes: reads.bytes, dirs: reads.dirs };
}

describe('CodexRolloutTail', () => {
  const file = () => join(day, 'rollout-2026-12-07T10-00-00-019af0aa-0000-7000-8000-0000000000d4.jsonl');

  it('reads each file from where it stopped, complete lines only, and keeps what they held', () => {
    const tail = new CodexRolloutTail();
    writeFileSync(
      file(),
      jsonl([
        { type: 'turn_context', payload: { model: 'gpt-5.4' } },
        tokenCount(100, 0, 10),
        {
          type: 'response_item',
          item: { type: 'SubAgentActivity', agent_thread_id: '019af0aa-0000-7000-8000-00000000e5e5' },
        },
      ]),
    );
    expect(tail.read(file())).toEqual({
      totals: { input: 100, cached: 0, output: 10 },
      model: 'gpt-5.4',
      subAgents: ['019af0aa-0000-7000-8000-00000000e5e5'],
    });
    // A torn last line is not read until it is whole.
    const line = JSON.stringify(tokenCount(200, 50, 20));
    appendFileSync(file(), line.slice(0, 30));
    expect(measured(() => tail.read(file())).value?.totals).toEqual({ input: 100, cached: 0, output: 10 });
    appendFileSync(file(), `${line.slice(30)}\n`);
    const later = measured(() => tail.read(file()));
    expect(later.value).toEqual({
      totals: { input: 200, cached: 50, output: 20 },
      model: 'gpt-5.4',
      subAgents: ['019af0aa-0000-7000-8000-00000000e5e5'],
    });
    // Only the bytes after the last complete line were read.
    expect(later.bytes).toBe(line.length + 1);
  });

  it('reads from a given byte on, and starts over for another byte or a file that shrank', () => {
    const tail = new CodexRolloutTail();
    writeFileSync(file(), jsonl([tokenCount(100, 0, 10)]));
    const base = Buffer.byteLength(jsonl([tokenCount(100, 0, 10)]));
    // Nothing after the byte yet.
    expect(tail.read(file(), base)).toEqual({ subAgents: [] });
    appendFileSync(file(), jsonl([tokenCount(150, 0, 15)]));
    expect(tail.read(file(), base)?.totals).toEqual({ input: 150, cached: 0, output: 15 });
    // From the start: everything, the earlier line included.
    expect(tail.read(file(), 0)?.totals).toEqual({ input: 150, cached: 0, output: 15 });
    // A new, smaller file in its place is read from its start.
    writeFileSync(file(), jsonl([tokenCount(7, 0, 1)]));
    expect(tail.read(file(), 0)?.totals).toEqual({ input: 7, cached: 0, output: 1 });
    expect(tail.read(join(day, 'missing.jsonl'))).toBeUndefined();
  });

  it('reads a rollout longer than one reading holds, a line longer than that included', () => {
    const id = '019af0aa-0000-7000-8000-00000000f1f1';
    const first = jsonl([
      { type: 'turn_context', payload: { model: 'gpt-5.4' } },
      { type: 'response_item', item: { type: 'SubAgentActivity', agent_thread_id: id } },
      tokenCount(100, 0, 10),
    ]);
    writeFileSync(file(), first + jsonl([filler(40 * 1024 * 1024), { payload: { model_context_window: 300 } }]));
    expect(new CodexRolloutTail().read(file())).toEqual({
      totals: { input: 100, cached: 0, output: 10 },
      model: 'gpt-5.4',
      contextWindow: 300,
      subAgents: [id],
    });
    // The last total is far from the end.
    expect(rolloutTotals(file())).toEqual({ input: 100, cached: 0, output: 10 });
    expect(rolloutTotals(file(), Buffer.byteLength(first))).toEqual({ input: 100, cached: 0, output: 10 });
  });
});

describe('turnBaseTotals', () => {
  const file = () => join(day, 'rollout-2026-12-07T10-00-00-019af0aa-0000-7000-8000-0000000000d5.jsonl');
  const at = (ms: number, line: object) => ({ timestamp: new Date(ms).toISOString(), ...line });
  const started = { type: 'event_msg', payload: { type: 'task_started' } };

  it("takes the total before the turn, or its first total less that request's, however long the turn is", () => {
    writeFileSync(
      file(),
      jsonl([
        at(1000, started),
        at(1000, tokenCount(100, 0, 10)),
        at(5000, started),
        at(5001, tokenCount(150, 0, 15)),
      ]) + jsonl([filler(300_000)]),
    );
    expect(turnBaseTotals(file(), 5000)).toEqual({ input: 100, cached: 0, output: 10 });
    // No turn begun since: all of it is history.
    expect(turnBaseTotals(file(), 6000)).toEqual({ input: 150, cached: 0, output: 15 });
    const usage = { input_tokens: 30, cached_input_tokens: 0, output_tokens: 5 };
    const first = tokenCount(130, 0, 15) as { payload: { info: Record<string, unknown> } };
    first.payload.info.last_token_usage = usage;
    writeFileSync(file(), jsonl([at(5000, started), at(5001, first)]));
    expect(turnBaseTotals(file(), 5000)).toEqual({ input: 100, cached: 0, output: 10 });
  });
});

describe('PersistentCodexSession.liveSpend reads', () => {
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

  it("reads only what codex wrote since the last reading, and finds each thread's rollout once", async () => {
    const proc = heldProcess();
    mockSpawn.mockReturnValue(proc);
    const session = new PersistentCodexSession({
      name: 'reads',
      cwd: '/tmp',
      permissionMode: 'bypassPermissions',
      model: 'gpt-5.5',
    });
    await session.start();
    const sent = session.send('delegate the search', { waitForComplete: true });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());
    proc.stdout.push(`${JSON.stringify({ type: 'thread.started', thread_id: THREAD })}\n`);
    await vi.waitFor(() => expect(session.threadId).toBe(THREAD));

    writeFileSync(
      rolloutOf(THREAD),
      jsonl([
        { type: 'turn_context', payload: { model: 'gpt-5.5' } },
        filler(100_000),
        tokenCount(100_000, 40_000, 2_000, 1_000),
        { type: 'response_item', item: { type: 'SubAgentActivity', agent_thread_id: SUB } },
      ]),
    );
    writeFileSync(
      rolloutOf(SUB),
      jsonl([{ type: 'turn_context', payload: { model: 'gpt-5.4' } }, filler(200_000), tokenCount(200_000, 0, 10_000)]),
    );
    const main = usd('gpt-5.5', 100_000, 40_000, 2_000);
    const sub = usd('gpt-5.4', 200_000, 0, 10_000);
    expect(session.liveSpend()).toBeCloseTo(main + sub, 10);

    // The main thread goes on: the next reading reads that line, and lists no directory.
    const more = jsonl([tokenCount(150_000, 40_000, 5_000, 1_000)]);
    appendFileSync(rolloutOf(THREAD), more);
    const mainLater = usd('gpt-5.5', 150_000, 40_000, 5_000);
    const second = measured(() => session.liveSpend());
    expect(second.value).toBeCloseTo(mainLater + sub, 10);
    expect(second.bytes).toBe(Buffer.byteLength(more));
    expect(second.dirs).toBe(0);

    // The sub-agent goes on: only its new line is read.
    const subMore = jsonl([tokenCount(300_000, 0, 12_000)]);
    appendFileSync(rolloutOf(SUB), subMore);
    const subLater = usd('gpt-5.4', 300_000, 0, 12_000);
    const third = measured(() => session.liveSpend());
    expect(third.value).toBeCloseTo(mainLater + subLater, 10);
    expect(third.bytes).toBe(Buffer.byteLength(subMore));
    expect(third.dirs).toBe(0);

    // Nothing new: nothing read.
    const idle = measured(() => session.liveSpend());
    expect(idle.value).toBeCloseTo(mainLater + subLater, 10);
    expect(idle.bytes).toBe(0);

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
    expect(session.getCost().totalUsd).toBeCloseTo(mainLater + subLater, 10);

    // The next turn reads its own lines only: the sub-agent named in the last one is not this turn's.
    const proc2 = heldProcess();
    mockSpawn.mockReturnValue(proc2);
    const sent2 = session.send('go on', { waitForComplete: true });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));
    expect(session.liveSpend()).toBe(0);
    const turn2 = jsonl([tokenCount(180_000, 40_000, 6_000, 1_000)]);
    appendFileSync(rolloutOf(THREAD), turn2);
    const next = measured(() => session.liveSpend());
    expect(next.value).toBeCloseTo(usd('gpt-5.5', 30_000, 0, 1_000), 10);
    expect(next.bytes).toBe(Buffer.byteLength(turn2));
    proc2.stdout.push(null);
    proc2.emit('close', 0);
    await sent2.catch(() => undefined);
  });
});
