/**
 * What an ACP agent advertises about its session, as the `acp` engine reads it:
 * the commands it takes, its session modes, its config options (model, thought
 * level, mode), the model list of the unstable `session/set_model`, and the
 * plan it reports. And how a mode, model or effort a caller names maps onto
 * what the agent offers — or why it does not.
 *
 * Measured on agy acp 1.5.19, cursor-agent acp 2026.11.22, opencode acp 2.4.2
 * and grok agent stdio 1.0.92:
 *  - each sends `available_commands_update` right after `session/new` (grok
 *    twice, the second list longer); entries carry `input.hint` on grok only;
 *  - agy and cursor return `modes` and a `mode` config option, opencode only the
 *    option, grok neither;
 *  - all four return a `model` config option, and agy, cursor and grok also the
 *    `models` list. agy's option values carry no effort (`gemini-3.8-flash`)
 *    while its `models` ids do (`gemini-3.8-flash-low`), and `session/set_model`
 *    on such an id sets the model and the thought level; cursor's values carry
 *    parameters (`gpt-5.4[context=272k,reasoning=medium,fast=false]`) and its
 *    names are the bare id; opencode's are `provider/model`;
 *  - the thought level is `thought_level` on agy and `reasoning_effort` on grok,
 *    both of category `thought_level`; cursor and opencode have none;
 *  - `session/set_config_option` answers with the whole option list; agy and
 *    grok also send `config_option_update`, agy's each one change behind.
 */

import type { EngineCommand } from './types.js';

/** One entry of the agent's plan. */
export interface AcpPlanEntry {
  content: string;
  /** `pending`, `in_progress`, `completed`, or what the agent reports. */
  status: string;
  priority?: string;
  /** The agent's own id for the entry, when it gives one (an extension's todo list). */
  id?: string;
}

/** A session mode the agent offers. */
export interface AcpModeInfo {
  id: string;
  name: string;
  description?: string;
}

/** One request that changes a setting of the agent's session. */
export type AcpSetting =
  | { method: 'session/set_mode'; modeId: string }
  | { method: 'session/set_config_option'; configId: string; value: string }
  | { method: 'session/set_model'; modelId: string };

/** The settings a turn changed, and what each was before. */
export interface AcpTurnSettings {
  apply: AcpSetting[];
  /** Applied in this order after the turn, each only when it differs from the value then. */
  restore: Array<{ what: 'model' | 'effort' | 'mode'; setting: AcpSetting; value: string }>;
}

interface SelectValue {
  value: string;
  name: string;
  description?: string;
}

