/**
 * clawo as an A2A agent: the card and the JSON-RPC binding of A2A 1.0, served
 * by the embedded server over a fake session manager, spoken to over HTTP as a
 * client would.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import type * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { EmbeddedServer } from '../embedded-server.js';
import { A2A_MAX_BODY_BYTES, A2aServer, _resetInstalledEngines, type A2aManager } from '../a2a/server.js';
import { CLAWO_SESSION_EXTENSION as EXT, readSse } from '../a2a/protocol.js';
import type { SessionManager } from '../session-manager.js';

/** JSON from the wire, read loosely. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Wire = any;

const TOKEN = 'f'.repeat(64);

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

type Send = (
  name: string,
  message: string,
  options: Record<string, unknown> & { onChunk?: (c: string) => void; onEvent?: (e: Record<string, unknown>) => void },
) => Promise<{ output: string; error?: string; images?: Array<{ path: string }>; usage?: Record<string, number> }>;

/** A session manager that records what it is asked and answers as the test says. */
function fakeManager() {
  const sessions = new Set<string>();
  const m = {
    starts: [] as Array<Record<string, unknown>>,
    sends: [] as Array<{ name: string; message: string; options: Record<string, unknown> }>,
    interrupts: [] as string[],
    stops: [] as Array<{ name: string; opts?: unknown }>,
    mid: [] as Array<{ name: string; text: string }>,
    midResult: true,
    interruptThrows: false,
    persisted: [] as Array<{ name: string; cwd: string; engine?: string }>,
    /** Settles the turn in flight when the test lets it. */
    release: undefined as undefined | (() => void),
    send: (async (_name, message, o) => {
      for (const w of ['re', 'ply ', 'to ', message]) o.onChunk?.(w);
      return { output: `reply to ${message}`, usage: { tokensIn: 12, tokensOut: 3, costUsd: 0.002 } };
    }) as Send,
    getVersion: () => '8.0.0-test',
    listSessions: () => [],
    hasSession: (name: string) => sessions.has(name),
    listPersistedSessions: () => m.persisted,
    async startSession(c: Record<string, unknown>) {
      sessions.add(c.name as string);
      m.starts.push(c);
      return { name: c.name as string, engine: (c.engine as string) ?? 'claude', model: c.model as string | undefined };
    },
    async sendMessage(name: string, message: string, options: Record<string, unknown>) {
      m.sends.push({ name, message, options });
      return m.send(name, message, options as never);
    },
    async interruptSession(name: string) {
      m.interrupts.push(name);
      if (m.interruptThrows) throw new Error("A custom session can't be interrupted");
      m.release?.();
      return { interrupted: true };
    },
    async deliverMidTurn(name: string, text: string) {
      m.mid.push({ name, text });
      return m.midResult;
    },
    async stopSession(name: string, opts?: unknown) {
      m.stops.push({ name, opts });
      sessions.delete(name);
      m.release?.();
    },
  };
  return m;
}

/** A turn that streams one chunk and then waits until it is released (by an interrupt). */
function hangingSend(m: ReturnType<typeof fakeManager>): Send {
  return async (_name, _message, o) => {
    o.onChunk?.('partial');
    await new Promise<void>((resolve) => (m.release = resolve));
    m.release = undefined;
    return { output: 'partial', error: 'interrupted' };
  };
}

let fakeBin: string;
let a2aDir: string;
const savedPath = process.env.PATH;

beforeAll(() => {
  // A PATH with only `claude` and `codex` on it, so the skills are known.
  fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-a2a-bin-'));
  for (const bin of ['claude', 'codex']) {
    fs.writeFileSync(path.join(fakeBin, bin), '#!/bin/sh\n', { mode: 0o755 });
  }
  a2aDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-a2a-ctx-'));
  process.env.CLAWO_A2A_DIR = a2aDir;
  process.env.CLAWO_CONFIG = path.join(a2aDir, 'no-config.json');
});
afterAll(() => {
  process.env.PATH = savedPath;
  delete process.env.CLAWO_A2A_DIR;
  delete process.env.CLAWO_CONFIG;
});

let server: EmbeddedServer;
let port: number;
let m: ReturnType<typeof fakeManager>;

async function boot(token: string): Promise<void> {
  process.env.PATH = fakeBin;
  for (const v of ['CLAUDE_BIN', 'CODEX_BIN', 'AGY_BIN', 'GROK_BIN', 'CURSOR_BIN', 'OPENCODE_BIN'])
    delete process.env[v];
  _resetInstalledEngines();
  process.env.OPENCLAW_SERVER_TOKEN = token;
  port = await freePort();
  m = fakeManager();
  server = new EmbeddedServer(m as unknown as SessionManager, port);
  await server.start();
}

afterEach(async () => {
  m.release?.();
  await server?.stop();
  process.env.PATH = savedPath;
  delete process.env.OPENCLAW_SERVER_TOKEN;
});

const base = () => `http://127.0.0.1:${port}`;

function headers(extra: Record<string, string> = {}, opts: { token?: string | null; version?: string | null } = {}) {
  const token = opts.token === undefined ? TOKEN : opts.token;
  const version = opts.version === undefined ? '1.0' : opts.version;
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(version ? { 'A2A-Version': version } : {}),
    ...extra,
  };
}

