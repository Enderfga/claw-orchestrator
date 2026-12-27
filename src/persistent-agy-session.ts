/**
 * Persistent Antigravity Session — wraps Google `agy` CLI (Antigravity CLI)
 *
 * Antigravity CLI is Google's successor to Gemini CLI (consumer tiers of
 * Gemini CLI stopped serving 2026-06-18). Like Codex/Gemini, each send()
 * spawns a new `agy` process in print mode.
 *
 * agy speaks `--output-format stream-json` (verified against 1.1.13): one JSON
 * object per line, with an `init` event carrying the conversation id, progress
 * `step_update` events, and a final `result` carrying the response text and
 * real token usage. Three behaviors make this a real engine rather than a
 * custom-engine recipe:
 *
 *   - Conversation continuity: the id arrives on the `init` event and is passed
 *     back as `--conversation <id>` on later sends — true multi-turn context,
 *     like Codex thread resume. The --log-file scrape is kept only as a fallback
 *     for a turn that dies before emitting any event.
 *   - Real usage: input/output/cache-read tokens come from the stream — each
 *     request's own step, since the `result` reports the conversation's running
 *     total (see `_turnUsage`) — so cost is measured rather than guessed. A
 *     ~4 chars/token estimate is only the fallback for a turn that reported none.
 *
 * Print-mode slash commands, a native `/goal` loop, `/compact`, `/plan`, the
 * quota and the spend of the agents a turn starts are documented where they are
 * handled below, and in skills/references/multi-engine.md.
 *   - Timeout coherence: we derive --print-timeout from the send timeout so the
 *     two never disagree. Since 1.2.6 a headless run has no default timeout at
 *     all unless that flag is passed, so it is now the only bound there is.
 *
 * Unknown --model values are NOT reliably harmless. On 1.0.16 an unknown slug
 * fell back to the default silently; on 1.1.25 a slug agy has stopped serving
 * (gemini-3.5-flash) returns `status: ERROR` with an empty response and
 * nothing on stderr. Treat a wrong model as a failed turn, not a quiet swap.
 */

