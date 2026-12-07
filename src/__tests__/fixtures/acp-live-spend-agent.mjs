#!/usr/bin/env node
// A scripted ACP agent that reports spend while its turn runs, as grok does: the
// session's cost so far in `usage_update`, and through `_x.ai/session_notification`
// the turns its subagents' sessions end (one with its cost, one with tokens only)
// and its own turn's usage before the prompt answers. The prompt answers once the
// file FIXTURE_RELEASE names exists.
import fs from 'node:fs';
import process from 'node:process';
import { Readable, Writable } from 'node:stream';
import { setTimeout } from 'node:timers';
import * as acp from '@agentclientprotocol/sdk';

let next = 0;

const app = acp
  .agent({ name: 'live-spend-fixture' })
  .onRequest('initialize', () => ({ protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: { loadSession: false } }))
  .onRequest('session/new', () => ({ sessionId: `ls-${++next}-${process.pid}` }))
  .onRequest('session/prompt', async (ctx) => {
    const id = ctx.params.sessionId;
    const client = ctx.client;
    const turnCompleted = (sessionId, usage) =>
      client.notify('_x.ai/session_notification', {
        sessionId,
        update: { sessionUpdate: 'turn_completed', prompt_id: 'p', stop_reason: 'end_turn', usage },
      });
    await client.notify('session/update', {
      sessionId: id,
      update: { sessionUpdate: 'usage_update', used: 100, size: 10_000, cost: { amount: 0.2, currency: 'USD' } },
    });
    await turnCompleted(`${id}-sub-1`, { inputTokens: 1000, outputTokens: 100, costUsdTicks: 3_000_000_000 });
    await turnCompleted(`${id}-sub-2`, { inputTokens: 1_000_000, outputTokens: 0 });
    await turnCompleted(id, { inputTokens: 2000, outputTokens: 20, costUsdTicks: 1_500_000_000 });
    const release = process.env.FIXTURE_RELEASE;
    for (let i = 0; i < 400 && release && !fs.existsSync(release); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await client.notify('session/update', {
      sessionId: id,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
    });
    return { stopReason: 'end_turn' };
  });

app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
