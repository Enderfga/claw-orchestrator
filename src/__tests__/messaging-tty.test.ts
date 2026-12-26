/**
 * Interactive agents in tmux panes (src/messaging/tty.ts, adapters/tty.ts,
 * adapters/cc-socket.ts): which agent a pane runs and which pane a process is
 * in, one-shot runs told apart from conversations, what an input box holds as
 * Claude Code, Antigravity and Codex draw it, typing that never submits over a
 * person, the Claude Code socket, and the endpoint's state and delivery matrix.
 * tmux and ps are a fake fed fixtures; the socket is a real one.
 */

import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { upsertMember, type MemberRecord } from '../kernel/forum/members.js';
import { forumLocation } from '../kernel/forum/store.js';
import { pendingFor, messagesFor } from '../kernel/forum/ledger.js';
import { forumRuntimeEvents } from '../kernel/forum/store.js';
import { Deliverer } from '../messaging/deliverer.js';
import { ensureStandingForum, postMessage } from '../messaging/standing.js';
import type { Batch } from '../messaging/types.js';
import {
  agentOf,
  boxStateOf,
  codexDaemonOf,
  isCodexDaemon,
  isOneShot,
  keysQuiet,
  lsofCommand,
  myAgentAndPane,
  paneInfo,
  paneOfPid,
  parseEtime,
  parsePsTable,
  typeText,
  uuidV7Time,
  type TtyRunner,
} from '../messaging/tty.js';
import { writeCcSocket } from '../messaging/adapters/cc-socket.js';
import { agyChannelPath, dropAgyChannel, noteAgyChannel } from '../messaging/adapters/native.js';
import { fakeAgentapi, fakeCodexDaemon } from './fake-native-channels.js';
import {
  busyMarkerPath,
  clearBusy,
  clearPending,
  isBusyMarked,
  markBusy,
  paneKey,
  pendingMarkerPath,
  touchPending,
  sweepSpills,
  TtyEndpoint,
  ttyIdentity,
} from '../messaging/adapters/tty.js';

const ROOT = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'clawo-messaging-tty-'));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

// ─── Fixtures ───────────────────────────────────────────────────────────────

const PS = `
    1     0 launchd          /sbin/launchd
  100     1 tmux             tmux new-session -s work
  200   100 -zsh             -zsh
  201   200 claude           claude --dangerously-skip-permissions --resume 1234
  210   201 zsh              /bin/zsh -c clawo msg who
  211   210 node             node /usr/local/bin/clawo msg who
  220   201 claude           claude -p --output-format stream-json
  221   220 zsh              /bin/zsh -c clawo msg who
  300   100 -zsh             -zsh
  301   300 agy              agy --dangerously-skip-permissions
  310   301 agy              agy --prompt=summarise
  311   310 sh               sh -c clawo msg who
  320   301 sh               sh -c clawo msg who
  400   100 -zsh             -zsh
  401   400 node             node /opt/homebrew/bin/codex
  402   401 /Users/someone/. /Users/someone/.codex/packages/standalone/current/bin/codex resume --last
  410   402 codex            codex exec --json fix it
  411   410 bash             bash -c clawo msg who
  412   402 bash             bash -c clawo msg who
  500   100 -zsh             -zsh
  501   500 claude           claude -p hello
  502   501 bash             bash -c clawo msg who
  700   100 -zsh             -zsh
 1000   100 -zsh             -zsh
 1001  1000 agy              agy
 1002  1000 claude           claude
 1003  1002 zsh              zsh -c clawo msg who
 1100   100 -zsh             -zsh
 1101  1100 claude           claude --resume 99
 1102  1101 zsh              zsh -c clawo msg who
`;

const RULE = '─'.repeat(40);
const CC_PLACEHOLDER = '\x1b[2mTry "how does tty.ts work?"\x1b[0m';

/** Claude Code: rule, caret with a no-break space, rule, status line under the box. */
function ccScreen(box: string): string {
  return [
    '⏺ Done.',
    '',
    `\x1b[37m${RULE}`,
    `\x1b[39m❯\u00a0${box}`,
    `\x1b[37m${RULE}`,
    '\x1b[39m  \x1b[91m⏵⏵ bypass permissions on\x1b[2m\x1b[37m (shift+tab to cycle)\x1b[0m',
  ].join('\n');
}

/** Antigravity: grey rules, a blue `>` caret, a grey placeholder. */
function agyScreen(box: string): string {
  return [
    '  \x1b[33m●\x1b[39m [15:14:49] \x1b[94m19m timer\x1b[39m \x1b[33mrunning\x1b[39m',
    `\x1b[90m${RULE}`,
    `\x1b[94m>\x1b[39m ${box}`,
    `\x1b[90m${RULE}`,
    '\x1b[39m? for shortcuts\x1b[39m        \x1b[33mauto\x1b[2m\x1b[39m · model · high',
  ].join('\n');
}

/** Codex: a `›` caret, a dim placeholder, a blank line under the box. */
function codexScreen(box: string): string {
  return ['• Ran tests', '', `\x1b[1m›\x1b[0m ${box}`, '', '  \x1b[2m100% context left\x1b[0m'].join('\n');
}

interface FakePane {
  id: string;
  pid: number;
  session: string;
  group?: string;
  windowIndex: string;
  windowId: string;
  windowName: string;
  auto: boolean;
  /** The screen for what is typed in the box (`''`: empty, placeholder shown). */
  screen: (typed: string) => string;
  typed: string;
  submitted: string[];
  /** Typed keys never show up. */
  deaf?: boolean;
  /** Enter does not take the text out of the box. */
  stuck?: boolean;
  /** After our keys land (a person typing meanwhile, say). */
  onType?: (p: FakePane, world: FakeTty) => void;
}

const FORMAT_VARS: Record<string, (p: FakePane) => string> = {
  pane_id: (p) => p.id,
  pane_pid: (p) => String(p.pid),
  window_index: (p) => p.windowIndex,
  window_id: (p) => p.windowId,
  'automatic-rename': (p) => (p.auto ? '1' : '0'),
  session_group: (p) => p.group ?? '',
  session_name: (p) => p.session,
  window_name: (p) => p.windowName,
};

