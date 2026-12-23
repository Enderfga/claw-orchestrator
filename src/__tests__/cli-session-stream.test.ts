/**
 * `clawo session-send --stream` against a stub server that answers with
 * Server-Sent Events cut at awkward places: text on stdout as it arrives, tool
 * activity and the executor on stderr, `--json` as one line per event, and the
 * same ending as the plain form (orchestration line, exit status).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { printSendResult, streamSessionSend } from '../../bin/session-send-output.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'cli.ts');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');

let server: http.Server;
let url = '';
const requests: Array<{ accept?: string; body: Record<string, unknown> }> = [];

const event = (name: string, data: unknown): string => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Each stream is written in pieces, with a pause between, so the CLI reads them as separate chunks. */
const STREAMS: Record<string, string[]> = {
  ok: [
    'event: te',
    'xt\ndata: {"text":"Hel"}\n',
    '\n: keepalive\n\n',
    event('tool_use', { name: 'Bash', id: 't1', input: { command: 'ls -la' } }).slice(0, 20),
    event('tool_use', { name: 'Bash', id: 't1', input: { command: 'ls -la' } }).slice(20),
    event('tool_result', { name: 'Bash', id: 't1', detail: {} }),
    event('text', { text: 'executor line\n\nmore', source: 'executor' }),
    event('tool_result', { name: 'Edit', id: 't2', isError: true, source: 'executor', detail: {} }),
    event('text', { text: 'lo' }),
    event('result', {
      ok: true,
      output: 'Hello',
      orchestration: { executor: 's-executor', rounds: 1, tasks: [{ task: 'a', ok: true }] },
    }),
  ],
  fail: [event('text', { text: 'part' }), event('result', { ok: false, output: 'part', error: 'boom' })],
  error: [event('error', { ok: false, error: "Session 'x' not found" })],
  cut: [event('text', { text: 'half' })],
  nodelta: [event('result', { ok: true, output: 'whole reply' })],
};

function run(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(TSX, [CLI, ...args], {
      // No Node warnings: stderr is compared whole.
      env: { ...process.env, CLAWO_API_URL: url, CLAWO_AUTH_TOKEN: 'test-token', NODE_NO_WARNINGS: '1', ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', async () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({ accept: req.headers.accept, body });
      const message = String(body.message);
      if (message === 'refused') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: "Session 'gone' not found" }));
        return;
      }
      if (message === 'plain-fail') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, output: 'part', error: 'boom' }));
        return;
      }
      if (message === 'not-json') {
        res.writeHead(502, { 'content-type': 'text/html' });
        res.end('<html>Bad Gateway</html>');
        return;
      }
      if (message === 'plain-server') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, output: 'from a server with no streamed form' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const piece of STREAMS[message] ?? []) {
        res.write(piece);
        await sleep(30);
      }
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => server.close());

