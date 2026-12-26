/**
 * Interactive agents in tmux panes as members of the standing forum: an
 * interactive Claude Code, Antigravity (agy) or Codex that someone runs in a
 * terminal, reached without typing over that someone.
 *
 * - Claude Code: through its message socket, whether it is in a turn or not;
 *   its input box is never touched.
 * - agy and Codex: their engine hook hands messages over at the agent's next
 *   model call or at the end of its turn (the hook keeps the pane's busy
 *   marker, and clears the pending marker after handing over). An idle agent
 *   is typed to only while its box is empty and nobody is pressing keys there,
 *   and only for a message that may start a turn of its own.
 *
 * Answers come back with the `clawo msg` command (`answerBy: 'cli'`).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readMembers, type MemberRecord } from '../../kernel/forum/members.js';
import {
  agentOf,
  boxState,
  ccSocketOf,
  claudeSessionStatus,
  defaultTtyRunner,
  flattenForKeys,
  keysQuiet,
  myAgentAndPane,
  paneInfo,
  psTable,
  typeText,
  workingNow,
  type TtyRunner,
} from '../tty.js';
import type { Batch, DeliverOutcome, Endpoint, MemberState } from '../types.js';
import { writeCcSocket } from './cc-socket.js';
import {
  agyChannelOf,
  codexDaemonSocketOf,
  codexThreadsOfPane,
  deliverToAgy,
  deliverToCodexThread,
  dropAgyChannel,
} from './native.js';

// ─── Markers (markers.ts) ───────────────────────────────────────────────────

export {
  BUSY_MAX_AGE_MS,
  busyMarkerPath,
  clearBusy,
  clearPending,
  isBusyMarked,
  markBusy,
  paneKey,
  pendingMarkerPath,
  touchPending,
} from '../markers.js';
import { BUSY_MAX_AGE_MS, codexThreadTui, isBusyMarked } from '../markers.js';
import { standingForumId } from '../standing.js';

// ─── Long messages ──────────────────────────────────────────────────────────

/** Longer than this, messages are not typed: they go in a file and a one-line pointer to it is typed. */
export const INLINE_MAX = 900;
/** The most bytes that go through an agent's own channel as they are (Claude Code's socket, Codex's daemon, agy's `agentapi`). */
export const NATIVE_INLINE_MAX = 64 * 1024;
const SPILL_KEEP_MS = 24 * 3600_000;

export function defaultSpillDir(): string {
  return path.join(os.tmpdir(), 'clawo-messages');
}

function ownPrivateDir(dir: string): boolean {
  try {
    const st = fs.lstatSync(dir);
    const uid = process.getuid?.();
    if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) return false;
    if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
    return true;
  } catch {
    return false;
  }
}

