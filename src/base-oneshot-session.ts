/**
 * Base class for one-shot (process-per-send) session engines.
 *
 * Shared by Codex, Gemini, and Cursor — eliminates ~200 LOC of duplication
 * per engine. Subclasses only implement _run() (engine-specific CLI invocation)
 * and optionally override _cleanupProc() for extra cleanup (the output reader, streams).
 */

import { ChildProcess } from 'node:child_process';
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
  type TurnResult,
  type CostBreakdown,
  getModelPricing as _getModelPricingBase,
} from './types.js';
import { estimateTokens, resolveAlias, getContextWindow } from './models.js';
import { EngineProcessSet, killEngineTree } from './engine-spawn.js';
import { MAX_HISTORY_ITEMS, DEFAULT_HISTORY_LIMIT, SESSION_EVENT } from './constants.js';

// ─── Engine Configuration ──────────────────────────────────────────────────

/**
 * Parameterizes engine-specific behavior without requiring method overrides.
 * Passed to the BaseOneShotSession constructor by each subclass.
 */
export interface OneShotEngineConfig {
  /** Prefix for session ID generation, e.g. 'codex', 'gemini', 'cursor' */
  enginePrefix: string;
  /** Fallback model for pricing lookups when session has no explicit model */
  defaultModel: string;
  /** Model name shown in getCost() output; defaults to defaultModel if omitted */
  defaultModelDisplay?: string;
  /** Whether this engine tracks cached token pricing (Codex=false, Gemini/Cursor=true) */
  supportsCachedTokens: boolean;
  /**
   * Whether the engine's reported input-token count already contains the cached
   * reads it reports separately.
   *
   * This decides whether the cost math may subtract one from the other, and the
   * two answers are not interchangeable. Verified by checking each engine's own
   * arithmetic against the `total` it reports for the same turn:
   *
   *   codex     total 19704 = input 19699 + output 5              → inclusive
   *   grok      total 30034 = input 19393 + output 17 + read 10624 → exclusive
   *   opencode  total 26315 = input 58    + output 17 + read 26240 → exclusive
   *
   * Subtracting on an exclusive engine removes tokens that were never in
   * `input` and prices them at the cached rate instead. It fails silently and
   * without bound: after two opencode turns the running cached total exceeds
   * the running input total, `Math.max(0, …)` clamps to zero, and the whole
   * session's input bills at the cached rate.
   *
   * Defaults to `true`, which is the behaviour every engine had before the flag
   * existed, so an engine that has not been measured keeps its old numbers
   * rather than silently switching to new ones.
   */
  inputIncludesCachedTokens?: boolean;
  /** Human-readable engine name for compact() no-op message */
  engineDisplayName: string;
  /**
   * Whether the CLI has its own flag for `appendSystemPrompt` (grok: `--rules`).
   * An engine without one receives it at the top of the first message of each
   * conversation instead — see `_withAppendedInstructions`.
   */
  appendsSystemPromptNatively?: boolean;
}

/** Token counts as `_stats` keeps them. */
export interface TokenCounts {
  tokensIn: number;
  tokensOut: number;
  cachedTokens: number;
  cacheCreationTokens: number;
}

// ─── BaseOneShotSession ────────────────────────────────────────────────────

/** The label `start()` gives a session until its engine names the conversation: it resumes nothing. */
export function isOneShotLabel(id: string | undefined): boolean {
  return !!id && /^(?:codex|grok|cursor|opencode)-\d+-/.test(id);
}

export abstract class BaseOneShotSession extends EventEmitter implements ISession {
  protected options: SessionConfig;
  protected engineBin: string;
  protected engineCfg: OneShotEngineConfig;

  private _isReady = false;
  private _isPaused = false;
  private _isBusy = false;
  /** Input tokens for the most recent turn only — see _recordTurnInputTokens(). */
  private _lastTurnTokensIn = 0;
  /** Set when a subclass reported the turn's prompt size itself for this turn. */
  private _turnTokensExplicit = false;
  /** Ensures the "cannot compact" warning is emitted once, not once per turn. */
  private _warnedNoCompaction = false;
  private _currentProc: ChildProcess | null = null;
  /** Every process this session started, until it closes; see `EngineProcessSet`. */
  private readonly _engineProcs = new EngineProcessSet();

  protected get currentProc(): ChildProcess | null {
    return this._currentProc;
  }

