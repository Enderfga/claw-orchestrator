/**
 * `engine_capabilities` read from the real engine wrappers: each engine's
 * session is constructed and never started, and each engine CLI is a script
 * that only prints a version, so nothing here runs an engine.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { EngineCapabilities } from '../engine-capabilities.js';
import { ENGINE_TYPES } from '../types.js';
import { resetEngineVersions } from '../provenance.js';

const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-caps-home-'));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
const { SessionManager } = await import('../session-manager.js');

const BIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-caps-bin-'));
const ENV_KEYS = ['CODEX_BIN', 'AGY_BIN', 'CURSOR_BIN', 'GROK_BIN', 'OPENCODE_BIN', 'GEMINI_BIN'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

/** A CLI whose `--version` prints `text`. */
function fakeCli(name: string, text: string): string {
  const file = path.join(BIN_DIR, name);
  fs.writeFileSync(file, `#!/bin/sh\necho "${text}"\n`, { mode: 0o755 });
  return file;
}

function manager() {
  return new SessionManager({
    claudeBin: fakeCli('claude', '2.1.332 (Claude Code)'),
    maxConcurrentSessions: 4,
    sessionTtlMinutes: 60,
    defaultPermissionMode: 'acceptEdits',
    defaultEffort: 'auto',
  });
}

let all: EngineCapabilities[];
const of = (engine: string, variant?: string) =>
  all.find((c) => c.engine === engine && (variant === undefined || c.variant === variant))!;

beforeAll(async () => {
  resetEngineVersions();
  process.env.CODEX_BIN = fakeCli('codex', 'codex-cli 0.172.0');
  process.env.AGY_BIN = fakeCli('agy', '1.5.19');
  process.env.CURSOR_BIN = fakeCli('cursor-agent', '2026.11.22-e9042b2');
  process.env.GROK_BIN = fakeCli('grok', 'grok 1.0.92 (b06756fd6256) [stable]');
  process.env.OPENCODE_BIN = fakeCli('opencode2', 'opencode v2.4.2');
  process.env.GEMINI_BIN = fakeCli('gemini', '0.43.0');
  const m = manager();
  all = await m.engineCapabilities();
  await m.shutdown();
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(BIN_DIR, { recursive: true, force: true });
  fs.rmSync(FAKE_HOME, { recursive: true, force: true });
});

