/**
 * The engine hooks that hand an agent its messages without anyone typing: Antigravity (agy) and Codex
 * run a command at points of a turn and take what it prints into the conversation.
 *
 * - agy: `PreInvocation`, before each model call, injects the messages (`injectSteps`); `Stop`, as a
 *   turn ends, continues it with them (`decision: continue`).
 * - Codex: `PostToolUse`, after each tool call, and `UserPromptSubmit` add them as context
 *   (`additionalContext`); `Stop` continues the turn with them (`decision: block`).
 *
 * One shell shim, installed by `clawo hooks install` and registered for both, runs them. It does
 * nothing for a process that is no member — neither a clawo session's engine (`CLAWO_MEMBER_PENDING`)
 * nor an interactive agent in a tmux pane — and nothing when no message waits (a marker file,
 * markers.ts); only then does it start Node to hand the messages over. It also keeps an interactive
 * agent's busy marker, so a message is never typed into an agent in a turn.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { forumLocation } from '../kernel/forum/store.js';
import { standingForumId } from './standing.js';

export type HookEngine = 'agy' | 'codex' | 'grok';
/** The events: agy `pre` (PreInvocation) and `stop`; Codex & Grok `prompt` (UserPromptSubmit), `post` (PostToolUse), `stop`. */
export type HookEvent = 'pre' | 'stop' | 'prompt' | 'post';

/** The shim's path. */
export function shimPath(): string {
  return path.join(os.homedir(), '.claw-orchestrator', 'bin', 'clawo-hook');
}

/** The CLI the shim runs: the built `bin/cli.js` beside this module's tree. */
function cliPath(): string {
  const built = fileURLToPath(new URL('../../bin/cli.js', import.meta.url));
  if (fs.existsSync(built)) return built;
  throw new Error('clawo hooks need the built CLI (dist/bin/cli.js); run npm run build first');
}

const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The node the shim runs: a `node` on PATH that is this one (a stable link such as
 * /opt/homebrew/bin/node, which survives an upgrade), else this one's own path.
 */
export function stableNode(execPath = process.execPath, pathEnv = process.env.PATH ?? ''): string {
  let real: string;
  try {
    real = fs.realpathSync(execPath);
  } catch {
    return execPath;
  }
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'node');
    try {
      if (candidate !== real && fs.realpathSync(candidate) === real) return candidate;
    } catch {
      // Not there.
    }
  }
  return execPath;
}

