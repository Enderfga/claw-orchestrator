/**
 * Native channels into an interactive Codex or agy in a tmux pane: a message
 * goes into the agent's own conversation through the engine's interface, as
 * Claude Code's message socket takes one, and the pane's input box is never
 * touched.
 *
 * - Codex (0.176+): every TUI is a client of one local app-server daemon,
 *   which listens on a unix socket (WebSocket, JSON-RPC). Another client may
 *   start a turn on the TUI's thread (`turn/start`) or steer the one running
 *   (`turn/steer`); the TUI shows both (measured on 0.177.3). The thread is
 *   the one clawo's hook found the pane in (`codex-threads/`), else the one
 *   the TUI was started on (`codex resume <thread>`).
 * - agy: the commands agy runs for its model are given its language server's
 *   address, a CSRF token and the conversation (`ANTIGRAVITY_*`); its hooks
 *   and other children are not. So `clawo msg`, run by the agent as such a
 *   command (to answer, send or read), writes them down for its pane
 *   (`agy-channels/`, 0600), and the hook shim keeps the conversation the pane
 *   is on beside it, so a channel to a conversation left with `/new` is not
 *   used. agy's own `agy agentapi send-message` then hands the conversation a
 *   message, which starts a turn of an idle agent or reaches one in a turn
 *   (measured on 1.5.29). agy shows the answer, not the message.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { exec } from '../../kernel/exec.js';
import { forumLocation } from '../../kernel/forum/store.js';
import { paneKey } from '../markers.js';
import {
  agentNameOf,
  defaultTtyRunner,
  isCodexDaemon,
  parseUnixSockets,
  psTable,
  type PsTable,
  type TtyRunner,
} from '../tty.js';

const RPC_TIMEOUT_MS = 8_000;
const AGENTAPI_TIMEOUT_MS = 30_000;

// ─── A JSON-RPC client over a WebSocket on a unix socket ───────────────────

/** A request the app-server was given and never answered: it may have done it. */
class Unanswered extends Error {}

interface RpcClient {
  request(method: string, params: unknown): Promise<unknown>;
  /** Start the time limit over. */
  renew(): void;
  notify(method: string, params?: unknown): void;
  close(): void;
}

