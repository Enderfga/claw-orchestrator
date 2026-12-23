#!/usr/bin/env node
// A scripted ACP agent that speaks like `grok agent stdio` (1.0.92): every turn
// ends with an `_x.ai/session_notification` `turn_completed` carrying its usage,
// and the prompt response has no standard `usage`, only `_meta.usage`.
//
// A workflow launch is answered as grok 2.0.13 answers it: `/deep-research <query>`
// and `/workflow <name>` start a run (`wf_1`, `wf_2`, … in this process) and say
// so (`Deep research 'deep-research' started in the background. …`,
// `Started /<name> in the background. …`); `/workflow nosuchwf` is a workflow
// nothing lists, and starts none.
//
// Words in the prompt:
//   BACKGROUND       after answering, run a turn of its own (a background run reporting back:
//                    the run the prompt started, else wf_1), after a subagent's session reports
//                    a turn of its own; with FIXTURE_RELEASE set, once the file it names exists
//   BACKGROUND_FAIL  the same, but that turn is refused at the usage limit
//   DENY             a launch is refused, as in Ask or Plan mode
//   EVENTS           a run the prompt starts is named in a `workflow_updated` notification first
//   NAME:<run>       name run <run> during the prompt: a run the prompt did not launch (the model's own)
//   REPORT:<run>     after answering, run <run> reports back
//   SLOW             take 400 ms over the prompt
//   REPORT_V2        after answering, the run the prompt started reports back as grok 2.0.13 does: the
//                    turn opens with the run's notice as the user's message, naming the file
//                    FIXTURE_REPORT_FILE holds its report in; the reply only points at it; the prompt id
//                    is `task-completed-execute-<run>-65#…`
import fs from 'node:fs';
import process from 'node:process';
import { Readable, Writable } from 'node:stream';
import { setTimeout } from 'node:timers';
import * as acp from '@agentclientprotocol/sdk';

let next = 0;
let runs = 0;
const usage = (input, output, ticks) => ({
  inputTokens: input,
  outputTokens: output,
  totalTokens: input + output,
  cachedReadTokens: Math.floor(input / 4),
  cacheCreationTokens: 0,
  costUsdTicks: ticks,
});

const app = acp
  .agent({ name: 'grok-fixture' })
  .onRequest('initialize', () => ({ protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: { loadSession: true } }))
  .onRequest('session/new', () => ({ sessionId: `gx-${++next}-${process.pid}` }))
  .onRequest('session/prompt', async (ctx) => {
    const id = ctx.params.sessionId;
    const text = ctx.params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('');
    const client = ctx.client;
    const turnCompleted = (sessionId, promptId, extra) =>
      client.notify('_x.ai/session_notification', {
        sessionId,
        update: { sessionUpdate: 'turn_completed', prompt_id: promptId, ...extra },
      });
    const named = (run) =>
      client.notify('_x.ai/session_notification', {
        sessionId: id,
        update: { sessionUpdate: 'workflow_updated', run_id: run },
      });
    const say = (chunk) =>
      client.notify('session/update', {
        sessionId: id,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } },
      });
    await say(`echo:${text}`);
    if (text.includes('SLOW')) await new Promise((r) => setTimeout(r, 400));
    let started;
    const launch = /^\/(deep-research|workflow)\s+(\S+)/.exec(text);
    if (launch && !/^(?:runs|list|help|pause|resume|stop|save)$/i.test(launch[2])) {
      const name = launch[1] === 'deep-research' ? 'deep-research' : launch[2];
      if (text.includes('DENY')) {
        await say(
          `\n/${name} starts a workflow, which does not run in Ask or Plan mode. Switch to Agent mode to start it.`,
        );
      } else if (name === 'nosuchwf') {
        await say(`\nWorkflow 'nosuchwf' unavailable: unknown workflow: nosuchwf`);
      } else {
        started = `wf_${++runs}`;
        if (text.includes('EVENTS')) await named(started);
        await say(
          name === 'deep-research'
            ? "\nDeep research 'deep-research' started in the background. It will cross-check candidate claims and return a concise cited report here. Use /workflow runs to follow progress."
            : `\nStarted /${name} in the background. Its result appears here when it finishes.`,
        );
      }
    }
    for (const m of text.matchAll(/NAME:(\S+)/g)) await named(m[1]);
    const own = usage(1000, 10, 100_000_000);
    await turnCompleted(id, 'p1', { stop_reason: 'end_turn', usage: own });
    if (text.includes('BACKGROUND')) {
      const fail = text.includes('BACKGROUND_FAIL');
      const run = started ?? 'wf_1';
      setTimeout(async () => {
        await turnCompleted('child-session', 'c1', { stop_reason: 'end_turn', usage: usage(9999, 99, 9_000_000_000) });
        // With FIXTURE_RELEASE set, the run reports back once the file it names exists.
        const release = process.env.FIXTURE_RELEASE;
        for (let i = 0; i < 500 && release && !fs.existsSync(release); i++) {
          await new Promise((r) => setTimeout(r, 20));
        }
        if (!fail) {
          await say('workflow report');
          await turnCompleted(id, `workflow-completed-${run}-11`, {
            stop_reason: 'end_turn',
            usage: usage(4000, 200, 500_000_000),
          });
        } else {
          await turnCompleted(id, `workflow-completed-${run}-11`, {
            stop_reason: 'rate_limit',
            error: {
              code: -32003,
              message: 'Rate limited',
              data: 'API error (status 429 Too Many Requests): free-usage-exhausted',
            },
          });
        }
      }, 50);
    }
    if (text.includes('REPORT_V2')) {
      const run = started ?? 'wf_1';
      setTimeout(async () => {
        const file = process.env.FIXTURE_REPORT_FILE;
        await client.notify('session/update', {
          sessionId: id,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: {
              type: 'text',
              text:
                `<system_notification>\nThe following task has finished.\n\n<task>\nkind: shell\nstatus: success\n` +
                `task_id: execute-${run}-65\ntitle: Workflow 'deep-research' (run id ${run}) finished\n` +
                `status: complete; 6 agents used; 501.8 s.\nThe short report.\n` +
                (file ? `output_path: ${file}\n` : '') +
                `</task>\n</system_notification>`,
            },
          },
        });
        await say('The report is in the message above.');
        await turnCompleted(id, `task-completed-execute-${run}-65#91c62be6`, {
          stop_reason: 'end_turn',
          usage: usage(4000, 200, 0),
        });
      }, 30);
    }
    for (const m of text.matchAll(/REPORT:(\S+)/g)) {
      setTimeout(async () => {
        await say(`report ${m[1]}`);
        await turnCompleted(id, `workflow-completed-${m[1]}-3`, { stop_reason: 'end_turn', usage: usage(100, 10, 0) });
      }, 30);
    }
    return { stopReason: 'end_turn', _meta: { sessionId: id, usage: own } };
  });

app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
