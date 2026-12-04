/**
 * An interactive Claude Code's message socket (`/tmp/cc-socks/<pid>.sock`): one
 * JSON line written to it goes into the session's message queue. The input box
 * is never touched, so a draft someone is typing there stays where it is, and
 * the agent takes the message whether it is in a turn or not.
 */

import net from 'node:net';

const SOCKET_TIMEOUT_MS = 5_000;

/**
 * Write one user message to a Claude Code socket. `from` is the sender's
 * address as Claude Code shows it (left out when empty). Resolves true once the
 * line is written, false when the socket could not be reached or took nothing
 * within five seconds.
 */
export function writeCcSocket(sockPath: string, text: string, from?: string): Promise<boolean> {
  const msg: { type: 'user'; message: { role: 'user'; content: string }; from?: string } = {
    type: 'user',
    message: { role: 'user', content: text },
  };
  if (from) msg.from = from;
  const line = `${JSON.stringify(msg)}\n`;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const sock = net.createConnection({ path: sockPath });
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), SOCKET_TIMEOUT_MS);
    sock.on('error', () => finish(false));
    sock.on('connect', () => {
      sock.end(line, () => finish(true));
    });
  });
}
