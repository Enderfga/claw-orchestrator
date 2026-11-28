#!/usr/bin/env node
// An ACP agent that records the MCP servers each session/new, session/load and
// session/resume names, for the `mcpServers` tests. FIXTURE_MCP_CAPS is the JSON
// of its mcpCapabilities (none when unset); FIXTURE_RECORD is the file each
// request's `{ method, mcpServers }` is appended to, one JSON line each.
import fs from 'node:fs';
import process from 'node:process';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';

let next = 0;
const record = (method, params) =>
  fs.appendFileSync(process.env.FIXTURE_RECORD, JSON.stringify({ method, mcpServers: params.mcpServers }) + '\n');

const app = acp
  .agent({ name: 'mcp-fixture-agent' })
  .onRequest('initialize', () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: process.env.FIXTURE_RESUME === '1' ? { resume: {} } : {},
      ...(process.env.FIXTURE_MCP_CAPS ? { mcpCapabilities: JSON.parse(process.env.FIXTURE_MCP_CAPS) } : {}),
    },
  }))
  .onRequest('session/new', (ctx) => {
    record('session/new', ctx.params);
    return { sessionId: `mcp-${++next}` };
  })
  .onRequest('session/load', (ctx) => {
    record('session/load', ctx.params);
    return {};
  })
  .onRequest('session/resume', (ctx) => {
    record('session/resume', ctx.params);
    return {};
  })
  .onRequest('session/prompt', () => ({ stopReason: 'end_turn' }));

app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
