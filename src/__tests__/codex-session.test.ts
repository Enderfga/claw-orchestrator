/**
 * Unit tests for PersistentCodexSession
 *
 * Focused on flag construction — specifically the `jsonSchema` → `--output-schema`
 * wiring added for Codex 0.132+. Uses vitest mocks for child_process.spawn and a
 * real temp dir for the schema file (auto-cleaned on stop()).
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { readFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mockSpawn = vi.fn();
// `codex mcp list --json`, which a session with mcpServers runs at start: none configured unless a test says so.
const mockExec = vi.fn(async (..._args: unknown[]) => ({ stdout: '[]', stderr: '' }));
vi.mock('../engine-spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../engine-spawn.js')>()),
  spawnEngine: (...args: unknown[]) => mockSpawn(...args),
  execEngine: (...args: unknown[]) => mockExec(...args),
}));

const { PersistentCodexSession } = await import('../persistent-codex-session.js');
const { getModelPricing } = await import('../models.js');
const { lastTotals } = await import('../codex-rollout.js');

function createMockProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: Readable;
    stderr: EventEmitter;
    stdin: { written: string; on: ReturnType<typeof vi.fn>; end: (text?: string) => void };
    kill: ReturnType<typeof vi.fn>;
    pid: number;
    exitCode: null;
  };
  proc.stdout = new Readable({ read() {} });
  proc.stderr = new EventEmitter();
  proc.stdin = {
    written: '',
    on: vi.fn(),
    end(text?: string) {
      this.written += text ?? '';
    },
  };
  proc.kill = vi.fn();
  // A pid no process can have: stopping the session signals the pid's process group on this machine.
  proc.pid = 2_147_483_647;
  proc.exitCode = null;
  return proc;
}

function runTurn(proc: ReturnType<typeof createMockProcess>, threadId: string) {
  proc.stdout.push(JSON.stringify({ type: 'thread.started', thread_id: threadId }) + '\n');
  proc.stdout.push(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }) + '\n');
  proc.stdout.push(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }) + '\n');
  proc.stdout.push(null);
  proc.emit('close', 0);
}

async function tickUntil(done: () => boolean): Promise<void> {
  while (!done()) await new Promise((r) => setTimeout(r, 1));
}

// The session harvests codex's own context window and a resumed thread's token
// baseline from `$CODEX_HOME/sessions`. Point that at an empty temp dir so unit
// tests never walk the developer's real rollout history.
const codexHome = mkdtempSync(join(tmpdir(), 'clawo-codexhome-'));
const originalCodexHome = process.env.CODEX_HOME;

/** Where `writeRollout` puts a thread's rollout. */
function rolloutPath(threadId: string): string {
  return join(codexHome, 'sessions', '2026', '08', '15', `rollout-2026-08-15T20-10-40-${threadId}.jsonl`);
}

/** Write a rollout file where the session's lookup will find it. */
function writeRollout(threadId: string, lines: string[]): void {
  mkdirSync(join(codexHome, 'sessions', '2026', '08', '15'), { recursive: true });
  writeFileSync(rolloutPath(threadId), lines.map((l) => `${l}\n`).join(''));
}

