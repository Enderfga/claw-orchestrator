/**
 * A2A Session — the `a2a` engine: a remote agent that speaks the Agent2Agent
 * protocol (A2A 1.0, JSON-RPC binding), driven as a session.
 *
 * `src/a2a/server.ts` is the other half, where clawo is the agent. Here it is
 * the client:
 *
 *   - `start()` reads the agent card (`src/a2a/client.ts`): the endpoint, whether
 *     the agent streams, the credential it takes, its skills, and whether it
 *     declares clawo's session extension.
 *   - each send is one message, in the context (`contextId`) the agent opened on
 *     the first one, so the agent keeps the conversation. With `streaming` on
 *     the card it goes by `SendStreamingMessage` and the reply streams as it
 *     arrives; otherwise by `SendMessage` with `returnImmediately`, and the task
 *     is polled with `GetTask` until it ends. A stream that closes before its
 *     task ends, or is cut, is followed the same way.
 *   - an interrupt is `CancelTask` on the task in flight; a message mid-turn is a
 *     message naming that task.
 *   - usage is what the agent reports under the session extension; an agent that
 *     reports none has its tokens estimated from the text, as other engines do.
 *
 * What the protocol has no channel for is refused at start, not dropped: a
 * model, a skill, session fields, a sandbox or a per-message `plan` on an agent
 * that does not declare the session extension; images on an agent whose card
 * takes none. A task that waits on input (INPUT_REQUIRED) ends the turn with the
 * agent's question as its reply, and the next send answers it, in that task.
 * The session's settings and instructions go with each message until the agent
 * has opened a context, and a reply past `MAX_TURN_TEXT_CHARS` fails the turn.
 */

import { EventEmitter } from 'node:events';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { A2aClient, isUnreachable, type FetchLike } from './a2a/client.js';
import {
  A2aError,
  A2A_ERROR,
  CLAWO_SESSION_EXTENSION,
  INTERRUPTED_STATES,
  isTerminal,
  normalizeState,
  partsText,
  readStreamResponse,
  type Artifact,
  type Message,
  type Part,
  type Task,
  type TaskState,
} from './a2a/protocol.js';
import { DEFAULT_HISTORY_LIMIT, MAX_HISTORY_ITEMS, SESSION_EVENT, TURN_TIMEOUT_MS } from './constants.js';
import { resolveA2aAgent } from './engine-presets.js';
import { estimateTokens, resolveAlias } from './models.js';
import type {
  A2aAgentConfig,
  CostBreakdown,
  EffortLevel,
  ISession,
  SessionConfig,
  SessionSendOptions,
  SessionStats,
  StreamEvent,
  TurnResult,
} from './types.js';

/** How long to wait before each poll of a task when the agent does not stream: soon at first, then every second. */
const POLL_MS = [250, 500, 1_000];
/** How long after a cancel the turn is waited for before it is ended here. */
const CANCEL_GRACE_MS = 15_000;
/** How long a task's agent may be out of reach before the turn is given up. */
const UNREACHABLE_MS = 5 * 60_000;
/** The longest wait between two polls of an agent out of reach. */
const UNREACHABLE_POLL_MS = 10_000;
/** The most artifact text one turn takes; an agent that sends more fails the turn. */
const MAX_TURN_TEXT_CHARS = 32 * 1024 * 1024;
const IMAGE_MEDIA: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/** `CancelTask` calls not answered yet, and stopped turns still waiting for the agent to name their task. */
const pendingCancels = new Set<Promise<unknown>>();

function trackCancel(p: Promise<unknown>): void {
  const settled = p.then(
    () => undefined,
    () => undefined,
  );
  pendingCancels.add(settled);
  void settled.then(() => pendingCancels.delete(settled));
}

/** Resolves once the cancels of every a2a session have reached their agents, or after `limitMs`: for a process about to exit. */
export async function a2aCancelsSent(limitMs: number): Promise<void> {
  if (!pendingCancels.size) return;
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, limitMs)));
  const sent = (async () => {
    // A stopped turn whose task is named only now adds its CancelTask.
    while (pendingCancels.size) await Promise.all(pendingCancels);
  })();
  await Promise.race([sent, limit]);
  clearTimeout(timer);
}

