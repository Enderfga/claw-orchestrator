/**
 * `clawo mode` and `clawo session-send --mode` against a stub server: the
 * session it starts, the mode it sends, the answer on stdout and the route,
 * agents and cost on stderr, the session stopped after, and the exit status.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'cli.ts');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');

let server: http.Server;
let url = '';
let requests: Array<{ path: string; body: Record<string, unknown> }> = [];
/** What the stub answers a send with. */
let answer: Record<string, unknown> = {};

function run(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(TSX, [CLI, ...args], {
      env: { ...process.env, CLAWO_API_URL: url, CLAWO_AUTH_TOKEN: 'test-token', NODE_NO_WARNINGS: '1' },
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
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({ path: req.url ?? '', body });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/session/send') res.end(JSON.stringify(answer));
      else res.end(JSON.stringify({ ok: true, engine: body.engine ?? 'claude' }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => server.close());

beforeEach(() => {
  requests = [];
  answer = {
    ok: true,
    output: 'the answer',
    mode: {
      verb: 'boost',
      route: { kind: 'source', engine: 'agy', session: 'm-boost-1', reason: 'codex has no verified native boost' },
      members: [{ name: 'm-boost-1', engine: 'agy', model: 'gemini-3.8-flash', costUsd: 0.5 }],
      costUsd: 0.5,
      status: 'done',
      verdict: 'verified',
    },
  };
});

describe('clawo mode', () => {
  it('starts a session, sends the task as the mode, prints the answer and what ran, and stops the session', async () => {
    const r = await run([
      'mode',
      'boost',
      'speed up the parser',
      '--codex',
      '--route',
      'agy',
      '--rounds',
      '3',
      '-c',
      'npm test',
      '--max-budget',
      '2',
      '-d',
      '/tmp',
    ]);
    expect(r.code).toBe(0);
    expect(requests.map((q) => q.path)).toEqual(['/session/start', '/session/send', '/session/stop']);
    const [start, send, stop] = requests;
    expect(start.body).toMatchObject({ engine: 'codex', cwd: '/tmp', maxBudgetUsd: 2, noSessionPersistence: true });
    expect(String(start.body.name)).toMatch(/^mode-boost-/);
    expect(send.body).toEqual({
      name: start.body.name,
      message: 'speed up the parser',
      mode: {
        verb: 'boost',
        route: 'agy',
        rounds: 3,
        contract: { checks: [{ id: 'check-1', type: 'command', cmd: 'npm', args: ['test'] }] },
      },
    });
    expect(stop.body).toEqual({ name: start.body.name });
    expect(r.stdout).toBe('the answer\n');
    expect(r.stderr).toContain('[boost] source on agy session m-boost-1: codex has no verified native boost');
    expect(r.stderr).toContain('m-boost-1 (agy:gemini-3.8-flash) $0.5000');
    expect(r.stderr).toContain('done, $0.5000, verified');
  }, 30_000);

  it('takes the route in the verb, an engine with its model, and the engines of clawo’s route', async () => {
    const r = await run(['mode', 'review@clawo', 'the diff', '-e', 'claude:opus', '--engines', 'codex, agy', '--json']);
    expect(r.code).toBe(0);
    expect(requests[0].body).toMatchObject({ engine: 'claude', model: 'opus' });
    expect(requests[1].body.mode).toEqual({ verb: 'review', route: 'clawo', engines: ['codex', 'agy'] });
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, output: 'the answer' });
  }, 30_000);

  it('exits non-zero when the mode failed, and still stops the session', async () => {
    answer = { ok: false, output: '', error: 'boost ran past its 60 minutes', mode: { status: 'timedOut' } };
    const r = await run(['mode', 'boost', 'x']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Failed: boost ran past its 60 minutes');
    expect(requests.at(-1)!.path).toBe('/session/stop');
  }, 30_000);

  it('refuses an unknown mode before anything starts', async () => {
    const r = await run(['mode', 'dance', 'x']);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/unknown mode 'dance'/);
    expect(requests).toEqual([]);
  }, 30_000);
});

describe('clawo session-send', () => {
  it('sends a mode, a command and awaitBackground, and no timeout unless given', async () => {
    await run(['session-send', 's', 'x', '--mode', 'boost@agy', '--command', '/boost', '--await-background']);
    expect(requests[0].body).toEqual({
      name: 's',
      message: 'x',
      mode: 'boost@agy',
      command: '/boost',
      awaitBackground: true,
    });
    await run(['session-send', 's', 'x', '--mode', '{"verb":"review","judges":2}', '-t', '9000']);
    expect(requests[1].body).toMatchObject({ mode: { verb: 'review', judges: 2 }, timeout: 9000 });
  }, 30_000);
});
