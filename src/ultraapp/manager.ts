import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type AppSpec, isComplete, validateAppSpec } from './spec.js';
import { type UltraappStore, type ChatEntry, type DeployInfo, type RunMode } from './store.js';
import { parseInterviewReply, type QuestionEnvelope } from './interview-parser.js';
import { runToolCalls } from './interview-tools.js';
import {
  extractMetadata as defaultExtractMetadata,
  ingestUpload,
  validateLocalPath,
  defaultAllowedRoots,
  type FileMetadata,
} from './files.js';
import { applyPatch, type PatchOp } from './json-patch.js';
import { UltraappBuildQueue } from './build.js';
import type { BuildEvent } from './build-events.js';
import { runCouncilSynth } from './council-adapter.js';
import { runFixOnFailure } from './fix-on-failure.js';
import { RunKernel } from '../kernel/engine.js';
import { registerDefaultExecutors } from '../kernel/nodes/index.js';
import {
  makeUltraappDeployExecutor,
  makeUltraappSynthExecutor,
  type UltraappDeployOutcome,
  type UltraappNodeDeps,
} from '../kernel/nodes/ultraapp.js';
import { ultraappWorkflow } from '../kernel/templates/index.js';
import type { KernelEvent, RunRecord } from '../kernel/types.js';
import { ultraappBuildContract, ultraappDeployContract, visualGateIsStrict } from './contract.js';
import { runChecks } from '../verify/runner.js';
import { contractPassed, type AcceptanceContract, type CheckResult } from '../verify/contract.js';
import { writeEvidence } from '../verify/evidence.js';
import { deployArtifact, type DeployArgs, type DeployResult } from './deploy.js';
import { dockerBuild, dockerRm, dockerRmi, dockerRun, dockerStart, dockerStop } from './docker.js';
import { hostBuild, hostRm, hostRmi, hostRun, hostStart, hostStop } from './host-strategy.js';
import { startContainerAndRegister, stopContainerAndDeregister, deleteContainerAndDeregister } from './lifecycle.js';
import type { UltraappRouter } from './router.js';
import { Narrator } from './narrator.js';
import { classifyFeedback, type ClassifyResult, type FeedbackClass } from './feedback-classifier.js';
import { runPatcher, type PatcherResult } from './patcher.js';
import { startSpecDeltaInterview } from './spec-delta.js';
import { forkVersion, listVersions, nextVersion, snapshotVersion, swapVersion } from './versions.js';

export type RunEvent =
  | { type: 'question'; question: QuestionEnvelope }
  | { type: 'spec-updated'; spec: AppSpec }
  | { type: 'chat'; entry: ChatEntry }
  | { type: 'completeness'; ok: boolean; missing: string[] }
  | { type: 'interview-complete'; summary: string }
  | { type: 'build-event'; event: BuildEvent }
  | { type: 'app-url'; url: string; version: string }
  | { type: 'error'; message: string };

interface SessionManagerLike {
  startSession(config: {
    name?: string;
    engine?: string;
    model?: string;
    cwd?: string;
    systemPrompt?: string;
    permissionMode?: string;
    /** Off for the interview and the classifier: their turns are a conversation and a label, not agent work. */
    turnNote?: boolean;
  }): Promise<{ name: string }>;
  /** A turn the engine failed resolves too: `error` says why, and `output` is no reply. */
  sendMessage(name: string, message: string): Promise<{ output: string; error?: string }>;
  stopSession(name: string): Promise<void>;
}

export interface UltraappManagerOptions {
  store: UltraappStore;
  sessionManager: SessionManagerLike;
  skillPath?: string;
  /** Optional reverse-proxy router. When absent, the build pipeline ends in
      `build-complete` (v0.2 behaviour); when present, deploy runs after build
      and the run reaches `done` with a public-but-local URL. */
  router?: UltraappRouter;
  /**
   * The run kernel that drives the build pipeline.
   *
   * Supplied by SessionManager in production so UltraApp's runs share the one
   * run store, listing and ownership model as everything else. Left out, a
   * private kernel is wired up — which keeps the class usable on its own, and
   * still means there is only one execution model, not two.
   */
  kernel?: RunKernel;
  /** Test seam: stub the deploy state machine. */
  deployFn?: (a: DeployArgs) => Promise<DeployResult>;
  /**
   * Override the build-stage acceptance contract.
   *
   * A caller-supplied contract, never an agent-supplied one — the same rule as
   * everywhere else in the verification plane. It exists because the default
   * really does run `npm install && npm run build && npm test` in the generated
   * codebase, which a unit test has no business doing; tests declare a trivial
   * contract the way they inject `deployFn`.
   */
  buildContract?: AcceptanceContract;
  /**
   * Test seam: stub the deploy-stage acceptance checks. The real one drives a
   * headless browser against the deployed URL, which a stubbed deploy has not
   * got, so tests inject their own the same way they inject `deployFn`.
   */
  runDeployChecksFn?: (contract: AcceptanceContract, cwd: string, artifactDir: string) => Promise<CheckResult[]>;
  /** Runtime mode for build + deploy. 'host' (default) runs the generated
      app as a regular Node process — works anywhere Node works, no extra
      deps. 'docker' uses `docker build` + `docker run` for isolation; only
      use this when you want shared-host hardening. */
  runtimeMode?: 'host' | 'docker';
}

/** A build between its dispatch and the end of its pipeline. */
interface ActiveBuild {
  emit: (e: BuildEvent) => void;
  /** A cancel that comes before the kernel run exists has nothing else to reach. */
  cancelled: boolean;
  /** Resolves once the pipeline has ended and writes nothing more to the run's directory. */
  settled: Promise<void>;
}

/** How long a delete waits for the run's cancelled build to stop. */
const DELETE_WAIT_MS = 30_000;

interface ActiveRun {
  runId: string;
  sessionName: string;
  emitter: EventEmitter;
  /** Set true by setModeForDelta. On the next interview-complete the
      manager auto-triggers startBuild instead of waiting for the user
      to click Start Build (which would be redundant for a focused
      spec-delta rerun). Cleared after the auto-build kicks off. */
  deltaPending?: boolean;
  /** Settles once the interview session exists in this process. See {@link UltraappManager.ensureSession}. */
  session?: Promise<void>;
}

const SESSION_KICKOFF = 'Begin the ultraapp interview now. Ask the first question per the skill contract.';

/**
 * The kernel run id for an app's current build.
 *
 * Stable rather than per-attempt, so `clawo workflow show ultraapp-<id>` always
 * names the build that matters; a rebuild deletes the previous run and starts a
 * new one under the same id, which the incarnation check makes safe.
 */
export function ultraappKernelRunId(appRunId: string): string {
  return `ultraapp-${appRunId}`;
}

/**
 * UltraApp's `RunMode`, derived from the kernel record.
 *
 * The build pipeline no longer has a state machine of its own: this reads the
 * one the kernel keeps. `interview` and `queued` are not here because they are
 * not pipeline states — nothing is running yet, and the interview genuinely is
 * not a workflow.
 */
