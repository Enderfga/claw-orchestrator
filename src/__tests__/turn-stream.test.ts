/**
 * A turn's output as it happens (src/turn-stream.ts): reading Server-Sent
 * Events back whole however the bytes are cut, the public events built from
 * each engine's tool-event shape, and a streamed send's closing `result`.
 */

import { describe, it, expect } from 'vitest';
import {
  SseParser,
  TextJoiner,
  describeToolActivity,
  partialResults,
  readSseEvents,
  streamSend,
  turnStreamEvent,
  turnStreamMapper,
  wantsEventStream,
  type ToolPartialResult,
} from '../turn-stream.js';
import type { SendResult, StreamEvent } from '../types.js';

const STREAM =
  'event: text\ndata: {"text":"Hel"}\n\n' +
  ': keepalive\n\n' +
  'event: tool_use\nid: 7\ndata: {"name":"Bash"}\n\n' +
  'data: line one\ndata: line two\n\n' +
  'event: result\ndata: {"ok":true,"output":"Hello"}\n\n';

const EXPECTED = [
  { event: 'text', data: '{"text":"Hel"}' },
  { event: 'tool_use', data: '{"name":"Bash"}', id: '7' },
  { event: 'message', data: 'line one\nline two' },
  { event: 'result', data: '{"ok":true,"output":"Hello"}' },
];

describe('SseParser', () => {
  it('returns each event once the blank line that closes it has arrived, and not before', () => {
    const p = new SseParser();
    expect(p.push('event: text\ndata: {"text":"a"}\n')).toEqual([]);
    expect(p.push('\n')).toEqual([{ event: 'text', data: '{"text":"a"}' }]);
  });

  it('reads the same events however the stream is cut, down to one character at a time', () => {
    for (let cut = 1; cut <= STREAM.length; cut++) {
      const p = new SseParser();
      const got = [p.push(STREAM.slice(0, cut)), p.push(STREAM.slice(cut))].flat();
      expect(got, `cut at ${cut}`).toEqual(EXPECTED);
    }
    const p = new SseParser();
    expect([...STREAM].flatMap((c) => p.push(c))).toEqual(EXPECTED);
    expect(p.comments).toBe(1);
  });

  it('takes CRLF and CR line ends, a CRLF split across two chunks counting as one', () => {
    const crlf = STREAM.replace(/\n/g, '\r\n');
    for (let cut = 1; cut <= crlf.length; cut++) {
      const p = new SseParser();
      expect([p.push(crlf.slice(0, cut)), p.push(crlf.slice(cut))].flat(), `cut at ${cut}`).toEqual(EXPECTED);
    }
    expect(new SseParser().push(STREAM.replace(/\n/g, '\r'))).toEqual(EXPECTED.slice(0, 3));
  });

  it('counts a heartbeat comment that arrives inside an event without breaking the event', () => {
    const p = new SseParser();
    expect(p.push('event: text\n: keepalive\ndata: {"text":"x"}\n\n')).toEqual([
      { event: 'text', data: '{"text":"x"}' },
    ]);
    expect(p.comments).toBe(1);
  });

  it('does not dispatch an event with no data line, and reads a field with no space after the colon', () => {
    expect(new SseParser().push('event: lonely\n\nevent:text\ndata:{"a":1}\n\n')).toEqual([
      { event: 'text', data: '{"a":1}' },
    ]);
  });

  it('decodes a multi-byte character cut between two reads', async () => {
    const bytes = new TextEncoder().encode('event: text\ndata: {"text":"héllo ✓"}\n\n');
    const at = bytes.indexOf(0xc3) + 1; // inside the two bytes of é
    async function* body(): AsyncGenerator<Uint8Array> {
      yield bytes.slice(0, at);
      yield bytes.slice(at);
    }
    const got = [];
    for await (const m of readSseEvents(body())) got.push(m);
    expect(got).toEqual([{ event: 'text', data: '{"text":"héllo ✓"}' }]);
  });
});