let nextId = 1;
async function rpc(
  method: string,
  params: unknown,
  opts: { token?: string | null; version?: string | null } = {},
): Promise<{ status: number; body: Record<string, unknown> & { result?: Wire; error?: Wire }; res: Response }> {
  const res = await fetch(`${base()}/a2a`, {
    method: 'POST',
    headers: headers({}, opts),
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  });
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text), res };
}

async function stream(method: string, params: unknown): Promise<{ type: string | null; events: Wire[] }> {
  const res = await fetch(`${base()}/a2a`, {
    method: 'POST',
    headers: headers({ Accept: 'text/event-stream' }),
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  });
  const events: Wire[] = [];
  for await (const e of readSse(res.body as unknown as AsyncIterable<Uint8Array>)) events.push(JSON.parse(e.data));
  return { type: res.headers.get('content-type'), events };
}

const userMessage = (text: string, extra: Record<string, unknown> = {}) => ({
  message: { messageId: `m-${nextId}-${Math.random()}`, role: 'ROLE_USER', parts: [{ text }], ...extra },
});

// ─── The agent card ─────────────────────────────────────────────────────────

describe('the agent card', () => {
  it('is served at the well-known path without a token, and names the bearer scheme and the JSON-RPC interface', async () => {
    await boot(TOKEN);
    const res = await fetch(`${base()}/.well-known/agent-card.json`);
    expect(res.status).toBe(200);
    const card = await res.json();
    expect(card.supportedInterfaces).toEqual([
      { url: `${base()}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
    ]);
    expect(card.securitySchemes.bearer.httpAuthSecurityScheme.scheme).toBe('Bearer');
    expect(card.securityRequirements).toEqual([{ schemes: { bearer: { list: [] } } }]);
    expect(card.capabilities).toMatchObject({ streaming: true, pushNotifications: false, extendedAgentCard: true });
    expect(card.capabilities.extensions[0]).toMatchObject({ uri: EXT, required: false });
    // The engines this server has are behind the token.
    expect(card.skills.map((s: { id: string }) => s.id)).toEqual(['coding']);
    expect(card.capabilities.extensions[0].params).toBeUndefined();
    expect(card.version).toBe('8.0.0-test');
  });

  it('builds its URL from the Host the client used and X-Forwarded-Proto, and answers a matching ETag with 304', async () => {
    await boot(TOKEN);
    const res = await fetch(`${base()}/.well-known/agent-card.json`, {
      headers: { 'X-Forwarded-Proto': 'https' },
    });
    const card = await res.json();
    expect(card.supportedInterfaces[0].url).toBe(`https://127.0.0.1:${port}/a2a`);
    const etag = res.headers.get('etag')!;
    expect(res.headers.get('cache-control')).toMatch(/max-age=\d+/);
    const again = await fetch(`${base()}/.well-known/agent-card.json`, {
      headers: { 'X-Forwarded-Proto': 'https', 'If-None-Match': etag },
    });
    expect(again.status).toBe(304);
    const post = await fetch(`${base()}/.well-known/agent-card.json`, { method: 'POST' });
    expect(post.status).toBe(405);
  });

  it('with auth off declares no security, lists a skill per installed engine, and offers no extended card', async () => {
    await boot('disabled');
    const card = await (await fetch(`${base()}/.well-known/agent-card.json`)).json();
    expect(card.securitySchemes).toBeUndefined();
    expect(card.securityRequirements).toBeUndefined();
    expect(card.capabilities.extendedAgentCard).toBe(false);
    expect(card.skills.map((s: { id: string }) => s.id)).toEqual(['coding', 'claude', 'codex', 'codex-app']);
    const { body } = await rpc('GetExtendedAgentCard', {}, { token: null });
    expect(body.error.code).toBe(-32004);
  });

  it('gives the extended card, with every skill, to an authenticated client', async () => {
    await boot(TOKEN);
    const { body } = await rpc('GetExtendedAgentCard', {});
    expect(body.result.skills.map((s: { id: string }) => s.id)).toEqual(['coding', 'claude', 'codex', 'codex-app']);
    expect(body.result.capabilities.extensions[0].params).toMatchObject({
      defaultSkill: 'coding',
      defaultEngine: 'claude',
      engines: ['claude', 'codex', 'codex-app'],
    });
  });
});

// ─── The JSON-RPC envelope ──────────────────────────────────────────────────

describe('the JSON-RPC endpoint', () => {
  beforeEach(() => boot(TOKEN));

  it('is behind the token', async () => {
    const { status } = await rpc('GetTask', { id: 'x' }, { token: null });
    expect(status).toBe(401);
  });

  it('refuses a request with no A2A-Version (0.3 by the spec) or another version with VersionNotSupportedError', async () => {
    for (const version of [null, '0.3', '2.0']) {
      const { body } = await rpc('GetTask', { id: 'x' }, { version });
      expect(body.error.code, String(version)).toBe(-32009);
    }
    // Patch numbers do not count, and the version may come as a query parameter.
    expect((await rpc('GetTask', { id: 'x' }, { version: '1.0.1' })).body.error.code).toBe(-32001);
    const res = await fetch(`${base()}/a2a?A2A-Version=1.0`, {
      method: 'POST',
      headers: headers({}, { version: null }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: 'x' } }),
    });
    expect((await res.json()).error.code).toBe(-32001);
  });

  it('answers malformed requests with the standard codes', async () => {
    const parse = await fetch(`${base()}/a2a`, { method: 'POST', headers: headers(), body: '{not json' });
    expect(await parse.json()).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32700 } });
    const noMethod = await fetch(`${base()}/a2a`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ jsonrpc: '2.0', id: 7 }),
    });
    expect(await noMethod.json()).toMatchObject({ id: 7, error: { code: -32600 } });
    expect((await rpc('NoSuchMethod', {})).body.error.code).toBe(-32601);
    expect((await rpc('GetTask', [1, 2])).body.error.code).toBe(-32602);
    const push = await rpc('CreateTaskPushNotificationConfig', { taskId: 't', url: 'https://x' });
    expect(push.body.error.code).toBe(-32003);
    // A2A-specific errors carry a google.rpc.ErrorInfo detail.
    expect((await rpc('GetTask', { id: 'nope' })).body.error.data[0]).toMatchObject({
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: 'TASK_NOT_FOUND',
    });
  });

  it('refuses an inline a2aAgent in the session extension, as every HTTP route does', async () => {
    const { body } = await rpc(
      'SendMessage',
      userMessage('hi', {
        metadata: { [EXT]: { executor: { engine: 'a2a', a2aAgent: { url: 'https://x', tokenEnv: 'AWS_SECRET' } } } },
      }),
    );
    expect(body.error.code).toBe(-32602);
    expect(body.error.message).toMatch(/inline config over HTTP/);
    expect(m.starts).toEqual([]);
  });
});

