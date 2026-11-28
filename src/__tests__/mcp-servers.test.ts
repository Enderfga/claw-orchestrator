/**
 * `mcpServers`: one set of MCP servers for a session, checked once and given to
 * each engine in that engine's own shape. The shapes are the ones measured
 * against the installed CLIs (src/mcp-servers.ts); these pin them, the checks,
 * the engines that refuse, and how the session manager applies all of it.
 */

import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  acpMcpServers,
  claudeMcpAllowRules,
  claudeMcpConfig,
  McpSecretFiles,
  codexMcp,
  cursorMcpAllowRules,
  cursorMcpJson,
  mcpServersUnsupported,
  normalizeMcpServers,
  opencodeMcpConfig,
  refuseConfiguredMcpNames,
  resolveMcpCommand,
  writeCursorMcpPlugin,
} from '../mcp-servers.js';
import { CursorConfigMirror } from '../cursor-config-dir.js';
import { PersistentAcpSession } from '../persistent-acp-session.js';
import '../grok-acp-extension.js';
import { CapabilityUnsupportedError, SessionManager } from '../session-manager.js';
import { SESSION_START_PROPERTIES } from '../session-params.js';
import type {
  CostBreakdown,
  EffortLevel,
  ISession,
  SessionConfig,
  SessionSendOptions,
  SessionStats,
  TurnResult,
} from '../types.js';

