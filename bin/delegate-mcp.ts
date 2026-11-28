#!/usr/bin/env node
/**
 * clawo's delegation tools, as the MCP server a delegating session's agent
 * gets (`delegation` on session_start). Each tool is a call to the delegation
 * endpoint of the session manager that runs the session, authenticated with
 * that session's own delegation token — never the server's token — so the
 * agent can hand work to another engine, and only on its own behalf.
 *
 * Environment, set by the session manager:
 *   CLAWO_DELEGATE_URL        the delegation endpoint
 *   CLAWO_DELEGATE_TOKEN      the session's delegation token
 *   CLAWO_DELEGATE_READ_ONLY  "1" when the session is read-only: its children
 *                             are too, and the tools say they change nothing,
 *                             so an engine that runs only read-only MCP tools
 *                             in a read-only session runs them
 *
 * Stdout is the MCP protocol; anything else goes to stderr.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { DELEGATE_READ_ONLY_ENV, DELEGATE_TOOLS } from '../src/delegation.js';

const url = process.env.CLAWO_DELEGATE_URL ?? '';
const token = process.env.CLAWO_DELEGATE_TOKEN ?? '';
const readOnly = process.env[DELEGATE_READ_ONLY_ENV] === '1';
/** Said on every tool of a read-only session, whose agent may otherwise take a delegation for an action. */
const READ_ONLY_NOTE =
  'This session is read-only, and so is every agent it delegates to: they read, search and answer, and change no file, so delegating is a read-only action.';

const server = new Server({ name: 'clawo-delegate', version: '1' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: DELEGATE_TOOLS.map((t) => ({
    name: t.name,
    description: readOnly ? `${t.description} ${READ_ONLY_NOTE}` : t.description,
    inputSchema: t.inputSchema,
    ...(readOnly ? { annotations: { readOnlyHint: true } } : {}),
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  if (!DELEGATE_TOOLS.some((t) => t.name === name)) {
    return { content: [{ type: 'text', text: `no tool ${name}` }], isError: true };
  }
  try {
    const resp = await fetch(`${url}/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(req.params.arguments ?? {}),
    });
    const body = (await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }))) as {
      ok?: boolean;
      error?: string;
    };
    const failed = !resp.ok || body.ok === false;
    return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }], ...(failed ? { isError: true } : {}) };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `the clawo server did not answer: ${(err as Error).message}` }],
      isError: true,
    };
  }
});

await server.connect(new StdioServerTransport());