  protected set currentProc(proc: ChildProcess | null) {
    if (proc) {
      this._engineProcs.track(proc);
      this._starting = false;
    }
    this._currentProc = proc;
  }
  /** A turn is on its way and has no process yet: an interrupt now is kept for it (`_throwIfInterrupted`). */
  private _starting = false;
  private _interruptAsked = false;
  /** Ends the wait of the turn now in `_waitToStart`. */
  private _endWait?: (why: Error) => void;
  private currentRequestId = 0;
  private _startTime: string | null = null;
  private _history: Array<{ time: string; type: string; event: unknown }> = [];

  public sessionId?: string;
  protected _stats = {
    turns: 0,
    turnsSucceeded: 0,
    toolCalls: 0,
    toolErrors: 0,
    tokensIn: 0,
    tokensOut: 0,
    cachedTokens: 0,
    /**
     * Prompt tokens written into the cache, on engines whose `tokensIn`
     * excludes them. Priced at the plain input rate — a floor, not the exact
     * figure, since a provider that charges a cache-write premium is not
     * modelled here. Left at zero on engines whose input already contains them.
     */
    cacheCreationTokens: 0,
    costUsd: 0,
    lastActivity: null as string | null,
    /** Set by _markTurnEstimated() when this turn fell back to estimateTokens(). */
    tokensEstimated: false,
  };

  constructor(config: SessionConfig, bin: string, engineCfg: OneShotEngineConfig) {
    super();
    this.engineBin = bin;
    this.engineCfg = engineCfg;
    this.options = {
      ...config,
      permissionMode: config.permissionMode || 'bypassPermissions',
    };
  }

  // ── Property Accessors ─────────────────────────────────────────────────

  get pid(): number | undefined {
    return this.currentProc?.pid ?? undefined;
  }
  /** The engine executable this session runs. */
  get engineBinary(): string {
    return this.engineBin;
  }
  get isReady(): boolean {
    return this._isReady;
  }
  get isPaused(): boolean {
    return this._isPaused;
  }
  get isBusy(): boolean {
    // A timed-out turn has returned, but its process may still be running.
    return this._isBusy || this._engineProcs.stopping;
  }

  // ── start() ────────────────────────────────────────────────────────────

