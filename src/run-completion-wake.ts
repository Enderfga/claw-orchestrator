/**
 * Run-completion wake.
 *
 * An OpenClaw agent that starts a council, fan-out, autoloop or workflow run
 * learns that the run ended only by polling its status. Between polls the agent
 * is idle, and nothing tells it to look. When this feature is enabled, the
 * orchestrator remembers which agent started each run and, when the run reaches
 * a terminal state, asks the Gateway to wake that agent's main session through
 * its `POST /hooks/wake` endpoint.
 *
 * The notice carries only the run id, workflow name and terminal state — text
 * the orchestrator produced itself, never run output — and asks the agent to
 * read the run's status before acting on it.
 *
 * A pending notice is a file in the outbox (`~/.claw-orchestrator/wake/`), so a
 * run that ends after the orchestrator restarted still produces its notice, and
 * a notice the Gateway refused is retried by the next sweep. The Gateway's own
 * wake queue is in memory: a notice it accepted while the agent was busy is lost
 * if the Gateway restarts before delivering it. Keep a periodic status check as
 * the backstop.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { type Logger, nullLogger } from './logger.js';

export interface RunCompletionWakeConfig {
  /** Off unless `true`. */
  enabled?: boolean;
  /** The Gateway's wake endpoint. Default `http://127.0.0.1:18789/hooks/wake`. */
  url?: string;
  /** Environment variable holding the Gateway's `hooks.token`. Default `OPENCLAW_HOOKS_TOKEN`. */
  tokenEnv?: string;
  /** File holding the Gateway's `hooks.token`; read on each send, takes precedence over `tokenEnv`. */
  tokenFile?: string;
}

/** Who called the tool that started a run, as the host reported it. */
export interface ToolCaller {
  agentId?: string;
}

export const DEFAULT_WAKE_URL = 'http://127.0.0.1:18789/hooks/wake';
export const DEFAULT_WAKE_TOKEN_ENV = 'OPENCLAW_HOOKS_TOKEN';
/** Delays before each send attempt. The last failure leaves the notice for the next sweep. */
export const WAKE_RETRY_DELAYS_MS: readonly number[] = [0, 2_000, 10_000, 30_000, 120_000];
const SEND_TIMEOUT_MS = 10_000;
const AGENT_ID = /^[A-Za-z0-9._-]{1,128}$/;
const RUN_ID = /^[A-Za-z0-9._-]{1,200}$/;

const callerStore = new AsyncLocalStorage<ToolCaller>();

/** Run `fn` with the tool caller the host reported, so a run it starts can be attributed. */
export function withToolCaller<T>(caller: ToolCaller, fn: () => T): T {
  return callerStore.run(caller, fn);
}

export function currentToolCaller(): ToolCaller | undefined {
  return callerStore.getStore();
}

export function wakeDir(): string {
  return process.env.CLAWO_WAKE_DIR || path.join(os.homedir(), '.claw-orchestrator', 'wake');
}

interface PendingWake {
  runId: string;
  agentId: string;
  workflow: string;
  createdAt: string;
}

export interface RunTerminalFact {
  state: string;
  outcome?: string;
}

interface Deps {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  env: NodeJS.ProcessEnv;
}

export class RunCompletionWake {
  private readonly inFlight = new Set<string>();
  private readonly deps: Deps;

