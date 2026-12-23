/**
 * What Codex records in its rollout files and reports nowhere else.
 *
 * Each thread writes `$CODEX_HOME/sessions/<year>/<month>/<day>/rollout-<time>-<thread_id>.jsonl`.
 * Two kinds of spend reach no stream clawo reads:
 *
 *   - sub-agents: `codex exec --json` reports the main thread's usage only, and
 *     each sub-agent is a thread of its own, named in the parent's rollout by a
 *     `SubAgentActivity` item's `agent_thread_id` (0.172.0);
 *   - reviews: `review/start` runs a reviewer thread (`"source":{"subagent":"review"}`,
 *     `parent_thread_id` the reviewed thread) and sends no `thread/tokenUsage/updated`
 *     while it runs.
 *
 * Every reader here is best effort: a file that is missing or torn reads as nothing.
 */

import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { getModelPricing } from './models.js';

/** Token totals as a rollout's `total_token_usage` holds them; `output` includes reasoning. */
export interface CodexTokenTotals {
  input: number;
  cached: number;
  output: number;
}

/**
 * What some Codex usage costs at `model`'s rates, in parts. Codex counts the
 * cached reads inside `input`, so they are taken out before the rest bills at
 * the full rate.
 */
export function codexCostParts(
  model: string | undefined,
  d: CodexTokenTotals,
): { input: number; cached: number; output: number } {
  const pricing = getModelPricing(model, 'gpt-5.5');
  return {
    input: (Math.max(0, d.input - d.cached) / 1_000_000) * pricing.input,
    cached: (d.cached / 1_000_000) * (pricing.cached ?? 0),
    output: (d.output / 1_000_000) * pricing.output,
  };
}

/** The same, in one figure. */
export function codexCostUsd(model: string | undefined, d: CodexTokenTotals): number {
  const cost = codexCostParts(model, d);
  return cost.input + cost.cached + cost.output;
}

/** The usage `now` holds beyond `before`, each count at least zero. */
export function codexTotalsSince(now: CodexTokenTotals, before: CodexTokenTotals | undefined): CodexTokenTotals {
  return {
    input: Math.max(0, now.input - (before?.input ?? 0)),
    cached: Math.max(0, now.cached - (before?.cached ?? 0)),
    output: Math.max(0, now.output - (before?.output ?? 0)),
  };
}

export function codexSessionsRoot(): string {
  return join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
}

function newestFirstDirs(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
    .reverse();
}

/**
 * The rollout `threadId` writes to now, searched newest day first; undefined
 * when there is none. A thread reverted with `thread/revert` goes on in a file
 * of its own, `rollout-<time>-<thread_id>_<segment>.jsonl` (0.172.0), so the
 * newest of the thread's files is the one.
 */
export function findCodexRollout(threadId: string, root = codexSessionsRoot()): string | undefined {
  const whole = `-${threadId}.jsonl`;
  const segment = `-${threadId}_`;
  try {
    for (const year of newestFirstDirs(root)) {
      for (const month of newestFirstDirs(join(root, year))) {
        for (const day of newestFirstDirs(join(root, year, month))) {
          const dir = join(root, year, month, day);
          const hits = readdirSync(dir).filter(
            (f) => f.endsWith(whole) || (f.includes(segment) && f.endsWith('.jsonl')),
          );
          // The name starts with the time the file was opened.
          if (hits.length) return join(dir, hits.sort().at(-1)!);
        }
      }
    }
  } catch {
    // No sessions directory.
  }
  return undefined;
}

