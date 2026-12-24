/**
 * Requests that overlap on `/v1/chat/completions`: new conversations without a
 * session name of their own do not stop each other's turns, a reset still ends
 * the conversation it resets, and a client that goes away stops its turn. Also
 * the `developer` role, which is `system` under the name newer clients use.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { handleChatCompletion, __resetSeededConversations } from '../openai-compat.js';
import { useIsolatedHome } from './helpers/isolate-home.js';

useIsolatedHome();
beforeEach(__resetSeededConversations);

type Send = { name: string; message: string; signal?: AbortSignal; finish: (output?: string) => void };

/** A manager whose turns run until the test finishes them; a stopped session fails its turns, as the real one does. */
function gatedManager() {
  const live = new Map<string, { config: Record<string, unknown>; fail: Set<(e: Error) => void> }>();
  const started: Record<string, unknown>[] = [];
  const stopped: string[] = [];
  const sends: Send[] = [];
  const manager = {
    startSession: async (config: Record<string, unknown>) => {
      const name = config.name as string;
      started.push(config);
      live.set(name, { config, fail: new Set() });
      return { name };
    },
    sendMessage: (name: string, message: string, options: { signal?: AbortSignal } = {}) =>
      new Promise((resolve, reject) => {
        const session = live.get(name);
        if (!session) return reject(new Error(`Session '${name}' not found`));
        session.fail.add(reject);
        options.signal?.addEventListener('abort', () => reject(new Error('interrupted')));
        sends.push({
          name,
          message,
          signal: options.signal,
          finish: (output = 'ok') => {
            session.fail.delete(reject);
            resolve({ output, events: [] });
          },
        });
      }),
    stopSession: async (name: string) => {
      stopped.push(name);
      const session = live.get(name);
      live.delete(name);
      for (const fail of session?.fail ?? []) fail(new Error(`Session '${name}' was stopped`));
    },
    listSessions: () => [...live.keys()].map((name) => ({ name })),
    getStatus: () => ({ stats: { tokensIn: 0, tokensOut: 0, contextPercent: 1 } }),
    compactSession: async () => ({}),
  };
  return { manager, live, started, stopped, sends };
}

class FakeResponse extends EventEmitter {
  status = 0;
  body = '';
  writableEnded = false;
  destroyed = false;
  writeHead(status: number) {
    this.status = status;
    return this;
  }
  write(text: string) {
    this.body += text;
    return true;
  }
  end(body = '') {
    this.body += body;
    this.writableEnded = true;
    this.emit('close');
  }
  /** The client closes the connection before the answer. */
  drop() {
    this.destroyed = true;
    this.emit('close');
  }
}

const SYSTEM = { role: 'system', content: 'Label the text.' };
const user = (content: string) => ({ role: 'user', content });
const RESET = { 'x-session-reset': '1' };
const TOOLS = [{ type: 'function', function: { name: 'label', description: 'label it', parameters: {} } }];
const CALL = '<tool_calls>[{"name":"label","arguments":{}}]</tool_calls>';

function harness() {
  const m = gatedManager();
  const post = (messages: unknown[], headers: Record<string, string> = {}, body: Record<string, unknown> = {}) => {
    const res = new FakeResponse();
    const done = handleChatCompletion(m.manager as never, { model: 'opus', messages, ...body }, headers, res as never);
    return { res, done };
  };
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 1));
    expect(cond()).toBe(true);
  };
  return { ...m, post, until };
}

