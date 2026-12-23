/**
 * A persistent custom engine speaks claude's stream-json, where every tool_use
 * block arrives twice: on `content_block_start` with an empty input, then as an
 * `assistant` event with the same id and the full input.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { SESSION_EVENT } from '../constants.js';
import type { CustomEngineConfig, ISession, SessionConfig } from '../types.js';

const mockSpawn = vi.fn();
const mockKillTree = vi.fn();
vi.mock('../engine-spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../engine-spawn.js')>()),
  spawnEngine: (...args: unknown[]) => mockSpawn(...args),
  killEngineTree: (...args: unknown[]) => mockKillTree(...args),
}));

const { PersistentCustomSession } = await import('../persistent-custom-session.js');
const { PLAN_INSTRUCTION, withPlanInstruction } = await import('../capability-fallbacks.js');

describe('PersistentCustomSession tool events', () => {
  it('lets the engine spawner choose detachment for a persistent custom CLI', async () => {
    const proc = createMockProc();
    mockSpawn.mockReturnValueOnce(proc);
    const session = new PersistentCustomSession({
      name: 'custom-startup',
      cwd: process.cwd(),
      customEngine: { name: 'stream-json-cli', bin: 'node', persistent: true, args: {} },
    });
    const started = session.start();
    proc.stdout.push(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }) + '\n');
    await started;

    expect(mockSpawn.mock.lastCall?.[2]).not.toHaveProperty('detached');
  });

  it('counts the turn a send timed out on as running until its result comes', async () => {
    const proc = createMockProc();
    mockSpawn.mockReturnValueOnce(proc);
    const session = new PersistentCustomSession({
      name: 'custom-timeout',
      cwd: process.cwd(),
      customEngine: { name: 'stream-json-cli', bin: 'node', persistent: true, args: {} },
    });
    const started = session.start();
    proc.stdout.push(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }) + '\n');
    await started;
    expect(session.turnRunning).toBe(false);
    await expect(session.send('go', { waitForComplete: true, timeout: 20 })).rejects.toThrow(/Timeout/);
    expect(session.isBusy).toBe(false);
    expect(session.turnRunning).toBe(true);
    proc.stdout.push(JSON.stringify({ type: 'result', result: 'late' }) + '\n');
    await vi.waitFor(() => expect(session.turnRunning).toBe(false));
    // A CLI that dies has no turn left.
    await expect(session.send('go', { waitForComplete: true, timeout: 20 })).rejects.toThrow(/Timeout/);
    expect(session.turnRunning).toBe(true);
    proc.emit('close', 1);
    expect(session.turnRunning).toBe(false);
  });

  it('reports each tool call once, with its input', () => {
    const session = new PersistentCustomSession({
      name: 'custom-tools',
      cwd: process.cwd(),
      customEngine: { name: 'stream-json-cli', bin: 'node', persistent: true },
    });
    const seen: unknown[] = [];
    session.on(SESSION_EVENT.TOOL_USE, (e: unknown) => seen.push(e));
    const feed = (session as unknown as { _handlePersistentEvent(e: unknown): void })._handlePersistentEvent.bind(
      session,
    );

    for (const [id, command] of [
      ['toolu_1', 'echo one'],
      ['toolu_2', 'echo two'],
    ]) {
      feed({
        type: 'stream_event',
        event: { type: 'content_block_start', content_block: { type: 'tool_use', id, name: 'Bash', input: {} } },
      });
      feed({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
    }

    expect(session.getStats().toolCalls).toBe(2);
    expect(seen).toEqual([
      { tool: { name: 'Bash', input: { command: 'echo one' } } },
      { tool: { name: 'Bash', input: { command: 'echo two' } } },
    ]);
  });
});

describe('PersistentCustomSession onContextHigh', () => {
  /** Each turn is the prompts of its requests; the result reports their sum, as claude's does. */
  const run = (config: Partial<SessionConfig>, customEngine: Partial<CustomEngineConfig>, turns: number[][]) => {
    const session = new PersistentCustomSession({
      name: 'custom-context',
      cwd: process.cwd(),
      permissionMode: 'acceptEdits',
      ...config,
      customEngine: { name: 'stream-json-cli', bin: 'node', persistent: true, args: {}, ...customEngine },
    });
    const fired: unknown[] = [];
    session.on('hook:onContextHigh', (d: unknown) => fired.push(d));
    const feed = (session as unknown as { _handlePersistentEvent(e: unknown): void })._handlePersistentEvent.bind(
      session,
    );
    for (const requests of turns) {
      for (const prompt of requests) {
        feed({
          type: 'assistant',
          message: { content: [], usage: { input_tokens: 2, cache_read_input_tokens: prompt - 2 } },
        });
      }
      const sum = requests.reduce((a, b) => a + b, 0);
      feed({
        type: 'result',
        usage: { input_tokens: 2 * requests.length, cache_read_input_tokens: sum - 2 * requests.length },
      });
    }
    return fired;
  };

  it("fires once at 70% of the engine's configured context window", () => {
    expect(run({}, { contextWindow: 400_000 }, [[100_000], [290_000], [300_000]])).toEqual([
      { tokensUsed: 290_000, threshold: 280_000 },
    ]);
  });

  it("measures the context as the last request's prompt, not the session's or the turn's summed tokens", () => {
    // Prompts that grow by the replayed history: 30% of the window, though the session has billed 333k input tokens.
    expect(run({}, { contextWindow: 400_000 }, [[100_000], [110_000], [120_000]])).toEqual([]);
    // A turn of three tool rounds: the result's 450k is their sum; the context is the last one's 160k.
    expect(run({}, { contextWindow: 400_000 }, [[140_000, 150_000, 160_000]])).toEqual([]);
  });

  it("leaves out a subagent's requests, and takes the result's prompt when no request reported usage", () => {
    const session = new PersistentCustomSession({
      name: 'custom-context',
      cwd: process.cwd(),
      customEngine: { name: 'stream-json-cli', bin: 'node', persistent: true, args: {}, contextWindow: 400_000 },
    });
    const fired: unknown[] = [];
    session.on('hook:onContextHigh', (d: unknown) => fired.push(d));
    const feed = (session as unknown as { _handlePersistentEvent(e: unknown): void })._handlePersistentEvent.bind(
      session,
    );
    feed({ type: 'assistant', message: { content: [], usage: { input_tokens: 50_000 } } });
    feed({
      type: 'assistant',
      parent_tool_use_id: 'toolu_1',
      message: { content: [], usage: { input_tokens: 300_000 } },
    });
    feed({ type: 'result', usage: { input_tokens: 350_000 } });
    expect(fired).toEqual([]);
    feed({ type: 'result', usage: { input_tokens: 10_000, cache_read_input_tokens: 280_000 } });
    expect(fired).toEqual([{ tokensUsed: 290_000, threshold: 280_000 }]);
  });

  it("takes the registry's window for the session's model", () => {
    expect(run({ model: 'claude-sonnet-5-5' }, {}, [[500_000]])).toEqual([]);
    expect(run({ model: 'claude-sonnet-5-5' }, {}, [[710_000]])).toEqual([{ tokensUsed: 710_000, threshold: 700_000 }]);
  });

  it('falls back to 140k tokens when the window is not known', () => {
    expect(run({}, {}, [[150_000]])).toEqual([{ tokensUsed: 150_000, threshold: 140_000 }]);
  });
});

