/**
 * A fan-out writes every agent's output, and the synthesis, to the run
 * directory, and its results name the files: an MCP client may cut a large
 * tool result, so a caller reads long reports from there whole.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunKernel } from '../../kernel/engine.js';
import { registerDefaultExecutors } from '../../kernel/nodes/index.js';
import { fanoutWorkflow } from '../../kernel/templates/index.js';
import { runDir } from '../../kernel/store.js';
import { fanoutNodeId, toFanoutSession } from '../../kernel/projections.js';

describe('fan-out output files', () => {
  it('writes outputs/<agent>.md and outputs/synthesis.md, failures included, and names them in the results', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-fanout-out-'));
    const report = `# Review\n\n${'A finding with detail. '.repeat(4000)}`;
    const manager = {
      async startSession(config: { name?: string }) {
        return { name: config.name } as never;
      },
      async sendMessage(name: string, _message: string, options: { onChunk?: (t: string) => void } = {}) {
        if (name.endsWith('-slow')) {
          options.onChunk?.('half a report');
          throw new Error('Timeout waiting for Grok response');
        }
        if (name.includes('synth')) {
          return {
            output: 'merged view\n\n<new-forum-post title="DONE: merged">all three agree</new-forum-post>',
            events: [],
          } as never;
        }
        if (name.endsWith('-agy')) {
          return {
            output: 'short <new-forum-post title="FINDING: a.ts:3">off by one</new-forum-post>',
            events: [],
          } as never;
        }
        return { output: name.endsWith('-codex') ? report : 'short', events: [] } as never;
      },
      async stopSession() {},
    };
    const kernel = registerDefaultExecutors(new RunKernel({ manager: manager as never, nodeTimeoutMs: 20_000 }));
    const run = await kernel.start({
      name: 'review',
      cwd: tmp,
      nodes: [
        {
          // `main`: the node id fanout_start's single-node workflow uses, which fanout_status reads.
          id: 'main',
          kind: 'fanout',
          prompt: 'review it',
          synthesize: true,
          agents: [
            { name: 'codex', engine: 'codex', sandboxMode: 'read-only' },
            { name: 'agy', engine: 'agy', model: 'gemini-4-neon-high' },
            { name: 'slow', engine: 'grok' },
          ],
        } as never,
      ],
    });
    const done = await kernel.wait(run.runId);
    try {
      const fan = toFanoutSession(done!);
      const dir = path.join(runDir(run.runId), 'outputs');
      const byName = Object.fromEntries(fan.results.map((r) => [r.agent, r]));
      expect(byName.codex.outputFile).toBe(path.join(dir, 'codex.md'));
      // Whole, however long.
      expect(fs.readFileSync(byName.codex.outputFile!, 'utf8')).toBe(report);
      // A forum block an agent wrote in its answer, posted to the forum, reads as text in the result and the file.
      expect(byName.agy.output).toBe('short **FINDING: a.ts:3**\n\noff by one');
      expect(fs.readFileSync(byName.agy.outputFile!, 'utf8')).toBe(byName.agy.output);
      // A timed-out agent's file says so, and holds what it had written.
      expect(byName.slow).toMatchObject({ ok: false, timedOut: true, output: 'half a report' });
      const slow = fs.readFileSync(byName.slow.outputFile!, 'utf8');
      expect(slow).toMatch(/^<!-- failed: timed out after 30 min/);
      expect(slow).toContain('half a report');
      expect(fan.synthesisFile).toBe(path.join(dir, 'synthesis.md'));
      expect(fan.synthesis).toBe('merged view\n\n**DONE: merged**\n\nall three agree');
      expect(fs.readFileSync(fan.synthesisFile!, 'utf8')).toBe(fan.synthesis);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('has the results of a run of the fanout template, whose node is not called main', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-fanout-tpl-'));
    const manager = {
      startSession: async (config: { name?: string }) => ({ name: config.name }) as never,
      sendMessage: async (name: string) => {
        if (name.includes('synth')) throw new Error('refused');
        return { output: 'an answer', events: [] } as never;
      },
      async stopSession() {},
    };
    const kernel = registerDefaultExecutors(new RunKernel({ manager: manager as never, nodeTimeoutMs: 20_000 }));
    try {
      const agents = ['claude', 'codex'].map((name) => ({ name, engine: name })) as never;
      const run = await kernel.start(fanoutWorkflow({ task: 'look', cwd: tmp, agents, synthesize: true }));
      const done = (await kernel.wait(run.runId))!;
      expect(fanoutNodeId(done)).toBe('fanout');
      const fan = toFanoutSession(done);
      expect(fan).toMatchObject({ status: 'done', task: 'look', agentCount: 2 });
      expect(fan.results.map((r) => r.output)).toEqual(['an answer', 'an answer']);
      expect(fan.synthesisError).toContain('refused');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps the files of each fan-out of a workflow with more than one apart', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-fanout-two-'));
    const manager = {
      async startSession(config: { name?: string }) {
        return { name: config.name } as never;
      },
      async sendMessage(name: string) {
        const what = name.includes('synth') ? 'merged' : 'report';
        return { output: `${name.includes('-triage-') ? 'triage' : 'review'} ${what}`, events: [] } as never;
      },
      async stopSession() {},
    };
    const kernel = registerDefaultExecutors(new RunKernel({ manager: manager as never, nodeTimeoutMs: 20_000 }));
    const fan = (id: string) =>
      ({
        id,
        kind: 'fanout',
        prompt: 'look',
        synthesize: true,
        agents: ['claude', 'codex'].map((name) => ({ name, engine: name })),
      }) as never;
    try {
      const run = await kernel.start({ name: 'two', cwd: tmp, nodes: [fan('triage'), fan('review')] });
      const done = (await kernel.wait(run.runId))!;
      for (const id of ['triage', 'review']) {
        const data = done.nodes[id].data as {
          results: Array<{ agent: string; outputFile: string }>;
          synthesisFile: string;
        };
        const dir = path.join(runDir(run.runId), 'outputs', id);
        expect(data.results.map((r) => r.outputFile)).toEqual([
          path.join(dir, 'claude.md'),
          path.join(dir, 'codex.md'),
        ]);
        for (const r of data.results) expect(fs.readFileSync(r.outputFile, 'utf8')).toBe(`${id} report`);
        expect(fs.readFileSync(data.synthesisFile, 'utf8')).toMatch(new RegExp(`^${id} `));
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('names the agents that failed and why in the error of the node and the run', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-fanout-err-'));
    const manager = {
      async startSession(config: { name?: string }) {
        if (config.name?.endsWith('-a1')) throw new Error('spawn grok ENOENT');
        return { name: config.name } as never;
      },
      async sendMessage() {
        throw new Error(`at capacity\n${'x'.repeat(1000)}`);
      },
      async stopSession() {},
    };
    const kernel = registerDefaultExecutors(new RunKernel({ manager: manager as never, nodeTimeoutMs: 20_000 }));
    try {
      const run = await kernel.start({
        name: 'review',
        cwd: tmp,
        nodes: [
          {
            id: 'triage',
            kind: 'fanout',
            prompt: 'review it',
            agents: ['a1', 'a2', 'a3', 'a4', 'a5'].map((name) => ({ name, engine: 'grok' })),
          } as never,
        ],
      });
      const done = (await kernel.wait(run.runId))!;
      expect(done.error).toMatch(
        /^node 'triage' failed: 5\/5 agent\(s\) failed: a1: spawn grok ENOENT; a2: at capacity x/,
      );
      expect(done.error).toMatch(/; \+2 more$/);
      expect(done.error!.length).toBeLessThan(700);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
