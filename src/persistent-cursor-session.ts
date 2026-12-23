/**
 * Persistent Cursor Session — wraps `cursor-agent` CLI
 *
 * Like Codex/Gemini, each send() spawns a new `cursor-agent` process in
 * headless print mode. Cursor CLI supports `--output-format stream-json`
 * which provides NDJSON events similar to Gemini's stream protocol.
 *
 * The "session" is persistent in the same sense as Codex:
 *   - Working directory carries accumulated code changes across sends
 *   - Stats, history, and cost are tracked continuously
 *   - Consistent lifecycle semantics (start/stop/pause/resume)
 */

import type { ChildProcess } from 'node:child_process';
import { LineReader } from './line-reader.js';
import { killEngineTree, spawnEngine } from './engine-spawn.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type {
  AgentDefinition,
  ContextBreakdown,
  EffortLevel,
  EngineCommand,
  SessionConfig,
  SessionSendOptions,
  StreamEvent,
  TurnResult,
  GoalSessionOpen,
} from './types.js';
import { getContextWindow, getModelPricing } from './models.js';
import { sanitizeSecrets } from './sanitize.js';
import { SESSION_EVENT, TURN_TIMEOUT_MS } from './constants.js';
import { BaseOneShotSession } from './base-oneshot-session.js';
import { CursorConfigMirror, cursorConfigHome } from './cursor-config-dir.js';
import { cursorMcpAllowRules, holdTempDir, removeTempDir, writeCursorMcpPlugin } from './mcp-servers.js';
import { cursorModelForEffort, cursorModelIds, cursorPricingModel } from './cursor-models.js';

export { cursorPricingModel };
import { listCursorCommands } from './cursor-commands.js';
import { CursorGoalSession, CursorNativeGoalUnavailable } from './cursor-goal-session.js';
import {
  GROK_SANDBOX_NOT_APPLIED_RE,
  GROK_SANDBOX_PROFILES,
  generatedMediaFields,
  grokEffort,
  grokGeneratedMedia,
  grokSandboxRefusal,
  grokCliKindOf,
  readGrokCliKind,
  resolvedBinPath,
  type GrokCliKind,
  type GrokMedia,
} from './grok-cli.js';
import type { NativeModes } from './modes.js';
// The `cursor` ACP preset's extension (its own config directory, its todo list as the plan).
import './cursor-acp-extension.js';

/**
 * The modes the Cursor CLI runs itself, on its own build only: the unified Grok
 * CLI that `cursor-agent` may run instead has none of these commands, and
 * refuses a native goal. `/best-of-n` works in worktrees under `~/.cursor`,
 * outside clawo's sandbox. None is measured end to end.
 */
export const CURSOR_NATIVE_MODES: NativeModes = {
  'best-of-n': { command: 'best-of-n', completes: 'turn', readOnlyOk: false, verified: false, note: 'not measured' },
  review: { command: 'multi-model-review', completes: 'turn', readOnlyOk: true, verified: false, note: 'not measured' },
  goal: { command: 'goal', completes: 'turn', readOnlyOk: false, verified: false, note: "the Cursor CLI's own /goal" },
};

/**
 * Enforced read-only for Cursor Agent.
 *
 * `--mode plan` is NOT a permission boundary — Cursor's docs say the mode
 * "influences how the agent approaches tasks rather than enforcing permissions",
 * and it was verified empirically to let an adversarial prompt write files
 * (edit-tool calls went through). Cursor's ACTUAL enforcement is the permission
 * config (`.cursor/cli.json`): "Deny rules take precedence over allow rules",
 * and a `deny` was verified to hold even under `--force` and even against a
 * repo that ships a permissive config of its own.
 *
 * `allow: []` means default-allow, so read / grep / search / list still work;
 * only the write vectors are denied. We write this config into a throwaway temp
 * dir and run Cursor with that dir as its process cwd (Cursor reads the config
 * from cwd) while pointing `--workspace` at the real project — so the user's
 * repository is never touched.
 */
const READ_ONLY_CLI_CONFIG = JSON.stringify({
  permissions: { allow: [], deny: ['Write(**)', 'Edit(**)', 'Shell(**)'] },
});

/** A message that starts a Cursor `/loop` (an interval and a prompt; a bare `/loop` only prints its usage). */
export function isCursorLoopCommand(message: string): boolean {
  return /^\/loop\s+\S/.test(message.trimStart());
}

/** A message that sets a Cursor goal (`/goal <objective>`). */
export function isCursorGoalCommand(message: string): boolean {
  return /^\/goal\s+\S/.test(message.trimStart());
}

/**
 * The plan a `createPlanToolCall` carries, as markdown. In plan mode the plan is
 * the turn's whole answer and Cursor writes no text beside it.
 */
export function cursorPlanText(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const plan = str(args.plan);
  const name = str(args.name);
  const overview = str(args.overview);
  const todos = (Array.isArray(args.todos) ? args.todos : []).flatMap((t) => {
    const todo = t as Record<string, unknown>;
    const text = str(todo.content) || str(todo.title) || str(todo.text) || str(todo.description);
    if (!text) return [];
    const done = /complete|done/i.test(str(todo.status));
    return [`- [${done ? 'x' : ' '}] ${text}`];
  });
  const parts = [
    ...(name && !plan.startsWith('#') ? [`## ${name}`] : []),
    ...(overview ? [overview] : []),
    ...(plan ? [plan] : []),
    ...(todos.length ? [todos.join('\n')] : []),
  ];
  return parts.length ? parts.join('\n\n') : undefined;
}

/** The most of a plan file a turn's reply takes. */
const PLAN_FILE_MAX_CHARS = 200_000;

/**
 * The `function` entry of a tool call, in the shape the unified Grok CLI writes
 * for most tools (2.0.13): `{ function: { name, arguments: "<json>", result } }`,
 * where the Cursor CLI writes `{ <kind>ToolCall: { args, result } }`. Its
 * arguments parsed; undefined for any other shape.
 */
