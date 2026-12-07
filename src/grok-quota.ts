/**
 * Grok Build's account quota, and the usage-limit refusals it leaves behind.
 *
 * What can be read without a model call:
 *
 *  - the plan's usage limit, from `grok usage --json` (2.0.13; no session
 *    needed): the plan, its period, the share of the period's allowance used
 *    and when it resets, and pay-as-you-go spend past it. The unified Grok CLI,
 *    signed in with a Cursor account, answers it and has no `_x.ai/billing`;
 *    the same reader serves the cursor engine when `cursor-agent` runs that CLI;
 *  - the plan, from ACP `_x.ai/billing` on a grok signed in with an xAI account
 *    (no session needed): the subscription tier, the billing period, the
 *    on-demand cap and what of it is used — read when `grok usage --json` has
 *    no answer (1.0.92 answered "can't show your plan's usage here yet");
 *  - the free tier's rolling 24-hour token window, from the last usage-limit
 *    refusal grok logged (`~/.grok/logs/unified.jsonl`): "Usage resets over a
 *    rolling 24-hour window — tokens (actual/limit): 601197/600000". That
 *    number exists only in a refusal, so it is reported only while no model
 *    call has succeeded since.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { execEngine } from './engine-spawn.js';
import { registerQuotaReader } from './engine-quota.js';
import { grokAcpCall } from './grok-acp-client.js';
import type { EngineQuota, QuotaWindow } from './types.js';
import { usageLimitKind } from './usage-limit.js';

/** grok's home directory (`GROK_HOME`, else `~/.grok`). */
export function grokHome(): string {
  return process.env.GROK_HOME || path.join(os.homedir(), '.grok');
}

/** How much of the log's end is read: refusals of the last day sit well inside it. */
const LOG_TAIL_BYTES = 4 * 1024 * 1024;

const DAY_MS = 24 * 60 * 60_000;

/** A usage-limit refusal grok logged. */
export interface GrokRefusal {
  /** ISO time grok logged it. */
  at: string;
  sessionId?: string;
  message: string;
  /** Tokens counted against the window, and the window's limit, when the refusal names them. */
  used?: number;
  limit?: number;
  /** The refusal names grok's rolling 24-hour window. */
  rolling24h: boolean;
}

interface LogLine {
  ts?: string;
  /** The grok process that logged it; a session's subagents run in its process, under ids of their own. */
  pid?: number;
  sid?: string;
  msg?: string;
  ctx?: { kind?: string; status_code?: number; message?: string };
}

/** A model call's line from grok's log, with its time. */
interface InferenceLine extends LogLine {
  atMs: number;
}

