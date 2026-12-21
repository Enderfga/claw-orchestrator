/**
 * Marker files an engine hook reads from the shell, so a hook that has nothing to do costs a file
 * test and no Node start: `pending/<key>` while messages may wait for a member, `busy/<pane>` while
 * an interactive agent is in a turn. A stale marker costs one hook run, which clears it.
 *
 * Keys: a member whose engine clawo runs is `m-<member, URI-encoded>`; an interactive agent in a
 * tmux pane is `pane-<pane id without %>`, the one thing its hook knows of it.
 */

import fs from 'node:fs';
import path from 'node:path';
import { forumLocation } from '../kernel/forum/store.js';

export function memberKey(member: string): string {
  return `m-${encodeURIComponent(member)}`;
}

/** The key of a pane in marker file names: `%3522` → `pane-3522`. */
export function paneKey(pane: string): string {
  const m = /^%?(\d+)$/.exec(pane);
  if (!m) throw new Error(`Not a tmux pane id: ${JSON.stringify(pane)}`);
  return `pane-${m[1]}`;
}

function checkedKey(key: string): string {
  // eslint-disable-next-line no-control-regex
  if (!key || key === '.' || key === '..' || /[/\\\u0000]/.test(key)) {
    throw new Error(`Not a pending-marker key: ${JSON.stringify(key)}`);
  }
  return key;
}

/** `<forum store>/pending/<key>`: messages may wait for the member with this key. */
export function pendingMarkerPath(forumId: string, key: string): string {
  return path.join(forumLocation(forumId).store, 'pending', checkedKey(key));
}

/**
 * Which pane a Codex thread's hooks belong to, for the shim: `<pane> <tui pid>`, or `-` when the
 * daemon that ran them could not tell (recently: the shim asks again after a few minutes).
 */
export function codexThreadPath(forumId: string, thread: string): string | undefined {
  return /^[\w-]{1,128}$/.test(thread) ? path.join(forumLocation(forumId).store, 'codex-threads', thread) : undefined;
}

/** The TUI a Codex thread was found in, as `codexThreadPath` holds it; undefined when none is written down. */
export function codexThreadTui(forumId: string, thread: string): number | undefined {
  const file = codexThreadPath(forumId, thread);
  if (!file) return undefined;
  try {
    const pid = Number(fs.readFileSync(file, 'utf8').trim().split(/\s+/)[1]);
    return Number.isInteger(pid) && pid > 1 ? pid : undefined;
  } catch {
    return undefined;
  }
}

export function busyMarkerPath(forumId: string, pane: string): string {
  return path.join(forumLocation(forumId).store, 'busy', paneKey(pane));
}

function touch(file: string): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const now = new Date();
    try {
      fs.utimesSync(file, now, now);
    } catch {
      fs.writeFileSync(file, '', { mode: 0o600 });
    }
  } catch {
    // A marker is a hint; the hook falls back to asking.
  }
}

function remove(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    // Not there.
  }
}

export function touchPending(forumId: string, key: string): void {
  touch(pendingMarkerPath(forumId, key));
}

export function clearPending(forumId: string, key: string): void {
  remove(pendingMarkerPath(forumId, key));
}

export function markBusy(forumId: string, pane: string): void {
  touch(busyMarkerPath(forumId, pane));
}

export function clearBusy(forumId: string, pane: string): void {
  remove(busyMarkerPath(forumId, pane));
}

/**
 * `busy/<member key>`: a session of a clawo process is in a turn, written by that process as its turns start and
 * end, so `who` in another process tells it from an idle one. A marker is read only while the process the member
 * record names is alive, and the process that hosts the member next clears it as it joins.
 */
export function sessionBusyMarkerPath(forumId: string, member: string): string {
  return path.join(forumLocation(forumId).store, 'busy', checkedKey(memberKey(member)));
}

export function markSessionBusy(forumId: string, member: string): void {
  touch(sessionBusyMarkerPath(forumId, member));
}

export function clearSessionBusy(forumId: string, member: string): void {
  remove(sessionBusyMarkerPath(forumId, member));
}

/** Whether a session member is marked in a turn (one stat). */
export function isSessionBusyMarked(forumId: string, member: string): boolean {
  try {
    fs.statSync(sessionBusyMarkerPath(forumId, member));
    return true;
  } catch {
    return false;
  }
}

/** A busy marker older than this was left by a turn that never ended, and is ignored. */
export const BUSY_MAX_AGE_MS = 30 * 60_000;

/** Whether a pane's agent is in a turn, by its marker (older than `maxAgeMs`: a hook that never ran Stop). */
export function isBusyMarked(forumId: string, pane: string, maxAgeMs = BUSY_MAX_AGE_MS): boolean {
  try {
    return Date.now() - fs.statSync(busyMarkerPath(forumId, pane)).mtimeMs < maxAgeMs;
  } catch {
    return false;
  }
}