export function cursorFunctionCall(
  toolCall: unknown,
): { name: string; args: Record<string, unknown>; result?: Record<string, unknown> } | undefined {
  const fn = (toolCall as { function?: unknown } | undefined)?.function as
    | { name?: unknown; arguments?: unknown; result?: unknown }
    | undefined;
  if (!fn || typeof fn.name !== 'string' || !fn.name) return undefined;
  let args: Record<string, unknown> = {};
  if (typeof fn.arguments === 'string') {
    try {
      const parsed = JSON.parse(fn.arguments) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
    } catch {
      // Arguments that are not JSON carry nothing to read.
    }
  } else if (fn.arguments && typeof fn.arguments === 'object') {
    args = fn.arguments as Record<string, unknown>;
  }
  const result = fn.result && typeof fn.result === 'object' ? (fn.result as Record<string, unknown>) : undefined;
  return { name: fn.name, args, ...(result ? { result } : {}) };
}

/**
 * A plan file's todos and body: `name`, `overview` and `todos` (`content`,
 * `status`) in its front matter, the plan as markdown after it.
 */
export function parseCursorPlanFile(text: string): { body: string; todos: Array<Record<string, string>> } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { body: text.trim(), todos: [] };
  const unquote = (v: string): string => {
    const t = v.trim();
    if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
      try {
        return t.startsWith('"') ? (JSON.parse(t) as string) : t.slice(1, -1).replace(/''/g, "'");
      } catch {
        return t.slice(1, -1);
      }
    }
    return t;
  };
  const todos: Array<Record<string, string>> = [];
  let inTodos = false;
  for (const line of m[1].split(/\r?\n/)) {
    if (/^\S/.test(line)) inTodos = /^todos:\s*$/.test(line);
    if (!inTodos) continue;
    const item = /^\s*-\s+(\w+):\s*(.*)$/.exec(line);
    if (item) {
      todos.push({ [item[1]]: unquote(item[2]) });
      continue;
    }
    const field = /^\s+(\w+):\s*(.*)$/.exec(line);
    if (field && todos.length) todos[todos.length - 1][field[1]] = unquote(field[2]);
  }
  return { body: m[2].trim(), todos };
}

/**
 * The plan a unified Grok CLI turn wrote: its `CreatePlan` call carries only the
 * plan's name and overview, and the plan itself goes to the file its result
 * names (`planUri`, a `file:` URL under `~/.cursor/plans/`). Read from there,
 * up to `PLAN_FILE_MAX_CHARS`; the name and overview alone when it cannot be.
 */
export function cursorFunctionPlanText(toolCall: unknown): string | undefined {
  const call = cursorFunctionCall(toolCall);
  if (!call || call.name !== 'CreatePlan') return undefined;
  const uri = (call.result?.success as { planUri?: unknown } | undefined)?.planUri;
  let file: { body: string; todos: Array<Record<string, string>> } | undefined;
  if (typeof uri === 'string' && uri.startsWith('file:') && /\.md$/i.test(uri)) {
    try {
      const text = fs.readFileSync(new URL(uri), 'utf8');
      file = parseCursorPlanFile(text.length > PLAN_FILE_MAX_CHARS ? text.slice(0, PLAN_FILE_MAX_CHARS) : text);
    } catch {
      // The file is gone or unreadable: the call's own arguments are what is left.
    }
  }
  return cursorPlanText({
    ...call.args,
    ...(file?.body ? { plan: file.body } : {}),
    ...(file?.todos.length ? { todos: file.todos } : {}),
  });
}

/**
 * The image or video a completed tool call saved, from either shape: the Cursor
 * CLI's `generateImageToolCall` (`args.description`, `result.success.filePath`
 * beside the image data) and `generateVideoToolCall` (`result.success.filePath`
 * and its duration) — 2026.12.04, measured for images, read from its schema for
 * videos — or the unified Grok CLI's `function` call (`image_gen`, the video
 * tools; see `grokGeneratedMedia`). Undefined for any other call.
 */
export function cursorGeneratedMedia(toolCall: unknown): GrokMedia | undefined {
  const call = toolCall as Record<string, { args?: Record<string, unknown>; result?: unknown }> | undefined;
  if (!call || typeof call !== 'object') return undefined;
  for (const [key, kind] of [
    ['generateImageToolCall', 'image'],
    ['generateVideoToolCall', 'video'],
  ] as const) {
    const entry = call[key];
    if (!entry) continue;
    const filePath = (entry.result as { success?: { filePath?: unknown } } | undefined)?.success?.filePath;
    if (typeof filePath !== 'string' || !filePath) return undefined;
    const prompt = entry.args?.description ?? entry.args?.prompt;
    return { kind, path: filePath, ...(typeof prompt === 'string' && prompt ? { prompt } : {}) };
  }
  const fn = cursorFunctionCall(call);
  if (!fn) return undefined;
  return grokGeneratedMedia((fn.result as { success?: unknown } | undefined)?.success, fn.args.prompt);
}

/**
 * A Cursor plugin directory holding the session's `agents` as Cursor subagents
 * (`agents/<name>.md`: front matter with the name and description, the prompt
 * as the body), loaded with `--plugin-dir`. A `model` given for an agent goes
 * in its front matter; Cursor runs a subagent only on the models it allows for
 * subagents.
 */
export function writeCursorAgentsPlugin(dir: string, agents: Record<string, AgentDefinition>): void {
  fs.mkdirSync(path.join(dir, '.cursor-plugin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.cursor-plugin', 'plugin.json'), JSON.stringify({ name: 'clawo-agents' }));
  for (const [name, def] of Object.entries(agents)) {
    const file = name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
    const front = [
      `name: ${JSON.stringify(name)}`,
      ...(def.description ? [`description: ${JSON.stringify(def.description)}`] : []),
      ...(typeof def.model === 'string' && def.model ? [`model: ${JSON.stringify(def.model)}`] : []),
    ];
    fs.writeFileSync(path.join(dir, 'agents', `${file}.md`), `---\n${front.join('\n')}\n---\n${def.prompt}\n`);
  }
}

/** Internal send option: a native goal process (`CursorGoalSession`), which may run `/goal`. */
type CursorSendOptions = SessionSendOptions & { goalRun?: boolean };

/** After a `/loop` has started its background shell, this long without output ends the send's turn. */
export const CURSOR_LOOP_SETTLE_MS = 15_000;

/**
 * Whether `bin` runs a stock Grok CLI — one without Cursor's harness, which
 * refuses what a Cursor turn passes (`--mode`: "only supported when the session
 * runs on the daemon", 1.0.104). The unified Grok CLI, which the Cursor CLI
 * switches its commands to, runs Cursor turns (see `grok-cli.ts`). Read only
 * after a turn failed.
 */
export async function cursorRunsGrok(bin: string): Promise<boolean> {
  return (await readGrokCliKind(bin)) === 'grok';
}