  constructor(
    private readonly config: RunCompletionWakeConfig | undefined,
    private readonly logger: Logger = nullLogger,
    deps: Partial<Deps> = {},
  ) {
    this.deps = {
      fetch: deps.fetch ?? ((...args) => fetch(...args)),
      sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.())),
      env: deps.env ?? process.env,
    };
  }

  get enabled(): boolean {
    return this.config?.enabled === true;
  }

  /**
   * Remember who to wake when `runId` ends. A no-op when disabled or when the
   * run was not started by an identified agent (MCP, CLI, HTTP callers).
   *
   * `readTerminal` closes the race with a run that ends before this is called:
   * if the run is already terminal, the notice goes out now.
   */
  register(runId: string, workflow: string, readTerminal: () => RunTerminalFact | undefined): void {
    if (!this.enabled) return;
    const agentId = currentToolCaller()?.agentId;
    if (!agentId || !AGENT_ID.test(agentId) || !RUN_ID.test(runId)) return;
    const pending: PendingWake = { runId, agentId, workflow, createdAt: new Date().toISOString() };
    try {
      fs.mkdirSync(wakeDir(), { recursive: true, mode: 0o700 });
      const file = this.file(runId);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(pending), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) {
      this.logger.warn(`[run-completion-wake] could not record the notice for run ${runId}: ${errText(err)}`);
      return;
    }
    const terminal = readTerminal();
    if (terminal) void this.onTerminal(runId, terminal);
  }

  /** A run reached a terminal state: send its notice, if one is pending. */
  async onTerminal(runId: string, fact: RunTerminalFact): Promise<void> {
    if (!this.enabled || !RUN_ID.test(runId) || this.inFlight.has(runId)) return;
    const pending = this.read(runId);
    if (!pending) return;
    this.inFlight.add(runId);
    try {
      for (const delay of WAKE_RETRY_DELAYS_MS) {
        if (delay > 0) await this.deps.sleep(delay);
        if (await this.send(pending, fact)) {
          fs.rmSync(this.file(runId), { force: true });
          return;
        }
      }
      this.logger.warn(
        `[run-completion-wake] notice for run ${runId} to agent ${pending.agentId} not delivered; kept for the next sweep`,
      );
    } finally {
      this.inFlight.delete(runId);
    }
  }

  /**
   * Send the notices whose runs already ended — runs that finished while the
   * orchestrator was down, or whose notice the Gateway refused. A notice whose
   * run record is gone is dropped.
   */
  async sweep(readRun: (runId: string) => { exists: boolean; terminal?: RunTerminalFact }): Promise<void> {
    if (!this.enabled) return;
    let names: string[];
    try {
      names = fs.readdirSync(wakeDir());
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const runId = name.slice(0, -'.json'.length);
      if (!RUN_ID.test(runId)) continue;
      const run = readRun(runId);
      if (!run.exists) {
        fs.rmSync(this.file(runId), { force: true });
        continue;
      }
      if (run.terminal) await this.onTerminal(runId, run.terminal);
    }
  }

  private file(runId: string): string {
    return path.join(wakeDir(), `${runId}.json`);
  }

  private read(runId: string): PendingWake | undefined {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file(runId), 'utf8')) as Partial<PendingWake>;
      if (parsed.runId !== runId || typeof parsed.agentId !== 'string' || !AGENT_ID.test(parsed.agentId)) return;
      return {
        runId,
        agentId: parsed.agentId,
        workflow: String(parsed.workflow ?? ''),
        createdAt: String(parsed.createdAt ?? ''),
      };
    } catch {
      return undefined;
    }
  }

  private token(): string | undefined {
    if (this.config?.tokenFile) {
      try {
        return fs.readFileSync(this.config.tokenFile, 'utf8').trim() || undefined;
      } catch {
        return undefined;
      }
    }
    return this.deps.env[this.config?.tokenEnv || DEFAULT_WAKE_TOKEN_ENV]?.trim() || undefined;
  }

  /** One attempt. True when the Gateway accepted the wake. */
  private async send(pending: PendingWake, fact: RunTerminalFact): Promise<boolean> {
    const token = this.token();
    if (!token) {
      this.logger.warn(
        `[run-completion-wake] no hooks token (${this.config?.tokenFile ? 'tokenFile' : this.config?.tokenEnv || DEFAULT_WAKE_TOKEN_ENV} is empty); notice for run ${pending.runId} not sent`,
      );
      return false;
    }
    const outcome = fact.outcome ? `, outcome ${fact.outcome}` : '';
    const text =
      `claw-orchestrator: run ${pending.runId}${pending.workflow ? ` (${pending.workflow})` : ''} ended — ` +
      `state ${fact.state}${outcome}. Read its status before acting on it.`;
    try {
      const res = await this.deps.fetch(this.config?.url || DEFAULT_WAKE_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ agentId: pending.agentId, text, mode: 'now' }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (res.ok) return true;
      this.logger.warn(`[run-completion-wake] Gateway answered ${res.status} for run ${pending.runId}`);
      return false;
    } catch (err) {
      this.logger.warn(`[run-completion-wake] Gateway unreachable for run ${pending.runId}: ${errText(err)}`);
      return false;
    }
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
