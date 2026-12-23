/**
 * A client of one remote A2A agent, over the JSON-RPC binding of A2A 1.0: its
 * card read and an interface chosen from it (§8.3.2), its credential worked out
 * from the card's security requirements, and the calls — plain JSON-RPC, and
 * the event streams of `SendStreamingMessage` / `SubscribeToTask`.
 *
 * Every request goes to an origin the agent's config names: the card's own (the
 * configured URL's), or one listed in `interfaceOrigins`. A card that puts its
 * interface anywhere else is refused, and redirects are not followed, so what a
 * remote agent writes in its card or answers cannot point this client at another
 * host. Every body is read up to a size limit.
 *
 * The credential is never sent over plain HTTP to a host other than this one,
 * and never to an origin other than the card's unless `tokenEnv` names it as
 * well: `tokenEnv` names the variable the agent's config says holds it, and an
 * agent given by URL alone takes the variable named after its origin
 * (`originTokenEnv`).
 */

import type { A2aAgentConfig } from '../types.js';
import {
  A2A_ERROR,
  A2A_EXTENSIONS_HEADER,
  A2A_JSONRPC_BINDING,
  A2A_PROTOCOL_VERSION,
  A2A_VERSION_HEADER,
  A2aError,
  AGENT_CARD_PATH,
  CLAWO_SESSION_EXTENSION,
  MAX_RPC_MESSAGE_BYTES,
  majorMinor,
  readSse,
  type AgentCard,
  type AgentInterface,
  type SecurityScheme,
} from './protocol.js';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const CARD_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 120_000;
/** The largest agent card read. */
const MAX_CARD_BYTES = 4 * 1024 * 1024;

/** A host name label as RFC 1123 has it: letters, digits and inner hyphens. */
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

/**
 * The variable an agent's token is read from when its config names none:
 * `CLAWO_A2A_TOKEN_<HOST>[_<PORT>]`, the host upper-cased with each `.` an
 * underscore and each `-` two (`agent-x.example.com:8443` →
 * `CLAWO_A2A_TOKEN_AGENT__X_EXAMPLE_COM_8443`).
 *
 * No two hosts share a name. A label neither starts nor ends with a hyphen, so a
 * run of 2n underscores is n hyphens and a single one is a dot or the port's
 * colon; and the colon is told apart, because a URL's host name never ends in a
 * numeric label unless it is an IPv4 address, which has four. Undefined for a
 * host of other labels (an IPv6 address, an underscore, an empty label): its
 * agent takes `tokenEnv`.
 */
export function originTokenEnv(url: string): string | undefined {
  const u = new URL(url);
  if (!u.hostname.split('.').every((label) => HOST_LABEL.test(label))) return undefined;
  const host = u.hostname.toUpperCase().replace(/-/g, '__').replace(/\./g, '_');
  return `CLAWO_A2A_TOKEN_${host}${u.port ? `_${u.port}` : ''}`;
}

function isLoopback(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h);
}

