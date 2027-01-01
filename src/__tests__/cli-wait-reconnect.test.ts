/**
 * `--wait` returns when the run does, not when its event stream does. A long
 * node can go many minutes without an event, and Node's fetch drops a response
 * body that stays silent for five; the CLI then read the run as still running
 * and exited 1 in the middle of it. Here the stub's stream closes at once, every
 * time, and the run finishes a few seconds later. A read of the run's state that
 * gets no answer does not end the wait either.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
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
let startedAt = 0;
let streams = 0;
/** For the first two seconds of a run, its state is not answered: the connection drops. */
let dropping = false;
/** The server does not know the run. */
let gone = false;
/** The server restarted: the run's record still says running, and no process runs it. */
let detached = false;
let drops = 0;
/** What the run's node says besides its state. */
let node: Record<string, unknown> = {};
/** How long a run takes, in ms. */
let lasts = 4000;

const run = (state: string) => ({
  runId: 'run-1',
  workflow: 'fanout',
  state,
  outcome: state === 'completed' ? 'unverified' : undefined,
  nodes: { fanout: { id: 'fanout', kind: 'fanout', state: state === 'completed' ? 'succeeded' : 'running', ...node } },
});

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/workflow/new') {
        startedAt = Date.now();
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify({ ok: true, runId: 'run-1', state: 'running' }));
      }
      if (req.url?.startsWith('/workflow/run-1/events')) {
        streams += 1;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        return res.end(); // the stream ends with the run still going
      }
      if (req.url?.startsWith('/workflow/run-1/state')) {
        if (dropping && Date.now() - startedAt < 2000) {
          drops += 1;
          return res.destroy();
        }
        if (gone) {
          res.writeHead(404, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'no such run' }));
        }
        res.setHeader('content-type', 'application/json');
        const done = Date.now() - startedAt > lasts;
        return res.end(JSON.stringify({ ok: true, run: run(done && !detached ? 'completed' : 'running'), detached }));
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: false, error: 'no such route' }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => {
  dropping = gone = detached = false;
  streams = drops = 0;
  node = {};
  lasts = 4000;
});

function fanout(...flags: string[]): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(TSX, [CLI, 'fanout', 'x', '--codex', '--wait', ...flags], {
      env: { ...process.env, CLAWO_API_URL: url, CLAWO_AUTH_TOKEN: 'test-token' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr, ms: Date.now() - t0 }));
  });
}

describe('clawo … --wait', () => {
  it('names what a completed fan-out is missing: a failed agent, a failed synthesis', async () => {
    lasts = 0;
    node = {
      output: '## codex\n\nfine',
      data: {
        results: [
          { agent: 'codex', ok: true },
          { agent: 'agy', ok: false, error: 'refused' },
        ],
        synthesisError: 'the synthesis was refused',
      },
    };
    const result = await fanout('--synthesize');
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('agy failed: refused');
    expect(result.stderr).toContain('synthesis failed: the synthesis was refused');
    expect(result.stderr).not.toContain('codex failed');
  }, 60_000);

  it('keeps following a run whose event stream ends before it does, and exits with its verdict', async () => {
    const result = await fanout();
    expect(result.code).toBe(0);
    expect(result.ms).toBeGreaterThan(4000);
    expect(streams).toBeGreaterThan(1);
    expect(result.stdout).toContain('completed');
  }, 60_000);

  it('waits on when a read of the state gets no answer, with --json and without', async () => {
    dropping = true;
    const json = await fanout('--json');
    expect(drops).toBeGreaterThan(0);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({ runId: 'run-1', state: 'completed' });
    drops = 0;
    const plain = await fanout();
    expect(drops).toBeGreaterThan(0);
    expect(plain.code).toBe(0);
    expect(plain.stderr).not.toContain('Failed');
    expect(plain.stdout).toContain('run-1  completed');
  }, 60_000);

  it('ends on a run a restarted server left suspended, and says how to continue it', async () => {
    dropping = detached = true;
    const json = await fanout('--json');
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ runId: 'run-1', state: 'running' });
    expect(json.stderr).toMatch(/run-1 is suspended.*clawo workflow resume run-1/);
    const plain = await fanout();
    expect(plain.code).toBe(1);
    expect(plain.stderr.match(/clawo workflow resume run-1/g)).toHaveLength(1);
  }, 30_000);

  it('ends at once on a run the server does not know, with the run id and the reason', async () => {
    gone = true;
    const json = await fanout('--json');
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toEqual({ ok: false, runId: 'run-1', error: 'no such run' });
    expect(json.stderr).toContain('Failed: no such run');
    const plain = await fanout();
    expect(plain.code).toBe(1);
    expect(plain.stderr.match(/Failed: no such run/g)).toHaveLength(1);
  }, 60_000);

  it('says why a goal is not getting on, once', async () => {
    node = { kind: 'goal', state: 'running', data: { lastError: { message: 'You have hit your usage limit' } } };
    lasts = 11_000;
    const { stdout } = await fanout();
    expect(stdout.match(/running; last error: You have hit your usage limit/g)).toHaveLength(1);
  }, 60_000);
});
