/**
 * clawoVersion() names the code the process loaded: a package updated on disk under a running server (an npm-linked
 * checkout rebuilt) does not change what its ledger rows say.
 */

import { describe, it, expect, vi } from 'vitest';

/** The version this package's package.json says, as the test sets it; undefined reads the real file. */
const disk = vi.hoisted(() => ({ version: undefined as string | undefined }));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const readFileSync = ((file: Parameters<typeof real.readFileSync>[0], ...rest: unknown[]) => {
    const text = (real.readFileSync as (...a: unknown[]) => string | Buffer)(file, ...rest);
    if (disk.version === undefined || !String(file).endsWith('package.json')) return text;
    const pkg = JSON.parse(String(text)) as { name?: string; version?: string };
    if (pkg.name !== '@enderfga/claw-orchestrator') return text;
    return JSON.stringify({ ...pkg, version: disk.version });
  }) as typeof real.readFileSync;
  return { ...real, readFileSync, default: { ...real, readFileSync } };
});

describe('clawoVersion', () => {
  it('is read once, as the module loads, and stays when package.json changes on disk', async () => {
    disk.version = '8.14.3';
    const { clawoVersion } = await import('../provenance.js');
    // Rebuilt under the running process before its first ledger row asks.
    disk.version = '9.9.9';
    expect(clawoVersion()).toBe('8.14.3');
  });
});
