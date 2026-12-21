/**
 * The members of a forum with no run, as clawo knows them: who each is and how
 * it is reached — a session some clawo process runs, an interactive agent in a
 * terminal pane, or a remote agent that came in through an A2A door.
 *
 * Kept in the store (`members.json`), never in the spool, and written only by
 * clawo under the forum's lock. A record says what was true when the member
 * joined or was last seen; how to reach it now is worked out from the record
 * and a live check each time, so nothing stale is acted on.
 */

import fs from 'node:fs';
import path from 'node:path';
import { addStandaloneMember, forumLocation, isStandaloneForumId, withForumLock } from './store.js';

export const MEMBERS = 'members.json';
const SCHEMA = 1;

export type MemberKind = 'session' | 'tty' | 'remote';
export type TtyAgent = 'claude' | 'codex' | 'agy' | 'grok';

export interface MemberRecord {
  name: string;
  kind: MemberKind;
  joinedAt: string;
  lastSeen: string;
  /** The clawo process that runs a session member. */
  host?: { pid: number; instance?: string };
  session?: { engine?: string; readOnly?: boolean; session: string };
  /** An interactive agent in a tmux pane. */
  tty?: {
    agent: TtyAgent;
    pane: string;
    agentPid: number;
    tmuxSession?: string;
    window?: string;
    /** An interactive Claude Code's message socket. */
    sock?: string;
  };
  /** A remote agent, by the A2A door it came in through and its context there; `peer`: the peer its token authenticated. */
  remote?: { door: string; contextId: string; peer?: string };
}

interface MembersFile {
  schemaVersion: number;
  members: Record<string, MemberRecord>;
}

function file(id: string): string {
  return path.join(forumLocation(id).store, MEMBERS);
}

/** The members on record, by name. */
export function readMembers(id: string): Record<string, MemberRecord> {
  try {
    const raw = JSON.parse(fs.readFileSync(file(id), 'utf8')) as MembersFile;
    if (raw && typeof raw === 'object' && raw.members && typeof raw.members === 'object') return raw.members;
  } catch {
    // None yet.
  }
  return {};
}

function writeMembers(id: string, members: Record<string, MemberRecord>): void {
  const target = file(id);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ schemaVersion: SCHEMA, members } satisfies MembersFile, null, 2), {
    mode: 0o600,
  });
  fs.renameSync(tmp, target);
}

/** Change the record under the forum's lock: `fn` gets the members and returns them changed (or the same object). */
export function updateMembers(
  id: string,
  fn: (members: Record<string, MemberRecord>) => Record<string, MemberRecord> | void,
): Record<string, MemberRecord> {
  if (!isStandaloneForumId(id)) throw new Error(`Only a forum with no run keeps a member record: ${id}`);
  const { spool } = forumLocation(id);
  return withForumLock(spool, () => {
    const members = readMembers(id);
    const next = fn(members) ?? members;
    writeMembers(id, next);
    return next;
  });
}

/** Put a member on record (and on the forum's team), keeping when it first joined. */
export function upsertMember(id: string, rec: Omit<MemberRecord, 'joinedAt' | 'lastSeen'>): MemberRecord {
  const now = new Date().toISOString();
  let out!: MemberRecord;
  updateMembers(id, (members) => {
    out = { ...rec, joinedAt: members[rec.name]?.joinedAt ?? now, lastSeen: now };
    members[rec.name] = out;
  });
  addStandaloneMember(id, rec.name);
  return out;
}

/** Note that a member was seen now. */
export function touchMember(id: string, name: string): void {
  updateMembers(id, (members) => {
    const m = members[name];
    if (m) m.lastSeen = new Date().toISOString();
  });
}

/** Take a member off the record. Its posts stay on the forum. */
export function removeMember(id: string, name: string): void {
  updateMembers(id, (members) => {
    delete members[name];
  });
}

/** Whether a process is running. */
export function pidAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
