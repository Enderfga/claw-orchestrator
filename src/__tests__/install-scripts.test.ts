/**
 * The plugin must work when its dependencies are installed without lifecycle
 * scripts. OpenClaw installs plugins with `npm install --ignore-scripts`, so a
 * runtime dependency that builds a native addon in an install script installs
 * with exit 0 but fails to load.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

interface LockPackage {
  dev?: boolean;
  peer?: boolean;
  hasInstallScript?: boolean;
}

describe('runtime dependencies', () => {
  it('leave OpenClaw to its host: a standalone install does not pull it in', () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    expect(pkg.peerDependenciesMeta).toEqual({ openclaw: { optional: true } });
    expect(pkg.dependencies).not.toHaveProperty('openclaw');
  });

  it('need no install script', () => {
    const lock = JSON.parse(fs.readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8')) as {
      packages: Record<string, LockPackage>;
    };
    // Dev dependencies are not installed with the plugin, and peers come from the host.
    const needScripts = Object.entries(lock.packages)
      .filter(([dir, pkg]) => dir !== '' && pkg.hasInstallScript && !pkg.dev && !pkg.peer)
      .map(([dir]) => dir);
    expect(needScripts).toEqual([]);
  });
});

describe('install.sh', () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-install-'));
    fs.mkdirSync(path.join(home, 'root/@enderfga/claw-orchestrator'), { recursive: true });
    fs.writeFileSync(path.join(home, 'root/@enderfga/claw-orchestrator/package.json'), '{"version":"1.2.3"}');
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  /** The script with `npm` and `openclaw` replaced by these shell bodies, and a home of its own. */
  const install = (npmInstall: string, openclaw: string) => {
    const stub = (name: string, body: string) =>
      fs.writeFileSync(path.join(home, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    stub('npm', `case "$1" in install) ${npmInstall};; root) echo "${home}/root";; ls) echo '{}'; exit 1;; esac`);
    stub('openclaw', openclaw);
    stub('sleep', '');
    const r = spawnSync('bash', [fileURLToPath(new URL('../../install.sh', import.meta.url))], {
      env: { PATH: `${home}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home },
      encoding: 'utf8',
      timeout: 30_000,
    });
    return { code: r.status, out: r.stdout + r.stderr };
  };

  it('says that npm failed, with what npm printed', () => {
    const { code, out } = install('echo "npm error EACCES" >&2; exit 243', '');
    expect(code).toBe(1);
    expect(out).toContain('npm error EACCES');
    expect(out).toContain('npm install failed');
  });

  it('knows a restarted gateway and a loaded plugin whose lines are not the last ones printed', () => {
    const more = 'for i in $(seq 1 20000); do echo "another line of output $i"; done';
    const { code, out } = install('echo added', `echo "Restarted claw-orchestrator"; ${more}`);
    expect(code).toBe(0);
    expect(out).toContain('Gateway restarted');
    expect(out).toContain('is loaded and ready');
  });
});
