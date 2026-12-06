/**
 * A read-only fan-out agent on the claude engine, through the session manager
 * and the Claude Code session, against a mocked `claude` process. A read-only
 * Claude session runs in plan mode, where the model writes its answer to the
 * plan file and ends the turn with a summary (Claude Code 2.1.337, `-p`): the
 * agent's output has to carry that plan.
 */

import { describe, it, expect, vi, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// SessionManager resolves its persisted-session registry from os.homedir() at
// module load, so HOME has to be redirected before the import.
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-home-fanout-plan-'));
const PROJECT = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-fanout-plan-'));
const ORIGINAL_HOME = process.env.HOME;
process.env.HOME = FAKE_HOME;
afterAll(() => {
  process.env.HOME = ORIGINAL_HOME;
  fs.rmSync(FAKE_HOME, { recursive: true, force: true });
  fs.rmSync(PROJECT, { recursive: true, force: true });
});

const PLAN_PATH = path.join(FAKE_HOME, '.claude', 'plans', 'review-the-module.md');
const PLAN = '# Findings\n\n1. The cache never expires.\n2. The retry loop has no limit.';
const SUMMARY = 'Two findings; the full report is in the plan file.';

function stream() {
  const s = new EventEmitter() as EventEmitter & Record<'resume' | 'pause' | 'setEncoding' | 'destroy', () => void>;
  s.resume = vi.fn();
  s.pause = vi.fn();
  s.setEncoding = vi.fn();
  s.destroy = vi.fn();
  return s;
}

/** A `claude -p` in plan mode: each message is answered by a turn that writes the plan file. */
class PlanModeClaude extends EventEmitter {
  // A pid no process can have: stopping the session signals the pid's process group on this machine.
  pid = 2_147_483_647;
  killed = false;
  exitCode: number | null = null;
  stdout = stream();
  stderr = stream();
  unref = vi.fn();
  args: string[];
  stdin = {
    write: vi.fn((line: string) => {
      const msg = JSON.parse(String(line).trim()) as Record<string, unknown>;
      queueMicrotask(() => this.answer(msg));
      return true;
    }),
    end: vi.fn(),
    on: vi.fn(),
    writable: true,
  };
  constructor(args: string[]) {
    super();
    this.args = args;
  }
  emitLine(event: unknown): void {
    this.stdout.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
  }
  answer(msg: Record<string, unknown>): void {
    if (msg.type === 'control_request') {
      const req = msg.request as Record<string, unknown>;
      const response = req.subtype === 'get_plan' ? { exists: true, path: PLAN_PATH, content: `${PLAN}\n` } : null;
      this.emitLine({
        type: 'control_response',
        response: { subtype: 'success', request_id: msg.request_id, response },
      });
      return;
    }
    if (msg.type !== 'user') return;
    const uuid = msg.uuid as string;
    this.emitLine({ type: 'user', message: msg.message, uuid, isReplay: true });
    this.emitLine({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'Write', input: { file_path: PLAN_PATH, content: PLAN } }],
      },
    });
    this.emitLine({
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: `File created successfully at: ${PLAN_PATH}` },
        ],
      },
    });
    this.emitLine({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: SUMMARY }] } });
    this.emitLine({
      type: 'result',
      subtype: 'success',
      result: SUMMARY,
      num_turns: 3,
      user_message_uuids: [uuid],
      usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    });
  }
  kill() {
    this.killed = true;
    this.emit('close', 143);
  }
}

const spawned: PlanModeClaude[] = [];
vi.mock('../engine-spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../engine-spawn.js')>()),
  spawnEngine: vi.fn((_bin: string, args: string[]) => {
    const proc = new PlanModeClaude(args);
    spawned.push(proc);
    queueMicrotask(() => proc.emitLine({ type: 'system', subtype: 'init', session_id: 'conv-1', tools: [] }));
    return proc;
  }),
}));

const { SessionManager } = await import('../session-manager.js');
const { Fanout } = await import('../fanout.js');

const nullLogger = { debug() {}, info() {}, warn() {}, error() {} };

describe('a read-only fan-out agent on claude', () => {
  it('reports the plan its plan-mode turn wrote, not only the summary after it', async () => {
    const manager = new SessionManager({ claudeBin: 'claude' }, nullLogger);
    const fan = new Fanout(
      {
        task: 'review the module',
        projectDir: PROJECT,
        agents: [{ name: 'reviewer', engine: 'claude', model: 'claude-sonnet-4-6', sandboxMode: 'read-only' }],
        agentTimeoutMs: 10_000,
      },
      manager,
    );
    const session = await fan.run();
    const args = spawned[0].args;
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(session.results).toHaveLength(1);
    expect(session.results[0].ok).toBe(true);
    expect(session.results[0].output).toBe(`${PLAN}\n\n${SUMMARY}`);
    await manager.shutdown();
  });
});
