/**
 * A council node hands each seat's `mode` and `command` to the Council engine,
 * which sends the seat's round turns with them (see member-run.test.ts).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CouncilConfig } from '../../types.js';

const { configs } = vi.hoisted(() => ({ configs: [] as CouncilConfig[] }));

vi.mock('../../council.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../council.js')>();
  const { EventEmitter } = await import('node:events');
  class RecordingCouncil extends EventEmitter {
    constructor(config: CouncilConfig) {
      super();
      configs.push(config);
    }
    getSession() {
      return null;
    }
    abort() {}
    async run(task: string) {
      return { status: 'consensus', task, responses: [], finalSummary: 'agreed' };
    }
  }
  return { ...actual, Council: RecordingCouncil };
});

const { RunKernel } = await import('../../kernel/engine.js');
const { registerDefaultExecutors } = await import('../../kernel/nodes/index.js');

let tmp: string;
const saved = process.env.CLAWO_WF_DIR;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-council-members-'));
  process.env.CLAWO_WF_DIR = path.join(tmp, 'wf');
  configs.length = 0;
});
afterEach(() => {
  if (saved === undefined) delete process.env.CLAWO_WF_DIR;
  else process.env.CLAWO_WF_DIR = saved;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('a council node', () => {
  it("hands each seat's mode and command to the council", async () => {
    const kernel = registerDefaultExecutors(new RunKernel({ manager: {} as never }));
    const record = await kernel.start({
      name: 'c',
      cwd: tmp,
      nodes: [
        {
          id: 'council',
          kind: 'council',
          task: 'decide on the cache layer',
          agents: [
            { name: 'a', engine: 'agy', command: '/teamwork' },
            { name: 'b', engine: 'claude', mode: 'review' },
            { name: 'c', engine: 'codex' },
          ],
        },
      ],
    });
    const done = await kernel.wait(record.runId);
    expect(done?.state).toBe('completed');
    const seats = configs[0].agents;
    expect(seats.map((s) => [s.name, s.mode, s.command])).toEqual([
      ['a', undefined, '/teamwork'],
      ['b', 'review', undefined],
      ['c', undefined, undefined],
    ]);
    expect(seats[2]).not.toHaveProperty('mode');
    expect(seats[2]).not.toHaveProperty('command');
  });
});
