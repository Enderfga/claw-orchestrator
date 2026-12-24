/**
 * Swarm: a coordinator session adds worker sessions, on any engines, that work
 * on one task and talk on one board (`swarm` on session_start).
 *
 * clawo drives it turn by turn, so no engine needs a swarm of its own: a post
 * naming a member is handed to it — mid-turn where its engine takes that, else
 * at its next turn, which clawo starts when the member is idle. Every member
 * acts by writing blocks in its reply, which any engine can write:
 *
 *   <swarm-post to="verifier,parser">…</swarm-post>      any member
 *   <swarm-sync/>                                          an author, in its worktree
 *   <swarm-add name="parser" engine="codex" workspace="worktree">brief</swarm-add>
 *     (also model, effort, read-only, and mode or command: each of the worker's turns as a mode or through a command)
 *   <swarm-kill name="parser"/>  <swarm-land name="parser"/>  <swarm-done>summary</swarm-done>
 *                                                          the coordinator
 *
 * This file holds the spec, the block grammar, what a member is handed each
 * turn, the charters and the state file; src/swarm-runtime.ts runs a swarm and
 * src/swarm-git.ts gives authors their worktrees and lands their branches.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { engineAllowed } from './delegation.js';
import { fallbackLabel, normalizeFallbackTarget, type FallbackTarget } from './failover.js';
import { resolveAlias } from './models.js';
import type { EffortLevel } from './types.js';
import {
  agentBlocks,
  blockRecipients as agentBlockRecipients,
  BlockRelay,
  fenceAgentText,
  withoutBlocks,
  type AgentBlock,
} from './kernel/forum/grammar.js';

// ─── Spec ───────────────────────────────────────────────────────────────────

/** `swarm` as a session takes it. */
export interface SwarmSpec {
  /** The engines a worker may run on (`"codex"`, `"codex:gpt-5.5"`, `"acp:<preset>"`); all, if absent. */
  engines?: string[];
  /** Workers at a time (default 4). */
  maxWorkers?: number;
  /** Turns of all members together, the coordinator's included, before the swarm ends (default 200). */
  maxTurns?: number;
  /** How long one turn of a member may run (default 30 minutes). */
  turnTimeoutMs?: number;
  /**
   * Nobody is there to answer: when every member is idle with nothing to read, the coordinator is
   * told once, and a swarm it then leaves as it is ends `stalled`. `clawo swarm` sets it.
   */
  unattended?: boolean;
}

export const DEFAULT_SWARM_WORKERS = 4;
export const MAX_SWARM_WORKERS = 16;
export const DEFAULT_SWARM_TURNS = 200;
export const MAX_SWARM_TURNS = 5_000;
export const DEFAULT_SWARM_TURN_TIMEOUT_MS = 30 * 60_000;
export const MAX_SWARM_TURN_TIMEOUT_MS = 6 * 60 * 60_000;
/** Posts two workers may trade without the coordinator in between before the next goes to the coordinator. */
export const SWARM_PAIR_LIMIT = 6;
/** Turns in a row that fail before a member is marked failing. */
export const SWARM_FAILURES_TO_FAIL = 2;
/** The longest body of one post handed to a member in a turn; the rest is read on the board. */
export const SWARM_POST_CHARS = 4_000;
/** The most text of posts handed to a member in one turn; older posts are named by id. */
export const SWARM_INBOX_CHARS = 20_000;

/** The coordinator's name on the board. */
export const COORDINATOR = 'coordinator';
/** Names no worker may take: the coordinator, the broadcast, and the forum's reserved authors. */
export const RESERVED_SWARM_NAMES = new Set([COORDINATOR, 'all', 'user', 'orchestrator']);

/** Read `swarm` as a caller gives it: `true`, or an object. Undefined for none. */
export function normalizeSwarm(raw: unknown): SwarmSpec | undefined {
  if (raw === undefined || raw === false || raw === null) return undefined;
  if (raw === true) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('swarm must be true or an object');
  const spec = raw as Record<string, unknown>;
  const keys = ['engines', 'maxWorkers', 'maxTurns', 'turnTimeoutMs', 'unattended'];
  const unknown = Object.keys(spec).filter((k) => !keys.includes(k));
  if (unknown.length) throw new Error(`swarm takes no ${unknown.join(', ')}`);
  const out: SwarmSpec = {};
  if (spec.engines !== undefined) {
    if (!Array.isArray(spec.engines) || !spec.engines.every((e) => typeof e === 'string' && e.trim())) {
      throw new Error('swarm.engines must be a list of engines');
    }
    out.engines = spec.engines.map((e) => (e as string).trim());
  }
  for (const [key, min, max] of [
    ['maxWorkers', 1, MAX_SWARM_WORKERS],
    ['maxTurns', 1, MAX_SWARM_TURNS],
    ['turnTimeoutMs', 10_000, MAX_SWARM_TURN_TIMEOUT_MS],
  ] as const) {
    const v = spec[key];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
      throw new Error(`swarm.${key} must be a whole number from ${min} to ${max}`);
    }
    out[key] = v;
  }
  if (spec.unattended !== undefined) {
    if (typeof spec.unattended !== 'boolean') throw new Error('swarm.unattended must be true or false');
    out.unattended = spec.unattended;
  }
  return out;
}

