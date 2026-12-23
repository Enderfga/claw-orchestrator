/**
 * An engine's hook in a terminal pane hands the waiting messages over as it prints them and records
 * that as the process ends: until then nobody else may find them pending and hand them over too.
 */

import { describe, it, expect, afterAll, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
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
const { removeMember, upsertMember } = await import('../kernel/forum/members.js');
const { paneKey } = await import('../messaging/markers.js');
const { claimFor, pendingFor, recordDelivered } = await import('../kernel/forum/ledger.js');
const { ensureStandingForum, postMessage } = await import('../messaging/standing.js');

afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

describe('a terminal agent’s hook', () => {
  /** A pid that was a process and is none now. */
  const gone = (): number => spawnSync('true').pid;
  const put = (id: string, name: string, agentPid: number, pane = '%7') =>
    upsertMember(id, { name, kind: 'tty', tty: { agent: 'agy', pane, agentPid } });
  /** Run the hook and let the process "end": what it handed over is on record. */
  const hook = async () => {
    const before = process.listeners('beforeExit');
    const out = await hookCommand('agy', 'pre', '{}');
    for (const l of process.listeners('beforeExit').filter((x) => !before.includes(x))) {
      l(0);
      process.off('beforeExit', l);
    }
    return out;
  };

  it('hands over its own messages, not those of an agent that was in the pane before it', async () => {
    const id = ensureStandingForum();
    put(id, 'alice', gone());
    put(id, 'proj:1', process.pid);
    postMessage(id, { from: 'lead', to: ['alice'], text: 'for alice only' });
    postMessage(id, { from: 'lead', to: ['proj:1'], text: 'for proj' });
    const out = await hook();
    expect(out).toContain('for proj');
    expect(out).not.toContain('for alice only');
    expect(pendingFor(id, 'alice').pending).toHaveLength(1);
    expect(pendingFor(id, 'proj:1').pending).toEqual([]);
    for (const n of ['alice', 'proj:1']) removeMember(id, n);
  });

  it('hands an agent restarted under its name what waited, and a clawo session’s mail to nobody', async () => {
    const id = ensureStandingForum();
    // The name it joined under when a session had its own (`<name>~<pane>`).
    const renamed = `${record.name}~${paneKey('%7')}`;
    put(id, renamed, gone());
    postMessage(id, { from: 'lead', to: [renamed], text: 'while you were away' });
    upsertMember(id, { name: record.name, kind: 'session', session: { session: record.name } });
    postMessage(id, { from: 'lead', to: [record.name], text: 'for the session' });
    const out = await hook();
    expect(out).toContain('while you were away');
    expect(out).not.toContain('for the session');
    removeMember(id, renamed);
    expect(await hook()).not.toContain('for the session');
    recordDelivered(
      id,
      record.name,
      pendingFor(id, record.name).pending.map((p) => p.id),
      'push',
    );
    removeMember(id, record.name);
  });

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
