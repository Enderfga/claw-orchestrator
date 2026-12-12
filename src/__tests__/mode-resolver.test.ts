/**
 * The route a mode takes, as a truth table: verb × the session's engine × the
 * route asked for × read-only × engines given × a source's quota, and the
 * defaults file's route. Nothing runs.
 */

import { describe, it, expect } from 'vitest';
import { AUTO_SOURCE, resolveModeRoute, SOURCE_NATIVE_MODES, type ModeRouteContext } from '../mode-resolver.js';
import { MODE_VERBS, type ModeOptions, type ModeVerb, type NativeModes } from '../modes.js';
import { AGY_NATIVE_MODES } from '../persistent-agy-session.js';
import { CLAUDE_NATIVE_MODES } from '../persistent-session.js';
import { CODEX_NATIVE_MODES } from '../persistent-codex-session.js';
import { CODEX_APP_NATIVE_MODES } from '../persistent-codex-app-session.js';
import { GROK_NATIVE_MODES } from '../persistent-grok-session.js';
import { CURSOR_NATIVE_MODES } from '../persistent-cursor-session.js';
import { OPENCODE_NATIVE_MODES } from '../persistent-opencode-session.js';
import { GROK_ACP_NATIVE_MODES } from '../grok-acp-extension.js';

/** Each engine as a session on it declares its native modes. */
const NATIVE: Record<string, NativeModes | undefined> = {
  claude: CLAUDE_NATIVE_MODES,
  codex: CODEX_NATIVE_MODES,
  'codex-app': CODEX_APP_NATIVE_MODES,
  agy: AGY_NATIVE_MODES,
  grok: GROK_NATIVE_MODES,
  'acp:grok': GROK_ACP_NATIVE_MODES,
  // The Cursor CLI's own build; on the unified Grok CLI it declares none.
  cursor: CURSOR_NATIVE_MODES,
  opencode: OPENCODE_NATIVE_MODES,
  custom: undefined,
};

const ctx = (engine: string, extra: Partial<ModeRouteContext> = {}): ModeRouteContext => ({
  engine,
  nativeModes: NATIVE[engine],
  readOnly: false,
  ...extra,
});

/** The route `opts` takes on `engine`, as `kind engine`. */
function route(engine: string, opts: Partial<ModeOptions> & { verb: ModeVerb }, extra?: Partial<ModeRouteContext>) {
  const d = resolveModeRoute(opts as ModeOptions, ctx(engine, extra));
  return `${d.kind} ${d.engine}`;
}