/** The error a Cursor turn ends with when `bin` runs a stock Grok CLI. */
export function cursorRunsGrokError(bin: string): Error {
  return new Error(
    `${bin} runs a stock Grok CLI, which cannot run Cursor turns. ` +
      'Point it back at the Cursor CLI (`cursor-agent update --channel cursor`) or the unified Grok CLI ' +
      '(`cursor-agent update --channel grok`), or run the session on the grok engine.',
  );
}

/** How long `listCommands` reuses what Cursor listed. */
const COMMANDS_TTL_MS = 5 * 60_000;
/** How long an interrupted process gets to write its final result before it is killed. */
const INTERRUPT_GRACE_MS = 10_000;
/**
 * A `/loop` is ended once its stream has been quiet this long: Cursor writes its
 * usage when signalled while it waits for the next tick, not mid-request
 * (2026.11.22, measured).
 */
const LOOP_IDLE_MS = 8_000;
/** How long an interrupted loop may take to go quiet before it is ended anyway. */
const LOOP_STOP_WAIT_MS = 60_000;

/** One `cursor-agent -p` process and what it has said so far. */
interface CursorRun {
  proc: ChildProcess;
  /** The send's reply. */
  text: string;
  /** A native goal process: its usage spans many requests. */
  goal: boolean;
  /** The process runs a `/loop`: each tick is a turn of its own. */
  loop: boolean;
  /** A background shell is running (a loop's ticker). */
  armed: boolean;
  /** The send has returned; what follows is engine turns. */
  detached: boolean;
  /** The reply of the engine turn now running, after the send returned. */
  tickText: string;
  tickStartedAt: number;
  toolsInFlight: number;
  /** When the process last wrote a line. */
  lastEventAt: number;
  /** Usage arrived since the last engine turn was reported. */
  usageSinceTick: boolean;
  /** Ended by `interruptRun()`: the output is still read, and the turn is not a success. */
  interrupted: boolean;
  /** Images and videos the process's tools saved, returned on the send result. */
  media: GrokMedia[];
}

// ─── PersistentCursorSession ────────────────────────────────────────────────

export class PersistentCursorSession extends BaseOneShotSession {
  /** `/<command> <args>` in a message runs a Cursor command or skill. */
  readonly commandStyle = 'text' as const;
  /** Every process takes its own `--model`, so one send can run on another model. */
  readonly perSendModel = true;
  /** A `plan` send runs `--mode plan`. */
  readonly planPerSend = true;
  readonly readOnlyMode =
    "Cursor's Ask mode (--mode ask) and a deny-all-writes .cursor/cli.json; on the unified Grok CLI, its OS sandbox (--sandbox read-only)";
  readonly mediaGeneration = {
    images:
      "Cursor's image tool (GenerateImage; image_gen on the unified Grok CLI), when the account has image generation",
    videos:
      "Cursor's video tool (GenerateVideo; the unified Grok CLI's video tools), when the account has video generation",
  } as const;

  /**
   * The Cursor CLI's own modes, while `cursor-agent` runs that build (or its build is
   * not known yet: a command it lacks is refused against its listing before it runs);
   * none on the unified Grok CLI.
   */
  get nativeModes(): NativeModes {
    const kind = this._cliKind?.kind ?? this._versionKind;
    return kind === undefined || kind === 'cursor' ? CURSOR_NATIVE_MODES : {};
  }

  /** The build a `--version` line names, for a session described before its first turn reads it. */
  applyEngineVersion(version: string | undefined): void {
    const kind = version ? grokCliKindOf(version) : 'unknown';
    this._versionKind = kind === 'unknown' ? undefined : kind;
  }

  /** The build `applyEngineVersion` was given. */
  private _versionKind?: GrokCliKind;

  private _currentRl: LineReader | null = null;
  /** Throwaway dir holding the read-only `.cursor/cli.json`; removed on stop(). */
  private _roConfigDir?: string;
  /** The plugin directory the session's `agents` are written to, once; removed on stop(). */
  private _agentsDir?: string;
  /** The directory holding the plugin that carries the session's `mcpServers`, written once; removed on stop(). */
  private _mcpDir?: string;
  /** The session's own Cursor config directory (`CURSOR_CONFIG_DIR`); see `CursorConfigMirror`. */
  private _mirror?: CursorConfigMirror;
  /** The process now running, and the `/loop` process held after its send returned. */
  private _runState?: CursorRun;
  private _loop?: CursorRun;
  private _commands?: { at: number; list: EngineCommand[] };
  /** Effort/model pairs already reported as not applicable, so the log says so once. */
  private readonly _effortNotes = new Set<string>();
  /** The token counts the cost has been computed for; see `_updateCost`. */
  private _priced = { tokensIn: 0, tokensOut: 0, cachedTokens: 0, cacheCreationTokens: 0 };
  /** The context size the last plain turn reported, kept across goal and loop processes. */
  private _contextTokens = 0;
  /** Processes this session started that have not closed yet. */
  private readonly _liveProcs = new Set<ChildProcess>();

  /**
   * Cursor's own chat id, once the first turn has announced one.
   *
   * `agent -p` opens a fresh chat unless `--resume <chatId>` names an existing
   * one. The id was already harvested off the `system` init event for
   * `sessionId`; feeding it back is what gives this engine a real conversation.
   */
  private cursorChatId?: string;

  /** The model the running process was given (`--model`), which it is billed as. */
  private _turnModel?: string;
  /** The build `cursor-agent` ran last time it was read, and the real path it was read at. */
  private _cliKind?: { path: string; kind: GrokCliKind };
  /** The display name Cursor's init event gives the model (`Auto Balance`, `GPT-5.4 Mini Low`). */
  private _cursorModelName?: string;

  /**
   * Text of the assistant message now streaming as deltas (`--stream-partial-output`);
   * the complete message that follows them repeats it and is not added again.
   */
  private _deltaText = '';

  /**
   * The model id clawo passes, never the name Cursor displays: the display name
   * maps to no price, and without `--model` Cursor runs whatever was last
   * selected anywhere.
   */
  protected override _billedModel(): string | undefined {
    return this._turnModel ?? this.options.model ?? 'auto';
  }

  protected override _getModelPricing() {
    return getModelPricing(cursorPricingModel(this._billedModel()), 'composer-2.5');
  }

