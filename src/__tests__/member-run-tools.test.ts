/**
 * fanout_start, council_start and workflow_start take a member's `mode` and
 * `command` in their agent schemas, and hand them on to the run unchanged.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import plugin from '../index.js';
import { SessionManager } from '../session-manager.js';
import type { WorkflowSpec } from '../kernel/types.js';

interface RegisteredTool {
  name: string;
  parameters: Record<string, unknown>;
  execute: (toolCallId: string, params: Record<string, unknown>) => Promise<unknown>;
}

function tools(): RegisteredTool[] {
  const out: RegisteredTool[] = [];
  const fakeApi = {
    pluginConfig: {},
    logger: { info: () => {}, error: () => {}, warn: () => {} },
    registerTool: (def: RegisteredTool) => out.push(def),
    on: () => {},
    registerHttpRoute: () => {},
    registerService: () => {},
  };
  (plugin as unknown as { register: (api: unknown) => void }).register(fakeApi);
  return out;
}

type Schema = { type?: unknown; properties?: Record<string, Schema>; items?: Schema; description?: string };
const prop = (tool: RegisteredTool, ...keys: string[]): Schema | undefined => {
  let at: Schema | undefined = tool.parameters as Schema;
  for (const k of keys) at = k === '[]' ? at?.items : at?.properties?.[k];
  return at;
};

const saved = process.env.CLAWO_NO_EMBEDDED_SERVER;
afterEach(() => {
  vi.restoreAllMocks();
  if (saved === undefined) delete process.env.CLAWO_NO_EMBEDDED_SERVER;
  else process.env.CLAWO_NO_EMBEDDED_SERVER = saved;
});

describe("the orchestration tools' agents", () => {
  const all = tools();
  const tool = (name: string) => all.find((t) => t.name === name)!;

  it('declare mode (a verb or its options) and command', () => {
    for (const [name, at] of [
      ['fanout_start', ['agents', '[]']],
      ['council_start', ['agents', '[]']],
      ['workflow_start', ['agents', '[]']],
      ['workflow_start', ['reviewers', '[]']],
    ] as const) {
      const mode = prop(tool(name), ...at, 'mode');
      const command = prop(tool(name), ...at, 'command');
      expect(mode?.type, `${name} ${at.join('.')}.mode`).toEqual(['string', 'object']);
      expect(mode?.properties?.verb).toEqual({ type: 'string' });
      expect(command?.type, `${name} ${at.join('.')}.command`).toBe('string');
    }
    expect(prop(tool('fanout_start'), 'agents', '[]', 'command')?.description).toMatch(/goal agent/);
    expect(prop(tool('workflow_start'), 'spec')?.description).toMatch(/goal node[\s\S]*command/);
  });

  it('are handed on with their mode and command', async () => {
    process.env.CLAWO_NO_EMBEDDED_SERVER = '1';
    const projectDir = fs.realpathSync(os.tmpdir());
    const fanout = vi
      .spyOn(SessionManager.prototype, 'fanoutStart')
      .mockResolvedValue({ id: 'f', status: 'running', results: [] } as never);
    await tool('fanout_start').execute('t', {
      task: 'review it',
      projectDir,
      agents: [
        { name: 'a', engine: 'agy', mode: 'boost' },
        { name: 'b', engine: 'cursor', command: '/best-of-n' },
      ],
    });
    expect(fanout.mock.calls[0][0].agents).toEqual([
      expect.objectContaining({ name: 'a', mode: 'boost' }),
      expect.objectContaining({ name: 'b', command: '/best-of-n' }),
    ]);

    const council = vi
      .spyOn(SessionManager.prototype, 'councilStart')
      .mockResolvedValue({ id: 'c', status: 'running' } as never);
    await tool('council_start').execute('t', {
      task: 'decide on the storage layer for the cache',
      projectDir,
      agents: [{ name: 's', emoji: 'x', persona: 'p', engine: 'agy', mode: { verb: 'review', level: 'high' } }],
    });
    expect(JSON.stringify(council.mock.calls[0])).toContain('"mode":{"verb":"review","level":"high"}');

    const workflow = vi
      .spyOn(SessionManager.prototype, 'workflowStart')
      .mockResolvedValue({ runId: 'r', state: 'running', nodes: {} } as never);
    await tool('workflow_start').execute('t', {
      template: 'fanout',
      task: 'review it',
      cwd: projectDir,
      agents: [{ name: 'a', engine: 'agy', command: '/teamwork' }],
    });
    const spec = workflow.mock.calls[0][0] as WorkflowSpec;
    const node = spec.nodes.find((n) => n.kind === 'fanout');
    expect(node?.kind === 'fanout' && node.agents[0]).toMatchObject({ name: 'a', command: '/teamwork' });
  });
});
