/**
 * One classification of a usage-limit failure, for every engine: from a failed
 * turn's error text, its result event and the engine session's own structured
 * signal, decide whether the account or the endpoint refused the turn on a
 * usage or rate limit, and when it resets if the engine says.
 *
 * The shapes, as each engine reports them:
 *
 *  - Claude Code: the CLI answers a refused turn itself with a result event
 *    `is_error: true, api_error: 'usage_limit_reached', api_error_status: 429`
 *    ("You've hit your weekly limit"), after a `rate_limit_event` with
 *    `status: 'rejected'` and `resetsAt` in epoch seconds, which the session
 *    reads into `accountUsage` (measured on 2.1.322). Older CLIs wrote
 *    `Claude AI usage limit reached|<epoch seconds>`.
 *  - Codex (`codex exec`): the turn fails with a `turn.failed` / `error` event,
 *    whose message is "You've hit your usage limit. Upgrade to Plus to continue
 *    using Codex (…), or try again at Dec 1st, 2026 3:00 PM." (the time alone on
 *    the same day), or "Quota exceeded. Check your plan and billing details.",
 *    "Your workspace is out of credits…", "You hit your spend cap…", and for
 *    throttling "exceeded retry limit, last status: 429 Too Many Requests"
 *    (strings of codex 0.172.0).
 *  - codex-app: the same text, and the app-server's `codexErrorInfo` names it:
 *    `usageLimitExceeded`, `rateLimitExceeded`, `apiKeySpendLimitExceeded`,
 *    `projectSpendLimitExceeded`, `organizationSpendLimitExceeded`
 *    (`codex app-server generate-ts`, 0.172.0). The session keeps the last
 *    error as `lastError`.
 *  - Antigravity (agy): "You have exhausted your quota on this model.",
 *    "Your organization's prepaid balance is insufficient…", gRPC
 *    `RESOURCE_EXHAUSTED`, HTTP 429, `RATE_LIMIT_EXCEEDED` (strings of agy 1.5.19),
 *    and its plan's weekly allowance: "Individual quota reached. Please upgrade
 *    your subscription to increase your limits. Resets in 111h1m51s." (agy
 *    1.5.27, reported in issue #205).
 *  - Grok Build: a refused turn ends with
 *    `{"type":"error","message":"You’ve reached your free Grok Build usage limit for now. …"}`
 *    and exit 1 (captured on 1.0.92); grok's log has the API's own words,
 *    "API error (status 429 Too Many Requests): subscription:free-usage-exhausted: …
 *    Usage resets over a rolling 24-hour window", which the session reads back
 *    (`usageLimitSince`): its own calls' refusals, and another session's only
 *    where it says the account's allowance is spent.
 *  - Cursor: the server's error codes `FREE_USER_USAGE_LIMIT`,
 *    `PRO_USER_USAGE_LIMIT`, `*_RATE_LIMIT_EXCEEDED`, `RATE_LIMITED`,
 *    `GENERIC_RATE_LIMIT_EXCEEDED`, HTTP 429 as `resource_exhausted`
 *    (cursor-agent 2026.11.22), printed with the server's text.
 *  - OpenCode and ACP agents relay their provider's words: "Rate limit reached
 *    for …", `rate_limit_error`, `insufficient_quota`, "You exceeded your current
 *    quota", "Your credit balance is too low", HTTP 429.
 *
 * Text is read the same way on every engine, because an engine that relays a
 * provider (OpenCode, ACP, a custom CLI) words a limit the way that provider
 * does. Only a failed turn is classified: a reply that talks about limits is
 * not a refusal.
 */

import { STDERR_TAIL_MARK } from './stderr-tail.js';
import type { EngineType } from './types.js';

export interface UsageLimit {
  /** `usage`: an allowance is spent (a plan window, credits, a spend cap). `rate`: requests are throttled. */
  kind: 'usage' | 'rate';
  /** The engine's own words, as short as they come. */
  message: string;
  /** When the limit lifts, ISO, when the engine says. */
  resetsAt?: string;
}

/** A failed turn, as the session manager sees it. */
export interface TurnFailure {
  /** The error the send threw, or the failed result's text. */
  text: string;
  /** The result event of a turn that came back failed. */
  event?: Record<string, unknown>;
  /** The engine session, for its structured signal (Claude's `accountUsage`, codex-app's `lastError`, grok's log). */
  session?: unknown;
  /** When the turn started, epoch ms: a signal from before it belongs to another turn. */
  since?: number;
  /** Now, epoch ms (tests). */
  now?: number;
}

/** codex-app's `codexErrorInfo` names that mean an account or key limit. */
const CODEX_LIMIT_CODES: ReadonlySet<string> = new Set([
  'usageLimitExceeded',
  'rateLimitExceeded',
  'apiKeySpendLimitExceeded',
  'projectSpendLimitExceeded',
  'organizationSpendLimitExceeded',
]);

