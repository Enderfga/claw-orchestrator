/**
 * PersistentAgySession's print-mode command surface: info commands that answer
 * without a turn, `/compact` judged by its summary pass, orchestrator models,
 * per-send models, `/plan`, turn commands, the command head kept first, the
 * conversation's running usage, and the spend of the agents a turn starts.
 * Stream shapes are agy 1.5.18–1.5.19's (captured).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getModelPricing } from '../models.js';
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

const {
  PersistentAgySession,
  agyPrefixPrompt,
  AGY_READ_ONLY_NOTE,
  AGY_READ_ONLY_COMMANDS,
  agyReadOnlyNote,
  agyAllowedCommands,
  agyDenialContinuation,
} = await import('../persistent-agy-session.js');
const { killEngineTree } = await import('../engine-spawn.js');
type Session = InstanceType<typeof PersistentAgySession>;

const CONV = '7f861d2c-e074-4c04-a581-a648fa4d43c8';

function mockProcess() {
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

/** Each spawn plays the next script: stream lines, then an exit code. */
function script(...runs: Array<{ lines: unknown[]; code?: number; stderr?: string }>) {
  const queue = [...runs];
  mockSpawn.mockImplementation(() => {
    const proc = mockProcess();
    const run = queue.shift() ?? { lines: [], code: 0 };
    setTimeout(() => {
      for (const l of run.lines) proc.stdout.push(`${typeof l === 'string' ? l : JSON.stringify(l)}\n`);
      if (run.stderr) proc.stderr.emit('data', Buffer.from(run.stderr));
      proc.stdout.push(null);
      proc.emit('close', run.code ?? 0);
    }, 5);
    return proc;
  });
}

const zero = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 };
const init = (extra: Record<string, unknown> = {}) => ({
  event: 'init',
  conversation_id: CONV,
  init: { model: 'gemini-3.8-flash', ...extra },
});
const step = (index: number, type: string, usage?: Record<string, number>, extra: Record<string, unknown> = {}) => ({
  event: 'step_update',
  step_update: {
    conversation_id: CONV,
    step_index: index,
    state: 'DONE',
    step_type: type,
    ...(usage ? { usage } : {}),
    ...extra,
  },
});
const result = (response: string, usage: Record<string, number>, extra: Record<string, unknown> = {}) => ({
  event: 'result',
  result: { conversation_id: CONV, status: 'SUCCESS', response, num_turns: 1, usage, ...extra },
});
/** A plain model turn: one request. */
const turn = (text: string, usage = { input_tokens: 22_000, output_tokens: 5, cache_read_tokens: 0 }) => ({
  lines: [init(), step(0, 'user_input'), step(1, 'agent_response', usage), result(text, usage)],
});

function argsOf(call: number): string[] {
  return mockSpawn.mock.calls[call][1] as string[];
}

async function started(config: Record<string, unknown> = {}): Promise<Session> {
  const s = new PersistentAgySession({ name: 't', cwd: os.tmpdir(), model: 'gemini-3.8-flash', ...config } as never);
  await s.start();
  return s;
}

beforeEach(() => {
  mockSpawn.mockReset();
});

describe('info commands', () => {
  const help = { name: 'help', data: { commands: [{ name: 'usage', description: 'View model quota usage' }] } };

  it('answer without a turn: localCommand, the structured data, the counters and context untouched', async () => {
    const s = await started();
    script(turn('OK'), {
      lines: [
        { event: 'command_result', command: help },
        {
          event: 'result',
          result: {
            conversation_id: '',
            status: 'SUCCESS',
            response: '/usage\tView\n',
            num_turns: 0,
            usage: zero,
            command: help,
          },
        },
      ],
    });
    await s.send('hello', { waitForComplete: true });
    const before = s.getStats();
    const logs: string[] = [];
    s.on('log', (m: unknown) => logs.push(String(m)));
    const r = (await s.send('/help', { waitForComplete: true })) as {
      text: string;
      event: Record<string, unknown>;
      localCommand?: boolean;
    };
    expect(r.localCommand).toBe(true);
    expect(r.text).toBe('/usage\tView');
    expect(r.event.command).toEqual(help);
    const after = s.getStats();
    expect([after.turns, after.turnsSucceeded, after.tokensIn]).toEqual([
      before.turns,
      before.turnsSucceeded,
      before.tokensIn,
    ]);
    expect(after.contextPercent).toBe(before.contextPercent);
    expect(s.conversationId).toBe(CONV);
    expect(logs.join('\n')).not.toMatch(/no conversation ID/);
  });

  it('an empty answer (no agents) is an answer, not an empty-response failure', async () => {
    const s = await started();
    const agents = { name: 'agents', data: { agents: [] } };
    script({
      lines: [
        { event: 'command_result', command: agents },
        {
          event: 'result',
          result: { conversation_id: '', status: 'SUCCESS', response: '', num_turns: 0, usage: zero, command: agents },
        },
      ],
    });
    const r = (await s.send('/agents', { waitForComplete: true })) as { text: string; localCommand?: boolean };
    expect(r).toMatchObject({ text: '', localCommand: true });
    expect(s.getStats().turns).toBe(0);
  });

  it('a command agy refuses at no cost (/btw) is an error answer, not a failed turn', async () => {
    const s = await started();
    const error = '/btw is not available in print mode (a one-shot run has no in-flight turn to interject into)';
    script({
      lines: [
        {
          event: 'result',
          result: {
            conversation_id: '',
            status: 'ERROR',
            response: '',
            error,
            num_turns: 0,
            usage: zero,
            finished_reason: 'error',
          },
        },
      ],
      code: 1,
    });
    const r = (await s.send('/btw what was it?', { waitForComplete: true })) as {
      text: string;
      event: Record<string, unknown>;
      localCommand?: boolean;
    };
    expect(r.localCommand).toBe(true);
    expect(r.event).toMatchObject({ is_error: true, stop_reason: 'error' });
    expect(r.text).toBe(error);
    expect(s.getStats()).toMatchObject({ turns: 0, turnsSucceeded: 0 });
  });

  it('with disableSlashCommands a leading /word is a message, and a turn', async () => {
    const s = await started({ disableSlashCommands: true });
    script(turn('LITERAL'));
    const r = (await s.send('/help is what I typed', { waitForComplete: true })) as { localCommand?: boolean };
    expect(r.localCommand).toBeUndefined();
    expect(argsOf(0)).toContain('--disable-slash-commands');
    expect(s.getStats().turnsSucceeded).toBe(1);
  });
});