/** Remove the message files under `dir` older than a day, in it and in its recipients' directories, and those left empty. */
export function sweepSpills(dir = defaultSpillDir(), now = Date.now()): void {
  const entries = (at: string): fs.Dirent[] => {
    try {
      return fs.readdirSync(at, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  const old = (at: string): void => {
    for (const e of entries(at)) {
      const p = path.join(at, e.name);
      try {
        if (e.isFile() && e.name.startsWith('msg-') && now - fs.statSync(p).mtimeMs > SPILL_KEEP_MS) fs.rmSync(p);
      } catch {
        // Gone already.
      }
    }
  };
  if (!ownPrivateDir(dir)) return;
  old(dir);
  for (const e of entries(dir)) {
    if (!e.isDirectory()) continue;
    const at = path.join(dir, e.name);
    old(at);
    try {
      // Only when empty.
      fs.rmdirSync(at);
    } catch {
      // Holds messages still.
    }
  }
}

let lastSweep = 0;

/** `sweepSpills` at most once an hour in this process: few messages are spilled, so spilling alone would leave old files. */
function sweepNow(dir?: string): void {
  if (Date.now() - lastSweep < 3600_000) return;
  lastSweep = Date.now();
  sweepSpills(dir);
}

/** A directory name for a recipient: readable, and its own even where two names read the same once cleaned. */
function recipientDir(recipient: string): string {
  const hash = crypto.createHash('sha256').update(recipient).digest('hex').slice(0, 8);
  return `${recipient.replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 40)}-${hash}`;
}

/**
 * Write messages to a file of their own (0600), in the recipient's directory under `dir`; its path. An agent that
 * lists the directory its file is in sees only its own messages.
 */
export function spillMessages(text: string, recipient: string, dir = defaultSpillDir()): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A directory someone else made (a shared temp dir) is not ours to write messages into.
  const root = ownPrivateDir(dir) ? dir : fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-messages-'));
  sweepSpills(root);
  const into = path.join(root, recipientDir(recipient));
  fs.mkdirSync(into, { recursive: true, mode: 0o700 });
  const file = path.join(into, `msg-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.txt`);
  fs.writeFileSync(file, text.endsWith('\n') ? text : `${text}\n`, { mode: 0o600, flag: 'wx' });
  return file;
}

export function spillPointer(file: string): string {
  return `Messages for you are in ${file}; read it and answer as it says.`;
}

// ─── The endpoint ───────────────────────────────────────────────────────────

/** Typed as the first character, these run something rather than say something. */
function runsAsCommand(text: string): boolean {
  return /^[/!]/.test(flattenForKeys(text).trimStart());
}

export interface TtyEndpointOptions {
  runner?: TtyRunner;
  /** Seconds without a key pressed in a client showing the pane before it is typed into. */
  quietSecs?: number;
  busyMaxAgeMs?: number;
  /** Where long messages are written. */
  spillDir?: string;
  inlineMax?: number;
  nativeInlineMax?: number;
  /** Claude Code's own record of its state (`~/.claude/sessions/<pid>.json`); injectable for tests. */
  claudeStatus?: (pid: number) => 'busy' | 'idle' | undefined;
}

type TtyRecord = NonNullable<MemberRecord['tty']>;

export class TtyEndpoint implements Endpoint {
  readonly kind = 'tty' as const;
  readonly answerBy = 'cli' as const;
  private readonly tty: TtyRecord;
  private readonly runner: TtyRunner;
  private readonly quietSecs: number;
  private readonly busyMaxAgeMs: number;

  constructor(
    readonly forumId: string,
    readonly record: MemberRecord,
    private readonly opts: TtyEndpointOptions = {},
  ) {
    if (record.kind !== 'tty' || !record.tty) throw new Error(`${record.name} is not an agent in a terminal pane`);
    this.tty = record.tty;
    this.runner = opts.runner ?? defaultTtyRunner;
    this.quietSecs = opts.quietSecs ?? 8;
    this.busyMaxAgeMs = opts.busyMaxAgeMs ?? BUSY_MAX_AGE_MS;
  }

  /** Its agent's command line, as `live` last read it. */
  private agentArgs = '';

  /** Its agent still runs, as its pane's own agent. */
  private async live(): Promise<boolean> {
    const { agentPid, pane } = this.tty;
    if (!this.runner.alive(agentPid)) return false;
    const info = await paneInfo(pane, this.runner);
    if (!info || info.pane !== pane) return false;
    const table = await psTable(this.runner);
    const top = agentOf(info.panePid, table, this.runner);
    this.agentArgs = table.get(agentPid)?.args ?? '';
    return !!top && top.pid === agentPid;
  }

  /** Its Claude Code socket, when it has one. */
  private socket(): string | undefined {
    const { sock, agentPid } = this.tty;
    if (sock && this.runner.exists(sock)) return sock;
    return ccSocketOf(agentPid, this.runner);
  }

  /**
   * Whether its agent has a channel of its own besides its box: Codex's app-server daemon, on a thread
   * its hooks found it on or it was resumed on; agy's language server, written down by a `clawo msg`
   * it ran. Read after `live`.
   */
  private nativeReady(): boolean {
    const { agent, pane, agentPid } = this.tty;
    if (agent === 'agy') return !!agyChannelOf(this.forumId, pane, agentPid);
    if (agent === 'codex') return codexThreadsOfPane(this.forumId, pane, agentPid, this.agentArgs).length > 0;
    return false;
  }

  /**
   * Through the agent's own channel (`nativeReady`): into its turn when it is in one, as a turn of its
   * own when `wake` allows. `pending`: in no turn and no wake; `failed`: no way in, the box is next.
   */
  private async deliverNative(text: string, wake: boolean): Promise<'sent' | 'pending' | 'failed'> {
    const { agent, pane, agentPid } = this.tty;
    if (agent === 'agy') {
      const channel = agyChannelOf(this.forumId, pane, agentPid);
      if (!channel) return 'failed';
      const r = await deliverToAgy(channel, text);
      if (r === 'failed') dropAgyChannel(this.forumId, pane);
      return r;
    }
    if (agent === 'codex') {
      const threads = codexThreadsOfPane(this.forumId, pane, agentPid, this.agentArgs);
      if (!threads.length) return 'failed';
      const sock = await codexDaemonSocketOf(agentPid, this.runner);
      if (!sock) return 'failed';
      return deliverToCodexThread(sock, threads, text, wake);
    }
    return 'failed';
  }

  /**
   * Whether its agent is in a turn, by every signal there is, any one enough: Claude Code's own
   * session record; the busy marker its hooks keep; what its screen shows (agy's spinner, Codex's
   * and Claude Code's `esc to interrupt`), for an agent with no hooks or a turn longer than the
   * marker is trusted for.
   */
  private async busyNow(): Promise<boolean> {
    if (this.tty.agent === 'claude') {
      const status = this.opts.claudeStatus
        ? this.opts.claudeStatus(this.tty.agentPid)
        : claudeSessionStatus(this.tty.agentPid);
      if (status) return status === 'busy';
    }
    if (isBusyMarked(this.forumId, this.tty.pane, this.busyMaxAgeMs)) return true;
    return workingNow(this.tty.pane, this.tty.agent, this.runner);
  }

  /**
   * `absent`: its agent is gone, or its pane runs another. `busy`: in a turn (`busyNow`), or —
   * for an agent reached by keyboard — its box is not empty. An agent reached through its socket
   * or a channel of its own (`nativeReady`) is otherwise idle whatever its box holds: neither
   * touches the box.
   */
  async state(): Promise<MemberState> {
    if (!(await this.live())) return 'absent';
    if (await this.busyNow()) return 'busy';
    if (this.socket() || this.nativeReady()) return 'idle';
    return (await boxState(this.tty.pane, this.runner)) === 'empty' ? 'idle' : 'busy';
  }

  /** One line that names a file of its own with the text in it. */
  private pointer(text: string): string {
    return spillPointer(spillMessages(text, this.record.name, this.opts.spillDir));
  }

  /**
   * Where a Claude Code that gets these through its socket can answer with its own SendMessage:
   * the sender's socket, when one Claude Code in a terminal sent them all. Otherwise none, and it
   * answers with `clawo msg reply`.
   */
  private replyAddress(batch: Batch): string | undefined {
    if (batch.senders.length !== 1) return undefined;
    const sender = readMembers(this.forumId)[batch.senders[0]];
    const sock = sender?.tty?.agent === 'claude' ? sender.tty.sock : undefined;
    return sock && this.runner.exists(sock) ? `uds:${sock}` : undefined;
  }

  /**
   * Through the socket (Claude Code) or the agent's own channel (Codex's daemon,
   * agy's language server) while the agent is in a turn (the message reaches
   * that turn) or when it may be given a turn (`wake`); else by keyboard to an
   * idle agent that may be given a turn, its box empty and nobody pressing keys
   * there. Anything else waits: for the agent's hook, or for the next try.
   */
  async deliver(batch: Batch, opts: { wake: boolean }): Promise<DeliverOutcome> {
    if (!(await this.live())) return 'pending';
    const busy = await this.busyNow();
    sweepNow(this.opts.spillDir);
    const fits = Buffer.byteLength(batch.text) <= (this.opts.nativeInlineMax ?? NATIVE_INLINE_MAX);
    let forChannel: string | undefined;
    const channelText = (): string => (forChannel ??= fits ? batch.text : this.pointer(batch.text));
    const sock = this.socket();
    if (sock && (busy || opts.wake) && (await writeCcSocket(sock, channelText(), this.replyAddress(batch)))) {
      return { via: 'socket' };
    }
    if (!sock && (busy || opts.wake) && this.nativeReady()) {
      const r = await this.deliverNative(channelText(), opts.wake);
      if (r === 'sent') return { via: 'socket' };
      if (r === 'pending') return 'pending';
    }
    if (busy || !opts.wake) return 'pending';
    const { pane } = this.tty;
    if ((await boxState(pane, this.runner)) !== 'empty') return 'pending';
    if (!(await keysQuiet(pane, this.quietSecs, this.runner))) return 'pending';
    // Looked at once more just before typing: an agent that started a turn meanwhile is not typed into.
    if (await workingNow(pane, this.tty.agent, this.runner)) return 'pending';
    // Typed, a slash command would run, not be read.
    const short = batch.text.length <= (this.opts.inlineMax ?? INLINE_MAX);
    if (short && runsAsCommand(batch.text)) return 'pending';
    const typed = short ? batch.text : this.pointer(batch.text);
    const r = await typeText(pane, typed, this.runner);
    // Stuck: in the box where the agent sees it, as `ta` counts it; typed again it would be there twice.
    if (r === 'sent' || r === 'stuck') return { via: 'keyboard' };
    // Not landed, or someone came to the box: it waits, and backs off.
    return 'failed';
  }
}

// ─── Who the caller is ──────────────────────────────────────────────────────

export interface TtyIdentity {
  /** The member name: `TA_NAME`, else the tmux session, as `session:window` when the session has another agent window. */
  name: string;
  record: Omit<MemberRecord, 'joinedAt' | 'lastSeen'> & { kind: 'tty'; tty: TtyRecord };
  /** Found through the Codex daemon that ran the process, by its thread (`codexDaemonClient`). */
  viaCodexDaemon?: boolean;
}

/**
 * The member a tmux target (a pane, a window, a session, `session:window`) would be, when its
 * pane runs an interactive agent: named as that agent names itself when it joins (its tmux
 * session, or `session:window` when the session has another agent window). For a sender that
 * writes to an agent that has not joined yet.
 */
export async function paneMember(target: string, opts: { runner?: TtyRunner } = {}): Promise<TtyIdentity | undefined> {
  const runner = opts.runner ?? defaultTtyRunner;
  const info = await paneInfo(target, runner);
  if (!info) return undefined;
  const table = await psTable(runner);
  const found = agentOf(info.panePid, table, runner);
  if (!found) return undefined;
  const session = info.group || info.session;
  const window = info.autoRename ? info.windowIndex : info.windowName;
  const out =
    (await runner.tmux(['list-panes', '-s', '-t', `=${info.session}`, '-F', '#{window_id}\t#{pane_pid}'])) ?? '';
  const agentWindows = new Set<string>();
  for (const line of out.split('\n')) {
    const [wid, pid] = line.split('\t');
    if (wid && pid && /^\d+$/.test(pid.trim()) && agentOf(Number(pid.trim()), table, runner)) agentWindows.add(wid);
  }
  const name = agentWindows.size > 1 ? `${session}:${window}` : session;
  const sock = found.agent === 'claude' ? ccSocketOf(found.pid, runner) : undefined;
  return {
    name,
    record: {
      name,
      kind: 'tty',
      tty: {
        agent: found.agent,
        pane: info.pane,
        agentPid: found.pid,
        tmuxSession: session,
        window,
        ...(sock ? { sock } : {}),
      },
    },
  };
}

/**
 * Who the calling process is on the forum when it runs under an interactive
 * agent in a tmux pane (a `clawo msg` run by that agent's shell tool); undefined
 * otherwise, and under a one-shot agent run.
 */
export async function ttyIdentity(
  opts: { runner?: TtyRunner; env?: NodeJS.ProcessEnv; pid?: number; codexThread?: string } = {},
): Promise<TtyIdentity | undefined> {
  const runner = opts.runner ?? defaultTtyRunner;
  const env = opts.env ?? process.env;
  const table = await psTable(runner);
  // A Codex hook names its thread in its payload; a command a Codex agent runs has it in CODEX_THREAD_ID.
  const codexThread = opts.codexThread ?? env.CODEX_THREAD_ID?.trim();
  const codexTui = codexThread ? codexThreadTui(standingForumId(), codexThread) : undefined;
  const me = await myAgentAndPane(table, {
    pid: opts.pid,
    runner,
    ...(codexThread ? { codexThread } : {}),
    ...(codexTui !== undefined ? { codexTui } : {}),
  });
  if (!me) return undefined;
  const info = await paneInfo(me.pane, runner);
  if (!info) return undefined;
  // In a session group tmux may name any session of the group; the group's name is the one people use.
  const session = info.group || info.session;
  // A window tmux names after its running command (an agent's version, say) is known by its index.
  const window = info.autoRename ? info.windowIndex : info.windowName;
  let name = env.TA_NAME?.trim();
  if (!name) {
    name = session;
    const out =
      (await runner.tmux(['list-panes', '-s', '-t', `=${info.session}`, '-F', '#{window_id}\t#{pane_pid}'])) ?? '';
    const agentWindows = new Set<string>();
    for (const line of out.split('\n')) {
      const [wid, pid] = line.split('\t');
      if (wid && pid && /^\d+$/.test(pid.trim()) && agentOf(Number(pid.trim()), table, runner)) agentWindows.add(wid);
    }
    if (agentWindows.size > 1) name = `${session}:${window}`;
  }
  const sock = me.agent === 'claude' ? ccSocketOf(me.pid, runner) : undefined;
  return {
    name,
    record: {
      name,
      kind: 'tty',
      tty: {
        agent: me.agent,
        pane: me.pane,
        agentPid: me.pid,
        tmuxSession: session,
        window,
        ...(sock ? { sock } : {}),
      },
    },
    ...(me.viaCodexDaemon ? { viaCodexDaemon: true } : {}),
  };
}
