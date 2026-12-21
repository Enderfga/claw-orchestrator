/**
 * `clawo swarm <task>` starts a swarm (`run` is the default command), so a mistyped command must not
 * become a one-word task for a writing coordinator in the current directory.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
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
