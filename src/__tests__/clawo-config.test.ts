/**
 * The defaults file: what a session gets when its caller leaves a field out.
 * These pin that the file is read on every use (a change applies without a
 * restart), that keys and values are checked against the session_start
 * fields, and that an engine's own defaults go over the general ones.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  configPath,
  defaultEngine,
  getConfigValue,
  loadConfig,
  modeDefaults,
  sessionDefaults,
  setConfigValue,
  unsetConfigValue,
} from '../clawo-config.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-config-'));
  process.env.CLAWO_CONFIG = path.join(dir, 'config.json');
});
afterEach(() => {
  delete process.env.CLAWO_CONFIG;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the defaults file', () => {
  it('defaults to Claude Code with no file', () => {
    expect(fs.existsSync(configPath())).toBe(false);
    expect(defaultEngine()).toBe('claude');
    expect(sessionDefaults('codex')).toEqual({ fields: {} });
  });

  it('sets, reads and unsets values typed as the session field they name', () => {
    expect(setConfigValue('defaults.engine', 'codex')).toBe('codex');
    expect(defaultEngine()).toBe('codex');
    expect(setConfigValue('defaults.effort', 'high')).toBe('high');
    expect(setConfigValue('engines.codex.model', 'gpt-6.2-sol')).toBe('gpt-6.2-sol');
    expect(setConfigValue('engines.claude.strictMcpConfig', 'true')).toBe(true);
    expect(setConfigValue('engines.claude.maxTurns', '12')).toBe(12);
    expect(setConfigValue('engines.claude.addDir', '/a,/b')).toEqual(['/a', '/b']);
    expect(setConfigValue('engines.codex.codexConfig', '{"model_verbosity":"low"}')).toEqual({
      model_verbosity: 'low',
    });
    expect(getConfigValue('engines.codex.model')).toBe('gpt-6.2-sol');
    expect(unsetConfigValue('defaults.engine')).toBe(true);
    expect(defaultEngine()).toBe('claude');
    expect(unsetConfigValue('defaults.engine')).toBe(false);
  });

  it('is not written over when it cannot be read as it is', () => {
    for (const broken of ['{"defaults":{"engine":"codex","effort":"high"},}', '["codex"]']) {
      fs.writeFileSync(configPath(), broken);
      expect(() => setConfigValue('defaults.engine', 'agy')).toThrow(configPath());
      expect(() => unsetConfigValue('defaults.engine')).toThrow(/fix it first/);
      expect(fs.readFileSync(configPath(), 'utf8')).toBe(broken);
    }
    fs.writeFileSync(configPath(), '');
    expect(setConfigValue('defaults.engine', 'agy')).toBe('agy');
  });

  it('is readable by its owner only, since a default such as mcpServers can hold credentials', () => {
    fs.writeFileSync(configPath(), '{}\n', { mode: 0o644 });
    fs.chmodSync(configPath(), 0o644);
    setConfigValue('engines.codex.mcpServers', '{"db":{"command":"db-mcp","env":{"DB_PASSWORD":"p"}}}');
    expect(fs.statSync(configPath()).mode & 0o777).toBe(0o600);
    unsetConfigValue('engines.codex.mcpServers');
    expect(fs.statSync(configPath()).mode & 0o777).toBe(0o600);
    // The write goes through a temporary file; one already there from an earlier write gets the mode too.
    const tmp = `${configPath()}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, '', { mode: 0o644 });
    fs.chmodSync(tmp, 0o644);
    setConfigValue('defaults.effort', 'high');
    expect(fs.statSync(configPath()).mode & 0o777).toBe(0o600);
  });

  it('refuses keys and values that are not session fields', () => {
    expect(() => setConfigValue('defaults.engine', 'emacs')).toThrow(/must be one of/);
    expect(() => setConfigValue('defaults.colour', 'red')).toThrow(/not a session field/);
    expect(() => setConfigValue('engines.emacs.model', 'x')).toThrow(/not an engine/);
    expect(() => setConfigValue('engines.codex.name', 'x')).toThrow(/not a session field/);
    expect(() => setConfigValue('defaults.effort', 'enormous')).toThrow(/must be one of/);
    expect(() => setConfigValue('defaults.maxTurns', 'lots')).toThrow(/must be number/);
    expect(() => setConfigValue('engine', 'codex')).toThrow(/defaults\.<field>/);
  });

  it('puts an engine’s own defaults over the general ones, and keeps the general model apart', () => {
    fs.writeFileSync(
      configPath(),
      JSON.stringify({
        defaults: { engine: 'codex', effort: 'high', model: 'opus', permissionMode: 'acceptEdits' },
        engines: { codex: { effort: 'xhigh' } },
      }),
    );
    expect(sessionDefaults('codex')).toEqual({
      fields: { effort: 'xhigh', permissionMode: 'acceptEdits' },
      generalModel: 'opus',
    });
    expect(sessionDefaults('claude').fields.effort).toBe('high');
  });

  it('reads the file again when it changes, and drops what it cannot use', () => {
    fs.writeFileSync(configPath(), JSON.stringify({ defaults: { engine: 'agy' } }));
    expect(defaultEngine()).toBe('agy');
    // A hand edit with a bad key and a bad value: both dropped, the rest kept.
    fs.writeFileSync(
      configPath(),
      JSON.stringify({ defaults: { engine: 'grok', colour: 'red', effort: 'enormous' }, engines: { emacs: {} } }),
    );
    const { config, warnings } = loadConfig();
    expect(config.defaults).toEqual({ engine: 'grok' });
    expect(warnings.join('\n')).toMatch(/colour.*not a session field/);
    expect(warnings.join('\n')).toMatch(/effort/);
    expect(warnings.join('\n')).toMatch(/emacs.*not an engine/);
    expect(defaultEngine()).toBe('grok');
    fs.writeFileSync(configPath(), '{not json');
    expect(defaultEngine()).toBe('claude');
  });

  it('never gives a session a mode, which would make every child it starts run as one again', () => {
    expect(() => setConfigValue('defaults.mode', 'boost')).toThrow(/not a session field/);
    fs.writeFileSync(configPath(), JSON.stringify({ defaults: { mode: 'boost', effort: 'high' } }));
    const { config, warnings } = loadConfig();
    expect(config.defaults).toEqual({ effort: 'high' });
    expect(warnings.join('\n')).toMatch(/defaults\.mode: not a session field/);
  });

  it("reads where each mode runs from modes, by any of a verb's names, and drops what it cannot use", () => {
    fs.writeFileSync(
      configPath(),
      JSON.stringify({
        modes: {
          boost: { route: 'clawo', engines: ['codex', 'claude:opus'] },
          research: { route: 'acp:grok' },
          dance: { route: 'native' },
          review: { route: 7, depth: 2 },
          goal: 'native',
        },
      }),
    );
    expect(modeDefaults()).toEqual({
      boost: { route: 'clawo', engines: ['codex', 'claude:opus'] },
      'deep-research': { route: 'acp:grok' },
      review: {},
    });
    const warnings = loadConfig().warnings.join('\n');
    expect(warnings).toMatch(/modes\.dance: not a mode/);
    expect(warnings).toMatch(/modes\.review\.route: must be a string/);
    expect(warnings).toMatch(/modes\.review\.depth: not a mode setting/);
    expect(warnings).toMatch(/modes\.goal must be an object/);
  });
});
