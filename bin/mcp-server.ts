#!/usr/bin/env node
/**
 * claw-orchestrator MCP server
 *
 * Exposes the orchestrator's tool surface over the Model Context Protocol
 * (stdio transport). Drop into any MCP-compatible host (Hermes Agent, Claude
 * Desktop, Cursor, Cline, Continue, Zed, Windsurf, Goose, …) by adding it
 * to that host's MCP server config.
 *
 * Implementation: feed `plugin.register()` a capturing PluginAPI shim, then
 * translate each captured tool into MCP `tools/list` + `tools/call`. This
 * keeps a single tool definition site (`src/index.ts`) shared between the
 * OpenClaw plugin entry and the MCP entry — no schema drift between them.
 *
 * Stdout is reserved for the MCP protocol — every log line goes to stderr.
 *
 * The server ends when the host closes its stdin or sends SIGTERM or SIGINT,
 * after stopping the sessions it started.
 *
 * Environment variables read at startup:
 *   CLAWO_MCP_TOOLS         comma-separated allowlist of tool names and
 *                            toolsets (@core, @modes, @messaging, @codex-app,
 *                            @claude-cli, @autoloop, @ultraapp, @all; see
 *                            src/mcp-toolsets.ts). Unlisted tools are not
 *                            exposed. Useful when the host has a tight tool
 *                            budget (default: expose everything).
 *   CLAWO_NO_EMBEDDED_SERVER set automatically; suppresses the plugin's HTTP
 *                            control-plane (port 18796) which is dead weight
 *                            for MCP-only deployments.
 */
import { createRequire } from 'node:module';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { TOOL_ANNOTATIONS } from '../src/mcp-annotations.js';
import { MCP_TOOLSET_NAMES, selectMcpTools } from '../src/mcp-toolsets.js';
import { progressUpdates } from '../src/mcp-progress.js';
import type { ToolUpdate } from '../src/turn-stream.js';

// The plugin lazily starts EmbeddedServer on first tool call unless this is
// set. Set before importing so the env is seen on the very first invocation.
process.env.CLAWO_NO_EMBEDDED_SERVER ??= '1';

const { default: plugin } = await import('../src/index.js');

/**
 * What `plugin.register()` hands back. Since the plugin entry normalises every
 * handler into OpenClaw's `AgentToolResult`, `execute` resolves to text content
 * blocks plus the original structured payload in `details`.
 */
type AgentToolResult = {
  content: Array<{ type: string; text?: string }>;
  details: unknown;
};

type ToolDef = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: ToolUpdate,
  ) => Promise<AgentToolResult>;
};

const log = {
  info: (...args: unknown[]) => console.error('[clawo-mcp]', ...args),
  warn: (...args: unknown[]) => console.error('[clawo-mcp]', ...args),
  error: (...args: unknown[]) => console.error('[clawo-mcp]', ...args),
};

const captured: ToolDef[] = [];
/** The plugin's service: its `stop` stops the sessions this server started. */
let service: { stop: () => void | Promise<void> } | undefined;

const shim = {
  pluginConfig: {},
  logger: log,
  registerTool: (def: ToolDef) => {
    captured.push(def);
  },
  on: () => {},
  registerHttpRoute: () => {},
  registerService: (def: { stop: () => void | Promise<void> }) => {
    service = def;
  },
};

plugin.register(shim as unknown as Parameters<typeof plugin.register>[0]);

const selection = selectMcpTools(
  process.env.CLAWO_MCP_TOOLS,
  captured.map((t) => t.name),
);
const tools = captured.filter((t) => selection.names.has(t.name));

// Each entry that names nothing is reported, so a misspelt or removed name does not
// drop a tool silently while the rest of the list still matches.
for (const entry of selection.unknown) {
  log.warn(`CLAWO_MCP_TOOLS: ${entry} is neither a tool nor a toolset (${MCP_TOOLSET_NAMES.join(', ')})`);
}
if (tools.length === 0) {
  log.warn(
    `CLAWO_MCP_TOOLS filter matched 0 tools. Toolsets: ${MCP_TOOLSET_NAMES.join(', ')}. Captured: ${captured.map((t) => t.name).join(', ')}`,
  );
}

/**
 * The version reported to the MCP host.
 *
 * `npm_package_version` is only set for a process npm itself started, and an MCP
 * host spawns this binary directly — so that variable is never present here and
 * the literal fallback was what every host had been told since it was written.
 * Read the package's own manifest instead, the way `bin/cli.ts` does.
 */
function pkgVersion(): string {
  try {
    // From dist/bin/mcp-server.js, package.json sits two levels up.
    const pkg = createRequire(import.meta.url)('../../package.json') as { version?: string };
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const PKG_VERSION = pkgVersion();

const server = new Server({ name: 'claw-orchestrator', version: PKG_VERSION }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.parameters as { type: 'object'; properties?: Record<string, unknown>; required?: string[] },
    ...(TOOL_ANNOTATIONS[t.name] ? { annotations: TOOL_ANNOTATIONS[t.name] } : {}),
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
  const tool = tools.find((t) => t.name === req.params.name);
  if (!tool) {
    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown tool: ${req.params.name}` }],
    };
  }
  try {
    // A call that carries a progressToken gets the tool's partial results (session_send: its
    // turn as it runs) as progress notifications. See src/mcp-progress.ts.
    const onUpdate = progressUpdates(req.params._meta?.progressToken, (n) => extra.sendNotification(n));
    const result = await tool.execute(
      `mcp-${Date.now()}`,
      (req.params.arguments ?? {}) as Record<string, unknown>,
      undefined,
      onUpdate,
    );
    // The plugin entry already formatted the payload as MCP-shaped text blocks,
    // so hand them straight over. Stringifying `result` here instead would ship
    // the data twice — once escaped inside `content[0].text`, once again under
    // `details` — which is what this line did before the results were normalised.
    return { content: result.content };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: 'text', text: msg }],
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);

// The host ends this server by closing its stdin, or by a signal: the sessions
// it started stop first, their engine processes and temporary files with them.
let shuttingDown = false;
const shutdown = async (): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await service?.stop();
  } catch (err) {
    log.error(`shutdown: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    process.exit(0);
  }
};
process.stdin.once('end', () => void shutdown());
process.stdin.once('close', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

log.info(`mcp server ready — exposing ${tools.length} of ${captured.length} tools over stdio`);
