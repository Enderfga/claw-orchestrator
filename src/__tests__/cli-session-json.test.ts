/**
 * The CLI as a script drives it: `--message-file`, `--json`, and a
 * failure's exit status. Runs bin/cli.ts against a stub HTTP server.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'bin', 'cli.ts');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');

let server: http.Server;
let url = '';
const bodies: Array<Record<string, unknown>> = [];

function run(
  args: string[],
  apiUrl = url,
  cwd = ROOT,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(TSX, [CLI, ...args], {
      cwd,
      env: { ...process.env, CLAWO_API_URL: apiUrl, CLAWO_AUTH_TOKEN: 'test-token' },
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
      const body = raw ? JSON.parse(raw) : {};
      bodies.push({ path: req.url, ...body });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/session/send') res.end(JSON.stringify({ ok: true, output: 'DONE', sessionId: 'sid-1' }));
      else if (req.url === '/session/status') res.end(JSON.stringify({ ok: true, stats: { turns: 1, toolCalls: 3 } }));
      else if (req.url === '/session/start')
        res.end(
          JSON.stringify({
            ok: true,
            engine: 'claude',
            cwd: '/w',
            ...(body.name === 'live' ? { existing: true } : {}),
          }),
        );
      else if (req.url === '/rules/create') res.end(JSON.stringify({ ok: true, path: 'r1.md' }));
      else if (req.url === '/workflow/new') res.end(JSON.stringify({ ok: true, runId: 'run-1' }));
      else res.end(JSON.stringify({ ok: false, error: 'no such route' }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => server.close());

describe('session CLI for scripts', () => {
  it('sends a message read from a file and prints the result as JSON', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-cli-'));
    const file = path.join(dir, 'msg.md');
    fs.writeFileSync(file, '--starts with a dash\nand spans lines');
    const r = await run(['session-send', 's', '--message-file', file, '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout.trim().split('\n').pop()!)).toMatchObject({ ok: true, output: 'DONE' });
    expect(bodies.find((b) => b.path === '/session/send')).toMatchObject({
      name: 's',
      message: '--starts with a dash\nand spans lines',
    });
  }, 30_000);

  it('prints the status as JSON', async () => {
    const r = await run(['session-status', 's', '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout.trim().split('\n').pop()!).stats.toolCalls).toBe(3);
  }, 30_000);

  it('names an ACP agent as acp:<preset> in an agent list', async () => {
    const r = await run(['fanout', 'task', '-e', 'claude,acp:kimi-code,acp:dsh', '--json']);
    expect(r.code).toBe(0);
    const spec = bodies.find((b) => b.path === '/workflow/new')!.spec as {
      nodes: Array<{ agents?: Array<Record<string, unknown>> }>;
    };
    expect(spec.nodes[0]!.agents).toEqual([
      { name: 'claude', engine: 'claude' },
      { name: 'kimi-code', engine: 'acp', acpAgent: 'kimi-code' },
      { name: 'dsh', engine: 'acp', acpAgent: 'dsh' },
    ]);
  }, 30_000);

  it('refuses engine acp without the agent, before calling the server', async () => {
    const before = bodies.length;
    const r = await run(['solve', 'task', '-e', 'acp']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('acp:<preset>');
    expect(bodies.length).toBe(before);
  }, 30_000);

  it("starts a session in the caller's directory, not the server's, and says where it runs", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-cli-cwd-')));
    try {
      const last = () => bodies.at(-1)!;
      // Without -d only a fallback goes out: a session resumed by name keeps its own directory.
      const r = await run(['session-start', 'web'], url, dir);
      expect(r.stdout).toContain("Session 'web' started on claude in /w.");
      expect(last()).toMatchObject({ path: '/session/start', defaultCwd: dir });
      expect(last()).not.toHaveProperty('cwd');
      await run(['session-start', 'web', '-d', './sub'], url, dir);
      expect(last()).toMatchObject({ cwd: path.join(dir, 'sub') });
      expect(last()).not.toHaveProperty('defaultCwd');
      await run(['rules-create', 'r1', '-d', '.'], url, dir);
      expect(last()).toMatchObject({ path: '/rules/create', cwd: dir });
      await run(['agents-list', '-d', '.'], url, dir);
      expect(last().path).toBe(`/agents?cwd=${encodeURIComponent(dir)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('says that a live session was returned as it is, its options not applied', async () => {
    const bare = await run(['session-start', 'live']);
    expect(bare.code).toBe(0);
    expect(bare.stdout).toContain("Session 'live' is already running on claude in /w.");
    expect(bare.stdout).not.toContain('not applied');
    const r = await run(['session-start', 'live', '--codex']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('The options given were not applied');
    expect(r.stdout).not.toContain('started');
  }, 30_000);

  it('exits 1 when the server cannot be reached', async () => {
    const r = await run(['session-list'], 'http://127.0.0.1:1');
    expect(r.stderr).toContain('Failed: Cannot connect');
    expect(r.code).toBe(1);
  }, 30_000);
});

describe('clawo serve', () => {
  async function serve(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
    // Its own process group: tsx runs the script in a child process, which
    // killing tsx alone would leave behind.
    const child = spawn(TSX, [CLI, 'serve', ...args], { env: process.env, detached: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    // A serve that cannot bind and does not exit keeps running forever, so
    // give it a deadline rather than wait for a close that never comes.
    const code = await new Promise<number | null>((resolve) => {
      const deadline = setTimeout(() => {
        process.kill(-child.pid!, 'SIGKILL');
        resolve(null);
      }, 20_000);
      child.on('close', (c) => {
        clearTimeout(deadline);
        resolve(c);
      });
    });
    return { code, stdout, stderr };
  }

  it('exits 1 with a message when its port is already taken', async () => {
    const holder = net.createServer();
    await new Promise<void>((r) => holder.listen(0, '127.0.0.1', r));
    const port = (holder.address() as AddressInfo).port;
    try {
      const r = await serve(['-p', String(port)]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(`port ${port} is already in use`);
    } finally {
      holder.close();
    }
  }, 30_000);

  it.each(['::1', '::'])(
    'prints an address other commands can use when it listens on %s',
    async (host) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-cli-serve-'));
      const probe = net.createServer();
      await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
      const port = (probe.address() as AddressInfo).port;
      await new Promise((r) => probe.close(r));
      const child = spawn(TSX, [CLI, 'serve', '-p', String(port), '-H', host], {
        env: { ...process.env, HOME: home, USERPROFILE: home },
        detached: true,
      });
      try {
        const printed = await new Promise<string | undefined>((resolve) => {
          let out = '';
          child.stdout.on('data', (d) => {
            out += d;
            const m = out.match(/export CLAWO_API_URL=(\S+)\n/);
            if (m) resolve(m[1]);
          });
          child.on('close', () => resolve(undefined));
        });
        expect(printed).toBe(`http://[::1]:${port}`);
        expect((await fetch(`${printed}/health`)).status).toBe(200);
      } finally {
        process.kill(-child.pid!, 'SIGKILL');
        await new Promise((r) => (child.exitCode === null && child.signalCode === null ? child.on('close', r) : r(0)));
        fs.rmSync(home, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it('refuses a port or a runtime mode it cannot read, before anything starts', async () => {
    const port = await serve(['-p', '99999']);
    expect(port.code).toBe(1);
    expect(port.stdout).toBe('');
    expect(port.stderr).toMatch(/--port <port>' argument '99999' is invalid.*1 to 65535/);
    // A misspelt docker must not run generated apps on the host.
    const mode = await serve(['--ultraapp-runtime', 'Docker', '-p', '99999']);
    expect(mode.code).toBe(1);
    expect(mode.stdout).toBe('');
    expect(mode.stderr).toMatch(/'Docker' is invalid.*host, docker/);
  }, 60_000);
});
