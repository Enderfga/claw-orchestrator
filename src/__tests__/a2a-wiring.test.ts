/**
 * The `a2a` engine on every surface that starts an engine: presets, the HTTP
 * guard, the CLI flags, an executor, the session manager's resume handle, and
 * the modes (fan-out, council, workflow nodes, solve, goal) — and the modes
 * that cannot hold an A2A agent refusing it.
 *
 * The mode tests go through the real kernel and node executors down to a fake
 * session, as invariants.test.ts does for ACP agents.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { Command } from 'commander';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-a2a-wiring-home-'));
process.env.HOME = HOME;
process.env.CLAWO_SESSIONS_DIR = path.join(HOME, 'sessions');
process.env.CLAWO_CONFIG = path.join(HOME, 'config.json');

const { SessionManager } = await import('../session-manager.js');
const { validatePreset, resolveA2aAgent, resolveCustomEngine, resolveAcpAgent } = await import('../engine-presets.js');
const { __rejectCustomEngineOverHttpForTest: rejectOverHttp } = await import('../embedded-server.js');
const { addEngineFlags, engineFromFlags } = await import('../../bin/session-flags.js');
const { normalizeExecutorSpec } = await import('../orchestrator.js');
const { validateSpec } = await import('../kernel/engine.js');
const { ENGINE_TYPES, engineHasNativeConversation } = await import('../types.js');
const { CLAWO_SESSION_EXTENSION } = await import('../a2a/protocol.js');
const { withPlanInstruction } = await import('../capability-fallbacks.js');
type SessionManager = InstanceType<typeof SessionManager>;
type SessionConfig = import('../types.js').SessionConfig;
type ISession = import('../types.js').ISession;

const QUIET = { info() {}, warn() {}, error() {}, debug() {} } as never;

/** JSON from the wire, read loosely. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Wire = any;

const PRESET = {
  id: 'remote-agent',
  tier: 'community',
  description: 'A remote A2A agent.',
  provenance: { maintainer: 'someone', verifiedAgainst: '1.0', verifiedOn: '2026-11-29' },
  a2a: { name: 'remote', url: 'https://agent.example.com', tokenEnv: 'REMOTE_AGENT_TOKEN', skill: 'coding' },
};

describe('a2a presets and agent references', () => {
  it('validates an a2a block: a name, an https URL, a variable name for the token', () => {
    expect(validatePreset(PRESET, 'remote-agent.json').a2a).toMatchObject({ url: 'https://agent.example.com' });
    const bad = (a2a: Record<string, unknown>) => () => validatePreset({ ...PRESET, a2a }, 'x.json');
    expect(bad({ name: 'r', url: 'http://agent.example.com' })).toThrow(/https URL/);
    expect(bad({ name: 'r', url: 'not a url' })).toThrow(/https URL/);
    expect(bad({ url: 'https://agent.example.com' })).toThrow(/a2a.name/);
    expect(bad({ name: 'r', url: 'https://a.example', tokenEnv: 'sk-live-123' })).toThrow(/environment variable name/);
    expect(bad({ name: 'r', url: 'https://a.example', session: 'x' })).toThrow(/a2a.session/);
    expect(
      validatePreset({ ...PRESET, a2a: { ...PRESET.a2a, interfaceOrigins: ['https://api.example.com'] } }, 'x.json')
        .a2a,
    ).toMatchObject({ interfaceOrigins: ['https://api.example.com'] });
    for (const origins of [['http://api.example.com'], ['https://api.example.com/rpc'], 'https://api.example.com']) {
      expect(bad({ name: 'r', url: 'https://a.example', interfaceOrigins: origins })).toThrow(/list of https origins/);
    }
    expect(() => validatePreset({ ...PRESET, acp: { name: 'k', command: 'kimi' } }, 'x.json')).toThrow(
      /exactly one of `engine`, `acp` and `a2a`/,
    );
  });

  it('takes an agent by URL, named after its host, and an inline config as given', () => {
    expect(resolveA2aAgent('https://agent.example.com:8443/a')).toEqual({
      name: 'agent.example.com:8443',
      url: 'https://agent.example.com:8443/a',
    });
    expect(resolveA2aAgent({ url: 'http://127.0.0.1:1' })).toEqual({ url: 'http://127.0.0.1:1' });
    expect(() => resolveA2aAgent({ url: 'http://x', tokenEnv: 'not valid' })).toThrow(/environment variable name/);
    expect(resolveA2aAgent(undefined)).toBeUndefined();
  });

  it('says which engine starts a preset of another kind', () => {
    expect(() => resolveA2aAgent('kimi-code')).toThrow(/an ACP agent: start it with engine 'acp'/);
    expect(() => resolveCustomEngine('kimi-code')).toThrow(/an ACP agent: start it with engine 'acp'/);
    expect(() => resolveAcpAgent('zcode')).toThrow(/a custom engine: start it with engine 'custom'/);
    expect(() => resolveA2aAgent('no-such-preset')).toThrow(/Unknown engine preset 'no-such-preset'/);
  });

  it('is refused over HTTP as an inline config, and taken as a preset id or URL', () => {
    expect(rejectOverHttp({ a2aAgent: { url: 'https://x' } })).toMatch(/a2aAgent may not be given as an inline config/);
    expect(rejectOverHttp({ a2aAgent: { tokenEnv: 'AWS_SECRET_ACCESS_KEY' } })).toMatch(/inline config/);
    expect(rejectOverHttp({ agents: [{ a2a_agent: { url: 'https://x' } }] })).toMatch(/agents\[0\]\.a2a_agent/);
    expect(rejectOverHttp({ a2aAgent: 'https://agent.example.com' })).toBeNull();
    expect(rejectOverHttp({ synthesisA2aAgent: 'remote-agent' })).toBeNull();
  });

  it('is an engine with a conversation of its own', () => {
    expect(ENGINE_TYPES).toContain('a2a');
    expect(engineHasNativeConversation('a2a')).toBe(true);
  });
});

describe('the CLI and the executor name an A2A agent', () => {
  const parse = (argv: string[]) => {
    const cmd = addEngineFlags(new Command().exitOverride().option('-e, --engine <engine>'));
    cmd.parse(['node', 'clawo', ...argv]);
    return engineFromFlags(cmd.opts());
  };

  it('takes --a2a <preset|url>, or -e a2a --a2a-agent', () => {
    expect(parse(['--a2a', 'https://agent.example.com'])).toEqual({
      engine: 'a2a',
      a2aAgent: 'https://agent.example.com',
    });
    expect(parse(['-e', 'a2a', '--a2a-agent', 'remote-agent'])).toEqual({ engine: 'a2a', a2aAgent: 'remote-agent' });
    expect(() => parse(['--a2a', 'x', '--codex'])).toThrow(/pick one engine/);
    expect(() => parse(['--a2a-agent', 'x'])).toThrow(/go with -e acp \/ -e a2a/);
  });

  it('reads "a2a:<agent>" as an executor, URL included', () => {
    expect(normalizeExecutorSpec('a2a:https://agent.example.com/x')).toEqual({
      engine: 'a2a',
      a2aAgent: 'https://agent.example.com/x',
    });
    expect(() => normalizeExecutorSpec('a2a')).toThrow(/an a2a executor names its agent/);
  });

  it('checks that a goal on a2a names its agent', () => {
    const spec = (node: Record<string, unknown>) => ({
      name: 'g',
      cwd: os.tmpdir(),
      nodes: [{ id: 'goal', kind: 'goal', objective: 'x', engine: 'a2a', ...node }],
    });
    expect(() => validateSpec(spec({}) as never)).toThrow(/a goal on engine 'a2a' names its agent/);
    expect(() => validateSpec(spec({ a2aAgent: 'https://agent.example.com' }) as never)).not.toThrow();
  });
});

// ─── The session manager ────────────────────────────────────────────────────

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

/** An A2A agent that answers every message with a completed task in context `ctx-7`; `capabilities` go on its card. */
async function tinyAgent(capabilities: Record<string, unknown> = {}): Promise<{
  url: string;
  close: () => Promise<void>;
  messages: Array<Record<string, Wire>>;
}> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const messages: Array<Record<string, Wire>> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url?.endsWith('agent-card.json')) {
        res.end(
          JSON.stringify({
            name: 'tiny',
            description: 'd',
            version: '1',
            supportedInterfaces: [{ url: `${url}/`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
            capabilities,
            defaultInputModes: ['text/plain'],
            defaultOutputModes: ['text/plain'],
            skills: [],
          }),
        );
        return;
      }
      const rpc = JSON.parse(body);
      messages.push(rpc.params.message);
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            task: {
              id: `t${messages.length}`,
              contextId: 'ctx-7',
              status: { state: 'TASK_STATE_COMPLETED' },
              artifacts: [{ artifactId: 'a', parts: [{ text: `answer ${messages.length}` }] }],
            },
          },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  return { url, messages, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe('an a2a session in the session manager', () => {
  it('runs on the a2a engine, records the context as its resume handle, and continues it when started again by name', async () => {
    const agent = await tinyAgent();
    const mgr = new SessionManager({}, QUIET);
    try {
      await mgr.startSession({ name: 'remote', engine: 'a2a', a2aAgent: agent.url, cwd: os.tmpdir() });
      const r = await mgr.sendMessage('remote', 'hi');
      expect(r.output).toBe('answer 1');
      expect(r.sessionId).toBe('ctx-7');
      expect(mgr.listPersistedSessions().find((p) => p.name === 'remote')).toMatchObject({
        engine: 'a2a',
        claudeSessionId: 'ctx-7',
      });
      await mgr.stopSession('remote', { keepPersisted: true });
      // Started by name again (the agent still named, as a registry entry holds no agent).
      await mgr.startSession({ name: 'remote', engine: 'a2a', a2aAgent: agent.url, cwd: os.tmpdir() });
      await mgr.sendMessage('remote', 'again');
      expect(agent.messages.map((m) => m.contextId)).toEqual([undefined, 'ctx-7']);
    } finally {
      await mgr.shutdown();
      await agent.close();
    }
  });

  it('sends a plan send as `plan` in the session extension, and to an agent without it as the plan instruction', async () => {
    const withExt = await tinyAgent({ extensions: [{ uri: CLAWO_SESSION_EXTENSION }] });
    const plain = await tinyAgent();
    const mgr = new SessionManager({}, QUIET);
    try {
      await mgr.startSession({ name: 'ext', engine: 'a2a', a2aAgent: withExt.url, cwd: os.tmpdir() });
      await mgr.startSession({ name: 'plain', engine: 'a2a', a2aAgent: plain.url, cwd: os.tmpdir() });
      expect(await mgr.sendMessage('ext', 'how would you split the parser?', { plan: true })).toMatchObject({
        output: 'answer 1',
      });
      expect(withExt.messages[0].parts[0].text).toBe('how would you split the parser?');
      expect(withExt.messages[0].metadata[CLAWO_SESSION_EXTENSION]).toMatchObject({ plan: true });
      expect(await mgr.sendMessage('plain', 'how would you split the parser?', { plan: true })).toMatchObject({
        output: 'answer 1',
      });
      expect(plain.messages[0].parts[0].text).toBe(withPlanInstruction('how would you split the parser?'));
      expect(plain.messages[0].metadata).toBeUndefined();
      const [ext] = await mgr.engineCapabilities({ name: 'ext' });
      const [bare] = await mgr.engineCapabilities({ name: 'plain' });
      expect([ext.plan, bare.plan]).toEqual(['native', 'fallback']);
    } finally {
      await mgr.shutdown();
      await withExt.close();
      await plain.close();
    }
  });

  it('refuses an a2a session with no agent', async () => {
    const mgr = new SessionManager({}, QUIET);
    try {
      await expect(mgr.startSession({ name: 'x', engine: 'a2a', cwd: os.tmpdir() })).rejects.toThrow(
        /engine 'a2a' needs `a2aAgent`/,
      );
    } finally {
      await mgr.shutdown();
    }
  });
});

// ─── The modes ──────────────────────────────────────────────────────────────

interface Observed {
  config: Partial<SessionConfig>;
}
let observed: Observed[] = [];
let mgr: SessionManager;
let wfDir: string;

class FakeSession extends EventEmitter {
  sessionId = `fake-${Math.random().toString(36).slice(2, 8)}`;
  private stats = {
    turns: 0,
    turnsSucceeded: 0,
    toolCalls: 0,
    toolErrors: 0,
    tokensIn: 0,
    tokensOut: 0,
    cachedTokens: 0,
    costUsd: 0,
    isReady: true,
    startTime: new Date().toISOString(),
    lastActivity: new Date().toISOString(),
    contextPercent: 0,
    retries: 0,
  };
  async start(): Promise<unknown> {
    return this;
  }
  async send(): Promise<{ text: string; event: Record<string, unknown> }> {
    this.stats.turns++;
    this.stats.turnsSucceeded++;
    return { text: 'ok\n[CONSENSUS: YES]', event: { type: 'result', subtype: 'success' } };
  }
  stop(): void {}
  getStats(): typeof this.stats {
    return { ...this.stats };
  }
  getCost(): { totalUsd: number } {
    return { totalUsd: 0 };
  }
  getHistory(): never[] {
    return [];
  }
}

function gitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-a2a-repo-'));
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'README.md'), 'x\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  return dir;
}