/** Rollout lines as codex 0.172.0 writes them: a thread's running total, a sub-agent it started, the model of a turn. */
const rolloutTotal = (input: number, cached: number, output: number) =>
  JSON.stringify({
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
const subAgentStarted = (threadId: string) =>
  JSON.stringify({
    type: 'event_msg',
    payload: { type: 'item_completed', item: { type: 'SubAgentActivity', kind: 'started', agent_thread_id: threadId } },
  });
const turnModel = (model: string) => JSON.stringify({ type: 'turn_context', payload: { model } });

/** USD at a model's registry rates; Codex's `input` holds the cached reads. */
function usd(model: string, input: number, cached: number, output: number): number {
  const p = getModelPricing(model, 'gpt-5.5');
  return ((input - cached) * p.input + cached * (p.cached ?? 0) + output * p.output) / 1_000_000;
}

afterAll(() => {
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalCodexHome;
  rmSync(codexHome, { recursive: true, force: true });
});

describe('PersistentCodexSession', () => {
  let mockProc: ReturnType<typeof createMockProcess>;

  beforeEach(() => {
    process.env.CODEX_HOME = codexHome;
    mockProc = createMockProcess();
    mockSpawn.mockReset();
    mockSpawn.mockReturnValue(mockProc);
  });

  it('passes --output-schema with a temp file holding the jsonSchema', async () => {
    const schema = '{"type":"object","properties":{"answer":{"type":"string"}}}';
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', jsonSchema: schema });
    await session.start();

    const sendPromise = session.send('hi', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-1'), 10);
    await sendPromise;

    const spawnArgs = mockSpawn.mock.calls[0][1] as string[];
    const idx = spawnArgs.indexOf('--output-schema');
    expect(idx).toBeGreaterThanOrEqual(0);
    const schemaPath = spawnArgs[idx + 1];
    expect(existsSync(schemaPath)).toBe(true);
    expect(readFileSync(schemaPath, 'utf8')).toBe(schema);

    // stop() removes the temp file.
    session.stop();
    expect(existsSync(schemaPath)).toBe(false);
  });

  it('redacts secrets from stderr in its log lines and in the error a failed turn rejects with', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
    const logs: string[] = [];
    session.on('log', (line: string) => logs.push(line));
    await session.start();

    const sendPromise = session.send('hi', { waitForComplete: true });
    setTimeout(() => {
      mockProc.stderr.emit('data', Buffer.from('auth failed: OPENAI_API_KEY=sk-live-0123456789abcdef\n'));
      mockProc.stdout.push(null);
      mockProc.emit('close', 1);
    }, 10);
    const err = await sendPromise.then(
      () => undefined,
      (e: Error) => e,
    );

    expect(logs.join('')).toContain('OPENAI_API_KEY=***');
    expect(logs.join('')).not.toContain('0123456789abcdef');
    expect(err?.message ?? '').not.toContain('0123456789abcdef');
  });

  it('omits --output-schema when no jsonSchema is configured', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
    await session.start();

    const sendPromise = session.send('hi', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-2'), 10);
    await sendPromise;

    const spawnArgs = mockSpawn.mock.calls[0][1] as string[];
    expect(spawnArgs).not.toContain('--output-schema');
  });

  // `codex exec` has no system-prompt flag, so `appendSystemPrompt` used to be
  // dropped without a word — including the whole charter of every council seat
  // on this engine. It now leads the first message of a thread, and only that
  // one: a resumed thread already carries it.
  it('puts appendSystemPrompt at the top of the first message of a new thread only', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', appendSystemPrompt: 'SEAT RULES' });
    await session.start();

    const first = session.send('hi', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-7'), 10);
    await first;
    expect((mockSpawn.mock.calls[0][1] as string[]).at(-1)).toBe('-');
    expect(mockProc.stdin.written).toBe('SEAT RULES\n\n---\n\nhi');

    const secondProc = createMockProcess();
    mockSpawn.mockReturnValueOnce(secondProc);
    const second = session.send('again', { waitForComplete: true });
    setTimeout(() => runTurn(secondProc, 'thread-7'), 10);
    await second;
    const secondArgs = mockSpawn.mock.calls[1][1] as string[];
    expect(secondArgs.slice(0, 3)).toEqual(['exec', 'resume', 'thread-7']);
    expect(secondArgs.at(-1)).toBe('-');
    expect(secondProc.stdin.written).toBe('again');
  });

  // Measured on 0.172.0: `-c mcp_servers.<name>.…` loads the server for the run,
  // and without an approval mode its tool fails "requires approval, but approval
  // policy is never".
  it('passes mcpServers as -c overrides on every turn, before codexConfig, and to its short-lived app-server', async () => {
    const session = new PersistentCodexSession({
      name: 'test',
      cwd: '/tmp',
      mcpServers: { probe: { command: 'node', args: ['s.mjs'] } },
      codexConfig: { 'mcp_servers.probe.startup_timeout_sec': 30 },
    });
    await session.start();
    const expected = [
      '-c',
      'mcp_servers.probe.command="node"',
      '-c',
      'mcp_servers.probe.args=["s.mjs"]',
      '-c',
      'mcp_servers.probe.default_tools_approval_mode="approve"',
      '-c',
      'mcp_servers.probe.startup_timeout_sec=30',
    ];
    const contains = (args: string[]) => {
      const at = args.indexOf(expected[1]) - 1;
      return at >= 0 && expected.every((v, i) => args[at + i] === v);
    };

    const first = session.send('hi', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-mcp'), 10);
    await first;
    expect(contains(mockSpawn.mock.calls[0][1] as string[])).toBe(true);

    const secondProc = createMockProcess();
    mockSpawn.mockReturnValueOnce(secondProc);
    const second = session.send('again', { waitForComplete: true });
    setTimeout(() => runTurn(secondProc, 'thread-mcp'), 10);
    await second;
    const resumed = mockSpawn.mock.calls[1][1] as string[];
    expect(resumed.slice(0, 3)).toEqual(['exec', 'resume', 'thread-mcp']);
    expect(contains(resumed)).toBe(true);
    expect(contains(session.codexClientOptions().args)).toBe(true);
    session.stop();
  });

  // Measured on 0.172.0: `-c mcp_servers.docs.url=…` over a `[mcp_servers.docs]` of config.toml
  // keeps that table's bearer_token_env_var, env, enabled and enabled_tools.
  it('refuses, before any turn, an MCP server named like one of Codex’s own configuration', async () => {
    mockExec.mockResolvedValueOnce({ stdout: JSON.stringify([{ name: 'docs' }]), stderr: '' });
    const session = new PersistentCodexSession({
      name: 'test',
      cwd: '/tmp',
      codexProfile: 'work',
      mcpServers: { docs: { url: 'https://mcp.example.com/mcp' } },
    });
    await expect(session.start()).rejects.toThrow(
      /mcpServers\.docs: Codex's own configuration has an MCP server named docs/,
    );
    expect(mockExec).toHaveBeenLastCalledWith(
      'codex',
      ['--profile', 'work', 'mcp', 'list', '--json'],
      expect.objectContaining({ cwd: '/tmp' }),
    );
    expect(mockSpawn).not.toHaveBeenCalled();
    session.stop();
  });

  it('approves only the read-only tools of mcpServers on a read-only session', async () => {
    const session = new PersistentCodexSession({
      name: 'test',
      cwd: '/tmp',
      sandboxMode: 'read-only',
      mcpServers: { probe: { url: 'http://127.0.0.1:9/mcp' } },
    });
    await session.start();
    const p = session.send('hi', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-ro'), 10);
    await p;
    const args = mockSpawn.mock.calls[0][1] as string[];
    expect(args).toContain('mcp_servers.probe.url="http://127.0.0.1:9/mcp"');
    expect(args).toContain('mcp_servers.probe.default_tools_approval_mode="writes"');
    expect(args).not.toContain('mcp_servers.probe.default_tools_approval_mode="approve"');
    session.stop();
  });

  // On Windows `codex` is an npm .cmd shim run through cmd.exe, which cuts an
  // argument at its first newline and mis-splits an unbalanced quote. The
  // prompt therefore never travels on argv.
  it('sends the prompt on stdin, never on argv', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
    await session.start();
    const prompt = 'line one says "hi\nline two';

    const p = session.send(prompt, { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-stdin'), 10);
    await p;

    const args = mockSpawn.mock.calls[0][1] as string[];
    expect(args.at(-1)).toBe('-');
    expect(args.some((a) => a.includes('line one'))).toBe(false);
    expect(mockProc.stdin.written).toBe(prompt);
  });

  it('does not repeat appendSystemPrompt when the session resumes an existing thread', async () => {
    const session = new PersistentCodexSession({
      name: 'test',
      cwd: '/tmp',
      appendSystemPrompt: 'SEAT RULES',
      resumeSessionId: '019c6dcb-93ad-7dc1-b531-418d213b8761',
    });
    await session.start();

    const sendPromise = session.send('continue', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, '019c6dcb-93ad-7dc1-b531-418d213b8761'), 10);
    await sendPromise;
    expect(mockProc.stdin.written).toBe('continue');
  });

  it('starts with exec resume when resumeSessionId contains a Codex thread ID', async () => {
    const session = new PersistentCodexSession({
      name: 'test',
      cwd: '/tmp',
      resumeSessionId: '019c6dcb-93ad-7dc1-b531-418d213b8761',
    });
    await session.start();

    const sendPromise = session.send('continue', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, '019c6dcb-93ad-7dc1-b531-418d213b8761'), 10);
    await sendPromise;

    const spawnArgs = mockSpawn.mock.calls[0][1] as string[];
    expect(spawnArgs.slice(0, 3)).toEqual(['exec', 'resume', '019c6dcb-93ad-7dc1-b531-418d213b8761']);
  });

  // Regression guard: `codex exec resume` rejects --sandbox, and the resumed
  // thread does NOT inherit the first turn's sandbox policy — verified against
  // codex 0.146.0, where a read-only session wrote to disk on its second turn.
  // The mode has to be restated as a `-c` override on every resume, or a
  // read-only session silently becomes writable after turn 1.
  it('restates the sandbox mode as a -c override on resume', async () => {
    const session = new PersistentCodexSession({
      name: 'test',
      cwd: '/tmp',
      sandboxMode: 'read-only',
    });
    await session.start();

    const p1 = session.send('first', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-ro'), 10);
    await p1;

    const proc2 = createMockProcess();
    mockSpawn.mockReturnValue(proc2);
    const p2 = session.send('second', { waitForComplete: true });
    setTimeout(() => runTurn(proc2, 'thread-ro'), 10);
    await p2;

    const args1 = mockSpawn.mock.calls[0][1] as string[];
    const args2 = mockSpawn.mock.calls[1][1] as string[];
    // First turn uses the flag; resume must not (the CLI rejects it there).
    expect(args1).toContain('--sandbox');
    expect(args1[args1.indexOf('--sandbox') + 1]).toBe('read-only');
    expect(args2).not.toContain('--sandbox');
    // Resume carries the policy as a config override instead.
    expect(args2).toContain('resume');
    expect(args2).toContain('sandbox_mode="read-only"');
  });

  it("asks for no approval on any turn: codex exec takes the user's policy from 0.174 on", async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', sandboxMode: 'read-only' });
    await session.start();
    const p1 = session.send('first', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-ap'), 10);
    await p1;
    const proc2 = createMockProcess();
    mockSpawn.mockReturnValue(proc2);
    const p2 = session.send('second', { waitForComplete: true });
    setTimeout(() => runTurn(proc2, 'thread-ap'), 10);
    await p2;
    for (const call of mockSpawn.mock.calls.slice(0, 2)) {
      const args = call[1] as string[];
      const i = args.indexOf('approval_policy="never"');
      expect(i).toBeGreaterThan(0);
      expect(args[i - 1]).toBe('-c');
    }
  });

  it('restates workspace-write on resume so write sessions are unaffected', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
    await session.start();

    const p1 = session.send('first', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-rw'), 10);
    await p1;

    const proc2 = createMockProcess();
    mockSpawn.mockReturnValue(proc2);
    const p2 = session.send('second', { waitForComplete: true });
    setTimeout(() => runTurn(proc2, 'thread-rw'), 10);
    await p2;

    const args2 = mockSpawn.mock.calls[1][1] as string[];
    expect(args2).toContain('sandbox_mode="workspace-write"');
  });

  it('reuses the same schema file across resume turns', async () => {
    const schema = '{"type":"object"}';
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', jsonSchema: schema });
    await session.start();

    const p1 = session.send('first', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-3'), 10);
    await p1;

    // Second turn resumes; a fresh mock process is needed.
    const proc2 = createMockProcess();
    mockSpawn.mockReturnValue(proc2);
    const p2 = session.send('second', { waitForComplete: true });
    setTimeout(() => runTurn(proc2, 'thread-3'), 10);
    await p2;

    const args1 = mockSpawn.mock.calls[0][1] as string[];
    const args2 = mockSpawn.mock.calls[1][1] as string[];
    expect(args2).toContain('resume');
    const path1 = args1[args1.indexOf('--output-schema') + 1];
    const path2 = args2[args2.indexOf('--output-schema') + 1];
    expect(path2).toBe(path1);

    session.stop();
  });

  it('passes effort straight through to `-c model_reasoning_effort` (max stays max)', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', effort: 'max' });
    await session.start();
    const p = session.send('hi', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-eff'), 10);
    await p;

    const argv = mockSpawn.mock.calls[0][1] as string[];
    const ci = argv.findIndex((a, i) => a === '-c' && argv[i + 1]?.startsWith('model_reasoning_effort='));
    expect(ci).toBeGreaterThanOrEqual(0);
    expect(argv[ci + 1]).toBe('model_reasoning_effort=max');
    session.stop();
  });

  // codex 0.149 added `ultra` above `max`. Folding either down loses a tier the
  // engine really offers — both levels were exercised against 0.149.1 and
  // completed a turn rather than erroring.
  it('reaches codex-only effort levels above max', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', effort: 'ultra' });
    await session.start();
    const p = session.send('hi', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-ultra'), 10);
    await p;

    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(argv).toContain('model_reasoning_effort=ultra');
    session.stop();
  });

  // `noSessionPersistence` used to reach only Claude Code. Codex's counterpart
  // is `--ephemeral`, which both `exec` and `exec resume` accept.
  it('honours noSessionPersistence with --ephemeral', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', noSessionPersistence: true });
    await session.start();
    const p = session.send('hi', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-eph'), 10);
    await p;

    expect(mockSpawn.mock.calls[0][1] as string[]).toContain('--ephemeral');
    session.stop();
  });

  it('passes --ignore-user-config only when asked', async () => {
    const off = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
    await off.start();
    const p1 = off.send('hi', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-cfg-off'), 10);
    await p1;
    expect(mockSpawn.mock.calls[0][1] as string[]).not.toContain('--ignore-user-config');
    off.stop();

    const proc2 = createMockProcess();
    mockSpawn.mockReturnValue(proc2);
    const on = new PersistentCodexSession({ name: 'test', cwd: '/tmp', ignoreUserConfig: true });
    await on.start();
    const p2 = on.send('hi', { waitForComplete: true });
    setTimeout(() => runTurn(proc2, 'thread-cfg-on'), 10);
    await p2;
    expect(mockSpawn.mock.calls[1][1] as string[]).toContain('--ignore-user-config');
    on.stop();
  });

  // `--add-dir` is accepted by `exec` and rejected by `exec resume`, so it goes
  // on the first turn only — the resumed thread keeps the roots it opened with.
  it('passes extra writable roots on the first turn only', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', addDir: ['/srv/a', '/srv/b'] });
    await session.start();
    const p1 = session.send('first', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-dirs'), 10);
    await p1;

    const proc2 = createMockProcess();
    mockSpawn.mockReturnValue(proc2);
    const p2 = session.send('second', { waitForComplete: true });
    setTimeout(() => runTurn(proc2, 'thread-dirs'), 10);
    await p2;

    const args1 = mockSpawn.mock.calls[0][1] as string[];
    const args2 = mockSpawn.mock.calls[1][1] as string[];
    expect(args1.filter((a) => a === '--add-dir')).toHaveLength(2);
    expect(args1).toContain('/srv/a');
    expect(args1).toContain('/srv/b');
    expect(args2).toContain('resume');
    expect(args2).not.toContain('--add-dir');
    session.stop();
  });

  it('omits reasoning-effort override when effort is auto', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', effort: 'auto' });
    await session.start();
    const p = session.send('hi', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-auto'), 10);
    await p;

    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(argv.some((a) => a.startsWith('model_reasoning_effort'))).toBe(false);
    session.stop();
  });

  it('passes --profile when codexProfile is set', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', codexProfile: 'fast' });
    await session.start();
    const p = session.send('hi', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-prof'), 10);
    await p;

    const argv = mockSpawn.mock.calls[0][1] as string[];
    const pi = argv.indexOf('--profile');
    expect(pi).toBeGreaterThanOrEqual(0);
    expect(argv[pi + 1]).toBe('fast');
    session.stop();
  });

  it('counts tool items, flags command failures, excludes reasoning/todo from tool counts', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
    await session.start();
    const p = session.send('hi', { waitForComplete: true });
    setTimeout(() => {
      mockProc.stdout.push(JSON.stringify({ type: 'thread.started', thread_id: 'thread-items' }) + '\n');
      mockProc.stdout.push(
        JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'thinking' } }) + '\n',
      );
      mockProc.stdout.push(JSON.stringify({ type: 'item.completed', item: { type: 'todo_list' } }) + '\n');
      mockProc.stdout.push(
        JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', exit_code: 0 } }) + '\n',
      );
      mockProc.stdout.push(
        JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', exit_code: 1 } }) + '\n',
      );
      mockProc.stdout.push(JSON.stringify({ type: 'item.completed', item: { type: 'file_change' } }) + '\n');
      mockProc.stdout.push(
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }) + '\n',
      );
      mockProc.stdout.push(
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }) + '\n',
      );
      mockProc.stdout.push(null);
      mockProc.emit('close', 0);
    }, 10);
    const result = await p;

    expect(result.text).toBe('done');
    const stats = session.getStats();
    // 3 tool items (2 command_execution + 1 file_change); reasoning + todo_list excluded.
    expect(stats.toolCalls).toBe(3);
    // One command_execution exited non-zero.
    expect(stats.toolErrors).toBe(1);
    session.stop();
  });

  it("does not count 0.178.0's warnings, hook prompts or sub-agent activity as tool calls, nor fail on a warning", async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
    await session.start();
    const p = session.send('hi', { waitForComplete: true });
    setTimeout(() => {
      const item = (type: string, extra: Record<string, unknown> = {}) =>
        mockProc.stdout.push(JSON.stringify({ type: 'item.completed', item: { id: type, type, ...extra } }) + '\n');
      mockProc.stdout.push(JSON.stringify({ type: 'thread.started', thread_id: 'thread-178' }) + '\n');
      mockProc.stdout.push(JSON.stringify({ type: 'item.started', item: { id: 'w', type: 'error' } }) + '\n');
      item('error', { message: 'model metadata not found; using fallback', severity: 'warning' });
      item('hook_prompt');
      item('sub_agent_activity', { kind: 'completed' });
      item('function_call_output', { name: 'result' });
      item('tool_call', { tool: 'view_image' });
      item('collab_tool_call', { tool: 'spawn_agent', status: 'completed' });
      item('agent_message', { text: 'done' });
      mockProc.stdout.push(
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }) + '\n',
      );
      mockProc.stdout.push(null);
      mockProc.emit('close', 0);
    }, 10);
    const result = await p;

    expect(result.text).toBe('done');
    // The generic tool_call and the collab_tool_call are tool calls; the rest are not.
    expect(session.getStats().toolCalls).toBe(2);
    session.stop();
  });

  // Regression guard: BaseOneShotSession hardcoded contextPercent to 0, so any
  // consumer gating on it — notably the openai-compat auto-compaction — could
  // never fire for a one-shot engine, and a resumed thread grew until the CLI
  // hard-failed on the context window instead of degrading. It has to reflect
  // the LAST turn's input tokens: `_stats.tokensIn` is cumulative across turns,
  // so it would keep climbing even for an engine that starts fresh each send.
  it('reports contextPercent from the last turn, not the running total', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', model: 'gpt-5.5' });
    await session.start();
    expect(session.getStats().contextPercent).toBe(0);

    const runTurnWithInput = (proc: ReturnType<typeof createMockProcess>, inputTokens: number) => {
      proc.stdout.push(JSON.stringify({ type: 'thread.started', thread_id: 'thread-ctx' }) + '\n');
      proc.stdout.push(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }) + '\n');
      proc.stdout.push(
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: inputTokens, output_tokens: 1 } }) + '\n',
      );
      proc.stdout.push(null);
      proc.emit('close', 0);
    };

    // Values below are what codex puts on the wire, i.e. CUMULATIVE thread
    // totals. gpt-5.5's registry window is 1,050,000.
    // Turn 1: thread total 105,000 → this turn's prompt is 105,000 → 10%.
    const p1 = session.send('first', { waitForComplete: true });
    setTimeout(() => runTurnWithInput(mockProc, 105_000), 10);
    await p1;
    expect(session.getStats().contextPercent).toBe(10);

    // Turn 2: thread total 210,000 → this turn's prompt is still 105,000, so
    // the thread has not grown and contextPercent must not move.
    const proc2 = createMockProcess();
    mockSpawn.mockReturnValue(proc2);
    const p2 = session.send('second', { waitForComplete: true });
    setTimeout(() => runTurnWithInput(proc2, 210_000), 10);
    await p2;
    expect(session.getStats().tokensIn).toBe(210_000);
    expect(session.getStats().contextPercent).toBe(10);

    // Turn 3: thread total 420,000 → the prompt doubled to 210,000 → 20%.
    const proc3 = createMockProcess();
    mockSpawn.mockReturnValue(proc3);
    const p3 = session.send('third', { waitForComplete: true });
    setTimeout(() => runTurnWithInput(proc3, 420_000), 10);
    await p3;
    expect(session.getStats().tokensIn).toBe(420_000);
    expect(session.getStats().contextPercent).toBe(20);
    session.stop();
  });

  // Regression guard for the accounting error behind issue #75.
  //
  // `turn.completed.usage` is cumulative over the thread, not per turn — three
  // identical trivial turns against codex 0.147.0 reported input_tokens
  // 13,856 → 27,727 → 41,613, and each value equals `total_token_usage` in that
  // thread's rollout file exactly (`last_token_usage` held the ~13.9k per-turn
  // figure). Accumulating them therefore summed a series of running totals:
  // with a constant prompt P, N turns reported P*N*(N+1)/2 instead of P*N.
  // Cost was overstated by (N+1)/2 and grew without bound.
  it('assigns cumulative usage rather than accumulating it', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', model: 'gpt-5.5' });
    await session.start();

    const cumulative = [13_856, 27_727, 41_613];
    for (const [i, total] of cumulative.entries()) {
      const proc = i === 0 ? mockProc : createMockProcess();
      mockSpawn.mockReturnValue(proc);
      const p = session.send(`turn ${i}`, { waitForComplete: true });
      setTimeout(() => {
        proc.stdout.push(JSON.stringify({ type: 'thread.started', thread_id: 'thread-cum' }) + '\n');
        proc.stdout.push(
          JSON.stringify({
            type: 'turn.completed',
            usage: { input_tokens: total, cached_input_tokens: total - 3_000, output_tokens: (i + 1) * 6 },
          }) + '\n',
        );
        proc.stdout.push(null);
        proc.emit('close', 0);
      }, 10);
      await p;
    }

    // The thread total, NOT 13,856 + 27,727 + 41,613 = 83,196.
    expect(session.getStats().tokensIn).toBe(41_613);
    expect(session.getStats().tokensOut).toBe(18);
    expect(session.getStats().cachedTokens).toBe(38_613);
    session.stop();
  });

  // Codex copies `reasoning_output_tokens` from the Responses API's
  // `output_tokens_details.reasoning_tokens`, a part of `output_tokens`
  // (`total_tokens` = input + output). Reproduced turn: 274 output tokens, 72 of
  // them reasoning, was billed as 346.
  it('counts reasoning tokens once: they are part of output_tokens', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', model: 'gpt-5.5' });
    await session.start();
    const p = session.send('hi', { waitForComplete: true });
    setTimeout(() => {
      mockProc.stdout.push(JSON.stringify({ type: 'thread.started', thread_id: 'thread-reasoning' }) + '\n');
      mockProc.stdout.push(
        JSON.stringify({
          type: 'turn.completed',
          usage: { input_tokens: 12_000, cached_input_tokens: 8_000, output_tokens: 274, reasoning_output_tokens: 72 },
        }) + '\n',
      );
      mockProc.stdout.push(null);
      mockProc.emit('close', 0);
    }, 10);
    await p;

    expect(session.getStats().tokensOut).toBe(274);
    expect(session.getCost().totalUsd).toBeCloseTo(usd('gpt-5.5', 12_000, 8_000, 274), 10);
    session.stop();
  });

  it('passes --profile on the first turn but NOT on resume (resume rejects it)', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', codexProfile: 'fast' });
    await session.start();

    const p1 = session.send('first', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-pr'), 10);
    await p1;

    const proc2 = createMockProcess();
    mockSpawn.mockReturnValue(proc2);
    const p2 = session.send('second', { waitForComplete: true });
    setTimeout(() => runTurn(proc2, 'thread-pr'), 10);
    await p2;

    const args1 = mockSpawn.mock.calls[0][1] as string[];
    const args2 = mockSpawn.mock.calls[1][1] as string[];
    expect(args1).toContain('--profile');
    expect(args2).toContain('resume');
    expect(args2).not.toContain('--profile');
    session.stop();
  });

  // The registry holds each model's PUBLISHED window (1,050,000 for gpt-5.x).
  // Codex enforces its own, far smaller one — 258,400 measured on 0.147.0 — and
  // that is the limit a request actually dies on, so contextPercent has to be a
  // fraction of codex's number or it reads ~4x low and the auto-compaction gate
  // stays under its threshold right up to a hard context-window failure.
  // Codex does not put it on the JSON stream, only in the thread's rollout file.
  it('has counted what a timed-out turn spent by the time its send fails', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', model: 'gpt-5.5' });
    await session.start();
    const p = session.send('hi', { waitForComplete: true, timeout: 40 });
    mockProc.stdout.push(JSON.stringify({ type: 'thread.started', thread_id: 'thread-late' }) + '\n');
    writeRollout('thread-late', [rolloutTotal(200_000, 150_000, 4_000)]);
    // The process has not ended yet: the caller that catches this reads the spend, and may stop the session.
    await expect(p).rejects.toThrow('Timeout waiting for Codex response');
    const spent = session.getStats();
    expect(spent.tokensOut).toBe(4_000);
    expect(spent.costUsd).toBeGreaterThan(0);
    // Its end finds the same totals, and does not count them again.
    mockProc.stdout.push(null);
    mockProc.emit('close', null);
    expect(session.getStats()).toMatchObject({ tokensOut: 4_000, costUsd: spent.costUsd });
    session.stop();
  });

  it('measures contextPercent against codex reported window, not the registry', async () => {
    writeRollout('thread-win', [
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', model_context_window: 258_400 } }),
    ]);
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', model: 'gpt-5.5' });
    await session.start();

    const p = session.send('hi', { waitForComplete: true });
    setTimeout(() => {
      mockProc.stdout.push(JSON.stringify({ type: 'thread.started', thread_id: 'thread-win' }) + '\n');
      mockProc.stdout.push(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 129_200 } }) + '\n');
      mockProc.stdout.push(null);
      mockProc.emit('close', 0);
    }, 10);
    await p;

    // 129,200 / 258,400 = 50%. Against the 1,050,000 registry window it is 12%.
    expect(session.getStats().contextPercent).toBe(50);
    session.stop();
  });

  // A turn makes one request per tool round, and the difference between two
  // `turn.completed` totals sums them: it is the turn's spend, not the
  // context's size. The rollout records each request's own usage in a
  // `token_count` event's `last_token_usage`; the turn's last one is the context.
  it("measures contextPercent by the turn's last request, not the turn's summed usage", async () => {
    const tokenCount = (last: number, total: number) =>
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: total, cached_input_tokens: 0, output_tokens: 10 },
            last_token_usage: { input_tokens: last, cached_input_tokens: last - 1_000, output_tokens: 10 },
            model_context_window: 258_400,
          },
        },
      });
    writeRollout('thread-req', [
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', model_context_window: 258_400 } }),
      tokenCount(60_000, 60_000),
      tokenCount(61_000, 121_000),
      tokenCount(62_000, 183_000),
      tokenCount(63_000, 246_000),
    ]);
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', model: 'gpt-5.5' });
    await session.start();

    const p = session.send('hi', { waitForComplete: true });
    setTimeout(() => {
      mockProc.stdout.push(JSON.stringify({ type: 'thread.started', thread_id: 'thread-req' }) + '\n');
      mockProc.stdout.push(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 246_000 } }) + '\n');
      mockProc.stdout.push(null);
      mockProc.emit('close', 0);
    }, 10);
    await p;

    // 63,000 / 258,400 = 24%, where the turn's sum read 95%. Spend is still the sum.
    expect(session.getStats().contextPercent).toBe(24);
    expect(session.getStats().tokensIn).toBe(246_000);
    session.stop();
  });

  // With no --model, codex runs the model in the user's ~/.codex/config.toml.
  // Pricing that at the wrapper default understated an Astra session 2x on
  // input; the rollout's turn_context names the model that actually ran.
  it('prices a session with no model as the model codex reports it ran', async () => {
    writeRollout('thread-model', [
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6-astra', effort: 'high' } }),
    ]);
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
    await session.start();

    const p = session.send('hi', { waitForComplete: true });
    setTimeout(() => {
      mockProc.stdout.push(JSON.stringify({ type: 'thread.started', thread_id: 'thread-model' }) + '\n');
      mockProc.stdout.push(
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1_000_000, output_tokens: 0 } }) + '\n',
      );
      mockProc.stdout.push(null);
      mockProc.emit('close', 0);
    }, 10);
    await p;

    const cost = session.getCost();
    expect(cost.model).toBe('gpt-6-astra');
    expect(cost.pricing.inputPer1M).toBe(10);
    expect(session.getStats().costUsd).toBeCloseTo(10, 6);
    session.stop();
  });

  // `codex exec --json` emits no event for a generated image; the file under
  // $CODEX_HOME/generated_images/<thread>/ is the only record of it.
  it('reports the images a turn saved, not ones already there', async () => {
    const dir = join(codexHome, 'generated_images', 'thread-img');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'exec-old.png'), 'x');
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', resumeSessionId: 'thread-img' });
    await session.start();

    const p = session.send('draw', { waitForComplete: true });
    setTimeout(() => {
      writeFileSync(join(dir, 'exec-new.png'), 'y');
      writeFileSync(join(dir, 'notes.txt'), 'z');
      mockProc.stdout.push(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1 } }) + '\n');
      mockProc.stdout.push(null);
      mockProc.emit('close', 0);
    }, 10);
    const result = (await p) as { event: Record<string, unknown> };
    expect(result.event.generated_images).toEqual([{ path: join(dir, 'exec-new.png') }]);
    session.stop();
  });

  it('keeps the configured model over the one in the rollout', async () => {
    writeRollout('thread-pinned', [JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-6-astra' } })]);
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', model: 'gpt-6-luna' });
    await session.start();

    const p = session.send('hi', { waitForComplete: true });
    setTimeout(() => {
      mockProc.stdout.push(JSON.stringify({ type: 'thread.started', thread_id: 'thread-pinned' }) + '\n');
      mockProc.stdout.push(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10 } }) + '\n');
      mockProc.stdout.push(null);
      mockProc.emit('close', 0);
    }, 10);
    await p;

    expect(session.getCost().model).toBe('gpt-6-luna');
    session.stop();
  });

  // A resumed thread arrives with a token history this process never saw, so
  // the first `turn.completed` reports a cumulative total covering turns that
  // predate the session. Treating that as the turn's own prompt would report a
  // nearly-full context on the very first send.
  it('seeds the cumulative baseline from the rollout when resuming a thread', async () => {
    writeRollout('thread-resume', [
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', model_context_window: 258_400 } }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 200_000, total_tokens: 200_010 } } },
      }),
    ]);
    const session = new PersistentCodexSession({
      name: 'test',
      cwd: '/tmp',
      model: 'gpt-5.5',
      resumeSessionId: 'thread-resume',
    });
    await session.start();

    const p = session.send('continue', { waitForComplete: true });
    setTimeout(() => {
      mockProc.stdout.push(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 250_000 } }) + '\n');
      mockProc.stdout.push(null);
      mockProc.emit('close', 0);
    }, 10);
    await p;

    // This turn's prompt is 250,000 - 200,000 = 50,000 → 19% of 258,400.
    // Unseeded it would read the whole 250,000 as one prompt, i.e. 97%.
    expect(session.getStats().contextPercent).toBe(19);
    session.stop();
  });

  // The same cumulative report is what the turn is billed from, and an earlier sub-agent's
  // rollout holds its whole total: priced from nothing, a resumed session's first turn billed
  // the thread's history and every sub-agent it had ever started.
  it("bills a resumed thread's own turns only: its history and its earlier sub-agents are the baseline", async () => {
    const thread = '019af0bb-0000-7000-8000-0000000000a1';
    const oldSub = '019af0bb-0000-7000-8000-0000000000b2';
    const newSub = '019af0bb-0000-7000-8000-0000000000c3';
    // A thread that goes on appends to its rollout, read from where the last reading stopped.
    writeRollout(thread, [turnModel('gpt-5.5'), subAgentStarted(oldSub), rolloutTotal(200_000, 50_000, 4_000)]);
    writeRollout(oldSub, [turnModel('gpt-5.4-mini'), rolloutTotal(900_000, 0, 9_000)]);
    const session = new PersistentCodexSession({
      name: 'test',
      cwd: '/tmp',
      model: 'gpt-5.5',
      resumeSessionId: thread,
    });
    await session.start();
    expect(session.getStats()).toMatchObject({ tokensIn: 0, tokensOut: 0, costUsd: 0 });

    const p = session.send('continue', { waitForComplete: true });
    setTimeout(() => {
      // The turn as codex records it: the main thread goes on, starts a sub-agent and takes the earlier one up again.
      appendFileSync(
        rolloutPath(thread),
        `${[subAgentStarted(newSub), subAgentStarted(oldSub), rolloutTotal(250_000, 60_000, 5_000)].join('\n')}\n`,
      );
      writeRollout(newSub, [turnModel('gpt-5.4-mini'), rolloutTotal(100_000, 0, 1_000)]);
      appendFileSync(rolloutPath(oldSub), `${rolloutTotal(950_000, 0, 9_500)}\n`);
      mockProc.stdout.push(
        JSON.stringify({
          type: 'turn.completed',
          usage: { input_tokens: 250_000, cached_input_tokens: 60_000, output_tokens: 5_000 },
        }) + '\n',
      );
      mockProc.stdout.push(null);
      mockProc.emit('close', 0);
    }, 10);
    await p;

    const own =
      usd('gpt-5.5', 50_000, 10_000, 1_000) +
      usd('gpt-5.4-mini', 100_000, 0, 1_000) +
      usd('gpt-5.4-mini', 50_000, 0, 500);
    expect(session.getCost().totalUsd).toBeCloseTo(own, 10);
    expect(session.getStats()).toMatchObject({ tokensIn: 200_000, cachedTokens: 10_000, tokensOut: 2_500 });
    session.stop();
  });

  // Codex compresses older rollouts to `.jsonl.zst` and writes the thread's out again when a turn
  // takes it up, so the history can only be read once the first turn has begun.
  it("bills a compressed thread's own turns only, live and at the end, its earlier sub-agents included", async () => {
    const thread = '019af0bb-0000-7000-8000-0000000000d1';
    const oldSub = '019af0bb-0000-7000-8000-0000000000d2';
    const at = (line: string, time: number) => line.replace('{', `{"timestamp":"${new Date(time).toISOString()}",`);
    const old = Date.now() - 30 * 86_400_000;
    const started = JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't' } });
    const history = [
      at(started, old),
      at(turnModel('gpt-5.5'), old),
      at(subAgentStarted(oldSub), old),
      at(rolloutTotal(200_000_000, 0, 0), old),
    ];
    mkdirSync(join(rolloutPath(thread), '..'), { recursive: true });
    writeFileSync(`${rolloutPath(thread)}.zst`, 'compressed');
    writeFileSync(`${rolloutPath(oldSub)}.zst`, 'compressed');
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp', resumeSessionId: thread });
    await session.start();
    const p = session.send('continue', { waitForComplete: true });
    await tickUntil(() => mockSpawn.mock.calls.length > 0);
    // Written out, the turn not begun yet.
    writeRollout(thread, history);
    expect(session.liveSpend()).toBe(0);
    const now = Date.now() + 5;
    appendFileSync(
      rolloutPath(thread),
      [at(started, now), at(turnModel('gpt-5.4-mini'), now), at(subAgentStarted(oldSub), now)]
        .concat(at(rolloutTotal(200_010_000, 0, 0), now))
        .map((l) => `${l}\n`)
        .join(''),
    );
    writeRollout(oldSub, [
      at(turnModel('gpt-5.4-mini'), old),
      at(rolloutTotal(900_000, 0, 0), old),
      at(rolloutTotal(950_000, 0, 0), now),
    ]);
    const own = usd('gpt-5.4-mini', 10_000, 0, 0) + usd('gpt-5.4-mini', 50_000, 0, 0);
    expect(session.liveSpend()).toBeCloseTo(own, 10);
    mockProc.stdout.push(
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 200_010_000, output_tokens: 0 } }) + '\n',
    );
    mockProc.stdout.push(null);
    mockProc.emit('close', 0);
    await p;
    expect(session.getStats().tokensIn).toBe(60_000);
    expect(session.getCost().totalUsd).toBeCloseTo(own, 10);
    session.stop();
  });

  it('prices each turn at the model it ran on and measures it against the window it had', async () => {
    const thread = '019af0bb-0000-7000-8000-0000000000e1';
    const window = (n: number) => JSON.stringify({ type: 'event_msg', payload: { model_context_window: n } });
    writeRollout(thread, []);
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
    await session.start();
    const turn = async (lines: string[], total: number, model?: string): Promise<number> => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);
      const calls = mockSpawn.mock.calls.length;
      const p = session.send('go', { waitForComplete: true, ...(model ? { model } : {}) });
      await tickUntil(() => mockSpawn.mock.calls.length > calls);
      proc.stdout.push(JSON.stringify({ type: 'thread.started', thread_id: thread }) + '\n');
      await tickUntil(() => session.threadId === thread);
      appendFileSync(rolloutPath(thread), lines.map((l) => `${l}\n`).join(''));
      const live = session.liveSpend() ?? 0;
      proc.stdout.push(
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: total, output_tokens: 0 } }) + '\n',
      );
      proc.stdout.push(null);
      proc.emit('close', 0);
      await p;
      return live;
    };
    await turn([turnModel('gpt-5.4-mini'), window(400_000), rolloutTotal(1_000_000, 0, 0)], 1_000_000, 'gpt-5.4-mini');
    const first = session.getCost().totalUsd;
    expect(first).toBeCloseTo(usd('gpt-5.4-mini', 1_000_000, 0, 0), 10);
    const live = await turn([turnModel('gpt-6-astra'), window(200_000), rolloutTotal(1_100_000, 0, 0)], 1_100_000);
    expect(live).toBeCloseTo(usd('gpt-6-astra', 100_000, 0, 0), 10);
    expect(session.getCost().totalUsd - first).toBeCloseTo(usd('gpt-6-astra', 100_000, 0, 0), 10);
    expect(session.getCost().model).toBe('gpt-6-astra');
    expect(session.getStats().contextPercent).toBe(50);
    session.stop();
  });

  // Compaction runs on a short-lived app-server that loads the thread; before
  // the first turn there is no thread, and an ephemeral one cannot be loaded.
  // Either is said in the outcome, with no process started.
  it('reports nothing to compact before the first turn, and on an ephemeral thread, without spawning', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
    await session.start();
    expect(await session.compactDetailed()).toMatchObject({ ok: false, note: expect.stringMatching(/first message/) });
    const compacted = await session.compact();
    expect(compacted.event.is_error).toBe(true);
    session.stop();

    const ephemeral = new PersistentCodexSession({
      name: 'eph',
      cwd: '/tmp',
      noSessionPersistence: true,
      resumeSessionId: '01a2210c-e7ad-7b93-bdd3-a2f233145aef',
    });
    await ephemeral.start();
    expect(await ephemeral.compactDetailed()).toMatchObject({ ok: false, note: expect.stringMatching(/ephemeral/) });
    expect(mockSpawn).not.toHaveBeenCalled();
    ephemeral.stop();
  });

  // `turns` counts turns that reached the engine; `turnsSucceeded` counts the ones
  // that succeeded. A `turn.failed` with exit 0 is the case that separates them:
  // the process exits cleanly, so nothing in the exit code says the turn failed.
  describe('turnsSucceeded', () => {
    it('does not count a turn.failed that exits 0', async () => {
      const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
      await session.start();

      const p = session.send('hi', { waitForComplete: true });
      setTimeout(() => {
        mockProc.stdout.push(JSON.stringify({ type: 'thread.started', thread_id: 'thread-failed' }) + '\n');
        mockProc.stdout.push(
          JSON.stringify({ type: 'turn.failed', error: { message: 'model refused the request' } }) + '\n',
        );
        mockProc.stdout.push(null);
        mockProc.emit('close', 0);
      }, 10);
      await expect(p).rejects.toThrow('model refused the request');

      const stats = session.getStats();
      expect(stats.turns).toBe(1);
      expect(stats.turnsSucceeded).toBe(0);
      session.stop();
    });

    // What codex 0.179.0 prints for a dropped stream, measured against a server that drops the first one (retried,
    // then completed, exit 0) or every one (`turn.failed`, exit 1).
    const dropped = { type: 'error', message: 'Reconnecting... 1/5 (stream disconnected before completion)' };

    it('succeeds when a dropped stream was retried and the turn completed', async () => {
      const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
      await session.start();
      const p = session.send('hi', { waitForComplete: true });
      setTimeout(() => {
        mockProc.stdout.push(JSON.stringify(dropped) + '\n');
        runTurn(mockProc, 'thread-recovered');
      }, 10);
      await p;
      expect(session.getStats().turnsSucceeded).toBe(1);
      session.stop();
    });

    it.each([
      ['turn.failed', [dropped, { type: 'turn.failed', error: { message: 'gave up' } }], 'gave up'],
      ['no end at all', [dropped], 'Reconnecting... 1/5'],
    ])('fails when the retry ended in %s', async (_name, events, message) => {
      const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
      await session.start();
      const p = session.send('hi', { waitForComplete: true });
      setTimeout(() => {
        for (const e of events) mockProc.stdout.push(JSON.stringify(e) + '\n');
        mockProc.stdout.push(null);
        mockProc.emit('close', 0);
      }, 10);
      await expect(p).rejects.toThrow(message);
      expect(session.getStats().turnsSucceeded).toBe(0);
      session.stop();
    });

    // Positive control: without this, the assertion above passes on a counter that
    // is simply never incremented.
    it('counts a clean turn', async () => {
      const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
      await session.start();

      const p = session.send('hi', { waitForComplete: true });
      setTimeout(() => runTurn(mockProc, 'thread-ok'), 10);
      await p;

      const stats = session.getStats();
      expect(stats.turns).toBe(1);
      expect(stats.turnsSucceeded).toBe(1);
      session.stop();
    });
  });
});