// ─── Messages, tasks, contexts ──────────────────────────────────────────────

describe('SendMessage', () => {
  beforeEach(() => boot(TOKEN));

  it('runs a turn of a new context on the default engine, in a directory of its own, and returns the completed task', async () => {
    const { body } = await rpc('SendMessage', userMessage('hello'));
    const task = body.result.task;
    expect(task.status.state).toBe('TASK_STATE_COMPLETED');
    expect(task.artifacts).toEqual([{ artifactId: 'reply', name: 'reply', parts: [{ text: 'reply to hello' }] }]);
    expect(task.history).toHaveLength(1);
    expect(task.history[0]).toMatchObject({ role: 'ROLE_USER', contextId: task.contextId, taskId: task.id });
    expect(task.metadata[EXT]).toMatchObject({
      session: `a2a-${task.contextId}`,
      engine: 'claude',
      usage: { tokensIn: 12, tokensOut: 3, costUsd: 0.002 },
    });
    expect(m.starts).toHaveLength(1);
    expect(m.starts[0].name).toBe(`a2a-${task.contextId}`);
    expect(m.starts[0].engine).toBeUndefined();
    expect(m.starts[0].cwd).toBe(path.join(a2aDir, `a2a-${task.contextId}`));
    expect(fs.statSync(m.starts[0].cwd as string).isDirectory()).toBe(true);
  });

  it('keeps a context on one session: the next message is its next turn', async () => {
    const first = (await rpc('SendMessage', userMessage('one'))).body.result.task;
    const second = (await rpc('SendMessage', userMessage('two', { contextId: first.contextId }))).body.result.task;
    expect(second.contextId).toBe(first.contextId);
    expect(second.id).not.toBe(first.id);
    expect(m.starts).toHaveLength(1);
    expect(m.sends.map((s) => [s.name, s.message])).toEqual([
      [`a2a-${first.contextId}`, 'one'],
      [`a2a-${first.contextId}`, 'two'],
    ]);
  });

  it('accepts a context id from the client, and refuses one that cannot name a session', async () => {
    const ok = (await rpc('SendMessage', userMessage('x', { contextId: 'client-ctx.1' }))).body.result.task;
    expect(ok.contextId).toBe('client-ctx.1');
    const bad = await rpc('SendMessage', userMessage('x', { contextId: '../etc' }));
    expect(bad.body.error.code).toBe(-32602);
  });

  it('runs the tasks of a context one at a time, a later one SUBMITTED until the earlier one ends', async () => {
    m.send = hangingSend(m);
    const first = (await rpc('SendMessage', { ...userMessage('a'), configuration: { returnImmediately: true } })).body
      .result.task;
    const second = (
      await rpc('SendMessage', {
        ...userMessage('b', { contextId: first.contextId }),
        configuration: { returnImmediately: true },
      })
    ).body.result.task;
    await new Promise((r) => setTimeout(r, 50));
    expect((await rpc('GetTask', { id: first.id })).body.result.status.state).toBe('TASK_STATE_WORKING');
    expect((await rpc('GetTask', { id: second.id })).body.result.status.state).toBe('TASK_STATE_SUBMITTED');
    expect(m.sends).toHaveLength(1);
    m.send = async () => ({ output: 'done' });
    m.release!();
    await new Promise((r) => setTimeout(r, 50));
    expect((await rpc('GetTask', { id: second.id })).body.result.status.state).toBe('TASK_STATE_COMPLETED');
    expect(m.sends.map((s) => s.message)).toEqual(['a', 'b']);
  });

  it('starts the session on the skill and with the session fields of the first message', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-a2a-cwd-'));
    const meta = { [EXT]: { skill: 'codex', model: 'gpt-x', cwd, permissionMode: 'plan', effort: 'low' } };
    const task = (await rpc('SendMessage', userMessage('go', { metadata: meta }))).body.result.task;
    expect(m.starts[0]).toMatchObject({
      name: `a2a-${task.contextId}`,
      engine: 'codex',
      model: 'gpt-x',
      cwd: fs.realpathSync(cwd),
      permissionMode: 'plan',
      effort: 'low',
    });
    // The session's own model is not sent again as a per-turn model.
    expect(m.sends[0].options.model).toBeUndefined();
    expect(m.sends[0].options.effort).toBe('low');
    // The response says the extension was used.
    const again = await rpc('SendMessage', userMessage('more', { contextId: task.contextId, metadata: meta }));
    expect(again.res.headers.get('a2a-extensions')).toBe(EXT);
  });

  it('takes effort, model, plan and timeout per message, and refuses a later message that changes a session field', async () => {
    const task = (await rpc('SendMessage', userMessage('one', { metadata: { [EXT]: { permissionMode: 'plan' } } })))
      .body.result.task;
    await rpc(
      'SendMessage',
      userMessage('two', {
        contextId: task.contextId,
        metadata: { [EXT]: { effort: 'high', model: 'other', plan: true, timeout: 5000 } },
      }),
    );
    expect(m.sends[1].options).toMatchObject({ effort: 'high', model: 'other', plan: true, timeout: 5000 });
    const changed = await rpc(
      'SendMessage',
      userMessage('three', { contextId: task.contextId, metadata: { [EXT]: { permissionMode: 'bypassPermissions' } } }),
    );
    expect(changed.body.error.code).toBe(-32602);
    expect(changed.body.error.message).toMatch(/permissionMode/);
    const skill = await rpc(
      'SendMessage',
      userMessage('x', { contextId: task.contextId, metadata: { [EXT]: { skill: 'codex' } } }),
    );
    expect(skill.body.error.code).toBe(-32602);
  });

  it("names a session field a later message changes, without repeating the value the context's first message set", async () => {
    const mcpServers = { api: { url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer hv-7f3a9c' } } };
    const task = (
      await rpc(
        'SendMessage',
        userMessage('one', { metadata: { [EXT]: { mcpServers, appendSystemPrompt: 'Answer in French.' } } }),
      )
    ).body.result.task;
    const changed = await rpc(
      'SendMessage',
      userMessage('two', { contextId: task.contextId, metadata: { [EXT]: { mcpServers: {} } } }),
    );
    expect(changed.body.error.code).toBe(-32602);
    expect(changed.body.error.message).toMatch(/"mcpServers" is a session field, .* started with another value/);
    expect(changed.body.error.message).not.toMatch(/hv-7f3a9c|mcp\.example\.com|Authorization/);
    const prompt = await rpc(
      'SendMessage',
      userMessage('three', { contextId: task.contextId, metadata: { [EXT]: { appendSystemPrompt: 'Be terse.' } } }),
    );
    expect(prompt.body.error.message).toMatch(/"appendSystemPrompt" is a session field, .* started with another value/);
    expect(prompt.body.error.message).not.toMatch(/French|terse/);
  });

  it('refuses an unknown skill and a key the extension does not take', async () => {
    const skill = await rpc('SendMessage', userMessage('x', { metadata: { [EXT]: { skill: 'agy' } } }));
    expect(skill.body.error.code).toBe(-32602);
    expect(skill.body.error.message).toMatch(/coding, claude, codex, codex-app/);
    const key = await rpc('SendMessage', userMessage('x', { metadata: { [EXT]: { flavour: 'mint' } } }));
    expect(key.body.error.code).toBe(-32602);
    expect(m.starts).toEqual([]);
  });

  it('continues a context whose session is on disk on that session, by name', async () => {
    m.persisted = [{ name: 'a2a-old-ctx', cwd: '/tmp', engine: 'codex' }];
    const task = (await rpc('SendMessage', userMessage('back', { contextId: 'old-ctx' }))).body.result.task;
    expect(task.status.state).toBe('TASK_STATE_COMPLETED');
    expect(m.starts).toEqual([{ name: 'a2a-old-ctx' }]);
    const fields = await rpc(
      'SendMessage',
      userMessage('x', { contextId: 'old-ctx', metadata: { [EXT]: { skill: 'claude' } } }),
    );
    expect(fields.body.error.code).toBe(-32602);
  });

  it("starts a context's session after a restart with what its first message set, and takes those fields again", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-a2a-cwd-'));
    const first = {
      skill: 'codex',
      model: 'gpt-x',
      cwd,
      permissionMode: 'plan',
      maxBudgetUsd: 2,
      appendSystemPrompt: 'Be terse.',
    };
    const task = (await rpc('SendMessage', userMessage('one', { metadata: { [EXT]: first } }))).body.result.task;
    const sessionName = `a2a-${task.contextId}`;
    // Kept outside every context's working directory, readable by its owner only.
    const record = path.join(a2aDir, 'contexts', `${sessionName}.json`);
    expect(fs.statSync(record).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(record)).mode & 0o777).toBe(0o700);

    // A restart: a new server whose registry has the session, which moved to claude on a usage limit.
    await server.stop();
    await boot(TOKEN);
    m.persisted = [{ name: sessionName, cwd: fs.realpathSync(cwd), engine: 'claude' }];
    const again = await rpc(
      'SendMessage',
      userMessage('two', {
        contextId: task.contextId,
        metadata: { [EXT]: { skill: 'codex', permissionMode: 'plan' } },
      }),
    );
    expect(again.body.result.task.status.state).toBe('TASK_STATE_COMPLETED');
    // The first message's fields, under the registry's engine and directory.
    expect(m.starts).toEqual([
      { name: sessionName, model: 'gpt-x', permissionMode: 'plan', maxBudgetUsd: 2, appendSystemPrompt: 'Be terse.' },
    ]);
    const changed = await rpc(
      'SendMessage',
      userMessage('x', { contextId: task.contextId, metadata: { [EXT]: { permissionMode: 'bypassPermissions' } } }),
    );
    expect(changed.body.error.message).toMatch(/"permissionMode" is a session field, .* started with another value/);
    const unset = await rpc(
      'SendMessage',
      userMessage('x', { contextId: task.contextId, metadata: { [EXT]: { sandboxMode: 'read-only' } } }),
    );
    expect(unset.body.error.message).toMatch(/"sandboxMode" is a session field, .* started without it/);
  });

  it('refuses a message to a context whose saved record it did not write', async () => {
    fs.mkdirSync(path.join(a2aDir, 'contexts'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(a2aDir, 'contexts', 'a2a-ctx-garbled.json'), '{"skill":', { mode: 0o600 });
    const r = await rpc('SendMessage', userMessage('x', { contextId: 'ctx-garbled' }));
    expect(r.body.error.message).toMatch(/a2a-ctx-garbled\.json is not one this server wrote/);
    expect(m.starts).toEqual([]);
  });

  it('takes the skill a resumed context runs on, by its id or as coding, on every message', async () => {
    m.persisted = [{ name: 'a2a-ctx-coding', cwd: '/tmp', engine: 'claude' }];
    for (const skill of ['coding', 'coding', 'claude']) {
      const r = await rpc('SendMessage', userMessage('x', { contextId: 'ctx-coding', metadata: { [EXT]: { skill } } }));
      expect(r.body.result.task.status.state).toBe('TASK_STATE_COMPLETED');
    }
    const other = await rpc(
      'SendMessage',
      userMessage('x', { contextId: 'ctx-coding', metadata: { [EXT]: { skill: 'codex' } } }),
    );
    expect(other.body.error.message).toMatch(/context ctx-coding runs on "claude"/);
    // A context started on coding takes coding, and the engine it is, after a restart.
    const task = (await rpc('SendMessage', userMessage('y', { metadata: { [EXT]: { skill: 'coding' } } }))).body.result
      .task;
    await server.stop();
    await boot(TOKEN);
    m.persisted = [{ name: `a2a-${task.contextId}`, cwd: '/tmp', engine: 'claude' }];
    for (const skill of ['coding', 'claude']) {
      const r = await rpc(
        'SendMessage',
        userMessage('z', { contextId: task.contextId, metadata: { [EXT]: { skill } } }),
      );
      expect(r.body.result.task.status.state).toBe('TASK_STATE_COMPLETED');
    }
  });

  it('takes an image up to the 20 MB it advertises, and answers a larger body with a JSON-RPC error', async () => {
    const image = Buffer.alloc(6 * 1024 * 1024, 1);
    let size = 0;
    m.send = async (_n, _msg, o) => {
      size = fs.statSync((o.images as string[])[0]).size;
      return { output: 'seen' };
    };
    const raw = (data: string) => ({
      message: { messageId: `img-${nextId}`, role: 'ROLE_USER', parts: [{ raw: data, mediaType: 'image/png' }] },
    });
    const ok = await rpc('SendMessage', raw(image.toString('base64')));
    expect(ok.body.result.task.status.state).toBe('TASK_STATE_COMPLETED');
    expect(size).toBe(image.length);
    const tooLarge = await rpc('SendMessage', raw('A'.repeat(A2A_MAX_BODY_BYTES)));
    expect(tooLarge.status).toBe(200);
    expect(tooLarge.body).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32600 } });
    expect(tooLarge.body.error.message).toMatch(/the request is over \d+ bytes/);
  });

  it('fails the task with the turn error as the status message', async () => {
    m.send = async () => ({ output: 'half', error: 'the claude process exited before the turn finished' });
    const failed = (await rpc('SendMessage', userMessage('x'))).body.result.task;
    expect(failed.status.state).toBe('TASK_STATE_FAILED');
    expect(failed.status.message.parts[0].text).toMatch(/process exited/);
    expect(failed.artifacts[0].parts[0].text).toBe('half');
    m.send = async () => {
      throw new Error('Max concurrent sessions (5) reached');
    };
    const thrown = (await rpc('SendMessage', userMessage('y'))).body.result.task;
    expect(thrown.status).toMatchObject({ state: 'TASK_STATE_FAILED', message: { role: 'ROLE_AGENT' } });
  });

  it('gives an image part to the turn as a file, and refuses content types it does not take', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    let seen: Buffer | undefined;
    m.send = async (_n, _msg, o) => {
      seen = fs.readFileSync((o.images as string[])[0]);
      return { output: 'saw it' };
    };
    const task = (
      await rpc('SendMessage', {
        message: {
          messageId: 'img',
          role: 'ROLE_USER',
          parts: [{ text: 'what is this' }, { raw: png.toString('base64'), mediaType: 'image/png', filename: 'a.png' }],
        },
      })
    ).body.result.task;
    expect(seen).toEqual(png);
    const file = (m.sends[0].options.images as string[])[0];
    expect(fs.existsSync(file)).toBe(false);
    // The history keeps a note of the image, not its bytes.
    expect(task.history[0].parts[1].text).toMatch(/image\/png a\.png, 7 bytes/);

    const pdf = await rpc('SendMessage', {
      message: { messageId: 'pdf', role: 'ROLE_USER', parts: [{ raw: 'JVBERi0=', mediaType: 'application/pdf' }] },
    });
    expect(pdf.body.error.code).toBe(-32005);
    // A URL is named for the agent, not fetched.
    await rpc('SendMessage', {
      message: { messageId: 'u', role: 'ROLE_USER', parts: [{ url: 'https://example.com/a.txt', filename: 'a.txt' }] },
    });
    expect(m.sends.at(-1)!.message).toBe('[file a.txt: https://example.com/a.txt]');
  });

  it('answers a message sent again in its context with the task it started, unless that failed', async () => {
    const msg = userMessage('build it', { contextId: 'retry' });
    const first = (await rpc('SendMessage', msg)).body.result.task;
    expect((await rpc('SendMessage', msg)).body.result.task).toEqual(first);
    const { events } = await stream('SendStreamingMessage', msg);
    expect(events.map((e) => e.result.task)).toEqual([first]);
    expect(m.sends).toHaveLength(1);
    // The same id with another text, or with no context, is another message.
    await rpc('SendMessage', { message: { ...msg.message, parts: [{ text: 'and test it' }] } });
    const open = userMessage('hello');
    await rpc('SendMessage', open);
    await rpc('SendMessage', open);
    expect(m.sends.map((s) => s.message)).toEqual(['build it', 'and test it', 'hello', 'hello']);
    m.send = async () => ({ output: '', error: 'out of quota' });
    const failing = userMessage('deploy it', { contextId: 'retry' });
    await rpc('SendMessage', failing);
    await rpc('SendMessage', failing);
    expect(m.sends).toHaveLength(6);
  });

  it('with returnImmediately answers at once with the task in progress', async () => {
    m.send = hangingSend(m);
    const { body } = await rpc('SendMessage', { ...userMessage('x'), configuration: { returnImmediately: true } });
    expect(['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING']).toContain(body.result.task.status.state);
  });
});

