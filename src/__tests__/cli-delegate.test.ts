/**
 * `clawo delegate`: inside a clawo session (its endpoint and token in the
 * environment, as its engine's shell has them) it calls that session's delegate
 * tools, waiting past one call's limit with `delegate_wait`; outside one it runs
 * a session of its own on the server. Against stub servers.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'cli.ts');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');

let server: http.Server;
let url = '';
let requests: Array<{ path: string; auth?: string; body: Record<string, unknown> }> = [];
/** What the stub answers each route with, in turn; the last one stays. */
let answers: Record<string, Array<Record<string, unknown>>> = {};
/** The stub never answers a send: the task runs on. */
let sendHangs = false;

function run(
  args: string[],
  env: Record<string, string> = {},
  onChild?: (child: ChildProcess) => void,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const base = { ...process.env };
    delete base.CLAWO_MEMBER_URL;
    delete base.CLAWO_MEMBER_TOKEN;
    const child = spawn(TSX, [CLI, ...args], {
      env: { ...base, CLAWO_API_URL: url, CLAWO_AUTH_TOKEN: 'test-token', NODE_NO_WARNINGS: '1', ...env },
    });
    onChild?.(child);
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
      const route = (req.url ?? '').split('?')[0];
      requests.push({ path: route, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), body });
      if (route === '/session/send' && sendHangs) return;
      const queue = answers[route];
      const answer = queue?.length ? (queue.length > 1 ? queue.shift()! : queue[0]) : { ok: true };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => server.close());

beforeEach(() => {
  requests = [];
  answers = {};
  sendHangs = false;
});

