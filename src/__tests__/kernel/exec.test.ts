/**
 * exec() is the one child-process wrapper. Its two reasons to exist over the four
 * it replaces are a timeout that actually kills and a cap on captured output, so
 * those are what these assert.
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exec, execOk, lastLines, MAX_CAPTURE_BYTES } from '../../kernel/exec.js';

describe('kernel exec', () => {
  it('returns the exit code as data rather than throwing', async () => {
    const r = await exec('sh', ['-c', 'exit 3']);
    expect(r.code).toBe(3);
    expect(r.timedOut).toBe(false);
  });

  it('captures stdout and stderr separately', async () => {
    const r = await exec('sh', ['-c', 'echo out; echo err 1>&2']);
    expect(r.out.trim()).toBe('out');
    expect(r.err.trim()).toBe('err');
  });

  it('reports a spawn failure as code null with the message, not a rejection', async () => {
    const r = await exec('definitely-not-a-real-binary-xyz');
    expect(r.code).toBeNull();
    expect(r.err).not.toBe('');
  });

  it('kills a hung command at the timeout instead of hanging forever', async () => {
    const started = Date.now();
    const r = await exec('sh', ['-c', 'sleep 30'], { timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.err).toContain('timed out');
  });

  it('kills the whole process group, not just the direct child', async () => {
    // The shell backgrounds a sleeper and then waits on it. Killing only the
    // shell would leave the sleeper holding the pipe and the promise pending.
    const started = Date.now();
    const r = await exec('sh', ['-c', 'sleep 30 & wait'], { timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  // A process in a session of its own is outside the group the timeout kills, and holds the output open.
  const DETACHED =
    "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12000)'], " +
    "{ detached: true, stdio: 'inherit' }); c.unref(); console.log('pid ' + c.pid);";
  const reap = (out: string): void => {
    try {
      process.kill(Number(/pid (\d+)/.exec(out)?.[1]), 'SIGKILL');
    } catch {
      // Gone already.
    }
  };

  it('ends at the timeout though a process in another session holds the output open', async () => {
    const r = await exec(process.execPath, ['-e', `${DETACHED} setInterval(() => {}, 1000);`], { timeoutMs: 1000 });
    reap(r.out);
    expect(r.timedOut).toBe(true);
    expect(r.durationMs).toBeLessThan(7000);
  }, 20_000);

  it('ends with the exit code of a command that left such a process behind', async () => {
    const r = await exec(process.execPath, ['-e', `${DETACHED} process.exitCode = 3;`], { timeoutMs: 9000 });
    reap(r.out);
    expect(r).toMatchObject({ code: 3, timedOut: false });
    expect(r.out).toMatch(/^pid \d+\n$/);
    expect(r.durationMs).toBeLessThan(7000);
  }, 20_000);

  it('keeps only the tail when a command floods stdout', async () => {
    const r = await exec(
      'sh',
      ['-c', `for i in $(seq 1 40000); do echo "0123456789012345678901234567890123456789"; done`],
      {
        maxCaptureBytes: 4096,
      },
    );
    expect(r.code).toBe(0);
    expect(r.out.length).toBeLessThanOrEqual(4096);
  });

  it('runs in the requested cwd', async () => {
    const r = await exec('pwd', [], { cwd: '/tmp' });
    expect(r.out.trim()).toContain('tmp');
  });

  it('feeds stdin when input is supplied', async () => {
    const r = await exec('cat', [], { input: 'hello-stdin' });
    expect(r.out).toBe('hello-stdin');
  });

  it('execOk collapses to a boolean', async () => {
    expect(await execOk('true')).toBe(true);
    expect(await execOk('false')).toBe(false);
  });

  it('lastLines keeps the end of the output', () => {
    expect(lastLines('a\nb\nc\nd', 2)).toBe('c\nd');
    expect(lastLines('a\nb', 5)).toBe('a\nb');
  });

  it('exposes a capture cap so the default is auditable', () => {
    expect(MAX_CAPTURE_BYTES).toBe(512 * 1024);
  });
});

describe('exec environment', () => {
  it.skipIf(process.platform === 'win32')('drops both token names from the inherited environment', async () => {
    const saved = { server: process.env.OPENCLAW_SERVER_TOKEN, cli: process.env.CLAWO_AUTH_TOKEN };
    process.env.OPENCLAW_SERVER_TOKEN = 'server-secret';
    process.env.CLAWO_AUTH_TOKEN = 'cli-secret';
    try {
      const r = await exec('sh', ['-c', 'printf "%s|%s" "${OPENCLAW_SERVER_TOKEN-unset}" "${CLAWO_AUTH_TOKEN-unset}"']);
      expect(r.out).toBe('unset|unset');
    } finally {
      if (saved.server === undefined) delete process.env.OPENCLAW_SERVER_TOKEN;
      else process.env.OPENCLAW_SERVER_TOKEN = saved.server;
      if (saved.cli === undefined) delete process.env.CLAWO_AUTH_TOKEN;
      else process.env.CLAWO_AUTH_TOKEN = saved.cli;
    }
  });

  it.skipIf(process.platform === 'win32')(
    'drops both token names from an explicit env and keeps the rest',
    async () => {
      const r = await exec(
        'sh',
        ['-c', 'printf "%s|%s|%s" "${OPENCLAW_SERVER_TOKEN-unset}" "${CLAWO_AUTH_TOKEN-unset}" "$KEEP"'],
        {
          env: { PATH: process.env.PATH, OPENCLAW_SERVER_TOKEN: 'a', CLAWO_AUTH_TOKEN: 'b', KEEP: 'kept' },
        },
      );
      expect(r.out).toBe('unset|unset|kept');
    },
  );
});

describe('exec robustness', () => {
  it('survives a child that exits without reading its input', async () => {
    const r = await exec('sh', ['-c', 'exit 3'], { input: 'x'.repeat(8 * 1024 * 1024) });
    expect(r.code).toBe(3);
  });

  it('decodes a multi-byte character split across output chunks', async () => {
    // 70KB of 3-byte characters crosses the pipe's chunk boundary mid-character.
    const script = "process.stdout.write('€'.repeat(35000))";
    const r = await exec(process.execPath, ['-e', script], { maxCaptureBytes: 1024 * 1024 });
    expect(r.out).not.toContain('\uFFFD');
    expect(r.out.length).toBe(35000);
  });

  it('sets PWD to the cwd it runs in', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'clawo-exec-pwd-'));
    try {
      const r = await exec('sh', ['-c', 'printf %s "$PWD"'], { cwd, env: { ...process.env, PWD: '/elsewhere' } });
      expect(r.out).toBe(cwd);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
