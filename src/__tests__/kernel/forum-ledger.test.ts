/**
 * Who hands a member its messages, and which posts count as messages (src/kernel/forum/ledger.ts):
 * a claim just made is held though its pid is not written yet, one left without a pid is broken, and
 * an append cut short does not make the next message undeliverable.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createForum, forumLocation, forumRuntimeAppend } from '../../kernel/forum.js';
import { claimFor, holdClaim, pendingFor, tryClaimSync } from '../../kernel/forum/ledger.js';
import { postHash } from '../../kernel/forum/store.js';

const ID = 'fm-ledger-test';
const saved = { wf: process.env.CLAWO_WF_DIR, spool: process.env.CLAWO_FORUM_SPOOL_ROOT };
let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-forum-ledger-'));
  process.env.CLAWO_WF_DIR = path.join(tmp, 'wf');
  process.env.CLAWO_FORUM_SPOOL_ROOT = path.join(tmp, 'spool');
  createForum(ID, { looseNames: true, team: ['a', 'b'].map((name) => ({ name, node: '', mayReturn: true })) });
});

afterEach(() => {
  for (const [k, v] of [
    ['CLAWO_WF_DIR', saved.wf],
    ['CLAWO_FORUM_SPOOL_ROOT', saved.spool],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const send = (title: string) =>
  forumRuntimeAppend(ID, { from: 'a', title, direct: ['b'], mentions: false, visibility: 'to' }).post;

describe('a claim', () => {
  it('that names no pid yet is held for a moment, then broken', async () => {
    const lock = path.join(forumLocation(ID).store, 'claims', 'b.lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, '');
    expect(tryClaimSync(ID, 'b', () => 'mine')).toEqual({ ok: false });
    expect(await claimFor(ID, 'b', () => 'mine')).toEqual({ ok: false });
    const old = new Date(Date.now() - 1_000);
    fs.utimesSync(lock, old, old);
    expect(tryClaimSync(ID, 'b', () => 'mine')).toEqual({ ok: true, value: 'mine' });
  });

  it('is held until its holder gives it back', () => {
    const release = holdClaim(ID, 'b')!;
    expect(tryClaimSync(ID, 'b', () => 'mine')).toEqual({ ok: false });
    release();
    expect(tryClaimSync(ID, 'b', () => 'mine')).toEqual({ ok: true, value: 'mine' });
  });
});

describe('an append cut short after the ledger', () => {
  it('leaves the next message, which takes its id, deliverable', () => {
    const one = send('one');
    const orphan = { ...one, id: 'p00002', title: 'never written' };
    fs.appendFileSync(
      path.join(forumLocation(ID).store, 'authored.jsonl'),
      JSON.stringify({ id: orphan.id, from: orphan.from, hash: postHash(orphan) }) + '\n',
    );
    expect(send('two').id).toBe('p00002');
    send('three');
    expect(pendingFor(ID, 'b').pending.map((p) => p.title)).toEqual(['one', 'two', 'three']);
  });
});
