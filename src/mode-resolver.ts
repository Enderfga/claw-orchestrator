/**
 * The route a mode takes (`src/modes.ts`): the session's own engine's native
 * feature, another engine's native feature run in a child session (`source`),
 * or clawo's own version on the workflow kernel.
 *
 * `auto` decides in this order:
 *
 *  1. The caller gave `engines`: clawo's route, whose agents run on them.
 *  2. The session's engine has the verb natively, measured (`verified`), and,
 *     in a read-only session, fit to run read-only (`readOnlyOk`): native.
 *  3. The defaults file names a route for the verb (`modes.<verb>.route`): that one.
 *  4. The verb has a source engine (`AUTO_SOURCE`: boost and teamwork on agy,
 *     workflow on Claude Code, deep-research on grok's ACP route) whose entry is
 *     verified, which the session may delegate to, and whose quota is not used
 *     up: a child on that engine. A read-only session takes it only where the
 *     entry runs read-only, since the child is held to reading as it is.
 *  5. Otherwise clawo's route, where clawo has a version of the mode.
 *
 * For a session with a spend cap over it, steps 2 and 4 pass over an entry whose
 * agents' spend is seen only when it reports back (`spendAtEnd`, grok's ACP
 * runs): a cap could not stop it mid-way, and clawo's route is held live.
 *
 * `goal` keeps its own meaning: clawo's goal loop unless `route: 'native'`,
 * which is the engine's own loop (`nativeGoal`). A writing mode asked to land on
 * a branch of its own (`worktree`) takes clawo's route, the one that can; a mode
 * that only reads, or one in a session that only reads, has nothing to land and
 * ignores it. A declarative WorkflowSpec given as `workflow` runs on clawo's
 * route, the one that takes it. A mode clawo has no version of (`clawoRefusal`)
 * is refused when no other route takes it, rather than sent to clawo's route,
 * which cannot run it.
 *
 * A session whose engine works in a worktree it made for itself takes the native
 * route only: a child and a run work in the session's directory, the checkout
 * the worktree keeps its edits off.
 *
 * Nothing here runs anything; `mode-runner.ts` takes the decision.
 */

import { delegateTarget, engineAllowed } from './delegation.js';
import type { FallbackTarget } from './failover.js';
import { TOOL_LIST_ENGINES } from './kernel/limits.js';
import { MODE_TEMPLATES } from './kernel/templates/modes.js';
import {
  modeLandsOnBranch,
  type ModeOptions,
  type ModeRouteDecision,
  type ModeVerb,
  type NativeModeEntry,
  type NativeModes,
} from './modes.js';
import { CLAUDE_NATIVE_MODES } from './persistent-session.js';
import { CODEX_NATIVE_MODES } from './persistent-codex-session.js';
import { CODEX_APP_NATIVE_MODES } from './persistent-codex-app-session.js';
import { AGY_NATIVE_MODES } from './persistent-agy-session.js';
import { GROK_NATIVE_MODES } from './persistent-grok-session.js';
import { CURSOR_NATIVE_MODES } from './persistent-cursor-session.js';
import { OPENCODE_NATIVE_MODES } from './persistent-opencode-session.js';
import { GROK_ACP_NATIVE_MODES } from './grok-acp-extension.js';
import { QODER_ACP_NATIVE_MODES } from './qoder-acp-extension.js';
import { CODEBUDDY_ACP_NATIVE_MODES } from './codebuddy-acp-extension.js';
import { TRAECLI_ACP_NATIVE_MODES } from './traecli-acp-extension.js';

/** The engine `auto` calls for a verb the session's own engine lacks natively. */
export const AUTO_SOURCE: Readonly<Partial<Record<ModeVerb, string>>> = {
  boost: 'agy',
  teamwork: 'agy',
  workflow: 'claude',
  'deep-research': 'acp:grok',
};

/**
 * What each engine a mode can be sent to runs natively, as its wrapper declares
 * it: by engine, and an ACP agent by its preset (`acp:grok`). Cursor's is its
 * own build's, and OpenCode's OpenCode 2's: a child on another build refuses a
 * command it lacks against its listing before anything runs.
 */