/** The shim's text: a member test and a marker test in the shell, Node only when a message waits. */
export function shimText(node = stableNode(), cli = cliPath(), forumId = standingForumId()): string {
  const store = forumLocation(forumId).store;
  return `#!/bin/sh
# clawo's engine hook (agy, Codex): hands an agent the messages waiting for it on the standing forum.
# Installed by \`clawo hooks install\`. Usage: clawo-hook <agy|codex> <event>
ev=$2
if [ -n "$CLAWO_MEMBER_PENDING" ]; then
  m=$CLAWO_MEMBER_PENDING
elif [ -z "$CLAWO_HEADLESS" ] && [ -n "$TMUX_PANE" ]; then
  p=pane-\${TMUX_PANE#%}
  # Codex's TUIs share one app-server daemon, which runs every TUI's hooks with the TMUX_PANE of the TUI
  # that started it. The hook's own pane is the one its thread was found in (Node writes it down), and
  # Node finds it when nothing is written yet.
  # An agy sub-agent's model call (a /boost or /teamwork worker, running on after the root turn ended)
  # is not the agent in the pane: it marks no turn, and nothing is handed to it.
  if [ "$1" = agy ]; then
    in=$(cat)
    root=$(printf '%s\\n' "$in" | sed -n 's/.*"rootConversationId"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' | head -n 1)
    conv=$(printf '%s\\n' "$in" | sed -n 's/.*"conversationId"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' | head -n 1)
    if [ -n "$root" ] && [ "$root" != "$conv" ]; then echo '{}'; exit 0; fi
    # The conversation the pane's agy (the hook's parent) is on now: its channel (agy-channels/, written by
    # \`clawo msg\` run as one of its tool commands) is used only while that is the channel's conversation.
    c=\${ANTIGRAVITY_CONVERSATION_ID:-$conv}
    if [ -n "$c" ] && [ -e ${q(store)}/agy-channels/$p ]; then
      printf '%s %s\\n' "$PPID" "$c" > ${q(store)}/agy-channels/$p.conv 2>/dev/null
    fi
  fi
  if [ "$1" = codex ]; then
    case "$(ps -o args= -p $PPID 2>/dev/null)" in
      *app-server*|*code-mode-host*)
        in=$(cat)
        t=$(printf '%s\\n' "$in" | sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\\([A-Za-z0-9_-]*\\)".*/\\1/p' | head -n 1)
        c=${q(store)}/codex-threads/$t
        cp=; cpid=
        [ -n "$t" ] && [ -f "$c" ] && read -r cp cpid < "$c"
        if [ -n "$cpid" ] && kill -0 "$cpid" 2>/dev/null; then
          # Touched: the thread its TUI was last seen on is the one a message is started on.
          p=pane-\${cp#%}; touch "$c" 2>/dev/null
        elif [ "$cp" = - ] && [ -n "$(find "$c" -mmin -5 2>/dev/null)" ]; then
          echo '{}'; exit 0
        else
          printf '%s' "$in" | ${q(node)} ${q(cli)} hook "$1" "$ev" 2>/dev/null || echo '{}'
          exit 0
        fi ;;
    esac
  fi
  m=${q(store)}/pending/$p
  b=${q(store)}/busy/$p
  # An interactive agent in a turn is never typed into: its hooks say when it is in one, the marker
  # refreshed at every model call and tool call, so a long turn stays marked. \`true\`, not \`:\`: dash
  # (Linux's sh) exits on a failed redirection of a special builtin such as \`:\`.
  case "$ev" in
    pre|prompt|post) true > "$b" 2>/dev/null || { mkdir -p ${q(`${store}/busy`)} 2>/dev/null; true > "$b"; } ;;
    stop) rm -f "$b" ;;
  esac
else
  cat >/dev/null; echo '{}'; exit 0
fi
if [ ! -e "$m" ]; then [ -n "\${in+x}" ] || cat >/dev/null; echo '{}'; exit 0; fi
if [ -n "\${in+x}" ]; then
  printf '%s' "$in" | ${q(node)} ${q(cli)} hook "$1" "$ev" 2>/dev/null || echo '{}'
else
  ${q(node)} ${q(cli)} hook "$1" "$ev" 2>/dev/null || echo '{}'
fi
`;
}

/** What a hook prints to hand `text` over, by engine and event; undefined when this event hands nothing. */
export function hookOutput(engine: HookEngine, event: HookEvent, text: string): Record<string, unknown> | undefined {
  if (engine === 'agy') {
    if (event === 'pre') return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
    if (event === 'stop') return { decision: 'continue', reason: text };
    return undefined;
  }
  if (event === 'post') return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } };
  // Grok drops a UserPromptSubmit hook's output: it hands nothing there (hookMayHand).
  if (event === 'prompt' && engine === 'grok') return undefined;
  if (event === 'prompt') return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } };
  if (event === 'stop') return { decision: 'block', reason: text };
  return undefined;
}