describe('SendStreamingMessage', () => {
  beforeEach(() => boot(TOKEN));

  it('streams the task, its working state, the reply as it arrives, and the terminal state, then closes', async () => {
    const { type, events } = await stream('SendStreamingMessage', userMessage('hi'));
    expect(type).toMatch(/^text\/event-stream/);
    const results = events.map((e) => e.result);
    expect(Object.keys(results[0])).toEqual(['task']);
    expect(results[0].task.status.state).toBe('TASK_STATE_SUBMITTED');
    expect(results[1].statusUpdate.status.state).toBe('TASK_STATE_WORKING');
    const chunks = results.filter((r) => r.artifactUpdate).map((r) => r.artifactUpdate);
    expect(chunks.map((c) => [c.artifact.parts[0].text, c.append, c.lastChunk])).toEqual([
      ['re', false, false],
      ['ply ', true, false],
      ['to ', true, false],
      ['hi', true, false],
      ['', true, true],
    ]);
    const last = results.at(-1).statusUpdate;
    expect(last.status.state).toBe('TASK_STATE_COMPLETED');
    expect(last.metadata[EXT].usage.tokensIn).toBe(12);
    expect(events.every((e) => e.jsonrpc === '2.0')).toBe(true);
  });

  it('replaces the streamed text when the final reply does not continue it', async () => {
    m.send = async (_n, _m, o) => {
      o.onChunk?.('draft');
      return { output: 'final answer' };
    };
    const { events } = await stream('SendStreamingMessage', userMessage('x'));
    const chunks = events.map((e) => e.result.artifactUpdate).filter(Boolean);
    expect(chunks.at(-1)).toMatchObject({
      append: false,
      lastChunk: true,
      artifact: { parts: [{ text: 'final answer' }] },
    });
  });

  it('reports each tool the turn uses as a working status with the tool in the extension metadata', async () => {
    m.send = async (_n, _m, o) => {
      o.onEvent?.({ type: 'tool_use', name: 'Bash' });
      return { output: 'ok' };
    };
    const { events } = await stream('SendStreamingMessage', userMessage('x'));
    const tool = events.map((e) => e.result.statusUpdate).find((s) => s?.metadata?.[EXT]?.toolUse);
    expect(tool.metadata[EXT].toolUse).toEqual({ name: 'Bash' });
    expect(tool.status.message.parts[0].text).toBe('Using Bash');
  });
});

