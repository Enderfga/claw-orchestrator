/**
 * The cursor engine when `cursor-agent` runs the unified Grok CLI (2.0.13): the
 * Cursor CLI switched its commands to it. Its `--version` names `[unified]`; the
 * read-only boundary is grok's OS sandbox, the effort is `--effort`, the plan of
 * a plan turn is in the file `CreatePlan` names, and a native goal is refused.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const mockSpawn = vi.fn();
const mockExec = vi.fn();
vi.mock('../engine-spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../engine-spawn.js')>()),
  spawnEngine: (...args: unknown[]) => mockSpawn(...args),
  execEngine: (...args: unknown[]) => mockExec(...args),
}));

const testTmp = mkdtempSync(join(tmpdir(), 'cursor-unified-test-'));
const configHome = join(testTmp, 'home');
mkdirSync(configHome, { recursive: true });
const savedTmpdir = process.env.TMPDIR;
process.env.CURSOR_CONFIG_DIR = configHome;
process.env.TMPDIR = testTmp;
afterAll(() => {
  delete process.env.CURSOR_CONFIG_DIR;
  if (savedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmpdir;
  rmSync(testTmp, { recursive: true, force: true });
});

const { PersistentCursorSession, cursorFunctionPlanText, parseCursorPlanFile, cursorGeneratedMedia } =
  await import('../persistent-cursor-session.js');
const { CursorNativeGoalUnavailable } = await import('../cursor-goal-session.js');

const UNIFIED = 'grok 2.0.13 (c886b8920efa, public 1.0.104) [unified]\n';
/** A project outside the temp directory, which grok's read-only sandbox leaves writable, wherever the checkout is. */
const PROJECT = '/usr';

