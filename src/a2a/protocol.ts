/**
 * The Agent2Agent (A2A) protocol, version 1.0, as both halves of clawo use it:
 * the wire objects in their JSON form, the JSON-RPC binding's error codes, and
 * the session extension clawo declares.
 *
 * Written from the specification (a2a-protocol.org, release v1.0.1 of
 * github.com/a2aproject/A2A) and its normative `specification/a2a.proto`. The
 * JSON form follows ProtoJSON: camelCase fields, enums by their proto names
 * (`TASK_STATE_COMPLETED`, `ROLE_USER`), a `Part` told apart by which of
 * `text` / `raw` / `url` / `data` it carries, a stream event by its member name
 * (`statusUpdate`, `artifactUpdate`).
 *
 * Readers here are lenient where peers differ in the wild: an enum in the 0.3
 * spelling (`completed`, `input-required`) and the snake_case and
 * `taskStatusUpdate` member names are read as the 1.0 ones.
 */

/** The protocol version both halves speak (`Major.Minor`, as the spec negotiates it). */
export const A2A_PROTOCOL_VERSION = '1.0';
export const A2A_VERSION_HEADER = 'A2A-Version';
export const A2A_EXTENSIONS_HEADER = 'A2A-Extensions';
/** Where an agent publishes its card (spec §8.2). */
export const AGENT_CARD_PATH = '/.well-known/agent-card.json';
/** The JSON-RPC endpoint of clawo's embedded server. */
export const A2A_RPC_PATH = '/a2a';
export const A2A_JSONRPC_BINDING = 'JSONRPC';

/**
 * clawo's session extension: which engine a context runs on (`skill`), the
 * session fields it starts with, per-message `effort` / `model` / `plan`, and
 * each task's usage in its metadata. The URI is the document that specifies it.
 */
export const CLAWO_SESSION_EXTENSION =
  'https://github.com/Enderfga/claw-orchestrator/blob/main/skills/references/a2a.md#session-extension-v1';

export type TaskState =
  | 'TASK_STATE_UNSPECIFIED'
  | 'TASK_STATE_SUBMITTED'
  | 'TASK_STATE_WORKING'
  | 'TASK_STATE_COMPLETED'
  | 'TASK_STATE_FAILED'
  | 'TASK_STATE_CANCELED'
  | 'TASK_STATE_INPUT_REQUIRED'
  | 'TASK_STATE_REJECTED'
  | 'TASK_STATE_AUTH_REQUIRED';

export const TASK_STATES: readonly TaskState[] = [
  'TASK_STATE_SUBMITTED',
  'TASK_STATE_WORKING',
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_INPUT_REQUIRED',
  'TASK_STATE_REJECTED',
  'TASK_STATE_AUTH_REQUIRED',
];

/** States a task never leaves. */
export const TERMINAL_STATES: ReadonlySet<TaskState> = new Set<TaskState>([
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_REJECTED',
]);

/** States in which the agent waits on its client. */
export const INTERRUPTED_STATES: ReadonlySet<TaskState> = new Set<TaskState>([
  'TASK_STATE_INPUT_REQUIRED',
  'TASK_STATE_AUTH_REQUIRED',
]);

export type Role = 'ROLE_USER' | 'ROLE_AGENT';

export interface Part {
  text?: string;
  /** File content, base64. */
  raw?: string;
  url?: string;
  data?: unknown;
  metadata?: Record<string, unknown>;
  filename?: string;
  mediaType?: string;
}

export interface Message {
  messageId: string;
  contextId?: string;
  taskId?: string;
  role: Role;
  parts: Part[];
  metadata?: Record<string, unknown>;
  extensions?: string[];
  referenceTaskIds?: string[];
}

export interface TaskStatus {
  state: TaskState;
  message?: Message;
  /** ISO 8601, UTC, milliseconds. */
  timestamp?: string;
}

export interface Artifact {
  artifactId: string;
  name?: string;
  description?: string;
  parts: Part[];
  metadata?: Record<string, unknown>;
  extensions?: string[];
}

export interface Task {
  id: string;
  contextId: string;
  status: TaskStatus;
  artifacts?: Artifact[];
  history?: Message[];
  metadata?: Record<string, unknown>;
}

export interface TaskStatusUpdateEvent {
  taskId: string;
  contextId: string;
  status: TaskStatus;
  metadata?: Record<string, unknown>;
}