  async start(): Promise<this> {
    if (this.options.cwd) {
      this.options.cwd = path.resolve(this.options.cwd);
      if (!fs.existsSync(this.options.cwd)) {
        fs.mkdirSync(this.options.cwd, { recursive: true });
      }
    }
    this.sessionId = `${this.engineCfg.enginePrefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    this._startTime = new Date().toISOString();
    this._isReady = true;
    this.emit(SESSION_EVENT.READY);
    this.emit(SESSION_EVENT.INIT, { type: 'system', subtype: 'init', session_id: this.sessionId });
    return this;
  }

  // ── send() ─────────────────────────────────────────────────────────────

  /**
   * Whether the next turn continues a conversation the engine already holds.
   * Subclasses that resume a thread or conversation by id override this; an
   * engine that starts fresh on every turn keeps the default.
   */
  protected _continuesConversation(): boolean {
    return false;
  }

  /**
   * Deliver `appendSystemPrompt` to an engine that has no flag for it.
   *
   * Codex, Antigravity and OpenCode take no system-prompt argument, so the
   * option used to be dropped for them without a word — including every
   * council seat on those engines, whose whole charter travels this way. It is
   * put at the top of the first message of a conversation instead: a resumed
   * conversation already carries it, and repeating it on every turn would only
   * grow the thread. A user turn binds less firmly than a system prompt; it is
   * the strongest channel these CLIs offer.
   */
  protected _withAppendedInstructions(message: string): string {
    const instructions = this.options.appendSystemPrompt?.trim();
    if (!instructions || this.engineCfg.appendsSystemPromptNatively || this._continuesConversation()) return message;
    return `${instructions}\n\n---\n\n${message}`;
  }

  async send(
    message: string | unknown[],
    options: SessionSendOptions = {},
  ): Promise<TurnResult | { requestId: number; sent: boolean }> {
    if (!this._isReady) throw new Error('Session not ready. Call start() first.');
    const requestId = ++this.currentRequestId;
    const textMessage = this._withAppendedInstructions(typeof message === 'string' ? message : JSON.stringify(message));

    // Per-turn flag: cleared here, set only if this turn takes the estimate
    // fallback. Reading it after the turn tells the ledger whether the numbers
    // it is about to record were measured or guessed.
    this._stats.tokensEstimated = false;

    // The process of a turn that timed out may still be running; never start
    // a second one beside it.
    if (this._engineProcs.stopping) {
      await this._whileStarting(() => this._waitToStart(this._engineProcs.settle(this.engineCfg.engineDisplayName)));
      // stop() may have run while this send waited.
      if (!this._isReady) throw new Error('Session not ready. Call start() first.');
    }

    if (!options.waitForComplete) {
      const before = this._stats.tokensIn;
      this._whileStarting(() => this._run(textMessage, options))
        .then(() => this._recordTurnInputTokens(before))
        .catch((err) => {
          // Fire-and-forget: nothing may be listening, and an unheard 'error' throws.
          if (this.listenerCount(SESSION_EVENT.ERROR) > 0) this.emit(SESSION_EVENT.ERROR, err);
          else this.emit(SESSION_EVENT.LOG, `[error] ${(err as Error).message}`);
        });
      return { requestId, sent: true };
    }

    this._isBusy = true;
    const tokensInBefore = this._stats.tokensIn;
    try {
      return await this._whileStarting(() => this._run(textMessage, options));
    } finally {
      this._recordTurnInputTokens(tokensInBefore);
      this._isBusy = false;
    }
  }

  /**
   * Capture this turn's own input-token count.
   *
   * Subclasses accumulate into `_stats.tokensIn`, so the running total is the
   * sum over every turn — useless for "how full is the context right now".
   * Taking the delta around `_run()` gives the size of the prompt the engine
   * actually just processed, which for a thread-resuming engine (codex, agy) is
   * the live thread size. Without this, `contextPercent` was pinned at 0 and any
   * consumer gating on it — such as the openai-compat auto-compaction — could
   * never fire for a one-shot engine, so a thread grew until the CLI hard-failed
   * with a context-window error instead of degrading.
   */
  private _recordTurnInputTokens(before: number): void {
    // A subclass that can read the turn's prompt size directly wins over the
    // delta heuristic, which is only correct when `_stats.tokensIn` accumulates
    // per-turn values. Codex reports cumulative thread totals instead, so it
    // reports the subtraction itself — see PersistentCodexSession.
    if (this._turnTokensExplicit) {
      this._turnTokensExplicit = false;
      return;
    }
    const delta = this._stats.tokensIn - before;
    if (delta <= 0) return;
    // An estimate covers this turn's message only, not the conversation before it.
    this._lastTurnTokensIn = this._stats.tokensEstimated ? Math.max(delta, this._lastTurnTokensIn) : delta;
  }

  /**
   * Report the exact prompt size for the turn currently running, overriding the
   * delta heuristic in `_recordTurnInputTokens()` for this turn only.
   */
  protected _reportTurnInputTokens(tokens: number): void {
    if (tokens > 0) {
      this._lastTurnTokensIn = tokens;
      this._turnTokensExplicit = true;
    }
  }

  /** Forget the last turn's prompt size: a new conversation has had no turn yet. */
  protected _resetContextReading(): void {
    this._lastTurnTokensIn = 0;
    this._turnTokensExplicit = false;
  }

  /**
   * The context window `contextPercent` is measured against.
   *
   * Defaults to the registry entry for the session's model. Subclasses override
   * when the CLI enforces a smaller window than the model itself supports: the
   * number that matters here is the one that actually fails the request, not the
   * model's published maximum. Return 0 to disable the metric.
   */
  protected _effectiveContextWindow(): number {
    // Falls back to the engine's own default model, not to the registry's
    // catch-all 200K: a session that named no model still runs on something,
    // and that something is what `_getModelPricing()` already bills it as.
    // Measuring a grok session against 200K while pricing it as grok-4.6 (500K)
    // reported a half-full context as full. A session that names none is measured
    // against the model the engine reported running, once it has (`_billedModel`).
    return getContextWindow(
      this.options.resolvedModel || this.options.model || this._billedModel() || this.engineCfg.defaultModel,
    );
  }

  /**
   * How full the engine's context is, as a percentage of the model's window.
   *
   * Based on the last turn's input tokens rather than the running total: for an
   * engine that resumes a thread that is the live prompt size, and for one that
   * starts fresh each send it is that send's prompt. Returns 0 until a turn has
   * reported usage, so an engine that reports nothing behaves as before.
   */
  private _contextPercent(): number {
    if (this._lastTurnTokensIn <= 0) return 0;
    const window = this._effectiveContextWindow();
    if (!window) return 0;
    return Math.min(100, Math.round((this._lastTurnTokensIn / window) * 100));
  }

  /** Engine-specific: spawn the CLI and return a TurnResult. */
  protected abstract _run(message: string, options: SessionSendOptions): Promise<TurnResult>;

  // ── getStats() ─────────────────────────────────────────────────────────

  getStats(): SessionStats & { sessionId?: string; uptime: number } {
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
      contextPercent: this._contextPercent(),
      retries: 0,
      tokensEstimated: this._stats.tokensEstimated,
      sessionId: this.sessionId,
      uptime: this._startTime ? Math.round((Date.now() - new Date(this._startTime).getTime()) / 1000) : 0,
    };
  }

  // ── getHistory() ───────────────────────────────────────────────────────

  getHistory(limit = DEFAULT_HISTORY_LIMIT): Array<{ time: string; type: string; event: unknown }> {
    return this._history.slice(-limit);
  }

  // ── compact() ──────────────────────────────────────────────────────────

  /**
   * No-op for one-shot engines, but a *visible* one.
   *
   * The openai-compat auto-compaction gate calls this whenever contextPercent
   * crosses its threshold and discards the result, so an engine that cannot
   * compact used to fail silently: the thread kept growing until the CLI hard-
   * failed with a context-window error and nothing in the logs said why. The
   * warning is emitted once per session — the gate re-fires every turn once the
   * threshold is crossed, and repeating it would drown the log channel.
   */
  async compact(_summary?: string): Promise<TurnResult> {
    const message = `${this.engineCfg.engineDisplayName} engine does not support compaction`;
    if (!this._warnedNoCompaction) {
      this._warnedNoCompaction = true;
      this.emit(
        SESSION_EVENT.LOG,
        `[${this.engineCfg.enginePrefix}] ${message} — context will keep growing until the CLI refuses the request`,
      );
    }
    // `compacted: false` tells SessionManager nothing was compacted (ISession.compact).
    const event: StreamEvent = { type: 'result', result: message, compacted: false };
    return { text: message, event };
  }

  // ── Effort ─────────────────────────────────────────────────────────────

  getEffort(): EffortLevel {
    return this.options.effort || 'auto';
  }
  setEffort(level: EffortLevel): void {
    this.options.effort = level;
  }

  // ── getCost() ──────────────────────────────────────────────────────────

  getCost(): CostBreakdown {
    const pricing = this._getModelPricing();
    const displayModel = this._billedModel() || this.engineCfg.defaultModelDisplay || this.engineCfg.defaultModel;

    if (this.engineCfg.supportsCachedTokens) {
      const cachedPrice = pricing.cached ?? 0;
      const nonCachedIn = this._fullRateInputTokens();
      return {
        model: displayModel,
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
    // Non-cached path (e.g. Codex)
    return {
      model: displayModel,
      tokensIn: this._stats.tokensIn,
      tokensOut: this._stats.tokensOut,
      cachedTokens: 0,
      pricing: { inputPer1M: pricing.input, outputPer1M: pricing.output, cachedPer1M: undefined },
      breakdown: {
        inputCost: (this._stats.tokensIn / 1_000_000) * pricing.input,
        cachedCost: 0,
        outputCost: (this._stats.tokensOut / 1_000_000) * pricing.output,
      },
      totalUsd: this._stats.costUsd,
    };
  }

  // ── resolveModel() ─────────────────────────────────────────────────────

  resolveModel(alias: string): string {
    return resolveAlias(alias);
  }

  // ── pause / resume ─────────────────────────────────────────────────────

  pause(): void {
    this._isPaused = true;
    this.emit(SESSION_EVENT.PAUSED, { sessionId: this.sessionId });
  }
  resume(): void {
    this._isPaused = false;
    this.emit(SESSION_EVENT.RESUMED, { sessionId: this.sessionId });
  }

  // ── stop() ─────────────────────────────────────────────────────────────

  stop(): void {
    this._endWait?.(new Error('Session not ready: it was stopped before the turn started'));
    this._cleanupProc();
    // Also reaches a timed-out turn's process that the adapter no longer holds.
    this._engineProcs.killAll();
    this._isReady = false;
    this._isPaused = false;
    this.emit(SESSION_EVENT.CLOSE, 143);
  }

  /**
   * Stop the turn now running: its process ends, the session stays ready, and the conversation id is kept
   * (the next send resumes the same conversation). A turn that has not started its process yet starts none.
   * False when no turn is running.
   */
  interruptRun(): boolean {
    const starting = this._interruptStarting();
    if (!this.currentProc) return starting;
    this._cleanupProc();
    return true;
  }

  /** Run work that leads to a turn's process, from its first wait on. */
  protected async _whileStarting<T>(work: () => Promise<T>): Promise<T> {
    this._starting = true;
    this._interruptAsked = false;
    try {
      return await work();
    } finally {
      this._starting = false;
      this._interruptAsked = false;
    }
  }

  /** Call off the turn that has no process yet; false when none is on its way. */
  protected _interruptStarting(): boolean {
    if (this._starting) {
      this._interruptAsked = true;
      this._endWait?.(this._notStarted());
    }
    return this._starting;
  }

  /** Wait for what a turn needs before its process starts. A stop or an interrupt meanwhile ends the wait, and the turn. */
  protected async _waitToStart<T>(work: Promise<T>): Promise<T> {
    let end!: (why: Error) => void;
    const ended = new Promise<never>((_resolve, reject) => (end = reject));
    this._endWait = end;
    try {
      return await Promise.race([work, ended]);
    } finally {
      if (this._endWait === end) this._endWait = undefined;
    }
  }

  private _notStarted(): Error {
    return new Error(`the ${this.engineCfg.engineDisplayName} turn was interrupted before it started`);
  }

  /** For a turn whose waits run to their end (`_waitToStart` does not wait that long): an interrupt that came meanwhile ends the turn here. */
  protected _throwIfInterrupted(): void {
    if (this._interruptAsked) throw this._notStarted();
  }

  /** Override in subclasses that need extra cleanup (the output reader, stream destroy). */
  protected _cleanupProc(): void {
    if (this.currentProc) {
      killEngineTree(this.currentProc);
      this.currentProc = null;
    }
  }

  // ── Protected Helpers (for subclass _run() implementations) ────────────

  /**
   * The model this session is billed as, when known; the engine default applies
   * otherwise. The configured model, unless an engine can report what it ran.
   */
  protected _billedModel(): string | undefined {
    return this.options.model;
  }

  protected _getModelPricing() {
    return _getModelPricingBase(this._billedModel(), this.engineCfg.defaultModel);
  }

  /**
   * Call once from a subclass's close handler, with the same expression that
   * decides the turn's `stop_reason` and whether its promise resolves.
   *
   * `ok` is a required parameter rather than a second method so that the outcome
   * has one expression per engine: a turn classified as succeeded here cannot
   * disagree with the `stop_reason` built beside it.
   */
  protected _recordTurnComplete(ok: boolean): void {
    this._stats.turns++;
    if (ok) this._stats.turnsSucceeded++;
    this._stats.lastActivity = new Date().toISOString();
  }

  /**
   * Count a turn whose engine reported no usage by the length of its text, marked
   * as estimated. The function returned takes the estimate back, for usage that
   * still arrives from a process that is being stopped.
   */
  protected _estimateTurnUsage(prompt: string, reply: string): () => void {
    const tokensIn = estimateTokens(prompt);
    const tokensOut = estimateTokens(reply);
    this._stats.tokensIn += tokensIn;
    this._stats.tokensOut += tokensOut;
    this._markTurnEstimated();
    this._updateCost();
    return () => {
      this._stats.tokensIn -= tokensIn;
      this._stats.tokensOut -= tokensOut;
      this._stats.tokensEstimated = false;
      this._updateCost();
    };
  }

  /**
   * Call when a turn's figures are not the engine's full count of it. Marks
   * this turn's token counts (and therefore its cost) as estimated so the run
   * ledger can label them instead of presenting a guess as a measurement.
   */
  protected _markTurnEstimated(): void {
    this._stats.tokensEstimated = true;
  }

  protected _addHistory(event: { text: string; code: number | null }): void {
    const now = this._stats.lastActivity || new Date().toISOString();
    this._history.push({ time: now, type: 'result', event });
    if (this._history.length > MAX_HISTORY_ITEMS) this._history.shift();
  }

  /**
   * Input tokens that bill at the full rate — everything in `tokensIn` that is
   * not a cached read, plus the cache writes an exclusive engine reports apart
   * from `tokensIn`. See `inputIncludesCachedTokens` for why the subtraction is
   * conditional.
   */
  private _fullRateInputTokens(usage: TokenCounts = this._stats): number {
    const base =
      this.engineCfg.inputIncludesCachedTokens === false
        ? usage.tokensIn
        : Math.max(0, usage.tokensIn - usage.cachedTokens);
    return base + usage.cacheCreationTokens;
  }

  protected _updateCost(): void {
    this._stats.costUsd = this._registryCost(this._stats);
  }

  /** `usage` priced from the registry, at the session's model. */
  protected _registryCost(usage: TokenCounts): number {
    const pricing = this._getModelPricing();
    if (this.engineCfg.supportsCachedTokens) {
      const cachedPrice = pricing.cached ?? 0;
      return (
        (this._fullRateInputTokens(usage) / 1_000_000) * pricing.input +
        (usage.cachedTokens / 1_000_000) * cachedPrice +
        (usage.tokensOut / 1_000_000) * pricing.output
      );
    }
    return (
      ((usage.tokensIn + usage.cacheCreationTokens) / 1_000_000) * pricing.input +
      (usage.tokensOut / 1_000_000) * pricing.output
    );
  }
}
