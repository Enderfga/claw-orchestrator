/**
 * How long a send through an engine command may run when its caller gives no
 * timeout.
 *
 * A send's default is `TURN_TIMEOUT_MS` (30 minutes). Some engine commands start
 * agents of their own that run far longer (agy `/boost`, `/teamwork`, `/swarm`,
 * Cursor `/best-of-n`, grok's workflows, a review), and a run cut at its
 * deadline ends with every agent it started. Each such command carries a
 * `defaultTimeoutMs` in its engine's command table (agy-commands.ts,
 * grok-commands.ts, claude-commands.ts, codex-commands.ts, cursor-commands.ts).
 * A session's own listing carries it on the entries its wrapper builds from
 * that table; the table answers for a name the listing lacks (an alias, a
 * listing that could not be read, an engine with no listing).
 */

import { agyCommandTiming } from './agy-commands.js';
import { CLAUDE_COMMAND_TIMINGS } from './claude-commands.js';
import { codexBuiltinCommands } from './codex-commands.js';
import { CURSOR_COMMAND_TIMINGS } from './cursor-commands.js';
import { grokShellCommand } from './grok-commands.js';
import type { EngineCommand, EngineType, SessionConfig } from './types.js';

/** What a command table says of how long a command runs. */
export type CommandTiming = Pick<EngineCommand, 'defaultTimeoutMs' | 'completes'>;

/** The longest default a command gives a send. A caller's own timeout may be longer. */
export const COMMAND_TIMEOUT_CAP_MS = 8 * 60 * 60_000;

/** ACP presets whose agent is one of clawo's engines, and so runs that engine's commands. */
const ACP_PRESET_ENGINES: ReadonlyMap<string, EngineType> = new Map([
  ['grok', 'grok'],
  ['agy-acp', 'agy'],
  ['cursor', 'cursor'],
]);

/** A command's name, without its `/` and its arguments (`/teamwork [skip-interview]` → `teamwork`). */
export function commandWord(command: string): string | undefined {
  return command.trim().replace(/^\//, '').trim().split(/\s+/)[0] || undefined;
}

/**
 * The `/word` a message starts with, read as an engine that takes commands in
 * its messages reads one. An absolute path (`/Users/x is broken`) is none.
 */
export function leadingCommandWord(message: string): string | undefined {
  return /^\s*\/([A-Za-z0-9][\w:.-]*)(?=\s|$)/.exec(message)?.[1];
}

/** The listed command `name` names: by its own name, or by one of its aliases. */
export function listedCommand(list: readonly EngineCommand[] | undefined, name: string): EngineCommand | undefined {
  return list?.find((c) => c.name === name) ?? list?.find((c) => c.aliases?.includes(name));
}

/** What clawo's tables say of `name` on `engine`. An ACP agent is read as the engine its preset runs. */
export function tableCommandTiming(
  engine: EngineType,
  name: string,
  acpAgent?: SessionConfig['acpAgent'],
): CommandTiming | undefined {
  const on = engine === 'acp' && typeof acpAgent === 'string' ? ACP_PRESET_ENGINES.get(acpAgent) : engine;
  switch (on) {
    case 'agy':
      return agyCommandTiming(name);
    case 'grok':
      return grokShellCommand(name);
    case 'claude':
      return CLAUDE_COMMAND_TIMINGS.get(name);
    case 'codex':
    case 'codex-app':
      return codexBuiltinCommands({ engine: on, sandboxMode: 'danger-full-access' }).find((c) => c.name === name);
    case 'cursor':
      return CURSOR_COMMAND_TIMINGS.get(name);
    default:
      return undefined;
  }
}

/**
 * The timeout a send through a command gets when its caller gives none: the
 * listed entry's, else the table's, at most `COMMAND_TIMEOUT_CAP_MS`.
 * Undefined when neither names one, and the send default applies.
 */
export function commandDefaultTimeoutMs(
  listed: EngineCommand | undefined,
  table: CommandTiming | undefined,
): number | undefined {
  const ms = listed?.defaultTimeoutMs ?? table?.defaultTimeoutMs;
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.min(ms, COMMAND_TIMEOUT_CAP_MS) : undefined;
}
