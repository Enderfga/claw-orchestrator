/**
 * The parameters of the `session_start` tool, which are the session options a
 * caller can set. One list, read by the MCP tool (src/index.ts), the CLI's
 * session flags (bin/session-flags.ts) and the defaults file (src/clawo-config.ts),
 * so a field exists in all three or in none. The MCP tool leaves out the operator
 * settings in MCP_HIDDEN_SESSION_FIELDS from its schema and still honours them.
 *
 * The inline-config branches of acpAgent, a2aAgent and customEngine are one object
 * each with a summary of its fields, not the full shape: inline configs are the rare
 * path (presets are the common one, and HTTP refuses inline configs), and the full
 * shapes are in configs/engines/README.md and skills/references/multi-engine.md.
 * Each still declares the fields it requires (a `required` key with no property is
 * refused by some hosts' schema checks, Gemini's among them) and the caps on its
 * lists, which a host that validates arguments against the schema applies.
 */

import { EFFORT_LEVELS, ENGINE_TYPES } from './types.js';

export const ACP_AGENT_SCHEMA = {
  description:
    'The ACP agent (required when engine is "acp"): the id of a bundled preset (`clawo engines`), or, from a local caller only, an inline config.',
  oneOf: [
    { type: 'string', description: 'Preset id, e.g. "kimi-code"' },
    {
      type: 'object',
      properties: { name: { type: 'string' }, command: { type: 'string' } },
      required: ['name', 'command'],
      description:
        'Inline ACP config (local callers only): name, command (serves ACP on stdio), and optional commandEnv (env var that overrides command), args and env; configs/engines/README.md, "ACP agents".',
    },
  ],
};

export const A2A_AGENT_SCHEMA = {
  description:
    'The remote A2A agent (required when engine is "a2a"): the id of a bundled preset (`clawo engines`), the agent\'s URL (its token, if it takes one, from CLAWO_A2A_TOKEN_<HOST>_<PORT> on the orchestrator host), or, from a local caller only, an inline config.',
  oneOf: [
    { type: 'string', description: 'Preset id, or the agent URL, e.g. "https://agent.example.com"' },
    {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
      description:
        'Inline A2A config (local callers only): url (the agent\'s base or card URL), and optional name, tokenEnv (env var holding the token), skill and session (both need clawo\'s session extension); configs/engines/README.md, "A2A agents".',
    },
  ],
};

/** An inline custom-engine config (`CustomEngineConfig`), as the MCP tools take one. */
export const CUSTOM_ENGINE_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    bin: { type: 'string' },
    args: { type: 'object' },
    sanitizePatterns: { type: 'array', maxItems: 100, items: { type: 'string' } },
    commands: { type: 'array', maxItems: 200 },
  },
  required: ['name', 'bin', 'args'],
  description:
    'Inline custom-engine config, required when the corresponding engine is "custom" (local callers only): name, bin, args (CLI flag mappings), and optional binEnv, persistent, permissionModes, effortValues, pricing, contextWindow, env, sanitizePatterns, commandStyle, commands; the fields are in skills/references/multi-engine.md, "CustomEngineConfig".',
} as const;

export const CUSTOM_ENGINE_OR_PRESET_SCHEMA = {
  description:
    'Custom engine (required when engine is "custom"): the id of a bundled preset (`clawo engines`), or, from a local caller only, an inline config.',
  oneOf: [{ type: 'string', description: 'Preset id, e.g. "zcode"' }, CUSTOM_ENGINE_SCHEMA],
};

