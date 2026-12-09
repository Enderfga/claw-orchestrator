/**
 * ByteDance TRAE CLI's ACP extension, as the `acp` engine reads it (the
 * `traecli` preset, `traecli acp serve`). Measured on 0.221.0:
 *
 *  - `/review` reviews the working tree's changes inside the turn with
 *    structured findings and leaves the files untouched when asked to report
 *    only.
 *  - `PromptResponse.usage` reports per-turn usage (`_meta._trae/tokenUsage.scope
 *    === 'turn'`), so the preset sets `usage: 'turn'`.
 */

import type { NativeModes } from './modes.js';
import { registerAcpExtension, type AcpExtension } from './persistent-acp-session.js';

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
};

registerAcpExtension('traecli', traecliAcpExtension);
