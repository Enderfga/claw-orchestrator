/**
 * Cursor's ACP extensions, as the `acp` engine reads them (the `cursor` preset,
 * `cursor-agent acp`). Measured on 2026.11.22:
 *
 *  - `session/new` rewrites the user's `cli-config.json`, and selecting a model
 *    (`session/set_config_option` or `session/set_model`) stores it there as the
 *    user's default model and in `acp-config.json` (`selectedModelVariantId`).
 *    So the process runs with `CURSOR_CONFIG_DIR` on a directory of the
 *    session's own (cursor-config-dir.ts): every entry links to the user's
 *    except copies of those two files. ACP sessions (`acp-sessions`) are written
 *    through their link, so a later process loads them.
 *  - its todo list arrives as the request `cursor/update_todos`
 *    (`{toolCallId, todos: [{id, content, status}], merge}`), which Cursor sends
 *    without waiting on the answer, and a plan-mode plan as
 *    `cursor/create_plan` (`{name, overview, plan, todos, phases}`); both are
 *    read as the session's plan. Neither carries a session id. A plan-mode turn
 *    that creates a plan writes little or no reply of its own (measured: an
 *    empty reply, and a one-line preface), so the plan document — name,
 *    overview, the `plan` markdown — is added to the turn's reply.
 */

import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

import { planEntries, type AcpPlanEntry } from './acp-capabilities.js';
import { CursorConfigMirror } from './cursor-config-dir.js';
import { grokTurnEnd } from './grok-acp-extension.js';
import { grokGeneratedMedia } from './grok-cli.js';
import { registerAcpExtension, type AcpExtension, type AcpPlanReport } from './persistent-acp-session.js';

/** The file `cursor-agent acp` writes the selected model variant into. */
export const CURSOR_ACP_CONFIG_FILE = 'acp-config.json';

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** `cursor/update_todos`: the whole list, or with `merge` the entries it names, by id, over the plan so far. */
export function cursorTodos(params: unknown, previous: AcpPlanEntry[] | undefined): AcpPlanReport | undefined {
  const p = record(params);
  if (!p || !Array.isArray(p.todos)) return undefined;
  const todos = planEntries(p.todos);
  if (p.merge !== true || !previous) return { entries: todos };
  const merged = previous.map((e) => (e.id ? (todos.find((t) => t.id === e.id) ?? e) : e));
  for (const t of todos) if (!t.id || !previous.some((e) => e.id === t.id)) merged.push(t);
  return { entries: merged };
}

/** `cursor/create_plan`: the plan's todos, its phases' todos after them, and the plan document. */
export function cursorCreatedPlan(params: unknown): AcpPlanReport | undefined {
  const p = record(params);
  if (!p) return undefined;
  const phases = Array.isArray(p.phases) ? p.phases.flatMap((ph) => planEntries(record(ph)?.todos)) : [];
  const entries = [...planEntries(p.todos), ...phases];
  const doc = [p.name, p.overview, p.plan].filter((t): t is string => typeof t === 'string' && !!t.trim());
  if (!entries.length && !doc.length) return undefined;
  return { entries, ...(doc.length ? { text: doc.join('\n\n') } : {}) };
}

/** The `cursor` preset's extension. */
export const cursorAcpExtension: AcpExtension = {
  plans: { 'cursor/update_todos': cursorTodos, 'cursor/create_plan': cursorCreatedPlan },
  // When the Cursor CLI has switched `cursor-agent` to the unified Grok CLI, its
  // ACP is grok's: each turn's usage comes in `_x.ai/session_notification`.
  turnEnds: { '_x.ai/session_notification': grokTurnEnd },
  // On the unified Grok CLI its image and video tools report the file they saved, as grok's do.
  media: (rawOutput, prompt) => grokGeneratedMedia(rawOutput, prompt),
  environment() {
    const mirror = new CursorConfigMirror(path.join(os.tmpdir(), `claw-cursor-acp-${randomUUID()}`), {
      copy: [CURSOR_ACP_CONFIG_FILE],
    });
    const dir = mirror.prepare();
    return dir ? { env: { CURSOR_CONFIG_DIR: dir }, dispose: () => mirror.remove() } : undefined;
  },
};

registerAcpExtension('cursor', cursorAcpExtension);
