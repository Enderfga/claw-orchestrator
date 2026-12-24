/**
 * `workflow_start` starts the mode templates by name (`mode-boost`, …): the
 * engines from `modeOptions`, else from `agents`, else the configured default,
 * and the template's numbers, budget, contract and worktree from the call.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import plugin from '../index.js';
import { SessionManager } from '../session-manager.js';
import { defaultEngine } from '../clawo-config.js';
import { MODE_TEMPLATE_NAMES } from '../kernel/templates/index.js';
import type { AgentNode, FanoutNode, WorkflowSpec } from '../kernel/types.js';

interface RegisteredTool {
  name: string;
  parameters: { properties: Record<string, { enum?: string[]; properties?: Record<string, unknown> }> };
  execute: (toolCallId: string, params: Record<string, unknown>) => Promise<unknown>;
}

function register(): { tool: RegisteredTool; stop: () => void } {
  const tools: RegisteredTool[] = [];
  const services: Array<{ stop: () => void }> = [];
  const fakeApi = {
    pluginConfig: {},
    logger: { info: () => {}, error: () => {}, warn: () => {} },
    registerTool: (def: RegisteredTool) => void tools.push(def),
    on: () => {},
    registerHttpRoute: () => {},
    registerService: (def: { stop: () => void }) => void services.push(def),
  };
  (plugin as unknown as { register: (api: unknown) => void }).register(fakeApi);
  return { tool: tools.find((t) => t.name === 'workflow_start')!, stop: () => services[0]?.stop() };
}

const previousNoServer = process.env.CLAWO_NO_EMBEDDED_SERVER;
afterEach(() => {
  vi.restoreAllMocks();
  if (previousNoServer === undefined) delete process.env.CLAWO_NO_EMBEDDED_SERVER;
  else process.env.CLAWO_NO_EMBEDDED_SERVER = previousNoServer;
});

/** The spec `workflow_start` builds for these arguments, and what it was started with. */
async function startFor(args: Record<string, unknown>): Promise<{ spec: WorkflowSpec; opts: Record<string, unknown> }> {
  process.env.CLAWO_NO_EMBEDDED_SERVER = '1';
  const start = vi
    .spyOn(SessionManager.prototype, 'workflowStart')
    .mockResolvedValue({ runId: 'r', workflow: 'w', state: 'pending', nodes: {} } as never);
  const { tool, stop } = register();
  try {
    await tool.execute('t', args);
    const [spec, opts] = start.mock.lastCall!;
    return { spec: spec as WorkflowSpec, opts: opts as Record<string, unknown> };
  } finally {
    stop();
  }
}

const node = <T>(spec: WorkflowSpec, id: string) => spec.nodes.find((n) => n.id === id) as T;

describe('workflow_start with a mode template', () => {
  it('lists the mode templates and their options', () => {
    const { tool, stop } = register();
    try {
      for (const name of MODE_TEMPLATE_NAMES) expect(tool.parameters.properties.template.enum).toContain(name);
      expect(Object.keys(tool.parameters.properties.modeOptions.properties ?? {}).sort()).toEqual([
        'engines',
        'judges',
        'n',
        'readOnly',
        'rounds',
        'timeoutMinutes',
      ]);
    } finally {
      stop();
    }
  });

  it("builds the template from modeOptions: the engines in turn, and the template's numbers", async () => {
    const { spec } = await startFor({
      template: 'mode-review',
      task: 'review the parser',
      cwd: process.cwd(),
      modeOptions: { engines: ['codex', 'claude:opus'], n: 2, judges: 1, timeoutMinutes: 7 },
    });
    expect(spec.name).toBe('mode-review');
    expect(spec.nodes.map((n) => n.id)).toEqual(['review', 'refute-1', 'report']);
    expect(node<FanoutNode>(spec, 'review').agents.map((a) => [a.engine, a.model])).toEqual([
      ['codex', undefined],
      ['claude', 'opus'],
    ]);
    expect(node<FanoutNode>(spec, 'review').timeoutMs).toBe(7 * 60_000);
  });

  it("takes the agents' engines when modeOptions names none, with the budget, contract and worktree of the call", async () => {
    const contract = { checks: [{ spec: { type: 'command', cmd: 'npm', args: ['test'] }, required: true }] };
    const { spec, opts } = await startFor({
      template: 'mode-boost',
      task: 'fix the parser',
      cwd: process.cwd(),
      agents: [
        { name: 'a', engine: 'codex', model: 'gpt-5.5' },
        { name: 'b', engine: 'acp', acpAgent: 'kimi-code' },
      ],
      modeOptions: { rounds: 1 },
      isolation: 'worktree',
      maxBudgetUsd: 3,
      contract,
    });
    expect(spec.nodes.map((n) => n.id)).toEqual(['implement', 'improve-1', 'verify', 'check', 'gate', 'report']);
    expect(node<AgentNode>(spec, 'implement')).toMatchObject({ engine: 'codex', model: 'gpt-5.5' });
    expect(node<AgentNode>(spec, 'improve-1')).toMatchObject({ engine: 'acp', acpAgent: 'kimi-code' });
    expect(spec).toMatchObject({ isolation: 'worktree', maxBudgetUsd: 3, contract });
    expect(opts.contract).toEqual(contract);
  });

  it('runs every role on the configured default engine when no engine is named', async () => {
    const { spec } = await startFor({ template: 'mode-deep-research', task: 'what changed in X?', cwd: process.cwd() });
    const engines = new Set(spec.nodes.filter((n) => n.kind === 'agent').map((n) => (n as AgentNode).engine));
    expect([...engines]).toEqual([defaultEngine()]);
  });
});

describe('workflow_start template names and budget', () => {
  it('refuses a template it does not know, naming the ones it does', async () => {
    for (const template of ['review', 'mode_review', 'mode-goal']) {
      await expect(startFor({ template, task: 'review the parser' })).rejects.toThrow(
        /unknown template .*solve.*mode-review/i,
      );
    }
    expect((await startFor({ task: 'fix the parser' })).spec.name).toBe('solve');
  });

  it("caps a council run at maxBudgetUsd, as the other templates' runs", async () => {
    for (const template of ['solve', 'council', 'fanout', 'goal', 'mode-review']) {
      const { spec } = await startFor({ template, task: 't', agents: [{ name: 'a' }, { name: 'b' }], maxBudgetUsd: 5 });
      expect(spec.maxBudgetUsd, template).toBe(5);
    }
  });
});
