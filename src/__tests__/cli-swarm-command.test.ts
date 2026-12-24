/**
 * `clawo swarm <task>` starts a swarm (`run` is the default command), so a mistyped command must not
 * become a one-word task for a writing coordinator in the current directory.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../../bin/cli.ts', import.meta.url));
// A server address nothing listens on: a command that gets as far as calling the server fails there.
const env = { ...process.env, CLAWO_API_URL: 'http://127.0.0.1:9', OPENCLAW_SERVER_TOKEN: 'x' };
const clawo = (...args: string[]) =>
  spawnSync(process.execPath, ['--import', 'tsx', CLI, ...args], { env, encoding: 'utf8', timeout: 60_000 });

describe('clawo swarm with no command named', () => {
  it('refuses a single word as a mistyped command, before calling the server', () => {
    const r = clawo('swarm', 'list');
    expect(r.status).toBe(1);
    expect(r.stderr + r.stdout).toMatch(/unknown swarm command 'list'.*clawo swarm run list/s);
  });

  it('still takes a task of several words, and a one-word task after `run`', () => {
    for (const args of [
      ['swarm', 'Fix the parser tests'],
      ['swarm', 'run', 'list'],
    ]) {
      const r = clawo(...args);
      expect(r.stderr + r.stdout).not.toMatch(/unknown swarm command/);
    }
  });
});

describe('clawo swarm following a swarm that does not end', () => {
  let server: http.Server;
  let url = '';
  let swarm: Record<string, unknown> = {};
  /** The coordinator's first turn ends. */
  let answers = false;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.url === '/session/send' && !answers) return;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, posts: [], ...(req.url?.startsWith('/swarm/status') ? { swarm } : {}) }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  const follow = (...flags: string[]) =>
    new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', CLI, 'swarm', 'Fix the tests', '--name', 'c1', ...flags],
        {
          env: { ...env, CLAWO_API_URL: url },
          timeout: 25_000,
        },
      );
      let stderr = '';
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (code) => resolve({ code, stderr }));
    });

  it('returns when --timeout passes, with the first turn still running', async () => {
    swarm = { id: 'sw-1', state: 'running' };
    const r = await follow('--timeout', '0.01');
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/Stopped following after 0.01 minutes; the swarm goes on: clawo swarm status c1/);
    expect(r.stderr).not.toMatch(/first turn failed/);
  }, 40_000);

  it('returns when the server no longer runs the swarm, saying how it goes on', async () => {
    swarm = { id: 'sw-1', state: 'running', asleep: true };
    answers = true;
    // A session started again by name keeps its engine and swarm, not its cap, permissions or effort.
    const r = await follow('--budget', '20', '--effort', 'high');
    answers = false;
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(
      /the swarm is asleep.*clawo session-start c1 --effort high --permission-mode bypassPermissions --max-budget-usd 20\n/,
    );
  }, 40_000);

  it('says to run it again when the coordinator was cut off in its first turn', async () => {
    swarm = { id: 'sw-1', state: 'running', asleep: true, members: [{ name: 'coordinator' }] };
    const r = await follow();
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/the swarm is asleep.*first turn had not ended: run the same command again/);
    expect(r.stderr).not.toContain('session-start');
  }, 40_000);
});
