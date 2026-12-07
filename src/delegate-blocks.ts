/**
 * Delegating by reply blocks: the channel of a session's agent that has no
 * delegation tools (`delegationChannels` → `blocks`) — an engine that takes no
 * MCP servers and whose shell cannot reach clawo, or a read-only Cursor or
 * OpenCode session. The agent writes blocks in its reply, each at the start of a
 * line and outside code (the one grammar, `kernel/forum/grammar.ts`):
 *
 *   <delegate name="reviewer" engine="codex" mode="review" command="/name" timeout-minutes="30">task</delegate>
 *   <delegate-send name="reviewer">the next task</delegate-send>
 *   <delegate-wait name="reviewer"/>
 *   <delegate-stop name="reviewer"/>
 *
 * The session manager runs them when the turn ends, in the between-turn loop an
 * orchestrated session's executor tasks run in, waits for the jobs they started
 * or reached, and starts the session's next turn with a `<delegate-report>` for
 * each. This file holds the grammar and the reports; the session manager runs them.
 */

import { agentBlocks, escapeAttr, fenceAgentText, withoutBlocks, type AgentBlock } from './kernel/forum/grammar.js';

/** The tags of the blocks an agent delegates with. */
export const DELEGATE_BLOCK_TAGS = ['delegate', 'delegate-send', 'delegate-wait', 'delegate-stop'] as const;

/** Rounds of blocks one message may take before the session must answer, when it has no executor's limit. */
export const DELEGATE_BLOCK_ROUNDS = 5;

/** The longest reply a report carries; the rest is in the file its `reply-path` names. */
export const DELEGATE_REPORT_CHARS = 20_000;

/** One thing an agent asked for in its reply. */
export type DelegateAction =
  | {
      kind: 'delegate';
      task: string;
      name?: string;
      engine?: string;
      mode?: string;
      command?: string;
      timeoutMinutes?: number;
    }
  | { kind: 'send'; name: string; message: string; command?: string }
  | { kind: 'wait'; name: string }
  | { kind: 'stop'; name: string };

/** An action the blocks asked for, or why a block cannot be one. */
export type DelegateBlock = { action: DelegateAction; block: AgentBlock } | { error: string; block: AgentBlock };

const attr = (b: AgentBlock, key: string): string | undefined => {
  const v = b.attrs[key]?.trim();
  return v ? v : undefined;
};

/** One block, read. */
function readBlock(b: AgentBlock): DelegateBlock {
  const name = attr(b, 'name');
  switch (b.tag) {
    case 'delegate': {
      if (!b.body) return { error: 'the delegate block has no task: write it between the tags', block: b };
      const minutes = attr(b, 'timeout-minutes');
      const timeoutMinutes = minutes === undefined ? undefined : Number(minutes);
      if (timeoutMinutes !== undefined && !(Number.isFinite(timeoutMinutes) && timeoutMinutes > 0)) {
        return { error: `timeout-minutes="${minutes}" is not a number of minutes`, block: b };
      }
      const engine = attr(b, 'engine');
      const mode = attr(b, 'mode');
      if (!engine && !mode) return { error: 'the delegate block names neither an engine nor a mode', block: b };
      return {
        action: {
          kind: 'delegate',
          task: b.body,
          ...(name ? { name } : {}),
          ...(engine ? { engine } : {}),
          ...(mode ? { mode } : {}),
          ...(attr(b, 'command') ? { command: attr(b, 'command') } : {}),
          ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
        },
        block: b,
      };
    }
    case 'delegate-send':
      if (!name) return { error: 'the delegate-send block names no agent (name="…")', block: b };
      if (!b.body) return { error: 'the delegate-send block has no message', block: b };
      return {
        action: {
          kind: 'send',
          name,
          message: b.body,
          ...(attr(b, 'command') ? { command: attr(b, 'command') } : {}),
        },
        block: b,
      };
    case 'delegate-wait':
      if (!name) return { error: 'the delegate-wait block names no agent (name="…")', block: b };
      return { action: { kind: 'wait', name }, block: b };
    default:
      if (!name) return { error: 'the delegate-stop block names no agent (name="…")', block: b };
      return { action: { kind: 'stop', name }, block: b };
  }
}

/** The delegate blocks of a reply, in order; a block that cannot be one carries why. */
export function delegateBlocks(reply: string): DelegateBlock[] {
  return agentBlocks(reply, DELEGATE_BLOCK_TAGS).map(readBlock);
}

/** A reply without its delegate blocks: what the user is shown. */
export function withoutDelegateBlocks(reply: string): string {
  return withoutBlocks(reply, agentBlocks(reply, DELEGATE_BLOCK_TAGS));
}

/** What came of one block, as its report says. */
export interface DelegateReport {
  /** The agent, as the session names it; `?` for a block that named none it could be. */
  name: string;
  /** `running`, `done`, `failed`, `budgetLimited`, `stopped`, or `refused` for a block clawo did not run. */
  status: string;
  costUsd?: number;
  /** The whole reply, on disk. */
  replyPath?: string;
  /** The reply, or why it failed or was refused. */
  text: string;
}

/** One report: the reply, fenced, so a block or report inside it is text. */
export function delegateReport(r: DelegateReport): string {
  const attrs = [
    `name="${escapeAttr(r.name)}"`,
    `status="${escapeAttr(r.status)}"`,
    ...(r.costUsd !== undefined ? [`cost-usd="${r.costUsd.toFixed(4)}"`] : []),
    ...(r.replyPath ? [`reply-path="${escapeAttr(r.replyPath)}"`] : []),
  ];
  const body =
    r.text.length > DELEGATE_REPORT_CHARS
      ? `${r.text.slice(0, DELEGATE_REPORT_CHARS)}\n[… cut; the whole reply is in ${r.replyPath ?? "the agent's conversation"}]`
      : r.text;
  return `<delegate-report ${attrs.join(' ')}>\n${fenceAgentText(body)}\n</delegate-report>`;
}

/** The session's next message: the reports of what its blocks asked for. */
export function delegateReportMessage(reports: DelegateReport[], opts: { lastRound: boolean }): string {
  const next = opts.lastRound
    ? 'That was the last round of delegated work for this message: answer now, with what was done and what is left.'
    : 'Check the results. Write more delegate blocks if more is needed; otherwise answer.';
  return [...reports.map(delegateReport), '', next].join('\n');
}
