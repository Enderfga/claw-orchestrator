/**
 * `clawo msg` and `clawo hook`, as the agent that runs them: who it is on the standing forum, and
 * what it can do there.
 *
 * - A clawo session's engine process (its member variables name it) asks its session's endpoint,
 *   with the session's token: the session manager that runs it acts for it.
 * - An interactive agent in a tmux pane is known by its process and pane (adapters/tty.ts): it
 *   joins the forum the first time, and reads and writes the forum itself. What waits for it is
 *   shown at the top of each of its `clawo msg` commands. When no clawo process delivers to
 *   terminal agents, the command delivers what it sent itself, and leaves a detached
 *   `clawo msg deliver` for what could not go in yet.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pidAlive, readMembers, upsertMember } from '../kernel/forum/members.js';
import { pendingFor, recordDelivered, tryClaimSync } from '../kernel/forum/ledger.js';
import { forumLocation, viewOf } from '../kernel/forum/store.js';
import { paneMember, ttyIdentity } from './adapters/tty.js';
import { runHook, sessionClaimer, type HookClaimer, type HookEngine, type HookEvent } from './hooks.js';
import { Messaging, type MemberView, type MessageView } from './index.js';
import { clearPending, paneKey } from './markers.js';
import { ensureStandingForum, renderMessages, standingForumId } from './standing.js';

export interface SendArgs {
  to: string[];
  text: string;
  summary?: string;
  re?: string[];
}

/** The agent running a `clawo msg` command, and what it can do. */
export interface Caller {
  name: string;
  kind: 'session' | 'tty';
  send(a: SendArgs): Promise<{ id: string; delivered: string[]; queued: string[] }>;
  reply(id: string, text: string): Promise<{ id: string; delivered: string[]; queued: string[] }>;
  inbox(all: boolean): Promise<MessageView[]>;
  read(id: string): Promise<MessageView>;
  who(): Promise<MemberView[]>;
  /** What waits for it, handed over now (a terminal agent's pull); '' when none. */
  takeWaiting(): Promise<string>;
}

