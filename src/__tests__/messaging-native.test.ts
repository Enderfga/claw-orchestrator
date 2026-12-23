/**
 * Native channels into an interactive Codex or agy (src/messaging/adapters/native.ts): a Codex TUI's
 * thread reached through a stand-in for its app-server daemon, agy's channel written down from a
 * command's environment and used through a stand-in for its `agentapi`.
 */

import { describe, it, expect, afterAll, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { forumLocation } from '../kernel/forum/store.js';
import {
  agyChannelOf,
  agyChannelPath,
  codexThreadsOfPane,
  deliverToAgy,
  deliverToCodexThread,
  dropAgyChannel,
  noteAgyChannel,
} from '../messaging/adapters/native.js';
import { fakeAgentapi, fakeCodexDaemon, type FakeDaemon } from './fake-native-channels.js';

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'clawo-native-'));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const FORUM = 'fm-native';

function agyEnv(exe: string, conversation = 'C-1'): NodeJS.ProcessEnv {
  return {
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:50146',
    ANTIGRAVITY_CSRF_TOKEN: 'tok-123',
    ANTIGRAVITY_AGENTAPI_EXE: exe,
    ANTIGRAVITY_CONVERSATION_ID: conversation,
  } as NodeJS.ProcessEnv;
}

describe('agy channel', () => {
  afterEach(() => dropAgyChannel(FORUM, '%5'));

  it('is written down, owner-only, from the environment agy gives a command, and read back for that agy', () => {
    const { exe } = fakeAgentapi(ROOT);
    noteAgyChannel(FORUM, '%5', 501, agyEnv(exe));
    const file = agyChannelPath(FORUM, '%5');
    expect((fs.statSync(file).mode & 0o777).toString(8)).toBe('600');
    expect(agyChannelOf(FORUM, '%5', 501)).toEqual({
      pid: 501,
      address: '127.0.0.1:50146',
      token: 'tok-123',
      exe,
      conversation: 'C-1',
    });
    // Another agy now in the pane: not its channel.
    expect(agyChannelOf(FORUM, '%5', 502)).toBeUndefined();
  });

  it('prefers the root conversation, and writes nothing when agy gave the command no channel', () => {
    const { exe } = fakeAgentapi(ROOT);
    noteAgyChannel(FORUM, '%5', 501, { ...agyEnv(exe, 'C-sub'), ANTIGRAVITY_ROOT_CONVERSATION_ID: 'C-root' });
    expect(agyChannelOf(FORUM, '%5', 501)?.conversation).toBe('C-root');
    dropAgyChannel(FORUM, '%5');
    noteAgyChannel(FORUM, '%5', 501, { ANTIGRAVITY_CONVERSATION_ID: 'C-1' } as NodeJS.ProcessEnv);
    expect(fs.existsSync(agyChannelPath(FORUM, '%5'))).toBe(false);
    noteAgyChannel(FORUM, '%5', 501, { ...agyEnv(exe), ANTIGRAVITY_CSRF_TOKEN: 'a\nconversation=x' });
    expect(fs.existsSync(agyChannelPath(FORUM, '%5'))).toBe(false);
  });

  it('is not used once its agy is on another conversation, as its hooks say', () => {
    const { exe } = fakeAgentapi(ROOT);
    noteAgyChannel(FORUM, '%5', 501, agyEnv(exe));
    const conv = `${agyChannelPath(FORUM, '%5')}.conv`;
    fs.writeFileSync(conv, '501 C-2\n');
    expect(agyChannelOf(FORUM, '%5', 501)).toBeUndefined();
    // Another agy's word is no evidence.
    fs.writeFileSync(conv, '999 C-2\n');
    expect(agyChannelOf(FORUM, '%5', 501)?.conversation).toBe('C-1');
    fs.writeFileSync(conv, '501 C-1\n');
    expect(agyChannelOf(FORUM, '%5', 501)?.conversation).toBe('C-1');
  });

  it("hands the conversation a message through agy's agentapi, with the channel's address and token", async () => {
    const good = fakeAgentapi(ROOT);
    noteAgyChannel(FORUM, '%5', 501, agyEnv(good.exe));
    expect(await deliverToAgy(agyChannelOf(FORUM, '%5', 501)!, 'hello agy')).toBe('sent');
    expect(fs.readFileSync(good.log, 'utf8').split('\n')).toEqual([
      '127.0.0.1:50146 tok-123',
      'agentapi',
      'send-message',
      'C-1',
      'hello agy',
      '',
    ]);
    const bad = fakeAgentapi(ROOT, false);
    expect(await deliverToAgy({ ...agyChannelOf(FORUM, '%5', 501)!, exe: bad.exe }, 'x')).toBe('failed');
    expect(await deliverToAgy({ ...agyChannelOf(FORUM, '%5', 501)!, exe: path.join(ROOT, 'none') }, 'x')).toBe(
      'failed',
    );
  });
});

describe('agy that takes long', () => {
  it('is not handed the message again: it may have it', async () => {
    const exe = path.join(ROOT, 'agentapi-slow');
    fs.writeFileSync(exe, '#!/bin/sh\nexec sleep 5\n', { mode: 0o755 });
    const channel = { pid: 1, address: 'a', token: 't', exe, conversation: 'C-1' };
    expect(await deliverToAgy(channel, 'x', 150)).toBe('sent');
  });
});