interface SelectOption {
  id: string;
  name: string;
  category?: string;
  currentValue: string;
  values: SelectValue[];
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** The select options of a `configOptions` list, groups flattened; boolean options are left out. */
export function selectOptions(list: unknown): SelectOption[] {
  if (!Array.isArray(list)) return [];
  const out: SelectOption[] = [];
  for (const raw of list) {
    const o = record(raw);
    const id = str(o?.id);
    if (!o || !id || o.type !== 'select' || typeof o.currentValue !== 'string') continue;
    const values: SelectValue[] = [];
    for (const entry of Array.isArray(o.options) ? o.options : []) {
      const e = record(entry);
      const group = Array.isArray(e?.options) ? e.options : [e];
      for (const item of group) {
        const v = record(item);
        const value = str(v?.value);
        if (!v || !value) continue;
        const description = str(v.description);
        values.push({ value, name: str(v.name) ?? value, ...(description ? { description } : {}) });
      }
    }
    const category = str(o.category);
    out.push({ id, name: str(o.name) ?? id, ...(category ? { category } : {}), currentValue: o.currentValue, values });
  }
  return out;
}

/** The agent's `available_commands_update` entries as engine commands. */
export function acpCommands(list: unknown): EngineCommand[] {
  if (!Array.isArray(list)) return [];
  const out: EngineCommand[] = [];
  for (const raw of list) {
    const c = record(raw);
    const name = str(c?.name)?.trim().replace(/^\//, '');
    if (!c || !name) continue;
    const description = str(c.description)?.trim();
    const hint = str(record(c.input)?.hint)?.trim();
    out.push({
      name,
      ...(description ? { description } : {}),
      source: 'builtin',
      ...(hint ? { args: hint } : {}),
      startsTurn: true,
    });
  }
  return out;
}

/** Plan entries from a `plan` update's `entries`, or an extension's todo list. */
export function planEntries(list: unknown): AcpPlanEntry[] {
  if (!Array.isArray(list)) return [];
  const out: AcpPlanEntry[] = [];
  for (const raw of list) {
    const e = record(raw);
    const content = str(e?.content);
    if (!e || !content) continue;
    const priority = str(e.priority);
    const id = str(e.id);
    out.push({ content, status: str(e.status) ?? 'pending', ...(priority ? { priority } : {}), ...(id ? { id } : {}) });
  }
  return out;
}

type Pick = { match: SelectValue } | { ambiguous: SelectValue[] } | undefined;

/**
 * The value `want` names: its value exactly; else, ignoring case, its value or
 * its name; else the one value whose id without parameters (`[…]`) or provider
 * (`…/`) is `want`.
 */
function pick(values: SelectValue[], want: string): Pick {
  const exact = values.find((v) => v.value === want);
  if (exact) return { match: exact };
  const w = want.toLowerCase();
  const named = values.filter((v) => v.value.toLowerCase() === w || v.name.toLowerCase() === w);
  if (named.length === 1) return { match: named[0] };
  if (named.length > 1) return { ambiguous: named };
  const bare = (v: string) => v.replace(/\[[^\]]*\]$/, '').toLowerCase();
  const base = values.filter((v) => bare(v.value) === w || bare(v.value).split('/').pop() === w);
  if (base.length === 1) return { match: base[0] };
  return base.length > 1 ? { ambiguous: base } : undefined;
}

/** The option of a kind: by its category, else by a usual id (categories are optional in the protocol). */
function optionOf(options: SelectOption[], kind: 'model' | 'thought_level' | 'mode'): SelectOption | undefined {
  const ids = { model: ['model'], thought_level: ['thought_level', 'reasoning_effort', 'effort'], mode: ['mode'] }[
    kind
  ];
  return options.find((o) => o.category === kind) ?? options.find((o) => !o.category && ids.includes(o.id));
}

/** clawo's effort levels, lowest first: where an agent's thought levels are named the same, a level clamps along it. */
const EFFORT_LADDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

/** A refusal of a mode, model or effort the agent does not offer. */
export class AcpOfferError extends Error {
  override name = 'AcpOfferError';
}

/** The agent's session as it last described it. */
export class AcpAgentState {
  /** The commands the agent listed; undefined until it sends a list. */
  commands?: EngineCommand[];
  /** The agent's latest plan; undefined until it reports one. */
  plan?: AcpPlanEntry[];
  /** The latest plan as a document, when the agent wrote one (an extension's plan). */
  planText?: string;
  /** Counts plan reports, so a turn can tell whether one arrived while it ran. */
  planVersion = 0;

  private options: SelectOption[] = [];
  private modeState?: { current: string; available: AcpModeInfo[] };
  private models?: { current: string; available: SelectValue[] };

  constructor(private readonly agentName: string) {}

  /** What `session/new`, `session/load` or `session/resume` answered: modes, config options, models. */
  absorbSession(response: unknown): void {
    const r = record(response);
    if (!r) return;
    const modes = record(r.modes);
    if (modes && typeof modes.currentModeId === 'string' && Array.isArray(modes.availableModes)) {
      const available: AcpModeInfo[] = [];
      for (const raw of modes.availableModes) {
        const m = record(raw);
        const id = str(m?.id);
        if (!m || !id) continue;
        const description = str(m.description);
        available.push({ id, name: str(m.name) ?? id, ...(description ? { description } : {}) });
      }
      this.modeState = { current: modes.currentModeId, available };
    }
    if (Array.isArray(r.configOptions)) this.absorbConfigOptions(r.configOptions);
    const models = record(r.models);
    if (models && typeof models.currentModelId === 'string' && Array.isArray(models.availableModels)) {
      const available: SelectValue[] = [];
      for (const raw of models.availableModels) {
        const m = record(raw);
        const id = str(m?.modelId);
        if (m && id) available.push({ value: id, name: str(m.name) ?? id });
      }
      this.models = { current: models.currentModelId, available };
    }
  }

  /** A full `configOptions` list (a `set_config_option` answer, a `config_option_update`). */
  absorbConfigOptions(list: unknown): void {
    this.options = selectOptions(list);
    const mode = optionOf(this.options, 'mode');
    if (mode && this.modeState && this.modeState.available.some((m) => m.id === mode.currentValue)) {
      this.modeState.current = mode.currentValue;
    }
  }

