/**
 * A workflow an agent wrote, held to the session it came from.
 *
 * An agent in a session may hand clawo a `WorkflowSpec` of its own (a mode run
 * on clawo's route, a delegate call). The spec is declarative, so nothing in it
 * is executed as code; what it can do is start agents, and those must not be
 * able to do more than the session that asked for them:
 *
 *  - refused: `human_gate` (nobody answers an agent's run), the node kinds that
 *    need an executor the server injects (`autoloop`, UltraApp's), a subflow by
 *    name (a saved workflow is the caller's, not held to this session), and
 *    anything that carries or reaches credentials or the host directly:
 *    `launcher`, `customEngine`, a custom engine, `secrets`, an ACP or A2A
 *    agent given inline rather than by preset, and what names another
 *    session, thread or login (`sessionName`, `threadId`, `claudeAccount`);
 *  - clamped to the session: every agent's permissions and sandbox (a read-only
 *    session's agents read only), its engines (`delegation.engines`, when the
 *    session has the list), the node count, the loop bound, the budget, and
 *    the directories (inside the session's);
 *  - a member's `mode` is held as a delegate's is: its verb one the session may
 *    run (`delegation.modes`), its engines the session's, its contract the
 *    agent's own, and a workflow it carries held as this one is;
 *  - an acceptance contract it carries is the agent's own: its pass is
 *    self-assessed (`RunRecord.selfAssessed`), and its checks may only run
 *    commands on the host when the session itself runs commands unsandboxed.
 *
 * `agentSpecProblems` is the part that needs no session; the kernel checks it
 * again at start for every spec marked `authoredBy: 'agent'`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { engineAllowed } from '../delegation.js';
import { fallbackEnginesToolsProblem, normalizeFallbackTarget, type FallbackTarget } from '../failover.js';
import { MODE_LIMITS, parseModeSpec, type ModeOptions, type ModeSpec } from '../modes.js';
import type { PermissionMode } from '../types.js';
import type { NodeSpec, WorkflowSpec } from './types.js';

/** The session an agent's workflow comes from, as it holds the workflow's agents. */
export interface AgentSpecParent {
  /** The session's directory: every directory of the workflow is inside it. */
  cwd: string;
  /** The session only reads. Default: its `sandboxMode` is `read-only` or its `permissionMode` is `plan`. */
  readOnly?: boolean;
  /** The session's permission mode; absent counts as unrestricted. */
  permissionMode?: PermissionMode | string;
  /**
   * The sandbox the session's turns actually run in, its engine's default
   * included (a Codex session without one runs `workspace-write`); absent
   * counts as none.
   */
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
  /** The engines the session may delegate to (`delegation.engines`); every engine, when absent. */
  engines?: string[];
  /** What the session may still spend, in USD: the workflow's cap is held to it. */
  maxBudgetUsd?: number;
  /** The most nodes the workflow may have, subflows' included. Default `AGENT_SPEC_MAX_NODES`. */
  maxNodes?: number;
  /**
   * The session's agent runs commands on the host unsandboxed with permissions
   * bypassed: then a contract it writes may hold checks that run commands
   * (command, metric) or reach out from the host (http, screenshot), which
   * give it nothing it could not do itself. Otherwise they are refused.
   */
  runsCommands?: boolean;
  /**
   * The modes the session's agent may run (`delegation.modes`); every mode, when
   * absent. A member's `mode` in the workflow is held to them as a delegate's is.
   */
  modes?: readonly string[];
}

/** The most nodes an agent's workflow has by default, subflows' included. */
export const AGENT_SPEC_MAX_NODES = 12;
/** The most agents one fan-out or council of an agent's workflow has. */
export const AGENT_SPEC_MAX_AGENTS = MODE_LIMITS.n.max;
/** The loop bound of an agent's workflow (`maxNodeVisits`), at most. */
export const AGENT_SPEC_MAX_VISITS = 20;
/** The most workers a swarm of an agent's workflow has at a time. */
export const AGENT_SPEC_MAX_SWARM_WORKERS = MODE_LIMITS.n.max;