describe('an A2A agent is named on every surface that can start one', () => {
  beforeEach(() => {
    observed = [];
    wfDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-a2a-wf-'));
    process.env.CLAWO_WF_DIR = wfDir;
    mgr = new SessionManager({}, QUIET);
    (mgr as unknown as { _createSession: (e: string, c: Partial<SessionConfig>) => ISession })._createSession = (
      _e,
      config,
    ) => {
      observed.push({ config });
      return new FakeSession() as unknown as ISession;
    };
  });
  afterEach(async () => {
    await mgr.shutdown();
    fs.rmSync(wfDir, { recursive: true, force: true });
  });
  const wait = (id: string) => (mgr as unknown as { kernel: { wait(id: string): Promise<unknown> } }).kernel.wait(id);
  const started = (suffix: string) => observed.find((o) => o.config.name?.includes(suffix))!.config;

  it('fan-out starts each worker and the synthesis pass with its A2A agent, the synthesis not held to a sandbox', async () => {
    const cwd = gitRepo();
    const fan = await mgr.fanoutStart({
      task: 'T',
      projectDir: cwd,
      agents: [
        { name: 'far', engine: 'a2a', a2aAgent: 'https://agent.example.com' },
        { name: 'near', engine: 'a2a', a2aAgent: 'remote-agent' },
      ],
      synthesize: true,
      synthesisEngine: 'a2a',
      synthesisA2aAgent: 'remote-agent',
    } as never);
    await wait(fan.id);
    expect(started('-far')).toMatchObject({ engine: 'a2a', a2aAgent: 'https://agent.example.com' });
    expect(started('-synthesis')).toMatchObject({ engine: 'a2a', a2aAgent: 'remote-agent' });
    expect(started('-synthesis').sandboxMode).toBeUndefined();
  });

  it('a council seat, a workflow agent node and a goal start their A2A agent', { timeout: 60_000 }, async () => {
    const cwd = gitRepo();
    const council = await mgr.councilStart('build it', {
      agents: [{ name: 'far', emoji: '', persona: 'P', engine: 'a2a', a2aAgent: 'https://agent.example.com' }],
      maxRounds: 1,
      projectDir: cwd,
    });
    await wait(council.id);
    expect(started('far')).toMatchObject({ engine: 'a2a', a2aAgent: 'https://agent.example.com' });

    const node = await mgr.workflowStart({
      name: 'a2a-node',
      cwd,
      nodes: [{ id: 'work', kind: 'agent', prompt: 'do it', engine: 'a2a', a2aAgent: 'remote-agent' }],
    } as never);
    await wait(node.runId);
    expect(started('-work-')).toMatchObject({ engine: 'a2a', a2aAgent: 'remote-agent' });
  });

  it("solve's implementer and a goal template carry the A2A agent into their nodes", async () => {
    const { solveWorkflow, goalWorkflow } = await import('../kernel/templates/index.js');
    const spec = solveWorkflow({
      task: 't',
      cwd: os.tmpdir(),
      scouts: [{ name: 's', engine: 'a2a', a2aAgent: 'https://a.example' }],
      implementer: { engine: 'a2a', a2aAgent: 'remote-agent' },
    } as never);
    const nodes = spec.nodes as Array<{ id: string; a2aAgent?: string; fixer?: { a2aAgent?: string } }>;
    expect(nodes.find((n) => n.id === 'implement')!.a2aAgent).toBe('remote-agent');
    // A fix-on-red round runs as the implementer did.
    expect(nodes.find((n) => n.id === 'verify')!.fixer!.a2aAgent).toBe('remote-agent');
    const goal = goalWorkflow({ task: 'g', cwd: os.tmpdir(), engine: 'a2a', a2aAgent: 'https://a.example' } as never);
    expect((goal.nodes as Array<{ id: string; a2aAgent?: string }>).find((n) => n.id === 'goal')!.a2aAgent).toBe(
      'https://a.example',
    );
  });

  it('autoloop and ultrareview refuse an A2A agent', async () => {
    await expect(mgr.ultrareviewStart(gitRepo(), { engines: ['a2a'] } as never)).rejects.toThrow(
      /ultrareview cannot use a2a/,
    );
  });
});