export function ultraappModeOf(record: RunRecord): RunMode {
  if (record.state === 'cancelled') return 'cancelled';
  if (record.state === 'failed') return 'failed';
  const deploys = Boolean(record.nodes.deploy);
  if (record.state === 'completed') return deploys ? 'done' : 'build-complete';
  const deploy = record.nodes.deploy;
  if (deploy && deploy.state !== 'pending') return 'deploying';
  if (record.nodes.build?.state === 'succeeded') return 'build-complete';
  return 'building';
}

/** Which stage a failed node belongs to, in the vocabulary `BuildEvent` uses. */
function buildPhaseOf(nodeId: string | undefined): 'council' | 'fix-on-failure' | 'orchestrator' {
  if (nodeId === 'synth') return 'council';
  if (nodeId === 'build') return 'fix-on-failure';
  return 'orchestrator';
}

/**
 * The version serving the app: the one most recently deployed or promoted.
 *
 * Read from the version records rather than the router, because a stopped app
 * has no route and `start` still has to know which version to bring back.
 */
function liveVersion<T extends { deploy?: DeployInfo; deployedAt?: string }>(
  arts: T[],
): (T & { deploy: DeployInfo }) | undefined {
  let live: (T & { deploy: DeployInfo }) | undefined;
  for (const a of arts) {
    if (a.deploy && (!live || (a.deployedAt ?? '') >= (live.deployedAt ?? ''))) live = a as T & { deploy: DeployInfo };
  }
  return live;
}

/** The user's answer as the interviewer reads it; undefined when there is neither freeform text nor a picked value. */
export function answerText(answer: { value?: unknown; freeform?: unknown }): string | undefined {
  const { value, freeform } = answer;
  if (typeof freeform === 'string' && freeform.trim()) return freeform;
  return typeof value === 'string' && value.trim() ? `I picked: ${value}` : undefined;
}

export class UltraappManager {
  private readonly runs = new Map<string, ActiveRun>();
  private readonly skillContent: string;
  private readonly buildQueue: UltraappBuildQueue;
  private readonly narrators = new Map<string, Narrator>();
  private readonly kernel: RunKernel;
  /** Per-run serialisation of mode writes that depend on the queue or the kernel record. See {@link inModeOrder}. */
  private readonly projectChain = new Map<string, Promise<void>>();
  // Tracks fire-and-forget background work (driveTurn chains, chat entries of
  // a build, narrator finalisation) so tests (and dispose flows) can drain
  // it before tearing down state. Without this, an in-flight appendChat can
  // race afterEach's tmp-dir cleanup and surface as an unhandled ENOENT
  // rejection that vitest treats as failure.
  private readonly inflightWork = new Set<Promise<unknown>>();
  /** Build requests still being checked and queued; a repeat of one joins it. */
  private readonly startingBuilds = new Map<string, Promise<void>>();
  /** Settles once every build request so far is queued or refused. */
  private lastStart: Promise<void> = Promise.resolve();
  private readonly builds = new Map<string, ActiveBuild>();

  constructor(private readonly opts: UltraappManagerOptions) {
    this.skillContent = loadSkill(opts.skillPath);
    this.buildQueue = new UltraappBuildQueue({
      worker: (runId, emit) => this.runBuild(runId, emit),
      // Durable: a queued build survives a restart of the orchestrator instead
      // of disappearing with the process that accepted it.
      statePath: path.join(opts.store.rootDir(), 'build-queue.json'),
      onRestore: (runIds) => {
        console.info(`[ultraapp] re-queued ${runIds.length} build(s) left by a previous process: ${runIds.join(', ')}`);
      },
    });
    this.buildQueue.subscribe((ev) => this.onBuildEvent(ev));

    // The two stages the kernel cannot know how to run on its own. Registered
    // here rather than in `registerDefaultExecutors` for the same reason the
    // autoloop executor is: they close over this manager's store, router and
    // deploy strategy, none of which belong in the kernel.
    this.kernel = opts.kernel ?? registerDefaultExecutors(new RunKernel({ manager: opts.sessionManager as never }));
    const deps = this.ultraappNodeDeps();
    this.kernel.setExecutor('ultraapp_synth', makeUltraappSynthExecutor(deps));
    this.kernel.setExecutor('ultraapp_deploy', makeUltraappDeployExecutor(deps));
  }

  private ultraappNodeDeps(): UltraappNodeDeps {
    return {
      synth: async ({ appRunId, runDir, codebasePath, signal, council, onCouncil }) =>
        runCouncilSynth({
          spec: await this.opts.store.readSpec(appRunId),
          runId: appRunId,
          runDir,
          codebaseDir: codebasePath,
          sessionManager: this.opts.sessionManager,
          signal,
          onCouncil,
          // Each seat's round report on the run forum becomes a `council-round`
          // build event; its vote is the one read from the seat's reply.
          ...(council
            ? {
                council: council({
                  onRoundReport: (r) =>
                    this.builds.get(appRunId)?.emit({
                      type: 'council-round',
                      runId: appRunId,
                      round: r.round,
                      agentName: r.agent,
                      ...(r.vote === undefined ? {} : { vote: r.vote ? 'YES' : 'NO' }),
                    }),
                }),
              }
            : {}),
        }),
      deploy: async ({ appRunId, version, codebasePath, slug }) =>
        this.deployStage({ runId: appRunId, version, worktreePath: codebasePath, slug }),
    };
  }

  get store(): UltraappStore {
    return this.opts.store;
  }

  async createRun(): Promise<string> {
    const runId = await this.opts.store.createRun();
    const run: ActiveRun = { runId, sessionName: `ultraapp-${runId}`, emitter: new EventEmitter() };
    await this.ensureSession(run);
    this.runs.set(runId, run);
    this.fireDriveTurn(run, SESSION_KICKOFF);
    return runId;
  }

  async submitAnswer(runId: string, answer: { value: string; freeform?: string }): Promise<void> {
    const run = this.requireRun(runId);
    const text = answerText(answer);
    if (text === undefined) throw new Error('answer requires value or freeform');
    await this.opts.store.appendChat(runId, { role: 'user', kind: 'answer', text });
    this.emit(run, { type: 'chat', entry: { role: 'user', kind: 'answer', text } });
    this.fireDriveTurn(run, text);
  }

  async applySpecEdit(runId: string, patch: PatchOp[]): Promise<void> {
    const run = this.requireRun(runId);
    const spec = await this.opts.store.readSpec(runId);
    const next = applyPatch(spec, patch);
    await this.opts.store.writeSpec(runId, next as typeof spec, 'manual-edit');
    this.emit(run, { type: 'spec-updated', spec: next as AppSpec });
    this.fireDriveTurn(
      run,
      `[system] User manually edited spec: ${JSON.stringify(patch)}. Re-evaluate later questions.`,
    );
  }

  async addFile(
    runId: string,
    args: { kind: 'upload'; filename: string; data: Buffer } | { kind: 'path'; absolutePath: string },
  ): Promise<{ ref: string }> {
    const run = this.requireRun(runId);
    let ref: string;
    if (args.kind === 'upload') {
      ref = await ingestUpload(this.opts.store.examplesDir(runId), args.filename, args.data);
    } else {
      validateLocalPath(args.absolutePath, { allow: defaultAllowedRoots() });
      ref = args.absolutePath;
    }
    await this.opts.store.appendChat(runId, {
      role: 'system',
      kind: 'free',
      text: `[file added] ${path.basename(ref)}`,
      payload: { ref },
    });
    this.fireDriveTurn(run, `[system] User added file: ${ref}. You may call extract_metadata.`);
    return { ref };
  }