export const SESSION_START_PROPERTIES: Record<string, Record<string, unknown>> = {
  name: { type: 'string', description: 'Session name (auto-generated if omitted)' },
  cwd: { type: 'string', description: 'Working directory' },
  engine: {
    type: 'string',
    enum: ENGINE_TYPES,
    description:
      'Engine (default: the configured default, `clawo config set defaults.engine <engine>`; claude out of the box): claude (Claude Code), codex (`codex exec` per send; no /goal), codex-app (`codex app-server`, with /goal), agy (Google Antigravity), grok (xAI Grok Build), cursor (Cursor Agent; the model ids Cursor lists, `auto` by default), opencode (model as `provider/model`), acp (any Agent Client Protocol agent; set acpAgent), a2a (a remote A2A agent; set a2aAgent), custom (any CLI; set customEngine). gemini is legacy: use agy. engine_capabilities lists what each engine supports.',
  },
  model: { type: 'string', description: 'Model to use (opus, sonnet, haiku, gpt-5.5, agy-pro, etc.)' },
  claudeAccount: {
    type: 'string',
    description:
      "Claude engine only. The Claude account to run under, by name from the server's claude-accounts.json, or 'auto' for the first available one in its rotation. A session on an account in the rotation moves to the next account when it reaches its usage limit and continues the same conversation. Omit for the file's default, else the CLI's own login.",
  },
  permissionMode: {
    type: 'string',
    enum: ['acceptEdits', 'bypassPermissions', 'default', 'manual', 'dontAsk', 'plan', 'auto'],
  },
  effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'auto'] },
  allowedTools: {
    type: 'array',
    maxItems: 200,
    items: { type: 'string' },
    description: 'Tools to auto-approve',
  },
  disallowedTools: { type: 'array', maxItems: 200, items: { type: 'string' }, description: 'Tools to deny' },
  tools: {
    type: ['string', 'array'],
    items: { type: 'string' },
    description:
      'Claude engine only. The built-in tool set (`--tools`): names such as ["Bash", "Edit", "Read"], "" for none, or "default".',
  },
  addDir: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Directories the session may use besides cwd (`--add-dir`): Claude Code, Codex, Antigravity, Cursor, and Grok on a new conversation; codex-app adds them as writable roots of a workspace-write session. A resumed Codex thread keeps the directories its first turn opened.',
  },
  instructionDirs: {
    type: 'array',
    items: { type: 'string' },
    description:
      "Claude Code only (`--instruction-dirs`): directories whose instruction files (CLAUDE.md, rules) the session loads, as it loads the project's; each is also added as a directory the session may use (`--add-dir`). Absolute paths, or paths relative to cwd.",
  },
  maxTurns: { type: 'number', description: 'Max agent loop turns' },
  maxBudgetUsd: { type: 'number', description: 'Max API spend (USD)' },
  autoCompactPercent: {
    type: 'number',
    minimum: 1,
    maximum: 99,
    description:
      'Compact the conversation before a send once context use reaches this percentage. Off by default; for long-lived sessions, where cost grows with context size',
  },
  turnCommand: {
    type: 'string',
    description:
      'An engine command every message of the session goes through, e.g. "/boost" or "/teamwork" on agy, "/best-of-n" on Cursor. A message that is itself a command (starts with "/") is sent as it is. Refused at start on an engine whose sessions take no commands (session_command lists what an engine has).',
  },
  executor: {
    type: ['string', 'object'],
    description:
      'Orchestrate the session: its own model talks with you and plans, and an executor — a session of its own, on any engine, named <name>-executor — does the work, e.g. "codex:gpt-5.5" or {"engine":"codex","model":"gpt-5.5","effort":"high"}. The planner hands it tasks, checks what it did, and answers you. The planner reads but does not change the workspace — read-only, permissionMode dontAsk on Claude Code, plan on an ACP agent — unless sandboxMode or permissionMode says otherwise. Refused with jsonSchema or worktree. Object fields: engine, model, effort, permissionMode, sandboxMode, turnCommand, acpAgent, a2aAgent, customEngine, maxRounds (executor rounds per message, default 3), fallbackEngines (the executor\'s own, as on a session).',
    properties: {
      engine: { type: 'string', enum: ENGINE_TYPES },
      model: { type: 'string' },
      effort: { type: 'string', enum: EFFORT_LEVELS },
      permissionMode: { type: 'string' },
      sandboxMode: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
      turnCommand: { type: 'string' },
      acpAgent: { type: 'string' },
      a2aAgent: { type: 'string' },
      customEngine: { type: 'string' },
      maxRounds: { type: 'number' },
      fallbackEngines: { type: 'array', items: { type: 'string' } },
    },
  },
  messaging: {
    type: ['boolean', 'object'],
    description:
      'The standing forum: a plain session is on it by default, so other agents — sessions of any clawo process, interactive Claude Code, Codex, Antigravity and Grok agents in terminals, remote agents — can send it messages and it can answer (a <new-forum-post> block in its reply). Its messages are handed to it mid-turn where its engine takes it, as a turn of its own when it is idle, or with its next turn. false: not on it. {"tools":true}: its agent also gets msg_send, msg_inbox and msg_who as an MCP server, to write to anyone first (engines that take MCP servers).',
    properties: { tools: { type: 'boolean' } },
  },
  delegation: {
    type: ['boolean', 'object'],
    description:
      "Let the session's agent hand work to other agents mid-turn: a task on another engine, an engine command (/boost), or a mode. It uses the channels its engine has (engine_capabilities delegationChannels: MCP tools, `clawo delegate` in its shell, or reply blocks clawo runs between turns). Each child is a session of its own (<name>-d<n>, or a name the agent gives it) in the same directory, with this session's permissions (read-only stays read-only) and fallback engines; it stops with this session, and this session's maxBudgetUsd covers what children and their runs spend, as they spend it. A job that ends while nobody waits for it wakes the idle session. true, or {engines (allowed; \"engine\" allows any of its models; default all), maxDepth (default 2, at most 5), maxChildren (children and running runs at once; default 4, at most 16), modes (allowed; default all; a command counts as the mode it runs), notify (wake on a job's end; default true), contract (checked on each mode job)}. Not with worktree, nor with jsonSchema on an engine that delegates by reply blocks.",
    properties: {
      engines: { type: 'array', items: { type: 'string' } },
      maxDepth: { type: 'number' },
      maxChildren: { type: 'number' },
      modes: { type: ['boolean', 'array'], items: { type: 'string' } },
      notify: { type: 'boolean' },
      contract: { type: 'object' },
    },
  },
  swarm: {
    type: ['boolean', 'object'],
    description:
      'Make the session the coordinator of a swarm: it adds workers on any engines, which work on one task and talk on one board; clawo hands each the posts that name it and starts its turns, so engines with no swarm of their own take part. The coordinator acts by writing blocks in its replies — <swarm-add name engine workspace>brief</swarm-add>, <swarm-post to>, <swarm-land name/> (merge a worker\'s branch), <swarm-kill name/>, <swarm-done>summary</swarm-done> — and workers post with <swarm-post>. An author works in a git worktree of its own. true, or {"engines":["codex","agy"],"maxWorkers":4,"maxTurns":200,"turnTimeoutMs":1800000,"unattended":false}. The session\'s maxBudgetUsd covers every worker. coding_session_status shows the swarm. Not with delegation, executor, worktree or jsonSchema.',
    properties: {
      engines: { type: 'array', items: { type: 'string' } },
      maxWorkers: { type: 'number' },
      maxTurns: { type: 'number' },
      turnTimeoutMs: { type: 'number' },
      unattended: { type: 'boolean' },
    },
  },
  fallbackEngines: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Engines to move to, in order, when a turn hits a usage or rate limit (on Claude Code, after its other accounts): "engine", "engine:model", "acp:<preset>", "custom:<preset>" or "a2a:<preset|url>", e.g. ["codex", "agy:gemini-4-neon"]. The session keeps its name, directory and conversation and the message is sent again, at most once per engine; when every engine is spent the send fails with the last limit. An engine that could never take the session (its mcpServers, its delegation, or, when it denies tools, any engine but claude and grok, the only ones that keep tool lists) fails the start, or is left out when it came from the defaults file. A move to claude or grok keeps allowedTools and disallowedTools. Not with worktree. coding_session_status and the send result list the moves (failovers).',
  },
  orchestratorRoles: {
    type: 'object',
    description:
      'Antigravity only: the Planner and Executor of agy\'s Orchestrator model, e.g. {"planner":"gemini-4-neon-high","executor":"claude-sonnet-5-5-high"} (ids from `agy models`, or their labels). The session runs on gemini-pro-orchestrator unless its model is another orchestrator. agy takes only some models as executor and runs its default in place of any other; coding_session_status says what ran.',
    properties: { planner: { type: 'string' }, executor: { type: 'string' } },
  },
  systemPrompt: { type: 'string', description: 'Replace system prompt' },
  appendSystemPrompt: {
    type: 'string',
    description:
      'Append to the system prompt. Claude Code and Grok take it natively; Codex, Antigravity and OpenCode have no such flag and receive it at the top of the first message of a conversation',
  },
  agents: {
    type: 'object',
    description:
      'Custom subagents, by name: {"reviewer": {"description": "…", "prompt": "…"}}. Claude Code, Grok and Cursor take them; any other engine refuses the session rather than run without them.',
  },
  agent: { type: 'string', description: 'Default agent to use' },
  bare: { type: 'boolean', description: 'Minimal mode: skip hooks, LSP, auto-memory, CLAUDE.md' },
  worktree: { type: ['string', 'boolean'], description: 'Run in git worktree' },
  fallbackModel: {
    type: ['string', 'array'],
    items: { type: 'string' },
    description: 'Auto fallback when primary overloaded. String or array (tried in order).',
  },
  jsonSchema: { type: 'string', description: 'JSON Schema for structured output' },
  mcpConfig: {
    type: ['string', 'array'],
    items: { type: 'string' },
    description: 'MCP server config file(s)',
  },
  mcpServers: {
    type: 'object',
    description:
      'MCP servers for this session, by name, given to the engine for this session only, beside the user\'s own MCP configuration and never written into it. A stdio server: {"probe": {"command": "node", "args": ["server.js"], "env": {"K": "v"}}}; a remote one: {"docs": {"url": "https://host/mcp", "headers": {"Authorization": "Bearer …"}, "transport": "http" | "sse"}}. Their tools are approved for the session; read-only, Claude Code and Codex run only the tools a server marks read-only, Cursor and OpenCode 2 none. Claude Code, Codex, codex-app, Cursor, OpenCode and ACP agents take them (Codex and OpenCode have no SSE; an ACP agent takes what its mcpCapabilities list); agy, grok and custom engines refuse the session — engine "acp" with the agy-acp or grok preset takes them.',
    additionalProperties: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        args: { type: 'array', items: { type: 'string' } },
        env: { type: 'object', additionalProperties: { type: 'string' } },
        url: { type: 'string' },
        headers: { type: 'object', additionalProperties: { type: 'string' } },
        transport: { type: 'string', enum: ['http', 'sse'] },
      },
    },
  },
  settings: { type: 'string', description: 'Settings.json path or inline JSON' },
  pluginUrl: {
    type: ['string', 'array'],
    items: { type: 'string' },
    description: 'Claude engine only. Plugin .zip URL(s) fetched for this session only (`--plugin-url`).',
  },
  ultracode: {
    type: 'boolean',
    description:
      'Claude engine only. Enable "ultracode" / dynamic workflows: Claude plans a JS orchestration script per substantive task and fans out to subagents. Injected as the ultracode:true settings key (not a --effort value). A workflow runs in the background: session_send returns the launch reply, and the completion arrives later in a turn that no send returns — unless awaitBackground is on.',
  },
  mode: {
    type: ['string', 'object'],
    description:
      'Run every message of the session as a mode: a verb (boost, teamwork, swarm, workflow, best-of-n, deep-research, review, goal), "verb@route", or the options object, as session_send mode takes them. A message that is itself a command, a plan and a command per send run as they are. Refused with executor, swarm or jsonSchema. Never taken from the defaults file.',
    properties: {
      verb: { type: 'string' },
      route: { type: 'string' },
      engines: { type: 'array', items: { type: 'string' } },
      n: { type: 'number' },
      rounds: { type: 'number' },
      judges: { type: 'number' },
      level: { type: 'string' },
      worktree: { type: 'boolean' },
      timeoutMinutes: { type: 'number' },
    },
  },
  awaitBackground: {
    type: 'boolean',
    description:
      "A send whose turn leaves background work running (a Claude workflow or background sub-agent, a grok /deep-research or /workflow run on acp:grok) returns once that work has reported, with the launch reply and the text of the turns that report it. The wait counts toward the send's timeout; at the timeout the send returns what there is and names the directory the rest goes to. Default false. Either way, background work keeps the session busy and its workspace held.",
  },
  turnNote: {
    type: 'boolean',
    description:
      "End each turn's message with a short note of the clock, when the turn's time limit ends and, under a spend cap, the spend left. Default true; false on the custom and a2a engines.",
  },
  fastMode: {
    type: 'boolean',
    description:
      'Claude engine only. Opt the session into fast mode (the fastMode settings key), which a headless process is otherwise refused. The account and model must allow it.',
  },
  advisor: {
    type: 'string',
    description:
      'Claude engine only. The advisor model the session consults at key moments (`--advisor`, e.g. "opus"), for this session only. It must be at least as capable as the main model, or the CLI does not use it.',
  },
  outputStyle: {
    type: 'string',
    description:
      'Claude engine only. The output style (e.g. "Concise", "Explanatory"), set for this session only through --settings rather than written into the project.',
  },
  sandboxMode: {
    type: 'string',
    enum: ['read-only', 'workspace-write', 'danger-full-access'],
    description:
      'Sandbox policy. Codex supports all values (default workspace-write). read-only is enforced on claude, agy, grok, cursor and opencode through their own plan/read-only modes (Cursor: Ask mode behind a permission config that denies writes and shell commands); a custom engine must map it via permissionModes.plan or the session refuses to start. workspace-write is an OS sandbox for commands on codex, grok, cursor and claude (on claude, the CLI sandbox of its own). The acp engine refuses read-only, because the agent runs its own tools; its permission answers follow permissionMode.',
  },
  workspaceLock: {
    type: 'string',
    enum: ['serialize', 'off'],
    description:
      'serialize (default): writing sessions in one workspace (a git work tree, or a directory outside git) take turns, first come first served across every clawo process, so two agents never edit the same files at once; a read-only session (sandboxMode read-only, or permissionMode plan on an engine with a plan mode) or one in a worktree of its own never waits. off: this session neither waits nor holds the workspace.',
  },
  workspaceLockTimeoutMs: {
    type: 'number',
    minimum: 1,
    description:
      'How long a writing turn waits for its workspace before the send fails with who holds it (default 3600000, one hour).',
  },
  launcher: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Argv prefix every engine process of this session runs under, e.g. a sandbox wrapper: ["/opt/sandbox.sh", "task"]. Any engine. It runs with your authority, like a contract command check.',
  },
  codexProfile: {
    type: 'string',
    description:
      'Codex engine only. Named config profile from ~/.codex/config.toml, passed as `codex exec --profile`. Reasoning effort is mapped from the engine-agnostic `effort` param to `-c model_reasoning_effort` automatically.',
  },
  ignoreUserConfig: {
    type: 'boolean',
    description:
      "Codex engine only. Run without loading $CODEX_HOME/config.toml (`codex exec --ignore-user-config`), so the session is decided by what the caller passed rather than by the machine's own Codex config. Auth still resolves from CODEX_HOME.",
  },
  restricted: {
    type: 'boolean',
    description:
      'Claude engine only. Restricted mode (`--restricted`): removes the tools that run commands or code (Bash, PowerShell, the REPL) and WebFetch unless `tools` names them, and ignores user, project and local settings files, including CLAUDE.md and hooks. Separate from sandboxMode read-only, which maps to plan mode.',
  },
  sessionName: {
    type: 'string',
    description:
      "The engine's own name for the conversation: Claude Code `-n` (resumable as `--resume <name>`), OpenCode `--title`, the codex-app thread's name. Defaults to the session name on OpenCode.",
  },
  strictMcpConfig: {
    type: 'boolean',
    description:
      "Claude engine only (`--strict-mcp-config`): use only the MCP servers in mcpConfig and mcpServers, not the user's and project's; with neither, none.",
  },
  settingSources: {
    type: 'array',
    items: { type: 'string', enum: ['user', 'project', 'local'] },
    description:
      "Claude engine only (`--setting-sources`): the settings files to load. Leaving out `user` drops the user's model, permission mode, plugins, MCP servers and env; `settings` still applies. Empty loads none.",
  },
  systemPromptSnapshot: {
    type: 'string',
    enum: ['on', 'off'],
    description:
      'Claude engine only (`--system-prompt-snapshot`). `on` (the CLI default, except under bare) reuses the system prompt recorded on the first request, through resumes, until compaction; `off` renders it each request, so a resume with a new appendSystemPrompt takes effect.',
  },
  pluginDir: {
    type: ['string', 'array'],
    items: { type: 'string' },
    description:
      'Claude Code and Cursor (`--plugin-dir`): local plugin directories (Claude Code also takes .zip files) for this session only, in the format of the engine they are for.',
  },
  autoCompactWindow: {
    type: ['string', 'number'],
    description:
      "The engine's own auto-compaction window, `auto` or a token count of at least 100000: claude `--autocompact`, agy `AGY_CLI_AUTO_COMPACT_OVERRIDE`. Applies within a turn, unlike autoCompactPercent.",
  },
  appendSubagentSystemPrompt: {
    type: 'string',
    description:
      'Claude engine only (`--append-subagent-system-prompt`): standing instructions for the subagents the session starts.',
  },
  disableSlashCommands: {
    type: 'boolean',
    description:
      'claude, agy and grok (`--disable-slash-commands`, grok `--verbatim`): send messages as text without expanding skills or slash commands. On claude it also removes /compact, so autoCompactPercent cannot compact.',
  },
  trustProject: {
    type: 'boolean',
    description:
      "grok engine only (`--trust`): trust the working directory, loading its AGENTS.md, skills, MCP servers and hooks, which headless grok otherwise skips. Hooks run commands; the caller's decision.",
  },
  codexConfig: {
    type: 'object',
    additionalProperties: { type: ['string', 'number', 'boolean'] },
    description:
      'codex and codex-app: config overrides, each as `-c key=value` (TOML values; strings are quoted). sandbox_mode, approval_policy, approvals_reviewer and model_reasoning_effort are refused (the wrapper sets them). Overrides such as notify or mcp_servers can run commands.',
  },
  codexFeatures: {
    type: 'object',
    properties: {
      enable: { type: 'array', items: { type: 'string' } },
      disable: { type: 'array', items: { type: 'string' } },
    },
    description: 'codex and codex-app: features to turn on or off (`--enable` / `--disable`).',
  },
  ignoreRules: {
    type: 'boolean',
    description:
      'codex only: do not load execpolicy .rules files (`--ignore-rules`). codex-app refuses it (the app-server has no such flag).',
  },
  noSessionPersistence: { type: 'boolean', description: 'Do not save session to disk' },
  betas: { type: ['string', 'array'], items: { type: 'string' }, description: 'Custom beta headers' },
  enableAgentTeams: { type: 'boolean', description: 'Enable experimental agent teams' },
  enableAutoMode: { type: 'boolean', description: 'Enable auto permission mode' },
  crossSessionInbound: {
    type: 'string',
    enum: ['accept', 'hold', 'refuse'],
    description:
      'Policy for peer messages from other Claude Code sessions (Claude engine). ' +
      'Without it the CLI holds messages whose sender and receiver run different permission modes, ' +
      'which is the usual case between an orchestrated session and a human terminal.',
  },
  includeHookEvents: {
    type: 'boolean',
    description: 'Stream hook lifecycle events (PreToolUse/PostToolUse)',
  },
  forwardSubagentText: {
    type: 'boolean',
    description: 'Forward subagent text and thinking into the output stream (Claude engine)',
  },
  chrome: {
    type: 'boolean',
    description:
      "Let the session use the user's Chrome through the Claude in Chrome extension, with its sign-ins (Claude engine; off by default)",
  },
  permissionPromptTool: {
    type: 'string',
    description: 'Delegate permission prompts to this MCP tool (non-interactive)',
  },
  excludeDynamicSystemPromptSections: {
    type: 'boolean',
    description:
      'Move cwd/env/git from system prompt to user message for better prompt cache hits (auto-enabled with bare)',
  },
  debug: {
    type: ['string', 'array'],
    items: { type: 'string' },
    description: 'Debug categories (e.g. "api", "mcp", "!statsig")',
  },
  debugFile: { type: 'string', description: 'Write debug output to file instead of stderr' },
  fromPr: { type: 'string', description: 'Resume session linked to a GitHub PR number or URL' },
  channels: {
    type: ['string', 'array'],
    items: { type: 'string' },
    description: 'MCP channel subscriptions (research preview)',
  },
  dangerouslyLoadDevelopmentChannels: {
    type: ['string', 'array'],
    items: { type: 'string' },
    description: 'Load development MCP channels',
  },
  enablePromptCaching1H: {
    type: 'boolean',
    description: 'Enable 1-hour prompt cache TTL (auto-enabled with bare)',
  },
  // CLI 2.1.121 features
  forkSubagent: {
    type: 'boolean',
    description: 'Fork subagent for non-interactive sessions (sets CLAUDE_CODE_FORK_SUBAGENT=1)',
  },
  enableToolSearch: {
    type: 'boolean',
    description: 'Enable Vertex AI tool search (sets ENABLE_TOOL_SEARCH=1)',
  },
  otelLogUserPrompts: {
    type: 'boolean',
    description: 'OpenTelemetry: log user prompts (sets OTEL_LOG_USER_PROMPTS=1)',
  },
  otelLogRawApiBodies: {
    type: 'boolean',
    description: 'OpenTelemetry: log raw API request/response bodies (debug only, sets OTEL_LOG_RAW_API_BODIES=1)',
  },
  // CLI 2.1.122 features
  bedrockServiceTier: {
    type: 'string',
    enum: ['default', 'flex', 'priority'],
    description:
      'AWS Bedrock service tier (sets ANTHROPIC_BEDROCK_SERVICE_TIER). Only effective when routing through Bedrock.',
  },
  customEngine: CUSTOM_ENGINE_OR_PRESET_SCHEMA,
  acpAgent: ACP_AGENT_SCHEMA,
  acpMode: {
    type: 'string',
    description:
      'ACP engine only: the session mode to start in, by the id or name the agent lists (agy-acp: default, accept-edits, auto, plan; cursor: agent, plan, ask). session_command run mode lists and switches modes later.',
  },
  a2aAgent: A2A_AGENT_SCHEMA,
  resumeSessionId: {
    type: 'string',
    description:
      "Resume an earlier conversation by the engine's own id instead of starting fresh: a Claude Code session id (`--resume`), a Codex or codex-app thread id, an Antigravity conversation id, a Cursor chat id, a Grok or OpenCode session id, an ACP agent's session id, an A2A agent's context id, or a custom engine's id when its config maps a resume flag.",
  },
};

