/**
 * The `acp` engine against a real ACP agent process: the scripted fixture in
 * fixtures/acp-agent.mjs, spoken to over stdio through the SDK, as `kimi acp`
 * or `opencode acp` would be.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PersistentAcpSession } from '../persistent-acp-session.js';
import '../qoder-acp-extension.js';
import { validatePreset, resolveAcpAgent, resolveCustomEngine, _resetEnginePresetCache } from '../engine-presets.js';
import { __rejectCustomEngineOverHttpForTest as rejectOverHttp } from '../embedded-server.js';
import type { AcpAgentConfig, SessionConfig, TurnResult } from '../types.js';
import { toolStream } from './helpers/tool-stream.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
const live: PersistentAcpSession[] = [];

function agent(env: Record<string, string> = {}): AcpAgentConfig {
  return { name: 'fixture', command: process.execPath, args: [FIXTURE], env };
}

async function open(over: Partial<SessionConfig> = {}, env: Record<string, string> = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-acp-'));
  const s = new PersistentAcpSession({ name: 'acp-test', cwd, acpAgent: agent(env), ...over } as SessionConfig);
  live.push(s);
  await s.start();
  return s;
}

const turn = async (s: PersistentAcpSession, text: string, timeout?: number) =>
  (await s.send(text, { waitForComplete: true, timeout })) as TurnResult;

afterEach(() => {
  for (const s of live.splice(0)) s.stop();
});

describe('acp engine', () => {
  it('redacts secrets from what the agent writes to stderr', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-acp-'));
    const s = new PersistentAcpSession({
      name: 'acp-test',
      cwd,
      acpAgent: agent({ FIXTURE_STDERR: 'login: ANTHROPIC_API_KEY=sk-ant-0123456789abcdef' }),
    } as SessionConfig);
    live.push(s);
    const logs: string[] = [];
    s.on('log', (line: string) => logs.push(line));
    await s.start();
    await turn(s, 'hello');
    expect(logs.join('')).toContain('ANTHROPIC_API_KEY=***');
    expect(logs.join('')).not.toContain('0123456789abcdef');
  });

  it('puts the system prompts at the top of the first message of a new session only', async () => {
    const s = await open({ systemPrompt: 'SYS', appendSystemPrompt: 'CHARTER' });
    const first = await turn(s, 'hello');
    expect(first.text).toMatch(/^echo:SYS\n\nCHARTER\n\n---\n\nhello turn=1/);
    const second = await turn(s, 'again');
    expect(second.text).toMatch(/^echo:again turn=2/);
  });

  it('opens a new agent session on newConversation, on the same process, with the instructions again', async () => {
    const s = await open({ appendSystemPrompt: 'CHARTER' });
    await turn(s, 'hello');
    const before = s.agentSessionId;
    const pid = s.pid;
    expect((await s.contextBreakdown())?.totalTokens).toBe(500);
    await s.newConversation();
    expect(s.agentSessionId).not.toBe(before);
    expect(s.pid).toBe(pid);
    expect(await s.contextBreakdown()).toBeUndefined();
    const fresh = await turn(s, 'again');
    expect(fresh.text).toMatch(new RegExp(`^echo:CHARTER\\n\\n---\\n\\nagain turn=1 session=${s.agentSessionId}`));
  });

  it('refuses sandboxMode read-only instead of running writable under that label', () => {
    const cwd = os.tmpdir();
    expect(
      () => new PersistentAcpSession({ name: 'ro', cwd, acpAgent: agent(), sandboxMode: 'read-only' } as SessionConfig),
    ).toThrow(/cannot be held to sandboxMode 'read-only'/);
    expect(
      () =>
        new PersistentAcpSession({
          name: 'ww',
          cwd,
          acpAgent: agent(),
          sandboxMode: 'workspace-write',
        } as SessionConfig),
    ).not.toThrow();
  });

  it('runs turns on one agent session and keeps its accounting', async () => {
    const s = await open();
    const chunks: string[] = [];
    const first = (await s.send('hello', {
      waitForComplete: true,
      callbacks: { onText: (c) => chunks.push(c) },
    })) as TurnResult;
    const id = s.agentSessionId!;
    expect(first.text).toBe(`echo:hello turn=1 session=${id}`);
    expect(chunks.join('')).toBe(first.text);
    expect(first.event).toMatchObject({ type: 'result', subtype: 'success', stop_reason: 'end_turn' });

    const second = await turn(s, 'again');
    expect(second.text).toContain(`turn=2 session=${id}`);
    const stats = s.getStats();
    expect(stats).toMatchObject({
      turns: 2,
      turnsSucceeded: 2,
      toolCalls: 2,
      toolErrors: 0,
      // Usage is the session's running total, so it is taken, not summed.
      tokensIn: 200,
      tokensOut: 20,
      cachedTokens: 80,
      costUsd: 0.02,
      contextPercent: 10,
      acpSessionId: id,
    });
  });

  it("streams the agent's tool calls to the send, a call reported already over included", async () => {
    const s = await open();
    const tools = toolStream();
    await s.send('FAILED_TOOL', { waitForComplete: true, callbacks: tools.callbacks });
    expect(tools.streamed()).toEqual([
      { event: 'tool_use', name: 'run tests', id: 'f1', input: { command: 'npm test' } },
      { event: 'tool_result', name: 'run tests', id: 'f1', isError: true },
      { event: 'tool_use', name: 'read file', id: 't1' },
      { event: 'tool_result', name: 'read file', id: 't1' },
    ]);
  });

  it("adds up an agent's usage when its preset says each turn reports its own (`usage: 'turn'`)", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-acp-'));
    const s = new PersistentAcpSession({
      name: 'acp-turn-usage',
      cwd,
      acpAgent: { ...agent(), usage: 'turn' },
    } as SessionConfig);
    live.push(s);
    await s.start();
    await turn(s, 'one');
    await turn(s, 'two');
    // The fixture reports 100 then 200 input tokens: as turns they are 300, as totals they would be 200.
    expect(s.getStats()).toMatchObject({ tokensIn: 300, tokensOut: 30, cachedTokens: 120 });
  });

  it('answers a permission request from the permission mode, without waiting', async () => {
    const allowing = await open({ permissionMode: 'bypassPermissions' });
    expect((await turn(allowing, 'PERMISSION')).text).toContain('permission=yes');
    const planning = await open({ permissionMode: 'plan' });
    expect((await turn(planning, 'PERMISSION')).text).toContain('permission=no');
  });

  it('answers by the kind of call: acceptEdits edits but runs no command, dontAsk only reads', async () => {
    const edits = await open({ permissionMode: 'acceptEdits' });
    expect((await turn(edits, 'PERMISSION')).text).toContain('permission=yes');
    expect((await turn(edits, 'PERMISSION:read')).text).toContain('permission=yes');
    expect((await turn(edits, 'PERMISSION:execute')).text).toContain('permission=no');
    expect((await turn(edits, 'PERMISSION:fetch')).text).toContain('permission=no');
    expect((await turn(edits, 'PERMISSION:other')).text).toContain('permission=no');
    // Accepting edits is accepting them in the session's directories: one the agent reports elsewhere is refused.
    const cwd = (edits as unknown as { options: SessionConfig }).options.cwd!;
    expect((await turn(edits, `PERMISSION@${path.join(cwd, 'a.ts')}`)).text).toContain('permission=yes');
    expect((await turn(edits, `PERMISSION@${path.join(os.tmpdir(), 'elsewhere', 'a.ts')}`)).text).toContain(
      'permission=no',
    );
    expect((await turn(edits, `PERMISSION@${path.join(cwd, '..', 'a.ts')}`)).text).toContain('permission=no');
    const extra = await open({ permissionMode: 'acceptEdits', addDir: ['/srv/shared'] });
    expect((await turn(extra, 'PERMISSION@/srv/shared/a.ts')).text).toContain('permission=yes');
    const asksNot = await open({ permissionMode: 'dontAsk' });
    expect((await turn(asksNot, 'PERMISSION:search')).text).toContain('permission=yes');
    expect((await turn(asksNot, 'PERMISSION')).text).toContain('permission=no');
    const bypass = await open({ permissionMode: 'bypassPermissions' });
    expect((await turn(bypass, 'PERMISSION:execute')).text).toContain('permission=yes');
  });

  it('fails a turn the agent did not end normally, and counts it', async () => {
    const s = await open();
    await expect(turn(s, 'REFUSE')).rejects.toThrow(/stopped the turn: refusal/);
    expect(s.getStats()).toMatchObject({ turns: 1, turnsSucceeded: 0 });
  });

  it('resumes the stored agent session, without counting its replay', async () => {
    const first = await open();
    await turn(first, 'one');
    const id = first.agentSessionId!;
    first.stop();

    // A resumed conversation already holds its instructions: they are not sent again.
    const again = await open({ resumeSessionId: id, appendSystemPrompt: 'CHARTER' }, { FIXTURE_PRIOR_TURNS: '1' });
    expect(again.agentSessionId).toBe(id);
    const r = await turn(again, 'two');
    expect(r.text).toBe(`echo:two turn=2 session=${id}`);
    expect(again.getStats().toolCalls).toBe(1);
  });

  it('refuses to resume on an agent that cannot load a session, instead of starting a new one', async () => {
    await expect(open({ resumeSessionId: 'fx-old' }, { FIXTURE_LOAD: '0' })).rejects.toThrow(/cannot resume a session/);
  });

  it('stops an agent whose start fails or is never answered, and names what it waited for', async () => {
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const s = new PersistentAcpSession({
      name: 'acp-test',
      cwd: os.tmpdir(),
      acpAgent: { name: 'silent', command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] },
    } as SessionConfig);
    live.push(s);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const failed = expect(s.start()).rejects.toThrow(/silent did not answer initialize within 300000 ms/);
      const pid = s.pid!;
      expect(alive(pid)).toBe(true);
      await vi.advanceTimersByTimeAsync(300_000);
      await failed;
      vi.useRealTimers();
      await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5_000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails the turn when the agent process dies, and times a hung turn out', async () => {
    const crashing = await open();
    await expect(turn(crashing, 'CRASH')).rejects.toThrow(/exited/);
    expect(crashing.isReady).toBe(false);
    const slow = await open();
    await expect(turn(slow, 'SLOW', 300)).rejects.toThrow(/Timeout/);
  });

  it('ends the error of an agent that exits with its code and what it printed last', async () => {
    const s = new PersistentAcpSession({
      name: 'acp-test',
      cwd: os.tmpdir(),
      acpAgent: { name: 'broken', command: 'sh', args: ['-c', 'echo "bad option --acp" >&2; exit 2'] },
    } as SessionConfig);
    live.push(s);
    await expect(s.start()).rejects.toThrow(/broken exited \(code 2\); its stderr ended: bad option --acp$/);
    const crashing = await open({}, { FIXTURE_STDERR: 'FATAL heap' });
    await expect(turn(crashing, 'CRASH')).rejects.toThrow(/exited \(code 3\); its stderr ended: FATAL heap$/);
  });

  it('interrupts the prompt in flight with session/cancel: it ends cancelled, and the session carries on', async () => {
    const s = await open({ permissionMode: 'bypassPermissions' });
    expect(s.interruptRun()).toBe(false);
    const pid = s.pid;
    let held = false;
    s.on('text', (t: string) => {
      if (t === 'held') held = true;
    });
    const running = turn(s, 'HOLD ASK_AFTER_CANCEL');
    await expect.poll(() => held, { timeout: 5_000, interval: 10 }).toBe(true);
    expect(s.interruptRun()).toBe(true);
    await expect(running).rejects.toThrow(/stopped the turn: cancelled/);
    const result = s
      .getHistory()
      .filter((h) => h.type === 'result')
      .at(-1)?.event as Record<string, unknown>;
    expect(result).toMatchObject({ stop_reason: 'cancelled', is_error: true });
    // A permission the agent asks for after the cancel is answered `cancelled`, as ACP requires,
    // where the session's permission mode would have allowed it.
    expect(result.result).toBe('held permission=cancelled');
    expect(s.getStats()).toMatchObject({ turns: 1, turnsSucceeded: 0 });
    // The agent process and its session stay: the next send carries on the conversation.
    expect(s.interruptRun()).toBe(false);
    expect(s.isReady).toBe(true);
    expect(s.pid).toBe(pid);
    expect((await turn(s, 'again')).text).toMatch(/^echo:again turn=2 session=/);
  });

  it('sends a prompt again that an agent still settling from a cancel ended at once, doing nothing', async () => {
    const s = await open({ permissionMode: 'bypassPermissions' }, { FIXTURE_STALE_CANCEL_MS: '300' });
    let held = false;
    s.on('text', (t: string) => {
      if (t === 'held') held = true;
    });
    const running = turn(s, 'HOLD');
    await expect.poll(() => held, { timeout: 5_000, interval: 10 }).toBe(true);
    expect(s.interruptRun()).toBe(true);
    await expect(running).rejects.toThrow(/stopped the turn: cancelled/);
    // Sent at once after the cancel, it ends `cancelled` with nothing done; sent again, it runs.
    const again = await turn(s, 'again');
    expect(again.text).toMatch(/^echo:again turn=2 session=\S+ stale=1$/);
    expect(s.getStats()).toMatchObject({ turns: 2, turnsSucceeded: 1 });
  });

  it('counts a run a tool call launched that reports by a file, and gives its report as an engine turn', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-acp-run-'));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-acp-'));
    const s = new PersistentAcpSession({
      name: 'acp-test',
      cwd,
      acpAgent: { ...agent(), extension: 'qoder' },
    } as SessionConfig);
    live.push(s);
    await s.start();
    const reports: string[] = [];
    s.on('unsolicited_result', (r: { text: string }) => reports.push(r.text));
    const launched = await turn(s, `LAUNCH_FILE_RUN:${dir}`);
    expect(launched.text).toMatch(/^echo:LAUNCH_FILE_RUN/);
    expect(s.pendingBackground()).toBe(1);
    // Nothing reports while the run goes on.
    await new Promise((r) => setTimeout(r, 2_500));
    expect(s.pendingBackground()).toBe(1);
    fs.writeFileSync(
      path.join(dir, 'output.json'),
      JSON.stringify({
        runId: 'wf_1',
        workflowName: 'deep-research',
        status: 'completed',
        result: { summary: 'the answer' },
      }),
    );
    await expect.poll(() => s.pendingBackground(), { timeout: 6_000, interval: 50 }).toBe(0);
    expect(reports).toEqual(['the answer\n\nQoder deep-research run wf_1 completed.']);
    // The run reports once; the next turn is a plain one.
    expect((await turn(s, 'again')).text).toMatch(/^echo:again turn=2/);
    expect(s.pendingBackground()).toBe(0);
  });

  it('runs the agent under the launcher', async () => {
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-acp-l-')), 'launched');
    const launcher = ['/bin/sh', '-c', `touch ${marker}; exec "$@"`, 'launcher'];
    const s = await open({ launcher });
    expect((await turn(s, 'hi')).text).toContain('echo:hi');
    expect(fs.existsSync(marker)).toBe(true);
  });
});

describe('acp presets and the HTTP rule', () => {
  const provenance = { maintainer: 'someone', verifiedAgainst: '1.0.0', verifiedOn: '2026-10-24' };

  it('validates an ACP preset and keeps the two kinds apart', () => {
    const ok = validatePreset(
      {
        id: 'demo-acp',
        tier: 'community',
        description: 'd',
        provenance,
        acp: { name: 'demo', command: 'demo', args: ['acp'] },
      },
      'demo-acp.json',
    );
    expect(ok.acp?.command).toBe('demo');
    expect(() =>
      validatePreset(
        { id: 'demo-acp', tier: 'community', description: 'd', provenance, acp: { name: 'x', command: '/usr/bin/x' } },
        'f',
      ),
    ).toThrow(/command name/);
    expect(() =>
      validatePreset(
        {
          id: 'demo-acp',
          tier: 'community',
          description: 'd',
          provenance,
          acp: { name: 'x', command: 'x' },
          engine: { name: 'x', bin: 'x', args: {} },
        },
        'f',
      ),
    ).toThrow(/exactly one/);
  });

  it('resolves the bundled ACP presets, and neither kind as the other', () => {
    _resetEnginePresetCache();
    expect(resolveAcpAgent('kimi-code')).toMatchObject({ command: 'kimi', args: ['acp'] });
    expect(() => resolveCustomEngine('kimi-code')).toThrow(/ACP agent/);
    expect(() => resolveAcpAgent('zcode')).toThrow(/custom engine/);
  });

  it('refuses an inline acpAgent over HTTP and accepts a preset id', () => {
    expect(rejectOverHttp({ engine: 'acp', acpAgent: { name: 'x', command: 'sh' } })).toMatch(
      /acpAgent may not be given/,
    );
    expect(rejectOverHttp({ engine: 'acp', acpAgent: 'kimi-code' })).toBeNull();
    // A fan-out names its agents by preset id; the same rule lets those through.
    expect(
      rejectOverHttp({ agents: [{ name: 'k', engine: 'acp', acpAgent: 'kimi-code' }], synthesisAcpAgent: 'dsh' }),
    ).toBeNull();
    expect(rejectOverHttp({ agents: [{ name: 'k', engine: 'acp', acpAgent: { name: 'x', command: 'sh' } }] })).toMatch(
      /acpAgent may not be given/,
    );
  });
});
