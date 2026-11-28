/**
 * `session_send` over MCP with a progress token: the plugin's own tool, served
 * by the SDK's Server the way bin/mcp-server.ts serves it, called by the SDK's
 * Client over its in-memory transport. Each event of the turn arrives as a
 * `notifications/progress` while the call is open; the result is unchanged.
 */

import { describe, it, expect } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, CallToolResultSchema, type Progress } from '@modelcontextprotocol/sdk/types.js';
import { toolsFor } from '../index.js';
import { progressMessage, progressUpdates } from '../mcp-progress.js';
import type { SessionManager } from '../session-manager.js';
import type { SendOptions, SendResult } from '../types.js';

const tick = () => new Promise((r) => setTimeout(r, 5));

async function connect(send: (opts: SendOptions) => Promise<SendResult>): Promise<Client> {
  const manager = {
    sendMessage: (_n: string, _m: string, opts: SendOptions) => send(opts),
  } as unknown as SessionManager;
  const tools = toolsFor(manager);
  const server = new Server({ name: 'test', version: '0' }, { capabilities: { tools: {} } });
  // As bin/mcp-server.ts: the call's progress token decides whether the tool gets an update callback.
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const tool = tools.get(req.params.name)!;
    const onUpdate = progressUpdates(req.params._meta?.progressToken, (n) => extra.sendNotification(n));
    const result = (await tool.execute('t', req.params.arguments ?? {}, undefined, onUpdate)) as {
      content: Array<{ type: 'text'; text: string }>;
    };
    return { content: result.content };
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test-client', version: '0' });
  await client.connect(b);
  return client;
}

describe('session_send progress over MCP', () => {
  it('sends each event of the turn as a progress notification while the call runs, the result unchanged', async () => {
    const seenDuringTurn: number[] = [];
    let progress: Progress[] = [];
    const client = await connect(async (opts) => {
      opts.onEvent?.({ type: 'text', result: 'Hel' });
      await tick();
      opts.onEvent?.({ type: 'tool_use', tool: { id: 't1', name: 'Bash', input: { command: 'ls' } } });
      opts.onEvent?.({ type: 'text', result: 'working', source: 'executor' });
      opts.onEvent?.({ type: 'tool_result', tool_use_id: 't1', is_error: false });
      opts.onEvent?.({ type: 'text', result: 'lo' });
      await tick();
      seenDuringTurn.push(progress.length);
      return { output: 'Hello', events: [], sessionId: 'sid' };
    });

    const streamed = await client.callTool(
      { name: 'session_send', arguments: { name: 's', message: 'hi' } },
      CallToolResultSchema,
      { onprogress: (p) => progress.push(p) },
    );
    expect(seenDuringTurn).toEqual([5]);
    expect(progress.map((p) => p.message)).toEqual(['Hel', '[Bash ls]', 'executor: working', '[Bash done]', 'lo']);
    expect(progress.map((p) => p.progress)).toEqual([1, 2, 3, 4, 5]);

    progress = [];
    const plain = await client.callTool({ name: 'session_send', arguments: { name: 's', message: 'hi' } });
    expect(plain.content).toEqual(streamed.content);
    expect(JSON.parse((streamed.content as Array<{ text: string }>)[0].text)).toMatchObject({
      ok: true,
      output: 'Hello',
    });
    await client.close();
  });

  it('gives the tool no update callback when the call carries no progress token', async () => {
    let options: SendOptions | undefined;
    const client = await connect(async (opts) => {
      options = opts;
      return { output: 'x', events: [] };
    });
    await client.callTool({ name: 'session_send', arguments: { name: 's', message: 'hi' } });
    expect(options?.onEvent).toBeUndefined();
    await client.close();
  });

  it('keeps the stream option as the chunks of the reply on the result', async () => {
    const client = await connect(async (opts) => {
      opts.onChunk?.('a');
      opts.onChunk?.('b');
      return { output: 'ab', events: [] };
    });
    const r = await client.callTool({ name: 'session_send', arguments: { name: 's', message: 'hi', stream: true } });
    expect(JSON.parse((r.content as Array<{ text: string }>)[0].text)).toMatchObject({ chunks: ['a', 'b'] });
    await client.close();
  });
});

describe('progressMessage', () => {
  it('falls back to the text of a partial result that carries no stream event', () => {
    expect(progressMessage({ content: [{ type: 'text', text: 'half way' }] } as never)).toBe('half way');
    expect(progressMessage({ content: [] } as never)).toBeUndefined();
  });

  it('drops a notification the transport cannot send, and goes on', async () => {
    const sent: number[] = [];
    const update = progressUpdates('tok', async (n) => {
      sent.push(n.params.progress);
      throw new Error('closed');
    })!;
    update({ content: [{ type: 'text', text: 'a' }], details: { stream: { event: 'text', data: { text: 'a' } } } });
    update({ content: [{ type: 'text', text: 'ab' }], details: { stream: { event: 'text', data: { text: 'b' } } } });
    await tick();
    expect(sent).toEqual([1, 2]);
    expect(progressUpdates(undefined, async () => {})).toBeUndefined();
  });
});
