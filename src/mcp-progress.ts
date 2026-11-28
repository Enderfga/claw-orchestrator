/**
 * A tool's partial results as MCP progress notifications.
 *
 * An MCP client that wants progress on a `tools/call` sends a `progressToken`
 * in the request's `_meta`; the server may then send `notifications/progress`
 * for that token until the result. `session_send` reports each event of its
 * turn as a partial result (src/turn-stream.ts), and each becomes one
 * notification: `progress` counts them (1, 2, …), `message` is what the event
 * added — a chunk of the session's reply text as it was written, the
 * executor's text as `executor: <chunk>`, a tool call as `[Bash ls -la]` and
 * its end as `[Bash done]` or `[Bash failed]`. The text messages of the
 * session's own reply, joined, are its streamed text. The call's result is the
 * same as without a token.
 */

import { describeToolActivity, type ToolPartialResult, type ToolUpdate } from './turn-stream.js';

export type ProgressToken = string | number;

export interface ProgressNotification {
  method: 'notifications/progress';
  params: { progressToken: ProgressToken; progress: number; message?: string };
}

/** The notification text for one partial result, or undefined for one that adds nothing. */
export function progressMessage(partial: ToolPartialResult): string | undefined {
  const e = partial.details?.stream;
  if (!e) {
    const text = (partial.content ?? []).map((c) => c.text ?? '').join('');
    return text || undefined;
  }
  if (e.event === 'text') return e.data.source ? `${e.data.source}: ${e.data.text}` : e.data.text;
  return `[${describeToolActivity(e.event, e.data)}]`;
}

/**
 * The `onUpdate` callback for a tool call that carried `progressToken` (none
 * when it carried none): each partial result is sent as a progress
 * notification, in order. A notification that cannot be sent — the client went
 * away — is dropped; the tool runs on.
 */
export function progressUpdates(
  progressToken: ProgressToken | undefined,
  send: (notification: ProgressNotification) => Promise<void>,
): ToolUpdate | undefined {
  if (progressToken === undefined) return undefined;
  let progress = 0;
  return (partial) => {
    const message = progressMessage(partial);
    if (message === undefined) return;
    progress++;
    try {
      send({ method: 'notifications/progress', params: { progressToken, progress, message } }).catch(() => {});
    } catch {
      // A transport that throws instead of rejecting: dropped all the same.
    }
  };
}