/** The last `tail` bytes of a file, or its first `head`, as text; none when it cannot be read. */
function readFileSlice(
  file: string,
  opts: { tail: number; end?: number } | { head: number },
): {
  text: string;
  /** Whether the text starts where the file does. */
  whole: boolean;
} {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const end = 'head' in opts ? Math.min(opts.head, size) : Math.min(opts.end ?? size, size);
    const start = 'head' in opts ? 0 : Math.max(0, end - opts.tail);
    const buf = Buffer.alloc(end - start);
    if (buf.length > 0) readSync(fd, buf, 0, buf.length, start);
    return { text: buf.toString('utf8'), whole: start === 0 };
  } catch {
    return { text: '', whole: true };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** A long thread's rollout reaches gigabytes, more than one string can hold: it is read this much at a time. */
const CHUNK_BYTES = 16 * 1024 * 1024;

/**
 * Hands `onLines` the whole lines of the open file `fd` between two offsets, a
 * chunk at a time. Returns the offset after the last whole line.
 */
function eachLines(fd: number, from: number, to: number, onLines: (text: string) => void): number {
  let offset = from;
  let want = CHUNK_BYTES;
  while (offset < to) {
    const buf = Buffer.alloc(Math.min(want, to - offset));
    const got = readSync(fd, buf, 0, buf.length, offset);
    if (got === 0) break;
    const end = buf.subarray(0, got).lastIndexOf(0x0a);
    if (end >= 0) {
      onLines(buf.toString('utf8', 0, end + 1));
      offset += end + 1;
      want = CHUNK_BYTES;
    } else if (offset + got >= to) {
      break;
    } else {
      // One line is longer than the chunk.
      want *= 2;
    }
  }
  return offset;
}

const TAIL_BYTES = 256 * 1024;
/** How far back `searchTail` looks at most. */
const MAX_TAIL_BYTES = 256 * 1024 * 1024;

/** What `find` finds in the file's end (or in what precedes byte `end`), looked for in ever longer tails. */
function searchTail<T>(
  file: string,
  find: (text: string, whole: boolean) => T | undefined,
  end?: number,
): T | undefined {
  for (let tail = TAIL_BYTES; ; tail *= 16) {
    const { text, whole } = readFileSlice(file, { tail: Math.min(tail, MAX_TAIL_BYTES), end });
    const found = find(text, whole);
    if (found !== undefined || whole || tail >= MAX_TAIL_BYTES) return found;
  }
}

/** The last `total_token_usage` in `text`, or its last request's usage (`last_token_usage`). */
export function lastTotals(
  text: string,
  key: 'total_token_usage' | 'last_token_usage' = 'total_token_usage',
): CodexTokenTotals | undefined {
  const all = text.match(
    key === 'total_token_usage' ? /"total_token_usage":\s*\{[^}]*\}/g : /"last_token_usage":\s*\{[^}]*\}/g,
  );
  const last = all?.[all.length - 1];
  if (!last) return undefined;
  try {
    const t = (JSON.parse(`{${last}}`) as Partial<Record<typeof key, Record<string, number>>>)[key] ?? {};
    return {
      input: t.input_tokens ?? 0,
      cached: t.cached_input_tokens ?? 0,
      // `output_tokens` already holds the reasoning tokens.
      output: t.output_tokens ?? 0,
    };
  } catch {
    return undefined;
  }
}

/** The thread's total as its rollout last recorded it, in the bytes before `end` when given. */
export function rolloutTotals(file: string, end?: number): CodexTokenTotals | undefined {
  return searchTail(file, (text) => lastTotals(text), end);
}