describe('clawo session-send --stream', () => {
  it('prints the text on stdout, tool activity and the executor on stderr, and ends like the plain form', async () => {
    const r = await run(['session-send', 's', 'ok', '--stream']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('Hello\n');
    expect(r.stderr.split('\n')).toEqual([
      '[Bash ls -la]',
      'executor: executor line',
      '',
      'executor: more',
      '[executor: Edit failed]',
      '[s-executor: 1 task in 1 round]',
      '',
    ]);
    const sent = requests.at(-1)!;
    expect(sent.accept).toBe('text/event-stream');
    expect(sent.body).toMatchObject({ name: 's', message: 'ok', stream: true });
    // No timeout unless given: the server's default applies, or a command's or a mode's own.
    expect(sent.body).not.toHaveProperty('timeout');
  }, 30_000);

  it('prints one JSON line per event with --json, the result last', async () => {
    const r = await run(['session-send', 's', 'ok', '--stream', '--json']);
    expect(r.code).toBe(0);
    const lines = r.stdout
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { event: string; data: Record<string, unknown> });
    expect(lines.map((l) => l.event)).toEqual([
      'text',
      'tool_use',
      'tool_result',
      'text',
      'tool_result',
      'text',
      'result',
    ]);
    expect(lines[0].data).toEqual({ text: 'Hel' });
    expect(lines.at(-1)!.data).toMatchObject({ ok: true, output: 'Hello' });
    expect(r.stderr).toBe('');
  }, 30_000);

  it('exits 1 on a turn that failed, a send that threw, and a stream that ended before its result', async () => {
    const failed = await run(['session-send', 's', 'fail', '--stream']);
    expect(failed.code).toBe(1);
    expect(failed.stdout).toBe('part\n');
    expect(failed.stderr).toBe('Failed: boom\n');

    const thrown = await run(['session-send', 's', 'error', '--stream']);
    expect(thrown.code).toBe(1);
    expect(thrown.stderr).toBe("Failed: Session 'x' not found\n");

    const json = await run(['session-send', 's', 'error', '--stream', '--json']);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toEqual({ event: 'error', data: { ok: false, error: "Session 'x' not found" } });

    const cut = await run(['session-send', 's', 'cut', '--stream']);
    expect(cut.code).toBe(1);
    expect(cut.stdout).toBe('half\n');
    expect(cut.stderr).toContain('the stream ended before the turn did');
  }, 60_000);

  it("prints the result's output when nothing streamed, and reads a plain answer as the plain form does", async () => {
    const nodelta = await run(['session-send', 's', 'nodelta', '--stream']);
    expect(nodelta.code).toBe(0);
    expect(nodelta.stdout).toBe('whole reply\n');

    const refused = await run(['session-send', 's', 'refused', '--stream']);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toBe("Failed: Session 'gone' not found\n");

    const old = await run(['session-send', 's', 'plain-server', '--stream']);
    expect(old.code).toBe(0);
    expect(old.stdout).toBe('from a server with no streamed form\n');

    // --json stays one event per line however the server answered.
    const refusedJson = await run(['session-send', 's', 'refused', '--stream', '--json']);
    expect(refusedJson.code).toBe(1);
    expect(JSON.parse(refusedJson.stdout)).toEqual({
      event: 'error',
      data: { ok: false, error: "Session 'gone' not found" },
    });
    const oldJson = await run(['session-send', 's', 'plain-server', '--stream', '--json']);
    expect(oldJson.code).toBe(0);
    expect(JSON.parse(oldJson.stdout)).toMatchObject({ event: 'result', data: { ok: true } });
  }, 60_000);

  it('without --stream, asks for no stream and exits 1 on a failed turn, keeping its output', async () => {
    const before = requests.length;
    const r = await run(['session-send', 's', 'plain-server']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('from a server with no streamed form\n');
    const sent = requests.slice(before)[0]!;
    expect(sent.accept).not.toBe('text/event-stream');
    expect(sent.body).not.toHaveProperty('stream');

    const failed = await run(['session-send', 's', 'plain-fail']);
    expect(failed.code).toBe(1);
    expect(failed.stdout).toBe('part\n');
    expect(failed.stderr).toBe('Failed: boom\n');
  }, 30_000);

  // One terminal for both streams: a stderr line never lands in the middle of a line of text.
  it('starts each stderr line on a line of its own when stdout and stderr share a terminal', async () => {
    const screen: string[] = [];
    const code = await streamSessionSend(
      `${url}/session/send`,
      {},
      { name: 's', message: 'ok' },
      {},
      { out: (s) => screen.push(s), err: (s) => screen.push(s), sharedTerminal: true },
    );
    expect(code).toBe(0);
    expect(screen.join('').split('\n')).toEqual([
      'Hel',
      '[Bash ls -la]',
      'executor: executor line',
      '',
      'executor: more',
      '[executor: Edit failed]',
      'lo',
      '[s-executor: 1 task in 1 round]',
      '',
    ]);
  });
});

describe('the plain result', () => {
  it('says on stderr how long the turn waited for the workspace, the executor and the engines it moved to', () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), sharedTerminal: false };
    const code = printSendResult(
      {
        ok: true,
        output: 'done',
        workspaceWaitMs: 18_240,
        orchestration: { executor: 's-executor', rounds: 1, tasks: [{ task: 'a', ok: true }] },
        failovers: [{ from: 'grok', to: 'codex', reason: 'limit' }],
      },
      {},
      io,
    );
    expect(code).toBe(0);
    expect(out.join('')).toBe('done\n');
    expect(err.join('')).toBe(
      '[waited 18.2s for the workspace]\n[s-executor: 1 task in 1 round]\n[usage limit on grok: answered by codex — limit]\n',
    );
    err.length = 0;
    printSendResult({ ok: true, output: 'x', workspaceWaitMs: 40 }, {}, io);
    expect(err).toEqual([]);
  });

  it('names on stderr the images and videos the engine generated', () => {
    const err: string[] = [];
    const io = { out: () => {}, err: (s: string) => err.push(s), sharedTerminal: false };
    printSendResult(
      { ok: true, output: 'made', images: [{ path: '/g/a.jpg' }], videos: [{ path: '/g/b.mp4', revisedPrompt: 'p' }] },
      {},
      io,
    );
    expect(err.join('')).toBe('[generated image: /g/a.jpg]\n[generated video: /g/b.mp4]\n');
  });
});

describe('the plain send', () => {
  it('does not go through fetch, which gives up on an answer that takes over five minutes', async () => {
    // Node's fetch waits at most five minutes for a response's headers; a plain send's come when its turn ends.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-cli-nofetch-'));
    const preload = path.join(dir, 'no-fetch.mjs');
    fs.writeFileSync(preload, "globalThis.fetch = () => { throw new Error('fetch was used'); };\n");
    try {
      const r = await run(['session-send', 's', 'plain-server'], { NODE_OPTIONS: `--import=${preload}` });
      expect(r.stderr).toBe('');
      expect(r.stdout).toBe('from a server with no streamed form\n');
      expect(r.code).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('says when nothing answers, and when the answer is not the JSON it expects', async () => {
    const refused = await run(['session-send', 's', 'hello'], { CLAWO_API_URL: 'http://127.0.0.1:9' });
    const message =
      'Failed: Cannot connect to http://127.0.0.1:9: start the server with `clawo serve`, or set CLAWO_API_URL if it runs elsewhere\n';
    expect(refused.stderr).toBe(message);
    expect(refused.code).toBe(1);
    const streamed = await run(['session-send', 's', 'hello', '--stream'], { CLAWO_API_URL: 'http://127.0.0.1:9' });
    expect(streamed.stderr).toBe(message);
    const bad = await run(['session-send', 's', 'not-json']);
    expect(bad.stderr).toBe(`Failed: ${url}/session/send answered HTTP 502 with no JSON\n`);
    expect(bad.code).toBe(1);
  }, 30_000);
});