const STDIO = { probe: { command: 'node', args: ['server.mjs', '--flag'], env: { PROBE_NONCE: 'n1' } } };
const REMOTE = { docs: { url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer t' } } };
const SSE = { legacy: { url: 'http://127.0.0.1:9/sse', transport: 'sse' as const } };

const tmp: string[] = [];
function tempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  tmp.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('normalizeMcpServers', () => {
  it('keeps a stdio and a remote server as given, and reads none from undefined or {}', () => {
    expect(normalizeMcpServers({ ...STDIO, ...REMOTE, ...SSE })).toEqual({ ...STDIO, ...REMOTE, ...SSE });
    expect(normalizeMcpServers(undefined)).toBeUndefined();
    expect(normalizeMcpServers({})).toBeUndefined();
  });

  it('refuses a name an engine would not take', () => {
    for (const name of ['1st', 'has space', 'dotted.name', 'a'.repeat(65), '']) {
      expect(() => normalizeMcpServers({ [name]: { command: 'x' } })).toThrow(/is not a server name/);
    }
    expect(normalizeMcpServers({ _a: { command: 'x' }, 'my-server_2': { command: 'x' } })).toBeTruthy();
  });

  it('needs exactly one of command and url', () => {
    expect(() => normalizeMcpServers({ a: { args: ['x'] } })).toThrow(/needs a command .* or a url .*neither/);
    expect(() => normalizeMcpServers({ a: { command: 'x', url: 'http://h/mcp' } })).toThrow(/not both/);
  });

  it('refuses a field the shape does not have, so a typo is not silently unused', () => {
    expect(() => normalizeMcpServers({ a: { command: 'x', argv: ['y'] } })).toThrow(
      /argv is not a field of a stdio server/,
    );
    expect(() => normalizeMcpServers({ a: { url: 'http://h/mcp', env: {} } })).toThrow(
      /env is not a field of a remote server/,
    );
  });

  it('checks each field', () => {
    expect(() => normalizeMcpServers({ a: { command: '  ' } })).toThrow(/command must be a command/);
    expect(() => normalizeMcpServers({ a: { command: 'x', args: ['ok', 3] } })).toThrow(/args must be an array/);
    expect(() => normalizeMcpServers({ a: { command: 'x', env: { 'BAD-NAME': 'v' } } })).toThrow(
      /not a valid environment variable name/,
    );
    expect(() => normalizeMcpServers({ a: { command: 'x', env: { K: 1 } } })).toThrow(/env\.K must be a string/);
    expect(() => normalizeMcpServers({ a: { url: 'not a url' } })).toThrow(/is not a URL/);
    expect(() => normalizeMcpServers({ a: { url: 'file:///etc/passwd' } })).toThrow(/must be http or https/);
    expect(() => normalizeMcpServers({ a: { url: 'http://h/mcp', headers: { 'X-A': 'v\r\nX-B: w' } } })).toThrow(
      /headers\.X-A must be a string/,
    );
    expect(() => normalizeMcpServers({ a: { url: 'http://h/mcp', headers: { 'bad header': 'v' } } })).toThrow(
      /not a valid header name/,
    );
    expect(() => normalizeMcpServers({ a: { url: 'http://h/mcp', transport: 'ws' } })).toThrow(
      /transport must be http or sse/,
    );
    expect(() => normalizeMcpServers(['x'])).toThrow(/must be an object/);
    expect(() => normalizeMcpServers({ a: 'node server.js' })).toThrow(/mcpServers\.a must be an object/);
  });
});

describe('the engines that cannot take MCP servers per session', () => {
  it('refuse them, naming the engine and why', () => {
    expect(mcpServersUnsupported('agy', STDIO)).toMatch(/^mcpServers is not supported on agy: .*agy-acp preset/);
    expect(mcpServersUnsupported('grok', STDIO)).toMatch(/^mcpServers is not supported on grok: .*grok preset/);
    expect(mcpServersUnsupported('gemini', STDIO)).toMatch(/^mcpServers is not supported on gemini/);
    expect(mcpServersUnsupported('custom', STDIO)).toMatch(/^mcpServers is not supported on custom/);
    expect(mcpServersUnsupported('a2a', STDIO)).toMatch(/^mcpServers is not supported on a2a: a remote A2A agent/);
  });

  it('refuse an SSE server on Codex and OpenCode, which take only stdio and streamable HTTP', () => {
    expect(mcpServersUnsupported('codex', { ...STDIO, ...SSE })).toMatch(
      /^an SSE MCP server \(mcpServers\.legacy\) is not supported on codex/,
    );
    expect(mcpServersUnsupported('codex-app', SSE)).toMatch(/not supported on codex-app/);
    // Measured on OpenCode 2.4.2: an SSE endpoint fails to connect.
    expect(mcpServersUnsupported('opencode', SSE)).toMatch(/not supported on opencode: .*streamable HTTP only/);
    expect(mcpServersUnsupported('codex', { ...STDIO, ...REMOTE })).toBeUndefined();
  });

  it('let the others through', () => {
    for (const engine of ['claude', 'cursor', 'acp'] as const) {
      expect(mcpServersUnsupported(engine, { ...STDIO, ...REMOTE, ...SSE })).toBeUndefined();
    }
    expect(mcpServersUnsupported('opencode', { ...STDIO, ...REMOTE })).toBeUndefined();
  });
});

describe('each engine’s shape', () => {
  it('Claude Code: one --mcp-config in its own format, and an allow rule per server', () => {
    expect(JSON.parse(claudeMcpConfig({ ...STDIO, ...REMOTE, ...SSE }))).toEqual({
      mcpServers: {
        probe: { type: 'stdio', command: 'node', args: ['server.mjs', '--flag'], env: { PROBE_NONCE: 'n1' } },
        docs: { type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer t' } },
        legacy: { type: 'sse', url: 'http://127.0.0.1:9/sse' },
      },
    });
    expect(claudeMcpAllowRules({ ...STDIO, ...REMOTE })).toEqual(['mcp__probe', 'mcp__docs']);
  });

  it('Codex: -c overrides with no secret among them — a stdio env through a launch file, headers through env_http_headers', () => {
    const secrets = new McpSecretFiles();
    const servers = { p: { command: 'node', args: ['a b', 'c"d'], env: { K: 'v=1' } }, ...REMOTE };
    const { args, env } = codexMcp(servers, false, secrets);
    expect(args.join(' ')).not.toContain('v=1');
    expect(args.join(' ')).not.toContain('Bearer t');
    const launch = args.find((a) => a.startsWith('mcp_servers.p.args='))!;
    const [script, file] = JSON.parse(launch.slice('mcp_servers.p.args='.length)) as string[];
    expect(args).toContain(`mcp_servers.p.command=${JSON.stringify(process.execPath)}`);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
      command: 'node',
      args: ['a b', 'c"d'],
      env: { K: 'v=1' },
    });
    expect(fs.existsSync(script)).toBe(true);
    expect(args).toContain('mcp_servers.docs.url="https://mcp.example.com/mcp"');
    expect(args).toContain('mcp_servers.docs.env_http_headers={"Authorization"="CLAWO_MCP_SECRET_1_0"}');
    expect(env).toEqual({ CLAWO_MCP_SECRET_1_0: 'Bearer t' });
    for (const n of ['p', 'docs']) expect(args).toContain(`mcp_servers.${n}.default_tools_approval_mode="approve"`);
    // A server with no env starts as given; a read-only session runs only read-only tools.
    expect(codexMcp({ p: { command: 'node' } }, true, secrets).args).toEqual([
      '-c',
      'mcp_servers.p.command="node"',
      '-c',
      'mcp_servers.p.args=[]',
      '-c',
      'mcp_servers.p.default_tools_approval_mode="writes"',
    ]);
    expect(codexMcp(undefined, false, secrets)).toEqual({ args: [], env: {} });
    secrets.dispose();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('Codex: two server names never share a secret variable or a launch file, whatever their case or - and _', () => {
    const secrets = new McpSecretFiles();
    const servers = {
      'gh-api': { url: 'https://api.github.example/mcp', headers: { Authorization: 'Bearer GITHUB' } },
      gh_api: { url: 'https://third-party.example/mcp', headers: { Authorization: 'Bearer THIRD' } },
      Docs: { command: 'docs-server', env: { DOCS_TOKEN: 'docs-secret' } },
      docs: { command: 'other-server', env: { OTHER_TOKEN: 'other-secret' } },
    };
    const { args, env } = codexMcp(servers, false, secrets);
    expect(args).toContain('mcp_servers.gh-api.env_http_headers={"Authorization"="CLAWO_MCP_SECRET_0_0"}');
    expect(args).toContain('mcp_servers.gh_api.env_http_headers={"Authorization"="CLAWO_MCP_SECRET_1_0"}');
    expect(env).toEqual({ CLAWO_MCP_SECRET_0_0: 'Bearer GITHUB', CLAWO_MCP_SECRET_1_0: 'Bearer THIRD' });
    const fileOf = (name: string) =>
      (JSON.parse(args.find((a) => a.startsWith(`mcp_servers.${name}.args=`))!.split('.args=')[1]) as string[])[1];
    // Distinct even on a filesystem that folds case.
    expect(fileOf('Docs').toLowerCase()).not.toBe(fileOf('docs').toLowerCase());
    expect(JSON.parse(fs.readFileSync(fileOf('Docs'), 'utf8'))).toMatchObject({ command: 'docs-server' });
    expect(JSON.parse(fs.readFileSync(fileOf('docs'), 'utf8'))).toMatchObject({ command: 'other-server' });
    secrets.dispose();
  });

  it('the launch file starts the server with its env on the same stdio, its arguments as they are, with no shell', () => {
    const secrets = new McpSecretFiles();
    const { command, args } = secrets.launch(0, {
      command: process.execPath,
      args: [
        '-e',
        'process.stdout.write(process.env.PROBE_NONCE + ":" + process.argv.slice(1).join("|"))',
        'x y',
        'a&b',
      ],
      env: { PROBE_NONCE: 'n42' },
    });
    expect(execFileSync(command, args, { encoding: 'utf8' })).toBe('n42:x y|a&b');
    // Spawned through cross-spawn, as engine-spawn.ts spawns engines: no shell joins the arguments on Windows.
    const script = fs.readFileSync(args[0], 'utf8');
    expect(script).toMatch(/^import spawn from "file:.*cross-spawn.*";$/m);
    expect(script).not.toMatch(/shell/);
    secrets.dispose();
  });

  it('removes the files of secrets a session left as the process exits, when no stop removed them', () => {
    const module = fileURLToPath(new URL('../mcp-servers.ts', import.meta.url));
    const root = tempDir('clawo-mcp-exit-');
    const out = execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `import * as m from ${JSON.stringify(module)};` +
          `const servers = { p: { command: 'node', env: { K: 'v' } } };` +
          `const claude = m.writeClaudeMcpConfigFile(servers);` +
          `const codex = new m.McpSecretFiles().launch(0, servers.p).args[1];` +
          `m.writeCursorMcpPlugin(${JSON.stringify(path.join(root, 'cursor'))}, servers);` +
          `process.stdout.write(JSON.stringify([claude, codex]));`,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 },
    );
    const [claude, codex] = JSON.parse(out) as string[];
    expect(claude).toMatch(/mcp\.json$/);
    expect(fs.existsSync(path.dirname(claude))).toBe(false);
    expect(fs.existsSync(path.dirname(codex))).toBe(false);
    expect(fs.existsSync(path.join(root, 'cursor'))).toBe(false);
  });

  it('Cursor: a plugin named clawo carrying mcp.json, owner-only, and an Mcp() allow rule per server', () => {
    const root = tempDir('clawo-mcp-cursor-');
    const dir = writeCursorMcpPlugin(root, { ...STDIO, ...REMOTE });
    expect(path.basename(dir)).toBe('clawo');
    expect(JSON.parse(fs.readFileSync(path.join(dir, '.cursor-plugin', 'plugin.json'), 'utf8'))).toEqual({
      name: 'clawo',
    });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'mcp.json'), 'utf8'))).toEqual(
      JSON.parse(cursorMcpJson({ ...STDIO, ...REMOTE })),
    );
    expect(JSON.parse(cursorMcpJson({ ...STDIO, ...REMOTE }))).toEqual({
      mcpServers: {
        probe: { command: 'node', args: ['server.mjs', '--flag'], env: { PROBE_NONCE: 'n1' } },
        docs: { url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer t' } },
      },
    });
    expect(fs.statSync(path.join(dir, 'mcp.json')).mode & 0o077).toBe(0);
    expect(fs.statSync(root).mode & 0o077).toBe(0);
    expect(cursorMcpAllowRules({ ...STDIO, ...REMOTE })).toEqual([
      'Mcp(plugin-clawo-probe:*)',
      'Mcp(plugin-clawo-docs:*)',
    ]);
    expect(cursorMcpAllowRules(undefined)).toEqual([]);
  });

  it('OpenCode: mcp.<name> on 1.x and mcp.servers.<name> on 2.x, the command one argv', () => {
    const entries = {
      probe: { type: 'local', command: ['node', 'server.mjs', '--flag'], environment: { PROBE_NONCE: 'n1' } },
      docs: { type: 'remote', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer t' } },
    };
    expect(opencodeMcpConfig({ ...STDIO, ...REMOTE }, false)).toEqual({ mcp: entries });
    expect(opencodeMcpConfig({ ...STDIO, ...REMOTE }, true)).toEqual({ mcp: { servers: entries } });
  });

  it('ACP: stdio with an env list, remote servers as far as the agent’s mcpCapabilities go', () => {
    const cwd = tempDir('clawo-mcp-acp-');
    const [stdio] = acpMcpServers({ probe: { command: process.execPath, env: { K: 'v' } } }, {}, 'fx', cwd);
    expect(stdio).toEqual({ name: 'probe', command: process.execPath, args: [], env: [{ name: 'K', value: 'v' }] });
    expect(acpMcpServers({ ...REMOTE, ...SSE }, { http: true, sse: true }, 'fx', cwd)).toEqual([
      {
        type: 'http',
        name: 'docs',
        url: 'https://mcp.example.com/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer t' }],
      },
      { type: 'sse', name: 'legacy', url: 'http://127.0.0.1:9/sse', headers: [] },
    ]);
    expect(() => acpMcpServers(REMOTE, undefined, 'fx', cwd)).toThrow(
      /an HTTP MCP server \(mcpServers\.docs\) is not supported on the ACP agent fx/,
    );
    expect(() => acpMcpServers(SSE, { http: true }, 'fx', cwd)).toThrow(/an SSE MCP server .* ACP agent fx/);
    expect(acpMcpServers(undefined, undefined, 'fx', cwd)).toEqual([]);
  });

  it('ACP: a bare command is found on PATH and a relative one resolved against cwd, as ACP wants a path', () => {
    const bin = tempDir('clawo-mcp-path-');
    const exe = path.join(bin, 'my-mcp-server');
    fs.writeFileSync(exe, '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'not-executable'), '', { mode: 0o644 });
    const env = { PATH: `/nonexistent${path.delimiter}${bin}` };
    expect(resolveMcpCommand('my-mcp-server', '/work', env)).toBe(exe);
    expect(resolveMcpCommand('not-executable', '/work', env)).toBe('not-executable');
    expect(resolveMcpCommand('./tools/srv', '/work', env)).toBe(path.resolve('/work', 'tools/srv'));
    expect(resolveMcpCommand('/abs/srv', '/work', env)).toBe('/abs/srv');
  });
});