function createMockProc() {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: Readable;
    stderr: Readable;
    stdin: {
      writable: boolean;
      write: (s: string, cb?: (e?: Error) => void) => boolean;
      end: () => void;
      on: () => void;
    };
    written: string[];
    kill: ReturnType<typeof vi.fn>;
    unref: () => void;
    pid: number;
    exitCode: number | null;
    killed: boolean;
  };
  proc.stdout = new Readable({ read() {} });
  proc.stderr = new Readable({ read() {} });
  proc.written = [];
  proc.stdin = {
    writable: true,
    on() {},
    write(s: string, cb?: (e?: Error) => void) {
      proc.written.push(s);
      cb?.();
      return true;
    },
    end: () => undefined,
  };
  proc.kill = vi.fn();
  proc.unref = () => undefined;
  // A pid no process can have: stopping the session signals the pid's process group on this machine.
  proc.pid = 2_147_483_647;
  proc.exitCode = null;
  proc.killed = false;
  return proc;
}

// The charter of a council seat travels in `appendSystemPrompt`, so a custom
// engine has to deliver it whichever mode it runs in: through the configured
// flag, or else at the top of the first message of each conversation.
describe('PersistentCustomSession — appendSystemPrompt', () => {
  beforeEach(() => mockSpawn.mockReset());

  const oneShot = (args: CustomEngineConfig['args']): CustomEngineConfig => ({ name: 'one-shot-cli', bin: 'x', args });

  async function runOneShot(engine: CustomEngineConfig, message: string): Promise<string[]> {
    const proc = createMockProc();
    mockSpawn.mockReturnValueOnce(proc);
    const session = new PersistentCustomSession({
      name: 'seat',
      cwd: process.cwd(),
      customEngine: engine,
      appendSystemPrompt: 'SEAT RULES',
    });
    await session.start();
    const turn = session.send(message, { waitForComplete: true });
    setTimeout(() => {
      proc.stdout.push('done\n');
      proc.stdout.push(null);
      setTimeout(() => proc.emit('close', 0), 5);
    }, 5);
    await turn;
    return mockSpawn.mock.calls.at(-1)![1] as string[];
  }

  it('one-shot: leads every message when the CLI has no flag for it', async () => {
    const engine = oneShot({ print: '-p' });
    expect(await runOneShot(engine, 'hi')).toEqual(['-p', 'SEAT RULES\n\n---\n\nhi']);
    // Nothing carries over between one-shot sends, so each one is a new conversation.
    expect(await runOneShot(engine, 'again')).toEqual(['-p', 'SEAT RULES\n\n---\n\nagain']);
  });

  it('one-shot: goes through the configured flag when there is one', async () => {
    const argv = await runOneShot(oneShot({ print: '-p', appendSystemPrompt: '--append-system-prompt' }), 'hi');
    expect(argv).toEqual(['-p', 'hi', '--append-system-prompt', 'SEAT RULES']);
  });

  it('persistent: leads the first message only when the CLI has no flag for it', async () => {
    const proc = createMockProc();
    mockSpawn.mockReturnValue(proc);
    const session = new PersistentCustomSession({
      name: 'seat',
      cwd: process.cwd(),
      customEngine: { name: 'stream-json-cli', bin: 'x', persistent: true, args: {} },
      appendSystemPrompt: 'SEAT RULES',
    });
    const started = session.start();
    proc.stdout.push(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }) + '\n');
    await started;
    await session.send('hi');
    await session.send('again');
    const texts = proc.written.map(
      (line) => (JSON.parse(line) as { message: { content: Array<{ text: string }> } }).message.content[0].text,
    );
    expect(texts).toEqual(['SEAT RULES\n\n---\n\nhi', 'again']);
  });
});

