#!/usr/bin/env node
/**
 * A session's own MCP server: the tools its agent calls back into clawo with, each a call to the
 * endpoint of the session manager that runs the session, authenticated with that session's own token
 * — never the server's — so the agent acts only on its own behalf.
 *
 * - The delegation tools, when the session delegates (`delegation` on session_start).
 * - The messaging tools (msg_send, msg_inbox, msg_who), when the session asked for them
 *   (`messaging: { tools: true }`): the session is the member that sends and receives.
 *
 * Environment, set by the session manager:
 *   CLAWO_DELEGATE_URL, CLAWO_DELEGATE_TOKEN   the delegation endpoint and the session's token
 *   CLAWO_DELEGATE_READ_ONLY                   "1" when the session is read-only: its children are too,
 *                                              and the tools say they change nothing
 *   CLAWO_MEMBER_TOOLS                         "1" to serve the messaging tools
 *   CLAWO_MEMBER_URL, CLAWO_MEMBER_TOKEN       the session's endpoint and token for them
 *
 * Stdout is the MCP protocol; anything else goes to stderr.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { DELEGATE_READ_ONLY_ENV, DELEGATE_TOOLS } from '../src/delegation.js';
import { MSG_TOOLS, msgRoute } from '../src/messaging/tools.js';

const delegateUrl = process.env.CLAWO_DELEGATE_URL ?? '';
const delegateToken = process.env.CLAWO_DELEGATE_TOKEN ?? '';
const memberUrl = process.env.CLAWO_MEMBER_URL ?? '';
const memberToken = process.env.CLAWO_MEMBER_TOKEN ?? '';
const readOnly = process.env[DELEGATE_READ_ONLY_ENV] === '1';
const delegates = !!(delegateUrl && delegateToken);
const messages = process.env.CLAWO_MEMBER_TOOLS === '1' && !!(memberUrl && memberToken);
/** Said on every delegation tool of a read-only session, whose agent may otherwise take a delegation for an action. */
const READ_ONLY_NOTE =
  'This session is read-only, and so is every agent it delegates to: they read, search and answer, and change no file, so delegating is a read-only action.';

const server = new Server(
  { name: delegates ? 'clawo-delegate' : 'clawo-member', version: '1' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    ...(delegates
      ? DELEGATE_TOOLS.map((t) => ({
          name: t.name,
          description: readOnly ? `${t.description} ${READ_ONLY_NOTE}` : t.description,
          inputSchema: t.inputSchema,
          ...(readOnly ? { annotations: { readOnlyHint: true } } : {}),
        }))
      : []),
    ...(messages
      ? MSG_TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))
      : []),
  ],
}));

async function call(url: string, token: string, route: string, args: unknown) {
  const resp = await fetch(`${url}/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(args ?? {}),
  });
  const body = (await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }))) as {
    ok?: boolean;
    error?: string;
  };
  const failed = !resp.ok || body.ok === false;
  return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }], ...(failed ? { isError: true } : {}) };
}

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  const args = (req.params.arguments ?? {}) as Record<string, unknown>;
  try {
    if (delegates && DELEGATE_TOOLS.some((t) => t.name === name)) {
      return await call(delegateUrl, delegateToken, name, args);
    }
    if (messages && MSG_TOOLS.some((t) => t.name === name)) {
      const r = msgRoute(name, args);
      return await call(memberUrl, memberToken, r.route, r.args);
    }
    return { content: [{ type: 'text', text: `no tool ${name}` }], isError: true };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `the clawo server did not answer: ${(err as Error).message}` }],
      isError: true,
    };
  }
});

await server.connect(new StdioServerTransport());
