/**
 * Grok Build's long-lived ACP route: the `grok` preset, and the extension that
 * turns grok's `turn_completed` notifications into turn usage and engine turns.
 * Driven against a scripted agent (fixtures/grok-acp-agent.mjs) that speaks the
 * way `grok agent stdio` 1.0.92 was measured to.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PersistentAcpSession, registerAcpExtension } from '../persistent-acp-session.js';
import {
  grokAcpExtension,
  grokReportedRun,
  grokRunNamed,
  grokRunNotice,
  grokRunReport,
  grokTurnEnd,
} from '../grok-acp-extension.js';
import { grokLaunchesWorkflow, grokStartedRuns } from '../grok-commands.js';
import { cursorAcpExtension } from '../cursor-acp-extension.js';
import { getModelPricing } from '../models.js';
import { resolveAcpAgent, _resetEnginePresetCache } from '../engine-presets.js';
import { SESSION_EVENT } from '../constants.js';
import type { AcpAgentConfig, SessionConfig, TurnResult } from '../types.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/grok-acp-agent.mjs', import.meta.url));
/** How grok 2.0.13 answers a `/deep-research` launch it started. */
const DEEP_RESEARCH_STARTED =
  "Deep research 'deep-research' started in the background. It will cross-check candidate claims and return a concise cited report here. Use /workflow runs to follow progress.";
const live: PersistentAcpSession[] = [];

async function open(extension: string | null = 'grok', agent: Partial<AcpAgentConfig> = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-grok-acp-'));
  const s = new PersistentAcpSession({
    name: 'grok-acp',
    cwd,
    acpAgent: {
      name: 'grok-fixture',
      command: process.execPath,
      args: [FIXTURE],
      ...(extension ? { extension } : {}),
      ...agent,
    },
  } as SessionConfig);
  live.push(s);
  await s.start();
  return s;
}

const turn = async (s: PersistentAcpSession, text: string) =>
  (await s.send(text, { waitForComplete: true })) as TurnResult;

function nextEngineTurn(s: PersistentAcpSession): Promise<{ text: string; event: Record<string, unknown> }> {
  return new Promise((resolve) => s.once(SESSION_EVENT.UNSOLICITED_RESULT, (r) => resolve(r as never)));
}

afterEach(() => {
  for (const s of live.splice(0)) s.stop();
  vi.unstubAllEnvs();
});