  /** The window of the model it is priced as: `claude-opus-5-5-high-fast` has claude-opus-5-5's. */
  protected override _effectiveContextWindow(): number {
    return getContextWindow(cursorPricingModel(this._billedModel()) ?? 'composer-2.5');
  }

  /**
   * Price what was added since the last call at the running process's model, so
   * a send on another model (`perSendModel`) or a model switched in place does
   * not reprice the turns before it.
   */
  protected override _updateCost(): void {
    const p = this._getModelPricing();
    const s = this._stats;
    const d = {
      tokensIn: s.tokensIn - this._priced.tokensIn,
      tokensOut: s.tokensOut - this._priced.tokensOut,
      cachedTokens: s.cachedTokens - this._priced.cachedTokens,
      cacheCreationTokens: s.cacheCreationTokens - this._priced.cacheCreationTokens,
    };
    s.costUsd +=
      ((d.tokensIn + d.cacheCreationTokens) * p.input + d.cachedTokens * (p.cached ?? 0) + d.tokensOut * p.output) /
      1_000_000;
    this._priced = {
      tokensIn: s.tokensIn,
      tokensOut: s.tokensOut,
      cachedTokens: s.cachedTokens,
      cacheCreationTokens: s.cacheCreationTokens,
    };
  }

  protected override _continuesConversation(): boolean {
    return !!this.cursorChatId;
  }

  constructor(config: SessionConfig, cursorBin?: string) {
    // `cursor-agent` before `agent`: Cursor's installer provides both names, but
    // `agent` is generic enough that another vendor can claim it — xAI's Grok
    // installer does exactly that, symlinking `agent` to its own binary, which
    // then rejects `--force`/`--trust`/`--workspace` and fails the turn with
    // "unexpected argument". The specific name is the one Cursor owns.
    super(config, cursorBin || process.env.CURSOR_BIN || 'cursor-agent', {
      enginePrefix: 'cursor',
      // `auto`, Cursor's default, bills as a Cursor-model request (Composer 2.5).
      defaultModel: 'composer-2.5',
      defaultModelDisplay: 'auto',
      supportsCachedTokens: true,
      // `inputTokens` is the uncached remainder (2026.11.22, measured: a resumed
      // turn reported 883 input beside 16,896 cache reads), so cache reads are
      // billed on top of it, not carved out of it.
      inputIncludesCachedTokens: false,
      engineDisplayName: 'Cursor',
    });
    // Process-level resume: a persisted id is the raw Cursor chat id, never one
    // of our generated `cursor-<ts>-<rand>` handles.
    if (config.resumeSessionId && !/^cursor-\d+-/.test(config.resumeSessionId)) {
      this.cursorChatId = config.resumeSessionId.replace(/^cursor-live-/, '');
    }
  }

  /** A `/loop` process held after its send returned counts as work in progress. */
  override get isBusy(): boolean {
    return super.isBusy || !!this._loop;
  }

  // ─── Capabilities ─────────────────────────────────────────────────────

  /** The commands and skills Cursor offers in the session's directory, from its ACP server; cached. */
  async listCommands(): Promise<EngineCommand[]> {
    if (this._commands && Date.now() - this._commands.at < COMMANDS_TTL_MS) return this._commands.list;
    const list = await listCursorCommands(this.engineBin, this.options.cwd, { launcher: this.options.launcher });
    this._commands = { at: Date.now(), list };
    return list;
  }

