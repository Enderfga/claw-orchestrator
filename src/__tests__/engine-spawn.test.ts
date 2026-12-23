/**
 * Windows npm-shim launch for engine CLIs.
 *
 * On Windows, `node:child_process` spawn cannot execute npm `.cmd` shims, so
 * `codex` and `opencode` failed with `spawn <bin> ENOENT` while true PE
 * executables (`claude.exe`, `agy.exe`) worked. `spawnEngine`/`execEngine`
 * route through cross-spawn, which resolves PATH/PATHEXT and escapes argv
 * for `cmd.exe` only when the target needs it.
 *
 * Coverage: direct executables keep argv intact on every platform (proving
 * non-Windows behaviour is unchanged), `.cmd` shims keep argv intact on
 * Windows — including spaces, quotes and shell metacharacters in args, cwd
 * and shim path — and the real codex/opencode npm shims launch. No test
 * here starts a real LLM session: `--version` and `node -e` probes only.
 */
import { describe, expect, it } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execEngine, isSpawnFailure, isWindowsBatchTarget, spawnEngine } from '../engine-spawn.js';

const isWin = process.platform === 'win32';

/**
 * Args verified (battery-probed through a real `.cmd` shim) to round-trip
 * exactly: spaces, shell metacharacters, balanced quotes, unicode.
 * Deliberately EXCLUDED: unbalanced double-quotes (derail cmd.exe parsing)
 * and newlines (cmd.exe truncates the argument). The shim path refuses both
 * before spawning; prompts reach codex and opencode on stdin instead.
 */
const SAFE_ARGS = ['a b', 'c&d', '100%', 'read "config" & go', "i'j", 'k|l', 'plain', 'ünïcodé'];

const ECHO_SCRIPT = `console.log(JSON.stringify({ argv: process.argv.slice(1), cwd: process.cwd() }));`;

function capture(child: ChildProcess): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code: number | null) => resolve({ code, stdout, stderr }));
  });
}

/** True when a `.cmd`/`.exe` shim with this bare name is on PATH (npm global bin dir). */
function hasShim(name: string): boolean {
  const dirs = (process.env.PATH || '').split(isWin ? ';' : ':');
  const exts = isWin ? ['.cmd', '.exe'] : [''];
  return dirs.some((d) => exts.some((e) => d && existsSync(join(d.replace(/^"|"$/g, ''), name + e))));
}

/** Write a `.cmd` shim that forwards argv to a node echo script; dir name holds a space. */
function writeCmdFixture(): { cmdPath: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'clawo engine-spawn-'));
  const echoPath = join(dir, 'echo-argv.cjs');
  writeFileSync(echoPath, ECHO_SCRIPT, 'utf8');
  const cmdPath = join(dir, 'fake-engine.cmd');
  writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${echoPath}" %*\r\n`, 'utf8');
  return { cmdPath, dir };
}