describe('runCommand and listCommands', () => {
  it('runs an info command as a process of its own: no log file, no conversation, the data returned', async () => {
    const s = await started({ resumeSessionId: CONV, effort: 'low' });
    const usage = { name: 'usage', data: { groups: [] } };
    script({
      lines: [
        { event: 'command_result', command: usage },
        {
          event: 'result',
          result: {
            conversation_id: '',
            status: 'SUCCESS',
            response: 'Gemini\t80%\n',
            num_turns: 0,
            usage: zero,
            command: usage,
          },
        },
      ],
    });
    const out = await s.runCommand('usage');
    expect(out).toEqual({ name: 'usage', ok: true, text: 'Gemini\t80%', data: { groups: [] }, startedTurn: false });
    const args = argsOf(0);
    expect(args.slice(0, 2)).toEqual(['-p', '/usage']);
    expect(args).not.toContain('--log-file');
    expect(args).not.toContain('--conversation');
    // /model and /effort report the session's own flags.
    expect(args).toEqual(expect.arrayContaining(['--model', 'gemini-3.8-flash', '--effort', 'low']));
  });

  it('lists /plugin as `/plugin list`; a refusal is not ok', async () => {
    const s = await started();
    script(
      {
        lines: [
          { event: 'command_result', command: { name: 'plugin', data: { plugins: [] } } },
          result('', zero, { num_turns: 0, conversation_id: '' }),
        ],
      },
      {
        lines: [
          {
            event: 'result',
            result: {
              conversation_id: '',
              status: 'ERROR',
              response: '',
              error: '/skills takes no arguments, got "list"',
              num_turns: 0,
              usage: zero,
            },
          },
        ],
        code: 1,
      },
    );
    await s.runCommand('plugin');
    expect(argsOf(0)[1]).toBe('/plugin list');
    const bad = await s.runCommand('skills', 'list');
    expect(bad).toMatchObject({ ok: false, startedTurn: false, error: '/skills takes no arguments, got "list"' });
  });

  it('runs a turn command with slash commands on for it, /teamwork with [skip-interview]', async () => {
    const s = await started({ disableSlashCommands: true });
    script(turn('team done'));
    const out = await s.runCommand('teamwork', 'Create hello.txt');
    expect(out).toMatchObject({ name: 'teamwork', ok: true, text: 'team done', startedTurn: true });
    const args = argsOf(0);
    expect(args[1]).toBe('/teamwork [skip-interview] Create hello.txt');
    expect(args).not.toContain('--disable-slash-commands');
  });

  it('lists info commands, system commands and skills, once', async () => {
    const s = await started();
    const help = { name: 'help', data: { commands: [{ name: 'help' }, { name: 'usage', aliases: ['quota'] }] } };
    const skills = {
      name: 'skills',
      data: {
        skills: [
          { name: 'echo-word', description: 'Echo', path: '/ws/.agents/skills/echo-word/SKILL.md', builtin: false },
          {
            name: 'deploy',
            description: 'Deploy',
            path: '/x/.gemini/config/plugins/ops/skills/deploy/SKILL.md',
            builtin: false,
          },
          {
            name: 'run-workflow',
            description: 'Run a workflow',
            path: '/x/antigravity-cli/builtin/skills/run-workflow/SKILL.md',
            builtin: true,
          },
          { name: 'goal', description: 'shadowed by the system command' },
        ],
      },
    };
    script(
      { lines: [{ event: 'command_result', command: help }, result('', zero, { num_turns: 0, conversation_id: '' })] },
      {
        lines: [{ event: 'command_result', command: skills }, result('', zero, { num_turns: 0, conversation_id: '' })],
      },
    );
    const list = await s.listCommands();
    const byName = new Map(list.map((c) => [c.name, c]));
    expect(byName.get('usage')).toMatchObject({ startsTurn: false, source: 'builtin' });
    expect(byName.get('goal')).toMatchObject({ startsTurn: true, source: 'builtin' });
    expect(byName.get('grill-me')).toMatchObject({ needsHuman: true });
    expect(byName.get('echo-word')).toMatchObject({ source: 'skill', startsTurn: true });
    expect(byName.get('deploy')).toMatchObject({ source: 'plugin' });
    // A skill that starts agents of its own carries its default send timeout.
    expect(byName.get('run-workflow')).toMatchObject({ source: 'skill', defaultTimeoutMs: 60 * 60_000 });
    // /skills leaves /swarm out (its skill is not model-invocable): it is listed with the system commands.
    expect(byName.get('swarm')).toMatchObject({ source: 'builtin', startsTurn: true, defaultTimeoutMs: 120 * 60_000 });
    expect(byName.get('teamwork')).toMatchObject({ defaultTimeoutMs: 240 * 60_000 });
    expect(byName.get('echo-word')?.defaultTimeoutMs).toBeUndefined();
    expect(list.filter((c) => c.name === 'goal')).toHaveLength(1);
    await s.listCommands();
    expect(mockSpawn).toHaveBeenCalledTimes(2);
  });

  it('refuses a name agy lists no command for, after reading the listing again, with no turn', async () => {
    const s = await started();
    const help = { name: 'help', data: { commands: [{ name: 'help' }] } };
    const skills = { name: 'skills', data: { skills: [{ name: 'echo-word', description: 'Echo' }] } };
    const answers = () => [
      { lines: [{ event: 'command_result', command: help }, result('', zero, { num_turns: 0, conversation_id: '' })] },
      {
        lines: [{ event: 'command_result', command: skills }, result('', zero, { num_turns: 0, conversation_id: '' })],
      },
    ];
    script(...answers(), ...answers());
    await expect(s.runCommand('model-switcher')).rejects.toThrow(/there is no command \/model-switcher/);
    // Two listings (the cached one, then a fresh read), and no turn.
    expect(mockSpawn).toHaveBeenCalledTimes(4);
    expect(mockSpawn.mock.calls.every((c) => !(c[1] as string[]).includes('/model-switcher'))).toBe(true);
  });

  it('applyTurnCommand: the command in front, [skip-interview] once', async () => {
    const s = await started();
    expect(s.applyTurnCommand('boost', 'do it')).toBe('/boost do it');
    expect(s.applyTurnCommand('teamwork', 'do it')).toBe('/teamwork [skip-interview] do it');
    expect(s.applyTurnCommand('teamwork [skip-interview]', 'do it')).toBe('/teamwork [skip-interview] do it');
    expect(s.applyTurnCommand('teamwork', '[skip-interview] do it')).toBe('/teamwork [skip-interview] do it');
    expect(s.applyTurnCommand('teamwork', '[fast, skip-interview] do it')).toBe(
      '/teamwork [fast, skip-interview] do it',
    );
    // A tag is part of the task, not a directive.
    expect(s.applyTurnCommand('teamwork', '[P0] fix it')).toBe('/teamwork [skip-interview] [P0] fix it');
    expect(s.applyTurnCommand('teamwork [P0]', 'fix it')).toBe('/teamwork [skip-interview] [P0] fix it');
  });

  it('runs /swarm as a command whatever /skills lists, with agy deadline set from the timeout given', async () => {
    const s = await started();
    script(turn('swarm done'));
    const out = await s.runCommand('swarm', 'Split the refactor', { timeout: 2 * 60 * 60_000 });
    expect(out).toMatchObject({ name: 'swarm', ok: true, text: 'swarm done', startedTurn: true });
    // A system command: no listing is read first, and the one process is the turn.
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const args = argsOf(0);
    expect(args[1]).toBe('/swarm Split the refactor');
    // agy's own deadline ends ahead of the wrapper's (10 s margin).
    expect(args[args.indexOf('--print-timeout') + 1]).toBe('7190s');
  });

  it('gives a message written as /teamwork [skip-interview], as session_command does', async () => {
    const s = await started();
    script(turn('a'), turn('a'), turn('b'), turn('c'), turn('d'));
    await s.send('/teamwork Build the site', { waitForComplete: true });
    await s.send('/teamwork [interview] Build the site', { waitForComplete: true });
    await s.send('/teamwork [P0] Build the site', { waitForComplete: true });
    await s.send('/boost Build the site', { waitForComplete: true });
    expect(argsOf(0)[1]).toBe('/teamwork [skip-interview] Build the site');
    // A directive of the caller's own is left as written, and so is any other command.
    expect(argsOf(1)[1]).toBe('/teamwork [interview] Build the site');
    expect(argsOf(2)[1]).toBe('/teamwork [skip-interview] [P0] Build the site');
    expect(argsOf(3)[1]).toBe('/boost Build the site');
  });

  it('keeps [skip-interview] right after /teamwork when appendSystemPrompt goes first', async () => {
    const s = await started({ appendSystemPrompt: 'Be brief.' });
    script(turn('a'));
    await s.send('/teamwork Build the site', { waitForComplete: true });
    expect(argsOf(0)[1]).toBe('/teamwork [skip-interview] Be brief.\n\n---\n\nBuild the site');
  });

  it('sends appendSystemPrompt with the next message when the first, a bare command, cannot carry it', async () => {
    const s = await started({ appendSystemPrompt: 'CHARTER' });
    script(turn('one'), turn('two'), turn('three'), turn('four'));
    await s.send('/my-skill', { waitForComplete: true });
    await s.send('/other-skill', { waitForComplete: true });
    await s.send('now do it', { waitForComplete: true });
    await s.send('and more', { waitForComplete: true });
    expect([0, 1, 2, 3].map((i) => argsOf(i)[1])).toEqual([
      '/my-skill',
      '/other-skill',
      'CHARTER\n\n---\n\nnow do it',
      'and more',
    ]);
  });

  it('leaves /teamwork as text in a session that reads no slash commands', async () => {
    const s = await started({ disableSlashCommands: true });
    script(turn('a'));
    await s.send('/teamwork Build the site', { waitForComplete: true });
    expect(argsOf(0)[1]).toBe('/teamwork Build the site');
  });

  it('refuses turnCommand with disableSlashCommands', () => {
    expect(
      () =>
        new PersistentAgySession({
          name: 't',
          cwd: '/tmp',
          turnCommand: '/boost',
          disableSlashCommands: true,
        } as never),
    ).toThrow(/turnCommand needs agy to read slash commands/);
  });
});

