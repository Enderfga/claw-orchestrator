/**
 * `POST /session/send` streamed: Server-Sent Events while the turn runs, the
 * closing `result` equal to what the plain form answers, `error` for a send
 * that throws, heartbeats on a silence, and a turn that runs to its end when
 * the client goes away. The session manager is a fake driven by the test.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import * as http from 'node:http';
import * as net from 'node:net';
import { EmbeddedServer } from '../embedded-server.js';
import type { SessionManager } from '../session-manager.js';
import type { SendOptions, SendResult } from '../types.js';
import { SseParser, type SseMessage } from '../turn-stream.js';
import { useIsolatedHome } from './helpers/isolate-home.js';

useIsolatedHome();

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo;
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

type Send = (name: string, message: string, opts: SendOptions) => Promise<SendResult>;

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

interface Stream {
  status: number;
  headers: http.IncomingHttpHeaders;
  raw: () => string;
  events: SseMessage[];
  /** Resolves once an event matching `pred` has arrived. */
  until: (pred: (e: SseMessage) => boolean) => Promise<SseMessage>;
  ended: Promise<void>;
  abort: () => void;
}

function open(port: number, body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/session/send',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
      },
      (res) => {
        const parser = new SseParser();
        const events: SseMessage[] = [];
        let raw = '';
        const waiters: Array<{ pred: (e: SseMessage) => boolean; done: (e: SseMessage) => void }> = [];
        const ended = deferred();
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          raw += chunk;
          for (const e of parser.push(chunk)) {
            events.push(e);
            for (const w of waiters.splice(0)) {
              if (w.pred(e)) w.done(e);
              else waiters.push(w);
            }
          }
        });
        res.on('end', () => ended.resolve());
        res.on('close', () => ended.resolve());
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          raw: () => raw,
          events,
          until: (pred) =>
            new Promise((done) => {
              const hit = events.find(pred);
              if (hit) done(hit);
              else waiters.push({ pred, done });
            }),
          ended: ended.promise,
          abort: () => req.destroy(),
        });
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

