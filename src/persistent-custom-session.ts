/**
 * Persistent Custom Session — generic wrapper for any coding agent CLI
 *
 * Supports two operating modes based on CustomEngineConfig.persistent:
 *
 *   persistent=true  — long-running subprocess with stream-json I/O over
 *                       stdin/stdout (like Claude Code). Started once, messages
 *                       sent as JSON lines on stdin.
 *
 *   persistent=false — one-shot per send (like Gemini/Codex). Each send()
 *                      spawns a new process with the message as a CLI argument.
 *
 * The config maps OpenClaw session concepts (permission modes, models, etc.)
 * to the target CLI's flags, so any coding agent with a CLI can be integrated
 * without writing engine-specific code.
 */

import { ChildProcess } from 'node:child_process';
import { LineReader } from './line-reader.js';
import { EngineProcessSet, killEngineTree, spawnEngine } from './engine-spawn.js';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  type SessionConfig,
  type SessionStats,
  type EffortLevel,
  type StreamEvent,
  type ISession,
  type SessionSendOptions,
  type StreamCallbacks,
  type TurnResult,
  type CostBreakdown,
  type CompactOutcome,
  type CustomEngineConfig,
  type EngineCommand,
  getModelPricing as _getModelPricingBase,
} from './types.js';
import {
  resolveAlias,
  estimateTokens,
  hasOwnPricing,
  hasPricingOverride,
  knownContextWindow,
  FALLBACK_MODEL,
} from './models.js';
import { buildSanitizer } from './sanitize.js';
import { StderrTail } from './stderr-tail.js';
import { resolveCustomEngine } from './engine-presets.js';
import { customPlanMode } from './workspace-lock.js';
import { withPlanInstruction } from './capability-fallbacks.js';

import {
  CONTEXT_HIGH_RATIO,
  CONTEXT_HIGH_THRESHOLD,
  MAX_HISTORY_ITEMS,
  DEFAULT_HISTORY_LIMIT,
  SESSION_READY_TIMEOUT_MS,
  SESSION_READY_FALLBACK_MS,
  TURN_TIMEOUT_MS,
  COMPACT_TIMEOUT_MS,
  STOP_SIGKILL_DELAY_MS,
  SESSION_EVENT,
} from './constants.js';

// ─── Helpers ────────────────────────────────────────────────────────────────

function getModelPricing(model: string | undefined, engineConfig: CustomEngineConfig) {
  // The engine's own rate is for a model the registry cannot price: an
  // unregistered one, or none at all (the CLI runs its own default). An override
  // on the model the session names still wins: an all-zero subscription rate
  // must not be replaced by the engine's dearer one. One on FALLBACK_MODEL does
  // not, for a session that names no model: it prices that model, not whatever
  // this CLI runs by default, which the engine's rate is for.
  if (engineConfig.pricing && !hasOwnPricing(model) && !(model && hasPricingOverride(model))) {
    return engineConfig.pricing;
  }
  return _getModelPricingBase(model, FALLBACK_MODEL);
}

interface TokenCounts {
  /** The whole prompt: uncached input, cached reads and cache writes. */
  in: number;
  out: number;
  cached: number;
}

/**
 * What a CLI's `usage` counts, under the Anthropic, OpenAI or camelCase names.
 *
 * The Anthropic API leaves cache reads and writes out of `input_tokens`, but a
 * CLI can print its names with an input that holds them. The figures tell: a
 * total of input plus output means they are inside; cache writes named, or more
 * cached reads than input, mean they are not. Otherwise they are taken as inside.
 */
function readUsage(usage: Record<string, unknown> | undefined): TokenCounts {
  const num = (...names: string[]): number => {
    for (const name of names) {
      const v = usage?.[name];
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
    }
    return 0;
  };
  const input = num('input_tokens', 'inputTokens', 'prompt_tokens');
  const out = num('output_tokens', 'outputTokens', 'completion_tokens');
  const read = num('cache_read_input_tokens');
  const write = num('cache_creation_input_tokens');
  const inside = num('total_tokens') === input + out && input + out > 0;
  if (!inside && (usage?.cache_creation_input_tokens !== undefined || read > input)) {
    return { in: input + read + write, out, cached: read };
  }
  return { in: input, out, cached: read || num('cached_tokens', 'cacheReadTokens') };
}

/** The reason an `error` event gives, wherever the CLI put it. */
function errorEventText(event: Record<string, unknown>): string {
  const nested = (event.error as { message?: unknown } | null | undefined)?.message;
  const said = [event.error, nested, event.message].find((v) => typeof v === 'string' && v.trim());
  return (said as string | undefined) ?? JSON.stringify(event);
}

/** How long after an `error` event a turn's `result` may still come, when nothing else shows the turn going on. */
const RESULT_AFTER_ERROR_MS = 30_000;

/** What a one-shot turn's events have said so far. */
interface OneShotTurn {
  text: string;
  /** Text streamed ahead of an answer that comes whole in the result (ZCode): all there is of a turn cut off. */
  streamed: string;
  /** Usage of the requests that ended, which the turn's result reports again: all there is of a turn cut off. */
  requests: TokenCounts;
  gotUsage: boolean;
  /** The turn's last answer ended in this error; an answer after it (the CLI retried) clears it. */
  failure?: string;
  /** An `error` event's reason. It need not be fatal, so it counts only when the turn gave no answer or failed. */
  errorEvent?: string;
  /** Takes the turn's estimated usage back, for usage reported after the turn was cut. */
  dropEstimate?: () => void;
}