describe('engine_capabilities', () => {
  it('lists every engine but the legacy gemini, a custom engine in both its modes', () => {
    expect(all.map((c) => (c.variant ? `${c.engine}:${c.variant}` : c.engine)).sort()).toEqual(
      [...ENGINE_TYPES.filter((e) => e !== 'gemini' && e !== 'custom'), 'custom:one-shot', 'custom:persistent'].sort(),
    );
    expect(all.every((c) => c.source === 'engine')).toBe(true);
  });

  it('reads Claude Code: every capability its own', () => {
    expect(of('claude')).toEqual({
      engine: 'claude',
      source: 'engine',
      version: '2.1.332',
      conversation: true,
      commands: 'text',
      commandList: true,
      quota: true,
      aside: 'native',
      rewind: ['turns', 'messageId', 'files'],
      compact: 'native',
      structuredOutput: 'native',
      plan: 'native',
      perSendModel: true,
      liveModelSwitch: true,
      liveEffortSwitch: true,
      images: true,
      nativeGoal: true,
      midTurnSteering: true,
      messagesMidTurn: 'steer',
      resume: true,
      fork: true,
      readOnly: 'plan mode (--permission-mode plan)',
      contextBreakdown: true,
      mcpServers: ['stdio', 'http', 'sse'],
      modes: {
        boost: { route: 'source', engine: 'agy', verified: true },
        teamwork: { route: 'source', engine: 'agy', verified: true },
        swarm: { route: 'clawo', engine: 'claude' },
        workflow: { route: 'native', engine: 'claude', verified: true },
        'best-of-n': { route: 'clawo', engine: 'claude' },
        'deep-research': { route: 'source', engine: 'acp:grok', verified: true },
        review: { route: 'native', engine: 'claude', verified: true },
        goal: { route: 'clawo', engine: 'claude' },
      },
      delegationChannels: ['mcp', 'shell'],
    });
  });

  it('says how an agent on each engine delegates: its MCP tools, its shell, or reply blocks', () => {
    const channels = Object.fromEntries(
      all.map((c) => [c.variant ? `${c.engine}:${c.variant}` : c.engine, c.delegationChannels.join(' ')]),
    );
    expect(channels).toMatchObject({
      claude: 'mcp shell',
      // Codex's own sandbox keeps its shell off the loopback.
      codex: 'mcp',
      'codex-app': 'mcp',
      agy: 'shell blocks',
      grok: 'shell blocks',
      cursor: 'mcp shell',
      opencode: 'mcp shell',
      acp: 'mcp shell',
      a2a: 'blocks',
      'custom:one-shot': 'shell blocks',
    });
  });

  it('says where each mode runs with route auto, from what each wrapper runs natively', () => {
    const routes = (engine: string) =>
      Object.fromEntries(Object.entries(of(engine).modes).map(([verb, r]) => [verb, `${r.route} ${r.engine}`]));
    expect(routes('agy')).toMatchObject({
      boost: 'native agy',
      teamwork: 'native agy',
      swarm: 'native agy',
      workflow: 'native agy',
    });
    // Codex at effort ultra, delegating to sub-agents of its own.
    expect(routes('codex')).toMatchObject({
      boost: 'native codex',
      teamwork: 'native codex',
      review: 'native codex',
      workflow: 'source claude',
    });
    // The Cursor CLI's own build declares its modes, none of them measured.
    expect(routes('cursor')).toMatchObject({ 'best-of-n': 'clawo cursor', review: 'clawo cursor' });
    expect(routes('acp')).toMatchObject({ boost: 'source agy', 'deep-research': 'source acp:grok' });
  });

  it('leaves out a mode no route runs, rather than listing a clawo route that would refuse it', async () => {
    const { autoModeRoutes } = await import('../engine-capabilities.js');
    const { CODEX_NATIVE_MODES } = await import('../persistent-codex-session.js');
    // Read-only: Claude Code's workflow writes, clawo's runs only a spec, and a swarm's workers write.
    const readOnly = autoModeRoutes('codex', CODEX_NATIVE_MODES, { readOnly: true });
    expect(readOnly.workflow).toBeUndefined();
    expect(readOnly.swarm).toBeUndefined();
    expect(readOnly.review).toMatchObject({ route: 'native', engine: 'codex' });
    // A session that may not hand work to Claude Code has no engine to run a saved workflow.
    expect(autoModeRoutes('codex', CODEX_NATIVE_MODES, { allowedEngines: ['codex'] }).workflow).toBeUndefined();
    // clawo's own swarm otherwise.
    expect(autoModeRoutes('codex', CODEX_NATIVE_MODES).swarm).toEqual({ route: 'clawo', engine: 'codex' });
  });

  it("routes a live session's modes as a send does: its denied tools and its ultracode count", async () => {
    const { autoModeRoutes } = await import('../engine-capabilities.js');
    const { CLAUDE_NATIVE_MODES } = await import('../persistent-session.js');
    // An engine described without a session: as it was.
    expect(autoModeRoutes('claude', CLAUDE_NATIVE_MODES).workflow).toMatchObject({ route: 'native' });
    expect(autoModeRoutes('claude', CLAUDE_NATIVE_MODES).boost).toMatchObject({ route: 'source', engine: 'agy' });
    const live = autoModeRoutes('claude', CLAUDE_NATIVE_MODES, { deniesTools: true, ultracode: false });
    expect(live.workflow).toEqual({ route: 'source', engine: 'claude', verified: true });
    expect(live.boost).toEqual({ route: 'clawo', engine: 'claude' });
    expect(autoModeRoutes('claude', CLAUDE_NATIVE_MODES, { ultracode: true }).workflow).toMatchObject({
      route: 'native',
      engine: 'claude',
    });
  });

  it('reads the two Codex engines', () => {
    expect(of('codex')).toMatchObject({
      version: '0.172.0',
      commands: 'rpc',
      aside: 'native',
      rewind: ['turns'],
      compact: 'native',
      structuredOutput: 'native',
      // codex exec has no plan mode: a plan send is asked for a plan in its message.
      plan: 'fallback',
      nativeGoal: false,
      midTurnSteering: false,
      // codex exec: its hooks hand a message over after a tool call.
      messagesMidTurn: 'hook',
      fork: true,
      mcpServers: ['stdio', 'http'],
    });
    expect(of('codex-app')).toMatchObject({
      version: '0.172.0',
      commands: 'rpc',
      aside: 'native',
      rewind: ['turns'],
      nativeGoal: true,
      midTurnSteering: true,
      fork: true,
    });
  });

  it('fills in where Antigravity, Cursor and an ACP agent have no way', () => {
    expect(of('agy')).toMatchObject({
      version: '1.5.19',
      commands: 'text',
      aside: 'fallback',
      rewind: [],
      compact: 'native',
      structuredOutput: 'native',
      nativeGoal: true,
      fork: false,
      readOnly: 'agy plan mode (--mode plan)',
      mcpServers: [],
    });
    expect(of('cursor')).toMatchObject({
      version: '2026.11.22-e9042b2',
      aside: 'fallback',
      compact: 'fallback',
      structuredOutput: 'fallback',
      plan: 'native',
      nativeGoal: true,
      contextBreakdown: true,
      images: true,
      mcpServers: ['stdio', 'http', 'sse'],
    });
    expect(of('acp')).toMatchObject({
      conversation: true,
      commands: 'text',
      aside: 'fallback',
      compact: 'fallback',
      structuredOutput: 'fallback',
      plan: 'fallback',
      images: false,
      contextBreakdown: true,
      mcpServers: ['stdio'],
    });
    expect(of('acp').readOnly).toBeUndefined();
    expect(of('acp').version).toBeUndefined();
    // Every engine has a row, an a2a agent included, read without contacting one.
    expect(of('a2a')).toMatchObject({ conversation: true, aside: 'fallback', plan: 'fallback', mcpServers: [] });
  });

  it('says which engines generate images and videos', () => {
    expect(of('grok').media).toEqual({ images: expect.any(String), videos: expect.any(String) });
    expect(of('cursor').media).toEqual({ images: expect.any(String), videos: expect.any(String) });
    expect(of('codex').media).toEqual({ images: expect.stringMatching(/image_generation_animation/) });
    expect(of('codex-app').media?.images).toBeTruthy();
    expect(of('claude')).not.toHaveProperty('media');
    expect(of('agy').media).toEqual({ images: expect.stringMatching(/generate_image/) });
  });

  it('reads Grok', () => {
    expect(of('grok')).toMatchObject({
      version: '1.0.92',
      aside: 'native',
      compact: 'native',
      structuredOutput: 'native',
      nativeGoal: true,
      fork: true,
      rewind: [],
    });
  });

  it('reads OpenCode at the installed version: 2 has its server, 1 has the fallbacks', async () => {
    expect(of('opencode')).toMatchObject({
      version: '2.4.2',
      commands: 'rpc',
      commandList: true,
      aside: 'native',
      compact: 'native',
      rewind: ['turns', 'messageId', 'files'],
      nativeGoal: true,
      midTurnSteering: true,
      structuredOutput: 'fallback',
    });
    process.env.OPENCODE_BIN = fakeCli('opencode1', '1.17.3');
    const m = manager();
    const [v1] = await m.engineCapabilities({ engine: 'opencode' });
    await m.shutdown();
    expect(v1).toMatchObject({
      version: '1.17.3',
      commandList: false,
      aside: 'fallback',
      compact: 'fallback',
      rewind: [],
      nativeGoal: false,
      midTurnSteering: false,
    });
  });

  it('reads a custom engine in each mode', () => {
    expect(of('custom', 'one-shot')).toMatchObject({
      conversation: false,
      compact: 'not-needed',
      aside: 'fallback',
      plan: 'fallback',
      resume: false,
    });
    expect(of('custom', 'persistent')).toMatchObject({ conversation: true, compact: 'native', plan: 'fallback' });
  });

  it('answers the legacy gemini only when named, and refuses an unknown engine', async () => {
    const m = manager();
    const [g] = await m.engineCapabilities({ engine: 'gemini' });
    expect(g).toMatchObject({ engine: 'gemini', version: '0.43.0', conversation: false, compact: 'not-needed' });
    await expect(m.engineCapabilities({ engine: 'nope' as never })).rejects.toThrow(/unknown engine 'nope'/);
    await m.shutdown();
  });
});