  /**
   * `extract_metadata` for the interview model. The model names the file, so it
   * reaches only files the user added to this run (`addFile` records each one);
   * any other path is refused rather than read, stat'ed or handed to `file` and
   * `ffprobe`.
   */
  private async extractAddedFileMetadata(runId: string, ref: string): Promise<FileMetadata> {
    const chat = await this.opts.store.readChat(runId);
    const added = chat.some((e) => e.role === 'system' && e.text.startsWith('[file added]') && e.payload?.ref === ref);
    if (!added) throw new Error(`extract_metadata: ${JSON.stringify(ref)} is not a file added to this run`);
    return defaultExtractMetadata(ref);
  }

  subscribe(runId: string, listener: (ev: RunEvent) => void): () => void {
    const run = this.requireRun(runId);
    run.emitter.on('event', listener);
    return () => run.emitter.off('event', listener);
  }

  startBuild(runId: string): Promise<void> {
    let starting = this.startingBuilds.get(runId);
    if (!starting) {
      // One at a time over all runs: the app-name check has to see the builds queued before it.
      starting = this.lastStart.then(() => this.queueBuild(runId)).finally(() => this.startingBuilds.delete(runId));
      this.startingBuilds.set(runId, starting);
      this.lastStart = starting.catch(() => undefined);
    }
    return starting;
  }

  private async queueBuild(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    // Strict validate before enqueueing — pipeline cross-refs + DAG must
    // resolve. writeSpec only does the lax shape check during interview
    // iteration; this is the gate that catches real spec errors.
    const spec = await this.opts.store.readSpec(runId);
    try {
      validateAppSpec(spec);
      const { ok, missing } = isComplete(spec);
      if (!ok) throw new Error(`missing ${missing.join(', ')}`);
    } catch (e) {
      const reason = (e as Error).message;
      const msg = `Cannot start build: spec is invalid — ${reason}`;
      await this.opts.store.appendChat(runId, { role: 'system', kind: 'error', text: msg });
      this.emit(run, { type: 'chat', entry: { role: 'system', kind: 'error', text: msg } });
      this.emit(run, { type: 'error', message: reason });
      throw new Error(reason);
    }
    if (this.buildQueue.isWaiting(runId)) return;
    this.buildQueue.assertNotBuilding(runId);
    await this.assertSlugFree(runId, spec.meta.name, { orQueued: true });
    // Written before the build is queued, because the queue may dispatch it at
    // once and `building` must not be overwritten.
    await this.inModeOrder(runId, async () => {
      const { mode } = await this.opts.store.readState(runId);
      await this.opts.store.setMode(runId, 'queued');
      try {
        await this.buildQueue.enqueue(runId);
      } catch (err) {
        await this.opts.store.setMode(runId, mode);
        throw err;
      }
    });
    const text = 'Build queued.';
    await this.opts.store.appendChat(runId, { role: 'system', kind: 'narrator', text });
    this.emit(run, { type: 'chat', entry: { role: 'system', kind: 'narrator', text } });
  }

  /**
   * Refuse an app name another run has deployed, or, with `orQueued`, is about to.
   *
   * The name is the app's route and part of its process or container name, so
   * two runs sharing it would replace, and then stop, each other's app.
   */
  private async assertSlugFree(runId: string, slug: string, opts: { orQueued?: boolean } = {}): Promise<void> {
    for (const { runId: other } of await this.opts.store.listRuns()) {
      if (other === runId) continue;
      const deployed = (await this.opts.store.readArtifacts(other)).some((a) =>
        a.deploy?.url.endsWith(`/forge/${slug}/`),
      );
      const queued =
        opts.orQueued &&
        this.buildQueue.position(other) >= 0 &&
        (await this.opts.store.readSpec(other)).meta.name === slug;
      if (deployed || queued) {
        throw new Error(`the app name '${slug}' is already used by run ${other}; rename this app or delete that run`);
      }
    }
  }

  async cancelBuild(runId: string): Promise<void> {
    const wasWaiting = this.buildQueue.cancel(runId);
    const build = this.builds.get(runId);
    if (build) build.cancelled = true;
    // A queued item lives in the queue; a dispatched item lives in the kernel.
    // Cancelling only the former emitted a reassuring event while the workflow
    // continued through verification and deploy.
    this.kernel.cancel(ultraappKernelRunId(runId));
    // A build that never ran has no kernel run to project its mode from.
    if (wasWaiting) await this.opts.store.setMode(runId, 'cancelled');
  }

  buildPosition(runId: string): number {
    return this.buildQueue.position(runId);
  }

  /**
   * Run the build pipeline as a kernel workflow.
   *
   * This used to be a hand-rolled sequence: council, then fix-on-failure, then
   * deploy, with a mode enum written at each step and nothing checkpointed
   * between them. It worked, but it meant UltraApp was a second runtime standing
   * beside the one this release exists to be — its runs were invisible to
   * `workflow_list` and the Runs tab, and a crash halfway through threw away a
   * finished council and started it again from nothing.
   *
   * Now the sequence is a `WorkflowSpec` and the kernel drives it. What is left
   * here is the part that is genuinely UltraApp's: turning kernel events into
   * `BuildEvent`s for the dashboard, and keeping `RunMode` — which the whole
   * UI and every stored run reads — as a projection of the kernel's state
   * rather than as a second source of truth.
   *
   * The interview and the done-mode conversation are deliberately NOT here.
   * They are user-driven and open-ended; expressing them as a workflow would
   * mean a router self-loop fighting the visit bound, or one fake node with a
   * state machine hidden inside it. That would be unification as theatre.
   */
  private async runBuild(runId: string, emit: (e: BuildEvent) => void): Promise<void | 'suspended'> {
    const build: ActiveBuild = { emit, cancelled: false, settled: Promise.resolve() };
    this.builds.set(runId, build);
    const work = this.runPipeline(runId, build);
    build.settled = work.then(
      () => undefined,
      () => undefined,
    );
    let result: void | 'suspended' = undefined;
    try {
      result = await work;
      return result;
    } finally {
      this.builds.delete(runId);
      // Not awaited: its last updates take model turns, and the queue would count the build as running for as long.
      // A suspended build is not over, and its process is going away.
      if (result !== 'suspended') this.stopNarrator(runId);
    }
  }

