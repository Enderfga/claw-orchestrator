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

export function paneKey(pane: string): string {
  return `pane-${pane.replace(/^%/, '')}`;
}

export function pendingMarkerPath(forumId: string, key: string): string {
  return path.join(forumLocation(forumId).store, 'pending', key);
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

/** Whether a pane's agent is in a turn, by its marker (older than `maxAgeMs`: a hook that never ran Stop). */
export function isBusyMarked(forumId: string, pane: string, maxAgeMs = 30 * 60_000): boolean {
  try {
    return Date.now() - fs.statSync(busyMarkerPath(forumId, pane)).mtimeMs < maxAgeMs;
  } catch {
    return false;
  }
}
