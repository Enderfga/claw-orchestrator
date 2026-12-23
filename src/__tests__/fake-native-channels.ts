/**
 * Stand-ins for the native channels into an interactive agent: Codex's app-server daemon (WebSocket
 * on a unix socket, JSON-RPC in text frames, answering the calls clawo makes to hand a TUI's thread a
 * message) and agy's `agentapi`. Not a test file itself.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export interface FakeThread {
  id: string;
  parentThreadId?: string | null;
  canAcceptDirectInput?: boolean;
  source?: unknown;
  turns?: Array<{ id: string; status: string }>;
}

export interface FakeDaemon {
  path: string;
  calls: Array<{ method: string; params: Record<string, unknown> }>;
  threads: Record<string, FakeThread>;
  loaded: string[];
  /** A method answered with a JSON-RPC error. */
  failing: Set<string>;
  /** How long a method's answer takes, in ms. */
  delays: Record<string, number>;
  close(): Promise<void>;
}

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(text: string): Buffer {
  const data = Buffer.from(text);
  if (data.length < 126) return Buffer.concat([Buffer.from([0x81, data.length]), data]);
  const h = Buffer.alloc(4);
  h[0] = 0x81;
  h[1] = 126;
  h.writeUInt16BE(data.length, 2);
  return Buffer.concat([h, data]);
}

export async function fakeCodexDaemon(threads: FakeThread[], loaded = threads.map((t) => t.id)): Promise<FakeDaemon> {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cxd-'));
  const sockPath = path.join(dir, 's');
  const d: FakeDaemon = {
    path: sockPath,
    calls: [],
    threads: Object.fromEntries(threads.map((t) => [t.id, t])),
    loaded,
    failing: new Set(),
    delays: {},
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          fs.rmSync(dir, { recursive: true, force: true });
          resolve();
        });
      }),
  };
  const answer = (method: string, params: Record<string, unknown>): unknown => {
    if (method === 'initialize') return { userAgent: 'codex-fake' };
    if (method === 'thread/loaded/list') return { data: d.loaded, nextCursor: null };
    if (method === 'thread/read') return { thread: d.threads[params.threadId as string] };
    if (method === 'turn/start') return { turn: { id: 'T-new', status: 'inProgress' } };
    if (method === 'turn/steer') return { turnId: params.expectedTurnId };
    return {};
  };
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let open = false;
    sock.on('error', () => {});
    sock.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!open) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = buf.subarray(0, end).toString();
        buf = buf.subarray(end + 4);
        const key = /Sec-WebSocket-Key: (\S+)/i.exec(head)?.[1] ?? '';
        const accept = crypto
          .createHash('sha1')
          .update(key + GUID)
          .digest('base64');
        sock.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        open = true;
      }
      for (;;) {
        if (buf.length < 2) return;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        }
        const masked = (buf[1] & 0x80) !== 0;
        const total = off + (masked ? 4 : 0) + len;
        if (buf.length < total) return;
        const mask = masked ? buf.subarray(off, off + 4) : undefined;
        const body = Buffer.from(buf.subarray(total - len, total));
        if (mask) for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4];
        buf = buf.subarray(total);
        const msg = JSON.parse(body.toString()) as { id?: number; method: string; params?: Record<string, unknown> };
        d.calls.push({ method: msg.method, params: msg.params ?? {} });
        if (msg.id === undefined) continue;
        const reply = d.failing.has(msg.method)
          ? { jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: `${msg.method} refused` } }
          : { jsonrpc: '2.0', id: msg.id, result: answer(msg.method, msg.params ?? {}) };
        const wait = d.delays[msg.method];
        if (wait) setTimeout(() => sock.destroyed || sock.write(frame(JSON.stringify(reply))), wait);
        else sock.write(frame(JSON.stringify(reply)));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  return d;
}

/** An `agentapi` stand-in: records its arguments and channel, answers as `ok` says. */
export function fakeAgentapi(dir: string, ok = true): { exe: string; log: string } {
  const exe = path.join(dir, `agentapi-${ok ? 'ok' : 'bad'}`);
  const log = path.join(dir, `agentapi-${ok ? 'ok' : 'bad'}.log`);
  const reply = ok
    ? '{"response":{"sendMessage":{"recipientId":"c","content":"x"}}}'
    : '{"response":{},"error":"unauthenticated"}';
  fs.writeFileSync(
    exe,
    `#!/bin/sh\nprintf '%s\\n' "$ANTIGRAVITY_LS_ADDRESS $ANTIGRAVITY_CSRF_TOKEN" "$@" >> '${log}'\necho '${reply}'\n`,
    { mode: 0o755 },
  );
  return { exe, log };
}