/** The card's URL for an agent given by its base URL, or by its card's URL. */
export function cardUrlOf(url: string): string {
  const u = new URL(url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:')
    throw new Error(`an A2A agent URL is http(s), not ${u.protocol}`);
  if (/\.json$/i.test(u.pathname)) return u.toString();
  u.pathname = `${u.pathname.replace(/\/+$/, '')}${AGENT_CARD_PATH}`;
  u.search = '';
  u.hash = '';
  return u.toString();
}

/** How a request authenticates: the header to send, or none. */
interface Credential {
  header: string;
  value: string;
}

/**
 * The credential the card asks for, from `token`. The card lists alternative
 * requirements, each a set of schemes; the first this client can meet with one
 * token is used: HTTP Bearer, or an API key sent in a header.
 */
export function credentialFor(
  card: AgentCard,
  token: string | undefined,
  agent: string,
  tokenVar?: string,
): Credential | undefined {
  const schemes = card.securitySchemes ?? {};
  const requirements: Array<Record<string, unknown>> = [];
  for (const r of card.securityRequirements ?? []) if (r && typeof r.schemes === 'object') requirements.push(r.schemes);
  // The shape some cards still carry: `security: [{ "<scheme>": [scopes] }]`.
  const legacy = (card as unknown as { security?: unknown }).security;
  if (Array.isArray(legacy)) for (const r of legacy) if (r && typeof r === 'object') requirements.push(r);
  if (requirements.length === 0) return undefined;

  const meet = (name: string): Credential | 'unsupported' => {
    const s: SecurityScheme | undefined = schemes[name];
    if (s?.httpAuthSecurityScheme && /^bearer$/i.test(s.httpAuthSecurityScheme.scheme)) {
      return { header: 'Authorization', value: `Bearer ${token}` };
    }
    if (s?.apiKeySecurityScheme && s.apiKeySecurityScheme.location === 'header' && s.apiKeySecurityScheme.name) {
      return { header: s.apiKeySecurityScheme.name, value: String(token) };
    }
    return 'unsupported';
  };
  const unmet: string[] = [];
  for (const req of requirements) {
    const names = Object.keys(req);
    // An empty requirement means "no authentication" is one of the options.
    if (names.length === 0) return undefined;
    const creds = names.map(meet);
    if (names.length === 1 && creds[0] !== 'unsupported') {
      if (!token) {
        unmet.push(`${names[0]} (a token)`);
        continue;
      }
      return creds[0];
    }
    unmet.push(names.map((n) => describeScheme(n, schemes[n])).join(' + '));
  }
  throw new Error(
    `A2A agent ${agent} requires ${unmet.join(' or ')}; this client sends one token, as HTTP Bearer or a header API key. ` +
      (tokenVar
        ? `Set ${tokenVar} on the orchestrator host, or name another variable with tokenEnv.`
        : 'Name the variable that holds it with tokenEnv, and set it on the orchestrator host.'),
  );
}

function describeScheme(name: string, s: SecurityScheme | undefined): string {
  if (!s) return `${name} (not declared)`;
  if (s.httpAuthSecurityScheme) return `${name} (HTTP ${s.httpAuthSecurityScheme.scheme})`;
  if (s.apiKeySecurityScheme) return `${name} (API key in ${s.apiKeySecurityScheme.location})`;
  if (s.oauth2SecurityScheme) return `${name} (OAuth 2.0)`;
  if (s.openIdConnectSecurityScheme) return `${name} (OpenID Connect)`;
  if (s.mtlsSecurityScheme) return `${name} (mutual TLS)`;
  return name;
}

/**
 * The interface this client speaks: the first JSON-RPC one at protocol version
 * 1.0, on one of `origins` when given.
 */
export function pickInterface(card: AgentCard, agent: string, origins?: ReadonlySet<string>): AgentInterface {
  const raw = card as unknown as Record<string, unknown>;
  if (!Array.isArray(raw.supportedInterfaces)) {
    if (typeof raw.protocolVersion === 'string' || typeof raw.url === 'string') {
      throw new Error(
        `A2A agent ${agent} publishes a ${String(raw.protocolVersion ?? 'pre-1.0')} agent card; this client speaks A2A ${A2A_PROTOCOL_VERSION}`,
      );
    }
    throw new Error(`A2A agent ${agent}: its agent card lists no supportedInterfaces`);
  }
  const interfaces = card.supportedInterfaces.filter((i) => i && typeof i.url === 'string');
  const jsonrpc = interfaces.filter((i) => String(i.protocolBinding).toUpperCase() === A2A_JSONRPC_BINDING);
  const current = jsonrpc.filter((i) => majorMinor(i.protocolVersion) === A2A_PROTOCOL_VERSION);
  const match = origins ? current.find((i) => origins.has(originOf(i.url) ?? '')) : current[0];
  if (match) return match;
  if (current.length) {
    throw new Error(
      `A2A agent ${agent} serves JSON-RPC at ${current.map((i) => originOf(i.url) ?? i.url.slice(0, 200)).join(', ')}, ` +
        "neither its card's origin nor one its config's interfaceOrigins lists; list it there to send requests to it",
    );
  }
  if (jsonrpc.length) {
    throw new Error(
      `A2A agent ${agent} serves JSON-RPC at protocol version ${jsonrpc.map((i) => i.protocolVersion).join(', ')}; this client speaks ${A2A_PROTOCOL_VERSION}`,
    );
  }
  throw new Error(
    `A2A agent ${agent} offers ${interfaces.map((i) => i.protocolBinding).join(', ') || 'no interface'}; this client speaks the JSON-RPC binding`,
  );
}

export interface A2aClientOptions {
  env?: NodeJS.ProcessEnv;
  fetch?: FetchLike;
  /**
   * Hosts the credential may go to over plain HTTP besides this machine: a private overlay that
   * encrypts on its own (a peer's door on Tailscale). Absent: loopback only.
   */
  plainHttp?: (hostname: string) => boolean;
}

export class A2aClient {
  private nextId = 1;

  private constructor(
    readonly agent: string,
    public card: AgentCard,
    readonly iface: AgentInterface,
    private readonly credential: Credential | undefined,
    private readonly fetchImpl: FetchLike,
  ) {}

  /** Whether the agent declares clawo's session extension. */
  get sessionExtension(): boolean {
    return (this.card.capabilities?.extensions ?? []).some((e) => e?.uri === CLAWO_SESSION_EXTENSION);
  }

  get streaming(): boolean {
    return this.card.capabilities?.streaming === true;
  }

  /** Read the agent's card, choose its interface and credential, and take the extended card when it offers one. */
  static async connect(config: A2aAgentConfig, opts: A2aClientOptions = {}): Promise<A2aClient> {
    const env = opts.env ?? process.env;
    const fetchImpl: FetchLike = opts.fetch ?? ((url, init) => fetch(url, init));
    const name = config.name || new URL(config.url).host;
    const cardUrl = cardUrlOf(config.url);
    const origins = new Set([new URL(cardUrl).origin]);
    for (const entry of config.interfaceOrigins ?? []) {
      const origin = typeof entry === 'string' ? bareOrigin(entry) : undefined;
      if (!origin) {
        throw new Error(
          `A2A agent ${name}: interfaceOrigins takes origins (http(s)://host[:port]), not ${JSON.stringify(entry)}`,
        );
      }
      origins.add(origin);
    }

    const tokenVar = config.tokenEnv || originTokenEnv(config.url);
    const token = (tokenVar && env[tokenVar]) || undefined;
    if (config.tokenEnv && !token) {
      throw new Error(`A2A agent ${name}: its token variable ${config.tokenEnv} is not set on the orchestrator host`);
    }

    const card = await fetchCard(fetchImpl, cardUrl, name);
    const iface = pickInterface(card, name, origins);
    const credential = credentialFor(card, token, name, tokenVar);
    if (credential) {
      // The agent's endpoint, not only its card, has to be where the credential may go.
      for (const target of [cardUrl, iface.url]) {
        const u = new URL(target);
        if (u.protocol === 'http:' && !isLoopback(u.hostname) && !opts.plainHttp?.(u.hostname)) {
          throw new Error(
            `A2A agent ${name}: its credential would go over plain HTTP to ${u.host}; an agent on another host is reached over HTTPS`,
          );
        }
      }
      if (new URL(iface.url).origin !== new URL(cardUrl).origin && !config.tokenEnv) {
        throw new Error(
          `A2A agent ${name}: its card sends requests to another origin (${new URL(iface.url).origin}); name the token variable with tokenEnv to send it there`,
        );
      }
    }
    const client = new A2aClient(name, card, iface, credential, fetchImpl);
    if (card.capabilities?.extendedAgentCard && credential) {
      try {
        const extended = (await client.call('GetExtendedAgentCard', {})) as AgentCard;
        if (extended && typeof extended === 'object' && Array.isArray(extended.supportedInterfaces)) {
          client.card = extended;
        }
      } catch (err) {
        // A card that declares one and has none configured keeps the public card.
        if (!(err instanceof A2aError)) throw err;
      }
    }
    return client;
  }

  private headers(accept: string): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Accept: accept,
      [A2A_VERSION_HEADER]: A2A_PROTOCOL_VERSION,
      ...(this.sessionExtension ? { [A2A_EXTENSIONS_HEADER]: CLAWO_SESSION_EXTENSION } : {}),
      ...(this.credential ? { [this.credential.header]: this.credential.value } : {}),
    };
  }

  private body(method: string, params: Record<string, unknown>): { id: number; text: string } {
    const id = this.nextId++;
    const withTenant = this.iface.tenant ? { ...params, tenant: this.iface.tenant } : params;
    return { id, text: JSON.stringify({ jsonrpc: '2.0', id, method, params: withTenant }) };
  }

  /** One JSON-RPC call; an error the agent answers is thrown as an `A2aError`. */
  async call(
    method: string,
    params: Record<string, unknown>,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<unknown> {
    const { id, text } = this.body(method, params);
    const signal = withTimeout(opts.signal, opts.timeoutMs ?? CALL_TIMEOUT_MS);
    const res = await this.post(method, 'application/json', text, signal);
    const raw = await readBody(res, MAX_RPC_MESSAGE_BYTES, `A2A agent ${this.agent}: the answer to ${method}`);
    return readRpcResponse(raw, id, method, res.status, this.agent);
  }

  /**
   * A streaming call: each event's `result` in order, until the agent closes the
   * stream. An agent that answers with plain JSON instead yields that one result.
   */
  async *stream(method: string, params: Record<string, unknown>, signal?: AbortSignal): AsyncGenerator<unknown> {
    const { id, text } = this.body(method, params);
    const res = await this.post(method, 'text/event-stream', text, signal);
    const type = res.headers.get('content-type') ?? '';
    if (!type.toLowerCase().startsWith('text/event-stream') || !res.body) {
      const raw = await readBody(res, MAX_RPC_MESSAGE_BYTES, `A2A agent ${this.agent}: the answer to ${method}`);
      yield readRpcResponse(raw, id, method, res.status, this.agent);
      return;
    }
    for await (const event of readSse(res.body as unknown as AsyncIterable<Uint8Array>, MAX_RPC_MESSAGE_BYTES)) {
      if (!event.data.trim()) continue;
      if (event.unfinished && !isJson(event.data)) {
        throw new A2aUnreachable(`A2A agent ${this.agent}: the stream of ${method} ended in the middle of an event`);
      }
      yield readRpcResponse(event.data, id, method, res.status, this.agent);
    }
  }

  /** A request to the agent's interface; a redirect is refused, not followed. */
  private async post(method: string, accept: string, text: string, signal?: AbortSignal): Promise<Response> {
    const res = await this.fetchImpl(this.iface.url, {
      method: 'POST',
      headers: this.headers(accept),
      body: text,
      signal,
      redirect: 'manual',
    });
    refuseRedirect(res, `A2A agent ${this.agent}: ${method} at ${this.iface.url}`);
    return res;
  }
}

