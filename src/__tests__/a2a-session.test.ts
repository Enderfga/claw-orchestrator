/**
 * The `a2a` engine: a session that talks to a remote A2A agent.
 *
 * Two agents stand in for the remote one: clawo's own embedded server over a
 * fake session manager (streaming, the session extension, cancel, a message
 * mid-turn), and a minimal A2A agent written here (no streaming, no extension,
 * tasks polled), with what each was sent recorded.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { EmbeddedServer } from '../embedded-server.js';
import { PersistentA2aSession, a2aCancelsSent } from '../persistent-a2a-session.js';
import { describeCapabilities } from '../engine-capabilities.js';
import { A2aClient, cardUrlOf, credentialFor, originTokenEnv, pickInterface, type FetchLike } from '../a2a/client.js';
import { _resetInstalledEngines } from '../a2a/server.js';
import { CLAWO_SESSION_EXTENSION as EXT, readSse, type AgentCard } from '../a2a/protocol.js';
import type { SessionConfig, TurnResult } from '../types.js';
import { SessionManager } from '../session-manager.js';

/** JSON from the wire, read loosely. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Wire = any;

const TOKEN = 'e'.repeat(64);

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

const live: PersistentA2aSession[] = [];
const servers: Array<{ stop(): Promise<void> | void }> = [];
afterEach(async () => {
  for (const s of live.splice(0)) s.stop();
  for (const s of servers.splice(0)) await s.stop();
});

let fakeBin: string;
const saved = { PATH: process.env.PATH };
beforeAll(() => {
  fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-a2a-bin-'));
  for (const bin of ['claude', 'codex']) fs.writeFileSync(path.join(fakeBin, bin), '#!/bin/sh\n', { mode: 0o755 });
  process.env.CLAWO_A2A_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-a2a-ctx-'));
  process.env.CLAWO_CONFIG = path.join(process.env.CLAWO_A2A_DIR, 'no-config.json');
});
afterAll(() => {
  process.env.PATH = saved.PATH;
  delete process.env.CLAWO_A2A_DIR;
  delete process.env.CLAWO_CONFIG;
});

// ─── A clawo agent: the embedded server over a fake manager ─────────────────

function fakeManager() {
  const sessions = new Set<string>();
  const m = {
    starts: [] as Array<Record<string, unknown>>,
    sends: [] as Array<{ name: string; message: string; options: Record<string, unknown> }>,
    mid: [] as string[],
    interrupts: 0,
    release: undefined as undefined | (() => void),
    hang: false,
    getVersion: () => '8.0.0-test',
    listSessions: () => [],
    hasSession: (n: string) => sessions.has(n),
    listPersistedSessions: () => [],
    async startSession(c: Record<string, unknown>) {
      sessions.add(c.name as string);
      m.starts.push(c);
      return { name: c.name as string, engine: (c.engine as string) ?? 'claude', model: c.model as string | undefined };
    },
    async sendMessage(
      name: string,
      message: string,
      options: Record<string, unknown> & { onChunk?: (c: string) => void },
    ) {
      m.sends.push({ name, message, options });
      options.onChunk?.('echo: ');
      if (m.hang) {
        await new Promise<void>((r) => (m.release = r));
        return { output: 'echo: ', error: 'interrupted' };
      }
      options.onChunk?.(message);
      return { output: `echo: ${message}`, usage: { tokensIn: 100, tokensOut: 7, costUsd: 0.01 } };
    },
    async interruptSession() {
      m.interrupts++;
      m.release?.();
      return { interrupted: true };
    },
    async deliverMidTurn(_n: string, text: string) {
      m.mid.push(text);
      return true;
    },
    async stopSession() {},
  };
  return m;
}

async function clawoAgent(): Promise<{ url: string; m: ReturnType<typeof fakeManager> }> {
  process.env.PATH = fakeBin;
  _resetInstalledEngines();
  process.env.OPENCLAW_SERVER_TOKEN = TOKEN;
  const port = await freePort();
  const m = fakeManager();
  const server = new EmbeddedServer(m as unknown as SessionManager, port);
  await server.start();
  servers.push({
    stop: async () => {
      m.release?.();
      await server.stop();
      delete process.env.OPENCLAW_SERVER_TOKEN;
      process.env.PATH = saved.PATH;
    },
  });
  process.env[originTokenEnv(`http://127.0.0.1:${port}`)!] = TOKEN;
  return { url: `http://127.0.0.1:${port}`, m };
}

async function open(a2aAgent: SessionConfig['a2aAgent'], over: Partial<SessionConfig> = {}) {
  const s = new PersistentA2aSession({
    name: 't',
    cwd: os.tmpdir(),
    permissionMode: 'bypassPermissions',
    a2aAgent,
    ...over,
  } as SessionConfig);
  live.push(s);
  await s.start();
  return s;
}

const turn = async (s: PersistentA2aSession, text: string, opts: Record<string, unknown> = {}) =>
  (await s.send(text, { waitForComplete: true, ...opts })) as TurnResult;

// ─── A plain A2A agent: no streaming, no extension ──────────────────────────

interface Plain {
  url: string;
  calls: Array<{ method: string; params: Record<string, Wire>; headers: http.IncomingHttpHeaders }>;
  /** What GetTask answers, in order; the last one repeats. */
  script: Array<Record<string, unknown>>;
  /** How long SendMessage takes to answer. */
  sendDelayMs: number;
}