describe('Codex thread of a pane', () => {
  it("lists the threads its hooks found the pane's TUI on, last seen first, then the one it was resumed on", () => {
    const dir = path.join(forumLocation(FORUM).store, 'codex-threads');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'T-OLD'), '%7 701\n');
    fs.writeFileSync(path.join(dir, 'T-NEW'), '%7 701\n');
    fs.writeFileSync(path.join(dir, 'T-OTHER'), '%8 801\n');
    fs.writeFileSync(path.join(dir, 'T-GONE'), '%7 700\n');
    fs.writeFileSync(path.join(dir, 'T-NONE'), '-\n');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(dir, 'T-OLD'), old, old);
    expect(codexThreadsOfPane(FORUM, '%7', 701, 'codex')).toEqual(['T-NEW', 'T-OLD']);
    expect(codexThreadsOfPane(FORUM, '%7', 701, '/x/codex resume 01a27036-9871-7020-ad30-3849426107b0')).toEqual([
      'T-NEW',
      'T-OLD',
      '01a27036-9871-7020-ad30-3849426107b0',
    ]);
    expect(codexThreadsOfPane(FORUM, '%9', 901, 'codex resume --last')).toEqual([]);
  });
});

describe('Codex thread through its daemon', () => {
  let d: FakeDaemon | undefined;
  afterEach(async () => {
    await d?.close();
    d = undefined;
  });
  const methods = (): string[] => d!.calls.map((c) => c.method);

  it('starts a turn on an idle thread that may be woken, the message as its input', async () => {
    d = await fakeCodexDaemon([{ id: 'T-1', turns: [{ id: 'u1', status: 'completed' }] }]);
    expect(await deliverToCodexThread(d.path, ['T-1'], 'hello codex', true)).toBe('sent');
    expect(methods()).toEqual(['initialize', 'initialized', 'thread/loaded/list', 'thread/read', 'turn/start']);
    expect(d.calls.at(-1)!.params).toEqual({
      threadId: 'T-1',
      input: [{ type: 'text', text: 'hello codex', text_elements: [] }],
    });
  });

  it('counts a message the daemon was handed as sent, however late it answers, and a refused one as not', async () => {
    d = await fakeCodexDaemon([{ id: 'T-1', turns: [{ id: 'u1', status: 'inProgress' }] }]);
    d.delays = { 'thread/read': 120, 'turn/steer': 400 };
    expect(await deliverToCodexThread(d.path, ['T-1'], 'late', false, 200)).toBe('sent');
    expect(methods().filter((m) => m === 'turn/steer')).toHaveLength(1);
    // Not handed over: the daemon took too long to say what the thread is doing.
    d.delays = { 'thread/read': 400 };
    expect(await deliverToCodexThread(d.path, ['T-1'], 'never', false, 200)).toBe('failed');
    expect(methods().filter((m) => m === 'turn/steer')).toHaveLength(1);
    d.delays = {};
    d.failing.add('turn/steer');
    expect(await deliverToCodexThread(d.path, ['T-1'], 'refused', false, 200)).toBe('failed');
  });

  it('steers the turn it is in, woken or not', async () => {
    d = await fakeCodexDaemon([
      {
        id: 'T-1',
        turns: [
          { id: 'u1', status: 'completed' },
          { id: 'u2', status: 'inProgress' },
        ],
      },
    ]);
    expect(await deliverToCodexThread(d.path, ['T-1'], 'by the way', false)).toBe('sent');
    expect(d.calls.at(-1)).toEqual({
      method: 'turn/steer',
      params: {
        threadId: 'T-1',
        expectedTurnId: 'u2',
        input: [{ type: 'text', text: 'by the way', text_elements: [] }],
      },
    });
  });

  it('waits when the thread is idle and may not be woken', async () => {
    d = await fakeCodexDaemon([{ id: 'T-1', turns: [] }]);
    expect(await deliverToCodexThread(d.path, ['T-1'], 'x', false)).toBe('pending');
    expect(methods()).not.toContain('turn/start');
  });

  it("takes the first of the pane's threads the daemon has loaded, and never a sub-agent's", async () => {
    d = await fakeCodexDaemon(
      [
        { id: 'T-SUB', parentThreadId: 'T-1', turns: [] },
        { id: 'T-SRC', source: { subAgent: { thread_spawn: {} } }, turns: [] },
        { id: 'T-RO', canAcceptDirectInput: false, turns: [] },
        { id: 'T-2', turns: [] },
      ],
      ['T-SUB', 'T-SRC', 'T-RO', 'T-2'],
    );
    expect(await deliverToCodexThread(d.path, ['T-GONE', 'T-SUB', 'T-SRC', 'T-RO', 'T-2'], 'x', true)).toBe('sent');
    expect(d.calls.at(-1)!.params.threadId).toBe('T-2');
    await d.close();
    d = await fakeCodexDaemon([{ id: 'T-SUB', parentThreadId: 'T-1', turns: [] }]);
    expect(await deliverToCodexThread(d.path, ['T-SUB', 'T-GONE'], 'x', true)).toBe('failed');
    expect(methods()).not.toContain('turn/start');
  });

  it('fails when the daemon refuses, or is not there', async () => {
    d = await fakeCodexDaemon([{ id: 'T-1', turns: [{ id: 'u2', status: 'inProgress' }] }]);
    d.failing.add('turn/steer');
    expect(await deliverToCodexThread(d.path, ['T-1'], 'x', true)).toBe('failed');
    expect(await deliverToCodexThread(path.join(ROOT, 'no-socket'), ['T-1'], 'x', true)).toBe('failed');
  });
});
