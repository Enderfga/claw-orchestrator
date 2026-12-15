/**
 * The `acp` engine's capabilities, from what the agent advertises: its commands,
 * session modes, config options (model, thought level, mode), the unstable
 * model list, and its plan. The state is checked on its own (shapes measured
 * on agy, cursor, opencode and grok), then through a session against the
 * scripted agent in fixtures/acp-capable-agent.mjs.
 */

import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { AcpAgentState, acpCommands, planEntries } from '../acp-capabilities.js';
import { PersistentAcpSession, registerAcpExtension } from '../persistent-acp-session.js';
import type { AcpAgentConfig, SessionConfig, TurnResult } from '../types.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/acp-capable-agent.mjs', import.meta.url));
const live: PersistentAcpSession[] = [];

afterEach(() => {
  for (const s of live.splice(0)) s.stop();
});

function agent(env: Record<string, string> = {}, extension?: string): AcpAgentConfig {
  return { name: 'capable', command: process.execPath, args: [FIXTURE], env, ...(extension ? { extension } : {}) };
}

function logFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-acpcap-log-')), 'settings.jsonl');
}

function settingsLog(file: string): Array<Record<string, string>> {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, string>);
}

async function open(over: Partial<SessionConfig> = {}, env: Record<string, string> = {}, extension?: string) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-acpcap-'));
  const s = new PersistentAcpSession({
    name: 'acp-cap',
    cwd,
    acpAgent: agent(env, extension),
    ...over,
  } as SessionConfig);
  live.push(s);
  await s.start();
  return s;
}

const turn = async (s: PersistentAcpSession, text: string, opts: Record<string, unknown> = {}) =>
  (await s.send(text, { waitForComplete: true, ...opts })) as TurnResult;

// ─── What agents send, read on its own ──────────────────────────────────────

/** agy acp 1.5.19's session/new answer, trimmed. */
const AGY_NEW = {
  sessionId: 'agy-1',
  models: {
    currentModelId: 'gemini-4-neon-high',
    availableModels: [
      { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { modelId: 'gemini-3.8-flash-low', name: 'Gemini 3.8 Flash (Low)' },
    ],
  },
  modes: {
    currentModeId: 'default',
    availableModes: [
      { id: 'default', name: 'Default' },
      { id: 'accept-edits', name: 'Accept edits' },
      { id: 'plan', name: 'Plan' },
    ],
  },
  configOptions: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'gemini-4-neon',
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra' },
      ],
    },
  ],
};

/** cursor-agent acp 2026.11.22's model option: values with parameters, bare names. */
const CURSOR_OPTIONS = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'auto-smart[optimize_for=balanced]',
    options: [
      { value: 'auto-smart[optimize_for=balanced]', name: 'Auto Balance' },
      { value: 'gpt-5.4-mini[reasoning=medium]', name: 'gpt-5.4-mini' },
      { value: 'claude-opus-5-5[context=300k,effort=medium,fast=false]', name: 'claude-opus-5-5' },
    ],
  },
];

