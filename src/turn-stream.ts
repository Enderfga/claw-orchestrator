/**
 * A turn's output as it happens.
 *
 * `session_send` streams on three surfaces — `POST /session/send` as
 * Server-Sent Events, `clawo session-send --stream`, MCP progress
 * notifications — and all three carry the events built here from the
 * session manager's `onEvent` stream: `text`, `tool_use` and `tool_result`,
 * each with `source: 'executor'` when it comes from an orchestrated session's
 * executor. The engines report tool activity in their own shapes; the name,
 * id, input and error state are read out of the shapes they use, and the
 * engine's event itself goes along as `detail`.
 *
 * Also here: a reader that turns a byte stream of Server-Sent Events back into
 * whole events, for the CLI and the tests.
 */

import type { SendOptions, SendResult, StreamEvent } from './types.js';

// ─── Events ──────────────────────────────────────────────────────────────────

/** A piece of reply text, in the order the engine wrote it. */
export interface TurnText {
  text: string;
  /** `executor` for an orchestrated session's executor; absent for the session's own text. */
  source?: string;
}

/** A tool call the engine started (`tool_use`) or finished (`tool_result`). */
export interface TurnToolActivity {
  /** The tool's name, as the engine calls it (`Bash`, `shell`, `command_execution`, …). */
  name?: string;
  /** The engine's id for the call, when it gives one; a `tool_use` and its `tool_result` share it. */
  id?: string;
  /** The call's arguments (`tool_use`). */
  input?: unknown;
  /** True when the engine reported the call failed (`tool_result`). */
  isError?: boolean;
  source?: string;
  /** The engine's own event, as its wrapper reported it. */
  detail: Record<string, unknown>;
}

export type TurnStreamEvent =
  | { event: 'text'; data: TurnText }
  | { event: 'tool_use'; data: TurnToolActivity }
  | { event: 'tool_result'; data: TurnToolActivity };

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const without = (o: Obj, ...keys: string[]): Obj =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

/**
 * Cursor's `tool_call` holds one `<kind>ToolCall` entry: `{ shellToolCall: { args, result } }`.
 * The unified Grok CLI writes most tools as `{ function: { name, arguments: "<json>", result } }`:
 * the kind is its name, the args its arguments parsed.
 */
function cursorCall(e: Obj): { kind: string; call: Obj } | undefined {
  if (!isObj(e.tool_call)) return undefined;
  for (const [key, value] of Object.entries(e.tool_call)) {
    if (!isObj(value)) continue;
    if (key === 'function' && str(value.name)) {
      let args: unknown = value.arguments;
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch {
          // Not JSON: kept as the text it is.
        }
      }
      return { kind: str(value.name)!, call: { ...without(value, 'name', 'arguments'), args } };
    }
    return { kind: key.replace(/ToolCall$/, ''), call: value };
  }
  return undefined;
}

function toolName(e: Obj): string | undefined {
  if (isObj(e.tool)) return str(e.tool.name); // Claude Code
  if (typeof e.tool === 'string') return str(e.tool);
  if (isObj(e.part)) return str(e.part.tool); // OpenCode
  if (isObj(e.item)) return str(e.item.type); // Codex: command_execution, file_change, mcp_tool_call, web_search
  const cursor = cursorCall(e);
  if (cursor) return cursor.kind;
  return str(e.name) ?? str(e.tool_name) ?? str(e.toolName) ?? str(e.title) ?? str(e.kind); // Grok: title
}

function toolId(e: Obj): string | undefined {
  return (
    (isObj(e.tool) ? str(e.tool.id) : undefined) ??
    (isObj(e.part) ? (str(e.part.callID) ?? str(e.part.id)) : undefined) ??
    (isObj(e.item) ? str(e.item.id) : undefined) ??
    str(e.tool_use_id) ??
    str(e.toolCallId) ??
    str(e.call_id) ??
    str(e.id)
  );
}

function toolInput(e: Obj): unknown {
  if (isObj(e.tool) && 'input' in e.tool) return e.tool.input;
  if (isObj(e.part) && isObj(e.part.state) && 'input' in e.part.state) return e.part.state.input;
  if (isObj(e.item)) return without(e.item, 'id', 'type');
  const cursor = cursorCall(e);
  if (cursor && 'args' in cursor.call) return cursor.call.args;
  if ('rawInput' in e) return e.rawInput;
  if ('input' in e) return e.input;
  if ('args' in e) return e.args;
  return undefined;
}