/** Whether a hook may hand anything over on this payload: not a subagent's loop, not a turn that ended badly. */
export function hookMayHand(engine: HookEngine, event: HookEvent, payload: Record<string, unknown>): boolean {
  if (engine === 'agy') {
    const root = payload.rootConversationId;
    if (typeof root === 'string' && root && root !== payload.conversationId) return false;
    if (event === 'stop') {
      const reason = payload.terminationReason;
      if (reason !== undefined && reason !== null && reason !== '' && reason !== 'NO_TOOL_CALL') return false;
      if (payload.continuationActive === true) return false;
    }
    return event === 'pre' || event === 'stop';
  }
  if (engine === 'grok') {
    // Grok discards what an allowing UserPromptSubmit hook prints (no additionalContext), so a message handed
    // there would be lost: only a tool result and a stop take them. Its Stop also fires as the session ends,
    // with a `reason` other than `end_turn`; nothing is handed then.
    if (event === 'stop') {
      const reason = payload.reason;
      return reason === undefined || reason === null || reason === '' || reason === 'end_turn';
    }
    return event === 'post';
  }
  return event === 'post' || event === 'prompt' || event === 'stop';
}

/** How the handler gets the messages of the member it runs for. */
export interface HookClaimer {
  /** The messages waiting, rendered, now recorded handed over by the hook; undefined when none or not a member. */
  claim(engine: HookEngine): Promise<string | undefined>;
}

