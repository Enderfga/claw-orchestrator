#!/usr/bin/env node
// A scripted ACP agent for the `acp` engine's tests, built with the same SDK.
//
// Each prompt answers "echo:<text> turn=<n> session=<id>" after one tool call.
// Words in the prompt change the turn:
//   PERMISSION  ask the client for permission first (to write a file; PERMISSION:<kind> for a call of
//               that ACP tool kind); the answer's kind is in the reply
//   REFUSE      end the turn with stopReason "refusal"
//   SLOW        wait 3 s before answering
//   CRASH       exit the process mid-turn
//   LAUNCH_FILE_RUN:<dir>  a finished `Workflow` call saying it launched a run that writes into <dir>, as
//               Qoder CLI 1.1.108 answers `/deep-research`
//   HOLD        write "held", then wait for session/cancel and end the turn with stopReason "cancelled";
//               with ASK_AFTER_CANCEL it asks for a permission after the cancel, the answer's kind in the reply
// FIXTURE_LOAD=0 removes the loadSession capability; FIXTURE_NO_USAGE=1 drops usage.
// FIXTURE_STALE_CANCEL_MS=<ms>: a prompt within that long of a cancel ends at once `cancelled`, doing
// nothing, as CodeBuddy Code 2.190.0 does while it settles from a cancel.
import process from 'node:process';
import { Readable, Writable } from 'node:stream';
import { setTimeout } from 'node:timers';
import * as acp from '@agentclientprotocol/sdk';

const sessions = new Map();
// The prompt a session holds open until it is cancelled (HOLD), by session id.
const held = new Map();
// When each session was last cancelled, and how many prompts ended stale (FIXTURE_STALE_CANCEL_MS).
const cancelledAt = new Map();
let staleEnds = 0;
let next = 0;
// FIXTURE_STDERR: a line the agent writes to stderr on start, as a failing CLI might.
if (process.env.FIXTURE_STDERR) process.stderr.write(`${process.env.FIXTURE_STDERR}\n`);

const app = acp
  .agent({ name: 'fixture-agent' })
  .onRequest('initialize', () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { loadSession: process.env.FIXTURE_LOAD !== '0' },
  }))
  .onRequest('session/new', (ctx) => {
    const id = `fx-${++next}-${process.pid}`;
    sessions.set(id, { turns: 0, cwd: ctx.params.cwd });
    return { sessionId: id };
  })
  .onRequest('session/load', async (ctx) => {
    const id = ctx.params.sessionId;
    const state = sessions.get(id) ?? { turns: Number(process.env.FIXTURE_PRIOR_TURNS ?? 0), cwd: ctx.params.cwd };
    sessions.set(id, state);
    // Replay, as the protocol requires: none of it belongs to the next turn.
    await ctx.client.notify('session/update', {
      sessionId: id,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED' } },
    });
    await ctx.client.notify('session/update', {
      sessionId: id,
      update: { sessionUpdate: 'tool_call', toolCallId: 'replayed', title: 'old call', status: 'completed' },
    });
    return {};
  })
  .onRequest('session/prompt', async (ctx) => {
    const id = ctx.params.sessionId;
    const state = sessions.get(id);
    if (!state) throw acp.RequestError.invalidParams(`unknown session ${id}`);
    const text = ctx.params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('');
    const settling = Number(process.env.FIXTURE_STALE_CANCEL_MS ?? 0);
    if (settling && Date.now() - (cancelledAt.get(id) ?? 0) < settling) {
      staleEnds += 1;
      return { stopReason: 'cancelled' };
    }
    state.turns += 1;
    const emit = (update) => ctx.client.notify('session/update', { sessionId: id, update });

    if (text.includes('CRASH')) process.exit(3);
    if (text.includes('SLOW')) await new Promise((r) => setTimeout(r, 3000));
    if (text.includes('HOLD')) {
      const cancelled = new Promise((r) => held.set(id, r));
      await emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'held' } });
      await cancelled;
      held.delete(id);
      if (text.includes('ASK_AFTER_CANCEL')) {
        const r = await ctx.client.request('session/request_permission', {
          sessionId: id,
          toolCall: { toolCallId: 'perm-after-cancel', title: 'write file' },
          options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
        });
        await emit({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: ` permission=${r.outcome.outcome}` },
        });
      }
      return { stopReason: 'cancelled' };
    }

    const fileRun = /LAUNCH_FILE_RUN:(\S+)/.exec(text);
    if (fileRun) {
      await emit({ sessionUpdate: 'tool_call', toolCallId: 'wf', title: 'Workflow', kind: 'think', status: 'pending' });
      await emit({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'wf',
        status: 'completed',
        content: [
          {
            type: 'content',
            content: {
              type: 'text',
              text: `Workflow launched in background. Task ID: wf-test\nSummary: a run\nTranscript dir: ${fileRun[1]}`,
            },
          },
        ],
      });
    }

    let answer = '';
    if (text.includes('PERMISSION')) {
      // PERMISSION asks to write a file (kind edit); PERMISSION:<kind> asks for a call of that kind.
      // PERMISSION@<path> reports the file the call is for.
      const kind = /PERMISSION:(\w+)/.exec(text)?.[1] ?? 'edit';
      const at = /PERMISSION@(\S+)/.exec(text)?.[1];
      const r = await ctx.client.request('session/request_permission', {
        sessionId: id,
        toolCall: {
          toolCallId: 'perm-1',
          title: kind === 'edit' ? 'write file' : `a ${kind} call`,
          kind,
          ...(at ? { locations: [{ path: at }] } : {}),
        },
        options: [
          { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ],
      });
      answer = ` permission=${r.outcome.outcome === 'selected' ? r.outcome.optionId : 'cancelled'}`;
    }

    // A call reported once, already over.
    if (text.includes('FAILED_TOOL')) {
      await emit({
        sessionUpdate: 'tool_call',
        toolCallId: 'f1',
        title: 'run tests',
        status: 'failed',
        rawInput: { command: 'npm test' },
      });
    }
    await emit({
      sessionUpdate: 'tool_call',
      toolCallId: `t${state.turns}`,
      title: 'read file',
      status: 'in_progress',
    });
    await emit({ sessionUpdate: 'tool_call_update', toolCallId: `t${state.turns}`, status: 'completed' });
    await emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `echo:${text}` } });
    await emit({
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: ` turn=${state.turns} session=${id}${answer}${staleEnds ? ` stale=${staleEnds}` : ''}`,
      },
    });
    if (process.env.FIXTURE_NO_USAGE !== '1') {
      await emit({
        sessionUpdate: 'usage_update',
        used: 500 * state.turns,
        size: 10000,
        cost: { amount: 0.01 * state.turns, currency: 'USD' },
      });
    }
    return {
      stopReason: text.includes('REFUSE') ? 'refusal' : 'end_turn',
      ...(process.env.FIXTURE_NO_USAGE === '1'
        ? {}
        : {
            usage: {
              totalTokens: 110 * state.turns,
              inputTokens: 100 * state.turns,
              outputTokens: 10 * state.turns,
              cachedReadTokens: 40 * state.turns,
            },
          }),
    };
  })
  .onNotification('session/cancel', (ctx) => {
    cancelledAt.set(ctx.params.sessionId, Date.now());
    held.get(ctx.params.sessionId)?.();
  });

app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
