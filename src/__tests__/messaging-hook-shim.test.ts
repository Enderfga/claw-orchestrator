/**
 * The hook shim under Codex's shared app-server daemon: the daemon runs every TUI's hooks with the
 * TMUX_PANE of the TUI that started it, so the shim takes a hook's pane from its thread instead.
 * Runs the generated shell script for real, with a stand-in for Node that records how it was called.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { forumLocation } from '../kernel/forum/store.js';
import { shimText } from '../messaging/hooks.js';

const FORUM = 'fm-shim-test';
const store = forumLocation(FORUM).store;
let dir: string;
let shim: string;
let nodeLog: string;

const payload = (thread: string) => JSON.stringify({ session_id: thread, hook_event_name: 'PostToolUse' });

/** The shells the shim runs under: macOS's sh is bash, Linux's is often dash. */
const SHELLS = ['/bin/sh', '/bin/dash', '/usr/bin/dash'].filter((sh) => fs.existsSync(sh));
let shell = '/bin/sh';

/** Run the shim for a Codex event, its parent's command line naming `parent` (the daemon or not). */
function run(event: string, input: string, parent: string, engine = 'codex'): string {
  // `; :` keeps the shell from exec-ing the shim, so the shell is its parent.
  const r = spawnSync('/bin/sh', ['-c', `${shell} "${shim}" ${engine} ${event}; :`, parent], {
    input,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMUX_PANE: '%8' },
  });
  return r.stdout.trim();
}

const busy = (pane: string) => fs.existsSync(path.join(store, 'busy', `pane-${pane}`));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clawo-shim-'));
  nodeLog = path.join(dir, 'node.log');
  const node = path.join(dir, 'node');
  fs.writeFileSync(node, `#!/bin/sh\n{ echo "ARGS $*"; cat; echo; } >> "${nodeLog}"\necho '{"from":"node"}'\n`, {
    mode: 0o755,
  });
  shim = path.join(dir, 'clawo-hook');
  fs.writeFileSync(shim, shimText(node, '/x/cli.js', FORUM), { mode: 0o755 });
  fs.rmSync(store, { recursive: true, force: true });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(store, { recursive: true, force: true });
});

describe.each(SHELLS)("the hook shim under Codex's daemon, run by %s", (sh) => {
  beforeEach(() => {
    shell = sh;
  });

  it('hands an unknown thread to Node with its payload, marking no pane', () => {
    expect(run('post', payload('T-NEW'), 'codex app-server --managed-daemon')).toBe('{"from":"node"}');
    const log = fs.readFileSync(nodeLog, 'utf8');
    expect(log).toContain('ARGS /x/cli.js hook codex post');
    expect(log).toContain('"session_id":"T-NEW"');
    // TMUX_PANE is the daemon starter's pane: nothing is marked on it.
    expect(busy('8')).toBe(false);
  });

  it("marks the thread's own pane from what Node wrote down, and starts no Node with nothing waiting", () => {
    fs.mkdirSync(path.join(store, 'codex-threads'), { recursive: true });
    fs.writeFileSync(path.join(store, 'codex-threads', 'T-B'), `%9 ${process.pid}\n`);
    expect(run('post', payload('T-B'), 'codex app-server --managed-daemon')).toBe('{}');
    expect(busy('9')).toBe(true);
    expect(busy('8')).toBe(false);
    expect(fs.existsSync(nodeLog)).toBe(false);
    // A message waits for that pane: Node gets the payload.
    fs.mkdirSync(path.join(store, 'pending'), { recursive: true });
    fs.writeFileSync(path.join(store, 'pending', 'pane-9'), '');
    expect(run('stop', payload('T-B'), 'codex app-server --managed-daemon')).toBe('{"from":"node"}');
    expect(busy('9')).toBe(false);
    expect(fs.readFileSync(nodeLog, 'utf8')).toContain('"session_id":"T-B"');
  });

  it('touches the thread it found its TUI by: the thread last seen is the one a message starts on', () => {
    const file = path.join(store, 'codex-threads', 'T-B');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `%9 ${process.pid}\n`);
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(file, old, old);
    expect(run('post', payload('T-B'), 'codex app-server --managed-daemon')).toBe('{}');
    expect(fs.statSync(file).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
  });

  it('asks Node again when the TUI written down is gone, and not while a thread was just found unknowable', () => {
    fs.mkdirSync(path.join(store, 'codex-threads'), { recursive: true });
    fs.writeFileSync(path.join(store, 'codex-threads', 'T-GONE'), '%9 999999\n');
    expect(run('post', payload('T-GONE'), 'codex app-server --managed-daemon')).toBe('{"from":"node"}');
    fs.writeFileSync(path.join(store, 'codex-threads', 'T-AMBIG'), '-\n');
    fs.rmSync(nodeLog, { force: true });
    expect(run('post', payload('T-AMBIG'), 'codex app-server --managed-daemon')).toBe('{}');
    expect(fs.existsSync(nodeLog)).toBe(false);
    expect(busy('8')).toBe(false);
  });

  it('keeps TMUX_PANE where no daemon ran the hook', () => {
    expect(run('post', payload('T-X'), 'codex resume T-X')).toBe('{}');
    expect(busy('8')).toBe(true);
    expect(run('stop', payload('T-X'), 'codex resume T-X')).toBe('{}');
    expect(busy('8')).toBe(false);
  });
});