async function post(url: string, token: string, route: string, args: unknown): Promise<Record<string, unknown>> {
  const resp = await fetch(`${url}/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(args ?? {}),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }))) as Record<
    string,
    unknown
  >;
  if (!resp.ok || body.ok === false) throw new Error(String(body.error ?? `HTTP ${resp.status}`));
  return body;
}

function sessionCaller(env: NodeJS.ProcessEnv): Caller | undefined {
  const url = env.CLAWO_MEMBER_URL;
  const token = env.CLAWO_MEMBER_TOKEN;
  if (!url || !token) return undefined;
  const call = (route: string, args: unknown = {}) => post(url, token, route, args);
  const sent = (b: Record<string, unknown>) => ({
    id: String(b.id),
    delivered: (b.delivered as string[]) ?? [],
    queued: (b.queued as string[]) ?? [],
  });
  return {
    name: env.CLAWO_MEMBER_NAME ?? '(this session)',
    kind: 'session',
    send: async (a) => sent(await call('msg/send', a)),
    reply: async (id, text) => sent(await call('msg/reply', { id, text })),
    inbox: async (all) => (await call('msg/inbox', { all })).messages as MessageView[],
    read: async (id) => (await call('msg/read', { id })).message as MessageView,
    who: async () => (await call('msg/who')).members as MemberView[],
    // A session's messages come with its turns.
    takeWaiting: async () => '',
  };
}

/** Whether a live clawo process delivers to terminal agents (holds the delivery lease). */
function someoneDelivers(forumId: string): boolean {
  try {
    const file = path.join(forumLocation(forumId).store, 'deliverer.lease');
    const st = fs.statSync(file);
    const pid = Number(fs.readFileSync(file, 'utf8').trim());
    // This process's own session manager counts: its deliverer reaches them within a second.
    return pidAlive(pid) && Date.now() - st.mtimeMs < 15_000;
  } catch {
    return false;
  }
}

async function ttyCaller(): Promise<Caller | undefined> {
  const me = await ttyIdentity();
  if (!me) return undefined;
  const forumId = ensureStandingForum(standingForumId());
  // Already on record for this pane and agent (it joined before, or someone wrote to it first): that name.
  const known = Object.values(readMembers(forumId)).find(
    (m) => m.kind === 'tty' && m.tty?.pane === me.record.tty.pane && m.tty.agentPid === me.record.tty.agentPid,
  );
  let name = known?.name ?? me.name;
  const existing = known ? undefined : readMembers(forumId)[name];
  // A name a live clawo session holds is not taken over by an agent in a terminal.
  if (existing && existing.kind !== 'tty' && existing.host && pidAlive(existing.host.pid)) {
    name = `${name}~${paneKey(me.record.tty.pane)}`;
  }
  upsertMember(forumId, { ...me.record, name });
  const messaging = new Messaging({ forumId });

  const deliverNow = async (to: string[]): Promise<void> => {
    if (someoneDelivers(forumId)) return;
    const terminals = to.filter((n) => readMembers(forumId)[n]?.kind === 'tty');
    if (!terminals.length) return;
    messaging.startTtyDelivery();
    await messaging.deliverToTerminals(terminals);
    messaging.stopTtyDelivery();
    // Not all of it went in (an agent in a turn, a box in use): a deliverer stays for the rest.
    if (terminals.some((n) => pendingFor(forumId, n).pending.length > 0)) spawnDeliverer();
  };
  /** A member's name, or a tmux target whose pane runs an agent (put on the forum if it is not yet). */
  const resolve = async (n: string): Promise<string> => {
    const m = messaging.resolve(n);
    if (m) return m;
    const target = await paneMember(n).catch(() => undefined);
    if (target) {
      const onRecord = Object.values(readMembers(forumId)).find(
        (r) =>
          r.kind === 'tty' && r.tty?.pane === target.record.tty.pane && r.tty.agentPid === target.record.tty.agentPid,
      );
      if (onRecord) return onRecord.name;
      upsertMember(forumId, target.record);
      return target.name;
    }
    throw new Error(
      `nobody named '${n}' is on the forum, and no agent runs in a tmux target by that name (clawo msg who lists who is)`,
    );
  };
  const sendAs = async (input: Parameters<Messaging['send']>[0]) => {
    const r = messaging.send(input, { kick: false });
    await deliverNow(r.post.direct ?? []);
    const delivered: string[] = [];
    const queued: string[] = [];
    for (const n of r.post.direct ?? []) {
      (pendingFor(forumId, n).pending.some((p) => p.id === r.post.id) ? queued : delivered).push(n);
    }
    return { id: r.post.id, delivered, queued };
  };
  return {
    name,
    kind: 'tty',
    send: async (a) =>
      sendAs({
        from: name,
        to: await Promise.all(a.to.map(resolve)),
        text: a.text,
        ...(a.summary ? { summary: a.summary } : {}),
        ...(a.re?.length ? { re: a.re } : {}),
      }),
    reply: async (id, text) => {
      const asked = messaging.read(name, id);
      if (!asked || asked.from === name) throw new Error(`no message ${id} was sent to you`);
      return sendAs({ from: name, to: [asked.from], text, kind: 'reply', re: [id] });
    },
    inbox: async (all) => messaging.inbox(name, !all),
    read: async (id) => {
      const m = messaging.read(name, id);
      if (!m) throw new Error(`no message ${id} for you`);
      return m;
    },
    who: async () => messaging.who(),
    takeWaiting: async () => {
      const r = tryClaimSync(forumId, name, () => {
        const { pending } = pendingFor(forumId, name, { expireMs: messaging.expireMs });
        if (!pending.length) return '';
        const text = renderMessages(forumId, pending, 'cli');
        recordDelivered(
          forumId,
          name,
          pending.map((p) => p.id),
          'cli',
        );
        clearPending(forumId, paneKey(me.record.tty.pane));
        return text;
      });
      return r.ok ? r.value : '';
    },
  };
}

/** Who runs this command on the forum; undefined when it is no agent clawo knows. */
export async function resolveCaller(env: NodeJS.ProcessEnv = process.env): Promise<Caller | undefined> {
  return sessionCaller(env) ?? (env.CLAWO_HEADLESS ? undefined : await ttyCaller());
}

/** Leave a detached `clawo msg deliver` behind, for messages a terminal agent could not take yet. */
export function spawnDeliverer(): void {
  const cli = process.argv[1];
  if (!cli) return;
  const child = spawn(process.execPath, [cli, 'msg', 'deliver'], { detached: true, stdio: 'ignore' });
  child.unref();
}

/**
 * `clawo msg deliver`: hold the delivery lease and deliver to terminal agents until nothing has
 * waited for them for `idleMs` (another holder, `clawo serve` say, ends it at once).
 */
export async function runDeliverer(opts: { idleMs?: number; log?: (msg: string) => void } = {}): Promise<void> {
  const forumId = ensureStandingForum(standingForumId());
  const messaging = new Messaging({ forumId, ...(opts.log ? { logger: { warn: opts.log } } : {}) });
  messaging.startTtyDelivery();
  const idleMs = opts.idleMs ?? 5 * 60_000;
  let idleSince = Date.now();
  try {
    for (;;) {
      await new Promise((r) => setTimeout(r, 2_000));
      if (!messaging.deliversToTerminals) {
        if (someoneDelivers(forumId)) return;
        continue;
      }
      await messaging.deliverToTerminals();
      const waiting = Object.values(readMembers(forumId)).some(
        (m) => m.kind === 'tty' && pendingFor(forumId, m.name).pending.length > 0,
      );
      if (waiting) idleSince = Date.now();
      else if (Date.now() - idleSince > idleMs) return;
    }
  } finally {
    messaging.close();
  }
}

/** The claimer of an interactive agent's hook: its pane's member, handed over by the hook itself. */
async function ttyClaimer(engine: HookEngine): Promise<HookClaimer | undefined> {
  const me = await ttyIdentity();
  if (!me || me.record.tty.agent !== engine) return undefined;
  const forumId = standingForumId();
  const members = readMembers(forumId);
  // The member of this pane, whatever name it joined under.
  const member =
    Object.values(members).find((m) => m.kind === 'tty' && m.tty?.pane === me.record.tty.pane)?.name ??
    (members[me.name] ? me.name : undefined);
  if (!member) return undefined;
  return {
    async claim() {
      const r = tryClaimSync(forumId, member, () => {
        const { pending } = pendingFor(forumId, member, { expireMs: 6 * 3600_000 });
        if (!pending.length) {
          clearPending(forumId, paneKey(me.record.tty.pane));
          return undefined;
        }
        return { text: renderMessages(forumId, pending, 'cli'), ids: pending.map((p) => p.id) };
      });
      if (!r.ok || !r.value) return undefined;
      const { text, ids } = r.value;
      // Handed over as the hook prints it: recorded once the text is out.
      process.once('beforeExit', () => {
        recordDelivered(forumId, member, ids, 'hook');
        clearPending(forumId, paneKey(me.record.tty.pane));
      });
      return text;
    },
  };
}

/** `clawo hook <engine> <event>` with the payload on stdin; prints the engine's answer. */
export async function hookCommand(engine: HookEngine, event: HookEvent, payload: string): Promise<string> {
  const claimer =
    sessionClaimer() ?? (process.env.CLAWO_HEADLESS ? undefined : await ttyClaimer(engine).catch(() => undefined));
  return runHook(engine, event, payload, claimer);
}

/** A post id's message as `clawo msg read` prints it. */
export function formatMessage(m: MessageView): string {
  const head = `${m.id} from ${m.from} to ${m.to.join(', ')} at ${m.timestamp}${m.kind !== 'message' ? ` (${m.kind})` : ''}`;
  const re = m.re.length ? `\nre: ${m.re.join(' ')}` : '';
  return `${head}${re}${m.summary ? `\nsummary: ${m.summary}` : ''}\n\n${m.text}`;
}

/** Whether `id` names a post on the forum, for a clearer error. */
export function postExists(id: string): boolean {
  return viewOf(standingForumId()).posts.some((p) => p.id === id);
}