/** The node kinds an agent's workflow may hold. */
const AGENT_NODE_KINDS: ReadonlySet<string> = new Set([
  'agent',
  'fanout',
  'council',
  'verifier',
  'router',
  'subflow',
  'goal',
  'map',
  'swarm',
]);

/** Keys an agent's workflow may not carry anywhere, compared without case. */
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  'launcher',
  'customengine',
  'plannercustomengine',
  'codercustomengine',
  'reviewercustomengine',
  'secrets',
  'agentcustomengines',
  'agentcustomenginerefs',
  'dangerouslyskippermissions',
  // Tools that run without asking: what an agent may do beyond its permission mode is the session's to say.
  'allowedtools',
  // A session, conversation or login of someone else's: a pinned session name is any live or saved session
  // of that name (the step would take its turn, read its reply and stop it), a goal's thread is any Codex
  // thread, and a Claude account is a credential.
  'sessionname',
  'threadid',
  'claudeaccount',
]);

/**
 * Keys that name an ACP or A2A agent (`acpAgent`, `synthesisA2aAgent`, …): an
 * agent's workflow names a preset or a URL, never an inline config, which
 * carries a command to run or a server variable to send as a token.
 */
const AGENT_REF_KEY = /(?:acp|a2a)agent$/i;

/** Contract checks that run a command on the host or reach out from it. */
const HOST_CHECKS: ReadonlySet<string> = new Set(['command', 'metric', 'http', 'screenshot']);

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** The nodes of a spec and of the inline subflows in it, each with where it is. */
function eachNode(spec: WorkflowSpec, where = '', depth = 0): Array<{ node: NodeSpec; where: string }> {
  const out: Array<{ node: NodeSpec; where: string }> = [];
  if (depth > 8 || !Array.isArray(spec?.nodes)) return out;
  for (const node of spec.nodes) {
    if (!isObj(node)) continue;
    const at = `${where}${String(node.id ?? '?')}`;
    out.push({ node, where: at });
    if (node.kind === 'subflow' && isObj(node.workflow)) {
      out.push(...eachNode(node.workflow as WorkflowSpec, `${at}/`, depth + 1));
    }
  }
  return out;
}

/** Every key path whose key is forbidden, or names an agent inline, at most `limit` of them. */
function forbiddenKeys(value: unknown, at: string, out: string[], depth = 0, limit = 10): void {
  if (out.length >= limit || depth > 32) return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => forbiddenKeys(v, `${at}[${i}]`, out, depth + 1, limit));
    return;
  }
  if (!isObj(value)) return;
  for (const [key, v] of Object.entries(value)) {
    // A key left undefined carries nothing (a template writes `threadId: undefined`).
    if (v === undefined) continue;
    const here = at ? `${at}.${key}` : key;
    if (FORBIDDEN_KEYS.has(key.toLowerCase())) out.push(here);
    else if (AGENT_REF_KEY.test(key) && v !== undefined && typeof v !== 'string')
      out.push(`${here} as an inline config`);
    else forbiddenKeys(v, here, out, depth + 1, limit);
  }
}

/** The engine lists of a node (`fallbackEngines`, map `engines`, judges, swarm workers), with where each is. */
function engineLists(node: NodeSpec): Array<{ where: string; list: unknown }> {
  const out: Array<{ where: string; list: unknown }> = [];
  const n = node as unknown as Obj;
  if (Array.isArray(n.fallbackEngines)) out.push({ where: 'fallbackEngines', list: n.fallbackEngines });
  if (node.kind === 'map' && Array.isArray(node.engines)) out.push({ where: 'engines', list: node.engines });
  if (node.kind === 'goal' && node.judge !== undefined && typeof node.judge !== 'boolean') {
    out.push({ where: 'judge', list: Array.isArray(node.judge) ? node.judge : node.judge?.engines });
  }
  if (node.kind === 'swarm' && Array.isArray(node.swarm?.engines)) {
    out.push({ where: 'swarm.engines', list: node.swarm.engines });
  }
  if (node.kind === 'fanout' || node.kind === 'council') {
    for (const a of node.agents ?? []) {
      if (Array.isArray(a?.fallbackEngines))
        out.push({ where: `agent '${a.name}' fallbackEngines`, list: a.fallbackEngines });
    }
  }
  return out;
}