// ─── codex 0.171: last message, images, config overrides, fork ──────────────

/** Path passed with `--output-last-message` in a spawn's argv, if any. */
function lastMessagePath(args: string[]): string | undefined {
  const i = args.indexOf('--output-last-message');
  return i >= 0 ? args[i + 1] : undefined;
}

describe('PersistentCodexSession — codex 0.171 flags', () => {
  let mockProc: ReturnType<typeof createMockProcess>;

  beforeEach(() => {
    process.env.CODEX_HOME = codexHome;
    mockProc = createMockProcess();
    mockSpawn.mockReset();
    mockSpawn.mockReturnValue(mockProc);
  });

  it('streams a character split across two chunks whole', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
    await session.start();
    const texts: string[] = [];
    const p = session.send('hi', { waitForComplete: true, callbacks: { onText: (t) => texts.push(t) } });
    const line = Buffer.from(
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '你好' } }) + '\n',
    );
    const cut = line.indexOf(Buffer.from('你')) + 1;
    mockProc.stdout.push(line.subarray(0, cut));
    await new Promise((r) => setTimeout(r, 5));
    mockProc.stdout.push(line.subarray(cut));
    await new Promise((r) => setTimeout(r, 5));
    runTurn(mockProc, 'thread-split');
    await p;
    expect(texts[0]).toContain('你好');
  });

  // Measured on 0.171.0: a turn that runs a command first emits a commentary
  // agent_message ("Running the command.") and then the answer, both as plain
  // agent_message items with no phase. `--output-last-message` holds the answer
  // alone, which is what a `jsonSchema` caller has to be able to parse.
  it('returns the message codex wrote with --output-last-message, not the commentary before it', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
    await session.start();
    const texts: string[] = [];
    const p = session.send('run echo hi', { waitForComplete: true, callbacks: { onText: (t) => texts.push(t) } });
    setTimeout(() => {
      const args = mockSpawn.mock.calls[0][1] as string[];
      writeFileSync(lastMessagePath(args)!, 'hi');
      mockProc.stdout.push(JSON.stringify({ type: 'thread.started', thread_id: 'thread-last' }) + '\n');
      mockProc.stdout.push(
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Running the command.' } }) +
          '\n',
      );
      mockProc.stdout.push(
        JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', exit_code: 0 } }) + '\n',
      );
      mockProc.stdout.push(
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'hi' } }) + '\n',
      );
      mockProc.stdout.push(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1 } }) + '\n');
      mockProc.stdout.push(null);
      mockProc.emit('close', 0);
    }, 10);
    const result = (await p) as { text: string; event: Record<string, unknown> };

    expect(result.text).toBe('hi');
    expect(result.event.result).toBe('hi');
    // Streaming still shows the commentary as it happens.
    expect(texts).toEqual(['Running the command.', 'hi']);
    // The file is the turn's own and is gone once the turn has been read.
    const outPath = lastMessagePath(mockSpawn.mock.calls[0][1] as string[])!;
    expect(existsSync(outPath)).toBe(false);
    expect((mockSpawn.mock.calls[0][1] as string[]).at(-1)).toBe('-');
    session.stop();
  });

  // Measured on 0.172.0: a command arrives as `item.started` (in_progress) and then
  // `item.completed` with its exit code; a file change only as `item.completed`.
  it('reports a tool call when it starts and ends it when it completes', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
    await session.start();
    const seen: Array<[string, unknown]> = [];
    const p = session.send('run it', {
      waitForComplete: true,
      callbacks: {
        onToolUse: (e) => seen.push(['use', (e as { item: unknown }).item]),
        onToolResult: (e) => seen.push(['result', (e as { item: unknown }).item]),
      },
    });
    const started = { id: 'item_1', type: 'command_execution', command: 'ls', exit_code: null, status: 'in_progress' };
    const done = { id: 'item_1', type: 'command_execution', command: 'ls', exit_code: 2, status: 'failed' };
    const change = { id: 'item_2', type: 'file_change', changes: [{ path: 'a.ts', kind: 'add' }] };
    setTimeout(() => {
      mockProc.stdout.push(JSON.stringify({ type: 'thread.started', thread_id: 'thread-tools' }) + '\n');
      mockProc.stdout.push(JSON.stringify({ type: 'item.started', item: started }) + '\n');
      mockProc.stdout.push(JSON.stringify({ type: 'item.started', item: { id: 'item_9', type: 'reasoning' } }) + '\n');
      mockProc.stdout.push(JSON.stringify({ type: 'item.completed', item: done }) + '\n');
      mockProc.stdout.push(JSON.stringify({ type: 'item.completed', item: change }) + '\n');
      mockProc.stdout.push(
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }) + '\n',
      );
      mockProc.stdout.push(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1 } }) + '\n');
      mockProc.stdout.push(null);
      mockProc.emit('close', 0);
    }, 10);
    await p;
    expect(seen).toEqual([
      ['use', started],
      ['result', done],
      ['use', change],
      ['result', change],
    ]);
    expect(session.getStats()).toMatchObject({ toolCalls: 2, toolErrors: 1 });
    session.stop();
  });

  it('falls back to the streamed messages when codex wrote no last message', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
    await session.start();
    const p = session.send('hi', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-nofile'), 10);
    const result = (await p) as { text: string };
    expect(result.text).toBe('ok');
    session.stop();
  });

  it('asks for the last message on resumed turns too, each in a file of its own', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
    await session.start();
    const p1 = session.send('first', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-two'), 10);
    await p1;

    const proc2 = createMockProcess();
    mockSpawn.mockReturnValue(proc2);
    const p2 = session.send('second', { waitForComplete: true });
    setTimeout(() => {
      writeFileSync(lastMessagePath(mockSpawn.mock.calls[1][1] as string[])!, '{"answer":"42"}');
      runTurn(proc2, 'thread-two');
    }, 10);
    const r2 = (await p2) as { text: string };

    const a1 = mockSpawn.mock.calls[0][1] as string[];
    const a2 = mockSpawn.mock.calls[1][1] as string[];
    expect(a2.slice(0, 3)).toEqual(['exec', 'resume', 'thread-two']);
    expect(lastMessagePath(a1)).toBeDefined();
    expect(lastMessagePath(a2)).toBeDefined();
    expect(lastMessagePath(a2)).not.toBe(lastMessagePath(a1));
    expect(r2.text).toBe('{"answer":"42"}');
    session.stop();
  });

  // `-i/--image <FILE>...` takes several values, so `-i a.png -` reads `-` as a
  // second image and the prompt on stdin is lost (0.171.0 renders "could not
  // read the local image at `-`"). `--image=<path>` takes exactly one.
  it('attaches each image as --image=<path> before the trailing -', async () => {
    const session = new PersistentCodexSession({ name: 'test', cwd: '/tmp' });
    await session.start();
    const p1 = session.send('what is this?', { waitForComplete: true, images: ['/tmp/a.png', '/tmp/b b.jpg'] });
    setTimeout(() => runTurn(mockProc, 'thread-img2'), 10);
    await p1;
    const a1 = mockSpawn.mock.calls[0][1] as string[];
    expect(a1.slice(-3)).toEqual(['--image=/tmp/a.png', '--image=/tmp/b b.jpg', '-']);
    expect(a1).not.toContain('-i');
    expect(mockProc.stdin.written).toBe('what is this?');

    // Resume accepts --image as well; a turn without images passes none.
    const proc2 = createMockProcess();
    mockSpawn.mockReturnValue(proc2);
    const p2 = session.send('and this?', { waitForComplete: true, images: ['/tmp/c.png'] });
    setTimeout(() => runTurn(proc2, 'thread-img2'), 10);
    await p2;
    const a2 = mockSpawn.mock.calls[1][1] as string[];
    expect(a2).toContain('resume');
    expect(a2.slice(-2)).toEqual(['--image=/tmp/c.png', '-']);

    const proc3 = createMockProcess();
    mockSpawn.mockReturnValue(proc3);
    const p3 = session.send('thanks', { waitForComplete: true });
    setTimeout(() => runTurn(proc3, 'thread-img2'), 10);
    await p3;
    expect((mockSpawn.mock.calls[2][1] as string[]).some((a) => a.startsWith('--image'))).toBe(false);
    session.stop();
  });

  it('passes codexConfig, codexFeatures and ignoreRules on the first turn and on resume', async () => {
    const session = new PersistentCodexSession({
      name: 'test',
      cwd: '/tmp',
      codexConfig: { 'sandbox_workspace_write.network_access': true, model_verbosity: 'low' },
      codexFeatures: { enable: ['web_search'], disable: ['memories'] },
      ignoreRules: true,
    });
    await session.start();
    const p1 = session.send('first', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'thread-cfg'), 10);
    await p1;
    const proc2 = createMockProcess();
    mockSpawn.mockReturnValue(proc2);
    const p2 = session.send('second', { waitForComplete: true });
    setTimeout(() => runTurn(proc2, 'thread-cfg'), 10);
    await p2;

    for (const args of [mockSpawn.mock.calls[0][1], mockSpawn.mock.calls[1][1]] as string[][]) {
      const joined = args.join(' ');
      expect(joined).toContain('-c sandbox_workspace_write.network_access=true');
      expect(joined).toContain('-c model_verbosity="low"');
      expect(joined).toContain('--enable web_search');
      expect(joined).toContain('--disable memories');
      expect(args).toContain('--ignore-rules');
      expect(args.at(-1)).toBe('-');
    }
    session.stop();
  });

  it('refuses at start a codexConfig key the wrapper sets itself', async () => {
    const session = new PersistentCodexSession({
      name: 'test',
      cwd: '/tmp',
      codexConfig: { sandbox_mode: 'danger-full-access' },
    });
    await expect(session.start()).rejects.toThrow(/sandbox_mode/);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  // `codex exec fork <id>` starts a new thread from a recorded one. Like
  // `exec resume` it takes no --sandbox, -C, --profile or --add-dir, so the
  // sandbox is restated as a -c override; the new thread's id arrives in
  // `thread.started` and later turns resume it, never the source.
  it('forks the thread named by resumeSessionId when forkSession is set, then resumes the fork', async () => {
    const src = '01a1fc7f-005f-7cc1-b222-5505a89f2a2c';
    const session = new PersistentCodexSession({
      name: 'test',
      cwd: '/tmp',
      sandboxMode: 'read-only',
      resumeSessionId: src,
      forkSession: true,
      codexProfile: 'fast',
      addDir: ['/srv/a'],
      appendSystemPrompt: 'SEAT RULES',
    });
    await session.start();
    expect(session.threadId).toBeUndefined();

    const p1 = session.send('branch off', { waitForComplete: true });
    setTimeout(() => runTurn(mockProc, 'forked-thread'), 10);
    const r1 = (await p1) as { event: Record<string, unknown> };
    const a1 = mockSpawn.mock.calls[0][1] as string[];
    expect(a1.slice(0, 3)).toEqual(['exec', 'fork', src]);
    expect(a1).toContain('sandbox_mode="read-only"');
    for (const rejected of ['--sandbox', '-C', '--profile', '--add-dir']) expect(a1).not.toContain(rejected);
    // The forked history already carries the instructions.
    expect(mockProc.stdin.written).toBe('branch off');
    expect(session.threadId).toBe('forked-thread');
    expect(r1.event.session_id).toBe('forked-thread');

    const proc2 = createMockProcess();
    mockSpawn.mockReturnValue(proc2);
    const p2 = session.send('continue', { waitForComplete: true });
    setTimeout(() => runTurn(proc2, 'forked-thread'), 10);
    await p2;
    expect((mockSpawn.mock.calls[1][1] as string[]).slice(0, 3)).toEqual(['exec', 'resume', 'forked-thread']);
    session.stop();
  });

  // A fork continues the source thread's cumulative usage (measured on 0.171.0:
  // the source ended at 59,445 input tokens and the fork's first turn reported
  // 89,436), so the source rollout is the baseline for the fork's first turn.
  it("measures a fork's first turn against the source thread's usage", async () => {
    writeRollout('fork-src', [
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', model_context_window: 258_400 } }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 59_445 } } },
      }),
    ]);
    const session = new PersistentCodexSession({
      name: 'test',
      cwd: '/tmp',
      model: 'gpt-5.5',
      resumeSessionId: 'fork-src',
      forkSession: true,
    });
    await session.start();
    const p = session.send('what number?', { waitForComplete: true });
    setTimeout(() => {
      mockProc.stdout.push(JSON.stringify({ type: 'thread.started', thread_id: 'fork-new' }) + '\n');
      mockProc.stdout.push(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 89_436 } }) + '\n');
      mockProc.stdout.push(null);
      mockProc.emit('close', 0);
    }, 10);
    await p;
    // 89,436 - 59,445 = 29,991 → 12% of 258,400, not 35% from the whole total.
    expect(session.getStats().contextPercent).toBe(12);
    session.stop();
  });

  it("bills a fork's first turn beyond the source thread's total, not the history it carries", async () => {
    writeRollout('fork-src-bill', [turnModel('gpt-5.5'), rolloutTotal(59_445, 40_000, 1_000)]);
    const session = new PersistentCodexSession({
      name: 'test',
      cwd: '/tmp',
      model: 'gpt-5.5',
      resumeSessionId: 'fork-src-bill',
      forkSession: true,
    });
    await session.start();
    const p = session.send('what number?', { waitForComplete: true });
    setTimeout(() => {
      mockProc.stdout.push(JSON.stringify({ type: 'thread.started', thread_id: 'fork-new-bill' }) + '\n');
      mockProc.stdout.push(
        JSON.stringify({
          type: 'turn.completed',
          usage: { input_tokens: 89_436, cached_input_tokens: 59_000, output_tokens: 1_200 },
        }) + '\n',
      );
      mockProc.stdout.push(null);
      mockProc.emit('close', 0);
    }, 10);
    await p;
    expect(session.getCost().totalUsd).toBeCloseTo(usd('gpt-5.5', 29_991, 19_000, 200), 10);
    expect(session.getStats()).toMatchObject({ tokensIn: 29_991, cachedTokens: 19_000, tokensOut: 200 });
    session.stop();
  });
});

describe('lastTotals', () => {
  // A rollout's `total_token_usage` has the same shape as `turn.completed.usage`:
  // `reasoning_output_tokens` is a part of `output_tokens`, not more of them.
  it('counts reasoning tokens once: they are part of output_tokens', () => {
    const line = JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 12_000,
            cached_input_tokens: 8_000,
            output_tokens: 274,
            reasoning_output_tokens: 72,
            total_tokens: 12_274,
          },
        },
      },
    });
    expect(lastTotals(line)).toEqual({ input: 12_000, cached: 8_000, output: 274 });
  });
});
