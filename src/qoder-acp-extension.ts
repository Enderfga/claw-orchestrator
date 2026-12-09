/**
 * Qoder CLI's ACP extension, as the `acp` engine reads it (the `qoder` preset,
 * `qodercli --acp`). Measured on 1.1.108:
 *
 *  - `/deep-research <question>` runs a dynamic workflow in the background. The
 *    prompt's `Workflow` tool call answers `Workflow launched in background.
 *    Task ID: <id>` with the run's `Transcript dir: <dir>`, and the turn ends
 *    within seconds. The run's workers ask permission as they go, between
 *    prompts. When it is over the run writes `<dir>/output.json` (`status`, the
 *    structured `result`, its agents and tool calls), and the agent then writes
 *    a summary of its own in a turn it starts itself, which ends with no signal
 *    a client can read. So the run is read from that file (`fromTool`), and its
 *    report is rendered from the result there.
 *  - `/batch <change>` splits the change among worker agents in git worktrees of
 *    their own and merges their branches back. Told to, it finishes its workers
 *    inside the turn (measured on three runs of twelve files, three workers
 *    each); without that it ends the turn while they go on.
 *  - It reports no usage over ACP: its turns spend Qoder credits.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import type { NativeModes } from './modes.js';
import { registerAcpExtension, type AcpExtension, type AcpFileRun } from './persistent-acp-session.js';

/** How long a workflow run counts without reporting back, as grok's deep research does. */
const QODER_RUN_TIMEOUT_MS = 45 * 60_000;

/** What `/batch` is told after the task, so the turn ends with the workers merged. */
export const QODER_BATCH_INSTRUCTION =
  'Wait for every worker to finish, then merge their branches and verify, all before you end this reply.';

export const QODER_ACP_NATIVE_MODES: NativeModes = {
  'deep-research': {
    command: 'deep-research',
    completes: 'background',
    readOnlyOk: false,
    verified: true,
    spendAtEnd: true,
    note: 'a background workflow, read from the output.json it writes; measured end to end on 1.1.108',
  },
  swarm: {
    command: 'batch',
    instruction: QODER_BATCH_INSTRUCTION,
    completes: 'turn',
    readOnlyOk: false,
    verified: true,
    note: 'workers in git worktrees of their own, merged back inside the turn when told to; measured on 1.1.108',
  },
};

const LAUNCHED_RE = /Workflow launched in background\.\s*Task ID:\s*(\S+)[\s\S]*?Transcript dir:\s*([^\n]+)/;

/** A workflow run a finished `Workflow` call launched: its id and the directory it writes its output to. */
export function qoderWorkflowLaunch(output: string): { id: string; dir: string } | undefined {
  const m = LAUNCHED_RE.exec(output);
  if (!m) return undefined;
  const dir = m[2].trim();
  return path.isAbsolute(dir) ? { id: m[1], dir } : undefined;
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** The statuses a run's `output.json` ends with that are not a success. */
const FAILED = new Set(['failed', 'error', 'cancelled', 'canceled', 'killed', 'timeout', 'timed_out']);

/**
 * A run's `output.json`, once it is over: its outcome and its report. A deep
 * research result (`summary`, `findings`, `sources`, …) is rendered as text;
 * any other result is given as it is. Undefined while the run goes on.
 */
export function qoderWorkflowOutcome(output: unknown): { ok: boolean; report: string } | undefined {
  const o = record(output);
  const status = str(o?.status).toLowerCase();
  if (!o || !status || (status !== 'completed' && !FAILED.has(status))) return undefined;
  const ok = status === 'completed';
  const parts: string[] = [];
  const result = o.result;
  const r = record(result);
  if (r && (r.summary !== undefined || r.findings !== undefined)) parts.push(...deepResearchReport(r));
  else if (typeof result === 'string' && result.trim()) parts.push(result.trim());
  else if (result !== undefined && result !== null) parts.push(JSON.stringify(result, null, 2));
  const failures = list(o.failures).map((f) => (typeof f === 'string' ? f : JSON.stringify(f)));
  if (failures.length) parts.push(`Failures:\n${failures.map((f) => `- ${f}`).join('\n')}`);
  const name = str(o.workflowName) || 'workflow';
  const stats = [
    typeof o.agentCount === 'number' ? `${o.agentCount} agents` : '',
    typeof o.totalToolCalls === 'number' ? `${o.totalToolCalls} tool calls` : '',
    typeof o.durationMs === 'number' ? `${Math.round(o.durationMs / 1000)} s` : '',
  ].filter(Boolean);
  parts.push(
    `Qoder ${name} run ${str(o.runId) || str(o.taskId)} ${status}${stats.length ? `: ${stats.join(', ')}` : ''}.`,
  );
  return { ok, report: parts.join('\n\n') };
}

function deepResearchReport(r: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (str(r.summary)) out.push(str(r.summary));
  const findings = list(r.findings).map(record).filter(Boolean) as Record<string, unknown>[];
  if (findings.length) {
    out.push(
      'Findings:\n' +
        findings
          .map((f, i) => {
            const conf = str(f.confidence);
            const sources = list(f.sources).map(str).filter(Boolean);
            return (
              `${i + 1}. ${str(f.claim)}${conf ? ` (${conf} confidence)` : ''}` +
              (sources.length ? `\n   Sources: ${sources.join(', ')}` : '')
            );
          })
          .join('\n'),
    );
  }
  if (str(r.caveats)) out.push(`Caveats: ${str(r.caveats)}`);
  const claims = (key: string, title: string): void => {
    const items = list(r[key])
      .map((x) => str(record(x)?.claim) || str(x))
      .filter(Boolean);
    if (items.length) out.push(`${title}:\n${items.map((c) => `- ${c}`).join('\n')}`);
  };
  claims('refuted', 'Refuted');
  claims('unverified', 'Unverified');
  claims('openQuestions', 'Open questions');
  const sources = list(r.sources)
    .map((s) => {
      const rec = record(s);
      const url = str(rec?.url) || str(s);
      return url ? `- ${url}${str(rec?.quality) ? ` (${str(rec?.quality)})` : ''}` : '';
    })
    .filter(Boolean);
  if (sources.length) out.push(`Sources:\n${sources.join('\n')}`);
  return out;
}

/** The run a finished tool call launched, read from the `output.json` it writes in its directory. */
export function qoderFileRun(output: string): AcpFileRun | undefined {
  const launch = qoderWorkflowLaunch(output);
  if (!launch) return undefined;
  return {
    id: launch.id,
    name: `workflow ${launch.id}`,
    timeoutMs: QODER_RUN_TIMEOUT_MS,
    read: () => {
      let raw: string;
      try {
        raw = fs.readFileSync(path.join(launch.dir, 'output.json'), 'utf8');
      } catch {
        return undefined;
      }
      try {
        return qoderWorkflowOutcome(JSON.parse(raw));
      } catch {
        // Not whole yet: read again next time.
        return undefined;
      }
    },
  };
}

export const qoderAcpExtension: AcpExtension = {
  background: {
    // Its runs are found by the tool call that launches them, not by its reply.
    launched: () => [],
    reports: () => undefined,
    fromTool: qoderFileRun,
  },
  nativeModes: QODER_ACP_NATIVE_MODES,
};

registerAcpExtension('qoder', qoderAcpExtension);