export const SOURCE_NATIVE_MODES: Readonly<Record<string, NativeModes>> = {
  claude: CLAUDE_NATIVE_MODES,
  codex: CODEX_NATIVE_MODES,
  'codex-app': CODEX_APP_NATIVE_MODES,
  agy: AGY_NATIVE_MODES,
  grok: GROK_NATIVE_MODES,
  cursor: CURSOR_NATIVE_MODES,
  opencode: OPENCODE_NATIVE_MODES,
  'acp:grok': GROK_ACP_NATIVE_MODES,
  'acp:qoder': QODER_ACP_NATIVE_MODES,
  'acp:codebuddy': CODEBUDDY_ACP_NATIVE_MODES,
  'acp:traecli': TRAECLI_ACP_NATIVE_MODES,
};

/** The defaults file's `modes` key: a route, and clawo's engines, per verb. */
export type ModeDefaults = Partial<Record<ModeVerb, { route?: string; engines?: string[] }>>;

export interface ModeRouteContext {
  /** The session's engine: `claude`, `agy`, …; an ACP session as `acp:<preset>` when it runs a preset. */
  engine: string;
  /** What the session's engine runs natively (`ISession.nativeModes`). */
  nativeModes?: NativeModes;
  /** The session only reads: a native entry must be `readOnlyOk`, and a child is held to reading. */
  readOnly: boolean;
  /** The engines the session may hand work to (`delegation.engines`); every engine when absent. */
  allowedEngines?: string[];
  /** The defaults file's `modes`. */
  defaults?: ModeDefaults;
  /** True for an engine whose quota is used up: `auto` does not call it. */
  quotaExhausted?: (engine: string) => boolean;
  /**
   * The session denies tools on an engine that holds it to that: `auto` calls no engine that
   * cannot be held to it (`TOOL_LIST_ENGINES`), where its agent would be refused.
   */
  deniesTools?: boolean;
  /** The session has a spend cap: `auto` takes no entry whose spend is seen only at its end (`spendAtEnd`). */
  capped?: boolean;
  /** The session's engine works in a worktree it made for itself (`worktree`): no route but the native one. */
  ownWorktree?: boolean;
  /** What the engines a mode can be sent to run natively; `SOURCE_NATIVE_MODES` when absent. */
  sources?: Readonly<Record<string, NativeModes>>;
}

/** A source a route names: `'<engine>[:<model>]'` or `'acp:<preset>'`, read as a delegate target. */
function readTarget(route: string): FallbackTarget {
  try {
    return delegateTarget(route);
  } catch {
    throw new Error(`route must be auto, native, clawo, '<engine>[:<model>]' or 'acp:<preset>', not '${route}'`);
  }
}

/** The key a target's native modes are found under: its engine, an ACP agent by its preset. */
export function sourceKey(target: FallbackTarget): string {
  return target.engine === 'acp' && target.acpAgent ? `acp:${target.acpAgent}` : target.engine;
}

function routeFields(
  entry: NativeModeEntry,
): Pick<ModeRouteDecision, 'command' | 'setting' | 'rpc' | 'levelArg' | 'instruction' | 'effort'> {
  return {
    ...(entry.command ? { command: entry.command } : {}),
    ...(entry.setting ? { setting: entry.setting } : {}),
    ...(entry.rpc ? { rpc: entry.rpc } : {}),
    ...(entry.levelArg ? { levelArg: true } : {}),
    ...(entry.instruction ? { instruction: entry.instruction } : {}),
    ...(entry.effort ? { effort: entry.effort } : {}),
  };
}

function clawo(verb: ModeVerb, engine: string, reason: string): ModeRouteDecision {
  return { kind: 'clawo', engine, template: verb, reason };
}

/** A declarative WorkflowSpec given as `workflow`: clawo's route runs it. */
function declarativeWorkflow(opts: ModeOptions): boolean {
  return opts.verb === 'workflow' && !!opts.workflow && typeof opts.workflow === 'object';
}

/**
 * Why clawo's route cannot run `opts` in a session that only reads when `readOnly`, or undefined
 * when it can: it runs a template of its own (`MODE_TEMPLATES`), a goal, a swarm (whose workers
 * write, so not for a session that only reads), and a declarative WorkflowSpec given as `workflow`.
 */
