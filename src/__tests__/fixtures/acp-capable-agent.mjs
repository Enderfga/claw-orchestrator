#!/usr/bin/env node
// A scripted ACP agent that advertises what the protocol lets an agent offer: commands,
// session modes, config options (model, thought level, mode), the unstable model list,
// and plan updates. Built with the same SDK as the client.
//
// FIXTURE_SHAPE picks what it advertises, as the agents measured do:
//   full         modes + configOptions (model, thought_level, mode) + models (agy, cursor)
//   mode-option  configOptions (model, mode) only (opencode)
//   models-only  the unstable `models` list only, set with session/set_model
//   bare         nothing: no commands, modes, options or models
// FIXTURE_EARLY_COMMANDS=1 lists the commands before answering session/new (grok).
// FIXTURE_LOG=<file> appends each setting request it receives, one JSON line each.
// FIXTURE_LINGER=1 keeps the process running after its client is gone.
// FIXTURE_IMAGES=1 declares image prompts (promptCapabilities.image); a reply then names the images it got.
//
// Each prompt answers "echo:<text> mode=<m> model=<m> effort=<e>". Words in it:
//   PLAN         report a plan (two entries) before answering
//   PLAN_UPDATE  report the plan with the unstable plan_update
//   SELF_MODE    switch its own mode to `ask` during the turn
//   TODOS        send the request `fx/update_todos` with a todo list, as Cursor does
//   ENV          add the value of FIXTURE_OWN_ENV to the reply
//   SILENT       write no reply text
//   SLOW         wait 400 ms before answering
//   REFUSE       end the turn with stopReason "refusal"
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import process from 'node:process';
import { Readable, Writable } from 'node:stream';
import { setInterval, setTimeout } from 'node:timers';
import * as acp from '@agentclientprotocol/sdk';

const SHAPE = process.env.FIXTURE_SHAPE || 'full';
if (process.env.FIXTURE_LINGER === '1') setInterval(() => {}, 1000);
const sessions = new Map();
let next = 0;

const MODES = [
  { id: 'default', name: 'Default', description: 'Ask before edits' },
  { id: 'plan', name: 'Plan', description: 'Plan before executing' },
  { id: 'ask', name: 'Ask', description: 'Questions only' },
];
const MODEL_VALUES = [
  { value: 'alpha', name: 'Alpha' },
  { value: 'beta', name: 'Beta' },
  { value: 'gamma[context=1m,fast=false]', name: 'gamma' },
];
const EFFORTS = [
  { value: 'low', name: 'Low' },
  { value: 'medium', name: 'Medium' },
  { value: 'high', name: 'High' },
  { value: 'xhigh', name: 'Extra' },
];
const MODEL_IDS = ['alpha-low', 'alpha-high', 'beta-high', 'delta-high'];

function log(entry) {
  if (process.env.FIXTURE_LOG) fs.appendFileSync(process.env.FIXTURE_LOG, `${JSON.stringify(entry)}\n`);
}

function configOptions(s) {
  if (SHAPE === 'full') {
    return [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: s.model, options: MODEL_VALUES },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: s.effort,
        options: EFFORTS,
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: s.mode,
        options: MODES.map((m) => ({ value: m.id, name: m.name, description: m.description })),
      },
    ];
  }
  if (SHAPE === 'mode-option') {
    return [
      { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: s.model, options: MODEL_VALUES },
      {
        id: 'mode',
        name: 'Session Mode',
        category: 'mode',
        type: 'select',
        currentValue: s.mode,
        options: [
          { value: 'build', name: 'Build' },
          { value: 'plan', name: 'Plan' },
        ],
      },
    ];
  }
  return undefined;
}

function sessionState(s) {
  const out = {};
  if (SHAPE === 'full') out.modes = { currentModeId: s.mode, availableModes: MODES };
  const options = configOptions(s);
  if (options) out.configOptions = options;
  if (SHAPE === 'full' || SHAPE === 'models-only') {
    out.models = { currentModelId: s.modelId, availableModels: MODEL_IDS.map((id) => ({ modelId: id, name: id })) };
  }
  return out;
}

const commands = [
  { name: 'review', description: 'Review changes', input: { hint: '<target>' } },
  { name: 'compact', description: 'Compact the conversation', input: null },
];