/** Open a WebSocket on `socketPath` and speak JSON-RPC over its text frames. */
function openRpc(socketPath: string, timeoutMs = RPC_TIMEOUT_MS): Promise<RpcClient> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    const key = crypto.randomBytes(16).toString('base64');
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; written: boolean }>();
    let buf = Buffer.alloc(0);
    let open = false;
    let nextId = 0;
    let dead: Error | undefined;
    const fail = (err: Error): void => {
      dead ??= err;
      for (const p of pending.values()) p.reject(p.written ? new Unanswered(err.message) : err);
      pending.clear();
      if (!open) reject(err);
      sock.destroy();
    };
    const timer = setTimeout(() => fail(new Error('the app-server did not answer in time')), timeoutMs);
    timer.unref();
    const frame = (text: string, written?: () => void): void => {
      const data = Buffer.from(text);
      const mask = crypto.randomBytes(4);
      let header: Buffer;
      if (data.length < 126) header = Buffer.from([0x81, 0x80 | data.length]);
      else if (data.length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(data.length, 2);
      } else {
        header = Buffer.alloc(10);
        header[0] = 0x81;
        header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(data.length), 2);
      }
      const masked = Buffer.alloc(data.length);
      for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i % 4];
      sock.write(Buffer.concat([header, mask, masked]), (err) => {
        if (!err) written?.();
      });
    };
    const client: RpcClient = {
      request: (method, params) =>
        new Promise((res, rej) => {
          if (dead) return rej(dead);
          const id = ++nextId;
          const p = { resolve: res, reject: rej, written: false };
          pending.set(id, p);
          frame(JSON.stringify({ jsonrpc: '2.0', id, method, params }), () => (p.written = true));
        }),
      renew: () => void timer.refresh(),
      notify: (method, params) => frame(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })),
      close: () => {
        clearTimeout(timer);
        sock.destroy();
      },
    };
    sock.on('connect', () =>
      sock.write(
        `GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      ),
    );
    sock.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!open) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = buf.subarray(0, end).toString();
        buf = buf.subarray(end + 4);
        if (!/^HTTP\/1\.1 101/.test(head)) return fail(new Error(`no WebSocket: ${head.split('\r\n')[0]}`));
        open = true;
        resolve(client);
      }
      for (;;) {
        if (buf.length < 2) return;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) return;
        const op = buf[0] & 0x0f;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (op === 0x8) return fail(new Error('the app-server closed the connection'));
        if (op !== 0x1) continue;
        let msg: { id?: number; result?: unknown; error?: { message?: string } };
        try {
          msg = JSON.parse(payload.toString()) as typeof msg;
        } catch {
          continue;
        }
        if (typeof msg.id !== 'number') continue;
        const p = pending.get(msg.id);
        if (!p) continue;
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message ?? 'app-server error'));
        else p.resolve(msg.result);
      }
    });
    sock.on('error', (err) => fail(err));
    sock.on('close', () => fail(new Error('the app-server connection closed')));
  });
}

// ─── Codex ──────────────────────────────────────────────────────────────────

/** The unix socket of the Codex app-server daemon a TUI is a client of; undefined when it runs none. */
export async function codexDaemonSocketOf(
  tuiPid: number,
  runner: TtyRunner = defaultTtyRunner,
  table?: PsTable,
): Promise<string | undefined> {
  const t = table ?? (await psTable(runner));
  const daemons = [...t.entries()]
    .filter(([, e]) => agentNameOf(e) === 'codex' && isCodexDaemon(e.args) && e.args.includes('--managed-daemon'))
    .map(([pid]) => pid);
  if (!daemons.length) return undefined;
  const pids = [tuiPid, ...daemons];
  const socks = parseUnixSockets(
    await (runner.unixSockets ? runner.unixSockets(pids) : defaultTtyRunner.unixSockets!(pids)),
  );
  const peers = new Set(socks.filter((s) => s.pid === tuiPid).map((s) => s.name));
  for (const daemon of daemons) {
    const bound = socks.filter((s) => s.pid === daemon && s.name.startsWith('/'));
    if (bound.some((s) => peers.has(`->${s.addr}`))) return bound[0].name;
  }
  return undefined;
}

/**
 * The threads a Codex TUI in `pane` may be on, newest first: those clawo's hook found the pane in
 * (`codex-threads/<thread>` = `<pane> <pid>`), then the one it was started on (`codex resume <id>`).
 */
export function codexThreadsOfPane(forumId: string, pane: string, tuiPid: number, tuiArgs: string): string[] {
  const dir = path.join(forumLocation(forumId).store, 'codex-threads');
  const found: Array<{ thread: string; at: number }> = [];
  try {
    for (const thread of fs.readdirSync(dir)) {
      const file = path.join(dir, thread);
      const [p, pid] = fs.readFileSync(file, 'utf8').trim().split(/\s+/);
      if (p === pane && Number(pid) === tuiPid) found.push({ thread, at: fs.statSync(file).mtimeMs });
    }
  } catch {
    // None written down yet.
  }
  const threads = found.sort((a, b) => b.at - a.at).map((f) => f.thread);
  const words = tuiArgs.split(/\s+/);
  const resumed = words[words.indexOf('resume') + 1];
  // A word that is not a thread (a name, say) is not among the daemon's loaded threads, and is passed over.
  if (words.includes('resume') && resumed && /^\w[\w-]{0,127}$/.test(resumed) && !threads.includes(resumed)) {
    threads.push(resumed);
  }
  return threads;
}

interface CodexThreadState {
  id: string;
  parentThreadId?: string | null;
  canAcceptDirectInput?: boolean;
  source?: unknown;
  turns?: Array<{ id: string; status: string }>;
}

/**
 * Hand `text` to the Codex TUI on `threads` through its daemon: steered into the turn it is in, or,
 * when it is in none and `wake` allows, as a turn of its own. Only a thread of the TUI's own (no
 * parent, not a sub-agent's, one that takes input) is taken. `pending`: in no turn and no wake.
 * `sent` too when the daemon was given the message and did not say it took it: handed over again, the
 * agent could have it twice.
 */
export async function deliverToCodexThread(
  socketPath: string,
  threads: readonly string[],
  text: string,
  wake: boolean,
  timeoutMs = RPC_TIMEOUT_MS,
): Promise<'sent' | 'pending' | 'failed'> {
  let rpc: RpcClient | undefined;
  const hand = async (rpc: RpcClient, method: string, params: unknown): Promise<'sent'> => {
    // What came before may have used most of the time.
    rpc.renew();
    await rpc.request(method, params).catch((err: unknown) => {
      if (!(err instanceof Unanswered)) throw err;
    });
    return 'sent';
  };
  try {
    rpc = await openRpc(socketPath, timeoutMs);
    await rpc.request('initialize', {
      clientInfo: { name: 'clawo', version: '1' },
      capabilities: { experimentalApi: true },
    });
    rpc.notify('initialized');
    const loaded = (await rpc.request('thread/loaded/list', {})) as { data?: string[] } | undefined;
    const live = new Set(loaded?.data ?? []);
    for (const threadId of threads) {
      if (!live.has(threadId)) continue;
      const read = (await rpc.request('thread/read', { threadId, includeTurns: true })) as
        | { thread?: CodexThreadState }
        | undefined;
      const thread = read?.thread;
      if (!thread || thread.parentThreadId || thread.canAcceptDirectInput === false) continue;
      if (typeof thread.source === 'object' && thread.source && 'subAgent' in thread.source) continue;
      const input = [{ type: 'text', text, text_elements: [] }];
      const running = thread.turns?.find((t) => t.status === 'inProgress');
      if (running) return await hand(rpc, 'turn/steer', { threadId, expectedTurnId: running.id, input });
      if (!wake) return 'pending';
      return await hand(rpc, 'turn/start', { threadId, input });
    }
    return 'failed';
  } catch {
    return 'failed';
  } finally {
    rpc?.close();
  }
}

// ─── agy ────────────────────────────────────────────────────────────────────

/** Where `clawo msg` writes the agy channel of a pane: `pid`, `address`, `token`, `exe`, `conversation`. */
export function agyChannelPath(forumId: string, pane: string): string {
  return path.join(forumLocation(forumId).store, 'agy-channels', paneKey(pane));
}

export interface AgyChannel {
  pid: number;
  address: string;
  token: string;
  exe: string;
  conversation: string;
}

/**
 * Write down the channel of the agy that runs this command (`agentPid`, in `pane`), from the
 * environment agy gave the command; nothing when it gave none.
 */
export function noteAgyChannel(forumId: string, pane: string, agentPid: number, env: NodeJS.ProcessEnv): void {
  const address = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const token = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  const exe = env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
  const conversation = (env.ANTIGRAVITY_ROOT_CONVERSATION_ID || env.ANTIGRAVITY_CONVERSATION_ID)?.trim();
  if (!address || !token || !exe || !conversation) return;
  if ([address, token, exe, conversation].some((v) => /[\n\r]/.test(v))) return;
  const file = agyChannelPath(forumId, pane);
  const body = `pid=${agentPid}\naddress=${address}\ntoken=${token}\nexe=${exe}\nconversation=${conversation}\n`;
  try {
    if (fs.readFileSync(file, 'utf8') === body) return;
  } catch {
    // Not written yet.
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.writeFileSync(`${file}.conv`, `${agentPid} ${conversation}\n`);
}

/** Forget a pane's agy channel (it failed): the next `clawo msg` the agent runs writes it again. */
export function dropAgyChannel(forumId: string, pane: string): void {
  fs.rmSync(agyChannelPath(forumId, pane), { force: true });
}

/**
 * The pane's agy channel, when one was written down for the agy process now in it and that agy is
 * still on the channel's conversation (as its hooks last said).
 */
export function agyChannelOf(forumId: string, pane: string, agentPid: number): AgyChannel | undefined {
  const file = agyChannelPath(forumId, pane);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const v: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) v[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  const pid = Number(v.pid);
  if (pid !== agentPid || !v.address || !v.token || !v.exe || !v.conversation) return undefined;
  try {
    const [convPid, conv] = fs.readFileSync(`${file}.conv`, 'utf8').trim().split(/\s+/);
    if (Number(convPid) === agentPid && conv && conv !== v.conversation) return undefined;
  } catch {
    // No hook has said: the channel's own conversation.
  }
  return { pid, address: v.address, token: v.token, exe: v.exe, conversation: v.conversation };
}

/**
 * Hand `text` to the agy conversation through its own `agy agentapi send-message`. One stopped at the
 * time limit counts as sent: the conversation may have the message, and would get it twice.
 */
export async function deliverToAgy(
  channel: AgyChannel,
  text: string,
  timeoutMs = AGENTAPI_TIMEOUT_MS,
): Promise<'sent' | 'failed'> {
  // ANTIGRAVITY_AGENTAPI_EXE is agy itself; agentapi is its subcommand, as agy's own tools call it.
  const r = await exec(channel.exe, ['agentapi', 'send-message', channel.conversation, text], {
    timeoutMs,
    env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: channel.address, ANTIGRAVITY_CSRF_TOKEN: channel.token },
  });
  if (r.timedOut) return 'sent';
  if (r.code !== 0) return 'failed';
  try {
    const out = JSON.parse(r.out) as { response?: { sendMessage?: unknown }; error?: unknown };
    return out.response?.sendMessage && !out.error ? 'sent' : 'failed';
  } catch {
    return 'failed';
  }
}
