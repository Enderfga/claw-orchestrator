/**
 * `clawo mode` and `clawo session-send --mode` against a stub server: the
 * session it starts, the mode it sends, the answer on stdout and the route,
 * agents and cost on stderr, the session stopped after, and the exit status.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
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
let requests: Array<{ path: string; body: Record<string, unknown> }> = [];
/** What the stub answers a send with. */
let answer: Record<string, unknown> = {};
/** The stub never answers a send: the mode runs on. */
let sendHangs = false;
/** Sends the stub has not answered, closed after each test. */
const hanging: http.ServerResponse[] = [];

function start(args: string[]): {
  child: ChildProcess;
  done: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>;
} {
  const child = spawn(TSX, [CLI, ...args], {
    env: { ...process.env, CLAWO_API_URL: url, CLAWO_AUTH_TOKEN: 'test-token', NODE_NO_WARNINGS: '1' },
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (d) => (stdout += d));
  child.stderr!.on('data', (d) => (stderr += d));
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
    (resolve) => child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr })),
  );
  return { child, done };
}

function run(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return start(args).done;
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({ path: req.url ?? '', body });
      if (req.url === '/session/send' && sendHangs) {
        hanging.push(res);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/session/send') res.end(JSON.stringify(answer));
      else res.end(JSON.stringify({ ok: true, engine: body.engine ?? 'claude' }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => server.close());

afterEach(() => {
  sendHangs = false;
  for (const res of hanging.splice(0)) res.destroy();
});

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
    expect(start.body).toMatchObject({
      engine: 'codex',
      cwd: '/tmp',
      maxBudgetUsd: 2,
      skipPersistence: true,
      // Unattended, as solve, fanout, swarm and goal are.
      permissionMode: 'bypassPermissions',
    });
    // The engine keeps its conversation: an ephemeral Codex thread runs no review or goal of its own.
    expect(start.body).not.toHaveProperty('noSessionPersistence');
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

  it("takes the session's permissions from the agent flags, and then no unattended default", async () => {
    await run(['mode', 'boost', 'x', '--agy', '--permission-mode', 'acceptEdits', '--effort', 'high']);
    expect(requests[0].body).toMatchObject({ engine: 'agy', permissionMode: 'acceptEdits', effort: 'high' });
    requests.length = 0;
    await run(['mode', 'boost', 'x', '--codex', '--sandbox', 'read-only']);
    expect(requests[0].body).toMatchObject({ engine: 'codex', sandboxMode: 'read-only' });
    expect(requests[0].body.permissionMode).toBeUndefined();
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

  it('stops the session, and what the mode started, when it is interrupted with Ctrl-C', async () => {
    sendHangs = true;
    const { child, done } = start(['mode', 'teamwork', 'build it']);
    const until = Date.now() + 20_000;
    while (!requests.some((q) => q.path === '/session/send') && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(requests.map((q) => q.path)).toEqual(['/session/start', '/session/send']);
    child.kill('SIGINT');
    const r = await done;
    expect(requests.map((q) => q.path)).toEqual(['/session/start', '/session/send', '/session/stop']);
    expect(requests[2].body).toEqual({ name: requests[0].body.name });
    expect(r.stderr).toMatch(/SIGINT: stopping session mode-teamwork-\S+ and what the mode started/);
    expect(r.code === 130 || r.signal === 'SIGINT').toBe(true);
  }, 30_000);
});

describe('clawo fanout and clawo solve', () => {
  const agentsOf = (spec: unknown): Array<Record<string, unknown>> =>
    ((spec as { nodes: Array<{ kind: string; agents?: Array<Record<string, unknown>> }> }).nodes.find(
      (n) => n.kind === 'fanout',
    )?.agents ?? []) as Array<Record<string, unknown>>;

  it("take a mode or a command per agent in the agent list, as fanout_start's agents do", async () => {
    const r = await run(['fanout', 'review the change', '-e', 'codex+review,agy:gemini-3.8-flash+/teamwork,claude']);
    expect(r.code).toBe(0);
    const spec = requests.find((q) => q.path === '/workflow/new')!.body.spec;
    expect(agentsOf(spec)).toEqual([
      expect.objectContaining({ name: 'codex', engine: 'codex', mode: 'review' }),
      expect.objectContaining({ name: 'agy', engine: 'agy', model: 'gemini-3.8-flash', command: '/teamwork' }),
      expect.not.objectContaining({ mode: expect.anything() }),
    ]);
    requests = [];
    await run(['solve', 'fix it', '--codex', '--scouts', 'agy+boost@native', '--reviewers', 'codex+review']);
    const solve = requests.find((q) => q.path === '/workflow/new')!.body.spec as {
      nodes: Array<Record<string, unknown>>;
    };
    const fanouts = solve.nodes.filter((n) => n.kind === 'fanout') as Array<{ agents: Array<Record<string, unknown>> }>;
    expect(fanouts.map((f) => f.agents.map((a) => a.mode))).toEqual([['boost@native'], ['review']]);
  }, 30_000);

  it('refuses a mode it cannot read before anything starts', async () => {
    const r = await run(['fanout', 'x', '-e', 'codex+dance']);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/'codex\+dance': unknown mode 'dance'/);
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

describe('a number a command cannot read', () => {
  it('is refused before anything starts, so no spend cap is dropped', async () => {
    for (const args of [
      ['swarm', 'build the page', '--budget', '$20'],
      ['swarm', 'build the page', '--budget', ''],
      ['mode', 'boost', 'x', '--max-budget', '$5'],
      ['solve', 'fix it', '--max-budget', '5usd'],
      ['fanout', 'x', '--max-budget', '$5'],
      ['goal', 'x', '--max-budget', '-5'],
      ['session-start', 's', '--max-budget', ''],
      ['session-start', 's', '--max-budget', '-5'],
      ['session-start', 's', '--max-turns', '-1.5'],
      ['mode', 'best-of-n', 'x', '--n', 'three'],
      ['session-send', 's', 'x', '-t', 'abc'],
    ]) {
      const r = await run(args);
      expect([args, r.code]).toEqual([args, 1]);
      expect(r.stderr).toMatch(/number/);
    }
    expect(requests).toEqual([]);
  }, 60_000);

  it('takes a budget of 0 as no cap, and says so', async () => {
    const r = await run(['mode', 'boost', 'x', '--max-budget', '0']);
    expect(r.code).toBe(0);
    expect(requests[0].body.maxBudgetUsd).toBe(0);
    expect(r.stderr).toContain('a budget of 0 is no spend cap');
    const session = await run(['session-start', 's', '--max-budget', '0']);
    expect(session.code).toBe(0);
    expect(session.stderr).toContain('a budget of 0 is no spend cap');
  }, 30_000);
});

describe('text of several words without its quotes', () => {
  it('is refused rather than cut to its first word', async () => {
    for (const args of [
      ['solve', 'fix', 'the', 'login', 'bug'],
      ['goal', 'make', 'tests', 'pass'],
      ['mode', 'boost', 'fix', 'the', 'parser'],
      ['session-send', 's', 'delete', 'nothing', 'yet'],
      ['workflow', 'steer', 'wf-1', 'do', 'not', 'push'],
    ]) {
      const r = await run(args);
      expect([args, r.code]).toEqual([args, 1]);
      expect(r.stderr).toMatch(/too many arguments/);
      expect(r.stderr).toMatch(/goes in quotes/);
    }
    expect(requests).toEqual([]);
  }, 60_000);

  it('still takes a default command, and arguments a command joins itself', async () => {
    const r = await run(['session-command', 's', '/review', 'the', 'last', 'commit']);
    expect(r.code).toBe(0);
    expect(requests[0].body).toMatchObject({ command: '/review', args: 'the last commit' });
  }, 30_000);
});

describe('clawo workflow approve', () => {
  it('approves or rejects on the words for it, in any case', async () => {
    for (const [words, approved] of [
      [[], true],
      [['Yes'], true],
      [['approved'], true],
      [['reject'], false],
      [['Rejected'], false],
      [['deny'], false],
      [['n'], false],
    ] as Array<[string[], boolean]>) {
      requests = [];
      const r = await run(['workflow', 'approve', 'wf-1', ...words]);
      expect(r.code).toBe(0);
      expect([words, requests.map((q) => q.body)]).toEqual([words, [{ approved }]]);
    }
  }, 60_000);

  it('answers nothing on a word it does not know', async () => {
    for (const word of ['later', '']) {
      const r = await run(['workflow', 'approve', 'wf-1', word]);
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/approve or reject.*--comment/);
    }
    expect(requests).toEqual([]);
  }, 30_000);
});

describe('the engine shorthands of solve and fanout', () => {
  it('take --cursor, and solve --a2a too', async () => {
    const fan = await run(['fanout', 'x', '--codex', '--cursor']);
    expect(fan.code).toBe(0);
    const spec = requests[0].body.spec as { nodes: Array<{ agents: Array<{ engine: string }> }> };
    expect(spec.nodes[0].agents.map((a) => a.engine)).toEqual(['codex', 'cursor']);
    for (const [flags, agent] of [
      [['--cursor'], { engine: 'cursor' }],
      [['--a2a', 'https://agent.example.com'], { engine: 'a2a', a2aAgent: 'https://agent.example.com' }],
    ] as Array<[string[], Record<string, string>]>) {
      requests = [];
      expect((await run(['solve', 'x', ...flags])).code).toBe(0);
      const solve = requests[0].body.spec as { nodes: Array<{ id: string }> };
      expect(solve.nodes.find((n) => n.id === 'implement')).toMatchObject(agent);
    }
  }, 30_000);
});
