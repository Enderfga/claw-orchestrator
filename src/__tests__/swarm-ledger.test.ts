/**
 * A swarm's board keeps who was handed what (src/kernel/forum/ledger.ts): a swarm saved before it did
 * goes on the record once, as it reloads — what was handed is not handed again, and what was handed
 * in a turn that never ended is handed once more.
 */

import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'clawo-swarm-ledger-'));
process.env.CLAWO_WF_DIR = path.join(ROOT, 'wf');
process.env.CLAWO_FORUM_SPOOL_ROOT = path.join(ROOT, 'spool');
process.env.CLAWO_SWARMS_DIR = path.join(ROOT, 'swarms');
const { SwarmRuntime } = await import('../swarm-runtime.js');
const { saveSwarm, swarmBoardId } = await import('../swarm.js');
const { createForum, forumRuntimeAppend } = await import('../kernel/forum.js');
const { addStandaloneMember } = await import('../kernel/forum/store.js');

afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

/** A host whose coordinator is in a turn that takes nothing mid-turn: nothing is handed over by the pump. */
const host = {
  logger: { info: () => undefined, warn: () => undefined },
  startWorker: async () => undefined,
  stopSession: async () => undefined,
  hasSession: () => true,
  isIdle: () => false,
  startTurn: async () => undefined,
  deliverMidTurn: async () => false,
  interrupt: async () => undefined,
  resumeIdOf: () => undefined,
  describe: () => ({ engine: 'claude', readOnly: false, cwd: os.tmpdir() }),
  freeSlots: () => undefined,
  usageLimit: () => undefined,
  isBudgetError: () => false,
  withLandHold: async <T>(_c: string, _m: string, fn: () => Promise<T>) => fn(),
  retiredUsd: () => 0,
  setRetiredUsd: () => undefined,
};

describe('a swarm saved before the board kept its own record', () => {
  it('is put on the record once: handed posts stay handed, those of an unfinished turn are handed once more', async () => {
    const id = 'sw-legacy-1';
    const board = swarmBoardId(id);
    createForum(board, { looseNames: true, config: { push: 'none' } });
    addStandaloneMember(board, 'coordinator');
    const post = (body: string) =>
      forumRuntimeAppend(board, { from: 'orchestrator', title: body, body, direct: ['coordinator'], mentions: false })
        .post.id;
    const handedLongAgo = post('one');
    const inUnfinishedTurn = post('two');
    const stillWaiting = post('three');
    const now = new Date().toISOString();
    saveSwarm({
      id,
      coordinator: 'lead',
      board,
      cwd: os.tmpdir(),
      spec: {},
      state: 'running',
      turns: 2,
      retiredUsd: 0,
      pairs: {},
      createdAt: now,
      members: {
        coordinator: {
          name: 'coordinator',
          session: 'lead',
          engine: 'claude',
          workspace: { kind: 'inherit', cwd: os.tmpdir() },
          readOnly: false,
          state: 'idle',
          turns: 2,
          errors: 0,
          landed: [],
          briefed: true,
          addedAt: now,
          // The fields a swarm kept before.
          pending: [stillWaiting],
          handed: [inUnfinishedTurn],
          redelivered: [],
        } as never,
      },
    });

    const rt = SwarmRuntime.attach(host as never, 'lead', {}, os.tmpdir());
    const first = rt.inboxFor('lead', false)!;
    expect(first.ids.sort()).toEqual([inUnfinishedTurn, stillWaiting].sort());
    expect(first.ids).not.toContain(handedLongAgo);
    rt.handed('lead', first.ids, 't-after-reload');
    rt.turnEnded('lead', { text: 'ok' });
    // Handed once more, and settled: not again.
    expect(rt.inboxFor('lead', true)).toBeUndefined();
    rt.flush();
    const saved = JSON.parse(fs.readFileSync(path.join(process.env.CLAWO_SWARMS_DIR!, `${id}.json`), 'utf8'));
    expect(saved.members.coordinator.pending).toBeUndefined();
    rt.detach(true);
  });
});

describe('a swarm that ends stops its workers with its reason', () => {
  it("ended at its budget: the worker's turn is interrupted with the budget, not left to its engine's last words", async () => {
    const id = 'sw-halt-1';
    const board = swarmBoardId(id);
    createForum(board, { looseNames: true, config: { push: 'none' } });
    addStandaloneMember(board, 'coordinator');
    const now = new Date().toISOString();
    const member = (name: string, session: string) => ({
      name,
      session,
      engine: 'grok',
      workspace: { kind: 'inherit', cwd: os.tmpdir() },
      readOnly: name !== 'coordinator',
      state: 'working',
      turns: 1,
      errors: 0,
      landed: [],
      briefed: true,
      addedAt: now,
    });
    saveSwarm({
      id,
      coordinator: 'lead2',
      board,
      cwd: os.tmpdir(),
      spec: {},
      state: 'running',
      turns: 2,
      retiredUsd: 0,
      pairs: {},
      createdAt: now,
      members: { coordinator: member('coordinator', 'lead2'), reviewer: member('reviewer', 'lead2-reviewer') } as never,
    });
    const interrupts: Array<{ name: string; reason?: string }> = [];
    const h = { ...host, interrupt: async (name: string, reason?: string) => void interrupts.push({ name, reason }) };
    const rt = SwarmRuntime.attach(h as never, 'lead2', {}, os.tmpdir());
    await rt.end('budget', 'Budget exceeded for session "lead2" (claude): spent $0.5411 of $0.5000 cap.');
    // The coordinator's turn in flight stops as well: the cap covers it too.
    const reason =
      'the swarm ended (budget): Budget exceeded for session "lead2" (claude): spent $0.5411 of $0.5000 cap.';
    expect(interrupts).toEqual([
      { name: 'lead2', reason },
      { name: 'lead2-reviewer', reason },
    ]);
    rt.detach(true);
  });
});