/** The connection to an agent, or a proxy in front of it, failed: the same request may be answered later. */
class A2aUnreachable extends Error {}

/** Whether a call failed on the way (`fetch` throws a TypeError then), not by an answer of the agent's. */
export function isUnreachable(err: unknown): boolean {
  return (
    err instanceof A2aUnreachable || err instanceof TypeError || (err instanceof Error && err.name === 'TimeoutError')
  );
}

async function fetchCard(fetchImpl: FetchLike, url: string, agent: string): Promise<AgentCard> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json', [A2A_VERSION_HEADER]: A2A_PROTOCOL_VERSION },
      signal: AbortSignal.timeout(CARD_TIMEOUT_MS),
      redirect: 'manual',
    });
  } catch (err) {
    throw new Error(`A2A agent ${agent}: could not read its agent card at ${url}: ${(err as Error).message}`);
  }
  refuseRedirect(res, `A2A agent ${agent}: its agent card at ${url}`, ": name the URL it points to as the agent's URL");
  if (!res.ok) throw new Error(`A2A agent ${agent}: its agent card at ${url} answered HTTP ${res.status}`);
  const text = await readBody(res, MAX_CARD_BYTES, `A2A agent ${agent}: its agent card at ${url}`);
  try {
    const card = JSON.parse(text) as AgentCard;
    if (!card || typeof card !== 'object') throw new Error('not an object');
    return card;
  } catch (err) {
    throw new Error(`A2A agent ${agent}: its agent card at ${url} is not JSON (${(err as Error).message})`);
  }
}