// A persistent custom engine has no plan mode: SessionManager asks for a plan in
// the message, and a caller of the wrapper that passes `plan` gets the same.
describe('PersistentCustomSession — plan', () => {
  beforeEach(() => mockSpawn.mockReset());

  it('asks for a plan once, whether the message already asks for one or the send passes plan', async () => {
    const proc = createMockProc();
    mockSpawn.mockReturnValue(proc);
    const session = new PersistentCustomSession({
      name: 'planner',
      cwd: process.cwd(),
      customEngine: { name: 'stream-json-cli', bin: 'x', persistent: true, args: {} },
    });
    const started = session.start();
    proc.stdout.push(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }) + '\n');
    await started;
    // The session manager reads it off the ISession: none here, so it asks for the plan in the message.
    expect((session as ISession).planPerSend).toBeFalsy();
    await session.send(withPlanInstruction('hi'), { plan: true });
    await session.send('again', { plan: true });
    const texts = proc.written.map(
      (line) => (JSON.parse(line) as { message: { content: Array<{ text: string }> } }).message.content[0].text,
    );
    expect(texts).toEqual([`${PLAN_INSTRUCTION}\n\nhi`, `${PLAN_INSTRUCTION}\n\nagain`]);
  });

  it('has no side question of clawo’s when its config maps no read-only mode, once started', async () => {
    const make = (args: Record<string, string>, permissionModes?: Record<string, string>) =>
      new PersistentCustomSession({
        name: 'c',
        cwd: process.cwd(),
        customEngine: { name: 'one-shot-cli', bin: 'x', args, ...(permissionModes ? { permissionModes } : {}) },
      });
    const plain = make({});
    // The capability listing's probe is never started: it names no config of the user's.
    expect(plain.asideUnavailable).toBeUndefined();
    await plain.start();
    expect(plain.asideUnavailable).toMatch(/session_aside is not supported on custom engine 'one-shot-cli'/);
    const mapped = make({ permissionMode: '--mode' }, { plan: 'read' });
    await mapped.start();
    expect(mapped.asideUnavailable).toBeUndefined();
  });
});

