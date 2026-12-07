/**
 * The unified Grok CLI (2.0.13) as both engines meet it: which build a command
 * runs, the OS sandbox rules, the plan's usage limit from `grok usage --json`,
 * turns priced from their models' tokens when grok reports no cost, its bundled
 * `builtin:loop`, and its `function` tool calls in a turn's stream.
 */

import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  generatedMediaFields,
  grokCliKindOf,
  grokGeneratedMedia,
  grokEffort,
  grokSandboxRefusal,
  readGrokCliKind,
  resolvedBinPath,
  underTempDir,
} from '../grok-cli.js';
import { grokUsageQuotaFrom, readGrokQuota } from '../grok-quota.js';
import { readEngineQuota } from '../engine-quota.js';
import '../cursor-commands.js';
import { grokRegistryCost } from '../persistent-grok-session.js';
import { grokRecordedSpend } from '../grok-acp-extension.js';
import { grokCommandRefusal } from '../grok-commands.js';
import { getModelPricing } from '../models.js';
import { turnStreamEvent } from '../turn-stream.js';

const dir = mkdtempSync(join(tmpdir(), 'grok-unified-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

const USAGE = {
  status: 'ok',
  plan: 'Team',
  period: 'monthly',
  usedPercent: 1.808,
  resetsAt: '2026-12-23T19:39:03Z',
  payAsYouGo: { mode: 'noPersonalLimit', usedCents: 0 },
  partialFailure: null,
};

/** A stand-in grok: `--version` and `usage --json` answer as the unified build does. */
function fakeGrok(name: string, version: string, usage: unknown = USAGE): string {
  const bin = join(dir, name);
  writeFileSync(
    bin,
    `#!${process.execPath}\n` +
      `const a = process.argv.slice(2);\n` +
      `if (a[0] === '--version') { console.log(${JSON.stringify(version)}); process.exit(0); }\n` +
      `if (a[0] === 'usage' && a[1] === '--json') { console.log(${JSON.stringify(JSON.stringify(usage))}); process.exit(0); }\n` +
      `process.exit(2);\n`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

describe('which build a command runs', () => {
  it('reads it from --version', () => {
    expect(grokCliKindOf('grok 2.0.13 (c886b8920efa, public 1.0.104) [unified]\n')).toBe('grok-unified');
    expect(grokCliKindOf('grok 1.0.104 (c886b8920efa) [stable]\n')).toBe('grok');
    expect(grokCliKindOf('2026.12.04-3564be9\n')).toBe('cursor');
    expect(grokCliKindOf('')).toBe('unknown');
  });

  it('runs the binary for it, and calls one that does not run unknown', async () => {
    expect(await readGrokCliKind(fakeGrok('g1', 'grok 2.0.13 (abc, public 1.0.104) [unified]'))).toBe('grok-unified');
    expect(await readGrokCliKind(join(dir, 'missing'))).toBe('unknown');
  });

  it('resolves a command to the file a link points at, through PATH', () => {
    const target = fakeGrok('agent-host-2.0.13-macos-aarch64', 'grok 2.0.13 [unified]');
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    symlinkSync(target, join(bin, 'cursor-agent-test'));
    vi.stubEnv('PATH', `${bin}:/usr/bin`);
    expect(resolvedBinPath('cursor-agent-test')).toMatch(/agent-host-2\.0\.13-macos-aarch64$/);
    expect(resolvedBinPath('no-such-command-here')).toBeUndefined();
  });
});

describe("grok's OS sandbox rules", () => {
  it('refuses read-only under the temp directory, and nothing else', () => {
    expect(underTempDir(join(dir, 'p'))).toBe(true);
    expect(grokSandboxRefusal('read-only', join(dir, 'p'), 'Cursor')?.message).toMatch(
      /^Cursor read-only cannot protect a project under the temp directory/,
    );
    expect(grokSandboxRefusal('read-only', '/opt/project', 'Cursor')).toBeUndefined();
    expect(grokSandboxRefusal('workspace-write', join(dir, 'p'), 'Cursor')).toBeUndefined();
    expect(grokSandboxRefusal('danger-full-access', join(dir, 'p'), 'Cursor')).toBeUndefined();
    expect(grokSandboxRefusal(undefined, join(dir, 'p'), 'Cursor')).toBeUndefined();
  });

  it("maps clawo's effort to grok's", () => {
    expect(grokEffort('high')).toBe('high');
    expect(grokEffort('max')).toBe('xhigh');
    expect(grokEffort('ultra')).toBe('xhigh');
    expect(grokEffort('auto')).toBeUndefined();
    expect(grokEffort(undefined)).toBeUndefined();
  });
});

describe("the plan's usage limit", () => {
  it('builds the quota from grok usage --json', () => {
    const q = grokUsageQuotaFrom(USAGE, 'grok', 'grok usage --json', new Date('2026-12-07T00:00:00Z'));
    expect(q).toEqual({
      engine: 'grok',
      plan: 'Team',
      windows: [{ name: 'monthly', usedPercent: 1.8, remainingPercent: 98.2, resetsAt: '2026-12-23T19:39:03.000Z' }],
      source: 'grok usage --json',
      readAt: '2026-12-07T00:00:00.000Z',
      raw: { usage: USAGE },
    });
    const capped = grokUsageQuotaFrom(
      { ...USAGE, payAsYouGo: { mode: 'limit', usedCents: 500, limitCents: 2000 } },
      'cursor',
      's',
    );
    expect(capped?.windows[1]).toEqual({ name: 'pay-as-you-go', usedPercent: 25, remainingPercent: 75 });
    expect(grokUsageQuotaFrom({ status: 'error' }, 'grok', 's')).toBeUndefined();
    expect(grokUsageQuotaFrom(undefined, 'grok', 's')).toBeUndefined();
  });

  it('reads the grok quota from usage --json before anything else', async () => {
    const q = await readGrokQuota({ bin: fakeGrok('g2', 'grok 2.0.13 [unified]') });
    expect(q).toMatchObject({ engine: 'grok', plan: 'Team', source: 'grok usage --json' });
  });

  it('reads the cursor quota the same way when cursor-agent runs the unified Grok CLI', async () => {
    vi.stubEnv('CURSOR_BIN', fakeGrok('g3', 'grok 2.0.13 (abc, public 1.0.104) [unified]'));
    const q = await readEngineQuota('cursor', {});
    expect(q).toMatchObject({
      engine: 'cursor',
      plan: 'Team',
      windows: [{ name: 'monthly', usedPercent: 1.8 }],
      source: 'cursor-agent usage --json (the unified Grok CLI)',
    });
  });
});

describe('a turn grok reports no cost for', () => {
  it("prices end.modelUsage from each model's tokens, the input being the uncached part", () => {
    const composer = getModelPricing('composer-2.5');
    const cost = grokRegistryCost({
      'composer-2.5': {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cacheReadInputTokens: 1_000_000,
        cacheCreationInputTokens: 0,
      },
    });
    expect(cost).toBeCloseTo(composer.input + composer.output + (composer.cached ?? 0), 9);
  });

  it("prices grok usage's record, whose input includes the cache reads", () => {
    const opus = getModelPricing('claude-opus-5-5');
    const cost = grokRegistryCost({
      'claude-opus-5-5-high': { inputTokens: 3_000_000, cachedReadTokens: 1_000_000, outputTokens: 0 },
    });
    expect(cost).toBeCloseTo(2 * opus.input + (opus.cached ?? 0), 9);
    // `auto` bills as Composer 2.5.
    expect(grokRegistryCost({ auto: { inputTokens: 1_000_000 } })).toBeCloseTo(
      getModelPricing('composer-2.5').input,
      9,
    );
  });

  it('is undefined when nothing names a model', () => {
    expect(grokRegistryCost(undefined)).toBeUndefined();
    expect(grokRegistryCost({})).toBeUndefined();
  });
});

describe("a session's spend in grok's record", () => {
  it('sums the turns that ended since a time, priced from their models, the record read from grok usage <id>', async () => {
    const record = {
      turns: [
        // Before the run: not counted.
        {
          endedAt: '2026-12-07T10:00:00Z',
          inputTokens: 5,
          outputTokens: 5,
          modelUsage: { 'grok-4.7': { inputTokens: 5 } },
        },
        {
          endedAt: '2026-12-07T17:18:04Z',
          inputTokens: 2_027_281,
          outputTokens: 114_620,
          cachedReadTokens: 1_656_448,
          modelUsage: {
            'grok-4.7': {
              inputTokens: 2_027_281,
              outputTokens: 114_620,
              cachedReadTokens: 1_656_448,
              cacheCreationTokens: 0,
            },
          },
        },
      ],
    };
    const bin = join(dir, 'grok-record');
    writeFileSync(
      bin,
      `#!${process.execPath}\n` +
        `const a = process.argv.slice(2);\n` +
        `if (a[0] === 'usage' && a[1] === 's-1') { console.log(${JSON.stringify(JSON.stringify(record))}); process.exit(0); }\n` +
        `console.error('No usage recorded'); process.exit(1);\n`,
    );
    chmodSync(bin, 0o755);
    const since = Date.parse('2026-12-07T17:01:57Z');
    const spent = await grokRecordedSpend(bin, 's-1', since, undefined);
    expect(spent).toMatchObject({ inputTokens: 2_027_281, outputTokens: 114_620, cachedReadTokens: 1_656_448 });
    expect(spent!.costUsd).toBeCloseTo(grokRegistryCost(record.turns[1].modelUsage)!, 9);
    expect(await grokRecordedSpend(bin, 'unknown', since, undefined)).toBeUndefined();
  });
});

describe('the unified build in commands and streams', () => {
  it('refuses builtin:loop in a one-shot session, as /loop', () => {
    expect(grokCommandRefusal('/builtin:loop 5m check the build')).toMatch(
      /^\/builtin:loop schedules its job inside the grok process/,
    );
    expect(grokCommandRefusal('/loop 5m check')).toMatch(/^\/loop schedules its job/);
    expect(grokCommandRefusal('/builtin:imagine a cat')).toBeUndefined();
  });

  it('names a function tool call by its name and reads its arguments', () => {
    const started = turnStreamEvent({
      type: 'tool_use',
      subtype: 'started',
      call_id: 'f1',
      tool_call: { function: { name: 'write', arguments: '{"file_path":"/x","content":"y"}' } },
    });
    expect(started).toMatchObject({
      event: 'tool_use',
      data: { name: 'write', id: 'f1', input: { file_path: '/x', content: 'y' } },
    });
    const failed = turnStreamEvent({
      type: 'tool_result',
      call_id: 'f1',
      tool_call: { function: { name: 'write', arguments: '{}', result: { error: { message: 'denied' } } } },
    });
    expect(failed).toMatchObject({ event: 'tool_result', data: { name: 'write', isError: true } });
  });
});

describe("grok's media tools", () => {
  it('reads the file each image and video tool saved, by its result type', () => {
    expect(grokGeneratedMedia({ type: 'ImageGen', path: '/a/x.jpg', filename: 'x.jpg' }, 'a cat')).toEqual({
      kind: 'image',
      path: '/a/x.jpg',
      prompt: 'a cat',
    });
    expect(grokGeneratedMedia({ type: 'ImageEdit', path: '/a/e.png' })?.kind).toBe('image');
    expect(grokGeneratedMedia({ type: 'ImageToVideo', path: '/a/v.mp4' })?.kind).toBe('video');
    expect(grokGeneratedMedia({ type: 'ReferenceToVideo', path: '/a/r.mp4' })?.kind).toBe('video');
    expect(grokGeneratedMedia({ type: 'VideoGen', path: '/a/t.mp4' })?.kind).toBe('video');
    // Any other tool, or a result with no file, is not media.
    expect(grokGeneratedMedia({ type: 'SearchReplace', path: '/a/x.ts' })).toBeUndefined();
    expect(grokGeneratedMedia({ type: 'ImageGen' })).toBeUndefined();
    expect(grokGeneratedMedia(undefined)).toBeUndefined();
  });

  it('puts them on a result event as generated_images and generated_videos', () => {
    expect(
      generatedMediaFields([
        { kind: 'image', path: '/a/x.jpg', prompt: 'p' },
        { kind: 'video', path: '/a/v.mp4' },
      ]),
    ).toEqual({
      generated_images: [{ path: '/a/x.jpg', revisedPrompt: 'p' }],
      generated_videos: [{ path: '/a/v.mp4' }],
    });
    expect(generatedMediaFields([])).toEqual({});
  });
});