describe('spawnEngine', () => {
  it('keeps argv and cwd intact through a direct executable', async () => {
    // Direct executables take the libuv path: everything round-trips,
    // including the unbalanced-quote and newline cases the .cmd path drops.
    const fullArgs = [...SAFE_ARGS, 'g"h', '', 'line1\nline2'];
    const cwd = mkdtempSync(join(tmpdir(), 'clawo cwd with spaces-'));
    try {
      const child = spawnEngine(process.execPath, ['-e', ECHO_SCRIPT, ...fullArgs], {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const { code, stdout } = await capture(child);
      expect(code).toBe(0);
      const parsed = JSON.parse(stdout) as { argv: string[]; cwd: string };
      expect(parsed.argv).toEqual(fullArgs);
      // macOS tmpdir is a symlink (/var → /private/var); the child reports the real path.
      expect(realpathSync(parsed.cwd)).toBe(realpathSync(cwd));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  // opencode resolves its project from PWD, not from the process cwd. A
  // session started by a server whose PWD was elsewhere ran in that directory.
  it('points PWD at the cwd it was given, for spawn and exec alike', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'clawo-pwd-'));
    const script = 'process.stdout.write(process.env.PWD || "")';
    try {
      const child = spawnEngine(process.execPath, ['-e', script], {
        cwd,
        env: { ...process.env, PWD: '/somewhere/else' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const { stdout } = await capture(child);
      expect(stdout).toBe(cwd);
      const exec = await execEngine(process.execPath, ['-e', script], {
        cwd,
        env: { ...process.env, PWD: '/somewhere/else' },
      });
      expect(exec).toEqual({ stdout: cwd, stderr: '' });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  // An engine never needs the orchestrator's control token, and it would sit
  // in the environment of every engine CLI, ACP agent and custom engine.
  it('keeps the server token out of the engine environment, for spawn and exec alike', async () => {
    const script =
      'process.stdout.write(JSON.stringify([process.env.OPENCLAW_SERVER_TOKEN, process.env.CLAWO_AUTH_TOKEN, process.env.KEEP_ME]))';
    const env = {
      ...process.env,
      OPENCLAW_SERVER_TOKEN: 'server-secret',
      CLAWO_AUTH_TOKEN: 'client-secret',
      KEEP_ME: 'kept',
    };
    const child = spawnEngine(process.execPath, ['-e', script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const { stdout } = await capture(child);
    expect(JSON.parse(stdout)).toEqual([null, null, 'kept']);
    const exec = await execEngine(process.execPath, ['-e', script], { env });
    expect(JSON.parse(exec.stdout)).toEqual([null, null, 'kept']);
    // The caller's env object is not modified.
    expect(env.OPENCLAW_SERVER_TOKEN).toBe('server-secret');
  });

  it('keeps the server token out when the engine inherits process.env', async () => {
    const script = 'process.stdout.write(String(process.env.OPENCLAW_SERVER_TOKEN))';
    const saved = process.env.OPENCLAW_SERVER_TOKEN;
    process.env.OPENCLAW_SERVER_TOKEN = 'server-secret';
    try {
      const { stdout } = await capture(
        spawnEngine(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] }),
      );
      expect(stdout).toBe('undefined');
      expect((await execEngine(process.execPath, ['-e', script])).stdout).toBe('undefined');
      expect(process.env.OPENCLAW_SERVER_TOKEN).toBe('server-secret');
    } finally {
      if (saved === undefined) delete process.env.OPENCLAW_SERVER_TOKEN;
      else process.env.OPENCLAW_SERVER_TOKEN = saved;
    }
  });

  it.runIf(isWin)('keeps argv intact through a .cmd shim in a path with spaces', async () => {
    const { cmdPath, dir } = writeCmdFixture();
    try {
      // No unbalanced quotes or newlines: documented cmd.exe limits.
      // The shim forwards `%*` to node, so argv[0] is the echo script itself.
      const expected = [...SAFE_ARGS, ''];
      const child = spawnEngine(cmdPath, expected, { stdio: ['ignore', 'pipe', 'pipe'] });
      const { code, stdout, stderr } = await capture(child);
      expect(`${code} ${stderr}`).toBe('0 ');
      const parsed = JSON.parse(stdout) as { argv: string[] };
      expect(parsed.argv).toEqual([join(dir, 'echo-argv.cjs'), ...expected]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.runIf(isWin && hasShim('codex'))('launches the real codex npm shim', async () => {
    const { stdout, stderr } = await execEngine('codex', ['--version'], { timeout: 30_000 });
    expect(`${stdout}${stderr}`).toMatch(/codex/i);
  });

  it.runIf(isWin && hasShim('opencode'))('launches the real opencode npm shim', async () => {
    const { stdout, stderr } = await execEngine('opencode', ['--version'], { timeout: 30_000 });
    expect(`${stdout}${stderr}`).toMatch(/\d+\.\d+/);
  });
});

describe('execEngine', () => {
  it('captures stdout/stderr and resolves on exit 0', async () => {
    const res = await execEngine(process.execPath, ['-e', 'console.log("out");console.error("err")']);
    expect(res.stdout).toContain('out');
    expect(res.stderr).toContain('err');
  });

  it('rejects on non-zero exit with code, stdout and stderr attached', async () => {
    const err = await execEngine(process.execPath, ['-e', 'console.log("o");console.error("e");process.exit(3)']).then(
      () => null,
      (e: unknown) => e as Error & { code: number; stdout: string; stderr: string },
    );
    expect(err).not.toBeNull();
    expect(err?.code).toBe(3);
    expect(err?.stdout).toContain('o');
    expect(err?.stderr).toContain('e');
  });

  it('rejects on timeout', async () => {
    const err = await execEngine(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { timeout: 500 }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toMatch(/timed out/);
  });

  it('rejects on maxBuffer overrun', async () => {
    const err = await execEngine(process.execPath, ['-e', 'console.log("x".repeat(100000))'], {
      maxBuffer: 1024,
    }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err?.message).toMatch(/maxBuffer/);
  });

  it('keeps a character split across two chunks', async () => {
    const script =
      'const b = Buffer.from("你"); for (const s of [process.stdout, process.stderr]) s.write(b.subarray(0, 1));' +
      'setTimeout(() => { for (const s of [process.stdout, process.stderr]) s.write(b.subarray(1)); }, 100);';
    expect(await execEngine(process.execPath, ['-e', script])).toEqual({ stdout: '你', stderr: '你' });
  });

  it('rejects when the binary does not exist', async () => {
    const err = await execEngine('clawo-definitely-missing-binary-xyz', []).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).not.toBeNull();
  });
});

describe('an engine that cannot be started', () => {
  const failure = (bin: string, options: Parameters<typeof spawnEngine>[2] = {}) =>
    new Promise<string>((resolve) => {
      spawnEngine(bin, [], { stdio: 'ignore', ...options }).on('error', (e) => resolve(e.message));
    });
  const empty = { env: { PATH: '/clawo-no-such-dir' } };

  it('says the CLI is not on the PATH, and the variable that names it', async () => {
    const said = await failure('codex', empty);
    expect(said).toMatch(/^spawn codex ENOENT/);
    expect(said).toMatch(/not found on the PATH of the clawo process/);
    expect(said).toContain('CODEX_BIN');
    expect(await failure('some-agent', empty)).not.toMatch(/_BIN/);
    await expect(execEngine('grok', [], empty)).rejects.toThrow(/spawn grok ENOENT.*GROK_BIN/);
  });

  it('is told from an error that only quotes such a failure', async () => {
    const said = [
      await failure('codex', empty),
      await failure('some-agent', empty),
      await failure('/clawo-no-such-dir/codex'),
      await failure(process.execPath, { cwd: '/clawo-no-such-dir' }),
      'spawn /opt/agy EACCES',
    ];
    expect(said.filter((m) => !isSpawnFailure(m))).toEqual([]);
    expect(isSpawnFailure('spawn npx ENOENT\nreset')).toBe(false);
    expect(isSpawnFailure(`exited with code 1: ${said[0]}`)).toBe(false);
  });

  it('names a launcher that is missing, not the engine it runs', async () => {
    const said = await failure('codex', { ...empty, launcher: ['sandbox-xyz', 'task'] });
    expect(said).toMatch(/spawn sandbox-xyz ENOENT.*sandbox-xyz was not found/);
    expect(said).not.toContain('CODEX_BIN');
  });

  it('names a path that does not exist, and a working directory that does not', async () => {
    expect(await failure('/clawo-no-such-dir/codex')).toMatch(/ENOENT: there is no such file/);
    const said = await failure(process.execPath, { cwd: '/clawo-no-such-dir' });
    expect(said).toMatch(/ENOENT.*working directory \/clawo-no-such-dir does not exist/);
  });
});

describe('isWindowsBatchTarget', () => {
  const realPlatform = process.platform;

  it('is always false off Windows', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    try {
      expect(isWindowsBatchTarget('codex')).toBe(false);
      expect(isWindowsBatchTarget('codex.cmd')).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', { value: realPlatform });
    }
  });

  it.runIf(isWin)('classifies shims and executables via PATH lookup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clawo batchdetect-'));
    try {
      writeFileSync(join(dir, 'only-cmd.cmd'), '@echo off', 'utf8');
      writeFileSync(join(dir, 'only-exe.exe'), 'MZ', 'utf8');
      writeFileSync(join(dir, 'both'), '#!/bin/sh', 'utf8');
      writeFileSync(join(dir, 'both.cmd'), '@echo off', 'utf8');
      const env = { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
      expect(isWindowsBatchTarget('only-cmd', env)).toBe(true);
      expect(isWindowsBatchTarget('only-exe', env)).toBe(false);
      expect(isWindowsBatchTarget('both', env)).toBe(true);
      expect(isWindowsBatchTarget('missing-tool', env)).toBe(false);
      expect(isWindowsBatchTarget(join(dir, 'only-cmd.cmd'), env)).toBe(true);
      expect(isWindowsBatchTarget(join(dir, 'only-exe.exe'), env)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('argv cmd.exe cannot carry', () => {
  it('keeps newlines intact through a direct executable', async () => {
    const child = spawnEngine(process.execPath, ['-e', ECHO_SCRIPT, 'line1\nline2\r\nline3'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const { code, stdout } = await capture(child);
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout) as { argv: string[] };
    expect(parsed.argv).toEqual(['line1\nline2\r\nline3']);
  });

  // cmd.exe cuts an argument at a newline and mis-splits an unbalanced quote,
  // so such argv is refused before spawning rather than delivered altered.
  // Platform and PATH are faked, so this runs on every OS.
  it.each([
    ['a newline', 'line1\nline2'],
    ['an unbalanced quote', 'say "hi'],
  ])('refuses %s for a batch target', (_label, arg) => {
    const realPlatform = process.platform;
    const dir = mkdtempSync(join(tmpdir(), 'clawo-batchrefuse-'));
    writeFileSync(join(dir, 'shim.cmd'), '@echo off', 'utf8');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const env = { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
      expect(() => spawnEngine('shim', ['run', arg], { env })).toThrow(/cmd\.exe/);
    } finally {
      Object.defineProperty(process, 'platform', { value: realPlatform });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // With a launcher the process spawned is the launcher, so it is the launcher
  // that decides whether the whole argv — engine and prompt included — goes
  // through cmd.exe.
  it.each([
    ['a newline', 'line1\nline2'],
    ['an unbalanced quote', 'say "hi'],
  ])('refuses %s when the launcher is a batch target', (_label, arg) => {
    const realPlatform = process.platform;
    const dir = mkdtempSync(join(tmpdir(), 'clawo-batchrefuse-'));
    writeFileSync(join(dir, 'sandbox.cmd'), '@echo off', 'utf8');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const env = { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
      expect(() => spawnEngine(process.execPath, ['run', arg], { env, launcher: ['sandbox', 'task'] })).toThrow(
        /cmd\.exe/,
      );
    } finally {
      Object.defineProperty(process, 'platform', { value: realPlatform });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
