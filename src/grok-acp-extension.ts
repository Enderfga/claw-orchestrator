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
 * sends while the run goes on (2.0.13, read from the binary, not measured), and
 * again in the prompt id of the turn that reports it.
 */

import { grokGeneratedMedia, grokRegistryCost } from './grok-cli.js';
import { grokStartedRuns } from './grok-commands.js';
import type { NativeModes } from './modes.js';
import { registerAcpExtension, type AcpExtension, type AcpTurnEnd } from './persistent-acp-session.js';

/**
 * The modes grok's ACP route runs itself: `/deep-research <query>` and
 * `/workflow <name>` launch a run that reports back as a turn grok starts
 * (`background`). The report's shape was measured on 1.0.92; the modes
 * themselves are not measured end to end, on the unified build least of all.
 */
export const GROK_ACP_NATIVE_MODES: NativeModes = {
  'deep-research': {
    command: 'deep-research',
    completes: 'background',
    readOnlyOk: false,
    verified: false,
    note: 'not measured end to end',
  },
  workflow: {
    command: 'workflow',
    completes: 'background',
    readOnlyOk: false,
    verified: false,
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
 * `workflow-completed-<run>-<rev>` (1.0.92). Undefined for any other turn.
 */
export function grokReportedRun(end: AcpTurnEnd): string | undefined {
  const m = /^workflow-completed-(.+?)(?:-\d+)?$/.exec(end.promptId ?? '');
  return m ? m[1] : undefined;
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
  },
  nativeModes: GROK_ACP_NATIVE_MODES,
};

registerAcpExtension('grok', grokAcpExtension);
