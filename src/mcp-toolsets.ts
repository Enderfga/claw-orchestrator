/**
 * Named groups of the tools `src/index.ts` registers, for `CLAWO_MCP_TOOLS`
 * (`bin/mcp-server.ts`): a host can serve `@core,@modes` instead of naming each
 * tool. Every registered tool is in exactly one group, and `@all` is every tool;
 * `tool-registration.test.ts` holds the groups to the registry.
 *
 * Kept apart from `bin/mcp-server.ts`, which starts a stdio server as soon as it
 * is imported, so the test suite can read the groups.
 */

export const MCP_TOOLSETS: Readonly<Record<string, readonly string[]>> = {
  core: [
    'session_start',
    'session_send',
    'session_handoff',
    'session_stop',
    'session_list',
    'sessions_overview',
    'coding_session_status',
    'session_grep',
    'session_compact',
    'session_update_tools',
    'session_switch_model',
    'session_command',
    'engine_quota',
    'engine_capabilities',
    'session_aside',
    'session_rewind',
  ],
  modes: [
    'fanout_start',
    'fanout_status',
    'fanout_abort',
    'workflow_start',
    'workflow_status',
    'workflow_list',
    'workflow_resume',
    'workflow_cancel',
    'workflow_steer',
    'workflow_forum',
    'workflow_approve',
    'verify_run',
    'council_start',
    'council_status',
    'council_abort',
    'council_inject',
    'council_review',
    'council_accept',
    'council_reject',
    'ultraplan_start',
    'ultraplan_status',
    'ultrareview_start',
    'ultrareview_status',
  ],
  messaging: [
    'msg_send',
    'msg_inbox',
    'msg_who',
    'session_send_to',
    'session_inbox',
    'session_deliver_inbox',
    'team_list',
    'team_send',
  ],
  'codex-app': [
    'codex_goal_set',
    'codex_goal_get',
    'codex_goal_pause',
    'codex_goal_resume',
    'codex_goal_clear',
    'codex_interrupt',
    'codex_steer',
    'codex_fork',
    'codex_rollback',
    'codex_models',
    'codex_thread_list',
    'codex_resume',
    'codex_review',
  ],
  'claude-cli': [
    'claude_goal_set',
    'claude_goal_clear',
    'claude_goal_status',
    'claude_agents_list',
    'plugin_details',
    'project_purge',
    'coding_agents_list',
  ],
  autoloop: [
    'autoloop_start',
    'autoloop_chat',
    'autoloop_status',
    'autoloop_list',
    'autoloop_reset_agent',
    'autoloop_rebind_role',
    'autoloop_stop',
    'autoloop_resume',
  ],
  ultraapp: [
    'ultraapp_list',
    'ultraapp_get',
    'ultraapp_status',
    'ultraapp_new',
    'ultraapp_answer',
    'ultraapp_add_file',
    'ultraapp_spec_edit',
    'ultraapp_build_start',
    'ultraapp_build_cancel',
    'ultraapp_feedback',
    'ultraapp_promote_version',
    'ultraapp_start_container',
    'ultraapp_stop_container',
    'ultraapp_delete',
  ],
};

/** The toolset names as `CLAWO_MCP_TOOLS` takes them: `@all` and one per group. */
export const MCP_TOOLSET_NAMES: readonly string[] = ['@all', ...Object.keys(MCP_TOOLSETS).map((k) => `@${k}`)];

export interface McpToolSelection {
  /** The registered tools to serve. */
  names: Set<string>;
  /** Entries that name neither a registered tool nor a toolset, as written. */
  unknown: string[];
}

/**
 * The tools a `CLAWO_MCP_TOOLS` value selects from `registered`: comma-separated
 * tool names and toolsets (`@core`, `@all`, …), combined. Unset or blank serves
 * every tool; a value of separators only (`,`) names no entry and selects nothing,
 * so an allowlist joined from an empty list does not open up to every tool.
 */
export function selectMcpTools(value: string | undefined, registered: readonly string[]): McpToolSelection {
  if (!(value ?? '').trim()) return { names: new Set(registered), unknown: [] };
  const entries = (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const known = new Set(registered);
  const names = new Set<string>();
  const unknown: string[] = [];
  for (const entry of entries) {
    if (entry === '@all') {
      for (const name of registered) names.add(name);
    } else if (entry.startsWith('@')) {
      const group = Object.hasOwn(MCP_TOOLSETS, entry.slice(1)) ? MCP_TOOLSETS[entry.slice(1)] : undefined;
      if (!group) unknown.push(entry);
      else for (const name of group) if (known.has(name)) names.add(name);
    } else if (known.has(entry)) {
      names.add(entry);
    } else {
      unknown.push(entry);
    }
  }
  return { names, unknown };
}