const TURN_STARTED = /"type":\s*"event_msg",\s*"payload":\s*\{\s*"type":\s*"task_started"/;

/** When a rollout line was written, in ms; NaN for a line cut off at its start. */
function lineTime(line: string): number {
  return Date.parse(/^\{"timestamp":\s*"([^"]+)"/.exec(line)?.[1] ?? '');
}

/** The thread's total as its rollout last recorded it before `ms`; undefined for a thread that had none then. */
export function rolloutTotalsBefore(file: string, ms: number): CodexTokenTotals | undefined {
  return searchTail(file, (text) => {
    const line = text
      .split('\n')
      .reverse()
      .find((l) => l.includes('"total_token_usage"') && lineTime(l) < ms);
    return line === undefined ? undefined : lastTotals(line);
  });
}

/**
 * The thread's total as the turn begun at or after `sinceMs` started: what its
 * rollout held before that turn's `task_started`, or, when it holds no earlier
 * total, the turn's first total less the request it counted. With no such turn
 * in the rollout yet, its last total.
 */
export function turnBaseTotals(file: string, sinceMs: number): CodexTokenTotals | undefined {
  return searchTail(file, (text, whole) => {
    const lines = text.split('\n');
    let started = lines.length - 1;
    while (started >= 0 && !(TURN_STARTED.test(lines[started]) && lineTime(lines[started]) >= sinceMs)) started--;
    // The turn may be longer than the tail read so far.
    if (started < 0) return whole ? lastTotals(text) : undefined;
    const before = lastTotals(lines.slice(0, started).join('\n'));
    if (before || !whole) return before;
    const first = lines.slice(started).find((l) => l.includes('"total_token_usage"'));
    const total = first && lastTotals(first);
    const request = first && lastTotals(first, 'last_token_usage');
    return total && request ? codexTotalsSince(total, request) : undefined;
  });
}

/** The model of the last `turn_context` in `text`. */
export function lastTurnModel(text: string): string | undefined {
  let model: string | undefined;
  for (const line of text.split('\n')) {
    if (!line.includes('"turn_context"')) continue;
    try {
      const entry = JSON.parse(line) as { type?: string; payload?: { model?: unknown } };
      if (entry.type === 'turn_context' && typeof entry.payload?.model === 'string') model = entry.payload.model;
    } catch {
      // A torn last line while codex is still writing.
    }
  }
  return model;
}

/** The model a thread last ran on, as its rollout recorded it. */
export function rolloutModel(file: string): string | undefined {
  return searchTail(file, lastTurnModel);
}

/** The sub-agent threads `text` names (`SubAgentActivity.agent_thread_id`), in order, once each. */
export function subAgentThreadIds(text: string): string[] {
  const ids: string[] = [];
  for (const m of text.matchAll(/"agent_thread_id":\s*"([0-9a-fA-F-]{8,})"/g)) {
    if (!ids.includes(m[1])) ids.push(m[1]);
  }
  return ids;
}

/** One sub-agent thread's spend, as its rollout records it. */
export interface SubAgentUsage {
  threadId: string;
  totals: CodexTokenTotals;
  model?: string;
}

/** What a rollout's lines held: its last total, model (`turn_context`) and window, the sub-agents it names. */
export interface CodexRolloutLines {
  totals?: CodexTokenTotals;
  model?: string;
  /** The context window codex last gave for the thread. */
  contextWindow?: number;
  /** In order, once each. */
  subAgents: string[];
}

/** What `text`, whole lines of a rollout, holds. */
function rolloutLines(text: string): CodexRolloutLines {
  const totals = lastTotals(text);
  const model = lastTurnModel(text);
  const window = text.match(/"model_context_window":\s*\d+/g)?.at(-1);
  return {
    ...(totals ? { totals } : {}),
    ...(model ? { model } : {}),
    ...(window ? { contextWindow: Number(window.split(':')[1]) } : {}),
    subAgents: subAgentThreadIds(text),
  };
}

/**
 * The spend of the sub-agents of `threadIds`' threads and of their own, each
 * thread once, its rollout's lines read by `linesOf`; at most 256 threads.
 */
function walkSubAgents(
  threadIds: readonly string[],
  linesOf: (threadId: string) => CodexRolloutLines | undefined,
): SubAgentUsage[] {
  const out: SubAgentUsage[] = [];
  const seen = new Set<string>();
  const queue = [...threadIds];
  while (queue.length && seen.size < 256) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const lines = linesOf(id);
    if (!lines) continue;
    if (lines.totals) out.push({ threadId: id, totals: lines.totals, model: lines.model });
    queue.push(...lines.subAgents);
  }
  return out;
}