  private async runPipeline(runId: string, build: ActiveBuild): Promise<void | 'suspended'> {
    const { emit } = build;
    await this.opts.store.setMode(runId, 'building');
    await this.startNarrator(runId);
    const spec = await this.opts.store.readSpec(runId);
    // Nothing is awaited from here to the kernel run's start.
    if (build.cancelled) {
      await this.endMode(runId, 'cancelled');
      return;
    }
    emit({ type: 'build-start', runId });
    const runDir = this.opts.store.runDirAbsolute(runId);

    const kernelRunId = ultraappKernelRunId(runId);
    const previous = this.kernel.get(kernelRunId);
    const resumable = previous && !['completed', 'failed', 'cancelled'].includes(previous.state);

    // A resumed build carries on in the slot it started in. Anything else is a new
    // version, so a rebuild never writes over one that is deployed or promotable.
    const versionsDir = this.opts.store.versionsDir(runId);
    const resumedCodebase = resumable
      ? (previous.spec.nodes.find((n) => n.id === 'build') as { cwd?: string } | undefined)?.cwd
      : undefined;
    const codebasePath = resumedCodebase ?? path.join(versionsDir, nextVersion(versionsDir), 'codebase');
    const version = path.basename(path.dirname(codebasePath));
    // Claimed now: the council only creates the directory once it has finished.
    fs.mkdirSync(path.dirname(codebasePath), { recursive: true });

    const workflow = ultraappWorkflow({
      appRunId: runId,
      runDir,
      slug: spec.meta.name,
      version,
      codebasePath,
      // §4 of the conventions has always told the council that `npm run smoke`
      // is binding; this is where it actually runs.
      buildContract: this.buildContract(),
      deploy: Boolean(this.opts.router),
    });

    const off = this.subscribeKernel(kernelRunId, runId, emit, { version, codebasePath });
    try {
      if (resumable) {
        // The durable queue re-enqueues an in-flight build after a process dies.
        // Resume its checkpoint instead of deleting it: otherwise the queue's
        // recovery path threw away the very per-stage durability the kernel move
        // was meant to provide and paid for the council twice.
        await this.kernel.resume(kernelRunId);
      } else {
        // An explicit rebuild reuses the stable id but is a new incarnation.
        if (previous && !this.kernel.delete(kernelRunId)) {
          throw new Error(`a previous build of ${runId} is still owned by another process`);
        }
        await this.kernel.start(workflow, { runId: kernelRunId, cwd: runDir });
      }
      // A cancel during the start did not find the run yet.
      if (build.cancelled) this.kernel.cancel(kernelRunId);
      const record = await this.kernel.wait(kernelRunId);
      // Unsubscribed BEFORE settling. A handler is async and re-reads the record
      // itself, so one that started just before the terminal transition can
      // finish just after it — and write the state it saw over the newer one.
      // Those already started are waited for, so their events come before the end.
      await off();
      // The process is stopping and the run was suspended, not ended: nothing
      // failed, and the next process resumes it from the queue.
      if (record?.suspended && !['completed', 'failed', 'cancelled'].includes(record.state)) return 'suspended';
      await this.settleBuild(runId, record, emit);
    } catch (err) {
      const reason = (err as Error).message;
      emit({ type: 'build-failed', runId, phase: 'orchestrator', reason });
      await this.endMode(runId, 'failed', reason);
    } finally {
      await off();
    }
  }

  private stopNarrator(runId: string): void {
    const narrator = this.narrators.get(runId);
    this.narrators.delete(runId);
    if (narrator) this.trackBackground(narrator.stop());
  }

  /** The checks a codebase must pass, whether the council built it or a patch changed it. */
  private buildContract(): AcceptanceContract {
    return this.opts.buildContract ?? ultraappBuildContract({ useDocker: this.opts.runtimeMode === 'docker' });
  }

  /** Best-effort narrator startup; its failure must not sink a build. */
  private async startNarrator(runId: string): Promise<void> {
    const language = detectLanguage(await this.opts.store.readChat(runId));
    const run = this.requireRun(runId);
    const n = new Narrator({
      runId,
      sessionManager: this.opts.sessionManager,
      language,
      onChat: (text) => {
        void this.opts.store.appendChat(runId, { role: 'system', kind: 'narrator', text });
        this.emit(run, { type: 'chat', entry: { role: 'system', kind: 'narrator', text } });
      },
    });
    this.narrators.set(runId, n);
    try {
      await n.start();
    } catch {
      this.narrators.delete(runId);
    }
  }

  /**
   * Translate the run's kernel events into build events and mode transitions.
   *
   * The mode is recomputed from the record every time rather than stepped
   * forward, so a handler that arrives late cannot write a stale value over a
   * newer one — which it otherwise can, because these handlers are async and the
   * kernel does not wait for them.
   */
  private subscribeKernel(
    kernelRunId: string,
    runId: string,
    emit: (e: BuildEvent) => void,
    ctx: { version: string; codebasePath: string },
  ): () => Promise<void> {
    const handled: Promise<void>[] = [];
    const onEvent = (event: KernelEvent): void => {
      handled.push(
        this.onKernelEvent(event, runId, emit, ctx).catch(() => {
          // Projection is best-effort: a failed mode write must not stop the run.
        }),
      );
    };
    this.kernel.on(kernelRunId, onEvent);
    return async () => {
      this.kernel.off(kernelRunId, onEvent);
      await Promise.all(handled);
    };
  }

  private async onKernelEvent(
    event: KernelEvent,
    runId: string,
    emit: (e: BuildEvent) => void,
    ctx: { version: string; codebasePath: string },
  ): Promise<void> {
    if (event.type !== 'node_state') return;
    const record = this.kernel.get(ultraappKernelRunId(runId));
    const node = record?.nodes[event.node];
    const rounds = Number((node?.data as { rounds?: number } | undefined)?.rounds ?? 0);

    if (event.node === 'build' && event.state === 'running') emit({ type: 'fix-start', runId });
    if (event.state === 'succeeded' && event.node === 'synth') {
      emit({ type: 'council-consensus', runId, rounds });
    }
    if (event.state === 'succeeded' && event.node === 'build') {
      emit({ type: 'fix-complete', runId, rounds });
      await this.opts.store.recordBuildArtifact(runId, { worktreePath: ctx.codebasePath, version: ctx.version });
      emit({ type: 'build-complete', runId, worktreePath: ctx.codebasePath });
    }
    await this.projectMode(runId);
  }

  /**
   * Write UltraApp's mode as it is implied by the kernel record, right now.
   *
   * Serialised per run (`inModeOrder`), and that is the whole mechanism. These are fired from
   * async event handlers, so two of them can read the record at different
   * moments and still write in the opposite order — which showed up as a run
   * that had already failed reverting to `building`. Chaining read-compute-write
   * makes the last write the one computed last, and the kernel record only ever
   * moves forward, so the last computed value is the current one.
   */
  private projectMode(runId: string): Promise<void> {
    return this.inModeOrder(runId, () => this.projectModeNow(runId)).catch(() => undefined);
  }

  private inModeOrder(runId: string, write: () => Promise<void>): Promise<void> {
    const next = (this.projectChain.get(runId) ?? Promise.resolve()).then(write);
    this.projectChain.set(
      runId,
      next.catch(() => undefined),
    );
    return next;
  }

  /** The mode a build ends with, unless the run was cancelled and is waiting for its next build already. */
  private endMode(runId: string, mode: RunMode, failure?: string): Promise<void> {
    return this.inModeOrder(runId, async () => {
      if (!this.buildQueue.isWaiting(runId)) await this.opts.store.setMode(runId, mode, failure);
    });
  }

  private async projectModeNow(runId: string): Promise<void> {
    // The record is a cancelled build's, winding down; the run is queued for its next one.
    if (this.buildQueue.isWaiting(runId)) return;
    const record = this.kernel.get(ultraappKernelRunId(runId));
    if (!record) return;
    const mode = ultraappModeOf(record);
    const failure =
      mode === 'failed'
        ? (Object.values(record.nodes).find((n) => n.state === 'failed')?.error ?? record.error)
        : undefined;
    await this.opts.store.setMode(runId, mode, failure);
  }

