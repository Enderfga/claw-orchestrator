/**
 * clawoVersion() names the code the process loaded: a package updated on disk under a running server (an npm-linked
 * checkout rebuilt) does not change what its ledger rows say.
 */

import { describe, it, expect, vi } from 'vitest';

/** The version this package's package.json says, as the test sets it; undefined reads the real file. */
const disk = vi.hoisted(() => ({ version: undefined as string | undefined, built: undefined as string | undefined }));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const readFileSync = ((file: Parameters<typeof real.readFileSync>[0], ...rest: unknown[]) => {
    if (disk.built && String(file).endsWith('version.json')) return JSON.stringify({ version: disk.built });
    const text = (real.readFileSync as (...a: unknown[]) => string | Buffer)(file, ...rest);
    if (disk.version === undefined || !String(file).endsWith('package.json')) return text;
    const pkg = JSON.parse(String(text)) as { name?: string; version?: string };
    if (pkg.name !== '@enderfga/claw-orchestrator') return text;
    return JSON.stringify({ ...pkg, version: disk.version });
  }) as typeof real.readFileSync;
  const existsSync = (file: Parameters<typeof real.existsSync>[0]) =>
    (disk.built !== undefined && String(file).endsWith('version.json')) || real.existsSync(file);
  return { ...real, readFileSync, existsSync, default: { ...real, readFileSync, existsSync } };
});

describe('clawoVersion', () => {
  it('is read once, as the module loads, and stays when package.json changes on disk', async () => {
    disk.version = '8.14.3';
    const { clawoVersion } = await import('../provenance.js');
    // Rebuilt under the running process before its first ledger row asks.
    disk.version = '9.9.9';
    expect(clawoVersion()).toBe('8.14.3');
  });

  it('is the version the build was made from, when package.json has moved on without a rebuild', async () => {
    Object.assign(disk, { version: '9.9.9', built: '8.16.1' });
    vi.resetModules();
    expect((await import('../provenance.js')).clawoVersion()).toBe('8.16.1');
  });
});