describe('CancelTask', () => {
  beforeEach(() => boot(TOKEN));

  it('interrupts the running turn and ends the task CANCELED', async () => {
    m.send = hangingSend(m);
    const task = (await rpc('SendMessage', { ...userMessage('long'), configuration: { returnImmediately: true } })).body
      .result.task;
    await new Promise((r) => setTimeout(r, 30));
    const { body } = await rpc('CancelTask', { id: task.id });
    expect(body.result.status.state).toBe('TASK_STATE_CANCELED');
    expect(m.interrupts).toEqual([`a2a-${task.contextId}`]);
    expect(body.result.artifacts[0].parts[0].text).toBe('partial');
    expect((await rpc('CancelTask', { id: task.id })).body.error.code).toBe(-32002);
    expect((await rpc('CancelTask', { id: 'nope' })).body.error.code).toBe(-32001);
  });

  it('cancels a task that waits behind another without running it', async () => {
    m.send = hangingSend(m);
    const first = (await rpc('SendMessage', { ...userMessage('a'), configuration: { returnImmediately: true } })).body
      .result.task;
    const queued = (
      await rpc('SendMessage', {
        ...userMessage('b', { contextId: first.contextId }),
        configuration: { returnImmediately: true },
      })
    ).body.result.task;
    expect((await rpc('CancelTask', { id: queued.id })).body.result.status.state).toBe('TASK_STATE_CANCELED');
    expect(m.interrupts).toEqual([]);
    m.release!();
    await new Promise((r) => setTimeout(r, 30));
    expect(m.sends.map((s) => s.message)).toEqual(['a']);
  });

  it("stops the session of an engine that can't be interrupted, keeping it for the next message", async () => {
    m.send = hangingSend(m);
    m.interruptThrows = true;
    const task = (await rpc('SendMessage', { ...userMessage('x'), configuration: { returnImmediately: true } })).body
      .result.task;
    await new Promise((r) => setTimeout(r, 30));
    const { body } = await rpc('CancelTask', { id: task.id });
    expect(body.result.status.state).toBe('TASK_STATE_CANCELED');
    expect(m.stops).toEqual([{ name: `a2a-${task.contextId}`, opts: { keepPersisted: true } }]);
  });
});