type MockProc = EventEmitter & {
  stdout: Readable;
  stderr: EventEmitter & { destroy: ReturnType<typeof vi.fn> };
  stdin: { on: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
  kill: ReturnType<typeof vi.fn>;
  pid?: number;
  exitCode: null;
};

function createMockProcess(): MockProc {
  const proc = new EventEmitter() as MockProc;
  proc.stdout = new Readable({ read() {} });
  (proc.stdout as Readable & { destroy: unknown }).destroy = vi.fn();
  const stderr = new EventEmitter() as MockProc['stderr'];
  stderr.destroy = vi.fn();
  proc.stderr = stderr;
  proc.stdin = { on: vi.fn(), end: vi.fn() };
  proc.kill = vi.fn();
  proc.exitCode = null;
  return proc;
}

describe('the cursor engine on the unified Grok CLI', () => {
  const procs: MockProc[] = [];

  beforeEach(() => {
    mockSpawn.mockReset();
    mockExec.mockReset();
    procs.length = 0;
    mockExec.mockImplementation(async (_bin: string, args: string[]) =>
      args[0] === '--version' ? { stdout: UNIFIED, stderr: '' } : { stdout: '', stderr: '' },
    );
    mockSpawn.mockImplementation(() => {
      const proc = createMockProcess();
      procs.push(proc);
      return proc;
    });
  });

  const argsOf = (i = -1) => mockSpawn.mock.calls.at(i)![1] as string[];
  const optsOf = (i = -1) => mockSpawn.mock.calls.at(i)![2] as { cwd?: string };
  const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
  const started = async (config: Record<string, unknown> = {}) => {
    const session = new PersistentCursorSession({
      name: 't',
      cwd: PROJECT,
      permissionMode: 'bypassPermissions',
      ...config,
    } as never);
    await session.start();
    return session;
  };
  const result = { type: 'result', subtype: 'success', result: '', usage: { inputTokens: 1, outputTokens: 1 } };
  const turn = async (
    session: InstanceType<typeof PersistentCursorSession>,
    message: string,
    lines: unknown[] = [result],
    opts: Record<string, unknown> = {},
  ) => {
    const before = mockSpawn.mock.calls.length;
    const sent = session.send(message, { waitForComplete: true, ...opts });
    await vi.waitFor(() => expect(mockSpawn.mock.calls.length).toBeGreaterThan(before));
    const p = procs.at(-1)!;
    for (const l of lines) p.stdout.push(JSON.stringify(l) + '\n');
    setTimeout(() => {
      p.stdout.push(null);
      p.emit('close', 0);
    }, 5);
    return sent;
  };

  it("holds a read-only session with grok's read-only sandbox, run in the project", async () => {
    const session = await started({ sandboxMode: 'read-only' });
    await turn(session, 'look');
    const args = argsOf();
    expect(flag(args, '--mode')).toBe('ask');
    expect(flag(args, '--sandbox')).toBe('read-only');
    expect(args).not.toContain('--force');
    // The unified Grok CLI ignores `.cursor/cli.json`, so no deny-config directory stands in as cwd.
    expect(optsOf().cwd).toBe(PROJECT);
    session.stop();
  });

  it('sandboxes a plan send the same way', async () => {
    const session = await started();
    await turn(session, 'plan it', [result], { plan: true });
    expect(flag(argsOf(), '--mode')).toBe('plan');
    expect(flag(argsOf(), '--sandbox')).toBe('read-only');
    session.stop();
  });

  it('refuses read-only on a project under the temp directory, which the sandbox leaves writable', async () => {
    const session = await started({ sandboxMode: 'read-only', cwd: join(testTmp, 'project') });
    await expect(session.send('look', { waitForComplete: true })).rejects.toThrow(
      /cannot protect a project under the temp directory/,
    );
    expect(mockSpawn).not.toHaveBeenCalled();
    session.stop();
  });

  it("runs workspace-write in grok's workspace sandbox, never with --force", async () => {
    const session = await started({ sandboxMode: 'workspace-write' });
    await turn(session, 'edit');
    expect(flag(argsOf(), '--sandbox')).toBe('workspace');
    expect(argsOf()).not.toContain('--force');
    session.stop();
  });

  it('stops a sandboxed turn grok could not sandbox', async () => {
    const session = await started({ sandboxMode: 'read-only' });
    const sent = session.send('look', { waitForComplete: true });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());
    procs.at(-1)!.stderr.emit('data', Buffer.from('warning: sandbox could not be applied: no seatbelt\n'));
    await expect(sent).rejects.toThrow(/could not apply its read-only sandbox/);
    session.stop();
  });

  it('passes the effort as --effort, with the model as given and no model listing', async () => {
    const session = await started({ model: 'claude-opus-5-5', effort: 'high' });
    await turn(session, 'a');
    expect(flag(argsOf(), '--model')).toBe('claude-opus-5-5');
    expect(flag(argsOf(), '--effort')).toBe('high');
    await turn(session, 'b', [result], { effort: 'ultra' });
    expect(flag(argsOf(), '--effort')).toBe('xhigh');
    expect(mockExec.mock.calls.some((c) => (c[1] as string[])[0] === 'models')).toBe(false);
    session.stop();
  });

  it('reads the build once while the command still resolves to the same file', async () => {
    const session = await started();
    await turn(session, 'a');
    await turn(session, 'b');
    expect(mockExec.mock.calls.filter((c) => (c[1] as string[])[0] === '--version')).toHaveLength(1);
    session.stop();
  });

  it('refuses a native goal process: its /goal reports no state', async () => {
    const session = await started();
    await expect(
      session.send('/goal ship it', { waitForComplete: true, goalRun: true } as never),
    ).rejects.toBeInstanceOf(CursorNativeGoalUnavailable);
    expect(mockSpawn).not.toHaveBeenCalled();
    session.stop();
  });

  it('puts the plan a plan turn writes to its plan file into the reply', async () => {
    const plans = join(testTmp, 'plans');
    mkdirSync(plans, { recursive: true });
    const file = join(plans, 'probe.plan.md');
    writeFileSync(
      file,
      [
        '---',
        'name: Probe',
        'overview: Two steps.',
        'todos:',
        '  - id: one',
        '    content: "Write: the file"',
        '    status: completed',
        '  - id: two',
        '    content: Run the check',
        '    status: pending',
        'isProject: false',
        '---',
        '',
        '# Probe plan',
        '',
        'Body of the plan.',
      ].join('\n'),
    );
    const call = {
      function: {
        name: 'CreatePlan',
        arguments: JSON.stringify({ name: 'Probe', overview: 'Two steps.' }),
        result: { success: { planUri: pathToFileURL(file).href } },
      },
    };
    const session = await started({ permissionMode: 'plan' });
    const reply = (await turn(session, 'plan', [
      { type: 'tool_call', subtype: 'started', tool_call: { function: { name: 'CreatePlan', arguments: '{}' } } },
      { type: 'tool_call', subtype: 'completed', tool_call: call },
      result,
    ])) as { text: string };
    expect(reply.text).toContain('Two steps.');
    expect(reply.text).toContain('# Probe plan');
    expect(reply.text).toContain('Body of the plan.');
    expect(reply.text).toContain('- [x] Write: the file');
    expect(reply.text).toContain('- [ ] Run the check');
    // A tool call is counted once, and one whose result is an error counts as errored.
    expect(session.getStats().toolCalls).toBe(1);
    session.stop();
  });

  it('takes the text once when the complete message before a tool call looks like a delta', async () => {
    const say = (text: string, ts: number) => ({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text }] },
      session_id: 's',
      timestamp_ms: ts,
    });
    const session = await started();
    const reply = (await turn(session, 'go', [
      say('Looking', 1),
      say(' first.\n', 1),
      // The complete message, as 2.0.13 writes it: a timestamp, no model_call_id.
      say('Looking first.\n', 2),
      { type: 'tool_call', subtype: 'started', tool_call: { function: { name: 'glob', arguments: '{}' } } },
      { type: 'tool_call', subtype: 'completed', tool_call: { function: { name: 'glob', arguments: '{}' } } },
      say('Done', 3),
      say('.', 3),
      say('Done.', 4),
      result,
    ])) as { text: string };
    expect(reply.text).toBe('Looking first.\nDone.');
    session.stop();
  });

  it('returns the image its image tool saved on the result event', async () => {
    const session = await started();
    let event: Record<string, unknown> | undefined;
    session.on('result', (e: Record<string, unknown>) => (event = e));
    await turn(session, 'draw', [
      {
        type: 'tool_call',
        subtype: 'completed',
        tool_call: {
          function: {
            name: 'image_gen',
            arguments: JSON.stringify({ prompt: 'a duck' }),
            result: { success: { type: 'ImageGen', path: '/g/duck.jpg', filename: 'duck.jpg' } },
          },
        },
      },
      result,
    ]);
    expect(event?.generated_images).toEqual([{ path: '/g/duck.jpg', revisedPrompt: 'a duck' }]);
    expect(event).not.toHaveProperty('generated_videos');
    session.stop();
  });

  it('counts a function call whose result is an error as an errored tool', async () => {
    const session = await started();
    await turn(session, 'write', [
      { type: 'tool_call', subtype: 'started', tool_call: { function: { name: 'write', arguments: '{}' } } },
      {
        type: 'tool_call',
        subtype: 'completed',
        tool_call: { function: { name: 'write', arguments: '{}', result: { error: { message: 'denied' } } } },
      },
      result,
    ]);
    expect(session.getStats().toolErrors).toBe(1);
    session.stop();
  });
});