export interface TaskArtifactUpdateEvent {
  taskId: string;
  contextId: string;
  artifact: Artifact;
  append?: boolean;
  lastChunk?: boolean;
  metadata?: Record<string, unknown>;
}

/** One `SendStreamingMessage` / `SubscribeToTask` event, and a `SendMessage` result. */
export type StreamResponse =
  | { task: Task }
  | { message: Message }
  | { statusUpdate: TaskStatusUpdateEvent }
  | { artifactUpdate: TaskArtifactUpdateEvent };

export interface SendMessageConfiguration {
  acceptedOutputModes?: string[];
  historyLength?: number;
  returnImmediately?: boolean;
  taskPushNotificationConfig?: unknown;
}

export interface SendMessageRequest {
  tenant?: string;
  message: Message;
  configuration?: SendMessageConfiguration;
  metadata?: Record<string, unknown>;
}

export interface AgentInterface {
  url: string;
  protocolBinding: string;
  protocolVersion: string;
  tenant?: string;
}

export interface AgentSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  examples?: string[];
  inputModes?: string[];
  outputModes?: string[];
}

export interface AgentExtension {
  uri: string;
  description?: string;
  required?: boolean;
  params?: Record<string, unknown>;
}

export interface AgentCapabilities {
  streaming?: boolean;
  pushNotifications?: boolean;
  extensions?: AgentExtension[];
  extendedAgentCard?: boolean;
}

export interface SecurityScheme {
  httpAuthSecurityScheme?: { scheme: string; description?: string; bearerFormat?: string };
  apiKeySecurityScheme?: { location: string; name: string; description?: string };
  oauth2SecurityScheme?: unknown;
  openIdConnectSecurityScheme?: unknown;
  mtlsSecurityScheme?: unknown;
}

export interface SecurityRequirement {
  schemes: Record<string, { list?: string[] }>;
}

export interface AgentCard {
  name: string;
  description: string;
  supportedInterfaces: AgentInterface[];
  provider?: { url: string; organization: string };
  version: string;
  documentationUrl?: string;
  capabilities: AgentCapabilities;
  securitySchemes?: Record<string, SecurityScheme>;
  securityRequirements?: SecurityRequirement[];
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: AgentSkill[];
  iconUrl?: string;
}

// ─── Errors (spec §5.4, §9.5) ───────────────────────────────────────────────

export const A2A_ERROR = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  Internal: -32603,
  TaskNotFound: -32001,
  TaskNotCancelable: -32002,
  PushNotificationNotSupported: -32003,
  UnsupportedOperation: -32004,
  ContentTypeNotSupported: -32005,
  InvalidAgentResponse: -32006,
  ExtendedAgentCardNotConfigured: -32007,
  ExtensionSupportRequired: -32008,
  VersionNotSupported: -32009,
} as const;

/** The `google.rpc.ErrorInfo` reason each A2A-specific code is sent with. */
const ERROR_REASON: Record<number, string> = {
  [A2A_ERROR.TaskNotFound]: 'TASK_NOT_FOUND',
  [A2A_ERROR.TaskNotCancelable]: 'TASK_NOT_CANCELABLE',
  [A2A_ERROR.PushNotificationNotSupported]: 'PUSH_NOTIFICATION_NOT_SUPPORTED',
  [A2A_ERROR.UnsupportedOperation]: 'UNSUPPORTED_OPERATION',
  [A2A_ERROR.ContentTypeNotSupported]: 'CONTENT_TYPE_NOT_SUPPORTED',
  [A2A_ERROR.InvalidAgentResponse]: 'INVALID_AGENT_RESPONSE',
  [A2A_ERROR.ExtendedAgentCardNotConfigured]: 'EXTENDED_AGENT_CARD_NOT_CONFIGURED',
  [A2A_ERROR.ExtensionSupportRequired]: 'EXTENSION_SUPPORT_REQUIRED',
  [A2A_ERROR.VersionNotSupported]: 'VERSION_NOT_SUPPORTED',
};

/** A JSON-RPC error, as one side raises it and the other reads it. */
export class A2aError extends Error {
  override name = 'A2aError';
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown[],
  ) {
    super(message);
  }

  /** The JSON-RPC `error` member: A2A-specific codes carry a `google.rpc.ErrorInfo` detail. */
  toJson(): { code: number; message: string; data?: unknown[] } {
    const reason = ERROR_REASON[this.code];
    const data =
      this.data ??
      (reason
        ? [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'a2a-protocol.org' }]
        : undefined);
    return { code: this.code, message: this.message, ...(data ? { data } : {}) };
  }
}

