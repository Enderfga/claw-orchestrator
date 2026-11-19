import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  RunCompletionWake,
  WAKE_RETRY_DELAYS_MS,
  wakeDir,
  withToolCaller,
  type RunCompletionWakeConfig,
} from '../run-completion-wake.js';

const TOKEN_ENV = { OPENCLAW_HOOKS_TOKEN: 'hook-token' };
const ENABLED: RunCompletionWakeConfig = { enabled: true, url: 'http://127.0.0.1:1/hooks/wake' };

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-wake-'));
  process.env.CLAWO_WAKE_DIR = dir;
});
afterEach(() => {
  delete process.env.CLAWO_WAKE_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

function fetchMock(statuses: Array<number | Error>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = statuses.length > 1 ? statuses.shift() : statuses[0];
    if (next instanceof Error) throw next;
    return new Response('{}', { status: next });
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

function wake(config: RunCompletionWakeConfig | undefined, f: typeof fetch, env: NodeJS.ProcessEnv = TOKEN_ENV) {
  return new RunCompletionWake(config, undefined, { fetch: f, sleep: async () => undefined, env });
}

const pending = (runId: string) => fs.existsSync(path.join(wakeDir(), `${runId}.json`));
const notTerminal = () => undefined;

describe('run-completion wake', () => {
  it('wakes the agent that started the run, once, with only orchestrator-made text', async () => {
    const { fn, calls } = fetchMock([200]);
    const w = wake(ENABLED, fn);
    withToolCaller({ agentId: 'revx' }, () => w.register('wf-1', 'council', notTerminal));
    expect(pending('wf-1')).toBe(true);

    await w.onTerminal('wf-1', { state: 'completed', outcome: 'verified' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://127.0.0.1:1/hooks/wake');
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer hook-token');
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toEqual({
      agentId: 'revx',
      mode: 'now',
      text: 'claw-orchestrator: run wf-1 (council) ended — state completed, outcome verified. Read its status before acting on it.',
    });
    expect(pending('wf-1')).toBe(false);

    // A second terminal event for the same run finds nothing left to send.
    await w.onTerminal('wf-1', { state: 'completed' });
    expect(calls).toHaveLength(1);
  });

  it('does nothing for a run no identified agent started', async () => {
    const { fn, calls } = fetchMock([200]);
    const w = wake(ENABLED, fn);
    w.register('wf-2', 'fanout', notTerminal);
    withToolCaller({}, () => w.register('wf-3', 'fanout', notTerminal));
    withToolCaller({ agentId: '../escape' }, () => w.register('wf-4', 'fanout', notTerminal));
    await w.onTerminal('wf-2', { state: 'completed' });
    await w.onTerminal('wf-3', { state: 'completed' });
    await w.onTerminal('wf-4', { state: 'completed' });
    expect(calls).toHaveLength(0);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('is off unless enabled', async () => {
    const { fn, calls } = fetchMock([200]);
    for (const cfg of [undefined, {}, { enabled: false }]) {
      const w = wake(cfg, fn);
      withToolCaller({ agentId: 'revx' }, () => w.register('wf-5', 'council', notTerminal));
      await w.onTerminal('wf-5', { state: 'completed' });
    }
    expect(calls).toHaveLength(0);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('retries until the Gateway accepts the wake', async () => {
    const { fn, calls } = fetchMock([new Error('ECONNREFUSED'), 503, 200]);
    const w = wake(ENABLED, fn);
    withToolCaller({ agentId: 'univ4' }, () => w.register('wf-6', 'fanout', notTerminal));
    await w.onTerminal('wf-6', { state: 'failed' });
    expect(calls).toHaveLength(3);
    expect(pending('wf-6')).toBe(false);
  });

  it('keeps an undelivered notice for the next sweep, which sends it', async () => {
    const down = fetchMock([new Error('ECONNREFUSED')]);
    const w = wake(ENABLED, down.fn);
    withToolCaller({ agentId: 'krx' }, () => w.register('wf-7', 'autoloop', notTerminal));
    await w.onTerminal('wf-7', { state: 'cancelled' });
    expect(down.calls).toHaveLength(WAKE_RETRY_DELAYS_MS.length);
    expect(pending('wf-7')).toBe(true);

    const up = fetchMock([200]);
    await wake(ENABLED, up.fn).sweep(() => ({ exists: true, terminal: { state: 'cancelled' } }));
    expect(up.calls).toHaveLength(1);
    expect(JSON.parse(String(up.calls[0].init.body)).agentId).toBe('krx');
    expect(pending('wf-7')).toBe(false);
  });

  it('sweeps only ended runs, and drops notices whose run is gone', async () => {
    const { fn, calls } = fetchMock([200]);
    const w = wake(ENABLED, fn);
    withToolCaller({ agentId: 'main' }, () => {
      w.register('wf-running', 'council', notTerminal);
      w.register('wf-deleted', 'council', notTerminal);
    });
    await w.sweep((runId) => (runId === 'wf-running' ? { exists: true } : { exists: false }));
    expect(calls).toHaveLength(0);
    expect(pending('wf-running')).toBe(true);
    expect(pending('wf-deleted')).toBe(false);
  });

  it('sends at once when the run had already ended before it was registered', async () => {
    const { fn, calls } = fetchMock([200]);
    const w = wake(ENABLED, fn);
    withToolCaller({ agentId: 'revx' }, () => w.register('wf-8', 'ultraplan', () => ({ state: 'completed' })));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await vi.waitFor(() => expect(pending('wf-8')).toBe(false));
  });

  it('sends nothing without a token, and reads a token file when one is configured', async () => {
    const { fn, calls } = fetchMock([200]);
    const noToken = wake(ENABLED, fn, {});
    withToolCaller({ agentId: 'revx' }, () => noToken.register('wf-9', 'council', notTerminal));
    await noToken.onTerminal('wf-9', { state: 'completed' });
    expect(calls).toHaveLength(0);
    expect(pending('wf-9')).toBe(true);

    const tokenFile = path.join(dir, 'token');
    fs.writeFileSync(tokenFile, 'from-file\n');
    await wake({ ...ENABLED, tokenFile }, fn, {}).onTerminal('wf-9', { state: 'completed' });
    expect(calls).toHaveLength(1);
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer from-file');
  });
});

describe('SessionManager with the run-completion wake', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-wake-mgr-'));
    process.env.OPENCLAW_HOOKS_TOKEN = 'hook-token';
  });
  afterEach(() => {
    delete process.env.OPENCLAW_HOOKS_TOKEN;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function manager(config: RunCompletionWakeConfig) {
    const { SessionManager } = await import('../session-manager.js');
    const m = new SessionManager({ runCompletionWake: config });
    const kernel = (
      m as unknown as {
        kernel: { setExecutor: (k: string, f: unknown) => void; wait: (id: string) => Promise<unknown> };
      }
    ).kernel;
    kernel.setExecutor('agent', async () => ({ ok: true, output: 'done' }));
    return { m, kernel };
  }

  it('wakes the agent whose tool call started the workflow', async () => {
    const { fn, calls } = fetchMock([200]);
    vi.stubGlobal('fetch', fn);
    const { m, kernel } = await manager(ENABLED);
    try {
      const rec = await withToolCaller({ agentId: 'revx' }, () =>
        m.workflowStart({ name: 'demo', cwd: tmp, nodes: [{ id: 'a', kind: 'agent', prompt: 'x' }] }),
      );
      await kernel.wait(rec.runId);
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      const body = JSON.parse(String(calls[0].init.body));
      expect(body.agentId).toBe('revx');
      expect(body.text).toContain(`run ${rec.runId} (demo) ended — state completed`);
      await vi.waitFor(() => expect(pending(rec.runId)).toBe(false));
    } finally {
      await m.shutdown();
    }
  });

  it('sends nothing for a run started outside an agent tool call', async () => {
    const { fn, calls } = fetchMock([200]);
    vi.stubGlobal('fetch', fn);
    const { m, kernel } = await manager(ENABLED);
    try {
      const rec = await m.workflowStart({ name: 'demo', cwd: tmp, nodes: [{ id: 'a', kind: 'agent', prompt: 'x' }] });
      await kernel.wait(rec.runId);
      await new Promise((r) => setTimeout(r, 50));
      expect(calls).toHaveLength(0);
    } finally {
      await m.shutdown();
    }
  });
});

describe('plugin registration', () => {
  type Registered = { name?: string; execute?: unknown } | ((ctx: { agentId?: string }) => { name: string });

  async function register(pluginConfig: Record<string, unknown>) {
    const { default: plugin } = await import('../index.js');
    const regs: Array<{ def: Registered; opts?: { name?: string } }> = [];
    plugin.register({
      pluginConfig,
      logger: { info() {}, warn() {}, error() {} },
      registerTool: (def: Registered, opts?: { name?: string }) => regs.push({ def, opts }),
      on() {},
      registerHttpRoute() {},
      registerService() {},
    } as unknown as Parameters<typeof plugin.register>[0]);
    return regs;
  }

  it('registers plain tool objects when the wake is off', async () => {
    const regs = await register({});
    expect(regs.length).toBeGreaterThan(0);
    expect(regs.every((r) => typeof r.def === 'object')).toBe(true);
  });

  it('registers the same tools as named factories when the wake is on', async () => {
    const off = await register({});
    const on = await register({ runCompletionWake: { enabled: true } });
    expect(on.every((r) => typeof r.def === 'function' && typeof r.opts?.name === 'string')).toBe(true);
    const built = on.map((r) => (r.def as (ctx: { agentId?: string }) => { name: string })({ agentId: 'revx' }));
    expect(built.map((t) => t.name)).toEqual(on.map((r) => r.opts?.name));
    expect(built.map((t) => t.name)).toEqual(off.map((r) => (r.def as { name: string }).name));
  });
});
