/**
 * Spend caps, enforced by this runtime rather than by whichever CLI happens to
 * support a flag.
 *
 * `maxBudgetUsd` has been part of the public tool schema ("Max API spend (USD)")
 * and of council/fanout per-agent config for a long time, but the only thing it
 * ever did was append `--max-budget-usd` to the Claude Code CLI. Every other
 * engine ignored it silently, so a council of Codex agents ran with no cap at
 * all. These helpers move the decision into SessionManager, where every engine
 * passes through the same choke point.
 *
 * Accuracy caveat, deliberately surfaced rather than hidden: some engines report
 * real usage and some fall back to estimateTokens(). On the latter the cap is
 * best-effort. See skills/references/observability.md.
 *
 * A cap checked only between turns lets one turn run past it for as long as the
 * turn runs (an agy `/teamwork` runs for hours). A turn in flight under a cap is
 * therefore also measured while it runs (`LiveBudgetWatch`, from the engines'
 * `liveSpend`) and stopped once its tree passes the cap.
 */

export interface BudgetContext {
  session: string;
  engine: string;
}

/** Thrown when a session has already spent its cap and a further turn is refused. */
export class BudgetExceededError extends Error {
  readonly code = 'BUDGET_EXCEEDED';
  readonly session: string;
  readonly engine: string;
  readonly spentUsd: number;
  readonly capUsd: number;
  /**
   * The session whose turn, or whose background work (`background`), was stopped while it ran
   * (`LiveBudgetWatch`); absent when none was.
   */
  readonly stoppedTurnOf?: string;

  constructor(
    ctx: BudgetContext,
    spentUsd: number,
    capUsd: number,
    opts: { stoppedTurnOf?: string; background?: boolean } = {},
  ) {
    const work = opts.background ? 'background work' : 'turn';
    const stopped =
      opts.stoppedTurnOf === undefined
        ? ''
        : opts.stoppedTurnOf === ctx.session
          ? `The ${work} in flight was stopped. `
          : `The ${work} in flight on session "${opts.stoppedTurnOf}" was stopped. `;
    super(
      `Budget exceeded for session "${ctx.session}" (${ctx.engine}): ` +
        `spent $${spentUsd.toFixed(4)} of $${capUsd.toFixed(4)} cap. ` +
        stopped +
        `Raise maxBudgetUsd or start a new session to continue.`,
    );
    this.name = 'BudgetExceededError';
    this.session = ctx.session;
    this.engine = ctx.engine;
    this.spentUsd = spentUsd;
    this.capUsd = capUsd;
    if (opts.stoppedTurnOf !== undefined) this.stoppedTurnOf = opts.stoppedTurnOf;
  }
}

/**
 * Whether `capUsd` caps anything. An absent, non-finite or non-positive cap
 * means "no cap" — a cap of 0 is treated as unset rather than as "refuse
 * everything", matching how the existing tool schema is used.
 */
export function hasBudgetCap(capUsd: number | undefined): capUsd is number {
  return typeof capUsd === 'number' && Number.isFinite(capUsd) && capUsd > 0;
}

/** True when `spentUsd` has reached `capUsd`; never for a cap that caps nothing (`hasBudgetCap`). */
export function isBudgetExceeded(spentUsd: number, capUsd: number | undefined): boolean {
  if (!hasBudgetCap(capUsd)) return false;
  if (!Number.isFinite(spentUsd)) return false;
  return spentUsd >= capUsd;
}

/** Throw BudgetExceededError when the cap is already reached; otherwise return. */
export function checkBudget(spentUsd: number, capUsd: number | undefined, ctx: BudgetContext): void {
  if (isBudgetExceeded(spentUsd, capUsd)) {
    throw new BudgetExceededError(ctx, spentUsd, capUsd as number);
  }
}

/** How often a turn in flight under a spend cap is measured. */
export const LIVE_BUDGET_POLL_MS = 15_000;
/**
 * How long a turn stopped at a spend cap has to end before its engine's process tree is killed, and
 * how long it then has before the kill is sent again (`SIGKILL`, where the first was `SIGTERM`).
 */
export const LIVE_BUDGET_KILL_GRACE_MS = 10_000;

/** What a `LiveBudgetWatch` asks of the session whose turn it watches. */
export interface LiveBudgetHooks {
  /** The cap the turn's tree has passed now, if any; called on every poll. */
  check(): BudgetExceededError | undefined;
  /** Stop the turn the engine's own way. Called once, when a cap is passed. */
  interrupt(): unknown;
  /**
   * The turn is still running a grace period after the interrupt: kill the engine's process tree.
   * Called once more when it is still running a grace period after that.
   */
  kill(): void;
  /** The watch has ended, with the turn. */
  stopped?(): void;
}

/**
 * One turn in flight, held to a spend cap while it runs: measured every
 * `pollMs`; once a cap is passed the turn is interrupted, and if it has not
 * ended `graceMs` later its engine's process tree is killed, and killed again
 * `graceMs` after that if it still has not. `stop()`, called when the turn
 * ends, clears every timer, and no timer keeps the process alive.
 */
export class LiveBudgetWatch {
  private _tripped: BudgetExceededError | undefined;
  private poll: ReturnType<typeof setInterval> | undefined;
  private grace: ReturnType<typeof setTimeout> | undefined;
  private ended = false;

  constructor(
    private readonly hooks: LiveBudgetHooks,
    pollMs = LIVE_BUDGET_POLL_MS,
    private readonly graceMs = LIVE_BUDGET_KILL_GRACE_MS,
  ) {
    this.poll = setInterval(() => this.tick(), pollMs);
    this.poll.unref?.();
  }

  /** The cap the turn was stopped at; undefined while it was not. */
  get tripped(): BudgetExceededError | undefined {
    return this._tripped;
  }

  /** Whether the watch still holds a timer: polling, or waiting to kill. */
  get active(): boolean {
    return this.poll !== undefined || this.grace !== undefined;
  }

  /** The turn ended: no more polling, and no kill. */
  stop(): void {
    if (this.ended) return;
    this.ended = true;
    this.clear();
    try {
      this.hooks.stopped?.();
    } catch {
      // Bookkeeping only; the turn has ended either way.
    }
  }

  private tick(): void {
    if (this.ended || this._tripped) return;
    let over: BudgetExceededError | undefined;
    try {
      over = this.hooks.check();
    } catch {
      // A spend that cannot be read now is read again on the next poll.
      return;
    }
    if (!over) return;
    this._tripped = over;
    clearInterval(this.poll);
    this.poll = undefined;
    this.killAfterGrace(2);
    try {
      const pending = this.hooks.interrupt();
      if (pending instanceof Promise) pending.catch(() => undefined);
    } catch {
      // An engine that cannot be interrupted is killed once the grace period is over.
    }
  }

  /** Kill the turn's process tree `graceMs` from now unless it has ended: `times` kills at most, a grace period apart. */
  private killAfterGrace(times: number): void {
    this.grace = setTimeout(() => {
      this.grace = undefined;
      if (this.ended) return;
      try {
        this.hooks.kill();
      } catch {
        // Already gone.
      }
      // A process that outlives the first kill (a SIGTERM it handles) gets the second.
      if (times > 1 && !this.ended) this.killAfterGrace(times - 1);
    }, this.graceMs);
    this.grace.unref?.();
  }

  private clear(): void {
    if (this.poll !== undefined) clearInterval(this.poll);
    if (this.grace !== undefined) clearTimeout(this.grace);
    this.poll = undefined;
    this.grace = undefined;
  }
}