describe('compaction', () => {
  it('waits for /compact and judges it by its summary pass; not a turn; the context drops', async () => {
    const s = await started({ resumeSessionId: CONV, disableSlashCommands: true });
    const big = { input_tokens: 2_000, output_tokens: 10, cache_read_tokens: 300_000 };
    const checkpoint = { input_tokens: 3_094, output_tokens: 332, cache_read_tokens: 21_753 };
    script(turn('OK', big), {
      lines: [
        init({ expanded_commands: [{ name: 'compact', type: 'system' }] }),
        step(8, 'user_input'),
        step(10, 'checkpoint', checkpoint),
        result('', { input_tokens: 99_000, output_tokens: 999, cache_read_tokens: 99_000 }, { num_turns: 4 }),
      ],
      stderr: 'warning: run ended with no output and no recorded error\n',
    });
    await s.send('hello', { waitForComplete: true });
    expect(s.getStats().contextPercent).toBe(30);
    const before = s.getStats();
    const outcome = await s.compactDetailed('focus on the API');
    expect(outcome).toMatchObject({ ok: true, trigger: 'manual', preTokens: 24_847, postTokens: 22_085 });
    expect(outcome.note).toMatch(/takes no instructions/);
    const args = argsOf(1);
    expect(args[1]).toBe('/compact');
    expect(args).not.toContain('--disable-slash-commands');
    const after = s.getStats();
    expect([after.turns, after.turnsSucceeded]).toEqual([before.turns, before.turnsSucceeded]);
    // The summary pass is billed (from its step, not the conversation's running total).
    expect(after.tokensIn - before.tokensIn).toBe(3_094);
    expect(after.contextPercent).toBe(2);
  });

  it('a /compact that ran no summary pass did not compact', async () => {
    const s = await started({ resumeSessionId: CONV });
    script({ lines: [init(), result('', zero, { num_turns: 2 })] });
    const outcome = await s.compactDetailed();
    expect(outcome.ok).toBe(false);
    expect(outcome.note).toMatch(/no summary pass/);
  });
});

describe('usage', () => {
  it("bills a resumed turn from its own steps, not the conversation's running total", async () => {
    const s = await started({ resumeSessionId: CONV });
    const own = { input_tokens: 2_243, output_tokens: 1, cache_read_tokens: 33_789 };
    script({
      lines: [
        init(),
        step(64, 'agent_response', own),
        result('OK', { input_tokens: 178_629, output_tokens: 2_634, cache_read_tokens: 559_233 }, { num_turns: 7 }),
      ],
    });
    await s.send('Reply with just OK.', { waitForComplete: true });
    expect(s.getStats()).toMatchObject({ tokensIn: 2_243, tokensOut: 1, cachedTokens: 33_789 });
  });

  it('without step usage, a later result counts from the one before', async () => {
    const s = await started();
    script(
      { lines: [init(), result('one', { input_tokens: 1_000, output_tokens: 10, cache_read_tokens: 0 })] },
      {
        lines: [
          init(),
          result('two', { input_tokens: 1_500, output_tokens: 15, cache_read_tokens: 400 }, { num_turns: 2 }),
        ],
      },
    );
    await s.send('a', { waitForComplete: true });
    await s.send('b', { waitForComplete: true });
    expect(s.getStats()).toMatchObject({ tokensIn: 1_500, tokensOut: 15, cachedTokens: 400 });
  });

  it('counts a cut run from its steps', async () => {
    const s = await started({ resumeSessionId: CONV });
    script({
      lines: [init(), step(1, 'agent_response', { input_tokens: 24_000, output_tokens: 100, cache_read_tokens: 0 })],
      code: 143,
    });
    await expect(s.send('work', { waitForComplete: true })).rejects.toThrow();
    expect(s.getStats().tokensIn).toBe(24_000);
  });

  it('prices a session without a model at the model agy reported', async () => {
    const s = new PersistentAgySession({ name: 't', cwd: '/tmp' } as never);
    await s.start();
    const usage = { input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0 };
    script({
      lines: [
        { ...init(), init: { model: 'gemini-4-neon-medium' } },
        step(1, 'agent_response', usage),
        result('OK', usage),
      ],
    });
    await s.send('hi', { waitForComplete: true });
    expect(s.getStats().costUsd).toBeCloseTo(3, 6);
    expect(s.getCost().model).toBe('gemini-4-neon-medium');
  });
});