  /** A `session/update`; true when it was one this state keeps. */
  absorbUpdate(update: Record<string, unknown>): boolean {
    switch (update.sessionUpdate) {
      case 'available_commands_update':
        this.commands = acpCommands(update.availableCommands);
        return true;
      case 'current_mode_update': {
        const id = str(update.currentModeId);
        if (!id) return true;
        if (this.modeState) this.modeState.current = id;
        const mode = optionOf(this.options, 'mode');
        if (mode && mode.values.some((v) => v.value === id)) mode.currentValue = id;
        return true;
      }
      case 'config_option_update':
        this.absorbConfigOptions(update.configOptions);
        return true;
      case 'plan':
        this.setPlan(planEntries(update.entries));
        return true;
      case 'plan_update': {
        // Unstable: a plan of items, or one kept in a file, which is not read here.
        const plan = record(update.plan);
        if (plan?.type === 'items') this.setPlan(planEntries(plan.entries));
        return true;
      }
      case 'plan_removed':
        this.setPlan([]);
        return true;
      default:
        return false;
    }
  }

  setPlan(entries: AcpPlanEntry[], text?: string): void {
    this.plan = entries;
    this.planText = text?.trim() || undefined;
    this.planVersion++;
  }

  /** What a setting request changed, for one the agent answered with nothing to read. */
  applied(setting: AcpSetting, response: unknown): void {
    const options = record(response)?.configOptions;
    if (Array.isArray(options)) this.absorbConfigOptions(options);
    if (setting.method === 'session/set_mode') {
      this.absorbUpdate({ sessionUpdate: 'current_mode_update', currentModeId: setting.modeId });
    } else if (setting.method === 'session/set_model') {
      if (this.models) this.models.current = setting.modelId;
      // The model and thought-level options may have moved with it; unknown until the agent says.
      if (!Array.isArray(options)) {
        for (const kind of ['model', 'thought_level'] as const) {
          const option = optionOf(this.options, kind);
          if (option) option.currentValue = '';
        }
      }
    } else if (setting.method === 'session/set_config_option' && !Array.isArray(options)) {
      const option = this.options.find((o) => o.id === setting.configId);
      if (option) option.currentValue = setting.value;
    }
  }

  // ── Modes ────────────────────────────────────────────────────────────

  /** The modes the agent offers, and how one is set; undefined when it offers none. */
  modes(): { current: string; available: AcpModeInfo[]; configId?: string } | undefined {
    if (this.modeState) return { current: this.modeState.current, available: this.modeState.available };
    const option = optionOf(this.options, 'mode');
    if (!option) return undefined;
    return {
      current: option.currentValue,
      available: option.values.map((v) => ({
        id: v.value,
        name: v.name,
        ...(v.description ? { description: v.description } : {}),
      })),
      configId: option.id,
    };
  }

  currentMode(): string | undefined {
    return this.modes()?.current;
  }

  /** The request that switches to the mode `want` names (id or name). */
  modeSetting(want: string): AcpSetting {
    const modes = this.modes();
    if (!modes) throw new AcpOfferError(`ACP agent '${this.agentName}' offers no session modes`);
    const found = pick(
      modes.available.map((m) => ({ value: m.id, name: m.name })),
      want,
    );
    if (!found || 'ambiguous' in found) {
      throw new AcpOfferError(
        `ACP agent '${this.agentName}' offers no mode '${want}'; its modes are ${modes.available.map((m) => m.id).join(', ')}`,
      );
    }
    return this.setMode(found.match.value, modes.configId);
  }

  /** The agent's plan mode (id or name `plan`), when it offers one. */
  planMode(): string | undefined {
    return this.modes()?.available.find((m) => m.id.toLowerCase() === 'plan' || m.name.toLowerCase() === 'plan')?.id;
  }

  private setMode(id: string, configId?: string): AcpSetting {
    return configId
      ? { method: 'session/set_config_option', configId, value: id }
      : { method: 'session/set_mode', modeId: id };
  }

  // ── Model and effort ─────────────────────────────────────────────────

  /** The model the session runs on now, as the agent names it. */
  currentModel(): string | undefined {
    return optionOf(this.options, 'model')?.currentValue || this.models?.current;
  }

  /** The agent's thought level now. */
  currentEffort(): string | undefined {
    return optionOf(this.options, 'thought_level')?.currentValue || undefined;
  }

  /** Whether the agent offers a model choice at all. */
  offersModels(): boolean {
    return !!optionOf(this.options, 'model') || !!this.models;
  }

