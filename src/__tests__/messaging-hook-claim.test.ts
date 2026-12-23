/**
 * An engine's hook in a terminal pane hands the waiting messages over as it prints them and records
 * that as the process ends: until then nobody else may find them pending and hand them over too.
 */

import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'clawo-hook-claim-'));
process.env.CLAWO_WF_DIR = path.join(ROOT, 'wf');
process.env.CLAWO_FORUM_SPOOL_ROOT = path.join(ROOT, 'spool');
delete process.env.CLAWO_HEADLESS;

const record = {
  name: 'agy-pane',
  kind: 'tty' as const,
  tty: { agent: 'agy', pane: '%7', agentPid: process.pid, tmuxSession: 'work' },
};
vi.mock('../messaging/adapters/tty.js', async (original) => ({
  ...(await original<typeof import('../messaging/adapters/tty.js')>()),
  ttyIdentity: async () => ({ name: record.name, record }),
}));
const { hookCommand } = await import('../messaging/cli.js');
const { upsertMember } = await import('../kernel/forum/members.js');
const { claimFor, pendingFor } = await import('../kernel/forum/ledger.js');
const { ensureStandingForum, postMessage } = await import('../messaging/standing.js');

afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

describe('a terminal agent’s hook', () => {
  it('keeps the claim on the messages it prints until their delivery is on record', async () => {
    const id = ensureStandingForum();
    upsertMember(id, record as never);
    postMessage(id, { from: 'lead', to: [record.name], text: 'use port 8081' });

    const before = process.listeners('beforeExit');
    expect(await hookCommand('agy', 'pre', '{}')).toContain('use port 8081');
    expect(await claimFor(id, record.name, () => 'taken')).toEqual({ ok: false });

    const exiting = process.listeners('beforeExit').filter((l) => !before.includes(l));
    expect(exiting).toHaveLength(1);
    exiting[0](0);
    process.off('beforeExit', exiting[0]);
    expect(pendingFor(id, record.name).pending).toEqual([]);
    expect(await claimFor(id, record.name, () => 'taken')).toEqual({ ok: true, value: 'taken' });
  });
});