describe('aliases', () => {
  const listing = (...ids: string[]) => ({ lines: ids.map((id) => `${id}\t${id}`) });
  // What `agy models` lists on a subscription sign-in since 2026-12-01, and with a GEMINI_API_KEY.
  const SUBSCRIPTION = listing('gemini-4-neon-high', 'gemini-4-carbon-high', 'gemini-4-hydrogen-high');
  const API_KEY = listing(
    'gemini-4-argon-high',
    'gemini-4-carbon-high',
    'gemini-3.8-flash-high',
    'gemini-4-hydrogen-high',
  );
  const modelArg = (call: number) => argsOf(call)[argsOf(call).indexOf('--model') + 1];

  it('run on the first model of their chain the sign-in lists, read once, and say so', async () => {
    const s = await started({ model: 'agy-pro', resolvedModel: 'gemini-4-argon' });
    const logs: string[] = [];
    s.on('log', (m: unknown) => logs.push(String(m)));
    script(SUBSCRIPTION, turn('OK'), turn('OK'));
    await s.send('a', { waitForComplete: true });
    await s.send('b', { waitForComplete: true });
    expect(argsOf(0)).toEqual(['models']);
    expect(modelArg(1)).toBe('gemini-4-carbon');
    expect(modelArg(2)).toBe('gemini-4-carbon');
    expect(mockSpawn).toHaveBeenCalledTimes(3);
    expect(logs).toContain('[agy] agy-pro: this sign-in lists no gemini-4-argon; runs on gemini-4-carbon');
  });

  it('bill the session as the model the alias runs on', async () => {
    const s = await started({ model: 'agy-flash', resolvedModel: 'gemini-3.8-flash' });
    const usage = { input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0 };
    script(SUBSCRIPTION, {
      lines: [init({ model: 'gemini-4-hydrogen' }), step(1, 'agent_response', usage), result('OK', usage)],
    });
    await s.send('a', { waitForComplete: true });
    expect(s.getCost().model).toBe('gemini-4-hydrogen');
    expect(s.getCost().pricing.inputPer1M).toBe(1.5);
    expect(s.getStats().costUsd).toBeCloseTo(1.5, 6);
  });

  it('keep the first model where the sign-in lists it', async () => {
    const s = await started({ model: 'agy-flash', resolvedModel: 'gemini-3.8-flash' });
    script(API_KEY, turn('OK'));
    await s.send('a', { waitForComplete: true });
    expect(modelArg(1)).toBe('gemini-3.8-flash');
  });

  it("pick for one send's alias too", async () => {
    const s = await started({ model: 'gemini-4-neon' });
    script(SUBSCRIPTION, turn('OK'), turn('OK'));
    await s.send('a', { waitForComplete: true, model: 'agy-flash' });
    await s.send('b', { waitForComplete: true });
    expect(modelArg(1)).toBe('gemini-4-hydrogen');
    expect(modelArg(2)).toBe('gemini-4-neon');
  });

  it('keep the first model when agy models cannot be read', async () => {
    const s = await started({ model: 'agy-pro', resolvedModel: 'gemini-4-argon' });
    script({ lines: [], code: 1, stderr: 'not signed in' }, turn('OK'));
    await s.send('a', { waitForComplete: true });
    expect(modelArg(1)).toBe('gemini-4-argon');
  });
});