describe('turnStreamEvent', () => {
  it('passes text with its source, and drops empty text and events of other types', () => {
    expect(turnStreamEvent({ type: 'text', result: 'hi' })).toEqual({ event: 'text', data: { text: 'hi' } });
    expect(turnStreamEvent({ type: 'text', result: 'x', source: 'executor' })).toEqual({
      event: 'text',
      data: { text: 'x', source: 'executor' },
    });
    expect(turnStreamEvent({ type: 'text', result: '' })).toBeUndefined();
    expect(turnStreamEvent({ type: 'result', result: 'done' })).toBeUndefined();
  });

  // The shapes each wrapper hands its stream callbacks, as the session manager tags them.
  it("reads the tool's name, id, input and failure out of each engine's event", () => {
    const claude = turnStreamEvent({
      type: 'tool_use',
      tool: { id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
    });
    expect(claude).toMatchObject({
      event: 'tool_use',
      data: { name: 'Bash', id: 'toolu_1', input: { command: 'ls' } },
    });

    const claudeResult = turnStreamEvent({ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: 'x' });
    expect(claudeResult).toMatchObject({ event: 'tool_result', data: { id: 'toolu_1', isError: true } });

    const codex = turnStreamEvent({
      type: 'tool_use',
      item: { id: 'item_3', type: 'command_execution', command: 'npm test', exit_code: 1, status: 'failed' },
    });
    expect(codex).toMatchObject({
      event: 'tool_use',
      data: { name: 'command_execution', id: 'item_3', input: { command: 'npm test', exit_code: 1 } },
    });

    // codex-app: the app-server's camelCase item, and a call it declined.
    const codexApp = turnStreamEvent({
      type: 'tool_result',
      threadId: 't1',
      item: { id: 'c1', type: 'commandExecution', command: 'npm test', status: 'completed', exitCode: 2 },
    });
    expect(codexApp).toMatchObject({
      event: 'tool_result',
      data: { name: 'commandExecution', id: 'c1', isError: true },
    });
    const declined = turnStreamEvent({
      type: 'tool_result',
      item: { id: 'c2', type: 'commandExecution', status: 'declined' },
    });
    expect(declined).toMatchObject({ event: 'tool_result', data: { id: 'c2', isError: true } });

    const grok = turnStreamEvent({
      type: 'tool_result',
      toolCallId: 'call_9',
      title: 'run_terminal_cmd',
      status: 'failed',
    });
    expect(grok).toMatchObject({
      event: 'tool_result',
      data: { name: 'run_terminal_cmd', id: 'call_9', isError: true },
    });

    const cursor = turnStreamEvent({
      type: 'tool_use',
      subtype: 'started',
      call_id: 'c1',
      tool_call: { shellToolCall: { args: { command: 'pwd' } } },
    });
    expect(cursor).toMatchObject({ event: 'tool_use', data: { name: 'shell', id: 'c1', input: { command: 'pwd' } } });

    const opencode = turnStreamEvent({
      type: 'tool_result',
      part: { callID: 'oc1', tool: 'bash', state: { status: 'error', input: { command: 'false' } } },
    });
    expect(opencode).toMatchObject({ event: 'tool_result', data: { name: 'bash', id: 'oc1', isError: true } });
  });

  it("keeps the engine's event as detail, without the tags the manager added", () => {
    const e = turnStreamEvent({ type: 'tool_use', source: 'executor', tool: { name: 'Read', input: {} } });
    expect(e).toEqual({
      event: 'tool_use',
      data: { name: 'Read', source: 'executor', input: {}, detail: { tool: { name: 'Read', input: {} } } },
    });
  });

  it('names a tool result after the call with the same id and source', () => {
    const map = turnStreamMapper();
    map({ type: 'tool_use', tool: { id: 't1', name: 'Edit', input: {} } });
    map({ type: 'tool_use', source: 'executor', tool: { id: 't1', name: 'Bash', input: {} } });
    expect(map({ type: 'tool_result', tool_use_id: 't1' })).toMatchObject({ data: { name: 'Edit' } });
    expect(map({ type: 'tool_result', tool_use_id: 't1', source: 'executor' })).toMatchObject({
      data: { name: 'Bash' },
    });
    expect(map({ type: 'tool_result', tool_use_id: 'other' })?.data).not.toHaveProperty('name');
  });
});

describe('describeToolActivity', () => {
  it('is one short line: the tool, its main argument, and the source', () => {
    expect(describeToolActivity('tool_use', { name: 'Bash', input: { command: 'ls  -la\n' }, detail: {} })).toBe(
      'Bash ls -la',
    );
    expect(
      describeToolActivity('tool_use', { name: 'Read', input: { file_path: '/a.ts' }, source: 'executor', detail: {} }),
    ).toBe('executor: Read /a.ts');
    expect(
      describeToolActivity('tool_use', { name: 'x', input: { command: 'y'.repeat(200) }, detail: {} }),
    ).toHaveLength(82);
    expect(
      describeToolActivity('tool_use', {
        name: 'file_change',
        input: {
          changes: [
            { path: '/r/a.ts', kind: 'update' },
            { path: '/r/b.ts', kind: 'add' },
          ],
        },
        detail: {},
      }),
    ).toBe('file_change /r/a.ts /r/b.ts');
    expect(describeToolActivity('tool_result', { name: 'Edit', isError: true, detail: {} })).toBe('Edit failed');
    expect(describeToolActivity('tool_result', { detail: {} })).toBe('tool done');
  });
});

describe('TextJoiner', () => {
  it('starts the text after a boundary on a paragraph of its own, when the text before ends mid-line', () => {
    const j = new TextJoiner();
    j.boundary(); // nothing written yet: nothing to separate from
    expect(j.text('Checking the file.')).toBe('Checking the file.');
    j.boundary();
    expect(j.text('Done.')).toBe('\n\nDone.');
    expect(j.text(' More.\n')).toBe(' More.\n');
    j.boundary();
    expect(j.text('Next')).toBe('Next');
    j.boundary();
    expect(j.text('\nAlready on its own line')).toBe('\nAlready on its own line');
    expect(j.text('')).toBe('');
  });

  it('continues a stream that showed earlier text', () => {
    expect(new TextJoiner('<executor-task>x</executor-task>').text('Done.')).toBe('\n\nDone.');
    expect(new TextJoiner('ends a line\n').text('Done.')).toBe('Done.');
    expect(new TextJoiner('').text('Done.')).toBe('Done.');
  });
});

describe('streamSend', () => {
  const run =
    (result: SendResult, events: StreamEvent[]) =>
    async (cb: { onEvent?: (e: StreamEvent) => void }): Promise<SendResult> => {
      for (const e of events) cb.onEvent?.(e);
      return result;
    };

  it('emits the events in order and ends with the result as the plain form answers it', async () => {
    const out: Array<[string, unknown]> = [];
    const result: SendResult = { output: 'Hello', events: [], sessionId: 's1' };
    await streamSend(
      (event, data) => out.push([event, data]),
      run(result, [
        { type: 'text', result: 'Hel' },
        { type: 'tool_use', tool: { name: 'Bash', input: {} } },
        { type: 'result', result: 'ignored' },
        { type: 'text', result: 'lo' },
      ]),
    );
    expect(out.map(([e]) => e)).toEqual(['text', 'tool_use', 'text', 'result']);
    expect(out.at(-1)![1]).toEqual({ ok: true, ...result });
  });

  it('says ok: false on a turn that failed, and sends error when the send throws', async () => {
    const out: Array<[string, unknown]> = [];
    await streamSend((e, d) => out.push([e, d]), run({ output: 'part', events: [], error: 'exited' }, []));
    expect(out).toEqual([['result', { ok: false, output: 'part', events: [], error: 'exited' }]]);

    out.length = 0;
    await streamSend(
      (e, d) => out.push([e, d]),
      async () => {
        throw new Error("Session 'x' not found");
      },
    );
    expect(out).toEqual([['error', { ok: false, error: "Session 'x' not found" }]]);
  });
});

describe('wantsEventStream', () => {
  it('is asked for by stream: true or an Accept that lists text/event-stream', () => {
    expect(wantsEventStream({ stream: true }, undefined)).toBe(true);
    expect(wantsEventStream({}, 'text/event-stream')).toBe(true);
    expect(wantsEventStream({}, 'application/json, text/event-stream;q=0.9')).toBe(true);
    expect(wantsEventStream({ stream: 'yes' }, 'application/json')).toBe(false);
    expect(wantsEventStream({}, 'text/event-streamx')).toBe(false);
    expect(wantsEventStream({}, undefined)).toBe(false);
  });
});

describe('partialResults', () => {
  it("reports the session's text so far and each event, leaving the executor's text out of the total", () => {
    const seen: ToolPartialResult[] = [];
    const onEvent = partialResults((p) => seen.push(p), 5);
    onEvent({ type: 'text', result: 'abc' });
    onEvent({ type: 'text', result: 'x', source: 'executor' });
    onEvent({ type: 'text', result: 'defg' });
    onEvent({ type: 'result' });
    expect(seen.map((p) => p.content[0].text)).toEqual(['abc', 'abc', 'cdefg']);
    expect(seen.map((p) => p.details.stream.event)).toEqual(['text', 'text', 'text']);
    expect(seen[1].details.stream.data).toEqual({ text: 'x', source: 'executor' });
  });

  it('keeps going when the host callback throws', () => {
    let calls = 0;
    const onEvent = partialResults(() => {
      calls++;
      throw new Error('host');
    });
    expect(() => {
      onEvent({ type: 'text', result: 'a' });
      onEvent({ type: 'text', result: 'b' });
    }).not.toThrow();
    expect(calls).toBe(2);
  });
});