/** The config's `commands` as engine commands; throws on a config that cannot take them. */
function customCommands(engineConfig: CustomEngineConfig): EngineCommand[] | undefined {
  const { commandStyle, commands, name } = engineConfig;
  if (commandStyle !== undefined && commandStyle !== 'text') {
    throw new Error(`Custom engine '${name}': commandStyle must be 'text', not '${String(commandStyle)}'`);
  }
  if (commands === undefined) return undefined;
  if (commandStyle !== 'text') {
    throw new Error(`Custom engine '${name}': commands need commandStyle 'text', the way its messages take them`);
  }
  if (!Array.isArray(commands)) throw new Error(`Custom engine '${name}': commands must be a list`);
  return commands.map((c) => {
    const cmd = typeof c?.name === 'string' ? c.name.trim().replace(/^\//, '') : '';
    if (!/^[\w][\w:.-]*$/.test(cmd)) {
      throw new Error(`Custom engine '${name}': a command name must be one word, not '${String(c?.name)}'`);
    }
    return {
      name: cmd,
      ...(typeof c.description === 'string' && c.description ? { description: c.description } : {}),
      source: 'custom' as const,
      ...(typeof c.args === 'string' && c.args ? { args: c.args } : {}),
      startsTurn: true,
    };
  });
}

function resolveBin(engineConfig: CustomEngineConfig): string {
  if (engineConfig.binEnv) {
    const envVal = process.env[engineConfig.binEnv];
    if (envVal) return envVal;
  }
  return engineConfig.bin;
}

// ─── PersistentCustomSession ───────────────────────────────────────────────

export class PersistentCustomSession extends EventEmitter implements ISession {
  private options: SessionConfig;
  private engineConfig: CustomEngineConfig;
  private engineBin: string;
  private sanitize: (text: string) => string;

  // Persistent mode state
  private proc: ChildProcess | null = null;
  private _rl: LineReader | null = null;
  /** The persistent process's last words on stderr. */
  private _stderrTail?: StderrTail;
  private _streamCallbacks: StreamCallbacks | null = null;
  private _contextHighFired = false;
  /** Prompt of the turn in flight's latest request, from its `assistant` event (0 until one reports usage). */
  private _turnRequestPromptTokens = 0;
  /** What the turn in flight's `message_delta` events added; its `result` reports the same tokens again. */
  private _turnApplied: TokenCounts = { in: 0, out: 0, cached: 0 };
  /** The turn in flight is a `/compact`: its prompt is the conversation it replaces. */
  private _turnCompacts = false;
  /**
   * A message was written whose result no send waits for (its send timed out,
   * ended on an `error` event, or did not wait). Results name no message, so the
   * next send lets that one arrive before it writes: it would take it for its own
   * answer. `giveUp` runs after an `error` event, which some CLIs end a turn with.
   */
  private _owedResult?: { arrived: Promise<void>; settle: () => void; giveUp?: ReturnType<typeof setTimeout> };
  /** Set when `appendSystemPrompt` has no flag and must lead the first message. */
  private _instructionsPending = false;

  // One-shot mode state
  private currentProc: ChildProcess | null = null;
  /** One-shot processes until each closes; see `EngineProcessSet`. */
  private readonly oneShotProcs = new EngineProcessSet();
  private _currentRl: LineReader | null = null;

  // Shared state
  private _isReady = false;
  private _isPaused = false;
  private _isBusy = false;
  private currentRequestId = 0;
  private _startTime: string | null = null;
  private _history: Array<{ time: string; type: string; event: unknown }> = [];

  public sessionId?: string;
  /** Session id reported by the CLI (or passed via `resumeSessionId`); distinct from the synthetic one-shot id. */
  private _cliSessionId?: string;
  /** A one-shot send has carried the instructions the CLI has no flag for into the conversation it resumes. */
  private _instructionsSent = false;
  /** The prompt of the last request reported (input, cache reads and writes): the context's size. */
  private _lastPromptTokens = 0;
  /** Cost the CLI reported itself, and the tokens it covers, which are then not priced again. */
  private _reported = { costUsd: 0, tokensIn: 0, tokensOut: 0, cachedTokens: 0 };
  private _stats = {
    turns: 0,
    turnsSucceeded: 0,
    toolCalls: 0,
    toolErrors: 0,
    tokensIn: 0,
    tokensOut: 0,
    cachedTokens: 0,
    costUsd: 0,
    lastActivity: null as string | null,
    /** True when this turn's token counts came from estimateTokens(). */
    tokensEstimated: false,
  };

  /** The commands the engine's config lists; set only when it lists some. */
  listCommands?: () => Promise<EngineCommand[]>;

  /** `text` when the engine's config says a `/name args` message runs a command. */
  get commandStyle(): 'text' | undefined {
    return this.engineConfig.commandStyle === 'text' ? 'text' : undefined;
  }

  constructor(config: SessionConfig) {
    super();
    if (!config.customEngine) {
      throw new Error('CustomEngineConfig is required for custom engine sessions');
    }
    // A preset id is expanded by SessionManager before it gets here. Resolving
    // again is cheap and keeps this class usable on its own, in a test or by a
    // caller that constructs it directly.
    this.engineConfig = resolveCustomEngine(config.customEngine)!;
    this.engineBin = resolveBin(this.engineConfig);
    this.sanitize = buildSanitizer({
      extraPatterns: this.engineConfig.sanitizePatterns,
      label: `custom-session:${this.engineConfig.name}`,
    });
    this.options = {
      ...config,
      permissionMode: config.permissionMode || 'acceptEdits',
    };
    if (config.resumeSessionId) this._cliSessionId = config.resumeSessionId;
    if (this.engineConfig.persistent) {
      this.compactDetailed = async (summary) => {
        const r = (await this.compact(summary)) as TurnResult;
        const e = r.event as Record<string, unknown>;
        const failed = !!(e?.is_error || e?.stop_reason === 'error' || e?.stop_reason === 'process_exit');
        return { ok: !failed, trigger: 'manual', ...(failed && r.text ? { note: r.text } : {}) };
      };
    }
    const commands = customCommands(this.engineConfig);
    if (commands) this.listCommands = async () => commands;
  }

  get pid(): number | undefined {
    return this.proc?.pid ?? this.currentProc?.pid ?? undefined;
  }

  get isReady(): boolean {
    return this._isReady;
  }
  get isPaused(): boolean {
    return this._isPaused;
  }
  get isBusy(): boolean {
    // A timed-out one-shot turn has returned, but its process may still be running.
    return this._isBusy || this.oneShotProcs.stopping;
  }
  /**
   * Persistent mode: a turn is running. A send that timed out only stopped waiting for it, and one that ended
   * on an `error` event may have too (`_oweResultAfterError`). Undefined for a one-shot engine, whose turn is
   * its process (`isBusy`).
   */
  get turnRunning(): boolean | undefined {
    return this.engineConfig.persistent ? this._isBusy || !!this._owedResult : undefined;
  }
  /** The engine's executable, as `binEnv` / `bin` name it. */
  get engineBinary(): string {
    return this.engineBin;
  }
  /**
   * clawo's side question runs on a read-only session of the engine, which a config
   * with no read-only mapping (`args.permissionMode` and `permissionModes.plan`)
   * refuses. Read once started: the capability listing's probe has no config of the user's.
   */
  get asideUnavailable(): string | undefined {
    if (!this._isReady) return undefined;
    if (this.engineConfig.args.permissionMode && customPlanMode(this.engineConfig)) return undefined;
    return (
      `session_aside is not supported on custom engine '${this.engineConfig.name}': a side question runs on a ` +
      `read-only session of the engine, and its config maps no read-only mode (args.permissionMode and permissionModes.plan)`
    );
  }

  /**
   * Persistent mode: `/compact` as a message, waited for; the engine reports no
   * token counts. One-shot mode keeps no conversation, so it has none.
   */
  compactDetailed?: (summary?: string) => Promise<CompactOutcome>;

  /**
   * 'error' reaches listeners only. With none attached — between turns nothing
   * listens — an emitted 'error' throws out of the event loop, which in the
   * OpenClaw plugin is the gateway's.
   */
  private _emitError(err: Error): void {
    if (this.listenerCount(SESSION_EVENT.ERROR) > 0) this.emit(SESSION_EVENT.ERROR, err);
    else this.emit(SESSION_EVENT.LOG, `[custom] ${err.message}`);
  }

  // ─── Start ───────────────────────────────────────────────────────────────

  async start(): Promise<this> {
    // Normalize CWD
    if (this.options.cwd) {
      this.options.cwd = path.resolve(this.options.cwd);
      if (!fs.existsSync(this.options.cwd)) {
        fs.mkdirSync(this.options.cwd, { recursive: true });
      }
    }

    if (this.engineConfig.persistent) {
      return this._startPersistent();
    } else {
      return this._startOneShot();
    }
  }

  // ── Persistent mode start ───────────────────────────────────────────────

  private async _startPersistent(): Promise<this> {
    const a = this.engineConfig.args;
    const args: string[] = [];

    // Print mode
    if (a.print) args.push(a.print);

    // I/O format
    if (a.inputFormat && a.inputFormatValue) args.push(a.inputFormat, a.inputFormatValue);
    if (a.outputFormat && a.outputFormatValue) args.push(a.outputFormat, a.outputFormatValue);

    // Streaming flags
    if (a.replayUserMessages) args.push(a.replayUserMessages);
    if (a.verbose) args.push(a.verbose);
    if (a.includePartialMessages) args.push(a.includePartialMessages);

    // Permission mode
    this._appendPermissionArgs(args);

    // Model
    if (this.options.model && a.model) {
      args.push(a.model, this.options.model);
    }

    // Resume
    if (this.options.resumeSessionId && a.resume) {
      args.push(a.resume, this.options.resumeSessionId);
    }

    // System prompts
    if (this.options.systemPrompt && a.systemPrompt) {
      args.push(a.systemPrompt, this.options.systemPrompt);
    }
    if (this.options.appendSystemPrompt && a.appendSystemPrompt) {
      args.push(a.appendSystemPrompt, this.options.appendSystemPrompt);
    }
    // A resumed conversation already carries the instructions.
    const resumed = !!(this.options.resumeSessionId && a.resume);
    this._instructionsPending = !a.appendSystemPrompt && !resumed && !!this.options.appendSystemPrompt?.trim();

    // Limits
    if (this.options.maxTurns && a.maxTurns) {
      args.push(a.maxTurns, String(this.options.maxTurns));
    }

    // Skip permissions
    this._appendSkipPermissionsArg(args);

    // Effort
    const effort = a.effort ? this._effortValue() : undefined;
    if (effort) {
      args.push(a.effort!, effort);
    }

    // Extra static args
    if (a.extra?.length) args.push(...a.extra);

    // Spawn environment
    const spawnEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      ...this.engineConfig.env,
    };

    this.proc = spawnEngine(this.engineBin, args, {
      launcher: this.options.launcher,
      cwd: this.options.cwd,
      env: spawnEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.unref();

    // Parse stdout line-by-line
    const onLine = (line: string): void => {
      if (!line.trim()) return;
      try {
        const event = JSON.parse(line) as StreamEvent;
        this._handlePersistentEvent(event);
      } catch {
        // Non-JSON stdout (banners, prompts) can carry secrets — sanitize the
        // same way stderr is before logging.
        this.emit(SESSION_EVENT.LOG, `[${this.engineConfig.name}-stdout] ${this.sanitize(line)}`);
      }
    };
    this._rl = new LineReader(this.proc.stdout, onLine, (err) => {
      // No result can be read any more.
      this._settleOwedResult();
      this._emitError(new Error(`stdout error: ${err.message}`));
    });

    const stderrTail = new StderrTail(this.sanitize);
    this._stderrTail = stderrTail;
    this.proc.stderr?.on('data', (data: Buffer) => {
      stderrTail.add(data);
      this.emit(SESSION_EVENT.LOG, `[${this.engineConfig.name}-stderr] ${this.sanitize(data.toString())}`);
    });
    // Writing to a CLI that has just died raises 'error' on stdin as well as in
    // the write callback; unheard, it would throw out of the event loop.
    this.proc.stdin?.on('error', (err) => this.emit(SESSION_EVENT.LOG, `[stdin] ${err.message}`));

    this.proc.on('close', (code) => {
      this._isReady = false;
      this._settleOwedResult();
      this.emit(SESSION_EVENT.CLOSE, code);
    });

    this.proc.on('error', (err) => {
      this._isReady = false;
      this._settleOwedResult();
      try {
        this._rl?.close();
      } catch {
        /* ignore */
      }
      this._rl = null;
      this.proc = null;
      this._emitError(err);
    });

    // Wait for ready
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`Timeout waiting for ${this.engineConfig.name} session ready`)),
        SESSION_READY_TIMEOUT_MS,
      );

      this.once(SESSION_EVENT.READY, () => {
        clearTimeout(timeout);
        resolve(this);
      });
      this.once(SESSION_EVENT.ERROR, (err) => {
        clearTimeout(timeout);
        reject(err);
      });

      const onCloseBeforeReady = (code: number | null) => {
        if (!this._isReady) {
          clearTimeout(timeout);
          reject(
            new Error(
              `${this.engineConfig.name} process exited prematurely with code ${code}. Session failed to start${stderrTail.suffix() || '.'}`,
            ),
          );
        }
      };
      this.once(SESSION_EVENT.CLOSE, onCloseBeforeReady);

      const onInit = () => {
        if (!this._isReady) {
          this._isReady = true;
          this.removeListener(SESSION_EVENT.CLOSE, onCloseBeforeReady);
          this.emit(SESSION_EVENT.READY);
        }
      };
      this.once(SESSION_EVENT.INIT, onInit);

      // Fallback: mark ready after 2s if no init event
      setTimeout(() => {
        this.removeListener(SESSION_EVENT.INIT, onInit);
        if (this.proc?.killed || this.proc?.exitCode !== null) {
          clearTimeout(timeout);
          this.removeListener(SESSION_EVENT.CLOSE, onCloseBeforeReady);
          reject(
            new Error(
              `${this.engineConfig.name} CLI crashed on startup. Fallback timer aborted${stderrTail.suffix() || '.'}`,
            ),
          );
          return;
        }
        if (!this._isReady) {
          this._isReady = true;
          this.removeListener(SESSION_EVENT.CLOSE, onCloseBeforeReady);
          this.emit(SESSION_EVENT.READY);
        }
      }, SESSION_READY_FALLBACK_MS);
    });
  }

  // ── One-shot mode start ─────────────────────────────────────────────────

  private async _startOneShot(): Promise<this> {
    const eName = this.engineConfig.name;
    this.sessionId = `${eName}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    this._startTime = new Date().toISOString();
    this._isReady = true;
    this.emit(SESSION_EVENT.READY);
    this.emit(SESSION_EVENT.INIT, { type: 'system', subtype: 'init', session_id: this.sessionId });
    return this;
  }

  // ─── Send ────────────────────────────────────────────────────────────────

  async send(
    message: string | unknown[],
    options: SessionSendOptions = {},
  ): Promise<TurnResult | { requestId: number; sent: boolean }> {
    if (!this._isReady) throw new Error('Session not ready. Call start() first.');

    // Cleared per turn; set only by the estimate fallback below, so the run
    // ledger can tell measured usage from a guess.
    this._stats.tokensEstimated = false;

    if (this.engineConfig.persistent) {
      return this._sendPersistent(message, options);
    } else {
      return this._sendOneShot(message, options);
    }
  }

  // ── Persistent mode send ────────────────────────────────────────────────

  private async _sendPersistent(
    message: string | unknown[],
    options: SessionSendOptions,
  ): Promise<TurnResult | { requestId: number; sent: boolean }> {
    const requestId = ++this.currentRequestId;
    if (!options.waitForComplete) {
      this._writeMessage(message, options);
      this._oweResult();
      return { requestId, sent: true };
    }

    this._isBusy = true;
    try {
      const deadline = Date.now() + (options.timeout || TURN_TIMEOUT_MS);
      if (this._owedResult) await this._awaitOwedResult(deadline - Date.now());
      this._turnApplied = { in: 0, out: 0, cached: 0 };
      this._turnRequestPromptTokens = 0;
      this._turnCompacts = typeof message === 'string' && /^\/compact(?:\s|$)/.test(message);
      this._writeMessage(message, options);
      return await this._waitForTurnComplete(Math.max(1, deadline - Date.now()));
    } finally {
      this._isBusy = false;
      if (options.callbacks) this._streamCallbacks = null;
    }
  }

  private _oweResult(): void {
    if (this._owedResult) return;
    let settle = (): void => {};
    const arrived = new Promise<void>((resolve) => (settle = resolve));
    this._owedResult = { arrived, settle };
  }

  /** The result owed arrived, or it never will. */
  private _settleOwedResult(): void {
    clearTimeout(this._owedResult?.giveUp);
    this._owedResult?.settle();
    this._owedResult = undefined;
  }

  /**
   * The turn reported an error: a notice it goes on after (a retry) and a result
   * to come, or its end with no result at all. Nothing tells them apart but what
   * follows, so the result is owed for a while only.
   */
  private _oweResultAfterError(): void {
    if (this._isBusy) this._oweResult();
    const owed = this._owedResult;
    if (!owed) return;
    clearTimeout(owed.giveUp);
    owed.giveUp = setTimeout(() => this._settleOwedResult(), RESULT_AFTER_ERROR_MS);
    owed.giveUp.unref?.();
  }

  private async _awaitOwedResult(timeoutMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `the previous turn is still running on custom engine '${this.engineConfig.name}', so this message was not sent`,
            ),
          ),
        timeoutMs,
      );
    });
    try {
      await Promise.race([this._owedResult?.arrived, late]);
    } finally {
      clearTimeout(timer);
    }
    // The process may have ended, or stop() run, while this send waited.
    if (!this._isReady) throw new Error('Session not ready. Call start() first.');
  }

  /** Write one user message to the CLI's stdin. */
  private _writeMessage(message: string | unknown[], options: SessionSendOptions): void {
    if (!this.proc) throw new Error('Session not ready. Call start() first.');

    // No plan mode: SessionManager asks for a plan in the message itself (no `planPerSend`), and a
    // direct caller's `plan` gets the same instruction, once.
    let finalMessage = typeof message === 'string' && options.plan ? withPlanInstruction(message) : message;
    if (this._instructionsPending) {
      this._instructionsPending = false;
      finalMessage =
        typeof finalMessage === 'string'
          ? this._withAppendedInstructions(finalMessage)
          : [{ type: 'text', text: this.options.appendSystemPrompt!.trim() }, ...finalMessage];
    }
    if (typeof finalMessage === 'string' && (options.effort === 'high' || options.effort === 'max')) {
      finalMessage = `ultrathink\n\n${finalMessage}`;
    }

    const payload = {
      type: 'user',
      message: {
        role: 'user',
        content: typeof finalMessage === 'string' ? [{ type: 'text', text: finalMessage }] : finalMessage,
      },
    };

    const stdin = this.proc.stdin;
    if (!stdin || stdin.writable === false) {
      throw new Error('Session stdin is not writable (process may have exited). Call start() first.');
    }
    stdin.write(JSON.stringify(payload) + '\n', (err) => {
      if (!err) return;
      this._settleOwedResult();
      this._emitError(new Error(`Failed to write to stdin: ${err.message}`));
    });

    if (options.callbacks) this._streamCallbacks = options.callbacks;
  }

  // ── One-shot mode send ──────────────────────────────────────────────────

  private async _sendOneShot(
    message: string | unknown[],
    options: SessionSendOptions,
  ): Promise<TurnResult | { requestId: number; sent: boolean }> {
    const requestId = ++this.currentRequestId;
    const textMessage = typeof message === 'string' ? message : JSON.stringify(message);

    // The process of a turn that timed out may still be running; never start
    // a second one beside it.
    if (this.oneShotProcs.stopping) {
      await this.oneShotProcs.settle(this.engineConfig.name);
      // stop() may have run while this send waited.
      if (!this._isReady) throw new Error('Session not ready. Call start() first.');
    }

    if (!options.waitForComplete) {
      this._runOneShot(textMessage, options).catch((err) => this._emitError(err));
      return { requestId, sent: true };
    }

    this._isBusy = true;
    try {
      return await this._runOneShot(textMessage, options);
    } finally {
      this._isBusy = false;
    }
  }

  private async _runOneShot(message: string, options: SessionSendOptions): Promise<TurnResult> {
    const a = this.engineConfig.args;
    const args: string[] = [];

    // Resume across sends when the CLI reported a real session id (or caller passed resumeSessionId).
    const resumeId = this._cliSessionId;
    const resuming = !!(resumeId && a.resume);

    // Print mode + message. Without resume, nothing carries over between sends,
    // so instructions the CLI has no flag for lead every message; a resumed
    // conversation has them once this session's first send carried them.
    const carry = !a.appendSystemPrompt && !(resuming && this._instructionsSent);
    const prompt = carry ? this._withAppendedInstructions(message) : message;
    if (a.print) args.push(a.print);
    args.push(prompt);

    // Output format
    if (a.outputFormat && a.outputFormatValue) args.push(a.outputFormat, a.outputFormatValue);

    // Resume
    if (resuming) args.push(a.resume!, resumeId!);

    // Permission mode
    this._appendPermissionArgs(args);

    // Skip permissions
    this._appendSkipPermissionsArg(args);

    // Model
    if (this.options.model && a.model) args.push(a.model, this.options.model);

    // System prompts
    if (this.options.systemPrompt && a.systemPrompt) {
      args.push(a.systemPrompt, this.options.systemPrompt);
    }
    if (this.options.appendSystemPrompt && a.appendSystemPrompt) {
      args.push(a.appendSystemPrompt, this.options.appendSystemPrompt);
    }

    // Max turns
    if (this.options.maxTurns && a.maxTurns) {
      args.push(a.maxTurns, String(this.options.maxTurns));
    }

    // Effort
    const effort = a.effort ? this._effortValue() : undefined;
    if (effort) {
      args.push(a.effort!, effort);
    }

    // Workspace
    if (this.options.cwd && a.workspace) {
      args.push(a.workspace, this.options.cwd);
    }

    // Extra static args
    if (a.extra?.length) args.push(...a.extra);

    const timeout = options.timeout || TURN_TIMEOUT_MS;
    const spawnEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.engineConfig.env,
    };

    return new Promise<TurnResult>((resolve, reject) => {
      const turn: OneShotTurn = {
        text: '',
        streamed: '',
        requests: { in: 0, out: 0, cached: 0 },
        gotUsage: false,
      };
      let stderr = '';
      let settled = false;

      const proc = spawnEngine(this.engineBin, args, {
        launcher: this.options.launcher,
        cwd: this.options.cwd,
        env: spawnEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.currentProc = proc;
      this.oneShotProcs.track(proc);

      /** Count the turn by its requests, or else by its text, when the CLI reported no usage for the whole of it. */
      const estimateUsage = () => {
        const text = turn.text || turn.streamed;
        const { requests } = turn;
        const measured = requests.in + requests.out > 0;
        if (turn.gotUsage || !(measured || text)) return;
        const counts = measured
          ? { ...requests }
          : { in: estimateTokens(prompt), out: estimateTokens(text), cached: 0 };
        this._addTokens(counts);
        this._stats.tokensEstimated = true;
        turn.dropEstimate = () => {
          this._addTokens({ in: -counts.in, out: -counts.out, cached: -counts.cached });
          this._stats.tokensEstimated = false;
        };
      };

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          killEngineTree(proc);
          estimateUsage();
          // The request cut short reported nothing, so what the others reported is a lower bound.
          if (turn.gotUsage) this._stats.tokensEstimated = true;
          reject(new Error(`Timeout waiting for ${this.engineConfig.name} response`));
        }
      }, timeout);

      const rl = new LineReader(proc.stdout, (line) => {
        if (!line.trim()) return;
        try {
          const event = JSON.parse(line) as Record<string, unknown>;
          this._handleOneShotEvent(event, options, turn);
        } catch {
          // Non-JSON line — treat as plain text
          turn.text += line + '\n';
          try {
            options.callbacks?.onText?.(line + '\n');
          } catch {
            /* ignore callback errors */
          }
          this.emit(SESSION_EVENT.TEXT, line + '\n');
        }
      });
      this._currentRl = rl;

      proc.stderr?.on('data', (data: Buffer) => {
        const sanitized = this.sanitize(data.toString());
        stderr += sanitized;
        this.emit(SESSION_EVENT.LOG, `[${this.engineConfig.name}-stderr] ${sanitized}`);
      });

      proc.on('close', (code) => {
        clearTimeout(timer);
        this.currentProc = null;
        if (this._currentRl) {
          this._currentRl.close();
          this._currentRl = null;
        }

        if (settled) return;
        settled = true;

        const now = new Date().toISOString();
        // One expression for the outcome, feeding the counter here and the
        // `stop_reason` below.
        const failure = turn.failure ?? (code !== 0 || !turn.text ? turn.errorEvent : undefined);
        const ok = code === 0 && failure === undefined;
        this._stats.turns++;
        if (ok) this._stats.turnsSucceeded++;
        if (ok && carry) this._instructionsSent = true;
        this._stats.lastActivity = now;
        if (ok) this._checkContextHigh(this._lastPromptTokens);

        estimateUsage();

        this._history.push({ time: now, type: 'result', event: { text: turn.text, code } });
        if (this._history.length > MAX_HISTORY_ITEMS) this._history.shift();

        const event: StreamEvent = {
          type: 'result',
          result: turn.text,
          stop_reason: ok ? 'end_turn' : 'error',
        };

        this.emit(SESSION_EVENT.RESULT, event);
        this.emit(SESSION_EVENT.TURN_COMPLETE, event);

        if (ok) resolve({ text: turn.text, event });
        else reject(new Error(failure || stderr || `${this.engineConfig.name} exited with code ${code}`));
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

  // ─── Event Handling (Persistent mode) ───────────────────────────────────

  private _handlePersistentEvent(event: StreamEvent): void {
    const type = event.type;
    this._stats.lastActivity = new Date().toISOString();

    this._history.push({ time: this._stats.lastActivity, type, event });
    if (this._history.length > MAX_HISTORY_ITEMS) this._history.shift();

    // The turn works on after its error, so its result will come.
    if (type === 'stream_event' || type === 'assistant' || type === 'tool_use' || type === 'tool_result') {
      clearTimeout(this._owedResult?.giveUp);
    }

    switch (type) {
      case 'system':
        if (event.subtype === 'init') {
          this.sessionId = event.session_id;
          this._startTime = new Date().toISOString();
          this.emit(SESSION_EVENT.INIT, event);
        }
        this.emit(SESSION_EVENT.SYSTEM, event);
        break;

      case 'stream_event': {
        const inner = (event as Record<string, unknown>).event as Record<string, unknown> | undefined;
        if (!inner) break;
        const innerType = inner.type as string;

        // A tool_use block is reported from the `assistant` event that repeats it
        // with its input, not from `content_block_start` too — see the claude wrapper.
        if (innerType === 'content_block_delta') {
          const delta = (inner as Record<string, unknown>).delta as Record<string, unknown> | undefined;
          if (delta?.type === 'text_delta' && delta.text) {
            try {
              this._streamCallbacks?.onText?.(delta.text as string);
            } catch {
              /* ignore */
            }
            this.emit(SESSION_EVENT.TEXT, delta.text);
          }
        } else if (innerType === 'message_delta') {
          const usage = (inner as Record<string, unknown>).usage as Record<string, unknown> | undefined;
          if (usage) {
            const counts = readUsage(usage);
            this._addTokens(counts);
            this._turnApplied.in += counts.in;
            this._turnApplied.out += counts.out;
            this._turnApplied.cached += counts.cached;
          }
        }
        this.emit(SESSION_EVENT.STREAM_EVENT, event);
        break;
      }

      case 'user':
        this._stats.turns++;
        this.emit(SESSION_EVENT.USER_ECHO, event);
        break;

      case 'assistant': {
        this.emit(SESSION_EVENT.ASSISTANT, event);
        // Each request's own usage: its prompt is the context's size. A subagent's
        // request (`parent_tool_use_id`) measures the subagent's context, not this one.
        const prompt = readUsage(event.message?.usage as Record<string, unknown> | undefined).in;
        if (prompt > 0 && !(event as Record<string, unknown>).parent_tool_use_id) {
          this._turnRequestPromptTokens = prompt;
        }
        if (event.message?.content && Array.isArray(event.message.content)) {
          for (const block of event.message.content) {
            if (block.type === 'tool_use') {
              this._stats.toolCalls++;
              const toolEvent = {
                tool: {
                  name: (block as Record<string, unknown>).name,
                  input: (block as Record<string, unknown>).input || {},
                },
              };
              try {
                this._streamCallbacks?.onToolUse?.(toolEvent);
              } catch {
                /* ignore */
              }
              this.emit(SESSION_EVENT.TOOL_USE, toolEvent);
            }
          }
        }
        break;
      }

      case 'tool_use':
        this._stats.toolCalls++;
        try {
          this._streamCallbacks?.onToolUse?.(event);
        } catch {
          /* ignore */
        }
        this.emit(SESSION_EVENT.TOOL_USE, event);
        break;

      case 'tool_result':
        try {
          this._streamCallbacks?.onToolResult?.(event);
        } catch {
          /* ignore */
        }
        if ((event as Record<string, unknown>).is_error || (event as Record<string, unknown>).error) {
          this._stats.toolErrors++;
        }
        this.emit(SESSION_EVENT.TOOL_RESULT, event);
        break;

      case 'error':
        this._oweResultAfterError();
        this._emitError(new Error(this.sanitize(errorEventText(event as Record<string, unknown>))));
        break;

      case 'result': {
        const counts = readUsage((event as Record<string, unknown>).usage as Record<string, unknown> | undefined);
        // The result's figures are the turn's own and take the place of what its deltas added.
        const beyond = (key: keyof TokenCounts) => (counts[key] ? counts[key] - this._turnApplied[key] : 0);
        this._addTokens({ in: beyond('in'), out: beyond('out'), cached: beyond('cached') });
        this._turnApplied = { in: 0, out: 0, cached: 0 };
        // The result event is the only place the outcome is known, and it arrives once
        // per send — unlike the `user` echo that drives `turns`, which the CLI also
        // emits per tool-result batch. `is_error` is read as truthy on purpose: for a
        // persistent `custom` engine this event comes from an arbitrary CLI.
        if (!(event.is_error || event.stop_reason === 'error')) {
          this._stats.turnsSucceeded++;
        }

        const contextTokens = this._turnRequestPromptTokens || counts.in;
        this._turnRequestPromptTokens = 0;
        // The next turn's prompt is the compacted conversation, whose size is not known yet.
        if (this._turnCompacts) this._lastPromptTokens = 0;
        else if (contextTokens > 0) this._lastPromptTokens = contextTokens;
        this._turnCompacts = false;

        this._settleOwedResult();
        this.emit(SESSION_EVENT.RESULT, event);
        this.emit(SESSION_EVENT.TURN_COMPLETE, event);

        // The context is the prompt of the turn's last request, as on the claude
        // engine; the result's own prompt figures stand in when no request reported
        // usage. Not the session's summed tokens, which count the replayed history
        // once per turn. It fires at CONTEXT_HIGH_RATIO of the window when it is
        // known: the config's, else the registry's for the model.
        this._checkContextHigh(contextTokens);
        break;
      }

      default:
        this.emit(SESSION_EVENT.EVENT, event);
    }
  }

  // ─── Event Handling (One-shot mode) ─────────────────────────────────────

  private _handleOneShotEvent(event: Record<string, unknown>, options: SessionSendOptions, turn: OneShotTurn): void {
    const type = event.type as string;
    const markUsageReceived = () => {
      turn.gotUsage = true;
      turn.dropEstimate?.();
      turn.dropEstimate = undefined;
    };

    switch (type) {
      case 'system':
        if (event.session_id) {
          this.sessionId = String(event.session_id);
          this._cliSessionId = this.sessionId;
        }
        break;

      case 'session':
        if (event.id) {
          this.sessionId = String(event.id);
          this._cliSessionId = this.sessionId;
        }
        break;

      case 'user':
        // Echo of user prompt — skip
        break;

      case 'assistant': {
        const msg = event.message as Record<string, unknown> | undefined;
        if (!msg) break;
        const contentArr = msg.content as Array<{ type: string; text?: string }> | undefined;
        if (contentArr) {
          for (const block of contentArr) {
            if (block.type === 'text' && block.text) {
              turn.text += block.text;
              try {
                options.callbacks?.onText?.(block.text);
              } catch {
                /* ignore */
              }
              this.emit(SESSION_EVENT.TEXT, block.text);
            }
          }
        }
        break;
      }

      case 'message': {
        if (event.role === 'user') break;
        const text = (event.content as string) || '';
        if (text) {
          turn.text += text;
          try {
            options.callbacks?.onText?.(text);
          } catch {
            /* ignore */
          }
          this.emit(SESSION_EVENT.TEXT, text);
        }
        break;
      }

      case 'message_end': {
        const msg = event.message as Record<string, unknown> | undefined;
        if (!msg || msg.role !== 'assistant') break;
        const contentArr = msg.content as Array<{ type: string; text?: string }> | undefined;
        if (Array.isArray(contentArr)) {
          for (const block of contentArr) {
            if (block.type === 'text' && block.text) {
              turn.text += block.text;
              try {
                options.callbacks?.onText?.(block.text);
              } catch {
                /* ignore */
              }
              this.emit(SESSION_EVENT.TEXT, block.text);
            }
          }
        }
        // pi-coding-agent's usage: `input` is the uncached part of the prompt, beside
        // `cacheRead` and `cacheWrite`; `tokensIn` counts the whole prompt, as on the
        // other engines, with the cached reads in `cachedTokens`. A cost the CLI
        // priced itself (`cost.total`, 0 for a model its catalog has no price for)
        // is taken as reported.
        const usage = msg.usage as (Record<string, number> & { cost?: { total?: number } }) | undefined;
        if (usage) {
          const cached = usage.cacheRead || 0;
          const input = (usage.input || 0) + cached + (usage.cacheWrite || 0);
          const output = usage.output || 0;
          if (input || output) {
            this._stats.tokensIn += input;
            this._stats.tokensOut += output;
            this._stats.cachedTokens += cached;
            this._lastPromptTokens = input;
            const reported = usage.cost?.total;
            if (typeof reported === 'number' && Number.isFinite(reported) && reported > 0) {
              this._reported.costUsd += reported;
              this._reported.tokensIn += input;
              this._reported.tokensOut += output;
              this._reported.cachedTokens += cached;
            }
            this._updateCost();
            markUsageReceived();
          }
        }
        // pi's JSON mode exits 0 on a refused or aborted request: only this event says the turn failed.
        turn.failure =
          msg.stopReason === 'error' || msg.stopReason === 'aborted'
            ? this.sanitize(String(msg.errorMessage || `Request ${msg.stopReason}`))
            : undefined;
        if (turn.failure) this.emit(SESSION_EVENT.LOG, `[${this.engineConfig.name}-error] ${turn.failure}`);
        break;
      }

      case 'tool_use':
      case 'tool_execution_start':
        this._stats.toolCalls++;
        try {
          options.callbacks?.onToolUse?.(event);
        } catch {
          /* ignore */
        }
        this.emit(SESSION_EVENT.TOOL_USE, event);
        break;

      case 'tool_result':
      case 'tool_execution_end':
        try {
          options.callbacks?.onToolResult?.(event);
        } catch {
          /* ignore */
        }
        if (event.is_error || event.isError) this._stats.toolErrors++;
        this.emit(SESSION_EVENT.TOOL_RESULT, event);
        break;

      case 'result': {
        const usage = event.usage as Record<string, unknown> | undefined;
        if (usage) {
          this._addTokens(readUsage(usage));
          markUsageReceived();
        }
        const resultStr = event.result as string | undefined;
        if (resultStr && !turn.text) turn.text = resultStr;
        turn.failure =
          event.is_error || event.stop_reason === 'error'
            ? this.sanitize(resultStr || (event.error ? errorEventText(event) : 'the turn ended in an error'))
            : undefined;
        // ZCode's result line: its answer in `response`, the session in `sessionId`.
        if (typeof event.response === 'string' && !turn.text) turn.text = event.response;
        if (typeof event.sessionId === 'string' && event.sessionId) {
          this.sessionId = event.sessionId;
          this._cliSessionId = event.sessionId;
        }
        break;
      }

      // ZCode's `--output-format stream-json` (CLI 0.18.4): `{ type, payload, sessionId }` per line.
      case 'model.streaming': {
        const payload = event.payload as { kind?: string; delta?: string } | undefined;
        if (payload?.kind === 'text_delta' && payload.delta) {
          turn.streamed += payload.delta;
          try {
            options.callbacks?.onText?.(payload.delta);
          } catch {
            /* ignore */
          }
          this.emit(SESSION_EVENT.TEXT, payload.delta);
        }
        break;
      }

      case 'session.updated': {
        // Each model request's usage, as it ends: its prompt (cached reads and writes included) is the context.
        const usage = readUsage((event.payload as { usage?: Record<string, unknown> } | undefined)?.usage);
        if (usage.in > 0) this._lastPromptTokens = usage.in;
        turn.requests.in += usage.in;
        turn.requests.out += usage.out;
        turn.requests.cached += usage.cached;
        break;
      }

      case 'tool.updated': {
        const payload = event.payload as
          | { toolName?: string; input?: unknown; kind?: string; result?: { success?: boolean } }
          | undefined;
        if (!payload) break;
        // One call goes `scheduled` (with its input), `started`, `result`; a `batch` sums a parallel group.
        if (payload.kind === 'scheduled' && payload.toolName) {
          this._stats.toolCalls++;
          const toolEvent = { tool: { name: payload.toolName, input: payload.input } };
          try {
            options.callbacks?.onToolUse?.(toolEvent);
          } catch {
            /* ignore */
          }
          this.emit(SESSION_EVENT.TOOL_USE, toolEvent);
        } else if (payload.kind === 'result' && payload.result) {
          if (payload.result.success === false) this._stats.toolErrors++;
          try {
            options.callbacks?.onToolResult?.(event);
          } catch {
            /* ignore */
          }
          this.emit(SESSION_EVENT.TOOL_RESULT, event);
        }
        break;
      }

      case 'error':
        turn.errorEvent = this.sanitize(errorEventText(event));
        this.emit(SESSION_EVENT.LOG, `[${this.engineConfig.name}-error] ${turn.errorEvent}`);
        break;

      default:
        break;
    }
  }

  // ─── Wait for Turn Complete (Persistent mode) ───────────────────────────

  private _waitForTurnComplete(timeout: number): Promise<TurnResult> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let streamedText = '';
      let allAssistantText = '';
      const toolNames: string[] = [];

      const onText = (chunk: string) => {
        streamedText += chunk;
      };
      this.on(SESSION_EVENT.TEXT, onText);

      const onAssistant = (event: StreamEvent) => {
        if (event.message?.content && Array.isArray(event.message.content)) {
          for (const block of event.message.content) {
            if (block.type === 'text' && block.text) allAssistantText += block.text + '\n';
          }
        }
      };
      this.on(SESSION_EVENT.ASSISTANT, onAssistant);

      const onToolUse = (event: Record<string, unknown>) => {
        const tool = event.tool as Record<string, string> | undefined;
        toolNames.push(tool?.name || (event.name as string) || 'unknown');
      };
      this.on(SESSION_EVENT.TOOL_USE, onToolUse);

      const cleanup = () => {
        clearTimeout(timer);
        this.removeListener(SESSION_EVENT.TEXT, onText);
        this.removeListener(SESSION_EVENT.ASSISTANT, onAssistant);
        this.removeListener(SESSION_EVENT.TOOL_USE, onToolUse);
        this.removeListener(SESSION_EVENT.TURN_COMPLETE, onTurnComplete);
        this.removeListener(SESSION_EVENT.ERROR, onError);
        this.removeListener(SESSION_EVENT.CLOSE, onClose);
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        this._oweResult();
        reject(new Error('Timeout waiting for response'));
      }, timeout);

      const onTurnComplete = (event: StreamEvent) => {
        if (settled) return;
        settled = true;
        cleanup();
        let text =
          ((event as Record<string, unknown>).result as string) || streamedText || allAssistantText.trim() || '';
        if (!text && toolNames.length > 0) {
          const unique = [...new Set(toolNames)];
          text = `[Agent completed ${toolNames.length} tool calls: ${unique.join(', ')}]`;
        }
        resolve({ text, event });
      };

      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onClose = (code: number) => {
        if (settled) return;
        settled = true;
        cleanup();
        const text = streamedText || allAssistantText.trim() || '';
        resolve({
          text,
          event: {
            type: 'result',
            result: text,
            stop_reason: 'process_exit',
            exit_code: code,
            stderr_tail: this._stderrTail?.suffix() ?? '',
          } as StreamEvent,
        });
      };

      this.once(SESSION_EVENT.TURN_COMPLETE, onTurnComplete);
      this.once(SESSION_EVENT.ERROR, onError);
      this.once(SESSION_EVENT.CLOSE, onClose);
    });
  }

  // ─── Utilities ───────────────────────────────────────────────────────────

  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    const ctxWindow = this.engineConfig.contextWindow ?? 200_000;
    return {
      turns: this._stats.turns,
      turnsSucceeded: this._stats.turnsSucceeded,
      toolCalls: this._stats.toolCalls,
      toolErrors: this._stats.toolErrors,
      tokensIn: this._stats.tokensIn,
      tokensOut: this._stats.tokensOut,
      cachedTokens: this._stats.cachedTokens,
      costUsd: Math.round(this._stats.costUsd * 10000) / 10000,
      isReady: this._isReady,
      startTime: this._startTime,
      lastActivity: this._stats.lastActivity,
      contextPercent: Math.min(100, Math.round((this._lastPromptTokens / ctxWindow) * 100)),
      retries: 0,
      tokensEstimated: this._stats.tokensEstimated,
      sessionId: this.sessionId,
      uptime: this._startTime ? Math.round((Date.now() - new Date(this._startTime).getTime()) / 1000) : 0,
    };
  }

  getHistory(limit = DEFAULT_HISTORY_LIMIT): Array<{ time: string; type: string; event: unknown }> {
    return this._history.slice(-limit);
  }

  async compact(summary?: string): Promise<TurnResult | { requestId: number; sent: boolean }> {
    if (!this.engineConfig.persistent) {
      const event: StreamEvent = {
        type: 'result',
        result: `${this.engineConfig.name} engine does not support compaction (one-shot mode)`,
        compacted: false,
      };
      return { text: event.result as string, event };
    }
    const msg = summary ? `/compact ${summary}` : '/compact';
    return this.send(msg, { waitForComplete: true, timeout: COMPACT_TIMEOUT_MS });
  }

  getEffort(): EffortLevel {
    return this.options.effort || 'auto';
  }
  setEffort(level: EffortLevel): void {
    this.options.effort = level;
  }

  getCost(): CostBreakdown {
    const pricing = getModelPricing(this.options.model, this.engineConfig);
    const cachedPrice = pricing.cached ?? 0;
    const nonCachedIn = Math.max(0, this._stats.tokensIn - this._stats.cachedTokens);
    return {
      model: this.options.model || this.engineConfig.name,
      tokensIn: this._stats.tokensIn,
      tokensOut: this._stats.tokensOut,
      cachedTokens: this._stats.cachedTokens,
      pricing: { inputPer1M: pricing.input, outputPer1M: pricing.output, cachedPer1M: cachedPrice || undefined },
      breakdown: {
        inputCost: (nonCachedIn / 1_000_000) * pricing.input,
        cachedCost: (this._stats.cachedTokens / 1_000_000) * cachedPrice,
        outputCost: (this._stats.tokensOut / 1_000_000) * pricing.output,
      },
      totalUsd: this._stats.costUsd,
    };
  }

  resolveModel(alias: string): string {
    return resolveAlias(alias);
  }

  pause(): void {
    this._isPaused = true;
    this.emit(SESSION_EVENT.PAUSED, { sessionId: this.sessionId });
  }
  resume(): void {
    this._isPaused = false;
    this.emit(SESSION_EVENT.RESUMED, { sessionId: this.sessionId });
  }

  stop(): void {
    // Persistent mode cleanup
    if (this._rl) {
      this._rl.close();
      this._rl = null;
    }
    if (this.proc) {
      const pid = this.proc.pid!;
      this.proc.stdin?.end();
      this.proc.stdout?.destroy();
      this.proc.stderr?.destroy();
      try {
        process.kill(-pid, 'SIGTERM');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') {
          try {
            this.proc.kill('SIGTERM');
          } catch {
            /* ESRCH expected */
          }
        }
      }
      const p = this.proc;
      setTimeout(() => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          /* ESRCH expected */
        }
        try {
          p.kill('SIGKILL');
        } catch {
          /* ESRCH expected */
        }
      }, STOP_SIGKILL_DELAY_MS);
      this.proc = null;
    }

    // One-shot mode cleanup
    if (this._currentRl) {
      this._currentRl.close();
      this._currentRl = null;
    }
    if (this.currentProc) {
      this.currentProc.stdin?.end();
      this.currentProc.stdout?.destroy();
      this.currentProc.stderr?.destroy();
      killEngineTree(this.currentProc);
      this.currentProc = null;
    }
    this.oneShotProcs.killAll();

    this._isReady = false;
    this._isPaused = false;
    this._settleOwedResult();
    this.emit(SESSION_EVENT.CLOSE, 143);
  }

  // ─── Private ─────────────────────────────────────────────────────────────

  /**
   * Put `appendSystemPrompt` at the top of a message, for a CLI that maps no
   * flag for it — the channel the built-in engines without one use. A user turn
   * binds less firmly than a system prompt, but a council seat's charter would
   * otherwise not arrive at all.
   */
  private _withAppendedInstructions(message: string): string {
    const instructions = this.options.appendSystemPrompt?.trim();
    return instructions ? `${instructions}\n\n---\n\n${message}` : message;
  }

  /** Whether the session is held to reading: then its CLI runs the config's `plan` value. */
  private get _readOnly(): boolean {
    return this.options.sandboxMode === 'read-only';
  }

  /** The skip-permissions flag, which a read-only session never gets. */
  private _appendSkipPermissionsArg(args: string[]): void {
    const flag = this.engineConfig.args.skipPermissions;
    if (this.options.dangerouslySkipPermissions && flag && !this._readOnly) args.push(flag);
  }

  private _appendPermissionArgs(args: string[]): void {
    const a = this.engineConfig.args;
    const mode = this.options.permissionMode;

    // A custom engine is an arbitrary CLI: we have no way to derive its
    // read-only flag. A read-only session runs the config's `plan` value,
    // whatever permission mode it was given (that mode, acceptEdits by
    // default, may map to a writing one). A config with no `plan` value
    // refuses the session rather than spawn a process that can write.
    if (this._readOnly) {
      const plan = customPlanMode(this.engineConfig);
      if (!a.permissionMode || !plan) {
        throw new Error(
          `Custom engine '${this.engineConfig.name}' cannot honor sandboxMode 'read-only': ` +
            `set args.permissionMode and permissionModes.plan to the CLI's read-only/plan value, ` +
            `or start the session without sandboxMode.`,
        );
      }
      args.push(a.permissionMode, plan);
      return;
    }

    if (!mode || !a.permissionMode) return;

    // Map mode name if the engine uses different names
    const mapped = this.engineConfig.permissionModes?.[mode] ?? mode;
    args.push(a.permissionMode, mapped);
  }

  private _addTokens(counts: TokenCounts): void {
    this._stats.tokensIn += counts.in;
    this._stats.tokensOut += counts.out;
    this._stats.cachedTokens += counts.cached;
    this._updateCost();
  }

  private _updateCost(): void {
    const pricing = getModelPricing(this.options.model, this.engineConfig);
    const cachedPrice = pricing.cached ?? 0;
    // What the CLI priced itself counts as reported; the rest is priced here.
    const cachedTokens = Math.max(0, this._stats.cachedTokens - this._reported.cachedTokens);
    const tokensIn = Math.max(0, this._stats.tokensIn - this._reported.tokensIn);
    const tokensOut = Math.max(0, this._stats.tokensOut - this._reported.tokensOut);
    const nonCachedIn = Math.max(0, tokensIn - cachedTokens);
    this._stats.costUsd =
      this._reported.costUsd +
      (nonCachedIn / 1_000_000) * pricing.input +
      (cachedTokens / 1_000_000) * cachedPrice +
      (tokensOut / 1_000_000) * pricing.output;
  }

  /**
   * The CLI's value for the session's effort: the config's `effortValues` entry
   * when it maps levels (a level it leaves out is not passed), else the level as
   * named; none for `auto`.
   */
  private _effortValue(): string | undefined {
    const level = this.options.effort;
    if (!level || level === 'auto') return undefined;
    const values = this.engineConfig.effortValues;
    return values ? values[level] || undefined : level;
  }

  /** onContextHigh, once per session, when a turn's prompt passes CONTEXT_HIGH_RATIO of the known window. */
  private _checkContextHigh(contextTokens: number): void {
    const window =
      this.engineConfig.contextWindow ?? (this.options.model ? knownContextWindow(this.options.model) : undefined);
    const threshold = window ? Math.round(window * CONTEXT_HIGH_RATIO) : CONTEXT_HIGH_THRESHOLD;
    if (contextTokens > threshold && !this._contextHighFired) {
      this._contextHighFired = true;
      this.emit('hook:onContextHigh', { tokensUsed: contextTokens, threshold });
    }
  }
}