describe('auto, on each engine (design table 3.1, verified entries only)', () => {
  // verb → engine → route, with the entries as the wrappers declare them today.
  const table: Record<ModeVerb, Record<string, string>> = {
    boost: {
      claude: 'source agy',
      // Codex at effort ultra, delegating to sub-agents of its own (verified live).
      codex: 'native codex',
      'codex-app': 'native codex-app',
      agy: 'native agy',
      grok: 'source agy',
      'acp:grok': 'source agy',
      cursor: 'source agy',
      opencode: 'source agy',
      custom: 'source agy',
    },
    teamwork: {
      claude: 'source agy',
      codex: 'native codex',
      'codex-app': 'native codex-app',
      agy: 'native agy',
      grok: 'source agy',
      opencode: 'source agy',
      custom: 'source agy',
    },
    // agy's own /swarm on agy (verified live); clawo's own everywhere else, with no source called.
    swarm: { claude: 'clawo claude', agy: 'native agy', codex: 'clawo codex', custom: 'clawo custom' },
    workflow: {
      claude: 'native claude',
      codex: 'source claude',
      'codex-app': 'source claude',
      // agy's own /run-workflow (verified live).
      agy: 'native agy',
      grok: 'source claude',
      'acp:grok': 'source claude',
      cursor: 'source claude',
      opencode: 'source claude',
      custom: 'source claude',
    },
    'best-of-n': { claude: 'clawo claude', cursor: 'clawo cursor', agy: 'clawo agy' },
    // grok's ACP /deep-research (verified live): its own on acp:grok, called from the others.
    'deep-research': { claude: 'source acp:grok', 'acp:grok': 'native acp:grok', codex: 'source acp:grok' },
    review: {
      claude: 'native claude',
      codex: 'native codex',
      'codex-app': 'native codex-app',
      agy: 'clawo agy',
      grok: 'clawo grok',
      cursor: 'clawo cursor',
      // OpenCode 2's own /review (verified live).
      opencode: 'native opencode',
      custom: 'clawo custom',
    },
    // A goal is clawo's loop unless asked otherwise, even where the engine has its own.
    goal: { claude: 'clawo claude', grok: 'clawo grok', 'codex-app': 'clawo codex-app', agy: 'clawo agy' },
  };
  for (const verb of MODE_VERBS) {
    for (const [engine, expected] of Object.entries(table[verb])) {
      it(`${verb} on ${engine} → ${expected}`, () => {
        expect(route(engine, { verb })).toBe(expected);
      });
    }
  }

  it('says why, and carries what a route runs (command, setting, rpc)', () => {
    expect(resolveModeRoute({ verb: 'boost' }, ctx('agy'))).toMatchObject({
      kind: 'native',
      command: 'boost',
      reason: expect.stringContaining('verified'),
    });
    expect(resolveModeRoute({ verb: 'boost' }, ctx('grok'))).toMatchObject({
      kind: 'source',
      engine: 'agy',
      command: 'boost',
    });
    expect(resolveModeRoute({ verb: 'boost' }, ctx('codex'))).toMatchObject({ kind: 'native', effort: 'ultra' });
    expect(resolveModeRoute({ verb: 'workflow' }, ctx('codex'))).toMatchObject({ setting: 'ultracode' });
    expect(resolveModeRoute({ verb: 'review' }, ctx('codex'))).toMatchObject({ command: 'review', rpc: 'review' });
    expect(resolveModeRoute({ verb: 'swarm' }, ctx('claude'))).toMatchObject({ kind: 'clawo', template: 'swarm' });
  });

  it('takes the auto sources as the design names them', () => {
    expect(AUTO_SOURCE).toEqual({ boost: 'agy', teamwork: 'agy', workflow: 'claude', 'deep-research': 'acp:grok' });
    for (const [verb, source] of Object.entries(AUTO_SOURCE)) {
      expect(SOURCE_NATIVE_MODES[source]?.[verb as ModeVerb]).toBeDefined();
    }
  });
});

describe('auto, with engines given', () => {
  it("takes clawo's route whatever the engine has natively", () => {
    expect(route('agy', { verb: 'boost', engines: ['codex', 'claude:opus'] })).toBe('clawo agy');
    expect(route('claude', { verb: 'review', engines: ['codex'] })).toBe('clawo claude');
    // clawo runs a workflow only as a declarative spec: engines with none is refused here, not at the run.
    expect(() => route('codex', { verb: 'workflow', engines: ['agy'] })).toThrow(/declarative WorkflowSpec/);
    const spec = { name: 'w', nodes: [] };
    expect(route('codex', { verb: 'workflow', engines: ['agy'], workflow: spec })).toBe('clawo codex');
  });
  it('an empty list is none', () => {
    expect(route('agy', { verb: 'boost', engines: [] })).toBe('native agy');
  });
});

