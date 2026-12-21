/**
 * `clawo msg` run from a session's shell reaches clawo's endpoint over the loopback. A sandbox that cuts the
 * network (Codex's, Claude Code's `workspace-write`) refuses that, and the agent saw only `fetch failed`. It is
 * told the channel that works from where it is: a `<new-forum-post>` block in its reply, which clawo posts.
 */
import { describe, it, expect } from 'vitest';
import * as net from 'node:net';
import { resolveCaller } from '../messaging/cli.js';

/** A loopback port nothing listens on. */
async function closedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

describe('clawo msg from a session whose shell cannot reach clawo', () => {
  it('names the reply block to write instead of failing with fetch failed', async () => {
    const port = await closedPort();
    const caller = await resolveCaller({
      CLAWO_MEMBER_URL: `http://127.0.0.1:${port}/session`,
      CLAWO_MEMBER_TOKEN: 't',
      CLAWO_MEMBER_NAME: 'writer',
    });
    expect(caller?.kind).toBe('session');
    const sent = await caller!.send({ to: ['mac.reviewer'], text: 'Are you there?' }).catch((e: Error) => e);
    expect(sent).toBeInstanceOf(Error);
    const message = (sent as Error).message;
    expect(message).toContain('<new-forum-post to="mac.reviewer">');
    expect(message).toMatch(/sandbox/);
    const replied = await caller!.reply('p00007', 'yes').catch((e: Error) => e);
    expect((replied as Error).message).toContain('<new-forum-post re="p00007">');
  });
});
