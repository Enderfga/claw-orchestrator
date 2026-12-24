/**
 * The background work a Claude Code session's turns launch, as the wrapper
 * counts it (`pendingBackground`): Workflow runs and Agents whose call answered
 * `async_launched`, until the turn the CLI starts to report each has ended.
 *
 * Event shapes are those Claude Code 2.1.337 declares for stream-json (the
 * `tool_use_result` of a user message, `system/task_started`,
 * `system/task_notification`, `system/background_tasks_changed`), trimmed to the
 * fields the wrapper reads; the notification-then-init order of a report turn
 * was measured on 2.1.333.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import type { SessionConfig, TurnResult } from '../types.js';

function createMockStream() {
  const stream = new EventEmitter() as EventEmitter &
    Record<'resume' | 'pause' | 'setEncoding' | 'destroy', () => void>;
  stream.resume = vi.fn();
  stream.pause = vi.fn();
  stream.setEncoding = vi.fn();
  stream.destroy = vi.fn();
  return stream;
}

/** A `claude` process whose stdout the test writes. */
class MockProcess extends EventEmitter {
  // A pid no process can have: stopping the session signals the pid's process group on this machine.
  pid = 2_147_483_647;
  killed = false;
  exitCode: number | null = null;
  stdout = createMockStream();
  stderr = createMockStream();
  unref = vi.fn();
  written: Array<Record<string, unknown>> = [];
  stdin = {
    write: vi.fn((line: string) => {
      this.written.push(JSON.parse(String(line).trim()) as Record<string, unknown>);
      return true;
    }),
    end: vi.fn(),
    on: vi.fn(),
    writable: true,
  };
  emitLine(event: unknown): void {
    this.stdout.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
  }
  kill() {
    this.killed = true;
    this.emit('close', 143);
  }
  lastMessage(): string {
    return this.written.filter((m) => m.type === 'user').at(-1)!.uuid as string;
  }
}

let proc: MockProcess;
vi.mock('../engine-spawn.js', () => ({
  spawnEngine: vi.fn(() => {
    proc = new MockProcess();
    return proc;
  }),
}));

const { PersistentClaudeSession } = await import('../persistent-session.js');
const { SESSION_EVENT } = await import('../constants.js');

type Session = InstanceType<typeof PersistentClaudeSession>;

const flush = () => new Promise<void>((r) => setImmediate(r));

async function started(): Promise<Session> {
  const config: SessionConfig = { name: 'bg', cwd: '/tmp/clawo-claude-bg', permissionMode: 'acceptEdits' };
  const session = new PersistentClaudeSession(config);
  const p = session.start();
  proc.emitLine({ type: 'system', subtype: 'init', session_id: 's1' });
  await p;
  return session;
}

/** A tool call of the main conversation and its result, with the result's structured form. */
function call(id: string, name: string, toolUseResult: unknown, extra: Record<string, unknown> = {}): void {
  proc.emitLine({
    type: 'assistant',
    parent_tool_use_id: null,
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] },
    ...extra,
  });
  proc.emitLine({
    type: 'user',
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'launched' }] },
    tool_use_result: toolUseResult,
    ...extra,
  });
}

const workflowLaunch = (taskId: string) => ({
  status: 'async_launched',
  taskId,
  taskType: 'local_workflow',
  workflowName: 'review',
  runId: `wf_${taskId}`,
});
const agentLaunch = (agentId: string) => ({ status: 'async_launched', isAsync: true, agentId, description: 'd' });

/** A send whose turn runs `during`, then ends with `reply`. */
async function turn(session: Session, during: () => void, reply = 'launched it'): Promise<TurnResult> {
  const result = session.send('go', { waitForComplete: true, timeout: 5_000 }) as Promise<TurnResult>;
  await flush();
  const uuid = proc.lastMessage();
  during();
  proc.emitLine({
    type: 'result',
    subtype: 'success',
    result: reply,
    num_turns: 1,
    user_message_uuids: [uuid],
  });
  return result;
}

