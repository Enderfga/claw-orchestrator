/**
 * The `acp` engine's spend mid-turn (`PersistentAcpSession.liveSpend`): what
 * `usage_update` and the agent's extension have reported while the prompt is
 * in flight, its subagents' sessions included. Driven against a scripted agent
 * (fixtures/acp-live-spend-agent.mjs) that reports the way grok does and holds
 * its turn open until the test lets it go.
 */

import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PersistentAcpSession } from '../persistent-acp-session.js';
import '../grok-acp-extension.js';
import { SESSION_EVENT } from '../constants.js';
import type { SessionConfig, TurnResult } from '../types.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/acp-live-spend-agent.mjs', import.meta.url));
const GROK_FIXTURE = fileURLToPath(new URL('./fixtures/grok-acp-agent.mjs', import.meta.url));
const live: PersistentAcpSession[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const s of live.splice(0)) s.stop();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('PersistentAcpSession.liveSpend', () => {
  it("is what the prompt in flight has reported: the session's cost since it was sent, or its own turn's, and its subagents'", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-acp-live-'));
    dirs.push(dir);
    const release = path.join(dir, 'release');
    const s = new PersistentAcpSession({
      name: 'acp-live',
      cwd: dir,
      permissionMode: 'bypassPermissions',
      acpAgent: {
        name: 'live-spend-fixture',
        command: process.execPath,
        args: [FIXTURE],
        env: { FIXTURE_RELEASE: release },
        extension: 'grok',
        // Prices the subagent turn that reports tokens only.
        pricing: { input: 0.1, output: 1 },
      },
    } as SessionConfig);
    live.push(s);
    await s.start();
    expect(s.liveSpend()).toBeUndefined();

    const sent = s.send('work', { waitForComplete: true }) as Promise<TurnResult>;
    // usage_update moved the session's cost to $0.2, more than the own turn's $0.15;
    // the subagents' turns: $0.3 reported, and 1M input tokens at the preset's $0.1.
    await expect.poll(() => s.liveSpend(), { timeout: 5_000, interval: 20 }).toBeCloseTo(0.2 + 0.3 + 0.1, 6);

    fs.writeFileSync(release, '');
    const r = await sent;
    expect(r.text).toBe('done');
    expect(s.liveSpend()).toBeUndefined();
  });

  it("between prompts, while a run goes on, is what its workers' sessions have spent since the prompt ended", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-acp-live-'));
    dirs.push(dir);
    const release = path.join(dir, 'release');
    const s = new PersistentAcpSession({
      name: 'acp-live-bg',
      cwd: dir,
      permissionMode: 'bypassPermissions',
      acpAgent: {
        name: 'grok-fixture',
        command: process.execPath,
        args: [GROK_FIXTURE],
        env: { FIXTURE_RELEASE: release },
        extension: 'grok',
      },
    } as SessionConfig);
    live.push(s);
    await s.start();
    const reported = new Promise((resolve) => s.once(SESSION_EVENT.UNSOLICITED_RESULT, resolve));
    await s.send('/deep-research BACKGROUND', { waitForComplete: true });
    expect(s.pendingBackground()).toBe(1);
    expect(s.liveSpend()).not.toBeUndefined();
    // A worker's session ends a $0.9 turn while the run goes on.
    await expect.poll(() => s.liveSpend(), { timeout: 5_000, interval: 20 }).toBeCloseTo(0.9, 6);
    // Read live, kept out of the totals: the launch turn's $0.01 only.
    expect(s.getStats().costUsd).toBeCloseTo(0.01, 6);

    fs.writeFileSync(release, '');
    await reported;
    expect(s.pendingBackground()).toBe(0);
    expect(s.liveSpend()).toBeUndefined();
    // The report's own turn lands in the totals.
    expect(s.getStats().costUsd).toBeCloseTo(0.06, 6);
  });
});