// A plain kill ends only the direct child: under a launcher, or behind a
// Windows `.cmd` shim, the CLI itself would outlive its turn.
describe('PersistentCustomSession — one-shot cleanup', () => {
  beforeEach(() => {
    mockSpawn.mockReset();
    mockKillTree.mockReset();
  });

  const engine: CustomEngineConfig = { name: 'one-shot-cli', bin: 'x', args: { print: '-p' } };

  it('ends the whole process tree when a turn times out', async () => {
    const proc = createMockProc();
    mockSpawn.mockReturnValue(proc);
    const session = new PersistentCustomSession({ name: 'c', cwd: process.cwd(), customEngine: engine });
    await session.start();
    await expect(session.send('hi', { waitForComplete: true, timeout: 10 })).rejects.toThrow(
      /Timeout waiting for one-shot-cli/,
    );
    expect(mockKillTree).toHaveBeenCalledWith(proc);
    expect(proc.kill).not.toHaveBeenCalled();
  });

  it('ends the whole process tree when stopped mid-turn', async () => {
    const proc = createMockProc();
    mockSpawn.mockReturnValue(proc);
    const session = new PersistentCustomSession({ name: 'c', cwd: process.cwd(), customEngine: engine });
    await session.start();
    void session.send('hi', { waitForComplete: true }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 5));
    session.stop();
    expect(mockKillTree).toHaveBeenCalledWith(proc);
    expect(proc.kill).not.toHaveBeenCalled();
  });
});

