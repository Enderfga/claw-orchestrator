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
import { holdClaim, pendingFor, recordDelivered, tryClaimSync } from '../kernel/forum/ledger.js';
import { forumLocation, viewOf } from '../kernel/forum/store.js';
import { isReservedForumName } from '../kernel/forum/types.js';
import { paneMember, ttyIdentity } from './adapters/tty.js';
import { codexDaemonOf, psTable } from './tty.js';
import { runHook, sessionClaimer, type HookClaimer, type HookEngine, type HookEvent } from './hooks.js';
import { Messaging, type MemberView, type MessageView } from './index.js';
import { noteAgyChannel } from './adapters/native.js';
import { peerStore } from './peers.js';
import { clearBusy, clearPending, codexThreadPath, markBusy, paneKey } from './markers.js';
import { ensureStandingForum, renderMessages, standingForumId } from './standing.js';

export interface SendArgs {
  to: string[];
  text: string;
  summary?: string;
  re?: string[];
}

/** The agent running a `clawo msg` command, and what it can do. */
/** What a send did: handed to, waits for, and (a peer's member that said no) refused by, with why. */
export interface Sent {
  id: string;
  delivered: string[];
  queued: string[];
  refused?: Array<{ to: string; reason: string }>;
}

export interface Caller {
  name: string;
  kind: 'session' | 'tty' | 'script';
  send(a: SendArgs): Promise<Sent>;
  reply(id: string, text: string): Promise<Sent>;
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

/**
 * A session's call that never reached clawo: its shell is in a sandbox that cuts the network (Codex's, Claude
 * Code's `workspace-write`), or clawo is gone. The agent is told the channel that works from its turn: a
 * `<new-forum-post>` block in its reply, which clawo posts for it.
 */
function unreachable(err: Error, block: string): Error {
  return new Error(
    `could not reach clawo from this shell (${err.message}): a sandbox that cuts the network stops \`clawo msg\` ` +
      `here. Write the message in your reply instead, as a block clawo posts for you: ${block}`,
    { cause: err },
  );
}

function sessionCaller(env: NodeJS.ProcessEnv): Caller | undefined {
  const url = env.CLAWO_MEMBER_URL;
  const token = env.CLAWO_MEMBER_TOKEN;
  if (!url || !token) return undefined;
  const call = async (route: string, args: unknown = {}) => {
    try {
      return await post(url, token, route, args);
    } catch (err) {
      // A refusal comes back from clawo; only a call that got no answer at all is the network.
      if (!(err instanceof TypeError)) throw err;
      const a = (args ?? {}) as { to?: string[]; id?: string };
      const block =
        route === 'msg/reply' && a.id
          ? `<new-forum-post re="${a.id}">your answer</new-forum-post>`
          : `<new-forum-post to="${a.to?.length ? a.to.join(',') : 'name'}">text</new-forum-post>`;
      throw unreachable(err, block);
    }
  };
  const sent = (b: Record<string, unknown>): Sent => ({
    id: String(b.id),
    delivered: (b.delivered as string[]) ?? [],
    queued: (b.queued as string[]) ?? [],
    ...(Array.isArray(b.refused) && b.refused.length ? { refused: b.refused as Sent['refused'] } : {}),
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

/**
 * Sending on the standing forum from a command that is not a clawo process: recipients by name or
 * tmux target, and delivery to terminal agents by the command itself when no clawo process
 * delivers to them.
 */
function forumSender(forumId: string, messaging: Messaging) {
  const deliverNow = async (to: string[]): Promise<void> => {
    if (someoneDelivers(forumId)) return;
    // A message to a peer's member is followed until it is answered: a deliverer that stays does it.
    if (to.some((n) => messaging.peers.isOutboundMember(n))) spawnDeliverer();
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
  const sendAs = async (input: Parameters<Messaging['send']>[0]): Promise<Sent> => {
    const r = messaging.send(input, { kick: false });
    await deliverNow(r.post.direct ?? []);
    return { id: r.post.id, ...messaging.outcome(r.post, r.post.direct ?? []) };
  };
  return { resolve, sendAs };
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
  // A name that starts with a peer's (`henry.x`) belongs to that peer's agents.
  if (peerStore().collides(name)) name = `${name.replace(/\./g, '-')}~${paneKey(me.record.tty.pane)}`;
  upsertMember(forumId, { ...me.record, name });
  // A command agy runs for its model carries its language server's channel: written down for the pane.
  if (me.record.tty.agent === 'agy') noteAgyChannel(forumId, me.record.tty.pane, me.record.tty.agentPid, process.env);
  const messaging = new Messaging({ forumId });
  const { resolve, sendAs } = forumSender(forumId, messaging);
  return {
    name,
    kind: 'tty',
    send: async (a) => {
      const to = await Promise.all(a.to.map(resolve));
      return sendAs({
        from: name,
        to,
        text: a.text,
        // An answer to a message its recipient sent is a reply, as `clawo msg reply` sends it.
        kind: messaging.answerKind(name, to, a.re),
        ...(a.summary ? { summary: a.summary } : {}),
        ...(a.re?.length ? { re: a.re } : {}),
      });
    },
    reply: async (id, text) => {
      const asked = messaging.read(name, id);
      if (!asked || asked.from === name) throw new Error(`no message ${id} was sent to you`);
      if (asked.script) throw new Error(`${id} came from a script (${asked.from}); it takes no answer`);
      return sendAs({ from: name, to: [asked.from], text, kind: 'reply', re: [id] });
    },
    inbox: async (all) => messaging.inbox(name, !all),
    read: async (id) => {
      const m = messaging.read(name, id);
      if (!m) throw new Error(`no message ${id} for you`);
      return m;
    },
    who: () => messaging.whoNow(),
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

/** A script's label: what `clawo msg send --as` takes from a command no agent runs. */
const SCRIPT_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * A script that sends a message (a monitor, a cron job): run by no agent, it names itself with
 * `--as <label>`. Its messages reach their recipients like an agent's, marked as a script's, and
 * take no answer; it can only send. A label a member of the forum goes by is refused, and so is a
 * process clawo started for an engine (`CLAWO_HEADLESS`), which speaks as its session or not at all.
 */
export function scriptCaller(label: string, env: NodeJS.ProcessEnv = process.env): Caller {
  if (env.CLAWO_HEADLESS) {
    throw new Error('--as is for a script; this process belongs to an engine clawo started');
  }
  if (!SCRIPT_LABEL.test(label)) {
    throw new Error(`--as ${JSON.stringify(label)}: a script's name is letters, digits, '.', '_' or '-' (at most 64)`);
  }
  const forumId = ensureStandingForum(standingForumId());
  if (readMembers(forumId)[label] || isReservedForumName(label) || peerStore().collides(label)) {
    throw new Error(`--as ${label}: that is a member's name on the forum; a script names itself otherwise`);
  }
  const messaging = new Messaging({ forumId });
  const { resolve, sendAs } = forumSender(forumId, messaging);
  const onlySends = async (): Promise<never> => {
    throw new Error('a script can only send (clawo msg send --as <label>)');
  };
  return {
    name: label,
    kind: 'script',
    send: async (a) => {
      const to = await Promise.all(a.to.map(resolve));
      // A peer's agent would be asked to answer someone who cannot read it.
      const peer = to.find((n) => messaging.peers.isOutboundMember(n));
      if (peer) throw new Error(`--as: a script cannot message ${peer}, another person's agent; it takes no answer`);
      return sendAs({ from: label, to, text: a.text, script: true, ...(a.summary ? { summary: a.summary } : {}) });
    },
    reply: onlySends,
    inbox: onlySends,
    read: onlySends,
    who: onlySends,
    takeWaiting: async () => '',
  };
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
      // A peer's answer still awaited keeps this deliverer, as a message still waiting does.
      const following = await messaging.deliverToPeers();
      const waiting =
        following ||
        Object.values(readMembers(forumId)).some(
          (m) => m.kind === 'tty' && pendingFor(forumId, m.name).pending.length > 0,
        );
      if (waiting) idleSince = Date.now();
      else if (Date.now() - idleSince > idleMs) return;
    }
  } finally {
    messaging.close();
  }
}

/** The thread a Codex hook's payload names (`session_id`). */
function codexThreadOf(payload: string): string | undefined {
  try {
    const id = (JSON.parse(payload || '{}') as { session_id?: unknown }).session_id;
    return typeof id === 'string' && id ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the shim cannot do for a hook the Codex daemon ran: its TMUX_PANE is the pane of the TUI that
 * started the daemon. Here the TUI is known (or known to be unknown): the busy marker goes on its pane,
 * and the shim is told which pane the thread is for, so its next events need no Node.
 */
async function noteCodexDaemonHook(
  forumId: string,
  thread: string,
  event: HookEvent,
  me: Awaited<ReturnType<typeof ttyIdentity>>,
): Promise<void> {
  const file = codexThreadPath(forumId, thread);
  if (!file) return;
  let line: string;
  if (me?.viaCodexDaemon) {
    line = `${me.record.tty.pane} ${me.record.tty.agentPid}`;
    if (event === 'stop') clearBusy(forumId, me.record.tty.pane);
    else markBusy(forumId, me.record.tty.pane);
  } else if (!me && codexDaemonOf(process.pid, await psTable()) !== undefined) {
    line = '-';
  } else return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${line}\n`);
}

/** The claimer of an interactive agent's hook: its pane's member, handed over by the hook itself. */
async function ttyClaimer(engine: HookEngine, event: HookEvent, payload: string): Promise<HookClaimer | undefined> {
  const forumId = standingForumId();
  const thread = engine === 'codex' ? codexThreadOf(payload) : undefined;
  const me = await ttyIdentity(thread ? { codexThread: thread } : {});
  if (thread) await noteCodexDaemonHook(forumId, thread, event, me).catch(() => undefined);
  if (!me || me.record.tty.agent !== engine) return undefined;
  const members = readMembers(forumId);
  const { pane, agentPid } = me.record.tty;
  // This agent, whatever name it joined under; else one that is gone and had its name (or the names `ttyCaller`
  // gives where that one is taken): the same agent, restarted. Another agent that was in the pane is not it.
  const names = [me.name, `${me.name}~${paneKey(pane)}`, `${me.name.replace(/\./g, '-')}~${paneKey(pane)}`];
  const member =
    Object.values(members).find((m) => m.kind === 'tty' && m.tty?.pane === pane && m.tty.agentPid === agentPid)?.name ??
    names.find((n) => members[n]?.kind === 'tty' && !pidAlive(members[n].tty?.agentPid));
  if (!member) return undefined;
  return {
    async claim() {
      const release = holdClaim(forumId, member);
      if (!release) return undefined;
      let text: string | undefined;
      try {
        const { pending } = pendingFor(forumId, member, { expireMs: 6 * 3600_000 });
        if (!pending.length) {
          clearPending(forumId, paneKey(me.record.tty.pane));
          return undefined;
        }
        text = renderMessages(forumId, pending, 'cli');
        // Handed over as the hook prints it: recorded once the text is out, and claimed until then, so no
        // deliverer finds the messages still pending in between.
        process.once('beforeExit', () => {
          try {
            recordDelivered(
              forumId,
              member,
              pending.map((p) => p.id),
              'hook',
            );
            clearPending(forumId, paneKey(me.record.tty.pane));
          } finally {
            release();
          }
        });
        return text;
      } finally {
        if (text === undefined) release();
      }
    },
  };
}

/** `clawo hook <engine> <event>` with the payload on stdin; prints the engine's answer. */
export async function hookCommand(engine: HookEngine, event: HookEvent, payload: string): Promise<string> {
  const claimer =
    sessionClaimer() ??
    (process.env.CLAWO_HEADLESS ? undefined : await ttyClaimer(engine, event, payload).catch(() => undefined));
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