/** A worker's name, as the coordinator gives it: lowercase letters, digits and hyphens, not reserved. */
export function checkWorkerName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) {
    throw new Error(`a worker's name is 1-32 lowercase letters, digits and hyphens, starting with a letter`);
  }
  if (RESERVED_SWARM_NAMES.has(name)) throw new Error(`"${name}" is reserved`);
  return name;
}

/** The session a worker runs as. */
export function workerSessionName(coordinator: string, worker: string): string {
  return `${coordinator}-${worker}`;
}

/** An engine a `swarm-add` names: `"codex"`, `"codex:gpt-5.5"`, `"acp:<preset>"`, as a fallback engine is read. */
export function workerTarget(raw: string): FallbackTarget {
  try {
    return normalizeFallbackTarget(raw);
  } catch (err) {
    throw new Error((err as Error).message.replace(/a fallback engine/g, 'an engine'));
  }
}

/** The engine a conversation belongs to, with the preset or agent that keeps it: `codex`, `acp:kimi`. */
export function engineLabel(t: FallbackTarget): string {
  return fallbackLabel({ ...t, model: undefined });
}

/** The same, for the engine a worker is started on. */
export function memberEngineLabel(m: SwarmMember): string {
  return m.target ? engineLabel(workerTarget(m.target)) : m.engine;
}

/**
 * Whether `swarm.engines` lets a worker run as the coordinator itself does. Models are compared by
 * their ids: the coordinator's is resolved, and the list may name an alias. A preset or agent is
 * compared as it is named: the `grok` preset is no model alias.
 */
export function ownEngineAllowed(own: FallbackTarget, engines: string[] | undefined): boolean {
  if (own.acpAgent ?? own.customEngine ?? own.a2aAgent) return engineAllowed(own, engines);
  const byId = engines?.map((e) => {
    const at = e.indexOf(':');
    return at < 0 ? e : `${e.slice(0, at)}:${resolveAlias(e.slice(at + 1).trim())}`;
  });
  return engineAllowed(own.model ? { ...own, model: resolveAlias(own.model) } : own, byId);
}

// ─── Blocks ─────────────────────────────────────────────────────────────────

export type SwarmBlockKind = 'post' | 'add' | 'kill' | 'land' | 'sync' | 'done';
export const SWARM_BLOCK_KINDS: readonly SwarmBlockKind[] = ['post', 'add', 'kill', 'land', 'sync', 'done'];
/** The blocks only the coordinator may write. */
export const COORDINATOR_BLOCKS: ReadonlySet<SwarmBlockKind> = new Set(['add', 'kill', 'land', 'done']);

/** A block a member wrote in its reply. */
export interface SwarmBlock {
  kind: SwarmBlockKind;
  attrs: Record<string, string>;
  body: string;
  /** Where it starts and ends in the text it was read from. */
  start: number;
  end: number;
}

const SWARM_TAGS = SWARM_BLOCK_KINDS.map((k) => `swarm-${k}`);

function asSwarmBlock(b: AgentBlock): SwarmBlock {
  return {
    kind: b.tag.slice('swarm-'.length) as SwarmBlockKind,
    attrs: b.attrs,
    body: b.body,
    start: b.start,
    end: b.end,
  };
}

/**
 * The swarm blocks in a reply, read as every agent block is (grammar.ts): at the
 * start of a line, outside a fenced code block, closed or self-closing. A block an
 * agent shows as an example, quotes from a post or prints in code is not one.
 */
export function swarmBlocks(text: string): SwarmBlock[] {
  return agentBlocks(text, SWARM_TAGS).map(asSwarmBlock);
}

/** The reply with its swarm blocks taken out: what the member said to whoever reads the turn. */
export function withoutSwarmBlocks(text: string, blocks: SwarmBlock[] = swarmBlocks(text)): string {
  return withoutBlocks(
    text,
    blocks.map((b) => ({ tag: `swarm-${b.kind}`, ...b })),
  );
}

