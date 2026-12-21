/**
 * Unit tests for PersistentClaudeSession `--settings` / `ultracode` argv construction.
 *
 * ultracode (dynamic workflows) is enabled via the `ultracode: true` settings key rather than
 * `--effort ultracode`, so it composes with a separately chosen effort. These tests lock the
 * merge logic so user-supplied settings are never dropped. The binary-level behaviour (that
 * `--settings '{"ultracode":true}'` actually launches a workflow headless) was verified on 2.1.274.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mockSpawn = vi.fn();
vi.mock('../engine-spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../engine-spawn.js')>()),
  spawnEngine: (...args: unknown[]) => mockSpawn(...args),
}));

const { PersistentClaudeSession } = await import('../persistent-session.js');

function createMockProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: Readable;
    stderr: EventEmitter;
    stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
    unref: ReturnType<typeof vi.fn>;
    pid: number;
    exitCode: null;
    killed: boolean;
  };
  proc.stdout = new Readable({ read() {} });
  proc.stderr = new EventEmitter();
  proc.stdin = { write: vi.fn(), end: vi.fn(), on: vi.fn() };
  proc.kill = vi.fn();
  proc.unref = vi.fn();
  // A pid no process can have: stopping the session signals the pid's process group on this machine.
  proc.pid = 2_147_483_647;
  proc.exitCode = null;
  proc.killed = false;
  return proc;
}

/** Start the session and resolve readiness by emitting a `system/init` event. */
async function startReady(session: { start: () => Promise<unknown> }, proc: ReturnType<typeof createMockProcess>) {
  const p = session.start();
  setTimeout(() => {
    proc.stdout.push(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }) + '\n');
  }, 5);
  await p;
}

/** Returns the value passed after the LAST `--settings` flag, or undefined. */
function settingsValues(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--settings') out.push(argv[i + 1]);
  }
  return out;
}