export function clawoRefusal(opts: ModeOptions, readOnly: boolean): string | undefined {
  const verb = opts.verb;
  if (verb === 'goal' || MODE_TEMPLATES[verb]) return undefined;
  if (verb === 'swarm') return readOnly ? "a swarm's workers write, and the session only reads" : undefined;
  if (verb === 'workflow') {
    if (declarativeWorkflow(opts)) return undefined;
    return typeof opts.workflow === 'string' && opts.workflow.trim()
      ? `the saved workflow '${opts.workflow.trim()}' runs natively; clawo's route takes a declarative WorkflowSpec as workflow`
      : "clawo's route runs a workflow only as a declarative WorkflowSpec given as workflow";
  }
  return `there is no clawo route for ${verb}`;
}

/** clawo's route for `opts`; throws when clawo has none for it. */
function clawoOrRefuse(opts: ModeOptions, ctx: ModeRouteContext, reason: string): ModeRouteDecision {
  const refusal = clawoRefusal(opts, ctx.readOnly);
  if (refusal) throw new Error(refusal);
  return clawo(opts.verb, ctx.engine, reason);
}

/** What of a session a mode's route depends on, its quota aside, as the session manager reads it. */
export interface ModeSessionFacts {
  /** The session's engine as a route names it: `claude`, `acp:<preset>`. */
  target: string;
  nativeModes?: NativeModes;
  readOnly: boolean;
  /** The engines the session may hand work to (`delegation.engines`). */
  allowedEngines?: string[];
  /** The session denies tools on an engine that holds it to that (`SessionLimits.disallowedTools`). */
  deniesTools?: boolean;
  /** The session, or one it works for, has a spend cap. */
  capped?: boolean;
  /** The session's engine works in a worktree it made for itself (`worktree`). */
  ownWorktree?: boolean;
}

/** The resolver's context for a session: its facts and the defaults file's `modes`. */
export function modeRouteContext(facts: ModeSessionFacts, defaults: ModeDefaults): ModeRouteContext {
  return {
    engine: facts.target,
    nativeModes: facts.nativeModes,
    readOnly: facts.readOnly,
    ...(facts.allowedEngines ? { allowedEngines: facts.allowedEngines } : {}),
    ...(facts.deniesTools ? { deniesTools: true } : {}),
    ...(facts.capped ? { capped: true } : {}),
    ...(facts.ownWorktree ? { ownWorktree: true } : {}),
    defaults,
  };
}

/**
 * Claude Code's workflows are a setting of the session (`ultracode`): one started without it runs
 * a native workflow in a child on its engine that has it, a `source` route on the session's own engine.
 */
export function withUltracodeChild(
  decision: ModeRouteDecision,
  ultracode: boolean,
  ownWorktree = false,
): ModeRouteDecision {
  if (decision.kind !== 'native' || decision.setting !== 'ultracode' || ultracode) return decision;
  if (ownWorktree) throw new Error(outsideWorktree('workflow'));
  return {
    ...decision,
    kind: 'source',
    reason: `${decision.reason}; the session runs without ultracode, so a child with it runs the workflow`,
  };
}

/** Why a mode that would work in the directory of a session with a worktree of its engine's own is refused. */
export function outsideWorktree(verb: ModeVerb): string {
  return (
    `${verb} and worktree cannot be combined here: its agents would work in the session's directory, ` +
    "not in the worktree the session's engine made; only a mode the engine runs natively works there"
  );
}

/**
 * The route `opts` takes in a session described by `ctx`. Throws on a route
 * that cannot be taken: `native` with no native entry, a source that has none
 * for the verb or that the session may not delegate to, a writing entry in a
 * read-only session, a branch of its own on a route that works in the
 * session's directory.
 */
export function resolveModeRoute(opts: ModeOptions, ctx: ModeRouteContext): ModeRouteDecision {
  const route = typeof opts.route === 'string' && opts.route.trim() ? opts.route.trim() : 'auto';
  const decision = route === 'auto' ? autoRoute(opts, ctx) : explicitRoute(opts, ctx, route, `route '${route}'`);
  // A goal runs in a session of its own on every route.
  if (ctx.ownWorktree && (decision.kind !== 'native' || opts.verb === 'goal')) {
    throw new Error(outsideWorktree(opts.verb));
  }
  return decision;
}