/**
 * A reply still being written, up to its first action: a post after it may be for a worker the
 * action adds, and one inside it, closed or not yet, is part of the action (a brief's example).
 */
export function aheadOfActions(text: string): string {
  const first = agentBlocks(text, SWARM_TAGS, { unclosed: true }).find((b) => b.tag !== 'swarm-post');
  return first ? text.slice(0, first.start) : text;
}

/** The recipients a post block names: `to="a, b"`, each a name, `all` or `coordinator`. */
export function blockRecipients(block: SwarmBlock): string[] {
  return agentBlockRecipients({ tag: `swarm-${block.kind}`, ...block }, { lowercase: true });
}

/**
 * `<swarm-post>` blocks as a reply streams in, each posted once: `take` is given
 * the reply so far and answers the complete post blocks it has not seen.
 */
export class SwarmPostRelay {
  private readonly relay = new BlockRelay(['swarm-post']);

  take(text: string): SwarmBlock[] {
    return this.relay.take(text).map(asSwarmBlock);
  }

  /** Whether this post block was taken already, so the turn's end does not post it again. */
  has(b: SwarmBlock): boolean {
    return this.relay.has({ tag: `swarm-${b.kind}`, ...b });
  }
}

/** Text a member is handed (a post, the roster), fenced as every agent's is: see `fenceAgentText`. */
export const fenceSwarmText = fenceAgentText;

// ─── What a member is handed ────────────────────────────────────────────────

/** A post as a member is handed it. */
export interface SwarmInboxPost {
  id: string;
  from: string;
  to: string[];
  body: string;
}

/**
 * The posts a member is handed in a turn, newest kept whole first: each body
 * up to `SWARM_POST_CHARS`, all of them up to `SWARM_INBOX_CHARS`; the older
 * ones that do not fit are named by id, to be read on the board.
 */
export function renderSwarmInbox(swarmId: string, member: string, posts: SwarmInboxPost[], roster: string): string {
  const shown: string[] = [];
  const older: string[] = [];
  let used = 0;
  for (let i = posts.length - 1; i >= 0; i--) {
    const p = posts[i];
    let body = fenceSwarmText(p.body.trim());
    if (body.length > SWARM_POST_CHARS) body = `${body.slice(0, SWARM_POST_CHARS)}\n[… cut; read ${p.id} on the board]`;
    const to = p.to.length ? p.to.join(', ') : 'nobody';
    const text = `${p.id} ${p.from} → ${to}\n${body}`;
    if (used + text.length > SWARM_INBOX_CHARS && shown.length) {
      older.unshift(p.id);
      continue;
    }
    used += text.length;
    shown.unshift(text);
  }
  const olderLine = older.length ? `\n\nEarlier posts for you, not shown: ${older.join(', ')}.` : '';
  return (
    `<swarm-board swarm="${swarmId}" you="${member}">\n${shown.join('\n\n') || '(no new posts)'}${olderLine}\n` +
    `</swarm-board>\n${roster}`
  );
}

/** A member as the roster shows it. */
export interface SwarmRosterEntry {
  name: string;
  engine: string;
  model?: string;
  state: string;
  where: string;
  branch?: string;
  readOnly?: boolean;
  /** Each of its turns runs as this mode (`mode="boost"`). */
  mode?: string;
  /** Each of its turns goes through this engine command (`command="/boost"`). */
  command?: string;
}

export function renderSwarmRoster(members: SwarmRosterEntry[]): string {
  const lines = members.map((m) => {
    const model = m.model ? ` (${m.model})` : '';
    const branch = m.branch ? `, branch ${m.branch}` : '';
    const ro = m.readOnly ? ', read-only' : '';
    // A worker whose turns run as a mode or through a command takes longer and costs more: the coordinator sees which.
    const runs = m.mode ? `, each turn as mode ${m.mode}` : m.command ? `, each turn through ${m.command}` : '';
    return `- ${m.name}: ${m.engine}${model}, ${m.state}, in ${m.where}${branch}${ro}${runs}`;
  });
  return `<swarm-roster>\n${fenceSwarmText(lines.join('\n'))}\n</swarm-roster>`;
}

// ─── Charters ───────────────────────────────────────────────────────────────

/**
 * What the coordinator is told when the swarm starts (its first turn's system prompt).
 * `ownAllowed`: a worker may run on the coordinator's engine and model (`ownEngineAllowed`).
 */
