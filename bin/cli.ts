#!/usr/bin/env node
/**
 * clawo CLI — connects to the Claw Orchestrator embedded server (auto-started by the plugin)
 *
 * When the plugin is installed, the embedded server starts automatically.
 * This CLI is just an HTTP client — zero configuration needed.
 *
 * For standalone use (no OpenClaw), run: clawo serve
 */

import {
  addAgentFlags,
  addEngineFlags,
  addSessionFlags,
  agentFields,
  budgetArg,
  countArg,
  engineFromFlags,
  numberArg,
  portArg,
  sessionBody,
} from './session-flags.js';
import { noServerMessage, printSendResult, processOutput, streamSessionSend } from './session-send-output.js';
import { Command, InvalidArgumentError, Option } from 'commander';
import type { GoalArgs } from '../src/kernel/templates/index.js';
import { MODE_VERBS, modeVerbOf } from '../src/modes.js';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as path from 'node:path';
import * as net from 'node:net';
import * as os from 'node:os';

function getBaseUrl(): string {
  return process.env.CLAWO_API_URL || process.env.CLAUDE_CODE_API_URL || 'http://127.0.0.1:18796';
}

/**
 * Locate the auth token the embedded server requires (3.5.6+):
 *   1. CLAWO_AUTH_TOKEN env (explicit override)
 *   2. OPENCLAW_SERVER_TOKEN env (same env the server reads — handy when both
 *      processes share the same shell)
 *   3. ~/.openclaw/server-token file (the server writes this at startup)
 * Returns null if nothing is found — caller falls through to an unauthenticated
 * request, which the server will reject with 401 unless `OPENCLAW_SERVER_TOKEN=disabled`.
 */
function getAuthToken(): string | null {
  const envToken = process.env.CLAWO_AUTH_TOKEN || process.env.OPENCLAW_SERVER_TOKEN;
  if (envToken && envToken !== 'disabled') return envToken;
  try {
    const filePath = path.join(os.homedir(), '.openclaw', 'server-token');
    const t = fs.readFileSync(filePath, 'utf-8').trim();
    return t || null;
  } catch {
    return null;
  }
}