const app = acp
  .agent({ name: 'capable-fixture' })
  .onRequest('initialize', () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: true,
      ...(process.env.FIXTURE_IMAGES === '1' ? { promptCapabilities: { image: true } } : {}),
    },
  }))
  .onRequest('session/new', async (ctx) => {
    const id = `cap-${++next}-${process.pid}`;
    const s = {
      turns: 0,
      mode: SHAPE === 'mode-option' ? 'build' : 'default',
      model: 'alpha',
      modelId: 'alpha-high',
      effort: 'high',
    };
    sessions.set(id, s);
    const listCommands = () =>
      ctx.client.notify('session/update', {
        sessionId: id,
        update: { sessionUpdate: 'available_commands_update', availableCommands: commands },
      });
    if (SHAPE !== 'bare') {
      if (process.env.FIXTURE_EARLY_COMMANDS === '1') await listCommands();
      else setTimeout(listCommands, 20);
    }
    return { sessionId: id, ...sessionState(s) };
  })
  .onRequest('session/load', (ctx) => {
    const id = ctx.params.sessionId;
    const s = sessions.get(id) ?? { turns: 0, mode: 'default', model: 'alpha', modelId: 'alpha-high', effort: 'high' };
    sessions.set(id, s);
    return sessionState(s);
  })
  .onRequest('session/set_mode', async (ctx) => {
    log({ method: 'session/set_mode', modeId: ctx.params.modeId });
    const s = sessions.get(ctx.params.sessionId);
    if (SHAPE !== 'full' || !MODES.some((m) => m.id === ctx.params.modeId)) {
      throw acp.RequestError.invalidParams(undefined, `Unknown mode: ${ctx.params.modeId}`);
    }
    s.mode = ctx.params.modeId;
    await ctx.client.notify('session/update', {
      sessionId: ctx.params.sessionId,
      update: { sessionUpdate: 'current_mode_update', currentModeId: s.mode },
    });
    return {};
  })
  .onRequest('session/set_config_option', (ctx) => {
    const { configId, value } = ctx.params;
    log({ method: 'session/set_config_option', configId, value });
    const s = sessions.get(ctx.params.sessionId);
    const option = (configOptions(s) ?? []).find((o) => o.id === configId);
    if (!option || !option.options.some((o) => o.value === value)) {
      throw acp.RequestError.invalidParams({ message: `Invalid ${configId} value: ${value}` });
    }
    if (configId === 'model') s.model = value;
    if (configId === 'thought_level') s.effort = value;
    if (configId === 'mode') s.mode = value;
    return { configOptions: configOptions(s) };
  })
  // Unstable, not in the SDK's method table: a custom method with its own (identity) parser.
  .onRequest(
    'session/set_model',
    (params) => params,
    (ctx) => {
      log({ method: 'session/set_model', modelId: ctx.params.modelId });
      const s = sessions.get(ctx.params.sessionId);
      if (SHAPE === 'mode-option' || SHAPE === 'bare' || !MODEL_IDS.includes(ctx.params.modelId)) {
        throw acp.RequestError.invalidParams(undefined, `Unknown model: ${ctx.params.modelId}`);
      }
      // As agy does: the id names a model and a thought level.
      const [model, effort] = ctx.params.modelId.split('-');
      s.modelId = ctx.params.modelId;
      s.model = model;
      s.effort = effort;
      return {};
    },
  )
  .onRequest('session/prompt', async (ctx) => {
    const id = ctx.params.sessionId;
    const s = sessions.get(id);
    if (!s) throw acp.RequestError.invalidParams(`unknown session ${id}`);
    const text = ctx.params.prompt.map((b) => (b.type === 'text' ? b.text : '')).join('');
    s.turns += 1;
    const emit = (update) => ctx.client.notify('session/update', { sessionId: id, update });

    if (text.includes('SLOW')) await new Promise((r) => setTimeout(r, 400));
    if (text.includes('PLAN_UPDATE')) {
      await emit({
        sessionUpdate: 'plan_update',
        plan: { type: 'items', planId: 'p1', entries: [{ content: 'only', priority: 'low', status: 'pending' }] },
      });
    } else if (text.includes('PLAN')) {
      await emit({
        sessionUpdate: 'plan',
        entries: [
          { content: 'one', priority: 'high', status: 'completed' },
          { content: 'two', priority: 'medium', status: 'in_progress' },
        ],
      });
    }
    if (text.includes('SELF_MODE') && SHAPE === 'full') {
      s.mode = 'ask';
      await emit({ sessionUpdate: 'current_mode_update', currentModeId: 'ask' });
    }
    let extra = '';
    if (text.includes('TODOS')) {
      try {
        await ctx.client.request('fx/update_todos', {
          todos: [{ id: 't1', content: 'write it', status: 'in_progress' }],
          merge: false,
        });
        extra += ' todos=answered';
      } catch (err) {
        extra += ` todos=${err.code}`;
      }
    }
    if (text.includes('ENV')) extra += ` env=${process.env.FIXTURE_OWN_ENV ?? 'none'}`;
    const images = ctx.params.prompt.filter((b) => b.type === 'image');
    if (images.length) {
      const first = ctx.params.prompt[0]?.type === 'image';
      extra += ` images=${images.map((b) => `${b.mimeType}:${Buffer.from(b.data, 'base64').length}`).join(',')} first=${first}`;
    }
    if (!text.includes('SILENT')) {
      await emit({
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: `echo:${text} mode=${s.mode} model=${s.model} effort=${s.effort}${extra}`,
        },
      });
    }
    return { stopReason: text.includes('REFUSE') ? 'refusal' : 'end_turn' };
  });

app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