describe('grok ACP route', () => {
  it('ships a grok preset that starts `grok agent stdio` with the grok extension', () => {
    _resetEnginePresetCache();
    expect(resolveAcpAgent('grok')).toMatchObject({
      command: 'grok',
      commandEnv: 'GROK_BIN',
      args: ['agent', 'stdio'],
      extension: 'grok',
    });
  });

  it("bills each turn from grok's turn report, which the prompt response leaves out", async () => {
    const s = await open();
    const r = await turn(s, 'hello');
    expect(r.text).toBe('echo:hello');
    const stats = s.getStats();
    expect(stats).toMatchObject({ turns: 1, turnsSucceeded: 1, tokensIn: 1000, tokensOut: 10, cachedTokens: 250 });
    expect(stats.costUsd).toBeCloseTo(0.01, 6);
  });

  it('bills nothing without the extension: grok sends no standard usage', async () => {
    const s = await open(null);
    await turn(s, 'hello');
    expect(s.getStats()).toMatchObject({ tokensIn: 0, costUsd: 0 });
  });

  it("delivers a turn grok started itself as an engine turn, and not a subagent's", async () => {
    const s = await open();
    const engine = nextEngineTurn(s);
    const r = await turn(s, '/deep-research BACKGROUND');
    expect(r.text).toBe(`echo:/deep-research BACKGROUND\n${DEEP_RESEARCH_STARTED}`);
    const late = await engine;
    expect(late.text).toBe('workflow report');
    expect(late.event).toMatchObject({ type: 'result', is_error: false, stop_reason: 'end_turn' });
    const stats = s.getStats();
    // The engine turn is billed, the subagent's report (another session) is not, and neither is a turn of ours.
    expect(stats.costUsd).toBeCloseTo(0.01 + 0.05, 6);
    expect(stats.turns).toBe(1);
    // The next prompt's text is its own.
    expect((await turn(s, 'again')).text).toBe('echo:again');
  });

  it('counts a deep-research run from its launch until the turn that reports it is out', async () => {
    const s = await open();
    const seen: string[] = [];
    s.on(SESSION_EVENT.UNSOLICITED_RESULT, (r: unknown) => seen.push(`turn:${(r as { text: string }).text}`));
    s.on(SESSION_EVENT.BACKGROUND_DONE, () => seen.push('done'));
    const engine = nextEngineTurn(s);
    expect(s.pendingBackground()).toBe(0);
    await turn(s, '/deep-research BACKGROUND');
    expect(s.pendingBackground()).toBe(1);
    await engine;
    expect(s.pendingBackground()).toBe(0);
    expect(seen).toEqual(['turn:workflow report', 'done']);
  });

  it("takes a 2.0.13 run's report from the file its notice names, and its workers' spend from grok's record", async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-grok-report-')), 'wf_1.txt');
    fs.writeFileSync(file, JSON.stringify({ report: '# The whole report\n\nWith every source.' }));
    vi.stubEnv('FIXTURE_REPORT_FILE', file);
    // grok's record of the session: the launch and the report turn, the run's workers in them.
    const asked: unknown[] = [];
    registerAcpExtension('grok-recorded', {
      ...grokAcpExtension,
      background: {
        ...grokAcpExtension.background!,
        spent: async (...args) => {
          asked.push(args);
          return { inputTokens: 2_000_000, outputTokens: 100_000, cachedReadTokens: 1_500_000, costUsd: 2.25 };
        },
      },
    });
    const s = await open('grok-recorded');
    const seen: string[] = [];
    s.on(SESSION_EVENT.BACKGROUND_DONE, () => seen.push(`done:${s.getStats().costUsd.toFixed(2)}`));
    const engine = nextEngineTurn(s);
    await turn(s, '/deep-research REPORT_V2');
    expect(s.pendingBackground()).toBe(1);
    const reported = await engine;
    // The report, not the reply that points at it.
    expect(reported.text).toBe('# The whole report\n\nWith every source.');
    expect(s.pendingBackground()).toBe(0);
    // grok's record counts $2.25 for the run, its workers in it: that is the session's spend by the time it is done.
    expect(s.getStats().costUsd).toBeCloseTo(2.25, 6);
    expect(seen).toEqual(['done:2.25']);
    expect(asked[0]).toEqual([process.execPath, s.agentSessionId, expect.any(Number), expect.any(String)]);
  });

  it("adds the workers' spend of a run that reports back during another prompt, once that prompt is counted", async () => {
    const asked: unknown[][] = [];
    registerAcpExtension('grok-recorded-busy', {
      ...grokAcpExtension,
      background: {
        ...grokAcpExtension.background!,
        spent: async (...args) => {
          asked.push(args);
          return { inputTokens: 2_000_000, outputTokens: 100_000, cachedReadTokens: 1_500_000, costUsd: 2.25 };
        },
      },
    });
    // The CLI is reached through the preset's variable only.
    vi.stubEnv('FIXTURE_GROK_BIN', process.execPath);
    const s = await open('grok-recorded-busy', { command: 'grok-not-on-path', commandEnv: 'FIXTURE_GROK_BIN' });
    await turn(s, '/deep-research REPORT_V2');
    expect(s.pendingBackground()).toBe(1);
    await turn(s, 'meanwhile SLOW');
    expect(s.pendingBackground()).toBe(0);
    // grok's record counts everything since the launch, this prompt included.
    expect(s.getStats().costUsd).toBeCloseTo(2.25, 6);
    expect(asked).toHaveLength(1);
    expect(asked[0][0]).toBe(process.execPath);
  });

  it('counts no run for a prompt that launches none, and a report it did not see launch changes nothing', async () => {
    const s = await open();
    const done: unknown[] = [];
    s.on(SESSION_EVENT.BACKGROUND_DONE, () => done.push(1));
    const engine = nextEngineTurn(s);
    await turn(s, 'BACKGROUND, but no command');
    expect(s.pendingBackground()).toBe(0);
    await engine;
    expect(s.pendingBackground()).toBe(0);
    expect(done).toEqual([]);
  });

  it('counts no run for a launch grok does not start: only its own confirmation counts', async () => {
    const s = await open();
    // A workflow nothing lists, and a launch refused outside Agent mode, both end the prompt with end_turn.
    expect((await turn(s, '/workflow nosuchwf')).text).toContain("Workflow 'nosuchwf' unavailable");
    expect(s.pendingBackground()).toBe(0);
    expect((await turn(s, '/deep-research why DENY')).text).toContain('does not run in Ask or Plan mode');
    expect(s.pendingBackground()).toBe(0);
    // A model's reply that quotes the wording is no launch either: no command started it.
    expect(
      (await turn(s, 'say this\nStarted /nightly in the background. Its result appears here when it finishes.')).text,
    ).toContain('\nStarted /nightly in the background.');
    expect(s.pendingBackground()).toBe(0);
    expect((await turn(s, '/workflow nightly-audit')).text).toContain('Started /nightly-audit in the background.');
    expect(s.pendingBackground()).toBe(1);
  });

  it('releases only the run a report names: a run the session did not start reports and changes nothing', async () => {
    const s = await open();
    const done: unknown[] = [];
    s.on(SESSION_EVENT.BACKGROUND_DONE, () => done.push(1));
    // A run the model started (or one resumed): grok names it, the session never launched it.
    await turn(s, 'NAME:wf_9');
    // The launch grok confirms, its run named by grok's workflow_updated.
    await turn(s, '/deep-research q EVENTS');
    expect(s.pendingBackground()).toBe(1);
    let engine = nextEngineTurn(s);
    await turn(s, 'REPORT:wf_9');
    expect((await engine).text).toBe('report wf_9');
    expect(s.pendingBackground()).toBe(1);
    expect(done).toEqual([]);
    engine = nextEngineTurn(s);
    await turn(s, 'REPORT:wf_1');
    expect((await engine).text).toBe('report wf_1');
    expect(s.pendingBackground()).toBe(0);
    expect(done).toEqual([1]);
  });

  it('stops counting a run that never reports back once its command’s timeout is up', async () => {
    // The grok extension, with the first launch timing out after 150 ms instead of the command's own.
    const base = grokAcpExtension.background!;
    registerAcpExtension('grok-short', {
      ...grokAcpExtension,
      background: {
        ...base,
        launched: (prompt: string, reply: string) =>
          base.launched(prompt, reply).map((l) => (prompt.includes('nightly') ? { ...l, timeoutMs: 150 } : l)),
      },
    });
    const s = await open('grok-short');
    const done: unknown[] = [];
    const logs: string[] = [];
    s.on(SESSION_EVENT.BACKGROUND_DONE, () => done.push(1));
    s.on(SESSION_EVENT.LOG, (line: string) => logs.push(line));
    await turn(s, '/workflow nightly-audit EVENTS');
    expect(s.pendingBackground()).toBe(1);
    const deadline = Date.now() + 3_000;
    while (s.pendingBackground() > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(s.pendingBackground()).toBe(0);
    expect(done).toEqual([1]);
    expect(logs.join('\n')).toMatch(/nightly-audit \(wf_1\) did not report back/);
    // Its report, should it come after all, releases nothing the session started since.
    await turn(s, '/workflow other EVENTS');
    const engine = nextEngineTurn(s);
    await turn(s, 'REPORT:wf_1');
    await engine;
    expect(s.pendingBackground()).toBe(1);
  });

  it('counts a run past the timeout of the send that launched it, when that is the later', async () => {
    // Every launch timing out after 150 ms, as above; the send waits up to a second.
    const base = grokAcpExtension.background!;
    registerAcpExtension('grok-short', {
      ...grokAcpExtension,
      background: {
        ...base,
        launched: (prompt: string, reply: string) =>
          base.launched(prompt, reply).map((l) => ({ ...l, timeoutMs: 150 })),
      },
    });
    const s = await open('grok-short');
    const done: unknown[] = [];
    s.on(SESSION_EVENT.BACKGROUND_DONE, () => done.push(1));
    await s.send('/workflow nightly-audit', { waitForComplete: true, timeout: 1_000 });
    await new Promise((r) => setTimeout(r, 400));
    // Whoever waits for it until the send's timeout finds it still running then.
    expect(s.pendingBackground()).toBe(1);
    expect(done).toEqual([]);
  });

  it('counts no run without the extension, which cannot tell a report from any turn', async () => {
    const s = await open(null);
    await turn(s, '/deep-research BACKGROUND');
    expect(s.pendingBackground()).toBe(0);
  });

  it('ends the count when the agent stops', async () => {
    const s = await open();
    const done: unknown[] = [];
    s.on(SESSION_EVENT.BACKGROUND_DONE, () => done.push(1));
    // The report comes 50 ms after the launch reply; the stop comes first.
    await turn(s, '/deep-research BACKGROUND');
    s.stop();
    expect(s.pendingBackground()).toBe(0);
    expect(done).toHaveLength(1);
  });

  it("reads a 2.0.13 run's notice: the run, its file and the report it carries", () => {
    const text =
      "<system_notification>\n<task>\ntitle: Workflow 'deep-research' (run id wf_01a2) finished\n" +
      'status: complete; 6 agents used; 501.8 s.\n**Status: Partial**\n\nThe findings.\n' +
      'output_path: /x/execute-runs/s/wf_01a2.txt\n</task>\n</system_notification>';
    expect(grokRunNotice(text)).toEqual({
      runId: 'wf_01a2',
      outputPath: '/x/execute-runs/s/wf_01a2.txt',
      report: '**Status: Partial**\n\nThe findings.',
    });
    expect(grokRunNotice('just a message')).toBeUndefined();
    expect(grokRunReport('/no/such/file')).toBeUndefined();
    expect(grokRunReport('relative.txt')).toBeUndefined();
  });

  it("names the run a turn reports from grok's prompt id, and tells a launch from a command that answers at once", () => {
    expect(grokReportedRun({ sessionId: 's', promptId: 'workflow-completed-wf_1-11' })).toBe('wf_1');
    expect(
      grokReportedRun({ sessionId: 's', promptId: 'task-completed-execute-wf_01a2519b84b6-65#91c62be6-5ce7' }),
    ).toBe('wf_01a2519b84b6');
    expect(grokReportedRun({ sessionId: 's', promptId: 'workflow-completed-wf-a-b' })).toBe('wf-a-b');
    expect(grokReportedRun({ sessionId: 's', promptId: 'p1' })).toBeUndefined();
    expect(grokReportedRun({ sessionId: 's' })).toBeUndefined();
    expect(grokLaunchesWorkflow('/deep-research why is the sky blue')).toBe(true);
    expect(grokLaunchesWorkflow('/deep-research')).toBe(false);
    expect(grokLaunchesWorkflow('/workflow nightly-audit --fast')).toBe(true);
    expect(grokLaunchesWorkflow('/workflow runs')).toBe(false);
    expect(grokLaunchesWorkflow('/workflow resume wf_1')).toBe(false);
    expect(grokLaunchesWorkflow('please /deep-research this')).toBe(false);
    expect(grokLaunchesWorkflow('/learn-traces', new Set(['learn-traces']))).toBe(true);
  });

  it("counts a run only where grok's reply says it started one, for its command's timeout", () => {
    const MIN = 60_000;
    // grok 2.0.13's own wording for a start, for each kind of launch.
    expect(grokStartedRuns('/deep-research why', DEEP_RESEARCH_STARTED)).toEqual([
      { name: 'deep-research', timeoutMs: 45 * MIN },
    ]);
    const started = (name: string) => `Started /${name} in the background. Its result appears here when it finishes.`;
    expect(grokStartedRuns('/workflow nightly-audit', started('nightly-audit'))).toEqual([
      { name: 'nightly-audit', timeoutMs: 120 * MIN },
    ]);
    expect(grokStartedRuns('/learn-traces', started('learn-traces'))).toEqual([
      { name: 'learn-traces', timeoutMs: 120 * MIN },
    ]);
    expect(grokStartedRuns('/workflow deep-research q', started('deep-research'))).toEqual([
      { name: 'deep-research', timeoutMs: 45 * MIN },
    ]);
    // The stock 1.0.x line answers a workflow launch with the run's name.
    const native = (name: string) =>
      `Workflow '${name}' started in the background. Watch it in \`/workflow runs\`; the result lands here when it finishes.`;
    expect(grokStartedRuns('/workflow nightly-audit', native('nightly-audit-2'))).toEqual([
      { name: 'nightly-audit-2', timeoutMs: 120 * MIN },
    ]);
    expect(grokStartedRuns('/workflow deep-research q', native('deep-research-2'))).toEqual([
      { name: 'deep-research-2', timeoutMs: 45 * MIN },
    ]);
    // Refused, failed, repeated, unconfirmed: no run started.
    for (const reply of [
      "Workflow 'nosuchwf' unavailable: unknown workflow: nosuchwf",
      "Could not start workflow 'big': its arguments are over the limit",
      '/deep-research starts a workflow, which does not run in Ask or Plan mode. Switch to Agent mode to start it.',
      '/nightly-audit was already started for this prompt.',
      "Grok's background service did not confirm the start of /nightly-audit in time. Its result appears here if the run started.",
      `see: ${started('nightly-audit')}`,
    ]) {
      expect(grokStartedRuns('/workflow nightly-audit', reply)).toEqual([]);
    }
    // No command, no launch, whatever the reply quotes.
    expect(grokStartedRuns('what does grok say?', started('nightly-audit'))).toEqual([]);
  });

  it("reads the run a workflow_updated notification names, and no other notification's", () => {
    const update = (u: Record<string, unknown>) => grokRunNamed({ sessionId: 's', update: u });
    expect(update({ sessionUpdate: 'workflow_updated', run_id: 'wf_7', objective: 'x' })).toEqual({
      sessionId: 's',
      runId: 'wf_7',
    });
    expect(update({ sessionUpdate: 'workflow_updated' })).toBeUndefined();
    expect(update({ sessionUpdate: 'turn_completed', run_id: 'wf_7' })).toBeUndefined();
    expect(grokRunNamed(undefined)).toBeUndefined();
    expect(grokAcpExtension.background?.named?.['_x.ai/session_notification']).toBe(grokRunNamed);
  });

  it('reports a refused engine turn as failed, with grok’s reason', async () => {
    const s = await open();
    const engine = nextEngineTurn(s);
    await turn(s, 'BACKGROUND_FAIL');
    const late = await engine;
    expect(late.event).toMatchObject({ is_error: true, stop_reason: 'error' });
    expect(late.text).toMatch(/429 Too Many Requests/);
  });

  it('refuses an extension nothing registered', () => {
    expect(
      () =>
        new PersistentAcpSession({
          name: 'x',
          cwd: os.tmpdir(),
          acpAgent: { name: 'x', command: 'x', extension: 'nope' },
        } as SessionConfig),
    ).toThrow(/unknown extension 'nope'/);
  });

  it("reads grok's turn_completed notification", () => {
    expect(
      grokTurnEnd({
        sessionId: 's',
        update: {
          sessionUpdate: 'turn_completed',
          prompt_id: 'p',
          stop_reason: 'end_turn',
          usage: { inputTokens: 35891, outputTokens: 302, cachedReadTokens: 2176, costUsdTicks: 703300000 },
        },
      }),
    ).toEqual({
      sessionId: 's',
      promptId: 'p',
      stopReason: 'end_turn',
      usage: { inputTokens: 35891, outputTokens: 302, cachedReadTokens: 2176, costUsd: 0.07033 },
    });
    expect(
      grokTurnEnd({
        sessionId: 's',
        update: { sessionUpdate: 'turn_completed', stop_reason: 'rate_limit', error: { message: 'Rate limited' } },
      }),
    ).toEqual({ sessionId: 's', stopReason: 'rate_limit', error: 'Rate limited' });
    expect(grokTurnEnd({ sessionId: 's', update: { sessionUpdate: 'workflow_updated' } })).toBeUndefined();
    expect(grokTurnEnd(undefined)).toBeUndefined();
  });

  it("prices a turn the unified Grok CLI reports no cost for from its models' tokens", () => {
    const per = { inputTokens: 2_000_000, outputTokens: 0, cachedReadTokens: 1_000_000, cacheCreationTokens: 0 };
    const end = grokTurnEnd({
      sessionId: 's',
      update: {
        sessionUpdate: 'turn_completed',
        stop_reason: 'end_turn',
        usage: { ...per, modelUsage: { 'grok-4.7': per } },
      },
    });
    const p = getModelPricing('grok-4.7');
    // `inputTokens` holds the cached reads: one million fresh, one million cached.
    expect(end?.usage?.costUsd).toBeCloseTo(p.input + (p.cached ?? 0), 9);
    // The cursor preset reads the same notification: `cursor-agent acp` is grok's ACP once switched.
    expect(cursorAcpExtension.turnEnds?.['_x.ai/session_notification']).toBe(grokTurnEnd);
  });

  it("reads the files grok's media tools saved, on both presets", () => {
    const raw = { type: 'ImageGen', path: '/g/a.jpg', filename: 'a.jpg' };
    expect(cursorAcpExtension.media?.(raw, 'a fox')).toEqual({ kind: 'image', path: '/g/a.jpg', prompt: 'a fox' });
    expect(cursorAcpExtension.media?.({ type: 'Bash', output: [] }, undefined)).toBeUndefined();
  });
});
