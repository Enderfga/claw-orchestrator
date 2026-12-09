/**
 * The note an agent turn clawo starts ends with: the clock, when the turn's
 * time limit ends, and, under a spend cap, what is left of it. Built here
 * only, from what the session manager knows at the moment it sends the turn
 * (`SessionManager._sendTurn`, and clawo's own goal loop, `TurnGoalSession`).
 *
 * The limits stay where they are enforced; the note only reports them. It
 * says when the time limit ends, not what happens then: on Claude Code and
 * codex-app a timeout ends the caller's wait while the engine's turn goes on,
 * and on an engine that reports no spend mid-turn the cap refuses the next
 * turn rather than stopping this one.
 */

import type { EngineType } from './types.js';

/**
 * Engines whose sessions' turns carry no note unless `turnNote` says so: a
 * custom engine's message format is the user's, and an A2A agent's own harness
 * sets its limits (a remote clawo would add a note of its own).
 */
export const NO_TURN_NOTE_ENGINES: ReadonlySet<EngineType> = new Set<EngineType>(['custom', 'a2a']);

/** Whether a session's turns carry the note: its `turnNote`, else the default of the engine they go to. */
export function turnNoteOn(turnNote: boolean | undefined, engine: EngineType): boolean {
  return turnNote ?? !NO_TURN_NOTE_ENGINES.has(engine);
}

/** What a turn's note is built from. */
export interface TurnLimits {
  /** The time the turn is sent, epoch ms. */
  now: number;
  /** When the turn's time limit ends, epoch ms. */
  endsAt: number;
  /** What is left under the spend caps over the session, USD; absent when none applies. */
  leftUsd?: number;
}

/**
 * A note as it follows the text of a message (`\n\n` and the note), for tests
 * to find or strip. Matches one note; a message carries at most one.
 */
export const TURN_NOTE_RE =
  /\n\nTime: it is \d{2}:\d{2} \(UTC[+-]\d{2}:\d{2}\); this turn's time limit ends at [^\n]*(?:\nSpend: [^\n]*)?/;

const pad = (n: number): string => String(n).padStart(2, '0');

/** `t` read in the given offset from UTC: its fields through the UTC getters of the shifted date. */
function shifted(t: number, offsetMin: number): Date {
  return new Date(t + offsetMin * 60_000);
}

function clock(d: Date): string {
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

function day(d: Date): string {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function offsetLabel(offsetMin: number): string {
  const abs = Math.abs(offsetMin);
  return `UTC${offsetMin < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** "in 30 minutes" under 120 minutes, else "in 2.5 hours". */
function span(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'in under a minute';
  if (minutes === 1) return 'in 1 minute';
  if (minutes < 120) return `in ${minutes} minutes`;
  return `in ${(ms / 3_600_000).toFixed(1)} hours`;
}

/**
 * The note: one sentence on time, and one on spend when a cap applies.
 *
 *   Time: it is 14:02 (UTC+08:00); this turn's time limit ends at 14:32, in 30 minutes.
 *   Spend: about $1.84 is left under this session's spend cap.
 *
 * Times are the machine's local time, both read in the offset it has now; the
 * end carries its date when it falls on another day.
 */
export function turnLimitsNote(limits: TurnLimits): string {
  const endsAt = Math.max(limits.now, limits.endsAt);
  const offsetMin = -new Date(limits.now).getTimezoneOffset();
  const now = shifted(limits.now, offsetMin);
  const end = shifted(endsAt, offsetMin);
  const at = day(end) === day(now) ? clock(end) : `${day(end)} ${clock(end)}`;
  const time = `Time: it is ${clock(now)} (${offsetLabel(offsetMin)}); this turn's time limit ends at ${at}, ${span(endsAt - limits.now)}.`;
  if (limits.leftUsd === undefined || !Number.isFinite(limits.leftUsd)) return time;
  return `${time}\nSpend: about $${Math.max(0, limits.leftUsd).toFixed(2)} is left under this session's spend cap.`;
}

/** `text` followed by its turn's note. */
export function withTurnLimitsNote(text: string, limits: TurnLimits): string {
  return `${text}\n\n${turnLimitsNote(limits)}`;
}
