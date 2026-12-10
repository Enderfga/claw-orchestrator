/**
 * TRAE CLI's `/review` runs as a review thread forked from the session's thread,
 * and its prompt response reports 0 tokens for the turn (0.221.0). The review's
 * tokens are in that thread's rollout, read as the turn ends.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { forkedReviewTotals } from '../codex-rollout.js';
import { traecliAcpExtension, traeSessionsRoot } from '../traecli-acp-extension.js';
import { PersistentAcpSession, registerAcpExtension } from '../persistent-acp-session.js';
import type { SessionConfig, TurnResult } from '../types.js';

const SESSION = '01a25d8e-d12a-78b1-8bf2-2b877b76ef9d';

function rollout(root: string, id: string, meta: Record<string, unknown>, totals: Record<string, number>, at: Date) {
  const day = path.join(root, '2026', '12', '10');
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, `rollout-2026-12-10T09-26-10-${id}.jsonl`);
  const lines = [
    { timestamp: at.toISOString(), type: 'session_meta', payload: { id, timestamp: at.toISOString(), ...meta } },
    {
      timestamp: at.toISOString(),
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: totals } },
    },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  fs.utimesSync(file, at, at);
}

const review = (forkedFrom: string) => ({
  session_id: forkedFrom,
  forked_from_id: forkedFrom,
  source: { subagent: 'review' },
});
const usage = (input: number, cached: number, output: number) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  output_tokens: output,
  reasoning_output_tokens: 0,
});

describe('TRAE review threads', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });

  it('sums the review threads forked from the session since the turn began, and nothing else', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-trae-'));
    const now = new Date();
    rollout(root, 'aaaaaaaa-0000-0000-0000-000000000001', review(SESSION), usage(30_000, 14_000, 1_000), now);
    rollout(root, 'aaaaaaaa-0000-0000-0000-000000000002', review(SESSION), usage(10_000, 0, 500), now);
    // Another session's review, the session's own thread, and a review from before the turn.
    rollout(root, 'aaaaaaaa-0000-0000-0000-000000000003', review('other-session'), usage(9, 9, 9), now);
    rollout(root, SESSION, { source: 'acp' }, usage(50_000, 30_000, 200), now);
    rollout(
      root,
      'aaaaaaaa-0000-0000-0000-000000000004',
      review(SESSION),
      usage(7, 7, 7),
      new Date(now.getTime() - 60_000),
    );
    expect(forkedReviewTotals(SESSION, now.getTime() - 1_000, root)).toEqual({
      input: 40_000,
      cached: 14_000,
      output: 1_500,
    });
    expect(forkedReviewTotals('no-such-session', now.getTime() - 1_000, root)).toBeUndefined();
  });

  it("reads TRAE's home from TRAECLI_HOME, else TRAE_HOME/cli, else ~/.trae/cli", () => {
    expect(traeSessionsRoot({ TRAECLI_HOME: '/x/cli' })).toBe('/x/cli/sessions');
    expect(traeSessionsRoot({ TRAE_HOME: '/y' })).toBe('/y/cli/sessions');
    expect(traeSessionsRoot({})).toBe(path.join(os.homedir(), '.trae', 'cli', 'sessions'));
  });

  it('hands the review threads to the turn as usage its response left out', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-trae-home-'));
    process.env.TRAECLI_HOME = home;
    const now = new Date();
    rollout(
      path.join(home, 'sessions'),
      'aaaaaaaa-0000-0000-0000-000000000005',
      review(SESSION),
      usage(30_000, 14_000, 1_000),
      now,
    );
    expect(traecliAcpExtension.unreported?.(SESSION, now.getTime() - 1_000)).toEqual({
      inputTokens: 30_000,
      outputTokens: 1_000,
      cachedReadTokens: 14_000,
    });
    expect(traecliAcpExtension.unreported?.('other-session', now.getTime() - 1_000)).toBeUndefined();
  });
});

describe('an ACP extension that reports what a turn used beyond its response', () => {
  const FIXTURE = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
  const live: PersistentAcpSession[] = [];
  afterEach(() => {
    for (const s of live.splice(0)) s.stop();
  });

  it("adds it to the turn's usage, given the agent's session id and the prompt's time", async () => {
    const calls: Array<[string, number]> = [];
    registerAcpExtension('unreported-test', {
      unreported(agentSessionId, since) {
        calls.push([agentSessionId, since]);
        return { inputTokens: 1_000, outputTokens: 50, cachedReadTokens: 400 };
      },
    });
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-acp-'));
    const s = new PersistentAcpSession({
      name: 'acp-unreported',
      cwd,
      acpAgent: {
        name: 'fixture',
        command: process.execPath,
        args: [FIXTURE],
        usage: 'turn',
        extension: 'unreported-test',
      },
    } as SessionConfig);
    live.push(s);
    await s.start();
    const before = Date.now();
    (await s.send('one', { waitForComplete: true })) as TurnResult;
    // The fixture's first turn reports 100 input, 10 output, 40 cached.
    expect(s.getStats()).toMatchObject({ tokensIn: 1_100, tokensOut: 60, cachedTokens: 440 });
    expect(calls).toHaveLength(1);
    // The agent's own session id (the fixture names its sessions `fx-…`), not clawo's.
    expect(calls[0][0]).toMatch(/^fx-/);
    expect(calls[0][1]).toBeGreaterThanOrEqual(before);
  });
});
