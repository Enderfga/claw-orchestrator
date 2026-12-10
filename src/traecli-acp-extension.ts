/**
 * ByteDance TRAE CLI's ACP extension, as the `acp` engine reads it (the
 * `traecli` preset, `traecli acp serve`). Measured on 0.221.0:
 *
 *  - `/review` reviews the working tree's changes inside the turn with
 *    structured findings and leaves the files untouched when asked to report
 *    only.
 *  - `PromptResponse.usage` reports per-turn usage (`_meta._trae/tokenUsage.scope
 *    === 'turn'`), so the preset sets `usage: 'turn'`.
 *  - `/review` runs as a review thread forked from the session's thread and its
 *    response reports 0 tokens; the thread's rollout under TRAE's home
 *    (`"forked_from_id"` the session id) has them, and is read as the turn ends.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { forkedReviewTotals } from './codex-rollout.js';
import type { NativeModes } from './modes.js';
import { registerAcpExtension, type AcpExtension } from './persistent-acp-session.js';

/** Where TRAE CLI writes its rollouts: `$TRAECLI_HOME`, else `$TRAE_HOME/cli`, else `~/.trae/cli`, then `sessions`. */
export function traeSessionsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const cliHome = env.TRAECLI_HOME || join(env.TRAE_HOME || join(homedir(), '.trae'), 'cli');
  return join(cliHome, 'sessions');
}

/** What `/review` is told after the task, so the review leaves the files as they are. */
export const TRAECLI_REVIEW_INSTRUCTION = 'Report the findings only; do not edit any file.';

export const TRAECLI_ACP_NATIVE_MODES: NativeModes = {
  review: {
    command: 'review',
    instruction: TRAECLI_REVIEW_INSTRUCTION,
    completes: 'turn',
    readOnlyOk: false,
    verified: true,
    note: "the working tree's changes, reviewed inside the turn, told to report only; measured on 0.221.0",
  },
};

export const traecliAcpExtension: AcpExtension = {
  nativeModes: TRAECLI_ACP_NATIVE_MODES,
  // `/review` runs as a review thread forked from the session's, whose tokens the
  // prompt response leaves out (it reports 0 for the turn); its rollout has them.
  unreported(agentSessionId, since) {
    const t = forkedReviewTotals(agentSessionId, since, traeSessionsRoot());
    if (!t || !(t.input || t.output)) return undefined;
    return { inputTokens: t.input, outputTokens: t.output, cachedReadTokens: t.cached };
  },
};

registerAcpExtension('traecli', traecliAcpExtension);
