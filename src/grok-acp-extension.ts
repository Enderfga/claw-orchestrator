/**
 * Grok Build's ACP extensions, as the `acp` engine reads them (the `grok`
 * preset, `grok agent stdio`).
 *
 * The long-lived ACP route is where grok's background features finish: a
 * `/deep-research` or `/workflow` run reports back, and a `/loop` job fires, as
 * a turn grok starts itself. Measured on 1.0.92:
 *
 *  - every turn ends with `_x.ai/session_notification`, `update.sessionUpdate:
 *    'turn_completed'`, carrying `prompt_id`, `stop_reason`, the turn's own
 *    usage (`inputTokens` with the cached reads in it, `costUsdTicks` at 1e10
 *    per dollar) and, when it failed, `error`. A finished deep-research run's
 *    turn had `prompt_id: 'workflow-completed-<run>-<rev>'`;
 *  - the prompt response carries no standard `usage`, only `_meta.usage`, so
 *    without this the route would bill nothing;
 *  - subagents' sessions report their own turns under their own session ids.
 *
 * The unified Grok CLI (2.0.13), which also answers `cursor-agent acp` once the
 * Cursor CLI has switched to it, sends the same `turn_completed` with each
 * model's usage (`modelUsage`) and no `costUsdTicks`; the `cursor` preset reads it
 * too.
 *
 * A launch's reply says whether grok started a run (`grokStartedRuns`) but not its
 * id; grok names a run's id (`wf_…`) in the `workflow_updated` session updates it
 * sends while the run goes on, and again in the prompt id of the turn that
 * reports it. On 2.0.13 (measured, a `/deep-research` run): that prompt id is
 * `task-completed-execute-<run>-<n>#<uuid>`; the turn opens with the run's notice
 * as the user's message, which names the file the whole report is in
 * (`output_path`), and the agent's reply only points at it; and the run's workers
 * report no usage on the stream (`response_completed` and `workflow_updated`
 * carry zeros) — grok's record of the session (`grok usage <id>`) counts them in
 * the turn that launched the run, so a cap sees their spend only once the run
 * reports back.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { execEngine } from './engine-spawn.js';
import { grokGeneratedMedia, grokRegistryCost } from './grok-cli.js';
import { grokStartedRuns } from './grok-commands.js';
import type { NativeModes } from './modes.js';
import { registerAcpExtension, type AcpExtension, type AcpTurnEnd } from './persistent-acp-session.js';

/**
 * The modes grok's ACP route runs itself: `/deep-research <query>` and
 * `/workflow <name>` launch a run that reports back as a turn grok starts
 * (`background`). A `/deep-research` run was measured end to end on 2.0.13:
 * launch, report, the report's file and the record of its spend.
 */
export const GROK_ACP_NATIVE_MODES: NativeModes = {
  'deep-research': {
    command: 'deep-research',
    completes: 'background',
    readOnlyOk: false,
    verified: true,
    spendAtEnd: true,
    note: 'measured end to end on 2.0.13; its workers spend is seen when it reports back',
  },
  workflow: {
    command: 'workflow',
    completes: 'background',
    readOnlyOk: false,
    verified: false,
    spendAtEnd: true,
    note: 'a saved workflow by name; not measured end to end',
  },
};

interface GrokAcpUsage {
  inputTokens?: unknown;
  outputTokens?: unknown;
  cachedReadTokens?: unknown;
  costUsdTicks?: unknown;
  /** Each model's share (2.0.13), in the same shape; what the turn is priced from when no ticks come. */
  modelUsage?: unknown;
}