// A read-only custom session runs the CLI's plan value: the permission mode it
// was given (acceptEdits by default) may map to a writing one.
describe('PersistentCustomSession — read-only', () => {
  beforeEach(() => mockSpawn.mockReset());

  const engine = (over: Partial<CustomEngineConfig> = {}): CustomEngineConfig => ({
    name: 'modes-cli',
    bin: 'x',
    args: { print: '-p', permissionMode: '--mode', skipPermissions: '--yolo' },
    permissionModes: { acceptEdits: 'edit', bypassPermissions: 'yolo', plan: 'read-only' },
    ...over,
  });

  async function oneShotArgv(config: Partial<SessionConfig>): Promise<string[]> {
    const proc = createMockProc();
    mockSpawn.mockReturnValueOnce(proc);
    const session = new PersistentCustomSession({ name: 'ro', cwd: process.cwd(), ...config });
    await session.start();
    const turn = session.send('hi', { waitForComplete: true });
    setTimeout(() => {
      proc.stdout.push(null);
      setTimeout(() => proc.emit('close', 0), 5);
    }, 5);
    await turn;
    return mockSpawn.mock.calls.at(-1)![1] as string[];
  }

  it('one-shot: passes the plan value whatever the permission mode, and no skip flag', async () => {
    for (const permissionMode of [undefined, 'acceptEdits', 'bypassPermissions', 'default'] as const) {
      const argv = await oneShotArgv({
        customEngine: engine(),
        sandboxMode: 'read-only',
        permissionMode,
        dangerouslySkipPermissions: true,
      });
      expect(argv, String(permissionMode)).toEqual(['-p', 'hi', '--mode', 'read-only']);
    }
    // Without sandboxMode the session's own mode goes through as before.
    expect(await oneShotArgv({ customEngine: engine(), permissionMode: 'acceptEdits' })).toEqual([
      '-p',
      'hi',
      '--mode',
      'edit',
    ]);
  });

  it('persistent: starts the CLI with the plan value', async () => {
    const proc = createMockProc();
    mockSpawn.mockReturnValue(proc);
    const session = new PersistentCustomSession({
      name: 'ro',
      cwd: process.cwd(),
      customEngine: engine({ persistent: true }),
      sandboxMode: 'read-only',
      dangerouslySkipPermissions: true,
    });
    const started = session.start();
    proc.stdout.push(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }) + '\n');
    await started;
    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(argv).toEqual(['-p', '--mode', 'read-only']);
  });

  it('refuses a config that maps no plan value, even when it maps the session’s own mode', async () => {
    const noPlan = engine({ permissionModes: { acceptEdits: 'edit' } });
    const persistent = new PersistentCustomSession({
      name: 'ro',
      cwd: process.cwd(),
      customEngine: { ...noPlan, persistent: true },
      sandboxMode: 'read-only',
      permissionMode: 'acceptEdits',
    });
    await expect(persistent.start()).rejects.toThrow(/cannot honor sandboxMode 'read-only'.*permissionModes\.plan/);
    const oneShot = new PersistentCustomSession({
      name: 'ro',
      cwd: process.cwd(),
      customEngine: noPlan,
      sandboxMode: 'read-only',
    });
    await oneShot.start();
    await expect(oneShot.send('hi', { waitForComplete: true })).rejects.toThrow(/permissionModes\.plan/);
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});