async function plain(port: number, body: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`http://127.0.0.1:${port}/session/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const parse = (e: SseMessage): Record<string, unknown> => JSON.parse(e.data) as Record<string, unknown>;

describe('POST /session/send, streamed', () => {
  let server: EmbeddedServer;
  let port: number;
  let send: Send;

  beforeEach(async () => {
    process.env.OPENCLAW_SERVER_TOKEN = 'disabled';
    send = async () => ({ output: 'hello', events: [] });
    const manager = {
      getVersion: () => 'test',
      listSessions: () => [],
      sendMessage: (name: string, message: string, opts: SendOptions) => send(name, message, opts),
    } as unknown as SessionManager;
    port = await getFreePort();
    server = new EmbeddedServer(manager, port);
    await server.start();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await server.stop();
  });

  afterAll(() => {
    delete process.env.OPENCLAW_SERVER_TOKEN;
  });

  it('sends each event as it happens, and ends with the JSON the plain form answers with', async () => {
    const gate = deferred();
    const result: SendResult = {
      output: 'Hello',
      sessionId: 'sid-1',
      events: [],
      usage: { tokensIn: 3, tokensOut: 2, costUsd: 0.01 },
    };
    let options: SendOptions | undefined;
    send = async (_name, _message, opts) => {
      options = opts;
      opts.onEvent?.({ type: 'text', result: 'Hel' });
      await gate.promise;
      opts.onEvent?.({ type: 'tool_use', tool: { id: 't1', name: 'Bash', input: { command: 'ls' } } });
      opts.onEvent?.({ type: 'tool_result', tool_use_id: 't1', is_error: false, content: 'a.ts' });
      opts.onEvent?.({ type: 'text', result: 'lo' });
      return result;
    };

    const s = await open(port, { name: 's', message: 'hi', stream: true, effort: 'high' });
    expect(s.status).toBe(200);
    expect(s.headers['content-type']).toBe('text/event-stream');
    // The first chunk is on the wire while the turn is still running.
    const first = await s.until((e) => e.event === 'text');
    expect(parse(first)).toEqual({ text: 'Hel' });
    expect(s.events.some((e) => e.event === 'result')).toBe(false);
    gate.resolve();
    await s.ended;

    expect(s.events.map((e) => e.event)).toEqual(['text', 'tool_use', 'tool_result', 'text', 'result']);
    expect(parse(s.events[1])).toMatchObject({ name: 'Bash', id: 't1', input: { command: 'ls' } });
    expect(parse(s.events[2])).toMatchObject({ name: 'Bash', id: 't1' });
    expect(options).toMatchObject({ effort: 'high' });

    const same = await plain(port, { name: 's', message: 'hi' });
    expect(same.status).toBe(200);
    expect(parse(s.events.at(-1)!)).toEqual(same.body);
    expect(same.body).toMatchObject({ ok: true, output: 'Hello', sessionId: 'sid-1' });
  });

  it('streams for an Accept: text/event-stream, and answers plain JSON without either', async () => {
    const s = await open(port, { name: 's', message: 'hi' }, { Accept: 'text/event-stream' });
    await s.ended;
    expect(s.headers['content-type']).toBe('text/event-stream');
    expect(s.events.map((e) => e.event)).toEqual(['result']);

    const p = await plain(port, { name: 's', message: 'hi' });
    expect(p.body).toEqual({ ok: true, output: 'hello', events: [] });
  });

  it("tags an orchestrated session's executor events with their source", async () => {
    send = async (_n, _m, opts) => {
      opts.onEvent?.({ type: 'text', result: '<executor-task>do it</executor-task>' });
      opts.onEvent?.({
        type: 'tool_use',
        source: 'executor',
        item: { id: 'i1', type: 'command_execution', command: 'ls' },
      });
      opts.onEvent?.({ type: 'text', result: 'did it', source: 'executor' });
      opts.onEvent?.({ type: 'text', result: 'Done.' });
      return { output: 'Done.', events: [], orchestration: { executor: 's-executor', rounds: 1, tasks: [] } };
    };
    const s = await open(port, { name: 's', message: 'go', stream: true });
    await s.ended;
    expect(s.events.map((e) => [e.event, parse(e).source])).toEqual([
      ['text', undefined],
      ['tool_use', 'executor'],
      ['text', 'executor'],
      ['text', undefined],
      ['result', undefined],
    ]);
    expect(parse(s.events[1])).toMatchObject({ name: 'command_execution', input: { command: 'ls' } });
  });

  it('says a failed turn is not ok, and a send that throws ends in an error event with the plain error body', async () => {
    send = async () => ({ output: 'partial', events: [], error: 'the claude process exited with code 1' });
    const failed = await open(port, { name: 's', message: 'hi', stream: true });
    await failed.ended;
    expect(parse(failed.events.at(-1)!)).toMatchObject({ ok: false, output: 'partial', error: expect.any(String) });
    expect((await plain(port, { name: 's', message: 'hi' })).body).toMatchObject({ ok: false });

    send = async () => {
      throw new Error("Session 'nope' not found");
    };
    const thrown = await open(port, { name: 'nope', message: 'hi', stream: true });
    await thrown.ended;
    expect(thrown.status).toBe(200);
    expect(thrown.events.map((e) => e.event)).toEqual(['error']);
    const p = await plain(port, { name: 'nope', message: 'hi' });
    expect(p.status).toBe(500);
    expect(parse(thrown.events[0])).toEqual(p.body);
  });

  it('sends heartbeat comments while the turn is silent', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const gate = deferred();
    const started = deferred();
    send = async (_n, _m, opts) => {
      started.resolve();
      await gate.promise;
      opts.onEvent?.({ type: 'text', result: 'late' });
      return { output: 'late', events: [] };
    };
    const s = await open(port, { name: 's', message: 'hi', stream: true });
    await started.promise;
    vi.advanceTimersByTime(25_000 * 2 + 1);
    await vi.waitFor(() => expect(s.raw().match(/^: keepalive$/gm)).toHaveLength(2));
    gate.resolve();
    await s.ended;
    expect(s.events.map((e) => e.event)).toEqual(['text', 'result']);
  });

  it('runs the turn to its end when the client goes away, and keeps serving', async () => {
    const gate = deferred();
    const finished = deferred<SendResult>();
    send = async (_n, _m, opts) => {
      opts.onEvent?.({ type: 'text', result: 'one' });
      await gate.promise;
      // The client is gone: these land on a closed response and must not throw.
      opts.onEvent?.({ type: 'text', result: 'two' });
      const r = { output: 'onetwo', events: [] };
      finished.resolve(r);
      return r;
    };
    const s = await open(port, { name: 's', message: 'hi', stream: true });
    await s.until((e) => e.event === 'text');
    s.abort();
    await s.ended;
    await new Promise((r) => setTimeout(r, 50));
    gate.resolve();
    await expect(finished.promise).resolves.toMatchObject({ output: 'onetwo' });

    send = async () => ({ output: 'next', events: [] });
    expect((await plain(port, { name: 's', message: 'again' })).body).toMatchObject({ ok: true, output: 'next' });
  });
});