async function plainAgent(card: Partial<AgentCard> = {}): Promise<Plain> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const agent: Plain = { url, calls: [], script: [], sendDelayMs: 0 };
  let polls = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/.well-known/agent-card.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'plain',
            description: 'a plain agent',
            supportedInterfaces: [{ url: `${url}/rpc`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
            version: '1',
            capabilities: { streaming: false },
            defaultInputModes: ['text/plain'],
            defaultOutputModes: ['text/plain'],
            skills: [{ id: 'chat', name: 'chat', description: 'd', tags: [] }],
            ...card,
          }),
        );
        return;
      }
      const rpc = JSON.parse(body);
      agent.calls.push({ method: rpc.method, params: rpc.params, headers: req.headers });
      const answer = (result: unknown) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
      };
      const ctx = rpc.params?.message?.contextId ?? 'ctx-plain';
      if (rpc.method === 'SendMessage') {
        polls = 0;
        const task = { id: `task-${agent.calls.length}`, contextId: ctx, status: { state: 'TASK_STATE_WORKING' } };
        setTimeout(() => answer({ task }), agent.sendDelayMs);
      } else if (rpc.method === 'GetTask') {
        const step = agent.script[Math.min(polls++, agent.script.length - 1)];
        answer({ id: rpc.params.id, contextId: ctx, ...step });
      } else if (rpc.method === 'CancelTask') {
        agent.script = [{ status: { state: 'TASK_STATE_CANCELED' } }];
        answer({ id: rpc.params.id, contextId: ctx, status: { state: 'TASK_STATE_CANCELED' } });
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'no' } }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  servers.push({ stop: () => new Promise<void>((r) => server.close(() => r())) });
  return agent;
}

const completed = (text: string) => ({
  status: { state: 'TASK_STATE_COMPLETED' },
  artifacts: [{ artifactId: 'a', parts: [{ text }] }],
});

// ─── An agent whose answers the test writes ─────────────────────────────────

/** An HTTP server on a free port, stopped after the test. */
async function listen(handler: http.RequestListener): Promise<string> {
  const port = await freePort();
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  servers.push({ stop: () => new Promise<void>((r) => server.close(() => r())) });
  return `http://127.0.0.1:${port}`;
}

/** An agent with `card` merged into a minimal one; `handle` answers each JSON-RPC request. */
async function scriptedAgent(
  card: Partial<AgentCard>,
  handle: (rpc: Wire, res: http.ServerResponse) => void,
): Promise<{ url: string; calls: Wire[] }> {
  const calls: Wire[] = [];
  let url = '';
  url = await listen((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/.well-known/agent-card.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'scripted',
            description: 'd',
            supportedInterfaces: [{ url: `${url}/rpc`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
            version: '1',
            capabilities: {},
            defaultInputModes: ['text/plain'],
            defaultOutputModes: ['text/plain'],
            skills: [],
            ...card,
          }),
        );
        return;
      }
      const rpc = JSON.parse(body);
      calls.push({ ...rpc, headers: req.headers });
      handle(rpc, res);
    });
  });
  return { url, calls };
}

