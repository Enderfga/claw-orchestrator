/**
 * Qoder's ACP extension: the workflow run a `Workflow` tool call launches, read
 * from the `output.json` it writes. The shapes are Qoder CLI 1.1.108's, measured
 * on a `/deep-research` run.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { qoderFileRun, qoderWorkflowLaunch, qoderWorkflowOutcome } from '../qoder-acp-extension.js';

const launchText = (dir: string) =>
  'Workflow launched in background. Task ID: wf-72c82346-dde\n' +
  'Summary: Deep research harness — fan-out web searches, fetch sources, adversarially verify claims.\n' +
  `Transcript dir: ${dir}\n` +
  'Script file: /tmp/script.js';

const DEEP_RESEARCH_OUTPUT = {
  runId: 'wf_c4c5ad7d-6fd',
  taskId: 'wf-72c82346-dde',
  workflowName: 'deep-research',
  status: 'completed',
  result: {
    question: 'Which Node.js line is Active LTS?',
    summary: 'Node.js 26.x is the Active LTS line until 2027-10-20.',
    findings: [
      {
        claim: 'Node.js 26.x entered Active LTS on 2026-10-28.',
        confidence: 'high',
        sources: ['https://github.com/nodejs/Release', 'https://nodejs.org/en/blog/release/v26.13.0'],
        evidence: 'schedule.json',
      },
    ],
    caveats: 'Dates are subject to change.',
    openQuestions: ['Will the dates slip?'],
    refuted: [{ claim: 'EOL is in 2028.' }],
    unverified: [],
    sources: [{ url: 'https://endoflife.date/nodejs', quality: 'tracker' }],
  },
  failures: [],
  agentCount: 95,
  totalToolCalls: 481,
  durationMs: 339366,
};

describe("Qoder's workflow runs", () => {
  it('reads the run a Workflow call launched: its task id and the directory it writes to', () => {
    expect(qoderWorkflowLaunch(launchText('/tmp/runs/wf_1'))).toEqual({ id: 'wf-72c82346-dde', dir: '/tmp/runs/wf_1' });
    expect(qoderWorkflowLaunch('Workflow launched in background. Task ID: x\nTranscript dir: relative/dir')).toBe(
      undefined,
    );
    expect(qoderWorkflowLaunch('Edited 3 files')).toBeUndefined();
  });

  it("renders a finished deep research run's result as its report", () => {
    const out = qoderWorkflowOutcome(DEEP_RESEARCH_OUTPUT)!;
    expect(out.ok).toBe(true);
    expect(out.report).toContain('Node.js 26.x is the Active LTS line until 2027-10-20.');
    expect(out.report).toContain('1. Node.js 26.x entered Active LTS on 2026-10-28. (high confidence)');
    expect(out.report).toContain(
      'Sources: https://github.com/nodejs/Release, https://nodejs.org/en/blog/release/v26.13.0',
    );
    expect(out.report).toContain('Caveats: Dates are subject to change.');
    expect(out.report).toContain('Refuted:\n- EOL is in 2028.');
    expect(out.report).toContain('Open questions:\n- Will the dates slip?');
    expect(out.report).toContain('- https://endoflife.date/nodejs (tracker)');
    expect(out.report).toContain(
      'Qoder deep-research run wf_c4c5ad7d-6fd completed: 95 agents, 481 tool calls, 339 s.',
    );
    expect(out.report).not.toContain('Unverified');
  });

  it('is not over while the run goes on; a failed run is over, with its failures', () => {
    expect(qoderWorkflowOutcome({ ...DEEP_RESEARCH_OUTPUT, status: 'running' })).toBeUndefined();
    expect(qoderWorkflowOutcome({ runId: 'r' })).toBeUndefined();
    const failed = qoderWorkflowOutcome({ runId: 'r', status: 'failed', failures: ['agent 3 timed out'] })!;
    expect(failed.ok).toBe(false);
    expect(failed.report).toContain('Failures:\n- agent 3 timed out');
    expect(qoderWorkflowOutcome({ runId: 'r', status: 'completed', result: 'plain text' })!.report).toMatch(
      /^plain text\n\nQoder workflow run r completed\.$/,
    );
  });

  it("reads the run's output.json: nothing until it is there and whole", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-qoder-run-'));
    const run = qoderFileRun(launchText(dir))!;
    expect(run).toMatchObject({ id: 'wf-72c82346-dde', timeoutMs: 45 * 60_000 });
    expect(run.read()).toBeUndefined();
    fs.writeFileSync(path.join(dir, 'output.json'), '{"status": "comp');
    expect(run.read()).toBeUndefined();
    fs.writeFileSync(path.join(dir, 'output.json'), JSON.stringify(DEEP_RESEARCH_OUTPUT));
    expect(run.read()).toMatchObject({ ok: true });
    expect(qoderFileRun('no launch here')).toBeUndefined();
  });
});
