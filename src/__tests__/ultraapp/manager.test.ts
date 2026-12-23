import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { UltraappManager } from '../../ultraapp/manager.js';
import { UltraappStore } from '../../ultraapp/store.js';
import { listVersions } from '../../ultraapp/versions.js';
import { completeSpec } from './complete-spec.js';
import { resolveAlias } from '../../models.js';

interface FakeSession {
  send: ReturnType<typeof vi.fn>;
}

function fakeSessionManager(reply: string) {
  const session: FakeSession = {
    send: vi.fn().mockResolvedValue({ output: reply, requestId: 'r' }),
  };
  return {
    // Echo the requested session name so narrator-<runId> doesn't collide
    // with the interview session's name.
    startSession: vi.fn().mockImplementation(async (cfg: { name?: string }) => ({ name: cfg.name ?? 'ultraapp-r1' })),
    sendMessage: (_name: string, msg: string) => session.send(msg),
    stopSession: vi.fn().mockResolvedValue(undefined),
    _session: session,
  };
}

/**
 * Build-stage contracts for the tests.
 *
 * The build stage is the ordinary `verifier` node now, so what used to be
 * "stub the fix-on-failure module" is "declare a contract" — which is closer to
 * how a caller actually configures it, and keeps the node under test real.
 */
const PASSING_BUILD = {
  id: 'test-build',
  checks: [{ id: 'exists', required: true, spec: { type: 'file' as const, path: '.', exists: true } }],
};

function questionReply(): string {
  return '```question\n{"question":"hi","options":[{"label":"a","value":"a"}],"recommended":"a","freeformAccepted":true}\n```';
}

/** A version on disk as a finished build leaves it; deployed when `deployedAt` is given. */
function writeVersion(
  store: UltraappStore,
  id: string,
  version: string,
  opts: { deployedAt?: string; port?: number; files?: Record<string, string> } = {},
): string {
  const dir = path.join(store.versionsDir(id), version);
  const worktreePath = path.join(dir, 'codebase');
  fs.mkdirSync(worktreePath, { recursive: true });
  for (const [f, c] of Object.entries(opts.files ?? {})) fs.writeFileSync(path.join(worktreePath, f), c);
  const deploy = opts.deployedAt
    ? {
        deployedAt: opts.deployedAt,
        deploy: {
          url: 'http://localhost:19000/forge/demo/',
          port: opts.port ?? 19101,
          containerName: `ultraapp-demo-${version}`,
          imageTag: `ultraapp/demo:${version}`,
        },
      }
    : {};
  fs.writeFileSync(
    path.join(dir, 'artifact.json'),
    JSON.stringify({ worktreePath, builtAt: '2026-10-01T00:00:00.000Z', ...deploy }),
  );
  return worktreePath;
}

function fakeRouter() {
  return {
    register: vi.fn(),
    deregister: vi.fn(),
    list: () => [] as Array<{ slug: string; port: number }>,
    port: () => 19000,
  };
}

/** Stub both runtimes, so a test can see which one the manager drove. */
async function stubRuntimes() {
  const host = await import('../../ultraapp/host-strategy.js');
  const docker = await import('../../ultraapp/docker.js');
  const ok = async () => ({ ok: true });
  const spies = {
    hostStart: vi.spyOn(host, 'hostStart').mockImplementation(ok),
    hostStop: vi.spyOn(host, 'hostStop').mockImplementation(ok),
    hostRm: vi.spyOn(host, 'hostRm').mockImplementation(ok),
    dockerStart: vi.spyOn(docker, 'dockerStart').mockImplementation(ok),
    dockerStop: vi.spyOn(docker, 'dockerStop').mockImplementation(ok),
    dockerRm: vi.spyOn(docker, 'dockerRm').mockImplementation(ok),
  };
  return { ...spies, restore: () => Object.values(spies).forEach((s) => s.mockRestore()) };
}

function cosmeticReply(): string {
  return '```classification\n{"class":"cosmetic","reason":"r","proposedAction":"swap color"}\n```';
}