/**
 * A goal error code that means a usage or rate limit: the goal adapters'
 * `usageLimitExceeded` (`classifyClaudeError`), and codex-app's limit codes.
 */
export function isUsageLimitCode(code: string | null | undefined): boolean {
  return !!code && CODEX_LIMIT_CODES.has(code);
}

/** Words that say requests are throttled. */
const RATE_RE = new RegExp(
  [
    'rate[ _-]?limit|rate_limited|too many requests|resource[ _-]?exhausted',
    // 429 as a status: a stack frame, a token count, a test count or a request id can hold the number too.
    '(?<![\\s\\S])\\W{0,12}429\\b',
    '(?:status|http(?:\\/[\\d.]+)?|code|error|response|responded with)[^\\w\\n]{0,12}429\\b',
    // "Request rejected (429)", "failed: [429] busy", not the total in a runner's "3 failed (429)".
    '(?<!\\d )(?:rejected|failed)(?: with)?:? ?[(\\[]?429\\b',
    // In front of the response's JSON body.
    '(?<=\\s)429[ :-]{1,3}\\{"',
    // Opening a later line: the status alone, or with its body or reason. A quoted source line has its number there.
    '^[^\\w\\n]{0,12}429(?:[ :.]*$|[ :-]{0,3}\\{|[ :-]{1,3}(?:client|error|rate|request|quota|resource|usage|your?)\\b)',
    // "got 429 from", "returned a 429", not "got 429 rows".
    '\\b(?:got|received|returned|hit)[^\\w\\n]{1,3}(?:an? )?(?:http )?429\\b(?!-|[ \\t]+[a-z]{3,}s\\b)',
    '\\b429\\b\\W{0,3}(?:too many|status|response\\b)',
  ].join('|'),
  'im',
);

/** Words that say an allowance is spent. */
const USAGE_RE = new RegExp(
  [
    'usage[ _-]?limit', // codex, grok, Cursor's *_USAGE_LIMIT, "Usage limit reached"
    'hit your (?:\\w+ )?limit', // Claude Code "You've hit your limit", "hit your weekly limit"
    '\\b(?:weekly|daily|monthly|session|hourly|5-hour|opus|sonnet) limit\\b', // Claude Code "5-hour limit reached"
    'free[ _-]?usage[ _-]?exhausted', // grok's API
    'exhausted your (?:quota|capacity)', // agy, Gemini
    '(?<!dis[ck] )quota (?:exceeded|exhausted|reached)', // codex, Gemini, agy's "Individual quota reached"; not EDQUOT's "Disc quota exceeded" (macOS) or "Disk quota exceeded" (Linux)
    'insufficient_quota|exceeded your current quota', // OpenAI through OpenCode / ACP
    'out of credits|insufficient credits|credit balance is too low|prepaid balance is insufficient',
    'spend (?:cap|limit)', // codex "You hit your spend cap"
    '\\b(?:plan|credits?|spend(?:ing)?|quota) limit reached', // an account's allowance, in a provider's words
  ].join('|'),
  'i',
);

/** A limit of something other than the account: the context, turns (grok's "max-turns limit"), steps, file sizes. */
const NOT_ACCOUNT_RE =
  /context (?:window|length|limit)|prompt is too long|max(?:imum)?[-_ ](?:number of )?turns|step limit|file (?:size )?limit/i;

/**
 * Does this failure text say a usage or rate limit refused the turn? Which kind,
 * if so. A limit that names no account word — "Tool call limit reached", "OS
 * file watch limit reached" — is not one.
 */
export function usageLimitKind(text: string): UsageLimit['kind'] | undefined {
  // What a dead process printed is why it ended, not a refusal: its warnings may name limits.
  text = text.split(STDERR_TAIL_MARK, 1)[0];
  if (!text) return undefined;
  if (USAGE_RE.test(text)) return 'usage';
  if (RATE_RE.test(text)) return NOT_ACCOUNT_RE.test(text) ? undefined : 'rate';
  return undefined;
}

const MONTHS: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

/** `3:05 PM` → hours and minutes on a 24-hour clock. */
function clock(h: string, m: string, ampm: string): [number, number] {
  let hours = Number(h) % 12;
  if (/pm/i.test(ampm)) hours += 12;
  return [hours, Number(m)];
}

const UNIT_MS: Array<[RegExp, number]> = [
  [/^(?:d|days?)$/i, 86_400_000],
  [/^(?:h|hrs?|hours?)$/i, 3_600_000],
  [/^(?:m|mins?|minutes?)$/i, 60_000],
  [/^(?:s|secs?|seconds?)$/i, 1_000],
  [/^ms$/i, 1],
];

/** `4 days 2 hours 3 minutes`, `2h30m`, `45s` → milliseconds; undefined when no unit is named. */
function duration(text: string): number | undefined {
  let ms = 0;
  let any = false;
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
    const unit = UNIT_MS.find(([re]) => re.test(m[2]));
    if (!unit) break;
    ms += Number(m[1]) * unit[1];
    any = true;
  }
  return any ? ms : undefined;
}