function toolFailed(e: Obj): boolean {
  if (e.is_error === true || e.isError === true) return true;
  if (e.status === 'failed' || e.status === 'error') return true;
  if (isObj(e.part) && isObj(e.part.state) && e.part.state.status === 'error') return true;
  if (isObj(e.item)) {
    // Codex: `codex exec` items are snake_case; the app-server's (codex-app) are camelCase and can be `declined`.
    if (e.item.status === 'failed' || e.item.status === 'declined') return true;
    if (typeof e.item.exit_code === 'number' && e.item.exit_code !== 0) return true;
    if (typeof e.item.exitCode === 'number' && e.item.exitCode !== 0) return true;
  }
  const cursor = cursorCall(e);
  if (cursor && isObj(cursor.call.result)) {
    const r = cursor.call.result;
    if ('error' in r || 'failure' in r || 'rejected' in r) return true;
  }
  return false;
}

/**
 * The public event for one `onEvent` callback of a send, or undefined for an
 * event that is neither text nor tool activity.
 */
export function turnStreamEvent(e: StreamEvent): TurnStreamEvent | undefined {
  const source = str(e.source);
  if (e.type === 'text') {
    const text = typeof e.result === 'string' ? e.result : '';
    if (!text) return undefined;
    return { event: 'text', data: { text, ...(source ? { source } : {}) } };
  }
  if (e.type !== 'tool_use' && e.type !== 'tool_result') return undefined;
  const detail = without(e, 'type', 'source');
  const name = toolName(detail);
  const id = toolId(detail);
  const data: TurnToolActivity = {
    ...(name ? { name } : {}),
    ...(id ? { id } : {}),
    ...(source ? { source } : {}),
    detail,
  };
  if (e.type === 'tool_use') {
    const input = toolInput(detail);
    if (input !== undefined) data.input = input;
    return { event: 'tool_use', data };
  }
  if (toolFailed(detail)) data.isError = true;
  return { event: 'tool_result', data };
}

/**
 * `turnStreamEvent` for the events of one send, in order: a `tool_result` that
 * does not name its tool (Claude Code's names only the call's id) is given the
 * name of the `tool_use` with the same id.
 */
export function turnStreamMapper(): (e: StreamEvent) => TurnStreamEvent | undefined {
  const names = new Map<string, string>();
  return (e) => {
    const out = turnStreamEvent(e);
    if (!out || out.event === 'text' || !out.data.id) return out;
    const key = `${out.data.source ?? ''}\0${out.data.id}`;
    if (out.event === 'tool_use' && out.data.name) names.set(key, out.data.name);
    if (out.event === 'tool_result' && !out.data.name) {
      const name = names.get(key);
      if (name) out.data = { name, ...out.data };
    }
    return out;
  };
}

const ARG_KEYS = ['command', 'cmd', 'file_path', 'filePath', 'path', 'pattern', 'url', 'query', 'description'];

/** One line about a tool call, for a terminal: `Bash ls -la`, `executor: Read src/a.ts`, `Edit failed`. */
export function describeToolActivity(kind: 'tool_use' | 'tool_result', a: TurnToolActivity): string {
  let arg = '';
  if (kind === 'tool_use') {
    const input = a.input;
    if (typeof input === 'string') arg = input;
    else if (isObj(input)) {
      for (const key of ARG_KEYS) {
        const v = input[key];
        if (typeof v === 'string' && v) {
          arg = v;
          break;
        }
        if (Array.isArray(v) && v.every((x) => typeof x === 'string')) {
          arg = v.join(' ');
          break;
        }
      }
      // Codex's file_change: `changes: [{ path, kind }]`.
      if (!arg && Array.isArray(input.changes)) {
        arg = input.changes
          .map((c) => (isObj(c) && typeof c.path === 'string' ? c.path : ''))
          .filter(Boolean)
          .join(' ');
      }
    }
    arg = arg.replace(/\s+/g, ' ').trim();
    if (arg.length > 80) arg = `${arg.slice(0, 79)}…`;
  }
  const name = a.name ?? 'tool';
  const what = kind === 'tool_use' ? (arg ? `${name} ${arg}` : name) : `${name} ${a.isError ? 'failed' : 'done'}`;
  return a.source ? `${a.source}: ${what}` : what;
}

/**
 * The text of a turn's separate messages, as one readable stream. An engine
 * writes each message's text with nothing between them, so the text after a
 * tool call — or the first text of a turn that continues an earlier one —
 * would run on from the sentence before it: `Checking the file.Done.` A
 * boundary (`boundary()`, or text the stream already showed, given to the
 * constructor) makes the next text start a new paragraph when the text so far
 * ends mid-line.
 */
export class TextJoiner {
  private tail: string;
  private pending: boolean;

  constructor(before = '') {
    this.tail = before.slice(-1);
    this.pending = before !== '';
  }

  boundary(): void {
    if (this.tail) this.pending = true;
  }

  text(chunk: string): string {
    if (!chunk) return chunk;
    const out = this.pending && this.tail !== '\n' && !chunk.startsWith('\n') ? `\n\n${chunk}` : chunk;
    this.pending = false;
    this.tail = out.slice(-1);
    return out;
  }
}