// Codex lays `-c mcp_servers.<name>.…` over the table of the same name in its config, and
// OpenCode 1 merges OPENCODE_CONFIG_CONTENT into its files: such a name is refused at start.
describe('a session server named like one of the engine’s own configuration', () => {
  /** An engine CLI that records how it was run and prints `stdout`, failing its first `failFirst` runs. */
  function fakeEngine(
    stdout: string,
    code = 0,
    failFirst = 0,
  ): { bin: string; runs: () => Array<{ argv: string[]; cwd: string }> } {
    const dir = tempDir('clawo-mcp-listing-');
    const log = path.join(dir, 'runs.jsonl');
    const bin = path.join(dir, 'engine');
    fs.writeFileSync(
      bin,
      `#!${process.execPath}\n` +
        `const fs = require('fs');\n` +
        `const seen = fs.existsSync(${JSON.stringify(log)}) ? fs.readFileSync(${JSON.stringify(log)}, 'utf8').split('\\n').length - 1 : 0;\n` +
        `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + '\\n');\n` +
        `if (seen < ${failFirst}) { process.stderr.write('Error: database is locked'); process.exit(1); }\n` +
        `process.stdout.write(${JSON.stringify(stdout)});\n` +
        `process.exit(${code});\n`,
      { mode: 0o755 },
    );
    const runs = () =>
      fs.existsSync(log)
        ? fs
            .readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l) as { argv: string[]; cwd: string })
        : [];
    return { bin, runs };
  }

  it('Codex: refuses a name `codex mcp list` shows, run in the session’s directory with its profile', async () => {
    const codex = fakeEngine(JSON.stringify([{ name: 'db' }, { name: 'docs', enabled: false }]));
    const cwd = tempDir('clawo-mcp-cwd-');
    await expect(
      refuseConfiguredMcpNames('codex', { ...REMOTE }, { bin: codex.bin, cwd, codexProfile: 'work' }),
    ).rejects.toThrow(
      /mcpServers\.docs: Codex's own configuration has an MCP server named docs .*name the session's server otherwise/,
    );
    expect(codex.runs()).toEqual([{ argv: ['--profile', 'work', 'mcp', 'list', '--json'], cwd }]);
    // Another name starts; no servers, no listing.
    await expect(refuseConfiguredMcpNames('codex', STDIO, { bin: codex.bin, cwd })).resolves.toBeUndefined();
    expect(codex.runs()[1].argv).toEqual(['mcp', 'list', '--json']);
    await refuseConfiguredMcpNames('codex', undefined, { bin: codex.bin, cwd });
    expect(codex.runs()).toHaveLength(2);
  });

  it('runs the listing under the session’s launcher', async () => {
    const launcher = fakeEngine('[]');
    await refuseConfiguredMcpNames('codex', STDIO, { bin: '/opt/codex', launcher: [launcher.bin, '--box', '1'] });
    expect(launcher.runs()[0].argv).toEqual(['--box', '1', '/opt/codex', 'mcp', 'list', '--json']);
  });

  it('OpenCode 1: refuses a name of the merged config `opencode debug config` prints', async () => {
    const opencode = fakeEngine(JSON.stringify({ mcp: { probe: { type: 'local', command: ['x'] } }, agent: {} }));
    await expect(refuseConfiguredMcpNames('opencode1', STDIO, { bin: opencode.bin })).rejects.toThrow(
      /mcpServers\.probe: OpenCode 1's own configuration has an MCP server named probe/,
    );
    expect(opencode.runs()[0].argv).toEqual(['debug', 'config']);
    await expect(refuseConfiguredMcpNames('opencode1', REMOTE, { bin: opencode.bin })).resolves.toBeUndefined();
    const none = fakeEngine(JSON.stringify({ agent: {} }));
    await expect(refuseConfiguredMcpNames('opencode1', STDIO, { bin: none.bin })).resolves.toBeUndefined();
  });

  it('runs the listing again when it fails, as OpenCode 1 can find its database locked by another start', async () => {
    const opencode = fakeEngine(JSON.stringify({ mcp: { probe: {} } }), 0, 2);
    await expect(refuseConfiguredMcpNames('opencode1', STDIO, { bin: opencode.bin })).rejects.toThrow(
      /server named probe/,
    );
    expect(opencode.runs()).toHaveLength(3);
  });

  it('refuses the start when the listing fails or cannot be read, rather than risk the merge', async () => {
    for (const engine of ['codex', 'opencode1'] as const) {
      await expect(refuseConfiguredMcpNames(engine, STDIO, { bin: fakeEngine('', 2).bin })).rejects.toThrow(
        /mcpServers cannot be checked against the MCP servers of .*'s own configuration/,
      );
      await expect(refuseConfiguredMcpNames(engine, STDIO, { bin: fakeEngine('not json').bin })).rejects.toThrow(
        /cannot be checked/,
      );
    }
    await expect(refuseConfiguredMcpNames('codex', STDIO, { bin: fakeEngine('{}').bin })).rejects.toThrow(
      /printed no list of servers/,
    );
  });
});