describe('PersistentClaudeSession --settings / ultracode', () => {
  let mockProc: ReturnType<typeof createMockProcess>;

  beforeEach(() => {
    mockProc = createMockProcess();
    mockSpawn.mockReset();
    mockSpawn.mockReturnValue(mockProc);
  });

  // crossSessionInbound is a settings key, not a flag — `claude --help` has no
  // cross-session option at all, so `--settings` is the only way to set it per
  // session. The CLI validates it as an accept/hold/refuse enum.
  it('injects crossSessionInbound when set and no settings provided', async () => {
    const session = new PersistentClaudeSession({ name: 't', cwd: '/tmp', crossSessionInbound: 'accept' });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(settingsValues(argv)).toEqual(['{"crossSessionInbound":"accept"}']);
  });

  it('omits crossSessionInbound entirely when unset', async () => {
    const session = new PersistentClaudeSession({ name: 't', cwd: '/tmp' });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(settingsValues(argv)).toEqual([]);
  });

  it('merges crossSessionInbound alongside ultracode and the caller settings', async () => {
    const session = new PersistentClaudeSession({
      name: 't',
      cwd: '/tmp',
      ultracode: true,
      crossSessionInbound: 'refuse',
      settings: '{"includeCoAuthoredBy":false}',
    });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    const vals = settingsValues(argv);
    expect(vals).toHaveLength(1);
    expect(JSON.parse(vals[0])).toEqual({
      includeCoAuthoredBy: false,
      ultracode: true,
      crossSessionInbound: 'refuse',
    });
  });

  it('injects {"ultracode":true} when ultracode is set and no settings provided', async () => {
    const session = new PersistentClaudeSession({ name: 't', cwd: '/tmp', ultracode: true });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(settingsValues(argv)).toEqual(['{"ultracode":true}']);
  });

  it('merges ultracode into inline-JSON settings without dropping existing keys', async () => {
    const session = new PersistentClaudeSession({
      name: 't',
      cwd: '/tmp',
      ultracode: true,
      settings: '{"includeCoAuthoredBy":false}',
    });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    const vals = settingsValues(argv);
    expect(vals).toHaveLength(1);
    expect(JSON.parse(vals[0])).toEqual({ includeCoAuthoredBy: false, ultracode: true });
  });

  it('merges ultracode into a settings file path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cc-settings-'));
    const file = join(dir, 'settings.json');
    writeFileSync(file, JSON.stringify({ model: 'opus' }));
    const session = new PersistentClaudeSession({ name: 't', cwd: '/tmp', ultracode: true, settings: file });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    const vals = settingsValues(argv);
    expect(vals).toHaveLength(1);
    expect(JSON.parse(vals[0])).toEqual({ model: 'opus', ultracode: true });
  });

  it('keeps user settings and adds ultracode separately when the value is unparseable', async () => {
    const session = new PersistentClaudeSession({
      name: 't',
      cwd: '/tmp',
      ultracode: true,
      settings: '/no/such/file/path.json',
    });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(settingsValues(argv)).toEqual(['/no/such/file/path.json', '{"ultracode":true}']);
  });

  it('passes settings through unchanged when ultracode is not set', async () => {
    const session = new PersistentClaudeSession({ name: 't', cwd: '/tmp', settings: '{"foo":1}' });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(settingsValues(argv)).toEqual(['{"foo":1}']);
  });

  it('emits no --settings flag when neither settings nor ultracode are set', async () => {
    const session = new PersistentClaudeSession({ name: 't', cwd: '/tmp' });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(argv).not.toContain('--settings');
  });

  // `--restricted` removes the command-running tools from the session rather
  // than denying them on request. Kept separate from `sandboxMode: 'read-only'`
  // on purpose: plan mode already refuses a direct write, a shell write and a
  // delegated subagent write on 2.1.251, and `--restricted` additionally drops
  // the caller's user/project/local settings — including their CLAUDE.md and
  // hooks — which is not something to switch on behind their back.
  it('passes --restricted only when asked', async () => {
    const on = new PersistentClaudeSession({ name: 't', cwd: '/tmp', restricted: true });
    await startReady(on, mockProc);
    expect(mockSpawn.mock.calls[0][1] as string[]).toContain('--restricted');
  });

  it('does not pass --restricted for a read-only session', async () => {
    const session = new PersistentClaudeSession({ name: 't', cwd: '/tmp', sandboxMode: 'read-only' });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(argv[argv.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(argv).not.toContain('--restricted');
  });

  // Claude Code resolves `--dangerously-skip-permissions` to bypassPermissions
  // ahead of `--permission-mode` (2.1.332), so passing both runs a read-only
  // session with every permission bypassed.
  it('does not bypass permissions on a read-only or plan-mode session', async () => {
    for (const config of [{ sandboxMode: 'read-only' as const }, { permissionMode: 'plan' as const }]) {
      mockProc = createMockProcess();
      mockSpawn.mockReset();
      mockSpawn.mockReturnValue(mockProc);
      const session = new PersistentClaudeSession({
        name: 't',
        cwd: '/tmp',
        dangerouslySkipPermissions: true,
        ...config,
      });
      await startReady(session, mockProc);
      const argv = mockSpawn.mock.calls[0][1] as string[];
      expect(argv[argv.indexOf('--permission-mode') + 1]).toBe('plan');
      expect(argv).not.toContain('--dangerously-skip-permissions');
    }
  });

  // Plan mode tells the model to present a plan and wait for the user's approval. A read-only swarm coordinator
  // acts by its reply blocks, so in plan mode it waited for an approval nobody gives and the swarm stalled
  // (recorded on 2.1.353). It runs dontAsk with the writing tools and the shell denied instead.
  it('holds a read-only swarm coordinator by dontAsk and denied writing tools, not plan mode', async () => {
    const session = new PersistentClaudeSession({
      name: 'c',
      cwd: '/tmp',
      sandboxMode: 'read-only',
      dangerouslySkipPermissions: true,
      disallowedTools: ['WebFetch'],
      swarm: { engines: ['agy'] },
    });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(argv[argv.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(argv).not.toContain('--dangerously-skip-permissions');
    const denied = argv[argv.indexOf('--disallowed-tools') + 1].split(',');
    expect(denied).toEqual(expect.arrayContaining(['WebFetch', 'Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']));
  });

  // Under dontAsk a tool an allow rule names runs whatever it does: the user's and the project's allow rules, the
  // session's `allowedTools`, an MCP server's tools, a subagent, a Workflow. A read-only coordinator is held to
  // the read-only built-ins by `--tools` (measured on 2.1.353: `--tools` leaves MCP tools alone and drops every
  // other built-in, Agent included), to clawo's own server by `--strict-mcp-config`, and gets no ultracode.
  it('holds a read-only swarm coordinator to the read-only built-ins and clawo own MCP server', async () => {
    const session = new PersistentClaudeSession({
      name: 'c',
      cwd: '/tmp',
      sandboxMode: 'read-only',
      ultracode: true,
      allowedTools: ['mcp__fs', 'Bash(git:*)'],
      mcpConfig: '/tmp/servers.json',
      mcpServers: { fs: { command: 'fs-mcp' }, 'clawo-member': { command: 'node', args: ['member-mcp.js'] } },
      swarm: { engines: ['agy'] },
    });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(argv[argv.indexOf('--tools') + 1].split(',').sort()).toEqual([
      'Glob',
      'Grep',
      'Read',
      'WebFetch',
      'WebSearch',
    ]);
    expect(argv).toContain('--strict-mcp-config');
    expect(argv).not.toContain('/tmp/servers.json');
    const file = argv[argv.indexOf('--mcp-config') + 1];
    const { readFileSync, rmSync } = await import('node:fs');
    const { dirname } = await import('node:path');
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')).mcpServers)).toEqual(['clawo-member']);
    rmSync(dirname(file), { recursive: true, force: true });
    expect(argv[argv.indexOf('--allowed-tools') + 1]).toBe('mcp__clawo-member');
    expect(settingsValues(argv).join(' ')).not.toContain('ultracode');
  });

  it('narrows a read-only coordinator its own tools list to the read-only built-ins', async () => {
    const session = new PersistentClaudeSession({
      name: 'c',
      cwd: '/tmp',
      sandboxMode: 'read-only',
      tools: ['Read', 'Bash', 'Agent', 'Grep'],
      swarm: { engines: ['agy'] },
    });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(argv[argv.indexOf('--tools') + 1]).toBe('Read,Grep');
  });

  // `permissionMode: 'plan'` makes a Claude Code session read-only as much as `sandboxMode: 'read-only'` does;
  // a coordinator so started waited in plan mode for an approval, as the other did before.
  it('holds a coordinator started in plan mode as a read-only coordinator', async () => {
    const session = new PersistentClaudeSession({
      name: 'c',
      cwd: '/tmp',
      permissionMode: 'plan',
      swarm: { engines: ['agy'] },
    });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(argv[argv.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(argv).toContain('--tools');
  });

  // workspace-write on Claude Code is its own sandbox: commands run unasked inside it and cannot leave it, and a
  // session whose sandbox cannot start is refused (measured on 2.1.353).
  it("runs a workspace-write session's commands in Claude Code's own sandbox", async () => {
    const session = new PersistentClaudeSession({
      name: 't',
      cwd: '/tmp',
      sandboxMode: 'workspace-write',
      settings: '{"sandbox":{"excludedCommands":["docker"]},"model":"opus"}',
    });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    const merged = JSON.parse(settingsValues(argv)[0]);
    expect(merged.model).toBe('opus');
    expect(merged.sandbox).toEqual({
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
    });
    expect(argv[argv.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
  });

  it('keeps plan mode for a read-only session that coordinates nothing', async () => {
    const session = new PersistentClaudeSession({ name: 't', cwd: '/tmp', sandboxMode: 'read-only' });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(argv[argv.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(argv).not.toContain('--disallowed-tools');
  });

  it('passes --dangerously-skip-permissions on a session that may write', async () => {
    const session = new PersistentClaudeSession({ name: 't', cwd: '/tmp', dangerouslySkipPermissions: true });
    await startReady(session, mockProc);
    expect(mockSpawn.mock.calls[0][1] as string[]).toContain('--dangerously-skip-permissions');
  });

  // CLI 2.1.259 added `--permission-prompts`: "host" hands a prompt to the SDK
  // host or --permission-prompt-tool; "none" denies it. This wrapper has no
  // host, so without a prompt tool there is nobody to ask, and a prompt used to
  // mean a hang. Verified against 2.1.259: `-p --permission-mode acceptEdits
  // --permission-prompts none` runs a clean turn with no denials recorded.
  it('tells the CLI nobody answers prompts when no prompt tool is configured', async () => {
    const session = new PersistentClaudeSession({ name: 't', cwd: '/tmp' });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(argv[argv.indexOf('--permission-prompts') + 1]).toBe('none');
    expect(argv).not.toContain('--permission-prompt-tool');
  });

  it('leaves prompts to the prompt tool when one is configured', async () => {
    const session = new PersistentClaudeSession({ name: 't', cwd: '/tmp', permissionPromptTool: 'mcp__x__ask' });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(argv[argv.indexOf('--permission-prompt-tool') + 1]).toBe('mcp__x__ask');
    expect(argv).not.toContain('--permission-prompts');
  });

  it('joins a fallbackModel array into a comma-separated --fallback-model', async () => {
    const session = new PersistentClaudeSession({ name: 't', cwd: '/tmp', fallbackModel: ['opus', 'sonnet', 'haiku'] });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    const i = argv.indexOf('--fallback-model');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(argv[i + 1]).toBe('opus,sonnet,haiku');
  });

  it('passes a string fallbackModel through unchanged', async () => {
    const session = new PersistentClaudeSession({ name: 't', cwd: '/tmp', fallbackModel: 'opus' });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(argv[argv.indexOf('--fallback-model') + 1]).toBe('opus');
  });

  it('omits --fallback-model for an empty array', async () => {
    const session = new PersistentClaudeSession({ name: 't', cwd: '/tmp', fallbackModel: [] });
    await startReady(session, mockProc);
    const argv = mockSpawn.mock.calls[0][1] as string[];
    expect(argv).not.toContain('--fallback-model');
  });
});