export function coordinatorCharter(spec: SwarmSpec, ownAllowed = true): string {
  const engines = spec.engines?.length ? spec.engines.join(', ') : 'any engine clawo runs';
  const maxWorkers = spec.maxWorkers ?? DEFAULT_SWARM_WORKERS;
  return `You coordinate a swarm. The user talks to you; you add workers — other agents, each in a
conversation of its own, on ${engines} — hand them the work, judge what comes back, and report to the user.
You are "coordinator" on the swarm's board; the workers post to you and to each other there.

You act by writing blocks in your reply, each starting at the start of a line (not in a code block):

<swarm-add name="parser" engine="codex" workspace="worktree">
What it owns, what it must not touch, what it needs to know, and what done looks like.
</swarm-add>
  Adds a worker and gives it its brief, which is posted on the board as yours and is all it knows.
  engine: "codex", "codex:<model>", "claude:opus", "agy", "grok", "cursor", "opencode", "acp:<preset>";
  ${
    ownAllowed
      ? 'left out, it runs on your engine and model. Use other engines when the user asks for them.'
      : `engine= is required: this swarm's workers run only on ${engines}, not on your engine and model.`
  }
  workspace: "worktree" (its own git worktree and branch, from your HEAD: for anyone who edits),
  "inherit" (your directory; read-only unless read-only="false"), or a worker's name (that worker's
  worktree: for a verifier of its work). read-only="true" makes any worker read-only.
  model="<id>" and effort="low|medium|high|xhigh|max" set its model and reasoning effort.
  mode="boost" (or teamwork, best-of-n, deep-research, review, workflow; "boost@agy" names where it runs)
  runs each of its turns as that multi-agent mode, on its engine or another's; command="/name" runs each
  turn through that engine command of its engine. One or the other; such a turn takes longer and costs more.
<swarm-post to="parser,verifier">text</swarm-post>
  Posts on the board. to= names who it is for (a name, "all"); only they are woken.
<swarm-land name="parser"/>
  Merges the worker's branch into your directory. On a conflict clawo merges your HEAD into its branch
  instead and the worker resolves it; land again then.
<swarm-kill name="parser"/>
  Stops a worker for good; its branch is kept.
<swarm-done>summary</swarm-done>
  Ends the swarm: every worker stops. Land what you want kept first.

How to run it:
- Split the task into pieces that do not touch the same files, one worker per piece; at most ${maxWorkers}
  workers at a time. Give a verifier (read-only, workspace="<author>") to every two to four authors: it
  reports problems to the author by name and never fixes them itself.
- Do not do the work yourself. Keep your turns short: brief, judge, reply, and end the turn.
- Your blocks are how you act, and they are not edits: write them also when your session may only read. Nobody
  approves a plan or switches a mode for you, so do not wait for that: add the workers and go on.
- Workers answer when their turn ends; you are woken when a post names you. Each of your turns starts with
  the posts for you in <swarm-board> and who is where in <swarm-roster>. Refer to posts by id (p00012).
- Tell workers to post "[done] <summary>" to you when their piece is finished, and to name the next peer
  (an author its verifier) rather than you when the work goes on between them.
- When the work is done and landed, write <swarm-done>.`;
}

/** What a worker is told when it is added (its first turn's system prompt). */
export function workerCharter(name: string, where: string, readOnly: boolean): string {
  return `You are "${name}", a worker in a swarm. A coordinator gave you a piece of a larger task; other
workers have other pieces. You work ${readOnly ? 'read-only ' : ''}in ${where}.

Each of your turns starts with the posts for you in <swarm-board> and who is where in <swarm-roster>.
Do your piece, then end your turn. What you write is posted to the coordinator unless you post instead,
with a block at the start of a line (not in a code block):

<swarm-post to="coordinator">[done] what you did, and how it was checked</swarm-post>
<swarm-post to="verifier">please check …</swarm-post>

