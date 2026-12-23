/**
 * How `clawo session-send` prints a turn: the plain form, from the one JSON
 * result `/session/send` answers with, and `--stream`, from its Server-Sent
 * Events as the turn runs.
 *
 * Streamed, the session's text goes to stdout as it arrives, and tool activity
 * and an orchestrated session's executor go to stderr, one short line each;
 * with `--json`, each event is one JSON line `{ event, data }`. Both forms end
 * the same way: the orchestration line on stderr, exit 1 when the turn failed.
 */

import { describeToolActivity, readSseEvents, type TurnText, type TurnToolActivity } from '../src/turn-stream.js';

export interface Output {
  out: (s: string) => void;
  err: (s: string) => void;
  /** stdout and stderr are the same terminal: a stderr line then starts on a line of its own. */
  sharedTerminal: boolean;
}

export const processOutput = (): Output => ({
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  sharedTerminal: Boolean(process.stdout.isTTY && process.stderr.isTTY),
});

/** Nothing answers at the server's address. The OpenClaw plugin hosts the server too, on its first tool call. */
export const noServerMessage = (url: string): string =>
  `Cannot connect to ${url}: start the server with \`clawo serve\`, or set CLAWO_API_URL if it runs elsewhere`;

type Result = Record<string, unknown>;

/** What an orchestrated session's executor did, as the stderr line both forms end with. */
export function orchestrationLine(result: Result): string | undefined {
  const o = result.orchestration as
    | { executor: string; rounds: number; tasks: Array<{ ok: boolean }>; stoppedAtMaxRounds?: boolean }
    | undefined;
  if (!o?.tasks.length) return undefined;
  const failed = o.tasks.filter((t) => !t.ok).length;
  return (
    `[${o.executor}: ${o.tasks.length} task${o.tasks.length === 1 ? '' : 's'} in ${o.rounds} round${o.rounds === 1 ? '' : 's'}` +
    `${failed ? `, ${failed} failed` : ''}${o.stoppedAtMaxRounds ? ', stopped at maxRounds' : ''}]`
  );
}

/**
 * Print a send's result and return the exit code. `streamed`: the reply text
 * was already printed as it arrived, so the output is not printed again.
 */
export function printSendResult(result: Result, opts: { json?: boolean; streamed?: boolean }, io: Output): number {
  if (opts.json) {
    io.out(`${JSON.stringify(result)}\n`);
    return result.ok ? 0 : 1;
  }
  if (!result.ok) {
    // A turn that failed keeps what it had written.
    if (!opts.streamed && typeof result.output === 'string' && result.output) io.out(`${result.output}\n`);
    io.err(`Failed: ${String(result.error)}\n`);
    return 1;
  }
  if (!opts.streamed) io.out(`${String(result.output ?? '')}\n`);
  // How long the turn waited for another session's turn in its workspace.
  const waited = result.workspaceWaitMs;
  if (typeof waited === 'number' && waited >= 100)
    io.err(`[waited ${(waited / 1000).toFixed(1)}s for the workspace]\n`);
  const line = orchestrationLine(result);
  if (line) io.err(`${line}\n`);
  // The engines the send moved to on usage limits.
  for (const m of (result.failovers as Array<{ from: string; to: string; reason: string }> | undefined) ?? []) {
    io.err(`[usage limit on ${m.from}: answered by ${m.to} — ${m.reason}]\n`);
  }
  if (typeof result.backgroundLost === 'string') io.err(`[${result.backgroundLost}]\n`);
  // The images and videos the engine generated, as files on this machine.
  for (const [field, kind] of [
    ['images', 'image'],
    ['videos', 'video'],
  ] as const) {
    for (const m of (result[field] as Array<{ path?: unknown }> | undefined) ?? []) {
      if (typeof m?.path === 'string') io.err(`[generated ${kind}: ${m.path}]\n`);
    }
  }
  return 0;
}

/**
 * Send with `--stream` and print the turn as it runs. Returns the exit code.
 * A response that is not an event stream — refused before the turn started
 * (unknown session, bad token), or a server that answers only the plain form
 * — is printed as the plain result.
 */
export async function streamSessionSend(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  opts: { json?: boolean },
  io: Output,
): Promise<number> {
  let resp: Response;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ ...body, stream: true }),
    });
  } catch {
    io.err(`Failed: ${noServerMessage(new URL(url).origin)}\n`);
    return 1;
  }
  if (!(resp.headers.get('content-type') ?? '').startsWith('text/event-stream') || !resp.body) {
    let result: Result;
    try {
      result = (await resp.json()) as Result;
    } catch {
      result = { ok: false, error: `HTTP ${resp.status}` };
    }
    // With --json, still one event line: a refusal reads as the stream's `error`.
    if (opts.json) {
      io.out(`${JSON.stringify({ event: resp.ok ? 'result' : 'error', data: result })}\n`);
      return result.ok ? 0 : 1;
    }
    return printSendResult(result, opts, io);
  }

  // Whether stdout's / stderr's text so far ends mid-line, and which wrote last. On a
  // shared terminal a stderr line written while stdout is mid-line starts on a new line.
  let outMid = false;
  let errMid = false;
  let lastOut = false;
  let streamedText = false;
  const toOut = (s: string): void => {
    if (errMid) {
      io.err('\n');
      errMid = false;
    }
    io.out(s);
    outMid = !s.endsWith('\n');
    lastOut = true;
  };
  const toErr = (s: string): void => {
    io.err(io.sharedTerminal && lastOut && outMid ? `\n${s}` : s);
    errMid = !s.endsWith('\n');
    lastOut = false;
  };
  const errLine = (line: string): void => toErr(`${errMid ? '\n' : ''}${line}\n`);
  const executorText = (text: string): void => {
    let s = '';
    let mid = errMid;
    for (const part of text.split(/(?<=\n)/)) {
      // A blank line stays blank.
      if (!mid && part !== '\n') s += 'executor: ';
      s += part;
      mid = !part.endsWith('\n');
    }
    toErr(s);
  };
  const finish = (): void => {
    if (outMid) io.out('\n');
    if (errMid) io.err('\n');
    outMid = errMid = false;
  };

  try {
    for await (const message of readSseEvents(resp.body)) {
      let data: unknown;
      try {
        data = JSON.parse(message.data);
      } catch {
        continue;
      }
      if (opts.json) {
        io.out(`${JSON.stringify({ event: message.event, data })}\n`);
        if (message.event === 'result' || message.event === 'error') return (data as Result).ok ? 0 : 1;
        continue;
      }
      if (message.event === 'result' || message.event === 'error') {
        finish();
        const result = data as Result;
        if (message.event === 'error') {
          io.err(`Failed: ${String(result.error)}\n`);
          return 1;
        }
        // An engine with no delta channel streams no text: its reply is the result's output.
        return printSendResult(result, { streamed: streamedText }, io);
      }
      if (message.event === 'text') {
        const { text, source } = data as TurnText;
        if (!text) continue;
        if (source) executorText(text);
        else {
          toOut(text);
          streamedText = true;
        }
      } else if (message.event === 'tool_use') {
        errLine(`[${describeToolActivity('tool_use', data as TurnToolActivity)}]`);
      } else if (message.event === 'tool_result' && (data as TurnToolActivity).isError) {
        errLine(`[${describeToolActivity('tool_result', data as TurnToolActivity)}]`);
      }
    }
  } catch {
    // The connection dropped; said below.
  }
  finish();
  io.err('Failed: the stream ended before the turn did; the turn goes on in the session\n');
  return 1;
}
