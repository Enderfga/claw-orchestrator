/**
 * A send's tool callbacks as the streaming surfaces see them: each event the
 * wrapper hands `onToolUse` / `onToolResult`, tagged the way the session
 * manager tags it, then read by `turnStreamMapper` — what `POST /session/send`,
 * `clawo session-send --stream`, MCP progress and the ACP agent all carry.
 */

import { turnStreamMapper } from '../../turn-stream.js';
import type { StreamCallbacks, StreamEvent } from '../../types.js';

export interface StreamedTool {
  event: 'tool_use' | 'tool_result';
  name?: string;
  id?: string;
  input?: unknown;
  isError?: boolean;
}

export function toolStream(): {
  callbacks: Pick<StreamCallbacks, 'onToolUse' | 'onToolResult'>;
  streamed: () => StreamedTool[];
} {
  const events: StreamEvent[] = [];
  return {
    callbacks: {
      // `type` last, as the session manager puts it.
      onToolUse: (e) => events.push({ ...(e as object), type: 'tool_use' } as StreamEvent),
      onToolResult: (e) => events.push({ ...(e as object), type: 'tool_result' } as StreamEvent),
    },
    streamed: () => {
      const map = turnStreamMapper();
      const out: StreamedTool[] = [];
      for (const e of events) {
        const s = map(e);
        if (!s || s.event === 'text') continue;
        const { name, id, input, isError } = s.data;
        out.push({
          event: s.event,
          ...(name !== undefined ? { name } : {}),
          ...(id !== undefined ? { id } : {}),
          ...(input !== undefined ? { input } : {}),
          ...(isError ? { isError } : {}),
        });
      }
      return out;
    },
  };
}