to= names who it is for: "coordinator", a worker's name, or "all". Only they are woken, so name the one
who acts next. Refer to posts by id (p00012). Do not edit files another worker owns.${
    readOnly
      ? ''
      : `
Commit your work in your worktree as you go where you can run git; what you leave uncommitted is committed
for you when your work is landed or the swarm ends. <swarm-sync/> merges the coordinator's latest work into your
branch; on a conflict you are told which files to fix.`
  }`;
}

// ─── State ──────────────────────────────────────────────────────────────────

export type SwarmRunState = 'running' | 'waiting' | 'done' | 'stalled' | 'failed' | 'budget' | 'stopped';
export const SWARM_ENDED: ReadonlySet<SwarmRunState> = new Set(['done', 'stalled', 'failed', 'budget', 'stopped']);

export type SwarmMemberState = 'idle' | 'working' | 'asleep' | 'failing' | 'limited' | 'killed';

/** Where a worker works. */
export interface SwarmWorkspace {
  kind: 'inherit' | 'worktree' | 'author';
  /** The directory it works in. */
  cwd: string;
  /** For `worktree`: the repository, the worktree, its branch and the commit it started from. */
  repo?: string;
  worktree?: string;
  branch?: string;
  baseSha?: string;
  /** For `author`: whose worktree. */
  author?: string;
}

export interface SwarmMember {
  /** Its board name. */
  name: string;
  /** The session it runs as. */
  session: string;
  engine: string;
  model?: string;
  /** The engine as the coordinator named it (`"codex:gpt-5.5"`), to start it again. */
  target?: string;
  /** Its reasoning effort (`effort=`). */
  effort?: EffortLevel;
  /** Each of its turns runs as this mode (`mode="boost"`, `"review@clawo"`). */
  mode?: string;
  /** Each of its turns goes through this engine command (`command="/boost"`). */
  command?: string;
  workspace: SwarmWorkspace;
  readOnly: boolean;
  state: SwarmMemberState;
  /** The conversation it continues when started again. */
  resumeId?: string;
  /** The engine that conversation is on (`engineLabel`): one started on another begins a new one. */
  resumeOn?: string;
  turns: number;
  /** Failed turns in a row. */
  errors: number;
  lastError?: string;
  /** The board's last post when it was marked failing: a post from the coordinator after it tries again. */
  failedAt?: string;
  limitedUntil?: string;
  /** Commits of its branch merged into the coordinator's directory. */
  landed: string[];
  /** It was told its brief: the first turn carries it. */
  briefed: boolean;
  addedAt: string;
}

export interface SwarmState {
  id: string;
  /** The coordinator's session. */
  coordinator: string;
  board: string;
  /** The coordinator's directory, and the branch it was on when the swarm started. */
  cwd: string;
  branch?: string;
  spec: SwarmSpec;
  state: SwarmRunState;
  summary?: string;
  reason?: string;
  turns: number;
  /** What workers that stopped spent, theirs included. */
  retiredUsd: number;
  /** Posts two workers traded since the coordinator last posted to either, by pair. */
  pairs: Record<string, number>;
  /** A stall was posted and not answered. */
  stallPosted?: boolean;
  /** Interrupted: no turn is started until the user sends to the coordinator. */
  paused?: boolean;
  members: Record<string, SwarmMember>;
  createdAt: string;
  endedAt?: string;
}

export function newSwarmId(): string {
  return `sw-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

export function swarmBoardId(id: string): string {
  return `fm-swarm-${id}`;
}

/** Where swarms are kept: `~/.claw-orchestrator/swarms`, read when called (a test's HOME counts). */
export function swarmsDir(): string {
  return process.env.CLAWO_SWARMS_DIR || path.join(os.homedir(), '.claw-orchestrator', 'swarms');
}

export function saveSwarm(state: SwarmState): void {
  const dir = swarmsDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${state.id}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file);
}

export function loadSwarm(id: string): SwarmState | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(swarmsDir(), `${id}.json`), 'utf8')) as SwarmState;
  } catch {
    return undefined;
  }
}

/** The swarm a coordinator session leads that has not ended, the latest one. */
export function openSwarmOf(coordinator: string): SwarmState | undefined {
  let best: SwarmState | undefined;
  let names: string[];
  try {
    names = fs.readdirSync(swarmsDir()).filter((f) => f.endsWith('.json'));
  } catch {
    return undefined;
  }
  for (const f of names) {
    const s = loadSwarm(f.slice(0, -'.json'.length));
    if (!s || s.coordinator !== coordinator || SWARM_ENDED.has(s.state)) continue;
    if (!best || s.createdAt > best.createdAt) best = s;
  }
  return best;
}

/** The swarms a coordinator session has led, latest first. */
export function swarmsOf(coordinator: string): SwarmState[] {
  let names: string[];
  try {
    names = fs.readdirSync(swarmsDir()).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  return names
    .map((f) => loadSwarm(f.slice(0, -'.json'.length)))
    .filter((s): s is SwarmState => !!s && s.coordinator === coordinator)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** The key two workers' traded posts are counted under. */
export function pairKey(a: string, b: string): string {
  return [a, b].sort().join('|');
}