describe('plan files and function tool calls', () => {
  it('reads a plan file: front matter todos, the markdown after it', () => {
    const parsed = parseCursorPlanFile(
      "---\nname: X\ntodos:\n  - id: a\n    content: 'It''s first'\n    status: pending\n---\n# Title\n\nText\n",
    );
    expect(parsed.body).toBe('# Title\n\nText');
    expect(parsed.todos).toEqual([{ id: 'a', content: "It's first", status: 'pending' }]);
    expect(parseCursorPlanFile('# No front matter').body).toBe('# No front matter');
  });

  it("falls back to the call's own name and overview when the plan file cannot be read", () => {
    const text = cursorFunctionPlanText({
      function: {
        name: 'CreatePlan',
        arguments: JSON.stringify({ name: 'Gone', overview: 'Overview only.' }),
        result: { success: { planUri: 'file:///nonexistent/gone.plan.md' } },
      },
    });
    expect(text).toBe('## Gone\n\nOverview only.');
    expect(cursorFunctionPlanText({ function: { name: 'grep', arguments: '{}' } })).toBeUndefined();
    expect(cursorFunctionPlanText({ shellToolCall: { args: {} } })).toBeUndefined();
  });
});

describe("Cursor's media tools", () => {
  it("reads the Cursor CLI's image and video calls and the unified Grok CLI's", () => {
    expect(
      cursorGeneratedMedia({
        generateImageToolCall: {
          args: { description: 'a leaf' },
          result: { success: { filePath: '/c/leaf.jpg', imageData: '...' } },
        },
      }),
    ).toEqual({ kind: 'image', path: '/c/leaf.jpg', prompt: 'a leaf' });
    expect(
      cursorGeneratedMedia({
        generateVideoToolCall: { result: { success: { filePath: '/c/clip.mp4', durationSeconds: 3 } } },
      }),
    ).toEqual({ kind: 'video', path: '/c/clip.mp4' });
    expect(
      cursorGeneratedMedia({
        function: {
          name: 'image_to_video',
          arguments: '{}',
          result: { success: { type: 'ImageToVideo', path: '/g/v.mp4' } },
        },
      }),
    ).toEqual({ kind: 'video', path: '/g/v.mp4' });
    // A failed generation saved nothing; other tools are not media.
    expect(
      cursorGeneratedMedia({ generateImageToolCall: { result: { error: { error: 'refused' } } } }),
    ).toBeUndefined();
    expect(cursorGeneratedMedia({ shellToolCall: { args: {}, result: { success: {} } } })).toBeUndefined();
  });
});