/** The turn the CLI starts for a finished task: an init, its text, a result that answers no message. */
function reportTurn(text: string): void {
  proc.emitLine({ type: 'system', subtype: 'init', session_id: 's1' });
  proc.emitLine({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  proc.emitLine({ type: 'result', subtype: 'success', result: text, origin: { kind: 'task-notification' } });
}

/** The session's events of interest, in order. */
function record(session: Session): string[] {
  const seen: string[] = [];
  session.on(SESSION_EVENT.UNSOLICITED_RESULT, (e: unknown) => seen.push(`turn:${(e as { result: string }).result}`));
  session.on(SESSION_EVENT.BACKGROUND_DONE, () => seen.push('done'));
  return seen;
}

describe('background work of a Claude Code session', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('counts a Workflow run and a background Agent, each until the turn that reports it has ended', async () => {
    const session = await started();
    const seen = record(session);
    await turn(session, () => {
      proc.emitLine({
        type: 'system',
        subtype: 'task_started',
        task_id: 'w1',
        tool_use_id: 'tu_wf',
        task_type: 'local_workflow',
        description: 'review',
      });
      call('tu_wf', 'Workflow', workflowLaunch('w1'));
      call('tu_ag', 'Agent', agentLaunch('a1'));
    });
    expect(session.pendingBackground()).toBe(2);

    // The agent ends: it still counts until the turn the CLI starts for it is over.
    proc.emitLine({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'a1',
      tool_use_id: 'tu_ag',
      status: 'completed',
    });
    expect(session.pendingBackground()).toBe(2);
    reportTurn('agent report');
    expect(session.pendingBackground()).toBe(1);

    // The workflow's notification names only its task.
    proc.emitLine({ type: 'system', subtype: 'task_notification', task_id: 'w1', status: 'completed' });
    reportTurn('workflow report');
    expect(session.pendingBackground()).toBe(0);
    // The report turn goes out before the count says it is done.
    expect(seen).toEqual(['turn:agent report', 'turn:workflow report', 'done']);
  });

  it("counts work that ends while another's report turn runs until a turn of its own reports it", async () => {
    const session = await started();
    await turn(session, () => {
      call('tu_a', 'Agent', agentLaunch('a1'));
      call('tu_b', 'Agent', agentLaunch('b1'));
    });
    proc.emitLine({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'a1',
      tool_use_id: 'tu_a',
      status: 'completed',
    });
    proc.emitLine({ type: 'system', subtype: 'init', session_id: 's1' });
    // b ends while a's report turn runs: the end of that turn is not b's report.
    proc.emitLine({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'b1',
      tool_use_id: 'tu_b',
      status: 'completed',
    });
    proc.emitLine({ type: 'result', subtype: 'success', result: 'a report', origin: { kind: 'task-notification' } });
    expect(session.pendingBackground()).toBe(1);
    reportTurn('b report');
    expect(session.pendingBackground()).toBe(0);
  });

  it('counts nothing that does not report back to this conversation', async () => {
    const session = await started();
    await turn(session, () => {
      // A workflow script that did not compile: nothing runs.
      proc.emitLine({
        type: 'user',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_bad', is_error: true, content: 'x' }],
        },
        tool_use_result: { ...workflowLaunch('w9'), error: 'SyntaxError' },
      });
      // A sub-agent's own background agent reports to the sub-agent.
      call('tu_sub', 'Agent', agentLaunch('a9'), { parent_tool_use_id: 'tu_parent' });
      // A background shell may run as long as the process does.
      call('tu_sh', 'Bash', { stdout: '', stderr: '', backgroundTaskId: 'b1' });
      // An agent that finished in the call.
      call('tu_done', 'Agent', { status: 'completed', agentId: 'a8', content: [] });
    });
    expect(session.pendingBackground()).toBe(0);
  });

  it('settles work whose notification came during a turn that took it in, once no turn starts for it', async () => {
    const session = await started();
    const seen = record(session);
    await turn(session, () => call('tu_ag', 'Agent', agentLaunch('a1')));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // The next turn is running when the agent ends, and its result comes first.
    await turn(session, () =>
      proc.emitLine({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'a1',
        tool_use_id: 'tu_ag',
        status: 'completed',
      }),
    );
    expect(session.pendingBackground()).toBe(1);
    vi.advanceTimersByTime(14_000);
    expect(session.pendingBackground()).toBe(1);
    vi.advanceTimersByTime(1_000);
    expect(session.pendingBackground()).toBe(0);
    expect(seen).toEqual(['done']);
  });

  it('leaves the count when a task stopped with no report: no turn starts for it within a minute', async () => {
    const session = await started();
    const seen = record(session);
    await turn(session, () => call('tu_wf', 'Workflow', workflowLaunch('w1')));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    proc.emitLine({ type: 'system', subtype: 'task_notification', task_id: 'w1', status: 'stopped' });
    vi.advanceTimersByTime(59_000);
    expect(session.pendingBackground()).toBe(1);
    vi.advanceTimersByTime(1_000);
    expect(session.pendingBackground()).toBe(0);
    expect(seen).toEqual(['done']);
  });

  it("ends the count at once when the CLI's own spend cap stops its background agents, its total taken", async () => {
    const session = await started();
    const seen = record(session);
    await turn(session, () => call('tu_wf', 'Workflow', workflowLaunch('w1')));
    expect(session.pendingBackground()).toBe(1);
    proc.stderr.emit('data', Buffer.from('Budget limit reached ($2.15 of $2); stopping background agents.\n'));
    expect(session.pendingBackground()).toBe(0);
    expect(seen).toEqual(['done']);
    // The workflow's agents are in the CLI's running total, which no result reported.
    expect(session.getStats().costUsd).toBeCloseTo(2.15, 9);
  });

  const budgetStop = (usd: string) =>
    proc.stderr.emit('data', Buffer.from(`Budget limit reached ($${usd} of $2); stopping background agents.\n`));
  const costResult = (total: number) =>
    proc.emitLine({ type: 'result', subtype: 'success', result: 'r', total_cost_usd: total });

  it("takes the cap's rounded figure for no more than what it adds to the total already reported", async () => {
    const session = await started();
    costResult(2.1534);
    budgetStop('2.15');
    expect(session.getStats().costUsd).toBeCloseTo(2.1534, 6);
    // Spent since the last result, and rounded up: the next total is a little below it.
    budgetStop('2.35');
    expect(session.getStats().costUsd).toBeCloseTo(2.35, 6);
    costResult(2.3461);
    expect(session.getStats().costUsd).toBeCloseTo(2.35, 6);
    costResult(2.4461);
    expect(session.getStats().costUsd).toBeCloseTo(2.45, 6);
  });

  it("counts the cap's figure from the start of a resumed process, not on the scale of its total", async () => {
    const session = new PersistentClaudeSession({
      name: 'bg',
      cwd: '/tmp/clawo-claude-bg',
      permissionMode: 'acceptEdits',
      resumeSessionId: 's1',
    });
    const p = session.start();
    proc.emitLine({ type: 'system', subtype: 'init', session_id: 's1' });
    await p;
    costResult(10.2);
    budgetStop('2.15');
    expect(session.getStats().costUsd).toBeCloseTo(2.15, 6);
    costResult(12.15);
    expect(session.getStats().costUsd).toBeCloseTo(2.15, 1);
    expect(session.getStats().costUsd).toBeLessThan(2.4);
  });

  const agentWorks = () =>
    proc.emitLine({
      type: 'assistant',
      parent_tool_use_id: 'tu_ag',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'Read', input: {} }] },
    });

  it('is idle while its agent works, and settled as soon as the turn that reports it ends', async () => {
    const session = await started();
    await turn(session, () => call('tu_ag', 'Agent', agentLaunch('a1')));
    agentWorks();
    expect(session.turnRunning).toBe(false);
    proc.emitLine({ type: 'system', subtype: 'task_notification', task_id: 'a1', status: 'completed' });
    reportTurn('report');
    expect(session.pendingBackground()).toBe(0);
  });

  it('leaves the count when an agent that had worked is stopped with no report', async () => {
    const session = await started();
    await turn(session, () => call('tu_ag', 'Agent', agentLaunch('a1')));
    agentWorks();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    proc.emitLine({ type: 'system', subtype: 'task_notification', task_id: 'a1', status: 'stopped' });
    vi.advanceTimersByTime(60_000);
    expect(session.pendingBackground()).toBe(0);
    expect(session.turnRunning).toBe(false);
  });

  it('waits for the turn a notification queued behind the running turn starts', async () => {
    const session = await started();
    const seen = record(session);
    await turn(session, () => call('tu_ag', 'Agent', agentLaunch('a1')));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await turn(session, () =>
      proc.emitLine({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'a1',
        tool_use_id: 'tu_ag',
        status: 'failed',
      }),
    );
    reportTurn('agent failed');
    expect(session.pendingBackground()).toBe(0);
    expect(seen).toEqual(['turn:agent failed', 'done']);
  });

  it('takes a task the live list drops as ended, when its notification never came', async () => {
    const session = await started();
    await turn(session, () => {
      proc.emitLine({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
      call('tu_ag', 'Agent', agentLaunch('a1'));
    });
    // A list that never named it says nothing of it.
    proc.emitLine({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    reportTurn('unrelated');
    expect(session.pendingBackground()).toBe(1);
    proc.emitLine({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'a1', task_type: 'local_agent', description: 'd' }],
    });
    proc.emitLine({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    expect(session.pendingBackground()).toBe(1);
    reportTurn('agent report');
    expect(session.pendingBackground()).toBe(0);
  });

  it('ends the count when the process ends, and says so', async () => {
    const session = await started();
    const seen = record(session);
    await turn(session, () => call('tu_wf', 'Workflow', workflowLaunch('w1')));
    expect(session.pendingBackground()).toBe(1);
    proc.emit('close', 1);
    expect(session.pendingBackground()).toBe(0);
    expect(seen).toEqual(['done']);
  });

  it('ends the count when the session stops', async () => {
    const session = await started();
    const seen = record(session);
    await turn(session, () => call('tu_wf', 'Workflow', workflowLaunch('w1')));
    session.stop();
    expect(session.pendingBackground()).toBe(0);
    expect(seen).toEqual(['done']);
  });
});