/**
 * How many turns of these sub-agent threads a root turn that ended at `endedAtMs` stopped. A
 * `codex exec` process ends with its root turn and ends the sub-agents still running then: their
 * turn is written `turn_aborted` (reason `interrupted`) as the process ends (measured on 0.177.1, a
 * few seconds after the turn's last event), or, killed, left with no end at all. A sub-agent the
 * model interrupted itself (`interrupt_agent`) was aborted earlier, while the turn still ran.
 */
export function subAgentTurnsStopped(
  threadIds: readonly string[],
  endedAtMs: number,
  root = codexSessionsRoot(),
): number {
  let stopped = 0;
  for (const id of threadIds) {
    const file = findCodexRollout(id, root);
    if (!file) continue;
    let open = 0;
    let atEnd = 0;
    const count = (text: string): void => {
      const events = (type: string): string[] => text.split(`"type":"event_msg","payload":{"type":"${type}"`).slice(1);
      const aborted = events('turn_aborted');
      open += events('task_started').length - events('task_complete').length - aborted.length;
      // Aborted as the turn ended: its abort is stamped (in seconds) within a few seconds of the end.
      atEnd += aborted.filter((rest) => {
        const at = /"completed_at":(\d+)/.exec(rest.slice(0, 400))?.[1];
        return at !== undefined && Number(at) * 1000 >= endedAtMs - 5_000;
      }).length;
    };
    let fd: number | undefined;
    try {
      fd = openSync(file, 'r');
      eachLines(fd, 0, fstatSync(fd).size, count);
    } catch {
      continue;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    stopped += Math.max(0, open) + atEnd;
  }
  return stopped;
}

/**
 * Rollouts read as codex writes them, for readings taken again and again while
 * a turn runs (`liveSpend`, every 15 s, on the server's event loop): each file
 * from where the last reading of it stopped, up to its last complete line, what
 * its lines held so far kept; and each thread's rollout found once. A reading
 * then costs what codex wrote since the last one, where reading the turn's whole
 * growth of the main rollout and every sub-agent's rollout again, each found
 * afresh, cost more with every poll of a long turn.
 */
export class CodexRolloutTail {
  private readonly files = new Map<string, { from: number; offset: number; lines: CodexRolloutLines }>();
  private readonly paths = new Map<string, string>();

  /**
   * What the lines of `file` from byte `from` on have held; undefined when it
   * cannot be read. A reading from another byte (a later turn's), or of a file
   * smaller than what was read (a new one in its place), starts over.
   */
  read(file: string, from = 0): CodexRolloutLines | undefined {
    let fd: number | undefined;
    try {
      fd = openSync(file, 'r');
      const size = fstatSync(fd).size;
      let seen = this.files.get(file);
      if (!seen || seen.from !== from) {
        seen = { from, offset: from, lines: { subAgents: [] } };
        this.files.set(file, seen);
      }
      if (size < seen.offset) {
        seen.offset = 0;
        seen.lines = { subAgents: [] };
      }
      const { lines } = seen;
      // Up to the last complete line: a torn one is read whole next time.
      seen.offset = eachLines(fd, seen.offset, size, (text) => {
        const { subAgents, ...added } = rolloutLines(text);
        Object.assign(lines, added);
        for (const id of subAgents) if (!lines.subAgents.includes(id)) lines.subAgents.push(id);
      });
      return { ...seen.lines, subAgents: [...seen.lines.subAgents] };
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  /** The rollout `threadId` writes to, found once; undefined while there is none. */
  rollout(threadId: string, root = codexSessionsRoot()): string | undefined {
    let file = this.paths.get(threadId);
    if (!file) {
      file = findCodexRollout(threadId, root);
      if (file) this.paths.set(threadId, file);
    }
    return file;
  }

  /**
   * The spend of the sub-agents of `threadIds`' threads and of their own
   * sub-agents, each thread once. A sub-agent whose rollout is not found yet is
   * left out, to be read on a later call.
   */
  subAgentUsage(threadIds: readonly string[], root = codexSessionsRoot()): SubAgentUsage[] {
    return walkSubAgents(threadIds, (id) => {
      const file = this.rollout(id, root);
      return file ? this.read(file) : undefined;
    });
  }
}

/**
 * What the review threads forked from `threadId` since `sinceMs` used, summed:
 * the rollouts whose first line names `"subagent":"review"` and
 * `"forked_from_id":"<threadId>"`. TRAE CLI, built on Codex, runs its `/review`
 * as such a thread and leaves its tokens out of the turn's usage (0.221.0); it
 * writes no `parent_thread_id`. Only the two newest day directories are read,
 * and only files written since `sinceMs`; undefined when none matched.
 */
export function forkedReviewTotals(threadId: string, sinceMs: number, root: string): CodexTokenTotals | undefined {
  let sum: CodexTokenTotals | undefined;
  try {
    const days: string[] = [];
    for (const year of newestFirstDirs(root)) {
      for (const month of newestFirstDirs(join(root, year))) {
        for (const day of newestFirstDirs(join(root, year, month))) {
          if (days.length < 2) days.push(join(root, year, month, day));
        }
      }
    }
    const fork = `"forked_from_id":"${threadId}"`;
    for (const dir of days) {
      for (const name of readdirSync(dir)) {
        if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
        const file = join(dir, name);
        if (statSync(file).mtimeMs < sinceMs - 5_000) continue;
        const head = readFileSlice(file, { head: 16_384 }).text;
        const meta = head.split('\n', 1)[0].replace(/\s/g, '');
        if (!meta.includes(fork) || !meta.includes('"subagent":"review"')) continue;
        const started = /"timestamp":\s*"([^"]+)"/.exec(head)?.[1];
        if (started && Date.parse(started) < sinceMs - 5_000) continue;
        const t = rolloutTotals(file);
        if (!t) continue;
        sum = {
          input: (sum?.input ?? 0) + t.input,
          cached: (sum?.cached ?? 0) + t.cached,
          output: (sum?.output ?? 0) + t.output,
        };
      }
    }
  } catch {
    // Best effort: an unread review adds nothing.
  }
  return sum;
}

/**
 * The reviewer thread a `review/start` on `parentThreadId` ran, started at or
 * after `sinceMs`: its totals and model. Only the two newest day directories are
 * read, and only files written since the review began.
 */
export function reviewRolloutUsage(
  parentThreadId: string,
  sinceMs: number,
  root = codexSessionsRoot(),
): { threadId?: string; totals?: CodexTokenTotals; model?: string } {
  try {
    const days: string[] = [];
    for (const year of newestFirstDirs(root)) {
      for (const month of newestFirstDirs(join(root, year))) {
        for (const day of newestFirstDirs(join(root, year, month))) {
          if (days.length < 2) days.push(join(root, year, month, day));
        }
      }
    }
    const parent = `"parent_thread_id":"${parentThreadId}"`;
    for (const dir of days) {
      const names = readdirSync(dir)
        .filter((f) => f.startsWith('rollout-') && f.endsWith('.jsonl'))
        .sort()
        .reverse();
      for (const name of names) {
        const file = join(dir, name);
        if (statSync(file).mtimeMs < sinceMs - 5_000) continue;
        const head = readFileSlice(file, { head: 16_384 }).text;
        if (!head.replace(/\s/g, '').includes(parent) || !/"subagent":\s*"review"/.test(head)) continue;
        const started = /"timestamp":\s*"([^"]+)"/.exec(head)?.[1];
        if (started && Date.parse(started) < sinceMs - 5_000) continue;
        const threadId = /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl$/.exec(
          name,
        )?.[1];
        const lines = new CodexRolloutTail().read(file);
        return { threadId, totals: lines?.totals, model: lines?.model };
      }
    }
  } catch {
    // Best effort: an unread review costs nothing rather than failing it.
  }
  return {};
}
