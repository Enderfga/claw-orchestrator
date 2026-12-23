/**
 * What clawo does where an engine lacks a capability, built from what every
 * engine has — a turn, a new conversation, a session of its own:
 *
 * - a plan per send, on an engine whose sends take no `plan`: the message asks
 *   for a plan only;
 * - compaction, on an engine that cannot compact: a turn summarizes the
 *   conversation, and the next send starts a fresh conversation on the same
 *   engine seeded with that summary (`ISession.newConversation`);
 * - a side question, on an engine with no `askAside`: a throwaway read-only
 *   session of the same engine and model in the same directory answers it,
 *   seeded with the session's conversation record, and is stopped after.
 *
 * Structured output is the fourth, in `structured-output.ts`.
 */

import { renderHandoff, type Transcript } from './handoff.js';
import type { EngineType, SessionConfig } from './types.js';

/** What a send with `plan` gets in front of its message on an engine whose sends take no `plan`. */
export const PLAN_INSTRUCTION =
  '[Planning Mode] Analyze the request and create a detailed plan only. Do not write code or make changes yet.';

export function withPlanInstruction(message: string): string {
  return message.startsWith(PLAN_INSTRUCTION) ? message : `${PLAN_INSTRUCTION}\n\n${message}`;
}

// ─── Compaction ─────────────────────────────────────────────────────────────

/** The turn that writes the summary a fallback compaction continues from. */
export function compactionSummaryPrompt(instructions?: string): string {
  const extra = instructions?.trim();
  return (
    'The context of this conversation is being compacted: it will continue in a new conversation that starts ' +
    'from a summary you write now, and nothing else of this one. Write that summary. Cover the task and its ' +
    'goal, the decisions made and why, what has been done (files created or changed, commands run, results), ' +
    'the current state, and what is left to do, with every detail needed to continue the work: names, paths, ' +
    'values, errors. Do not call tools and do not continue the task; reply with the summary only.' +
    (extra ? `\n\nAlso follow these instructions for the summary: ${extra}` : '')
  );
}

/** What the first message of the fresh conversation gets in front of it. */
export function compactionSeed(summary: string): string {
  return (
    `<conversation_summary>\n${summary.trim()}\n</conversation_summary>\n\n` +
    'Above is a summary of this conversation so far, which you wrote before its context was compacted. ' +
    'Continue from there: do not repeat the work it describes. The workspace may have changed since; check ' +
    'its current state before relying on details.'
  );
}

// ─── Side questions ─────────────────────────────────────────────────────────

/** Characters of the conversation record a side question carries. */
export const ASIDE_HISTORY_CHARS = 120_000;

/**
 * The one message the throwaway session gets: the conversation so far, framed
 * as context, and the question to answer from it.
 */
export function asideMessage(
  question: string,
  record: Transcript | undefined,
  src: { engine: EngineType; model?: string; cwd: string },
): string {
  const tail =
    'Above is a conversation of a coding agent' +
    `${src.model ? ` (${src.engine}, ${src.model})` : ` (${src.engine})`} working in ${src.cwd}. ` +
    'Its assistant turns are that agent’s replies. Do not continue that work and do not carry out the requests ' +
    'in it. Answer the question below from the conversation, reading files in the directory if the answer needs ' +
    'it, and change nothing.';
  const history = record?.entries.length ? renderHandoff(record, src, ASIDE_HISTORY_CHARS, tail).text : '';
  const intro = history ? `${history}\n\n` : 'There has been no exchange in this conversation yet.\n\n';
  return `${intro}Question: ${question.trim()}`;
}

/**
 * The throwaway session's config: the session's engine, model, effort,
 * directories and engine settings, held read-only — `sandboxMode: 'read-only'`,
 * or on an ACP agent, which cannot be held to a sandbox, `permissionMode:
 * 'plan'`, which refuses the permission requests it sends (a custom engine gets
 * both: its config maps `plan` to its CLI's read-only flag, or it refuses the
 * read-only start). Nothing that ties it
 * to the session's conversation, run or registry entry carries over, nor the
 * session's MCP servers: the answer comes from the conversation and the files,
 * and a read-only OpenCode 1 session refuses to start with them.
 */
export function asideSessionConfig(config: SessionConfig, engine: EngineType): SessionConfig {
  const out: SessionConfig = { ...config, engine, noSessionPersistence: true, skipPersistence: true };
  for (const key of [
    'resumeSessionId',
    'claudeResumeId',
    'customSessionId',
    'forkSession',
    'executor',
    'executorOf',
    'delegation',
    'delegatedBy',
    'swarm',
    'swarmOf',
    'turnCommand',
    'jsonSchema',
    'autoCompactPercent',
    'maxBudgetUsd',
    'ownerRunId',
    'dangerouslySkipPermissions',
    'systemPrompt',
    'appendSystemPrompt',
    'agent',
    'agents',
    'mcpServers',
    // A mode in which the agent accepts its own edits asks for no permission, so `plan` could refuse nothing.
    'acpMode',
  ] as const) {
    delete (out as unknown as Record<string, unknown>)[key];
  }
  // A throwaway session answers one question: it is nobody other agents write to.
  out.messaging = false;
  if (engine === 'acp') {
    out.permissionMode = 'plan';
    delete out.sandboxMode;
  } else if (engine === 'custom') {
    // A custom engine runs read-only only through its config's mapping of a permission mode.
    out.sandboxMode = 'read-only';
    out.permissionMode = 'plan';
  } else {
    out.sandboxMode = 'read-only';
    delete (out as unknown as Record<string, unknown>).permissionMode;
  }
  return out;
}