describe('new conversations that overlap', () => {
  it('answers every one of them when none names its session', async () => {
    const h = harness();
    const requests = ['one', 'two', 'three'].map((t) => h.post([SYSTEM, user(t)], RESET));
    await h.until(() => h.sends.length === 3);
    expect(new Set(h.sends.map((s) => s.name)).size).toBe(3);
    // One directory for all of them, which none waits for another to leave.
    expect(new Set(h.started.map((c) => c.cwd)).size).toBe(1);
    expect(h.started.map((c) => c.workspaceLock)).toEqual(['off', 'off', 'off']);
    h.sends.forEach((s) => s.finish());
    await Promise.all(requests.map((r) => r.done));
    expect(requests.map((r) => r.res.status)).toEqual([200, 200, 200]);
    await h.until(() => h.live.size === 0);
  });

  it("ends the shared session's conversation once its running turn is over", async () => {
    const h = harness();
    const running = h.post([SYSTEM, user('long')]);
    await h.until(() => h.sends.length === 1);
    const shared = h.sends[0].name;

    const reset = h.post([SYSTEM, user('fresh')], RESET);
    await h.until(() => h.sends.length === 2);
    h.sends[1].finish();
    await reset.done;
    expect(reset.res.status).toBe(200);
    expect(h.stopped).not.toContain(shared);

    // The next turn of the key waits for the old conversation to end, and starts another.
    const next = h.post([SYSTEM, user('after')]);
    await new Promise((r) => setTimeout(r, 10));
    expect(h.sends).toHaveLength(2);
    h.sends[0].finish();
    await running.done;
    expect(running.res.status).toBe(200);
    await h.until(() => h.sends.length === 3);
    expect(h.sends[2].name).toBe(shared);
    expect(h.stopped.filter((n) => n === shared)).toHaveLength(1);
    expect(h.started.filter((c) => c.name === shared)).toHaveLength(2);
    h.sends[2].finish();
    await next.done;
  });

  it('opens a streamed reply while it waits for the old conversation to end', async () => {
    const h = harness();
    const running = h.post([SYSTEM, user('long')]);
    await h.until(() => h.sends.length === 1);
    const reset = h.post([SYSTEM, user('fresh')], RESET);
    await h.until(() => h.sends.length === 2);

    const next = h.post([SYSTEM, user('after')], {}, { stream: true });
    await h.until(() => next.res.status === 200);
    expect(next.res.body).toContain('"role":"assistant"');
    expect(h.sends).toHaveLength(2);

    h.sends.forEach((s) => s.finish());
    await Promise.all([running.done, reset.done]);
    await h.until(() => h.sends.length === 3);
    h.sends[2].finish('hello');
    await next.done;
    expect(next.res.body.match(/"role":"assistant"/g)).toHaveLength(1);
    expect(next.res.body).toContain('"content":"hello"');
    expect(next.res.body.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(next.res.writableEnded).toBe(true);
  });

  it('answers a start that fails after the wait in the open stream', async () => {
    const h = harness();
    const running = h.post([SYSTEM, user('long')]);
    await h.until(() => h.sends.length === 1);
    const reset = h.post([SYSTEM, user('fresh')], RESET);
    await h.until(() => h.sends.length === 2);
    const next = h.post([SYSTEM, user('after')], {}, { stream: true });
    h.manager.startSession = async () => {
      throw new Error('no slot');
    };
    h.sends.forEach((s) => s.finish());
    await Promise.all([running.done, reset.done, next.done]);
    expect(next.res.body).toMatch(/"message":"Failed to start session: no slot".*\n\ndata: \[DONE\]\n\n$/);
    expect(next.res.writableEnded).toBe(true);
  });

  it('keeps a tool loop on its own session, stopped once the loop ends', async () => {
    const h = harness();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = h.post([SYSTEM, user('go')], RESET, { tools: TOOLS });
    await h.until(() => h.sends.length === 1);
    h.sends[0].finish(CALL);
    await first.done;
    const hop = (body: string) =>
      (JSON.parse(body) as { choices: Array<{ message: { tool_calls: Array<{ id: string }> } }> }).choices[0].message
        .tool_calls[0];
    const call = hop(first.res.body);
    const messages = [
      SYSTEM,
      user('go'),
      { role: 'assistant', content: null, tool_calls: [call] },
      { role: 'tool', tool_call_id: call.id, content: 'cat' },
    ];
    const second = h.post(messages, {}, { tools: TOOLS });
    await h.until(() => h.sends.length === 2);
    expect(h.sends[1].name).toBe(h.sends[0].name);
    expect(h.started[1].cwd).toBe(h.started[0].cwd);
    h.sends[1].finish(CALL);
    await second.done;
    expect(h.live.size).toBe(1);

    const again = hop(second.res.body);
    const third = h.post(
      [
        ...messages,
        { role: 'assistant', content: null, tool_calls: [again] },
        { role: 'tool', tool_call_id: again.id, content: 'dog' },
      ],
      {},
      { tools: TOOLS },
    );
    await h.until(() => h.sends.length === 3);
    expect(h.started).toHaveLength(2);
    h.sends[2].finish('done');
    await third.done;
    await h.until(() => h.live.size === 0);
    // Its key never names the session that issued the calls: that is no change to report.
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('on a named session, the reset stops the turn before it and keeps its own', async () => {
    const h = harness();
    const headers = { ...RESET, 'x-session-id': 'mine' };
    const old = h.post([user('one')], headers);
    await h.until(() => h.sends.length === 1);
    const fresh = h.post([user('two')], headers);
    await old.done;
    expect(old.res.status).toBe(500);
    await h.until(() => h.sends.length === 2);
    expect(h.live.has('openai-mine')).toBe(true);
    h.sends[1].finish();
    await fresh.done;
    expect(fresh.res.status).toBe(200);
  });
});

describe('a client that goes away', () => {
  for (const stream of [false, true]) {
    it(`stops its turn (${stream ? 'streamed' : 'plain'}), and the next request replays the conversation`, async () => {
      const h = harness();
      const headers = { 'x-session-id': 'chat' };
      const first = h.post([user('first question')], headers, { stream });
      await h.until(() => h.sends.length === 1);
      expect(h.sends[0].signal?.aborted).toBe(false);
      first.res.drop();
      expect(h.sends[0].signal?.aborted).toBe(true);
      await first.done;

      const second = h.post(
        [user('first question'), { role: 'assistant', content: 'half an ans' }, user('better question')],
        headers,
      );
      await h.until(() => h.sends.length === 2);
      expect(h.sends[1].message).toContain('first question');
      h.sends[1].finish();
      await second.done;
      expect(h.sends[1].signal?.aborted).toBe(false);
    });
  }
});

it('a closed connection aborts the turn of a real request, and an answered one does not', async () => {
  const h = harness();
  const server = http.createServer((_req, res) => {
    void handleChatCompletion(h.manager as never, { model: 'opus', messages: [user('hi')] }, {}, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  try {
    const answered = fetch(url);
    await h.until(() => h.sends.length === 1);
    h.sends[0].finish();
    expect((await answered).status).toBe(200);

    const client = new AbortController();
    const dropped = fetch(url, { signal: client.signal }).catch(() => 'dropped');
    await h.until(() => h.sends.length === 2);
    client.abort();
    expect(await dropped).toBe('dropped');
    await h.until(() => h.sends[1].signal?.aborted === true);
    expect(h.sends[0].signal?.aborted).toBe(false);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

describe('the developer role', () => {
  it('is the system prompt, and part of the session key', async () => {
    const h = harness();
    const body = [{ role: 'developer', content: 'You are Bob.' }, user('hi')];
    const requests = [h.post(body), h.post([{ role: 'developer', content: 'You are Eve.' }, user('hi')])];
    await h.until(() => h.sends.length === 2);
    expect(h.started.map((c) => c.appendSystemPrompt)).toEqual(['You are Bob.', 'You are Eve.']);
    expect(h.sends[0].name).not.toBe(h.sends[1].name);
    expect(body[0].role).toBe('developer');
    h.sends.forEach((s) => s.finish());
    await Promise.all(requests.map((r) => r.done));
  });
});