function autoRoute(opts: ModeOptions, ctx: ModeRouteContext): ModeRouteDecision {
  const verb = opts.verb;
  if (opts.engines?.length) return clawoOrRefuse(opts, ctx, `engines given (${opts.engines.join(', ')})`);
  if (declarativeWorkflow(opts)) return clawo(verb, ctx.engine, "a declarative WorkflowSpec runs on clawo's route");
  if (opts.worktree && modeLandsOnBranch(verb, ctx.readOnly)) {
    return clawoOrRefuse(opts, ctx, "worktree: only clawo's route lands on a branch of its own");
  }
  // A goal is clawo's loop unless the caller or the defaults file asks for the engine's own.
  if (verb !== 'goal') {
    const own = ctx.nativeModes?.[verb];
    if (own?.verified && (!ctx.readOnly || own.readOnlyOk) && !(ctx.capped && own.spendAtEnd)) {
      return {
        kind: 'native',
        engine: ctx.engine,
        ...routeFields(own),
        reason: `${ctx.engine} runs ${verb} natively (verified)`,
      };
    }
  }
  const configured = ctx.defaults?.[verb]?.route?.trim();
  if (configured && configured !== 'auto') {
    return explicitRoute(opts, ctx, configured, `the defaults file's modes.${verb}.route '${configured}'`);
  }
  const source = AUTO_SOURCE[verb];
  if (source && source !== ctx.engine) {
    const entry = (ctx.sources ?? SOURCE_NATIVE_MODES)[source]?.[verb];
    const target = readTarget(source);
    const usable =
      !!entry?.verified &&
      (!ctx.readOnly || entry.readOnlyOk) &&
      engineAllowed(target, ctx.allowedEngines) &&
      (!ctx.deniesTools || TOOL_LIST_ENGINES.has(target.engine)) &&
      !(ctx.capped && entry?.spendAtEnd) &&
      !ctx.quotaExhausted?.(source);
    if (entry && usable) {
      return {
        kind: 'source',
        engine: source,
        ...routeFields(entry),
        reason: `${ctx.engine} has no verified native ${verb}; ${source} runs it natively`,
      };
    }
  }
  const reason = `no verified native ${verb} on ${ctx.engine}${source && source !== ctx.engine ? ` or ${source}` : ''}`;
  const refusal = clawoRefusal(opts, ctx.readOnly);
  if (refusal) throw new Error(`${verb} has no route here: ${reason}, and ${refusal}`);
  return clawo(verb, ctx.engine, reason);
}

function explicitRoute(opts: ModeOptions, ctx: ModeRouteContext, route: string, said: string): ModeRouteDecision {
  const verb = opts.verb;
  if (route === 'clawo') return clawoOrRefuse(opts, ctx, said);
  // An engine's own workflows are saved by name: a spec given would be dropped on its way there.
  if (declarativeWorkflow(opts)) {
    throw new Error(`a declarative WorkflowSpec runs on clawo's route, not on route '${route}'`);
  }
  const onBranch = (kind: string): void => {
    if (opts.worktree && modeLandsOnBranch(verb, ctx.readOnly)) {
      throw new Error(`${verb} with worktree runs on clawo's route: a ${kind} route works in the session's directory`);
    }
  };
  const fitFor = (entry: NativeModeEntry, where: string): void => {
    if (ctx.readOnly && !entry.readOnlyOk) {
      throw new Error(`${where}'s native ${verb} writes outside the sandbox of a read-only session`);
    }
  };
  if (route === 'native') {
    const own = ctx.nativeModes?.[verb];
    if (!own) throw new Error(`${ctx.engine} has no native ${verb}; route 'clawo' runs clawo's own`);
    onBranch('native');
    fitFor(own, ctx.engine);
    return {
      kind: 'native',
      engine: ctx.engine,
      ...routeFields(own),
      reason: `${said}${own.verified ? '' : ' (not verified live)'}`,
    };
  }
  const target = readTarget(route);
  const key = sourceKey(target);
  // The session's own engine, named without a model, is its native route.
  if (key === ctx.engine && !target.model) return explicitRoute(opts, ctx, 'native', said);
  const entry = (ctx.sources ?? SOURCE_NATIVE_MODES)[key]?.[verb];
  if (!entry) throw new Error(`${key} has no native ${verb} to call; route 'clawo' runs clawo's own`);
  if (!engineAllowed(target, ctx.allowedEngines)) {
    throw new Error(`${verb} on ${route} is refused: the session delegates only to ${ctx.allowedEngines!.join(', ')}`);
  }
  onBranch('source');
  fitFor(entry, key);
  return {
    kind: 'source',
    engine: route,
    ...routeFields(entry),
    reason: `${said}${entry.verified ? '' : ' (not verified live)'}`,
  };
}