/**
 * Operator settings: debug output, telemetry, cache and service tiers, beta headers,
 * development channels, prompt snapshots, persistence. An orchestrating agent does not
 * choose them per session, so the MCP `session_start` schema leaves them out; they stay
 * `clawo session-start` flags, defaults-file keys (`defaults.<field>`,
 * `engines.<engine>.<field>`) and A2A session-extension fields, and a call that sends
 * one is still honoured.
 */
export const MCP_HIDDEN_SESSION_FIELDS: ReadonlySet<string> = new Set([
  'debug',
  'debugFile',
  'otelLogUserPrompts',
  'otelLogRawApiBodies',
  'bedrockServiceTier',
  'enablePromptCaching1H',
  'excludeDynamicSystemPromptSections',
  'betas',
  'dangerouslyLoadDevelopmentChannels',
  'systemPromptSnapshot',
  'noSessionPersistence',
]);

/** The `session_start` properties the MCP tool declares: every field but MCP_HIDDEN_SESSION_FIELDS. */
export const MCP_SESSION_START_PROPERTIES: Record<string, Record<string, unknown>> = Object.fromEntries(
  Object.entries(SESSION_START_PROPERTIES).filter(([field]) => !MCP_HIDDEN_SESSION_FIELDS.has(field)),
);
