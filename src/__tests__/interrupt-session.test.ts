// Stopping a session's running turn, whatever runs it: the Claude CLI (its `interrupt` control request),
// codex app-server (turn/interrupt), a one-shot engine such as agy (its process for the turn ended; the
// conversation id is kept, so the next send carries on), an ACP agent (`session/cancel` for its prompt).
import { describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { interruptRunning } from '../session-manager.js';
import { BaseOneShotSession } from '../base-oneshot-session.js';
import { killEngineTree } from '../engine-spawn.js';
import { PersistentAcpSession } from '../persistent-acp-session.js';
import { BudgetExceededError, LiveBudgetWatch } from '../budget.js';
import type { SessionConfig, TurnResult } from '../types.js';

describe('interruptRunning', () => {
  it('a Claude CLI session: its interrupt control request', async () => {
    const s = { interruptTurn: vi.fn(() => true), interrupt: vi.fn() };
    expect(await interruptRunning(s, 'claude')).toEqual({ interrupted: true });
    expect(s.interruptTurn).toHaveBeenCalled();
    expect(s.interrupt).not.toHaveBeenCalled();
  });

  it('a codex app-server session: turn/interrupt', async () => {
    const s = { interrupt: vi.fn(async () => ({ interrupted: true })) };
    expect(await interruptRunning(s, 'codex')).toEqual({ interrupted: true });
  });

  it("a one-shot engine: the turn's process stopped", async () => {
    const s = { interruptRun: vi.fn(() => true) };
    expect(await interruptRunning(s, 'agy')).toEqual({ interrupted: true });
  });

  it('no turn running: nothing is sent, and it says nothing was interrupted', async () => {
    // the Claude CLI answers an interrupt even between turns: without this, "interrupted" was reported
    // for a session that had nothing running
    const s = { isBusy: false, interruptTurn: vi.fn(() => true) };
    expect(await interruptRunning(s, 'claude')).toEqual({ interrupted: false });
    expect(s.interruptTurn).not.toHaveBeenCalled();
  });

  it("a turn nobody is waiting on is still stopped: a goal's, an inbox delivery's", async () => {
    // codex app-server: the goal loop starts turns itself; the session knows its turn, not its sender
    const codexApp = { isBusy: false, interrupt: vi.fn(async () => ({ interrupted: true })) };
    expect(await interruptRunning(codexApp, 'codex-app')).toEqual({ interrupted: true });
    // a one-shot engine: a fire-and-forget send runs a process without marking the session busy
    const oneShot = { isBusy: false, interruptRun: vi.fn(() => true) };
    expect(await interruptRunning(oneShot, 'agy')).toEqual({ interrupted: true });
    // the Claude CLI: a turn written without waiting is still a turn
    const claude = { isBusy: false, turnRunning: true, interruptTurn: vi.fn(() => true) };
    expect(await interruptRunning(claude, 'claude')).toEqual({ interrupted: true });
    expect(claude.interruptTurn).toHaveBeenCalled();
  });

  it('nothing to stop it with: says so', async () => {
    await expect(interruptRunning({}, 'custom')).rejects.toThrow(/custom/);
  });
});

describe('BaseOneShotSession.interruptRun', () => {
  class Probe extends BaseOneShotSession {
    constructor() {
      super({ name: 'p', cwd: '/tmp' } as never, 'probe', 'probe' as never);
    }
    protected async _run(): Promise<TurnResult> {
      return { output: '' } as unknown as TurnResult;
    }
    hold(proc: ChildProcess) {
      this.currentProc = proc;
    }
  }

  it('no turn running: nothing to stop', () => {
    expect(new Probe().interruptRun()).toBe(false);
  });

  it('a turn waiting for the process of one that timed out: it starts none', async () => {
    const p = new Probe();
    await p.start();
    const old = spawn('sleep', ['30'], { detached: process.platform !== 'win32' });
    p.hold(old);
    killEngineTree(old);
    const sent = p.send('next', { waitForComplete: true });
    expect(p.interruptRun()).toBe(true);
    await expect(sent).rejects.toThrow(/interrupted before it started/);
    await expect(p.send('after', { waitForComplete: true })).resolves.toBeDefined();
  });

  it('a turn running: its process ends', async () => {
    const p = new Probe();
    const proc = spawn('sleep', ['30'], { detached: process.platform !== 'win32' });
    p.hold(proc);
    const gone = new Promise((r) => proc.on('exit', r));
    expect(p.interruptRun()).toBe(true);
    await gone;
    expect(proc.killed || proc.exitCode !== null || proc.signalCode !== null).toBe(true);
  });
});

describe('an ACP agent', () => {
  const FIXTURE = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));

  /** A session of the scripted agent holding a prompt open until it is cancelled. */
  async function holding() {
    const cwd = mkdtempSync(join(tmpdir(), 'clawo-acp-interrupt-'));
    const s = new PersistentAcpSession({
      name: 'acp-held',
      cwd,
      permissionMode: 'bypassPermissions',
      acpAgent: { name: 'fixture', command: process.execPath, args: [FIXTURE] },
    } as SessionConfig);
    await s.start();
    let held = false;
    s.on('text', (t: string) => {
      if (t === 'held') held = true;
    });
    const running = s.send('HOLD', { waitForComplete: true }) as Promise<TurnResult>;
    await expect.poll(() => held, { timeout: 5_000, interval: 10 }).toBe(true);
    const done = () => {
      s.stop();
      rmSync(cwd, { recursive: true, force: true });
    };
    return { s, running, done };
  }

  it('session_interrupt: session/cancel for the prompt in flight, which ends cancelled', async () => {
    const { s, running, done } = await holding();
    try {
      expect(await interruptRunning(s, 'acp')).toEqual({ interrupted: true });
      await expect(running).rejects.toThrow(/stopped the turn: cancelled/);
      expect(await interruptRunning(s, 'acp')).toEqual({ interrupted: false });
      expect(s.isReady).toBe(true);
    } finally {
      done();
    }
  });

  it('a spend cap stops its turn by the interrupt, before any kill', async () => {
    const { s, running, done } = await holding();
    const kill = vi.fn();
    const watch = new LiveBudgetWatch(
      {
        check: () =>
          new BudgetExceededError({ session: 'acp-held', engine: 'acp' }, 2, 1, { stoppedTurnOf: 'acp-held' }),
        interrupt: () => interruptRunning(s, 'acp'),
        kill,
      },
      10,
      5_000,
    );
    try {
      await expect(running).rejects.toThrow(/stopped the turn: cancelled/);
      watch.stop();
      expect(watch.tripped).toBeDefined();
      expect(kill).not.toHaveBeenCalled();
      // The agent process is the session's and stays.
      expect(s.isReady).toBe(true);
      expect(s.pid).toBeDefined();
    } finally {
      watch.stop();
      done();
    }
  });
});