// ─── Readers ────────────────────────────────────────────────────────────────

/** A task state in its 1.0 name, from either spelling; undefined when it is neither. */
export function normalizeState(raw: unknown): TaskState | undefined {
  if (typeof raw !== 'string') return undefined;
  if ((TASK_STATES as readonly string[]).includes(raw)) return raw as TaskState;
  const legacy = `TASK_STATE_${raw.toUpperCase().replace(/-/g, '_')}`;
  return (TASK_STATES as readonly string[]).includes(legacy) ? (legacy as TaskState) : undefined;
}

export function isTerminal(state: TaskState | undefined): boolean {
  return state !== undefined && TERMINAL_STATES.has(state);
}

/** The event a stream payload carries, by its member name in any spelling peers use. */
export function readStreamResponse(
  raw: unknown,
):
  | { kind: 'task'; task: Task }
  | { kind: 'message'; message: Message }
  | { kind: 'statusUpdate'; event: TaskStatusUpdateEvent }
  | { kind: 'artifactUpdate'; event: TaskArtifactUpdateEvent }
  | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const pick = (...names: string[]) => names.map((n) => r[n]).find((v) => v && typeof v === 'object');
  const task = pick('task');
  if (task) return { kind: 'task', task: task as Task };
  const message = pick('message', 'msg');
  if (message) return { kind: 'message', message: message as Message };
  const status = pick('statusUpdate', 'status_update', 'taskStatusUpdate');
  if (status) return { kind: 'statusUpdate', event: status as TaskStatusUpdateEvent };
  const artifact = pick('artifactUpdate', 'artifact_update', 'taskArtifactUpdate');
  if (artifact) return { kind: 'artifactUpdate', event: artifact as TaskArtifactUpdateEvent };
  return undefined;
}

/** The text of a list of parts: text parts as they are, data parts as JSON. */
export function partsText(parts: Part[] | undefined): string {
  const out: string[] = [];
  for (const p of parts ?? []) {
    if (typeof p.text === 'string') out.push(p.text);
    else if (p.data !== undefined) out.push(JSON.stringify(p.data));
  }
  return out.join('');
}

/** A timestamp in the form the spec asks for (§5.6.1). */
export function nowIso(): string {
  return new Date().toISOString();
}

/**
 * `Major.Minor` of a version string, or undefined when it is not one. Patch
 * numbers do not take part in negotiation (§3.6).
 */
export function majorMinor(version: string | undefined): string | undefined {
  const m = /^\s*(\d+)(?:\.(\d+))?/.exec(version ?? '');
  return m ? `${Number(m[1])}.${Number(m[2] ?? 0)}` : undefined;
}

/** The largest JSON-RPC response, or SSE event, either half reads: room for a long reply and inline images. */
export const MAX_RPC_MESSAGE_BYTES = 64 * 1024 * 1024;

/**
 * The events of a `text/event-stream` body, one `data` payload each. Comment
 * lines (the keepalives) and `id:`/`retry:` lines are skipped; an `event:` name
 * is returned with its data. An event the body ended in, before the blank line
 * that closes it, is `unfinished`: the whole of it or a part. An event whose data
 * lines, and the line being read, come to more than `maxEventChars` characters throws.
 */
export async function* readSse(
  body: AsyncIterable<Uint8Array>,
  maxEventChars = MAX_RPC_MESSAGE_BYTES,
): AsyncGenerator<{ event: string; data: string; unfinished?: true }> {
  const decoder = new TextDecoder();
  let buffer = '';
  let event = 'message';
  let data: string[] = [];
  /** Characters of the data lines of the event being read. */
  let size = 0;
  const flushLine = function* (line: string): Generator<{ event: string; data: string }> {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line === '') {
      if (data.length) yield { event, data: data.join('\n') };
      data = [];
      size = 0;
      event = 'message';
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'data') {
      data.push(value);
      size += value.length + 1;
    } else if (field === 'event') event = value;
  };
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      yield* flushLine(line);
    }
    if (size + buffer.length > maxEventChars) throw new Error(`an SSE event is over ${maxEventChars} characters`);
  }
  buffer += decoder.decode();
  if (buffer) yield* flushLine(buffer);
  if (data.length) yield { event, data: data.join('\n'), unfinished: true };
}