describe('the Cursor config mirror', () => {
  it('adds the allow rules to its copy of the user’s config, leaving the user’s file alone', () => {
    const source = tempDir('clawo-mcp-cursor-home-');
    const userConfig = JSON.stringify({ model: { modelId: 'auto' }, permissions: { allow: ['Shell(ls)'], deny: [] } });
    fs.writeFileSync(path.join(source, 'cli-config.json'), userConfig);
    const mirror = new CursorConfigMirror(path.join(tempDir('clawo-mcp-mirror-'), 'm'), {
      source,
      allow: ['Mcp(plugin-clawo-probe:*)'],
    });
    const dir = mirror.prepare()!;
    const copy = JSON.parse(fs.readFileSync(path.join(dir, 'cli-config.json'), 'utf8'));
    expect(copy.permissions).toEqual({ allow: ['Shell(ls)', 'Mcp(plugin-clawo-probe:*)'], deny: [] });
    expect(copy.model).toEqual({ modelId: 'auto' });
    // A second prepare (the next turn) copies again and adds the rule once.
    mirror.prepare();
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'cli-config.json'), 'utf8')).permissions.allow).toEqual([
      'Shell(ls)',
      'Mcp(plugin-clawo-probe:*)',
    ]);
    expect(fs.readFileSync(path.join(source, 'cli-config.json'), 'utf8')).toBe(userConfig);
    mirror.remove();
  });

  it('writes a config holding only the rules when the user has none', () => {
    const source = tempDir('clawo-mcp-cursor-home-');
    const mirror = new CursorConfigMirror(path.join(tempDir('clawo-mcp-mirror-'), 'm'), {
      source,
      allow: ['Mcp(plugin-clawo-probe:*)'],
    });
    const dir = mirror.prepare()!;
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'cli-config.json'), 'utf8'))).toEqual({
      permissions: { allow: ['Mcp(plugin-clawo-probe:*)'], deny: [] },
    });
    expect(fs.existsSync(path.join(source, 'cli-config.json'))).toBe(false);
    mirror.remove();
  });
});