/** The claimer of a clawo session's engine: its session endpoint, with its token. */
export function sessionClaimer(env: NodeJS.ProcessEnv = process.env): HookClaimer | undefined {
  const url = env.CLAWO_MEMBER_URL;
  const token = env.CLAWO_MEMBER_TOKEN;
  if (!url || !token) return undefined;
  return {
    async claim() {
      const resp = await fetch(`${url}/hook/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: '{}',
        signal: AbortSignal.timeout(5_000),
      });
      const body = (await resp.json().catch(() => ({}))) as { ok?: boolean; text?: string };
      return body.ok && typeof body.text === 'string' && body.text ? body.text : undefined;
    },
  };
}

/** `clawo hook <engine> <event>`: read the payload, hand over what waits, print the engine's answer. */
export async function runHook(
  engine: HookEngine,
  event: HookEvent,
  payloadText: string,
  claimer: HookClaimer | undefined,
): Promise<string> {
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(payloadText || '{}') as Record<string, unknown>;
  } catch {
    return '{}';
  }
  if (!claimer || !hookMayHand(engine, event, payload)) return '{}';
  try {
    const text = await claimer.claim(engine);
    const out = text ? hookOutput(engine, event, text) : undefined;
    return out ? JSON.stringify(out) : '{}';
  } catch {
    return '{}';
  }
}

// ─── Install ────────────────────────────────────────────────────────────────

export const AGY_HOOKS = path.join(os.homedir(), '.gemini', 'config', 'hooks.json');
export const CODEX_HOOKS = path.join(os.homedir(), '.codex', 'hooks.json');
export const GROK_HOOKS = path.join(process.env.GROK_HOME || path.join(os.homedir(), '.grok'), 'hooks', 'clawo.json');
const AGY_KEY = 'clawo-messages';

function readJson(file: string): Record<string, unknown> {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(`${file} is not JSON: fix or move it first (${(err as Error).message})`);
  }
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.clawo-${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/** A copy of each file about to change, under ~/.claw-orchestrator/backups/hooks-<time>/. */
function backup(files: string[]): string {
  const dir = path.join(
    os.homedir(),
    '.claw-orchestrator',
    'backups',
    `hooks-${new Date().toISOString().replace(/[:.]/g, '-')}`,
  );
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of files)
    if (fs.existsSync(f)) fs.copyFileSync(f, path.join(dir, path.basename(path.dirname(f)) + '-' + path.basename(f)));
  return dir;
}

const isOurs = (command: unknown): boolean => typeof command === 'string' && command.includes('clawo-hook');

/** agy's hooks file with clawo's entry set (other entries kept). */
export function withAgyHooks(file: Record<string, unknown>, shim: string): Record<string, unknown> {
  return {
    ...file,
    [AGY_KEY]: {
      PreInvocation: [{ type: 'command', command: `${shim} agy pre`, timeout: 10 }],
      Stop: [{ type: 'command', command: `${shim} agy stop`, timeout: 10 }],
    },
  };
}

type CodexGroup = { matcher?: string; hooks: Array<{ type: string; command: string; timeout?: number }> };

/** Codex's hooks file with clawo's handlers merged in (every other group kept, ours replaced). */
export function withCodexHooks(file: Record<string, unknown>, shim: string): Record<string, unknown> {
  return withMatcherGroupHooks(file, shim, 'codex');
}

/** Grok CLI's global hooks file (~/.grok/hooks/clawo.json) using Claude/Codex-compatible matcher groups. */
export function withGrokHooks(file: Record<string, unknown>, shim: string): Record<string, unknown> {
  return withMatcherGroupHooks(file, shim, 'grok');
}

function withMatcherGroupHooks(
  file: Record<string, unknown>,
  shim: string,
  engine: 'codex' | 'grok',
): Record<string, unknown> {
  const hooks = { ...((file.hooks as Record<string, CodexGroup[]>) ?? {}) };
  const add = (event: string, arg: string) => {
    const kept = (hooks[event] ?? []).filter((g) => !g.hooks?.some((h) => isOurs(h.command)));
    hooks[event] = [...kept, { hooks: [{ type: 'command', command: `${shim} ${engine} ${arg}`, timeout: 10 }] }];
  };
  add('UserPromptSubmit', 'prompt');
  add('PostToolUse', 'post');
  add('Stop', 'stop');
  return { ...file, hooks };
}

export function withoutAgyHooks(file: Record<string, unknown>): Record<string, unknown> {
  const out = { ...file };
  delete out[AGY_KEY];
  return out;
}

export function withoutCodexHooks(file: Record<string, unknown>): Record<string, unknown> {
  const hooks: Record<string, CodexGroup[]> = {};
  for (const [event, groups] of Object.entries((file.hooks as Record<string, CodexGroup[]>) ?? {})) {
    const kept = groups.filter((g) => !g.hooks?.some((h) => isOurs(h.command)));
    if (kept.length) hooks[event] = kept;
  }
  return { ...file, hooks };
}

export const withoutGrokHooks = withoutCodexHooks;

/** A short-lived `codex app-server`, for trusting the hooks it lists. */
export interface CodexTrust {
  list(): Promise<Array<{ key: string; command: string; trustStatus?: string; currentHash?: string }>>;
  trust(state: Record<string, { trusted_hash: string }>): Promise<void>;
}

export async function codexTrust(): Promise<CodexTrust> {
  const { withCodexAppClient } = await import('../codex-app-client.js');
  const run = <T>(fn: (c: { request(m: string, p: unknown): Promise<unknown> }) => Promise<T>) =>
    withCodexAppClient({ cwd: os.homedir() }, fn);
  return {
    list: () =>
      run(async (c) => {
        const r = (await c.request('hooks/list', { cwds: [os.homedir()] })) as {
          data?: Array<{
            hooks?: Array<{ key: string; command?: string; trustStatus?: string; currentHash?: string }>;
          }>;
        };
        return (r.data ?? []).flatMap((e) =>
          (e.hooks ?? []).map((h) => ({
            key: h.key,
            command: h.command ?? '',
            ...(h.trustStatus ? { trustStatus: h.trustStatus } : {}),
            ...(h.currentHash ? { currentHash: h.currentHash } : {}),
          })),
        );
      }),
    trust: (state) =>
      run(async (c) => {
        await c.request('config/value/write', { keyPath: 'hooks.state', mergeStrategy: 'upsert', value: state });
      }),
  };
}

export interface InstallReport {
  shim: string;
  backup: string;
  agy: string;
  codex: string;
  grok: string;
  trusted: string[];
}

/** Install the shim and register it with agy, Codex and Grok (Codex's handlers trusted through its app-server). */
export async function installHooks(opts: { codex?: CodexTrust } = {}): Promise<InstallReport> {
  const shim = shimPath();
  const saved = backup([AGY_HOOKS, CODEX_HOOKS, GROK_HOOKS]);
  fs.mkdirSync(path.dirname(shim), { recursive: true });
  fs.writeFileSync(shim, shimText(), { mode: 0o755 });
  fs.chmodSync(shim, 0o755);
  writeJson(AGY_HOOKS, withAgyHooks(readJson(AGY_HOOKS), shim));
  writeJson(CODEX_HOOKS, withCodexHooks(readJson(CODEX_HOOKS), shim));
  writeJson(GROK_HOOKS, withGrokHooks(readJson(GROK_HOOKS), shim));
  const trusted: string[] = [];
  try {
    const codex = opts.codex ?? (await codexTrust());
    const listed = await codex.list();
    const state: Record<string, { trusted_hash: string }> = {};
    for (const h of listed) {
      if (isOurs(h.command) && h.trustStatus !== 'trusted' && h.currentHash) {
        state[h.key] = { trusted_hash: h.currentHash };
        trusted.push(h.key);
      }
    }
    if (trusted.length) await codex.trust(state);
  } catch (err) {
    trusted.push(`(not trusted: ${(err as Error).message}; trust them in Codex's hooks view)`);
  }
  return { shim, backup: saved, agy: AGY_HOOKS, codex: CODEX_HOOKS, grok: GROK_HOOKS, trusted };
}

/** Take clawo's entries out of all three files and remove the shim. */
export function uninstallHooks(): { backup: string } {
  const saved = backup([AGY_HOOKS, CODEX_HOOKS, GROK_HOOKS]);
  if (fs.existsSync(AGY_HOOKS)) writeJson(AGY_HOOKS, withoutAgyHooks(readJson(AGY_HOOKS)));
  if (fs.existsSync(CODEX_HOOKS)) writeJson(CODEX_HOOKS, withoutCodexHooks(readJson(CODEX_HOOKS)));
  if (fs.existsSync(GROK_HOOKS)) {
    const rest = withoutGrokHooks(readJson(GROK_HOOKS));
    const hooksObj = (rest.hooks as Record<string, unknown> | undefined) ?? {};
    if (Object.keys(hooksObj).length === 0 && Object.keys(rest).every((k) => k === 'hooks')) {
      fs.rmSync(GROK_HOOKS, { force: true });
    } else {
      writeJson(GROK_HOOKS, rest);
    }
  }
  fs.rmSync(shimPath(), { force: true });
  return { backup: saved };
}

/** What is installed, and how long the shim takes when it has nothing to do. */
export function hooksStatus(): { shim: boolean; agy: boolean; codex: boolean; grok: boolean; idleMs?: number } {
  const shim = shimPath();
  const agy = !!readJson(AGY_HOOKS)[AGY_KEY];
  const codex = Object.values((readJson(CODEX_HOOKS).hooks as Record<string, CodexGroup[]>) ?? {}).some((gs) =>
    gs.some((g) => g.hooks?.some((h) => isOurs(h.command))),
  );
  const grok = Object.values((readJson(GROK_HOOKS).hooks as Record<string, CodexGroup[]>) ?? {}).some((gs) =>
    gs.some((g) => g.hooks?.some((h) => isOurs(h.command))),
  );
  let idleMs: number | undefined;
  if (fs.existsSync(shim)) {
    const env = { ...process.env, CLAWO_HEADLESS: '1' } as NodeJS.ProcessEnv;
    delete env.CLAWO_MEMBER_PENDING;
    // The best of a few runs: the first pays for starting a process from Node, not for the shim.
    for (let i = 0; i < 5; i++) {
      const t = process.hrtime.bigint();
      execFileSync(shim, ['agy', 'pre'], { input: '{}', env, timeout: 5_000 });
      const ms = Number(process.hrtime.bigint() - t) / 1e6;
      idleMs = idleMs === undefined ? ms : Math.min(idleMs, ms);
    }
  }
  return { shim: fs.existsSync(shim), agy, codex, grok, ...(idleMs !== undefined ? { idleMs } : {}) };
}