interface GrokSessionNotification {
  sessionId?: unknown;
  update?: {
    sessionUpdate?: unknown;
    prompt_id?: unknown;
    stop_reason?: unknown;
    usage?: GrokAcpUsage;
    error?: { message?: unknown; data?: unknown };
  };
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** A `turn_completed` session notification as a turn end; undefined for any other notification. */
export function grokTurnEnd(params: unknown): AcpTurnEnd | undefined {
  const p = params as GrokSessionNotification | undefined;
  const update = p?.update;
  if (update?.sessionUpdate !== 'turn_completed' || typeof p?.sessionId !== 'string') return undefined;
  const u = update.usage;
  // The unified Grok CLI on a Cursor account reports no cost (2.0.13): the turn
  // is priced from its models' tokens, as the grok engine prices it.
  const ticks = num(u?.costUsdTicks);
  const priced = ticks !== undefined ? ticks / 1e10 : grokRegistryCost(u?.modelUsage);
  const usage =
    u && (num(u.inputTokens) !== undefined || num(u.outputTokens) !== undefined)
      ? {
          inputTokens: num(u.inputTokens) ?? 0,
          outputTokens: num(u.outputTokens) ?? 0,
          cachedReadTokens: num(u.cachedReadTokens) ?? 0,
          ...(priced !== undefined ? { costUsd: priced } : {}),
        }
      : undefined;
  const data = update.error?.data;
  const message = update.error?.message;
  const error = typeof data === 'string' && data ? data : typeof message === 'string' && message ? message : undefined;
  return {
    sessionId: p.sessionId,
    ...(typeof update.prompt_id === 'string' && update.prompt_id ? { promptId: update.prompt_id } : {}),
    ...(typeof update.stop_reason === 'string' ? { stopReason: update.stop_reason } : {}),
    ...(error ? { error } : {}),
    ...(usage ? { usage } : {}),
  };
}

/**
 * The workflow run a turn reports finished: grok runs it as the prompt
 * `workflow-completed-<run>-<rev>` (1.0.92), or as the prompt that tells of its
 * finished task, `task-completed-execute-<run>-<n>#<uuid>` (2.0.13). Undefined
 * for any other turn.
 */
export function grokReportedRun(end: AcpTurnEnd): string | undefined {
  const id = end.promptId ?? '';
  const task = /^task-completed-execute-(wf_[A-Za-z0-9]+)-\d+(?:#.*)?$/.exec(id);
  if (task) return task[1];
  const m = /^workflow-completed-(.+?)(?:-\d+)?$/.exec(id);
  return m ? m[1] : undefined;
}

/**
 * What grok's notice of a finished run says (2.0.13): the run, and the file its
 * whole report is in. grok hands the turn that reports a run a
 * `<system_notification>` as the user's message — `title: Workflow '<name>' (run
 * id <run>) finished`, the report, `output_path: <file>` — and the agent's reply
 * to it only points at the report. The file holds `{"report": "…"}`.
 */
export function grokRunNotice(text: string): { runId: string; outputPath?: string; report?: string } | undefined {
  if (!text.includes('<system_notification>')) return undefined;
  const run = /\(run id (wf_[A-Za-z0-9]+)\) finished/.exec(text);
  if (!run) return undefined;
  const output = /^output_path: (.+)$/m.exec(text);
  // The report as the notice carries it: what follows the run's status line, up to the output path.
  const inline = /^status: complete;[^\n]*\n([\s\S]*?)\n(?:output_path: |<\/task>)/m.exec(text)?.[1]?.trim();
  return {
    runId: run[1],
    ...(output ? { outputPath: output[1].trim() } : {}),
    ...(inline ? { report: inline } : {}),
  };
}

/** A run's whole report from the file grok wrote it to (`{"report": "…"}`); undefined when it cannot be read. */
export function grokRunReport(outputPath: string | undefined): string | undefined {
  if (!outputPath || !path.isAbsolute(outputPath)) return undefined;
  try {
    const st = fs.statSync(outputPath);
    if (!st.isFile() || st.size > 8 * 1024 * 1024) return undefined;
    const raw = fs.readFileSync(outputPath, 'utf8');
    try {
      const report = (JSON.parse(raw) as { report?: unknown }).report;
      if (typeof report === 'string' && report.trim()) return report;
    } catch {
      // Not JSON: the file is the report.
    }
    return raw.trim() ? raw : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What grok's record says a session spent in the turns that ended at or after
 * `since` (`grok usage <session>`), priced as the turns are: its ticks, else its
 * models' tokens. A run's workers report nothing on the ACP stream while they
 * work (2.0.13: `response_completed` and `workflow_updated` carry zeros), but the
 * record counts them in the turn that launched the run, which ends when it
 * reports back. Undefined when the record cannot be read.
 */
export async function grokRecordedSpend(
  bin: string,
  sessionId: string,
  since: number,
  cwd: string | undefined,
): Promise<{ inputTokens: number; outputTokens: number; cachedReadTokens: number; costUsd: number } | undefined> {
  let record: { turns?: Array<Record<string, unknown>> };
  try {
    const { stdout } = await execEngine(bin, ['usage', sessionId], { timeout: 15_000, ...(cwd ? { cwd } : {}) });
    record = JSON.parse(stdout) as typeof record;
  } catch {
    return undefined;
  }
  const out = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, costUsd: 0 };
  let any = false;
  for (const t of record.turns ?? []) {
    const ended = typeof t.endedAt === 'string' ? Date.parse(t.endedAt) : Number.NaN;
    if (!Number.isFinite(ended) || ended < since - 5_000) continue;
    const ticks = num(t.costUsdTicks);
    const cost = ticks !== undefined ? ticks / 1e10 : grokRegistryCost(t.modelUsage);
    if (cost === undefined) continue;
    out.inputTokens += num(t.inputTokens) ?? 0;
    out.outputTokens += num(t.outputTokens) ?? 0;
    out.cachedReadTokens += num(t.cachedReadTokens) ?? 0;
    out.costUsd += cost;
    any = true;
  }
  return any ? out : undefined;
}

/**
 * The run a `workflow_updated` session update is about, by grok's id for it
 * (`run_id`), and the session it belongs to. Undefined for any other notification.
 */
export function grokRunNamed(params: unknown): { sessionId: string; runId: string } | undefined {
  const p = params as { sessionId?: unknown; update?: { sessionUpdate?: unknown; run_id?: unknown } } | undefined;
  const runId = p?.update?.run_id;
  if (p?.update?.sessionUpdate !== 'workflow_updated' || typeof p.sessionId !== 'string') return undefined;
  return typeof runId === 'string' && runId ? { sessionId: p.sessionId, runId } : undefined;
}

/** The `grok` preset's extension. */
export const grokAcpExtension: AcpExtension = {
  turnEnds: { '_x.ai/session_notification': grokTurnEnd },
  // grok's image and video tools report the file they saved (`{ type: 'ImageGen', path }`).
  media: (rawOutput, prompt) => grokGeneratedMedia(rawOutput, prompt),
  // grok 1.0.92 declares `mcpCapabilities.sse`, but connects to an SSE server as it
  // does to a streamable-HTTP one (it POSTs to the URL, never opens the event stream)
  // and leaves it `unavailable` in `_x.ai/mcp/list`: it takes HTTP servers only.
  mcpCapabilities: { http: true },
  // A `/deep-research` or `/workflow` run goes on after the reply that says grok started it, and reports
  // back as a turn grok starts.
  background: {
    launched: grokStartedRuns,
    reports: grokReportedRun,
    named: { '_x.ai/session_notification': grokRunNamed },
    notice: (text) => {
      const n = grokRunNotice(text);
      if (!n) return undefined;
      const report = grokRunReport(n.outputPath) ?? n.report;
      return { runId: n.runId, ...(report ? { report } : {}) };
    },
    spent: grokRecordedSpend,
  },
  nativeModes: GROK_ACP_NATIVE_MODES,
};

registerAcpExtension('grok', grokAcpExtension);
