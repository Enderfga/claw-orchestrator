/**
 * CodeBuddy Code's ACP extension, as the `acp` engine reads it (the `codebuddy`
 * preset, `codebuddy --acp`). Measured on 2.190.0:
 *
 *  - `/code-review` reviews the working tree's changes inside the turn. Given no
 *    instruction it also applied the fix it found; told to report only, it left
 *    the files alone.
 *  - `/deep-research` launches a background workflow whose web fetches ask for
 *    approval through CodeBuddy's own `codebuddy.ai/interruptionRequest`, not
 *    `session/request_permission`, so over ACP the run waits for good: it is not
 *    a mode here.
 *  - Its `usage_update` cost is in CodeBuddy credits (no currency), which the
 *    session does not count as dollars.
 */

import type { NativeModes } from './modes.js';
import { registerAcpExtension, type AcpExtension } from './persistent-acp-session.js';

/** What `/code-review` is told after the task, so the review leaves the files as they are. */
export const CODEBUDDY_REVIEW_INSTRUCTION = 'Report the findings only; do not edit any file.';

export const CODEBUDDY_ACP_NATIVE_MODES: NativeModes = {
  review: {
    command: 'code-review',
    instruction: CODEBUDDY_REVIEW_INSTRUCTION,
    completes: 'turn',
    readOnlyOk: false,
    verified: true,
    note: "the working tree's changes, reviewed inside the turn, told to report only; measured on 2.190.0",
  },
};

export const codebuddyAcpExtension: AcpExtension = {
  nativeModes: CODEBUDDY_ACP_NATIVE_MODES,
};

registerAcpExtension('codebuddy', codebuddyAcpExtension);