  /** Emit the terminal build event and settle the mode from the final record. */
  private async settleBuild(
    runId: string,
    record: RunRecord | undefined,
    emit: (e: BuildEvent) => void,
  ): Promise<void> {
    if (!record) {
      const reason = 'the build run disappeared';
      emit({ type: 'build-failed', runId, phase: 'orchestrator', reason });
      await this.endMode(runId, 'failed', reason);
      return;
    }
    if (record.state !== 'completed' && record.state !== 'cancelled') {
      const failing = Object.values(record.nodes).find((n) => n.state === 'failed');
      emit({
        type: 'build-failed',
        runId,
        phase: buildPhaseOf(failing?.id),
        reason: failing?.error ?? record.error ?? 'build failed',
      });
    }
    await this.projectMode(runId);
  }

  /**
   * Deploy the built codebase and check the deployed thing.
   *
   * Returns an outcome rather than writing modes: the mode is projected from the
   * kernel now, and a stage that also wrote it would put the two back out of
   * step. The acceptance verdict comes back with the outcome because it is the
   * run's terminal verdict — §7g screenshots are taken against a URL that does
   * not exist until this has run, so the contract cannot sit in the spec.
   */
  private async deployStage(args: {
    runId: string;
    version: string;
    worktreePath: string;
    slug: string;
  }): Promise<UltraappDeployOutcome> {
    const router = this.opts.router!;
    try {
      await this.assertSlugFree(args.runId, args.slug);
    } catch (e) {
      return { ok: false, reason: `deploy: ${(e as Error).message}` };
    }
    const arts = await this.opts.store.readArtifacts(args.runId);
    const live = liveVersion(arts);
    const replaced = live && live.version !== args.version ? live.deploy : undefined;
    // Recorded here rather than only from the build-succeeded handler: those
    // handlers are async and do not gate the next node, so the deploy could
    // reach `recordDeploy` before the artifact it belongs to existed. Writing
    // it is an upsert keyed by version, so doing it in both places is safe.
    await this.opts.store.recordBuildArtifact(args.runId, {
      worktreePath: args.worktreePath,
      version: args.version,
    });
    // Every port a version of any app was deployed on stays reserved, so a
    // stopped app, or a version promoted back, comes up on its recorded port.
    const taken = new Set(router.list().map((r) => r.port));
    for (const { runId } of await this.opts.store.listRuns()) {
      for (const a of await this.opts.store.readArtifacts(runId)) if (a.deploy) taken.add(a.deploy.port);
    }
    const deploy = this.opts.deployFn ?? deployArtifact;
    const useDocker = this.opts.runtimeMode === 'docker';
    const dep = await deploy({
      runId: args.runId,
      version: args.version,
      worktreePath: args.worktreePath,
      slug: args.slug,
      hostDataDir: this.opts.store.runDirAbsolute(args.runId),
      // Host-spawn (default) runs the codebase as a regular Node process;
      // Docker (opt-in) runs `docker build` + `docker run`. Both use the
      // same orchestrator interface so the deploy state machine doesn't care.
      dockerBuild: (a) => (useDocker ? dockerBuild(a) : hostBuild({ tag: a.tag, cwd: a.cwd, buildArgs: a.buildArgs })),
      dockerRun: (a) =>
        useDocker
          ? dockerRun(a)
          : hostRun({
              ...a,
              // Host runner needs the cwd; smuggle it through env (deploy.ts
              // passes `image: tag` so we can't use that field).
              // Also set DATA_DIR to a writable per-run path — the conventions
              // tell generated codebases to use process.env.DATA_DIR ?? '/data'.
              // In Docker mode that defaults to '/data' (a mounted volume).
              // In host mode we point it at the run's host data dir.
              env: {
                ...a.env,
                HOST_CWD: args.worktreePath,
                DATA_DIR: path.join(this.opts.store.runDirAbsolute(args.runId), 'data'),
              },
            }),
      router,
      fetchFn: fetch,
      takenPorts: taken,
    });
    if (!dep.ok) {
      // The deploy registers its route before the health check, so a failed one
      // would leave the app routed to a backend that never came up, and its
      // process, which no version records, holding the port.
      if (live) router.register(args.slug, live.deploy.port);
      else router.deregister(args.slug);
      if (dep.containerName && dep.port) {
        await this.runtime()
          .rm(dep.containerName, dep.port)
          .catch(() => undefined);
      }
      return { ok: false, reason: `deploy: ${dep.reason ?? 'unknown'}` };
    }

    await this.opts.store.recordDeploy(args.runId, args.version, {
      url: dep.url!,
      port: dep.port!,
      containerName: dep.containerName!,
      imageTag: dep.imageTag!,
    });
    if (replaced) {
      await this.runtime()
        .stop(replaced.containerName, replaced.port)
        .catch(() => undefined);
    }

    // §7g, enforced by the runtime instead of by persona text. We capture the
    // two viewports ourselves against the deployed URL and store the PNGs as
    // evidence, so "did anyone actually look" stops being an agent's claim.
    // We do not judge the pixels — that is still a reader's call.
    const deployContract = ultraappDeployContract(dep.url!);
    const evidenceId = 'deploy-01';
    const deployArtifactDir = path.join(this.opts.store.runDirAbsolute(args.runId), 'evidence', evidenceId);
    const deployChecks = this.opts.runDeployChecksFn
      ? await this.opts.runDeployChecksFn(deployContract, args.worktreePath, deployArtifactDir)
      : await runChecks(deployContract, { cwd: args.worktreePath, artifactDir: deployArtifactDir });
    await writeEvidence({
      runDir: this.opts.store.runDirAbsolute(args.runId),
      runId: args.runId,
      node: 'deploy',
      evidenceId,
      cwd: args.worktreePath,
      contractId: 'ultraapp-deploy',
      results: deployChecks,
      rounds: 0,
    });
    const passed = contractPassed(deployChecks);
    if (!passed) {
      const failed = deployChecks.filter((c) => c.required && !c.passed);
      return {
        ok: false,
        reason: `acceptance: ${failed.map((f) => f.detail).join('; ')}`,
        url: dep.url,
        evidenceId,
        passed: false,
      };
    }
    if (!visualGateIsStrict()) {
      const shot = deployChecks.find((c) => c.id === 'frontend-gate');
      if (shot && !shot.passed) {
        await this.opts.store.appendChat(args.runId, {
          role: 'system',
          kind: 'error',
          text: `Frontend gate: ${shot.detail}. Screenshots are captured by the runtime; set CLAWO_ULTRAAPP_VISUAL_GATE=strict to make a failed capture block the deploy.`,
        });
      }
    }

    const run = this.runs.get(args.runId);
    if (run) this.emit(run, { type: 'app-url', url: dep.url!, version: args.version });
    return { ok: true, url: dep.url, evidenceId, passed: true };
  }

  /**
   * Start, stop and remove a deployed version's process under the configured runtime.
   * `port` is the version's own: a host process another deploy recorded under the same name is left alone.
   */
  private runtime() {
    const docker = this.opts.runtimeMode === 'docker';
    return {
      start: (name: string, port: number) => (docker ? dockerStart(name) : hostStart(name, port)),
      stop: (name: string, port: number) => (docker ? dockerStop(name) : hostStop(name, port)),
      rm: (name: string, port: number) => (docker ? dockerRm(name) : hostRm(name, port)),
      rmi: (tag: string) => (docker ? dockerRmi(tag) : hostRmi(tag)),
    };
  }