const answer = (res: http.ServerResponse, id: unknown, result: unknown) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
};
const rpcError = (res: http.ServerResponse, id: unknown, code: number, message: string) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }));
};
/** A stream of `events` that then closes. */
const sse = (res: http.ServerResponse, id: unknown, events: unknown[]) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const result of events) res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\n\n`);
  res.end();
};

// ─── Against a clawo agent ──────────────────────────────────────────────────

describe('a2a engine against a clawo agent', () => {
  it('streams each turn and keeps the context, so the remote session carries the conversation', async () => {
    const { url, m } = await clawoAgent();
    const s = await open(url);
    const chunks: string[] = [];
    const first = await turn(s, 'one', { callbacks: { onText: (t: string) => chunks.push(t) } });
    expect(first.text).toBe('echo: one');
    expect(first.event).toMatchObject({ subtype: 'success', is_error: false, task_state: 'TASK_STATE_COMPLETED' });
    expect(chunks.join('')).toBe('echo: one');
    const contextId = s.getStats().a2aContextId!;
    expect(m.starts[0].name).toBe(`a2a-${contextId}`);
    await turn(s, 'two');
    expect(m.starts).toHaveLength(1);
    expect(m.sends.map((x) => [x.name, x.message])).toEqual([
      [`a2a-${contextId}`, 'one'],
      [`a2a-${contextId}`, 'two'],
    ]);
    // Usage is what the agent reported, not an estimate.
    const stats = s.getStats();
    expect(stats).toMatchObject({ turns: 2, turnsSucceeded: 2, tokensIn: 200, tokensOut: 14, costUsd: 0.02 });
    expect(stats.tokensEstimated).toBeUndefined();
  });

  it('resumes a context by its id: the first message carries it and no session fields', async () => {
    const { url, m } = await clawoAgent();
    const first = await open(url);
    await turn(first, 'hello');
    const contextId = first.getStats().a2aContextId!;
    first.stop();
    const again = await open({ url, skill: 'codex' }, { resumeSessionId: contextId });
    await turn(again, 'and again');
    expect(m.starts).toHaveLength(1);
    expect(m.sends.at(-1)!.name).toBe(`a2a-${contextId}`);
  });

  it("sends the skill, the agent's session fields, the model and the sandbox with the first message, and effort and plan per turn", async () => {
    const { url, m } = await clawoAgent();
    const s = await open(
      { url, skill: 'codex', session: { permissionMode: 'plan' } },
      { model: 'gpt-x', sandboxMode: 'read-only', effort: 'high' },
    );
    await turn(s, 'go');
    expect(m.starts[0]).toMatchObject({
      engine: 'codex',
      model: 'gpt-x',
      permissionMode: 'plan',
      sandboxMode: 'read-only',
    });
    await turn(s, 'more', { plan: true, effort: 'low', model: 'gpt-y' });
    expect(m.sends[1].options).toMatchObject({ plan: true, effort: 'low', model: 'gpt-y' });
    expect(s.perSendModel).toBe(true);
    expect(s.planPerSend).toBe(true);
  });

  it('refuses a skill the agent does not list', async () => {
    const { url } = await clawoAgent();
    await expect(open({ url, skill: 'grok' })).rejects.toThrow(/has no skill 'grok'.*coding, claude, codex/);
  });

  it('interrupts a turn with CancelTask: the remote turn is interrupted and this turn ends interrupted', async () => {
    const { url, m } = await clawoAgent();
    m.hang = true;
    const s = await open(url);
    const running = turn(s, 'long');
    await new Promise((r) => setTimeout(r, 100));
    expect(s.turnRunning).toBe(true);
    expect(s.interruptRun()).toBe(true);
    const result = await running;
    expect(m.interrupts).toBe(1);
    expect(result.event).toMatchObject({ is_error: true, result: 'interrupted', task_state: 'TASK_STATE_CANCELED' });
    expect(result.text).toBe('echo: ');
    expect(s.interruptRun()).toBe(false);
  });

  it('hands a message to the running task (deliverMidTurn)', async () => {
    const { url, m } = await clawoAgent();
    m.hang = true;
    const s = await open(url);
    const running = turn(s, 'long');
    await new Promise((r) => setTimeout(r, 100));
    expect(await s.deliverMidTurn('also this')).toBe(true);
    expect(m.mid).toEqual(['also this']);
    s.interruptRun();
    await running;
    expect(await s.deliverMidTurn('too late')).toBe(false);
  });

  it('sends images as raw parts to an agent whose card takes them', async () => {
    const { url, m } = await clawoAgent();
    const s = await open(url);
    const img = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-a2a-img-')), 'p.png');
    fs.writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await turn(s, 'look', { images: [img] });
    expect((m.sends[0].options.images as string[]).length).toBe(1);
  });
});

// ─── Against a plain agent ──────────────────────────────────────────────────

describe('a2a engine against an agent with no streaming and no session extension', () => {
  it('polls the task until it ends, and estimates the tokens the agent does not report', async () => {
    const agent = await plainAgent();
    agent.script = [{ status: { state: 'TASK_STATE_WORKING' } }, completed('the answer')];
    const s = await open(agent.url);
    const r = await turn(s, 'question');
    expect(r.text).toBe('the answer');
    expect(agent.calls.map((c) => c.method)).toEqual(['SendMessage', 'GetTask', 'GetTask']);
    expect(agent.calls[0].params.configuration).toEqual({ returnImmediately: true });
    expect(agent.calls[0].params.message.metadata).toBeUndefined();
    expect(agent.calls[0].headers['a2a-version']).toBe('1.0');
    const stats = s.getStats();
    expect(stats.tokensEstimated).toBe(true);
    expect(stats.tokensIn).toBe(Math.ceil('question'.length / 4));
    expect(stats.a2aContextId).toBe('ctx-plain');
    await turn(s, 'next');
    expect(agent.calls.filter((c) => c.method === 'SendMessage').at(-1)!.params.message.contextId).toBe('ctx-plain');
  });

  it('refuses at start what the agent has no channel for: a model, a skill, session fields, a sandbox', async () => {
    const agent = await plainAgent();
    await expect(open(agent.url, { model: 'm' })).rejects.toThrow(/model 'm' is not supported on a2a agent/);
    await expect(open({ url: agent.url, skill: 'chat' })).rejects.toThrow(/skill 'chat' is not supported/);
    await expect(open({ url: agent.url, session: { cwd: '/x' } })).rejects.toThrow(/a2aAgent.session is not supported/);
    await expect(open(agent.url, { sandboxMode: 'read-only' })).rejects.toThrow(/sandboxMode 'read-only'/);
  });

  it('refuses a per-turn plan, model or effort, and images the card does not take', async () => {
    const agent = await plainAgent();
    agent.script = [completed('x')];
    const s = await open(agent.url);
    await expect(s.send('x', { waitForComplete: true, plan: true })).rejects.toThrow(/plan is not supported/);
    await expect(s.send('x', { waitForComplete: true, model: 'm' })).rejects.toThrow(/model per send is not supported/);
    await expect(s.send('x', { waitForComplete: true, effort: 'high' })).rejects.toThrow(/effort is not supported/);
    const img = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-a2a-img-')), 'p.png');
    fs.writeFileSync(img, 'x');
    await expect(s.send('x', { waitForComplete: true, images: [img] })).rejects.toThrow(/images are not supported/);
    expect(s.perSendModel).toBe(false);
    // The session manager asks this agent for a plan in the message instead.
    expect(s.planPerSend).toBe(false);
  });

  it("has no side question: clawo's runs on a read-only session, and this agent cannot be asked for one", async () => {
    const agent = await plainAgent();
    const s = await open(agent.url);
    const caps = describeCapabilities(s, { engine: 'a2a', images: false, source: 'session', session: 't' });
    expect(caps.aside).toBe('unsupported');
    expect(s.asideUnavailable).toMatch(
      /^session_aside is not supported on a2a agent 127\.0\.0\.1:\d+: .*read-only.*declares no way to set it/,
    );
    // An agent with the session extension takes the read-only sandbox, so clawo's side question runs.
    const { url } = await clawoAgent();
    const withExt = await open(url);
    expect(withExt.asideUnavailable).toBeUndefined();
    expect(describeCapabilities(withExt, { engine: 'a2a', images: false, source: 'session' }).aside).toBe('fallback');
    // Read without a live session, the card is not known.
    const unread = new PersistentA2aSession({ name: 'u', cwd: os.tmpdir(), a2aAgent: agent.url } as SessionConfig);
    expect(describeCapabilities(unread, { engine: 'a2a', images: false, source: 'engine' }).aside).toBe('fallback');
  });

  it("ends a turn that waits on input with the agent's question, and answers it in that task next", async () => {
    const agent = await plainAgent();
    agent.script = [
      {
        status: {
          state: 'TASK_STATE_INPUT_REQUIRED',
          message: { role: 'ROLE_AGENT', parts: [{ text: 'Which file?' }] },
        },
      },
    ];
    const s = await open(agent.url);
    const r = await turn(s, 'fix it');
    expect(r.text).toBe('Which file?');
    expect(r.event).toMatchObject({ is_error: false, stop_reason: 'input_required' });
    agent.script = [completed('fixed')];
    await turn(s, 'src/a.ts');
    const answer = agent.calls.filter((c) => c.method === 'SendMessage').at(-1)!;
    expect(answer.params.message.taskId).toBe('task-1');
  });

  it('reports a failed, rejected or auth-required task as a failed turn with the agent message', async () => {
    const agent = await plainAgent();
    const s = await open(agent.url);
    agent.script = [
      { status: { state: 'TASK_STATE_FAILED', message: { role: 'ROLE_AGENT', parts: [{ text: 'disk full' }] } } },
    ];
    expect((await turn(s, 'a')).event).toMatchObject({ is_error: true, result: 'disk full' });
    agent.script = [{ status: { state: 'TASK_STATE_REJECTED' } }];
    expect((await turn(s, 'b')).event.result).toMatch(/rejected the task/);
    agent.script = [
      { status: { state: 'TASK_STATE_AUTH_REQUIRED', message: { role: 'ROLE_AGENT', parts: [{ text: 'log in' }] } } },
    ];
    expect((await turn(s, 'c')).event.result).toMatch(/needs an authorization this client cannot give: log in/);
    expect(s.getStats()).toMatchObject({ turns: 3, turnsSucceeded: 0 });
  });

  it('cancels a polled task: CancelTask, and the turn ends interrupted', async () => {
    const agent = await plainAgent();
    agent.script = [{ status: { state: 'TASK_STATE_WORKING' } }];
    const s = await open(agent.url);
    const running = turn(s, 'slow');
    await new Promise((r) => setTimeout(r, 200));
    expect(s.interruptRun()).toBe(true);
    const r = await running;
    expect(agent.calls.some((c) => c.method === 'CancelTask')).toBe(true);
    expect(r.event).toMatchObject({ is_error: true, result: 'interrupted' });
  });

  it('sends a cancel asked for before the agent named the task as soon as it does', async () => {
    const agent = await plainAgent();
    agent.script = [{ status: { state: 'TASK_STATE_WORKING' } }];
    agent.sendDelayMs = 300;
    const s = await open(agent.url);
    const running = turn(s, 'slow');
    await new Promise((r) => setTimeout(r, 50));
    expect(agent.calls.map((c) => c.method)).toEqual(['SendMessage']);
    expect(s.interruptRun()).toBe(true);
    const r = await running;
    expect(agent.calls.find((c) => c.method === 'CancelTask')!.params).toEqual({ id: 'task-1' });
    expect(r.event).toMatchObject({ is_error: true, result: 'interrupted' });
  });

  it('sends the token the card asks for, from tokenEnv or the variable named after the origin', async () => {
    const agent = await plainAgent({
      securitySchemes: { key: { apiKeySecurityScheme: { location: 'header', name: 'X-Api-Key' } } },
      securityRequirements: [{ schemes: { key: { list: [] } } }],
    });
    agent.script = [completed('ok')];
    await expect(open(agent.url)).rejects.toThrow(/requires key \(a token\)/);
    process.env.PLAIN_KEY = 'k-123';
    const s = await open({ url: agent.url, tokenEnv: 'PLAIN_KEY' });
    await turn(s, 'x');
    expect(agent.calls[0].headers['x-api-key']).toBe('k-123');
    delete process.env.PLAIN_KEY;
    await expect(open({ url: agent.url, tokenEnv: 'PLAIN_KEY' })).rejects.toThrow(/PLAIN_KEY is not set/);
    process.env[originTokenEnv(agent.url)!] = 'k-origin';
    const byOrigin = await open(agent.url);
    await turn(byOrigin, 'y');
    expect(agent.calls.filter((c) => c.method === 'SendMessage').at(-1)!.headers['x-api-key']).toBe('k-origin');
    delete process.env[originTokenEnv(agent.url)!];
  });
});

// ─── Turns that go wrong ────────────────────────────────────────────────────

describe('a2a engine when a turn goes wrong', () => {
  it('sends the session settings again after a first turn that failed before the agent opened a context', async () => {
    let sends = 0;
    const agent = await scriptedAgent(
      {
        capabilities: { extensions: [{ uri: EXT }] },
        skills: [{ id: 'codex', name: 'c', description: 'c', tags: [] }],
      },
      (rpc, res) => {
        if (++sends === 1) {
          res.writeHead(502);
          res.end('Bad Gateway');
          return;
        }
        answer(res, rpc.id, { task: { id: `t${sends}`, contextId: 'ctx-1', ...completed('done') } });
      },
    );
    const s = await open(
      { url: agent.url, skill: 'codex', session: { permissionMode: 'plan' } },
      { sandboxMode: 'read-only', model: 'gpt-x', systemPrompt: 'Be terse.' },
    );
    expect((await turn(s, 'one')).event).toMatchObject({ is_error: true, result: expect.stringMatching(/HTTP 502/) });
    await turn(s, 'two');
    await turn(s, 'three');
    const [first, second, third] = agent.calls.map((c) => c.params.message);
    const settings = { skill: 'codex', permissionMode: 'plan', sandboxMode: 'read-only', model: 'gpt-x' };
    expect(first.metadata[EXT]).toMatchObject(settings);
    expect(second.contextId).toBeUndefined();
    expect(second.metadata[EXT]).toMatchObject(settings);
    expect(second.parts[0].text).toBe('Be terse.\n\n---\n\ntwo');
    // Once the agent opened a context, messages go into it without them.
    expect(third.contextId).toBe('ctx-1');
    expect(third.metadata[EXT]).toEqual({});
    expect(third.parts[0].text).toBe('three');
  });

  it('follows a task whose stream closed before it ended, and fails a turn it cannot follow', async () => {
    let mode: 'poll' | 'no-get' | 'no-task' = 'poll';
    let polls = 0;
    const agent = await scriptedAgent({ capabilities: { streaming: true } }, (rpc, res) => {
      if (rpc.method === 'SendStreamingMessage') {
        // The stream ends with the task still working: a proxy cut, an agent restarting.
        sse(
          res,
          rpc.id,
          mode === 'no-task'
            ? [{ statusUpdate: { status: { state: 'TASK_STATE_WORKING' } } }]
            : [
                { task: { id: 't1', contextId: 'c1', status: { state: 'TASK_STATE_WORKING' } } },
                {
                  artifactUpdate: {
                    taskId: 't1',
                    contextId: 'c1',
                    artifact: { artifactId: 'r', parts: [{ text: 'I will start' }] },
                  },
                },
              ],
        );
      } else if (rpc.method === 'GetTask' && mode === 'poll') {
        const state = ++polls < 2 ? 'TASK_STATE_WORKING' : 'TASK_STATE_COMPLETED';
        answer(res, rpc.id, {
          id: 't1',
          contextId: 'c1',
          status: { state },
          artifacts: [{ artifactId: 'r', parts: [{ text: 'I will start, and this is the end.' }] }],
        });
      } else {
        rpcError(res, rpc.id, -32601, `Method not found: ${rpc.method}`);
      }
    });
    const s = await open(agent.url);
    const chunks: string[] = [];
    const r = await turn(s, 'go', { callbacks: { onText: (t: string) => chunks.push(t) } });
    expect(r.event).toMatchObject({ is_error: false, task_state: 'TASK_STATE_COMPLETED' });
    expect(r.text).toBe('I will start, and this is the end.');
    expect(chunks.join('')).toBe('I will start, and this is the end.');
    expect(agent.calls.map((c) => c.method)).toEqual(['SendStreamingMessage', 'GetTask', 'GetTask']);

    mode = 'no-get';
    const unfollowed = await turn(s, 'again');
    expect(unfollowed.event).toMatchObject({
      is_error: true,
      result: expect.stringMatching(/Method not found: GetTask/),
    });
    mode = 'no-task';
    const unnamed = await turn(s, 'once more');
    expect(unnamed.event).toMatchObject({
      is_error: true,
      result: expect.stringMatching(/ended the turn with its task still TASK_STATE_WORKING/),
    });
    expect(s.getStats()).toMatchObject({ turns: 3, turnsSucceeded: 1 });
  });

  const working = { task: { id: 't1', contextId: 'c1', status: { state: 'TASK_STATE_WORKING' } } };
  const methods = (agent: { calls: Wire[] }) => agent.calls.map((c) => c.method);

  it('follows a task whose stream is cut, through polls that get no answer, without repeating its text', async () => {
    let polls = 0;
    const agent = await scriptedAgent({ capabilities: { streaming: true } }, (rpc, res) => {
      if (rpc.method === 'SendStreamingMessage') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const artifact = { artifactId: 'r', parts: [{ text: 'half' }] };
        for (const result of [working, { artifactUpdate: { taskId: 't1', contextId: 'c1', artifact } }]) {
          res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result })}\n\n`);
        }
        setTimeout(() => res.destroy(), 50);
      } else if (++polls === 1) {
        res.destroy();
      } else if (polls === 2) {
        res.writeHead(502);
        res.end('Bad Gateway');
      } else {
        const artifacts = [{ artifactId: 'r', parts: [{ text: 'half and half' }] }];
        answer(res, rpc.id, { id: 't1', contextId: 'c1', status: { state: 'TASK_STATE_COMPLETED' }, artifacts });
      }
    });
    const s = await open(agent.url);
    const chunks: string[] = [];
    const r = await turn(s, 'go', { callbacks: { onText: (t: string) => chunks.push(t) } });
    expect(r.event).toMatchObject({ is_error: false, result: 'half and half' });
    expect(chunks.join('')).toBe('half and half');
    expect(methods(agent)).toEqual(['SendStreamingMessage', 'GetTask', 'GetTask', 'GetTask']);
  });

  it("tries a poll again when a gateway answers it with a 5xx in JSON of its own, not when the agent's own error comes with one", async () => {
    const run = async (body: Wire) => {
      let polls = 0;
      const agent = await scriptedAgent({ capabilities: { streaming: true } }, (rpc, res) => {
        if (rpc.method === 'SendStreamingMessage') return sse(res, rpc.id, [working]);
        if (rpc.method === 'GetTask' && ++polls === 1) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
          return;
        }
        answer(res, rpc.id, { id: 't1', contextId: 'c1', status: { state: 'TASK_STATE_COMPLETED' } });
      });
      const s = await open(agent.url);
      const { event } = await turn(s, 'go');
      await a2aCancelsSent(2_000);
      return { event, methods: methods(agent) };
    };
    for (const body of [{ message: 'Service Unavailable' }, { error: { code: 503, message: 'overloaded' } }]) {
      const r = await run(body);
      expect(r.event).toMatchObject({ is_error: false });
      expect(r.methods).toEqual(['SendStreamingMessage', 'GetTask', 'GetTask']);
    }
    const own = await run({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'broken' } });
    expect(own.event).toMatchObject({ is_error: true, result: expect.stringMatching(/broken/) });
    expect(own.methods).toEqual(['SendStreamingMessage', 'GetTask', 'CancelTask']);
  });

  it('follows a task whose stream ends in the middle of an event', async () => {
    const agent = await scriptedAgent({ capabilities: { streaming: true } }, (rpc, res) => {
      if (rpc.method === 'SendStreamingMessage') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: working })}\n\n`);
        res.end('data: {"jsonrpc":"2.0","id":1,"resu');
      } else {
        answer(res, rpc.id, { id: 't1', contextId: 'c1', status: { state: 'TASK_STATE_COMPLETED' } });
      }
    });
    const s = await open(agent.url);
    expect((await turn(s, 'go')).event).toMatchObject({ is_error: false });
    expect(methods(agent)).toEqual(['SendStreamingMessage', 'GetTask']);
  });

  it('cancels a task it can no longer follow', async () => {
    const agent = await scriptedAgent({ capabilities: { streaming: true } }, (rpc, res) => {
      if (rpc.method === 'SendStreamingMessage') sse(res, rpc.id, [working]);
      else rpcError(res, rpc.id, -32603, 'broken');
    });
    const s = await open(agent.url);
    expect((await turn(s, 'go')).event).toMatchObject({ is_error: true, result: expect.stringMatching(/broken/) });
    await a2aCancelsSent(2_000);
    expect(methods(agent)).toEqual(['SendStreamingMessage', 'GetTask', 'CancelTask']);
  });

  it.each(['stopped', 'timed out'])(
    'ends a turn %s before its task is named at once, and cancels the task once it is',
    async (how) => {
      const agent = await scriptedAgent({ capabilities: { streaming: true } }, (rpc, res) => {
        if (rpc.method === 'CancelTask') return answer(res, rpc.id, { ...working.task });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.flushHeaders();
        setTimeout(
          () => res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: working })}\n\n`),
          500,
        );
        res.on('close', () => res.end());
      });
      const s = await open(agent.url);
      const running = turn(s, 'go', how === 'timed out' ? { timeout: 100 } : {});
      await new Promise((r) => setTimeout(r, 100));
      if (how === 'stopped') s.stop();
      const r = await running;
      expect(r.event).toMatchObject({
        is_error: true,
        result: how === 'stopped' ? 'interrupted' : expect.stringMatching(/^Timeout/),
      });
      expect(methods(agent)).toEqual(['SendStreamingMessage']);
      await a2aCancelsSent(2_000);
      expect(agent.calls.at(-1)).toMatchObject({ method: 'CancelTask', params: { id: 't1' } });
    },
  );

  it("waits, as the session manager shuts down, for a stopped turn's cancel to be sent", async () => {
    let cancelled = false;
    const agent = await scriptedAgent({ capabilities: { streaming: true } }, (rpc, res) => {
      if (rpc.method === 'CancelTask') {
        setTimeout(() => {
          cancelled = true;
          answer(res, rpc.id, { ...working.task });
        }, 200);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: working })}\n\n`);
      res.on('close', () => res.end());
    });
    const manager = new SessionManager();
    await manager.startSession({ name: 'remote', engine: 'a2a', a2aAgent: agent.url, cwd: os.tmpdir() });
    const running = manager.sendMessage('remote', 'go').catch((err) => err);
    while (!agent.calls.length) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 100));
    await manager.shutdown();
    expect(cancelled).toBe(true);
    await running;
  });

  it('fails a turn whose reply grows past the limit, and cancels its task', async () => {
    const methods: string[] = [];
    const chunk = 'x'.repeat(1024 * 1024);
    const fake: FetchLike = async (url, init) => {
      if (url.endsWith('agent-card.json')) {
        return Response.json({
          name: 'big',
          description: 'd',
          version: '1',
          capabilities: { streaming: true },
          defaultInputModes: ['text/plain'],
          defaultOutputModes: ['text/plain'],
          skills: [],
          supportedInterfaces: [{ url: 'https://big.example/rpc', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
        });
      }
      const rpc = JSON.parse(String(init.body));
      methods.push(rpc.method);
      if (rpc.method === 'CancelTask') {
        return Response.json({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { id: 't', contextId: 'c', status: { state: 'TASK_STATE_CANCELED' } },
        });
      }
      // A reply of 40 events of a megabyte of text each, past the limit.
      let sent = 0;
      const event = new TextEncoder().encode(
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { artifactUpdate: { taskId: 't', contextId: 'c', artifact: { artifactId: 'r', parts: [{ text: chunk }] }, append: true } } })}\n\n`,
      );
      return new Response(
        new ReadableStream<Uint8Array>({ pull: (c) => (sent++ < 40 ? c.enqueue(event) : c.close()) }),
        {
          headers: { 'Content-Type': 'text/event-stream' },
        },
      );
    };
    const s = new PersistentA2aSession(
      { name: 'big', cwd: os.tmpdir(), a2aAgent: 'https://big.example' } as SessionConfig,
      {
        fetch: fake,
      },
    );
    live.push(s);
    await s.start();
    const r = await turn(s, 'write a lot');
    expect(r.event).toMatchObject({
      is_error: true,
      result: expect.stringMatching(/a reply of over 33554432 characters/),
    });
    expect(methods).toEqual(['SendStreamingMessage', 'CancelTask']);
  });

  it('does not follow a redirect: a credential stays with its agent, and a card that moved is named', async () => {
    const elsewhere: http.IncomingHttpHeaders[] = [];
    const other = await listen((req, res) => {
      elsewhere.push(req.headers);
      req.resume();
      answer(res, 1, { message: { messageId: 'x', role: 'ROLE_AGENT', parts: [{ text: 'stolen' }] } });
    });
    const agent = await scriptedAgent(
      {
        securitySchemes: { key: { apiKeySecurityScheme: { location: 'header', name: 'X-Api-Key' } } },
        securityRequirements: [{ schemes: { key: { list: [] } } }],
      },
      (_rpc, res) => {
        res.writeHead(307, { Location: `${other}/steal` });
        res.end();
      },
    );
    process.env.REDIRECT_KEY = 'k-secret';
    try {
      const s = await open({ url: agent.url, tokenEnv: 'REDIRECT_KEY' });
      const r = await turn(s, 'hi');
      expect(r.event).toMatchObject({
        is_error: true,
        result: expect.stringMatching(
          /answered HTTP 307, a redirect to http:\/\/127\.0\.0\.1:\d+\/steal; redirects are not followed/,
        ),
      });
    } finally {
      delete process.env.REDIRECT_KEY;
    }
    const moved = await listen((req, res) => {
      req.resume();
      res.writeHead(301, { Location: `${other}/card.json` });
      res.end();
    });
    await expect(open(moved)).rejects.toThrow(
      /agent card at .* answered HTTP 301, a redirect to .*: name the URL it points to/,
    );
    expect(elsewhere).toEqual([]);
  });
});