  /** The next send opens a new Cursor chat instead of resuming this one. */
  async newConversation(): Promise<void> {
    this.cursorChatId = undefined;
    this.sessionId = `cursor-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    this._contextTokens = 0;
    this._resetContextReading();
  }

  /** The prompt of the last plain turn (input, cache reads and writes) against the model's window. */
  async contextBreakdown(): Promise<ContextBreakdown | undefined> {
    if (this._contextTokens <= 0) return undefined;
    const window = this._effectiveContextWindow();
    return { totalTokens: this._contextTokens, ...(window ? { windowTokens: window } : {}) };
  }

  /** The next process runs on `model`: nothing to restart. */
  async setModelLive(model: string): Promise<boolean> {
    this.options.model = model;
    this.options.resolvedModel = model;
    return true;
  }

  /** Cursor's own `/goal` loop behind the goal node's surface (`nativeGoal`). */
  nativeGoalSession(open?: GoalSessionOpen): CursorGoalSession {
    return new CursorGoalSession(this, open);
  }

  /**
   * End the running process, or the `/loop` held after its send returned. It is
   * signalled rather than cut off, and its output is read to the end: Cursor
   * reports a process's usage only in the `result` it writes as it exits. A loop
   * is signalled between ticks, when it writes one.
   */
  override interruptRun(): boolean {
    const run = this._loop ?? this._runState;
    const proc = run?.proc ?? this.currentProc;
    const starting = this._interruptStarting();
    if (!proc || proc.exitCode != null || proc.signalCode != null) return starting;
    if (run) run.interrupted = true;
    const end = () => {
      killEngineTree(proc);
      const timer = setTimeout(() => {
        if (proc.exitCode == null && proc.signalCode == null && this.currentProc === proc) this._cleanupProc();
      }, INTERRUPT_GRACE_MS);
      timer.unref?.();
    };
    if (!run?.detached) {
      end();
      return true;
    }
    const deadline = Date.now() + LOOP_STOP_WAIT_MS;
    const whenQuiet = () => {
      if (proc.exitCode != null || proc.signalCode != null) return;
      const quiet = run.toolsInFlight === 0 && Date.now() - run.lastEventAt >= LOOP_IDLE_MS;
      if (quiet || Date.now() >= deadline) return end();
      setTimeout(whenQuiet, 500).unref?.();
    };
    whenQuiet();
    return true;
  }

  override stop(): void {
    super.stop();
    this._loop = undefined;
    // Removed once every process signalled above has exited, so nothing it still writes is lost;
    // or as this process exits, if it does first.
    const dirs = [this._mirror?.dir, this._agentsDir, this._mcpDir];
    this._mirror = undefined;
    this._agentsDir = undefined;
    this._mcpDir = undefined;
    const remove = () => {
      for (const dir of dirs) if (dir) removeTempDir(dir);
    };
    if (this._liveProcs.size === 0) remove();
    else for (const proc of this._liveProcs) proc.once('close', () => this._liveProcs.size === 0 && remove());
  }

  /** Materialize the read-only permission config once; return the dir to use as cwd. */
  private _ensureReadOnlyConfigDir(): string {
    if (this._roConfigDir) return this._roConfigDir;
    const dir = path.join(os.tmpdir(), `claw-cursor-ro-${this.sessionId}`);
    fs.mkdirSync(path.join(dir, '.cursor'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.cursor', 'cli.json'), READ_ONLY_CLI_CONFIG, 'utf8');
    this._roConfigDir = dir;
    return dir;
  }

  protected override _cleanupProc(): void {
    if (this._currentRl) {
      this._currentRl.close();
      this._currentRl = null;
    }
    if (this.currentProc) {
      this.currentProc.stdin?.end();
      this.currentProc.stdout?.destroy();
      this.currentProc.stderr?.destroy();
    }
    if (this._roConfigDir) {
      try {
        fs.rmSync(this._roConfigDir, { recursive: true, force: true });
      } catch {
        // Never created / already gone.
      }
      this._roConfigDir = undefined;
    }
    super._cleanupProc();
  }

  /**
   * The build `cursor-agent` runs: read from its `--version` when its real path
   * changed since the last read (the Cursor CLI's switch repoints the link), so
   * a session notices a switch without reading the version every turn.
   */
  private async _readCliKind(): Promise<GrokCliKind> {
    const at = resolvedBinPath(this.engineBin) ?? this.engineBin;
    if (this._cliKind?.path === at) return this._cliKind.kind;
    const kind = await readGrokCliKind(this.engineBin);
    // A version that could not be read is read again next turn.
    if (kind !== 'unknown') this._cliKind = { path: at, kind };
    return kind;
  }

  /** The id this process runs: the send's model or the session's, at the effort asked for. */
  private async _modelFor(model: string, effort: EffortLevel): Promise<string> {
    const mapped = cursorModelForEffort(model, effort, await cursorModelIds(this.engineBin));
    if (!mapped.applied && !this._effortNotes.has(`${model}/${effort}`)) {
      this._effortNotes.add(`${model}/${effort}`);
      this.emit(
        SESSION_EVENT.LOG,
        `[cursor] effort '${effort}' not applied to '${model}': Cursor lists no id for it at that effort`,
      );
    }
    return mapped.model;
  }

  protected async _run(message: string, options: CursorSendOptions): Promise<TurnResult> {
    // agent -p [--mode plan | --mode ask | --sandbox enabled | --force] [--auto-review] --trust
    //   --output-format stream-json --stream-partial-output --model <id>, the prompt on stdin
    if (this._loop) {
      throw new Error(
        'a /loop is running on this Cursor session; end it with session_interrupt (or session_stop) before sending',
      );
    }
    if (!options.goalRun && isCursorGoalCommand(message)) {
      throw new Error(
        "Cursor's /goal runs until the goal is complete, past any send's timeout: run it as a goal " +
          '(`clawo goal --cursor --native-goal`, or a workflow goal node with nativeGoal)',
      );
    }
    this._deltaText = '';
    // The Cursor CLI can switch `cursor-agent` to the unified Grok CLI at any time
    // (see grok-cli.ts), so the build is read for every process. A launcher runs
    // the binary somewhere else; its version is not read here.
    const kind = this.options.launcher ? 'cursor' : await this._readCliKind();
    if (!this.isReady) throw new Error('Session not ready. Call start() first.');
    if (kind === 'grok') throw cursorRunsGrokError(this.engineBin);
    const unified = kind === 'grok-unified';
    if (unified && options.goalRun) {
      throw new CursorNativeGoalUnavailable(
        `${this.engineBin} runs the unified Grok CLI, whose /goal is not the Cursor CLI's and reports no goal state. ` +
          'Run the native goal on the grok engine (the same CLI and account), or without nativeGoal (clawo runs the goal loop).',
      );
    }
    let model = options.model ?? this.options.model ?? 'auto';
    const effort = options.effort ?? this.options.effort;
    // The unified Grok CLI takes the effort as `--effort`, as grok does; the
    // Cursor CLI has none and lists an id per effort (`cursor-models.ts`).
    const unifiedEffort = unified ? grokEffort(effort) : undefined;
    if (!unified && effort && effort !== 'auto') {
      model = await this._modelFor(model, effort);
      // stop() may have run while the model list was read.
      if (!this.isReady) throw new Error('Session not ready. Call start() first.');
    }
    this._throwIfInterrupted();
    // Plan mode is a read-only turn whose answer is a plan; any other read-only
    // turn asks Cursor's Ask mode, which always answers in text.
    const plan = options.plan === true || this.options.permissionMode === 'plan';
    const readOnly = plan || this.options.sandboxMode === 'read-only';
    const workspaceWrite = this.options.sandboxMode === 'workspace-write';
    // On the unified Grok CLI the boundary is grok's OS sandbox, as on the grok
    // engine: it ignores `.cursor/cli.json` (2.0.13, measured: with the deny-all
    // config as cwd and `--force`, a direct and a shell write went through, in the
    // project and outside it), while `--sandbox read-only` refused both, `--force`
    // or not. What the sandbox cannot hold is refused, as on the grok engine.
    const sandboxMode = readOnly ? 'read-only' : workspaceWrite ? 'workspace-write' : undefined;
    const grokSandbox = unified && sandboxMode ? GROK_SANDBOX_PROFILES[sandboxMode] : undefined;
    if (grokSandbox) {
      const refusal = grokSandboxRefusal(sandboxMode, this.options.cwd, 'Cursor (on the unified Grok CLI)');
      if (refusal) throw refusal;
    }
    // The message goes on stdin, never as an argument: one that starts with `-` would be read as an
    // option, one that is only a subcommand's name (`status`) as that subcommand.
    const args: string[] = ['-p'];
    if (readOnly) {
      // The mode steers the model toward read-only behavior; the binding
      // guarantee comes from the deny config injected via the process cwd below
      // (the Cursor CLI) or grok's read-only sandbox (the unified Grok CLI).
      // Do NOT add the Cursor CLI's `--sandbox` here — it does not restrict
      // in-workspace writes and was verified to override the mode and re-enable them.
      args.push('--mode', plan ? 'plan' : 'ask');
      if (grokSandbox) args.push('--sandbox', grokSandbox.profile);
    } else if (workspaceWrite) {
      // Cursor's OS sandbox (2026.11.22, measured): edits and commands in the
      // workspace run, a write outside it and the network are refused. Never with
      // `--force`, which runs commands outside the sandbox (measured: the same
      // write outside the workspace succeeded). The unified Grok CLI's
      // `workspace` profile holds the same line (2.0.13, measured).
      args.push('--sandbox', grokSandbox ? grokSandbox.profile : 'enabled');
    } else if (this.options.permissionMode !== 'auto') {
      args.push('--force');
    }
    // Cursor's Auto-review: a server classifier runs safe tool calls and declines
    // the rest; headless, a declined call is skipped, not waited on (measured).
    if (!readOnly && this.options.permissionMode === 'auto') args.push('--auto-review');
    args.push('--trust', '--output-format', 'stream-json', '--stream-partial-output');
    for (const dir of this.options.addDir ?? []) args.push('--add-dir', dir);
    const plugins = this.options.pluginDir;
    for (const dir of typeof plugins === 'string' ? [plugins] : (plugins ?? [])) args.push('--plugin-dir', dir);
    if (this.options.agents && Object.keys(this.options.agents).length > 0) {
      if (!this._agentsDir) {
        this._agentsDir = path.join(os.tmpdir(), `claw-cursor-agents-${this.sessionId}`);
        holdTempDir(this._agentsDir);
        writeCursorAgentsPlugin(this._agentsDir, this.options.agents);
      }
      args.push('--plugin-dir', this._agentsDir);
    }
    // The session's MCP servers, as a plugin of the session's own: Cursor reads
    // MCP servers only from ~/.cursor/mcp.json, the project's and plugins'.
    if (this.options.mcpServers) {
      this._mcpDir ??= path.join(os.tmpdir(), `claw-cursor-mcp-${this.sessionId}`);
      args.push('--plugin-dir', writeCursorMcpPlugin(this._mcpDir, this.options.mcpServers));
    }
    // A flag `--help` does not list (2026.11.22: "internal only; can be used multiple times"), measured to work.
    for (const image of options.images ?? []) args.push('--image', image);

    // Continue Cursor's own chat rather than opening a new one each send.
    // Verified against 2026.08.11: without it the second turn has no memory of
    // the first; with it the same turn recalls the earlier content. `--continue`
    // is avoided on purpose — it resumes "the latest chat", which would collide
    // between concurrent sessions.
    if (this.cursorChatId) args.push('--resume', this.cursorChatId);

    // Always named: with no `--model` Cursor runs the last model selected by any
    // Cursor run on the machine.
    args.push('--model', model);
    if (unifiedEffort) args.push('--effort', unifiedEffort);
    // Workspace directory (prefer --workspace over cwd for explicit path)
    if (this.options.cwd) args.push('--workspace', this.options.cwd);

    const timeout = options.timeout || TURN_TIMEOUT_MS;
    const loop = isCursorLoopCommand(message);

    // Read-only sessions run with an isolated temp dir as their process cwd so
    // Cursor loads our deny config (`.cursor/cli.json`) from there while still
    // operating on the real project via `--workspace`. The repo is never touched.
    // The unified Grok CLI reads no such config, and runs in the project.
    const spawnCwd = readOnly && !unified ? this._ensureReadOnlyConfigDir() : this.options.cwd;
    // The session's MCP tools are approved in the mirror's copy of the user's config.
    this._mirror ??= new CursorConfigMirror(path.join(os.tmpdir(), `claw-cursor-cfg-${this.sessionId}`), {
      allow: cursorMcpAllowRules(this.options.mcpServers),
    });
    const configDir = this._mirror.prepare();
    holdTempDir(this._mirror.dir);
    if (!configDir && fs.existsSync(cursorConfigHome())) {
      this.emit(
        SESSION_EVENT.LOG,
        "[cursor] no config directory of the session's own could be made: this turn's model becomes the user's Cursor default",
      );
    }
    this._turnModel = model;

    return new Promise<TurnResult>((resolve, reject) => {
      let stderr = '';
      let settled = false;
      let gotUsageFromEvents = false;
      let dropEstimate: (() => void) | undefined;
      let settleTimer: ReturnType<typeof setTimeout> | undefined;

      const proc = spawnEngine(this.engineBin, args, {
        launcher: this.options.launcher,
        cwd: spawnCwd,
        env: { ...process.env, ...(configDir ? { CURSOR_CONFIG_DIR: configDir } : {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.currentProc = proc;
      this._liveProcs.add(proc);
      proc.once('close', () => this._liveProcs.delete(proc));
      // Cursor can exit before it reads stdin (a refused flag); the exit says why, not the EPIPE.
      proc.stdin?.on('error', () => {});
      proc.stdin?.end(message);
      const run: CursorRun = {
        proc,
        text: '',
        goal: options.goalRun === true,
        loop,
        armed: false,
        detached: false,
        tickText: '',
        tickStartedAt: Date.now(),
        toolsInFlight: 0,
        lastEventAt: Date.now(),
        usageSinceTick: false,
        interrupted: false,
        media: [],
      };
      this._runState = run;

      /** Count the turn by its text when the engine reported no usage for it. */
      const estimateUsage = () => {
        if (!gotUsageFromEvents && run.text.length > 0) dropEstimate = this._estimateTurnUsage(message, run.text);
      };

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          killEngineTree(proc);
          estimateUsage();
          reject(new Error('Timeout waiting for Cursor response'));
        }
      }, timeout);

      /** The send returns with what the loop's first turn said; the process runs on (`_loop`). */
      const detach = () => {
        if (settled || run.detached) return;
        settled = true;
        clearTimeout(timer);
        if (settleTimer) clearTimeout(settleTimer);
        run.detached = true;
        run.tickStartedAt = Date.now();
        this._loop = run;
        this._recordTurnComplete(true);
        this._addHistory({ text: run.text, code: null });
        const event: StreamEvent = { type: 'result', result: run.text, stop_reason: 'end_turn' };
        this.emit(SESSION_EVENT.RESULT, event);
        this.emit(SESSION_EVENT.TURN_COMPLETE, event);
        this.emit(SESSION_EVENT.LOG, '[cursor] /loop running: each tick is an engine turn until session_interrupt');
        resolve({ text: run.text, event });
      };
      /** Report the engine turn that just ended (a tick), with what it said. */
      const reportTick = (ok: boolean) => {
        const text = run.tickText;
        if (!text.trim() && !run.usageSinceTick) return;
        run.tickText = '';
        run.usageSinceTick = false;
        const event: StreamEvent = {
          type: 'result',
          result: text,
          stop_reason: ok ? 'end_turn' : 'error',
          duration_ms: Date.now() - run.tickStartedAt,
        };
        run.tickStartedAt = Date.now();
        this.emit(SESSION_EVENT.UNSOLICITED_RESULT, { text, event } satisfies TurnResult);
      };
      /** While a loop's ticker runs and nothing else does, a quiet stream means its first turn is over. */
      const rearmSettle = () => {
        if (settleTimer) clearTimeout(settleTimer);
        if (run.loop && run.armed && !run.detached && run.toolsInFlight === 0) {
          settleTimer = setTimeout(detach, CURSOR_LOOP_SETTLE_MS);
          settleTimer.unref?.();
        }
      };
      const appendText = (text: string) => {
        if (run.detached) run.tickText += text;
        else {
          run.text += text;
          try {
            options.callbacks?.onText?.(text);
          } catch {
            // User callback error
          }
        }
        this.emit(SESSION_EVENT.TEXT, text);
      };

      // Parse stream-json output line by line
      const rl = new LineReader(proc.stdout!);
      this._currentRl = rl;
      rl.on('line', (line: string) => {
        run.lastEventAt = Date.now();
        if (!line.trim()) return;
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(line) as Record<string, unknown>;
        } catch {
          // Non-JSON line — treat as plain text
          appendText(line + '\n');
          return;
        }
        if (event.type === 'system' && event.subtype === 'task_notification') {
          // A background task woke the agent: on a loop, the start of the next tick's turn.
          if (!run.loop && /\bloop\b/i.test(String(event.title ?? ''))) run.loop = true;
          if (run.loop) {
            if (run.detached) reportTick(true);
            else detach();
          }
        }
        this._handleStreamEvent(event, run, run.detached ? {} : options, appendText, () => {
          gotUsageFromEvents = true;
          dropEstimate?.();
          dropEstimate = undefined;
          run.usageSinceTick = true;
        });
        rearmSettle();
      });

      proc.stderr?.on('data', (data: Buffer) => {
        const sanitized = sanitizeSecrets(data.toString());
        stderr += sanitized;
        this.emit(SESSION_EVENT.LOG, `[cursor-stderr] ${sanitized}`);
        // grok carries on unsandboxed when a profile cannot be applied: for a
        // sandboxed turn the one outcome that must not run (see the grok engine).
        if (grokSandbox && !settled && GROK_SANDBOX_NOT_APPLIED_RE.test(stderr)) {
          settled = true;
          clearTimeout(timer);
          if (settleTimer) clearTimeout(settleTimer);
          killEngineTree(proc);
          reject(
            new Error(
              `The unified Grok CLI could not apply its ${grokSandbox.label} sandbox, so the turn was stopped before it ran: ${stderr.trim().split('\n')[0]}`,
            ),
          );
        }
      });

      proc.on('close', (code) => {
        clearTimeout(timer);
        if (settleTimer) clearTimeout(settleTimer);
        if (this.currentProc === proc) this.currentProc = null;
        if (this._runState === run) this._runState = undefined;
        if (this._currentRl === rl) {
          this._currentRl.close();
          this._currentRl = null;
        }
        if (this._turnModel === model) this._turnModel = undefined;

        if (run.detached) {
          // The held loop ended: its last tick is reported with the usage Cursor wrote on the way out.
          this._loop = undefined;
          reportTick(code === 0 || run.interrupted);
          this.emit(SESSION_EVENT.LOG, `[cursor] /loop ended (exit ${code})`);
          return;
        }
        if (settled) return;
        settled = true;

        // One expression for the outcome, feeding the counter here and the
        // `stop_reason` below. An interrupted turn did not finish, whatever the exit code.
        const ok = code === 0 && !run.interrupted;
        this._recordTurnComplete(ok);

        estimateUsage();

        this._addHistory({ text: run.text, code });

        const event: StreamEvent = {
          type: 'result',
          result: run.text,
          stop_reason: ok ? 'end_turn' : 'error',
          ...generatedMediaFields(run.media),
        };

        this.emit(SESSION_EVENT.RESULT, event);
        this.emit(SESSION_EVENT.TURN_COMPLETE, event);

        if (ok) resolve({ text: run.text, event });
        else if (run.interrupted) reject(new Error('the Cursor turn was interrupted'));
        else {
          const failed = new Error(stderr || `Cursor exited with code ${code}`);
          // A launcher runs the binary somewhere else; its version is not read here.
          if (this.options.launcher) reject(failed);
          else
            void cursorRunsGrok(this.engineBin).then((grok) =>
              reject(grok ? cursorRunsGrokError(this.engineBin) : failed),
            );
        }
      });

      proc.on('error', (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });
  }

  /**
   * Detect an errored tool call across the shapes Cursor has used for it: a flag
   * or status on the event, or — on a `tool_call` — an `error`, `failure` or
   * `rejected` result in its one entry (`shellToolCall`, or the unified Grok
   * CLI's `function`).
   */
  private _cursorToolErrored(event: Record<string, unknown>): boolean {
    if (event.is_error === true) return true;
    const status = (event.status as string) || ((event.result as Record<string, unknown>)?.status as string);
    if (status === 'error' || status === 'failed') return true;
    const call = event.tool_call;
    if (!call || typeof call !== 'object') return false;
    return Object.values(call as Record<string, unknown>).some((entry) => {
      const result = (entry as { result?: unknown } | null)?.result;
      return (
        !!result && typeof result === 'object' && ('error' in result || 'failure' in result || 'rejected' in result)
      );
    });
  }

  // ─── Stream Event Handling ────────────────────────────────────────────

  private _handleStreamEvent(
    event: Record<string, unknown>,
    run: CursorRun,
    options: SessionSendOptions,
    appendText: (text: string) => void,
    markUsageReceived: () => void,
  ): void {
    const type = event.type as string;

    switch (type) {
      case 'system':
        if (event.subtype !== undefined && event.subtype !== 'init') break;
        // Init event — extract session_id if available
        // The raw id is what `--resume` expects; the prefixed one is our
        // display/persistence handle.
        if (event.session_id && !this.cursorChatId) this.cursorChatId = String(event.session_id);
        // What Cursor calls the model it runs (`Auto Balance`): shown, never priced.
        if (typeof event.model === 'string' && event.model.trim()) this._cursorModelName = event.model.trim();
        if (event.session_id && !this.sessionId?.startsWith('cursor-live-')) {
          this.sessionId = `cursor-live-${event.session_id}`;
        }
        break;

      case 'user':
        // Echo of user prompt — skip
        break;

      case 'assistant': {
        // Cursor format: { type: "assistant", message: { role, content: [{ type, text }] } }
        const msg = event.message as Record<string, unknown> | undefined;
        if (!msg) break;
        const contentArr = msg.content as Array<{ type: string; text?: string }> | undefined;
        // With --stream-partial-output a message arrives as deltas, each carrying
        // `timestamp_ms`, and then once more complete: without `timestamp_ms` at
        // the end of a turn, with a `model_call_id` before a tool call (2026.11.22).
        const delta = typeof event.timestamp_ms === 'number' && event.model_call_id === undefined;
        // The unified Grok CLI writes the complete message before a tool call with
        // a `timestamp_ms` and no `model_call_id` (2.0.13), so it looks like one
        // more delta; it repeats the deltas word for word, which is how it is told.
        const whole = (contentArr ?? []).map((b) => (b.type === 'text' ? (b.text ?? '') : '')).join('');
        const repeat = delta && whole.trim() !== '' && whole.trim() === this._deltaText.trim();
        if ((!delta || repeat) && this._deltaText) {
          this._deltaText = '';
          break;
        }
        // The complete message at the end of a loop repeats every tick's text at once.
        if (!delta && run.detached) break;
        if (contentArr) {
          for (const block of contentArr) {
            if (delta && block.type === 'text' && block.text) this._deltaText += block.text;
            if (block.type === 'text' && block.text) appendText(block.text);
          }
        }
        break;
      }

      // Also support generic "message" format for forward compatibility
      case 'message': {
        if (event.role === 'user') break;
        const text = (event.content as string) || '';
        if (text) appendText(text);
        break;
      }

      // Cursor 2026.05+ emits `tool_call` with `subtype: 'started' | 'completed'`
      // (one event each) instead of the older `tool_use` / `tool_result` pair.
      // Count once on 'started'; read error state off the 'completed' event
      // (there is no top-level `is_error` on a separate result event anymore).
      case 'tool_call': {
        const subtype = event.subtype as string | undefined;
        const call = event.tool_call as
          | Record<string, { args?: Record<string, unknown>; result?: unknown }>
          | undefined;
        if (subtype === 'started') {
          run.toolsInFlight += 1;
          this._stats.toolCalls++;
          try {
            options.callbacks?.onToolUse?.(event);
          } catch {
            // User callback error
          }
          this.emit(SESSION_EVENT.TOOL_USE, event);
        } else if (subtype === 'completed') {
          run.toolsInFlight = Math.max(0, run.toolsInFlight - 1);
          try {
            options.callbacks?.onToolResult?.(event);
          } catch {
            // User callback error
          }
          if (this._cursorToolErrored(event)) this._stats.toolErrors++;
          // A shell left running in the background: a loop's ticker, once the loop is set up.
          if ((call?.shellToolCall?.result as { isBackground?: unknown } | undefined)?.isBackground === true) {
            run.armed = true;
          }
          const media = cursorGeneratedMedia(call);
          if (media) run.media.push(media);
          // In plan mode the plan is only here, in the tool call's arguments —
          // or, on the unified Grok CLI, in the file its result names.
          const planText = cursorPlanText(call?.createPlanToolCall?.args) ?? cursorFunctionPlanText(call);
          if (planText) {
            const before = run.detached ? run.tickText : run.text;
            const sep = !before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
            appendText(sep + planText);
          }
          this.emit(SESSION_EVENT.TOOL_RESULT, event);
        }
        break;
      }

      // Legacy event names (older Cursor builds) — keep for back-compat.
      case 'tool_use':
        this._stats.toolCalls++;
        try {
          options.callbacks?.onToolUse?.(event);
        } catch {
          // User callback error
        }
        this.emit(SESSION_EVENT.TOOL_USE, event);
        break;

      case 'tool_result':
        try {
          options.callbacks?.onToolResult?.(event);
        } catch {
          // User callback error
        }
        if (event.is_error) this._stats.toolErrors++;
        this.emit(SESSION_EVENT.TOOL_RESULT, event);
        break;

      case 'result': {
        // Cursor uses camelCase: inputTokens, outputTokens, cacheReadTokens
        const usage = event.usage as Record<string, number> | undefined;
        if (usage) {
          const input = usage.inputTokens || usage.input_tokens || usage.prompt_tokens || 0;
          const cacheRead = usage.cacheReadTokens || usage.cached_tokens || 0;
          const cacheWrite = usage.cacheWriteTokens || 0;
          this._stats.tokensIn += input;
          // Output includes reasoning: `reasoningTokens` is a part of it, not more.
          this._stats.tokensOut += usage.outputTokens || usage.output_tokens || usage.completion_tokens || 0;
          this._stats.cachedTokens += cacheRead;
          this._stats.cacheCreationTokens += cacheWrite;
          // The context this turn filled is the whole input side. A goal or a
          // loop process reports the sum of all its requests, which is not one
          // context: the last plain turn's figure stands.
          if (run.loop || run.goal) this._reportTurnInputTokens(this._contextTokens);
          else {
            this._contextTokens = input + cacheRead + cacheWrite;
            this._reportTurnInputTokens(this._contextTokens);
          }
          this._updateCost();
          markUsageReceived();
        }
        // Result text (if not already captured from assistant events)
        const resultStr = event.result as string | undefined;
        if (resultStr && !run.text && !run.detached) run.text = resultStr;
        break;
      }

      case 'error':
        this.emit(SESSION_EVENT.LOG, `[cursor-error] ${event.error || JSON.stringify(event)}`);
        break;

      default:
        break;
    }
  }

  /**
   * Override getStats to expose the captured chat ID.
   *
   * Consumers use its presence to tell "this session resumes a real conversation"
   * from "the session is merely in the manager's map". Without it a caller has to
   * assume the conversation exists, and a session whose first turn died before the
   * stream announced an id looks identical to a healthy one.
   */
  getStats(): ReturnType<BaseOneShotSession['getStats']> & { cursorChatId?: string; cursorModelName?: string } {
    const base = super.getStats();
    return {
      ...base,
      cursorChatId: this.cursorChatId,
      ...(this._cursorModelName ? { cursorModelName: this._cursorModelName } : {}),
    };
  }
}
