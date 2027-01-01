/**
 * Unit tests for centralized model registry
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  lookupModel,
  lookupModelStrict,
  resolveAlias,
  resolveEngineAndModel,
  resolveProvider,
  getModelList,
  getContextWindow,
  knownContextWindow,
  getModelPricing,
  overrideModelPricing,
  _resetPricingOverrides,
  isGeminiModel,
  isClaudeModel,
  estimateTokens,
  getAliases,
} from '../models.js';
import { cursorPricingModel } from '../cursor-models.js';

beforeEach(() => {
  _resetPricingOverrides();
});

describe('lookupModel', () => {
  it('finds model by canonical id', () => {
    const m = lookupModel('claude-opus-4-6');
    expect(m).toBeDefined();
    expect(m!.engine).toBe('claude');
    expect(m!.provider).toBe('anthropic');
  });

  it('finds model by alias', () => {
    const m = lookupModel('opus');
    expect(m).toBeDefined();
    expect(m!.id).toBe('claude-opus-5-6');
  });

  it('returns undefined for unknown model', () => {
    expect(lookupModel('nonexistent-model')).toBeUndefined();
  });

  it('finds all known models', () => {
    const ids = [
      'claude-fable-5',
      'claude-opus-5-6',
      'claude-opus-5-5',
      'claude-opus-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-sonnet-5-6',
      'claude-sonnet-5-5',
      'claude-sonnet-5',
      'claude-sonnet-4-6',
      'claude-haiku-5-5',
      'claude-haiku-4-5',
      'gpt-6-astra',
      'gpt-6-sol',
      'gpt-6-luna',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-5.4',
      'gpt-5.4-mini',
      'gpt-5.4-nano',
      'o3',
      'o4-mini',
      'codex-mini-latest',
      'gemini-3.1-pro-preview',
      'gemini-3-flash-preview',
      'gemini-3.5-flash',
      'gemini-3.1-pro',
      'gemini-4-carbon',
      'gemini-4-argon',
      'gemini-4-hydrogen',
      'gemini-2.5-pro',
      'gemini-2.5-flash',
      'composer-2',
      'composer-2-fast',
      'composer-1.5',
      'gpt-4o',
    ];
    for (const id of ids) {
      expect(lookupModel(id), `missing: ${id}`).toBeDefined();
    }
  });
});

describe('resolveAlias', () => {
  it('resolves known aliases', () => {
    expect(resolveAlias('opus')).toBe('claude-opus-5-6');
    expect(resolveAlias('sonnet')).toBe('claude-sonnet-5-6');
    expect(resolveAlias('haiku')).toBe('claude-haiku-5-5');
    expect(resolveAlias('gemini-pro')).toBe('gemini-3.1-pro-preview');
    expect(resolveAlias('gemini-flash')).toBe('gemini-3-flash-preview');
  });

  it('returns input unchanged for non-aliases', () => {
    expect(resolveAlias('claude-opus-4-6')).toBe('claude-opus-4-6');
    expect(resolveAlias('unknown-model')).toBe('unknown-model');
  });
});

describe('resolveEngineAndModel', () => {
  it('resolves known models to correct engine', () => {
    expect(resolveEngineAndModel('claude-opus-4-6')).toEqual({ engine: 'claude', model: 'claude-opus-4-6' });
    expect(resolveEngineAndModel('gpt-5.4')).toEqual({ engine: 'codex', model: 'gpt-5.4' });
    expect(resolveEngineAndModel('o4-mini')).toEqual({ engine: 'codex', model: 'o4-mini' });
    expect(resolveEngineAndModel('gemini-3-flash-preview')).toEqual({
      engine: 'gemini',
      model: 'gemini-3-flash-preview',
    });
    expect(resolveEngineAndModel('gemini-3.5-flash')).toEqual({
      engine: 'agy',
      model: 'gemini-3.5-flash',
    });
    expect(resolveEngineAndModel('composer-2')).toEqual({ engine: 'cursor', model: 'composer-2' });
  });

  it('resolves aliases to canonical id', () => {
    expect(resolveEngineAndModel('opus')).toEqual({ engine: 'claude', model: 'claude-opus-5-6' });
    expect(resolveEngineAndModel('gemini-flash')).toEqual({ engine: 'gemini', model: 'gemini-3-flash-preview' });
    expect(resolveEngineAndModel('agy-pro')).toEqual({ engine: 'agy', model: 'gemini-4-argon' });
  });

  it('uses the agy/ prefix to force the Antigravity engine', () => {
    expect(resolveEngineAndModel('agy/gemini-3.5-flash')).toEqual({
      engine: 'agy',
      model: 'gemini-3.5-flash',
    });
    expect(resolveEngineAndModel('agy/agy-pro')).toEqual({ engine: 'agy', model: 'gemini-4-argon' });
    expect(resolveEngineAndModel('agy/claude-sonnet-5')).toEqual({
      engine: 'agy',
      model: 'claude-sonnet-5',
    });
  });

  it('uses pattern fallback for unknown models', () => {
    expect(resolveEngineAndModel('gemini-future')).toEqual({ engine: 'gemini', model: 'gemini-future' });
    // agy's own forms go to agy, not to the legacy Gemini CLI: a custom-model URL, and a registered agy model
    // with its effort in the slug, as `agy models` lists them.
    expect(resolveEngineAndModel('gemini-api://gemini-4-carbon')).toEqual({
      engine: 'agy',
      model: 'gemini-api://gemini-4-carbon',
    });
    expect(resolveEngineAndModel('gemini-4-neon-high')).toEqual({ engine: 'agy', model: 'gemini-4-neon-high' });
    // Gemini Helium (agy 1.6.1): no "4" in its id, routed and priced as agy's own model, effort slug or not.
    expect(resolveEngineAndModel('gemini-helium-xhigh')).toEqual({ engine: 'agy', model: 'gemini-helium-xhigh' });
    expect(getModelPricing('gemini-helium')).toEqual({ input: 1.5, output: 7.5, cached: 0.075 });
    // The unified Grok CLI's other models, each at its own list rate rather than the default model's.
    expect(getModelPricing('gpt-5.3-codex')).toEqual({ input: 1.75, output: 14, cached: 0.175 });
    expect(getModelPricing('kimi-k3')).toEqual({ input: 3, output: 15, cached: 0.3 });
    expect(getModelPricing('muse-ember-1.1')).toEqual({ input: 0, output: 0, cached: 0 });
    expect(resolveEngineAndModel('gemini-future-high')).toEqual({ engine: 'gemini', model: 'gemini-future-high' });
    expect(resolveEngineAndModel('gpt-6')).toEqual({ engine: 'codex', model: 'gpt-6' });
    expect(resolveEngineAndModel('composer-3')).toEqual({ engine: 'cursor', model: 'composer-3' });
  });

  it('defaults to claude for truly unknown models', () => {
    expect(resolveEngineAndModel('some-random-model')).toEqual({ engine: 'claude', model: 'some-random-model' });
  });
});

describe('resolveProvider', () => {
  it('resolves known models to correct provider', () => {
    expect(resolveProvider('claude-opus-4-6')).toEqual({ provider: 'anthropic', apiModel: 'claude-opus-4-6' });
    expect(resolveProvider('gpt-5.4')).toEqual({ provider: 'openai', apiModel: 'gpt-5.4' });
    expect(resolveProvider('gemini-3-flash-preview')).toEqual({
      provider: 'google',
      apiModel: 'gemini-3-flash-preview',
    });
    expect(resolveProvider('composer-2')).toEqual({ provider: 'cursor', apiModel: 'composer-2' });
  });

  it('strips vendor prefixes', () => {
    expect(resolveProvider('anthropic/claude-opus-4-6').provider).toBe('anthropic');
    expect(resolveProvider('openai/gpt-5.4').provider).toBe('openai');
    expect(resolveProvider('google/gemini-3-flash-preview').provider).toBe('google');
    expect(resolveProvider('agy/gemini-3.5-flash')).toEqual({ provider: 'google', apiModel: 'gemini-3.5-flash' });
    expect(resolveProvider('openai-codex/gpt-5.4').provider).toBe('openai');
  });

  it('uses pattern fallback for unknown models', () => {
    expect(resolveProvider('claude-future').provider).toBe('anthropic');
    expect(resolveProvider('gemini-future').provider).toBe('google');
    expect(resolveProvider('gpt-99').provider).toBe('openai');
  });
});

describe('getModelList', () => {
  it('returns only listed models', () => {
    const list = getModelList();
    const ids = list.data.map((m) => m.id);
    // Should include listed models
    expect(ids).toContain('claude-opus-4-6');
    expect(ids).toContain('claude-sonnet-4-6');
    expect(ids).toContain('gpt-5.4');
    // Should NOT include listed: false models
    expect(ids).not.toContain('gpt-4o');
    expect(ids).not.toContain('gemini-2.5-pro');
    expect(ids).not.toContain('composer-1.5');
  });

  it('has correct owned_by fields', () => {
    const list = getModelList();
    const opus = list.data.find((m) => m.id === 'claude-opus-4-6');
    expect(opus?.owned_by).toBe('anthropic');
    const gpt = list.data.find((m) => m.id === 'gpt-5.4');
    expect(gpt?.owned_by).toBe('openai');
  });
});

describe('getContextWindow', () => {
  it('returns correct window for known models', () => {
    expect(getContextWindow('claude-opus-4-6')).toBe(1_000_000);
    expect(getContextWindow('gpt-5.4')).toBe(1_050_000);
    expect(getContextWindow('gemini-3-flash-preview')).toBe(1_000_000);
    expect(getContextWindow('gpt-5.4-nano')).toBe(400_000);
  });

  // Regression guard: these were registered with the pre-4.6 200K window long
  // after Anthropic moved the Opus line and Sonnet 4.6 to a 1M-token context,
  // which under-reported the context-used percentage by 5x.
  it('uses the documented 1M window across the Opus line and Sonnet 4.6', () => {
    for (const id of ['claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-sonnet-4-6']) {
      expect(getContextWindow(id), id).toBe(1_000_000);
    }
    // Haiku 4.5 genuinely is 200K — guards against a blanket find-and-replace.
    expect(getContextWindow('claude-haiku-4-5')).toBe(200_000);
  });

  // Regression guard: these came from launch coverage and were wrong. The whole
  // GPT-5.6 tier shares one window, and the 272K figure that the Codex CLI's
  // bundled model config reports is that CLI's own cap (and the long-context
  // price breakpoint), not the model's context window.
  it('uses the documented window for every GPT-5.6 tier', () => {
    expect(getContextWindow('gpt-5.6-sol')).toBe(1_050_000);
    expect(getContextWindow('gpt-5.6-terra')).toBe(1_050_000);
    expect(getContextWindow('gpt-5.6-luna')).toBe(1_050_000);
  });

  it('strips vendor prefix', () => {
    expect(getContextWindow('anthropic/claude-opus-4-6')).toBe(1_000_000);
  });

  it('returns 200k default for unknown models', () => {
    expect(getContextWindow('unknown-model')).toBe(200_000);
  });

  it('knownContextWindow says when the window is only that default', () => {
    expect(knownContextWindow('unknown-model')).toBeUndefined();
    expect(knownContextWindow('anthropic/claude-sonnet-5-5')).toBe(1_000_000);
    expect(knownContextWindow('claude-haiku-4-5')).toBe(200_000);
    expect(knownContextWindow('unknown-model[1m]')).toBe(1_000_000);
  });
});

describe('engine-qualified model names', () => {
  // OpenCode 2 names a reasoning variant after the model (`openai/gpt-5.5#high`); agy names a team tier's model
  // `gemini-4-hydrogen-tiered-high`. Neither changes the model's price or window.
  it('prices and measures an OpenCode 2 variant as the model it qualifies', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(getModelPricing('openai/gpt-5.5#high')).toEqual(getModelPricing('openai/gpt-5.5'));
    expect(getContextWindow('openai/gpt-5.5#high')).toBe(1_050_000);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("measures an agy team tier's model as its base model", () => {
    expect(getContextWindow('gemini-4-hydrogen-tiered-high')).toBe(getContextWindow('gemini-4-hydrogen'));
    expect(knownContextWindow('gemini-4-hydrogen-tiered')).toBe(1_000_000);
  });
});

describe("Claude Code's [1m] model suffix", () => {
  // Claude Code reports a 1M-context selection as `claude-opus-5[1m]` in its init
  // event; the model is the same, only the window differs.
  it('prices the suffixed id as the model itself, without the unknown-model fallback', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(getModelPricing('claude-opus-5[1m]')).toEqual(getModelPricing('claude-opus-5'));
    expect(getModelPricing('opus[1m]')).toEqual(getModelPricing('opus'));
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('reads the suffix as a 1M window, and leaves an unsuffixed id alone', () => {
    expect(getContextWindow('claude-sonnet-4-5')).toBe(200_000);
    expect(getContextWindow('claude-sonnet-4-5[1m]')).toBe(1_000_000);
    expect(getContextWindow('claude-opus-5[1m]')).toBe(1_000_000);
  });
});

describe('getModelPricing', () => {
  it('returns pricing for known models', () => {
    const p = getModelPricing('claude-opus-4-6');
    expect(p.input).toBe(5);
    expect(p.output).toBe(25);
    expect(p.cached).toBe(0.5);
  });

  it('strips vendor prefix', () => {
    const p = getModelPricing('anthropic/claude-opus-4-6');
    expect(p.input).toBe(5);
  });

  it('falls back to default model for unknown', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const p = getModelPricing('unknown-model');
    // Falls back to the current Sonnet, claude-sonnet-5-6
    expect(p.input).toBe(2);
    warnSpy.mockRestore();
  });

  it('returns overridden pricing', () => {
    overrideModelPricing({ 'claude-opus-4-6': { input: 999 } });
    const p = getModelPricing('claude-opus-4-6');
    expect(p.input).toBe(999);
    expect(p.output).toBe(25); // kept from base
  });
});

describe('claude-sonnet-5', () => {
  it('is registered with 1M context and standard $2/$10 pricing (cache read $0.20)', () => {
    const m = lookupModel('claude-sonnet-5');
    expect(m).toBeDefined();
    expect(m!.contextWindow).toBe(1_000_000);
    expect(m!.pricing.input).toBe(2);
    expect(m!.pricing.output).toBe(10);
    expect(m!.pricing.cached).toBe(0.2);
  });

  it('does not carry the cancelled $3/$15 increase', () => {
    // $2/$10 shipped as introductory pricing through 2026-08-31 and this entry
    // deliberately priced the scheduled $3/$15 instead. Anthropic then made
    // $2/$10 standard and cancelled the increase, so the old numbers
    // over-reported every Sonnet turn by 50% — and now feed the maxBudgetUsd
    // gate. Guard the direction so a revert has to be deliberate.
    const m = lookupModel('claude-sonnet-5');
    expect(m!.pricing.input).not.toBe(3);
    expect(m!.pricing.output).not.toBe(15);
  });

  it('stays selectable by id after the `sonnet` alias moved on', () => {
    expect(resolveAlias('claude-sonnet-5')).toBe('claude-sonnet-5');
    expect(resolveAlias('sonnet')).not.toBe('claude-sonnet-5');
  });
});

// Claude Code 2.1.354 made Opus 5.6 and Sonnet 5.6 the models `opus` and `sonnet` resolve to.
describe('the 5.6 models', () => {
  it('owns the `sonnet` alias so it tracks the CLI default', () => {
    expect(resolveAlias('sonnet')).toBe('claude-sonnet-5-6');
    expect(getContextWindow('sonnet')).toBe(1_000_000);
  });

  // Same input and output as Sonnet 5, but a cache hit is 0.05× input on
  // Sonnet 5.5 — the registry used to copy Sonnet 5's 0.1× and charge it double.
  it('is priced from the published table', () => {
    expect(lookupModel('claude-sonnet-5-5')!.pricing).toEqual({ input: 2, output: 10, cached: 0.1 });
    expect(lookupModel('claude-sonnet-5-6')!.pricing).toEqual({ input: 2, output: 10, cached: 0.1 });
    expect(lookupModel('claude-opus-5-6')!.pricing).toEqual({ input: 4, output: 20, cached: 0.2 });
    expect(getContextWindow('claude-opus-5-6')).toBe(1_000_000);
  });
});

describe('models past their shutdown date at OpenAI', () => {
  it('are not offered, and keep their price for the turns on record', () => {
    const offered = getModelList().data.map((m) => m.id);
    for (const id of ['o3', 'o4-mini', 'codex-mini-latest']) {
      expect(offered).not.toContain(id);
      expect(lookupModel(id)!.pricing.input).toBeGreaterThan(0);
    }
  });
});

describe('claude-haiku-5-5', () => {
  it('takes the haiku alias, at the published base tier', () => {
    expect(resolveAlias('haiku')).toBe('claude-haiku-5-5');
    expect(lookupModel('claude-haiku-5-5')!.pricing).toEqual({ input: 0.1, output: 0.5, cached: 0.01 });
    expect(getContextWindow('claude-haiku-5-5')).toBe(1_000_000);
  });
});

describe('registry entries added by the weekly sweep', () => {
  // Stated as an equality with Sol rather than as literal rates. The invariant
  // is "bare gpt-5.6 is Sol", which survives a repricing; the literals did not,
  // and this test kept asserting the launch numbers after OpenAI cut them.
  it("registers bare gpt-5.6 at Sol's numbers, not the Sonnet fallback", () => {
    const m = lookupModel('gpt-5.6');
    const sol = lookupModel('gpt-5.6-sol');
    expect(m).toBeDefined();
    expect(sol).toBeDefined();
    expect(m!.contextWindow).toBe(sol!.contextWindow);
    expect(m!.pricing).toEqual(sol!.pricing);
    // Not the 200K/Sonnet fallback the registry uses for unknown ids.
    expect(m!.contextWindow).toBe(1_050_000);
  });

  it('leaves gpt-5.6-pro unregistered — it is in the codex binary but has no model docs', () => {
    expect(lookupModel('gpt-5.6-pro')).toBeUndefined();
  });

  it('registers claude-mythos-5 at Fable 5 parity', () => {
    const m = lookupModel('claude-mythos-5');
    const fable = lookupModel('claude-fable-5');
    expect(m).toBeDefined();
    expect(m!.pricing).toEqual(fable!.pricing);
    expect(m!.contextWindow).toBe(fable!.contextWindow);
  });

  it('gives the 4.5 generation its real 200K window, not the 1M of later models', () => {
    expect(getContextWindow('claude-sonnet-4-5')).toBe(200_000);
    expect(getContextWindow('claude-opus-4-5')).toBe(200_000);
    // Reverse assertion: the generation that really is 1M must stay 1M.
    expect(getContextWindow('claude-sonnet-4-6')).toBe(1_000_000);
  });
});

describe('claude-fable-5', () => {
  it('is registered with 1M context and standard $10/$50 pricing (cache read $1)', () => {
    const m = lookupModel('claude-fable-5');
    expect(m).toBeDefined();
    expect(m!.contextWindow).toBe(1_000_000);
    expect(m!.pricing.input).toBe(10);
    expect(m!.pricing.output).toBe(50);
    expect(m!.pricing.cached).toBe(1);
  });

  it('no longer owns the `fable` alias, which tracks the CLI default', () => {
    // The CLI's own `fable` resolves to 5.2 as of 2.1.321, read back from a real
    // turn's `modelUsage`. An alias left pointing at the previous generation is
    // the drift that has bitten this registry repeatedly — it costs alias
    // sessions at the wrong model's rates without failing.
    expect(resolveAlias('fable')).toBe('claude-fable-5-2');
    expect(resolveEngineAndModel('fable')).toEqual({ engine: 'claude', model: 'claude-fable-5-2' });
    for (const id of ['claude-fable-5', 'claude-fable-5-1']) {
      expect(lookupModel(id)!.aliases ?? []).not.toContain('fable');
    }
  });

  it('registers the 5.2 generation at $8/$40 with $0.20 cache reads', () => {
    // 5.2 is cheaper than 5.1 per token and keeps the 0.025x cache-read rate.
    for (const id of ['claude-fable-5-2', 'claude-mythos-5-2']) {
      const m = lookupModel(id);
      expect(m, `${id} is unregistered`).toBeDefined();
      expect(m!.contextWindow).toBe(1_000_000);
      expect(m!.pricing).toEqual({ input: 8, output: 40, cached: 0.2 });
    }
  });

  it('prices 5.1 cache reads at the 0.025x exception, not the usual 0.1x', () => {
    // Every other Claude model reads cache at 0.1x base input. Fable 5.1 and
    // Mythos 5.1 are 0.025x — $0.25 against a $10 input price. Deriving the
    // number from the input rate, or copying it from Fable 5, over-reports
    // these two 4x.
    for (const id of ['claude-fable-5-1', 'claude-mythos-5-1']) {
      const m = lookupModel(id);
      expect(m, `${id} is unregistered`).toBeDefined();
      expect(m!.contextWindow).toBe(1_000_000);
      expect(m!.pricing.input).toBe(10);
      expect(m!.pricing.output).toBe(50);
      expect(m!.pricing.cached).toBe(0.25);
    }
    // Reverse assertion: the 5 generation keeps $1, so a blanket edit fails here.
    expect(lookupModel('claude-fable-5')!.pricing.cached).toBe(1);
    expect(lookupModel('claude-mythos-5')!.pricing.cached).toBe(1);
    // And the rule the exception is an exception to still holds elsewhere.
    expect(lookupModel('claude-opus-5')!.pricing.cached).toBe(0.5);
    expect(lookupModel('claude-sonnet-5')!.pricing.cached).toBe(0.2);
  });

  it('fable/mythos strings are detected as Anthropic in the heuristics', () => {
    expect(isClaudeModel('fable')).toBe(true);
    expect(isClaudeModel('claude-mythos-5')).toBe(true);
    expect(resolveProvider('claude-fable-5')).toEqual({ provider: 'anthropic', apiModel: 'claude-fable-5' });
    expect(resolveProvider('claude-mythos-5').provider).toBe('anthropic');
  });
});

describe('gpt-5.5', () => {
  it('has published standard pricing ($5/$30) and a 1,050,000 context', () => {
    const m = lookupModel('gpt-5.5');
    expect(m).toBeDefined();
    expect(m!.pricing.input).toBe(5);
    expect(m!.pricing.output).toBe(30);
    expect(m!.pricing.cached).toBe(0.5);
    expect(m!.contextWindow).toBe(1_050_000);
  });
});

describe('isGeminiModel / isClaudeModel', () => {
  it('detects gemini models', () => {
    expect(isGeminiModel('gemini-3-flash-preview')).toBe(true);
    expect(isGeminiModel('google/gemini-pro')).toBe(true);
    expect(isGeminiModel('claude-opus-4-6')).toBe(false);
  });

  it('detects claude models', () => {
    expect(isClaudeModel('claude-opus-4-6')).toBe(true);
    expect(isClaudeModel('opus')).toBe(true);
    expect(isClaudeModel('sonnet')).toBe(true);
    expect(isClaudeModel('gpt-5.4')).toBe(false);
  });
});

describe('getAliases', () => {
  it('returns all aliases as Record', () => {
    const aliases = getAliases();
    expect(aliases.opus).toBe('claude-opus-5-6');
    expect(aliases.sonnet).toBe('claude-sonnet-5-6');
    expect(aliases['gemini-pro']).toBe('gemini-3.1-pro-preview');
  });
});

describe('lookupModelStrict', () => {
  it('returns model for known id', () => {
    const m = lookupModelStrict('claude-opus-4-6');
    expect(m.id).toBe('claude-opus-4-6');
    expect(m.engine).toBe('claude');
  });

  it('returns model for alias', () => {
    const m = lookupModelStrict('opus');
    expect(m.id).toBe('claude-opus-5-6');
  });

  it('throws for unknown model', () => {
    expect(() => lookupModelStrict('nonexistent-model')).toThrow('Unknown model: nonexistent-model');
  });
});

describe('estimateTokens', () => {
  it('estimates ~1 token per 4 chars', () => {
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
    expect(estimateTokens('12345678')).toBe(2);
  });

  it('returns 0 for empty string', () => {
    expect(estimateTokens('')).toBe(0);
  });

  it('rounds up', () => {
    expect(estimateTokens('a')).toBe(1);
    expect(estimateTokens('ab')).toBe(1);
    expect(estimateTokens('abc')).toBe(1);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
  });
});

describe('getModelPricing fallback warning', () => {
  it('warns when falling back to defaults for unknown model', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    getModelPricing('totally-unknown-model');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Unknown model "totally-unknown-model"'));
    warnSpy.mockRestore();
  });

  it('does not warn for known models', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    getModelPricing('claude-opus-4-6');
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

// Every one of these was found unregistered or mispriced by a sweep, and none
// of them failed loudly first: an unregistered id falls through to the family
// default, so it quietly gets Sonnet's rates and a 200K window.
describe('registry covers what the engines actually offer', () => {
  it('registers every Flash tier agy lists, not just the default one', () => {
    for (const id of ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash']) {
      const m = lookupModel(id);
      expect(m, `${id} is unregistered`).toBeDefined();
      expect(m!.engine).toBe('agy');
      expect(m!.contextWindow).toBe(1_000_000);
      expect(getContextWindow(id)).toBe(1_000_000);
    }
  });

  it('prices the Flash tiers at their own list rates', () => {
    // Reverse assertion: 3.5 Flash is NOT $0.5/$3 — that figure was carried
    // over from an earlier generation and under-reported every turn 3x.
    expect(getModelPricing('gemini-3.5-flash')).toMatchObject({ input: 1.5, output: 9 });
    expect(getModelPricing('gemini-3.8-flash')).toMatchObject({ input: 0.75, output: 3.75 });
    expect(getModelPricing('gemini-3.7-flash')).toMatchObject({ input: 0.75, output: 3.75 });
    expect(getModelPricing('gemini-3.6-flash')).toMatchObject({ input: 0.75, output: 3.75 });
  });

  it('registers gpt-5.2 with its own window rather than the family default', () => {
    expect(getContextWindow('gpt-5.2')).toBe(400_000);
    expect(getModelPricing('gpt-5.2')).toMatchObject({ input: 1.75, output: 14, cached: 0.175 });
    expect(resolveEngineAndModel('gpt-5.2')).toEqual({ engine: 'codex', model: 'gpt-5.2' });
  });

  it('does not silently price an unregistered id as a Flash tier', () => {
    // Guard against a blanket find-and-replace: 200K is the fallback window, so
    // a registered model must never be reachable only through it.
    expect(getContextWindow('gemini-9.9-flash')).toBe(200_000);
  });

  // agy 1.1.25 stopped serving gemini-3.5-flash (a session asking for it gets
  // `status: ERROR`), so an alias still pointing there would fail every session
  // that uses it. The id itself stays registered: it is a real API model.
  it('points agy-flash at the newest Flash tier agy actually serves', () => {
    expect(resolveAlias('agy-flash')).toBe('gemini-3.8-flash');
    expect(lookupModel('gemini-3.5-flash')).toBeDefined();
    expect(lookupModel('gemini-3.5-flash')!.aliases ?? []).not.toContain('agy-flash');
  });

  // The registry drifting behind OpenAI's published rates is the recurring bug
  // this file exists to catch: all three GPT-5.6 tiers were repriced after
  // launch and this file kept the launch numbers, over-reporting Luna by 5x.
  it('prices the GPT-5.6 tiers at the current published rates, not the launch ones', () => {
    expect(getModelPricing('gpt-5.6-sol')).toMatchObject({ input: 5, output: 30, cached: 0.5 });
    expect(getModelPricing('gpt-5.6')).toMatchObject({ input: 5, output: 30, cached: 0.5 });
    expect(getModelPricing('gpt-5.6-terra')).toMatchObject({ input: 2, output: 12, cached: 0.2 });
    expect(getModelPricing('gpt-5.6-luna')).toMatchObject({ input: 0.2, output: 1.2, cached: 0.02 });
  });

  it('registers gpt-6-astra so it is not priced as a fallback tier', () => {
    expect(getContextWindow('gpt-6-astra')).toBe(1_050_000);
    expect(getModelPricing('gpt-6-astra')).toMatchObject({ input: 10, output: 50, cached: 1 });
    expect(resolveEngineAndModel('gpt-6-astra')).toEqual({ engine: 'codex', model: 'gpt-6-astra' });
  });

  it('registers gpt-4.1 at its published rates and window', () => {
    expect(getModelPricing('gpt-4.1')).toMatchObject({ input: 2, output: 8, cached: 0.5 });
    expect(getContextWindow('gpt-4.1')).toBe(1_047_576);
  });
});

// Registered 2026-09-23: Claude Code 2.1.280 made Opus 5.5 the model `--model
// opus` resolves to, and Codex 0.156.1 added GPT-6 Sol and Luna. Every number
// here comes from the vendors' own price tables, and each has a reverse
// assertion so a blanket edit across the family fails the suite.
describe('gpt-6.1-sol (Codex 0.159.3)', () => {
  it('is priced from the published table, with a 5% cache read', () => {
    const p = lookupModel('gpt-6.1-sol')!.pricing;
    expect(p).toEqual({ input: 2, output: 10, cached: 0.1 });
    expect(p.cached).toBeCloseTo(p.input * 0.05, 10);
    expect(getContextWindow('gpt-6.1-sol')).toBe(1_050_000);
    // Reverse: GPT-6 Sol keeps its 10% cache read.
    expect(lookupModel('gpt-6-sol')!.pricing.cached).toBe(0.2);
  });
});

describe('models registered on 2026-09-23', () => {
  it('prices Opus 5.5 below Opus 5, with its half-rate cache read', () => {
    expect(lookupModel('claude-opus-5-5')!.pricing).toEqual({ input: 4, output: 20, cached: 0.2 });
    expect(getContextWindow('claude-opus-5-5')).toBe(1_000_000);
    // A cache read on 5.5 is 5% of input; the rest of the line pays the usual 10%.
    const newer = lookupModel('claude-opus-5-5')!.pricing;
    expect(newer.cached).toBeCloseTo(newer.input * 0.05, 10);
    // Reverse: Opus 5 is still selectable and keeps its own, higher rate.
    const older = lookupModel('claude-opus-5')!.pricing;
    expect(older).toEqual({ input: 5, output: 25, cached: 0.5 });
    expect(older.cached).toBeCloseTo(older.input * 0.1, 10);
  });

  it('registers both new GPT-6 tiers at the published 1.05M window', () => {
    expect(lookupModel('gpt-6-sol')!.pricing).toEqual({ input: 2, output: 10, cached: 0.2 });
    expect(lookupModel('gpt-6-luna')!.pricing).toEqual({ input: 0.1, output: 0.5, cached: 0.01 });
    for (const id of ['gpt-6-sol', 'gpt-6-luna', 'gpt-6-astra']) {
      expect(getContextWindow(id), id).toBe(1_050_000);
    }
    // Reverse: Astra stays the expensive tier of the same generation, and the
    // 5.6 models of the same names are different, cheaper-windowed entries.
    expect(lookupModel('gpt-6-astra')!.pricing).toEqual({ input: 10, output: 50, cached: 1 });
    expect(lookupModel('gpt-6-sol')!.pricing).not.toEqual(lookupModel('gpt-5.6-sol')!.pricing);
  });

  it('prices GPT-6.2 at its own rates, not at the GPT-6 rows of the same names', () => {
    expect(lookupModel('gpt-6.2-astra')!.pricing).toEqual({ input: 8, output: 40, cached: 0.4 });
    expect(lookupModel('gpt-6.2-sol')!.pricing).toEqual({ input: 2, output: 10, cached: 0.1 });
    for (const id of ['gpt-6.2-astra', 'gpt-6.2-sol']) {
      expect(getContextWindow(id), id).toBe(1_050_000);
      expect(lookupModel(id)!.engine, id).toBe('codex');
    }
    // Reverse: the older Astra stays at its higher rate.
    expect(lookupModel('gpt-6.2-astra')!.pricing).not.toEqual(lookupModel('gpt-6-astra')!.pricing);
  });
});

describe('pricing a model the registry does not know', () => {
  it('warns once per model name, not on every priced turn', async () => {
    const { getModelPricing } = await import('../models.js');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (let i = 0; i < 5; i++) getModelPricing('warn-once-model-a');
      getModelPricing('warn-once-model-b');
      const calls = warn.mock.calls.map((c) => String(c[0]));
      expect(calls.filter((m) => m.includes('warn-once-model-a'))).toHaveLength(1);
      expect(calls.filter((m) => m.includes('warn-once-model-b'))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('prices a gateway model from pricingOverrides, else at 0, never at another model rate', async () => {
    const { gatewayModelPricing, overrideModelPricing, _resetPricingOverrides } = await import('../models.js');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(gatewayModelPricing('gateway-only-model')).toEqual({ input: 0, output: 0 });
      overrideModelPricing({ 'gateway-only-model': { input: 1, output: 4 } });
      expect(gatewayModelPricing('gateway-only-model')).toMatchObject({ input: 1, output: 4 });
    } finally {
      _resetPricingOverrides();
      warn.mockRestore();
    }
  });
});

describe('Grok 5 Beta', () => {
  it('has its own price and window under grok’s id and a Cursor account’s effort-suffixed one', () => {
    expect(getModelPricing('grok-5-beta')).toMatchObject({ input: 1, output: 3, cached: 0.1 });
    expect(getContextWindow('grok-5-beta')).toBe(576_000);
    expect(cursorPricingModel('grok-5-beta-high-fast')).toBe('grok-5-beta');
    expect(resolveAlias('grok')).toBe('grok-4.7');
  });
});