/**
 * The agents a node starts, each as the object its engine and permissions are
 * on: `perms` says which permission fields it takes (`full`: permissionMode and
 * sandboxMode; `sandbox`: a goal's sandboxMode alone; `none`: one that runs
 * read-only whatever it says, as a synthesis pass or a judge). `engineKey`
 * names its engine field.
 */
interface AgentSite {
  where: string;
  obj: Obj;
  perms: 'full' | 'sandbox' | 'none';
  engineKey: 'engine' | 'synthesisEngine';
}

function agentSites(node: NodeSpec): AgentSite[] {
  const n = node as unknown as Obj;
  const sites: AgentSite[] = [];
  const add = (
    where: string,
    obj: unknown,
    perms: AgentSite['perms'],
    engineKey: AgentSite['engineKey'] = 'engine',
  ) => {
    if (isObj(obj)) sites.push({ where, obj, perms, engineKey });
  };
  switch (node.kind) {
    case 'agent':
      add('', n, 'full');
      break;
    case 'goal':
      add('', n, 'sandbox');
      break;
    case 'fanout':
      for (const a of node.agents ?? []) add(`agent '${a?.name}'`, a, a?.objective !== undefined ? 'sandbox' : 'full');
      if (node.synthesize && node.synthesisEngine) add('synthesis', n, 'none', 'synthesisEngine');
      break;
    case 'council':
      for (const a of node.agents ?? []) add(`agent '${a?.name}'`, a, 'full');
      break;
    case 'verifier':
      if (node.fixer) add('fixer', node.fixer, 'full');
      for (const [i, j] of (node.select?.judges ?? []).entries()) add(`judge ${i + 1}`, j, 'none');
      break;
    case 'map':
      add('agent', node.agent, 'full');
      break;
    case 'swarm':
      add('coordinator', node.coordinator, 'full');
      break;
  }
  return sites;
}

/** Why a contract as an agent wrote it may not run, given whether the agent runs commands itself. */
function contractProblems(raw: unknown, runsCommands: boolean, where: string): string[] {
  if (runsCommands || !isObj(raw) || !Array.isArray(raw.checks)) return [];
  const out: string[] = [];
  for (const [i, c] of raw.checks.entries()) {
    const type = isObj(c) ? ((isObj(c.spec) ? c.spec.type : c.type) as unknown) : undefined;
    if (typeof type === 'string' && HOST_CHECKS.has(type)) {
      out.push(
        `${where}check ${i + 1} is a ${type} check, which runs on the host outside the session's sandbox; an agent's contract may hold file and diff_policy checks`,
      );
    }
  }
  return out;
}

/**
 * What an agent's workflow may never carry, whatever session it comes from.
 * Empty when there is nothing. Called by `normalizeAgentSpec`, and by the
 * kernel again at the start of any spec marked `authoredBy: 'agent'`.
 */
export function agentSpecProblems(spec: unknown): string[] {
  if (!isObj(spec) || !Array.isArray(spec.nodes)) return ['it is not a workflow spec (a name and nodes)'];
  const problems: string[] = [];
  const keys: string[] = [];
  forbiddenKeys(spec, '', keys);
  for (const k of keys) problems.push(`${k}: not allowed in an agent's workflow`);
  problems.push(...nodeProblems(spec as unknown as WorkflowSpec, 0));
  return problems;
}

/**
 * The node kinds and engines of an agent's workflow that it may never have, its
 * subflows' and its members' modes' workflows included (forbidden keys are found
 * over the whole spec at once).
 */