// One-shot CLIs in the pi-coding-agent / Step Code JSONL format emit `session`,
// `message_end` (with assistant content and token usage) and `tool_execution_*`,
// and continue the conversation when `--resume` is mapped.
describe('PersistentCustomSession — one-shot session JSONL and resume', () => {
  beforeEach(() => mockSpawn.mockReset());

  const stepLike: CustomEngineConfig = {
    name: 'step-code',
    bin: 'step',
    args: { print: '-p', outputFormat: '--mode', outputFormatValue: 'json', resume: '--resume' },
  };

  it('captures session id, text, tool counts and token usage, and resumes on the next send', async () => {
    const proc1 = createMockProc();
    const proc2 = createMockProc();
    mockSpawn.mockReturnValueOnce(proc1).mockReturnValueOnce(proc2);

    const session = new PersistentCustomSession({
      name: 's',
      cwd: process.cwd(),
      customEngine: stepLike,
      appendSystemPrompt: 'RULES',
    });
    await session.start();

    const turn1 = session.send('first', { waitForComplete: true });
    setTimeout(() => {
      proc1.stdout.push(JSON.stringify({ type: 'session', id: 'sess-real-1' }) + '\n');
      proc1.stdout.push(
        JSON.stringify({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'write_file' }) + '\n',
      );
      proc1.stdout.push(JSON.stringify({ type: 'tool_execution_end', toolCallId: 't1', isError: false }) + '\n');
      proc1.stdout.push(JSON.stringify({ type: 'tool_execution_start', toolCallId: 't2', toolName: 'bash' }) + '\n');
      proc1.stdout.push(JSON.stringify({ type: 'tool_execution_end', toolCallId: 't2', isError: true }) + '\n');
      proc1.stdout.push(
        JSON.stringify({
          type: 'message_end',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'OK' }],
            usage: { input: 10, output: 5, cacheRead: 200, cacheWrite: 30 },
          },
        }) + '\n',
      );
      proc1.stdout.push(null);
      setTimeout(() => proc1.emit('close', 0), 5);
    }, 5);
    const r1 = await turn1;
    expect(r1.text).toBe('OK');
    expect(session.sessionId).toBe('sess-real-1');
    expect(session.getStats()).toMatchObject({
      // The whole prompt, as on the other engines: input, cached reads and cache writes.
      tokensIn: 240,
      tokensOut: 5,
      cachedTokens: 200,
      toolCalls: 2,
      toolErrors: 1,
      tokensEstimated: false,
    });
    // Turn 1 never passes the synthetic local id to `--resume`, and prepends appendSystemPrompt.
    expect(mockSpawn.mock.calls[0][1]).toEqual(['-p', 'RULES\n\n---\n\nfirst', '--mode', 'json']);

    const turn2 = session.send('second', { waitForComplete: true });
    setTimeout(() => {
      proc2.stdout.push(
        JSON.stringify({
          type: 'message_end',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'REMEMBERED' }],
            usage: { input: 6, output: 4, cacheRead: 250, cacheWrite: 0 },
          },
        }) + '\n',
      );
      proc2.stdout.push(null);
      setTimeout(() => proc2.emit('close', 0), 5);
    }, 5);
    const r2 = await turn2;
    expect(r2.text).toBe('REMEMBERED');
    // Turn 2 resumes with the CLI's real session id and does not resend appendSystemPrompt.
    expect(mockSpawn.mock.calls[1][1]).toEqual(['-p', 'second', '--mode', 'json', '--resume', 'sess-real-1']);
  });

  /** One one-shot turn of `session` that emits `events` and exits 0. */
  async function turn(session: InstanceType<typeof PersistentCustomSession>, text: string, events: unknown[]) {
    const proc = createMockProc();
    mockSpawn.mockReturnValueOnce(proc);
    const sent = session.send(text, { waitForComplete: true });
    setTimeout(() => {
      for (const e of events) proc.stdout.push(JSON.stringify(e) + '\n');
      proc.stdout.push(null);
      setTimeout(() => proc.emit('close', 0), 5);
    }, 5);
    return sent;
  }
  const reply = (usage: Record<string, unknown>) => ({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage },
  });

  it('takes a cost the CLI priced itself, and prices only what it did not', async () => {
    const session = new PersistentCustomSession({
      name: 's',
      cwd: process.cwd(),
      customEngine: { ...stepLike, pricing: { input: 1, output: 10 } },
    });
    await session.start();
    await turn(session, 'a', [reply({ input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } })]);
    expect(session.getStats().costUsd).toBeCloseTo(0.5, 6);
    // A model the CLI has no price for reports 0: priced at the config's rate.
    await turn(session, 'b', [reply({ input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } })]);
    expect(session.getStats().costUsd).toBeCloseTo(1.5, 6);
  });

  it("measures the context as the last request's prompt over the window, and fires onContextHigh once", async () => {
    const session = new PersistentCustomSession({
      name: 's',
      cwd: process.cwd(),
      customEngine: { ...stepLike, contextWindow: 1000 },
    });
    await session.start();
    const high: unknown[] = [];
    session.on('hook:onContextHigh', (e: unknown) => high.push(e));
    await turn(session, 'a', [reply({ input: 50, output: 5, cacheRead: 100, cacheWrite: 0 })]);
    expect(session.getStats().contextPercent).toBe(15);
    expect(high).toEqual([]);
    await turn(session, 'b', [
      reply({ input: 10, output: 5, cacheRead: 300, cacheWrite: 0 }),
      reply({ input: 20, output: 5, cacheRead: 700, cacheWrite: 30 }),
    ]);
    expect(session.getStats().contextPercent).toBe(75);
    expect(high).toEqual([{ tokensUsed: 750, threshold: 700 }]);
    await turn(session, 'c', [reply({ input: 20, output: 5, cacheRead: 800, cacheWrite: 0 })]);
    expect(high).toHaveLength(1);
  });

  it('puts the instructions into the first send of a resumed conversation, and only that one', async () => {
    const session = new PersistentCustomSession({
      name: 's',
      cwd: process.cwd(),
      customEngine: stepLike,
      appendSystemPrompt: 'RULES',
      resumeSessionId: 'old-1',
    });
    await session.start();
    await turn(session, 'first', [reply({ input: 1, output: 1 })]);
    expect(mockSpawn.mock.calls[0][1]).toEqual(['-p', 'RULES\n\n---\n\nfirst', '--mode', 'json', '--resume', 'old-1']);
    await turn(session, 'second', [reply({ input: 1, output: 1 })]);
    expect(mockSpawn.mock.calls[1][1]).toEqual(['-p', 'second', '--mode', 'json', '--resume', 'old-1']);
  });

  it('passes the effort through effortValues, and leaves out a level the map does not name', async () => {
    const config: CustomEngineConfig = {
      ...stepLike,
      args: { ...stepLike.args, effort: '--thinking' },
      effortValues: { high: 'high', ultra: 'max' },
    };
    for (const [effort, expected] of [
      ['ultra', ['--thinking', 'max']],
      ['high', ['--thinking', 'high']],
      ['low', []],
    ] as const) {
      mockSpawn.mockReset();
      const session = new PersistentCustomSession({ name: 's', cwd: process.cwd(), customEngine: config, effort });
      await session.start();
      await turn(session, 'go', [reply({ input: 1, output: 1 })]);
      const argv = mockSpawn.mock.calls[0][1] as string[];
      const at = argv.indexOf('--thinking');
      expect(at < 0 ? [] : argv.slice(at, at + 2)).toEqual(expected);
    }
  });

  it("reads ZCode's stream-json: the answer, the session to resume, tool calls, usage and the context", async () => {
    const zcode: CustomEngineConfig = {
      name: 'zcode',
      bin: 'zcode',
      contextWindow: 200_000,
      args: {
        print: '--prompt',
        outputFormat: '--output-format',
        outputFormatValue: 'stream-json',
        resume: '--resume',
      },
    };
    const session = new PersistentCustomSession({ name: 'z', cwd: process.cwd(), customEngine: zcode });
    await session.start();
    const ev = (type: string, payload: Record<string, unknown>) => ({ type, payload, sessionId: 'sess_1' });
    const uses: unknown[] = [];
    session.on(SESSION_EVENT.TOOL_USE, (e: unknown) => uses.push(e));
    const r = await turn(session, 'write it', [
      ev('model.streaming', { kind: 'text_delta', delta: 'Writing' }),
      ev('tool.updated', {
        kind: 'scheduled',
        toolCallId: 't1',
        toolName: 'Bash',
        input: { command: 'printf ORCA > note.txt' },
      }),
      ev('tool.updated', { kind: 'started', toolCallId: 't1', toolName: 'Bash' }),
      ev('tool.updated', { kind: 'result', toolCallId: 't1', result: { success: false, content: 'denied' } }),
      ev('tool.updated', { kind: 'batch', toolCallIds: ['t1'], successCount: 0, errorCount: 1 }),
      ev('session.updated', { usage: { inputTokens: 40_000, outputTokens: 20, cacheReadTokens: 30_000 } }),
      {
        type: 'result',
        sessionId: 'sess_1',
        response: 'DONE',
        usage: { inputTokens: 60_000, outputTokens: 50, cacheReadTokens: 30_000, cacheWriteTokens: 0 },
      },
    ]);
    expect(r.text).toBe('DONE');
    expect(session.sessionId).toBe('sess_1');
    expect(uses).toEqual([{ tool: { name: 'Bash', input: { command: 'printf ORCA > note.txt' } } }]);
    expect(session.getStats()).toMatchObject({
      toolCalls: 1,
      toolErrors: 1,
      tokensIn: 60_000,
      tokensOut: 50,
      cachedTokens: 30_000,
      contextPercent: 20,
    });
    await turn(session, 'again', [{ type: 'result', sessionId: 'sess_1', response: 'ok' }]);
    expect(mockSpawn.mock.calls.at(-1)![1]).toEqual([
      '--prompt',
      'again',
      '--output-format',
      'stream-json',
      '--resume',
      'sess_1',
    ]);
  });
});