// ─── Running a streamed send ─────────────────────────────────────────────────

/**
 * Run one send, passing each of its events to `emit`, and end with `result`
 * — `{ ok, ...SendResult }`, where `ok` is false when the turn failed (`error`
 * set) — or, when the send threw, `error` with `{ ok: false, error }`.
 * Never throws.
 */
export async function streamSend(
  emit: (event: string, data: unknown) => void,
  run: (callbacks: Pick<SendOptions, 'onEvent'>) => Promise<SendResult>,
): Promise<void> {
  const map = turnStreamMapper();
  try {
    const result = await run({
      onEvent: (e) => {
        const out = map(e);
        if (out) emit(out.event, out.data);
      },
    });
    emit('result', { ok: !result.error, ...result });
  } catch (err) {
    emit('error', { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

/** A streamed send was asked for: `stream: true` in the body, or an `Accept: text/event-stream`. */
export function wantsEventStream(body: Record<string, unknown>, accept: string | string[] | undefined): boolean {
  if (body.stream === true) return true;
  const value = Array.isArray(accept) ? accept.join(',') : (accept ?? '');
  return /(^|,)\s*text\/event-stream\s*(;|,|$)/i.test(value);
}

// ─── Partial results for a tool host ─────────────────────────────────────────

/** What a tool reports while it runs: OpenClaw's partial `AgentToolResult`. */
export interface ToolPartialResult {
  content: Array<{ type: 'text'; text: string }>;
  details: { stream: TurnStreamEvent };
}

export type ToolUpdate = (partial: ToolPartialResult) => void;

/**
 * The partial results of a streamed `session_send`: one per event, its content
 * the session's reply text so far (the last `maxChars` of it), its details the
 * event itself.
 */
export function partialResults(onUpdate: ToolUpdate, maxChars = 8000): (e: StreamEvent) => void {
  const map = turnStreamMapper();
  let text = '';
  return (e) => {
    const out = map(e);
    if (!out) return;
    if (out.event === 'text' && !out.data.source) {
      text += out.data.text;
      if (text.length > maxChars * 2) text = text.slice(-maxChars);
    }
    const shown = text.length > maxChars ? text.slice(-maxChars) : text;
    try {
      onUpdate({ content: [{ type: 'text', text: shown }], details: { stream: out } });
    } catch {
      // A host's update callback that throws must not end the turn.
    }
  };
}

// ─── Reading Server-Sent Events ──────────────────────────────────────────────

export interface SseMessage {
  event: string;
  data: string;
  id?: string;
}

/**
 * Reads a Server-Sent Events stream as it arrives, in chunks cut anywhere: an
 * event is returned only once the blank line that closes it has arrived.
 * Lines end in LF, CRLF or CR (a CR at the end of a chunk waits for the next
 * one, which may start with the LF of the same line end). Comment lines
 * (`: keepalive`) are counted, not returned. An event with no `data` line is
 * not dispatched, as in EventSource.
 */
export class SseParser {
  private buf = '';
  private event = '';
  private data: string[] = [];
  private id: string | undefined;
  /** Comment lines seen so far — the server's heartbeats. */
  comments = 0;

  push(chunk: string): SseMessage[] {
    this.buf += chunk;
    const out: SseMessage[] = [];
    const lineEnd = /\r\n|\r|\n/g;
    let start = 0;
    let m: RegExpExecArray | null;
    while ((m = lineEnd.exec(this.buf))) {
      if (m[0] === '\r' && m.index === this.buf.length - 1) break;
      this.line(this.buf.slice(start, m.index), out);
      start = m.index + m[0].length;
    }
    this.buf = this.buf.slice(start);
    return out;
  }

  private line(line: string, out: SseMessage[]): void {
    if (line === '') {
      if (this.data.length) {
        out.push({ event: this.event || 'message', data: this.data.join('\n'), ...(this.id ? { id: this.id } : {}) });
      }
      this.event = '';
      this.data = [];
      this.id = undefined;
      return;
    }
    if (line.startsWith(':')) {
      this.comments++;
      return;
    }
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.event = value;
    else if (field === 'data') this.data.push(value);
    else if (field === 'id' && !value.includes('\0')) this.id = value;
  }
}

/** The whole events of a byte stream of Server-Sent Events, as they complete. */
export async function* readSseEvents(body: AsyncIterable<Uint8Array>): AsyncGenerator<SseMessage> {
  const parser = new SseParser();
  const decoder = new TextDecoder();
  for await (const bytes of body) {
    for (const message of parser.push(decoder.decode(bytes, { stream: true }))) yield message;
  }
  for (const message of parser.push(decoder.decode())) yield message;
}