function nodeProblems(spec: WorkflowSpec, depth: number): string[] {
  const problems: string[] = [];
  if (depth > 8) return ['its workflows are nested too deep'];
  for (const { node, where } of eachNode(spec)) {
    const kind = String((node as unknown as Obj).kind);
    if (kind === 'human_gate') {
      problems.push(`node '${where}': human_gate waits for a person, and nobody answers an agent's run`);
    } else if (!AGENT_NODE_KINDS.has(kind)) {
      problems.push(`node '${where}': ${kind} nodes are not available to an agent's workflow`);
    }
    if (node.kind === 'subflow' && !isObj(node.workflow)) {
      problems.push(
        `node '${where}': a subflow of an agent's workflow carries its workflow; a saved one is the caller's`,
      );
    }
    for (const site of agentSites(node)) {
      if (site.obj[site.engineKey] === 'custom') {
        problems.push(`node '${where}'${site.where ? ` ${site.where}` : ''}: a custom engine is not allowed`);
      }
    }
    for (const { where: list, list: entries } of engineLists(node)) {
      for (const e of Array.isArray(entries) ? entries : []) {
        if (typeof e === 'string' && /^\s*custom\s*(:|$)/.test(e)) {
          problems.push(`node '${where}' ${list}: a custom engine is not allowed`);
        }
      }
    }
    // A member's mode may carry a workflow of its own, which runs as a run of its own: the same rules.
    for (const site of agentSites(node)) {
      const mode = site.obj.mode;
      if (!isObj(mode) || mode.workflow === undefined || typeof mode.workflow === 'string') continue;
      const label = `node '${where}'${site.where ? ` ${site.where}` : ''} mode workflow`;
      if (!isObj(mode.workflow) || !Array.isArray(mode.workflow.nodes)) {
        problems.push(`${label}: it is not a workflow spec (a name and nodes)`);
        continue;
      }
      problems.push(...nodeProblems(mode.workflow as unknown as WorkflowSpec, depth + 1).map((p) => `${label}: ${p}`));
    }
  }
  return problems;
}

const PERMISSION_RANK: Readonly<Record<string, number>> = {
  plan: 0,
  default: 1,
  manual: 1,
  dontAsk: 1,
  acceptEdits: 2,
  auto: 3,
  bypassPermissions: 4,
};
const rank = (mode: unknown): number =>
  typeof mode === 'string' && mode in PERMISSION_RANK ? PERMISSION_RANK[mode] : PERMISSION_RANK.bypassPermissions;