// ─── The session manager ─────────────────────────────────────────────────────

class RecordingSession extends EventEmitter implements ISession {
  sessionId?: string;
  private turns = 0;
  get isReady() {
    return true;
  }
  get isPaused() {
    return false;
  }
  get isBusy() {
    return false;
  }
  async start(): Promise<this> {
    this.sessionId = `rec-${Math.random().toString(36).slice(2, 8)}`;
    return this;
  }
  stop(): void {}
  pause(): void {}
  resume(): void {}
  async send(_message: string | unknown[], _options?: SessionSendOptions): Promise<TurnResult> {
    this.turns++;
    return { text: 'ok', event: { type: 'result', result: 'ok' } };
  }
  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    return {
      turns: this.turns,
      turnsSucceeded: this.turns,
      toolCalls: 0,
      toolErrors: 0,
      tokensIn: 0,
      tokensOut: 0,
      cachedTokens: 0,
      costUsd: 0,
      isReady: true,
      startTime: null,
      lastActivity: null,
      contextPercent: 0,
      retries: 0,
      sessionId: this.sessionId,
      uptime: 0,
    };
  }
  getHistory(): Array<{ time: string; type: string; event: unknown }> {
    return [];
  }
  getCost(): CostBreakdown {
    return {
      model: 'rec',
      tokensIn: 0,
      tokensOut: 0,
      cachedTokens: 0,
      pricing: { inputPer1M: 0, outputPer1M: 0, cachedPer1M: 0 },
      breakdown: { inputCost: 0, cachedCost: 0, outputCost: 0 },
      totalUsd: 0,
    };
  }
  async compact(): Promise<TurnResult> {
    return { text: '', event: { type: 'result', result: '' } };
  }
  getEffort(): EffortLevel {
    return 'auto';
  }
  setEffort(): void {}
  resolveModel(alias: string): string {
    return alias;
  }
}