describe('SubscribeToTask, GetTask, ListTasks', () => {
  beforeEach(() => boot(TOKEN));

  it('subscribes to a running task from its current state, and refuses a finished one', async () => {
    m.send = hangingSend(m);
    const task = (await rpc('SendMessage', { ...userMessage('x'), configuration: { returnImmediately: true } })).body
      .result.task;
    await new Promise((r) => setTimeout(r, 30));
    const sub = stream('SubscribeToTask', { id: task.id });
    await new Promise((r) => setTimeout(r, 30));
    m.send = async () => ({ output: 'x' });
    await rpc('CancelTask', { id: task.id });
    const { events } = await sub;
    expect(events[0].result.task).toMatchObject({ id: task.id, status: { state: 'TASK_STATE_WORKING' } });
    // The snapshot carries what streamed before the subscription.
    expect(events[0].result.task.artifacts[0].parts[0].text).toBe('partial');
    expect(events.at(-1).result.statusUpdate.status.state).toBe('TASK_STATE_CANCELED');
    expect((await rpc('SubscribeToTask', { id: task.id })).body.error.code).toBe(-32004);
  });

  it('limits history by historyLength', async () => {
    const task = (await rpc('SendMessage', userMessage('x'))).body.result.task;
    expect((await rpc('GetTask', { id: task.id, historyLength: 0 })).body.result.history).toBeUndefined();
    expect((await rpc('GetTask', { id: task.id, historyLength: 5 })).body.result.history).toHaveLength(1);
    expect((await rpc('GetTask', { id: task.id, historyLength: -1 })).body.error.code).toBe(-32602);
  });

  it('orders tasks whose status changed in the same millisecond by which changed last', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const first = (await rpc('SendMessage', userMessage('1'))).body.result.task;
      const second = (await rpc('SendMessage', userMessage('2'))).body.result.task;
      expect(first.status.timestamp).toBe(second.status.timestamp);
      const listed = (await rpc('ListTasks', {})).body.result.tasks.map((t: { id: string }) => t.id);
      expect(listed).toEqual([second.id, first.id]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists tasks newest first, by context and state, a page at a time, without artifacts unless asked', async () => {
    const a = (await rpc('SendMessage', userMessage('1'))).body.result.task;
    await rpc('SendMessage', userMessage('2', { contextId: a.contextId }));
    m.send = async () => ({ output: '', error: 'boom' });
    await rpc('SendMessage', userMessage('3'));
    const all = (await rpc('ListTasks', {})).body.result;
    expect(all.totalSize).toBe(3);
    expect(all.nextPageToken).toBe('');
    expect(all.tasks.every((t: { artifacts?: unknown }) => t.artifacts === undefined)).toBe(true);
    const ctx = (await rpc('ListTasks', { contextId: a.contextId, pageSize: 1, includeArtifacts: true })).body.result;
    expect(ctx.totalSize).toBe(2);
    expect(ctx.tasks).toHaveLength(1);
    expect(ctx.tasks[0].artifacts).toBeDefined();
    expect(ctx.tasks[0].history[0].parts[0].text).toBe('2');
    const next = (await rpc('ListTasks', { contextId: a.contextId, pageSize: 1, pageToken: ctx.nextPageToken })).body
      .result;
    expect(next.tasks[0].id).toBe(a.id);
    expect(next.nextPageToken).toBe('');
    const failed = (await rpc('ListTasks', { status: 'TASK_STATE_FAILED' })).body.result;
    expect(failed.tasks).toHaveLength(1);
    expect((await rpc('ListTasks', { status: 'TASK_STATE_RUNNING' })).body.error.code).toBe(-32602);
    expect((await rpc('ListTasks', { pageSize: 101 })).body.error.code).toBe(-32602);
  });
});