describe.each(SHELLS)('the hook shim for agy, run by %s', (sh) => {
  beforeEach(() => {
    shell = sh;
  });
  const agy = (conv: string, root?: string) =>
    JSON.stringify({ conversationId: conv, ...(root ? { rootConversationId: root } : {}) });

  it("leaves a sub-agent's model call alone: no busy pane, nothing handed over", () => {
    fs.mkdirSync(path.join(store, 'pending'), { recursive: true });
    fs.writeFileSync(path.join(store, 'pending', 'pane-8'), '');
    // A /boost worker still running after the root turn ended: the root is idle.
    expect(run('pre', agy('c-worker', 'c-root'), 'agy', 'agy')).toBe('{}');
    expect(busy('8')).toBe(false);
    expect(fs.existsSync(nodeLog)).toBe(false);
  });

  it("marks the pane for the root conversation's calls and hands it what waits", () => {
    expect(run('pre', agy('c-root', 'c-root'), 'agy', 'agy')).toBe('{}');
    expect(busy('8')).toBe(true);
    expect(run('stop', agy('c-root'), 'agy', 'agy')).toBe('{}');
    expect(busy('8')).toBe(false);
    fs.mkdirSync(path.join(store, 'pending'), { recursive: true });
    fs.writeFileSync(path.join(store, 'pending', 'pane-8'), '');
    expect(run('pre', agy('c-root', 'c-root'), 'agy', 'agy')).toBe('{"from":"node"}');
    expect(fs.readFileSync(nodeLog, 'utf8')).toContain('ARGS /x/cli.js hook agy pre');
    expect(fs.readFileSync(nodeLog, 'utf8')).toContain('"conversationId":"c-root"');
  });

  it("keeps beside the pane's agy channel the conversation its agy is on, and only when there is a channel", () => {
    const channel = path.join(store, 'agy-channels', 'pane-8');
    expect(run('pre', agy('c-root', 'c-root'), 'agy', 'agy')).toBe('{}');
    expect(fs.existsSync(`${channel}.conv`)).toBe(false);
    fs.mkdirSync(path.dirname(channel), { recursive: true });
    fs.writeFileSync(channel, 'pid=1\n');
    expect(run('pre', agy('c-root', 'c-root'), 'agy', 'agy')).toBe('{}');
    expect(fs.readFileSync(`${channel}.conv`, 'utf8')).toMatch(/^\d+ c-root\n$/);
    // A sub-agent's call says nothing about the pane's conversation.
    expect(run('pre', agy('c-worker', 'c-root'), 'agy', 'agy')).toBe('{}');
    expect(fs.readFileSync(`${channel}.conv`, 'utf8')).toMatch(/^\d+ c-root\n$/);
    // `/new`: the next call is on another conversation.
    expect(run('pre', agy('c-new'), 'agy', 'agy')).toBe('{}');
    expect(fs.readFileSync(`${channel}.conv`, 'utf8')).toMatch(/^\d+ c-new\n$/);
  });
});
