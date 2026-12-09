/**
 * One set of session flags for every engine.
 *
 * `clawo session-start` takes every `session_start` field as a flag, built from
 * the same schema the MCP tool serves. These pin that the two stay one list,
 * that each flag sets the field it names with the field's type, and that an
 * engine is picked one way at a time.
 */
import { describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import plugin from '../index.js';
import { CONFIG_FIELDS } from '../clawo-config.js';
import { SessionManager } from '../session-manager.js';
import { MCP_HIDDEN_SESSION_FIELDS, SESSION_START_PROPERTIES } from '../session-params.js';
import {
  addEngineFlags,
  addSessionFlags,
  engineFromFlags,
  NOT_FLAGS,
  SESSION_FLAGS,
  sessionBody,
} from '../../bin/session-flags.js';

interface SessionStartTool {
  name: string;
  parameters: { properties: Record<string, unknown> };
  execute: (id: string, args: Record<string, unknown>) => Promise<unknown>;
}

function sessionStartTool(): { tool: SessionStartTool; stop: () => void } {
  const tools: SessionStartTool[] = [];
  const services: Array<{ stop: () => void }> = [];
  const api = {
    pluginConfig: {},
    logger: { info: () => {}, error: () => {}, warn: () => {} },
    registerTool: (def: SessionStartTool) => tools.push(def),
    on: () => {},
    registerHttpRoute: () => {},
    registerService: (def: { stop: () => void }) => services.push(def),
  };
  (plugin as unknown as { register: (api: unknown) => void }).register(api);
  return { tool: tools.find((t) => t.name === 'session_start')!, stop: () => services[0]?.stop() };
}

function sessionStartProperties(): Record<string, unknown> {
  return sessionStartTool().tool.parameters.properties;
}

/** Parse argv the way `clawo session-start` does. */
function parse(argv: string[]): Record<string, unknown> {
  const cmd = addSessionFlags(addEngineFlags(new Command().exitOverride().option('-e, --engine <engine>')));
  cmd.parse(['node', 'clawo', ...argv]);
  return cmd.opts();
}

describe('the session flags', () => {
  it('are the session_start fields: every field a flag, or listed as not one, and no flag without a field', () => {
    const fields = Object.keys(SESSION_START_PROPERTIES);
    // The MCP schema is the same list less the operator settings it leaves out.
    expect(Object.keys(sessionStartProperties())).toEqual(fields.filter((f) => !MCP_HIDDEN_SESSION_FIELDS.has(f)));
    const flagged = new Set(SESSION_FLAGS.map((f) => f.field));
    expect(fields.filter((f) => !flagged.has(f) && !(f in NOT_FLAGS))).toEqual([]);
    expect([...flagged].filter((f) => !fields.includes(f))).toEqual([]);
  });

  it('keep the operator settings the MCP schema leaves out: flags, defaults-file keys, and honoured when sent', async () => {
    expect(MCP_HIDDEN_SESSION_FIELDS.size).toBeGreaterThan(0);
    const flagged = new Set(SESSION_FLAGS.map((f) => f.field));
    for (const field of MCP_HIDDEN_SESSION_FIELDS) {
      expect(SESSION_START_PROPERTIES[field], field).toBeDefined();
      expect(flagged.has(field), field).toBe(true);
      expect(CONFIG_FIELDS, field).toContain(field);
    }

    const start = vi.spyOn(SessionManager.prototype, 'startSession').mockResolvedValue({ name: 's' } as never);
    const saved = process.env.CLAWO_NO_EMBEDDED_SERVER;
    process.env.CLAWO_NO_EMBEDDED_SERVER = '1';
    const { tool, stop } = sessionStartTool();
    try {
      await tool.execute('t', {
        name: 's',
        debugFile: '/tmp/clawo-debug.log',
        betas: ['b1'],
        noSessionPersistence: true,
      });
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({ debugFile: '/tmp/clawo-debug.log', betas: ['b1'], noSessionPersistence: true }),
      );
    } finally {
      stop();
      start.mockRestore();
      if (saved === undefined) delete process.env.CLAWO_NO_EMBEDDED_SERVER;
      else process.env.CLAWO_NO_EMBEDDED_SERVER = saved;
    }
  });

  it('set the field they name, with its type', () => {
    const body = sessionBody(
      parse([
        '--strict-mcp-config',
        '--setting-sources',
        'project,local',
        '--max-turns',
        '7',
        '--max-budget',
        '2.5',
        '--sandbox',
        'read-only',
        '--codex-config',
        'model_verbosity=low',
        '--codex-config',
        'tools.web_search=true',
        '--launcher',
        'bwrap',
        '--launcher',
        '--bind',
        '-w',
        '--skip-persistence',
        '--auto-compact-window',
        '200000',
        '--tools',
        '',
        '--agents',
        '{"r":{"description":"d","prompt":"p"}}',
        '-m',
        'opus',
        '--turn-command',
        '/boost',
      ]),
    );
    expect(body).toMatchObject({
      strictMcpConfig: true,
      settingSources: ['project', 'local'],
      maxTurns: 7,
      maxBudgetUsd: 2.5,
      sandboxMode: 'read-only',
      codexConfig: { model_verbosity: 'low', 'tools.web_search': true },
      launcher: ['bwrap', '--bind'],
      worktree: true,
      noSessionPersistence: true,
      autoCompactWindow: 200000,
      tools: '',
      agents: { r: { description: 'd', prompt: 'p' } },
      model: 'opus',
      turnCommand: '/boost',
    });
    expect(() => sessionBody(parse(['--max-turns', 'lots']))).toThrow(/needs a number/);
    // On by default, so the flag also takes `false`.
    expect(sessionBody(parse(['--turn-note', 'false'])).turnNote).toBe(false);
    expect(sessionBody(parse(['--turn-note', 'true'])).turnNote).toBe(true);
    expect(sessionBody(parse(['--turn-note'])).turnNote).toBe(true);
    // Any other word after it is refused, not read as false: a session name, `yes`, `1`.
    for (const word of ['my-session', 'yes', '1', 'off']) {
      expect(() => sessionBody(parse(['--turn-note', word]))).toThrow(/--turn-note takes true or false, got /);
    }
    // A session name after a bare flag stays the name.
    const named = new Command().exitOverride().argument('[name]');
    addSessionFlags(named).parse(['node', 'clawo', 'my-session', '--turn-note']);
    expect(named.args).toEqual(['my-session']);
    expect(sessionBody(named.opts()).turnNote).toBe(true);
  });

  it('read a JSON value from @<file> or stdin (-), so a credential in it need not be an argument', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-flags-'));
    try {
      const servers = { docs: { url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer t' } } };
      const file = path.join(dir, 'servers.json');
      fs.writeFileSync(file, JSON.stringify(servers));
      expect(sessionBody(parse(['--mcp-servers', `@${file}`])).mcpServers).toEqual(servers);
      expect(() => sessionBody(parse(['--mcp-servers', `@${path.join(dir, 'none.json')}`]))).toThrow(
        /--mcp-servers needs JSON: ENOENT/,
      );
      // `-` is stdin, read here by a process of its own.
      const flags = fileURLToPath(new URL('../../bin/session-flags.ts', import.meta.url));
      const out = execFileSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `import { sessionBody } from ${JSON.stringify(flags)};` +
            "process.stdout.write(JSON.stringify(sessionBody({ mcpServers: '-' })));",
        ],
        { input: JSON.stringify(servers), encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 30_000 },
      );
      expect(JSON.parse(out).mcpServers).toEqual(servers);
      // Inline JSON still works.
      expect(sessionBody(parse(['--mcp-servers', JSON.stringify(servers)])).mcpServers).toEqual(servers);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pick the engine one way: -e or one shorthand, none for the default', () => {
    expect(engineFromFlags(parse(['--codex']))).toEqual({ engine: 'codex' });
    expect(engineFromFlags(parse(['-e', 'grok']))).toEqual({ engine: 'grok' });
    expect(engineFromFlags(parse(['--acp', 'kimi-code']))).toEqual({ engine: 'acp', acpAgent: 'kimi-code' });
    expect(engineFromFlags(parse(['-e', 'acp', '--acp-agent', 'dsh']))).toEqual({ engine: 'acp', acpAgent: 'dsh' });
    expect(engineFromFlags(parse(['--codex-app']))).toEqual({ engine: 'codex-app' });
    expect(engineFromFlags(parse([]))).toEqual({});
    // The same engine twice is one pick; two engines are an error.
    expect(engineFromFlags(parse(['-e', 'codex', '--codex']))).toEqual({ engine: 'codex' });
    expect(() => engineFromFlags(parse(['--codex', '--agy']))).toThrow(/pick one engine/);
    expect(() => engineFromFlags(parse(['--acp-agent', 'dsh']))).toThrow(/go with -e acp/);
  });
});