function getCliVersion(): string {
  try {
    const _require = createRequire(import.meta.url);
    // From dist/bin/cli.js, package.json sits two levels up (dist/bin/ → dist/ → root).
    const pkg = _require('../../package.json') as { version?: string };
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// ─── HTTP Client ─────────────────────────────────────────────────────────────

/**
 * One request to the server: its status and body. Not `fetch`: Node's fetch
 * gives up on a response whose headers take more than five minutes to come, and
 * a send is answered when its turn ends, however long that is. The CLI waits as
 * long as the server takes.
 */
function request(
  url: string,
  method: string,
  headers: Record<string, string>,
  body?: string,
  signal?: AbortSignal,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      u,
      {
        method,
        headers: body === undefined ? headers : { ...headers, 'Content-Length': Buffer.byteLength(body) },
        ...(signal ? { signal } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

/** Errors that mean nothing answers at the server's address. */
const NO_SERVER = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'EADDRNOTAVAIL']);

/** One call to the server and what it answered. Throws when no JSON answer came. */
async function call(
  path: string,
  method = 'GET',
  body?: unknown,
  signal?: AbortSignal,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const token = getAuthToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const base = getBaseUrl();
  let resp: { status: number; text: string };
  try {
    resp = await request(
      `${base}${path}`,
      method,
      headers,
      body === undefined ? undefined : JSON.stringify(body),
      signal,
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code && NO_SERVER.has(code)) throw new Error(noServerMessage(base));
    throw new Error(`The request to ${base}${path} failed: ${(err as Error).message}`);
  }
  try {
    return { status: resp.status, body: JSON.parse(resp.text) as Record<string, unknown> };
  } catch {
    throw new Error(`${base}${path} answered HTTP ${resp.status} with no JSON`);
  }
}

async function api(
  path: string,
  method = 'GET',
  body?: unknown,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  try {
    return (await call(path, method, body, signal)).body;
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

/**
 * Print an API failure the same way every command does, and exit non-zero so a
 * script can tell: a command that could not reach the server used to exit 0.
 */
function fail(r: unknown): void {
  const error = r && typeof r === 'object' && 'error' in r ? (r as { error?: unknown }).error : r;
  console.error(`Failed: ${String(error)}`);
  process.exitCode = 1;
}

/** A usage error: said on stderr, and a non-zero exit like every other failure. */
function usage(message: string): void {
  console.error(`Error: ${message}`);
  process.exitCode = 1;
}

const program = new Command();
program.name('clawo').description('Claw Orchestrator CLI').version(getCliVersion());
// commander drops arguments past the declared ones unless told not to: an unquoted task would be cut to its
// first word. Set before the first command, which inherits it.
program.allowExcessArguments(false).configureOutput({
  outputError: (text, write) =>
    write(/too many arguments/.test(text) ? `${text}A text of several words goes in quotes.\n` : text),
});

// `clawo acp` runs the `clawo-acp` entry point in this process. It exists so the
// server is discoverable from `clawo --help`, and so an ACP client can be
// configured with a single command name. The ACP entry point must own stdout
// from its first line, so nothing in this file may print before this action
// runs — anything printed first would land inside the protocol stream.
program
  .command('acp')
  .description('Run as an Agent Client Protocol agent over stdio (for Zed, JetBrains, dsh, …)')
  .allowUnknownOption()
  .allowExcessArguments(true)
  .action(async () => {
    await import('./acp-server.js');
  });

// Serve (standalone mode — no OpenClaw needed)
program
  .command('serve')
  .description('Start standalone embedded server (for use without OpenClaw)')
  .option('-p, --port <port>', 'Port', portArg, 18796)
  .option('-H, --host <host>', 'Bind address (default: 127.0.0.1, use 0.0.0.0 for remote access)')
  .addOption(
    new Option(
      '--ultraapp-runtime <mode>',
      "ultraapp runtime mode: 'host' (spawns Node directly, no Docker) or 'docker' (uses docker build/run for isolation)",
    )
      .choices(['host', 'docker'])
      .default('host'),
  )
  .action(async (opts) => {
    const { SessionManager } = await import('../src/session-manager.js');
    const { EmbeddedServer } = await import('../src/embedded-server.js');
    const { UltraappRouter } = await import('../src/ultraapp/router.js');
    const { defaultStoreRoot } = await import('../src/ultraapp/store.js');
    const path = await import('node:path');
    // Serve mode targets long-running multi-caller setups (OpenAI-compat
    // bridge for OpenClaw main agent + cron + subagents + webchat). Default
    // bumps over the in-plugin defaults are intentional:
    //   - maxConcurrentSessions=32: each distinct caller gets its own
    //     sys-<hash> session, 5 is too low for prod multi-caller use.
    //   - sessionTtlMinutes=60: faster reaping of idle one-off callers.
    // Both env-overridable so ops can tune without a code change.
    const maxSessions = parseInt(process.env.OPENCLAW_SERVE_MAX_SESSIONS || '', 10) || 32;
    const ttlMinutes = parseInt(process.env.OPENCLAW_SERVE_TTL_MINUTES || '', 10) || 60;
    const manager = new SessionManager({
      maxConcurrentSessions: maxSessions,
      sessionTtlMinutes: ttlMinutes,
    });

    // ultraapp runtime mode (host = default, docker = opt-in for isolation)
    const runtimeMode: 'host' | 'docker' = opts.ultraappRuntime;
    manager.setUltraappRuntimeMode(runtimeMode);
    console.log(`[ultraapp] runtime mode: ${runtimeMode}`);

    // Boot the ultraapp reverse-proxy router on port 19000 (with fallbacks).
    // Best-effort — failure here doesn't block serve mode; ultraapp builds
    // will simply rest at build-complete instead of progressing to deploy.
    // `server` is created below; the router only asks for the token per request.
    let controlToken: () => string | undefined = () => undefined;
    const router = new UltraappRouter({
      port: 19000,
      mapPath: path.join(defaultStoreRoot(), '_router.json'),
      controlToken: () => controlToken(),
    });
    let routerStartedPort: number | null = null;
    try {
      routerStartedPort = await router.start();
      manager.setUltraappRouter(router);
      console.log(`[ultraapp] router on http://127.0.0.1:${routerStartedPort}/forge/<slug>/`);
    } catch (err) {
      console.warn(`[ultraapp] router failed to start: ${(err as Error).message} — deploys will be skipped`);
    }

    const server = new EmbeddedServer(manager, opts.port, opts.host);
    controlToken = () => server.controlToken();
    // Every plugin tool, on this manager, behind POST /tool/<name> (`clawo tool`).
    const { toolsFor } = await import('../src/index.js');
    server.setTools(toolsFor(manager) as never);
    const port = await server.start();
    // start() resolves 0 when the port is taken, which lets the plugin defer to
    // a server already running. Here nothing else would serve, and the router
    // and the manager's timer would keep the process alive doing nothing.
    if (!port) {
      console.error(
        `Error: port ${opts.port} is already in use; stop the server holding it or pick another port with -p`,
      );
      if (routerStartedPort !== null) await router.stop().catch(() => {});
      await manager.shutdown();
      process.exit(1);
    }
    console.log(`Standalone server running on http://127.0.0.1:${port}`);
    if (port !== 18796) {
      const bound: string = opts.host || process.env.OPENCLAW_SERVER_HOST || '127.0.0.1';
      const host = { '0.0.0.0': '127.0.0.1', '::': '::1' }[bound] ?? bound;
      const inUrl = net.isIPv6(host) ? `[${host}]` : host;
      console.log(`Other clawo commands reach it with: export CLAWO_API_URL=http://${inUrl}:${port}`);
    }
    console.log('Press Ctrl+C to stop');
    const shutdown = async () => {
      await server.stop();
      if (routerStartedPort !== null) await router.stop().catch(() => {});
      await manager.shutdown();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });

// Session commands
// Every session_start field is a flag here (bin/session-flags.ts), the same for
// every engine; each engine's wrapper maps it to that engine's own flag.
addSessionFlags(
  addEngineFlags(
    program
      .command('session-start [name]')
      .description(
        'Start a persistent coding session on any engine: -e <engine> or --claude / --codex / --codex-app / --agy / --grok / --cursor / --opencode / --acp <preset> / --a2a <preset|url> / --custom <preset>. Without one, the configured default engine (`clawo config`; Claude Code out of the box)',
      )
      .option(
        '-e, --engine <engine>',
        'Engine: claude, codex, codex-app, agy, grok, cursor, opencode, acp, a2a, or custom',
      ),
  ),
).action(async (name, opts) => {
  let asked: Record<string, unknown>;
  try {
    asked = { ...engineFromFlags(opts), ...sessionBody(opts) };
  } catch (err) {
    fail((err as Error).message);
    return;
  }
  // Paths are the caller's, not the server's. Without -d its directory goes as a fallback: a session resumed
  // by name keeps its own.
  const { cwd, ...rest } = asked;
  const where = cwd ? { cwd: path.resolve(String(cwd)) } : { defaultCwd: process.cwd() };
  const sessionName: string = name || `session-${Date.now()}`;
  const result = await api('/session/start', 'POST', { name: sessionName, ...rest, ...where });
  if (result.ok) {
    const on = `on ${String(result.engine ?? rest.engine ?? 'the default engine')}${result.cwd ? ` in ${String(result.cwd)}` : ''}`;
    if (result.existing) {
      const ignored = Object.keys(asked).length
        ? ` The options given were not applied; \`clawo session-stop ${sessionName}\` first to start it with them.`
        : '';
      console.log(`Session '${sessionName}' is already running ${on}.${ignored}`);
    } else console.log(`Session '${sessionName}' started ${on}.`);
    if (result.claudeSessionId) console.log(`Engine session ID: ${result.claudeSessionId}`);
  } else fail(result.error);
});

program
  .command('session-send <name> [message]')
  .description('Send a message to a session')
  .option('--message-file <file>', 'Read the message from a file (for long or dash-leading text)')
  .option('--effort <level>', 'Effort level')
  .option('--plan', 'Plan mode')
  .option('-m, --model <model>', "The model for this message only; refused on an engine that can't take one per send")
  .option(
    '--image <path>',
    'Attach an image (PNG, JPEG, GIF, WebP) to the message; repeatable. Claude Code, Codex, codex-app, Grok, OpenCode, Cursor, and an ACP agent that declares image prompts (agy through --acp agy-acp) take images',
    collect,
    [],
  )
  .option(
    '-t, --timeout <ms>',
    "Timeout (default 1800000; a command that starts long work, such as agy's /boost, and a mode default to their own)",
    countArg,
  )
  .option(
    '--mode <verb[@route]|json>',
    'Run the message as a mode: boost, teamwork, swarm, workflow, best-of-n, deep-research, review, goal; verb@route picks the route (boost@agy, review@clawo), or JSON with its options',
  )
  .option('--command <command>', 'An engine command for this message only, e.g. /boost or /teamwork')
  .option('--await-background', "Return once the background work the message's turn leaves running has reported back")
  .option(
    '-s, --stream',
    'Print the reply as it is written: text on stdout, tool activity and the executor on stderr (with --json, one JSON line per event)',
  )
  .option('--json', 'Print the whole result as JSON')
  .action(async (name, messageArg, opts) => {
    const message = opts.messageFile ? fs.readFileSync(opts.messageFile, 'utf-8') : messageArg;
    if (!message) {
      fail('give a message, or --message-file');
      return;
    }
    let mode: unknown;
    try {
      mode = opts.mode === undefined ? undefined : modeFlag(opts.mode as string);
    } catch (err) {
      fail((err as Error).message);
      return;
    }
    const body = {
      name,
      message,
      effort: opts.effort,
      plan: opts.plan,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.image.length ? { images: (opts.image as string[]).map((p) => path.resolve(p)) } : {}),
      ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(opts.command ? { command: opts.command } : {}),
      ...(opts.awaitBackground ? { awaitBackground: true } : {}),
    };
    if (opts.stream) {
      const token = getAuthToken();
      process.exitCode = await streamSessionSend(
        `${getBaseUrl()}/session/send`,
        token ? { Authorization: `Bearer ${token}` } : {},
        body,
        { json: opts.json },
        processOutput(),
      );
      return;
    }
    // An orchestrated session's work goes on stderr, so stdout stays the answer.
    process.exitCode = printSendResult(await api('/session/send', 'POST', body), { json: opts.json }, processOutput());
  });

/** A `--mode` value: JSON options, or a verb with its route (`boost@agy`). */
function modeFlag(raw: string): unknown {
  const text = raw.trim();
  if (!text.startsWith('{')) return text;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`--mode takes a verb, verb@route or JSON: ${(err as Error).message}`);
  }
}

/** Stops the session once, however often it is called. */
function sessionStop(name: string): () => Promise<unknown> {
  let stopping: Promise<unknown> | undefined;
  return () => (stopping ??= api('/session/stop', 'POST', { name }));
}

/**
 * On Ctrl-C or a kill, say `message` and do `then` before the CLI exits: the server goes on with a send
 * whose caller is gone. Returns what takes the handlers off again.
 */
function onInterrupt(message: (signal: string) => string, then: () => Promise<unknown>): () => void {
  const onSignal = (signal: NodeJS.Signals): void => {
    console.error(message(signal));
    void then().finally(() => process.exit(signal === 'SIGINT' ? 130 : 143));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  return () => {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  };
}

addAgentFlags(
  addEngineFlags(
    program
      .command('mode')
      .description(
        "Run a task as a mode on any engine — boost, teamwork, swarm, workflow, best-of-n, deep-research, review or goal: natively where the engine has it, on an engine that has it, or as clawo's own version. Starts a session, runs the task, prints the answer on stdout and the route, agents and cost on stderr, and stops the session",
      )
      .argument('<verb>', `The mode: ${MODE_VERBS.join(', ')}; verb@route picks the route (boost@agy)`)
      .argument('<task>', 'What to do')
      .option(
        '-e, --engine <engine[:model]>',
        'The session engine, optionally with a model; acp:<preset> for an ACP agent (default: the configured default engine)',
      )
      .option(
        '--route <route>',
        'auto (default), native, clawo, <engine>[:<model>] (another engine that has the mode natively) or acp:<preset>',
      )
      .option(
        '--engines <list>',
        "Engines for clawo's route, engine[:model] each, comma-separated; roles take them in turn",
      )
      .option('--n <n>', 'best-of-n candidates, swarm workers, deep-research breadth (2-8)', countArg)
      .option('--rounds <n>', 'boost improver rounds, teamwork audit rounds (1-5)', countArg)
      .option('--judges <n>', 'review refuters, best-of-n judges (1-5)', countArg)
      .option('--level <level>', 'review level (low, medium, high, xhigh, max)')
      .option('-c, --check <command>', 'Acceptance check clawo runs itself, e.g. "npm test" (repeatable)', collect, [])
      .option('--max-budget <usd>', 'Spend cap for the session and everything the mode starts, in USD', budgetArg)
      .option(
        '--worktree',
        "Land the work on a branch of its own (clawo/<runId>) instead of the working tree (clawo's route)",
      )
      .option(
        '--timeout-minutes <n>',
        'Wall-clock budget (default per mode: boost 60, teamwork 240, review 30, …)',
        numberArg,
      )
      .option('-d, --cwd <dir>', 'Project directory', process.cwd())
      .option('--json', 'Print the whole result as JSON'),
    'Start the session on',
  ),
  { model: false },
).action(async (verbArg: string, task: string, opts) => {
  const [verbName, routeInVerb] = verbArg.split('@', 2);
  const verb = modeVerbOf(verbName ?? '');
  if (!verb) return usage(`unknown mode '${verbName}': one of ${MODE_VERBS.join(', ')}`);
  const fromE = opts.engine ? parseAgentList(opts.engine)[0] : undefined;
  let picked: ReturnType<typeof engineFromFlags>;
  try {
    picked = engineFromFlags({ ...opts, engine: fromE?.engine });
  } catch (err) {
    return usage((err as Error).message);
  }
  const contract = buildContract(opts.check as string[], undefined);
  const mode = {
    verb,
    ...((opts.route ?? routeInVerb) ? { route: opts.route ?? routeInVerb } : {}),
    ...(opts.engines
      ? {
          engines: String(opts.engines)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        }
      : {}),
    ...(opts.n !== undefined ? { n: opts.n } : {}),
    ...(opts.rounds !== undefined ? { rounds: opts.rounds } : {}),
    ...(opts.judges !== undefined ? { judges: opts.judges } : {}),
    ...(opts.level ? { level: opts.level } : {}),
    ...(contract ? { contract } : {}),
    ...(opts.worktree ? { worktree: true } : {}),
    ...(opts.timeoutMinutes !== undefined ? { timeoutMinutes: opts.timeoutMinutes } : {}),
  };
  const name = `mode-${verb}-${Date.now().toString(36)}`;
  // Unattended, as solve, fanout, swarm and goal are: the mode's agents run commands (tests, builds)
  // with nobody there to approve them, unless told otherwise. They go no further than the session.
  const fields = agentFields(opts);
  const started = await api('/session/start', 'POST', {
    name,
    cwd: path.resolve(opts.cwd),
    ...picked,
    ...fields,
    ...(fields.permissionMode || fields.sandboxMode ? {} : { permissionMode: 'bypassPermissions' }),
    ...(fromE?.model ? { model: fromE.model } : {}),
    ...(fromE?.acpAgent && !picked.acpAgent ? { acpAgent: fromE.acpAgent } : {}),
    ...(fromE?.a2aAgent && !picked.a2aAgent ? { a2aAgent: fromE.a2aAgent } : {}),
    ...(opts.maxBudget !== undefined ? { maxBudgetUsd: opts.maxBudget } : {}),
    // Kept out of the server's registry only, as a delegate child is: the engine keeps its
    // conversation. An ephemeral Codex thread runs neither its review nor its goal.
    skipPersistence: true,
  });
  if (!started.ok) return fail(started.error);
  const stop = sessionStop(name);
  // With the session goes what the mode started (a child session, a run).
  const release = onInterrupt(
    (signal) => `[${verb}] ${signal}: stopping session ${name} and what the mode started`,
    stop,
  );
  try {
    const r = await api('/session/send', 'POST', { name, message: task, mode });
    if (opts.json) {
      console.log(JSON.stringify(r));
    } else {
      const m = r.mode as
        | {
            route?: { kind?: string; engine?: string; session?: string; runId?: string; reason?: string };
            members?: Array<{ name: string; engine: string; model?: string; costUsd: number }>;
            costUsd?: number;
            status?: string;
            verdict?: string;
            branch?: string;
            changedFiles?: string[];
            textPath?: string;
          }
        | undefined;
      if (typeof r.output === 'string' && r.output)
        process.stdout.write(r.output.endsWith('\n') ? r.output : `${r.output}\n`);
      if (m) {
        const where = m.route?.runId ? ` run ${m.route.runId}` : m.route?.session ? ` session ${m.route.session}` : '';
        console.error(
          `[${verb}] ${m.route?.kind ?? '?'} on ${m.route?.engine ?? '?'}${where}: ${m.route?.reason ?? ''}`,
        );
        for (const a of m.members ?? []) {
          console.error(`  ${a.name} (${a.engine}${a.model ? `:${a.model}` : ''}) $${a.costUsd.toFixed(4)}`);
        }
        console.error(
          `  ${m.status ?? '?'}, $${(m.costUsd ?? 0).toFixed(4)}${m.verdict ? `, ${m.verdict}` : ''}` +
            `${m.branch ? `, branch ${m.branch}` : ''}${m.changedFiles?.length ? ` (${m.changedFiles.length} files)` : ''}`,
        );
        if (m.textPath) console.error(`  the whole text: ${m.textPath}`);
      }
      if (r.ok === false || r.error) console.error(`Failed: ${String(r.error ?? 'the mode did not finish')}`);
    }
    if (r.ok === false || r.error) process.exitCode = 1;
  } finally {
    release();
    await stop();
  }
});

// ─── delegate ────────────────────────────────────────────────────────────────

/**
 * The session a `clawo delegate` acts for: the one whose engine runs it, by the endpoint and token
 * its engine process has. Undefined outside a clawo session: the command goes through the server.
 */
function delegateCaller(): { url: string; token: string } | undefined {
  const url = process.env.CLAWO_MEMBER_URL;
  const token = process.env.CLAWO_MEMBER_TOKEN;
  return url && token ? { url, token } : undefined;
}

/** The longest one call to the session's endpoint waits, as its delegate tools do. */
const DELEGATE_CALL_WAIT_SECONDS = 55;

/** One delegate call of the session this command acts for. */
async function delegateCall(
  caller: { url: string; token: string },
  tool: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let resp: { status: number; text: string };
  try {
    resp = await request(
      `${caller.url}/${tool}`,
      'POST',
      { 'Content-Type': 'application/json', Authorization: `Bearer ${caller.token}` },
      JSON.stringify(args),
    );
  } catch (err) {
    return { ok: false, error: `the session's endpoint did not answer: ${(err as Error).message}` };
  }
  try {
    return JSON.parse(resp.text) as Record<string, unknown>;
  } catch {
    return { ok: false, error: `the session's endpoint answered HTTP ${resp.status} with no JSON` };
  }
}

/**
 * A delegate call that waits up to `wait` seconds in all: the first call, then `delegate_wait`
 * calls of at most what one call waits, until the task ends or the time is up.
 */
async function delegateAndWait(
  caller: { url: string; token: string },
  tool: string,
  args: Record<string, unknown>,
  wait: number,
): Promise<Record<string, unknown>> {
  const until = Date.now() + wait * 1000;
  const slice = (): number => Math.max(0, Math.min(DELEGATE_CALL_WAIT_SECONDS, Math.ceil((until - Date.now()) / 1000)));
  let r = await delegateCall(caller, tool, { ...args, waitSeconds: slice() });
  while (r.ok !== false && r.status === 'running' && typeof r.agent === 'string' && Date.now() < until) {
    r = await delegateCall(caller, 'delegate_wait', { name: r.agent, waitSeconds: slice() });
  }
  return r;
}

/** A delegate call's result: the reply on stdout, the agent's state on stderr; exit 1 when it failed. */
function printDelegateResult(r: Record<string, unknown>, json: boolean): void {
  if (json) console.log(JSON.stringify(r));
  else if (r.ok === false && r.status === undefined) {
    console.error(`Failed: ${String(r.error)}`);
  } else {
    const reply = typeof r.reply === 'string' ? r.reply : '';
    if (reply) process.stdout.write(reply.endsWith('\n') ? reply : `${reply}\n`);
    const what = r.mode ? String(typeof r.mode === 'object' ? (r.mode as { verb?: string }).verb : r.mode) : r.engine;
    const cost = typeof r.costUsd === 'number' ? ` $${r.costUsd.toFixed(4)}` : '';
    if (r.status === 'running') {
      console.error(
        `[${String(r.agent)}] running (${String(r.runningSeconds ?? 0)}s)${what ? ` — ${String(what)}` : ''}: clawo delegate wait ${String(r.agent)}`,
      );
    } else {
      console.error(
        `[${String(r.agent)}] ${String(r.status)}${what ? ` — ${String(what)}` : ''}${cost}` +
          `${r.replyPath ? `, the whole reply: ${String(r.replyPath)}` : ''}`,
      );
      if (r.error) console.error(`Failed: ${String(r.error)}`);
    }
  }
  if (r.ok === false) process.exitCode = 1;
}

/** `engine[:model]`, `acp:<preset>`, `a2a:<preset|url>`, `custom:<preset>`, as `session_start` takes it. */
function engineBody(spec: string): Record<string, unknown> {
  const i = spec.indexOf(':');
  const engine = i < 0 ? spec : spec.slice(0, i);
  const rest = i < 0 ? undefined : spec.slice(i + 1) || undefined;
  if (!rest) return { engine };
  if (engine === 'acp') return { engine, acpAgent: rest };
  if (engine === 'a2a') return { engine, a2aAgent: rest };
  if (engine === 'custom') return { engine, customEngine: rest };
  return { engine, model: rest };
}

const delegateCmd = program
  .command('delegate')
  .description(
    "Hand a task to another agent and get its result: on an engine, through one of an engine's commands, or as a mode. Run inside a clawo session (its engine's shell), it acts for that session — a child of its own, counted in its tree; elsewhere it runs a session of its own on the server",
  );

delegateCmd
  .command('run', { isDefault: true })
  .description('Delegate a task: clawo delegate [<engine>] "task" [--mode <verb>] [--command /name]')
  .argument(
    '[engine]',
    'The engine: codex, codex:gpt-5.5, claude:opus, agy, acp:<preset>; with --mode it may be left out',
  )
  .argument('[task]', 'What the agent should do, complete in itself')
  .option('--mode <verb[@route]|json>', `Run the task as a mode: ${MODE_VERBS.join(', ')}; verb@route picks the route`)
  .option('--command <command>', "One of the engine's own commands the task goes through, e.g. /boost")
  .option('--name <name>', 'A name for the agent, to address it later')
  .option('--wait <seconds>', 'Inside a session: how long to wait before answering "running" (default 45)', numberArg)
  .option('--timeout-minutes <n>', "How long the task may run (default: the command's or the mode's own)", numberArg)
  .option('-d, --cwd <dir>', 'Outside a session: the project directory', process.cwd())
  .option('--json', 'Print the whole result as JSON')
  .action(async (engineArg: string | undefined, taskArg: string | undefined, opts) => {
    const task = taskArg ?? engineArg;
    const engine = taskArg !== undefined ? engineArg : undefined;
    if (!task) return usage('give the task: clawo delegate [<engine>] "task"');
    let mode: unknown;
    try {
      mode = opts.mode === undefined ? undefined : modeFlag(opts.mode as string);
    } catch (err) {
      return usage((err as Error).message);
    }
    if (!engine && mode === undefined) return usage('name the engine, or give --mode');
    const minutes = opts.timeoutMinutes as number | undefined;
    const caller = delegateCaller();
    if (caller) {
      const wait: number = opts.wait ?? 45;
      const r = await delegateAndWait(
        caller,
        'delegate',
        {
          task,
          ...(engine ? { engine } : {}),
          ...(mode !== undefined ? { mode: typeof mode === 'string' ? mode : JSON.stringify(mode) } : {}),
          ...(opts.command ? { command: opts.command } : {}),
          ...(opts.name ? { name: opts.name } : {}),
          ...(minutes !== undefined ? { timeoutMinutes: minutes } : {}),
        },
        wait,
      );
      return printDelegateResult(r, !!opts.json);
    }
    // Outside a session: a session of its own on the server, kept when it was named.
    const name = (opts.name as string | undefined) || `delegate-${Date.now().toString(36)}`;
    const started = await api('/session/start', 'POST', {
      name,
      cwd: path.resolve(opts.cwd),
      ...(engine ? engineBody(engine) : {}),
      // Out of the registry only, as in `clawo mode`: the engine keeps its conversation.
      skipPersistence: true,
    });
    if (started.ok === false) return fail(started.error);
    // Said before the send: a SIGKILL cannot be caught, and the name is then the only way back to the session.
    console.error(`[${name}] started`);
    const stop = opts.name ? async () => undefined : sessionStop(name);
    const release = onInterrupt(
      (signal) =>
        opts.name
          ? `[${name}] ${signal}: session ${name} goes on with the task: clawo session-stop ${name} ends it`
          : `[${name}] ${signal}: stopping session ${name}`,
      stop,
    );
    try {
      const r = await api('/session/send', 'POST', {
        name,
        message: task,
        ...(mode !== undefined ? { mode } : {}),
        ...(opts.command ? { command: opts.command } : {}),
        ...(minutes !== undefined ? { timeout: Math.round(minutes * 60_000) } : {}),
        awaitBackground: true,
      });
      if (opts.json) console.log(JSON.stringify(r));
      else {
        const out = typeof r.output === 'string' ? r.output : '';
        if (out) process.stdout.write(out.endsWith('\n') ? out : `${out}\n`);
        if (r.ok === false || r.error) console.error(`Failed: ${String(r.error ?? 'the task did not finish')}`);
        else if (opts.name) console.error(`[${name}] done: clawo delegate send ${name} "next task"`);
      }
      if (r.ok === false || r.error) process.exitCode = 1;
    } finally {
      release();
      await stop();
    }
  });

delegateCmd
  .command('wait')
  .description('Wait for an agent still on its task (inside a session)')
  .argument('<name>', 'The agent, as delegate named it')
  .option('--wait <seconds>', 'How long to wait before answering "running" again (default 45)', numberArg)
  .option('--json', 'Print the whole result as JSON')
  .action(async (name: string, opts) => {
    const caller = delegateCaller();
    if (!caller) {
      return usage(
        'nothing to wait for: outside a session, clawo delegate waits for its task itself (clawo session-status shows a session)',
      );
    }
    const wait: number = opts.wait ?? 45;
    printDelegateResult(await delegateAndWait(caller, 'delegate_wait', { name }, wait), !!opts.json);
  });

delegateCmd
  .command('send')
  .description('Give an agent its next task, in the same conversation')
  .argument('<name>', 'The agent, as delegate named it (outside a session: its session)')
  .argument('<message>', 'The next task')
  .option('--command <command>', "One of the engine's own commands the task goes through")
  .option('--wait <seconds>', 'Inside a session: how long to wait before answering "running" (default 45)', numberArg)
  .option('--json', 'Print the whole result as JSON')
  .action(async (name: string, message: string, opts) => {
    const caller = delegateCaller();
    if (caller) {
      const wait: number = opts.wait ?? 45;
      const r = await delegateAndWait(
        caller,
        'delegate_send',
        { name, message, ...(opts.command ? { command: opts.command } : {}) },
        wait,
      );
      return printDelegateResult(r, !!opts.json);
    }
    const r = await api('/session/send', 'POST', {
      name,
      message,
      ...(opts.command ? { command: opts.command } : {}),
      awaitBackground: true,
    });
    if (opts.json) console.log(JSON.stringify(r));
    else {
      const out = typeof r.output === 'string' ? r.output : '';
      if (out) process.stdout.write(out.endsWith('\n') ? out : `${out}\n`);
      if (r.ok === false || r.error) console.error(`Failed: ${String(r.error ?? 'the task did not finish')}`);
    }
    if (r.ok === false || r.error) process.exitCode = 1;
  });

delegateCmd
  .command('list')
  .description('The agents this session delegated to (outside a session: the sessions on the server)')
  .option('--json', 'Print the whole result as JSON')
  .action(async (opts) => {
    const caller = delegateCaller();
    const r = caller ? await delegateCall(caller, 'delegate_list', {}) : await api('/session/list');
    if (r.ok === false) return fail(r.error);
    if (opts.json) return console.log(JSON.stringify(r));
    if (caller) {
      const agents = (r.agents ?? []) as Array<Record<string, unknown>>;
      if (!agents.length) console.log('No agents.');
      for (const a of agents) {
        const what = a.mode ? String(a.mode) : `${String(a.engine)}${a.model ? `:${String(a.model)}` : ''}`;
        const where = a.runId ? `run ${String(a.runId)}` : `session ${String(a.session)}`;
        console.log(
          `  ${String(a.agent)} — ${what}, ${String(a.status)}, $${Number(a.costUsd ?? 0).toFixed(4)} (${where})`,
        );
      }
      return;
    }
    const sessions = (r.sessions ?? []) as Array<{ name: string; model?: string; cwd: string }>;
    if (!sessions.length) console.log('No active sessions.');
    for (const s of sessions) console.log(`  ${s.name} — ${s.model || 'default'} (${s.cwd})`);
  });

delegateCmd
  .command('stop')
  .description('Stop an agent and its conversation, or cancel a run (outside a session: stop the session)')
  .argument('<name>', 'The agent, as delegate named it (outside a session: its session)')
  .action(async (name: string) => {
    const caller = delegateCaller();
    const r = caller
      ? await delegateCall(caller, 'delegate_stop', { name })
      : await api('/session/stop', 'POST', { name });
    if (r.ok === false) return fail(r.error);
    console.log(`'${name}' stopped.`);
  });

program
  .command('session-stop <name>')
  .description('Stop a session')
  .action(async (name) => {
    const r = await api('/session/stop', 'POST', { name });
    if (r.ok) console.log(`Session '${name}' stopped.`);
    else fail(r.error);
  });

program
  .command('session-list')
  .description('List sessions')
  .action(async () => {
    const r = await api('/session/list');
    if (!r.ok) {
      fail(r.error);
      return;
    }
    const sessions = r.sessions as Array<{ name: string; model?: string; cwd: string }>;
    if (!sessions.length) {
      console.log('No active sessions.');
      return;
    }
    for (const s of sessions) console.log(`  ${s.name} — ${s.model || 'default'} (${s.cwd})`);
  });

program
  .command('session-status <name>')
  .description('Get session status')
  .option('--json', 'Print the whole status as JSON')
  .action(async (name, opts) => {
    const r = await api('/session/status', 'POST', { name });
    if (opts.json) {
      console.log(JSON.stringify(r));
      if (!r.ok) process.exitCode = 1;
      return;
    }
    if (!r.ok) {
      fail(r.error);
      return;
    }
    const s = r.stats as Record<string, unknown>;
    console.log(`Session: ${name}`);
    console.log(`  Turns: ${s.turns}, Tools: ${s.toolCalls}, Cost: $${s.costUsd}`);
    console.log(`  Tokens: ${s.tokensIn} in / ${s.tokensOut} out`);
    console.log(`  Uptime: ${s.uptime}s`);
  });

program
  .command('engines')
  .description('List the community engine presets bundled with this package')
  .option('--json', 'Emit raw JSON instead of a table')
  .action(async (opts) => {
    // Read locally rather than over HTTP: this is a property of the installed
    // package, and it has to work whether or not a server is running.
    const { listEnginePresets } = await import('../src/engine-presets.js');
    const presets = listEnginePresets();
    if (opts.json) {
      console.log(JSON.stringify(presets, null, 2));
      return;
    }
    const { defaultEngine } = await import('../src/clawo-config.js');
    console.log(
      `Default engine: ${defaultEngine()} (\`clawo config set defaults.engine <engine>\`; pick one per command with --claude, --codex, …)\n`,
    );
    if (!presets.length) {
      console.log('No engine presets are bundled with this build.');
      return;
    }
    console.log('Community presets — schema-validated here, but not run here.');
    console.log("What each one claims is its maintainer's dated attestation:\n");
    for (const p of presets) {
      console.log(`  ${p.id}`);
      console.log(`    ${p.description}`);
      console.log(
        `    verified by ${p.provenance.maintainer} against ${p.provenance.verifiedAgainst} on ${p.provenance.verifiedOn}`,
      );
      if (p.provenance.smokeUrl) console.log(`    smoke: ${p.provenance.smokeUrl}`);
      console.log(
        p.acp
          ? `    use:   clawo session-start my-session -e acp --acp-agent ${p.id}`
          : p.a2a
            ? `    use:   clawo session-start my-session --a2a ${p.id}`
            : `    use:   clawo session-start my-session -e custom --custom-engine ${p.id}`,
      );
      console.log('');
    }
  });

program
  .command('config')
  .description(
    'Show or change the defaults every session takes when its caller leaves a field out: the default engine, and any session field for every engine or for one (`defaults.engine`, `defaults.effort`, `engines.codex.model`, …)',
  )
  .argument('[action]', 'get | set | unset (none: show everything)')
  .argument('[key]', 'defaults.<field> or engines.<engine>.<field>')
  .argument('[value]', 'For set: the value, read as the field’s type (true/false, a number, a,b list, JSON)')
  .option('--json', 'Raw JSON output')
  .action(async (action: string | undefined, key: string | undefined, value: string | undefined, opts) => {
    // The file on this host, which a `clawo serve` here reads on every session start.
    const cfg = await import('../src/clawo-config.js');
    try {
      if (!action) {
        const { config, warnings } = cfg.loadConfig();
        const shown = {
          defaults: { engine: cfg.defaultEngine(), ...(config.defaults ?? {}) },
          engines: config.engines ?? {},
        };
        if (opts.json) return console.log(JSON.stringify({ path: cfg.configPath(), ...shown, warnings }, null, 2));
        console.log(
          `${cfg.configPath()}${fs.existsSync(cfg.configPath()) ? '' : ' (not written yet: factory defaults)'}`,
        );
        console.log(JSON.stringify(shown, null, 2));
        for (const w of warnings) console.log(`warning: ${w}`);
        return;
      }
      if (!key) return usage(`\`config ${action}\` needs a key, e.g. defaults.engine`);
      if (action === 'get') {
        const v = cfg.getConfigValue(key);
        return console.log(v === undefined ? '(not set)' : typeof v === 'string' ? v : JSON.stringify(v));
      }
      if (action === 'set') {
        if (value === undefined) return usage('`config set` needs a value');
        const v = cfg.setConfigValue(key, value);
        return console.log(`${key} = ${typeof v === 'string' ? v : JSON.stringify(v)}`);
      }
      if (action === 'unset') return console.log(cfg.unsetConfigValue(key) ? `${key} unset` : `${key} was not set`);
      return usage(`unknown config action '${action}' (get | set | unset)`);
    } catch (err) {
      return fail((err as Error).message);
    }
  });

program
  .command('runs')
  .description(
    'Show the durable run ledger — one row per turn, across engines, surviving restarts; --by compares workflow runs',
  )
  .option(
    '-s, --since <window>',
    'Only turns (runs, with --by) since this point: 30m / 24h / 7d, or an ISO timestamp. Default 24h; 30d with --by',
  )
  .option(
    '--by <key>',
    'One row per workflow run instead of per turn: `run` lists them; `model`, `engine` or `workflow` groups them with verified rate and cost',
  )
  .option('--workflow <name>', 'With --by: only runs of this workflow (solve, goal, fanout, …)')
  .option('-n, --limit <n>', 'Max rows', countArg, 50)
  .option('--session <name>', 'Filter by session name')
  .option('--engine <engine>', 'Filter by engine')
  .option('--parent <id>', 'Filter by council / fanout / autoloop / workflow run id')
  .option('--verified', 'Only turns whose acceptance contract passed')
  .option('--refuted', 'Only turns whose acceptance contract failed')
  .option(
    '--limited <kind>',
    'Only turns a limit stopped: usage or rate (the engine refused it), budget (stopped at a maxBudgetUsd)',
  )
  .option('--json', 'Emit raw JSON instead of a table')
  .action(async (opts) => {
    if (opts.by) {
      if (!['run', 'model', 'engine', 'workflow'].includes(opts.by)) {
        fail('--by is one of run, model, engine, workflow');
        return;
      }
      const q = new URLSearchParams({ since: opts.since ?? '30d' });
      if (opts.by !== 'run') q.set('by', opts.by);
      else q.set('limit', String(opts.limit || 50));
      if (opts.workflow) q.set('workflow', opts.workflow);
      const out = await api(`/runs/outcomes?${q.toString()}`);
      if (!out.ok) {
        fail(out.error);
        return;
      }
      if (opts.json) {
        console.log(JSON.stringify(opts.by === 'run' ? { rows: out.rows } : { groups: out.groups }, null, 2));
        return;
      }
      const ledger = await import('../src/run-ledger.js');
      console.log(
        opts.by === 'run'
          ? ledger.formatOutcomeRows(out.rows as Parameters<typeof ledger.formatOutcomeRows>[0])
          : ledger.formatOutcomeGroups(
              out.groups as Parameters<typeof ledger.formatOutcomeGroups>[0],
              opts.by as Parameters<typeof ledger.formatOutcomeGroups>[1],
            ),
      );
      return;
    }
    const params = new URLSearchParams({ since: opts.since ?? '24h', limit: String(opts.limit || 50) });
    if (opts.session) params.set('session', opts.session);
    if (opts.engine) params.set('engine', opts.engine);
    if (opts.parent) params.set('parent', opts.parent);
    if (opts.verified) params.set('verified', 'true');
    if (opts.refuted) params.set('verified', 'false');
    if (opts.limited) params.set('limited', opts.limited);
    const r = await api(`/runs?${params.toString()}`);
    if (!r.ok) {
      fail(r.error);
      return;
    }
    if (opts.json) {
      console.log(JSON.stringify({ rows: r.rows, summary: r.summary }, null, 2));
      return;
    }
    const { formatRunTable } = await import('../src/run-ledger.js');
    console.log(formatRunTable((r.rows || []) as Parameters<typeof formatRunTable>[0]));
  });

program
  .command('session-grep <name> <pattern>')
  .description('Search session history')
  .option('-n, --limit <n>', 'Max results', countArg, 50)
  .action(async (name, pattern, opts) => {
    const r = await api('/session/grep', 'POST', { name, pattern, limit: opts.limit });
    if (!r.ok) {
      fail(r.error);
      return;
    }
    console.log(`Found ${r.count} match(es)`);
    for (const m of r.matches as Array<Record<string, string>>) console.log(`  [${m.time}] ${m.type}`);
  });

program
  .command('session-interrupt <name>')
  .description("Stop the session's running turn; the session and its conversation stay")
  .action(async (name) => {
    const r = await api('/session/interrupt', 'POST', { name });
    if (!r.ok) fail(r.error);
    else console.log(r.interrupted ? 'Interrupted.' : 'No turn was running.');
  });

program
  .command('session-compact <name>')
  .description('Compact session')
  .option('--summary <text>', 'Custom summary')
  .action(async (name, opts) => {
    const r = await api('/session/compact', 'POST', { name, summary: opts.summary });
    if (!r.ok) return fail(r.error ?? r.note ?? 'not compacted');
    const tokens =
      typeof r.preTokens === 'number' && typeof r.postTokens === 'number'
        ? ` ${r.preTokens} → ${r.postTokens} tokens.`
        : '';
    console.log(`Compacted.${tokens}${r.note ? ` ${String(r.note)}` : ''}`);
  });

/** Call a plugin tool on the server; print its failure and return undefined when it failed. */
async function callTool(tool: string, params: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  const r = await api(`/tool/${tool}`, 'POST', params);
  if (r.ok === false) return void fail(r);
  const result = (r.result ?? {}) as Record<string, unknown>;
  if (result.ok === false) return void fail(result.error ?? result.note ?? result.text ?? 'failed');
  return result;
}

program
  .command('session-command <name> [command] [args...]')
  .description(
    "List a session's engine commands (no command), or run one: slash commands, skills, custom commands, engine RPCs",
  )
  .option('-t, --timeout <ms>', 'Timeout for a command that starts a turn', countArg)
  .option('--json', 'Print the whole result as JSON')
  .action(async (name: string, command: string | undefined, args: string[], opts) => {
    const params = command
      ? {
          name,
          action: 'run',
          command,
          ...(args.length ? { args: args.join(' ') } : {}),
          ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
        }
      : { name, action: 'list' };
    const r = await callTool('session_command', params);
    if (!r) return;
    if (opts.json) return console.log(JSON.stringify(r));
    if (command) return console.log(String(r.text ?? ''));
    const commands = (r.commands ?? []) as Array<{
      name: string;
      source: string;
      description?: string;
      startsTurn: boolean;
      needsHuman?: boolean;
    }>;
    if (!commands.length) return console.log('No commands.');
    const tagsOf = (c: (typeof commands)[number]) =>
      [c.source, c.startsTurn ? 'turn' : 'info', ...(c.needsHuman ? ['needs a person'] : [])].join(', ');
    // As wide as the longest name, up to a cap: one very long name only widens its own line.
    const nameWidth = Math.min(32, Math.max(...commands.map((c) => c.name.length)));
    const tagWidth = Math.max(...commands.map((c) => tagsOf(c).length));
    for (const c of commands) {
      // One line per command: an engine's description can span several.
      const description = (c.description ?? '').replace(/\s+/g, ' ').trim();
      console.log(`  /${c.name.padEnd(nameWidth)}  ${tagsOf(c).padEnd(tagWidth)}  ${description}`);
    }
  });

program
  .command('quota [engine]')
  .description(
    "How much of an engine account's usage quota is left: one engine, a session's, or every engine clawo can read",
  )
  .option('--session <name>', 'The quota of the account this session runs under')
  .option('--json', 'Print the whole result as JSON')
  .action(async (engine: string | undefined, opts) => {
    const r = await callTool('engine_quota', {
      ...(engine ? { engine } : {}),
      ...(opts.session ? { name: opts.session } : {}),
    });
    if (!r) return;
    if (opts.json) return console.log(JSON.stringify(r));
    type Window = { name: string; usedPercent?: number; remainingPercent?: number; resetsAt?: string };
    const quotas = (r.quotas ?? []) as Array<{ engine: string; plan?: string; source: string; windows: Window[] }>;
    for (const q of quotas) {
      console.log(`${q.engine}${q.plan ? ` (${q.plan})` : ''} — from ${q.source}`);
      for (const w of q.windows) {
        const left =
          typeof w.remainingPercent === 'number'
            ? `${w.remainingPercent}% left`
            : typeof w.usedPercent === 'number'
              ? `${w.usedPercent}% used`
              : '';
        console.log(`  ${w.name.padEnd(20)} ${left.padEnd(12)} ${w.resetsAt ? `resets ${w.resetsAt}` : ''}`);
      }
    }
    for (const u of (r.unavailable ?? []) as Array<{ engine: string; reason: string }>) {
      console.log(`${u.engine} — unavailable: ${u.reason}`);
    }
    if (!quotas.length && !((r.unavailable as unknown[]) ?? []).length) console.log('No engine has a quota reader.');
  });

program
  .command('capabilities [engine]')
  .description(
    "What each engine can do and how — the engine's own way, or clawo's fallback — read from the engine wrappers",
  )
  .option('--session <name>', 'What this live session can do')
  .option('--json', 'Print the whole result as JSON')
  .action(async (engine: string | undefined, opts) => {
    const r = await callTool('engine_capabilities', {
      ...(engine ? { engine } : {}),
      ...(opts.session ? { name: opts.session } : {}),
    });
    if (!r) return;
    if (opts.json) return console.log(JSON.stringify(r));
    const yes = (b: unknown) => (b ? 'yes' : 'no');
    // An ACP agent described without a live session: what it adds to stdio is in its own mcpCapabilities.
    // What the engine generates itself: images, videos, or none.
    const mediaLine = (c: Record<string, unknown>): string => {
      const m = c.media as { images?: string; videos?: string } | undefined;
      const kinds = [...(m?.images ? ['images'] : []), ...(m?.videos ? ['videos'] : [])];
      return kinds.length ? kinds.join(', ') : 'none';
    };
    // Where each mode runs with route auto: natively, on another engine that has it, or clawo's version.
    const modesLine = (c: Record<string, unknown>): string => {
      const modes = (c.modes ?? {}) as Record<string, { route: string; engine: string; verified?: boolean }>;
      const parts = Object.entries(modes).map(([verb, r]) =>
        r.route === 'native'
          ? `${verb} native${r.verified === false ? ' (not verified)' : ''}`
          : r.route === 'source'
            ? `${verb} → ${r.engine}`
            : `${verb} clawo`,
      );
      return parts.length ? parts.join(', ') : 'none';
    };
    const mcpLine = (c: Record<string, unknown>): string => {
      const t = (c.mcpServers as string[] | undefined) ?? [];
      if (!t.length) return 'no';
      return c.engine === 'acp' && c.source === 'engine'
        ? `${t.join(', ')}, and what the agent declares`
        : t.join(', ');
    };
    for (const c of (r.engines ?? []) as Array<Record<string, unknown>>) {
      const title = [
        String(c.engine),
        c.variant ? `(${String(c.variant)})` : '',
        c.version ? String(c.version) : '',
        c.session ? `— session ${String(c.session)}` : '',
      ]
        .filter(Boolean)
        .join(' ');
      const rewind = (c.rewind as string[] | undefined)?.length ? (c.rewind as string[]).join(', ') : 'no';
      const rows: Array<[string, string]> = [
        ['conversation', yes(c.conversation)],
        ['commands', `${String(c.commands)}${c.commandList ? ', listed' : ''}`],
        ['quota', yes(c.quota)],
        ['aside', String(c.aside)],
        ['rewind', rewind],
        ['compact', String(c.compact)],
        ['structured output', String(c.structuredOutput)],
        ['plan per send', String(c.plan)],
        ['model per send', yes(c.perSendModel)],
        ['live switch', `model ${yes(c.liveModelSwitch)}, effort ${yes(c.liveEffortSwitch)}`],
        ['images', yes(c.images)],
        ['generates', mediaLine(c)],
        ['native goal', yes(c.nativeGoal)],
        ['mid-turn steering', yes(c.midTurnSteering)],
        ['resume / fork', `${yes(c.resume)} / ${yes(c.fork)}`],
        ['read-only', c.readOnly ? String(c.readOnly) : 'refused or not enforced'],
        ['context breakdown', yes(c.contextBreakdown)],
        ['MCP servers', mcpLine(c)],
        ['modes', modesLine(c)],
        ['delegates by', ((c.delegationChannels as string[] | undefined) ?? []).join(', ') || 'none'],
      ];
      console.log(title);
      for (const [k, v] of rows) console.log(`  ${k.padEnd(18)} ${v}`);
    }
  });

program
  .command('session-aside <name> <question>')
  .description('Ask a session a side question, answered from its context without adding to its conversation')
  .option('-t, --timeout <ms>', 'Timeout', countArg)
  .action(async (name: string, question: string, opts) => {
    const r = await callTool('session_aside', {
      name,
      question,
      ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
    });
    if (r) console.log(String(r.text ?? ''));
  });

program
  .command('session-rewind <name>')
  .description(
    "Rewind a session's conversation by turns, or to a message; --files restores the files too, where the engine can",
  )
  .option('--turns <n>', 'Turns to drop from the end', countArg)
  .option('--message-id <id>', "Go back to this message (the engine's id) instead")
  .option('--files', 'Restore the files the dropped turns changed, too')
  .action(async (name: string, opts) => {
    const r = await callTool('session_rewind', {
      name,
      ...(opts.turns !== undefined ? { turns: opts.turns } : {}),
      ...(opts.messageId ? { messageId: opts.messageId } : {}),
      ...(opts.files ? { files: true } : {}),
    });
    if (!r) return;
    const removed = typeof r.turnsRemoved === 'number' ? ` ${r.turnsRemoved} turn(s) dropped.` : '';
    console.log(`Rewound.${removed}${r.filesRestored ? ' Files restored.' : ''}${r.note ? ` ${String(r.note)}` : ''}`);
  });

/** commander parser of a directory: relative to the caller, not to the server. */
const dirArg = (value: string): string => path.resolve(value);

// Agent management
program
  .command('agents-list')
  .description('List agents')
  .option('-d, --cwd <dir>', 'Project directory (default: your home directory)', dirArg)
  .action(async (opts) => {
    const q = opts.cwd ? `?cwd=${encodeURIComponent(opts.cwd)}` : '';
    const r = await api(`/agents${q}`);
    if (!r.ok) {
      fail(r.error);
      return;
    }
    const agents = r.agents as Array<{ name: string; description: string }>;
    if (!agents.length) {
      console.log('No agents found.');
      return;
    }
    for (const a of agents) console.log(`  ${a.name}${a.description ? ` — ${a.description}` : ''}`);
  });

program
  .command('agents-create <name>')
  .description('Create agent')
  .option('-d, --cwd <dir>', 'Project directory (default: your home directory)', dirArg)
  .option('--description <desc>')
  .option('--prompt <prompt>')
  .action(async (name, opts) => {
    const r = await api('/agents/create', 'POST', {
      name,
      cwd: opts.cwd,
      description: opts.description,
      prompt: opts.prompt,
    });
    if (r.ok) console.log(`Agent '${name}' created at: ${r.path}`);
    else fail(r.error);
  });

// Skills
program
  .command('skills-list')
  .description('List skills')
  .option('-d, --cwd <dir>', 'Project directory (default: your home directory)', dirArg)
  .action(async (opts) => {
    const q = opts.cwd ? `?cwd=${encodeURIComponent(opts.cwd)}` : '';
    const r = await api(`/skills${q}`);
    if (!r.ok) {
      fail(r.error);
      return;
    }
    const skills = r.skills as Array<{ name: string; description: string }>;
    if (!skills.length) {
      console.log('No skills found.');
      return;
    }
    for (const s of skills) console.log(`  ${s.name}${s.description ? ` — ${s.description}` : ''}`);
  });

program
  .command('skills-create <name>')
  .description('Create skill')
  .option('-d, --cwd <dir>', 'Project directory (default: your home directory)', dirArg)
  .option('--description <desc>')
  .option('--prompt <prompt>')
  .option('--trigger <t>')
  .action(async (name, opts) => {
    const r = await api('/skills/create', 'POST', {
      name,
      cwd: opts.cwd,
      description: opts.description,
      prompt: opts.prompt,
      trigger: opts.trigger,
    });
    if (r.ok) console.log(`Skill '${name}' created at: ${r.path}`);
    else fail(r.error);
  });

// Rules
program
  .command('rules-list')
  .description('List rules')
  .option('-d, --cwd <dir>', 'Project directory (default: your home directory)', dirArg)
  .action(async (opts) => {
    const q = opts.cwd ? `?cwd=${encodeURIComponent(opts.cwd)}` : '';
    const r = await api(`/rules${q}`);
    if (!r.ok) {
      fail(r.error);
      return;
    }
    const rules = r.rules as Array<{ name: string; description: string; paths: string; condition: string }>;
    if (!rules.length) {
      console.log('No rules found.');
      return;
    }
    for (const rule of rules) {
      let info = `  ${rule.name}`;
      if (rule.description) info += ` — ${rule.description}`;
      if (rule.paths) info += ` [paths: ${rule.paths}]`;
      if (rule.condition) info += ` [if: ${rule.condition}]`;
      console.log(info);
    }
  });

program
  .command('rules-create <name>')
  .description('Create rule')
  .option('-d, --cwd <dir>', 'Project directory (default: your home directory)', dirArg)
  .option('--description <desc>')
  .option('--content <text>')
  .option('--paths <glob>')
  .option('--condition <expr>')
  .action(async (name, opts) => {
    const r = await api('/rules/create', 'POST', {
      name,
      cwd: opts.cwd,
      description: opts.description,
      content: opts.content,
      paths: opts.paths,
      condition: opts.condition,
    });
    if (r.ok) console.log(`Rule '${name}' created at: ${r.path}`);
    else fail(r.error);
  });

// Agent teams
program
  .command('session-team-list <name>')
  .description('List teammates')
  .action(async (name) => {
    const r = await api('/session/team-list', 'POST', { name });
    if (r.ok) console.log(r.response || 'No team info');
    else fail(r.error);
  });

program
  .command('session-team-send <name> <teammate> <message>')
  .description('Message teammate')
  .action(async (name, teammate, message) => {
    const r = await api('/session/team-send', 'POST', { name, teammate, message });
    if (r.ok) console.log(r.output || 'Sent');
    else fail(r.error);
  });

// ─── workflow / verify ──────────────────────────────────────────────────────

program
  .command('workflow')
  .description('List, inspect, and control durable workflow runs')
  .argument('<action>', 'list | show | cancel | resume | steer | approve')
  .argument('[runId]', 'Run id (not needed for `list`)')
  .argument('[text]', 'Steer text, or for `approve` the answer: approve (the default) or reject')
  .option('--state <state>', 'Filter by run state (list)')
  .option('--workflow <name>', 'Filter by workflow name (list)')
  .option('--limit <n>', 'Max rows (list)', countArg, 25)
  .option(
    '--contract <file>',
    'resume: the run contract as you hold it now; a difference is recorded as drift, never applied',
  )
  .option('--comment <text>', 'approve: posted with the answer on the run forum, and handed to the next agent')
  .option('--json', 'Raw JSON output')
  .action(async (action: string, runId: string | undefined, text: string | undefined, opts) => {
    if (action === 'list') {
      const params = new URLSearchParams();
      if (opts.state) params.set('state', opts.state);
      if (opts.workflow) params.set('workflow', opts.workflow);
      params.set('limit', String(opts.limit));
      const r = await api(`/workflow/list?${params}`);
      if (!r.ok) return fail(r);
      if (opts.json) return console.log(JSON.stringify(r.runs, null, 2));
      const runs = r.runs as Array<Record<string, string>>;
      if (runs.length === 0) return console.log('No workflow runs recorded.');
      let detached = false;
      for (const run of runs) {
        // Three outcomes, printed as three things: `unverified` is not a
        // failure, it means no contract was declared and nothing checked it.
        const mark = run.outcome === 'verified' ? 'verified' : run.outcome === 'refuted' ? 'REFUTED' : 'unchecked';
        // A run no process holds reads `running` on its record; the star says it is waiting, not working.
        const state = (run as Record<string, unknown>).detached ? `${run.state}*` : String(run.state);
        if (state !== String(run.state)) detached = true;
        console.log(
          `${run.runId.padEnd(26)} ${String(run.workflow).padEnd(12)} ${state.padEnd(15)} ${mark.padEnd(10)} ${run.createdAt}`,
        );
      }
      if (detached) {
        console.log(
          '* no process is running it: `clawo workflow resume <runId>` continues it, `clawo workflow cancel <runId>` ends it',
        );
      }
      return;
    }

    if (!runId) return usage('runId is required for this action');

    if (action === 'show') {
      const r = await api(`/workflow/${encodeURIComponent(runId)}/state`);
      if (!r.ok) return fail(r);
      if (opts.json) return console.log(JSON.stringify(r.run, null, 2));
      // `Record<string, never>` typed every access as the bottom type, which is
      // assignable to anything — `run.workflw` would have compiled too.
      const run = r.run as Record<string, unknown>;
      console.log(`${String(run.runId)}  ${String(run.workflow)}  ${String(run.state)} / ${String(run.outcome)}`);
      if (run.error) console.log(`error: ${String(run.error)}`);
      // Execution, resumes and verification, reported apart.
      const { runReport } = await import('../src/kernel/projections.js');
      const report = runReport(run as never, { detached: r.detached === true });
      const v = report.verification;
      console.log(
        `execution ${report.execution}  ·  resumed ${report.resume.count}x  ·  verification ${v.outcome}` +
          (v.contractHash ? ` under ${v.contractHash}` : '') +
          (v.runContractHash && v.runContractHash !== v.contractHash ? `  (run contract ${v.runContractHash})` : ''),
      );
      if (v.contractDrift) {
        console.log(
          `rules drift at a resume: declared ${v.contractDrift.declared} (${v.contractDrift.relation}); verified under ${v.contractDrift.checkpoint}`,
        );
      }
      for (const node of Object.values(run.nodes as Record<string, Record<string, unknown>>)) {
        console.log(`  ${String(node.id).padEnd(18)} ${String(node.kind).padEnd(11)} ${String(node.state)}`);
        // A goal runs for hours; its checkpoint is the only progress there is.
        const g = node.kind === 'goal' ? (node.data as Record<string, unknown> | undefined) : undefined;
        if (g) {
          const last = g.lastError as { code?: string; message?: string; recovered?: boolean } | undefined;
          const err = last?.recovered ? undefined : last;
          const moves = (g.failovers as Array<{ from: string; to: string; at: string }> | undefined) ?? [];
          console.log(
            `    goal ${String(g.status)}  ${String(g.tokensUsed)} tokens  ${String(g.timeUsedSeconds)}s  ` +
              `resumes ${String(g.resumes)}  thread ${String(g.threadId)}` +
              (err ? `\n    last error: ${err.code ?? err.message}` : '') +
              moves.map((m) => `\n    usage limit: ${m.from} -> ${m.to} at ${m.at}`).join(''),
          );
        }
      }
      return;
    }

    if (action === 'cancel' || action === 'resume') {
      // A declared contract is never applied: the run verifies with the one it
      // started with, and a difference is recorded on the resume as drift.
      const body =
        action === 'resume' && opts.contract
          ? { contract: JSON.parse(fs.readFileSync(path.resolve(opts.contract), 'utf8')) }
          : {};
      const r = await api(`/workflow/${encodeURIComponent(runId)}/${action}`, 'POST', body);
      if (!r.ok) return fail(r);
      console.log(JSON.stringify(r, null, 2));
      return;
    }

    if (action === 'steer') {
      if (!text) return usage('steer needs text');
      const r = await api(`/workflow/${encodeURIComponent(runId)}/steer`, 'POST', { text });
      if (!r.ok) return fail(r);
      console.log(r.steered ? 'Steer queued.' : 'Run is not live here; nothing queued.');
      return;
    }

    if (action === 'approve') {
      const answer = text === undefined ? 'approve' : text.trim().toLowerCase();
      const approved = ['approve', 'approved', 'yes', 'y', 'true'].includes(answer);
      if (!approved && !['reject', 'rejected', 'deny', 'denied', 'no', 'n', 'false'].includes(answer))
        return usage(`answer the gate with approve or reject, not '${text}'; a remark goes in --comment`);
      const r = await api(`/workflow/${encodeURIComponent(runId)}/approve`, 'POST', {
        approved,
        ...(opts.comment ? { comment: String(opts.comment) } : {}),
      });
      if (!r.ok) return fail(r);
      console.log(r.answered ? `Gate ${approved ? 'approved' : 'rejected'}.` : 'No gate is waiting on this run.');
      return;
    }

    usage(`unknown action '${action}'. Use list | show | cancel | resume | steer | approve.`);
  });

program
  .command('verify')
  .description("Show a workflow run's evidence bundle — what the runtime actually checked")
  .argument('<runId>')
  .option('--evidence <id>', "A specific bundle (default: the run's latest)")
  .option('--json', 'Raw JSON output')
  .action(async (runId: string, opts) => {
    const params = new URLSearchParams();
    if (opts.evidence) params.set('evidenceId', opts.evidence);
    const r = await api(`/workflow/${encodeURIComponent(runId)}/evidence?${params}`);
    if (!r.ok) return fail(r);
    if (opts.json) return console.log(JSON.stringify(r.evidence, null, 2));
    const { formatEvidence } = await import('../src/verify/evidence.js');
    console.log(formatEvidence(r.evidence as never));
  });

// ─── solve / fanout — start a built-in workflow from the terminal ───────────

type AgentBindingArg = { name: string; engine?: string; model?: string; acpAgent?: string; a2aAgent?: string };

/**
 * `claude`, `codex:gpt-6.1-sol` → an agent binding. Names are made unique. For
 * `acp` and `a2a` the part after the colon names the agent rather than a model —
 * `acp:kimi-code`, `a2a:https://agent.example.com` — because such an agent picks
 * its own model.
 */
function parseAgentList(list: string, seen = new Map<string, number>()): AgentBindingArg[] {
  return list
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((item) => {
      const i = item.indexOf(':');
      const engine = i === -1 ? item : item.slice(0, i);
      const rest = i === -1 ? undefined : item.slice(i + 1) || undefined;
      const acpAgent = engine === 'acp' ? rest : undefined;
      const a2aAgent = engine === 'a2a' ? rest : undefined;
      const model = engine === 'acp' || engine === 'a2a' ? undefined : rest;
      // An agent given by URL is named after its host.
      const a2aName = a2aAgent && /^https?:\/\//i.test(a2aAgent) ? new URL(a2aAgent).host.replace(/:/g, '-') : a2aAgent;
      const base = acpAgent ?? a2aName ?? engine;
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      return {
        name: n === 1 ? base : `${base}-${n}`,
        engine,
        ...(model ? { model } : {}),
        ...(acpAgent ? { acpAgent } : {}),
        ...(a2aAgent ? { a2aAgent } : {}),
      };
    });
}

/**
 * An agent list whose agents may each run their turn as a mode or through an engine command, as
 * `fanout_start`'s agents take `mode` and `command`: `engine[:model]+<mode>` (`codex+review`,
 * `agy+boost@native`) or `engine[:model]+/<command>` (`agy+/teamwork`). Throws on a mode it cannot read.
 */
function parseAgentListWithModes(list: string): Array<AgentBindingArg & { mode?: string; command?: string }> {
  const seen = new Map<string, number>();
  return list
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((item) => {
      const at = item.lastIndexOf('+');
      const tail = at > 0 ? item.slice(at + 1).trim() : '';
      const verbOf = (t: string) => modeVerbOf(t.split('@', 1)[0] ?? '');
      // An A2A agent's URL may hold a '+' of its own: there, only a command or a mode's verb after one is split off.
      const how = tail && (tail.startsWith('/') || verbOf(tail) || !/^a2a:/i.test(item)) ? tail : undefined;
      const agent = parseAgentList(how ? item.slice(0, at) : item, seen)[0];
      if (!agent) throw new Error(`'${item}' names no engine`);
      if (!how) return agent;
      if (how.startsWith('/')) {
        if (!how.slice(1).trim()) throw new Error(`'${item}': a command after '+' needs a name, e.g. agy+/boost`);
        return { ...agent, command: how };
      }
      if (!verbOf(how)) {
        throw new Error(`'${item}': unknown mode '${how.split('@', 1)[0]}': one of ${MODE_VERBS.join(', ')}`);
      }
      return { ...agent, mode: how };
    });
}

/** Refuse an unknown engine here rather than as a failed node a minute later. */
async function enginesKnown(agents: AgentBindingArg[]): Promise<boolean> {
  const { ENGINE_TYPES } = await import('../src/types.js');
  const known = ENGINE_TYPES as readonly string[];
  // An agent with no engine runs on the server's configured default.
  const bad = agents
    .filter((a) => a.engine !== undefined && !known.includes(a.engine))
    .map((a) => a.engine || '(empty)');
  if (bad.length) {
    console.error(`Error: unknown engine ${bad.join(', ')}. Known: ${known.join(', ')}`);
    process.exitCode = 1;
    return false;
  }
  if (agents.some((a) => a.engine === 'acp' && !a.acpAgent)) {
    console.error('Error: engine acp needs the agent: write acp:<preset>, e.g. acp:kimi-code (see `clawo engines`)');
    process.exitCode = 1;
    return false;
  }
  if (agents.some((a) => a.engine === 'a2a' && !a.a2aAgent)) {
    console.error('Error: engine a2a needs the agent: write a2a:<preset|url>, e.g. a2a:https://agent.example.com');
    process.exitCode = 1;
    return false;
  }
  return true;
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

const POST_ID = /^p\d+$/;

/** commander parser of a repeatable post id flag, each value one id or several with commas. */
function postIdArg(value: string, previous: string[] = []): string[] {
  const ids = value
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (!ids.length || !ids.every((id) => POST_ID.test(id)))
    throw new InvalidArgumentError('It takes a message id, e.g. p00012.');
  return [...previous, ...ids];
}

/**
 * `--check "node --test"` → a command check. Split on whitespace and run as
 * argv, never through a shell; anything that needs quoting goes in `--contract`.
 */
function buildContract(
  checks: string[],
  contractFile: string | undefined,
  timeoutMs?: number,
  env: { passEnv?: string[]; checkEnv?: string } = {},
): Record<string, unknown> | undefined {
  let contract: Record<string, unknown> | undefined;
  if (contractFile) {
    const raw = JSON.parse(fs.readFileSync(contractFile, 'utf-8')) as Record<string, unknown>;
    contract = checks.length
      ? { ...raw, checks: [...((raw.checks as unknown[]) ?? []), ...checksFromFlags(checks, timeoutMs)] }
      : raw;
  } else if (checks.length) {
    contract = { checks: checksFromFlags(checks, timeoutMs) };
  }
  if (!contract) return undefined;
  if (env.checkEnv) contract.checkEnv = env.checkEnv;
  if (env.passEnv?.length) {
    contract.passEnv = [...new Set([...((contract.passEnv as string[] | undefined) ?? []), ...env.passEnv])];
  }
  return contract;
}

function checksFromFlags(checks: string[], timeoutMs?: number): Array<Record<string, unknown>> {
  return checks.map((c, i) => {
    const [cmd, ...args] = c.trim().split(/\s+/);
    return { id: `check-${i + 1}`, type: 'command', cmd, args, ...(timeoutMs ? { timeoutMs } : {}) };
  });
}

type RunSnapshot = {
  state: string;
  outcome: string;
  error?: string;
  outcomeReason?: string;
  costUsd?: number;
  nodes: Record<
    string,
    { id: string; kind: string; state: string; startedAt?: string; endedAt?: string; data?: unknown }
  >;
};

const RUN_DONE = new Set(['completed', 'failed', 'cancelled']);

/** How long a run's state is asked for again when no usable answer comes: a dropped connection, a server restarting. */
const RUN_STATE_RETRY_MS = 60_000;

/** `detached`: no process runs it (`runIsDetached`), and none will until it is resumed. */
type RunRead = { run: RunSnapshot; detached: boolean; error?: undefined } | { run?: undefined; error: string };

/** Whether there is nothing left to wait for: the run ended, nothing runs it, or it cannot be read. */
const waitOver = (r: RunRead): boolean => !r.run || r.detached || RUN_DONE.has(r.run.state);

const detachedNote = (runId: string): string =>
  `${runId} is suspended: no process runs it (did the server restart?). Continue it with: clawo workflow resume ${runId}`;

/** A run's state, asked for again while the server cannot be reached or is busy. What it answers (no such run) is final. */
async function runState(runId: string): Promise<RunRead> {
  const until = Date.now() + RUN_STATE_RETRY_MS;
  for (;;) {
    let error: string;
    try {
      const { status, body } = await call(`/workflow/${encodeURIComponent(runId)}/state`);
      if (body.ok && body.run) return { run: body.run as RunSnapshot, detached: body.detached === true };
      error = String(body.error ?? 'the server sent no run');
      if (status !== 429 && status < 500) return { error };
    } catch (err) {
      error = (err as Error).message;
    }
    if (Date.now() >= until) return { error };
    await new Promise((res) => setTimeout(res, 1000));
  }
}

/** Print the verdict line and return the exit code: 0 only for a completed run. */
function printVerdict(runId: string, run: RunSnapshot): number {
  const verdict = run.outcome === 'refuted' ? 'REFUTED' : run.outcome;
  const cost = typeof run.costUsd === 'number' ? `  $${run.costUsd.toFixed(4)}` : '';
  console.log(`\n${runId}  ${run.state} / ${verdict}${cost}`);
  if (run.outcomeReason) console.log(run.outcomeReason);
  if (run.error) console.log(`error: ${run.error}`);
  if (run.outcome !== 'unverified') console.log(`evidence: clawo verify ${runId}`);
  return run.state === 'completed' ? 0 : 1;
}

/**
 * Follow a run until it ends, printing each node transition in the order it
 * happened. Reads the run's event stream: polling the state missed transitions
 * that came and went between two polls — a failed check and the repair it
 * triggered printed as one line, in node order rather than time order.
 */
async function followRun(runId: string): Promise<number> {
  let latest = await runState(runId);
  const end = (r: RunRead): number => {
    if (r.run && !r.detached) return printVerdict(runId, r.run);
    fail(r.run ? detachedNote(runId) : r.error);
    return 1;
  };
  if (!latest.run) return end(latest);
  const first = latest.run;
  const kinds = new Map(Object.values(first.nodes).map((n) => [n.id, n.kind]));
  const last = new Map<string, string>();
  const line = (node: string, state: string): void => {
    if (last.get(node) === state) return;
    last.set(node, state);
    console.log(`  ${node.padEnd(18)} ${(kinds.get(node) ?? '').padEnd(11)} ${state}`);
  };
  // Why a goal is not getting on (a usage limit it waits out, say): it has no transition of its own.
  const errors = new Map<string, string>();
  const goalErrors = (run: RunSnapshot): void => {
    for (const n of Object.values(run.nodes)) {
      if (n.kind !== 'goal' || n.state !== 'running') continue;
      const e = (n.data as { lastError?: { message?: string; recovered?: boolean } } | undefined)?.lastError;
      const message = e?.recovered ? '' : (e?.message ?? '');
      if (message && errors.get(n.id) !== message) line(n.id, `running; last error: ${message}`);
      errors.set(n.id, message);
    }
  };
  // What already happened before the stream was open, oldest first.
  const stamp = (n: RunSnapshot['nodes'][string]): string => n.endedAt ?? n.startedAt ?? '';
  for (const n of Object.values(first.nodes)
    .filter((x) => x.state !== 'pending')
    .sort((x, y) => stamp(x).localeCompare(stamp(y)))) {
    line(n.id, n.state);
  }
  if (waitOver(latest)) return end(latest);

  const headers: Record<string, string> = {};
  const token = getAuthToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const ctrl = new AbortController();
  let ended = false;
  let wake: () => void = () => {};
  // The stream carries the transitions; a slow poll is what decides the run is
  // over, so a dropped connection or a missed final event cannot hang the CLI.
  const watch = (async () => {
    while (!ended) {
      await new Promise<void>((res) => {
        const t = setTimeout(res, 5000);
        wake = () => {
          clearTimeout(t);
          res();
        };
      });
      if (ended) break;
      latest = await runState(runId);
      if (!latest.run || waitOver(latest)) break;
      goalErrors(latest.run);
    }
    ctrl.abort();
  })();
  // A stream that ends while the run is still going — the server restarted, the
  // connection dropped, a long silence timed the body out — is opened again:
  // `--wait` returns when the run does, not when its stream does.
  while (!ctrl.signal.aborted) {
    try {
      const res = await fetch(`${getBaseUrl()}/workflow/${encodeURIComponent(runId)}/events`, {
        headers,
        signal: ctrl.signal,
      });
      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (reader) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let cut: number;
        while ((cut = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, cut);
          buf = buf.slice(cut + 2);
          if (!block.startsWith('event: workflow-event')) continue;
          const data = block.slice(block.indexOf('data: ') + 6);
          const e = JSON.parse(data) as { type: string; node?: string; state?: string };
          if (e.type === 'node_state' && e.node && e.state) line(e.node, e.state);
          if (e.type === 'run_state' && e.state && RUN_DONE.has(e.state)) ctrl.abort();
        }
      }
    } catch {
      // Aborted on purpose when the run ended, or the stream dropped.
    }
    if (ctrl.signal.aborted) break;
    latest = await runState(runId);
    if (waitOver(latest)) break;
    await new Promise((res) => setTimeout(res, 2000));
  }
  ended = true;
  wake();
  await watch.catch(() => {});
  // The stream said the run ended; its record says how.
  if (!waitOver(latest)) latest = await runState(runId);
  return end(latest);
}

async function startWorkflow(
  spec: unknown,
  cwd: string,
  contract: Record<string, unknown> | undefined,
  opts: { wait?: boolean; json?: boolean },
): Promise<string | undefined> {
  const r = await api('/workflow/new', 'POST', { spec, cwd, contract });
  if (!r.ok) {
    fail(r);
    process.exitCode = 1;
    return undefined;
  }
  const runId = String(r.runId);
  if (!opts.wait) {
    if (opts.json) console.log(JSON.stringify({ runId, state: r.state }));
    else console.log(`${runId} started. Follow it with: clawo workflow show ${runId}`);
    return runId;
  }
  if (!opts.json) console.log(`${runId} started`);
  if (!opts.json) {
    process.exitCode = await followRun(runId);
    return runId;
  }
  const read = await waitQuietly(runId);
  console.log(JSON.stringify(read.run ?? { ok: false, runId, error: read.error }, null, 2));
  if (!read.run) fail(read.error);
  else if (read.detached) fail(detachedNote(runId));
  else process.exitCode = read.run.state === 'completed' ? 0 : 1;
  return runId;
}

/** `--wait --json`: poll without printing, so stdout stays one JSON document. */
async function waitQuietly(runId: string): Promise<RunRead> {
  for (;;) {
    const r = await runState(runId);
    if (waitOver(r)) return r;
    await new Promise((res) => setTimeout(res, 2000));
  }
}

addAgentFlags(
  program
    .command('solve')
    .description('Fix something and have the runtime check it: triage → implement → verify → repair until green')
    .argument('<task>', 'What to do')
    .option(
      '-e, --engine <engine[:model]>',
      'Implementer engine, optionally with a model; acp:<preset> for an ACP agent (default: the configured default engine)',
    )
    .option('--claude', 'Implement with Claude Code')
    .option('--codex', 'Implement with Codex')
    .option('--codex-app', 'Implement with codex-app')
    .option('--agy', 'Implement with Antigravity')
    .option('--grok', 'Implement with Grok')
    .option('--opencode', 'Implement with OpenCode')
    .option('--cursor', 'Implement with Cursor')
    .option('--acp <preset>', 'Implement with an ACP agent preset')
    .option('--a2a <agent>', 'Implement with a remote A2A agent, a preset id or its URL')
    .option(
      '--scouts <list>',
      'Comma-separated triage agents, engine[:model] each, +<mode> or +/<command> to run a turn as one (default: the implementer)',
    )
    .option(
      '--reviewers <list>',
      'Comma-separated reviewers, engine[:model] each, +<mode> or +/<command> to run a turn as one (codex+review)',
    )
    .option(
      '-c, --check <command>',
      'Acceptance check the runtime runs itself, e.g. "npm test" (repeatable)',
      collect,
      [],
    )
    .option('--contract <file>', 'Acceptance contract JSON file (merged with --check)')
    .option(
      '--pass-env <name>',
      'Let a check see this variable (or NAME_* prefix) when it runs with a minimal environment (repeatable)',
      collect,
      [],
    )
    .option(
      '--check-env <mode>',
      'minimal | inherit: the environment checks run with (default: minimal when an agent worked in a sandbox)',
    )
    .option('--max-repairs <n>', 'Repair attempts while the checks are red', countArg, 3)
    .option(
      '--isolate',
      "Work in a git worktree of the repository's HEAD; what the run leaves is saved to a local branch clawo/<runId>, and your checkout is not written",
    )
    .option('--max-budget <usd>', 'Spend cap for the whole run in USD; it fails when reached', budgetArg)
    .option('--human-gate', 'Wait for `clawo workflow approve` before writing anything')
    .option(
      '--forum',
      "Put the run's agents on a shared forum: they post findings and ASKs and read each other's while they work (read-only agents post through their reply)",
    )
    .option('--cwd <dir>', 'Project directory', process.cwd())
    .option('-w, --wait', 'Follow the run until it ends; exit 1 unless it completes')
    .option('--json', 'Machine-readable output'),
).action(async (task: string, opts) => {
  const { solveWorkflow } = await import('../src/kernel/templates/index.js');
  // -e engine[:model], or a shorthand; with neither the implementer carries no
  // engine and the server gives it the configured default when the run starts.
  const fromE = opts.engine ? parseAgentList(opts.engine)[0] : undefined;
  let picked: ReturnType<typeof engineFromFlags>;
  try {
    picked = engineFromFlags({ ...opts, engine: fromE?.engine });
  } catch (err) {
    fail((err as Error).message);
    return;
  }
  const fields = agentFields(opts);
  const implementer: AgentBindingArg & typeof fields = {
    name: fromE?.name ?? picked.acpAgent ?? picked.engine ?? 'implementer',
    ...(picked.engine ? { engine: picked.engine } : {}),
    ...(fromE?.model ? { model: fromE.model } : {}),
    ...((picked.acpAgent ?? fromE?.acpAgent) ? { acpAgent: picked.acpAgent ?? fromE?.acpAgent } : {}),
    ...((picked.a2aAgent ?? fromE?.a2aAgent) ? { a2aAgent: picked.a2aAgent ?? fromE?.a2aAgent } : {}),
    ...fields,
  };
  // Scouts default to the implementer, less what an agent of a fan-out has no field for.
  const { appendSystemPrompt: _ignored, ...scoutFields } = implementer;
  void _ignored;
  let scouts: AgentBindingArg[];
  let reviewers: AgentBindingArg[] | undefined;
  try {
    scouts = opts.scouts ? parseAgentListWithModes(opts.scouts) : [scoutFields];
    reviewers = opts.reviewers ? parseAgentListWithModes(opts.reviewers) : undefined;
  } catch (err) {
    return usage((err as Error).message);
  }
  if (!(await enginesKnown([implementer, ...scouts, ...(reviewers ?? [])]))) return;
  const cwd = path.resolve(opts.cwd);
  const spec = solveWorkflow({
    task,
    cwd,
    scouts: scouts as never,
    implementer: implementer as never,
    reviewers: reviewers as never,
    humanGate: opts.humanGate,
    maxRepairs: opts.maxRepairs,
    ...(opts.isolate ? { isolation: 'worktree' as const } : {}),
    ...(opts.maxBudget !== undefined ? { maxBudgetUsd: opts.maxBudget } : {}),
    ...(opts.forum ? { forum: true } : {}),
  });
  await startWorkflow(spec, cwd, buildContract(opts.check, opts.contract, undefined, opts), opts);
});

addAgentFlags(
  program
    .command('fanout')
    .description('Ask several engines the same thing in parallel, optionally with a synthesis pass')
    .argument('<task>', 'The prompt every agent gets')
    .option(
      '-e, --engines <list>',
      "Comma-separated agents, engine[:model] each; acp:<preset> for an ACP agent, a2a:<preset|url> for an A2A agent; +<mode> runs an agent's turn as a mode (codex+review, agy+boost@native), +/<command> through an engine command (agy+/teamwork) (default: the configured default engine and codex)",
    )
    .option('--claude', 'Add a Claude Code agent')
    .option('--codex', 'Add a Codex agent')
    .option('--codex-app', 'Add a codex-app agent')
    .option('--agy', 'Add an Antigravity agent')
    .option('--grok', 'Add a Grok agent')
    .option('--opencode', 'Add an OpenCode agent')
    .option('--cursor', 'Add a Cursor agent')
    .option('--acp <preset>', 'Add an ACP agent (repeatable)', collect, [])
    .option('--a2a <agent>', 'Add an A2A agent, a preset id or its URL (repeatable)', collect, [])
    .option('--max-budget <usd>', 'Spend cap for the whole run in USD; it fails when reached', budgetArg)
    .option('-s, --synthesize', 'Merge the answers in a final pass (needs two or more agents)')
    .option(
      '--forum',
      "Give the agents a shared forum: they post findings and ASKs and read each other's while they work (read-only agents post through their reply)",
    )
    .option('--agent-timeout <minutes>', 'How long each agent may run (default 30)', numberArg)
    .option(
      '--workspace-lock <mode>',
      'serialize (default): writable agents in one directory take turns; off: they run in parallel too',
    )
    .option('-c, --check <command>', 'Acceptance check the runtime runs afterwards (repeatable)', collect, [])
    .option('--contract <file>', 'Acceptance contract JSON file (merged with --check)')
    .option(
      '--pass-env <name>',
      'Let a check see this variable (or NAME_* prefix) when it runs with a minimal environment (repeatable)',
      collect,
      [],
    )
    .option(
      '--check-env <mode>',
      'minimal | inherit: the environment checks run with (default: minimal when an agent worked in a sandbox)',
    )
    .option('--cwd <dir>', 'Project directory', process.cwd())
    .option('-w, --wait', 'Follow the run until it ends, then print every answer and where each is saved')
    .option('--json', 'Machine-readable output'),
  { model: false, appendSystemPrompt: false },
).action(async (task: string, opts) => {
  const { fanoutWorkflow } = await import('../src/kernel/templates/index.js');
  // -e and the shorthands add up; with neither, the configured default engine and Codex.
  const picks = [
    ...(opts.engines ? [opts.engines as string] : []),
    ...['claude', 'codex', 'codex-app', 'agy', 'grok', 'opencode', 'cursor'].filter(
      (e) => opts[e.replace(/-([a-z])/g, (_: string, c: string) => c.toUpperCase())],
    ),
    ...(opts.acp as string[]).map((p) => `acp:${p}`),
    ...(opts.a2a as string[]).map((p) => `a2a:${p}`),
  ];
  if (picks.length === 0) {
    const { defaultEngine } = await import('../src/clawo-config.js');
    const first = defaultEngine();
    picks.push(first, first === 'codex' ? 'claude' : 'codex');
  }
  let parsed: ReturnType<typeof parseAgentListWithModes>;
  try {
    parsed = parseAgentListWithModes(picks.join(','));
  } catch (err) {
    return usage((err as Error).message);
  }
  const agents = parsed.map((a) => ({ ...a, ...agentFields(opts) }));
  if (!agents.length) {
    console.error('Error: --engines needs at least one engine');
    process.exitCode = 1;
    return;
  }
  if (!(await enginesKnown(agents))) return;
  const cwd = path.resolve(opts.cwd);
  const agentTimeoutMs = opts.agentTimeout !== undefined ? Math.max(1, opts.agentTimeout) * 60_000 : undefined;
  const spec = fanoutWorkflow({
    task,
    cwd,
    agents: agents as never,
    synthesize: !!opts.synthesize,
    agentTimeoutMs,
    ...(opts.maxBudget !== undefined ? { maxBudgetUsd: opts.maxBudget } : {}),
    ...(opts.forum ? { forum: true } : {}),
    ...(opts.workspaceLock ? { workspaceLock: opts.workspaceLock as 'serialize' | 'off' } : {}),
  });
  const runId = await startWorkflow(spec, cwd, buildContract(opts.check, opts.contract, undefined, opts), opts);
  if (!runId || !opts.wait || opts.json) return;
  const s = await runState(runId);
  type FanoutData = {
    results?: Array<{ agent: string; ok?: boolean; error?: string; outputFile?: string }>;
    synthesisFile?: string;
    synthesisError?: string;
  };
  const node = (s.run as { nodes?: Record<string, { output?: string; data?: FanoutData }> } | undefined)?.nodes?.fanout;
  if (node?.output) console.log(`\n${node.output}`);
  // Each answer whole, as a file: the printed text is the same, but a caller reads one report at a time there.
  const files = [
    ...(node?.data?.results ?? []).filter((r) => r.outputFile).map((r) => `  ${r.agent}: ${r.outputFile}`),
    ...(node?.data?.synthesisFile ? [`  synthesis: ${node.data.synthesisFile}`] : []),
  ];
  if (files.length) console.log(`\nSaved:\n${files.join('\n')}`);
  // The run completes on the answers it has, so what is missing from it is said here.
  const missing = [
    ...(node?.data?.results ?? []).filter((r) => r.ok === false).map((r) => [r.agent, r.error] as const),
    ...(node?.data?.synthesisError ? [['synthesis', node.data.synthesisError] as const] : []),
  ];
  for (const [who, why] of missing) console.error(`\n${who} failed: ${why ?? 'no reason given'}`);
});

// ─── swarm ───────────────────────────────────────────────────────────────────

/** How long `clawo swarm` goes on asking a server that does not say how its swarm is: a short restart is waited out. */
const SWARM_LOST_MS = 30_000;

const swarmCmd = program
  .command('swarm')
  .description(
    'A swarm: a coordinator on one engine adds workers on any engines, which work on one task and talk on one board',
  );

addAgentFlags(
  addEngineFlags(
    swarmCmd
      .command('run', { isDefault: true })
      .description('Run a task as a swarm, unattended, and follow its board until it ends (exit 0 when done)')
      .argument('<task>', 'What the swarm is to do'),
    'Run the coordinator on',
  ),
  { appendSystemPrompt: false },
)
  .option('--name <name>', "The coordinator's session name (default: swarm-<time>)")
  .option('--engines <list>', 'Engines the workers may run on, comma-separated (engine or engine:model; default: any)')
  .option('--max-workers <n>', 'Workers at a time (default 4, at most 16)', countArg)
  .option('--max-turns <n>', 'Turns of every member together before the swarm ends (default 200)', countArg)
  .option('--turn-timeout <minutes>', 'How long one turn of a member may run (default 30)', numberArg)
  .option('--budget <usd>', 'Spend cap for the whole swarm in USD', budgetArg, 10)
  .option(
    '--timeout <minutes>',
    'Give up following after this long; the swarm goes on (default: until it ends)',
    numberArg,
  )
  .option('--cwd <dir>', 'Project directory', process.cwd())
  .option('--json', 'Print the final status as JSON')
  .action(async (task: string, opts) => {
    // `run` is the default command, so `clawo swarm <task>` starts a swarm. A single word with no `run`
    // before it is far more likely a mistyped command (`clawo swarm list`) than a task: it would start a
    // writing coordinator in the current directory on that word.
    const at = process.argv.indexOf('swarm');
    if (process.argv[at + 1] !== 'run' && !/\s/.test(task.trim())) {
      fail(
        `unknown swarm command '${task}' (commands: run, status, board). ` +
          `For a swarm on a one-word task: clawo swarm run ${task}`,
      );
      return;
    }
    let engine: ReturnType<typeof engineFromFlags>;
    try {
      engine = engineFromFlags(opts);
    } catch (err) {
      fail((err as Error).message);
      return;
    }
    const name = (opts.name as string | undefined) || `swarm-${Date.now().toString(36)}`;
    const swarm: Record<string, unknown> = { unattended: true };
    if (opts.engines)
      swarm.engines = String(opts.engines)
        .split(',')
        .map((e) => e.trim())
        .filter(Boolean);
    if (opts.maxWorkers !== undefined) swarm.maxWorkers = opts.maxWorkers;
    if (opts.maxTurns !== undefined) swarm.maxTurns = opts.maxTurns;
    if (opts.turnTimeout !== undefined) swarm.turnTimeoutMs = Math.round(opts.turnTimeout * 60_000);
    // Unattended: its members run commands (tests, commits) with nobody there to approve them, unless told otherwise.
    const fields = agentFields(opts);
    const permissionMode = fields.permissionMode ?? (fields.sandboxMode ? undefined : 'bypassPermissions');
    const started = await api('/session/start', 'POST', {
      name,
      cwd: path.resolve(opts.cwd),
      ...engine,
      ...fields,
      ...(permissionMode ? { permissionMode } : {}),
      swarm,
      maxBudgetUsd: opts.budget,
    });
    if (started.ok === false) return fail(started);
    if (!opts.json) console.error(`swarm coordinator: ${name}`);
    // The coordinator's first turn, sent while the board is followed: it answers when that turn ends.
    let sendDone = false;
    let firstTurnOk = false;
    const stopFollowing = new AbortController();
    const send = api('/session/send', 'POST', { name, message: task, timeout: 30 * 60_000 }, stopFollowing.signal).then(
      (r) => {
        sendDone = true;
        firstTurnOk = r.ok !== false;
        if (r.ok === false && !stopFollowing.signal.aborted)
          console.error(`The coordinator's first turn failed: ${String(r.error)}`);
        return r;
      },
    );
    const deadline = opts.timeout !== undefined ? Date.now() + opts.timeout * 60_000 : Infinity;
    let since: string | undefined;
    let status: Record<string, unknown> | undefined;
    // The send still open would keep this process alive until the coordinator's turn ends. The turn goes on without it.
    const leave = (): void => {
      stopFollowing.abort();
      process.exitCode = 1;
    };
    const poll = (route: string) => api(route, 'GET', undefined, AbortSignal.timeout(SWARM_LOST_MS));
    let answeredAt = Date.now();
    for (;;) {
      const board = await poll(`/swarm/board?name=${encodeURIComponent(name)}${since ? `&since=${since}` : ''}`);
      for (const p of (board.posts as Array<{ id: string; from: string; to: string[]; body: string }>) ?? []) {
        since = p.id;
        if (!opts.json) console.log(`\n${p.id} ${p.from} → ${p.to.length ? p.to.join(', ') : '(board)'}\n${p.body}`);
      }
      const s = await poll(`/swarm/status?name=${encodeURIComponent(name)}`);
      status = s.swarm as Record<string, unknown> | undefined;
      const state = status?.state as string | undefined;
      if (state && ['done', 'stalled', 'failed', 'budget', 'stopped'].includes(state) && sendDone) break;
      if (status) answeredAt = Date.now();
      if (status?.asleep) {
        // Until its first turn ends, the coordinator may have no conversation to go on with, and has added nobody.
        const underWay = firstTurnOk || ((status.members as unknown[] | undefined) ?? []).length > 1;
        // What a session started again by name does not keep of how this command started it.
        const again = [
          ...(engine.acpAgent ? ['--acp', engine.acpAgent] : []),
          ...(engine.a2aAgent ? ['--a2a', engine.a2aAgent] : []),
          ...(engine.customEngine ? ['--custom', engine.customEngine] : []),
          ...(fields.effort ? ['--effort', fields.effort] : []),
          ...(permissionMode ? ['--permission-mode', permissionMode] : []),
          ...['--max-budget-usd', String(opts.budget)],
        ];
        fail(
          `the swarm is asleep: its coordinator is not running (the server restarted?). ` +
            (underWay
              ? `It goes on when the coordinator is started again: clawo session-start ${name} ${again.join(' ')}`
              : `The coordinator's first turn had not ended: run the same command again`),
        );
        return leave();
      }
      if (Date.now() - answeredAt >= SWARM_LOST_MS) {
        fail(`${String(s.error)}\nStopped following; to see the swarm: clawo swarm status ${name}`);
        return leave();
      }
      if (Date.now() > deadline) {
        console.error(`Stopped following after ${opts.timeout} minutes; the swarm goes on: clawo swarm status ${name}`);
        return leave();
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
    await send;
    if (opts.json) console.log(JSON.stringify(status, null, 2));
    else {
      const ended = status?.state as string;
      console.error(
        `\nswarm ${String(status?.id)} ${ended}${status?.summary ? `: ${String(status.summary)}` : status?.reason ? `: ${String(status.reason)}` : ''}`,
      );
    }
    if (status?.state !== 'done') process.exitCode = 1;
  });

swarmCmd
  .command('status')
  .description("A coordinator's swarm: state, members, turns")
  .argument('<name>', "The coordinator's session")
  .action(async (name: string) => {
    const r = await api(`/swarm/status?name=${encodeURIComponent(name)}`);
    if (r.ok === false) return fail(r);
    console.log(JSON.stringify(r.swarm, null, 2));
  });

swarmCmd
  .command('board')
  .description("A coordinator's swarm board, oldest first")
  .argument('<name>', "The coordinator's session")
  .option('--since <postId>', 'Only the posts after this one (p00012)')
  .option('--json', 'Machine-readable output')
  .action(async (name: string, opts) => {
    const r = await api(
      `/swarm/board?name=${encodeURIComponent(name)}${opts.since ? `&since=${encodeURIComponent(opts.since)}` : ''}`,
    );
    if (r.ok === false) return fail(r);
    const posts = (r.posts as Array<{ id: string; ts: string; from: string; to: string[]; body: string }>) ?? [];
    if (opts.json) console.log(JSON.stringify(posts, null, 2));
    else
      for (const p of posts)
        console.log(`${p.id} ${p.ts} ${p.from} → ${p.to.length ? p.to.join(', ') : '(board)'}\n${p.body}\n`);
  });

addEngineFlags(program.command('goal'), 'Run the goal on')
  .description(
    'Run a goal on one thread (any engine but custom), then have the runtime check it: goal → verify → repair',
  )
  .argument('[objective]', 'What the agent should achieve (or use --objective-file)')
  .option('--objective-file <file>', 'Read the objective from a file')
  .option(
    '-e, --engine <engine>',
    'Who runs the goal: claude | codex | codex-app | agy | grok | cursor | opencode | acp | a2a (codex and codex-app both run a codex app-server thread; default: the configured default engine)',
  )
  .option('-m, --model <model>', "Model (default: the engine's own)")
  .option('--effort <level>', 'Reasoning effort')
  .option('--sandbox <mode>', 'Sandbox: read-only | workspace-write | danger-full-access (Claude Code: not read-only)')
  .option(
    '--claude-account <name>',
    'Claude Code: the account to run under, or auto for the rotation; at a usage limit the goal moves to the next account',
  )
  .option(
    '--launcher <arg>',
    'Run the engine under this command, one argv element per flag, e.g. --launcher ./sandbox.sh --launcher task --launcher "0 1"',
    collect,
    [],
  )
  .option(
    '--thread <id>',
    "Start on this existing thread (a codex thread, a claude session, another engine's conversation id): its goal is replaced, its history kept",
  )
  .option('--token-budget <n>', 'Tokens the goal may spend before it stops as budgetLimited', countArg)
  .option(
    '--native-goal',
    "Run the engine's own goal loop instead of clawo's turn loop: agy, grok, cursor and OpenCode 2 have one (Claude Code and Codex run their own either way)",
  )
  .option(
    '--fallback <engine>',
    'An engine the goal goes on on when it stops on a usage limit, e.g. codex, agy:gemini-4-neon, acp:<preset>; repeatable, tried in order',
    collect,
    [],
  )
  .option('--goal-timeout <minutes>', 'Wall-clock budget for one goal pass (default: none)', numberArg)
  .option('-c, --check <command>', 'Acceptance check the runtime runs after the goal (repeatable)', collect, [])
  .option('--check-timeout <minutes>', 'Timeout for each --check (default 10)', numberArg)
  .option('--contract <file>', 'Acceptance contract JSON file (merged with --check)')
  .option(
    '--pass-env <name>',
    'Let a check see this variable (or NAME_* prefix) when it runs with a minimal environment (repeatable)',
    collect,
    [],
  )
  .option(
    '--check-env <mode>',
    'minimal | inherit: the environment checks run with (default: minimal when an agent worked in a sandbox)',
  )
  .option(
    '--isolate',
    "Work in a git worktree of the repository's HEAD; what the run leaves is saved to a local branch clawo/<runId>, and your checkout is not written",
  )
  .option('--max-budget <usd>', 'Spend cap for the whole run in USD; it fails when reached', budgetArg)
  .option('--max-repairs <n>', 'Times a red verdict sends the goal back to the same thread', countArg, 1)
  .option(
    '--forum',
    "Put the goal on the run's forum: it reads the posts for it and posts its findings and ASKs while it works",
  )
  .option('--cwd <dir>', 'Project directory', process.cwd())
  .option('-w, --wait', 'Follow the run until it ends; exit 1 unless it completes')
  .option('--json', 'Machine-readable output')
  .action(async (objectiveArg: string | undefined, opts) => {
    const { goalWorkflow } = await import('../src/kernel/templates/index.js');
    const { GOAL_OBJECTIVE_MAX_CHARS } = await import('../src/kernel/nodes/goal.js');
    let engine: string | undefined;
    let acpAgent: string | undefined;
    let a2aAgent: string | undefined;
    try {
      ({ engine, acpAgent, a2aAgent } = engineFromFlags(opts));
    } catch (err) {
      fail((err as Error).message);
      return;
    }
    // With none given the goal carries no engine, and the server gives it the
    // configured default when the run starts (refused there if no goal runs on it).
    if (engine === 'codex-app') engine = 'codex';
    const goalEngines = ['claude', 'codex', 'agy', 'grok', 'opencode', 'cursor', 'acp', 'a2a'];
    if (engine !== undefined && !goalEngines.includes(engine)) {
      console.error(`Error: a goal runs on ${goalEngines.join(', ')}, not ${engine}`);
      process.exitCode = 1;
      return;
    }
    const objective = opts.objectiveFile ? fs.readFileSync(opts.objectiveFile, 'utf-8').trim() : objectiveArg?.trim();
    if (!objective) {
      console.error('Error: give an objective, or --objective-file');
      process.exitCode = 1;
      return;
    }
    if ([...objective].length > GOAL_OBJECTIVE_MAX_CHARS) {
      console.error(
        `Error: the objective is ${[...objective].length} characters; a goal accepts at most ${GOAL_OBJECTIVE_MAX_CHARS}. ` +
          'Put the full brief in a file in the working directory and name that file in the objective.',
      );
      process.exitCode = 1;
      return;
    }
    const minutes = (v: number | undefined) => (v !== undefined ? Math.max(1, v) * 60_000 : undefined);
    const cwd = path.resolve(opts.cwd);
    const contract = buildContract(opts.check, opts.contract, minutes(opts.checkTimeout), opts);
    const spec = goalWorkflow({
      task: objective,
      cwd,
      contract: contract as never,
      engine: engine as GoalArgs['engine'],
      ...(acpAgent ? { acpAgent } : {}),
      ...(a2aAgent ? { a2aAgent } : {}),
      model: opts.model,
      effort: opts.effort,
      sandboxMode: opts.sandbox,
      ...(opts.claudeAccount ? { claudeAccount: opts.claudeAccount } : {}),
      launcher: opts.launcher.length ? opts.launcher : undefined,
      threadId: opts.thread,
      tokenBudget: opts.tokenBudget,
      ...(opts.nativeGoal ? { nativeGoal: true } : {}),
      ...(opts.fallback.length ? { fallbackEngines: opts.fallback as string[] } : {}),
      goalTimeoutMs: minutes(opts.goalTimeout),
      maxRepairs: opts.maxRepairs,
      ...(opts.isolate ? { isolation: 'worktree' as const } : {}),
      ...(opts.maxBudget !== undefined ? { maxBudgetUsd: opts.maxBudget } : {}),
    });
    await startWorkflow(opts.forum ? { ...spec, forum: true } : spec, cwd, contract, opts);
  });

program
  .command('tool')
  .description(
    'Call any plugin tool on the server by name, with its parameters as JSON — every tool, including those with no command of their own (ultrareview_start, council_start, session_handoff, autoloop_start, codex_steer, …)',
  )
  .argument('[name]', 'The tool, e.g. ultrareview_start; omit to list them')
  .argument('[params]', 'Its parameters as a JSON object (see skills/references/tools.md)')
  .option('--file <file>', 'Read the parameters from a JSON file')
  .option('--json', 'Print the raw reply')
  .action(async (name: string | undefined, params: string | undefined, opts) => {
    if (!name) {
      const r = await api('/tool');
      if (r.ok === false) return void fail(r);
      if (opts.json) return void console.log(JSON.stringify(r));
      for (const t of (r.tools as Array<{ name: string; description?: string }>) ?? []) {
        console.log(`${t.name.padEnd(28)} ${(t.description ?? '').split('. ')[0].slice(0, 110)}`);
      }
      return;
    }
    let body: unknown = {};
    try {
      const text = opts.file ? fs.readFileSync(opts.file, 'utf-8') : params;
      body = text?.trim() ? JSON.parse(text) : {};
    } catch (err) {
      fail(`the parameters are not JSON: ${(err as Error).message}`);
      return;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      fail('the parameters must be a JSON object');
      return;
    }
    const r = await api(`/tool/${encodeURIComponent(name)}`, 'POST', body);
    if (r.ok === false) return void fail(r);
    console.log(JSON.stringify(opts.json ? r : r.result, null, opts.json ? 0 : 2));
    // A tool that reports a failure in its own result fails the command too.
    const result = r.result as { ok?: unknown } | undefined;
    if (result && typeof result === 'object' && result.ok === false) process.exitCode = 1;
  });

// An action that throws (an unreadable --message-file, a contract that is not
// JSON) is reported like any other failure, not as a stack trace.
// ─── forum ──────────────────────────────────────────────────────────────────
// The run forum (kernel/forum.ts). An agent on a run with a forum is given this
// command, with --dir and --as filled in, in its brief; it reads and writes the
// forum's files directly, so it works without the server and from any engine
// that can run a shell command. `show` and `metrics` are for whoever reads the
// run afterwards, from the run directory.

program
  .command('forum')
  .description('Post to and read a workflow run forum (agents), or show one and its metrics')
  .argument('<action>', 'post | list | read | show | metrics')
  .argument('[id]', 'Post id for `read`; run id (or fm-… forum id) for `show` and `metrics`')
  .option('--dir <dir>', 'The forum spool (given to each agent in its brief)')
  .option('--as <name>', 'Your name on the forum')
  .option('--title <title>', 'Post title, starting with a tag: WIN, FAIL, ASK, FIX, DONE or INFO')
  .option('--body <text>', 'Post body')
  .option('--body-file <file>', 'Read the body from a file')
  .option('--re <ids...>', 'Ids of the posts this one answers')
  .option('--json', 'Raw JSON output (show, metrics)')
  .action(async (action: string, id: string | undefined, opts) => {
    const forum = await import('../src/kernel/forum.js');
    try {
      if (action === 'show' || action === 'metrics') {
        if (!id) return usage(`a run id is required for \`forum ${action}\``);
        if (action === 'metrics') return console.log(JSON.stringify(forum.forumMetrics(id), null, 2));
        const { posts, events } = forum.forumSnapshot(id);
        if (opts.json) return console.log(JSON.stringify({ posts, events }, null, 2));
        if (posts.length === 0) return console.log('No posts.');
        // A reserved name the forum's ledger does not vouch for is shown as unverified.
        return console.log(posts.map((p) => forum.formatPost(p, forum.authorLabel(id, p))).join('\n\n────────\n\n'));
      }
      if (!opts.dir || !opts.as) return usage('--dir and --as are required (they are in your forum brief)');
      if (forum.isReservedForumName(opts.as))
        return fail(`--as ${opts.as}: that name is reserved for the orchestrator`);
      // What a push would have carried, for an engine that takes nothing mid-turn:
      // shown ahead of whatever the agent asked for, once.
      if (action === 'post' || action === 'list' || action === 'read') {
        const inbox = forum.forumInbox(opts.dir, opts.as, action === 'read' ? id : undefined);
        if (inbox) process.stdout.write(inbox);
      }
      if (action === 'post') {
        if (!opts.title) return usage('--title is required');
        const body = opts.bodyFile ? fs.readFileSync(path.resolve(opts.bodyFile), 'utf8') : opts.body;
        const post = forum.forumPost(opts.dir, opts.as, {
          title: opts.title,
          body,
          re: opts.re,
          cwd: process.cwd(),
        });
        console.log(`posted ${post.id}${post.to.length ? ` to ${post.to.map((n) => `@${n}`).join(' ')}` : ''}`);
        // What the poster should know before it waits on an answer.
        for (const note of forum.forumPostNotes(opts.dir, post)) console.log(`note: ${note}`);
        return;
      }
      if (action === 'list') return console.log(forum.forumList(opts.dir, opts.as));
      if (action === 'read') {
        if (!id) return usage('a post id is required for `forum read`');
        return console.log(forum.forumRead(opts.dir, opts.as, id));
      }
      return usage(`unknown forum action '${action}'`);
    } catch (err) {
      return fail((err as Error).message);
    }
  });

// ─── Messages between agents (the standing forum) ────────────────────────────

const msg = program
  .command('msg')
  .description(
    'Messages between agents on the standing forum: run by an agent — a clawo session, or Claude Code, Codex, Antigravity or Grok in a tmux pane',
  );

/**
 * Who runs this `clawo msg` command. `scriptAs`: the `--as` label of `msg send`, used only when no
 * agent runs it (a monitor, a cron job); an agent is always itself.
 */
async function msgCaller(scriptAs?: string) {
  const { resolveCaller, scriptCaller } = await import('../src/messaging/cli.js');
  let caller: Awaited<ReturnType<typeof resolveCaller>>;
  try {
    caller = await resolveCaller();
    if (caller && scriptAs)
      process.stderr.write(`clawo msg: --as ${scriptAs} is for scripts; you are ${caller.name}\n`);
    if (!caller && scriptAs) return scriptCaller(scriptAs);
  } catch (err) {
    fail((err as Error).message);
    process.exit(1);
  }
  if (!caller) {
    fail(
      'clawo msg is run by an agent: a clawo session, or Claude Code, Codex, Antigravity or Grok in a tmux pane. A script sends with `clawo msg send --as <its name> <to> <text>`; an orchestrator uses session_send_to or team_send.',
    );
    process.exit(1);
  }
  // What waits for a terminal agent is shown first, once: its pull, whatever else reaches it.
  const waiting = await caller!.takeWaiting();
  if (waiting) process.stdout.write(`${waiting}\n\n`);
  return caller!;
}

async function messageText(parts: string[]): Promise<string> {
  if (parts.length === 1 && parts[0] === '-') {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  }
  return parts.join(' ');
}

/** The recipients that refused a message (a peer's member whose peer said no), and why. */
function refusedText(refused: Array<{ to: string; reason: string }> | undefined): string {
  return (refused ?? []).map((x) => `; not delivered to ${x.to}: ${x.reason}`).join('');
}

msg
  .command('send')
  .description(
    'Send a message: the last argument is the text ("-" reads it from stdin), the ones before it who it is for',
  )
  .argument('<to-and-text...>', 'recipients, then the text')
  .option('--summary <text>', 'A one-line summary')
  .option('--re <id>', 'The message this answers (pNNNNN; repeatable, or comma-separated)', postIdArg)
  .option(
    '--as <name>',
    "A script's name, when no agent runs the command (a monitor, a cron job): its message is marked as a script's and takes no answer. An agent is always itself",
  )
  .option('--json', 'JSON output')
  .action(async (args: string[], opts) => {
    if (args.length < 2) return usage('clawo msg send <name...> <text>');
    if (opts.re && POST_ID.test(args[args.length - 1]))
      return usage(
        `the text would be '${args[args.length - 1]}': each message answered takes its own --re, and the text comes last`,
      );
    const text = await messageText(args.slice(-1));
    if (!text.trim()) return usage('the message is empty');
    const caller = await msgCaller(opts.as);
    try {
      const r = await caller.send({ to: args.slice(0, -1), text, summary: opts.summary, re: opts.re });
      if (opts.json) return console.log(JSON.stringify(r));
      console.log(
        `sent ${r.id}${r.delivered.length ? `; handed to ${r.delivered.join(', ')}` : ''}${r.queued.length ? `; waits for ${r.queued.join(', ')} (handed over as soon as they can take it)` : ''}${refusedText(r.refused)}`,
      );
    } catch (err) {
      fail((err as Error).message);
    }
  });

msg
  .command('reply')
  .description('Answer a message you received')
  .argument('<id>', 'The message (pNNNNN)')
  .argument('<text...>', 'The answer ("-" reads it from stdin)')
  .option('--json', 'JSON output')
  .action(async (id: string, parts: string[], opts) => {
    const text = await messageText(parts);
    if (!text.trim()) return usage('the answer is empty');
    const caller = await msgCaller();
    try {
      const r = await caller.reply(id, text);
      if (opts.json) return console.log(JSON.stringify(r));
      console.log(
        `sent ${r.id}${r.queued.length ? `; waits for ${r.queued.join(', ')}` : ''}${refusedText(r.refused)}`,
      );
    } catch (err) {
      fail((err as Error).message);
    }
  });

msg
  .command('inbox')
  .description('The messages sent to you: those not handed to you yet, or --all')
  .option('--all', 'Every message, handed or not')
  .option('--json', 'JSON output')
  .action(async (opts) => {
    const caller = await msgCaller();
    const list = await caller.inbox(!!opts.all);
    if (opts.json) return console.log(JSON.stringify(list, null, 2));
    if (!list.length) return console.log(opts.all ? 'No messages.' : 'Nothing new.');
    for (const m of list) {
      console.log(
        `${m.id} ${m.from}${m.kind !== 'message' ? ` (${m.kind})` : ''}: ${m.summary ?? m.text.split('\n')[0].slice(0, 100)}`,
      );
    }
  });

msg
  .command('read')
  .description('One message in full')
  .argument('<id>', 'The message (pNNNNN)')
  .option('--json', 'JSON output')
  .action(async (id: string, opts) => {
    const caller = await msgCaller();
    try {
      const m = await caller.read(id);
      if (opts.json) return console.log(JSON.stringify(m, null, 2));
      const { formatMessage } = await import('../src/messaging/cli.js');
      console.log(formatMessage(m));
    } catch (err) {
      fail((err as Error).message);
    }
  });

msg
  .command('who')
  .description('Who is on the standing forum: kind, engine or agent, idle or busy, messages waiting')
  .option('--json', 'JSON output')
  .action(async (opts) => {
    const caller = await msgCaller();
    const members = await caller.who();
    if (opts.json) return console.log(JSON.stringify({ you: caller.name, members }, null, 2));
    console.log(`You are ${caller.name}.`);
    for (const m of members.filter((x) => x.state !== 'absent' || x.pending > 0)) {
      const what =
        m.kind === 'tty'
          ? `${m.agent ?? 'agent'} in ${m.where ?? 'a terminal'}`
          : m.kind === 'peer'
            ? `an agent of ${m.peer}, over the network`
            : m.kind === 'remote'
              ? m.peer
                ? `an agent of ${m.peer}, over the network`
                : 'remote agent'
              : `${m.engine ?? 'session'}${m.local ? '' : ''}`;
      console.log(`- ${m.name}: ${what}, ${m.state}${m.pending ? `, ${m.pending} waiting` : ''}`);
    }
  });

msg
  .command('deliver')
  .description(
    'Deliver to terminal agents until nothing has waited for them for a while (started by clawo msg when no clawo process does)',
  )
  .option('--idle <seconds>', 'Stop after this long with nothing waiting', numberArg, 300)
  .action(async (opts) => {
    const { runDeliverer } = await import('../src/messaging/cli.js');
    await runDeliverer({ idleMs: opts.idle * 1000 });
  });

// ─── Peers: agents of other people (src/messaging/peers.ts) ──────────────────

const peer = program
  .command('peer')
  .description(
    "Link this clawo with another person's, so the agents on both standing forums message each other over the network, each owner deciding what the other may reach",
  );

/** `a,b` or `*`: the members a peer may reach. */
function publishList(text: string | undefined): string[] | '*' | undefined {
  if (text === undefined) return undefined;
  if (text.trim() === '*') return '*';
  return text
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

/** This machine's Tailscale IPv4 address, if Tailscale runs here. */
async function tailscaleIp(): Promise<string | undefined> {
  const { execFile } = await import('node:child_process');
  return new Promise((resolve) => {
    execFile('tailscale', ['ip', '-4'], { timeout: 3000 }, (err, stdout) => {
      const ip = err ? '' : String(stdout).trim().split('\n')[0];
      resolve(/^\d+\.\d+\.\d+\.\d+$/.test(ip) ? ip : undefined);
    });
  });
}

/** What `peer list` and `peer show` print of an inbound link: everything but its token's hash. */
function inboundView(link: import('../src/messaging/peers.js').InboundLink, state: string) {
  const view: Partial<typeof link> & { state: string } = { ...link, state };
  delete view.tokenHash;
  return view as Omit<typeof link, 'tokenHash'> & { state: string };
}

/** A token on stdin: the first line, read from a pipe or typed. */
async function tokenFromStdin(): Promise<string> {
  if (process.stdin.isTTY) process.stderr.write('Token: ');
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) {
    chunks.push(c as Buffer);
    if (process.stdin.isTTY && Buffer.concat(chunks).includes(10)) break;
  }
  return Buffer.concat(chunks).toString('utf8').split('\n')[0].trim();
}

peer
  .command('invite')
  .description(
    'Let a peer reach this clawo: a token for it (shown once; a new invite replaces the old token), the members it may reach, and the command it runs',
  )
  .argument('<name>', 'What this clawo calls the peer: lowercase letters, digits and dashes, at most 32')
  .option('--publish <members>', "The members it may reach: a,b or '*' (none by default)")
  .option('--wake', 'Its messages may start a turn of an idle member (the default)')
  .option('--no-wake', 'Its messages never start a turn of an idle member; they wait for the next one')
  .option('--rate <n>', 'Messages an hour it may send (default 30)')
  .option('--max-bytes <n>', 'The largest message it may send, in bytes (default 16384)')
  .option('--expires <duration>', "The token stops working after this long (30d, 12h), or 'never' (the default)")
  .option(
    '--url <url>',
    "This clawo's door as the peer reaches it (default: this machine's Tailscale address, if Tailscale runs here)",
  )
  .option('--port <port>', 'The port clawo serve listens on, for the default URL', portArg, 18796)
  .option('--as <name>', 'What the peer should call this clawo, in the command it is given (default: this host name)')
  .option('--json', 'JSON output')
  .action(async (name: string, opts) => {
    const { peerStore, parseDuration, checkTransport } = await import('../src/messaging/peers.js');
    try {
      let url: string = opts.url;
      if (url) checkTransport(url);
      else {
        const ip = await tailscaleIp();
        if (!ip) {
          return usage(
            "no Tailscale address found on this machine: give this clawo's door as the peer reaches it with --url (https://…/a2a/forums/agents)",
          );
        }
        url = `http://${ip}:${opts.port}/a2a/forums/agents`;
      }
      const count = (flag: string, v: string | undefined): number | undefined => {
        if (v === undefined) return undefined;
        if (!/^\d+$/.test(v.trim()) || Number(v) <= 0)
          throw new Error(`${flag} takes a whole number above 0, not ${v}`);
        return Number(v);
      };
      // What this invite does not say, a rotated token keeps.
      const { token, link } = peerStore().invite(name, {
        publish: publishList(opts.publish),
        canWake: opts.wake,
        ratePerHour: count('--rate', opts.rate),
        maxBytes: count('--max-bytes', opts.maxBytes),
        ...(opts.expires ? { expiresInMs: opts.expires.trim() === 'never' ? null : parseDuration(opts.expires) } : {}),
      });
      const os = await import('node:os');
      const me =
        opts.as ??
        (os
          .hostname()
          .split('.')[0]
          .toLowerCase()
          .replace(/[^a-z0-9-]/g, '-')
          .replace(/^-+/, '')
          .slice(0, 32) ||
          'peer');
      if (opts.json) return console.log(JSON.stringify({ name, url, token, link }, null, 2));
      const published = link.publish === '*' ? 'every member' : link.publish.join(', ') || 'nobody yet';
      console.log(`Invited ${name}. It may reach: ${published}.`);
      console.log(
        `Its messages ${link.canWake ? 'may' : 'never'} start a turn of an idle member; at most ${link.ratePerHour} an hour, ${link.maxBytes} bytes each; the token ${link.expiresAt ? `expires ${link.expiresAt}` : 'does not expire'}.`,
      );
      console.log('Give it these over a channel you trust. The token is shown only now.\n');
      console.log(`  URL:   ${url}`);
      console.log(`  Token: ${token}\n`);
      console.log(`${name} runs (and pastes the token when asked, which keeps it out of shell history):\n`);
      console.log(`  clawo peer add ${me} ${url} --token -\n`);
      if (!link.publish.length) console.log(`Nothing is published yet: clawo peer publish ${name} <member,...>`);
    } catch (err) {
      fail((err as Error).message);
    }
  });

peer
  .command('add')
  .description("Reach a peer: its door's URL and the token it gave; its card is read to check both")
  .argument('<name>', 'What this clawo calls the peer')
  .argument('<url>', "The peer's door, as its invite printed it")
  .option('--token-file <file>', 'Read the token from this file')
  .option('--token-env <var>', 'Read the token from this environment variable, on every send')
  .option('--token <value>', "'-': read the token from stdin")
  .action(async (name: string, url: string, opts) => {
    const { peerStore, connectPeer, publishedMembers, checkTransport } = await import('../src/messaging/peers.js');
    const fs = await import('node:fs');
    try {
      checkTransport(url);
      if (opts.token !== undefined && opts.token !== '-') {
        return usage('--token takes only "-" (stdin): a token on the command line is kept in shell history');
      }
      const value = opts.tokenFile
        ? fs.readFileSync(opts.tokenFile, 'utf8').trim()
        : opts.token === '-'
          ? await tokenFromStdin()
          : undefined;
      const fromEnv = opts.tokenEnv ? process.env[opts.tokenEnv] : undefined;
      const token = value ?? fromEnv;
      if (!token) return usage('give the token: --token-file <file>, --token-env <var> or --token -');
      const client = await connectPeer(name, url, token);
      const members = publishedMembers(client);
      peerStore().add(name, url, value !== undefined ? { value } : { env: opts.tokenEnv });
      console.log(`Added ${name}. It publishes to this clawo: ${members.join(', ') || 'nobody yet'}.`);
      if (members.length)
        console.log(`An agent here writes to one as ${name}.<member>, e.g. clawo msg send ${name}.${members[0]} "…"`);
    } catch (err) {
      const { peerFailure } = await import('../src/messaging/peers.js');
      fail(`${name} could not be reached: ${peerFailure(name, '', err)}`);
    }
  });

peer
  .command('list')
  .description('The peers: what each may reach here, and where each is reached and whether it answers now')
  .option('--json', 'JSON output')
  .action(async (opts) => {
    const { peerStore, linkState, connectPeer, peerFailure } = await import('../src/messaging/peers.js');
    const store = peerStore();
    let list;
    try {
      list = store.list();
    } catch (err) {
      return fail((err as Error).message);
    }
    // Each peer this clawo reaches, asked for its card now.
    const reach = new Map<string, { reachable: boolean; error?: string }>();
    await Promise.all(
      list
        .filter((p) => p.outbound)
        .map(async (p) => {
          try {
            const token = store.outboundToken(p.name);
            if (!token) throw new Error(`the token for ${p.name} cannot be read`);
            await connectPeer(p.name, p.outbound!.url, token);
            reach.set(p.name, { reachable: true });
          } catch (err) {
            reach.set(p.name, { reachable: false, error: peerFailure(p.name, '', err) });
          }
        }),
    );
    if (opts.json) {
      return console.log(
        JSON.stringify(
          list.map((p) => ({
            name: p.name,
            ...(p.inbound ? { inbound: inboundView(p.inbound, linkState(p.inbound)) } : {}),
            ...(p.outbound
              ? { outbound: { url: p.outbound.url, addedAt: p.outbound.addedAt, ...reach.get(p.name) } }
              : {}),
          })),
          null,
          2,
        ),
      );
    }
    if (!list.length) return console.log('No peers. clawo peer invite <name> lets one in; clawo peer add reaches one.');
    for (const p of list) {
      const inbound = p.inbound
        ? `may reach ${p.inbound.publish === '*' ? 'everyone' : p.inbound.publish.join(', ') || 'nobody'} (${linkState(p.inbound)}${p.inbound.canWake ? '' : ', no wake'})`
        : 'not invited';
      const r = reach.get(p.name);
      const outbound = p.outbound
        ? `reached at ${p.outbound.url} (${r?.reachable ? 'answers' : `unreachable: ${r?.error ?? 'unknown'}`})`
        : 'not added';
      console.log(`- ${p.name}: ${inbound}; ${outbound}`);
    }
  });

peer
  .command('show')
  .description('One peer in full (never its tokens)')
  .argument('<name>')
  .option('--json', 'JSON output')
  .action(async (name: string, opts) => {
    const { peerStore, linkState } = await import('../src/messaging/peers.js');
    let p;
    try {
      p = peerStore().get(name);
    } catch (err) {
      return fail((err as Error).message);
    }
    if (!p) return fail(`no peer ${name}`);
    const view = {
      name: p.name,
      ...(p.inbound ? { inbound: inboundView(p.inbound, linkState(p.inbound)) } : {}),
      ...(p.outbound
        ? {
            outbound: {
              url: p.outbound.url,
              token: p.outbound.tokenFile ? 'in an owner-only file' : `from $${p.outbound.tokenEnv}`,
              addedAt: p.outbound.addedAt,
            },
          }
        : {}),
      conversations: Object.keys(p.contexts ?? {}).length,
    };
    if (opts.json) return console.log(JSON.stringify(view, null, 2));
    console.log(p.name);
    if (view.inbound) {
      const i = view.inbound;
      console.log(
        `  inbound: ${i.state}; may reach ${i.publish === '*' ? 'every member' : i.publish.join(', ') || 'nobody'}; ${i.canWake ? 'may' : 'never'} start a turn of an idle member; ${i.ratePerHour} messages an hour, ${i.maxBytes} bytes each; invited ${i.createdAt}${i.expiresAt ? `, expires ${i.expiresAt}` : ''}${i.revokedAt ? `, revoked ${i.revokedAt}` : ''}`,
      );
    } else console.log('  inbound: not invited');
    if (view.outbound) {
      console.log(`  outbound: ${view.outbound.url} (token ${view.outbound.token}), added ${view.outbound.addedAt}`);
    } else console.log('  outbound: not added');
    console.log(`  conversations: ${view.conversations}`);
  });

peer
  .command('publish')
  .description("Set the members a peer may reach: a,b or '*' ('' for none)")
  .argument('<name>')
  .argument('<members>')
  .action(async (name: string, members: string) => {
    const { peerStore } = await import('../src/messaging/peers.js');
    try {
      const list = publishList(members)!;
      peerStore().publish(name, list);
      console.log(`${name} may reach: ${list === '*' ? 'every member' : list.join(', ') || 'nobody'}.`);
    } catch (err) {
      fail((err as Error).message);
    }
  });

peer
  .command('revoke')
  .description("Close a peer's token at once; its record stays (invite again for a new token)")
  .argument('<name>')
  .action(async (name: string) => {
    const { peerStore } = await import('../src/messaging/peers.js');
    try {
      peerStore().revoke(name);
      console.log(`${name}'s token no longer opens this clawo.`);
    } catch (err) {
      fail((err as Error).message);
    }
  });

peer
  .command('remove')
  .description('Forget a peer: both links, and the token this clawo kept for it')
  .argument('<name>')
  .action(async (name: string) => {
    const { peerStore } = await import('../src/messaging/peers.js');
    try {
      peerStore().remove(name);
      console.log(`Removed ${name}.`);
    } catch (err) {
      fail((err as Error).message);
    }
  });

peer
  .command('log')
  .description("The messages to and from a peer's agents on the standing forum, newest last")
  .argument('<name>')
  .option('--limit <n>', 'How many', countArg, 20)
  .option('--json', 'JSON output')
  .action(async (name: string, opts) => {
    const { standingForumId } = await import('../src/messaging/standing.js');
    const { viewOf } = await import('../src/kernel/forum/store.js');
    const { kindOf, textOf } = await import('../src/messaging/standing.js');
    const prefix = `${name}.`;
    const posts = viewOf(standingForumId())
      .posts.filter(
        (p) => p.data?.peer === name || p.from.startsWith(prefix) || (p.direct ?? []).some((d) => d.startsWith(prefix)),
      )
      .slice(-Math.max(1, opts.limit || 20));
    if (opts.json) return console.log(JSON.stringify(posts, null, 2));
    if (!posts.length) return console.log(`No messages with ${name}.`);
    for (const p of posts) {
      const line = textOf(p).split('\n')[0].slice(0, 100);
      console.log(`${p.id} ${p.ts} ${p.from} → ${(p.direct ?? []).join(', ')} (${kindOf(p)}): ${line}`);
    }
  });

program
  .command('tty')
  .description(
    'Type into an interactive agent in a tmux pane, by the same rules as message delivery: only into an empty box nobody is typing in',
  )
  .argument('<action>', 'type | state')
  .requiredOption('--pane <target>', 'A tmux target: pane (%12), window, session, or session:window')
  .argument('[text...]', 'What to type (type); a command such as /compact is typed as one')
  .option('--wait <seconds>', 'How long to wait for the box to be free', numberArg, 30)
  .action(async (action: string, words: string[], opts) => {
    const tty = await import('../src/messaging/tty.js');
    const info = await tty.paneInfo(opts.pane);
    if (!info) return fail(`no tmux pane ${opts.pane}`);
    if (action === 'state') {
      const box = await tty.boxState(info.pane);
      const quiet = await tty.keysQuiet(info.pane);
      return console.log(JSON.stringify({ pane: info.pane, box, quiet }));
    }
    if (action !== 'type') return usage('clawo tty type | state --pane <target>');
    const text = words.join(' ');
    if (!text.trim()) return usage('nothing to type');
    const deadline = Date.now() + opts.wait * 1000;
    for (;;) {
      if ((await tty.boxState(info.pane)) === 'empty' && (await tty.keysQuiet(info.pane))) break;
      if (Date.now() > deadline) return fail(`the box of ${info.pane} was not free for ${opts.wait}s; nothing typed`);
      await new Promise((r) => setTimeout(r, 1000));
    }
    const r = await tty.typeText(info.pane, text);
    if (r !== 'sent') return fail(`typing into ${info.pane}: ${r}`);
    console.log(`typed into ${info.pane}`);
  });

program
  .command('hook')
  .description("clawo's engine hook (run by the clawo-hook shim; the engine's payload on stdin)")
  .argument('<engine>', 'agy | codex | grok')
  .argument('<event>', 'pre | stop (agy); prompt | post | stop (codex | grok)')
  .action(async (engine: string, event: string) => {
    const { hookCommand } = await import('../src/messaging/cli.js');
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    const out =
      (engine === 'agy' || engine === 'codex' || engine === 'grok') && ['pre', 'stop', 'prompt', 'post'].includes(event)
        ? await hookCommand(engine, event as 'pre' | 'stop' | 'prompt' | 'post', Buffer.concat(chunks).toString('utf8'))
        : '{}';
    process.stdout.write(`${out}\n`);
  });

program
  .command('hooks')
  .description("Install clawo's engine hooks for agy, Codex and Grok, so agents get messages without anything typed")
  .argument('<action>', 'install | uninstall | status')
  .action(async (action: string) => {
    const hooks = await import('../src/messaging/hooks.js');
    try {
      if (action === 'install') {
        const r = await hooks.installHooks();
        console.log(`shim: ${r.shim}`);
        console.log(`agy: ${r.agy} (PreInvocation, Stop)`);
        console.log(
          `codex: ${r.codex} (UserPromptSubmit, PostToolUse, Stop)${r.trusted.length ? `; trusted: ${r.trusted.join(', ')}` : ''}`,
        );
        console.log(`grok: ${r.grok} (UserPromptSubmit, PostToolUse, Stop)`);
        console.log(`the files as they were: ${r.backup}`);
        console.log('An agy, Codex or Grok already running takes the hooks when it starts again.');
        return;
      }
      if (action === 'uninstall') {
        const r = hooks.uninstallHooks();
        return console.log(`removed clawo's hooks; the files as they were: ${r.backup}`);
      }
      if (action === 'status') {
        const st = hooks.hooksStatus();
        console.log(
          `shim: ${st.shim ? 'installed' : 'missing'}${st.idleMs !== undefined ? ` (${st.idleMs.toFixed(1)} ms with nothing to do)` : ''}`,
        );
        console.log(`agy: ${st.agy ? 'registered' : 'not registered'}`);
        console.log(`codex: ${st.codex ? 'registered' : 'not registered'}`);
        return console.log(`grok: ${st.grok ? 'registered' : 'not registered'}`);
      }
      return usage('clawo hooks install | uninstall | status');
    } catch (err) {
      fail((err as Error).message);
    }
  });

program.parseAsync().catch((e: unknown) => fail(e instanceof Error ? e.message : e));