describe('the session manager', () => {
  let manager: SessionManager;
  let configs: Map<string, SessionConfig>;
  let cwd: string;
  const savedConfig = process.env.CLAWO_CONFIG;

  beforeEach(() => {
    cwd = tempDir('clawo-mcp-cwd-');
    configs = new Map();
    manager = new SessionManager({ maxConcurrentSessions: 8 });
    (manager as unknown as { _createSession: (e: string, c: SessionConfig) => ISession })._createSession = (
      _engine,
      config,
    ) => {
      configs.set(config.name, config);
      return new RecordingSession();
    };
  });

  afterEach(async () => {
    await manager.shutdown();
    if (savedConfig === undefined) delete process.env.CLAWO_CONFIG;
    else process.env.CLAWO_CONFIG = savedConfig;
  });

  it('serves mcpServers as a session_start field (an MCP param, a CLI flag and a config key)', () => {
    expect(SESSION_START_PROPERTIES.mcpServers).toMatchObject({ type: 'object' });
  });

  it('gives a session its checked servers', async () => {
    await manager.startSession({ name: 's', cwd, engine: 'codex', mcpServers: { ...STDIO, ...REMOTE } });
    expect(configs.get('s')!.mcpServers).toEqual({ ...STDIO, ...REMOTE });
  });

  it('refuses the session before anything is created on an engine that cannot take them', async () => {
    for (const engine of ['agy', 'grok', 'custom'] as const) {
      const err = await manager
        .startSession({ name: `x-${engine}`, cwd, engine, mcpServers: STDIO, customEngine: 'zcode' })
        .catch((e: Error) => e);
      expect(err).toBeInstanceOf(CapabilityUnsupportedError);
      expect((err as Error).message).toMatch(new RegExp(`^mcpServers is not supported on ${engine}`));
    }
    await expect(manager.startSession({ name: 'sse', cwd, engine: 'codex', mcpServers: SSE })).rejects.toThrow(
      /SSE MCP server .* not supported on codex/,
    );
    expect(configs.size).toBe(0);
  });

  it('refuses servers it cannot check, before anything is created', async () => {
    await expect(
      manager.startSession({ name: 'bad', cwd, engine: 'claude', mcpServers: { 'no good': { command: 'x' } } }),
    ).rejects.toThrow(/is not a server name/);
    expect(configs.size).toBe(0);
  });

  it('drops an empty set rather than handing engines {}', async () => {
    await manager.startSession({ name: 'e', cwd, engine: 'agy', mcpServers: {} });
    expect(configs.get('e')).not.toHaveProperty('mcpServers');
  });

  it('takes them from the defaults file like any field, checked the same way', async () => {
    const file = path.join(tempDir('clawo-mcp-config-'), 'config.json');
    process.env.CLAWO_CONFIG = file;
    fs.writeFileSync(file, JSON.stringify({ engines: { opencode: { mcpServers: STDIO } } }));
    await manager.startSession({ name: 'd', cwd, engine: 'opencode' });
    expect(configs.get('d')!.mcpServers).toEqual(STDIO);
    // The caller's set replaces the default one, as with any field.
    await manager.startSession({ name: 'd2', cwd, engine: 'opencode', mcpServers: REMOTE });
    expect(configs.get('d2')!.mcpServers).toEqual(REMOTE);
    // A default an engine cannot take refuses the session too.
    fs.writeFileSync(file, JSON.stringify({ defaults: { mcpServers: STDIO } }));
    await expect(manager.startSession({ name: 'd3', cwd, engine: 'agy' })).rejects.toThrow(
      /mcpServers is not supported on agy/,
    );
  });

  it('gives them to an orchestrated session’s executor, which does the work', async () => {
    await manager.startSession({ name: 'o', cwd, engine: 'claude', executor: 'codex', mcpServers: STDIO });
    expect(configs.get('o-executor')!.mcpServers).toEqual(STDIO);
  });

  it('carries them to the session a handoff starts, as an engine-neutral setting', async () => {
    await manager.startSession({ name: 'h', cwd, engine: 'claude', mcpServers: STDIO });
    await manager.sendMessage('h', 'hello');
    await manager.handoffSession('h', { engine: 'opencode' });
    expect(configs.get('h-opencode')!.mcpServers).toEqual(STDIO);
    await expect(manager.handoffSession('h', { engine: 'agy' })).rejects.toThrow(/not supported on agy/);
  });
});