  async startContainer(runId: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.opts.router) return { ok: false, error: 'router not configured' };
    const live = liveVersion(await this.opts.store.readArtifacts(runId));
    if (!live) return { ok: false, error: 'no deployed artifact' };
    const spec = await this.opts.store.readSpec(runId);
    return startContainerAndRegister(live.deploy.containerName, spec.meta.name, live.deploy.port, this.opts.router, {
      dockerStartFn: (name) => this.runtime().start(name, live.deploy.port),
    });
  }

  async stopContainer(runId: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.opts.router) return { ok: false, error: 'router not configured' };
    const live = liveVersion(await this.opts.store.readArtifacts(runId));
    if (!live) return { ok: false, error: 'no deployed artifact' };
    const spec = await this.opts.store.readSpec(runId);
    return stopContainerAndDeregister(live.deploy.containerName, spec.meta.name, live.deploy.port, this.opts.router, {
      dockerStopFn: (name) => this.runtime().stop(name, live.deploy.port),
    });
  }

  /** `warning` names what a deleted run left behind: with its files gone, nothing else records it. */
  async deleteRun(runId: string): Promise<{ ok: boolean; error?: string; warning?: string }> {
    const build = this.builds.get(runId);
    await this.cancelBuild(runId).catch(() => {
      /* run files already gone */
    });
    if (build) {
      // A build still running would write into the directory again after its removal.
      let timer: NodeJS.Timeout | undefined;
      const stopped = await Promise.race([
        build.settled.then(() => true),
        new Promise<boolean>((r) => {
          timer = setTimeout(() => r(false), DELETE_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
      if (!stopped) {
        return {
          ok: false,
          error: `the build of ${runId} was cancelled but is still stopping; delete it again shortly`,
        };
      }
    }
    const arts = await this.opts.store.readArtifacts(runId).catch(() => []);
    let spec: AppSpec | null = null;
    try {
      spec = await this.opts.store.readSpec(runId);
    } catch {
      /* run already gone */
    }
    const rt = this.runtime();
    const left: string[] = [];
    const note = (what: string, r: { ok: boolean; error?: string }): void => {
      // Removed by hand already, or never there.
      if (!r.ok && !/no such (container|image)/i.test(r.error ?? '')) left.push(`${what}: ${(r.error ?? '').trim()}`);
    };
    // Every deployed version, not only the live one: a stopped version still
    // holds its process record (host) or container and image (docker).
    for (const a of arts) {
      if (!a.deploy || !spec || !this.opts.router) continue;
      const { containerName, port, imageTag } = a.deploy;
      note(
        containerName,
        await deleteContainerAndDeregister(containerName, spec.meta.name, port, this.opts.router, {
          dockerRmFn: (name) => rt.rm(name, port),
        }),
      );
      note(`image ${imageTag}`, await rt.rmi(imageTag));
    }
    // Stop & forget the active run if any
    const run = this.runs.get(runId);
    if (run) {
      // Forgotten first, so a turn that finds its session gone does not start it again.
      this.runs.delete(runId);
      await this.opts.sessionManager.stopSession(run.sessionName).catch(() => {});
    }
    await this.opts.store.deleteRunFiles(runId);
    return left.length ? { ok: true, warning: `not removed: ${left.join('; ')}` } : { ok: true };
  }

  /**
   * Done-mode chat message — classified into cosmetic / spec-delta /
   * structural and routed accordingly. Cosmetic runs the patcher inline;
   * spec-delta flips mode back to interview with a focused bootstrap;
   * structural posts a narrator note suggesting a new run.
   */
  async submitDoneModeMessage(runId: string, text: string): Promise<void> {
    const run = this.requireRun(runId);
    const state = await this.opts.store.readState(runId);
    if (state.mode !== 'done') {
      // Outside done mode, fall through to the standard interview answer flow
      return this.submitAnswer(runId, { value: '', freeform: text });
    }

    await this.opts.store.appendChat(runId, { role: 'user', kind: 'free', text });
    this.emit(run, { type: 'chat', entry: { role: 'user', kind: 'free', text } });

    const spec = await this.opts.store.readSpec(runId);
    const language = detectLanguage(await this.opts.store.readChat(runId));
    let cls: ClassifyResult;
    try {
      cls = await classifyFeedback({
        text,
        currentSpec: spec,
        language,
        llmCall: (p) => this.oneShot(`classifier-${runId}`, p, { model: 'haiku', turnNote: false }),
      });
    } catch (e) {
      const msg = `Could not classify this feedback, so nothing was changed: ${(e as Error).message}. Send it again.`;
      await this.opts.store.appendChat(runId, { role: 'system', kind: 'error', text: msg });
      this.emit(run, { type: 'chat', entry: { role: 'system', kind: 'error', text: msg } });
      return;
    }

    const announce = `I read this as a ${cls.class} change. ${cls.proposedAction}. Stop me if that's wrong.`;
    await this.opts.store.appendChat(runId, { role: 'system', kind: 'narrator', text: announce });
    this.emit(run, { type: 'chat', entry: { role: 'system', kind: 'narrator', text: announce } });

    await this.routeFeedback(runId, cls.class, text, spec);
  }

  /**
   * Make a version the one serving the app.
   *
   * A version deployed before is swapped in: the live one is stopped and the
   * target restarted on its recorded port. One never deployed — a patched
   * version, typically — goes through the deploy stage, which puts it live and
   * stops the version it replaces.
   */
  async promoteVersion(runId: string, toVersion: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.opts.router) return { ok: false, error: 'router not configured' };
    const versionsDir = this.opts.store.versionsDir(runId);
    const target = listVersions(versionsDir).find((v) => v.version === toVersion);
    if (!target) return { ok: false, error: `no version ${toVersion}` };
    const spec = await this.opts.store.readSpec(runId);
    if (!target.deploy) {
      const r = await this.deployStage({
        runId,
        version: toVersion,
        worktreePath: target.worktreePath,
        slug: spec.meta.name,
      });
      return r.ok ? { ok: true } : { ok: false, error: r.reason };
    }
    const live = liveVersion(await this.opts.store.readArtifacts(runId));
    const rt = this.runtime();
    const r = await swapVersion({
      versionsDir,
      fromVersion: live?.version ?? toVersion,
      toVersion,
      slug: spec.meta.name,
      router: this.opts.router,
      startContainer: rt.start,
      stopContainer: rt.stop,
    });
    if (r.ok) {
      // Re-recording the deploy is what marks the target as the live version.
      await this.opts.store.recordDeploy(runId, toVersion, target.deploy);
      const run = this.runs.get(runId);
      if (run) this.emit(run, { type: 'app-url', url: target.deploy.url, version: toVersion });
    }
    return r;
  }

  /**
   * Used by spec-delta to open the focused interview: an interview turn like any other,
   * except that without it there is no focused interview, so when it fails the run goes
   * back to `done` and the feedback can be sent again.
   */
  async injectSystemMessage(runId: string, text: string): Promise<void> {
    const run = this.requireRun(runId);
    this.fireDriveTurn(run, `[system] ${text}`, async () => {
      if (!run.deltaPending) return;
      run.deltaPending = false;
      // A build the user started meanwhile keeps its mode.
      if ((await this.opts.store.readState(runId)).mode === 'interview') await this.opts.store.setMode(runId, 'done');
    });
  }

  /** Used by spec-delta to flip mode back to 'interview' for the focused
      interview, AND mark the run so the next interview-complete auto-fires
      a build (no need for the user to click Start Build for a delta rerun). */
  async setModeForDelta(runId: string): Promise<void> {
    await this.opts.store.setMode(runId, 'interview');
    const run = this.runs.get(runId);
    if (run) {
      run.deltaPending = true;
      const spec = await this.opts.store.readSpec(runId);
      this.emit(run, { type: 'spec-updated', spec });
    }
  }

  private async routeFeedback(runId: string, klass: FeedbackClass, text: string, spec: AppSpec): Promise<void> {
    const run = this.requireRun(runId);
    if (klass === 'cosmetic') {
      await this.runPatcherFlow(runId, text);
      return;
    }
    if (klass === 'spec-delta') {
      await startSpecDeltaInterview(this, runId, text, spec);
      return;
    }
    // structural
    const note = 'This sounds like a different app entirely. Click + New in the sidebar to start a fresh ultraapp run.';
    await this.opts.store.appendChat(runId, { role: 'system', kind: 'narrator', text: note });
    this.emit(run, { type: 'chat', entry: { role: 'system', kind: 'narrator', text: note } });
  }

  private async runPatcherFlow(runId: string, feedback: string): Promise<void> {
    const run = this.requireRun(runId);
    const versionsDir = this.opts.store.versionsDir(runId);
    const versions = listVersions(versionsDir);
    const current = liveVersion(versions) ?? versions[versions.length - 1];
    if (!current?.worktreePath) {
      const err = 'no buildable worktree found for patcher';
      this.emit(run, { type: 'error', message: err });
      return;
    }

    // The patch is made on a copy, so the version serving the app is untouched
    // until the new one is promoted.
    const fork = forkVersion(versionsDir, current.worktreePath);
    const patch = await runPatcher({
      worktreePath: fork.worktreePath,
      feedback,
      llmCall: (p) => this.oneShot(`patcher-${runId}`, p, { model: 'opus', cwd: fork.worktreePath }),
      validate: async (a) => {
        const v = await runFixOnFailure({ ...a, maxRounds: 0, contract: this.buildContract() });
        return { ...v, reason: [v.failingCommand, v.lastError].filter(Boolean).join(': ') };
      },
    }).catch((e: unknown): PatcherResult => ({ ok: false, reason: (e as Error).message }));
    if (!patch.ok) {
      fs.rmSync(path.dirname(fork.worktreePath), { recursive: true, force: true });
      const msg = `Patcher failed: ${patch.reason ?? 'unknown'}`;
      await this.opts.store.appendChat(runId, { role: 'system', kind: 'error', text: msg });
      this.emit(run, { type: 'chat', entry: { role: 'system', kind: 'error', text: msg } });
      return;
    }
    const version = snapshotVersion(versionsDir, { ...fork, source: 'patcher' });
    const msg = `Patched and saved as ${version}. Promote it from the Versions panel to deploy it in place of the live version.`;
    await this.opts.store.appendChat(runId, { role: 'system', kind: 'narrator', text: msg });
    this.emit(run, { type: 'chat', entry: { role: 'system', kind: 'narrator', text: msg } });
  }

  /** One turn on a session of its own, stopped with it. */
  private async oneShot(
    name: string,
    prompt: string,
    config: { model: string; cwd?: string; turnNote?: boolean },
  ): Promise<{ output: string }> {
    const sessionName = `${name}-${Date.now()}`;
    await this.opts.sessionManager.startSession({
      name: sessionName,
      engine: 'claude',
      permissionMode: 'bypassPermissions',
      ...config,
    });
    try {
      const r = await this.opts.sessionManager.sendMessage(sessionName, prompt);
      if (r.error) throw new Error(r.error);
      return r;
    } finally {
      await this.opts.sessionManager.stopSession(sessionName).catch(() => {});
    }
  }

  private onBuildEvent(ev: BuildEvent): void {
    const run = this.runs.get(ev.runId);
    if (!run) return;
    // Always emit raw event for the dashboard mode pill.
    this.emit(run, { type: 'build-event', event: ev });
    // The narrator (started and stopped in runBuild) writes the build's chat,
    // except for why it failed, which must not depend on a model's reply.
    if (ev.type === 'build-failed') {
      const entry: ChatEntry = { role: 'system', kind: 'error', text: `Build failed (${ev.phase}): ${ev.reason}` };
      this.trackBackground(this.opts.store.appendChat(ev.runId, entry));
      this.emit(run, { type: 'chat', entry });
    }
    this.narrators.get(ev.runId)?.push(ev);
  }

  /**
   * Drain all in-flight background work (driveTurn chains, chat entries of
   * a build, narrator finalisation). Tests should await this in their
   * cleanup hook before removing the per-run tmp directory.
   */
  async waitForIdle(): Promise<void> {
    while (this.inflightWork.size > 0) {
      await Promise.allSettled([...this.inflightWork]);
    }
  }

  private fireDriveTurn(run: ActiveRun, message: string, onSendFailed?: () => Promise<void>): void {
    this.trackBackground(this.driveTurn(run, message, onSendFailed));
  }

  private trackBackground<T>(p: Promise<T>): void {
    // Nobody awaits this work, and a rejection no one handles would end the process.
    const tracked = p
      .catch((err: unknown) => console.warn(`[ultraapp] background work failed: ${(err as Error).message}`))
      .finally(() => this.inflightWork.delete(tracked));
    this.inflightWork.add(tracked);
  }

  private async driveTurn(run: ActiveRun, message: string, onSendFailed?: () => Promise<void>): Promise<void> {
    try {
      let output: string;
      try {
        const r = await this.sendInterview(run, message);
        if (r.error) throw new Error(r.error);
        output = r.output;
      } catch (e) {
        await onSendFailed?.();
        throw e;
      }
      // Debug capture for trace authoring: when UA_DEBUG_TURNS=<dir> is set,
      // append every turn's (in, out) pair to <dir>/<runId>.turns.jsonl. No
      // effect when unset. Used by scripts/ua-capture-trace.mjs to rebuild a
      // replayable JSONL trace from a real interview run.
      const debugDir = process.env.UA_DEBUG_TURNS;
      if (debugDir) {
        try {
          fs.mkdirSync(debugDir, { recursive: true });
          fs.appendFileSync(
            path.join(debugDir, `${run.runId}.turns.jsonl`),
            JSON.stringify({ ts: new Date().toISOString(), in: message, out: output }) + '\n',
          );
        } catch {
          /* best-effort */
        }
      }
      const parsed = parseInterviewReply(output);

      if (parsed.kind === 'tools' || parsed.kind === 'tools-and-question') {
        const results = await runToolCalls({
          runId: run.runId,
          store: this.opts.store,
          extractMetadata: (ref) => this.extractAddedFileMetadata(run.runId, ref),
          calls: parsed.toolCalls,
        });
        const spec = await this.opts.store.readSpec(run.runId);
        this.emit(run, { type: 'spec-updated', spec });
        const followup = results
          .map(
            (r) =>
              `<tool_result name="${r.name}">${r.ok ? JSON.stringify(r.result) : `ERROR: ${r.error}`}</tool_result>`,
          )
          .join('\n');
        if (parsed.kind === 'tools-and-question') {
          // Claude already wrote the next question; surface it to the user
          // immediately. Send the tool_result followup in the background so
          // the LLM sees the tool succeeded — but we don't block the user
          // on its reply (it's typically a "thanks, continuing" no-op).
          await this.opts.store.appendChat(run.runId, {
            role: 'assistant',
            kind: 'question',
            text: parsed.question.question,
            payload: { ...parsed.question },
          });
          this.emit(run, { type: 'question', question: parsed.question });
          this.fireDriveTurn(run, followup);
          return;
        }
        this.fireDriveTurn(run, followup);
        return;
      }

      if (parsed.kind === 'question') {
        await this.opts.store.appendChat(run.runId, {
          role: 'assistant',
          kind: 'question',
          text: parsed.question.question,
          payload: { ...parsed.question },
        });
        this.emit(run, { type: 'question', question: parsed.question });
        return;
      }

      if (parsed.kind === 'complete') {
        await this.opts.store.appendChat(run.runId, {
          role: 'assistant',
          kind: 'narrator',
          text: parsed.summary,
        });
        this.emit(run, { type: 'interview-complete', summary: parsed.summary });
        // If this completion came out of a spec-delta focused interview, the
        // user already signalled their intent to rebuild — auto-start so they
        // don't have to click again. Best-effort: a strict-validation failure
        // surfaces as an error chat entry and the user can fix + click Build.
        if (run.deltaPending) {
          run.deltaPending = false;
          const note = 'Spec delta complete — auto-starting build.';
          await this.opts.store.appendChat(run.runId, {
            role: 'system',
            kind: 'narrator',
            text: note,
          });
          this.emit(run, {
            type: 'chat',
            entry: { role: 'system', kind: 'narrator', text: note },
          });
          this.startBuild(run.runId).catch((err) => {
            const msg = `Auto-build failed: ${(err as Error).message}`;
            void this.opts.store.appendChat(run.runId, {
              role: 'system',
              kind: 'error',
              text: msg,
            });
            this.emit(run, {
              type: 'chat',
              entry: { role: 'system', kind: 'error', text: msg },
            });
          });
        }
        return;
      }

      if (parsed.kind === 'text') {
        await this.opts.store.appendChat(run.runId, {
          role: 'assistant',
          kind: 'free',
          text: parsed.text,
        });
        this.emit(run, {
          type: 'chat',
          entry: { role: 'assistant', kind: 'free', text: parsed.text },
        });
        return;
      }

      await this.turnFailed(run, parsed.reason);
    } catch (e) {
      await this.turnFailed(run, (e as Error).message);
    }
  }

  /** Kept in the chat as well as streamed, so it is still there after a reload. */
  private async turnFailed(run: ActiveRun, message: string): Promise<void> {
    this.emit(run, { type: 'error', message });
    await this.opts.store.appendChat(run.runId, { role: 'system', kind: 'error', text: `[error] ${message}` });
  }

  /**
   * One message to the interview session, started again if it is gone.
   *
   * The session manager unloads an idle session and keeps its conversation, and
   * starting it by name resumes that. Only its "not found" is retried: the
   * message was not delivered then, so no turn is run twice.
   */
  private async sendInterview(run: ActiveRun, message: string): Promise<{ output: string; error?: string }> {
    const session = this.ensureSession(run);
    await session;
    try {
      return await this.opts.sessionManager.sendMessage(run.sessionName, message);
    } catch (err) {
      const gone = (err as Error).message === `Session '${run.sessionName}' not found`;
      if (!gone || this.runs.get(run.runId) !== run) throw err;
      // Another turn may have started it again already.
      if (run.session === session) run.session = undefined;
      await this.ensureSession(run);
      return this.opts.sessionManager.sendMessage(run.sessionName, message);
    }
  }

  private emit(run: ActiveRun, ev: RunEvent): void {
    run.emitter.emit('event', ev);
  }

  /**
   * The in-memory handle for a run, created from the store on first use.
   *
   * Runs live on disk; this map holds only what this process has touched, so a
   * run created before a restart is picked up here rather than reported unknown.
   * Its interview session is not started until a turn needs it.
   */
  private requireRun(runId: string): ActiveRun {
    const existing = this.runs.get(runId);
    if (existing) return existing;
    let onDisk = false;
    try {
      onDisk = fs.existsSync(path.join(this.opts.store.runDirAbsolute(runId), 'state.json'));
    } catch {
      /* malformed id */
    }
    if (!onDisk) throw new Error(`unknown runId: ${runId}`);
    const run: ActiveRun = { runId, sessionName: `ultraapp-${runId}`, emitter: new EventEmitter() };
    this.runs.set(runId, run);
    return run;
  }

  /**
   * Make sure the run's interview session exists in this process.
   *
   * Started by name, so for a run picked up after a restart the session manager
   * resumes the conversation it persisted under that name. A failed start is not
   * remembered; the next turn tries again.
   */
  private ensureSession(run: ActiveRun): Promise<void> {
    run.session ??= this.opts.sessionManager
      .startSession({
        name: run.sessionName,
        engine: 'claude',
        model: 'opus',
        cwd: process.cwd(),
        systemPrompt: this.skillContent,
        permissionMode: 'bypassPermissions',
        turnNote: false,
      })
      .then(
        () => undefined,
        (err: unknown) => {
          run.session = undefined;
          throw err;
        },
      );
    return run.session;
  }
}

function detectLanguage(chat: ChatEntry[]): 'zh' | 'en' {
  for (const e of chat) {
    if (e.role !== 'user') continue;
    if (/[一-龥]/.test(e.text)) return 'zh';
    return 'en';
  }
  return 'en';
}

function loadSkill(skillPath?: string): string {
  if (skillPath) {
    try {
      return fs.readFileSync(skillPath, 'utf8');
    } catch {
      /* fall through */
    }
  }
  // Resolve relative to this module: src/ultraapp/manager.ts → ../../skills/ultraapp/SKILL.md
  // After build, dist/src/ultraapp/manager.js → ../../../skills/ultraapp/SKILL.md
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../skills/ultraapp/SKILL.md'),
    path.resolve(here, '../../../skills/ultraapp/SKILL.md'),
    path.resolve(process.cwd(), 'skills/ultraapp/SKILL.md'),
  ];
  for (const c of candidates) {
    try {
      return fs.readFileSync(c, 'utf8');
    } catch {
      /* try next */
    }
  }
  // Test fallback — minimal but functional contract
  return [
    'You are running the ultraapp interview. Emit one question per turn as a fenced ```question JSON block with',
    '{"question": str, "options": [{"label": str, "value": str}], "recommended": str, "freeformAccepted": bool, "context"?: str}.',
    'Use <tool name="update_spec">[...JSON Patch...]</tool>, <tool name="extract_metadata">{"ref": str}</tool>,',
    '<tool name="check_completeness">{}</tool>. End with [INTERVIEW: COMPLETE] when done.',
  ].join(' ');
}