/** The turn in flight. */
interface RunningTurn {
  taskId?: string;
  state?: TaskState;
  /** Closes the turn's connection to the agent. */
  abort: AbortController;
  /** Ends the turn here with an error. */
  end: (reason: Error) => void;
  /** Ended here: what the agent still answers is read only for the task to cancel. */
  ended?: boolean;
  /** The turn's exchange with the agent, settled once its connection is closed. */
  reading?: Promise<void>;
  cancelRequested: boolean;
  timedOut?: boolean;
}

/** What a turn learned from the agent's events. */
interface TurnState {
  taskId?: string;
  state?: TaskState;
  /** Artifact text by id, in the order the artifacts arrived. */
  artifacts: Map<string, string>;
  /** Characters of artifact text so far. */
  artifactChars: number;
  /** Why the turn was given up here, when it was: the agent sent more than it may. */
  refused?: string;
  /** The text of a direct `Message` reply, or of the last status message. */
  messageText: string;
  statusText: string;
  usage?: { tokensIn: number; tokensOut: number; cachedTokens?: number; costUsd?: number };
}

export class PersistentA2aSession extends EventEmitter implements ISession {
  private readonly options: SessionConfig;
  private readonly agent: A2aAgentConfig;
  private readonly fetchImpl?: FetchLike;
  private client: A2aClient | null = null;
  private contextId?: string;
  /** A task that waits on input: the next send answers it. */
  private pendingTaskId?: string;
  private _isReady = false;
  private _isPaused = false;
  private _isBusy = false;
  private _startTime: string | null = null;
  private _history: Array<{ time: string; type: string; event: unknown }> = [];
  /** No context is open yet: the next message carries the session's settings and instructions. */
  private firstMessage = true;
  private pendingInstructions?: string;

  private turn?: RunningTurn;

  public sessionId?: string;
  private _stats = {
    turns: 0,
    turnsSucceeded: 0,
    toolCalls: 0,
    toolErrors: 0,
    tokensIn: 0,
    tokensOut: 0,
    cachedTokens: 0,
    costUsd: 0,
    tokensEstimated: false,
    lastActivity: null as string | null,
  };

  constructor(config: SessionConfig, opts: { fetch?: FetchLike } = {}) {
    super();
    const agent = resolveA2aAgent(config.a2aAgent);
    if (!agent)
      throw new Error("engine 'a2a' needs `a2aAgent`: a bundled preset id, the agent's URL, or an inline config");
    this.agent = agent;
    this.options = { ...config };
    this.fetchImpl = opts.fetch;
  }

  // ── Property accessors ─────────────────────────────────────────────────

  get pid(): number | undefined {
    return undefined;
  }
  get isReady(): boolean {
    return this._isReady;
  }
  get isPaused(): boolean {
    return this._isPaused;
  }
  get isBusy(): boolean {
    return this._isBusy;
  }
  /** The context the agent keeps this conversation under; a later session resumes it. */
  get a2aContextId(): string | undefined {
    return this.contextId;
  }
  /** A model per send goes in the session extension, which only an agent that declares it reads. */
  get perSendModel(): boolean {
    return this.client?.sessionExtension === true;
  }
  /**
   * A plan per send goes in the session extension, as `plan`; to an agent without
   * it, clawo puts the plan instruction in the message.
   */
  get planPerSend(): boolean {
    return this.client?.sessionExtension === true;
  }
  /**
   * clawo's side question runs on a read-only session of the agent, which only an
   * agent that declares the session extension can be asked for (`sandboxMode`).
   */
  get asideUnavailable(): string | undefined {
    if (!this.client || this.client.sessionExtension) return undefined;
    return (
      `session_aside is not supported on a2a agent ${this.label}: a side question runs on a read-only ` +
      `session of the agent, and its card declares no way to set it (clawo's session extension, ${CLAWO_SESSION_EXTENSION})`
    );
  }
  /** A turn is in flight (what `interruptRun` stops). */
  get turnRunning(): boolean {
    return this.turn !== undefined;
  }