/** A redirect, refused: requests go only where the agent's config says, so none is followed. */
function refuseRedirect(res: Response, what: string, hint = ''): void {
  if (res.status < 300 || res.status > 399) return;
  res.body?.cancel().catch(() => undefined);
  const to = res.headers.get('location');
  throw new Error(
    `${what} answered HTTP ${res.status}, a redirect${to ? ` to ${to.slice(0, 200)}` : ''}; redirects are not followed${hint}`,
  );
}

/** A response body as text, refused past `max` bytes. */
async function readBody(res: Response, max: number, what: string): Promise<string> {
  const tooLarge = () => new Error(`${what} is over ${Math.round(max / (1024 * 1024))} MiB`);
  if (Number(res.headers.get('content-length') ?? NaN) > max) {
    res.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    let next: ReadableStreamReadResult<Uint8Array>;
    try {
      next = await reader.read();
    } catch (err) {
      throw new A2aUnreachable(`${what} could not be read: ${(err as Error).message}`);
    }
    const { done, value } = next;
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The origin of `url`, or undefined when it is not an absolute http(s) URL. */
function originOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

/** `value` as an origin, when it is one: an http(s) URL with no path, query, fragment or credentials. */
export function bareOrigin(value: string): string | undefined {
  const origin = originOf(value);
  if (!origin) return undefined;
  const u = new URL(value);
  return u.pathname === '/' && !u.search && !u.hash && !u.username && !u.password ? origin : undefined;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** The `result` of a JSON-RPC response text, or the error it carries thrown. */
function readRpcResponse(raw: string, id: number, method: string, status: number, agent: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new (status >= 500 ? A2aUnreachable : Error)(
      `A2A agent ${agent}: ${method} answered HTTP ${status} with ${raw.trim() ? 'a body that is not JSON-RPC' : 'no body'}${status === 401 || status === 403 ? ' (its credential was refused)' : ''}`,
    );
  }
  const r = parsed as {
    jsonrpc?: unknown;
    id?: unknown;
    result?: unknown;
    error?: { code?: unknown; message?: unknown; data?: unknown };
  };
  // A gateway in front of the agent answers a 5xx in JSON of its own, often with an `error` in it too.
  if (status >= 500 && (!r || typeof r !== 'object' || (r.jsonrpc === undefined && !('result' in r)))) {
    throw new A2aUnreachable(
      `A2A agent ${agent}: ${method} answered HTTP ${status} without a JSON-RPC result: ${raw.trim().slice(0, 200)}`,
    );
  }
  if (r && typeof r === 'object' && r.error && typeof r.error === 'object') {
    const code = typeof r.error.code === 'number' ? r.error.code : A2A_ERROR.Internal;
    throw new A2aError(
      code,
      `A2A agent ${agent}: ${String(r.error.message ?? 'error')}`,
      Array.isArray(r.error.data) ? r.error.data : undefined,
    );
  }
  if (!r || typeof r !== 'object' || !('result' in r)) {
    throw new Error(
      `A2A agent ${agent}: ${method} answered HTTP ${status} without a JSON-RPC result${status === 401 || status === 403 ? ' (its credential was refused)' : ''}`,
    );
  }
  if (r.id !== undefined && r.id !== null && r.id !== id) {
    throw new Error(`A2A agent ${agent}: ${method} answered request ${String(r.id)}, not ${id}`);
  }
  return r.result;
}

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