describe('clawo delegate inside a session', () => {
  const session = () => ({ CLAWO_MEMBER_URL: url, CLAWO_MEMBER_TOKEN: 'session-token' });

  it("calls the session's delegate tool with its token, and waits on with delegate_wait", async () => {
    answers['/delegate'] = [{ ok: true, agent: 'reviewer', session: 'p-reviewer', engine: 'codex', status: 'running' }];
    answers['/delegate_wait'] = [
      { ok: true, agent: 'reviewer', status: 'running', runningSeconds: 55 },
      {
        ok: true,
        agent: 'reviewer',
        engine: 'codex',
        status: 'done',
        reply: 'two findings',
        replyPath: '/tmp/r.md',
        costUsd: 0.25,
      },
    ];
    const r = await run(
      ['delegate', 'codex', 'review src/a.ts', '--command', '/fast', '--name', 'reviewer', '--wait', '120'],
      session(),
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('two findings\n');
    expect(r.stderr).toMatch(/\[reviewer\] done — codex \$0\.2500, the whole reply: \/tmp\/r\.md/);
    expect(requests.map((q) => q.path)).toEqual(['/delegate', '/delegate_wait', '/delegate_wait']);
    expect(requests.every((q) => q.auth === 'Bearer session-token')).toBe(true);
    expect(requests[0].body).toEqual({
      task: 'review src/a.ts',
      engine: 'codex',
      command: '/fast',
      name: 'reviewer',
      waitSeconds: 55,
    });
    // Each call waits at most what one call may; the whole wait is the command's.
    expect(requests[1].body).toEqual({ name: 'reviewer', waitSeconds: 55 });
    expect(requests.every((q) => Number(q.body.waitSeconds) <= 55)).toBe(true);
  });

  it('runs a mode with no engine, answers "running" past its wait, and exits 1 on a failure', async () => {
    answers['/delegate'] = [{ ok: true, agent: 'd1', runId: 'wf-1', mode: 'best-of-n', status: 'running' }];
    const running = await run(['delegate', '--mode', 'best-of-n', 'pick the best parser', '--wait', '0'], session());
    expect(running.code).toBe(0);
    expect(requests[0].body).toEqual({ task: 'pick the best parser', mode: 'best-of-n', waitSeconds: 0 });
    expect(running.stderr).toMatch(/\[d1\] running .* clawo delegate wait d1/);

    answers['/delegate'] = [{ ok: false, error: "session 'p' may not run review (delegation.modes)" }];
    const refused = await run(['delegate', '--mode', 'review', 'x'], session());
    expect(refused.code).toBe(1);
    expect(refused.stderr).toMatch(/may not run review/);
  });

  it('sends, lists and stops its agents', async () => {
    answers['/delegate_send'] = [{ ok: true, agent: 'r', status: 'done', reply: 'again', costUsd: 0.5 }];
    expect((await run(['delegate', 'send', 'r', 'and b.ts', '--command', '/fast'], session())).stdout).toBe('again\n');
    expect(requests.at(-1)).toMatchObject({
      path: '/delegate_send',
      body: { name: 'r', message: 'and b.ts', command: '/fast' },
    });
    answers['/delegate_list'] = [
      {
        ok: true,
        agents: [
          { agent: 'r', session: 'p-r', engine: 'codex', model: 'gpt-5.5', status: 'idle', costUsd: 0.5 },
          { agent: 'd2', runId: 'wf-2', mode: 'review', status: 'running', costUsd: 0.1 },
        ],
      },
    ];
    const list = await run(['delegate', 'list'], session());
    expect(list.stdout).toMatch(/r — codex:gpt-5\.5, idle, \$0\.5000 \(session p-r\)/);
    expect(list.stdout).toMatch(/d2 — review, running, \$0\.1000 \(run wf-2\)/);
    const stop = await run(['delegate', 'stop', 'r'], session());
    expect(stop.stdout).toMatch(/'r' stopped/);
    expect(requests.at(-1)).toMatchObject({ path: '/delegate_stop', body: { name: 'r' } });
  });
});

describe('clawo delegate outside a session', () => {
  it('runs a session of its own on the server, sends the task, and stops it', async () => {
    answers['/session/send'] = [{ ok: true, output: 'the answer' }];
    const r = await run(['delegate', 'codex:gpt-5.5', 'review it', '--command', '/fast', '--cwd', ROOT]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('the answer\n');
    expect(requests.map((q) => q.path)).toEqual(['/session/start', '/session/send', '/session/stop']);
    const name = requests[0].body.name as string;
    expect(name).toMatch(/^delegate-/);
    expect(requests[0].body).toMatchObject({
      engine: 'codex',
      model: 'gpt-5.5',
      cwd: ROOT,
      skipPersistence: true,
    });
    expect(requests[0].body).not.toHaveProperty('noSessionPersistence');
    expect(requests[1].body).toEqual({ name, message: 'review it', command: '/fast', awaitBackground: true });
    expect(requests[2].body).toEqual({ name });
    // The server's own token, not a session's.
    expect(requests[0].auth).toBe('Bearer test-token');
  });

  /** Run with the send never answered, and end it with SIGTERM once the send is in. */
  async function interrupted(args: string[]) {
    sendHangs = true;
    let child: ChildProcess | undefined;
    const done = run(args, {}, (c) => (child = c));
    const until = Date.now() + 20_000;
    while (!requests.some((q) => q.path === '/session/send') && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 50));
    }
    child!.kill('SIGTERM');
    return done;
  }

  it('stops its session when it is interrupted, and names it from the start', async () => {
    const r = await interrupted(['delegate', 'codex', 'refactor it']);
    expect(requests.map((q) => q.path)).toEqual(['/session/start', '/session/send', '/session/stop']);
    const name = requests[0].body.name as string;
    expect(requests[2].body).toEqual({ name });
    expect(r.stderr).toContain(`[${name}] started`);
    expect(r.stderr).toContain(`SIGTERM: stopping session ${name}`);
  }, 30_000);

  it('leaves a session it named running when it is interrupted, and says so', async () => {
    const r = await interrupted(['delegate', 'codex', 'refactor it', '--name', 'keep']);
    expect(requests.map((q) => q.path)).toEqual(['/session/start', '/session/send']);
    expect(r.stderr).toContain('SIGTERM: session keep goes on with the task: clawo session-stop keep ends it');
  }, 30_000);

  it('keeps a session it named, takes a mode, and has nothing to wait for', async () => {
    answers['/session/send'] = [{ ok: true, output: 'reviewed' }];
    const r = await run(['delegate', '--mode', 'review@clawo', 'review it', '--name', 'keep']);
    expect(r.code).toBe(0);
    expect(requests.map((q) => q.path)).toEqual(['/session/start', '/session/send']);
    expect(requests[0].body.engine).toBeUndefined();
    expect(requests[1].body).toMatchObject({ name: 'keep', mode: 'review@clawo' });
    const wait = await run(['delegate', 'wait', 'keep']);
    expect(wait.code).toBe(1);
    expect(wait.stderr).toMatch(/nothing to wait for/);
    expect((await run(['delegate', 'x'])).stderr).toMatch(/name the engine, or give --mode/);
  });
});