describe('a message to a task', () => {
  beforeEach(() => boot(TOKEN));

  it('goes into the running turn on an engine that takes input mid-turn, and is refused otherwise', async () => {
    m.send = hangingSend(m);
    const task = (await rpc('SendMessage', { ...userMessage('x'), configuration: { returnImmediately: true } })).body
      .result.task;
    await new Promise((r) => setTimeout(r, 30));
    const steer = await rpc('SendMessage', {
      ...userMessage('also do y', { taskId: task.id }),
      configuration: { returnImmediately: true },
    });
    expect(steer.body.result.task.history).toHaveLength(2);
    expect(m.mid).toEqual([{ name: `a2a-${task.contextId}`, text: 'also do y' }]);
    const again = { message: steer.body.result.task.history[1], configuration: { returnImmediately: true } };
    expect((await rpc('SendMessage', again)).body.result.task.history).toHaveLength(2);
    expect(m.mid).toHaveLength(1);
    m.midResult = false;
    const refused = await rpc('SendMessage', userMessage('z', { taskId: task.id }));
    expect(refused.body.error.code).toBe(-32004);
    const wrong = await rpc('SendMessage', userMessage('z', { taskId: task.id, contextId: 'another' }));
    expect(wrong.body.error.code).toBe(-32602);
    m.release!();
    await new Promise((r) => setTimeout(r, 30));
    const done = await rpc('SendMessage', userMessage('z', { taskId: task.id }));
    expect(done.body.error.code).toBe(-32004);
    // Sent again after the task ended, it is still the message the task took.
    expect((await rpc('SendMessage', again)).body.result.task.id).toBe(task.id);
  });
});

