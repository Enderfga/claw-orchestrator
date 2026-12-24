/**
 * Spec-delta — focused mini-interview when the user's done-mode feedback
 * implies an AppSpec change rather than a cosmetic patch.
 *
 * Reuses the existing interview engine wholesale: we only flip the run's mode
 * back to 'interview' and inject a bootstrap system message naming the slots in
 * scope. The user then answers as in any interview, and [INTERVIEW: COMPLETE]
 * starts the rebuild.
 */

import type { AppSpec } from './spec.js';

interface SpecDeltaManagerLike {
  injectSystemMessage(runId: string, text: string): Promise<void>;
  setModeForDelta(runId: string): Promise<void>;
}

export function composeDeltaBootstrap(spec: AppSpec, feedback: string): string {
  return `The user has a previously-deployed ultraapp with the AppSpec below. They've
just sent feedback that requires a spec change. Run a FOCUSED interview that
asks ONLY about the slots that need to change to honour the feedback. Do not
re-confirm slots that are unaffected.

When the focused interview is done, call check_completeness and emit
[INTERVIEW: COMPLETE] as usual. That starts the rebuild.

## Existing AppSpec

\`\`\`json
${JSON.stringify(spec, null, 2)}
\`\`\`

## User feedback

${feedback}`;
}

export async function startSpecDeltaInterview(
  manager: SpecDeltaManagerLike,
  runId: string,
  feedback: string,
  currentSpec: AppSpec,
): Promise<void> {
  // First: the interviewer may answer the bootstrap with [INTERVIEW: COMPLETE] at once.
  await manager.setModeForDelta(runId);
  await manager.injectSystemMessage(runId, composeDeltaBootstrap(currentSpec, feedback));
}
