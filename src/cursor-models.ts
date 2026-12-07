/**
 * Cursor's model ids, and the effort written into them.
 *
 * Cursor has no `--effort`: the effort is part of the model id
 * (`claude-opus-5-5-high`, `gpt-5.4-mini-low`, `-fast` after it), and
 * `cursor-agent models` lists every id the account can run. A session's
 * `effort` is applied by picking the listed id for the model at that effort.
 */

import { withCursorConfigMirror } from './cursor-config-dir.js';
import { execEngine } from './engine-spawn.js';
import { hasOwnPricing } from './models.js';
import type { EffortLevel } from './types.js';

/** Cursor's effort suffixes, lowest first. */
const CURSOR_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const EFFORT_SUFFIX = new RegExp(`-(?:${CURSOR_EFFORTS.join('|')})(?:-fast)?$`);

/** How long a model listing is reused. */
const MODEL_LIST_TTL_MS = 60 * 60_000;

let cached: { bin: string; ids: Set<string>; at: number } | undefined;
let pending: { bin: string; ids: Promise<Set<string> | undefined> } | undefined;

/** The ids `cursor-agent models` lists (`<id> - <name>` lines). */
export function parseCursorModelList(out: string): Set<string> {
  const ids = new Set<string>();
  for (const line of out.split(/\r?\n/)) {
    const m = /^(\S+) - \S/.exec(line.trim());
    if (m) ids.add(m[1]);
  }
  return ids;
}

/** The account's model ids, listed once an hour; undefined when the listing fails. */
export async function cursorModelIds(bin: string): Promise<Set<string> | undefined> {
  if (cached && cached.bin === bin && Date.now() - cached.at < MODEL_LIST_TTL_MS) return cached.ids;
  if (pending?.bin === bin) return pending.ids;
  const ids = withCursorConfigMirror((env) => execEngine(bin, ['models'], { timeout: 30_000, env }))
    .then(({ stdout }) => {
      const listed = parseCursorModelList(stdout);
      if (listed.size === 0) return undefined;
      cached = { bin, ids: listed, at: Date.now() };
      return listed;
    })
    .catch(() => undefined)
    .finally(() => {
      if (pending?.ids === ids) pending = undefined;
    });
  pending = { bin, ids };
  return ids;
}

/** Forget the cached listing (tests, a changed account). */
export function clearCursorModelIds(): void {
  cached = undefined;
}

/** The Cursor effort a clawo effort asks for; undefined for `auto`, which leaves the model's own. */
function cursorEffort(effort: EffortLevel | undefined): (typeof CURSOR_EFFORTS)[number] | undefined {
  if (!effort || effort === 'auto') return undefined;
  return effort === 'ultra' ? 'max' : effort;
}

/**
 * The id that runs `model` at `effort`, from the listed ids: `<model>-<effort>`
 * (before a `-fast`), or the nearest lower effort the model is listed with.
 * The model as given when it already names an effort or parameters (`[…]`),
 * is `auto`, or has no listed id at any effort at or below the one asked for.
 */
export function cursorModelForEffort(
  model: string,
  effort: EffortLevel | undefined,
  ids: ReadonlySet<string> | undefined,
): { model: string; applied?: string } {
  const want = cursorEffort(effort);
  if (!want || !ids || model.includes('[') || EFFORT_SUFFIX.test(model)) return { model };
  if (model === 'auto' || model.startsWith('auto-')) return { model };
  const fast = model.endsWith('-fast');
  const base = fast ? model.slice(0, -'-fast'.length) : model;
  for (let i = CURSOR_EFFORTS.indexOf(want); i >= 0; i--) {
    const id = `${base}-${CURSOR_EFFORTS[i]}${fast ? '-fast' : ''}`;
    if (ids.has(id)) return { model: id, applied: CURSOR_EFFORTS[i] };
  }
  return { model };
}

/**
 * The registry model a Cursor model id is priced as.
 *
 * Cursor names a model with its effort and speed in the id
 * (`claude-opus-5-5-high-fast`, `gpt-5.6-sol-xhigh`, `cursor-grok-4.6-medium`),
 * or with bracketed parameters (`gpt-5.4-mini[reasoning=low]`), and bills a
 * third-party model at its provider's list price, so the provider's entry is
 * the price. `auto` (which Cursor runs as `auto-smart`) has no per-token price
 * of its own: on individual plans it bills as a Cursor-model request, priced
 * here as Composer 2.5. A fast variant's surcharge (2x on GPT and Grok,
 * unpublished on Claude) is not modelled: it is priced at the base rate.
 */
export function cursorPricingModel(id: string | undefined): string | undefined {
  if (!id) return undefined;
  let m = id
    .toLowerCase()
    .trim()
    .replace(/\[[^\]]*\]$/, '');
  if (m === 'auto' || m.startsWith('auto-')) return 'composer-2.5';
  if (hasOwnPricing(m)) return m;
  m = m.replace(/^cursor-/, '').replace(/-fast$/, '');
  m = m.replace(/-thinking(?:-(?:low|medium|high|xhigh|max))?$/, '');
  m = m.replace(/-(?:none|minimal|low|medium|high|xhigh|max|extra)$/, '');
  // Older Claude ids put the version first: claude-4.5-opus is claude-opus-4-5.
  const older = m.match(/^claude-(\d+)(?:\.(\d+))?-(opus|sonnet|haiku)$/);
  if (older) m = `claude-${older[3]}-${older[1]}${older[2] ? `-${older[2]}` : ''}`;
  return m;
}