describe('auto, in a read-only session', () => {
  const ro = { readOnly: true };
  it('keeps a native entry that runs read-only', () => {
    expect(route('agy', { verb: 'boost' }, ro)).toBe('native agy');
    expect(route('claude', { verb: 'review' }, ro)).toBe('native claude');
    expect(route('codex', { verb: 'review' }, ro)).toBe('native codex');
    // Codex's sub-agents run in its read-only sandbox (measured).
    expect(route('codex', { verb: 'teamwork' }, ro)).toBe('native codex');
  });
  it('passes over a native entry that writes outside the sandbox, and a source that would', () => {
    // agy /teamwork keeps its state in agy's app data: on agy it is not taken, and no other engine has it.
    expect(route('agy', { verb: 'teamwork' }, ro)).toBe('clawo agy');
    expect(route('grok', { verb: 'teamwork' }, ro)).toBe('clawo grok');
    // A workflow writes: Claude Code's is not taken for a read-only session, and clawo's runs only a spec.
    expect(() => route('claude', { verb: 'workflow' }, ro)).toThrow(/workflow has no route here/);
    expect(() => route('codex', { verb: 'workflow' }, ro)).toThrow(/declarative WorkflowSpec/);
    // A swarm's workers write: none for a read-only session.
    expect(() => route('codex', { verb: 'swarm' }, ro)).toThrow(/swarm's workers write/);
    // boost runs read-only, so a read-only grok session still calls agy's.
    expect(route('grok', { verb: 'boost' }, ro)).toBe('source agy');
    // OpenCode 2's /review runs under clawo's read-only agent (measured).
    expect(route('opencode', { verb: 'review' }, ro)).toBe('native opencode');
  });
});

describe('auto, against the session’s delegation engines and the source’s quota', () => {
  it('does not call a source the session may not delegate to', () => {
    expect(route('grok', { verb: 'boost' }, { allowedEngines: ['claude', 'grok'] })).toBe('clawo grok');
    expect(route('grok', { verb: 'boost' }, { allowedEngines: ['agy:gemini-3.8-flash'] })).toBe('clawo grok');
    expect(route('grok', { verb: 'boost' }, { allowedEngines: ['agy'] })).toBe('source agy');
  });
  it('does not call a source whose quota is used up', () => {
    expect(route('grok', { verb: 'boost' }, { quotaExhausted: (e) => e === 'agy' })).toBe('clawo grok');
    expect(route('grok', { verb: 'boost' }, { quotaExhausted: (e) => e === 'claude' })).toBe('source agy');
    // The session's own native entry is not held to a quota reading.
    expect(route('agy', { verb: 'boost' }, { quotaExhausted: () => true })).toBe('native agy');
  });
  it('does not call a source that cannot be held to the tools the session denies', () => {
    expect(route('claude', { verb: 'boost' }, { deniesTools: true })).toBe('clawo claude');
    expect(route('claude', { verb: 'boost' })).toBe('source agy');
  });
  it('calls no source, and runs no native entry, whose spend is seen only at its end, for a capped session', () => {
    expect(GROK_ACP_NATIVE_MODES['deep-research']).toMatchObject({ verified: true, spendAtEnd: true });
    expect(route('claude', { verb: 'deep-research' }, { capped: true })).toBe('clawo claude');
    expect(route('acp:grok', { verb: 'deep-research' }, { capped: true })).toBe('clawo acp:grok');
    // Without a cap, or on an explicit route, it is taken.
    expect(route('claude', { verb: 'deep-research' })).toBe('source acp:grok');
    expect(route('claude', { verb: 'deep-research', route: 'acp:grok' }, { capped: true })).toBe('source acp:grok');
  });
});

describe("auto, with the defaults file's route", () => {
  it('takes it after a verified native entry and before an auto source', () => {
    const defaults = { boost: { route: 'clawo' }, review: { route: 'codex' } };
    expect(route('grok', { verb: 'boost' }, { defaults })).toBe('clawo grok');
    // The session's own verified entry comes first.
    expect(route('agy', { verb: 'boost' }, { defaults })).toBe('native agy');
    expect(route('agy', { verb: 'review' }, { defaults })).toBe('source codex');
    expect(resolveModeRoute({ verb: 'review' }, ctx('agy', { defaults })).reason).toContain('modes.review.route');
  });
  it("lets the file ask for a goal's native loop", () => {
    expect(route('grok', { verb: 'goal' }, { defaults: { goal: { route: 'native' } } })).toBe('native grok');
  });
  it('treats auto there as nothing said', () => {
    expect(route('grok', { verb: 'boost' }, { defaults: { boost: { route: 'auto' } } })).toBe('source agy');
  });
});

describe('an explicit route', () => {
  it("native takes the engine's entry, verified or not, and refuses where there is none", () => {
    expect(resolveModeRoute({ verb: 'best-of-n', route: 'native' }, ctx('cursor'))).toMatchObject({
      kind: 'native',
      command: 'best-of-n',
      reason: expect.stringContaining('not verified'),
    });
    expect(route('acp:grok', { verb: 'deep-research', route: 'native' })).toBe('native acp:grok');
    expect(() => route('codex', { verb: 'swarm', route: 'native' })).toThrow(/codex has no native swarm/);
    expect(() => route('custom', { verb: 'review', route: 'native' })).toThrow(/custom has no native review/);
  });
  it("runs Codex's teamwork and boost at effort ultra with their instruction, and auto takes them", () => {
    for (const verb of ['teamwork', 'boost'] as const) {
      for (const engine of ['codex', 'codex-app']) {
        expect(resolveModeRoute({ verb, route: 'native' }, ctx(engine))).toMatchObject({
          kind: 'native',
          effort: 'ultra',
          instruction: expect.stringContaining('spawn_agent'),
        });
      }
      // From another engine, a child on Codex at the same effort.
      expect(resolveModeRoute({ verb, route: 'codex' }, ctx('claude'))).toMatchObject({
        kind: 'source',
        engine: 'codex',
        effort: 'ultra',
      });
      // Verified: auto takes Codex's own, read-only sessions too.
      expect(route('codex', { verb })).toBe('native codex');
      expect(route('codex-app', { verb })).toBe('native codex-app');
    }
  });
  it("native for a goal is the engine's own loop, where it has one", () => {
    expect(route('grok', { verb: 'goal', route: 'native' })).toBe('native grok');
    expect(route('codex-app', { verb: 'goal', route: 'native' })).toBe('native codex-app');
    expect(() => route('codex', { verb: 'goal', route: 'native' })).toThrow(/codex has no native goal/);
  });
  it('clawo forces clawo’s route', () => {
    expect(route('agy', { verb: 'boost', route: 'clawo' })).toBe('clawo agy');
    expect(route('claude', { verb: 'review', route: 'clawo' })).toBe('clawo claude');
  });
  it("an engine forces that engine's native entry, and refuses one without", () => {
    expect(route('claude', { verb: 'swarm', route: 'agy' })).toBe('source agy');
    expect(route('claude', { verb: 'boost', route: 'agy:gemini-3.8-flash' })).toBe('source agy:gemini-3.8-flash');
    expect(route('agy', { verb: 'review', route: 'codex' })).toBe('source codex');
    expect(route('claude', { verb: 'deep-research', route: 'acp:grok' })).toBe('source acp:grok');
    expect(() => route('claude', { verb: 'swarm', route: 'codex' })).toThrow(/codex has no native swarm to call/);
    expect(() => route('claude', { verb: 'boost', route: 'acp:kimi-code' })).toThrow(/acp:kimi-code has no native/);
  });
  it('naming the session’s own engine without a model is its native route', () => {
    expect(route('agy', { verb: 'boost', route: 'agy' })).toBe('native agy');
    expect(route('agy', { verb: 'boost', route: 'agy:gemini-3.8-flash' })).toBe('source agy:gemini-3.8-flash');
  });
  it('refuses a source the session may not delegate to, and a writing entry in a read-only session', () => {
    expect(() => route('codex', { verb: 'boost', route: 'agy' }, { allowedEngines: ['claude'] })).toThrow(
      /delegates only to claude/,
    );
    expect(() => route('codex', { verb: 'teamwork', route: 'agy' }, { readOnly: true })).toThrow(
      /writes outside the sandbox of a read-only session/,
    );
    expect(() => route('agy', { verb: 'teamwork', route: 'native' }, { readOnly: true })).toThrow(/read-only/);
    expect(route('codex', { verb: 'boost', route: 'agy' }, { readOnly: true })).toBe('source agy');
  });
  it('is not held to a quota reading', () => {
    expect(route('codex', { verb: 'boost', route: 'agy' }, { quotaExhausted: () => true })).toBe('source agy');
  });
  it('refuses a route it cannot read', () => {
    expect(() => route('claude', { verb: 'boost', route: 'nowhere' })).toThrow(/route must be auto, native, clawo/);
  });
});

describe('a mode that lands on a branch of its own (worktree)', () => {
  it("takes clawo's route under auto, the only one that can", () => {
    expect(route('agy', { verb: 'boost', worktree: true })).toBe('clawo agy');
    expect(resolveModeRoute({ verb: 'boost', worktree: true }, ctx('codex')).reason).toContain('worktree');
  });
  it('means nothing to a mode that only reads, or in a session that only reads: the route is as without it', () => {
    // Codex's own review sees the working tree; a worktree of HEAD would show it none of the change.
    expect(route('codex', { verb: 'review', worktree: true })).toBe('native codex');
    expect(route('claude', { verb: 'deep-research', worktree: true })).toBe('source acp:grok');
    expect(route('agy', { verb: 'boost', worktree: true }, { readOnly: true })).toBe('native agy');
    expect(route('codex', { verb: 'review', route: 'native', worktree: true })).toBe('native codex');
  });
  it('is refused on a route that works in the session’s directory', () => {
    expect(() => route('agy', { verb: 'boost', route: 'native', worktree: true })).toThrow(/worktree runs on clawo/);
    expect(() => route('codex', { verb: 'boost', route: 'agy', worktree: true })).toThrow(/worktree runs on clawo/);
    expect(route('codex', { verb: 'boost', route: 'clawo', worktree: true })).toBe('clawo codex');
  });
});

describe('a declarative WorkflowSpec given as workflow', () => {
  const workflow = { name: 'w', nodes: [{ id: 'a', kind: 'agent', prompt: 'p' }] };
  it("runs on clawo's route under auto, whatever the engine runs natively", () => {
    // Claude Code's ultracode and the auto source take a saved workflow by name, not a spec.
    for (const engine of ['claude', 'codex', 'agy', 'grok', 'cursor', 'opencode']) {
      expect(route(engine, { verb: 'workflow', workflow })).toBe(`clawo ${engine}`);
    }
    expect(route('claude', { verb: 'workflow', workflow }, { readOnly: true })).toBe('clawo claude');
    // Before the defaults file's route, which names an engine that would drop it.
    expect(route('codex', { verb: 'workflow', workflow }, { defaults: { workflow: { route: 'claude' } } })).toBe(
      'clawo codex',
    );
  });
  it('is refused on a native or source route, which would drop it', () => {
    expect(() => route('claude', { verb: 'workflow', route: 'native', workflow })).toThrow(
      /declarative WorkflowSpec runs on clawo's route, not on route 'native'/,
    );
    expect(() => route('codex', { verb: 'workflow', route: 'claude', workflow })).toThrow(/runs on clawo's route/);
  });
});

describe('a verb clawo has no version of', () => {
  it('is refused under auto when nothing else runs it, rather than sent to clawo', () => {
    // A saved workflow by name, with Claude Code out of reach: no engine runs it, and clawo runs only a spec.
    expect(() => route('codex', { verb: 'workflow', workflow: 'migrate' }, { allowedEngines: ['codex'] })).toThrow(
      /workflow has no route here: no verified native workflow on codex or claude, and the saved workflow 'migrate' runs natively/,
    );
    expect(() => route('codex', { verb: 'workflow' }, { quotaExhausted: (e) => e === 'claude' })).toThrow(
      /workflow has no route here/,
    );
  });
  it("is refused on route clawo, with clawo's reason", () => {
    expect(() => route('claude', { verb: 'workflow', route: 'clawo', workflow: 'migrate' })).toThrow(
      /the saved workflow 'migrate' runs natively/,
    );
    expect(() => route('claude', { verb: 'swarm', route: 'clawo' }, { readOnly: true })).toThrow(
      /swarm's workers write/,
    );
  });
  it("runs a swarm on clawo's route, clawo's own swarm", () => {
    expect(route('codex', { verb: 'swarm' })).toBe('clawo codex');
    expect(route('claude', { verb: 'swarm', route: 'clawo' })).toBe('clawo claude');
  });
});