  /**
   * The request that selects the model `want` names: the `model` config option
   * when one of its values matches, else `session/set_model` on a listed id.
   */
  modelSetting(want: string): AcpSetting {
    const option = optionOf(this.options, 'model');
    const fromOption = option ? pick(option.values, want) : undefined;
    if (option && fromOption && 'match' in fromOption) {
      return { method: 'session/set_config_option', configId: option.id, value: fromOption.match.value };
    }
    const fromModels = this.models ? pick(this.models.available, want) : undefined;
    if (fromModels && 'match' in fromModels) return { method: 'session/set_model', modelId: fromModels.match.value };
    if (!option && !this.models) throw new AcpOfferError(`ACP agent '${this.agentName}' offers no model choice`);
    const ambiguous = [
      ...(fromOption && 'ambiguous' in fromOption ? fromOption.ambiguous : []),
      ...(fromModels && 'ambiguous' in fromModels ? fromModels.ambiguous : []),
    ];
    if (ambiguous.length) {
      throw new AcpOfferError(
        `model '${want}' is ambiguous on ACP agent '${this.agentName}': ${[...new Set(ambiguous.map((v) => v.value))].join(', ')}`,
      );
    }
    const offered = [...new Set([...(option?.values ?? []), ...(this.models?.available ?? [])].map((v) => v.value))];
    throw new AcpOfferError(`ACP agent '${this.agentName}' offers no model '${want}'; it offers ${offered.join(', ')}`);
  }

  /** The request that sets the thought level `level` names. */
  /**
   * The setting for an effort, as clawo's effort means it on every engine: an
   * agent with no thought level takes none (undefined: the effort is not
   * passed), and a level the agent does not offer clamps to the nearest one at
   * or below it on clawo's ladder (low … ultra), else the lowest it offers. A
   * thought level whose values are not on that ladder takes only a value it names.
   */
  effortSetting(level: string): AcpSetting | undefined {
    const option = optionOf(this.options, 'thought_level');
    if (!option) return undefined;
    const found = pick(option.values, level);
    if (found && !('ambiguous' in found)) {
      return { method: 'session/set_config_option', configId: option.id, value: found.match.value };
    }
    const rank = (v: string) => EFFORT_LADDER.indexOf(v.toLowerCase() as (typeof EFFORT_LADDER)[number]);
    const want = rank(level);
    const ranked = option.values.filter((v) => rank(v.value) >= 0).sort((a, b) => rank(a.value) - rank(b.value));
    if (want < 0 || !ranked.length) {
      throw new AcpOfferError(
        `ACP agent '${this.agentName}' offers no thought level '${level}'; it offers ${option.values.map((v) => v.value).join(', ')}`,
      );
    }
    const below = ranked.filter((v) => rank(v.value) <= want);
    const chosen = below.length ? below[below.length - 1] : ranked[0];
    return { method: 'session/set_config_option', configId: option.id, value: chosen.value };
  }

  /**
   * The settings a turn runs under — a model, an effort, the plan mode — and how
   * to put back what it changed. Throws, before anything is sent, on one the
   * agent does not offer.
   */
  turnSettings(want: { model?: string; effort?: string; plan?: boolean }): AcpTurnSettings {
    const out: AcpTurnSettings = { apply: [], restore: [] };
    if (want.model) {
      const setting = this.modelSetting(want.model);
      out.apply.push(setting);
      const before = this.modelRestore();
      if (before) out.restore.push(before);
      // `session/set_model` can move the thought level with the model (agy's `-low` ids).
      if (setting.method === 'session/set_model' && !want.effort) {
        const effort = this.effortRestore();
        if (effort) out.restore.push(effort);
      }
    }
    const effort = want.effort ? this.effortSetting(want.effort) : undefined;
    if (effort) {
      out.apply.push(effort);
      const before = this.effortRestore();
      if (before) out.restore.push(before);
    }
    if (want.plan) {
      const plan = this.planMode();
      if (!plan) throw new AcpOfferError(`ACP agent '${this.agentName}' offers no plan mode`);
      const modes = this.modes()!;
      if (modes.current !== plan) {
        out.apply.push(this.setMode(plan, modes.configId));
        out.restore.push({ what: 'mode', setting: this.setMode(modes.current, modes.configId), value: modes.current });
      }
    }
    return out;
  }

  /** Whether the session's `what` differs from `value` now. */
  differs(what: 'model' | 'effort' | 'mode', value: string): boolean {
    const now = what === 'model' ? this.currentModel() : what === 'effort' ? this.currentEffort() : this.currentMode();
    return now !== value;
  }

  private modelRestore(): AcpTurnSettings['restore'][number] | undefined {
    const option = optionOf(this.options, 'model');
    if (option) {
      return {
        what: 'model',
        setting: { method: 'session/set_config_option', configId: option.id, value: option.currentValue },
        value: option.currentValue,
      };
    }
    if (this.models) {
      return {
        what: 'model',
        setting: { method: 'session/set_model', modelId: this.models.current },
        value: this.models.current,
      };
    }
    return undefined;
  }

  private effortRestore(): AcpTurnSettings['restore'][number] | undefined {
    const option = optionOf(this.options, 'thought_level');
    return option
      ? {
          what: 'effort',
          setting: { method: 'session/set_config_option', configId: option.id, value: option.currentValue },
          value: option.currentValue,
        }
      : undefined;
  }
}
