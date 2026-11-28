/**
 * `clawo-mcp` as a host runs it: a process on stdio. When the host closes its
 * stdin (MCP's stdio shutdown) or signals it, the server stops the sessions it
 * started before it exits, so no engine process or file of secrets outlives it.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../../bin/mcp-server.ts', import.meta.url));

const dirs: string[] = [];
const procs: ChildProcess[] = [];
/** What a failing test would leave behind: the fake engine's process and its MCP config directory. */
const engines: Array<{ pid: number; dir: string }> = [];
afterEach(() => {
  for (const p of procs.splice(0)) if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
  for (const e of engines.splice(0)) {
    if (alive(e.pid)) process.kill(e.pid, 'SIGKILL');
    fs.rmSync(e.dir, { recursive: true, force: true });
  }
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A `claude` that reports its pid and arguments, says it is ready, and runs until it is stopped. */
function fakeClaude(dir: string): { bin: string; out: string } {
  const out = path.join(dir, 'claude.json');
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(
    bin,
    `#!${process.execPath}\n` +
      `if (process.argv.includes('--version')) { console.log('2.1.332 (Claude Code)'); process.exit(0); }\n` +
      `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }));\n` +
      `process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'fake-1' }) + '\\n');\n` +
      `setInterval(() => {}, 1000);\n`,
    { mode: 0o755 },
  );
  return { bin, out };
}

/** Start clawo-mcp, start a Claude session with an MCP server through it, and return what the session runs. */
async function serverWithSession(): Promise<{ proc: ChildProcess; claudePid: number; mcpConfig: string }> {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'clawo-mcp-shutdown-'));
  dirs.push(dir);
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const claude = fakeClaude(dir);
  const proc = spawn(process.execPath, ['--import', 'tsx', SERVER], {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CLAWO_RUNS_DIR: path.join(home, 'runs'),
      CLAWO_WF_DIR: path.join(home, 'wf'),
      CLAUDE_BIN: claude.bin,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  procs.push(proc);
  let stdout = '';
  proc.stdout!.on('data', (d: Buffer) => (stdout += d.toString()));
  const reply = (id: number) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no reply ${id}: ${stdout}`)), 20_000);
      const check = () => {
        for (const line of stdout.split('\n')) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as { id?: number };
          if (msg.id === id) {
            clearTimeout(timer);
            proc.stdout!.off('data', check);
            resolve(msg as Record<string, unknown>);
            return;
          }
        }
      };
      proc.stdout!.on('data', check);
      check();
    });
  const send = (msg: Record<string, unknown>) => proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  send({
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
  });
  await reply(1);
  send({ method: 'notifications/initialized' });
  send({
    id: 2,
    method: 'tools/call',
    params: {
      name: 'session_start',
      arguments: {
        name: 'probe',
        engine: 'claude',
        cwd: dir,
        noSessionPersistence: true,
        mcpServers: { docs: { command: 'docs-mcp', env: { DOCS_TOKEN: 'secret-1' } } },
      },
    },
  });
  const started = (await reply(2)) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  expect(started.result?.isError, started.result?.content?.[0]?.text).toBeFalsy();
  const ran = JSON.parse(fs.readFileSync(claude.out, 'utf8')) as { pid: number; argv: string[] };
  const mcpConfig = ran.argv[ran.argv.indexOf('--mcp-config') + 1];
  engines.push({ pid: ran.pid, dir: path.dirname(mcpConfig) });
  expect(fs.readFileSync(mcpConfig, 'utf8')).toContain('secret-1');
  return { proc, claudePid: ran.pid, mcpConfig };
}

const exited = (proc: ChildProcess) =>
  new Promise<number | null>((resolve) => {
    if (proc.exitCode !== null) resolve(proc.exitCode);
    else proc.once('exit', (code) => resolve(code));
  });

describe('clawo-mcp', () => {
  it('stops its sessions and exits when the host closes its stdin', { timeout: 60_000 }, async () => {
    const { proc, claudePid, mcpConfig } = await serverWithSession();
    expect(alive(claudePid)).toBe(true);
    proc.stdin!.end();
    expect(await exited(proc)).toBe(0);
    await expect.poll(() => alive(claudePid), { timeout: 10_000 }).toBe(false);
    expect(fs.existsSync(path.dirname(mcpConfig))).toBe(false);
  });

  it('stops its sessions and exits on SIGTERM', { timeout: 60_000 }, async () => {
    const { proc, claudePid, mcpConfig } = await serverWithSession();
    proc.kill('SIGTERM');
    expect(await exited(proc)).toBe(0);
    await expect.poll(() => alive(claudePid), { timeout: 10_000 }).toBe(false);
    expect(fs.existsSync(path.dirname(mcpConfig))).toBe(false);
  });
});