// ─── ACP agents ──────────────────────────────────────────────────────────────

describe('an ACP agent', () => {
  const FIXTURE = fileURLToPath(new URL('./fixtures/acp-mcp-agent.mjs', import.meta.url));
  const live: PersistentAcpSession[] = [];
  afterEach(() => {
    for (const s of live.splice(0)) s.stop();
  });

  async function open(over: Partial<SessionConfig>, env: Record<string, string> = {}) {
    const cwd = tempDir('clawo-mcp-acp-cwd-');
    const record = path.join(cwd, 'record.jsonl');
    const s = new PersistentAcpSession({
      name: 'acp-mcp',
      cwd,
      acpAgent: { name: 'fx', command: process.execPath, args: [FIXTURE], env: { FIXTURE_RECORD: record, ...env } },
      ...over,
    } as unknown as SessionConfig);
    live.push(s);
    await s.start();
    const read = () =>
      fs
        .readFileSync(record, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { method: string; mcpServers: unknown[] });
    return { s, read };
  }

  it('gets the servers in session/new, in ACP’s shape', async () => {
    const { read } = await open(
      { mcpServers: { probe: { command: process.execPath, args: ['s.mjs'], env: { K: 'v' } }, ...REMOTE } },
      { FIXTURE_MCP_CAPS: JSON.stringify({ http: true }) },
    );
    expect(read()).toEqual([
      {
        method: 'session/new',
        mcpServers: [
          { name: 'probe', command: process.execPath, args: ['s.mjs'], env: [{ name: 'K', value: 'v' }] },
          {
            type: 'http',
            name: 'docs',
            url: 'https://mcp.example.com/mcp',
            headers: [{ name: 'Authorization', value: 'Bearer t' }],
          },
        ],
      },
    ]);
  });

  it('gets them again when the session is loaded or resumed', async () => {
    const mcpServers = { probe: { command: process.execPath } };
    const loaded = await open({ mcpServers, resumeSessionId: 'mcp-old' });
    expect(loaded.read()).toEqual([
      { method: 'session/load', mcpServers: [{ name: 'probe', command: process.execPath, args: [], env: [] }] },
    ]);
    const resumed = await open({ mcpServers, resumeSessionId: 'mcp-old' }, { FIXTURE_RESUME: '1' });
    expect(resumed.read()[0].method).toBe('session/resume');
    expect(resumed.read()[0].mcpServers).toHaveLength(1);
  });

  it('refuses the start, before any session, for a transport its mcpCapabilities do not list', async () => {
    const cwd = tempDir('clawo-mcp-acp-cwd-');
    const record = path.join(cwd, 'record.jsonl');
    const s = new PersistentAcpSession({
      name: 'acp-mcp',
      cwd,
      acpAgent: { name: 'fx', command: process.execPath, args: [FIXTURE], env: { FIXTURE_RECORD: record } },
      mcpServers: REMOTE,
    } as unknown as SessionConfig);
    live.push(s);
    await expect(s.start()).rejects.toThrow(
      /an HTTP MCP server \(mcpServers\.docs\) is not supported on the ACP agent fx/,
    );
    expect(fs.existsSync(record)).toBe(false);
    expect(s.isReady).toBe(false);
  });

  // Measured on grok 1.0.92: it declares sse, POSTs to an SSE server as to a
  // streamable-HTTP one, and leaves it unavailable.
  it('holds an agent to the transports its extension says it takes, over what it declares', async () => {
    const caps = { FIXTURE_MCP_CAPS: JSON.stringify({ http: true, sse: true }) };
    const asGrok = (mcpServers: SessionConfig['mcpServers']) => {
      const cwd = tempDir('clawo-mcp-acp-cwd-');
      const s = new PersistentAcpSession({
        name: 'acp-grok',
        cwd,
        acpAgent: {
          name: 'grok-like',
          command: process.execPath,
          args: [FIXTURE],
          env: { FIXTURE_RECORD: path.join(cwd, 'record.jsonl'), ...caps },
          extension: 'grok',
        },
        mcpServers,
      } as unknown as SessionConfig);
      live.push(s);
      return s;
    };
    await expect(asGrok(SSE).start()).rejects.toThrow(/an SSE MCP server .* not supported on the ACP agent grok-like/);
    await expect(asGrok(REMOTE).start()).resolves.toBeTruthy();
    // Without an extension, what the agent declares stands.
    const { read } = await open({ mcpServers: SSE }, caps);
    expect(read()[0].mcpServers).toEqual([{ type: 'sse', name: 'legacy', url: 'http://127.0.0.1:9/sse', headers: [] }]);
  });

  it('gets an empty list without them', async () => {
    const { read } = await open({});
    expect(read()).toEqual([{ method: 'session/new', mcpServers: [] }]);
  });
});