describe('UltraappManager', () => {
  let tmp: string;
  let store: UltraappStore;
  // Tracked at suite scope so afterEach can drain background work before the
  // tmp dir is removed. Tests assign their manager to this slot in addition
  // to (or instead of) using a local `const mgr` binding.
  let activeMgr: UltraappManager | null = null;

  const savedWfDir = process.env.CLAWO_WF_DIR;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ua-mgr-'));
    store = new UltraappStore(tmp);
    // The build pipeline is a kernel run, so it writes to the run store. Point
    // that at the temp dir too, or a unit test scribbles in the developer's home.
    process.env.CLAWO_WF_DIR = path.join(tmp, 'wf');
    activeMgr = null;
  });
  afterEach(async () => {
    if (savedWfDir === undefined) delete process.env.CLAWO_WF_DIR;
    else process.env.CLAWO_WF_DIR = savedWfDir;
    // Drain in-flight driveTurn() chains (createRun + submitAnswer + addFile +
    // applySpecEdit all fire detached follow-up turns). Otherwise an in-flight
    // appendChat can race rmSync and surface as an unhandled ENOENT rejection
    // that vitest treats as a failure.
    if (activeMgr) await activeMgr.waitForIdle();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('createRun returns runId, persists initial state, starts session', async () => {
    const sm = fakeSessionManager(questionReply());
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    expect(id.startsWith('ua-')).toBe(true);
    expect(sm.startSession).toHaveBeenCalled();
    const state = await store.readState(id);
    expect(state.mode).toBe('interview');
  });

  it('createRun emits initial question via subscribe', async () => {
    const sm = fakeSessionManager(questionReply());
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const events: unknown[] = [];
    // Subscribe BEFORE createRun's background driveTurn fires
    const id = await mgr.createRun();
    mgr.subscribe(id, (ev) => events.push(ev));
    // Allow driveTurn microtask + send to complete
    await new Promise((r) => setTimeout(r, 50));
    const types = events.map((e) => (e as { type: string }).type);
    expect(types).toContain('question');
  });

  it('submitAnswer feeds the answer back into the session and emits next question', async () => {
    const replies = [
      '```question\n{"question":"q1","options":[{"label":"a","value":"a"}],"recommended":"a","freeformAccepted":true}\n```',
      '```question\n{"question":"q2","options":[{"label":"b","value":"b"}],"recommended":"b","freeformAccepted":true}\n```',
    ];
    let i = 0;
    const sm = {
      startSession: vi.fn().mockResolvedValue({ name: 'ultraapp-r1' }),
      sendMessage: vi.fn().mockImplementation(async () => ({ output: replies[i++], requestId: `r${i}` })),
      stopSession: vi.fn().mockResolvedValue(undefined),
    };
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    await new Promise((r) => setTimeout(r, 50));
    await mgr.submitAnswer(id, { value: 'a' });
    await new Promise((r) => setTimeout(r, 50));
    const chat = await store.readChat(id);
    const questions = chat.filter((c) => c.kind === 'question');
    expect(questions.length).toBe(2);
  });

  it('picks up a run created by an earlier process', async () => {
    const first = new UltraappManager({ store, sessionManager: fakeSessionManager(questionReply()) as never });
    const id = await first.createRun();
    await first.waitForIdle();

    // A restarted orchestrator: the same store on disk, nothing in memory.
    const sm = fakeSessionManager(questionReply());
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const events: Array<{ type: string }> = [];
    mgr.subscribe(id, (ev) => events.push(ev));
    await mgr.submitAnswer(id, { value: 'a' });
    await mgr.applySpecEdit(id, [{ op: 'replace', path: '/meta/name', value: 'after-restart' }]);
    await mgr.waitForIdle();

    // The interview session is started by name, which resumes its conversation.
    expect(sm.startSession).toHaveBeenCalledWith(expect.objectContaining({ name: `ultraapp-${id}` }));
    expect(sm._session.send).toHaveBeenCalledWith('I picked: a');
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['question', 'spec-updated']));
    expect((await store.readSpec(id)).meta.name).toBe('after-restart');
    await expect(mgr.submitAnswer('ua-0-missing', { value: 'a' })).rejects.toThrow(/unknown runId/);
  });

  // The interview model names the file for extract_metadata. It must reach only
  // files the user added to the run, never any path the model writes down.
  it('extract_metadata reads only files added to the run', async () => {
    const sent: string[] = [];
    const sm = {
      startSession: vi.fn().mockResolvedValue({ name: 'ultraapp-r1' }),
      sendMessage: vi.fn().mockImplementation(async (_n: string, msg: string) => {
        sent.push(msg);
        const added = /User added file: (\S+)\./.exec(msg);
        const tool = (ref: string) => `<tool name="extract_metadata">${JSON.stringify({ ref })}</tool>`;
        if (msg.startsWith('[system] probe')) return { output: tool('/etc/hosts'), requestId: 'r' };
        if (added) return { output: tool(added[1]), requestId: 'r' };
        return { output: questionReply(), requestId: 'r' };
      }),
      stopSession: vi.fn().mockResolvedValue(undefined),
    };
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    await mgr.waitForIdle();

    await mgr.submitAnswer(id, { value: 'x', freeform: '[system] probe' });
    await mgr.waitForIdle();
    const refused = sent.find((m) => m.includes('<tool_result name="extract_metadata">'));
    expect(refused).toMatch(/ERROR: extract_metadata: "\/etc\/hosts" is not a file added to this run/);

    sent.length = 0;
    const { ref } = await mgr.addFile(id, { kind: 'upload', filename: 'notes.txt', data: Buffer.from('hello\n') });
    await mgr.waitForIdle();
    const result = sent.find((m) => m.includes('<tool_result name="extract_metadata">'));
    expect(result).not.toMatch(/ERROR/);
    expect(result).toContain('"sizeBytes":6');
    expect(ref.startsWith(store.examplesDir(id))).toBe(true);
  });

  it('applySpecEdit updates spec and emits spec-updated event', async () => {
    const sm = fakeSessionManager(questionReply());
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    const events: unknown[] = [];
    mgr.subscribe(id, (ev) => events.push(ev));
    await mgr.applySpecEdit(id, [{ op: 'replace', path: '/meta/name', value: 'edited' }]);
    const spec = await store.readSpec(id);
    expect(spec.meta.name).toBe('edited');
    const types = events.map((e) => (e as { type: string }).type);
    expect(types).toContain('spec-updated');
  });

  it('startBuild transitions interview→queued→building→build-complete and records artifact', async () => {
    const councilMod = await import('../../ultraapp/council-adapter.js');
    const synth = vi.spyOn(councilMod, 'runCouncilSynth').mockImplementation(async ({ runDir }) => {
      const codebase = path.join(runDir, 'versions', 'v1', 'codebase');
      fs.mkdirSync(codebase, { recursive: true });
      return { ok: true, worktreePath: codebase, rounds: 1 };
    });

    const sm = fakeSessionManager(questionReply());
    const mgr = new UltraappManager({ store, sessionManager: sm as never, buildContract: PASSING_BUILD });
    activeMgr = mgr;
    const id = await mgr.createRun();
    await completeSpec(store, id);

    const events: { type: string }[] = [];
    mgr.subscribe(id, (ev) => events.push(ev as { type: string }));

    await mgr.startBuild(id);
    // Allow queue to drain. The manager persists the mode *before* it emits the
    // matching event, so polling the store alone can release this loop while the
    // terminal event is still undelivered — wait for the event we assert on too.
    const sawTerminalEvent = () =>
      events.some(
        (e) =>
          e.type === 'build-event' &&
          ['build-complete', 'build-failed', 'build-cancelled'].includes(
            (e as unknown as { event: { type: string } }).event.type,
          ),
      );
    for (let i = 0; i < 50; i++) {
      const s = await store.readState(id);
      if ((s.mode === 'build-complete' || s.mode === 'failed') && sawTerminalEvent()) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const finalState = await store.readState(id);
    expect(finalState.mode).toBe('build-complete');
    const arts = await store.readArtifacts(id);
    expect(arts.length).toBe(1);
    expect(arts[0].version).toBe('v1');

    const buildEvents = events
      .filter((e) => e.type === 'build-event')
      .map((e) => (e as unknown as { event: { type: string } }).event.type);
    expect(buildEvents).toContain('build-start');
    expect(buildEvents).toContain('council-consensus');
    expect(buildEvents).toContain('build-complete');

    // v0.4: a narrator session was spawned for the run and stopped after
    // build-complete; at least one narrator chat entry was written.
    const startedSessions = (sm.startSession as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: [{ name?: string }]) => c[0].name,
    );
    expect(startedSessions).toContainEqual(expect.stringMatching(`^narrator-${id}-`));
    // Narrator stop is fire-and-forget on terminal events; allow a tick.
    await new Promise((r) => setTimeout(r, 50));
    const stoppedSessions = (sm.stopSession as ReturnType<typeof vi.fn>).mock.calls.map((c: [string]) => c[0]);
    expect(stoppedSessions).toContainEqual(expect.stringMatching(`^narrator-${id}-`));
    const chat = await store.readChat(id);
    expect(chat.some((e) => e.kind === 'narrator')).toBe(true);

    synth.mockRestore();
  });

  it('startBuild with router runs deploy after build, transitions to done, emits app-url', async () => {
    const councilMod = await import('../../ultraapp/council-adapter.js');
    const synth = vi.spyOn(councilMod, 'runCouncilSynth').mockImplementation(async ({ runDir }) => {
      const codebase = path.join(runDir, 'versions', 'v1', 'codebase');
      fs.mkdirSync(codebase, { recursive: true });
      return { ok: true, worktreePath: codebase, rounds: 1 };
    });

    const fakeRouter = {
      register: vi.fn(),
      deregister: vi.fn(),
      list: () => [],
      port: () => 19000,
    } as never;
    const deployFn = vi.fn().mockResolvedValue({
      ok: true,
      url: 'http://localhost:19000/forge/demo/',
      port: 19101,
      containerName: 'ultraapp-demo-v1',
      imageTag: 'ultraapp/demo:v1',
    });

    const sm = fakeSessionManager(questionReply());
    const mgr = new UltraappManager({
      store,
      sessionManager: sm as never,
      router: fakeRouter,
      deployFn,
      buildContract: PASSING_BUILD,
      // Deploy-stage acceptance runs a headless browser against the deployed
      // URL; a stubbed deploy has none, so stub the checks the same way.
      runDeployChecksFn: async () => [],
    });
    activeMgr = mgr;
    const id = await mgr.createRun();

    await completeSpec(store, id);

    const events: { type: string }[] = [];
    mgr.subscribe(id, (ev) => events.push(ev as { type: string }));

    await mgr.startBuild(id);
    // `done` is persisted before the app-url event is emitted, so gate on both.
    for (let i = 0; i < 50; i++) {
      const s = await store.readState(id);
      const sawUrl = events.some((e) => e.type === 'app-url');
      if ((s.mode === 'done' && sawUrl) || s.mode === 'failed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const finalState = await store.readState(id);
    expect(finalState.mode).toBe('done');
    expect(deployFn).toHaveBeenCalledTimes(1);
    const arts = await store.readArtifacts(id);
    expect(arts[0].deploy?.url).toBe('http://localhost:19000/forge/demo/');
    const urlEvents = events.filter((e) => e.type === 'app-url');
    expect(urlEvents.length).toBe(1);

    synth.mockRestore();
  });

  it('startBuild marks failed when deploy fails', async () => {
    const councilMod = await import('../../ultraapp/council-adapter.js');
    const synth = vi.spyOn(councilMod, 'runCouncilSynth').mockImplementation(async ({ runDir }) => {
      const codebase = path.join(runDir, 'versions', 'v1', 'codebase');
      fs.mkdirSync(codebase, { recursive: true });
      return { ok: true, worktreePath: codebase, rounds: 1 };
    });

    const fakeRouter = {
      register: vi.fn(),
      deregister: vi.fn(),
      list: () => [],
      port: () => 19000,
    } as never;
    const deployFn = vi.fn().mockResolvedValue({ ok: false, reason: 'docker not running' });

    const sm = fakeSessionManager(questionReply());
    const mgr = new UltraappManager({
      store,
      sessionManager: sm as never,
      router: fakeRouter,
      deployFn,
      buildContract: PASSING_BUILD,
      // Deploy-stage acceptance runs a headless browser against the deployed
      // URL; a stubbed deploy has none, so stub the checks the same way.
      runDeployChecksFn: async () => [],
    });
    activeMgr = mgr;
    const id = await mgr.createRun();
    await completeSpec(store, id);
    await mgr.startBuild(id);
    for (let i = 0; i < 50; i++) {
      const s = await store.readState(id);
      if (s.mode === 'failed' || s.mode === 'done') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const s = await store.readState(id);
    expect(s.mode).toBe('failed');
    expect(s.failure).toMatch(/docker not running/);

    synth.mockRestore();
  });

  it('submitDoneModeMessage cosmetic branch invokes patcher and snapshots a new version', async () => {
    const sm = fakeSessionManager(
      '```classification\n{"class":"cosmetic","reason":"r","proposedAction":"swap color"}\n```',
    );
    // First setup: pretend the run is in 'done' mode with a v1 deploy artifact
    const mgr = new UltraappManager({ store, sessionManager: sm as never, buildContract: PASSING_BUILD });
    activeMgr = mgr;
    const id = await mgr.createRun();
    await store.setMode(id, 'done');
    const wt = path.join(store.runDirAbsolute(id), 'versions', 'v1', 'codebase');
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, 'app.css'), '.btn { color: blue; }\n');
    await store.recordBuildArtifact(id, { worktreePath: wt, version: 'v1' });
    await store.recordDeploy(id, 'v1', {
      url: 'http://localhost:19000/forge/demo/',
      port: 19101,
      containerName: 'ultraapp-demo-v1',
      imageTag: 'ultraapp/demo:v1',
    });

    // Stub the patcher to return a valid diff via session sendMessage replies.
    // We replace the canned reply between calls.
    const patcherMod = await import('../../ultraapp/patcher.js');
    const spy = vi.spyOn(patcherMod, 'runPatcher').mockResolvedValue({ ok: true, newWorktreePath: wt });

    await mgr.submitDoneModeMessage(id, 'make button green');
    await new Promise((r) => setTimeout(r, 50));

    // patcher was called and a v2 snapshot now exists
    expect(spy).toHaveBeenCalledTimes(1);
    const versionsDir = store.versionsDir(id);
    expect(fs.existsSync(path.join(versionsDir, 'v2', 'artifact.json'))).toBe(true);
    spy.mockRestore();
  });

  it('runs the interview and patcher on the current Opus and the classifier on the current Haiku', async () => {
    const sm = fakeSessionManager(
      '```classification\n{"class":"cosmetic","reason":"r","proposedAction":"swap color"}\n```',
    );
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    await store.setMode(id, 'done');
    const wt = path.join(store.runDirAbsolute(id), 'versions', 'v1', 'codebase');
    fs.mkdirSync(wt, { recursive: true });
    await store.recordBuildArtifact(id, { worktreePath: wt, version: 'v1' });
    const patcherMod = await import('../../ultraapp/patcher.js');
    const spy = vi.spyOn(patcherMod, 'runPatcher').mockImplementation(async (a) => {
      await a.llmCall('diff please');
      return { ok: false, reason: 'stubbed' };
    });
    try {
      await mgr.submitDoneModeMessage(id, 'make button green');
    } finally {
      spy.mockRestore();
    }
    const models = new Map(
      (sm.startSession as ReturnType<typeof vi.fn>).mock.calls.map((c: [{ name: string; model: string }]) => [
        c[0].name.replace(/-ua-.*$/, ''),
        resolveAlias(c[0].model),
      ]),
    );
    expect(models.get('ultraapp')).toBe(resolveAlias('opus'));
    expect(models.get('patcher')).toBe(resolveAlias('opus'));
    expect(models.get('classifier')).toBe(resolveAlias('haiku'));
  });

  it('submitDoneModeMessage spec-delta branch flips mode back to interview', async () => {
    const sm = fakeSessionManager(
      '```classification\n{"class":"spec-delta","reason":"r","proposedAction":"focused"}\n```',
    );
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    await store.setMode(id, 'done');
    await mgr.submitDoneModeMessage(id, 'add a thumbnail step');
    await new Promise((r) => setTimeout(r, 50));
    const s = await store.readState(id);
    expect(s.mode).toBe('interview');
  });

  /** Sessions that are gone once stopped or unloaded, as in the session manager. */
  function liveSessions(reply: (name: string, msg: string) => string) {
    const live = new Set<string>();
    return {
      live,
      startSession: vi.fn().mockImplementation(async (cfg: { name: string }) => {
        live.add(cfg.name);
        return { name: cfg.name };
      }),
      sendMessage: vi.fn().mockImplementation(async (name: string, msg: string) => {
        if (!live.has(name)) throw new Error(`Session '${name}' not found`);
        return { output: reply(name, msg) };
      }),
      stopSession: vi.fn().mockImplementation(async (name: string) => void live.delete(name)),
    };
  }
  const classified = (c: string) => `\`\`\`classification\n{"class":"${c}","reason":"r","proposedAction":"p"}\n\`\`\``;

  it("the interviewer's reply to spec-delta feedback is handled: its edits, its question, an immediate end", async () => {
    const edit = '<tool name="update_spec">[{"op":"replace","path":"/meta/title","value":"Delta"}]</tool>\n';
    let answer = edit + questionReply();
    const sm = liveSessions((name, msg) => {
      if (name.startsWith('classifier-')) return classified('spec-delta');
      return msg.includes('previously-deployed') ? answer : questionReply();
    });
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    await mgr.waitForIdle();
    await store.setMode(id, 'done');
    const events: string[] = [];
    mgr.subscribe(id, (ev) => events.push(ev.type));
    await mgr.submitDoneModeMessage(id, 'also output a thumbnail');
    await mgr.waitForIdle();
    expect(events).toContain('question');
    expect((await store.readSpec(id)).meta.title).toBe('Delta');
    expect((await store.readState(id)).mode).toBe('interview');

    answer = 'Nothing to ask.\n[INTERVIEW: COMPLETE]';
    const build = vi.spyOn(mgr, 'startBuild').mockResolvedValue();
    await store.setMode(id, 'done');
    await mgr.submitDoneModeMessage(id, 'rename the output');
    await mgr.waitForIdle();
    expect(build).toHaveBeenCalledWith(id);
  });

  it('classifies each message on a session of its own, and stays done when that fails', async () => {
    let broken = false;
    const sm = liveSessions((name) => {
      if (!name.startsWith('classifier-')) return questionReply();
      if (broken) throw new Error('rate limited');
      return classified('structural');
    });
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    await store.setMode(id, 'done');
    await mgr.submitDoneModeMessage(id, 'one');
    expect([...sm.live].filter((n) => n.startsWith('classifier-'))).toEqual([]);
    broken = true;
    await mgr.submitDoneModeMessage(id, 'two');
    const last = (await store.readChat(id)).at(-1);
    expect(last).toMatchObject({ kind: 'error', text: expect.stringMatching(/nothing was changed: rate limited/) });
    expect((await store.readState(id)).mode).toBe('done');
    expect([...sm.live].filter((n) => n.startsWith('classifier-'))).toEqual([]);
  });

  /** How the session manager reports a turn the engine failed: a resolved send with `error`. */
  const engineFailure = { output: "You've hit your weekly limit", error: "You've hit your weekly limit" };

  it('a classifier or patcher turn the engine failed changes nothing and says why', async () => {
    let failing = 'classifier-';
    const sm = liveSessions((name) => (name.startsWith('classifier-') ? classified('cosmetic') : questionReply()));
    const send = sm.sendMessage.getMockImplementation()!;
    sm.sendMessage.mockImplementation(async (name: string, msg: string) =>
      name.startsWith(failing) ? engineFailure : send(name, msg),
    );
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    await mgr.waitForIdle();
    await store.setMode(id, 'done');
    writeVersion(store, id, 'v1', { deployedAt: '2026-10-01T00:00:00.000Z' });
    for (const [name, text] of [
      ['classifier-', /nothing was changed: You've hit/],
      ['patcher-', /^Patcher failed: You've hit/],
    ] as const) {
      failing = name;
      await mgr.submitDoneModeMessage(id, 'make it blue');
      expect((await store.readChat(id)).at(-1)).toMatchObject({ kind: 'error', text: expect.stringMatching(text) });
      expect((await store.readState(id)).mode).toBe('done');
      expect(fs.readdirSync(store.versionsDir(id))).toEqual(['v1']);
    }
  });

  it('spec-delta feedback whose interview turn fails leaves the run done, and can be sent again', async () => {
    let fail: (() => { output: string; error?: string }) | undefined;
    const sm = liveSessions((name) => (name.startsWith('classifier-') ? classified('spec-delta') : questionReply()));
    const send = sm.sendMessage.getMockImplementation()!;
    sm.sendMessage.mockImplementation(async (name: string, msg: string) =>
      fail && name.startsWith('ultraapp-') ? fail() : send(name, msg),
    );
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    await mgr.waitForIdle();
    await store.setMode(id, 'done');
    for (const [how, text] of [
      [
        () => {
          throw new Error('engine crashed');
        },
        '[error] engine crashed',
      ],
      [() => engineFailure, "[error] You've hit your weekly limit"],
    ] as const) {
      fail = how;
      await mgr.submitDoneModeMessage(id, 'also output a thumbnail');
      await mgr.waitForIdle();
      expect((await store.readState(id)).mode).toBe('done');
      expect((await store.readChat(id)).at(-1)).toMatchObject({ kind: 'error', text });
    }
    fail = undefined;
    await mgr.submitDoneModeMessage(id, 'also output a thumbnail');
    await mgr.waitForIdle();
    expect(sm.sendMessage.mock.calls.at(-1)![1]).toMatch(/previously-deployed[\s\S]*also output a thumbnail/);
    expect((await store.readState(id)).mode).toBe('interview');
  });

  it("an interview turn the engine failed is an error, not the interviewer's reply", async () => {
    const sm = liveSessions(() => questionReply());
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    await mgr.waitForIdle();
    sm.sendMessage.mockResolvedValue(engineFailure);
    await mgr.submitAnswer(id, { value: 'a' });
    await mgr.waitForIdle();
    expect((await store.readChat(id)).slice(-2)).toMatchObject([
      { role: 'user' },
      { role: 'system', kind: 'error', text: "[error] You've hit your weekly limit" },
    ]);
  });

  it('an interview session unloaded while idle is started again, once, and the answer reaches it', async () => {
    const sm = liveSessions(() => questionReply());
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    await mgr.waitForIdle();
    sm.live.clear();
    sm.startSession.mockClear();
    await Promise.all([mgr.submitAnswer(id, { value: 'a' }), mgr.submitAnswer(id, { value: 'b' })]);
    await mgr.waitForIdle();
    expect(sm.startSession).toHaveBeenCalledTimes(1);
    const chat = await store.readChat(id);
    expect(chat.filter((e) => e.kind === 'question')).toHaveLength(3);
    expect(chat.filter((e) => e.kind === 'error')).toEqual([]);
  });

  it('a failed interview turn is kept in the chat, and is not sent twice', async () => {
    let broken = false;
    const sm = liveSessions(() => {
      if (broken) throw new Error('engine crashed');
      return questionReply();
    });
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    await mgr.waitForIdle();
    broken = true;
    sm.sendMessage.mockClear();
    await mgr.submitAnswer(id, { value: 'a' });
    await mgr.waitForIdle();
    expect(sm.sendMessage).toHaveBeenCalledTimes(1);
    expect((await store.readChat(id)).at(-1)).toMatchObject({ kind: 'error', text: '[error] engine crashed' });
  });

  it('submitDoneModeMessage structural branch posts a "start fresh" narrator note', async () => {
    const sm = fakeSessionManager(
      '```classification\n{"class":"structural","reason":"r","proposedAction":"new run"}\n```',
    );
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    await store.setMode(id, 'done');
    await mgr.submitDoneModeMessage(id, 'this is a totally different app');
    await new Promise((r) => setTimeout(r, 50));
    const chat = await store.readChat(id);
    const narration = chat.find((e) => e.kind === 'narrator' && /\+ New|fresh ultraapp/i.test(e.text));
    expect(narration).toBeTruthy();
    // Mode unchanged
    const s = await store.readState(id);
    expect(s.mode).toBe('done');
  });

  it('submitDoneModeMessage outside done mode falls through to submitAnswer', async () => {
    const sm = fakeSessionManager(questionReply());
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    // Mode is interview, not done
    await mgr.submitDoneModeMessage(id, 'hi');
    await new Promise((r) => setTimeout(r, 50));
    const chat = await store.readChat(id);
    expect(chat.some((e) => e.kind === 'answer' && e.text.includes('hi'))).toBe(true);
  });

  it('setModeForDelta + interview-complete auto-fires startBuild (no manual click required)', async () => {
    // Mock the heavy build pipeline so this test, which only verifies the
    // INTERVIEW-COMPLETE → startBuild handoff, doesn't actually spawn real
    // council subprocesses + git worktrees. Without this, the council was
    // still writing into <tmp>/.../council-project/.git while afterEach
    // rmSync'd the tmp dir, causing flaky ENOTEMPTY teardown failures
    // in CI (race between rmSync and the live git workers).
    const councilMod = await import('../../ultraapp/council-adapter.js');
    const synth = vi
      .spyOn(councilMod, 'runCouncilSynth')
      .mockResolvedValue({ ok: false, reason: 'mocked — skipping build', rounds: 0 });

    // Set up a fake session whose sendMessage replies with a [COMPLETE]
    // marker every call EXCEPT the first (the kickoff at createRun must be
    // a question, otherwise the run ends before we can drive it).
    let calls = 0;
    const sm = {
      startSession: vi.fn().mockImplementation(async (cfg: { name?: string }) => ({ name: cfg.name ?? 'ultraapp-r1' })),
      sendMessage: vi.fn().mockImplementation(async () => {
        calls++;
        if (calls === 1) return { output: questionReply() };
        return { output: 'Spec delta done.\n[INTERVIEW: COMPLETE]' };
      }),
      stopSession: vi.fn().mockResolvedValue(undefined),
    };
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    // Wait for kickoff driveTurn to consume reply 1
    await new Promise((r) => setTimeout(r, 50));
    // Hand-write a strict-valid spec directly so startBuild won't reject
    await completeSpec(store, id);
    // Mark as done (post-deploy state) so setModeForDelta makes sense
    await store.setMode(id, 'done');
    await mgr.setModeForDelta(id);
    // Drive a turn — the next reply is [INTERVIEW: COMPLETE] which should
    // auto-fire startBuild because deltaPending is set.
    await mgr.submitAnswer(id, { value: 'go' });
    for (let k = 0; k < 30; k++) {
      const s = await store.readState(id);
      if (s.mode === 'queued' || s.mode === 'building' || s.mode === 'build-complete') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const finalState = await store.readState(id);
    // 'failed' is also acceptable: the mocked council returns ok:false,
    // so once startBuild dispatches the build pipeline correctly, it may
    // race past queued → failed before our 30-iter polling loop catches it.
    // The contract this test guards is "auto-fired startBuild" (mode left
    // 'done'); the exact terminal state isn't load-bearing.
    expect(['queued', 'building', 'build-complete', 'failed']).toContain(finalState.mode);
    synth.mockRestore();
  });

  it('startBuild rejects when strict spec validation fails (cross-ref to undeclared input)', async () => {
    const sm = fakeSessionManager(questionReply());
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    // Drive a spec into a state that passes lax shape but fails strict cross-ref:
    // a pipeline step references an input that was never declared.
    await mgr.applySpecEdit(id, [
      { op: 'replace', path: '/meta/name', value: 'demo' },
      {
        op: 'add',
        path: '/pipeline/steps/-',
        value: {
          id: 's1',
          description: 'noop',
          inputs: ['inputs.notdeclared'],
          outputs: ['out'],
          hints: {},
          validates: { outputType: 'text' },
        },
      },
    ]);
    // Lax check let it land on disk; strict check at startBuild should reject.
    await expect(mgr.startBuild(id)).rejects.toThrow(/unknown ref/i);
    const state = await store.readState(id);
    // Mode unchanged (still 'interview'); no transition to 'queued'
    expect(state.mode).toBe('interview');
  });

  it('startBuild marks failed when council fails', async () => {
    const councilMod = await import('../../ultraapp/council-adapter.js');
    const synth = vi
      .spyOn(councilMod, 'runCouncilSynth')
      .mockResolvedValue({ ok: false, reason: 'no consensus', rounds: 8 });

    const sm = fakeSessionManager(questionReply());
    const mgr = new UltraappManager({ store, sessionManager: sm as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    await completeSpec(store, id);
    await mgr.startBuild(id);
    for (let i = 0; i < 50; i++) {
      const s = await store.readState(id);
      if (s.mode === 'failed' || s.mode === 'build-complete') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const s = await store.readState(id);
    expect(s.mode).toBe('failed');
    expect(s.failure).toMatch(/no consensus/);
    synth.mockRestore();
  });

  it('submitAnswer refuses an answer with neither value nor freeform', async () => {
    const mgr = new UltraappManager({ store, sessionManager: fakeSessionManager(questionReply()) as never });
    activeMgr = mgr;
    const id = await mgr.createRun();
    for (const answer of [{}, { value: '' }, { value: ' ', freeform: ' ' }]) {
      await expect(mgr.submitAnswer(id, answer as never)).rejects.toThrow(/requires value or freeform/);
    }
    expect((await store.readChat(id)).filter((e) => e.kind === 'answer')).toEqual([]);
  });

  describe('starting a build', () => {
    let finish: Array<() => void>;
    let synth: { mockRestore(): void; mock: { calls: unknown[][] } };
    let mgr: UltraappManager;

    beforeEach(async () => {
      finish = [];
      const councilMod = await import('../../ultraapp/council-adapter.js');
      synth = vi.spyOn(councilMod, 'runCouncilSynth').mockImplementation(async () => {
        await new Promise<void>((r) => finish.push(r));
        return { ok: false, reason: 'stubbed', rounds: 1 };
      });
      mgr = newManager();
      activeMgr = mgr;
    });
    afterEach(async () => {
      const queue = (mgr as unknown as { buildQueue: { idle(): Promise<void>; stop(): void } }).buildQueue;
      const drain = setInterval(() => finish.splice(0).forEach((f) => f()), 5);
      await queue.idle();
      clearInterval(drain);
      queue.stop();
      synth.mockRestore();
    });

    function newManager(opts: Partial<ConstructorParameters<typeof UltraappManager>[0]> = {}): UltraappManager {
      return new UltraappManager({ store, sessionManager: fakeSessionManager(questionReply()) as never, ...opts });
    }
    /** The manager under test, with other options: the queue has one owner, so the first gives it up. */
    function replaceManager(opts: Parameters<typeof newManager>[0]): void {
      (mgr as unknown as { buildQueue: { stop(): void } }).buildQueue.stop();
      fs.rmSync(path.join(tmp, 'build-queue.json'));
      mgr = newManager(opts);
      activeMgr = mgr;
    }
    async function readyRun(name: string): Promise<string> {
      const id = await mgr.createRun();
      await completeSpec(store, id, name);
      return id;
    }
    const position = (id: string) =>
      (mgr as unknown as { buildQueue: { position(runId: string): number } }).buildQueue.position(id);
    const mode = async (id: string) => (await store.readState(id)).mode;

    it('is refused for an unfinished spec, naming what is missing', async () => {
      const id = await mgr.createRun();
      await expect(mgr.startBuild(id)).rejects.toThrow(/missing meta\.name.*inputs\[0\].*pipeline\.steps\[0\]/);
      expect(await mode(id)).toBe('interview');
      expect(position(id)).toBe(-1);
    });

    it('queues a waiting run once, and refuses the run being built without touching its mode', async () => {
      const a = await readyRun('app-a');
      const b = await readyRun('app-b');
      await mgr.startBuild(a);
      await vi.waitFor(async () => expect(await mode(a)).toBe('building'));
      await Promise.all([mgr.startBuild(b), mgr.startBuild(b)]);
      await mgr.startBuild(b);
      const queued = JSON.parse(fs.readFileSync(path.join(tmp, 'build-queue.json'), 'utf8'));
      expect(queued).toMatchObject({ current: a, pending: [b] });
      expect((await store.readChat(b)).filter((e) => e.text === 'Build queued.')).toHaveLength(1);

      await expect(mgr.startBuild(a)).rejects.toThrow(/already in progress/);
      expect(await mode(a)).toBe('building');
    });

    it('marks a cancelled waiting build cancelled', async () => {
      const a = await readyRun('app-a');
      const b = await readyRun('app-b');
      await mgr.startBuild(a);
      await mgr.startBuild(b);
      expect(await mode(b)).toBe('queued');
      await mgr.cancelBuild(b);
      expect(await mode(b)).toBe('cancelled');
    });

    it('cancelled while running and started again, is shown as queued until its turn', async () => {
      const a = await readyRun('app-a');
      const b = await readyRun('app-b');
      await mgr.startBuild(a);
      await vi.waitFor(() => expect(finish).toHaveLength(1));
      await mgr.startBuild(b);
      await mgr.cancelBuild(a);
      await mgr.startBuild(a);
      finish.splice(0).forEach((f) => f());
      await vi.waitFor(async () => expect(await mode(b)).toBe('building'));
      expect(position(a)).toBe(1);
      expect(await mode(a)).toBe('queued');
    });

    it('two runs of one name started together: the second is refused', async () => {
      const a = await readyRun('same-app');
      const b = await readyRun('same-app');
      const r = await Promise.allSettled([mgr.startBuild(a), mgr.startBuild(b)]);
      expect(r).toMatchObject([
        { status: 'fulfilled' },
        { status: 'rejected', reason: { message: expect.stringContaining(`already used by run ${a}`) } },
      ]);
    });

    it('is over once its pipeline ends, however long the narrator writes', async () => {
      const sm = fakeSessionManager(questionReply());
      const reply = sm.sendMessage;
      const narrating: Array<() => void> = [];
      let slow = true;
      sm.sendMessage = async (name: string, msg: string) => {
        if (name.startsWith('narrator-') && slow) await new Promise<void>((r) => narrating.push(r));
        return reply(name, msg);
      };
      replaceManager({ sessionManager: sm as never });
      const id = await readyRun('app-a');
      await mgr.startBuild(id);
      await vi.waitFor(() => expect(finish).toHaveLength(1));
      finish.splice(0).forEach((f) => f());
      await vi.waitFor(() => expect(narrating).toHaveLength(1));
      await vi.waitFor(() => expect(position(id)).toBe(-1));
      expect(JSON.parse(fs.readFileSync(path.join(tmp, 'build-queue.json'), 'utf8')).current).toBeNull();
      await mgr.startBuild(id);
      await vi.waitFor(() => expect(finish).toHaveLength(1));
      slow = false;
      narrating.forEach((f) => f());
      const names = sm.startSession.mock.calls.map((c) => c[0].name).filter((n) => n.startsWith('narrator-'));
      expect(new Set(names).size).toBe(2);
    });

    it('cancelled before its workflow run exists, never starts one', async () => {
      const sm = fakeSessionManager(questionReply());
      let narratorUp!: () => void;
      sm.startSession.mockImplementation(async (cfg: { name: string }) => {
        if (cfg.name.startsWith('narrator-')) await new Promise<void>((r) => (narratorUp = r));
        return { name: cfg.name };
      });
      replaceManager({ sessionManager: sm as never });
      const id = await readyRun('app-a');
      const events: string[] = [];
      mgr.subscribe(id, (ev) => ev.type === 'build-event' && events.push(ev.event.type));
      await mgr.startBuild(id);
      await vi.waitFor(() => expect(narratorUp).toBeDefined());
      await mgr.cancelBuild(id);
      narratorUp();
      await vi.waitFor(async () => expect(await mode(id)).toBe('cancelled'));
      await vi.waitFor(() => expect(sm.stopSession).toHaveBeenCalledWith(expect.stringMatching(`^narrator-${id}-`)));
      expect(events).toEqual(['build-cancelled']);
      expect(synth.mock.calls).toEqual([]);
    });

    it('deleting the run stops the council in the middle of its round', async () => {
      synth.mockRestore();
      const turns = new Map<string, (e: Error) => void>();
      const sm = fakeSessionManager(questionReply());
      const seat = (name: string) => /-agent-[ABC]-r\d+$/.test(name);
      const reply = sm.sendMessage;
      sm.sendMessage = (name: string, msg: string) =>
        seat(name) ? new Promise((_, reject) => turns.set(name, reject)) : reply(name, msg);
      sm.stopSession.mockImplementation(async (name: string) => turns.get(name)?.(new Error('stopped')));
      replaceManager({ sessionManager: sm as never });
      const id = await readyRun('app-a');
      await mgr.startBuild(id);
      await vi.waitFor(() => expect(turns.size).toBe(3), { timeout: 10_000 });
      expect(await mgr.deleteRun(id)).toEqual({ ok: true });
      expect(position(id)).toBe(-1);
      await mgr.waitForIdle();
      expect(turns.size).toBe(3);
      expect(fs.existsSync(store.runDirAbsolute(id))).toBe(false);
    }, 30_000);

    it('a failed deploy is narrated, and its reason is in the chat whatever the narrator does', async () => {
      synth.mockRestore();
      const councilMod = await import('../../ultraapp/council-adapter.js');
      synth = vi.spyOn(councilMod, 'runCouncilSynth').mockImplementation(async (a) => {
        fs.mkdirSync(a.codebaseDir!, { recursive: true });
        return { ok: true, worktreePath: a.codebaseDir, rounds: 1 };
      }) as never;
      const sm = fakeSessionManager(questionReply());
      const narrated: string[] = [];
      const reply = sm.sendMessage;
      sm.sendMessage = async (name: string, msg: string) => {
        if (!name.startsWith('narrator-')) return reply(name, msg);
        narrated.push(msg);
        throw new Error('narrator down');
      };
      replaceManager({
        sessionManager: sm as never,
        router: fakeRouter() as never,
        buildContract: PASSING_BUILD,
        deployFn: async () => ({ ok: false, reason: 'app never came up' }),
      });
      const id = await readyRun('app-a');
      await mgr.startBuild(id);
      await vi.waitFor(() => expect(narrated.join()).toContain('app never came up'), { timeout: 5000 });
      await mgr.waitForIdle();
      const errors = (await store.readChat(id)).filter((e) => e.kind === 'error').map((e) => e.text);
      expect(errors).toEqual([expect.stringMatching(/^Build failed \(orchestrator\): .*app never came up/)]);
    });

    it('is refused, and leaves the mode alone, while another process owns the queue', async () => {
      const id = await readyRun('app-a');
      fs.writeFileSync(
        path.join(tmp, 'build-queue.json'),
        JSON.stringify({
          pending: [],
          current: null,
          owner: { ownerId: 'other', pid: 1, renewedAt: new Date().toISOString() },
        }),
      );
      await expect(newManager().startBuild(id)).rejects.toThrow(/owned by other/);
      expect(await mode(id)).toBe('interview');
      expect((await store.readChat(id)).some((e) => e.text === 'Build queued.')).toBe(false);
    });

    it('is refused when another run has the app name deployed or waiting to build', async () => {
      const first = await readyRun('app-a');
      const waiting = await readyRun('app-b');
      await mgr.startBuild(first);
      await mgr.startBuild(waiting);
      const second = await readyRun('app-b');
      await expect(mgr.startBuild(second)).rejects.toThrow(new RegExp(`'app-b' is already used by run ${waiting}`));

      const deployed = await readyRun('demo');
      writeVersion(store, deployed, 'v1', { deployedAt: '2026-10-01T00:00:00.000Z' });
      const third = await readyRun('demo');
      await expect(mgr.startBuild(third)).rejects.toThrow(new RegExp(`'demo' is already used by run ${deployed}`));
      expect(await mode(third)).toBe('interview');
      // The run that has the name can be rebuilt.
      await mgr.startBuild(deployed);
    });

    it('a deploy is refused when another run took the name in the meantime', async () => {
      const deployFn = vi.fn();
      const withRouter = newManager({ router: fakeRouter() as never, deployFn });
      const other = await readyRun('demo');
      writeVersion(store, other, 'v1', { deployedAt: '2026-10-01T00:00:00.000Z' });
      const id = await readyRun('demo');
      writeVersion(store, id, 'v1');
      const r = await withRouter.promoteVersion(id, 'v1');
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining(`already used by run ${other}`) });
      expect(deployFn).not.toHaveBeenCalled();
    });
  });

  describe('versions', () => {
    it('promoteVersion swaps processes with the configured runtime, host by default', async () => {
      const rt = await stubRuntimes();
      try {
        const router = fakeRouter();
        const mgr = new UltraappManager({
          store,
          sessionManager: fakeSessionManager(questionReply()) as never,
          router: router as never,
        });
        activeMgr = mgr;
        const id = await mgr.createRun();
        await mgr.applySpecEdit(id, [{ op: 'replace', path: '/meta/name', value: 'demo' }]);
        writeVersion(store, id, 'v1', { deployedAt: '2026-10-02T00:00:00.000Z', port: 19101 });
        writeVersion(store, id, 'v2', { deployedAt: '2026-10-01T00:00:00.000Z', port: 19102 });

        expect(await mgr.promoteVersion(id, 'v2')).toEqual({ ok: true });
        expect(rt.hostStop).toHaveBeenCalledWith('ultraapp-demo-v1', 19101);
        expect(rt.hostStart).toHaveBeenCalledWith('ultraapp-demo-v2', 19102);
        expect(rt.dockerStart).not.toHaveBeenCalled();
        expect(rt.dockerStop).not.toHaveBeenCalled();
        expect(router.register).toHaveBeenLastCalledWith('demo', 19102);
      } finally {
        rt.restore();
      }
    });

    it('promoteVersion rolls back from the live version, which a stop then acts on', async () => {
      const rt = await stubRuntimes();
      try {
        const router = fakeRouter();
        const mgr = new UltraappManager({
          store,
          sessionManager: fakeSessionManager(questionReply()) as never,
          router: router as never,
        });
        activeMgr = mgr;
        const id = await mgr.createRun();
        await mgr.applySpecEdit(id, [{ op: 'replace', path: '/meta/name', value: 'demo' }]);
        writeVersion(store, id, 'v1', { deployedAt: '2026-10-01T00:00:00.000Z', port: 19101 });
        writeVersion(store, id, 'v2', { deployedAt: '2026-10-02T00:00:00.000Z', port: 19102 });

        // v2 is live; roll back to v1.
        expect(await mgr.promoteVersion(id, 'v1')).toEqual({ ok: true });
        expect(rt.hostStop).toHaveBeenCalledWith('ultraapp-demo-v2', 19102);
        expect(rt.hostStart).toHaveBeenCalledWith('ultraapp-demo-v1', 19101);
        expect(router.register).toHaveBeenLastCalledWith('demo', 19101);

        // v1 is the live version now, so it is the one a stop acts on.
        await mgr.stopContainer(id);
        expect(rt.hostStop).toHaveBeenLastCalledWith('ultraapp-demo-v1', 19101);
      } finally {
        rt.restore();
      }
    });

    it('a cosmetic patch is made on a copy, and promoting the copy deploys it in place of the live one', async () => {
      const rt = await stubRuntimes();
      const patcherMod = await import('../../ultraapp/patcher.js');
      const patcher = vi.spyOn(patcherMod, 'runPatcher').mockImplementation(async (a) => {
        fs.writeFileSync(path.join(a.worktreePath, 'app.css'), '.btn { color: green; }\n');
        return { ok: true, newWorktreePath: a.worktreePath };
      });
      try {
        const deployFn = vi.fn().mockImplementation(async (a: { version: string }) => ({
          ok: true,
          url: 'http://localhost:19000/forge/demo/',
          port: 19102,
          containerName: `ultraapp-demo-${a.version}`,
          imageTag: `ultraapp/demo:${a.version}`,
        }));
        const mgr = new UltraappManager({
          store,
          sessionManager: fakeSessionManager(cosmeticReply()) as never,
          router: fakeRouter() as never,
          deployFn,
          runDeployChecksFn: async () => [],
        });
        activeMgr = mgr;
        const id = await mgr.createRun();
        await mgr.applySpecEdit(id, [{ op: 'replace', path: '/meta/name', value: 'demo' }]);
        await store.setMode(id, 'done');
        const v1 = writeVersion(store, id, 'v1', {
          deployedAt: '2026-10-01T00:00:00.000Z',
          files: { 'app.css': '.btn { color: blue; }\n' },
        });

        await mgr.submitDoneModeMessage(id, 'make button green');

        // The live tree is untouched; the change is in v2's own copy.
        expect(fs.readFileSync(path.join(v1, 'app.css'), 'utf8')).toContain('blue');
        const v2 = listVersions(store.versionsDir(id)).find((v) => v.version === 'v2');
        expect(v2?.worktreePath).toBe(path.join(store.versionsDir(id), 'v2', 'codebase'));
        expect(fs.readFileSync(path.join(v2!.worktreePath, 'app.css'), 'utf8')).toContain('green');
        expect(v2?.deploy).toBeUndefined();

        expect(await mgr.promoteVersion(id, 'v2')).toEqual({ ok: true });
        expect(deployFn).toHaveBeenCalledWith(
          expect.objectContaining({ version: 'v2', worktreePath: v2!.worktreePath }),
        );
        expect(rt.hostStop).toHaveBeenCalledWith('ultraapp-demo-v1', 19101);
        const arts = await store.readArtifacts(id);
        expect(arts.find((a) => a.version === 'v2')?.deploy?.containerName).toBe('ultraapp-demo-v2');
      } finally {
        patcher.mockRestore();
        rt.restore();
      }
    });

    it('a cosmetic patch is written in the copy and held to the build contract', async () => {
      const contractMod = await import('../../ultraapp/contract.js');
      const contract = vi.spyOn(contractMod, 'ultraappBuildContract');
      try {
        const diff = (to: string) => `\`\`\`diff\n--- a/app.css\n+++ b/app.css\n@@ -1,1 +1,1 @@\n-blue\n+${to}\n\`\`\``;
        let to = 'green';
        const sm = fakeSessionManager(cosmeticReply());
        const classify = sm.sendMessage;
        sm.sendMessage = async (name: string, msg: string) =>
          name.startsWith('patcher-') ? { output: diff(to) } : classify(name, msg);
        const isGreen = {
          id: 'c',
          checks: [
            {
              id: 'green',
              required: true,
              spec: { type: 'command' as const, cmd: 'grep', args: ['-q', 'green', 'app.css'] },
            },
          ],
        };
        contract.mockReturnValue(isGreen);
        const mgr = new UltraappManager({ store, sessionManager: sm as never });
        activeMgr = mgr;
        const id = await mgr.createRun();
        await store.setMode(id, 'done');
        writeVersion(store, id, 'v1', { deployedAt: '2026-10-01T00:00:00.000Z', files: { 'app.css': 'blue\n' } });

        await mgr.submitDoneModeMessage(id, 'make it green');
        expect(contract).toHaveBeenCalledWith({ useDocker: false });
        const v2 = listVersions(store.versionsDir(id)).find((v) => v.version === 'v2');
        expect(v2).toBeDefined();
        const patcher = sm.startSession.mock.calls.map((c) => c[0]).find((c) => c.name.startsWith('patcher-'));
        expect(patcher.cwd).toBe(v2!.worktreePath);

        to = 'red';
        await store.setMode(id, 'done');
        await mgr.submitDoneModeMessage(id, 'make it red');
        expect((await store.readChat(id)).at(-1)?.text).toMatch(/^Patcher failed: validate failed: .*grep/);
      } finally {
        contract.mockRestore();
      }
    });

    it('a version whose deploy fails leaves the live one serving, on a port no earlier version holds', async () => {
      const rt = await stubRuntimes();
      try {
        const router = fakeRouter();
        const deployFn = vi.fn().mockImplementation(async (a: { router: { register(s: string, p: number): void } }) => {
          // A real deploy routes to the new backend before its health check.
          a.router.register('demo', 19103);
          return {
            ok: false,
            reason: 'health check timed out',
            containerName: 'ultraapp-demo-v3',
            port: 19103,
            imageTag: 'ultraapp/demo:v3',
          };
        });
        const mgr = new UltraappManager({
          store,
          sessionManager: fakeSessionManager(questionReply()) as never,
          router: router as never,
          deployFn,
          runDeployChecksFn: async () => [],
        });
        activeMgr = mgr;
        const id = await mgr.createRun();
        await mgr.applySpecEdit(id, [{ op: 'replace', path: '/meta/name', value: 'demo' }]);
        writeVersion(store, id, 'v1', { deployedAt: '2026-10-01T00:00:00.000Z', port: 19101 });
        writeVersion(store, id, 'v2', { deployedAt: '2026-10-02T00:00:00.000Z', port: 19102 });
        writeVersion(store, id, 'v3');
        // Another app, stopped: it has no route, but starts on its recorded port.
        const other = await store.createRun();
        writeVersion(store, other, 'v1');
        await store.recordDeploy(other, 'v1', {
          url: 'http://localhost:19000/forge/other/',
          port: 19150,
          containerName: 'ultraapp-other-v1',
          imageTag: 'ultraapp/other:v1',
        });

        const r = await mgr.promoteVersion(id, 'v3');
        expect(r.ok).toBe(false);
        expect(r.error).toMatch(/health check timed out/);
        // v1 is stopped and unrouted, but a promote back would bring it up on 19101.
        expect([...deployFn.mock.calls[0][0].takenPorts]).toEqual(expect.arrayContaining([19101, 19102, 19150]));
        expect(router.register).toHaveBeenLastCalledWith('demo', 19102);
        expect(rt.hostStop).not.toHaveBeenCalled();
        // The process that did not come up is not left holding its port.
        expect(rt.hostRm).toHaveBeenCalledWith('ultraapp-demo-v3', 19103);

        // With no live version to go back to, the route goes too.
        const first = await mgr.createRun();
        await mgr.applySpecEdit(first, [{ op: 'replace', path: '/meta/name', value: 'first' }]);
        writeVersion(store, first, 'v1');
        expect((await mgr.promoteVersion(first, 'v1')).ok).toBe(false);
        expect(router.deregister).toHaveBeenLastCalledWith('first');
      } finally {
        rt.restore();
      }
    });

    it('a failed cosmetic patch leaves no new version behind', async () => {
      const patcherMod = await import('../../ultraapp/patcher.js');
      const patcher = vi.spyOn(patcherMod, 'runPatcher').mockResolvedValue({ ok: false, reason: 'no diff' });
      try {
        const mgr = new UltraappManager({ store, sessionManager: fakeSessionManager(cosmeticReply()) as never });
        activeMgr = mgr;
        const id = await mgr.createRun();
        await store.setMode(id, 'done');
        writeVersion(store, id, 'v1', { deployedAt: '2026-10-01T00:00:00.000Z' });
        await mgr.submitDoneModeMessage(id, 'make button green');
        expect(fs.readdirSync(store.versionsDir(id))).toEqual(['v1']);
      } finally {
        patcher.mockRestore();
      }
    });

    it('a rebuild builds the next version and replaces the live one instead of overwriting it', async () => {
      const rt = await stubRuntimes();
      const councilMod = await import('../../ultraapp/council-adapter.js');
      const synth = vi.spyOn(councilMod, 'runCouncilSynth').mockImplementation(async (a) => {
        const codebase = a.codebaseDir ?? path.join(a.runDir, 'versions', 'v1', 'codebase');
        fs.mkdirSync(codebase, { recursive: true });
        fs.writeFileSync(path.join(codebase, 'built-for.txt'), a.spec.meta.title);
        return { ok: true, worktreePath: codebase, rounds: 1 };
      });
      try {
        let port = 19100;
        const deployFn = vi.fn().mockImplementation(async (a: { version: string }) => ({
          ok: true,
          url: 'http://localhost:19000/forge/demo/',
          port: ++port,
          containerName: `ultraapp-demo-${a.version}`,
          imageTag: `ultraapp/demo:${a.version}`,
        }));
        const mgr = new UltraappManager({
          store,
          sessionManager: fakeSessionManager(questionReply()) as never,
          router: fakeRouter() as never,
          deployFn,
          buildContract: PASSING_BUILD,
          runDeployChecksFn: async () => [],
        });
        activeMgr = mgr;
        const id = await mgr.createRun();
        await completeSpec(store, id);
        const buildAs = async (title: string, deploys: number) => {
          await mgr.applySpecEdit(id, [{ op: 'replace', path: '/meta/title', value: title }]);
          await mgr.startBuild(id);
          for (let i = 0; i < 100; i++) {
            const s = await store.readState(id);
            if ((s.mode === 'done' && deployFn.mock.calls.length === deploys) || s.mode === 'failed') break;
            await new Promise((r) => setTimeout(r, 20));
          }
          expect((await store.readState(id)).mode).toBe('done');
        };
        await buildAs('first', 1);
        await buildAs('second', 2);

        expect(deployFn.mock.calls.map((c) => c[0].version)).toEqual(['v1', 'v2']);
        const arts = await store.readArtifacts(id);
        expect(arts.map((a) => a.version)).toEqual(['v1', 'v2']);
        // v1 keeps its own tree and deploy record, so it can be promoted back.
        expect(fs.readFileSync(path.join(arts[0].worktreePath, 'built-for.txt'), 'utf8')).toBe('first');
        expect(arts[0].deploy?.containerName).toBe('ultraapp-demo-v1');
        expect(rt.hostStop).toHaveBeenCalledWith('ultraapp-demo-v1', 19101);
      } finally {
        synth.mockRestore();
        rt.restore();
      }
    });

    it('deleteRun removes the process of every deployed version', async () => {
      const rt = await stubRuntimes();
      try {
        const mgr = new UltraappManager({
          store,
          sessionManager: fakeSessionManager(questionReply()) as never,
          router: fakeRouter() as never,
        });
        activeMgr = mgr;
        const id = await mgr.createRun();
        await mgr.applySpecEdit(id, [{ op: 'replace', path: '/meta/name', value: 'demo' }]);
        writeVersion(store, id, 'v1', { deployedAt: '2026-10-01T00:00:00.000Z', port: 19101 });
        writeVersion(store, id, 'v2', { deployedAt: '2026-10-02T00:00:00.000Z', port: 19102 });
        writeVersion(store, id, 'v3');
        await mgr.waitForIdle();
        await mgr.deleteRun(id);
        expect(rt.hostRm.mock.calls.map((c) => c[0]).sort()).toEqual(['ultraapp-demo-v1', 'ultraapp-demo-v2']);
      } finally {
        rt.restore();
      }
    });

    it('deleteRun says which process it could not remove', async () => {
      const rt = await stubRuntimes();
      try {
        const mgr = new UltraappManager({
          store,
          sessionManager: fakeSessionManager(questionReply()) as never,
          router: fakeRouter() as never,
        });
        activeMgr = mgr;
        const id = await mgr.createRun();
        await mgr.applySpecEdit(id, [{ op: 'replace', path: '/meta/name', value: 'demo' }]);
        writeVersion(store, id, 'v1', { deployedAt: '2026-10-01T00:00:00.000Z' });
        await mgr.waitForIdle();
        rt.hostRm.mockResolvedValue({ ok: false, error: 'its start time could not be read' });
        expect(await mgr.deleteRun(id)).toEqual({
          ok: true,
          warning: 'not removed: ultraapp-demo-v1: its start time could not be read',
        });
        expect(fs.existsSync(store.runDirAbsolute(id))).toBe(false);
      } finally {
        rt.restore();
      }
    });
  });
});
