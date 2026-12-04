/**
 * A script that sends a message (a monitor, a cron job, a launchd job): `clawo msg send --as
 * <label>` run by no agent. Its messages reach their recipients marked as a script's, and take no
 * answer: no line on how to answer, no reply, no auto-reply, no answer block sent to it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { upsertMember } from '../kernel/forum/members.js';
import { pendingFor } from '../kernel/forum/ledger.js';
import { viewOf } from '../kernel/forum/store.js';
import { scriptCaller } from '../messaging/cli.js';
import { Messaging, type SessionHost } from '../messaging/index.js';
import { ensureStandingForum, postMessage, renderMessages, viewOfMessage } from '../messaging/standing.js';

let n = 0;
const saved = process.env.CLAWO_STANDING_FORUM;
afterEach(() => {
  if (saved === undefined) delete process.env.CLAWO_STANDING_FORUM;
  else process.env.CLAWO_STANDING_FORUM = saved;
});

function freshForum(): string {
  const id = `fm-scripts-${process.pid}-${++n}`;
  process.env.CLAWO_STANDING_FORUM = id;
  ensureStandingForum(id);
  return id;
}

/** A session that stays in a turn: nothing is handed to it while the test looks. */
const busyHost: SessionHost = {
  state: () => 'busy',
  canSteer: () => false,
  steer: async () => false,
  startTurn: async () => {},
  describe: () => ({ engine: 'claude' }),
};

describe('a script that sends', () => {
  it('posts as its label, marked as a script, to a member', async () => {
    const forum = freshForum();
    upsertMember(forum, { name: 'lead', kind: 'session', host: { pid: process.pid, instance: 't' } });
    const caller = scriptCaller('codec-watchdog', {});
    expect(caller.kind).toBe('script');
    const r = await caller.send({ to: ['lead'], text: 'tr-27 stalled at step 4000' });
    const post = viewOf(forum).posts.find((p) => p.id === r.id)!;
    expect(post.from).toBe('codec-watchdog');
    expect(post.data?.script).toBe(true);
    expect(pendingFor(forum, 'lead').pending.map((p) => p.id)).toEqual([r.id]);
    expect(viewOfMessage(post, false).script).toBe(true);
    // It only sends.
    await expect(caller.reply(r.id, 'x')).rejects.toThrow(/only send/);
    await expect(caller.inbox(false)).rejects.toThrow(/only send/);
  });

  it('refuses a member name, a malformed label and a process clawo started for an engine', () => {
    const forum = freshForum();
    upsertMember(forum, { name: 'lead', kind: 'session', host: { pid: process.pid, instance: 't' } });
    expect(() => scriptCaller('lead', {})).toThrow(/member's name/);
    expect(() => scriptCaller('user', {})).toThrow(/member's name/);
    expect(() => scriptCaller('two words', {})).toThrow(/letters, digits/);
    expect(() => scriptCaller('-x', {})).toThrow(/letters, digits/);
    expect(() => scriptCaller('watchdog', { CLAWO_HEADLESS: '1' })).toThrow(/engine clawo started/);
  });

  it('is shown as a script, with no line on how to answer it', () => {
    const forum = freshForum();
    upsertMember(forum, { name: 'lead', kind: 'session', host: { pid: process.pid, instance: 't' } });
    const post = postMessage(forum, { from: 'codec-watchdog', to: ['lead'], text: 'disk full', script: true });
    const plain = renderMessages(forum, [post], 'cli');
    expect(plain).toBe(`[from codec-watchdog (script) · ${post.id}] disk full`);
    const block = renderMessages(forum, [post], 'block');
    expect(block).toContain('from="codec-watchdog (script)"');
    expect(block).not.toContain('new-forum-post');
    // Beside an agent's message, only the agent's is answered.
    const asked = postMessage(forum, { from: 'planner', to: ['lead'], text: 'please look' });
    expect(renderMessages(forum, [post, asked], 'cli')).toContain(`clawo msg reply ${asked.id}`);
    expect(renderMessages(forum, [asked, post], 'cli')).toContain(`clawo msg reply ${asked.id}`);
  });

  it('gets no answer from a session: no auto-reply, and an answer block naming it posts nothing', () => {
    const forum = freshForum();
    const messaging = new Messaging({ forumId: forum });
    try {
      const member = messaging.join('lead', busyHost);
      const post = postMessage(forum, { from: 'codec-watchdog', to: [member], text: 'alert', script: true });
      const inbox = messaging.turnInbox('lead');
      expect(inbox?.ids).toEqual([post.id]);
      expect(inbox?.replyTo).toBeUndefined();
      const before = viewOf(forum).posts.length;
      const relay = messaging.replyRelay('lead', { answers: inbox?.ids });
      expect(relay?.take(`<new-forum-post re="${post.id}">seen</new-forum-post>`)).toEqual([]);
      expect(viewOf(forum).posts.length).toBe(before);
    } finally {
      messaging.close();
    }
  });
});