describe('a stop or an interrupt while an alias is being resolved', () => {
  /** `agy models` answers when the test says so; every later process is a plain turn. */
  function heldListing() {
    const listing = mockProcess();
    mockSpawn.mockImplementation((_bin: string, args: string[]) => {
      if (args[0] === 'models') return listing;
      const proc = mockProcess();
      setTimeout(() => {
        for (const l of turn('RAN').lines) proc.stdout.push(`${JSON.stringify(l)}\n`);
        proc.stdout.push(null);
        proc.emit('close', 0);
      }, 5);
      return proc;
    });
    return {
      listing,
      answer() {
        listing.stdout.push('gemini-4-carbon-high\tCarbon\n');
        listing.emit('close', 0);
      },
    };
  }

  it('ends the turn on stop, and starts no agy afterwards', async () => {
    const s = await started({ model: 'agy-pro' });
    const held = heldListing();
    const sent = s.send('x', { waitForComplete: true }).catch((e: Error) => e);
    s.stop();
    expect(vi.mocked(killEngineTree)).toHaveBeenCalledWith(held.listing);
    expect(((await sent) as Error).message).toMatch(/not ready/);
    held.answer();
    await new Promise((r) => setTimeout(r, 20));
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it('ends the turn on interrupt; the session takes the next send', async () => {
    const s = await started({ model: 'agy-pro' });
    const held = heldListing();
    const sent = s.send('x', { waitForComplete: true }).catch((e: Error) => e);
    expect(s.interruptRun()).toBe(true);
    expect(((await sent) as Error).message).toMatch(/interrupted/);
    expect(s.interruptRun()).toBe(false);
    held.answer();
    await new Promise((r) => setTimeout(r, 20));
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(((await s.send('y', { waitForComplete: true })) as { text: string }).text).toBe('RAN');
  });
});

describe('a turn that fails with something to return', () => {
  type Returned = { text: string; event: Record<string, unknown> };
  const usage = { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0 };
  const refusedPart = (text: string) => ({
    lines: [
      init(),
      step(1, 'agent_response', usage),
      result(text, usage, { denied_actions: [{ action: 'command', display_name: 'Bash' }] }),
    ],
  });
  const failedPart = (error: string) => ({
    lines: [{ event: 'result', result: { conversation_id: CONV, status: 'ERROR', response: '', error, num_turns: 1 } }],
    code: 1,
  });

  it('keeps the reply agy gave before a refused tool when the continuation fails, with the failure as its error', async () => {
    const s = await started();
    script(refusedPart('FULL REVIEW: 3 bugs'), failedPart('RESOURCE_EXHAUSTED: 503 overloaded'));
    const r = (await s.send('review', { waitForComplete: true, timeout: 120_000 })) as Returned;
    expect(r.text).toBe('FULL REVIEW: 3 bugs');
    expect(r.event).toMatchObject({ is_error: true, result: 'RESOURCE_EXHAUSTED: 503 overloaded' });
    expect(r.event.permission_denials).toEqual([{ tool_name: 'Bash' }]);
  });

  it('throws the failure when no part replied', async () => {
    const s = await started();
    script(refusedPart(''), failedPart('RESOURCE_EXHAUSTED: 503 overloaded'));
    await expect(s.send('review', { waitForComplete: true, timeout: 120_000 })).rejects.toThrow(/503 overloaded/);
  });

  it('keeps both parts when the continuation reaches its deadline with a partial reply', async () => {
    const s = await started();
    script(refusedPart('part one'), { lines: [result('part two', usage, { finished_reason: 'print_timeout' })] });
    const r = (await s.send('review', { waitForComplete: true, timeout: 120_000 })) as Returned;
    expect(r.text).toBe('part one\n\npart two');
    expect(r.event).toMatchObject({ is_error: true, result: 'Timeout waiting for Antigravity response' });
  });

  it('gives a command that failed with a partial reply its failure as the error, beside the reply', async () => {
    const s = await started();
    script({ lines: [result('FINDINGS SO FAR: one', usage, { finished_reason: 'print_timeout' })] });
    expect(await s.runCommand('teamwork', 'review it')).toMatchObject({
      ok: false,
      startedTurn: true,
      text: 'FINDINGS SO FAR: one',
      error: 'Timeout waiting for Antigravity response',
    });
  });

  it('lists the images of every part of a continued turn', async () => {
    const s = await started();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-parts-'));
    vi.stubEnv('HOME', home);
    try {
      const { agyBrainDir } = await import('../agy-transcripts.js');
      const dir = path.join(agyBrainDir(), CONV);
      expect(dir.startsWith(home)).toBe(true);
      fs.mkdirSync(dir, { recursive: true });
      const made = path.join(dir, 'cat_1.jpg');
      script(refusedPart('Generated the image.'), turn('Done; could not copy it.'));
      const play = mockSpawn.getMockImplementation()!;
      mockSpawn.mockImplementationOnce((...args: unknown[]) => {
        fs.writeFileSync(made, 'jpg');
        return play(...args);
      });
      const r = (await s.send('draw a cat', { waitForComplete: true, timeout: 120_000 })) as Returned;
      expect(r.event.generated_images).toEqual([{ path: made }]);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('rejects a turn command agy refused at startup, as any turn, and still answers for the others', async () => {
    const s = await started();
    const refusal = (error: string) => ({
      lines: [{ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error, num_turns: 0 } }],
      code: 1,
    });
    script(refusal('unknown agent "zz"'), refusal('unknown agent "zz"'), refusal('/btw is interactive-only'));
    await expect(s.send('/boost fix it', { waitForComplete: true })).rejects.toThrow('unknown agent "zz"');
    await expect(s.send('/run-workflow w', { waitForComplete: true })).rejects.toThrow('unknown agent "zz"');
    const r = (await s.send('/btw hi', { waitForComplete: true })) as Returned & { localCommand?: boolean };
    expect(r).toMatchObject({ localCommand: true, event: { is_error: true, result: '/btw is interactive-only' } });
  });

  it('says that clawo added the effort, and what the sign-in lists, when agy refuses the model', async () => {
    const said =
      'invalid model selection (--model "gemini-3.8-flash" --effort "high"): --effort is not supported for model "gemini-3.8-flash"';
    const listing = {
      lines: ['gemini-4-neon-high\tNeon (High)', 'gemini-4-neon-low\tNeon (Low)', 'gemini-4-carbon-high\tC'],
    };
    const s = await started();
    script(failedPart(said), listing);
    const err = (await s.send('hi', { waitForComplete: true }).catch((e: Error) => e)) as Error;
    expect(err.message.startsWith(said)).toBe(true);
    expect(err.message).toContain('clawo added --effort high');
    expect(err.message).toContain('does not list gemini-3.8-flash; it lists gemini-4-neon, gemini-4-carbon');
    // A listing that cannot be read adds nothing, and an effort the caller set is not clawo's.
    script(failedPart(said), { lines: [], code: 1 });
    const own = (await s.send('hi', { waitForComplete: true, effort: 'high' }).catch((e: Error) => e)) as Error;
    expect(own.message).toBe(said);
  });

  it('keeps a character split across two chunks of the reply', async () => {
    const s = await started();
    const proc = mockProcess();
    mockSpawn.mockReturnValue(proc);
    const sent = s.send('hi', { waitForComplete: true });
    const line = Buffer.from(`${JSON.stringify(result('你好', usage))}`);
    const cut = line.indexOf(Buffer.from('你')) + 1;
    proc.stdout.push(line.subarray(0, cut));
    await new Promise((r) => setTimeout(r, 5));
    proc.stdout.push(line.subarray(cut));
    await new Promise((r) => setTimeout(r, 5));
    proc.stdout.push(null);
    proc.emit('close', 0);
    expect(((await sent) as Returned).text).toBe('你好');
  });
});

describe('models', () => {
  it('passes no --effort for an orchestrator model, and says so once', async () => {
    const s = await started({ model: 'gemini-pro-orchestrator-argon', effort: 'high' });
    const logs: string[] = [];
    s.on('log', (m: unknown) => logs.push(String(m)));
    script(turn('OK'), turn('OK'));
    await s.send('a', { waitForComplete: true });
    await s.send('b', { waitForComplete: true });
    expect(argsOf(0)).toEqual(expect.arrayContaining(['--model', 'gemini-pro-orchestrator-argon']));
    expect(argsOf(0)).not.toContain('--effort');
    expect(logs.filter((l) => /takes no reasoning effort/.test(l))).toHaveLength(1);
  });

  it('runs one send on another model and prices it there; the next send is back on the session model', async () => {
    const s = await started({ effort: 'low' });
    expect(s.perSendModel).toBe(true);
    const usage = { input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0 };
    script(
      { lines: [init(), step(1, 'agent_response', usage), result('OK', usage)] },
      { lines: [init(), step(3, 'agent_response', usage), result('OK', usage, { num_turns: 2 })] },
    );
    await s.send('a', { waitForComplete: true, model: 'gemini-4-hydrogen-low' });
    expect(argsOf(0)).toEqual(expect.arrayContaining(['--model', 'gemini-4-hydrogen-low']));
    expect(s.getStats().costUsd).toBeCloseTo(1.5, 6);
    await s.send('b', { waitForComplete: true });
    expect(argsOf(1)).toEqual(expect.arrayContaining(['--model', 'gemini-3.8-flash']));
    expect(s.getStats().costUsd).toBeCloseTo(1.5 + 0.75, 6);
  });

  it('switches model and effort in place', async () => {
    const s = await started();
    expect(await s.setModelLive('gemini-4-argon')).toBe(true);
    expect(await s.setEffortLive('high')).toBe(true);
    script(turn('OK'));
    await s.send('a', { waitForComplete: true });
    expect(argsOf(0)).toEqual(expect.arrayContaining(['--model', 'gemini-4-argon']));
  });
});

describe('the command head stays first', () => {
  it('puts the read-only note after the command, and none on an info command', () => {
    expect(agyPrefixPrompt('/goal Read notes.txt', AGY_READ_ONLY_NOTE, true)).toBe(
      `/goal ${AGY_READ_ONLY_NOTE}\n\nRead notes.txt`,
    );
    expect(agyPrefixPrompt('/teamwork [skip-interview] Build it', 'NOTE', true)).toBe(
      '/teamwork [skip-interview] NOTE\n\nBuild it',
    );
    expect(agyPrefixPrompt('/usage', 'NOTE', true)).toBe('/usage');
    expect(agyPrefixPrompt('/compact', 'NOTE', true)).toBe('/compact');
    expect(agyPrefixPrompt('/Users/x/file.ts is broken', 'NOTE', true)).toBe('NOTE\n\n/Users/x/file.ts is broken');
    expect(agyPrefixPrompt('/goal x', 'NOTE', false)).toBe('NOTE\n\n/goal x');
  });

  it('puts appendSystemPrompt after the command of a first message', async () => {
    const s = await started({ appendSystemPrompt: 'Be brief.' });
    script(turn('OK'));
    await s.send('/goal Do the thing', { waitForComplete: true });
    expect(argsOf(0)[1]).toBe('/goal Be brief.\n\n---\n\nDo the thing');
  });

  it('warns once when a /word reached the model as text', async () => {
    const s = await started();
    const logs: string[] = [];
    s.on('log', (m: unknown) => logs.push(String(m)));
    script(turn('a theme?'), turn('again'));
    await s.send('/theme dark', { waitForComplete: true });
    await s.send('/theme light', { waitForComplete: true });
    expect(logs.filter((l) => /\/theme is not an agy command/.test(l))).toHaveLength(1);
  });
});

describe('plan', () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-plan-'));
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it('sends /plan and answers with the plan agy wrote', async () => {
    const planFile = path.join(home, 'brain', CONV, 'plan.md');
    fs.mkdirSync(path.dirname(planFile), { recursive: true });
    fs.writeFileSync(planFile, '# Plan\n\n1. Create p.txt\n');
    const s = await started({ sandboxMode: 'read-only' });
    const usage = { input_tokens: 23_000, output_tokens: 400, cache_read_tokens: 0 };
    const write = { tool_name: 'write_file', tool_info: { name: 'write_file', parameters: { Path: planFile } } };
    script({
      lines: [
        init({ expanded_commands: [{ name: 'plan', type: 'system' }] }),
        step(1, 'agent_response', usage),
        step(3, 'tool', undefined, write),
        result(`The plan is in [plan.md](file://${planFile}); approve it to proceed.`, usage),
      ],
    });
    const r = (await s.send('Create p.txt containing hi.', { waitForComplete: true, plan: true })) as {
      text: string;
      event: Record<string, unknown>;
    };
    expect(argsOf(0)[1]).toBe(`/plan ${AGY_READ_ONLY_NOTE}\n\nCreate p.txt containing hi.`);
    expect(r.text).toBe('# Plan\n\n1. Create p.txt');
    expect(r.event.plan).toEqual({ path: planFile, text: '# Plan\n\n1. Create p.txt\n' });
  });
});

describe('member spend', () => {
  let home: string;
  const MEMBER = '74ec30b9-fd58-49ba-b6b0-6eb2b6674ce2';
  const WORKER = '5bee73a6-0c13-4cc3-b0c6-422210c1f44b';
  const transcript = (id: string, lines: unknown[]) => {
    const file = path.join(
      home,
      '.gemini',
      'antigravity-cli',
      'brain',
      id,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    return file;
  };
  const request = (step_index: number, model: string, input: number, cache: number, output: number) => ({
    step_index,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    model,
    input_tokens: input,
    cache_read_tokens: cache,
    output_tokens: output,
  });
  // agy 1.6.4: a turn stopped at its deadline in its first request reports no usage; the transcript has it, CANCELED.
  it('counts a request its deadline cut short, and none of the turns before', async () => {
    const at = (ms: number) => new Date(Date.now() + ms).toISOString().replace(/\.\d+/, '');
    transcript(CONV, [
      { ...request(1, 'gemini-4-carbon-high', 500_000, 0, 500_000), created_at: at(-60_000) },
      { ...request(3, 'gemini-4-carbon-high', 24_544, 0, 10_890), created_at: at(0), status: 'CANCELED' },
    ]);
    const s = await started({ model: 'gemini-4-carbon-high' });
    script({ lines: [result('', {}, { finished_reason: 'print_timeout' })], code: 3 });
    await expect(s.send('hard question', { waitForComplete: true })).rejects.toThrow(/Timeout/);
    const stats = s.getStats();
    expect(stats).toMatchObject({ tokensIn: 24_544, tokensOut: 10_890 });
    const p = getModelPricing('gemini-4-carbon');
    expect(stats.costUsd).toBeCloseTo((24_544 * p.input + 10_890 * p.output) / 1e6, 3);
  });

  let savedHome: string | undefined;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-members-'));
    savedHome = process.env.HOME;
    process.env.HOME = home;
  });
  afterEach(() => {
    process.env.HOME = savedHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("adds the members' spend, each request at its own model, once", async () => {
    const coordinator = transcript(MEMBER, [
      request(1, 'gemini-4-hydrogen-tiered-high', 1_000_000, 0, 0),
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        content: `Created the following subagent:\n{\n  "conversationId": "${WORKER}"\n}`,
      },
    ]);
    transcript(WORKER, [request(1, 'gemini-3.8-flash-low', 1_000_000, 0, 0)]);
    const s = await started({ resumeSessionId: CONV });
    const usage = { input_tokens: 30_000, output_tokens: 300, cache_read_tokens: 0 };
    const delegation = {
      tool_name: 'invoke_subagent',
      subagent_info: { subagents: [{ conversation_id: MEMBER, log_uri: `file://${coordinator}` }] },
    };
    script(
      {
        lines: [
          init({ expanded_commands: [{ name: 'teamwork', type: 'system' }] }),
          step(1, 'agent_response', usage),
          step(2, 'subagent', undefined, delegation),
          result('Team done', usage),
        ],
      },
      turn('OK', { input_tokens: 1_000, output_tokens: 1, cache_read_tokens: 0 }),
    );
    const r = (await s.send('/teamwork [skip-interview] go', { waitForComplete: true })) as {
      event: Record<string, unknown>;
    };
    expect(r.event.member_usage).toMatchObject({ conversations: 2, tokensIn: 2_000_000 });
    const stats = s.getStats();
    expect(stats.tokensIn).toBe(2_030_000);
    // 1M at Hydrogen's $1.5, 1M at Flash's $0.75, the parent's own 30K + 300 at Flash.
    expect(stats.costUsd).toBeCloseTo(1.5 + 0.75 + 0.0225 + 0.001125, 4);
    await s.send('next', { waitForComplete: true });
    expect(s.getStats().tokensIn).toBe(2_031_000);
  });
});

describe("a turn on agy's own default", () => {
  let home: string;
  let savedHome: string | undefined;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-default-'));
    savedHome = process.env.HOME;
    process.env.HOME = home;
  });
  afterEach(() => {
    process.env.HOME = savedHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const transcriptOf = (model: string) => {
    const file = path.join(
      home,
      '.gemini',
      'antigravity-cli',
      'brain',
      CONV,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      model,
      input_tokens: 1_000_000,
      cache_read_tokens: 0,
      output_tokens: 0,
    };
    fs.writeFileSync(file, JSON.stringify(line) + '\n');
  };
  // agy 1.6.1's stream names no model: its `init` carries none.
  const usage = { input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0 };
  const quietTurn = {
    lines: [
      { event: 'init', conversation_id: CONV, init: {} },
      step(0, 'user_input'),
      step(1, 'agent_response', usage),
      result('ok', usage),
    ],
  };

  it('is recorded and priced at the model its transcript says it ran on', async () => {
    transcriptOf('gemini-4-hydrogen-high');
    script(quietTurn);
    const s = await started({ model: undefined });
    const r = (await s.send('go', { waitForComplete: true })) as { event: Record<string, unknown> };
    expect(r.event.model).toBe('gemini-4-hydrogen-high');
    expect(s.getCost().model).toBe('gemini-4-hydrogen-high');
    // 1M input tokens at Hydrogen's $1.5, not the fallback's rate.
    expect(s.getStats().costUsd).toBeCloseTo(1.5, 6);
  });

  it('falls back to Gemini 4 Neon when no transcript says', async () => {
    script(quietTurn);
    const s = await started({ model: undefined });
    await s.send('go', { waitForComplete: true });
    expect(s.getCost().model).toBe('gemini-4-neon');
    expect(s.getStats().costUsd).toBeCloseTo(3, 6);
  });

  /** The transcript's requests, one per step: [step, model, input tokens]. */
  const transcriptWith = (requests: Array<[number, string, number]>) => {
    const file = path.join(
      home,
      '.gemini',
      'antigravity-cli',
      'brain',
      CONV,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = requests.map(([step_index, model, input_tokens]) => ({
      step_index,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      model,
      input_tokens,
      cache_read_tokens: 0,
      output_tokens: 0,
    }));
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  };
  const quietTurnAt = (first: number) => ({
    lines: [
      { event: 'init', conversation_id: CONV, init: {} },
      step(first, 'user_input'),
      step(first + 1, 'agent_response', usage),
      result('ok', usage),
    ],
  });

  it('reads every turn from the transcript, not only the first', async () => {
    script(quietTurnAt(0), quietTurnAt(2));
    const s = await started({ model: undefined });
    transcriptWith([[1, 'gemini-4-hydrogen-high', 1_000_000]]);
    await s.send('one', { waitForComplete: true });
    transcriptWith([
      [1, 'gemini-4-hydrogen-high', 1_000_000],
      [3, 'gemini-4-neon-medium', 1_000_000],
    ]);
    const r = (await s.send('two', { waitForComplete: true })) as { event: Record<string, unknown> };
    // The second turn ran on Neon: recorded and priced as Neon ($3), after Hydrogen's $1.5.
    expect(r.event.model).toBe('gemini-4-neon-medium');
    expect(s.getCost().model).toBe('gemini-4-neon-medium');
    expect(s.getStats().costUsd).toBeCloseTo(4.5, 6);
  });

  it("prices a team tier's model (-tiered) at its base model, on every turn", async () => {
    script(quietTurnAt(0), quietTurnAt(2));
    const s = await started({ model: undefined });
    transcriptWith([[1, 'gemini-4-hydrogen-tiered-high', 1_000_000]]);
    await s.send('one', { waitForComplete: true });
    expect(s.getCost().pricing.inputPer1M).toBe(1.5);
    transcriptWith([
      [1, 'gemini-4-hydrogen-tiered-high', 1_000_000],
      [3, 'gemini-4-hydrogen-tiered-high', 1_000_000],
    ]);
    await s.send('two', { waitForComplete: true });
    expect(s.getStats().costUsd).toBeCloseTo(3, 6);
  });

  it('prices what the transcript has not written yet at the model the turn ran on', async () => {
    script(quietTurn);
    const s = await started({ model: undefined });
    transcriptWith([[1, 'gemini-4-hydrogen-high', 500_000]]);
    await s.send('go', { waitForComplete: true });
    // 1M tokens in the stream, 500K of them in the transcript: all at Hydrogen's $1.5, none at Neon's $3.
    expect(s.getStats().costUsd).toBeCloseTo(1.5, 6);
  });
});

describe('Orchestrator roles', () => {
  let home: string;
  let savedHome: string | undefined;
  const MODELS = {
    lines: [
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
      'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
      'gemini-pro-orchestrator\tOrchestrator (Carbon)',
    ],
  };
  const transcriptOf = (requests: Array<[number, string]>) => {
    const file = path.join(
      home,
      '.gemini',
      'antigravity-cli',
      'brain',
      CONV,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines = requests.map(([step_index, model]) => ({
      step_index,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      model,
      input_tokens: 1_000,
      cache_read_tokens: 0,
      output_tokens: 10,
    }));
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  };
  const orchestratorTurn = (text: string) => {
    const usage = { input_tokens: 3_000, output_tokens: 30, cache_read_tokens: 0 };
    return {
      lines: [
        init({ model: 'gemini-pro-orchestrator' }),
        step(0, 'user_input'),
        step(1, 'agent_response', usage),
        result(text, usage),
      ],
    };
  };
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-orch-'));
    savedHome = process.env.HOME;
    process.env.HOME = home;
  });
  afterEach(() => {
    process.env.HOME = savedHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("go into --settings as agy's labels, beside the permission mode's, and run on the Orchestrator", async () => {
    script(MODELS, orchestratorTurn('done'));
    const s = await started({
      orchestratorRoles: { planner: 'gemini-4-neon-high', executor: 'claude-sonnet-5-5' },
      permissionMode: 'default',
    });
    expect(argsOf(0)).toEqual(['models']);
    await s.send('build it', { waitForComplete: true });
    const args = argsOf(1);
    expect(args[args.indexOf('--model') + 1]).toBe('gemini-pro-orchestrator');
    expect(JSON.parse(args[args.indexOf('--settings') + 1])).toEqual({
      agentMode: '',
      orchestrator: { planner: 'Gemini 4 Neon (High)', executor: 'Claude Sonnet 5.5 (High)' },
    });
  });

  it('take a label as it is, and refuse at start a model agy does not list', async () => {
    script(MODELS, orchestratorTurn('done'));
    const s = await started({ orchestratorRoles: { executor: 'Claude Sonnet 5.5 (High)' } });
    await s.send('go', { waitForComplete: true });
    const args = argsOf(1);
    expect(JSON.parse(args[args.indexOf('--settings') + 1])).toEqual({
      orchestrator: { executor: 'Claude Sonnet 5.5 (High)' },
    });
    script(MODELS);
    await expect(started({ orchestratorRoles: { executor: 'gpt-5.5' } })).rejects.toThrow(
      /agy lists no model 'gpt-5.5'/,
    );
  });

  it('say what the turn ran on, and that agy put its own executor in place of the one asked for', async () => {
    script(MODELS, orchestratorTurn('done'));
    const s = await started({
      orchestratorRoles: { planner: 'gemini-4-neon-high', executor: 'claude-sonnet-5-5-high' },
    });
    const logs: string[] = [];
    s.on('log', (m: unknown) => logs.push(String(m)));
    transcriptOf([
      [1, 'gemini-4-neon-high'],
      [2, 'gemini-4-hydrogen-high'],
      [3, 'gemini-4-hydrogen-high'],
    ]);
    await s.send('go', { waitForComplete: true });
    expect(s.getStats().orchestratorRoles).toEqual({
      planner: 'gemini-4-neon-high',
      executor: 'gemini-4-hydrogen-high',
    });
    expect(logs.some((l) => /executor ran on gemini-4-hydrogen-high, not claude-sonnet-5-5-high/.test(l))).toBe(true);
  });
});

describe('the read-only note names what the model has', () => {
  it('names read_file and the default commands, never the four tools agy 1.5.25 lists but does not give the model', () => {
    expect(AGY_READ_ONLY_NOTE).toContain('`read_file`');
    expect(AGY_READ_ONLY_NOTE).toContain(
      'shell commands other than `grep`, `ls`, `git ls-files`, `git cat-file`, `wc`',
    );
    for (const t of ['view_file', 'grep_search', 'list_dir', 'find_by_name'])
      expect(AGY_READ_ONLY_NOTE).not.toContain(t);
    expect(AGY_READ_ONLY_COMMANDS).toEqual(['grep', 'ls', 'git ls-files', 'git cat-file', 'wc']);
    // With no command at all (not a read-only session's case), the note says so and asks for paths.
    const bare = agyReadOnlyNote();
    expect(bare).toContain('shell commands and file edits are refused');
    expect(bare).toContain('ask for them in your answer');
  });

  it('names the commands the settings allow instead of saying every command is refused', () => {
    const note = agyReadOnlyNote(['grep', 'git ls-files']);
    expect(note).toContain('shell commands other than `grep`, `git ls-files`');
    expect(note).toContain('list and search with the commands above');
    expect(note).not.toContain('ask for them in your answer');
    expect(agyDenialContinuation(['run_command'], true, ['grep'])).toContain('running only `grep`, plainly');
    expect(agyDenialContinuation(['run_command'], true)).toContain('asking in your answer for paths you lack');
  });

  it('reads command(...) rules from inline or file settings, and nothing from what it cannot read', () => {
    const inline = JSON.stringify({
      permissions: { allow: ['command(grep)', 'command( ls )', 'read(*)', 'command(*)', 'command(grep)'] },
    });
    expect(agyAllowedCommands(inline)).toEqual(['grep', 'ls']);
    const file = path.join(os.tmpdir(), `agy-settings-${process.pid}.json`);
    fs.writeFileSync(file, JSON.stringify({ permissions: { allow: ['command(git cat-file)'] } }));
    try {
      expect(agyAllowedCommands(file)).toEqual(['git cat-file']);
    } finally {
      fs.unlinkSync(file);
    }
    expect(agyAllowedCommands(undefined)).toEqual([]);
    expect(agyAllowedCommands('{not json')).toEqual([]);
    expect(agyAllowedCommands(JSON.stringify({ permissions: { allow: 'command(grep)' } }))).toEqual([]);
  });

  it("allows the default commands on a read-only turn, beside the caller's own rules, and names them all", async () => {
    const s = await started({
      sandboxMode: 'read-only',
      settings: JSON.stringify({
        permissions: { allow: ['command(rg)', 'command(grep)'], deny: ['command(rm)'] },
        theme: 'x',
      }),
    });
    const usage = { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 };
    script({ lines: [init(), result('q7.txt line 1', usage)] });
    await s.send('Which files mention needle?', { waitForComplete: true });
    const args = argsOf(0);
    expect(args).toEqual(expect.arrayContaining(['--mode', 'plan']));
    expect(JSON.parse(args[args.indexOf('--settings') + 1])).toEqual({
      theme: 'x',
      permissions: {
        deny: ['command(rm)'],
        allow: [
          'command(rg)',
          'command(grep)',
          'command(ls)',
          'command(git ls-files)',
          'command(git cat-file)',
          'command(wc)',
        ],
      },
    });
    const prompt = args[1];
    expect(prompt).toContain('shell commands other than `grep`, `ls`, `git ls-files`, `git cat-file`, `wc`, `rg`');
    expect(prompt.endsWith('\n\nWhich files mention needle?')).toBe(true);
    s.stop();
  });

  it("allows the default commands with no settings of the caller's, and none on a session that is not read-only", async () => {
    const usage = { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 };
    const ro = await started({ sandboxMode: 'read-only' });
    script({ lines: [init(), result('ok', usage)] });
    await ro.send('hi', { waitForComplete: true });
    const a = argsOf(0);
    expect(JSON.parse(a[a.indexOf('--settings') + 1])).toEqual({
      permissions: {
        allow: ['command(grep)', 'command(ls)', 'command(git ls-files)', 'command(git cat-file)', 'command(wc)'],
      },
    });
    ro.stop();
    mockSpawn.mockClear();
    const rw = await started({ settings: JSON.stringify({ permissions: { allow: ['command(grep)'] } }) });
    script({ lines: [init(), result('ok', usage)] });
    await rw.send('hi', { waitForComplete: true });
    const b = argsOf(0);
    expect(JSON.parse(b[b.indexOf('--settings') + 1])).toEqual({ permissions: { allow: ['command(grep)'] } });
    expect(b[1]).not.toContain('read-only');
    rw.stop();
    // Settings that cannot be read fail a read-only turn: running without the rules would leave the agent blind.
    const bad = await started({ sandboxMode: 'read-only', settings: '{not json' });
    script({ lines: [init(), result('ok', usage)] });
    await expect(bad.send('hi', { waitForComplete: true })).rejects.toThrow(/for a read-only session/);
    bad.stop();
  });
});

describe('generated images', () => {
  let home: string;
  let savedHome: string | undefined;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-images-'));
    savedHome = process.env.HOME;
    process.env.HOME = home;
  });
  afterEach(() => {
    process.env.HOME = savedHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("returns the images the turn's generate_image saved in the conversation's folder, and none it found there", async () => {
    const folder = path.join(home, '.gemini', 'antigravity-cli', 'brain', CONV);
    fs.mkdirSync(path.join(folder, '.system_generated'), { recursive: true });
    // From an earlier turn: there before this one starts.
    fs.writeFileSync(path.join(folder, 'earlier_1796000000000.jpg'), 'x');
    const made = path.join(folder, 'blue_square_1796866881997.jpg');
    const s = await started({ resumeSessionId: CONV });
    mockSpawn.mockImplementation(() => {
      const proc = mockProcess();
      setTimeout(() => {
        // The image-generator subagent writes the image while the turn runs; a screenshot under
        // .system_generated is not an image the turn generated.
        fs.writeFileSync(made, 'jpg');
        fs.writeFileSync(path.join(folder, '.system_generated', 'shot.png'), 'png');
        for (const l of turn('Generated it.').lines) proc.stdout.push(`${JSON.stringify(l)}\n`);
        proc.stdout.push(null);
        proc.emit('close', 0);
      }, 5);
      return proc;
    });
    const r = (await s.send('Draw a blue square.', { waitForComplete: true })) as { event: Record<string, unknown> };
    expect(r.event.generated_images).toEqual([{ path: made }]);
    script(turn('ok'));
    const again = (await s.send('Say ok.', { waitForComplete: true })) as { event: Record<string, unknown> };
    expect(again.event.generated_images).toBeUndefined();
    expect(s.mediaGeneration.images).toMatch(/generate_image/);
  });
});
