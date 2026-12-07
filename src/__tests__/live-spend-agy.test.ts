/**
 * agy's spend mid-turn (`PersistentAgySession.liveSpend`): the conversation's
 * own requests from the stream's steps, and the agents the turn started from
 * their transcripts, read as they grow (`AgyTranscriptTail`) and not counted
 * until the turn ends (`AgyMemberSpend.peek`). Stream shapes are agy 1.5.18's.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const mockSpawn = vi.fn();
vi.mock('../engine-spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../engine-spawn.js')>()),
  spawnEngine: (...args: unknown[]) => mockSpawn(...args),
  killEngineTree: vi.fn(),
}));

const { PersistentAgySession } = await import('../persistent-agy-session.js');
const { AgyMemberSpend, AgyTranscriptTail, agyTranscriptPath } = await import('../agy-transcripts.js');

const CONV = '7f861d2c-e074-4c04-a581-a648fa4d43c8';
const MEMBER = '74ec30b9-fd58-49ba-b6b0-6eb2b6674ce2';
const WORKER = '5bee73a6-0c13-4cc3-b0c6-422210c1f44b';

const request = (step_index: number, model: string, input: number, cache: number, output: number) => ({
  step_index,
  source: 'MODEL',
  type: 'PLANNER_RESPONSE',
  model,
  input_tokens: input,
  cache_read_tokens: cache,
  output_tokens: output,
});
const created = (step_index: number, id: string) => ({
  step_index,
  source: 'MODEL',
  type: 'GENERIC',
  content: `Created the following subagent:\n{\n  "conversationId": "${id}"\n}`,
});
const lines = (items: unknown[]) => items.map((l) => JSON.stringify(l)).join('\n') + '\n';

let home: string;
let brain: string;
let savedHome: string | undefined;

function writeTranscript(id: string, items: unknown[]): string {
  const file = agyTranscriptPath(id, brain);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines(items));
  return file;
}

beforeEach(() => {
  mockSpawn.mockReset();
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-live-'));
  brain = path.join(home, '.gemini', 'antigravity-cli', 'brain');
  savedHome = process.env.HOME;
  process.env.HOME = home;
});

afterEach(() => {
  process.env.HOME = savedHome;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('AgyTranscriptTail', () => {
  it('parses only what a transcript gained, and a line still being written once it is whole', () => {
    const file = writeTranscript(MEMBER, [request(1, 'gemini-3.8-flash-low', 100, 0, 10)]);
    const tail = new AgyTranscriptTail();
    expect(tail.read(file)?.requests.map((r) => r.step)).toEqual([1]);
    const torn = JSON.stringify(request(2, 'gemini-3.8-flash-low', 200, 0, 20));
    fs.appendFileSync(file, torn.slice(0, 30));
    expect(tail.read(file)?.requests.map((r) => r.step)).toEqual([1]);
    fs.appendFileSync(file, `${torn.slice(30)}\n${JSON.stringify(created(3, WORKER))}\n`);
    const t = tail.read(file);
    expect(t?.requests.map((r) => r.step)).toEqual([1, 2]);
    expect(t?.members).toEqual([WORKER]);
  });

  it('reads a replaced, shorter file from its start, and nothing for a missing one', () => {
    const file = writeTranscript(MEMBER, [request(1, 'm', 1, 0, 1), request(2, 'm', 1, 0, 1)]);
    const tail = new AgyTranscriptTail();
    expect(tail.read(file)?.requests).toHaveLength(2);
    fs.writeFileSync(file, lines([request(7, 'm', 1, 0, 1)]));
    expect(tail.read(file)?.requests.map((r) => r.step)).toEqual([7]);
    expect(tail.read(path.join(home, 'nope.jsonl'))).toBeUndefined();
  });
});

describe('AgyMemberSpend.peek', () => {
  it('sees what collect will count, and counts none of it', () => {
    writeTranscript(CONV, [request(1, 'gemini-3.8-flash-low', 30_000, 0, 300), created(2, MEMBER)]);
    writeTranscript(MEMBER, [request(1, 'gemini-4-hydrogen-tiered-high', 100, 1_000, 10), created(2, WORKER)]);
    writeTranscript(WORKER, [request(1, 'gemini-3.8-flash-low', 200, 2_000, 20)]);
    const spend = new AgyMemberSpend('gemini-3.8-flash');
    const tail = new AgyTranscriptTail();
    const peeked = spend.peek(CONV, [], tail, brain);
    expect(peeked).toMatchObject({ conversations: 2, tokensIn: 300, cachedTokens: 3_000, tokensOut: 30 });
    expect(spend.peek(CONV, [], tail, brain)).toEqual(peeked);
    expect(spend.members).toEqual([]);
    const collected = spend.collect(CONV, [], brain);
    expect(collected).toEqual(peeked);
    // Counted now: only a later request is the next turn's.
    expect(spend.peek(CONV, [], tail, brain)).toMatchObject({ conversations: 0, costUsd: 0 });
    fs.appendFileSync(agyTranscriptPath(WORKER, brain), lines([request(3, 'gemini-3.8-flash-low', 50, 0, 5)]));
    expect(spend.peek(CONV, [], tail, brain)).toMatchObject({ conversations: 1, tokensIn: 50, tokensOut: 5 });
  });
});

describe('PersistentAgySession.liveSpend', () => {
  function heldProcess() {
    const proc = new EventEmitter() as EventEmitter & {
      stdout: Readable;
      stderr: EventEmitter;
      kill: ReturnType<typeof vi.fn>;
      pid: number;
      exitCode: null;
    };
    proc.stdout = new Readable({ read() {} });
    proc.stderr = new EventEmitter();
    proc.kill = vi.fn();
    // A pid no process can have: stopping the session signals the pid's process group on this machine.
    proc.pid = 2_147_483_647;
    proc.exitCode = null;
    return proc;
  }
  const step = (index: number, type: string, extra: Record<string, unknown> = {}) => ({
    event: 'step_update',
    step_update: { conversation_id: CONV, step_index: index, state: 'DONE', step_type: type, ...extra },
  });

  it("adds the agents' spend to the turn's own as their transcripts grow, and leaves it for the turn's end to count", async () => {
    const coordinator = writeTranscript(MEMBER, [
      request(1, 'gemini-4-hydrogen-tiered-high', 1_000_000, 0, 0),
      created(2, WORKER),
    ]);
    writeTranscript(WORKER, [request(1, 'gemini-3.8-flash-low', 1_000_000, 0, 0)]);
    const proc = heldProcess();
    mockSpawn.mockReturnValue(proc);
    const s = new PersistentAgySession({
      name: 't',
      cwd: os.tmpdir(),
      model: 'gemini-3.8-flash',
      resumeSessionId: CONV,
    } as never);
    await s.start();
    expect(s.liveSpend()).toBeUndefined();

    const sent = s.send('build it with a team', { waitForComplete: true }) as Promise<{
      event: Record<string, unknown>;
    }>;
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());
    expect(s.liveSpend()).toBe(0);

    const usage = { input_tokens: 30_000, output_tokens: 300, cache_read_tokens: 0 };
    proc.stdout.push(
      `${JSON.stringify({ event: 'init', conversation_id: CONV, init: { model: 'gemini-3.8-flash' } })}\n`,
    );
    proc.stdout.push(`${JSON.stringify(step(1, 'agent_response', { usage }))}\n`);
    proc.stdout.push(
      `${JSON.stringify(
        step(2, 'subagent', {
          tool_name: 'invoke_subagent',
          subagent_info: { subagents: [{ conversation_id: MEMBER, log_uri: `file://${coordinator}` }] },
        }),
      )}\n`,
    );
    // The parent's 30K + 300 at Flash; 1M at Hydrogen's $1.5; 1M at Flash's $0.75.
    const own = 0.0225 + 0.001125;
    await vi.waitFor(() => expect(s.liveSpend()).toBeCloseTo(own + 1.5 + 0.75, 6));

    // A worker still at it: its next request counts on the next reading.
    fs.appendFileSync(agyTranscriptPath(WORKER, brain), lines([request(3, 'gemini-3.8-flash-low', 500_000, 0, 0)]));
    expect(s.liveSpend()).toBeCloseTo(own + 1.5 + 0.75 + 0.375, 6);

    proc.stdout.push(
      `${JSON.stringify({
        event: 'result',
        result: { conversation_id: CONV, status: 'SUCCESS', response: 'Team done', num_turns: 1, usage },
      })}\n`,
    );
    proc.stdout.push(null);
    proc.emit('close', 0);
    const r = await sent;
    expect(s.liveSpend()).toBeUndefined();
    // Nothing the readings saw was taken from the turn's own count.
    expect(r.event.member_usage).toMatchObject({ conversations: 2, tokensIn: 2_500_000 });
    // getStats() rounds to four places.
    expect(s.getStats().costUsd).toBeCloseTo(own + 1.5 + 0.75 + 0.375, 4);
  });
});