/**
 * When the limit lifts, from the engine's words: an epoch after `|` (older
 * Claude Code), an ISO time, codex's "try again at Dec 1st, 2026 3:00 PM" or
 * "try again at 3:00 PM" (local time, as codex prints it), or a span — "try
 * again in 5 minutes", "resets in 2h 30m", agy's "Resets in 111h1m51s",
 * "retry after 30s".
 */
export function parseResetTime(text: string, now = Date.now()): string | undefined {
  const epoch = /limit reached\|(\d{10,13})\b/i.exec(text);
  if (epoch) {
    const n = Number(epoch[1]);
    return new Date(n < 1e12 ? n * 1000 : n).toISOString();
  }
  const iso =
    /\b(?:resets?|reset_at|resets_at|until|again at)\b[^0-9]{0,8}(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)/i.exec(
      text,
    );
  if (iso && Number.isFinite(Date.parse(iso[1]))) return new Date(iso[1]).toISOString();
  const dated =
    /try again at ([A-Z][a-z]{2})[a-z]* (\d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? (\d{1,2}):(\d{2})\s*([AP]M)/i.exec(text);
  if (dated && MONTHS[dated[1].toLowerCase()] !== undefined) {
    const [h, m] = clock(dated[4], dated[5], dated[6]);
    const at = new Date(Number(dated[3]), MONTHS[dated[1].toLowerCase()], Number(dated[2]), h, m);
    if (Number.isFinite(at.getTime())) return at.toISOString();
  }
  const timed = /try again at (\d{1,2}):(\d{2})\s*([AP]M)/i.exec(text);
  if (timed) {
    const [h, m] = clock(timed[1], timed[2], timed[3]);
    const at = new Date(now);
    at.setHours(h, m, 0, 0);
    if (at.getTime() <= now) at.setDate(at.getDate() + 1);
    return at.toISOString();
  }
  const span =
    /\b(?:try again|retry|resets?|available again)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*[a-z]+(?:,?\s+(?:and\s+)?|\b|(?=\d)))+)/i.exec(
      text,
    );
  if (span) {
    const ms = duration(span[1]);
    if (ms !== undefined && ms > 0) return new Date(now + ms).toISOString();
  }
  return undefined;
}

/** The first line that says the limit (an engine's stderr can start with warnings), else the first, at most 500 characters. */
function brief(text: string): string {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  return (lines.find((l) => usageLimitKind(l)) ?? lines[0] ?? '').trim().slice(0, 500);
}

type ClaudeSignal = { accountUsage?: { limited?: boolean; resetsAt?: number } };
type CodexAppSignal = { lastError?: { message?: string; code?: string | null; at?: string } | null };
type GrokSignal = { usageLimitSince?: (sinceMs: number) => string | undefined };

/**
 * Classify a failed turn on `engine`. Undefined when nothing says a usage or
 * rate limit refused it — an auth failure, a crash, a bad model, a timeout.
 */
export function classifyUsageLimit(engine: EngineType, failure: TurnFailure): UsageLimit | undefined {
  const now = failure.now ?? Date.now();
  const text = failure.text ?? '';
  const event = failure.event ?? {};
  const resets = (at: string | undefined, words: string) => at ?? parseResetTime(words, now);
  const make = (kind: UsageLimit['kind'], message: string, resetsAt?: string): UsageLimit => ({
    kind,
    message: brief(message) || (kind === 'rate' ? 'rate limited' : 'usage limit reached'),
    ...(resetsAt ? { resetsAt } : {}),
  });

  if (engine === 'claude') {
    const usage = (failure.session as ClaudeSignal | undefined)?.accountUsage;
    const at = typeof usage?.resetsAt === 'number' ? new Date(usage.resetsAt).toISOString() : undefined;
    const said = String(event.result ?? '') || text;
    if (event.api_error === 'usage_limit_reached' || usage?.limited) {
      return make('usage', said, resets(at, said));
    }
    if (event.api_error_status === 429) return make(usageLimitKind(said) ?? 'rate', said, resets(at, said));
  }

  if (engine === 'codex-app') {
    const last = (failure.session as CodexAppSignal | undefined)?.lastError;
    const fresh = !!last && (failure.since === undefined || !last.at || Date.parse(last.at) >= failure.since - 1000);
    if (fresh && last?.code && CODEX_LIMIT_CODES.has(last.code)) {
      const message = last.message || text;
      return make(last.code === 'rateLimitExceeded' ? 'rate' : 'usage', message, resets(undefined, message));
    }
  }

  const kind = usageLimitKind(text);
  if (kind) return make(kind, text, resets(undefined, text));

  if (engine === 'grok' && failure.since !== undefined) {
    // The refusal grok logged for this turn, when its own output said less.
    const logged = (failure.session as GrokSignal | undefined)?.usageLimitSince?.(failure.since);
    if (logged) return make(usageLimitKind(logged) ?? 'usage', logged, resets(undefined, logged));
  }
  return undefined;
}