describe('what an ACP agent advertises', () => {
  it('maps a model to the config option, by value, by name, or by its id without parameters', () => {
    const agy = new AcpAgentState('agy-acp');
    agy.absorbSession(AGY_NEW);
    expect(agy.modelSetting('gemini-3.8-flash')).toEqual({
      method: 'session/set_config_option',
      configId: 'model',
      value: 'gemini-3.8-flash',
    });
    expect(agy.modelSetting('Gemini 3.8 Flash')).toMatchObject({ value: 'gemini-3.8-flash' });
    // An id only the unstable model list has goes through session/set_model.
    expect(agy.modelSetting('gemini-3.8-flash-low')).toEqual({
      method: 'session/set_model',
      modelId: 'gemini-3.8-flash-low',
    });

    const cursor = new AcpAgentState('cursor');
    cursor.absorbSession({ sessionId: 'c', configOptions: CURSOR_OPTIONS });
    expect(cursor.modelSetting('claude-opus-5-5')).toMatchObject({
      value: 'claude-opus-5-5[context=300k,effort=medium,fast=false]',
    });
    expect(cursor.currentModel()).toBe('auto-smart[optimize_for=balanced]');

    const opencode = new AcpAgentState('opencode');
    opencode.absorbSession({
      sessionId: 'o',
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'opencode/big-pickle',
          options: [
            { value: 'opencode/big-pickle', name: 'opencode/Big Pickle' },
            { value: 'opencode/beam-free', name: 'opencode/Beam Free' },
          ],
        },
      ],
    });
    expect(opencode.modelSetting('beam-free')).toMatchObject({ value: 'opencode/beam-free' });
  });

  it('refuses a model it does not offer, naming the ones it does, and says when it offers none', () => {
    const cursor = new AcpAgentState('cursor');
    cursor.absorbSession({ sessionId: 'c', configOptions: CURSOR_OPTIONS });
    expect(() => cursor.modelSetting('gpt-9')).toThrow(
      /offers no model 'gpt-9'; it offers auto-smart\[optimize_for=balanced\], gpt-5\.4-mini\[reasoning=medium\]/,
    );
    const bare = new AcpAgentState('kimi');
    bare.absorbSession({ sessionId: 'k' });
    expect(() => bare.modelSetting('x')).toThrow(/offers no model choice/);
    expect(bare.offersModels()).toBe(false);
  });

  it('says a model is ambiguous rather than pick one of two that match', () => {
    const s = new AcpAgentState('two');
    s.absorbSession({
      sessionId: 's',
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          currentValue: 'a/x',
          options: [
            { value: 'a/x', name: 'A x' },
            { value: 'b/x', name: 'B x' },
          ],
        },
      ],
    });
    expect(() => s.modelSetting('x')).toThrow(/ambiguous.*a\/x, b\/x/);
  });

  it('sets an effort through the thought-level option, found by category or by its usual id', () => {
    const agy = new AcpAgentState('agy-acp');
    agy.absorbSession(AGY_NEW);
    expect(agy.effortSetting('xhigh')).toEqual({
      method: 'session/set_config_option',
      configId: 'thought_level',
      value: 'xhigh',
    });
    // A level the agent does not offer clamps along clawo's ladder: max → xhigh, medium → low.
    expect(agy.effortSetting('max')).toMatchObject({ value: 'xhigh' });
    expect(agy.effortSetting('medium')).toMatchObject({ value: 'low' });
    expect(agy.effortSetting('minimal')).toMatchObject({ value: 'low' });
    expect(() => agy.effortSetting('turbo')).toThrow(/offers no thought level 'turbo'; it offers low, high, xhigh/);
    // grok names it reasoning_effort; with no category the id still finds it.
    const grok = new AcpAgentState('grok');
    grok.absorbSession({
      sessionId: 'g',
      configOptions: [
        {
          id: 'reasoning_effort',
          name: 'Reasoning Effort',
          type: 'select',
          currentValue: 'high',
          options: [{ value: 'low', name: 'Low' }],
        },
      ],
    });
    expect(grok.effortSetting('low')).toMatchObject({ configId: 'reasoning_effort' });
    const cursor = new AcpAgentState('cursor');
    cursor.absorbSession({ sessionId: 'c', configOptions: CURSOR_OPTIONS });
    // Cursor offers no thought level: the effort is not passed, nothing is refused.
    expect(cursor.effortSetting('high')).toBeUndefined();
  });

  it('reads modes from `modes`, else from a mode config option, and finds the plan mode by id or name', () => {
    const agy = new AcpAgentState('agy-acp');
    agy.absorbSession(AGY_NEW);
    expect(agy.modeSetting('Accept edits')).toEqual({ method: 'session/set_mode', modeId: 'accept-edits' });
    expect(agy.planMode()).toBe('plan');
    expect(() => agy.modeSetting('yolo')).toThrow(/offers no mode 'yolo'; its modes are default, accept-edits, plan/);

    const opencode = new AcpAgentState('opencode');
    opencode.absorbSession({
      sessionId: 'o',
      configOptions: [
        {
          id: 'mode',
          name: 'Session Mode',
          category: 'mode',
          type: 'select',
          currentValue: 'build',
          options: [
            { value: 'build', name: 'Build' },
            { value: 'planning', name: 'Plan' },
          ],
        },
      ],
    });
    expect(opencode.currentMode()).toBe('build');
    expect(opencode.planMode()).toBe('planning');
    expect(opencode.modeSetting('plan')).toEqual({
      method: 'session/set_config_option',
      configId: 'mode',
      value: 'planning',
    });
    const grok = new AcpAgentState('grok');
    grok.absorbSession({ sessionId: 'g' });
    expect(grok.modes()).toBeUndefined();
    expect(() => grok.turnSettings({ plan: true })).toThrow(/offers no plan mode/);
  });

  it('follows mode and option updates, and an answer with the whole option list', () => {
    const agy = new AcpAgentState('agy-acp');
    agy.absorbSession(AGY_NEW);
    expect(agy.absorbUpdate({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' })).toBe(true);
    expect(agy.currentMode()).toBe('plan');
    agy.applied(
      { method: 'session/set_config_option', configId: 'thought_level', value: 'low' },
      {
        configOptions: AGY_NEW.configOptions.map((o) => (o.id === 'thought_level' ? { ...o, currentValue: 'low' } : o)),
      },
    );
    expect(agy.currentEffort()).toBe('low');
    expect(agy.absorbUpdate({ sessionUpdate: 'agent_message_chunk' })).toBe(false);
  });

  it('puts back what a turn changed: a model set by id also puts back the thought level it moved', () => {
    const agy = new AcpAgentState('agy-acp');
    agy.absorbSession(AGY_NEW);
    const settings = agy.turnSettings({ model: 'gemini-3.8-flash-low', plan: true });
    expect(settings.apply).toEqual([
      { method: 'session/set_model', modelId: 'gemini-3.8-flash-low' },
      { method: 'session/set_mode', modeId: 'plan' },
    ]);
    expect(settings.restore.map((r) => [r.what, r.value])).toEqual([
      ['model', 'gemini-4-neon'],
      ['effort', 'high'],
      ['mode', 'default'],
    ]);
  });

  it('reads commands, stripping a leading slash and taking the input hint as the argument hint', () => {
    expect(
      acpCommands([
        { name: '/deep-research', description: 'Research', input: { hint: '<query>' } },
        { name: 'compact', description: 'Compact', input: null },
        { description: 'no name' },
      ]),
    ).toEqual([
      { name: 'deep-research', description: 'Research', source: 'builtin', args: '<query>', startsTurn: true },
      { name: 'compact', description: 'Compact', source: 'builtin', startsTurn: true },
    ]);
    expect(planEntries([{ content: 'a', status: 'completed', priority: 'high' }, { status: 'x' }])).toEqual([
      { content: 'a', status: 'completed', priority: 'high' },
    ]);
  });
});

// ─── Through a session, against the scripted agent ─────────────────────────

describe('acp engine commands', () => {
  it("lists the agent's commands, including a list sent before session/new answered, and clawo's mode", async () => {
    const s = await open({}, { FIXTURE_EARLY_COMMANDS: '1' });
    const list = await s.listCommands();
    expect(list.map((c) => c.name)).toEqual(['review', 'compact', 'mode']);
    expect(list[0]).toMatchObject({ args: '<target>', startsTurn: true });
    expect(list[2]).toMatchObject({ source: 'rpc', startsTurn: false });
    expect(s.commandStyle).toBe('text');
  });

  it('runs a command as the prompt `/name args`, a turn, and refuses a name the agent does not list', async () => {
    const s = await open();
    const out = await s.runCommand('review', 'HEAD~1');
    expect(out).toMatchObject({ name: 'review', ok: true, startedTurn: true });
    expect(out.text).toMatch(/^echo:\/review HEAD~1 /);
    expect(s.getStats().turns).toBe(1);
    await expect(s.runCommand('deploy')).rejects.toThrow(/there is no command \/deploy on ACP agent 'capable'/);
    expect(s.getStats().turns).toBe(1);
  });

  it('refuses commands on an agent that lists none', async () => {
    const s = await open({}, { FIXTURE_SHAPE: 'bare' });
    expect(await s.listCommands()).toEqual([]);
    await expect(s.runCommand('review')).rejects.toThrow(/lists no commands/);
  });

  it("refuses a turnCommand the agent's list lacks, and prefixes one it has", async () => {
    const s = await open();
    await s.listCommands();
    expect(s.applyTurnCommand('review', 'the diff')).toBe('/review the diff');
    expect(() => s.applyTurnCommand('boost', 'x')).toThrow(/no command \/boost .* turnCommand/);
  });

  it('finds a command given with arguments by its name, and keeps the arguments', async () => {
    const s = await open();
    await s.listCommands();
    expect(s.applyTurnCommand('review HEAD~1', 'the diff')).toBe('/review HEAD~1 the diff');
    expect(() => s.applyTurnCommand('boost hard', 'x')).toThrow(/no command \/boost .* turnCommand/);
  });

  it('puts the instructions of a new session in the arguments of a first message that is a command', async () => {
    const s = await open({ appendSystemPrompt: 'CHARTER' });
    await s.listCommands();
    const r = await turn(s, '/review the diff');
    expect(r.text).toMatch(/^echo:\/review CHARTER\n\n---\n\nthe diff /);
    // A path is not a command: the instructions lead it.
    const t = await open({ appendSystemPrompt: 'CHARTER' });
    await t.listCommands();
    expect((await turn(t, '/tmp/x is broken')).text).toMatch(/^echo:CHARTER\n\n---\n\n\/tmp\/x is broken/);
  });
});

describe('acp engine session modes', () => {
  it('starts in acpMode, by name, and refuses a mode the agent does not offer before the session runs', async () => {
    const s = await open({ acpMode: 'Plan' });
    expect(s.getStats().acpMode).toBe('plan');
    expect((await turn(s, 'hi')).text).toContain('mode=plan');
    await expect(open({ acpMode: 'yolo' })).rejects.toThrow(/offers no mode 'yolo'; its modes are default, plan, ask/);
    await expect(open({ acpMode: 'plan' }, { FIXTURE_SHAPE: 'bare' })).rejects.toThrow(/offers no session modes/);
  });

  it('runs a plan send in the plan mode and goes back after, also when the turn fails', async () => {
    const log = logFile();
    const s = await open({}, { FIXTURE_LOG: log });
    expect((await turn(s, 'hi', { plan: true })).text).toContain('mode=plan');
    expect(s.getStats().acpMode).toBe('default');
    await expect(turn(s, 'REFUSE', { plan: true })).rejects.toThrow(/stopped the turn: refusal/);
    expect(s.getStats().acpMode).toBe('default');
    expect(settingsLog(log).map((e) => e.modeId)).toEqual(['plan', 'default', 'plan', 'default']);
  });

  it('switches through the mode config option on an agent that has no `modes`', async () => {
    const log = logFile();
    const s = await open({}, { FIXTURE_SHAPE: 'mode-option', FIXTURE_LOG: log });
    expect((await turn(s, 'hi', { plan: true })).text).toContain('mode=plan');
    expect(s.getStats().acpMode).toBe('build');
    expect(settingsLog(log)).toEqual([
      { method: 'session/set_config_option', configId: 'mode', value: 'plan' },
      { method: 'session/set_config_option', configId: 'mode', value: 'build' },
    ]);
  });

  it('refuses a plan send on an agent with no plan mode, before any prompt', async () => {
    const s = await open({}, { FIXTURE_SHAPE: 'bare' });
    await expect(turn(s, 'hi', { plan: true })).rejects.toThrow(/offers no plan mode/);
    expect(s.getStats().turns).toBe(0);
  });

  it('keeps a mode the agent switched to itself in a turn that changed none', async () => {
    const s = await open();
    expect((await turn(s, 'SELF_MODE')).text).toContain('mode=ask');
    expect(s.getStats().acpMode).toBe('ask');
  });

  it('lists modes and switches with the mode command, without a turn', async () => {
    const s = await open();
    const list = await s.runCommand('mode');
    expect(list).toMatchObject({ ok: true, startedTurn: false, data: { current: 'default' } });
    expect(list.text).toContain('* default (Default)');
    const set = await s.runCommand('mode', 'ask');
    expect(set).toMatchObject({ ok: true, text: 'mode: ask', startedTurn: false });
    expect(s.getStats()).toMatchObject({ acpMode: 'ask', turns: 0 });
    await expect(s.runCommand('mode', 'yolo')).rejects.toThrow(/offers no mode 'yolo'/);
  });
});

describe('acp engine model and effort', () => {
  it('applies the session model and effort at start, refuses a model the agent does not offer, and clamps or skips an effort', async () => {
    const s = await open({ model: 'Beta', effort: 'low' });
    expect((await turn(s, 'hi')).text).toContain('model=beta effort=low');
    expect(s.getCost().model).toBe('beta');
    await expect(open({ model: 'omega' })).rejects.toThrow(/offers no model 'omega'; it offers alpha, beta/);
    // An effort above the agent's top level clamps to it; an agent with no thought level runs without one.
    expect((await turn(await open({ effort: 'max' }), 'hi')).text).toContain('effort=xhigh');
    await expect(open({ effort: 'high' }, { FIXTURE_SHAPE: 'bare' })).resolves.toBeDefined();
    await expect(open({ model: 'alpha' }, { FIXTURE_SHAPE: 'bare' })).rejects.toThrow(/offers no model choice/);
    // `auto` is the agent's own default: nothing to set.
    await expect(open({ effort: 'auto' }, { FIXTURE_SHAPE: 'bare' })).resolves.toBeDefined();
  });

  it('switches the model and effort in place', async () => {
    const s = await open();
    expect(await s.setModelLive('gamma')).toBe(true);
    expect(await s.setEffortLive('xhigh')).toBe(true);
    expect((await turn(s, 'hi')).text).toContain('model=gamma[context=1m,fast=false] effort=xhigh');
    await expect(s.setModelLive('omega')).rejects.toThrow(/offers no model 'omega'/);
    const m = await open({}, { FIXTURE_SHAPE: 'models-only' });
    expect(await m.setModelLive('beta-high')).toBe(true);
    expect(m.getCost().model).toBe('beta-high');
    // No thought level: the effort cannot be set in place (false), and nothing fails.
    expect(await m.setEffortLive('low')).toBe(false);
  });

  it('sets the session model and effort again on a new conversation (compaction opens one)', async () => {
    const s = await open({ model: 'Beta', effort: 'low' });
    await s.newConversation!();
    expect((await turn(s, 'hi')).text).toContain('model=beta effort=low');
  });

  it('runs one send on another model and effort, and puts both back after it', async () => {
    const log = logFile();
    const s = await open({}, { FIXTURE_LOG: log });
    expect(s.perSendModel).toBe(true);
    expect((await turn(s, 'hi', { model: 'beta', effort: 'medium' })).text).toContain('model=beta effort=medium');
    expect((await turn(s, 'again')).text).toContain('model=alpha effort=high');
    expect(settingsLog(log).map((e) => `${e.configId}=${e.value}`)).toEqual([
      'model=beta',
      'thought_level=medium',
      'model=alpha',
      'thought_level=high',
    ]);
    // Refused before a prompt is sent.
    await expect(turn(s, 'x', { model: 'omega' })).rejects.toThrow(/offers no model 'omega'/);
    expect(s.getStats().turns).toBe(2);
  });

  it('stops a send interrupted while its settings are applied, before its prompt is sent, and puts them back', async () => {
    const log = logFile();
    const s = await open({}, { FIXTURE_LOG: log });
    const running = turn(s, 'hi', { model: 'beta' });
    expect(s.interruptRun()).toBe(true);
    await expect(running).rejects.toThrow(/interrupted before its prompt was sent/);
    // Not a turn: no prompt reached the agent.
    expect(s.getStats().turns).toBe(0);
    expect(settingsLog(log).map((e) => `${e.configId}=${e.value}`)).toEqual(['model=beta', 'model=alpha']);
    expect(s.interruptRun()).toBe(false);
    expect((await turn(s, 'again')).text).toContain('model=alpha');
  });

  it('puts back the thought level a model id moved, on an agent whose ids carry one', async () => {
    const s = await open();
    expect((await turn(s, 'hi', { model: 'alpha-low' })).text).toContain('model=alpha effort=low');
    expect((await turn(s, 'again')).text).toContain('model=alpha effort=high');
  });

  it('keeps an effort switched while a send on its own effort runs, instead of putting the old one back', async () => {
    const s = await open();
    const running = turn(s, 'SLOW', { effort: 'low' });
    await new Promise((r) => setTimeout(r, 200));
    expect(await s.setEffortLive('xhigh')).toBe(true);
    await running;
    expect((await turn(s, 'after')).text).toContain('effort=xhigh');
  });
});

describe('acp engine plans', () => {
  it("puts the plan reported during a turn on that turn's result, and the latest one in status", async () => {
    const s = await open();
    const r = await turn(s, 'PLAN');
    expect(r.event.plan).toEqual([
      { content: 'one', priority: 'high', status: 'completed' },
      { content: 'two', priority: 'medium', status: 'in_progress' },
    ]);
    const next = await turn(s, 'no plan this time');
    expect(next.event.plan).toBeUndefined();
    expect(s.getStats().acpPlan).toHaveLength(2);
    const u = await turn(s, 'PLAN_UPDATE');
    expect(u.event.plan).toEqual([{ content: 'only', priority: 'low', status: 'pending' }]);
  });

  it("reads a plan from an extension's request, answering it as a client that does not implement it", async () => {
    registerAcpExtension('fixture-todos', {
      plans: {
        'fx/update_todos': (params) => ({
          entries: planEntries((params as { todos?: unknown }).todos),
        }),
      },
    });
    const s = await open({}, {}, 'fixture-todos');
    const r = await turn(s, 'TODOS');
    expect(r.text).toContain('todos=-32601');
    expect(r.event.plan).toEqual([{ id: 't1', content: 'write it', status: 'in_progress' }]);
  });
});

describe('acp extension plan documents', () => {
  it('adds the plan document the extension read to the reply of the turn that wrote it', async () => {
    registerAcpExtension('fixture-doc', {
      plans: {
        'fx/update_todos': (params) => ({
          entries: planEntries((params as { todos?: unknown }).todos),
          text: '# The plan\n\n1. write it',
        }),
      },
    });
    const s = await open({}, {}, 'fixture-doc');
    const r = await turn(s, 'TODOS SILENT');
    expect(r.text).toBe('# The plan\n\n1. write it');
    // After a reply of its own.
    expect((await turn(s, 'TODOS')).text).toMatch(/^echo:TODOS .*\n\n# The plan\n\n1\. write it$/);
    // And one that reported no plan does not take an earlier one.
    expect((await turn(s, 'SILENT')).text).toBe('');
  });
});

describe('acp extension environment', () => {
  it('starts the agent with the environment the extension made, and removes it once the process exits', async () => {
    let disposed = 0;
    registerAcpExtension('fixture-env', {
      environment: () => ({ env: { FIXTURE_OWN_ENV: 'mine' }, dispose: () => void disposed++ }),
    });
    const s = await open({}, {}, 'fixture-env');
    expect((await turn(s, 'ENV')).text).toContain('env=mine');
    s.stop();
    await new Promise((r) => setTimeout(r, 300));
    expect(disposed).toBe(1);
  });

  it('kills the agent and then removes its environment when this process exits without seeing the agent exit', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-acpcap-exit-'));
    const marker = path.join(dir, 'removed');
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const child = spawnSync(
      path.join(root, 'node_modules', '.bin', 'tsx'),
      [fileURLToPath(new URL('./fixtures/acp-exit-child.ts', import.meta.url)), dir, marker],
      { encoding: 'utf8', timeout: 30_000 },
    );
    const pid = Number(child.stdout.trim());
    expect(pid).toBeGreaterThan(0);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      expect(fs.readFileSync(marker, 'utf8')).toBe('removed');
      const until = Date.now() + 3000;
      while (alive() && Date.now() < until) spawnSync('sleep', ['0.1']);
      // The agent lingers after its client is gone: only the kill ends it.
      expect(alive()).toBe(false);
    } finally {
      if (alive()) process.kill(pid, 'SIGKILL');
    }
  }, 40_000);
});

// ─── Images in a prompt ─────────────────────────────────────────────────────

describe('images on an ACP agent', () => {
  const png = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-acpimg-'));
    const file = path.join(dir, 'shot.png');
    fs.writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    return file;
  };

  it('sends each image as an ACP image block in front of the text, when the agent takes images', async () => {
    const s = await open({}, { FIXTURE_IMAGES: '1' });
    expect(s.takesImages).toBe(true);
    const r = await turn(s, 'look', { images: [png()] });
    expect(r.text).toContain('echo:look');
    expect(r.text).toContain('images=image/png:8 first=true');
  });

  it('refuses images, sending nothing, when the agent declares no image prompts', async () => {
    const log = logFile();
    const s = await open({}, { FIXTURE_LOG: log });
    expect(s.takesImages).toBe(false);
    await expect(s.send('look', { waitForComplete: true, images: [png()] })).rejects.toThrow(
      /images are not supported on ACP agent capable/,
    );
    // The session is still usable, and the refused message never reached the agent.
    const r = await turn(s, 'after');
    expect(r.text).toContain('echo:after');
    expect(r.text).not.toContain('look');
  });
});