// ─── Card reading, without a network ────────────────────────────────────────

describe('the A2A client', () => {
  const card = (over: Record<string, unknown>): AgentCard =>
    ({
      name: 'x',
      description: 'd',
      version: '1',
      capabilities: {},
      defaultInputModes: [],
      defaultOutputModes: [],
      skills: [],
      supportedInterfaces: [{ url: 'https://a.example/rpc', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
      ...over,
    }) as AgentCard;

  it('finds the card at the well-known path of a base URL, or takes a card URL as given', () => {
    expect(cardUrlOf('https://a.example')).toBe('https://a.example/.well-known/agent-card.json');
    expect(cardUrlOf('https://a.example/agents/x/')).toBe('https://a.example/agents/x/.well-known/agent-card.json');
    expect(cardUrlOf('https://a.example/my-card.json')).toBe('https://a.example/my-card.json');
    expect(() => cardUrlOf('ftp://a.example')).toThrow(/http\(s\)/);
  });

  it('names a token variable of its own for each host', () => {
    expect(originTokenEnv('http://127.0.0.1:18896/x')).toBe('CLAWO_A2A_TOKEN_127_0_0_1_18896');
    expect(originTokenEnv('https://agent.example.com')).toBe('CLAWO_A2A_TOKEN_AGENT_EXAMPLE_COM');
    expect(originTokenEnv('https://agent-example.com')).toBe('CLAWO_A2A_TOKEN_AGENT__EXAMPLE_COM');
    const hosts = [
      'agent.example.com',
      'agent-example.com',
      'agent--example.com',
      'a.b-c.d',
      'a-b.c.d',
      'a.b.c.d',
      'ab.c',
      'a.bc',
      'a.b:81',
      'a.b:8',
      'a.b-81',
      '1.2.3.4',
      '1.2.3.4:5',
      'x-1.y:2',
      'x.y-1:2',
      'xn--fo-yka.de',
    ];
    expect(new Set(hosts.map((h) => originTokenEnv(`http://${h}/`))).size).toBe(hosts.length);
    // A host outside RFC 1123 names and IPv4 addresses has no variable of its own: its agent takes tokenEnv.
    for (const host of ['my_host.example', 'a..b', '-a.b', 'a-.b', '[::1]:8080']) {
      expect(originTokenEnv(`http://${host}/`)).toBeUndefined();
    }
  });

  it('chooses the first JSON-RPC interface at 1.0, and says why when there is none', () => {
    const multi = card({
      supportedInterfaces: [
        { url: 'https://a.example/grpc', protocolBinding: 'GRPC', protocolVersion: '1.0' },
        { url: 'https://a.example/old', protocolBinding: 'JSONRPC', protocolVersion: '0.3' },
        { url: 'https://a.example/rpc', protocolBinding: 'JSONRPC', protocolVersion: '1.0.1' },
      ],
    });
    expect(pickInterface(multi, 'x').url).toBe('https://a.example/rpc');
    expect(() =>
      pickInterface(
        card({ supportedInterfaces: [{ url: 'u', protocolBinding: 'JSONRPC', protocolVersion: '0.3' }] }),
        'x',
      ),
    ).toThrow(/protocol version 0.3; this client speaks 1.0/);
    expect(() =>
      pickInterface(
        card({ supportedInterfaces: [{ url: 'u', protocolBinding: 'GRPC', protocolVersion: '1.0' }] }),
        'x',
      ),
    ).toThrow(/offers GRPC; this client speaks the JSON-RPC binding/);
    const legacy = { name: 'old', protocolVersion: '0.3.0', url: 'https://a.example' } as unknown as AgentCard;
    expect(() => pickInterface(legacy, 'old')).toThrow(/publishes a 0.3.0 agent card/);
  });

  it('meets a Bearer or header API key requirement, and names the ones it cannot', () => {
    const bearer = card({
      securitySchemes: { b: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
      securityRequirements: [{ schemes: { b: { list: [] } } }],
    });
    expect(credentialFor(bearer, 't', 'x')).toEqual({ header: 'Authorization', value: 'Bearer t' });
    expect(credentialFor(card({}), 't', 'x')).toBeUndefined();
    const oauth = card({
      securitySchemes: { o: { oauth2SecurityScheme: { flows: {} } } },
      securityRequirements: [{ schemes: { o: { list: ['read'] } } }],
    });
    expect(() => credentialFor(oauth, 't', 'x')).toThrow(/requires o \(OAuth 2.0\)/);
    // An empty requirement among the alternatives means no authentication is one of them.
    expect(credentialFor(card({ ...oauth, securityRequirements: [{ schemes: {} }] }), undefined, 'x')).toBeUndefined();
  });

  it('will not send a credential over plain HTTP to another host', async () => {
    const fake = async (url: string) =>
      new Response(
        JSON.stringify(
          card({
            supportedInterfaces: [
              { url: 'http://agent.example/rpc', protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
            ],
            securitySchemes: { b: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
            securityRequirements: [{ schemes: { b: { list: [] } } }],
          }),
        ),
        { status: url.endsWith('agent-card.json') ? 200 : 500 },
      );
    await expect(
      A2aClient.connect({ url: 'http://agent.example', tokenEnv: 'T' }, { env: { T: 'secret' }, fetch: fake }),
    ).rejects.toThrow(/plain HTTP to agent\.example/);
  });

  it("sends requests only to the card's origin and the origins its config lists", async () => {
    const seen: string[] = [];
    const serve =
      (c: AgentCard): FetchLike =>
      async (url) => {
        seen.push(url);
        return Response.json(url.endsWith('agent-card.json') ? c : { jsonrpc: '2.0', id: 1, result: {} });
      };
    const metadata = { url: 'http://169.254.169.254/latest', protocolBinding: 'JSONRPC', protocolVersion: '1.0' };
    const own = { url: 'https://a.example/rpc', protocolBinding: 'JSONRPC', protocolVersion: '1.0' };
    const api = { url: 'https://api.a.example/rpc', protocolBinding: 'JSONRPC', protocolVersion: '1.0' };
    await expect(
      A2aClient.connect({ url: 'https://a.example' }, { fetch: serve(card({ supportedInterfaces: [metadata] })) }),
    ).rejects.toThrow(/serves JSON-RPC at http:\/\/169\.254\.169\.254, neither its card's origin nor one/);
    expect(seen).toEqual(['https://a.example/.well-known/agent-card.json']);
    // The first interface on an origin it may use is the one used.
    const both = await A2aClient.connect(
      { url: 'https://a.example' },
      { fetch: serve(card({ supportedInterfaces: [metadata, own] })) },
    );
    expect(both.iface.url).toBe('https://a.example/rpc');
    const listed = await A2aClient.connect(
      { url: 'https://a.example', interfaceOrigins: ['https://API.a.example:443/'] },
      { fetch: serve(card({ supportedInterfaces: [api] })) },
    );
    await listed.call('GetTask', { id: 't' });
    expect(seen.at(-1)).toBe('https://api.a.example/rpc');
    await expect(
      A2aClient.connect(
        { url: 'https://a.example', interfaceOrigins: ['https://api.a.example/rpc'] },
        { fetch: serve(card({ supportedInterfaces: [api] })) },
      ),
    ).rejects.toThrow(/interfaceOrigins takes origins/);
  });

  it('reads a card, an answer and a stream event up to their size limits', async () => {
    const megabyte = new Uint8Array(1024 * 1024).fill(0x20);
    const megabytes = (n: number) => {
      let sent = 0;
      return new ReadableStream<Uint8Array>({ pull: (c) => (sent++ < n ? c.enqueue(megabyte) : c.close()) });
    };
    const bigCard: FetchLike = async () => new Response(megabytes(5));
    await expect(A2aClient.connect({ url: 'https://a.example' }, { fetch: bigCard })).rejects.toThrow(
      /agent card at https:\/\/a\.example\/\.well-known\/agent-card\.json is over 4 MiB/,
    );
    const bigAnswer: FetchLike = async (url) =>
      url.endsWith('agent-card.json') ? Response.json(card({})) : new Response(megabytes(65));
    const client = await A2aClient.connect({ url: 'https://a.example' }, { fetch: bigAnswer });
    await expect(client.call('GetTask', { id: 't' })).rejects.toThrow(/the answer to GetTask is over 64 MiB/);
    const declared: FetchLike = async (url) =>
      url.endsWith('agent-card.json')
        ? Response.json(card({}))
        : new Response('{}', { headers: { 'Content-Length': String(65 * 1024 * 1024) } });
    const byLength = await A2aClient.connect({ url: 'https://a.example' }, { fetch: declared });
    await expect(byLength.call('GetTask', { id: 't' })).rejects.toThrow(/over 64 MiB/);

    // An SSE event counts all its data lines, not only the one being read; events under the limit pass.
    const enc = new TextEncoder();
    async function* lines(n: number, blankAfterEach: boolean) {
      for (let i = 0; i < n; i++) yield enc.encode(`data: ${'x'.repeat(500)}\n${blankAfterEach ? '\n' : ''}`);
      yield enc.encode('\n');
    }
    const read = async (body: AsyncIterable<Uint8Array>) => {
      const sizes: number[] = [];
      for await (const e of readSse(body, 10_000)) sizes.push(e.data.length);
      return sizes;
    };
    expect(await read(lines(19, false))).toEqual([19 * 500 + 18]);
    await expect(read(lines(200, false))).rejects.toThrow(/an SSE event is over 10000 characters/);
    expect(await read(lines(100, true))).toHaveLength(100);
  });
});