// ─── A client that goes away ────────────────────────────────────────────────

/**
 * A response whose client can go away. A real `ServerResponse` whose connection
 * was reset is `destroyed` and has emitted `close`; writes to it go nowhere.
 */
class ClientResponse extends EventEmitter {
  headersSent = false;
  writableEnded = false;
  destroyed = false;
  writes: string[] = [];
  writeHead(): this {
    this.headersSent = true;
    return this;
  }
  write(chunk: string): boolean {
    this.writes.push(chunk);
    return !this.destroyed;
  }
  end(chunk?: string): this {
    if (chunk) this.writes.push(chunk);
    this.writableEnded = true;
    return this;
  }
  /** The client resets the connection. */
  leave(): void {
    this.destroyed = true;
    this.emit('close');
  }
}

describe('a client that goes away', () => {
  let agent: A2aServer;
  beforeEach(() => {
    m = fakeManager();
    // A turn that streams a chunk and ends with a reply once released.
    m.send = async (_n, _message, o) => {
      o.onChunk?.('partial');
      await new Promise<void>((resolve) => (m.release = resolve));
      return { output: 'done' };
    };
    agent = new A2aServer(m as unknown as A2aManager, { auth: () => true, fallbackHost: '127.0.0.1:1' });
    // Only the keepalives' timers: the turn's own waits run in real time.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  });
  afterEach(() => vi.useRealTimers());

  const handle = (method: string, res: ClientResponse) =>
    agent.handle(
      { jsonrpc: '2.0', id: nextId++, method, params: userMessage('long') },
      { 'a2a-version': '1.0' },
      new URLSearchParams(),
      res as unknown as http.ServerResponse,
    );
  const turnStarted = async () => {
    for (let i = 0; i < 200 && m.sends.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(m.sends).toHaveLength(1);
  };
  const KEEPALIVE = 20_000;

  it('a blocking SendMessage stops its keepalives when the client leaves, and the task runs on', async () => {
    const res = new ClientResponse();
    const answered = handle('SendMessage', res);
    await turnStarted();
    vi.advanceTimersByTime(KEEPALIVE);
    expect(res.writes).toEqual([' ']);
    res.leave();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(KEEPALIVE * 3);
    expect(res.writes).toEqual([' ']);
    m.release!();
    await answered;
    expect(JSON.parse(res.writes.at(-1)!).result.task.status.state).toBe('TASK_STATE_COMPLETED');
    expect(m.interrupts).toEqual([]);
    expect(m.stops).toEqual([]);
  });

  it('a stream stops its keepalives when the client leaves, and the task runs on', async () => {
    const res = new ClientResponse();
    await handle('SendStreamingMessage', res);
    await turnStarted();
    vi.advanceTimersByTime(KEEPALIVE);
    expect(res.writes.at(-1)).toBe(': keepalive\n\n');
    res.leave();
    expect(vi.getTimerCount()).toBe(0);
    const written = res.writes.length;
    vi.advanceTimersByTime(KEEPALIVE * 3);
    m.release!();
    await new Promise((r) => setTimeout(r, 20));
    expect(res.writes).toHaveLength(written);
    expect(m.interrupts).toEqual([]);
  });

  for (const method of ['SendMessage', 'SendStreamingMessage']) {
    it(`${method} from a client already gone when the answer starts leaves no keepalive running`, async () => {
      const res = new ClientResponse();
      res.leave();
      const answered = handle(method, res);
      await turnStarted();
      expect(vi.getTimerCount()).toBe(0);
      m.release!();
      await answered;
    });
  }
});