import { LineReader } from './line-reader.js';
import { killEngineTree, spawnEngine } from './engine-spawn.js';
import type { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type {
  CommandOutcome,
  CompactOutcome,
  EffortLevel,
  EngineCommand,
  GeneratedImage,
  ModelPricing,
  SessionConfig,
  SessionSendOptions,
  StreamCallbacks,
  StreamEvent,
  TurnResult,
} from './types.js';
import { AGY_ALIAS_CHAINS, estimateTokens, getContextWindow, getModelPricing } from './models.js';
import type { NativeModes } from './modes.js';
import { sanitizeSecrets } from './sanitize.js';
import {
  extractCreatedAgyConversationId,
  extractAgyToolPermissionDenials,
  hasAgyToolPermissionDenial,
  isAgyConversationId,
} from './agy-conversation.js';
import {
  AGY_INFO_COMMAND_NAMES,
  AGY_SYSTEM_COMMANDS,
  agyCommandPrompt,
  agyInfoCommands,
  agyLeadingCommand,
  agySkillCommands,
  agyStartsTurn,
  agyWithSkipInterview,
} from './agy-commands.js';
import {
  AgyMemberSpend,
  AgyTranscriptTail,
  agyBrainDir,
  agyBrainDirOf,
  agyPricedModel,
  agyTranscriptPath,
  priceAgyRequests,
  readAgyTranscript,
  type AgySpend,
} from './agy-transcripts.js';
import { runAgyInfoCommand } from './agy-quota.js';
import { AGY_TURN_USAGE_EVENT, AgyGoalSession, type AgyGoalHost } from './agy-goal-session.js';
import type { ClaudeGoalOpen } from './claude-goal-session.js';
import type { GoalSession } from './kernel/nodes/goal.js';
import { SESSION_EVENT, TURN_TIMEOUT_MS } from './constants.js';
import { BaseOneShotSession } from './base-oneshot-session.js';

/** Token usage as reported by agy's `result` event. */
interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

/** An info command's structured answer (`command_result`, and `result.command`; 1.5.x). */
interface AgyCommandAnswer {
  name?: string;
  data?: unknown;
}

/** One line of agy `--output-format stream-json`. Captured from agy 1.1.13; fields added through 1.5.19. */
interface AgyStreamEvent {
  event?: string;
  conversation_id?: string;
  /** On `init`: the model the run is on, and each command or skill a leading `/word` expanded to. */
  init?: { model?: string; expanded_commands?: Array<{ name?: string; type?: string }> };
  /** On `command_result`: an info command's answer; no `init` precedes it and no turn runs. */
  command?: AgyCommandAnswer;
  /** Progress of one step; an `agent_response` step carries its own request's usage (agy 1.5.3). */
  step_update?: {
    conversation_id?: string;
    /** Position in its conversation; a tool step is reported ACTIVE, then DONE, at the same index (1.5.13). */
    step_index?: number;
    state?: string;
    /** `agent_response`, `tool`, `subagent`, `checkpoint` (a compaction's summary pass), `system_message`, … */
    step_type?: string;
    tool_name?: string;
    usage?: AgyUsage;
    /** Present on every step that calls a tool: `{ name, parameters, output }`. */
    tool_info?: unknown;
    /** Present on a step that delegates to a subagent: `{ subagents: [{ conversation_id, log_uri, ... }] }`. */
    subagent_info?: unknown;
  };
  result?: {
    conversation_id?: string;
    status?: string;
    response?: string;
    error?: string;
    usage?: AgyUsage;
    /** Model requests of the turn; 0 for an answer agy gave without one. */
    num_turns?: number;
    /** Why the turn ended early (agy 1.4.11+): `print_timeout`, `interrupted` or `error`; absent when it finished. */
    finished_reason?: string;
    /** The value `--json-schema` asked for; `response` carries it as JSON text too (1.5.13). */
    structured_output?: unknown;
    /** An info command's answer, as on `command_result`. */
    command?: AgyCommandAnswer;
    /** Tools refused in a headless run: `[{ action, display_name }]`. */
    denied_actions?: Array<{ action?: string; display_name?: string }>;
  };
}

/** Options a turn of this wrapper takes beyond `SessionSendOptions`. */
interface AgyTurnOptions extends SessionSendOptions {
  /** Read a leading `/word` as agy's command on this turn, whatever `disableSlashCommands` says. */
  agyCommands?: boolean;
  /** The turn is a `/compact`: judged by its summary pass, and not counted as a turn. */
  agyCompact?: boolean;
}

/** One agy process's turn, and the tools agy refused on it (named when the name is a plain identifier). */
type AgyTurnResult = TurnResult & { agyToolDenial?: string[] };

/**
 * agy's orchestrator models (`gemini-pro-orchestrator`, `-neon`, `-argon`): two
 * phases, planner and executor, each on a model of agy's choosing. They take no
 * `--effort` (agy refuses one: "--effort is not supported for model …").
 */
export const AGY_ORCHESTRATOR_MODELS = /^gemini-pro-orchestrator(?:-[a-z]+)?$/;

/** Tools through which a turn starts agents of its own, whose spend is not in the turn's usage. */
const AGY_MEMBER_TOOLS: ReadonlySet<string> = new Set([
  'invoke_subagent',
  'define_subagent',
  'browser_subagent',
  'swarm',
  'run_workflow',
]);
/** Commands and skills that start such agents. */
const AGY_MEMBER_COMMANDS: ReadonlySet<string> = new Set(['teamwork', 'swarm', 'run-workflow', 'boost', 'browser']);

/** A plan `/plan` writes into agy's own folder for the conversation (`plan.md`, `implementation_plan.md`). */
const AGY_PLAN_FILE_RE = /(?:^|[\\/])[\w.-]*plan[\w.-]*\.md$/i;

/** The commands a session lists are read again after this long (skills come and go). */
const COMMANDS_TTL_MS = 10 * 60_000;

/** A model given as a URL, the form agy's custom models take (`gemini-api://<model>`). */
export const AGY_MODEL_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

/** agy models with a reasoning tier above `high`; `agy models` lists them with a `-xhigh` slug. */
export const AGY_XHIGH_MODELS = /^gemini-(?:4-(?:hydrogen|neon)|helium)(?:-|$)/;

/** Matched whole by the goal loops and autoloop, which do not retry a turn that reached its deadline. */
const DEADLINE_ERROR = 'Timeout waiting for Antigravity response';

/** agy's refusal of a `--model`, or of an `--effort` beside it. */
const AGY_MODEL_REFUSED_RE = /invalid model selection|--effort is not supported/i;

/** How long a turn that has already failed waits for `agy models` to say more about it. */
const REFUSED_MODEL_LISTING_MS = 10_000;

const EMPTY_RESPONSE_ERROR =
  'Antigravity returned an empty response; the turn failed but the session remains available for retry';
const TOOL_DENIAL_EMPTY_RESPONSE_ERROR =
  'Antigravity returned an empty response after a tool permission denial; the turn failed but the session remains available for retry';
const AGY_ECHOABLE_TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;

// A run cut off by its own deadline. agy 1.4.11+ says so in the result's
// `finished_reason` (`print_timeout`; on 1.5.13 with status ERROR and exit 3),
// which decides whenever it is present. Before that, 1.2.9+ ended such a run
// with exit 0 and status SUCCESS, carrying whatever partial reply existed, and
// said so only on stderr; that line, and elapsed time, remain the fallback for a
// result without the field. The idle line means the agent had finished and agy
// was waiting on a background task, so a deadline after it is a clean end.
const AGY_DEADLINE_IN_PROGRESS_RE = /print timeout after \S+ with turn in progress/;
const AGY_IDLE_WAIT_RE = /agent idle; waiting up to/;

/**
 * A `-p` value agy may read as one of its own flags. Measured on 1.5.13: a value
 * that is exactly a flag is taken as that flag — `--version` and `--help` print
 * and exit 0 without a turn, `-v` and `--continue` exit 2 — while a dash followed
 * by more text (`- item one`, `--help me`) reaches the model as written. agy
 * compares the whole argument, so a trailing newline is enough to keep it a prompt.
 */
const AGY_FLAG_LIKE_PROMPT_RE = /^-\S*$/;

/**
 * Check a `jsonSchema` the way agy will, so a schema it would refuse fails
 * `start()` once instead of every turn. agy takes a value starting with `{` as
 * inline JSON and anything else as a file path, and exits 1 at startup unless
 * the root is an object with `"type": "object"`. Returns the value to pass:
 * inline JSON as given, a file as its absolute path, since agy resolves a
 * relative one against its own working directory.
 */
function agyJsonSchemaArg(schema: string, cwd: string): string {
  const trimmed = schema.trim();
  const inline = trimmed.startsWith('{');
  const file = inline ? undefined : path.resolve(cwd, trimmed);
  let text: string;
  try {
    text = inline ? trimmed : fs.readFileSync(file!, 'utf8');
  } catch {
    throw new Error(`agy jsonSchema: cannot read the schema file ${file}`);
  }
  // The parse error is not repeated: it can quote the start of the file.
  const refused = new Error(
    'agy jsonSchema must be a JSON object whose root has "type": "object", inline or in a file',
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw refused;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw refused;
  if ((parsed as { type?: unknown }).type !== 'object') throw refused;
  return file ?? trimmed;
}

/**
 * agy's own `--print-timeout` for a send timeout. agy 1.2.9+ holds a headless
 * run open until this deadline while a background task the agent started (a
 * dev server, a watcher) is still running, and prints the reply only when it
 * exits. It must therefore expire before the wrapper's timer: agy then ends the
 * background tasks and delivers the reply. The other order killed the process
 * and failed a finished turn as a timeout. SIGTERM is no substitute: agy answers
 * it with an empty `interrupted` error and leaves the background task running.
 *
 * So a turn that leaves a background task running returns only at this
 * deadline: with the 30-minute send default (`TURN_TIMEOUT_MS`), about 29.8
 * minutes after it started, however soon the agent finished. Kept, because
 * ending at the deadline is what delivers the reply; such turns are rare (1 of
 * 604 agy turns in the run ledger when the default was raised), and a caller
 * who expects one can pass a shorter timeout.
 */
function agyPrintTimeoutSec(timeoutMs: number): number {
  const marginMs = Math.min(10_000, Math.floor(timeoutMs / 10));
  return Math.max(1, Math.floor((timeoutMs - marginMs) / 1000));
}

// ─── PersistentAgySession ───────────────────────────────────────────────────

/**
 * Sent ahead of every turn of a read-only session. Read-only runs in agy's plan
 * mode, where a headless run refuses shell commands and file edits; measured on
 * agy 1.5.16, a refused tool then ends the turn with no reply at all ("no output
 * produced"), so an agent that reached for `cat` or `rg` while reviewing a
 * codebase returned nothing. Its own file tools still read. Allowing commands
 * instead is not read-only: `command(*)` also approves a command's request to
 * run outside the terminal sandbox (`BypassSandbox`), which then wrote to the
 * workspace, the home directory and git.
 *
 * The file tool the note names is the one the model has. Measured on agy 1.5.25
 * (gemini-4-neon, -carbon and -hydrogen): asked in plan mode to list its tools,
 * the model names 18, with `read_file` (one file by its exact path; a directory
 * is an error) and `run_command`, and none of `view_file`, `grep_search`,
 * `list_dir` or `find_by_name`, which the `init` event's list of 60 still
 * carries. A session whose `settings` allow commands (`command(grep)` in
 * `permissions.allow`) runs those in plan mode, so the note names them instead
 * of saying every command is refused; such a rule is not a read-only boundary
 * (it covers every option of its command: `command(git diff)` lets
 * `git diff --output=f` write), so it is the caller's, never the wrapper's.
 */
export function agyReadOnlyNote(allowedCommands: readonly string[] = []): string {
  const commands = allowedCommands.map((c) => `\`${c}\``).join(', ');
  const refused = commands
    ? `file edits are refused, and so are shell commands other than ${commands} (run them plainly: no ` +
      'redirection, pipe or chaining)'
    : 'shell commands and file edits are refused';
  const reading = commands
    ? 'Your file tool is `read_file`, which reads one file by its exact path; list and search with the commands above.'
    : 'Your file tool is `read_file`, which reads one file by its exact path and cannot list a directory or search ' +
      'for text: work from the paths you are given, and when you need others, ask for them in your answer.';
  return (
    `This session is read-only: ${refused}, and a refused tool ends your turn with no answer. ${reading} ` +
    'Give your answer as text.'
  );
}

/**
 * The shell commands every read-only session allows, as `command(<name>)` rules
 * merged into its `--settings` beside the caller's own: what finding and reading
 * files takes, and nothing that writes. Measured on agy 1.5.25 in plan mode:
 * each runs plainly; `ls > f`, `grep … | tee f`, `ls ; touch f`,
 * `find … -fprint f` and `git ls-files -z | xargs -0 touch` are not run (agy
 * refuses redirection, a pipe into a command not allowed, and chaining; `find`,
 * `touch` and `xargs` are not allowed), and no file appeared. None of the five
 * has an option that writes a file.
 */
export const AGY_READ_ONLY_COMMANDS: readonly string[] = ['grep', 'ls', 'git ls-files', 'git cat-file', 'wc'];

/** The read-only note of a session with no commands of its own beyond the default ones. */
export const AGY_READ_ONLY_NOTE = agyReadOnlyNote(AGY_READ_ONLY_COMMANDS);

/**
 * The shell commands a session's agy `settings` allow: `command(<name>)` rules
 * in `permissions.allow`, inline JSON or a file. Settings that cannot be read
 * allow none here (the turn itself refuses them where a mode is merged in).
 */
export function agyAllowedCommands(settings: string | undefined): string[] {
  if (!settings) return [];
  let parsed: unknown;
  try {
    const trimmed = settings.trim();
    parsed = JSON.parse(trimmed.startsWith('{') ? trimmed : fs.readFileSync(trimmed, 'utf8'));
  } catch {
    return [];
  }
  const allow = (parsed as { permissions?: { allow?: unknown } } | null)?.permissions?.allow;
  if (!Array.isArray(allow)) return [];
  const out: string[] = [];
  for (const rule of allow) {
    const m = typeof rule === 'string' ? /^command\((.+)\)$/.exec(rule.trim()) : null;
    const name = m?.[1].trim();
    if (name && name !== '*' && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * Continuations a turn gets after agy ended it on a refused tool. A headless run
 * cannot ask, so agy refuses a tool the session's mode does not allow, and the
 * refusal ends the whole turn: the agent's own, and those of the agents it
 * started. Measured on 1.5.19: a `/boost` review in a read-only session ran 12
 * minutes after its coordinator handed the work on and said it was waiting, until
 * one worker ran `git log`; agy then cancelled every worker and ended the run,
 * `SUCCESS` with the coordinator's "waiting" line as the reply. Continued in the
 * same conversation and told what was refused, the agent finished the task.
 */
export const AGY_DENIAL_CONTINUATIONS = 2;

/**
 * The message that continues a turn agy ended on a refused tool. It names the
 * agents working for this one, since the refusal ended their turns too and the
 * same tool would end the next one.
 */
export function agyDenialContinuation(
  denied: string[],
  readOnly: boolean,
  allowedCommands: readonly string[] = [],
): string {
  const tools = denied.length ? denied.map((t) => `\`${t}\``).join(', ') : 'The tool you called';
  const commands = allowedCommands.map((c) => `\`${c}\``).join(', ');
  return readOnly
    ? `${tools} was refused in this read-only session, and the refusal ended the turn, yours and that of any agent ` +
        'working for you, before it was done. Continue the same task from where it stopped, reading files with ' +
        '`read_file` (one file by its exact path)' +
        (commands ? ` and running only ${commands}, plainly` : ', and asking in your answer for paths you lack') +
        '; tell any agent you hand work to that the same holds; and give your answer as text.'
    : `${tools} was refused in this session, and the refusal ended the turn, yours and that of any agent working ` +
        'for you, before it was done. Continue the same task from where it stopped without it; tell any agent you ' +
        'hand work to that the same holds; and give your answer as text.';
}

/** The tool names a part's result event lists as refused. */
function agyRefusedTools(event: StreamEvent): string[] {
  const list = event.permission_denials;
  if (!Array.isArray(list)) return [];
  return (list as Array<{ tool_name?: unknown }>)
    .map((d) => d?.tool_name)
    .filter((n): n is string => typeof n === 'string');
}

/**
 * A turn that ran as several agy processes, as one: the text of each part that
 * replied, in order, the last part's event, and every tool refused on the way —
 * `refused` also holds those of a part that ended with no reply.
 */
function agyJoinedTurn(parts: AgyTurnResult[], refused: ReadonlySet<string>, continued: boolean): TurnResult {
  const last = parts[parts.length - 1];
  if (!continued) {
    const turn: AgyTurnResult = { ...last };
    delete turn.agyToolDenial;
    return turn;
  }
  const text = parts
    .map((p) => p.text.replace(/\s+$/, ''))
    .filter(Boolean)
    .join('\n\n');
  const plan = [...parts].reverse().find((p) => p.event.plan !== undefined)?.event.plan;
  const event: StreamEvent = {
    ...last.event,
    // A part that came back failed has its error as the result.
    result: last.event.is_error ? last.event.result : text,
    ...(refused.size ? { permission_denials: [...refused].map((tool_name) => ({ tool_name })) } : {}),
    ...(plan !== undefined ? { plan } : {}),
  };
  return { text, event, ...(last.localCommand ? { localCommand: true } : {}) };
}

/** The smallest compaction window accepted, as on Claude Code: below it a turn has too little room to run. */
const MIN_AGY_AUTOCOMPACT_WINDOW = 100_000;

/**
 * `autoCompactWindow` → `AGY_CLI_AUTO_COMPACT_OVERRIDE` (agy 1.5.15+): the token
 * count at which agy compacts the conversation. Measured on 1.5.16 in print
 * mode: a window of 110000 compacted a conversation of two 65K-token messages
 * on the second turn (a summary pass of ~27K input and ~600 output tokens), and
 * one below the size of the message itself failed the turn
 * (`maxMessageTokens must be positive`). `auto` leaves agy's own default.
 */
export function agyAutoCompactEnv(window: SessionConfig['autoCompactWindow']): Record<string, string> {
  if (window == null || window === 'auto') return {};
  if (!Number.isInteger(window) || window < MIN_AGY_AUTOCOMPACT_WINDOW) {
    throw new Error(
      `autoCompactWindow must be 'auto' or a whole token count of at least ${MIN_AGY_AUTOCOMPACT_WINDOW} (got ${JSON.stringify(window)})`,
    );
  }
  return { AGY_CLI_AUTO_COMPACT_OVERRIDE: String(window) };
}

/**
 * Put `text` in front of `message` without hiding the command the message starts
 * with: agy reads a command only at the very start of `-p`. The text goes after
 * the command (and a bracketed directive such as `[skip-interview]`), as part of
 * what the command acts on. An info command takes no arguments, and a command
 * with nothing after it (`/compact`) has nothing to act on, so both are left as
 * they are.
 */
export function agyPrefixPrompt(message: string, text: string, commands: boolean): string {
  const lead = commands ? agyLeadingCommand(message) : undefined;
  if (!lead) return `${text}\n\n${message}`;
  if (AGY_INFO_COMMAND_NAMES.has(lead)) return message;
  const m = /^\s*(\/\S+(?:[ \t]+\[[^\]\n]*\])?)[ \t]*\n*([\s\S]*)$/.exec(message);
  if (!m || !m[2].trim()) return message;
  return `${m[1]} ${text}\n\n${m[2]}`;
}

/**
 * The modes agy runs itself (`src/modes.ts`), each as the command of its turn.
 * `/boost` and `/teamwork` were measured on 1.5.19: a `/boost` review ran 12
 * minutes in a read-only session, and a `/teamwork` turn's members were
 * followed and priced. The others are declared, not measured end to end, so
 * only an explicit `route: 'native'` takes them. `/teamwork` and `/swarm` keep
 * state in agy's own folders, outside clawo's sandbox.
 */
export const AGY_NATIVE_MODES: NativeModes = {
  boost: { command: 'boost', completes: 'turn', readOnlyOk: true, verified: true, note: 'measured on agy 1.5.19' },
  teamwork: {
    command: 'teamwork',
    completes: 'turn',
    readOnlyOk: false,
    verified: true,
    note: "measured on agy 1.5.19; the team keeps state in agy's app data",
  },
  swarm: {
    command: 'swarm',
    completes: 'turn',
    readOnlyOk: false,
    verified: true,
    note: 'measured on agy 1.5.25: print mode returns once every worker has finished',
  },
  workflow: {
    command: 'run-workflow',
    completes: 'turn',
    readOnlyOk: false,
    verified: true,
    note: 'measured on agy 1.5.25: print mode returns once the workflow it starts in the background has ended',
  },
  goal: {
    command: 'goal',
    completes: 'turn',
    readOnlyOk: false,
    verified: false,
    note: "agy's own /goal (nativeGoal)",
  },
};

function agyTokens(u: AgyUsage | undefined): number {
  return (u?.input_tokens ?? 0) + (u?.output_tokens ?? 0) + (u?.cache_read_tokens ?? 0);
}

export class PersistentAgySession extends BaseOneShotSession {
  /** A message starting with `/word` is a command on agy (unless `disableSlashCommands`). */
  readonly commandStyle = 'text' as const;

  /** Each turn is its own process, so a turn takes its own `--model`. */
  readonly perSendModel = true;
  /** A `plan` send runs as `/plan <message>`. */
  readonly planPerSend = true;
  /** `--json-schema`: the result carries the value as `structured_output`. */
  readonly nativeJsonSchema = true;
  readonly readOnlyMode = 'agy plan mode (--mode plan)';
  readonly nativeModes = AGY_NATIVE_MODES;
  readonly mediaGeneration = {
    images: "agy's generate_image tool (its image-generator subagent), each image read from the conversation's folder",
  } as const;

  /** The model agy reported on the last turn's `init` event. */
  private _reportedModel: string | undefined;

  /** The conversation's running usage, as the last `result` reported it. */
  private _conversationUsage: AgyUsage | undefined;

  /**
   * The smallest request prompt seen: close to what every request carries
   * whatever the history (system prompt, tools, the first message).
   */
  private _smallestPrompt: number | undefined;

  /** Spend of the agents the session's turns started (`/teamwork`, `/swarm`, `/run-workflow`, subagents). */
  private readonly _members: AgyMemberSpend;

  /**
   * The agy process running now, as `liveSpend` reads it: this conversation's
   * own requests so far (from the stream's steps), the model the turn runs on,
   * and the agents it has started. Set while its process runs.
   */
  private _liveTurn:
    | {
        own: { input: number; output: number; cache: number };
        model: string | undefined;
        members: ReadonlySet<string>;
        firstStep: () => number | undefined;
        brainDir: () => string | undefined;
      }
    | undefined;
  /** The transcripts `liveSpend` reads, each as far as it has read it; made on its first call. */
  private _liveTail: AgyTranscriptTail | undefined;

  /** The commands `listCommands` read, and when. */
  private _commands: { at: number; list: EngineCommand[] } | undefined;

  /** Info-command and `agy models` processes, which are no turn's; stop() ends them. */
  private readonly _infoProcs = new Set<ChildProcess>();

  /** The conversation was opened by a command that could not carry `appendSystemPrompt`: the next message does. */
  private _instructionsOwed = false;

  /** Set only while `send()` builds its message for a turn that reads agy's commands whatever the session says. */
  private _commandsForced = false;

  private readonly _warned = new Set<string>();

  /**
   * Antigravity conversation ID for this session. Captured from the agy log
   * file after the first turn, then reused via `--conversation <id>` so the
   * model sees prior turns. Seeded from `resumeSessionId` when provided.
   */
  private agyConversationId: string | undefined;

  /** The checked `--json-schema` value, set by start(). */
  private _jsonSchemaArg: string | undefined;

  /**
   * `orchestratorRoles` as agy's settings take them — labels (`Gemini 4 Neon
   * (High)`), which is what agy reads there; a model id is ignored — and the
   * model ids they name, to check what the Orchestrator ran. Set by start().
   */
  private _orchestrator:
    | { labels: { planner?: string; executor?: string }; ids: { planner?: string; executor?: string } }
    | undefined;
  /** The models the last Orchestrator turn planned and executed on, from agy's transcript. */
  private _orchestratorRan: { planner?: string; executor?: string } | undefined;
  /** The model each alias of AGY_ALIAS_CHAINS runs on for this sign-in, read once per alias. */
  private readonly _aliasModels = new Map<string, string>();

  constructor(config: SessionConfig, agyBin?: string) {
    super(config, agyBin || process.env.AGY_BIN || 'agy', {
      enginePrefix: 'agy',
      // The model a turn is priced and recorded at when nothing says what it ran on. A session that names no
      // model runs on agy's own default, which depends on the sign-in and which agy's stream does not name
      // (1.6.1's `init` event carries no model): the turn's transcript does (see `_priceTurn`), and this is the
      // fallback when it cannot be read. agy 1.6.1 on a subscription sign-in runs gemini-4-neon-medium by
      // default and no longer offers 3.8 Flash (measured with `agy models` and a turn's transcript).
      defaultModel: 'gemini-4-neon',
      // agy's `input_tokens` leaves out `cache_read_tokens` (the prompt is their
      // sum), so cache reads are counted and priced on their own; before, they
      // were dropped from the cost altogether.
      supportsCachedTokens: true,
      inputIncludesCachedTokens: false,
      engineDisplayName: 'Antigravity',
    });
    // Non-UUID ids (synthetic session ids from persistence/restart paths) are
    // ignored: starting a fresh conversation beats resuming a broken one.
    // Refused at start, not at the first turn.
    agyAutoCompactEnv(config.autoCompactWindow);
    if (config.turnCommand?.trim() && config.disableSlashCommands) {
      throw new Error('turnCommand needs agy to read slash commands, which disableSlashCommands turns off');
    }
    if (isAgyConversationId(config.resumeSessionId)) {
      this.agyConversationId = config.resumeSessionId;
    }
    this._members = new AgyMemberSpend(this.engineCfg.defaultModel, (m) => this.emit(SESSION_EVENT.LOG, m));
  }

  /** Log `message` once per session under `key`. */
  private _warnOnce(key: string, message: string): void {
    if (this._warned.has(key)) return;
    this._warned.add(key);
    this.emit(SESSION_EVENT.LOG, message);
  }

  /** Expose the captured conversation ID for resume tooling and stats overlay. */
  get conversationId(): string | undefined {
    return this.agyConversationId;
  }

  override async start(): Promise<this> {
    if (this.options.jsonSchema !== undefined) {
      this._jsonSchemaArg = agyJsonSchemaArg(this.options.jsonSchema, path.resolve(this.options.cwd || '.'));
    }
    if (this.options.orchestratorRoles) this._orchestrator = await this._resolveOrchestratorRoles();
    return super.start();
  }

  /**
   * `orchestratorRoles` named as agy's settings read them. agy's `orchestrator`
   * setting takes the labels `agy models` prints (measured on 1.5.19: a model id
   * there is ignored, and the Orchestrator runs its defaults); a role given as an
   * id, or as a family without its effort (`gemini-4-neon`, read as `-high`),
   * is looked up in that list.
   */
  private async _resolveOrchestratorRoles(): Promise<NonNullable<PersistentAgySession['_orchestrator']>> {
    const roles = this.options.orchestratorRoles ?? {};
    const unknown = Object.keys(roles).filter((k) => k !== 'planner' && k !== 'executor');
    if (unknown.length) throw new Error(`orchestratorRoles takes planner and executor, not ${unknown.join(', ')}`);
    const listed = await this._listModels();
    const byLabel = new Map([...listed].map(([id, label]) => [label.toLowerCase(), id]));
    const labels: { planner?: string; executor?: string } = {};
    const ids: { planner?: string; executor?: string } = {};
    for (const role of ['planner', 'executor'] as const) {
      const given = roles[role]?.trim();
      if (!given) continue;
      const id = listed.has(given)
        ? given
        : listed.has(`${given}-high`)
          ? `${given}-high`
          : byLabel.get(given.toLowerCase());
      if (!id) {
        throw new Error(
          `orchestratorRoles.${role}: agy lists no model '${given}' (agy models: ${[...listed.keys()].join(', ')})`,
        );
      }
      labels[role] = listed.get(id)!;
      ids[role] = id;
    }
    return { labels, ids };
  }

  /** `agy models`: each model id with its label. stop() ends it. */
  private _listModels(timeoutMs = 60_000): Promise<Map<string, string>> {
    return new Promise((resolve, reject) => {
      const proc = spawnEngine(this.engineBin, ['models'], {
        launcher: this.options.launcher,
        cwd: this.options.cwd || process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this._infoProcs.add(proc);
      proc.once('close', () => this._infoProcs.delete(proc));
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        killEngineTree(proc);
        reject(new Error('agy models did not answer in time'));
      }, timeoutMs);
      timer.unref?.();
      proc.stdout?.on('data', (d: Buffer) => (out += d.toString()));
      proc.stderr?.on('data', (d: Buffer) => (err += d.toString()));
      proc.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      proc.on('close', (code) => {
        clearTimeout(timer);
        const models = new Map<string, string>();
        for (const line of out.split('\n')) {
          const [id, label] = line.split('\t').map((x) => x?.trim());
          if (id && label) models.set(id, label);
        }
        if (models.size) resolve(models);
        else
          reject(new Error(`agy models listed nothing (exit ${code}): ${sanitizeSecrets(err.trim()).slice(0, 300)}`));
      });
    });
  }

  protected override _continuesConversation(): boolean {
    return !!this.agyConversationId;
  }

  /**
   * `appendSystemPrompt` on the first message, kept behind the command the message starts with. A bare
   * command cannot carry it, so the first message that can does, on a conversation this session opened.
   */
  protected override _withAppendedInstructions(message: string): string {
    const instructions = this.options.appendSystemPrompt?.trim();
    if (!instructions || (this._continuesConversation() && !this._instructionsOwed)) return message;
    const prefixed = agyPrefixPrompt(
      message,
      `${instructions}\n\n---`,
      this._commandsForced || !this.options.disableSlashCommands,
    );
    this._instructionsOwed = prefixed === message;
    return prefixed;
  }

  /** `send()` for a turn that reads a leading `/word` as agy's command, whatever the session's setting. */
  private _sendCommandTurn(message: string, options: AgyTurnOptions): Promise<TurnResult> {
    this._commandsForced = true;
    try {
      return this.send(message, {
        ...options,
        waitForComplete: true,
        agyCommands: true,
      } as AgyTurnOptions) as Promise<TurnResult>;
    } finally {
      this._commandsForced = false;
    }
  }

  /**
   * One log file per session (agy re-creates it each run; the harvest regex
   * only needs the latest `Created conversation` line). Deterministic path so
   * stop() can clean it up.
   */
  private get _logFile(): string {
    return path.join(os.tmpdir(), `agy-${this.sessionId}.log`);
  }

  /**
   * Build the agy spawn args for this turn.
   *
   * First turn:    `agy -p <msg> --log-file <tmp> [--mode M|--sandbox|--dangerously-skip-permissions] [--model M] [--effort E] [--settings S] [--json-schema J] [--add-dir D]... [--agent A] [--disable-slash-commands] --print-timeout Ns`
   * Resume turns:  same + `--conversation <id>`
   *
   * Every session-level flag goes on every turn: each turn is a new process.
   */
  /** Whether this turn reads a leading `/word` as agy's command. */
  private _readsCommands(turn: AgyTurnOptions): boolean {
    return !!turn.agyCommands || !!turn.plan || !this.options.disableSlashCommands;
  }

  /**
   * The `-p` text of a turn: the message, as `/plan` asks for it, with the read-only note. A message
   * written as `/teamwork …` gets `[skip-interview]`, as `session_command` and `turnCommand` give it.
   */
  private _turnPrompt(message: string, turn: AgyTurnOptions): string {
    const commands = this._readsCommands(turn);
    const planned =
      turn.plan && agyLeadingCommand(message) !== 'plan'
        ? `/plan ${message}`
        : commands
          ? agyWithSkipInterview(message)
          : message;
    return this.options.sandboxMode === 'read-only'
      ? agyPrefixPrompt(planned, agyReadOnlyNote(this._allowedCommands()), commands)
      : planned;
  }

  /**
   * The shell commands a read-only session allows, read once: the default ones, then the caller's own
   * (`command(x)` rules in its settings) — what the note names and what `--settings` carries.
   */
  private _allowedCommands(): string[] {
    if (!this._allowed) {
      const own = agyAllowedCommands(this.options.settings);
      this._allowed =
        this.options.sandboxMode === 'read-only'
          ? [...AGY_READ_ONLY_COMMANDS, ...own.filter((c) => !AGY_READ_ONLY_COMMANDS.includes(c))]
          : own;
    }
    return this._allowed;
  }
  private _allowed: string[] | undefined;

  /** The alias of AGY_ALIAS_CHAINS a turn names, this send's or the session's, else undefined. */
  private _chainAlias(turn: AgyTurnOptions): string | undefined {
    const named = (turn.model || this.options.model)?.replace(/^agy\//, '');
    return named && Object.hasOwn(AGY_ALIAS_CHAINS, named) ? named : undefined;
  }

  /**
   * The model an alias runs on: the first of its chain that this sign-in's `agy models` lists (a subscription
   * sign-in lists neither Argon nor 3.8 Flash), read once per alias. When the list cannot be read, or lists
   * none of the chain, the alias keeps its first model and agy's own refusal is what the turn reports.
   */
  private _pickAliasModel(turn: AgyTurnOptions): Promise<void> | undefined {
    const alias = this._chainAlias(turn);
    // Nothing to read: no promise, so a turn without one spawns at once, as before.
    if (!alias || this._aliasModels.has(alias)) return undefined;
    return this._readAliasModel(alias);
  }

  private async _readAliasModel(alias: string): Promise<void> {
    const chain = AGY_ALIAS_CHAINS[alias];
    let picked = chain[0];
    try {
      const bases = new Set([...(await this._listModels()).keys()].map((id) => this._baseModel(id)));
      picked = chain.find((id) => bases.has(id)) ?? chain[0];
    } catch (err) {
      this._warnOnce('alias-models', `[agy] ${alias}: could not read agy models (${(err as Error).message})`);
    }
    if (picked !== chain[0]) {
      this.emit(SESSION_EVENT.LOG, `[agy] ${alias}: this sign-in lists no ${chain[0]}; runs on ${picked}`);
    }
    this._aliasModels.set(alias, picked);
  }

  /** The model a turn runs on: this send's, or the session's (aliases resolved, `agy/` dropped). */
  private _turnModel(turn: AgyTurnOptions): string | undefined {
    const alias = this._chainAlias(turn);
    const configured =
      (alias && this._aliasModels.get(alias)) || turn.model || this.options.resolvedModel || this.options.model;
    const model = configured ? this.resolveModel(configured.replace(/^agy\//, '')) : undefined;
    // Roles are the Orchestrator's: a session that names them runs on it.
    if (this._orchestrator && !(model && AGY_ORCHESTRATOR_MODELS.test(model))) {
      if (model) {
        this._warnOnce('orchestrator-model', `[agy] orchestratorRoles run on gemini-pro-orchestrator, not ${model}`);
      }
      return 'gemini-pro-orchestrator';
    }
    return model;
  }

  /**
   * Images agy's `generate_image` tool saved for this conversation, with their
   * modification times. Its `image-generator` subagent writes each one into the
   * conversation's brain folder (`<brain>/<conversation>/<name>_<ms>.jpg`,
   * measured on 1.5.27) and no event names the file; the agent then copies it
   * wherever it was asked. Diffing the folder around a turn gives the turn's
   * images. Empty until the conversation id is known.
   */
  private _generatedImages(brainDir = agyBrainDir()): Map<string, number> {
    const found = new Map<string, number>();
    if (!this.agyConversationId) return found;
    const dir = path.join(brainDir, this.agyConversationId);
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!/\.(png|jpe?g|webp|gif)$/i.test(name)) continue;
        const file = path.join(dir, name);
        try {
          found.set(file, fs.statSync(file).mtimeMs);
        } catch {
          // Gone between the listing and the stat.
        }
      }
    } catch {
      // No folder yet.
    }
    return found;
  }

  private _buildArgs(text: string, timeoutMs: number, turn: AgyTurnOptions = {}): string[] {
    // stream-json gives the conversation id up front, progress events while the
    // turn runs, and a final `result` carrying the answer plus real token usage.
    // Before this, the wrapper read plain text, scraped the id out of the log
    // file, and had to ESTIMATE tokens — so this engine's cost was a guess.
    // --log-file is still passed as the fallback id source for a turn that dies
    // before emitting any event.
    const prompt = AGY_FLAG_LIKE_PROMPT_RE.test(text) ? `${text}\n` : text;
    const args: string[] = ['-p', prompt, '--output-format', 'stream-json', '--log-file', this._logFile];

    // Permission mode, always named rather than left to agy's own default: agy
    // 1.5.7 moved that default to Auto, where an LLM reviewer lets commands run
    // that the session was not given. Measured on 1.5.9: with `--sandbox` alone a
    // headless run wrote outside its workspace; with `agentMode: ""` (agy's
    // Default mode, set through --settings because --mode has no value for it)
    // every command that needs permission is refused, as headless mode cannot
    // ask. bypassPermissions stays the SessionConfig default for headless work.
    const mode = this.options.permissionMode;
    let agentMode: string | undefined;
    // Plan mode, the sandbox's or the session's own, comes before skipping permission
    // checks: a session that reads only never skips them.
    if (this.options.sandboxMode === 'read-only' || mode === 'plan') {
      args.push('--mode', 'plan');
    } else if (mode === 'bypassPermissions' || this.options.dangerouslySkipPermissions) {
      args.push('--dangerously-skip-permissions');
    } else if (mode === 'acceptEdits') {
      args.push('--mode', 'accept-edits');
    } else if (mode === 'auto') {
      args.push('--mode', 'auto');
    } else if (mode === 'default' || mode === 'manual' || mode === 'dontAsk') {
      args.push('--sandbox');
      agentMode = '';
    }

    // Use the SessionManager-resolved model when available so documented
    // aliases (agy-pro → gemini-4-argon) do not silently fall back to agy's
    // default model.
    // agy 1.1.5+ exposes reasoning variants through --effort. Its tiers are
    // narrower than the engine-agnostic EffortLevel union and differ by model:
    // low|medium|high everywhere, and xhigh on gemini-4-hydrogen (agy 1.5.9)
    // and gemini-4-neon (1.5.12); agy refuses `gemini-4-argon --effort xhigh`,
    // naming the tiers it has. The sweep compares this list with `agy models`.
    // Preserve the caller's intent by clamping everything above a model's top
    // tier to that tier. A per-turn override wins over the session default,
    // matching session_send's documented contract.
    //
    // Current agy also requires an effort when --model is an unsuffixed base
    // slug, so the provider-specific meaning of auto is high in that case. A
    // fully-qualified `-low|-medium|-high|-xhigh` slug already carries its
    // effort and needs no flag. If a caller overrides such a slug to a different
    // effort, strip the suffix first: agy rejects conflicting --model/--effort pairs.
    let model = this._turnModel(turn);
    const requestedEffort = turn.effort ?? this.options.effort;
    // A model URL (`gemini-api://…`, agy's custom models) takes xhigh and max since agy 1.5.20; the registered
    // models keep the tiers `agy models` lists for them.
    const customModel = !!model && AGY_MODEL_URL.test(model);
    const topTier = model && AGY_XHIGH_MODELS.test(model) ? 'xhigh' : 'high';
    const explicitEffort =
      requestedEffort === 'max' || requestedEffort === 'xhigh' || requestedEffort === 'ultra'
        ? customModel
          ? requestedEffort === 'xhigh'
            ? 'xhigh'
            : 'max'
          : topTier
        : requestedEffort === 'auto'
          ? undefined
          : requestedEffort;
    const modelEffortMatch = model?.match(/-(low|medium|high|xhigh)$/);
    if (model && modelEffortMatch && explicitEffort && modelEffortMatch[1] !== explicitEffort) {
      model = model.slice(0, -modelEffortMatch[0].length);
    }
    let effort = explicitEffort ?? (model && !modelEffortMatch ? 'high' : undefined);
    if (model && AGY_ORCHESTRATOR_MODELS.test(model)) {
      if (explicitEffort) {
        this._warnOnce(
          'orchestrator-effort',
          `[agy] ${model} takes no reasoning effort; effort '${requestedEffort}' is not passed`,
        );
      }
      effort = undefined;
    }

    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);

    if (this.agyConversationId) args.push('--conversation', this.agyConversationId);

    // agy 1.4.12 takes the same `settings` value as Claude Code: inline JSON or a
    // file path, applied to this run only and never saved.
    const settings = this._settingsArg(agentMode);
    if (settings) args.push('--settings', settings);

    // agy enforces the schema on the turn's final result.
    if (this._jsonSchemaArg) args.push('--json-schema', this._jsonSchemaArg);
    for (const dir of this.options.addDir ?? []) args.push('--add-dir', dir);
    // An unknown name ends the run before any model turn with a result error
    // listing the agents there are, which the turn surfaces like any other.
    if (this.options.agent) args.push('--agent', this.options.agent);
    // Without it a message starting with `/` that names a skill or command is
    // read as one (agy 1.1.9+): a skill is expanded, a read-only command such as
    // `/help` answers without a model turn, and an interactive-only one such as
    // `/clear` fails with a result error. An absolute path names neither and
    // reaches the model as written (measured on 1.5.13).
    if (!this._readsCommands(turn)) args.push('--disable-slash-commands');

    // 1.2.6 changed the default for a headless run from 5 minutes to unlimited,
    // so passing this is also what keeps a stuck turn from running forever.
    args.push('--print-timeout', `${agyPrintTimeoutSec(timeoutMs)}s`);

    return args;
  }

  /**
   * The `--settings` value for this run. agy reads only the last `--settings`
   * it is given (a second one replaces the first, measured on 1.5.9), so a mode
   * the permission mode needs is merged into the caller's settings, not passed
   * beside them. Settings that cannot be read as a JSON object fail the turn:
   * running without the mode would quietly widen what the session may do.
   */
  private _settingsArg(agentMode: string | undefined): string | undefined {
    const given = this.options.settings;
    const added: Record<string, unknown> = {};
    if (agentMode !== undefined) added.agentMode = agentMode;
    if (this._orchestrator) added.orchestrator = this._orchestrator.labels;
    const readOnly = this.options.sandboxMode === 'read-only';
    if (!Object.keys(added).length && !readOnly) return given;
    let base: Record<string, unknown> = {};
    if (given) {
      const trimmed = given.trim();
      // The reason is not repeated: a JSON parse error quotes the text it read,
      // which for a file path is the start of whatever file it names.
      const refused = new Error(
        agentMode !== undefined
          ? `agy settings must be a JSON object, inline or in a file, for permissionMode '${this.options.permissionMode}'`
          : readOnly
            ? 'agy settings must be a JSON object, inline or in a file, for a read-only session'
            : 'agy settings must be a JSON object, inline or in a file, beside orchestratorRoles',
      );
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed.startsWith('{') ? trimmed : fs.readFileSync(trimmed, 'utf8'));
      } catch {
        throw refused;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw refused;
      base = parsed as Record<string, unknown>;
    }
    if (readOnly) {
      // The default read-only commands, beside whatever rules the caller wrote (kept as they are).
      const perms = (base.permissions && typeof base.permissions === 'object' ? base.permissions : {}) as Record<
        string,
        unknown
      >;
      const allow = Array.isArray(perms.allow) ? (perms.allow as unknown[]) : [];
      const rules = AGY_READ_ONLY_COMMANDS.map((c) => `command(${c})`);
      added.permissions = { ...perms, allow: [...allow, ...rules.filter((r) => !allow.includes(r))] };
    }
    return JSON.stringify({ ...base, ...added });
  }

  /**
   * Harvest the conversation ID from the agy log file. New conversations log
   * `Created conversation <uuid>`; resumed ones only log lookups, so an
   * existing ID is never overwritten by a miss.
   */
  private _harvestConversationId(log: string | undefined): void {
    // Once harvested (or seeded) the ID is final for the life of the session
    // — skip the fallback match on every later turn.
    if (this.agyConversationId) return;
    if (log) {
      this.agyConversationId = extractCreatedAgyConversationId(log);
    }
    if (!this.agyConversationId) {
      // Without an ID every later send silently starts a fresh conversation.
      // Make that observable — if this fires on every turn, agy most likely
      // reworded its log line and the harvest regex needs updating.
      this._warnHarvestMiss();
    }
  }

  private _warnHarvestMiss(): void {
    if (this._stats.turns !== 0) return;
    this.emit(
      SESSION_EVENT.LOG,
      '[agy] no conversation ID found in log after turn — resume unavailable; the next send starts a fresh conversation',
    );
  }

  /**
   * One turn, continued when agy ended it on a refused tool, with or without a
   * reply so far (see `AGY_DENIAL_CONTINUATIONS`). The conversation is kept, so it
   * is told which tool was refused and continues from where it stopped — at most
   * `AGY_DENIAL_CONTINUATIONS` times, within the turn's own timeout. The reply is
   * every part's text, in order. A compaction is not continued. A continuation
   * that fails leaves the parts before it as the reply, its error beside them.
   */
  protected async _run(message: string, options: AgyTurnOptions): Promise<TurnResult> {
    const deadline = Date.now() + (options.timeout || TURN_TIMEOUT_MS);
    const picking = this._pickAliasModel(options);
    if (picking) await this._waitToStart(picking);
    // What was there before the turn's first process: a later one's own look would take an image an
    // earlier one made for an old one.
    const images = { before: this._generatedImages(), since: Date.now() };
    const parts: AgyTurnResult[] = [];
    const refused = new Set<string>();
    let next = message;
    for (let attempt = 0; ; attempt++) {
      // A continuation is plain text: `/plan` went out with the turn's first message.
      const turn = attempt === 0 ? options : { ...options, plan: false };
      let denied: string[] | undefined;
      let failure: unknown;
      try {
        const part = await this._runOnce(next, { ...turn, timeout: Math.max(1, deadline - Date.now()) }, images);
        parts.push(part);
        denied = part.agyToolDenial;
        for (const tool of agyRefusedTools(part.event)) refused.add(tool);
      } catch (err) {
        failure = err;
        denied = (err as { agyToolDenial?: string[] }).agyToolDenial;
        for (const tool of denied ?? []) refused.add(tool);
      }
      const continues =
        denied !== undefined &&
        !options.agyCompact &&
        !!this.agyConversationId &&
        attempt < AGY_DENIAL_CONTINUATIONS &&
        deadline - Date.now() > 30_000;
      if (!continues) {
        if (failure === undefined) return agyJoinedTurn(parts, refused, attempt > 0);
        const error = await this._explainModelRefusal(failure as Error, options);
        if (!parts.some((p) => p.text.trim())) throw error;
        const joined = agyJoinedTurn(parts, refused, true);
        return {
          ...joined,
          event: { ...joined.event, is_error: true, stop_reason: 'error', result: error.message },
        };
      }
      next = agyDenialContinuation(denied!, this.options.sandboxMode === 'read-only', this._allowedCommands());
    }
  }

  /**
   * agy's refusal of the turn's model, with what its text leaves out: an effort it calls unsupported may be
   * the one clawo added, and the cause is usually a model this sign-in does not offer. agy's words come first.
   */
  private async _explainModelRefusal(error: Error, turn: AgyTurnOptions): Promise<Error> {
    const model = this._turnModel(turn);
    if (!model || !this.isReady || !AGY_MODEL_REFUSED_RE.test(error.message)) return error;
    const notes: string[] = [];
    const base = this._baseModel(model)!;
    if ((turn.effort ?? this.options.effort ?? 'auto') === 'auto' && base === model && /--effort/.test(error.message)) {
      notes.push('clawo added --effort high, since agy needs an effort for a model named without one');
    }
    const listed = AGY_MODEL_URL.test(model)
      ? undefined
      : await this._listModels(REFUSED_MODEL_LISTING_MS).catch(() => undefined);
    if (listed) {
      const bases = [...new Set([...listed.keys()].map((id) => this._baseModel(id)!))];
      if (!bases.includes(base)) notes.push(`this agy sign-in does not list ${base}; it lists ${bases.join(', ')}`);
    }
    return notes.length ? new Error(`${error.message} (${notes.join('; ')})`) : error;
  }

  /** One agy process. `images`: the conversation's images when the turn began, and when that was. */
  private _runOnce(
    message: string,
    options: AgyTurnOptions,
    images: { before: ReadonlyMap<string, number>; since: number },
  ): Promise<AgyTurnResult> {
    const timeout = options.timeout || TURN_TIMEOUT_MS;
    const text = this._turnPrompt(message, options);
    const args = this._buildArgs(text, timeout, options);
    const turnModel = this._turnModel(options);
    // The command this turn's prompt starts with, when agy reads one.
    const commandWord = this._readsCommands(options) ? agyLeadingCommand(text) : undefined;

    // The path is stable for the session, so remove the previous turn's file
    // before spawning. If that cannot be proven, do not inspect the file at all:
    // a stale denial must never be attributed to the current empty response.
    let mayReadTurnLog = true;
    try {
      fs.unlinkSync(this._logFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') mayReadTurnLog = false;
    }

    return new Promise<AgyTurnResult>((resolve, reject) => {
      let resultText = '';
      let stderr = '';
      let settled = false;
      let turnUsage: AgyUsage | undefined;
      // Prompt of the turn's latest request: the context's size. `result.usage`
      // sums every request of the conversation (see `_turnUsage`).
      let lastRequestPrompt = 0;
      let turnStatus: string | undefined;
      // agy reports a rejected invocation (bad model/effort pair, unknown slug)
      // as a stream-json result event carrying `error`, and prints nothing on
      // stderr. Without capturing it the caller only ever saw "Antigravity
      // exited with code 1" — agy's own message names the valid values.
      let turnError: string | undefined;
      // Why agy ended the turn early, from the result (1.4.11+). `print_timeout`
      // is kept once seen, like a failure status.
      let finishedReason: string | undefined;
      let structuredOutput: unknown;
      // Tool steps already counted this turn, by conversation and step index:
      // agy reports a tool step when it starts and again when it is done.
      const toolSteps = new Set<string>();
      // Tool steps whose end was streamed.
      const endedSteps = new Set<string>();
      // A model turn ran: agy sends `init` first. An info command has none.
      let sawInit = false;
      let expanded: string[] = [];
      let answer: AgyCommandAnswer | undefined;
      let numTurns: number | undefined;
      // The summary pass of a compaction (a `checkpoint` step), with its usage.
      let checkpoint: AgyUsage | undefined;
      let planPath: string | undefined;
      let deniedActions: string[] = [];
      // Agents this turn started (each in a conversation of its own), and where agy keeps them.
      const memberIds = new Set<string>();
      let startsMembers = false;
      let brainDir: string | undefined;
      // This conversation's own requests, summed from their steps: the turn's
      // running usage, and its spend should the process end before `result`.
      const own = { input: 0, output: 0, cache: 0 };
      let firstOwnStep: number | undefined;

      const startedAt = Date.now();
      const proc = spawnEngine(this.engineBin, args, {
        launcher: this.options.launcher,
        cwd: this.options.cwd,
        env: { ...process.env, ...agyAutoCompactEnv(this.options.autoCompactWindow) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.currentProc = proc;
      this._liveTurn = {
        own,
        model: turnModel,
        members: memberIds,
        firstStep: () => firstOwnStep,
        brainDir: () => brainDir,
      };

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          // Kill the whole process tree (on Windows `kill` would leave agy's own
          // children running), but keep the conversation id: a turn killed by
          // the timeout does not end the conversation, and the next send with the
          // same `--conversation` still recalls what came before (verified on
          // agy 1.2.4). Dropping the id would cost an agy Planner its whole chat.
          this._cleanupProc();
          reject(new Error(DEADLINE_ERROR));
        }
      }, timeout);

      // stream-json stdout: one JSON object per line. `init` carries the
      // conversation id, `step_update` reports progress, and the final `result`
      // carries the answer plus real usage. Anything unparseable is forwarded as
      // text so a format change degrades to the old plain-text behaviour instead
      // of losing the turn.
      const handleLine = (line: string, hadNewline: boolean) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let evt: AgyStreamEvent | undefined;
        if (trimmed.startsWith('{')) {
          try {
            evt = JSON.parse(trimmed) as AgyStreamEvent;
          } catch {
            evt = undefined;
          }
        }
        if (!evt) {
          // Not JSON — agy fell back to (or never left) plain text. Put back the
          // newline the line split consumed, so multi-line output is not
          // concatenated into a single run.
          const raw = hadNewline ? line + '\n' : line;
          resultText += raw;
          try {
            options.callbacks?.onText?.(raw);
          } catch {
            /* user callback */
          }
          this.emit(SESSION_EVENT.TEXT, raw);
          return;
        }
        if (evt.event === 'init') {
          sawInit = true;
          if (evt.conversation_id && !this.agyConversationId) this.agyConversationId = evt.conversation_id;
          if (typeof evt.init?.model === 'string' && evt.init.model) this._reportedModel = evt.init.model;
          expanded = (evt.init?.expanded_commands ?? [])
            .map((c) => c?.name)
            .filter((n): n is string => typeof n === 'string');
        }
        if (evt.event === 'command_result' && evt.command) answer = evt.command;
        const step = evt.event === 'step_update' ? evt.step_update : undefined;
        // A subagent's steps belong to a conversation of its own.
        const ownStep =
          !!step &&
          (!step.conversation_id || !this.agyConversationId || step.conversation_id === this.agyConversationId);
        if (step && ownStep && firstOwnStep === undefined && typeof step.step_index === 'number') {
          firstOwnStep = step.step_index;
        }
        if (step && ownStep && step.usage && (step.step_type === 'agent_response' || step.step_type === 'checkpoint')) {
          own.input += step.usage.input_tokens ?? 0;
          own.output += step.usage.output_tokens ?? 0;
          own.cache += step.usage.cache_read_tokens ?? 0;
          if (step.step_type === 'checkpoint') checkpoint = step.usage;
          // `input_tokens` leaves the cached reads out; the prompt is both.
          const prompt = (step.usage.input_tokens ?? 0) + (step.usage.cache_read_tokens ?? 0);
          if (step.step_type === 'agent_response' && prompt > 0) lastRequestPrompt = prompt;
          this.emit(AGY_TURN_USAGE_EVENT, { tokensIn: own.input, tokensOut: own.output });
        }
        // A tool call, or a delegation to a subagent, including the tool steps
        // a subagent streams from its own conversation.
        if (step && (step.tool_info || step.subagent_info)) {
          const key = step.step_index === undefined ? undefined : `${step.conversation_id ?? ''}#${step.step_index}`;
          const first = key ? !toolSteps.has(key) : step.state !== 'ACTIVE';
          if (first) {
            if (key) toolSteps.add(key);
            this._stats.toolCalls++;
          }
          const info = step.tool_info as
            | { name?: unknown; parameters?: { Path?: unknown }; output?: unknown }
            | undefined;
          const tool = step.tool_name ?? (typeof info?.name === 'string' ? info.name : undefined);
          // Streamed as the other engines' tool calls are: the start once, the end once. A step
          // with no index starts and ends on the one update counted above.
          const name = tool ?? (step.subagent_info ? 'subagent' : undefined);
          const call = { ...(key ? { id: key } : {}), ...(name ? { name } : {}) };
          if (first) {
            const input = step.tool_info ? info?.parameters : step.subagent_info;
            this._emitToolEvent('use', { ...call, input }, options.callbacks);
          }
          if (step.state !== 'ACTIVE' && !(key && endedSteps.has(key))) {
            if (key) endedSteps.add(key);
            const failed = !!step.state && step.state !== 'DONE';
            this._emitToolEvent(
              'result',
              { ...call, output: info?.output, ...(failed ? { is_error: true } : {}) },
              options.callbacks,
            );
          }
          if (tool && AGY_MEMBER_TOOLS.has(tool)) startsMembers = true;
          const written = info?.parameters?.Path;
          if (ownStep && tool === 'write_file' && typeof written === 'string' && AGY_PLAN_FILE_RE.test(written)) {
            if (written.includes(`${path.sep}brain${path.sep}`) || written.includes('/brain/')) planPath = written;
          }
          const subagents = (step.subagent_info as { subagents?: unknown } | undefined)?.subagents;
          if (step.subagent_info) startsMembers = true;
          if (Array.isArray(subagents)) {
            for (const a of subagents) {
              const id = (a as { conversation_id?: unknown })?.conversation_id;
              if (typeof id === 'string' && isAgyConversationId(id)) memberIds.add(id);
              const uri = (a as { log_uri?: unknown })?.log_uri;
              if (typeof uri === 'string') brainDir ??= agyBrainDirOf(uri);
            }
          }
        }
        if (evt.event === 'result' && evt.result) {
          const r = evt.result;
          if (r.conversation_id && !this.agyConversationId) this.agyConversationId = r.conversation_id;
          if (r.structured_output !== undefined && r.structured_output !== null) structuredOutput = r.structured_output;
          if (typeof r.num_turns === 'number') numTurns = r.num_turns;
          if (r.command && !answer) answer = r.command;
          if (Array.isArray(r.denied_actions)) {
            deniedActions = r.denied_actions
              .map((d) => d?.display_name)
              .filter((n): n is string => typeof n === 'string' && !!n);
          }
          // `response` carries the structured result as JSON text too; should it
          // come back empty, the structured value is the reply, not a failure.
          const reply =
            typeof r.response === 'string' && r.response.trim()
              ? r.response
              : structuredOutput !== undefined
                ? JSON.stringify(structuredOutput)
                : r.response;
          if (typeof reply === 'string') {
            resultText = reply;
            try {
              options.callbacks?.onText?.(reply);
            } catch {
              /* user callback */
            }
            this.emit(SESSION_EVENT.TEXT, reply);
          }
          if (r.usage) turnUsage = r.usage;
          // Only a non-SUCCESS status is recorded, and it is sticky on purpose: a later
          // SUCCESS in the same turn must not erase a failure agy already reported.
          if (r.status && r.status !== 'SUCCESS') turnStatus = r.status;
          if (typeof r.error === 'string' && r.error.trim()) turnError = sanitizeSecrets(r.error.trim());
          if (r.finished_reason && finishedReason !== 'print_timeout') finishedReason = r.finished_reason;
        }
      };
      const reader = new LineReader(proc.stdout, handleLine);

      proc.stderr?.on('data', (data: Buffer) => {
        const sanitized = sanitizeSecrets(data.toString());
        stderr += sanitized;
        this.emit(SESSION_EVENT.LOG, `[agy-stderr] ${sanitized}`);
      });

      proc.on('close', (code) => {
        clearTimeout(timer);
        this.currentProc = null;
        // What it spent is counted below, in the session's totals.
        if (this._liveTurn?.own === own) this._liveTurn = undefined;
        reader.end();

        const text = resultText.replace(/\n$/, '');

        // An answer agy gave without a model turn: an info command, or a command it
        // refused (an interactive-only one, an argument an info command does not
        // take). No conversation, no usage, not a turn: the context figure and the
        // turn counters stay as the last turn left them. A command that starts a turn
        // and was refused before it could (a model or an agent agy does not have) is a
        // failed turn like any other.
        const failed = !!turnError || !!turnStatus || code !== 0;
        const refusedTurn = failed && answer === undefined && !!commandWord && agyStartsTurn(commandWord);
        if (commandWord && !sawInit && (answer !== undefined || numTurns === 0) && !refusedTurn) {
          if (settled) return;
          settled = true;
          this._stats.lastActivity = new Date().toISOString();
          this._addHistory({ text, code });
          const failure = failed ? turnError || stderr.trim() || `/${commandWord} failed (exit ${code})` : undefined;
          const command = {
            name: answer?.name ?? commandWord,
            ...(answer?.data !== undefined ? { data: answer.data } : {}),
          };
          const event: StreamEvent = failure
            ? { type: 'result', result: failure, is_error: true, stop_reason: 'error', command }
            : { type: 'result', result: text, stop_reason: 'end_turn', command };
          this.emit(SESSION_EVENT.RESULT, event);
          this.emit(SESSION_EVENT.TURN_COMPLETE, event);
          resolve({ text: failure ?? text, event, localCommand: true });
          return;
        }

        const emptyResponse = text.trim().length === 0;
        let turnLog: string | undefined;
        const needsLog = !this.agyConversationId || (!settled && code === 0 && !turnError);
        if (mayReadTurnLog && needsLog) {
          try {
            turnLog = fs.readFileSync(this._logFile, 'utf8');
          } catch {
            // Log file missing — agy failed before logging anything.
          }
        }

        // Harvest BEFORE the settled check: a turn that hit the wrapper timeout
        // has already rejected (settled), but agy may still have announced the
        // conversation before being killed. Skipping this would lose the id
        // permanently and every later send would silently start fresh. The
        // stream normally supplies it from the `init` event; this is the
        // fallback for a turn that died before emitting one.
        this._harvestConversationId(turnLog);

        // What the turn spent, counted even when the wrapper's timeout already
        // settled it: the process ran and was billed either way.
        const usage = this._turnUsage(own, turnUsage, numTurns);
        if (turnUsage) this._conversationUsage = turnUsage;
        const accountFor = (): void => {
          // Real usage from the stream (see `_turnUsage`). estimateTokens() is the
          // fallback for a turn that produced none (killed early, crashed, or an
          // output-format change) — a ~4-chars-per-token guess, and the only
          // source before agy grew a structured output mode.
          // A request cut short is in no step and no result, only in the conversation's transcript.
          const cut = settled || finishedReason !== undefined ? this._cutTurnSpend(startedAt, turnModel) : undefined;
          if (cut && cut.tokens > agyTokens(usage)) {
            this._stats.tokensIn += cut.input;
            this._stats.tokensOut += cut.output;
            this._stats.cachedTokens += cut.cache;
            this._stats.costUsd += cut.usd;
          } else if (usage) {
            this._stats.tokensIn += usage.input_tokens ?? 0;
            this._stats.tokensOut += usage.output_tokens ?? 0;
            this._stats.cachedTokens += usage.cache_read_tokens ?? 0;
            this._stats.costUsd += this._priceTurn(usage, turnModel, firstOwnStep);
          } else if (text.length > 0 || code === 0) {
            const tokensIn = estimateTokens(message);
            const tokensOut = estimateTokens(text);
            this._stats.tokensIn += tokensIn;
            this._stats.tokensOut += tokensOut;
            this._markTurnEstimated();
            this._stats.costUsd += priceTokens(this._pricing(turnModel), tokensIn, 0, tokensOut);
          }
        };

        if (settled) {
          accountFor();
          return;
        }
        settled = true;

        // One expression for the outcome feeds both the counter and `stop_reason`.
        // A non-SUCCESS status with a partial reply still resolves below so callers do
        // not lose useful output, but it deliberately remains a failed ledger turn.
        // Reached agy's deadline while still working: a partial reply is not an
        // answer. agy's `finished_reason` decides when the result carries one; the
        // stderr line, and elapsed time should agy reword it, decide otherwise.
        const hitDeadline =
          finishedReason !== undefined
            ? finishedReason === 'print_timeout'
            : AGY_DEADLINE_IN_PROGRESS_RE.test(stderr) ||
              (!AGY_IDLE_WAIT_RE.test(stderr) && Date.now() - startedAt >= agyPrintTimeoutSec(timeout) * 1000);
        const compact = !!options.agyCompact;
        // A compaction is judged by its summary pass: its reply is empty by design.
        const compacted =
          compact &&
          !hitDeadline &&
          !finishedReason &&
          !turnError &&
          !turnStatus &&
          code === 0 &&
          (checkpoint !== undefined || expanded.includes('compact'));
        // Any finished_reason means the turn ended early, whatever the status says.
        const ok = compact
          ? compacted
          : !hitDeadline && !finishedReason && !turnError && !turnStatus && code === 0 && !emptyResponse;
        // A compaction is not a turn of the conversation.
        if (compact) this._stats.lastActivity = new Date().toISOString();
        else this._recordTurnComplete(ok);

        accountFor();
        const sizes = compacted && checkpoint ? this._compactSizes(checkpoint) : undefined;
        if (sizes) this._reportTurnInputTokens(sizes.postTokens);
        else if (lastRequestPrompt > 0) {
          this._reportTurnInputTokens(lastRequestPrompt);
          this._smallestPrompt = Math.min(this._smallestPrompt ?? lastRequestPrompt, lastRequestPrompt);
        }

        // The agents the turn started spend outside its usage; their transcripts say what.
        let members: AgySpend | undefined;
        const followsMembers =
          startsMembers ||
          memberIds.size > 0 ||
          expanded.some((c) => AGY_MEMBER_COMMANDS.has(c)) ||
          this._members.members.length > 0;
        if (this.agyConversationId && followsMembers) {
          members = this._members.collect(this.agyConversationId, [...memberIds], brainDir);
          if (members.conversations > 0) {
            this._stats.tokensIn += members.tokensIn;
            this._stats.tokensOut += members.tokensOut;
            this._stats.cachedTokens += members.cachedTokens;
            this._stats.costUsd += members.costUsd;
          }
        }

        this._addHistory({ text, code });

        if (commandWord && sawInit && expanded.length === 0 && !AGY_INFO_COMMAND_NAMES.has(commandWord)) {
          this._warnOnce(
            `unknown:${commandWord}`,
            `[agy] /${commandWord} is not an agy command or skill here; it reached the model as text`,
          );
        }

        // The plan `/plan` wrote, read from agy's folder for the conversation.
        let plan: { path: string; text: string } | undefined;
        if (planPath && (options.plan || expanded.includes('plan'))) {
          try {
            plan = { path: planPath, text: fs.readFileSync(planPath, 'utf8').slice(0, 200_000) };
          } catch {
            // Written and gone, or not readable: agy's reply links it.
          }
        }
        // session_send `plan`: the plan is the answer; approving it is the next message.
        const replyText = options.plan && plan?.text.trim() ? plan.text.replace(/\n$/, '') : text;

        // The images this turn generated: new in the conversation's folder since it started.
        const generated = [...this._generatedImages(brainDir)]
          .filter(([file, mtime]) => !images.before.has(file) && mtime >= images.since - 1_000)
          .sort((a, b) => a[1] - b[1])
          .map(([file]): GeneratedImage => ({ path: file }));

        const permissionDenials = [...new Set([...deniedActions, ...extractAgyToolPermissionDenials(turnLog ?? '')])];
        // Named back to the agent only when the name is a plain identifier.
        const echoableDenials = permissionDenials.filter((name) => AGY_ECHOABLE_TOOL_NAME_RE.test(name));
        const denied = permissionDenials.length > 0 || hasAgyToolPermissionDenial(turnLog ?? '');
        const event: StreamEvent = {
          type: 'result',
          result: replyText,
          // agy can exit 0 while reporting a non-SUCCESS status, an error, or no
          // usable response, so all terminal signals participate in the verdict.
          stop_reason: ok ? 'end_turn' : 'error',
          ...(structuredOutput !== undefined ? { structured_output: structuredOutput } : {}),
          ...(permissionDenials.length > 0
            ? { permission_denials: permissionDenials.map((tool_name) => ({ tool_name })) }
            : {}),
          ...(expanded.length ? { expanded_commands: expanded } : {}),
          ...(this._reportedModel ? { model: this._reportedModel } : {}),
          ...(plan ? { plan } : {}),
          ...(generated.length ? { generated_images: generated } : {}),
          ...(members && members.conversations > 0
            ? {
                member_usage: {
                  conversations: members.conversations,
                  tokensIn: members.tokensIn,
                  tokensOut: members.tokensOut,
                  cachedTokens: members.cachedTokens,
                  costUsd: Math.round(members.costUsd * 10000) / 10000,
                },
              }
            : {}),
          ...(compact ? { compacted, ...(sizes ? { compact: sizes } : {}) } : {}),
        };

        this.emit(SESSION_EVENT.RESULT, event);
        this.emit(SESSION_EVENT.TURN_COMPLETE, event);

        // A captured result error means the turn failed even when agy exits 0,
        // so surface it rather than resolving an empty string as a reply.
        if (hitDeadline) {
          // Failed, but what agy had written is handed back beside the error.
          if (emptyResponse || compact) reject(new Error(DEADLINE_ERROR));
          else resolve({ text: replyText, event: { ...event, is_error: true, result: DEADLINE_ERROR } });
        } else if (turnError) {
          reject(new Error(turnError));
        } else if (code !== 0) {
          reject(new Error(stderr || `Antigravity exited with code ${code}`));
        } else if (emptyResponse && !compact) {
          const emptyResponseError =
            echoableDenials.length > 0
              ? `Antigravity returned an empty response after denying tool confirmation for ${echoableDenials.map((name) => `"${name}"`).join(', ')}; the turn failed but the session remains available for retry`
              : denied
                ? TOOL_DENIAL_EMPTY_RESPONSE_ERROR
                : EMPTY_RESPONSE_ERROR;
          const err = new Error(emptyResponseError) as Error & { agyToolDenial?: string[] };
          if (denied) err.agyToolDenial = echoableDenials;
          reject(err);
        } else {
          resolve({ text: replyText, event, ...(denied && !compact ? { agyToolDenial: echoableDenials } : {}) });
        }
      });

      proc.on('error', (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });
  }

  /** A tool step's start or end, to the send's callbacks and as a session event. */
  private _emitToolEvent(
    kind: 'use' | 'result',
    event: Record<string, unknown>,
    callbacks: StreamCallbacks | undefined,
  ): void {
    try {
      if (kind === 'use') callbacks?.onToolUse?.(event);
      else callbacks?.onToolResult?.(event);
    } catch {
      /* user callback */
    }
    this.emit(kind === 'use' ? SESSION_EVENT.TOOL_USE : SESSION_EVENT.TOOL_RESULT, event);
  }

  /**
   * A compaction's sizes, from its summary pass: before, that pass's prompt (the
   * whole conversation); after, the summary on top of what every request
   * carries — the prefix the pass read from cache, or the smallest prompt seen —
   * an estimate until the next turn measures it.
   */
  private _compactSizes(checkpoint: AgyUsage): { preTokens: number; postTokens: number } {
    const pre = (checkpoint.input_tokens ?? 0) + (checkpoint.cache_read_tokens ?? 0);
    const prefix = checkpoint.cache_read_tokens || this._smallestPrompt || 0;
    return { preTokens: pre, postTokens: Math.min(pre, prefix + (checkpoint.output_tokens ?? 0)) };
  }

  /**
   * This turn's usage. agy's `result.usage` is the conversation's running total,
   * not the turn's: measured on 1.5.18–1.5.19, a resumed conversation's result
   * reports every request since it began (`num_turns` counts its turns), and it
   * equals the sum of the conversation's transcript. Counting it per turn billed
   * each turn for the whole conversation again. The turn's own requests are its
   * `agent_response` and `checkpoint` steps, each with that request's usage;
   * their sum is the result's for a conversation's first turn, and the
   * difference between two results otherwise. Without step usage, a first
   * turn's result is the turn's, a later one's is the difference from the last
   * result seen, and with no earlier result there is nothing to measure.
   */
  private _turnUsage(
    steps: { input: number; output: number; cache: number },
    result: AgyUsage | undefined,
    numTurns: number | undefined,
  ): AgyUsage | undefined {
    if (steps.input + steps.output + steps.cache > 0) {
      return { input_tokens: steps.input, output_tokens: steps.output, cache_read_tokens: steps.cache };
    }
    if (!result) return undefined;
    if (numTurns === undefined || numTurns <= 1) return result;
    const before = this._conversationUsage;
    if (!before) return undefined;
    const delta = (k: keyof AgyUsage) => Math.max(0, (result[k] ?? 0) - (before[k] ?? 0));
    return {
      input_tokens: delta('input_tokens'),
      output_tokens: delta('output_tokens'),
      cache_read_tokens: delta('cache_read_tokens'),
    };
  }

  /**
   * What the agy process running now has spent so far: this conversation's own
   * requests as its steps reported them, priced as `_priceTurn` prices a turn,
   * and what the agents it started have spent since their spend was last
   * counted, read from their transcripts as they grow (`AgyMemberSpend.peek`).
   * Undefined when no agy process is running.
   */
  liveSpend(): number | undefined {
    const turn = this._liveTurn;
    if (!turn) return undefined;
    const tail = (this._liveTail ??= new AgyTranscriptTail());
    const own = turn.own;
    let usd =
      own.input + own.output + own.cache > 0
        ? this._priceTurn(
            { input_tokens: own.input, output_tokens: own.output, cache_read_tokens: own.cache },
            turn.model,
            turn.firstStep(),
            tail,
          )
        : 0;
    if (this.agyConversationId) {
      usd += this._members.peek(this.agyConversationId, [...turn.members], tail, turn.brainDir()).costUsd;
    }
    return usd;
  }

  /** What the conversation's transcript says its requests since `since` used, for a turn agy or clawo cut short. */
  private _cutTurnSpend(since: number, model: string | undefined) {
    if (!this.agyConversationId) return undefined;
    const from = Math.floor(since / 1000) * 1000;
    const transcript = readAgyTranscript(agyTranscriptPath(this.agyConversationId, agyBrainDir()));
    const requests = (transcript?.requests ?? []).filter((r) => r.at !== undefined && r.at >= from);
    if (!requests.length) return undefined;
    const sum = (k: 'inputTokens' | 'outputTokens' | 'cacheReadTokens') => requests.reduce((n, r) => n + r[k], 0);
    const [input, output, cache] = [sum('inputTokens'), sum('outputTokens'), sum('cacheReadTokens')];
    const fallback = (model && agyPricedModel(model)) || this.engineCfg.defaultModel;
    return { input, output, cache, tokens: input + output + cache, usd: priceAgyRequests(requests, fallback) };
  }

  // ── Pricing ────────────────────────────────────────────────

  /** The model an effort-qualified slug (`gemini-4-argon-high`) qualifies, as an alias chain names it. */
  private _baseModel(model: string | undefined): string | undefined {
    return model?.replace(/-(low|medium|high|xhigh)$/, '');
  }

  /**
   * An effort-qualified slug (`gemini-4-argon-high`) and a team tier's model
   * (`gemini-4-hydrogen-tiered-high`) are priced as the base model, as a
   * transcript's requests are. Looked up verbatim they are unknown, and fell
   * back to the default's rates.
   */
  private _pricing(model: string | undefined): ModelPricing {
    const named = model || this._reportedModel;
    return getModelPricing(named && agyPricedModel(named), this.engineCfg.defaultModel);
  }

  /**
   * What one turn cost, priced at the model it ran on: a send's own model
   * (`perSendModel`) is billed at its rates, not the session's. An orchestrator
   * turn runs its requests on models of agy's choosing, so it is priced request
   * by request from the conversation's transcript, and whatever the transcript
   * does not account for at the orchestrator's registered rates.
   */
  private _priceTurn(
    usage: AgyUsage,
    model: string | undefined,
    firstStep: number | undefined,
    live?: AgyTranscriptTail,
  ): number {
    const input = usage.input_tokens ?? 0;
    const output = usage.output_tokens ?? 0;
    const cache = usage.cache_read_tokens ?? 0;
    // A turn on agy's own default names no model anywhere in its stream (agy 1.6.1's `init` carries none), and
    // that default depends on the sign-in: the transcript says what it ran on, as it does for an orchestrator.
    // Each such turn is read: what an earlier one ran on does not say what this one did.
    const fromTranscript = !model || AGY_ORCHESTRATOR_MODELS.test(model);
    if (!fromTranscript || !this.agyConversationId || firstStep === undefined) {
      return priceTokens(this._pricing(model), input, cache, output);
    }
    const file = agyTranscriptPath(this.agyConversationId, agyBrainDir());
    const transcript = live ? live.read(file) : readAgyTranscript(file);
    const requests = (transcript?.requests ?? []).filter((r) => r.step >= firstStep);
    const last = [...requests].reverse().find((r) => r.model)?.model;
    if (!live) {
      if (model) {
        // A turn still running has not shown both of its roles yet.
        this._noteOrchestratorRoles(requests);
      } else if (last) {
        // The model the turn ran on is the one the ledger and the result name.
        this._reportedModel = last;
      }
    }
    // What the transcript has not written yet ran on the turn's model: the orchestrator's, else the one it names.
    const pricing = this._pricing(model || last);
    const seen = requests.reduce(
      (t, r) => ({
        input: t.input + r.inputTokens,
        cache: t.cache + r.cacheReadTokens,
        output: t.output + r.outputTokens,
      }),
      { input: 0, cache: 0, output: 0 },
    );
    return (
      priceAgyRequests(requests, this.engineCfg.defaultModel) +
      priceTokens(
        pricing,
        Math.max(0, input - seen.input),
        Math.max(0, cache - seen.cache),
        Math.max(0, output - seen.output),
      )
    );
  }

  /**
   * What an Orchestrator turn ran on: its first request is the plan, the last
   * one on another model the execution. agy runs its default executor in place
   * of a model it does not take there, without a word, so that is said here.
   */
  private _noteOrchestratorRoles(requests: ReadonlyArray<{ model?: string }>): void {
    const planner = requests[0]?.model;
    if (!planner) return;
    const executor = [...requests].reverse().find((r) => r.model && r.model !== planner)?.model ?? planner;
    this._orchestratorRan = { planner, executor };
    const asked = this._orchestrator?.ids;
    for (const role of ['planner', 'executor'] as const) {
      const want = asked?.[role];
      const ran = this._orchestratorRan[role];
      if (want && ran && ran !== want) {
        this._warnOnce(
          `orchestrator-${role}-${want}-${ran}`,
          `[agy] the Orchestrator's ${role} ran on ${ran}, not ${want}: agy runs its default in place of a model it does not take for that role`,
        );
      }
    }
  }

  /** An alias chain (`agy-pro`) as the model this sign-in runs it on, once read; any other name as the registry reads it. */
  override resolveModel(alias: string): string {
    const name = alias.replace(/^agy\//, '');
    return (Object.hasOwn(AGY_ALIAS_CHAINS, name) && this._aliasModels.get(name)) || super.resolveModel(alias);
  }

  /** The session's model as it runs: an alias of AGY_ALIAS_CHAINS as the model it was picked to run on. */
  private _sessionModel(): string | undefined {
    const alias = this._chainAlias({});
    return (alias && this._aliasModels.get(alias)) || this.options.model;
  }

  protected override _billedModel(): string | undefined {
    return this._sessionModel() || this._reportedModel;
  }

  protected override _getModelPricing() {
    return this._pricing(this._sessionModel());
  }

  /** The window of the model the session runs on: an alias chain's pick, else the one the transcript named. */
  protected override _effectiveContextWindow(): number {
    return getContextWindow(this._billedModel() || this.engineCfg.defaultModel);
  }

  /** Clean up the per-session log file along with the base teardown. */
  stop(): void {
    super.stop();
    for (const proc of this._infoProcs) killEngineTree(proc);
    this._infoProcs.clear();
    try {
      fs.unlinkSync(this._logFile);
    } catch {
      // Never created, or already gone
    }
  }

  // ── Engine commands ────────────────────────────────────────

  /** `--model`/`--effort` as the next turn would pass them, for an info command that reports them. */
  private _infoArgs(): string[] {
    let args: string[];
    try {
      args = this._buildArgs('', 1000);
    } catch {
      // Settings that are not a JSON object fail a turn; an info command runs without them.
      return [];
    }
    const out: string[] = [];
    for (const flag of ['--model', '--effort', '--settings']) {
      const i = args.indexOf(flag);
      if (i >= 0) out.push(flag, args[i + 1]);
    }
    return out;
  }

  /** Run one info command as a process of its own, beside any turn: no conversation, no log file. */
  private async _infoCommand(name: string, args?: string, timeoutMs?: number) {
    // The model it reports is the one the next turn runs on, an alias's included.
    const picking = this._pickAliasModel({});
    if (picking) {
      await picking;
      if (!this.isReady) throw new Error('Session not ready: it was stopped before the command ran');
    }
    return runAgyInfoCommand(`/${name}${args ? ` ${args}` : ''}`, {
      bin: this.engineBin,
      cwd: this.options.cwd,
      launcher: this.options.launcher,
      extraArgs: this._infoArgs(),
      timeoutMs: Math.min(timeoutMs ?? 60_000, 120_000),
      onSpawn: (proc) => {
        this._infoProcs.add(proc);
        proc.once('close', () => this._infoProcs.delete(proc));
      },
    });
  }

  /**
   * The commands this session can run: the info commands `/help` lists, agy's
   * system commands, and the skills `/skills` lists for the session's directory
   * (agy's own, the user's, the workspace's and plugins'). Read once, again after
   * `COMMANDS_TTL_MS`.
   */
  async listCommands(opts: { fresh?: boolean } = {}): Promise<EngineCommand[]> {
    if (!opts.fresh && this._commands && Date.now() - this._commands.at < COMMANDS_TTL_MS) return this._commands.list;
    const [help, skills] = await Promise.all([
      this._infoCommand('help').catch(() => undefined),
      this._infoCommand('skills').catch(() => undefined),
    ]);
    const info = agyInfoCommands(help?.answer?.data);
    const taken = new Set([...info, ...AGY_SYSTEM_COMMANDS].map((c) => c.name));
    const list = [...info, ...AGY_SYSTEM_COMMANDS, ...agySkillCommands(skills?.answer?.data, taken)];
    // A failed read is not cached: the next call tries again.
    if (help?.answer && skills?.answer) this._commands = { at: Date.now(), list };
    return list;
  }

  /**
   * Run `/<name> <args>`. An info command runs as a process of its own, beside
   * any turn, and returns its structured answer as `data`. `/compact` waits for
   * the compaction. Anything else is a turn on the conversation, with slash
   * commands read for it whatever `disableSlashCommands` says; `/teamwork` gets
   * `[skip-interview]`.
   */
  async runCommand(
    name: string,
    args?: string,
    opts: { timeout?: number; callbacks?: StreamCallbacks } = {},
  ): Promise<CommandOutcome> {
    const cmd = name.trim().replace(/^\//, '');
    if (AGY_INFO_COMMAND_NAMES.has(cmd)) {
      // A bare `/plugin` opens agy's interactive plugin manager; its listing is `/plugin list`.
      const given = cmd === 'plugin' && !args ? 'list' : args;
      try {
        const r = await this._infoCommand(cmd, given, opts.timeout);
        const a = r.answer;
        if (!a) {
          const why = sanitizeSecrets(r.stderr.trim()).slice(0, 500);
          return {
            name: cmd,
            ok: false,
            text: '',
            startedTurn: false,
            error: why || `/${cmd} gave no answer (exit ${r.code})`,
          };
        }
        const ok = a.ok && r.code === 0;
        return {
          name: cmd,
          ok,
          text: a.text.replace(/\n$/, ''),
          ...(a.data !== undefined ? { data: a.data } : {}),
          startedTurn: false,
          ...(ok ? {} : { error: sanitizeSecrets(a.error || r.stderr.trim() || `/${cmd} failed (exit ${r.code})`) }),
        };
      } catch (err) {
        return { name: cmd, ok: false, text: '', startedTurn: false, error: (err as Error).message };
      }
    }
    if (cmd === 'compact') {
      const outcome = await this.compactDetailed(args);
      // Not a turn of the conversation: no ledger row.
      return {
        name: cmd,
        ok: outcome.ok,
        text: outcome.note ?? '',
        data: outcome,
        startedTurn: false,
        ...(outcome.ok ? {} : { error: outcome.note ?? 'nothing was compacted' }),
      };
    }
    await this._checkCommandKnown(cmd);
    try {
      const r = await this._sendCommandTurn(agyCommandPrompt(cmd, args), {
        timeout: opts.timeout,
        callbacks: opts.callbacks,
      });
      const failed = r.event.is_error === true || r.event.stop_reason === 'error';
      const command = r.event.command as { data?: unknown } | undefined;
      const data = command?.data ?? r.event.plan;
      return {
        name: cmd,
        ok: !failed,
        text: r.text,
        ...(data !== undefined ? { data } : {}),
        startedTurn: !r.localCommand,
        // A turn that failed with a partial reply has the failure in its event, not in its text.
        ...(failed ? { error: String(r.event.result || r.text || `/${cmd} failed`) } : {}),
      };
    } catch (err) {
      return { name: cmd, ok: false, text: '', startedTurn: true, error: (err as Error).message };
    }
  }

  /**
   * Refuse a name agy has no command for: sent as `/name` it reaches the model
   * as a message, a paid turn. Only a whole listing (help and skills both read)
   * refuses, and it is read again once first, for a skill added since.
   */
  private async _checkCommandKnown(cmd: string): Promise<void> {
    if (AGY_SYSTEM_COMMANDS.some((c) => c.name === cmd)) return;
    if ((await this.listCommands()).some((c) => c.name === cmd) || !this._commands) return;
    this._commands = undefined;
    const again = await this.listCommands();
    if (this._commands && !again.some((c) => c.name === cmd)) {
      throw new Error(
        `there is no command /${cmd} on this agy session: session_command list shows what there is, ` +
          'and session_send sends the text to the model as a message',
      );
    }
  }

  /** The session's `turnCommand` on a message: `/boost <message>`, `/teamwork [skip-interview] <message>`. */
  applyTurnCommand(command: string, message: string): string {
    return agyCommandPrompt(command, message);
  }

  /**
   * agy's own `/compact` (a summary pass over the conversation), waited for and
   * judged by that pass: the reply is empty by design. agy takes no instructions
   * for it — text after `/compact` is answered as a message once it is done — so
   * a `summary` is not sent. The sizes are `_compactSizes`'.
   */
  async compactDetailed(summary?: string): Promise<CompactOutcome> {
    if (!this.agyConversationId) {
      return { ok: false, trigger: 'manual', note: 'Nothing to compact yet: this agy session has no conversation' };
    }
    const ignored = summary?.trim() ? "agy's /compact takes no instructions; the summary text was not sent" : undefined;
    try {
      const r = await this._sendCommandTurn('/compact', { timeout: 600_000, agyCompact: true });
      const sizes = r.event.compact as { preTokens?: number; postTokens?: number } | undefined;
      const ok = r.event.compacted === true;
      const note = [ok ? undefined : r.text.trim() || 'agy ran no summary pass', ignored].filter(Boolean).join('; ');
      return {
        ok,
        trigger: 'manual',
        ...(sizes?.preTokens ? { preTokens: sizes.preTokens } : {}),
        ...(sizes?.postTokens ? { postTokens: sizes.postTokens } : {}),
        ...(note ? { note } : {}),
      };
    } catch (err) {
      return { ok: false, trigger: 'manual', note: [(err as Error).message, ignored].filter(Boolean).join('; ') };
    }
  }

  /** `compactDetailed`, as the engine-agnostic `compact()` result; `compacted` says whether it did. */
  async compact(summary?: string): Promise<TurnResult> {
    const outcome = await this.compactDetailed(summary);
    const message = outcome.note ?? 'Compacted the conversation';
    return { text: message, event: { type: 'result', result: message, compacted: outcome.ok } };
  }

  // ── Live switches ──────────────────────────────────────────

  /** Each turn is a new process: the next one runs on `model`, with nothing to restart. */
  async setModelLive(model: string): Promise<boolean> {
    this.options.model = model;
    this.options.resolvedModel = model;
    return true;
  }

  /** The next turn's process takes the effort; there is nothing to restart. */
  async setEffortLive(_level: EffortLevel): Promise<boolean> {
    return true;
  }

  // ── Native goal ────────────────────────────────────────────

  /** agy's own `/goal` loop behind the goal node's surface (`nativeGoal`); see `AgyGoalSession`. */
  nativeGoalSession(open?: ClaudeGoalOpen): GoalSession {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const session = this;
    const host: AgyGoalHost = {
      get conversationId() {
        return session.conversationId;
      },
      send: (message, o) => this._sendCommandTurn(message, { timeout: o?.timeout }),
      interruptRun: () => this.interruptRun(),
      getStats: () => this.getStats(),
      on: (event, listener) => this.on(event, listener),
      off: (event, listener) => this.off(event, listener),
    };
    return new AgyGoalSession(host, open);
  }

  /** Override getStats to expose the captured conversation ID. */
  getStats(): ReturnType<BaseOneShotSession['getStats']> {
    const base = super.getStats();
    return {
      ...base,
      agyConversationId: this.agyConversationId,
      ...(this._orchestratorRan ? { orchestratorRoles: { ...this._orchestratorRan } } : {}),
    };
  }
}

function priceTokens(p: ModelPricing, input: number, cache: number, output: number): number {
  return (input * p.input + cache * (p.cached ?? 0) + output * p.output) / 1_000_000;
}
