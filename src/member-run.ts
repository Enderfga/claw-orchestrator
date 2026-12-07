/**
 * What a member of an orchestration — a fan-out agent, a council seat, an agent
 * or map node, a swarm worker, an executor's task — runs its turn as: a mode
 * (`src/modes.ts`) or an engine command, as `session_send` runs a send with
 * `mode` or `command`. One reading of the two fields for every orchestration,
 * and the time such a turn is given.
 */

import { defaultEngine } from './clawo-config.js';
import {
  commandDefaultTimeoutMs,
  commandWord,
  COMMAND_TIMEOUT_CAP_MS,
  tableCommandTiming,
} from './command-timeouts.js';
import { MODE_DEFAULT_TIMEOUT_MIN, parseModeSpec, type ModeSpec } from './modes.js';
import type { EngineType, SendOptions } from './types.js';

/** The fields of a member this reads. */
export interface MemberRun {
  mode?: ModeSpec;
  command?: string;
  engine?: EngineType;
  acpAgent?: string;
}

/** Why a member's mode or command cannot be used, if it cannot: both given, a mode that is none, an empty command. */
export function memberRunProblem(member: Pick<MemberRun, 'mode' | 'command'>): string | undefined {
  if (member.mode !== undefined && member.command !== undefined) {
    return 'mode and command cannot be combined: each decides how the turn is run';
  }
  if (member.command !== undefined && (typeof member.command !== 'string' || !commandWord(member.command))) {
    return 'command must name an engine command, e.g. /boost';
  }
  if (member.mode !== undefined) {
    try {
      parseModeSpec(member.mode);
    } catch (err) {
      return (err as Error).message;
    }
  }
  return undefined;
}

/** The send options that run a member's turn as its mode or through its command. */
export function memberSendOptions(member: Pick<MemberRun, 'mode' | 'command'>): Pick<SendOptions, 'mode' | 'command'> {
  if (member.mode !== undefined) return { mode: member.mode };
  if (member.command !== undefined) return { command: member.command };
  return {};
}

/**
 * How long a member that runs as a mode or through a command needs for its turn:
 * the mode's own `timeoutMinutes`, else its verb's default, else the command's
 * default in clawo's tables for the member's engine (the configured default
 * engine when it names none, as the orchestrations start it); undefined for a
 * member with neither, or a command whose time is unknown.
 */
export function memberRunMs(member: MemberRun): number | undefined {
  if (member.mode !== undefined) {
    try {
      const opts = parseModeSpec(member.mode);
      return Math.min((opts.timeoutMinutes ?? MODE_DEFAULT_TIMEOUT_MIN[opts.verb]) * 60_000, COMMAND_TIMEOUT_CAP_MS);
    } catch {
      return undefined;
    }
  }
  const word = typeof member.command === 'string' ? commandWord(member.command) : undefined;
  if (!word) return undefined;
  return commandDefaultTimeoutMs(
    undefined,
    tableCommandTiming(member.engine ?? defaultEngine(), word, member.acpAgent),
  );
}

/**
 * A member's turn timeout: the orchestration's, or longer for a member whose
 * mode or command runs longer. A run cut at its deadline ends with every agent
 * it started, so a `/teamwork` seat is not held to a council's 30 minutes; a
 * mode's own `timeoutMinutes` is what bounds it then (`runMode` takes it first).
 */
export function memberTurnTimeoutMs(member: MemberRun, timeoutMs: number): number {
  return Math.max(timeoutMs, memberRunMs(member) ?? 0);
}