function expand(fmt: string, p: FakePane): string {
  return fmt.replace(/#\{([^}]+)\}/g, (_, k: string) => FORMAT_VARS[k]?.(p) ?? '');
}

/** tmux, ps and the clock, as fixtures. */
class FakeTty implements TtyRunner {
  psOut = PS;
  panes: FakePane[] = [];
  clients: Array<{ pane: string; activity: number }> = [];
  sockets = new Set<string>();
  live = new Set<number>([201, 220, 301, 310, 402, 410, 501, 1001, 1002, 1101]);
  clock = Date.now();
  calls: string[][] = [];

  constructor() {
    const pane = (over: Partial<FakePane> & Pick<FakePane, 'id' | 'pid' | 'session'>): FakePane => ({
      windowIndex: '0',
      windowId: `@${over.id.slice(1)}`,
      windowName: 'zsh',
      auto: true,
      screen: (t) => ccScreen(t || CC_PLACEHOLDER),
      typed: '',
      submitted: [],
      ...over,
    });
    this.panes = [
      pane({ id: '%1', pid: 200, session: 'work', windowName: '2.1.333' }),
      pane({
        id: '%2',
        pid: 300,
        session: 'work',
        windowIndex: '1',
        windowName: 'reviewer',
        auto: false,
        screen: (t) => agyScreen(t || '\x1b[38;5;244mType your message or @path/to/file\x1b[39m'),
      }),
      pane({
        id: '%3',
        pid: 400,
        session: 'cx-build',
        windowName: 'node',
        screen: (t) => codexScreen(t || '\x1b[2mImplement {feature}\x1b[0m'),
      }),
      pane({ id: '%4', pid: 500, session: 'solo' }),
      pane({ id: '%5', pid: 700, session: 'shell' }),
      pane({ id: '%6', pid: 1000, session: 'mixed' }),
      pane({ id: '%7', pid: 1100, session: 'guest-team-ab12', group: 'team' }),
    ];
    // Someone pressed a key in each pane, long ago.
    this.clients = this.panes.map((p) => ({ pane: p.id, activity: Math.floor(this.clock / 1000) - 600 }));
  }

  pane(id: string): FakePane {
    return this.panes.find((p) => p.id === id)!;
  }

  /** A tmux target, resolved as tmux does: a missing `sess:win` window falls back to the session's current one. */
  private find(target: string): FakePane | undefined {
    if (target.startsWith('%')) return this.panes.find((p) => p.id === target);
    const [sess, win] = target.replace(/^=/, '').split(':');
    const inSession = this.panes.filter((p) => p.session === sess);
    if (win === undefined || win === '') return inSession[0];
    return inSession.find((p) => [p.windowName, p.windowIndex, p.windowId].includes(win)) ?? inSession[0];
  }

  async tmux(args: readonly string[]): Promise<string | null> {
    this.calls.push([...args]);
    const opt = (flag: string): string => args[args.indexOf(flag) + 1];
    switch (args[0]) {
      case 'display': {
        const p = this.find(opt('-t'));
        return p ? `${expand(args[args.length - 1], p)}\n` : null;
      }
      case 'list-panes': {
        const list = args.includes('-a') ? this.panes : this.panes.filter((p) => `=${p.session}` === opt('-t'));
        return list.map((p) => expand(opt('-F'), p)).join('\n') + '\n';
      }
      case 'capture-pane': {
        const p = this.find(opt('-t'));
        return p ? p.screen(p.typed) : null;
      }
      case 'list-clients':
        return this.clients.map((c) => `${c.pane}\t${c.activity}`).join('\n') + '\n';
      case 'send-keys': {
        const p = this.find(opt('-t'));
        if (!p) return null;
        if (args.includes('-l')) {
          if (!p.deaf) p.typed += args[args.length - 1];
          p.onType?.(p, this);
        } else if (args[args.length - 1] === 'Enter' && !p.stuck && p.typed) {
          p.submitted.push(p.typed);
          p.typed = '';
        }
        return '';
      }
      default:
        return null;
    }
  }

  async ps(): Promise<string> {
    return this.psOut;
  }
  exists(file: string): boolean {
    return this.sockets.has(file);
  }
  alive(pid: number): boolean {
    return this.live.has(pid);
  }
  now(): number {
    return this.clock;
  }
  async sleep(ms: number): Promise<void> {
    this.clock += ms;
  }

  keys(pane: string): string[][] {
    return this.calls.filter((c) => c[0] === 'send-keys' && c[c.indexOf('-t') + 1] === pane);
  }
}

/** A real unix socket listening where a Claude Code's would, collecting the lines written to it. */
async function listenSocket(): Promise<{ path: string; lines: string[]; close(): Promise<void> }> {
  const sockPath = path.join(
    fs.realpathSync(os.tmpdir()),
    `cct-${process.pid}-${Math.random().toString(36).slice(2, 8)}.sock`,
  );
  const lines: string[] = [];
  const server = net.createServer((conn) => {
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('data', (d) => {
      buf += String(d);
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        lines.push(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    conn.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  return {
    path: sockPath,
    lines,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function until(fn: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

// ─── Processes and panes ────────────────────────────────────────────────────

describe('processes and panes', () => {
  const t = parsePsTable(PS);

  it('reads ps output: pid, parent, the command name without its directory, the command line', () => {
    expect(t.get(201)).toEqual({
      ppid: 200,
      comm: 'claude',
      args: 'claude --dangerously-skip-permissions --resume 1234',
    });
    expect(t.get(402)?.comm).toBe('.');
    expect(t.get(1)?.ppid).toBe(0);
  });

  it("finds a pane's own agent breadth first, Codex by its command line when macOS cut its name", () => {
    const f = new FakeTty();
    expect(agentOf(200, t, f)).toEqual({ agent: 'claude', pid: 201 });
    expect(agentOf(300, t, f)).toEqual({ agent: 'agy', pid: 301 });
    expect(agentOf(400, t, f)).toEqual({ agent: 'codex', pid: 402 });
    expect(agentOf(700, t, f)).toBeUndefined();
    // The shallowest wins; among siblings, the lower pid.
    expect(agentOf(1000, t, f)).toEqual({ agent: 'agy', pid: 1001 });
  });

  it('takes a process with a Claude Code socket for claude whatever its name', () => {
    const f = new FakeTty();
    f.sockets.add('/tmp/cc-socks/700.sock');
    expect(agentOf(700, t, f)).toEqual({ agent: 'claude', pid: 700 });
    f.sockets.clear();
    f.sockets.add('/private/tmp/cc-socks/200.sock');
    expect(agentOf(200, t, f)).toEqual({ agent: 'claude', pid: 200 });
  });

  it('finds the pane a process runs in by walking up to a pane process', async () => {
    const f = new FakeTty();
    expect(await paneOfPid(211, t, f)).toBe('%1');
    expect(await paneOfPid(412, t, f)).toBe('%3');
    expect(await paneOfPid(100, t, f)).toBeUndefined();
  });

  it('describes a pane, and refuses a sess:win whose window does not exist', async () => {
    const f = new FakeTty();
    expect(await paneInfo('%2', f)).toEqual({
      pane: '%2',
      panePid: 300,
      session: 'work',
      windowName: 'reviewer',
      windowIndex: '1',
      windowId: '@2',
      autoRename: false,
    });
    expect((await paneInfo('work:reviewer', f))?.pane).toBe('%2');
    expect((await paneInfo('work:1', f))?.pane).toBe('%2');
    expect((await paneInfo('work:@2', f))?.pane).toBe('%2');
    // tmux would answer with the session's current window (%1); ta refuses it.
    expect(await paneInfo('work:closed', f)).toBeUndefined();
    expect(await paneInfo('%99', f)).toBeUndefined();
    expect((await paneInfo('%7', f))?.group).toBe('team');
  });

  it('tells one-shot runs from conversations', () => {
    expect(isOneShot('claude', 'claude -p hi')).toBe(true);
    expect(isOneShot('claude', 'claude --print hi')).toBe(true);
    expect(isOneShot('agy', 'agy --prompt hi')).toBe(true);
    expect(isOneShot('agy', 'agy --prompt=hi')).toBe(true);
    expect(isOneShot('codex', 'codex exec --json x')).toBe(true);
    expect(isOneShot('codex', '/opt/codex app-server --listen stdio://')).toBe(true);
    expect(isOneShot('claude', 'claude --resume 1234')).toBe(false);
    expect(isOneShot('codex', 'codex resume --last')).toBe(false);
    expect(isOneShot('agy', 'agy -i "start here"')).toBe(false);
    expect(isOneShot('agy', 'agy --prompt-interactive "history mentions claude -p and --print"')).toBe(false);
    expect(isOneShot('agy', 'agy -i "history mentions -p"')).toBe(false);
    // `exec` is a codex subcommand only as its first argument.
    expect(isOneShot('codex', 'codex "run exec now"')).toBe(false);
  });

  it('finds the interactive agent a process runs under, and its pane', async () => {
    const f = new FakeTty();
    expect(await myAgentAndPane(t, { pid: 211, runner: f })).toEqual({ agent: 'claude', pid: 201, pane: '%1' });
    expect(await myAgentAndPane(t, { pid: 320, runner: f })).toEqual({ agent: 'agy', pid: 301, pane: '%2' });
    expect(await myAgentAndPane(t, { pid: 412, runner: f })).toEqual({ agent: 'codex', pid: 402, pane: '%3' });
  });

  it('is nobody under a one-shot run, even one started inside a conversation', async () => {
    const f = new FakeTty();
    expect(await myAgentAndPane(t, { pid: 221, runner: f })).toBeUndefined(); // claude -p inside claude
    expect(await myAgentAndPane(t, { pid: 311, runner: f })).toBeUndefined(); // agy --prompt= inside agy
    expect(await myAgentAndPane(t, { pid: 411, runner: f })).toBeUndefined(); // codex exec inside codex
    expect(await myAgentAndPane(t, { pid: 502, runner: f })).toBeUndefined(); // claude -p in a pane
    expect(await myAgentAndPane(t, { pid: 1, runner: f })).toBeUndefined();
  });

  it("is nobody when the topmost agent above it is not its pane's own agent", async () => {
    const f = new FakeTty();
    // Pane %6 runs agy 1001 and claude 1002 side by side; the pane's agent is agy.
    expect(await myAgentAndPane(t, { pid: 1003, runner: f })).toBeUndefined();
  });
});

// ─── The input box ──────────────────────────────────────────────────────────

describe('what the input box holds', () => {
  it('Claude Code: a dim suggestion or a bare caret is empty; typed text and a menu are not', () => {
    expect(boxStateOf(ccScreen(CC_PLACEHOLDER))).toBe('empty');
    expect(boxStateOf(ccScreen(''))).toBe('empty');
    expect(boxStateOf(ccScreen('session 10 is mine too'))).toBe('draft');
    expect(boxStateOf(['⏺ Allow this?', '\x1b[39m❯ 1. Yes', '  2. No'].join('\n'))).toBe('draft');
    // A whole box drawn dim.
    expect(boxStateOf(`\x1b[37m${RULE}\n\x1b[2m❯\u00a0\x1b[0m\n${RULE}`)).toBe('empty');
  });

  it('Antigravity: grey placeholder text (colour 90 or 256-colour 244) is empty', () => {
    expect(boxStateOf(agyScreen('\x1b[38;5;244mType your message or @path/to/file\x1b[39m'))).toBe('empty');
    expect(boxStateOf(agyScreen('\x1b[90mType your message\x1b[39m'))).toBe('empty');
    expect(boxStateOf(agyScreen('\x1b[38;5;8mType your message\x1b[39m'))).toBe('empty');
    expect(boxStateOf(agyScreen(''))).toBe('empty');
    expect(boxStateOf(agyScreen('fix the build'))).toBe('draft');
    // A colour that is not grey is someone's text.
    expect(boxStateOf(agyScreen('\x1b[38;5;33mblue words\x1b[39m'))).toBe('draft');
  });

  it('Codex: dim or grey truecolour placeholder is empty; the box ends at the blank line', () => {
    expect(boxStateOf(codexScreen('\x1b[2mImplement {feature}\x1b[0m'))).toBe('empty');
    expect(boxStateOf(codexScreen('\x1b[38;2;128;128;128mAsk Codex anything\x1b[39m'))).toBe('empty');
    expect(boxStateOf(codexScreen('write the tests'))).toBe('draft');
    // Orange is not grey; nor is a grey too dark to be a placeholder.
    expect(boxStateOf(codexScreen('\x1b[38;2;220;120;40mtext\x1b[39m'))).toBe('draft');
    expect(boxStateOf(codexScreen('\x1b[38;2;40;40;40mtext\x1b[39m'))).toBe('draft');
    // A second line of the draft is in the box too.
    expect(boxStateOf(['\x1b[1m›\x1b[0m ', '  second line', '', 'status'].join('\n'))).toBe('draft');
  });

  it('follows SGR parameters in order: a reset ends faint text, 22 ends dim, 0;2 starts it', () => {
    expect(boxStateOf(codexScreen('\x1b[2mhint\x1b[0m x'))).toBe('draft');
    expect(boxStateOf(codexScreen('\x1b[2mhint\x1b[22m x'))).toBe('draft');
    expect(boxStateOf(codexScreen('\x1b[0;2mhint\x1b[0m'))).toBe('empty');
    expect(boxStateOf(codexScreen('\x1b[90mhint\x1b[39m x'))).toBe('draft');
  });

  it('takes the last caret line for the box, and none means no box', () => {
    const quoted = ['> a quoted line in the output', 'more output', ccScreen(CC_PLACEHOLDER)].join('\n');
    expect(boxStateOf(quoted)).toBe('empty');
    expect(boxStateOf('⠋ Working (esc to interrupt)\n')).toBe('nobox');
  });

  it('reads keys pressed in clients showing the pane', async () => {
    const f = new FakeTty();
    const now = Math.floor(f.clock / 1000);
    expect(await keysQuiet('%2', 8, f)).toBe(true);
    f.clients.push({ pane: '%2', activity: now - 3 });
    expect(await keysQuiet('%2', 8, f)).toBe(false);
    expect(await keysQuiet('%2', 2, f)).toBe(true);
    // A key in another pane is not a key in this one.
    expect(await keysQuiet('%3', 8, f)).toBe(true);
  });
});

// ─── Typing ─────────────────────────────────────────────────────────────────

describe('typing into a box', () => {
  it('types one line, sees it land, then presses Enter as a key of its own', async () => {
    const f = new FakeTty();
    const r = await typeText('%2', 'line one\nline two\twith a tab\x1b[31m and an escape', f);
    expect(r).toBe('sent');
    const keys = f.keys('%2');
    expect(keys[0]).toEqual(['send-keys', '-t', '%2', '-l', '--', 'line one line two with a tab [31m and an escape']);
    expect(keys[1]).toEqual(['send-keys', '-t', '%2', 'Enter']);
    expect(f.pane('%2').submitted).toEqual(['line one line two with a tab [31m and an escape']);
  });

  it('does not press Enter when someone typed into the box after our text landed', async () => {
    const f = new FakeTty();
    f.pane('%2').onType = (p) => {
      p.typed += ' and also this';
    };
    expect(await typeText('%2', 'a message for you', f)).toBe('aborted');
    expect(f.keys('%2').some((k) => k.includes('Enter'))).toBe(false);
    expect(f.pane('%2').submitted).toEqual([]);
  });

  it('does not press Enter when someone typed into the box before our text landed', async () => {
    const f = new FakeTty();
    f.pane('%3').onType = (p) => {
      p.typed = `hey ${p.typed}`;
    };
    expect(await typeText('%3', 'a message for you', f)).toBe('aborted');
    expect(f.keys('%3').some((k) => k.includes('Enter'))).toBe(false);
  });

  it('does not press Enter when a key was pressed there while it typed', async () => {
    const f = new FakeTty();
    f.pane('%2').onType = (_p, w) => {
      w.clients.push({ pane: '%2', activity: Math.floor(w.clock / 1000) });
    };
    expect(await typeText('%2', 'a message for you', f)).toBe('aborted');
    expect(f.pane('%2').submitted).toEqual([]);
  });

  it('reports text that never showed up, and presses nothing', async () => {
    const f = new FakeTty();
    f.pane('%2').deaf = true;
    expect(await typeText('%2', 'a message for you', f)).toBe('not-landed');
    expect(f.keys('%2').some((k) => k.includes('Enter'))).toBe(false);
  });

  it('reports text Enter did not take, after a few presses', async () => {
    const f = new FakeTty();
    f.pane('%2').stuck = true;
    expect(await typeText('%2', 'a message for you', f)).toBe('stuck');
    expect(f.keys('%2').filter((k) => k.includes('Enter'))).toHaveLength(8);
  });

  it('submits text drawn dim, and text followed by a faint suggestion', async () => {
    const f = new FakeTty();
    f.pane('%1').screen = (t) => ccScreen(t ? `\x1b[2m${t}\x1b[0m` : '');
    expect(await typeText('%1', 'drawn dim', f)).toBe('sent');
    f.pane('%3').screen = (t) => codexScreen(t ? `${t}\x1b[2m and a suggestion\x1b[0m` : '');
    expect(await typeText('%3', 'with a ghost', f)).toBe('sent');
  });
});

// ─── The Claude Code socket ─────────────────────────────────────────────────

describe('the Claude Code socket', () => {
  it('writes one JSON line, with `from` only when given', async () => {
    const s = await listenSocket();
    try {
      expect(await writeCcSocket(s.path, 'hello\nthere')).toBe(true);
      expect(await writeCcSocket(s.path, 'second', 'uds:/tmp/cc-socks/1.sock')).toBe(true);
      await until(() => s.lines.length === 2);
      expect(JSON.parse(s.lines[0])).toEqual({ type: 'user', message: { role: 'user', content: 'hello\nthere' } });
      expect(JSON.parse(s.lines[1])).toEqual({
        type: 'user',
        message: { role: 'user', content: 'second' },
        from: 'uds:/tmp/cc-socks/1.sock',
      });
    } finally {
      await s.close();
    }
  });

  it('is false where nothing listens', async () => {
    expect(await writeCcSocket(path.join(ROOT, 'nobody.sock'), 'hello')).toBe(false);
  });
});

// ─── Markers ────────────────────────────────────────────────────────────────

describe('busy and pending markers', () => {
  const forum = 'fm-markers';

  it('keys a busy marker by pane, in the forum store', () => {
    expect(paneKey('%3522')).toBe('pane-3522');
    expect(paneKey('3522')).toBe('pane-3522');
    expect(busyMarkerPath(forum, '%3522')).toBe(path.join(forumLocation(forum).store, 'busy', 'pane-3522'));
    expect(() => paneKey('../x')).toThrow();
    expect(() => busyMarkerPath(forum, 'work:1')).toThrow();
  });

  it('marks, reads and clears; a marker older than its age limit is not busy', () => {
    expect(isBusyMarked(forum, '%9')).toBe(false);
    markBusy(forum, '%9');
    expect(isBusyMarked(forum, '%9')).toBe(true);
    expect((fs.statSync(busyMarkerPath(forum, '%9')).mode & 0o777).toString(8)).toBe('600');
    const old = new Date(Date.now() - 31 * 60_000);
    fs.utimesSync(busyMarkerPath(forum, '%9'), old, old);
    expect(isBusyMarked(forum, '%9')).toBe(false);
    expect(isBusyMarked(forum, '%9', 60 * 60_000)).toBe(true);
    clearBusy(forum, '%9');
    expect(fs.existsSync(busyMarkerPath(forum, '%9'))).toBe(false);
    clearBusy(forum, '%9');
  });

  it('keeps pending markers by key', () => {
    expect(pendingMarkerPath(forum, 'pane-9')).toBe(path.join(forumLocation(forum).store, 'pending', 'pane-9'));
    touchPending(forum, 'pane-9');
    expect(fs.existsSync(pendingMarkerPath(forum, 'pane-9'))).toBe(true);
    clearPending(forum, 'pane-9');
    expect(fs.existsSync(pendingMarkerPath(forum, 'pane-9'))).toBe(false);
    for (const bad of ['', '.', '..', 'a/b', 'a\\b']) expect(() => pendingMarkerPath(forum, bad)).toThrow();
  });
});

// ─── The endpoint ───────────────────────────────────────────────────────────

const FORUM = 'fm-tty';

function record(name: string, tty: MemberRecord['tty']): MemberRecord {
  const now = new Date().toISOString();
  return { name, kind: 'tty', joinedAt: now, lastSeen: now, tty };
}

const AGY = record('reviewer', { agent: 'agy', pane: '%2', agentPid: 301, tmuxSession: 'work', window: 'reviewer' });
const CODEX = record('cx-build', { agent: 'codex', pane: '%3', agentPid: 402, tmuxSession: 'cx-build', window: '0' });

function batch(text: string): Batch {
  return { posts: [], text, senders: ['alice'] };
}

function endpoint(rec: MemberRecord, f: FakeTty): TtyEndpoint {
  return new TtyEndpoint(FORUM, rec, { runner: f, spillDir: path.join(ROOT, 'spill') });
}

describe('TtyEndpoint', () => {
  it('is only for an agent in a terminal pane', () => {
    const now = new Date().toISOString();
    const session: MemberRecord = { name: 's', kind: 'session', joinedAt: now, lastSeen: now };
    expect(() => new TtyEndpoint(FORUM, session)).toThrow();
    const e = endpoint(AGY, new FakeTty());
    expect(e.kind).toBe('tty');
    expect(e.answerBy).toBe('cli');
  });

  it('is absent when its agent is gone, its pane is gone, or its pane runs another agent', async () => {
    let f = new FakeTty();
    f.live.delete(301);
    expect(await endpoint(AGY, f).state()).toBe('absent');
    f = new FakeTty();
    f.panes = f.panes.filter((p) => p.id !== '%2');
    expect(await endpoint(AGY, f).state()).toBe('absent');
    f = new FakeTty();
    f.pane('%2').pid = 1000; // the pane now runs agy 1001
    f.live.add(301);
    expect(await endpoint(AGY, f).state()).toBe('absent');
    expect(await endpoint(AGY, f).deliver(batch('hi'), { wake: true })).toBe('pending');
  });

  it('agy and Codex: busy while marked or while the box is not empty', async () => {
    const f = new FakeTty();
    const e = endpoint(AGY, f);
    expect(await e.state()).toBe('idle');
    f.pane('%2').typed = 'half a sentence';
    expect(await e.state()).toBe('busy');
    f.pane('%2').typed = '';
    f.pane('%2').screen = () => '⠋ Working (esc to interrupt)';
    expect(await e.state()).toBe('busy');
    f.pane('%2').screen = (t) => agyScreen(t);
    markBusy(FORUM, '%2');
    try {
      expect(await e.state()).toBe('busy');
      const old = new Date(Date.now() - 31 * 60_000);
      fs.utimesSync(busyMarkerPath(FORUM, '%2'), old, old);
      expect(await e.state()).toBe('idle');
    } finally {
      clearBusy(FORUM, '%2');
    }
    expect(await endpoint(CODEX, f).state()).toBe('idle');
  });

  it('agy: types to an idle agent with an empty box that may be woken', async () => {
    const f = new FakeTty();
    expect(await endpoint(AGY, f).deliver(batch('<msg>\nplease look</msg>'), { wake: true })).toEqual({
      via: 'keyboard',
    });
    expect(f.pane('%2').submitted).toEqual(['<msg> please look</msg>']);
  });

  it('Codex: types the same way', async () => {
    const f = new FakeTty();
    expect(await endpoint(CODEX, f).deliver(batch('hello codex'), { wake: true })).toEqual({ via: 'keyboard' });
    expect(f.pane('%3').submitted).toEqual(['hello codex']);
  });

  it('agy: waits, typing nothing, when it may not be woken, is marked busy, has a draft, or keys are being pressed', async () => {
    let f = new FakeTty();
    expect(await endpoint(AGY, f).deliver(batch('hi'), { wake: false })).toBe('pending');
    expect(f.keys('%2')).toEqual([]);

    f = new FakeTty();
    markBusy(FORUM, '%2');
    try {
      expect(await endpoint(AGY, f).deliver(batch('hi'), { wake: true })).toBe('pending');
    } finally {
      clearBusy(FORUM, '%2');
    }
    expect(f.keys('%2')).toEqual([]);

    f = new FakeTty();
    f.pane('%2').typed = 'my own words';
    expect(await endpoint(AGY, f).deliver(batch('hi'), { wake: true })).toBe('pending');
    expect(f.pane('%2').typed).toBe('my own words');
    expect(f.keys('%2')).toEqual([]);

    f = new FakeTty();
    f.clients.push({ pane: '%2', activity: Math.floor(f.clock / 1000) - 2 });
    expect(await endpoint(AGY, f).deliver(batch('hi'), { wake: true })).toBe('pending');
    expect(f.keys('%2')).toEqual([]);
  });

  it('never types text that starts with a slash: it would run as a command', async () => {
    const f = new FakeTty();
    expect(await endpoint(AGY, f).deliver(batch('/clear everything'), { wake: true })).toBe('pending');
    expect(await endpoint(CODEX, f).deliver(batch('  \n/quit'), { wake: true })).toBe('pending');
    expect(f.keys('%2')).toEqual([]);
    expect(f.keys('%3')).toEqual([]);
  });

  it('puts messages over 900 characters in a private file and types a pointer to it', async () => {
    const f = new FakeTty();
    const long = `<cross-session-message from="alice">\n${'x'.repeat(1000)}\n</cross-session-message>`;
    expect(await endpoint(AGY, f).deliver(batch(long), { wake: true })).toEqual({ via: 'keyboard' });
    const [typed] = f.pane('%2').submitted;
    const m = /^Messages for you are in (\S+); read it and answer as it says\.$/.exec(typed);
    expect(m).not.toBeNull();
    const file = m![1];
    // In a directory of its recipient's: an agent that lists it finds no one else's messages.
    expect(path.dirname(path.dirname(file))).toBe(path.join(ROOT, 'spill'));
    const h = new FakeTty();
    await endpoint(CODEX, h).deliver(batch(long), { wake: true });
    const other = /in (\S+);/.exec(h.pane('%3').submitted[0])![1];
    expect(path.dirname(other)).not.toBe(path.dirname(file));
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
    expect(fs.readFileSync(file, 'utf8')).toBe(`${long}\n`);
    expect((fs.statSync(file).mode & 0o777).toString(8)).toBe('600');
    // At the limit it is typed as it is.
    const g = new FakeTty();
    expect(await endpoint(AGY, g).deliver(batch('y'.repeat(900)), { wake: true })).toEqual({ via: 'keyboard' });
    expect(g.pane('%2').submitted).toEqual(['y'.repeat(900)]);
  });

  it('sweeps message files older than a day, wherever they lie, and nothing else', () => {
    const dir = path.join(ROOT, 'sweep');
    const put = (rel: string, hours: number): string => {
      const p = path.join(dir, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, 'x');
      const at = new Date(Date.now() - hours * 3600_000);
      fs.utimesSync(p, at, at);
      return p;
    };
    const old = [put('msg-1.txt', 25), put('gone-1/msg-2.txt', 30)];
    const kept = [put('msg-3.txt', 1), put('here-1/msg-4.txt', 23), put('notes.txt', 90), put('mine/notes.txt', 90)];
    sweepSpills(dir);
    expect(old.map((p) => fs.existsSync(p))).toEqual([false, false]);
    expect(kept.every((p) => fs.existsSync(p))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'gone-1'))).toBe(false);
  });

  it('fails, without pressing Enter, when someone comes to the box while it types', async () => {
    const f = new FakeTty();
    f.pane('%2').onType = (p) => {
      p.typed += 'wait';
    };
    expect(await endpoint(AGY, f).deliver(batch('hi there'), { wake: true })).toBe('failed');
    expect(f.pane('%2').submitted).toEqual([]);
  });

  describe('Claude Code', () => {
    it('writes to its socket when it may be woken, and never touches the box', async () => {
      const s = await listenSocket();
      try {
        const f = new FakeTty();
        f.sockets.add(s.path);
        const cc = record('work', { agent: 'claude', pane: '%1', agentPid: 201, tmuxSession: 'work', sock: s.path });
        // A person's draft in the box does not stand in the way.
        f.pane('%1').typed = 'my half-written thought';
        expect(await endpoint(cc, f).state()).toBe('idle');
        expect(await endpoint(cc, f).deliver(batch('<msg>hello</msg>'), { wake: true })).toEqual({ via: 'socket' });
        await until(() => s.lines.length === 1);
        expect(JSON.parse(s.lines[0]).message.content).toBe('<msg>hello</msg>');
        expect(f.keys('%1')).toEqual([]);
        expect(f.pane('%1').typed).toBe('my half-written thought');
      } finally {
        await s.close();
      }
    });

    it('takes a long message whole through its socket, and a file only past 64 KB', async () => {
      const s = await listenSocket();
      try {
        const f = new FakeTty();
        f.sockets.add(s.path);
        const cc = record('work', { agent: 'claude', pane: '%1', agentPid: 201, tmuxSession: 'work', sock: s.path });
        const long = `<msg>${'字'.repeat(20_000)}</msg>`;
        const spill = path.join(ROOT, 'spill-cc');
        const cce = new TtyEndpoint(FORUM, cc, { runner: f, spillDir: spill });
        expect(await cce.deliver(batch(long), { wake: true })).toEqual({ via: 'socket' });
        await until(() => s.lines.length === 1);
        expect(JSON.parse(s.lines[0]).message.content).toBe(long);
        expect(fs.existsSync(spill)).toBe(false);
        await cce.deliver(batch('字'.repeat(22_000)), { wake: true });
        await until(() => s.lines.length === 2);
        expect(JSON.parse(s.lines[1]).message.content).toMatch(/^Messages for you are in \S+; read it/);
      } finally {
        await s.close();
      }
    });

    it('gives the sender’s socket as the reply address when one Claude Code in a terminal sent it', async () => {
      const s = await listenSocket();
      const senderSock = path.join(ROOT, 'sender.sock');
      fs.writeFileSync(senderSock, '');
      try {
        const f = new FakeTty();
        f.sockets.add(s.path);
        f.sockets.add(senderSock);
        ensureStandingForum(FORUM);
        upsertMember(FORUM, {
          name: 'lead',
          kind: 'tty',
          tty: { agent: 'claude', pane: '%9', agentPid: 209, tmuxSession: 'lead', sock: senderSock },
        });
        const cc = record('work', { agent: 'claude', pane: '%1', agentPid: 201, tmuxSession: 'work', sock: s.path });
        const b = { posts: [], text: '[from lead · p00001] hi', senders: ['lead'] };
        expect(await endpoint(cc, f).deliver(b, { wake: true })).toEqual({ via: 'socket' });
        await until(() => s.lines.length === 1);
        expect(JSON.parse(s.lines[0]).from).toBe(`uds:${senderSock}`);
        // From anyone else (an agy, a clawo session), no address: it answers with clawo msg reply.
        await endpoint(cc, f).deliver({ ...b, senders: ['someone-else'] }, { wake: true });
        await until(() => s.lines.length === 2);
        expect(JSON.parse(s.lines[1]).from).toBeUndefined();
      } finally {
        await s.close();
      }
    });

    it('writes to its socket while it is in a turn; an idle one that may not be woken waits', async () => {
      const s = await listenSocket();
      try {
        const f = new FakeTty();
        f.sockets.add(s.path);
        const cc = record('work', { agent: 'claude', pane: '%1', agentPid: 201, tmuxSession: 'work', sock: s.path });
        expect(await endpoint(cc, f).deliver(batch('an answer to an answer'), { wake: false })).toBe('pending');
        markBusy(FORUM, '%1');
        try {
          expect(await endpoint(cc, f).state()).toBe('busy');
          expect(await endpoint(cc, f).deliver(batch('mid-turn'), { wake: false })).toEqual({ via: 'socket' });
        } finally {
          clearBusy(FORUM, '%1');
        }
        await until(() => s.lines.length === 1);
        expect(JSON.parse(s.lines[0]).message.content).toBe('mid-turn');
        expect(f.keys('%1')).toEqual([]);
      } finally {
        await s.close();
      }
    });

    it('falls back to the keyboard rules when its socket does not answer', async () => {
      const f = new FakeTty();
      const dead = path.join(ROOT, 'dead.sock');
      f.sockets.add(dead);
      const cc = record('work', { agent: 'claude', pane: '%1', agentPid: 201, tmuxSession: 'work', sock: dead });
      f.pane('%1').typed = 'a draft';
      expect(await endpoint(cc, f).deliver(batch('hello'), { wake: true })).toBe('pending');
      expect(f.keys('%1')).toEqual([]);
      f.pane('%1').typed = '';
      expect(await endpoint(cc, f).deliver(batch('hello'), { wake: true })).toEqual({ via: 'keyboard' });
      expect(f.pane('%1').submitted).toEqual(['hello']);
    });
  });

  it('hands a posted message over through a deliverer, recorded as typed', async () => {
    ensureStandingForum(FORUM);
    upsertMember(FORUM, { name: 'reviewer', kind: 'tty', tty: AGY.tty });
    const f = new FakeTty();
    const post = postMessage(FORUM, { from: 'alice', to: ['reviewer'], text: 'please look at the build' });
    const d = new Deliverer(FORUM, { expireMs: 3600_000 });
    try {
      d.add('reviewer', endpoint(AGY, f));
      await d.pump('reviewer');
      await until(() => f.pane('%2').submitted.length === 1);
    } finally {
      d.stop();
    }
    const [typed] = f.pane('%2').submitted;
    // As plainly as a person writes it: who and which message, then the text.
    expect(typed).toContain(`[from alice · ${post.id}] please look at the build`);
    expect(typed).not.toContain('cross-session-message');
    expect(typed).toContain(`clawo msg reply ${post.id}`);
    expect(typed).not.toContain('\n');
    expect(pendingFor(FORUM, 'reviewer').pending).toEqual([]);
    expect(messagesFor(FORUM, 'reviewer').map((m) => m.handed)).toEqual([true]);
    const delivered = forumRuntimeEvents(FORUM).filter((e) => e.type === 'delivered' && e.who === 'reviewer');
    expect(delivered.map((e) => (e.type === 'delivered' ? e.via : ''))).toEqual(['keyboard']);
  });
});

// ─── Who the caller is ──────────────────────────────────────────────────────

describe('ttyIdentity', () => {
  it('names the caller by its tmux session, as session:window when the session has another agent window', async () => {
    const f = new FakeTty();
    f.sockets.add('/tmp/cc-socks/201.sock');
    // Pane %1 (claude) and %2 (agy) share the session `work`; %1's window is named after its command.
    expect(await ttyIdentity({ runner: f, env: {}, pid: 211 })).toEqual({
      name: 'work:0',
      record: {
        name: 'work:0',
        kind: 'tty',
        tty: {
          agent: 'claude',
          pane: '%1',
          agentPid: 201,
          tmuxSession: 'work',
          window: '0',
          sock: '/tmp/cc-socks/201.sock',
        },
      },
    });
    expect((await ttyIdentity({ runner: f, env: {}, pid: 320 }))?.name).toBe('work:reviewer');
    expect((await ttyIdentity({ runner: f, env: {}, pid: 412 }))?.record.tty).toEqual({
      agent: 'codex',
      pane: '%3',
      agentPid: 402,
      tmuxSession: 'cx-build',
      window: '0',
    });
    expect((await ttyIdentity({ runner: f, env: {}, pid: 412 }))?.name).toBe('cx-build');
  });

  it('takes TA_NAME when set, and a session group by its name', async () => {
    const f = new FakeTty();
    expect((await ttyIdentity({ runner: f, env: { TA_NAME: 'writer' }, pid: 211 }))?.name).toBe('writer');
    expect((await ttyIdentity({ runner: f, env: {}, pid: 1102 }))?.name).toBe('team');
  });

  it('is nobody outside an interactive agent', async () => {
    const f = new FakeTty();
    expect(await ttyIdentity({ runner: f, env: {}, pid: 502 })).toBeUndefined();
    expect(await ttyIdentity({ runner: f, env: {}, pid: 221 })).toBeUndefined();
    expect(await ttyIdentity({ runner: f, env: {}, pid: 700 })).toBeUndefined();
  });
});

describe('what shows an agent at work', () => {
  it('reads agy’s spinner and the others’ esc to interrupt, and nothing else', async () => {
    const { workingOnScreen } = await import('../messaging/tty.js');
    expect(workingOnScreen('agy', '> do it\n⣯  Running command... 6s\n>\n')).toBe(true);
    expect(workingOnScreen('agy', '⡿  Syntax validation needed for evaluation\n')).toBe(true);
    // Idle: the answer, an empty box, a background-task list.
    expect(workingOnScreen('agy', '  ok\n>\n  ● [10:34:45] chain_tr6\nesc to cancel\n')).toBe(false);
    expect(workingOnScreen('codex', '• Working (10s • esc to interrupt)\n› Ask Codex\n')).toBe(true);
    expect(workingOnScreen('codex', '• ok\n  Worked for 31s • 16:24\n› Ask Codex\n')).toBe(false);
    expect(workingOnScreen('claude', '✻ Thinking… (esc to interrupt)\n❯ \n')).toBe(true);
  });

  it('takes an interactive Claude Code’s own record of its state', async () => {
    const { claudeSessionStatus } = await import('../messaging/tty.js');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-cc-status-'));
    fs.mkdirSync(path.join(home, '.claude', 'sessions'), { recursive: true });
    const put = (pid: number, status: string) =>
      fs.writeFileSync(path.join(home, '.claude', 'sessions', `${pid}.json`), JSON.stringify({ pid, status }));
    put(1, 'busy');
    put(2, 'shell');
    put(3, 'idle');
    put(4, 'something-new');
    expect([1, 2, 3, 4, 5].map((pid) => claudeSessionStatus(pid, home))).toEqual([
      'busy',
      'busy',
      'idle',
      undefined,
      undefined,
    ]);
    fs.rmSync(home, { recursive: true, force: true });
  });
});

// ─── Codex's shared app-server daemon ───────────────────────────────────────

/** TUI A started the daemon and holds it; a hook runs under the daemon, whichever TUI's thread it is for. */
const CODEX_DAEMON_PS = (bArgs: string) => `
    1     0 launchd          /sbin/launchd
  100     1 tmux             tmux new-session -s cx
  600   100 -zsh             -zsh
  601   600 codex            /opt/codex/bin/codex resume T-AAA
  602   601 codex            /h/.codex/packages/app-server-daemon/releases/0.177.1/bin/codex app-server daemon pid-update-loop
  603   602 codex            /h/.codex/packages/app-server-daemon/releases/0.177.1/bin/codex app-server --listen unix:// --managed-daemon
  604   603 sh               /bin/sh /h/.claw-orchestrator/bin/clawo-hook codex post
  605   604 node             node /x/cli.js hook codex post
  650   100 -zsh             -zsh
  651   650 codex            ${bArgs}
  660   100 -zsh             -zsh
  661   660 codex            codex exec --json fix it
`;

/** The daemon's socket, its listener and one connection per client, and each client's end of it (`lsof -F pfdn`). */
function daemonSockets(
  clients: number[],
  path = '/tmp/codex-daemon-501/abc',
  listed: readonly number[] = [601, 651, 661],
): string {
  const lines = ['p603', 'f7', 'd0xd7', 'n->0xd8', 'f28', 'd0xlisten', `n${path}`];
  clients.forEach((pid, i) => lines.push(`f${30 + i}`, `d0xconn${i}`, `n${path}`));
  // lsof lists only the processes asked for.
  for (const pid of [601, 651, 661].filter((p) => listed.includes(p))) {
    lines.push(`p${pid}`, 'f7', `d0xself${pid}`, `n->0xother${pid}`);
    const i = clients.indexOf(pid);
    if (i >= 0) lines.push('f40', `d0xclient${pid}`, `n->0xconn${i}`);
  }
  return lines.join('\n') + '\n';
}

class DaemonTty extends FakeTty {
  constructor(
    bArgs: string,
    private connected: number[],
    private sockPath?: string,
  ) {
    super();
    this.psOut = CODEX_DAEMON_PS(bArgs);
    const base = this.panes[0];
    this.panes = [
      { ...base, id: '%8', pid: 600, session: 'cx', windowId: '@8' },
      { ...base, id: '%9', pid: 650, session: 'cx', windowIndex: '1', windowId: '@9' },
      { ...base, id: '%10', pid: 660, session: 'cx', windowIndex: '2', windowId: '@10' },
    ];
  }
  async unixSockets(pids: readonly number[]): Promise<string> {
    this.calls.push(['lsof', ...pids.map(String)]);
    return daemonSockets(this.connected, this.sockPath, pids);
  }
  /** Seconds each process has run (`ps -o etime=`); unset: the runner cannot tell. */
  ran?: Record<number, string>;
  elapsed?: (pids: readonly number[]) => Promise<string>;
  runFor(ran: Record<number, string>): this {
    this.ran = ran;
    this.elapsed = async (pids) =>
      pids
        .filter((p) => this.ran![p])
        .map((p) => `${String(p).padStart(5)} ${this.ran![p]}`)
        .join('\n') + '\n';
    return this;
  }
}

/** A UUIDv7 made at `ms`, as Codex's thread ids are. */
function threadMadeAt(ms: number): string {
  const h = ms.toString(16).padStart(12, '0');
  return `${h.slice(0, 8)}-${h.slice(8)}-7000-8000-000000000000`;
}

describe("Codex's shared app-server daemon", () => {
  const B = '/opt/codex/bin/codex --dangerously-bypass-approvals-and-sandbox';

  it('tells the daemon from the TUIs and from one-shot servers', () => {
    expect(isCodexDaemon('/x/bin/codex app-server --listen unix:// --managed-daemon')).toBe(true);
    expect(isCodexDaemon('/x/bin/codex app-server daemon pid-update-loop')).toBe(true);
    expect(isCodexDaemon('codex app-server --listen stdio://')).toBe(false);
    expect(isCodexDaemon('codex resume T-AAA')).toBe(false);
    const t = parsePsTable(CODEX_DAEMON_PS(B));
    expect(codexDaemonOf(605, t)).toBe(603);
    expect(codexDaemonOf(661, t)).toBeUndefined();
  });

  it("finds a hook's TUI by its thread, not the TUI that started the daemon", async () => {
    // Only B is connected: its hook runs under A's daemon, with A's TMUX_PANE, and goes to B.
    const only = new DaemonTty(B, [651]);
    const t = parsePsTable(only.psOut);
    expect(await myAgentAndPane(t, { pid: 605, runner: only, codexThread: 'T-NEW' })).toEqual({
      agent: 'codex',
      pid: 651,
      pane: '%9',
      viaCodexDaemon: true,
    });
    // Both connected: the TUI started on the thread.
    const both = new DaemonTty('/opt/codex/bin/codex resume T-BBB', [601, 651]);
    const t2 = parsePsTable(both.psOut);
    expect((await myAgentAndPane(t2, { pid: 605, runner: both, codexThread: 'T-BBB' }))?.pane).toBe('%9');
    expect((await myAgentAndPane(t2, { pid: 605, runner: both, codexThread: 'T-AAA' }))?.pane).toBe('%8');
  });

  it('keeps the TUI a thread was found in while that TUI stays connected', async () => {
    const both = new DaemonTty(B, [601, 651]);
    const t = parsePsTable(both.psOut);
    // Found in B when it was alone on the daemon; A joined since.
    expect((await myAgentAndPane(t, { pid: 605, runner: both, codexThread: 'T-NEW', codexTui: 651 }))?.pane).toBe('%9');
    // A TUI no longer connected is no hint.
    const onlyA = new DaemonTty(B, [601, 661]);
    expect(
      await myAgentAndPane(parsePsTable(onlyA.psOut), { pid: 605, runner: onlyA, codexThread: 'T-NEW', codexTui: 651 }),
    ).toBeUndefined();
  });

  it('is nobody when the thread cannot be told to one TUI, so nothing goes to another pane', async () => {
    // Two TUIs, neither started on the thread.
    const both = new DaemonTty(B, [601, 651]);
    const t = parsePsTable(both.psOut);
    expect(await myAgentAndPane(t, { pid: 605, runner: both, codexThread: 'T-NEW' })).toBeUndefined();
    // One TUI, and a `codex exec` on the same daemon: the thread may be the exec's.
    const withExec = new DaemonTty(B, [651, 661]);
    const t2 = parsePsTable(withExec.psOut);
    expect(await myAgentAndPane(t2, { pid: 605, runner: withExec, codexThread: 'T-EXEC' })).toBeUndefined();
    // A command the agent runs knows its thread from CODEX_THREAD_ID.
    const shell = new DaemonTty('/opt/codex/bin/codex resume T-BBB', [601, 651]);
    expect(
      (await ttyIdentity({ runner: shell, pid: 605, env: { CODEX_THREAD_ID: 'T-BBB' } as NodeJS.ProcessEnv }))?.record
        .tty.pane,
    ).toBe('%9');
    // No thread known: never the TUI that started the daemon.
    const one = new DaemonTty(B, [651]);
    expect(await myAgentAndPane(parsePsTable(one.psOut), { pid: 605, runner: one })).toBeUndefined();
  });

  it('finds a TUI started on no named thread by the thread it made as it started', async () => {
    // A runs `codex resume T-AAA`; B was started as plain `codex` 1:04:48 ago and made its thread then.
    const both = new DaemonTty(B, [601, 651]).runFor({ 601: '02-04:52:05', 651: '01:04:48' });
    const t = parsePsTable(both.psOut);
    const bStart = both.clock - (64 * 60 + 48) * 1000;
    const bThread = threadMadeAt(bStart + 850);
    expect(await myAgentAndPane(t, { pid: 605, runner: both, codexThread: bThread })).toEqual({
      agent: 'codex',
      pid: 651,
      pane: '%9',
      viaCodexDaemon: true,
    });
    // A thread made later (`/new`, a sub-agent's) is not the one B started on.
    expect(
      await myAgentAndPane(t, { pid: 605, runner: both, codexThread: threadMadeAt(bStart + 60_000) }),
    ).toBeUndefined();
    // Nor one made before B started.
    expect(
      await myAgentAndPane(t, { pid: 605, runner: both, codexThread: threadMadeAt(bStart - 10_000) }),
    ).toBeUndefined();
    // A TUI started on a named thread made none: A's start says nothing, even at the same moment.
    const aStart = new DaemonTty(B, [601, 651]).runFor({ 601: '01:04:48', 651: '03:00:00' });
    expect(
      await myAgentAndPane(parsePsTable(aStart.psOut), { pid: 605, runner: aStart, codexThread: bThread }),
    ).toBeUndefined();
    // Two unnamed TUIs started together: which one made it cannot be told.
    const twin = new DaemonTty(B, [601, 651]).runFor({ 601: '01:04:48', 651: '01:04:48' });
    twin.psOut = twin.psOut.replace('/opt/codex/bin/codex resume T-AAA', B);
    expect(
      await myAgentAndPane(parsePsTable(twin.psOut), { pid: 605, runner: twin, codexThread: bThread }),
    ).toBeUndefined();
    // A `codex exec` on the daemon too: the thread may be the exec's.
    const withExec = new DaemonTty(B, [601, 651, 661]).runFor({ 601: '02-04:52:05', 651: '01:04:48' });
    expect(
      await myAgentAndPane(parsePsTable(withExec.psOut), { pid: 605, runner: withExec, codexThread: bThread }),
    ).toBeUndefined();
    // An id that carries no time.
    expect(await myAgentAndPane(t, { pid: 605, runner: both, codexThread: 'T-NEW' })).toBeUndefined();
  });

  it("runs lsof from where the system keeps it when a service's PATH leaves that out", () => {
    const at =
      (...files: string[]) =>
      (f: string) =>
        files.includes(f);
    // launchd's PATH with no /usr/sbin, macOS's lsof in it.
    expect(lsofCommand('/opt/homebrew/bin:/usr/bin:/bin', at('/usr/sbin/lsof'))).toBe('/usr/sbin/lsof');
    // One on PATH comes first.
    expect(lsofCommand('/opt/tools/bin:/usr/bin', at('/opt/tools/bin/lsof', '/usr/sbin/lsof'))).toBe(
      '/opt/tools/bin/lsof',
    );
    // Linux keeps it in /usr/bin.
    expect(lsofCommand('', at('/usr/bin/lsof'))).toBe('/usr/bin/lsof');
    // None anywhere: the bare name, which fails as before.
    expect(lsofCommand('/usr/bin', at())).toBe('lsof');
  });

  it('reads UUIDv7 times and ps elapsed times', () => {
    expect(new Date(uuidV7Time('01a289f3-b8ba-7000-8000-000000000000')!).toISOString()).toBe(
      '2026-12-18T16:19:40.858Z',
    );
    expect(uuidV7Time('T-NEW')).toBeUndefined();
    expect(uuidV7Time('01a289f3-b8ba-4000-8000-000000000000')).toBeUndefined();
    expect(parseEtime('01:04:48')).toBe(3888);
    expect(parseEtime('02-04:52:05')).toBe(2 * 86400 + 4 * 3600 + 52 * 60 + 5);
    expect(parseEtime(' 00:07')).toBe(7);
    expect(parseEtime('soon')).toBeUndefined();
  });
});

// ─── The agent's own channel ────────────────────────────────────────────────

describe("an agent's own channel: Codex's daemon, agy's agentapi", () => {
  const channelEnv = (exe: string): NodeJS.ProcessEnv =>
    ({
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:50146',
      ANTIGRAVITY_CSRF_TOKEN: 'tok-123',
      ANTIGRAVITY_AGENTAPI_EXE: exe,
      ANTIGRAVITY_CONVERSATION_ID: 'C-1',
    }) as NodeJS.ProcessEnv;

  it('agy: hands messages through its channel, its box and the draft in it untouched', async () => {
    const api = fakeAgentapi(fs.mkdtempSync(path.join(ROOT, 'agyapi-')));
    noteAgyChannel(FORUM, '%2', 301, channelEnv(api.exe));
    try {
      const f = new FakeTty();
      f.pane('%2').typed = 'my own words';
      const e = endpoint(AGY, f);
      // A draft does not keep it from being woken: the channel never touches the box.
      expect(await e.state()).toBe('idle');
      expect(await e.deliver(batch('hello agy'), { wake: true })).toEqual({ via: 'socket' });
      // In a turn, it reaches that turn, woken or not.
      markBusy(FORUM, '%2');
      try {
        expect(await e.deliver(batch('mid-turn'), { wake: false })).toEqual({ via: 'socket' });
      } finally {
        clearBusy(FORUM, '%2');
      }
      // Idle and not to be woken: it waits.
      expect(await e.deliver(batch('later'), { wake: false })).toBe('pending');
      expect(f.keys('%2')).toEqual([]);
      expect(f.pane('%2').typed).toBe('my own words');
      const log = fs.readFileSync(api.log, 'utf8');
      expect(log).toContain('hello agy');
      expect(log).toContain('mid-turn');
      expect(log).not.toContain('later');
    } finally {
      dropAgyChannel(FORUM, '%2');
    }
  });

  it('agy: a channel that fails is forgotten, and the box is next', async () => {
    const api = fakeAgentapi(fs.mkdtempSync(path.join(ROOT, 'agyapi-')), false);
    noteAgyChannel(FORUM, '%2', 301, channelEnv(api.exe));
    try {
      const f = new FakeTty();
      expect(await endpoint(AGY, f).deliver(batch('hello agy'), { wake: true })).toEqual({ via: 'keyboard' });
      expect(f.pane('%2').submitted).toEqual(['hello agy']);
      expect(fs.existsSync(agyChannelPath(FORUM, '%2'))).toBe(false);
    } finally {
      dropAgyChannel(FORUM, '%2');
    }
  });

  it('agy: a channel to a conversation it has left is not used', async () => {
    const api = fakeAgentapi(fs.mkdtempSync(path.join(ROOT, 'agyapi-')));
    noteAgyChannel(FORUM, '%2', 301, channelEnv(api.exe));
    fs.writeFileSync(`${agyChannelPath(FORUM, '%2')}.conv`, '301 C-2\n');
    try {
      const f = new FakeTty();
      f.pane('%2').typed = 'my own words';
      expect(await endpoint(AGY, f).state()).toBe('busy');
      expect(await endpoint(AGY, f).deliver(batch('hello'), { wake: true })).toBe('pending');
      expect(fs.existsSync(api.log)).toBe(false);
    } finally {
      dropAgyChannel(FORUM, '%2');
      fs.rmSync(`${agyChannelPath(FORUM, '%2')}.conv`, { force: true });
    }
  });

  it("Codex: starts a turn on, or steers, the thread its hooks found the TUI on, through the TUI's daemon", async () => {
    const d = await fakeCodexDaemon([{ id: 'T-HOOK', turns: [] }]);
    const threads = path.join(forumLocation(FORUM).store, 'codex-threads');
    fs.mkdirSync(threads, { recursive: true });
    fs.writeFileSync(path.join(threads, 'T-HOOK'), '%9 651\n');
    try {
      const f = new DaemonTty('/opt/codex/bin/codex --yolo', [601, 651], d.path);
      f.live.add(651);
      f.pane('%9').typed = 'half a thought';
      const cx = record('cx', { agent: 'codex', pane: '%9', agentPid: 651, tmuxSession: 'cx', window: '1' });
      const e = endpoint(cx, f);
      expect(await e.state()).toBe('idle');
      expect(await e.deliver(batch('hello codex'), { wake: true })).toEqual({ via: 'socket' });
      expect(d.calls.at(-1)).toMatchObject({ method: 'turn/start', params: { threadId: 'T-HOOK' } });
      d.threads['T-HOOK'].turns = [{ id: 'u9', status: 'inProgress' }];
      markBusy(FORUM, '%9');
      try {
        expect(await e.deliver(batch('by the way'), { wake: false })).toEqual({ via: 'socket' });
      } finally {
        clearBusy(FORUM, '%9');
      }
      expect(d.calls.at(-1)).toMatchObject({
        method: 'turn/steer',
        params: { threadId: 'T-HOOK', expectedTurnId: 'u9' },
      });
      expect(f.keys('%9')).toEqual([]);
      expect(f.pane('%9').typed).toBe('half a thought');
      // A TUI resumed on a thread needs no hook to have found it there.
      fs.rmSync(path.join(threads, 'T-HOOK'));
      const resumed = new DaemonTty('/opt/codex/bin/codex resume T-HOOK', [601, 651], d.path);
      resumed.live.add(651);
      d.threads['T-HOOK'].turns = [];
      expect(await endpoint(cx, resumed).state()).toBe('idle');
      expect(await endpoint(cx, resumed).deliver(batch('resumed'), { wake: true })).toEqual({ via: 'socket' });
      expect(d.calls.at(-1)).toMatchObject({ method: 'turn/start', params: { threadId: 'T-HOOK' } });
      // Its daemon gone: the box is next, and a draft there keeps it waiting.
      await d.close();
      expect(await e.deliver(batch('again'), { wake: true })).toBe('pending');
      expect(f.keys('%9')).toEqual([]);
    } finally {
      await d.close().catch(() => {});
      fs.rmSync(path.join(threads, 'T-HOOK'), { force: true });
    }
  });

  it('Grok (cg): agent detection, framed input box, wrapped typing, working screen, and hooks', async () => {
    const { workingOnScreen } = await import('../messaging/tty.js');
    const { hookOutput, hookMayHand, withGrokHooks, withoutGrokHooks } = await import('../messaging/hooks.js');

    const gkPs = parsePsTable(`
  800   100 -zsh             -zsh
  801   800 agent-host-2.0.2 grok --always-approve -r 04fcd27e-948f-4f96-b305-c73370d3a960
  810   801 grok             grok export 04fcd27e-948f-4f96-b305-c73370d3a960
  820   801 zsh              /bin/zsh -c clawo msg who
`);
    expect(agentOf(800, gkPs)).toEqual({ agent: 'grok', pid: 801 });
    expect(isOneShot('grok', 'grok --always-approve')).toBe(false);
    expect(isOneShot('grok', 'grok -p hello')).toBe(true);
    expect(isOneShot('grok', 'grok export 1234')).toBe(true);
    expect(isOneShot('grok', 'grok acp')).toBe(true);
    expect(isOneShot('grok', 'grok usage --json')).toBe(true);

    const grokScreen = (innerLines: string[], working = false): string =>
      [
        '     目录里只有一个文件：a.txt。                                          5:06 PM',
        '  ╭' + '─'.repeat(60) + '╮',
        ...innerLines.map((l, i) => `  │ ${i === 0 ? '❯ ' : '  '}${l.padEnd(56)} │`),
        '  ╰' + '─'.repeat(42) + ' Grok 4.7 (high) ─╯',
        working
          ? '  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts               [unified]'
          : '  Shift+Tab:mode  │  Ctrl+x:shortcuts                                  [unified]',
      ].join('\n');

    expect(boxStateOf(grokScreen(['']))).toBe('empty');
    expect(boxStateOf(grokScreen(['\x1b[2mAsk Grok anything…\x1b[0m']))).toBe('empty');
    expect(boxStateOf(grokScreen(['my draft text']))).toBe('draft');
    expect(workingOnScreen('grok', grokScreen([''], true))).toBe(true);
    expect(workingOnScreen('grok', grokScreen([''], false))).toBe(false);

    // Wrapped multi-line typing inside Grok's │ … │ frame: border pipes must not split the needle or fail boxHoldsOnly.
    let typed = '';
    let submitted = false;
    const runner: TtyRunner = {
      async tmux(args) {
        if (args[0] === 'capture-pane') {
          if (submitted || !typed) return grokScreen(['']);
          const mid = Math.floor(typed.length / 2);
          return grokScreen([typed.slice(0, mid), typed.slice(mid)]);
        }
        if (args[0] === 'send-keys') {
          if (args.includes('-l')) typed = args[args.length - 1];
          else if (args[args.length - 1] === 'Enter') submitted = true;
          return '';
        }
        if (args[0] === 'list-clients') return '';
        return null;
      },
      async ps() {
        return '';
      },
      exists: () => false,
      alive: () => true,
      now: () => 1_700_000_000_000,
      sleep: async () => {},
    };
    const msg = 'check the rotary offset on frame 16 and report the unit test status, then wait for review';
    expect(await typeText('%8', msg, runner)).toBe('sent');
    expect(submitted).toBe(true);

    const merged = withGrokHooks({}, '/bin/clawo-hook');
    expect(JSON.stringify(merged)).toContain('/bin/clawo-hook grok post');
    expect(withoutGrokHooks(merged)).toEqual({ hooks: {} });
    expect(hookMayHand('grok', 'post', {})).toBe(true);
    expect(hookOutput('grok', 'stop', 'hi')).toEqual({ decision: 'block', reason: 'hi' });
    // Grok discards an allowing UserPromptSubmit hook's output: nothing is handed there, so nothing is lost.
    expect(hookMayHand('grok', 'prompt', {})).toBe(false);
    expect(hookOutput('grok', 'prompt', 'hi')).toBeUndefined();
    // Its Stop also fires as the session ends; only a turn's own end takes messages.
    expect(hookMayHand('grok', 'stop', { reason: 'end_turn' })).toBe(true);
    expect(hookMayHand('grok', 'stop', {})).toBe(true);
    expect(hookMayHand('grok', 'stop', { reason: 'session_end' })).toBe(false);
    // Codex keeps its UserPromptSubmit hand-over.
    expect(hookMayHand('codex', 'prompt', {})).toBe(true);
  });
});