/** The last `bytes` of `file`, cut to whole lines; '' when it cannot be read. */
function readTail(file: string, bytes: number): string {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The model calls grok logged since `since`, oldest first. */
function inferenceLines(file: string, since: number): InferenceLine[] {
  const lines: InferenceLine[] = [];
  for (const raw of readTail(file, LOG_TAIL_BYTES).split('\n')) {
    // Cheap filter first: the log is mostly other events.
    if (!raw.includes('shell.turn.inference_')) continue;
    let line: LogLine;
    try {
      line = JSON.parse(raw) as LogLine;
    } catch {
      continue;
    }
    const atMs = line.ts ? Date.parse(line.ts) : Number.NaN;
    if (Number.isFinite(atMs) && atMs >= since) lines.push({ ...line, atMs });
  }
  return lines;
}

/** The refusal a failed model call logged, or undefined for a call that failed otherwise. */
function refusalOf(line: InferenceLine): GrokRefusal | undefined {
  if (line.msg !== 'shell.turn.inference_failed') return undefined;
  if (line.ctx?.kind !== 'rate_limited' && line.ctx?.status_code !== 429) return undefined;
  const message = line.ctx?.message ?? 'rate limited';
  const counts = /tokens \(actual\/limit\):\s*(\d+)\s*\/\s*(\d+)/i.exec(message);
  return {
    at: new Date(line.atMs).toISOString(),
    ...(line.sid ? { sessionId: line.sid } : {}),
    message,
    ...(counts ? { used: Number(counts[1]), limit: Number(counts[2]) } : {}),
    rolling24h: /rolling 24-hour window/i.test(message),
  };
}

const logFileOf = (logFile: string | undefined): string => logFile ?? path.join(grokHome(), 'logs', 'unified.jsonl');

/**
 * The latest usage-limit refusal in grok's log, unless a model call succeeded
 * after it — then the limit was not binding any more.
 *
 * `sessionId` reads only that session's lines; `sinceMs` ignores anything
 * logged before it (default: the last 24 hours).
 */
export function latestGrokRefusal(
  opts: { sessionId?: string; sinceMs?: number; logFile?: string } = {},
): GrokRefusal | undefined {
  let refusal: GrokRefusal | undefined;
  for (const line of inferenceLines(logFileOf(opts.logFile), opts.sinceMs ?? Date.now() - DAY_MS)) {
    if (opts.sessionId && line.sid !== opts.sessionId) continue;
    if (line.msg === 'shell.turn.inference_done') refusal = undefined;
    else refusal = refusalOf(line) ?? refusal;
  }
  return refusal;
}

/** A refusal that says the account's allowance is spent, not that requests are throttled. */
function isAccountRefusal(message: string): boolean {
  return /\bsubscription:/i.test(message) || usageLimitKind(message) === 'usage';
}

/**
 * The refusal that stopped a turn of grok session `sessionId` since `sinceMs`,
 * if no model call of the session succeeded after it.
 *
 * The session's own calls are its id's and its subagents' — a goal's planner
 * and verifiers run as subagents in the session's grok process, under ids of
 * their own — and any refusal among them counts. Another session's call counts
 * only when it says the account's allowance is spent (`subscription:…`, usage
 * exhausted): that limit is the account's, while a throttle and a success are
 * that session's own. With no `sessionId` (a session's first turn, refused
 * before grok named it), only the account's refusals are read.
 */
export function grokTurnRefusal(opts: {
  sessionId?: string;
  sinceMs: number;
  logFile?: string;
}): GrokRefusal | undefined {
  const lines = inferenceLines(logFileOf(opts.logFile), opts.sinceMs);
  const pids = new Set<number>();
  for (const line of lines) {
    if (opts.sessionId && line.sid === opts.sessionId && typeof line.pid === 'number') pids.add(line.pid);
  }
  const own = (line: InferenceLine) =>
    !!opts.sessionId && (line.sid === opts.sessionId || (typeof line.pid === 'number' && pids.has(line.pid)));
  let refusal: GrokRefusal | undefined;
  for (const line of lines) {
    if (line.msg === 'shell.turn.inference_done') {
      if (own(line)) refusal = undefined;
      continue;
    }
    const found = refusalOf(line);
    if (found && (own(line) || isAccountRefusal(found.message))) refusal = found;
  }
  return refusal;
}

interface GrokBilling {
  subscription_tier?: unknown;
  config?: {
    currentPeriod?: { type?: unknown; start?: unknown; end?: unknown };
    onDemandCap?: { val?: unknown };
    onDemandUsed?: { val?: unknown };
  };
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

/** Build grok's quota from what `_x.ai/billing` returned and the last refusal. */
export function grokQuotaFrom(billing: unknown, refusal: GrokRefusal | undefined, readAt = new Date()): EngineQuota {
  const b = (billing ?? {}) as GrokBilling;
  const windows: QuotaWindow[] = [];
  if (refusal?.used !== undefined && refusal.limit) {
    windows.push({
      name: refusal.rolling24h ? 'rolling 24h' : 'usage limit',
      usedPercent: round1((refusal.used / refusal.limit) * 100),
      remainingPercent: round1(Math.max(0, 100 - (refusal.used / refusal.limit) * 100)),
    });
  }
  const cap = Number(b.config?.onDemandCap?.val);
  const used = Number(b.config?.onDemandUsed?.val);
  if (Number.isFinite(cap) && cap > 0 && Number.isFinite(used)) {
    const end = b.config?.currentPeriod?.end;
    windows.push({
      name: 'on-demand',
      usedPercent: round1((used / cap) * 100),
      remainingPercent: round1(Math.max(0, 100 - (used / cap) * 100)),
      ...(typeof end === 'string' ? { resetsAt: new Date(end).toISOString() } : {}),
    });
  }
  const plan = typeof b.subscription_tier === 'string' ? b.subscription_tier : undefined;
  return {
    engine: 'grok',
    ...(plan ? { plan } : {}),
    windows,
    source: billing
      ? `grok _x.ai/billing${refusal ? " + the last usage-limit refusal in grok's log" : ''}`
      : "the last usage-limit refusal in grok's log",
    readAt: readAt.toISOString(),
    raw: { ...(billing ? { billing } : {}), ...(refusal ? { refusal } : {}) },
  };
}

/** What `grok usage --json` prints (2.0.13). */
interface GrokUsage {
  status?: unknown;
  plan?: unknown;
  period?: unknown;
  usedPercent?: unknown;
  resetsAt?: unknown;
  payAsYouGo?: { mode?: unknown; usedCents?: unknown; limitCents?: unknown };
}

/**
 * The quota `grok usage --json` printed, or undefined when it reported no usage
 * (`status` other than `ok`). The period's allowance is one window; pay-as-you-go
 * spend past it is another when it has a limit.
 */
export function grokUsageQuotaFrom(
  usage: unknown,
  engine: 'grok' | 'cursor',
  source: string,
  readAt = new Date(),
): EngineQuota | undefined {
  const u = (usage ?? {}) as GrokUsage;
  if (u.status !== 'ok') return undefined;
  const windows: QuotaWindow[] = [];
  const used = Number(u.usedPercent);
  if (typeof u.usedPercent === 'number' && Number.isFinite(used)) {
    const resets = typeof u.resetsAt === 'string' ? Date.parse(u.resetsAt) : Number.NaN;
    windows.push({
      name: typeof u.period === 'string' && u.period ? u.period : 'plan',
      usedPercent: round1(used),
      remainingPercent: round1(Math.max(0, 100 - used)),
      ...(Number.isFinite(resets) ? { resetsAt: new Date(resets).toISOString() } : {}),
    });
  }
  const payUsed = Number(u.payAsYouGo?.usedCents);
  const payLimit = Number(u.payAsYouGo?.limitCents);
  if (Number.isFinite(payUsed) && Number.isFinite(payLimit) && payLimit > 0) {
    windows.push({
      name: 'pay-as-you-go',
      usedPercent: round1((payUsed / payLimit) * 100),
      remainingPercent: round1(Math.max(0, 100 - (payUsed / payLimit) * 100)),
    });
  }
  return {
    engine,
    ...(typeof u.plan === 'string' && u.plan ? { plan: u.plan } : {}),
    windows,
    source,
    readAt: readAt.toISOString(),
    raw: { usage },
  };
}

/** What `<bin> usage --json` prints, parsed; undefined when it fails or prints no JSON. */
export async function readGrokUsage(bin: string, cwd?: string): Promise<unknown> {
  try {
    const { stdout } = await execEngine(bin, ['usage', '--json'], { timeout: 30_000, ...(cwd ? { cwd } : {}) });
    return JSON.parse(stdout) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Read grok's quota: the plan's usage limit from `grok usage --json`, else the
 * plan over ACP and the rolling window from the last refusal. None needs a
 * session or makes a model call.
 */
export async function readGrokQuota(opts: { cwd?: string; bin?: string } = {}): Promise<EngineQuota | undefined> {
  const bin = opts.bin ?? (process.env.GROK_BIN || 'grok');
  const fromUsage = grokUsageQuotaFrom(await readGrokUsage(bin, opts.cwd), 'grok', 'grok usage --json');
  if (fromUsage) return fromUsage;
  let billing: unknown;
  let billingError: Error | undefined;
  try {
    billing = await grokAcpCall('_x.ai/billing', {}, { cwd: opts.cwd, bin: opts.bin });
  } catch (err) {
    billingError = err as Error;
  }
  const refusal = latestGrokRefusal();
  if (billing === undefined && !refusal) {
    if (billingError) throw billingError;
    return undefined;
  }
  return grokQuotaFrom(billing, refusal);
}

registerQuotaReader('grok', ({ cwd }) => readGrokQuota({ cwd }));