describe('POST /session/interrupt on a Claude CLI session', () => {
  // A CLI that takes five seconds per turn, ends a turn on an interrupt control request, and logs each interrupt.
  const FIXTURE = `
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const id = 'sess-interrupt';
const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
emit({ type: 'system', subtype: 'init', session_id: id });
let pending = null;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'control_request' && m.request && m.request.subtype === 'interrupt') {
    appendFileSync(process.env.INTERRUPT_PROBE, 'interrupt\\n');
    if (pending) {
      clearTimeout(pending);
      pending = null;
      emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '', session_id: id });
    }
    return;
  }
  if (m.type !== 'user') return;
  pending = setTimeout(() => {
    pending = null;
    emit({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: id });
  }, 5000);
});
`;

  it('stops a turn nobody waits on, and sends nothing between turns', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { SessionManager } = await import('../session-manager.js');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-interrupt-'));
    const fixture = path.join(tmp, 'fake-claude.mjs');
    fs.writeFileSync(fixture, FIXTURE);
    const probe = path.join(tmp, 'probe.log');
    process.env.INTERRUPT_PROBE = probe;
    const interrupts = () => (fs.existsSync(probe) ? fs.readFileSync(probe, 'utf8').trim().split('\n').length : 0);
    const mgr = new SessionManager({ logger: { info() {}, warn() {}, error() {}, debug() {} } } as never);
    const name = 'interrupt-me';
    await mgr.startSession({ name, engine: 'claude', cwd: tmp, launcher: [process.execPath, fixture] });
    try {
      expect(await mgr.interruptSession(name)).toEqual({ interrupted: false });
      expect(interrupts()).toBe(0);

      // How a goal sends its turns: written, not waited on. The surface holds the workspace around the adapter.
      const host = (
        mgr.goalSession(name) as unknown as { inner: { host: { send(t: string, o: object): Promise<unknown> } } }
      ).inner.host;
      await host.send('work for a while', { waitForComplete: false });
      expect(await mgr.interruptSession(name)).toEqual({ interrupted: true });
      // The CLI reads the control request in its own time.
      for (let i = 0; i < 50 && interrupts() === 0; i++) await new Promise((r) => setTimeout(r, 50));
      expect(interrupts()).toBe(1);

      // The interrupted turn's result arrives; the session is idle again.
      for (let i = 0; i < 50 && (host as { turnRunning?: boolean }).turnRunning; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(await mgr.interruptSession(name)).toEqual({ interrupted: false });
      expect(interrupts()).toBe(1);
    } finally {
      await mgr.stopSession(name);
      delete process.env.INTERRUPT_PROBE;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