  private get label(): string {
    return this.agent.name || new URL(this.agent.url).host;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────

  async start(): Promise<this> {
    const client = await A2aClient.connect(this.agent, { fetch: this.fetchImpl });
    const ext = client.sessionExtension;
    const refuse = (what: string) =>
      new Error(
        `${what} is not supported on a2a agent ${this.label}: its card declares no way to set it (clawo's session extension, ${CLAWO_SESSION_EXTENSION})`,
      );
    if (!ext) {
      if (this.agent.skill) throw refuse(`skill '${this.agent.skill}'`);
      if (this.agent.session && Object.keys(this.agent.session).length) throw refuse('a2aAgent.session');
      if (this.options.model) throw refuse(`model '${this.options.model}'`);
      if (this.options.sandboxMode) throw refuse(`sandboxMode '${this.options.sandboxMode}'`);
      if (this.options.effort && this.options.effort !== 'auto') {
        this.emit(
          SESSION_EVENT.LOG,
          `[a2a:${this.label}] effort '${this.options.effort}' is not sent: the agent takes none`,
        );
      }
    }
    if (this.agent.skill) {
      const ids = (client.card.skills ?? []).map((s) => s.id);
      if (!ids.includes(this.agent.skill)) {
        throw new Error(
          `a2a agent ${this.label} has no skill '${this.agent.skill}'; its card lists ${ids.join(', ') || 'none'}`,
        );
      }
    }
    this.client = client;
    if (this.options.resumeSessionId) {
      this.contextId = this.options.resumeSessionId;
      this.firstMessage = false;
    } else {
      const instructions = [this.options.systemPrompt, this.options.appendSystemPrompt]
        .map((t) => t?.trim())
        .filter(Boolean)
        .join('\n\n');
      this.pendingInstructions = instructions || undefined;
    }
    this.sessionId = `a2a-${this.label.replace(/[^A-Za-z0-9.-]/g, '_')}-${Date.now().toString(36)}`;
    this._startTime = new Date().toISOString();
    this._isReady = true;
    this.emit(SESSION_EVENT.READY);
    this.emit(SESSION_EVENT.INIT, { type: 'system', subtype: 'init', session_id: this.sessionId });
    return this;
  }

  stop(): void {
    this._isReady = false;
    this._isPaused = false;
    if (this.turn) this._giveUp(this.turn, new Error('the session stopped'));
  }

  /**
   * End the turn here at once and have the agent cancel its task. While the
   * agent has not named the task, its answer is read on for a grace period: a
   * connection closed before that leaves the task running with nobody to stop it.
   */
  private _giveUp(turn: RunningTurn, reason: Error): void {
    turn.cancelRequested = true;
    turn.ended = true;
    turn.end(reason);
    if (turn.taskId) {
      this._cancelTask(turn.taskId, turn);
      turn.abort.abort(reason);
      return;
    }
    if (turn.reading) trackCancel(turn.reading);
    setTimeout(() => turn.abort.abort(reason), CANCEL_GRACE_MS).unref?.();
  }

  pause(): void {
    this._isPaused = true;
    this.emit(SESSION_EVENT.PAUSED, { sessionId: this.sessionId });
  }
  resume(): void {
    this._isPaused = false;
    this.emit(SESSION_EVENT.RESUMED, { sessionId: this.sessionId });
  }

  /**
   * Stop the turn in flight: `CancelTask` on its task, or, while the agent has
   * not yet named the task, as soon as it does. The turn ends when the agent
   * reports the task canceled; if it does not within a grace period, or the
   * cancel cannot be sent, it is ended here.
   */
  interruptRun(): boolean {
    const turn = this.turn;
    if (!turn || turn.cancelRequested) return false;
    turn.cancelRequested = true;
    if (turn.taskId) this._cancelTask(turn.taskId, turn);
    const timer = setTimeout(() => turn.abort.abort(new Error('interrupted')), CANCEL_GRACE_MS);
    timer.unref?.();
    turn.abort.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    return true;
  }

  private _cancelTask(taskId: string, turn: RunningTurn): void {
    if (!this.client) return;
    const cancel = this.client.call('CancelTask', { id: taskId });
    trackCancel(cancel);
    cancel.then(
      () => undefined,
      (err) => {
        // Already over: the turn ends with the task's own state.
        if (err instanceof A2aError && err.code === A2A_ERROR.TaskNotCancelable) return;
        this.emit(SESSION_EVENT.LOG, `[a2a:${this.label}] CancelTask failed: ${(err as Error).message}`);
        turn.abort.abort(new Error('interrupted'));
      },
    );
  }

  /**
   * Hand `text` to the task in flight: a message naming it. False when no task
   * is running or the agent refuses (an agent need not take one mid-task).
   */
  async deliverMidTurn(text: string): Promise<boolean> {
    const turn = this.turn;
    const client = this.client;
    if (!turn?.taskId || !client || isTerminal(turn.state) || turn.cancelRequested) return false;
    try {
      await client.call('SendMessage', {
        message: {
          messageId: crypto.randomUUID(),
          role: 'ROLE_USER',
          taskId: turn.taskId,
          ...(this.contextId ? { contextId: this.contextId } : {}),
          parts: [{ text }],
        },
        configuration: { returnImmediately: true },
      });
      this._addHistory({ time: new Date().toISOString(), type: 'mid_turn', event: { taskId: turn.taskId, text } });
      return true;
    } catch (err) {
      this.emit(
        SESSION_EVENT.LOG,
        `[a2a:${this.label}] message to task ${turn.taskId} refused: ${(err as Error).message}`,
      );
      return false;
    }
  }

  // ── send() ─────────────────────────────────────────────────────────────

  async send(
    message: string | unknown[],
    options: SessionSendOptions = {},
  ): Promise<TurnResult | { requestId: number; sent: boolean }> {
    if (!this._isReady || !this.client) throw new Error('Session not ready. Call start() first.');
    if (this._isBusy) throw new Error('A turn is already running on this A2A session');
    const client = this.client;
    const ext = client.sessionExtension;
    if (!ext && options.plan) {
      throw new Error(`plan is not supported on a2a agent ${this.label}: its card declares no way to ask for it`);
    }
    if (!ext && options.model) {
      throw new Error(`a model per send is not supported on a2a agent ${this.label}`);
    }
    if (!ext && options.effort && options.effort !== 'auto') {
      throw new Error(`effort is not supported on a2a agent ${this.label}: its card declares no way to set it`);
    }
    let text = typeof message === 'string' ? message : JSON.stringify(message);
    if (this.pendingInstructions) text = `${this.pendingInstructions}\n\n---\n\n${text}`;
    const parts: Part[] = [{ text }, ...this._imageParts(options.images ?? [])];

    const metadata = ext ? this._extensionMetadata(options) : undefined;
    const msg: Message = {
      messageId: crypto.randomUUID(),
      role: 'ROLE_USER',
      parts,
      ...(this.contextId ? { contextId: this.contextId } : {}),
      ...(this.pendingTaskId ? { taskId: this.pendingTaskId } : {}),
      ...(metadata ? { metadata } : {}),
    };
    const run = this._turn(msg, text, options);
    if (!options.waitForComplete) {
      run.catch((err) => this._emitError(err as Error));
      return { requestId: this._stats.turns + 1, sent: true };
    }
    return run;
  }

  /** The session extension's metadata for this message: the session's fields on the first one. */
  private _extensionMetadata(options: SessionSendOptions): Record<string, unknown> {
    const fields: Record<string, unknown> = {};
    if (this.firstMessage) {
      Object.assign(fields, this.agent.session ?? {});
      if (this.agent.skill) fields.skill = this.agent.skill;
      if (this.options.model) fields.model = this.options.model;
      if (this.options.sandboxMode) fields.sandboxMode = this.options.sandboxMode;
    }
    const effort = options.effort ?? (this.options.effort !== 'auto' ? this.options.effort : undefined);
    if (effort) fields.effort = effort;
    if (options.model) fields.model = options.model;
    if (options.plan) fields.plan = true;
    if (options.timeout) fields.timeout = options.timeout;
    return { [CLAWO_SESSION_EXTENSION]: fields };
  }

  /** Images as raw parts, refused when the agent's card takes none of their type. */
  private _imageParts(images: string[]): Part[] {
    if (images.length === 0) return [];
    const accepted = new Set(
      (this.client?.card.defaultInputModes ?? []).map((m) => m.split(';')[0].trim().toLowerCase()),
    );
    return images.map((file) => {
      const mediaType = IMAGE_MEDIA[path.extname(file).toLowerCase()];
      if (!mediaType || !(accepted.has(mediaType) || accepted.has('image/*') || accepted.has('*/*'))) {
        throw new Error(
          `images are not supported on a2a agent ${this.label}: its card takes ${[...accepted].join(', ') || 'no declared input types'}, not ${mediaType ?? path.extname(file)}`,
        );
      }
      return { raw: fs.readFileSync(file).toString('base64'), mediaType, filename: path.basename(file) };
    });
  }

  private async _turn(msg: Message, sentText: string, options: SessionSendOptions): Promise<TurnResult> {
    let end!: (reason: Error) => void;
    const ended = new Promise<never>((_, reject) => (end = reject));
    const turn: RunningTurn = { abort: new AbortController(), end, cancelRequested: false };
    this.turn = turn;
    this._isBusy = true;
    const timer = setTimeout(() => {
      turn.timedOut = true;
      this._giveUp(turn, new Error(`Timeout waiting for a2a agent ${this.label} to finish the turn`));
    }, options.timeout || TURN_TIMEOUT_MS);
    const state: TurnState = { artifacts: new Map(), artifactChars: 0, messageText: '', statusText: '' };
    const onText = (chunk: string) => {
      if (!chunk) return;
      this.emit(SESSION_EVENT.TEXT, chunk);
      try {
        options.callbacks?.onText?.(chunk);
      } catch {
        // A caller's callback failing does not fail the turn.
      }
    };
    let transportError: Error | undefined;
    try {
      turn.reading = this._exchange(msg, turn, options, (raw) => this._absorb(raw, state, turn, onText, options));
      await Promise.race([turn.reading, ended]);
    } catch (err) {
      transportError = err as Error;
    } finally {
      clearTimeout(timer);
    }
    // A task given up on here is not left running on the agent.
    if ((state.refused || transportError) && turn.taskId && !isTerminal(turn.state) && !turn.cancelRequested) {
      this._cancelTask(turn.taskId, turn);
    }
    this.turn = undefined;
    this._isBusy = false;
    return this._endTurn(state, turn, sentText, transportError);
  }

  /**
   * Send the message and hand `absorb` what the agent answers until it says the
   * turn is over. The task is polled to its end when the agent does not stream,
   * and when its stream closed or was cut before that.
   */
  private async _exchange(
    msg: Message,
    turn: RunningTurn,
    options: SessionSendOptions,
    absorb: (raw: unknown) => boolean,
  ): Promise<void> {
    const client = this.client!;
    const signal = turn.abort.signal;
    let done = false;
    if (client.streaming) {
      try {
        for await (const result of client.stream('SendStreamingMessage', { message: msg }, signal)) {
          if ((done = absorb(result))) break;
        }
      } catch (err) {
        if (!turn.taskId || signal.aborted || !isUnreachable(err)) throw err;
        this._logUnreachable(turn.taskId, err as Error);
      }
    } else {
      done = absorb(
        await client.call(
          'SendMessage',
          { message: msg, configuration: { returnImmediately: true } },
          // The turn's own timer ends the turn; the answer is waited for past it, for the task it names.
          { signal, timeoutMs: (options.timeout || TURN_TIMEOUT_MS) + CANCEL_GRACE_MS },
        ),
      );
    }
    let wait = 0;
    let lostAt: number | undefined;
    for (let poll = 0; !done && turn.taskId; poll++) {
      await sleep(wait || POLL_MS[Math.min(poll, POLL_MS.length - 1)], signal);
      let task: unknown;
      try {
        task = await client.call('GetTask', { id: turn.taskId }, { signal });
      } catch (err) {
        if (signal.aborted || !isUnreachable(err)) throw err;
        if (lostAt === undefined) this._logUnreachable(turn.taskId, err as Error);
        lostAt ??= Date.now();
        if (Date.now() - lostAt >= UNREACHABLE_MS) throw err;
        wait = Math.min(wait ? wait * 2 : POLL_MS[0], UNREACHABLE_POLL_MS);
        continue;
      }
      wait = 0;
      lostAt = undefined;
      done = absorb({ task });
    }
  }

  private _logUnreachable(taskId: string, err: Error): void {
    this.emit(SESSION_EVENT.LOG, `[a2a:${this.label}] lost the agent on task ${taskId}, polling it: ${err.message}`);
  }

  /**
   * Take one response or stream event into the turn. True when the turn is over:
   * a direct message, a task in a terminal or interrupted state.
   */
  private _absorb(
    raw: unknown,
    state: TurnState,
    turn: RunningTurn,
    onText: (chunk: string) => void,
    options: SessionSendOptions,
  ): boolean {
    this._stats.lastActivity = new Date().toISOString();
    const event = readStreamResponse(raw);
    if (!event)
      throw new A2aError(A2A_ERROR.InvalidAgentResponse, `a2a agent ${this.label} sent an event of no known kind`);
    if (turn.ended) {
      if (event.kind === 'message') return true;
      turn.taskId ??= event.kind === 'task' ? event.task.id : event.event.taskId;
      if (turn.taskId) this._cancelTask(turn.taskId, turn);
      return turn.taskId !== undefined;
    }
    if (event.kind === 'message') {
      state.messageText = partsText(event.message.parts);
      if (event.message.contextId) this.contextId = event.message.contextId;
      onText(state.messageText);
      state.state = 'TASK_STATE_COMPLETED';
      return true;
    }
    if (event.kind === 'task') {
      const task = event.task as Task;
      this._noteTask(task.id, task.contextId, turn);
      this._readUsage(task.metadata, state);
      const s = normalizeState(task.status?.state);
      if (s) state.state = turn.state = s;
      // A polled task carries the whole artifacts; a stream's first event carries what there is so far.
      for (const a of task.artifacts ?? []) this._setArtifact(state, a, false, onText);
      const statusText = partsText(task.status?.message?.parts);
      if (statusText) state.statusText = statusText;
      return state.refused !== undefined || (s !== undefined && (isTerminal(s) || INTERRUPTED_STATES.has(s)));
    }
    if (event.kind === 'artifactUpdate') {
      this._noteTask(event.event.taskId, event.event.contextId, turn);
      this._setArtifact(state, event.event.artifact, event.event.append === true, onText);
      return state.refused !== undefined;
    }
    // statusUpdate
    const ev = event.event;
    this._noteTask(ev.taskId, ev.contextId, turn);
    this._readUsage(ev.metadata, state);
    const tool = (ev.metadata?.[CLAWO_SESSION_EXTENSION] as { toolUse?: { name?: string } } | undefined)?.toolUse;
    if (tool) {
      this._stats.toolCalls++;
      const payload = { name: tool.name ?? 'tool' };
      this.emit(SESSION_EVENT.TOOL_USE, payload);
      try {
        options.callbacks?.onToolUse?.(payload);
      } catch {
        // as above
      }
    }
    const s = normalizeState(ev.status?.state);
    if (s) state.state = turn.state = s;
    const statusText = partsText(ev.status?.message?.parts);
    if (statusText && !tool) state.statusText = statusText;
    return s !== undefined && (isTerminal(s) || INTERRUPTED_STATES.has(s));
  }

  private _noteTask(taskId: string | undefined, contextId: string | undefined, turn: RunningTurn): void {
    if (contextId) this.contextId = contextId;
    if (taskId && !turn.taskId) {
      turn.taskId = taskId;
      // A cancel asked for before the agent named the task.
      if (turn.cancelRequested) this._cancelTask(taskId, turn);
    }
  }

  private _setArtifact(state: TurnState, artifact: Artifact, append: boolean, onText: (chunk: string) => void): void {
    if (!artifact || typeof artifact !== 'object' || state.refused) return;
    const id = artifact.artifactId || 'artifact';
    const chunk = partsText(artifact.parts);
    const before = state.artifacts.get(id) ?? '';
    const after = append ? before + chunk : chunk;
    const chars = state.artifactChars - before.length + after.length;
    if (chars > MAX_TURN_TEXT_CHARS) {
      state.refused = `a2a agent ${this.label} sent a reply of over ${MAX_TURN_TEXT_CHARS} characters; the turn was given up`;
      return;
    }
    state.artifactChars = chars;
    state.artifacts.set(id, after);
    // Streamed text is what is new; a replacement that only extends it streams the rest.
    if (after.startsWith(before)) onText(after.slice(before.length));
  }

  private _readUsage(metadata: Record<string, unknown> | undefined, state: TurnState): void {
    const ext = metadata?.[CLAWO_SESSION_EXTENSION] as { usage?: Record<string, unknown> } | undefined;
    const u = ext?.usage;
    if (!u || typeof u.tokensIn !== 'number' || typeof u.tokensOut !== 'number') return;
    state.usage = {
      tokensIn: u.tokensIn,
      tokensOut: u.tokensOut,
      ...(typeof u.cachedTokens === 'number' ? { cachedTokens: u.cachedTokens } : {}),
      ...(typeof u.costUsd === 'number' ? { costUsd: u.costUsd } : {}),
    };
  }

  /** The turn's result event, its usage counted, and the next send's task. */
  private _endTurn(
    state: TurnState,
    turn: RunningTurn,
    sentText: string,
    transportError: Error | undefined,
  ): TurnResult {
    const reply =
      [...state.artifacts.values()].filter((t) => t).join('\n\n') || state.messageText || state.statusText || '';
    const s = state.state;
    this._stats.turns++;
    // The agent opened a context for these: later messages go into it, which keeps them.
    if (this.contextId) {
      this.firstMessage = false;
      this.pendingInstructions = undefined;
    }
    this._countUsage(state, sentText, reply);
    this.pendingTaskId =
      s === 'TASK_STATE_INPUT_REQUIRED' || s === 'TASK_STATE_AUTH_REQUIRED' ? turn.taskId : undefined;

    let error: string | undefined;
    if (state.refused) error = state.refused;
    else if (turn.timedOut && !isTerminal(s)) error = `Timeout waiting for a2a agent ${this.label} to finish the turn`;
    else if (turn.cancelRequested && (s === 'TASK_STATE_CANCELED' || !isTerminal(s))) error = 'interrupted';
    else if (transportError && !isTerminal(s)) error = transportError.message;
    else if (s === 'TASK_STATE_FAILED') error = state.statusText || `a2a agent ${this.label} failed the task`;
    else if (s === 'TASK_STATE_REJECTED')
      error = `a2a agent ${this.label} rejected the task${state.statusText ? `: ${state.statusText}` : ''}`;
    else if (s === 'TASK_STATE_CANCELED') error = `a2a agent ${this.label} canceled the task`;
    else if (s === 'TASK_STATE_AUTH_REQUIRED') {
      error = `a2a agent ${this.label} needs an authorization this client cannot give${state.statusText ? `: ${state.statusText}` : ''}`;
    } else if (s === undefined) error = `a2a agent ${this.label} ended the turn without a task state`;
    else if (!isTerminal(s) && !INTERRUPTED_STATES.has(s)) {
      error = `a2a agent ${this.label} ended the turn with its task still ${s}, and named no task to follow`;
    }

    const ok = error === undefined;
    if (ok) this._stats.turnsSucceeded++;
    const event: StreamEvent = {
      type: 'result',
      subtype: ok ? 'success' : 'error',
      result: ok ? reply : error,
      is_error: !ok,
      stop_reason: s === 'TASK_STATE_INPUT_REQUIRED' ? 'input_required' : ok ? 'end_turn' : 'error',
      session_id: this.sessionId,
      ...(turn.taskId ? { task_id: turn.taskId } : {}),
      ...(s ? { task_state: s } : {}),
      total_cost_usd: this._stats.costUsd,
    };
    this._addHistory({ time: this._stats.lastActivity ?? new Date().toISOString(), type: 'result', event });
    this.emit(SESSION_EVENT.RESULT, event);
    this.emit(SESSION_EVENT.TURN_COMPLETE, event);
    return { text: reply, event };
  }

  private _countUsage(state: TurnState, sentText: string, reply: string): void {
    const p = this.agent.pricing;
    if (state.usage) {
      this._stats.tokensIn += state.usage.tokensIn;
      this._stats.tokensOut += state.usage.tokensOut;
      this._stats.cachedTokens += state.usage.cachedTokens ?? 0;
      this._stats.tokensEstimated = false;
      if (typeof state.usage.costUsd === 'number') this._stats.costUsd += state.usage.costUsd;
      else if (p)
        this._stats.costUsd += (state.usage.tokensIn * p.input + state.usage.tokensOut * p.output) / 1_000_000;
      return;
    }
    const tokensIn = estimateTokens(sentText);
    const tokensOut = estimateTokens(reply);
    this._stats.tokensIn += tokensIn;
    this._stats.tokensOut += tokensOut;
    this._stats.tokensEstimated = true;
    if (p) this._stats.costUsd += (tokensIn * p.input + tokensOut * p.output) / 1_000_000;
  }

  // ── ISession surface ───────────────────────────────────────────────────

  getStats(): SessionStats & { sessionId?: string; uptime: number } {
    const window = this.agent.contextWindow ?? 0;
    return {
      turns: this._stats.turns,
      turnsSucceeded: this._stats.turnsSucceeded,
      toolCalls: this._stats.toolCalls,
      toolErrors: this._stats.toolErrors,
      tokensIn: this._stats.tokensIn,
      tokensOut: this._stats.tokensOut,
      cachedTokens: this._stats.cachedTokens,
      costUsd: Math.round(this._stats.costUsd * 10000) / 10000,
      isReady: this._isReady,
      startTime: this._startTime,
      lastActivity: this._stats.lastActivity,
      // The agent reports no context size; with a configured window, the conversation's tokens so far.
      contextPercent: window
        ? Math.min(100, Math.round(((this._stats.tokensIn + this._stats.tokensOut) / window) * 100))
        : 0,
      retries: 0,
      sessionId: this.sessionId,
      uptime: this._startTime ? Math.round((Date.now() - new Date(this._startTime).getTime()) / 1000) : 0,
      ...(this.contextId ? { a2aContextId: this.contextId } : {}),
      ...(this._stats.tokensEstimated ? { tokensEstimated: true } : {}),
    };
  }

  getHistory(limit = DEFAULT_HISTORY_LIMIT): Array<{ time: string; type: string; event: unknown }> {
    return this._history.slice(-limit);
  }

  getCost(): CostBreakdown {
    const p = this.agent.pricing;
    return {
      model: this.options.model || this.label,
      tokensIn: this._stats.tokensIn,
      tokensOut: this._stats.tokensOut,
      cachedTokens: this._stats.cachedTokens,
      pricing: { inputPer1M: p?.input ?? 0, outputPer1M: p?.output ?? 0, cachedPer1M: p?.cached },
      breakdown: { inputCost: 0, cachedCost: 0, outputCost: 0 },
      totalUsd: this._stats.costUsd,
    };
  }

  async compact(_summary?: string): Promise<TurnResult> {
    const text = 'An A2A agent manages its own context';
    return { text, event: { type: 'result', result: text, compacted: false } };
  }

  getEffort(): EffortLevel {
    return this.options.effort || 'auto';
  }
  setEffort(level: EffortLevel): void {
    this.options.effort = level;
  }
  resolveModel(alias: string): string {
    return resolveAlias(alias);
  }

  // ── Helpers ────────────────────────────────────────────────────────────

  private _emitError(err: Error): void {
    if (this.listenerCount(SESSION_EVENT.ERROR) > 0) this.emit(SESSION_EVENT.ERROR, err);
    else this.emit(SESSION_EVENT.LOG, `[a2a:${this.label}] ${err.message}`);
  }

  private _addHistory(entry: { time: string; type: string; event: unknown }): void {
    this._history.push(entry);
    if (this._history.length > MAX_HISTORY_ITEMS) this._history.shift();
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      return;
    }
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