/** The directory `dir` names, through symlinks where it exists, for the containment check. */
function realDir(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function inside(dir: string, root: string): boolean {
  const rel = path.relative(realDir(root), realDir(dir));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Why a member's mode would run on an engine outside `engines`: the source its route names, the engines it gives. */
function modeEngineProblems(raw: unknown, engines: string[], label: string): string[] {
  let opts: ModeOptions;
  try {
    opts = parseModeSpec(raw as ModeSpec);
  } catch (err) {
    return [`${label}: ${(err as Error).message}`];
  }
  // A goal's judges run on engines of their own too.
  const named: string[] = [...(opts.engines ?? []), ...(Array.isArray(opts.judge) ? opts.judge : [])];
  const route = typeof opts.route === 'string' ? opts.route.trim() : '';
  if (route && route !== 'auto' && route !== 'native' && route !== 'clawo') named.push(route);
  const out: string[] = [];
  for (const entry of named) {
    let target: FallbackTarget;
    try {
      target = normalizeFallbackTarget(entry);
    } catch (err) {
      out.push(`${label}: mode: ${(err as Error).message.replace(/a fallback engine/g, 'an engine')}`);
      continue;
    }
    if (target.engine === 'custom') out.push(`${label}: mode: a custom engine is not allowed`);
    else if (!engineAllowed(target, engines)) {
      out.push(`${label}: mode runs on ${entry}, not one the session may use (${engines.join(', ')})`);
    }
  }
  return out;
}

/** The engine a binding names, as a target `engineAllowed` reads. */
function targetOf(obj: Obj, engineKey: AgentSite['engineKey']): FallbackTarget | undefined {
  const engine = obj[engineKey];
  if (typeof engine !== 'string' || !engine) return undefined;
  const synthesis = engineKey === 'synthesisEngine';
  const model = obj[synthesis ? 'synthesisModel' : 'model'];
  const acpAgent = obj[synthesis ? 'synthesisAcpAgent' : 'acpAgent'];
  const a2aAgent = obj[synthesis ? 'synthesisA2aAgent' : 'a2aAgent'];
  return {
    engine: engine as FallbackTarget['engine'],
    ...(typeof model === 'string' && model ? { model } : {}),
    ...(typeof acpAgent === 'string' && acpAgent ? { acpAgent } : {}),
    ...(typeof a2aAgent === 'string' && a2aAgent ? { a2aAgent } : {}),
  };
}

/** Put a target's engine and its model, preset or agent on a binding. */
function setTarget(obj: Obj, engineKey: AgentSite['engineKey'], t: FallbackTarget): void {
  const synthesis = engineKey === 'synthesisEngine';
  obj[engineKey] = t.engine;
  if (t.model) obj[synthesis ? 'synthesisModel' : 'model'] = t.model;
  if (t.acpAgent) obj[synthesis ? 'synthesisAcpAgent' : 'acpAgent'] = t.acpAgent;
  if (t.a2aAgent) obj[synthesis ? 'synthesisA2aAgent' : 'a2aAgent'] = t.a2aAgent;
}

/** The engine a goal on `goalEngine` is judged on with `judge: true`, among those allowed: the first of another engine. */
export function judgeFor(goalEngine: unknown, allowed: string[]): string | undefined {
  const family = (e: string) => (e === 'codex-app' ? 'codex' : e);
  const own = family(typeof goalEngine === 'string' ? goalEngine : '');
  return allowed.find((entry) => {
    try {
      return family(normalizeFallbackTarget(entry).engine) !== own;
    } catch {
      return false;
    }
  });
}

/**
 * The spec an agent wrote, held to its session: refused (with every reason)
 * when it carries what an agent's workflow may not, and otherwise a copy with
 * its agents' permissions, engines, budget, loop bound and directories clamped
 * to the session's, marked `authoredBy: 'agent'`.
 */
export function normalizeAgentSpec(raw: unknown, parent: AgentSpecParent): WorkflowSpec {
  const fail = (problems: string[]): never => {
    throw new Error(`The workflow was refused: ${problems.join('; ')}`);
  };
  const structural = agentSpecProblems(raw);
  if (structural.length) fail(structural);
  const spec = structuredClone(raw) as WorkflowSpec;
  const problems: string[] = [];
  const readOnly = parent.readOnly ?? (parent.sandboxMode === 'read-only' || parent.permissionMode === 'plan');
  const engines = parent.engines?.length ? parent.engines : undefined;
  const runsCommands = !readOnly && parent.runsCommands === true;

  const nodes = eachNode(spec);
  const maxNodes = parent.maxNodes ?? AGENT_SPEC_MAX_NODES;
  if (nodes.length > maxNodes) problems.push(`it has ${nodes.length} nodes, more than the ${maxNodes} it may have`);

  /** The spec and every inline subflow's workflow, each marked as the agent's and bounded. */
  const workflows: WorkflowSpec[] = [spec];
  for (const { node } of nodes) {
    if (node.kind === 'subflow' && isObj(node.workflow)) workflows.push(node.workflow as WorkflowSpec);
  }
  for (const wf of workflows) {
    wf.authoredBy = 'agent';
    wf.maxNodeVisits = Math.min(wf.maxNodeVisits ?? AGENT_SPEC_MAX_VISITS, AGENT_SPEC_MAX_VISITS);
    problems.push(...contractProblems(wf.contract, runsCommands, `the workflow's contract: `));
    if (readOnly && isObj(wf.contract)) (wf.contract as Obj).fixOnFailureRounds = 0;
  }

  // Budget: the run's cap is held to what the session may still spend.
  if (parent.maxBudgetUsd !== undefined) {
    spec.maxBudgetUsd = Math.min(spec.maxBudgetUsd ?? parent.maxBudgetUsd, parent.maxBudgetUsd);
  }

  // Directories: the session's, or inside it.
  const root = path.resolve(parent.cwd);
  const specDir = spec.cwd ? path.resolve(root, spec.cwd) : root;
  if (!inside(specDir, root)) problems.push(`its cwd ${spec.cwd} is outside the session's directory ${root}`);
  spec.cwd = specDir;
  const checkDir = (dir: unknown, from: string, where: string): string => {
    if (typeof dir !== 'string' || !dir) return from;
    const abs = path.resolve(from, dir);
    if (!inside(abs, root)) problems.push(`${where}: ${dir} is outside the session's directory ${root}`);
    return abs;
  };
  /**
   * A member's mode, held as a delegate's is: a verb the session may run, engines it may use,
   * a contract that is the agent's own (self-assessed, its checks held as the workflow's are),
   * and a workflow held as this one is. A verb or `verb@route` carries nothing more.
   */
  const heldMode = (raw: unknown, label: string): unknown => {
    let opts: ModeOptions;
    try {
      opts = parseModeSpec(raw as ModeSpec);
    } catch (err) {
      problems.push(`${label}: mode: ${(err as Error).message}`);
      return raw;
    }
    if (parent.modes && !parent.modes.includes(opts.verb)) {
      problems.push(
        `${label}: mode ${opts.verb} is not one the session may run (delegation.modes: ${parent.modes.join(', ') || 'none'})`,
      );
    }
    if (engines) problems.push(...modeEngineProblems(raw, engines, label));
    if (!isObj(raw)) return raw;
    if (opts.contract !== undefined) {
      problems.push(...contractProblems(opts.contract, runsCommands, `${label} mode contract: `));
      if (readOnly && isObj(opts.contract)) (opts.contract as unknown as Obj).fixOnFailureRounds = 0;
      opts.contractBy = 'agent';
    }
    if (opts.workflow !== undefined && typeof opts.workflow !== 'string') {
      try {
        opts.workflow = normalizeAgentSpec(opts.workflow, parent) as unknown as Record<string, unknown>;
      } catch (err) {
        problems.push(`${label} mode workflow: ${(err as Error).message.replace(/^The workflow was refused: /, '')}`);
      }
    }
    return opts;
  };

  for (const { node, where } of nodes) {
    const n = node as unknown as Obj;
    const nodeDir = checkDir(n.cwd, specDir, `node '${where}'`);
    checkDir(n.projectDir, specDir, `node '${where}'`);
    if (node.kind === 'fanout' || node.kind === 'council') {
      if ((node.agents ?? []).length > AGENT_SPEC_MAX_AGENTS) {
        problems.push(`node '${where}' has ${node.agents.length} agents, more than ${AGENT_SPEC_MAX_AGENTS}`);
      }
      for (const a of node.agents ?? []) checkDir(a?.cwd, nodeDir, `node '${where}' agent '${a?.name}'`);
    }
    if (node.kind === 'map') checkDir(node.agent?.cwd, nodeDir, `node '${where}' agent`);
    if (node.kind === 'verifier' && node.contract !== 'run') {
      problems.push(...contractProblems(node.contract, runsCommands, `node '${where}' contract: `));
      if (readOnly && isObj(node.contract)) (node.contract as Obj).fixOnFailureRounds = 0;
    }
    if (node.kind === 'swarm') {
      // A swarm's authors write on branches of their own: no swarm under a session that only reads.
      if (readOnly) problems.push(`node '${where}': a swarm's workers write, and the session only reads`);
      // A coordinator named by nothing is held below as one named is: it would otherwise start bypassing
      // permissions on the server's default engine.
      if (n.coordinator === undefined) n.coordinator = {};
      else if (!isObj(n.coordinator)) problems.push(`node '${where}': its coordinator is not an agent binding`);
      const swarm = (node.swarm ?? {}) as Obj;
      swarm.maxWorkers = Math.min(
        typeof swarm.maxWorkers === 'number' ? swarm.maxWorkers : AGENT_SPEC_MAX_SWARM_WORKERS,
        AGENT_SPEC_MAX_SWARM_WORKERS,
      );
      if (engines && swarm.engines === undefined) swarm.engines = [...engines];
      node.swarm = swarm;
    }
    if (node.kind === 'goal' && node.judge === true && engines) {
      const judge = judgeFor(node.engine, engines);
      if (judge) node.judge = [judge];
      else problems.push(`node '${where}': judge needs an engine other than the goal's among ${engines.join(', ')}`);
    }

    // Permissions and sandbox: no agent does more than the session.
    for (const site of agentSites(node)) {
      if (site.perms === 'none') continue;
      if (readOnly) {
        site.obj.sandboxMode = 'read-only';
        if (site.perms === 'full') site.obj.permissionMode = 'plan';
        continue;
      }
      if (parent.sandboxMode === 'workspace-write' && site.obj.sandboxMode !== 'read-only') {
        site.obj.sandboxMode = 'workspace-write';
      }
      if (site.perms === 'full' && rank(site.obj.permissionMode) > rank(parent.permissionMode)) {
        site.obj.permissionMode = parent.permissionMode;
      }
    }
    if (node.kind === 'council' && rank(node.defaultPermissionMode) > rank(readOnly ? 'plan' : parent.permissionMode)) {
      node.defaultPermissionMode = readOnly ? 'plan' : parent.permissionMode;
    }
    // A verifier that repairs on red runs a fixer; with none named it would run unrestricted, on the
    // server's default engine.
    if (
      node.kind === 'verifier' &&
      !node.fixer &&
      (readOnly || parent.permissionMode || parent.sandboxMode || engines)
    ) {
      node.fixer = readOnly
        ? { sandboxMode: 'read-only', permissionMode: 'plan' }
        : {
            ...(parent.sandboxMode && parent.sandboxMode !== 'danger-full-access'
              ? { sandboxMode: parent.sandboxMode }
              : {}),
            ...(parent.permissionMode ? { permissionMode: parent.permissionMode } : {}),
          };
      if (engines) setTarget(node.fixer as Obj, 'engine', normalizeFallbackTarget(engines[0]));
    }

    for (const site of agentSites(node)) {
      const label = `node '${where}'${site.where ? ` ${site.where}` : ''}`;
      // A member's mode, its route and engines included. An `auto` route is held where it runs, by
      // the run's session (`allowedEngines`).
      if (site.obj.mode !== undefined) site.obj.mode = heldMode(site.obj.mode, label);
      // Tools the agent denies hold on the engines it may move to at a usage limit too.
      if (site.perms !== 'none' && Array.isArray(site.obj.disallowedTools)) {
        const refused = fallbackEnginesToolsProblem(site.obj.fallbackEngines, site.obj.disallowedTools as string[]);
        if (refused) problems.push(`${label}: ${refused}`);
      }
    }

    // Engines: the ones the session may delegate to.
    if (!engines) continue;
    for (const site of agentSites(node)) {
      const target = targetOf(site.obj, site.engineKey);
      const label = `node '${where}'${site.where ? ` ${site.where}` : ''}`;
      if (!target) {
        // Unnamed: the first engine the session may use, not the server's default.
        setTarget(site.obj, site.engineKey, normalizeFallbackTarget(engines[0]));
        continue;
      }
      if (engineAllowed(target, engines)) continue;
      // An engine named without a model where the session's list pins it to one runs that one.
      const pinned =
        !target.model &&
        !target.acpAgent &&
        !target.a2aAgent &&
        engines.find((e) => {
          try {
            return normalizeFallbackTarget(e).engine === target.engine;
          } catch {
            return false;
          }
        });
      if (pinned) setTarget(site.obj, site.engineKey, normalizeFallbackTarget(pinned));
      else
        problems.push(
          `${label}: engine ${target.engine}${target.model ? `:${target.model}` : ''} is not one the session may use (${engines.join(', ')})`,
        );
    }
    for (const { where: list, list: entries } of engineLists(node)) {
      for (const e of Array.isArray(entries) ? entries : []) {
        let target: FallbackTarget;
        try {
          target = normalizeFallbackTarget(e);
        } catch (err) {
          problems.push(`node '${where}' ${list}: ${(err as Error).message}`);
          continue;
        }
        if (!engineAllowed(target, engines)) {
          problems.push(`node '${where}' ${list}: ${String(e)} is not one the session may use (${engines.join(', ')})`);
        }
      }
    }
  }

  if (problems.length) fail(problems);
  return spec;
}
